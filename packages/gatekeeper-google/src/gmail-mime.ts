// Gmail's message shapes, and the MIME, header, address and attachment code that reads and writes them.

import type {
  EmailAddress, GmailAttachmentInfo, GmailAttachmentInput, GmailHeader,
} from "./types";
import { createMimeMessage } from "mimetext/browser";
import PostalMime, { addressParser } from "postal-mime";
import type {Attachment as PostalAttachment} from "postal-mime";
import type { GmailSendAs } from "./gmail-send-as";

/**
 * Internal type for parsed message info with raw label IDs (not yet resolved
 * to GmailLabel objects). The stub layer resolves labels via the label map.
 */
export type GmailMessageInfoRaw = {
  id: string;
  threadId: string;
  from: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  subject: string;
  timestamp: Date;
  labelIds: string[];
};

export type GmailThreadInfoRaw = {
  id: string;
  snippet?: string;
  subject: string;
  messageCount: number;
  latestMessageId: string;
  timestamp: Date;
  participants: EmailAddress[];
  unread: boolean;
  labelIds: string[];
};

/** A thread's snippet and per-message metadata, from which its summary is computed. */
export type GmailThreadMetadataRaw = {
  id: string;
  snippet?: string;
  messages: GmailMessageInfoRaw[];
};

export type GmailNormalizedRecipients = {
  to: string[];
  cc: string[];
  bcc: string[];
};

export type GmailOutboundAttachment = {
  filename: string;
  contentType: string;
  data: string;
  disposition?: "attachment" | "inline";
  contentId?: string;
  description: string;
  /** `"agent"` on a file the agent uploaded; omitted on bytes copied from this mailbox. */
  origin?: "agent";
};

export type GmailOutboundSpec = GmailNormalizedRecipients & {
  from: string;
  replyTo?: string[];
  date?: string;
  subject: string;
  text: string;
  html?: string;
  messageId: string;
  inReplyTo?: string;
  references?: string;
  attachments: GmailOutboundAttachment[];
};

export type GmailOutboundMessage = {
  raw: string;
  from: string;
  replyTo: string[];
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: string;
  html?: string;
  messageId: string;
  inReplyTo?: string;
  references?: string;
  attachments: GmailOutboundAttachment[];
};

/** Minimal thread data; message MIME is fetched lazily by message capabilities. */
export type GmailThreadRaw = {
  id: string;
  snippet: string;
  messages: Array<{ id: string; threadId: string }>;
};

/**
 * Message data from Gmail API when using format=raw. The `raw` field
 * contains the full RFC 2822 MIME message as a base64url-encoded string,
 * which postal-mime parses into structured headers and body content.
 */
export type GmailMessageRaw = {
  id: string;
  threadId: string;
  labelIds?: string[];
  raw: string;
  internalDate: string;
};

export type GmailMessageRef = {
  id: string;
  threadId: string;
  snippet?: string;
};

export type GmailPayloadPart = {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: Array<{name: string; value: string}>;
  body?: {attachmentId?: string; size?: number; data?: string};
  parts?: GmailPayloadPart[];
};

export type GmailMessageFull = {
  id: string;
  threadId: string;
  labelIds?: string[];
  snippet?: string;
  internalDate: string;
  sizeEstimate?: number;
  payload?: GmailPayloadPart;
};

export type GmailAttachmentSnapshot = {
  key: string;
  messageId: string;
  attachmentId?: string;
  inlineData?: string;
  info: GmailAttachmentInfo;
};

export type GmailDraftRaw = {
  id: string;
  message: GmailMessageRaw;
};

export type GmailDraftFull = {
  id: string;
  message: GmailMessageFull;
};

export type GmailDraftRef = {
  id: string;
  message?: {id: string; threadId?: string};
};

export type GmailLabelRaw = {
  id: string;
  name: string;
  type: "system" | "user";
};

/** Maximum attachment content exposed through Gmail capabilities. */
export const MAX_GMAIL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Conservative raw-message ceiling aligned with Gmail's documented 25 MB personal limit. */
export const MAX_GMAIL_FORWARD_SOURCE_BYTES = 25 * 1024 * 1024;
const MAX_GMAIL_MESSAGE_HEADERS = 256;
const MAX_GMAIL_MESSAGE_HEADER_BYTES = 128 * 1024;

export function boundedGmailHeaders<T>(headers: Iterable<T>, convert: (header: T) => GmailHeader): GmailHeader[] {
  const encoder = new TextEncoder();
  const result: GmailHeader[] = [];
  let totalBytes = 0;
  for (const source of headers) {
    if (result.length === MAX_GMAIL_MESSAGE_HEADERS) {
      throw new Error(`Gmail message has more than ${MAX_GMAIL_MESSAGE_HEADERS} headers.`);
    }
    const header = convert(source);
    const remainingBytes = MAX_GMAIL_MESSAGE_HEADER_BYTES - totalBytes;
    // UTF-8 uses at least one byte per UTF-16 code unit, so reject obviously oversized values
    // before TextEncoder allocates an equally unbounded byte array.
    if (header.name.length + header.value.length > remainingBytes) {
      throw new Error(
        `Gmail message headers exceed the ${MAX_GMAIL_MESSAGE_HEADER_BYTES}-byte safe-read limit.`);
    }
    const encodedBytes = encoder.encode(header.name).byteLength +
      encoder.encode(header.value).byteLength;
    if (encodedBytes > remainingBytes) {
      throw new Error(
        `Gmail message headers exceed the ${MAX_GMAIL_MESSAGE_HEADER_BYTES}-byte safe-read limit.`);
    }
    totalBytes += encodedBytes;
    result.push(header);
  }
  return result;
}

/** Return the exact decoded byte length of valid padded or unpadded base64url data. */
export function base64UrlDecodedByteLength(data: string): number {
  const match = /^([A-Za-z0-9_-]*)(={0,2})$/.exec(data);
  if (!match || match[0].length !== data.length) throw new Error("Invalid base64url data.");
  const contentLength = match[1].length;
  const paddingLength = match[2].length;
  const remainder = contentLength % 4;
  if (remainder === 1 || (paddingLength > 0 &&
      (data.length % 4 !== 0 || paddingLength !== 4 - remainder))) {
    throw new Error("Invalid base64url padding.");
  }
  if (remainder === 2 || remainder === 3) {
    const sextet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
      .indexOf(match[1].at(-1)!);
    const unusedBits = remainder === 2 ? 4 : 2;
    if ((sextet & ((1 << unusedBits) - 1)) !== 0) {
      throw new Error("Invalid base64url padding bits.");
    }
  }
  return Math.floor(contentLength * 3 / 4);
}

function base64UrlToBase64(data: string): string {
  base64UrlDecodedByteLength(data);
  const base64 = data.replace(/-/g, "+").replace(/_/g, "/");
  return base64.padEnd(Math.ceil(base64.length / 4) * 4, "=");
}

export function decodeBase64UrlToBytes(data: string): Uint8Array {
  const binary = atob(base64UrlToBase64(data));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

// The value of each base64 character, in the URL-safe alphabet and the standard one; -1 for the rest.
const BASE64_SEXTETS = new Int8Array(256).fill(-1);
for (const last of ["-_", "+/"]) {
  const alphabet = `ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789${last}`;
  for (let i = 0; i < 64; i++) BASE64_SEXTETS[alphabet.charCodeAt(i)] = i;
}
// What a JSON number, `true`, `false` or `null` is written with.
const JSON_SCALAR_RE = /[-+.0-9A-Za-z]/;

/**
 * Decodes the `data` string of a Gmail `attachments.get` JSON answer as it arrives: the
 * attachment's bytes, of which there must be exactly `size`. Nothing of `json` is read before the
 * result is, each of its chunks is decoded as it comes and kept no longer, and cancelling the
 * result cancels `json`.
 *
 * The answer is one object whose members are strings, numbers, `true`, `false` or `null`, around
 * `data` in any order. `data` is base64 in either alphabet, padded or not, and any of its characters may be written
 * as a JSON escape, as `=` is by some serializers. Any other answer errors the stream, with no
 * text of the answer in the error. So does a count of bytes that is not `size`: as soon as there
 * are more, and at the string's end when there are fewer.
 */
export function gmailAttachmentBytes(
    json: ReadableStream<Uint8Array>, size: number): ReadableStream<Uint8Array> {
  const reader = json.getReader();
  const invalid = () => new Error("Gmail returned an invalid attachment response.");
  const mismatch = () => new Error("Attachment content no longer matches the authorized snapshot.");
  let state: "open" | "member" | "key" | "colon" | "value" | "string" | "scalar" | "data" |
    "after" | "end" = "open";
  let escaped = false;
  // How much of `data` the member's key has matched so far; -1 once it is some other key.
  let matched = 0;
  let found = false;
  // Where in an escape `data` stands: 0 outside one, 1 after its `\`, 2 to 5 at the hex digits
  // of `\uXXXX`, whose value so far is `unit`.
  let escapeAt = 0;
  let unit = 0;
  // The bits of the string not yet written out as a byte, and how many of them there are.
  let pending = 0;
  let bits = 0;
  let padding = 0;
  let total = 0;
  const decode = (chunk: Uint8Array): Uint8Array => {
    const bytes = new Uint8Array(Math.ceil(chunk.byteLength * 3 / 4) + 1);
    let length = 0;
    for (let i = 0; i < chunk.byteLength; i++) {
      const byte = chunk[i];
      if (state === "data") {
        // The character this byte is, or the one that the escape it ends stands for.
        let char = byte;
        if (escapeAt === 1) {
          // `\/` and `\uXXXX` are the escapes that can stand for a base64 character.
          if (byte === 0x75) {
            escapeAt = 2;
            unit = 0;
            continue;
          }
          if (byte !== 0x2f) throw invalid();
          escapeAt = 0;
        } else if (escapeAt > 1) {
          const digit = parseInt(String.fromCharCode(byte), 16);
          if (Number.isNaN(digit)) throw invalid();
          unit = unit << 4 | digit;
          if (escapeAt++ < 5) continue;
          escapeAt = 0;
          char = unit;
        } else if (byte === 0x5c) {
          escapeAt = 1;
          continue;
        } else if (byte === 0x22) {
          if (bits === 6) throw invalid();
          if (total + length !== size) throw mismatch();
          state = "after";
          continue;
        }
        // A character past the table has no sextet, and is refused as the rest are.
        const sextet = BASE64_SEXTETS[char];
        if (sextet >= 0 && padding === 0) {
          pending = (pending << 6 | sextet) & 0xfff;
          bits += 6;
          if (bits >= 8) {
            bits -= 8;
            bytes[length++] = pending >> bits;
          }
        } else if (char === 0x3d && bits !== 6 && padding < bits / 2) {
          // `=`, as many as the last quartet is short of: 4 bits are left after two characters.
          padding++;
        } else {
          throw invalid();
        }
        continue;
      }
      const blank = byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;
      switch (state) {
        case "open":
          if (byte === 0x7b) state = "member";
          else if (!blank) throw invalid();
          break;
        case "member":
          if (byte === 0x22) {
            state = "key";
            matched = 0;
          } else if (byte === 0x7d) state = "end";
          else if (!blank) throw invalid();
          break;
        case "key":
        case "string":
          if (escaped) escaped = false;
          else if (byte === 0x5c) {
            escaped = true;
            matched = -1;
          } else if (byte === 0x22) state = state === "key" ? "colon" : "after";
          else if (state === "key") {
            matched = matched >= 0 && byte === "data".charCodeAt(matched) ? matched + 1 : -1;
          }
          break;
        case "colon":
          if (byte === 0x3a) state = "value";
          else if (!blank) throw invalid();
          break;
        case "value":
          if (blank) break;
          if (matched === 4) {
            if (byte !== 0x22 || found) throw invalid();
            found = true;
            state = "data";
          } else if (byte === 0x22) state = "string";
          else if (JSON_SCALAR_RE.test(String.fromCharCode(byte))) state = "scalar";
          else throw invalid();
          break;
        case "scalar":
        case "after":
          if (state === "scalar" && JSON_SCALAR_RE.test(String.fromCharCode(byte))) break;
          if (byte === 0x2c) state = "member";
          else if (byte === 0x7d) state = "end";
          else if (blank) state = "after";
          else throw invalid();
          break;
        case "end":
          if (!blank) throw invalid();
      }
    }
    total += length;
    if (total > size) throw mismatch();
    return bytes.subarray(0, length);
  };
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (true) {
          const chunk = await reader.read();
          // Cancelling ends a read in progress the way the answer's own end does.
          if (cancelled) return;
          if (chunk.done) {
            if (state !== "end") throw invalid();
            if (!found) throw new Error("Attachment content is no longer available.");
            controller.close();
            return;
          }
          const bytes = decode(chunk.value);
          if (bytes.byteLength > 0) {
            controller.enqueue(bytes);
            return;
          }
        }
      } catch (error) {
        // An answer that broke or was refused is let go, and the stream errors with the same.
        reader.cancel(error).catch(() => {});
        throw error;
      }
    },
    cancel: reason => {
      cancelled = true;
      return reader.cancel(reason);
    },
  }, {highWaterMark: 0});
}

