// The types the bot's server and its UI share. Everything here crosses RPC, so it is plain data,
// except GadgetSubscriber, which the UI implements for the server to call.

/** What makes the bot consider a message that did not @mention it. */
export type TriggerMode = "keywords" | "ai" | "keywords_or_ai" | "all";

/** How the bot treats messages that did not @mention it, on an Always listening connection. */
export type ListeningConfig = {
  mode: TriggerMode;
  /** Whole words or phrases, matched whatever their case. */
  keywords: string[];
  /** What the AI check should count as worth answering. */
  guidance: string;
  ignoreThreadReplies: boolean;
  /** At most this many unprompted replies in any `windowMinutes`. */
  maxRepliesPerWindow: number;
  windowMinutes: number;
};

export type BotConfig = {
  /** While true, everything that arrives in Google Chat is logged, and no reply is queued. */
  paused: boolean;
  instructions: string;
  /** Facts, links and policies the bot may cite, or "" for none. Each conversation connected has its own. */
  knowledge: string;
  /** A bold line at the top of each reply's card, or "" for none. */
  heading: string;
  /** A small line at the bottom of each reply's card, or "" for none. */
  notice: string;
  includeThreadContext: boolean;
  maxThreadMessages: number;
  listening: ListeningConfig;
};

/** The settings to change. */
export type BotConfigPatch = Partial<Omit<BotConfig, "listening">> & { listening?: Partial<ListeningConfig> };

export type SpaceSummary = {
  id: string;
  name: string;
  type: "space" | "groupChat" | "directMessage";
  url?: string;
  memberCount?: number;
  /** Names the connection to it: another one, even to the same conversation, has another. */
  connectionId?: string;
  /** In a room, whether the connection is Always listening. Absent in a direct message. */
  listenAll?: boolean;
  /** The name of the Google Chat app people @mention, if the connection says. */
  appName?: string;
  /** The name the bot's reply cards are signed with, if the connection says. */
  botName?: string;
  /** What addresses this bot among a conversation's others, if the connection says: written `slug:`, after the @mention in a room or first in a direct message. */
  slug?: string;
};

export type SetupState = {
  chatConnected: boolean;
  modelConnected: boolean;
  /** Epoch milliseconds, as is every time here. */
  hookRegisteredAt: number | null;
  /** When Google Chat last delivered a message, which only an enabled hook does. */
  lastDeliveryAt: number | null;
  /**
   * The conversation as last read from Google; refreshSpaceMetadata() reads it again. Null until it
   * is first read after each start, and the hook, the log and the team notes are not told until then.
   */
  space: SpaceSummary | null;
};

export type ActivityOutcome = "replied" | "ignored" | "error";
export type ActivityFilter = "all" | ActivityOutcome;

export type ActivityEntry = {
  id: string;
  /** The Google Chat message it is about, whose retry replaces it. Absent in older entries. */
  messageId?: string;
  at: number;
  outcome: ActivityOutcome;
  sender: string;
  /** Whether the message @mentioned the bot, or was overheard. */
  addressed: boolean;
  /** Whether it was a reply in a thread, rather than a message of its own. */
  inThread: boolean;
  prompt: string;
  /** Whether `prompt` is only the start of what was written. */
  promptClipped?: boolean;
  /** Why it was answered or ignored, or what failed. */
  reason: string;
  reply?: string;
};

export type ActivityPage = {
  /** Those the filter lets through, newest first. */
  entries: ActivityEntry[];
  /** From 1, and never past `totalPages`. */
  page: number;
  pageSize: number;
  /** How many the filter lets through. */
  total: number;
  totalPages: number;
  /** How many each filter would let through. */
  counts: Record<ActivityFilter, number>;
};

export type PreviewInput = {
  text: string;
  mode: "mention" | "overheard";
  inThread: boolean;
  /** What a teammate said before it in the thread. Only counts with `inThread`. */
  threadContext?: string;
};

/** One thing that decided the answer: a check that let the message through or ended it there, or context used or left out. "info" is only worth knowing. */
export type DecisionStep = { label: string; passed: boolean | "info" };

/** The card options a reply is posted with. */
export type CardOptions = { heading?: { title: string }; notice?: string };

export type PreviewResult = {
  outcome: ActivityOutcome;
  reason: string;
  replyText: string;
  cardOptions: CardOptions;
  latencyMs: number;
  decisionSteps: DecisionStep[];
};

export type GadgetState = {
  config: BotConfig;
  setup: SetupState;
  /** Grows by one with every change to the log, which getActivityPage() reads. Starts over at 0 with the gadget. */
  activityRevision: number;
  /** How many messages the log holds. */
  activityCount: number;
};

/** What the UI gives subscribe(), for the server to call at once and on every change. */
export interface GadgetSubscriber {
  stateChanged(state: GadgetState): void | Promise<void>;
}

/** The bot's server, as its UI calls it. */
export interface GadgetStub {
  getState(): Promise<GadgetState>;
  /**
   * `expectedSpaceId` is what any `knowledge` in the patch was written for: a string expects that
   * conversation, null expects none to be connected, and undefined skips the check. Given
   * `expectedInstructions`, changes nothing unless those are the instructions stored.
   */
  updateConfig(patch: BotConfigPatch, expectedSpaceId?: string | null, expectedInstructions?: string): Promise<BotConfig>;
  /** Registers the hook, again if there is one. */
  setupHook(): Promise<void>;
  /** Registers the hook unless there is one. */
  ensureHook(): Promise<void>;
  refreshSpaceMetadata(): Promise<void>;
  testMessage(input: PreviewInput): Promise<PreviewResult>;
  getActivityPage(page?: number, pageSize?: number, filter?: ActivityFilter): Promise<ActivityPage>;
  /**
   * `expectedSpaceId` is the conversation whose log the user confirmed clearing: null expects none
   * to be connected, and undefined skips the check.
   */
  clearActivity(expectedSpaceId?: string | null): Promise<void>;
  /** Ends when what it returns is disposed. */
  subscribe(subscriber: GadgetSubscriber): Promise<{ [Symbol.dispose](): void }>;
  [Symbol.dispose]?(): void;
}
