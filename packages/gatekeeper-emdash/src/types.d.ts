/** Editorial content, media, bylines, taxonomies and layout on one EmDash site. */
export interface EmDashSite {
  /** Lists the site's collection slugs and display names. Requires schema read access. */
  listCollections(): Promise<EmDashCollectionSummary[]>;

  /** Opens the collection identified by its slug, such as "posts". */
  getCollection(slug: string): Promise<EmDashCollection>;

  /** Searches published entries. Use getCollection(slug).listEntries() for other statuses. */
  search(query: string, options?: EmDashSearchOptions): Promise<EmDashCursor<EmDashSearchHit>>;

  /** Returns autocomplete suggestions with absolute links when a public route exists. */
  suggest(
    query: string,
    locale?: string,
  ): Promise<{ collection: string; id: string; title: string; url?: string }[]>;

  /** Opens the site's media library. */
  media(): Promise<EmDashMediaLibrary>;

  /** Opens reusable author credits. */
  bylines(): Promise<EmDashBylines>;

  /** Opens taxonomy definitions and their terms. */
  taxonomies(): Promise<EmDashTaxonomies>;

  /** Opens site navigation, reusable sections and widget areas. */
  layout(): Promise<EmDashLayout>;
}

/** Editorial access follows the collection slug, including any replacement at that slug. */
export interface EmDashCollection {
  /** Describes the fields available when creating or editing an entry. Requires schema read access. */
  getSchema(): Promise<EmDashCollectionSchema>;

  /**
   * Lists active entries visible to the connected account, newest first. Unpublished
   * filters require draft access. Omit locale to use the site's default listing behavior.
   * Omit locale to include drafts awaiting the site's default locale when the account
   * cannot read that setting. New drafts appear at the newest end of a creation-time
   * sort. Backdated drafts, custom sorts and unavailable supplemental reads may defer
   * new rows until EmDash saves them. Read the individual entry for its current preview.
   */
  listEntries(options?: {
    status?: EmDashStatus;
    locale?: string;
    /** Defaults to createdAt, including when only order is supplied. */
    orderBy?: string;
    order?: "asc" | "desc";
    /** Uses the site's search index or substring filter. New drafts appear once EmDash has saved them. */
    query?: string;
    authorId?: string;
    bylines?: string[] | "none";
    includeInferredBylines?: boolean;
    date?: { field: "createdAt" | "updatedAt" | "publishedAt"; from?: string; to?: string };
    /** AND-combined conditions on indexed fields. */
    fieldFilters?: Record<string, EmDashFieldFilter>;
  }): Promise<EmDashCursor<EmDashEntrySummary>>;

  /** Opens one entry by its saved ID or a provisional ID from getId() on this binding. */
  getEntry(id: string): Promise<EmDashCollectionEntry>;

  /** Creates an unpublished entry. Omit locale to use the site's default locale. */
  createDraft(input: EmDashNewEntry): Promise<EmDashCollectionEntry>;

  /** Searches published entries within this collection. Use listEntries() for other statuses. */
  search(query: string, options?: EmDashSearchOptions): Promise<EmDashCursor<EmDashSearchHit>>;

  /** Lists distinct authors of entries in this collection. */
  listAuthors(): Promise<EmDashPerson[]>;

  /** Copies the stored entry to a draft. Keep the returned entry's getId() to reopen the copy once it is saved. */
  duplicate(entryId: string): Promise<EmDashCollectionEntry>;

  /** Lists the locale variants of a member by stable entry ID. Slugs are rejected. Open a result with getEntry(). */
  translations(entryId: string): Promise<EmDashEntrySummary[]>;

  /**
   * Creates a draft locale variant. Keep its getId() to reopen it once it is saved.
   * Wait for EmDash to save it before reading or listing
   * the translation, since EmDash copies stored shared fields from the source entry.
   * Shared terms and references are inherited. To change them, read the saved
   * selections and pass them to setTerms() or update() as the expected values.
   */
  createTranslation(
    entryId: string,
    input: EmDashDraftInput & { locale: string },
  ): Promise<EmDashCollectionEntry>;

  /** Lists deleted entries. Open a result with getTrashedEntry(). */
  listTrash(options?: {
    locale?: string;
  }): Promise<EmDashCursor<EmDashEntrySummary & { deletedAt: string }>>;

  /** Opens a deleted entry to restore or permanently delete it. */
  getTrashedEntry(id: string): Promise<EmDashTrashedEntry>;
}

/** An entry opened through a collection for editing and publication. */
export interface EmDashCollectionEntry extends EmDashEntry {
  /**
   * Returns the ID used to open this handle, including a provisional ID for a new
   * draft, duplicate or translation. Save it before ending the turn. In a later
   * session, use getEntry(id) on the same collection binding, then read() for the saved ID.
   */
  getId(): Promise<string>;

  /** Opens the discussion to start threads, reply and manage comments on this collection's entries. */
  discussion(): Promise<EmDashCollectionDiscussion>;

  /**
   * Saves the supplied field values or slug. Omitted values keep their current contents.
   * Submit one change per revision from read(). Combine compatible edits in one call.
   * Wait until EmDash has saved it and read the saved entry again before submitting another change.
   * By default the edit must stay in draft. Set allowLiveChanges to edit a published entry
   * in a collection without revisions, or to edit content already scheduled for publication.
   * Without schema access only unscheduled drafts are editable, and field edits then need
   * a draft that has no other translations, including in trash.
   * On a revisioned collection, save bylines and SEO separately from changes to fields,
   * references or the slug when editing a byline or reference list.
   */
  update(revision: string, changes: EmDashEntryChanges): Promise<void>;

  /**
   * Makes the working copy live. Pass its revision from read() or compare(). Publishing can
   * also update shared fields on other translations.
   * After an update, wait until EmDash has saved it and review the saved entry before publishing.
   */
  publish(revision: string, options?: { publishedAt?: string }): Promise<void>;

  /** Takes the entry offline, retains it as a draft, and cancels its schedule. Pass its revision from read(). */
  unpublish(revision: string): Promise<void>;

  /**
   * Schedules publication for a future ISO 8601 time with Z or an offset. A schedule still pending when its time passes blocks further changes on this binding until the user discards it. EmDash
   * checks the revision when setting the schedule. Later edits can go live
   * when the scheduled publication runs.
   */
  schedule(revision: string, at: string): Promise<void>;

  /** Drops unpublished edits. Use compare() for the preview and wait until EmDash has applied it before reading fields or references again. */
  discardDraft(revision: string): Promise<void>;

  /**
   * Restores a saved revision returned by revisions(). Requires schema read
   * access to check whether this restores a draft or replaces live content.
   * If EmDash cannot show every affected live link, restore in EmDash.
   * An existing schedule can publish the restored draft at its scheduled time.
   * Wait until the restore has been applied, then read or compare the saved entry before editing.
   */
  restoreRevision(revisionId: string): Promise<void>;

  /** Moves this entry to trash and returns its recovery capability. */
  trash(): Promise<EmDashTrashedEntry>;

  /**
   * Cancels the saved publication time. Wait for a pending schedule to be saved first.
   * After cancellation, read the entry again before submitting any revision-based changes.
   */
  unschedule(): Promise<void>;

  /** Can replace a lease held by another conversation or browser on this account.
   * With takeover, it can also replace a different user's lease. */
  acquireLock(options?: { takeover?: boolean }): Promise<void>;

  /** Releases this conversation's lease. Fails if it has expired or belongs to another conversation. */
  releaseLock(): Promise<void>;

  /** Reads local terms and untranslated assignments. Observers need draft access. Wait for pending replacements, translations or deletions affecting this selection before reading it again. */
  terms(taxonomy: string): Promise<{
    terms: EmDashTermSummary[];
    unresolved: { translationGroup: string; availableLocales: string[] }[];
    expectedTermIds: string[];
  }>;

  /** Replaces terms across the translation group, including published and scheduled entries. On a saved entry, pass expectedTermIds from terms() and retain the IDs to keep in termIds. */
  setTerms(taxonomy: string, termIds: string[], expectedTermIds: string[]): Promise<void>;
}

/** Inspect one entry and its discussion. Open it through a collection to edit or publish. */
export interface EmDashEntry {
  /** Describes this entry's collection fields. Requires schema read access. */
  getSchema(): Promise<EmDashCollectionSchema>;

