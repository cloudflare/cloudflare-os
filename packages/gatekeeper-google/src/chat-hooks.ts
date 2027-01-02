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
// addressed to its gadget, and never what Pub/Sub pushes. An Always-listening one (`listenAll`)
// uses its owner's subscription too: Pub/Sub brings it what people write without @mentioning the
// app, and the endpoint alone what does, so that a message addressed to one gadget, or asking for
// help, reaches no other.

import { DurableObject, RpcTarget, WorkerEntrypoint, type RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { HookRegistry, type HookCapabilities, type HookDelivery } from "@gadgets/gatekeeper-kit/hook-registry";
import { SingleFlight } from "@gadgets/gatekeeper-kit/single-flight";
import type { HookController, HookInitiator, HookTargetMetadata } from "@gadgets/workshop-shared/gatekeeper";
import { fetchWithAuthRetry, type AccessTokenProvider } from "./auth-retry";
import {
  ChatApi, ChatApiError, ChatAppAbsentError, chatApiFailure, isChatMessageGone, isJoinedOwner, spaceSupportsThreads,
  type ChatMessageRaw, type ChatSpaceRaw, type ChatUserRaw,
} from "./chat-api";
import {
  appMentionedAlone, mentionsAppOrUnverifiedBot, routeMention, type DenialScope, type MentionRoute,
} from "./chat-addressing";
import { INTERACTION_DEADLINE_MS, chatAppConfigured, chatAppTokens, remaining, withDeadline, type ChatAppEnv } from "./chat-app";
import {
  MAX_PICKER_BUTTONS, accessDeniedCard, alwaysListeningCard, botStatusCard, connectSpaceCard, gadgetHelpCard,
  gadgetPickerCard, gadgetPickerResolvedCard, workshopUrlFor, type ChatAppCard, type ChatCardV2,
} from "./chat-app-cards";
import type { ChatMessageHook, ChatMessageInfo } from "./chat-types";
import { getBaseUrl, type GoogleOAuthEnv } from "./oauth";
import { obsContext } from "./observability";
import { chatHooksConfigured, type PushHooksEnv } from "./pubsub-push";
import {
  GOOGLE_CHAT_APP_SPACE_RESOURCE, GOOGLE_CHAT_RESOURCE, GOOGLE_CHAT_SPACE_RESOURCE, GOOGLE_CHAT_THREAD_RESOURCE,
} from "./resources";

const logger = obsContext.createLogger({ component: "gatekeeper.google.chat-hooks", vendorId: "google" });

type Env = Cloudflare.Env & PushHooksEnv & ChatAppEnv & GoogleOAuthEnv & { CLIENT_ID?: string };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export type ChatMessageHookTarget = RpcTarget & ChatMessageHook;

/** Where a hook delivers, sealed into its delivery stub by the facet's `ctx.restore()`. */
export type ChatHookParams = { spaceName: string; threadName?: string };

/**
 * What a Chat bot question was queued for: how many times the app had been removed from the
 * conversation when it was asked, the hook registration it went to, the Chat app project it was
 * asked of (absent from questions queued before it was), and when Google says it was written, if
 * it said (see ChatHookDriver.startQuestion()).
 */
export type ChatAppQuestion = { appGeneration: number; registration: string; appProject?: string; messageTime?: number };

/**
 * What an Always-listening hook's message was queued for, as a question is, with who wrote it, when
 * it was queued, and whether it @mentioned the app (`mention`) or not (`ambient`).
 */
export type ChatListenerDelivery = ChatAppQuestion & {
  source: "ambient" | "mention"; asker: ChatUserRaw; enqueuedAt: number;
};

/**
 * A queued message, with the question it was addressed with when something addressed it to the
 * hook, and, for a Chat bot hook, what it was queued for: `listener` for an Always-listening one,
 * which has no status message, and `queuedFor` for any other.
 */
export type ChatHookMessage = ChatMessageRaw & {
  prompt?: string; queuedFor?: ChatAppQuestion; listener?: ChatListenerDelivery;
};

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
   * `listenAll` when every message they write prompts it, not just @mentions of the app, never in
   * a DM; `threaded` then says whether the conversation's messages have threads, which what Pub/Sub
   * pushes does not.
   */
  app?: {
    connectionId: string; slug: string; displayName: string; dm?: boolean; allowedAskers?: readonly string[];
    listenAll?: true; threaded?: boolean;
  };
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

// --- Driver ---

/** A subscription that includes resource data lives at most 4 hours. */
const RENEW_INTERVAL_MS = 3 * HOUR_MS;
/** Leaves several retries of a failed renewal within the hour before the subscription lapses. */
const RENEW_RETRY_MS = 15 * MINUTE_MS;
/**
 * How often each account with hooks here is asked again whether it knows of this driver: hooks its
 * disconnect failed to drop stay until then, when it answers no.
 */
const TRACKING_RECHECK_MS = 24 * HOUR_MS;
/** How long after an account could not be asked that it is asked again. */
const TRACKING_RETRY_MS = 15 * MINUTE_MS;

type Registration = Omit<ChatHookProps, "key" | "delivery"> & {
  /**
   * Minted for each registering of a Chat bot hook. Turning a hook off and on again registers it
   * under the same key, so this tells a check begun before that which registration it was about.
   */
  generation?: string;
  /** When an Always-listening hook was registered: nothing written before reaches it. */
  enabledAt?: number;
};
type Capabilities = HookCapabilities<ChatMessageHookTarget, ChatHookMessage>;
/** `topic` is what it publishes to, once known; absent from rows stored before it was. */
type Subscription = { name: string; expireTime: number; renewAt: number; topic?: string };
/** A Chat bot hook by key and generation, as listed before a check awaits. */
type RegistrationRef = readonly [key: string, generation: string | undefined];

const SUB = "sub:";
const subscriptionKey = (authority: string) => `${SUB}${authority}`;
/**
 * When the account last confirmed it knows this driver holds hooks of its (see
 * UserAccount.trackHookDriver()), backdated once it can't be asked so that it is due
 * TRACKING_RETRY_MS later.
 */
const trackedKey = (userObjectId: string) => `tracked:${userObjectId}`;
/** Set when a disconnected account's hooks are dropped, so that an enable it was making is refused. */
const forgottenKey = (userObjectId: string) => `forgotten:${userObjectId}`;

const DISCONNECTED = "This Google account has been disconnected.";
const NOT_GRANTED = "This Google account has not granted access to the requested resource. Reconnect to grant it.";
const ALREADY_HOOKED = "This connection already has an active hook in this conversation. " +
  "Disable or delete the existing hook first, then enable this one.";
const ANOTHER_ACCOUNT = "This Google Chat connection now belongs to a different Google account. Reconnect the original account.";
export const HOOKS_NOT_CONFIGURED = "Google Chat hooks are not configured on this deployment.";
export const ANOTHER_OWNER = "Someone else's gadget already answers as the Cloudflare OS app in this conversation. " +
  "Only one person's gadgets can answer in a conversation.";

/**
 * How long a yes, that a hook's owner is still in the conversation, is trusted: a burst of
 * questions, and delivering each, asks Google once, and a person who leaves can still prompt
 * their gadget for at most this long.
 */
const OWNER_CHECK_TTL_MS = 10_000;
/**
 * How many times a question's status message is created, each one Google put outside the
 * question's thread being deleted, before the question goes without one.
 */
const MAX_STATUS_PLACEMENT_ATTEMPTS = 3;
export const CREDENTIALS_CHANGED = "Google account credentials changed while verifying binding.";
const MEMBERSHIP_CHECK_EXPIRED = "Chat membership check expired.";
const OWNER_UNAVAILABLE = "This gadget's hook can no longer read this conversation as the account it was enabled with.";
/** An answer to a check begun before the owner's hooks here changed, or the app was removed. */
const MEMBERSHIP_CHECK_RESET = "Chat membership check reset.";
/**
 * Set while no check with the app's own access has found the app in the conversation since its
 * first gadget here was enabled, or since the app was removed from it.
 */
const APP_CHECK_REQUIRED = "appCheckRequired";
/** How many times the app has been removed from the conversation while a gadget answered here. */
const APP_GENERATION = "appGeneration";
/** When Google says the app was last removed from the conversation, by the event's `eventTime`, in ms. */
const APP_REMOVED_AT = "appRemovedAt";
/** APP_GENERATION as the last removal Google reported without a time made it, which every pick from before it predates. */
const APP_UNTIMED_REMOVAL_GENERATION = "appUntimedRemovalGeneration";
/**
 * When Google last reported the Chat app of a project gone from the conversation, and added to it,
 * and when it was last seen in it, by a message it was sent or a check, in ms: by Google's own times,
 * where it gives them, so that events it sends late or out of order are taken in order.
 * `inferredResumeAt` is when it was first seen since it was gone, and `probeAbsentAt` when a check
 * last found it gone.
 */
type AppPresence = { goneAt?: number; addedAt?: number; seenAt?: number; inferredResumeAt?: number; probeAbsentAt?: number };
const appPresenceKey = (appProject: string) => `appPresence:${appProject}`;
/** How long after a check found the app gone, with no removal reported, before another may find it back. */
const APP_RECHECK_MS = 5 * MINUTE_MS;

/**
 * Until when Always-listening hooks are paused, for good (`Infinity`) once Google reported the app
 * gone, or for APP_RECHECK_MS where only a check found so, and, once it is back, since when: as
 * Google reported, or else as inferred. Never the latter where it was not known to have gone,
 * whatever the app is sent, as Pub/Sub may push a message after the app is sent a later one.
 */
function appStanding({
  goneAt = -Infinity, addedAt = -Infinity, seenAt = -Infinity, inferredResumeAt = -Infinity, probeAbsentAt = -Infinity,
}: AppPresence): { pausedUntil: number; resumedAt: number } {
  // Added back since a check found it gone, so its removal went unreported.
  const removedAt = addedAt >= probeAbsentAt ? Math.max(goneAt, probeAbsentAt) : goneAt;
  const pausedUntil = probeAbsentAt > addedAt && probeAbsentAt >= seenAt ? probeAbsentAt + APP_RECHECK_MS : -Infinity;
  if (removedAt === -Infinity) return { pausedUntil, resumedAt: -Infinity };
  if (addedAt >= removedAt) return { pausedUntil, resumedAt: addedAt };
  return inferredResumeAt > removedAt ? { pausedUntil, resumedAt: inferredResumeAt } : { pausedUntil: Infinity, resumedAt: Infinity };
}

/** The user (`users/{id}`) the Chat app of a project is, once known, which its @mentions name. */
const appUserKey = (appProject: string) => `appUser:${appProject}`;

/**
 * How old a message that did not @mention the app may be when an Always-listening hook is given it:
 * one delayed or retried past this is dropped, since a late answer to passing chatter is only noise.
 */
const PASSIVE_MAX_AGE_MS = 5 * MINUTE_MS;

/**
 * The gadget a thread's addressed messages last went to, which its bare mentions follow, and when
 * Google says the message that sent the thread to that gadget was written, so that a late event
 * neither routes it back nor follows a gadget named only after it was written.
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
/** How many of a question's replies already denied or withdrawn its note remembers. */
const MAX_CLOSED_ACTIONS = 10;

// What a question's status message says, under its gadget's name, while it waits.
type Stage = "thinking" | "stillWorking" | "waitingApproval" | "sending";
// What it says once the question is closed with no answer.
const NOT_ALLOWED = "This bot was not allowed to post its response.";
const NO_ANSWER = "No answer is coming for this question.";

/**
 * A question queued for a gadget at `askedAt`, under `note:{messageName}`, sent at `messageTime`
 * when Google said. While `unstarted`, as the Workshop has yet to allow its firing and may refuse
 * to, nothing is said of it, and a reply sent all the same deletes it. Then its status message,
 * public in its thread and headed by the gadget's `displayName`, is posted at once as THINKING:
 * `creating` names it, by the client-assigned name the post asks for, from before it is sent until
 * Google confirms it as `posted`, and `shown` is the stage it last said. It says STILL_WORKING
 * NOTE_DELAY_MS on, unless the gadget queued a reply first, when it says WAITING_APPROVAL from
 * APPROVAL_WAIT_DELAY_MS after `approvalQueuedAt`, the first of the replies still waiting for
 * approval, `pendingActions` (by action ID), was queued. While any reply is being sent,
 * `applyingActions`, until `applyingUntil` (SENDING_TTL_MS after the last began, in case the call
 * that ends it is lost), it says what it said or, with `showSending`, set when that was
 * WAITING_APPROVAL, SENDING. `closedActions` are the replies already denied or withdrawn, whose
 * queued() arriving late is ignored. It is settled at `settledAt` by an `outcome`:
 * - "answered": a reply was sent, so the status message is deleted;
 * - "declined": the last reply waiting was denied, so it says NOT_ALLOWED;
 * - "expired": none came NOTE_TTL_MS after the question, so it says NO_ANSWER;
 * - "uncertain": replies denied after an attempt to send them are looked for, in turn, as
 *   `checkMessageNames`: any found decides answered; none, unless another reply is still waiting, declined.
 *   `hadDeclined` records, until the question settles, that one of its replies was denied unsent:
 *   none found, nor any denied unsent, leaves it waiting again (a reply found posted before it was
 *   for an earlier question).
 * A failed write is tried again at `retryAt`. A settled row stays until Google has taken what
 * settles it, for SETTLE_TTL_MS.
 */
type Note = {
  spaceName: string; connectionId: string; threadName?: string; dm: boolean;
  /** Set until startQuestion(). */
  unstarted?: true;
  /** Absent from rows stored before it was. */
  displayName?: string;
  messageTime?: number;
  /** Absent from rows stored before it was, which have `dueAt`, NOTE_DELAY_MS later, instead. */
  askedAt?: number; dueAt?: number;
  /**
   * Never empty: absent instead, as are `approvalQueuedAt` without `pendingActions`, and
   * `applyingUntil` and `showSending` without `applyingActions`.
   */
  pendingActions?: number[]; approvalQueuedAt?: number; applyingActions?: number[]; applyingUntil?: number;
  showSending?: boolean; closedActions?: number[];
  shown?: Stage; retryAt?: number; creating?: string; posted?: string;
  /**
   * How many misplaced status messages were deleted, each of which leaves the next create a new
   * request, under new IDs (see statusIds()).
   */
  statusAttempt?: number;
  /**
   * The Chat app project (CHAT_APP_PROJECT_NUMBER) the question was asked of, which alone can
   * write its status message, since another can neither edit nor delete it. Absent from rows stored
   * before it was.
   */
  appProject?: string;
  outcome?: "answered" | "declined" | "expired" | "uncertain"; settledAt?: number;
  checkMessageNames?: string[]; hadDeclined?: boolean;
};
const NOTE = "note:";
const noteKey = (messageName: string) => `${NOTE}${messageName}`;
const askedAt = (note: Note) => note.askedAt ?? note.dueAt! - NOTE_DELAY_MS;

/** Whether a reply for `note` is being sent at `now`, as applying() was told within SENDING_TTL_MS. */
const isSending = (note: Note, now = Date.now()) => (note.applyingUntil ?? 0) > now;

/** Whether a reply for `note` waits for approval, or is being sent at `now`. */
const awaitsReply = (note: Note, now = Date.now()) => note.pendingActions !== undefined || isSending(note, now);

/** `note` with the reply `actionId` no longer waiting for approval, nor being sent. */
function withoutAction(note: Note, actionId: number): Note {
  const { pendingActions, approvalQueuedAt, applyingActions, applyingUntil, showSending, ...rest } = note;
  const pending = pendingActions?.filter(id => id !== actionId) ?? [];
  // Nor any other whose send was never said to have ended.
  const applying = isSending(note) ? applyingActions!.filter(id => id !== actionId) : [];
  return {
    ...rest,
    ...(pending.length > 0 ? { pendingActions: pending, approvalQueuedAt } : {}),
    ...(applying.length > 0 ? { applyingActions: applying, applyingUntil, showSending } : {}),
  };
}

/** `note` with the reply `actionId` denied or withdrawn, so no longer waited on, nor queued again. */
const closing = (note: Note, actionId: number): Note => ({
  ...withoutAction(note, actionId), closedActions: [...note.closedActions ?? [], actionId].slice(-MAX_CLOSED_ACTIONS),
});

/** `note`, unsettled with its status message posted, with a failed write to it superseded by the next one. */
function supersedingRetry(note: Note): Note {
  if (note.outcome !== undefined || note.posted === undefined) return note;
  const { retryAt: _retryAt, ...rest } = note;
  return rest;
}

/** `note` no longer settled, to wait again, still recording any reply denied unsent. */
function unsettled(note: Note): Note {
  const { outcome: _outcome, checkMessageNames: _check, settledAt: _settledAt, retryAt: _retryAt, ...rest } = note;
  return rest;
}

/** `note` settled by `outcome` at `now`, its write due at once. */
const settledAs = (note: Note, outcome: NonNullable<Note["outcome"]>, now: number, checkMessageNames?: string[]): Note =>
  ({ ...note, outcome, settledAt: now, retryAt: now, checkMessageNames,
    hadDeclined: outcome === "uncertain" ? note.hadDeclined : undefined });

/** `note` with the reply `actionId` waiting for approval, from `now` unless another already was. */
const awaitingApproval = (note: Note, actionId: number, now: number): Note =>
  ({ ...note, pendingActions: [...note.pendingActions ?? [], actionId], approvalQueuedAt: note.approvalQueuedAt ?? now });

/** Whether a reply of `actionId` waits for approval for `note`, or is being sent. */
const tracks = (note: Note, actionId: number) =>
  note.pendingActions?.includes(actionId) === true || note.applyingActions?.includes(actionId) === true;

/** The stage a waiting question's status message is to say at `now`. */
function stageDue(note: Note, now: number): Stage {
  if (isSending(note, now)) return note.showSending ? "sending" : note.shown ?? "thinking";
  // Not STILL_WORKING just before WAITING_APPROVAL.
  if (note.approvalQueuedAt !== undefined) {
    return now >= note.approvalQueuedAt + APPROVAL_WAIT_DELAY_MS ? "waitingApproval" : note.shown ?? "thinking";
  }
  return now >= askedAt(note) + NOTE_DELAY_MS ? "stillWorking" : "thinking";
}

/** When the stage due next differs from the one its status message says. */
function stageChangesAt(note: Note): number {
  if (note.applyingUntil !== undefined) return note.applyingUntil;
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
  if (note.unstarted) return closesAt;
  // Not written while a reply is being sent, but to say so with `showSending`, nor closed, as it
  // may yet answer it (see #step()).
  const dueNow = note.posted === undefined || (note.showSending === true && note.shown !== "sending");
  const nextAt = dueNow
    ? note.retryAt ?? askedAt(note)
    : Math.max(note.retryAt ?? stageChangesAt(note), note.applyingUntil ?? 0);
  return Math.min(nextAt, Math.max(closesAt, note.applyingUntil ?? 0));
}

/** A status message's card at `stage`: its gadget's name, then where the question stands. */
function stageCard(note: Note, stage: Stage): ChatAppCard {
  const text = { thinking: "Thinking...", stillWorking: "Still working...",
    waitingApproval: "Finished. Waiting for owner approval to post", sending: "Sending..." }[stage];
  return botStatusCard({ displayName: note.displayName, text, waitingChip: stage === "waitingApproval" });
}

/**
 * Refuses a status write whose stage is no longer the one due, the note having moved on;
 * `uncertain` when an attempt before it may have landed all the same.
 */
class StaleStatusError extends Error {
  constructor(readonly uncertain = false) {
    super("This status message is no longer current.");
  }
}

/**
 * When a message the Chat app was sent was queued for a gadget, answered, or refused, so that a
 * resend of it is not routed again: its time, for a question queued or answered; for a refusal, whom
 * it refused until it is posted, so Google's resend posts the same one; and, for one queued for
 * every Always-listening gadget, `tip` until its asker is told so (see alwaysListeningCard()).
 */
const seenKey = (messageName: string) => `seen:${messageName}`;
type OwedAnswer = { denied: DenialScope | true } | { tip: true };
type SeenEntry = number | ({ at: number } & OwedAnswer);
const seenTime = (entry: SeenEntry | undefined): number | undefined => typeof entry === "number" ? entry : entry?.at;
/** Post a card answering a message the Chat app was sent, answering the posted message's name. */
type Answer = (card: ChatAppCard) => Promise<string | undefined>;
/** How long a routed message's resends are recognized, as long as the queue collapses duplicates. */
const SEEN_TTL_MS = 24 * HOUR_MS;
/**
 * Indexes of rows by when they were written, under `{index}{time}:{name}` with the time
 * zero-padded to sort, so the alarm finds the expired ones without reading the rest (as the
 * delivery queue's indexes do): `seenAt:` of the `seen:` rows, `routeAt:` of the `route:` rows,
 * and `pickAt:` of the `pick:` rows.
 */
const SEEN_AT = "seenAt:";
const ROUTE_AT = "routeAt:";
const PICK_AT = "pickAt:";
const TIME_DIGITS = 15;
const indexKey = (index: string, time: number, name: string) =>
  `${index}${String(time).padStart(TIME_DIGITS, "0")}:${name}`;
const indexTime = (index: string, entry: string) => Number(entry.slice(index.length, index.length + TIME_DIGITS));
/** Bounds one alarm's forgetting from each index; one that hits it is followed at once by another. */
const MAX_FORGOTTEN_PER_RUN = 500;

/**
 * A question its asker was asked which gadget it is for (see ingestAppMessage()), under
 * `pick:{pickId}`, until PICK_TTL_MS after `createdAt`, or the app's removal (`appGeneration`
 * being APP_GENERATION's when it was made); `prompt` is its text. `chosen` once they picked one,
 * so that a click sent again queues nothing more.
 */
type QuestionPick = {
  spaceName: string; dm: boolean; threadName?: string; asker: string; message: ChatMessageRaw; prompt: string;
  appGeneration: number; createdAt: number; chosen?: { connectionId: string; displayName: string }; staticList?: never;
};
/**
 * A question whose asker was instead listed the gadgets by `slug:`, more than fit as buttons:
 * kept as a pick, so that the message sent again draws that list again, routing nothing.
 */
type StaticListPick = { staticList: true; appGeneration: number; createdAt: number; chosen?: never };
type Pick = QuestionPick | StaticListPick;
const PICK = "pick:";
const pickKey = (pickId: string) => `${PICK}${pickId}`;
const PICK_TTL_MS = 15 * MINUTE_MS;
// What the picker says in place of its buttons once clicked.
const PICK_EXPIRED = "That prompt expired. Mention me again or use `slug:` to pick a gadget.";
const PICK_GONE = "That gadget is no longer connected to this conversation.";
// What it says above the gadgets left once the one clicked is gone.
const PICK_ANOTHER = "That gadget is no longer available. Choose another:";
const PICK_ALREADY_SENT = "That question was already sent to a gadget.";
const PICK_EXTERNAL = "This conversation allows people outside your organization, so a gadget can't answer in it.";
const sentTo = (displayName: string) => `Sent to **${displayName}**.`;

/**
 * `promise`, or `signal`'s reason once it aborts first. The promise runs on regardless, so its
 * failure after that is left handled.
 */
export async function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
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

/** A signal that aborts with `reason()` once `ms` pass, until disposed. */
function timeBudget(ms: number, reason: () => unknown): { signal: AbortSignal; dispose(): void } {
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(reason()), ms);
  return { signal: budget.signal, dispose: () => clearTimeout(timer) };
}
const NOTES_TOO_SLOW = "The Chat app's notes took too long to write.";

