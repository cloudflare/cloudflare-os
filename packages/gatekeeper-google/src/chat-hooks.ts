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
  ChatApi, ChatApiError, chatApiFailure, spaceSupportsThreads, type ChatMessageRaw, type ChatSpaceRaw, type ChatUserRaw,
} from "./chat-api";
import { addresseeList, resolveAddressee } from "./chat-addressing";
import { INTERACTION_DEADLINE_MS, chatAppConfigured, chatAppTokens, remaining, withDeadline, type ChatAppEnv } from "./chat-app";
import type { ChatMessageHook } from "./chat-types";
import { obsContext } from "./observability";
import type { PushHooksEnv } from "./pubsub-push";
import { GOOGLE_CHAT_APP_SPACE_RESOURCE } from "./resources";

const logger = obsContext.createLogger({ component: "gatekeeper.google.chat-hooks", vendorId: "google" });

type Env = Cloudflare.Env & PushHooksEnv & ChatAppEnv;

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export type ChatMessageHookTarget = RpcTarget & ChatMessageHook;

/** Where a hook delivers, sealed into its delivery stub by the facet's `ctx.restore()`. */
export type ChatHookParams = { spaceName: string; threadName?: string };

/**
 * What a Chat bot question was queued for: how many times the app had been removed from the
 * conversation when it was asked, and the hook registration it went to (see
 * ChatHookDriver.isQuestionCurrent()).
 */
export type ChatAppQuestion = { appGeneration: number; registration: string };

/**
 * A queued message, with the question it was addressed with when something addressed it to the
 * hook, and, for a Chat bot hook, what it was queued for.
 */
export type ChatHookMessage = ChatMessageRaw & { prompt?: string; queuedFor?: ChatAppQuestion };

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
   * owner's direct message with the app, which they never leave.
   */
  app?: { connectionId: string; slug: string; displayName: string; dm?: boolean };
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
const NOT_GRANTED = "This Google account has not granted access to the requested resource. Reconnect to grant it.";
export const ANOTHER_OWNER = "Someone else's gadget already answers as the Cloudflare OS app in this conversation. " +
  "Only one person's gadgets can answer in a conversation.";

// What the Chat app writes itself.
const HELLO = "Hi, I'm Cloudflare OS. No gadget is connected to this conversation yet. " +
  "To connect one, open a gadget's Connections in Cloudflare OS, add \"Google Chat Bot\", and turn on its hook.";
const NOT_CONNECTED = "No gadget is connected to this conversation yet. " +
  "To connect one, open a gadget's Connections in Cloudflare OS, add \"Google Chat Bot\", and turn on its hook.";
const ADDRESSEE_FOOTER = "Mention me and start your message with one of these.";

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
/** How many times the app has been removed from the conversation while a gadget answered here. */
const APP_GENERATION = "appGeneration";
/** When Google says the app was last removed from the conversation, by the event's `eventTime`, in ms. */
const APP_REMOVED_AT = "appRemovedAt";

/**
 * The gadget a thread's addressed messages last went to, which its bare mentions follow, and when
 * Google says the message that sent the thread to that gadget was written, so that a late event
 * neither routes it back nor follows a gadget named only after it was written.
 */
type Route = { connectionId: string; at: number; messageTime?: number };
const routeKey = (threadName: string) => `route:${threadName}`;
/**
 * When a message the Chat app was sent was queued for a gadget or answered, so that a resend of it
 * is not routed again; or, while the list of gadgets it drew is not yet posted, that list, so
 * that Google's resend posts the same one whatever changed meanwhile.
 */
const seenKey = (messageName: string) => `seen:${messageName}`;
type SeenEntry = number | { at: number; reply: string };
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

/**
 * Whether `sender` may prompt the gadget of `registration`. Any person in the conversation may;
 * a per-connection list of people would be checked here.
 */
function mayAsk(_registration: Registration, sender: ChatUserRaw): boolean {
  return sender.type === "HUMAN";
}

