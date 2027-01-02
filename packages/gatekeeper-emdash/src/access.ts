import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import { ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import {
  storagePath,
  obj,
  ProviderError,
  segment as seg,
  str,
  type Source,
  type Data,
  rows,
} from "./wire";
import type { Ref } from "./resources";

export type Need = [kind: string, ...ids: string[]];
const savedIds = (r: Ref) =>
  [r.collection, r.entry, r.id].filter((x): x is string => !!x && !x.startsWith("pending:"));
/** Sensitive answers with no observer check: users, moderation, logs, settings, transfers and
 * plugin output. No collaborator passes, and Workshop treats the answer as restricted data. */
export const privateNeed = (r: Ref): Need => ["restricted-" + r.kind, ...savedIds(r)];
/** Answers with no observer check that hold nothing sensitive, such as a lock holder or the
 * names of the granted tools. No collaborator passes, but reading one must not put the
 * reader's chat or gadget into restricted mode. */
export const ownerOnlyNeed = (r: Ref): Need => ["private-" + r.kind, ...savedIds(r)];
export function requirements(origin: string, needs: Need[]) {
  return [
    ...new Set(
      needs.map(([kind, ...ids]) =>
        formatSubresourceId({
          fragments: [{ name: kind, id: origin }, ...ids.map((id) => ({ name: "id", id }))],
        }),
      ),
    ),
  ];
}
export function assertId(item: Data, id: unknown) {
  if (!id || item.id !== id)
    throw new Error("EmDash returned a different resource. Select it again.");
  return item;
}
export const collectionPath = (slug: unknown) => "content/" + seg(slug);
export const entryPath = (ref: Ref) =>
  collectionPath(ref.collection) + "/" + seg(ref.entry ?? ref.id);
export const modelPath = (slug: unknown) => "schema/collections/" + seg(slug);

export async function entry(api: Source, r: Ref, markdown = false) {
  const data = markdown
    ? await api.tool("content_get", { collection: r.collection, id: r.id, markdown: true })
    : await api.get(entryPath(r));
  const item = assertId(obj(data.item), r.id);
  if (item.type !== r.collection || (r.locale !== undefined && item.locale !== r.locale))
    throw new Error("The entry moved.");
  if (item.status !== "published" && !data._rev) throw new Error("Draft access is required.");
  return { item, revision: typeof data._rev === "string" ? data._rev : undefined };
}
/** The draft ID comes from a checked entry. Verify the snapshot before using its staged metadata. */
export async function draftSnapshot(api: Source, r: Ref, id: string) {
  const snapshot = assertId(obj((await api.get("revisions/" + seg(id))).item), id);
  if (snapshot.entryId !== r.id || snapshot.collection !== r.collection)
    throw new Error("EmDash returned a revision for a different entry.");
  return obj(snapshot.data);
}
/** Probe the authenticated GET status without buffering a potentially large row.
 * Membership checks must still parse the actual data. */
export async function canGet(api: Source, path: string, params?: Data) {
  const response = params ? await api.binary(path, params) : await api.binary(path);
  await response.body?.cancel();
  return response.ok;
}

export async function drafts(api: Source, collection: string) {
  try {
    return await canGet(api, collectionPath(collection) + "/trash", { limit: 1 });
  } catch (e) {
    if (e instanceof ProviderError && e.status === 403) return false;
    throw e;
  }
}
export function deliveryUrl(api: Source, item: Data) {
  // EmDash interpolates the raw key on lists and omits the URL on detail.
  // Rebuild only that exact route. Explicit signed or CDN URLs are opaque.
  const base = "/_emdash/api/media/file/";
  const raw = typeof item.storageKey === "string" ? base + item.storageKey : undefined;
  const href =
    item.url == null || (raw && (item.url === raw || item.url === api.origin + raw))
      ? base + storagePath(item.storageKey)
      : item.url;
  const url = new URL(str(href), api.origin);
  if (url.protocol !== "https:") throw new Error("Expected an HTTPS delivery URL.");
  return url.href;
}
export async function asset(api: Source, r: Ref) {
  const item = assertId(obj((await api.get("media/" + seg(r.id))).item), r.id);
  if (r.folder && item.folderId !== r.folder)
    throw new Error("That asset is outside the selected folder.");
  return item;
}

/** Stable across changes to the default locale. Legacy definitions use their own ID. */
export function taxonomyGroup(item: Data) {
  return str(item.translationGroup ?? item.id);
}
export async function ensureParent(api: Source, r: Ref) {
  if (r.collectionId) {
    const slug = r.collection ?? r.id;
    assertId(obj((await api.get(modelPath(slug))).item), r.collectionId);
  }
  if (r.pin) {
    const path =
      r.kind === "Taxonomy"
        ? "taxonomies/"
        : r.kind === "BlockType"
          ? "schema/block-types/"
          : undefined;
    if (!path) throw new Error("Unexpected EmDash identity.");
    const data = await api.get(path + seg(r.id), { locale: r.locale });
    const item = obj(data.item ?? data.taxonomy ?? data);
    if (r.kind === "Taxonomy") {
      if (taxonomyGroup(item) !== r.pin) throw new Error("The taxonomy changed. Select it again.");
    } else assertId(item, r.pin);
  }
  if (r.folder) assertId(obj((await api.get("media/folders/" + seg(r.folder))).item), r.folder);
}

// The editors endpoint checks content:read_drafts against the global
// revisions table even after a collection's own content table is gone.
const revisionEditors = (collection: string, target: string) =>
  collectionPath(collection) + "/" + seg(target) + "/revisions/editors";

// The translations route omits entry bodies and hides unpublished variants
// from subscribers. A slug match cannot prove access.
async function visibleVariant(
  api: Source,
  collection: string,
  id: string,
): Promise<Data | undefined> {
  const data = await api.get(collectionPath(collection) + "/" + seg(id) + "/translations");
  const variant = rows(data.translations).find((item) => item.id === id);
  return variant && { ...variant, translationGroup: data.translationGroup };
}

/** Assignment routes accept slugs and omit the resolved entry ID.
 * Use the exact visible translation without loading the full entry. */
export async function assignmentEntry(api: Source, ref: Ref) {
  const item = await visibleVariant(api, str(ref.collection), str(ref.id)).catch(
    (error: unknown) => {
      if (
        error instanceof ProviderError &&
        error.status === 404 &&
        (error.code === "NOT_FOUND" || error.code === "COLLECTION_NOT_FOUND")
      )
        throw new ActionApplyError(
          "The entry is no longer available. Select it again before editing its terms.",
        );
      throw error;
    },
  );
  if (!item) throw new ActionApplyError("EmDash returned a different resource. Select it again.");
  if (ref.locale !== undefined && item.locale !== ref.locale)
    throw new ActionApplyError("The entry moved. Select it again before editing its terms.");
  return item;
}

// EmDash shows all menu links to draft readers. Other readers can see
// links to a published row or translation group. Remember the IDs seen so
// far so several links in one collection can share a single paged scan.
async function menuAccess(api: Source, collection: string, target: string) {
  const path = collectionPath(collection);
  try {
    if (await canGet(api, revisionEditors(collection, target))) return async () => true;
  } catch (error) {
    if (!(error instanceof ProviderError && [403, 404].includes(error.status))) throw error;
  }
  return pagedAccess(
    (cursor) => sizedPage(api, path, { status: "published", cursor }, 20),
    (row) => {
      if (row.status !== "published") return [];
      return row.translationGroup ? [str(row.id), str(row.translationGroup)] : [str(row.id)];
    },
    async (id) => {
      // A menu may reference a stable row or a translation group. A slug
      // match alone does not prove the recorded target is still visible.
      try {
        const item = obj((await api.get(path + "/" + seg(id))).item);
        return item.id === id && item.type === collection && item.status === "published";
      } catch (error) {
        if (error instanceof ResponseTooLargeError)
          return (await visibleVariant(api, collection, id))?.status === "published";
        if (error instanceof ProviderError && [403, 404].includes(error.status)) return false;
        throw error;
      }
    },
  );
}

/** Retry large content records and section trees at the same cursor with fewer rows. */
export function sizedPage(api: Source, path: string, params: Data, limit: number) {
  return retryPage(limit, (size) => api.get(path, { ...params, limit: size }));
}

/** Check directory access without fetching a real author's hydrated biography. */
export function bylineProbe() {
  return { userId: crypto.randomUUID(), limit: 1 };
}

/** MCP returns hydrated credits including biographies and custom fields. */
export function bylinePage(api: Source, params: Data, limit: number) {
  return retryPage(limit, (size) => api.tool("byline_list", { ...params, limit: size }));
}

async function retryPage(limit: number, load: (size: number) => Promise<Data>) {
  for (;;) {
    try {
      return await load(limit);
    } catch (error) {
      if (!(error instanceof ResponseTooLargeError) || limit <= 1) throw error;
      limit = Math.floor(limit / 2);
    }
  }
}

// Share one lazy inventory scan among all IDs in an observer check. The
// caller discards the scan before checking another account or generation.
function pagedAccess(
  load: (cursor?: string) => Promise<Data>,
  ids: (row: Data) => string[],
  direct?: (id: string) => Promise<boolean>,
) {
  const visible = new Set<string>();
  let cursor: string | undefined | null;
  const seen = new Set<string>();
  return async (id: string) => {
    if (!visible.has(id) && (await direct?.(id))) visible.add(id);
    while (!visible.has(id)) {
      if (cursor === null) return false;
      const page = await load(cursor);
      for (const row of rows(page.items)) for (const key of ids(row)) visible.add(key);
      cursor = page.nextCursor ? str(page.nextCursor) : null;
      if (cursor && (seen.has(cursor) || seen.size >= 100))
        throw new Error("EmDash did not return a complete collection within the request limit.");
      if (cursor) seen.add(cursor);
    }
    return true;
  };
}

export type TrashPage = { cursor?: string; locale?: string };

/** A cursor locates a page, never proves membership. Check that page first.
 * If the entry has been restored and trashed again, it can precede the cursor. */
export async function trashEntry(api: Source, collection: string, id: string, hint?: TrashPage) {
  const path = collectionPath(collection) + "/trash";
  if (hint) {
    try {
      const page = await sizedPage(api, path, hint, 40);
      if (page.nextCursor && page.nextCursor === hint.cursor)
        throw new Error("EmDash repeated a trash page.");
      const item = rows(page.items).find((row) => row.id === id);
      if (item) return item;
    } catch (error) {
      if (!(error instanceof ProviderError && error.code === "INVALID_CURSOR")) throw error;
    }
  }
  let found: Data | undefined;
  await pagedAccess(
    (cursor) => sizedPage(api, path, { cursor }, 100),
    (row) => {
      if (row.id === id) found = row;
      return [str(row.id)];
    },
  )(id);
  return found;
}

/** Only removal routes accept an entry in Trash. */
export function deletesNote(ref: Ref, method: string) {
  return ref.kind === "Thread" && (method === "delete" || method === "deleteComment");
}

/** Page hints are local to one connection, collection and entry. */
export type ThreadPage = { status: string; cursor?: string };
export interface ThreadPages {
  get(id: string): ThreadPage | undefined;
  remember(id: string, page: ThreadPage): void;
}

/** The editorial list resolves live and trashed entries without loading
 * their bodies. Keep only the metadata needed to verify pending writes. */
export function discussionThreads(api: Source, ref: Ref, pages?: ThreadPages) {
  const threads = new Map<
    string,
    {
      field: unknown;
      removable: boolean;
      resolvable: boolean;
      removableComments: Set<string>;
    }
  >();
  const path = entryPath(ref) + "/threads";
  function remember(row: Data) {
    if (row.entryId !== (ref.entry ?? ref.id) || row.collection !== ref.collection) return [];
    const id = str(row.id);
    const anchor = obj(row.anchor ?? {});
    const can = obj(row.can ?? {});
    threads.set(id, {
      field: anchor.type === "entry" ? undefined : anchor.field,
      removable: can.delete === true,
      resolvable: can.resolve === true,
      removableComments: new Set(
        rows(row.comments)
          .filter((c) => c.deletedAt == null && obj(c.can ?? {}).delete === true)
          .map((c) => str(c.id)),
      ),
    });
    return [id];
  }
  const find = pagedAccess(
    (cursor) => sizedPage(api, path, { cursor, status: "all" }, 40),
    remember,
    async (id) => {
      if (threads.has(id)) return true;
      const hint = pages?.get(id);
      if (!hint) return false;
      try {
        const data = await sizedPage(api, path, hint, 40);
        for (const row of rows(data.items)) remember(row);
        return threads.has(id);
      } catch (error) {
        if (
          error instanceof ResponseTooLargeError ||
          (error instanceof ProviderError && error.code === "INVALID_CURSOR")
        )
          return false;
        throw error;
      }
    },
  );
  return async (id: string) => ((await find(id)) ? threads.get(id) : undefined);
}

/** Flatten EmDash's localized term tree, including all descendants. */
export function flattenTerms(items: Data[]): Data[] {
  return items.flatMap((item) => [item, ...flattenTerms(rows(item.children ?? []))]);
}

/** Terms may exist in locales that use a fallback taxonomy definition. */
export async function termInventory(api: Source, taxonomy: string) {
  const data = await api.get("taxonomies/" + seg(taxonomy) + "/terms");
  return new Map(flattenTerms(rows(data.terms)).map((term) => [str(term.id), term]));
}

type InventoryPath =
  | "taxonomies"
  | "sections"
  | "widget-areas"
  | "schema/collections"
  | "schema/block-types";

// Observer credentials never receive a URL from another account. Only these known
// resource kinds can produce a read, at the observer's own verified origin.
async function probe(
  api: Source,
  kind: string,
  ids: string[],
  targets: Map<string, Awaited<ReturnType<typeof menuAccess>>>,
  inventoryAccess: (path: InventoryPath) => Promise<boolean>,
): Promise<boolean> {
  const [a, b, c] = ids;
  const read = (path: string, params?: Data) => canGet(api, path, params);
  switch (kind) {
    case "catalog":
      return !ids.length && inventoryAccess("schema/collections");
    case "content-locales":
      return read("manifest");
    case "byline-fields":
      return ids.length === 0 && read("admin/byline-fields");
    case "relations":
      return read("relations", { collection: str(a) });
    // Both catalog and detail routes require site-wide schema:read.
    // A past observation survives deletion. Live pinned reads still check IDs.
    case "model":
      return ids.length === 2 && inventoryAccess("schema/collections");
    case "blocks":
      return !ids.length && inventoryAccess("schema/block-types");
    case "block":
      return ids.length === 2 && inventoryAccess("schema/block-types");
    case "list":
      if (ids.length !== 1) return false;
      try {
        return await read(collectionPath(a), { status: "published", limit: 1 });
      } catch (error) {
        // The list route checks content:read before opening the collection
        // table. Returned entries still have their own visibility checks.
        if (
          error instanceof ProviderError &&
          error.status === 404 &&
          error.code === "COLLECTION_NOT_FOUND"
        )
          return true;
        throw error;
      }
    case "trashed":
    case "editorial":
    case "authors":
    case "draft-reader":
      // Author IDs and names (never email), draft lists and historical Trash
      // rows share the site draft permission even after the table is gone.
      return (
        ids.length === (kind === "trashed" ? 2 : 1) && read(revisionEditors(a, "permission-check"))
      );
    case "reference-target":
    case "published":
    // Older publication previews included the snapshot ID. EmDash can
    // prune that row, but requires the same draft access to read its data.
    case "snapshot":
    case "draft": {
      const draft = kind === "draft" || kind === "snapshot";
      if (ids.length !== (kind === "snapshot" ? 3 : 2)) return false;
      let data: Data;
      try {
        data = await api.get(collectionPath(a) + "/" + seg(b));
      } catch (error) {
        // History outlives a publication, a Trash row and even its collection.
        // Trash and revision editors both enforce site-wide content:read_drafts.
        // Probe that permission without reading unrelated Trash bodies.
        const missing =
          error instanceof ProviderError &&
          error.status === 404 &&
          (error.code === "NOT_FOUND" || error.code === "COLLECTION_NOT_FOUND");
        if (missing || (draft && error instanceof ResponseTooLargeError))
          return read(revisionEditors(a, "permission-check"));
        if (error instanceof ResponseTooLargeError) {
          const variant = await visibleVariant(api, a, b);
          return (
            !!variant &&
            (variant.status === "published" || read(revisionEditors(a, "permission-check")))
          );
        }
        throw error;
      }
      const item = obj(data.item);
      if (item.id !== b || item.type !== a) return false;
      if (draft) return !!data._rev;
      // A past publication can now be a draft. Only draft readers get _rev then.
      return item.status === "published" || !!data._rev;
    }
    case "comparison":
    case "history":
      // Comparisons and revision lists check this same site-wide permission
      // but also require a row that may have been purged since the observation.
      return ids.length === 2 && read(revisionEditors(a, "permission-check"));
    case "terms":
      // Legacy assignments have no publication evidence either. A successful
      // terms lookup today cannot establish the earlier selection was public.
      return ids.length === 3 && read(revisionEditors(a, "permission-check"));
    case "discussion":
      if (ids.length !== 2) return false;
      try {
        return await read(collectionPath(a) + "/" + seg(b) + "/threads", { limit: 1 });
      } catch (error) {
        // The thread route checks both editorial:comment and draft access
        // before resolving the collection and entry. A generic 404 proves neither.
        if (
          error instanceof ProviderError &&
          error.status === 404 &&
          (error.code === "NOT_FOUND" || error.code === "COLLECTION_NOT_FOUND")
        )
          return true;
        throw error;
      }
    case "search":
      // Public search has no separate permission. Each result records its own
      // published entry. History survives a change to a database without FTS.
      return ids.length <= 1;
    case "library":
      return read("media", { limit: 1 });
    case "folders":
      return read("media/folders", { limit: 1 });
    case "folder":
      // Both routes require media:read. Historical IDs survive deletion,
      // while new reads still check the live folder and asset membership.
      return !!a && read("media/folders", { limit: 1 });
    case "asset":
      // Legacy list and metadata observations recorded the row and sometimes
      // its parent. Both GETs enforce the same site-wide media:read permission.
      return !!a && ids.length <= 2 && read("media", { limit: 1 });
    case "file": {
      const data = obj((await api.get("media/" + seg(a))).item);
      if (data.id !== a) return false;
      return canGet(api, deliveryUrl(api, data));
    }
    case "byline":
    case "bylines":
      // Older translation lists recorded each variant. All three byline
      // tools require content:read, including after a variant is removed.
      if (ids.length !== (kind === "byline" ? 1 : 0)) return false;
      await api.tool("byline_list", bylineProbe());
      return true;
    case "menus":
      return read(kind, { locale: a });
    case "menu":
      // Legacy reads recorded the exact menu. The inventory has the same
      // menu permission, and the original links have their own checks.
      return (ids.length === 2 || ids.length === 3) && read("menus", { locale: c });
    case "menu-target": {
      if (ids.length !== 2) return false;
      let allowed = targets.get(a);
      if (!allowed) {
        allowed = await menuAccess(api, a, b);
        targets.set(a, allowed);
      }
      return allowed(b);
    }
    // Inventories and details share their respective permissions, including
    // full section content and widgets. Older observations used exact IDs.
    case "section":
      return (ids.length === 1 || ids.length === 2) && inventoryAccess("sections");
    case "area":
      return ids.length === 2 && inventoryAccess("widget-areas");
    case "sections":
    case "widget-areas":
      return !ids.length && inventoryAccess(kind);
    // All four GET routes enforce content:read and taxonomies:read, even
    // when the observed locale, term or entire family has since disappeared.
    case "taxonomies":
      return ids.length <= 1 && inventoryAccess("taxonomies");
    case "taxonomy":
      return (ids.length === 2 || ids.length === 3) && inventoryAccess("taxonomies");
    case "term-list":
      return (ids.length === 1 || ids.length === 2) && inventoryAccess("taxonomies");
    case "term":
      // Legacy fragments included the mutable slug and optional locale.
      return ids.length >= 2 && ids.length <= 4 && inventoryAccess("taxonomies");
    default:
      return false;
  }
}

/** Each account Durable Object request gets its own subrequest budget.
 * Allow for 100 pages per menu collection. */
export async function checkObserverBatches(
  ids: readonly string[],
  check: (
    batch: string[],
  ) => Promise<{ generation: string; scope?: string; allowed: boolean[] } | null>,
) {
  const batchSize = 32;
  // Discard every earlier result on a scope change and retry once under the
  // refreshed grant. An account that reconnects or keeps changing during the
  // check has given no answer: fail the check, since a denial would be recorded
  // as a verdict on the observer's access.
  let generation: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const results: boolean[] = [];
    let scope: string | undefined;
    for (let i = 0; i < ids.length; i += batchSize) {
      const batch = ids.slice(i, i + batchSize);
      const answer = await check(batch);
      if (!answer) break;
      if (answer.allowed.length !== batch.length)
        throw new Error("Incomplete EmDash observer check.");
      generation ??= answer.generation;
      if (!generation || answer.generation !== generation)
        throw new Error("The EmDash account reconnected during the access check. Try again.");
      if (i === 0) scope = answer.scope;
      else if (scope !== answer.scope) break;
      results.push(...answer.allowed);
    }
    if (results.length === ids.length) return results;
  }
  throw new Error("EmDash permissions changed during the access check. Try again.");
}