  /**
   * Reads the latest version visible to the connected account. Readers with draft access get
   * the working copy. Other readers get published content. The default rich text format is
   * Portable Text, which preserves custom blocks. Choose Markdown for a text rendition.
   * Pending rich text is available only in the supplied format until EmDash saves it.
   * A revision starting with "preview:" is for display only. After the edit is applied,
   * read the entry again before updating, publishing or scheduling it.
   */
  read(options?: { richText?: "portableText" | "markdown" }): Promise<EmDashEntryDetails>;

  /**
   * Compares the saved live and draft revisions. Either snapshot is null when absent.
   * Wait for EmDash to save pending Markdown before comparing native snapshots.
   * Field values use their native format. Requires draft access. Use read() for collections
   * without revision history. Through a collection you can pass this revision to publish().
   */
  compare(): Promise<{
    hasChanges: boolean;
    published: EmDashFields | null;
    draft: EmDashFields | null;
    revision: string;
  }>;

  /** Lists up to 50 recent revisions, newest first, including while this exact entry ID is in Trash. Restore through a collection. */
  revisions(limit?: number): Promise<EmDashRevision[]>;

  /** Reads up to 1,000 linked IDs per field. Pass a field slug to read just that selection. Following a cursor requires schema access. Replace only complete selections through the collection, as translations share them. */
  references(field?: string): Promise<Record<string, { ids: string[]; complete: boolean }>>;

  /** Reports who holds the edit lock, including a co-editing room. */
  lockStatus(): Promise<EmDashLock>;

  /** Reads private editorial threads on this entry. Open the entry through its collection to reply or edit. */
  discussion(): Promise<EmDashDiscussion>;

  /** Lists publicly visible visitor comments and replies to this entry. */
  comments(): Promise<EmDashCursor<EmDashPublicComment>>;

  /** Submits a visitor comment on a published entry under the supplied name and email. Requires a connection that was granted content:write or admin. It can be public immediately. Use the site's comment form if a human challenge is required. */
  postComment(input: {
    /** 1 to 5,000 characters. */
    body: string;
    /** 1 to 100 characters. */
    authorName: string;
    /** Valid email address of at most 254 characters. */
    authorEmail: string;
    parentId?: string;
  }): Promise<void>;
}

/** Reads a list one page at a time. */
export interface EmDashCursor<T> {
  /** Returns the next page, or null at the end. An empty array can precede more results. */
  next(): Promise<T[] | null>;
}

/** Identifies a collection in this site. */
export interface EmDashCollectionSummary {
  slug: string;
  label: string;
}

/** The collection's editing features and its field definitions in editor order. */
export interface EmDashCollectionSchema extends EmDashCollectionSummary {
  supportsRevisions: boolean;
  fields: EmDashStoredField[];
}

/** EmDash publication state. A published entry can also have unpublished edits. */
export type EmDashStatus =
  | "draft"
  | "scheduled"
  | "published"
  | "archived"
  | "pending"
  | "private"
  | "future";

/** The stable entry ID opens this locale's entry even after its URL slug changes. */
export interface EmDashEntrySummary {
  id: string;
  slug: string | null;
  locale: string | null;
  status: EmDashStatus;
  /** Visible title if known. Omitted while an unpublished draft discard is pending. */
  title?: string;
}

/** Field values and editing metadata for the selected entry. */
export interface EmDashEntryDetails extends EmDashEntrySummary {
  authorId: string | null;
  createdAt: string;
  updatedAt: string;
  fields: EmDashFields;
  /** Opaque version to pass to update, publish, or unpublish. Present for readers with draft access. */
  revision?: string;
  /** ISO 8601 time of an upcoming publication, when visible to the reader. */
  scheduledAt?: string;
  publishedAt?: string;
  /** Ordered stored credits, excluding inferred defaults. Pass the current selection when replacing credits. */
  bylines: EmDashCredit[];
  /** Entry-level SEO fields when enabled for the collection. */
  seo?: EmDashEntrySeo;
}

/**
 * Entry fields keyed by schema slug. Names starting with an underscore are reserved.
 * Use Portable Text arrays to preserve custom blocks and embeds. Markdown needs the MCP
 * content tool. Use arrays for REST, references, a custom creation date, byline updates,
 * clearing the slug, or when you cannot inspect the schema.
 * Relation-backed reference selections are managed separately by EmDash and are omitted here.
 */
export type EmDashFields = EmDashObject;

/** A JSON value in an EmDash field. */
export type EmDashValue =
  | string
  | number
  | boolean
  | null
  | EmDashValue[]
  | { [key: string]: EmDashValue };

/** A JSON object, for CMS-configured data such as block contents and plugin arguments. */
export type EmDashObject = { [key: string]: EmDashValue };

/** A single field comparison, range or membership condition. */
export type EmDashFieldFilter =
  | string
  | number
  | boolean
  | null
  | { in: (string | number | boolean)[] }
  | { gt?: string | number; gte?: string | number; lt?: string | number; lte?: string | number };

/** Match all indexed fields or just the title. */
export interface EmDashSearchOptions {
  locale?: string;
  scope?: "all" | "title";
  status?: "published";
}

/** Open the match by its collection slug and entry ID. */
export interface EmDashSearchHit {
  id: string;
  collection: string;
  slug: string | null;
  locale: string;
  title?: string;
  excerpt?: string;
  /** Absolute URL on the connected site when a public route exists. */
  url?: string;
  score: number;
}

/** Search and sharing metadata. Use a URL for the image and null to clear a value. */
export interface EmDashEntrySeo {
  title?: string | null;
  description?: string | null;
  image?: string | null;
  canonical?: string | null;
  noIndex?: boolean;
}

/** Display identity used in editorial tools. */
export interface EmDashPerson {
  id: string;
  name: string | null;
}

/** An ordered author credit. */
export interface EmDashCredit {
  bylineId: string;
  roleLabel?: string | null;
}

/** Values for an unpublished entry. Fields are keyed by collection field slug. */
export interface EmDashDraftInput {
  fields: EmDashFields;
  slug?: string;
  bylines?: EmDashCredit[];
  seo?: EmDashEntrySeo;
  /** ISO 8601 timestamps for a migration. Require permission to set publication dates. */
  createdAt?: string;
  publishedAt?: string;
}

/** A new entry starts a translation group with its own terms and references. */
export interface EmDashNewEntry extends EmDashDraftInput {
  locale?: string;
  references?: Record<string, string[]>;
  /** Taxonomy names mapped to term slugs in this entry's locale. */
  taxonomies?: Record<string, string[]>;
}

/** Send the field keys to change. Replacing a credit or reference list requires its complete previous selection. */
export interface EmDashEntryChanges {
  fields?: EmDashFields;
  slug?: string | null;
  /** Replacing credits requires review. EmDash can drop stored credits without a variant in this locale. */
  bylines?: { expected: EmDashCredit[]; replacement: EmDashCredit[] };
  references?: Record<string, { expected: string[]; replacement: string[] }>;
  seo?: EmDashEntrySeo;
  allowLiveChanges?: boolean;
  /** Explicitly migrate retained blocks or replace a keyless block array. */
  migrateBlocks?: boolean;
  replaceBlocks?: boolean;
}

/** A deleted entry at its original identity. */
export interface EmDashTrashedEntry {
  /** Restores the entry as an unscheduled draft. */
  restore(): Promise<EmDashEntry>;

  /**
   * Requires an EmDash administrator with content:write access. Pass deletedAt
   * from listTrash(). Permanently removes the entry, its revisions,
   * visitor comments, editorial threads, SEO data and byline credits, and releases
   * the edit lock. Deleting the last translation, counting entries in Trash,
   * also clears the group's term assignments and reference links to and from other entries.
   */
  deletePermanently(expectedDeletedAt: string): Promise<void>;
}

/** One revision returned by the entry's history. */
export interface EmDashRevision {
  id: string;
  createdAt: string;
  fields: EmDashFields;
  author: EmDashPerson | null;
}

/** Current lock information. */
export interface EmDashLock {
  enabled: boolean;
  /** The connected user holds the lock. A different conversation or browser may own the lease. */
  heldByAccount: boolean;
  room: boolean;
  holder: { userId: string; name: string | null; acquiredAt: string; expiresAt: string } | null;
}

/** Entry and field discussions may be independent of the current revision. */
export type EmDashGeneralAnchor = { type: "entry" } | { type: "field"; field: string };

