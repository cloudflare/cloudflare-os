// The document's Durable Object. The collaboration plumbing -- the mutation
// queue, the subscribed browsers, and the per-block optimistic concurrency --
// is the sync library's; the block model and its ordering rule, the legacy
// conversion, the block API (./lib/blocks.ts) and the exports (Markdown,
// ./lib/markdown.ts, and Word, ./lib/docx.ts) are this gadget's own.
import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import {
  MutationQueue,
  SubscriberRegistry,
  applyVersioned,
  normalizeBaseVersion,
  operationStatus,
} from "@gadgets/bundled-blueprints/libraries/sync/server";
import type {
  ApplyOperationResult,
  BlockContent,
  BlockDescription,
  BlockEditResult,
  BlockPosition,
  BlockSource,
  BlockUpsert,
  DocFont,
  DocSettings,
  DocumentEvent,
  DocumentInit,
  DocumentSnapshot,
  GadgetStub,
  LastSave,
  MissingBlock,
  Operation,
  OperationEvent,
  SettingsPatch,
  StoredBlock,
  StoredDocument,
  SubscribeSnapshot,
  SubscriberCallbacks,
  UpdateBlockArgs,
} from "./lib/protocol.ts";
import {
  CONTENT_FIELDS,
  TYPE_ALIASES,
  blockTypeOf,
  describeBlock,
  fallbackKind,
  indexOfBlock,
  isEmptyLine,
  isRecord,
  mergeBlockList,
  sameBlockHtml,
  newBlockId,
  repairBlockHtml,
  resolvePosition,
  retypeSpec,
  setItemChecked,
  specHtml,
  specsFrom,
  splitTopLevelHtml,
  stripUnsafe,
} from "./lib/blocks.ts";
import { DOCX_CONTENT_TYPE, documentToDocx } from "./lib/docx.ts";
import { MarkdownLimitError, expandImageRefs, htmlToMarkdown } from "./lib/markdown.ts";
import { DocumentLimitError, MAX_BLOCK_CHARS, MAX_DOCUMENT_BYTES, blockDescriptionBytes, fitsLastSave, operationMessageFits, textBytes } from "./lib/budget.ts";
import { DocumentStore } from "./lib/storage.ts";

const DEFAULT_TITLE = "Untitled document";
const MAX_TITLE_LENGTH = 500;
type StoredSave = LastSave & { senderId: string };

/**
 * The document the block API edits: the stored one, or -- for a legacy document with no content --
 * an empty one at revision 0 that is stored only once an edit changes it.
 */
type BlockDocument = Omit<StoredDocument, "lastModified"> & { lastModified: number | null };

