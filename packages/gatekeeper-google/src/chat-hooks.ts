// Google Chat new-message hooks: a Workspace Events subscription per (Google account, space),
// delivered through Pub/Sub push to `POST {BASE_URL}/pubsub`.
//
// `ChatSpace.subscribeNewMessages()` runs in the connection's facet, which mints a persistent stub
// to itself for delivery (an entry's `reply()` queues an action in the facet's storage, so the
// facet must build it) and binds a `ChatHookController` carrying that stub in its props. The
// controller is a loopback entrypoint rather than the facet because removing a connection deletes
// the facet in the same turn as it fires the unawaited `disable()`, which therefore only reaches a
// controller living outside the facet.
//
// One `ChatHookDriver` per space holds its enabled hooks and subscriptions, collapses duplicate
// pushes, and retries failed deliveries from its alarm.
//
// A Chat bot connection's hook (one whose registration carries `app`) has no subscription: the
// driver queues for it the messages the Chat app's endpoint hands to ingestAppMessage() that are
// addressed to its gadget, and never what Pub/Sub pushes.

import { DurableObject, RpcTarget, WorkerEntrypoint, type RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { HookRegistry, type HookCapabilities, type HookDelivery } from "@gadgets/gatekeeper-kit/hook-registry";
import { SingleFlight } from "@gadgets/gatekeeper-kit/single-flight";
import type { HookController, HookInitiator, HookTargetMetadata } from "@gadgets/workshop-shared/gatekeeper";
import { fetchWithAuthRetry, type AccessTokenProvider } from "./auth-retry";
import {
  ChatApi, ChatApiError, DeletedChatMessageError, chatApiFailure, type ChatMessageRaw, type ChatSpaceRaw, type ChatUserRaw,
} from "./chat-api";
import { resolveAddressee, type Addressee } from "./chat-addressing";
import { chatAppConfigured, chatAppTokens, type ChatAppEnv } from "./chat-app";
import {
  MAX_PICKER_BUTTONS, accessDeniedCard, botStatusCard, connectSpaceCard, gadgetHelpCard, gadgetPickerCard,
  gadgetPickerResolvedCard, parseWorkshopUrl, type ChatAppCard, type ChatCardV2,
} from "./chat-app-cards";
import type { ChatMessageHook } from "./chat-types";
import { getBaseUrl, type GoogleOAuthEnv } from "./oauth";
import { obsContext } from "./observability";
import type { PushHooksEnv } from "./pubsub-push";

const logger = obsContext.createLogger({ component: "gatekeeper.google.chat-hooks", vendorId: "google" });

type Env = Cloudflare.Env & PushHooksEnv & ChatAppEnv & GoogleOAuthEnv;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export type ChatMessageHookTarget = RpcTarget & ChatMessageHook;

/** Where a hook delivers, sealed into its delivery stub by the facet's `ctx.restore()`. */
export type ChatHookParams = { spaceName: string; threadName?: string };

/** A queued message, with the question it was addressed with when something addressed it to the hook. */
export type ChatHookMessage = ChatMessageRaw & { prompt?: string };

/** What a hook's delivery stub reaches: the connection's facet, narrowed to delivering. */
export type ChatHookDelivery = HookDelivery<ChatMessageHookTarget, ChatHookMessage>;

/** Everything a hook needs once enabled, captured when the facet binds it. */
export type ChatHookProps = ChatHookParams & {
  key: string;
  /** `users/{id}`: the Google account the facet has pinned. */
  authority: string;
  userObjectId: string;
  /** Also deliver what the account writes in Google Chat (see `ChatSubscribeOptions`). */
  includeOwnMessages?: boolean;
  /**
   * Set for a Chat bot connection's hook: the connection, which outlives its hooks' keys, and
   * what its gadget is addressed by and signs its replies with. `dm` when the conversation is its
   * owner's direct message with the app, which they never leave. `allowedAskers`, when set, are the
   * only people (`users/{id}`) besides its owner who may prompt it; anyone may otherwise.
   */
  app?: { connectionId: string; slug: string; displayName: string; dm?: boolean; allowedAskers?: readonly string[] };
  delivery: RpcStub<ChatHookDelivery>;
};

@validateRpc()
export class ChatHookController extends WorkerEntrypoint<Env, ChatHookProps>
    implements HookController<ChatMessageHookTarget> {
  async enable(initiator: Fetcher<HookInitiator<ChatMessageHookTarget>>,
               _target: HookTargetMetadata): Promise<void> {
    const { key, delivery, ...registration } = this.ctx.props;
    await this.#driver().register(key, registration, {
      // @ts-expect-error Worker RPC's mapped types can't relate a stub taking an ApprovalQueue to itself.
      delivery,
      initiator,
    });
  }

  async disable(): Promise<void> {
    await this.#driver().unregister(this.ctx.props.key);
  }

  #driver() {
    return this.ctx.exports.ChatHookDriver.getByName(this.ctx.props.spaceName);
  }
}

// ── Driver ──────────────────────────────────────────────────────────

/** A subscription that includes resource data lives at most 4 hours. */
const RENEW_INTERVAL_MS = 3 * HOUR_MS;
/** Leaves several retries of a failed renewal within the hour before the subscription lapses. */
const RENEW_RETRY_MS = 15 * MINUTE_MS;
/**
 * How often each account with hooks here is asked again whether it knows of this driver: hooks its
 * disconnect failed to drop stay until then, when it answers no.
 */
const TRACKING_RECHECK_MS = 24 * HOUR_MS;

type Registration = Omit<ChatHookProps, "key" | "delivery"> & {
  /**
   * Minted for each registering of a Chat bot hook. Turning a hook off and on again registers it
   * under the same key, so this tells a check begun before that which registration it was about.
   */
  generation?: string;
};
type Capabilities = HookCapabilities<ChatMessageHookTarget, ChatHookMessage>;
type Subscription = { name: string; expireTime: number; renewAt: number };

const subscriptionKey = (authority: string) => `sub:${authority}`;
/** When the account last confirmed it knows this driver holds hooks of its (see UserAccount.trackHookDriver()). */
const trackedKey = (userObjectId: string) => `tracked:${userObjectId}`;
/** Set when a disconnected account's hooks are dropped, so that an enable it was making is refused. */
const forgottenKey = (userObjectId: string) => `forgotten:${userObjectId}`;

const DISCONNECTED = "This Google account has been disconnected.";
export const ANOTHER_OWNER = "Someone else's gadget already answers as the Cloudflare OS app in this conversation. " +
  "Only one person's gadgets can answer in a conversation.";

/**
 * How long a yes, that a hook's owner is still in the conversation, is trusted: a burst of
 * questions, and delivering each, asks Google once, and a person who leaves can still prompt
 * their gadget for at most this long.
 */
const OWNER_CHECK_TTL_MS = 10_000;
const MEMBERSHIP_CHECK_EXPIRED = "Chat membership check expired.";
/** An answer to a check begun before the owner's hooks here changed, or the app was removed. */
const MEMBERSHIP_CHECK_RESET = "Chat membership check reset.";
/**
 * Set while no check with the app's own access has found the app in the conversation since its
 * first gadget here was enabled, or since the app was removed from it.
 */
const APP_CHECK_REQUIRED = "appCheckRequired";

/**
 * The gadget a thread's addressed messages last went to, which its bare mentions follow, and when
 * Google says the message that routed it was written, so that a late event does not route it back.
 */
type Route = { connectionId: string; at: number; messageTime?: number };
const ROUTE = "route:";
const routeKey = (threadName: string) => `${ROUTE}${threadName}`;
/** How long a thread's route outlives the last message routed by it. */
const ROUTE_TTL_MS = 7 * 24 * HOUR_MS;

/** How long a question shows THINKING before its status message says STILL_WORKING. */
const NOTE_DELAY_MS = 60_000;
/**
 * How long a reply queued for approval waits before the question's status message says so, so
 * that a reply approved at once, as one always approved is, deletes it without that showing.
 */
const APPROVAL_WAIT_DELAY_MS = 2_000;
/**
 * How long a post applying() was told of counts as being sent, should the call that ends it be
 * lost: longer than any send takes Google.
 */
const SENDING_TTL_MS = 2 * MINUTE_MS;
/** How long after it was asked a question still unanswered is closed, saying NO_ANSWER. */
const NOTE_TTL_MS = 24 * HOUR_MS;
/** At most this many notes are written to Google in one alarm; the rest are due at once after it. */
const MAX_NOTES_PER_SWEEP = 10;
/** How long one alarm's writes of notes may take before they are given up on, to be tried again. */
const NOTE_SWEEP_BUDGET_MS = 10_000;
/**
 * How long a question, an answer, a denial or a send's withdrawal waits for its notes to be
 * written before returning, leaving the rest to the alarm.
 */
const INLINE_SETTLE_BUDGET_MS = 5_000;
/** How long a settled note's write to Google is tried again before the note is given up on. */
const SETTLE_TTL_MS = HOUR_MS;

// What a question's status message says, under its gadget's name, while it waits.
type Stage = "thinking" | "stillWorking" | "waitingApproval";
// What it says once the question is closed with no answer.
const NOT_ALLOWED = "This bot was not allowed to post its response.";
const NO_ANSWER = "No answer is coming for this question.";

/**
 * A question queued for a gadget at `askedAt`, under `note:{messageName}`, sent at `messageTime`
 * when Google said. Its status message, public in its thread and headed by the gadget's
 * `displayName`, is posted at once as THINKING: `creating` names it, by the client-assigned name
 * the post asks for, from before it is sent until Google confirms it as `posted`, and `shown` is
 * the stage it last said. It says STILL_WORKING NOTE_DELAY_MS on, unless the gadget queued a reply
 * first, when it says WAITING_APPROVAL from APPROVAL_WAIT_DELAY_MS after `approvalQueuedAt`, the
 * first of the replies still waiting for approval, `pendingActions` (by action ID), was queued.
 * While any reply is being sent, `applyingActions`, it says what it said. It is settled at
 * `settledAt` by an `outcome`:
 * - "answered": a reply was sent, so the status message is deleted;
 * - "declined": the last reply waiting was denied, so it says NOT_ALLOWED;
 * - "expired": none came NOTE_TTL_MS after the question, so it says NO_ANSWER;
 * - "uncertain": a reply denied after an attempt to send it is looked for as `checkMessageName`,
 *   which decides between answered and, unless another reply is still waiting, declined.
 * A failed write is tried again at `retryAt`. A settled row stays until Google has taken what
 * settles it, for SETTLE_TTL_MS.
 */
type Note = {
  spaceName: string; connectionId: string; threadName?: string; dm: boolean;
  /** Absent from rows stored before it was. */
  displayName?: string;
  messageTime?: number;
  /** Absent from rows stored before it was, which have `dueAt`, NOTE_DELAY_MS later, instead. */
  askedAt?: number; dueAt?: number;
  /** Never empty: absent instead, as is `approvalQueuedAt` without `pendingActions`. */
  pendingActions?: number[]; approvalQueuedAt?: number; applyingActions?: number[];
  shown?: Stage; retryAt?: number; creating?: string; posted?: string;
  outcome?: "answered" | "declined" | "expired" | "uncertain"; settledAt?: number; checkMessageName?: string;
};
const NOTE = "note:";
const noteKey = (messageName: string) => `${NOTE}${messageName}`;
const askedAt = (note: Note) => note.askedAt ?? note.dueAt! - NOTE_DELAY_MS;

/** `note` with the reply `actionId` no longer waiting for approval, nor being sent. */
function withoutAction(note: Note, actionId: number): Note {
  const { pendingActions, approvalQueuedAt, applyingActions, ...rest } = note;
  const pending = pendingActions?.filter(id => id !== actionId) ?? [];
  const applying = applyingActions?.filter(id => id !== actionId) ?? [];
  return {
    ...rest,
    ...(pending.length > 0 ? { pendingActions: pending, approvalQueuedAt } : {}),
    ...(applying.length > 0 ? { applyingActions: applying } : {}),
  };
}

/** `note` with the reply `actionId` waiting for approval, from `now` unless another already was. */
const awaitingApproval = (note: Note, actionId: number, now: number): Note =>
  ({ ...note, pendingActions: [...note.pendingActions ?? [], actionId], approvalQueuedAt: note.approvalQueuedAt ?? now });

