// Helpers and types for chat-spawned agents on top of SpawnedAgent and PendingAgentCallRecord.

import {
  validateBindingName,
  type AiToolCall, type SpawnedAgentOutcome, type WorkpieceId,
} from "@gadgets/workshop-shared/api";
import {
  chatKeyPrefix, type OverseerStorage, type PendingAgentCallRecord,
  type TrackedSpawnedTaskRecord,
} from "./storage-schema/overseer-storage";

/** One resolved kernel grant descriptor (created while an executeCode invocation is live). */
export type ResolvedGrantDescriptor =
  | { kind: "gatekeeper"; gatekeeperId: WorkpieceId }
  | { kind: "codeSnapshot"; gadgetId: WorkpieceId; gadgetTitle: string; commitId: string }
  | { kind: "provisionalSender"; provisionalId: number };

/** One staged child-agent spawn validated before executeCode exits and committed at commitAgentStep. */
export type StagedAgentSpawn = {
  provisionalId: number;
  title: string;
  prompt: string;
  grants: Record<string, ResolvedGrantDescriptor>;
};

/** One staged peer text message validated before executeCode exits and committed at commitAgentStep. */
export type StagedPeerSend = {
  bindingName: string;
  targetChatId: number;
  targetLabel: string;
  delegationId: string;
  text: string;
};

/** Invocation- and step-staged delegation effects committed atomically inside commitAgentStep. */
export type StagedDelegationBatch = {
  spawns: StagedAgentSpawn[];
  sends: StagedPeerSend[];
};

/** Private cursor advance produced by waitForAgents and persisted atomically inside commitAgentStep. */
export type WaitForAgentsObservation = {
  chatId: number;
  sequence: number;
  disposition: SpawnedAgentOutcome["status"];
};

/** Public output recorded on a waitForAgents AiToolCall, derived directly from the shared API. */
export type WaitForAgentsOutput = NonNullable<Extract<AiToolCall, { toolName: "waitForAgents" }>["output"]>;

/** Reserved env binding name exposed to non-delegated chats for spawning parallel agents. */
export const AGENTS_BINDING_NAME = "AGENTS";

/** Shared formatter for messages delivered via sendMessage() (live step delivery and replay). */
export function formatFromAgentMessage(label: string, text: string): string {
  return `[Message from ${label}]:\n${text}`;
}

/** Concise summary of a queued text message for admin inspection (redacted at metadata level). */
export function summarizeQueuedText(text: string): string {
  return text.length <= 100 ? text : `${text.slice(0, 97)}...`;
}

/** True when a PendingAgentCallRecord is a plain text delivery rather than an RPC callback. */
export function isTextPendingCall(
    record: PendingAgentCallRecord): record is Extract<PendingAgentCallRecord, { kind: "text" }> {
  return record.kind === "text";
}

export type DecisionSummary =
  | { kind: "webFetch" | "action" | "connection"; pending: boolean; denied: boolean }
  | null
  | undefined;

/**
 * Locate the earliest human takeover boundary on a genuinely pre-upgrade Gadget-spawned chat (one
 * lacking both `humanTakeoverOutcome` and `lastAutomatedTaskSeq`). Treats both direct human
 * messages and pre-upgrade human-authored Retry/Continue `agentNudge`s as takeover boundaries,
 * returning `undefined` immediately on post-upgrade chats so their live fast path stays O(1).
 */
export function findLegacyHumanTakeoverSeq(
    storage: OverseerStorage, chatId: number): number | undefined {
  const context = storage.chatContext.get(chatId);
  if (context?.humanTakeoverOutcome !== undefined) return undefined;
  if (context?.spawnerConfig === undefined || context.lastAutomatedTaskSeq !== undefined) {
    return undefined;
  }
  const prefix = chatKeyPrefix(chatId);
  for (const msg of storage.chats.list({ prefix })) {
    if (msg.type === "message" && msg.author.type === "user" && msg.fromAgent === undefined) {
      return msg.sequence;
    }
    if (msg.type === "agentNudge" && msg.author.type === "user") {
      return msg.sequence;
    }
  }
  return undefined;
}

