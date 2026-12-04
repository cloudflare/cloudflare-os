// Basic helpers talking to Google API
//
// This file was largely vibe-coded based on an interface spec.

import { AccountDescription } from "@gadgets/workshop-shared/gatekeeper";
import {
  EmailAddress, GmailAttachmentInfo, GmailAttachmentInput, GmailComposeOptions, GmailHeader, GmailReplyOptions,
} from "./types";
import { createMimeMessage } from "mimetext/browser";
import PostalMime, { addressParser } from "postal-mime";
import type {Attachment as PostalAttachment} from "postal-mime";
import { AccessTokenProvider, fetchWithAuthRetry } from "./auth-retry";
import type { GmailSendAs, GmailSender } from "./gmail-send-as";
import { reportGoogleRequestFailure, safeProviderCode } from "./google-response";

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

export type GoogleAccessToken = {
  token: string;
  expires: Date;
};

export type GoogleOAuthGrant = {
  refreshToken: string;
  accessToken: GoogleAccessToken;
  grantedScopes: string[];
};

/** `signal` lets the caller bound the round trip; UserAccount holds the credential mutex across this. */
export async function exchangeAuthCode(
    code: string, clientId: string, clientSecret: string, redirectUri: string,
    signal?: AbortSignal)
    : Promise<GoogleOAuthGrant> {
  let params = new URLSearchParams();
  params.set("code", code);
  params.set("client_id", clientId);
  params.set("client_secret", clientSecret);
  params.set("redirect_uri", redirectUri);
  params.set("grant_type", "authorization_code");

  let response = await fetch(
      "https://oauth2.googleapis.com/token",
      {method: "POST", body: params, ...(signal ? { signal } : {})});

  let contentType = response.headers.get("Content-Type");
  let isJson = contentType && contentType.startsWith("application/json");

  if (!response.ok) {
    if (isJson) {
      let body = await response.json<any>();
      throw new Error(`Failed to obtain refresh token: ${body.error} ${body.error_description}`);
    } else {
      throw new Error(
          `Failed to obtain refresh token: ${response.status} ${response.statusText}`);
    }
  }

  if (!isJson) {
    throw new Error("Token endpoint didn't return JSON?");
  }

  let body = await response.json<any>();

  return {
    accessToken: {
      token: body.access_token,
      expires: new Date(Date.now() + body.expires_in * 1000),
    },
    refreshToken: body.refresh_token,
    grantedScopes: typeof body.scope === "string"
        ? body.scope.split(" ").filter(Boolean)
        : [],
  };
}

export type RefreshFailure =
  /** Google's `invalid_grant`. `subtype` is its `error_subtype`, such as `invalid_rapt`, when it sends one. */
  | { ok: false; reason: "revoked"; subtype?: string }
  | { ok: false; reason: "policyBlocked"; detail: string };

export type AccessTokenResult = { ok: true; token: GoogleAccessToken } | RefreshFailure;

/** Exchange a refresh token for an access token. `signal` lets the caller bound the round trip */
export async function getAccessToken(
    refreshToken: string, clientId: string, clientSecret: string, signal?: AbortSignal)
    : Promise<AccessTokenResult> {
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
    ...(signal ? { signal } : {}),
  });

  if (!response.ok) {
    let contentType = response.headers.get("Content-Type");
    let isJson = contentType && contentType.startsWith("application/json");

    if (isJson) {
      let body = await response.json<{
        error?: string, error_description?: string, error_subtype?: unknown,
      }>();
      if (body.error === "invalid_grant") {
        let subtype = safeProviderCode(body.error_subtype);
        return { ok: false, reason: "revoked", ...(subtype !== undefined ? { subtype } : {}) };
      }
      if (body.error === "admin_policy_enforced") {
        return { ok: false, reason: "policyBlocked",
                 detail: body.error_description ?? "admin_policy_enforced" };
      }
      throw new Error(
          `Failed to refresh access token: ${body.error} ${body.error_description}`);
    }

    let errorText = await readErrorText(response);
    throw new Error(`Failed to refresh access token: ${response.status} ${errorText}`);
  }

  const data = await response.json() as {
    access_token: string;
    expires_in: number;
  };

  return {
    ok: true,
    token: {
      token: data.access_token,
      expires: new Date(Date.now() + data.expires_in * 1000),
    },
  };
}

export type GoogleAccountProfile = {
  /** The stable Google account ID; also the `{user}` in Chat's `users/{user}` names. */
  sub: string;
  email?: string;
  name?: string;
  picture?: string;
};

