import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import { richTextFields } from "./rich-text";
import { readBytesCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import {
  asset,
  deliveryUrl,
  assertId,
  collectionPath,
  canGet,
  draftSnapshot,
  discussionThreads,
  type ThreadPages,
  deletesNote,
  drafts,
  ensureParent,
  entry,
  entryPath,
  assignmentEntry,
  flattenTerms,
  termInventory,
  modelPath,
  sizedPage,
  bylinePage,
  taxonomyGroup,
  privateNeed,
  ownerOnlyNeed,
  type Need,
} from "./access";
import type { Grant, Ref } from "./resources";
import type { Change } from "./writes";
import { deletesComments } from "./policy";
import {
  entryTitle,
  editTaxonomy,
  bylineUrlMatches,
  unavailableBylines,
  editedRedirectPaths,
  redirectConfig,
  menuNeeds,
  menuUrl,
  changesAllMenuItems,
  matchesMedia,
  mediaMoves,
  previewCatalog,
  previewCollectionSettings,
  assignsCollectionField,
  targetsCollectionModel,
  systemDate,
  previewTermUpdates,
  setsTermParent,
  termInputIssue,
  validTermLocale,
  matchesLayoutDeletion,
  sameResource,
} from "./simulation";
import {
  digest,
  filePath,
  storagePath,
  maxManifestBytes,
  obj,
  pick,
  ProviderError,
  route,
  rows,
  segment as seg,
  sha256Hex,
  supportsResourceKey,
  str,
  temporary,
  type Data,
  type Source,
} from "./wire";

// The transition scan has its own provider cursor. Never pass a cursor for
// one status filter to a query with a different filter.
type TransitionCursor = { main?: string; scan: string; remaining: string[] };
type OrderedEntryCursor = { main: string; allStatuses: true };
// The last delivered page joins the saved-ID set only when the caller resumes.
// A denied observation must leave that page available for a retry.
type PreviewState = { shown: Set<string>; previewIds: string[] };
type RedirectScan = { next: string; remaining: Set<string>; seen: Set<string> };
type InboxCursor = {
  main?: string;
  sources: Record<string, string>;
  emitted: string[];
  remaining: string[];
};
export type Result = {
  domainCreatedAt?: Map<string, string>;
  value: unknown;
  needs: Need[];
  cursor?:
    | string
    | ((TransitionCursor | OrderedEntryCursor | { main?: string } | InboxCursor) & {
        preview?: PreviewState;
        /** A changed decision can make an earlier, hidden thread visible. */
        discussionDecisions?: string[];
        /** Queued edits already considered for each redirect in this search. */
        redirectEdits?: Map<string, string>;
        redirectScan?: RedirectScan;
        /** Keep outstanding IDs across approval or rejection of their actions. */
        deferredRedirects?: Set<string>;
        /** Provider matches consumed but hidden by a pending edit or deletion. */
        hiddenRedirects?: Map<string, string>;
      });
  /** Rows fetched outside the provider's filtered page, before the preview is filtered. */
  supplementalIds?: Set<string>;
  staleActions?: Set<string>;
  /** EmDash breaks field position ties by creation time. Keep it out of the public field projection. */
  fieldCreatedAt?: Map<string, string>;
  /** Identity for an editor precondition, kept outside the public field projection. */
  modelId?: string;
  titleField?: string;
  /** Keep fallback values for pending edits separate from the RPC summary. */
  titleSources?: Map<string, Data>;
};
export const roles = ["", "subscriber", "contributor", "author", "editor", "admin"];
/** Workshop's per-action upload limit applies equally to buffers and streams. */
export const maxQueuedFileBytes = 16 * 1024 * 1024;
export const transfer = "admin/transfer/";
export const usage = "admin/media-usage/";
export const record = (d: Data) => obj(d.item ?? d.operation ?? d.taxonomy ?? d);
export const assetKeys = "id filename size alt caption focalX focalY folderId";
function publicMediaUrl(api: Source, item: Data) {
  // Lists include a relative URL, but the single-asset route returns only
  // a storage key. Never substitute a public link for an explicit signed URL.
  if (item.url == null && !item.storageKey) return null;
  if (typeof item.url === "string" && !item.url.trim()) return null;
  try {
    const url = new URL(deliveryUrl(api, item));
    return url.username || url.password || url.search || url.hash ? null : url.href;
  } catch {
    // Invalid delivery locations do not prevent reading the metadata.
    return null;
  }
}

/** The optimistic precondition includes the identity of the storage object
 * and all the saved metadata a file replacement overwrites. */
export async function replacementVersion(api: Source, item: Data) {
  if (
    typeof item.contentHash !== "string" ||
    !item.contentHash.trim() ||
    typeof item.storageKey !== "string" ||
    !item.storageKey ||
    (item.status !== undefined && item.status !== "ready")
  )
    return;
  return digest([
    api.origin,
    pick(item, "id storageKey mimeType contentHash size width height focalX focalY"),
  ]);
}

function media(x: Data, api: Source) {
  return {
    ...pick(x, assetKeys),
    contentType: x.mimeType,
    width: x.width ?? undefined,
    height: x.height ?? undefined,
    url: publicMediaUrl(api, x),
  };
}
/** A pending upload may have resolved by submission. Pending folders can
 * be referenced before their IDs are known. */
export function mediaMoveIssue({ id, folderId }: Data) {
  for (const key of folderId === null ? [id] : [id, folderId]) {
    if (typeof key !== "string" || !key.trim() || !(temporary(key) || supportsResourceKey(key)))
      return "Choose a valid asset ID and a folder ID or null.";
  }
  if (folderId === "unfiled") return "Pass null to move the asset out of its folder.";
  if (typeof folderId === "string" && folderId.length > 64)
    return "Choose a media folder ID of at most 64 characters.";
}

/** A refused move stops the batch for the whole binding, even if the
 * asset that blocked it is outside the current page or folder. */
export async function effectiveMediaChanges(
  api: Source,
  pending: Change[],
  sources: Map<string, Data>,
) {
  let inventory: Map<string, string> | undefined;
  const verified = new Set<string>();
  const deleted = new Set<string>();
  for (const [index, change] of pending.entries()) {
    const { ref, method, args } = change;
    if (ref.kind === "Asset" && method === "delete") deleted.add(str(ref.id));
    try {
      const creating = ref.kind === "MediaLibrary" && method === "createFolder";
      if (
        creating ||
        (ref.kind === "MediaFolder" && (method === "rename" || method === "delete"))
      ) {
        // Read the complete inventory once, then replay earlier name changes
        // and deletions in approval order, including provisional folders.
        if (!inventory) {
          const { items } = await collectRows((cursor) =>
            api.get("media/folders", { limit: 100, cursor }),
          );
          inventory = new Map(items.map((row) => [str(row.id), folderNameKey(str(row.name))]));
        }
        const id = creating ? change.key : str(ref.id);
        if (!creating && !inventory.has(id)) return pending.slice(0, index);
        if (method === "delete") {
          inventory.delete(id);
          continue;
        }
        const name = mediaFolderName(args.name);
        if (!name) return pending.slice(0, index);
        const key = folderNameKey(name);
        for (const [other, existing] of inventory)
          if (other !== id && existing === key) return pending.slice(0, index);
        inventory.set(id, key);
      }
      if (ref.kind !== "MediaLibrary" || method !== "move") continue;
      if (mediaMoveIssue(args)) return pending.slice(0, index);
      const id = str(args.id);
      if (temporary(id) || deleted.has(id)) return pending.slice(0, index);
      if (args.folderId !== null) {
        const folder = str(args.folderId);
        if (inventory) {
          if (!inventory.has(folder)) return pending.slice(0, index);
        } else if (!verified.has(folder)) {
          if (temporary(folder)) return pending.slice(0, index);
          await ensureParent(api, { kind: "Asset", folder });
          verified.add(folder);
        }
      }
      if (!sources.has(id)) {
        const row = await asset(api, { kind: "Asset", id });
        sources.set(id, pick(row, assetKeys + " status storageKey mimeType width height url"));
      }
    } catch {
      // Only supplemental preview checks run here. The requested read
      // still runs separately and propagates its own errors and permissions.
      return pending.slice(0, index);
    }
  }
  return pending;
}

/** A filtered folder page omits incoming assets. Reuse the source checked
 * in this read. Existing members stay on their provider page. */
export function includeIncomingMedia(
  api: Source,
  base: Result,
  target: string | null,
  args: Data,
  pending: Change[],
  sources: Map<string, Data>,
) {
  const options = obj(args.options ?? {});
  const items = rows(base.value);
  for (const [id, folder] of mediaMoves(pending)) {
    const saved = sources.get(id);
    if (!saved || folder !== target || items.some((item) => item.id === id)) continue;
    if ((saved.folderId ?? null) === target || !matchesMedia(saved, options)) continue;
    if (saved.status && saved.status !== "ready") continue;
    items.unshift(media(saved, api));
  }
  base.value = items;
}

export const termKeys = "id slug label locale parentId description";
export const menuKeys = "id name label locale";
export const taxonomyKeys = "id name label labelSingular locale hierarchical collections";
const bylineKeys =
  "id displayName slug locale userId isGuest bio avatarMediaId websiteUrl customFields";
// Search returns locale-aware site paths, not gadget-relative routes.
function searchLink(api: Source, path: unknown) {
  if (typeof path !== "string" || !path.trim()) return {};
  try {
    const url = new URL(path, api.origin);
    if (url.origin === api.origin && !url.username && !url.password) return { url: url.href };
  } catch {
    // A malformed route does not make the match unusable.
  }
  return {};
}
/** A content grant can read or edit entries without permission to discover their schema. */
export async function entryModel(api: Source, r: Ref, withFields = false) {
  try {
    const path = modelPath(r.collection ?? r.id);
    const model = record(
      withFields ? await api.get(path, { includeFields: true }) : await api.get(path),
    );
    if (r.collectionId) assertId(model, r.collectionId);
    return model;
  } catch (error) {
    if (!(error instanceof ProviderError && error.status === 403)) throw error;
    return undefined;
  }
}

// The content and media list APIs reject q when it trims to an empty string.
function listSearch(value: unknown) {
  const q = String(value ?? "").trim();
  return q ? { q } : {};
}

export function mediaFolderName(value: unknown) {
  const name = typeof value === "string" ? value.trim() : "";
  return name && name.length <= 200 ? name : undefined;
}

function folderNameKey(value: string) {
  return value.trim().normalize("NFKC").toLowerCase();
}

function configuredTitle(model?: Data) {
  return typeof model?.titleField === "string" ? model.titleField : undefined;
}

/** EmDash converts rich text on the server. A pending field can only be read as supplied. */
export async function prepareEntryRead(
  api: Source,
  r: Ref,
  options: Data,
  pending: Change[],
  { stale, comparison, saved }: { stale?: Set<string>; comparison?: boolean; saved?: Data } = {},
) {
  const fields = new Map<string, unknown>();
  for (const change of pending) {
    if (stale?.has(change.key) || (comparison && change.stagesDraft === false)) continue;
    const patch =
      change.method === "createDraft" && change.key === r.id
        ? change.args.input
        : change.method === "update" && sameResource(r, change)
          ? change.args.changes
          : undefined;
    if (patch)
      for (const [name, value] of Object.entries(obj(obj(patch).fields ?? {})))
        fields.set(name, value);
  }
  if (!fields.size && comparison) return undefined;
  const model = await entryModel(api, r, fields.size > 0);
  if (fields.size) {
    const markdown = options.richText === "markdown";
    const formats = richTextFields(model, Object.fromEntries(fields), saved);
    const unavailable = markdown ? formats.portable : formats.markdown;
    if (markdown && !model) {
      // Without a schema we cannot distinguish Portable Text and ordinary arrays.
      for (const [name, value] of fields) if (Array.isArray(value)) unavailable.add(name);
    }
    if (unavailable.size)
      throw new Error(
        (markdown ? "Markdown" : "Portable Text") +
          " is unavailable for pending fields " +
          [...unavailable].join(", ") +
          ". Read the supplied format or wait for EmDash to save the edit.",
      );
  }
  return configuredTitle(model);
}

const summary = (x: Data, titleField?: string) => {
  return {
    ...pick(x, "id slug locale status deletedAt"),
    title: entryTitle(obj(x.data ?? {}), x.slug, titleField),
  };
};
const person = (x: Data) => pick(x, "id name");
/** Entry responses embed the first page under children for either direction.
 * Follow the same relation and direction EmDash uses for its list precondition. */
export async function references(
  api: Source,
  ref: Ref,
  item: Data,
  revision: string | undefined,
  { needs, model, fields }: { needs?: Need[]; model?: Data; fields?: string[] },
) {
  const selections = Object.entries(obj(item.references ?? {})).filter(
    ([key]) => !fields || fields.includes(key),
  );
  const result: [string, { ids: string[]; complete: boolean }][] = [];
  if (!model && selections.some(([, v]) => obj(v).nextCursor)) {
    try {
      model = record(await api.get(modelPath(ref.collection), { includeFields: true }));
    } catch (error) {
      // An editorial grant may see the first page without schema access.
      if (!(error instanceof ProviderError && error.status === 403)) throw error;
    }
  }
  let paged = false;
  for (const [key, value] of selections) {
    const selection = obj(value);
    const ids: string[] = [];
    const append = (items: unknown) => {
      for (const target of rows(items)) {
        const id = str(target.id);
        needs?.push(["reference-target", str(target.collection), id]);
        ids.push(id);
      }
    };
    append(selection.children);
    let cursor = selection.nextCursor;
    if (cursor && model) {
      const definition = rows(model.fields ?? []).find((f) => f.slug === key);
      const validation = obj(definition?.validation ?? {});
      if (validation.relation) {
        const side = validation.relationSide === "child" ? "parents" : "children";
        const path = entryPath(ref) + "/references/" + seg(validation.relation) + "/" + side;
        const seen = new Set<string>();
        while (cursor) {
          const token = str(cursor);
          if (seen.has(token) || seen.size >= 10)
            throw new Error("EmDash did not return a complete reference selection.");
          seen.add(token);
          const page = await api.get(path, { cursor: token, limit: 100 });
          paged = true;
          append(page[side]);
          cursor = page.nextCursor;
        }
      }
    }
    if (ids.length > 1000)
      throw new Error("EmDash returned more than 1,000 references for one field.");
    result.push([key, { ids, complete: !cursor }]);
  }
  if (paged && (await entry(api, ref)).revision !== revision)
    throw new Error("The entry changed while reading references. Read it again.");
  return Object.fromEntries(result);
}

/** A link can change at its opposite endpoint without bumping this entry's revision. */
export async function referenceConflict(
  api: Source,
  r: Ref,
  item: Data,
  revision: string | undefined,
  patches: Data,
  model?: Data,
) {
  if (!Object.keys(patches).length) return;
  if (!model) {
    try {
      model = record(await api.get(modelPath(r.collection), { includeFields: true }));
    } catch (error) {
      if (!(error instanceof ProviderError && error.status === 403)) throw error;
      return "Cannot verify the reference selection without schema access.";
    }
  }
  const current = await references(api, r, item, revision, { model, fields: Object.keys(patches) });
  const fields = rows(model.fields);
  for (const [name, patch] of Object.entries(patches)) {
    if (!Object.hasOwn(current, name) || !current[name].complete)
      return "Cannot replace an incomplete reference selection.";
    const expected = obj(patch).expected;
    const ids = current[name].ids;
    const definition = fields.find((f) => f.slug === name);
    const unordered = obj(definition?.validation ?? {}).relationSide === "child";
    if (
      !Array.isArray(expected) ||
      ids.length !== expected.length ||
      JSON.stringify(unordered ? ids.toSorted() : ids) !==
        JSON.stringify(unordered ? expected.toSorted() : expected)
    )
      return "The reference selection changed. Read references() again before saving.";
  }
}

// Inferred credits are display defaults, never part of EmDash's list precondition.
function savedCredits(item: Data) {
  return rows(item.bylines ?? [])
    .filter((b) => b.source !== "inferred")
    .map((b) => ({ bylineId: str(obj(b.byline).id), roleLabel: b.roleLabel ?? null }));
}

/** Deleting a byline removes its credits without changing the entry revision. */
export function bylineConflict(item: Data, changes: Data) {
  if (!changes.bylines) return false;
  const expected = rows(obj(changes.bylines).expected).map((b) => ({
    bylineId: b.bylineId,
    roleLabel: b.roleLabel ?? null,
  }));
  return JSON.stringify(savedCredits(item)) !== JSON.stringify(expected);
}

export function details(item: Data, revision?: string, titleField?: string) {
  return {
    ...summary(item, titleField),
    ...pick(item, "authorId createdAt updatedAt"),
    scheduledAt: item.scheduledAt ?? undefined,
    publishedAt: item.publishedAt ?? undefined,
    seo: item.seo ?? undefined,
    fields: item.data,
    revision,
    bylines: savedCredits(item),
  };
}
function sectionInfo(row: Data) {
  const section = pick(row, "id slug title content keywords description previewUrl source themeId");
  // EmDash 1.7.1 embeds the raw storage key under a legacy delivery route.
  const legacy = "/_emdash/media/";
  if (typeof section.previewUrl === "string" && section.previewUrl.startsWith(legacy)) {
    const key = section.previewUrl.slice(legacy.length);
    section.previewUrl = "/_emdash/api/media/file/" + storagePath(key);
  }
  return section;
}
function activeBlockVersion(versions: Data[], currentVersion: unknown) {
  return versions.find((v) => v.active) ?? versions.find((v) => v.version === currentVersion);
}
export function blockDetails(b: Data) {
  const versions = rows(b.versions);
  const current = activeBlockVersion(versions, b.currentVersion);
  if (!current) throw new Error("EmDash returned no active block version.");
  return {
    ...pick(b, "slug label description icon category"),
    fields: current.fields,
    activeVersion: current.version,
    fingerprint: current.fingerprint,
    versions: versions.map((v) => pick(v, "version fields fingerprint")),
  };
}
function projectField(f: Data) {
  return {
    ...pick(
      f,
      "id slug label type required unique defaultValue validation widget options sortOrder searchable indexed translatable",
    ),
    blockTypes: f.blockTypes ? rows(f.blockTypes).map(blockDetails) : undefined,
  };
}
/** Read the same relation inventory as EmDash's deletion dialog, including unbound relations. */
export async function collectionDeletion(api: Source, slug: string) {
  const saved = await currentRow(api.get(modelPath(slug), { includeFields: true }));
  if (!saved) throw new ActionApplyError("The collection is missing. Review the schema again.");
  const target = record(saved);
  const models = new Map([[slug, target]]);
  let inventory: Data;
  try {
    inventory = await api.get("relations", { collection: slug });
  } catch (error) {
    if (error instanceof ProviderError && [403, 404].includes(error.status))
      throw new ActionApplyError(
        "Cannot review deletion without access to EmDash's relations API. Use the site's schema editor.",
      );
    throw error;
  }
  const removedFields = rows(target.fields).map((field) => ({
    name: slug + "." + str(field.slug),
    id: str(field.id),
  }));
  const removedRelations = [];
  for (const relation of rows(inventory.relations)) {
    const boundFields = [];
    for (const binding of rows(relation.boundFields)) {
      const collection = str(binding.collectionSlug);
      const fieldSlug = str(binding.fieldSlug);
      let model = models.get(collection);
      if (!model) {
        model = record(await api.get(modelPath(collection), { includeFields: true }));
        models.set(collection, model);
      }
      const field = rows(model.fields).find((f) => f.slug === fieldSlug);
      if (!field || obj(field.validation ?? {}).relation !== relation.slug)
        throw new ActionApplyError("A relation binding changed. Review the deletion again.");
      const name = collection + "." + fieldSlug;
      boundFields.push({ name, side: str(binding.side) });
      if (collection !== slug) removedFields.push({ name, id: str(field.id) });
    }
    removedRelations.push({
      id: str(relation.id),
      slug: str(relation.slug),
      parent: str(relation.parentCollection),
      child: str(relation.childCollection),
      links: relation.linkCount,
      boundFields: boundFields.toSorted((a, b) => a.name.localeCompare(b.name)),
    });
  }
  // The active listing can silently omit drafts. A successful Trash
  // read proves draft access and covers recoverable entries which EmDash's
  // own non-forced delete would otherwise permanently erase.
  const path = collectionPath(slug);
  try {
    const entries = await api.get(path, { limit: 1 });
    if (rows(entries.items).length || entries.nextCursor)
      throw new ActionApplyError(
        "This collection has content. Only empty collections can be deleted.",
      );
    const trash = await api.get(path + "/trash", { limit: 1 });
    if (rows(trash.items).length || trash.nextCursor)
      throw new ActionApplyError(
        "This collection has recoverable entries in Trash. Review them in EmDash before deleting the collection.",
      );
  } catch (error) {
    if (error instanceof ResponseTooLargeError)
      throw new ActionApplyError(
        "A content listing was too large to verify emptiness. Inspect the collection and its Trash in EmDash.",
      );
    if (error instanceof ProviderError && error.status === 403)
      throw new ActionApplyError(
        "Draft access is required to verify that the collection and Trash are empty.",
      );
    throw error;
  }
  return {
    collectionId: str(target.id),
    removedFields: removedFields.toSorted((a, b) => a.name.localeCompare(b.name)),
    removedRelations: removedRelations.toSorted((a, b) => a.id.localeCompare(b.id)),
  };
}

export function matchesCollectionDeletion(
  current: Awaited<ReturnType<typeof collectionDeletion>>,
  saved: Data,
) {
  return (
    current.collectionId === saved.collectionId &&
    JSON.stringify(current.removedFields) === JSON.stringify(saved.removedFields) &&
    JSON.stringify(current.removedRelations) === JSON.stringify(saved.removedRelations)
  );
}

/** Resolve an approved name immediately before dispatch. A missing target
 * cannot be retried safely after another editor reuses its name. */
export async function currentRow<T extends Data>(request: Promise<T>) {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ProviderError && error.status === 404 && error.code === "NOT_FOUND")
      return undefined;
    throw error;
  }
}