/**
 * Derive a spawned chat's current task-scoped outcome from authoritative storage state.
 *
 * When a human has prompted, steered, or retried this chat directly, returns the frozen outcome
 * captured before that human takeover so earlier `SpawnedAgent` handles never read subsequent
 * human conversation.
 */
export function deriveSpawnedAgentOutcome(
    storage: OverseerStorage,
    chatId: number,
    decision: DecisionSummary,
    opts: {
      afterSeq?: number;
      hasQueuedWork?: boolean;
      ignoreActiveState?: boolean;
      compactionActive?: boolean;
    } = {})
    : { outcome: SpawnedAgentOutcome; sequence: number } {
  const meta = storage.chatMeta.get(chatId);
  if (!meta) {
    return { outcome: { status: "failed", error: "Chat was deleted." }, sequence: 0 };
  }

  const context = storage.chatContext.get(chatId);
  // Once a human has prompted or steered this spawned chat, the handle stays permanently frozen
  // on the pre-human automated outcome so subsequent human conversation is never exposed.
  if (context?.humanTakeoverOutcome !== undefined) {
    return {
      outcome: context.humanTakeoverOutcome.outcome,
      sequence: context.humanTakeoverOutcome.frozenAtSeq,
    };
  }

  const hasActiveRecord = storage.activeAgents.get(chatId) !== undefined;
  const prefix = chatKeyPrefix(chatId);
  const firstHumanSeq = findLegacyHumanTakeoverSeq(storage, chatId);

  const taskActive = meta.activeAgent !== undefined && !opts.compactionActive;

  // Fast path: an active task turn or queued runnable work with no pending decision (and no prior
  // pre-upgrade human message) needs no reverse log scan.
  if (!opts.ignoreActiveState &&
      firstHumanSeq === undefined &&
      !(decision && decision.pending && hasActiveRecord) &&
      (taskActive || opts.hasQueuedWork)) {
    return { outcome: { status: "running" }, sequence: 0 };
  }

  const taskStartSeq = firstHumanSeq !== undefined
      ? 0
      : (opts.afterSeq ?? context?.lastAutomatedTaskSeq ?? 0);

  // Inspect only the newest terminal segment in reverse so an old retried error does not shadow
  // a later successful reply. For chat-delegated workers, keep all non-empty assistant replies
  // emitted within the task (oldest to newest) so a brief follow-up after an inbound peer message
  // never hides earlier findings (e.g. batch/invoice IDs from turn 1 before a peer revision).
  const isDelegatedWorker = context?.delegation !== undefined;
  let lastSequence = 0;
  let repliesReverse: string[] = [];
  let lastReplySeq = -1;
  let terminalError: { message: string; code?: string } | undefined;
  let ignoredCompactionError = false;
  let sawNewerSuccess = false;
  let sawNewerTaskEvent = false;

  for (const msg of storage.chats.list({ prefix, reverse: true })) {
    if (firstHumanSeq !== undefined && msg.sequence >= firstHumanSeq) continue;
    const isCompactCommand = msg.type === "slashCommand" &&
        msg.request.id.builtin && msg.request.id.commandId === "compact";
    if (!isCompactCommand && lastSequence === 0) lastSequence = msg.sequence;
    if (msg.sequence < taskStartSeq) break;
    if (msg.type === "message" && msg.author.type === "agent") {
      sawNewerTaskEvent = true;
      const trimmed = msg.message.trim();
      if (trimmed !== "") {
        if (lastReplySeq < 0) lastReplySeq = msg.sequence;
        repliesReverse.push(msg.message);
      }
      if (terminalError === undefined) sawNewerSuccess = true;
      if (!isDelegatedWorker && repliesReverse.length > 0) break;
    } else if (msg.type === "error") {
      if (!sawNewerSuccess && terminalError === undefined) {
        terminalError = { message: msg.message, code: msg.code };
      }
    } else if (isCompactCommand) {
      // A manual `/compact` turn is workspace maintenance, not part of the automated task:
      // exclude it (and any contiguous maintenance error/nudge recorded after it when no newer
      // task message or callback arrived) from the observation watermark and outcome.
      if (!sawNewerTaskEvent) {
        lastSequence = 0;
        if (terminalError !== undefined) {
          terminalError = undefined;
          ignoredCompactionError = true;
        }
      }
    } else if (msg.type === "agentNudge") {
      // When lastAutomatedTaskSeq is recorded (all post-upgrade spawner tasks and delegated
      // workers), taskStartSeq already bounds the scan and human Retry freezes
      // humanTakeoverOutcome beforehand, so an approval-resumption nudge must not drop an
      // earlier partial reply from the same task.
      if (!isDelegatedWorker && context?.lastAutomatedTaskSeq === undefined &&
          (sawNewerSuccess || terminalError !== undefined)) {
        break;
      }

    } else if (msg.type === "message" || msg.type === "agentCallback" || msg.type === "slashCommand") {
      sawNewerTaskEvent = true;
      if (context?.lastAutomatedTaskSeq === undefined && !isDelegatedWorker && (
          msg.type === "agentCallback" ||
          (msg.type === "message" && !msg.steered && msg.author.type === "gadget"))) {
        // On legacy pre-upgrade spawner chats (no lastAutomatedTaskSeq), stop at the most recent
        // automated task boundary so an earlier task's reply is never attached to a newer callback
        // that failed or was interrupted before producing text.
        break;
      }
    }

  }

  const lastReply = repliesReverse.length > 0
      ? repliesReverse.toReversed().join("\n\n")
      : undefined;



  // Pre-upgrade human takeover: ignore post-takeover active/decision state and return the
  // pre-human terminal outcome directly.
  if (firstHumanSeq !== undefined) {
    if (terminalError !== undefined) {
      return {
        outcome: terminalError.code === "stopped"
          ? { status: "stopped", ...(lastReply !== undefined ? { lastReply } : {}) }
          : { status: "failed", error: terminalError.message, ...(lastReply !== undefined ? { lastReply } : {}) },
        sequence: firstHumanSeq,
      };
    }
    return {
      outcome: {
        status: lastReply !== undefined ? "idle" : "stopped",
        ...(lastReply !== undefined ? { lastReply } : {}),
      },
      sequence: firstHumanSeq,
    };
  }

  if (!opts.ignoreActiveState) {
    if (decision && decision.pending && hasActiveRecord) {
      return {
        outcome: {
          status: "awaiting_decision",
          kind: decision.kind,
          ...(lastReply !== undefined ? { lastReply } : {}),
        },
        sequence: lastSequence,
      };
    }
    if (taskActive || opts.hasQueuedWork) {
      return { outcome: { status: "running" }, sequence: lastSequence };
    }
  } else if ((decision && decision.pending && hasActiveRecord) ||
      taskActive || opts.hasQueuedWork) {
    // Human takeover during an active turn or decision pause freezes a terminal pre-human
    // snapshot preserving all task-scoped automated replies collected above.
    return {
      outcome: {
        status: "stopped",
        ...(lastReply !== undefined ? { lastReply } : {}),
      },
      sequence: lastSequence,
    };
  }
  if (decision && decision.denied) {
    return {
      outcome: {
        status: "decision_denied",
        ...(lastReply !== undefined ? { lastReply } : {}),
      },
      sequence: lastSequence,
    };
  }
  const stoppedForCurrentTask = context?.stoppedAtSeq !== undefined &&
      context.stoppedAtSeq >= taskStartSeq &&
      lastReplySeq < context.stoppedAtSeq;
  if (context?.delegationClosed === true || stoppedForCurrentTask) {
    return {
      outcome: {
        status: "stopped",
        ...(lastReply !== undefined ? { lastReply } : {}),
      },
      sequence: Math.max(lastSequence, context?.stoppedAtSeq ?? 0),
    };
  }

  if (terminalError !== undefined) {
    if (terminalError.code === "stopped") {
      return {
        outcome: {
          status: "stopped",
          ...(lastReply !== undefined ? { lastReply } : {}),
        },
        sequence: lastSequence,
      };
    }
    return {
      outcome: {
        status: "failed",
        error: terminalError.message,
        ...(lastReply !== undefined ? { lastReply } : {}),
      },
      sequence: lastSequence,
    };
  }
  if (meta.lastTurnFailed && !ignoredCompactionError) {
    return {
      outcome: {
        status: "failed",
        error: "Agent turn failed.",
        ...(lastReply !== undefined ? { lastReply } : {}),
      },
      sequence: lastSequence,
    };
  }
  return {
    outcome: {
      status: "idle",
      ...(lastReply !== undefined ? { lastReply } : {}),
    },
    sequence: lastSequence,
  };
}