// Props is `unknown` so that `ctx` is the plain `DurableObjectState` the constructor receives.
export class Gadget extends DurableObject<unknown, unknown> implements GadgetStub {
  mutations: MutationQueue;
  subscribers: SubscriberRegistry<SubscriberCallbacks>;
  // The document itself, block by block (see lib/storage.ts).
  store: DocumentStore;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    this.ctx = ctx;
    // RPC calls may overlap at await points. Chain mutations so each operation
    // observes and commits one authoritative document state in strict order.
    this.mutations = new MutationQueue();
    // No presence: collaborators' edits sync live, but cursors and names are not shared.
    this.subscribers = new SubscriberRegistry();
    this.store = new DocumentStore(ctx.storage);
    // A document an earlier Docs wrote is brought up to date before anything reads it.
    ctx.blockConcurrencyWhile(() => this.mutations.run(() => this.upgradeStoredLocked()));
  }

  // Quiet and idempotent: a document from before blocks is converted (its legacy
  // keys are kept); then the blocks earlier editors stored that the current one
  // can't show are rebuilt (see upgradeStoredDocument) in one write. A document
  // that needs nothing is not written -- not even one stored whole
  // (`document:v2`), which is stored block by block on its first save (see
  // lib/storage.ts). A failure leaves the document as it was, for the next start
  // to try again.
  async upgradeStoredLocked(): Promise<void> {
    try {
      const doc = await this.store.load() ?? await this.migrateLegacyLocked();
      if (doc.lastModified === null) return;
      const stored = { ...doc, lastModified: doc.lastModified };
      const next = upgradeStoredDocument(stored);
      if (next) await this.store.save(stored, next);
    } catch (error) {
      console.error("Docs: could not upgrade the stored document", error);
    }
  }

  async loadDocument(): Promise<DocumentSnapshot> {
    const doc = await this.store.load();
    if (doc) return doc;

    // Old documents are converted to blocks at startup. If that failed, the
    // first editor converts the legacy HTML and calls initializeBlocks().
    const [content, title, lastModified] = await Promise.all([
      this.ctx.storage.get<string>("content"),
      this.ctx.storage.get<string>("title"),
      this.ctx.storage.get<number>("lastModified"),
    ]);
    return {
      revision: 0,
      title: title ?? DEFAULT_TITLE,
      blocks: null,
      legacyContent: content ?? "",
      lastModified: lastModified ?? null,
    };
  }

  async getDocument(): Promise<DocumentSnapshot> {
    return this.loadDocument();
  }

  initializeBlocks(args: DocumentInit): Promise<StoredDocument> {
    return this.mutations.run(() => this.initializeBlocksLocked(args));
  }

  async initializeBlocksLocked({ blocks, title, senderId }: DocumentInit): Promise<StoredDocument> {
    const previous = await this.store.load();
    const cleanBlocks = sanitizeBlocks(blocks);
    const cleanTitle = cleanDocumentTitle(title);

    if (previous) {
      // A newly opened client may win the initialization race by creating the
      // blank revision-1 shell before an agent seeds generated content. Treat
      // only that exact shell as replaceable; later empty documents may be an
      // intentional user edit and are never overwritten by initialization.
      const isBlankBootstrap = previous.revision === 1 &&
        previous.title === DEFAULT_TITLE && previous.blocks.length === 0;
      const hasSeedContent = cleanBlocks.length > 0 || cleanTitle !== DEFAULT_TITLE;
      if (!isBlankBootstrap || !hasSeedContent) return previous;
    }

    const current: StoredDocument = {
      revision: previous ? previous.revision + 1 : 1,
      title: cleanTitle,
      blocks: cleanBlocks.map((block) => ({ id: block.id, html: block.html, version: 1 })),
      lastModified: Date.now(),
    };
    await this.store.save(previous, current);
    this.broadcast({
      type: "snapshot",
      senderId,
      document: current,
    });
    return current;
  }

  // Explicit full-document writer for agents/importers. Unlike initializeBlocks,
  // this always applies, so callers never need to inspect revision state or
  // construct per-block applyOperation payloads just to populate a document.
  setDocument(args: DocumentInit): Promise<StoredDocument> {
    return this.mutations.run(() => this.setDocumentLocked(args));
  }

  async setDocumentLocked({ blocks, title, senderId }: DocumentInit): Promise<StoredDocument> {
    const previous = await this.store.load();
    const previousById = new Map((previous?.blocks || []).map((block) => [block.id, block]));
    const cleanBlocks = sanitizeBlocks(blocks);
    const revision = (previous?.revision || 0) + 1;
    const document: StoredDocument = {
      revision,
      title: cleanDocumentTitle(title),
      blocks: cleanBlocks.map(({ id, html }) => {
        const old = previousById.get(id);
        // A block new to the document starts at this revision, as in applyOperation.
        return { id, html, version: old ? old.version + 1 : revision };
      }),
      lastModified: Date.now(),
    };
    await this.store.save(previous, document);
    this.broadcast({ type: "snapshot", senderId, document });
    return document;
  }

  // Apply a compact batch of block changes. The mutation queue is the single
  // authoritative order for all collaborators.
  applyOperation(operation: Operation): Promise<ApplyOperationResult> {
    return this.mutations.run(() => this.applyOperationLocked(operation));
  }

  async applyOperationLocked(operation: Operation): Promise<ApplyOperationResult> {
    const prev = await this.store.load();
    if (!prev) throw new Error("Document must be initialized first.");
    // Too large to store -- a block, the document, or the record of the save: the editor is told,
    // rather than failing, so it neither retries the same save forever nor stops editing. Nothing
    // is stored or broadcast. Block API writes still throw.
    try {
      return await this.#applyOperationTo(prev, operation);
    } catch (error) {
      if (!(error instanceof DocumentLimitError)) throw error;
      return { status: "rejected", revision: prev.revision, order: prev.blocks.map((b) => b.id), conflicts: [], reason: error.message };
    }
  }

  // Private, so not an RPC method: it runs only inside the mutation queue.
  async #applyOperationTo(prev: StoredDocument, operation: Operation): Promise<ApplyOperationResult> {
    let doc = prev;

    const outcome = applyVersioned<StoredBlock>(doc.blocks, {
      upserts: sanitizeBlocks(operation.upserts || [], prev.blocks),
      deletes: (Array.isArray(operation.deletes) ? operation.deletes : []).map((deletion) => ({
        id: String(deletion?.id || ""),
        baseVersion: normalizeBaseVersion(deletion?.baseVersion),
      })),
    }, {
      // Every accepted upsert takes a new version, even one whose HTML already
      // matches what is stored: the reply is how a client learns which version
      // its draft now rests on, and a block left out of it would keep looking
      // unsaved to the sender.
      isUnchanged: () => false,
      // A block created now -- an undone deletion re-creates the old id -- starts at the revision
      // this operation makes, above every version the id had before (no version exceeds the
      // revision that made it): a page that missed the deletion then sees the new block as newer,
      // and its edit of the old one is stale instead of saved over the new one.
      createdVersion: doc.revision + 1,
    });
    const byId = outcome.items;
    const { accepted, deletedIds } = outcome;
    // A "missing" conflict means the client believes a block exists that the
    // server no longer has. Report it so the client can forget its stale
    // version and re-create the block, instead of retrying forever.
    const conflicts = outcome.conflicts.map((conflict): StoredBlock | MissingBlock =>
      conflict.reason === "stale" ? conflict.current : { id: conflict.id, html: null, version: 0, missing: true });

    const requestedOrder = Array.isArray(operation.order) ? operation.order.map(String) : [];
    const order: string[] = [];
    const seen = new Set<string>();
    for (const id of requestedOrder) {
      if (byId.has(id) && !seen.has(id)) {
        order.push(id);
        seen.add(id);
      }
    }
    // Blocks the sender didn't know about yet (another collaborator or an
    // agent added them a moment ago) keep their place: each goes right after
    // the block it followed on the server, instead of falling to the end.
    // In one pass: those before any block the sender knew lead, the rest follow their anchor.
    const leading: string[] = [];
    const after = new Map<string, string[]>();
    let anchor: string | null = null;
    for (const block of doc.blocks) {
      if (!byId.has(block.id)) continue;
      if (seen.has(block.id)) {
        anchor = block.id;
        continue;
      }
      seen.add(block.id);
      if (anchor === null) leading.push(block.id);
      else {
        const group = after.get(anchor);
        if (group) group.push(block.id);
        else after.set(anchor, [block.id]);
      }
    }
    if (leading.length || after.size) {
      const known = order.splice(0);
      for (const id of leading) order.push(id);
      for (const id of known) {
        order.push(id);
        for (const unseen of after.get(id) ?? []) order.push(unseen);
      }
    }
    for (const id of byId.keys()) {
      if (!seen.has(id)) order.push(id);
    }

    const nextTitle = typeof operation.title === "string" ? operation.title.slice(0, MAX_TITLE_LENGTH) : doc.title;
    const titleChanged = nextTitle !== doc.title;
    const changed = outcome.changed || titleChanged ||
      order.join("\n") !== doc.blocks.map((b) => b.id).join("\n");
    // With the document's order, which the client confirms rather than the order it sent: that one
    // lacks any block a rejected deletion brings back.
    if (!changed) {
      const reply: ApplyOperationResult = { status: operationStatus(false, conflicts), revision: doc.revision, conflicts, order };
      return operationMessageFits(reply) ? reply : { status: reply.status, revision: doc.revision, conflicts: [], resync: true };
    }

    doc = {
      revision: doc.revision + 1,
      title: nextTitle,
      // `order` holds only ids of `byId`.
      blocks: order.map((id) => byId.get(id)!),
      lastModified: Date.now(),
    };
    // The sender's save is noted (for the most recent editors), so one whose reply is lost learns
    // on reconnect which blocks it wrote, and at what version (see subscribe).
    const lastSave: StoredSave | undefined = typeof operation.senderId === "string" && Number.isSafeInteger(operation.seq)
      ? { senderId: operation.senderId, seq: operation.seq!, versions: accepted.map((b) => [b.id, b.version]), ...(deletedIds.length ? { deletedIds } : {}) }
      : undefined;
    await this.store.save(prev, doc, lastSave);

    const event: OperationEvent = {
      type: "operation",
      senderId: operation.senderId,
      revision: doc.revision,
      title: doc.title,
      upserts: accepted,
      deletedIds,
      order,
      lastModified: doc.lastModified,
    };
    this.broadcast(operationMessageFits(event) ? event : { type: "snapshot", senderId: event.senderId, document: doc });
    const reply: ApplyOperationResult = { status: operationStatus(true, conflicts), ...event, conflicts };
    return operationMessageFits(reply) ? reply : { status: reply.status, revision: doc.revision, conflicts: [], resync: true };
  }

  // `client.clientId` names the editor, which is told its own last save; an older editor sent its
  // presence here instead, and gets none.
  async subscribe(callback: SubscriberCallbacks, client: unknown = {}): Promise<SubscribeSnapshot> {
    this.subscribers.add(callback);
    const senderId = isRecord(client) && typeof client.clientId === "string" ? client.clientId : null;
    // Capture the document and this editor's save receipt in one mutation-queue turn so a concurrent
    // save cannot commit between the two reads and pair a rev-N snapshot with a rev-(N+1) receipt.
    const [[doc, mine], settings] = await Promise.all([
      this.mutations.run(async () => [
        await this.loadDocument(),
        senderId !== null ? await this.store.loadSave<StoredSave>(senderId) : undefined,
      ] as const),
      this.getSettings(),
    ]);
    // Saves over MAX_LAST_SAVE_BYTES are refused, and the release before kept each in one 128 KiB
    // value; one stored otherwise is left out rather than fail the reply.
    const lastSave = mine && fitsLastSave(mine) ? { seq: mine.seq, versions: mine.versions, ...(mine.deletedIds?.length ? { deletedIds: mine.deletedIds } : {}) } : undefined;
    return { ...doc, settings, lastSave };
  }

  // No presence (see README). An editor page from before that, still open
  // when the gadget updates, keeps reporting its caret: accept and drop it.
  async updatePresence(): Promise<void> {}
  async leavePresence(): Promise<void> {}

  // Shared, document-level presentation settings (typeface, width).
  async getSettings(): Promise<DocSettings> {
    return cleanSettings(await this.ctx.storage.get("settings"));
  }

  setSettings(patch: SettingsPatch): Promise<DocSettings> {
    return this.mutations.run(async () => {
      // An invalid field keeps the stored value.
      const current = await this.getSettings(), p = isRecord(patch) ? patch : {};
      const next: DocSettings = { font: isFont(p.font) ? p.font : current.font, wide: typeof p.wide === "boolean" ? p.wide : current.wide, revision: (current.revision ?? 0) + 1 };
      await this.ctx.storage.put("settings", next);
      this.broadcast({ type: "settings", senderId: isRecord(patch) ? patch.senderId : undefined, settings: next });
      return next;
    });
  }

  // Delivery is the registry's: issued at once and never awaited, so a slow or
  // failing browser holds up neither the mutation nor the other subscribers.
  broadcast(event: DocumentEvent): void {
    this.subscribers.broadcast((subscriber) => subscriber.operation(event));
  }

  // ── Block API (for agents and scripts) ──────────────────────────────────
  // Every top-level element of the document is a block with a stable id; a
  // whole list is one block. Blocks can be described as simple specs, e.g.
  //   { type: "h2", text: "Plan" }
  //   { type: "todo", items: [{ text: "Ship it", checked: true }, "Tell people"] }
  // (text accepts inline **bold**, *italic*, `code`, ~~strike~~, [links](https://…)),
  // or as Markdown: { markdown: "## Plan\n- [ ] Ship it" } (may yield several blocks).
  // Changes reach open editors live, and an editor's unsaved typing in a
  // block is never overwritten (it is merged by the usual version checks).

  /** Blocks in order (`offset`, `limit`: a page of them): `{ id, type, markdown, version }`. */
  async listBlocks({ offset, limit }: { offset?: unknown; limit?: unknown } = {}): Promise<{ revision: number; blocks: BlockDescription[] }> {
    const doc = await this.loadBlockDocument();
    const blocks = describePage(slicePage(doc.blocks, offset, limit), { html: false, markdown: true },
      "The requested blocks exceed 24 MiB for one reply. Read them in pages with listBlocks({ offset, limit }).",
      "This block's Markdown exceeds 24 MiB for one reply. Use getBlocks({ ids, markdown: false }) or getDocument() for raw stored HTML.");
    return { revision: doc.revision, blocks };
  }

  /**
   * Blocks by id (or all; `offset`, `limit`: a page of them), including their stored HTML; their
   * Markdown too, unless `markdown: false` (for a block too large to read with both).
   */
  async getBlocks({ ids, offset, limit, markdown }: { ids?: unknown; offset?: unknown; limit?: unknown; markdown?: unknown } = {}): Promise<BlockDescription[]> {
    const doc = await this.loadBlockDocument();
    const wanted = ids === undefined || ids === null ? null : idSet(ids);
    const page = slicePage(wanted ? doc.blocks.filter((b) => wanted.has(b.id)) : doc.blocks, offset, limit);
    const withMarkdown = markdown !== false;
    return describePage(page, { html: true, markdown: withMarkdown },
      "The requested blocks exceed 24 MiB for one reply. Read them in pages with getBlocks({ offset, limit }) or fewer ids (or pass markdown: false for HTML only, or use listBlocks({ offset, limit }) for Markdown only).",
      withMarkdown
        ? "This block exceeds 24 MiB with both HTML and Markdown. Pass markdown: false to getBlocks() for HTML only, or use listBlocks({ offset, limit: 1 }) for Markdown only."
        : "This block exceeds 24 MiB for one reply. Use getDocument() for raw stored HTML.");
  }

  /** Insert blocks (`blocks: [spec]` and/or `markdown`) after/before a block, at an index, or at the end. */
  insertBlocks({ blocks, markdown, afterId, beforeId, index }: BlockSource & BlockPosition = {}): Promise<BlockEditResult> {
    return this.editBlocks((list) => {
      const created = specsFrom(expandImageRefs({ blocks, markdown }, list)).map((spec) => ({ id: newBlockId(), html: specHtml(spec) }));
      if (!created.length) throw new Error("Nothing to insert: pass blocks or markdown.");
      const at = resolvePosition(list, { afterId, beforeId, index });
      // A brand-new document is a single empty line: fill it rather than add below it.
      const fill = at === list.length && list.length === 1 && isEmptyLine(list[0].html) && afterId == null && index == null;
      return { blocks: fill ? created : list.slice(0, at).concat(created, list.slice(at)), ids: created.map((b) => b.id) };
    });
  }

  /** Replace one block's content (`spec` fields or `markdown`; extra Markdown blocks follow it). */
  updateBlock({ id, ...fields }: UpdateBlockArgs = {}): Promise<BlockEditResult> {
    return this.editBlocks((list) => {
      const at = indexOfBlock(list, id);
      let rest = expandImageRefs(fields, list);
      // Nothing but a type turns the block into that type, keeping its content;
      // nothing at all is a mistake, not a request to empty the block.
      if (!CONTENT_FIELDS.some((key) => rest[key] !== undefined)) {
        if (rest.type === undefined) throw new Error("Nothing to update: pass block fields or markdown.");
        rest = retypeSpec(list[at].html, rest.type);
      }
      // New text without a type keeps the block's type (a heading stays a heading).
      // Fields that only make sense for one kind (rows, src, block-level html)
      // say what the block becomes instead.
      if (rest.markdown === undefined && rest.type === undefined) {
        const current = blockTypeOf(list[at].html);
        if (Array.isArray(rest.items)) rest.type = current === "ol" || current === "todo" ? current : "ul";
        else if (fallbackKind(rest) === "p") rest.type = TYPE_ALIASES[current] && current !== "image" && current !== "divider" ? current : "p";
      }
      const specs = specsFrom({ blocks: rest.markdown === undefined ? [rest] : undefined, markdown: rest.markdown });
      if (!specs.length) throw new Error("Nothing to update: pass block fields or markdown.");
      const [first, ...more] = specs;
      list[at] = { ...list[at], html: specHtml(first) };
      const added = more.map((spec) => ({ id: newBlockId(), html: specHtml(spec) }));
      return {
        blocks: added.length ? list.slice(0, at + 1).concat(added, list.slice(at + 1)) : list,
        ids: [list[at].id].concat(added.map((b) => b.id)),
      };
    });
  }

  /** Check or uncheck one item of a to-do list block (`item` is its 0-based index among top-level items). */
  setChecked({ id, item = 0, checked = true }: { id?: unknown; item?: unknown; checked?: unknown } = {}): Promise<BlockEditResult> {
    return this.editBlocks((list) => {
      const at = indexOfBlock(list, id);
      list[at] = { ...list[at], html: setItemChecked(list[at].html, Number(item), !!checked) };
      return { blocks: list, ids: [list[at].id] };
    });
  }

  deleteBlocks({ ids }: { ids?: unknown } = {}): Promise<BlockEditResult> {
    return this.editBlocks((list) => {
      if (ids === undefined || ids === null) throw new Error("Pass ids: the blocks to delete.");
      const gone = knownIdSet(list, ids);
      const kept = list.filter((b) => !gone.has(b.id));
      return { blocks: kept.length ? kept : [{ id: newBlockId(), html: "<p><br></p>" }], ids: [] };
    });
  }

  /** Move blocks (kept in their current relative order) after/before another block, or to an index. */
  moveBlocks({ ids, afterId, beforeId, index }: { ids?: unknown } & BlockPosition = {}): Promise<BlockEditResult> {
    return this.editBlocks((list) => {
      if (ids === undefined || ids === null) throw new Error("Pass ids: the blocks to move.");
      const moving = knownIdSet(list, ids);
      if (moving.has(String(afterId)) || moving.has(String(beforeId))) throw new Error("A block can't be moved next to itself.");
      const picked = list.filter((b) => moving.has(b.id));
      const rest = list.filter((b) => !moving.has(b.id));
      const at = resolvePosition(rest, { afterId, beforeId, index });
      return { blocks: rest.slice(0, at).concat(picked, rest.slice(at)), ids: picked.map((b) => b.id) };
    });
  }

  /** Replace the whole document with Markdown (or specs). */
  setMarkdown({ markdown, blocks, replace }: BlockSource & { replace?: unknown } = {}): Promise<BlockEditResult> {
    return this.editBlocks((list) => {
      const specs = specsFrom(expandImageRefs({ blocks, markdown }, list));
      const htmls = (specs.length ? specs : [{ type: "p", text: "" }]).map(specHtml);
      // Open editors keep no undo for it, so replacing content takes an explicit `replace: true`.
      const empty = list.every((b) => isEmptyLine(b.html));
      const same = htmls.length === list.length && htmls.every((html, i) => sameBlockHtml(list[i].html, html));
      if (!empty && !same && replace !== true) {
        throw new Error("setMarkdown replaces the whole document, which already has content. Edit it with updateBlock / insertBlocks / deleteBlocks, or pass replace: true if the user asked to replace it.");
      }
      // Not a wipe-and-replace: unchanged blocks keep their ids, changed ones
      // are updated in place, and only the rest is inserted or removed -- so
      // open editors (and anyone typing) see just what actually changed.
      const next = mergeBlockList(list, htmls);
      return { blocks: next, ids: next.map((b) => b.id) };
    });
  }

  /** The whole document as Markdown, long `data:` images abbreviated as in `listBlocks`. */
  async getMarkdown(): Promise<string> {
    const doc = await this.loadBlockDocument();
    const hint = "The document's Markdown exceeds 24 MiB for one reply. Read it in pages with listBlocks({ offset, limit }), or use getDocument() for raw stored HTML.";
    let md: string;
    try {
      md = htmlToMarkdown(doc.blocks.map((b) => b.html).join(""), { abbreviateImages: true, maxChars: MAX_DOCUMENT_BYTES });
    } catch (error) {
      if (error instanceof MarkdownLimitError) throw new DocumentLimitError("read_too_large", hint);
      throw error;
    }
    if (textBytes(md) > MAX_DOCUMENT_BYTES) throw new DocumentLimitError("read_too_large", hint);
    return md;
  }

  // `locked`: already inside the mutation queue (editBlocks).
  async loadBlockDocument(locked = false): Promise<BlockDocument> {
    const doc = await this.store.load();
    if (doc) return doc;
    return locked ? this.migrateLegacyLocked() : this.mutations.run(() => this.migrateLegacyLocked());
  }

  // A document from before blocks (the legacy `content` HTML) is converted
  // here when the block API reaches it before any editor has: one block per
  // top-level element, as the editor's own conversion makes them.
  async migrateLegacyLocked(): Promise<BlockDocument> {
    const existing = await this.store.load();
    if (existing) return existing;
    const legacy = await this.loadDocument();
    const content = stripUnsafe(String((legacy.blocks === null && legacy.legacyContent) || "")).trim();
    const empty: BlockDocument = { revision: 0, title: legacy.title || DEFAULT_TITLE, blocks: [], lastModified: null };
    if (!content) return empty;
    const doc: StoredDocument = { ...empty, revision: 1, blocks: splitTopLevelHtml(content).map((html) => ({ id: newBlockId(), html, version: 1 })), lastModified: Date.now() };
    await this.store.save(null, doc);
    this.broadcast({ type: "snapshot", senderId: "agent", document: doc });
    return doc;
  }

  // Runs `edit(list)` on a copy of the block list inside the mutation
  // queue, which returns the list as it should be (and the ids to report),
  // then stores and broadcasts exactly what changed, versioned like any
  // other edit.
  editBlocks(edit: (list: BlockContent[]) => { blocks: BlockContent[]; ids: string[] }): Promise<BlockEditResult> {
    return this.mutations.run(async (): Promise<BlockEditResult> => {
      const doc = await this.loadBlockDocument(true);
      const before = new Map(doc.blocks.map((b) => [b.id, b]));
      const edited = edit(doc.blocks.map((b) => ({ id: b.id, html: b.html })));
      const { ids } = edited;
      const upserts: StoredBlock[] = [];
      const blocks = edited.blocks.map((b) => {
        const old = before.get(b.id);
        if (old && sameBlockHtml(old.html, b.html)) return old;
        const next = { id: b.id, html: b.html, version: (old?.version || 0) + 1 };
        upserts.push(next);
        return next;
      });
      const keptIds = new Set(blocks.map((b) => b.id));
      const deletedIds = doc.blocks.filter((b) => !keptIds.has(b.id)).map((b) => b.id);
      const order = blocks.map((b) => b.id);
      const changed = upserts.length || deletedIds.length ||
        order.join("\n") !== doc.blocks.map((b) => b.id).join("\n");
      if (!changed) return { status: "unchanged", revision: doc.revision, ids };
      const next: StoredDocument = { revision: doc.revision + 1, title: doc.title, blocks, lastModified: Date.now() };
      await this.store.save(doc, next);
      const event: OperationEvent = { type: "operation", senderId: "agent", revision: next.revision, title: next.title, upserts, deletedIds, order, lastModified: next.lastModified };
      if (doc.revision === 0 || !operationMessageFits(event)) this.broadcast({ type: "snapshot", senderId: "agent", document: next });
      else this.broadcast(event);
      return { status: "applied", revision: next.revision, ids };
    });
  }
}