/** Read one field by its exact slug, even for oversized collection schemas. */
export async function fieldTarget(api: Source, collection: unknown, slug: unknown) {
  const path = modelPath(collection) + "/fields/" + seg(slug);
  const data = await currentRow(api.get(path));
  const field = data && record(data);
  if (!field || field.slug !== slug || !field.id)
    throw new ActionApplyError("The field is missing. Read the collection fields again.");
  return { path, id: str(field.id), field };
}

/** Without a saved entry the provider may still generate or change block keys. */
export function checkAttachments(method: string, a: Data, data?: Data) {
  const fields: { slug: string; portable: boolean; orphan?: string }[] = [];
  function include(target: Data, orphan?: string) {
    if (target.type === "entry") return;
    const portable = target.type === "text" || target.type === "block";
    if (portable && !orphan) checkAttachment(data, target);
    fields.push({ slug: str(target.field), portable, orphan });
  }
  if (method === "start") include(obj(obj(a.options ?? {}).anchor ?? { type: "entry" }));
  if (method === "updateAnchors") {
    const changes = rows(a.changes);
    if (new Set(changes.map((x) => x.threadId)).size !== changes.length)
      throw new ActionApplyError("Choose each discussion thread just once per anchor update.");
    for (const change of changes)
      include(obj(change.anchor), change.state === "orphaned" ? str(change.threadId) : undefined);
  }
  return fields;
}

// Reusable blocks also have keys. A content-only token leaves schema checks
// to EmDash. An absent field and an inaccessible schema are different.
async function anchorFieldTypes(api: Source, r: Ref, names: string[]) {
  const types = new Map<string, unknown>();
  try {
    if (names.length > 1) {
      try {
        const model = await entryModel(api, r, true);
        if (!model) return;
        if (model.slug !== r.collection)
          throw new ActionApplyError("The discussion collection changed. Read the entry again.");
        for (const field of rows(model.fields)) types.set(str(field.slug), field.type);
        return types;
      } catch (e) {
        if (!(e instanceof ResponseTooLargeError)) throw e;
      }
    }
    for (const slug of names) {
      const data = await currentRow(api.get(modelPath(r.collection) + "/fields/" + seg(slug)));
      if (!data) continue;
      const field = record(data);
      if (field.slug !== slug)
        throw new ActionApplyError("The selected field changed. Reread the schema.");
      types.set(slug, field.type);
    }
    return types;
  } catch (error) {
    if (
      error instanceof ProviderError &&
      error.status === 403 &&
      (error.code === "INSUFFICIENT_SCOPE" || error.code === "FORBIDDEN")
    )
      return;
    if (error instanceof ResponseTooLargeError)
      throw new ActionApplyError(
        "The selected field exceeds the 2 MiB response limit. Review its anchors in EmDash.",
      );
    throw error;
  }
}

// Match the editor's Portable Text offsets. Inline objects and marks do
// not contribute any characters, and a block anchor may name a non-text block.
function checkAttachment(data: Data | undefined, target: Data) {
  if (target.type !== "block" && target.type !== "text") return;
  if (!data)
    throw new ActionApplyError(
      "Wait for EmDash to save the entry, then read it again before attaching a block or passage.",
    );
  const blocks = data[str(target.field)];
  const matches = Array.isArray(blocks) ? blocks.filter((b) => b?._key === target.blockKey) : [];
  if (matches.length !== 1)
    throw new ActionApplyError(
      "Cannot identify the anchored block. Reread the entry and choose a unique block key.",
    );
  if (target.type === "block") return;
  const [block] = matches;
  const text =
    block._type === "block" && Array.isArray(block.children)
      ? block.children
          .map((part: Data) =>
            part?._type === "span" && typeof part.text === "string" ? part.text : "",
          )
          .join("")
      : "";
  const { start, end, quote, prefix, suffix } = target;
  if (
    typeof start !== "number" ||
    typeof end !== "number" ||
    typeof quote !== "string" ||
    /[\uD800-\uDFFF]/u.test(quote) ||
    end > text.length ||
    text.slice(start, end) !== quote ||
    !text.endsWith(String(prefix), start) ||
    !text.startsWith(String(suffix), end)
  )
    throw new ActionApplyError(
      "The quoted passage or its context does not match this block. Reread the entry and check the offsets.",
    );
}

/** Use a fresh cache per preview or preflight. Thread and field permissions
 * can change independently of the entry revision. */
export function discussionChecks(api: Source, r: Ref, pages?: ThreadPages) {
  return {
    thread: discussionThreads(api, r, pages),
    types: new Map<string, ReturnType<typeof anchorFieldTypes>>(),
  };
}

/** Previews and writes must agree even if the schema changed without a revision bump. */
export async function checkSavedAttachments(
  api: Source,
  r: Ref,
  method: string,
  args: Data,
  item: Data,
  checks = discussionChecks(api, r),
) {
  const fields = checkAttachments(method, args, obj(item.data ?? {}));
  if (!fields.length) return;
  const names = [...new Set(fields.map((f) => f.slug))].toSorted();
  const key = JSON.stringify(names);
  const request = checks.types.get(key) ?? anchorFieldTypes(api, r, names);
  checks.types.set(key, request);
  const types = await request;
  if (!types) return;
  for (const { slug, portable, orphan } of fields) {
    if (types.has(slug) && (!portable || types.get(slug) === "portableText")) continue;
    if (orphan) {
      // Invalid anchors can remain orphaned only on their existing field.
      if (!temporary(orphan) && (await checks.thread(orphan))?.field === slug) continue;
      throw new ActionApplyError("Orphan the thread on its original field. Reread the discussion.");
    }
    if (!types.has(slug))
      throw new ActionApplyError("The field is missing. Read the collection fields again.");
    throw new ActionApplyError("Choose a Portable Text field for a block or text anchor.");
  }
}

/** An editor check only needs the selected fields. Requesting every field
 * also returns expanded block schemas that can exceed the response limit. */
export async function collectionForEdit(
  api: Source,
  slug: string,
  settings: Data,
  pending: Change[] = [],
) {
  const path = modelPath(slug);
  const read = async (target: string) => {
    try {
      return await currentRow(api.get(target));
    } catch (error) {
      if (error instanceof ResponseTooLargeError)
        throw new ActionApplyError(
          "The collection or selected field exceeds the 2 MiB response limit. Review the schema in EmDash.",
        );
      throw error;
    }
  };
  const row = await read(path);
  const saved = row && record(row);
  if (!saved || saved.slug !== slug || !saved.id)
    throw new ActionApplyError("The collection changed. Read the schema again.");
  if (Array.isArray(saved.fields)) return saved;
  const requested = new Set<string>();
  function select(patch: Data) {
    for (const key of ["titleField", "dateField"]) {
      const value = patch[key];
      if (key === "dateField" && systemDate(value)) continue;
      if (typeof value === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(value)) requested.add(value);
    }
  }
  select(settings);
  if (
    pending.some(
      (change) =>
        change.method === "deleteCollection" ||
        (change.method === "deleteField" && change.ref.id === slug),
    )
  )
    select(saved);
  for (const change of pending) {
    if (change.ref.id === slug && assignsCollectionField(change)) select(obj(change.args.settings));
  }
  const fields: Data[] = [];
  for (const name of requested) {
    const data = await read(path + "/fields/" + seg(name));
    if (!data) continue;
    const field = record(data);
    if (field.slug !== name)
      throw new ActionApplyError("The selected collection field changed. Reread the schema.");
    fields.push(field);
  }
  return { ...saved, fields };
}

/** EmDash resolves locale aliases on the slug route. A row in the complete
 * inventory can be shadowed by another translation at that same URL. */
export async function selectedTermRoute(api: Source, taxonomy: string, term: Data) {
  const resource = "taxonomies/" + seg(taxonomy) + "/terms/" + seg(term.slug);
  const query = { locale: str(term.locale) };
  const target = await currentRow(api.get(resource, query));
  if (target && obj(target.term).id === term.id) return { resource, query };
}

export async function memberTerm(api: Source, taxonomy: string, id: unknown) {
  const term = (await termInventory(api, taxonomy)).get(str(id));
  if (!term) throw new ActionApplyError("The term is outside the selected taxonomy.");
  return term;
}
// EmDash transfer format v1 orders every object's keys by UTF-16 code unit.
// Serialize entries directly: JSON.stringify on a reconstructed object would
// reorder numeric keys in principalMappings. Input is parsed REST JSON.
function canonicalJson(value: unknown, label: string, depth = 0): string {
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value))
      throw new Error("Invalid number in the EmDash " + label + ".");
    return JSON.stringify(value);
  }
  if (depth >= 64) throw new Error("EmDash " + label + " exceeds the format's nesting limit.");
  if (Array.isArray(value))
    return "[" + value.map((item) => canonicalJson(item, label, depth + 1)).join(",") + "]";
  const fields = obj(value);
  const entries = Object.keys(fields)
    .toSorted()
    .map((key) => JSON.stringify(key) + ":" + canonicalJson(fields[key], label, depth + 1));
  return "{" + entries.join(",") + "}";
}

export function menuFingerprint(items: unknown) {
  // Compare the persisted rows, including hierarchy and order, not resolved link previews.
  return digest(
    rows(items).map((item) =>
      pick(
        item,
        "id menuId parentId sortOrder type referenceCollection referenceId customUrl label titleAttr target cssClasses createdAt locale translationGroup",
      ),
    ),
  );
}

/** Bind area deletion to this exact ordered inventory, including widget configuration. */
export function widgetsVersion(api: Source, area: Data) {
  if (!Array.isArray(area.widgets) || !area.id) return undefined;
  return sha256Hex(canonicalJson([api.origin, area.id, area.name, area.widgets], "widget area"));
}

export function menuVersion(api: Source, menuId: unknown, baseline: string) {
  // Even two empty menus, or a replacement under the same name, are distinct.
  return digest([api.origin, str(menuId), baseline]);
}

export function sectionFingerprint(content: unknown) {
  if (!Array.isArray(content))
    throw new ActionApplyError("The section blocks are unavailable. Read the section again.");
  return sha256Hex(canonicalJson(content, "section"));
}

/** Compare in branch order. The next edit can depend on a pending block
 * replacement, but a rejected or stale replacement cannot supply its base. */
export async function checkSectionPreviews(base: Result, ref: Ref, pending: Change[]) {
  const listing = ref.kind === "Layout";
  for (const section of listing ? rows(base.value) : [obj(base.value)]) {
    let content = section.content;
    for (const change of pending) {
      if (
        change.ref.kind !== "Section" ||
        change.method !== "update" ||
        change.ref.id !== (listing ? section.slug : ref.id) ||
        (!temporary(change.ref.id) && change.targetId !== section.id) ||
        base.staleActions?.has(change.key)
      )
        continue;
      const next = obj(change.args.patch).content;
      if (next === undefined) continue;
      if (!Array.isArray(content) || (await sectionFingerprint(content)) !== change.sectionBaseline)
        (base.staleActions ??= new Set()).add(change.key);
      else content = next;
    }
  }
}

export async function verifiedImportPlan(api: Source, r: Ref) {
  const d = await api.get(transfer + "imports/" + seg(r.id) + "/plan");
  const plan = obj(d.plan);
  // The staged file and the operation row are read and updated separately.
  // Check the entire file, including fields omitted from the public result.
  const bytes = new TextEncoder().encode(canonicalJson(plan, "import plan"));
  if ("sha256:" + (await sha256Hex(bytes)) !== d.planDigest)
    throw new ActionApplyError(
      "The import plan does not match its digest. Reread plan() before editing or executing.",
    );
  const blockers = rows(plan.blockers ?? []);
  // The response includes space for its envelope. Execution reads only
  // the canonical file and cannot use that extra space.
  if (bytes.byteLength > maxManifestBytes)
    blockers.push({
      code: "plan_too_large",
      message:
        "This plan exceeds EmDash’s 8 MiB execution limit. Reduce the package and analyze it again before executing.",
    });
  return { plan, planDigest: d.planDigest, blockers, bytes };
}

function importSetting(value: unknown) {
  const setting = obj(value ?? {});
  return {
    ...(typeof setting.package === "string" && { package: setting.package.slice(0, 4096) }),
    ...(typeof setting.target === "string" && { target: setting.target.slice(0, 4096) }),
  };
}

export async function readTransferStatus(api: Source, r: Ref): Promise<Data> {
  const exporting = r.kind === "Export";
  const d = await route(
    api,
    exporting ? "site_export_status" : "site_import_status",
    exporting ? { operationId: r.id, advance: false } : { operationId: r.id },
    () => api.get(transfer + (exporting ? "exports/" : "imports/") + seg(r.id)),
  );
  assertId(record(d), r.id);
  return status(d);
}

export function status(d: Data) {
  const op = record(d);
  return {
    ...pick(op, "state stage progress"),
    id: op.id ?? op.operationId,
    errorCode: op.errorCode ?? obj(op.error ?? {}).code,
    packageDigest: op.packageDigest ?? undefined,
    planDigest: op.planDigest ?? undefined,
    nextRequestInMs: d.nextRequestInMs ?? op.nextRequestInMs ?? null,
  };
}
const clean = (x: unknown) =>
  x ? Object.fromEntries(Object.entries(obj(x)).filter(([key]) => !key.startsWith("_"))) : null;
const redirect = (x: Data) => pick(x, "id source destination type enabled groupName hits");

async function savedRedirect(api: Source, target: string, options: Data) {
  try {
    const data = await currentRow(api.get("redirects/" + seg(target)));
    const rule = data && record(data);
    if (rule?.id === target && (options.auto === undefined || options.auto === rule.auto))
      return rule;
  } catch (error) {
    if (!(error instanceof ResponseTooLargeError)) throw error;
  }
  return undefined;
}
const user = (x: Data) => ({
  ...pick(x, "id name email disabled lastLogin"),
  role: roles[Number(x.role) / 10],
});
const job = (x: Data) => ({
  ...pick(
    x,
    "collectionId collectionSlug contentId state phase nextAttemptAt leaseExpiresAt updatedAt",
  ),
  attempts: x.attemptCount,
});
const comment = (x: Data) =>
  pick(x, "id collection contentId body authorName authorEmail status createdAt");
const commentStatuses = ["pending", "approved", "spam", "trash"];

function moderationDecisions(pending: Change[]) {
  const decisions = new Map<string, string>();
  for (const { ref, method, args } of pending) {
    if (ref.kind !== "Moderation") continue;
    const ids = method === "bulk" && Array.isArray(args.ids) ? args.ids : [args.id];
    const action = method === "bulk" ? args.action : args.status;
    // Ignore malformed IDs in older queue records that could never apply.
    for (const id of ids)
      if (typeof id === "string" && id.trim())
        decisions.set(id, action === "approve" ? "approved" : str(action));
  }
  return decisions;
}