/** True when `task` has reached a status/sequence transition not yet observed by `waitForAgents`. */
export function hasUnobservedTaskTransition(
    task: TrackedSpawnedTaskRecord,
    current: { outcome: SpawnedAgentOutcome; sequence: number }): boolean {
  if (current.outcome.status === "running") return false;
  if (task.lastObserved === undefined) return true;
  return current.sequence > task.lastObserved.sequence ||
      current.outcome.status !== task.lastObserved.disposition;
}

/**
 * Validate a binding name chosen inside `grants` for a spawned agent, reusing the shared
 * `validateBindingName` rules (which also reject prototype keys and JS keywords) plus reserved
 * automatic env bindings (`GIT`, `AGENTS`).
 */
export function validateGrantBindingName(name: string): void {
  const err = validateBindingName(name);
  if (err !== undefined) {
    throw new Error(`Invalid grant binding name ${JSON.stringify(name)}: ${err}`);
  }
  if (name === "GIT" || name === AGENTS_BINDING_NAME) {
    throw new Error(`Grant binding name ${JSON.stringify(name)} is reserved.`);
  }
}

/**
 * Truncate text to at most `limit` chars while preserving both head (turn-1 findings) and tail
 * (later peer revisions) around an explicit truncation notice.
 */
function truncateHeadTail(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= 40) return text.slice(0, Math.max(0, limit));
  const notice = `\n...[truncated ${text.length - limit} chars]...\n`;
  const keep = Math.max(0, limit - notice.length);
  const head = Math.floor(keep * 0.45);
  const tail = keep - head;
  return `${text.slice(0, head)}${notice}${text.slice(text.length - tail)}`;
}

