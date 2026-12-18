import type { RpcPromise, RpcStub } from "capnweb";
import {
  MAX_READ_FILES_PER_CALL, type ActionHistoryFilter, type ActionHistoryPage, type AiChatAuthorInfo,
  type AiChatHistoryPage, type AiChatMessage, type AiChatMetadata, type AiChatStreamEvent,
  type AiChatSubscriber, type AiModelConfig, type AuthenticatedApi, type CapsuleSpecifier,
  type ChatMessageOptions, type ChatMode, type GadgetClient, type Overseer, type PublicApi,
  type TreeNode, type WorkpieceId, type WorkpieceSummary, type WorkpiecesSubscriber,
} from "@gadgets/workshop-shared/api";
import {
  applyCodeChange, diffFiles, type CodeChange, type FileContent,
} from "@gadgets/workshop-shared/code-change";
import type { GatekeeperUiFrame } from "@gadgets/workshop-shared/gatekeeper";
import {
  type ConnectedAccount, connect, listConnectedAccounts, logIn, nextUsernames, signUp, stubFor,
  waitFor, RpcTarget,
} from "./rpc-client.js";

const DEFAULT_TURN_TIMEOUT_MS = 40_000;
const CANCELLATION_TIMEOUT_MS = 15_000;
const PENDING_RPC_GRACE_MS = 5_000;
const RECONNECT_TIMEOUT_MS = 30_000;
const RECONNECT_INITIAL_BACKOFF_MS = 250;

type UserModel = {
  profile: AiChatAuthorInfo;
  config: AiModelConfig;
};
export type AgentTurnOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** What the prompt carries besides its text: links pasted into it, or what the user was viewing. */
  message?: ChatMessageOptions;
};

/** A connection as a message names it: all of a capsule but where in the text it stands. */
export type Connection = Omit<CapsuleSpecifier, "position" | "length">;

/** Configuration for one fresh local Workshop account and workspace. */
export type AgentSessionOptions = {
  modelId: string;
  /**
   * The mode the session's chat is started in (see AiChatMetadata.mode). Auto when absent: a
   * scripted session has nobody to accept its changes, and most tests want them applied.
   */
  mode?: ChatMode;
  userModel?: UserModel;
  ambientVendorIds?: readonly string[];
  usernamePrefix?: string;
  turnTimeoutMs?: number;
  costAccountingTimeoutMs?: number;
};

/** How one observed agent activation ended. */
export type AgentTurnOutcome =
  | { status: "completed" }
  | { status: "error"; message: string; code?: string }
  | { status: "timedOut"; message: string }
  | { status: "cancelled"; message: string };

/**
 * One model step's prompt tokens: how far the chat's running totals moved when the Workshop
 * recorded the step.
 */
export type StepUsage = {
  /** The sequence of the newest agent message the counts cover. */
  sequence: number;
  /** Prompt tokens the provider neither read from nor wrote to its prompt cache. */
  uncachedTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /**
   * How many agent messages the counts cover, present only when that is not one: a reconnect's
   * catch-up delivers the totals of every step it replays at once.
   */
  modelSteps?: number;
};

/** One compaction checkpoint of a chat: the summary that replaces its messages before `to`. */
export type ChatCompaction = { to: number; summary: string };

/** Canonical state observed after one agent activation ends. */
export type AgentTurnResult = {
  outcome: AgentTurnOutcome;
  history: AiChatMessage[];
  /** The chat's compaction checkpoints, oldest first. */
  compactions: ChatCompaction[];
  workpieces: WorkpieceSummary[];
  usage: {
    lastStepTokens?: number;
    observedCumulativeChatCostUsd?: number;
    /** The chat's running prompt-token total, cache reads and writes included. */
    cumulativePromptTokens?: number;
    /** How many of those the provider read from its prompt cache. */
    cumulativeCacheReadTokens?: number;
    /** How many of those the provider wrote to its prompt cache. */
    cumulativeCacheWriteTokens?: number;
    /** Every model step of the chat so far, oldest first. */
    steps?: StepUsage[];
  };
};

/** Filters accepted by the public action-history API. */
export type ActionListOptions = { beforeId?: number; filter?: ActionHistoryFilter };

/** Gadget client and chat branch needed to connect to provisional agent code. */
export type ProvisionalGadget = { client: RpcStub<GadgetClient>; chatId: number };

/**
 * Drives a fresh local Workshop account and workspace through the public Cap'n Web API.
 * `runTurn()` observes one active-to-idle agent activation. It does not claim that late callbacks
 * have settled; tests that trigger an approval continuation must use `approveActionsAndWait()`.
 */
export interface WorkshopAgentSession extends AsyncDisposable {
  readonly username: string;
  /** How many times the connection to the Workshop has dropped since the session opened. */
  readonly connectionDrops: number;
  runTurn(prompt: string, options?: AgentTurnOptions): Promise<AgentTurnResult>;
  approveActionsAndWait(
      ids: readonly [number, ...number[]], options?: AgentTurnOptions): Promise<AgentTurnResult>;
  approveWebFetchRequestsAndWait(
      requestIds: readonly [string, ...string[]], options?: AgentTurnOptions): Promise<AgentTurnResult>;
  /** Deny a web fetch request; the turn it paused stays ended. */
  denyWebFetchRequest(requestId: string): Promise<void>;
  listActions(options?: ActionListOptions): Promise<ActionHistoryPage>;
  listChats(): Promise<AiChatMetadata[]>;
  getChatHistory(chatId: number): Promise<AiChatMessage[]>;
  /**
   * Wait (bounded) for `chatId` to settle through any active turn or callback drain via
   * `Overseer.waitForAgent()`, optionally calling `stopAgent(chatId)` first.
   */
  settleChat(chatId: number, options: { stop?: boolean; timeoutMs: number }): Promise<void>;
  /**
   * Wait (bounded) for Gateway cost-accounting updates to catch up with `modelSteps` recorded
   * agent turns on `chatId`, returning `{ settled: false }` if charges are still pending.
   */
  waitForChatCostAccounting(
      chatId: number, modelSteps: number): Promise<{ metadata: AiChatMetadata | undefined; settled: boolean }>;
  /** Re-snapshot history, workpieces, compactions, usage, and outcome after a continuation settles. */
  refreshTurnSnapshot(
      startSequence: number, timeoutMs: number,
      observedOutcome?: AgentTurnOutcome): Promise<AgentTurnResult>;
  /** Create a committed Gadget on mainline with initial files (without leaving an extra chat). */
  seedGadget(
      title: string, files: Readonly<Record<string, string>>,
      bindingName?: string): Promise<WorkpieceId>;
  /** Read all current UTF-8 text files of `id` (including provisional edits on the active chat branch). */
  readGadgetFiles(id: WorkpieceId): Promise<Record<string, string>>;
  /** Read every UTF-8 text file recorded in a specific git commit OID. */
  readCommitFiles(commitId: string): Promise<Record<string, string>>;
  connectedAccount(vendorId: string): ConnectedAccount;
  /** Connect `resourceUrl` in the workspace through the `vendorId` account, as pasting its link does. */
  connect(vendorId: string, resourceUrl: string): Promise<Connection>;
  /**
   * Turn on an optional ambient gatekeeper, as the Gatekeepers page does, then come back to the
   * workspace, which provisions it there when it opens again, and wait until it has.
   */
  enableAmbientGatekeeper(vendorId: string): Promise<void>;
  /** Open the management app of the user's account with `vendorId`, as its Workshop page does. */
  openGatekeeperApp(vendorId: string): Promise<GatekeeperUiFrame>;
  openGadget(id: WorkpieceId): Promise<ProvisionalGadget>;
  /** Read the Git blob `oid` as UTF-8 text, as a chat view reads a pinned file (Overseer.readBlob). */
  readBlobText(oid: string): Promise<string>;
  acceptChanges(): Promise<void>;
  /** Rewind the chat's proposed changes from the given "changes" message on (see Overseer). */
  revertChanges(revertFrom: number): Promise<void>;
  close(): Promise<void>;
}