class UnsafeMimeReconstructionError extends Error {}

const parsedMimeReconstructionErrors = new WeakMap<import("postal-mime").Email, string>();

/**
 * Parse a format=raw Gmail message from bytes, preserving per-part charset decoding.
 */
export async function parseMimeMessage(raw: string): Promise<import("postal-mime").Email> {
  const bytes = decodeBase64UrlToBytes(raw);
  try {
    const parsed = await PostalMime.parse(bytes);
    try {
      const metadata = extractMimeAttachmentMetadata(bytes);
      if (metadata.length === parsed.attachments.length &&
          metadata.every((item, index) => {
            const attachment = parsed.attachments[index];
            return baseMimeType(item.contentType) === baseMimeType(attachment.mimeType) &&
              item.disposition === (attachment.disposition?.toLowerCase() ?? null) &&
              item.contentId === normalizeMimeContentId(attachment.contentId);
          })) {
        parsedAttachmentMetadata.set(parsed, metadata);
      }
    } catch (error) {
      if (error instanceof UnsafeMimeReconstructionError) {
        parsedMimeReconstructionErrors.set(parsed, error.message);
      }
      // Body/header reads can still use PostalMime. Attachment-preserving writes fail closed below.
    }
    return parsed;
  } catch {
    // Parser errors may quote malformed header or body content; keep them safe for server logs.
    throw new Error("Unable to parse Gmail MIME message.");
  }
}

export function parseAddressList(
    value: string, options?: import("postal-mime").AddressParserOptions): import("postal-mime").Address[] {
  try {
    return addressParser(value, options);
  } catch {
    throw new Error("Unable to parse an email address list.");
  }
}

/** Convert a postal-mime Address to our EmailAddress type. */
export function postalAddressToEmailAddress(addr: import("postal-mime").Address): EmailAddress {
  if (addr.address) {
    return addr.name ? { address: addr.address, name: addr.name } : { address: addr.address };
  }
  // Group address — take the first mailbox, or fall back to the group name.
  const first = addr.group?.[0];
  if (first?.address) {
    return first.name ? { address: first.address, name: first.name } : { address: first.address };
  }
  return { address: '', name: addr.name };
}

export function postalAddressListToEmailAddresses(addrs: import("postal-mime").Address[] | undefined): EmailAddress[] {
  if (!addrs) return [];
  const result: EmailAddress[] = [];
  for (const addr of addrs) {
    if (addr.address) {
      result.push(addr.name ? { address: addr.address, name: addr.name } : { address: addr.address });
    } else if (addr.group) {
      for (const mb of addr.group) {
        result.push(mb.name ? { address: mb.address, name: mb.name } : { address: mb.address });
      }
    }
  }
  return result;
}

export function parseEmailRecipient(input: string): EmailAddress {
  // oxlint-disable-next-line no-control-regex -- intentionally rejecting control chars (header-injection guard)
  if (/[\x00-\x1f\x7f]/.test(input)) {
    throw new Error("Email addresses must not contain control characters.");
  }
  const parsed = parseAddressList(input);
  if (parsed.length !== 1 || !parsed[0].address || parsed[0].group) {
    throw new Error("Expected exactly one recipient mailbox.");
  }
  const address = parsed[0].address.trim();
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1 || address.length > 320 || /[<>\s,;]/.test(address)) {
    throw new Error("Invalid recipient mailbox.");
  }
  const name = parsed[0].name?.trim();
  return name ? {address, name} : {address};
}

/** `"Name" <address>`, or the bare address when it has no name, as the MIME builder writes it. */
export function formatEmailAddress(value: EmailAddress): string {
  if (!value.name) return value.address;
  return `"${value.name.replace(/(["\\])/g, "\\$1")}" <${value.address}>`;
}

/** Parse a normalized recipient while retaining its display name for public metadata. */
export function emailRecipientToAddress(input: string): EmailAddress {
  return parseEmailRecipient(input);
}

function parseEmailRecipients(inputs: string[]): EmailAddress[] {
  const result: EmailAddress[] = [];
  const seen = new Set<string>();
  for (const input of inputs) {
    const recipient = parseEmailRecipient(input);
    const key = recipient.address.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(recipient);
    }
  }
  return result;
}

export function normalizeEmailRecipients(inputs: string[]): string[] {
  return parseEmailRecipients(inputs).map(formatEmailAddress);
}

/**
 * Canonicalize and de-duplicate recipients across all three delivery fields.
 * Earlier fields win, so an address can never be emitted in To and again in CC/BCC.
 */
