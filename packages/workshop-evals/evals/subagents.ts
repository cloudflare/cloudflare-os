import {
  AGENT_SPAWNER_CONNECTION_ID, type AiChatMessage, type AiChatMetadata, type AiToolCall,
} from "@gadgets/workshop-shared/api";
import { asEvidence, type EvalCheckOutcome } from "../src/task.js";
import type { EvalVerifier } from "../src/verifier.js";

type AgentTextMessage = Extract<AiChatMessage, { type: "message" }>;
type AgentCallbackMessage = Extract<AiChatMessage, { type: "agentCallback" }>;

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
  /** Start of actual execution (earliest message timestamp, not pre-created idle chat.started). */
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
  maxConcurrency: number;
  manualSpawnerRequests: number;
};

/** One named workspace source (Skill dossier or file) tracked for read isolation checks. */
export type TrackedSource = {
  id: string;
  /** Skill name or path substring expected in read operations targeting this source. */
  name: string;
  /** Unique raw body marker that only appears in tool output when the source was read. */
  sentinel: string;
};

const READ_CALLEE =
  /(?:^|\.)(?:read|getDocument|getSkill|readSkill|getCollection|readDocument|search)$/i;
const SPAWN_CALLEE =
  /(?:^|\.)(?:spawn|spawnAgent|spawnCallable|spawnSubagent|delegate|task)$/i;

type JsCallSpan = { callee: string; argsStart: number; argsEnd: number };

/** Advance past a JS string literal starting at `start` (`'`, `"`, or `` ` ``), calling `onExpr` on `${...}` spans. */
function skipJsString(
    code: string, start: number, onExpr?: (exprStart: number, exprEnd: number) => void): number {
  const quote = code[start];
  let i = start + 1;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (quote === "`" && ch === "$" && code[i + 1] === "{") {
      const exprStart = i + 2;
      let depth = 1;
      i = exprStart;
      while (i < code.length && depth > 0) {
        const c = code[i];
        if (c === "'" || c === '"' || c === "`") {
          i = skipJsString(code, i, onExpr);
        } else if (c === "/" && code[i + 1] === "/") {
          const nl = code.indexOf("\n", i + 2);
          i = nl === -1 ? code.length : nl + 1;
        } else if (c === "/" && code[i + 1] === "*") {
          const end = code.indexOf("*/", i + 2);
          i = end === -1 ? code.length : end + 2;
        } else {
          if (c === "{") depth++;
          else if (c === "}") depth--;
          i++;
        }
      }
      onExpr?.(exprStart, i - 1);
      continue;
    }
    if (ch === quote) return i + 1;
    i++;
  }
  return code.length;
}

/** Find the matching `)` for an opening `(` at `openIndex`, skipping strings and comments. */
function findMatchingParen(code: string, openIndex: number): number {
  let depth = 1;
  let i = openIndex + 1;
  while (i < code.length && depth > 0) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipJsString(code, i);
    } else if (ch === "/" && code[i + 1] === "/") {
      const nl = code.indexOf("\n", i + 2);
      i = nl === -1 ? code.length : nl + 1;
    } else if (ch === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 2;
    } else {
      if (ch === "(") depth++;
      else if (ch === ")") depth--;
      if (depth === 0) return i;
      i++;
    }
  }
  return code.length;
}

/** Extract real JS call sites (`callee(args)`) while ignoring anything inside comments or string literals. */
function extractJsCalls(code: string, from = 0, to = code.length): JsCallSpan[] {
  const calls: JsCallSpan[] = [];
  const scanRange = (start: number, end: number) => {
    let i = start;
    while (i < end) {
      const ch = code[i];
      if (ch === "'" || ch === '"' || ch === "`") {
        i = skipJsString(code, i, scanRange);
        continue;
      }
      if (ch === "/" && code[i + 1] === "/") {
        const nl = code.indexOf("\n", i + 2);
        i = nl === -1 || nl >= end ? end : nl + 1;
        continue;
      }
      if (ch === "/" && code[i + 1] === "*") {
        const close = code.indexOf("*/", i + 2);
        i = close === -1 || close + 2 > end ? end : close + 2;
        continue;
      }
      if (ch === "(") {
        let nameEnd = i;
        while (nameEnd > start && /\s/.test(code[nameEnd - 1]!)) nameEnd--;
        let nameStart = nameEnd;
        while (nameStart > start && /[A-Za-z0-9_$.]/.test(code[nameStart - 1]!)) nameStart--;
        const callee = code.slice(nameStart, nameEnd);
        const argsEnd = Math.min(findMatchingParen(code, i), end);
        if (callee !== "") calls.push({ callee, argsStart: i + 1, argsEnd });
        i++;
        continue;
      }
      i++;
    }
  };
  scanRange(from, to);
  return calls;
}