type PendingTurnEvent =
  | { type: "metadata"; chat: AiChatMetadata; latestSequence: number }
  | { type: "message"; entry: AiChatMessage };

class TurnObserver {
  readonly result: Promise<AgentTurnOutcome>;
  readonly timeoutFailure: Promise<never>;
  #resolveResult: (outcome: AgentTurnOutcome) => void = () => {};
  #rejectTimeout: (error: Error) => void = () => {};
  #chatId: number | undefined;
  #pendingEvents: PendingTurnEvent[] = [];
  readonly #expectedPrompt: string | undefined;
  readonly #dispatchedAfter: number;
  #promptSeen: boolean;
  #deferredMetadata: { chat: AiChatMetadata; latestSequence: number } | undefined;
  #sawActive = false;
  // Evidence the turn ran while no session was observing it (see WorkshopAgentSessionImpl's
  // reconnect): the chat subscription's catch-up replays the agent's messages, and it may deliver
  // the chat's idle metadata before or after them.
  #agentReplied = false;
  #idle: boolean | undefined;
  #error: {
    outcome: Extract<AgentTurnOutcome, { status: "error" }>;
    sequence: number;
  } | undefined;
  #startSequence = -1;
  #endSequence: number | undefined;
  #outcome: AgentTurnOutcome | undefined;
  #timer: ReturnType<typeof setTimeout>;
  readonly #signal: AbortSignal | undefined;
  readonly #onAbort = () => {
    const message = "Agent activation was cancelled";
    this.#finish({ status: "cancelled", message });
    this.#rejectTimeout(new Error(message));
  };

  constructor(
      chatId: number | undefined, timeoutMs: number, signal?: AbortSignal,
      expectedPrompt?: string, holdUntilAdmitted = false, dispatchedAfter = -1) {
    this.#chatId = chatId;
    this.#signal = signal;
    this.#expectedPrompt = expectedPrompt;
    // A replayed earlier turn may carry the same prompt text; only a message newer than everything
    // known before this dispatch can be this turn's prompt.
    this.#dispatchedAfter = dispatchedAfter;
    this.#promptSeen = expectedPrompt === undefined && !holdUntilAdmitted;
    const result = Promise.withResolvers<AgentTurnOutcome>();
    this.result = result.promise;
    this.#resolveResult = result.resolve;
    const timeout = Promise.withResolvers<never>();
    this.timeoutFailure = timeout.promise;
    this.#rejectTimeout = timeout.reject;
    this.timeoutFailure.catch(() => {});
    this.#timer = setTimeout(() => {
      const message = `Timed out after ${timeoutMs}ms waiting for the agent activation`;
      if (this.#finish({ status: "timedOut", message })) {
        this.#rejectTimeout(new Error(message));
      }
    }, timeoutMs);
    if (signal?.aborted) this.#onAbort();
    else signal?.addEventListener("abort", this.#onAbort, { once: true });
  }

  get outcome(): AgentTurnOutcome | undefined {
    return this.#outcome;
  }

  get startSequence(): number {
    return this.#startSequence;
  }

  get endSequence(): number | undefined {
    return this.#endSequence;
  }

  get aborted(): boolean {
    return this.#signal?.aborted ?? false;
  }

  admit(startSequence?: number): void {
    if (this.#promptSeen) return;
    this.#promptSeen = true;
    if (startSequence !== undefined) this.#startSequence = startSequence;
    const deferred = this.#deferredMetadata;
    this.#deferredMetadata = undefined;
    if (deferred !== undefined) this.#observeMetadata(deferred.chat, deferred.latestSequence);
  }

  attach(chatId: number): void {
    this.#chatId = chatId;
    const events = this.#pendingEvents;
    this.#pendingEvents = [];
    for (const event of events) {
      if (event.type === "metadata") {
        this.metadata(event.chat, event.latestSequence);
      } else {
        this.message(event.entry);
      }
    }
  }

  metadata(chat: AiChatMetadata, latestSequence: number): void {
    if (this.#chatId === undefined) {
      this.#pendingEvents.push({ type: "metadata", chat, latestSequence });
      return;
    }
    if (chat.id !== this.#chatId || this.#outcome !== undefined) return;
    if (!this.#promptSeen) {
      this.#deferredMetadata = { chat, latestSequence };
      return;
    }
    this.#observeMetadata(chat, latestSequence);
  }

  message(entry: AiChatMessage): void {
    if (this.#chatId === undefined) {
      this.#pendingEvents.push({ type: "message", entry });
      return;
    }
    if (entry.chatId !== this.#chatId) return;
    if (!this.#promptSeen && entry.type === "message" && entry.author.type === "user" &&
        entry.message === this.#expectedPrompt && entry.sequence > this.#dispatchedAfter) {
      this.admit(entry.sequence);
    }
    if (this.#promptSeen && entry.type === "message" && entry.author.type === "agent" &&
        entry.sequence > this.#startSequence) {
      this.#agentReplied = true;
    }
    if (entry.type === "error" && this.#outcome === undefined &&
        !(this.#sawActive && entry.sequence <= this.#startSequence)) {
      const outcome: Extract<AgentTurnOutcome, { status: "error" }> = entry.code === undefined
        ? { status: "error", message: entry.message }
        : { status: "error", message: entry.message, code: entry.code };
      this.#error = { outcome, sequence: entry.sequence };
    }
    if (this.#idle === true && !this.#sawActive) this.#finishIdle();
  }

  #observeMetadata(chat: AiChatMetadata, latestSequence: number): void {
    this.#idle = chat.activeAgent === undefined;
    if (chat.activeAgent !== undefined) {
      if (!this.#sawActive) {
        if (this.#startSequence < 0) this.#startSequence = latestSequence;
        if (this.#error !== undefined && this.#error.sequence <= this.#startSequence) {
          this.#error = undefined;
        }
      }
      this.#sawActive = true;
    } else if (this.#sawActive) {
      this.#endSequence = latestSequence;
      this.#finish(this.#error?.outcome ?? { status: "completed" });
    } else {
      this.#finishIdle();
    }
  }

  // The chat is idle and this observer never saw it active: finished only if the replay shows the
  // agent answered (or failed) the prompt. No end sequence: the snapshot reads the full history.
  #finishIdle(): void {
    if (!this.#promptSeen) return;
    const failed = this.#error !== undefined && this.#error.sequence > this.#startSequence
      ? this.#error.outcome
      : undefined;
    if (failed !== undefined || this.#agentReplied) {
      this.#finish(failed ?? { status: "completed" });
    }
  }

  race<T>(operation: Promise<T>): Promise<T> {
    return Promise.race([operation, this.timeoutFailure]);
  }

  /**
   * The RPC session died under the turn. An unfinished turn fails with the reason; a finished one
   * keeps its outcome, but the race still rejects so a snapshot on the dead session stops waiting.
   */
  broken(error: unknown): void {
    const message = `RPC session broken: ${error instanceof Error ? error.message : String(error)}`;
    this.#finish({ status: "error", message });
    this.#rejectTimeout(new Error(message));
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#signal?.removeEventListener("abort", this.#onAbort);
  }

  #finish(outcome: AgentTurnOutcome): boolean {
    if (this.#outcome !== undefined) return false;
    clearTimeout(this.#timer);
    this.#outcome = outcome;
    this.#resolveResult(outcome);
    return true;
  }
}

class ChatSubscriber extends RpcTarget implements AiChatSubscriber {
  observer: TurnObserver | undefined;
  readonly #latestSequence = new Map<number, number>();
  readonly #metadata = new Map<number, AiChatMetadata>();
  readonly #costUpdates = new Map<number, number>();
  // Per chat: the newest agent message, and how many arrived since the last recorded step.
  readonly #agentMessages = new Map<number, { sequence: number; unrecorded: number }>();
  readonly #steps = new Map<number, StepUsage[]>();
  readonly #costWaiters = new Set<{
    chatId: number;
    minimumUpdates: number;
    resolve: (metadata: AiChatMetadata | undefined) => void;
  }>();

  streamGeneration(_generation: number): void {}
  metadata(chat: AiChatMetadata): void {
    const previous = this.#metadata.get(chat.id);
    this.#metadata.set(chat.id, chat);
    this.#recordStep(chat, previous);
    if (chat.totalCost !== undefined &&
        (previous === undefined ? chat.totalCost > 0 : chat.totalCost !== previous.totalCost)) {
      this.#costUpdates.set(chat.id, this.costUpdateCount(chat.id) + 1);
    }
    this.observer?.metadata(chat, this.latestSequence(chat.id));
    for (const waiter of Array.from(this.#costWaiters)) {
      if (waiter.chatId === chat.id && this.costUpdateCount(chat.id) >= waiter.minimumUpdates) {
        this.#costWaiters.delete(waiter);
        waiter.resolve(chat);
      }
    }
  }
  deleted(_chatId: number): void {}
  message(entry: AiChatMessage): void {
    this.#latestSequence.set(
        entry.chatId, Math.max(this.latestSequence(entry.chatId), entry.sequence));
    if (entry.type === "message" && entry.author.type === "agent") {
      const agent = this.#agentMessages.get(entry.chatId);
      if (agent === undefined || entry.sequence > agent.sequence) {
        this.#agentMessages.set(
            entry.chatId, { sequence: entry.sequence, unrecorded: (agent?.unrecorded ?? 0) + 1 });
      }
    }
    this.observer?.message(entry);
  }
  changeApplied(
      _chatId: number, _generation: number, _revision: number, _author: AiChatAuthorInfo,
      _change: CodeChange, _submission?: { clientId: string; seq: number }): void {}
  stream(_chatId: number, _event: AiChatStreamEvent): void {}

  latestSequence(chatId: number): number {
    return this.#latestSequence.get(chatId) ?? -1;
  }

  latestMetadata(chatId: number): AiChatMetadata | undefined {
    return this.#metadata.get(chatId);
  }

  costUpdateCount(chatId: number): number {
    return this.#costUpdates.get(chatId) ?? 0;
  }

  steps(chatId: number): StepUsage[] {
    return [...this.#steps.get(chatId) ?? []];
  }

  // The Workshop writes a step's messages before the metadata that adds its tokens to the chat's
  // totals, so a push that moves the totals belongs to the newest agent message seen.
  #recordStep(chat: AiChatMetadata, previous: AiChatMetadata | undefined): void {
    const prompt = (chat.promptTokens ?? 0) - (previous?.promptTokens ?? 0);
    if (prompt === 0) return;
    const cacheReadTokens = (chat.cacheReadTokens ?? 0) - (previous?.cacheReadTokens ?? 0);
    const cacheWriteTokens = (chat.cacheWriteTokens ?? 0) - (previous?.cacheWriteTokens ?? 0);
    const agent = this.#agentMessages.get(chat.id) ?? { sequence: -1, unrecorded: 0 };
    const step: StepUsage = {
      sequence: agent.sequence,
      uncachedTokens: prompt - cacheReadTokens - cacheWriteTokens,
      cacheReadTokens,
      cacheWriteTokens,
    };
    if (agent.unrecorded !== 1) step.modelSteps = agent.unrecorded;
    this.#agentMessages.set(chat.id, { sequence: agent.sequence, unrecorded: 0 });
    const steps = this.#steps.get(chat.id) ?? [];
    steps.push(step);
    this.#steps.set(chat.id, steps);
  }

  async waitForCostUpdates(
      chatId: number, minimumUpdates: number,
      timeoutMs: number): Promise<AiChatMetadata | undefined> {
    const current = this.#metadata.get(chatId);
    if (this.costUpdateCount(chatId) >= minimumUpdates) return current;
    const settled = Promise.withResolvers<AiChatMetadata | undefined>();
    const waiter = { chatId, minimumUpdates, resolve: settled.resolve };
    this.#costWaiters.add(waiter);
    const timer = setTimeout(() => {
      this.#costWaiters.delete(waiter);
      settled.resolve(this.#metadata.get(chatId));
    }, timeoutMs);
    try {
      return await settled.promise;
    } finally {
      clearTimeout(timer);
      this.#costWaiters.delete(waiter);
    }
  }

}

class WorkpieceSubscriber extends RpcTarget implements WorkpiecesSubscriber {
  readonly entries = new Map<WorkpieceId, WorkpieceSummary>();
  readonly readiness: Promise<void>;
  #resolveReady: () => void = () => {};

  constructor() {
    super();
    const ready = Promise.withResolvers<void>();
    this.readiness = ready.promise;
    this.#resolveReady = ready.resolve;
  }

  entry(summary: WorkpieceSummary): void { this.entries.set(summary.id, summary); }
  removed(id: WorkpieceId): void { this.entries.delete(id); }
  ready(): void { this.#resolveReady(); }
}

class WorkshopAgentSessionImpl implements WorkshopAgentSession {
  readonly username: string;
  readonly #baseUrl: URL;
  readonly #workspaceId: string;
  readonly #openedAt = new Date(Date.now() - 1_000);
  readonly #modelId: string;
  readonly #mode: ChatMode;
  #publicApi: RpcStub<PublicApi>;
  #authenticatedApi: RpcStub<AuthenticatedApi>;
  #workspace: RpcStub<Overseer>;
  readonly #accounts: ReadonlyMap<string, ConnectedAccount>;
  readonly #chatSubscriber = new ChatSubscriber();
  readonly #turnTimeoutMs: number;
  readonly #costAccountingTimeoutMs: number;
  readonly #pendingRpcs = new Set<Disposable>();
  #chatSubscriberStub: RpcStub<ChatSubscriber> | undefined;
  #chatSubscription: RpcStub<{}> | undefined;
  #chatId: number | undefined;
  #activeTurn: TurnObserver | undefined;
  #reserved = false;
  #closePromise: Promise<void> | undefined;
  #reconnection: Promise<void> | undefined;
  #broken = false;
  #reconnectedDuringTurn = false;
  #connectionDrops = 0;
  #terminal = false;
  #closed = false;
  #lastHistory: AiChatMessage[] = [];
  #lastCompactions: ChatCompaction[] = [];
  #lastWorkpieces: WorkpieceSummary[] = [];
  #lastUsage: AgentTurnResult["usage"] = {};

  constructor(options: {
    username: string;
    baseUrl: URL;
    workspaceId: string;
    modelId: string;
    mode?: ChatMode;
    publicApi: RpcStub<PublicApi>;
    authenticatedApi: RpcStub<AuthenticatedApi>;
    workspace: RpcStub<Overseer>;
    accounts: ReadonlyMap<string, ConnectedAccount>;
    turnTimeoutMs: number;
    costAccountingTimeoutMs: number;
  }) {
    this.username = options.username;
    this.#baseUrl = options.baseUrl;
    this.#workspaceId = options.workspaceId;
    this.#modelId = options.modelId;
    this.#mode = options.mode ?? "auto";
    this.#publicApi = options.publicApi;
    this.#authenticatedApi = options.authenticatedApi;
    this.#workspace = options.workspace;
    this.#accounts = options.accounts;
    this.#turnTimeoutMs = options.turnTimeoutMs;
    this.#costAccountingTimeoutMs = options.costAccountingTimeoutMs;
    this.#watchSession();
  }

  get connectionDrops(): number {
    return this.#connectionDrops;
  }

  async initialize(): Promise<void> {
    await this.#subscribeToChat();
  }

  async #subscribeToChat(startAfter?: Date): Promise<void> {
    this.#chatSubscriberStub = stubFor(this.#chatSubscriber);
    this.#chatSubscription =
        await this.#workspace.subscribeToChat(this.#chatSubscriberStub, startAfter);
  }

  // The Workshop aborts a session on purpose when it loses its workspace DO (server.ts,
  // #openWorkspaceInternal) and the browser reconnects (main.tsx); the DO itself resumes the
  // interrupted turn. This client does the same, so a turn is judged on what the product did
  // rather than on the socket. Without it the first eval run sat on a dead socket for the whole
  // 28-minute budget with zero model turns.
  #watchSession(): void {
    const publicApi = this.#publicApi;
    publicApi.onRpcBroken(error => {
      if (this.#publicApi !== publicApi || this.#closed || this.#reconnection !== undefined) return;
      this.#connectionDrops++;
      this.#reconnection = this.#reconnect(error).finally(() => {
        this.#reconnection = undefined;
      });
      this.#reconnection.catch(() => {});
    });
  }

  async #reconnect(cause: unknown): Promise<void> {
    this.#disposeStubs();
    const deadline = Date.now() + RECONNECT_TIMEOUT_MS;
    let backoff = RECONNECT_INITIAL_BACKOFF_MS;
    for (;;) {
      // Cap'n Web queues calls on a connecting socket, so a peer that accepts the connection but
      // never answers would hold an attempt open forever; each attempt races the deadline instead.
      const publicApi = connect(this.#baseUrl);
      try {
        await this.#beforeCancellationDeadline(async () => {
          const authenticated = await logIn(publicApi, this.username);
          const workspace = await authenticated.openWorkspace(this.#workspaceId);
          this.#authenticatedApi = authenticated;
          this.#workspace = workspace;
          this.#publicApi = publicApi;
          // The catch-up replays everything since this session opened, which covers whatever
          // happened while no session was listening; the observer tolerates repeats.
          await this.#subscribeToChat(this.#openedAt);
        }, deadline, `Reconnect attempt exceeded the ${RECONNECT_TIMEOUT_MS}ms reconnect deadline`);
        this.#reconnectedDuringTurn = this.#activeTurn !== undefined;
        this.#watchSession();
        return;
      } catch (error) {
        // Disposing the root stub releases whatever the attempt obtained through it.
        publicApi[Symbol.dispose]();
        if (Date.now() + backoff >= deadline) {
          this.#broken = true;
          this.#terminal = true;
          this.#activeTurn?.broken(cause);
          throw new Error(
              `RPC session broken and not re-established within ${RECONNECT_TIMEOUT_MS}ms`,
              { cause: error });
        }
        await new Promise(resolve => setTimeout(resolve, backoff));
        backoff = Math.min(backoff * 2, 2_000);
      }
    }
  }

  /**
   * Whether an RPC failure was the session breaking. The rejection can be observed before or after
   * onRpcBroken fires, so yield once before looking; then wait out the reconnection, which either
   * restores the session or marks it terminal.
   */
  async #recovering(): Promise<boolean> {
    await new Promise(resolve => setTimeout(resolve, 0));
    if (this.#reconnection === undefined) return this.#broken;
    await this.#reconnection.then(() => {}, () => {});
    return true;
  }

  runTurn(prompt: string, options: AgentTurnOptions = {}): Promise<AgentTurnResult> {
    this.#assertOpen();
    if (this.#activeTurn !== undefined || this.#reserved) {
      throw new Error("An agent activation is already running");
    }
    if (options.signal?.aborted) {
      return Promise.resolve(this.#resultWithLastState({
        status: "cancelled",
        message: "Agent activation was cancelled",
      }));
    }
    this.#reserved = true;
    return this.#runTurn(prompt, options).finally(() => {
      this.#reserved = false;
    });
  }

  async #runTurn(prompt: string, options: AgentTurnOptions): Promise<AgentTurnResult> {
    await this.#ready();
    const chatId = this.#chatId;
    const dispatchedAfter = chatId === undefined ? -1 : this.#chatSubscriber.latestSequence(chatId);
    const observer = new TurnObserver(
        chatId, options.timeoutMs ?? this.#turnTimeoutMs, options.signal, prompt, false,
        dispatchedAfter);
    const operation = chatId === undefined
      ? () => this.#startChat(prompt, observer, options.message)
      : () => this.#awaitRpc(
          this.#workspace.sendChatMessage(chatId, prompt, this.#modelId, options.message),
          chatId, observer);
    return this.#observeOperation(observer, operation);
  }

  async approveActionsAndWait(
      ids: readonly [number, ...number[]], options: AgentTurnOptions = {}): Promise<AgentTurnResult> {
    if (new Set(ids).size !== ids.length) throw new Error("Action IDs must be unique");
    return this.#approveAndWait(ids, id => this.#workspace.approveAction(id), options,
        () => this.#assertActionsPending(ids));
  }

  approveWebFetchRequestsAndWait(
      requestIds: readonly [string, ...string[]], options: AgentTurnOptions = {})
      : Promise<AgentTurnResult> {
    return this.#approveAndWait(
        requestIds, id => this.#workspace.approveWebFetchRequest(id), options);
  }

  async denyWebFetchRequest(requestId: string): Promise<void> {
    await this.#ready();
    await this.#workspace.denyWebFetchRequest(requestId);
  }

  // Approves each decision the paused turn waits on, in order, and observes the activation the
  // last one resumes.
  async #approveAndWait<Id>(
      ids: readonly Id[], approve: (id: Id) => RpcPromise<void>, options: AgentTurnOptions,
      preflight?: () => Promise<void>): Promise<AgentTurnResult> {
    this.#assertOpen();
    if (this.#activeTurn !== undefined || this.#reserved) {
      throw new Error("An agent activation is already running");
    }
    if (options.signal?.aborted) {
      return this.#resultWithLastState({
        status: "cancelled",
        message: "Agent activation was cancelled",
      });
    }
    // Reserved before the first await, like runTurn, so the first caller in a tick wins.
    this.#reserved = true;
    try {
      await this.#ready();
    } catch (error) {
      this.#reserved = false;
      throw error;
    }
    const chatId = this.#chatId;
    if (chatId === undefined) {
      this.#reserved = false;
      throw new Error("The session has no chat to resume");
    }
    const observer = new TurnObserver(
        chatId, options.timeoutMs ?? this.#turnTimeoutMs, options.signal, undefined, true);
    let observationStarted = false;
    try {
      if (preflight) {
        const check = preflight();
        check.catch(() => {});
        try {
          await observer.race(check);
        } catch (error) {
          const status = observer.outcome?.status;
          if (status !== "timedOut" && status !== "cancelled") throw error;
        }
      }
      if (observer.outcome !== undefined) {
        this.#terminal = true;
        return this.#resultWithLastState(observer.outcome);
      }
      this.#assertOpen();
      observationStarted = true;
      return await this.#observeOperation(observer, async () => {
        try {
          for (const [index, id] of ids.entries()) {
            if (observer.outcome !== undefined) break;
            if (index === ids.length - 1) {
              observer.admit(this.#chatSubscriber.latestSequence(chatId));
            }
            await this.#awaitRpc(approve(id), chatId, observer);
          }
        } catch (error) {
          this.#terminal = true;
          await this.#stopAndWaitForIdle(chatId);
          throw error;
        }
      });
    } finally {
      if (!observationStarted) observer.dispose();
      this.#reserved = false;
    }
  }

  async listActions(options?: ActionListOptions): Promise<ActionHistoryPage> {
    await this.#ready();
    return this.#workspace.listActions(options);
  }

  async listChats(): Promise<AiChatMetadata[]> {
    await this.#readyForRead();
    return this.#workspace.listChats();
  }

  async getChatHistory(chatId: number): Promise<AiChatMessage[]> {
    await this.#readyForRead();
    return loadAllChatHistory(before => this.#workspace.getChatHistory(chatId, before));
  }

  async settleChat(
      chatId: number, options: { stop?: boolean; timeoutMs: number }): Promise<void> {
    const deadline = Date.now() + options.timeoutMs;
    const message = `Waiting for chat #${chatId} to settle timed out`;
    await this.#beforeCancellationDeadline(async () => {
      await this.#readyForRead();
      if (options.stop) {
        await this.#workspace.stopAgent(chatId);
      }
      await this.#workspace.waitForAgent(chatId);
    }, deadline, message);
  }



  async refreshTurnSnapshot(
      startSequence: number, timeoutMs: number,
      observedOutcome: AgentTurnOutcome = { status: "completed" }): Promise<AgentTurnResult> {
    const deadline = Date.now() + Math.max(1, timeoutMs);
    await this.#beforeCancellationDeadline(
        () => this.#readyForRead(), deadline, "Refreshing turn snapshot timed out");
    return await this.#snapshot(observedOutcome, startSequence, undefined, deadline, true);
  }

  async waitForChatCostAccounting(
      chatId: number,
      modelSteps: number): Promise<{ metadata: AiChatMetadata | undefined; settled: boolean }> {
    await this.#readyForRead();
    if (modelSteps <= 0 || this.#costAccountingTimeoutMs <= 0) {
      return { metadata: this.#chatSubscriber.latestMetadata(chatId), settled: true };
    }
    const minimumUpdates = this.#reconnectedDuringTurn
      ? this.#chatSubscriber.costUpdateCount(chatId) + 1
      : modelSteps;
    const metadata = await this.#chatSubscriber.waitForCostUpdates(
        chatId, minimumUpdates, this.#costAccountingTimeoutMs);
    const settled = this.#chatSubscriber.costUpdateCount(chatId) >= minimumUpdates;
    return { metadata, settled };
  }


  async seedGadget(
      title: string, files: Readonly<Record<string, string>>,
      bindingName?: string): Promise<WorkpieceId> {
    await this.#ready();
    using gadget = await this.#workspace.createGadget(title, undefined, bindingName);
    const gadgetId = await gadget.getId();
    const workpieces = await this.#loadWorkpieces();
    const summary = workpieces.find(
        workpiece => workpiece.type === "gadget" && workpiece.id === gadgetId);
    if (summary?.type !== "gadget" || summary.commitId === undefined) {
      throw new Error(`Seeded gadget ${JSON.stringify(title)} (${gadgetId}) has no initial commit`);
    }
    const entries = Object.entries(files);
    if (entries.length === 0) return gadgetId;
    const seedChatId = await this.#workspace.newChat(`Seed ${title}`, null, "review");
    try {
      await this.#workspace.submitCodeChange(seedChatId, {
        generation: 0,
        revision: 0,
        clientId: "eval-seed",
        seq: 1,
        pins: [{ gadgetId, baseCommit: summary.commitId }],
        change: diffFiles(
            new Map([[gadgetId, new Map()]]),
            new Map([[gadgetId, new Map(entries)]])),
      });
      const merged = await this.#workspace.mergeChanges(seedChatId);
      if (merged.outcome !== "merged") {
        throw new Error(
            `Failed to merge seeded gadget ${JSON.stringify(title)}: ${merged.outcome}`);
      }
    } finally {
      await this.#workspace.deleteChat(seedChatId);
    }
    return gadgetId;
  }

  async readGadgetFiles(id: WorkpieceId): Promise<Record<string, string>> {
    await this.#ready();
    const workpieces = await this.#loadWorkpieces();
    const summary = workpieces.find(workpiece => workpiece.id === id);
    if (summary === undefined) throw new Error(`Workpiece ${id} not found`);

    const history = this.#chatId === undefined ? [] : await this.getChatHistory(this.#chatId);
    const lastMergeIdx = history.findLastIndex(message => message.type === "merge");
    const epochMessages = history.slice(lastMergeIdx + 1);
    let surviving: Extract<AiChatMessage, { type: "changes" }>[] = [];
    for (const message of epochMessages) {
      if (message.type === "changes") {
        surviving.push(message);
      } else if (message.type === "revert") {
        surviving = surviving.filter(entry => entry.sequence < message.revertFrom);
      }
    }

    let pinIdx = -1;
    let pinnedCommit: string | undefined;
    for (let i = 0; i < surviving.length; i++) {
      const pin = surviving[i]?.pins?.find(entry => entry.gadgetId === id);
      if (pin !== undefined) {
        pinIdx = i;
        pinnedCommit = pin.baseCommit;
      }
    }

    const baseCommit = pinnedCommit ?? (summary.type === "gadget" ? summary.commitId : undefined);
    let files: Map<string, FileContent> = baseCommit === undefined
      ? new Map()
      : await this.#readCommitTextFiles(baseCommit);

    const startIdx = pinIdx >= 0 ? pinIdx : 0;
    for (let i = startIdx; i < surviving.length; i++) {
      const gadgetChange = surviving[i]?.change?.[id];
      if (gadgetChange === undefined) continue;
      const updated = applyCodeChange(new Map([[id, files]]), { [id]: gadgetChange });
      files = updated.get(id) ?? new Map();
    }

    const textFiles: Record<string, string> = {};
    for (const [path, content] of files) {
      if (typeof content === "string") textFiles[path] = content;
    }
    return textFiles;
  }

  async readCommitFiles(commitId: string): Promise<Record<string, string>> {
    await this.#readyForRead();
    const files = await this.#readCommitTextFiles(commitId);
    const textFiles: Record<string, string> = {};
    for (const [path, content] of files) {
      if (typeof content === "string") textFiles[path] = content;
    }
    return textFiles;
  }

  async #readCommitTextFiles(commitId: string): Promise<Map<string, FileContent>> {

    const collectPaths = (nodes: readonly TreeNode[], prefix = ""): string[] => {
      const out: string[] = [];
      for (const node of nodes) {
        const path = prefix === "" ? node.name : `${prefix}/${node.name}`;
        if (node.kind === "dir") out.push(...collectPaths(node.children, path));
        else if (node.kind === "file" || node.kind === "executable") out.push(path);
      }
      return out;
    };
    const remaining = collectPaths(await this.#workspace.listTree(commitId));
    const files = new Map<string, FileContent>();
    while (remaining.length > 0) {
      const batch = remaining.splice(0, MAX_READ_FILES_PER_CALL);
      const entries = await this.#workspace.readFilesAtCommit(commitId, batch);
      const answered = new Set<string>();
      for (const [path, file] of entries) {
        answered.add(path);
        if (file.kind === "text") {
          files.set(path, file.text);
        } else if (file.kind === "blob") {
          // Regular files over MAX_BUFFERED_BLOB_SIZE (1 MiB) come back as blob handles; decode
          // strictly as UTF-8 with no NUL bytes so valid large text files are never silently dropped.
          const bytes = new Uint8Array(
              await new Response(await this.#workspace.readBlob(file.blob.oid)).arrayBuffer());
          if (!bytes.includes(0)) {
            try {
              files.set(path, new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));

            } catch {
              // Non-UTF-8 binary blob; leave out of UTF-8 text map.
            }
          }
        }
      }

      // Re-queue any paths omitted when the response byte budget filled.
      const unanswered = batch.filter(path => !answered.has(path));
      if (unanswered.length === batch.length) break;
      remaining.unshift(...unanswered);
    }
    return files;
  }

  connectedAccount(vendorId: string): ConnectedAccount {

    this.#assertOpen();
    const account = this.#accounts.get(vendorId);
    if (account === undefined) throw new Error(`No connected account for vendor "${vendorId}"`);
    return account;
  }

  async connect(vendorId: string, resourceUrl: string): Promise<Connection> {
    await this.#ready();
    using connection =
        await this.#workspace.newGatekeeper(this.connectedAccount(vendorId).id, resourceUrl);
    if (connection === null) throw new Error(`The ${vendorId} account cannot open ${resourceUrl}`);
    const [gatekeeperId, description] =
        await Promise.all([connection.getId(), connection.describe()]);
    return { gatekeeperId, description, vendorId };
  }

  async enableAmbientGatekeeper(vendorId: string): Promise<void> {
    await this.#ready();
    await this.#authenticatedApi.provisionAmbientAccount(vendorId);
    (await this.#authenticatedApi.openWorkspace(this.#workspaceId))[Symbol.dispose]();
    await waitFor(`the workspace's ${vendorId} gatekeeper`, async () =>
      (await this.#workspace.listObserverRequirements("workspace"))
          .some(need => need.vendorId === vendorId) || null);
  }

  async openGatekeeperApp(vendorId: string): Promise<GatekeeperUiFrame> {
    await this.#ready();
    const app = await this.#authenticatedApi.getGatekeeperApp(vendorId);
    if (app === null) throw new Error(`No management app for vendor "${vendorId}"`);
    return app;
  }

  async openGadget(id: WorkpieceId): Promise<ProvisionalGadget> {
    await this.#ready();
    const chatId = this.#chatId;
    if (chatId === undefined) throw new Error("The session has no chat branch");
    return { client: await this.#workspace.getGadget(id), chatId };
  }

  async readBlobText(oid: string): Promise<string> {
    await this.#ready();
    return await new Response(await this.#workspace.readBlob(oid)).text();
  }

  async acceptChanges(): Promise<void> {
    await this.#ready();
    const chatId = this.#chatId;
    if (chatId === undefined) throw new Error("The session has no chat changes to accept");
    const result = await this.#workspace.mergeChanges(chatId);
    if (result.outcome !== "merged") throw new Error("The agent changes are stale");
  }

  async revertChanges(revertFrom: number): Promise<void> {
    this.#assertOpen();
    const chatId = this.#chatId;
    if (chatId === undefined) throw new Error("The session has no chat changes to revert");
    await this.#workspace.revertChanges(chatId, revertFrom);
  }

  close(): Promise<void> {
    this.#closePromise ??= this.#close();
    return this.#closePromise;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  async #startChat(
      prompt: string, observer: TurnObserver, message?: ChatMessageOptions): Promise<void> {
    const creating = this.#workspace.newChat(prompt, this.#modelId, this.#mode, message);
    this.#pendingRpcs.add(creating);
    creating.then(chatId => {
      const status = observer.outcome?.status;
      if (this.#closed || status === "timedOut" || status === "cancelled") {
        Promise.resolve(this.#workspace.stopAgent(chatId)).catch(() => {});
        return;
      }
      this.#chatId = chatId;
      observer.attach(chatId);
    }, () => {}).finally(() => {
      if (this.#pendingRpcs.delete(creating)) creating[Symbol.dispose]();
    }).catch(() => {});
    try {
      this.#chatId = await creating;
    } catch (error) {
      // The acknowledgement died with the socket. A fresh workspace holds at most this one chat,
      // so if the server created it before the break it is the only chat there.
      if (!await this.#recovering() || this.#terminal) throw error;
      const chats = await this.#workspace.listChats();
      const [only] = chats;
      if (only === undefined || chats.length !== 1) throw error;
      this.#chatId = only.id;
    }
    observer.attach(this.#chatId);
  }

  async #awaitRpc(
      operation: RpcPromise<void>, chatId: number, observer: TurnObserver): Promise<void> {
    this.#pendingRpcs.add(operation);
    operation.then(() => {
      const status = observer.outcome?.status;
      if (this.#closed || status === "timedOut" || status === "cancelled") {
        Promise.resolve(this.#workspace.stopAgent(chatId)).catch(() => {});
      }
    }, () => {}).finally(() => {
      if (this.#pendingRpcs.delete(operation)) operation[Symbol.dispose]();
    }).catch(() => {});
    await operation;
  }

  async #stopAndWaitForIdle(
      chatId: number, deadline = Date.now() + CANCELLATION_TIMEOUT_MS): Promise<void> {
    await this.#beforeCancellationDeadline(
        () => this.#workspace.stopAgent(chatId), deadline, "Stopping the agent timed out");
    await waitFor("timed-out agent cancellation", async () => {
      const chats = await this.#beforeCancellationDeadline(
          () => this.#workspace.listChats(), deadline,
          "Reading chat state during cancellation timed out");
      const chat = chats.find(entry => entry.id === chatId);
      return chat === undefined || chat.activeAgent === undefined ? true : null;
    }, Math.max(1, deadline - Date.now()));
  }

  async #beforeCancellationDeadline<T>(
      start: () => Promise<T>, deadline: number, message: string): Promise<T> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(message);
    const operation = start();
    const expired = Promise.withResolvers<never>();
    const timer = setTimeout(() => expired.reject(new Error(message)), remaining);
    operation.catch(() => {});
    try {
      return await Promise.race([operation, expired.promise]);
    } finally {
      clearTimeout(timer);
    }
  }

  async #observeOperation(
      observer: TurnObserver, start: () => Promise<void>): Promise<AgentTurnResult> {
    this.#activeTurn = observer;
    this.#chatSubscriber.observer = observer;
    const operation = start();
    operation.catch(() => {});
    try {
      const acknowledgementOrOutcome = Promise.race([
        operation,
        observer.result.then(() => {}),
      ]);
      try {
        await observer.race(acknowledgementOrOutcome);
      } catch (error) {
        const status = observer.outcome?.status;
        // A break rejects the acknowledgement; the replacement session's replay finishes the
        // observation, so keep waiting for the outcome (still bounded by the turn's timer).
        if (status !== "timedOut" && status !== "cancelled" && !await this.#recovering()) throw error;
      }
      const outcome = observer.outcome ?? await observer.result;
      if (this.#reconnection !== undefined) await this.#reconnection;
      let cancellationDeadline: number | undefined;
      if (outcome.status === "timedOut" || outcome.status === "cancelled") {
        this.#terminal = true;
        cancellationDeadline = Date.now() + CANCELLATION_TIMEOUT_MS;
        const initialChatId = this.#chatId;
        if (initialChatId !== undefined) {
          await this.#beforeCancellationDeadline(
              () => this.#workspace.stopAgent(initialChatId), cancellationDeadline,
              "Stopping the agent timed out");
        }
        const dispatchSettled = Promise.withResolvers<void>();
        const timer = setTimeout(
            dispatchSettled.resolve, Math.max(0, cancellationDeadline - Date.now()));
        try {
          await Promise.race([operation.then(() => {}, () => {}), dispatchSettled.promise]);
        } finally {
          clearTimeout(timer);
        }
        if (this.#chatId !== undefined) {
          await this.#stopAndWaitForIdle(this.#chatId, cancellationDeadline);
        }
      }
      const takeSnapshot = () => this.#snapshot(
          outcome, observer.startSequence, observer.endSequence, cancellationDeadline);
      if (outcome.status === "timedOut" || outcome.status === "cancelled") return await takeSnapshot();
      try {
        return await observer.race(takeSnapshot());
      } catch (error) {
        if (observer.aborted) {
          this.#terminal = true;
          return this.#resultWithLastState({
            status: "cancelled",
            message: "Agent activation was cancelled",
          });
        }
        // The session broke while the snapshot was loading: read it again over the replacement.
        if (!await this.#recovering() || this.#broken) throw error;
        return await takeSnapshot();
      }
    } finally {
      observer.dispose();
      if (this.#chatSubscriber.observer === observer) this.#chatSubscriber.observer = undefined;
      if (this.#activeTurn === observer) this.#activeTurn = undefined;
    }
  }

  async #snapshot(
      observedOutcome: AgentTurnOutcome, startSequence: number,
      endSequence: number | undefined, cancellationDeadline?: number,
      skipCostWait = false): Promise<AgentTurnResult> {
    const chatId = this.#chatId;
    if (chatId === undefined) {
      return { outcome: observedOutcome, history: [], compactions: [], workpieces: [], usage: {} };
    }
    // Pages load newest first, each bounded below by the checkpoint before it.
    const compactions: ChatCompaction[] = [];
    const loadPage = async (before?: number) => {
      const page = await this.#workspace.getChatHistory(chatId, before);
      if (page.compacted !== undefined) {
        compactions.unshift({ to: page.compacted.to, summary: page.compacted.summary });
      }
      return page;
    };
    const loadState = () => Promise.all([
      loadAllChatHistory(loadPage),
      this.#workspace.listChats(),
      this.#loadWorkpieces(),
    ]);
    const [loadedHistory, chats, workpieces] = cancellationDeadline === undefined
      ? await loadState()
      : await this.#beforeCancellationDeadline(
          loadState, cancellationDeadline, "Reading cancelled turn state timed out");
    const history = endSequence === undefined
      ? loadedHistory
      : loadedHistory.filter(message => message.sequence <= endSequence);
    const newMessages = history.filter(message => message.sequence > startSequence);
    const error = newMessages.find(message => message.type === "error");
    let outcome: AgentTurnOutcome = observedOutcome;
    if (error !== undefined && observedOutcome.status !== "timedOut" &&
        observedOutcome.status !== "cancelled") {
      outcome = error.code === undefined
        ? { status: "error", message: error.message }
        : { status: "error", message: error.message, code: error.code };
    }
    let metadata = chats.find(chat => chat.id === chatId);
    if (metadata === undefined) throw new Error(`Chat ${chatId} disappeared`);
    const modelSteps = history.filter(
        message => message.type === "message" && message.author.type === "agent").length;
    if (!skipCostWait && outcome.status === "completed" &&
        this.#costAccountingTimeoutMs > 0 && modelSteps > 0) {
      // A catch-up after a reconnect delivers the chat's metadata once for every step it
      // replayed, so one update per step is no longer the right count. A Gateway cost lookup may
      // still be in flight, though, so wait (bounded) for one further update rather than none.
      const minimumUpdates = this.#reconnectedDuringTurn
        ? this.#chatSubscriber.costUpdateCount(chatId) + 1
        : modelSteps;
      metadata = await this.#chatSubscriber.waitForCostUpdates(
          chatId, minimumUpdates, this.#costAccountingTimeoutMs) ?? metadata;
    }
    this.#reconnectedDuringTurn = false;
    const usage: AgentTurnResult["usage"] = {};
    if (metadata.totalTokens !== undefined) usage.lastStepTokens = metadata.totalTokens;
    if (metadata.totalCost !== undefined) {
      usage.observedCumulativeChatCostUsd = metadata.totalCost;
    }
    if (metadata.promptTokens !== undefined) usage.cumulativePromptTokens = metadata.promptTokens;
    if (metadata.cacheReadTokens !== undefined) {
      usage.cumulativeCacheReadTokens = metadata.cacheReadTokens;
    }
    if (metadata.cacheWriteTokens !== undefined) {
      usage.cumulativeCacheWriteTokens = metadata.cacheWriteTokens;
    }
    const steps = this.#chatSubscriber.steps(chatId);
    if (steps.length > 0) usage.steps = steps;
    this.#lastHistory = history;
    this.#lastCompactions = compactions;
    this.#lastWorkpieces = workpieces;
    this.#lastUsage = usage;
    return { outcome, history, compactions, workpieces, usage };
  }

  #resultWithLastState(outcome: AgentTurnOutcome): AgentTurnResult {
    return {
      outcome,
      history: [...this.#lastHistory],
      compactions: [...this.#lastCompactions],
      workpieces: [...this.#lastWorkpieces],
      usage: { ...this.#lastUsage },
    };
  }

  async #loadWorkpieces(): Promise<WorkpieceSummary[]> {
    const subscriber = new WorkpieceSubscriber();
    using subscriberStub = stubFor(subscriber);
    using _subscription = await this.#workspace.subscribeToWorkpieces(subscriberStub);
    await subscriber.readiness;
    return [...subscriber.entries.values()];
  }

  async #assertActionsPending(ids: readonly number[]): Promise<void> {
    const pending = new Set(ids);
    let beforeId: number | undefined;
    do {
      const page = await this.#workspace.listActions({ beforeId, filter: "pending" });
      for (const entry of page.entries) pending.delete(entry.id);
      beforeId = page.nextBeforeId;
    } while (pending.size > 0 && beforeId !== undefined);
    if (pending.size > 0) {
      throw new Error(`Actions are not pending: ${[...pending].join(", ")}`);
    }
  }

  async #close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#reconnection !== undefined) await this.#reconnection.then(() => {}, () => {});
    // A session that could not be re-established already released its stubs.
    if (this.#broken) return;
    const deadline = Date.now() + CANCELLATION_TIMEOUT_MS;
    let stopError: Error | undefined;
    let deleteError: Error | undefined;
    try {
      try {
        if (this.#activeTurn !== undefined && this.#chatId !== undefined) {
          await this.#stopAndWaitForIdle(this.#chatId, deadline);
        }
        if (this.#pendingRpcs.size > 0) {
          const pendingDeadline = Math.min(
              deadline, Date.now() + PENDING_RPC_GRACE_MS);
          await waitFor("pending agent RPC cleanup", () =>
            Promise.resolve(this.#pendingRpcs.size === 0 ? true : null),
          Math.max(1, pendingDeadline - Date.now()));
        }
      } catch (error) {
        stopError = error instanceof Error ? error : new Error(String(error));
      }
      try {
        await this.#beforeCancellationDeadline(
            () => this.#workspace.deleteSelf(), Date.now() + CANCELLATION_TIMEOUT_MS,
            "Workspace deletion timed out");
      } catch (error) {
        deleteError = error instanceof Error ? error : new Error(String(error));
      }
    } finally {
      this.#disposeStubs();
    }
    if (stopError !== undefined && deleteError !== undefined) {
      throw new AggregateError([stopError, deleteError], "Agent shutdown and workspace deletion failed");
    }
    if (stopError !== undefined) throw stopError;
    if (deleteError !== undefined) throw deleteError;
  }

  #disposeStubs(): void {
    this.#chatSubscription?.[Symbol.dispose]();
    this.#chatSubscriberStub?.[Symbol.dispose]();
    for (const rpc of this.#pendingRpcs) rpc[Symbol.dispose]();
    this.#pendingRpcs.clear();
    this.#workspace[Symbol.dispose]();
    this.#authenticatedApi[Symbol.dispose]();
    this.#publicApi[Symbol.dispose]();
  }

  #assertOpen(): void {
    this.#assertNotClosed();
    if (this.#terminal) throw new Error("WorkshopAgentSession cannot continue after interruption");
  }

  /** Public operations wait out a reconnection in progress rather than using the dead stubs. */
  async #ready(): Promise<void> {
    await this.#readyForRead();
    this.#assertOpen();
  }

  /**
   * Read-only inspection waits out a reconnection without rejecting a timed-out/cancelled session
   * so post-turn snapshotting still captures child chat trajectories after `AgentTimeout`.
   */
  async #readyForRead(): Promise<void> {
    this.#assertNotClosed();
    if (this.#reconnection !== undefined) await this.#reconnection.then(() => {}, () => {});
    this.#assertNotClosed();
  }

  #assertNotClosed(): void {

    if (this.#closed) throw new Error("WorkshopAgentSession is closed");
  }
}

/** Open one fresh local account and workspace for deterministic tests or real-model evals. */
export async function openAgentSession(
    baseUrl: URL, options: AgentSessionOptions): Promise<WorkshopAgentSession> {
  const publicApi = connect(baseUrl);
  let authenticatedApi: RpcStub<AuthenticatedApi> | undefined;
  let workspace: RpcStub<Overseer> | undefined;
  let session: WorkshopAgentSessionImpl | undefined;
  try {
    const username = nextUsernames(options.usernamePrefix ?? "agent").at(0);
    if (username === undefined) throw new Error("Failed to allocate an agent-session username");
    const authenticated = authenticatedApi = await signUp(publicApi, username);
    if (options.userModel !== undefined) {
      await authenticated.addModel(options.userModel.profile, options.userModel.config);
    }
    await authenticated.setQuickModel(null);
    // setPreferredModel accepts any model that resolves, not only the ones listModels() offers, so
    // an eval can compare a superseded (hidden) model with its replacement.
    try {
      await authenticated.setPreferredModel(options.modelId);
    } catch (cause) {
      throw new Error(`Model "${options.modelId}" is not available to the test account`, { cause });
    }
    await authenticated.completeOnboarding();

    const accounts = new Map<string, ConnectedAccount>();
    for (const vendorId of options.ambientVendorIds ?? []) {
      await authenticated.provisionAmbientAccount(vendorId);
      const account = await waitFor(`the ${vendorId} account to be provisioned`, async () =>
        (await listConnectedAccounts(authenticated)).find(entry => entry.vendorId === vendorId)
          ?? null);
      accounts.set(vendorId, account);
    }

    workspace = await authenticated.newWorkspace();
    const { id: workspaceId } = await workspace.getMetadata();
    session = new WorkshopAgentSessionImpl({
      username,
      baseUrl,
      workspaceId,
      modelId: options.modelId,
      mode: options.mode,
      publicApi,
      authenticatedApi,
      workspace,
      accounts,
      turnTimeoutMs: options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS,
      costAccountingTimeoutMs: options.costAccountingTimeoutMs ?? 0,
    });
    await session.initialize();
    return session;
  } catch (error) {
    const setupError = error instanceof Error ? error : new Error(String(error));
    let cleanupError: Error | undefined;
    try {
      if (session !== undefined) {
        await session.close();
      } else {
        workspace?.[Symbol.dispose]();
        authenticatedApi?.[Symbol.dispose]();
        publicApi[Symbol.dispose]();
      }
    } catch (cleanup) {
      cleanupError = cleanup instanceof Error ? cleanup : new Error(String(cleanup));
    }
    if (cleanupError !== undefined) {
      throw new Error(`Agent session setup failed; cleanup also failed: ${cleanupError.message}`,
          { cause: error });
    }
    throw setupError;
  }
}

/** Load every compacted page of one canonical chat history in ascending sequence order. */
export async function loadAllChatHistory(
    loadPage: (beforeSequence?: number) => Promise<AiChatHistoryPage>): Promise<AiChatMessage[]> {
  let page = await loadPage();
  let messages = page.messages;
  const boundaries = new Set<number>();
  while (page.compacted !== undefined) {
    const boundary = page.compacted.to;
    if (boundaries.has(boundary)) {
      throw new Error(`Chat history repeated compaction boundary ${boundary}`);
    }
    boundaries.add(boundary);
    page = await loadPage(boundary);
    messages = [...page.messages, ...messages];
  }
  return messages;
}