// An inbox has no unfiltered view. Scan at most one page per source status
// per next(), leaving collection and text matching to the site's database.
async function inbox(api: Source, options: Data, cursor: Result["cursor"], pending: Change[]) {
  const requestedStatus = str(options.status ?? "pending");
  const decisions = moderationDecisions(pending);
  const resume = typeof cursor === "object" && "sources" in cursor ? cursor : undefined;
  const emitted = new Set(resume?.emitted);
  const incoming = new Set(
    [...decisions]
      .filter(([id, next]) => next === requestedStatus && !emitted.has(id))
      .map(([id]) => id),
  );
  const load = (selected: string, token?: string) =>
    api.get("admin/comments", {
      ...pick(options, "collection search"),
      status: selected,
      limit: 40,
      cursor: token,
    });
  const main =
    resume && !resume.main
      ? { items: [] }
      : await load(requestedStatus, typeof cursor === "string" ? cursor : resume?.main);
  const items = rows(main.items)
    .filter((row) => {
      const id = str(row.id);
      if (emitted.has(id) || (decisions.get(id) ?? row.status) !== requestedStatus) return false;
      incoming.delete(id);
      emitted.add(id);
      return true;
    })
    .map(comment);
  // Source cursors may already be past a newly selected comment. Restart
  // only the secondary scans and preserve what this cursor has delivered.
  const covered = new Set(resume?.remaining);
  const scans = [...incoming].some((id) => !covered.has(id)) ? undefined : resume?.sources;
  const sources: Record<string, string> = {};
  for (const from of commentStatuses) {
    if (!incoming.size) break;
    if (from === requestedStatus || (scans && !scans[from])) continue;
    const page = await load(from, scans?.[from]);
    for (const row of rows(page.items)) {
      const id = str(row.id);
      if (!incoming.delete(id)) continue;
      items.push({ ...comment(row), status: requestedStatus });
      emitted.add(id);
    }
    if (page.nextCursor) sources[from] = str(page.nextCursor);
  }
  const next = main.nextCursor ? str(main.nextCursor) : undefined;
  const more = incoming.size && Object.keys(sources).length;
  const continuation =
    more || next
      ? {
          main: next,
          sources: more ? sources : {},
          emitted: [...emitted],
          remaining: [...incoming],
        }
      : undefined;
  return { items, continuation };
}

/** Load every page for array reads and identity checks. Cursor reads stay
 * lazy, and deliberately bounded queries such as revisions stay bounded. */
export async function collectRows(load: (cursor?: string) => Promise<Data>, key = "items") {
  const items: Data[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await load(cursor);
    items.push(...rows(page[key] ?? page.items));
    if (!page.nextCursor) break;
    cursor = str(page.nextCursor);
    if (seen.has(cursor) || seen.size >= 100 || items.length > 10000)
      throw new Error("EmDash did not return a complete list within the request limit.");
    seen.add(cursor);
  } while (cursor);
  return { items };
}

/** Keep row identity for approval and preview without adding it to the public list. */
export async function signupDomains(api: Source) {
  const { items } = await collectRows(
    (cursor) => api.get("admin/allowed-domains", cursor ? { cursor } : undefined),
    "domains",
  );
  const created = new Map<string, string>();
  const rules = items.map((row) => {
    const domain = str(row.domain).toLowerCase();
    if (created.has(domain)) throw new Error("EmDash returned duplicate signup domains.");
    created.set(domain, str(row.createdAt));
    const defaultRole = roles[Number(row.defaultRole) / 10];
    if (!defaultRole || typeof row.enabled !== "boolean")
      throw new Error("Invalid EmDash signup rule.");
    return { domain, enabled: row.enabled, defaultRole };
  });
  return { rules, created };
}

function pendingAssignment(
  change: Change,
  r: Ref,
  item: Data,
  list: "taxonomies" | "references",
  key?: string,
) {
  const sameGroup = change.assignmentGroup === (item.translationGroup ?? item.id);
  if (
    change.affectedReferences &&
    list === "references" &&
    change.ref.collection === r.collection &&
    (sameGroup || change.ref.id === r.id)
  )
    return key === undefined || change.affectedReferences.includes(key);
  if (change.method === "setTerms")
    return (
      list === "taxonomies" &&
      change.ref.collection === r.collection &&
      change.args.taxonomy === key &&
      (change.ref.id === r.id || sameGroup)
    );
  if (
    change.method === "update" &&
    change.ref.kind === "Entry" &&
    change.ref.collection === r.collection &&
    sameGroup &&
    change.ref.id !== r.id &&
    list === "references"
  ) {
    // A save without revisions replaces links for every sibling immediately.
    // The edited entry itself has a local preview of the supplied IDs.
    const replacements = obj(obj(change.args.changes).references ?? {});
    return key === undefined
      ? Object.keys(replacements).length > 0
      : Object.hasOwn(replacements, key);
  }
  return false;
}

// Term assignments store groups. A translation of any sibling can displace
// the fallback ID used for optimistic concurrency, or resolve a missing group.
// The checks only withhold stale results. If they pass, the answer contains
// exactly the saved assignments, with no catalog or manifest data.
async function checkAssignmentTranslations(
  api: Source,
  taxonomy: string,
  changes: Change[],
  data: Data,
  terms: Data[],
  unresolved: Data[],
  wait: string,
) {
  if (!changes.length || (!terms.length && !unresolved.length)) return;
  const groups = new Map<string, string>();
  const selected = new Map<string, Data>();
  for (const term of terms) {
    const group = taxonomyGroup(term);
    groups.set(str(term.id), group);
    selected.set(group, term);
  }
  const missing = new Set<string>();
  for (const assignment of unresolved) {
    const group = str(assignment.translationGroup);
    missing.add(group);
    for (const term of rows(assignment.translations)) groups.set(str(term.id), group);
  }
  let inventory: Map<string, Data> | undefined;
  let site: Awaited<ReturnType<typeof siteLocales>> | undefined;
  for (const change of changes) {
    const input = obj(change.args.input);
    const source = str(input.translationOf);
    let group = groups.get(source);
    if (!group && !temporary(source)) {
      // The source may itself be an unselected sibling.
      inventory ??= await termInventory(api, taxonomy);
      const row = inventory.get(source);
      if (row) group = taxonomyGroup(row);
    }
    if (!group) continue;
    groups.set(change.key, group);
    if (missing.has(group)) throw new Error(wait);
    const term = selected.get(group);
    if (!term) continue;
    const locale = data.entryLocale;
    const target = input.locale ?? data.defaultLocale;
    if (typeof target !== "string" || typeof locale !== "string") throw new Error(wait);
    // A configured alias may rank below a new canonical variant. Only
    // rule out an effect when we know the locale's canonical spelling.
    const requested = locale.toLowerCase();
    const next = target.toLowerCase();
    if (data.implicitDefaultLocale) {
      if (term.locale === locale || next !== requested) continue;
    } else if (data.implicitDefaultLocale === false) {
      site ??= await siteLocales(api);
      const local = site.canonical.get(requested);
      const translated = site.canonical.get(next);
      if (
        local &&
        (term.locale === local ||
          (translated && translated !== local && translated !== site.fallback))
      ) {
        continue;
      }
    }
    throw new Error(wait);
  }
}

async function siteLocales(api: Source) {
  const canonical = new Map<string, string>();
  let implicit = false;
  let fallback: string | undefined;
  try {
    const manifest = await api.get("manifest");
    const i18n = obj(manifest.i18n ?? {});
    const contentLocale = obj(manifest.contentLocale ?? {});
    implicit = contentLocale.implicit === true;
    const defaultLocale = contentLocale.defaultLocale ?? i18n.defaultLocale;
    if (typeof defaultLocale === "string") {
      fallback = defaultLocale;
      canonical.set(defaultLocale.toLowerCase(), defaultLocale);
    }
    if (Array.isArray(i18n.locales))
      for (const code of i18n.locales) canonical.set(str(code).toLowerCase(), str(code));
    for (const [alias, code] of Object.entries(obj(i18n.localeAliases ?? {})))
      if (!canonical.has(alias.toLowerCase()))
        canonical.set(alias.toLowerCase(), canonical.get(str(code).toLowerCase()) ?? str(code));
  } catch (error) {
    if (!(
      error instanceof ResponseTooLargeError ||
      (error instanceof ProviderError && [403, 404].includes(error.status))
    ))
      throw error;
  }
  // An implicit default supplies missing locales but never normalizes an
  // explicit spelling. Only configured locales and aliases canonicalize.
  const resolve = (code: string) => (implicit ? code : (canonical.get(code.toLowerCase()) ?? code));
  return { resolve, fallback, canonical, implicit };
}

function previewLocaleResolver(
  api: Source,
  canonical: Map<string, string>,
  implicit = false,
  collection?: string,
) {
  // EmDash 1.7.1 publishes locale paths but omits Astro's alias map.
  // A saved canonical row returned by a locale filter proves the alias.
  // Never use another provisional row to establish that equivalence.
  const deferred = new Set<string>();
  function evidence(items: Data[]) {
    for (const row of items) {
      if (temporary(row.id) || typeof row.locale !== "string") continue;
      const known = canonical.get(row.locale.toLowerCase());
      if (known) return known;
    }
  }
  async function path(code: string, saved: Data[] = []) {
    // Without a manifest an explicit draft can still match exactly.
    if (implicit || (collection && !canonical.size)) return code;
    const lower = code.toLowerCase();
    if (canonical.has(lower)) return canonical.get(lower);
    if (!canonical.size || !validTermLocale(code) || deferred.has(lower)) return;
    deferred.add(lower);
    try {
      // The main entry page may already prove the requested alias. For
      // an input alias, query just its locale, independent of status,
      // search and pagination, so other saved entries can supply proof.
      let known = evidence(saved);
      if (!known) {
        const page = collection
          ? await sizedPage(api, collectionPath(collection), { locale: code }, 40)
          : await bylinePage(api, { locale: code }, 40);
        known = evidence(rows(page.items));
      }
      if (known) canonical.set(lower, known);
      return known;
    } catch {
      // Optional evidence for the pending row cannot invalidate the saved page.
    }
  }
  return path;
}

/**
 * Resolve locales after the other filters and pending actions have run.
 * Saved pages already match the site's query. A restricted manifest must
 * never make them depend on admin access or on a draft that was filtered out.
 */
async function filterPendingLocales(
  api: Source,
  items: Data[],
  locale: unknown,
  collection?: string,
) {
  const localized = new Set<Data>();
  if (!locale || !items.some((item) => temporary(item.id))) return { visible: items, localized };
  const requested = str(locale);
  const site = await siteLocales(api).catch(() => undefined);
  if (!site) return { visible: items.filter((item) => !temporary(item.id)), localized };
  const { fallback, canonical, implicit } = site;
  const path = previewLocaleResolver(api, canonical, implicit, collection);
  const target = await path(requested, items);
  const visible = [];
  for (const item of items) {
    if (!temporary(item.id)) {
      visible.push(item);
      continue;
    }
    const code = item.locale ?? fallback;
    if (!code || !target) continue;
    const actual = await path(str(code));
    if (!actual || target !== actual) continue;
    if (actual !== item.locale || actual !== requested) localized.add(item);
    item.locale = actual;
    visible.push(item);
  }
  return { visible, localized };
}

/** Keep the draft permission requirement only for visible provisional entries. */
export async function filterDraftLocales(
  api: Source,
  result: Result,
  collection: string,
  locale: unknown,
) {
  const { visible, localized } = await filterPendingLocales(
    api,
    rows(result.value),
    locale,
    collection,
  );
  result.value = visible;
  if (localized.size) result.needs.push(["content-locales"]);
  if (visible.some((item) => temporary(item.id))) result.needs.push(["editorial", collection]);
}

/** A provisional credit uses the same translation checks as a directory page. */
export async function pendingByline(api: Source, pending: Change[], id: string): Promise<Result> {
  const result: Result = { value: [], needs: [["bylines"]] };
  await previewBylinePage(api, result, {}, pending, true, id);
  const [credit] = rows(result.value);
  if (!credit) throw new Error("This byline or its translation source was deleted.");
  return { ...result, value: credit };
}

// Resolve a local variant through its chain of sources. A newly created
// family can consist entirely of provisional IDs, with no provider anchor.
async function foldBylineFamily(api: Source, id: string, pending: Change[]) {
  const sources = new Map<string, string | undefined>();
  for (const change of pending) {
    if (change.ref.kind !== "Bylines" || change.method !== "create") continue;
    const source = obj(change.args.input).translationOf;
    sources.set(change.key, typeof source === "string" ? source : undefined);
  }
  let anchor = id;
  const visited = new Set<string>();
  while (temporary(anchor)) {
    if (!sources.has(anchor) || visited.has(anchor))
      throw new Error("Reopen the byline in this chat before listing translations.");
    visited.add(anchor);
    const parent = sources.get(anchor);
    if (!parent) break;
    anchor = parent;
  }
  const saved = temporary(anchor)
    ? []
    : rows((await api.tool("byline_translations", { id: anchor })).items).map((row) =>
        pick(row, bylineKeys),
      );
  const result: Result = { value: saved, needs: [["bylines"]] };
  const family = new Set(saved.map((row) => str(row.id)));
  const changes: Change[] = [];
  const localized = new Set<string>();
  // The provider checks locale uniqueness at the point of insertion. A
  // later delete cannot make an earlier conflicting create or its children valid.
  const occupied = new Map<string, string | undefined>();
  let locales: Awaited<ReturnType<typeof siteLocales>> | undefined;
  let path: ReturnType<typeof previewLocaleResolver> | undefined;
  for (const change of pending) {
    if (change.ref.kind === "Byline") {
      if (family.has(str(change.ref.id))) changes.push(change);
      continue;
    }
    if (change.ref.kind !== "Bylines") continue;
    if (change.method === "delete") {
      const key = change.args.id;
      if (typeof key === "string" && family.delete(key)) {
        occupied.delete(key);
        changes.push(change);
      }
      continue;
    }
    if (change.method !== "create") continue;
    const source = sources.get(change.key);
    if (source ? !family.has(source) : change.key !== anchor) continue;
    if (!path) {
      locales = await siteLocales(api).catch(() => undefined);
      path = previewLocaleResolver(api, locales?.canonical ?? new Map(), locales?.implicit);
      for (const row of saved) {
        const key = str(row.id);
        if (family.has(key))
          occupied.set(key, row.locale ? await path(str(row.locale)) : undefined);
      }
    }
    const input = obj(change.args.input);
    const code = input.locale ?? locales?.fallback;
    const locale = code ? await path(str(code)) : undefined;
    if (!locale || [...occupied.values()].some((other) => !other || other === locale)) continue;
    if (input.locale !== locale || (source && localized.has(source))) localized.add(change.key);
    family.add(change.key);
    occupied.set(change.key, locale);
    changes.push({ ...change, args: { ...change.args, input: { ...input, locale } } });
  }
  const fieldNeeds = new Map<string, Need[]>();
  await previewBylinePage(api, result, {}, changes, true, undefined, { localized, fieldNeeds });
  if (fieldNeeds.size) result.needs.push(["byline-fields"]);
  if (
    [...localized].some((key) => family.has(key)) ||
    [...fieldNeeds.values()].some((needs) => needs.some(([kind]) => kind === "content-locales"))
  )
    result.needs.push(["content-locales"]);
  return { result, fieldNeeds };
}

async function bylineTranslations(api: Source, id: string, pending: Change[]): Promise<Result> {
  const { result } = await foldBylineFamily(api, id, pending);
  const items = rows(result.value);
  if (!items.some((row) => row.id === id))
    throw new Error(
      "This byline translation is unavailable. Check its source and locale after approval.",
    );
  result.value = items.toSorted((a, b) =>
    String(a.locale ?? "").localeCompare(String(b.locale ?? "")),
  );
  return result;
}

function bylineFieldPatch(change: Pick<Change, "ref" | "method" | "args">) {
  if (change.ref.kind === "Byline" && change.method === "update")
    return obj(change.args.patch).customFields;
  if (change.ref.kind === "Bylines" && change.method === "create")
    return obj(change.args.input).customFields;
}

/** Project shared field changes only from a verified complete family. A
 * directory page alone cannot establish which credits are siblings. */
export async function previewBylineFields(api: Source, result: Result, pending: Change[]) {
  const page = Array.isArray(result.value) ? rows(result.value) : [obj(result.value)];
  if (!page.length) return;
  const ids = new Set(page.map((row) => row.id));
  const changes = pending.filter(
    (change) =>
      bylineFieldPatch(change) ||
      (ids.has(change.key) &&
        change.ref.kind === "Bylines" &&
        change.method === "create" &&
        obj(change.args.input).translationOf),
  );
  const seen = new Set<string>();
  for (const change of changes) {
    const id = change.method === "create" ? change.key : str(change.ref.id);
    if (seen.has(id)) continue;
    const family = await foldBylineFamily(api, id, pending).catch(() => undefined);
    if (!family) continue;
    const members = new Map(rows(family.result.value).map((row) => [str(row.id), row]));
    for (const key of members.keys()) seen.add(key);
    for (const row of page) {
      const variant = members.get(str(row.id));
      const needs = family.fieldNeeds.get(str(row.id));
      if (
        !needs ||
        !variant ||
        JSON.stringify(variant.customFields) === JSON.stringify(row.customFields)
      )
        continue;
      if (variant.customFields !== undefined) row.customFields = variant.customFields;
      else delete row.customFields;
      for (const [key] of needs)
        if (!result.needs.some(([existing]) => existing === key)) result.needs.push([key]);
    }
  }
}

async function bylineDefinitions(api: Source) {
  try {
    const fields = rows((await api.get("admin/byline-fields")).items);
    return new Map(fields.map((field) => [str(field.slug), field]));
  } catch {
    // The directory can be readable without schema permissions.
    return undefined;
  }
}

// EmDash validates every custom value before writing any part of a byline.
function validBylineFields(fields: unknown, definitions: Map<string, Data>) {
  return Object.entries(obj(fields)).every(([key, value]) => {
    const field = definitions.get(key);
    if (!field) return false;
    if (value === null) return true;
    if (field.type === "boolean") return typeof value === "boolean";
    if (typeof value !== "string") return false;
    switch (field.type) {
      case "text":
      case "string":
        return true;
      case "url":
        return (
          !value || (URL.canParse(value) && ["http:", "https:"].includes(new URL(value).protocol))
        );
      case "select": {
        const choices = obj(field.validation ?? {}).options;
        return Array.isArray(choices) && choices.includes(value);
      }
      default:
        return false;
    }
  });
}