/**
 * Block and text anchors require a Portable Text field. Use its saved block key.
 * Text offsets count UTF-16 code units in the concatenated spans. Quote 1 to
 * 2,000 units with at most 64 on each side.
 */
export type EmDashAnchor =
  | EmDashGeneralAnchor
  | { type: "block"; field: string; blockKey: string }
  | {
      type: "text";
      field: string;
      blockKey: string;
      start: number;
      end: number;
      quote: string;
      prefix: string;
      suffix: string;
    };

/**
 * Editorial threads belonging to one entry. Mention up to 50 different people with <@USER_ID>.
 * Comments and edits must contain 1 to 10,000 characters after trimming.
 */
export interface EmDashDiscussion {
  /**
   * Lists open threads by default. Pending threads and replies show their text
   * before EmDash assigns authors and resolves mentions. A preview: comment ID is
   * for display only. List again once EmDash has saved it to edit or remove that comment.
   * Restart the list if a pending change settles and alters which saved threads match while paging.
   */
  list(status?: "open" | "resolved" | "all"): Promise<EmDashCursor<EmDashThreadDetails>>;
}

/** Use the revision from the entry read that supplied the block or passage. */
export type EmDashDiscussionStartOptions =
  | { anchor?: EmDashGeneralAnchor; revision?: string }
  | { anchor: EmDashAnchor; revision: string };

/** Editorial discussion accessed through the collection that owns the entry. */
export interface EmDashCollectionDiscussion extends EmDashDiscussion {
  /** Searches the site's directory of mentionable people by display name. */
  findPeople(query: string): Promise<EmDashPerson[]>;

  /** Opens a thread belonging to this entry. */
  getThread(id: string): Promise<EmDashThread>;

  /** Starts a thread. Block and text anchors require the revision from read() after the entry is saved. */
  start(body: string, options?: EmDashDiscussionStartOptions): Promise<EmDashThread>;

  /** Reattaches or marks 1 to 100 passages orphaned. Attach blocks and text only after the entry is saved. */
  updateAnchors(
    revision: string,
    changes: { threadId: string; anchor: EmDashAnchor; state: "attached" | "orphaned" }[],
  ): Promise<void>;
}

/** The discussion and current position of a thread. */
export interface EmDashThreadDetails {
  id: string;
  status: "open" | "resolved";
  anchor: EmDashAnchor;
  anchorState: "attached" | "orphaned";
  mentions: EmDashPerson[];
  comments: {
    id: string;
    body: string;
    author: EmDashPerson | null;
    createdAt: string;
    editedAt: string | null;
    deletedAt: string | null;
  }[];
}

/** One editorial thread. Comment IDs must belong to this thread. */
export interface EmDashThread {
  /** Keep this ID to reopen a pending or saved thread with getThread() on this discussion. */
  getId(): Promise<string>;

  /** Adds a reply and reopens a resolved thread. EmDash can email an excerpt to previous participants. */
  reply(body: string): Promise<void>;

  /** Edits a reply the connected account may edit. */
  editComment(id: string, body: string): Promise<void>;

  /** Removes one reply, including on an entry in Trash. */
  deleteComment(id: string): Promise<void>;

  /** Resolves or reopens the thread. */
  setStatus(status: "open" | "resolved"): Promise<void>;

  /** Removes the whole thread, including on an entry in Trash. */
  delete(): Promise<void>;
}

/** Content models, shared block definitions and database tables awaiting registration. */
export interface EmDashSchema {
  /** Lists the site's collections in display order. */
  listCollections(): Promise<EmDashCollectionSummary[]>;

  /** Opens the saved model or, if the slug is missing, a read-only preview of its pending creation. */
  getCollection(slug: string): Promise<EmDashCollectionModel>;

  /** Creates an empty collection. EmDash may first finish a pending deletion at the
   * same slug and permanently drop the old content table, even if creating the new collection fails.
   * The returned model is read-only. Once EmDash has saved the collection, reopen it with getCollection(slug) to edit it. */
  createCollection(slug: string, options: EmDashNewCollection): Promise<EmDashCollectionModel>;

  /** Deletes a collection with no active or trashed entries, its relations and the related reference fields in other collections. Requires review, draft access and access to EmDash's relation inventory. */
  deleteCollection(slug: string): Promise<void>;

  /** Pass the full desired sidebar order. Omitted collections lose their saved positions
   * and follow in alphabetical order. Pass [] to reset the entire sidebar to alphabetical order. */
  reorderCollections(slugs: string[]): Promise<void>;

  /** Lists tables that EmDash can register as collections. */
  listOrphans(): Promise<string[]>;

  /** Registers an existing orphaned table. After registration, reopen it with getCollection(slug)
   * to edit it. The returned model only supports reads after registration. */
  registerOrphan(
    slug: string,
    options?: { label?: string; labelSingular?: string; description?: string },
  ): Promise<EmDashCollectionModel>;

  /** Lists reusable block definitions. */
  listBlockTypes(): Promise<{ slug: string; label: string }[]>;

  /** Opens a block type with all retained versions. */
  getBlockType(slug: string): Promise<EmDashBlockType>;

  /** Creates the first version of a block type. */
  createBlockType(slug: string, definition: EmDashBlockDefinition): Promise<EmDashBlockType>;
}

/** Definition of a new content collection. */
export interface EmDashNewCollection {
  label: string;
  labelSingular?: string;
  description?: string;
  icon?: string;
  group?: string | null;
  /** Defaults to drafts and revisions. Pass [] to opt out of both. */
  supports?: (
    | "drafts"
    | "revisions"
    | "preview"
    | "scheduling"
    | "no-scheduling"
    | "search"
    | "seo"
  )[];
  urlPattern?: string;
  routable?: boolean;
  hasSeo?: boolean;
  hidden?: boolean;
  admin?: { listColumns?: string[]; quickCreate?: boolean };
  sortOrder?: number | null;
  editLocking?: boolean;
}

/** Settings that describe an existing collection and control its editor. */
export interface EmDashCollectionSettings extends Partial<Omit<EmDashNewCollection, "urlPattern">> {
  urlPattern?: string | null;
  commentsEnabled?: boolean;
  commentsModeration?: "all" | "first_time" | "none";
  commentsClosedAfterDays?: number;
  commentsAutoApproveUsers?: boolean;
  /** Slug of a string, text or slug field. Pass null to clear. */
  titleField?: string | null;
  /** Slug of a datetime field or publishedAt, createdAt or updatedAt. Pass null to clear. */
  dateField?: string | null;
}

/** One field in a collection schema. Type-specific options include reference targets and nested field definitions. */
export interface EmDashFieldDefinition {
  slug: string;
  label: string;
  type:
    | "string"
    | "text"
    | "url"
    | "number"
    | "integer"
    | "boolean"
    | "datetime"
    | "select"
    | "multiSelect"
    | "portableText"
    | "image"
    | "file"
    | "reference"
    | "json"
    | "slug"
    | "repeater"
    | "blocks";
  required?: boolean;
  unique?: boolean;
  defaultValue?: EmDashValue;
  validation?: EmDashObject | null;
  widget?: string;
  options?: EmDashObject;
  sortOrder?: number;
  searchable?: boolean;
  indexed?: boolean;
  translatable?: boolean;
}

/** A field's stable ID and the versions of any block types used by that field. */
export interface EmDashStoredField extends EmDashFieldDefinition {
  id: string;
  blockTypes?: EmDashBlockTypeDetails[];
}

/** Schema management follows the collection slug, including any replacement at that slug. */
export interface EmDashCollectionModel {
  /** Reads the collection settings, field order, and constraints. */
  read(): Promise<EmDashCollectionSchema & EmDashCollectionSettings>;

  /** Changes supplied settings. Omitted admin properties are retained. An explicit
   * listColumns replaces the list on a saved collection (up to four field slugs).
   * Removing columns requires review. A changed selection requires a new edit. */
  update(settings: EmDashCollectionSettings): Promise<void>;

  /** Lists this collection's field definitions. */
  listFields(): Promise<EmDashStoredField[]>;

  /** Reads one field by its schema slug. */
  getField(slug: string): Promise<EmDashStoredField>;

  /** Adds a field to this collection. Wait for EmDash to save it before editing or deleting it. */
  addField(field: EmDashFieldDefinition): Promise<void>;