/** Whether a reply of `actionId` waits for approval for `note`, or is being sent. */
const tracks = (note: Note, actionId: number) =>
  note.pendingActions?.includes(actionId) === true || note.applyingActions?.includes(actionId) === true;

/** The stage a waiting question's status message is to say at `now`. */
function stageDue(note: Note, now: number): Stage {
  if (note.applyingActions !== undefined) return note.shown ?? "thinking";
  // Not STILL_WORKING just before WAITING_APPROVAL.
  if (note.approvalQueuedAt !== undefined) {
    return now >= note.approvalQueuedAt + APPROVAL_WAIT_DELAY_MS ? "waitingApproval" : note.shown ?? "thinking";
  }
  return now >= askedAt(note) + NOTE_DELAY_MS ? "stillWorking" : "thinking";
}

/** When the stage due next differs from the one its status message says. */
function stageChangesAt(note: Note): number {
  if (note.applyingActions !== undefined) return Infinity;
  if (note.approvalQueuedAt !== undefined) {
    return note.shown === "waitingApproval" ? Infinity : note.approvalQueuedAt + APPROVAL_WAIT_DELAY_MS;
  }
  return note.shown === "stillWorking" ? Infinity : askedAt(note) + NOTE_DELAY_MS;
}

/** When a note next needs a write to Google: to its status message, to settle it, or to close it. */
function noteDueAt(note: Note): number {
  const closesAt = askedAt(note) + NOTE_TTL_MS;
  if (note.outcome !== undefined) {
    const givenUpAt = (note.settledAt ?? closesAt) + SETTLE_TTL_MS;
    return Math.min(note.retryAt ?? givenUpAt, givenUpAt);
  }
  return Math.min(note.retryAt ?? (note.posted === undefined ? askedAt(note) : stageChangesAt(note)), closesAt);
}

/** A status message's card at `stage`: its gadget's name, then where the question stands. */
function stageCard(note: Note, stage: Stage): ChatAppCard {
  const text = { thinking: "Thinking...", stillWorking: "Still working...",
    waitingApproval: "Finished. Waiting for owner approval to post" }[stage];
  return botStatusCard({ displayName: note.displayName, text, waitingChip: stage === "waitingApproval" });
}

/**
 * When a message the Chat app was sent was queued for a gadget, or refused, so that a resend of it
 * is not routed again: its time, for a question queued; for a refusal, with the refusal its asker
 * has yet to be told of, or `true` once told.
 */
const seenKey = (messageName: string) => `seen:${messageName}`;
type SeenEntry = number | { at: number; denied: "none" | "gadget" | true };
const seenTime = (entry: SeenEntry | undefined): number | undefined => typeof entry === "number" ? entry : entry?.at;
/** How long a routed message's resends are recognized, as long as the queue collapses duplicates. */
const SEEN_TTL_MS = 24 * HOUR_MS;
/**
 * The `seen:` rows by when they were written, under `seenAt:{time}:{messageName}` with the time
 * zero-padded to sort, so the alarm finds the expired ones without reading the rest (as the
 * delivery queue's indexes do).
 */
const SEEN_AT = "seenAt:";
const TIME_DIGITS = 15;
const seenAtKey = (time: number, messageName: string) =>
  `${SEEN_AT}${String(time).padStart(TIME_DIGITS, "0")}:${messageName}`;
const seenAtTime = (entry: string) => Number(entry.slice(SEEN_AT.length, SEEN_AT.length + TIME_DIGITS));
/** Bounds one alarm's work; one that hits it is followed at once by another. */
const MAX_SEEN_FORGOTTEN_PER_RUN = 500;
/** The `route:` rows by when they were written, under `routeAt:{time}:{threadName}`, as `seenAt:`. */
const ROUTE_AT = "routeAt:";
const routeAtKey = (time: number, threadName: string) =>
  `${ROUTE_AT}${String(time).padStart(TIME_DIGITS, "0")}:${threadName}`;
const routeAtTime = (entry: string) => Number(entry.slice(ROUTE_AT.length, ROUTE_AT.length + TIME_DIGITS));
/** Bounds one alarm's work; one that hits it is followed at once by another. */
const MAX_ROUTES_FORGOTTEN_PER_RUN = 500;

/**
 * A question its asker was asked which gadget it is for (see #offerPick()), under `pick:{pickId}`,
 * until PICK_TTL_MS after `createdAt`; `prompt` is its text. `chosen` once they picked one, so
 * that a click sent again queues nothing more.
 */
type QuestionPick = {
  spaceName: string; dm: boolean; threadName?: string; asker: string; message: ChatMessageRaw; prompt: string;
  createdAt: number; chosen?: { connectionId: string; displayName: string }; staticList?: never;
};
/**
 * A question whose asker was instead listed the gadgets by `slug:`, more than fit as buttons:
 * kept as a pick, so that the message sent again draws that list again, routing nothing.
 */
type StaticListPick = { staticList: true; createdAt: number; chosen?: never };
type Pick = QuestionPick | StaticListPick;
const PICK = "pick:";
const pickKey = (pickId: string) => `${PICK}${pickId}`;
const PICK_TTL_MS = 15 * MINUTE_MS;
// What the picker says in place of its buttons once clicked.
const PICK_EXPIRED = "That prompt expired. Mention me again or use `slug:` to pick a gadget.";
const PICK_GONE = "That gadget is no longer connected to this conversation.";
const PICK_ALREADY_SENT = "That question was already sent to a gadget.";
const PICK_EXTERNAL = "This conversation allows people outside your organization, so a gadget can't answer in it.";
const sentTo = (displayName: string) => `Sent to **${displayName}**.`;

/**
 * `promise`, or `signal`'s reason once it aborts first. The promise runs on regardless, so its
 * failure after that is left handled.
 */