export class ChatHookDriver extends DurableObject<Env> {
  /** Subscription creations in flight, by account, which concurrent enables and renewals join. */
  #subscribing = new SingleFlight();
  #hooks = new HookRegistry<ChatMessageHookTarget, ChatHookMessage, Registration>(
    this.ctx.storage.kv,
    () => {
      logger.warn("dropped a Chat message after repeated delivery failures", { event: "chat.hooks.delivery.dropped" });
    },
    (registration, _capabilities, message) => this.#mayDeliver(registration, message.queuedFor),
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
    if (app) {
      // Not for someone who has left the conversation, nor where the app is gone, as a DM is once
      // the app was removed from it.
      if ((!app.dm || this.ctx.storage.kv.get<boolean>(APP_CHECK_REQUIRED) === true) &&
          !await this.#ownerJoined(registration.spaceName, registration.authority, true)) {
        throw new Error("You are not a member of this conversation.");
      }
      // Another person's gadgets here are dropped first if they have left the conversation.
      await this.appOwner(registration.userObjectId);
      // Not for an account that no longer grants a Chat bot connection, as on turning a hook on
      // again after reconnecting without Chat.
      if (!await this.#grantsApp(registration.userObjectId)) throw new Error(NOT_GRANTED);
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
   * account, a check first drops the incumbent's gadgets if they have left the conversation, or
   * their account was disconnected without reaching this driver or no longer grants a Chat bot
   * connection, so that a conversation is not held by gadgets that can't answer in it. Refuses an
   * account disconnected meanwhile.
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
    if (await this.#account(incumbent.userObjectId).isDisconnected()) {
      await this.forgetAccount(incumbent.userObjectId);
    } else if (!await this.#grantsApp(incumbent.userObjectId)) {
      // Still connected, but reconnected without the Chat bot grant: their gadgets here can't answer.
      this.#dropRegistrations(registrations);
    } else {
      try {
        // Asked afresh, so that another person is never held off by a yes the owner has outlived.
        if (!await this.#ownerJoined(incumbent.spaceName, incumbent.authority, true)) {
          this.#dropRegistrations(registrations);
        }
      } catch (error) {
        // A check overtaken by the incumbent's hooks being turned off has no hook left to answer for.
        if (this.#anyActive(registrations)) throw error;
      }
    }
    requireConnected();
    // Read again, since the incumbent's hooks may have been disabled while the check awaited.
    return this.#hooks.entries().find(([, registration]) => registration.app)?.[1].userObjectId;
  }

  /** Whether the account still grants a Chat bot connection, as it records locally. */
  async #grantsApp(userObjectId: string): Promise<boolean> {
    return (await this.#account(userObjectId).getGrantedResourceUrlPatterns())
      .includes(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern);
  }

  /**
   * Whether a queued message may still be delivered to a Chat bot hook: not once the deployment's
   * Chat app is switched off, nor, for a question, once the app was removed since it was asked or
   * the hook it was queued for is gone, nor once its owner has left the conversation, when their
   * hooks here are dropped, nor, in a DM, while the app removed from it is not found back there. A
   * failed membership check is retried with the delivery.
   */
  async #mayDeliver(registration: Registration, queuedFor?: ChatAppQuestion): Promise<boolean> {
    const { app } = registration;
    if (!app) return true;
    const current = () => chatAppConfigured(this.env) && (queuedFor === undefined ||
      (this.ctx.storage.kv.get<number>(APP_GENERATION) ?? 0) === queuedFor.appGeneration) &&
      this.#hooks.entries().some(([, other]) => other.generation === (queuedFor?.registration ?? registration.generation));
    // Screened before the firing starts, so that a stale question records no observation.
    if (!current()) return false;
    if (app.dm && this.ctx.storage.kv.get<boolean>(APP_CHECK_REQUIRED) !== true) return true;
    const registrations = this.#appRegistrations(registration.authority);
    // Unless the hook was disabled, or enabled again, or the app removed or switched off, while that awaited.
    if (await this.#ownerJoined(registration.spaceName, registration.authority)) return current();
    // A DM's hooks stay, to answer once the app is added back.
    if (!app.dm) this.#dropRegistrations(registrations);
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
  #dropRegistrations(registrations: readonly (readonly [key: string, generation: string | undefined])[]): void {
    const current = new Map(this.#hooks.entries());
    let dropped = false;
    for (const [key, generation] of registrations) {
      const registration = current.get(key);
      if (!registration || registration.generation !== generation) continue;
      this.#hooks.remove(key);
      dropped = true;
    }
    if (dropped) {
      logger.info("dropped the Chat bot hooks of an owner no longer in the conversation", { event: "chat.app.owner.left" });
      this.#forgetAppCheckRequiredIfUnused();
    }
  }

  async unregister(key: string): Promise<void> {
    const registration = this.#hooks.entries().find(([otherKey]) => otherKey === key)?.[1];
    this.#hooks.remove(key);
    if (registration?.app) {
      this.#resetOwnerChecks(registration.authority);
      this.#forgetAppCheckRequiredIfUnused();
    }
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
   * The Chat app was added to this conversation, at `eventTime` as the event reports it. Says
   * hello unless a gadget already answers here, as when the app is added back.
   */
  async greet(space: ChatSpaceRaw, eventTime?: string): Promise<void> {
    if (this.#hooks.entries().some(([, registration]) => registration.app)) return;
    const requestId = eventTime ? await requestIdFor(`hello:${space.name}:${eventTime}`) : undefined;
    await withDeadline(INTERACTION_DEADLINE_MS, signal => this.#say(space.name!, HELLO, { requestId, signal }));
  }

  /**
   * A message that mentions the Chat app, or is sent to it directly, in this conversation: queue it
   * for the one gadget it is addressed to, or tell the asker alone which gadgets answer here. Anyone
   * can add the app to any conversation, so one with nothing connected stores nothing. All it
   * awaits shares one INTERACTION_DEADLINE_MS from its start.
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
    // One answer per message, however often Google sends it.
    const answer = async (text: string) => {
      const requestId = await requestIdFor(`reply:${message.name}`);
      return withDeadline(remaining(deadline),
        signal => this.#say(spaceName, text, { threadName, viewer, requestId, signal }));
    };
    const kv = this.ctx.storage.kv;
    const seen = seenKey(message.name!);
    // Sent again after it was queued for a gadget, whom the thread's route may no longer name,
    // and which may no longer be enabled, or after it was answered: its first handling stands.
    const handled = kv.get<SeenEntry>(seen);
    if (typeof handled === "number") return this.#wakeForQueue();
    const messageTime = Date.parse(message.createTime ?? "");
    // A message written before the app was last removed, which Google sends late, is not asked of
    // the gadgets answering since it was added back, nor answered with a list drawn before; checked
    // again after the owner check awaits.
    const askedBeforeRemoval = () => {
      const removedAt = kv.get<number>(APP_REMOVED_AT);
      return removedAt !== undefined && Number.isFinite(messageTime) && messageTime <= removedAt;
    };
    if (askedBeforeRemoval()) return;
    // Answered only once Google takes the reply: one it refused fails the event, and its resend
    // posts the same reply under the same request ID, whatever changed here meanwhile, so that one
    // which did post is not posted twice. Once posted, a resend is not routed.
    const clarify = async ({ at, reply }: { at: number; reply: string }) => {
      if (await answer(reply) === undefined) throw new Error("Couldn't post the list of gadgets in this conversation.");
      this.ctx.storage.transactionSync(() => this.#markSeen(message.name!, at));
    };
    if (handled) return clarify(handled);
    const apps = this.#hooks.entries().filter(([, registration]) => registration.app);
    if (apps.length === 0) {
      await answer(NOT_CONNECTED);
      return;
    }
    const askable = apps.filter(([, registration]) => mayAsk(registration, user));
    if (askable.length === 0) return;
    // Every gadget here is one person's (see #admitApp()), who must still be in the conversation;
    // a DM with the app is theirs (see GoogleChatGatekeeperImpl's #requireAppSpace()).
    const owner = askable[0][1].authority;
    // A DM with the app is checked only once the app has been removed from it, until found back.
    if (!dm || kv.get<boolean>(APP_CHECK_REQUIRED) === true) {
      let registrations = this.#appRegistrations(owner);
      let joined: boolean;
      try {
        joined = this.#ownerAsked(owner, user.name, messageTime) || await this.#ownerJoined(spaceName, owner);
      } catch (error) {
        // Overtaken by another of the owner's hooks here changing, or the app's removal, a check
        // is asked once more while a hook it was for still answers; one turned off and on, never.
        if (!(error instanceof Error && error.message === MEMBERSHIP_CHECK_RESET) || !this.#anyActive(registrations)) {
          throw error;
        }
        registrations = this.#appRegistrations(owner);
        joined = await this.#ownerJoined(spaceName, owner);
      }
      // Read again, since the message may have been sent again while the owner check awaited.
      if (kv.get(seen) !== undefined) return this.#wakeForQueue();
      if (!joined) {
        // A DM's hooks stay, to answer once the app is added back.
        if (dm) return;
        this.#dropRegistrations(registrations);
        // A hook enabled again while the check awaited answers here, so it is not true that nothing
        // is connected; this message, asked of the hooks found gone, goes unanswered.
        if (this.#hooks.entries().some(([, registration]) => registration.app)) return;
        await answer(NOT_CONNECTED);
        return;
      }
    }
    // Read again, since hooks may have been enabled or disabled while the owner check awaited.
    // Nothing awaits from here to the queueing.
    const candidates = this.#hooks.entries().flatMap(([key, registration]) =>
      registration.app && registration.authority === owner && mayAsk(registration, user)
        ? [{ key, generation: registration.generation!, ...registration.app }] : []);
    if (candidates.length === 0 || askedBeforeRemoval()) return;
    // A question Google sends late goes to the gadget it names, but neither follows nor sets a route
    // a later-written message in its thread set; where one gadget is left, a route naming another
    // still keeps the question from going to it.
    const existing = threadName === undefined ? undefined : kv.get<Route>(routeKey(threadName));
    const routedLater = existing?.messageTime !== undefined && messageTime < existing.messageTime;
    const addressee = resolveAddressee(message.argumentText ?? message.text ?? "", candidates,
      routedLater && candidates.length > 1 ? undefined : existing?.connectionId);
    if (addressee.kind !== "to") {
      const header = addressee.kind === "help" ? "Gadgets in this conversation:" : "Which gadget is this for?";
      const pending = { at: Date.now(), reply: addresseeList(header, candidates, ADDRESSEE_FOOTER) };
      this.ctx.storage.transactionSync(() => this.#markSeen(message.name!, pending.at, pending.reply));
      await this.#wakeBy(pending.at + SEEN_TTL_MS);
      return clarify(pending);
    }
    const now = Date.now();
    const { key, connectionId, generation } = addressee.target;
    this.ctx.storage.transactionSync(() => {
      this.#markSeen(message.name!, now);
      if (threadName !== undefined && !routedLater) {
        // A bare follow-up the thread's gadget keeps leaves when the thread went to it, so that an
        // earlier one Google sends late still follows it; naming the gadget again routes it afresh.
        const routedAt = !addressee.bySlug && existing?.connectionId === connectionId
          ? existing.messageTime ?? messageTime : messageTime;
        kv.put<Route>(routeKey(threadName),
          { connectionId, at: now, ...(Number.isFinite(routedAt) ? { messageTime: routedAt } : {}) });
      }
      // A conversation without threads delivers no thread, so that the gadget answers in it.
      this.#hooks.enqueue(key, message.name!, {
        ...message, ...(threadName === undefined ? { thread: undefined } : {}),
        prompt: addressee.prompt,
        queuedFor: { appGeneration: kv.get<number>(APP_GENERATION) ?? 0, registration: generation },
      }, now);
    });
    await this.#wakeBy(now);
  }

  #markSeen(messageName: string, at: number, reply?: string): void {
    this.ctx.storage.kv.put<SeenEntry>(seenKey(messageName), reply === undefined ? at : { at, reply });
    this.ctx.storage.kv.put(seenAtKey(at, messageName), true);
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
   * meanwhile joins it rather than an older one.
   */
  async #ownerJoined(spaceName: string, authority: string, fresh = false): Promise<boolean> {
    if (!fresh && (this.#ownersJoined.get(authority) ?? 0) > Date.now()) return true;
    // A check begun OWNER_CHECK_TTL_MS ago could say yes only of a time no longer trusted.
    if (fresh || (this.#ownerProbes.pending(authority) &&
        Date.now() - (this.#ownerProbeStartedAt.get(authority) ?? 0) >= OWNER_CHECK_TTL_MS)) {
      this.#ownerProbes.forget(authority);
    }
    return this.#ownerProbes.run(authority, () => this.#probeOwner(spaceName, authority));
  }

  /**
   * Ask Google whether `authority` is in the conversation. A yes that arrives once it is no longer
   * trusted, or an answer to a check begun before their hooks here changed or the app was removed,
   * throws, to be asked again, rather than saying yes or, wrongly, no.
   */
  async #probeOwner(spaceName: string, authority: string): Promise<boolean> {
    const seq = (this.#ownerProbeSeq.get(authority) ?? 0) + 1;
    this.#ownerProbeSeq.set(authority, seq);
    // A yes is trusted from when it was asked for, so a slow answer is trusted for no longer.
    const startedAt = Date.now();
    const expiresAt = startedAt + OWNER_CHECK_TTL_MS;
    this.#ownerProbeStartedAt.set(authority, startedAt);
    const joined = await this.#appApi().isJoinedMember(spaceName, authority);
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
   * The app was removed from the conversation, at `eventTime` as the event reports it: trust no
   * earlier answer that its gadgets' owner is in it, nor, until a check finds the app back, the
   * owner's own question, nor a DM's delivery, nor deliver any question asked before. Their hooks
   * stay, to answer again once the app is added back. Stores nothing where no gadget answers, and
   * changes nothing for a removal Google sends again, or one no later than the last it sent.
   */
  async appRemoved(eventTime?: string): Promise<void> {
    const apps = this.#hooks.entries().filter(([, registration]) => registration.app);
    if (apps.length === 0) return;
    const kv = this.ctx.storage.kv;
    const removedAt = Date.parse(eventTime ?? "");
    if (Number.isFinite(removedAt)) {
      if (removedAt <= (kv.get<number>(APP_REMOVED_AT) ?? -Infinity)) return;
      kv.put(APP_REMOVED_AT, removedAt);
    }
    for (const [, registration] of apps) this.#resetOwnerChecks(registration.authority);
    kv.put(APP_CHECK_REQUIRED, true);
    kv.put(APP_GENERATION, (kv.get<number>(APP_GENERATION) ?? 0) + 1);
  }

  /**
   * Whether a Chat bot question may still be handed to its gadget once the firing is authorized,
   * asked again as before it started (see #mayDeliver()): its owner's membership is checked afresh
   * if the yes they had expired meanwhile, and a failed check fails the delivery, to be retried.
   */
  async isQuestionCurrent(queuedFor: ChatAppQuestion): Promise<boolean> {
    const registration = this.#hooks.entries().find(([, current]) => current.generation === queuedFor.registration)?.[1];
    return registration !== undefined && await this.#mayDeliver(registration, queuedFor);
  }

  /**
   * The driver's one alarm, which #wakeBy() and #reschedule() set for the earliest time any of
   * these is due:
   * - delivering each queued message whose (re)try time has come, with backoff on failure;
   * - forgetting finished messages once the 24-hour dedupe window has passed;
   * - renewing each subscription some hook still uses, retrying soon if renewal fails;
   * - dropping expired subscriptions no hook uses any more;
   * - forgetting which messages to the Chat app were routed once SEEN_TTL_MS has passed.
   */
  async alarm(): Promise<void> {
    await this.#trackAccounts();
    const now = Date.now();
    await this.#hooks.run(now);
    // Read in full before deleting; a run that hits the limit leaves the rest due at once.
    const expired = [...this.ctx.storage.kv.list<true>({
      prefix: SEEN_AT, end: seenAtKey(now - SEEN_TTL_MS + 1, ""), limit: MAX_SEEN_FORGOTTEN_PER_RUN,
    })];
    for (const [entry] of expired) {
      const key = seenKey(entry.slice(SEEN_AT.length + TIME_DIGITS + 1));
      // A resend routed again after its row expired filed a new row, under a later time.
      const row = this.ctx.storage.kv.get<SeenEntry>(key);
      if ((typeof row === "number" ? row : row?.at) === seenAtTime(entry)) this.ctx.storage.kv.delete(key);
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
    const times: number[] = [];
    const queueDue = this.#hooks.nextDue();
    if (queueDue !== undefined) times.push(queueDue);
    const authorities = new Set(this.#hooks.entries()
      .filter(([, registration]) => !registration.app).map(([, registration]) => registration.authority));
    for (const [key, subscription] of this.ctx.storage.kv.list<Subscription>({ prefix: "sub:" })) {
      times.push(authorities.has(key.slice("sub:".length)) ? subscription.renewAt : subscription.expireTime);
    }
    for (const [entry] of this.ctx.storage.kv.list<true>({ prefix: SEEN_AT, limit: 1 })) {
      times.push(seenAtTime(entry) + SEEN_TTL_MS);
    }
    if (times.length > 0) await this.ctx.storage.setAlarm(Math.min(...times));
  }

  #appApi(signal?: AbortSignal): ChatApi {
    return new ChatApi(chatAppTokens(this.env, signal), signal);
  }

  /**
   * Post as the Chat app, to `viewer` alone when set, and answer with the message's name. Never
   * throws, since a failed event is sent again, which would repeat whatever was said; `requestId`
   * makes Google answer a repeat with the message the first attempt posted. `signal` gives up.
   */
  async #say(spaceName: string, text: string, to: {
    threadName?: string; viewer?: string; requestId?: string; signal?: AbortSignal;
  } = {}): Promise<string | undefined> {
    try {
      const posted = await this.#appApi(to.signal).createRawMessage(spaceName, {
        text, threadName: to.threadName, privateMessageViewer: to.viewer, markupSyntax: "MARKUP_SYNTAX_CHAT",
      }, { requestId: to.requestId });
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