  /** Changes field settings. Changing required or unique, disabling translation, or changing
   * type outside the string, text and slug aliases requires a manual content migration.
   * Binding a legacy reference combines translations, can drop live links and disables
   * indexing. Wait for the binding to be saved before editing validation. Wired targets cannot
   * change. Leave relation and relationSide to EmDash. Removing a field from search can
   * disable collection search. */
  updateField(slug: string, patch: Partial<Omit<EmDashFieldDefinition, "slug">>): Promise<void>;

  /** Deletes the selected field and its stored values. It does not carry over to a replacement created under the same slug. */
  deleteField(slug: string): Promise<void>;

  /** Sets positions for the named fields in the editor. Unlisted fields keep their positions. */
  reorderFields(slugs: string[]): Promise<void>;
}

/** A field inside a reusable block. */
export interface EmDashBlockField {
  slug: string;
  label: string;
  type: Exclude<EmDashFieldDefinition["type"], "reference" | "json" | "slug" | "blocks">;
  required?: boolean;
  defaultValue?: EmDashValue;
  validation?: EmDashObject;
  options?: { darkVariant?: boolean };
}

/** A reusable block's display properties and field definitions. */
export interface EmDashBlockDefinition {
  label: string;
  fields: EmDashBlockField[];
  description?: string;
  icon?: string;
  category?: string;
}

/** The active definition and each retained version of a block type. */
export interface EmDashBlockTypeDetails extends EmDashBlockDefinition {
  slug: string;
  activeVersion: number;
  fingerprint: string;
  versions: { version: number; fields: EmDashBlockField[]; fingerprint: string }[];
}

/** One reusable block type. Both writes require the active fingerprint from read().
 * After changing fields or activating a version, wait until EmDash has saved it and read again before editing. */
export interface EmDashBlockType {
  /** Returns saved fields and fingerprints for the active and retained versions.
   * Pending edits only preview metadata. Read again once they are saved to see new versions. */
  read(): Promise<EmDashBlockTypeDetails>;

  /** Set breaking to allow incompatible fields. EmDash creates an inactive version for
   * incompatible fields. Read the saved versions before activating one separately. */
  update(
    expectedFingerprint: string,
    patch: Partial<EmDashBlockDefinition> & { breaking?: boolean },
  ): Promise<void>;

  /** Selects a retained version for newly created blocks. */
  activate(version: number, expectedFingerprint: string): Promise<void>;
}

/** A media file to write. Supply the bytes, original filename and MIME type. */
export interface EmDashFile {
  filename: string;
  contentType: string;
  bytes: Uint8Array | ReadableStream<Uint8Array>;
  size: number;
}

/** Use fieldId for field-specific media rules. For a nested block use "fieldId:blockKey:fieldSlug" with its block type and version. */
export interface EmDashUploadOptions {
  alt?: string;
  caption?: string;
  fieldId?: string;
  blockType?: string;
  blockVersion?: number;
  ensureUniqueFilename?: boolean;
}

/** One stored media item's identity and display metadata. */
export interface EmDashMediaDetails {
  id: string;
  /** Opaque precondition for replaceImage. Only available from read() on a saved, versioned library asset. */
  replacementVersion?: string;
  filename: string;
  contentType: string;
  size: number | null;
  /** Absolute HTTPS delivery URL, or null if missing or signed. */
  url: string | null;
  alt: string | null;
  caption: string | null;
  /** Saved crop coordinates. Both are null if there is no custom focal point. */
  focalX?: number | null;
  focalY?: number | null;
  width?: number;
  height?: number;
  folderId: string | null;
}

/** Caption, dimensions and crop focal point. Pass both coordinates from 0 to 1, or both null to reset. */
export type EmDashMediaChanges = {
  alt?: string;
  caption?: string;
  width?: number;
  height?: number;
} & (
  | { focalX?: undefined; focalY?: undefined }
  | { focalX: number; focalY: number }
  | { focalX: null; focalY: null }
);

/** A folder summary. Folders are flat. */
export interface EmDashFolderInfo {
  id: string;
  name: string;
}

/** The whole site's library. Upload accepts both small files and streamed file contents. */
export interface EmDashMediaLibrary {
  /** Finds media by filename, ID or MIME type. */
  list(options?: {
    query?: string;
    mimeType?: string;
    unfiledOnly?: boolean;
  }): Promise<EmDashCursor<EmDashMediaDetails>>;

  /** Opens one existing asset. */
  getAsset(id: string): Promise<EmDashLibraryAsset>;

  /** Uploads a file. Wait for the saved ID before making changes or placing the asset in an entry,
   * section or widget: until then its ID is provisional, and inside content it is sent as written.
   * EmDash can reuse an existing asset.
   * JPEG, PNG and WebP files over 8 MiB use multipart to preserve the saved hash for replaceImage.
   * Allow room for multipart overhead in the site's upload limit. */
  upload(
    file: EmDashFile,
    options?: EmDashUploadOptions & { folderId?: string },
  ): Promise<EmDashLibraryAsset>;

  /** Lists matching media folders. */
  listFolders(query?: string): Promise<EmDashCursor<EmDashFolderInfo>>;

  /** Opens one folder. */
  getFolder(id: string): Promise<EmDashMediaFolder>;

  /** Creates a folder. The trimmed name must have 1 to 200 characters. */
  createFolder(name: string): Promise<EmDashMediaFolder>;

  /** Moves a saved asset to a folder, or back to the main library with null. */
  move(id: string, folderId: string | null): Promise<void>;
}

/** One media folder and its current assets. */
export interface EmDashMediaFolder {
  /** Reads this folder's identity and name. */
  read(): Promise<EmDashFolderInfo>;

  /** Lists assets currently in this folder. */
  list(options?: { query?: string; mimeType?: string }): Promise<EmDashCursor<EmDashMediaDetails>>;

  /** Opens a read-only asset while it belongs to this folder. */
  getAsset(id: string): Promise<EmDashFolderAsset>;

  /** Uploads a file directly into this folder. */
  upload(file: EmDashFile, options?: EmDashUploadOptions): Promise<EmDashFolderAsset>;

  /** Renames the folder. The trimmed name must have 1 to 200 characters. */
  rename(name: string): Promise<void>;

  /** Removes the folder and returns its assets to the main library.
   * While the removal is pending, the folder and the unfiled-only list cannot be read. */
  delete(): Promise<void>;
}

/** Read or download a file in this folder. To change it, open it through the library or bind the asset directly. */
export interface EmDashFolderAsset {
  /** Reads metadata and its delivery URL when available. */
  read(): Promise<EmDashMediaDetails>;

  /** Reads the file's contents. */
  download(): Promise<ReadableStream<Uint8Array>>;
}

/** A single media item. */
export interface EmDashAsset extends EmDashFolderAsset {
  /** Edits a saved asset's caption, alt text, dimensions or focal point. */
  update(changes: EmDashMediaChanges): Promise<void>;

  /** Deletes a saved asset. Wait until a new upload is saved and check its saved ID first. EmDash may refuse when it is in use. */
  delete(): Promise<void>;
}

/** The media library can replace a file that belongs to exactly one ready asset. */
export interface EmDashLibraryAsset extends EmDashAsset {
  /** Wait for the upload to resolve. Replace a saved JPEG, PNG or WebP with a still image of the same MIME type.
   * Supply displayed pixel dimensions after EXIF rotation, up to 4,194,304 pixels total.
   * Requires an editor or administrator with settings:read, a saved content hash and an unshared file of at most 16 MiB.
   * Wait for previous crop, dimension or file edits to settle, then pass the replacementVersion
   * from this asset's read() as expectedVersion. If absent, upload a separate file instead.
   * Resets the crop everywhere the image is used. Reads, lists and downloads show the saved file until replacement succeeds. */
  replaceImage(
    file: EmDashFile,
    dimensions: { width: number; height: number },
    expectedVersion: string,
  ): Promise<void>;
}

/** Each page includes site settings and index coverage, even when there are no matching entries. */
export interface EmDashMediaUsageCursor {
  /** Returns one page, then null once all entries have been returned. */
  next(): Promise<EmDashMediaUsage | null>;
}

/** Where an asset appears. Only complete coverage means all indexed field types have been checked. */
export interface EmDashMediaUsage {
  coverage: "complete" | "never" | "running" | "partial" | "failed" | "stale" | "unknown";
  entries: {
    collection: string;
    id: string;
    locale: string | null;
    occurrences: { field: string; path: string; index: number; draft: boolean }[];
  }[];
  settings: ("logo" | "favicon" | "seo.defaultOgImage")[];
}

