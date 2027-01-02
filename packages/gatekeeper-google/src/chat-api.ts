// Google Chat REST client for the user-authenticated Chat gatekeeper.
//
// Everything here is called with the connected user's own OAuth token. The Chat API also has an
// "app authentication" mode (the `chat.bot` scope and its `chat.app.*` siblings) in which calls
// are attributed to a configured Chat app rather than to a person; this gatekeeper deliberately
// implements none of it, and the two REST methods that require it -- `messages.replaceCards` and
// `messages.attachments.get` -- are therefore absent. Attachment metadata comes from the message
// resource instead, which user auth does return.
//
// Admin surfaces are absent for the same reason: no `useAdminAccess`, no `chat.admin.*` scope, no
// domain-wide delegation, and no import mode. A caller can only ever reach what the connected
// user could reach in the Chat UI.

import {
  AccessTokenProvider, fetchWithAuthRetry, markTransportError, parseRetryAfter, type FetchWithAuthRetryOptions,
} from "./auth-retry";
import type { ChatCardV2 } from "./chat-app-cards";
import { chatButtonsFromRaw, chatCardsFromRaw } from "./chat-cards";
import { readGoogleJson } from "./google-response";
import type {
  ChatAttachmentInfo, ChatAttachmentInput, ChatListMessagesOptions, ChatListSpacesOptions,
  ChatMembership, ChatMessageInfo, ChatMessageSearch, ChatPerson, ChatQuotedMessage, ChatReaction,
  ChatSpaceInfo, ChatSpaceType, ChatUser, ChatWindow,
} from "./chat-types";

const CHAT_API_BASE = "https://chat.googleapis.com/v1";
const CHAT_UPLOAD_BASE = "https://chat.googleapis.com/upload/v1";
/** Google's Chat quotas count per second, so a throttled request waits at least that long to retry. */
const CHAT_RATE_LIMIT_DELAY_MS = 1000;
const PEOPLE_API_BASE = "https://people.googleapis.com/v1";

type PeopleNameRaw = { displayName?: unknown; metadata?: { primary?: boolean } };
type PeopleEmailRaw = { value?: unknown; metadata?: { primary?: boolean } };
type PersonRaw = { names?: unknown; emailAddresses?: unknown };
type PersonResponseRaw = { requestedResourceName?: unknown; person?: PersonRaw } | null;
type DirectoryPersonRaw = { resourceName?: unknown; names?: unknown; emailAddresses?: unknown };

/** A directory profile together with every email address it answers to. */
type DirectoryEntry = { person: ChatPerson; emails: string[] };

/** The primary name in a People `names` list. */
function peopleDisplayName(names: unknown): string | undefined {
  const entries = (Array.isArray(names) ? names : [])
    .filter((entry): entry is PeopleNameRaw => typeof entry === "object" && entry !== null);
  const name = (entries.find(entry => entry.metadata?.primary) ?? entries[0])?.displayName;
  return typeof name === "string" && name.trim() ? name.trim() : undefined;
}

/** The addresses in a People `emailAddresses` list, the primary first. */
function peopleEmails(emailAddresses: unknown): string[] {
  return (Array.isArray(emailAddresses) ? emailAddresses : [])
    .filter((entry): entry is PeopleEmailRaw => typeof entry === "object" && entry !== null)
    .toSorted((left, right) => Number(right.metadata?.primary === true) - Number(left.metadata?.primary === true))
    .flatMap(entry => typeof entry.value === "string" && entry.value.trim() ? [entry.value.trim()] : []);
}

/** A directory profile, or undefined when it lacks the People id or email that identify it. */
function directoryEntryFromRaw(raw: DirectoryPersonRaw): DirectoryEntry | undefined {
  // A People id is the same number Chat names the person by.
  const id = /^people\/(\d{1,32})$/.exec(String(raw.resourceName))?.[1];
  // Primary first, so the address shown for a person is the one the directory leads with.
  const emails = peopleEmails(raw.emailAddresses);
  if (id === undefined || emails.length === 0) return undefined;
  const name = peopleDisplayName(raw.names);
  return { person: { id: `users/${id}`, ...(name ? { name } : {}), email: emails[0] }, emails };
}

/** Largest attachment body this gatekeeper will read back into memory. */
export const MAX_CHAT_DOWNLOAD_BYTES = 25 * 1024 * 1024;
/** Chat's own documented message size ceiling. */
export const MAX_CHAT_MESSAGE_BYTES = 32_000;
/**
 * Largest file one sent message may attach. Chat takes up to 200 MB, but the bytes are held in
 * Durable Object storage until the send is applied, so this matches Gmail's per-file limit.
 */
export const MAX_CHAT_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/**
 * Most bytes one sent message may attach in all. The files arrive as one call's arguments, which
 * Workers RPC caps at 32 MiB, and the queued sends of a connection hold 50 MiB at most.
 */
export const MAX_CHAT_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024;
/** Most files one sent message may attach. Chat documents no limit; this keeps approvals readable. */
export const MAX_CHAT_ATTACHMENTS = 10;
const MAX_CHAT_ATTACHMENT_FILENAME_LENGTH = 255;
/**
 * A media type's `type/subtype`, as RFC 9110 tokens of at most RFC 6838's 127 characters each:
 * nothing that could break out of a part header or outgrow the queued send that stores it.
 */
