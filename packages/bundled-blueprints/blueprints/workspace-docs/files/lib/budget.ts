// How large a document, and an editor's last save, may grow: what the server refuses to store, and
// what the editor counts to know whether a collaborator's change made room. Pure arithmetic over
// strings, for both sides.
import type { BlockDescription, MissingBlock, StoredBlock, StoredDocument } from "./protocol.ts";

/**
 * The most a save may grow a document to, measured by `documentBytes`: 24 MiB, leaving room under
 * the 32 MiB a Workers RPC message holds for the rest of a reply (settings, last save) and framing.
 * Past it, loading the document would fail for good.
 */
export const MAX_DOCUMENT_BYTES = 24 * 1024 * 1024;
/**
 * The most bytes an editor's last save may take, as `textBytes` counts its JSON: a reconnecting
 * editor is told it beside the document, so the two together stay under 28 MiB.
 */
export const MAX_LAST_SAVE_BYTES = 4 * 1024 * 1024;
/** The most characters of HTML one block may hold. */
export const MAX_BLOCK_CHARS = 10_000_000;
/**
 * The most bytes an editor's save may take as it is sent (see textBytes): 28 MiB, under the 32 MiB
 * a Workers RPC message holds. A larger one would fail on the way, before the server could say why.
 */
export const MAX_OPERATION_BYTES = 28 * 1024 * 1024;
// Beyond its strings: a document's other fields, and a block's keys, version and separators.
export const DOC_EXTRA_BYTES = 256;
const BLOCK_EXTRA_BYTES = 64;
const DELETE_ID_EXTRA_BYTES = 16;
const ORDER_ID_EXTRA_BYTES = 8;
const CONFLICT_MISSING_BYTES = 64;

/**
 * The most bytes `text` takes in a message: as JSON in UTF-8 (quotes and escapes included), or as
 * a structured clone, which holds a string with any code unit over 0xFF at two bytes each.
 */
export function textBytes(text: string): number {
  let json = 2, wide = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x20) json += c === 8 || c === 9 || c === 10 || c === 12 || c === 13 ? 2 : 6;
    else if (c === 0x22 || c === 0x5c) json += 2;
    else if (c < 0x80) json += 1;
    else if (c < 0x800) {
      json += 2;
      wide ||= c > 0xff;
    } else {
      wide = true;
      const low = c < 0xdc00 ? text.charCodeAt(i + 1) : 0;
      // A surrogate pair is one 4-byte character; a lone surrogate is escaped, \uXXXX.
      if (c >= 0xd800 && low >= 0xdc00 && low <= 0xdfff) {
        json += 4;
        i++;
      } else json += c >= 0xd800 && c <= 0xdfff ? 6 : 3;
    }
  }
  return Math.max(json, wide ? text.length * 2 : text.length);
}

/** The most bytes a block takes in a message (see textBytes). */
export const blockBytes = (id: string, html: string) => BLOCK_EXTRA_BYTES + textBytes(id) + textBytes(html);

/** The most bytes a document's title and blocks take in a message (see textBytes). */
export function documentBytes({ title, blocks }: Pick<StoredDocument, "title" | "blocks">): number {
  return blocks.reduce((n, b) => n + blockBytes(b.id, b.html), DOC_EXTRA_BYTES + textBytes(title));
}

/** The most bytes a block takes in a reply as listBlocks / getBlocks describe it (see textBytes). */
export function blockDescriptionBytes({ id, type, markdown, html }: BlockDescription): number {
  return textBytes(id) + textBytes(type) + (markdown === undefined ? 0 : textBytes(markdown)) + (html === undefined ? 0 : textBytes(html)) + 96;
}

/** Fast UTF-16 code-unit upper bound for a document (see {@link overBudget}). */
export function documentUnits({ title, blocks }: Pick<StoredDocument, "title" | "blocks">): number {
  return blocks.reduce((n, b) => n + BLOCK_EXTRA_BYTES + b.id.length + b.html.length, DOC_EXTRA_BYTES + title.length);
}

/**
 * Whether a document is over MAX_DOCUMENT_BYTES. One within it at six bytes a code unit, the most
 * textBytes counts one, isn't measured: every ordinary document.
 */
export function overBudget(doc: Pick<StoredDocument, "title" | "blocks">): boolean {
  return documentUnits(doc) * 6 > MAX_DOCUMENT_BYTES && documentBytes(doc) > MAX_DOCUMENT_BYTES;
}

/**
 * Whether an outbound operation broadcast or reply fits inside MAX_OPERATION_BYTES (under the
 * 32 MiB Workers RPC limit). Fast-pathed at six bytes a code unit for ordinary messages.
 */
export function operationMessageFits(msg: {
  title?: string;
  upserts?: readonly Pick<StoredBlock, "id" | "html">[];
  deletedIds?: readonly string[];
  order?: readonly string[];
  conflicts?: readonly (Pick<StoredBlock, "id" | "html"> | MissingBlock)[];
}): boolean {
  let units = DOC_EXTRA_BYTES + (msg.title?.length ?? 0);
  for (const b of msg.upserts ?? []) units += BLOCK_EXTRA_BYTES + b.id.length + b.html.length;
  for (const id of msg.deletedIds ?? []) units += DELETE_ID_EXTRA_BYTES + id.length;
  for (const id of msg.order ?? []) units += ORDER_ID_EXTRA_BYTES + id.length;
  for (const c of msg.conflicts ?? []) units += "missing" in c ? CONFLICT_MISSING_BYTES + c.id.length : BLOCK_EXTRA_BYTES + c.id.length + c.html.length;
  if (units * 6 <= MAX_OPERATION_BYTES) return true;
  let bytes = DOC_EXTRA_BYTES + (msg.title ? textBytes(msg.title) : 0);
  for (const b of msg.upserts ?? []) bytes += blockBytes(b.id, b.html);
  for (const id of msg.deletedIds ?? []) bytes += DELETE_ID_EXTRA_BYTES + textBytes(id);
  for (const id of msg.order ?? []) bytes += ORDER_ID_EXTRA_BYTES + textBytes(id);
  for (const c of msg.conflicts ?? []) bytes += "missing" in c ? CONFLICT_MISSING_BYTES + textBytes(c.id) : blockBytes(c.id, c.html);
  return bytes <= MAX_OPERATION_BYTES;
}

/** Whether an editor's last save is within MAX_LAST_SAVE_BYTES. textBytes counts a JSON character six bytes at most. */
export function fitsLastSave(entry: unknown): boolean {
  const json = JSON.stringify(entry) ?? "";
  return json.length * 6 <= MAX_LAST_SAVE_BYTES || textBytes(json) <= MAX_LAST_SAVE_BYTES;
}

/** A save or read refused for its size: of a block, of the document stored or read, or of the save it would record. */
export class DocumentLimitError extends Error {
  override readonly name = "DocumentLimitError";
  readonly code: "document_too_large" | "block_too_large" | "save_too_large" | "read_too_large";
  constructor(code: DocumentLimitError["code"], message: string) {
    super(message);
    this.code = code;
  }
}
