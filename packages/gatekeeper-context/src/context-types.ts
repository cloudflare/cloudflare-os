// Context Library value/API types. Core treats these opaquely; agents get the read API via
// getTypeScriptTypes().

import type { RpcTarget } from "capnweb";

/** Vendor id = GATEKEEPER_<NAME> binding suffix (lowercased). */
export const VENDOR_ID = "context";

// ---------------------------------------------------------------------------
// Read-session value types
//
// Keep these in sync with CONTEXT_LIBRARY_TYPES in library-gatekeeper.ts.
// ---------------------------------------------------------------------------

/** Agent-facing read capability over the account's enabled Context collections. */
export interface ContextLibrary extends RpcTarget {
  /** Search enabled collections, optionally narrowed to one collection. */
  search(query: string, opts?: {
    collectionId?: string; limit?: number;
  }): Promise<ContextSearchResult[]>;
  /** List collection discovery metadata, or the contents of a selected collection subtree. */
  list(opts?: { collectionId?: string; path?: string }): Promise<ContextListing>;
  /** Read a document by its catalog/list/search ID, or return null when it is unavailable. */
  read(docId: string): Promise<ContextReadResult | null>;
}

/** Search result. */
export type ContextSearchResult = {
  /** Opaque document identifier ("collectionId/path") to pass to read(). */
  docId: string;
  collectionId?: string;
  /** Document title. */
  title: string;
  /** Path within the collection (e.g. "billing/revenue.md"). */
  path?: string;
  /** When/why this document is relevant. */
  description?: string;
  /** A snippet showing the matched region, if available. */
  snippet?: string;
  /** Relevance score (higher is better). */
  score?: number;
};

/** A listing entry returned when browsing the content tree. */
export type ContextListingEntry = {
  type: "collection";
  /** A collectionId — pass to list()/search() to see inside it, not to read() (which takes a docId). */
  id: string;
  title: string;
  description?: string;
  documentCount: number;
} | {
  type: "directory";
  path: string;
  name: string;
} | {
  type: "document";
  docId: string;
  path: string;
  name: string;
  description?: string;
  /** MIME type, so the agent can tell text documents from embeddable binary ones (e.g. images). */
  contentType?: string;
};

/** Top-level collections or a collection subtree. */
export type ContextListing = {
  collectionId?: string;
  path?: string;
  entries: ContextListingEntry[];
};

/** Full document returned by read(); binary content is a data: URI. */
export type ContextReadResult = {
  docId: string;
  title: string;
  path?: string;
  description?: string;
  content: string;
};

/** Document IDs join the collection ID and path with a slash. */
export function encodeDocId(collectionId: string, path: string): string {
  return `${collectionId}/${path}`;
}

/** The ID prefix every document beside this one shares, trailing slash included. */
export function docIdRoot(docId: string): string {
  return docId.slice(0, docId.lastIndexOf("/") + 1);
}

/** Invalid IDs resolve to no document. */
export function decodeDocId(docId: string): {collectionId: string; path: string} | null {
  let slashIndex = docId.indexOf("/");
  if (slashIndex < 0) return null;
  let collectionId = docId.slice(0, slashIndex);
  let path = docId.slice(slashIndex + 1);
  return collectionId && path ? {collectionId, path} : null;
}

/**
 * Whether a document is a skill's SKILL.md, whether or not its frontmatter is valid: a text file of
 * that name. Each one is a skill of its own, as the Skills app lists it, so it bounds any skill
 * around it (see skillFilesOf()).
 */
export function isSkillManifestDocument({ path, contentType }: { path: string; contentType?: string }): boolean {
  return (path === "SKILL.md" || path.endsWith("/SKILL.md"))
    && isTextContentType(contentType ?? DEFAULT_DOCUMENT_CONTENT_TYPE);
}

/**
 * The documents a skill's files are: those within its SKILL.md's folder (everything, for a
 * top-level SKILL.md) but those of another skill in a folder of its own within it, valid or not
 * (isSkillManifestDocument()). `documents` holds at least every document within that folder.
 */
export function skillFilesOf<T extends { path: string; contentType?: string }>(
    manifestPath: string, documents: readonly T[]): T[] {
  let folder = manifestPath.slice(0, -"SKILL.md".length);
  let nested = documents
    .filter(isSkillManifestDocument)
    .map(({ path }) => path.slice(0, -"SKILL.md".length))
    .filter(other => other !== folder && other.startsWith(folder));
  return documents.filter(({ path }) =>
    path.startsWith(folder) && !nested.some(other => path.startsWith(other)));
}

// ---------------------------------------------------------------------------
// Stored data model
// ---------------------------------------------------------------------------