/**
 * Whether `sender` may prompt the gadget of `registration`: a person, and, where its connection
 * names who may, its owner or one of those.
 */
function mayAsk(registration: Registration, sender: ChatUserRaw): boolean {
  if (sender.type !== "HUMAN" || !sender.name) return false;
  const allowed = registration.app?.allowedAskers;
  return allowed === undefined || sender.name === registration.authority || allowed.includes(sender.name);
}

/** Whether the hook of `registration` is told what its account's subscription here reports. */
const usesSubscription = ({ app }: Registration) => !app || app.listenAll === true;

/** The grants any of which lets the hook of `registration` read its conversation as its owner. */
const readingGrants = ({ app }: Registration) =>
  (app ? [GOOGLE_CHAT_APP_SPACE_RESOURCE] : [GOOGLE_CHAT_SPACE_RESOURCE, GOOGLE_CHAT_THREAD_RESOURCE, GOOGLE_CHAT_RESOURCE])
    .map(({ urlPattern }) => urlPattern);

export class ChatHookDriver extends DurableObject<Env> {
  /** Subscription creations in flight, by account, which concurrent enables and renewals join. */
  #subscribing = new SingleFlight();
  /** The notes whose writes to Google are in flight (see #settle()). */
  #settling = new Set<string>();
  #hooks = new HookRegistry<ChatMessageHookTarget, ChatHookMessage, Registration>(
    this.ctx.storage.kv,
    (key, messageName) => {
      logger.warn("dropped a Chat message after repeated delivery failures", { event: "chat.hooks.delivery.dropped" });
      this.#dropped(key, messageName);
    },
    (registration, _capabilities, { listener, queuedFor, name }) => listener
      ? this.#mayDeliver(registration, () => this.#mayHear(registration, listener))
      : this.#admits(registration, queuedFor, name),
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
    if (app) {
      // Not for someone who has left the conversation, nor where the app is gone, as a DM is once
      // the app was removed from it.
      if ((!app.dm || this.#appCheckRequired()) && !await this.#ownerJoined(registration, true)) {
        throw new Error("You are not a member of this conversation.");
      }
      // Another person's gadgets here are dropped first if they have left the conversation.
      await this.appOwner(registration.userObjectId);
      // Not for an account that no longer grants a Chat bot connection, as on turning a hook on
      // again after reconnecting without Chat, nor for one reconnected as another Google account,
      // whose gadgets could not answer here (see #accountAuthorized()). Asked last, as its answer
      // also decides which of the account's own hooks are dropped below.
      await this.#requireGranted(registration);
      if (app.listenAll) {
        await this.#findAppUser(registration);
        await this.#requireGranted(registration);
      }
    }
    // Looked at last, and again once what follows awaited, as the alarm drops an expired subscription
    // no hook uses.
    while (usesSubscription(registration) && !this.#isSubscribed(registration.authority)) {
      await this.#ensureSubscribed(registration);
      if (app) await this.#requireGranted(registration);
    }
    // Disconnected meanwhile, when its hooks were dropped.
    if (this.ctx.storage.kv.get(forgottenKey(registration.userObjectId)) !== undefined) throw new Error(DISCONNECTED);
    // Nothing from here to the registration awaits, so neither a disconnect nor the alarm, which
    // drops an expired subscription no hook uses, nor another enable can come between the checks
    // above and it.
    // The account's Chat bot hooks from before it was reconnected as this Google account are
    // removed before this first awaits, which it does only to wake the alarm for their notes.
    const dropping = app && this.#dropRegistrations(this.#appHooks()
      .filter(([, other]) => other.userObjectId === registration.userObjectId && other.authority !== registration.authority)
      .map(([otherKey, other]) => [otherKey, other.generation]));
    this.ctx.storage.transactionSync(() => {
      const appsBefore = this.#appHooks().length;
      if (app) this.#admitApp(key, registration.userObjectId, app);
      this.#hooks.set(key, app ? {
        ...registration, generation: crypto.randomUUID(), ...(app.listenAll ? { enabledAt: Date.now() } : {}),
      } : registration, capabilities);
      // The first gadget to answer in a conversation, or DM, takes nothing as showing the app there
      // until a check with the app's own access finds it.
      if (app && appsBefore === 0) this.ctx.storage.kv.put(APP_CHECK_REQUIRED, true);
    });
    await dropping;
    if (app) this.#resetOwnerChecks(registration.authority);
    // A reused subscription's renewal may have come due while no hook used it.
    await this.#reschedule();
  }

  /** Refuse a Chat bot hook whose account does not grant it as the Google account it was bound for. */
  async #requireGranted({ userObjectId, authority }: Registration): Promise<void> {
    const subject = await this.#account(userObjectId).getGrantedAccountSubject(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern);
    if (subject === undefined) throw new Error(NOT_GRANTED);
    if (`users/${subject}` !== authority) throw new Error(ANOTHER_ACCOUNT);
  }

  /**
   * Refuse a Chat bot hook the conversation has no room for: one person's gadgets answer in it,
   * each to its own slug, and each connection through one hook. A connection's second hook is
   * refused rather than replacing its first, which the Workshop would go on showing as enabled.
   * Turning the same hook on again is allowed.
   */
  #admitApp(key: string, userObjectId: string, app: NonNullable<Registration["app"]>): void {
    for (const [otherKey, other] of this.#appHooks()) {
      if (otherKey === key) continue;
      if (other.app!.connectionId === app.connectionId) throw new Error(ALREADY_HOOKED);
      if (other.userObjectId !== userObjectId) throw new Error(ANOTHER_OWNER);
      if (other.app!.slug === app.slug) {
        throw new Error(`Another gadget already answers to "${app.slug}:" in this conversation. ` +
          "Connect this one again with a different \"Show in Chat as\" name.");
      }
    }
  }

  /**
   * The account whose gadgets answer as the Chat app here, if any do. Asked on behalf of another
   * account, a check first drops the incumbent's gadgets if they have left the conversation, or
   * their account is disconnected, dropped the Chat bot grant, had it revoked, or reconnected as
   * another Google account, so that a conversation is not held by gadgets that can't answer in it
   * while a temporary credential block or pending disconnect still leaves them in place. Asked on
   * behalf of the incumbent's own account, it drops nothing: gadgets of the Google account it was
   * before may answer again, until register() replaces them. Refuses an account disconnected
   * meanwhile.
   */
  async appOwner(forUserObjectId?: string): Promise<string | undefined> {
    const requireConnected = () => {
      if (forUserObjectId !== undefined && this.ctx.storage.kv.get(forgottenKey(forUserObjectId)) !== undefined) {
        throw new Error(DISCONNECTED);
      }
    };
    requireConnected();
    const incumbent = this.#appHooks()[0]?.[1];
    if (!incumbent || forUserObjectId === undefined || incumbent.userObjectId === forUserObjectId ||
        incumbent.app!.dm || !chatAppConfigured(this.env)) {
      return incumbent?.userObjectId;
    }
    const registrations = this.#appRegistrations(incumbent.authority);
    const account = this.#account(incumbent.userObjectId);
    if (await account.isDisconnected()) {
      await this.forgetAccount(incumbent.userObjectId);
    } else if (!(await account.getGrantedResourceUrlPatterns()).includes(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern)) {
      // Still connected, but reconnected without the Chat bot grant: their gadgets here can't answer.
      await this.#dropRegistrations(registrations);
    } else {
      try {
        // A confirmed different Google subject, or a grant revoked for good, drops the incumbent; a
        // subject otherwise unavailable (such as a recoverable admin_policy_enforced cooldown or
        // pending disconnect) leaves them in place.
        const credentialsId = await account.getCredentialsId();
        const subject = await account.getGrantedAccountSubject(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern)
          .catch(() => undefined);
        const cannotAnswer = subject === undefined
          ? await account.isGrantRevoked() : `users/${subject}` !== incumbent.authority;
        // What was found of credentials a reconnect has since replaced says nothing of the new ones.
        const gone = cannotAnswer
          ? await account.getCredentialsId() === credentialsId : !await this.#ownerJoined(incumbent, true);
        if (gone) await this.#dropRegistrations(registrations);
      } catch (error) {
        // A check overtaken by the incumbent's hooks being turned off has no hook left to answer for.
        if (this.#anyActive(registrations)) throw error;
      }
    }
    requireConnected();
    // Read again, since the incumbent's hooks may have been disabled while the check awaited.
    return this.#appHooks()[0]?.[1].userObjectId;
  }

  /**
   * Whether a queued message may still be delivered to a Chat bot hook: not once it is no longer
   * `current` (see #isCurrent() and #mayHear()), nor once its owner's account no longer authorizes
   * it (see #accountAuthorized()), nor, in a DM, while the app removed from it is not found back
   * there, nor once its owner has left the conversation. That last, found with the app still there to
   * tell it, drops all their Chat bot hooks here, Always listening or not. A failed account or
   * membership check, as of an app found gone, drops none, and is retried with the delivery.
   */
  async #mayDeliver(registration: Registration, current: () => boolean): Promise<boolean> {
    const { app } = registration;
    if (!app) return true;
    const stillCurrent = async () => current() &&
      await this.#accountAuthorized(registration.userObjectId, registration.authority) && current();
    // Screened before the firing starts, so that a stale question records no observation; and
    // again once the account check awaited.
    if (!await stillCurrent()) return false;
    if (app.dm && !this.#appCheckRequired()) return true;
    const registrations = this.#appRegistrations(registration.authority);
    // Unless the hook was disabled, or enabled again, or the app removed or switched off, or the
    // account refused (see #maySpeak()), while that awaited.
    const joinedUntil = await this.#ownerJoined(registration);
    if (joinedUntil !== false) {
      if (!await stillCurrent()) return false;
      // A yes outlived, or contradicted by a later check, while the account check awaited, to be
      // asked again with the delivery.
      if (this.#ownerTrustExpired(registration.authority, joinedUntil)) throw new Error(MEMBERSHIP_CHECK_EXPIRED);
      return true;
    }
    // A DM's hooks stay, to answer once the app is added back.
    if (!app.dm) await this.#dropRegistrations(registrations);
    return false;
  }

  /**
   * Whether a message may still go to a Chat bot hook, as far as the driver alone can tell, awaiting
   * nothing: not once the deployment's Chat app is switched off, nor, for a question, once the app
   * was removed since it was asked (see #removedSince()) or another project's app switched in, or
   * the hook it was queued for is gone.
   */
  #isCurrent(registration: Registration, queuedFor?: ChatAppQuestion, messageName?: string): boolean {
    // A question queued before `queuedFor` named its project has it on its note, if any.
    const appProject = queuedFor?.appProject ??
      (messageName === undefined ? undefined : this.ctx.storage.kv.get<Note>(noteKey(messageName))?.appProject);
    return chatAppConfigured(this.env) && (queuedFor === undefined ||
      !this.#removedSince(queuedFor.appGeneration, queuedFor.messageTime) &&
      (appProject === undefined || appProject === this.env.CHAT_APP_PROJECT_NUMBER)) &&
      this.#hooks.entries().some(([, other]) => other.generation === (queuedFor?.registration ?? registration.generation));
  }

  /** #mayDeliver(), a question it skips having its note dropped (see #skip()). */
  async #admits(registration: Registration, queuedFor?: ChatAppQuestion, messageName?: string): Promise<boolean> {
    return await this.#mayDeliver(registration, () => this.#isCurrent(registration, queuedFor, messageName)) ||
      this.#skip(messageName);
  }

  /**
   * Since when, at `now`, what people write without @mentioning the app may reach Always-listening
   * hooks here: since the app came back, and no more than PASSIVE_MAX_AGE_MS ago. Undefined while
   * they are paused, or push delivery is switched off, when nothing reaches them.
   */
  #hearsSince(now: number): number | undefined {
    const { pausedUntil, resumedAt } = appStanding(this.#appPresence());
    return chatHooksConfigured(this.env) && now >= pausedUntil ? Math.max(resumedAt, now - PASSIVE_MAX_AGE_MS) : undefined;
  }

  /**
   * As #isCurrent(), for a message queued for an Always-listening hook, whose asker must still be let
   * prompt it: nor while such hooks are paused, nor, where it did not @mention the app, if it was
   * written too long ago (see #hearsSince()). One that did, #removedSince() dates: that which adds
   * the app back is written just before Google says it was added.
   */
  #mayHear(registration: Registration, delivery: ChatListenerDelivery): boolean {
    const { source, asker, messageTime, enqueuedAt } = delivery;
    const since = this.#hearsSince(Date.now());
    return since !== undefined && this.#isCurrent(registration, delivery) && mayAsk(registration, asker) &&
      (source === "mention" || (messageTime ?? enqueuedAt) >= since);
  }

  /**
   * Whether a message queued for an Always-listening hook may still be handed over once the Workshop
   * allowed its firing, asked again as before it started (see #mayDeliver(), which drops the hooks of
   * an owner found gone), and once more after every check awaited, when its owner's account must
   * still grant the hook; as for a question (see startQuestion()), one authorized under credentials
   * other than `credentialsId` fails, to be retried.
   *
   * Unlike a question, it has no note, and touches none another gadget's question of the same message
   * may have. By design an Always-listening gadget works in silence: no status message says that it
   * is thinking, nor that its reply waits for its owner's approval. Should that be revisited, this is
   * where its status would start.
   */
  async admitListenerDelivery(delivery: ChatListenerDelivery, credentialsId?: string): Promise<boolean> {
    const registration = this.#hooks.entries().find(([, current]) => current.generation === delivery.registration)?.[1];
    if (!registration) return false;
    const current = () => this.#mayHear(registration, delivery);
    if (!await this.#mayDeliver(registration, current)) return false;
    const granted = await this.#account(registration.userObjectId)
      .getGrantedCredentialsId(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern);
    if (granted === undefined) return false;
    if (granted !== credentialsId) throw new Error(CREDENTIALS_CHANGED);
    return current();
  }

  #appGeneration(): number {
    return this.ctx.storage.kv.get<number>(APP_GENERATION) ?? 0;
  }

  /** When, and of which app, a message written at `messageTime`, if Google said, is asked now. */
  #askedAt(messageTime: number, appGeneration = this.#appGeneration()): Omit<ChatAppQuestion, "registration"> {
    return {
      appGeneration, appProject: this.env.CHAT_APP_PROJECT_NUMBER,
      ...(Number.isFinite(messageTime) ? { messageTime } : {}),
    };
  }

  #appPresence(): AppPresence {
    return this.ctx.storage.kv.get<AppPresence>(appPresenceKey(this.env.CHAT_APP_PROJECT_NUMBER!)) ?? {};
  }

  /** Record that the Chat app was gone from the conversation, added to it, seen in it, or found gone, at `at`. */
  #notePresence(event: Exclude<keyof AppPresence, "inferredResumeAt">, at: number): void {
    const last = this.#appPresence();
    const next: AppPresence = { ...last, [event]: Math.max(last[event] ?? at, at) };
    // The first seen since it was gone stands; until a removal is reported, there is no telling which that is.
    if ((next.inferredResumeAt ?? -Infinity) <= (next.goneAt ?? Infinity)) next.inferredResumeAt = next.seenAt;
    this.ctx.storage.kv.put<AppPresence>(appPresenceKey(this.env.CHAT_APP_PROJECT_NUMBER!), next);
  }

  #appUser(): string | undefined {
    return this.ctx.storage.kv.get<string>(appUserKey(this.env.CHAT_APP_PROJECT_NUMBER!));
  }

  /**
   * Find which user the Chat app is, unless known, from its membership here or, where the
   * conversation hides that, in its direct message with the hook's owner. Left unknown where neither
   * shows it, or where the owner's credentials are of an OAuth client in another Cloud project, whose
   * own Chat app Google would answer for: a message @mentioning any app is then taken for one to it
   * (see ingest()).
   */
  async #findAppUser(owner: Registration): Promise<void> {
    if (this.#appUser() !== undefined || !this.env.CLIENT_ID?.startsWith(`${this.env.CHAT_APP_PROJECT_NUMBER}-`)) return;
    const name = await withDeadline(INTERACTION_DEADLINE_MS, async signal => {
      const ownerApi = this.#ownerApi(owner, signal);
      const here = await ownerApi.getAppMembership(owner.spaceName);
      if (here) return here.member?.name;
      const dm = await this.#appApi(signal).findDirectMessage(owner.authority);
      return dm ? (await ownerApi.getAppMembership(dm.id))?.member?.name : undefined;
    });
    if (name !== undefined) this.ctx.storage.kv.put(appUserKey(this.env.CHAT_APP_PROJECT_NUMBER!), name);
  }

  /** Drop the note of a question its gadget will never get, answering that it is not handed over. */
  async #skip(messageName: string | undefined): Promise<false> {
    if (messageName !== undefined && this.#dropUndelivered(messageName)) await this.#wakeBy(Date.now());
    return false;
  }

  /**
   * Drop the note of the question `messageName`, which its gadget will never get, unless a reply
   * to it already waits for approval or is being sent (see #abandon()). Answers whether a write
   * to Google is due for it.
   */
  #dropUndelivered(messageName: string): boolean {
    const key = noteKey(messageName);
    const note = this.ctx.storage.kv.get<Note>(key);
    if (!note || note.outcome !== undefined || awaitsReply(note)) return false;
    return this.#abandon(key, note);
  }

  /** Whether any of the hooks listed before a check awaited is still the one registered. */
  #anyActive(registrations: readonly RegistrationRef[]): boolean {
    const current = new Map(this.#hooks.entries());
    return registrations.some(([key, generation]) => current.get(key)?.generation === generation);
  }

  /** `authority`'s Chat bot hooks by key and generation, listed before a membership check of theirs awaits. */
  #appRegistrations(authority: string): RegistrationRef[] {
    return this.#hooks.entries().flatMap(([key, registration]) =>
      registration.app && registration.authority === authority ? [[key, registration.generation]] : []);
  }

  /**
   * Drop the Chat bot hooks of an owner found to have left the conversation, as listed before that
   * check: one enabled again while it awaited, as on joining again, is a new registration and stays.
   */
  async #dropRegistrations(registrations: readonly RegistrationRef[]): Promise<void> {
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
    let marked = false;
    for (const [key, note] of this.#notes()) {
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

  /** The Chat bot hooks here, all of one person's (see #admitApp()). */
  #appHooks() {
    return this.#hooks.entries().filter(([, registration]) => registration.app);
  }

  /** Whether a check with the app's own access is owed before anything shows the app here (APP_CHECK_REQUIRED). */
  #appCheckRequired(): boolean {
    return this.ctx.storage.kv.get<boolean>(APP_CHECK_REQUIRED) === true;
  }

  /** Every note, read in full, so that writing one does not invalidate a live iterator. */
  #notes(): [string, Note][] {
    return [...this.ctx.storage.kv.list<Note>({ prefix: NOTE })];
  }

  /** Once no Chat bot hook is left here, no check of the app's is owed to anyone's. */
  #forgetAppCheckRequiredIfUnused(): void {
    if (this.#appCheckRequired() && this.#appHooks().length === 0) this.ctx.storage.kv.delete(APP_CHECK_REQUIRED);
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
    const authority = [...this.ctx.storage.kv.list<Subscription>({ prefix: SUB })]
      .find(([, subscription]) => subscription.name === subscriptionName)?.[0].slice(SUB.length);
    if (authority === undefined) return;
    const now = Date.now();
    // Any other Chat bot hook is told only what is addressed to its gadget (see ingestAppMessage()).
    const subscribers = this.#subscribers(authority);
    // Omit app-private messages as every other Chat read does.
    const readable = messages.filter(message => message.name && !message.privateMessageViewer);
    const overheard = subscribers.some(([, { app }]) => app) ? this.#overheard(readable, now) : [];
    for (const [key, registration] of subscribers) {
      const { app, generation, enabledAt } = registration;
      if (app) {
        for (const { message, heard } of overheard) {
          // Nor what was written before it was turned on.
          if ((heard.messageTime ?? Infinity) < enabledAt! || !mayAsk(registration, heard.asker)) continue;
          this.#hooks.enqueue(key, message.name!, {
            ...message, ...(app.threaded ? {} : { thread: undefined }), listener: { ...heard, registration: generation! },
          }, now);
        }
        continue;
      }
      for (const message of readable) {
        // Deliver the account's own messages only to hooks that ask for them, and even then never
        // what it posts through a connection, such as hooks' replies: every send gives its message
        // a client-assigned name (see clientMessageId() in chat.ts), and nothing written in Google
        // Chat has one.
        if (message.sender?.name === authority &&
            (!registration.includeOwnMessages || message.clientAssignedMessageId !== undefined)) continue;
        if (registration.threadName !== undefined && message.thread?.name !== registration.threadName) continue;
        this.#hooks.enqueue(key, message.name!, message, now);
      }
    }
    await this.#wakeBy(now);
  }

  /**
   * What of `messages`, which Pub/Sub pushed, any Always-listening hook here may be told, with what
   * each is queued for: what people wrote lately enough (see #hearsSince()) that does not @mention
   * the app, or may, which its endpoint is sent too, nor was posted by a gadget as its owner through
   * a connection, which gives every message it sends a client-assigned name (chat.ts).
   */
  #overheard(messages: ChatMessageRaw[], now: number) {
    const since = this.#hearsSince(now);
    if (since === undefined) return [];
    const appGeneration = this.#appGeneration();
    const appUser = this.#appUser();
    return messages.flatMap(message => {
      const { sender, clientAssignedMessageId } = message;
      const messageTime = Date.parse(message.createTime ?? "");
      if (messageTime < since || sender?.type !== "HUMAN" || clientAssignedMessageId !== undefined ||
          mentionsAppOrUnverifiedBot(message, appUser)) return [];
      return [{ message, heard: {
        ...this.#askedAt(messageTime, appGeneration), source: "ambient" as const, asker: sender, enqueuedAt: now,
      } }];
    });
  }

  /**
   * The Chat app was added to this conversation by `user`, at `eventTime` as the event reports
   * it. Tells them alone, where Chat can show a message to one person, how to connect a gadget,
   * unless a gadget already answers here, as when the app is added back, or they added it
   * `byMention`, which Google also sends, to be answered itself. Throws when that could not be
   * posted, so that Google sends the event again, unless the event has no time to make its request
   * ID of, without which it might be posted twice.
   */
  async appAdded(space: ChatSpaceRaw, eventTime?: string, user?: ChatUserRaw, byMention = false): Promise<void> {
    if (this.#appHooks().length > 0) {
      const addedAt = Date.parse(eventTime ?? "");
      this.#notePresence("addedAt", Number.isFinite(addedAt) ? addedAt : Date.now());
      return;
    }
    if (byMention) return;
    const viewer = space.spaceType !== "DIRECT_MESSAGE" && user?.type === "HUMAN" && user.name?.startsWith("users/")
      ? user.name : undefined;
    const requestId = eventTime ? await requestIdFor(`hello:${space.name}:${eventTime}`) : undefined;
    const posted = await withDeadline(INTERACTION_DEADLINE_MS,
      signal => this.#say(space.name!, this.#connectSpaceCard("greet"), { viewer, requestId, signal }));
    if (posted === undefined && requestId !== undefined) throw new Error("Couldn't post the Chat app's greeting.");
  }

  /**
   * A message that mentions the Chat app, or is sent to it directly, in this conversation: queue it
   * for the one gadget it is addressed to, or, where all its asker may prompt are Always listening,
   * for each (see routeMention()), ask the asker alone which gadget it is for, or tell them alone
   * that they may not prompt it. Anyone can add the app to any conversation, so one with nothing
   * connected stores only that the message was answered. All it awaits shares one
   * INTERACTION_DEADLINE_MS from its start.
   */
  async ingestAppMessage({ space, message, user }: {
    space: ChatSpaceRaw; message: ChatMessageRaw; user?: ChatUserRaw;
  }): Promise<void> {
    const deadline = Date.now() + INTERACTION_DEADLINE_MS;
    // Only people may ask: never another app, nor a gadget posting as its owner through a
    // connection, which gives every message it sends a client-assigned name (chat.ts).
    if (user?.type !== "HUMAN" || !user.name || message.sender?.type === "BOT" ||
        message.clientAssignedMessageId !== undefined) return;
    const spaceName = space.name!;
    const dm = space.spaceType === "DIRECT_MESSAGE";
    const threadName = spaceSupportsThreads(space) ? message.thread?.name : undefined;
    const viewer = dm ? undefined : user.name;
    // One answer per message, however often Google sends it, as it does again once one it did not
    // take fails the event. Answers the message's name, once posted. `beforeSend` may refuse each
    // attempt by throwing, as #say() takes it.
    const answer = async (card: ChatAppCard, beforeSend?: () => Promise<void>) => {
      const requestId = await answerRequestId(message.name!);
      const posted = await withDeadline(remaining(deadline),
        signal => this.#say(spaceName, card, { threadName, viewer, requestId, signal, beforeSend }));
      if (posted === undefined) throw new Error("Couldn't post the Chat app's answer to a message.");
      return posted;
    };
    const kv = this.ctx.storage.kv;
    const arrivedAt = kv.get<number>(APP_GENERATION) ?? 0;
    const seen = seenKey(message.name!);
    // Sent again after it was queued for a gadget, whom the thread's route may no longer name,
    // and which may no longer be enabled, or after it was answered or refused: its first handling stands.
    let seenEntry = kv.get<SeenEntry>(seen);
    if (typeof seenEntry === "number") return this.#handledAgain(message.name!, seenEntry, answer);
    const messageTime = Date.parse(message.createTime ?? "");
    // A message written before the app was last removed, which Google sends late, is not asked of
    // the gadgets answering since it was added back, nor answered; checked again after the owner
    // check awaits.
    const askedBeforeRemoval = () => {
      const removedAt = kv.get<number>(APP_REMOVED_AT);
      return removedAt !== undefined && Number.isFinite(messageTime) && messageTime <= removedAt;
    };
    if (askedBeforeRemoval()) return;
    if (seenEntry !== undefined) return this.#handledAgain(message.name!, seenEntry, answer);
    const pickId = await requestIdFor(`${PICK}${message.name}`);
    // Read again, since the message may have been sent again while that awaited.
    seenEntry = kv.get<SeenEntry>(seen);
    if (seenEntry !== undefined) return this.#handledAgain(message.name!, seenEntry, answer);
    // Recorded once posted, so that a resend is not routed to a gadget connected since.
    const sayNotConnected = async () => {
      await answer(this.#connectSpaceCard("notConnected"));
      // Handled meanwhile, when sent again as that awaited; or a picker was posted for it before,
      // which stands while open (see below).
      if (kv.get(seen) !== undefined || kv.get(pickKey(pickId)) !== undefined) return;
      const at = Date.now();
      this.ctx.storage.transactionSync(() => this.#markSeen(message.name!, at));
      await this.#wakeBy(at + SEEN_TTL_MS);
    };
    const apps = this.#appHooks();
    if (apps.length === 0) return sayNotConnected();
    // Google sends the app a message only while it is in the conversation.
    if (Number.isFinite(messageTime)) this.#notePresence("seenAt", messageTime);
    const appUser = dm || this.#appUser() !== undefined ? undefined : appMentionedAlone(message);
    if (appUser !== undefined) kv.put(appUserKey(this.env.CHAT_APP_PROJECT_NUMBER!), appUser);
    // Every gadget here is one person's (see #admitApp()), who must still be in the conversation;
    // a DM with the app is theirs (see GoogleChatGatekeeperImpl's #requireAppSpace()). Checked
    // whoever asks, so that their gadgets stop once they have left, though the asker may prompt none.
    const owner = apps[0][1];
    const joined = await this.#ownerStillHere(owner, dm, deadline, { asker: user.name, messageTime });
    // Read again, since the message may have been sent again while the owner check awaited.
    seenEntry = kv.get<SeenEntry>(seen);
    if (seenEntry !== undefined) return this.#handledAgain(message.name!, seenEntry, answer);
    if (!joined) {
      // A DM's hooks stay, to answer once the app is added back. A hook enabled again while the
      // check awaited answers here, so it is not true that nothing is connected; this message,
      // asked of the hooks found gone, goes unanswered.
      if (dm || this.#appHooks().length > 0) return;
      return sayNotConnected();
    }
    // A pick its asker was offered (see below) stands while open, whatever the thread's route has
    // become since; a chosen one has queued the question, and an expired one is forgotten.
    const pick = kv.get<Pick>(pickKey(pickId));
    if (pick?.chosen) return this.#wakeForQueue();
    const now = Date.now();
    const openPick = pick && now <= pick.createdAt + PICK_TTL_MS ? pick : undefined;
    if (pick && !openPick) this.#deletePick(pickId, pick);
    // Read again, since hooks may have been enabled or disabled while the owner check awaited.
    // Nothing awaits from here to the queueing.
    const owned = this.#hooks.entries().filter(([, registration]) => registration.app && registration.authority === owner.authority);
    if (owned.length === 0 || askedBeforeRemoval()) return;
    // Whether the app was removed since the question first arrived, which then goes unanswered however
    // often it is sent, its pick forgotten, as a removal reported without a time leaves no
    // APP_REMOVED_AT to tell it by.
    const appGeneration = openPick?.appGeneration ?? arrivedAt;
    const retired = () => {
      if (!this.#removedSince(appGeneration, messageTime)) return false;
      this.ctx.storage.transactionSync(() => {
        const current = kv.get<Pick>(pickKey(pickId));
        if (current && !current.chosen) this.#deletePick(pickId, current);
        if (kv.get(seen) === undefined) this.#markSeen(message.name!, Date.now());
      });
      return true;
    };
    if (retired()) return this.#wakeBy(now + SEEN_TTL_MS);
    const candidates = owned.map(([key, registration]) => ({ key, generation: registration.generation!, ...registration.app! }));
    // Who may ask each is kept from everyone else: those the asker may not prompt are never listed.
    const askableNow = () => new Set(this.#hooks.entries().flatMap(([key, registration]) =>
      registration.app && registration.authority === owner.authority && mayAsk(registration, user) ? [key] : []));
    const askable = askableNow();
    const canAsk = (candidate: { key: string }) => askable.has(candidate.key);
    const permitted = candidates.filter(candidate => !candidate.listenAll && canAsk(candidate));
    // Nor is a card saying which they may prompt sent, or retried, once that changed while its token
    // loaded or an attempt failed: the event then fails, and Google sends the message again, to be
    // answered for the gadgets here by then, or not at all once the app was removed.
    const stillTrue = async () => {
      if (retired()) throw new Error("The Chat app was removed from this conversation.");
      // Another person's gadgets may answer here by now, which `askableNow()` leaves out.
      if (this.#appHooks()[0]?.[1].authority !== owner.authority) throw new Error("The gadgets here are no longer the same person's.");
      const current = askableNow();
      if (current.size !== askable.size || ![...askable].every(key => current.has(key))) {
        throw new Error("Which gadgets the asker may prompt has changed.");
      }
    };
    // A thread idle for ROUTE_TTL_MS has no gadget, though the alarm has not yet forgotten it.
    // A question Google sends late goes to the gadget it names, but neither follows nor sets a route
    // a later-written message in its thread set, nor is refused by it. Naming none, it is asked
    // about even where one gadget is left, which its thread may have gone to only since.
    const storedRoute = threadName === undefined ? undefined : kv.get<Route>(routeKey(threadName));
    const existing = storedRoute && storedRoute.at > now - ROUTE_TTL_MS ? storedRoute : undefined;
    const routedLater = existing?.messageTime !== undefined && messageTime < existing.messageTime;
    const text = message.argumentText ?? message.text ?? "";
    // A pick offered already stands, whoever the asker may prompt now: offered again, under the
    // request ID it was posted with, it is that same message, and a click checks again (see
    // handleButtonClick()). Where they may prompt none of its gadgets, a refusal is said in its
    // place instead (see #refuseOpenPick()).
    const resolved: MentionRoute<(typeof candidates)[number]> = openPick
      ? { kind: "ambiguous" }
      : routeMention(text, candidates, routedLater ? undefined : existing?.connectionId, canAsk);
    const addressee: typeof resolved = routedLater && resolved.kind === "to" && !resolved.bySlug
      ? { kind: "ambiguous" } : resolved;
    if (addressee.kind === "denied") {
      // Terminal: a resend after its thread has moved on to a gadget the asker may prompt does not
      // reach that gadget, but tells the asker until told once. Only here, where a gadget answers,
      // is anything stored.
      this.ctx.storage.transactionSync(() => this.#markSeen(message.name!, now, { denied: addressee.scope }));
      await this.#wakeBy(now + SEEN_TTL_MS);
      return this.#tellDenied(message.name!, now, addressee.scope, answer);
    }
    if (addressee.kind === "help") {
      // Marked only once posted, so that a resend after a failure is answered for the gadgets and
      // people here by then, under the request ID every answer shares.
      const listening = candidates.filter(candidate => candidate.listenAll && canAsk(candidate));
      await answer(askable.size > 0 ? gadgetHelpCard(permitted, undefined, listening) : accessDeniedCard("none"), stillTrue);
      // Unless a resend meanwhile was marked first.
      if (kv.get(seen) === undefined) this.ctx.storage.transactionSync(() => this.#markSeen(message.name!, now));
      await this.#wakeBy(now + SEEN_TTL_MS);
      return;
    }
    if (addressee.kind === "listeners") {
      const { targets, prompt, named } = addressee;
      this.ctx.storage.transactionSync(() => {
        this.#markSeen(message.name!, now, named ? undefined : { tip: true });
        for (const { key, generation } of targets) {
          this.#hooks.enqueue(key, message.name!, {
            ...message, ...(threadName === undefined ? { thread: undefined } : {}), prompt,
            listener: { ...this.#askedAt(messageTime), registration: generation, source: "mention", asker: user, enqueuedAt: now },
          }, now);
        }
      });
      await this.#wakeBy(now);
      if (!named) await this.#tellListening(message.name!, now, answer);
      return;
    }
    const question = { spaceName, dm, ...(threadName !== undefined ? { threadName } : {}), message };
    if (addressee.kind === "ambiguous") {
      if (openPick && permitted.length === 0) {
        return this.#refuseOpenPick(pickId, openPick, message.name!, card => answer(card, stillTrue), deadline);
      }
      // Asked which gadget it is for, one button each; more than fit as buttons are listed by the
      // `slug:` that addresses each instead, as is every sending of a question first answered so.
      // Kept before it is posted, so that a resend meanwhile draws the same answer; a picker that
      // already landed is kept all the same, by the request ID every answer shares.
      const listed = openPick?.staticList === true || permitted.length > MAX_PICKER_BUTTONS;
      const createdAt = openPick?.createdAt ?? now;
      if (!openPick) {
        this.#putPick(pickId, listed ? { staticList: true, appGeneration, createdAt } : {
          ...question, asker: user.name, prompt: text.trim(), appGeneration, createdAt,
        });
      }
      // Wakes to forget it.
      await this.#wakeBy(createdAt + PICK_TTL_MS + 1);
      const posted = await answer(listed ? gadgetHelpCard(permitted, "Which gadget is this for?")
        : gadgetPickerCard({ pickId, candidates: permitted, actionUrl: this.#actionUrl(), question: text.trim() }), stillTrue);
      await withDeadline(remaining(deadline), signal =>
        this.#keepPickAsPosted(pickId, posted, { staticList: true, appGeneration, createdAt }, signal));
      return;
    }
    const { key, generation, ...app } = addressee.target;
    // A bare follow-up the thread's gadget keeps leaves when the thread went to it, so that an
    // earlier one Google sends late still follows it; naming the gadget again routes it afresh.
    const routeTime = !addressee.bySlug && existing?.connectionId === app.connectionId
      ? existing.messageTime ?? messageTime : undefined;
    this.ctx.storage.transactionSync(() =>
      this.#queueQuestion(key, app, { ...question, prompt: addressee.prompt }, now, routeTime, generation, routedLater));
    await this.#wakeBy(now);
  }

  /**
   * Queue the question `message` for the gadget of the hook `key`, with `prompt` as its question,
   * noting it for its status message, which startQuestion() has posted, recording it as routed,
   * and routing its thread to that gadget, as of `routeTime` (the message's own time unless set).
   * Only writes, so callers run it in a transaction.
   */
  #queueQuestion(key: string, app: NonNullable<Registration["app"]>,
                 { spaceName, dm, threadName, message, prompt }:
                   { spaceName: string; dm: boolean; threadName?: string; message: ChatMessageRaw; prompt: string },
                 now: number, routeTime?: number, generation = "", skipRoute = false): void {
    const kv = this.ctx.storage.kv;
    const messageName = message.name!;
    const messageTime = Date.parse(message.createTime ?? "");
    const routedAt = routeTime ?? messageTime;
    this.#markSeen(messageName, now);
    // A question Google sends late still goes to the gadget it names, but routes its thread only
    // if no later-written message has, while that route lasts.
    const existing = threadName === undefined ? undefined : kv.get<Route>(routeKey(threadName));
    if (threadName !== undefined && !skipRoute && (!existing || existing.at <= now - ROUTE_TTL_MS ||
        existing.messageTime === undefined || !Number.isFinite(routedAt) || routedAt >= existing.messageTime)) {
      if (existing) kv.delete(indexKey(ROUTE_AT, existing.at, threadName));
      kv.put<Route>(routeKey(threadName),
        { connectionId: app.connectionId, at: now, ...(Number.isFinite(routedAt) ? { messageTime: routedAt } : {}) });
      kv.put(indexKey(ROUTE_AT, now, threadName), true);
    }
    // A question resent once queued has its note already, which an answer may have deleted. A
    // conversation without threads delivers no thread, so that the gadget answers in it.
    const queued = this.#hooks.enqueue(key, messageName, {
      ...message, ...(threadName === undefined ? { thread: undefined } : {}),
      prompt, queuedFor: { ...this.#askedAt(messageTime), registration: generation },
    }, now);
    if (queued) {
      kv.put<Note>(noteKey(messageName), {
        spaceName, connectionId: app.connectionId, displayName: app.displayName,
        ...(threadName !== undefined ? { threadName } : {}), dm,
        ...(Number.isFinite(messageTime) ? { messageTime } : {}), askedAt: now, unstarted: true,
        appProject: this.env.CHAT_APP_PROJECT_NUMBER,
      });
    }
  }

  /**
   * Answer the open pick `pickId`'s question `messageName`, sent again once its asker may prompt
   * none of its gadgets, with a refusal under the request ID the pick was offered with. Google
   * keeps the pick's message if it landed, whose clicks then refuse (see handleButtonClick()); if
   * it never did, the refusal lands instead, and the pick is forgotten. Throws when neither can be
   * told by `deadline`, so that Google sends the message again.
   */
  async #refuseOpenPick(pickId: string, pick: Pick, messageName: string, answer: Answer, deadline: number): Promise<void> {
    const posted = await answer(accessDeniedCard("none"));
    if (posted === undefined) throw new Error("Failed to post a refusal.");
    // A replayed create echoes this request, so only reading the message back shows which landed.
    const stored = await withDeadline(remaining(deadline), signal => this.#appApi(signal).getAppRawMessage(posted));
    if (!stored.cardsV2?.some(entry => entry.cardId === "access-denied")) return;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.#deletePick(pickId, pick);
      this.#markSeen(messageName, now, { denied: true });
    });
    await this.#wakeBy(now + SEEN_TTL_MS);
  }

  /** Where a card's button calls back: the app's endpoint. */
  #actionUrl(): string {
    return `${getBaseUrl(this.env)}/chat/events`;
  }

  /** Store the pick `pickId`, indexed by when it was made, for the alarm to forget it (see #sweep()). */
  #putPick(pickId: string, pick: Pick): void {
    this.ctx.storage.kv.put<Pick>(pickKey(pickId), pick);
    this.ctx.storage.kv.put(indexKey(PICK_AT, pick.createdAt, pickId), true);
  }

  /** Forget the pick `pickId`, and its index entry. */
  #deletePick(pickId: string, pick: Pick): void {
    this.ctx.storage.kv.delete(pickKey(pickId));
    this.ctx.storage.kv.delete(indexKey(PICK_AT, pick.createdAt, pickId));
  }

  /**
   * Make the pick `pickId` the list `list` once its question's answer, the message `posted`, is a card
   * other than a picker: an earlier answer to that message (connect this space, the list of
   * gadgets), which the request ID every answer shares made Google keep. That has no buttons, so
   * the message sent again draws it again rather than a picker. A chosen pick has queued its
   * question already. Read back from Google, since a create it took before answers with the
   * message's name and the body sent again, not what it stored; throws when that read fails, so
   * that Google sends the message again. `signal` aborts the read.
   */
  async #keepPickAsPosted(pickId: string, posted: string, list: StaticListPick, signal?: AbortSignal): Promise<void> {
    if (this.ctx.storage.kv.get<Pick>(pickKey(pickId))?.staticList) return;
    const stored = await this.#appApi(signal).getAppRawMessage(posted);
    if (stored.cardsV2?.some(entry => entry.cardId === "gadget-picker")) return;
    const current = this.ctx.storage.kv.get<Pick>(pickKey(pickId));
    if (!current || (!current.staticList && !current.chosen)) {
      const { appGeneration, createdAt } = current ?? list;
      this.#putPick(pickId, { staticList: true, appGeneration, createdAt });
    }
  }

  /**
   * A click on a button of the Chat app's, answering with the cards to replace the clicked
   * message's, or nothing to leave it as it is. Only the picker's do anything: the asker picking a
   * gadget for their question (see ingestAppMessage()) queues it for that gadget, as though they
   * had named it, once however often they click. Anyone else's click changes and tells nothing.
   * All it awaits shares one INTERACTION_DEADLINE_MS from its start.
   */
  async handleButtonClick({ space, user, parameters, eventTime }: {
    space: ChatSpaceRaw; user?: ChatUserRaw; parameters?: Record<string, string>;
    /** When the click was made, as the event reports it. */
    eventTime?: string;
  }): Promise<{ cardsV2: ChatCardV2[] } | undefined> {
    const deadline = Date.now() + INTERACTION_DEADLINE_MS;
    const pickId = parameters?.pickId;
    const connectionId = parameters?.connectionId;
    if (parameters?.action !== "pickBot" || !pickId || !connectionId || user?.type !== "HUMAN" || !user.name) {
      return undefined;
    }
    const kv = this.ctx.storage.kv;
    const key = pickKey(pickId);
    const stored = kv.get<Pick>(key);
    if (stored && !stored.staticList && user.name !== stored.asker) return undefined;
    // A click sent again after a failure may find the alarm write that should follow the
    // queueing lost, as a resent message does (see ingestAppMessage()).
    const closed = async (card: { cardsV2: ChatCardV2[] }) => {
      await this.#wakeForQueue();
      return card;
    };
    const pick = this.#openPick(pickId, stored);
    if ("cardsV2" in pick) return closed(pick);
    if (space.externalUserAllowed === true) return gadgetPickerResolvedCard(PICK_EXTERNAL);
    const registration = this.#hooks.entries().find(([, other]) => other.app?.connectionId === connectionId)?.[1];
    if (!registration || !mayAsk(registration, user)) return this.#pickAnother(pickId, pick, user, deadline);
    // As for a question (see ingestAppMessage()).
    if (!await this.#ownerStillHere(registration, pick.dm, deadline)) return gadgetPickerResolvedCard(PICK_GONE);
    // Nor for an account that no longer authorizes it, whose gadgets would never be given the question.
    const authorized = await withDeadline(remaining(deadline),
      signal => this.#accountAuthorized(registration.userObjectId, registration.authority, signal));
    if (!authorized) return gadgetPickerResolvedCard(PICK_GONE);
    // Read again, since the click may have been sent again, the question routed by a resend, the
    // app removed, or the hook turned off, or on again, while those checks awaited. Nothing awaits
    // from here to the queueing.
    const current = this.#openPick(pickId, kv.get<Pick>(key));
    if ("cardsV2" in current) return closed(current);
    const entry = this.#hooks.entries().find(([, other]) =>
      other.app?.connectionId === connectionId && other.generation === registration.generation);
    // A hook enabled again meanwhile may allow other people.
    if (!entry || !mayAsk(entry[1], user)) return this.#pickAnother(pickId, current, user, deadline);
    const [hookKey, { app, generation }] = entry;
    const now = Date.now();
    // The thread follows the gadget picked as of the click, after anything written meanwhile.
    const clickTime = Date.parse(eventTime ?? "");
    this.ctx.storage.transactionSync(() => {
      kv.put<Pick>(key, { ...current, chosen: { connectionId, displayName: app!.displayName } });
      this.#queueQuestion(hookKey, app!, current, now, Number.isFinite(clickTime) ? clickTime : now, generation!);
    });
    await this.#wakeBy(now);
    return gadgetPickerResolvedCard(sentTo(app!.displayName));
  }

  /**
   * The pick `pick`, under `pickId`, if a click may still choose a gadget for it; else what its
   * picker says instead. One that expired, or was made before the app was last removed (as a
   * question from then is not asked, see ingestAppMessage()), is forgotten.
   */
  #openPick(pickId: string, pick: Pick | undefined): QuestionPick | { cardsV2: ChatCardV2[] } {
    if (!pick || pick.staticList) return gadgetPickerResolvedCard(PICK_EXPIRED);
    if (pick.chosen) return gadgetPickerResolvedCard(sentTo(pick.chosen.displayName));
    const kv = this.ctx.storage.kv;
    const staleApp = this.#removedSince(pick.appGeneration, Date.parse(pick.message.createTime ?? ""));
    if (Date.now() > pick.createdAt + PICK_TTL_MS || staleApp) {
      this.ctx.storage.transactionSync(() => {
        // Its question, asked before the removal, is not asked once Google sends it again either,
        // as a removal reported without a time leaves no APP_REMOVED_AT to tell it by.
        if (staleApp) this.#markSeen(pick.message.name!, Date.now());
        this.#deletePick(pickId, pick);
      });
      return gadgetPickerResolvedCard(PICK_EXPIRED);
    }
    if (kv.get(seenKey(pick.message.name!)) !== undefined) return gadgetPickerResolvedCard(PICK_ALREADY_SENT);
    return pick;
  }

  /**
   * Whether the app was removed since a question written at `messageTime`, when Google said, was
   * asked at `appGeneration`: by the removal's time when both it and the question's are known, as
   * a removal Google reports late may follow a question asked after it; else, or past a removal
   * reported without a time, by the app's generation.
   */
  #removedSince(appGeneration: number, messageTime = NaN): boolean {
    const kv = this.ctx.storage.kv;
    if (appGeneration === (kv.get<number>(APP_GENERATION) ?? 0)) return false;
    const removedAt = kv.get<number>(APP_REMOVED_AT);
    return appGeneration < (kv.get<number>(APP_UNTIMED_REMOVAL_GENERATION) ?? 0) ||
      removedAt === undefined || !Number.isFinite(messageTime) || messageTime <= removedAt;
  }

  /**
   * The picker of `pick`, under `pickId`, redrawn, once the gadget clicked turned out gone, with
   * the gadgets still answering its asker here, the pick staying open: listed by `slug:` when more
   * than fit as buttons, as for a question (see ingestAppMessage()); or, with none left, or their
   * owner gone from the conversation, saying so. Awaits within `deadline`.
   */
  async #pickAnother(pickId: string, pick: QuestionPick, user: ChatUserRaw, deadline: number,
  ): Promise<{ cardsV2: ChatCardV2[] }> {
    // Every gadget here is one person's (see #admitApp()).
    const owner = this.#appHooks().find(([, registration]) => mayAsk(registration, user))?.[1];
    if (owner === undefined || !await this.#ownerStillHere(owner, pick.dm, deadline)) {
      return gadgetPickerResolvedCard(PICK_GONE);
    }
    // Read again, since the click may have been sent again, or hooks turned on or off, while the
    // owner check awaited.
    const current = this.#openPick(pickId, this.ctx.storage.kv.get<Pick>(pickKey(pickId)));
    if ("cardsV2" in current) {
      await this.#wakeForQueue();
      return current;
    }
    const candidates = this.#hooks.entries().flatMap(([, registration]) =>
      registration.app && !registration.app.listenAll && registration.authority === owner.authority &&
        mayAsk(registration, user) ? [registration.app] : []);
    if (candidates.length === 0) return gadgetPickerResolvedCard(PICK_GONE);
    const { cardsV2 } = candidates.length > MAX_PICKER_BUTTONS ? gadgetHelpCard(candidates, PICK_ANOTHER)
      : gadgetPickerCard({ pickId, candidates, actionUrl: this.#actionUrl(), question: current.prompt, title: PICK_ANOTHER });
    return { cardsV2 };
  }

  /**
   * Whether `owner` is still in the conversation, as a question to their gadgets, or a pick of one,
   * needs, asked within `deadline`; `askedBy` when it is a question, which the owner's own may show
   * (see #ownerAsked()). A DM with the app is checked only once the app has been removed from it,
   * until found back. A check overtaken by another of the owner's hooks here changing, or the app's
   * removal, is asked once more while a hook it was for still answers; one turned off and on,
   * never. An owner found gone has their hooks, as listed for that check, dropped, but a DM's stay,
   * to answer once the app is added back.
   */
  async #ownerStillHere(owner: Registration, dm: boolean, deadline: number,
                        askedBy?: { asker: string; messageTime: number }): Promise<boolean> {
    if (dm && !this.#appCheckRequired()) return true;
    let registrations = this.#appRegistrations(owner.authority);
    const asked = askedBy !== undefined && this.#ownerAsked(owner.authority, askedBy.asker, askedBy.messageTime);
    const joined = await withDeadline(remaining(deadline), async signal => {
      try {
        return asked || await this.#ownerJoined(owner, false, signal) !== false;
      } catch (error) {
        if (!(error instanceof Error && error.message === MEMBERSHIP_CHECK_RESET) || !this.#anyActive(registrations)) {
          throw error;
        }
        registrations = this.#appRegistrations(owner.authority);
        return await this.#ownerJoined(owner, false, signal) !== false;
      }
    });
    if (!joined && !dm) await this.#dropRegistrations(registrations);
    return joined;
  }

  /** The card telling how to connect a gadget here, with a button to the Workshop when its address is known. */
  #connectSpaceCard(context: "greet" | "notConnected"): ChatAppCard {
    return connectSpaceCard({ context, workshopUrl: workshopUrlFor(this.env.WORKSHOP_URL, getBaseUrl(this.env)) });
  }

  #markSeen(messageName: string, at: number, owed?: OwedAnswer): void {
    this.ctx.storage.kv.put<SeenEntry>(seenKey(messageName), owed === undefined ? at : { at, ...owed });
    this.ctx.storage.kv.put(indexKey(SEEN_AT, at, messageName), true);
  }

  /**
   * The message `messageName`, handled once as `entry` says, sent again: wakes for what it may have
   * queued, and to forget it, in case the object was reset before the first handling woke the alarm
   * itself; and posts a pending refusal or tip, if it was not posted then.
   */
  async #handledAgain(messageName: string, entry: SeenEntry, answer: Answer): Promise<void> {
    const at = seenTime(entry)!;
    await this.#wakeBy(at + SEEN_TTL_MS);
    await this.#wakeForQueue();
    if (typeof entry === "number") return;
    if ("tip" in entry) await this.#tellListening(messageName, at, answer);
    else if (entry.denied !== true) await this.#tellDenied(messageName, at, entry.denied, answer);
  }

  /** Tell the asker of `messageName`, queued for every listener here at `at`, so, as #tellDenied() does. */
  async #tellListening(messageName: string, at: number, answer: Answer): Promise<void> {
    await answer(alwaysListeningCard());
    this.ctx.storage.kv.put<SeenEntry>(seenKey(messageName), at);
  }

  /**
   * Tell the asker of `messageName`, refused as of `at`, so with `answer`, then remember they were
   * told. Throws when they could not be, so that Google sends the message again.
   */
  async #tellDenied(messageName: string, at: number, scope: DenialScope, answer: Answer): Promise<void> {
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
   * check is in flight, nor once one found them, or the app, gone at or after it was written, nor
   * while a check with the app's own access is owed (APP_CHECK_REQUIRED). Trusted then as a check
   * answering yes would be.
   */
  #ownerAsked(owner: string, asker: string, messageTime: number): boolean {
    const now = Date.now();
    const latest = this.#ownerProbeResult.get(owner);
    if (asker !== owner || !Number.isFinite(messageTime) || now - messageTime >= OWNER_CHECK_TTL_MS ||
        this.#ownerProbes.pending(owner) || (latest && !latest.joined && latest.at >= messageTime) ||
        messageTime <= (this.#appPresence().probeAbsentAt ?? -Infinity) || this.#appCheckRequired()) {
      return false;
    }
    // A clock ahead of ours earns no longer trust than a message written now.
    this.#ownersJoined.set(owner,
      Math.max(this.#ownersJoined.get(owner) ?? 0, Math.min(messageTime, now) + OWNER_CHECK_TTL_MS));
    return true;
  }

  /**
   * Until when `owner` is trusted to be in the conversation, or false once found gone,
   * trusting a yes for OWNER_CHECK_TTL_MS, and joining a check already in flight. `fresh` asks
   * Google again regardless, and a check begun meanwhile joins it rather than an older one.
   * `signal` aborts this caller's wait, not the check, which others may have joined.
   */
  async #ownerJoined(owner: Registration, fresh = false, signal?: AbortSignal): Promise<number | false> {
    const { authority } = owner;
    const trustedUntil = this.#ownersJoined.get(authority) ?? 0;
    if (!fresh && trustedUntil > Date.now()) return trustedUntil;
    signal?.throwIfAborted();
    // A check begun OWNER_CHECK_TTL_MS ago could say yes only of a time no longer trusted.
    if (fresh || (this.#ownerProbes.pending(authority) &&
        Date.now() - (this.#ownerProbeStartedAt.get(authority) ?? 0) >= OWNER_CHECK_TTL_MS)) {
      this.#ownerProbes.forget(authority);
    }
    return raceAbort(this.#ownerProbes.run(authority, () => this.#probeOwner(owner)), signal);
  }

  /** Budget for one sweep's writes to Google; tests can override it to abort on demand. */
  protected sweepBudget(): { signal: AbortSignal; dispose(): void } {
    return timeBudget(NOTE_SWEEP_BUDGET_MS, () => new Error(NOTES_TOO_SLOW));
  }

  /**
   * Budget for one check of whether a hook's owner is in the conversation; tests can override it
   * to abort on demand.
   */
  protected ownerProbeBudget(): { signal: AbortSignal; dispose(): void } {
    return timeBudget(OWNER_CHECK_TTL_MS, () => new DOMException("Chat membership check timed out.", "TimeoutError"));
  }

  /**
   * Ask Google whether `owner` is in the conversation, answering until when a yes is trusted,
   * giving up once ownerProbeBudget() runs out so that a stalled request does not hold every
   * caller that joined it. A yes that arrives once it is no longer trusted, or an answer to a check
   * begun before their hooks here changed or the app was removed, throws, to be asked again, rather
   * than saying yes or, wrongly, no.
   */
  async #probeOwner(owner: Registration): Promise<number | false> {
    const { spaceName, authority } = owner;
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
      joined = await raceAbort(isJoinedOwner(this.#appApi(timeout.signal), this.#ownerApi(owner, timeout.signal),
        spaceName, authority), timeout.signal);
    } catch (error) {
      // As when Google's report of the removal was lost: the hooks stay, to go on once it is back. It is
      // gone as of now, unless added since the check began, which then found it gone before that; or not
      // at all, once a check answered meanwhile found it there.
      const answered = this.#ownerProbeResult.get(authority);
      if (error instanceof ChatAppAbsentError && !(answered?.joined && answered.at >= startedAt)) {
        this.#notePresence("probeAbsentAt", (this.#appPresence().addedAt ?? -Infinity) >= startedAt ? startedAt : Date.now());
      }
      throw error;
    } finally {
      timeout.dispose();
    }
    if (seq < (this.#ownerProbeReset.get(authority) ?? 0)) throw new Error(MEMBERSHIP_CHECK_RESET);
    const latest = this.#ownerProbeResult.get(authority);
    if (latest && seq < latest.seq) {
      if (!latest.joined) return false;
      if (Date.now() >= latest.expiresAt) throw new Error(MEMBERSHIP_CHECK_EXPIRED);
      return latest.expiresAt;
    }
    this.#ownerProbeResult.set(authority, { seq, joined, at: Date.now(), expiresAt });
    if (!joined) {
      this.#ownersJoined.delete(authority);
      return false;
    }
    if (Date.now() >= expiresAt) throw new Error(MEMBERSHIP_CHECK_EXPIRED);
    // Asked with the app's own access, a yes shows the app is in the conversation.
    if (this.#appCheckRequired()) this.ctx.storage.kv.delete(APP_CHECK_REQUIRED);
    // Once reported gone, it may have come back only as the check ran; otherwise, it may since have gone.
    this.#notePresence("seenAt", appStanding(this.#appPresence()).pausedUntil === Infinity ? Date.now() : startedAt);
    // Trusted only when no later check is in flight, whose answer may yet be no.
    if (seq === this.#ownerProbeSeq.get(authority)) {
      this.#ownersJoined.set(authority, Math.max(this.#ownersJoined.get(authority) ?? 0, expiresAt));
    }
    return expiresAt;
  }

  /**
   * Whether a yes trusted `until`, that `authority` is in the conversation, no longer holds: run out,
   * or answered by a check begun at or after it was asked that found them gone.
   */
  #ownerTrustExpired(authority: string, until: number): boolean {
    const latest = this.#ownerProbeResult.get(authority);
    return Date.now() >= until || (latest !== undefined && !latest.joined && latest.at >= until - OWNER_CHECK_TTL_MS);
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
   * The app was removed from the conversation, at `eventTime` as the event reports it: trust no
   * earlier answer that its gadgets' owner is in it, nor, until a check finds the app back, the
   * owner's own question, nor a DM's delivery, nor deliver any question asked before. Their hooks
   * stay, to answer again once the app is added back, and its open pickers expire, even where no
   * hook is left to answer: one may be enabled again. Stores nothing where neither a gadget answers
   * nor a picker is open, and changes nothing for a removal Google sends again, or one no later than
   * the last it sent.
   */
  async appRemoved(eventTime?: string): Promise<void> {
    const kv = this.ctx.storage.kv;
    const apps = this.#appHooks();
    if (apps.length === 0 && [...kv.list({ prefix: PICK_AT, limit: 1 })].length === 0) return;
    const removedAt = Date.parse(eventTime ?? "");
    if (Number.isFinite(removedAt)) {
      if (removedAt <= (kv.get<number>(APP_REMOVED_AT) ?? -Infinity)) return;
      kv.put(APP_REMOVED_AT, removedAt);
    }
    this.#notePresence("goneAt", Number.isFinite(removedAt) ? removedAt : Date.now());
    for (const [, registration] of apps) this.#resetOwnerChecks(registration.authority);
    kv.put(APP_CHECK_REQUIRED, true);
    const generation = (kv.get<number>(APP_GENERATION) ?? 0) + 1;
    kv.put(APP_GENERATION, generation);
    if (!Number.isFinite(removedAt)) kv.put(APP_UNTIMED_REMOVAL_GENERATION, generation);
  }

  /**
   * Whether the Chat bot question `messageName` may still be handed to its gadget once the Workshop
   * allowed the firing, asked again as before it started (see #mayDeliver()): its owner's membership
   * is checked afresh if the yes they had expired meanwhile, and a failed check fails the delivery,
   * to be retried; as is one authorized under credentials other than `credentialsId`, which a
   * reconnect replaced. If so, from now on its status message says where it stands, THINKING at once,
   * without holding the gadget up; what fails, or runs out of time, is left to the alarm.
   */
  async startQuestion(queuedFor: ChatAppQuestion, messageName: string, credentialsId?: string): Promise<boolean> {
    const registration = this.#hooks.entries().find(([, current]) => current.generation === queuedFor.registration)?.[1];
    if (!registration) return this.#skip(messageName);
    if (!await this.#admits(registration, queuedFor, messageName)) return false;
    if (await this.#account(registration.userObjectId).getCredentialsId() !== credentialsId) throw new Error(CREDENTIALS_CHANGED);
    // Asked again once that awaited. Nothing awaits from here to the note's start.
    if (!this.#isCurrent(registration, queuedFor, messageName)) return this.#skip(messageName);
    const key = noteKey(messageName);
    const note = this.ctx.storage.kv.get<Note>(key);
    if (note?.unstarted) {
      const { unstarted: _unstarted, ...started } = note;
      this.ctx.storage.kv.put<Note>(key, started);
      this.ctx.waitUntil(this.#settleInline([key]));
    }
    return true;
  }

  /**
   * Drop the status message of the question `messageName` if the hook it was queued for is gone:
   * a delivery that failed before handing it over is then not retried (see HookRegistry.remove()).
   * A question to a hook still enabled is left to its retry.
   */
  async dropIfSuperseded(queuedFor: ChatAppQuestion, messageName?: string): Promise<void> {
    if (this.#hooks.entries().some(([, current]) => current.generation === queuedFor.registration)) return;
    if (messageName !== undefined && this.#dropUndelivered(messageName)) await this.#wakeBy(Date.now());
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
    const now = Date.now();
    await this.#updateOpen(connectionId, threadName, queuedAt, messageId, note =>
      // Nor one denied or withdrawn already, whose queueing is told late.
      tracks(note, actionId) || note.closedActions?.includes(actionId) === true
        ? undefined : awaitingApproval(supersedingRetry(note), actionId, now));
  }

  /**
   * The post `actionId`, picked as queued() picks them, is being sent, having been approved: its
   * questions' status messages stop changing until it is sent, denied or fails, so that none says
   * WAITING_APPROVAL while Google is slow to take it, one that does already saying SENDING at once,
   * without holding up the send or waiting for the alarm, which a slow delivery may be holding; nor
   * do those of the connection's posts queued behind it (see #busy()).
   */
  async applying(connectionId: string, threadName: string | undefined, queuedAt: number, messageId: string | undefined,
                 actionId: number): Promise<void> {
    const now = Date.now();
    this.#sending.set(connectionId, (this.#sending.get(connectionId) ?? new Map()).set(actionId, now));
    const toldWaiting: string[] = [];
    await this.#updateOpen(connectionId, threadName, queuedAt, messageId, (note, key) => {
      // A failed write to the status message is superseded by what the send's end decides.
      const rest = supersedingRetry(withoutAction(note, actionId));
      if (note.shown === "waitingApproval") toldWaiting.push(key);
      // Should the call that ends this send be lost, it stops holding the question SENDING_TTL_MS on.
      return { ...rest, applyingActions: [...rest.applyingActions ?? [], actionId], applyingUntil: now + SENDING_TTL_MS,
        showSending: rest.showSending || note.shown === "waitingApproval" };
    });
    this.ctx.waitUntil(this.#settleInline(toldWaiting));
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
    await this.#updateOpen(connectionId, threadName, queuedAt, messageId, note =>
      // Nor one waiting for it already, or denied or withdrawn; but one whose send outlived
      // SENDING_TTL_MS, which records it no longer, waits again.
      note.pendingActions?.includes(actionId) === true || note.closedActions?.includes(actionId) === true
        ? undefined : awaitingApproval(withoutAction(note, actionId), actionId, now));
    await this.#sent(connectionId, actionId, wasApplying);
  }

  /**
   * Store what `update` makes of each note #open() picks for a post, but those it answers undefined
   * for, every one before anything awaits, so that none is written from a stale read; then wake
   * the alarm for them.
   */
  async #updateOpen(connectionId: string, threadName: string | undefined, queuedAt: number, messageId: string | undefined,
                    update: (note: Note, key: string) => Note | undefined): Promise<void> {
    let wakeAt = Infinity;
    for (const [key, note] of this.#open(connectionId, threadName, queuedAt, messageId)) {
      const updated = update(note, key);
      if (!updated) continue;
      this.ctx.storage.kv.put<Note>(key, updated);
      wakeAt = Math.min(wakeAt, noteDueAt(updated));
    }
    if (wakeAt !== Infinity) await this.#wakeBy(wakeAt);
  }

  /**
   * The post `actionId`, queued at `before`, was sent at `replyTime`, in `threadName` when a reply
   * in a thread, replying to `messageId` when a reply to one: the question it replies to is
   * answered, if still noted, or when it replies to no message, the questions to it there asked
   * before both; so their status messages are deleted, or never posted, even where a denial is still
   * being told or another post is still waiting. Never throws.
   */
  async answered(connectionId: string, threadName: string | undefined, replyTime: number | undefined, before: number,
                 messageId: string | undefined, actionId: number): Promise<void> {
    await this.#settlePost(connectionId, actionId, () => this.#settleNotes(connectionId, threadName,
      { outcome: "answered", replyTime, before, messageId }));
  }

  /**
   * The post `actionId`, picked as queued() picks them, was denied: the questions it would have
   * answered say NOT_ALLOWED, unless another post for them is still waiting. Never throws.
   */
  async declined(connectionId: string, threadName: string | undefined, before: number, messageId: string | undefined,
                 actionId: number): Promise<void> {
    await this.#settlePost(connectionId, actionId, () => this.#settleNotes(connectionId, threadName,
      { outcome: "declined", before, messageId, actionId }));
  }

  /**
   * Like declined(), for a post an earlier attempt may have sent as `messageName`: the questions
   * are answered if Google has it, and declined, unless another post for them is still waiting, if
   * it has not; while Google cannot say, nothing is told. Never throws.
   */
  async withdrawn(connectionId: string, threadName: string | undefined, messageName: string,
                  before: number, messageId: string | undefined, actionId: number): Promise<void> {
    await this.#settlePost(connectionId, actionId, () => this.#settleNotes(connectionId, threadName,
      { outcome: "uncertain", before, checkMessageName: messageName, messageId, actionId }));
  }

  /** Settle, by `settle`, the notes a post `actionId` of `connectionId`'s ended for, as it is no longer being sent. */
  async #settlePost(connectionId: string, actionId: number, settle: () => string[]): Promise<void> {
    const wasApplying = this.#applyingIn(connectionId, actionId);
    await this.#settleInline(settle());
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
    return (sending?.size ?? 0) > 0 ||
      this.#notes().some(([, note]) => note.connectionId === connectionId && note.outcome === undefined && isSending(note));
  }

  /** Whether a question to `connectionId` records its post `actionId` as being sent. */
  #applyingIn(connectionId: string, actionId: number): boolean {
    return this.#notes()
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
    let refreshed = false;
    for (const [key, note] of this.#notes()) {
      if (note.connectionId !== connectionId || note.outcome !== undefined || note.pendingActions === undefined ||
          note.shown === "waitingApproval") continue;
      // Its stage's write, deferred while the connection was busy, is due at the new time instead.
      this.ctx.storage.kv.put<Note>(key, { ...supersedingRetry(note), approvalQueuedAt: now });
      refreshed = true;
    }
    if (refreshed) await this.#wakeBy(now + APPROVAL_WAIT_DELAY_MS);
  }

  /**
   * The notes on questions to `connectionId` that a post in `threadName` is for. A reply to
   * `messageId` is for that question's alone, if it is still noted, and for no other however long
   * ago it was asked. Any other post is for those asked in that thread, or outside any thread for
   * a post outside one, by `before`, when the post was queued, and, when it was sent at
   * `replyTime`, sent before.
   */
  #questions(connectionId: string, threadName: string | undefined, before?: number, messageId?: string,
             replyTime?: number): [string, Note][] {
    if (messageId !== undefined) {
      const asked = this.ctx.storage.kv.get<Note>(noteKey(messageId));
      return asked?.connectionId === connectionId ? [[noteKey(messageId), asked]] : [];
    }
    return this.#notes().filter(([, note]) =>
      note.connectionId === connectionId && note.threadName === threadName &&
      !(before !== undefined && askedAt(note) > before) &&
      !(replyTime !== undefined && note.messageTime !== undefined && note.messageTime > replyTime));
  }

  /**
   * The notes #questions() picks whose status message a post not yet sent may change: started, and
   * unsettled, or settled only as far as an earlier post's withdrawal, which Google may yet find
   * unsent.
   */
  #open(connectionId: string, threadName: string | undefined, before: number, messageId: string | undefined): [string, Note][] {
    return this.#questions(connectionId, threadName, before, messageId)
      .filter(([, note]) => !note.unstarted && (note.outcome === undefined || note.outcome === "uncertain"));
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
        // Answered before its firing started, so nothing is ever said of it.
        if (note.unstarted) {
          kv.delete(key);
          continue;
        }
        kv.put<Note>(key, settledAs(note, "answered", now));
        settled.push(key);
      }
      return settled;
    }
    for (const [key, note] of this.#open(connectionId, threadName, settlement.before, settlement.messageId)) {
      const rest = closing(note, settlement.actionId);
      if (note.outcome !== undefined ||
          (settlement.outcome === "declined" && (rest.pendingActions !== undefined || rest.applyingActions !== undefined))) {
        // Kept until the question settles: that a reply to it was denied unsent and, on a note
        // already uncertain, this post too, which may be the one Google has.
        const check = settlement.checkMessageName;
        kv.put<Note>(key, {
          ...rest,
          ...(check !== undefined && !rest.checkMessageNames?.includes(check)
            ? { checkMessageNames: [...rest.checkMessageNames ?? [], check] } : {}),
          ...(settlement.outcome === "declined" ? { hadDeclined: true } : {}),
        });
        continue;
      }
      kv.put<Note>(key, settledAs(rest, settlement.outcome,
        now, settlement.checkMessageName === undefined ? undefined : [settlement.checkMessageName]));
      settled.push(key);
    }
    return settled;
  }

  /**
   * Make the due writes of the notes just started or settled, within INLINE_SETTLE_BUDGET_MS. The
   * alarm is armed first, so that it finishes what this leaves, or loses to an eviction.
   */
  async #settleInline(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    await this.#wakeBy(Date.now());
    const budget = timeBudget(INLINE_SETTLE_BUDGET_MS, () => new Error(NOTES_TOO_SLOW));
    try {
      for (const key of keys) {
        if (budget.signal.aborted) break;
        await this.#settle(key, budget.signal);
      }
    } finally {
      budget.dispose();
    }
  }

  /**
   * Make the due writes to the status messages of waiting questions, settle notes whose earlier
   * writes failed, close those NOTE_TTL_MS on, forget routes unused for ROUTE_TTL_MS and picks
   * PICK_TTL_MS old. Writes to Google are bounded by MAX_NOTES_PER_SWEEP and NOTE_SWEEP_BUDGET_MS;
   * what is left stays due. While the deployment has the Chat app switched off, nothing is written:
   * notes wait to delete their status messages should it be switched back on (see
   * #dropWhenUnconfigured()). Never throws.
   */
  async #sweep(now: number): Promise<void> {
    const kv = this.ctx.storage.kv;
    this.#forgetIndexed<Route>(ROUTE_AT, now - ROUTE_TTL_MS + 1, routeKey, route => route?.at);
    this.#forgetIndexed<Pick>(PICK_AT, now - PICK_TTL_MS, pickKey, pick => pick?.createdAt);
    // Listed up front, and each read again in its turn: an answer handled while a write awaits may
    // have settled it.
    const notes = this.#notes();
    if (!chatAppConfigured(this.env)) {
      for (const [key, note] of notes) if (!this.#settling.has(key)) this.#dropWhenUnconfigured(key, note, now);
      return;
    }
    // The longest due first, so that notes failing at the head of the list starve none behind them.
    const keys = notes.map(([key, note]) => [key, noteDueAt(note)] as const).toSorted((a, b) => a[1] - b[1]).map(([key]) => key);
    const budget = this.sweepBudget();
    try {
      let attempted = 0;
      for (const key of keys) {
        const note = kv.get<Note>(key);
        // One being written already wakes the alarm itself when done (see #settle()).
        if (!note || this.#settling.has(key)) continue;
        // Kept, whenever due, for the app that wrote its status message, which another can't touch;
        // without asking Google, so past the limits.
        if (!this.#appWrites(note)) {
          this.#dropWhenUnconfigured(key, note, now);
          continue;
        }
        if (attempted >= MAX_NOTES_PER_SWEEP || budget.signal.aborted || noteDueAt(note) > now) continue;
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
      const left = this.ctx.storage.kv.get<Note>(key);
      if (left !== undefined) await this.#wakeBy(noteDueAt(left));
    }
  }

  /**
   * Make the note's next due write to Google, if any, answering whether another may now be due
   * because the note was settled, or its stage moved on, while it awaited.
   * - Unsettled and due: post its status message as THINKING, or bring it up to its stage, unless
   *   its gadget may no longer speak there (see #maySpeak()), when the question is dropped,
   *   deleting the message if posted, or if it may have been. A send it was told of whose end was
   *   never told stops holding it SENDING_TTL_MS on.
   * - Unsettled NOTE_TTL_MS after it was asked, once no reply is being sent: expired, or dropped if
   *   its firing never started or its gadget's hook is gone.
   * - Answered: delete the status message. Declined: say NOT_ALLOWED. Expired: say NO_ANSWER.
   *   Either of those last two is dropped instead where its gadget may no longer speak there.
   *   Uncertain: look for the post, to answer or decline.
   * The row is deleted once Google has taken what settles it; a failure is tried again a minute
   * on, for SETTLE_TTL_MS, after which an answered note is dropped, and any other's status message
   * is deleted, as an answered one's, not left saying the question waits; but for an uncertain
   * one whose question still waits on another reply, which waits again.
   */
  async #step(key: string, signal?: AbortSignal): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    const note = kv.get<Note>(key);
    if (!note) return false;
    const now = Date.now();
    // Another Chat app project can neither edit nor delete its status message (see #appWrites()).
    if (!this.#appWrites(note)) {
      this.#dropWhenUnconfigured(key, note, now);
      return false;
    }
    if (note.applyingUntil !== undefined && !isSending(note, now)) {
      const { applyingActions: _applying, applyingUntil: _until, showSending: _showSending, ...rest } = note;
      kv.put<Note>(key, rest);
      return true;
    }
    if (note.outcome === undefined && now >= askedAt(note) + NOTE_TTL_MS && !isSending(note, now)) {
      // A gadget never told of the question, or whose hook is gone, has nothing more to say, not
      // even that it won't answer.
      if (note.unstarted || !this.#answers(note.connectionId)) return this.#abandon(key, note);
      kv.put<Note>(key, settledAs(note, "expired", now));
      return true;
    }
    if (noteDueAt(note) > now) return false;
    if (note.outcome !== undefined) {
      // Where a create's response was lost, the message it may have posted, by the name it asked for.
      const status = note.posted ?? note.creating;
      if (now >= (note.settledAt ?? askedAt(note) + NOTE_TTL_MS) + SETTLE_TTL_MS ||
          (note.outcome === "answered" && status === undefined)) {
        if (note.outcome === "answered") {
          kv.delete(key);
          return false;
        }
        // Google never said whether the denied reply was sent: the question waits on another reply
        // still waiting.
        if (note.outcome === "uncertain" && awaitsReply(note, now)) {
          kv.put<Note>(key, unsettled(note));
          return true;
        }
        return this.#abandon(key, note);
      }
      switch (note.outcome) {
        case "answered":
          // Nothing supersedes an answer.
          if (!await this.#unsay(status!, signal)) return this.#failed(key, "answered");
          kv.delete(key);
          return false;
        case "declined":
        case "expired": {
          const speaks = await this.#maySpeak(note, signal);
          if (speaks === undefined) return this.#failed(key, note.outcome);
          const checked = kv.get<Note>(key);
          if (!checked) return false;
          if (checked.outcome !== note.outcome) return true;
          if (!speaks) return this.#abandon(key, checked);
          const told = await this.#sayClosed(key, checked, note.outcome === "declined" ? NOT_ALLOWED : NO_ANSWER, signal);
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
    const speaks = await this.#maySpeak(note, signal);
    if (speaks === undefined) return this.#failed(key, undefined);
    // Read again, since it may have been settled, or a reply queued or sent, meanwhile.
    const current = kv.get<Note>(key);
    if (!current) return false;
    if (current.outcome !== undefined) return true;
    if (!speaks) return this.#abandon(key, current);
    if (current.posted === undefined) return this.#post(key, signal);
    const at = Date.now();
    // No longer due, as when a reply began to be sent while the owner check awaited.
    if (noteDueAt(current) > at) return false;
    const stage = stageDue(current, at);
    if (this.#heldBehindSend(current, stage)) {
      // Its reply is queued behind a post being sent, not waiting on its owner: asked again once
      // that is sent (see #sent()), or a minute on.
      return this.#failed(key, undefined);
    }
    if (stage !== current.shown) {
      try {
        await this.#appApi(signal).updateRawMessageCards(current.posted, stageCard(current, stage).cardsV2,
          { beforeSend: this.#whileAnswering(key, signal, stage) });
      } catch (error) {
        // Deleted in Google Chat, which leaves nowhere to say anything more.
        if (error instanceof ChatApiError && error.status === 404) {
          kv.delete(key);
          return false;
        }
        const stale = error instanceof StaleStatusError ? error : undefined;
        if (!stale) logger.warn("failed to update a question's status message", { event: "chat.app.note.update.failed", error });
        let latest = kv.get<Note>(key);
        if (!latest) return false;
        if (latest.outcome !== undefined) return true;
        // What it says is not known once a write that may have landed failed, so said again once due.
        if ((!stale || stale.uncertain) && latest.shown !== undefined) {
          const { shown: _shown, ...rest } = latest;
          latest = rest;
          kv.put<Note>(key, latest);
        }
        const checkedAt = Date.now();
        const next = stageDue(latest, checkedAt);
        // Moved on while the write ran, or waited to be retried: due as the new stage has it.
        if (stale || next !== stage || (stage !== "sending" && isSending(latest, checkedAt)) ||
            latest.approvalQueuedAt !== current.approvalQueuedAt) {
          if (this.#heldBehindSend(latest, next)) return this.#failed(key, undefined);
          return noteDueAt(latest) <= checkedAt && next !== latest.shown;
        }
        return this.#failed(key, undefined);
      }
    }
    const after = kv.get<Note>(key);
    if (!after) return false;
    // Its reply began to be sent while it was made to say WAITING_APPROVAL, as applying() can't see.
    const approved = stage === "waitingApproval" && isSending(after);
    return this.#shown(key, { ...after, shown: stage, ...(approved ? { showSending: true } : {}) });
  }

  /**
   * Whether `stage`, due for the note, is WAITING_APPROVAL, not yet shown, for a reply queued
   * behind a post of its connection's being sent rather than waiting on its owner (see #sent()).
   */
  #heldBehindSend(note: Note, stage: Stage): boolean {
    return stage === "waitingApproval" && note.shown !== "waitingApproval" && this.#busy(note.connectionId);
  }

  /**
   * Whether the note's gadget may still speak in its conversation: its hook is on, its owner's
   * account is connected, their hooks here being dropped once found not, and grants a Chat bot
   * connection, as asked again once their membership is, and, but in a DM the app was not removed
   * from, its owner is still in the conversation, the owner's hooks here being dropped once found
   * gone. Undefined when the account or Google can't say.
   */
  async #maySpeak(note: Note, signal?: AbortSignal): Promise<boolean | undefined> {
    const registration = this.#hooks.entries()
      .find(([, other]) => other.app?.connectionId === note.connectionId)?.[1];
    if (!registration) return false;
    const accountOk = async () => {
      try {
        return await this.#accountAuthorized(registration.userObjectId, registration.authority, signal);
      } catch (error) {
        logger.warn("failed to check a Chat bot hook's account before a note", { event: "chat.app.note.account.failed", error });
        return undefined;
      }
    };
    const first = await accountOk();
    if (first !== true) return first;
    // A DM with the app is checked only once the app has been removed from it, until found back.
    if (note.dm && !this.#appCheckRequired()) return this.#answers(note.connectionId);
    const registrations = this.#appRegistrations(registration.authority);
    let joinedUntil: number | false;
    try {
      joinedUntil = await this.#ownerJoined(registration, false, signal);
    } catch (error) {
      logger.warn("failed to check a Chat bot hook's owner before a note", { event: "chat.app.note.owner.failed", error });
      return undefined;
    }
    if (joinedUntil === false) {
      // A DM's hooks stay, to answer once the app is added back.
      if (!note.dm) await this.#dropRegistrations(registrations);
      return false;
    }
    // As a reconnect may have dropped the grant while that awaited.
    const again = await accountOk();
    if (again !== true) return again;
    // A yes outlived, or contradicted by a later check, while the account check awaited, to be asked again.
    if (this.#ownerTrustExpired(registration.authority, joinedUntil)) return undefined;
    return this.#answers(note.connectionId);
  }

  /**
   * Whether the account may still answer through a Chat bot connection: connected, its hooks
   * here being dropped once found not, granting one, and still the Google account `authority`
   * the hook was enabled as (its hooks stay, to answer once reconnected to that one, until a gadget
   * of the other's is connected here, see appOwner()). Throws when it can't say.
   */
  async #accountAuthorized(userObjectId: string, authority: string, signal?: AbortSignal): Promise<boolean> {
    const account = this.#account(userObjectId);
    if (await raceAbort(account.isDisconnected(), signal)) {
      await this.forgetAccount(userObjectId);
      return false;
    }
    if (!(await raceAbort(account.getGrantedResourceUrlPatterns(), signal)).includes(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern)) {
      return false;
    }
    const subject = await raceAbort(account.getGrantedAccountSubject(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern), signal);
    return subject !== undefined && `users/${subject}` === authority;
  }

  /**
   * Post a waiting question's status message as THINKING. Every attempt sends the same request ID
   * and asks for the same client-assigned name, recorded as `creating` first, so that an attempt
   * whose response was lost is neither posted twice nor lost track of.
   */
  async #post(key: string, signal?: AbortSignal): Promise<boolean> {
    const kv = this.ctx.storage.kv;
    const attempt = kv.get<Note>(key)?.statusAttempt;
    const { requestId, messageId } = await statusIds(key, attempt);
    // Read again, since the request ID's digest awaited.
    const note = kv.get<Note>(key);
    if (!note) return false;
    if (note.outcome !== undefined || note.statusAttempt !== attempt) return true;
    const posted = await this.#createStatus(key, note, stageCard(note, "thinking"), requestId, messageId,
      this.#whileAnswering(key, signal, "open"), signal);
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
    this.ctx.storage.kv.put<Note>(key, settledAs(note, "answered", Date.now()));
    return true;
  }

  /**
   * The question `messageName`, which the hook `hookKey` failed to take however often it was
   * tried, gets no answer: closed as expired, saying NO_ANSWER at the alarm's next sweep, or, when
   * the Workshop never allowed its firing, forgotten unsaid, unless a reply to it already waits for
   * approval or is being sent.
   */
  #dropped(hookKey: string, messageName: string): void {
    const kv = this.ctx.storage.kv;
    const key = noteKey(messageName);
    const note = kv.get<Note>(key);
    // A message dropped by a hook that watches the conversation as its owner is no question to the app.
    const connectionId = this.#hooks.entries().find(([other]) => other === hookKey)?.[1].app?.connectionId;
    if (!note || note.outcome !== undefined || note.connectionId !== connectionId || awaitsReply(note)) return;
    if (note.unstarted) kv.delete(key);
    else kv.put<Note>(key, settledAs(note, "expired", Date.now()));
  }

  /**
   * Settle an "uncertain" note by whether Google has a post one of its denied sends may have made,
   * looking for one at a time: answered once one is found, unless its question was sent after that
   * post; otherwise, once none is left to look for, declined if any of its replies was denied unsent,
   * unless another post for the question is still waiting or being sent; and tried again later, the
   * others first, if Google can't say. A question not settled so waits again.
   */
  async #reconcile(key: string, note: Note, signal?: AbortSignal): Promise<boolean> {
    const [target] = note.checkMessageNames ?? [];
    let found: ChatMessageInfo | undefined;
    if (target !== undefined) {
      try {
        found = await this.#appApi(signal).getMessage(target);
      } catch (error) {
        if (!isChatMessageGone(error)) {
          logger.warn("failed to tell whether a denied Chat post was sent", { event: "chat.app.note.reconcile.failed", error });
          // Read again after the lookup, as below.
          const latest = this.ctx.storage.kv.get<Note>(key);
          if (latest?.checkMessageNames && latest.checkMessageNames.length > 1) {
            const others = latest.checkMessageNames.filter(name => name !== target);
            this.ctx.storage.kv.put<Note>(key, { ...latest, checkMessageNames: [...others, target] });
          }
          return this.#failed(key, "uncertain");
        }
      }
    }
    const current = this.ctx.storage.kv.get<Note>(key);
    if (!current) return false;
    if (current.outcome !== "uncertain") return true;
    // Only a post where its question was asked answers it, not one Google put elsewhere.
    const answers = found !== undefined && found.spaceId === note.spaceName &&
      (note.threadName === undefined || found.threadId === note.threadName);
    const replyTime = found?.createdAt.valueOf() || undefined;
    const askedAfter = answers && replyTime !== undefined && current.messageTime !== undefined &&
      current.messageTime > replyTime;
    const now = Date.now();
    // Not found, or found elsewhere: denied unsent. Found posted before the question: not for it.
    const denied = current.hadDeclined === true || !askedAfter;
    // Read again after the lookup, so that a post a later denial added meanwhile is kept.
    const others = current.checkMessageNames?.filter(name => name !== target) ?? [];
    let next: Note;
    if (answers && !askedAfter) next = settledAs(current, "answered", now);
    else if (others.length > 0) {
      next = { ...current, checkMessageNames: others, ...(denied ? { hadDeclined: true } : {}), retryAt: now };
    }
    else next = !denied || awaitsReply(current) ? unsettled({ ...current, ...(denied ? { hadDeclined: true } : {}) })
      : settledAs(current, "declined", now);
    this.ctx.storage.kv.put<Note>(key, next);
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
    const beforeSend = this.#whileAnswering(key, signal);
    const status = note.posted ?? note.creating;
    const card = botStatusCard({ displayName: note.displayName, text });
    if (status !== undefined) {
      try {
        // A create whose response was lost may have put it outside its thread, where it is
        // taken back rather than written in.
        if (note.posted === undefined && note.threadName !== undefined &&
            (await this.#appApi(signal).getRawMessage(status)).thread?.name !== note.threadName) {
          this.#strayed(key, status, await this.#unsay(status, signal));
          return { ok: false };
        }
        await this.#appApi(signal).updateRawMessageCards(status, card.cardsV2, { beforeSend });
        return { ok: true, posted: status };
      } catch (error) {
        if (!isChatMessageGone(error)) {
          logger.warn("failed to close a question's status message", { event: "chat.app.note.close.failed", error });
          return { ok: false };
        }
        // Deleted in Google Chat meanwhile, which leaves nothing to correct; or never created.
        if (note.posted !== undefined) return { ok: true };
      }
    }
    // Asking for the status message's own client-assigned ID, so that this and a THINKING create
    // that Google takes late never both post: whichever comes second is refused, and a refused
    // close is tried again, finding the status message then. Recorded first, as #post() records
    // it, so that an answer arriving after a create whose response was lost still deletes it.
    const { messageId } = await statusIds(key, note.statusAttempt);
    const requestId = await requestIdFor(note.statusAttempt ? `closed:${key}:${note.statusAttempt}` : `closed:${key}`);
    // Read again, since the digests awaited.
    const current = this.ctx.storage.kv.get<Note>(key);
    if (!current || current.outcome === "answered" || current.statusAttempt !== note.statusAttempt) return { ok: false };
    const posted = await this.#createStatus(key, current, card, requestId, messageId, beforeSend, signal);
    return posted === undefined ? { ok: false } : { ok: true, posted };
  }

  /**
   * Create the status message of the note `key` as `card`. Every attempt sends `requestId` and asks
   * for the client-assigned name `messageId`, recorded as `creating` first, so that an attempt
   * whose response was lost is neither posted twice nor lost track of: one recorded already may
   * have posted it.
   */
  async #createStatus(key: string, note: Note, card: ChatAppCard, requestId: string, messageId: string,
                      beforeSend: () => Promise<void>, signal?: AbortSignal): Promise<string | undefined> {
    const replayed = note.creating !== undefined;
    if (!replayed) {
      // A note stored before questions recorded their project takes the one writing it.
      this.ctx.storage.kv.put<Note>(key, {
        ...note, creating: `${note.spaceName}/messages/${messageId}`,
        appProject: note.appProject ?? this.env.CHAT_APP_PROJECT_NUMBER,
      });
    }
    return this.#say(note.spaceName, card, {
      threadName: note.threadName, requestId, messageId, signal, replayed, beforeSend,
      onMisplaced: (stray, retracted) => this.#strayed(key, stray, retracted),
    });
  }

  /**
   * Whether the deployment's Chat app may write the note's status message: switched on, and of the
   * project the question was asked of, since another can neither edit nor delete it.
   */
  #appWrites(note: Note): boolean {
    return chatAppConfigured(this.env) &&
      (note.appProject === undefined || note.appProject === this.env.CHAT_APP_PROJECT_NUMBER);
  }

  /**
   * A `beforeSend` for the status writes of the note `key`, refusing each attempt once the app is
   * switched off or another app's, or the note is gone or answered, or its gadget may no longer
   * speak there (see #maySpeak()), when an unanswered note is dropped (see #abandon()), which
   * whoever made the write acts on as settled; or when that can't be said, to be tried again; or,
   * with a StaleStatusError, once the write expects the note `"open"` and it is settled, or expects
   * a stage no longer the one due.
   */
  #whileAnswering(key: string, signal?: AbortSignal, expect?: Stage | "open"): (afterUncertainAttempt?: boolean) => Promise<void> {
    const kv = this.ctx.storage.kv;
    const active = () => {
      const note = kv.get<Note>(key);
      return note && note.outcome !== "answered" && this.#appWrites(note) ? note : undefined;
    };
    // As #step() decides it.
    const stillDue = (note: Note) => expect === undefined || note.outcome === undefined &&
      (expect === "open" || stageDue(note, Date.now()) === expect &&
        !this.#heldBehindSend(note, expect));
    return async (afterUncertainAttempt = false) => {
      const note = active();
      if (note && !stillDue(note)) throw new StaleStatusError(afterUncertainAttempt);
      const speaks = note ? await this.#maySpeak(note, signal) : false;
      // Asked again once that awaited, as the note may have been settled meanwhile.
      const after = speaks === true ? active() : undefined;
      if (after) {
        if (!stillDue(after)) throw new StaleStatusError(afterUncertainAttempt);
        return;
      }
      if (speaks === false) {
        const current = kv.get<Note>(key);
        if (current && current.outcome !== "answered") this.#abandon(key, current);
      }
      throw new Error("This gadget no longer answers in this conversation.");
    };
  }

  /**
   * The note `key`'s status message `stray`, which Google put outside its question's thread, was
   * taken back, so the note no longer names it, and its next create is a new request, unless
   * MAX_STATUS_PLACEMENT_ATTEMPTS were made, when the note goes; or it wasn't, so the note is
   * dropped (see #abandon()), deleting it, and never writes in it.
   */
  #strayed(key: string, stray: string, retracted: boolean): void {
    const kv = this.ctx.storage.kv;
    const current = kv.get<Note>(key);
    if (!current) return;
    if (!retracted) {
      this.#abandon(key, { ...current, posted: stray });
      return;
    }
    const statusAttempt = (current.statusAttempt ?? 0) + 1;
    if (statusAttempt >= MAX_STATUS_PLACEMENT_ATTEMPTS) {
      logger.warn("gave up on placing a question's status message in its thread", { event: "chat.app.note.misplaced" });
      kv.delete(key);
      return;
    }
    const { creating: _creating, ...rest } = current;
    kv.put<Note>(key, { ...rest, statusAttempt });
  }

  /**
   * With the deployment's Chat app switched off, or another project's in place of the one the
   * question was asked of, a note whose message was never posted goes; one whose message may have
   * been waits, settled as answered, to delete it should that app be back within SETTLE_TTL_MS,
   * waking the alarm a minute apart meanwhile, then goes.
   */
  #dropWhenUnconfigured(key: string, note: Note, now: number): void {
    const kv = this.ctx.storage.kv;
    if (note.posted === undefined && note.creating === undefined) {
      kv.delete(key);
      return;
    }
    const settledAt = note.outcome === "answered" ? note.settledAt ?? askedAt(note) + NOTE_TTL_MS : now;
    if (now >= settledAt + SETTLE_TTL_MS) {
      kv.delete(key);
      return;
    }
    if (note.outcome !== "answered" || noteDueAt(note) <= now) {
      kv.put<Note>(key, { ...note, outcome: "answered", settledAt, retryAt: now + MINUTE_MS, checkMessageNames: undefined,
        hadDeclined: undefined });
    }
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
   * - asking each account with hooks here again whether it knows of them (see #trackAccounts());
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
    this.#forgetIndexed<SeenEntry>(SEEN_AT, now - SEEN_TTL_MS + 1, seenKey, seenTime);
    // Listed up front: a request handled while a renewal awaits may list too, which would
    // invalidate a live iterator. Each is read again in its turn, as an enable handled meanwhile
    // may have subscribed again, or come to use it.
    const keys = [...this.ctx.storage.kv.list<Subscription>({ prefix: SUB })].map(([key]) => key);
    for (const key of keys) {
      const subscription = this.ctx.storage.kv.get<Subscription>(key);
      if (!subscription) continue;
      const authority = key.slice(SUB.length);
      if (this.#subscribers(authority).length === 0) {
        // Unused subscriptions simply lapse.
        if (subscription.expireTime <= now) this.ctx.storage.kv.delete(key);
      } else if (subscription.renewAt <= now) {
        const renewed = await this.#renew(authority, subscription).catch(error => {
          logger.warn("failed to renew a Chat subscription", { event: "chat.hooks.renew.failed", error });
          return false;
        });
        // An enable may have replaced or renewed the subscription meanwhile, which this must not overwrite.
        const current = this.ctx.storage.kv.get<Subscription>(key);
        if (!renewed && current?.name === subscription.name && current.expireTime === subscription.expireTime &&
            current.topic === subscription.topic) {
          this.ctx.storage.kv.put(key, { ...subscription, renewAt: now + RENEW_RETRY_MS });
        }
      }
    }
    await this.#reschedule();
  }

  /**
   * Forget the entries of `index` (see indexKey()) written before `before`, and the row
   * `rowKey(name)` each names unless `writtenAt` says it was written again since, under a later
   * time. A run that hits MAX_FORGOTTEN_PER_RUN leaves the rest due at once.
   */
  #forgetIndexed<T>(index: string, before: number, rowKey: (name: string) => string,
                    writtenAt: (row: T | undefined) => number | undefined): void {
    const kv = this.ctx.storage.kv;
    // Read in full before deleting.
    const expired = [...kv.list<true>({ prefix: index, end: indexKey(index, before, ""), limit: MAX_FORGOTTEN_PER_RUN })];
    for (const [entry] of expired) {
      const key = rowKey(entry.slice(index.length + TIME_DIGITS + 1));
      if (writtenAt(kv.get<T>(key)) === indexTime(index, entry)) kv.delete(key);
      kv.delete(entry);
    }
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
   * which disconnecting its account needs to reach it; failing, it is told TRACKING_RETRY_MS on. An
   * account disconnected without dropping its hooks here, before it could be told or by a
   * disconnect that couldn't reach this driver, has them dropped now.
   */
  async #trackAccounts(): Promise<void> {
    const kv = this.ctx.storage.kv;
    const due = new Map(this.#hooks.entries()
      .filter(([, { userObjectId }]) => this.#trackDueAt(userObjectId) <= Date.now())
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
        kv.put(trackedKey(userObjectId), Date.now() - TRACKING_RECHECK_MS + TRACKING_RETRY_MS);
      }
    }
  }

  /** When an account with hooks here is next to be told that this driver holds them. */
  #trackDueAt(userObjectId: string): number {
    return (this.ctx.storage.kv.get<number>(trackedKey(userObjectId)) ?? 0) + TRACKING_RECHECK_MS;
  }

  /** The hooks told what `authority`'s subscription here reports. */
  #subscribers(authority: string) {
    return this.#hooks.entries().filter(([, registration]) =>
      registration.authority === authority && usesSubscription(registration));
  }

  /** Whether `authority` has a live subscription to this space that publishes to the deployment's topic. */
  #isSubscribed(authority: string): boolean {
    const stored = this.ctx.storage.kv.get<Subscription>(subscriptionKey(authority));
    return chatHooksConfigured(this.env) && stored !== undefined && stored.expireTime > Date.now() &&
      stored.topic === this.env.PUBSUB_CHAT_TOPIC;
  }

  /**
   * Subscribe the account to this space, where it is not (see #isSubscribed()). One stored as
   * publishing elsewhere, or not said where, is looked up first, even past its time, as Google holds
   * one per account and space, which may have been renewed since.
   */
  async #ensureSubscribed(registration: Registration): Promise<void> {
    if (!chatHooksConfigured(this.env)) throw new Error(HOOKS_NOT_CONFIGURED);
    const stored = this.ctx.storage.kv.get<Subscription>(subscriptionKey(registration.authority));
    if (stored && stored.topic !== this.env.PUBSUB_CHAT_TOPIC) await this.#renewAs(registration, stored);
    else await this.#subscribe(registration);
  }

  /**
   * Create the account's subscription to this space, joining any creation already in flight, in place
   * of its subscription `replaced`, whose topic can't be changed. Refuses, and deletes, a
   * subscription Google attributes to anyone else.
   */
  #subscribe(registration: Registration, replaced?: string): Promise<void> {
    const { spaceName, authority } = registration;
    return this.#subscribing.run(authority, async () => {
      const api = new WorkspaceEventsApi(this.#ownerTokens(registration));
      if (replaced !== undefined) await api.delete(replaced);
      const created = await api.create(spaceName, this.env.PUBSUB_CHAT_TOPIC!);
      if (created.authority !== authority) {
        await api.delete(created.name);
        throw new Error(ANOTHER_ACCOUNT);
      }
      this.#putSubscription(authority, created);
    });
  }

  /**
   * Renew `authority`'s subscription as the first of its hooks here whose account may still read by
   * it, going on to the next where one loses that meanwhile, so that it neither keeps the
   * subscription alive nor costs the others theirs. Answers false when none may, or the deployment
   * has switched push delivery off, asking Google for nothing.
   */
  async #renew(authority: string, subscription: Subscription): Promise<boolean> {
    if (!chatHooksConfigured(this.env)) return false;
    for (const [, registration] of this.#subscribers(authority)) {
      if (!await this.#mayRead(registration)) continue;
      try {
        await this.#renewAs(registration, subscription);
        return true;
      } catch (error) {
        if (await this.#mayRead(registration)) throw error;
      }
    }
    return false;
  }

  /** Renew the account's subscription, or replace one Google no longer has, or that publishes elsewhere. */
  async #renewAs(registration: Registration, subscription: Subscription): Promise<void> {
    const api = new WorkspaceEventsApi(this.#ownerTokens(registration));
    const current = await api.get(subscription.name);
    const live = current && current.state !== "DELETED" && Date.parse(current.expireTime) > Date.now() ? current : undefined;
    if (live?.notificationEndpoint?.pubsubTopic === this.env.PUBSUB_CHAT_TOPIC) {
      this.#putSubscription(registration.authority, await api.renew(live!));
    } else {
      await this.#subscribe(registration, live?.name);
    }
  }

  /** Whether the hook's account is still the Google account it was enabled as, and grants what it reads by. */
  async #mayRead(registration: Registration): Promise<boolean> {
    try {
      return await this.#readingGrant(registration) !== undefined;
    } catch (error) {
      logger.warn("failed to check a Chat hook's account before a renewal", { event: "chat.hooks.renew.account.failed", error });
      return false;
    }
  }

  /** What the hook's account grants that the hook reads by, while it is still the Google account it was enabled as. */
  async #readingGrant(registration: Registration): Promise<string | undefined> {
    for (const grant of readingGrants(registration)) {
      const subject = await this.#account(registration.userObjectId).getGrantedAccountSubject(grant);
      if (subject !== undefined) return `users/${subject}` === registration.authority ? grant : undefined;
    }
    return undefined;
  }

  #putSubscription(authority: string, subscription: SubscriptionRaw): void {
    this.ctx.storage.kv.put<Subscription>(subscriptionKey(authority), {
      name: subscription.name,
      expireTime: Date.parse(subscription.expireTime),
      renewAt: Date.now() + RENEW_INTERVAL_MS,
      topic: this.env.PUBSUB_CHAT_TOPIC,
    });
  }

  /**
   * The access tokens of a hook's owner, refusing unless their account still grants what the hook
   * reads by, and is still the Google account it was enabled as, so that it never acts for anyone else.
   */
  #ownerTokens(registration: Registration): AccessTokenProvider {
    const account = this.#account(registration.userObjectId);
    return async opts => {
      const { token, credentialsId } = await account.getGrantedCredentialSnapshot(readingGrants(registration), opts);
      const grant = await this.#readingGrant(registration);
      // Whose the token is only while no reconnect came between the two, nor was the grant lost since.
      if (grant === undefined || await account.getGrantedCredentialsId(grant) !== credentialsId) throw new Error(OWNER_UNAVAILABLE);
      return token.token;
    };
  }

  #account(userObjectId: string) {
    return this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(userObjectId));
  }

  async #wakeBy(time: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || time < current) await this.ctx.storage.setAlarm(time);
  }

  async #reschedule(): Promise<void> {
    const kv = this.ctx.storage.kv;
    let next = this.#hooks.nextDue() ?? Infinity;
    const authorities = new Set<string>();
    for (const [, registration] of this.#hooks.entries()) {
      next = Math.min(next, this.#trackDueAt(registration.userObjectId));
      if (usesSubscription(registration)) authorities.add(registration.authority);
    }
    for (const [key, subscription] of kv.list<Subscription>({ prefix: SUB })) {
      next = Math.min(next, authorities.has(key.slice(SUB.length)) ? subscription.renewAt : subscription.expireTime);
    }
    const now = Date.now();
    for (const [key, note] of kv.list<Note>({ prefix: NOTE })) {
      // One being written wakes the alarm itself when done (see #settle()); until then, a bounded
      // wake recovers it should this object be reset mid-write, without waking at once.
      next = Math.min(next,
        this.#settling.has(key) ? Math.max(noteDueAt(note), now + INLINE_SETTLE_BUDGET_MS) : noteDueAt(note));
    }
    // Each index's oldest entry, once its row is due to be forgotten.
    for (const [index, ttl] of [[SEEN_AT, SEEN_TTL_MS], [ROUTE_AT, ROUTE_TTL_MS], [PICK_AT, PICK_TTL_MS + 1]] as const) {
      for (const [entry] of kv.list<true>({ prefix: index, limit: 1 })) next = Math.min(next, indexTime(index, entry) + ttl);
    }
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }

  /** Chat with the access of a hook's owner (see #ownerTokens()). */
  #ownerApi(owner: Registration, signal: AbortSignal): ChatApi {
    return new ChatApi(this.#ownerTokens(owner), signal);
  }

  /** The app's client, `signal` aborting its requests and the token exchanges they start. */
  #appApi(signal?: AbortSignal): ChatApi {
    return new ChatApi(chatAppTokens(this.env, signal), signal);
  }

  /**
   * Post `card` as the Chat app, to `viewer` alone when set, and answer with the message's name.
   * Never throws, answering undefined when it could not: a caller that then fails its event, for
   * Google to send again, must give a `requestId`, which makes Google answer a repeat with the
   * message the first attempt posted, whatever it said, rather than post it twice; `messageId`
   * names it (`client-...`) before Google answers. `beforeSend` may refuse each attempt by
   * throwing. `signal` aborts it. With `onMisplaced`, a post in `threadName` that Google put
   * elsewhere is deleted, and fails, `onMisplaced` being told whether it was deleted; `replayed`
   * says an earlier create may have posted it, so its thread is read back.
   */
  async #say(spaceName: string, card: ChatAppCard, to: {
    threadName?: string; viewer?: string; requestId?: string; messageId?: string; signal?: AbortSignal;
    beforeSend?: () => Promise<void>; replayed?: boolean;
    onMisplaced?: (messageName: string, retracted: boolean) => void;
  } = {}): Promise<string | undefined> {
    try {
      let replayed = to.replayed === true;
      const posted = await this.#appApi(to.signal).createRawMessage(spaceName,
        { ...card, threadName: to.threadName, privateMessageViewer: to.viewer }, {
          requestId: to.requestId, messageId: to.messageId,
          beforeSend: async afterUncertainAttempt => {
            replayed ||= afterUncertainAttempt;
            await to.beforeSend?.();
          },
        });
      // Google documents a reply's thread for named spaces only, and may answer a replayed create
      // with the request's thread, so one that may be a replay is read back.
      if (to.threadName !== undefined && to.onMisplaced !== undefined) {
        const stored = replayed && posted.name ? await this.#appApi(to.signal).getRawMessage(posted.name) : posted;
        if (stored.thread?.name !== to.threadName) {
          logger.warn("Chat put the app's post outside its thread", { event: "chat.app.say.misplaced" });
          if (posted.name) {
            const retracted = await this.#unsay(posted.name, to.signal);
            to.onMisplaced(posted.name, retracted);
          }
          return undefined;
        }
      }
      return posted.name;
    } catch (error) {
      if (!(error instanceof StaleStatusError)) logger.warn("failed to post as the Chat app", { event: "chat.app.say.failed", error });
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
 * client-assigned ID (`client-...`) that every create of it asks for: new for each `attempt`.
 */
async function statusIds(key: string, attempt?: number): Promise<{ requestId: string; messageId: string }> {
  const requestId = await requestIdFor(attempt ? `status:${key}:${attempt}` : `status:${key}`);
  return { requestId, messageId: `client-${requestId}` };
}

// --- Workspace Events API ---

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
      // topic, and is renewed, since it may be in its last minutes; one that doesn't may be another
      // deployment's that shares the app.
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

  /** Delete the subscription, if Google still has it, so that another may take its place. */
  async delete(name: string): Promise<void> {
    try {
      await this.#finished("subscriptions.delete", `/${name}`, { method: "DELETE" });
    } catch (error) {
      if (!(error instanceof ChatApiError && error.status === 404)) throw error;
    }
  }

  /** Make a subscription write that answers with the subscription. */
  async #operation(operation: string, path: string, method: string, body: object): Promise<SubscriptionRaw> {
    const result = await this.#finished(operation, path, { method, body: JSON.stringify(body) });
    if (!result.response) throw new Error(`Google Workspace Events ${operation} answered with no subscription.`);
    return result.response;
  }

  /** Subscription writes are long-running operations; wait briefly for one to finish. */
  async #finished(operation: string, path: string, init: RequestInit): Promise<OperationRaw> {
    let result = await this.#request<OperationRaw>(operation, path, init);
    for (let attempt = 0; !result.done; attempt++) {
      if (attempt === 5) throw new Error(`Google Workspace Events ${operation} did not finish in time.`);
      await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
      result = await this.#request<OperationRaw>(operation, `/${result.name}`);
    }
    if (result.error) throw new Error(`Google Workspace Events ${operation} failed [code=${result.error.code ?? "unknown"}]`);
    return result;
  }

  async #request<T>(operation: string, path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetchWithAuthRetry(`${EVENTS_API_BASE}${path}`, {
      ...init, headers: { "Content-Type": "application/json" },
    }, this.getAccessToken);
    if (!response.ok) await chatApiFailure(operation, response);
    return response.json<T>();
  }
}

// --- Push ingest ---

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
