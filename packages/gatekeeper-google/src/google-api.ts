// Basic helpers talking to Google API

import { AccountDescription } from "@gadgets/workshop-shared/gatekeeper";
import { EmailAddress, GmailComposeOptions, GmailHeader, GmailReplyOptions } from "./types";
import { AccessTokenProvider, fetchWithAuthRetry } from "./auth-retry";
import {
  attachmentFromPostal, base64UrlDecodedByteLength, base64UrlEncodeBytes, base64UrlEncodeUtf8,
  boundedGmailHeaders, buildEncodedEmail, classifyGmailPart, decodeBase64UrlToBytes,
  decodeGmailTextBytes, foldReferences, formatEmailAddress, forwardedHeaderBlock,
  gmailAttachmentBytes, gmailAttachmentInputToOutbound, gmailMessageIdQueryValue, headerValue,
  htmlEscape, htmlForwardedHeaderBlock, inlineGmailBodyByteLength, isRelatedChildRepresentation,
  MAX_GMAIL_ATTACHMENT_BYTES, MAX_GMAIL_FORWARD_SOURCE_BYTES, messageInfoFromParsed,
  newGmailMessageId, normalizeAggregateRecipients, normalizeEmailRecipients, parseAddressList,
  parseEmailRecipient, parseGmailDraftSnapshot, parseGmailMessageMetadata, parseMimeMessage,
  postalAddressListToEmailAddresses, postalAddressToEmailAddress, relatedRootPart,
  requireAttachmentMetadata, usableGmailSendAs, validateMessageId, type GmailAttachmentSnapshot,
  type GmailDraftFull, type GmailDraftRaw, type GmailDraftRef, type GmailLabelRaw,
  type GmailMessageFull, type GmailMessageInfoRaw, type GmailMessageRaw, type GmailMessageRef,
  type GmailOutboundMessage, type GmailOutboundSpec, type GmailParsedDraftSnapshot,
  type GmailPayloadPart, type GmailThreadMetadataRaw, type GmailThreadRaw,
} from "./gmail-mime";
import type { GmailSendAs, GmailSender } from "./gmail-send-as";
import { readGoogleJson, reportGoogleRequestFailure, safeProviderCode } from "./google-response";

/** The From and Reply-To an outbound message is written with. */
type MessageSender = Pick<GmailSender, "from" | "replyTo">;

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
    throw new GoogleUserInfoError(response.status, response.statusText);
  }

  const data = await readGoogleJson<Partial<GoogleAccountProfile>>(response, {
    provider: "Google user info",
    operation: "userinfo",
    maxBytes: 64 * 1024,
  });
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

/** Google's userinfo endpoint refused the token. */
export class GoogleUserInfoError extends Error {
  constructor(readonly status: number, statusText: string) {
    super(`Failed to fetch user info: ${status} ${statusText}`);
  }
}

/**
 * Fetch the account's email for use as a sign-in identity, but only if Google reports it as
 * verified (`email_verified`). Returns null otherwise, so the Workshop never keys an account by an
 * unverified address.
 */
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

// Metadata-only thread response (format=metadata). Used by getThreadMetadata()
// to avoid downloading full message payloads.
type GmailThreadMetadata = {
  id: string;
  snippet?: string;
  historyId?: string;
  messages?: GmailMessageFull[];
};

/** Gmail's per-call limit on message IDs for `users.messages.batchModify`. */
export const GMAIL_BATCH_MODIFY_MAX_IDS = 1000;
// How long Gmail is given to begin its answer to a streamed attachment read.
const GMAIL_ATTACHMENT_OPEN_TIMEOUT_MS = 60_000;
// The base64 characters of 64 KiB of an inline attachment, less a byte so that they are whole quartets.
const GMAIL_INLINE_ATTACHMENT_STEP_CHARS = Math.floor(64 * 1024 / 3) * 4;
const MAX_GMAIL_DRAFT_LOOKUP_PAGES = 20;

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

/** A Gmail history ID, checked to be the decimal integer its readers compare as a `BigInt`. */
function gmailHistoryId(value: unknown): string {
  if (typeof value !== "string" || !/^\d{1,20}$/.test(value)) {
    throw new Error("Gmail returned an invalid history ID.");
  }
  return value;
}

