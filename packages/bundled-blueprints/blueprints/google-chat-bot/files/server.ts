// The bot's Durable Object: it answers what Google Chat delivers, keeps the settings and a log of
// what happened, and tells open UIs about changes.
//
// A message reaches it as ChatBotHook.receiveMessage(), called by the hook setupHook() registers.
// The Workshop retries a delivery that throws and may deliver a message twice, so a message counts
// as handled only once it was answered, or ignored on purpose.

import { DurableObject, RpcTarget, restore } from "cloudflare:workers";
import {
  buildRelevancePrompt,
  buildSystemPrompt,
  buildUserPrompt,
  cooldownActive,
  cut,
  defaultConfig,
  evaluateOverheard,
  excerpt,
  formatReply,
  LIMITS,
  normalizeConfigPatch,
  parseRelevanceDecision,
  sliceActivityPage,
  type ModelPrompt,
  type Reply,
  type ThreadMessage,
} from "./lib/bot.ts";
import type {
  ActivityEntry,
  ActivityFilter,
  ActivityPage,
  BotConfig,
  BotConfigPatch,
  CardOptions,
  DecisionStep,
  GadgetState,
  GadgetSubscriber,
  PreviewInput,
  PreviewResult,
  SpaceSummary,
} from "./lib/protocol.ts";

/* ---- What the bot uses of its bindings ---- */

type ChatMessageInfo = {
  id: string;
  spaceId: string;
  threadId?: string;
  createdAt?: Date;
  sender?: { name?: string; type: "human" | "app" };
  text: string;
  /** Set when the message was addressed to the bot. */
  prompt?: string;
  isReply: boolean;
  /** What an app's message, such as one of the bot's own replies, says: its `text` is empty. */
  cards: Array<{ text: string }>;
  /** Set while a reply of the bot's waits for approval: nobody in the chat has seen it. */
  pending?: boolean;
};
type ChatMessage = { reply(text: string, options?: CardOptions): Promise<unknown> };
type Cursor<T> = { next(): Promise<T[] | null> };
type ChatThread = { listMessages(options: { order: "newestFirst"; before?: Date }): Promise<Cursor<{ info: ChatMessageInfo }>> };
type ChatConversation = {
  getThread(id: string): Promise<{ thread: ChatThread }>;
  post(text: string, options?: CardOptions): Promise<unknown>;
};
export type ChatDelivery = { info: ChatMessageInfo; message: ChatMessage; conversation: ChatConversation };

/** The bot that the connection is: another `connectionId` is another connection, with a hook of its own. */
type ChatBotInfo = { connectionId: string; appName: string; botName: string; slug?: string; listenAll?: boolean };
type ChatSpace = {
  getMetadata(): Promise<Pick<SpaceSummary, "id" | "type" | "url" | "memberCount"> & { name?: string; bot?: ChatBotInfo }>;
  subscribeNewMessages(hook: unknown): Promise<void>;
};
/** What the gadget is connected to. Either is missing until the user connects it. */
export type GadgetEnv = {
  GOOGLE_CHAT_BOT?: ChatSpace;
  LLM?: { run(options: { prompt: string; systemPrompt?: string }): Promise<string> };
};

/* ---- State ---- */

const MAX_ACTIVITY = 100;
const MAX_SEEN = 500;
/** How many times a thread's cursor is asked for more, as a batch may come back empty. */
const MAX_THREAD_BATCHES = 5;
/** Bounds a stalled model call so one delivery cannot block a room's hook batch. */
const MODEL_TIMEOUT_MS = 45_000;
/** Bounds the optional thread-history read so a stalled Google API call cannot block delivery. */
const THREAD_READ_TIMEOUT_MS = 10_000;
/** Bounds asking Google which conversation is connected, which everything that arrives meanwhile waits for. */
const SPACE_VERIFY_TIMEOUT_MS = 10_000;

// Another conversation or connection may be put in place of this one for a while, as by a draft that
// is tried and discarded. So what belongs to either is stored under a key of its own, and is there
// again when it comes back. Only the settings are stored whatever is connected, under `config`.
// Nothing stored says which conversation is connected: only #verifySpace() does.

/** What belongs to one conversation, stored under `room:<its id>`. */
type Room = {
  /** Its Team notes. */
  knowledge: string;
  /** Newest first. */
  activity: ActivityEntry[];
  /** When the bot last replied unprompted, oldest first. */
  replyTimestamps: number[];
  /** The ids of handled messages, oldest first. */
  seenIds: string[];
};