const MEDIA_TYPE_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,127}\/[A-Za-z0-9!#$%&'*+.^_`|~-]{1,127}$/;
/** C0 and C1 controls and bidirectional formatting, which could disguise a filename's extension. */
// oxlint-disable-next-line no-control-regex -- the point is to find control characters
const UNSAFE_FILENAME_RE = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

/** Check a caller's attachments, returning each with its media type lowercased. */
export function normalizeChatAttachments(inputs: readonly ChatAttachmentInput[]): ChatAttachmentInput[] {
  if (inputs.length > MAX_CHAT_ATTACHMENTS) {
    throw new Error(`A Chat message can attach at most ${MAX_CHAT_ATTACHMENTS} files.`);
  }
  if (inputs.reduce((total, { content }) => total + content.byteLength, 0) > MAX_CHAT_ATTACHMENT_TOTAL_BYTES) {
    throw new Error(`A Chat message's attachments can total at most ${MAX_CHAT_ATTACHMENT_TOTAL_BYTES} bytes.`);
  }
  return inputs.map(({ filename, mimeType, content }, index) => {
    const label = inputs.length === 1 ? "The attachment" : `Attachment ${index + 1}`;
    if (!filename.trim() || filename === "." || filename === ".." || /[/\\]/.test(filename) ||
        UNSAFE_FILENAME_RE.test(filename) || filename.length > MAX_CHAT_ATTACHMENT_FILENAME_LENGTH) {
      throw new Error(`${label} needs a filename of at most ${MAX_CHAT_ATTACHMENT_FILENAME_LENGTH} ` +
        "characters, with no path separators or control characters.");
    }
    if (!MEDIA_TYPE_RE.test(mimeType)) {
      throw new Error(`${label}'s mimeType must be a media type such as image/png, with no parameters, ` +
        "and at most 127 characters on each side of the slash.");
    }
    if (content.byteLength > MAX_CHAT_ATTACHMENT_BYTES) {
      throw new Error(`${label} is larger than the ${MAX_CHAT_ATTACHMENT_BYTES}-byte limit.`);
    }
    return { filename, mimeType: mimeType.toLowerCase(), content };
  });
}

/** What an upload returns and a new message attaches the file by. Both fields are opaque. */
export type ChatAttachmentDataRef = { resourceName?: string; attachmentUploadToken?: string };

/**
 * A provider error carrying only Google's status, its google.rpc code and the reasons it gave
 * (`ErrorInfo.reason`), safe to log and to base retry and access decisions on.
 */
export class ChatApiError extends Error {
  constructor(
    public readonly status: number,
    operation: string,
    public readonly rpcCode?: string,
    public readonly reasons: readonly string[] = [],
    /**
     * Whether an earlier attempt at the same request had an unknown outcome and was retried, so
     * this refusal doesn't show that nothing was written.
     */
    public readonly afterUncertainAttempt = false,
    /** How long Google asked to be left alone (`Retry-After`), if it said. */
    public readonly retryAfterMs?: number,
  ) {
    super(`Google Chat API ${operation} failed ` +
      `[http=${[status, rpcCode, ...reasons].filter(Boolean).join(" ")}]`);
  }
}

/** The canonical google.rpc code names — a closed enum that can never carry caller content. */
const RPC_STATUS_NAMES = new Set([
  "CANCELLED", "UNKNOWN", "INVALID_ARGUMENT", "DEADLINE_EXCEEDED", "NOT_FOUND", "ALREADY_EXISTS",
  "PERMISSION_DENIED", "UNAUTHENTICATED", "RESOURCE_EXHAUSTED", "FAILED_PRECONDITION", "ABORTED",
  "OUT_OF_RANGE", "UNIMPLEMENTED", "INTERNAL", "UNAVAILABLE", "DATA_LOSS",
]);

/** An `ErrorInfo.reason`, which google.rpc defines as an UPPER_SNAKE_CASE constant of at most 63. */
const ERROR_INFO_REASON = /^[A-Z][A-Z0-9_]{0,61}[A-Z0-9]$/;

export async function chatApiFailure(
  operation: string, response: Response, afterUncertainAttempt = false,
): Promise<never> {
  // Chat error prose can quote message text and filter values, so only the HTTP status, the
  // canonical google.rpc code — whitelisted against the closed enum above — and the reasons, each
  // a constant, travel to the caller.
  let rpcCode: string | undefined;
  let reasons: string[] = [];
  try {
    const body = await response.json<{
      error?: { status?: string; details?: ({ reason?: unknown } | null)[] };
    }>();
    const status = body.error?.status;
    if (typeof status === "string" && RPC_STATUS_NAMES.has(status)) rpcCode = status;
    reasons = (body.error?.details ?? []).map(detail => detail?.reason)
      .filter((reason): reason is string => typeof reason === "string" && ERROR_INFO_REASON.test(reason));
  } catch {
    // Best effort; the status line is what matters.
  }
  throw new ChatApiError(response.status, operation, rpcCode, reasons, afterUncertainAttempt,
    parseRetryAfter(response.headers.get("Retry-After")));
}

/** A deliberately omitted app-authored message with a viewer narrower than its space. */
class PrivateChatMessageError extends Error {
  constructor() {
    super("This Google Chat message is not available through this connection.");
  }
}

/** A message Google Chat reports as deleted: its tombstone has no content to return. */
export class DeletedChatMessageError extends Error {
  constructor() {
    super("This Google Chat message has been deleted.");
  }
}

function isDeletedChatMessage(raw: ChatMessageRaw): boolean {
  return raw.deleteTime !== undefined || raw.deletionMetadata !== undefined;
}

/** Whether a message read or written is gone: deleted in Google Chat, or not found. */
export const isChatMessageGone = (error: unknown): boolean =>
  error instanceof DeletedChatMessageError || (error instanceof ChatApiError && error.status === 404);

/** Google's refusal to open a conversation to the Chat app, which is therefore not in it. */
export class ChatAppAbsentError extends ChatApiError {}

/**
 * Whether `owner` has joined the conversation, asked with the Chat app's own access, `appApi`.
 * Google finds no such member, or refuses to say, once the app was removed from the conversation
 * too, so a yes aside, the app must still be able to open it, or this throws a ChatAppAbsentError.
 * Google also refuses to say where the conversation hides its member list; `ownerApi`, which acts
 * as `owner`, then answers by whether Google lists it among those they are in. That they can open
 * it would not do, as those invited, or who could join, may too.
 */
export async function isJoinedOwner(
  appApi: ChatApi, ownerApi: ChatApi, spaceName: string, owner: string,
): Promise<boolean> {
  let hidden = false;
  try {
    if (await appApi.isJoinedMember(spaceName, owner)) return true;
  } catch (error) {
    if (!(error instanceof ChatApiError && error.status === 403)) throw error;
    hidden = true;
  }
  try {
    await appApi.getRawSpace(spaceName);
  } catch (error) {
    if (!(error instanceof ChatApiError && (error.status === 403 || error.status === 404))) throw error;
    throw new ChatAppAbsentError(error.status, "spaces.get", error.rpcCode, error.reasons);
  }
  if (!hidden) return false;
  let pageToken: string | undefined;
  do {
    const page = await ownerApi.listSpaces({ spaceTypes: ["space", "groupChat"], pageSize: 1000, pageToken });
    if (page.items.some(space => space.id === spaceName)) return true;
    pageToken = page.nextPageToken;
  } while (pageToken);
  return false;
}

/** Whether an error means "this identity cannot see that", rather than a transient failure. */
export function isChatNoAccessError(error: unknown): boolean {
  return error instanceof PrivateChatMessageError ||
    (error instanceof ChatApiError &&
      (error.status === 403 || error.status === 404));
}

/**
 * Whether Google found nothing for a user reference. Besides 404, the reference's shape was
 * validated before sending, so a 400 can only mean it names no real account: the same answer.
 */
function isChatUserNotFound(error: unknown): boolean {
  return error instanceof ChatApiError && (error.status === 400 || error.status === 404);
}

// ── Identifier validation ───────────────────────────────────────────
//
// Every id below is interpolated into a request path or a filter string, so each one is checked
// against the shape Google documents before it goes anywhere near a URL.

const SPACE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
// Dots are legal inside these ids, but a bare `.` or `..` would be collapsed out of the URL path
// by the fetch layer and reach a different endpoint, so each id must contain something else.
/** Message, thread, and reaction ids share one documented shape. */
const ITEM_ID_RE = /^(?=.*[^.])[A-Za-z0-9_.-]{1,256}$/;
const USER_ID_RE = /^(?=.*[^.])[A-Za-z0-9_.@+-]{1,320}$/;
/** Slash-separated, so every segment must avoid `.` and `..`. */
const MEDIA_RESOURCE_RE = /^(?!(?:.*\/)?\.{1,2}(?:\/|$))[A-Za-z0-9_./=+-]{1,1024}$/;

/** Validate a bare space id (the `AAAA1234` of `spaces/AAAA1234`). */
export function validateChatSpaceId(spaceId: string): string {
  if (!SPACE_ID_RE.test(spaceId)) throw new Error("Invalid Google Chat space ID.");
  return spaceId;
}

/** Split `spaces/{space}` into its id, rejecting anything else. */
export function chatSpaceId(spaceName: string): string {
  const match = /^spaces\/([^/]+)$/.exec(spaceName);
  if (!match) throw new Error("Expected a space resource name of the form spaces/{space}.");
  return validateChatSpaceId(match[1]);
}

const CHAT_SPACE_REFERENCE_RES = [
  /^spaces\/([A-Za-z0-9_-]{1,128})$/,
  /^https:\/\/chat\.google\.com\/(?:room|dm)\/([A-Za-z0-9_-]{1,128})(?:\/[^/?#]+){0,2}\/?(?:\?[^#]*)?$/,
  /^https:\/\/mail\.google\.com\/(?:chat|mail)(?:\/u\/\d+)?\/?(?:\?[^#]*)?#chat\/(?:space|dm)\/([A-Za-z0-9_-]{1,128})(?:\/[^/?#]+){0,2}\/?$/,
];

/**
 * The space id in `spaces/{space}`, or in a chat.google.com room/dm link or a Gmail `#chat/`
 * link to a conversation or to a thread or message in it; undefined for anything else,
 * including a bare id.
 */
export function chatSpaceIdFromReference(reference: string): string | undefined {
  const trimmed = reference.trim();
  return CHAT_SPACE_REFERENCE_RES.map(re => re.exec(trimmed)?.[1]).find(Boolean);
}

/** `spaces/{space}` for any conversation reference an agent may pass, including a bare id. */
export function chatSpaceNameFromIdOrUrl(idOrUrl: string): string {
  const bare = idOrUrl.trim();
  const id = chatSpaceIdFromReference(idOrUrl) ?? (SPACE_ID_RE.test(bare) ? bare : undefined);
  if (id === undefined) {
    throw new Error(
      "Expected a Google Chat conversation: spaces/{space}, its bare ID, or a Google Chat link to it.");
  }
  return `spaces/${id}`;
}

/** Split `spaces/{space}/messages/{message}` into its parts, rejecting anything else. */
export function chatMessageParts(messageName: string): { spaceId: string; messageId: string } {
  const match = /^spaces\/([^/]+)\/messages\/([^/]+)$/.exec(messageName);
  if (!match) {
    throw new Error(
      "Expected a message resource name of the form spaces/{space}/messages/{message}.");
  }
  const messageId = match[2];
  if (!ITEM_ID_RE.test(messageId)) throw new Error("Invalid Google Chat message ID.");
  return { spaceId: validateChatSpaceId(match[1]), messageId };
}

/** Validate a bare thread id (the `TTT` of `spaces/{space}/threads/TTT`). */
export function validateChatThreadId(threadId: string): string {
  if (!ITEM_ID_RE.test(threadId)) throw new Error("Invalid Google Chat thread ID.");
  return threadId;
}

/** Split `spaces/{space}/threads/{thread}` into its parts, rejecting anything else. */
export function chatThreadParts(threadName: string): { spaceId: string; threadId: string } {
  const match = /^spaces\/([^/]+)\/threads\/([^/]+)$/.exec(threadName);
  if (!match) {
    throw new Error("Expected a thread resource name of the form spaces/{space}/threads/{thread}.");
  }
  return { spaceId: validateChatSpaceId(match[1]), threadId: validateChatThreadId(match[2]) };
}

/** Split `spaces/{space}/messages/{message}/reactions/{reaction}`, rejecting anything else. */
export function chatReactionParts(
  reactionName: string,
): { spaceId: string; messageId: string; reactionId: string } {
  const match = /^(spaces\/[^/]+\/messages\/[^/]+)\/reactions\/([^/]+)$/.exec(reactionName);
  if (!match) throw new Error("Invalid Google Chat reaction resource name.");
  if (!ITEM_ID_RE.test(match[2])) throw new Error("Invalid Google Chat reaction ID.");
  return { ...chatMessageParts(match[1]), reactionId: match[2] };
}

/**
 * Normalize a caller-supplied user reference to `users/{user}`.
 *
 * Chat accepts either a People API id or an email address in the `{user}` position, so both are
 * allowed through; anything with a slash or a character outside that alphabet is not.
 */
export function chatUserName(user: string): string {
  const bare = user.startsWith("users/") ? user.slice("users/".length) : user;
  if (!USER_ID_RE.test(bare)) throw new Error("Invalid Google Chat user reference.");
  return `users/${bare}`;
}

/**
 * Validate a Unicode emoji for a reaction.
 *
 * Chat's reaction API takes either a Unicode emoji or a custom-emoji resource; this gatekeeper
 * only offers the Unicode form, so `:shortcode:` input is rejected rather than silently sent as
 * text that Chat would not recognize.
 */
export function validateChatEmoji(emoji: string): string {
  if (emoji.startsWith(":") && emoji.endsWith(":")) {
    throw new Error("Only Unicode emoji are supported; custom emoji shortcodes are not.");
  }
  // oxlint-disable-next-line no-control-regex -- reactions are interpolated into filter strings
  if (!emoji || emoji.length > 16 || /[\s"\\\x00-\x1f\x7f]/.test(emoji)) {
    throw new Error("Invalid reaction emoji.");
  }
  return emoji;
}

// ── Raw provider shapes ─────────────────────────────────────────────

export type ChatUserRaw = {
  name?: string;
  displayName?: string;
  type?: string;
  /** Set where the caller may see it, as on a membership read with user credentials. */
  email?: string;
};

export type ChatSpaceRaw = {
  name?: string;
  displayName?: string;
  spaceType?: string;
  spaceThreadingState?: string;
  /** `THREAD` when a direct message with an app keeps each conversation in its own thread. */
  sessionState?: string;
  spaceUri?: string;
  spaceDetails?: { description?: string };
  createTime?: string;
  lastActiveTime?: string;
  membershipCount?: { joinedDirectHumanUserCount?: number; joinedGroupCount?: number };
  /** Whether people outside the space's Google Workspace organization may join it. */
  externalUserAllowed?: boolean;
};

export type ChatEmojiRaw = {
  unicode?: string;
  customEmoji?: { uid?: string; emojiName?: string };
};

export type ChatAttachmentRaw = {
  name?: string;
  contentName?: string;
  contentType?: string;
  source?: string;
  attachmentDataRef?: { resourceName?: string };
  driveDataRef?: { driveFileId?: string };
};

export type ChatMessageRaw = {
  name?: string;
  sender?: ChatUserRaw;
  createTime?: string;
  lastUpdateTime?: string;
  deleteTime?: string;
  /** Plain text: a link reads as its label and a mention as `@Name`. */
  text?: string;
  /** `text` in Chat's markup: `<url|label>` links, `<users/{id}>` mentions, `*bold*` and so on. */
  formattedText?: string;
  /** `text` without the mentions of the Chat app it was sent to, set on events for that app. */
  argumentText?: string;
  thread?: { name?: string };
  space?: { name?: string };
  attachment?: ChatAttachmentRaw[];
  /** Cards a Chat app attached: untrusted and loosely shaped, so read only by `chatCardsFromRaw`. */
  cardsV2?: { cardId?: string; card?: unknown }[];
  /** The legacy card format, which older Chat apps still send. */
  cards?: unknown[];
  /** The plain text a Chat app gave for its cards, shown where they can't be (notifications). */
  fallbackText?: string;
  /** Buttons a Chat app put under the message: as untrusted as cards, so read only by `chatButtonsFromRaw`. */
  accessoryWidgets?: unknown[];
  /** The message this one quotes or forwards, with the copy of it Chat took at that moment. */
  quotedMessageMetadata?: {
    name?: string;
    quoteType?: string;
    quotedMessageSnapshot?: { sender?: string; text?: string };
  };
  emojiReactionSummaries?: { emoji?: ChatEmojiRaw; reactionCount?: number }[];
  threadReply?: boolean;
  deletionMetadata?: { deletionType?: string };
  /** Set only for an app-authored message visible to one user in an otherwise shared space. */
  privateMessageViewer?: ChatUserRaw;
  /**
   * Set only from the `messageId` its creator passed to `messages.create`, as every send from this
   * gatekeeper does.
   */
  clientAssignedMessageId?: string;
  annotations?: { type?: string; userMention?: { user?: ChatUserRaw; type?: string } }[];
};

/** A message to create: `text`, attachments, or a Chat app's `cardsV2` with their `fallbackText`. */
export type ChatMessageWrite = {
  text?: string;
  cardsV2?: ChatCardV2[];
  fallbackText?: string;
  attachments?: readonly ChatAttachmentDataRef[];
  threadName?: string;
  privateMessageViewer?: string;
};

/** How a message is created (see ChatApi.createMessage()); `beforeSend` refuses an attempt by throwing. */
type ChatMessageWriteOptions = {
  requestId?: string; messageId?: string; beforeSend?: (afterUncertainAttempt: boolean) => Promise<void>;
};

export type ChatMembershipRaw = {
  name?: string;
  state?: string;
  role?: string;
  member?: ChatUserRaw;
  groupMember?: { name?: string };
};

export type ChatReactionRaw = {
  name?: string;
  user?: ChatUserRaw;
  emoji?: ChatEmojiRaw;
};

/** One page of results plus the provider's continuation token. */
export type ChatPage<T> = { items: T[]; nextPageToken?: string };

// ── Mapping to the agent-facing shapes ──────────────────────────────

/** Google reports an unset timestamp, such as a conversation's never-set last activity, as the epoch. */
function chatTime(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const parsed = new Date(value);
  return parsed.valueOf() > 0 ? parsed : undefined;
}

const SPACE_TYPES: Record<string, ChatSpaceType> = {
  SPACE: "space",
  GROUP_CHAT: "groupChat",
  DIRECT_MESSAGE: "directMessage",
};

const SPACE_TYPE_ENUMS: Record<ChatSpaceType, string> = {
  space: "SPACE",
  groupChat: "GROUP_CHAT",
  directMessage: "DIRECT_MESSAGE",
};

export function chatUserFromRaw(raw: ChatUserRaw | undefined): ChatUser | undefined {
  if (!raw?.name) return undefined;
  return {
    id: raw.name,
    ...(raw.displayName ? { name: raw.displayName } : {}),
    type: raw.type === "BOT" ? "app" : "human",
  };
}

/** Whether a conversation's messages have threads: by its threading state, or a DM with an app kept in threads. */
export const spaceSupportsThreads = (space: Pick<ChatSpaceRaw, "spaceThreadingState" | "sessionState">) =>
  space.spaceThreadingState === "THREADED_MESSAGES" || space.spaceThreadingState === "GROUPED_MESSAGES" ||
  space.sessionState === "THREAD";

export function chatSpaceInfoFromRaw(raw: ChatSpaceRaw): ChatSpaceInfo {
  if (!raw.name) throw new Error("Google Chat returned a space with no resource name.");
  const createTime = chatTime(raw.createTime);
  const lastActiveTime = chatTime(raw.lastActiveTime);
  const memberCount = raw.membershipCount?.joinedDirectHumanUserCount;
  return {
    id: raw.name,
    ...(raw.displayName ? { name: raw.displayName } : {}),
    ...(raw.spaceUri ? { url: raw.spaceUri } : {}),
    type: SPACE_TYPES[raw.spaceType ?? ""] ?? "space",
    supportsThreads: spaceSupportsThreads(raw),
    ...(raw.spaceDetails?.description ? { description: raw.spaceDetails.description } : {}),
    ...(createTime ? { createdAt: createTime } : {}),
    ...(lastActiveTime ? { lastActiveAt: lastActiveTime } : {}),
    ...(typeof memberCount === "number" ? { memberCount } : {}),
  };
}

function chatEmojiFromRaw(raw: ChatEmojiRaw | undefined): string {
  if (raw?.unicode) return raw.unicode;
  const custom = raw?.customEmoji;
  if (custom?.emojiName) return custom.emojiName;
  if (custom?.uid) return `:${custom.uid}:`;
  return "";
}

export function chatAttachmentInfoFromRaw(raw: ChatAttachmentRaw): ChatAttachmentInfo {
  const source = raw.source === "DRIVE_FILE" ? "drive" as const : "uploaded" as const;
  const resourceName = raw.attachmentDataRef?.resourceName;
  return {
    id: raw.name ?? "",
    filename: raw.contentName ?? "",
    mimeType: raw.contentType ?? "application/octet-stream",
    source,
    ...(raw.driveDataRef?.driveFileId ? { driveFileId: raw.driveDataRef.driveFileId } : {}),
    readable: source === "uploaded" && !!resourceName,
  };
}

/** The media resource name used to download one uploaded attachment, when it has one. */
export function chatAttachmentMediaName(raw: ChatAttachmentRaw): string | undefined {
  return raw.source === "DRIVE_FILE" ? undefined : raw.attachmentDataRef?.resourceName;
}

/** Each user a message @mentions, once, in order of first mention; both ADD and MENTION kinds count. */
function chatMentionsFromRaw(raw: ChatMessageRaw): ChatUser[] {
  const byId = new Map<string, ChatUser>();
  for (const annotation of raw.annotations ?? []) {
    if (annotation.type !== "USER_MENTION") continue;
    const user = chatUserFromRaw(annotation.userMention?.user);
    if (user && !byId.has(user.id)) byId.set(user.id, user);
  }
  return [...byId.values()];
}

/**
 * What a message quotes, from the snapshot Chat returns inside the quoting message. The quoted
 * message itself is never fetched: it may sit in a conversation this connection cannot read.
 */
function chatQuotedMessageFromRaw(raw: ChatMessageRaw): ChatQuotedMessage | undefined {
  const quoted = raw.quotedMessageMetadata;
  if (!quoted?.name) return undefined;
  const snapshot = quoted.quotedMessageSnapshot;
  return {
    id: quoted.name,
    ...(snapshot?.sender ? { senderName: snapshot.sender } : {}),
    ...(snapshot?.text ? { text: snapshot.text } : {}),
    ...(quoted.quoteType === "FORWARD" ? { forwarded: true } : {}),
  };
}

export function chatMessageInfoFromRaw(raw: ChatMessageRaw): ChatMessageInfo {
  // App-authored private messages have a message-level ACL narrower than their containing space.
  // This user-authenticated integration deliberately omits them everywhere rather than exposing
  // owner-only content through a shareable space capability.
  if (raw.privateMessageViewer !== undefined) throw new PrivateChatMessageError();
  if (isDeletedChatMessage(raw)) throw new DeletedChatMessageError();
  if (!raw.name) throw new Error("Google Chat returned a message with no resource name.");
  const { spaceId } = chatMessageParts(raw.name);
  const createTime = chatTime(raw.createTime);
  const lastUpdateTime = chatTime(raw.lastUpdateTime);
  const sender = chatUserFromRaw(raw.sender);
  const quotedMessage = chatQuotedMessageFromRaw(raw);
  return {
    id: raw.name,
    spaceId: `spaces/${spaceId}`,
    ...(raw.thread?.name ? { threadId: raw.thread.name } : {}),
    ...(sender ? { sender } : {}),
    text: raw.text ?? "",
    formattedText: raw.formattedText ?? raw.text ?? "",
    ...(quotedMessage ? { quotedMessage } : {}),
    mentions: chatMentionsFromRaw(raw),
    createdAt: createTime ?? new Date(0),
    ...(lastUpdateTime ? { editedAt: lastUpdateTime } : {}),
    isReply: raw.threadReply === true,
    attachments: (raw.attachment ?? []).map(chatAttachmentInfoFromRaw),
    cards: chatCardsFromRaw(raw),
    buttons: chatButtonsFromRaw(raw),
    reactions: (raw.emojiReactionSummaries ?? []).map(summary => ({
      emoji: chatEmojiFromRaw(summary.emoji),
      count: summary.reactionCount ?? 0,
    })),
  };
}

/** Map one membership; undefined when Chat names neither a user nor a group. */
export function chatMembershipFromRaw(raw: ChatMembershipRaw): ChatMembership | undefined {
  if (!raw.name) throw new Error("Google Chat returned a membership with no resource name.");
  const state = raw.state === "INVITED"
    ? "invited" as const
    : raw.state === "NOT_A_MEMBER" ? "notMember" as const : "joined" as const;
  const role = raw.role === "ROLE_MANAGER" ? "manager" as const
    : raw.role === "ROLE_ASSISTANT_MANAGER" ? "assistantManager" as const : "member" as const;
  const user = chatUserFromRaw(raw.member);
  if (user) return { id: raw.name, state, role, kind: "user", user };
  if (raw.groupMember?.name) return { id: raw.name, state, role, kind: "group", groupId: raw.groupMember.name };
  return undefined;
}

/** The `users/{user}` id of a person this membership puts in the conversation, if it does. */
function personIn(membership: ChatMembership | null): string | undefined {
  return membership?.kind === "user" && membership.user.type === "human" && membership.state !== "notMember"
    ? membership.user.id : undefined;
}

export function chatReactionFromRaw(raw: ChatReactionRaw): ChatReaction {
  if (!raw.name) throw new Error("Google Chat returned a reaction with no resource name.");
  const user = chatUserFromRaw(raw.user);
  return {
    id: raw.name,
    emoji: chatEmojiFromRaw(raw.emoji),
    ...(user ? { user } : {}),
  };
}

// ── Filter construction ─────────────────────────────────────────────
//
// Chat's filters are a small query language, so every interpolated value is either a validated
// identifier or a quoted RFC-3339 timestamp. Free text is quoted and its quotes and backslashes
// escaped, so a caller's search phrase can never introduce another term.

function quoteChatString(value: string): string {
  // oxlint-disable-next-line no-control-regex -- filter strings must not carry control characters
  if (/[\x00-\x1f\x7f]/.test(value)) {
    throw new Error("Search text must not contain control characters.");
  }
  if (value.length > 500) throw new Error("Search text is too long.");
  return `"${value.replace(/([\\"])/g, "\\$1")}"`;
}

/** Split search text into bare words and "quoted phrases"; a message must contain every one. */
function chatSearchKeywords(text: string): string[] {
  if ((text.match(/"/g)?.length ?? 0) % 2 !== 0) {
    throw new Error('Search text has an unmatched double quote (").');
  }
  return [...text.matchAll(/"([^"]*)"|([^\s"]+)/g)]
    .map(match => (match[1] ?? match[2]).trim())
    .filter(keyword => keyword.length > 0);
}

/** One mention term; the caller alias is unquoted, the form Google documents for it. */
function chatMentionTerm(user: string): string {
  const name = chatUserName(user);
  return name === "users/me"
    ? "annotations.user_mentions.user.name:users/me"
    : `annotations.user_mentions.user.name:"${name}"`;
}

function chatTimestamp(value: Date, label: string): string {
  if (!(value instanceof Date) || Number.isNaN(value.valueOf())) {
    throw new Error(`${label} must be a valid Date.`);
  }
  return `"${value.toISOString()}"`;
}

/** Build the `filter` for `spaces.list`. */
export function chatSpacesListFilter(types: ChatSpaceType[] | undefined): string | undefined {
  if (!types || types.length === 0) return undefined;
  const unique = [...new Set(types)];
  return unique.map(type => `spaceType = "${SPACE_TYPE_ENUMS[type]}"`).join(" OR ");
}

/** Build the `query` for a non-admin `spaces.search`, which only ever matches named spaces. */
export function chatSpacesSearchQuery(displayName: string): string {
  const trimmed = displayName.trim();
  if (!trimmed) throw new Error("A display name to search for is required.");
  return `spaceType = "SPACE" AND displayName:${quoteChatString(trimmed)}`;
}

/** Validate the public half-open window before any provider or simulated read. */
export function validateChatWindow(window: ChatWindow): void {
  if (window.since) chatTimestamp(window.since, "since");
  if (window.before) chatTimestamp(window.before, "before");
  if (window.since && window.before && window.since >= window.before) {
    throw new Error("since must be earlier than before.");
  }
}

/** Apply the public time boundary after widening the provider's exclusive lower bound. */
export function chatTimeInWindow(time: Date, window: ChatWindow): boolean {
  return (!window.since || time >= window.since) && (!window.before || time < window.before);
}

/** Build the `filter` for `messages.list`. */
export function chatMessagesListFilter(options: ChatListMessagesRequest): string | undefined {
  validateChatWindow(options);
  const terms: string[] = [];
  if (options.since) {
    // Google documents only strict >/< here. Re-filter after decoding to honor [since, before).
    terms.push(`createTime > ${chatTimestamp(new Date(options.since.valueOf() - 1), "since")}`);
  }
  if (options.before) {
    terms.push(`createTime < ${chatTimestamp(options.before, "before")}`);
  }
  if (options.threadName !== undefined) {
    const { spaceId, threadId } = chatThreadParts(options.threadName);
    terms.push(`thread.name = spaces/${spaceId}/threads/${threadId}`);
  }
  return terms.length > 0 ? terms.join(" AND ") : undefined;
}

/** Build the `filter` for `messages.search`. */
export function chatMessagesSearchFilter(query: ChatMessageSearch): string {
  validateChatWindow(query);
  if (query.mentionsMe && query.mentions && query.mentions.length > 0) {
    throw new Error('Pass mentions or mentionsMe, not both. Include "users/me" in mentions to match either.');
  }
  const terms: string[] = [];
  if (query.text !== undefined) terms.push(...chatSearchKeywords(query.text).map(quoteChatString));
  if (query.spaceIds && query.spaceIds.length > 0) {
    terms.push(`(${query.spaceIds
      .map(name => `space.name = "spaces/${chatSpaceId(name)}"`)
      .join(" OR ")})`);
  }
  if (query.spaceTypes && query.spaceTypes.length > 0) {
    terms.push(`(${[...new Set(query.spaceTypes)]
      .map(type => `space.space_type = "${SPACE_TYPE_ENUMS[type]}"`)
      .join(" OR ")})`);
  }
  if (query.senders && query.senders.length > 0) {
    terms.push(`(${query.senders
      .map(sender => `sender.name = "${chatUserName(sender)}"`)
      .join(" OR ")})`);
  }
  if (query.mentions && query.mentions.length > 0) {
    terms.push(`(${query.mentions.map(chatMentionTerm).join(" OR ")})`);
  }
  if (query.mentionsMe) terms.push(chatMentionTerm("users/me"));
  if (query.since) {
    terms.push(`createTime >= ${chatTimestamp(query.since, "since")}`);
  }
  if (query.before) {
    terms.push(`createTime < ${chatTimestamp(query.before, "before")}`);
  }
  if (query.unreadOnly) terms.push("is_unread()");
  if (query.hasAttachment) terms.push("attachment:*");
  if (query.hasLink) terms.push("has_link()");
  if (terms.length === 0) {
    throw new Error("A message search needs at least one filter.");
  }
  return terms.join(" AND ");
}

// ── Client ──────────────────────────────────────────────────────────

export type ChatListSpacesRequest = ChatListSpacesOptions & {
  pageToken?: string;
  pageSize?: number;
};

export type ChatListMessagesRequest = ChatListMessagesOptions & {
  /** Bound by the thread capability, never supplied by its caller. */
  threadName?: string;
  pageToken?: string;
  pageSize?: number;
};

export type ChatSearchMessagesRequest = {
  filter: string;
  pageToken?: string;
  pageSize?: number;
};

/** Which refusals a read hands back, at once or once out of time, for a caller with a deadline of its own. */
type RefusalOptions = Pick<FetchWithAuthRetryOptions, "retryOn429" | "reloadOn403" | "return401OnAbort">;

export class ChatApi {
  /**
   * `signal`, when set, ends every request this makes once it aborts. `checkAccess`, when set,
   * refuses by throwing: it runs before every attempt of every request, ahead of the request's own
   * `beforeSend`, again once a successful answer's headers arrive, and again once its body is read.
   */
  constructor(private getAccessToken: AccessTokenProvider, private signal?: AbortSignal,
              private checkAccess?: () => Promise<void>) {}

  async #fetch(url: string, init: RequestInit, opts: FetchWithAuthRetryOptions = {}): Promise<Response> {
    const { checkAccess } = this;
    if (!checkAccess) return fetchWithAuthRetry(url, init, this.getAccessToken, opts);
    const own = opts.beforeSend;
    const response = await fetchWithAuthRetry(url, init, this.getAccessToken, {
      ...opts, beforeSend: async uncertain => {
        await checkAccess();
        await own?.(uncertain);
      },
    });
    if (response.ok) {
      try {
        await checkAccess();
      } catch (error) {
        await response.body?.cancel();
        throw error;
      }
    }
    return response;
  }

  async #request<T>(
    operation: string,
    path: string,
    init?: RequestInit & RefusalOptions & {
      idempotent?: boolean; base?: string; beforeSend?: (afterUncertainAttempt: boolean) => Promise<void>;
    },
  ): Promise<T> {
    const headers = new Headers(init?.headers);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    if (init?.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const { idempotent, base = CHAT_API_BASE, beforeSend, retryOn429, reloadOn403, return401OnAbort, ...rest } = init ?? {};
    let uncertain = false;
    const response = await this.#fetch(
      `${base}${path}`,
      { ...rest, headers, ...(this.signal ? { signal: this.signal } : {}) },
      {
        operation, rateLimitDelayMs: CHAT_RATE_LIMIT_DELAY_MS, onUncertainRetry: () => { uncertain = true; },
        retryOn429, reloadOn403, return401OnAbort,
        ...(idempotent !== undefined ? { idempotent } : {}), ...(beforeSend ? { beforeSend } : {}),
      },
    );
    if (!response.ok) await chatApiFailure(operation, response, uncertain);
    if (response.status === 204) return undefined as T;
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      this.signal?.throwIfAborted();
      markTransportError(error);
      throw error;
    }
    // Nor is an answer handed back once access was lost while it was read.
    await this.checkAccess?.();
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`Google Chat API ${operation} returned invalid JSON.`);
    }
  }

  // ── Spaces ────────────────────────────────────────────────────────

  async listSpaces(options: ChatListSpacesRequest = {}): Promise<ChatPage<ChatSpaceInfo>> {
    const params = new URLSearchParams({ pageSize: String(options.pageSize ?? 100) });
    const filter = chatSpacesListFilter(options.spaceTypes);
    if (filter) params.set("filter", filter);
    if (options.pageToken) params.set("pageToken", options.pageToken);
    const body = await this.#request<{ spaces?: ChatSpaceRaw[]; nextPageToken?: string }>(
      "spaces.list", `/spaces?${params}`);
    return {
      items: (body.spaces ?? []).map(chatSpaceInfoFromRaw),
      ...(body.nextPageToken ? { nextPageToken: body.nextPageToken } : {}),
    };
  }

  /**
   * Search named spaces the connected user has joined.
   *
   * Google populates `nextPageToken` only for administrator searches, which this gatekeeper never
   * performs, so a non-admin search is inherently one page.
   */
  async searchSpaces(
    displayName: string,
    options: { pageToken?: string; pageSize?: number } = {},
  ): Promise<ChatPage<ChatSpaceInfo>> {
    const params = new URLSearchParams({
      query: chatSpacesSearchQuery(displayName),
      pageSize: String(options.pageSize ?? 100),
    });
    if (options.pageToken) params.set("pageToken", options.pageToken);
    const body = await this.#request<{
      results?: { space?: ChatSpaceRaw }[];
      spaces?: ChatSpaceRaw[];
      nextPageToken?: string;
    }>("spaces.search", `/spaces:search?${params}`);
    const spaces = body.results !== undefined
      ? body.results.map(result => result.space).filter((s): s is ChatSpaceRaw => s !== undefined)
      : body.spaces ?? [];
    return {
      items: spaces.map(chatSpaceInfoFromRaw),
      ...(body.nextPageToken ? { nextPageToken: body.nextPageToken } : {}),
    };
  }

  async getSpace(spaceName: string): Promise<ChatSpaceInfo> {
    return chatSpaceInfoFromRaw(await this.getRawSpace(spaceName));
  }

  async getRawSpace(spaceName: string, refusals?: RefusalOptions): Promise<ChatSpaceRaw> {
    const spaceId = chatSpaceId(spaceName);
    return await this.#request<ChatSpaceRaw>("spaces.get", `/spaces/${spaceId}`, refusals);
  }

  /** Returns null when the connected user has no direct message with `user`. */
  async findDirectMessage(user: string): Promise<ChatSpaceInfo | null> {
    const params = new URLSearchParams({ name: chatUserName(user) });
    try {
      return chatSpaceInfoFromRaw(await this.#request<ChatSpaceRaw>(
        "spaces.findDirectMessage", `/spaces:findDirectMessage?${params}`));
    } catch (error) {
      if (isChatUserNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * The group chat with exactly the connected user and `users`, and those people's `users/{user}`
   * ids, or null when there is none. Google matches human members only, so a match may also hold
   * a Chat app; and with no full match, it offers group chats without whoever blocks the connected
   * user or is blocked by them. So each match is checked, every page of them.
   */
  async findGroupChat(users: readonly string[]): Promise<{ spaceName: string; ids: string[] } | null> {
    // A person an email address resolved to in one match is the same person in the next.
    const resolved = new Map<string, string>();
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ pageSize: "30", ...(pageToken ? { pageToken } : {}) });
      for (const user of users) params.append("users", chatUserName(user));
      type Page = { spaces?: ChatSpaceRaw[]; nextPageToken?: string };
      const page = await this.#request<Page>("spaces.findGroupChats", `/spaces:findGroupChats?${params}`)
        .catch((error: unknown): Page => {
          if (isChatUserNotFound(error)) return {};
          throw error;
        });
      for (const { name } of page.spaces ?? []) {
        if (name === undefined) continue;
        const spaceName = `spaces/${chatSpaceId(name)}`;
        const ids = await this.#onlyIn(spaceName, users, resolved);
        if (ids) return { spaceName, ids };
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    return null;
  }

  /** The `users/{user}` ids of `users`, if they and the connected user are everyone in `spaceName`. */
  async #onlyIn(
    spaceName: string, users: readonly string[], resolved: Map<string, string>,
  ): Promise<string[] | null> {
    const present = await this.audienceIn(spaceName);
    if (present.size !== users.length + 1) return null;
    const ids = new Set<string>();
    // A `users/{user}` id is its own membership's; only an email address needs looking up, one at a
    // time, as Chat allows 15 reads a second per space.
    for (const user of users.map(chatUserName)) {
      const id = present.has(user) || !user.includes("@")
        ? user : resolved.get(user) ?? personIn(await this.getMembership(spaceName, user));
      if (id === undefined || !present.has(id)) return null;
      resolved.set(user, id);
      ids.add(id);
    }
    // Two references to one person would leave room for someone else.
    return ids.size === users.length ? [...ids] : null;
  }

  /**
   * Create the direct message (one member) or group chat (several) between the connected user and
   * `members`, returning its name. An existing direct message is returned rather than duplicated,
   * and `requestId` makes a retry return what the first attempt created. Google silently leaves
   * out of a group chat anyone who blocks the caller, so check its members before posting.
   */
  async setupConversation(members: readonly string[], requestId: string): Promise<string> {
    const space = members.length === 1
      ? { spaceType: "DIRECT_MESSAGE", singleUserBotDm: false }
      : { spaceType: "GROUP_CHAT" };
    const raw = await this.#request<ChatSpaceRaw>("spaces.setup", "/spaces:setup", {
      method: "POST",
      body: JSON.stringify({
        space,
        requestId,
        memberships: members.map(user => ({ member: { name: chatUserName(user), type: "HUMAN" } })),
      }),
      idempotent: true,
    });
    if (!raw.name) throw new Error("Google Chat returned a space with no resource name.");
    return `spaces/${chatSpaceId(raw.name)}`;
  }

  // ── Directory ─────────────────────────────────────────────────────

  /**
   * People in the connected user's Workspace directory whose name or email address starts with
   * `query`. Only domain profiles are searched, never contacts, so nobody outside the
   * organization is returned.
   */
  async searchDirectory(
    query: string,
    options: { pageToken?: string; pageSize?: number } = {},
  ): Promise<ChatPage<ChatPerson>> {
    const page = await this.#searchDirectory(query, options);
    return { ...page, items: page.items.map(entry => entry.person) };
  }

  /**
   * The directory profile with this email address, or null when the organization has none.
   * Throws when more profiles match than one page holds and none of those has it.
   */
  async findDirectoryPerson(email: string): Promise<ChatPerson | null> {
    const wanted = email.toLowerCase();
    // Google documents a prefix search but not its ordering, so a further page leaves absence unconfirmed.
    const { items, nextPageToken } = await this.#searchDirectory(email, { pageSize: 10 });
    const match = items.find(entry => entry.emails.some(address => address.toLowerCase() === wanted));
    if (match) return match.person;
    if (nextPageToken) {
      throw new Error(`Couldn't confirm that ${email} is in your organization's directory: too many ` +
        "profiles match it.");
    }
    return null;
  }

  async #searchDirectory(
    query: string,
    options: { pageToken?: string; pageSize?: number },
  ): Promise<ChatPage<DirectoryEntry>> {
    const params = new URLSearchParams({
      query,
      readMask: "names,emailAddresses",
      sources: "DIRECTORY_SOURCE_TYPE_DOMAIN_PROFILE",
      pageSize: String(options.pageSize ?? 50),
    });
    if (options.pageToken) params.set("pageToken", options.pageToken);
    const response = await this.#fetch(`${PEOPLE_API_BASE}/people:searchDirectoryPeople?${params}`,
      { headers: { Accept: "application/json" } });
    const body = await readGoogleJson<{ people?: DirectoryPersonRaw[]; nextPageToken?: string }>(response, {
      provider: "Google People", operation: "people.searchDirectoryPeople", maxBytes: 256 * 1024,
    });
    await this.checkAccess?.();
    return {
      items: (body.people ?? []).flatMap(raw => directoryEntryFromRaw(raw) ?? []),
      ...(body.nextPageToken ? { nextPageToken: body.nextPageToken } : {}),
    };
  }

  // ── Messages ──────────────────────────────────────────────────────

  async listMessages(
    spaceName: string,
    options: ChatListMessagesRequest = {},
  ): Promise<ChatPage<ChatMessageInfo>> {
    const spaceId = chatSpaceId(spaceName);
    if (options.threadName && chatThreadParts(options.threadName).spaceId !== spaceId) {
      throw new Error("That thread belongs to a different conversation.");
    }
    const params = new URLSearchParams({ pageSize: String(options.pageSize ?? 50) });
    const filter = chatMessagesListFilter(options);
    if (filter) params.set("filter", filter);
    params.set("orderBy", options.order === "newestFirst" ? "createTime DESC" : "createTime ASC");
    if (options.pageToken) params.set("pageToken", options.pageToken);
    const body = await this.#request<{ messages?: ChatMessageRaw[]; nextPageToken?: string }>(
      "messages.list", `/spaces/${spaceId}/messages?${params}`);
    return {
      items: (body.messages ?? [])
        .filter(message => message.privateMessageViewer === undefined && !isDeletedChatMessage(message))
        .map(chatMessageInfoFromRaw)
        .filter(message => message.spaceId === spaceName &&
          (!options.threadName || message.threadId === options.threadName) &&
          chatTimeInWindow(message.createdAt, options)),
      ...(body.nextPageToken ? { nextPageToken: body.nextPageToken } : {}),
    };
  }

  /** Google only searches `spaces/-`; the filter's `space.name` terms narrow it to a space. */
  async searchMessages(request: ChatSearchMessagesRequest): Promise<ChatPage<ChatMessageInfo>> {
    const body = await this.#request<{
      results?: { message?: ChatMessageRaw }[];
      nextPageToken?: string;
    }>("messages.search", "/spaces/-/messages:search", {
      method: "POST",
      // A search is a read; opting in lets a 429 or 5xx be retried like a GET.
      idempotent: true,
      body: JSON.stringify({
        filter: request.filter,
        pageSize: request.pageSize ?? 50,
        orderBy: "createTime desc",
        ...(request.pageToken ? { pageToken: request.pageToken } : {}),
      }),
    });
    return {
      items: (body.results ?? [])
        .map(result => result.message)
        .filter((message): message is ChatMessageRaw =>
          message !== undefined && message.privateMessageViewer === undefined &&
          !isDeletedChatMessage(message))
        .map(chatMessageInfoFromRaw),
      ...(body.nextPageToken ? { nextPageToken: body.nextPageToken } : {}),
    };
  }

  async getMessage(messageName: string): Promise<ChatMessageInfo> {
    return chatMessageInfoFromRaw(await this.getRawMessage(messageName));
  }

  /** The raw message, needed where attachment data references matter. */
  async getRawMessage(messageName: string): Promise<ChatMessageRaw> {
    const { spaceId, messageId } = chatMessageParts(messageName);
    const raw = await this.#request<ChatMessageRaw>(
      "messages.get", `/spaces/${spaceId}/messages/${messageId}`);
    if (raw.privateMessageViewer !== undefined) throw new PrivateChatMessageError();
    if (isDeletedChatMessage(raw)) throw new DeletedChatMessageError();
    return raw;
  }

  /**
   * A message the Chat app posted, as Chat stores it, read with the app's credentials: one
   * private to a person too, which the app may read back.
   */
  async getAppRawMessage(messageName: string): Promise<ChatMessageRaw> {
    const { spaceId, messageId } = chatMessageParts(messageName);
    return await this.#request<ChatMessageRaw>("messages.get", `/spaces/${spaceId}/messages/${messageId}`);
  }

  /**
   * Create a message as the connected user, or as the Chat app with `cardsV2` (only an app may
   * send cards), which `fallbackText` stands in for where cards can't be shown.
   *
   * `requestId` makes the write idempotent, so a retry after a lost response returns the message
   * the first attempt created rather than posting a second one. `messageId` names the message,
   * which can then be read by that name.
   */
  async createMessage(
    spaceName: string,
    message: Omit<ChatMessageWrite, "privateMessageViewer">,
    options: ChatMessageWriteOptions = {},
  ): Promise<ChatMessageInfo> {
    return chatMessageInfoFromRaw(await this.createRawMessage(spaceName, message, options));
  }

  /**
   * `createMessage`, answering with the message as Google returned it. Only a Chat app may set
   * `privateMessageViewer` (`users/{id}`), which shows the message to that person alone; such a
   * message has no `ChatMessageInfo`.
   */
  async createRawMessage(
    spaceName: string,
    message: ChatMessageWrite,
    options: ChatMessageWriteOptions = {},
  ): Promise<ChatMessageRaw> {
    if (message.text === undefined && message.cardsV2 === undefined && !message.attachments?.length) {
      throw new Error("A message needs text, cards, or attachments.");
    }
    const spaceId = chatSpaceId(spaceName);
    const params = new URLSearchParams();
    if (options.requestId) params.set("requestId", options.requestId);
    if (options.messageId) params.set("messageId", options.messageId);
    // Google documents this as named-space only, but a live DM reply threaded correctly.
    if (message.threadName !== undefined) {
      params.set("messageReplyOption", "REPLY_MESSAGE_OR_FAIL");
    }
    const query = params.toString();
    const body: Record<string, unknown> = {};
    // A message with only attachments sends no text at all; a Chat app card message sends cardsV2.
    if (message.text !== undefined && !(message.text === "" && message.attachments?.length && message.cardsV2 === undefined)) {
      body.text = message.text;
    }
    if (message.cardsV2 !== undefined) body.cardsV2 = message.cardsV2;
    if (message.fallbackText !== undefined) body.fallbackText = message.fallbackText;
    if (message.attachments?.length) {
      body.attachment = message.attachments.map(attachmentDataRef => ({ attachmentDataRef }));
    }
    if (message.threadName !== undefined) {
      const { spaceId: threadSpaceId, threadId } = chatThreadParts(message.threadName);
      if (threadSpaceId !== spaceId) {
        throw new Error("The thread named does not belong to this space.");
      }
      body.thread = { name: `spaces/${threadSpaceId}/threads/${threadId}` };
    }
    if (message.privateMessageViewer !== undefined) {
      body.privateMessageViewer = { name: message.privateMessageViewer };
    }
    return await this.#request<ChatMessageRaw>(
      "messages.create",
      `/spaces/${spaceId}/messages${query ? `?${query}` : ""}`,
      {
        method: "POST", body: JSON.stringify(body), idempotent: options.requestId !== undefined,
        ...(options.beforeSend ? { beforeSend: options.beforeSend } : {}),
      });
  }

  /** Returns the text as Chat stored it, in the `formattedText` form a later read compares against. */
  async updateMessageText(messageName: string, text: string): Promise<string> {
    const { spaceId, messageId } = chatMessageParts(messageName);
    const updated = await this.#request<ChatMessageRaw>(
      "messages.patch",
      `/spaces/${spaceId}/messages/${messageId}?updateMask=text`,
      { method: "PATCH", body: JSON.stringify({ text }), idempotent: true });
    // The plain `text` is no substitute: undo and queued edits compare this with `formattedText`.
    return updated.formattedText ?? (await this.getMessage(messageName)).formattedText;
  }

  /**
   * Replace a Chat app's message's cards, answering with the message as Google returned it. It
   * reads nothing back, so it also updates the app's private messages. `beforeSend` runs before
   * each attempt, which it refuses by throwing.
   */
  async updateRawMessageCards(messageName: string, cardsV2: ChatCardV2[],
    options: { beforeSend?: (afterUncertainAttempt: boolean) => Promise<void> } = {}): Promise<ChatMessageRaw> {
    const { spaceId, messageId } = chatMessageParts(messageName);
    return await this.#request<ChatMessageRaw>(
      "messages.patch",
      `/spaces/${spaceId}/messages/${messageId}?updateMask=cardsV2`,
      { method: "PATCH", body: JSON.stringify({ cardsV2 }), idempotent: true,
        ...(options.beforeSend ? { beforeSend: options.beforeSend } : {}) });
  }

  /** `beforeSend` runs before each attempt, which it refuses by throwing. */
  async deleteMessage(messageName: string, { beforeSend }: { beforeSend?: () => Promise<void> } = {}): Promise<void> {
    const { spaceId, messageId } = chatMessageParts(messageName);
    // Deleting one message again deletes nothing more, so a throttled or failed delete is retried;
    // one that took effect before its response was lost then finds it gone (404).
    await this.#request<void>("messages.delete", `/spaces/${spaceId}/messages/${messageId}`,
      { method: "DELETE", idempotent: true, ...(beforeSend ? { beforeSend } : {}) });
  }

  // ── Memberships ───────────────────────────────────────────────────

  async listMembers(
    spaceName: string,
    options: { pageToken?: string; pageSize?: number } = {},
  ): Promise<ChatPage<ChatMembership>> {
    const page = await this.listRawMembers(spaceName, options);
    return { ...page, items: page.items.flatMap(raw => chatMembershipFromRaw(raw) ?? []) };
  }

  /**
   * As listMembers(), as Google sends them. `filter` is Chat's membership filter; groups and
   * invitations are listed unless `showGroups` or `showInvited` is false.
   */
  async listRawMembers(
    spaceName: string,
    options: {
      pageToken?: string; pageSize?: number; filter?: string; showGroups?: boolean; showInvited?: boolean;
    } = {},
    refusals?: RefusalOptions,
  ): Promise<ChatPage<ChatMembershipRaw>> {
    const spaceId = chatSpaceId(spaceName);
    const params = new URLSearchParams({
      pageSize: String(options.pageSize ?? 100),
      showGroups: String(options.showGroups ?? true),
      showInvited: String(options.showInvited ?? true),
    });
    if (options.filter) params.set("filter", options.filter);
    if (options.pageToken) params.set("pageToken", options.pageToken);
    const body = await this.#request<{
      memberships?: ChatMembershipRaw[];
      nextPageToken?: string;
    }>("members.list", `/spaces/${spaceId}/members?${params}`, refusals);
    return {
      items: body.memberships ?? [],
      ...(body.nextPageToken ? { nextPageToken: body.nextPageToken } : {}),
    };
  }

  /**
   * Everyone a message in a direct message or group chat reaches: the `users/{user}` ids of its
   * people and Chat apps, the connected user's among them, and the `groups/{group}` name of any
   * Google Group.
   */
  async audienceIn(spaceName: string): Promise<Set<string>> {
    const audience = new Set<string>();
    let pageToken: string | undefined;
    do {
      const page = await this.listMembers(spaceName, pageToken ? { pageToken } : {});
      for (const membership of page.items) {
        if (membership.state === "notMember") continue;
        audience.add(membership.kind === "group" ? membership.groupId : membership.user.id);
      }
      pageToken = page.nextPageToken;
    } while (pageToken);
    return audience;
  }

  /** Returns null when the named user is not a member of the space or does not exist. */
  async getMembership(spaceName: string, user: string): Promise<ChatMembership | null> {
    const raw = await this.#rawMembership(spaceName, user);
    return raw && (chatMembershipFromRaw(raw) ?? null);
  }

  /**
   * Whether `user` has joined the conversation, as Google says explicitly: a membership in any
   * other state, or none stated, is no, as is none at all. Google refuses to say, with a 403,
   * where the conversation hides its member list (see isJoinedOwner()).
   */
  async isJoinedMember(spaceName: string, user: string): Promise<boolean> {
    return (await this.#rawMembership(spaceName, user))?.state === "JOINED";
  }

  /**
   * The membership of the Chat app this client's credentials belong to, which names the app's own
   * user (`member.name`), or null where Google shows none: the app is not in the conversation, or
   * it hides its member list. Answered only to a person's credentials, never to the app's own.
   */
  async getAppMembership(spaceName: string): Promise<ChatMembershipRaw | null> {
    try {
      return await this.#request<ChatMembershipRaw>("members.get", `/spaces/${chatSpaceId(spaceName)}/members/app`);
    } catch (error) {
      if (isChatNoAccessError(error)) return null;
      throw error;
    }
  }

  async #rawMembership(spaceName: string, user: string): Promise<ChatMembershipRaw | null> {
    const spaceId = chatSpaceId(spaceName);
    // A person's membership ID is their user ID.
    const member = chatUserName(user).slice("users/".length);
    try {
      return await this.#request<ChatMembershipRaw>(
        "members.get", `/spaces/${spaceId}/members/${encodeURIComponent(member)}`);
    } catch (error) {
      // 404 is "not a member".
      if (isChatUserNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * Profile names from the People API, keyed by `users/{user}`, for people Chat left unnamed.
   * Users whose profile the connected user cannot see are absent, as is everyone when the People
   * API refuses the request; network failures and malformed responses throw. At most 200 users.
   */
  async profileNames(users: readonly string[]): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    for (const [user, person] of await this.#profiles(users, "names")) {
      const name = peopleDisplayName(person.names);
      if (name) names.set(user, name);
    }
    return names;
  }

  /**
   * As profileNames(), with each person's primary email address too, where their profile shows one.
   * `retries: 1` asks once, with no transient retry.
   */
  async profileDetails(users: readonly string[], options: { retries?: number } = {},
  ): Promise<Map<string, { name?: string; email?: string }>> {
    const details = new Map<string, { name?: string; email?: string }>();
    for (const [user, person] of await this.#profiles(users, "names,emailAddresses", options)) {
      const name = peopleDisplayName(person.names);
      const [email] = peopleEmails(person.emailAddresses);
      if (name || email) details.set(user, { ...(name ? { name } : {}), ...(email ? { email } : {}) });
    }
    return details;
  }

  /** The People profiles of `users` (`users/{user}`) found, keyed by user (see profileNames()). */
  async #profiles(users: readonly string[], personFields: string, options: { retries?: number } = {},
  ): Promise<Map<string, PersonRaw>> {
    const byResource = new Map<string, string>(users.flatMap(user => {
      const id = /^users\/(\d{1,32})$/.exec(user)?.[1];
      return id ? [[`people/${id}`, user] as const] : [];
    }));
    const profiles = new Map<string, PersonRaw>();
    if (byResource.size === 0) return profiles;
    const params = new URLSearchParams({ personFields, sources: "READ_SOURCE_TYPE_PROFILE" });
    for (const resource of byResource.keys()) params.append("resourceNames", resource);
    const response = await this.#fetch(`${PEOPLE_API_BASE}/people:batchGet?${params}`,
      { ...(this.signal ? { signal: this.signal } : {}), headers: { Accept: "application/json" } }, options);
    if (!response.ok) {
      await response.body?.cancel();
      return profiles;
    }
    const body = await readGoogleJson<{ responses?: unknown } | null>(response, {
      provider: "Google People", operation: "people.batchGet", maxBytes: 256 * 1024,
    });
    await this.checkAccess?.();
    for (const entry of (Array.isArray(body?.responses) ? body.responses : []) as PersonResponseRaw[]) {
      // A profile linked to a contact can answer under a different resource name, so match each
      // response by the name that was requested.
      const user = byResource.get(String(entry?.requestedResourceName));
      if (user && entry?.person) profiles.set(user, entry.person);
    }
    return profiles;
  }

  // ── Reactions ─────────────────────────────────────────────────────

  async listReactions(
    messageName: string,
    options: { pageToken?: string; pageSize?: number; filter?: string } = {},
  ): Promise<ChatPage<ChatReaction>> {
    const { spaceId, messageId } = chatMessageParts(messageName);
    const params = new URLSearchParams({ pageSize: String(options.pageSize ?? 100) });
    if (options.filter) params.set("filter", options.filter);
    if (options.pageToken) params.set("pageToken", options.pageToken);
    const body = await this.#request<{ reactions?: ChatReactionRaw[]; nextPageToken?: string }>(
      "reactions.list", `/spaces/${spaceId}/messages/${messageId}/reactions?${params}`);
    return {
      items: (body.reactions ?? []).map(chatReactionFromRaw),
      ...(body.nextPageToken ? { nextPageToken: body.nextPageToken } : {}),
    };
  }

  async createReaction(messageName: string, emoji: string): Promise<ChatReaction> {
    const { spaceId, messageId } = chatMessageParts(messageName);
    return chatReactionFromRaw(await this.#request<ChatReactionRaw>(
      "reactions.create",
      `/spaces/${spaceId}/messages/${messageId}/reactions`,
      { method: "POST", body: JSON.stringify({ emoji: { unicode: validateChatEmoji(emoji) } }) }));
  }

  async deleteReaction(reactionName: string): Promise<void> {
    const { spaceId, messageId, reactionId } = chatReactionParts(reactionName);
    await this.#request<void>(
      "reactions.delete",
      `/spaces/${spaceId}/messages/${messageId}/reactions/${reactionId}`,
      { method: "DELETE" });
  }

  /** Find the connected user's own reaction with one emoji, so it can be removed. */
  async findOwnReaction(
    messageName: string,
    emoji: string,
    selfName: string,
  ): Promise<ChatReaction | undefined> {
    const filter =
      `emoji.unicode = "${validateChatEmoji(emoji)}" AND user.name = "${chatUserName(selfName)}"`;
    const page = await this.listReactions(messageName, { filter, pageSize: 10 });
    return page.items[0];
  }

  // ── Media ─────────────────────────────────────────────────────────

  /**
   * Upload one file to a conversation, returning the reference a message created there attaches
   * it by. Google is expected not to show an upload no message attaches (not yet confirmed against
   * a live conversation), so a retry after a lost response is treated as safe.
   */
  async uploadAttachment(
    spaceName: string,
    file: { filename: string; mimeType: string; content: Uint8Array },
    options: { beforeSend?: (afterUncertainAttempt: boolean) => Promise<void> } = {},
  ): Promise<ChatAttachmentDataRef> {
    const spaceId = chatSpaceId(spaceName);
    if (!MEDIA_TYPE_RE.test(file.mimeType)) throw new Error("Invalid attachment media type.");
    // A random boundary that happens to occur in the file would split it; at 122 random bits, it doesn't.
    const boundary = `chat-upload-${crypto.randomUUID()}`;
    const encoder = new TextEncoder();
    const head = encoder.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify({ filename: file.filename })}\r\n` +
      `--${boundary}\r\nContent-Type: ${file.mimeType}\r\n\r\n`);
    const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
    const body = new Uint8Array(head.byteLength + file.content.byteLength + tail.byteLength);
    body.set(head);
    body.set(file.content, head.byteLength);
    body.set(tail, head.byteLength + file.content.byteLength);
    const uploaded = await this.#request<{
      attachmentDataRef?: { resourceName?: unknown; attachmentUploadToken?: unknown };
    }>("media.upload", `/spaces/${spaceId}/attachments:upload?uploadType=multipart`, {
      method: "POST",
      headers: { "Content-Type": `multipart/related; boundary=${boundary}` },
      body,
      idempotent: true,
      base: CHAT_UPLOAD_BASE,
      ...(options.beforeSend ? { beforeSend: options.beforeSend } : {}),
    });
    const { resourceName, attachmentUploadToken } = uploaded.attachmentDataRef ?? {};
    const ref: ChatAttachmentDataRef = {
      ...(typeof resourceName === "string" && resourceName ? { resourceName } : {}),
      ...(typeof attachmentUploadToken === "string" && attachmentUploadToken ? { attachmentUploadToken } : {}),
    };
    if (!ref.resourceName && !ref.attachmentUploadToken) {
      throw new Error("Google Chat did not return a reference to the uploaded attachment.");
    }
    return ref;
  }

  /** Download one uploaded attachment's bytes. Drive-backed attachments are not downloadable. */
  async downloadAttachment(resourceName: string): Promise<ArrayBuffer> {
    if (!MEDIA_RESOURCE_RE.test(resourceName)) {
      throw new Error("Invalid Google Chat attachment resource name.");
    }
    const response = await this.#fetch(
      `${CHAT_API_BASE}/media/${resourceName.split("/").map(encodeURIComponent).join("/")}` +
        "?alt=media",
      {});
    if (!response.ok) await chatApiFailure("media.download", response);
    const declared = Number(response.headers.get("Content-Length") ?? "");
    if (Number.isFinite(declared) && declared > MAX_CHAT_DOWNLOAD_BYTES) {
      await response.body?.cancel();
      throw new Error(
        `Attachment exceeds the ${MAX_CHAT_DOWNLOAD_BYTES}-byte safe-read limit.`);
    }
    const reader = response.body?.getReader();
    if (!reader) return new ArrayBuffer(0);
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_CHAT_DOWNLOAD_BYTES) {
        await reader.cancel();
        throw new Error(`Attachment exceeds the ${MAX_CHAT_DOWNLOAD_BYTES}-byte safe-read limit.`);
      }
      chunks.push(value);
    }
    await this.checkAccess?.();
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes.buffer;
  }
}