/** Site-wide author credits, including guest bylines and those linked to CMS users. */
export interface EmDashBylines {
  /** Searches by name or slug, with optional locale and account filters.
   * Existing credits keep saved values for filtered fields until edits apply.
   * Use get(id).read() to preview all pending changes. New credits use the site's default
   * locale when available. Locale filters defer new credits when the site cannot
   * confirm a locale path or alias. User filters defer translations when their inherited
   * link is unavailable. Omit those filters to include pending credits. */
  list(options?: {
    search?: string;
    locale?: string;
    isGuest?: boolean;
    userId?: string;
  }): Promise<EmDashCursor<EmDashBylineInfo>>;

  /** Opens one byline by its ID. */
  get(id: string): Promise<EmDashByline>;

  /** Creates an author credit. */
  create(input: EmDashBylineInput & { translationOf?: string }): Promise<EmDashByline>;

  /** Deletes one variant. Deleting the last removes its credits and clears primary bylines across the site, including published entries. */
  delete(id: string): Promise<void>;

  /** Lists saved and pending variants. New translations wait for a saved source and an
   * available locale. Custom field changes appear only once saved when the connection
   * cannot read the byline field definitions. */
  translations(id: string): Promise<EmDashBylineInfo[]>;
}

/** Public-facing byline values and the optional link to a CMS user. */
export interface EmDashBylineInput {
  displayName: string;
  /** Start with a lowercase letter and use only lowercase letters, digits and hyphens. */
  slug: string;
  locale?: string;
  userId?: string | null;
  isGuest?: boolean;
  bio?: string | null;
  avatarMediaId?: string | null;
  websiteUrl?: string | null;
  customFields?: EmDashObject;
}

/** A reusable credit as stored on the site. */
export interface EmDashBylineInfo extends EmDashBylineInput {
  id: string;
}

/** One author credit. */
export interface EmDashByline {
  /** Reads this author's display details. */
  read(): Promise<EmDashBylineInfo>;

  /** Edits this credit. Changing a saved slug requires review because it can break public author links.
   * For custom fields, which can affect other locales, open the credit through Bylines. */
  update(patch: Partial<Omit<EmDashBylineInput, "locale">>): Promise<void>;
}

/** A taxonomy family and the locale of one definition. */
export interface EmDashTaxonomyInfo {
  id: string;
  name: string;
  label: string;
  locale: string;
  labelSingular?: string | null;
  hierarchical: boolean;
  collections: string[];
}

/** A term in a localized taxonomy. */
export interface EmDashTermSummary {
  id: string;
  slug: string;
  label: string;
  locale: string;
  parentId?: string | null;
  description?: string | null;
}

/** All site taxonomies and their translations. */
export interface EmDashTaxonomies {
  /** Lists saved definitions and pending definitions with explicit locales. */
  list(locale?: string): Promise<EmDashTaxonomyInfo[]>;

  /** Opens a family by name. Read a listed variant with read(row.locale).
   * To edit an unsaved definition, keep the handle returned by create(). */
  get(name: string): Promise<EmDashEditableTaxonomy>;

  /**
   * Creates a definition or locale variant. Keep the source name for translations.
   * Supply a locale to preview the new definition before EmDash saves it.
   * Wait for the first creation if two locale codes may be aliases.
   */
  create(input: {
    name: string;
    label: string;
    locale?: string;
    labelSingular?: string;
    hierarchical?: boolean;
    collections?: string[];
    translationOf?: string;
  }): Promise<EmDashEditableTaxonomy>;
}

/** Read-only access to a taxonomy across its locales. Use Taxonomies to make changes. */
export interface EmDashTaxonomy {
  /**
   * Reads one definition, defaulting to the site's locale for saved families.
   * A new family opens on its first pending definition with an explicit locale.
   * A create() handle previews its own locale. Wait for EmDash to save
   * it if no locale was supplied or the requested variant isn't available.
   */
  read(locale?: string): Promise<EmDashTaxonomyInfo>;

  /** Lists all localized definitions in this family. */
  translations(): Promise<EmDashTaxonomyInfo[]>;

  /** Lists terms in one locale. Pass a localized term ID or a parent group ID to list its children. */
  listTerms(options?: {
    locale?: string;
    search?: string;
    parentId?: string;
  }): Promise<EmDashCursor<EmDashTermSummary>>;

  /** Reads a term by slug in its locale. */
  getTerm(slug: string, locale?: string): Promise<EmDashTermSummary>;

  /** Lists the translated variants of a member term. */
  termTranslations(id: string): Promise<EmDashTermSummary[]>;
}

/** A taxonomy opened through Taxonomies. Writes target its current name. */
export interface EmDashEditableTaxonomy extends EmDashTaxonomy {
  /**
   * Pass the locale returned by read(). Labels must contain 1 to 200 characters.
   * Use labelSingular: null to clear the saved singular label in this locale.
   * Hierarchy and collection assignments apply to every variant. Supplying collections
   * replaces the entire list, including hidden links to deleted collections.
   * If visible links change before the replacement is saved, reread the family and submit again.
   */
  update(patch: {
    locale: string;
    label?: string;
    labelSingular?: string | null;
    hierarchical?: boolean;
    collections?: string[];
  }): Promise<void>;

  /** Deletes this taxonomy in every locale, all its terms and their assignments. */
  delete(): Promise<void>;

  /** Creates a term. A supplied slug must be a single URL path component.
   * Setting a parent when translating moves all variants under that parent. */
  createTerm(input: {
    label: string;
    slug?: string;
    parentId?: string;
    locale?: string;
    translationOf?: string;
    description?: string;
  }): Promise<string>;

  /** Updates a term's label, slug, parent or description. The parent must belong to this taxonomy. Pass null to detach it.
   * Use a single URL path component as the slug. Wait for creation to finish before renaming.
   * Changing the slug can break links to the previous archive URL. Reopen the term if its
   * saved URL changes. */
  updateTerm(
    id: string,
    patch: { label?: string; slug?: string; parentId?: string | null; description?: string },
  ): Promise<void>;

  /** Removes one term. First move or delete its group's children in every locale. */
  deleteTerm(id: string): Promise<void>;

  /** Sets the manual order for one sibling group. Use null for top-level terms. */
  reorderTerms(locale: string, parentId: string | null, termIds: string[]): Promise<void>;
}

/** Localized navigation, reusable content sections and widget areas. */
export interface EmDashLayout {
  /** Lists navigation menus and their locale variants. */
  listMenus(locale?: string): Promise<EmDashMenuInfo[]>;

  /** Opens one localized menu using the name and locale from listMenus(). */
  getMenu(name: string, locale: string): Promise<EmDashLayoutMenu>;

  /** Lists the locale variants of a menu accessible through this layout. */
  menuTranslations(id: string): Promise<EmDashMenuInfo[]>;

  /** Creates a menu. With translationOf, keep the source menu name and localize the label. */
  createMenu(input: {
    name: string;
    label: string;
    locale: string;
    translationOf?: string;
  }): Promise<EmDashLayoutMenu>;

  /** Lists sections by their saved slug, optionally filtered by source. Text search uses saved
   * titles, descriptions and keywords. Without a search, edits appear in the saved page order.
   * Open the section for a preview of its pending slug and other edits. */
  listSections(options?: {
    search?: string;
    source?: "theme" | "user" | "import";
  }): Promise<EmDashCursor<EmDashSectionInfo>>;

  /** Opens a reusable section. */
  getSection(slug: string): Promise<EmDashLayoutSection>;

  /** Creates a reusable section from Portable Text or block data. */
  createSection(input: EmDashSectionInput): Promise<EmDashLayoutSection>;

  /** Lists widget areas. If the site's full inventory is too large, open a known area by name with getWidgetArea(name). */
  listWidgetAreas(): Promise<{ name: string; label: string }[]>;

  /** Opens one widget area. */
  getWidgetArea(name: string): Promise<EmDashLayoutWidgetArea>;

  /** Creates a widget area. */
  createWidgetArea(input: {
    name: string;
    label: string;
    description?: string;
  }): Promise<EmDashLayoutWidgetArea>;
}

/** Identity of one localized menu. */
export interface EmDashMenuInfo {
  id: string;
  name: string;
  label: string;
  locale: string;
}

/** Navigation item. Supply a label and a destination. Custom links require a URL.
 * Collections require referenceCollection, with referenceId for an entry instead of an archive.
 * Pages, posts and taxonomy terms require referenceId. */