/* ── Documents from earlier editors ─────────────────────────────────────── */

/**
 * `doc` as the current editor shows it, or null when it already is. Earlier Docs editors stored
 * blocks that don't survive an HTML parse: a list inside a paragraph, a bare image (see
 * repairBlockHtml). The first block a repair yields keeps the id, at a new version; the rest are
 * new blocks after it. The old title field's text is left in `title`: it named the document, like
 * the gadget's own name now does, and was never part of the page or its exports.
 */
export function upgradeStoredDocument(doc: StoredDocument): StoredDocument | null {
  let changed = false;
  const blocks: StoredBlock[] = [];
  for (const block of doc.blocks) {
    const pieces = repairBlockHtml(block.html);
    if (pieces.length === 1 && pieces[0] === block.html) {
      blocks.push(block);
      continue;
    }
    changed = true;
    pieces.forEach((html, i) => blocks.push(i ? { id: newBlockId(), html, version: 1 } : { ...block, html, version: block.version + 1 }));
  }
  return changed ? { ...doc, revision: doc.revision + 1, blocks } : null;
}

/* ── Settings and stored blocks ─────────────────────────────────────────── */

// The block ids an agent passes: a list, or one id on its own.
const idSet = (ids: unknown) => new Set((Array.isArray(ids) ? ids : [ids]).map(String));
// `ids` as idSet reads them, each the id of a block in `list` (one pass: a long list is fine).
function knownIdSet(list: BlockContent[], ids: unknown): Set<string> {
  const wanted = idSet(ids), present = new Set(list.map((b) => b.id));
  for (const id of wanted) if (!present.has(id)) throw new Error("Unknown block id: " + id);
  return wanted;
}