/** What setupHook() registered with one connection, stored under `hook:<its id>`. */
type Registration = {
  /** Given back to [restore]() for each delivery: only those with this id count. */
  id: string;
  /** Null until subscribeNewMessages() has finished, or a delivery shows that it did. */
  registeredAt: number | null;
  lastDeliveryAt: number | null;
};

/** What #save() stores. `room` and `hook` are of the current conversation and connection, which have to be known. */
type Changes = { config?: BotConfig; room?: Partial<Room>; hook?: Registration };

const emptyRoom = (): Room => ({ knowledge: "", activity: [], replyTimestamps: [], seenIds: [] });

type SubscriberStub = GadgetSubscriber & Disposable & { dup(): SubscriberStub };

type Decision = { reply: boolean; reason: string; steps: DecisionStep[] };

/** Releases an RPC result, and with it the stubs it holds. */
const release = (result: unknown): void => (result as Partial<Disposable> | null | undefined)?.[Symbol.dispose]?.();

class TimeoutError extends Error {}

/** Waits for `call`, but throws a TimeoutError saying `message` after `ms`. How it ends after that is ignored. */
async function raceTimeout<T>(call: Promise<T>, ms: number, message: string): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new TimeoutError(message)), ms);
  try {
    return await Promise.race([call, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/* ---- The gadget ---- */

export class Gadget extends DurableObject<GadgetEnv> {
  /** The settings as stored. Their `knowledge` is only what was written while nothing was connected: a new conversation shows it, and the first one stored takes it. */
  #config: BotConfig;
  /** The connected conversation, once read. It is never another one later: connecting another restarts the gadget, which ends what is running and forgets this. */
  #space: SpaceSummary | null = null;
  /** What is stored of that conversation and connection. Both are empty until #space is known. */
  #room = emptyRoom();
  #hook: Registration | null = null;
  /** Whether #room is stored: until it is, its notes are those of #config, which another conversation may still take. */
  #roomStored = false;
  /** Grows by one with every change to the log in #room, from 0 at each start. */
  #activityRevision = 0;
  readonly #inFlight = new Map<string, Promise<void>>();
  /** The ids of messages being worked on. Pausing the bot marks them as seen, so that no retry after a failed send or a restart is answered once it is resumed. */
  readonly #preQueue = new Set<string>();
  readonly #subscribers = new Set<SubscriberStub>();
  /** Unprompted replies being written, which count towards the limit before they are posted. */
  #pendingReplies = 0;
  /** Bumped each time the bot is paused, so replies already being written are dropped even if resumed. */
  #pauseEpoch = 0;
  #registering: Promise<void> | undefined;
  #verifying: Promise<void> | undefined;

  // Never registers the hook: the constructor also runs when a delivery wakes the gadget.
  constructor(ctx: DurableObjectState, env: GadgetEnv) {
    super(ctx, env);
    this.#config = ctx.storage.kv.get<BotConfig>("config") ?? defaultConfig();
  }

  /** Recreates the hook's target for each delivery, from what setupHook() gave ctx.restore(). */
  async [restore](params: unknown): Promise<ChatBotHook> {
    const { type, registrationId } = (params ?? {}) as { type?: unknown; registrationId?: unknown };
    if (type === "chat-hook") return new ChatBotHook((delivery) => this.#handleIncoming(String(registrationId), delivery));
    throw new TypeError(`Unknown restore type: ${String(type)}`);
  }

  /** The state as known so far: `setup.space` is null, and nothing of a conversation is told, until Google has said which is connected. */
  async getState(): Promise<GadgetState> {
    return this.#snapshot();
  }

  /**
   * Changes settings, and returns them as stored. Refuses team notes unless `expectedSpaceId` is the
   * conversation connected, or null and none is; undefined skips that check. Refuses any while Google
   * cannot say which is connected. Changes nothing if `expectedInstructions` is given, and the
   * instructions are others by now.
   */
  async updateConfig(patch: BotConfigPatch, expectedSpaceId?: string | null, expectedInstructions?: string): Promise<BotConfig> {
    const bound = !!this.env.GOOGLE_CHAT_BOT;
    const hasNotes = typeof patch.knowledge === "string";
    if (hasNotes) {
      if (bound && expectedSpaceId === null) throw new Error("Connected conversation changed; review Team notes before saving.");
      if (bound) await this.#verifySpace();
      if (expectedSpaceId !== undefined && expectedSpaceId !== (this.#space?.id ?? null)) {
        throw new Error("Connected conversation changed; review Team notes before saving.");
      }
    }
    const current = this.#settings;
    if (expectedInstructions !== undefined && expectedInstructions !== current.instructions) return current;
    const config = normalizeConfigPatch(current, patch);
    const pausing = config.paused && !current.paused;
    const changes: Changes = { config: bound ? { ...config, knowledge: this.#config.knowledge } : config };
    if (this.#space) {
      // Notes saved unchanged count too: they may be ones this conversation only shows so far.
      if (hasNotes) changes.room = { knowledge: config.knowledge };
      // Dropped for good, in the same write: a retry could come after the bot is resumed or restarted.
      if (pausing && this.#preQueue.size > 0) {
        changes.room = { ...changes.room, seenIds: [...new Set([...this.#room.seenIds, ...this.#preQueue])].slice(-MAX_SEEN) };
      }
    }
    this.#save(changes);
    if (pausing) this.#pauseEpoch++;
    return config;
  }

  /**
   * Registers the bot with its Google Chat connection. The hook starts disabled: nothing arrives
   * until the user turns it on in Automations. One registered again on the same connection shares
   * the first one's id, so the bot answers through either while the user switches over.
   */
  setupHook(): Promise<void> {
    return (this.#registering ??= this.#registerHook().finally(() => (this.#registering = undefined)));
  }

  /** Registers the bot as setupHook() does, unless it is registered: every page that opens may ask. */
  async ensureHook(): Promise<void> {
    await this.#verifySpace();
    if (!this.#hook?.registeredAt) await this.setupHook();
  }

  async #registerHook(): Promise<void> {
    await this.#verifySpace();
    const id = this.#hook?.id ?? crypto.randomUUID();
    const reRegistering = this.#hook?.registeredAt != null;
    // Saved before subscribing so a restart after subscribeNewMessages() still accepts that hook and reuses its id.
    if (!this.#hook) this.#save({ hook: { id, registeredAt: null, lastDeliveryAt: null } });
    const target: unknown = await this.ctx.restore({ type: "chat-hook", registrationId: id });
    try {
      await this.#chat().subscribeNewMessages(target);
    } finally {
      release(target);
    }
    // A delivery meanwhile, through a hook of an attempt cut short, has completed the registration: a later time would make it look older than the hook.
    if (reRegistering || this.#hook?.registeredAt === null) {
      this.#save({ hook: { id, registeredAt: Date.now(), lastDeliveryAt: this.#hook?.lastDeliveryAt ?? null } });
    }
  }

  /** Reads the conversation's details again. */
  async refreshSpaceMetadata(): Promise<void> {
    await this.#readSpace();
  }

  /** Has Google say which conversation is connected, once while the gadget runs. */
  async #verifySpace(): Promise<void> {
    if (this.#space) return;
    try {
      await (this.#verifying ??= this.#readSpace().finally(() => (this.#verifying = undefined)));
    } catch (error) {
      // refreshSpaceMetadata() may have read it while this failed.
      if (!this.#space) throw error;
    }
  }

  /** Asks Google for the connected conversation, and takes up what is stored of it and of the connection. Stores nothing, as a draft that is discarded may be asking. */
  async #readSpace(): Promise<void> {
    const { id, name, type, url, memberCount, bot } = await raceTimeout(this.#chat().getMetadata(), SPACE_VERIFY_TIMEOUT_MS, "Timed out checking connected conversation");
    if (!bot) throw new Error("Connect a Google Chat Bot to this gadget");
    const unnamed = { space: "Google Chat space", groupChat: "Group chat", directMessage: "Direct message" }[type];
    // No wait from here on, so that of two looks that overlap, the second finds the conversation
    // known and leaves what has changed since alone.
    if (!this.#space) {
      const { kv } = this.ctx.storage;
      const room = kv.get<Room>(`room:${id}`);
      this.#roomStored = room !== undefined;
      this.#room = room ?? { ...emptyRoom(), knowledge: this.#config.knowledge };
      this.#hook = kv.get<Registration>(`hook:${bot.connectionId}`) ?? null;
      this.#activityRevision++;
    }
    this.#space = { id, name: name || unnamed, type, url, memberCount, ...bot };
    this.#broadcast();
  }

  /** What the bot would do with a message, paused or not, using the saved settings. Posts nothing in Google Chat. */
  async testMessage(input: PreviewInput): Promise<PreviewResult> {
    // For its team notes, which are left out if Google cannot say whose to use.
    if (this.env.GOOGLE_CHAT_BOT) await this.#verifySpace().catch(() => {});
    const config = this.#settings;
    const started = Date.now();
    const text = input.text.trim();
    const isReply = input.inThread;
    const decisionSteps: DecisionStep[] = [];
    if (config.paused) decisionSteps.push({ label: "Bot is paused in Google Chat (preview still runs)", passed: "info" });
    const result: PreviewResult = { outcome: "ignored", reason: "", replyText: "", cardOptions: {}, latencyMs: 0, decisionSteps };
    try {
      const { reply, reason, steps } = await this.#decide(config, { text, isReply, addressed: input.mode === "mention" });
      result.reason = reason;
      decisionSteps.push(...steps);
      if (reply) {
        const thread: ThreadMessage[] = [];
        const earlier = isReply && input.threadContext?.trim();
        if (earlier && config.includeThreadContext) {
          thread.push({ sender: "Teammate", text: cut(earlier, LIMITS.threadContext) });
          decisionSteps.push({ label: "Included earlier thread message", passed: true });
        } else if (earlier) decisionSteps.push({ label: "Thread context is off in Studio", passed: false });
        const answer = await this.#write(config, { sender: "You", isReply }, text, thread);
        result.outcome = "replied";
        result.replyText = answer.text;
        result.cardOptions = answer.options;
      }
    } catch (error) {
      result.outcome = "error";
      result.reason = (error as Error).message;
    }
    result.latencyMs = Date.now() - started;
    return result;
  }

  /** A page of the connected conversation's log, which is empty while Google cannot say which that is. */
  async getActivityPage(page?: number, pageSize?: number, filter?: ActivityFilter): Promise<ActivityPage> {
    if (this.env.GOOGLE_CHAT_BOT) await this.#verifySpace().catch(() => {});
    return sliceActivityPage(this.#room.activity, page, pageSize, filter);
  }

  async clearActivity(expectedSpaceId?: string | null): Promise<void> {
    if (this.env.GOOGLE_CHAT_BOT) await this.#verifySpace();
    if (expectedSpaceId !== undefined && expectedSpaceId !== (this.#space?.id ?? null)) {
      throw new Error("Connected conversation changed; review the log before clearing.");
    }
    if (this.#room.activity.length > 0) this.#save({ room: { activity: [] } });
  }

  /** Calls `subscriber.stateChanged()` now and on every change, until the lease it returns is disposed. */
  async subscribe(subscriber: GadgetSubscriber): Promise<Lease> {
    // The stub a call delivers lasts only as long as the call.
    const stub = (subscriber as SubscriberStub).dup();
    this.#subscribers.add(stub);
    this.#push(stub, this.#snapshot());
    // The page opens without waiting to hear which conversation is connected, or whether Google says.
    if (this.env.GOOGLE_CHAT_BOT) this.#verifySpace().catch(() => console.warn("Could not check which conversation is connected"));
    return new Lease(() => this.#unsubscribe(stub));
  }

  /**
   * Handles one delivered message, once: a duplicate waits for the first, and a failure is thrown
   * for a retry. Private, so that nobody using the gadget can pass off a message as Google Chat's.
   */
  async #handleIncoming(registrationId: string, delivery: ChatDelivery): Promise<void> {
    const { id } = delivery.info;
    // Before any wait: a message that arrives while paused stays unanswered, though the bot is resumed meanwhile.
    const { paused } = this.#config;
    const pauseEpoch = this.#pauseEpoch;
    /** Whether the bot is paused, or was at any time since the message arrived. */
    const wasPaused = () => paused || this.#config.paused || this.#pauseEpoch !== pauseEpoch;
    if (!this.env.GOOGLE_CHAT_BOT) return;
    // A hook outlives its connection: one of another connection than the current one must not be
    // answered. While Google cannot say which that is, the delivery fails, for a retry.
    try {
      await this.#verifySpace();
    } catch {
      // A retry could come after the bot is resumed, and be answered.
      if (wasPaused()) return;
      throw new Error("Could not check which conversation is connected");
    }
    const hook = this.#hook;
    if (!hook || registrationId !== hook.id) return;
    // Any delivery shows that the hook is on, whatever comes of the message.
    const now = Date.now();
    this.#save({ hook: { ...hook, registeredAt: hook.registeredAt ?? now, lastDeliveryAt: now } });

    if (this.#room.seenIds.includes(id)) return;
    let running = this.#inFlight.get(id);
    if (!running) {
      running = this.#handle(delivery, wasPaused).finally(() => this.#inFlight.delete(id));
      this.#inFlight.set(id, running);
    }
    return running;
  }

  async #handle({ info, message, conversation }: ChatDelivery, wasPaused: () => boolean): Promise<void> {
    const config = this.#settings;
    const addressed = info.prompt !== undefined;
    const text = (info.prompt ?? info.text).trim();
    const sender = info.sender?.name ?? "Someone";
    const entry = { sender, addressed, inThread: info.isReply, prompt: excerpt(text, LIMITS.loggedPrompt), promptClipped: text.length > LIMITS.loggedPrompt };
    // Handled, so that it is not answered later either.
    const ignore = (reason: string) => this.#finish(info.id, this.#logged(info.id, { ...entry, outcome: "ignored", reason }));
    if (wasPaused()) return ignore("Bot is paused");
    let reserved = false;
    this.#preQueue.add(info.id);
    try {
      let outcome: { answer: Reply; reason: string } | { ignore: string };
      // Only what comes before the reply is queued: once it is, a failure is never logged as ignored.
      // Nor is anything stored in here, as failing to is no reason to ignore the message.
      try {
        const { reply, reason } = await this.#decide(config, { text, isReply: info.isReply, addressed });
        if (!reply) outcome = { ignore: reason };
        // Checked again, with no wait before the reservation: other messages may have been answered
        // during the AI check.
        else if (!addressed && cooldownActive(config.listening, this.#recentReplies(), Date.now())) outcome = { ignore: "Cooldown active" };
        else {
          if (!addressed) {
            reserved = true;
            this.#pendingReplies++;
          }
          const thread = config.includeThreadContext && info.isReply ? await this.#readThread(conversation, info, config.maxThreadMessages) : [];
          // Reading may have taken a while, and there is no use in asking the model for a reply that is dropped.
          if (wasPaused()) outcome = { ignore: "Bot is paused" };
          else outcome = { answer: await this.#write(config, { sender, isReply: info.isReply }, text, thread), reason };
        }
      } catch (error) {
        if (!wasPaused()) throw error;
        // A retry could come after the bot is resumed, and be answered.
        outcome = { ignore: "Bot is paused" };
      }
      if ("ignore" in outcome) return ignore(outcome.ignore);
      if (wasPaused()) return ignore("Bot is paused");
      // The conversation is about to be told of its notes, so they are its own even if nothing can be stored afterwards.
      if (this.#config.knowledge && !this.#roomStored) this.#save({ room: {} });
      const { text: replyText, options } = outcome.answer;
      try {
        release(info.threadId ? await message.reply(replyText, options) : await conversation.post(replyText, options));
      } catch {
        const reason = "Could not queue Google Chat reply";
        // A retry could come after the bot is resumed, and be answered.
        if (wasPaused()) {
          console.error("Could not handle a message:", reason);
          return this.#finish(info.id, this.#logged(info.id, { ...entry, outcome: "error", reason }));
        }
        throw new Error(reason);
      }
      // At-least-once: Chat takes no request id, so a crash between the post above and this repeats the reply.
      const changes: Partial<Room> = this.#logged(info.id, { ...entry, outcome: "replied", reason: outcome.reason, reply: excerpt(replyText, 600) });
      if (reserved) changes.replyTimestamps = [...this.#room.replyTimestamps, Date.now()].slice(-LIMITS.repliesPerWindow.max);
      this.#finish(info.id, changes);
    } catch (error) {
      // Logged for the gadget's users only. Nothing about it is said in the chat.
      const reason = (error as Error).message;
      console.error("Could not handle a message:", reason);
      this.#save({ room: this.#logged(info.id, { ...entry, outcome: "error", reason }) });
      throw error;
    } finally {
      this.#preQueue.delete(info.id);
      if (reserved) this.#pendingReplies--;
    }
  }

  /** Whether to answer a message, and the checks that decided it. */
  async #decide(config: BotConfig, input: { text: string; isReply: boolean; addressed: boolean }): Promise<Decision> {
    if (input.addressed) {
      const reason = "Mentioned the bot";
      return { reply: true, reason, steps: [{ label: reason, passed: true }] };
    }
    const { action, reason, steps } = evaluateOverheard(config, input, this.#recentReplies(), Date.now());
    if (action !== "check") return { reply: action === "reply", reason, steps };
    const verdict = parseRelevanceDecision(await this.#ask(buildRelevancePrompt(config, input.text)));
    const label = `AI check: ${verdict.reason}`;
    return { reply: verdict.relevant, reason: label, steps: [...steps, { label, passed: verdict.relevant }] };
  }

  /**
   * Asks the model for a reply, as what to post. Live replies and testMessage() share it. To upgrade
   * live replies from `LLM` to an `agentSpawner`, with its tools, skills and knowledge bases, hand off
   * in #handle() after the pause and listening checks, in place of #write() and posting. Keep this
   * model-only, so that testMessage() never queues a live post.
   */
  async #write(config: BotConfig, facts: { sender: string; isReply: boolean }, text: string, thread?: ThreadMessage[]): Promise<Reply> {
    const answer = await this.#ask({ systemPrompt: buildSystemPrompt(config), prompt: buildUserPrompt(facts, text, thread) });
    if (!answer.trim()) throw new Error("The AI model returned an empty reply");
    return formatReply(answer, config);
  }

  async #ask(prompt: ModelPrompt): Promise<string> {
    if (!this.env.LLM) throw new Error("Connect an AI model to this gadget first");
    try {
      return await raceTimeout(this.env.LLM.run(prompt), MODEL_TIMEOUT_MS, "Model request timed out");
    } catch (error) {
      // A provider's error may quote the prompt, or its whole response, so it is neither logged nor shown.
      throw new Error(error instanceof TimeoutError ? error.message : "Model request failed");
    }
  }

  /** The last `max` messages posted before `message` in its thread, if it has one, oldest first; those read so far if reading fails or stalls. */
  async #readThread(conversation: ChatConversation, message: ChatMessageInfo, max: number): Promise<ThreadMessage[]> {
    const { id, threadId, createdAt } = message;
    if (!threadId) return [];
    // A message Google gave no time comes with that of the epoch, before which there is nothing to read.
    const before = createdAt && createdAt.valueOf() > 0 ? createdAt : undefined;
    const newestFirst: ThreadMessage[] = [];
    let found: { thread: ChatThread } | undefined;
    let cursor: Cursor<{ info: ChatMessageInfo }> | undefined;
    const timeout = Promise.withResolvers<never>();
    let closed = false;
    const timer = setTimeout(() => {
      closed = true;
      timeout.reject(new Error("Thread read timed out"));
    }, THREAD_READ_TIMEOUT_MS);
    /** Waits for `call` until the deadline all of them share. What it returns after that is released. */
    const within = <T>(call: Promise<T>): Promise<T> => {
      const guarded = call.then((value) => {
        if (closed) release(value);
        return value;
      });
      return Promise.race([guarded, timeout.promise]);
    };
    try {
      found = await within(conversation.getThread(threadId));
      cursor = await within(found.thread.listMessages({ order: "newestFirst", ...(before && { before }) }));
      for (let batch = 0; batch < MAX_THREAD_BATCHES && newestFirst.length < max; batch++) {
        const entries = await within(cursor.next());
        if (!entries) break;
        try {
          for (const { info } of entries) {
            if (info.pending || info.id === id) continue;
            const text = info.text || info.cards.map((card) => card.text).join("\n");
            const sender = info.sender?.name ?? (info.sender?.type === "human" ? "Someone" : "App");
            if (text) newestFirst.push({ sender, text: excerpt(text, 2000) });
          }
        } finally {
          release(entries);
        }
      }
    } catch {
      console.warn("Could not read the thread");
    } finally {
      // Now, and not once a call that has stalled returns, as it may never.
      closed = true;
      clearTimeout(timer);
      release(cursor);
      release(found);
    }
    return newestFirst.slice(0, max).reverse();
  }

  #recentReplies(): number[] {
    return [...this.#room.replyTimestamps, ...Array<number>(this.#pendingReplies).fill(Date.now())];
  }

  /** The log with `entry` on top, in place of what an earlier try at the same message left. Its id is new, so that the page draws it anew. */
  #logged(messageId: string, entry: Omit<ActivityEntry, "id" | "at" | "messageId">): Pick<Room, "activity"> {
    const prior = messageId ? this.#room.activity.filter((item) => item.messageId !== messageId) : this.#room.activity;
    return { activity: [{ id: crypto.randomUUID(), messageId, at: Date.now(), ...entry }, ...prior].slice(0, MAX_ACTIVITY) };
  }

  /** Marks a message as handled, along with `changes`. */
  #finish(id: string, changes: Partial<Room>): void {
    let { seenIds } = this.#room;
    // Pausing the bot may have marked it already.
    if (!seenIds.includes(id)) seenIds = [...seenIds, id].slice(-MAX_SEEN);
    this.#save({ room: { ...changes, seenIds } });
  }

  /**
   * Single-room by design so rooms never share taint, cooldowns, or Team notes. To add a second
   * room with the same audience, bind another Google Chat Bot, register a distinct hook per binding
   * via ctx.restore({ type: "chat-hook", registrationId, binding }), and keep a #room and a #hook
   * for each binding.
   */
  #chat(): ChatSpace {
    if (!this.env.GOOGLE_CHAT_BOT) throw new Error("Connect a Google Chat Bot to this gadget first");
    return this.env.GOOGLE_CHAT_BOT;
  }

  /** The settings, with the Team notes of the current conversation: none until it is known. */
  get #settings(): BotConfig {
    return this.env.GOOGLE_CHAT_BOT ? { ...this.#config, knowledge: this.#room.knowledge } : this.#config;
  }

  #snapshot(): GadgetState {
    return {
      config: this.#settings,
      setup: {
        chatConnected: !!this.env.GOOGLE_CHAT_BOT,
        modelConnected: !!this.env.LLM,
        hookRegisteredAt: this.#hook?.registeredAt ?? null,
        lastDeliveryAt: this.#hook?.lastDeliveryAt ?? null,
        space: this.#space,
      },
      activityRevision: this.#activityRevision,
      activityCount: this.#room.activity.length,
    };
  }

  /** Stores changes, applies them once they are, and tells every open UI. */
  #save({ config = this.#config, room, hook }: Changes): void {
    const { kv } = this.ctx.storage;
    const nextRoom = { ...this.#room, ...room };
    // Notes written while nothing was connected are a new conversation's once it is stored: a later one must not get them too.
    const nextConfig = room && this.#space && !this.#roomStored && config.knowledge ? { ...config, knowledge: "" } : config;
    this.ctx.storage.transactionSync(() => {
      if (nextConfig !== this.#config) kv.put("config", nextConfig);
      if (room && this.#space) kv.put(`room:${this.#space.id}`, nextRoom);
      if (hook && this.#space) kv.put(`hook:${this.#space.connectionId}`, hook);
    });
    if (room && this.#space) this.#roomStored = true;
    this.#config = nextConfig;
    this.#room = nextRoom;
    this.#hook = hook ?? this.#hook;
    if (room?.activity) this.#activityRevision++;
    this.#broadcast();
  }

  #broadcast(): void {
    const state = this.#snapshot();
    for (const stub of this.#subscribers) this.#push(stub, state);
  }

  /** Sends `state` to one UI, and forgets it if that fails. Never awaited: a slow UI holds up nothing but itself. */
  #push(stub: SubscriberStub, state: GadgetState): void {
    Promise.resolve().then(() => stub.stateChanged(state)).catch(() => this.#unsubscribe(stub));
  }

  #unsubscribe(stub: SubscriberStub): void {
    if (this.#subscribers.delete(stub)) stub[Symbol.dispose]();
  }
}

/** What Google Chat's hook calls. */
class ChatBotHook extends RpcTarget {
  readonly #receive: (delivery: ChatDelivery) => Promise<void>;

  constructor(receive: (delivery: ChatDelivery) => Promise<void>) {
    super();
    this.#receive = receive;
  }

  receiveMessage(delivery: ChatDelivery): Promise<void> {
    return this.#receive(delivery);
  }
}

/** A UI's subscription. The RPC layer disposes it when the UI lets go of it or its connection breaks. */
class Lease extends RpcTarget {
  readonly #end: () => void;

  constructor(end: () => void) {
    super();
    this.#end = end;
  }

  [Symbol.dispose](): void {
    this.#end();
  }
}