/**
 * Collection visibility within a sharing domain, which says who can read a collection: `private`,
 * its members (see ContextApi.shareContextCollection()), or every account in the domain when its
 * `everyoneCanView` is set (see ContextApi.setContextCollectionEveryoneCanView()); or `public`,
 * everyone, which only deployment admins may create or edit.
 */
export type ContextCollectionVisibility = "public" | "private";
export const DEFAULT_GIT_BRANCH = "main";

export type ContextCollectionContent =
  // Content in this collection is managed via the web UI.
  | { source: "web" }
  // Content in this collection is managed via git.
  | { source: "git"; remote: string; branch: string; lastRefreshedAt: Date; commit?: string };

export type ContextCollectionMetadata = {
  /** Random hex ID. */
  id: string;

  /** Optional emoji icon. */
  icon?: string;

  /** Human-readable title. */
  title: string;

  /** Listed and used by agents to decide relevance. */
  description: string;

  visibility: ContextCollectionVisibility;

  created: Date;
  lastUpdated: Date;

  /** Number of documents in this collection. */
  documentCount: number;

  content: ContextCollectionContent;
};

export type ContextGitTokenInfo = {
  id: string;
  expiresAt: string;
};

export type ContextGitTokenList = {
  tokens: ContextGitTokenInfo[];
};

export type ContextGitTokenCreateResult = {
  id: string;
  plaintext: string;
  remote: string;
};

/** Collection summary for listings. */
export type ContextCollectionSummary = {
  id: string;
  title: string;
  description: string;
  icon?: string;
  visibility: ContextCollectionVisibility;
  documentCount: number;
  lastUpdated: Date;
};

/** Stored document. Text bodies are literal text; binary bodies are base64 without a data: prefix. */
export type ContextDocument = {
  /** Primary key within the collection, using "/" separators. */
  path: string;

  /** File name derived from the path. */
  name: string;

  /** What this document covers and when to use it. Values over 16,000 characters are truncated. */
  description: string;

  /** Determines whether `body` is text or base64. */
  contentType: string;

  /** Literal text for text content types; base64 for binary ones. */
  body: string;

  /** Set when this document is a valid skill. */
  skillName?: string;

  lastUpdated: Date;
};

/** Document info without body. */
export type ContextDocumentSummary = {
  path: string;
  name: string;
  description: string;
  contentType: string;
  /** Set when this document is a valid skill. */
  skillName?: string;
  /** Set when this document is a SKILL.md whose frontmatter fails validation; says why. */
  skillError?: string;
  lastUpdated: Date;
};

/**
 * An account's role on a private collection. Every role reads all of its content; see
 * ContextCollectionPermissions for what each may change.
 */
export type ContextCollectionRole = "viewer" | "editor" | "owner";

/** Collections in an account's library: those it holds a role on, plus every public one. */
export type EnabledCollectionInfo = {
  id: string;
  title: string;
  description: string;
  icon?: string;
  source: "private" | "public";
  lastUpdated: Date;
  /** Private collections only: this account's role, and whether anyone else can read it. */
  membership?: { role: ContextCollectionRole; shared: boolean };
};

/** What the viewing account may do with one collection. */
export type ContextCollectionPermissions = {
  /**
   * Edit web-managed content and collection details, and manage git mirroring. On a private
   * collection, also share it as viewer or editor and toggle everyone-viewable.
   */
  canEdit: boolean;
  /** Open the Share dialog: an editable private collection. */
  canShare: boolean;
  /** Grant `owner`, and demote or remove owners. */
  canManageOwners: boolean;
  /** Delete the whole collection. */
  canDelete: boolean;
};

/** One account holding a role on a private collection. */
export type ContextCollectionMember = {
  /** Opaque member identifier, passed back to change or remove this member's role. */
  memberId: string;
  role: ContextCollectionRole;
  /**
   * The Workshop display name snapshotted when they were added. Absent for the account that
   * created the collection before sharing existed. Presentation only.
   */
  displayName?: string;
  /** Whether this member is the viewing account. */
  isViewer: boolean;
};

/** A private collection's sharing state. */
export type ContextCollectionSharing = {
  members: ContextCollectionMember[];
  /** Every account in the sharing domain may read it, without it appearing in their library. */
  everyoneCanView: boolean;
  /** False once the last owner's account was disconnected while others still held access. */
  hasOwner: boolean;
};

/** A collection in the account's library with what the Skills app lists of it. */
export type ContextSkillCollection = EnabledCollectionInfo & {
  /** Every document's summary, as listContextDocuments() lists them. */
  documents: ContextDocumentSummary[];
  /** What the viewer may do with it, as getContextCollectionPermissions() says. */
  permissions: ContextCollectionPermissions;
  /**
   * On a private collection the viewer holds a role on, the first owner other than the viewer, in
   * the order getContextCollectionSharing() lists members. Absent when there is no such owner.
   */
  owner?: ContextCollectionMember;
  /**
   * Where its documents are changed: `web`, through this API, or `git`, only by pushing to its Git
   * mirror, which is why a Git-backed collection refuses every document write here, edit rights
   * or not.
   */
  contentSource: ContextCollectionContent["source"];
};

