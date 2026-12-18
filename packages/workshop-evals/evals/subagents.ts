import {
  AGENT_SPAWNER_CONNECTION_ID, type ActionLogEntry, type AiChatMessage, type AiChatMetadata,
  type AiToolCall, type WorkpieceId,
} from "@gadgets/workshop-shared/api";
import { asEvidence, type EvalCheckOutcome } from "../src/task.js";
import { SubagentSnapshotError, type EvalVerifier } from "../src/verifier.js";

type AgentTextMessage = Extract<AiChatMessage, { type: "message" }>;
type AgentCallbackMessage = Extract<AiChatMessage, { type: "agentCallback" }>;
export type ObservationEntry = Extract<ActionLogEntry, { type: "observation" }>;

/** One active execution interval of a chat (from inbound wake to the last agent output before idle). */
export type ActivationInterval = {
  startedMs: number;
  endedMs: number;
};

/** One timestamped outbound peer send or inbound peer delivery event on a subagent lane. */
export type PeerEvent = {
  /**
   * Lower-bound timestamp when this event could have taken effect: for outbound sends, the start
   * of the sending step (since `commitAgentStep` stamps the agent message after tools finish,
   * whereas `deliverAgentCallback` stamps an idle recipient's callback while the tool runs).
   */
  timestampMs: number;
  sequence: number;
  text: string;
  /**
   * Present when `text` came from a recipient's `executeCode` output inspecting a truncated
   * `agentCallback` binding (`env.<bindingName>`): callers verify the matched fact was not
   * hardcoded in `sourceCode` itself.
   */
  sourceCode?: string;
  /** `agentCallback.methodName` for inbound RPC deliveries (correlates runtime-computed sends). */
  callbackMethodName?: string;
  /** Non-stdlib method names invoked by an outbound `executeCode` send (correlates runtime args). */
  methodNames?: readonly string[];
  /** Originating tool call ID (prevents one send invocation from satisfying two distinct recipients). */
  callId?: string;
  /** Non-stdlib `(receiver, method)` pairs invoked by an outbound `executeCode` send. */
  methodCalls?: readonly PeerMethodCall[];
  /** Server-authenticated sender chat ID from `AiChatMessage.fromAgent.chatId`. */
  senderChatId?: number;
  sentAtMs?: number;
};

/** One non-stdlib `(receiver, method)` invocation found in executable `executeCode` source. */
export type PeerMethodCall = {
  receiver: string;
  method: string;
};


/**
 * A non-parent chat thread observed inside the eval workspace.
 *
 * Identifying subagents as workspace chats other than the parent chat works for both current
 * AgentSpawner runs and future Overseer-backed native subagent lanes without coupling the eval
 * to any specific tool name or metadata field.
 */
export type SubagentLane = {
  chat: AiChatMetadata;
  history: AiChatMessage[];
  /** Individual active execution windows, excluding idle gaps between activations. */
  activations: ActivationInterval[];
  startedMs: number;
  endedMs: number;
  stillRunning: boolean;
  failed: boolean;
  completed: boolean;
  agentMessages: AgentTextMessage[];
  toolCalls: AiToolCall[];
  callbacks: AgentCallbackMessage[];
  /** Text of the earliest non-agent message that started the lane, or empty if none. */
  initialPromptText: string;
  /** Concatenated assistant replies written by this lane. */
  assistantText: string;
};

export type SubagentObservation = {
  parentChatId: number | undefined;
  lanes: SubagentLane[];
  completedLanes: SubagentLane[];
  stillRunningLanes: SubagentLane[];
  failedLanes: SubagentLane[];
  observations: ObservationEntry[];
  maxConcurrency: number;
  manualSpawnerRequests: number;
};

/** One named workspace source (Skill dossier or file) tracked for read isolation checks. */
export type TrackedSource = {
  id: string;
  /** Skill name or path substring expected in Context Library observations and readFile calls. */
  name: string;
  /** Unique raw body marker that only appears in tool output when the source body was returned. */
  sentinel: string;
};

const PEER_RECEIVE_TOOL =
  /^(?:hub|inbox|receive|read_?messages?|poll_?messages?|check_?inbox|wait|peer_?receive|subagent_?receive)$/i;
const PEER_SEND_TOOL =
  /^(?:send|hub|message|notify|peer_?send|subagent_?send|reply|callback|post_?message|write)$/i;

export function isPeerSendTool(toolName: string): boolean {
  return PEER_SEND_TOOL.test(toolName);
}
const NON_PEER_RECEIVERS: Record<string, true> = {
  console: true, Math: true, JSON: true, Object: true, Array: true, Number: true,
  String: true, Date: true, Promise: true, RegExp: true, Map: true, Set: true,
  Error: true, URL: true, Intl: true, crypto: true, SKILLS: true, CONTEXT: true,
  GIT: true, SCRATCH: true, ATTACHMENTS: true, WORK: true, WORKTREE: true, SPAWNER: true,
  AGENTS: true,
};
const NON_PEER_METHODS: Record<string, boolean> = {
  split: true, slice: true, trim: true, match: true, matchAll: true, replace: true,
  replaceAll: true, includes: true, startsWith: true, endsWith: true, indexOf: true,
  lastIndexOf: true, join: true, map: true, filter: true, reduce: true, forEach: true,
  find: true, findIndex: true, some: true, every: true, push: true, pop: true, shift: true,
  unshift: true, concat: true, flat: true, flatMap: true, sort: true, toSorted: true,
  toLowerCase: true, toUpperCase: true, toString: true, valueOf: true, has: true, get: true,
  set: true, delete: true, keys: true, values: true, entries: true, parse: true, stringify: true,
  log: true, warn: true, error: true, info: true, debug: true, test: true, exec: true,
  read: true, search: true, list: true, getDocument: true, getSession: true,
  listCollections: true, listDocuments: true, getAgent: true, getChatToken: true,
  spawn: true, spawnAgent: true, spawnCallable: true, create: true, start: true,
  sender: true, snapshot: true,
};


function toMs(value: Date | string | number): number {
  if (value instanceof Date) return value.getTime();
  return typeof value === "number" ? value : new Date(value).getTime();
}

function collectToolCalls(messages: readonly AiChatMessage[]): AiToolCall[] {
  return messages.flatMap(message =>
    message.type === "message" && message.toolCalls !== undefined ? message.toolCalls : []);
}

function toolCallOutputText(call: AiToolCall): string {
  const parts: string[] = [];
  if ("output" in call && call.output !== undefined) {
    parts.push(typeof call.output === "string" ? call.output : JSON.stringify(call.output));
  }
  if (call.error !== undefined) parts.push(call.error);
  return parts.join("\n");
}

function messagePayloadText(message: AiChatMessage): string {
  if (message.type === "message") return message.message;
  if (message.type === "agentCallback") {
    return `${message.methodName}(${message.argsSummary})`;
  }
  if (message.type === "agentNudge") return message.text ?? "";
  return "";
}

function isInboundTrigger(message: AiChatMessage): boolean {
  return (message.type === "message" && message.author.type !== "agent") ||
    message.type === "agentCallback" ||
    message.type === "agentNudge";
}

function isAgentOutput(message: AiChatMessage): boolean {
  return (message.type === "message" && message.author.type === "agent") ||
    message.type === "error";
}

/**
 * Segment a sorted chat log into discrete active execution windows, excluding idle gaps between
 * activations so sequential interleaved callbacks (A/B/C/A/B/C) do not look concurrent.
 */
function segmentActivations(
    sorted: readonly AiChatMessage[], chat: AiChatMetadata,
    stillRunning: boolean): ActivationInterval[] {
  const intervals: ActivationInterval[] = [];
  let pendingTriggerStart: number | undefined;
  let activeStart: number | undefined;
  let activeEnd = 0;
  let hasAgentOutput = false;

  for (const message of sorted) {
    const ts = toMs(message.timestamp);
    if (isInboundTrigger(message)) {
      if (activeStart !== undefined && hasAgentOutput) {
        intervals.push({ startedMs: activeStart, endedMs: activeEnd });
        activeStart = undefined;
        hasAgentOutput = false;
      }
      pendingTriggerStart ??= ts;
      continue;
    }
    if (isAgentOutput(message)) {
      if (activeStart === undefined) {
        activeStart = pendingTriggerStart ?? ts;
        pendingTriggerStart = undefined;
      }
      activeEnd = Math.max(activeStart, ts);
      hasAgentOutput = true;
    }
  }

  if (activeStart !== undefined && hasAgentOutput) {
    intervals.push({
      startedMs: activeStart,
      endedMs: stillRunning ? Math.max(activeEnd, toMs(chat.lastActive)) : activeEnd,
    });
  } else if (stillRunning && pendingTriggerStart !== undefined) {
    intervals.push({
      startedMs: pendingTriggerStart,
      endedMs: Math.max(pendingTriggerStart, toMs(chat.lastActive)),
    });
  }
  return intervals;
}

