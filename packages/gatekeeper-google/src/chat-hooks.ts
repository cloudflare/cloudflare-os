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

import { DurableObject, RpcTarget, WorkerEntrypoint, type RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { HookRegistry, type HookCapabilities, type HookDelivery } from "@gadgets/gatekeeper-kit/hook-registry";
import { SingleFlight } from "@gadgets/gatekeeper-kit/single-flight";
import type { HookController, HookInitiator, HookTargetMetadata } from "@gadgets/workshop-shared/gatekeeper";
import { fetchWithAuthRetry, type AccessTokenProvider } from "./auth-retry";
import {
  ChatApi, ChatApiError, chatApiFailure, spaceSupportsThreads, type ChatMessageRaw, type ChatSpaceRaw, type ChatUserRaw,
} from "./chat-api";
import { INTERACTION_DEADLINE_MS, chatAppTokens, remaining, withDeadline, type ChatAppEnv } from "./chat-app";
import type { ChatMessageHook } from "./chat-types";
import { obsContext } from "./observability";
import type { PushHooksEnv } from "./pubsub-push";

const logger = obsContext.createLogger({ component: "gatekeeper.google.chat-hooks", vendorId: "google" });

type Env = Cloudflare.Env & PushHooksEnv & ChatAppEnv;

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

type Registration = Omit<ChatHookProps, "key" | "delivery">;
type Capabilities = HookCapabilities<ChatMessageHookTarget, ChatHookMessage>;
type Subscription = { name: string; expireTime: number; renewAt: number };

const subscriptionKey = (authority: string) => `sub:${authority}`;
/** When the account last confirmed it knows this driver holds hooks of its (see UserAccount.trackHookDriver()). */
const trackedKey = (userObjectId: string) => `tracked:${userObjectId}`;
/** Set when a disconnected account's hooks are dropped, so that an enable it was making is refused. */
const forgottenKey = (userObjectId: string) => `forgotten:${userObjectId}`;

const DISCONNECTED = "This Google account has been disconnected.";

// What the Chat app writes itself.
const HELLO = "Hi, I'm Cloudflare OS. No gadget is connected to this conversation yet. " +
  "To connect one, open a gadget's Connections in Cloudflare OS, add \"Google Chat Bot\", and turn on its hook.";
const NOT_CONNECTED = "No gadget is connected to this conversation yet. " +
  "To connect one, open a gadget's Connections in Cloudflare OS, add \"Google Chat Bot\", and turn on its hook.";

export class ChatHookDriver extends DurableObject<Env> {
  /** Subscription creations in flight, by account, which concurrent enables and renewals join. */
  #subscribing = new SingleFlight();
  #hooks = new HookRegistry<ChatMessageHookTarget, ChatHookMessage, Registration>(this.ctx.storage.kv, () => {
    logger.warn("dropped a Chat message after repeated delivery failures", { event: "chat.hooks.delivery.dropped" });
  });

  async register(key: string, registration: Registration, capabilities: Capabilities): Promise<void> {
    await this.#track(registration.userObjectId, registration.spaceName);
    const subscription = this.ctx.storage.kv.get<Subscription>(subscriptionKey(registration.authority));
    if (!subscription || subscription.expireTime <= Date.now()) {
      await this.#subscribe(registration);
      // Disconnected meanwhile, when its hooks were dropped.
      if (this.ctx.storage.kv.get(forgottenKey(registration.userObjectId)) !== undefined) throw new Error(DISCONNECTED);
    }
    // Nothing from here to the registration awaits, so neither a disconnect nor the alarm, which
    // drops an expired subscription no hook uses, can come between the subscription and it.
    this.ctx.storage.transactionSync(() => this.#hooks.set(key, registration, capabilities));
    // A reused subscription's renewal may have come due while no hook used it.
    await this.#reschedule();
  }

  async unregister(key: string): Promise<void> {
    this.#hooks.remove(key);
  }

  /**
   * Drop the hooks of an account being disconnected (see UserAccount.revoke()). A subscription no
   * hook uses then lapses, as on disabling.
   */
  async forgetAccount(userObjectId: string): Promise<void> {
    this.ctx.storage.kv.put(forgottenKey(userObjectId), Date.now());
    for (const [key, registration] of this.#hooks.entries()) {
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
      if (registration.authority !== authority) continue;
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

  /** The Chat app was added to this conversation, at `eventTime` as the event reports it. */
  async greet(space: ChatSpaceRaw, eventTime?: string): Promise<void> {
    const requestId = eventTime ? await requestIdFor(`hello:${space.name}:${eventTime}`) : undefined;
    await withDeadline(INTERACTION_DEADLINE_MS, signal => this.#say(space.name!, HELLO, { requestId, signal }));
  }

  /**
   * A message that mentions the Chat app, or is sent to it directly, in this conversation. Anyone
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
    const dm = space.spaceType === "DIRECT_MESSAGE";
    const threadName = spaceSupportsThreads(space) ? message.thread?.name : undefined;
    const viewer = dm ? undefined : user.name;
    const requestId = await requestIdFor(`reply:${message.name}`);
    await withDeadline(remaining(deadline),
      signal => this.#say(space.name!, NOT_CONNECTED, { threadName, viewer, requestId, signal }));
  }

  /**
   * The driver's one alarm, which #wakeBy() and #reschedule() set for the earliest time any of
   * these is due:
   * - delivering each queued message whose (re)try time has come, with backoff on failure;
   * - forgetting finished messages once the 24-hour dedupe window has passed;
   * - renewing each subscription some hook still uses, retrying soon if renewal fails;
   * - dropping expired subscriptions no hook uses any more.
   */
  async alarm(): Promise<void> {
    await this.#trackAccounts();
    const now = Date.now();
    await this.#hooks.run(now);
    // Listed up front: a request handled while a renewal awaits may list too, which would
    // invalidate a live iterator. Each is read again in its turn, as an enable handled meanwhile
    // may have subscribed again, or come to use it.
    const keys = [...this.ctx.storage.kv.list<Subscription>({ prefix: "sub:" })].map(([key]) => key);
    for (const key of keys) {
      const subscription = this.ctx.storage.kv.get<Subscription>(key);
      if (!subscription) continue;
      const authority = key.slice("sub:".length);
      const registration = this.#hooks.entries().find(([, candidate]) => candidate.authority === authority)?.[1];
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
    const authorities = new Set(this.#hooks.entries().map(([, registration]) => registration.authority));
    for (const [key, subscription] of this.ctx.storage.kv.list<Subscription>({ prefix: "sub:" })) {
      times.push(authorities.has(key.slice("sub:".length)) ? subscription.renewAt : subscription.expireTime);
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
      const posted = await this.#appApi(to.signal).createRawMessage(spaceName,
        { text, threadName: to.threadName, privateMessageViewer: to.viewer }, { requestId: to.requestId });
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