/** Validate a complete custom-field edit at submission and again before dispatch. */
export async function checkBylineFields(api: Source, ref: Ref, method: string, args: Data) {
  const fields = bylineFieldPatch({ ref, method, args });
  if (fields === undefined) return;
  const definitions = await bylineDefinitions(api);
  if (definitions && !validBylineFields(fields, definitions))
    throw new ActionApplyError(
      "The byline custom fields do not match the current definitions. Check the names, value types and choices.",
    );
}

/** Keep an invalidated change and every dependent creation out of all byline reads. */
export async function effectiveBylineChanges(api: Source, pending: Change[]) {
  if (!pending.some(bylineFieldPatch)) return pending;
  const definitions = await bylineDefinitions(api);
  if (!definitions) return pending;
  const invalid = new Set<string>();
  return pending.filter((change) => {
    const fields = bylineFieldPatch(change);
    const source =
      change.ref.kind === "Bylines" && change.method === "create"
        ? obj(change.args.input).translationOf
        : undefined;
    if (
      (typeof source === "string" && invalid.has(source)) ||
      (fields !== undefined && !validBylineFields(fields, definitions))
    ) {
      invalid.add(change.key);
      return false;
    }
    return !change.ref.id || !invalid.has(change.ref.id);
  });
}

// Fold changes against the working slug. Restore saved filter fields only
// after checking every patch, since the provider filters before pagination.
async function previewBylinePage(
  api: Source,
  result: Result,
  options: Data,
  pending: Change[],
  first: boolean,
  only?: string,
  family?: { localized: Set<string>; fieldNeeds: Map<string, Need[]> },
) {
  const saved = rows(result.value);
  const inherit =
    saved.some((row) => row.customFields) &&
    pending.some(
      (x) => x.ref.kind === "Bylines" && x.method === "create" && obj(x.args.input).translationOf,
    );
  const definitions =
    family && (inherit || pending.some(bylineFieldPatch))
      ? await bylineDefinitions(api)
      : undefined;
  const scopes = new Map<string, boolean>();
  if (definitions)
    for (const [slug, field] of definitions)
      if (typeof field.translatable === "boolean") scopes.set(slug, field.translatable);
  type FieldWrite = { value: unknown; author: string };
  const shared = new Map<string, FieldWrite>();
  const fields = new Map<string, Map<string, FieldWrite>>();
  function updateFields(id: string, custom: unknown) {
    if (!definitions || !custom || !validBylineFields(custom, definitions)) return;
    for (const [key, value] of Object.entries(obj(custom))) {
      if (!scopes.has(key)) continue;
      const write = { value, author: id };
      if (!scopes.get(key)) shared.set(key, write);
      else {
        if (!fields.has(id)) fields.set(id, new Map());
        fields.get(id)!.set(key, write);
      }
    }
  }
  const unavailable = unavailableBylines(pending);
  const working = new Map(saved.map((item) => [str(item.id), { ...item }]));
  const added: string[] = [];
  // A translation inherits its source's link at creation time. Defer reads
  // outside this page until cheaper filters have selected the new credits.
  const inherited = new Map<string, { source: string; before: number }>();
  for (const [index, change] of pending.entries()) {
    if (change.ref.kind === "Byline" && change.method === "update") {
      const row = working.get(str(change.ref.id));
      if (row && bylineUrlMatches(change, row)) {
        const { customFields, ...patch } = obj(change.args.patch);
        Object.assign(row, patch);
        updateFields(str(row.id), customFields);
      }
    }
    if (change.ref.kind !== "Bylines") continue;
    if (change.method === "delete" && typeof change.args.id === "string")
      working.delete(change.args.id);
    if (first && change.method === "create") {
      const { translationOf, customFields, ...input } = obj(change.args.input);
      updateFields(change.key, customFields);
      if (typeof translationOf === "string" && translationOf.trim()) {
        const source = working.get(translationOf);
        const link = inherited.get(translationOf);
        if (source && input.userId === undefined) input.userId = source.userId;
        // Even an explicit user override requires the source to still exist.
        if (link) inherited.set(change.key, link);
        else if (!source && !temporary(translationOf))
          inherited.set(change.key, { source: translationOf, before: index });
      }
      working.set(change.key, { isGuest: false, ...input, id: change.key });
      if ((!only || change.key === only) && !unavailable.has(change.key)) added.push(change.key);
    }
  }
  const search = String(options.search ?? "").toLowerCase();
  const created = added.toReversed().flatMap((id) => {
    const row = working.get(id);
    if (
      !row ||
      (options.isGuest !== undefined && options.isGuest !== row.isGuest) ||
      (options.userId !== undefined &&
        row.userId !== options.userId &&
        (row.userId !== undefined || !inherited.has(id))) ||
      (search &&
        ![row.displayName, row.slug].some((value) => String(value).toLowerCase().includes(search)))
    )
      return [];
    return [row];
  });
  // The manifest can fail independently of the already successful byline list.
  const candidates = await filterPendingLocales(api, created, options.locale).catch(() => ({
    visible: [],
    localized: new Set<Data>(),
  }));
  const visible = [];
  const sources = new Map<string, Data | null | undefined>();
  for (const row of candidates.visible) {
    const link = inherited.get(str(row.id));
    if (link) {
      const { source, before } = link;
      if (!sources.has(source)) {
        try {
          const savedSource = await currentRow(api.tool("byline_get", { id: source }));
          sources.set(source, savedSource ? assertId(record(savedSource), source) : null);
        } catch {
          // A failed translation preview must not hide the saved directory.
          sources.set(source, undefined);
        }
      }
      const original = sources.get(source);
      if (original === null) continue;
      if (original && row.userId === undefined) {
        const credit = { ...original };
        for (const change of pending.slice(0, before)) {
          if (
            change.ref.kind === "Byline" &&
            change.ref.id === source &&
            change.method === "update" &&
            bylineUrlMatches(change, credit)
          )
            Object.assign(credit, obj(change.args.patch));
        }
        row.userId = credit.userId ?? null;
      }
    }
    if (options.userId === undefined || options.userId === row.userId) visible.push(row);
  }
  if (visible.some((row) => candidates.localized.has(row))) result.needs.push(["content-locales"]);
  if (family && scopes.size) {
    for (const row of working.values()) {
      const original = obj(row.customFields ?? {});
      let usesLocale = false;
      const values = new Map(Object.entries(original));
      for (const [key, local] of scopes) {
        const changes = local ? fields.get(str(row.id)) : shared;
        const write = changes?.get(key);
        if (write) {
          if (write.value === null) values.delete(key);
          else values.set(key, write.value);
          if (
            family.localized.has(write.author) &&
            JSON.stringify(original[key]) !== JSON.stringify(values.get(key))
          )
            usesLocale = true;
        } else if (!local && temporary(row.id)) {
          const existing = saved.find(
            (item) => item.customFields && Object.hasOwn(obj(item.customFields), key),
          );
          if (existing) values.set(key, obj(existing.customFields)[key]);
        }
      }
      const preview = Object.fromEntries(values);
      if (JSON.stringify(original) !== JSON.stringify(preview)) {
        if (values.size) row.customFields = preview;
        else delete row.customFields;
        const needs: Need[] = [["byline-fields"]];
        if (usesLocale) needs.push(["content-locales"]);
        family.fieldNeeds.set(str(row.id), needs);
      }
    }
  }
  const filtered = [
    ...(search ? ["displayName", "slug"] : []),
    ...(options.isGuest !== undefined ? ["isGuest"] : []),
    ...(options.userId !== undefined ? ["userId"] : []),
  ];
  result.value = visible.concat(
    saved.flatMap((item) => {
      const row = working.get(str(item.id));
      if (!row) return [];
      for (const key of filtered) {
        if (Object.hasOwn(item, key)) row[key] = item[key];
        else delete row[key];
      }
      return [row];
    }),
  );
}

/** A detail lookup falls back, while the filtered inventory matches
 * configured locale paths and aliases without substituting another locale. */
export async function taxonomyLocaleMatches(api: Source, row: Data, locale: unknown) {
  if (row.locale === locale) return true;
  const locales = taxonomyChecks(api);
  if (temporary(row.id)) return locales.matches(row, locale);
  return !!(await locales.variant(str(row.name), str(locale), str(row.id)));
}

/** Share locale-filtered inventories within a single observation or write. */
export function taxonomyChecks(api: Source, preview = false) {
  const inventories = new Map<string | undefined, Promise<Data[]>>();
  let manifest: ReturnType<typeof siteLocales> | undefined;
  const familyDetails = new Map<string, Promise<Data | undefined>>();
  function detail(name: string) {
    let request = familyDetails.get(name);
    if (!request) {
      request = currentRow(api.get("taxonomies/" + seg(name)));
      familyDetails.set(name, request);
    }
    return request;
  }
  function inventory(locale?: string) {
    let page = inventories.get(locale);
    if (!page) {
      const params = locale ? { locale } : undefined;
      page = collectRows(
        (cursor) => api.get("taxonomies", cursor ? { ...params, cursor } : params),
        "taxonomies",
      ).then((result) => result.items);
      inventories.set(locale, page);
    }
    return page;
  }
  async function variant(name: string, locale: string, id?: string) {
    return (await inventory(locale)).find((item) => item.name === name && (!id || item.id === id));
  }
  const checked = new Map<string, boolean>();
  async function destinations(input: Data) {
    if (input.collections === undefined) return true;
    for (const slug of taxonomyCollections(input)) {
      if (!checked.has(slug)) {
        try {
          checked.set(slug, await canGet(api, collectionPath(slug), { limit: 1 }));
        } catch (error) {
          // Only a supplemental preview can omit the edit on a transient
          // failure. Submission and delivery must distinguish a missing
          // collection from an interrupted permission check.
          if (
            !preview &&
            !(
              error instanceof ProviderError &&
              error.status === 404 &&
              error.code === "COLLECTION_NOT_FOUND"
            )
          )
            throw error;
          checked.set(slug, false);
        }
      }
      if (!checked.get(slug)) return false;
    }
    return true;
  }
  // An unavailable inventory proves neither vacancy nor membership. Skip
  // only the dependent preview. Writes still need a definitive answer.
  async function probe<T>(request: Promise<T>) {
    try {
      return await request;
    } catch (error) {
      if (!preview) throw error;
    }
  }
  let usedManifest = false;
  function view(includeManifest: boolean) {
    async function key(input: Data, resolveAlias: boolean) {
      if (input.locale && !resolveAlias) return str(input.locale).toLowerCase();
      if (!includeManifest) return;
      const site = await (manifest ??= siteLocales(api));
      const locale = input.locale ?? site.fallback;
      if (site.implicit || site.canonical.size) usedManifest = true;
      // Without a site i18n config, creation and the inventory preserve
      // spelling, including for the implicit default "en".
      if (site.implicit) return locale ? str(locale) : undefined;
      // The manifest lists configured paths but can omit the alias map.
      // An unknown spelling is not evidence of a separate locale.
      return locale ? site.canonical.get(str(locale).toLowerCase())?.toLowerCase() : undefined;
    }
    async function matches(input: Data, locale: unknown) {
      if (input.locale === locale) return true;
      const requested = await key({ locale }, true);
      return !!requested && requested === (await key(input, true));
    }
    async function vacantLocale(name: string, input: Data, resolveAliases: boolean) {
      const canonical = await key(input, resolveAliases);
      const locale = canonical ?? (input.locale && str(input.locale).toLowerCase());
      if (typeof locale !== "string" || (await variant(name, str(input.locale ?? locale)))) return;
      return { locale, canonical };
    }
    return { key, matches, inventory, detail, variant, destinations, probe, vacantLocale };
  }
  const full = view(true);
  // Render both views from the same provider rows. An occupied creation,
  // failed destination or later edit can erase the effect of a locale match.
  async function observe<T>(
    render: (locales: typeof full) => Promise<T>,
    visible: (value: T) => unknown = (value) => value,
  ) {
    const value = await render(full);
    if (usedManifest) {
      const other = await render(view(false)).catch(() => undefined);
      if (other === undefined || JSON.stringify(visible(value)) !== JSON.stringify(visible(other)))
        return { value, localized: true, other };
    }
    return { value, localized: false, other: undefined };
  }
  return { ...full, observe };
}

type TaxonomyView = Omit<ReturnType<typeof taxonomyChecks>, "observe">;

const missingDestination =
  "A destination collection is missing. Refresh the collection selection and submit again.";

/** Check target slugs independently of the links that will be replaced. */
export async function requireTaxonomyDestinations(api: Source, input: Data) {
  if (input.collections !== undefined && !(await taxonomyChecks(api).destinations(input)))
    throw new ActionApplyError(missingDestination);
}

function createsTaxonomy(change: Change, name: string) {
  return (
    change.ref.kind === "Taxonomies" &&
    change.method === "create" &&
    obj(change.args.input).name === name
  );
}

const occupiedLocale =
  "That taxonomy locale already exists or is pending. Read its translations before creating another variant.";

/** Check an explicitly selected or configured default locale before submission and delivery. */
export async function requireFreeTaxonomyLocale(api: Source, input: Data, pending: Change[]) {
  const name = str(input.name);
  const earlier = pending.filter((x) => createsTaxonomy(x, name));
  const locales = taxonomyChecks(api);
  const key = await locales.key(input, !!earlier.length);
  if (key && (await locales.variant(name, str(input.locale ?? key))))
    throw new ActionApplyError(occupiedLocale);
  for (const prior of earlier) {
    const previous = await locales.key(obj(prior.args.input), true);
    if (!key || !previous)
      throw new ActionApplyError(
        "Wait for the pending taxonomy creation. EmDash may treat these locales as aliases.",
      );
    if (key === previous) throw new ActionApplyError(occupiedLocale);
  }
}

// Match EmDash's comparison with visible collections, ignoring order
// and duplicates. Explicit settings on creation are assertions, not edits.
function matchesTaxonomyStructure(input: Data, family: Data) {
  if (input.hierarchical !== undefined && input.hierarchical !== family.hierarchical) return false;
  if (input.collections === undefined) return true;
  if (!Array.isArray(input.collections) || !Array.isArray(family.collections)) return false;
  const requested = new Set(input.collections);
  const saved = new Set(family.collections);
  return requested.size === saved.size && [...saved].every((slug) => requested.has(slug));
}

function requireTaxonomyStructure(input: Data, family: Data) {
  if (!matchesTaxonomyStructure(input, family))
    throw new ActionApplyError(
      "The taxonomy hierarchy or collections differ from the family. Omit both settings to inherit them, or update the family first.",
    );
}

/** All variants with the same name inherit one structure, even when the
 * caller omitted translationOf. Replay this branch's structural edits in order. */
export async function pendingTaxonomy(
  api: Source,
  input: Data,
  pending: Change[],
  creationKey?: string,
  original?: Data,
  locales: TaxonomyView = taxonomyChecks(api),
) {
  const name = str(input.name);
  const source = input.translationOf;
  let saved = original;
  if (!saved && source && !temporary(source)) {
    saved = (await locales.inventory()).find((row) => row.id === source && row.name === name);
    if (!saved)
      throw new Error("The taxonomy translation source is missing. Read the family again.");
  } else if (!saved) {
    const data = await locales.detail(name);
    if (data) saved = record(data);
  }
  if (
    saved &&
    (saved.name !== name ||
      typeof saved.hierarchical !== "boolean" ||
      !Array.isArray(saved.collections))
  )
    throw new Error("Wait for EmDash to save the taxonomy before reading the shared structure.");
  const preview = await replayTaxonomy(api, name, saved, pending, { input, creationKey }, locales);
  if (preview.deleted)
    throw new ActionApplyError(
      "Wait for the taxonomy deletion decision before using this variant.",
    );
  return preview;
}

/** The named handle and both inventories must agree on which explicit
 * creations can still be previewed. Supplemental failures hide only the
 * dependent variant. A direct, pinned grant cannot create a family. */
async function pendingDefinitions(
  api: Source,
  pending: Change[],
  locales: TaxonomyView,
  r: Ref,
  locale?: unknown,
) {
  const items: Data[] = [];
  if (r.pin) return items;
  for (const change of pending) {
    if (change.ref.kind !== "Taxonomies" || change.method !== "create") continue;
    const input = obj(change.args.input);
    // EmDash chooses an omitted locale at creation time.
    if (!input.locale || (r.kind === "Taxonomy" && input.name !== r.id)) continue;
    if (locale && !(await locales.probe(locales.matches(input, locale)))) continue;
    const preview = await locales.probe(
      pendingTaxonomy(api, input, pending, change.key, undefined, locales),
    );
    if (preview) items.push(pick(preview.value, taxonomyKeys));
  }
  return items;
}

/** The approval concerns the visible set. Provider order and duplicates do not change it. */
export function taxonomyCollections(row: Data) {
  if (!Array.isArray(row.collections))
    throw new ActionApplyError("Reread the taxonomy before replacing its collections.");
  return [...new Set(row.collections.map((slug) => str(slug)))].toSorted();
}

/** Old approvals with no baseline cannot replace the links visible today. */
export function matchesTaxonomyCollections(row: Data, previous?: string[]) {
  return !!previous && matchesTaxonomyStructure({ collections: previous }, row);
}

/** Replay named and provisional handles together in branch order. A saved
 * name matches only its recorded group. Labels remain local to one row. */