/**
 * Bound a single `SpawnedAgentOutcome` before persisting it inside `chatContext` (e.g. on human
 * takeover) so arbitrarily long multi-turn worker histories never exceed the DO storage value cap.
 */
export function boundSpawnedAgentOutcome(
    outcome: SpawnedAgentOutcome, maxReplyChars: number): SpawnedAgentOutcome {
  if (outcome.status === "running") return outcome;
  const { lastReply, ...rest } = outcome;
  const boundedReply = lastReply !== undefined && maxReplyChars > 0
      ? truncateHeadTail(lastReply, maxReplyChars)
      : undefined;
  if (rest.status === "failed") {
    return {
      ...rest,
      error: truncateHeadTail(rest.error, Math.min(Math.max(maxReplyChars, 64), 512)),
      ...(boundedReply !== undefined ? { lastReply: boundedReply } : {}),
    };
  }
  return {
    ...rest,
    ...(boundedReply !== undefined ? { lastReply: boundedReply } : {}),
  };
}

/**
 * Bound a `waitForAgents` result so its serialized JSON (both model-visible and persisted on
 * `AiToolCall.output`) is guaranteed to stay within `maxChars`. Preserves head and tail of long
 * worker replies; if even compact metadata for every lane cannot fit, prioritizes lanes in
 * `priorityTokens` (e.g. unobserved transitions that woke the wait) first and omits trailing lanes
 * so callers advance `pendingWaitObservations` only for disclosed lanes.
 */