export async function getGoogleAccountProfile(accessToken: string | AccessTokenProvider): Promise<GoogleAccountProfile> {
  const response = await fetchWithAuthRetry('https://www.googleapis.com/oauth2/v3/userinfo', {
    method: 'GET',
    headers: { 'Accept': 'application/json' },
  }, typeof accessToken === "string" ? async () => accessToken : accessToken);

  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Failed to fetch user info: ${response.status} ${response.statusText}`);
  }

  const data = await response.json() as Partial<GoogleAccountProfile>;
  if (!data.sub) throw new Error("Google user info did not include a stable account ID.");
  return data as GoogleAccountProfile;
}

/** Return the stable Google subject used to pin long-lived Gmail capabilities to one account. */
export async function getGoogleAccountSubject(accessToken: string): Promise<string> {
  return (await getGoogleAccountProfile(accessToken)).sub;
}

export async function getGoogleAccountDescription(accessToken: string)
    : Promise<AccountDescription> {
  const data = await getGoogleAccountProfile(accessToken);

  // Mapping the response to our specific interface
  return {
    displayName: data.name,
    uniqueName: data.email,
    avatar: {url: data.picture ?? ""},
  };
}

/**
 * Fetch the account's email for use as a sign-in identity, but only if Google reports it as
 * verified (`email_verified`). Returns null otherwise, so the Workshop never keys an account by an
 * unverified address.
 */
/** Google's userinfo endpoint refused the token. */
export class GoogleUserInfoError extends Error {
  constructor(readonly status: number, statusText: string) {
    super(`Failed to fetch user info: ${status} ${statusText}`);
  }
}

export async function getGoogleVerifiedEmail(accessToken: string): Promise<string | null> {
  const response = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
    method: 'GET',
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'Accept': 'application/json',
    },
  });

  if (!response.ok) {
    response.body?.cancel();
    throw new GoogleUserInfoError(response.status, response.statusText);
  }

  let data: any = await response.json();
  if (!data.email || data.email_verified !== true) return null;
  return data.email;
}

/** `signal` lets the caller bound the round trip; UserAccount holds the credential mutex across this. */
export async function revokeGoogleToken(
    refreshToken: string, signal?: AbortSignal): Promise<void> {
  // Although we are revoking the token anyway, it's nice to avoid ever putting tokens in the
  // URL, so we instead use the format where the URL is in the POST body.
  const body = new URLSearchParams();
  body.append('token', refreshToken);

  const response = await fetch('https://oauth2.googleapis.com/revoke', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
    ...(signal ? { signal } : {}),
  });

  let contentType = response.headers.get("Content-Type");
  let isJson = contentType && contentType.startsWith("application/json");

  if (response.ok) {
    // Read response body to be polite, but we don't really need it.
    await response.text();
  } else if (isJson) {
    let body = await response.json<{error: string}>();
    if (response.status === 400 && body.error === "invalid_token") {
      // Token may have been revoked previously, or may have never been valid. We don't really
      // know. But for the sake of idempotency, treat this as success.
    } else {
      throw new Error(`Failed to revoke token: ${body.error}`);
    }
  } else {
    throw new Error(`Failed to revoke token: ${response.status} ${response.statusText}`);
  }
}

// =======================================================================================
// Gmail API
// =======================================================================================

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

// Metadata-only thread response (format=metadata). Used by getThreadMetadata()
// to avoid downloading full message payloads.
type GmailThreadMetadata = {
  id: string;
  snippet?: string;
  historyId?: string;
  messages?: GmailMessageFull[];
};

// Decode a base64url-encoded string to raw bytes.
/** Maximum attachment content exposed through Gmail capabilities. */
export const MAX_GMAIL_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Conservative raw-message ceiling aligned with Gmail's documented 25 MB personal limit. */
export const MAX_GMAIL_FORWARD_SOURCE_BYTES = 25 * 1024 * 1024;
/** Gmail's per-call limit on message IDs for `users.messages.batchModify`. */
export const GMAIL_BATCH_MODIFY_MAX_IDS = 1000;
// How long Gmail is given to begin its answer to a streamed attachment read.
const GMAIL_ATTACHMENT_OPEN_TIMEOUT_MS = 60_000;
// The base64 characters of 64 KiB of an inline attachment, less a byte so that they are whole quartets.
const GMAIL_INLINE_ATTACHMENT_STEP_CHARS = Math.floor(64 * 1024 / 3) * 4;
const MAX_GMAIL_MESSAGE_HEADERS = 256;
const MAX_GMAIL_MESSAGE_HEADER_BYTES = 128 * 1024;

function boundedGmailHeaders<T>(headers: Iterable<T>, convert: (header: T) => GmailHeader): GmailHeader[] {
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

function parseAddressList(
    value: string, options?: import("postal-mime").AddressParserOptions): import("postal-mime").Address[] {
  try {
    return addressParser(value, options);
  } catch {
    throw new Error("Unable to parse an email address list.");
  }
}

// Convert a postal-mime Address to our EmailAddress type.
function postalAddressToEmailAddress(addr: import("postal-mime").Address): EmailAddress {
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

function postalAddressListToEmailAddresses(addrs: import("postal-mime").Address[] | undefined): EmailAddress[] {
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

function parseEmailRecipient(input: string): EmailAddress {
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
const MAX_GMAIL_DRAFT_LOOKUP_PAGES = 20;

function validateMessageId(value: string, label: string): string {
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

function foldReferences(references: string | undefined, parentId: string): string {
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

function foldBase64(value: string): string {
  return value.match(/.{1,76}/g)?.join('\r\n') ?? '';
}

function utf8ToBase64(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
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
  return chunks.map(chunkValue => `=?utf-8?B?${utf8ToBase64(chunkValue)}?=`);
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

function base64UrlEncodeUtf8(value: string): string {
  return utf8ToBase64(value).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64ToBytes(value: string): Uint8Array {
  try {
    return Uint8Array.from(atob(value.replace(/\s/g, "")), char => char.charCodeAt(0));
  } catch {
    throw new Error("Invalid attachment base64 data.");
  }
}

function base64UrlEncodeBytes(value: Uint8Array): string {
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

function requireAttachmentMetadata(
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
    data: foldBase64(utf8ToBase64(normalizeTextBody(options.text))),
    encoding: 'base64',
  });

  if (options.html !== undefined) {
    msg.addMessage({
      contentType: 'text/html',
      data: foldBase64(utf8ToBase64(normalizeTextBody(options.html))),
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

// Gmail IDs are hex strings. Validate before interpolating into API URLs.
const GMAIL_ID_RE = /^[a-zA-Z0-9_-]+$/;
function validateGmailId(id: string, label: string): void {
  if (!GMAIL_ID_RE.test(id)) {
    throw new Error(`Invalid ${label}.`);
  }
}

function parseGmailLabelResponse(
    value: unknown, operation: "create" | "get" | "update"): GmailLabelRaw {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Gmail labels.${operation} returned a non-object response.`);
  }
  const label = value as Record<string, unknown>;
  if (typeof label.id !== "string" || !GMAIL_ID_RE.test(label.id)) {
    throw new Error(`Gmail labels.${operation} response is missing a valid label ID.`);
  }
  if (typeof label.name !== "string") {
    throw new Error(`Gmail labels.${operation} response is missing a valid label name.`);
  }
  if (label.type !== undefined && label.type !== "user") {
    throw new Error(`Gmail labels.${operation} returned a non-user label.`);
  }
  return {id: label.id, name: label.name, type: "user"};
}

function parseGmailDraftWriteResult(
    value: unknown, operation: "creation" | "update"):
    {id: string; message: {id: string; threadId?: string}} {
  const result = value && typeof value === "object" ? value as Record<string, unknown> : undefined;
  const message = result?.message && typeof result.message === "object"
    ? result.message as Record<string, unknown>
    : undefined;
  if (typeof result?.id !== "string" || !GMAIL_ID_RE.test(result.id) ||
      typeof message?.id !== "string" || !GMAIL_ID_RE.test(message.id) ||
      (message.threadId !== undefined &&
        (typeof message.threadId !== "string" || !GMAIL_ID_RE.test(message.threadId)))) {
    throw new Error(`Gmail accepted the draft ${operation} but returned an invalid response.`);
  }
  return {
    id: result.id,
    message: {
      id: message.id,
      ...(typeof message.threadId === "string" ? {threadId: message.threadId} : {}),
    },
  };
}

async function readGmailDraftWriteResult(
    response: Response, operation: "creation" | "update"):
    Promise<{id: string; message: {id: string; threadId?: string}}> {
  let value: unknown;
  try {
    value = await response.json();
  } catch {
    throw new Error(`Gmail accepted the draft ${operation} but returned an invalid response.`);
  }
  return parseGmailDraftWriteResult(value, operation);
}

/** Whether a list request must ask Gmail for spam and trash, which it leaves out by default. */
export function shouldIncludeSpamTrash(query?: string, labelIds?: string[]): boolean {
  if (labelIds?.some(id => id === "SPAM" || id === "TRASH")) return true;
  const operators = new Set(["in:anywhere", "in:spam", "in:trash", "label:spam", "label:trash"]);
  let token = "";
  let tokenContainsQuote = false;
  let quoted = false;
  let escaped = false;
  const disabledGroups = [false];
  const flushToken = () => {
    const matched = !disabledGroups.at(-1) && !tokenContainsQuote &&
      operators.has(token.toLowerCase());
    token = "";
    tokenContainsQuote = false;
    return matched;
  };
  for (const char of query ?? "") {
    if (char === '"' && !escaped) {
      quoted = !quoted;
      tokenContainsQuote = true;
    } else if (!quoted && /\s/.test(char)) {
      if (flushToken()) return true;
    } else if (!quoted && (char === "(" || char === "{")) {
      const prefix = token;
      token = "";
      const quotedPrefix = tokenContainsQuote;
      tokenContainsQuote = false;
      disabledGroups.push(
        disabledGroups.at(-1)! || quotedPrefix || prefix.startsWith("-") || prefix.endsWith(":"));
    } else if (!quoted && (char === ")" || char === "}")) {
      if (flushToken()) return true;
      if (disabledGroups.length > 1) disabledGroups.pop();
    } else if (!quoted) {
      token += char;
    }
    escaped = char === "\\" && !escaped;
  }
  return flushToken();
}