function gmailListQuery(
    count: number, query?: string, pageToken?: string, labelIds: string[] = []): GmailRequest["query"] {
  for (const labelId of labelIds) validateGmailId(labelId, "label ID");
  return {
    maxResults: String(count),
    q: query,
    pageToken,
    labelIds,
    includeSpamTrash: shouldIncludeSpamTrash(query, labelIds) ? "true" : undefined,
  };
}

type GmailRequest = {
  method?: string;
  /** Parameters without a value are left out; an array repeats its parameter. */
  query?: Record<string, string | readonly string[] | undefined>;
  json?: unknown;
  signal?: AbortSignal;
};

export class GmailApi {
  constructor(private selfEmail: string, private getAccessToken: AccessTokenProvider) {}

  /** Every Gmail call goes through here. `path` is under the mailbox; a failure throws `GmailApiError`. */
  async #send(operation: string, path: string, init: GmailRequest = {}): Promise<Response> {
    const {query, json, ...rest} = init;
    const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/${path}`);
    for (const [name, value] of Object.entries(query ?? {})) {
      for (const item of Array.isArray(value) ? value : value ? [value] : []) {
        url.searchParams.append(name, item);
      }
    }
    const response = await fetchWithAuthRetry(url.toString(), {
      ...rest,
      ...(json !== undefined
        ? {headers: {"Content-Type": "application/json"}, body: JSON.stringify(json)} : {}),
    }, this.getAccessToken);
    if (!response.ok) await gmailApiFailure(operation, response);
    return response;
  }

  async #json<T>(operation: string, path: string, init?: GmailRequest): Promise<T> {
    const text = await (await this.#send(operation, path, init)).text();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`Gmail ${operation} returned invalid JSON.`);
    }
  }

  async #void(operation: string, path: string, init?: GmailRequest): Promise<void> {
    await (await this.#send(operation, path, init)).body?.cancel();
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
    const data = await this.#json<{
      threads?: Array<{ id: string; snippet?: string }>;
      nextPageToken?: string;
    }>("threads.list", "threads", {query: gmailListQuery(count, query, pageToken, labelIds)});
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

    const thread = await this.#json<{
      id: string;
      snippet?: string;
      messages?: Array<{ id: string }>;
    }>("threads.get", `threads/${threadId}`, {query: {format: "minimal"}});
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

    const thread = await this.#json<GmailThreadMetadata>("threads.get", `threads/${threadId}`, {
      query: {format: "metadata", metadataHeaders: ["From", "To", "Cc", "Bcc", "Subject"]},
    });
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

    await this.#void("threads.modify", `threads/${threadId}/modify`, {
      method: "POST",
      json: {addLabelIds: addLabelIds || [], removeLabelIds: removeLabelIds || []},
    });
  }

  /** Trash a thread. */
  async trashThread(threadId: string): Promise<void> {
    validateGmailId(threadId, "thread ID");

    await this.#void("threads.trash", `threads/${threadId}/trash`, {method: "POST"});
  }

  /** Restore a thread from trash. */
  async untrashThread(threadId: string): Promise<void> {
    validateGmailId(threadId, "thread ID");
    await this.#void("threads.untrash", `threads/${threadId}/untrash`, {method: "POST"});
  }

  // ─────────────────────────────────────────────────────────────────
  // Message operations
  // ─────────────────────────────────────────────────────────────────

  async listMessages(
      count: number, query?: string, pageToken?: string, labelIds?: string[]): Promise<{
        messages: GmailMessageRef[];
        nextPageToken?: string;
      }> {
    const data = await this.#json<{messages?: GmailMessageRef[]; nextPageToken?: string}>(
      "messages.list", "messages", {query: gmailListQuery(count, query, pageToken, labelIds)});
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
    return await this.getMessageHeaders(messageId, [
      "From", "Reply-To", "Delivered-To", "To", "Cc", "Bcc", "Subject", "Message-ID", "References",
    ]);
  }

  /** Fetch only the named headers, every instance in message order, and the labels. */
  async getMessageHeaders(messageId: string, names: readonly string[]): Promise<GmailMessageFull> {
    validateGmailId(messageId, "message ID");
    return await this.#json("messages.get", `messages/${messageId}`, {
      query: {format: "metadata", metadataHeaders: names},
    });
  }

  /** Every message in a thread with only the named headers, as {@link getMessageHeaders} fetches one. */
  async getThreadHeaders(threadId: string, names: readonly string[]): Promise<GmailMessageFull[]> {
    validateGmailId(threadId, "thread ID");
    const thread = await this.#json<{id?: string; messages?: GmailMessageFull[]}>(
      "threads.get", `threads/${threadId}`, {query: {format: "metadata", metadataHeaders: names}});
    if (thread.id !== threadId) throw new Error("Gmail returned a different thread.");
    return thread.messages ?? [];
  }

  /** Fetch the MIME tree while leaving detached attachment data lazy. */
  async getMessageFull(messageId: string): Promise<GmailMessageFull> {
    validateGmailId(messageId, "message ID");
    return await this.#json("messages.get", `messages/${messageId}`, {query: {format: "full"}});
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
      encoded = (await this.#json<{data?: string}>(
        "attachments.get", `messages/${snapshot.messageId}/attachments/${snapshot.attachmentId}`)).data;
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
        response = await this.#send(
          "attachments.get", `messages/${snapshot.messageId}/attachments/${snapshot.attachmentId}`,
          {query: {fields: "data"}, signal: begin.signal});
      } finally {
        clearTimeout(timer);
      }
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
    const data = await this.getMessageHeaders(messageId, ["From", "To", "Cc", "Bcc"]);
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

    return await this.#json("messages.get", `messages/${messageId}`, {query: {format: "raw"}});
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
    await this.#void("messages.batchModify", "messages/batchModify",
      {method: "POST", json: {ids: messageIds, addLabelIds, removeLabelIds}});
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
      sender: MessageSender, to: string[], subject: string, body: string,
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
   * raw message being replied to (no extra fetch). When replyAll is true, this
   * mailbox's own address is filtered out of the CC list. Returns the encoded
   * raw message along with the resolved recipients and subject so the caller
   * can describe exactly what will be sent in the approval prompt.
   */
  async buildReplyFromMetadata(
      sender: MessageSender, originalMessage: GmailMessageFull, body: string, replyAll: boolean,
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
      sender: MessageSender,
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
    const sentBySelf = originalMessage.labelIds?.includes('SENT') === true;
    if (sentBySelf && originalFromAddr) ownAddresses.add(originalFromAddr.toLowerCase());
    const withoutSelf = (values: EmailAddress[]) => values
      .filter(value => value.address && !ownAddresses.has(value.address.toLowerCase()))
      .map(formatEmailAddress);
    const originalTo = withoutSelf(postalAddressListToEmailAddresses(original.to));
    const originalCc = withoutSelf(postalAddressListToEmailAddresses(original.cc));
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
        if (lower === self || seen.has(lower)) return false;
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
    sender: MessageSender,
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
      sender: MessageSender, sourceBytes: Uint8Array, to: string[], body?: string,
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

    const result = await this.#json<{id?: string; threadId?: string}>(
      "messages.send", "messages/send", {method: "POST", json: {raw, threadId}});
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
    const data = await this.#json<{drafts?: GmailDraftRef[]; nextPageToken?: string}>(
      "drafts.list", "drafts", {query: {maxResults: String(count), pageToken}});
    return {
      drafts: data.drafts ?? [],
      ...(data.nextPageToken ? {nextPageToken: data.nextPageToken} : {}),
    };
  }

  /** Fetch a draft's MIME whole. `signal` ends the request, and the reading of its answer. */
  async getDraft(draftId: string, signal?: AbortSignal): Promise<GmailDraftRaw> {
    validateGmailId(draftId, "draft ID");
    const draft = await this.#json<GmailDraftRaw>(
      "drafts.get", `drafts/${draftId}`, {query: {format: "raw"}, signal});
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
    const draft = await this.#json<GmailDraftFull>(
      "drafts.get", `drafts/${draftId}`, {query: {format: "full"}, signal});
    if (!draft.id || !draft.message?.id) throw new Error("Gmail returned an invalid draft resource.");
    return draft;
  }

  async createDraft(
      raw: string, threadId?: string): Promise<{id: string; message: {id: string; threadId?: string}}> {
    if (threadId) validateGmailId(threadId, "thread ID");
    const response = await this.#send(
      "drafts.create", "drafts",
      {method: "POST", json: {message: {raw, ...(threadId ? {threadId} : {})}}});
    return readGmailDraftWriteResult(response, "creation");
  }

  async updateDraft(
      draftId: string, raw: string, threadId?: string):
      Promise<{id: string; message: {id: string; threadId?: string}}> {
    validateGmailId(draftId, "draft ID");
    if (threadId) validateGmailId(threadId, "thread ID");
    const response = await this.#send(
      "drafts.update", `drafts/${draftId}`,
      {method: "PUT", json: {message: {raw, ...(threadId ? {threadId} : {})}}});
    return readGmailDraftWriteResult(response, "update");
  }

  async deleteDraft(draftId: string): Promise<void> {
    validateGmailId(draftId, "draft ID");
    await this.#void("drafts.delete", `drafts/${draftId}`, {method: "DELETE"});
  }

  async sendDraft(
      draftId: string, raw: string, threadId?: string): Promise<{id: string; threadId: string}> {
    validateGmailId(draftId, "draft ID");
    if (threadId) validateGmailId(threadId, "thread ID");
    const sent = await this.#json<{id?: string; threadId?: string}>("drafts.send", "drafts/send",
      {method: "POST", json: {id: draftId, message: {raw, ...(threadId ? {threadId} : {})}}});
    if (!sent.id || !sent.threadId) throw new Error("Gmail returned an invalid sent draft resource.");
    return {id: sent.id, threadId: sent.threadId};
  }

  // ─────────────────────────────────────────────────────────────────
  // Labels
  // ─────────────────────────────────────────────────────────────────

  async listLabelRecords(): Promise<GmailLabelRaw[]> {
    const data = await this.#json<{labels?: GmailLabelRaw[]}>("labels.list", "labels");
    return (data.labels ?? []).filter(label =>
      typeof label.id === "string" && typeof label.name === "string" &&
      (label.type === "system" || label.type === "user"));
  }

  async getLabel(labelId: string): Promise<GmailLabelRaw> {
    validateGmailId(labelId, "label ID");
    const label = parseGmailLabelResponse(
      await this.#json("labels.get", `labels/${labelId}`), "get");
    if (label.id !== labelId) throw new Error("Gmail labels.get returned a different label ID.");
    return label;
  }

  async createLabel(name: string): Promise<GmailLabelRaw> {
    return parseGmailLabelResponse(
      await this.#json("labels.create", "labels", {method: "POST", json: {name}}), "create");
  }

  async renameLabel(labelId: string, name: string): Promise<GmailLabelRaw> {
    validateGmailId(labelId, "label ID");
    const label = parseGmailLabelResponse(
      await this.#json("labels.update", `labels/${labelId}`, {method: "PATCH", json: {name}}), "update");
    if (label.id !== labelId) {
      throw new Error("Gmail labels.update returned a different label ID.");
    }
    return label;
  }

  async deleteLabel(labelId: string): Promise<void> {
    validateGmailId(labelId, "label ID");
    await this.#void("labels.delete", `labels/${labelId}`, {method: "DELETE"});
  }

  // ─────────────────────────────────────────────────────────────────
  // Push notifications
  // ─────────────────────────────────────────────────────────────────

  /** The mailbox's primary address and its current history ID. */
  async getProfile(): Promise<{emailAddress: string; historyId: string}> {
    const profile = await this.#json<{emailAddress?: unknown; historyId?: unknown}>(
      "users.getProfile", "profile");
    if (typeof profile.emailAddress !== "string") throw new Error("Gmail returned an invalid profile.");
    return {emailAddress: profile.emailAddress, historyId: gmailHistoryId(profile.historyId)};
  }

  /**
   * The addresses Gmail's compose menu offers to send from: the primary, and each alias Gmail has
   * verified. Read fresh on every call, so a change in Gmail's settings applies at once.
   */
  async listSendAs(): Promise<GmailSendAs[]> {
    return usableGmailSendAs(
      await this.#json("users.settings.sendAs.list", "settings/sendAs"), this.selfEmail);
  }

  /**
   * Have Gmail publish every change to this mailbox to `topicName`, replacing any watch this
   * Cloud project already has on it. Unfiltered: readers decide which changes matter.
   */
  async watch(topicName: string): Promise<{historyId: string; expiration: number}> {
    const watch = await this.#json<{historyId?: unknown; expiration?: unknown}>(
      "users.watch", "watch", {method: "POST", json: {topicName}});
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
    const data = await this.#json<{
      history?: Array<{
        id?: unknown;
        messagesAdded?: Array<{message: {id: string; threadId: string; labelIds?: string[]}}>;
      }>;
      historyId?: unknown;
      nextPageToken?: string;
    }>("history.list", "history", {
      query: {startHistoryId, historyTypes: "messageAdded", maxResults: "500", pageToken},
    });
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