export async function replayTaxonomy(
  api: Source,
  name: string,
  saved: Data | undefined,
  pending: Change[],
  creating?: { input: Data; creationKey?: string },
  locales: TaxonomyView = taxonomyChecks(api),
) {
  const group = saved && taxonomyGroup(saved);
  const variants = new Map<string, unknown>();
  const occupied = new Set<string>();
  let uncertainLocale = false;
  const resolveAliases = pending.filter((x) => createsTaxonomy(x, name)).length > 1;
  const changes: Change[] = [];
  const value: Data = creating
    ? {
        ...pick(saved ?? {}, "hierarchical collections"),
        ...pick(creating.input, "name label labelSingular locale"),
        id: creating.creationKey,
      }
    : { ...saved };
  let deleted = false;
  for (const change of pending) {
    const { ref, method, args } = change;
    if (ref.kind === "Taxonomies" && method === "create") {
      const input = obj(args.input);
      if (input.name !== name) continue;
      if (
        (change.targetId && change.targetId !== group) ||
        (temporary(input.translationOf) && !variants.has(input.translationOf))
      ) {
        if (change.key === creating?.creationKey)
          throw new Error(
            "Wait for the translation source to be saved before reading this taxonomy.",
          );
        continue;
      }
      const available = await locales.probe(locales.vacantLocale(name, input, resolveAliases));
      if (
        !available ||
        (occupied.size > 0 && (!available.canonical || uncertainLocale)) ||
        occupied.has(available.locale)
      ) {
        if (change.key === creating?.creationKey) throw new ActionApplyError(occupiedLocale);
        continue;
      }
      if (!(await locales.destinations(input))) {
        if (change.key === creating?.creationKey) throw new ActionApplyError(missingDestination);
        continue;
      }
      if (saved || variants.size) {
        if (change.key === creating?.creationKey) requireTaxonomyStructure(input, value);
        else if (!matchesTaxonomyStructure(input, value)) continue;
      } else {
        value.hierarchical = input.hierarchical ?? false;
        value.collections = input.collections === undefined ? [] : taxonomyCollections(input);
      }
      if (!available.canonical) uncertainLocale = true;
      occupied.add(available.locale);
      variants.set(change.key, input.locale);
      continue;
    }
    if (ref.kind !== "Taxonomy") continue;
    const key = ref.id;
    const provisional = temporary(key);
    if (provisional ? !variants.has(key) : key !== name) continue;
    if (
      !provisional &&
      ["update", "delete", "createTerm"].includes(method) &&
      (!group || change.targetId !== group)
    )
      continue;
    if (method === "delete") {
      deleted = true;
      break;
    }
    if (method === "update") {
      const patch = obj(args.patch);
      if (provisional ? patch.locale !== variants.get(key) : change.taxonomyRowId) {
        const sibling = await locales.probe(locales.variant(name, str(patch.locale)));
        if (!sibling || sibling.id !== change.taxonomyRowId || taxonomyGroup(sibling) !== group)
          continue;
      }
      if (
        change.taxonomyRowId &&
        value.locale === patch.locale &&
        change.taxonomyRowId !== value.id
      )
        continue;
      if (
        patch.collections !== undefined &&
        (!matchesTaxonomyCollections(value, change.previousTaxonomyCollections) ||
          !(await locales.destinations(patch)))
      )
        continue;
      editTaxonomy(value, patch);
      continue;
    }
    if (!["createTerm", "updateTerm", "reorderTerms", "deleteTerm"].includes(method)) continue;
    if (method === "createTerm" && termInputIssue(obj(args.input))) continue;
    if (method === "updateTerm" && termInputIssue(obj(args.patch))) continue;
    // Turning off hierarchy leaves earlier links intact.
    if (value.hierarchical !== true && setsTermParent(method, args)) continue;
    changes.push(provisional && saved ? { ...change, ref: { ...ref, id: name } } : change);
  }
  if (creating && !creating.creationKey && (saved || variants.size))
    requireTaxonomyStructure(creating.input, value);
  return { value, changes, deleted, hasCreation: variants.size > 0 };
}

/** Use the structure in force when each term edit was submitted. */
export async function effectiveTermChanges(
  api: Source,
  r: Ref,
  pending: Change[],
  mode: "read" | "parent" | "delete" = "read",
) {
  if (temporary(r.id)) {
    const create = pending.find(
      (x) => x.ref.kind === "Taxonomies" && x.method === "create" && x.key === r.id,
    );
    if (!create) throw new Error("The creating action is no longer pending. Reopen the taxonomy.");
    const { value, changes } = await pendingTaxonomy(
      api,
      obj(create.args.input),
      pending,
      create.key,
    );
    return {
      changes,
      hierarchical: value.hierarchical === true,
      unsaved: false,
      withoutManifest: undefined,
    };
  }
  const name = str(r.id);
  const needsDefinition =
    mode === "parent" ||
    pending.some(
      (x) =>
        (x.ref.kind === "Taxonomy" &&
          x.ref.id === name &&
          (x.method === "delete" ||
            (x.method === "createTerm" && !termInputIssue(obj(x.args.input))) ||
            (x.method === "updateTerm" &&
              !termInputIssue(obj(x.args.patch)) &&
              setsTermParent(x.method, x.args)))) ||
        (x.ref.kind === "Taxonomies" && x.method === "create" && obj(x.args.input).name === name),
    );
  const data = needsDefinition ? await currentRow(api.get("taxonomies/" + seg(name))) : undefined;
  const locales = taxonomyChecks(api, mode === "read");
  // Only a creation that survives the same branch, family, vacancy and
  // destination checks as read() can stand in for a missing saved family.
  const unsaved = needsDefinition && !data;
  const {
    value: { value, changes, deleted, hasCreation },
    localized,
    other,
  } = await locales.observe(
    (checks) => replayTaxonomy(api, name, data && record(data), pending, undefined, checks),
    (state) => [
      state.deleted,
      unsaved && state.hasCreation,
      state.changes.map((change) => change.key),
    ],
  );
  if (unsaved && (mode !== "read" || r.pin || !hasCreation))
    throw new ProviderError(404, "NOT_FOUND");
  if (deleted) throw new Error("Wait for the taxonomy deletion decision before using its terms.");
  return {
    changes,
    hierarchical: value.hierarchical === true,
    unsaved,
    // A change can disappear under the caller's search or locale filter.
    // Carry both histories through the final projection before authorizing.
    withoutManifest: localized ? (other?.changes ?? []) : undefined,
  };
}

/** EmDash resolves configured aliases when filtering terms, but does not
 * enumerate them in the manifest. Use only matching rows as evidence. */
export async function termPreview(
  api: Source,
  terms: Map<string, Data>,
  changes: Change[],
  requested?: unknown,
  withoutManifest?: Change[],
) {
  // One slug check per saved row and preview. Ignore the whole operation
  // when it can no longer reach that row, including any effect on parents.
  const selected = new Map<string, boolean>();
  for (const change of withoutManifest ? [...changes, ...withoutManifest] : changes) {
    if (change.method !== "updateTerm" && change.method !== "deleteTerm") continue;
    const id = str(change.args.id);
    const term = terms.get(id);
    if (term && !selected.has(id))
      selected.set(id, !!(await selectedTermRoute(api, str(change.ref.id), term)));
  }
  const reachable = (x: Change) =>
    typeof x.args.id !== "string" || selected.get(x.args.id) !== false;
  changes = changes.filter(reachable);
  withoutManifest = withoutManifest?.filter(reachable);
  const locales = changes.some(
    (x) =>
      x.method === "createTerm" ||
      (x.method === "updateTerm" && obj(x.args.patch).slug !== undefined),
  )
    ? await siteLocales(api)
    : undefined;
  const probes = new Map<string, Data[]>();
  // A canonical spelling inferred from the manifest is itself privileged.
  // Rebuild the locale map independently for each view, sharing only the
  // provider's raw term rows, which both readers are allowed to see.
  async function render(operations: Change[], site?: Awaited<ReturnType<typeof siteLocales>>) {
    const matched = new Map<string, string>();
    const deferred = new Set<string>();
    const empty = new Set<string>();
    if (!site?.implicit && operations.length) {
      const codes = new Set<string>();
      const known = site?.canonical ?? new Map<string, string>();
      const legacy = [...terms.values()].some(
        (row) => row.locale && !known.has(str(row.locale).toLowerCase()),
      );
      for (const x of operations) {
        if (x.method === "createTerm") {
          const input = obj(x.args.input);
          const code = input.locale ?? site?.fallback;
          if (code) codes.add(str(code));
        }
        if (x.method === "updateTerm" && obj(x.args.patch).slug !== undefined) {
          const row = terms.get(str(x.args.id));
          if (row?.locale) codes.add(str(row.locale));
        }
      }
      if (requested && codes.size) codes.add(str(requested));
      const taxonomy = operations[0].ref.id;

      async function probe(code: string) {
        const cached = probes.get(code);
        if (cached) return cached;
        const data = await api.get("taxonomies/" + seg(taxonomy) + "/terms", { locale: code });
        const result = flattenTerms(rows(data.terms));
        probes.set(code, result);
        return result;
      }
      for (const code of codes) {
        const lower = code.toLowerCase();
        if (
          !validTermLocale(code) ||
          matched.has(code) ||
          (known.has(lower) && !legacy) ||
          temporary(taxonomy)
        )
          continue;
        if (!known.size && terms.size && [...terms.values()].every((row) => row.locale === code))
          continue;
        const filtered = await probe(code);
        if (!filtered.length) {
          if (!known.size) empty.add(code);
          else if (!known.has(lower)) deferred.add(code);
          continue;
        }
        const spellings = new Set(filtered.map((row) => str(row.locale)));
        // A filter can return old code-stamped rows. Only the configured
        // paths give the locale that EmDash will assign to a new translation.
        let canonical = known.get(lower);
        if (!canonical && known.size) {
          const ids = new Set(filtered.map((row) => row.id));
          for (const candidate of new Set(known.values())) {
            if (!validTermLocale(candidate)) continue;
            if ((await probe(candidate)).some((row) => ids.has(row.id))) {
              canonical = candidate;
              break;
            }
          }
        }
        // A case variant that returns exactly one spelling proves how this
        // filter resolves even when the grant cannot read the manifest.
        if (!canonical && !known.size && spellings.size === 1) {
          const [stored] = spellings;
          if (stored.toLowerCase() === lower) canonical = stored;
        }
        if (!canonical) {
          deferred.add(code);
          continue;
        }
        matched.set(code, canonical);
        for (const spelling of spellings) matched.set(spelling, canonical);
      }
    }

    const resolve = (locale: unknown) => {
      if (typeof locale !== "string") return site?.fallback;
      if (deferred.has(locale)) return;
      return matched.get(locale) ?? site?.resolve(locale) ?? locale;
    };
    return {
      ...previewTermUpdates(terms, operations, resolve, empty),
      filter: requested ? resolve(requested) : undefined,
    };
  }
  const view = await render(changes, locales);
  const compare = async () =>
    withoutManifest || locales?.implicit || locales?.canonical.size
      ? render(withoutManifest ?? changes)
      : undefined;
  return { ...view, compare };
}