async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  promise.catch(() => {});
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([promise, aborted.promise]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Whether `sender` may prompt the gadget of `registration`: a person, and, where its connection
 * names who may, its owner or one of those.
 */
function mayAsk(registration: Registration, sender: ChatUserRaw): boolean {
  if (sender.type !== "HUMAN" || !sender.name) return false;
  const allowed = registration.app?.allowedAskers;
  return allowed === undefined || sender.name === registration.authority || allowed.includes(sender.name);
}

/** Whether the space's messages have threads (as `chatSpaceInfoFromRaw` decides). */
const threaded = (space: ChatSpaceRaw) =>
  space.spaceThreadingState === "THREADED_MESSAGES" || space.spaceThreadingState === "GROUPED_MESSAGES";

export class ChatHookDriver extends DurableObject<Env> {
  /** Subscription creations in flight, by account, which concurrent enables and renewals join. */
  #subscribing = new SingleFlight();
  /** The notes whose writes to Google are in flight (see #settle()). */
  #settling = new Set<string>();
  #hooks = new HookRegistry<ChatMessageHookTarget, ChatHookMessage, Registration>(
    this.ctx.storage.kv,
    () => {
      logger.warn("dropped a Chat message after repeated delivery failures", { event: "chat.hooks.delivery.dropped" });
    },
    registration => this.#mayDeliver(registration),
  );
  /**
   * By account, the number of the latest membership check begun, and the latest answer to arrive
   * with the number of the check it answered, when it arrived, and until when a yes is trusted: a
   * check answered late defers to a later one's answer, whichever way either went.
   */
  #ownerProbeSeq = new Map<string, number>();
  /** By account, the number their checks' last reset took: a check numbered below it began before. */
  #ownerProbeReset = new Map<string, number>();
  #ownerProbeResult = new Map<string, { seq: number; joined: boolean; at: number; expiresAt: number }>();
  /** Owners last found in this conversation, by account, until when that answer is trusted. */
  #ownersJoined = new Map<string, number>();
  /** Membership checks in flight, by account, which concurrent checks join, and when each began. */
  #ownerProbes = new SingleFlight<string>();
  #ownerProbeStartedAt = new Map<string, number>();
  /**
   * The posts of each Chat bot connection being sent, by connection ID, each with when applying()
   * was told of it: the approval queue sends a connection's posts one at a time, so one queued
   * behind them is not yet waiting on its owner (see #busy()).
   */
  #sending = new Map<string, Map<number, number>>();

  async register(key: string, registration: Registration, capabilities: Capabilities): Promise<void> {
    await this.#track(registration.userObjectId, registration.spaceName);
    const { app } = registration;
    if (!app) {
      const subscription = this.ctx.storage.kv.get<Subscription>(subscriptionKey(registration.authority));
      if (!subscription || subscription.expireTime <= Date.now()) {
        await this.#subscribe(registration);
        // Disconnected meanwhile, when its hooks were dropped.
        if (this.ctx.storage.kv.get(forgottenKey(registration.userObjectId)) !== undefined) throw new Error(DISCONNECTED);
      }
    }
    // Another person's gadgets here are dropped first if they have left the conversation.
    if (app) {
      await this.appOwner(registration.userObjectId);
      // Disconnected meanwhile, when its hooks were dropped.
      if (this.ctx.storage.kv.get(forgottenKey(registration.userObjectId)) !== undefined) throw new Error(DISCONNECTED);
    }
    // Nothing from here to the registration awaits, so neither a disconnect nor the alarm, which
    // drops an expired subscription no hook uses, nor another enable can come between the checks
    // above and it.
    this.ctx.storage.transactionSync(() => {
      const appsBefore = this.#hooks.entries().filter(([, other]) => other.app).length;
      if (app) this.#admitApp(key, registration.userObjectId, app);
      this.#hooks.set(key, app ? { ...registration, generation: crypto.randomUUID() } : registration, capabilities);
      // The first gadget to answer in a conversation, or DM, takes nothing as showing the app there
      // until a check with the app's own access finds it.
      if (app && appsBefore === 0) this.ctx.storage.kv.put(APP_CHECK_REQUIRED, true);
    });
    if (app) this.#resetOwnerChecks(registration.authority);
    // A reused subscription's renewal may have come due while no hook used it.
    await this.#reschedule();
  }

  /**
   * Make room for a Chat bot hook: one person's gadgets answer in a conversation, each to its own
   * slug, and a connection binding its hook again replaces the hook it bound before.
   */
  #admitApp(key: string, userObjectId: string, app: NonNullable<Registration["app"]>): void {
    const others = this.#hooks.entries().filter(([otherKey, other]) => other.app && otherKey !== key);
    for (const [, other] of others) {
      if (other.app!.connectionId === app.connectionId) continue;
      if (other.userObjectId !== userObjectId) throw new Error(ANOTHER_OWNER);
      if (other.app!.slug === app.slug) {
        throw new Error(`Another gadget already answers to "${app.slug}:" in this conversation. ` +
          "Connect this one again with a different \"Show in Chat as\" name.");
      }
    }
    for (const [otherKey, other] of others) {
      if (other.app!.connectionId === app.connectionId) this.#hooks.remove(otherKey);
    }
  }

  /**
   * The account whose gadgets answer as the Chat app here, if any do. Asked on behalf of another
   * account, a check first drops the incumbent's gadgets if they have left the conversation, so
   * that a conversation is not held by someone who is no longer in it. Refuses an account
   * disconnected meanwhile.
   */
  async appOwner(forUserObjectId?: string): Promise<string | undefined> {
    const requireConnected = () => {
      if (forUserObjectId !== undefined && this.ctx.storage.kv.get(forgottenKey(forUserObjectId)) !== undefined) {
        throw new Error(DISCONNECTED);
      }
    };
    requireConnected();
    const incumbent = this.#hooks.entries().find(([, registration]) => registration.app)?.[1];
    if (!incumbent || forUserObjectId === undefined || incumbent.userObjectId === forUserObjectId ||
        incumbent.app!.dm || !chatAppConfigured(this.env)) {
      return incumbent?.userObjectId;
    }
    const registrations = this.#appRegistrations(incumbent.authority);
    try {
      // Asked afresh, so that another person is never held off by a yes the owner has outlived.
      if (!await this.#ownerJoined(incumbent.spaceName, incumbent.authority, true)) {
        await this.#dropRegistrations(registrations);
      }
    } catch (error) {
      // A check overtaken by the incumbent's hooks being turned off has no hook left to answer for.
      if (this.#anyActive(registrations)) throw error;
    }
    requireConnected();
    // Read again, since the incumbent's hooks may have been disabled while the check awaited.
    return this.#hooks.entries().find(([, registration]) => registration.app)?.[1].userObjectId;
  }

  /**
   * Whether a queued message may still be delivered to a Chat bot hook: not once the deployment's
   * Chat app is switched off, nor once its owner has left the conversation, when their hooks here
   * are dropped, nor, in a DM, while the app removed from it is not found back there. A failed
   * membership check is retried with the delivery.
   */
  async #mayDeliver(registration: Registration): Promise<boolean> {
    const { app } = registration;
    if (!app) return true;
    if (!chatAppConfigured(this.env)) return false;
    if (app.dm && this.ctx.storage.kv.get<boolean>(APP_CHECK_REQUIRED) !== true) return true;
    const registrations = this.#appRegistrations(registration.authority);
    if (await this.#ownerJoined(registration.spaceName, registration.authority)) {
      // Unless the hook was disabled, or enabled again, or the app switched off, while that awaited.
      return chatAppConfigured(this.env) &&
        this.#hooks.entries().some(([, current]) => current.generation === registration.generation);
    }
    // A DM's hooks stay, to answer once the app is added back.
    if (!app.dm) await this.#dropRegistrations(registrations);
    return false;
  }

  /** Whether any of the hooks listed before a check awaited is still the one registered. */
  #anyActive(registrations: readonly (readonly [key: string, generation: string | undefined])[]): boolean {
    const current = new Map(this.#hooks.entries());
    return registrations.some(([key, generation]) => current.get(key)?.generation === generation);
  }

  /** `authority`'s Chat bot hooks by key and generation, listed before a membership check of theirs awaits. */
  #appRegistrations(authority: string): [key: string, generation: string | undefined][] {
    return this.#hooks.entries().flatMap(([key, registration]) =>
      registration.app && registration.authority === authority ? [[key, registration.generation]] : []);
  }

  /**
   * Drop the Chat bot hooks of an owner found to have left the conversation, as listed before that
   * check: one enabled again while it awaited, as on joining again, is a new registration and stays.
   */
  async #dropRegistrations(registrations: readonly (readonly [key: string, generation: string | undefined])[]): Promise<void> {
    const current = new Map(this.#hooks.entries());
    const dropped = new Set<string>();
    for (const [key, generation] of registrations) {
      const registration = current.get(key);
      if (!registration || registration.generation !== generation) continue;
      this.#hooks.remove(key);
      dropped.add(registration.app!.connectionId);
    }
    if (dropped.size > 0) {
      logger.info("dropped the Chat bot hooks of an owner no longer in the conversation", { event: "chat.app.owner.left" });
      this.#forgetAppCheckRequiredIfUnused();
      await this.#abandonQuestions(dropped);
    }
  }

  async unregister(key: string): Promise<void> {
    const registration = this.#hooks.entries().find(([otherKey]) => otherKey === key)?.[1];
    this.#hooks.remove(key);
    if (registration?.app) {
      this.#resetOwnerChecks(registration.authority);
      this.#forgetAppCheckRequiredIfUnused();
      await this.#abandonQuestions(new Set([registration.app.connectionId]));
    }
  }

  /**
   * Drop the questions to the Chat bot connections in `connectionIds` that no hook here answers
   * for any more, waiting or with a denied reply still being looked for, as #step() would once due:
   * those whose status messages were posted, or may have been, are marked to have them deleted, by
   * the alarm, woken for now. A connection that bound its hook again keeps its questions.
   */
  async #abandonQuestions(connectionIds: ReadonlySet<string>): Promise<void> {
    // Read in full before writing, which would invalidate a live iterator.
    const notes = [...this.ctx.storage.kv.list<Note>({ prefix: NOTE })];
    let marked = false;
    for (const [key, note] of notes) {
      if ((note.outcome !== undefined && note.outcome !== "uncertain") || !connectionIds.has(note.connectionId) ||
          this.#answers(note.connectionId)) continue;
      marked = this.#abandon(key, note) || marked;
    }
    if (marked) await this.#wakeBy(Date.now());
  }

  /** Whether a Chat bot hook here answers for `connectionId`. */
  #answers(connectionId: string): boolean {
    return this.#hooks.entries().some(([, registration]) => registration.app?.connectionId === connectionId);
  }

  /** Once no Chat bot hook is left here, no check of the app's is owed to anyone's. */
  #forgetAppCheckRequiredIfUnused(): void {
    const kv = this.ctx.storage.kv;
    if (kv.get(APP_CHECK_REQUIRED) !== undefined && !this.#hooks.entries().some(([, registration]) => registration.app)) {
      kv.delete(APP_CHECK_REQUIRED);
    }
  }

  /**
   * Drop the hooks of an account being disconnected (see UserAccount.revoke()). A subscription no
   * hook uses then lapses, as on disabling.
   */
  async forgetAccount(userObjectId: string): Promise<void> {
    this.ctx.storage.kv.put(forgottenKey(userObjectId), Date.now());
    for (const [key, registration] of this.#hooks.entries()) {
      // unregister() forgets their owner checks.
      if (registration.userObjectId === userObjectId) await this.unregister(key);
    }
    this.ctx.storage.kv.delete(trackedKey(userObjectId));
  }

  /** Queue the new messages a subscription reported for each hook of its account they match. */
  async ingest(subscriptionName: string, messages: ChatMessageRaw[]): Promise<void> {
    const authority = [...this.ctx.storage.kv.list<Subscription>({ prefix: "sub:" })]
      .find(([, subscription]) => subscription.name === subscriptionName)?.[0].slice("sub:".length);
    if (authority === undefined) return;
    const now = Date.now();
    for (const [key, registration] of this.#hooks.entries()) {
      // A Chat bot hook is told only what is addressed to its gadget (see ingestAppMessage()).
      if (registration.app || registration.authority !== authority) continue;
      for (const message of messages) {
        // Omit app-private messages as every other Chat read does.
        if (!message.name || message.privateMessageViewer) continue;
        // Deliver the account's own messages only to hooks that ask for them, and even then never
        // what it posts through a connection, such as hooks' replies: every send gives its message
        // a client-assigned name (see clientMessageId() in chat.ts), and nothing written in Google
        // Chat has one.
        if (message.sender?.name === authority &&
            (!registration.includeOwnMessages || message.clientAssignedMessageId !== undefined)) continue;
        if (registration.threadName !== undefined && message.thread?.name !== registration.threadName) continue;
        this.#hooks.enqueue(key, message.name, message, now);
      }
    }
    await this.#wakeBy(now);
  }

  /**
   * The Chat app was added to this conversation by `user`, at `eventTime` as the event reports
   * it. Tells them alone, where Chat can show a message to one person, how to connect a gadget,
   * unless a gadget already answers here, as when the app is added back.
   */
  async greet(space: ChatSpaceRaw, eventTime?: string, user?: ChatUserRaw): Promise<void> {
    if (this.#hooks.entries().some(([, registration]) => registration.app)) return;
    const viewer = space.spaceType !== "DIRECT_MESSAGE" && user?.type === "HUMAN" && user.name?.startsWith("users/")
      ? user.name : undefined;
    await this.#say(space.name!, this.#connectSpaceCard("greet"),
      { viewer, requestId: eventTime ? await requestIdFor(`hello:${space.name}:${eventTime}`) : undefined });
  }

  /**
   * A message that mentions the Chat app, or is sent to it directly, in this conversation: queue it
   * for the one gadget it is addressed to, ask the asker alone which gadget it is for, or tell them
   * alone that they may not prompt it. Anyone can add the app to any conversation, so one with
   * nothing connected stores nothing.
   */
  async ingestAppMessage({ space, message, user }: {
    space: ChatSpaceRaw; message: ChatMessageRaw; user?: ChatUserRaw;
  }): Promise<void> {
    // Only people may ask: never another app, nor a gadget posting as its owner through a
    // connection, which gives every message it sends a client-assigned name (chat.ts).
    if (user?.type !== "HUMAN" || !user.name || message.sender?.type === "BOT" ||
        message.clientAssignedMessageId !== undefined) return;
    const spaceName = space.name!;
    const dm = space.spaceType === "DIRECT_MESSAGE";
    const threadName = threaded(space) ? message.thread?.name : undefined;
    const viewer = dm ? undefined : user.name;
    // One answer per message, however often Google sends it. Answers the message's name, once posted.
    const answer = async (card: ChatAppCard) =>
      this.#say(spaceName, card, { threadName, viewer, requestId: await answerRequestId(message.name!) });
    const kv = this.ctx.storage.kv;
    const seen = seenKey(message.name!);
    // Sent again after it was queued for a gadget, whom the thread's route may no longer name,
    // and which may no longer be enabled, or after it was refused: its first handling stands.
    let seenEntry = kv.get<SeenEntry>(seen);
    if (seenEntry !== undefined) return this.#handledAgain(message.name!, seenEntry, answer);
    const apps = this.#hooks.entries().filter(([, registration]) => registration.app);
    if (apps.length === 0) {
      await answer(this.#connectSpaceCard("notConnected"));
      return;
    }
    const pickId = await requestIdFor(`${PICK}${message.name}`);
    // Read again, since the message may have been sent again while that awaited.
    seenEntry = kv.get<SeenEntry>(seen);
    if (seenEntry !== undefined) return this.#handledAgain(message.name!, seenEntry, answer);
    // Every gadget here is one person's (see #admitApp()), who must still be in the conversation;
    // a DM with the app is theirs (see GoogleChatGatekeeperImpl's #requireAppSpace()). Checked
    // whoever asks, so that their gadgets stop once they have left, though the asker may prompt none.
    const owner = apps[0][1].authority;
    const messageTime = Date.parse(message.createTime ?? "");
    // A DM with the app is checked only once the app has been removed from it, until found back.
    if (!dm || kv.get<boolean>(APP_CHECK_REQUIRED) === true) {
      const { joined, registrations } =
        await this.#ownerCheck(spaceName, owner, this.#ownerAsked(owner, user.name, messageTime));
      // Read again, since the message may have been sent again while the owner check awaited.
      seenEntry = kv.get<SeenEntry>(seen);
      if (seenEntry !== undefined) return this.#handledAgain(message.name!, seenEntry, answer);
      if (!joined) {
        // A DM's hooks stay, to answer once the app is added back.
        if (dm) return;
        await this.#dropRegistrations(registrations);
        // A hook enabled again while the check awaited answers here, so it is not true that nothing
        // is connected; this message, asked of the hooks found gone, goes unanswered.
        if (this.#hooks.entries().some(([, registration]) => registration.app)) return;
        await answer(this.#connectSpaceCard("notConnected"));
        return;
      }
    }
    // A pick its asker was offered (see #offerPick()) stands while open, whatever the thread's
    // route has become since; a chosen one has queued the question, and an expired one is forgotten.
    const pick = kv.get<Pick>(pickKey(pickId));
    if (pick?.chosen) return this.#wakeForQueue();
    const now = Date.now();
    const openPick = pick && now <= pick.createdAt + PICK_TTL_MS ? pick : undefined;
    if (pick && !openPick) kv.delete(pickKey(pickId));
    // Read again, since hooks may have been enabled or disabled while the owner check awaited.
    // Nothing awaits from here to the queueing.
    const owned = this.#hooks.entries().filter(([, registration]) => registration.app && registration.authority === owner);
    if (owned.length === 0) return;
    const candidates = owned.map(([key, registration]) => ({ key, ...registration.app! }));
    // Who may ask each is kept from everyone else: those the asker may not prompt are never listed.
    const askable = new Set(owned.flatMap(([key, registration]) => mayAsk(registration, user) ? [key] : []));
    const canAsk = (candidate: { key: string }) => askable.has(candidate.key);
    const permitted = candidates.filter(canAsk);
    // A thread idle for ROUTE_TTL_MS has no gadget, though the alarm has not yet forgotten it.
    const routed = threadName === undefined ? undefined : kv.get<Route>(routeKey(threadName));
    const route = routed && routed.at > now - ROUTE_TTL_MS ? routed.connectionId : undefined;
    const text = message.argumentText ?? message.text ?? "";
    const addressee: Addressee<(typeof candidates)[number]> = !openPick
      ? resolveAddressee(text, candidates, route, canAsk)
      : permitted.length === 0 ? { kind: "denied", scope: "none" } : { kind: "ambiguous" };
    if (addressee.kind === "denied") {
      // Terminal: a resend after its thread has moved on to a gadget the asker may prompt does not
      // reach that gadget, but tells the asker until told once. Only here, where a gadget answers,
      // is anything stored.
      this.ctx.storage.transactionSync(() => this.#markSeen(message.name!, now, addressee.scope));
      await this.#wakeBy(now + SEEN_TTL_MS);
      return this.#tellDenied(message.name!, now, addressee.scope, answer);
    }
    if (addressee.kind === "help") {
      await answer(gadgetHelpCard(permitted));
      return;
    }
    const question = { spaceName, dm, ...(threadName !== undefined ? { threadName } : {}), message };
    if (addressee.kind === "ambiguous") {
      // More than fit as buttons are listed by the `slug:` that addresses each instead, as is
      // every sending of a question first answered so. A picker that already landed is kept all
      // the same, by the request ID every answer shares.
      if (openPick?.staticList || permitted.length > MAX_PICKER_BUTTONS) {
        // Kept before it is posted, so that a resend meanwhile draws the list too.
        if (!openPick) kv.put<Pick>(pickKey(pickId), { staticList: true, createdAt: now });
        const createdAt = openPick?.createdAt ?? now;
        // Wakes to forget it.
        await this.#wakeBy(createdAt + PICK_TTL_MS + 1);
        const posted = await this.#say(spaceName, gadgetHelpCard(permitted, "Which gadget is this for?"),
          { threadName, viewer, requestId: await answerRequestId(message.name!) });
        if (posted === undefined) throw new Error("Failed to post the list of gadgets.");
        await this.#keepPickAsPosted(pickId, posted, createdAt);
        return;
      }
      return this.#offerPick(pickId, { ...question, asker: user.name, prompt: text.trim() }, permitted, viewer);
    }
    const { key, ...app } = addressee.target;
    let noted = false;
    this.ctx.storage.transactionSync(() => {
      noted = this.#queueQuestion(key, app, { ...question, prompt: addressee.prompt }, now);
    });
    await this.#wakeBy(now);
    // Says THINKING at once. The owner check just passed is still trusted, so this asks Google
    // nothing more about them; what fails or runs out of time here is left to the alarm.
    if (noted) await this.#settleInline([noteKey(message.name!)]);
  }

  /**
   * Queue the question `message` for the gadget of the hook `key`, with `prompt` as its question,
   * noting it for its status message, recording it as routed, and routing its thread to that
   * gadget, as of `routeTime` (the message's own time unless set). Answers whether it was newly
   * queued. Only writes, so callers run it in a transaction.
   */
  #queueQuestion(key: string, app: NonNullable<Registration["app"]>,
                 { spaceName, dm, threadName, message, prompt }:
                   { spaceName: string; dm: boolean; threadName?: string; message: ChatMessageRaw; prompt: string },
                 now: number, routeTime?: number): boolean {
    const kv = this.ctx.storage.kv;
    const messageName = message.name!;
    const messageTime = Date.parse(message.createTime ?? "");
    const routedAt = routeTime ?? messageTime;
    this.#markSeen(messageName, now);
    // A question Google sends late still goes to the gadget it names, but routes its thread only
    // if no later-written message has, while that route lasts.
    const existing = threadName === undefined ? undefined : kv.get<Route>(routeKey(threadName));
    if (threadName !== undefined && (!existing || existing.at <= now - ROUTE_TTL_MS ||
        existing.messageTime === undefined || !Number.isFinite(routedAt) || routedAt >= existing.messageTime)) {
      if (existing) kv.delete(routeAtKey(existing.at, threadName));
      kv.put<Route>(routeKey(threadName),
        { connectionId: app.connectionId, at: now, ...(Number.isFinite(routedAt) ? { messageTime: routedAt } : {}) });
      kv.put(routeAtKey(now, threadName), true);
    }
    // A question resent once queued has its note already, which an answer may have deleted.
    const queued = this.#hooks.enqueue(key, messageName, { ...message, prompt }, now);
    if (queued) {
      kv.put<Note>(noteKey(messageName), {
        spaceName, connectionId: app.connectionId, displayName: app.displayName,
        ...(threadName !== undefined ? { threadName } : {}), dm,
        ...(Number.isFinite(messageTime) ? { messageTime } : {}), askedAt: now,
      });
    }
    return queued;
  }

  /**
   * Record `messageName` as handled, so that Google sending it again changes nothing, until
   * SEEN_TTL_MS on; or as `denied`, which a resend tells its asker of while they have not been.
   */
  #markSeen(messageName: string, now: number, denied?: "none" | "gadget"): void {
    this.ctx.storage.kv.put<SeenEntry>(seenKey(messageName), denied === undefined ? now : { at: now, denied });
    this.ctx.storage.kv.put(seenAtKey(now, messageName), true);
  }

  /**
   * Ask the asker alone which gadget their question is for, one button per candidate, keeping
   * the question for PICK_TTL_MS under `pickId`, which its message names: Google sending the
   * message again keeps the pick, chosen or not, and its card (see handleButtonClick()). Throws
   * when the card can't be posted, so that Google sends the message again.
   */
  async #offerPick(pickId: string, question: Omit<QuestionPick, "createdAt" | "chosen" | "staticList">,
                   candidates: readonly { connectionId: string; displayName: string }[], viewer?: string): Promise<void> {
    const kv = this.ctx.storage.kv;
    let pick = kv.get<Pick>(pickKey(pickId));
    if (!pick) {
      pick = { ...question, createdAt: Date.now() };
      kv.put<Pick>(pickKey(pickId), pick);
    }
    // Wakes to forget it.
    await this.#wakeBy(pick.createdAt + PICK_TTL_MS + 1);
    const posted = await this.#say(question.spaceName,
      gadgetPickerCard({ pickId, candidates, actionUrl: `${getBaseUrl(this.env)}/chat/events` }),
      { threadName: question.threadName, viewer, requestId: await answerRequestId(question.message.name!) });
    if (posted === undefined) throw new Error("Failed to post the gadget picker.");
    await this.#keepPickAsPosted(pickId, posted, pick.createdAt);
  }

  /**
   * Make the pick `pickId` a list once its question's answer, the message `posted`, is a card
   * other than a picker: an earlier answer to that message (connect this space, the list of
   * gadgets), which the request ID every answer shares made Google keep. That has no buttons, so
   * the message sent again draws it again rather than a picker. A chosen pick has queued its
   * question already. Read back from Google, since a create it took before answers with the
   * message's name and the body sent again, not what it stored; throws when that read fails, so
   * that Google sends the message again.
   */
  async #keepPickAsPosted(pickId: string, posted: string, createdAt: number): Promise<void> {
    const stored = await this.#appApi().getAppRawMessage(posted);
    if (stored.cardsV2?.some(entry => entry.cardId === "gadget-picker")) return;
    const kv = this.ctx.storage.kv;
    const current = kv.get<Pick>(pickKey(pickId));
    if (!current || (!current.staticList && !current.chosen)) {
      kv.put<Pick>(pickKey(pickId), { staticList: true, createdAt: current?.createdAt ?? createdAt });
    }
  }

  /**
   * A click on a button of the Chat app's, answering with the cards to replace the clicked
   * message's, or nothing to leave it as it is. Only the picker's do anything: the asker picking a
   * gadget for their question (see #offerPick()) queues it for that gadget, as though they had
   * named it, once however often they click. Anyone else's click changes and tells nothing.
   */
  async handleButtonClick({ space, user, parameters, eventTime }: {
    space: ChatSpaceRaw; user?: ChatUserRaw; parameters?: Record<string, string>;
    /** When the click was made, as the event reports it. */
    eventTime?: string;
  }): Promise<{ cardsV2: ChatCardV2[] } | undefined> {
    const pickId = parameters?.pickId;
    const connectionId = parameters?.connectionId;
    if (parameters?.action !== "pickBot" || !pickId || !connectionId) return undefined;
    const kv = this.ctx.storage.kv;
    const key = pickKey(pickId);
    const pick = kv.get<Pick>(key);
    // A list of gadgets has no buttons to click.
    if (pick?.staticList) return undefined;
    if (!pick || Date.now() > pick.createdAt + PICK_TTL_MS) {
      if (pick) kv.delete(key);
      return gadgetPickerResolvedCard(PICK_EXPIRED);
    }
    if (user?.type !== "HUMAN" || user.name !== pick.asker) return undefined;
    if (pick.chosen) {
      // A click sent again after a failure may find the alarm write that should follow the
      // queueing lost, as a resent message does (see ingestAppMessage()).
      await this.#wakeForQueue();
      return gadgetPickerResolvedCard(sentTo(pick.chosen.displayName));
    }
    if (space.externalUserAllowed === true) return gadgetPickerResolvedCard(PICK_EXTERNAL);
    const registration = this.#hooks.entries().find(([, other]) => other.app?.connectionId === connectionId)?.[1];
    if (!registration || !mayAsk(registration, user)) return gadgetPickerResolvedCard(PICK_GONE);
    // As for a question (see ingestAppMessage()).
    if (!pick.dm || kv.get<boolean>(APP_CHECK_REQUIRED) === true) {
      const { joined, registrations } = await this.#ownerCheck(pick.spaceName, registration.authority);
      if (!joined) {
        // A DM's hooks stay, to answer once the app is added back.
        if (!pick.dm) await this.#dropRegistrations(registrations);
        return gadgetPickerResolvedCard(PICK_GONE);
      }
    }
    // Read again, since the click may have been sent again, the question routed by a resend, or
    // the hook turned off, while the owner check awaited. Nothing awaits from here to the queueing.
    const current = kv.get<Pick>(key);
    if (!current || current.staticList) return gadgetPickerResolvedCard(PICK_EXPIRED);
    if (current.chosen) {
      await this.#wakeForQueue();
      return gadgetPickerResolvedCard(sentTo(current.chosen.displayName));
    }
    const now = Date.now();
    // Expired while the owner check awaited.
    if (now > current.createdAt + PICK_TTL_MS) {
      kv.delete(key);
      return gadgetPickerResolvedCard(PICK_EXPIRED);
    }
    if (kv.get(seenKey(current.message.name!)) !== undefined) {
      await this.#wakeForQueue();
      return gadgetPickerResolvedCard(PICK_ALREADY_SENT);
    }
    const entry = this.#hooks.entries().find(([, other]) => other.app?.connectionId === connectionId);
    // A hook enabled again meanwhile may allow other people.
    if (!entry || !mayAsk(entry[1], user)) return gadgetPickerResolvedCard(PICK_GONE);
    const [hookKey, { app }] = entry;
    // The thread follows the gadget picked as of the click, after anything written meanwhile.
    const clickTime = Date.parse(eventTime ?? "");
    let noted = false;
    this.ctx.storage.transactionSync(() => {
      kv.put<Pick>(key, { ...current, chosen: { connectionId, displayName: app!.displayName } });
      noted = this.#queueQuestion(hookKey, app!, current, now, Number.isFinite(clickTime) ? clickTime : now);
    });
    await this.#wakeBy(now);
    // Says THINKING at once, as for a question.
    if (noted) await this.#settleInline([noteKey(current.message.name!)]);
    return gadgetPickerResolvedCard(sentTo(app!.displayName));
  }

  /**
   * Whether `owner` is still in the conversation, as a question to their gadgets, or a pick of
   * one, needs, with their Chat bot hooks as listed for that check; `asked` when their own message
   * already shows it (see #ownerAsked()). A check overtaken by another of the owner's hooks here
   * changing, or the app's removal, is asked once more while a hook it was for still answers; one
   * turned off and on, never.
   */
  async #ownerCheck(spaceName: string, owner: string, asked = false,
  ): Promise<{ joined: boolean; registrations: [key: string, generation: string | undefined][] }> {
    const registrations = this.#appRegistrations(owner);
    try {
      return { joined: asked || await this.#ownerJoined(spaceName, owner), registrations };
    } catch (error) {
      if (!(error instanceof Error && error.message === MEMBERSHIP_CHECK_RESET) || !this.#anyActive(registrations)) {
        throw error;
      }
      const again = this.#appRegistrations(owner);
      return { joined: await this.#ownerJoined(spaceName, owner), registrations: again };
    }
  }

  /** The card telling how to connect a gadget here, with a button to the Workshop when configured. */
  #connectSpaceCard(context: "greet" | "notConnected"): ChatAppCard {
    return connectSpaceCard({ context, workshopUrl: parseWorkshopUrl(this.env.WORKSHOP_URL) });
  }

  /**
   * The message `messageName`, handled once as `entry` says, sent again: wakes for what it may have
   * queued, and to forget it, in case the object was reset before the first handling woke the alarm
   * itself; and tells a refused asker, if they were not told then.
   */
  async #handledAgain(messageName: string, entry: SeenEntry, answer: (card: ChatAppCard) => Promise<string | undefined>,
  ): Promise<void> {
    const at = seenTime(entry)!;
    await this.#wakeBy(at + SEEN_TTL_MS);
    await this.#wakeForQueue();
    if (typeof entry !== "number" && entry.denied !== true) await this.#tellDenied(messageName, at, entry.denied, answer);
  }

  /**
   * Tell the asker of `messageName`, refused as of `at`, so with `answer`, then remember they were
   * told. Throws when they could not be, so that Google sends the message again.
   */
  async #tellDenied(messageName: string, at: number, scope: "none" | "gadget",
                    answer: (card: ChatAppCard) => Promise<string | undefined>): Promise<void> {
    if (await answer(accessDeniedCard(scope)) === undefined) throw new Error("Failed to post a refusal.");
    this.ctx.storage.kv.put<SeenEntry>(seenKey(messageName), { at, denied: true });
  }

  /** Make sure the alarm will deliver what is queued, as a resend finds it after a lost alarm write. */
  async #wakeForQueue(): Promise<void> {
    const due = this.#hooks.nextDue();
    if (due !== undefined) await this.#wakeBy(due);
  }

  /**
   * Whether this message, the owner's own and written within OWNER_CHECK_TTL_MS, shows them still
   * in the conversation, as Google sends a person's message only while they are in it. Not while a
   * check is in flight, nor once one found them gone at or after it was written, nor while a check
   * with the app's own access is owed (APP_CHECK_REQUIRED). Trusted then as a check answering yes
   * would be.
   */
  #ownerAsked(owner: string, asker: string, messageTime: number): boolean {
    const now = Date.now();
    const latest = this.#ownerProbeResult.get(owner);
    if (asker !== owner || !Number.isFinite(messageTime) || now - messageTime >= OWNER_CHECK_TTL_MS ||
        this.#ownerProbes.pending(owner) || (latest && !latest.joined && latest.at >= messageTime) ||
        this.ctx.storage.kv.get<boolean>(APP_CHECK_REQUIRED) === true) {
      return false;
    }
    // A clock ahead of ours earns no longer trust than a message written now.
    this.#ownersJoined.set(owner,
      Math.max(this.#ownersJoined.get(owner) ?? 0, Math.min(messageTime, now) + OWNER_CHECK_TTL_MS));
    return true;
  }

  /**
   * Whether `authority` is still in the conversation, trusting a yes for OWNER_CHECK_TTL_MS, and
   * joining a check already in flight. `fresh` asks Google again regardless, and a check begun
   * meanwhile joins it rather than an older one. `signal` aborts this caller's wait, not the
   * check, which others may have joined.
   */
  async #ownerJoined(spaceName: string, authority: string, fresh = false, signal?: AbortSignal): Promise<boolean> {
    if (!fresh && (this.#ownersJoined.get(authority) ?? 0) > Date.now()) return true;
    signal?.throwIfAborted();
    // A check begun OWNER_CHECK_TTL_MS ago could say yes only of a time no longer trusted.
    if (fresh || (this.#ownerProbes.pending(authority) &&
        Date.now() - (this.#ownerProbeStartedAt.get(authority) ?? 0) >= OWNER_CHECK_TTL_MS)) {
      this.#ownerProbes.forget(authority);
    }
    return raceAbort(this.#ownerProbes.run(authority, () => this.#probeOwner(spaceName, authority)), signal);
  }

  /** Budget for one sweep's writes to Google; tests can override it to abort on demand. */
  protected sweepBudget(): { signal: AbortSignal; dispose(): void } {
    const budget = new AbortController();
    const timer = setTimeout(
      () => budget.abort(new Error("The Chat app's notes took too long to write.")),
      NOTE_SWEEP_BUDGET_MS,
    );
    return { signal: budget.signal, dispose: () => clearTimeout(timer) };
  }

  /**
   * Budget for one check of whether a hook's owner is in the conversation; tests can override it
   * to abort on demand.
   */
  protected ownerProbeBudget(): { signal: AbortSignal; dispose(): void } {
    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new DOMException("Chat membership check timed out.", "TimeoutError")),
      OWNER_CHECK_TTL_MS,
    );
    return { signal: timeout.signal, dispose: () => clearTimeout(timer) };
  }

  /**
   * Ask Google whether `authority` is in the conversation, giving up once ownerProbeBudget() runs
   * out so that a stalled request does not hold every caller that joined it. A yes that arrives once
   * it is no longer trusted, or an answer to a check begun before their hooks here changed or the
   * app was removed, throws, to be asked again, rather than saying yes or, wrongly, no.
   */
  async #probeOwner(spaceName: string, authority: string): Promise<boolean> {
    const seq = (this.#ownerProbeSeq.get(authority) ?? 0) + 1;
    this.#ownerProbeSeq.set(authority, seq);
    // A yes is trusted from when it was asked for, so a slow answer is trusted for no longer.
    const startedAt = Date.now();
    const expiresAt = startedAt + OWNER_CHECK_TTL_MS;
    this.#ownerProbeStartedAt.set(authority, startedAt);
    const timeout = this.ownerProbeBudget();
    let joined: boolean;
    try {
      // Raced as well as aborted, so that the token, retries and response are bounded too.
      joined = (await raceAbort(this.#appApi(timeout.signal).getMembership(spaceName, authority), timeout.signal))
        ?.state === "joined";
    } finally {
      timeout.dispose();
    }
    if (seq < (this.#ownerProbeReset.get(authority) ?? 0)) throw new Error(MEMBERSHIP_CHECK_RESET);
    const latest = this.#ownerProbeResult.get(authority);
    if (latest && seq < latest.seq) {
      if (!latest.joined) return false;
      if (Date.now() >= latest.expiresAt) throw new Error(MEMBERSHIP_CHECK_EXPIRED);
      return true;
    }
    this.#ownerProbeResult.set(authority, { seq, joined, at: Date.now(), expiresAt });
    if (!joined) {
      this.#ownersJoined.delete(authority);
      return false;
    }
    if (Date.now() >= expiresAt) throw new Error(MEMBERSHIP_CHECK_EXPIRED);
    // Asked with the app's own access, a yes shows the app is in the conversation.
    if (this.ctx.storage.kv.get(APP_CHECK_REQUIRED) !== undefined) this.ctx.storage.kv.delete(APP_CHECK_REQUIRED);
    // Trusted only when no later check is in flight, whose answer may yet be no.
    if (seq === this.#ownerProbeSeq.get(authority)) {
      this.#ownersJoined.set(authority, Math.max(this.#ownersJoined.get(authority) ?? 0, expiresAt));
    }
    return true;
  }

  /**
   * Forget what is known, or being asked, of whether `authority` is in the conversation, when their
   * hooks here change or the app leaves it, so that no check begun before answers for after. A
   * denial is kept, for #ownerAsked().
   */
  #resetOwnerChecks(authority: string): void {
    this.#ownerProbes.forget(authority);
    this.#ownerProbeStartedAt.delete(authority);
    this.#ownersJoined.delete(authority);
    const seq = (this.#ownerProbeSeq.get(authority) ?? 0) + 1;
    this.#ownerProbeSeq.set(authority, seq);
    this.#ownerProbeReset.set(authority, seq);
  }

  /**
   * The app was removed from the conversation: trust no earlier answer that its gadgets' owner is
   * in it, nor, until a check finds the app back, the owner's own question, nor a DM's delivery.
   * Their hooks stay, to answer again once the app is added back. Stores nothing where no gadget
   * answers.
   */
  async appRemoved(): Promise<void> {
    const apps = this.#hooks.entries().filter(([, registration]) => registration.app);
    if (apps.length === 0) return;
    for (const [, registration] of apps) this.#resetOwnerChecks(registration.authority);
    this.ctx.storage.kv.put(APP_CHECK_REQUIRED, true);
  }

  /**
   * A post of a Chat bot connection's in this conversation, its action `actionId`, queued at
   * `queuedAt` in `threadName` when a reply in a thread, replying to `messageId` when a reply to
   * one, is now waiting for approval: the questions it is for, as answered() picks them, say
   * WAITING_APPROVAL APPROVAL_WAIT_DELAY_MS from now, when the queue took it, unless settled by
   * then. Writes nothing to Google itself, so that a post approved at once never shows it.
   */
  async queued(connectionId: string, threadName: string | undefined, queuedAt: number, messageId: string | undefined,
               actionId: number): Promise<void> {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    // Every row is written before anything awaits, so that none is written from a stale read.
    let wakeAt = Infinity;
    for (const [key, note] of this.#open(connectionId, threadName, queuedAt, messageId)) {
      if (tracks(note, actionId)) continue;
      // A failed write to the status message is superseded by this stage's.
      const { retryAt: _retryAt, ...rest } = note;
      const updated = awaitingApproval(note.outcome === undefined && note.posted !== undefined ? rest : note, actionId, now);
      kv.put<Note>(key, updated);
      wakeAt = Math.min(wakeAt, noteDueAt(updated));
    }
    if (wakeAt !== Infinity) await this.#wakeBy(wakeAt);
  }

  /**
   * The post `actionId`, picked as queued() picks them, is being sent, having been approved: its
   * questions' status messages stop changing until it is sent, denied or fails, so that none says
   * WAITING_APPROVAL while Google is slow to take it, nor do those of the connection's posts
   * queued behind it (see #busy()).
   */
  async applying(connectionId: string, threadName: string | undefined, queuedAt: number, messageId: string | undefined,
                 actionId: number): Promise<void> {
    this.#sending.set(connectionId, (this.#sending.get(connectionId) ?? new Map()).set(actionId, Date.now()));
    for (const [key, note] of this.#open(connectionId, threadName, queuedAt, messageId)) {
      const rest = withoutAction(note, actionId);
      this.ctx.storage.kv.put<Note>(key, { ...rest, applyingActions: [...rest.applyingActions ?? [], actionId] });
    }
  }

  /**
   * The post `actionId`, picked as queued() picks them, failed to be sent, and so waits for
   * approval again: its questions' status messages move on as queued() has them, from now unless
   * another post of theirs was waiting already.
   */
  async applyFailed(connectionId: string, threadName: string | undefined, queuedAt: number, messageId: string | undefined,
                    actionId: number): Promise<void> {
    const wasApplying = this.#applyingIn(connectionId, actionId);
    const now = Date.now();
    let wakeAt = Infinity;
    for (const [key, note] of this.#open(connectionId, threadName, queuedAt, messageId)) {
      if (note.applyingActions?.includes(actionId) !== true) continue;
      const updated = awaitingApproval(withoutAction(note, actionId), actionId, now);
      this.ctx.storage.kv.put<Note>(key, updated);
      wakeAt = Math.min(wakeAt, noteDueAt(updated));
    }
    if (wakeAt !== Infinity) await this.#wakeBy(wakeAt);
    await this.#sent(connectionId, actionId, wasApplying);
  }

  /**
   * The post `actionId`, queued at `before`, was sent at `replyTime`, in `threadName` when a reply
   * in a thread, replying to `messageId` when a reply to one: the question it replies to is
   * answered, or when it replies to none asked of the app, the questions to it there asked before
   * both; so their status messages are deleted, or never posted, even where a denial is still
   * being told or another post is still waiting. Never throws.
   */
  async answered(connectionId: string, threadName: string | undefined, replyTime: number | undefined, before: number,
                 messageId: string | undefined, actionId: number): Promise<void> {
    const wasApplying = this.#applyingIn(connectionId, actionId);
    await this.#settleInline(this.#settleNotes(connectionId, threadName,
      { outcome: "answered", replyTime, before, messageId }));
    await this.#sent(connectionId, actionId, wasApplying);
  }

  /**
   * The post `actionId`, picked as queued() picks them, was denied: the questions it would have
   * answered say NOT_ALLOWED, unless another post for them is still waiting. Never throws.
   */
  async declined(connectionId: string, threadName: string | undefined, before: number, messageId: string | undefined,
                 actionId: number): Promise<void> {
    const wasApplying = this.#applyingIn(connectionId, actionId);
    await this.#settleInline(this.#settleNotes(connectionId, threadName, { outcome: "declined", before, messageId, actionId }));
    await this.#sent(connectionId, actionId, wasApplying);
  }

  /**
   * Like declined(), for a post an earlier attempt may have sent as `messageName`: the questions
   * are answered if Google has it, and declined, unless another post for them is still waiting, if
   * it has not; while Google cannot say, nothing is told. Never throws.
   */
  async withdrawn(connectionId: string, threadName: string | undefined, messageName: string,
                  before: number, messageId: string | undefined, actionId: number): Promise<void> {
    const wasApplying = this.#applyingIn(connectionId, actionId);
    await this.#settleInline(this.#settleNotes(connectionId, threadName,
      { outcome: "uncertain", before, checkMessageName: messageName, messageId, actionId }));
    await this.#sent(connectionId, actionId, wasApplying);
  }

  /**
   * Whether a post of `connectionId`'s is being sent, as applying() was told within
   * SENDING_TTL_MS, or as a question waiting on one records, should this object have been reset
   * since.
   */
  #busy(connectionId: string): boolean {
    const sending = this.#sending.get(connectionId);
    if (sending) {
      const staleBefore = Date.now() - SENDING_TTL_MS;
      for (const [actionId, startedAt] of sending) if (startedAt < staleBefore) sending.delete(actionId);
      if (sending.size === 0) this.#sending.delete(connectionId);
    }
    return (sending?.size ?? 0) > 0 || [...this.ctx.storage.kv.list<Note>({ prefix: NOTE })]
      .some(([, note]) => note.connectionId === connectionId && note.outcome === undefined && note.applyingActions !== undefined);
  }

  /** Whether a question to `connectionId` records its post `actionId` as being sent. */
  #applyingIn(connectionId: string, actionId: number): boolean {
    return [...this.ctx.storage.kv.list<Note>({ prefix: NOTE })]
      .some(([, note]) => note.connectionId === connectionId && note.applyingActions?.includes(actionId) === true);
  }

  /**
   * The post `actionId` of `connectionId`'s, sent as applying() was told or, before this object
   * was reset, as a question recorded when `wasApplying`, is no longer being sent. Once none of
   * its posts is, the approval queue goes on to the next: the questions waiting on a post queued
   * behind them start their APPROVAL_WAIT_DELAY_MS from now, so that one sent next never says
   * WAITING_APPROVAL.
   */
  async #sent(connectionId: string, actionId: number, wasApplying: boolean): Promise<void> {
    const sending = this.#sending.get(connectionId);
    const removed = sending?.delete(actionId) === true;
    if (sending?.size === 0) this.#sending.delete(connectionId);
    if ((!removed && !wasApplying) || this.#busy(connectionId)) return;
    const now = Date.now();
    // Read in full before writing, which would invalidate a live iterator.
    const notes = [...this.ctx.storage.kv.list<Note>({ prefix: NOTE })];
    let refreshed = false;
    for (const [key, note] of notes) {
      if (note.connectionId !== connectionId || note.outcome !== undefined || note.pendingActions === undefined ||
          note.shown === "waitingApproval") continue;
      // Its stage's write, deferred while the connection was busy, is due at the new time instead.
      const { retryAt: _retryAt, ...rest } = note;
      this.ctx.storage.kv.put<Note>(key, { ...(note.posted === undefined ? note : rest), approvalQueuedAt: now });
      refreshed = true;
    }
    if (refreshed) await this.#wakeBy(now + APPROVAL_WAIT_DELAY_MS);
  }

  /**
   * The notes on questions to `connectionId` that a post in `threadName` is for. A reply to
   * `messageId`, a question asked of the app, is for that question's alone, if it is still noted.
   * Any other post is for those asked in that thread, or outside any thread for a post outside
   * one, by `before`, when the post was queued, and, when it was sent at `replyTime`, sent before.
   */
  #questions(connectionId: string, threadName: string | undefined, before?: number, messageId?: string,
             replyTime?: number): [string, Note][] {
    const kv = this.ctx.storage.kv;
    const asked = messageId === undefined ? undefined : kv.get<Note>(noteKey(messageId));
    // A question's `seen:` row outlives its note, which an earlier reply may have settled.
    // A refused message is no question: a reply to it is for those asked in its thread.
    const toQuestion = asked !== undefined ||
      (messageId !== undefined && typeof kv.get<SeenEntry>(seenKey(messageId)) === "number");
    const candidates: [string, Note][] = toQuestion
      ? asked === undefined ? [] : [[noteKey(messageId!), asked]]
      : [...kv.list<Note>({ prefix: NOTE })].filter(([, note]) =>
          note.threadName === threadName &&
          !(before !== undefined && askedAt(note) > before) &&
          !(replyTime !== undefined && note.messageTime !== undefined && note.messageTime > replyTime));
    return candidates.filter(([, note]) => note.connectionId === connectionId);
  }

  /**
   * The notes #questions() picks that a post may still answer: unsettled, or settled only as far
   * as an earlier post's withdrawal, which Google may yet find unsent.
   */
  #open(connectionId: string, threadName: string | undefined, before: number, messageId: string | undefined): [string, Note][] {
    return this.#questions(connectionId, threadName, before, messageId)
      .filter(([, note]) => note.outcome === undefined || note.outcome === "uncertain");
  }

  /**
   * Record a settlement on the notes on questions to `connectionId` that a post in `threadName`
   * settles (see #questions()), answering with the keys of those it settled. An answer supersedes a
   * denial or withdrawal still being settled. A denial or withdrawal of the post `actionId` stops
   * the open questions (see #open()) waiting on it, and settles only the unsettled ones; a denial,
   * only those for which no other post is still waiting or being sent.
   */
  #settleNotes(connectionId: string, threadName: string | undefined, settlement:
                 | { outcome: "answered"; replyTime?: number; before?: number; messageId?: string }
                 | { outcome: "declined" | "uncertain"; before: number; checkMessageName?: string; messageId?: string;
                     actionId: number },
  ): string[] {
    const kv = this.ctx.storage.kv;
    const now = Date.now();
    const settled: string[] = [];
    if (settlement.outcome === "answered") {
      for (const [key, note] of this.#questions(connectionId, threadName, settlement.before, settlement.messageId,
        settlement.replyTime)) {
        if (note.outcome === "answered") continue;
        kv.put<Note>(key, { ...note, outcome: "answered", settledAt: now, retryAt: now, checkMessageName: undefined });
        settled.push(key);
      }
      return settled;
    }
    for (const [key, note] of this.#open(connectionId, threadName, settlement.before, settlement.messageId)) {
      const rest = withoutAction(note, settlement.actionId);
      if (note.outcome !== undefined ||
          (settlement.outcome === "declined" && (rest.pendingActions !== undefined || rest.applyingActions !== undefined))) {
        kv.put<Note>(key, rest);
        continue;
      }
      kv.put<Note>(key,
        { ...rest, outcome: settlement.outcome, settledAt: now, retryAt: now, checkMessageName: settlement.checkMessageName });
      settled.push(key);
    }
    return settled;
  }

  /**
   * Make the due writes of the notes just recorded or settled, within INLINE_SETTLE_BUDGET_MS. The
   * alarm is armed first, so that it finishes what this leaves, or loses to an eviction.
   */
  async #settleInline(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.#wakeBy(Date.now());
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(new Error("The Chat app's notes took too long to write.")),
      INLINE_SETTLE_BUDGET_MS);
    try {
      for (const key of keys) {
        if (budget.signal.aborted) break;
        await this.#settle(key, budget.signal);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Make the due writes to the status messages of waiting questions, settle notes whose earlier
   * writes failed, close those NOTE_TTL_MS on, forget routes unused for ROUTE_TTL_MS and picks
   * PICK_TTL_MS old. Writes to Google are bounded by MAX_NOTES_PER_SWEEP and NOTE_SWEEP_BUDGET_MS;
   * what is left stays due. Once the deployment switches the Chat app off, notes are dropped
   * unsaid. Never throws.
   */
  async #sweep(now: number): Promise<void> {
    const kv = this.ctx.storage.kv;
    // Read in full before deleting; a run that hits the limit leaves the rest due at once.
    const expired = [...kv.list<true>({
      prefix: ROUTE_AT, end: routeAtKey(now - ROUTE_TTL_MS + 1, ""), limit: MAX_ROUTES_FORGOTTEN_PER_RUN,
    })];
    for (const [entry] of expired) {
      const key = routeKey(entry.slice(ROUTE_AT.length + TIME_DIGITS + 1));
      // A message routed by the thread since moved its route on, under a later time.
      if (kv.get<Route>(key)?.at === routeAtTime(entry)) kv.delete(key);
      kv.delete(entry);
    }
    // Read in full before deleting.
    const picks = [...kv.list<Pick>({ prefix: PICK })];
    for (const [key, pick] of picks) {
      if (now > pick.createdAt + PICK_TTL_MS) kv.delete(key);
    }
    // Listed up front, and each read again in its turn: an answer handled while a write awaits may
    // have settled it.
    const keys = [...kv.list<Note>({ prefix: NOTE })].map(([key]) => key);
    if (!chatAppConfigured(this.env)) {
      for (const key of keys) kv.delete(key);
      return;
    }
    const budget = this.sweepBudget();
    try {
      let attempted = 0;
      for (const key of keys) {
        if (attempted >= MAX_NOTES_PER_SWEEP || budget.signal.aborted) break;
        const note = kv.get<Note>(key);
        // One being written already wakes the alarm itself when done (see #settle()).
        if (!note || noteDueAt(note) > now || this.#settling.has(key)) continue;
        attempted++;
        await this.#settle(key, budget.signal);
      }
    } finally {
      budget.dispose();
    }
  }

  /**
   * Make the note's due writes to Google, as #step() decides them, until it waits on something.
   * One run per note at a time: a settlement recorded while a write awaits is acted on by the run
   * that write belongs to, once it returns, which then wakes the alarm for whatever it left.
   * `signal` aborts the writes.
   */
  async #settle(key: string, signal?: AbortSignal): Promise<void> {
    if (this.#settling.has(key)) return;
    this.#settling.add(key);
    try {
      while (await this.#step(key, signal)) {
        // Stop once aborted: the note stays due, for the next alarm.
        if (signal?.aborted) break;
      }
    } finally {
      this.#settling.delete(key);
      const remaining = this.ctx.storage.kv.get<Note>(key);
      if (remaining !== undefined) await this.#wakeBy(noteDueAt(remaining));
    }
  }

  /**
   * Make the note's next due write to Google, if any, answering whether another may now be due
   * because the note was settled, or its stage moved on, while it awaited.
   * - Unsettled and due: post its status message as THINKING, or bring it up to its stage, unless
   *   its gadget's hook is gone or its owner has left the conversation, when the question is
   *   dropped, deleting the message if posted, or if it may have been.
   * - Unsettled NOTE_TTL_MS after it was asked: expired, or dropped if its gadget's hook is gone.
   * - Answered: delete the status message. Declined: say NOT_ALLOWED. Expired: say NO_ANSWER.
   *   Uncertain: look for the post, to answer or decline.
   * The row is deleted once Google has taken what settles it; a failure is tried again a minute
   * on, for SETTLE_TTL_MS, after which it is dropped with nothing more said.
   */
  async #step(key: string, signal?: AbortSignal): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    const note = kv.get<Note>(key);
    if (!note) return false;
    const now = Date.now();
    if (!chatAppConfigured(this.env)) {
      kv.delete(key);
      return false;
    }
    if (note.outcome === undefined && now >= askedAt(note) + NOTE_TTL_MS) {
      // A gadget whose hook is gone has nothing more to say, not even that it won't answer.
      if (!this.#answers(note.connectionId)) return this.#abandon(key, note);
      kv.put<Note>(key, { ...note, outcome: "expired", settledAt: now, retryAt: now });
      return true;
    }
    if (noteDueAt(note) > now) return false;
    if (note.outcome !== undefined) {
      // Where a create's response was lost, the message it may have posted, by the name it asked for.
      const status = note.posted ?? note.creating;
      if (now >= (note.settledAt ?? askedAt(note) + NOTE_TTL_MS) + SETTLE_TTL_MS ||
          (note.outcome === "answered" && status === undefined)) {
        kv.delete(key);
        return false;
      }
      switch (note.outcome) {
        case "answered":
          // Nothing supersedes an answer.
          if (!await this.#unsay(status!, signal)) return this.#failed(key, "answered");
          kv.delete(key);
          return false;
        case "declined":
        case "expired": {
          const told = await this.#sayClosed(key, note, note.outcome === "declined" ? NOT_ALLOWED : NO_ANSWER, signal);
          const current = kv.get<Note>(key);
          if (current?.outcome === "answered") {
            // Answered while it was being closed: what it posted is to be deleted.
            const posted = current.posted ?? (told.ok ? told.posted : undefined);
            if (posted !== current.posted) kv.put<Note>(key, { ...current, posted });
            return true;
          }
          if (!told.ok) return this.#failed(key, note.outcome);
          kv.delete(key);
          return false;
        }
        case "uncertain":
          return this.#reconcile(key, note, signal);
      }
    }
    // Its gadget's hook may have been turned off, or dropped, since the question was queued.
    const registration = this.#hooks.entries()
      .find(([, other]) => other.app?.connectionId === note.connectionId)?.[1];
    if (!registration) return this.#abandon(key, note);
    let current = note;
    // A DM with the app is checked only once the app has been removed from it, until found back.
    if (!note.dm || kv.get<boolean>(APP_CHECK_REQUIRED) === true) {
      const registrations = this.#appRegistrations(registration.authority);
      let joined: boolean;
      try {
        joined = await this.#ownerJoined(note.spaceName, registration.authority, false, signal);
      } catch (error) {
        logger.warn("failed to check a Chat bot hook's owner before a note", { event: "chat.app.note.owner.failed", error });
        return this.#failed(key, undefined);
      }
      // A DM's hooks stay, to answer once the app is added back.
      if (!joined && !note.dm) await this.#dropRegistrations(registrations);
      // Read again, since it may have been settled, or a reply queued or sent, meanwhile.
      const checked = kv.get<Note>(key);
      if (!checked) return false;
      if (checked.outcome !== undefined) return true;
      if (!joined || !this.#answers(note.connectionId)) return this.#abandon(key, checked);
      current = checked;
    }
    if (current.posted === undefined) return this.#post(key, signal);
    const at = Date.now();
    // No longer due, as when a reply began to be sent while the owner check awaited.
    if (noteDueAt(current) > at) return false;
    const stage = stageDue(current, at);
    if (stage === "waitingApproval" && current.shown !== "waitingApproval" && this.#busy(current.connectionId)) {
      // Its reply is queued behind a post being sent, not waiting on its owner: asked again once
      // that is sent (see #sent()), or a minute on.
      return this.#failed(key, undefined);
    }
    if (stage !== current.shown) {
      try {
        await this.#appApi(signal).updateRawMessageCards(current.posted, stageCard(current, stage).cardsV2);
      } catch (error) {
        // Deleted in Google Chat, which leaves nowhere to say anything more.
        if (error instanceof ChatApiError && error.status === 404) {
          kv.delete(key);
          return false;
        }
        logger.warn("failed to update a question's status message", { event: "chat.app.note.update.failed", error });
        return this.#failed(key, undefined);
      }
    }
    const after = kv.get<Note>(key);
    if (!after) return false;
    return this.#shown(key, { ...after, shown: stage });
  }

  /**
   * Post a waiting question's status message as THINKING. Every attempt sends the same request ID
   * and asks for the same client-assigned name, recorded as `creating` first, so that an attempt
   * whose response was lost is neither posted twice nor lost track of.
   */
  async #post(key: string, signal?: AbortSignal): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    const { requestId, messageId } = await statusIds(key);
    // Read again, since the request ID's digest awaited.
    const note = kv.get<Note>(key);
    if (!note) return false;
    if (note.outcome !== undefined) return true;
    if (note.creating === undefined) kv.put<Note>(key, { ...note, creating: `${note.spaceName}/messages/${messageId}` });
    const posted = await this.#say(note.spaceName, stageCard(note, "thinking"),
      { threadName: note.threadName, requestId, messageId, signal });
    const current = kv.get<Note>(key);
    if (!current) {
      if (posted !== undefined) await this.#unsay(posted, signal);
      return false;
    }
    if (posted === undefined) return this.#failed(key, undefined);
    const { creating: _creating, ...rest } = current;
    return this.#shown(key, { ...rest, posted, shown: "thinking" });
  }

  /**
   * Store a note whose status message was just written, answering whether another write is due
   * already: its settlement, recorded meanwhile, or its next stage.
   */
  #shown(key: string, note: Note): boolean {
    if (note.outcome !== undefined) {
      this.ctx.storage.kv.put<Note>(key, note);
      return true;
    }
    const { retryAt: _retryAt, ...waiting } = note;
    this.ctx.storage.kv.put<Note>(key, waiting);
    return noteDueAt(waiting) <= Date.now();
  }

  /**
   * Drop a waiting question, or one whose denied reply is still being looked for, whose gadget's
   * hook is gone or whose owner has left: unsaid when its status message was never posted, and
   * otherwise, or when it may have been, as answered, so that the message is deleted. Answers
   * whether that is due.
   */
  #abandon(key: string, note: Note): boolean {
    if (note.posted === undefined && note.creating === undefined) {
      this.ctx.storage.kv.delete(key);
      return false;
    }
    const now = Date.now();
    this.ctx.storage.kv.put<Note>(key,
      { ...note, outcome: "answered", settledAt: now, retryAt: now, checkMessageName: undefined });
    return true;
  }

  /**
   * Settle an "uncertain" note by whether Google has the post its denied send may have made:
   * answered if it does, unless its question was sent after that post; declined if it has none,
   * unless another post for the question is still waiting or being sent; and tried again later if
   * it can't say. A question not settled so waits again.
   */
  async #reconcile(key: string, note: Note, signal?: AbortSignal): Promise<boolean> {
    let outcome: "answered" | "declined";
    let replyTime: number | undefined;
    try {
      const found = await this.#appApi(signal).getMessage(note.checkMessageName!);
      outcome = "answered";
      replyTime = found.createdAt.valueOf() || undefined;
    } catch (error) {
      if (!(error instanceof DeletedChatMessageError || (error instanceof ChatApiError && error.status === 404))) {
        logger.warn("failed to tell whether a denied Chat post was sent", { event: "chat.app.note.reconcile.failed", error });
        return this.#failed(key, "uncertain");
      }
      outcome = "declined";
    }
    const current = this.ctx.storage.kv.get<Note>(key);
    if (!current) return false;
    if (current.outcome === "uncertain") {
      const askedAfter = outcome === "answered" && replyTime !== undefined && current.messageTime !== undefined &&
        current.messageTime > replyTime;
      const stillAwaited = outcome === "declined" &&
        (current.pendingActions !== undefined || current.applyingActions !== undefined);
      if (askedAfter || stillAwaited) {
        const { outcome: _outcome, checkMessageName: _check, settledAt: _settledAt, retryAt: _retryAt, ...unsettled } =
          current;
        this.ctx.storage.kv.put<Note>(key, unsettled);
      } else {
        this.ctx.storage.kv.put<Note>(key,
          { ...current, outcome, checkMessageName: undefined, settledAt: Date.now(), retryAt: Date.now() });
      }
    }
    return true;
  }

  /**
   * After a failed write for a note with `outcome`, try again a minute on; or, when it was settled
   * meanwhile, act on that at once (answering true).
   */
  async #failed(key: string, outcome: Note["outcome"]): Promise<boolean> {
    const current = this.ctx.storage.kv.get<Note>(key);
    if (!current) return false;
    if (current.outcome !== outcome) return true;
    const retryAt = Date.now() + MINUTE_MS;
    this.ctx.storage.kv.put<Note>(key, { ...current, retryAt });
    await this.#wakeBy(retryAt);
    return false;
  }

  /**
   * Close a question with `text`, in place of its status message, which may have been posted
   * though its create's response was lost, or in a new one when none was, answering with the
   * message that says it.
   */
  async #sayClosed(key: string, note: Note, text: string, signal?: AbortSignal,
  ): Promise<{ ok: true; posted?: string } | { ok: false }> {
    const status = note.posted ?? note.creating;
    const card = botStatusCard({ displayName: note.displayName, text });
    if (status !== undefined) {
      try {
        await this.#appApi(signal).updateRawMessageCards(status, card.cardsV2);
        return { ok: true, posted: status };
      } catch (error) {
        if (!(error instanceof ChatApiError && error.status === 404)) {
          logger.warn("failed to close a question's status message", { event: "chat.app.note.close.failed", error });
          return { ok: false };
        }
        // Deleted in Google Chat meanwhile, which leaves nothing to correct; or never created.
        if (note.posted !== undefined) return { ok: true };
      }
    }
    // Asking for the status message's own client-assigned ID, so that this and a THINKING create
    // that Google takes late never both post: whichever comes second is refused, and a refused
    // close is tried again, finding the status message then.
    const posted = await this.#say(note.spaceName, card,
      { threadName: note.threadName, requestId: await requestIdFor(`closed:${key}`),
        messageId: (await statusIds(key)).messageId, signal });
    return posted === undefined ? { ok: false } : { ok: true, posted };
  }

  /** Delete a status message the Chat app posted, answering whether Google no longer has it. */
  async #unsay(messageName: string, signal?: AbortSignal): Promise<boolean> {
    try {
      await this.#appApi(signal).deleteMessage(messageName);
      return true;
    } catch (error) {
      if (error instanceof ChatApiError && error.status === 404) return true;
      logger.warn("failed to delete a status message the Chat app posted", { event: "chat.app.note.delete.failed", error });
      return false;
    }
  }

  /**
   * The driver's one alarm, which #wakeBy() and #reschedule() set for the earliest time any of
   * these is due:
   * - delivering each queued message whose (re)try time has come, with backoff on failure;
   * - forgetting finished messages once the 24-hour dedupe window has passed;
   * - renewing each subscription some hook still uses, retrying soon if renewal fails;
   * - dropping expired subscriptions no hook uses any more;
   * - forgetting which messages to the Chat app were routed once SEEN_TTL_MS has passed;
   * - updating the status messages of waiting questions, and closing them a day later (see
   *   #sweep()), after delivering, so that notes never hold back what gadgets are told.
   */
  async alarm(): Promise<void> {
    await this.#trackAccounts();
    const now = Date.now();
    await this.#hooks.run(now);
    await this.#sweep(Date.now());
    // Read in full before deleting; a run that hits the limit leaves the rest due at once.
    const expired = [...this.ctx.storage.kv.list<true>({
      prefix: SEEN_AT, end: seenAtKey(now - SEEN_TTL_MS + 1, ""), limit: MAX_SEEN_FORGOTTEN_PER_RUN,
    })];
    for (const [entry] of expired) {
      const key = seenKey(entry.slice(SEEN_AT.length + TIME_DIGITS + 1));
      // A resend routed again after its row expired filed a new row, under a later time.
      if (seenTime(this.ctx.storage.kv.get<SeenEntry>(key)) === seenAtTime(entry)) this.ctx.storage.kv.delete(key);
      this.ctx.storage.kv.delete(entry);
    }
    // Listed up front: a request handled while a renewal awaits may list too, which would
    // invalidate a live iterator. Each is read again in its turn, as an enable handled meanwhile
    // may have subscribed again, or come to use it.
    const keys = [...this.ctx.storage.kv.list<Subscription>({ prefix: "sub:" })].map(([key]) => key);
    for (const key of keys) {
      const subscription = this.ctx.storage.kv.get<Subscription>(key);
      if (!subscription) continue;
      const authority = key.slice("sub:".length);
      // A Chat bot hook uses no subscription.
      const registration = this.#hooks.entries()
        .find(([, candidate]) => !candidate.app && candidate.authority === authority)?.[1];
      if (!registration) {
        // Unused subscriptions simply lapse.
        if (subscription.expireTime <= now) this.ctx.storage.kv.delete(key);
      } else if (subscription.renewAt <= now) {
        await this.#renew(registration, subscription).catch(error => {
          logger.warn("failed to renew a Chat subscription", { event: "chat.hooks.renew.failed", error });
          // An enable may have replaced the subscription meanwhile, which this must not overwrite.
          if (this.ctx.storage.kv.get<Subscription>(key)?.name !== subscription.name) return;
          this.ctx.storage.kv.put(key, { ...subscription, renewAt: now + RENEW_RETRY_MS });
        });
      }
    }
    await this.#reschedule();
  }

  /**
   * Tell the account that this driver holds hooks of its, so that disconnecting it reaches them.
   * Refuses an account disconnected already, or meanwhile: its hooks were dropped then.
   */
  async #track(userObjectId: string, spaceName: string): Promise<void> {
    const tracked = await this.#account(userObjectId).trackHookDriver({ kind: "chat", name: spaceName });
    if (!tracked || this.ctx.storage.kv.get(forgottenKey(userObjectId)) !== undefined) throw new Error(DISCONNECTED);
    this.ctx.storage.kv.put(trackedKey(userObjectId), Date.now());
  }

  /**
   * Tell each account with hooks here that this driver holds them, as register() does, and again
   * each TRACKING_RECHECK_MS. A hook registered before accounts kept track has no record of it,
   * which disconnecting its account needs to reach it; failing, it is told at the next alarm. An
   * account disconnected without dropping its hooks here, before it could be told or by a
   * disconnect that couldn't reach this driver, has them dropped now.
   */
  async #trackAccounts(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const due = new Map(this.#hooks.entries()
      .filter(([, { userObjectId }]) => (kv.get<number>(trackedKey(userObjectId)) ?? 0) <= Date.now() - TRACKING_RECHECK_MS)
      .map(([, { userObjectId, spaceName }]) => [userObjectId, spaceName]));
    for (const [userObjectId, spaceName] of due) {
      try {
        if (await this.#account(userObjectId).trackHookDriver({ kind: "chat", name: spaceName })) {
          kv.put(trackedKey(userObjectId), Date.now());
        } else {
          await this.forgetAccount(userObjectId);
        }
      } catch (error) {
        logger.warn("failed to note a Chat hook driver with its account", { event: "chat.hooks.track.failed", error });
      }
    }
  }

  /**
   * Create the account's subscription to this space, joining any creation already in flight.
   * Refuses, and deletes, a subscription Google attributes to anyone else.
   */
  #subscribe({ spaceName, authority, userObjectId }: Registration): Promise<void> {
    return this.#subscribing.run(authority, async () => {
      const api = new WorkspaceEventsApi(this.#tokens(userObjectId));
      const created = await api.create(spaceName, this.env.PUBSUB_CHAT_TOPIC!);
      if (created.authority !== authority) {
        await api.delete(created.name);
        throw new Error("This Google Chat connection now belongs to a different Google account. Reconnect the original account.");
      }
      this.#putSubscription(authority, created);
    });
  }

  async #renew(registration: Registration, subscription: Subscription): Promise<void> {
    const api = new WorkspaceEventsApi(this.#tokens(registration.userObjectId));
    const current = await api.get(subscription.name);
    if (!current || current.state === "DELETED" || Date.parse(current.expireTime) <= Date.now()) {
      return this.#subscribe(registration);
    }
    this.#putSubscription(registration.authority, await api.renew(current));
  }

  #putSubscription(authority: string, subscription: SubscriptionRaw): void {
    this.ctx.storage.kv.put<Subscription>(subscriptionKey(authority), {
      name: subscription.name,
      expireTime: Date.parse(subscription.expireTime),
      renewAt: Date.now() + RENEW_INTERVAL_MS,
    });
  }

  #tokens(userObjectId: string): AccessTokenProvider {
    const account = this.#account(userObjectId);
    return async opts => (await account.getAccessToken(opts)).token;
  }

  #account(userObjectId: string) {
    return this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(userObjectId));
  }

  async #wakeBy(time: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || time < current) await this.ctx.storage.setAlarm(time);
  }

  async #reschedule(): Promise<void> {
    let next = Infinity;
    const wakeAt = (time: number) => {
      next = Math.min(next, time);
    };
    const queueDue = this.#hooks.nextDue();
    if (queueDue !== undefined) wakeAt(queueDue);
    const authorities = new Set(this.#hooks.entries()
      .filter(([, registration]) => !registration.app).map(([, registration]) => registration.authority));
    for (const [key, subscription] of this.ctx.storage.kv.list<Subscription>({ prefix: "sub:" })) {
      wakeAt(authorities.has(key.slice("sub:".length)) ? subscription.renewAt : subscription.expireTime);
    }
    for (const [entry] of this.ctx.storage.kv.list<true>({ prefix: SEEN_AT, limit: 1 })) {
      wakeAt(seenAtTime(entry) + SEEN_TTL_MS);
    }
    const now = Date.now();
    for (const [key, note] of this.ctx.storage.kv.list<Note>({ prefix: NOTE })) {
      // One being written wakes the alarm itself when done (see #settle()); until then, a bounded
      // wake recovers it should this object be reset mid-write, without waking at once.
      wakeAt(this.#settling.has(key) ? Math.max(noteDueAt(note), now + INLINE_SETTLE_BUDGET_MS) : noteDueAt(note));
    }
    for (const [entry] of this.ctx.storage.kv.list<true>({ prefix: ROUTE_AT, limit: 1 })) {
      wakeAt(routeAtTime(entry) + ROUTE_TTL_MS);
    }
    for (const [, pick] of this.ctx.storage.kv.list<Pick>({ prefix: PICK })) wakeAt(pick.createdAt + PICK_TTL_MS + 1);
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }

  /** The app's client, `signal` aborting its requests and the token exchanges they start. */
  #appApi(signal?: AbortSignal): ChatApi {
    return new ChatApi(chatAppTokens(this.env, signal), signal);
  }

  /**
   * Post `card` as the Chat app, to `viewer` alone when set, and answer with the message's name.
   * Never throws, since a failed event is sent again, which would repeat whatever was said;
   * `requestId` makes Google answer a repeat with the message the first attempt posted, whatever
   * it said, and `messageId` names it (`client-...`) before Google answers. `signal` aborts it.
   */
  async #say(spaceName: string, card: ChatAppCard,
             to: { threadName?: string; viewer?: string; requestId?: string; messageId?: string; signal?: AbortSignal } = {},
  ): Promise<string | undefined> {
    try {
      const posted = await this.#appApi(to.signal).createRawMessage(spaceName,
        { ...card, threadName: to.threadName, privateMessageViewer: to.viewer },
        { requestId: to.requestId, messageId: to.messageId });
      return posted.name;
    } catch (error) {
      logger.warn("failed to post as the Chat app", { event: "chat.app.say.failed", error });
      return undefined;
    }
  }
}