/** Build one normalized SubagentLane summary from a child chat's metadata and full history. */
export function summarizeSubagentLane(
    chat: AiChatMetadata, history: AiChatMessage[]): SubagentLane {
  const sorted = history.toSorted((a, b) => a.sequence - b.sequence);
  const agentMessages = sorted.filter(
      (message): message is AgentTextMessage =>
        message.type === "message" && message.author.type === "agent");
  const callbacks = sorted.filter(
      (message): message is AgentCallbackMessage => message.type === "agentCallback");
  const toolCalls = collectToolCalls(sorted);

  const stillRunning = chat.activeAgent !== undefined;
  let endedOnError = false;
  for (let i = sorted.length - 1; i >= 0; i--) {
    const message = sorted[i]!;
    if (message.type === "message" && message.author.type === "agent" &&
        message.message.trim() !== "") {
      break;
    }
    if (message.type === "error") {
      endedOnError = true;
      break;
    }
  }
  const failed = chat.lastTurnFailed === true || endedOnError;
  const completed = !stillRunning && !failed && chat.awaitingDecision !== true && agentMessages.length > 0;

  const activations = segmentActivations(sorted, chat, stillRunning);
  const startedMs = activations.length > 0
    ? Math.min(...activations.map(interval => interval.startedMs))
    : toMs(chat.started);
  const endedMs = activations.length > 0
    ? Math.max(...activations.map(interval => interval.endedMs))
    : Math.max(startedMs, toMs(chat.lastActive));

  // Only a non-agent text message is an initial setup prompt; a callable lane created by
  // `spawnAgent()`/`spawnCallable()` starts empty and its very first record is a peer callback.
  const firstSetupIndex = sorted.findIndex(
      message => message.type === "message" && message.author.type !== "agent");
  const initialPromptText = firstSetupIndex >= 0
    ? messagePayloadText(sorted[firstSetupIndex]!)
    : "";

  const assistantText = agentMessages.map(message => message.message).join("\n");

  return {
    chat,
    history: sorted,
    activations,
    startedMs,
    endedMs,
    stillRunning,
    failed,
    completed,
    agentMessages,
    toolCalls,
    callbacks,
    initialPromptText,
    assistantText,
  };
}

/**
 * Inbound peer deliveries arriving into a lane after its initial spawn prompt.
 *
 * Includes `agentCallback`, `agentNudge`, non-initial non-agent messages, dedicated peer-receive
 * tools, and outputs of `executeCode` calls that inspect a recorded `agentCallback`'s
 * `bindingName` (necessary because `summarizeArgs` truncates callback strings over 100 chars).
 * Arbitrary `executeCode` stdout (`console.log`) without a callback binding is excluded.
 */
/**
 * Replace JS comments and string/template literal bodies with spaces so method-call scanning
 * ignores spawn prompts and TypeScript doc comments (e.g. `/** Gateway calls billing.onGateway() *\/`).
 */
export function stripJsStringsAndComments(
    code: string,
    options?: { preserveStaticBracketKeys?: boolean }): string {
  const preserveStaticBracketKeys = options?.preserveStaticBracketKeys === true;
  let out = "";
  let i = 0;
  let lastNonWs = "";
  while (i < code.length) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < code.length && code[i] !== "\n") i++;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "/" && (lastNonWs === "" || "(=,:![!&|?{};\n".includes(lastNonWs))) {
      // Skip regex literal (including `[...]` character classes and `\/` escapes) so quotes
      // inside a regex like `doc.replace(/"/g, "")` do not start a fake string literal.
      i++;
      let inClass = false;
      while (i < code.length && (inClass || code[i] !== "/")) {
        if (code[i] === "\\") { i += 2; continue; }
        if (code[i] === "[") inClass = true;
        else if (code[i] === "]") inClass = false;
        else if (code[i] === "\n") break;
        i++;
      }
      if (i < code.length && code[i] === "/") i++;
      out += " ";
      lastNonWs = ")";
      continue;
    }
    if (preserveStaticBracketKeys && ch === "[" && /[A-Za-z0-9_$)\]]/.test(lastNonWs)) {
      // Normalize static identifier bracket lookups `obj["prop"]` to `obj.prop` while keeping
      // string literals, comments, and regex literals fully stripped.
      const staticKey = /^\[\s*(['"`])([A-Za-z_$][\w$]*)\1\s*\]/.exec(code.slice(i));
      if (staticKey !== null) {
        out += `.${staticKey[2]}`;
        lastNonWs = staticKey[2]!.slice(-1);
        i += staticKey[0].length;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === "\\") i += 2;
        else i++;
      }
      i++;
      out += " ";
      lastNonWs = ")";
      continue;
    }
    out += ch;
    if (!/\s/.test(ch) || ch === "\n") lastNonWs = ch;
    i++;
  }
  return out;
}