export interface EmDashMenuItem {
  label: string;
  type: "custom" | "page" | "post" | "taxonomy" | "collection";
  url?: string;
  referenceCollection?: string;
  referenceId?: string;
  target?: string;
  titleAttr?: string;
  cssClasses?: string;
}

/** For a saved menu, keep id and parentId together. For new items, parentIndex
 * points to an earlier element of the input array. The array defines sibling order. */
export interface EmDashMenuReplacementItem extends EmDashMenuItem {
  id?: string;
  parentId?: string | null;
  parentIndex?: number;
  sortOrder?: number;
}

/** Supply the entire new destination in link. Omit a collection's referenceId only to link to its archive. */
export interface EmDashMenuItemChanges {
  label?: string;
  target?: string;
  titleAttr?: string;
  cssClasses?: string;
  link?:
    | { type: "custom"; url: string }
    | { type: "collection"; referenceCollection: string; referenceId?: string }
    | { type: "page" | "post" | "taxonomy"; referenceId: string; referenceCollection?: string };
}

/** A menu's flat item list in saved order. Use parentId to reconstruct its hierarchy. */
export interface EmDashMenuDetails extends EmDashMenuInfo {
  /** Identifies the saved destination and its links. Absent for unsaved menus and pending item edits. */
  itemsVersion?: string;
  items: (EmDashMenuItem & {
    id: string;
    parentId: string | null;
    sortOrder: number;
    /** Identifies this link and its descendants. Absent on unverifiable legacy cycles. */
    subtreeVersion?: string;
  })[];
}

/** Read-only access to one localized menu and its item hierarchy. */
export interface EmDashMenu {
  /** Reads the menu and its ordered items. */
  read(): Promise<EmDashMenuDetails>;
}

/** A localized menu opened through Layout. Writes target the current name. */
export interface EmDashLayoutMenu extends EmDashMenu {
  /** Changes the display label. */
  rename(label: string): Promise<void>;

  /** Adds an item, optionally under another item in this menu. */
  addItem(item: EmDashMenuItem, parentId?: string): Promise<string>;

  /** Updates one item. Changing link replaces the entire destination. */
  updateItem(id: string, patch: EmDashMenuItemChanges): Promise<void>;

  /** Deletes an item and every descendant. Pass the selected item's subtreeVersion from read(). */
  deleteItem(id: string, expectedSubtreeVersion: string): Promise<void>;

  /** Sets integer positions from 0 to 2147483647 and parents. Parent IDs must belong to this menu and form no cycles. */
  reorder(items: { id: string; parentId: string | null; sortOrder: number }[]): Promise<void>;

  /** Requires MCP. Deletes every destination item. To copy a menu with its nesting intact,
   * pass the source's items and the destination's itemsVersion from read(). Only a new,
   * unsaved empty menu may omit the version. Reread and reconcile changes before retrying. */
  replaceItems(items: EmDashMenuReplacementItem[], expectedItemsVersion?: string): Promise<void>;

  /** Deletes the menu and all links. Wait for pending edits, then pass itemsVersion from read(). */
  delete(expectedItemsVersion: string): Promise<void>;
}

/** A reusable content section. */
export interface EmDashSectionInput {
  slug: string;
  title: string;
  content: EmDashObject[];
  keywords?: string[];
  description?: string;
  /** Set the preview image by media ID. Null means no image on creation. Pending edits show
   * the ID until EmDash returns its URL. */
  previewMediaId?: string | null;
  source?: "user" | "import";
  themeId?: string;
}

/** A stored section including theme-defined sections. */
export interface EmDashSectionInfo extends Omit<EmDashSectionInput, "source"> {
  id: string;
  /** Returned by read() when the block list is available. Pass this when replacing content. */
  contentFingerprint?: string;
  /** Site-relative URL of the saved preview image. */
  previewUrl?: string;
  source: "theme" | "user" | "import";
}

/** A read-only binding to one section. Reopen the binding if its slug changes. */
export interface EmDashSection {
  /** Reads the section and its block contents. */
  read(): Promise<EmDashSectionInfo>;
}

/** Use the section ID and fingerprint from the same read that supplied the blocks being edited. */
export type EmDashSectionPatch = Partial<
  Omit<EmDashSectionInput, "source" | "themeId" | "content">
> &
  (
    | { content: EmDashObject[]; expectedContentFingerprint: string; expectedSectionId: string }
    | { content?: undefined; expectedContentFingerprint?: undefined; expectedSectionId?: undefined }
  );

/** A section opened through Layout. EmDash addresses writes by the current slug. */
export interface EmDashLayoutSection extends EmDashSection {
  /** Content replaces the entire block list. Reread it if the saved blocks change.
   * Replacing a saved preview requires review. Pass null to clear it. Combine edits with
   * a rename or wait and reopen by the new slug before submitting another change. */
  update(patch: EmDashSectionPatch): Promise<void>;

  /** Deletes a saved user or imported section. Theme sections cannot be deleted. */
  delete(): Promise<void>;
}

/** A widget's content or its menu/component configuration. */
export interface EmDashWidget {
  type: "content" | "menu" | "component";
  title?: string;
  content?: EmDashObject[];
  menuName?: string;
  componentId?: string;
  componentProps?: EmDashObject;
}

/** Read-only access to one named widget area and its ordered widgets. */
export interface EmDashWidgetArea {
  /** Reads this area and its widgets. A pending area or widget edit has no saved widgetsVersion. */
  read(): Promise<{
    name: string;
    label: string;
    widgets: (EmDashWidget & { id: string })[];
    widgetsVersion?: string;
  }>;
}

/** A widget area opened through Layout. Writes target the current name. */
export interface EmDashLayoutWidgetArea extends EmDashWidgetArea {
  /** Adds a widget and returns its ID. */
  addWidget(widget: EmDashWidget): Promise<string>;

  /** Updates an existing widget in this area. */
  updateWidget(id: string, patch: Partial<EmDashWidget>): Promise<void>;

  /** Removes one widget. */
  deleteWidget(id: string): Promise<void>;

  /** Sets the complete order. Include every widget ID from read() exactly once. */
  reorder(ids: string[]): Promise<void>;

  /** Deletes the area and every widget in it. Pass widgetsVersion from the saved area's read(). */
  delete(expectedWidgetsVersion: string): Promise<void>;
}

/** Visitor comment visible on an entry. */
export interface EmDashPublicComment {
  id: string;
  /** The parent may be on another page. Top-level comments have no parent. */
  parentId: string | null;
  authorName: string;
  body: string;
  createdAt: string;
  replies?: EmDashPublicComment[];
}

/** The moderation status of a visitor comment. */
export type EmDashCommentStatus = "pending" | "approved" | "spam" | "trash";

/** A moderator's view of a submitted comment. */
export interface EmDashModeratedComment {
  id: string;
  collection: string;
  contentId: string;
  body: string;
  authorName: string;
  authorEmail: string;
  status: EmDashCommentStatus;
  createdAt: string;
}

/**
 * Site-wide visitor comment moderation. Permanent deletion removes all replies across
 * statuses. While a deletion is pending, comments, inboxes and counts cannot be read.
 */
export interface EmDashModeration {
  /** Lists the pending inbox by default. Filter by status, collection and text. Continue until next() returns null. */
  list(options?: {
    status?: EmDashCommentStatus;
    collection?: string;
    search?: string;
  }): Promise<EmDashCursor<EmDashModeratedComment>>;

  /** Counts comments in each moderation status. */
  counts(): Promise<Record<EmDashCommentStatus, number>>;

  /** Reads one comment for moderation. */
  get(id: string): Promise<EmDashModeratedComment>;

  /** Changes one comment's moderation status. */
  setStatus(id: string, status: EmDashCommentStatus): Promise<void>;

  /** Applies one decision to 1–100 comments. Deleting also removes all their replies. */
  bulk(ids: string[], action: "approve" | "spam" | "trash" | "delete"): Promise<void>;

  /** Permanently deletes the comment and all replies, regardless of status. */
  delete(id: string): Promise<void>;
}

/** Site configuration plus the site's administrative resource areas. */
export interface EmDashAdministration {
  /** Reads the site's branding, SEO and localization settings. */
  settings(): Promise<EmDashSettings>;

  /** Updates only the supplied site settings. */
  updateSettings(patch: Partial<EmDashSettings>): Promise<void>;

  /** Invalidates the whole cache or the selected entries, paths and tags. */
  invalidateCache(
    target:
      | { all: true }
      | { entries?: { collection: string; id: string }[]; paths?: string[]; tags?: string[] },
  ): Promise<void>;