// ---------------------------------------------------------------------------
// Content-type helpers for context documents
// ---------------------------------------------------------------------------

export const DEFAULT_DOCUMENT_CONTENT_TYPE = "text/markdown";

/** Raw stored body bytes, leaving headroom below SQLite's 2 MB serialized-value limit. */
export const MAX_DOCUMENT_BODY_BYTES = 1_800_000;

// Map of file extensions (without the dot, lowercased) to MIME types we recognize.
//
// Active types are only returned over RPC, never served from an HTTP origin. Sanitize if that changes.
const EXTENSION_CONTENT_TYPES: Record<string, string> = {
  md: "text/markdown",
  markdown: "text/markdown",
  txt: "text/plain",
  text: "text/plain",
  json: "application/json",
  yaml: "application/yaml",
  yml: "application/yaml",
  csv: "text/csv",
  html: "text/html",
  xml: "application/xml",
  // Code & config, treated as plain text (rendered in the source editor, not the markdown view).
  js: "text/plain",
  mjs: "text/plain",
  cjs: "text/plain",
  jsx: "text/plain",
  ts: "text/plain",
  mts: "text/plain",
  cts: "text/plain",
  tsx: "text/plain",
  py: "text/plain",
  rb: "text/plain",
  go: "text/plain",
  rs: "text/plain",
  java: "text/plain",
  kt: "text/plain",
  c: "text/plain",
  h: "text/plain",
  cc: "text/plain",
  cpp: "text/plain",
  hpp: "text/plain",
  cs: "text/plain",
  php: "text/plain",
  swift: "text/plain",
  sh: "text/plain",
  bash: "text/plain",
  zsh: "text/plain",
  sql: "text/plain",
  toml: "text/plain",
  ini: "text/plain",
  cfg: "text/plain",
  conf: "text/plain",
  env: "text/plain",
  properties: "text/plain",
  lua: "text/plain",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  pdf: "application/pdf",
};

/** Derive a MIME type from a path's file extension, defaulting to markdown. */
export function contentTypeFromPath(path: string): string {
  let dot = path.lastIndexOf(".");
  if (dot < 0) return DEFAULT_DOCUMENT_CONTENT_TYPE;
  let ext = path.slice(dot + 1).toLowerCase();
  return EXTENSION_CONTENT_TYPES[ext] ?? DEFAULT_DOCUMENT_CONTENT_TYPE;
}

/** Text bodies are literal/searchable; everything else is base64. SVG is treated as an image. */
export function isTextContentType(contentType: string): boolean {
  contentType = contentType.split(";", 1)[0].trim().toLowerCase();
  if (contentType.startsWith("text/")) return true;
  return (
    contentType === "application/json" ||
    contentType === "application/yaml" ||
    contentType === "application/x-yaml" ||
    contentType === "application/xml"
  );
}

/** Whether a content type is an image we can preview / embed as a data: URI. */
export function isImageContentType(contentType: string): boolean {
  return contentType.startsWith("image/");
}

/**
 * Whether a content type is Markdown, which the document viewer renders as prose in View mode
 * (all other text is shown as source). Everything else falls back to the source editor.
 */
export function isMarkdownContentType(contentType: string): boolean {
  return contentType === "text/markdown";
}

// ---------------------------------------------------------------------------
// Per-user management capability (ContextApi)
// ---------------------------------------------------------------------------

/** Per-account management API exposed to the gatekeeper app iframe. */
export interface ContextApi extends RpcTarget {
  /** Gates creating/editing public collections and offering Git-backed collections. */
  getViewerInfo(): Promise<{ isAdmin: boolean; supportsGitCollections: boolean }>;