// A page's `offset` or `limit`, as an agent passes it.
function pageBound(value: unknown, name: string): number {
  const n = Math.trunc(Number(value));
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

// `items` from `offset` on (all, without it), `limit` of them at most (the rest, without it).
function slicePage<T>(items: T[], offset?: unknown, limit?: unknown): T[] {
  const start = offset === undefined || offset === null ? 0 : pageBound(offset, "offset");
  if (limit !== undefined && limit !== null) return items.slice(start, start + pageBound(limit, "limit"));
  return start ? items.slice(start) : items;
}

// `blocks` described for one reply, which a Workers RPC message must hold: past MAX_DOCUMENT_BYTES
// it is refused, before the rest are converted, with `hint` (how to read them in pages) -- or
// `singleBlockHint` when a block alone is too large, which no page helps.
function describePage(blocks: StoredBlock[], parts: { html: boolean; markdown: boolean }, hint: string, singleBlockHint: string): BlockDescription[] {
  const replyBytes = 256;
  let bytes = replyBytes;
  return blocks.map((block) => {
    const fixedBytes = blockDescriptionBytes({ id: block.id, type: blockTypeOf(block.html), version: block.version, html: parts.html ? block.html : undefined });
    const singleRemaining = MAX_DOCUMENT_BYTES - replyBytes - fixedBytes;
    if (singleRemaining < 0) throw new DocumentLimitError("read_too_large", singleBlockHint);
    const pageRemaining = MAX_DOCUMENT_BYTES - bytes - fixedBytes;
    if (pageRemaining < 0 && !parts.markdown) throw new DocumentLimitError("read_too_large", hint);
    let description: BlockDescription;
    try {
      description = describeBlock(block, parts.html, parts.markdown, Math.max(0, pageRemaining));
    } catch (error) {
      if (!(error instanceof MarkdownLimitError)) throw error;
      throw new DocumentLimitError("read_too_large", error.minChars > singleRemaining ? singleBlockHint : hint);
    }
    const size = fixedBytes + (description.markdown === undefined ? 0 : textBytes(description.markdown));
    if (replyBytes + size > MAX_DOCUMENT_BYTES) throw new DocumentLimitError("read_too_large", singleBlockHint);
    bytes += size;
    if (bytes > MAX_DOCUMENT_BYTES) throw new DocumentLimitError("read_too_large", hint);
    return description;
  });
}

const FONTS = new Set<unknown>(["sans", "serif", "mono"] satisfies DocFont[]);
const isFont = (value: unknown): value is DocFont => FONTS.has(value);

function cleanDocumentTitle(title: unknown): string {
  return String(title || DEFAULT_TITLE).slice(0, MAX_TITLE_LENGTH);
}

function cleanSettings(value: unknown): DocSettings {
  const settings = isRecord(value) ? value : {};
  return { font: isFont(settings.font) ? settings.font : "sans", wide: settings.wide === true, revision: Number.isSafeInteger(settings.revision) ? settings.revision as number : 0 };
}

// The blocks of an incoming document or operation, as far as they can be
// trusted: a non-empty id (its first 100 UTF-16 units, exactly: a block saved
// under an id that ends in half an emoji keeps that id, and storage keys and
// anchors both hold it) seen once, and a well-formed base version, with what
// the editor would scrub on display
// removed from the HTML (so the exports, which read stored HTML, never see
// it), and kept to one top-level block, as the editor holds it (loose text or
// inline tags wrapped in a <p>): an editor shows only its first element, so
// the exports and agents can't read anything more. The editor's own HTML
// passes through unchanged. A block over 10M characters is refused, not
// dropped: dropped, its editor would see it never saved and send it again
// and again. One `prevBlocks` holds so already may still shrink, in stages.
function sanitizeBlocks(blocks: unknown, prevBlocks?: readonly StoredBlock[]): BlockUpsert[] {
  if (!Array.isArray(blocks)) return [];
  const result: BlockUpsert[] = [];
  const seen = new Set<string>();
  for (const value of blocks) {
    const block = isRecord(value) ? value : null;
    const id = String(block?.id || "").slice(0, 100);
    const html = String(block?.html || "");
    if (!id || seen.has(id)) continue;
    if (html.length > MAX_BLOCK_CHARS && html.length > (prevBlocks?.find((b) => b.id === id)?.html.length ?? 0)) {
      throw new DocumentLimitError("block_too_large", "A block is too large to save: it holds more than 10M characters.");
    }
    seen.add(id);
    result.push({ id, html: splitTopLevelHtml(stripUnsafe(html))[0], baseVersion: normalizeBaseVersion(block?.baseVersion) });
  }
  return result;
}

/* ── Exports ────────────────────────────────────────────────────────────── */

// An export format as the Workshop lists it: a `server` format is produced by ExportHandler.export,
// a `browser` one by the client, opened with `gadgetExportFormatId` set.
interface ExportFormat {
  id: string;
  label: string;
  mode: "server" | "browser";
  contentType: string;
  fileExtension: string;
}

const DOC_EXPORT_FORMATS: ExportFormat[] = [
  { id: "markdown", label: "Markdown", mode: "server", contentType: "text/markdown", fileExtension: ".md" },
  { id: "html", label: "HTML", mode: "browser", contentType: "text/html", fileExtension: ".html" },
  { id: "pdf", label: "PDF", mode: "browser", contentType: "application/pdf", fileExtension: ".pdf" },
  { id: "docx", label: "Word", mode: "server", contentType: DOCX_CONTENT_TYPE, fileExtension: ".docx" },
];

export class ExportHandler extends WorkerEntrypoint {
  async getExportFormats(): Promise<ExportFormat[]> {
    return DOC_EXPORT_FORMATS;
  }

  async export(gadget: GadgetStub, id: string): Promise<ReadableStream<Uint8Array>> {
    if (id !== "markdown" && id !== "docx") throw new Error("Unsupported document export format: " + id);
    if (id === "docx") {
      const [document, settings] = await Promise.all([gadget.getDocument(), gadget.getSettings()]);
      return documentToDocx(document, settings);
    }
    const document = await gadget.getDocument();
    const html = document.blocks ? document.blocks.map((block) => block.html).join("") : document.legacyContent || "";
    try {
      return new Response(htmlToMarkdown(html, { maxChars: 64 * 1024 * 1024 })).body!;
    } catch (error) {
      if (error instanceof MarkdownLimitError) {
        throw new DocumentLimitError("read_too_large", "The document's tables are too large to export as Markdown.");
      }
      throw error;
    }
  }
}