export async function lookup(
  api: Source,
  grant: Grant,
  r: Ref,
  method: string,
  a: Data = {},
  cursor?: Result["cursor"],
  transitions?: string[],
  pending: Change[] = [],
  threadPages?: ThreadPages,
): Promise<Result> {
  // For reads of a pinned row, check the actual response. Names and slugs
  // can be reassigned between a preliminary probe and the read.
  if (!(method === "read" && r.pin)) await ensureParent(api, r);
  const action = r.kind + "." + method;
  // The provider does not include a complete reply tree on a moderation read.
  if (r.kind === "Moderation" && pending.some(deletesComments))
    throw new Error(
      "Wait for the comment deletion decision before reading the inbox, counts or comments. Replies may also be deleted.",
    );
  const needs: Need[] = [];
  const add = (kind: string, ...ids: unknown[]) =>
    needs.push([kind, ...ids.filter((x) => x !== undefined && x !== null).map(str)]);
  const protect = () => needs.push(privateNeed(r));
  const ownerOnly = () => needs.push(ownerOnlyNeed(r));
  const staleActions = new Set<string>();
  function checkCollectionTarget(row: Data) {
    for (const change of pending) {
      const slug = row.slug ?? r.id;
      if (
        (change.method === "deleteCollection" &&
          change.args.slug === slug &&
          (!row.id || row.id !== change.args.collectionId)) ||
        (targetsCollectionModel(change.ref, change.method) &&
          change.ref.id === slug &&
          change.targetId &&
          change.targetId !== row.id)
      )
        staleActions.add(change.key);
    }
  }
  const fieldCreatedAt = new Map<string, string>();
  function schemaField(row: Data) {
    if (typeof row.id === "string" && row.createdAt !== undefined)
      fieldCreatedAt.set(row.id, String(row.createdAt));
    return projectField(row);
  }
  function checkBlockTarget(row: Data) {
    for (const change of pending) {
      if (
        change.ref.kind !== "BlockType" ||
        change.ref.id !== (row.slug ?? r.id) ||
        change.method !== "update"
      )
        continue;
      const active = activeBlockVersion(rows(row.versions ?? []), row.currentVersion);
      if (
        !change.targetId ||
        change.targetId !== row.id ||
        active?.fingerprint !== change.args.expectedFingerprint
      )
        staleActions.add(change.key);
    }
  }
  function checkLayoutTarget(row: Data, baseline?: string) {
    for (const change of pending) {
      if (!sameResource(r, change)) continue;
      if (
        !change.targetId ||
        change.targetId !== row.id ||
        (r.kind === "Menu" &&
          changesAllMenuItems(change.method) &&
          change.menuBaseline !== baseline) ||
        (r.kind === "WidgetArea" &&
          change.method === "delete" &&
          (!baseline || change.args.expectedWidgetsVersion !== baseline)) ||
        (change.method === "delete" && !matchesLayoutDeletion(change, r.kind, row))
      )
        staleActions.add(change.key);
    }
  }
  let titleField: string | undefined;
  const titleSources = new Map<string, Data>();
  const isStale = async (change: Change, item: Data, revision: string | undefined) => {
    if (change.method === "unschedule")
      return (
        !revision || !change.cancelScheduledAt || item.scheduledAt !== change.cancelScheduledAt
      );
    if (change.args.revision !== revision) return true;
    if (change.method !== "update") return false;
    const changes = obj(change.args.changes);
    if (bylineConflict(item, changes)) return true;
    const patches = changes.references;
    return !!patches && !!(await referenceConflict(api, change.ref, item, revision, obj(patches)));
  };
  const result = (value: unknown, d?: Data): Result => {
    if (!needs.length && action !== "Entry.comments")
      throw new Error("Missing EmDash read permissions.");
    return {
      value,
      needs,
      cursor: d?.nextCursor ? str(d.nextCursor) : undefined,
      ...(staleActions.size && { staleActions }),
      ...(fieldCreatedAt.size && { fieldCreatedAt }),
      ...(titleField && { titleField }),
      ...(titleSources.size && { titleSources }),
    };
  };
  const page = (data: Data, project: (x: Data) => unknown) =>
    result(rows(data.items).map(project), data);
  const options = obj(a.options ?? {});
  const current = () => entryPath(r);
  const collectionSlug = () => str(r.collection ?? r.id);
  const id = () => seg(r.id);
  const query = { cursor: typeof cursor === "object" ? cursor.main : cursor, limit: 40 };
  const all = (path: string, params?: Data, key?: string) =>
    collectRows((next) => api.get(path, next ? { ...params, cursor: next } : params), key);
  // Recheck the entire reviewed deletion before hiding the target or any
  // linked field. Catalog visibility also affects later reorder decisions.
  const checkDeletions = async (catalogRows?: Data[]) => {
    for (const change of pending) {
      if (change.method !== "deleteCollection" || staleActions.has(change.key)) continue;
      const slug = str(change.args.slug);
      if (catalogRows) {
        if (!catalogRows.some((row) => row.slug === slug)) {
          staleActions.add(change.key);
          continue;
        }
      } else if (
        slug !== collectionSlug() &&
        !rows(change.args.removedFields).some((field) =>
          str(field.name).startsWith(collectionSlug() + "."),
        )
      )
        continue;
      try {
        const inventory = await collectionDeletion(api, slug);
        if (!matchesCollectionDeletion(inventory, change.args)) {
          staleActions.add(change.key);
          continue;
        }
        if (!catalogRows) add("catalog");
        add("relations", slug);
        add("draft-reader", slug);
      } catch (error) {
        // The relation and draft checks can fail even when schema reads
        // still work. Keep the saved answer without the unused permissions.
        if (!(
          error instanceof ActionApplyError ||
          (error instanceof ProviderError && [403, 404].includes(error.status))
        ))
          throw error;
        staleActions.add(change.key);
      }
    }
  };
  const catalog = async (known?: Data) => {
    add("catalog");
    const saved = rows((await all("schema/collections")).items);
    for (const row of saved) checkCollectionTarget(row);
    await checkDeletions(saved);
    // The catalog alone cannot validate a field assignment. Check each
    // affected collection once, including earlier edits in this branch.
    const affected = new Set<string>();
    for (const change of pending) {
      if (!assignsCollectionField(change) || !change.ref.id || staleActions.has(change.key))
        continue;
      const settings = obj(change.args.settings);
      // A list replacement can be the precondition of a later catalog edit.
      if (
        settings.label !== undefined ||
        settings.sortOrder !== undefined ||
        obj(settings.admin ?? {}).listColumns !== undefined
      )
        affected.add(change.ref.id);
    }
    for (const row of saved) {
      if (typeof row.slug !== "string" || !affected.has(row.slug)) continue;
      let detail = known?.slug === row.slug ? known : row;
      if (!Array.isArray(detail.fields)) {
        try {
          detail = await collectionForEdit(api, row.slug, {}, pending);
        } catch (error) {
          // This read only refines a pending summary. The saved catalog is
          // still usable if a field is too large or unavailable.
          if (!(
            error instanceof ResponseTooLargeError ||
            error instanceof ActionApplyError ||
            (error instanceof ProviderError && [403, 404].includes(error.status))
          ))
            throw error;
        }
      }
      if (
        !row.id ||
        detail.id !== row.id ||
        detail.slug !== row.slug ||
        !Array.isArray(detail.fields)
      ) {
        for (const change of pending)
          if (change.ref.id === row.slug && assignsCollectionField(change))
            staleActions.add(change.key);
        continue;
      }
      add("model", row.slug, row.id);
      previewCollectionSettings(detail, pending, staleActions);
    }
    return previewCatalog(saved, pending, staleActions);
  };
  const locale = a.locale ?? r.locale;
  const publication = async (target: Ref, item: Data) => {
    if (!item.draftRevisionId) return item;
    const snapshotId = str(item.draftRevisionId);
    const snapshot = await draftSnapshot(api, target, snapshotId);
    // The checked entry's draft requirement covers its snapshots, even after pruning.
    // REST overlays draft fields, but leaves the old URL on the live row.
    const slug = snapshot._slug;
    return typeof slug === "string" || slug === null ? { ...item, slug } : item;
  };
  // Mention suggestions search the whole site, including people with no
  // connection to this entry. A direct reviewer can still read its threads.
  if (action === "Discussion.findPeople" && r.single)
    throw new Error("Open the entry through a Collection binding to search for people to mention.");
  // EmDash accepts a slug here and returns no resolved entry ID.
  if (action === "Entry.terms" && r.single)
    throw new Error("Open the entry through a Collection binding to read term assignments.");
  if (action === "Discussion.findPeople" || action === "Entry.lockStatus") {
    const { revision } = await entry(api, r);
    add(revision ? "draft" : "published", r.collection, r.id);
  }
  switch (action) {
    case "Site.listCollections":
    case "Schema.listCollections": {
      return result(await catalog());
    }
    case "Collection.getSchema":
    case "Entry.getSchema":
    case "CollectionModel.read": {
      // A direct Entry grant follows the entry ID, even if the collection slug is reused.
      if (r.single) await entry(api, r);
      const x =
        r.kind === "CollectionModel" && a.collectionEdit
          ? await collectionForEdit(api, collectionSlug(), obj(a.collectionEdit), pending)
          : record(await api.get(modelPath(collectionSlug()), { includeFields: true }));
      if (r.single) await entry(api, r);
      if (r.collectionId) assertId(x, r.collectionId);
      checkCollectionTarget(x);
      add("model", collectionSlug(), x.id);
      if (
        r.kind === "CollectionModel" &&
        pending.some((change) => change.method === "reorderCollections")
      )
        await catalog(x);
      else await checkDeletions();
      if (r.kind === "CollectionModel") previewCollectionSettings(x, pending, staleActions);
      const model =
        r.kind === "CollectionModel"
          ? pick(
              x,
              "labelSingular description icon group supports urlPattern routable hasSeo hidden admin sortOrder editLocking commentsEnabled commentsModeration commentsClosedAfterDays commentsAutoApproveUsers titleField dateField",
            )
          : {};
      const detail = result({
        ...model,
        ...pick(x, "slug label"),
        supportsRevisions: Array.isArray(x.supports) && x.supports.includes("revisions"),
        fields: rows(x.fields).map(schemaField),
      });
      if (r.kind === "CollectionModel") detail.modelId = str(x.id);
      return detail;
    }
    case "CollectionModel.listFields":
    case "CollectionModel.getField": {
      const path = modelPath(r.id);
      // Field endpoints resolve the slug again and omit the collection ID.
      // A pinned grant must project fields from the exact row we checked.
      const collection = record(
        r.collectionId ? await api.get(path, { includeFields: true }) : await api.get(path),
      );
      if (r.collectionId) assertId(collection, r.collectionId);
      checkCollectionTarget(collection);
      add("model", r.id, collection.id);
      await checkDeletions();
      if (r.collectionId) {
        const fields = rows(collection.fields);
        if (method === "listFields") return result(fields.map(schemaField));
        const field = fields.find((item) => item.slug === a.slug);
        if (!field) throw new ProviderError(404, "NOT_FOUND");
        return result(schemaField(field));
      }
      if (method === "getField") {
        const request = api.get(path + "/fields/" + seg(a.slug));
        const added = pending.some(
          (change) =>
            sameResource(r, change) &&
            !staleActions.has(change.key) &&
            change.method === "addField" &&
            obj(change.args.field).slug === a.slug,
        );
        if (!added) return result(projectField(record(await request)));
        // A pending add may replace a saved field queued for deletion. On
        // either a hit or a confirmed miss, fold the complete list for the
        // replacement's ID and default position. Propagate other errors.
        await currentRow(request);
      }
      return page(await all(path + "/fields"), schemaField);
    }
    case "Schema.listOrphans": {
      ownerOnly();
      const d = await all("schema/orphans", undefined, "tables");
      return result(d.items.map((x) => x.slug ?? x.name));
    }
    case "Schema.listBlockTypes": {
      add("blocks");
      return page(await all("schema/block-types"), (x) => {
        checkBlockTarget(x);
        return pick(x, "slug label");
      });
    }
    case "BlockType.read": {
      const x = record(await api.get("schema/block-types/" + id()));
      if (r.pin) assertId(x, r.pin);
      checkBlockTarget(x);
      add("block", r.id, x.id);
      return result(blockDetails(x));
    }
    case "Site.search":
    case "Site.suggest":
    case "Collection.search": {
      const collection = r.kind === "Collection" ? r.id : undefined;
      // Public search ignores bearer credentials and always returns published entries.
      if (options.status !== undefined && options.status !== "published")
        throw new Error(
          "Search only supports published entries. Use collection.listEntries() for other statuses.",
        );
      add("search", collection);
      const suggest = method === "suggest";
      const d = await api.get(suggest ? "search/suggest" : "search", {
        ...query,
        limit: suggest ? 20 : 40,
        q: a.query,
        collections: collection,
        scope: options.scope,
        status: options.status ?? "published",
        locale: options.locale ?? locale,
      });
      return page(d, (x) => {
        if (collection && x.collection !== collection)
          throw new Error("Search returned an unrelated collection.");
        add("published", str(x.collection), str(x.id));
        return {
          ...pick(x, "id collection title"),
          ...searchLink(api, x.url),
          ...(!suggest && { ...pick(x, "slug locale score"), excerpt: x.snippet }),
        };
      });
    }
    case "Collection.listEntries":
    case "Collection.listTrash":
    case "Collection.translations": {
      const trash = method === "listTrash",
        translations = method === "translations";
      const publishedOnly = method === "listEntries" && options.status === "published";
      const resumeAll = typeof cursor === "object" && "allStatuses" in cursor;
      const draft =
        trash ||
        ((!publishedOnly || !!transitions?.length || resumeAll) &&
          (await drafts(api, collectionSlug())));
      if (!draft && options.status && !publishedOnly) throw new Error("Draft access is required.");
      add(draft && !publishedOnly ? "editorial" : "list", collectionSlug());
      const date = obj(options.date ?? {});
      const path =
        collectionPath(collectionSlug()) +
        (trash ? "/trash" : translations ? "/" + seg(a.entryId) + "/translations" : "");
      // Two independent cursors cannot establish a shared sort boundary.
      // For an explicit creation-time sort, scan the ordered provider stream
      // once and apply the status filter after previewing each row.
      const ordered = method === "listEntries" && !!(options.order || options.orderBy);
      const customSort = !!options.orderBy && options.orderBy !== "createdAt";
      // The sort cursor is independent of the status filter. Narrow it
      // back to the published stream as soon as the draft scan is unnecessary.
      const allStatuses =
        draft && ordered && !customSort && !!transitions?.length && (!cursor || resumeAll);
      const params = {
        ...query,
        ...pick(options, "locale order orderBy authorId fieldFilters includeInferredBylines"),
        // EmDash ignores direction unless the sort field is also present.
        ...(options.order && !options.orderBy ? { orderBy: "createdAt" } : {}),
        status: allStatuses ? undefined : options.status,
        ...listSearch(options.query),
        bylines: Array.isArray(options.bylines) ? options.bylines.join(",") : options.bylines,
        dateField: date.field,
        dateFrom: date.from,
        dateTo: date.to,
      };
      const resume = typeof cursor === "object" && "scan" in cursor ? cursor : undefined;
      const main: Data = translations
        ? await all(path, params, "translations")
        : resume && !resume.main
          ? { items: [] }
          : await sizedPage(api, path, params, query.limit);
      // The route accepts slugs too. Verify the stable ID in the variants
      // before recording any of them, without downloading the working copy.
      if (translations && !rows(main.items).some((row) => row.id === a.entryId))
        throw new Error("EmDash returned a different resource. Select it again.");
      // Empty pages and rows containing only a conventional title need no
      // schema lookup. Pending edits and supplemental pages can add other fields.
      if (
        (method === "listEntries" && pending.length) ||
        rows(main.items).some((row) =>
          Object.keys(obj(row.data ?? {})).some((key) => key !== "title"),
        )
      ) {
        titleField = configuredTitle(await entryModel(api, r));
      }
      // EmDash lists live columns even with a newer working copy. Taking an
      // entry offline retains the working fields, but only publication promotes its slug.
      const workingSummaries = new Map<string, ReturnType<typeof summary>>();
      const prepareTransitions = async (items: Data[]) => {
        if (method !== "listEntries" || !pending.length) return;
        for (const row of items) {
          const changes = pending.filter(
            (x) =>
              x.ref.kind === "Entry" &&
              x.ref.collection === r.id &&
              x.ref.id === row.id &&
              ["update", "publish", "unpublish", "schedule", "unschedule", "discardDraft"].includes(
                x.method,
              ),
          );
          if (!changes.length) continue;
          try {
            const working = await entry(api, changes[0].ref);
            for (const change of changes) {
              if (!working.revision || (await isStale(change, working.item, working.revision))) {
                staleActions.add(change.key);
                continue;
              }
              // Keep saved sort keys in their provider-assigned positions.
              // The working version remains available on the entry itself.
              if (!customSort && (change.method === "publish" || change.method === "unpublish")) {
                const preview =
                  change.method === "publish"
                    ? await publication(change.ref, working.item)
                    : working.item;
                workingSummaries.set(str(row.id), summary(preview, titleField));
              }
              if (change.method === "update") {
                const data = obj(row.data ?? {});
                titleSources.set(str(row.id), {
                  title: data.title,
                  name: data.name,
                  ...(titleField && { [titleField]: data[titleField] }),
                });
              }
            }
          } catch (error) {
            if (!(error instanceof ResponseTooLargeError)) throw error;
            // The live summary fits even when an editor's working copy
            // or a publication snapshot does not. Skip only this overlay.
            for (const change of changes) staleActions.add(change.key);
            workingSummaries.delete(str(row.id));
            titleSources.delete(str(row.id));
          }
        }
      };
      await prepareTransitions(rows(main.items));
      const project = (x: Data) => {
        if (!draft && x.status !== "published") throw new Error("Draft access is required.");
        const working = workingSummaries.get(str(x.id));
        const publicSummary = publishedOnly && x.status === "published";
        // EmDash uses the collection's draft permission for the whole Trash
        // list. A restore must not invalidate this historical observation.
        if (!trash)
          add(working || (draft && !publicSummary) ? "draft" : "published", collectionSlug(), x.id);
        return working ?? summary(x, titleField);
      };
      if (ordered) {
        const sorted = page(main, project);
        if (allStatuses && typeof sorted.cursor === "string")
          sorted.cursor = { main: sorted.cursor, allStatuses: true };
        return sorted;
      }
      const candidates = resume
        ? resume.remaining.filter((candidate) => transitions?.includes(candidate))
        : cursor
          ? []
          : transitions;
      if (!draft || !options.status || !candidates?.length) return page(main, project);

      // EmDash cannot combine an ID set with arbitrary entry filters. Fetch
      // at most one supplemental page per next(), keeping every other filter.
      // Only pending entries outside the requested status can be missing.
      const remaining = new Set(candidates);
      const items = rows(main.items);
      for (const item of items) remaining.delete(str(item.id));
      if (!remaining.size) return page(main, project);
      // These are full content records, so a supplemental page can hit the
      // response limit independently of the filtered results. In that case
      // keep the provider's cursor even if a single record is too large.
      let extra: Data;
      try {
        extra = await sizedPage(
          api,
          path,
          {
            ...params,
            status: undefined,
            cursor: resume?.scan,
          },
          8,
        );
      } catch {
        return page(main, project);
      }
      const entering = rows(extra.items).filter(
        (item) => remaining.delete(str(item.id)) && item.status !== options.status,
      );
      await prepareTransitions(entering);
      const mainCursor = main.nextCursor ? str(main.nextCursor) : undefined;
      return {
        value: [...items, ...entering].map(project),
        supplementalIds: new Set(entering.map((row) => str(row.id))),
        needs,
        staleActions,
        titleField,
        titleSources,
        cursor:
          remaining.size && extra.nextCursor
            ? { main: mainCursor, scan: str(extra.nextCursor), remaining: [...remaining] }
            : mainCursor,
      };
    }
    case "Collection.listAuthors":
      add("authors", r.id);
      return page(await all(collectionPath(r.id) + "/authors"), person);
    case "Entry.read":
    case "Entry.references": {
      const markdown = options.richText === "markdown";
      const rendition = await entry(api, r, markdown);
      const { revision } = rendition;
      let item = rendition.item;
      // MCP renders Markdown but omits the reference selections. Check the saved
      // lists on a REST copy of the same revision before previewing a combined edit.
      if (
        markdown &&
        pending.some((change) => {
          if (
            change.method !== "update" ||
            !sameResource(r, change) ||
            change.args.revision !== revision
          )
            return false;
          const changes = obj(change.args.changes);
          return !!(changes.references || changes.bylines);
        })
      ) {
        const saved = await entry(api, r);
        if (saved.revision !== revision)
          throw new Error("The entry changed while reading Markdown. Read it again.");
        item = { ...saved.item, data: rendition.item.data };
      }
      add(revision ? "draft" : "published", r.collection, r.id);
      for (const change of pending)
        if (
          ["discardDraft", "update", "publish", "unpublish", "schedule", "unschedule"].includes(
            change.method,
          ) &&
          sameResource(r, change) &&
          (await isStale(change, item, revision))
        )
          staleActions.add(change.key);
      if (method === "read") {
        const publishing =
          revision &&
          pending.some(
            (x) => sameResource(r, x) && x.method === "publish" && x.args.revision === revision,
          );
        titleField = await prepareEntryRead(api, r, options, pending, {
          stale: staleActions,
          saved: obj(item.data ?? {}),
        });
        return result(
          details(publishing ? await publication(r, item) : item, revision, titleField),
        );
      }
      for (const change of pending) {
        if (
          staleActions.has(change.key) ||
          !pendingAssignment(
            change,
            r,
            item,
            "references",
            a.field === undefined ? undefined : str(a.field),
          )
        )
          continue;
        if (
          change.ref.id !== r.id &&
          change.ref.kind === "Entry" &&
          change.args.revision !== undefined
        ) {
          const source = await entry(api, change.ref);
          if (await isStale(change, source.item, source.revision)) continue;
        }
        throw new Error(
          "Wait for the shared reference change to be decided, then read references() again for the current selection.",
        );
      }
      // Only confirmed replacements hide the existing targets from the observation.
      const replaced = new Set(
        pending.flatMap((change) =>
          !staleActions.has(change.key) && change.method === "update" && sameResource(r, change)
            ? Object.keys(obj(obj(change.args.changes).references ?? {}))
            : [],
        ),
      );
      const fields = (
        a.field === undefined ? Object.keys(obj(item.references ?? {})) : [str(a.field)]
      ).filter((slug) => !replaced.has(slug));
      return result(await references(api, r, item, revision, { needs, fields }));
    }
    case "Entry.compare": {
      add("comparison", r.collection, r.id);
      const { item, revision } = await entry(api, r);
      for (const change of pending)
        if (
          change.method === "update" &&
          sameResource(r, change) &&
          (await isStale(change, item, revision))
        )
          staleActions.add(change.key);
      await prepareEntryRead(api, r, {}, pending, {
        stale: staleActions,
        comparison: true,
        saved: obj(item.data ?? {}),
      });
      const d = await api.get(current() + "/compare");
      if (!revision || revision !== (await entry(api, r)).revision)
        throw new Error("The entry changed during comparison.");
      return result({
        published: clean(d.live),
        draft: clean(d.draft),
        revision,
        hasChanges: d.hasChanges,
      });
    }
    case "Entry.revisions": {
      if (
        a.limit !== undefined &&
        (!Number.isInteger(a.limit) || Number(a.limit) < 1 || Number(a.limit) > 50)
      )
        throw new Error("Request between 1 and 50 recent revisions.");
      // History has its own draft check and resolves trashed IDs. A live GET
      // can exceed the response cap even when the requested snapshots fit.
      // Check every returned snapshot since the provider also accepts slugs.
      add("history", r.collection, r.id);
      return page(
        await route(
          api,
          "revision_list",
          {
            collection: r.collection,
            id: r.id,
            limit: a.limit ?? 50,
          },
          () => api.get(current() + "/revisions", { limit: a.limit ?? 50 }),
        ),
        (x) => {
          if (x.entryId !== r.id || x.collection !== r.collection)
            throw new Error("EmDash returned a revision for a different entry.");
          return {
            id: x.id,
            createdAt: x.createdAt,
            fields: clean(x.data) ?? {},
            author: x.author ? person(obj(x.author)) : null,
          };
        },
      );
    }
    case "Entry.terms": {
      const item = await assignmentEntry(api, r);
      const taxonomy = str(a.taxonomy);
      // Every locale shares one assignment list. Deleting a family through
      // a pending translation removes the saved assignments too.
      const family = new Set([taxonomy]);
      for (const change of pending) if (createsTaxonomy(change, taxonomy)) family.add(change.key);
      const deletions = new Set<unknown>();
      const translations: Change[] = [];
      const wait =
        "Wait for the taxonomy change to be decided, then read terms() again for the current selection.";
      for (const change of pending) {
        if (pendingAssignment(change, r, item, "taxonomies", taxonomy)) throw new Error(wait);
        if (change.ref.kind !== "Taxonomy" || !family.has(str(change.ref.id))) continue;
        if (change.method === "delete") throw new Error(wait);
        if (change.method === "deleteTerm") deletions.add(change.args.id);
        if (change.method === "createTerm" && obj(change.args.input).translationOf)
          translations.push(change);
      }
      const d = await api.get(current() + "/terms/" + seg(taxonomy));
      const terms = rows(d.terms);
      const unresolved = rows(d.unresolved);
      // Deleting a selected variant changes the ID or removes the assignment.
      // Even a non-primary unresolved variant contributes an available locale.
      if (
        deletions.size &&
        (terms.some((x) => deletions.has(x.id)) ||
          unresolved.some((x) => rows(x.translations).some((t) => deletions.has(t.id))))
      )
        throw new Error(wait);
      await checkAssignmentTranslations(api, taxonomy, translations, d, terms, unresolved, wait);
      // The terms response does not attest to publication. Even a resolved
      // selection can have been read after the entry was unpublished.
      add("draft", r.collection, r.id);
      // The provider compares assignments by the first variant when the
      // entry locale has no term. Group IDs cannot be used as term IDs.
      const expectedTermIds = [
        ...terms.map((t) => str(t.id)),
        ...unresolved.flatMap((x) => {
          const [first] = rows(x.translations);
          return first ? [str(first.id)] : [];
        }),
      ];
      return result({
        terms: terms.map((x) => pick(x, termKeys)),
        unresolved: unresolved.map((x) => pick(x, "translationGroup availableLocales")),
        expectedTermIds,
      });
    }
    case "Entry.lockStatus": {
      ownerOnly();
      const d = await api.get(current() + "/lock");
      // EmDash lock routes also accept slugs. Recheck a direct binding
      // before disclosing a status response that lacks the entry ID.
      if (r.single) await entry(api, r);
      return result({
        ...pick(d, "enabled room"),
        heldByAccount: d.heldByCaller,
        holder: d.holder
          ? { ...pick(obj(d.holder), "userId acquiredAt expiresAt"), name: obj(d.holder).userName }
          : null,
      });
    }
    case "Discussion.findPeople":
      ownerOnly();
      return page(await all(current() + "/threads/mentionable", { q: a.query }), person);
    case "Discussion.list": {
      add("discussion", r.collection, r.id);
      // Saved threads remain readable in Trash. Check the entry only for
      // matching pending writes, including deletions EmDash allows there.
      const edits: Change[] = [];
      let trashed = false;
      for (const change of pending) {
        const { ref } = change;
        if (ref.collection !== r.collection) continue;
        if (ref.kind === "Entry" && ref.id === r.id && change.method === "trash") trashed = true;
        if (
          (ref.kind === "Discussion" && ref.id === r.id) ||
          (ref.kind === "Thread" && ref.entry === r.id)
        ) {
          // Older queued batches can contain writes after Trash. Earlier
          // replies can still apply before the entry leaves the collection.
          if (trashed) staleActions.add(change.key);
          else edits.push(change);
        }
      }
      if (edits.length) {
        const snapshot = edits.some((x) => !deletesNote(x.ref, x.method))
          ? await entry(api, r).catch(() => undefined)
          : undefined;
        const checks = discussionChecks(api, r, threadPages);
        for (const change of edits) {
          if (deletesNote(change.ref, change.method)) {
            if (!temporary(change.ref.id)) {
              const thread = await checks.thread(str(change.ref.id)).catch(() => undefined);
              if (
                !(change.method === "delete"
                  ? thread?.removable
                  : thread?.removableComments.has(str(change.args.id)))
              )
                staleActions.add(change.key);
            }
            continue;
          }
          if (!snapshot) {
            staleActions.add(change.key);
            continue;
          }
          if (change.args.revision !== undefined && change.args.revision !== snapshot.revision) {
            staleActions.add(change.key);
            continue;
          }
          if (
            change.ref.kind === "Thread" &&
            change.method === "setStatus" &&
            !temporary(change.ref.id)
          ) {
            // A decision is part of the cursor for the whole discussion,
            // including pages before the thread first becomes visible.
            const thread = await checks.thread(str(change.ref.id)).catch(() => undefined);
            if (!thread?.resolvable) staleActions.add(change.key);
          }
          if (change.ref.kind === "Discussion") {
            try {
              await checkSavedAttachments(
                api,
                r,
                change.method,
                change.args,
                snapshot.item,
                checks,
              );
            } catch {
              // A missing field or failed schema read hides only the preview.
              staleActions.add(change.key);
            }
          }
        }
      }
      // A changed thread can enter as well as leave a status filter.
      const changing = edits.some(
        (change) =>
          !staleActions.has(change.key) &&
          (change.method === "setStatus" || change.method === "reply"),
      );
      const threadStatus = changing ? "all" : a.status;
      return page(
        await sizedPage(
          api,
          current() + "/threads",
          { ...query, status: threadStatus },
          query.limit,
        ),
        (x) => {
          if (x.entryId !== r.id || x.collection !== r.collection)
            throw new Error("EmDash returned a thread outside the selected entry.");
          threadPages?.remember(str(x.id), {
            cursor: query.cursor,
            status: typeof threadStatus === "string" ? threadStatus : "open",
          });
          // Recheck the page's own permissions too. A reply between the
          // lookup and this page can revoke the author's right to delete.
          for (const change of edits) {
            if (change.ref.kind !== "Thread" || change.ref.id !== x.id) continue;
            const operation = change.method;
            if (
              (operation === "delete" && obj(x.can ?? {}).delete !== true) ||
              (operation === "setStatus" && obj(x.can ?? {}).resolve === false)
            )
              staleActions.add(change.key);
            if (operation === "deleteComment" || operation === "editComment") {
              const reply = rows(x.comments).find((c) => c.id === change.args.id);
              const allowed = obj(reply?.can ?? {});
              if (
                !reply ||
                reply.deletedAt != null ||
                (operation === "deleteComment" ? allowed.delete !== true : allowed.edit === false)
              )
                staleActions.add(change.key);
            }
          }
          return {
            ...pick(x, "id status anchor anchorState"),
            mentions: rows(x.mentions).map(person),
            comments: rows(x.comments).map((c) => ({
              ...pick(c, "id body createdAt editedAt deletedAt"),
              author: c.author ? person(obj(c.author)) : null,
            })),
          };
        },
      );
    }
    case "Entry.comments": {
      const project = (x: Data): Data => ({
        ...pick(x, "id parentId authorName body createdAt"),
        replies: rows(x.replies ?? []).map(project),
      });
      return page(await api.get("comments/" + seg(r.collection) + "/" + id(), query), project);
    }
    case "MediaLibrary.list":
    case "MediaFolder.list": {
      const folder = r.kind === "MediaFolder" ? r.id : undefined;
      if (folder) add("folder", folder);
      else add("library");
      const d = await api.get("media", {
        ...query,
        ...listSearch(options.query),
        mimeType: options.mimeType,
        folderId: folder ?? (options.unfiledOnly ? "unfiled" : undefined),
      });
      return page(d, (x) => {
        if (folder && x.folderId !== folder) throw new Error("Asset has moved.");
        return media(x, api);
      });
    }
    case "MediaLibrary.listFolders": {
      // The inventory and all names share media:read, which outlives an individual folder.
      add("folders");
      const data = await api.get("media/folders", { ...query, ...listSearch(a.query) });
      const items = rows(data.items);
      const names = new Map<string, string | null>();
      for (const change of pending) {
        // Ignore invalid names still queued by an older Worker.
        const name = mediaFolderName(change.args.name);
        if (change.method === "createFolder" && name) names.set(change.key, name);
        if (change.ref.kind !== "MediaFolder") continue;
        if (change.method === "delete") names.set(str(change.ref.id), null);
        if (change.method === "rename" && name && names.get(str(change.ref.id)) !== null)
          names.set(str(change.ref.id), name);
      }
      const term = folderNameKey(String(a.query ?? ""));
      const matches = (name: string) => folderNameKey(name).includes(term);
      // Saved matches stay on their provider page. Add only new matches to
      // the first page so a rename cannot duplicate a later cursor row.
      if (!cursor) {
        for (const [folderId, name] of names) {
          if (!name || !matches(name) || items.some((item) => item.id === folderId)) continue;
          if (!temporary(folderId)) {
            if (!term) continue;
            try {
              const saved = assertId(
                record(await api.get("media/folders/" + seg(folderId))),
                folderId,
              );
              if (matches(str(saved.name))) continue;
            } catch (error) {
              if (
                error instanceof ProviderError &&
                error.status === 404 &&
                error.code === "NOT_FOUND"
              )
                continue;
              throw error;
            }
          }
          items.unshift({ id: folderId, name });
        }
      }
      return result(
        items.flatMap((item) => {
          const folderId = str(item.id);
          const name = names.has(folderId) ? names.get(folderId) : str(item.name);
          if (!name || !matches(name)) return [];
          return [{ id: folderId, name }];
        }),
        data,
      );
    }
    case "MediaFolder.read":
      add("folder", r.id);
      return result(
        pick(assertId(record(await api.get("media/folders/" + id())), r.id), "id name"),
      );
    case "Asset.read":
    case "Asset.download": {
      if (r.folder) add("folder", r.folder);
      else add("library");
      const x = await asset(api, r);
      if (method === "read") {
        const info = media(x, api);
        if (!r.folder && (grant.ref.kind === "MediaLibrary" || grant.ref.kind === "Site")) {
          const version = await replacementVersion(api, x);
          if (version) return result({ ...info, replacementVersion: version });
        }
        return result(info);
      }
      add("file", r.id);
      return result((await api.binary(deliveryUrl(api, x))).body);
    }
    case "Bylines.translations":
      return bylineTranslations(api, str(a.id), pending);
    case "Bylines.list": {
      add("bylines");
      const directory = page(
        await bylinePage(
          api,
          { ...pick(options, "search locale isGuest userId"), cursor: query.cursor },
          query.limit,
        ),
        (x) => pick(x, bylineKeys),
      );
      if (pending.length) await previewBylinePage(api, directory, options, pending, !cursor);
      return directory;
    }
    case "Byline.read":
      add("bylines");
      return result(
        pick(assertId(record(await api.tool("byline_get", { id: r.id })), r.id), bylineKeys),
      );
    case "Taxonomies.list":
    case "Taxonomy.translations": {
      add("taxonomies", locale);
      const locales = taxonomyChecks(api, true);
      const variants =
        method === "list"
          ? await locales.inventory(locale ? str(locale) : undefined)
          : (
              await currentRow(
                all("taxonomies/" + id() + "/translations", { locale }, "translations"),
              )
            )?.items;
      // A locale filter can normalize an old spelling away. Hydrate the
      // exact IDs in translation order from a single unfiltered inventory.
      const definitions =
        method === "translations" && variants?.length
          ? new Map((await locales.inventory()).map((row) => [str(row.id), row]))
          : undefined;
      const { value: visible, localized } = await locales.observe(async (checks) => {
        const items = [];
        for (const x of variants ?? []) {
          const value = method === "list" ? x : definitions?.get(str(x.id));
          if (!value || (method === "translations" && value.name !== r.id))
            throw new Error("The taxonomy translation changed. Read the family again.");
          if (r.pin && taxonomyGroup(value) !== r.pin)
            throw new Error("The taxonomy changed. Select it again.");
          assertId(value, x.id);
          const preview = await replayTaxonomy(
            api,
            str(value.name ?? r.id),
            value,
            pending,
            undefined,
            checks,
          );
          if (!preview.deleted) items.push(pick(preview.value, taxonomyKeys));
        }
        const created = await pendingDefinitions(api, pending, checks, r, locale);
        if (!variants && !created.length) throw new ProviderError(404, "NOT_FOUND");
        return [...items, ...created];
      });
      if (localized) add("content-locales");
      return result(visible);
    }
    case "Taxonomy.read": {
      const locales = taxonomyChecks(api, true);
      const data = await currentRow(api.get("taxonomies/" + id(), { locale }));
      // A saved family supplies its default. A new family opens on the
      // first valid explicit creation. An explicit locale can also select
      // a pending variant ahead of EmDash's saved fallback.
      if (!data || locale) {
        const {
          value: [created],
          localized,
        } = await locales.observe(
          (checks) => pendingDefinitions(api, pending, checks, r, locale),
          (definitions) => definitions[0],
        );
        if (created) {
          add("taxonomies");
          if (localized) add("content-locales");
          return result(created);
        }
      }
      if (!data) throw new ProviderError(404, "NOT_FOUND");
      const x = record(data);
      if (r.pin && taxonomyGroup(x) !== r.pin)
        throw new Error("The taxonomy changed. Select it again.");
      const { value: preview, localized } = await locales.observe(
        (checks) => replayTaxonomy(api, str(r.id), x, pending, undefined, checks),
        (state) => (state.deleted ? undefined : pick(state.value, taxonomyKeys)),
      );
      if (preview.deleted) throw new Error("This resource was deleted.");
      add("taxonomies", x.locale);
      if (localized) add("content-locales");
      return result(pick(preview.value, taxonomyKeys));
    }
    case "Taxonomy.listTerms":
    case "Taxonomy.getTerm":
    case "Taxonomy.termTranslations": {
      // Term routes resolve a name, not a taxonomy family ID. Recheck
      // the pin after the last read even for a slug or translation lookup.
      const termResult = async (value: unknown) => {
        if (r.pin) await ensureParent(api, r);
        return result(value);
      };
      const path = "taxonomies/" + id() + "/terms";
      add("term-list", r.id, options.locale ?? locale);
      const termLocale = method === "getTerm" ? locale : options.locale;
      async function prepareTerms() {
        const { changes, unsaved, withoutManifest } = await effectiveTermChanges(api, r, pending);
        const candidates = withoutManifest ? [...changes, ...withoutManifest] : changes;
        // A saved row must still be addressable by slug and locale.
        // Moves and translations can affect siblings across locales.
        const needsInventory = candidates.some(
          ({ method: operation, args }) =>
            operation === "deleteTerm" ||
            operation === "reorderTerms" ||
            (operation === "createTerm"
              ? !!(
                  obj(args.input).translationOf ||
                  obj(args.input).parentId ||
                  obj(args.input).slug
                )
              : operation === "updateTerm"),
        );
        const inventory = unsaved
          ? new Map<string, Data>()
          : needsInventory
            ? await termInventory(api, str(r.id))
            : undefined;
        const savedRoute = !unsaved && !(method === "termTranslations" && temporary(a.id));
        const preview = candidates.length
          ? await termPreview(
              api,
              inventory ?? new Map(),
              changes,
              termLocale,
              withoutManifest,
            ).catch((error: unknown) => {
              // A supplemental locale probe can fail even when the
              // caller's saved slug or locale remains available. Never
              // substitute a saved answer for a provisional resource.
              if (!savedRoute || (error instanceof ProviderError && error.status === 401))
                throw error;
              return undefined;
            })
          : undefined;
        const other = await preview?.compare().catch(() => null);
        if (other === null) {
          // A lookup needed only to estimate the observer's view must not
          // take down the saved route. Provisional resources have no saved
          // answer, so retain their preview with the stricter requirement.
          if (savedRoute) return { inventory, preview: undefined, unsaved, other: undefined };
          add("content-locales");
        }
        return { inventory, preview, unsaved, other };
      }
      const { inventory, preview, unsaved, other } = await prepareTerms().catch(
        (error: unknown) => {
          // The all-locale inventory is only supplemental for an exact slug
          // or a filtered list. Never simulate against an incomplete tree.
          if (
            !(error instanceof ResponseTooLargeError) ||
            !(method === "getTerm" || (method === "listTerms" && termLocale))
          )
            throw error;
          return { inventory: undefined, preview: undefined, unsaved: false, other: undefined };
        },
      );
      type TermView = ReturnType<typeof previewTermUpdates> & { filter?: string };
      function visibleTerms(render: (view: TermView | undefined) => Data[]) {
        const visible = render(preview);
        if (other) {
          const comparable = (items: Data[]) =>
            JSON.stringify(items.map((row) => pick(row, termKeys)));
          // The other view can lack the requested provisional term or
          // be unable to choose a unique slug. A successful read in this
          // view then discloses the outcome of the locale check.
          try {
            if (comparable(visible) !== comparable(render(other))) add("content-locales");
          } catch {
            add("content-locales");
          }
        }
        return visible.map((row) => pick(row, termKeys));
      }
      const edited = (view: TermView | undefined, items: Data[]) =>
        view
          ? items.filter((row) => !view.deleted.has(str(row.id))).map((row) => view.edit(row))
          : items;
      const additions = (view?: TermView) =>
        view?.created.filter(
          (term) => !termLocale || (view.filter ?? termLocale) === term.locale,
        ) ?? [];
      if (
        method === "getTerm" &&
        !unsaved &&
        !preview?.affectedSlugs.has(str(a.slug)) &&
        !additions(preview).some((row) => row.slug === a.slug)
      ) {
        const row = obj((await api.get(path + "/" + seg(a.slug), { locale })).term);
        return termResult(visibleTerms((view) => edited(view, [row]))[0]);
      }
      if (method === "termTranslations") {
        const requested = str(a.id);
        // Share only the saved inventory. A provisional translation may
        // resolve to a saved group in just one of the two locale views.
        const provisional = temporary(requested);
        const terms =
          inventory ??
          (provisional ? new Map<string, Data>() : await termInventory(api, str(r.id)));
        const visible = visibleTerms((view) => {
          if (view?.deleted.has(requested)) throw new Error("The term is pending deletion.");
          const member = provisional ? view?.anchors.get(requested) : requested;
          const saved = member ? terms.get(member) : undefined;
          if (member && !saved) throw new Error("The term is outside the selected taxonomy.");
          const group = saved ? taxonomyGroup(saved) : view?.groups.get(requested);
          const translations = saved
            ? [...terms.values()]
                .filter((row) => taxonomyGroup(row) === group)
                .toSorted((left, right) => str(left.locale).localeCompare(str(right.locale)))
            : [];
          const variants =
            view?.created.filter((row) => group && group === view.groups.get(str(row.id))) ?? [];
          const projected = edited(view, [...translations, ...variants]);
          if (!member && !projected.length)
            throw new Error("Wait for EmDash to create the term before opening its translations.");
          return projected;
        });
        return termResult(visible);
      }
      // EmDash resolves locale aliases and older stored locale codes.
      const terms =
        inventory && (unsaved || !termLocale)
          ? [...inventory.values()]
          : flattenTerms(rows((await api.get(path, { locale: termLocale })).terms));
      // The tree is ordered for display. It cannot tell us which of
      // several equivalent locale spellings wins a slug lookup.
      let preferred: unknown;
      if (method === "getTerm" && termLocale && terms.filter((t) => t.slug === a.slug).length > 1)
        preferred = obj((await api.get(path + "/" + seg(a.slug), { locale })).term).id;
      const visible = visibleTerms((view) => {
        const items = edited(view, [...terms, ...additions(view)]);
        if (method === "getTerm") {
          const matches = items.filter((term) => term.slug === a.slug);
          if (matches.length <= 1) return matches;
          if (!termLocale)
            return matches
              .toSorted(
                (left, right) =>
                  str(left.locale).localeCompare(str(right.locale)) ||
                  str(left.id).localeCompare(str(right.id)),
              )
              .slice(0, 1);
          const winner =
            matches.find((row) => row.id === preferred) ??
            matches.find((row) => row.locale === (view?.filter ?? termLocale));
          if (!winner)
            throw new Error("Wait for the term changes before resolving this locale's aliases.");
          return [winner];
        }
        const parent = options.parentId
          ? terms.find((term) => term.id === options.parentId)
          : undefined;
        const parentId = parent
          ? taxonomyGroup(parent)
          : options.parentId
            ? (view?.groups.get(str(options.parentId)) ?? options.parentId)
            : undefined;
        const filtered = items.filter(
          (t) =>
            (!parentId || t.parentId === parentId) &&
            (!options.search ||
              str(t.label).toLowerCase().includes(str(options.search).toLowerCase())),
        );
        if (view) filtered.sort((left, right) => view.position(left) - view.position(right));
        return filtered;
      });
      if (method !== "getTerm") return termResult(visible);
      if (!visible.length) throw new Error("No term with that slug in this preview.");
      return termResult(visible[0]);
    }
    case "Layout.listMenus":
    case "Layout.menuTranslations": {
      if (method === "menuTranslations" && temporary(a.id))
        throw new Error("Wait for EmDash to save the menu before listing translations.");
      add("menus", locale);
      const d: Data =
        method === "listMenus"
          ? await all("menus", { locale })
          : await api.tool("menu_translations", { id: a.id });
      const menus: Data[] = [];
      for (const row of rows(d.translations ?? d.items)) {
        if (!supportsResourceKey(row.name) || !supportsResourceKey(row.locale)) continue;
        const deletion = pending.find((change) => matchesLayoutDeletion(change, "Menu", row));
        if (deletion) {
          // Inventories omit the items. Suppress only a deletion that can
          // still apply to the list the caller reviewed.
          const savedMenu = await api
            .get("menus/" + seg(row.name), { locale: row.locale })
            .catch((error: unknown) => {
              if (
                error instanceof ResponseTooLargeError ||
                (error instanceof ProviderError && [403, 404].includes(error.status))
              )
                return undefined;
              throw error;
            });
          if (
            savedMenu &&
            matchesLayoutDeletion(deletion, "Menu", savedMenu) &&
            deletion.menuBaseline === (await menuFingerprint(savedMenu.items))
          )
            continue;
        }
        menus.push(pick(row, menuKeys));
      }
      return result(menus);
    }
    case "Menu.read": {
      const d = await api.get("menus/" + id(), { locale });
      if (r.pin) assertId(d, r.pin);
      if (locale && locale !== d.locale)
        throw new Error("The menu locale changed. Select it again.");
      const baseline = await menuFingerprint(d.items);
      checkLayoutTarget(d, baseline);
      const items = rows(d.items);
      needs.push(...menuNeeds(r, d));
      return result({
        ...pick(d, menuKeys),
        itemsVersion: await menuVersion(api, d.id, baseline),
        items: items.map((x) => {
          // EmDash returns nullable link fields but only accepts strings or
          // omitted properties on creation. Keep a root's parentId null.
          const optional = pick(x, "referenceCollection referenceId target titleAttr cssClasses");
          const url = menuUrl(x);
          if (url != null) optional.url = url;
          for (const key of Object.keys(optional)) if (optional[key] == null) delete optional[key];
          return { ...pick(x, "id parentId sortOrder label type"), ...optional };
        }),
      });
    }
    case "Layout.listSections":
    case "Layout.listWidgetAreas": {
      const sections = method === "listSections";
      const path = sections ? "sections" : "widget-areas";
      add(path);
      const data = sections
        ? await sizedPage(
            api,
            path,
            { ...pick(options, "search source"), cursor: query.cursor },
            query.limit,
          )
        : await all(path).catch((error: unknown) => {
            if (error instanceof ResponseTooLargeError)
              throw new Error(
                "The widget area list is too large. Open a known area by name with getWidgetArea(name).",
              );
            throw error;
          });
      const kind = sections ? "Section" : "WidgetArea";
      const visible: Data[] = [];
      for (const row of rows(data.items)) {
        if (!supportsResourceKey(sections ? row.slug : row.name)) continue;
        const deletion = pending.find((x) => matchesLayoutDeletion(x, kind, row));
        if (deletion) {
          if (sections) continue;
          // The inventory can omit the widgets. Verify the same detail
          // that a pending deletion must still match at dispatch.
          try {
            const saved = record(await api.get("widget-areas/" + seg(row.name)));
            if (
              matchesLayoutDeletion(deletion, kind, saved) &&
              deletion.args.expectedWidgetsVersion &&
              deletion.args.expectedWidgetsVersion === (await widgetsVersion(api, saved))
            )
              continue;
          } catch {
            // A failed detail check must not hide a saved area.
          }
        }
        visible.push(row);
      }
      return page(
        { ...data, items: visible },
        // Each inventory has one site-wide permission, including section
        // content. Direct reads below still verify the selected identity.
        (x) => (sections ? sectionInfo(x) : pick(x, "name label")),
      );
    }
    case "Section.read":
    case "WidgetArea.read": {
      const section = r.kind === "Section";
      const x = record(await api.get((section ? "sections/" : "widget-areas/") + id()));
      if (r.pin) assertId(x, r.pin);
      const version = section ? undefined : await widgetsVersion(api, x);
      checkLayoutTarget(x, version);
      add(section ? "sections" : "widget-areas");
      return result(
        section ? sectionInfo(x) : { ...pick(x, "name label widgets"), widgetsVersion: version },
      );
    }
    case "PluginTools.list":
    case "PluginTools.getTool": {
      ownerOnly();
      const selected = grant.tools ?? {};
      const name = method === "getTool" ? str(a.name) : undefined;
      if (name && !Object.hasOwn(selected, name)) throw new Error("Choose a granted plugin tool.");
      if (name) {
        const [tool] = await api.plugins([name], "schema");
        if (tool.hash !== selected[name]) throw new Error("Reselect changed plugin tools.");
        return result(pick(tool, "name description inputSchema"));
      }
      const names = Object.keys(selected);
      const summaries = new Map(
        (await api.plugins(names, "summary")).map((tool) => [tool.name, tool]),
      );
      // Only the pinned name can be shown for a changed or removed tool.
      return result(
        names.map((key) => {
          const tool = summaries.get(key);
          return tool && tool.hash === selected[key]
            ? pick(tool, "name description")
            : { name: key, needsReselection: true };
        }),
      );
    }
  }

  // These routes disclose administrative information or a full portable site.
  protect();
  const operation = () => transfer + (r.kind === "Export" ? "exports/" : "imports/") + id();
  switch (action) {
    case "Moderation.list": {
      const { items, continuation } = await inbox(api, options, cursor, pending);
      return { ...result(items), cursor: continuation };
    }
    case "Moderation.counts": {
      const counts = pick(await api.get("admin/comments/counts"), commentStatuses.join(" "));
      for (const [commentId, next] of moderationDecisions(pending)) {
        let saved;
        try {
          saved = record(await api.get("admin/comments/" + seg(commentId)));
        } catch (error) {
          if (error instanceof ProviderError && error.status === 404 && error.code === "NOT_FOUND")
            continue;
          throw error;
        }
        const prior = str(saved.status);
        if (prior === next) continue;
        if (
          saved.id !== commentId ||
          !commentStatuses.includes(prior) ||
          !(Number(counts[prior]) > 0)
        )
          throw new Error("The moderation inbox changed. Read counts again.");
        counts[prior] = Number(counts[prior]) - 1;
        counts[next] = Number(counts[next]) + 1;
      }
      return result(counts);
    }
    case "Moderation.get": {
      const next = moderationDecisions(pending).get(str(a.id));
      const saved = comment(record(await api.get("admin/comments/" + seg(a.id))));
      return result(next ? { ...saved, status: next } : saved);
    }
    case "Administration.settings":
      return result(
        pick(
          await api.get("settings"),
          "title tagline url staging postsPerPage dateFormat timezone logo favicon social seo",
        ),
      );
    case "Redirects.list": {
      const edits = pending.filter(
        (change) =>
          sameResource(r, change) &&
          (change.method === "update" || change.method === "delete") &&
          !temporary(change.args.id),
      );
      const filters = pick(options, "search group enabled auto");
      // Broaden mutable filters so pending edits can enter the saved page.
      const equality = new Set<string>();
      const redirectEdits = new Map<string, string>();
      for (const edit of edits) {
        const target = str(edit.args.id);
        redirectEdits.set(target, (redirectEdits.get(target) ?? "") + "/" + edit.key);
        if (edit.method === "delete") continue;
        const patch = obj(edit.args.patch);
        if (options.enabled !== undefined && patch.enabled !== undefined) {
          delete filters.enabled;
          equality.add(str(edit.args.id));
        }
        if (options.group !== undefined && patch.groupName !== undefined) {
          delete filters.group;
          equality.add(str(edit.args.id));
        }
      }
      const previous = typeof cursor === "object" ? cursor : undefined;
      // A preview may have work left after the last provider page.
      const data: Data =
        previous && !previous.main
          ? { items: [] }
          : await sizedPage(api, "redirects", { ...filters, cursor: query.cursor }, query.limit);
      const scan = previous?.redirectScan;
      const pendingIds = previous?.deferredRedirects;
      if (!scan && !pendingIds?.size && !previous?.hiddenRedirects?.size && !edits.length)
        return page(data, redirect);
      const paths = options.search ? editedRedirectPaths(edits) : new Set<string>();
      const items = rows(data.items);
      const supplementalIds = new Set<string>();
      const hiddenRedirects = new Map<string, string>();
      const deferredRedirects = new Set<string>();
      let budget = 8;
      const revisit = new Set<string>();
      const missed = new Set<string>();
      const candidates = new Set([
        ...(pendingIds ?? []),
        ...redirectEdits.keys(),
        ...(previous?.hiddenRedirects?.keys() ?? []),
        ...(scan?.remaining ?? []),
      ]);
      for (const target of candidates) {
        if (
          previous?.preview?.shown.has(target) ||
          previous?.preview?.previewIds.includes(target) ||
          items.some((row) => row.id === target)
        )
          continue;
        const changed = previous?.redirectEdits?.get(target) !== redirectEdits.get(target);
        const hidden = previous?.hiddenRedirects?.get(target);
        if (hidden && !changed && !scan?.remaining.has(target)) {
          // An editor can invalidate a hiding action without changing its key.
          // Check once per saved page. Preview-only continuations drain just
          // the unfinished checks, so an unchanged rule cannot keep them open.
          if (!previous?.main && !pendingIds?.has(target)) {
            hiddenRedirects.set(target, hidden);
            continue;
          }
          if (!budget) {
            hiddenRedirects.set(target, hidden);
            deferredRedirects.add(target);
            continue;
          }
          budget--;
          const rule = await savedRedirect(api, target, options);
          if (!rule) continue;
          if (JSON.stringify(redirectConfig(rule)) === hidden) hiddenRedirects.set(target, hidden);
          else if (options.search) missed.add(target);
          else items.push(rule);
          continue;
        }
        const deferred = pendingIds?.has(target) || (hidden !== undefined && changed);
        // Recheck consumed rows when the edit hiding them changes. Let the
        // provider decide whether their saved paths still match the search.
        if (
          options.search &&
          (scan?.remaining.has(target) ||
            (cursor && equality.has(target) && changed) ||
            (deferred && (changed || !paths.has(target))))
        )
          missed.add(target);
        if (
          (changed || deferred) &&
          (paths.has(target) || (cursor && !options.search && (equality.has(target) || deferred)))
        )
          revisit.add(target);
      }
      // A newly enabled or regrouped match can precede the main cursor.
      // Search independently, retaining the provider's LIKE and auto filters.
      // Resume only when all the remaining IDs were covered by this scan.
      let redirectScan: RedirectScan | undefined;
      if (missed.size) {
        const resume =
          scan &&
          [...missed].every(
            (target) =>
              scan.remaining.has(target) &&
              previous?.redirectEdits?.get(target) === redirectEdits.get(target),
          )
            ? scan
            : undefined;
        let next = resume?.next;
        const seen = new Set(resume?.seen);
        for (let pageIndex = 0; pageIndex < 2; pageIndex++) {
          let batch: Data;
          try {
            batch = await sizedPage(
              api,
              "redirects",
              {
                ...pick(options, "search auto"),
                cursor: next,
              },
              100,
            );
          } catch (error) {
            // Even a single row exceeds the cap. Keep the main page and
            // leave unresolved previews for a fresh search.
            if (!(error instanceof ResponseTooLargeError)) throw error;
            next = undefined;
            break;
          }
          for (const rule of rows(batch.items)) {
            const target = str(rule.id);
            if (!missed.delete(target)) continue;
            items.push(rule);
            revisit.delete(target);
          }
          next = batch.nextCursor ? str(batch.nextCursor) : undefined;
          if (!next || !missed.size || seen.has(next)) {
            next = undefined;
            break;
          }
          seen.add(next);
        }
        if (next) redirectScan = { next, remaining: missed, seen };
      }
      // Check a bounded number of individually edited paths on each page.
      // Unvisited changes stay eligible even if the main cursor has ended.
      for (const redirectId of revisit) {
        if (!budget) {
          deferredRedirects.add(redirectId);
          continue;
        }
        budget--;
        const rule = await savedRedirect(api, redirectId, options);
        if (rule) {
          items.push(rule);
          if (options.search) supplementalIds.add(redirectId);
        }
      }
      const matches = result(items.map(redirect), data);
      const main = typeof matches.cursor === "string" ? matches.cursor : undefined;
      if (main || redirectScan || deferredRedirects.size)
        matches.cursor = { main, redirectEdits, redirectScan, deferredRedirects, hiddenRedirects };
      return { ...matches, supplementalIds };
    }
    case "Redirects.get":
      return result(redirect(record(await api.get("redirects/" + seg(a.id)))));
    case "Redirects.missingPages":
      return page(await api.get("redirects/404s", { ...query, search: a.search }), (x) =>
        pick(x, "path createdAt referrer userAgent ip"),
      );
    case "Redirects.missingPageCounts": {
      const { items } = await api.get("redirects/404s/summary", { limit: a.limit });
      return result(rows(items).map((row) => pick(row, "path count")));
    }
    case "Users.list":
      return page(
        await api.get("admin/users", {
          ...pick(options, "search"),
          ...query,
          role: options.role ? roles.indexOf(str(options.role)) * 10 : undefined,
        }),
        user,
      );
    case "Users.get": {
      const x = await api.get("admin/users/" + seg(a.id));
      return result(user(obj(x.user ?? x.item ?? x)));
    }
    case "Users.listDomains": {
      const { rules, created } = await signupDomains(api);
      return { ...result(rules), domainCreatedAt: created };
    }
    case "Maintenance.usage": {
      add("asset", a.id);
      const d = await api.get("media/" + seg(a.id) + "/usage", query);
      return result(
        {
          coverage: obj(d.coverage).status,
          settings: rows(d.siteSettings).map((x) => x.setting),
          entries: rows(d.items).map((x) => ({
            id: x.contentId,
            collection: x.collection,
            locale: x.locale,
            occurrences: rows(x.sources).flatMap((s) =>
              rows(s.occurrences).map((o) => ({
                field: o.fieldSlug,
                path: o.fieldPath,
                index: o.occurrenceIndex,
                draft: s.variant === "draft_overlay",
              })),
            ),
          })),
        },
        d,
      );
    }
    case "Maintenance.searchStats":
      return result(obj((await api.get("search/stats")).collections));
    case "Maintenance.mediaProgress":
      return result(await api.get(usage + "progress"));
    case "Maintenance.mediaActivation":
      return result(await api.get(usage + "activation"));
    case "Maintenance.mediaWork":
      return page(await api.get(usage + "work", { ...query, collection: a.collection }), job);
    case "Maintenance.collectionDeletions":
      return page(
        await api.get(usage + "collection-deletions", { ...query, state: a.state ?? "failed" }),
        job,
      );
    case "Transfers.capabilities": {
      const x = await route(api, "site_transfer_capabilities", {}, () =>
        api.get(transfer + "capabilities"),
      );
      const limits = { ...obj(x.limits) };
      for (const [key, maximum] of Object.entries({
        maxBlobBytes: maxQueuedFileBytes,
        chunkBytes: maxQueuedFileBytes,
        manifestBytes: maxManifestBytes,
      })) {
        const site = limits[key];
        if (typeof site === "number") limits[key] = Math.min(site, maximum);
      }
      return result({
        ...pick(x, "features formatVersions"),
        limits,
        ...pick(obj(x.portableDomain), "empty blockers"),
      });
    }
    case "Transfers.listExports":
    case "Transfers.listImports":
      return page(
        await api.get(transfer + (method === "listExports" ? "exports" : "imports"), query),
        status,
      );
    case "Export.status":
    case "Import.status":
      return result(await readTransferStatus(api, r));
    case "Export.manifest":
      return result(
        await readBytesCapped(await api.binary(operation() + "/manifest"), maxManifestBytes),
      );
    case "Export.file":
    case "Export.archive":
      return result(
        (
          await api.binary(
            operation() + (method === "file" ? "/files/" + filePath(a.path) : "/archive"),
          )
        ).body,
      );
    case "Import.missingFiles":
      return page(await api.get(operation() + "/missing", query), (x) =>
        pick(x, "path bytes sha256"),
      );
    case "Import.canonicalPlan": {
      const { bytes } = await verifiedImportPlan(api, r);
      if (bytes.byteLength > maxManifestBytes)
        throw new Error(
          "This plan exceeds the 8 MiB execution limit. Reduce the package and analyze it again.",
        );
      return result(bytes);
    }
    case "Import.plan": {
      const { plan, planDigest, blockers } = await verifiedImportPlan(api, r);
      const settings = obj(plan.settings ?? {});
      return result({
        ...pick(plan, "packageDigest counts warnings transformations"),
        blockers,
        planDigest,
        settings: {
          title: importSetting(settings.title),
          tagline: importSetting(settings.tagline),
        },
        choices: plan.decisions ?? plan.choices,
        principals: rows(plan.principals ?? []).map((p) =>
          pick(p, "id displayName suggestedUserId references"),
        ),
      });
    }
    case "Import.receipt": {
      const d = await route(api, "site_import_receipt", { operationId: r.id }, () =>
        api.get(operation() + "/receipt"),
      );
      return result(
        pick(
          obj(d.receipt ?? d),
          "operationId packageDigest planDigest originSiteId targetSiteId logicalDigest receiptDigest completedAt counts warnings",
        ),
      );
    }
    default:
      throw new Error("Unsupported EmDash read " + action);
  }
}
