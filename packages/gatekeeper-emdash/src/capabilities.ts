import { RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import type * as T from "./types";
import type { Session, Pager } from "./session";
import { temporary } from "./wire";
import type { Root } from "./resources";

// Only the methods of the selected class cross the RPC boundary. Internal state is
// held in private slots, including on cursors and handles returned by other handles.
@validateRpc<Pages<unknown[] | T.EmDashMediaUsage>>()
class Pages<Page extends object> extends RpcTarget {
  #reader: Pager<Page>;
  constructor(reader: Pager<Page>) {
    super();
    this.#reader = reader;
  }
  next(): Promise<Page | null> {
    return this.#reader.next();
  }
  [Symbol.dispose]() {
    this.#reader.close();
  }
}

@validateRpc()
class Site extends RpcTarget implements T.EmDashSite {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async listCollections(): Promise<T.EmDashCollectionSummary[]> {
    return this.#s.read("listCollections");
  }

  async getCollection(slug: string): Promise<T.EmDashCollection> {
    return new Collection(this.#s.child("Collection", slug));
  }

  async search(
    query: string,
    options?: T.EmDashSearchOptions,
  ): Promise<T.EmDashCursor<T.EmDashSearchHit>> {
    return new Pages(this.#s.pages("search", { query, options }));
  }

  async suggest(
    query: string,
    locale?: string,
  ): Promise<{ collection: string; id: string; title: string; url?: string }[]> {
    return this.#s.read("suggest", { query, locale });
  }

  async media(): Promise<T.EmDashMediaLibrary> {
    return new MediaLibrary(this.#s.child("MediaLibrary"));
  }

  async bylines(): Promise<T.EmDashBylines> {
    return new Bylines(this.#s.child("Bylines"));
  }

  async taxonomies(): Promise<T.EmDashTaxonomies> {
    return new Taxonomies(this.#s.child("Taxonomies"));
  }

  async layout(): Promise<T.EmDashLayout> {
    return new Layout(this.#s.child("Layout"));
  }
}

@validateRpc()
class Collection extends RpcTarget implements T.EmDashCollection {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async getSchema(): Promise<T.EmDashCollectionSchema> {
    return this.#s.read("getSchema");
  }

  async listEntries(options?: {
    status?: T.EmDashStatus;
    locale?: string;
    orderBy?: string;
    order?: "asc" | "desc";
    query?: string;
    authorId?: string;
    bylines?: string[] | "none";
    includeInferredBylines?: boolean;
    date?: { field: "createdAt" | "updatedAt" | "publishedAt"; from?: string; to?: string };
    /** AND-combined conditions on indexed fields. */
    fieldFilters?: Record<string, T.EmDashFieldFilter>;
  }): Promise<T.EmDashCursor<T.EmDashEntrySummary>> {
    return new Pages(this.#s.pages("listEntries", { options }));
  }

  async getEntry(id: string): Promise<T.EmDashCollectionEntry> {
    return new Entry(this.#s.child("Entry", id));
  }

  async createDraft(input: T.EmDashNewEntry): Promise<T.EmDashCollectionEntry> {
    const idCreated = await this.#s.write("createDraft", { input });
    return new Entry(this.#s.child("Entry", idCreated));
  }

  async search(
    query: string,
    options?: T.EmDashSearchOptions,
  ): Promise<T.EmDashCursor<T.EmDashSearchHit>> {
    return new Pages(this.#s.pages("search", { query, options }));
  }

  async listAuthors(): Promise<T.EmDashPerson[]> {
    return this.#s.read("listAuthors");
  }

  async duplicate(entryId: string): Promise<T.EmDashCollectionEntry> {
    const idCreated = await this.#s.write("duplicate", { entryId });
    return new Entry(this.#s.child("Entry", idCreated));
  }

  async translations(entryId: string): Promise<T.EmDashEntrySummary[]> {
    return this.#s.read("translations", { entryId });
  }

  async createTranslation(
    entryId: string,
    input: T.EmDashDraftInput & { locale: string },
  ): Promise<T.EmDashCollectionEntry> {
    const idCreated = await this.#s.write("createTranslation", { entryId, input });
    return new Entry(this.#s.child("Entry", idCreated));
  }

  async listTrash(options?: {
    locale?: string;
  }): Promise<T.EmDashCursor<T.EmDashEntrySummary & { deletedAt: string }>> {
    return new Pages(this.#s.pages("listTrash", { options }));
  }

  async getTrashedEntry(id: string): Promise<T.EmDashTrashedEntry> {
    return new TrashedEntry(this.#s.child("TrashedEntry", id));
  }
}

@validateRpc()
class Entry extends RpcTarget implements T.EmDashCollectionEntry {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async getSchema(): Promise<T.EmDashCollectionSchema> {
    return this.#s.read("getSchema");
  }

  async getId(): Promise<string> {
    return this.#s.ref.id!;
  }

  async read(options?: { richText?: "portableText" | "markdown" }): Promise<T.EmDashEntryDetails> {
    return this.#s.read("read", { options });
  }

  async compare(): Promise<{
    hasChanges: boolean;
    published: T.EmDashFields | null;
    draft: T.EmDashFields | null;
    revision: string;
  }> {
    return this.#s.read("compare");
  }

  async update(revision: string, changes: T.EmDashEntryChanges): Promise<void> {
    await this.#s.write("update", { revision, changes });
  }

  async publish(revision: string, options?: { publishedAt?: string }): Promise<void> {
    await this.#s.write("publish", { revision, options });
  }

  async unpublish(revision: string): Promise<void> {
    await this.#s.write("unpublish", { revision });
  }

  async schedule(revision: string, at: string): Promise<void> {
    await this.#s.write("schedule", { revision, at });
  }

  async unschedule(): Promise<void> {
    await this.#s.write("unschedule");
  }

  async discardDraft(revision: string): Promise<void> {
    await this.#s.write("discardDraft", { revision });
  }

  async trash(): Promise<T.EmDashTrashedEntry> {
    const idCreated = await this.#s.write("trash");
    return new TrashedEntry(this.#s.child("TrashedEntry", idCreated));
  }

  async revisions(limit?: number): Promise<T.EmDashRevision[]> {
    return this.#s.read("revisions", { limit });
  }

  async restoreRevision(revisionId: string): Promise<void> {
    await this.#s.write("restoreRevision", { revisionId });
  }

  async references(field?: string): Promise<Record<string, { ids: string[]; complete: boolean }>> {
    return this.#s.read("references", { field });
  }

  async terms(taxonomy: string): Promise<{
    terms: T.EmDashTermSummary[];
    unresolved: { translationGroup: string; availableLocales: string[] }[];
    expectedTermIds: string[];
  }> {
    return this.#s.read("terms", { taxonomy });
  }

  async setTerms(taxonomy: string, termIds: string[], expectedTermIds: string[]): Promise<void> {
    await this.#s.write("setTerms", { taxonomy, termIds, expectedTermIds });
  }

  async lockStatus(): Promise<T.EmDashLock> {
    return this.#s.read("lockStatus");
  }

  async acquireLock(options?: { takeover?: boolean }): Promise<void> {
    await this.#s.write("acquireLock", { options });
  }

  async releaseLock(): Promise<void> {
    await this.#s.write("releaseLock");
  }

  async discussion(): Promise<T.EmDashCollectionDiscussion> {
    return new Discussion(this.#s.child("Discussion"));
  }

  async comments(): Promise<T.EmDashCursor<T.EmDashPublicComment>> {
    return new Pages(this.#s.pages("comments"));
  }

  async postComment(input: {
    body: string;
    authorName: string;
    authorEmail: string;
    parentId?: string;
  }): Promise<void> {
    await this.#s.write("postComment", { input });
  }
}

@validateRpc()
class TrashedEntry extends RpcTarget implements T.EmDashTrashedEntry {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async restore(): Promise<T.EmDashEntry> {
    const idCreated = await this.#s.write("restore");
    return new Entry(this.#s.child("Entry", idCreated));
  }

  async deletePermanently(expectedDeletedAt: string): Promise<void> {
    await this.#s.write("deletePermanently", { expectedDeletedAt });
  }
}

@validateRpc()
class Discussion extends RpcTarget implements T.EmDashCollectionDiscussion {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async list(status?: "open" | "resolved" | "all"): Promise<T.EmDashCursor<T.EmDashThreadDetails>> {
    return new Pages(this.#s.pages("list", { status }));
  }

  async findPeople(query: string): Promise<T.EmDashPerson[]> {
    return this.#s.read("findPeople", { query });
  }

  async start(body: string, options?: T.EmDashDiscussionStartOptions): Promise<T.EmDashThread> {
    const idCreated = await this.#s.write("start", { body, options });
    return new Thread(this.#s.child("Thread", idCreated));
  }

  async getThread(id: string): Promise<T.EmDashThread> {
    return new Thread(this.#s.child("Thread", id));
  }

  async updateAnchors(
    revision: string,
    changes: { threadId: string; anchor: T.EmDashAnchor; state: "attached" | "orphaned" }[],
  ): Promise<void> {
    await this.#s.write("updateAnchors", { revision, changes });
  }
}

@validateRpc()
class Thread extends RpcTarget implements T.EmDashThread {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async getId(): Promise<string> {
    return this.#s.ref.id!;
  }

  async reply(body: string): Promise<void> {
    await this.#s.write("reply", { body });
  }

  async editComment(id: string, body: string): Promise<void> {
    await this.#s.write("editComment", { id, body });
  }

  async deleteComment(id: string): Promise<void> {
    await this.#s.write("deleteComment", { id });
  }

  async setStatus(status: "open" | "resolved"): Promise<void> {
    await this.#s.write("setStatus", { status });
  }

  async delete(): Promise<void> {
    await this.#s.write("delete");
  }
}

@validateRpc()
class Schema extends RpcTarget implements T.EmDashSchema {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async listCollections(): Promise<T.EmDashCollectionSummary[]> {
    return this.#s.read("listCollections");
  }

  async getCollection(slug: string): Promise<T.EmDashCollectionModel> {
    return new CollectionModel(this.#s.child("CollectionModel", slug));
  }

  async createCollection(
    slug: string,
    options: T.EmDashNewCollection,
  ): Promise<T.EmDashCollectionModel> {
    const idCreated = await this.#s.write("createCollection", { slug, options });
    return new CollectionModel(this.#s.child("CollectionModel", idCreated));
  }

  async deleteCollection(slug: string): Promise<void> {
    await this.#s.write("deleteCollection", { slug });
  }

  async reorderCollections(slugs: string[]): Promise<void> {
    await this.#s.write("reorderCollections", { slugs });
  }

  async listOrphans(): Promise<string[]> {
    return this.#s.read("listOrphans");
  }

  async registerOrphan(
    slug: string,
    options?: { label?: string; labelSingular?: string; description?: string },
  ): Promise<T.EmDashCollectionModel> {
    const idCreated = await this.#s.write("registerOrphan", { slug, options });
    return new CollectionModel(this.#s.child("CollectionModel", idCreated));
  }

  async listBlockTypes(): Promise<{ slug: string; label: string }[]> {
    return this.#s.read("listBlockTypes");
  }

  async getBlockType(slug: string): Promise<T.EmDashBlockType> {
    return new BlockType(this.#s.child("BlockType", slug));
  }

  async createBlockType(
    slug: string,
    definition: T.EmDashBlockDefinition,
  ): Promise<T.EmDashBlockType> {
    const idCreated = await this.#s.write("createBlockType", { slug, definition });
    return new BlockType(this.#s.child("BlockType", idCreated));
  }
}

@validateRpc()
class CollectionModel extends RpcTarget implements T.EmDashCollectionModel {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<T.EmDashCollectionSchema & T.EmDashCollectionSettings> {
    return this.#s.read("read");
  }

  async update(settings: T.EmDashCollectionSettings): Promise<void> {
    await this.#s.write("update", { settings });
  }

  async listFields(): Promise<T.EmDashStoredField[]> {
    return this.#s.read("listFields");
  }

  async getField(slug: string): Promise<T.EmDashStoredField> {
    return this.#s.read("getField", { slug });
  }

  async addField(field: T.EmDashFieldDefinition): Promise<void> {
    await this.#s.write("addField", { field });
  }

  async updateField(
    slug: string,
    patch: Partial<Omit<T.EmDashFieldDefinition, "slug">>,
  ): Promise<void> {
    await this.#s.write("updateField", { slug, patch });
  }

  async deleteField(slug: string): Promise<void> {
    await this.#s.write("deleteField", { slug });
  }

  async reorderFields(slugs: string[]): Promise<void> {
    await this.#s.write("reorderFields", { slugs });
  }
}

@validateRpc()
class BlockType extends RpcTarget implements T.EmDashBlockType {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<T.EmDashBlockTypeDetails> {
    return this.#s.read("read");
  }

  async update(
    expectedFingerprint: string,
    patch: Partial<T.EmDashBlockDefinition> & { breaking?: boolean },
  ): Promise<void> {
    await this.#s.write("update", { expectedFingerprint, patch });
  }

  async activate(version: number, expectedFingerprint: string): Promise<void> {
    await this.#s.write("activate", { version, expectedFingerprint });
  }
}

@validateRpc()
class MediaLibrary extends RpcTarget implements T.EmDashMediaLibrary {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async list(options?: {
    query?: string;
    mimeType?: string;
    unfiledOnly?: boolean;
  }): Promise<T.EmDashCursor<T.EmDashMediaDetails>> {
    return new Pages(this.#s.pages("list", { options }));
  }

  async getAsset(id: string): Promise<T.EmDashLibraryAsset> {
    return new LibraryAsset(this.#s.child("Asset", id));
  }

  async upload(
    file: T.EmDashFile,
    options?: T.EmDashUploadOptions & { folderId?: string },
  ): Promise<T.EmDashLibraryAsset> {
    const idCreated = await this.#s.write("upload", { file, options });
    return new LibraryAsset(this.#s.child("Asset", idCreated));
  }

  async listFolders(query?: string): Promise<T.EmDashCursor<T.EmDashFolderInfo>> {
    return new Pages(this.#s.pages("listFolders", { query }));
  }

  async getFolder(id: string): Promise<T.EmDashMediaFolder> {
    return new MediaFolder(this.#s.child("MediaFolder", id));
  }

  async createFolder(name: string): Promise<T.EmDashMediaFolder> {
    const idCreated = await this.#s.write("createFolder", { name });
    return new MediaFolder(this.#s.child("MediaFolder", idCreated));
  }

  async move(id: string, folderId: string | null): Promise<void> {
    await this.#s.write("move", { id, folderId });
  }
}

@validateRpc()
class MediaFolder extends RpcTarget implements T.EmDashMediaFolder {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<T.EmDashFolderInfo> {
    return this.#s.read("read");
  }

  async list(options?: {
    query?: string;
    mimeType?: string;
  }): Promise<T.EmDashCursor<T.EmDashMediaDetails>> {
    return new Pages(this.#s.pages("list", { options }));
  }

  async getAsset(id: string): Promise<T.EmDashFolderAsset> {
    return new FolderAsset(this.#s.child("Asset", id));
  }

  async upload(file: T.EmDashFile, options?: T.EmDashUploadOptions): Promise<T.EmDashFolderAsset> {
    const idCreated = await this.#s.write("upload", { file, options });
    return new FolderAsset(this.#s.child("Asset", idCreated));
  }

  async rename(name: string): Promise<void> {
    await this.#s.write("rename", { name });
  }

  async delete(): Promise<void> {
    await this.#s.write("delete");
  }
}

@validateRpc()
class FolderAsset extends RpcTarget implements T.EmDashFolderAsset {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<T.EmDashMediaDetails> {
    return this.#s.read("read");
  }

  async download(): Promise<ReadableStream<Uint8Array>> {
    return this.#s.read("download");
  }
}

@validateRpc()
class Asset extends RpcTarget implements T.EmDashAsset {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<T.EmDashMediaDetails> {
    return this.#s.read("read");
  }

  async download(): Promise<ReadableStream<Uint8Array>> {
    return this.#s.read("download");
  }

  async update(changes: T.EmDashMediaChanges): Promise<void> {
    await this.#s.write("update", { changes });
  }

  async delete(): Promise<void> {
    await this.#s.write("delete");
  }
}

@validateRpc()
class LibraryAsset extends Asset implements T.EmDashLibraryAsset {
  #libraryAsset: Session;
  constructor(session: Session) {
    super(session);
    this.#libraryAsset = session;
  }

  async replaceImage(
    file: T.EmDashFile,
    dimensions: { width: number; height: number },
    expectedVersion: string,
  ): Promise<void> {
    await this.#libraryAsset.write("replaceImage", { file, dimensions, expectedVersion });
  }
}

@validateRpc()
class Bylines extends RpcTarget implements T.EmDashBylines {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async list(options?: {
    search?: string;
    locale?: string;
    isGuest?: boolean;
    userId?: string;
  }): Promise<T.EmDashCursor<T.EmDashBylineInfo>> {
    return new Pages(this.#s.pages("list", { options }));
  }

  async get(id: string): Promise<T.EmDashByline> {
    return new Byline(this.#s.child("Byline", id));
  }

  async create(input: T.EmDashBylineInput & { translationOf?: string }): Promise<T.EmDashByline> {
    const idCreated = await this.#s.write("create", { input });
    return new Byline(this.#s.child("Byline", idCreated));
  }

  async delete(id: string): Promise<void> {
    await this.#s.write("delete", { id });
  }

  async translations(id: string): Promise<T.EmDashBylineInfo[]> {
    return this.#s.read("translations", { id });
  }
}

@validateRpc()
class Byline extends RpcTarget implements T.EmDashByline {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<T.EmDashBylineInfo> {
    return this.#s.read("read");
  }

  async update(patch: Partial<Omit<T.EmDashBylineInput, "locale">>): Promise<void> {
    await this.#s.write("update", { patch });
  }
}

@validateRpc()
class Taxonomies extends RpcTarget implements T.EmDashTaxonomies {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async list(locale?: string): Promise<T.EmDashTaxonomyInfo[]> {
    return this.#s.read("list", { locale });
  }

  async get(name: string): Promise<T.EmDashEditableTaxonomy> {
    return new EditableTaxonomy(this.#s.child("Taxonomy", name));
  }

  async create(input: {
    name: string;
    label: string;
    locale?: string;
    labelSingular?: string;
    hierarchical?: boolean;
    collections?: string[];
    translationOf?: string;
  }): Promise<T.EmDashEditableTaxonomy> {
    const idCreated = await this.#s.write("create", { input });
    return new EditableTaxonomy(this.#s.child("Taxonomy", idCreated));
  }
}

@validateRpc()
class Taxonomy extends RpcTarget implements T.EmDashTaxonomy {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(locale?: string): Promise<T.EmDashTaxonomyInfo> {
    return this.#s.read("read", { locale });
  }

  async translations(): Promise<T.EmDashTaxonomyInfo[]> {
    return this.#s.read("translations");
  }

  async listTerms(options?: {
    locale?: string;
    search?: string;
    parentId?: string;
  }): Promise<T.EmDashCursor<T.EmDashTermSummary>> {
    return new Pages(this.#s.pages("listTerms", { options }));
  }

  async getTerm(slug: string, locale?: string): Promise<T.EmDashTermSummary> {
    return this.#s.read("getTerm", { slug, locale });
  }

  async termTranslations(id: string): Promise<T.EmDashTermSummary[]> {
    return this.#s.read("termTranslations", { id });
  }
}

@validateRpc()
class EditableTaxonomy extends RpcTarget implements T.EmDashEditableTaxonomy {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(locale?: string): Promise<T.EmDashTaxonomyInfo> {
    return this.#s.read("read", { locale });
  }

  async translations(): Promise<T.EmDashTaxonomyInfo[]> {
    return this.#s.read("translations");
  }

  async update(patch: {
    locale: string;
    label?: string;
    labelSingular?: string | null;
    hierarchical?: boolean;
    collections?: string[];
  }): Promise<void> {
    await this.#s.write("update", { patch });
  }

  async delete(): Promise<void> {
    await this.#s.write("delete");
  }

  async listTerms(options?: {
    locale?: string;
    search?: string;
    parentId?: string;
  }): Promise<T.EmDashCursor<T.EmDashTermSummary>> {
    return new Pages(this.#s.pages("listTerms", { options }));
  }

  async getTerm(slug: string, locale?: string): Promise<T.EmDashTermSummary> {
    return this.#s.read("getTerm", { slug, locale });
  }

  async createTerm(input: {
    label: string;
    slug?: string;
    parentId?: string;
    locale?: string;
    translationOf?: string;
    description?: string;
  }): Promise<string> {
    return await this.#s.write("createTerm", { input });
  }

  async updateTerm(
    id: string,
    patch: { label?: string; slug?: string; parentId?: string | null; description?: string },
  ): Promise<void> {
    await this.#s.write("updateTerm", { id, patch });
  }

  async deleteTerm(id: string): Promise<void> {
    await this.#s.write("deleteTerm", { id });
  }

  async termTranslations(id: string): Promise<T.EmDashTermSummary[]> {
    return this.#s.read("termTranslations", { id });
  }

  async reorderTerms(locale: string, parentId: string | null, termIds: string[]): Promise<void> {
    await this.#s.write("reorderTerms", { locale, parentId, termIds });
  }
}

@validateRpc()
class Layout extends RpcTarget implements T.EmDashLayout {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async listMenus(locale?: string): Promise<T.EmDashMenuInfo[]> {
    return this.#s.read("listMenus", { locale });
  }

  async getMenu(name: string, locale: string): Promise<T.EmDashLayoutMenu> {
    if (!locale.trim()) throw new Error("Choose a locale from listMenus().");
    return new LayoutMenu(this.#s.child("Menu", name, locale));
  }

  async menuTranslations(id: string): Promise<T.EmDashMenuInfo[]> {
    return this.#s.read("menuTranslations", { id });
  }

  async createMenu(input: {
    name: string;
    label: string;
    locale: string;
    translationOf?: string;
  }): Promise<T.EmDashLayoutMenu> {
    if (!input.locale.trim()) throw new Error("Choose a menu locale.");
    const idCreated = await this.#s.write("createMenu", { input });
    return new LayoutMenu(this.#s.child("Menu", idCreated, input.locale));
  }

  async listSections(options?: {
    search?: string;
    source?: "theme" | "user" | "import";
  }): Promise<T.EmDashCursor<T.EmDashSectionInfo>> {
    return new Pages(this.#s.pages("listSections", { options }));
  }

  async getSection(slug: string): Promise<T.EmDashLayoutSection> {
    return new LayoutSection(this.#s.child("Section", slug));
  }

  async createSection(input: T.EmDashSectionInput): Promise<T.EmDashLayoutSection> {
    const idCreated = await this.#s.write("createSection", { input });
    return new LayoutSection(this.#s.child("Section", idCreated));
  }

  async listWidgetAreas(): Promise<{ name: string; label: string }[]> {
    return this.#s.read("listWidgetAreas");
  }

  async getWidgetArea(name: string): Promise<T.EmDashLayoutWidgetArea> {
    return new LayoutWidgetArea(this.#s.child("WidgetArea", name));
  }

  async createWidgetArea(input: {
    name: string;
    label: string;
    description?: string;
  }): Promise<T.EmDashLayoutWidgetArea> {
    const idCreated = await this.#s.write("createWidgetArea", { input });
    return new LayoutWidgetArea(this.#s.child("WidgetArea", idCreated));
  }
}

@validateRpc()
class Menu extends RpcTarget implements T.EmDashMenu {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<T.EmDashMenuDetails> {
    return this.#s.read("read");
  }
}

@validateRpc()
class LayoutMenu extends RpcTarget implements T.EmDashLayoutMenu {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<T.EmDashMenuDetails> {
    return this.#s.read("read");
  }

  async rename(label: string): Promise<void> {
    await this.#s.write("rename", { label });
  }

  async addItem(item: T.EmDashMenuItem, parentId?: string): Promise<string> {
    return await this.#s.write("addItem", { item, parentId });
  }

  async updateItem(id: string, patch: T.EmDashMenuItemChanges): Promise<void> {
    await this.#s.write("updateItem", { id, patch });
  }

  async deleteItem(id: string, expectedSubtreeVersion: string): Promise<void> {
    await this.#s.write("deleteItem", { id, expectedSubtreeVersion });
  }

  async reorder(
    items: { id: string; parentId: string | null; sortOrder: number }[],
  ): Promise<void> {
    await this.#s.write("reorder", { items });
  }

  async replaceItems(
    items: T.EmDashMenuReplacementItem[],
    expectedItemsVersion?: string,
  ): Promise<void> {
    await this.#s.write("replaceItems", { items, expectedItemsVersion });
  }

  async delete(expectedItemsVersion: string): Promise<void> {
    await this.#s.write("delete", { expectedItemsVersion });
  }
}

@validateRpc()
class Section extends RpcTarget implements T.EmDashSection {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<T.EmDashSectionInfo> {
    return this.#s.read("read");
  }
}

@validateRpc()
class LayoutSection extends RpcTarget implements T.EmDashLayoutSection {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<T.EmDashSectionInfo> {
    return this.#s.read("read");
  }

  async update(patch: T.EmDashSectionPatch): Promise<void> {
    await this.#s.write("update", { patch });
  }

  async delete(): Promise<void> {
    await this.#s.write("delete");
  }
}

@validateRpc()
class WidgetArea extends RpcTarget implements T.EmDashWidgetArea {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<{
    name: string;
    label: string;
    widgets: (T.EmDashWidget & { id: string })[];
    widgetsVersion?: string;
  }> {
    return this.#s.read("read");
  }
}

@validateRpc()
class LayoutWidgetArea extends RpcTarget implements T.EmDashLayoutWidgetArea {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async read(): Promise<{
    name: string;
    label: string;
    widgets: (T.EmDashWidget & { id: string })[];
    widgetsVersion?: string;
  }> {
    return this.#s.read("read");
  }

  async addWidget(widget: T.EmDashWidget): Promise<string> {
    return await this.#s.write("addWidget", { widget });
  }

  async updateWidget(id: string, patch: Partial<T.EmDashWidget>): Promise<void> {
    await this.#s.write("updateWidget", { id, patch });
  }

  async deleteWidget(id: string): Promise<void> {
    await this.#s.write("deleteWidget", { id });
  }

  async reorder(ids: string[]): Promise<void> {
    await this.#s.write("reorder", { ids });
  }

  async delete(expectedWidgetsVersion: string): Promise<void> {
    await this.#s.write("delete", { expectedWidgetsVersion });
  }
}

@validateRpc()
class Moderation extends RpcTarget implements T.EmDashModeration {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async list(options?: {
    status?: T.EmDashCommentStatus;
    collection?: string;
    search?: string;
  }): Promise<T.EmDashCursor<T.EmDashModeratedComment>> {
    return new Pages(this.#s.pages("list", { options }));
  }

  async counts(): Promise<Record<T.EmDashCommentStatus, number>> {
    return this.#s.read("counts");
  }

  async get(id: string): Promise<T.EmDashModeratedComment> {
    return this.#s.read("get", { id });
  }

  async setStatus(id: string, status: T.EmDashCommentStatus): Promise<void> {
    await this.#s.write("setStatus", { id, status });
  }

  async bulk(ids: string[], action: "approve" | "spam" | "trash" | "delete"): Promise<void> {
    await this.#s.write("bulk", { ids, action });
  }

  async delete(id: string): Promise<void> {
    await this.#s.write("delete", { id });
  }
}

@validateRpc()
class Administration extends RpcTarget implements T.EmDashAdministration {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async settings(): Promise<T.EmDashSettings> {
    return this.#s.read("settings");
  }

  async updateSettings(patch: Partial<T.EmDashSettings>): Promise<void> {
    await this.#s.write("updateSettings", { patch });
  }

  async invalidateCache(
    target:
      | { all: true }
      | { entries?: { collection: string; id: string }[]; paths?: string[]; tags?: string[] },
  ): Promise<void> {
    await this.#s.write("invalidateCache", { target });
  }

  async redirects(): Promise<T.EmDashRedirects> {
    return new Redirects(this.#s.child("Redirects"));
  }

  async users(): Promise<T.EmDashUsers> {
    return new Users(this.#s.child("Users"));
  }

  async maintenance(): Promise<T.EmDashMaintenance> {
    return new Maintenance(this.#s.child("Maintenance"));
  }
}

@validateRpc()
class Redirects extends RpcTarget implements T.EmDashRedirects {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async list(options?: {
    search?: string;
    group?: string;
    enabled?: boolean;
    auto?: boolean;
  }): Promise<T.EmDashCursor<T.EmDashRedirectRule & { id: string }>> {
    return new Pages(this.#s.pages("list", { options }));
  }

  async get(id: string): Promise<T.EmDashRedirectRule & { id: string; hits: number }> {
    return this.#s.read("get", { id });
  }

  async create(rule: T.EmDashRedirectRule): Promise<string> {
    return await this.#s.write("create", { rule });
  }

  async update(id: string, patch: Partial<T.EmDashRedirectRule>): Promise<void> {
    await this.#s.write("update", { id, patch });
  }

  async delete(id: string): Promise<void> {
    await this.#s.write("delete", { id });
  }

  async missingPages(search?: string): Promise<
    T.EmDashCursor<{
      path: string;
      createdAt: string;
      referrer: string | null;
      userAgent: string | null;
      ip: string | null;
    }>
  > {
    return new Pages(this.#s.pages("missingPages", { search }));
  }

  async missingPageCounts(limit?: number): Promise<{ path: string; count: number }[]> {
    return this.#s.read("missingPageCounts", { limit });
  }

  async pruneMissingPages(olderThan: string): Promise<void> {
    await this.#s.write("pruneMissingPages", { olderThan });
  }

  async clearMissingPages(): Promise<void> {
    await this.#s.write("clearMissingPages");
  }
}

@validateRpc()
class Users extends RpcTarget implements T.EmDashUsers {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async list(options?: {
    search?: string;
    role?: T.EmDashRole;
  }): Promise<T.EmDashCursor<T.EmDashUserInfo>> {
    return new Pages(this.#s.pages("list", { options }));
  }

  async get(id: string): Promise<T.EmDashUserInfo & { lastLogin: string | null }> {
    return this.#s.read("get", { id });
  }

  async update(
    id: string,
    patch: { name?: string; email?: string; role?: T.EmDashRole },
  ): Promise<void> {
    await this.#s.write("update", { id, patch });
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    await this.#s.write("setEnabled", { id, enabled });
  }

  async listDomains(): Promise<{ domain: string; defaultRole: T.EmDashRole; enabled: boolean }[]> {
    return this.#s.read("listDomains");
  }

  async addDomain(domain: string, defaultRole: T.EmDashRole): Promise<void> {
    await this.#s.write("addDomain", { domain, defaultRole });
  }

  async updateDomain(
    domain: string,
    patch: { defaultRole?: T.EmDashRole; enabled?: boolean },
  ): Promise<void> {
    await this.#s.write("updateDomain", { domain, patch });
  }

  async deleteDomain(domain: string): Promise<void> {
    await this.#s.write("deleteDomain", { domain });
  }
}

@validateRpc()
class Maintenance extends RpcTarget implements T.EmDashMaintenance {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async usage(id: string): Promise<T.EmDashMediaUsageCursor> {
    return new Pages(this.#s.pages("usage", { id }));
  }

  async searchStats(): Promise<Record<string, { indexed: number; lastRebuilt?: string }>> {
    return this.#s.read("searchStats");
  }

  async configureSearch(
    collection: string,
    config: {
      enabled: boolean;
      weights?: Record<string, number>;
      tokenizer?: "porter unicode61" | "unicode61" | "trigram";
    },
  ): Promise<void> {
    await this.#s.write("configureSearch", { collection, config });
  }

  async rebuildSearch(collection: string): Promise<void> {
    await this.#s.write("rebuildSearch", { collection });
  }

  async repairMediaUsage(collection?: string): Promise<void> {
    await this.#s.write("repairMediaUsage", { collection });
  }

  async mediaProgress(): Promise<{
    status: string;
    readyCollections: number;
    totalCollections: number;
  }> {
    return this.#s.read("mediaProgress");
  }

  async advanceMediaIndex(): Promise<void> {
    await this.#s.write("advanceMediaIndex");
  }

  async mediaActivation(): Promise<{
    state: "expanded" | "activating" | "active";
    lastErrorCode: string | null;
    activatedAt: string | null;
  }> {
    return this.#s.read("mediaActivation");
  }

  async advanceMediaActivation(options: { writersDrained: true }): Promise<void> {
    await this.#s.write("advanceMediaActivation", { options });
  }

  async mediaWork(
    collection: string,
  ): Promise<T.EmDashCursor<T.EmDashMediaJob & { contentId: string }>> {
    return new Pages(this.#s.pages("mediaWork", { collection }));
  }

  async retryMediaWork(collectionId: string, contentId: string): Promise<void> {
    await this.#s.write("retryMediaWork", { collectionId, contentId });
  }

  async collectionDeletions(
    state?: "pending" | "retry" | "leased" | "failed",
  ): Promise<T.EmDashCursor<T.EmDashMediaJob>> {
    return new Pages(this.#s.pages("collectionDeletions", { state }));
  }

  async retryCollectionDeletion(collectionId: string): Promise<void> {
    await this.#s.write("retryCollectionDeletion", { collectionId });
  }
}

@validateRpc()
class Transfers extends RpcTarget implements T.EmDashTransfers {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async capabilities(): Promise<{
    formatVersions: string[];
    features: string[];
    limits: Record<string, number>;
    empty: boolean;
    blockers: T.EmDashObject[];
  }> {
    return this.#s.read("capabilities");
  }

  async listExports(): Promise<T.EmDashCursor<T.EmDashTransferStatus>> {
    return new Pages(this.#s.pages("listExports"));
  }

  async getExport(id: string): Promise<T.EmDashExport> {
    return new Export(this.#s.child("Export", id));
  }

  async startExport(options?: { comments?: boolean }): Promise<T.EmDashExport> {
    const idCreated = await this.#s.write("startExport", { options });
    return new Export(this.#s.child("Export", idCreated));
  }

  async listImports(): Promise<T.EmDashCursor<T.EmDashTransferStatus>> {
    return new Pages(this.#s.pages("listImports"));
  }

  async getImport(id: string): Promise<T.EmDashImport> {
    return new Import(this.#s.child("Import", id));
  }

  async createImport(manifest: Uint8Array): Promise<T.EmDashImport> {
    const idCreated = await this.#s.write("createImport", { manifest });
    return new Import(this.#s.child("Import", idCreated));
  }
}

@validateRpc()
class Export extends RpcTarget implements T.EmDashExport {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async getId(): Promise<string> {
    return this.#s.ref.id!;
  }

  async status(): Promise<T.EmDashTransferStatus> {
    return this.#s.read("status");
  }

  async resumeAfterReview(): Promise<void> {
    await this.#s.write("resumeAfterReview");
  }

  async advance(): Promise<void> {
    await this.#s.write("advance");
  }

  async manifest(): Promise<Uint8Array> {
    return this.#s.read("manifest");
  }

  async file(path: string): Promise<ReadableStream<Uint8Array>> {
    return this.#s.read("file", { path });
  }

  async archive(): Promise<ReadableStream<Uint8Array>> {
    return this.#s.read("archive");
  }
}

@validateRpc()
class Import extends RpcTarget implements T.EmDashImport {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async getId(): Promise<string> {
    return this.#s.ref.id!;
  }

  async status(): Promise<T.EmDashTransferStatus> {
    return this.#s.read("status");
  }

  async missingFiles(): Promise<T.EmDashCursor<{ path: string; bytes: number; sha256: string }>> {
    return new Pages(this.#s.pages("missingFiles"));
  }

  async uploadFile(path: string, bytes: Uint8Array | ReadableStream<Uint8Array>): Promise<void> {
    await this.#s.write("uploadFile", { path, bytes });
  }

  async analyze(edit?: { planDigest: string; choices: T.EmDashImportChoices }): Promise<void> {
    await this.#s.write("analyze", { planDigest: edit?.planDigest, choices: edit?.choices });
  }

  async plan(): Promise<T.EmDashImportPlan> {
    return this.#s.read("plan");
  }

  async canonicalPlan(): Promise<Uint8Array> {
    return this.#s.read("canonicalPlan");
  }

  async execute(
    packageDigest: string,
    planDigest: string,
    canonicalPlan?: Uint8Array,
  ): Promise<void> {
    await this.#s.write("execute", { packageDigest, planDigest, canonicalPlan });
  }

  async resumeAfterReview(): Promise<void> {
    await this.#s.write("resumeAfterReview");
  }

  async advance(reviewed?: { packageDigest: string; planDigest: string }): Promise<void> {
    await this.#s.write(
      "advance",
      reviewed ? { packageDigest: reviewed.packageDigest, planDigest: reviewed.planDigest } : {},
    );
  }

  async cancel(): Promise<void> {
    await this.#s.write("cancel");
  }

  async abandon(): Promise<void> {
    await this.#s.write("abandon");
  }

  async receipt(): Promise<{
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
  }> {
    return this.#s.read("receipt");
  }
}

@validateRpc()
class PluginTools extends RpcTarget implements T.EmDashPluginTools {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async list(): Promise<{ name: string; description?: string; needsReselection?: boolean }[]> {
    return this.#s.read("list");
  }

  async getTool(
    name: string,
  ): Promise<{ name: string; description?: string; inputSchema: T.EmDashObject }> {
    return this.#s.read("getTool", { name });
  }

  async call(name: string, input: T.EmDashObject): Promise<T.EmDashPluginCall> {
    const idCreated = await this.#s.write("call", { name, input });
    return this.getCall(idCreated);
  }

  async getCall(id: string): Promise<T.EmDashPluginCall> {
    if (!temporary(id)) throw new Error("Expected a plugin call ID.");
    return new PluginCall(this.#s.child("PluginCall", id));
  }
}

@validateRpc()
class PluginCall extends RpcTarget implements T.EmDashPluginCall {
  #s: Session;
  constructor(session: Session) {
    super();
    this.#s = session;
  }
  [Symbol.dispose]() {
    this.#s.close();
  }

  async getId(): Promise<string> {
    return this.#s.ref.id!;
  }

  async result(): Promise<
    | { state: "pending" }
    | { state: "complete"; text: string; data?: T.EmDashValue; omitted?: true }
    | { state: "expired"; message: string }
    | { state: "failed"; message: string }
  > {
    return this.#s.read("result");
  }
}

const sessions = {
  Site,
  Collection,
  Entry,
  Schema,
  CollectionModel,
  BlockType,
  MediaLibrary,
  MediaFolder,
  Asset,
  Bylines,
  Byline,
  Taxonomies,
  Taxonomy,
  Layout,
  Menu,
  Section,
  WidgetArea,
  Moderation,
  Administration,
  Redirects,
  Users,
  Maintenance,
  Transfers,
  Export,
  Import,
  PluginTools,
} satisfies Record<Root, new (session: Session) => RpcTarget>;
export function openSession(root: Root, s: Session): RpcTarget {
  return new sessions[root](s);
}