export async function canRead(api: Source, ids: string[], generation?: string) {
  // A reconnect installs a fresh server ID even if the site is unchanged.
  // Never combine the old user's permissions with the new user's.
  const epoch = generation ?? (await api.epoch());
  const results: boolean[] = [];
  // Discard every result at the end of this account and generation check.
  const inventories = new Map<string, Promise<boolean>>();
  function inventoryAccess(path: InventoryPath) {
    let allowed = inventories.get(path);
    if (!allowed) {
      allowed = canGet(api, path);
      inventories.set(path, allowed);
    }
    return allowed;
  }
  const targets = new Map<string, Awaited<ReturnType<typeof menuAccess>>>();
  for (const id of ids) {
    let decoded;
    try {
      decoded = parseSubresourceId(id);
    } catch {
      results.push(false);
      continue;
    }
    const [root, ...args] = decoded.fragments;
    if (decoded.namespace || root.id !== api.origin || args.some((a) => a.name !== "id")) {
      results.push(false);
      continue;
    }
    try {
      results.push(
        await probe(
          api,
          root.name,
          args.map((a) => a.id),
          targets,
          inventoryAccess,
        ),
      );
    } catch (e) {
      if (e instanceof ProviderError && [403, 404].includes(e.status)) results.push(false);
      else throw e;
    }
  }
  // Results gathered across a reconnect describe neither account.
  if ((await api.epoch()) !== epoch)
    throw new Error("The EmDash account reconnected during the access check. Try again.");
  return results;
}