export function normalizeAggregateRecipients(
    to: string[] = [], cc: string[] = [], bcc: string[] = []): GmailNormalizedRecipients {
  const seen = new Set<string>();
  const normalizeField = (values: string[]) => parseEmailRecipients(values).filter(recipient => {
    const key = recipient.address.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(formatEmailAddress);
  return {
    to: normalizeField(to),
    cc: normalizeField(cc),
    bcc: normalizeField(bcc),
  };
}

const MESSAGE_ID_RE = /^<[^<>\s@]+@[^<>\s@]+>$/;
// Gmail search has its own operators and grouping syntax. Keep reconciliation IDs to the small
// dot-atom subset without search delimiters that cannot introduce a second term when interpolated
// into `q`. Domain literals and other obsolete forms fail closed.
const GMAIL_QUERY_MESSAGE_ID_RE =
  /^<[A-Za-z0-9][A-Za-z0-9.!#$%&'*+/=?^_`|~-]*@[A-Za-z0-9][A-Za-z0-9.!#$%&'*+/=?^_`|~-]*>$/;
const MAX_SUBJECT_BYTES = 998;
const MAX_REFERENCES_BYTES = 4096;

export function validateMessageId(value: string, label: string): string {
  const trimmed = value.trim();
  if (!MESSAGE_ID_RE.test(trimmed) || new TextEncoder().encode(trimmed).byteLength > MAX_SUBJECT_BYTES) {
    throw new Error(`Invalid ${label}.`);
  }
  return trimmed;
}

/** Return a Message-ID only when it is safe to use as a Gmail `rfc822msgid:` query value. */
export function gmailMessageIdQueryValue(value: string): string {
  const messageId = validateMessageId(value, "Message-ID");
  if (!GMAIL_QUERY_MESSAGE_ID_RE.test(messageId)) {
    throw new Error("Message-ID cannot be used safely in a Gmail search query.");
  }
  return messageId.slice(1, -1);
}

function foldReferenceTokens(tokens: string[]): string {
  let lines: string[] = [];
  let current = '';
  for (const token of tokens) {
    if (current && current.length + 1 + token.length > 76) {
      lines.push(current);
      current = token;
    } else {
      current = current ? `${current} ${token}` : token;
    }
  }
  if (current) lines.push(current);
  return lines.join('\r\n ');
}

function parseReferenceTokens(references: string, enforceBudget = true): string[] {
  const tokens: string[] = [];
  let offset = 0;
  while (offset < references.length) {
    while (offset < references.length && /\s/.test(references[offset]!)) offset++;
    if (offset === references.length) break;
    if (references[offset] !== "<") throw new Error("Invalid References header.");
    const end = references.indexOf(">", offset + 1);
    if (end < 0) throw new Error("Invalid References header.");
    const token = references.slice(offset, end + 1);
    tokens.push(validateMessageId(token, "References header"));
    offset = end + 1;
    if (offset < references.length && !/\s/.test(references[offset]!)) {
      throw new Error("Invalid References header.");
    }
  }
  if (tokens.length === 0 || (enforceBudget &&
      new TextEncoder().encode(foldReferenceTokens(tokens)).byteLength > MAX_REFERENCES_BYTES)) {
    throw new Error("Invalid References header.");
  }
  return tokens;
}

function normalizeReferences(references: string): string {
  return foldReferenceTokens(parseReferenceTokens(references));
}

/**
 * The Message-ID `buildEncodedEmail` writes for `value` in a Message-ID or In-Reply-To header.
 * @throws When the builder would refuse the value.
 */
export function normalizeMessageIdHeader(value: string): string {
  return validateMessageId(value, "Message-ID");
}

/**
 * The message IDs `buildEncodedEmail` writes, in order, for `references` in the References
 * header. The header joins them with spaces, folded across lines.
 * @throws When the builder would refuse the value.
 */
export function normalizeReferencesHeader(references: string): string[] {
  return parseReferenceTokens(references);
}

export function foldReferences(references: string | undefined, parentId: string): string {
  let valid: string[] = [];
  if (references) {
    try {
      valid = parseReferenceTokens(references, false);
    } catch {
      // A malformed provider header contributes no history; the current parent remains enough to
      // thread the reply safely.
    }
  }
  const bounded = valid.length > 20
    ? [valid[0], ...valid.slice(-18)]
    : valid;
  const tokens = [...bounded.filter(token => token !== parentId), parentId];
  while (new TextEncoder().encode(foldReferenceTokens(tokens)).byteLength > MAX_REFERENCES_BYTES) {
    if (tokens.length === 1) throw new Error("Invalid source Message-ID.");
    // Retain the oldest reference and newest context for as long as the byte budget permits.
    tokens.splice(tokens.length > 2 ? 1 : 0, 1);
  }
  return foldReferenceTokens(tokens);
}

/**
 * The text `buildEncodedEmail` encodes for a plain-text or HTML body: every line break (CR, LF or
 * CRLF) becomes CRLF, as RFC 5322 requires.
 * @throws When the body contains a NUL character.
 */
export function normalizeTextBody(body: string): string {
  if (body.includes('\0')) throw new Error("Email body must not contain NUL bytes.");
  return body.replace(/\r\n|\r|\n/g, '\r\n');
}

export function foldBase64(value: string): string {
  return value.match(/.{1,76}/g)?.join('\r\n') ?? '';
}

function encodeHeaderWords(value: string): string[] {
  // Keep each encoded-word comfortably under RFC 2047's 75-character limit,
  // splitting only between Unicode code points.
  const chunks: string[] = [];
  let chunk = '';
  for (const char of value) {
    if (chunk && new TextEncoder().encode(chunk + char).byteLength > 36) {
      chunks.push(chunk);
      chunk = char;
    } else {
      chunk += char;
    }
  }
  if (chunk || chunks.length === 0) chunks.push(chunk);
  return chunks.map(chunkValue => `=?utf-8?B?${bytesToBase64(new TextEncoder().encode(chunkValue))}?=`);
}

function encodeSubjectHeader(subject: string): string {
  const words = encodeHeaderWords(subject);
  return `Subject: ${words[0]}${words.slice(1).map(word => `\r\n ${word}`).join('')}`;
}

function encodeMailboxHeader(values: string[]): string {
  return normalizeEmailRecipients(values).map(value => {
    const mailbox = parseEmailRecipient(value);
    return mailbox.name
      ? `${encodeHeaderWords(mailbox.name).join("\r\n ")} <${mailbox.address}>`
      : mailbox.address;
  }).join(",\r\n ");
}

function replaceMailboxHeader(raw: string, name: string, values: string[]): string {
  const header = `${name}: ${encodeMailboxHeader(values)}`;
  const pattern = new RegExp(`^${name}:[^\\r\\n]*(?:\\r\\n[ \\t][^\\r\\n]*)*`, "mi");
  if (!pattern.test(raw)) throw new Error(`Unable to encode the ${name} address header safely.`);
  // A callback, so an address holding `$&` or `$$` is written as it is, not as a pattern.
  return raw.replace(pattern, () => header);
}

function validateAttachmentHeaderValue(value: string, label: string): string {
  // oxlint-disable-next-line no-control-regex -- guards MIME attachment header construction
  if (/[\x00-\x1f\x7f]/.test(value) ||
      new TextEncoder().encode(value).byteLength > MAX_SUBJECT_BYTES) {
    throw new Error(`Invalid attachment ${label}.`);
  }
  return value;
}

function validateDateHeader(value: string): string {
  // oxlint-disable-next-line no-control-regex -- guards RFC 5322 header construction
  if (/[^\t\x20-\x7e]/.test(value) || new TextEncoder().encode(value).byteLength > 998 ||
      !Number.isFinite(new Date(value).valueOf())) {
    throw new Error("Invalid email Date header.");
  }
  return value;
}

function validateAttachmentContentType(value: string): string {
  return serializeParameterizedMimeHeader(parseParameterizedMimeHeader(value, true));
}

function normalizeAttachmentContentType(value: string): string {
  const contentType = parseParameterizedMimeHeader(value, true);
  // Filename is modeled separately. Normalize uploads and provider parts the same way so
  // MIMEText's filename-derived name parameter cannot change their identity or fingerprint.
  contentType.parameters = contentType.parameters.filter(parameter =>
    parameter.name !== "name" && !parameter.name.startsWith("name*"));
  return serializeParameterizedMimeHeader(contentType);
}

/**
 * Validate a regular file upload of at most 10 MiB, returning its normalized filename and media
 * type. Inline parts, path-like filenames, and multipart container types are not supported.
 */
export function normalizeGmailAttachmentInput(input: GmailAttachmentInput): GmailAttachmentInput {
  const filename = validateAttachmentHeaderValue(input.filename, "filename");
  if (!filename.trim() || filename === "." || filename === ".." || /[/\\]/.test(filename)) {
    throw new Error("Invalid attachment filename.");
  }
  // A MIME parser decodes an RFC 2047 encoded word even inside an RFC 2231 parameter, so such a
  // name would not read back as written, and the part could no longer be identified.
  if (/=\?[^?]*\?[bq]\?[^?]*\?=/i.test(filename)) {
    throw new Error("Attachment filename must not contain an RFC 2047 encoded word (=?charset?B?...?=).");
  }
  const mimeType = normalizeAttachmentContentType(input.mimeType);
  if (baseMimeType(mimeType).startsWith("multipart/")) {
    throw new Error("Multipart attachment uploads are not supported.");
  }
  if (input.content.byteLength > MAX_GMAIL_ATTACHMENT_BYTES) {
    throw new Error(`Attachment exceeds the ${MAX_GMAIL_ATTACHMENT_BYTES}-byte limit.`);
  }
  return {filename, mimeType, content: input.content};
}

/** Validate a regular file upload and encode its exact bytes as an agent-supplied MIME part. */
export function gmailAttachmentInputToOutbound(input: GmailAttachmentInput): GmailOutboundAttachment {
  const {filename, mimeType, content} = normalizeGmailAttachmentInput(input);
  return {
    filename,
    contentType: mimeType,
    data: foldBase64(bytesToBase64(new Uint8Array(content))),
    disposition: "attachment",
    description: filename,
    origin: "agent",
  };
}

function baseMimeType(value: string): string {
  return value.split(";", 1)[0].trim().toLowerCase();
}

type MimeParameter = {name: string; value: string};
type ParameterizedMimeHeader = {value: string; parameters: MimeParameter[]};

const MIME_TOKEN_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

function parseParameterizedMimeHeader(
    input: string, contentType = false): ParameterizedMimeHeader {
  // oxlint-disable-next-line no-control-regex -- MIME headers must never carry injected line breaks
  if (/[^\t\x20-\x7e]/.test(input) || input.length > 8192) {
    throw new Error("Invalid attachment content type.");
  }
  input = stripMimeComments(input);
  let offset = 0;
  const skipWhitespace = () => {
    while (input[offset] === " " || input[offset] === "\t") offset++;
  };
  skipWhitespace();
  const valueStart = offset;
  while (offset < input.length && input[offset] !== ";") offset++;
  const value = input.slice(valueStart, offset).trim().toLowerCase();
  if (contentType) {
    const [type, subtype, extra] = value.split("/");
    if (!type || !subtype || extra !== undefined ||
        !MIME_TOKEN_RE.test(type) || !MIME_TOKEN_RE.test(subtype)) {
      throw new Error("Invalid attachment content type.");
    }
  } else if (!MIME_TOKEN_RE.test(value)) {
    throw new Error("Invalid MIME structured header.");
  }

  const parameters: MimeParameter[] = [];
  while (offset < input.length) {
    offset++;
    skipWhitespace();
    const nameStart = offset;
    while (offset < input.length && input[offset] !== "=" && input[offset] !== ";" &&
        input[offset] !== " " && input[offset] !== "\t") offset++;
    const name = input.slice(nameStart, offset).toLowerCase();
    skipWhitespace();
    if (!MIME_TOKEN_RE.test(name) || input[offset] !== "=") {
      throw new Error(contentType
        ? "Invalid attachment content type."
        : "Invalid MIME structured header.");
    }
    offset++;
    skipWhitespace();
    let parsedParameterValue = "";
    if (input[offset] === '"') {
      offset++;
      let closed = false;
      while (offset < input.length) {
        const char = input[offset++];
        if (char === '"') {
          closed = true;
          break;
        }
        if (char === "\\") {
          if (offset >= input.length) break;
          parsedParameterValue += input[offset++];
        } else {
          parsedParameterValue += char;
        }
      }
      if (!closed) throw new Error(contentType
        ? "Invalid attachment content type."
        : "Invalid MIME structured header.");
      skipWhitespace();
      if (offset < input.length && input[offset] !== ";") {
        throw new Error(contentType
          ? "Invalid attachment content type."
          : "Invalid MIME structured header.");
      }
    } else {
      const parameterStart = offset;
      while (offset < input.length && input[offset] !== ";" &&
          input[offset] !== " " && input[offset] !== "\t") offset++;
      parsedParameterValue = input.slice(parameterStart, offset);
      skipWhitespace();
      if (!parsedParameterValue || !MIME_TOKEN_RE.test(parsedParameterValue) ||
          (offset < input.length && input[offset] !== ";")) {
        throw new Error(contentType
          ? "Invalid attachment content type."
          : "Invalid MIME structured header.");
      }
    }
    parameters.push({name, value: parsedParameterValue});
  }
  return {value, parameters};
}

function stripMimeComments(input: string): string {
  let result = "";
  let quoted = false;
  let commentDepth = 0;
  for (let offset = 0; offset < input.length; offset++) {
    const char = input[offset];
    if (commentDepth > 0) {
      if (char === "\\") {
        if (++offset >= input.length) throw new Error("Invalid MIME structured header.");
      } else if (char === "(") {
        commentDepth++;
      } else if (char === ")") {
        commentDepth--;
      }
      continue;
    }
    if (quoted) {
      result += char;
      if (char === "\\" && offset + 1 < input.length) result += input[++offset];
      else if (char === '"') quoted = false;
    } else if (char === '"') {
      quoted = true;
      result += char;
    } else if (char === "(") {
      if (result && !/[ \t]$/.test(result)) result += " ";
      commentDepth = 1;
    } else {
      result += char;
    }
  }
  if (commentDepth !== 0) throw new Error("Invalid MIME structured header.");
  return result;
}

function serializeParameterizedMimeHeader(header: ParameterizedMimeHeader): string {
  return header.value + header.parameters.map(({name, value}) => {
    if (MIME_TOKEN_RE.test(value)) return `; ${name}=${value}`;
    return `; ${name}="${value.replace(/(["\\])/g, "\\$1")}"`;
  }).join("");
}

function encodeMimeParameter(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, char =>
    `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The Content-ID header value `buildEncodedEmail` writes for an attachment's `contentId`,
 * bracketed.
 * @throws When the builder would refuse the value.
 */
export function normalizeContentId(value: string): string {
  const trimmed = value.trim();
  const id = trimmed.startsWith("<") && trimmed.endsWith(">")
    ? trimmed.slice(1, -1)
    : trimmed;
  if (!id || /[<>\s]/.test(id)) throw new Error("Invalid attachment Content-ID.");
  validateAttachmentHeaderValue(id, "Content-ID");
  return `<${id}>`;
}

export function base64UrlEncodeUtf8(value: string): string {
  return base64UrlEncodeBytes(new TextEncoder().encode(value));
}

function base64ToBytes(value: string): Uint8Array {
  try {
    return Uint8Array.from(atob(value.replace(/\s/g, "")), char => char.charCodeAt(0));
  } catch {
    throw new Error("Invalid attachment base64 data.");
  }
}

export function base64UrlEncodeBytes(value: Uint8Array): string {
  return bytesToBase64(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function byteSequenceIndex(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  if (needle.length === 0) return from <= haystack.length ? from : -1;
  for (let i = from; i <= haystack.length - needle.length; i++) {
    let matches = true;
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        matches = false;
        break;
      }
    }
    if (matches) return i;
  }
  return -1;
}

function replaceByteSequences(
    haystack: Uint8Array,
    replacements: readonly {index: number; length: number; replacement: Uint8Array}[]): Uint8Array {
  const located = replacements.toSorted((left, right) => left.index - right.index);
  for (let i = 1; i < located.length; i++) {
    if (located[i].index < located[i - 1].index + located[i - 1].length) {
      throw new Error("Unable to assemble overlapping nested message attachments.");
    }
  }
  const size = located.reduce(
    (total, item) => total - item.length + item.replacement.length, haystack.length);
  const result = new Uint8Array(size);
  let sourceOffset = 0;
  let resultOffset = 0;
  for (const item of located) {
    const prefix = haystack.subarray(sourceOffset, item.index);
    result.set(prefix, resultOffset);
    resultOffset += prefix.length;
    result.set(item.replacement, resultOffset);
    resultOffset += item.replacement.length;
    sourceOffset = item.index + item.length;
  }
  result.set(haystack.subarray(sourceOffset), resultOffset);
  return result;
}

function uniqueMimeToken(prefix: string, sources: readonly Uint8Array[]): string {
  const encoder = new TextEncoder();
  for (;;) {
    const token = `${prefix}-${crypto.randomUUID()}`;
    const encoded = encoder.encode(token);
    if (sources.every(source => byteSequenceIndex(source, encoded) < 0)) return token;
  }
}

function nestedMessageEncoding(bytes: Uint8Array): "7bit" | "8bit" {
  const headerEnd = byteSequenceIndex(bytes, new TextEncoder().encode("\r\n\r\n"));
  if (headerEnd < 0) throw new Error("A nested email message must contain RFC 5322 headers.");
  let encoding: "7bit" | "8bit" = "7bit";
  let lineLength = 0;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 0) throw new Error("A nested email message cannot contain NUL bytes.");
    if (byte === 13) {
      if (bytes[i + 1] !== 10) {
        throw new Error("A nested email message must use CRLF line endings.");
      }
      i++;
      lineLength = 0;
      continue;
    }
    if (byte === 10) throw new Error("A nested email message must use CRLF line endings.");
    if (++lineLength > 998) {
      throw new Error("A nested email message contains a line longer than 998 bytes.");
    }
    if (byte > 127) {
      if (i < headerEnd) {
        throw new Error(
          "A nested email message with UTF-8 headers cannot be labeled message/rfc822.");
      }
      encoding = "8bit";
    }
  }
  return encoding;
}

function mimeHeaderValue(bytes: Uint8Array, name: string): string | undefined {
  const lines = new TextDecoder().decode(bytes).split(/\r\n|\n|\r/);
  const unfolded: string[] = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && unfolded.length > 0) {
      unfolded[unfolded.length - 1] += ` ${line.trim()}`;
    } else {
      unfolded.push(line);
    }
  }
  const prefix = `${name.toLowerCase()}:`;
  const header = unfolded.find(line => line.toLowerCase().startsWith(prefix));
  return header?.slice(prefix.length).trim();
}

function mimeParameter(
    value: string | undefined, name: string,
    headerKind: "content-type" | "content-disposition"): string | undefined {
  if (!value) return undefined;
  const parsed = parseParameterizedMimeHeader(value, headerKind === "content-type");
  const extended = parameterValue(parsed, `${name.toLowerCase()}*`);
  if (extended !== undefined) {
    const encoded = extended;
    const payload = /^[^']*'[^']*'(.*)$/.exec(encoded)?.[1] ?? encoded;
    try {
      return decodeURIComponent(payload);
    } catch {
      throw new Error(`Invalid MIME ${name} parameter encoding.`);
    }
  }
  return parameterValue(parsed, name.toLowerCase());
}

function mimeTransferEncoding(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = parseParameterizedMimeHeader(value);
    if (parsed.parameters.length > 0 || ![
      "7bit", "8bit", "binary", "base64", "quoted-printable",
    ].includes(parsed.value)) {
      throw new UnsafeMimeReconstructionError(
        "Cannot safely edit a draft with an unsupported MIME transfer encoding.");
    }
    return parsed.value;
  } catch (error) {
    if (error instanceof UnsafeMimeReconstructionError) throw error;
    throw new UnsafeMimeReconstructionError(
      "Cannot safely edit a draft with an unsupported MIME transfer encoding.");
  }
}

type MimeMetadataEntity = {
  contentType: string;
  disposition: string | null;
  contentId: string | null;
  children: MimeMetadataEntity[];
  depth: number;
  body: Uint8Array;
  rfc822Body?: Uint8Array;
  transferEncoding?: string;
};

type MimeAttachmentMetadata = {
  contentType: string;
  disposition: string | null;
  contentId: string | null;
  exactBytes: Uint8Array;
  transferEncoded: boolean;
};

type MimeMetadataBudget = {remainingWork: number; entities: number};

const MAX_MIME_METADATA_ENTITIES = 2048;
const MAX_MIME_METADATA_DEPTH = 256;
const MIME_METADATA_WORK_FACTOR = 8;

const parsedAttachmentMetadata = new WeakMap<
  import("postal-mime").Email, readonly MimeAttachmentMetadata[]>();

function mimeHeaderSeparator(bytes: Uint8Array): {index: number; length: number} | undefined {
  if (bytes[0] === 13 && bytes[1] === 10) return {index: 0, length: 2};
  if (bytes[0] === 10 || bytes[0] === 13) return {index: 0, length: 1};
  const crlf = byteSequenceIndex(bytes, new Uint8Array([13, 10, 13, 10]));
  const lf = byteSequenceIndex(bytes, new Uint8Array([10, 10]));
  if (crlf < 0) return lf >= 0 ? {index: lf, length: 2} : undefined;
  if (lf < 0 || crlf < lf) return {index: crlf, length: 4};
  return {index: lf, length: 2};
}

function parameterValue(header: ParameterizedMimeHeader, name: string): string | undefined {
  return header.parameters.find(parameter => parameter.name === name)?.value;
}

function validateMimeBoundary(boundary: string | undefined): string {
  if (!boundary || boundary.length > 70 || /[^\x20-\x7e]/.test(boundary)) {
    throw new Error("Invalid MIME multipart boundary.");
  }
  return boundary;
}

function mimeLine(bytes: Uint8Array, start: number): {end: number; next: number} {
  let end = start;
  while (end < bytes.length && bytes[end] !== 10 && bytes[end] !== 13) end++;
  let next = end;
  if (bytes[next] === 13) next++;
  if (bytes[next] === 10) next++;
  return {end, next};
}

function splitMultipartBody(bytes: Uint8Array, boundary: string): Uint8Array[] {
  boundary = validateMimeBoundary(boundary);
  const marker = `--${boundary}`;
  const parts: Uint8Array[] = [];
  let partStart: number | undefined;
  for (let offset = 0; offset < bytes.length;) {
    const {end, next} = mimeLine(bytes, offset);
    const line = new TextDecoder().decode(bytes.subarray(offset, end));
    if (line.startsWith(marker)) {
      const suffix = line.slice(marker.length);
      const closing = suffix.startsWith("--");
      const padding = closing ? suffix.slice(2) : suffix;
      if (/^[ \t]*$/.test(padding)) {
        if (partStart !== undefined) {
          let partEnd = offset;
          // The line break immediately before a boundary belongs to the delimiter, not the part.
          if (bytes[partEnd - 2] === 13 && bytes[partEnd - 1] === 10) partEnd -= 2;
          else if (bytes[partEnd - 1] === 10 || bytes[partEnd - 1] === 13) partEnd--;
          parts.push(bytes.subarray(partStart, partEnd));
        }
        if (closing) return parts;
        partStart = next;
      }
    }
    if (next <= offset) break;
    offset = next;
  }
  if (partStart !== undefined && partStart < bytes.length) parts.push(bytes.subarray(partStart));
  return parts;
}

function hexNibble(byte: number | undefined): number {
  return byte !== undefined && byte >= 48 && byte <= 57
    ? byte - 48
    : byte !== undefined && byte >= 65 && byte <= 70
      ? byte - 55
      : byte !== undefined && byte >= 97 && byte <= 102 ? byte - 87 : -1;
}

function decodeQuotedPrintableBytes(bytes: Uint8Array, budget: MimeMetadataBudget): Uint8Array {
  if (bytes.byteLength > budget.remainingWork) {
    throw new Error("Gmail MIME metadata exceeds safe parsing limits.");
  }
  const result = new Uint8Array(bytes.length);
  let outputOffset = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 61) {
      result[outputOffset++] = bytes[i];
      continue;
    }
    if (bytes[i + 1] === 13 && bytes[i + 2] === 10) {
      i += 2;
      continue;
    }
    if (bytes[i + 1] === 10) {
      i++;
      continue;
    }
    const high = hexNibble(bytes[i + 1]);
    const low = hexNibble(bytes[i + 2]);
    if (high >= 0 && low >= 0) {
      result[outputOffset++] = high * 16 + low;
      i += 2;
    } else {
      result[outputOffset++] = bytes[i];
    }
  }
  return result.subarray(0, outputOffset);
}

function decodeMimeBase64Bytes(bytes: Uint8Array, budget: MimeMetadataBudget): Uint8Array {
  if (bytes.byteLength > budget.remainingWork) {
    throw new Error("Gmail MIME metadata exceeds safe parsing limits.");
  }
  const result = new Uint8Array(bytes.length);
  let outputOffset = 0;
  let buffer = 0;
  let bits = 0;
  let sextets = 0;
  let padding = 0;
  let sawPadding = false;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (const byte of bytes) {
    // RFC 2045 §6.8: base64 decoders ignore characters outside the alphabet, as PostalMime does.
    if (byte === 61) {
      sawPadding = true;
      padding++;
      if (padding > 2) throw new Error("Invalid attachment base64 data.");
      continue;
    }
    const value = alphabet.indexOf(String.fromCharCode(byte));
    if (value < 0) continue;
    if (sawPadding) throw new Error("Invalid attachment base64 data.");
    buffer = buffer << 6 | value;
    bits += 6;
    sextets++;
    if (bits >= 8) {
      bits -= 8;
      result[outputOffset++] = buffer >> bits & 0xff;
      buffer = bits === 0 ? 0 : buffer & ((1 << bits) - 1);
    }
  }
  if (sextets % 4 === 1 || (padding > 0 && (sextets + padding) % 4 !== 0) ||
      (padding > 0 && padding !== (4 - sextets % 4) % 4)) {
    throw new Error("Invalid attachment base64 data.");
  }
  return result.subarray(0, outputOffset);
}

function normalizeMimeContentId(value: string | undefined): string | null {
  if (!value) return null;
  return value.trim().replace(/^<|>$/g, "");
}

function parseMimeMetadataEntity(
    bytes: Uint8Array, budget: MimeMetadataBudget, depth = 0,
    defaultContentType = "text/plain", messageRoot = true): MimeMetadataEntity {
  if (depth > MAX_MIME_METADATA_DEPTH || ++budget.entities > MAX_MIME_METADATA_ENTITIES ||
      bytes.byteLength > budget.remainingWork) {
    throw new Error("Gmail MIME metadata exceeds safe parsing limits.");
  }
  budget.remainingWork -= bytes.byteLength;
  const separator = mimeHeaderSeparator(bytes);
  if (!separator) throw new Error("Invalid MIME entity headers.");
  const headers = bytes.subarray(0, separator.index);
  if (!messageRoot) {
    for (const line of new TextDecoder().decode(headers).split(/\r\n|\n|\r/)) {
      if (!line || /^[ \t]/.test(line)) continue;
      const colon = line.indexOf(":");
      const name = colon > 0 ? line.slice(0, colon).trim().toLowerCase() : "";
      if (name.startsWith("content-") && ![
        "content-type", "content-transfer-encoding", "content-disposition", "content-id",
      ].includes(name)) {
        throw new UnsafeMimeReconstructionError(
          `Cannot safely edit a draft with unsupported MIME part header ${name}.`);
      }
    }
  }
  const rawContentType = mimeHeaderValue(headers, "Content-Type") ?? defaultContentType;
  const contentType = validateAttachmentContentType(rawContentType);
  const parsedContentType = parseParameterizedMimeHeader(contentType, true);
  const rawDisposition = mimeHeaderValue(headers, "Content-Disposition");
  const disposition = rawDisposition
    ? parseParameterizedMimeHeader(rawDisposition).value
    : null;
  const contentId = normalizeMimeContentId(mimeHeaderValue(headers, "Content-ID"));
  const body = bytes.subarray(separator.index + separator.length);
  const transferEncoding = mimeTransferEncoding(
    mimeHeaderValue(headers, "Content-Transfer-Encoding"));
  const boundary = parameterValue(parsedContentType, "boundary");
  const childDefault = parsedContentType.value === "multipart/digest"
    ? "message/rfc822"
    : "text/plain";
  const children = parsedContentType.value.startsWith("multipart/")
    ? splitMultipartBody(body, boundary ?? "").map(part =>
        parseMimeMetadataEntity(part, budget, depth + 1, childDefault, false))
    : [];
  const isInlineRfc822 = parsedContentType.value === "message/rfc822" &&
    (disposition === null || disposition === "inline");
  return {
    contentType,
    disposition,
    contentId,
    children,
    depth,
    body,
    ...(transferEncoding ? {transferEncoding} : {}),
    ...(isInlineRfc822 ? {
      rfc822Body: body,
    } : {}),
  };
}

function forcesRfc822Attachments(entity: MimeMetadataEntity): boolean {
  const mediaType = baseMimeType(entity.contentType);
  if (mediaType === "message/delivery-status" || mediaType === "message/feedback-report") {
    return true;
  }
  return entity.children.some(forcesRfc822Attachments);
}

function extractMimeAttachmentMetadata(bytes: Uint8Array): MimeAttachmentMetadata[] {
  const budget = {
    remainingWork: Math.max(bytes.byteLength, 1) * MIME_METADATA_WORK_FACTOR,
    entities: 0,
  };
  const root = parseMimeMetadataEntity(bytes, budget);
  const result: MimeMetadataEntity[] = [];
  const collectMessage = (entity: MimeMetadataEntity, rfc822Depth: number) => {
    const forceRfc822 = forcesRfc822Attachments(entity);
    const visit = (part: MimeMetadataEntity) => {
      const mediaType = baseMimeType(part.contentType);
      if (mediaType.startsWith("multipart/")) {
        for (const child of part.children) visit(child);
      } else if (mediaType === "message/rfc822" &&
          (part.disposition === null || part.disposition === "inline") && !forceRfc822) {
        if (rfc822Depth >= 10 || !part.rfc822Body) {
          result.push(part);
        } else {
          const decoded = part.transferEncoding === "base64"
            ? decodeMimeBase64Bytes(part.rfc822Body, budget)
            : part.transferEncoding === "quoted-printable"
              ? decodeQuotedPrintableBytes(part.rfc822Body, budget)
              : part.rfc822Body;
          collectMessage(
            parseMimeMetadataEntity(decoded, budget, part.depth + 1), rfc822Depth + 1);
        }
      } else if ((mediaType !== "text/plain" && mediaType !== "text/html") ||
          part.disposition === "attachment") {
        result.push(part);
      }
    };
    visit(entity);
  };
  collectMessage(root, 0);
  return result.map(({contentType, disposition, contentId, transferEncoding, body}) => ({
    contentType,
    disposition,
    contentId,
    transferEncoded: transferEncoding === "base64" || transferEncoding === "quoted-printable",
    exactBytes: transferEncoding === "base64"
      ? decodeMimeBase64Bytes(body, budget)
      : transferEncoding === "quoted-printable"
        ? decodeQuotedPrintableBytes(body, budget)
        : body,
  }));
}

export function requireAttachmentMetadata(
    parsed: import("postal-mime").Email): readonly MimeAttachmentMetadata[] {
  if (parsed.attachments.length === 0) return [];
  const metadata = parsedAttachmentMetadata.get(parsed);
  if (!metadata) {
    throw new Error("Unable to preserve Gmail attachment metadata safely.");
  }
  return metadata;
}

/**
 * Build a Gmail API base64url RFC 5322 payload. The subject is replaced after MIMEText
 * serialization because its single encoded-word form can exceed the header-line limit.
 * `historical` reproduces the pre-upgrade builder, for historical verification only: its
 * placeholder filename made MIMEText treat every part as a regular attachment, and it left
 * MIMEText's extra CRLF inside each non-final unencoded nested message.
 */
export function buildEncodedEmail(options: GmailOutboundSpec, historical = false): string {
  const msg = createMimeMessage();

  // oxlint-disable-next-line no-control-regex -- intentionally rejecting control chars (header-injection guard)
  if (/[\x00-\x1f\x7f]/.test(options.subject) ||
      new TextEncoder().encode(options.subject).byteLength > MAX_SUBJECT_BYTES) {
    throw new Error(`Email subject must be at most ${MAX_SUBJECT_BYTES} UTF-8 bytes and contain no control characters.`);
  }

  const from = parseEmailRecipient(normalizeEmailRecipients([options.from])[0]);
  const to = normalizeEmailRecipients(options.to);
  const cc = normalizeEmailRecipients(options.cc);
  const bcc = normalizeEmailRecipients(options.bcc);
  const mimeAddress = (value: string) => {
    const parsed = parseEmailRecipient(value);
    return {addr: parsed.address, ...(parsed.name ? {name: parsed.name} : {})};
  };
  msg.setSender({addr: from.address, ...(from.name ? {name: from.name} : {})});
  if (to.length > 0) msg.setTo(to.map(mimeAddress));
  if (cc.length > 0) msg.setCc(cc.map(mimeAddress));
  if (bcc.length > 0) msg.setBcc(bcc.map(mimeAddress));
  msg.setSubject(options.subject);
  msg.setHeader("Message-ID", validateMessageId(options.messageId, "Message-ID"));
  if (options.date !== undefined) msg.setHeader("Date", validateDateHeader(options.date));

  if (options.inReplyTo) {
    msg.setHeader('In-Reply-To', validateMessageId(options.inReplyTo, 'In-Reply-To'));
  }
  if (options.references) {
    msg.setHeader('References', normalizeReferences(options.references));
  }
  msg.addMessage({
    contentType: 'text/plain',
    data: foldBase64(bytesToBase64(new TextEncoder().encode(normalizeTextBody(options.text)))),
    encoding: 'base64',
  });

  if (options.html !== undefined) {
    msg.addMessage({
      contentType: 'text/html',
      data: foldBase64(bytesToBase64(new TextEncoder().encode(normalizeTextBody(options.html)))),
      encoding: 'base64',
    });
  }

  const nestedMessageBytes = new Map<number, {bytes: Uint8Array; encoding: "7bit" | "8bit"}>();
  for (let index = 0; index < options.attachments.length; index++) {
    if (baseMimeType(options.attachments[index].contentType) === "message/rfc822") {
      const bytes = base64ToBytes(options.attachments[index].data);
      nestedMessageBytes.set(index, {bytes, encoding: nestedMessageEncoding(bytes)});
    }
  }
  const nestedSources = [...nestedMessageBytes.values()].map(item => item.bytes);
  const nestedNamespace = nestedSources.length > 0
    ? uniqueMimeToken("gadgets-mime", nestedSources)
    : undefined;
  const nestedReplacements: Array<{
    attachmentIndex: number;
    placeholder: string;
    bytes: Uint8Array;
  }> = [];
  const attachmentFilenames: Array<{token: string; encoded: string}> = [];
  for (let index = 0; index < options.attachments.length; index++) {
    const attachment = options.attachments[index];
    validateAttachmentHeaderValue(attachment.filename, "filename");
    const contentType = validateAttachmentContentType(attachment.contentType);
    // MIMEText classifies dispositions by substring, including the placeholder filename.
    const token = historical ? `gadgets-attachment-${index}` : `gadgets-file-${index}`;
    attachmentFilenames.push({token, encoded: encodeMimeParameter(attachment.filename)});
    const nestedMessage = nestedMessageBytes.get(index);
    const placeholder = nestedMessage
      ? `${nestedNamespace}-nested-${index}`
      : undefined;
    if (placeholder) {
      nestedReplacements.push({attachmentIndex: index, placeholder, bytes: nestedMessage!.bytes});
    }
    const part = msg.addAttachment({
      filename: token,
      contentType,
      data: placeholder ?? attachment.data,
      encoding: nestedMessage?.encoding ?? "base64",
      inline: attachment.disposition === "inline",
      headers: attachment.contentId
        ? {"Content-ID": normalizeContentId(attachment.contentId)}
        : undefined,
    });
    // MIMEText appends its own name parameter. Preserve a source name when present, otherwise keep
    // the established filename-derived parameter that the replacement pass below RFC 2231-encodes.
    const parsedContentType = parseParameterizedMimeHeader(contentType, true);
    const hasName = parsedContentType.parameters.some(parameter =>
      parameter.name === "name" || parameter.name.startsWith("name*"));
    part.setHeader("Content-Type", hasName ? contentType : `${contentType}; name="${token}"`);
  }

  if (nestedSources.length > 0) {
    msg.boundaries = {
      mixed: `${nestedNamespace}-mixed`,
      alt: `${nestedNamespace}-alternative`,
      related: `${nestedNamespace}-related`,
    };
  }

  let raw = msg.asRaw();
  raw = replaceMailboxHeader(raw, "From", [formatEmailAddress(from)]);
  if (to.length > 0) raw = replaceMailboxHeader(raw, "To", to);
  if (cc.length > 0) raw = replaceMailboxHeader(raw, "Cc", cc);
  if (bcc.length > 0) raw = replaceMailboxHeader(raw, "Bcc", bcc);
  if (options.replyTo?.length) {
    const fromHeader = /^From:[^\r\n]*(?:\r\n[ \t][^\r\n]*)*/mi;
    if (!fromHeader.test(raw)) throw new Error("Unable to insert the Reply-To header safely.");
    raw = raw.replace(
      fromHeader, value => `${value}\r\nReply-To: ${encodeMailboxHeader(options.replyTo!)}`);
  }
  raw = raw.replace(
    /^Subject:[^\r\n]*(?:\r\n[ \t][^\r\n]*)*/m, encodeSubjectHeader(options.subject));
  for (const {token, encoded} of attachmentFilenames) {
    raw = raw.replaceAll(`name="${token}"`, `name*=UTF-8''${encoded}`)
      .replaceAll(`filename="${token}"`, `filename*=UTF-8''${encoded}`);
  }
  if (raw.split("\r\n").some(line =>
    /(?:^|;)\s*(?:name|filename)\*=UTF-8''/i.test(line) &&
    new TextEncoder().encode(line).byteLength > 998)) {
    throw new Error("Attachment filename is too long to encode safely in a MIME header.");
  }
  if (nestedReplacements.length > 0) {
    const encoder = new TextEncoder();
    const rawBytes = encoder.encode(raw);
    const prefix = encoder.encode(`${nestedNamespace}-nested-`);
    const byAttachmentIndex = new Map(
      nestedReplacements.map(replacement => [replacement.attachmentIndex, replacement]));
    const replacements: Array<{index: number; length: number; replacement: Uint8Array}> = [];
    let searchFrom = 0;
    for (;;) {
      const index = byteSequenceIndex(rawBytes, prefix, searchFrom);
      if (index < 0) break;
      let end = index + prefix.length;
      let attachmentIndex = 0;
      let hasDigit = false;
      while (rawBytes[end] >= 48 && rawBytes[end] <= 57) {
        hasDigit = true;
        attachmentIndex = attachmentIndex * 10 + rawBytes[end] - 48;
        end++;
      }
      const replacement = hasDigit ? byAttachmentIndex.get(attachmentIndex) : undefined;
      if (replacement) {
        if (replacements.some(item => item.replacement === replacement.bytes) ||
            end - index !== encoder.encode(replacement.placeholder).length) {
          throw new Error("Unable to assemble nested message attachment.");
        }
        // MIMEText adds an extra CRLF after non-final parts. Base64 ignores it, but it
        // would become part of an unencoded nested message; consume it with the placeholder.
        const extraLineBreak = !historical &&
          rawBytes[end] === 13 && rawBytes[end + 1] === 10 &&
          rawBytes[end + 2] === 13 && rawBytes[end + 3] === 10 ? 2 : 0;
        replacements.push({index, length: end - index + extraLineBreak, replacement: replacement.bytes});
      }
      searchFrom = Math.max(end, index + prefix.length);
    }
    if (replacements.length !== nestedReplacements.length) {
      throw new Error("Unable to assemble nested message attachments.");
    }
    const bytes = replaceByteSequences(rawBytes, replacements);
    return base64UrlEncodeBytes(bytes);
  }
  return base64UrlEncodeUtf8(raw);
}

/** Stable RFC message identity persisted with an approval action. */
export function newGmailMessageId(): string {
  return `<${crypto.randomUUID()}@gadgets.invalid>`;
}

export function headerValue(
    headers: Array<{name: string; value: string}> | undefined, name: string): string | undefined {
  return headers?.find(header => header.name.toLowerCase() === name.toLowerCase())?.value;
}

export function parseAddressHeader(value: string | undefined): EmailAddress[] {
  return value ? postalAddressListToEmailAddresses(parseAddressList(value)) : [];
}

/**
 * The entries of a users.settings.sendAs.list answer that Gmail's compose menu offers: the primary,
 * and aliases whose verification Gmail accepted. An entry Gmail returns malformed is left out, and
 * the primary is always present.
 */
export function usableGmailSendAs(value: unknown, primary: string): GmailSendAs[] {
  const list = value && typeof value === "object" ? (value as {sendAs?: unknown}).sendAs : undefined;
  if (list !== undefined && !Array.isArray(list)) {
    throw new Error("Gmail users.settings.sendAs.list returned an invalid response.");
  }
  const entries: GmailSendAs[] = [];
  const seen = new Set<string>();
  for (const item of (list ?? []) as unknown[]) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const isPrimary = entry.isPrimary === true;
    if (!isPrimary && entry.verificationStatus !== "accepted") continue;
    let address: string;
    try {
      if (typeof entry.sendAsEmail !== "string") continue;
      address = parseEmailRecipient(entry.sendAsEmail).address;
    } catch {
      continue;
    }
    if (seen.has(address.toLowerCase())) continue;
    seen.add(address.toLowerCase());
    const displayName = typeof entry.displayName === "string" && entry.displayName.trim() &&
      validSender(formatEmailAddress({address, name: entry.displayName.trim()}))
      ? entry.displayName.trim() : undefined;
    const replyToAddress = typeof entry.replyToAddress === "string" &&
      validSender(entry.replyToAddress) ? entry.replyToAddress : undefined;
    entries.push({
      address,
      ...(displayName ? {displayName} : {}),
      ...(replyToAddress ? {replyToAddress} : {}),
      isPrimary,
      isDefault: entry.isDefault === true,
      treatAsAlias: isPrimary || entry.treatAsAlias !== false,
    });
  }
  if (!entries.some(entry => entry.isPrimary)) {
    const index = entries.findIndex(entry => entry.address.toLowerCase() === primary.toLowerCase());
    if (index >= 0) entries[index] = {...entries[index], isPrimary: true, treatAsAlias: true};
    else entries.unshift({address: primary, isPrimary: true, isDefault: false, treatAsAlias: true});
  }
  // Gmail sends an alias with no name of its own under the primary address's name.
  const primaryName = entries.find(entry => entry.isPrimary)?.displayName;
  return primaryName === undefined ? entries : entries.map(entry =>
    entry.displayName === undefined ? {...entry, displayName: primaryName} : entry);
}

function validSender(value: string): boolean {
  try {
    parseEmailRecipient(value);
    return true;
  } catch {
    return false;
  }
}

/** Convert Gmail metadata headers to the public message metadata shape without reading a body. */
export function parseGmailMessageMetadata(message: GmailMessageFull): GmailMessageInfoRaw {
  const headers = message.payload?.headers;
  const from = parseAddressHeader(headerValue(headers, "From"))[0] ?? {address: ""};
  const timestampNumber = Number(message.internalDate);
  return {
    id: message.id,
    threadId: message.threadId,
    from,
    to: parseAddressHeader(headerValue(headers, "To")),
    cc: parseAddressHeader(headerValue(headers, "Cc")),
    bcc: parseAddressHeader(headerValue(headers, "Bcc")),
    subject: headerValue(headers, "Subject") ?? "",
    timestamp: new Date(Number.isFinite(timestampNumber) ? timestampNumber : 0),
    labelIds: message.labelIds ?? [],
  };
}

/** Aggregate message metadata into a thread summary without reading message bodies. */
export function summarizeGmailThread(
    id: string, snippet: string | undefined,
    messages: readonly GmailMessageInfoRaw[]): GmailThreadInfoRaw {
  const participants: EmailAddress[] = [];
  const participantAddresses = new Set<string>();
  const labelIds: string[] = [];
  const seenLabels = new Set<string>();
  let timestamp = 0;
  let latestMessageId = "";
  let unread = false;
  for (const message of messages) {
    // Callers may pass messages in search order, so pick the newest by date; ties keep the later.
    if (!latestMessageId || message.timestamp.getTime() >= timestamp) {
      latestMessageId = message.id;
      timestamp = message.timestamp.getTime();
    }
    unread ||= message.labelIds.includes("UNREAD");
    for (const labelId of message.labelIds) {
      if (!seenLabels.has(labelId)) {
        seenLabels.add(labelId);
        labelIds.push(labelId);
      }
    }
    for (const participant of [message.from, ...message.to, ...message.cc, ...message.bcc]) {
      const key = participant.address.toLowerCase();
      if (key && !participantAddresses.has(key)) {
        participantAddresses.add(key);
        participants.push(participant);
      }
    }
  }
  return {
    id,
    ...(snippet !== undefined ? {snippet} : {}),
    subject: messages[0]?.subject ?? "",
    messageCount: messages.length,
    latestMessageId,
    timestamp: new Date(timestamp),
    participants,
    unread,
    labelIds,
  };
}

function cleanContentId(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.startsWith("<") && trimmed.endsWith(">")
    ? trimmed.slice(1, -1)
    : trimmed;
}

function assertGmailPayloadTreeIsBounded(payload: GmailPayloadPart | undefined): void {
  if (!payload) return;
  const pending = [{part: payload, depth: 0}];
  let entities = 0;
  while (pending.length > 0) {
    const {part, depth} = pending.pop()!;
    if (depth > MAX_MIME_METADATA_DEPTH || ++entities > MAX_MIME_METADATA_ENTITIES) {
      throw new Error("Gmail payload exceeds safe parsing limits.");
    }
    const children = part.parts ?? [];
    if (children.length > MAX_MIME_METADATA_ENTITIES - entities - pending.length) {
      throw new Error("Gmail payload exceeds safe parsing limits.");
    }
    for (const child of children) pending.push({part: child, depth: depth + 1});
  }
}

export function classifyGmailPart(part: GmailPayloadPart, isRelatedRepresentation = false): {
  disposition: "attachment" | "inline" | null;
  contentId?: string;
  filename: string | null;
  isBody: boolean;
  isAttachmentBoundary: boolean;
} {
  const dispositionHeader = headerValue(part.headers, "Content-Disposition")?.toLowerCase();
  const disposition = dispositionHeader?.startsWith("attachment")
    ? "attachment" as const
    : dispositionHeader?.startsWith("inline")
      ? "inline" as const
      : null;
  const contentId = cleanContentId(headerValue(part.headers, "Content-ID"));
  // A blank filename is none, but a named part keeps its exact name, as the raw MIME parser does.
  const filename = part.filename?.trim() ? part.filename : null;
  const mimeType = part.mimeType?.toLowerCase();
  const isText = mimeType === "text/plain" || mimeType === "text/html";
  const isBody = isText && !filename && disposition !== "attachment" &&
    (!contentId || isRelatedRepresentation);
  const isRelatedRootContainer = isRelatedRepresentation && mimeType?.startsWith("multipart/") &&
    !filename && disposition !== "attachment";
  return {
    disposition,
    ...(contentId ? {contentId} : {}),
    filename,
    isBody,
    isAttachmentBoundary: !isBody && !isRelatedRootContainer &&
      (!!filename || dispositionHeader !== undefined || contentId !== undefined),
  };
}

export function relatedRootPart(part: GmailPayloadPart): GmailPayloadPart | undefined {
  if (part.mimeType?.toLowerCase() !== "multipart/related" || !part.parts?.length) {
    return undefined;
  }
  const contentType = headerValue(part.headers, "Content-Type");
  if (!contentType) return part.parts[0];
  try {
    const start = cleanContentId(mimeParameter(contentType, "start", "content-type"));
    return start
      ? part.parts.find(child =>
          cleanContentId(headerValue(child.headers, "Content-ID")) === start)
      : part.parts[0];
  } catch {
    // An invalid related root must not turn a CID resource into body content.
    return undefined;
  }
}

export function isRelatedChildRepresentation(
    parent: GmailPayloadPart, child: GmailPayloadPart,
    inherited: boolean, selectedRoot: GmailPayloadPart | undefined): boolean {
  return parent.mimeType?.toLowerCase() === "multipart/related"
    ? child === selectedRoot
    : inherited;
}

/** Enumerate attachment and inline leaves without downloading attachment bodies. */
export function enumerateGmailAttachments(
    messageId: string, payload: GmailPayloadPart | undefined): GmailAttachmentSnapshot[] {
  assertGmailPayloadTreeIsBounded(payload);
  const result: GmailAttachmentSnapshot[] = [];
  const visit = (part: GmailPayloadPart, path: string, isRelatedRepresentation = false) => {
    const {contentId, disposition, filename, isBody, isAttachmentBoundary} =
      classifyGmailPart(part, isRelatedRepresentation);
    const size = Number.isSafeInteger(part.body?.size) && (part.body?.size ?? -1) >= 0
      ? part.body!.size!
      : part.body?.data !== undefined
        ? base64UrlDecodedByteLength(part.body.data)
        : 0;
    const hasContent = part.body?.attachmentId !== undefined || part.body?.data !== undefined;
    if (!isBody && hasContent) {
      const readable = hasContent && size <= MAX_GMAIL_ATTACHMENT_BYTES;
      result.push({
        key: part.partId ?? path,
        messageId,
        ...(part.body?.attachmentId ? {attachmentId: part.body.attachmentId} : {}),
        ...(part.body?.data !== undefined ? {inlineData: part.body.data} : {}),
        info: {
          filename,
          mimeType: part.mimeType || "application/octet-stream",
          size,
          disposition,
          ...(contentId ? {contentId} : {}),
          readable,
        },
      });
    }
    if (isAttachmentBoundary) return;
    const relatedRoot = relatedRootPart(part);
    for (let i = 0; i < (part.parts?.length ?? 0); i++) {
      const child = part.parts![i];
      visit(child, `${path}.${i}`, isRelatedChildRepresentation(
        part, child, isRelatedRepresentation, relatedRoot));
    }
  };
  if (payload) visit(payload, "0");
  return result;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

export function htmlEscape(value: string): string {
  return value.replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[char]!));
}

function forwardedAddress(value: import("postal-mime").Address | undefined): string {
  if (!value) return "(unknown sender)";
  const address = postalAddressToEmailAddress(value);
  return address.address ? formatEmailAddress(address) : address.name || "(unknown sender)";
}

function forwardedAddresses(values: import("postal-mime").Address[] | undefined): string {
  const addresses = postalAddressListToEmailAddresses(values).map(formatEmailAddress);
  return addresses.join(", ") || "(none)";
}

export function forwardedHeaderBlock(original: import("postal-mime").Email): string {
  const lines = [
    "---------- Forwarded message ---------",
    `From: ${forwardedAddress(original.from)}`,
    `Date: ${String(original.date ?? "(unknown date)")}`,
    `Subject: ${original.subject ?? ""}`,
    `To: ${forwardedAddresses(original.to)}`,
  ];
  const cc = forwardedAddresses(original.cc);
  if (cc !== "(none)") lines.push(`Cc: ${cc}`);
  return lines.join("\r\n");
}

export function htmlForwardedHeaderBlock(original: import("postal-mime").Email): string {
  const lines = [
    `From: ${htmlEscape(forwardedAddress(original.from))}`,
    `Date: ${htmlEscape(String(original.date ?? "(unknown date)"))}`,
    `Subject: ${htmlEscape(original.subject ?? "")}`,
    `To: ${htmlEscape(forwardedAddresses(original.to))}`,
  ];
  const cc = forwardedAddresses(original.cc);
  if (cc !== "(none)") lines.push(`Cc: ${htmlEscape(cc)}`);
  return lines.join("<br>");
}

function normalizeLegacyCalendarLineEndings(bytes: Uint8Array): Uint8Array {
  let size = bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10) i++;
    else if (bytes[i] === 13 || bytes[i] === 10) size++;
  }
  if (size === bytes.length) return bytes;
  const result = new Uint8Array(size);
  let offset = 0;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 13 && bytes[i] !== 10) {
      result[offset++] = bytes[i];
      continue;
    }
    result[offset++] = 13;
    result[offset++] = 10;
    if (bytes[i] === 13 && bytes[i + 1] === 10) i++;
  }
  return result;
}

// The pre-byte-exact parser's view of a part, used only to verify unprefixed fingerprints.
function legacyPostalAttachment(
    attachment: PostalAttachment, metadata: MimeAttachmentMetadata,
    contentType: string): {contentType: string; bytes: Uint8Array} {
  const content = attachment.content;
  // Before byte-exact attachments, only unencoded parts used the raw MIME body.
  const bytes = !metadata.transferEncoded ? metadata.exactBytes
    : typeof content === "string" ? new TextEncoder().encode(content)
    : content instanceof Uint8Array ? content : new Uint8Array(content);
  const mediaType = baseMimeType(contentType);
  if (mediaType !== "text/calendar" && mediaType !== "application/ics") return {contentType, bytes};
  return {
    contentType: legacyCalendarContentType(attachment, contentType, metadata.transferEncoded),
    bytes: metadata.transferEncoded
      // PostalMime already decodes calendar charsets and normalizes their final newline.
      ? new TextEncoder().encode(new TextDecoder().decode(bytes).replace(/\r\n|\r|\n/g, "\r\n"))
      : normalizeLegacyCalendarLineEndings(bytes),
  };
}

// The legacy parser kept unencoded calendars' charset but modeled encoded ones as UTF-8.
function legacyCalendarContentType(
    attachment: PostalAttachment, contentType: string, transferEncoded: boolean): string {
  const parsedContentType = parseParameterizedMimeHeader(contentType, true);
  if (transferEncoded) {
    parsedContentType.parameters = parsedContentType.parameters.filter(parameter =>
      parameter.name !== "charset" && !parameter.name.startsWith("charset*"));
    parsedContentType.parameters.push({name: "charset", value: "utf-8"});
  }
  if (attachment.method !== undefined &&
      !parsedContentType.parameters.some(parameter => parameter.name === "method")) {
    parsedContentType.parameters.push({name: "method", value: attachment.method});
  }
  return validateAttachmentContentType(serializeParameterizedMimeHeader(parsedContentType));
}

export function attachmentFromPostal(
    attachment: PostalAttachment,
    metadata: MimeAttachmentMetadata, legacy = false): GmailOutboundAttachment {
  let contentType = postalAttachmentContentType(attachment, metadata.contentType);
  let bytes = metadata.exactBytes;
  if (legacy) ({contentType, bytes} = legacyPostalAttachment(attachment, metadata, contentType));
  // MIMEText requires a string; an empty filename round-trips as unnamed.
  const filename = attachment.filename ?? "";
  const disposition = postalAttachmentDisposition(attachment);
  return {
    filename,
    contentType,
    data: foldBase64(bytesToBase64(bytes)),
    ...(disposition ? {disposition} : {}),
    ...(attachment.contentId ? {contentId: attachment.contentId} : {}),
    description: `${filename || "(unnamed)"} (${contentType}, ${bytes.byteLength} bytes)`,
  };
}

function postalAttachmentDisposition(
    attachment: PostalAttachment): "inline" | "attachment" | undefined {
  if (attachment.related === true || attachment.disposition === "inline") return "inline";
  return attachment.disposition ? "attachment" : undefined;
}

function postalAttachmentContentType(attachment: PostalAttachment, original: string): string {
  const contentType = normalizeAttachmentContentType(original);
  if (baseMimeType(contentType) !== baseMimeType(attachment.mimeType || "application/octet-stream")) {
    throw new Error("Unable to correlate Gmail attachment Content-Type metadata.");
  }
  return contentType;
}

export type GmailParsedDraft = GmailNormalizedRecipients & {
  from?: string;
  replyTo: string[];
  date?: string;
  subject: string;
  text: string;
  html?: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  attachments: GmailOutboundAttachment[];
};

export type GmailParsedDraftSnapshot = Omit<GmailParsedDraft, "attachments"> & {
  attachments: GmailAttachmentSnapshot[];
};

const MODELED_DRAFT_HEADERS = new Set([
  "from", "reply-to", "to", "cc", "bcc", "date", "subject", "message-id", "in-reply-to", "references",
]);
const SAFE_UNMODELED_DRAFT_HEADERS = new Set([
  "mime-version", "content-type", "content-transfer-encoding", "return-path", "received", "delivered-to",
  "authentication-results", "received-spf", "dkim-signature",
]);

function assertDraftHeadersAreModeled(headers: readonly string[]): void {
  const modeled = new Set<string>();
  for (const originalName of headers) {
    const name = originalName.toLowerCase();
    if (MODELED_DRAFT_HEADERS.has(name)) {
      if (modeled.has(name)) {
        throw new Error(`Cannot safely edit a draft with duplicate modeled header ${originalName}.`);
      }
      modeled.add(name);
      continue;
    }
    if (SAFE_UNMODELED_DRAFT_HEADERS.has(name) || name.startsWith("arc-") ||
        name === "x-received" || name.startsWith("x-google-") || name.startsWith("x-gm-")) {
      continue;
    }
    throw new Error(
      `Cannot safely edit a draft with unsupported top-level header ${originalName}.`);
  }
}

export function decodeGmailTextBytes(part: GmailPayloadPart, bytes: Uint8Array): string {
  const contentType = headerValue(part.headers, "Content-Type") ?? "";
  const charset = /(?:^|;)\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

export function inlineGmailBodyByteLength(payload: GmailPayloadPart | undefined): number {
  assertGmailPayloadTreeIsBounded(payload);
  let totalBytes = 0;
  const visit = (part: GmailPayloadPart, isRelatedRepresentation = false) => {
    const {isBody, isAttachmentBoundary} = classifyGmailPart(part, isRelatedRepresentation);
    if (isAttachmentBoundary) return;
    if (isBody && part.body?.data !== undefined) {
      totalBytes += base64UrlDecodedByteLength(part.body.data);
      if (totalBytes > MAX_GMAIL_ATTACHMENT_BYTES) {
        throw new Error(
          `Gmail message bodies exceed the ${MAX_GMAIL_ATTACHMENT_BYTES}-byte safe-read limit.`);
      }
    }
    const relatedRoot = relatedRootPart(part);
    for (const child of part.parts ?? []) {
      visit(child, isRelatedChildRepresentation(part, child, isRelatedRepresentation, relatedRoot));
    }
  };
  if (payload) visit(payload);
  return totalBytes;
}

/** Decode inline body alternatives without downloading detached attachment bodies. */
export function parseGmailPayloadContent(payload: GmailPayloadPart | undefined): {
  text?: string;
  html?: string;
} {
  const text: string[] = [];
  const html: string[] = [];
  inlineGmailBodyByteLength(payload);
  const visit = (part: GmailPayloadPart, isRelatedRepresentation = false) => {
    const {isBody, isAttachmentBoundary} = classifyGmailPart(part, isRelatedRepresentation);
    if (isAttachmentBoundary) return;
    if (isBody) {
      let value: string | undefined;
      if (part.body?.data !== undefined) {
        value = decodeGmailTextBytes(part, decodeBase64UrlToBytes(part.body.data));
      }
      if (value !== undefined) {
        (part.mimeType?.toLowerCase() === "text/plain" ? text : html).push(value);
      }
    }
    const relatedRoot = relatedRootPart(part);
    for (const child of part.parts ?? []) {
      visit(child, isRelatedChildRepresentation(part, child, isRelatedRepresentation, relatedRoot));
    }
  };
  if (payload) visit(payload);
  return {
    ...(text.length ? {text: text.join("\n")} : {}),
    ...(html.length ? {html: html.join("\n")} : {}),
  };
}

/** Parse headers and inline body alternatives without downloading detached attachment bodies. */
export function parseGmailDraftSnapshot(message: GmailMessageFull): GmailParsedDraftSnapshot {
  const headers = message.payload?.headers;
  const content = parseGmailPayloadContent(message.payload);
  return {
    ...(parseAddressHeader(headerValue(headers, "From"))[0]
      ? {from: formatEmailAddress(parseAddressHeader(headerValue(headers, "From"))[0])}
      : {}),
    replyTo: parseAddressHeader(headerValue(headers, "Reply-To")).map(formatEmailAddress),
    to: parseAddressHeader(headerValue(headers, "To")).map(formatEmailAddress),
    cc: parseAddressHeader(headerValue(headers, "Cc")).map(formatEmailAddress),
    bcc: parseAddressHeader(headerValue(headers, "Bcc")).map(formatEmailAddress),
    subject: headerValue(headers, "Subject") ?? "",
    text: content.text ?? "",
    ...(content.html !== undefined ? {html: content.html} : {}),
    ...(headerValue(headers, "Message-ID") ? {messageId: headerValue(headers, "Message-ID")} : {}),
    ...(headerValue(headers, "In-Reply-To") ? {inReplyTo: headerValue(headers, "In-Reply-To")} : {}),
    ...(headerValue(headers, "References") ? {references: headerValue(headers, "References")} : {}),
    attachments: enumerateGmailAttachments(message.id, message.payload),
  };
}

/** Parse a draft's editable content and attachment bytes for drift checks and lossless updates. */
export function parseGmailDraft(message: GmailMessageRaw): Promise<GmailParsedDraft> {
  return parseGmailDraftContent(message, false);
}

/**
 * Parse a draft using pre-attachment-upgrade canonicalization for historical fingerprint checks.
 * Calendar and encoded attachment bytes may be normalized; never use this representation to write.
 */
export function parseLegacyGmailDraft(message: GmailMessageRaw): Promise<GmailParsedDraft> {
  return parseGmailDraftContent(message, true);
}

/**
 * A draft's attachment parts with their exact bytes, for reading them alone. Unlike
 * `parseGmailDraft()` it takes a draft whose headers a rewrite could not preserve.
 */
export async function parseGmailDraftAttachments(message: GmailMessageRaw): Promise<GmailOutboundAttachment[]> {
  return exactDraftAttachments(await parseMimeMessage(message.raw), false);
}

function exactDraftAttachments(
    parsed: import("postal-mime").Email, legacyAttachments: boolean): GmailOutboundAttachment[] {
  const reconstructionError = parsedMimeReconstructionErrors.get(parsed);
  if (reconstructionError) throw new Error(reconstructionError);
  const metadata = requireAttachmentMetadata(parsed);
  return parsed.attachments.map((attachment, index) =>
    attachmentFromPostal(attachment, metadata[index], legacyAttachments));
}

async function parseGmailDraftContent(
    message: GmailMessageRaw, legacyAttachments: boolean): Promise<GmailParsedDraft> {
  const parsed = await parseMimeMessage(message.raw);
  assertDraftHeadersAreModeled(parsed.headers.map(header => header.originalKey));
  const attachments = exactDraftAttachments(parsed, legacyAttachments);
  const date = parsed.headers.find(header => header.key === "date")?.value;
  return {
    ...(parsed.from ? {from: formatEmailAddress(postalAddressToEmailAddress(parsed.from))} : {}),
    replyTo: postalAddressListToEmailAddresses(parsed.replyTo).map(formatEmailAddress),
    to: postalAddressListToEmailAddresses(parsed.to).map(formatEmailAddress),
    cc: postalAddressListToEmailAddresses(parsed.cc).map(formatEmailAddress),
    bcc: postalAddressListToEmailAddresses(parsed.bcc).map(formatEmailAddress),
    ...(date !== undefined ? {date: validateDateHeader(date)} : {}),
    subject: parsed.subject ?? "",
    text: parsed.text ?? "",
    ...(parsed.html !== undefined ? {html: parsed.html} : {}),
    ...(parsed.messageId ? {messageId: parsed.messageId} : {}),
    ...(parsed.inReplyTo ? {inReplyTo: parsed.inReplyTo} : {}),
    ...(parsed.references ? {references: parsed.references} : {}),
    attachments,
  };
}

export function messageInfoFromParsed(
    message: GmailMessageRaw, parsed: import("postal-mime").Email): GmailMessageInfoRaw {
  const from = parsed.from
    ? postalAddressToEmailAddress(parsed.from)
    : {address: ""};
  return {
    id: message.id,
    threadId: message.threadId,
    from,
    to: postalAddressListToEmailAddresses(parsed.to),
    cc: postalAddressListToEmailAddresses(parsed.cc),
    bcc: postalAddressListToEmailAddresses(parsed.bcc),
    subject: parsed.subject ?? "",
    timestamp: new Date(parseInt(message.internalDate)),
    labelIds: message.labelIds || [],
  };
}
