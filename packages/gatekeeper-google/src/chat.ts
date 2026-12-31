// Google Chat gatekeeper: user-authenticated access to the connected account's conversations.
//
// Three resource granularities share this Durable Object class, distinguished by `props.spaceId`
// and `props.threadId`:
//
//   - Whole account (`ChatSession`). Discovery and cross-space search, handing out narrower
//     space capabilities. Observers: strategy A — a Chat account spans direct messages and
//     unrelated conversations, so there is no baseline a collaborator could be verified against
//     and addObserver() always throws.
//   - One conversation (`ChatSpace`). Observers: strategy B — a collaborator may observe if
//     their own account can open the space.
//   - One thread (`ChatThread`). Observers: strategy B, as for its conversation — Google's
//     access control stops at the space, so that is what a collaborator is verified against.
//
// Every read reports what it depends on as subresources (see chatSubresourceId), which the
// Workshop checks through verifyObserverAccess(): on a whole-account binding, only the connected
// account itself; otherwise, the conversation it read or its member list when it read members.
// Google's access control stops at the space, so a thread, message, reaction or attachment is
// reported as its conversation. addObserver() keeps the checks above for the reads made before
// reads reported subresources.
//
// Everything reachable here is a user-authenticated call, except on a Chat bot connection (props
// `app`), whose writes post as the deployment's Chat app with its own credentials (see chat-app.ts)
// while its reads still use the connected user's token. There is no `chat.bot` scope on the
// user's grant, no administrator access, and no import mode; see chat-api.ts.
//
// Every read authorizes an observation before returning anything, and every write is queued as
// an action and only reaches Google from applyAction(). Reads meanwhile answer as though the
// queued writes had already landed; chat-state.ts owns that simulation.