/** A UUID-shaped `messages.create` request ID, the same for every send of what `seed` names. */
async function requestIdFor(seed: string): Promise<string> {
  const hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seed)))]
    .slice(0, 16).map(byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The request ID of every private answer to the message `messageName` (connect this space, help,
 * the picker), so that Google posts one of them however often it is sent, and whatever answer
 * it would draw by then.
 */
const answerRequestId = (messageName: string) => requestIdFor(`reply:${messageName}`);

/**
 * The `messages.create` request ID of a question's status message, under `key`, and the
 * client-assigned ID (`client-...`) that every create of it asks for.
 */
async function statusIds(key: string): Promise<{ requestId: string; messageId: string }> {
  const requestId = await requestIdFor(`status:${key}`);
  return { requestId, messageId: `client-${requestId}` };
}

// ── Workspace Events API ────────────────────────────────────────────

const EVENTS_API_BASE = "https://workspaceevents.googleapis.com/v1";
const MESSAGE_CREATED = "google.workspace.chat.message.v1.created";
const MESSAGES_CREATED = "google.workspace.chat.message.v1.batchCreated";

type SubscriptionRaw = {
  name: string; authority: string; state: string; expireTime: string;
  notificationEndpoint?: { pubsubTopic?: string };
};
type OperationRaw = { name: string; done?: boolean; response?: SubscriptionRaw; error?: { code?: number } };

class WorkspaceEventsApi {
  constructor(private getAccessToken: AccessTokenProvider) {}

  /** Create the account's subscription, or adopt the one an unanswered earlier create left. */
  async create(spaceName: string, topic: string): Promise<SubscriptionRaw> {
    const targetResource = `//chat.googleapis.com/${spaceName}`;
    try {
      return await this.#operation("subscriptions.create", "/subscriptions", "POST", {
        targetResource,
        eventTypes: [MESSAGE_CREATED],
        notificationEndpoint: { pubsubTopic: topic },
        payloadOptions: { includeResource: true },
      });
    } catch (error) {
      // Google holds one subscription per app, account and space, so a create that outlived our
      // wait, or whose response was lost, refuses the next. It is ours if it publishes to our
      // topic, and is renewed, since it may be in its last minutes.
      if (!(error instanceof ChatApiError && error.rpcCode === "ALREADY_EXISTS")) throw error;
      const filter = `event_types:"${MESSAGE_CREATED}" AND target_resource="${targetResource}"`;
      const { subscriptions = [] } = await this.#request<{ subscriptions?: SubscriptionRaw[] }>(
        "subscriptions.list", `/subscriptions?filter=${encodeURIComponent(filter)}`);
      const existing = subscriptions.find(candidate => candidate.notificationEndpoint?.pubsubTopic === topic);
      if (!existing) throw error;
      return this.renew(existing);
    }
  }

  /** The subscription, or null once Google no longer has it. */
  async get(name: string): Promise<SubscriptionRaw | null> {
    try {
      return await this.#request<SubscriptionRaw>("subscriptions.get", `/${name}`);
    } catch (error) {
      if (error instanceof ChatApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** Extend the subscription to its maximum lifetime, reactivating it first if Google suspended it. */
  async renew({ name, state }: SubscriptionRaw): Promise<SubscriptionRaw> {
    if (state === "SUSPENDED") await this.#operation("subscriptions.reactivate", `/${name}:reactivate`, "POST", {});
    return this.#operation("subscriptions.patch", `/${name}?updateMask=ttl`, "PATCH", { ttl: "0s" });
  }

  /** Delete the subscription; Google finishes the operation without us. */
  async delete(name: string): Promise<void> {
    await this.#request("subscriptions.delete", `/${name}`, { method: "DELETE" });
  }

  /** Subscription writes are long-running operations; wait briefly for one to finish. */
  async #operation(operation: string, path: string, method: string, body: object): Promise<SubscriptionRaw> {
    let result = await this.#request<OperationRaw>(operation, path, { method, body: JSON.stringify(body) });
    for (let attempt = 0; !result.done; attempt++) {
      if (attempt === 5) throw new Error(`Google Workspace Events ${operation} did not finish in time.`);
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
      result = await this.#request<OperationRaw>(operation, `/${result.name}`);
    }
    if (!result.response) {
      throw new Error(`Google Workspace Events ${operation} failed [code=${result.error?.code ?? "unknown"}]`);
    }
    return result.response;
  }

  async #request<T>(operation: string, path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetchWithAuthRetry(`${EVENTS_API_BASE}${path}`, {
      ...init, headers: { "Content-Type": "application/json" },
    }, this.getAccessToken);
    if (!response.ok) await chatApiFailure(operation, response);
    return response.json<T>();
  }
}

// ── Push ingest ─────────────────────────────────────────────────────

/** Queue the new messages one Workspace Events push reports with their space's driver; ignore anything else. */
export async function ingestChatPush(attributes: Record<string, string>, data: string,
                                     exports: Cloudflare.Exports): Promise<void> {
  const type = attributes["ce-type"];
  const spaceName = attributes["ce-subject"]?.match(/^\/\/chat\.googleapis\.com\/(spaces\/[^/]+)$/)?.[1];
  const subscription = attributes["ce-source"]?.match(/^\/\/workspaceevents\.googleapis\.com\/(subscriptions\/[^/]+)$/)?.[1];
  if ((type !== MESSAGE_CREATED && type !== MESSAGES_CREATED) || !spaceName || !subscription) return;
  const event = JSON.parse(data) as {
    message?: ChatMessageRaw;
    messages?: { message?: ChatMessageRaw }[];
  };
  const messages = type === MESSAGE_CREATED ? [event.message] : (event.messages ?? []).map(entry => entry.message);
  await exports.ChatHookDriver.getByName(spaceName)
    .ingest(subscription, messages.filter(message => message !== undefined));
}