  /** Opens redirect rules and missing-page logs. */
  redirects(): Promise<EmDashRedirects>;

  /** Opens user accounts and the signup domain policy. */
  users(): Promise<EmDashUsers>;

  /** Opens search and media index maintenance. */
  maintenance(): Promise<EmDashMaintenance>;
}

/** Site settings. Image references use a media ID. Empty optional settings may be absent. */
export interface EmDashSettings {
  title: string;
  tagline?: string;
  url?: string;
  staging?: boolean;
  postsPerPage?: number;
  dateFormat?: string;
  timezone?: string;
  logo?: { mediaId: string; alt?: string } | null;
  favicon?: { mediaId: string; alt?: string } | null;
  social?: Record<string, string>;
  seo?: EmDashObject;
}

/** An EmDash redirect or terminal response rule. Destinations for redirects are site-relative paths. */
export interface EmDashRedirectRule {
  source: string;
  destination?: string;
  type?: 301 | 302 | 307 | 308 | 410 | 451;
  enabled?: boolean;
  groupName?: string | null;
}

/** Routing rules and private 404 logs. */
export interface EmDashRedirects {
  /** Searches saved sources and destinations using the site's matching rules.
   * Unsaved path changes must match literally. Search again once they are saved for site-specific case matching. */
  list(options?: {
    search?: string;
    group?: string;
    enabled?: boolean;
    auto?: boolean;
  }): Promise<EmDashCursor<EmDashRedirectRule & { id: string }>>;

  /** Reads one rule and its hit count. */
  get(id: string): Promise<EmDashRedirectRule & { id: string; hits: number }>;

  /** Creates a rule and returns its ID. */
  create(rule: EmDashRedirectRule): Promise<string>;

  /** Changes one rule. Submit the change again if the rule's configuration changes before it is saved. */
  update(id: string, patch: Partial<EmDashRedirectRule>): Promise<void>;

  /** Removes a rule. */
  delete(id: string): Promise<void>;

  /** Lists individual 404 events. Referrers, user agents and client IPs can be personal data. */
  missingPages(search?: string): Promise<
    EmDashCursor<{
      path: string;
      createdAt: string;
      referrer: string | null;
      userAgent: string | null;
      ip: string | null;
    }>
  >;

  /** Groups missing pages by path. */
  missingPageCounts(limit?: number): Promise<{ path: string; count: number }[]>;

  /** Removes events older than the ISO 8601 timestamp. */
  pruneMissingPages(olderThan: string): Promise<void>;

  /** Clears the entire 404 log. */
  clearMissingPages(): Promise<void>;
}

/** EmDash roles in increasing order of access. */
export type EmDashRole = "subscriber" | "contributor" | "author" | "editor" | "admin";

/** Directory identity and account state. */
export interface EmDashUserInfo {
  id: string;
  name: string | null;
  email: string;
  role: EmDashRole;
  disabled: boolean;
}

/** Site access and signup policies. */
export interface EmDashUsers {
  /** Role and search filters use saved profiles until pending changes apply. */
  list(options?: { search?: string; role?: EmDashRole }): Promise<EmDashCursor<EmDashUserInfo>>;

  /** Reads an individual account's profile and login metadata. */
  get(id: string): Promise<EmDashUserInfo & { lastLogin: string | null }>;

  /** Updates a user's profile or role. */
  update(id: string, patch: { name?: string; email?: string; role?: EmDashRole }): Promise<void>;

  /**
   * Disabling an account revokes every app authorization that user gave on the site.
   * Re-enabling it does not restore them. Affected integrations must reconnect.
   */
  setEnabled(id: string, enabled: boolean): Promise<void>;

  /** Lists signup domains and default roles, including pending changes. */
  listDomains(): Promise<{ domain: string; defaultRole: EmDashRole; enabled: boolean }[]>;

  /** Adds an enabled signup domain. Wait until EmDash has saved it and reread listDomains() before editing or deleting it. */
  addDomain(domain: string, defaultRole: EmDashRole): Promise<void>;

  /** Updates a domain's signup policy. */
  updateDomain(
    domain: string,
    patch: { defaultRole?: EmDashRole; enabled?: boolean },
  ): Promise<void>;

  /** Removes a signup domain. */
  deleteDomain(domain: string): Promise<void>;
}

/** A unit of media-index background work. Deleted collections have no contentId. */
export interface EmDashMediaJob {
  collectionId: string;
  /** The saved slug remains available even after the collection leaves the registry. Retry by ID. */
  collectionSlug: string;
  contentId?: string;
  state: "pending" | "retry" | "leased" | "failed";
  /** Collection deletion phase, absent for media indexing. */
  phase?: string;
  nextAttemptAt: string;
  leaseExpiresAt: string | null;
  updatedAt: string;
  attempts?: number;
}

/** Administrative search indexing and media usage maintenance. Advance methods run one bounded step. */
export interface EmDashMaintenance {
  /** Lists uses of a library asset across entries and site settings, including index coverage. */
  usage(id: string): Promise<EmDashMediaUsageCursor>;

  /** Reads search configuration and indexing statistics. */
  searchStats(): Promise<Record<string, { indexed: number; lastRebuilt?: string }>>;

  /** Sets search enablement, field weights and tokenizer on a collection. */
  configureSearch(
    collection: string,
    config: {
      enabled: boolean;
      weights?: Record<string, number>;
      tokenizer?: "porter unicode61" | "unicode61" | "trigram";
    },
  ): Promise<void>;

  /** Rebuilding drops the collection’s search index. Public results may be missing until it succeeds. */
  rebuildSearch(collection: string): Promise<void>;

  /** Repairs the media index across the site or within one collection. */
  repairMediaUsage(collection?: string): Promise<void>;

  /** Reads media index coverage and progress. */
  mediaProgress(): Promise<{ status: string; readyCollections: number; totalCollections: number }>;

  /** This site-wide step can advance pending collection deletions and
   * permanently drop their content tables before indexing media. Stop after one step.
   * Read mediaProgress() and collectionDeletions(state) once it has run. */
  advanceMediaIndex(): Promise<void>;

  /** Reads the index's activation state. */
  mediaActivation(): Promise<{
    state: "expanded" | "activating" | "active";
    lastErrorCode: string | null;
    activatedAt: string | null;
  }>;

  /** Runs one activation step after the deployment's old media writers have drained. */
  advanceMediaActivation(options: { writersDrained: true }): Promise<void>;

  /** Lists pending, leased, retrying or failed media-index jobs. */
  mediaWork(collection: string): Promise<EmDashCursor<EmDashMediaJob & { contentId: string }>>;

  /** Retries one job identified by the collection and entry from mediaWork(). */
  retryMediaWork(collectionId: string, contentId: string): Promise<void>;

  /** Lists collection deletion jobs in one state. Defaults to failed. Check pending, leased and retry for ongoing work. */
  collectionDeletions(
    state?: "pending" | "retry" | "leased" | "failed",
  ): Promise<EmDashCursor<EmDashMediaJob>>;

  /** Resumes the deletion for the identified collection. */
  retryCollectionDeletion(collectionId: string): Promise<void>;
}

/**
 * Portable site packages. To copy a site, pass the export manifest unchanged to createImport(),
 * then upload the requested files to the destination, analyze, review the plan and execute it.
 */
export interface EmDashTransfers {
  /** Reads supported package features and import blockers. Check limits.maxBlobBytes before staging an import. The limits already allow for this binding's 16 MiB cap on each file. */
  capabilities(): Promise<{
    formatVersions: string[];
    features: string[];
    limits: Record<string, number>;
    empty: boolean;
    blockers: EmDashObject[];
  }>;

  /** Opens the export history for this site. */
  listExports(): Promise<EmDashCursor<EmDashTransferStatus>>;

  /** Reopens an export by the saved request ID or its EmDash operation ID. */
  getExport(id: string): Promise<EmDashExport>;

  /** Starts a site export. Set comments to false to omit comments and reactions. */
  startExport(options?: { comments?: boolean }): Promise<EmDashExport>;

  /** Lists existing imports, including interrupted operations. */
  listImports(): Promise<EmDashCursor<EmDashTransferStatus>>;

  /** Reopens an import by the saved request ID or its EmDash operation ID. */
  getImport(id: string): Promise<EmDashImport>;