// Read a bounded prefix of an error response body for inclusion in thrown errors.
async function readErrorText(response: Response, maxBytes = 4096): Promise<string> {
  if (!response.body) return response.statusText;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (total < maxBytes) {
    const {done, value} = await reader.read();
    if (done) break;
    const remaining = maxBytes - total;
    const chunk = value.subarray(0, remaining);
    chunks.push(chunk);
    total += chunk.byteLength;
    if (chunk.byteLength < value.byteLength) break;
  }
  await reader.cancel();
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

// Google's reasons for a request it limited rather than refused, on a 403 or a 429. The limit is
// the user's, or for `dailyLimitExceeded` the Google Cloud project's.
const GMAIL_RATE_LIMIT_REASONS: ReadonlySet<string> = new Set([
  "rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded", "RATE_LIMIT_EXCEEDED",
]);

// Google's reasons for a token that lacks the scope a request needs.
const GMAIL_SCOPE_REASONS: ReadonlySet<string> = new Set([
  "insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
]);

/** What the caller can do about a failure Google gave one of these reasons for, if anything. */
function gmailFailureRemedy(status: number, reasons: readonly string[]): string {
  if (status === 429 || reasons.some(reason => GMAIL_RATE_LIMIT_REASONS.has(reason))) {
    // A 429 and `rateLimitExceeded` are a per-minute quota or a daily limit alike, so no wait is
    // promised, and the limit can be the project's, so it is not said to be this account's.
    return " Gmail is limiting requests. Try again later, with fewer or smaller requests: " +
      "a short-term limit lifts within a minute or so, but a daily limit, such as the one on sending mail, can take hours.";
  }
  if (reasons.some(reason => GMAIL_SCOPE_REASONS.has(reason))) {
    return " The Google connection lacks a permission this needs: reconnect the Google account and allow the access it asks for.";
  }
  return "";
}

/**
 * A provider error carrying Google's status and reason codes, never its prose, so it is safe to
 * use for retry decisions and server logs.
 */
export class GmailApiError extends Error {
  constructor(
    public readonly status: number,
    operation: string,
    /** Google's reason codes for the failure, such as `rateLimitExceeded`; empty when it gave none. */
    public readonly reasons: readonly string[] = [],
  ) {
    super(
      `Gmail API ${operation} failed [http=${status}${reasons.length > 0 ? ` reason=${reasons.join(",")}` : ""}]` +
      gmailFailureRemedy(status, reasons));
  }
}

async function gmailApiFailure(operation: string, response: Response): Promise<never> {
  // Gmail error prose can reflect query and header values, so only Google's reason codes are kept:
  // they tell a rate limit from a missing permission, which the status alone does not.
  // A 404 is an answer callers expect and handle (a message, draft or label that is gone), so it
  // is logged as information, not as a warning.
  let { providerReasons } = await reportGoogleRequestFailure(
      response, "Gmail", operation, response.status === 404 ? "info" : "warn");
  throw new GmailApiError(response.status, operation, providerReasons);
}

export function headerValue(
    headers: Array<{name: string; value: string}> | undefined, name: string): string | undefined {
  return headers?.find(header => header.name.toLowerCase() === name.toLowerCase())?.value;
}

export function parseAddressHeader(value: string | undefined): EmailAddress[] {
  return value ? postalAddressListToEmailAddresses(parseAddressList(value)) : [];
}

/**
 * Whether `address` reaches the Gmail mailbox `mailbox`: Gmail delivers user+tag@domain to
 * user@domain, and ignores the dots in a gmail.com address. Only the mailbox's own address is
 * matched so; another domain's delivery rules are its own.
 */
export function reachesMailbox(address: string, mailbox: string): boolean {
  const canonical = (value: string) => {
    const [local = "", domain = ""] = value.toLowerCase().split(/@(?=[^@]*$)/);
    const untagged = local.replace(/\+.*$/, "");
    return `${domain === "gmail.com" || domain === "googlemail.com"
      ? untagged.replaceAll(".", "") : untagged}@${domain === "googlemail.com" ? "gmail.com" : domain}`;
  };
  return canonical(address) === canonical(mailbox);
}

/**
 * Whether a message is this mailbox's own Sent copy: labelled SENT and never delivered to `mailbox`.
 * Gmail also labels SENT the mail a teammate sends from an alias the two share, and that copy names
 * this mailbox in a Delivered-To, as received mail does; a Delivered-To naming another address is
 * an earlier hop, as an imported message can carry.
 */
export function sentByMailbox(
    labelIds: readonly string[] | undefined, headers: Iterable<{name: string; value: string}>,
    mailbox: string): boolean {
  if (!labelIds?.includes("SENT")) return false;
  for (const {name, value} of headers) {
    if (name.toLowerCase() !== "delivered-to") continue;
    let addresses: EmailAddress[] = [];
    try {
      addresses = parseAddressHeader(value);
    } catch {
      continue;
    }
    if (addresses.some(address => reachesMailbox(address.address, mailbox))) return false;
  }
  return true;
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

function classifyGmailPart(part: GmailPayloadPart, isRelatedRepresentation = false): {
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

function relatedRootPart(part: GmailPayloadPart): GmailPayloadPart | undefined {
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

function isRelatedChildRepresentation(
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

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function htmlEscape(value: string): string {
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

function forwardedHeaderBlock(original: import("postal-mime").Email): string {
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

function htmlForwardedHeaderBlock(original: import("postal-mime").Email): string {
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

function attachmentFromPostal(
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

function decodeGmailTextBytes(part: GmailPayloadPart, bytes: Uint8Array): string {
  const contentType = headerValue(part.headers, "Content-Type") ?? "";
  const charset = /(?:^|;)\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}

function inlineGmailBodyByteLength(payload: GmailPayloadPart | undefined): number {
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

function messageInfoFromParsed(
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

/** A Gmail history ID, checked to be the decimal integer its readers compare as a `BigInt`. */
function gmailHistoryId(value: unknown): string {
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value)) {
    throw new Error("Gmail returned an invalid history ID.");
  }
  return value;
}

export class GmailApi {
  private selfEmail: string;

  constructor(selfEmail: string, private getAccessToken: AccessTokenProvider) {
    this.selfEmail = selfEmail;
  }

  // All Gmail API calls go through this for auth + retry: it injects the Bearer token, retries
  // once on a 401 with a force-refreshed token, and retries transient failures (429 / 5xx) with
  // backoff on GETs only. Callers must not set the Authorization header themselves.
  private authedFetch(url: string, init?: RequestInit): Promise<Response> {
    return fetchWithAuthRetry(url, init ?? {}, this.getAccessToken);
  }

  // ─────────────────────────────────────────────────────────────────
  // Thread operations
  // ─────────────────────────────────────────────────────────────────

  /**
   * List threads. Gmail returns only IDs and snippets here; getThreadMetadata()
   * fetches the metadata needed for public thread summaries.
   */
  async listThreads(count: number, query?: string, pageToken?: string, labelIds?: string[]):
      Promise<{ threads: Array<{ id: string; snippet?: string }>; nextPageToken?: string }> {
    let url = `https://gmail.googleapis.com/gmail/v1/users/me/threads?maxResults=${count}`;
    if (query) {
      url += `&q=${encodeURIComponent(query)}`;
    }
    if (pageToken) {
      url += `&pageToken=${encodeURIComponent(pageToken)}`;
    }
    for (const labelId of labelIds ?? []) {
      validateGmailId(labelId, "label ID");
      url += `&labelIds=${encodeURIComponent(labelId)}`;
    }
    if (shouldIncludeSpamTrash(query, labelIds)) url += "&includeSpamTrash=true";

    const response = await this.authedFetch(url);

    if (!response.ok) {
      await gmailApiFailure("threads.list", response);
    }

    const data = await response.json() as {
      threads?: Array<{ id: string; snippet?: string }>;
      nextPageToken?: string;
    };
    return {
      threads: data.threads || [],
      nextPageToken: data.nextPageToken,
    };
  }

  /**
   * Get thread snippet and message IDs. Raw MIME is fetched lazily by each
   * message capability when content is actually needed.
   */
  async getThread(threadId: string): Promise<GmailThreadRaw> {
    validateGmailId(threadId, "thread ID");

    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}?format=minimal`,
    );

    if (!response.ok) {
      await gmailApiFailure("threads.get", response);
    }

    const thread = await response.json() as {
      id: string;
      snippet?: string;
      messages?: Array<{ id: string }>;
    };

    const messages = (thread.messages ?? []).map(message => ({
      id: message.id,
      threadId: thread.id,
    }));

    return { id: thread.id, snippet: thread.snippet ?? '', messages };
  }

  /**
   * Get each message's metadata using a metadata-only fetch, without downloading message bodies
   * or attachments. The caller summarizes the thread, so it can adjust the messages first.
   */
  async getThreadMetadata(threadId: string): Promise<GmailThreadMetadataRaw> {
    validateGmailId(threadId, "thread ID");

    const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}`);
    url.searchParams.set("format", "metadata");
    for (const header of ["From", "To", "Cc", "Bcc", "Subject"]) {
      url.searchParams.append("metadataHeaders", header);
    }
    const response = await this.authedFetch(url.toString());

    if (!response.ok) {
      await gmailApiFailure("threads.get", response);
    }

    const thread = await response.json() as GmailThreadMetadata;
    return {
      id: threadId,
      snippet: thread.snippet,
      messages: (thread.messages ?? []).map(parseGmailMessageMetadata),
    };
  }

  /** Modify thread labels (for archive, trash, read/unread). */
  async modifyThread(
    threadId: string,
    addLabelIds?: string[],
    removeLabelIds?: string[]
  ): Promise<void> {
    validateGmailId(threadId, "thread ID");

    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}/modify`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          addLabelIds: addLabelIds || [],
          removeLabelIds: removeLabelIds || [],
        }),
      }
    );

    if (!response.ok) {
      await gmailApiFailure("threads.modify", response);
    }
    await response.body?.cancel();
  }

  /** Trash a thread. */
  async trashThread(threadId: string): Promise<void> {
    validateGmailId(threadId, "thread ID");

    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}/trash`,
      { method: 'POST' }
    );

    if (!response.ok) {
      await gmailApiFailure("threads.trash", response);
    }
    await response.body?.cancel();
  }

  /** Restore a thread from trash. */
  async untrashThread(threadId: string): Promise<void> {
    validateGmailId(threadId, "thread ID");
    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}/untrash`,
      {method: "POST"});
    if (!response.ok) await gmailApiFailure("threads.untrash", response);
    await response.body?.cancel();
  }

  // ─────────────────────────────────────────────────────────────────
  // Message operations
  // ─────────────────────────────────────────────────────────────────

  async listMessages(
      count: number, query?: string, pageToken?: string, labelIds?: string[]): Promise<{
        messages: GmailMessageRef[];
        nextPageToken?: string;
      }> {
    const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
    url.searchParams.set("maxResults", String(count));
    if (query) url.searchParams.set("q", query);
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    for (const labelId of labelIds ?? []) {
      validateGmailId(labelId, "label ID");
      url.searchParams.append("labelIds", labelId);
    }
    if (shouldIncludeSpamTrash(query, labelIds)) {
      url.searchParams.set("includeSpamTrash", "true");
    }
    const response = await this.authedFetch(url.toString());
    if (!response.ok) await gmailApiFailure("messages.list", response);
    const data = await response.json() as {
      messages?: GmailMessageRef[];
      nextPageToken?: string;
    };
    return {
      messages: data.messages ?? [],
      ...(data.nextPageToken ? {nextPageToken: data.nextPageToken} : {}),
    };
  }

  /** Find a message by the stable RFC Message-ID assigned before an approved write. */
  async findMessageByRfcMessageId(
      messageId: string, location: "any" | "drafts" | "delivered" = "any"):
      Promise<GmailMessageRef | undefined> {
    const id = gmailMessageIdQueryValue(messageId);
    const normalizedMessageId = `<${id}>`;
    const locationQuery = location === "drafts"
      ? "in:drafts"
      : location === "delivered"
        ? "in:anywhere -in:drafts"
        : undefined;
    const page = await this.listMessages(
      10, [locationQuery, `rfc822msgid:${id}`].filter(Boolean).join(" "));
    // A duplicate Message-ID is not enough to prove that an ambiguous write happened. Treat both
    // multiple results and an unexpectedly paginated result as inconclusive.
    if (page.messages.length !== 1 || page.nextPageToken !== undefined) return undefined;
    const candidate = page.messages[0];
    const metadata = await this.getMessageMetadata(candidate.id);
    if (metadata.id !== candidate.id ||
        headerValue(metadata.payload?.headers, "Message-ID")?.trim() !== normalizedMessageId ||
        (location === "delivered" && !metadata.labelIds?.includes("SENT"))) {
      return undefined;
    }
    return candidate;
  }

  /** Reconcile a draft create whose provider response may have been lost. */
  async findDraftByRfcMessageId(messageId: string): Promise<GmailDraftRef | undefined> {
    const message = await this.findMessageByRfcMessageId(messageId, "drafts");
    if (!message) return undefined;
    let pageToken: string | undefined;
    const seenTokens = new Set<string>();
    let pages = 0;
    do {
      if (++pages > MAX_GMAIL_DRAFT_LOOKUP_PAGES) {
        throw new Error("Gmail returned too many pages while finding a pending draft.");
      }
      const page = await this.listDrafts(100, pageToken);
      for (const draft of page.drafts) {
        if (draft.message?.id === message.id) return draft;
        if (!draft.message) {
          const full = await this.getDraft(draft.id);
          if (full.message.id === message.id) {
            return {id: draft.id, message: {id: full.message.id, threadId: full.message.threadId}};
          }
        }
      }
      pageToken = page.nextPageToken;
      if (pageToken) {
        if (seenTokens.has(pageToken)) throw new Error("Gmail returned a repeated page token.");
        seenTokens.add(pageToken);
      }
    } while (pageToken);
    return undefined;
  }

  /** Fetch message headers and labels without downloading bodies or attachments. */
  async getMessageMetadata(messageId: string): Promise<GmailMessageFull> {
    validateGmailId(messageId, "message ID");
    const url = new URL(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}`);
    url.searchParams.set("format", "metadata");
    for (const header of [
      "From", "Reply-To", "Delivered-To", "To", "Cc", "Bcc", "Subject", "Message-ID",
      "References",
    ]) {
      url.searchParams.append("metadataHeaders", header);
    }
    const response = await this.authedFetch(url.toString());
    if (!response.ok) await gmailApiFailure("messages.get", response);
    return await response.json() as GmailMessageFull;
  }

  /** Fetch only the named headers, every instance in message order, and the labels. */
  async getMessageHeaders(messageId: string, names: readonly string[]): Promise<GmailMessageFull> {
    validateGmailId(messageId, "message ID");
    const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}`);
    url.searchParams.set("format", "metadata");
    for (const name of names) url.searchParams.append("metadataHeaders", name);
    const response = await this.authedFetch(url.toString());
    if (!response.ok) await gmailApiFailure("messages.get", response);
    return await response.json() as GmailMessageFull;
  }

  /** Every message in a thread with only the named headers, as {@link getMessageHeaders} fetches one. */
  async getThreadHeaders(threadId: string, names: readonly string[]): Promise<GmailMessageFull[]> {
    validateGmailId(threadId, "thread ID");
    const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${threadId}`);
    url.searchParams.set("format", "metadata");
    for (const name of names) url.searchParams.append("metadataHeaders", name);
    const response = await this.authedFetch(url.toString());
    if (!response.ok) await gmailApiFailure("threads.get", response);
    const thread = await response.json() as {id?: string; messages?: GmailMessageFull[]};
    if (thread.id !== threadId) throw new Error("Gmail returned a different thread.");
    return thread.messages ?? [];
  }

  /** Fetch the MIME tree while leaving detached attachment data lazy. */
  async getMessageFull(messageId: string): Promise<GmailMessageFull> {
    validateGmailId(messageId, "message ID");
    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}?format=full`);
    if (!response.ok) await gmailApiFailure("messages.get", response);
    return await response.json() as GmailMessageFull;
  }

  async getAttachmentContent(snapshot: GmailAttachmentSnapshot): Promise<ArrayBuffer> {
    if (!snapshot.info.readable || snapshot.info.size > MAX_GMAIL_ATTACHMENT_BYTES) {
      throw new Error(
        `Attachment content is unavailable or exceeds the ${MAX_GMAIL_ATTACHMENT_BYTES}-byte safe limit.`);
    }
    let encoded = snapshot.inlineData;
    if (snapshot.attachmentId) {
      validateGmailId(snapshot.messageId, "message ID");
      validateGmailId(snapshot.attachmentId, "attachment ID");
      const response = await this.authedFetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${snapshot.messageId}/attachments/${snapshot.attachmentId}`);
      if (!response.ok) await gmailApiFailure("attachments.get", response);
      encoded = (await response.json() as {data?: string}).data;
    }
    if (encoded === undefined) throw new Error("Attachment content is no longer available.");
    const bytes = decodeBase64UrlToBytes(encoded);
    if (bytes.byteLength > MAX_GMAIL_ATTACHMENT_BYTES || bytes.byteLength !== snapshot.info.size) {
      throw new Error("Attachment content no longer matches the authorized snapshot.");
    }
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  }

  /**
   * The attachment's bytes as a stream, read from Gmail as it is read: this resolves once Gmail
   * has begun its answer, with nothing of the body read, and cancelling the stream stops the
   * download. Unlike {@link getAttachmentContent} it has no size limit and does not look at
   * `info.readable`; the bytes must still number `info.size`, or the stream errors.
   *
   * Only the wait for the answer to begin is timed, the wait for a token to ask with included.
   * Its body is read at the caller's pace, for as long as an attachment of any size takes, so
   * the caller times a body that stalls.
   */
  async openAttachmentContent(snapshot: GmailAttachmentSnapshot): Promise<ReadableStream<Uint8Array>> {
    if (snapshot.attachmentId) {
      validateGmailId(snapshot.messageId, "message ID");
      validateGmailId(snapshot.attachmentId, "attachment ID");
      const begin = new AbortController();
      const timer = setTimeout(
        () => begin.abort(new DOMException("Gmail did not answer in time.", "TimeoutError")),
        GMAIL_ATTACHMENT_OPEN_TIMEOUT_MS);
      let response: Response;
      try {
        // The signal ends the wait for a token to ask with as well as the request itself.
        response = await this.authedFetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${snapshot.messageId}/attachments/${snapshot.attachmentId}?fields=data`,
          {signal: begin.signal});
      } finally {
        clearTimeout(timer);
      }
      if (!response.ok) await gmailApiFailure("attachments.get", response);
      return gmailAttachmentBytes(
        response.body ?? new ReadableStream({start: controller => controller.close()}),
        snapshot.info.size);
    }
    const encoded = snapshot.inlineData;
    if (encoded === undefined) throw new Error("Attachment content is no longer available.");
    if (base64UrlDecodedByteLength(encoded) !== snapshot.info.size) {
      throw new Error("Attachment content no longer matches the authorized snapshot.");
    }
    let offset = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset < encoded.length) {
          controller.enqueue(decodeBase64UrlToBytes(
            encoded.slice(offset, offset + GMAIL_INLINE_ATTACHMENT_STEP_CHARS)));
          offset += GMAIL_INLINE_ATTACHMENT_STEP_CHARS;
        }
        if (offset >= encoded.length) controller.close();
      },
    }, {highWaterMark: 0});
  }

  /** Decode body alternatives, fetching detached text parts within the attachment safety limit. */
  async getMessageContent(message: GmailMessageFull): Promise<{text?: string; html?: string}> {
    const text: string[] = [];
    const html: string[] = [];
    let totalBytes = inlineGmailBodyByteLength(message.payload);
    const visit = async (
        part: GmailPayloadPart, path: string, isRelatedRepresentation = false): Promise<void> => {
      const {isBody, isAttachmentBoundary} = classifyGmailPart(part, isRelatedRepresentation);
      if (isAttachmentBoundary) return;
      if (isBody) {
        let value: string | undefined;
        if (part.body?.data !== undefined) {
          value = decodeGmailTextBytes(part, decodeBase64UrlToBytes(part.body.data));
        }
        if (value === undefined && part.body?.attachmentId) {
          const size = part.body.size ?? 0;
          if (size > MAX_GMAIL_ATTACHMENT_BYTES || totalBytes + size > MAX_GMAIL_ATTACHMENT_BYTES) {
            throw new Error(
              `Gmail message bodies exceed the ${MAX_GMAIL_ATTACHMENT_BYTES}-byte safe-read limit.`);
          }
          const content = await this.getAttachmentContent({
            key: part.partId ?? path,
            messageId: message.id,
            attachmentId: part.body.attachmentId,
            info: {
              filename: null,
              mimeType: part.mimeType ?? "text/plain",
              size,
              disposition: null,
              readable: true,
            },
          });
          totalBytes += content.byteLength;
          value = decodeGmailTextBytes(part, new Uint8Array(content));
        }
        if (value !== undefined) {
          (part.mimeType?.toLowerCase() === "text/plain" ? text : html).push(value);
        }
      }
      const relatedRoot = relatedRootPart(part);
      for (let i = 0; i < (part.parts?.length ?? 0); i++) {
        const child = part.parts![i];
        await visit(child, `${path}.${i}`, isRelatedChildRepresentation(
          part, child, isRelatedRepresentation, relatedRoot));
      }
    };
    if (message.payload) await visit(message.payload, "0");
    return {
      ...(text.length ? {text: text.join("\n")} : {}),
      ...(html.length ? {html: html.join("\n")} : {}),
    };
  }

  /** Parse a draft snapshot while resolving detached text body parts. */
  async parseDraftSnapshot(message: GmailMessageFull): Promise<GmailParsedDraftSnapshot> {
    const snapshot = parseGmailDraftSnapshot(message);
    const content = await this.getMessageContent(message);
    return {
      ...snapshot,
      text: content.text ?? "",
      ...(content.html !== undefined ? {html: content.html} : {html: undefined}),
    };
  }

  /**
   * Fetch only participant headers for visibility checks, avoiding message
   * bodies and attachments.
   */
  async getMessageParticipants(messageId: string): Promise<Set<string>> {
    validateGmailId(messageId, "message ID");
    const url = new URL(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}`);
    url.searchParams.set("format", "metadata");
    for (const header of ["From", "To", "Cc", "Bcc"]) {
      url.searchParams.append("metadataHeaders", header);
    }

    const response = await this.authedFetch(url.toString());
    if (!response.ok) {
      await gmailApiFailure("messages.get", response);
    }

    const data = await response.json() as {
      payload?: { headers?: Array<{name: string; value: string}> };
    };
    const participants = new Set<string>();
    for (const header of data.payload?.headers ?? []) {
      if (!["from", "to", "cc", "bcc"].includes(header.name.toLowerCase())) continue;
      for (const address of postalAddressListToEmailAddresses(parseAddressList(header.value))) {
        if (address.address) participants.add(address.address.toLowerCase());
      }
    }
    return participants;
  }

  /** Get a single message with raw MIME content. */
  async getMessage(messageId: string): Promise<GmailMessageRaw> {
    validateGmailId(messageId, "message ID");

    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${messageId}?format=raw`,
    );

    if (!response.ok) {
      await gmailApiFailure("messages.get", response);
    }

    return await response.json() as GmailMessageRaw;
  }

  /**
   * Add and remove labels on exactly the listed messages in one call. Gmail accepts at most
   * {@link GMAIL_BATCH_MODIFY_MAX_IDS} IDs per call. `TRASH` may be added or removed like any
   * other label, which is how trash and untrash are expressed.
   */
  async batchModifyMessages(
      messageIds: readonly string[], addLabelIds: string[] = [],
      removeLabelIds: string[] = []): Promise<void> {
    if (messageIds.length === 0 || messageIds.length > GMAIL_BATCH_MODIFY_MAX_IDS) {
      throw new Error(
        `Gmail batchModify requires between 1 and ${GMAIL_BATCH_MODIFY_MAX_IDS} message IDs.`);
    }
    for (const id of messageIds) validateGmailId(id, "message ID");
    for (const id of [...addLabelIds, ...removeLabelIds]) validateGmailId(id, "label ID");
    const response = await this.authedFetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({ids: messageIds, addLabelIds, removeLabelIds}),
      });
    if (!response.ok) await gmailApiFailure("messages.batchModify", response);
    await response.body?.cancel();
  }

  /**
   * Parse message info from raw MIME data via postal-mime. Returns raw label
   * IDs — the caller resolves them to GmailLabel objects via the label map.
   */
  async parseMessageInfo(message: GmailMessageRaw): Promise<GmailMessageInfoRaw> {
    return messageInfoFromParsed(message, await parseMimeMessage(message.raw));
  }

  /** Parse both info and content from a single postal-mime pass. */
  async parseMessage(message: GmailMessageRaw): Promise<{
    info: GmailMessageInfoRaw;
    content: { text?: string; html?: string };
  }> {
    const parsed = await parseMimeMessage(message.raw);

    return {
      info: messageInfoFromParsed(message, parsed),
      content: {
        ...(parsed.text != null ? { text: parsed.text } : {}),
        ...(parsed.html != null ? { html: parsed.html } : {}),
      },
    };
  }

  async parseMessageHeaders(message: GmailMessageRaw): Promise<GmailHeader[]> {
    const parsed = await parseMimeMessage(message.raw);
    return boundedGmailHeaders(parsed.headers, header => ({
      name: header.originalKey,
      value: header.value,
    }));
  }

  collectMessageHeaders(headers: Iterable<GmailHeader>): GmailHeader[] {
    return boundedGmailHeaders(headers, header => ({name: header.name, value: header.value}));
  }

  // ─────────────────────────────────────────────────────────────────
  // Outbound message construction + send
  //
  // Outbound mail is represented by an exact structured snapshot at submit
  // time and encoded for delivery only after approval. Nothing is written to
  // the user's mailbox before the gatekeeper's applyAction() runs.
  // ─────────────────────────────────────────────────────────────────

  /**
   * Build a raw new outbound email and return the exact structured payload
   * used to generate it, for approval display.
   */
  buildSendRaw(
      sender: GmailSender, to: string[], subject: string, body: string,
      options: GmailComposeOptions = {}, messageId = newGmailMessageId()): GmailOutboundMessage {
    const recipients = normalizeAggregateRecipients(to, options.cc, options.bcc);
    const message = this.buildOutbound({
      from: sender.from,
      replyTo: sender.replyTo,
      ...recipients,
      subject,
      text: body,
      ...(options.html !== undefined ? {html: options.html} : {}),
      messageId,
      attachments: (options.attachments ?? []).map(gmailAttachmentInputToOutbound),
    });
    return message;
  }

  /**
   * Build exactly the structured message persisted in an approval action. Every outbound message
   * passes through here, so this is where the MIME size ceiling is enforced.
   */
  buildOutbound(spec: GmailOutboundSpec, historical = false): GmailOutboundMessage {
    const recipients = {
      to: normalizeEmailRecipients(spec.to),
      cc: normalizeEmailRecipients(spec.cc),
      bcc: normalizeEmailRecipients(spec.bcc),
    };
    const replyTo = normalizeEmailRecipients(spec.replyTo ?? []);
    const normalized: GmailOutboundSpec = {...spec, ...recipients, replyTo};
    const raw = buildEncodedEmail(normalized, historical);
    // A historical build only verifies what the old builder wrote, and is never sent.
    if (!historical && base64UrlDecodedByteLength(raw) > MAX_GMAIL_FORWARD_SOURCE_BYTES) {
      throw new Error(
        `The Gmail message exceeds the ${MAX_GMAIL_FORWARD_SOURCE_BYTES}-byte MIME limit.`);
    }
    return {
      raw,
      from: normalized.from,
      replyTo,
      ...recipients,
      subject: normalized.subject,
      body: normalized.text,
      ...(normalized.html !== undefined ? {html: normalized.html} : {}),
      messageId: normalized.messageId,
      ...(normalized.inReplyTo ? {inReplyTo: normalized.inReplyTo} : {}),
      ...(normalized.references ? {references: normalized.references} : {}),
      attachments: normalized.attachments,
    };
  }

  /**
   * Build a raw reply to an existing message. `originalMessage` is the cached
   * raw message being replied to (no extra fetch). Calculated recipients leave out this
   * mailbox's own addresses, including each of `sender.mailboxAddresses`. Returns the encoded
   * raw message along with the resolved recipients and subject so the caller
   * can describe exactly what will be sent in the approval prompt.
   */
  async buildReplyFromMetadata(
      sender: GmailSender, originalMessage: GmailMessageFull, body: string, replyAll: boolean,
      options: GmailReplyOptions = {}, messageId = newGmailMessageId()): Promise<GmailOutboundMessage> {
    const headers = originalMessage.payload?.headers ?? [];
    const raw = base64UrlEncodeUtf8(
      headers.map(header => `${header.name}: ${header.value}`).join("\r\n") + "\r\n\r\n");
    return this.buildReplyRaw(sender, {
      id: originalMessage.id,
      threadId: originalMessage.threadId,
      labelIds: originalMessage.labelIds,
      internalDate: originalMessage.internalDate,
      raw,
    }, body, replyAll, options, messageId);
  }

  async buildReplyRaw(
      sender: GmailSender,
      originalMessage: GmailMessageRaw,
      body: string,
      replyAll: boolean,
      options: GmailReplyOptions = {},
      messageId = newGmailMessageId(),
  ): Promise<GmailOutboundMessage> {
    const attachments = (options.attachments ?? []).map(gmailAttachmentInputToOutbound);
    const original = await parseMimeMessage(originalMessage.raw);

    const originalFrom = original.from ? postalAddressToEmailAddress(original.from) : undefined;
    const originalFromAddr = originalFrom?.address ?? '';
    const originalSubject = original.subject ?? '';
    const self = this.selfEmail.toLowerCase();
    const ownAddresses = new Set([self]);
    for (const header of original.headers) {
      if (header.originalKey.toLowerCase() !== "delivered-to") continue;
      for (const address of postalAddressListToEmailAddresses(parseAddressList(header.value))) {
        if (address.address) ownAddresses.add(address.address.toLowerCase());
      }
    }
    const sentBySelf = sentByMailbox(originalMessage.labelIds,
      original.headers.map(header => ({name: header.originalKey, value: header.value})), this.selfEmail);
    if (sentBySelf && originalFromAddr) ownAddresses.add(originalFromAddr.toLowerCase());
    // The mailbox's Send mail as addresses leave only the incidental To and Cc recipients of
    // incoming mail: a group that is one of them can set Reply-To to itself, and the recipients of
    // mail this mailbox sent, such as that group, were chosen.
    const aliasAddresses = new Set([
      ...ownAddresses,
      ...(sentBySelf ? [] : (sender.mailboxAddresses ?? []).map(address => address.toLowerCase())),
    ]);
    const without = (own: ReadonlySet<string>) => (values: EmailAddress[]) => values
      .filter(value => value.address && !own.has(value.address.toLowerCase()))
      .map(formatEmailAddress);
    // A group alias the mail was delivered through (a Delivered-To hop) still gets the replies its
    // Reply-To asks for.
    const aliases = new Set((sender.mailboxAddresses ?? []).map(address => address.toLowerCase()));
    const withoutSelf = without(new Set([...ownAddresses].filter(own => own === self || !aliases.has(own))));
    const originalTo = without(aliasAddresses)(postalAddressListToEmailAddresses(original.to));
    const originalCc = without(aliasAddresses)(postalAddressListToEmailAddresses(original.cc));
    // For an incoming message, Reply-To overrides From per normal email
    // semantics. For a message authored by this mailbox (e.g. from Sent), reply
    // to its original recipients rather than sending back to ourselves.
    const sourceReplyTo = postalAddressListToEmailAddresses(original.replyTo);
    const replyTo = withoutSelf(sourceReplyTo);
    let to = sentBySelf
      ? (replyAll ? originalTo : originalTo.slice(0, 1))
      : (sourceReplyTo.length > 0
          ? replyTo
          : originalFrom && !ownAddresses.has(originalFromAddr.toLowerCase())
            ? [formatEmailAddress(originalFrom)]
            : []);
    let cc: string[] = [];

    if (replyAll) {
      const seen = new Set(to.map(value => parseEmailRecipient(value).address.toLowerCase()));
      const candidates = sentBySelf ? originalCc : [...originalTo, ...originalCc];
      cc = candidates.filter(addr => {
        const lower = parseEmailRecipient(addr).address.toLowerCase();
        if (aliasAddresses.has(lower) || seen.has(lower)) return false;
        seen.add(lower);
        return true;
      });
    }

    const hasRecipientOverride = options.to !== undefined || options.cc !== undefined ||
      options.bcc !== undefined;
    const recipients = hasRecipientOverride
      ? normalizeAggregateRecipients(options.to, options.cc, options.bcc)
      : normalizeAggregateRecipients(to, cc, []);
    if (recipients.to.length + recipients.cc.length + recipients.bcc.length === 0) {
      throw new Error("Cannot construct a reply: source message has no usable recipient.");
    }

    // Build subject (add Re: if not already present)
    const subject = originalSubject.toLowerCase().startsWith('re:')
      ? originalSubject
      : `Re: ${originalSubject}`;

    // Build References header
    const originalMsgId = original.messageId?.trim();
    if (!originalMsgId) {
      throw new Error("Cannot construct a threaded reply: source message has no Message-ID header.");
    }
    const parentId = validateMessageId(originalMsgId, 'source Message-ID');
    const references = foldReferences(original.references, parentId);

    const message = this.buildOutbound({
      from: sender.from,
      replyTo: sender.replyTo,
      ...recipients,
      subject,
      text: body,
      ...(options.html !== undefined ? {html: options.html} : {}),
      messageId,
      inReplyTo: parentId,
      references,
      attachments,
    });

    return message;
  }

  /**
   * Build a Gmail-style inline forward. The source body is quoted below the
   * standard forwarded-message header block, and source attachments are copied
   * as ordinary attachments so inline Content-IDs continue to work.
   * `historical` reproduces the pre-upgrade forward, including its normalized source parts.
   */
  async buildForwardRaw(
    sender: GmailSender,
    originalMessage: GmailMessageRaw,
    to: string[],
    body?: string,
    options: GmailComposeOptions = {},
    messageId = newGmailMessageId(),
    subjectOverride?: string,
    date?: string,
    historical = false,
  ): Promise<GmailOutboundMessage> {
    const uploadedAttachments = (options.attachments ?? []).map(gmailAttachmentInputToOutbound);
    const sourceBytes = base64UrlDecodedByteLength(originalMessage.raw);
    if (sourceBytes > MAX_GMAIL_FORWARD_SOURCE_BYTES) {
      throw new Error(
        `Cannot forward this message: the original is ${sourceBytes} bytes, exceeding the ` +
        `${MAX_GMAIL_FORWARD_SOURCE_BYTES}-byte safe forwarding limit.`);
    }

    const recipients = normalizeAggregateRecipients(to, options.cc, options.bcc);
    const original = await parseMimeMessage(originalMessage.raw);
    const originalSubject = original.subject ?? '';
    const subject = originalSubject.toLowerCase().startsWith('fwd:')
      ? originalSubject
      : `Fwd: ${originalSubject}`;
    const headerBlock = forwardedHeaderBlock(original);
    const sourceHtml = original.html;
    const sourceText = original.text ?? "";
    const forwardBody = body ? `${body}\r\n\r\n${headerBlock}\r\n\r\n${sourceText}`
      : `${headerBlock}\r\n\r\n${sourceText}`;
    const htmlQuoteSource = sourceHtml ??
      `<pre>${htmlEscape(sourceText)}</pre>`;
    const htmlQuote = `<div class="gmail_quote gmail_quote_container">` +
      `---------- Forwarded message ---------<br>${htmlForwardedHeaderBlock(original)}` +
      `<br><br>${htmlQuoteSource}</div>`;
    const htmlIntro = options.html !== undefined
      ? options.html
      : body
        ? htmlEscape(body).replace(/\r\n|\r|\n/g, "<br>")
        : undefined;
    const forwardHtml = htmlIntro !== undefined
      ? `${htmlIntro}<br><br>${htmlQuote}`
      : original.html !== undefined ? htmlQuote : undefined;
    const metadata = requireAttachmentMetadata(original);
    const attachments = original.attachments.map((attachment, index) =>
      attachmentFromPostal(attachment, metadata[index], historical));
    attachments.push(...uploadedAttachments);

    return this.buildOutbound({
      from: sender.from,
      replyTo: sender.replyTo,
      ...recipients,
      subject: subjectOverride ?? subject,
      text: forwardBody,
      ...(forwardHtml !== undefined ? {html: forwardHtml} : {}),
      messageId,
      ...(date !== undefined ? {date} : {}),
      attachments,
    }, historical);
  }

  /**
   * Build an inline forward from an exact source snapshot held by the gatekeeper.
   * `historical` is as on `buildForwardRaw`.
   */
  async buildForwardFromBytes(
      sender: GmailSender, sourceBytes: Uint8Array, to: string[], body?: string,
      options: GmailComposeOptions = {}, messageId = newGmailMessageId(), subjectOverride?: string,
      date?: string, historical = false):
      Promise<GmailOutboundMessage> {
    return this.buildForwardRaw(sender, {
      id: "forward-snapshot", threadId: "forward-snapshot", internalDate: "0",
      raw: base64UrlEncodeBytes(sourceBytes),
    }, to, body, options, messageId, subjectOverride, date, historical);
  }

  /**
   * Send a pre-built raw RFC 2822 message. Optionally attach to an existing
   * thread. Called only from applyAction(), i.e. after approval. An approved send
   * lands at most once: a POST is never replayed for a transient failure, and the
   * one case that is replayed — a 401 — is rejected before the message is accepted
   * for delivery.
   */
  async sendRawMessage(raw: string, threadId?: string): Promise<{ id: string; threadId: string }> {
    if (threadId !== undefined) validateGmailId(threadId, "thread ID");

    const message: { raw: string; threadId?: string } =
      threadId !== undefined ? { raw, threadId } : { raw };

    const response = await this.authedFetch(
      'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(message),
      }
    );

    if (!response.ok) {
      await gmailApiFailure("messages.send", response);
    }

    const result = await response.json() as { id?: string; threadId?: string };
    if (!result.id || !result.threadId) {
      throw new Error("Gmail accepted the send request but returned an invalid response.");
    }
    return {id: result.id, threadId: result.threadId};
  }

  // ─────────────────────────────────────────────────────────────────
  // Drafts
  // ─────────────────────────────────────────────────────────────────

  async listDrafts(count: number, pageToken?: string): Promise<{
    drafts: GmailDraftRef[];
    nextPageToken?: string;
  }> {
    const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/drafts");
    url.searchParams.set("maxResults", String(count));
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await this.authedFetch(url.toString());
    if (!response.ok) await gmailApiFailure("drafts.list", response);
    const data = await response.json() as {drafts?: GmailDraftRef[]; nextPageToken?: string};
    return {
      drafts: data.drafts ?? [],
      ...(data.nextPageToken ? {nextPageToken: data.nextPageToken} : {}),
    };
  }

  /** Fetch a draft's MIME whole. `signal` ends the request, and the reading of its answer. */
  async getDraft(draftId: string, signal?: AbortSignal): Promise<GmailDraftRaw> {
    validateGmailId(draftId, "draft ID");
    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${draftId}?format=raw`,
      signal && {signal});
    if (!response.ok) await gmailApiFailure("drafts.get", response);
    const draft = await response.json() as GmailDraftRaw;
    if (!draft.id || !draft.message?.id || !draft.message.raw) {
      throw new Error("Gmail returned an invalid draft resource.");
    }
    return draft;
  }

  /**
   * Fetch a draft MIME tree while retaining detached attachment bodies as lazy IDs. `signal` ends
   * the request, and the reading of its answer.
   */
  async getDraftFull(draftId: string, signal?: AbortSignal): Promise<GmailDraftFull> {
    validateGmailId(draftId, "draft ID");
    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${draftId}?format=full`,
      signal && {signal});
    if (!response.ok) await gmailApiFailure("drafts.get", response);
    const draft = await response.json() as GmailDraftFull;
    if (!draft.id || !draft.message?.id) throw new Error("Gmail returned an invalid draft resource.");
    return draft;
  }

  async createDraft(
      raw: string, threadId?: string): Promise<{id: string; message: {id: string; threadId?: string}}> {
    if (threadId) validateGmailId(threadId, "thread ID");
    const response = await this.authedFetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/drafts", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({message: {raw, ...(threadId ? {threadId} : {})}}),
    });
    if (!response.ok) await gmailApiFailure("drafts.create", response);
    return readGmailDraftWriteResult(response, "creation");
  }

  async updateDraft(
      draftId: string, raw: string, threadId?: string):
      Promise<{id: string; message: {id: string; threadId?: string}}> {
    validateGmailId(draftId, "draft ID");
    if (threadId) validateGmailId(threadId, "thread ID");
    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${draftId}`, {
        method: "PUT",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({message: {raw, ...(threadId ? {threadId} : {})}}),
    });
    if (!response.ok) await gmailApiFailure("drafts.update", response);
    return readGmailDraftWriteResult(response, "update");
  }

  async deleteDraft(draftId: string): Promise<void> {
    validateGmailId(draftId, "draft ID");
    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/drafts/${draftId}`, {method: "DELETE"});
    if (!response.ok) await gmailApiFailure("drafts.delete", response);
    await response.body?.cancel();
  }

  async sendDraft(
      draftId: string, raw: string, threadId?: string): Promise<{id: string; threadId: string}> {
    validateGmailId(draftId, "draft ID");
    if (threadId) validateGmailId(threadId, "thread ID");
    const response = await this.authedFetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/drafts/send", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({
          id: draftId,
          message: {raw, ...(threadId ? {threadId} : {})},
        }),
      });
    if (!response.ok) await gmailApiFailure("drafts.send", response);
    const sent = await response.json() as {id?: string; threadId?: string};
    if (!sent.id || !sent.threadId) throw new Error("Gmail returned an invalid sent draft resource.");
    return {id: sent.id, threadId: sent.threadId};
  }

  // ─────────────────────────────────────────────────────────────────
  // Labels
  // ─────────────────────────────────────────────────────────────────

  async listLabelRecords(): Promise<GmailLabelRaw[]> {
    const response = await this.authedFetch(
      'https://gmail.googleapis.com/gmail/v1/users/me/labels',
    );

    if (!response.ok) {
      await gmailApiFailure("labels.list", response);
    }

    const data = await response.json() as {
      labels?: GmailLabelRaw[];
    };
    return (data.labels ?? []).filter(label =>
      typeof label.id === "string" && typeof label.name === "string" &&
      (label.type === "system" || label.type === "user"));
  }

  async getLabel(labelId: string): Promise<GmailLabelRaw> {
    validateGmailId(labelId, "label ID");
    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/labels/${labelId}`);
    if (!response.ok) await gmailApiFailure("labels.get", response);
    const label = parseGmailLabelResponse(await response.json(), "get");
    if (label.id !== labelId) throw new Error("Gmail labels.get returned a different label ID.");
    return label;
  }

  async createLabel(name: string): Promise<GmailLabelRaw> {
    const response = await this.authedFetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/labels", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({name}),
    });
    if (!response.ok) await gmailApiFailure("labels.create", response);
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new Error("Gmail labels.create returned invalid JSON.");
    }
    return parseGmailLabelResponse(value, "create");
  }

  async renameLabel(labelId: string, name: string): Promise<GmailLabelRaw> {
    validateGmailId(labelId, "label ID");
    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/labels/${labelId}`, {
        method: "PATCH",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({name}),
    });
    if (!response.ok) await gmailApiFailure("labels.update", response);
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new Error("Gmail labels.update returned invalid JSON.");
    }
    const label = parseGmailLabelResponse(value, "update");
    if (label.id !== labelId) {
      throw new Error("Gmail labels.update returned a different label ID.");
    }
    return label;
  }

  async deleteLabel(labelId: string): Promise<void> {
    validateGmailId(labelId, "label ID");
    const response = await this.authedFetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/labels/${labelId}`, {method: "DELETE"});
    if (!response.ok) await gmailApiFailure("labels.delete", response);
    await response.body?.cancel();
  }

  // ─────────────────────────────────────────────────────────────────
  // Push notifications
  // ─────────────────────────────────────────────────────────────────

  /** The mailbox's primary address and its current history ID. */
  async getProfile(): Promise<{emailAddress: string; historyId: string}> {
    const response = await this.authedFetch("https://gmail.googleapis.com/gmail/v1/users/me/profile");
    if (!response.ok) await gmailApiFailure("users.getProfile", response);
    const profile = await response.json() as {emailAddress?: unknown; historyId?: unknown};
    if (typeof profile.emailAddress !== "string") throw new Error("Gmail returned an invalid profile.");
    return {emailAddress: profile.emailAddress, historyId: gmailHistoryId(profile.historyId)};
  }

  /**
   * The addresses Gmail's compose menu offers to send from: the primary, and each alias Gmail has
   * verified. Read fresh on every call, so a change in Gmail's settings applies at once.
   */
  async listSendAs(): Promise<GmailSendAs[]> {
    const response = await this.authedFetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs");
    if (!response.ok) await gmailApiFailure("users.settings.sendAs.list", response);
    let value: unknown;
    try {
      value = await response.json();
    } catch {
      throw new Error("Gmail users.settings.sendAs.list returned invalid JSON.");
    }
    return usableGmailSendAs(value, this.selfEmail);
  }

  /**
   * Have Gmail publish every change to this mailbox to `topicName`, replacing any watch this
   * Cloud project already has on it. Unfiltered: readers decide which changes matter.
   */
  async watch(topicName: string): Promise<{historyId: string; expiration: number}> {
    const response = await this.authedFetch("https://gmail.googleapis.com/gmail/v1/users/me/watch", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({topicName}),
    });
    if (!response.ok) await gmailApiFailure("users.watch", response);
    const watch = await response.json() as {historyId?: unknown; expiration?: unknown};
    return {historyId: gmailHistoryId(watch.historyId), expiration: Number(watch.expiration)};
  }

  /**
   * One page of the messages added to the mailbox after `startHistoryId`, by history record.
   * Each message is partial: `labelIds` is what it arrived with, and is not guaranteed present.
   * A `GmailApiError` with status 404 means `startHistoryId` is too old to read from.
   */
  async listMessagesAdded(startHistoryId: string, pageToken?: string): Promise<{
    records: Array<{id: string; messages: Array<{id: string; threadId: string; labelIds?: string[]}>}>;
    historyId: string;
    nextPageToken?: string;
  }> {
    const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/history");
    url.searchParams.set("startHistoryId", startHistoryId);
    url.searchParams.set("historyTypes", "messageAdded");
    url.searchParams.set("maxResults", "500");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await this.authedFetch(url.toString());
    if (!response.ok) await gmailApiFailure("history.list", response);
    const data = await response.json() as {
      history?: Array<{
        id?: unknown;
        messagesAdded?: Array<{message: {id: string; threadId: string; labelIds?: string[]}}>;
      }>;
      historyId?: unknown;
      nextPageToken?: string;
    };
    return {
      records: (data.history ?? []).map(record => ({
        id: gmailHistoryId(record.id),
        messages: (record.messagesAdded ?? []).map(added => added.message),
      })),
      historyId: gmailHistoryId(data.historyId),
      nextPageToken: data.nextPageToken,
    };
  }
}