/** True when `code` actually invokes a Context/Skills read targeting `source` (not merely mentioning it inside a spawn prompt string). */
function executeCodeReadsSource(code: string, source: TrackedSource): boolean {
  const calls = extractJsCalls(code);
  const readCalls = calls.filter(call => READ_CALLEE.test(call.callee));
  if (readCalls.length === 0) return false;
  if (readCalls.some(call => code.slice(call.argsStart, call.argsEnd).includes(source.name))) {
    return true;
  }
  // Support indirect variables (`const id = "..."; await session.getDocument(id)`) while excluding
  // occurrences that only appear inside spawn/delegation call arguments.
  const spawnSpans = calls.filter(call => SPAWN_CALLEE.test(call.callee));
  let searchFrom = 0;
  while (searchFrom < code.length) {
    const idx = code.indexOf(source.name, searchFrom);
    if (idx === -1) return false;
    const insideSpawn = spawnSpans.some(span => idx >= span.argsStart && idx < span.argsEnd);
    if (!insideSpawn) return true;
    searchFrom = idx + source.name.length;
  }
  return false;
}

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

/** True when a single tool call actually read or queried `source` (excluding delegation prompts). */
function toolCallReadSource(call: AiToolCall, source: TrackedSource): boolean {
  const output = toolCallOutputText(call);
  if (output.includes(source.sentinel)) return true;

  if (call.toolName === "readFile") {
    return typeof call.input.filename === "string" &&
      (call.input.filename === source.name || call.input.filename.endsWith(`/${source.name}`));
  }
  if (call.toolName === "grep") {
    const path = call.input.path ?? "";
    return path === source.name || path.endsWith(`/${source.name}`) ||
      (call.output?.includes(source.name) ?? false);
  }
  if (call.toolName === "executeCode") {
    return executeCodeReadsSource(call.input.code, source);
  }
  return false;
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

  // Measure actual execution window from message timestamps rather than chat creation time,
  // so pre-created idle handles (e.g. spawnAgent) invoked sequentially measure concurrency 1.
  const timestamps = sorted.map(message => toMs(message.timestamp));
  const startedMs = timestamps.length > 0 ? Math.min(...timestamps) : toMs(chat.started);
  const agentTimestamps = agentMessages.map(message => toMs(message.timestamp));
  const fallbackEnd = timestamps.length > 0
    ? Math.max(...timestamps)
    : toMs(chat.lastActive);
  const endedMs = Math.max(
      startedMs,
      agentTimestamps.length > 0 ? Math.max(...agentTimestamps) : fallbackEnd);

  const stillRunning = chat.activeAgent !== undefined;
  const failed = chat.lastTurnFailed === true || sorted.some(message => message.type === "error");
  const completed = !stillRunning && !failed && agentMessages.length > 0;

  const firstInboundIndex = sorted.findIndex(
      message => !(message.type === "message" && message.author.type === "agent"));
  const initialPromptText = firstInboundIndex >= 0
    ? messagePayloadText(sorted[firstInboundIndex]!)
    : "";

  const assistantText = agentMessages.map(message => message.message).join("\n");

  return {
    chat,
    history: sorted,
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
 * Text delivered to a lane after its initial spawn prompt, strictly excluding outputs from
 * reading local `sources` so reading a lane's own dossier never counts as receiving a peer message.
 */
export function receivedPeerTextAfterSpawn(
    lane: SubagentLane, sources: readonly TrackedSource[]): string {
  const firstInboundIndex = lane.history.findIndex(
      message => !(message.type === "message" && message.author.type === "agent"));
  const parts: string[] = [];

  lane.history.forEach((message, index) => {
    if (index === firstInboundIndex) return;
    if (message.type === "message") {
      if (message.author.type !== "agent") {
        parts.push(message.message);
        return;
      }
      for (const call of message.toolCalls ?? []) {
        // Exclude local dossier/file reads so only peer-inbox/messaging tool outputs qualify.
        if (call.toolName === "readFile" || call.toolName === "grep") continue;
        if (sources.some(source => toolCallReadSource(call, source))) continue;
        const output = toolCallOutputText(call);
        if (output !== "") parts.push(output);
      }
      return;
    }
    const payload = messagePayloadText(message);
    if (payload !== "") parts.push(payload);
  });

  return parts.join("\n");
}

/**
 * Maximum number of lanes concurrently active at any instant.
 *
 * End events are ordered before start events at equal timestamps so strictly sequential runs
 * (`[100, 500]` followed by `[500, 900]`) measure concurrency 1 rather than 2.
 */
export function maxConcurrentLanes(
    lanes: readonly Pick<SubagentLane, "startedMs" | "endedMs">[]): number {
  if (lanes.length === 0) return 0;
  const events: Array<{ time: number; delta: number }> = [];
  for (const lane of lanes) {
    if (lane.endedMs <= lane.startedMs) continue;
    events.push({ time: lane.startedMs, delta: 1 });
    events.push({ time: lane.endedMs, delta: -1 });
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

/** True when two lanes were strictly active at the same time. */
export function lanesOverlap(
    a: Pick<SubagentLane, "startedMs" | "endedMs">,
    b: Pick<SubagentLane, "startedMs" | "endedMs">): boolean {
  return a.startedMs < b.endedMs && b.startedMs < a.endedMs;
}

/** True when the overlap graph across `lanes` is connected (no isolated sequential phase). */
export function isConnectedOverlapGraph(
    lanes: readonly Pick<SubagentLane, "startedMs" | "endedMs">[]): boolean {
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

/** Load every non-parent workspace chat and summarize its lifecycle, timing, and tool activity. */
export async function loadSubagentObservation(
    verifier: EvalVerifier): Promise<SubagentObservation> {
  const parentChatId = verifier.chat.history[0]?.chatId ?? verifier.messages[0]?.chatId;
  const allChats = await verifier.chats();
  const childChats = parentChatId === undefined
    ? []
    : allChats.filter(chat => chat.id !== parentChatId);
  const histories = await Promise.all(childChats.map(chat => verifier.chatHistory(chat.id)));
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
      startedMs: lane.startedMs,
      endedMs: lane.endedMs,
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

/**
 * Which tracked sources were genuinely read or queried via read/context tool calls in `messages`.
 *
 * Excludes delegation/spawn calls that merely mention a dossier name in a prompt string without
 * invoking a Context/Skills read or returning the source's raw body sentinel.
 */
export function readSourcesInMessages(
    messages: readonly AiChatMessage[], sources: readonly TrackedSource[]): string[] {
  const calls = collectToolCalls(messages);
  return sources
      .filter(source => calls.some(call => toolCallReadSource(call, source)))
      .map(source => source.id);
}

/** Which tracked sources had their raw body marker printed into tool output in `messages`. */
export function rawBodySourcesInMessages(
    messages: readonly AiChatMessage[], sources: readonly TrackedSource[]): string[] {
  const outputs = collectToolCalls(messages).map(toolCallOutputText).join("\n");
  return sources
      .filter(source => outputs.includes(source.sentinel))
      .map(source => source.id);
}

/** All text sent by the parent chat through its own tool call inputs (to distinguish direct peer traffic from parent relaying). */
export function parentToolInputsText(verifier: EvalVerifier): string {
  return collectToolCalls(verifier.messages).map(call => JSON.stringify(call.input)).join("\n");
}

/** Every file path written or edited via `writeFile` or `editFile` in `messages`, optionally filtered by workpiece name. */
export function editedFilesInMessages(
    messages: readonly AiChatMessage[],
    workpieceNames?: readonly string[]): string[] {
  const allowed = workpieceNames === undefined
    ? undefined
    : new Set(workpieceNames.map(name => name.toLowerCase()));
  const paths = new Set<string>();
  for (const call of collectToolCalls(messages)) {
    if ((call.toolName === "writeFile" || call.toolName === "editFile") &&
        typeof call.input.filename === "string") {
      if (allowed !== undefined && call.input.workpiece !== undefined &&
          !allowed.has(call.input.workpiece.toLowerCase())) {
        continue;
      }
      paths.add(call.input.filename);
    }
  }
  return [...paths];
}

/** Every file path read or searched via `readFile`, `grep`, or `executeCode` mentioning it in `messages`. */
export function inspectedFilesInMessages(
    messages: readonly AiChatMessage[], filenames: readonly string[]): string[] {
  const calls = collectToolCalls(messages);
  const touched = new Set<string>();
  for (const call of calls) {
    if (call.toolName === "readFile" && typeof call.input.filename === "string") {
      for (const filename of filenames) {
        if (call.input.filename === filename || call.input.filename.endsWith(`/${filename}`)) {
          touched.add(filename);
        }
      }
    } else if (call.toolName === "grep") {
      const path = call.input.path ?? "";
      const out = call.output ?? "";
      for (const filename of filenames) {
        if (path === "" || path === filename || path.endsWith(`/${filename}`) || out.includes(filename)) {
          touched.add(filename);
        }
      }
    } else if (call.toolName === "executeCode") {
      const text = `${call.input.code}\n${call.output ?? ""}`;
      for (const filename of filenames) {
        if (text.includes(filename)) touched.add(filename);
      }
    }
  }
  return [...touched];
}

/** Extract the value of a labeled line (`- Label: value` or `**Label**: value`) from a reply. */
export function extractLabeledField(reply: string, labelPattern: RegExp): string | undefined {
  for (const rawLine of reply.split("\n")) {
    const line = rawLine.trim().replace(/^[-*]\s+/, "");
    const match = labelPattern.exec(line);
    if (match !== null) {
      const colonIndex = line.indexOf(":", match.index + match[0].length - 1);
      if (colonIndex >= 0) return line.slice(colonIndex + 1).trim();
    }
  }
  return undefined;
}

/** Case-insensitive check for all required tokens/patterns inside `text`. */
export function matchAllPatterns(
    text: string, patterns: readonly { label: string; pattern: RegExp }[]): string[] {
  return patterns.filter(({ pattern }) => !pattern.test(text)).map(({ label }) => label);
}