export function boundWaitForAgentsOutput(
    output: WaitForAgentsOutput,
    maxChars: number,
    priorityTokens?: ReadonlySet<string>): {
      output: WaitForAgentsOutput;
      includedTokens: Set<string>;
    } {
  if (JSON.stringify(output).length <= maxChars) {
    return { output, includedTokens: new Set(output.agents.map(a => a.token)) };
  }

  // Place waking/unobserved transitions first whenever truncation occurs so the lane that woke
  // waitForAgents always gets first claim on the budget and can advance its observation cursor.
  const orderedAgents = priorityTokens && priorityTokens.size > 0
      ? [
        ...output.agents.filter(a => priorityTokens.has(a.token)),
        ...output.agents.filter(a => !priorityTokens.has(a.token)),
      ]
      : output.agents;

  const applyBudget = (
      agents: WaitForAgentsOutput["agents"],
      perAgentLimit: number,
      titleLimit: number): WaitForAgentsOutput => ({
    reason: output.reason,
    agents: agents.map((agent) => {
      const title = truncateHeadTail(agent.title, titleLimit);
      const boundedOutcome = boundSpawnedAgentOutcome(agent.outcome, perAgentLimit);
      return { ...agent, title, outcome: boundedOutcome };
    }),
  });

  const replyCount = Math.max(
      1, orderedAgents.filter(a => a.outcome.status !== "running" && a.outcome.lastReply).length);
  let budget = Math.max(128, Math.floor((maxChars - 1024) / replyCount));
  let bounded = applyBudget(orderedAgents, budget, 120);
  while (JSON.stringify(bounded).length > maxChars && budget > 32) {
    budget = Math.max(32, Math.floor(budget * 0.65));
    bounded = applyBudget(orderedAgents, budget, 120);
  }
  if (JSON.stringify(bounded).length > maxChars) {
    // Zero-reply metadata-only fallback: boundSpawnedAgentOutcome(outcome, 0) omits `lastReply`.
    bounded = applyBudget(orderedAgents, 0, 80);
  }
  if (JSON.stringify(bounded).length > maxChars) {
    const fitted: WaitForAgentsOutput["agents"] = [];
    for (const agent of bounded.agents) {
      const candidate: WaitForAgentsOutput = { reason: bounded.reason, agents: [...fitted, agent] };
      if (JSON.stringify(candidate).length > maxChars) break;
      fitted.push(agent);
    }
    bounded = { reason: bounded.reason, agents: fitted };
  }
  return { output: bounded, includedTokens: new Set(bounded.agents.map(a => a.token)) };
}

/** Compact agent-facing docs for `env.AGENTS` and `env.<GADGET>.code.snapshot()` in executeCode. */
export const CHAT_AGENTS_EXECUTE_CODE_DOCS = `
* \`env.AGENTS\` lets this chat spawn parallel specialist agents using this chat's model without requesting a connection:
  - Workers cannot see this chat's history. Include every relevant requirement, exact constant, schema, rate table, and expected output format directly in each lane's prompt.
  - \`const lane = env.AGENTS.create(title)\` creates a provisional handle with \`lane.sender()\` (a send-only peer capability for other lanes) and \`lane.start({ prompt, grants })\`.
  - \`grants\` MUST be a plain object mapping binding names to capabilities (NOT an array). Workers already receive \`env.GIT\` automatically, so do not pass \`GIT: env.GIT\` in \`grants\`:
    \`laneA.start({ prompt: "...", grants: { CONTEXT: env.CONTEXT, VAULT_CODE: await env.VAULT_API.code.snapshot(), peerB: laneB.sender() } });\`

  - Shorthand for independent lanes: \`env.AGENTS.spawn(title, { prompt, grants: { CONTEXT: env.CONTEXT } })\`.
  - For code-authoring builds, ask each worker to write named ES modules (\`export function ...\`) in its private worktree, commit with \`await env.<WORKTREE>.commit(message)\`, and return the commit OID so you can read via \`(await env.GIT.newWorktree(oid)).readFile(path)\` and integrate into the Gadget.
  - After spawning in \`executeCode\`, call \`waitForAgents\` in your next step to collect outcomes.
  - Spawned agents can read granted bindings/snapshots, work in private worktrees, and message peers directly via \`await env.<peerName>.sendMessage(text)\`. They cannot edit Gadgets directly.
`.trim();




/** Compact agent-facing docs for peer message senders mounted in a chat-spawned worker's env. */
export function formatPeerSendersPrompt(peerNames: readonly string[]): string {
  if (peerNames.length === 0) return "";
  const list = peerNames.map(name => `\`env.${name}.sendMessage(text)\``).join(", ");
  return (
    `# Peer Agents\n\n` +
    `You have direct peer message senders in \`executeCode\`: ${list}. ` +
    `Call \`await env.<peer>.sendMessage(text)\` whenever your findings affect that peer; ` +
    `messages arrive directly in the peer's turn (or wake it if idle) without going through the parent chat. ` +
    `Messages delivered to you from other lanes appear prefixed with \`[Message from <label>]:\`.`
  );
}


