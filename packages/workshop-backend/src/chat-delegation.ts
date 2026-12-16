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
 * Derive a spawned chat's current task-scoped outcome from authoritative storage state.
 *
 * When a human has prompted this chat directly after the last automated task started, returns the
 * frozen outcome captured before that human prompt so earlier SpawnedAgent handles never read
 * subsequent human conversation.
 */
export function deriveSpawnedAgentOutcome(
    storage: OverseerStorage,
    chatId: number,
    decision: DecisionSummary,
    opts: { afterSeq?: number; hasQueuedWork?: boolean } = {})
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
  // Guard genuinely pre-upgrade Gadget-spawned chats (which lack both `humanTakeoverOutcome` and
  // `lastAutomatedTaskSeq`): locate the earliest human prompt/steer so replies after it never
  // leak back. Newly spawned chats and delegated workers always record `lastAutomatedTaskSeq` and
  // freeze `humanTakeoverOutcome` on first human intervention, keeping their live fast path O(1).
  const prefix = chatKeyPrefix(chatId);
  const isLegacyPreUpgradeSpawner = context?.spawnerConfig !== undefined &&
      context.lastAutomatedTaskSeq === undefined;
  let firstHumanSeq: number | undefined;
  if (isLegacyPreUpgradeSpawner) {
    for (const msg of storage.chats.list({ prefix })) {
      if (msg.type === "message" && msg.author.type === "user" && msg.fromAgent === undefined) {
        firstHumanSeq = msg.sequence;
        break;
      }
    }
  }

  // Fast path: an active turn or queued runnable work with no pending decision (and no prior
  // pre-upgrade human message) needs no reverse log scan.
  if (firstHumanSeq === undefined &&
      !(decision && decision.pending && hasActiveRecord) &&
      (meta.activeAgent !== undefined || opts.hasQueuedWork)) {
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
  let lastReplySeq = 0;
  let terminalError: { message: string; code?: string } | undefined;
  let sawNewerSuccess = false;

  for (const msg of storage.chats.list({ prefix, reverse: true })) {
    if (firstHumanSeq !== undefined && msg.sequence >= firstHumanSeq) continue;
    if (lastSequence === 0) lastSequence = msg.sequence;
    if (msg.sequence < taskStartSeq) break;
    if (msg.type === "message" && msg.author.type === "agent") {
      const trimmed = msg.message.trim();
      if (trimmed !== "") {
        if (lastReplySeq === 0) lastReplySeq = msg.sequence;
        repliesReverse.push(msg.message);
      }
      if (terminalError === undefined) sawNewerSuccess = true;
      if (!isDelegatedWorker && repliesReverse.length > 0) break;
    } else if (msg.type === "error") {
      if (!sawNewerSuccess && terminalError === undefined) {
        terminalError = { message: msg.message, code: msg.code };
      }
    } else if (msg.type === "agentNudge") {
      // On delegated workers, human Retry freezes humanTakeoverOutcome before writing a nudge,
      // so any nudge reached here is an approval resumption that must preserve earlier findings.
      if (!isDelegatedWorker && (sawNewerSuccess || terminalError !== undefined)) break;
    } else if (firstHumanSeq !== undefined && (

        msg.type === "agentCallback" ||
        (msg.type === "message" && !msg.steered && msg.author.type === "gadget"))) {
      // Stop at the most recent automated task boundary before the legacy human takeover so an
      // earlier task's reply is never returned for a newer interrupted automated task.
      break;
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
  if (meta.activeAgent !== undefined || opts.hasQueuedWork) {
    return { outcome: { status: "running" }, sequence: lastSequence };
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
  if (meta.lastTurnFailed) {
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

/** Compact agent-facing docs for `env.AGENTS` and `env.<GADGET>.code.snapshot()` in executeCode. */
export const CHAT_AGENTS_EXECUTE_CODE_DOCS = `
* \`env.AGENTS\` lets this chat spawn parallel specialist agents using this chat's model without requesting a connection:
  - \`const lane = env.AGENTS.create(title)\` creates a provisional handle with \`lane.sender()\` (a send-only peer capability for other lanes) and \`lane.start({ prompt, grants })\`.
  - \`grants\` MUST be a plain object mapping binding names to capabilities (NOT an array):
    \`laneA.start({ prompt: "...", grants: { CONTEXT: env.CONTEXT, VAULT_CODE: await env.VAULT_API.code.snapshot(), peerB: laneB.sender() } });\`
  - Shorthand for independent lanes: \`env.AGENTS.spawn(title, { prompt, grants: { CONTEXT: env.CONTEXT } })\`.
  - After spawning in \`executeCode\`, call \`waitForAgents\` in your next step to collect outcomes.
  - Spawned agents can read granted bindings/snapshots, create private worktrees with \`createWorktree\` and commit (\`await env.<WORKTREE>.commit(message)\` -> report commit OID for \`(await env.GIT.newWorktree(oid)).readFile(path)\`), and message peers directly via \`await env.<peerName>.sendMessage(text)\`. They cannot edit Gadgets directly.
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


