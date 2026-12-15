// Helpers and types for chat-spawned agents on top of SpawnedAgent and PendingAgentCallRecord.

import type {
  AiChatMessage, SpawnedAgentOutcome, WorkpieceId,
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

/** Public output recorded on a waitForAgents AiToolCall. */
export type WaitForAgentsOutput = {
  reason: "settled" | "message" | "steered" | "status";
  agents: Array<{
    token: string;
    chatId: number;
    title: string;
    outcome: SpawnedAgentOutcome;
  }>;
};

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
    afterSeq?: number): { outcome: SpawnedAgentOutcome; sequence: number } {
  const meta = storage.chatMeta.get(chatId);
  if (!meta) {
    return { outcome: { status: "failed", error: "Chat was deleted." }, sequence: 0 };
  }

  const context = storage.chatContext.get(chatId);
  const taskStartSeq = afterSeq ?? context?.lastAutomatedTaskSeq ?? 0;

  // If a human prompted this chat after the task started, stay frozen at the pre-human outcome.
  if (context?.frozenTaskOutcome !== undefined &&
      context.frozenTaskOutcome.frozenAtSeq > taskStartSeq) {
    return {
      outcome: context.frozenTaskOutcome.outcome,
      sequence: context.frozenTaskOutcome.frozenAtSeq,
    };
  }

  const prefix = chatKeyPrefix(chatId);
  let lastSequence = 0;
  let lastReply: string | undefined;
  let lastError: { message: string; code?: string } | undefined;
  let sawStoppedNudge = false;

  for (const msg of storage.chats.list({ prefix, reverse: true })) {
    if (lastSequence === 0) lastSequence = msg.sequence;
    if (msg.sequence < taskStartSeq) break;
    if (msg.type === "message" && msg.author.type === "agent") {
      if (lastReply === undefined && msg.message.trim() !== "") {
        lastReply = msg.message;
      }
    } else if (msg.type === "error" && lastError === undefined) {
      lastError = { message: msg.message, code: msg.code };
    } else if (msg.type === "agentNudge" && msg.text === undefined) {
      if (lastReply === undefined && lastError === undefined) sawStoppedNudge = true;
    }
  }

  const hasActiveRecord = storage.activeAgents.get(chatId) !== undefined;
  if (meta.activeAgent !== undefined) {
    return { outcome: { status: "running" }, sequence: lastSequence };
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
  if (decision && decision.denied) {
    return {
      outcome: {
        status: "decision_denied",
        ...(lastReply !== undefined ? { lastReply } : {}),
      },
      sequence: lastSequence,
    };
  }
  if (lastError !== undefined) {
    if (lastError.code === "stopped") {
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
        error: lastError.message,
        ...(lastReply !== undefined ? { lastReply } : {}),
      },
      sequence: lastSequence,
    };
  }
  if (sawStoppedNudge && lastReply === undefined) {
    return { outcome: { status: "stopped" }, sequence: lastSequence };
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
 * Validate a binding name chosen inside `grants` for a spawned agent. Keeps the same conservative
 * identifier rule used across chat env bindings and rejects reserved automatic bindings.
 */
export function validateGrantBindingName(name: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
    throw new Error(
        `Invalid grant binding name ${JSON.stringify(name)}: use a valid JS identifier ` +
        `(letters, digits, underscores; cannot start with a digit).`);
  }
  if (name === "GIT" || name === "AGENTS") {
    throw new Error(`Grant binding name ${JSON.stringify(name)} is reserved.`);
  }
}

/** Compact agent-facing docs for `env.AGENTS` and `env.<GADGET>.code.snapshot()` in executeCode. */
export const CHAT_AGENTS_EXECUTE_CODE_DOCS = `
* \`env.AGENTS\` lets this chat spawn parallel specialist agents using this chat's model without requesting a connection:
  - \`const lane = env.AGENTS.create(title)\` creates a provisional agent handle with \`lane.sender()\` (a send-only peer capability you can pass to other lanes) and \`lane.start({ prompt, grants })\`.
  - Pass explicit capabilities in \`grants\`: any connected resource from your \`env\` (such as \`env.CONTEXT\`), a read-only Gadget code snapshot from \`await env.<GADGET>.code.snapshot()\`, and \`otherLane.sender()\` handles for direct peer-to-peer messaging (\`await env.<peerName>.sendMessage(text)\`).
  - Shorthand for independent lanes: \`env.AGENTS.spawn(title, { prompt, grants })\`.
  - After spawning in \`executeCode\`, call \`waitForAgents\` in your next step to collect outcomes.
  - Spawned agents can read files/resources you grant them, create private worktrees with \`createWorktree\` and commit changes (\`await env.<WORKTREE>.commit(message)\` -> report commit OID so you read it via \`(await env.GIT.newWorktree(oid)).readFile(path)\`), and message peers directly. They cannot edit Gadgets directly.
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

/** Inspect whether a chat message is a user prompt that hands a spawned chat over to a human. */
export function isHumanHandoffMessage(msg: AiChatMessage): boolean {
  return msg.type === "message" && msg.author.type === "user" && msg.fromAgent === undefined;
}
