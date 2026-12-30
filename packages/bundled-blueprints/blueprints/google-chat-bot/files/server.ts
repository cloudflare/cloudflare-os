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
  sender?: { name?: string; type: "human" | "app" };
  text: string;
  /** Set when the message was addressed to the bot. */
  prompt?: string;
  isReply: boolean;
  /** What an app's message, such as one of the bot's own replies, says: its `text` is empty. */
  cards: Array<{ text: string }>;
};
type ChatMessage = { reply(text: string, options?: CardOptions): Promise<unknown> };
type Cursor<T> = { next(): Promise<T[] | null> };
type ChatThread = { listMessages(options: { order: "newestFirst" }): Promise<Cursor<{ info: ChatMessageInfo }>> };
type ChatConversation = {
  getThread(id: string): Promise<{ thread: ChatThread }>;
  post(text: string, options?: CardOptions): Promise<unknown>;
};
export type ChatDelivery = { info: ChatMessageInfo; message: ChatMessage; conversation: ChatConversation };

type ChatSpace = {
  getMetadata(): Promise<Omit<SpaceSummary, "name"> & { name?: string }>;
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

/** What setupHook() registered. */
type Registration = {
  /** Given back to [restore]() for each delivery: only those with this id count. One per conversation. */
  id: string;
  /** The conversation it watches, and in a room whether as Always listening. */
  spaceId: string;
  listenAll: boolean | undefined;
  registeredAt: number;
};

/** Everything stored, under these keys. */
type Stored = {
  config: BotConfig;
  hook: Registration | null;
  lastDeliveryAt: number | null;
  /** The conversation as last read, for the page to show. What the hook watches is in `hook`. */
  spaceMeta: SpaceSummary | null;
  /** Newest first. */
  activity: ActivityEntry[];
  /** Grows by one with every change to `activity`. */
  activityRevision: number;
  /** The ids of handled messages, oldest first. */
  seenIds: string[];
  /** When the bot last replied unprompted, oldest first. */
  replyTimestamps: number[];
};

const initialState = (): Stored => ({
  config: defaultConfig(),
  ...unregistered(),
  spaceMeta: null,
  activity: [],
  activityRevision: 0,
  seenIds: [],
});

/** What is known of the conversation the bot is in, before it is set up there. */
function unregistered(): Pick<Stored, "hook" | "lastDeliveryAt" | "replyTimestamps"> {
  return { hook: null, lastDeliveryAt: null, replyTimestamps: [] };
}

type SubscriberStub = GadgetSubscriber & Disposable & { dup(): SubscriberStub };

type Decision = { reply: boolean; reason: string; steps: DecisionStep[] };

/** Releases an RPC result, and with it the stubs it holds. */
const release = (result: unknown): void => (result as Partial<Disposable> | null | undefined)?.[Symbol.dispose]?.();

/* ---- The gadget ---- */

export class Gadget extends DurableObject<GadgetEnv> {
  #state = initialState();
  readonly #inFlight = new Map<string, Promise<void>>();
  /** The ids of messages being worked on whose reply is not queued yet, which pausing the bot drops. */
  readonly #preQueue = new Set<string>();
  readonly #subscribers = new Set<SubscriberStub>();
  /** Unprompted replies being written, which count towards the limit before they are posted. */
  #pendingReplies = 0;
  /** Bumped each time the bot is paused, so replies already being written are dropped even if resumed. */
  #pauseEpoch = 0;
  /** Bumped each time another conversation is found connected, so that messages of the last one leave no trace in it. */
  #spaceGeneration = 0;
  #registering: Promise<void> | undefined;
  /** The connected conversation, once read. Connecting another restarts the gadget, which forgets this. */
  #space: SpaceSummary | undefined;
  #verifying: Promise<SpaceSummary> | undefined;

  // Never registers the hook: the constructor also runs when a delivery wakes the gadget.
  constructor(ctx: DurableObjectState, env: GadgetEnv) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      const stored = await ctx.storage.get(Object.keys(this.#state));
      Object.assign(this.#state, Object.fromEntries(stored));
    });
  }

  /** Recreates the hook's target for each delivery, from what setupHook() gave ctx.restore(). */
  async [restore](params: unknown): Promise<ChatBotHook> {
    const { type, registrationId } = (params ?? {}) as { type?: unknown; registrationId?: unknown };
    if (type === "chat-hook") return new ChatBotHook((delivery) => this.#handleIncoming(String(registrationId), delivery));
    throw new TypeError(`Unknown restore type: ${String(type)}`);
  }

  async getState(): Promise<GadgetState> {
    return this.#snapshot();
  }

  /**
   * Changes settings, and returns them as stored. Refuses team notes written for `expectedSpaceId`,
   * if that is given, once another conversation is connected. Changes nothing if
   * `expectedInstructions` is given, and the instructions are others by now.
   */
  async updateConfig(patch: BotConfigPatch, expectedSpaceId?: string, expectedInstructions?: string): Promise<BotConfig> {
    if (patch.knowledge !== undefined && expectedSpaceId !== undefined && expectedSpaceId !== this.#state.spaceMeta?.id) {
      throw new Error("Connected conversation changed; review Team notes before saving.");
    }
    if (expectedInstructions !== undefined && expectedInstructions !== this.#state.config.instructions) return this.#state.config;
    const config = normalizeConfigPatch(this.#state.config, patch);
    const pausing = config.paused && !this.#state.config.paused;
    if (pausing) this.#pauseEpoch++;
    // Dropped for good, in the same write: a retry could come after the bot is resumed or restarted.
    await this.#save({ config, ...(pausing && this.#preQueue.size > 0 && { seenIds: [...new Set([...this.#state.seenIds, ...this.#preQueue])].slice(-MAX_SEEN) }) });
    // Not what was just saved: another conversation found meanwhile has cleared the team notes.
    return this.#state.config;
  }

  /**
   * Registers the bot with its Google Chat connection. The hook starts disabled: nothing arrives
   * until the user turns it on in Automations. One registered again in the same conversation shares
   * the first one's id, so the bot answers through either while the user switches over.
   */
  setupHook(): Promise<void> {
    return (this.#registering ??= this.#registerHook().finally(() => (this.#registering = undefined)));
  }

  /** Registers the bot as setupHook() does, unless it is registered: every page that opens may ask. */
  async ensureHook(): Promise<void> {
    // Forgets a hook that is of another conversation, or of another mode.
    await this.#verifySpace();
    if (!this.#state.hook) await this.setupHook();
  }

  async #registerHook(): Promise<void> {
    const { id: spaceId, listenAll } = await this.#verifySpace();
    // Any hook left is of this conversation and mode.
    const id = this.#state.hook?.id ?? crypto.randomUUID();
    const target: unknown = await this.ctx.restore({ type: "chat-hook", registrationId: id });
    try {
      await this.#chat().subscribeNewMessages(target);
    } finally {
      release(target);
    }
    await this.#save({ hook: { id, spaceId, listenAll, registeredAt: Date.now() } });
  }

  /** Reads the conversation's details again. */
  async refreshSpaceMetadata(): Promise<void> {
    await this.#readSpace();
  }

  /** The connected conversation, asked of Google once while the gadget runs. */
  async #verifySpace(): Promise<SpaceSummary> {
    if (this.#space) return this.#space;
    try {
      return await (this.#verifying ??= this.#readSpace().finally(() => (this.#verifying = undefined)));
    } catch (error) {
      // refreshSpaceMetadata() may have read it while this failed.
      if (this.#space) return this.#space;
      throw error;
    }
  }

  /** Asks Google for the connected conversation, and forgets the hook, team notes and log of any other, or the hook of another mode. */
  async #readSpace(): Promise<SpaceSummary> {
    const { id, name, type, url, memberCount, listenAll } = await this.#chat().getMetadata();
    const unnamed = { space: "Google Chat space", groupChat: "Group chat", directMessage: "Direct message" }[type];
    const space = { id, name: name || unnamed, type, url, memberCount, listenAll };
    this.#space = space;
    const { config, hook, spaceMeta, activityRevision } = this.#state;
    const moved = spaceMeta !== null && spaceMeta.id !== id;
    if (moved) {
      this.#spaceGeneration++;
      this.#pendingReplies = 0;
    }
    await this.#save({
      ...(hook && (hook.spaceId !== id || hook.listenAll !== listenAll) && unregistered()),
      // The notes were written for the people of the last conversation, and the log quotes them.
      ...(moved && { config: { ...config, knowledge: "" }, activity: [], activityRevision: activityRevision + 1 }),
      spaceMeta: space,
    });
    return space;
  }

  /** What the bot would do with a message, paused or not, using the saved settings. Reads and posts nothing in Google Chat. */
  async testMessage(input: PreviewInput): Promise<PreviewResult> {
    const { config } = this.#state;
    const started = Date.now();
    const text = input.text.trim();
    const isReply = input.inThread;
    const decisionSteps: DecisionStep[] = config.paused ? [{ label: "Bot is paused in Google Chat (preview still runs)", passed: "info" }] : [];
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
        const { text: replyText, options } = await this.#write(config, { sender: "You", isReply }, text, thread);
        Object.assign(result, { outcome: "replied", replyText, cardOptions: options });
      }
    } catch (error) {
      Object.assign(result, { outcome: "error", reason: (error as Error).message });
    }
    return { ...result, latencyMs: Date.now() - started };
  }

  async getActivityPage(page?: number, pageSize?: number, filter?: ActivityFilter): Promise<ActivityPage> {
    return sliceActivityPage(this.#state.activity, page, pageSize, filter);
  }

  clearActivity(): Promise<void> {
    return this.#save({ activity: [], activityRevision: this.#state.activityRevision + 1 });
  }

  /** Calls `subscriber.stateChanged()` now and on every change, until the lease it returns is disposed. */
  async subscribe(subscriber: GadgetSubscriber): Promise<Lease> {
    // The stub a call delivers lasts only as long as the call.
    const stub = (subscriber as SubscriberStub).dup();
    this.#subscribers.add(stub);
    this.#push(stub, this.#snapshot());
    // Another conversation may have been connected since the gadget last ran. The page opens without
    // waiting for the answer, or for one at all.
    if (this.env.GOOGLE_CHAT_BOT && this.#state.hook) this.#verifySpace().catch(() => console.warn("Could not check which conversation is connected"));
    return new Lease(() => this.#unsubscribe(stub));
  }

  /**
   * Handles one delivered message, once: a duplicate waits for the first, and a failure is thrown
   * for a retry. Private, so that nobody using the gadget can pass off a message as Google Chat's.
   */
  async #handleIncoming(registrationId: string, delivery: ChatDelivery): Promise<void> {
    const { id } = delivery.info;
    // Before any wait: a message that arrives while paused stays unanswered, though the bot is resumed meanwhile.
    const { paused } = this.#state.config;
    const pauseEpoch = this.#pauseEpoch;
    if (!this.env.GOOGLE_CHAT_BOT || registrationId !== this.#state.hook?.id) return;
    // A hook outlives its connection: one still on in another conversation than the one connected
    // now must not be answered. While Google cannot say which that is, the delivery fails, for a retry.
    try {
      await this.#verifySpace();
    } catch {
      // A retry could come after the bot is resumed, and be answered.
      if (paused) return;
      throw new Error("Could not check which conversation is connected");
    }
    if (registrationId !== this.#state.hook?.id) return;
    const generation = this.#spaceGeneration;
    // Any delivery shows that the hook is on, whatever comes of the message.
    await this.#save({ lastDeliveryAt: Date.now() });

    if (this.#state.seenIds.includes(id)) return;
    let running = this.#inFlight.get(id);
    if (!running) {
      running = this.#handle(delivery, paused, pauseEpoch, generation).finally(() => this.#inFlight.delete(id));
      this.#inFlight.set(id, running);
    }
    return running;
  }

  async #handle({ info, message, conversation }: ChatDelivery, pausedOnArrival: boolean, pauseEpoch: number, generation: number): Promise<void> {
    const { config } = this.#state;
    const addressed = info.prompt !== undefined;
    const text = (info.prompt ?? info.text ?? "").trim();
    const sender = info.sender?.name ?? "Someone";
    const entry = { sender, addressed, inThread: info.isReply, prompt: excerpt(text, LIMITS.loggedPrompt), promptClipped: text.length > LIMITS.loggedPrompt };
    /** Whether another conversation was connected since, whose log and reply limit this message has no place in. */
    const moved = () => this.#spaceGeneration !== generation;
    const logged = (result: Pick<ActivityEntry, "outcome" | "reason" | "reply">) => (moved() ? {} : this.#logged({ ...entry, ...result }));
    // Handled, so that it is not answered later either.
    const ignore = (reason: string) => this.#finish(info.id, logged({ outcome: "ignored", reason }));
    /** Whether the bot was paused since the message arrived, even if it was resumed. */
    const wasPaused = () => this.#state.config.paused || this.#pauseEpoch !== pauseEpoch;
    if (pausedOnArrival || wasPaused()) return ignore("Bot is paused");
    let reserved = false;
    this.#preQueue.add(info.id);
    try {
      let reason: string;
      let answer: Reply | undefined;
      // Only what comes before the reply is queued: once it is, a failure is never logged as ignored.
      try {
        let decision = await this.#decide(config, { text, isReply: info.isReply, addressed });
        // Dropped, as the reply limit of its own conversation, which could have held it back, is forgotten.
        if (moved()) return;
        if (decision.reply && !addressed) {
          // Checked again, with no wait before the reservation: other messages may have been
          // answered during the AI check.
          if (cooldownActive(config.listening, this.#recentReplies(), Date.now())) decision = { ...decision, reply: false, reason: "Cooldown active" };
          else {
            reserved = true;
            this.#pendingReplies++;
          }
        }
        reason = decision.reason;
        if (decision.reply) {
          const thread = config.includeThreadContext && info.threadId ? await this.#readThread(conversation, info.threadId, info.id, config.maxThreadMessages) : [];
          answer = await this.#write(config, { sender, isReply: info.isReply }, text, thread);
        }
      } catch (error) {
        if (!wasPaused()) throw error;
        // A retry could come after the bot is resumed, and be answered.
        await ignore("Bot is paused");
        return;
      }
      if (!answer) {
        await ignore(reason);
        return;
      }
      if (wasPaused()) {
        await ignore("Bot is paused");
        return;
      }
      const { text: replyText, options } = answer;
      this.#preQueue.delete(info.id);
      try {
        release(info.threadId ? await message.reply(replyText, options) : await conversation.post(replyText, options));
      } catch {
        throw new Error("Could not queue Google Chat reply");
      }
      // At-least-once: Chat takes no request id, so a crash between the post above and this repeats the reply.
      await this.#finish(info.id, {
        ...logged({ outcome: "replied", reason, reply: excerpt(replyText, 600) }),
        ...(reserved && !moved() && { replyTimestamps: [...this.#state.replyTimestamps, Date.now()].slice(-LIMITS.repliesPerWindow.max) }),
      });
    } catch (error) {
      // Logged for the gadget's users only. Nothing about it is said in the chat.
      const reason = (error as Error).message;
      console.error("Could not handle a message:", reason);
      if (!moved()) await this.#save(this.#logged({ ...entry, outcome: "error", reason }));
      throw error;
    } finally {
      this.#preQueue.delete(info.id);
      if (reserved && !moved()) this.#pendingReplies--;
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
    return { reply: verdict.relevant, reason: `AI check: ${verdict.reason}`, steps: [...steps, { label: `AI check: ${verdict.reason}`, passed: verdict.relevant }] };
  }

  /**
   * Has the model answer a message, as what to post. This is the seam for an upgrade from `LLM` to an
   * `agentSpawner`, with its tools, skills and knowledge bases: replace what happens in here, and
   * #decide(), the pause checks and the activity log around it stay as they are.
   */
  async #write(config: BotConfig, facts: { sender: string; isReply: boolean }, text: string, thread?: ThreadMessage[]): Promise<Reply> {
    const answer = await this.#ask({ systemPrompt: buildSystemPrompt(config), prompt: buildUserPrompt(facts, text, thread) });
    if (!answer.trim()) throw new Error("The AI model returned an empty reply");
    return formatReply(answer, config);
  }

  async #ask(prompt: ModelPrompt): Promise<string> {
    if (!this.env.LLM) throw new Error("Connect an AI model to this gadget first");
    try {
      return await this.env.LLM.run(prompt);
    } catch {
      // A provider's error may quote the prompt, or its whole response, so it is neither logged nor shown.
      throw new Error("Model request failed");
    }
  }

  /** The last `max` messages of a thread but `skipId`, oldest first; those read so far if reading fails. */
  async #readThread(conversation: ChatConversation, threadId: string, skipId: string, max: number): Promise<ThreadMessage[]> {
    const newestFirst: ThreadMessage[] = [];
    let found: unknown, cursor: Cursor<{ info: ChatMessageInfo }> | undefined;
    try {
      const entry = await conversation.getThread(threadId);
      found = entry;
      cursor = await entry.thread.listMessages({ order: "newestFirst" });
      for (let batch = 0; batch < MAX_THREAD_BATCHES && newestFirst.length < max; batch++) {
        const entries = await cursor.next();
        if (!entries) break;
        for (const { info } of entries) {
          const text = info.text || info.cards.map((card) => card.text).join("\n");
          if (info.id !== skipId && text) newestFirst.push({ sender: info.sender?.name ?? (info.sender?.type === "human" ? "Someone" : "App"), text: excerpt(text, 2000) });
        }
        release(entries);
      }
    } catch {
      console.warn("Could not read the thread");
    } finally {
      release(cursor);
      release(found);
    }
    return newestFirst.slice(0, max).reverse();
  }

  #recentReplies(): number[] {
    return [...this.#state.replyTimestamps, ...Array<number>(this.#pendingReplies).fill(Date.now())];
  }

  #logged(entry: Omit<ActivityEntry, "id" | "at">): Pick<Stored, "activity" | "activityRevision"> {
    const { activity, activityRevision } = this.#state;
    return {
      activity: [{ id: crypto.randomUUID(), at: Date.now(), ...entry }, ...activity].slice(0, MAX_ACTIVITY),
      activityRevision: activityRevision + 1,
    };
  }

  /** Marks a message as handled, along with `changes`. */
  #finish(id: string, changes: Partial<Stored>): Promise<void> {
    const seenIds = this.#state.seenIds.includes(id) ? undefined : [...this.#state.seenIds, id].slice(-MAX_SEEN);
    return this.#save({ ...changes, ...(seenIds && { seenIds }) });
  }

  /**
   * Single-room by design so rooms never share taint, cooldowns, or Team notes. To add a second
   * room with the same audience, bind another Google Chat Bot, register a distinct hook per binding
   * via ctx.restore({ type: "chat-hook", registrationId, binding }), and key registration/cooldown
   * state by binding.
   */
  #chat(): ChatSpace {
    if (!this.env.GOOGLE_CHAT_BOT) throw new Error("Connect a Google Chat Bot to this gadget first");
    return this.env.GOOGLE_CHAT_BOT;
  }

  #snapshot(): GadgetState {
    const { config, hook, lastDeliveryAt, spaceMeta, activity, activityRevision } = this.#state;
    return {
      config,
      setup: { chatConnected: !!this.env.GOOGLE_CHAT_BOT, modelConnected: !!this.env.LLM, hookRegisteredAt: hook?.registeredAt ?? null, lastDeliveryAt, space: spaceMeta },
      activityRevision,
      activityCount: activity.length,
    };
  }

  /** Applies `changes` at once, stores them, and tells every open UI. */
  async #save(changes: Partial<Stored>): Promise<void> {
    Object.assign(this.#state, changes);
    await this.ctx.storage.put(changes);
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
