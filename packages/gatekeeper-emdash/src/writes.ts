import {
  bylineUrlMatches,
  collectionUpdate,
  collectionColumns,
  validColumns,
  validSlugOrder,
  targetsCollectionModel,
  assignmentIssue,
  sameRedirect,
  sameSignupDomain,
  fieldMigrationNeeded,
  fieldUpdate,
  bindsReference,
  canDeleteSection,
  orderedWidgets,
  validMenuOrder,
  validMenuPositions,
  nextMenuPosition,
  termUrlMatches,
  matchesMenuSubtree,
  changesAllMenuItems,
  type menuSubtree,
  setsTermParent,
  termInputIssue,
  validTermLocale,
} from "./simulation";
import { imageMime, requireReplacementBytes } from "./replacement";
import { richTextFields } from "./rich-text";
import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { readBytesCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import type { ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";
import {
  asset,
  assignmentEntry,
  assertId,
  collectionPath,
  draftSnapshot,
  discussionThreads,
  type ThreadPages,
  deletesNote,
  ensureParent,
  entry,
  entryPath,
  modelPath,
  sizedPage,
  trashEntry,
  termInventory,
  taxonomyGroup,
  type TrashPage,
} from "./access";
import {
  record,
  sectionFingerprint,
  menuFingerprint,
  widgetsVersion,
  replacementVersion,
  readTransferStatus,
  verifiedImportPlan,
  blockDetails,
  collectionDeletion,
  collectionForEdit,
  collectRows,
  signupDomains,
  matchesCollectionDeletion,
  mediaFolderName,
  mediaMoveIssue,
  maxQueuedFileBytes,
  memberTerm,
  currentRow,
  fieldTarget,
  checkSavedAttachments,
  discussionChecks,
  selectedTermRoute,
  termPreview,
  effectiveTermChanges,
  pendingTaxonomy,
  requireFreeTaxonomyLocale,
  replayTaxonomy,
  taxonomyChecks,
  taxonomyCollections,
  matchesTaxonomyCollections,
  requireTaxonomyDestinations,
  bylineConflict,
  entryModel,
  referenceConflict,
  roles,
  transfer,
  usage,
} from "./reads";
import type { Grant, Ref } from "./resources";
import {
  digest,
  sha256Hex,
  filePath,
  storagePath,
  ProviderError,
  obj,
  pick,
  route,
  rows,
  supports,
  segment as seg,
  supportsResourceKey,
  str,
  temporary,
  pendingReference,
  type Data,
  type Source,
} from "./wire";

export interface ChangePreview {
  stagesDraft?: boolean;
  bindsReference?: boolean;
  sectionRemovals?: string[];
  sectionBaseline?: string;
  menuBaseline?: string;
  menuDeletion?: Awaited<ReturnType<typeof menuSubtree>>;
  restoreBaseline?: string;
  restoreScheduledAt?: string;
  cancelScheduledAt?: string;
  targetId?: string;
  targetFingerprint?: string;
  taxonomyRowId?: string;
  taxonomyName?: string;
  previousTaxonomyCollections?: string[];
  previousBylineSlug?: string;
  previousRedirect?: Data;
  previousDomain?: { createdAt: string; enabled: boolean; defaultRole: string };
  /** The saved account a profile, role or access change applies to, for its approver. */
  previousUser?: Data;
  previousColumns?: string[] | null;
  previousImage?: Data;
  previousImageDigest?: string;
  previousTerm?: { slug: string; locale: string };
  restoreState?: string;
  assignmentGroup?: string;
  affectedReferences?: string[];
}

export interface Change extends ChangePreview {
  createdAt: string;
  ref: Ref;
  method: string;
  args: Data;
  key: string;
  epoch: string;
  auto: boolean;
  file?: ActionFileReference;
  lease?: string;
  trashPage?: TrashPage;
  review?: Data;
  verifiedPlanDigest?: string;
}

// Project structured inputs before both approval and delivery. Arbitrary content
// fields, plugin input and type-specific field options retain their open schemas.
const collectionKeys =
  "label labelSingular description icon group supports urlPattern routable hasSeo hidden admin sortOrder editLocking";
const fieldKeys =
  "label type required unique defaultValue validation widget options sortOrder searchable indexed translatable";
const bylineKeys = "displayName slug userId isGuest bio avatarMediaId websiteUrl customFields";
const sectionKeys = "slug title content keywords description previewMediaId";
const widgetKeys = "type title content menuName componentId componentProps";
const assetChangeKeys = "alt caption width height focalX focalY";
const redirectKeys = "source destination type enabled groupName";
const actionObjects: Record<string, [string, string]> = {
  "Entry.postComment": ["input", "body authorName authorEmail parentId"],
  "Schema.createCollection": ["options", collectionKeys],
  "Schema.registerOrphan": ["options", "label labelSingular description"],
  "Schema.createBlockType": ["definition", "label fields description icon category"],
  "CollectionModel.update": [
    "settings",
    collectionKeys +
      " commentsEnabled commentsModeration commentsClosedAfterDays commentsAutoApproveUsers titleField dateField",
  ],
  "CollectionModel.addField": ["field", "slug " + fieldKeys],
  "CollectionModel.updateField": ["patch", fieldKeys],
  "BlockType.update": ["patch", "label fields description icon category breaking"],
  "Bylines.create": ["input", bylineKeys + " locale translationOf"],
  "Byline.update": ["patch", bylineKeys],
  "Taxonomies.create": [
    "input",
    "name label locale labelSingular hierarchical collections translationOf",
  ],
  "Taxonomy.update": ["patch", "locale label labelSingular hierarchical collections"],
  "Taxonomy.createTerm": ["input", "label slug parentId locale translationOf description"],
  "Taxonomy.updateTerm": ["patch", "label slug parentId description"],
  "Menu.updateItem": ["patch", "label titleAttr target cssClasses link"],
  "Layout.createMenu": ["input", "name label locale translationOf"],
  "Layout.createSection": ["input", sectionKeys + " source themeId"],
  "Layout.createWidgetArea": ["input", "name label description"],
  "Section.update": ["patch", sectionKeys + " expectedContentFingerprint expectedSectionId"],
  "WidgetArea.addWidget": ["widget", widgetKeys],
  "WidgetArea.updateWidget": ["patch", widgetKeys],
  "Administration.updateSettings": [
    "patch",
    "title tagline url staging postsPerPage dateFormat timezone logo favicon social seo",
  ],
  "Administration.invalidateCache": ["target", "all entries paths tags"],
  "Asset.update": ["changes", assetChangeKeys],
  "Redirects.create": ["rule", redirectKeys],
  "Redirects.update": ["patch", redirectKeys],
  "Users.update": ["patch", "name email role"],
  "Users.updateDomain": ["patch", "enabled defaultRole"],
  "Transfers.startExport": ["options", "comments"],
  "Import.analyze": ["choices", "principalMappings siteTitle siteTagline"],
};

function only(value: unknown, keys: string) {
  const input = obj(value);
  const projected = pick(input, keys);
  // A refusal, not a failure: when a queued change is checked again at apply, the same
  // property would be refused on every retry.
  if (Object.keys(projected).length !== Object.keys(input).length)
    throw new ActionApplyError("Unexpected property in EmDash change.");
  return projected;
}

// The image metadata row uses PostgreSQL integer columns. A replacement
// uploads bytes before attempting to store those dimensions.
const imageDimension = (value: unknown) =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2_147_483_647;

const replaceableTypes = new Set(["image/jpeg", "image/png", "image/webp"]);

function requireReplacementImage(args: Data, mimeType: unknown, status: unknown) {
  if (status !== undefined && status !== "ready")
    throw new ActionApplyError("Wait for the image to be ready before replacing it.");
  const mime = imageMime(mimeType);
  const file = obj(args.file);
  if (!replaceableTypes.has(mime) || imageMime(file.contentType) !== mime)
    throw new ActionApplyError("Use the same MIME type as the saved JPEG, PNG or WebP image.");
  if (!file.size) throw new ActionApplyError("Choose a nonempty replacement image.");
  const { width, height } = obj(args.dimensions);
  if (!imageDimension(width) || !imageDimension(height))
    throw new ActionApplyError("Supply integer pixel dimensions from 1 to 2147483647.");
}

async function requireCurrentImage(api: Source, saved: Data, expected: unknown) {
  const version = await replacementVersion(api, saved);
  if (!version)
    throw new ActionApplyError(
      "This asset has no saved content hash or storage key. Choose a versioned image before replacing it.",
    );
  if (version !== expected)
    throw new ActionApplyError(
      "The saved image, dimensions or crop changed. Read the asset again and pass its replacementVersion as expectedVersion.",
    );
}

/** A failed metadata write can leave new bytes under the old contentHash.
 * Read the storage key directly. EmDash skips its image route cache for
 * requests with a query string. Never hash a resized delivery URL. */
async function storedImageDigest(api: Source, saved: Data) {
  if (typeof saved.storageKey !== "string" || !saved.storageKey)
    throw new ActionApplyError("The saved image has no storage key. Reopen the asset.");
  const tooLarge = "The saved image exceeds the 16 MiB replacement verification limit.";
  if (typeof saved.size === "number" && saved.size > maxQueuedFileBytes)
    throw new ActionApplyError(tooLarge);
  const response = await api.binary("media/file/" + storagePath(saved.storageKey), {
    verify: crypto.randomUUID(),
  });
  if (response.status !== 200 || response.headers.has("Content-Range")) {
    await response.body?.cancel();
    throw new Error("EmDash did not return the whole saved image. Retry the check.");
  }
  try {
    const bytes = await readBytesCapped(response, maxQueuedFileBytes);
    if (!bytes.length || (typeof saved.size === "number" && bytes.length !== saved.size))
      throw new ActionApplyError(
        "The stored image size differs from its metadata. Check the file in EmDash.",
      );
    // EmDash 1.7.1 uses SHA-1 for deduplication. Check that the saved
    // metadata still describes the bytes, then pin SHA-256 for approval.
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
    const contentHash = "sha1:" + Array.from(hash, (n) => n.toString(16).padStart(2, "0")).join("");
    if (contentHash !== saved.contentHash)
      throw new ActionApplyError(
        "The stored image bytes changed without a matching content hash. Check the file in EmDash.",
      );
    return sha256Hex(bytes);
  } catch (error) {
    if (error instanceof ResponseTooLargeError) throw new ActionApplyError(tooLarge);
    throw error;
  }
}

const focalCoordinate = (value: unknown) => typeof value === "number" && value >= 0 && value <= 1;

/** Legacy EmDash rows can share the object that replaceImage overwrites. */
export function requireReplacementGrant(grant: Grant) {
  if (grant.ref.kind !== "MediaLibrary" && grant.ref.kind !== "Site")
    throw new ActionApplyError("Replacing a shared image file requires a media library binding.");
}

// In EmDash 1.7.1 both settings:read and media:edit_any require Editor.
// This GET also works with scoped OAuth. Never return the settings to the
// library session. The provider enforces media:write on the actual PUT.
async function requireMediaEditor(api: Source) {
  try {
    await api.get("settings");
  } catch (error) {
    if (!(error instanceof ProviderError && [403, 404, 405].includes(error.status))) throw error;
    throw new ActionApplyError(
      "Image replacement requires an editor or administrator. Connect with settings:read so Workshop can verify that permission.",
    );
  }
}

// EmDash searches filename, ID and storage key across all ready media.
// Any row sharing the exact key will match the same query. Require the
// complete result and a unique owner before replacing that object.
async function requireExclusiveImage(api: Source, saved: Data) {
  const key = str(saved.storageKey);
  const q = key.split("/").at(-1)!.trim().slice(0, 200);
  if (!q) throw new ActionApplyError("Cannot verify which assets use this storage key.");
  const page = await api.get("media", { q, page: 1, limit: 100 });
  const matches = rows(page.items);
  if (
    page.nextCursor ||
    page.totalCount !== matches.length ||
    matches.some((row) => typeof row.storageKey !== "string" || !row.storageKey)
  )
    throw new ActionApplyError(
      "Cannot verify exclusive storage from an incomplete media search. Upload a new file instead.",
    );
  const owners = matches.filter((row) => row.storageKey === key);
  if (owners.length !== 1 || owners[0].id !== saved.id)
    throw new ActionApplyError(
      "This file may be shared by multiple media rows. Upload a new file instead of replacing it.",
    );
}

// Match the public form's z.email() syntax and raw string lengths. The
// provider uses the same validation error for human challenges.
const visitorEmail =
  /^(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/;

function checkTaxonomyDefinition(input: Data, create: boolean) {
  const slug = /^[a-z][a-z0-9_]{0,62}$/;
  if (create && (typeof input.name !== "string" || !slug.test(input.name)))
    throw new ActionApplyError(
      "Use a taxonomy name of up to 63 lowercase letters, digits and underscores starting with a letter.",
    );
  if (input.locale !== undefined && !validTermLocale(input.locale))
    throw new ActionApplyError("Choose a valid taxonomy locale such as en or fr-CA.");
  for (const key of ["label", "labelSingular"]) {
    const value = input[key];
    if (value === undefined && (!create || key !== "label")) continue;
    if (key === "labelSingular" && !create && value === null) continue;
    if (typeof value !== "string" || !value.trim() || value.length > 200)
      throw new ActionApplyError(
        "Use taxonomy labels of 1 to 200 characters. To clear a singular label on update, pass labelSingular: null.",
      );
  }
  if (
    input.collections !== undefined &&
    (!Array.isArray(input.collections) ||
      input.collections.length > 100 ||
      input.collections.some((name) => typeof name !== "string" || !slug.test(name)))
  )
    throw new ActionApplyError("Choose at most 100 valid collection slugs for this taxonomy.");
}

/** Both creation routes read back by slug after inserting. Even the returned
 * ID can belong to a replacement, so a provisional model is preview-only. */
export function schemaEditIssue(ref: Ref, method: string, args: Data) {
  if (ref.kind === "CollectionModel" && temporary(ref.id))
    return "Wait for EmDash to save the collection, then reopen it with getCollection(slug) before editing.";
  if (
    ((ref.kind === "Schema" && method === "reorderCollections") ||
      (ref.kind === "CollectionModel" && method === "reorderFields")) &&
    !validSlugOrder(args.slugs)
  )
    return "Use nonempty slugs for every item in the order.";
}

function requireWriteAccess(ref: Ref, method: string, args: Data) {
  const schemaIssue = schemaEditIssue(ref, method, args);
  if (schemaIssue) throw new ActionApplyError(schemaIssue);
  if (ref.kind === "Taxonomies" && method === "create")
    checkTaxonomyDefinition(obj(args.input), true);
  if (ref.kind === "Entry" && method === "postComment") {
    const { body, authorName, authorEmail, parentId } = obj(args.input);
    if (parentId !== undefined && (typeof parentId !== "string" || !parentId.trim()))
      throw new ActionApplyError(
        "Choose a nonempty parent comment ID or omit it for a new comment.",
      );
    if (typeof body !== "string" || !body.trim() || body.length > 5000)
      throw new ActionApplyError("Visitor comments must contain 1 to 5,000 characters.");
    if (typeof authorName !== "string" || !authorName.trim() || authorName.length > 100)
      throw new ActionApplyError("The visitor's name must contain 1 to 100 characters.");
    if (
      typeof authorEmail !== "string" ||
      authorEmail.length > 254 ||
      !visitorEmail.test(authorEmail)
    )
      throw new ActionApplyError("Use a valid visitor email address of at most 254 characters.");
  }
  if (ref.kind === "Discussion" && (method === "start" || method === "updateAnchors")) {
    const options = obj(args.options ?? {});
    const revision = args.revision ?? options.revision;
    const { type } = obj(options.anchor ?? { type: "entry" });
    if (
      (method === "updateAnchors" ||
        type === "block" ||
        type === "text" ||
        revision !== undefined) &&
      (typeof revision !== "string" || !revision.trim() || revision.length > 512)
    )
      throw new ActionApplyError(
        "Supply the source revision from the entry read for this discussion anchor.",
      );
  }
  if (ref.kind === "Layout" && (method === "createWidgetArea" || method === "createMenu")) {
    const input = obj(args.input);
    if (!supportsResourceKey(input.name))
      throw new ActionApplyError(
        "Choose a name that fits in one URL path segment and is not reserved for pending actions.",
      );
    if (
      method === "createMenu" &&
      (!validTermLocale(input.locale) || !supportsResourceKey(input.locale))
    )
      throw new ActionApplyError("Choose a valid menu locale such as en or fr-CA.");
  }
  if (
    (ref.kind === "Layout" && method === "createSection") ||
    (ref.kind === "Section" && method === "update" && obj(args.patch).slug !== undefined)
  ) {
    const slug = obj(method === "update" ? args.patch : args.input).slug;
    if (typeof slug !== "string" || !/^[a-z0-9-]+$/.test(slug) || !supportsResourceKey(slug))
      throw new ActionApplyError(
        "Use at most 512 lowercase letters, numbers and hyphens for the section slug.",
      );
  }
  if (ref.kind === "Bylines") {
    const source = method === "create" ? obj(args.input).translationOf : undefined;
    if (method === "delete" || source !== undefined) {
      const id = method === "delete" ? args.id : source;
      if (typeof id !== "string" || !id.trim())
        throw new ActionApplyError("Choose a nonempty byline ID.");
      seg(id);
    }
  }
  // These endpoints address resources by name. A preliminary GET cannot
  // enforce a pinned ID on the mutation, including for older queued actions.
  if (ref.collectionId)
    throw new ActionApplyError(
      "This collection ID binding is read-only. Bind the collection by slug to edit it.",
    );
  // REST and MCP both resolve the ID or slug again. A revision contains
  // a version and timestamp, not the entry ID. Even revision restores
  // can go through saveContent, and revision_list omits the recovery kind.
  if (ref.kind === "Entry" && ref.single && method !== "postComment")
    throw new ActionApplyError(
      "Open this entry through its collection to edit, publish, schedule, restore a revision, discard, trash or change locks and terms.",
    );
  // EmDash checks the thread against the entry it resolves at write time,
  // which may be a different entry that now uses the pinned ID as a slug.
  if (ref.single && (ref.kind === "Discussion" || ref.kind === "Thread"))
    throw new ActionApplyError(
      "Open this entry through its collection to start, reply to or change editorial threads.",
    );
  if (ref.pin && ["Menu", "Section", "WidgetArea"].includes(ref.kind))
    throw new ActionApplyError("Edit menus, sections and widget areas through Layout.");
  if (ref.kind === "Layout" && method === "createMenu" && !filled(obj(args.input).label))
    throw new ActionApplyError("Provide a nonempty menu label.");
  if (ref.kind === "Menu") {
    const patch = method === "updateItem" ? obj(args.patch) : undefined;
    if (
      (method === "rename" && !filled(args.label)) ||
      (patch?.label !== undefined && !filled(patch.label))
    )
      throw new ActionApplyError("Provide a nonempty menu label.");
  }
  if (ref.kind === "Menu" && method === "reorder" && !validMenuPositions(rows(args.items)))
    throw new ActionApplyError(
      "Use a nonnegative integer up to 2147483647 for each menu position.",
    );
  if (ref.kind === "Taxonomy") {
    if (ref.pin) throw new ActionApplyError("Edit this family and its terms through Taxonomies.");
    const locale = obj(args.patch ?? {}).locale;
    if (method === "update" && (typeof locale !== "string" || !locale.trim()))
      throw new ActionApplyError("Pass the taxonomy locale returned by read().");
    if (method === "update") checkTaxonomyDefinition(obj(args.patch), false);
  }
  if (ref.kind === "MediaLibrary" && method === "move") {
    const issue = mediaMoveIssue(args);
    if (issue) throw new ActionApplyError(issue);
  }
  if (method === "upload" && (ref.kind === "MediaFolder" || ref.kind === "MediaLibrary")) {
    const folder = ref.kind === "MediaFolder" ? ref.id : obj(args.options ?? {}).folderId;
    // Multipart reserves this value for uploads to the unfiled library.
    if (
      (ref.kind === "MediaFolder" || folder !== undefined) &&
      (typeof folder !== "string" || !folder || folder === "unfiled")
    )
      throw new ActionApplyError("Choose a media folder or omit the library upload's folder ID.");
  }
  // The media endpoints accept an asset ID but cannot enforce folder membership.
  if (ref.kind === "Asset" && ref.folder)
    throw new ActionApplyError("Open the asset directly or through the media library to edit it.");
  if (ref.kind === "Asset" && method === "update") {
    const { focalX, focalY, width, height } = obj(args.changes);
    if (
      !(focalX === undefined && focalY === undefined) &&
      !(focalX === null && focalY === null) &&
      !(focalCoordinate(focalX) && focalCoordinate(focalY))
    )
      throw new ActionApplyError(
        "Supply focalX and focalY together, both from 0 to 1 or both null.",
      );
    for (const size of [width, height])
      if (size !== undefined && !imageDimension(size))
        throw new ActionApplyError("Use positive integers up to 2147483647 for image dimensions.");
  }
}

// A provisional ID is replaced by its saved ID only where a method takes an ID
// (`referencePaths` in session.ts). Free-form content is never rewritten, so one
// placed there would reach the site as written: an entry would name an asset that
// does not exist. Refuse it instead, when the change is submitted and again when
// a change queued earlier is sent.
function holdsProvisionalId(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return pendingReference(value);
  if (!value || typeof value !== "object" || ArrayBuffer.isView(value) || depth > 64) return false;
  return Object.values(value).some((child) => holdsProvisionalId(child, depth + 1));
}
const savedIdsOnly =
  "Wait for the pending upload or other new item to be saved, then use its saved ID in this content.";

// EmDash reserves top-level underscore keys for revision state. Nested
// Portable Text and block values legitimately contain _key and _type.
function checkContentKeys(ref: Ref, method: string, args: Data) {
  const layoutContent =
    ref.kind === "Layout" && method === "createSection"
      ? obj(args.input ?? {}).content
      : ref.kind === "Section" && method === "update"
        ? obj(args.patch ?? {}).content
        : ref.kind === "WidgetArea" && method === "addWidget"
          ? args.widget
          : ref.kind === "WidgetArea" && method === "updateWidget"
            ? args.patch
            : undefined;
  if (holdsProvisionalId(layoutContent)) throw new ActionApplyError(savedIdsOnly);
  const input =
    ref.kind === "Entry" && method === "update"
      ? args.changes
      : ref.kind === "Collection" && (method === "createDraft" || method === "createTranslation")
        ? args.input
        : undefined;
  if (!input) return;
  const { fields, references: selections, taxonomies, seo: meta, bylines } = obj(input);
  // These are sent as written once the change is approved. Check their shape now, so a
  // mistake goes back to the caller and is not found when the approved change is sent.
  seo(meta);
  if (method === "update") {
    const lists = bylines ? obj(bylines) : {};
    credits(lists.expected);
    credits(lists.replacement);
  } else credits(bylines);
  if (holdsProvisionalId(fields) || holdsProvisionalId(meta))
    throw new ActionApplyError(savedIdsOnly);
  // Creation replaces shared lists without accepting an expected selection.
  // Reject old queued translations here too, before either transport sends them.
  if (method === "createTranslation" && (selections !== undefined || taxonomies !== undefined))
    throw new ActionApplyError(
      "Translations inherit shared lists. Read the saved terms or references first, then use setTerms() or update() with the expected selection.",
    );
  for (const values of [fields, selections])
    if (Object.keys(obj(values ?? {})).some((name) => name.startsWith("_")))
      throw new ActionApplyError("Reserved EmDash keys cannot be used as entry field names.");
}

function requireFolderName(value: unknown) {
  const name = mediaFolderName(value);
  if (!name)
    throw new ActionApplyError("Folder names must contain 1 to 200 characters after trimming.");
  return name;
}

// EmDash 1.7.1 uses the filename for generic MIME types on multipart
// and signed uploads. Explicit types win over the extension.
const uploadTypes: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  jxl: "image/jxl",
  svg: "image/svg+xml",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
  webm: "video/webm",
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  txt: "text/plain",
  rtf: "application/rtf",
  vtt: "text/vtt",
  srt: "application/x-subrip",
  woff: "font/woff",
  woff2: "font/woff2",
};
function uploadType(file: Data) {
  const supplied = String(file.contentType ?? "");
  const type = supplied.split(";", 1)[0].trim();
  // Validate the original characters before case folding. A Blob silently
  // loses a non-ASCII type, while signed uploads reject invalid syntax.
  if (
    /[\r\n]/.test(supplied) ||
    (supplied.trim() && !/^[a-z0-9][a-z0-9!#$&^_+.-]*\/[a-z0-9!#$&^_+.-]+$/i.test(type))
  )
    throw new ActionApplyError("Supply a valid MIME type for the upload.");
  if (type && type.toLowerCase() !== "application/octet-stream") return type.toLowerCase();
  const name = String(file.filename).split("/").at(-1)!;
  const dot = name.lastIndexOf(".");
  const extension = name.slice(dot + 1).toLowerCase();
  if (dot > 0 && Object.hasOwn(uploadTypes, extension)) return uploadTypes[extension];
  throw new ActionApplyError(
    "Supply an explicit MIME type or a filename with a recognized extension.",
  );
}

function validateColumns(columns: unknown) {
  if (columns !== undefined && !validColumns(columns))
    throw new ActionApplyError(
      "EmDash cannot save these list columns. Supply an explicit replacement for review with at most four valid field slugs.",
    );
}

/** EmDash accepts site-local times too, but an approval must name a definite instant. */
export function requireFutureSchedule(value: unknown) {
  const at = str(value);
  const timestamp = Date.parse(at);
  if (
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(
      at,
    ) ||
    !Number.isFinite(timestamp) ||
    new Date(at.slice(0, 10) + "T00:00:00Z").toISOString().slice(0, 10) !== at.slice(0, 10)
  )
    throw new ActionApplyError(
      "Choose a valid future ISO 8601 publication time with Z or a timezone offset.",
    );
  if (timestamp <= Date.now())
    throw new ActionApplyError("The publication time has passed. Choose a new time in the future.");
}

// createImport stages the manifest. The remaining package files are index
// and record chunks or media blobs. EmDash checks the kind and declaration.
function importFilePath(path: unknown) {
  if (
    typeof path !== "string" ||
    !/^(?:(?:index|records\/[a-z_]{1,512})\/[0-9]{6}\.ndjson|media\/[0-9a-f]{64})$/.test(path)
  )
    throw new ActionApplyError("Invalid import file path. Use the exact path from missingFiles().");
  return filePath(path);
}

export function projectChange(ref: Ref, method: string, args: Data) {
  requireWriteAccess(ref, method, args);
  checkContentKeys(ref, method, args);
  const op = ref.kind + "." + method;
  if (
    op === "Maintenance.rebuildSearch" &&
    (typeof args.collection !== "string" || !args.collection.trim())
  )
    throw new ActionApplyError("Check the collection slug before rebuilding search.");
  if (
    (op === "CollectionModel.updateField" || op === "CollectionModel.deleteField") &&
    temporary(ref.id)
  )
    throw new ActionApplyError(
      "Wait for EmDash to save the collection before editing existing fields.",
    );
  if (op === "Users.addDomain") {
    // EmDash normalizes and validates before creating the enabled rule.
    const domain = str(args.domain).trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*(\.[a-z0-9-]+)+$/.test(domain))
      throw new ActionApplyError("Enter a signup domain without a protocol or path.");
    return { domain, defaultRole: args.defaultRole };
  }
  if (op === "Users.updateDomain" || op === "Users.deleteDomain") {
    const domain = str(args.domain).toLowerCase();
    seg(domain);
    args = { ...args, domain };
  }
  if (op === "Import.uploadFile") {
    importFilePath(args.path);
    return { path: args.path };
  }
  if (op === "Menu.delete") return {};
  if (op === "Menu.addItem") return { item: menuInput(obj(args.item)), parentId: args.parentId };
  if (op === "Menu.deleteItem") return { id: args.id };
  if (op === "Menu.replaceItems") return { items: replacementItems(rows(args.items)) };
  if (op === "MediaLibrary.upload" || op === "MediaFolder.upload") {
    const file = obj(args.file);
    return { ...args, file: { ...file, contentType: uploadType(file) } };
  }
  if (op === "MediaLibrary.move") return { id: args.id, folderId: args.folderId };
  if (op === "MediaLibrary.createFolder" || op === "MediaFolder.rename")
    return { name: requireFolderName(args.name) };
  if (ref.kind === "Moderation") {
    const ids = method === "bulk" && Array.isArray(args.ids) ? args.ids : [args.id];
    if (!ids.length || ids.length > 100)
      throw new ActionApplyError("Choose 1 to 100 comments per bulk decision.");
    for (const id of ids) {
      if (typeof id !== "string" || !id.trim())
        throw new ActionApplyError("Choose a nonempty comment ID.");
      seg(id);
    }
  }
  if (op === "Discussion.updateAnchors") {
    const changes = rows(args.changes);
    if (changes.length < 1 || changes.length > 100)
      throw new ActionApplyError("Update 1 to 100 discussion anchors at a time.");
    return {
      revision: args.revision,
      changes: changes.map(({ threadId, anchor: target, state }) => {
        if (typeof threadId !== "string" || !threadId.trim() || threadId.length > 64)
          throw new ActionApplyError("Choose a discussion thread ID of 1 to 64 characters.");
        return { threadId, anchor: anchor(target), state };
      }),
    };
  }
  if (op === "Discussion.start" || op === "Thread.reply" || op === "Thread.editComment") {
    const body = typeof args.body === "string" ? args.body.trim() : "";
    if (!body || body.length > 10_000)
      throw new ActionApplyError(
        "Editorial comments must contain 1 to 10,000 characters after trimming.",
      );
    if (new Set(body.match(/<@[^<>\s]{1,64}>/g)).size > 50)
      throw new ActionApplyError("Mention at most 50 different people per editorial comment.");
    if (op === "Discussion.start") {
      const { revision, anchor: target } = obj(args.options ?? {});
      return {
        body,
        revision,
        options: target === undefined ? undefined : { anchor: anchor(target) },
      };
    }
    return { ...args, body };
  }
  if (op === "Taxonomy.createTerm" || op === "Taxonomy.updateTerm") {
    const issue = termInputIssue(obj(op === "Taxonomy.createTerm" ? args.input : args.patch));
    if (issue) throw new ActionApplyError(issue);
  }
  if (op === "Import.advance" && temporary(ref.id))
    throw new ActionApplyError(
      "Wait for the import to be saved and execution to be approved before advancing.",
    );
  if (op === "Import.analyze" && args.choices !== undefined && temporary(ref.id))
    throw new ActionApplyError(
      "Wait for the import to be saved. Run analyze() without choices until status() reports planned.",
    );
  const shape = actionObjects[op];
  if (!shape || args[shape[0]] === undefined) return args;
  const [param, keys] = shape;
  const value = only(args[param], keys);
  // Like JSON.stringify on the REST request, omit undefined but preserve
  // explicit nulls, including the pair that clears the focal point.
  if (op === "Asset.update")
    for (const key of Object.keys(value)) if (value[key] === undefined) delete value[key];
  if (op === "Section.update") {
    delete value.expectedContentFingerprint;
    delete value.expectedSectionId;
  }
  if (op === "Layout.createSection" && value.previewMediaId === null) delete value.previewMediaId;
  if ((op === "Taxonomy.updateTerm" || op === "Taxonomy.createTerm") && value.parentId === "")
    delete value.parentId;
  if (op === "Bylines.create" || op === "Byline.update") {
    if (
      (op === "Bylines.create" || value.slug !== undefined) &&
      (typeof value.slug !== "string" || !/^[a-z][a-z0-9-]*$/.test(value.slug))
    )
      throw new ActionApplyError(
        "Start the byline slug with a lowercase letter and use only lowercase letters, digits and hyphens.",
      );
    if (typeof value.displayName === "string" && !value.displayName.trim())
      throw new ActionApplyError("Enter a byline display name.");
    if (value.locale !== undefined && !validTermLocale(value.locale))
      throw new ActionApplyError("Choose a valid byline locale such as en or fr-CA.");
    if (value.translationOf && !value.locale)
      throw new ActionApplyError("Choose a locale for the byline translation.");
  }
  if (op === "Menu.updateItem" && value.link !== undefined) {
    const link = obj(value.link);
    const { link: _link, ...appearance } = value;
    const target = menuDestination(link);
    return { ...args, patch: { ...appearance, ...target } };
  }
  if (value.admin !== undefined) {
    const admin = only(value.admin, "listColumns quickCreate");
    validateColumns(admin.listColumns);
    value.admin = admin;
  }
  if (value.fields)
    value.fields = rows(value.fields).map((field) => {
      const member = only(field, "slug label type required defaultValue validation options");
      if (member.options) member.options = only(member.options, "darkVariant");
      return member;
    });
  if (value.entries) value.entries = rows(value.entries).map((item) => only(item, "collection id"));
  for (const key of ["logo", "favicon"])
    if (value[key]) value[key] = only(value[key], "mediaId alt");
  return { ...args, [param]: value };
}

function anchor(value: unknown) {
  const a = obj(value);
  if (a.type === "entry") return only(a, "type");
  if (typeof a.field !== "string" || !/^[a-z][a-z0-9_]{0,62}$/.test(a.field))
    throw new ActionApplyError("Choose a valid field slug up to 63 characters long.");
  if (a.type === "field") return only(a, "type field");
  if (typeof a.blockKey !== "string" || !a.blockKey || a.blockKey.length > 128)
    throw new ActionApplyError("Choose a block key of 1 to 128 characters.");
  if (a.type === "block") return only(a, "type field blockKey");
  const { start, end, quote, prefix, suffix } = a;
  if (
    typeof start !== "number" ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    typeof end !== "number" ||
    !Number.isSafeInteger(end) ||
    typeof quote !== "string" ||
    !quote ||
    quote.length > 2000 ||
    end - start !== quote.length
  )
    throw new ActionApplyError(
      "Quote 1 to 2,000 characters and match the passage offsets to its UTF-16 length.",
    );
  if (
    typeof prefix !== "string" ||
    prefix.length > 64 ||
    typeof suffix !== "string" ||
    suffix.length > 64
  )
    throw new ActionApplyError("Use at most 64 characters of context on each side of the passage.");
  return only(a, "type field blockKey start end quote prefix suffix");
}
function credits(value: unknown) {
  return value === undefined
    ? undefined
    : rows(value).map((item) => only(item, "bylineId roleLabel"));
}
function seo(value: unknown) {
  return value === undefined ? undefined : only(value, "title description image canonical noIndex");
}

function edits(a: Data) {
  const changes = obj(a.changes);
  const bylines = changes.bylines ? obj(changes.bylines) : undefined;
  const refs = changes.references ? Object.entries(obj(changes.references)) : undefined;
  const selections = (side: string) =>
    refs ? Object.fromEntries(refs.map(([name, v]) => [name, obj(v)[side]])) : undefined;
  return {
    ...pick(changes, "slug migrateBlocks replaceBlocks"),
    seo: seo(changes.seo),
    data: changes.fields,
    _rev: a.revision,
    bylines: credits(bylines?.replacement),
    references: selections("replacement"),
    expected:
      bylines || refs
        ? { bylines: credits(bylines?.expected), references: selections("expected") }
        : undefined,
  };
}

// Normalize a saved tree once, before approval. Stored parent IDs have no
// meaning in the destination menu. EmDash only accepts earlier array indices.
function replacementItems(items: Data[]) {
  const byId = new Map<string, number>();
  for (const [i, item] of items.entries()) {
    if (item.id === undefined) continue;
    const id = str(item.id);
    if (byId.has(id)) throw new ActionApplyError("Each saved menu item ID must be unique.");
    byId.set(id, i);
  }
  const children = new Map<number, number[]>();
  const roots: number[] = [];
  let reorder = false;
  const parents = items.map(({ parentId, parentIndex }, i) => {
    if (
      parentIndex !== undefined &&
      (typeof parentIndex !== "number" ||
        !Number.isInteger(parentIndex) ||
        parentIndex < 0 ||
        parentIndex >= i)
    )
      throw new ActionApplyError("Menu parents must come before children when using parentIndex.");
    const parent = parentId == null ? parentIndex : byId.get(str(parentId));
    if (
      parentId != null &&
      (parent === undefined || (parentIndex !== undefined && parentIndex !== parent))
    )
      throw new ActionApplyError(
        "Include each saved menu parent exactly once and use matching parent IDs and indices.",
      );
    if (parent === undefined) roots.push(i);
    else {
      if (parent >= i) reorder = true;
      const group = children.get(parent) ?? [];
      group.push(i);
      children.set(parent, group);
    }
    return parent;
  });
  // Preserve caller order when already valid. Otherwise visit each sibling
  // group in its original order after its parent, without recursive descent.
  const order = reorder ? roots : items.map((_, i) => i);
  if (reorder) {
    for (const index of order) for (const child of children.get(index) ?? []) order.push(child);
    if (order.length !== items.length)
      throw new ActionApplyError("Menu parent links must not form a cycle.");
  }
  const positions = new Map(order.map((index, i) => [index, i]));
  return order.map((index) => {
    const item = menuInput(items[index]);
    const parent = parents[index];
    if (parent !== undefined) item.parentIndex = positions.get(parent);
    return item;
  });
}

function filled(field: unknown) {
  return typeof field === "string" && field.trim().length > 0;
}

function menuDestination(link: Data) {
  const custom = link.type === "custom";
  const target = only(link, custom ? "type url" : "type referenceId referenceCollection");
  if (custom) {
    const url = typeof target.url === "string" ? target.url.trim() : "";
    const relative = /^\/(?![/\\])|^#/.test(url);
    const absolute = /^(https?|mailto|tel):/i.test(url) && URL.canParse(url);
    if (
      (!relative && !absolute) ||
      [...url].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
    )
      throw new ActionApplyError(
        "Provide a complete menu destination using a site path, fragment, HTTP, HTTPS, mailto or tel URL.",
      );
    target.url = url;
  } else if (
    (target.referenceId !== undefined && !filled(target.referenceId)) ||
    (target.referenceCollection !== undefined && !filled(target.referenceCollection)) ||
    (target.type === "collection"
      ? !filled(target.referenceCollection)
      : !filled(target.referenceId))
  )
    throw new ActionApplyError("Provide a complete menu destination.");
  return target;
}

function menuInput(input: Data) {
  if (!filled(input.label)) throw new ActionApplyError("Provide a nonempty menu label.");
  return {
    ...pick(input, "label titleAttr target cssClasses"),
    ...menuDestination(pick(input, "type url referenceCollection referenceId")),
  };
}

function menuItem(x: Data) {
  return {
    ...pick(
      x,
      "label type referenceCollection referenceId titleAttr target cssClasses parentIndex",
    ),
    ...(x.url === undefined ? {} : { customUrl: x.url }),
  };
}
const fileOptions = "alt caption fieldId blockType blockVersion ensureUniqueFilename";
// Both REST upload routes check permissions before allocating or storing
// media. Never classify later storage or confirmation failures this way.
function uploadRefusal(error: unknown): never {
  if (error instanceof ProviderError && error.status === 400) {
    if (error.code === "INVALID_TYPE")
      throw new ActionApplyError(
        "EmDash rejected this file type. Check the site's allowed upload types.",
      );
  }
  if (
    error instanceof ProviderError &&
    error.status === 403 &&
    (error.code === "INSUFFICIENT_SCOPE" || error.code === "FORBIDDEN")
  )
    throw new ActionApplyError(
      "EmDash refused the upload. Use a connection with media:write and an account allowed to upload files.",
    );
  throw error;
}

async function upload(api: Source, r: Ref, a: Data, bytes: Uint8Array) {
  const options = obj(a.options ?? {}),
    file = obj(a.file);
  const folderId = r.kind === "MediaFolder" ? r.id : options.folderId;
  const metadata = { ...pick(options, fileOptions), folderId };
  const filename = str(file.filename),
    contentType = str(file.contentType);
  // EmDash deduplicates by hash before applying placement, names or metadata.
  const withText = options.alt !== undefined || options.caption !== undefined;
  // EmDash 1.7.1 stops hashing signed and streamed files above 8 MiB.
  // Multipart keeps large originals versioned. Preserve the fresh asset
  // guarantee of the signed route, even when a matching file exists.
  const largeImage = bytes.length > 8 * 1024 * 1024 && replaceableTypes.has(contentType);
  const needsNewAsset = folderId || withText || options.ensureUniqueFilename || largeImage;
  // Even an advertised media_upload tool can refuse a read-only token or
  // role before its handler runs. MCP does not distinguish that exception
  // from a failure after storage. Choose REST before dispatch for all sizes.
  // Confirmation cannot check placement if a folder was deleted during
  // upload, or set alt text and captions. Multipart inserts the ready row
  // with its folder foreign key and metadata in one write.
  if (bytes.length > 1024 * 1024 && !folderId && !withText && !largeImage) {
    const target = await api
      .send("POST", "media/upload-url", {
        filename,
        contentType,
        size: bytes.length,
        ...metadata,
        deduplicate: false,
      })
      .catch((error: unknown) => {
        // Only this endpoint finishes validation before allocation. A
        // multipart hook can fail validation after the file was stored.
        if (
          error instanceof ProviderError &&
          error.status === 400 &&
          error.code === "VALIDATION_ERROR"
        )
          throw new ActionApplyError(
            "EmDash rejected the upload request. Check the site's upload limit, filename and MIME type.",
          );
        uploadRefusal(error);
      });
    const id = seg(target.mediaId);
    await api.uploadTarget(target, bytes);
    const confirmed = await api.send("POST", "media/" + id + "/confirm", { size: bytes.length });
    const item = record(confirmed);
    if (item.id !== target.mediaId || item.size !== bytes.length)
      throw new Error("The confirmed file did not match this upload.");
    return confirmed;
  }
  const data = new FormData();
  data.set("file", new Blob([Uint8Array.from(bytes)], { type: contentType }), filename);
  for (const [k, v] of Object.entries(metadata)) if (v !== undefined) data.set(k, String(v));
  if (needsNewAsset) data.set("deduplicate", "false");
  const d = await api.send("POST", "media", data).catch((error: unknown) => {
    // EmDash rejects the multipart length or file size before storing any bytes.
    if (
      error instanceof ProviderError &&
      error.status === 413 &&
      error.code === "PAYLOAD_TOO_LARGE"
    )
      throw new ActionApplyError(
        "EmDash rejected the upload size. Use a smaller file or raise the site's upload limit to include multipart overhead.",
      );
    uploadRefusal(error);
  });
  if (folderId && record(d).folderId !== folderId)
    throw new Error("The site did not store the upload in this folder.");
  return d;
}

export async function checkTermParent(
  api: Source,
  r: Ref,
  method: string,
  args: Data,
  pending: Change[] = [],
) {
  if (r.kind !== "Taxonomy" || !setsTermParent(method, args)) return;
  if (!(await effectiveTermChanges(api, r, pending, "parent")).hierarchical)
    throw new ActionApplyError(
      "This taxonomy is flat. Enable hierarchy before assigning a parent, or pass null to detach a term.",
    );
}

async function requireTermRoute(api: Source, r: Ref, term: Data) {
  const target = await selectedTermRoute(api, str(r.id), term);
  if (!target)
    throw new ActionApplyError(
      "This URL no longer selects the requested term. Reopen the term before editing it.",
    );
  return target;
}

export async function checkTermDeletion(api: Source, r: Ref, id: unknown, pending: Change[] = []) {
  const terms = temporary(r.id) ? new Map<string, Data>() : await termInventory(api, str(r.id));
  const { changes } = await effectiveTermChanges(api, r, pending, "delete");
  const preview = await termPreview(api, terms, changes);
  const issue = preview.deletionIssue(str(id));
  if (issue === "children")
    throw new ActionApplyError(
      "Move or remove child terms in every locale before deleting this term.",
    );
  if (issue) throw new ActionApplyError("The term is unavailable in this taxonomy.");
  const term = terms.get(str(id));
  if (term) return requireTermRoute(api, r, term);
}

function fieldEditNeedsReview(field: Data, patch: Data) {
  if (fieldMigrationNeeded(field, patch))
    throw new ActionApplyError("This change requires a manual content migration in EmDash.");
  const update = fieldUpdate(field, patch);
  if (!update)
    throw new ActionApplyError(
      "A reference cannot change its target collection or relation identity directly. Use targetCollection alone to bind a legacy reference.",
    );
  // Rule 1. Backfill merges translations, ignores unresolved targets and
  // can drop live links. Removing the last searchable field also disables search.
  return bindsReference(field, patch) || (update.searchable === false && field.searchable === true);
}

function targetsTaxonomy(r: Ref, method: string) {
  return r.kind === "Taxonomy" && ["delete", "update", "createTerm"].includes(method);
}

// Definition GET falls back to a different locale if the selected one
// disappears. A PUT addresses the exact locale and must use its labels.
async function taxonomyTarget(api: Source, r: Ref, method: string, args: Data, rowId?: string) {
  const patch = method === "update" ? obj(args.patch) : undefined;
  const path = "taxonomies/" + seg(r.id);
  const data = await currentRow(patch ? api.get(path, { locale: patch.locale }) : api.get(path));
  if (!data) throw new ActionApplyError("The taxonomy is missing. Select it again.");
  const saved = record(data);
  if (rowId && rowId !== saved.id)
    throw new ActionApplyError(
      "The taxonomy definition changed. Read its translations and select it again.",
    );
  if (patch && saved.locale !== patch.locale)
    throw new ActionApplyError(
      "The taxonomy locale is unavailable. Read its translations and select it again.",
    );
  if (patch) {
    // Detail lookup also matches legacy spellings that the normalized
    // PUT filter can no longer reach.
    const target = await taxonomyChecks(api).variant(str(r.id), str(patch.locale));
    if (!target || target.id !== saved.id || taxonomyGroup(target) !== taxonomyGroup(saved))
      throw new ActionApplyError(
        "This taxonomy definition can't be edited through this locale. Read its translations and select a writable variant.",
      );
  }
  return saved;
}

/** Rule 1. Clearing a localized label removes saved content. */
export function clearsTaxonomyLabel(patch: Data, saved?: Data) {
  return clearedKeys(patch, ["label", "labelSingular"]).some((key) => !saved || !!saved[key]);
}

/** Menu and taxonomy translations share a name. Only their labels vary. */
export async function checkTranslationSource(
  api: Source,
  r: Ref,
  method: string,
  a: Data,
  pending: Change[] = [],
) {
  const menu = r.kind === "Layout" && method === "createMenu";
  if (!menu && !(r.kind === "Taxonomies" && method === "create")) return;
  const input = obj(a.input);
  const id = input.translationOf;
  if (!menu) await requireTaxonomyDestinations(api, input);
  const explicit = !menu && (input.hierarchical !== undefined || input.collections !== undefined);
  if (id === undefined) {
    if (!menu) await requireFreeTaxonomyLocale(api, input, pending);
    if (explicit) await pendingTaxonomy(api, input, pending);
    return;
  }
  let original: Data | undefined;
  if (temporary(id)) {
    const create = pending.find(
      (change) => change.key === id && change.ref.kind === r.kind && change.method === method,
    );
    if (create) {
      original = obj(create.args.input);
      if (!menu) await requireTaxonomyDestinations(api, original);
    }
  } else {
    const path = menu ? "menus" : "taxonomies";
    const { items } = await collectRows(
      (cursor) => api.get(path, cursor ? { cursor } : undefined),
      menu ? "items" : "taxonomies",
    );
    original = items.find((row) => row.id === id);
  }
  if (!original)
    throw new ActionApplyError(
      "The translation source is missing. Select a saved variant or a creation from this chat.",
    );
  if (original.name !== input.name)
    throw new ActionApplyError(
      "Use the same name as the translation source and localize the label.",
    );
  if (menu) return;
  const group = temporary(id) ? undefined : taxonomyGroup(original);
  for (const change of pending) {
    if (change.ref.kind !== "Taxonomy" || change.method !== "delete") continue;
    // Deletion removes every variant. A provisional definition has no
    // saved family ID yet, but EmDash groups all locales with the same name.
    const key = change.ref.id;
    const creation = temporary(key)
      ? pending.find((x) => x.key === key && x.ref.kind === "Taxonomies" && x.method === "create")
          ?.args.input
      : undefined;
    if (
      group && change.targetId
        ? group === change.targetId
        : key === id || key === input.name || (creation && obj(creation).name === input.name)
    )
      throw new ActionApplyError(
        "The translation source has a pending taxonomy deletion. Wait for the decision before translating it.",
      );
  }
  await requireFreeTaxonomyLocale(api, input, pending);
  if (explicit)
    await pendingTaxonomy(api, input, pending, undefined, temporary(id) ? undefined : original);
  return group;
}

/** Rule 1. Clearing saved copy, keywords or a preview removes content. */
export function sectionRemovals(saved: Data, patch: Data) {
  const removed: string[] = [];
  for (const key of ["title", "description"]) {
    const next = patch[key];
    if (saved[key] && (next === null || (typeof next === "string" && !next.trim())))
      removed.push(key);
  }
  // EmDash accepts even a nonexistent media ID. A layout grant cannot
  // verify the replacement and the selection can disappear before apply.
  if (patch.previewMediaId !== undefined && (saved.previewUrl || saved.previewMediaId))
    removed.push("preview image");
  const keywords = patch.keywords;
  if (
    Array.isArray(keywords) &&
    Array.isArray(saved.keywords) &&
    saved.keywords.some((keyword) => !keywords.includes(keyword))
  )
    removed.push("keywords");
  return removed;
}

function layoutChild(r: Ref) {
  return r.kind === "Menu" || r.kind === "Section" || r.kind === "WidgetArea";
}

/** The same ID can represent a later trip through Trash. */
export async function requireTrashVersion(
  api: Source,
  ref: Ref,
  expected: unknown,
  hint?: TrashPage,
) {
  const item = await trashEntry(api, str(ref.collection), str(ref.id), hint);
  if (typeof expected !== "string" || !expected || item?.deletedAt !== expected)
    throw new ActionApplyError(
      "The Trash entry changed or is missing. Review listTrash() again and pass the selected deletedAt.",
    );
}

async function requireWidgetsVersion(api: Source, layout: Data, expected: unknown) {
  if (typeof expected !== "string" || !expected || (await widgetsVersion(api, layout)) !== expected)
    throw new ActionApplyError(
      "The widgets changed or their version is missing. Read the area and submit its current widgetsVersion for fresh approval.",
    );
}

async function layoutRow(api: Source, r: Ref, method: string) {
  const name = seg(r.id);
  if (r.kind === "Menu") {
    const menu = await api.get("menus/" + name, { locale: r.locale });
    if (menu.locale !== r.locale)
      throw new ActionApplyError("The menu locale changed. Select it again.");
    return menu;
  }
  const section = r.kind === "Section";
  const row = record(await api.get((section ? "sections/" : "widget-areas/") + name));
  if (section && method === "delete" && !canDeleteSection(row))
    throw new ActionApplyError(
      "Theme sections cannot be deleted. Save a user copy first and delete that copy.",
    );
  return row;
}

export async function requireMenuTool(api: Source) {
  if (!(await supports(api, "menu_set_items", true)))
    throw new ActionApplyError(
      "Replacing all menu items requires the EmDash MCP menu_set_items tool. Enable MCP or edit individual links.",
    );
}

export function requireMenuOrder(members: Data[], items: unknown) {
  if (!validMenuOrder(members, rows(items)))
    throw new ActionApplyError(
      "A menu position is invalid, an item or parent is missing, or the order creates a cycle. Read the menu and submit a new order.",
    );
}

export function requireMenuSpace(members: Data[], parentId: unknown) {
  if (parentId != null && !members.some((item) => item.id === parentId))
    throw new ActionApplyError("The menu parent is missing. Read the menu again.");
  if (nextMenuPosition(members, parentId) === undefined)
    throw new ActionApplyError(
      "Reorder this parent's menu items to leave room for another position.",
    );
}

export function requireWidgetOrder(area: Data, ids: unknown) {
  if (!orderedWidgets(rows(area.widgets), ids))
    throw new ActionApplyError("Read the widget area and provide every widget ID exactly once.");
}

function checkMembers(items: Data[], ids: unknown[]) {
  for (const id of ids)
    if (id !== null && id !== undefined && !items.some((item) => item.id === id))
      throw new ActionApplyError("The item is outside this resource. Read it again.");
}

async function selectedRevision(api: Source, r: Ref, id: unknown) {
  // A single snapshot may fit even when a page of history does not.
  try {
    const data = await currentRow(api.get("revisions/" + seg(id)));
    const revision = data && obj(data.item);
    if (
      !revision ||
      revision.id !== id ||
      revision.entryId !== r.id ||
      revision.collection !== r.collection
    )
      throw new ActionApplyError("Choose a saved revision of this entry and collection.");
    return revision;
  } catch (error) {
    if (error instanceof ResponseTooLargeError)
      throw new ActionApplyError(
        "This revision exceeds the 2 MiB response limit. Review it in EmDash.",
      );
    throw error;
  }
}

// The comparison's live side contains raw translation groups, including
// links hidden from ordinary entry reads. The draft side merges overrides.
async function restoreState(api: Source, r: Ref, selected: Data) {
  const historical = obj(obj(selected.data)._references ?? {});
  const fields = Object.keys(historical).toSorted();
  const incomplete =
    "EmDash did not expose the restore mode and all live links for this revision. Restore it in EmDash.";
  try {
    const schema = record(await api.get(modelPath(r.collection)));
    if (!Array.isArray(schema.supports)) throw new ActionApplyError(incomplete);
    if (schema.supports.includes("revisions")) return "draft";
    if (!fields.length) return "live";
    const { live } = await api.get(entryPath(r) + "/compare");
    const links = obj(obj(live ?? {})._references ?? {});
    const baseline = fields.map((field) => {
      const groups = links[field];
      if (
        !Object.hasOwn(links, field) ||
        !Array.isArray(groups) ||
        groups.some((id) => typeof id !== "string" || !id)
      )
        throw new ActionApplyError(incomplete);
      return [field, groups, historical[field]];
    });
    return digest(baseline);
  } catch (error) {
    if (error instanceof ProviderError && [403, 404].includes(error.status))
      throw new ActionApplyError(incomplete);
    throw error;
  }
}

/** Rule 1. The field fingerprint does not cover editor-facing metadata. */
export function removesBlockMetadata(saved: Data, patch: Data) {
  return clearedKeys(patch, ["description", "icon", "category"]).some((key) => !!saved[key]);
}

// EmDash checks only the active fingerprint on either write. An inactive
// version may have been edited in place between two changes of active version.
async function blockTarget(api: Source, r: Ref, method: string, args: Data) {
  const data = await currentRow(api.get("schema/block-types/" + seg(r.id)));
  if (!data) throw new ActionApplyError("The block is missing. Read the schema again.");
  const row = record(data);
  const block = blockDetails(row);
  if ((r.pin && row.id !== r.pin) || block.fingerprint !== args.expectedFingerprint)
    throw new ActionApplyError("The active block changed. Read the block again.");
  const targetId = str(row.id);
  if (method !== "activate")
    return { targetId, removesMetadata: removesBlockMetadata(row, obj(args.patch)) };
  const version = block.versions.find((v) => v.version === args.version);
  if (!version?.fingerprint)
    throw new ActionApplyError("The target version is missing. Read the block again.");
  return { targetId, targetFingerprint: str(version.fingerprint) };
}

// Only the live entry lookup can establish that the target disappeared.
// A missing schema or a failed response after dispatch has different semantics.
async function savedEntryForApply(api: Source, r: Ref) {
  try {
    return await entry(api, r);
  } catch (error) {
    if (
      error instanceof ProviderError &&
      error.status === 404 &&
      (error.code === "NOT_FOUND" || error.code === "COLLECTION_NOT_FOUND")
    )
      throw new ActionApplyError(
        "The entry or collection is missing. Check Trash, reopen the entry and submit a new change.",
      );
    throw error;
  }
}

export async function sendChange(
  api: Source,
  grant: Grant,
  change: Change,
  bytes?: Uint8Array,
  check: EditCheck = {},
): Promise<Data> {
  const { ref: r, method, args: a, review } = change;
  if (r.kind === "Asset" && method === "replaceImage") requireReplacementGrant(grant);
  requireWriteAccess(r, method, a);
  checkContentKeys(r, method, a);
  if (targetsCollectionModel(r, method) && change.targetId) {
    const current = check.savedCollection ?? (await collectionForEdit(api, str(r.id), {}));
    if (current.id !== change.targetId)
      throw new ActionApplyError(
        "The collection was replaced. Reopen the model and submit this edit again.",
      );
    check.savedCollection = current;
  }
  const path = () => entryPath(r),
    id = () => seg(r.id);
  const argId = () => seg(a.id);
  const locale = { locale: r.locale };
  const options = obj(a.options ?? {}),
    input = obj(a.input ?? {}),
    patch = obj(a.patch ?? {});
  const file = () => {
    if (!bytes) throw new Error("Missing queued file.");
    return bytes;
  };
  const post = (target: string, body: Data = {}, params?: Data) =>
    api.send("POST", target, body, params);
  const put = (target: string, body: Data, params?: Data) => api.send("PUT", target, body, params);
  const del = (target: string, params?: Data) => api.send("DELETE", target, undefined, params);
  const tool = (name: string, body: Data) => api.tool(name, body, true);
  const threads = () => path() + "/threads";
  const thread = () => threads() + "/" + id();
  const fields = () => modelPath(r.id) + "/fields";
  const block = () => "schema/block-types/" + id();
  const taxonomy = () => "taxonomies/" + id();
  const menu = () => "menus/" + id();
  const area = () => "widget-areas/" + id();
  const imp = () => transfer + "imports/" + id();
  const op = r.kind + "." + method;
  const content = (name: string, params: Data, rest: () => Promise<Data>) =>
    route(api, "content_" + name, { collection: r.collection, id: r.id, ...params }, rest, true);
  await ensureParent(api, r);
  await checkTermParent(api, r, method, a);
  const sourceGroup = await checkTranslationSource(api, r, method, a);
  if (
    r.kind === "Taxonomies" &&
    method === "create" &&
    change.targetId &&
    change.targetId !== sourceGroup
  )
    throw new ActionApplyError("The taxonomy translation source changed. Select the family again.");
  if (r.kind === "Menu" && method === "replaceItems") await requireMenuTool(api);
  let layout: Data | undefined;
  if (layoutChild(r)) {
    try {
      layout = await currentRow(layoutRow(api, r, method));
    } catch (error) {
      if (r.kind === "Menu" && error instanceof ResponseTooLargeError)
        throw new ActionApplyError(
          "The saved menu is too large to verify. Review its links in EmDash before editing it.",
        );
      throw error;
    }
    if (!change.targetId || layout?.id !== change.targetId)
      throw new ActionApplyError("The layout resource changed. Select it again before editing it.");
    if (r.kind === "WidgetArea" && method === "delete")
      await requireWidgetsVersion(api, layout, a.expectedWidgetsVersion);
    if (
      r.kind === "Section" &&
      method === "update" &&
      patch.content !== undefined &&
      (await sectionFingerprint(layout.content)) !== change.sectionBaseline
    )
      throw new ActionApplyError(
        "The section blocks changed. Read the section and review the replacement again.",
      );
    if (
      r.kind === "Section" &&
      method === "update" &&
      change.auto &&
      sectionRemovals(layout, patch).length
    )
      throw new ActionApplyError("Removing saved section content requires manual review.");
  }
  if (targetsTaxonomy(r, method)) {
    if (method === "update") await requireTaxonomyDestinations(api, patch);
    const saved = await taxonomyTarget(api, r, method, a, change.taxonomyRowId);
    if (taxonomyGroup(saved) !== change.targetId)
      throw new ActionApplyError(
        "The taxonomy family changed. Select it again and submit a new change.",
      );
    if (
      method === "update" &&
      patch.collections !== undefined &&
      !matchesTaxonomyCollections(saved, change.previousTaxonomyCollections)
    )
      throw new ActionApplyError(
        "The visible taxonomy collections changed. Reread the definition and review the replacement again.",
      );
    if (change.auto && method === "update" && clearsTaxonomyLabel(patch, saved))
      throw new ActionApplyError(
        "Clearing a saved taxonomy label requires manual review. Submit it again.",
      );
  }
  if (r.kind === "Asset" && method !== "replaceImage") await asset(api, r);
  if (layout && r.kind === "Menu" && method !== "rename") {
    if (
      changesAllMenuItems(method) &&
      (await menuFingerprint(layout.items)) !== change.menuBaseline
    )
      throw new ActionApplyError(
        "The destination menu items changed. Read the menu and submit a new request for review.",
      );
    const members = rows(layout.items);
    if (method === "addItem") requireMenuSpace(members, a.parentId);
    else checkMembers(members, [a.parentId, a.id]);
    if (method === "deleteItem" && !(await matchesMenuSubtree(members, change)))
      throw new ActionApplyError(
        "The menu subtree changed. Read the menu and review the deletion again.",
      );
    if (method === "reorder") requireMenuOrder(members, a.items);
    if (method === "replaceItems" && rows(a.items).some((item) => item.parentId != null))
      throw new ActionApplyError("Review this nested menu again before replacing its items.");
  }
  if (layout && r.kind === "WidgetArea" && (a.id || a.ids)) {
    if (method === "reorder") requireWidgetOrder(layout, a.ids);
    else checkMembers(rows(layout.widgets), [a.id]);
  }
  if (r.kind === "TrashedEntry") {
    if (method === "deletePermanently")
      await requireTrashVersion(api, r, a.expectedDeletedAt, change.trashPage);
    else if (!(await trashEntry(api, str(r.collection), str(r.id), change.trashPage)))
      throw new ActionApplyError("The selected entry is no longer in trash.");
  }
  switch (op) {
    case "Collection.createDraft":
    case "Collection.createTranslation": {
      const translation = method === "createTranslation";
      if (translation)
        await savedEntryForApply(api, { kind: "Entry", collection: r.id, id: str(a.entryId) });
      const body = {
        ...pick(input, "slug locale createdAt publishedAt"),
        ...(translation ? { translationOf: a.entryId } : pick(input, "references taxonomies")),
        ...(input.bylines !== undefined && { bylines: credits(input.bylines) }),
        ...(input.seo !== undefined && { seo: seo(input.seo) }),
        data: input.fields,
        status: "draft",
      };
      if (check.contentToolFields)
        return tool("content_create", { ...body, data: check.contentToolFields, collection: r.id });
      return post(collectionPath(r.id), body);
    }
    case "Collection.duplicate": {
      const source = { kind: "Entry" as const, collection: r.id, id: str(a.entryId) };
      await savedEntryForApply(api, source);
      return route(
        api,
        "content_duplicate",
        { collection: r.id, id: a.entryId },
        () => post(entryPath(source) + "/duplicate"),
        true,
      );
    }
    case "Entry.update": {
      const body = edits(a);
      if (check.contentToolFields)
        return tool("content_update", {
          ...body,
          data: check.contentToolFields,
          collection: r.collection,
          id: r.id,
        });
      return put(path(), body);
    }
    case "Entry.publish":
      return content("publish", { _rev: a.revision, publishedAt: options.publishedAt }, () =>
        post(path() + "/publish", { _rev: a.revision, publishedAt: options.publishedAt }),
      );
    case "Entry.unpublish":
      return content("unpublish", { _rev: a.revision }, () =>
        post(path() + "/unpublish", { _rev: a.revision }),
      );
    case "Entry.schedule": {
      const useMcp = await supports(api, "content_schedule");
      // Discovery can outlast a near-term schedule.
      requireFutureSchedule(a.at);
      const body = { _rev: a.revision, scheduledAt: a.at };
      return useMcp
        ? tool("content_schedule", { collection: r.collection, id: r.id, ...body })
        : post(path() + "/schedule", body);
    }
    case "Entry.unschedule": {
      // DELETE has no precondition. Compare the approved time immediately before dispatch.
      const { item, revision } = await savedEntryForApply(api, r);
      if (!revision || !change.cancelScheduledAt || item.scheduledAt !== change.cancelScheduledAt)
        throw new ActionApplyError(
          "The publication schedule changed. Review the cancellation again.",
        );
      return del(path() + "/schedule");
    }
    case "Entry.discardDraft":
      return content("discard_draft", { _rev: a.revision }, () =>
        post(path() + "/discard-draft", { _rev: a.revision }),
      );
    case "Entry.trash":
      return del(path());
    case "TrashedEntry.restore":
      return post(path() + "/restore");
    case "TrashedEntry.deletePermanently":
      return del(path() + "/permanent");
    case "Entry.restoreRevision": {
      const useMcp = await supports(api, "revision_restore");
      const selected = await selectedRevision(api, r, a.revisionId);
      const state = await restoreState(api, r, selected);
      if (state !== change.restoreState)
        throw new ActionApplyError(
          state === "draft" || change.restoreState === "draft" || !change.restoreState
            ? "The collection's restore mode changed. Review this revision again before restoring."
            : "The live reference selection changed. Review the links before restoring this revision.",
        );
      // revision_restore has no current-revision precondition. Check after
      // reading history to minimize the gap before the provider's write.
      const { item, revision } = await savedEntryForApply(api, r);
      if ((item.scheduledAt ?? undefined) !== change.restoreScheduledAt)
        throw new ActionApplyError("The publication schedule changed. Review the restore again.");
      if (!change.restoreBaseline || revision !== change.restoreBaseline)
        throw new ActionApplyError(
          "The entry changed before the restore. Read it again and review the new draft.",
        );
      return useMcp
        ? tool("revision_restore", { revisionId: a.revisionId })
        : post("revisions/" + seg(a.revisionId) + "/restore", {});
    }
    case "Entry.setTerms":
      return post(path() + "/terms/" + seg(a.taxonomy), {
        termIds: a.termIds,
        expected: a.expectedTermIds,
      });
    case "Entry.acquireLock": {
      const lock = await post(path() + "/lock", {
        takeover: options.takeover,
        token: change.lease,
      });
      if (lock.heldByCaller !== true)
        throw new ActionApplyError(
          "The edit lock was not acquired. Check lockStatus() before editing.",
        );
      return lock;
    }
    case "Entry.releaseLock": {
      const result = await del(path() + "/lock", { token: change.lease });
      if (result.released !== true)
        throw new ActionApplyError(
          "The edit lock was not released. This chat has no matching active lease.",
        );
      return result;
    }
    case "Entry.postComment":
      return post(
        "comments/" + seg(r.collection) + "/" + id(),
        pick(input, "body authorName authorEmail parentId"),
      );
    case "Discussion.start":
      return post(threads(), {
        body: a.body,
        anchor: anchor(options.anchor ?? { type: "entry" }),
        _rev: a.revision ?? options.revision,
      });
    case "Discussion.updateAnchors": {
      const anchors = rows(a.changes).map((x) => ({
        threadId: x.threadId,
        anchor: anchor(x.anchor),
        anchorState: x.state,
      }));
      const result = await api.send("PATCH", threads() + "/anchors", { _rev: a.revision, anchors });
      const count = result.updated;
      if (count === anchors.length) return result;
      const next = "Reread the discussion before retrying.";
      if (count === 0) throw new ActionApplyError("EmDash updated no discussion anchors. " + next);
      // The entry revision cannot pin thread membership. EmDash skips missing
      // threads and does not identify which writes succeeded.
      throw new ActionOutcomeUnknownError(
        (typeof count === "number" && Number.isInteger(count) && count > 0 && count < anchors.length
          ? "EmDash updated " + count + " of " + anchors.length + " discussion anchors. "
          : "EmDash did not confirm how many discussion anchors changed. ") + next,
      );
    }
    case "Thread.reply":
      return post(thread() + "/comments", { body: a.body });
    case "Thread.editComment":
      return api.send("PATCH", thread() + "/comments/" + argId(), { body: a.body });
    case "Thread.deleteComment":
      return del(thread() + "/comments/" + argId());
    case "Thread.setStatus":
      return api.send("PATCH", thread(), { status: a.status });
    case "Thread.delete":
      return del(thread());
    case "Schema.createCollection":
      return post("schema/collections", { ...options, slug: a.slug });
    case "Schema.reorderCollections":
      return post("schema/collections/reorder", { slugs: a.slugs });
    case "Schema.registerOrphan":
      return post("schema/orphans/" + seg(a.slug), options);
    case "Schema.createBlockType":
      return post("schema/block-types", { ...obj(a.definition), slug: a.slug });
    case "CollectionModel.update": {
      const settings = obj(a.settings);
      if (settings.admin === undefined) return put(modelPath(r.id), settings);
      const saved = check.savedCollection ?? (await collectionForEdit(api, str(r.id), settings));
      if (
        collectionColumns(settings) &&
        (saved.id !== change.targetId ||
          JSON.stringify(collectionColumns(saved) ?? null) !==
            JSON.stringify(change.previousColumns))
      )
        throw new ActionApplyError(
          "The collection or its list columns changed. Review the current columns before replacing them.",
        );
      const merged = collectionUpdate(saved, settings);
      validateColumns(obj(merged.admin).listColumns);
      return put(modelPath(r.id), merged);
    }
    case "Schema.deleteCollection": {
      const current = await collectionDeletion(api, str(a.slug));
      if (!matchesCollectionDeletion(current, a))
        throw new ActionApplyError(
          "The collection, relations or linked fields changed. Review the deletion again.",
        );
      return del(modelPath(a.slug));
    }
    case "CollectionModel.addField":
      return post(fields(), obj(a.field));
    case "CollectionModel.updateField":
    case "CollectionModel.deleteField": {
      const { path: fieldPath, id: fieldId, field } = await fieldTarget(api, r.id, a.slug);
      if (fieldId !== change.targetId)
        throw new ActionApplyError(
          "The field changed. Review the current field and submit a new change.",
        );
      if (method === "deleteField") return del(fieldPath);
      if (fieldEditNeedsReview(field, patch) && change.auto)
        throw new ActionApplyError(
          "Binding a reference or removing a field from search requires manual review.",
        );
      if (bindsReference(field, patch) !== !!change.bindsReference)
        throw new ActionApplyError("The reference binding changed. Review the field again.");
      return put(fieldPath, patch);
    }
    case "CollectionModel.reorderFields":
      return post(fields() + "/reorder", { fieldSlugs: a.slugs });
    case "BlockType.update":
    case "BlockType.activate": {
      const target = await blockTarget(api, r, method, a);
      if (
        target.targetId !== change.targetId ||
        target.targetFingerprint !== change.targetFingerprint
      )
        throw new ActionApplyError(
          "The target block changed. Review the block again before resubmitting.",
        );
      if (change.auto && target.removesMetadata)
        throw new ActionApplyError("Removing saved block metadata requires manual review.");
      const guard = { expectedFingerprint: a.expectedFingerprint };
      return method === "update"
        ? put(block(), { ...patch, ...guard })
        : post(block() + "/versions/" + seg(String(a.version)) + "/activate", guard);
    }
    case "MediaFolder.upload":
    case "MediaLibrary.upload":
      return upload(api, r, a, file());
    case "MediaLibrary.move":
      return put("media/" + argId(), { folderId: a.folderId });
    case "MediaLibrary.createFolder":
      return post("media/folders", { name: requireFolderName(a.name) });
    case "MediaFolder.rename":
      return put("media/folders/" + id(), { name: requireFolderName(a.name) });
    case "MediaFolder.delete":
      return del("media/folders/" + id());
    case "Asset.update":
      return put("media/" + id(), pick(obj(a.changes), assetChangeKeys));
    case "Asset.replaceImage": {
      const replacement = file();
      requireReplacementBytes(a, replacement);
      const saved = await asset(api, r);
      requireReplacementImage(a, saved.mimeType, saved.status);
      await requireCurrentImage(api, saved, a.expectedVersion);
      if (
        !change.previousImageDigest ||
        (await storedImageDigest(api, saved)) !== change.previousImageDigest
      )
        throw new ActionApplyError(
          "The stored image bytes changed. Review the current image before replacing it.",
        );
      const info = obj(a.file),
        dims = obj(a.dimensions);
      const body = new FormData();
      body.set(
        "file",
        new Blob([Uint8Array.from(replacement)], { type: imageMime(info.contentType) }),
        str(info.filename),
      );
      body.set("width", String(dims.width));
      body.set("height", String(dims.height));
      await requireMediaEditor(api);
      await requireExclusiveImage(api, saved);
      return api.send("PUT", "media/" + id() + "/replace", body);
    }
    case "Asset.delete":
      return del("media/" + id());
    case "Bylines.create":
      return tool("byline_create", input);
    case "Byline.update":
      if (patch.slug !== undefined) {
        const saved = assertId(record(await api.tool("byline_get", { id: r.id })), r.id);
        if (!bylineUrlMatches(change, saved))
          throw new ActionApplyError(
            "The saved byline URL changed. Read the byline and submit a new edit.",
          );
      }
      return tool("byline_update", { ...patch, id: r.id });
    case "Bylines.delete":
      return tool("byline_delete", { id: str(a.id) });
    case "Taxonomies.create":
      return post("taxonomies", input);
    case "Taxonomy.update": {
      const { locale: targetLocale, ...body } = patch;
      return put(taxonomy(), body, { locale: targetLocale });
    }
    case "Taxonomy.delete":
      return del(taxonomy());
    case "Taxonomy.createTerm": {
      const issue = termInputIssue(input);
      if (issue) throw new ActionApplyError(issue);
      if (input.parentId) await memberTerm(api, str(r.id), input.parentId);
      if (input.translationOf) await memberTerm(api, str(r.id), input.translationOf);
      return post(taxonomy() + "/terms", input);
    }
    case "Taxonomy.deleteTerm": {
      const target = await checkTermDeletion(api, r, a.id);
      if (!target)
        throw new ActionApplyError("Wait for EmDash to save the term before deleting it.");
      return del(target.resource, target.query);
    }
    case "Taxonomy.updateTerm": {
      const issue = termInputIssue(patch);
      if (issue) throw new ActionApplyError(issue);
      if (patch.parentId) await memberTerm(api, str(r.id), patch.parentId);
      const term = await memberTerm(api, str(r.id), a.id);
      if (patch.slug !== undefined && !termUrlMatches(change, term))
        throw new ActionApplyError(
          "The saved term URL changed. Read the term again and submit a new rename for review.",
        );
      if (change.auto && termEditNeedsReview(patch, term))
        throw new ActionApplyError(
          "Changing the term slug or clearing its description requires manual review.",
        );
      const { resource, query } = await requireTermRoute(api, r, term);
      return put(resource, patch, query);
    }
    case "Taxonomy.reorderTerms":
      return post(
        taxonomy() + "/reorder",
        { ids: a.termIds, parentId: a.parentId },
        { locale: a.locale },
      );
    case "Layout.createMenu":
      return post("menus", input);
    case "Layout.createSection": {
      // Older pending actions may still contain the update-only null.
      const body = { ...input };
      if (body.previewMediaId === null) delete body.previewMediaId;
      return post("sections", body);
    }
    case "Layout.createWidgetArea":
      return post("widget-areas", input);
    case "Menu.rename":
      return put(menu(), { label: a.label }, locale);
    case "Menu.addItem":
      return post(menu() + "/items", { ...menuItem(obj(a.item)), parentId: a.parentId }, locale);
    case "Menu.updateItem":
      return put(menu() + "/items/" + argId(), menuItem(patch), locale);
    case "Menu.deleteItem":
      return del(menu() + "/items/" + argId(), locale);
    case "Menu.reorder":
      return post(
        menu() + "/reorder",
        { items: rows(a.items).map((item) => pick(item, "id parentId sortOrder")) },
        locale,
      );
    case "Menu.replaceItems":
      return tool("menu_set_items", {
        name: r.id,
        ...locale,
        items: replacementItems(rows(a.items)).map(menuItem),
      });
    case "Menu.delete":
      return del(menu(), locale);
    case "Section.update":
      return put("sections/" + id(), patch);
    case "Section.delete":
      return del("sections/" + id());
    case "WidgetArea.addWidget":
      return post(area() + "/widgets", obj(a.widget));
    case "WidgetArea.updateWidget":
      return put(area() + "/widgets/" + argId(), patch);
    case "WidgetArea.deleteWidget":
      return del(area() + "/widgets/" + argId());
    case "WidgetArea.reorder":
      return post(area() + "/reorder", { widgetIds: a.ids });
    case "WidgetArea.delete":
      return del(area());
    case "Moderation.setStatus":
      return put("admin/comments/" + argId() + "/status", { status: a.status });
    case "Moderation.bulk":
      return post("admin/comments/bulk", pick(a, "ids action"));
    case "Moderation.delete":
      return del("admin/comments/" + argId());
    case "Administration.updateSettings":
      return post("settings", patch);
    case "Administration.invalidateCache":
      return post("settings/cache/invalidate", obj(a.target));
    case "Redirects.create":
      return post("redirects", obj(a.rule));
    case "Redirects.update":
    case "Redirects.delete": {
      // The REST routes expose no conditional update or delete. Recheck
      // immediately before dispatch, including for an enable-only patch.
      const target = "redirects/" + argId();
      const current = await currentRow(api.get(target));
      const saved = current && record(current);
      if (!saved || saved.id !== a.id || !sameRedirect(saved, change))
        throw new ActionApplyError(
          "The redirect changed or was removed. Read the current rule and submit a fresh decision.",
        );
      return method === "update" ? put(target, patch) : del(target);
    }
    case "Redirects.pruneMissingPages":
      return post("redirects/404s", { olderThan: a.olderThan });
    case "Redirects.clearMissingPages":
      return del("redirects/404s");
    case "Users.update":
      return put("admin/users/" + argId(), { ...patch, role: role(patch.role) });
    case "Users.setEnabled":
      return post("admin/users/" + argId() + (a.enabled ? "/enable" : "/disable"));
    case "Users.addDomain":
      return post("admin/allowed-domains", { domain: a.domain, defaultRole: role(a.defaultRole) });
    case "Users.updateDomain":
    case "Users.deleteDomain": {
      // These routes only accept a name. Recheck the reviewed row as late as possible.
      const domain = str(a.domain);
      const { rules, created } = await signupDomains(api);
      const current = rules.find((rule) => rule.domain === domain);
      if (!current || !sameSignupDomain(current, created.get(domain), change))
        throw new ActionApplyError(
          "The signup rule changed or was removed. Check listDomains() and submit a fresh decision.",
        );
      const domainPath = "admin/allowed-domains/" + seg(domain);
      return method === "deleteDomain"
        ? del(domainPath)
        : api.send("PATCH", domainPath, {
            ...patch,
            defaultRole: role(patch.defaultRole),
          });
    }
    case "Maintenance.configureSearch": {
      const config = obj(a.config);
      return post("search/enable", {
        collection: a.collection,
        ...pick(config, "enabled weights"),
        tokenize: config.tokenizer,
      });
    }
    case "Maintenance.rebuildSearch":
      return post("search/rebuild", { collection: a.collection });
    case "Maintenance.repairMediaUsage":
      return post(usage + "repair", {
        scope: a.collection ? "collection" : "all",
        collection: a.collection,
      });
    case "Maintenance.advanceMediaIndex":
      return post(usage + "progress");
    case "Maintenance.advanceMediaActivation":
      return post(usage + "activation", { writersDrained: options.writersDrained });
    case "Maintenance.retryMediaWork":
      return post(usage + "work/retry", pick(a, "collectionId contentId"));
    case "Maintenance.retryCollectionDeletion":
      return post(usage + "collection-deletions/retry", pick(a, "collectionId"));
    case "Transfers.startExport":
      return transferStep(api, "site_export_start", options, () =>
        post(transfer + "exports", options),
      );
    case "Transfers.createImport":
      return api.send("POST", transfer + "imports", file());
    case "Export.advance":
      return transferStep(api, "site_export_status", { operationId: r.id, advance: true }, () =>
        post(transfer + "exports/" + id() + "/advance"),
      );
    case "Import.uploadFile": {
      const relative = importFilePath(a.path);
      // One page catches common mismatches before sending bytes. Files on
      // later pages and already verified uploads are checked by the exact PUT.
      const page = await api.get(imp() + "/missing", { limit: 100 });
      const wanted = rows(page.items).find((x) => x.path === a.path);
      if (
        wanted &&
        (!change.file || wanted.bytes !== file().length || wanted.sha256 !== change.file.digest)
      )
        throw new ActionApplyError("Import file size or SHA-256 mismatch.");
      // The missing inventory is available even after analysis starts. Check
      // the exact operation just before PUT, on the same REST connection.
      const operation = assertId(record(await api.get(imp())), r.id);
      if (str(operation.state) !== "uploading")
        throw new ActionApplyError(
          "This import is no longer uploading. Check status() before continuing with the import.",
        );
      return api.send("PUT", imp() + "/files/" + relative, file());
    }
    case "Import.analyze":
      return transferStep(
        api,
        "site_import_analyze",
        { operationId: r.id, decisions: a.choices },
        async () => {
          try {
            return await post(imp() + "/analyze", { decisions: a.choices });
          } catch (error) {
            // A successful REST response includes the full saved plan. An
            // oversized body can be reconciled with a bounded status read.
            // Never rerun the step or mistake a failed read for a refusal.
            if (!(error instanceof ResponseTooLargeError)) throw error;
            const saved = await api.get(imp()).catch(() => undefined);
            if (!saved) throw error;
            const current = assertId(record(saved), r.id);
            if (current.state !== "planned" || !current.planDigest) throw error;
            // The POST gave us no digest. Another admin may already have
            // replaced its plan with one that fits. Only a bounded read of
            // the saved plan can confirm that the size warning still applies.
            const oversized = await api.get(imp() + "/plan").then(
              () => false,
              (failure: unknown) => failure instanceof ResponseTooLargeError,
            );
            if (oversized) check.oversizedPlanDigest = str(current.planDigest);
            return saved;
          }
        },
      );
    case "Import.execute":
      await checkImportStart(api, r, a, change.verifiedPlanDigest);
      return transferStep(api, "site_import_start", { operationId: r.id, ...a }, () =>
        post(imp() + "/execute", a),
      );
    case "Import.advance":
      return transferStep(api, "site_import_resume", { operationId: r.id }, () =>
        post(imp() + "/advance"),
      );
    case "Import.cancel":
    case "Import.abandon":
      return post(imp() + "/" + method);
    case "Export.resumeAfterReview":
    case "Import.resumeAfterReview": {
      if (!review) throw new Error("No transfer is awaiting EmDash review.");
      if (r.kind === "Import")
        await checkImportStart(api, r, obj(review.params), review.verifiedPlanDigest);
      return tool(
        r.kind === "Export" ? "site_export_start" : "site_import_start",
        obj(review.params),
      );
    }
    case "PluginTools.call": {
      const name = str(a.name);
      if (!grant.tools || !Object.hasOwn(grant.tools, name))
        throw new Error("This plugin tool was not selected.");
      return api.tool(name, input, true, grant.tools[name]);
    }
    default:
      throw new Error("Unknown EmDash action.");
  }
}

function role(value: unknown) {
  if (value === undefined) return;
  const n = roles.indexOf(str(value));
  if (n < 1) throw new Error("Unknown role.");
  return n * 10;
}
/** The transport choice is recomputed at apply and never persisted in the action. */
export type EditCheck = {
  threadPages?: ThreadPages;
  oversizedPlanDigest?: string;
  preview?: ChangePreview;
  publishesLinks?: boolean;
  assignmentGroup?: string;
  contentToolFields?: Data;
  selectedField?: Data;
  /** Apply-time row, never persisted or copied from the submission preview. */
  savedCollection?: Data;
  /** The same branch-local model the caller sees, only at submission. */
  effectiveCollection?: Data;
  /** Only submission sees pending metadata. Apply always checks the saved asset. */
  assetMetadata?: Data;
  taxonomyEdits?: Change[];
};

/** Check the wire format even when a draft has not been assigned its permanent ID. */
export async function contentTransport(
  api: Source,
  input: Data,
  tool: "content_create" | "content_update",
  model?: Data,
  saved?: Data,
) {
  const fields = obj(input.fields ?? {});
  const { markdown, normalized } = richTextFields(model, fields, saved);
  const restOnly =
    input.references ||
    (tool === "content_create" ? input.createdAt : input.bylines || input.slug === null);
  const hasText =
    markdown.size > 0 ||
    Object.values(fields).some((v) => typeof v === "string" || (!model && Array.isArray(v)));
  // Only Markdown requires MCP conversion. Plain field changes can still
  // use REST if discovery is unavailable.
  if (!restOnly && hasText && (await supports(api, tool, markdown.size > 0))) return normalized;
  if (markdown.size)
    throw new ActionApplyError(
      "Use a Portable Text array for this write. Markdown needs the MCP content tool.",
    );
  return undefined;
}

async function checkImportStart(api: Source, r: Ref, approved: Data, verifiedDigest: unknown) {
  let current;
  try {
    current = await verifiedImportPlan(api, r);
  } catch (error) {
    if (error instanceof ResponseTooLargeError)
      throw new ActionApplyError(
        "The import plan response exceeds Workshop’s limit. Reduce the package and analyze it again.",
      );
    if (
      error instanceof ProviderError &&
      error.status === 403 &&
      error.code === "INSUFFICIENT_SCOPE"
    ) {
      // A token using one-time approval can lack plan read access. Accept
      // only the exact digest already verified to fit. EmDash checks that
      // digest and all stored blockers before consuming an approval.
      if (verifiedDigest && verifiedDigest === approved.planDigest) return;
      throw new ActionApplyError(
        "Cannot verify the import size. Use transfer:analyze access or call execute() with the canonical plan bytes from canonicalPlan() on an authorized binding.",
      );
    }
    throw error;
  }
  if (
    current.planDigest !== approved.planDigest ||
    current.plan.packageDigest !== approved.packageDigest
  )
    throw new ActionApplyError(
      "The import package or plan changed. Read plan() and review the current digests before executing.",
    );
  if (current.blockers.some((blocker) => blocker.code === "plan_too_large"))
    throw new ActionApplyError(
      "The import plan exceeds EmDash’s 8 MiB execution limit. Reduce the package and analyze it again.",
    );
  if (current.blockers.length)
    throw new ActionApplyError(
      "Resolve the blockers returned by plan() before executing the import.",
    );
}

async function transferStep(api: Source, name: string, args: Data, rest: () => Promise<Data>) {
  return route(api, name, args, rest, true);
}

async function checkWithoutSchema(api: Source, r: Ref, item: Data, changes: Data) {
  if (
    item.status !== "draft" ||
    item.scheduledAt ||
    item.liveRevisionId ||
    changes.references ||
    (changes.bylines && (changes.fields || changes.slug !== undefined))
  )
    throw new ActionApplyError(
      "Without schema access, edit only an unscheduled draft without shared references. Save bylines separately.",
    );
  // Slug, bylines and SEO belong to this entry alone.
  if (!changes.fields || item.translationGroup === null) return;
  const group = str(item.translationGroup);
  const data = await api.get(entryPath(r) + "/translations");
  const translations = rows(data.translations);
  const message = "Cannot verify an isolated draft. Use a collection with schema access.";
  if (
    data.translationGroup !== group ||
    translations.length !== 1 ||
    translations[0].id !== item.id
  )
    throw new ActionApplyError(message);
  let cursor: string | undefined;
  for (let page = 0; page < 30; page++) {
    const trash = await sizedPage(api, collectionPath(r.collection) + "/trash", { cursor }, 20);
    if (
      rows(trash.items).some(
        (t) => t.translationGroup === undefined || t.translationGroup === group,
      )
    )
      throw new ActionApplyError(message);
    if (!trash.nextCursor) return;
    cursor = str(trash.nextCursor);
  }
  throw new ActionApplyError(message);
}

function rowIdentity(row: unknown) {
  if (row && typeof row === "object" && !Array.isArray(row)) {
    const id = obj(row)._key;
    if (typeof id === "string" && id) return "key:" + id;
  }
  return JSON.stringify(row);
}

// Rule 1. Supplied blocks replace the whole row. Retaining a key does not
// preserve omitted text, embeds or nested lists. Keyless rows must match
// exactly, including the number of occurrences of duplicate values.
function removesValue(saved: unknown, next: unknown): boolean {
  if (typeof saved === "string" && saved.trim()) return typeof next !== "string" || !next.trim();
  if (saved && typeof saved === "object" && !Array.isArray(saved)) {
    const before = obj(saved);
    const after = next && typeof next === "object" && !Array.isArray(next) ? obj(next) : {};
    // Image and file fields store their attachment identity in an object.
    // A dark variant can independently lose or replace its own attachment.
    if (typeof before.id === "string" && before.id && before.id !== after.id) return true;
    return Object.entries(before).some(
      ([name, value]) =>
        name !== "_type" &&
        name !== "_version" &&
        name !== "_key" &&
        removesValue(value, after[name]),
    );
  }
  if (!Array.isArray(saved)) return saved != null && saved !== "" && next == null;
  if (!saved.length) return false;
  if (!Array.isArray(next) || next.length < saved.length) return true;
  const matches = new Map<string, unknown[]>();
  for (const row of next) {
    const id = rowIdentity(row);
    const bucket = matches.get(id);
    if (bucket) bucket.push(row);
    else matches.set(id, [row]);
  }
  return saved.some((row) => {
    const id = rowIdentity(row);
    const bucket = matches.get(id);
    if (!bucket?.length) return true;
    const retained = bucket.pop();
    return id.startsWith("key:") && removesValue(row, retained);
  });
}

// Rule 1. Look at explicit removals, leaving untouched fields alone.
function clearedKeys(patch: Data, keys: string[]) {
  return keys.filter(
    (key) => patch[key] === null || (typeof patch[key] === "string" && !patch[key].trim()),
  );
}

/**
 * Rule 1 covers removing a description or taking a public archive URL offline.
 * Until a term is saved, assume an explicit slug or removal can replace content.
 */
export function termEditNeedsReview(patch: Data, saved?: Data) {
  return (
    (patch.slug !== undefined && patch.slug !== saved?.slug) ||
    (clearedKeys(patch, ["description"]).length > 0 && (!saved || !!saved.description))
  );
}

/** Rule 1. Clearing saved copy, presentation or a field assignment removes content. */
export function collectionClears(settings: Data) {
  return clearedKeys(settings, [
    "label",
    "labelSingular",
    "description",
    "icon",
    "group",
    "titleField",
    "dateField",
  ]);
}

/** Recheck the saved item, including changes to publication state after submission. */
export async function checkEdit(
  api: Source,
  r: Ref,
  method: string,
  a: Data,
  check: EditCheck = {},
) {
  const { preview } = check;
  requireWriteAccess(r, method, a);
  if (r.kind === "Import" && method === "analyze" && a.choices !== undefined) {
    // An unfinished step can succeed without applying decisions. Recheck at
    // dispatch because execution locks the plan while its state is still planned.
    const operation = await readTransferStatus(api, r);
    if (operation.state !== "planned" || operation.stage === "reserve")
      throw new ActionApplyError(
        "Choices require a planned import before execution. Run analyze() without choices until status() reports planned. Then read plan(), submit analyze({ planDigest, choices }) separately and reread plan() for the new digest.",
      );
    if (
      typeof operation.planDigest !== "string" ||
      !operation.planDigest ||
      operation.planDigest !== a.planDigest
    )
      throw new ActionApplyError(
        "The import plan changed or its digest is missing. Reread plan(), reconcile all choices and submit analyze({ planDigest, choices }) with that digest.",
      );
  }
  if (r.kind === "Import" && method === "advance") {
    // EmDash checks digests before reserving the plan. Only the reserved
    // operation tells us which plan actually won that race.
    const operation = await readTransferStatus(api, r);
    if (!(
      (operation.state === "planned" && operation.stage === "reserve") ||
      operation.state === "running" ||
      operation.state === "verifying"
    ))
      throw new ActionApplyError(
        "Execution is not active. Check status() before advancing the import.",
      );
    if (
      !a.packageDigest ||
      !a.planDigest ||
      operation.packageDigest !== a.packageDigest ||
      operation.planDigest !== a.planDigest
    )
      throw new ActionApplyError(
        "The frozen import differs from the reviewed package or plan. Reread plan() and submit advance({ packageDigest, planDigest }) for fresh approval.",
      );
  }
  if (
    r.kind === "Byline" &&
    r.single &&
    method === "update" &&
    obj(a.patch).customFields !== undefined
  )
    throw new ActionApplyError(
      "Custom fields may affect other translations. Open this credit through Bylines.",
    );
  await ensureParent(api, r);
  if (targetsCollectionModel(r, method)) {
    // A binding follows its slug. An individual edit targets the row that
    // existed when it was queued. Existing-field edits pin the field below.
    const settings = method === "update" ? obj(a.settings) : {};
    const saved = check.effectiveCollection ?? (await collectionForEdit(api, str(r.id), settings));
    if (preview) preview.targetId = str(saved.id);
    else check.savedCollection = saved;
    if (method !== "update") return false;
    const clears = collectionClears(settings);
    const assigning = settings.titleField != null || settings.dateField != null;
    if (assigning) {
      const issue = assignmentIssue(settings, rows(saved.fields ?? []));
      if (issue) throw new ActionApplyError(issue);
    }
    const next = collectionColumns(settings);
    const previous = collectionColumns(saved) ?? null;
    if (settings.admin !== undefined) validateColumns(next ?? previous ?? undefined);
    if (next) {
      if (preview) preview.previousColumns = previous;
      // Rule 1. Reordering or extending the selection preserves all columns.
      if (previous?.some((slug) => !next.includes(slug))) return true;
    }
    return clears.some((key) => !!saved[key]);
  }
  if (
    preview &&
    r.kind === "CollectionModel" &&
    (method === "updateField" || method === "deleteField")
  ) {
    const field = check.selectedField ?? (await fieldTarget(api, r.id, a.slug)).field;
    if (temporary(field.id))
      throw new ActionApplyError(
        "Wait for EmDash to save this field before editing or deleting it.",
      );
    if (field.slug !== a.slug) throw new ActionApplyError("Read the collection fields again.");
    preview.targetId = str(field.id);
    if (method === "updateField") {
      const patch = obj(a.patch);
      if (bindsReference(field, patch)) preview.bindsReference = true;
      return fieldEditNeedsReview(field, patch);
    }
  }
  if (preview && r.kind === "BlockType") {
    const target = await blockTarget(api, r, method, a);
    preview.targetId = target.targetId;
    preview.targetFingerprint = target.targetFingerprint;
    return !!target.removesMetadata;
  }
  if (preview && targetsTaxonomy(r, method)) {
    const saved = await taxonomyTarget(api, r, method, a, preview.taxonomyRowId);
    preview.targetId = taxonomyGroup(saved);
    if (method === "update") {
      preview.taxonomyRowId = str(saved.id);
      const { value: effective, deleted } = await replayTaxonomy(
        api,
        str(r.id),
        saved,
        check.taxonomyEdits ?? [],
      );
      if (deleted)
        throw new ActionApplyError("Wait for the taxonomy deletion decision before editing.");
      if (obj(a.patch).collections !== undefined)
        preview.previousTaxonomyCollections = taxonomyCollections(effective);
      return clearsTaxonomyLabel(obj(a.patch), effective);
    }
  }
  if (preview && layoutChild(r)) {
    const layout = await layoutRow(api, r, method);
    preview.targetId = str(layout.id);
    if (r.kind === "WidgetArea" && method === "delete")
      await requireWidgetsVersion(api, layout, a.expectedWidgetsVersion);
    if (r.kind === "Menu" && changesAllMenuItems(method))
      preview.menuBaseline = await menuFingerprint(layout.items);
  }
  if (r.kind === "Taxonomy" && method === "updateTerm") {
    const patch = obj(a.patch);
    if (!preview && !termEditNeedsReview(patch)) return false;
    const term = await memberTerm(api, str(r.id), a.id);
    if (preview) await requireTermRoute(api, r, term);
    if (preview && patch.slug !== undefined)
      preview.previousTerm = { slug: str(term.slug), locale: str(term.locale) };
    return termEditNeedsReview(patch, term);
  }
  if (r.kind === "Asset") {
    const saved = await asset(api, r);
    if (method === "replaceImage") {
      requireReplacementImage(a, saved.mimeType, saved.status);
      if (preview) {
        await requireCurrentImage(api, saved, a.expectedVersion);
        await requireMediaEditor(api);
        preview.previousImage = pick(saved, "size width height focalX focalY");
        preview.previousImageDigest = await storedImageDigest(api, saved);
        await requireExclusiveImage(api, saved);
      }
    }
    if (method !== "update") return false;
    const changes = obj(a.changes);
    // Protect both saved and projected values. An earlier edit may be
    // rejected before this one applies. Zero is a valid crop coordinate.
    const projected = check.assetMetadata ?? {};
    if (
      changes.focalX === null &&
      changes.focalY === null &&
      (saved.focalX != null ||
        saved.focalY != null ||
        projected.focalX != null ||
        projected.focalY != null)
    )
      return true;
    return clearedKeys(changes, ["alt", "caption"]).some((key) => !!saved[key] || !!projected[key]);
  }
  if (r.kind === "Byline" && method === "update") {
    const patch = obj(a.patch);
    const cleared = clearedKeys(patch, ["bio", "avatarMediaId", "websiteUrl"]);
    if (!cleared.length && patch.userId === undefined && patch.slug === undefined) return false;
    const saved = assertId(record(await api.tool("byline_get", { id: r.id })), r.id);
    // Rule 1. Replacing the profile URL can break links to a public author page.
    if (patch.slug !== undefined) {
      if (preview) preview.previousBylineSlug = str(saved.slug);
      if (patch.slug !== saved.slug) return true;
    }
    // Rule 1. Reassigning a linked user can remove inferred credits on published posts.
    if (saved.userId && patch.userId !== undefined && patch.userId !== saved.userId) return true;
    return cleared.some((key) => !!saved[key]);
  }
  if (r.kind === "Collection" && (method === "createDraft" || method === "createTranslation")) {
    const input = obj(a.input);
    if (
      Object.values(obj(input.fields ?? {})).some((v) => typeof v === "string" || Array.isArray(v))
    ) {
      const model = await entryModel(api, r, true);
      check.contentToolFields = await contentTransport(api, input, "content_create", model);
    }
  }
  if (r.kind !== "Entry" && r.kind !== "Discussion" && r.kind !== "Thread") return false;
  if (method === "unschedule" && !preview) return false;
  if (r.kind === "Thread") {
    if (deletesNote(r, method)) {
      const thread = await discussionThreads(api, r, check.threadPages)(str(r.id));
      if (!thread)
        throw new ActionApplyError(
          "The thread was not found on this entry. Reread the discussion before deleting.",
        );
      if (!(method === "delete" ? thread.removable : thread.removableComments.has(str(a.id))))
        throw new ActionApplyError(
          "The note is missing or you no longer have permission to delete it. Reread the discussion.",
        );
    } else await entry(api, { ...r, kind: "Entry", id: r.entry });
    return false;
  }
  if (r.kind === "Entry" && method === "setTerms") {
    if (r.single) throw new ActionApplyError("Change term assignments through the collection.");
    const item = await assignmentEntry(api, r);
    const group = str(item.translationGroup);
    if (preview) preview.assignmentGroup = group;
    else if (check.assignmentGroup !== group)
      throw new ActionApplyError("The entry's translation group changed. Read terms() again.");
    // Rule 5. Translations omit scheduling details and can hide siblings.
    return true;
  }
  const { item, revision } = await (r.kind === "Entry" && !preview
    ? savedEntryForApply(api, r)
    : entry(api, r));
  if (method === "postComment" && (item.status !== "published" || item.deletedAt != null))
    throw new ActionApplyError("Visitor comments require a published entry outside Trash.");
  if (method === "unschedule" && preview) {
    if (!revision || !item.scheduledAt)
      throw new ActionApplyError(
        "Read the saved entry and confirm its scheduled publication first.",
      );
    preview.cancelScheduledAt = str(item.scheduledAt);
    return true;
  }
  if (a.revision !== undefined && revision !== a.revision)
    throw new ActionApplyError("The entry changed. Read it again before saving.");
  if (r.kind === "Discussion") {
    await checkSavedAttachments(
      api,
      r,
      method,
      a,
      item,
      discussionChecks(api, r, check.threadPages),
    );
    return false;
  }
  if (!["update", "publish", "schedule", "restoreRevision"].includes(method)) return false;
  const changes = obj(a.changes ?? {});
  let live = !!item.scheduledAt || item.status === "scheduled";
  const savedSeo = obj(item.seo ?? {});
  let removesContent = clearedKeys(obj(changes.seo ?? {}), [
    "title",
    "description",
    "image",
    "canonical",
  ]).some((key) => !!savedSeo[key]);
  let writesGroup = false;
  if (method === "update") {
    if (bylineConflict(item, changes))
      throw new ActionApplyError("The bylines changed. Read the entry again before saving.");
    const model = await entryModel(api, r, true);
    const saved = obj(item.data ?? {});
    check.contentToolFields = await contentTransport(api, changes, "content_update", model, saved);
    if (!model) {
      await checkWithoutSchema(api, r, item, changes);
      // Rule 5. A collection field might propagate to a translation added
      // during the save. Require a decision even for an isolated draft.
      return removesContent || !!changes.fields;
    }
    const fields = rows(model.fields);
    if (changes.references) {
      const conflict = await referenceConflict(
        api,
        r,
        item,
        revision,
        obj(changes.references),
        model,
      );
      if (conflict) throw new ActionApplyError(conflict);
    }
    const revisions = Array.isArray(model.supports) && model.supports.includes("revisions");
    const touched = { ...obj(changes.fields ?? {}), ...obj(changes.references ?? {}) };
    // Compare the supplied values with the saved entry at both submission
    // and apply. Markdown cannot prove that it retained existing embeds.
    for (const [slug, next] of Object.entries(obj(changes.fields ?? {})))
      if (removesValue(saved[slug], next)) removesContent = true;
    if (item.translationGroup) {
      // Relations belong to the group even on a translatable field.
      const shared =
        fields.some(
          (f) =>
            (f.translatable === false ||
              (f.type === "reference" && !!obj(f.validation ?? {}).relation)) &&
            Object.hasOwn(touched, str(f.slug)),
        ) || Object.keys(obj(changes.references ?? {})).length > 0;
      // Without revisions, EmDash writes shared fields to siblings immediately.
      if (!revisions && shared) writesGroup = true;
    }
    // With expected lists, EmDash will only stage a draft or update
    // live columns in one save, never both.
    const checksLists = changes.bylines || changes.references;
    const draft = changes.fields || changes.references || changes.slug !== undefined;
    if (preview) preview.stagesDraft = revisions && !!draft;
    const columns = changes.bylines || changes.seo;
    if (revisions && checksLists && draft && columns)
      throw new ActionApplyError(
        "Save bylines and SEO separately from draft fields, references and slug changes.",
      );
    live =
      live || (item.status === "published" && (!revisions || !!changes.bylines || !!changes.seo));
  } else live = live || item.status === "published";
  if (method === "publish" || (preview && method === "restoreRevision")) {
    // A revisioned restore replaces only this entry's draft. Publication
    // and a non-revisioned restore can write the group's live links.
    const current = item.draftRevisionId
      ? await draftSnapshot(api, r, str(item.draftRevisionId))
      : undefined;
    const fields = new Set(Object.keys(obj(current?._references ?? {})));
    let shared = method === "publish";
    if (method === "publish") check.publishesLinks = fields.size > 0;
    if (preview && method === "restoreRevision") {
      if (!revision)
        throw new ActionApplyError("Read the current draft before restoring a revision.");
      preview.restoreBaseline = revision;
      if (item.scheduledAt != null) preview.restoreScheduledAt = str(item.scheduledAt);
      const selected = await selectedRevision(api, r, a.revisionId);
      for (const field of Object.keys(obj(obj(selected.data)._references ?? {}))) fields.add(field);
      preview.restoreState = await restoreState(api, r, selected);
      shared = preview.restoreState !== "draft";
    }
    if (preview && fields.size) {
      if (shared) preview.assignmentGroup = str(item.translationGroup ?? item.id);
      preview.affectedReferences = [...fields];
    }
  }
  if (preview && writesGroup) preview.assignmentGroup = str(item.translationGroup ?? item.id);
  if (item.translationGroup && writesGroup) {
    if (r.single)
      throw new ActionApplyError("A shared assignment requires access through the collection.");
    const data = await api.get(entryPath(r) + "/translations");
    const siblings = rows(data.translations).filter((t) => t.id !== r.id);
    if (siblings.some((t) => t.status === "published" || t.status === "scheduled" || t.scheduledAt))
      live = true;
  }
  if (live && method === "update" && !changes.allowLiveChanges)
    throw new ActionApplyError(
      "This edit can change live or scheduled content. Set allowLiveChanges explicitly.",
    );
  return live || removesContent;
}