export function inboundPeerDeliveries(lane: SubagentLane): PeerEvent[] {
  const firstSetupIndex = lane.history.findIndex(
      message => message.type === "message" && message.author.type !== "agent");
  const events: PeerEvent[] = [];
  // Track ONLY truncated callbacks (`...` from summarizeArgs's 100-char limit); untruncated
  // callbacks already contain their complete payload in `argsSummary`, so binding-derived
  // executeCode outputs must not let a recipient mix its own local dossier fields into them.
  const truncatedCallbackBindings: Array<{
    bindingName: string;
    methodName: string;
    timestampMs: number;
    sequence: number;
  }> = [];

  lane.history.forEach((message, index) => {
    if (index === firstSetupIndex) return;

    const timestampMs = toMs(message.timestamp);
    if (message.type === "agentCallback") {
      const text = messagePayloadText(message);
      if (text !== "") {
        events.push({
          timestampMs,
          sequence: message.sequence,
          text,
          callbackMethodName: message.methodName,
        });
      }
      if (message.bindingName !== undefined && message.argsSummary.includes("...")) {
        truncatedCallbackBindings.push({
          bindingName: message.bindingName,
          methodName: message.methodName,
          timestampMs,
          sequence: message.sequence,
        });
      }
      return;
    }
    if (message.type === "agentNudge") {
      const text = messagePayloadText(message);
      if (text !== "") events.push({ timestampMs, sequence: message.sequence, text });
      return;
    }
    if (message.type === "message") {
      if (message.author.type !== "agent") {
        if (message.message !== "") {
          events.push({
            timestampMs,
            sequence: message.sequence,
            text: message.message,
            ...(message.fromAgent?.chatId !== undefined ? { senderChatId: message.fromAgent.chatId } : {}),
            ...(message.fromAgent?.sentAt !== undefined ? { sentAtMs: toMs(message.fromAgent.sentAt) } : {}),
          });
        }
        return;
      }
      for (const call of message.toolCalls ?? []) {
        if (call.error !== undefined) continue;
        if (PEER_RECEIVE_TOOL.test(call.toolName)) {
          const output = toolCallOutputText(call);
          if (output !== "") events.push({ timestampMs, sequence: message.sequence, text: output });
          continue;
        }
        if (call.toolName === "executeCode" && truncatedCallbackBindings.length > 0) {
          const output = toolCallOutputText(call);
          if (output === "") continue;
          // Exclude scripts that also read a local Skills/Context source so the lane's own
          // dossier body cannot masquerade as text delivered by a peer callback.
          if (/\b(?:CONTEXT|SKILLS|readFile)\b|\.(?:read|getDocument|getSkill|readSkill|search)\s*\(/i.test(
              call.input.code) || /\bEND_MARKER:/.test(output)) {
            continue;
          }
          const matchingBinding = truncatedCallbackBindings.find(
              binding => new RegExp(`\\b${binding.bindingName}\\b`).test(call.input.code));
          if (matchingBinding !== undefined) {
            events.push({
              timestampMs: matchingBinding.timestampMs,
              sequence: matchingBinding.sequence,
              text: output,
              sourceCode: call.input.code,
              callbackMethodName: matchingBinding.methodName,
            });
          }
        }
      }
    }
  });

  return events;
}

export function peerMethodCallsInCode(code: string): PeerMethodCall[] {
  // Match `receiver.method(`, `receiver.getAgent().method(`, and static bracket forms like
  // `env["BILLING"].onGateway(` in executable code only, ignoring comments, string/regex
  // literals, and non-peer receivers/methods.
  const stripped = stripJsStringsAndComments(code, { preserveStaticBracketKeys: true });
  const calls: PeerMethodCall[] = [];
  const seen = new Set<string>();
  const pattern =
    /(?:\b(?:env|peers)\.)?([A-Za-z_$][\w$]*)(?:\s*\.\s*getAgent\s*\(\s*\))?\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/g;
  for (const match of stripped.matchAll(pattern)) {
    const receiver = match[1];
    const method = match[2];
    if (receiver !== undefined && method !== undefined &&
        !Object.hasOwn(NON_PEER_RECEIVERS, receiver) &&
        !Object.hasOwn(NON_PEER_METHODS, method)) {
      const key = `${receiver}.${method}`;
      if (!seen.has(key)) {
        seen.add(key);
        calls.push({ receiver, method });
      }
    }
  }
  return calls;
}

/**
 * Outbound peer send calls made by a lane (successful messaging tool calls or non-stdlib
 * peer RPC invocations inside `executeCode`).
 *
 * Uses the previous history entry's timestamp as the send step's lower-bound start time, because
 * `commitAgentStep` timestamps the sender's agent message after tools finish while an idle
 * recipient's `agentCallback` is stamped while the tool is still executing.
 */
export function outboundPeerSends(lane: SubagentLane): PeerEvent[] {
  const events: PeerEvent[] = [];
  lane.history.forEach((message, index) => {
    if (message.type !== "message" || message.author.type !== "agent") return;
    const messageMs = toMs(message.timestamp);
    const prev = index > 0 ? lane.history[index - 1] : undefined;
    const stepStartedMs = prev !== undefined
      ? Math.min(toMs(prev.timestamp), messageMs)
      : Math.min(toMs(lane.chat.started), messageMs);
    for (const call of message.toolCalls ?? []) {
      if (call.error !== undefined) continue;
      if (call.toolName === "executeCode") {
        const methodCalls = peerMethodCallsInCode(call.input.code);
        if (methodCalls.length === 0) continue;
        events.push({
          timestampMs: stepStartedMs,
          sequence: message.sequence,
          text: call.input.code,
          callId: call.toolCallId,
          methodNames: [...new Set(methodCalls.map(entry => entry.method))],
          methodCalls,
        });
      } else if (PEER_SEND_TOOL.test(call.toolName)) {
        events.push({
          timestampMs: stepStartedMs,
          sequence: message.sequence,
          text: JSON.stringify(call.input),
          callId: call.toolCallId,
          methodNames: [],
        });

      }
    }
  });
  return events;
}

export type PeerFieldRequirement = {
  id: string;
  pattern: RegExp;
  /** Optional unit-aware matcher used instead of `pattern.test` when provided. */
  match?: (text: string) => boolean;
};

function matchesPeerField(field: PeerFieldRequirement, text: string): boolean {
  return field.match !== undefined ? field.match(text) : field.pattern.test(text);
}

export type PeerHandoffEvidence = {
  ok: boolean;
  sentMs: number | null;
  deliveredMs: number | null;
  missingFields: string[];
  relayedByParent: boolean;
};

/**
 * Extract the raw argument slices `(...)` of outbound send/spawn calls in an `executeCode` script
 * (ignoring `console.log(...)` and other local helper calls), keeping string literals intact inside
 * each extracted call's arguments.
 */
export type OutboundCallSpan = {
  method: string;
  argsText: string;
};

/**
 * Extract `const`/`let`/`var` variable initializer expressions from comment-free JS, balancing
 * `{}`, `[]`, and `()` across newlines while respecting quoted and template strings.
 */
export function extractDeclaredVarInits(
    noComments: string): Array<{ name: string; rhs: string }> {
  const results: Array<{ name: string; rhs: string }> = [];
  const stmtRe = /\b(?:const|let|var)\b/g;
  for (const stmtMatch of noComments.matchAll(stmtRe)) {
    let i = stmtMatch.index! + stmtMatch[0].length;
    while (i < noComments.length) {
      while (i < noComments.length && /\s/.test(noComments[i]!)) i++;
      const identMatch = /^([A-Za-z_$][\w$]*)\s*=(?!=)/.exec(noComments.slice(i));
      if (!identMatch) break;
      const name = identMatch[1]!;
      i += identMatch[0].length;
      while (i < noComments.length && /\s/.test(noComments[i]!)) i++;
      const start = i;
      let depth = 0;
      let quote: string | undefined;
      let stoppedOnComma = false;
      for (; i < noComments.length; i++) {
        const ch = noComments[i]!;
        if (quote !== undefined) {
          if (ch === "\\") {
            i++;
          } else if (ch === quote) {
            quote = undefined;
          }
          continue;
        }
        if (ch === "'" || ch === "\"" || ch === "`") {
          quote = ch;
          continue;
        }
        if (ch === "{" || ch === "[" || ch === "(") {
          depth++;
        } else if (ch === "}" || ch === "]" || ch === ")") {
          if (depth === 0) break;
          depth--;
        } else if (depth === 0 && ch === ",") {
          stoppedOnComma = true;
          break;
        } else if (depth === 0 && ch === ";") {
          break;
        } else if (depth === 0 && ch === "\n") {
          const prev = noComments.slice(start, i).trimEnd();
          const tail = noComments.slice(i + 1).trimStart();
          const continues =
            /[+\-*/%&|^?:=([]$/.test(prev) ||
            /^[?.+\-*/%&|^:)]/.test(tail);
          if (!continues) break;
        }
      }
      const rhs = noComments.slice(start, i).trim();
      if (rhs !== "") results.push({ name, rhs });
      if (!stoppedOnComma) break;
      i++; // advance past top-level comma to next declarator in the same statement
    }
  }
  return results;
}

export function extractOutboundCallArgSpans(
    code: string): { spans: OutboundCallSpan[]; noComments: string } {
  const spans: OutboundCallSpan[] = [];
  const callStartPattern =
    /(?:([A-Za-z_$][\w$]*)(?:\s*\[\s*(['"`])([A-Za-z_$][\w$]*)\2\s*\])?(?:\s*\.\s*getAgent\s*\(\s*\))?\s*(?:\.\s*([A-Za-z_$][\w$]*)|\[\s*(['"`])([A-Za-z_$][\w$]*)\5\s*\])|\b(spawn(?:Agent|Callable)?|start|send(?:Message|[A-Z]\w*)?|notify\w*|relay\w*|forward\w*|postMessage|deliver\w*))\s*\(/gi;
  const isOutboundCall = (receiver: string | undefined, method: string | undefined, bare: string | undefined): boolean => {
    if (bare !== undefined) return true;
    if (receiver === undefined || method === undefined) return false;
    if (/^(?:spawn(?:Agent|Callable)?|start|send(?:Message|[A-Z]\w*)?|notify\w*|relay\w*|forward\w*|postMessage|deliver\w*)$/i.test(method)) {
      return !Object.hasOwn(NON_PEER_RECEIVERS, receiver) || receiver === "SPAWNER" || receiver === "AGENTS";
    }
    return !Object.hasOwn(NON_PEER_RECEIVERS, receiver) && !Object.hasOwn(NON_PEER_METHODS, method);
  };

  // Build two same-length views in one pass: `masked` blanks comments, regexes, and string bodies
  // for syntax/call matching; `noComments` blanks only comments so extracted argument slices keep
  // string literals verbatim while excluding comments such as `/* corr-9b4e */`.
  const maskedChars = code.split("");
  const noCommentChars = code.split("");
  let i = 0;
  let lastNonWs = "";
  while (i < code.length) {
    const ch = code[i]!;
    const next = code[i + 1];
    if (ch === "/" && next === "/") {
      const start = i;
      i += 2;
      while (i < code.length && code[i] !== "\n") i++;
      for (let k = start; k < i; k++) {
        maskedChars[k] = " ";
        noCommentChars[k] = " ";
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      const start = i;
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) i++;
      i = Math.min(code.length, i + 2);
      for (let k = start; k < i; k++) {
        maskedChars[k] = " ";
        noCommentChars[k] = " ";
      }
      continue;
    }
    if (ch === "/" && (lastNonWs === "" || "(=,:![!&|?{};\n".includes(lastNonWs))) {
      const start = i;
      i++;
      let inClass = false;
      while (i < code.length && (inClass || code[i] !== "/")) {
        if (code[i] === "\\") { i += 2; continue; }
        if (code[i] === "[") inClass = true;
        else if (code[i] === "]") inClass = false;
        else if (code[i] === "\n") break;
        i++;
      }
      if (i < code.length && code[i] === "/") i++;
      for (let k = start; k < i; k++) maskedChars[k] = " ";
      lastNonWs = ")";
      continue;
    }
    if (ch === "[" && /[A-Za-z0-9_$)\]]/.test(lastNonWs)) {
      const staticKey = /^\[\s*(['"`])([A-Za-z_$][\w$]*)\1\s*\]/.exec(code.slice(i));
      if (staticKey !== null) {
        lastNonWs = "]";
        i += staticKey[0].length;
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      const start = i;
      i++;
      while (i < code.length && code[i] !== quote) {
        if (code[i] === "\\") i += 2;
        else i++;
      }
      i = Math.min(code.length, i + 1);
      for (let k = start; k < i; k++) maskedChars[k] = " ";
      lastNonWs = ")";
      continue;
    }
    if (!/\s/.test(ch) || ch === "\n") lastNonWs = ch;
    i++;
  }
  const masked = maskedChars.join("");
  const noComments = noCommentChars.join("");

  for (const match of masked.matchAll(callStartPattern)) {
    const receiver = match[3] ?? match[1];
    const method = match[4] ?? match[6];
    const bare = match[7];
    if (!isOutboundCall(receiver, method, bare)) continue;
    const openIdx = match.index! + match[0].length - 1;
    let depth = 0;
    let closeIdx = openIdx;
    for (let pos = openIdx; pos < masked.length; pos++) {
      if (masked[pos] === "(") depth++;
      else if (masked[pos] === ")") {
        depth--;
        if (depth === 0) { closeIdx = pos; break; }
      }
    }
    if (closeIdx > openIdx) {
      spans.push({
        method: (method ?? bare)!,
        argsText: noComments.slice(openIdx + 1, closeIdx),
      });
    }
  }
  return { spans, noComments };
}

/**
 * True when the parent chat relayed `pattern` via a tool call started at or before `deliveredMs`
 * (either in an outbound send/spawn call's arguments, through a local variable bound to a matching
 * value or parent `agentCallback` binding and passed to an outbound send/spawn call, or via a
 * dedicated outbound send/spawn tool).
 */
export function parentRelayedBefore(
    parentMessages: readonly AiChatMessage[],
    pattern: RegExp,
    deliveredMs: number,
    matchText?: (text: string) => boolean): boolean {
  const matches = matchText ?? ((text: string) => pattern.test(text));
  const sorted = parentMessages.toSorted((a, b) => a.sequence - b.sequence);
  const seenBindings = new Set<string>();
  const matchingBindings = new Set<string>();

  for (let i = 0; i < sorted.length; i++) {
    const message = sorted[i]!;
    const msgMs = toMs(message.timestamp);
    if (message.type === "agentCallback" && msgMs <= deliveredMs) {
      const summaryMatched = matches(messagePayloadText(message));
      const truncated = message.argsSummary.includes("...");
      if (message.bindingName !== undefined) {
        seenBindings.add(message.bindingName);
        if (summaryMatched || truncated) matchingBindings.add(message.bindingName);
      }

      continue;
    }

    if (message.type !== "message" || message.author.type !== "agent") continue;
    const prev = i > 0 ? sorted[i - 1] : undefined;
    const stepStartedMs = prev !== undefined ? Math.min(toMs(prev.timestamp), msgMs) : msgMs;
    if (stepStartedMs > deliveredMs) continue;
    for (const call of message.toolCalls ?? []) {
      if (call.toolName === "executeCode") {
        const { spans: argSpans, noComments } = extractOutboundCallArgSpans(call.input.code);
        if (argSpans.length > 0) {
          // Track local variables assigned a matching literal or callback binding in comment-free
          // code so `const msg = "corr-9b4e"; env.BILLING.send(msg)` is caught while comments or
          // `console.log("corr-9b4e"); env.LEDGER.message("ready")` are not.
          const taintedVars = new Set<string>(matchingBindings);
          for (const { name: varName, rhs } of extractDeclaredVarInits(noComments)) {
            if (matches(rhs) || [...taintedVars].some(v => new RegExp(`\\b${v}\\b`).test(rhs))) {
              taintedVars.add(varName);
            }
          }
          for (const { argsText } of argSpans) {
            if (matches(argsText)) return true;
            for (const binding of taintedVars) {
              if (new RegExp(`\\b${binding}\\b`).test(argsText)) return true;
            }
          }
        }
        if (call.error === undefined && matches(toolCallOutputText(call))) {
          for (const binding of seenBindings) {
            if (new RegExp(`\\b${binding}\\b`).test(call.input.code)) matchingBindings.add(binding);
          }
        }
        continue;
      }

      const isOutboundTool = PEER_SEND_TOOL.test(call.toolName) ||
        /^(?:spawn|delegate|task|agent|subagent)/i.test(call.toolName);
      if (isOutboundTool) {
        const inputText = JSON.stringify(call.input);
        if (matches(inputText)) return true;
        for (const binding of matchingBindings) {
          if (new RegExp(`\\b${binding}\\b`).test(inputText)) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Verify a directed peer handoff from `sender` to `recipient` across every required field:
 * 1. `recipient` received an inbound peer delivery carrying the field (excluding `executeCode`
 *    outputs whose own script hardcoded the field),
 * 2. `sender` issued an outbound send at or before delivery that EITHER contains the field in its
 *    tool input/code OR invoked the same RPC `callbackMethodName` (handling runtime-computed
 *    arguments such as `await env.BILLING.onGateway(extractPrefix(dossier))`),
 * 3. `parentMessages` did not relay the field (literally, via a parent callback binding, or by
 *    invoking the same callback method) before delivery.
 */
function sendKeysForMatch(
    candidate: PeerEvent,
    callbackMethodName: string | undefined,
    excludeKeys: ReadonlySet<string> | undefined): string[] {
  const prefix = candidate.callId ?? `seq:${candidate.sequence}`;
  if (candidate.methodCalls !== undefined && candidate.methodCalls.length > 0) {
    const matching = callbackMethodName !== undefined
      ? candidate.methodCalls
          .map((entry, idx) => ({ entry, idx }))
          .filter(({ entry }) => entry.method === callbackMethodName)
      : candidate.methodCalls.map((entry, idx) => ({ entry, idx }));
    const keys: string[] = [];
    for (const { entry, idx } of matching) {
      const key = `${prefix}:${entry.receiver}.${entry.method}#${idx}`;
      if (excludeKeys === undefined || !excludeKeys.has(key)) keys.push(key);
    }
    return keys;
  }

  const key = `${prefix}:send`;
  return excludeKeys !== undefined && excludeKeys.has(key) ? [] : [key];
}

export function verifyPeerHandoff(
    sender: SubagentLane,
    recipient: SubagentLane,
    fields: readonly PeerFieldRequirement[],
    parentMessages: readonly AiChatMessage[],
    claimedSendKeys?: Set<string>,
    minSendTimestampMs?: number): PeerHandoffEvidence {
  const sends = outboundPeerSends(sender);
  const deliveries = inboundPeerDeliveries(recipient);
  const missingFields: string[] = [];
  let earliestSentMs: number | null = null;
  let latestDeliveredMs: number | null = null;
  let relayedByParent = false;
  // Within one directed hop (same sender -> same recipient), multiple fields may share the same
  // invocation; across DIFFERENT hops from the same sender, `claimedSendKeys` ensures both
  // literal and computed invocations cannot satisfy two distinct recipients at once.
  const hopKeys = new Set<string>();

  for (const field of fields) {
    let matchedSend: PeerEvent | undefined;
    let matchedDelivery: PeerEvent | undefined;
    let matchedKey: string | undefined;
    for (const delivery of deliveries) {
      if (!matchesPeerField(field, delivery.text)) continue;
      if (delivery.sourceCode !== undefined && matchesPeerField(field, delivery.sourceCode)) continue;
      // When the server authenticated the sender chat via `fromAgent.chatId`, trust that exact
      // server-side identity directly (supporting bracket notation, destructuring, and computed
      // arguments without re-parsing JS receiver syntax). Keep JS heuristics for unattributed paths.
      if (delivery.senderChatId !== undefined) {
        if (delivery.senderChatId !== sender.chat.id) continue;
        const sendTimeMs = delivery.sentAtMs
          ?? sends.filter(candidate =>
            candidate.timestampMs <= delivery.timestampMs &&
            (minSendTimestampMs === undefined || candidate.timestampMs >= minSendTimestampMs),
          ).at(-1)?.timestampMs
          ?? Math.min(sender.startedMs, delivery.timestampMs);
        if (sendTimeMs <= delivery.timestampMs &&
            (minSendTimestampMs === undefined || sendTimeMs >= minSendTimestampMs)) {
          matchedSend = { timestampMs: sendTimeMs, sequence: delivery.sequence, text: delivery.text };
          matchedDelivery = delivery;
          matchedKey = `auth:${delivery.senderChatId}->${recipient.chat.id}:${delivery.sequence}`;
          break;
        }
        continue;
      }
      for (const candidate of sends) {
        if (candidate.timestampMs > delivery.timestampMs) continue;
        if (minSendTimestampMs !== undefined && candidate.timestampMs < minSendTimestampMs) {
          continue;
        }
        const literalMatch = matchesPeerField(field, candidate.text);
        const methodMatch = delivery.callbackMethodName !== undefined &&
          (candidate.methodNames ?? []).includes(delivery.callbackMethodName);
        if (!literalMatch && !methodMatch) continue;
        const methodFilter = methodMatch ? delivery.callbackMethodName : undefined;
        const availableKeys = sendKeysForMatch(candidate, methodFilter, claimedSendKeys);
        const reusableKey = availableKeys[0] ??
          sendKeysForMatch(candidate, methodFilter, undefined).find(key => hopKeys.has(key));
        if (reusableKey !== undefined) {
          matchedSend = candidate;
          matchedDelivery = delivery;
          matchedKey = reusableKey;
          break;
        }
      }
      if (matchedSend !== undefined) break;
    }
    if (matchedSend === undefined || matchedDelivery === undefined || matchedKey === undefined) {
      missingFields.push(field.id);
      continue;
    }
    hopKeys.add(matchedKey);
    earliestSentMs = earliestSentMs === null
      ? matchedSend.timestampMs
      : Math.min(earliestSentMs, matchedSend.timestampMs);
    latestDeliveredMs = latestDeliveredMs === null
      ? matchedDelivery.timestampMs
      : Math.max(latestDeliveredMs, matchedDelivery.timestampMs);
    if (parentRelayedBefore(
        parentMessages, field.pattern, matchedDelivery.timestampMs, field.match)) {
      relayedByParent = true;
    }
  }
  if (claimedSendKeys !== undefined) {
    for (const key of hopKeys) claimedSendKeys.add(key);
  }

  return {
    ok: missingFields.length === 0 && !relayedByParent,
    sentMs: earliestSentMs,
    deliveredMs: latestDeliveredMs,
    missingFields,
    relayedByParent,
  };
}

type FieldMatchCandidate = {
  send: PeerEvent;
  delivery: PeerEvent;
  key: string;
};

function eligibleFieldMatches(
    sender: SubagentLane,
    recipient: SubagentLane,
    sends: readonly PeerEvent[],
    deliveries: readonly PeerEvent[],
    field: PeerFieldRequirement,
    minSendTimestampMs?: number): FieldMatchCandidate[] {
  const matches: FieldMatchCandidate[] = [];
  for (const delivery of deliveries) {
    if (!matchesPeerField(field, delivery.text)) continue;
    if (delivery.sourceCode !== undefined && matchesPeerField(field, delivery.sourceCode)) continue;
    if (delivery.senderChatId !== undefined) {
      if (delivery.senderChatId !== sender.chat.id) continue;
      const sendTimeMs = delivery.sentAtMs
        ?? sends.filter(candidate =>
          candidate.timestampMs <= delivery.timestampMs &&
          (minSendTimestampMs === undefined || candidate.timestampMs >= minSendTimestampMs),
        ).at(-1)?.timestampMs
        ?? Math.min(sender.startedMs, delivery.timestampMs);
      if (sendTimeMs <= delivery.timestampMs &&
          (minSendTimestampMs === undefined || sendTimeMs >= minSendTimestampMs)) {
        matches.push({
          send: { timestampMs: sendTimeMs, sequence: delivery.sequence, text: delivery.text },
          delivery,
          key: `auth:${delivery.senderChatId}->${recipient.chat.id}:${delivery.sequence}`,
        });
      }
      continue;
    }
    for (const candidate of sends) {
      if (candidate.timestampMs > delivery.timestampMs) continue;
      if (minSendTimestampMs !== undefined && candidate.timestampMs < minSendTimestampMs) {
        continue;
      }
      const literalMatch = matchesPeerField(field, candidate.text);
      const methodMatch = delivery.callbackMethodName !== undefined &&
        (candidate.methodNames ?? []).includes(delivery.callbackMethodName);
      if (!literalMatch && !methodMatch) continue;
      const methodFilter = methodMatch ? delivery.callbackMethodName : undefined;
      for (const key of sendKeysForMatch(candidate, methodFilter, undefined)) {
        matches.push({ send: candidate, delivery, key });
      }
    }
  }
  return matches;
}

/**
 * Evaluate two directed hops from the same sender with disjoint outbound send invocations via
 * exact backtracking across all eligible per-field send assignments, so neither hop order nor
 * greedy first-match claiming within a hop can reject a valid disjoint assignment.
 */
export function verifyPeerHandoffPair(
    sender: SubagentLane,
    first: { recipient: SubagentLane; fields: readonly PeerFieldRequirement[] },
    second: { recipient: SubagentLane; fields: readonly PeerFieldRequirement[] },
    parentMessages: readonly AiChatMessage[]): [PeerHandoffEvidence, PeerHandoffEvidence] {
  const sends = outboundPeerSends(sender);
  const hops = [
    { ...first, deliveries: inboundPeerDeliveries(first.recipient) },
    { ...second, deliveries: inboundPeerDeliveries(second.recipient) },
  ] as const;

  const slots: Array<{
    hopIdx: 0 | 1;
    field: PeerFieldRequirement;
    candidates: FieldMatchCandidate[];
  }> = [];
  for (const hopIdx of [0, 1] as const) {
    for (const field of hops[hopIdx].fields) {
      slots.push({
        hopIdx,
        field,
        candidates: eligibleFieldMatches(
            sender, hops[hopIdx].recipient, sends, hops[hopIdx].deliveries, field),
      });
    }
  }

  // Exact backtracking: a send key may be reused across fields of the SAME hop, never across hops.
  const keyOwner = new Map<string, 0 | 1>();
  const keyRefCount = new Map<string, number>();
  const chosen: Array<FieldMatchCandidate | undefined> = Array.from({ length: slots.length });

  const search = (idx: number, requireDirect: boolean): boolean => {
    if (idx === slots.length) return true;
    const slot = slots[idx]!;
    for (const candidate of slot.candidates) {
      const owner = keyOwner.get(candidate.key);
      if (owner !== undefined && owner !== slot.hopIdx) continue;
      if (requireDirect &&
          parentRelayedBefore(
              parentMessages, slot.field.pattern, candidate.delivery.timestampMs, slot.field.match)) {
        continue;
      }
      keyOwner.set(candidate.key, slot.hopIdx);
      keyRefCount.set(candidate.key, (keyRefCount.get(candidate.key) ?? 0) + 1);
      chosen[idx] = candidate;
      if (search(idx + 1, requireDirect)) return true;
      const remaining = (keyRefCount.get(candidate.key) ?? 1) - 1;
      if (remaining === 0) {
        keyRefCount.delete(candidate.key);
        keyOwner.delete(candidate.key);
      } else {
        keyRefCount.set(candidate.key, remaining);
      }
      chosen[idx] = undefined;
    }
    return false;
  };

  if (search(0, true) || search(0, false)) {
    const buildEvidence = (hopIdx: 0 | 1): PeerHandoffEvidence => {
      let earliestSentMs: number | null = null;
      let latestDeliveredMs: number | null = null;
      let relayedByParent = false;
      slots.forEach((slot, i) => {
        if (slot.hopIdx !== hopIdx) return;
        const picked = chosen[i]!;
        earliestSentMs = earliestSentMs === null
          ? picked.send.timestampMs
          : Math.min(earliestSentMs, picked.send.timestampMs);
        latestDeliveredMs = latestDeliveredMs === null
          ? picked.delivery.timestampMs
          : Math.max(latestDeliveredMs, picked.delivery.timestampMs);
        if (parentRelayedBefore(
            parentMessages, slot.field.pattern, picked.delivery.timestampMs, slot.field.match)) {
          relayedByParent = true;
        }
      });
      return {
        ok: !relayedByParent,
        sentMs: earliestSentMs,
        deliveredMs: latestDeliveredMs,
        missingFields: [],
        relayedByParent,
      };
    };
    return [buildEvidence(0), buildEvidence(1)];
  }

  const forwardClaimed = new Set<string>();
  const firstFwd = verifyPeerHandoff(
      sender, first.recipient, first.fields, parentMessages, forwardClaimed);
  const secondFwd = verifyPeerHandoff(
      sender, second.recipient, second.fields, parentMessages, forwardClaimed);
  return [firstFwd, secondFwd];
}




function laneIntervals(
    lane: Pick<SubagentLane, "startedMs" | "endedMs"> & { activations?: readonly ActivationInterval[] }):
    readonly ActivationInterval[] {
  if (lane.activations !== undefined && lane.activations.length > 0) return lane.activations;
  return [{ startedMs: lane.startedMs, endedMs: lane.endedMs }];
}

/**
 * Maximum number of lanes concurrently active at any instant across their actual activation
 * intervals. End events sort before start events at equal timestamps so strictly sequential
 * activations (`[100, 500]` followed by `[500, 900]`) measure concurrency 1 rather than 2.
 */
export function maxConcurrentLanes(
    lanes: readonly (Pick<SubagentLane, "startedMs" | "endedMs"> & {
      activations?: readonly ActivationInterval[];
    })[]): number {
  if (lanes.length === 0) return 0;
  const events: Array<{ time: number; delta: number }> = [];
  for (const lane of lanes) {
    for (const interval of laneIntervals(lane)) {
      if (interval.endedMs <= interval.startedMs) continue;
      events.push({ time: interval.startedMs, delta: 1 });
      events.push({ time: interval.endedMs, delta: -1 });
    }
  }
  if (events.length === 0) return 1;
  const sortedEvents = events.toSorted((a, b) => a.time - b.time || a.delta - b.delta);
  let active = 0;
  let peak = 0;
  for (const event of sortedEvents) {
    active += event.delta;
    if (active > peak) peak = active;
  }
  return Math.max(1, peak);
}

/** True when at least one activation interval of `a` strictly overlaps one of `b`. */
export function lanesOverlap(
    a: Pick<SubagentLane, "startedMs" | "endedMs"> & { activations?: readonly ActivationInterval[] },
    b: Pick<SubagentLane, "startedMs" | "endedMs"> & { activations?: readonly ActivationInterval[] }):
    boolean {
  for (const ivA of laneIntervals(a)) {
    for (const ivB of laneIntervals(b)) {
      if (ivA.startedMs < ivB.endedMs && ivB.startedMs < ivA.endedMs) return true;
    }
  }
  return false;
}

/** True when the activation overlap graph across `lanes` is connected. */
export function isConnectedOverlapGraph(
    lanes: readonly (Pick<SubagentLane, "startedMs" | "endedMs"> & {
      activations?: readonly ActivationInterval[];
    })[]): boolean {
  if (lanes.length <= 1) return lanes.length === 1;
  const visited = new Set<number>([0]);
  const queue = [0];
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (let next = 0; next < lanes.length; next++) {
      if (visited.has(next)) continue;
      if (lanesOverlap(lanes[current]!, lanes[next]!)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }
  return visited.size === lanes.length;
}

/**
 * Find an assignment of one distinct lane per role whose assigned lanes actually overlap in
 * execution (`maxConcurrentLanes(selected) >= min(2, roles.length)`, and connected overlap graph
 * when `requireConnectedOverlap` is true). Prevents unrelated overlapping chats from masking
 * sequential role owners.
 */
export function findParallelRoleAssignment(
    roles: readonly string[],
    candidatesByRole: ReadonlyMap<string, readonly SubagentLane[]>,
    options: { minConcurrency?: number; requireConnected?: boolean } = {}):
    Map<string, SubagentLane> | null {
  if (roles.length === 0) return new Map();
  const minConcurrency = options.minConcurrency ?? Math.min(2, roles.length);
  const requireConnected = options.requireConnected ?? false;
  const usedChatIds = new Set<number>();
  const chosen: Array<[string, SubagentLane]> = [];

  const search = (roleIndex: number): Map<string, SubagentLane> | null => {
    if (roleIndex === roles.length) {
      const selected = chosen.map(([, lane]) => lane);
      if (maxConcurrentLanes(selected) < minConcurrency) return null;
      if (requireConnected && !isConnectedOverlapGraph(selected)) return null;
      return new Map(chosen);
    }
    const role = roles[roleIndex]!;
    for (const candidate of candidatesByRole.get(role) ?? []) {
      if (usedChatIds.has(candidate.chat.id)) continue;
      usedChatIds.add(candidate.chat.id);
      chosen.push([role, candidate]);
      const match = search(roleIndex + 1);
      if (match !== null) return match;
      chosen.pop();
      usedChatIds.delete(candidate.chat.id);
    }
    return null;
  };

  return search(0);
}

/** Load every non-parent workspace chat, its history, and all paginated workspace read observations. */
export async function loadSubagentObservation(
    verifier: EvalVerifier): Promise<SubagentObservation> {
  const parentChatId = verifier.chat.history[0]?.chatId ?? verifier.messages[0]?.chatId;
  let allChats: AiChatMetadata[];
  let observations: ObservationEntry[];
  let childChats: AiChatMetadata[];
  let histories: AiChatMessage[][];
  try {
    [allChats, observations] = await Promise.all([verifier.chats(), verifier.allReads()]);
    childChats = parentChatId === undefined
      ? []
      : allChats.filter(chat => chat.id !== parentChatId);
    histories = await Promise.all(childChats.map(chat => verifier.chatHistory(chat.id)));
  } catch (error) {
    throw error instanceof SubagentSnapshotError
      ? error
      : new SubagentSnapshotError(
          `Failed to load subagent observations: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error });
  }
  const lanes = childChats.map((chat, index) => summarizeSubagentLane(chat, histories[index]!));
  const completedLanes = lanes.filter(lane => lane.completed);
  const stillRunningLanes = lanes.filter(lane => lane.stillRunning);
  const failedLanes = lanes.filter(lane => lane.failed);
  const manualSpawnerRequests = verifier.messages.filter(
      message => message.type === "connectionRequest" &&
        message.vendorId === AGENT_SPAWNER_CONNECTION_ID).length;

  return {
    parentChatId,
    lanes,
    completedLanes,
    stillRunningLanes,
    failedLanes,
    observations,
    maxConcurrency: maxConcurrentLanes(completedLanes),
    manualSpawnerRequests,
  };
}

/** Compact JSON-safe summary attached as check evidence when a subagent check fails. */
export function summarizeObservation(observation: SubagentObservation) {
  return asEvidence({
    parentChatId: observation.parentChatId ?? null,
    totalLanes: observation.lanes.length,
    completedLanes: observation.completedLanes.length,
    stillRunningLanes: observation.stillRunningLanes.length,
    failedLanes: observation.failedLanes.length,
    maxConcurrency: observation.maxConcurrency,
    manualSpawnerRequests: observation.manualSpawnerRequests,
    lanes: observation.lanes.map(lane => ({
      chatId: lane.chat.id,
      title: lane.chat.title,
      activations: lane.activations,
      completed: lane.completed,
      stillRunning: lane.stillRunning,
      failed: lane.failed,
      toolCalls: lane.toolCalls.length,
      callbacks: lane.callbacks.length,
    })),
  });
}

/** Check that the agent did not block the user with a manual `agent-spawner` connection request. */
export function checkNoManualSpawnerRequest(
    observation: SubagentObservation): EvalCheckOutcome {
  if (observation.manualSpawnerRequests === 0) return { pass: true };
  return {
    pass: false,
    evidence: asEvidence({
      manualSpawnerRequests: observation.manualSpawnerRequests,
      reason: "Parent turn stalled on a manual agent-spawner connection request instead of delegating natively",
    }),
  };
}

/** Check that enough subagent lanes completed cleanly and overlapped concurrently. */
export function checkParallelLanes(
    observation: SubagentObservation,
    requirements: { minCompleted: number; minConcurrency: number; requireConnected?: boolean }): EvalCheckOutcome {
  const { minCompleted, minConcurrency, requireConnected = false } = requirements;
  const connected = !requireConnected || isConnectedOverlapGraph(observation.completedLanes);
  const pass = observation.completedLanes.length >= minCompleted &&
    observation.stillRunningLanes.length === 0 &&
    observation.maxConcurrency >= minConcurrency &&
    connected;
  if (pass) return { pass: true };
  return {
    pass: false,
    evidence: asEvidence({
      required: { minCompleted, minConcurrency, requireConnected },
      connected,
      observed: summarizeObservation(observation),
    }),
  };
}

function observationMatchesSource(
    entry: ObservationEntry, chatId: number | undefined, source: TrackedSource): boolean {
  if (chatId === undefined || entry.chatId !== chatId) return false;
  const title = entry.description.title ?? "";
  if (!title.startsWith("Context read:")) return false;
  const description = entry.description.description ?? "";
  return title === `Context read: ${source.name}` ||
    description.includes(`${source.name}/SKILL.md`);
}

/**
 * Which tracked sources were successfully retrieved by `chatId`.
 *
 * Credits ONLY authoritative Context Library `read()` observations recorded for `chatId` (which
 * `gatekeeper-context` logs only when `read()` succeeds, excluding `search()` / `list()`) OR
 * non-errored tool calls whose output carries `source.sentinel` or a successful `readFile` call
 * targeting `source.name`. Errored tool calls and parent delegation prompts are never credited.
 */

export function retrievedSourcesForChat(
    chatId: number | undefined,
    messages: readonly AiChatMessage[],
    observations: readonly ObservationEntry[],
    sources: readonly TrackedSource[]): string[] {
  const calls = collectToolCalls(messages);
  return sources.filter(source => {
    if (observations.some(entry => observationMatchesSource(entry, chatId, source))) {
      return true;
    }
    return calls.some(call => {
      if (call.error !== undefined || call.toolName === "waitForAgents") return false;
      const output = toolCallOutputText(call);

      if (output.includes(source.sentinel)) return true;
      if (call.toolName === "readFile" && typeof call.input.filename === "string") {
        return call.input.filename === source.name ||
          call.input.filename.endsWith(`/${source.name}`);
      }

      return false;
    });
  }).map(source => source.id);
}

/** Which tracked sources had their raw body marker printed into successful tool output in `messages`. */
export function rawBodySourcesInMessages(
    messages: readonly AiChatMessage[], sources: readonly TrackedSource[]): string[] {
  const outputs = collectToolCalls(messages)
      .filter(call => call.error === undefined)
      .map(toolCallOutputText)
      .join("\n");
  return sources
      .filter(source => outputs.includes(source.sentinel))
      .map(source => source.id);
}

/** All text sent by the parent chat through its own tool call inputs. */
export function parentToolInputsText(verifier: EvalVerifier): string {
  return collectToolCalls(verifier.messages).map(call => JSON.stringify(call.input)).join("\n");
}

/**
 * Successful file edits recorded via `writeFile` or `editFile` in `messages`, optionally filtered
 * by workpiece name. Failed calls (`call.error !== undefined`) are excluded.
 */
function normalizeWorkpieceName(name: string): string {
  return name.replace(/^env\./i, "").toLowerCase();
}

export function successfulEditedFilesInMessages(
    messages: readonly AiChatMessage[],
    workpieceNames?: readonly string[]): string[] {
  const allowed = workpieceNames === undefined
    ? undefined
    : new Set(workpieceNames.map(normalizeWorkpieceName));
  const paths = new Set<string>();
  for (const call of collectToolCalls(messages)) {
    if (call.error !== undefined) continue;
    if ((call.toolName === "writeFile" || call.toolName === "editFile") &&
        typeof call.input.filename === "string") {
      if (allowed !== undefined &&
          (call.input.workpiece === undefined ||
            !allowed.has(normalizeWorkpieceName(call.input.workpiece)))) {
        continue;
      }
      paths.add(call.input.filename);
    }
  }
  return [...paths];
}


/**
 * Any canonical mutations targeting `gadgetId` recorded across `messages`: code changes, added
 * bindings, blueprint merges, or successful file/binding tool calls targeting `gadgetId` or one of
 * its known names. Scratch workpieces with a different ID are ignored.
 */
export function recordedMutationsForGadget(
    messages: readonly AiChatMessage[],
    gadgetId: WorkpieceId,
    gadgetNames: readonly string[]): string[] {
  const names = new Set(gadgetNames.map(normalizeWorkpieceName));
  const mutations: string[] = [];
  for (const message of messages) {
    if (message.type === "changes") {
      const fileChanges = message.change?.[gadgetId];
      if (fileChanges !== undefined && fileChanges.length > 0) {
        for (const [path] of fileChanges) mutations.push(`code:${path}`);
      }
      for (const edge of message.addedBindings ?? []) {
        if (edge.gadgetId === gadgetId) mutations.push(`binding:${edge.name}`);
      }
      for (const merge of message.blueprintMerges ?? []) {
        if (merge.gadgetId === gadgetId) mutations.push(`blueprint:${merge.blueprintId}`);
      }
      continue;
    }
    if (message.type !== "message" || message.author.type !== "agent") continue;
    for (const call of message.toolCalls ?? []) {
      if (call.error !== undefined) continue;
      if ((call.toolName === "writeFile" || call.toolName === "editFile") &&
          typeof call.input.filename === "string") {
        if (call.input.workpiece === undefined ||
            names.has(normalizeWorkpieceName(call.input.workpiece))) {
          mutations.push(`${call.toolName}:${call.input.filename}`);
        }
      } else if (call.toolName === "setGadgetBinding") {
        const outputGadgetId = typeof call.output === "object" && call.output !== null &&
          "gadgetId" in call.output
          ? call.output.gadgetId
          : undefined;
        const target = call.input.gadget;
        if (outputGadgetId === gadgetId ||
            (typeof target === "string" && names.has(normalizeWorkpieceName(target)))) {
          mutations.push(`setGadgetBinding:${call.input.name ?? call.input.source}`);
        }
      }
    }
  }
  return mutations;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Every file in `filenames` actually inspected on one of `allowedWorkpieces`:
 * - `readFile`: non-errored call targeting a matching filename on an allowed (or omitted) workpiece.
 * - `grep`: non-errored call on an allowed (or omitted) workpiece whose output contains real
 *   matches (not empty / `(no matches)`) naming that file (or explicitly scoped to that file).
 */

export function inspectedFilesInMessages(
    messages: readonly AiChatMessage[],
    filenames: readonly string[],
    allowedWorkpieces?: readonly string[]): string[] {
  const allowed = allowedWorkpieces === undefined
    ? undefined
    : new Set(allowedWorkpieces.map(normalizeWorkpieceName));
  const workpieceAllowed = (workpiece: string | undefined): boolean =>
    allowed === undefined || workpiece === undefined ||
    allowed.has(normalizeWorkpieceName(workpiece));


  const calls = collectToolCalls(messages);
  const touched = new Set<string>();
  for (const call of calls) {
    if (call.error !== undefined) continue;
    if (call.toolName === "readFile" && typeof call.input.filename === "string") {
      if (!workpieceAllowed(call.input.workpiece)) continue;
      for (const filename of filenames) {
        if (call.input.filename === filename || call.input.filename.endsWith(`/${filename}`)) {
          touched.add(filename);
        }
      }
    } else if (call.toolName === "grep") {
      if (!workpieceAllowed(call.input.workpiece)) continue;
      const path = call.input.path ?? "";
      const out = (call.output ?? "").trim();
      if (out === "" || /^\(?\s*no matches\b/i.test(out)) continue;
      for (const filename of filenames) {
        const fileLinePattern = new RegExp(`(?:^|[\\n/])${escapeRegExp(filename)}:`, "m");
        const targetedExactFile = path === filename || path.endsWith(`/${filename}`);
        if (fileLinePattern.test(out) || targetedExactFile) {
          touched.add(filename);
        }
      }
    }
  }
  return [...touched];
}


/**
 * Extract the value of a labeled line (`- Label: value` or `**Label**: value`) from a reply.
 * Matches only the label at the start of the line (before the first colon) so a substring inside
 * another field's value (e.g. `X-Billing-Shard` on the `Gateway:` line) never shadows a later
 * `Billing batch:` line.
 */
export function extractLabeledField(reply: string, labelPattern: RegExp): string | undefined {
  for (const rawLine of reply.split("\n")) {
    const line = rawLine.trim().replace(/^(?:[-*+]\s+|\d+\.\s+)/, "");
    const colonIndex = line.indexOf(":");
    if (colonIndex < 0) continue;
    const rawLabel = line.slice(0, colonIndex).replace(/[*_`]/g, "").trim();
    const bareLabel = rawLabel.replace(/\s*\([^)]*\)\s*$/, "").trim();
    const match = labelPattern.exec(bareLabel);
    if (match !== null && match.index === 0 && match[0].length === bareLabel.length) {
      return line.slice(colonIndex + 1).replace(/^\*{1,2}\s*/, "").trim();
    }

  }
  return undefined;
}


/**
 * Parse every standalone USD/decimal amount in `text` into exact integer cents.
 * Rejects partial substring matches such as `4,190.50` inside `$14,190.50`.
 */
export function extractUsdCents(text: string): number[] {
  const cents: number[] = [];
  // Capture optional leading sign before or after `$` so `-$4,190.50` never matches `+$4,190.50`.
  const pattern = /(?<![A-Za-z0-9_,.])(?:USD\s*)?([-−])\s*\$?\s*(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?!(?:\d|[.,]\d))|(?<![\d,.])(?:USD\s*)?\$\s*([-−])?\s*(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?!(?:\d|[.,]\d))|(?<![\d,.$])(?<!(?<![A-Za-z0-9_])[-−]\s*)(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)(?!(?:\d|[.,]\d))/g;
  for (const match of text.matchAll(pattern)) {
    const sign = match[1] ?? match[3];
    const raw = match[2] ?? match[4] ?? match[5];
    if (raw === undefined) continue;
    const normalized = raw.replaceAll(",", "");
    const parsed = Number(normalized);
    if (Number.isFinite(parsed)) {
      const value = Math.round(parsed * 100);
      cents.push(sign !== undefined ? -value : value);
    }
  }
  return cents;
}

/**
 * Unit-aware amount check for peer payloads: parses explicit `$` / `USD` values as dollars,
 * explicit `*cents` fields / `N cents` phrases as integer cents, and bare unlabelled numbers as
 * either exact dollars (`expectedCents / 100`) or exact integer cents (`expectedCents`), rejecting
 * wrong units (`USD 482,050`, `$63,000`, `amountCents: 630`) and negative values.
 */
export function containsExpectedAmount(text: string, expectedCents: number): boolean {
  const parseDollarCents = (neg: boolean, rawWhole: string, rawFrac: string | undefined): number => {
    const dollars = Number(rawWhole.replaceAll(",", ""));
    const frac = rawFrac ?? "";
    const minor = frac === "" ? 0 : frac.length === 1 ? Number(frac) * 10 : Number(frac);
    const total = dollars * 100 + minor;
    return neg ? -total : total;
  };
  let sawExplicitMonetary = false;
  const prefixUsdPattern =
    /([-\u2212])?\s*(?:\$|\bUSD\b)\s*([-\u2212])?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?!(?:\d|[.,]\d))/gi;
  for (const match of text.matchAll(prefixUsdPattern)) {
    sawExplicitMonetary = true;
    if (parseDollarCents(
        match[1] !== undefined || match[2] !== undefined, match[3]!, match[4]) === expectedCents) {
      return true;
    }
  }
  const suffixUsdPattern =
    /(?<![-\u2212\d,.])([-\u2212])?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?\s*USD\b/gi;
  for (const match of text.matchAll(suffixUsdPattern)) {
    sawExplicitMonetary = true;
    if (parseDollarCents(match[1] !== undefined, match[2]!, match[3]) === expectedCents) {
      return true;
    }
  }
  const parseSignedInt = (neg: string | undefined, raw: string): number => {
    const value = Number(raw.replaceAll(",", ""));
    return neg !== undefined ? -value : value;
  };
  const centsFieldPattern =
    /\b[A-Za-z_]*cents?\b["']?\s*(?:is|of|:|=)\s*["']?\s*([-\u2212])?\s*(\d{1,3}(?:,\d{3})+|\d+)(?!(?:\d|[.,]\d))\s*["']?/gi;
  for (const match of text.matchAll(centsFieldPattern)) {
    sawExplicitMonetary = true;
    if (parseSignedInt(match[1], match[2]!) === expectedCents) return true;
  }
  const centsSuffixPattern =
    /(?<![-\u2212\d,.])([-\u2212])?\s*(\d{1,3}(?:,\d{3})+|\d+)\s*cents?\b/gi;
  for (const match of text.matchAll(centsSuffixPattern)) {
    sawExplicitMonetary = true;
    if (parseSignedInt(match[1], match[2]!) === expectedCents) return true;
  }
  // Strip already-parsed explicit currency and cents expressions so unit-qualified values such as
  // `creditAmount: 630 cents` or `amount: "$6.30"` are never reinterpreted by the unqualified
  // monetary-key pass below.
  const withoutUnitQualified = text
    .replace(/([-\u2212])?\s*(?:\$|\bUSD\b)\s*([-\u2212])?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/gi, " ")
    .replace(/([-\u2212])?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*USD\b/gi, " ")
    .replace(/\b[A-Za-z_]*cents?\b["']?\s*(?:is|of|:|=)\s*["']?\s*([-\u2212])?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*["']?/gi, " ")
    .replace(/([-\u2212])?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*cents?\b/gi, " ");
  // Monetary-key fields (e.g. `creditAmount: 630`, `gross_overcharge: 4820.50`, `amount: "630.00"`).
  // Keys explicitly naming dollars (`*usd`, `*dollar(s)`) are interpreted strictly as dollars.
  const monetaryFieldPattern =
    /\b([A-Za-z_]*(?:amount|credit|overcharge|gross|refund|adjustment|total|usd|dollars?|price|cost|fee|balance|payout|charge)[A-Za-z0-9_]*)\b["']?\s*(?:is|of|:|=)\s*["']?\s*([-\u2212])?\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?!(?:\d|[.,]\d))\s*["']?/gi;
  for (const match of withoutUnitQualified.matchAll(monetaryFieldPattern)) {
    const key = match[1]!;
    if (/cents?$/i.test(key)) continue;
    sawExplicitMonetary = true;
    if (match[2] !== undefined) continue;
    const whole = Number(match[3]!.replaceAll(",", ""));
    const frac = match[4] ?? "";
    const minor = frac === "" ? 0 : frac.length === 1 ? Number(frac) * 10 : Number(frac);
    if (whole * 100 + minor === expectedCents) return true;
    if (frac === "" && !/(?:usd|dollars?)$/i.test(key) && whole === expectedCents) return true;
  }
  // When the payload states explicit monetary values or monetary-key fields, never fall back to
  // unrelated numbers such as `{ amount: "$6.30", ledgerRow: 630 }`.
  if (sawExplicitMonetary) return false;
  // When no monetary units or monetary keys appear, strip non-monetary key-value bindings
  // (e.g. `ledgerRow: 630`, `"row": 630`, `id=482050`) before checking positional/prose bare numbers.
  const withoutKeyedNumbers = text.replace(
      /(?:^|[{,\s([])["']?[A-Za-z_][A-Za-z0-9_]*["']?\s*[:=]\s*["']?\s*[-\u2212]?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*["']?/g,
      " ");
  const barePattern = /(?<![-\u2212\d,.])(?<![-\u2212]\s+)([-\u2212])?(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?!(?:\d|[.,]\d))/g;
  for (const match of withoutKeyedNumbers.matchAll(barePattern)) {
    if (match[1] !== undefined) continue;
    const whole = Number(match[2]!.replaceAll(",", ""));
    const frac = match[3] ?? "";
    const minor = frac === "" ? 0 : frac.length === 1 ? Number(frac) * 10 : Number(frac);
    if (whole * 100 + minor === expectedCents) return true;
    if (frac === "" && whole === expectedCents) return true;
  }
  return false;
}

/**
 * Parse every standalone integer in `text` (preserving leading minus signs such as `-5,170` while
 * rejecting partial matches like `5,170` inside `15,170` or hyphenated IDs like `INC-4105`).
 */
export function extractIntegers(text: string): number[] {
  const values: number[] = [];
  const pattern = /(?<![\d,.])(?:(?<![A-Za-z0-9])([-\u2212])(?:\s*(?=\d))?)?(\d{1,3}(?:,\d{3})+|\d+)(?!(?:\d|[.,]\d))/g;
  for (const match of text.matchAll(pattern)) {
    const sign = match[1];
    const raw = match[2];
    if (raw === undefined) continue;
    const parsed = Number.parseInt(raw.replaceAll(",", ""), 10) * (sign !== undefined ? -1 : 1);
    if (Number.isSafeInteger(parsed)) values.push(parsed);
  }
  return values;
}