import { DurableObject, RpcStub, RpcTarget, restore } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import {
  buildDescription, codeSpan, plainInline, sanitizeTitle, type ActionDescriptionBuilder,
} from "@gadgets/gatekeeper-kit/action-description";
import { ActionFileStore, type ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";
import { SingleFlight } from "@gadgets/gatekeeper-kit/single-flight";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import type {
  ActionDescription, ActionKind, ApprovalQueue, Gatekeeper, GatekeeperUserVerifier,
  ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  ChatApi, ChatApiError, ChatPage, DeletedChatMessageError, MAX_CHAT_ATTACHMENT_BYTES, MAX_CHAT_MESSAGE_BYTES,
  isChatMessageGone, isJoinedOwner, spaceSupportsThreads,
  isChatNoAccessError, chatAttachmentInfoFromRaw, chatAttachmentMediaName, chatMessageInfoFromRaw, chatMessageParts,
  chatSpaceInfoFromRaw, chatMessagesSearchFilter, normalizeChatAttachments,
  chatSpaceId, chatSpaceNameFromIdOrUrl, chatThreadParts, chatUserName, validateChatEmoji,
  validateChatSpaceId, validateChatThreadId, validateChatWindow, type ChatSpaceRaw,
} from "./chat-api";
import { botReplyCard, requireCardFits, validatePostOptions } from "./chat-app-cards";
import { chatAppConfigured, chatAppName, chatAppTokens, type ChatAppEnv } from "./chat-app";
import { GOOGLE_CHAT_APP_SPACE_RESOURCE } from "./resources";
import {
  ChatAction, ChatNewConversation, ChatQueuedAttachment, ChatSendMessageAction, PendingChatAction, chatActionSpaceName,
  overlayMessage, overlayMessageList, overlayReactions, pendingMessageActionId,
  pendingMessageInfo, pendingSpaceName, pendingSpaceRequestId, pendingThreadActionId, sendCard,
} from "./chat-state";
import type {
  Cursor, ChatAttachment, ChatAttachmentInfo, ChatAttachmentInput,
  ChatListMessagesOptions, ChatListSpacesOptions,
  ChatMembership, ChatMessage, ChatMessageEntry, ChatMessageInfo,
  ChatMessageSearch, ChatPerson, ChatPostOptions, ChatReaction, ChatSendOptions, ChatSession,
  ChatSpaceMessageSearch, ChatSpace, ChatSpaceEntry, ChatSpaceInfo, ChatSubscribeOptions, ChatUser,
  ChatThread, ChatThreadEntry, ChatThreadInfo, ChatWindow,
} from "./chat-types";
import type { ChatAttachmentDataRef } from "./chat-api";
import {
  ANOTHER_OWNER, CREDENTIALS_CHANGED, HOOKS_NOT_CONFIGURED, type ChatAppQuestion, type ChatHookDelivery,
  type ChatHookMessage, type ChatHookParams, type ChatListenerDelivery,
  type ChatHookDriver, type ChatMessageHookTarget,
} from "./chat-hooks";
import { chatHooksConfigured, type PushHooksEnv } from "./pubsub-push";
import { getGoogleAccountProfile } from "./google-api";
import { AccessTokenCache, type AccessTokenRequest, untilAborted } from "./auth-retry";
import { CursorPager, CursorPagerOptions } from "./cursor";
import { ApprovalQueueRpcTarget, RpcCursor, SharedApprovalQueue } from "./shared-approval-queue";
import { verifyGoogleSubresourceAccess, type GoogleVerifierApi } from "./google-verifier-types";
import CHAT_TYPES_CODE from "./chat-types.txt";
import { chatBotSlug, describeConversation, needsDescription, participantNames } from "./chat-names";
import { obsContext } from "./observability";

const logger = obsContext.createLogger({ component: "gatekeeper.google.chat", vendorId: "google" });

type Env = Cloudflare.Env & PushHooksEnv & ChatAppEnv;

export type GoogleChatGatekeeperImplProps = {
  userObjectId: string;
  /** Present for a single-conversation or single-thread binding; absent for a whole-account binding. */
  spaceId?: string;
  /** Present, with `spaceId`, for a single-thread binding. */
  threadId?: string;
  /**
   * Present for a Chat app binding, always with `spaceId`: the conversation's messages to the app
   * that address this gadget reach its hook, and its posts are the app's, signed `displayName`.
   * `allowedAskers` (`users/{id}`), when set, are the only people besides the connected user whose
   * messages reach it; it has no effect in the user's direct message with the app. With `listenAll`,
   * which a direct message refuses, every message those people write reaches it, not just those to
   * the app.
   */
  app?: { displayName: string; allowedAskers?: readonly string[]; listenAll?: true };
};

/** The namespace of the subresource IDs Chat reads report. */
export const CHAT_SUBRESOURCE_NAMESPACE = "chat";

/**
 * What a Chat read can depend on (see chatSubresourceId): a conversation, whose threads, messages,
 * reactions and attachments Google shows whoever can open it; its member list, which a space can
 * show its managers alone; or the connected account, which only that same Google account can read.
 */
export type ChatSubresource =
  | { kind: "chatSpace"; spaceName: string }
  | { kind: "chatSpaceMembers"; spaceName: string }
  | { kind: "chatUser"; subject: string };

/**
 * The subresource ID a read reports for what it depends on: `chat/space/<spaceId>` for a
 * conversation, `chat/spaceMembers/<spaceId>` for its member list, and `chat/user/<sub>` for the
 * connected account, named by its Google account's stable subject.
 */
function chatSubresourceId(resource: ChatSubresource): string {
  const fragment = resource.kind === "chatUser"
    ? { name: "user", id: resource.subject }
    : { name: resource.kind === "chatSpace" ? "space" : "spaceMembers", id: chatSpaceId(resource.spaceName) };
  return formatSubresourceId({ namespace: CHAT_SUBRESOURCE_NAMESPACE, fragments: [fragment] });
}

/** What a {@link chatSubresourceId} ID names; throws for any other ID. */
export function parseChatSubresource(id: string): ChatSubresource {
  const { namespace, fragments } = parseSubresourceId(id);
  if (namespace === CHAT_SUBRESOURCE_NAMESPACE && fragments.length === 1) {
    const [{ name, id: value }] = fragments;
    if (name === "user") return { kind: "chatUser", subject: value };
    if (name === "space") return { kind: "chatSpace", spaceName: `spaces/${validateChatSpaceId(value)}` };
    if (name === "spaceMembers") {
      return { kind: "chatSpaceMembers", spaceName: `spaces/${validateChatSpaceId(value)}` };
    }
  }
  throw new Error("Not a Google Chat subresource ID.");
}

const SEND_MESSAGE_ACTION: ActionKind = { tag: "chatSendMessage", label: "Send Chat messages" };
const START_CONVERSATION_ACTION: ActionKind = {
  tag: "chatStartConversation", label: "Start Chat conversations",
};
const EDIT_MESSAGE_ACTION: ActionKind = { tag: "chatEditMessage", label: "Edit Chat messages" };
const REACTION_ACTION: ActionKind = { tag: "chatReaction", label: "Chat reactions" };
/**
 * A Chat bot connection's sends, as the Chat app. Replies are their own kind, so trusting a
 * gadget's answers does not also trust it to start new top-level posts.
 */
const APP_REPLY_ACTION: ActionKind = { tag: "chatAppReply", label: "Reply in Chat as the Cloudflare OS app" };
const APP_POST_ACTION: ActionKind = { tag: "chatAppPost", label: "Post in Chat as the Cloudflare OS app" };
const GRANT_LOST = "Google no longer lets this connection act for the person who connected this gadget.";
/**
 * How long loading a token waits for its credentials and for Google to name their account, and how
 * long Google is asked whether that account is in a conversation.
 */
const PROFILE_TIMEOUT_MS = 10_000;

/**
 * The kinds a user may opt into auto-approving. Starting a conversation is its own kind, so
 * replying where the user already talks can be trusted without trusting cold outreach.
 */
const AUTO_APPROVABLE_ACTIONS: ActionKind[] = [
  SEND_MESSAGE_ACTION, START_CONVERSATION_ACTION, EDIT_MESSAGE_ACTION, REACTION_ACTION,
];

/** What an applied action needs in order to be undone. */
type ChatRevertInfo =
  | { type: "none" }
  | { type: "sentMessage"; messageName: string }
  | { type: "updatedMessage"; messageName: string; previousText: string; text: string }
  | { type: "addedReaction"; reactionName: string }
  | { type: "removedReaction"; messageName: string; emoji: string };

type RevertResult = void | { message?: string; canRetry?: boolean; restart?: boolean };

function previewText(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > maxLength ? `${collapsed.slice(0, maxLength)}…` : collapsed;
}

/** How a conversation is named in approval and observation text. */
function spaceLabel(info: ChatSpaceInfo): string {
  if (info.peer) return `a direct message with ${userLabel(info.peer)} (${info.id})`;
  if (info.name) return `"${plainInline(info.name)}" (${info.id})`;
  return info.type === "directMessage"
    ? `a direct message (${info.id})`
    : `an unnamed conversation (${info.id})`;
}

function userLabel(user: ChatUser | undefined): string {
  return user?.name ? plainInline(user.name) : user?.id ?? "an unknown user";
}

/**
 * Who a Chat bot connection of `selfId`'s limited to `allowedAskers` lets prompt its gadget: "you and
 * 2 people you chose". The owner, always allowed, is never counted among them.
 */
function appAskers(allowedAskers: readonly string[], selfId: string): string {
  const count = allowedAskers.filter(id => id !== selfId).length;
  return count === 0 ? "you" : `you and ${count} ${count === 1 ? "person" : "people"} you chose`;
}

// ── Storage ─────────────────────────────────────────────────────────

/** A write refused before anything was sent, so it shows that nothing landed. */
class UnsentWriteError extends Error {}

/** The stored files an action holds. */
const attachmentFiles = (action: ChatAction): ActionFileReference[] =>
  action.type === "sendMessage" ? (action.attachments ?? []).map(attachment => attachment.file) : [];

/** Most attachment bytes the queued sends of one connection may hold at once. */
const MAX_PENDING_ATTACHMENT_BYTES = 50 * 1024 * 1024;
/**
 * How long a stored attachment no queued send names survives: one being captured has no send to
 * name it until the capture finishes.
 */
const ATTACHMENT_GRACE_MS = 60 * 60 * 1000;
/** Queued actions read at once when scanning the queue, each at most about 32 KB. */
const ACTION_SCAN_PAGE = 100;

class ChatStore {
  #kv: DurableObjectStorage["kv"];
  #files: ActionFileStore;

  constructor(storage: DurableObjectStorage) {
    this.#kv = storage.kv;
    this.#files = new ActionFileStore(storage, {
      filePrefix: "chat:attachment:",
      allocationPrefix: "chat:attachmentAllocation:",
      maxFileBytes: MAX_CHAT_ATTACHMENT_BYTES,
      maxTotalBytes: MAX_PENDING_ATTACHMENT_BYTES,
    });
  }

  /**
   * Keep exact copies of a send's files until it is applied or rejected, first clearing any left
   * behind by a send that never finished queueing. All are kept, or none.
   */
  async captureAttachments(inputs: readonly ChatAttachmentInput[]): Promise<ChatQueuedAttachment[]> {
    if (inputs.length === 0) return [];
    // Keep only file handles and sizes: the queue can hold many large text sends.
    const referenced = new Set<string>();
    let keptBytes = 0;
    const unconfirmed: Array<{ id: number; since: number; files: ActionFileReference[] }> = [];
    const stale = Date.now() - ATTACHMENT_GRACE_MS;
    for (const { id, action } of this.#scan()) {
      const files = attachmentFiles(action);
      if (files.length === 0) continue;
      const since = this.#kv.get<number>(`chat:unsubmitted:${id}`);
      if (since !== undefined && since <= stale) unconfirmed.push({ id, since, files });
      for (const file of files) {
        referenced.add(file.handle);
        keptBytes += file.size;
      }
    }
    this.#files.pruneUnreferenced(referenced, stale);
    // A send whose submission was cut off before the approval queue took it can never be applied or
    // rejected, but one whose reply was lost after the queue took it is still pending there, and no
    // read can tell the two apart. So their files are kept like any other's until they would crowd
    // out this send's, and then the oldest go first. Applying such a send afterwards says why it can't.
    const needed = inputs.reduce((total, { content }) => total + content.byteLength, 0);
    for (const { id, files } of unconfirmed.toSorted((left, right) => left.since - right.since)) {
      if (keptBytes + needed <= MAX_PENDING_ATTACHMENT_BYTES) break;
      for (const file of files) {
        this.#files.delete(file);
        keptBytes -= file.size;
      }
      this.#kv.put(`chat:filesReleased:${id}`, true);
    }
    const captured: ChatQueuedAttachment[] = [];
    try {
      for (const { filename, mimeType, content } of inputs) {
        captured.push({ filename, mimeType, file: await this.#files.capture(new Uint8Array(content)) });
      }
    } catch (error) {
      for (const { file } of captured) this.#files.delete(file);
      throw error;
    }
    return captured;
  }

  readAttachment(file: ActionFileReference): Promise<Uint8Array> {
    return this.#files.read(file);
  }

  /** Whether this send's files were let go to make room, its submission never confirmed. */
  filesReleased(id: number): boolean {
    return this.#kv.get(`chat:filesReleased:${id}`) !== undefined;
  }

  submit(action: ChatAction): number {
    const id = this.#kv.get<number>("chat:nextActionId") ?? 1;
    try {
      this.#kv.put(`chat:action:${id}`, action);
      // Until the approval queue takes it: one interrupted before then is known only here.
      this.#kv.put(`chat:unsubmitted:${id}`, Date.now());
    } catch (error) {
      // Nothing names the files now, so they would hold the connection's quota until a sweep.
      for (const file of attachmentFiles(action)) this.#files.delete(file);
      throw error;
    }
    this.#kv.put("chat:nextActionId", id + 1);
    return id;
  }

  /** The approval queue has this action, as its taking it or asking about it shows. */
  markSubmitted(id: number): void {
    this.#kv.delete(`chat:unsubmitted:${id}`);
  }

  get(id: number): ChatAction | undefined {
    const action = this.#kv.get<ChatAction>(`chat:action:${id}`);
    return action && this.#resolved(action);
  }

  list(): PendingChatAction[] {
    return [...this.#kv.list<ChatAction>({ prefix: "chat:action:" })]
      .map(([key, action]) => ({ id: Number(key.slice("chat:action:".length)), action: this.#resolved(action) }))
      .toSorted((left, right) => left.id - right.id);
  }

  /** Every queued action, unresolved and not in id order, read a page at a time. */
  *#scan(): Generator<PendingChatAction> {
    let startAfter: string | undefined;
    for (let read = ACTION_SCAN_PAGE; read === ACTION_SCAN_PAGE;) {
      read = 0;
      for (const [key, action] of this.#kv.list<ChatAction>({
        prefix: "chat:action:", limit: ACTION_SCAN_PAGE, ...(startAfter !== undefined ? { startAfter } : {}),
      })) {
        startAfter = key;
        read++;
        yield { id: Number(key.slice("chat:action:".length)), action };
      }
    }
  }

  /**
   * Whether an action queued after `id` affects the same conversation. Unlike `listForSpace`, it
   * stops at the first, never holding the whole queue: rejecting a send must reach its files.
   */
  hasLaterInSpace(id: number, spaceName: string): boolean {
    for (const entry of this.#scan()) {
      if (entry.id > id && this.#inSpace(this.#resolved(entry.action), spaceName)) return true;
    }
    return false;
  }

  /** An action queued under the temporary name of a conversation a send created now names it. */
  #resolved(action: ChatAction): ChatAction {
    if (!("spaceName" in action) || action.spaceName === undefined) return action;
    const requestId = pendingSpaceRequestId(action.spaceName);
    const spaceName = requestId === undefined ? undefined : this.#kv.get<string>(`chat:conversation:${requestId}`);
    return spaceName === undefined ? action : { ...action, spaceName };
  }

  /** Pending actions affecting one conversation, which is all a space capability may simulate. */
  listForSpace(spaceName: string): PendingChatAction[] {
    return this.list().filter(({ action }) => this.#inSpace(action, spaceName))
      .map(entry => {
        const { action } = entry;
        if (action.type === "sendMessage" && action.threadName) {
          return { ...entry, action: { ...action, threadName: this.threadName(action.threadName) } };
        }
        if (action.type === "updateMessage") {
          const id = pendingMessageActionId(action.messageName);
          const messageName = id === undefined ? action.messageName
            : this.sentMessage(id) ?? action.messageName;
          return { ...entry, action: { ...action, messageName } };
        }
        return entry;
      });
  }

  /** Whether a resolved action affects this conversation; a reply to a rejected pending root doesn't. */
  #inSpace(action: ChatAction, spaceName: string): boolean {
    if (chatActionSpaceName(action) !== spaceName) return false;
    if (action.type === "sendMessage" && action.threadName) {
      const root = pendingThreadActionId(this.threadName(action.threadName));
      if (root !== undefined && this.get(root)?.type !== "sendMessage") return false;
    }
    return true;
  }

  /** Forget an action once it is applied, rejected or refused, and the files it was to attach. */
  remove(id: number): void {
    const action = this.#kv.get<ChatAction>(`chat:action:${id}`);
    for (const file of action ? attachmentFiles(action) : []) this.#files.delete(file);
    this.#kv.delete(`chat:action:${id}`);
    this.#kv.delete(`chat:filesReleased:${id}`);
    this.markSubmitted(id);
    this.clearAttempt(id);
  }

  clearAttempt(id: number): void {
    this.#kv.delete(`chat:attempted:${id}`);
  }

  /**
   * Run one write to Google, first marking the action uncertain so a retry looks for what an
   * earlier attempt may have written. A definitive refusal of the first write proves nothing
   * landed, so it clears.
   */
  async attemptWrite<T>(id: number, write: () => Promise<T>): Promise<T> {
    const first = !this.wasAttempted(id);
    this.#kv.put(`chat:attempted:${id}`, true);
    try {
      return await write();
    } catch (error) {
      // 408 and 429 leave the outcome open, and a later refusal says nothing about whether an
      // earlier attempt landed: a send has no read that could tell. That holds for an earlier
      // attempt within this write too, which the client retried after an unknown outcome.
      if (first && (error instanceof UnsentWriteError || (error instanceof ChatApiError &&
          !error.afterUncertainAttempt && error.status >= 400 && error.status < 500 &&
          error.status !== 408 && error.status !== 429))) {
        this.clearAttempt(id);
      }
      throw error;
    }
  }

  wasAttempted(id: number): boolean {
    return this.#kv.get(`chat:attempted:${id}`) !== undefined;
  }

  /** Remember a send denied after an attempt, which Google may still have posted. */
  markWithdrawnAttempt(id: number): void {
    this.#kv.put(`chat:withdrawnAttempt:${id}`, true);
    // Action ids count up, so the lowest are the oldest.
    const ids = [...this.#kv.list({ prefix: "chat:withdrawnAttempt:" })]
      .map(([key]) => Number(key.slice("chat:withdrawnAttempt:".length)))
      .toSorted((a, b) => a - b);
    for (const old of ids.slice(0, Math.max(0, ids.length - MAX_WITHDRAWN_ATTEMPTS))) {
      this.#kv.delete(`chat:withdrawnAttempt:${old}`);
    }
  }

  wasWithdrawnAttempt(id: number): boolean {
    return this.#kv.get(`chat:withdrawnAttempt:${id}`) !== undefined;
  }

  /** Later edits queued against `from` now expect `to`, the form Chat stored it in. */
  rebaseEdits(spaceName: string, messageName: string, from: string, to: string): void {
    if (from === to) return;
    for (const { id, action } of this.listForSpace(spaceName)) {
      if (action.type === "updateMessage" && action.messageName === messageName && action.previousText === from) {
        this.#kv.put(`chat:action:${id}`, { ...this.get(id), previousText: to });
      }
    }
  }

  setRevert(id: number, info: ChatRevertInfo): void {
    this.#kv.put(`chat:revert:${id}`, info);
  }

  getRevert(id: number): ChatRevertInfo | undefined {
    return this.#kv.get<ChatRevertInfo>(`chat:revert:${id}`);
  }

  clearRevert(id: number): void {
    this.#kv.delete(`chat:revert:${id}`);
  }

  /** Remember what a queued send became, so its capability keeps working once committed. */
  setSentMessage(actionId: number, message: ChatMessageInfo): void {
    this.#kv.put(`chat:sent:${actionId}`, message.id);
    if (message.threadId) this.#kv.put(`chat:thread:${actionId}`, message.threadId);
  }

  sentMessage(actionId: number): string | undefined {
    return this.#kv.get<string>(`chat:sent:${actionId}`);
  }

  /** A temporary thread reference continues to identify its thread after the root is sent. */
  threadName(name: string): string {
    const id = pendingThreadActionId(name);
    return id === undefined ? name : this.#kv.get<string>(`chat:thread:${id}`) ?? name;
  }

  /**
   * Remember the conversation a send created, so the temporary name keyed by its setup `requestId`
   * resolves to it, and later sends to the same `people` (everyone else in it, by sorted id) reuse
   * it rather than its setup.
   */
  setConversation(requestId: string, people: string, spaceName: string): void {
    this.#kv.put(`chat:conversation:${requestId}`, spaceName);
    this.#kv.put(`chat:with:${people}`, spaceName);
    this.settleSetupWith(people);
  }

  /** The conversation an earlier send set up with these `people`, which Google's lookup may not see yet. */
  conversationWith(people: string): string | undefined {
    return this.#kv.get<string>(`chat:with:${people}`);
  }

  forgetConversationWith(people: string): void {
    this.#kv.delete(`chat:with:${people}`);
  }

  /**
   * The request of a setup with these `people` whose outcome is unknown, or else `requestId`,
   * claimed in its place: another send replays it rather than setting up a second group chat.
   */
  setupRequestWith(people: string, requestId: string): string {
    const claimed = this.#kv.get<string>(`chat:setup:${people}`);
    if (claimed !== undefined) return claimed;
    this.#kv.put(`chat:setup:${people}`, requestId);
    return requestId;
  }

  settleSetupWith(people: string): void {
    this.#kv.delete(`chat:setup:${people}`);
  }
}

// ── Shared capability plumbing ──────────────────────────────────────

/** What every Chat capability needs, whatever granularity it came from. */
type ChatContext = {
  api: ChatApi;
  queue: SharedApprovalQueue;
  store: ChatStore;
  self: ChatUser;
  /** Set for a single-conversation binding: the only space any capability may reach. */
  readonly boundSpace?: string;
  /** Immutable thread boundary inherited by every capability descended from a thread. */
  readonly boundThread?: string;
  /** Bind a hook on new messages in a conversation, or in one of its threads. */
  subscribe(spaceName: string, threadName: string | undefined, hook: RpcStub<ChatMessageHookTarget>,
            options: ChatSubscribeOptions): Promise<void>;
  /**
   * Set on a Chat bot connection, whose writes go through `api` as the Chat app, each message a
   * card headed by `displayName` and, when known, `ownerName`; people @mention it as `appName`.
   * Reads still use the connected user's `ChatContext.api`. `queued` tells the conversation's
   * driver, best effort, that the post `actionId` was queued for approval (see
   * ChatHookDriver.queued()). `listenAll` is set when its hook receives every message in a room
   * rather than only @mentions.
   */
  readonly app?: {
    api: ChatApi; appName: string; displayName: string; ownerName?: string; connectionId: string; credentialsId?: string;
    readonly listenAll: boolean;
    /** Refuses once the connected user's credentials were replaced, or no longer grant the connection. */
    checkAccess(): Promise<void>;
    queued(spaceName: string, threadName: string | undefined, queuedAt: number, messageId: string | undefined,
           actionId: number): Promise<void>;
  };
};

type ChatScope = Pick<ChatContext, "store" | "boundSpace" | "boundThread">;

function requireInScope(ctx: Pick<ChatContext, "boundSpace">, spaceName: string): string {
  if (ctx.boundSpace !== undefined && spaceName !== ctx.boundSpace) {
    throw new Error("This capability only covers one Google Chat conversation.");
  }
  return spaceName;
}

function requireThreadInScope(ctx: ChatScope, threadName: string | undefined): void {
  if (ctx.boundThread !== undefined && (threadName === undefined ||
      ctx.store.threadName(threadName) !== ctx.store.threadName(ctx.boundThread))) {
    throw new Error("This capability only covers one Google Chat thread.");
  }
}

function requireMessageInScope(ctx: ChatScope, info: ChatMessageInfo): void {
  requireInScope(ctx, info.spaceId);
  requireThreadInScope(ctx, info.threadId);
}

/**
 * Authorize a read, reporting as subresources what it depends on (see chatSubresourceId). Every
 * read authorizes through here, which makes them required: addObserver() covers only the reads
 * made before reads reported them.
 */
async function observe(
  ctx: ChatContext, title: string, description: string, subresources: string[],
): Promise<void> {
  await ctx.queue.authorizeObservation({ title, description, subresources });
  // A Chat bot connection's read is handed over only while its grant still holds, after however
  // long authorization took.
  await ctx.app?.checkAccess();
}

/**
 * The subresource IDs of the conversations a read depends on, each once. A conversation a queued
 * send has yet to create is left out: it holds only what the caller wrote.
 */
function spaceSubresources(spaceNames: Iterable<string | undefined>): string[] {
  const ids = new Set<string>();
  for (const spaceName of spaceNames) {
    if (spaceName === undefined || pendingSpaceRequestId(spaceName) !== undefined) continue;
    ids.add(chatSubresourceId({ kind: "chatSpace", spaceName }));
  }
  return [...ids];
}

/** The connected account's subresource ID. Its Chat user ID names its Google account subject. */
function chatAccountSubresource(self: ChatUser): string {
  return chatSubresourceId({ kind: "chatUser", subject: self.id.slice("users/".length) });
}

/** Queue one action for approval, dropping the local record if the queue refuses it. */
async function submitChatAction(
  ctx: ChatContext,
  action: ChatAction,
  description: ActionDescription,
): Promise<number> {
  const actionId = ctx.store.submit(action);
  try {
    await ctx.queue.submitAction(actionId, description);
    ctx.store.markSubmitted(actionId);
    return actionId;
  } catch (error) {
    ctx.store.remove(actionId);
    throw error;
  }
}

/** Manual approval can run out of order, and an older change applied later would undo this one. */
function requireOldestChange(
  store: ChatStore, actionId: number, action: ChatAction, conflicts: (other: ChatAction) => boolean,
): void {
  const first = store.listForSpace(chatActionSpaceName(action)).find(entry => conflicts(entry.action));
  if (first?.id !== actionId) throw new Error("Apply the earlier queued change to this message first.");
}

/** Base class for every Chat capability: the shared context plus one approval-queue reference. */
class ChatRpcTarget extends ApprovalQueueRpcTarget {
  protected readonly ctx: ChatContext;

  constructor(ctx: ChatContext) {
    super(ctx.queue);
    this.ctx = ctx;
  }
}

function chatCursor<Item, Entry>(
  ctx: ChatContext,
  options: Omit<CursorPagerOptions<Item, Entry>, "provider">,
): Cursor<Entry> {
  return new RpcCursor(new CursorPager({ provider: "Google Chat", ...options }), ctx.queue);
}

type FetchPage<Item> = (pageToken: string | undefined) => Promise<ChatPage<Item>>;

/**
 * A cursor of messages, each paired with a capability that is disposed if its page is refused.
 * Each page reports `spaceName`, the conversation the cursor reads when it reads one, and the
 * conversation of every message on it.
 */
function messageCursor(
  ctx: ChatContext,
  fetchPage: FetchPage<ChatMessageInfo>,
  title: string,
  describe: (count: number) => string,
  spaceName?: string,
): Cursor<ChatMessageEntry> {
  return chatCursor(ctx, {
    fetchPage,
    buildEntries: async items => {
      for (const info of items) requireMessageInScope(ctx, info);
      return items.map(info => ({ info, message: new ChatMessageImpl(ctx, info.id) }));
    },
    authorize: entries => observe(ctx, title, describe(entries.length),
      spaceSubresources([spaceName, ...entries.map(entry => entry.info.spaceId)])),
    disposeEntries: entries => {
      for (const entry of entries) (entry.message as ChatMessageImpl)[Symbol.dispose]();
    },
  });
}

/**
 * Provider-backed search, within `spaceName` when given: overlaying pending edits after Google
 * filtered would return non-matches.
 */
function searchCursor(
  ctx: ChatContext, filter: string, spaceName?: string,
): Cursor<ChatMessageEntry> {
  return messageCursor(
    ctx,
    pageToken => ctx.api.searchMessages({ filter, ...(pageToken ? { pageToken } : {}) }),
    "Search Google Chat messages",
    count => `Read ${count} message(s) matching a search across ` +
      `${spaceName ?? "the conversations this account can see"}.`,
    spaceName);
}

async function currentUser(ctx: ChatContext): Promise<ChatUser> {
  await observe(
    ctx,
    "Read the connected Google Chat identity",
    "Read the connected account's own Chat user name and display name.",
    // Nothing restricts the account's own identity beyond the capability it is read through.
    spaceSubresources([ctx.boundSpace]));
  return ctx.self;
}

/** A cursor of conversations, each paired with a capability disposed if its page is refused. */
function spaceCursor(
  ctx: ChatContext,
  fetchPage: FetchPage<ChatSpaceInfo>,
  title: string,
): Cursor<ChatSpaceEntry> {
  return chatCursor(ctx, {
    fetchPage,
    buildEntries: async items => items.map(info => ({ info, space: new ChatSpaceImpl(ctx, info.id) })),
    authorize: entries => observe(
      ctx, title,
      `Read the names and metadata of ${entries.length} conversation(s) this account can see.`,
      spaceSubresources(entries.map(entry => entry.info.id))),
    disposeEntries: entries => {
      for (const entry of entries) (entry.space as ChatSpaceImpl)[Symbol.dispose]();
    },
  });
}

/**
 * Where a message name currently points.
 *
 * A capability returned by `post` starts out naming a queued message; once that message
 * has been committed, the recorded provider name takes over, so the same capability keeps working
 * without the caller having to look the message up again.
 */
function resolveMessage(
  ctx: Pick<ChatContext, "store">,
  name: string,
): { committed: string } | { queued: number; action: ChatSendMessageAction } {
  const queued = pendingMessageActionId(name);
  if (queued === undefined) return { committed: name };
  const sent = ctx.store.sentMessage(queued);
  if (sent !== undefined) return { committed: sent };
  const action = ctx.store.get(queued);
  if (action?.type !== "sendMessage") {
    throw new Error(ctx.store.wasWithdrawnAttempt(queued)
      ? `This message was denied, ${WITHDRAWN_ATTEMPT}`
      : "This message was never created.");
  }
  if (action.threadName) resolveThread(ctx, action.threadName);
  return { queued, action };
}

/** The conversation a message name belongs to, validating the name along the way. */
function messageSpaceName(ctx: ChatContext, name: string): string {
  const target = resolveMessage(ctx, name);
  return "committed" in target
    ? `spaces/${chatMessageParts(target.committed).spaceId}`
    : target.action.spaceName;
}

/** Resolve a thread within the originating binding, including a root still waiting to send. */
function resolveThread(ctx: ChatScope, name: string) {
  name = ctx.store.threadName(name);
  requireThreadInScope(ctx, name);
  const id = pendingThreadActionId(name);
  if (id !== undefined) {
    const action = ctx.store.get(id);
    if (action?.type !== "sendMessage" || !action.startsThread) {
      throw new Error(ctx.store.wasWithdrawnAttempt(id)
        ? `This thread's first message was denied, ${WITHDRAWN_ATTEMPT} Reject anything queued in it.`
        : "This thread's first message was rejected, so the thread doesn't exist. Reject anything queued in it.");
    }
    return { name, spaceName: requireInScope(ctx, action.spaceName), pending: true };
  }
  const spaceName = requireInScope(ctx, `spaces/${chatThreadParts(name).spaceId}`);
  return { name, spaceName, pending: false };
}

type HistoryOptions = ChatWindow & { order: "newestFirst" | "oldestFirst" };

/** One history implementation for both space and thread capabilities. */
function messagePages(
  ctx: ChatContext, spaceName: string, options: HistoryOptions, threadName?: string,
): FetchPage<ChatMessageInfo> {
  threadName ??= ctx.boundThread;
  // Copy only public fields; a caller cannot inject a provider thread filter through extra keys.
  const window = { since: options.since, before: options.before, order: options.order };
  validateChatWindow(window);
  return async pageToken => {
    const thread = threadName === undefined ? undefined : resolveThread(ctx, threadName);
    const page: ChatPage<ChatMessageInfo> = thread?.pending ? { items: [] }
      : await ctx.api.listMessages(spaceName, { ...window, threadName: thread?.name, pageToken });
    return {
      ...page,
      // Re-read on each page/retry: an applied or rejected action must not leave a ghost behind.
      items: overlayMessageList(page.items, ctx.store.listForSpace(spaceName), {
        spaceName, self: ctx.self, options: window, threadName: thread?.name,
        first: pageToken === undefined, exhausted: page.nextPageToken === undefined,
      }),
    };
  };
}

/** Read one visible page without scanning the thread to enrich metadata or locate its root. */
async function readThreadPage(
  ctx: ChatContext, name: string,
  metadata = false,
): Promise<ChatMessageInfo[] | null> {
  const thread = resolveThread(ctx, name);
  const pager = new CursorPager({
    provider: "Google Chat",
    fetchPage: messagePages(ctx, thread.spaceName, { order: metadata ? "newestFirst" : "oldestFirst" }, name),
    buildEntries: async items => items,
    authorize: () => observe(ctx,
      metadata ? "Read Google Chat thread metadata" : "Open a Google Chat thread",
      metadata ? `Read the newest and first messages of ${name}.` : `Read a page of messages in ${name}.`,
      spaceSubresources([thread.spaceName])),
  });
  const page = await pager.next();
  if (page?.length === 0) {
    throw new Error("Thread lookup exceeded its page budget. Use listMessages() to scan the history.");
  }
  return page;
}

async function requireThreads(ctx: ChatContext, spaceName: string): Promise<void> {
  if (!(await ctx.api.getSpace(spaceName)).supportsThreads) {
    throw new Error("This conversation does not support threads. Use listMessages() instead.");
  }
}

/** A thread capability paired with its current metadata; every path that hands out a thread. */
async function threadEntry(
  ctx: ChatContext, spaceName: string, threadName: string,
): Promise<ChatThreadEntry> {
  await requireThreads(ctx, spaceName);
  const thread = new ChatThreadImpl(ctx, threadName);
  try {
    return { info: await thread.getMetadata(), thread };
  } catch (error) {
    thread[Symbol.dispose]();
    throw error;
  }
}

/**
 * The thread's first message, or undefined when it was deleted or is hidden. Unbounded by any
 * listing window, and records no observation: callers disclose it under their own.
 */
async function fetchThreadRoot(
  ctx: ChatContext, threadName: string,
): Promise<ChatMessageInfo | undefined> {
  const thread = resolveThread(ctx, threadName);
  const pending = ctx.store.listForSpace(thread.spaceName);
  if (thread.pending) {
    const id = pendingThreadActionId(thread.name)!;
    const action = ctx.store.get(id);
    return action?.type === "sendMessage"
      ? overlayMessage(pendingMessageInfo(id, action, ctx.self), pending) : undefined;
  }
  const page = await ctx.api.listMessages(thread.spaceName, {
    threadName: thread.name, order: "oldestFirst", pageSize: 1,
  });
  const first = page.items[0];
  return first && !first.isReply ? overlayMessage(first, pending) : undefined;
}

/**
 * Undo a send, counting a message already removed in Google Chat as success. `beforeSend` runs
 * before each attempt at the delete, which it refuses by throwing.
 */
async function deleteMessageIfPresent(api: ChatApi, pacer: SpaceWritePacer, messageName: string,
  beforeSend?: () => Promise<void>): Promise<void> {
  try {
    await api.getMessage(messageName);
    await pacer.note(spaceOf(messageName), () => api.deleteMessage(messageName, beforeSend && { beforeSend }));
  } catch (error) {
    if (!isChatMessageGone(error)) throw error;
  }
}

/**
 * Undo one applied change. A target deleted in Google Chat throws, leaving nothing to undo.
 * `beforeDelete` checks before each attempt at un-sending a message that it may go ahead.
 */
async function undo(
  api: ChatApi, pacer: SpaceWritePacer, self: ChatUser, info: ChatRevertInfo, beforeDelete?: () => Promise<void>,
): Promise<RevertResult> {
  switch (info.type) {
    case "none":
      return;
    case "sentMessage":
      try {
        await deleteMessageIfPresent(api, pacer, info.messageName, beforeDelete);
      } catch (error) {
        // Chat refuses a non-force delete of a message with threaded replies, and force would
        // cascade into deleting other people's replies. Leave the revert record so a retry
        // works once the replies are gone.
        if (error instanceof ChatApiError && error.rpcCode === "FAILED_PRECONDITION") {
          return {
            message: "This message has threaded replies, so it cannot be un-sent " +
              "automatically. Delete it in Google Chat.",
            canRetry: true,
          };
        }
        throw error;
      }
      return;
    case "updatedMessage": {
      const { formattedText } = await api.getMessage(info.messageName);
      if (formattedText === info.text) {
        await pacer.note(spaceOf(info.messageName), () => api.updateMessageText(info.messageName, info.previousText));
      }
      else if (formattedText !== info.previousText) {
        return {
          message: "This message was edited again after this change, so it can't be undone " +
            "automatically. Edit it in Google Chat.",
        };
      }
      return;
    }
    case "addedReaction":
      return pacer.note(spaceOf(info.reactionName), () => api.deleteReaction(info.reactionName));
    case "removedReaction":
      if (!await api.findOwnReaction(info.messageName, info.emoji, self.id)) {
        await api.createReaction(info.messageName, info.emoji);
      }
      return;
    default:
      info satisfies never;
      throw new Error("Unknown Google Chat revert record.");
  }
}

// ── Outgoing messages ───────────────────────────────────────────────

/** `text` if it fits in one message and, unless `allowBlank` or an attachment-only empty string, says something. */
function validateMessageText(text: string, { attaches = false, allowBlank = false } = {}): string {
  if (!allowBlank && text.trim().length === 0 && !(attaches && text === "")) {
    throw new Error(attaches ? "Pass an empty string for a message with only attachments." : "A message needs some text.");
  }
  if (new TextEncoder().encode(text).byteLength > MAX_CHAT_MESSAGE_BYTES) {
    throw new Error(`A Chat message must be at most ${MAX_CHAT_MESSAGE_BYTES} bytes.`);
  }
  return text;
}

/** The files an approval names, for its summary line. */
function attachedFiles(files: readonly ChatQueuedAttachment[]): string {
  if (files.length === 0) return "";
  return files.length === 1 ? " with an attached file" : ` with ${files.length} attached files`;
}

/** Throw if `options` sets anything only a Chat bot connection's card shows, an empty list included. */
function rejectCardOptions(options?: ChatPostOptions): void {
  if (typeof options !== "object" || options === null) return;
  const { heading, fields, notice, links, details } = options;
  if ([heading, fields, notice, links, details].some(value => value !== undefined)) {
    throw new Error("Card options (heading, fields, notice, links, details) are only available on a Chat bot connection.");
  }
}

/**
 * Add a send's files to its approval. The approver sees each file's name, type, size and digest,
 * not its content, so a send that attaches any is not shown in full. The files go first: their
 * fields are small and bounded, while the text can fill the description's budget.
 */
function describeAttachments(
  builder: ActionDescriptionBuilder, files: readonly ChatQueuedAttachment[],
): ActionDescriptionBuilder {
  for (const [index, { filename, mimeType, file }] of files.entries()) {
    builder.file(files.length === 1 ? "Attachment" : `Attachment ${index + 1}`, {
      name: filename, mediaType: mimeType, size: file.size, sha256: file.digest, origin: "agent",
    });
  }
  return builder;
}

/** Add a send's files and text to its approval. */
function describeMessage(
  builder: ActionDescriptionBuilder, text: string, files: readonly ChatQueuedAttachment[],
): ActionDescriptionBuilder {
  describeAttachments(builder, files);
  if (text !== "") builder.verbatim("Message", text);
  return builder;
}

/** A caller's send options, checked before anything is read or queued. */
function sendAttachments(options: ChatSendOptions | undefined): ChatAttachmentInput[] {
  return normalizeChatAttachments(options?.attachments ?? []);
}

/**
 * Queue one outgoing message for approval and return how it reads while pending.
 *
 * Shared by space sends, thread/message replies, which name a thread, and sends to exactly some
 * people in their existing group chat, which name those people. On a Chat bot connection the
 * message is a card (see botReplyCard()), which `options` may add a heading, fields, a notice,
 * links and details to; its `text` may then be blank where a heading or fields say something, or
 * empty where it attaches files, as any post's may.
 */
async function queueChatMessage(
  ctx: ChatContext,
  spaceName: string,
  text: string,
  { threadName, recipients, attachments = [], replyToMessage, options }:
    { threadName?: string; recipients?: string[]; attachments?: readonly ChatAttachmentInput[]; replyToMessage?: string; options?: ChatPostOptions } = {},
): Promise<ChatMessageInfo> {
  let body: string;
  let card: ChatSendMessageAction["card"];
  if (ctx.app) {
    const extras = validatePostOptions(options);
    body = validateMessageText(text,
      { attaches: attachments.length > 0, allowBlank: extras.heading !== undefined || extras.fields !== undefined });
    card = { displayName: ctx.app.displayName, ...(ctx.app.ownerName ? { ownerName: ctx.app.ownerName } : {}), ...extras };
    // Checked as it will be sent, before anyone is asked to approve it.
    requireCardFits(botReplyCard({ ...card, text: body, files: attachments.map(attachment => attachment.filename) }));
  } else {
    body = validateMessageText(text, { attaches: attachments.length > 0 });
    rejectCardOptions(options);
  }
  requireInScope(ctx, spaceName);
  requireThreadInScope(ctx, threadName);
  const info = await ctx.api.getSpace(spaceName);
  if (threadName !== undefined && !info.supportsThreads) {
    throw new Error("This conversation does not support threaded replies.");
  }
  if (threadName !== undefined) {
    const thread = resolveThread(ctx, threadName);
    if (thread.spaceName !== spaceName) throw new Error("That thread belongs to a different conversation.");
    threadName = thread.name;
  }
  const recipient = await describeConversation(ctx.api, info, ctx.self.id);
  const files = await ctx.store.captureAttachments(attachments);
  const action: ChatSendMessageAction = {
    type: "sendMessage",
    spaceName,
    text: body,
    ...(threadName !== undefined ? { threadName } : {}),
    startsThread: threadName === undefined && info.supportsThreads,
    requestId: crypto.randomUUID(),
    ...(recipients ? { recipients } : {}),
    ...(files.length > 0 ? { attachments: files } : {}),
    ...(ctx.app && replyToMessage !== undefined ? { replyToMessage } : {}),
    ...(card ? { card } : {}),
    submittedAt: Date.now(),
  };
  const where = `${spaceLabel(recipient)}${threadName !== undefined ? `, as a reply in thread ${threadName}` : ""}`;
  let actionKind = SEND_MESSAGE_ACTION;
  if (ctx.app) {
    actionKind = threadName !== undefined || (info.type === "directMessage" && !info.supportsThreads)
      ? APP_REPLY_ACTION : APP_POST_ACTION;
  }
  // The gadget's name is plain (see validateChatBotName()); its owner's, a Google profile's, is
  // shown as a field so that it reads literally.
  const description = describeAttachments(buildDescription(ctx.app
    ? `Post a message${attachedFiles(files)} as the Cloudflare OS app, signed "${ctx.app.displayName}", in ${where}.`
    : `Post a message${attachedFiles(files)} as ${userLabel(ctx.self)} in ${where}.`), files);
  if (card?.ownerName) description.inline("Subtitle", `${card.ownerName}'s gadget`);
  // Everything the card shows besides its header, in its order, so that the approver sees all it
  // posts, each part apart: icons and styles too. Labels are the gatekeeper's own; whatever the
  // gadget wrote is a value.
  if (card?.heading) {
    description.inline("Heading", card.heading.title);
    if (card.heading.subtitle !== undefined) description.inline("Heading subtitle", card.heading.subtitle);
    if (card.heading.icon !== undefined) description.inline("Heading icon", card.heading.icon);
  }
  if (body.trim().length > 0) description.verbatim("Message", body);
  if (card?.fields) description.json("Fields", card.fields);
  if (card?.notice !== undefined) description.verbatim("Notice", card.notice);
  if (card?.details) {
    if (card.details.title !== undefined) description.inline("Details title", card.details.title);
    description.verbatim("Details", card.details.text);
  }
  if (card?.links !== undefined) description.json("Links", card.links);
  const id = await submitChatAction(ctx, action, {
    title: sanitizeTitle(`Send a Google Chat message to ${recipient.name ?? spaceName}`),
    ...description.finish(),
    implementsRevert: true,
    actionKind,
    autoApprovable: true,
  });
  // A thread not yet created holds no question asked of the app, so a post in it is for none.
  if (ctx.app) await ctx.app.queued(spaceName, threadName, action.submittedAt, action.replyToMessage, id);
  // The caller's own submission echoed back: nothing here was read from Google.
  return pendingMessageInfo(id, action, ctx.self);
}

/** Most people besides the caller that a direct message or group chat can be set up with. */
const MAX_CONVERSATION_PEOPLE = 49;
/** Sends denied after an attempt that are remembered; the oldest go first. */
const MAX_WITHDRAWN_ATTEMPTS = 100;
const WITHDRAWN_ATTEMPT = "but an earlier attempt may already have posted it in Google Chat. " +
  "Read the conversation before posting it again.";

const LEAVE_YOURSELF_OUT = "Leave yourself out: you are in every conversation you send to.";

const peopleNames = (people: ChatNewConversation["members"]) =>
  participantNames(people.map(person => person.name ?? person.email ?? person.id));

const personLabel = (person: ChatNewConversation["members"][number]) => person.name
  ? person.email ? `${person.name} <${person.email}>` : `${person.name} (${person.id})`
  : person.email ?? person.id;

/**
 * Queue a message to exactly these people, in their existing direct message or group chat, or
 * else in one created when the message is approved. An email address must resolve in the connected
 * account's directory; Google accepts an opaque user id for a new conversation only when that user
 * belongs to the same Workspace organization.
 */
async function queueDirectMessage(
  ctx: ChatContext, people: readonly string[], text: string, attachments: readonly ChatAttachmentInput[],
): Promise<ChatMessageInfo> {
  const body = validateMessageText(text, { attaches: attachments.length > 0 });
  // Chat matches email addresses case-insensitively, so naming someone twice must not count twice.
  const users = [...new Set(people.map(person => {
    const name = chatUserName(person.trim());
    return name.includes("@") ? name.toLowerCase() : name;
  }))];
  if (users.length === 0 || users.length > MAX_CONVERSATION_PEOPLE) {
    throw new Error(`Name between 1 and ${MAX_CONVERSATION_PEOPLE} people.`);
  }
  if (users.some(user => user === "users/me" || user === ctx.self.id)) throw new Error(LEAVE_YOURSELF_OUT);

  const kind = users.length === 1 ? "direct message" : "group chat";
  // People can join a group chat while a send awaits approval, so the send checks who's there before
  // posting. A send to a direct message doesn't, though a Chat app can be added to one.
  const existing: { spaceName: string; ids?: string[] } | null = users.length === 1
    ? await ctx.api.findDirectMessage(users[0]).then(dm => dm && { spaceName: dm.id })
    : await ctx.api.findGroupChat(users);
  // Your own email address resolves to you, which would leave the group chat's last place to someone unnamed.
  if (existing?.ids?.includes(ctx.self.id)) throw new Error(LEAVE_YOURSELF_OUT);
  await observe(ctx, "Find a Google Chat conversation", existing
    ? `Found the ${kind} with ${users.join(", ")} (${existing.spaceName}).`
    : `No ${kind} exists with exactly ${users.join(", ")}.`,
    spaceSubresources([existing?.spaceName]));
  if (existing) {
    return queueChatMessage(ctx, existing.spaceName, body, { recipients: existing.ids, attachments });
  }

  const members: ChatNewConversation["members"] = users
    .filter(user => !user.includes("@"))
    .map(id => ({ id }));
  const emails = users.filter(user => user.includes("@")).map(user => user.slice("users/".length));
  const outside: string[] = [];
  // One at a time: up to 49 concurrent lookups would burst the People API's per-user quota.
  for (const email of emails) {
    const person = await ctx.api.findDirectoryPerson(email);
    if (!person) outside.push(email);
    else if (!members.some(member => member.id === person.id)) members.push(person);
  }
  if (emails.length > 0) {
    await observe(ctx, "Look up people in the Google Workspace directory",
      `Checked whether ${emails.length} email address(es) belong to people in the organization's ` +
      `directory; ${outside.length} did not.`,
      // Reachable only from a whole-account binding, which reports the account (see #context).
      []);
  }
  if (outside.length > 0) {
    throw new Error(`${outside.join(", ")} ${outside.length === 1 ? "is" : "are"} not in your organization's ` +
      "directory, and new Google Chat conversations can only include people who are.");
  }
  if (members.length !== users.length) {
    throw new Error("Name each person once, using either their email address or users/{id}, not both.");
  }
  if (members.some(member => member.id === ctx.self.id)) throw new Error(LEAVE_YOURSELF_OUT);

  const requestId = crypto.randomUUID();
  const files = await ctx.store.captureAttachments(attachments);
  const action: ChatSendMessageAction = {
    type: "sendMessage",
    spaceName: pendingSpaceName(requestId),
    text: body,
    // Whether the new conversation is threaded is only known once it exists.
    startsThread: false,
    requestId: crypto.randomUUID(),
    newConversation: { members, requestId },
    ...(files.length > 0 ? { attachments: files } : {}),
    submittedAt: Date.now(),
  };
  const one = members.length === 1;
  const id = await submitChatAction(ctx, action, {
    title: sanitizeTitle(`Start a Google Chat conversation with ${peopleNames(members)}`),
    ...describeMessage(buildDescription(
      `Create a ${one ? "direct message" : "group chat"} between ${userLabel(ctx.self)} and ` +
      `${one ? "this person" : `these ${members.length} people`}, and post this message${attachedFiles(files)} in it.`)
      .list("People", members.map(personLabel)), body, files)
      .finish(),
    implementsRevert: true,
    actionKind: START_CONVERSATION_ACTION,
    autoApprovable: true,
  });
  return pendingMessageInfo(id, action, ctx.self);
}

/**
 * The conversation with exactly the connected user and `members`: the one an earlier send set up,
 * or else the one Google's lookup finds, or else a new one.
 */
async function openConversation(
  api: ChatApi, store: ChatStore, actionId: number, people: string, { members, requestId }: ChatNewConversation,
): Promise<string> {
  const ids = members.map(member => member.id);
  const known = store.conversationWith(people);
  if (known !== undefined) {
    // Unless it is gone, or someone has joined or left it since.
    const unchanged = await hasExactly(api, known, ids).catch((error: unknown) => {
      if (isChatNoAccessError(error)) return false;
      throw error;
    });
    if (unchanged) return known;
    store.forgetConversationWith(people);
  }
  // spaces.setup returns an existing direct message itself, but would add a second group chat. A
  // group chat the lookup finds has exactly these people already.
  const found = ids.length > 1 ? await api.findGroupChat(ids) : null;
  if (found) return found.spaceName;
  const spaceName = await store.attemptWrite(actionId,
    () => api.setupConversation(ids, store.setupRequestWith(people, requestId)));
  // An empty conversation shows nobody anything, so a retry has nothing to look for until it posts.
  store.clearAttempt(actionId);
  // Google leaves out of a group chat anyone who blocks the caller, and a replayed setup returns the
  // group as it is now, so posting could reach other people than were approved.
  const present = await api.audienceIn(spaceName);
  const missing = members.filter(member => !present.has(member.id));
  if (missing.length === 0 && present.size <= ids.length + 1) return spaceName;
  // Replaying its setup would return this same conversation.
  store.settleSetupWith(people);
  throw new Error(`${missing.length > 0
    ? `Google Chat left ${peopleNames(missing)} out of the new conversation, perhaps because they block you`
    : "Someone who wasn't approved is already in the new Google Chat conversation"}, so nothing was posted. ` +
    "Reject this message.");
}

/** Whether exactly the connected user and the people with `ids` are in `spaceName`, with nobody else. */
async function hasExactly(api: ChatApi, spaceName: string, ids: readonly string[]): Promise<boolean> {
  const present = await api.audienceIn(spaceName);
  return present.size === ids.length + 1 && ids.every(id => present.has(id));
}

/**
 * The name every send gives its message, which Google reports as its `clientAssignedMessageId`. A
 * retried send to exactly some people finds an earlier attempt's message by it, and hooks know by it
 * what the account posted through here rather than in Google Chat (see chat-hooks.ts).
 */
const clientMessageId = (action: ChatSendMessageAction) => `client-${action.requestId}`;

/** Once its target is deleted, nothing an earlier attempt wrote remains for a retry to find. */
function deletedTarget(store: ChatStore, actionId: number, cause: unknown): Error {
  store.clearAttempt(actionId);
  return new Error("This message was deleted in Google Chat, so this change can no longer be applied. " +
    "Reject it.", { cause });
}

/** Why a send to exactly some people posted nothing: someone else is in the conversation now. */
const audienceChanged = (retried: boolean) =>
  "This Google Chat conversation no longer holds exactly the people this message is for, " +
  `so this attempt posted nothing.${retried ? " An earlier attempt may already have posted it." : ""} ` +
  "Deny this message to clear it.";

/**
 * Google allows one write a second in each conversation: uploads, message creates, edits and
 * deletes, and reaction deletes.
 */
const SPACE_WRITE_INTERVAL_MS = 1000;

/** The conversation a committed message, or a reaction to one, is in. */
const spaceOf = (name: string) =>
  `spaces/${chatMessageParts(name.replace(/\/reactions\/[^/]+$/, "")).spaceId}`;

/**
 * Spaces this connection's writes to each conversation. A send with files makes several writes in
 * a row, so each of its writes waits its turn: one at a time, a second after this connection's
 * previous write there finished, whatever that was, across actions as well as within one. Every
 * other write runs at once, as a single write did before, and is only noted, so that a send with
 * files applied after it still waits. A noted write that starts during a paced one, and others
 * writing to the conversation, can still collide; Chat's retries of a 429 wait out the second.
 */
class SpaceWritePacer {
  #spaces = new Map<string, { tail: Promise<unknown>; finished: number }>();

  #space(spaceName: string) {
    const space = this.#spaces.get(spaceName) ?? { tail: Promise.resolve(), finished: 0 };
    this.#spaces.set(spaceName, space);
    return space;
  }

  /** Run a write once the conversation's previous write is a second old. */
  run<T>(spaceName: string, write: () => Promise<T>): Promise<T> {
    const space = this.#space(spaceName);
    const result = space.tail.then(async () => {
      // A noted write can finish during the wait, so it is measured again until a second is clear.
      for (let wait = space.finished + SPACE_WRITE_INTERVAL_MS - Date.now(); wait > 0;
           wait = space.finished + SPACE_WRITE_INTERVAL_MS - Date.now()) {
        await new Promise(resolve => setTimeout(resolve, wait));
      }
      return this.note(spaceName, write);
    });
    space.tail = result.catch(() => {});
    return result;
  }

  /** Run a write at once, noting when it finished. */
  async note<T>(spaceName: string, write: () => Promise<T>): Promise<T> {
    try {
      return await write();
    } finally {
      const space = this.#space(spaceName);
      space.finished = Math.max(space.finished, Date.now());
    }
  }
}

/** What an earlier attempt at this send posted, when Google shows it under the name the send gives it. */
async function earlierPost(
  api: ChatApi, store: ChatStore, actionId: number, spaceName: string, action: ChatSendMessageAction,
): Promise<ChatMessageInfo | undefined> {
  return api.getMessage(`${spaceName}/messages/${clientMessageId(action)}`).catch((error: unknown) => {
    if (error instanceof DeletedChatMessageError) throw deletedTarget(store, actionId, error);
    // Not finding it doesn't show that the earlier attempt never landed.
    if (error instanceof ChatApiError && error.status === 404) return undefined;
    throw error;
  });
}

/** Pair a just-queued message with its capability. */
function postedEntry(ctx: ChatContext, info: ChatMessageInfo): ChatMessageEntry {
  return { info, message: new ChatMessageImpl(ctx, info.id) };
}

/** Whether a new conversation is threaded is only known once a send that creates it posts. */
function requireKnownThread(ctx: Pick<ChatContext, "store">, name: string): void {
  const target = resolveMessage(ctx, name);
  if ("queued" in target && target.action.newConversation) {
    throw new Error("This message starts a new conversation, so it has no thread until the message is committed.");
  }
}

// ── Account session ─────────────────────────────────────────────────

@validateRpc()
class ChatSessionImpl extends ChatRpcTarget implements ChatSession {
  async getCurrentUser(): Promise<ChatUser> {
    return currentUser(this.ctx);
  }

  async listSpaces(
    options: ChatListSpacesOptions = {},
  ): Promise<Cursor<ChatSpaceEntry>> {
    return spaceCursor(
      this.ctx,
      pageToken => this.ctx.api.listSpaces({
        ...(options.spaceTypes ? { spaceTypes: options.spaceTypes } : {}),
        ...(pageToken ? { pageToken } : {}),
      }),
      "List Google Chat conversations");
  }

  async searchSpaces(name: string): Promise<Cursor<ChatSpaceEntry>> {
    return spaceCursor(
      this.ctx,
      pageToken => this.ctx.api.searchSpaces(name, pageToken ? { pageToken } : {}),
      "Search Google Chat conversations");
  }

  async findDirectMessage(user: string): Promise<ChatSpaceEntry | null> {
    const info = await this.ctx.api.findDirectMessage(user);
    await observe(
      this.ctx,
      "Find a Google Chat direct message",
      info
        ? `Found the direct message with ${chatUserName(user)} (${info.id}).`
        : `No direct message exists with ${chatUserName(user)}.`,
      spaceSubresources([info?.id]));
    return info ? { info, space: new ChatSpaceImpl(this.ctx, info.id) } : null;
  }

  async getSpace(idOrUrl: string): Promise<ChatSpaceEntry> {
    const info = await this.ctx.api.getSpace(chatSpaceNameFromIdOrUrl(idOrUrl));
    await observe(
      this.ctx,
      "Open a Google Chat conversation",
      `Read the name, type, and description of ${spaceLabel(info)}.`,
      spaceSubresources([info.id]));
    return { info, space: new ChatSpaceImpl(this.ctx, info.id) };
  }

  async searchMessages(query: ChatMessageSearch): Promise<Cursor<ChatMessageEntry>> {
    return searchCursor(this.ctx, chatMessagesSearchFilter(query));
  }

  async searchPeople(query: string): Promise<Cursor<ChatPerson>> {
    const text = query.trim();
    if (!text) throw new Error("A name or email address to search for is required.");
    return chatCursor(this.ctx, {
      fetchPage: pageToken => this.ctx.api.searchDirectory(text, pageToken ? { pageToken } : {}),
      buildEntries: async items => items,
      authorize: entries => observe(this.ctx, "Search the Google Workspace directory",
        `Read the names and email addresses of ${entries.length} people in the organization's directory.`,
        // Reachable only from a whole-account binding, which reports the account (see #context).
        []),
    });
  }

  async sendDirectMessage(people: string[], text: string, options?: ChatSendOptions): Promise<ChatMessageEntry> {
    // A post's options pass type checks here, but a direct message is no Chat bot card.
    rejectCardOptions(options);
    const attachments = sendAttachments(options);
    return postedEntry(this.ctx, await queueDirectMessage(this.ctx, people, text, attachments));
  }
}

// ── Space capability ────────────────────────────────────────────────

@validateRpc()
class ChatSpaceImpl extends ChatRpcTarget implements ChatSpace {
  #spaceName: string;

  constructor(ctx: ChatContext, spaceName: string) {
    spaceName = requireInScope(ctx, `spaces/${chatSpaceId(spaceName)}`);
    // Everything reached through this capability is checked against this one conversation.
    super({ ...ctx, boundSpace: spaceName });
    this.#spaceName = spaceName;
  }

  async getMetadata(): Promise<ChatSpaceInfo> {
    const raw = await this.ctx.api.getSpace(this.#spaceName);
    requireInScope(this.ctx, raw.id);
    const info = await describeConversation(this.ctx.api, raw, this.ctx.self.id);
    await observe(
      this.ctx,
      "Read Google Chat conversation metadata",
      `Read the name, type, and description of ${spaceLabel(info)}.`,
      spaceSubresources([this.#spaceName]));
    const { app } = this.ctx;
    if (!app) return info;
    return {
      ...info,
      bot: {
        connectionId: app.connectionId, appName: app.appName, botName: app.displayName,
        slug: chatBotSlug(app.displayName),
        ...(info.type !== "directMessage" ? { listenAll: app.listenAll } : {}),
      },
    };
  }

  async getCurrentUser(): Promise<ChatUser> {
    return currentUser(this.ctx);
  }

  async listMessages(
    options: ChatListMessagesOptions = {},
  ): Promise<Cursor<ChatMessageEntry>> {
    return messageCursor(
      this.ctx,
      messagePages(this.ctx, this.#spaceName, { ...options, order: options.order ?? "newestFirst" }),
      "Read Google Chat messages",
      count => `Read ${count} message(s) from ${this.#spaceName}, including sender, text, ` +
        "quoted message, cards, buttons, attachments, and reactions.",
      this.#spaceName);
  }

  async searchMessages(query: ChatSpaceMessageSearch): Promise<Cursor<ChatMessageEntry>> {
    // Copy only public fields: RPC validation keeps undeclared keys, and account-wide filters such
    // as the owner's read state must not reach a capability that can be shared. The space filter
    // is ours, not the caller's; results outside it fail the scope check.
    const { text, senders, mentions, mentionsMe, hasAttachment, hasLink, since, before } = query;
    const filter = chatMessagesSearchFilter({
      text, senders, mentions, mentionsMe, hasAttachment, hasLink, since, before, spaceIds: [this.#spaceName],
    });
    return searchCursor(this.ctx, filter, this.#spaceName);
  }

  async listThreads(window: ChatWindow = {}): Promise<Cursor<ChatThreadEntry>> {
    const fetchPage = messagePages(this.ctx, this.#spaceName, {
      since: window.since, before: window.before, order: "newestFirst",
    });
    await requireThreads(this.ctx, this.#spaceName);
    let seen = new Set<string>();
    return chatCursor(this.ctx, {
      fetchPage,
      buildEntries: async items => {
        // Previously disclosed pending roots may have gained their provider names since last page.
        seen = new Set([...seen].map(name => this.ctx.store.threadName(name)));
        const fresh = new Map<string, ChatThreadInfo>();
        for (const message of items) {
          if (!message.threadId) continue;
          const thread = resolveThread(this.ctx, message.threadId);
          if (thread.spaceName !== this.#spaceName) {
            throw new Error("Google Chat returned a thread from a different conversation.");
          }
          if (seen.has(thread.name)) continue;
          let info = fresh.get(thread.name);
          if (!info) {
            info = { id: thread.name, spaceId: this.#spaceName, latestMessage: message };
            fresh.set(thread.name, info);
          }
          if (!message.isReply) info.rootMessage = message;
        }
        if (seen.size + fresh.size > 5_000) {
          throw new Error("Too many Google Chat threads. Use a narrower time window.");
        }
        const infos = [...fresh.values()];
        // A root is its thread's oldest message, so it is often on a page this scan never reaches.
        await Promise.all(infos.map(async info => {
          if (info.rootMessage) return;
          const root = await fetchThreadRoot(this.ctx, info.id);
          if (root) info.rootMessage = root;
        }));
        return infos.map(info => ({ info, thread: new ChatThreadImpl(this.ctx, info.id) }));
      },
      authorize: async entries => {
        await observe(this.ctx, "List Google Chat threads",
          `Read ${entries.length} thread(s), each with its first and latest matching messages, in ${this.#spaceName}.`,
          spaceSubresources([this.#spaceName]));
        // A denied page must neither advance the provider cursor nor hide its threads on retry.
        for (const entry of entries) seen.add(entry.info.id);
      },
      disposeEntries: entries => {
        for (const entry of entries) entry.thread[Symbol.dispose]();
      },
    });
  }

  async getThread(id: string): Promise<ChatThreadEntry> {
    if (resolveThread(this.ctx, id).spaceName !== this.#spaceName) {
      throw new Error("That thread belongs to a different conversation.");
    }
    return threadEntry(this.ctx, this.#spaceName, id);
  }

  async getMessage(id: string): Promise<ChatMessageEntry> {
    if (messageSpaceName(this.ctx, id) !== this.#spaceName) {
      throw new Error("That message belongs to a different conversation.");
    }
    const message = new ChatMessageImpl(this.ctx, id);
    try {
      const info = await message.getMetadata();
      return { info, message };
    } catch (error) {
      message[Symbol.dispose]();
      throw error;
    }
  }

  async listMembers(): Promise<Cursor<ChatMembership>> {
    return chatCursor(this.ctx, {
      fetchPage: pageToken =>
        this.ctx.api.listMembers(this.#spaceName, pageToken ? { pageToken } : {}),
      buildEntries: async items => items,
      authorize: entries => observe(
        this.ctx,
        "List Google Chat conversation members",
        `Read ${entries.length} membership(s) of ${this.#spaceName}, including each member's ` +
        "identity and role.",
        [chatSubresourceId({ kind: "chatSpaceMembers", spaceName: this.#spaceName })]),
    });
  }

  async findMember(user: string): Promise<ChatMembership | null> {
    const membership = await this.ctx.api.getMembership(this.#spaceName, user);
    await observe(
      this.ctx,
      "Look up a Google Chat conversation member",
      membership
        ? `${chatUserName(user)} is a ${membership.role} of ${this.#spaceName}.`
        : `${chatUserName(user)} is not a member of ${this.#spaceName}.`,
      [chatSubresourceId({ kind: "chatSpaceMembers", spaceName: this.#spaceName })]);
    return membership;
  }

  async post(text: string, options?: ChatPostOptions): Promise<ChatMessageEntry> {
    const attachments = sendAttachments(options);
    return postedEntry(this.ctx, await queueChatMessage(this.ctx, this.#spaceName, text, { attachments, options }));
  }

  async subscribeNewMessages(hook: RpcStub<ChatMessageHookTarget>, options: ChatSubscribeOptions = {}): Promise<void> {
    await this.ctx.subscribe(this.#spaceName, undefined, hook, options);
  }
}

// ── Thread capability ───────────────────────────────────────────────

@validateRpc()
class ChatThreadImpl extends ChatRpcTarget implements ChatThread {
  #name: string;

  constructor(ctx: ChatContext, name: string) {
    const thread = resolveThread(ctx, name);
    super({ ...ctx, boundSpace: thread.spaceName, boundThread: name });
    this.#name = name;
  }

  async getMetadata(): Promise<ChatThreadInfo> {
    const thread = resolveThread(this.ctx, this.#name);
    const messages = await readThreadPage(this.ctx, this.#name, true);
    if (!messages) throw new Error("This thread is not available.");
    const rootMessage = messages.find(message => !message.isReply) ??
      await fetchThreadRoot(this.ctx, this.#name);
    return {
      id: thread.name, spaceId: thread.spaceName, latestMessage: messages[0],
      ...(rootMessage ? { rootMessage } : {}),
    };
  }

  async getCurrentUser(): Promise<ChatUser> {
    return currentUser(this.ctx);
  }

  async getRootMessage(): Promise<ChatMessageEntry | null> {
    const first = (await readThreadPage(this.ctx, this.#name))?.[0];
    return first && !first.isReply
      ? { info: first, message: new ChatMessageImpl(this.ctx, first.id) }
      : null;
  }

  async listMessages(options: ChatListMessagesOptions = {}): Promise<Cursor<ChatMessageEntry>> {
    const thread = resolveThread(this.ctx, this.#name);
    return messageCursor(this.ctx,
      messagePages(this.ctx, thread.spaceName, { ...options, order: options.order ?? "oldestFirst" }, this.#name),
      "Read Google Chat thread messages", count => `Read ${count} message(s) in ${this.#name}.`,
      thread.spaceName);
  }

  async post(text: string, options?: ChatPostOptions): Promise<ChatMessageEntry> {
    const attachments = sendAttachments(options);
    const thread = resolveThread(this.ctx, this.#name);
    return postedEntry(this.ctx,
      await queueChatMessage(this.ctx, thread.spaceName, text, { threadName: this.#name, attachments, options }));
  }

  async subscribeNewMessages(hook: RpcStub<ChatMessageHookTarget>, options: ChatSubscribeOptions = {}): Promise<void> {
    const thread = resolveThread(this.ctx, this.#name);
    if (thread.pending) throw new Error("This thread's first message has not been sent yet.");
    await this.ctx.subscribe(thread.spaceName, thread.name, hook, options);
  }
}

// ── Message capability ──────────────────────────────────────────────

@validateRpc()
class ChatMessageImpl extends ChatRpcTarget implements ChatMessage {
  #name: string;

  constructor(ctx: ChatContext, name: string) {
    requireInScope(ctx, messageSpaceName(ctx, name));
    super(ctx);
    this.#name = name;
  }

  /** The provider name, for operations Chat can only perform on a committed message. */
  #committed(operation: string): string {
    const target = resolveMessage(this.ctx, this.#name);
    if ("queued" in target) {
      throw new Error(
        `This message has not been committed to Google Chat yet, so it cannot be ${operation}.`);
    }
    return target.committed;
  }

  #pending(): PendingChatAction[] {
    return this.ctx.store.listForSpace(messageSpaceName(this.ctx, this.#name));
  }

  /** The message as the caller should currently see it, queued changes included. */
  async #info(): Promise<ChatMessageInfo> {
    const target = resolveMessage(this.ctx, this.#name);
    const info = "queued" in target ? pendingMessageInfo(target.queued, target.action, this.ctx.self)
      : await this.ctx.api.getMessage(target.committed);
    requireMessageInScope(this.ctx, info);
    return overlayMessage(info, this.#pending());
  }

  async getThread(): Promise<ChatThreadEntry> {
    const info = await this.#info();
    requireKnownThread(this.ctx, this.#name);
    if (info.threadId === undefined) {
      throw new Error("This conversation does not support threads. Use listMessages() instead.");
    }
    return threadEntry(this.ctx, info.spaceId, info.threadId);
  }

  /** `#info()`, recorded as an observation. */
  async #read(): Promise<ChatMessageInfo> {
    const info = await this.#info();
    await observe(
      this.ctx,
      "Read a Google Chat message",
      "Read the sender, text, quoted message, cards, buttons, attachments, and reactions of " +
      `message ${info.id} in ${info.spaceId}.`,
      spaceSubresources([info.spaceId]));
    return info;
  }

  getMetadata(): Promise<ChatMessageInfo> {
    return this.#read();
  }

  async reply(text: string, options?: ChatPostOptions): Promise<ChatMessageEntry> {
    const attachments = sendAttachments(options);
    const info = await this.#read();
    requireKnownThread(this.ctx, this.#name);
    if (info.threadId === undefined) {
      throw new Error(
        "This conversation does not support threaded replies; send a new message instead.");
    }
    // A reply to a question asked of the app settles that question's note alone; one to a pending
    // message, whose provisional ID names no question, settles none.
    return postedEntry(this.ctx, await queueChatMessage(this.ctx, info.spaceId, text, {
      threadName: info.threadId, attachments, replyToMessage: info.id, options,
    }));
  }

  async edit(text: string): Promise<void> {
    if (this.ctx.app) throw new Error("Not available on a Chat bot connection.");
    const body = validateMessageText(text);
    const current = await this.#read();
    if (current.sender?.id !== this.ctx.self.id) {
      throw new Error("Only your own Google Chat messages can be edited.");
    }
    await submitChatAction(this.ctx, {
      type: "updateMessage", messageName: current.id, spaceName: current.spaceId,
      previousText: current.formattedText, text: body, submittedAt: Date.now(),
    }, {
      title: `Edit a Google Chat message in ${current.spaceId}`,
      ...buildDescription(
        `Replace the text of message ${current.id}, sent by ${userLabel(current.sender)}.`)
        .verbatim("Current", current.formattedText)
        .verbatim("New", body)
        .finish(),
      implementsRevert: true,
      actionKind: EDIT_MESSAGE_ACTION,
      autoApprovable: true,
    });
  }

  async listReactions(): Promise<Cursor<ChatReaction>> {
    return chatCursor(this.ctx, {
      fetchPage: async pageToken => {
        // Reaction pages don't read the parent; recheck its thread and private-message boundary.
        await this.#info();
        const target = resolveMessage(this.ctx, this.#name);
        // Chat cannot react to a message before it is committed, so a pending one has none yet.
        if ("queued" in target) return { items: [] };
        const page = await this.ctx.api.listReactions(target.committed, pageToken ? { pageToken } : {});
        return {
          ...page,
          items: overlayReactions(page.items, this.#pending(), {
            messageName: target.committed,
            self: this.ctx.self,
            exhausted: page.nextPageToken === undefined,
          }),
        };
      },
      buildEntries: async items => items,
      authorize: entries => observe(
        this.ctx,
        "List Google Chat reactions",
        `Read ${entries.length} reaction(s) on message ${this.#name}, including who reacted.`,
        spaceSubresources([messageSpaceName(this.ctx, this.#name)])),
    });
  }

  async addReaction(emoji: string): Promise<void> {
    if (this.ctx.app) throw new Error("Not available on a Chat bot connection.");
    const name = this.#committed("reacted to");
    const value = validateChatEmoji(emoji);
    // Reading the message both runs the private-message check — reactions.create never reads the
    // parent — and names the sender in the approval description.
    const current = await this.#info();
    await submitChatAction(this.ctx, {
      type: "addReaction", messageName: name, emoji: value, submittedAt: Date.now(),
    }, {
      title: sanitizeTitle(`React ${value} to a Google Chat message`),
      description:
        `Add the reaction ${codeSpan(value)} to message ${name}, sent by ` +
        `${userLabel(current.sender)}, as ${userLabel(this.ctx.self)}.`,
      implementsRevert: true,
      actionKind: REACTION_ACTION,
      autoApprovable: true,
    });
  }

  async removeReaction(emoji: string): Promise<void> {
    if (this.ctx.app) throw new Error("Not available on a Chat bot connection.");
    const name = this.#committed("reacted to");
    const value = validateChatEmoji(emoji);
    // Same as addReaction: the read is the private-message check.
    const current = await this.#info();
    await submitChatAction(this.ctx, {
      type: "removeReaction", messageName: name, emoji: value, submittedAt: Date.now(),
    }, {
      title: sanitizeTitle(`Remove the ${value} reaction from a Google Chat message`),
      description:
        `Remove ${userLabel(this.ctx.self)}'s own ${codeSpan(value)} reaction from message ` +
        `${name}, sent by ${userLabel(current.sender)}.`,
      implementsRevert: true,
      actionKind: REACTION_ACTION,
      autoApprovable: true,
    });
  }

  async getAttachment(id: string): Promise<ChatAttachment> {
    const name = this.#committed("read for attachments");
    const raw = await this.ctx.api.getRawMessage(name);
    requireMessageInScope(this.ctx, chatMessageInfoFromRaw(raw));
    if (!raw.attachment?.some(attachment => attachment.name === id)) {
      throw new Error("This message has no such attachment.");
    }
    await observe(
      this.ctx,
      "Open a Google Chat attachment",
      `Confirm attachment ${id} is still on message ${name}.`,
      spaceSubresources([messageSpaceName(this.ctx, name)]));
    return new ChatAttachmentImpl(this.ctx, name, id);
  }
}

// ── Attachment capability ───────────────────────────────────────────

@validateRpc()
class ChatAttachmentImpl extends ChatRpcTarget implements ChatAttachment {
  #messageName: string;
  #attachmentId: string;

  constructor(ctx: ChatContext, messageName: string, attachmentId: string) {
    super(ctx);
    this.#messageName = messageName;
    this.#attachmentId = attachmentId;
  }

  async getMetadata(): Promise<ChatAttachmentInfo> {
    const info = chatAttachmentInfoFromRaw(await this.#current());
    await observe(
      this.ctx,
      "Read Google Chat attachment metadata",
      `Read the filename and media type of ${info.filename || "an attachment"}.`,
      spaceSubresources([messageSpaceName(this.ctx, this.#messageName)]));
    return info;
  }

  async getContent(): Promise<ArrayBuffer> {
    const current = await this.#current();
    const info = chatAttachmentInfoFromRaw(current);
    if (info.source === "drive") {
      throw new Error(
        "This attachment is a Google Drive file. Read it through a Google Drive connection.");
    }
    const mediaName = chatAttachmentMediaName(current);
    if (!mediaName) throw new Error("This attachment's content is not available.");

    const content = await this.ctx.api.downloadAttachment(mediaName);
    await observe(
      this.ctx,
      "Read a Google Chat attachment",
      `Read the full contents of ${info.filename || "an attachment"} ` +
      `(${info.mimeType}, ${content.byteLength} bytes).`,
      spaceSubresources([messageSpaceName(this.ctx, this.#messageName)]));
    return content;
  }

  /** An attachment cannot outlive its message, its thread grant, or the account's access. */
  async #current() {
    const message = await this.ctx.api.getRawMessage(this.#messageName);
    requireMessageInScope(this.ctx, chatMessageInfoFromRaw(message));
    const current = message.attachment?.find(attachment => attachment.name === this.#attachmentId);
    if (!current) throw new Error("This attachment is no longer available on its message.");
    return current;
  }
}

// ── Hook delivery ───────────────────────────────────────────────────

/** What a hook's delivery stub restores to: one firing at a time, within the hook's scope. */
@validateRpc()
class ChatHookDeliveryImpl extends RpcTarget implements ChatHookDelivery {
  constructor(
    private readonly params: ChatHookParams,
    private readonly context: (approvalQueue: RpcStub<ApprovalQueue>) => Promise<ChatContext>,
    /**
     * Whether a Chat bot question may still be handed over, having its status shown if so (see
     * ChatHookDriver.startQuestion()).
     */
    private readonly startQuestion: (queuedFor: ChatAppQuestion, messageName: string, credentialsId?: string) => Promise<boolean>,
    /** Drop a Chat bot question's status message if its hook is gone (see ChatHookDriver.dropIfSuperseded()). */
    private readonly dropIfSuperseded: (queuedFor: ChatAppQuestion, messageName?: string) => Promise<void>,
    /** Whether an Always-listening hook may still be given its message (see ChatHookDriver.admitListenerDelivery()). */
    private readonly admitListenerDelivery: (delivery: ChatListenerDelivery, credentialsId?: string) => Promise<boolean>,
  ) {
    super();
  }

  async deliver(callback: RpcStub<ChatMessageHookTarget>, approvalQueue: RpcStub<ApprovalQueue>,
                raw: ChatHookMessage): Promise<void> {
    const { spaceName, threadName } = this.params;
    const info = { ...chatMessageInfoFromRaw(raw), ...(raw.prompt !== undefined ? { prompt: raw.prompt } : {}) };
    let message: ChatMessageImpl | undefined;
    let conversation: ChatSpaceImpl | ChatThreadImpl | undefined;
    let handedOver = false;
    try {
      const ctx: ChatContext = {
        ...await this.context(approvalQueue),
        boundSpace: spaceName,
        ...(threadName !== undefined ? { boundThread: threadName } : {}),
      };
      requireMessageInScope(ctx, info);
      message = new ChatMessageImpl(ctx, info.id);
      conversation = threadName === undefined
        ? new ChatSpaceImpl(ctx, spaceName)
        : new ChatThreadImpl(ctx, threadName);
      await observe(ctx, "Receive a new Google Chat message",
        `Read a new message from ${userLabel(info.sender)} in ${threadName ?? spaceName}, ` +
        "including its text, quoted message, cards, buttons, attachments, and reactions.",
        spaceSubresources([spaceName]));
      // Not a Chat bot question asked before the app was removed from the conversation, nor one
      // whose hook was dropped or whose owner left while the firing was authorized.
      if (raw.queuedFor && !await this.startQuestion(raw.queuedFor, info.id, ctx.app?.credentialsId)) return;
      if (raw.listener && !await this.admitListenerDelivery(raw.listener, ctx.app?.credentialsId)) return;
      handedOver = true;
    } catch (error) {
      // Not retried once its hook was replaced meanwhile (see HookRegistry.remove()).
      if (raw.queuedFor) await this.dropIfSuperseded(raw.queuedFor, raw.name).catch(() => {});
      throw error;
    } finally {
      if (!handedOver) {
        message?.[Symbol.dispose]();
        conversation?.[Symbol.dispose]();
      }
    }
    await callback.receiveMessage({ info, message, conversation });
  }
}

// ── Gatekeeper Durable Object ───────────────────────────────────────

@validateRpc()
export class GoogleChatGatekeeperImpl
    extends DurableObject<Env, GoogleChatGatekeeperImplProps>
    implements Gatekeeper<ChatSession | ChatSpace | ChatThread> {
  #self?: ChatUser;
  /** Actions whose apply or undo is in flight: a reject then could not stop a write already sent. */
  #inFlight = new Set<number>();
  /** Conversation setups in flight by who they are with: two applied at once would make two group chats. */
  #settingUp = new SingleFlight();
  #spaceWrites = new SpaceWritePacer();
  /** On a Chat bot connection, the credentials generation the cached token was checked under. */
  #tokenCredentialsId?: string;
  /**
   * On a Chat bot connection, refuses once a reconnect replaced the credentials the token was
   * checked under, or their grant is lost (see UserAccount.getGrantedCredentialsId()): neither a
   * retry with a token already in hand, nor an answer it got, nor a read awaiting authorization
   * reaches the gadget then.
   */
  #checkCredentials = async (): Promise<void> => {
    const granted = await this.#account().getGrantedCredentialsId(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern);
    if (granted !== this.#tokenCredentialsId) throw new Error(CREDENTIALS_CHANGED);
  };
  #tokens = new AccessTokenCache(async opts => {
    const account = this.#account();
    // A Chat bot connection holds only while its account still grants it, from the grant's check
    // until the token's owner is confirmed: a reconnect meanwhile installs new credentials.
    let credentialsId: string | undefined;
    const load = async (request?: AccessTokenRequest) => {
      if (!this.ctx.props.app) return await account.getAccessToken(request);
      const snapshot = await account.getGrantedCredentialSnapshot([GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern], request);
      credentialsId ??= snapshot.credentialsId;
      if (snapshot.credentialsId !== credentialsId) throw new Error(CREDENTIALS_CHANGED);
      return snapshot.token;
    };
    // Bounded, so that a stalled Google holds no delivery, nor the driver's alarm behind it.
    const signal = AbortSignal.timeout(this.profileTimeoutMs());
    let token = await untilAborted(load(opts), signal);
    // Every newly loaded token is checked before either Chat or People can use it, including a
    // refresh on a live session. A reconnect must never silently change this binding's authority.
    const profile = await getGoogleAccountProfile(async retry => {
      if (retry) token = await untilAborted(load(retry), signal);
      return token.token;
    }, { signal });
    if (credentialsId !== undefined && await account.getCredentialsId() !== credentialsId) {
      throw new Error(CREDENTIALS_CHANGED);
    }
    const pinned = this.ctx.storage.kv.get<string>("chat:accountSubject");
    if (pinned !== undefined && pinned !== profile.sub) {
      throw new Error("This Google Chat binding belongs to a different Google account. Reconnect the original account.");
    }
    if (pinned === undefined) this.ctx.storage.kv.put("chat:accountSubject", profile.sub);
    this.#self = { id: `users/${profile.sub}`, ...(profile.name ? { name: profile.name } : {}), type: "human" };
    this.#tokenCredentialsId = credentialsId;
    return token;
  });

  /** PROFILE_TIMEOUT_MS, which a test may shorten. */
  protected profileTimeoutMs(): number {
    return PROFILE_TIMEOUT_MS;
  }

  /** The connected person's Google account. */
  #account() {
    return this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
  }

  /** The connected person's client, `signal` aborting its requests. */
  #api(signal?: AbortSignal): ChatApi {
    return new ChatApi(async opts => {
      // A Chat bot connection's cached token serves only while its account's credentials are still
      // those it was checked under; after a reconnect it is loaded afresh, checking the grant again.
      if (this.ctx.props.app && !opts?.reloadStored &&
          await this.#account().getCredentialsId() !== this.#tokenCredentialsId) {
        return this.#tokens.get({ ...opts, reloadStored: true });
      }
      return this.#tokens.get(opts);
    }, signal, this.ctx.props.app && this.#checkCredentials);
  }

  /**
   * The Chat app's own client, through which a Chat bot connection writes. Refuses once the
   * deployment's Chat app is switched off, which stops every existing bot connection. `signal`
   * aborts its requests and the token exchanges they start.
   */
  #appApi(signal?: AbortSignal): ChatApi {
    if (!chatAppConfigured(this.env)) throw new Error("The Cloudflare OS Chat app is not configured on this deployment.");
    return new ChatApi(chatAppTokens(this.env, signal), signal);
  }

  /**
   * Whether the connected person `self` has joined `spaceName` (see isJoinedOwner()), failing once
   * Google takes too long to say.
   */
  async #hasJoined(self: ChatUser, spaceName: string): Promise<boolean> {
    const signal = AbortSignal.timeout(this.profileTimeoutMs());
    // Raced as well as aborted, so that loading a token is bounded too.
    return untilAborted(isJoinedOwner(this.#appApi(signal), this.#api(signal), spaceName, self.id), signal);
  }

  /**
   * Refuses when another person's gadgets already answer as the Chat app in `spaceName`, unless
   * they no longer can (see ChatHookDriver.appOwner()). With `probe` false, asks Google nothing:
   * whoever's gadgets are registered there now answer for it.
   */
  async #requireAppOwner(spaceName: string, suffix = "", probe = true): Promise<void> {
    const { userObjectId } = this.ctx.props;
    const owner = await this.ctx.exports.ChatHookDriver.getByName(spaceName).appOwner(probe ? userObjectId : undefined);
    if (owner !== undefined && owner !== userObjectId) throw new Error(ANOTHER_OWNER + suffix);
  }

  /** This connection's own id, minted on first use: its hooks' keys change with every bind. */
  #connectionId(): string {
    let id = this.ctx.storage.kv.get<string>("chat:connectionId");
    if (id === undefined) {
      id = crypto.randomUUID();
      this.ctx.storage.kv.put("chat:connectionId", id);
    }
    return id;
  }

  /**
   * The Chat bot connection's conversation as the Chat app sees it, with the connected user,
   * refusing one the app may not answer in for them: one the app is not in, a DM that is not theirs
   * with the app, or a conversation they are not in or that admits people outside their
   * organization, or where someone else's gadgets already answer.
   */
  async #requireAppSpace(): Promise<{ space: ChatSpaceRaw; self: ChatUser }> {
    const appApi = this.#appApi();
    const boundSpace = this.#boundSpaceName()!;
    const self = await this.#getSelf();
    let space: ChatSpaceRaw;
    try {
      space = await appApi.getRawSpace(boundSpace);
    } catch (error) {
      if (error instanceof ChatApiError && (error.status === 403 || error.status === 404)) {
        throw new Error("Add the Cloudflare OS app to this conversation in Google Chat, then connect again.", { cause: error });
      }
      throw error;
    }
    if (space.spaceType === "DIRECT_MESSAGE") {
      if (this.ctx.props.app!.listenAll) {
        throw new Error("Always listening applies only to rooms: your direct message with the Cloudflare OS app already " +
          "gives a gadget every message. Connect it again without Always listening.");
      }
      if ((await appApi.findDirectMessage(self.id))?.id !== boundSpace) {
        throw new Error("This is not your direct message with the Cloudflare OS app.");
      }
    } else {
      if (space.externalUserAllowed === true) {
        throw new Error("This conversation allows people outside your organization, so a gadget can't answer in it.");
      }
      if (!await this.#hasJoined(self, boundSpace)) throw new Error("You are not a member of this conversation.");
    }
    await this.#requireAppOwner(boundSpace);
    return { space, self };
  }

  /**
   * Refuses, each refusal ending in `suffix`, unless the Chat app may still write in `spaceName` for
   * the connected person `self`: their account is still connected and grants this connection,
   * nobody else's gadgets answer there, and they are still in it.
   */
  async #requireAppAuthority(self: ChatUser, spaceName: string, suffix: string): Promise<void> {
    // Who they are, and whether another person's gadgets still hold the conversation, are asked of
    // Google first, so that whether they are in it is the last answer it gives; then, asking it
    // nothing, that nobody else's gadgets took the conversation over meanwhile and that their
    // credentials, and the grant they carry, held.
    await this.#getSelf();
    const credentialsId = this.#tokenCredentialsId;
    await this.#requireAppOwner(spaceName, suffix);
    if (!await this.#hasJoined(self, spaceName)) {
      throw new Error(`The person who connected this gadget is no longer in this Google Chat conversation.${suffix}`);
    }
    await this.#requireAppOwner(spaceName, suffix, false);
    const granted = await this.#account().getGrantedCredentialsId(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern);
    if (granted === undefined) throw new Error(GRANT_LOST + suffix);
    if (granted !== credentialsId) throw new Error(CREDENTIALS_CHANGED + suffix);
  }

  #boundSpaceName(): string | undefined {
    const spaceId = this.ctx.props.spaceId;
    return spaceId === undefined ? undefined : `spaces/${validateChatSpaceId(spaceId)}`;
  }

  #boundThreadName(): string | undefined {
    const { spaceId, threadId } = this.ctx.props;
    if (threadId === undefined) return undefined;
    if (spaceId === undefined) throw new Error("A Google Chat thread binding is missing its conversation.");
    return `spaces/${validateChatSpaceId(spaceId)}/threads/${validateChatThreadId(threadId)}`;
  }

  /**
   * The connected account's own Chat identity.
   *
   * The account's stable subject is pinned on first use, so a binding whose credentials later
   * follow a reconnect to a different Google account refuses to run instead of answering as
   * though it were still the original one — "my own messages" would otherwise silently mean
   * somebody else's.
   */
  async #getSelf(): Promise<ChatUser> {
    await this.#tokens.get({ reloadStored: true });
    return this.#self!;
  }

  async describe(): Promise<ResourceDescription> {
    const boundSpace = this.#boundSpaceName();
    if (boundSpace === undefined) {
      return {
        url: "https://chat.google.com/",
        title: "Google Chat",
        snippet: "Find conversations, read and search messages, and post as the connected account.",
        suggestedBindingName: "GOOGLE_CHAT",
        tsType: "ChatSession",
      };
    }
    const { app } = this.ctx.props;
    if (app) {
      const { space, self } = await this.#requireAppSpace();
      // An unnamed group chat is named after its people, as on any Chat connection.
      const spaceTitle = space.spaceType === "DIRECT_MESSAGE" ? "Direct message with Cloudflare OS"
        : space.displayName || (await describeConversation(
          this.#api(), chatSpaceInfoFromRaw(space), self.id)).name || "Google Chat conversation";
      // The Workshop keeps the connection once this answers: not one disconnected meanwhile.
      await this.#checkCredentials();
      let prompting = "";
      if (app.listenAll) {
        const who = app.allowedAskers === undefined ? "anyone in the conversation" : appAskers(app.allowedAskers, self.id);
        prompting = ` Always listening: its hook receives every message from ${who}, not just @mentions, and posts no ` +
          "automatic status messages. Replies follow the workspace's approval policy and may post without review.";
      } else if (space.spaceType !== "DIRECT_MESSAGE" && app.allowedAskers !== undefined) {
        prompting = ` Hooks on this connection can be prompted only by ${appAskers(app.allowedAskers, self.id)}.`;
      }
      return {
        url: space.spaceUri ?? `https://chat.google.com/room/${chatSpaceId(boundSpace)}`,
        title: `${spaceTitle} (bot: ${app.displayName})`,
        snippet: `Answers in Google Chat as the Cloudflare OS app, signed "${app.displayName}".${prompting}`,
        suggestedBindingName: "GOOGLE_CHAT_BOT",
        tsType: "ChatSpace",
        hookTsType: "ChatMessageHook",
      };
    }
    const api = this.#api();
    const space = await api.getSpace(boundSpace);
    const info = needsDescription(space)
      ? await describeConversation(api, space, (await this.#getSelf()).id) : space;
    const spaceTitle = info.name ??
      (info.type === "directMessage" ? "Google Chat direct message" : "Google Chat conversation");
    const boundThread = this.#boundThreadName();
    if (boundThread !== undefined) {
      if (!info.supportsThreads) throw new Error("This Google Chat conversation does not support threads.");
      // Hidden and deleted messages are dropped after Chat pages, so a page can come back empty.
      const [first] = await new CursorPager<ChatMessageInfo, ChatMessageInfo>({
        provider: "Google Chat",
        fetchPage: pageToken => api.listMessages(boundSpace, {
          threadName: boundThread, order: "oldestFirst", pageSize: 10, pageToken,
        }),
        buildEntries: async items => items,
        authorize: async () => {},
        maxProviderPagesPerCall: 3,
      }).next() ?? [];
      if (!first) throw new Error("This Google Chat thread has no messages this account can see.");
      const { threadId } = chatThreadParts(boundThread);
      const rootText = first.text.trim();
      let title = `Thread in ${spaceTitle}`;
      if (!first.isReply && rootText) title = `${spaceTitle}: ${previewText(rootText, 80)}`;
      else if (!first.isReply && first.cards.length > 0) {
        // A root a Chat app posted only cards in, as the Cloudflare OS app posts its gadgets'
        // messages, is named by its sender and its thread, never by anything its cards show, header
        // and collapsed sections included: Workshop shows this title to people outside the
        // conversation too.
        const sender = first.sender?.name?.trim();
        title = sender ? `${spaceTitle}: ${previewText(sender, 60)} (${threadId})` : `${title} (${threadId})`;
      }
      return {
        url: `https://chat.google.com/room/${chatSpaceId(boundSpace)}/${threadId}`,
        title,
        snippet: `Google Chat thread in ${spaceTitle}`,
        suggestedBindingName: "GOOGLE_CHAT_THREAD",
        tsType: "ChatThread",
        hookTsType: "ChatMessageHook",
      };
    }
    return {
      url: info.url ?? `https://chat.google.com/room/${chatSpaceId(boundSpace)}`,
      title: spaceTitle,
      snippet: `Google Chat conversation: ${spaceTitle}`,
      suggestedBindingName: "GOOGLE_CHAT_SPACE",
      tsType: "ChatSpace",
      hookTsType: "ChatMessageHook",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return CHAT_TYPES_CODE;
  }

  /**
   * A Chat bot connection lists both of its kinds, whether or not its conversation threads now: which
   * one a send is (see queueChatMessage()) follows the conversation's threading, which Google can
   * turn on in an existing DM or group chat, and asking Google here would fail the Workshop's list
   * of every connection's kinds whenever it failed.
   */
  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.ctx.props.app ? [APP_REPLY_ACTION, APP_POST_ACTION] : AUTO_APPROVABLE_ACTIONS;
  }

  async startSession(
    approvalQueue: RpcStub<ApprovalQueue>,
  ): Promise<ChatSession | ChatSpace | ChatThread> {
    const self = await this.#getSelf();
    const boundSpace = this.#boundSpaceName();
    const boundThread = this.#boundThreadName();
    let title = "Open a Google Chat session";
    if (boundSpace !== undefined) title = "Open a Google Chat conversation";
    if (boundThread !== undefined) title = "Open a Google Chat thread";
    await approvalQueue.authorizeObservation({
      title,
      description: boundSpace === undefined
        ? "Resolve the connected Google account behind this Chat connection."
        : `Resolve the connected Google account and open ${boundThread ?? boundSpace}.`,
      // What every read through this binding reports (see #context).
      subresources: boundSpace === undefined ? [chatAccountSubresource(self)] : spaceSubresources([boundSpace]),
    });
    const ctx = this.#context(self, approvalQueue);
    if (boundThread !== undefined) return new ChatThreadImpl(ctx, boundThread);
    return boundSpace === undefined
      ? new ChatSessionImpl(ctx)
      : new ChatSpaceImpl(ctx, boundSpace);
  }

  [restore](params: ChatHookParams): ChatHookDelivery {
    return new ChatHookDeliveryImpl(params,
      async approvalQueue => this.#context(await this.#getSelf(), approvalQueue),
      (queuedFor, messageName, credentialsId) =>
        this.ctx.exports.ChatHookDriver.getByName(params.spaceName).startQuestion(queuedFor, messageName, credentialsId),
      (queuedFor, messageName) =>
        this.ctx.exports.ChatHookDriver.getByName(params.spaceName).dropIfSuperseded(queuedFor, messageName),
      (delivery, credentialsId) =>
        this.ctx.exports.ChatHookDriver.getByName(params.spaceName).admitListenerDelivery(delivery, credentialsId));
  }

  /** What every capability of this connection shares, over one approval queue. */
  #context(self: ChatUser, approvalQueue: RpcStub<ApprovalQueue>): ChatContext {
    const boundSpace = this.#boundSpaceName();
    const { app } = this.ctx.props;
    // Before the queue is duplicated, so that an app switched off leaves no duplicate behind.
    const ownerName = self.name?.replace(/\s+/g, " ").trim() || undefined;
    const appContext: ChatContext["app"] = app && {
      api: this.#appApi(), appName: chatAppName(this.env), ...(ownerName ? { ownerName } : {}),
      displayName: app.displayName, connectionId: this.#connectionId(), listenAll: !!app.listenAll,
      // The credentials `self` was confirmed under, read together with it.
      credentialsId: this.#tokenCredentialsId, checkAccess: this.#checkCredentials,
      queued: (spaceName, threadName, queuedAt, messageId, actionId) => this.#tellDriver(spaceName,
        (driver, connectionId) => driver.queued(connectionId, threadName, queuedAt, messageId, actionId)),
    };
    // A whole-account binding reaches what only the connected account may see (see addObserver),
    // so every read through it reports only the account, including nested capabilities and hooks.
    const queue = new SharedApprovalQueue(approvalQueue.dup(),
      boundSpace === undefined ? [chatAccountSubresource(self)] : undefined);
    return {
      api: this.#api(),
      queue,
      store: new ChatStore(this.ctx.storage),
      self,
      ...(boundSpace !== undefined ? { boundSpace } : {}),
      subscribe: (spaceName, threadName, hook, options) =>
        this.#subscribe(queue, self, spaceName, threadName, hook, options),
      ...(appContext ? { app: appContext } : {}),
    };
  }

  async #subscribe(
    queue: SharedApprovalQueue, self: ChatUser, spaceName: string, threadName: string | undefined,
    hook: RpcStub<ChatMessageHookTarget>, options: ChatSubscribeOptions,
  ): Promise<void> {
    const { app } = this.ctx.props;
    let appSpace: ChatSpaceRaw | undefined;
    if (app) {
      // Its hook is told what is addressed to its gadget in the whole conversation, by the app.
      if (threadName !== undefined) throw new Error("A Chat bot connection subscribes to its whole conversation.");
      if (options.includeOwnMessages) throw new Error("includeOwnMessages is not available on a Chat bot connection.");
      appSpace = (await this.#requireAppSpace()).space;
    }
    if ((!app || app.listenAll) && !chatHooksConfigured(this.env)) throw new Error(HOOKS_NOT_CONFIGURED);
    const params: ChatHookParams = { spaceName, ...(threadName !== undefined ? { threadName } : {}) };
    using delivery: RpcStub<ChatHookDelivery> = await this.ctx.restore(params);
    // Its owner's direct message with the app has no one else to allow.
    const allowedAskers = appSpace?.spaceType === "DIRECT_MESSAGE" ? undefined : app?.allowedAskers;
    const controller = this.ctx.exports.ChatHookController({ props: {
      ...params,
      key: crypto.randomUUID(),
      authority: self.id,
      userObjectId: this.ctx.props.userObjectId,
      ...(options.includeOwnMessages ? { includeOwnMessages: true } : {}),
      ...(app ? {
        app: {
          connectionId: this.#connectionId(), slug: chatBotSlug(app.displayName), displayName: app.displayName,
          ...(appSpace?.spaceType === "DIRECT_MESSAGE" ? { dm: true } : {}),
          ...(allowedAskers !== undefined ? { allowedAskers } : {}),
          ...(app.listenAll ? { listenAll: true, threaded: spaceSupportsThreads(appSpace!) } : {}),
        },
      } : {}),
      delivery,
    } });
    const appName = chatAppName(this.env);
    if (app?.listenAll) {
      const who = allowedAskers === undefined ? "anyone in that conversation" : appAskers(allowedAskers, self.id);
      await queue.bindHook(controller, hook, {
        title: "Listen to every message in a Google Chat conversation",
        description: `Call this hook with every new message in ${spaceName} from ${who}, not just those that @mention ` +
          `the ${appName} app. It can read that conversation as you and reply as the app, signed ` +
          `"${app.displayName}". Replies follow this workspace's approval policy, so they may post without your ` +
          "review. The app posts no automatic status messages for it, even while a reply waits for your approval.",
      });
      return;
    }
    if (app) {
      await queue.bindHook(controller, hook, {
        title: `Answer in Google Chat as the ${appName} app`,
        description: `Call this hook with each message that @mentions the ${appName} app in ${spaceName}, ` +
          `or is sent to it directly there, from ${allowedAskers === undefined
            ? "anyone in that conversation" : `${appAskers(allowedAskers, self.id)} in that conversation`}. ` +
          "It can read that conversation as you and queue replies as the app, signed " +
          `"${app.displayName}", for approval. While a question waits, the app also posts and updates ` +
          `a public status message there, signed "${app.displayName}", saying it is thinking, still ` +
          "working, waiting for your approval, sending, or was not allowed to post, without asking you.",
      });
      return;
    }
    const where = threadName ?? spaceName;
    const watched = threadName === undefined ? "conversation" : "thread";
    const delivered = options.includeOwnMessages
      ? `each new message in ${where}, including those ${userLabel(self)} writes in Google Chat`
      : `each new message anyone else posts in ${where}`;
    await queue.bindHook(controller, hook, {
      title: "Watch for new Google Chat messages",
      description: `Call this hook with ${delivered}, letting it read that ${watched} and queue writes ` +
        "there for approval.",
    });
  }

  async applyAction(actionId: number): Promise<void> {
    const store = new ChatStore(this.ctx.storage);
    const action = store.get(actionId);
    if (!action) throw new Error(`Unknown pending Google Chat action: ${actionId}`);
    store.markSubmitted(actionId);
    await this.#exclusively(actionId, async () => {
      let revert: ChatRevertInfo;
      try {
        revert = await this.#perform(store, actionId, action, await this.#getSelf());
      } catch (error) {
        // The post waits for approval again, as the action does, so its questions' status
        // messages no longer wait on it being sent.
        if (this.ctx.props.app && action.type === "sendMessage") {
          const threadName = action.threadName === undefined ? undefined : store.threadName(action.threadName);
          await this.#tellDriver(action.spaceName, (driver, connectionId) =>
            driver.applyFailed(connectionId, threadName, action.submittedAt, action.replyToMessage, actionId));
        }
        throw error;
      }
      store.setRevert(actionId, revert);
      store.remove(actionId);
    });
  }

  async #exclusively<T>(actionId: number, run: () => Promise<T>): Promise<T> {
    if (this.#inFlight.has(actionId)) throw new Error("This Google Chat action is already in progress.");
    this.#inFlight.add(actionId);
    try {
      return await run();
    } finally {
      this.#inFlight.delete(actionId);
    }
  }

  /**
   * Where a send to exactly some people posts, and what an earlier attempt posted there, if Google
   * shows it. A conversation the send creates is created on its first apply: a retry reuses it
   * whether or not its response arrived, and sends to the same people share one. Either way the
   * send posts only while they are exactly who else is in the conversation, which is checked just
   * before posting.
   */
  async #conversationFor(
    api: ChatApi, store: ChatStore, actionId: number, action: ChatSendMessageAction, recipients: readonly string[],
  ): Promise<{ spaceName: string; posted?: ChatMessageInfo }> {
    const { spaceName, newConversation: conversation } = action;
    if (conversation && pendingSpaceRequestId(spaceName) !== undefined) {
      const people = recipients.toSorted().join(",");
      const created = await this.#settingUp.run(people,
        () => openConversation(api, store, actionId, people, conversation));
      store.setConversation(conversation.requestId, people, created);
      // A send that joined another's setup still carries any mark from its own earlier attempt.
      store.clearAttempt(actionId);
      return { spaceName: created };
    }
    const retried = store.wasAttempted(actionId);
    if (retried) {
      // A post an earlier attempt made is sent, whoever is in the conversation now.
      const posted = await earlierPost(api, store, actionId, spaceName, action);
      if (posted) return { spaceName, posted };
    }
    return { spaceName };
  }

  /** Send one action to Google, returning what a later revert needs to know. */
  async #perform(
    store: ChatStore,
    actionId: number,
    action: ChatAction,
    self: ChatUser,
  ): Promise<ChatRevertInfo> {
    const { app } = this.ctx.props;
    // A Chat bot connection writes only as the Chat app, which may undo only its own messages.
    const api = app ? this.#appApi() : this.#api();
    const scope = { store, boundSpace: this.#boundSpaceName(), boundThread: this.#boundThreadName() };
    const retried = store.wasAttempted(actionId);
    const readTarget = (name: string) => api.getMessage(name).catch((error: unknown) => {
      throw isChatMessageGone(error) ? deletedTarget(store, actionId, error) : error;
    });
    if (action.type === "addReaction" || action.type === "removeReaction") {
      requireOldestChange(store, actionId, action, other => "emoji" in other &&
        other.messageName === action.messageName && other.emoji === action.emoji);
    }
    switch (action.type) {
      case "sendMessage": {
        const threadName = action.threadName === undefined
          ? undefined : resolveThread(scope, action.threadName).name;
        requireInScope(scope, action.spaceName);
        // Approved, so its questions no longer wait on their owner, however long Google takes. A
        // thread not yet created, which this send then refuses, holds no question.
        if (app) {
          await this.#tellDriver(action.spaceName, (driver, connectionId) =>
            driver.applying(connectionId, threadName, action.submittedAt, action.replyToMessage, actionId));
        }
        // A Chat bot connection writes as the app, so each upload and each attempt at the post
        // checks just before it goes out that the app may still write here for this person.
        const appAuthority = app && (async (mayHavePosted: boolean) => {
          try {
            await this.#requireAppAuthority(self, action.spaceName, " Deny this message.");
          } catch (error) {
            if (!(error instanceof Error)) throw error;
            // Refused before anything went out. After an attempt whose outcome is unknown, though, a
            // failed check must not read as Google refusing the post, which would clear the attempt mark.
            throw mayHavePosted ? new Error(error.message, { cause: error })
              : new UnsentWriteError(error.message, { cause: error });
          }
        });
        if (threadName && pendingThreadActionId(threadName) !== undefined) {
          throw new Error("Send the thread's root message before its replies.");
        }
        const recipients = action.newConversation?.members.map(member => member.id) ?? action.recipients;
        const { spaceName, posted } = recipients
          ? await this.#conversationFor(api, store, actionId, action, recipients)
          : {
            spaceName: action.spaceName,
            // Retried, a send would upload its files again only for Chat to return the message
            // they were already posted in.
            posted: retried && action.attachments?.length
              ? await earlierPost(api, store, actionId, action.spaceName, action) : undefined,
          };
        const needsThread = threadName !== undefined || action.startsThread === true;
        // A Chat bot connection posts only cards, every one of its sends queued with its card.
        const { card } = action;
        if (app && !card) throw new Error("This Chat bot reply is missing its card payload. Deny this message.");
        const payload = card ? sendCard({ ...action, card }) : { text: action.text };
        const post = async () => {
          if (store.filesReleased(actionId)) {
            throw new Error("This message's files were cleared to make room for later messages, since its " +
              "submission for approval was never confirmed. Deny it and send it again.");
          }
          // A send to exactly some people must reach only them, so each upload and each attempt at
          // the post checks who is in the conversation once its token is in hand, just before it
          // goes out. Google has no create that holds only while the members are unchanged, so
          // someone added between the check and the request still receives it.
          const exactAudience = recipients ? (async (mayHavePosted: boolean) => {
            let exact: boolean;
            try {
              exact = await hasExactly(api, spaceName, recipients);
            } catch (error) {
              // An attempt whose check failed was never sent, and unless one before it had an
              // unknown outcome, nothing was posted. After one that did, a failed check must not
              // read as Google refusing the post, which would clear the attempt mark.
              if (!mayHavePosted) {
                throw new UnsentWriteError("Couldn't check who is in this Google Chat conversation, so " +
                  `this attempt posted nothing.${retried ? " An earlier attempt may already have posted it." : ""}`,
                  { cause: error });
              }
              if (!(error instanceof ChatApiError)) throw error;
              throw new Error("Couldn't check who is in this Google Chat conversation before trying " +
                "the post again. An earlier attempt may already have posted it.", { cause: error });
            }
            if (exact) return;
            // An attempt it refuses was never sent.
            if (!mayHavePosted) throw new UnsentWriteError(audienceChanged(retried));
            throw new Error(audienceChanged(true));
          }) : undefined;
          const beforeSend = async (mayHavePosted: boolean) => {
            await appAuthority?.(mayHavePosted);
            await exactAudience?.(mayHavePosted);
          };
          // Uploads go to the conversation the message is posted to. Google is expected not to show
          // one until a message attaches it, though no live conversation has confirmed that yet, so
          // one a lost response leaves behind is simply uploaded again.
          const attachments: ChatAttachmentDataRef[] = [];
          for (const { filename, mimeType, file } of action.attachments ?? []) {
            const content = await store.readAttachment(file);
            attachments.push(await this.#spaceWrites.run(spaceName, () => api.uploadAttachment(
              spaceName, { filename, mimeType, content },
              // An upload posts nothing, so each of its attempts is checked as a first one.
              { beforeSend: () => beforeSend(false) })));
          }
          // A send with files waits its turn for its post as for its uploads; any other send only notes it.
          const { id } = await this.#spaceWrites[attachments.length > 0 ? "run" : "note"](spaceName,
            // The request id makes Chat itself idempotent, so a retry after a lost response returns
            // the message the first attempt created rather than posting a second one.
            () => store.attemptWrite(actionId, () => api.createMessage(spaceName, {
              ...payload,
              ...(threadName !== undefined ? { threadName } : {}),
              ...(attachments.length > 0 ? { attachments } : {}),
            }, {
              requestId: action.requestId,
              messageId: clientMessageId(action),
              beforeSend,
            })));
          // A replayed create echoes the request, not the message Chat stored.
          return readTarget(id);
        };
        const created = posted ?? await post();
        try {
          if (needsThread && !created.threadId) throw new Error("Google Chat did not return the created message's thread.");
          if (threadName !== undefined && created.threadId !== threadName) {
            throw new Error("Google Chat posted this reply outside its thread.");
          }
          requireMessageInScope(scope, created);
        } catch (error) {
          logger.warn("taking back a Google Chat message posted outside its request", {
            event: "chat.send.taken_back", actionId, messageId: created.id, error,
          });
          try {
            await deleteMessageIfPresent(api, this.#spaceWrites, created.id);
          } catch (deleteError) {
            logger.error("failed to take back a Google Chat message posted outside its request", {
              event: "chat.send.take_back.failed", actionId, messageId: created.id, error: deleteError,
            });
            throw new Error("Google Chat posted this message outside its requested conversation or thread, " +
              "and removing it failed. Delete it in Google Chat.", { cause: deleteError });
          }
          store.clearAttempt(actionId);
          throw error;
        }
        store.setSentMessage(actionId, created);
        store.rebaseEdits(spaceName, created.id, action.text, created.formattedText);
        // Its time, when Google gave one, and when the gadget queued it, tell the questions it
        // answered from those asked since.
        if (app) {
          const replyTime = created.createdAt.valueOf() || undefined;
          await this.#tellDriver(spaceName, (driver, connectionId) =>
            driver.answered(connectionId, threadName, replyTime, action.submittedAt, action.replyToMessage, actionId));
        }
        return { type: "sentMessage", messageName: created.id };
      }
      case "updateMessage": {
        const target = resolveMessage({ store }, action.messageName);
        if ("queued" in target) throw new Error("Post the message before applying its edits.");
        requireOldestChange(store, actionId, action, other =>
          other.type === "updateMessage" && other.messageName === target.committed);
        const current = await readTarget(target.committed);
        requireMessageInScope(scope, current);
        let text = current.formattedText;
        if (text === action.text && !retried) return { type: "none" };
        if (text !== action.text) {
          // A retry can't tell Chat's rendering of its own lost write from an outside edit.
          if (!retried && text !== action.previousText) {
            throw new Error(
              "This message was edited in Google Chat after this change was queued, so applying it " +
              "would overwrite that edit. Reject this change and edit the message again.");
          }
          text = await this.#spaceWrites.note(spaceOf(target.committed),
            () => store.attemptWrite(actionId, () => api.updateMessageText(target.committed, action.text)));
        }
        store.rebaseEdits(chatActionSpaceName(action), target.committed, action.text, text);
        return {
          type: "updatedMessage", messageName: target.committed, previousText: action.previousText, text,
        };
      }
      case "addReaction": {
        // Re-fetching the message re-runs the private-message check at apply time.
        requireMessageInScope(scope, await readTarget(action.messageName));
        // Adding a reaction twice is an error, so a retry reuses the one already there.
        const existing = await api.findOwnReaction(action.messageName, action.emoji, self.id);
        if (existing) return retried ? { type: "addedReaction", reactionName: existing.id } : { type: "none" };
        const reaction = await store.attemptWrite(actionId,
          () => api.createReaction(action.messageName, action.emoji));
        return { type: "addedReaction", reactionName: reaction.id };
      }
      case "removeReaction": {
        requireMessageInScope(scope, await readTarget(action.messageName));
        const existing = await api.findOwnReaction(action.messageName, action.emoji, self.id);
        const removed = { type: "removedReaction", messageName: action.messageName, emoji: action.emoji } as const;
        if (!existing) return retried ? removed : { type: "none" };
        // Deleting a reaction counts against the conversation's write quota; adding one doesn't.
        await this.#spaceWrites.note(spaceOf(action.messageName),
          () => store.attemptWrite(actionId, () => api.deleteReaction(existing.id)));
        return removed;
      }
      default:
        action satisfies never;
        throw new Error("Unknown Google Chat action.");
    }
  }

  async rejectAction(actionId: number): Promise<void | { restart?: boolean }> {
    const store = new ChatStore(this.ctx.storage);
    const action = store.get(actionId);
    store.markSubmitted(actionId);
    // No record: the overseer still lists this action as pending, but we hold nothing for it. Most
    // often an apply ran here and removed the record, but its reply was lost before the overseer
    // recorded it, so the write may already be in Google. Nothing here can be withdrawn or undone,
    // and throwing would leave the overseer's record pending for good, with every discard failing
    // the same way. So the reject succeeds as a no-op, as the kit's journal does, and the overseer
    // marks the action rejected.
    if (!action) return;
    if (this.#inFlight.has(actionId)) {
      throw new Error("This Google Chat action is being applied and can no longer be rejected.");
    }
    // Later actions in the same conversation were written against a simulation that included
    // this one, so the gadget has to start again.
    const restart = store.hasLaterInSpace(actionId, chatActionSpaceName(action));
    const attempted = action.type === "sendMessage" && store.wasAttempted(actionId);
    if (attempted) store.markWithdrawnAttempt(actionId);
    store.remove(actionId);
    if (this.ctx.props.app && action.type === "sendMessage") {
      const threadName = action.threadName === undefined ? undefined : store.threadName(action.threadName);
      const messageName = `${action.spaceName}/messages/${clientMessageId(action)}`;
      // A question asked after the gadget queued this post is not one it was denied for.
      await this.#tellDriver(action.spaceName, (driver, connectionId) => attempted
        ? driver.withdrawn(connectionId, threadName, messageName, action.submittedAt, action.replyToMessage, actionId)
        : driver.declined(connectionId, threadName, action.submittedAt, action.replyToMessage, actionId));
    }
    return restart ? { restart } : undefined;
  }

  /**
   * Tell the conversation's driver, by `tell`, that a post of this Chat bot connection's was
   * queued for approval, is being sent, failed to be sent, was sent, or was denied, so that it
   * updates the status messages of the questions the post answers there (see
   * ChatHookDriver.answered()). Best effort: the post's outcome stands either way.
   */
  async #tellDriver(spaceName: string,
                    tell: (driver: DurableObjectStub<ChatHookDriver>, connectionId: string) => Promise<unknown>,
  ): Promise<void> {
    try {
      await tell(this.ctx.exports.ChatHookDriver.getByName(spaceName), this.#connectionId());
    } catch (error) {
      logger.warn("failed to update the Chat app's notes on a question", { event: "chat.app.note.failed", error });
    }
  }

  async revertAction(actionId: number): Promise<RevertResult> {
    const store = new ChatStore(this.ctx.storage);
    const info = store.getRevert(actionId);
    if (!info) {
      return {
        message:
          "This Google Chat action can no longer be undone automatically. Undo it in Google Chat.",
      };
    }
    return this.#exclusively(actionId, async () => {
      try {
        const self = await this.#getSelf();
        const { app } = this.ctx.props;
        // The app deletes with its own credentials, only while it may still write here for this
        // person, which each attempt at the delete checks just before it goes out.
        const result = await undo(app ? this.#appApi() : this.#api(), this.#spaceWrites, self, info,
          app && (() => this.#requireAppAuthority(self, this.#boundSpaceName()!, "")));
        if (result) return result;
      } catch (error) {
        if (!isChatMessageGone(error)) throw error;
      }
      store.clearRevert(actionId);
    });
  }

  /**
   * Observer admission.
   *
   * A whole-account binding reaches direct messages and every conversation the owner belongs to,
   * so there is nothing a collaborator could be verified against — strategy A, always refuse.
   * Single-space and single-thread bindings are strategy B: the collaborator's own account must be
   * able to open the conversation, since Google's access control for a thread is its space's.
   * A space binding also lists members, which a space can restrict to managers, so the
   * collaborator must be able to list them too; a thread binding exposes no members.
   *
   * Reads now report what they depend on (see verifyObserverAccess), so these checks are kept for
   * the reads made before they did, which recorded nothing to check them by.
   */
  async addObserver(_id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    const boundSpace = this.#boundSpaceName();
    if (boundSpace === undefined) {
      throw new Error(
        "A whole-account Google Chat connection covers direct messages and every conversation " +
        "the owner belongs to, so it cannot be shared with collaborators. Connect a single " +
        "conversation instead.");
    }
    const verifier = user as unknown as Fetcher<GoogleVerifierApi>;
    const members = this.#boundThreadName() === undefined;
    if (!(await verifier.hasChatSpaceAccess(boundSpace, { members }))) {
      throw new Error(`This collaborator cannot access the Google Chat conversation${members ? " or its members" : ""}.`);
    }
  }

  async removeObserver(_id: string): Promise<void> {}

  /**
   * Checks the subresources this binding's reads report (see chatSubresourceId), failing the whole
   * call for any other ID. Each observer's UserAccount answers whether their own account can open
   * each conversation or list its members, or is the connected account itself, reusing recent
   * answers (see UserAccount.checkSubresourceAccess).
   */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    for (const id of subresources) parseChatSubresource(id);
    return verifyGoogleSubresourceAccess(observers, subresources);
  }
}