  /** Requires transfer:analyze and an empty destination site. Stages the original manifest.json bytes, up to 8 MiB. */
  createImport(manifest: Uint8Array): Promise<EmDashImport>;
}

/**
 * Progress of one site transfer. If EmDash requires a decision in its admin panel,
 * follow the supplied link and call resumeAfterReview() on the same operation afterwards.
 * expiresAt is the initial deadline for that decision. EmDash can extend it when an administrator accepts.
 * Without a transfer permission, EmDash may withhold status until the accepted request has been used.
 */
export type EmDashTransferStatus =
  | { state: "awaitingReview"; id: string; adminUrl: string; expiresAt: string }
  | {
      state:
        | "pending"
        | "running"
        | "complete"
        | "expired"
        | "failed"
        | "uploading"
        | "analyzing"
        | "planned"
        | "verifying"
        | "cancelled"
        | "abandoned";
      id: string;
      stage: string | null;
      progress: { done: number; total: number } | null;
      errorCode?: string;
      packageDigest?: string;
      planDigest?: string;
      /** The last plan read after analysis exceeded the 8 MiB plan and 64 KiB envelope allowance.
       * Check plan() again before reducing the package. Another administrator can replace the plan. */
      planResponseTooLarge?: true;
      /** Wait this many milliseconds before another step. On status(), this includes any remaining delay from the last step on this binding. */
      nextRequestInMs?: number | null;
    };

/** One export. Reading progress leaves the operation at its current step. */
export interface EmDashExport {
  /** Save this ID before ending the turn. Use getExport(id) on this binding to resume on the next turn. */
  getId(): Promise<string>;

  /** Checks the current export state. */
  status(): Promise<EmDashTransferStatus>;

  /** Continues the original export request following review in EmDash. */
  resumeAfterReview(): Promise<void>;

  /** Advances a pending or running export by one bounded step. Stop after one step. Read status() on the next turn before advancing again. */
  advance(): Promise<void>;

  /** Reads the completed export's original manifest bytes, up to 8 MiB. Download access is required. */
  manifest(): Promise<Uint8Array>;

  /** Streams one file named in this export's manifest. */
  file(path: string): Promise<ReadableStream<Uint8Array>>;

  /** Streams the complete export archive. */
  archive(): Promise<ReadableStream<Uint8Array>>;
}

/** The exact source and destination choices reviewed before a site import. */
export interface EmDashImportChoices {
  /** Map each source principal ID to a destination user ID, or null to drop its attribution. */
  principalMappings?: Record<string, string | null>;
  siteTitle?: "package" | "target";
  siteTagline?: "package" | "target";
}

/** Import analysis for the staged files and the chosen mappings. */
export interface EmDashImportPlan {
  packageDigest: string;
  planDigest: string;
  counts: Record<string, number>;
  principals: { id: string; displayName: string; suggestedUserId?: string; references: number }[];
  /** Source and destination values when analyzed, up to 4096 characters each. */
  settings: {
    title: { package?: string; target?: string };
    tagline: { package?: string; target?: string };
  };
  choices: EmDashImportChoices;
  warnings: { code: string; message: string }[];
  /** Resolve all blockers before executing. plan_too_large means the stored plan exceeds 8 MiB. */
  blockers: { code: string; message: string }[];
  transformations: EmDashObject[];
}

/** One import. Analysis and execution use separate steps. */
export interface EmDashImport {
  /** Save this ID before ending the turn. Use getImport(id) on this binding to resume on the next turn. */
  getId(): Promise<string>;

  /** Checks the saved plan when EmDash allows a status read. Otherwise a pending review is
   * verified on resume. If planned with stage reserve, execution has already been
   * requested. Continue with advance(). Otherwise read plan() and call execute() again
   * with its current digests. */
  status(): Promise<EmDashTransferStatus>;

  /** Lists declared files awaiting upload, with expected lengths and SHA-256 digests. It does not recheck stored bytes. */
  missingFiles(): Promise<EmDashCursor<{ path: string; bytes: number; sha256: string }>>;

  /**
   * Requires transfer:analyze. Uploads the exact path returned by missingFiles(). If EmDash
   * reports a mismatch after upload, check status(). While still uploading, verify the original
   * bytes against the package manifest and index. Ask the user to discard the failed upload
   * before resubmitting those bytes for the same path, even if missingFiles() omits it.
   * EmDash verifies an intact file or repairs a damaged one.
   * A file can be at most 16 MiB, including streams. Check capabilities().limits.maxBlobBytes
   * before creating an import because the destination may allow less.
   */
  uploadFile(path: string, bytes: Uint8Array | ReadableStream<Uint8Array>): Promise<void>;

  /**
   * Requires transfer:analyze. Run analyze() without choices, one step per turn, until
   * status() reports planned. Read plan() and compare settings and author mappings.
   * Submit analyze({ planDigest, choices }) separately using the digest from that read.
   * Include all choices to keep before execution. EmDash resets omitted values to
   * defaults. Reread plan() once the choices are saved for the new digest before executing.
   */
  analyze(edit?: { planDigest: string; choices: EmDashImportChoices }): Promise<void>;

  /** Reads the analyzed plan, including blockers and both digests needed to execute it.
   * The complete plan is checked against its digest before its summary is returned. Reread on a digest mismatch. */
  plan(): Promise<EmDashImportPlan>;

  /**
   * Reads the full private plan as verified canonical UTF-8 bytes, up to 8 MiB.
   * Requires plan read access on this import, even after an administrator accepted a one-time execution.
   * Call plan() to review the choices and digests. If a separate execution binding
   * lacks plan access, pass these bytes unchanged as the third argument to execute().
   */
  canonicalPlan(): Promise<Uint8Array>;

  /** Starts the reviewed import. With only transfer:analyze, EmDash asks an administrator for
   * a one-time decision: check status() for it. If the connection cannot read the plan, supply
   * the bytes from canonicalPlan() on a binding that can, so their size and SHA-256 digest
   * are verified first. EmDash suspends ordinary content writes during execution. */
  execute(packageDigest: string, planDigest: string, canonicalPlan?: Uint8Array): Promise<void>;

  /** Continues the same import request following review in EmDash. */
  resumeAfterReview(): Promise<void>;

  /**
   * Runs one step with the package and plan that execute() started on this binding.
   * For an import started elsewhere or a changed plan, first read plan() and review its
   * mappings and settings, then supply both digests. Stop after one step
   * and read status() on the next turn before advancing again.
   */
  advance(reviewed?: { packageDigest: string; planDigest: string }): Promise<void>;

  /** Requests cancellation. Requires transfer:execute. */
  cancel(): Promise<void>;

  /** Requires transfer:execute. Releases a failed or cancelled import. Already imported data can remain on the site. */
  abandon(): Promise<void>;

  /** Reads the verification receipt of a completed import. */
  receipt(): Promise<{
    operationId: string;
    packageDigest: string;
    planDigest: string;
    originSiteId: string;
    targetSiteId: string;
    logicalDigest: string;
    receiptDigest: string;
    completedAt: string;
    counts: Record<string, number>;
    warnings: { code: string; message: string }[];
  }>;
}

/** The exact plugin tools chosen for this connection. Tool names include the full plugin prefix. */
export interface EmDashPluginTools {
  /** Lists selected tools. Skip tools marked needsReselection and use getTool(name) before calling. */
  list(): Promise<{ name: string; description?: string; needsReselection?: boolean }[]>;

  /** Reads one selected tool's description and JSON input schema. */
  getTool(name: string): Promise<{ name: string; description?: string; inputSchema: EmDashObject }>;

  /** Starts a call with arguments matching the chosen tool's schema. */
  call(name: string, input: EmDashObject): Promise<EmDashPluginCall>;

  /** Reopens a previous call on this binding by its saved ID without resubmitting it. */
  getCall(id: string): Promise<EmDashPluginCall>;
}

/** The result of one plugin call. If pending, stop here and read the result on the next turn. */
export interface EmDashPluginCall {
  /** Save this ID before ending the turn. On the next turn use getCall(id).result(). */
  getId(): Promise<string>;

  /** The binding retains its last 100 settled calls. Outputs over 128 KiB are omitted.
   * If expired, the outcome is unavailable. Check EmDash before repeating a call. */
  result(): Promise<
    | { state: "pending" }
    | { state: "complete"; text: string; data?: EmDashValue; omitted?: true }
    | { state: "expired"; message: string }
    | { state: "failed"; message: string }
  >;
}