  /**
   * Creates a collection this account owns. `description` is what agents read to decide whether it
   * is relevant; `icon` is an emoji. `source` is `"web"` (the default: its documents are written
   * through this API) or `"git"`, a Git repository reached with a token from
   * createContextCollectionGitToken(), where getViewerInfo() says the deployment supports it.
   */
  createContextCollection(
    title: string, description: string, visibility: ContextCollectionVisibility, icon?: string,
    source?: ContextCollectionContent["source"],
  ): Promise<ContextCollectionMetadata>;
  updateContextCollection(collectionId: string, options: {
    title?: string; description?: string; icon?: string; branch?: string;
  }): Promise<void>;
  syncContextCollectionArtifactSource(collectionId: string): Promise<void>;
  createContextCollectionGitToken(collectionId: string): Promise<ContextGitTokenCreateResult>;
  listContextCollectionGitTokens(collectionId: string): Promise<ContextGitTokenList>;
  revokeContextCollectionGitToken(collectionId: string, tokenId: string): Promise<boolean>;
  deleteContextCollection(collectionId: string): Promise<void>;
  getContextCollectionMetadata(collectionId: string): Promise<ContextCollectionMetadata | null>;
  listContextDocuments(collectionId: string, prefix?: string): Promise<ContextDocumentSummary[]>;
  getContextDocument(collectionId: string, path: string): Promise<ContextDocument | null>;
  /** The document's display name is always derived from its path (the file name), so it's not passed. */
  putContextDocument(collectionId: string, path: string, doc: {
    description: string; body: string; contentType?: string;
  }): Promise<void>;
  /**
   * Creates a skill, rejecting the operation if its directory is already occupied. `path` is the
   * skill's manifest, a file named SKILL.md in a new directory: `my-skill/SKILL.md`, or
   * `tools/my-skill/SKILL.md` in an existing directory that is not inside another skill.
   *
   * `doc.body` is the manifest's text. It starts with YAML frontmatter between two `---` lines,
   * holding `name` (at most 64 characters of lowercase letters, digits and single hyphens:
   * `my-skill`) and `description` (1 to 1024 characters: what the skill does and when to use it);
   * the instructions follow it. `doc.description` describes the document in listings, as for any
   * document. Supporting files go in the skill's directory, written with putContextDocument().
   */
  createContextSkill(collectionId: string, path: string, doc: {
    description: string; body: string; contentType?: string;
  }): Promise<void>;
  deleteContextDocument(collectionId: string, path: string): Promise<void>;
  /**
   * Atomically deletes a skill and its supporting files: those skillFilesOf() gives it, so not a
   * skill in a folder of its own within it.
   */
  deleteContextSkill(collectionId: string, manifestPath: string): Promise<void>;
  /** Atomically deletes a document path and every document below it. */
  deleteContextDocumentTree(collectionId: string, path: string): Promise<void>;
  moveContextDocument(collectionId: string, fromPath: string, toPath: string): Promise<void>;
  /** Atomically moves a skill and its supporting files within its collection. */
  moveContextSkill(collectionId: string, manifestPath: string, directoryPath: string): Promise<void>;
  /**
   * Moves a skill and its supporting files (those skillFilesOf() gives it), descriptions and
   * content types included, to another collection, into `directoryPath` (`""` for the top level)
   * under its directory's name. Needs edit rights on both collections; the destination must be
   * web-managed and have no skill directory of that name. The files are copied a few at a time,
   * held aside in the destination until the last has arrived, and then all listed there at once.
   * The source is deleted only where it is still what was copied; a skill changed during the move
   * is left where it was, and the move rejects. A move within one collection is
   * moveContextSkill(). Repeating a move whose copy landed but whose source was not yet deleted
   * completes it. Resolves to the skill's manifest path in the destination.
   */
  moveContextSkillToCollection(
    fromCollectionId: string, manifestPath: string, toCollectionId: string, directoryPath: string,
  ): Promise<string>;
  /** Atomically renames a skill directory and its manifest name. */
  renameContextSkill(collectionId: string, manifestPath: string, newName: string): Promise<void>;
  /** Collections this account holds a role on, plus every public one. */
  listEnabledContextCollections(): Promise<EnabledCollectionInfo[]>;
  /**
   * The account's library as listEnabledContextCollections() lists it, each collection with its
   * documents, the viewer's permissions and owner. A collection that can't be reached, or that the
   * viewer can no longer read, is left out.
   */
  listSkillCollections(): Promise<ContextSkillCollection[]>;
  /** What the viewer may do with a collection it can read. */
  getContextCollectionPermissions(collectionId: string): Promise<ContextCollectionPermissions>;

  // --- Sharing (private collections only) ---

  /** Members and everyone-viewability of a collection the viewer can read. */
  getContextCollectionSharing(collectionId: string): Promise<ContextCollectionSharing>;
  /**
   * Share with the person a Workshop user-picker ticket names. Resolves once the share is durable;
   * rejects with a message meant for display beside that person.
   */
  shareContextCollection(
    collectionId: string, ticket: string, role: ContextCollectionRole): Promise<void>;
  setContextCollectionMemberRole(
    collectionId: string, memberId: string, role: ContextCollectionRole): Promise<void>;
  /** Remove a member; removing the viewer's own membership leaves the collection. */
  removeContextCollectionMember(collectionId: string, memberId: string): Promise<void>;
  /** Give up the viewer's own role, whatever it is; the last owner cannot leave. */
  leaveContextCollection(collectionId: string): Promise<void>;
  setContextCollectionEveryoneCanView(collectionId: string, everyoneCanView: boolean): Promise<void>;
}
