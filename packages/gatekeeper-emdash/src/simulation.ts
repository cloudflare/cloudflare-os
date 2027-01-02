import type { Ref } from "./resources";
import { privateNeed, taxonomyGroup, type Need } from "./access";
import type { Change } from "./writes";
import { digest, obj, pick, rows, segment, str, temporary, type Data } from "./wire";
import type { Result } from "./reads";

/** Only creation returns a token computed from the inserted row. Updates can return another editor's intervening draft. */
export const createsEntry = (x: Change) =>
  x.method === "createDraft" || x.method === "createTranslation";
export const revisionFor = (x: Change) => (createsEntry(x) ? "revision:" : "preview:") + x.key;
export function sameResource(r: Ref, x: Change) {
  return (
    r.kind === x.ref.kind &&
    r.id === x.ref.id &&
    r.collection === x.ref.collection &&
    r.locale === x.ref.locale
  );
}

/** Use EmDash's display order even when a custom title is cleared in a pending edit. */
export function entryTitle(fields: Data, slug: unknown, field?: string) {
  return [field && fields[field], fields.title, fields.name, slug].find(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
}

function draft(x: Change, titleField?: string): Data {
  const input = obj(x.args.input ?? {});
  return {
    ...input,
    id: x.key,
    fields: input.fields ?? {},
    title: entryTitle(obj(input.fields ?? {}), input.slug, titleField),
    revision: revisionFor(x),
    status: "draft",
    locale: input.locale ?? null,
    slug: input.slug ?? null,
    authorId: null,
    createdAt: x.createdAt,
    updatedAt: x.createdAt,
    bylines: input.bylines ?? [],
  };
}
function edit(value: Data, x: Change, titleField?: string, listing = false) {
  const changes = obj(x.args.changes ?? {});
  if (x.method === "update") {
    const fields = obj(changes.fields ?? {});
    value.fields = { ...obj(value.fields ?? {}), ...fields };
    // EmDash overlays draft fields in lists, but promotes _slug only on publication.
    if (changes.slug !== undefined && !(listing && x.stagesDraft)) value.slug = changes.slug;
    value.title = entryTitle(obj(value.fields), value.slug, titleField);
    if (changes.seo) value.seo = { ...obj(value.seo ?? {}), ...obj(changes.seo) };
    if (changes.bylines) value.bylines = obj(changes.bylines).replacement;
  } else if (
    x.method === "publish" ||
    x.method === "unpublish" ||
    x.method === "unschedule" ||
    x.method === "schedule"
  ) {
    value.scheduledAt = x.args.at;
    if (x.method === "publish") value.status = "published";
    else if (x.method === "unpublish") value.status = "draft";
    else if (value.status !== "published")
      value.status = x.method === "schedule" ? "scheduled" : "draft";
  } else if (x.method === "trash") throw new Error("The entry is in trash.");
  else return;
  value.updatedAt = x.createdAt;
  value.revision = revisionFor(x);
}

/** Saved labels and hierarchy can still disclose an original target after
 * a pending move or retarget. A fully removed subtree contributes nothing. */
export function menuNeeds(r: Ref, saved: Data, visible: Data = saved): Need[] {
  const needs: Need[] = [["menus", str(saved.locale)]];
  const items = rows(saved.items);
  const byId = new Map(items.map((item) => [item.id, item]));
  const included = new Set(rows(visible.items).map((item) => item.id));
  for (const id of included) {
    const parent = byId.get(id)?.parentId;
    if (parent != null) included.add(parent);
  }
  for (const item of items) {
    if (
      !included.has(item.id) ||
      item.type === "custom" ||
      item.type === "taxonomy" ||
      !item.referenceId
    )
      continue;
    const collection =
      item.referenceCollection ||
      (item.type === "post" || item.type === "page" ? item.type + "s" : undefined);
    needs.push(
      collection ? ["menu-target", str(collection), str(item.referenceId)] : privateNeed(r),
    );
  }
  return needs;
}

function pendingRedirect(change: Change) {
  const rule = obj(change.args.rule);
  return {
    id: change.key,
    hits: 0,
    source: rule.source,
    type: rule.type ?? 301,
    destination: rule.type === 410 || rule.type === 451 ? "" : (rule.destination ?? ""),
    enabled: rule.enabled ?? true,
    groupName: rule.groupName ?? null,
  };
}

/** Pin the routing decision, excluding hit counters and timestamps. */
export function redirectConfig(rule: Data) {
  return {
    source: str(rule.source),
    destination: rule.destination ?? "",
    type: rule.type ?? 301,
    enabled: rule.enabled ?? true,
    groupName: rule.groupName ?? null,
  };
}

/** The domain name can be reused after deletion. Compare its original creation time too. */
export function sameSignupDomain(rule: Data, createdAt: string | undefined, change: Change) {
  const previous = change.previousDomain;
  return (
    !!previous &&
    !!createdAt &&
    previous.createdAt === createdAt &&
    previous.enabled === rule.enabled &&
    previous.defaultRole === rule.defaultRole
  );
}

export function sameRedirect(rule: Data, change: Change) {
  return JSON.stringify(redirectConfig(rule)) === JSON.stringify(change.previousRedirect);
}

function updateRedirect(rule: Data, patch: Data) {
  Object.assign(rule, patch);
  if (rule.type === 410 || rule.type === 451) rule.destination = "";
}

/** Identify changed paths that need local matching. EmDash matches unchanged paths. */
export function editedRedirectPaths(changes: Change[]) {
  const ids = new Set<string>();
  for (const change of changes) {
    if (change.ref.kind !== "Redirects" || change.method !== "update") continue;
    const patch = obj(change.args.patch);
    if (
      patch.source !== undefined ||
      patch.destination !== undefined ||
      patch.type === 410 ||
      patch.type === 451
    )
      ids.add(str(change.args.id));
  }
  return ids;
}

function matchesRedirect(rule: Data, options: Data, saved?: Data, supplemental = false) {
  // EmDash already filtered saved rules by auto. A local creation is always manual.
  if (temporary(rule.id) && options.auto === true) return false;
  if (options.group !== undefined && rule.groupName !== options.group) return false;
  if (options.enabled !== undefined && rule.enabled !== options.enabled) return false;
  // A stale or reverted patch leaves the saved paths intact. Trust the
  // site's search for those rows, even if a local comparison would differ.
  if (saved && rule.source === saved.source && rule.destination === saved.destination)
    return !supplemental;
  // The REST API does not expose the database's LIKE collation. Only
  // literal matches are portable for new and changed paths. Leave matches
  // that depend on case folding to EmDash after the action is saved.
  const search = String(options.search ?? "");
  return (
    !search || [rule.source, rule.destination].some((part) => String(part ?? "").includes(search))
  );
}

export function localRead(r: Ref, method: string, change: Change, titleField?: string): Result {
  const needs: Need[] =
    r.kind === "Entry" ? [["editorial", String(r.collection)]] : [privateNeed(r)];
  const a = change.args;
  if (r.kind === "Redirects" && method === "get")
    return { needs: [], value: pendingRedirect(change) };
  // No provider data is present in the local transfer receipt.
  if (method === "status")
    return { needs: [], value: { state: "pending", id: change.key, stage: null, progress: null } };
  if (
    r.kind === "Discussion" &&
    method === "list" &&
    change.ref.kind === "Collection" &&
    change.ref.id === r.collection &&
    (createsEntry(change) || change.method === "duplicate")
  )
    return { needs: [["editorial", str(r.collection)]], value: [] };
  if (r.kind === "Entry") {
    if (change.method === "duplicate")
      throw new Error(
        "Wait for EmDash to create the duplicate from the stored row and generate its title and slug.",
      );
    // EmDash copies stored columns and credits, which can differ from both
    // the supplied fields and the draft returned by the source entry API.
    if (change.method === "createTranslation")
      throw new Error(
        "Wait for EmDash to save the translation before reading its inherited fields and selections.",
      );
    if (method === "read") return { needs, value: draft(change, titleField), titleField };
    if (method === "compare")
      return {
        needs,
        value: {
          hasChanges: true,
          published: null,
          draft: draft(change).fields,
          revision: revisionFor(change),
        },
      };
    if (method === "references")
      return {
        needs,
        value: Object.fromEntries(
          Object.entries(obj(obj(a.input ?? {}).references ?? {})).map(([name, ids]) => [
            name,
            { ids, complete: true },
          ]),
        ),
      };
  }
  if (r.kind === "CollectionModel") {
    if (change.ref.kind === "Schema" && change.method === "registerOrphan")
      throw new Error("Wait for EmDash to register the table, then reopen the saved collection.");
    if (change.ref.kind !== "Schema" || change.method !== "createCollection")
      throw new Error("Choose a pending collection.");
    // The creation preview is read-only until the caller reopens the saved model.
    if (method === "listFields" || method === "getField")
      return { needs: [["catalog"]], value: [] };
    if (method === "read") {
      const settings = obj(a.options);
      const supports = Array.isArray(settings.supports)
        ? settings.supports
        : ["drafts", "revisions"];
      return {
        needs: [["catalog"]],
        value: {
          ...settings,
          slug: str(a.slug),
          fields: [],
          supports,
          supportsRevisions: supports.includes("revisions"),
          hasSeo: settings.hasSeo ?? supports.includes("seo"),
          routable: settings.routable !== false,
          hidden: settings.hidden === true,
          editLocking: settings.editLocking !== false,
          commentsEnabled: false,
          commentsModeration: "first_time",
          commentsClosedAfterDays: 90,
          commentsAutoApproveUsers: true,
        },
      };
    }
  }
  if (
    r.kind === "MediaFolder" &&
    (change.ref.kind !== "MediaLibrary" || change.method !== "createFolder")
  )
    throw new Error("Choose a pending media folder.");
  if (r.kind === "MediaFolder" && method === "list") return { needs: [["folders"]], value: [] };
  if (method === "read") {
    if (r.kind === "Asset") {
      // A provisional file contains only caller-supplied metadata. There is
      // no provider asset to probe until the upload has been applied.
      const file = provisionalAsset(change);
      if (r.folder !== undefined && r.folder !== file.folderId)
        throw new Error("That asset is outside the selected folder.");
      const parent: Need = r.folder
        ? temporary(r.folder)
          ? ["folders"]
          : ["folder", r.folder]
        : ["library"];
      return { needs: [parent], value: file };
    }
    if (r.kind === "MediaFolder")
      return { needs: [["folders"]], value: { id: change.key, name: a.name } };
    if (a.input) {
      const input = obj(a.input);
      const created = { ...input, id: change.key };
      if (r.kind === "Menu") {
        if (input.translationOf)
          throw new Error("Wait for EmDash to copy the translated menu items before reading it.");
        return { needs: [["menus", String(input.locale)]], value: { ...created, items: [] } };
      }
      if (r.kind === "Section")
        return { needs: [["sections"]], value: { source: "user", ...created } };
      if (r.kind === "WidgetArea")
        return { needs: [["widget-areas"]], value: { ...created, widgets: [] } };
      return { needs, value: created };
    }
  }
  throw new Error("This EmDash operation has not finished yet.");
}

function provisionalAsset(change: Change) {
  if (
    change.method !== "upload" ||
    (change.ref.kind !== "MediaLibrary" && change.ref.kind !== "MediaFolder")
  )
    throw new Error("Choose a pending media upload.");
  const f = obj(change.args.file),
    o = obj(change.args.options ?? {});
  return {
    ...f,
    id: change.key,
    url: null,
    alt: o.alt ?? null,
    caption: o.caption ?? null,
    folderId: change.ref.kind === "MediaFolder" ? str(change.ref.id) : (o.folderId ?? null),
  };
}

/** Only the final destination matters when several moves are awaiting review. */
export function mediaMoves(changes: Change[]) {
  const moves = new Map<string, string | null>();
  for (const x of changes) {
    if (x.ref.kind === "MediaLibrary" && x.method === "move")
      moves.set(str(x.args.id), x.args.folderId === null ? null : str(x.args.folderId));
    if (x.ref.kind === "MediaFolder" && x.method === "delete")
      for (const [id, folder] of moves) if (folder === x.ref.id) moves.set(id, null);
    if (x.ref.kind === "Asset" && x.method === "delete") moves.delete(str(x.ref.id));
  }
  return moves;
}

export function matchesMedia(item: Data, options: Data) {
  const types = String(options.mimeType ?? "")
    .split(",")
    .map((type) => type.trim())
    .filter(Boolean);
  const type = String(item.mimeType ?? item.contentType ?? "")
    .split(";", 1)[0]
    .trim()
    .toLowerCase();
  if (
    types.length &&
    !types.some((value) => {
      const mime = value.split(";", 1)[0].trim().toLowerCase();
      return mime.endsWith("/") ? type.startsWith(mime) : type === mime;
    })
  )
    return false;
  let term = String(options.query ?? "")
    .trim()
    .toLowerCase();
  if (term.includes("/")) term = term.split(/[?#]/)[0].split("/").at(-1)!.trim();
  return (
    !term ||
    [item.filename, item.id, item.storageKey].some(
      (value) => typeof value === "string" && value.toLowerCase().includes(term),
    )
  );
}

function simulateMedia(items: Data[], r: Ref, args: Data, changes: Change[], first: boolean) {
  const options = obj(args.options ?? {});
  const folder = r.kind === "MediaFolder" ? r.id : undefined;
  for (const x of changes) {
    if (
      first &&
      x.method === "upload" &&
      (x.ref.kind === "MediaFolder" || x.ref.kind === "MediaLibrary")
    ) {
      const data = provisionalAsset(x);
      if (matchesMedia(data, options)) items.unshift(data);
    }
    const i = items.findIndex((item) => item.id === (x.method === "move" ? x.args.id : x.ref.id));
    if (i < 0) continue;
    // Keep replacement metadata and downloads on the saved file until it
    // changes. The row alone cannot tell us if a file replacement is stale.
    if (x.ref.kind === "Asset" && x.method === "delete") items.splice(i, 1);
    if (x.ref.kind === "Asset" && x.method === "update")
      Object.assign(items[i], obj(x.args.changes));
    if (x.ref.kind === "MediaLibrary" && x.method === "move") items[i].folderId = x.args.folderId;
  }
  // Filter once after the last move so an asset can leave and return.
  if (folder || options.unfiledOnly)
    for (let i = items.length - 1; i >= 0; i--) {
      if (folder ? items[i].folderId !== folder : items[i].folderId != null) items.splice(i, 1);
    }
}

/** A translation created before its source is deleted remains a valid sibling.
 * Later translations of the deleted source and their descendants cannot save. */
export function unavailableBylines(changes: Change[]) {
  const unavailable = new Set<string>();
  for (const change of changes) {
    if (change.ref.kind !== "Bylines") continue;
    if (change.method === "delete" && typeof change.args.id === "string" && change.args.id.trim())
      unavailable.add(change.args.id);
    if (change.method === "create") {
      const source = obj(change.args.input).translationOf;
      if (
        source !== undefined &&
        (typeof source !== "string" || !source.trim() || unavailable.has(source))
      )
        unavailable.add(change.key);
    }
  }
  return unavailable;
}

export function bylineUrlMatches(change: Change, saved: Data) {
  return (
    obj(change.args.patch).slug === undefined ||
    (!!change.previousBylineSlug && saved.slug === change.previousBylineSlug)
  );
}

export function termUrlMatches(change: Change, saved?: Data) {
  const previous = change.previousTerm;
  return !!previous && saved?.slug === previous.slug && saved.locale === previous.locale;
}

function editSection(section: Data, patch: Data) {
  // Only the server can turn a media ID into a storage URL. Do not show
  // the previous image after a replacement or removal.
  if (patch.previewMediaId !== undefined) delete section.previewUrl;
  Object.assign(section, patch);
}

export function canDeleteSection(section: Data) {
  return section.source === "user" || section.source === "import";
}

/** Compare the saved row before projecting away widget-area IDs and before
 * authorizing visible translations. A reused name alone is never enough. */
export function matchesLayoutDeletion(change: Change, kind: Ref["kind"], row: Data) {
  if (
    change.method !== "delete" ||
    change.ref.kind !== kind ||
    !change.targetId ||
    change.targetId !== row.id
  )
    return false;
  if (kind === "Section") return row.slug === change.ref.id && canDeleteSection(row);
  return row.name === change.ref.id && (kind !== "Menu" || row.locale === change.ref.locale);
}

export function changesAllMenuItems(method: string) {
  return method === "replaceItems" || method === "delete";
}

/** EmDash renders saved custom headings without a URL as fragment links. */
export function menuUrl(item: Data) {
  const url = item.customUrl ?? item.url;
  return item.type === "custom" && !url ? "#" : url;
}

function menuLinkFields(item: Data) {
  return [
    item.sortOrder,
    item.type,
    item.referenceCollection,
    menuUrl(item),
    item.label,
    item.titleAttr,
    item.target,
    item.cssClasses,
  ];
}

/** Compute one digest per link, from leaves to roots. A sibling's edits
 * must not invalidate an unrelated branch of the menu. */
export async function versionMenuItems(origin: string, menu: Data) {
  const items = rows(menu.items);
  const byId = new Map(items.map((item) => [str(item.id), item]));
  if (byId.size !== items.length) throw new Error("EmDash returned duplicate menu item IDs.");
  const children = new Map<unknown, Data[]>();
  for (const item of items) {
    const group = children.get(item.parentId) ?? [];
    group.push(item);
    children.set(item.parentId, group);
  }
  const order = items.filter((item) => item.parentId == null || !byId.has(str(item.parentId)));
  for (const item of order) {
    for (const child of children.get(item.id) ?? []) order.push(child);
  }
  // A legacy cycle has no root. Leave those links and their dependants
  // readable without issuing a deletion version for that component.
  for (const item of order.toReversed()) {
    const nested = children.get(item.id) ?? [];
    item.subtreeVersion = await digest([
      origin,
      menu.id,
      item.id,
      item.parentId,
      item.referenceId,
      ...menuLinkFields(item),
      nested.map((child) => child.subtreeVersion),
    ]);
  }
}

/** Pin only the affected links, including changes already visible on this branch.
 * Keep references separate so newly assigned IDs can resolve before dispatch. */
export async function menuSubtree(items: Data[], root: unknown) {
  const selected = new Set([root]);
  const children = new Map<unknown, unknown[]>();
  for (const item of items) {
    const group = children.get(item.parentId) ?? [];
    group.push(item.id);
    children.set(item.parentId, group);
  }
  for (const id of selected) for (const child of children.get(id) ?? []) selected.add(child);
  const members = items.filter((item) => selected.has(item.id));
  if (!members.some((item) => item.id === root)) return [];
  return Promise.all(
    members.map(async (item) => ({
      id: str(item.id),
      parentId: item.parentId == null ? null : str(item.parentId),
      referenceId: item.referenceId == null ? null : str(item.referenceId),
      fingerprint: await digest(menuLinkFields(item)),
    })),
  );
}

export async function matchesMenuSubtree(items: Data[], change: Change) {
  const expected = change.menuDeletion;
  if (!expected?.length) return false;
  const actual = await menuSubtree(items, change.args.id);
  if (actual.length !== expected.length) return false;
  const saved = new Map(actual.map((item) => [item.id, item]));
  return expected.every((link) => {
    const item = saved.get(link.id);
    return (
      item &&
      item.parentId === link.parentId &&
      item.referenceId === link.referenceId &&
      item.fingerprint === link.fingerprint
    );
  });
}

// EmDash stores sort_order in a PostgreSQL integer, even on sites where
// the application can represent larger positions.
const maxMenuPosition = 2_147_483_647;

export function validMenuPositions(order: Data[]) {
  return order.every(
    ({ sortOrder }) =>
      typeof sortOrder === "number" &&
      Number.isInteger(sortOrder) &&
      sortOrder >= 0 &&
      sortOrder <= maxMenuPosition,
  );
}

/** EmDash appends after the greatest position under this parent. */
export function nextMenuPosition(items: Data[], parentId: unknown) {
  let next = 0;
  for (const item of items)
    if ((item.parentId ?? null) === (parentId ?? null))
      next = Math.max(next, Number(item.sortOrder ?? 0) + 1);
  return next <= maxMenuPosition ? next : undefined;
}

/** Partial menu reorders are one batch, including any parent moves. */
export function validMenuOrder(items: Data[], order: Data[]) {
  if (!validMenuPositions(order)) return false;
  const original = new Map(items.map((item) => [item.id, item.parentId ?? null]));
  const parents = new Map(original);
  for (const { id, parentId } of order) {
    if (!parents.has(id) || (parentId != null && !parents.has(parentId))) return false;
    parents.set(id, parentId ?? null);
  }
  // A rotation can have a temporary cycle. Only walk the final graph, and
  // leave unrelated legacy links alone, just as EmDash does.
  const verified = new Set<unknown>();
  for (const { id } of order) {
    if (parents.get(id) === original.get(id)) continue;
    const chain = new Set<unknown>();
    let current = id;
    while (current != null && !verified.has(current)) {
      if (chain.has(current)) return false;
      chain.add(current);
      current = parents.get(current);
    }
    for (const ancestor of chain) verified.add(ancestor);
  }
  return true;
}

/** EmDash accepts partial orders, but leaves the omitted positions occupied. */
export function orderedWidgets(widgets: Data[], ids: unknown): Data[] | undefined {
  if (!Array.isArray(ids) || ids.length !== widgets.length) return;
  const remaining = new Map(widgets.map((widget) => [str(widget.id), widget]));
  const ordered: Data[] = [];
  for (const id of ids) {
    const widget = remaining.get(id);
    if (!widget) return;
    remaining.delete(id);
    ordered.push(widget);
  }
  return ordered;
}

/** EmDash uses this locale grammar for both term creation and list filters. */
export function validTermLocale(value: unknown): value is string {
  return typeof value === "string" && /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i.test(value);
}

export function termInputIssue(input: Data) {
  if (input.slug !== undefined) {
    try {
      segment(input.slug);
    } catch {
      return "Provide a nonempty term slug that fits in a single URL path component, or omit it.";
    }
  }
  if (input.locale !== undefined && !validTermLocale(input.locale))
    return "Choose a valid locale code such as en or fr-CA.";
  if (input.label === "" || input.translationOf === "")
    return "Provide a nonempty term label and omit unused slug and translation fields.";
}

export function setsTermParent(method: string, args: Data) {
  return (
    (method === "createTerm" && !!obj(args.input).parentId) ||
    (method === "updateTerm" && !!obj(args.patch).parentId)
  );
}

const termUrlKey = (slug: unknown, locale: unknown) => JSON.stringify([locale, slug]);

/** Parent links use translation groups. Resolve both sides before filtering
 * by locale, parent or search, then project away these internal group IDs. */
export function previewTermUpdates(
  terms: Map<string, Data>,
  changes: Change[],
  resolve: (locale: unknown) => string | undefined,
  emptyLocales: ReadonlySet<string>,
) {
  const moves = new Map<string, string | null>();
  const local = new Map<string, Data>();
  const groups = new Map([...terms].map(([id, term]) => [id, taxonomyGroup(term)]));
  const created: Data[] = [];
  const anchors = new Map<string, string>();
  const occupied = new Map<string, string>();
  const variants = new Map<string, string>();
  const unconfirmed = new Map<string, string>();
  for (const [id, row] of terms) {
    const locale = row.locale && (resolve(row.locale) ?? row.locale);
    if (!locale) continue;
    if (row.slug) occupied.set(termUrlKey(row.slug, locale), id);
    variants.set(termUrlKey(taxonomyGroup(row), locale), id);
  }
  function claimUrl(id: string, slug: unknown, locale: unknown) {
    const key = termUrlKey(slug, locale);
    const owner = occupied.get(key);
    if (owner && owner !== id && !deleted.has(owner)) return false;
    occupied.set(key, id);
    return true;
  }
  // A translated row occupies its original group's slot, even when that
  // locale had no row in the saved list. New and moved groups follow it.
  const positions = new Map<string, number>();
  for (const group of groups.values()) {
    if (!positions.has(group)) positions.set(group, positions.size - terms.size);
  }
  const parents = new Map<string, string | null>();
  for (const term of terms.values())
    parents.set(taxonomyGroup(term), term.parentId ? str(term.parentId) : null);
  const deleted = new Set<string>();
  const parentOf = (group: string) => (moves.has(group) ? moves.get(group) : parents.get(group));
  function deletionIssue(id: string) {
    const group = groups.get(id);
    if (!group || deleted.has(id)) return "missing";
    // Parent links refer to a translation group. One remaining child in
    // any locale, including a new row without a slug, blocks deletion.
    for (const [member, childGroup] of groups)
      if (!deleted.has(member) && parentOf(childGroup) === group) return "children";
  }
  const affectedSlugs = new Set<string>();
  for (const [index, change] of changes.entries()) {
    if (change.method === "deleteTerm") {
      const id = str(change.args.id);
      if (!deletionIssue(id)) {
        deleted.add(id);
        const slug = terms.get(id)?.slug;
        if (slug) affectedSlugs.add(str(slug));
      }
      continue;
    }
    if (change.method === "reorderTerms") {
      // Unlisted locales keep their positions. Permute only the named slots.
      const ids = change.args.termIds;
      if (!Array.isArray(ids)) continue;
      // A deleted locale's row ID no longer resolves. Its group ID still
      // resolves if another saved or pending locale belongs to that group.
      const members = new Map<string, string>();
      for (const [id, group] of groups) {
        if (deleted.has(id)) continue;
        members.set(id, group);
        members.set(group, group);
      }
      const listed = ids.map((id) => members.get(str(id)) ?? "");
      const parentId = change.args.parentId;
      const parent = parentId ? (members.get(str(parentId)) ?? str(parentId)) : null;
      // EmDash rejects the whole reorder when even one member moved.
      if (
        listed.some((group) => !positions.has(group) || parentOf(group) !== parent) ||
        new Set(listed).size !== listed.length
      )
        continue;
      const slots = listed.map((group) => positions.get(group)!).toSorted((a, b) => a - b);
      listed.forEach((group, i) => positions.set(group, slots[i]));
      continue;
    }
    const creating = change.method === "createTerm";
    const id = creating ? change.key : str(change.args.id);
    const patch = obj(creating ? change.args.input : change.args.patch);
    if (deleted.has(id)) continue;
    const source = creating && patch.translationOf ? str(patch.translationOf) : undefined;
    if (source && deleted.has(source)) continue;
    const group = creating && !source ? id : groups.get(source ?? id);
    // Older queued changes can still contain the empty-string sentinel.
    // Only an explicit null detaches a saved term.
    const parentId = patch.parentId === "" ? undefined : patch.parentId;
    const parent = parentId === undefined || parentId === null ? null : str(parentId);
    if (parent && (!groups.has(parent) || deleted.has(parent))) continue;
    const parentGroup = parent ? groups.get(parent)! : null;
    if (parentGroup && group) {
      // A move under another translation of this term or any descendant
      // would fail and cannot free the previous parent for deletion.
      const visited = new Set([group]);
      let ancestor: string | null | undefined = parentGroup;
      while (ancestor && !visited.has(ancestor)) {
        visited.add(ancestor);
        ancestor = parentOf(ancestor);
      }
      if (ancestor) continue;
    }
    if (creating) {
      if (!group) continue;
      const locale = resolve(patch.locale);
      // A duplicate translation fails before the provider moves the group.
      // Without access to the default locale, defer an implicit translation.
      if ((source || patch.locale) && !locale) continue;
      if (locale) {
        // With no configured locale list, two empty filters can be aliases
        // of the same locale. A second such translation cannot safely move
        // an existing group until the first has a saved row.
        const earlier = unconfirmed.get(group);
        const empty = emptyLocales.has(locale);
        if (empty && earlier && !deleted.has(earlier)) continue;
        const key = termUrlKey(group, locale);
        const existing = variants.get(key);
        if (existing && !deleted.has(existing)) continue;
        if (patch.slug && !claimUrl(id, patch.slug, locale)) continue;
        variants.set(key, id);
        if (empty && (source || patch.parentId)) unconfirmed.set(group, id);
      }
      groups.set(id, group);
      const anchor = source && (anchors.get(source) ?? (terms.has(source) ? source : undefined));
      if (anchor) anchors.set(id, anchor);
      if (!source) {
        positions.set(group, index + 1);
        parents.set(group, null);
      }
      // A new translation inherits its group's parent unless explicitly moved.
      if (source && !moves.has(group)) moves.set(group, parents.get(group) ?? null);
      if (patch.slug && locale)
        created.push({ id, locale, ...pick(patch, "label slug description") });
      if (!patch.parentId) continue;
    } else {
      if (patch.slug !== undefined) {
        const saved = terms.get(id);
        if (!saved || !termUrlMatches(change, { ...saved, ...local.get(id) })) continue;
        if (patch.slug !== saved.slug) {
          const locale = resolve(saved.locale);
          if (!claimUrl(id, patch.slug, locale)) continue;
          affectedSlugs.add(str(saved.slug));
          affectedSlugs.add(str(patch.slug));
          occupied.delete(termUrlKey(saved.slug, locale));
        }
      }
      local.set(id, { ...local.get(id), ...pick(patch, "label slug description") });
    }
    if (!group || parentId === undefined) continue;
    const previous = parentOf(group);
    // EmDash appends the entire translation group on an actual move. An
    // explicit assignment to the current parent leaves that position intact.
    if (parentGroup !== previous) positions.set(group, index + 1);
    moves.set(group, parentGroup);
  }
  return {
    deletionIssue,
    groups,
    created,
    anchors,
    affectedSlugs,
    deleted,
    position(term: Data) {
      return positions.get(groups.get(str(term.id)) ?? taxonomyGroup(term)) ?? 0;
    },
    edit(term: Data): Data {
      const id = str(term.id);
      const parentId = moves.get(groups.get(id) ?? taxonomyGroup(term));
      return { ...term, ...local.get(id), ...(parentId !== undefined && { parentId }) };
    },
  };
}

/** The locale selects a definition. It is never itself a mutable field. */
export function editTaxonomy(row: Data, patch: Data) {
  Object.assign(row, pick(patch, "hierarchical collections"));
  if (row.locale === patch.locale) Object.assign(row, pick(patch, "label labelSingular"));
}

function previewComment(change: Change) {
  // EmDash returns the whole thread and can include simultaneous replies.
  // A preview ID must never identify a saved comment by position.
  return {
    id: "preview:" + change.key,
    body: str(change.args.body).trim(),
    createdAt: change.createdAt,
    editedAt: null,
    deletedAt: null,
    author: null,
  };
}

function simulateDiscussion(items: Data[], r: Ref, args: Data, changes: Change[], first: boolean) {
  for (const change of changes) {
    const { ref, args: a, method } = change;
    if (ref.collection !== r.collection) continue;
    if (ref.kind === "Discussion" && ref.id === r.id) {
      if (method === "start" && first) {
        const options = obj(a.options ?? {});
        items.push({
          id: change.key,
          status: "open",
          anchor: options.anchor ?? { type: "entry" },
          anchorState: "attached",
          mentions: [],
          comments: [previewComment(change)],
        });
      }
      if (method === "updateAnchors") {
        for (const row of rows(a.changes)) {
          const thread = items.find((item) => item.id === row.threadId);
          if (thread) Object.assign(thread, { anchor: row.anchor, anchorState: row.state });
        }
      }
    }
    if (ref.kind !== "Thread" || ref.entry !== r.id) continue;
    const index = items.findIndex((item) => item.id === ref.id);
    if (index < 0) continue;
    const thread = items[index];
    if (method === "delete") items.splice(index, 1);
    if (method === "setStatus") thread.status = a.status;
    const comments = rows(thread.comments);
    if (method === "reply") {
      thread.status = "open";
      thread.comments = [...comments, previewComment(change)];
    }
    const comment = comments.find((row) => row.id === a.id);
    if (!comment) continue;
    if (method === "editComment")
      Object.assign(comment, { body: str(a.body).trim(), editedAt: change.createdAt });
    if (method === "deleteComment") {
      Object.assign(comment, { body: "", deletedAt: change.createdAt });
      if (comments.every((row) => row.deletedAt)) items.splice(index, 1);
    }
  }
  const status = args.status ?? "open";
  if (status !== "all")
    for (let i = items.length - 1; i >= 0; i--) if (items[i].status !== status) items.splice(i, 1);
}

/** EmDash permits type changes only between its three text aliases.
 * Existing localized content cannot be combined by a schema update. */
export function fieldMigrationNeeded(field: Data, patch: Data) {
  const text = ["string", "text", "slug"];
  return (
    (patch.type !== undefined &&
      patch.type !== field.type &&
      !(text.includes(str(field.type)) && text.includes(str(patch.type)))) ||
    (patch.required !== undefined && patch.required !== !!field.required) ||
    (patch.unique !== undefined && patch.unique !== !!field.unique) ||
    (patch.translatable === false && !!field.translatable)
  );
}

export function bindsReference(field: Data, patch: Data) {
  return (
    field.type === "reference" &&
    !obj(field.validation ?? {}).relation &&
    !!obj(patch.validation ?? {}).targetCollection
  );
}

/** EmDash preserves wired identities and disables both indexes when
 * converting a legacy reference column to a relation. A new relation's
 * generated slug is unknown until the provider saves it. */
export function fieldUpdate(field: Data, patch: Data) {
  if (field.type !== "reference" || patch.validation === undefined) return patch;
  const saved = obj(field.validation ?? {});
  const validation = obj(patch.validation ?? {});
  // Without a target EmDash would store a caller-supplied relation as-is,
  // abandoning the old column without backfilling its selections.
  for (const key of ["relation", "relationSide"])
    if (Object.hasOwn(validation, key) && (!saved.relation || validation[key] !== saved[key]))
      return undefined;
  if (saved.relation) {
    if (
      validation.targetCollection !== undefined &&
      validation.targetCollection !== saved.targetCollection
    )
      return undefined;
    return {
      ...patch,
      validation: {
        ...validation,
        relation: saved.relation,
        relationSide: saved.relationSide,
        targetCollection: saved.targetCollection,
      },
    };
  }
  if (!bindsReference(field, patch)) return patch;
  return {
    ...patch,
    indexed: false,
    searchable: false,
    validation: { ...validation, relationSide: "parent" },
  };
}

function compareKeys(a: string, b: string) {
  return a === b ? 0 : a < b ? -1 : 1;
}

/** Only overlay values supplied by the caller. Search rankings, computed defaults,
 * translation fallbacks and other provider-only values wait for the real response. */
function simulateList(
  items: Data[],
  r: Ref,
  method: string,
  args: Data,
  changes: Change[],
  first: boolean,
  domainCreatedAt?: Map<string, string>,
) {
  if (r.kind === "Users" && method === "listDomains") {
    // EmDash returns the complete policy. Its create route trims the domain,
    // and every lookup compares lowercase names. Duplicate adds do not replace a rule.
    const rules = new Map(items.map((item) => [str(item.domain).toLowerCase(), item]));
    const conflicted = new Set<string>();
    for (const change of changes) {
      if (
        !sameResource(r, change) ||
        !["addDomain", "updateDomain", "deleteDomain"].includes(change.method)
      )
        continue;
      const domain = str(change.args.domain).toLowerCase();
      if (change.method === "addDomain") {
        const key = domain.trim();
        if (rules.has(key)) conflicted.add(key);
        else rules.set(key, { domain: key, defaultRole: change.args.defaultRole, enabled: true });
        continue;
      }
      const rule = rules.get(domain);
      if (
        conflicted.has(domain) ||
        !rule ||
        !sameSignupDomain(rule, domainCreatedAt?.get(domain), change)
      )
        continue;
      if (change.method === "deleteDomain") {
        rules.delete(domain);
        domainCreatedAt?.delete(domain);
      } else {
        const patch = obj(change.args.patch);
        if (patch.enabled !== undefined) rule.enabled = patch.enabled;
        if (patch.defaultRole !== undefined) rule.defaultRole = patch.defaultRole;
      }
    }
    items.length = 0;
    for (const rule of rules.values()) items.push(rule);
    return;
  }
  if (r.kind === "Users" && method === "list") {
    // EmDash applies both filters before pagination. Keep the saved rows
    // and cursor together until a pending role or profile edit is applied.
    const options = obj(args.options ?? {});
    if (options.role || options.search) return;
  }
  if (["MediaLibrary", "MediaFolder"].includes(r.kind) && method === "list") {
    simulateMedia(items, r, args, changes, first);
    return;
  }
  if (r.kind === "Discussion" && method === "list")
    return simulateDiscussion(items, r, args, changes, first);
  if (r.kind === "Layout" && (method === "listMenus" || method === "menuTranslations")) {
    const byId = new Map(items.map((row) => [row.id, row]));
    for (const change of changes) {
      if (change.ref.kind !== "Menu" || change.method !== "rename" || !change.targetId) continue;
      const row = byId.get(change.targetId);
      if (row) row.label = change.args.label;
    }
    return;
  }
  if (r.kind === "Layout" && method === "listSections") {
    // EmDash searches saved titles, descriptions and keywords before
    // pagination. Preserve those matches and their cursor as a unit.
    if (obj(args.options ?? {}).search) return;
    // Keep the address that getSection can still open until a rename saves.
    for (const section of items) {
      const slug = section.slug;
      for (const change of changes)
        if (
          change.ref.kind === "Section" &&
          change.ref.id === slug &&
          change.method === "update" &&
          change.targetId &&
          change.targetId === section.id
        )
          editSection(section, obj(change.args.patch));
      section.slug = slug;
    }
    return;
  }
  const op = r.kind + "." + method;
  for (const x of changes) {
    const a = x.args;
    const owned = sameResource(r, x);
    if (owned) {
      if (first && op === "Schema.listBlockTypes" && x.method === "createBlockType")
        items.push({ slug: a.slug, label: obj(a.definition).label });
      if (op === "Redirects.list" && x.method === "create") items.unshift(pendingRedirect(x));
    }
    if (op === "Schema.listBlockTypes" && x.ref.kind === "BlockType" && x.method === "update") {
      const row = items.find((y) => y.slug === x.ref.id);
      const label = obj(a.patch).label;
      if (row && label) row.label = label;
    }
    if (owned && ["Redirects.list", "Users.list"].includes(op)) {
      const i = items.findIndex((y) => y.id === a.id);
      if (i < 0) continue;
      if (op === "Redirects.list" && !sameRedirect(items[i], x)) continue;
      if (x.method === "delete") items.splice(i, 1);
      else if (op === "Redirects.list" && x.method === "update")
        updateRedirect(items[i], obj(a.patch));
      else if (x.method === "update") Object.assign(items[i], obj(a.patch));
      else if (x.method === "setEnabled") items[i].disabled = !a.enabled;
      else if (x.method === "setStatus") items[i].status = a.status;
    }
  }
}

/** EmDash replaces the entire editor configuration. A Workshop edit only
 * changes the supplied properties, including an explicit false or empty list. */
export function collectionUpdate(saved: Data, settings: Data) {
  if (settings.admin === undefined) return settings;
  const admin = pick(obj(saved.admin ?? {}), "quickCreate listColumns");
  const patch = obj(settings.admin);
  for (const key of ["quickCreate", "listColumns"])
    if (patch[key] !== undefined) admin[key] = patch[key];
  return { ...settings, admin };
}

/** EmDash permits more than four columns on legacy reads, but never on writes. */
export function validColumns(columns: unknown) {
  return (
    Array.isArray(columns) &&
    columns.length <= 4 &&
    columns.every((slug) => typeof slug === "string" && /^[a-z][a-z0-9_]{0,62}$/.test(slug))
  );
}

/** Preserve the distinction between default columns and an explicit empty selection. */
export function collectionColumns(settings: Data): string[] | undefined {
  const columns = obj(settings.admin ?? {}).listColumns;
  if (columns === undefined) return;
  if (!Array.isArray(columns) || !columns.every((value) => typeof value === "string"))
    throw new Error("Expected collection list column slugs.");
  return columns;
}

export const systemDate = (value: unknown) =>
  value === "publishedAt" || value === "createdAt" || value === "updatedAt";

/** EmDash validates both assignments before saving any part of a collection update. */
export function assignmentIssue(settings: Data, fields: Data[]) {
  const accepts = (slug: unknown, types: string[]) =>
    typeof slug === "string" &&
    /^[a-z][a-z0-9_]{0,62}$/.test(slug) &&
    fields.some(
      (field) =>
        field.slug === slug && typeof field.type === "string" && types.includes(field.type),
    );
  if (settings.titleField != null && !accepts(settings.titleField, ["string", "text", "slug"]))
    return "Choose an existing string, text or slug field for titleField, or pass null to clear it.";
  const date = settings.dateField;
  if (date != null && !systemDate(date) && !accepts(date, ["datetime"]))
    return "Choose an existing datetime field or publishedAt, createdAt or updatedAt for dateField, or pass null to clear it.";
}

/** For these edits targetId identifies the collection. Field edits use the field ID. */
export function targetsCollectionModel(ref: Ref, method: string) {
  return (
    ref.kind === "CollectionModel" &&
    (method === "update" || method === "addField" || method === "reorderFields")
  );
}

export function assignsCollectionField(change: Change) {
  if (change.ref.kind !== "CollectionModel" || change.method !== "update") return false;
  const settings = obj(change.args.settings);
  return settings.titleField != null || settings.dateField != null;
}

/** Follow the branch in order. If a prior change was rejected or the
 * collection changed, later replacements must still match their own base. */
export function previewCollectionSettings(saved: Data, changes: Change[], stale?: Set<string>) {
  let columns = collectionColumns(saved) ?? null;
  // The detail route supplies the complete field inventory. Apply changes
  // in queue order so a stale assignment cannot preview unrelated settings.
  const needsFields =
    Array.isArray(saved.fields) &&
    changes.some((change) => change.ref.id === saved.slug && assignsCollectionField(change));
  const fields = needsFields ? structuredClone(rows(saved.fields)) : undefined;
  for (const change of changes) {
    if (
      fields &&
      !stale?.has(change.key) &&
      (change.method === "deleteCollection" ||
        (change.ref.kind === "CollectionModel" && change.method !== "update"))
    )
      previewFields(fields, { kind: "CollectionModel", id: str(saved.slug) }, [change], true);
    if (
      change.ref.kind !== "CollectionModel" ||
      change.method !== "update" ||
      change.ref.id !== saved.slug ||
      stale?.has(change.key)
    )
      continue;
    const settings = obj(change.args.settings);
    if (fields && assignmentIssue(settings, fields)) {
      stale?.add(change.key);
      continue;
    }
    if (settings.admin === undefined) continue;
    const next = collectionColumns(settings);
    if (!next) {
      // An omitted list must be copied back on the PUT. A legacy selection
      // can make that impossible after an earlier change was rejected.
      if (columns !== null && !validColumns(columns)) stale?.add(change.key);
      continue;
    }
    if (
      change.targetId !== saved.id ||
      JSON.stringify(change.previousColumns) !== JSON.stringify(columns)
    ) {
      stale?.add(change.key);
      continue;
    }
    columns = next;
  }
  return columns;
}

/** EmDash accepts an empty order but refuses any empty slug before writing. */
export function validSlugOrder(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((slug) => typeof slug === "string" && slug.length > 0);
}

/** Fold the catalog in queue order. An invalid reorder changes no positions,
 * including on the individual model reads that use the same validation. */
export function previewCatalog(saved: Data[], changes: Change[], stale: Set<string>) {
  const items = new Map(
    saved.map((item) => [item.slug, pick(item, "id slug label sortOrder admin")]),
  );
  let sort = false;
  for (const change of changes) {
    if (stale.has(change.key)) continue;
    const { slug, slugs } = change.args;
    if (change.ref.kind === "CollectionModel" && change.method === "update") {
      const item = items.get(change.ref.id);
      const settings = obj(change.args.settings);
      if (item) {
        if (settings.admin !== undefined) {
          const columns = previewCollectionSettings(item, [change], stale);
          if (stale.has(change.key)) continue;
          if (columns !== null) item.admin = { listColumns: columns };
        }
        Object.assign(item, pick(settings, "label sortOrder"));
        if (settings.sortOrder !== undefined) sort = true;
      }
    }
    if (change.ref.kind !== "Schema") continue;
    if (change.method === "deleteCollection") items.delete(slug);
    if (change.method === "createCollection" && !items.has(slug)) {
      const row = { slug, ...pick(obj(change.args.options), "label sortOrder admin") };
      items.set(slug, row);
      sort = true;
    }
    if (change.method === "reorderCollections") {
      if (
        !validSlugOrder(slugs) ||
        new Set(slugs).size !== slugs.length ||
        slugs.some((name) => !items.has(name))
      ) {
        stale.add(change.key);
        continue;
      }
      const positions = new Map(slugs.map((name, i) => [name, i]));
      for (const item of items.values()) item.sortOrder = positions.get(str(item.slug));
      sort = true;
    }
  }
  const list = [...items.values()];
  if (sort)
    list.sort(
      (a, b) =>
        Number(a.sortOrder ?? 2147483647) - Number(b.sortOrder ?? 2147483647) ||
        compareKeys(str(a.slug), str(b.slug)),
    );
  return list.map((item) => pick(item, "slug label"));
}

function previewFields(
  items: Data[],
  model: Ref,
  changes: Change[],
  complete: boolean,
  createdAt?: Map<string, string>,
  settings?: Data,
) {
  // Delete pointers when the matching field goes away. A later action can
  // explicitly select a new field with the same slug.
  const remove = (index: number) => {
    const [removed] = items.splice(index, 1);
    if (settings)
      for (const key of ["titleField", "dateField"])
        if (settings[key] === removed.slug) delete settings[key];
  };
  for (const change of changes) {
    const a = change.args;
    if (change.method === "deleteCollection") {
      const removed = new Map(rows(a.removedFields).map((field) => [field.name, field.id]));
      for (let i = items.length - 1; i >= 0; i--) {
        const field = items[i];
        if (field.id && removed.get(model.id + "." + field.slug) === field.id) remove(i);
      }
    }
    if (!sameResource(model, change)) continue;
    if (settings && change.method === "update") {
      const patch = obj(a.settings);
      for (const key of ["titleField", "dateField"])
        if (patch[key] !== undefined) settings[key] = patch[key];
    }
    if (change.method === "addField" && complete) {
      const added = obj(a.field);
      if (items.some((item) => item.slug === added.slug)) continue;
      const sortOrder =
        added.sortOrder ??
        items.reduce((max, item, i) => Math.max(max, Number(item.sortOrder ?? i)), -1) + 1;
      items.push({ ...added, id: change.key, sortOrder });
    }
    if (change.method === "reorderFields" && validSlugOrder(a.slugs)) {
      // Partial orders keep unlisted positions. Unknown slugs are ignored.
      const positions = new Map(a.slugs.map((slug, i) => [slug, i]));
      for (const item of items)
        if (typeof item.slug === "string" && positions.has(item.slug))
          item.sortOrder = positions.get(item.slug);
    }
    if (change.targetId) {
      const i = items.findIndex((y) => y.slug === a.slug && y.id === change.targetId);
      if (i >= 0 && change.method === "deleteField") remove(i);
      if (
        i >= 0 &&
        change.method === "updateField" &&
        !fieldMigrationNeeded(items[i], obj(a.patch)) &&
        bindsReference(items[i], obj(a.patch)) === !!change.bindsReference
      )
        Object.assign(items[i], fieldUpdate(items[i], obj(a.patch)));
    }
  }
  const created = (row: Data) => createdAt?.get(String(row.id)) ?? (temporary(row.id) ? "~" : "");
  items.sort(
    (left, right) =>
      Number(left.sortOrder ?? 0) - Number(right.sortOrder ?? 0) ||
      compareKeys(created(left), created(right)),
  );
}

/** Fold pending changes over a fresh copy, retaining all real source permissions. */
export async function overlay(
  base: Result,
  r: Ref,
  method: string,
  args: Data,
  changes: Change[],
  first: boolean,
): Promise<Result> {
  // Moderation folds decisions during lookup to merge filtered inbox pages.
  if (
    r.kind === "Moderation" ||
    // Definition reads already replay edits across every handle in the family.
    (r.kind === "Taxonomy" && (method === "read" || method === "translations")) ||
    (r.kind === "Taxonomies" && method === "list") ||
    // A sorted cursor can still be scanning all statuses after its
    // final pending action settles. Filter rows and their needs together.
    (!changes.length &&
      !(r.kind === "Collection" && method === "listEntries") &&
      !(r.kind === "Redirects" && method === "list" && base.supplementalIds)) ||
    base.value instanceof ReadableStream ||
    base.value instanceof Uint8Array
  )
    return base;
  // A supplemental page may still need its status filter even if all its edits are stale.
  const stale = base.staleActions;
  if (stale) changes = changes.filter((change) => !stale.has(change.key));
  const result = structuredClone(base);
  if (r.kind === "Byline" && unavailableBylines(changes).has(str(r.id)))
    throw new Error("This byline or its translation source was deleted.");
  if (r.kind === "Collection" && method === "listTrash") {
    result.value = rows(result.value).filter(
      (item) =>
        !changes.some(
          ({ ref, method: operation, args: input }) =>
            ref.kind === "TrashedEntry" &&
            ref.collection === r.id &&
            ref.id === item.id &&
            (operation === "restore" ||
              (operation === "deletePermanently" &&
                item.deletedAt &&
                input.expectedDeletedAt === item.deletedAt)),
        ),
    );
    return result;
  }
  if (r.kind === "Collection" && method === "listEntries" && Array.isArray(result.value)) {
    const items = rows(result.value);
    const options = obj(args.options ?? {});
    const sources = result.titleSources ?? new Map<string, Data>();
    for (const change of changes) {
      // The title and searchable fields of a translation may be inherited.
      if (sameResource(r, change) && change.method === "createDraft") {
        // The provider assigns the creation time at approval. Place these
        // rows at the newest end of the entire cursor. A migration timestamp
        // or custom sort needs a saved key before we can place the row.
        const ascending = options.order === "asc";
        if (
          (ascending ? !!result.cursor : !first) ||
          (options.orderBy && options.orderBy !== "createdAt") ||
          obj(change.args.input).createdAt !== undefined
        )
          continue;
        // EmDash can use FTS5 prefixes or a substring scan. Only the site
        // knows which index is active and how its tokenizer treats the query.
        if (String(options.query ?? "").trim()) continue;
        const item = draft(change, result.titleField);
        sources.set(change.key, obj(item.fields));
        if (options.date || options.fieldFilters || options.authorId || options.bylines) continue;
        const preview = pick(item, "id locale slug status title");
        if (ascending) items.push(preview);
        else items.unshift(preview);
      }
      if (change.ref.kind === "Entry" && change.ref.collection === r.id) {
        const i = items.findIndex((x) => x.id === change.ref.id);
        if (i < 0) continue;
        if (change.method === "trash") {
          items.splice(i, 1);
          continue;
        }
        if (
          options.orderBy &&
          options.orderBy !== "createdAt" &&
          (change.method === "update" ||
            change.method === "discardDraft" ||
            options.orderBy === "status")
        )
          continue;
        // Published rows keep their live columns until publication. The
        // working copy is still visible through read() and compare().
        if (change.method === "update" && change.stagesDraft && items[i].status === "published")
          continue;
        const id = str(change.ref.id);
        const item: Data = { ...items[i], fields: sources.get(id) };
        // Lists overlay draft fields on unpublished rows. The base title
        // is unavailable until EmDash clears the saved draft pointer.
        if (change.method === "discardDraft" && item.status !== "published") delete item.title;
        else edit(item, change, result.titleField, true);
        if (item.fields) sources.set(id, obj(item.fields));
        Object.assign(items[i], {
          status: item.status,
          slug: item.slug,
          title: item.title,
        });
      }
    }
    const visible = items.filter((item) => !options.status || item.status === options.status);
    const ids = new Set(visible.map((item) => item.id));
    result.needs = result.needs.filter(
      ([kind, , id]) => (kind !== "draft" && kind !== "published") || ids.has(id),
    );
    result.value = visible;
  }
  if (Array.isArray(result.value)) {
    simulateList(result.value, r, method, args, changes, first, result.domainCreatedAt);
    if (r.kind === "Redirects" && method === "list") {
      const options = obj(args.options ?? {});
      const saved = new Map(rows(base.value).map((rule) => [rule.id, rule]));
      const visible = result.value.filter((item) =>
        matchesRedirect(item, options, saved.get(item.id), base.supplementalIds?.has(item.id)),
      );
      const cursor = result.cursor;
      if (typeof cursor === "object" && cursor.hiddenRedirects) {
        for (const item of visible) saved.delete(item.id);
        for (const [key, rule] of saved) {
          const id = str(key);
          if (cursor.redirectEdits?.has(id) && !base.supplementalIds?.has(id))
            cursor.hiddenRedirects.set(id, JSON.stringify(redirectConfig(rule)));
        }
      }
      result.value = visible;
    }
  }
  if (r.kind === "MediaLibrary" && method === "list") {
    const visible = new Set(rows(result.value).map((item) => item.id));
    for (const [id, folder] of mediaMoves(changes))
      if (folder && visible.has(id))
        result.needs.push(temporary(folder) ? ["folders"] : ["folder", folder]);
  }
  for (const x of changes) {
    if (
      x.method === "deleteCollection" &&
      ((r.kind === "CollectionModel" && x.args.slug === r.id) ||
        (method === "getSchema" && x.args.slug === (r.collection ?? r.id)))
    )
      throw new Error("This collection was deleted.");
    if (
      r.kind === "CollectionModel" &&
      method === "read" &&
      x.method === "reorderCollections" &&
      validSlugOrder(x.args.slugs)
    ) {
      const model = obj(result.value);
      const position = x.args.slugs.indexOf(str(model.slug));
      if (position < 0) delete model.sortOrder;
      else model.sortOrder = position;
    }
    if (!sameResource(r, x)) continue;
    if (r.kind === "Entry") {
      if (
        (method === "read" || method === "compare") &&
        ["update", "publish", "unpublish", "schedule", "discardDraft"].includes(x.method) &&
        obj(base.value).revision !== x.args.revision
      )
        continue;
      // The comparison includes live fields, but not the live slug, rich-text
      // rendition or full reference list. Never present discarded draft data.
      if (x.method === "discardDraft" && (method === "read" || method === "references"))
        throw new Error(
          "Use compare() for the live fields. Wait for the draft discard to apply before reading this entry.",
        );
      if (method === "read") edit(obj(result.value), x, result.titleField);
      if (method === "references" && x.method === "update") {
        for (const [key, list] of Object.entries(obj(obj(x.args.changes).references ?? {})))
          Object.defineProperty(obj(result.value), key, {
            value: { ids: obj(list).replacement, complete: true },
            enumerable: true,
            configurable: true,
          });
      }
      if (method === "compare") {
        const v = obj(result.value);
        if (x.method === "update") {
          v.revision = revisionFor(x);
          // No schema decision exists for a provisional entry or when the
          // account cannot read the model. Even then, exclude credits and SEO.
          const patch = obj(x.args.changes);
          const stagesDraft =
            x.stagesDraft ?? !!(patch.fields || patch.references || patch.slug !== undefined);
          if (!stagesDraft) continue;
          v.draft = {
            ...obj(v.draft ?? v.published ?? {}),
            ...obj(patch.fields ?? {}),
          };
          v.hasChanges = true;
        }
        if (x.method === "publish") {
          v.published = v.draft ?? v.published;
          v.draft = null;
          v.hasChanges = false;
          v.revision = revisionFor(x);
        }
        if (x.method === "unpublish") {
          v.draft ??= v.published;
          v.published = null;
          v.hasChanges = !!v.draft;
          v.revision = revisionFor(x);
        }
        if (x.method === "discardDraft") {
          v.revision = revisionFor(x);
          v.draft = null;
          v.hasChanges = false;
        }
      }
    } else if (method === "get" && args.id === x.args.id) {
      if (r.kind === "Redirects" && !sameRedirect(obj(result.value), x)) continue;
      if (x.method === "delete") throw new Error("This resource was deleted.");
      if (x.method === "update") {
        if (r.kind === "Redirects") updateRedirect(obj(result.value), obj(x.args.patch));
        else Object.assign(obj(result.value), obj(x.args.patch));
      }
      if (x.method === "setStatus") obj(result.value).status = x.args.status;
      if (x.method === "setEnabled") obj(result.value).disabled = !x.args.enabled;
    } else if (method === "read" || method === "settings") {
      const value = obj(result.value);
      if (x.method === "delete") throw new Error("This resource was deleted.");
      if (r.kind === "Byline" && x.method === "update") {
        if (bylineUrlMatches(x, value)) {
          const { customFields: _fields, ...patch } = obj(x.args.patch);
          Object.assign(value, patch);
        }
        continue;
      }
      if (r.kind === "BlockType" && x.method === "update") {
        // EmDash decides whether the fields change in place or become an
        // inactive version. Only preview metadata, never mix schema versions.
        Object.assign(value, pick(obj(x.args.patch), "label description icon category"));
      } else if (r.kind === "CollectionModel" && x.method === "update") {
        // Replay title and date assignments with the field mutations below.
        const {
          titleField: _title,
          dateField: _date,
          ...patch
        } = collectionUpdate(value, obj(x.args.settings));
        Object.assign(value, patch);
        if (Array.isArray(patch.supports)) {
          value.supportsRevisions = patch.supports.includes("revisions");
          value.hasSeo = patch.hasSeo ?? patch.supports.includes("seo");
        }
      } else if (r.kind === "Section" && x.method === "update")
        editSection(value, obj(x.args.patch));
      else if (x.method === "update" || x.method === "updateSettings")
        Object.assign(value, obj(x.args.patch ?? x.args.changes ?? x.args.settings ?? {}));
      if (x.method === "rename") Object.assign(value, x.args);
      if (x.method === "replaceItems")
        throw new Error(
          "Wait for EmDash to assign the replacement menu item IDs before reading the menu.",
        );
      if (r.kind === "Menu" || r.kind === "WidgetArea") {
        if (r.kind === "WidgetArea") delete value.widgetsVersion;
        const key = r.kind === "Menu" ? "items" : "widgets";
        const list = rows(value[key] ?? []);
        if (r.kind === "Menu" && x.method !== "rename") {
          if (x.method === "updateItem" && !list.some((item) => item.id === x.args.id)) continue;
          if (x.method === "deleteItem" && !(await matchesMenuSubtree(list, x))) continue;
          // A projected list is not the saved destination of a bulk replacement.
          delete value.itemsVersion;
        }
        if (x.method === "addItem") {
          const parentId = x.args.parentId ?? null;
          if (parentId !== null && !list.some((item) => item.id === parentId)) continue;
          const sortOrder = nextMenuPosition(list, parentId);
          if (sortOrder === undefined) continue;
          list.push({ ...obj(x.args.item), id: x.key, parentId, sortOrder });
        }
        if (x.method === "addWidget") list.push({ ...obj(x.args.widget), id: x.key });
        if (x.method.startsWith("update")) {
          const item = list.find((y) => y.id === x.args.id);
          if (item) {
            const patch = obj(x.args.patch);
            if (r.kind === "Menu" && patch.type !== undefined) {
              delete item.referenceId;
              delete item.referenceCollection;
              delete item.url;
            }
            Object.assign(item, patch);
          }
        }
        if (x.method === "reorder" && r.kind === "Menu") {
          const order = rows(x.args.items);
          if (!validMenuOrder(list, order)) continue;
          const positions = new Map(order.map((position) => [position.id, position]));
          for (const item of list) {
            const position = positions.get(item.id);
            if (position) {
              item.parentId = position.parentId;
              item.sortOrder = position.sortOrder;
            }
          }
        } else if (x.method === "reorder") {
          // Membership may have changed since submission. A stale order
          // leaves the whole list as it was before this action.
          value[key] = orderedWidgets(list, x.args.ids) ?? list;
          continue;
        }
        if (r.kind === "Menu" && (x.method === "addItem" || x.method === "reorder"))
          list.sort((a, b) => Number(a.sortOrder) - Number(b.sortOrder));
        if (x.method === "deleteItem") {
          const removed = new Set(x.menuDeletion?.map((link) => link.id));
          value[key] = list.filter((item) => !removed.has(str(item.id)));
        } else
          value[key] = list.filter((item) => x.method !== "deleteWidget" || item.id !== x.args.id);
      }
    }
  }
  if (r.kind === "Menu" && method === "read" && !temporary(r.id))
    result.needs = menuNeeds(r, obj(base.value), obj(result.value));
  if (r.kind === "CollectionModel" || method === "getSchema") {
    const model: Ref = { kind: "CollectionModel", id: r.collection ?? r.id };
    const detail = method === "read" || method === "getSchema";
    const single = method === "getField" && !Array.isArray(result.value);
    const fields = detail
      ? rows(obj(result.value).fields)
      : single
        ? [obj(result.value)]
        : rows(result.value);
    previewFields(
      fields,
      model,
      changes,
      !single,
      result.fieldCreatedAt,
      r.kind === "CollectionModel" && method === "read" ? obj(result.value) : undefined,
    );
    if (detail) {
      obj(result.value).fields = fields;
    } else if (method === "getField") {
      result.value = single ? fields[0] : fields.find((field) => field.slug === args.slug);
      if (!result.value)
        throw new Error(
          temporary(r.id) ? "No pending field with that slug." : "This field is pending deletion.",
        );
    } else result.value = fields;
  }
  return result;
}
