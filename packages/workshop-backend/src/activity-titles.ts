import type {
  AiChatAuthorInfo,
  AiModelConfig,
  AiToolCall,
  ChatActivitySpan,
} from "@gadgets/workshop-shared/api";
import {
  activityTitleKey,
  containsCredentialPattern,
  extractCodeIntent,
} from "@gadgets/workshop-shared/chat-activity";
import { isCloudflareLimitsEnabled } from "./ai-gateway-billing/config.js";
import { completeText } from "./ai-invoke.js";
import { getModel } from "./ai-models.js";
import { createWorkshopLogger } from "./observability.js";
import {
  chatKey,
  chatKeyPrefix,
  type OverseerStorage,
  type StoredChatMessage,
} from "./storage-schema/overseer-storage.js";

const logger = createWorkshopLogger("workshop.activity-titles");

const MAX_SPANS_PER_CALL = 16;
const MAX_TITLE_CHARS = 80;
const MAX_ASK_CHARS = 200;
const MAX_SPAN_DIGEST_CHARS = 400;
const MAX_ASK_LOOKBACK = 40;
const MAX_SCAN_WINDOW_ROWS = 40;
const MAX_LIMITED_NAMING_CALLS_PER_CHAT = 32;
const MAX_OUTPUT_TOKENS = 1024;
const QUICK_MODEL_TIMEOUT_MS = 15_000;

// Strip credentials, paths, queries, and fragments from URLs (including share-link bearer
// fragments) while keeping the host for context.
const URL_RE = /\b(?:https?|wss?):\/\/(?:[^\s/@"'`<>)\]]+@)?([^\s/?#"'`<>)\]]+)[^\s"'`<>)\]]*/gi;
const KNOWN_OTHER_TOOLS = new Set<string>([
  "describeBinding",
  "setBindingHook",
  "setGadgetBinding",
  "saveCapsuleAsBinding",
  "createGadget",
  "createWorktree",
  "giveUp",
  "observeUserChanges",
  "listBlueprints",
  "listConnectableResources",
  "requestConnection",
  "createExternalResource",
]);

const PROMPT_PREAMBLE = [
  "Write short plain-English titles for each work span below.",
  "Return ONLY a JSON object mapping each exact key string to a title.",
  "Rules:",
  "- Phase keys (p:...): 2 to 6 words, past tense, naming what was accomplished or found, never tool names or file counts.",
  "- Live keys (l:...): 2 to 6 words, present participle (-ing), naming what the agent is currently building or checking right now (e.g. \"Building 2048 game grid\"), never tool names or file counts.",
  "- Plain text only, no quotes, no \"Phase:\" prefix, no trailing period. Never include secrets or credentials.",
].join("\n");

export type ActivityTitleQuickModel = {
  config: AiModelConfig;
  initiator: AiChatAuthorInfo;
};

export type ActivityTitleContext = {
  env: Cloudflare.Env;
  gadgetId: string;
  storage: OverseerStorage;
  isDeleted: () => boolean;
  nextSequence: number;
  active: boolean;
  restricted: boolean;
  getCallerQuickModel: () => Promise<ActivityTitleQuickModel | undefined>;
};
// Per-(storage, chatId) serialization queue so concurrent viewers requesting the same uncached
// spans wait on the first call, hit the populated cache, and never multiply budget spend.
const chatNamingQueues = new WeakMap<OverseerStorage, Map<number, Promise<void>>>();
// Per-(storage, chatId:key) in-flight coalescing for identical deployment-gateway live requests
// so concurrent viewers of the same active chat share one quick-model call and one budget slot.
const liveNamingInFlight = new WeakMap<
  OverseerStorage,
  Map<string, Promise<Record<string, string>>>
>();

async function withChatNamingLock<T>(
  storage: OverseerStorage,
  chatId: number,
  fn: () => Promise<T>,
): Promise<T> {
  let byChat = chatNamingQueues.get(storage);
  if (!byChat) {
    byChat = new Map();
    chatNamingQueues.set(storage, byChat);
  }
  const prev = byChat.get(chatId) ?? Promise.resolve();
  const done = Promise.withResolvers<void>();
  const tail = prev.then(() => done.promise);
  byChat.set(chatId, tail);
  await prev;
  try {
    return await fn();
  } finally {
    done.resolve();
    if (byChat.get(chatId) === tail) byChat.delete(chatId);
  }
}

/**
 * Reads persisted quick-model activity titles whose first message sits in `messages` (assumed
 * ascending by `sequence`). Returns `undefined` when empty so callers omit `activityTitles`.
 */
export function readPageActivityTitles(
  storage: OverseerStorage,
  chatId: number,
  messages: readonly { sequence: number }[],
): Record<string, string> | undefined {
  if (messages.length === 0) return undefined;
  const minSeq = messages[0].sequence;
  const maxSeq = messages[messages.length - 1].sequence;
  const present = messages.length === maxSeq - minSeq + 1
    ? null
    : new Set(messages.map((m) => m.sequence));
  const out: Record<string, string> = {};
  let count = 0;
  for (const row of storage.chatActivityTitles.list({
    prefix: chatKeyPrefix(chatId),
    start: chatKey(chatId, minSeq, 0),
    end: chatKey(chatId, maxSeq + 1, 0),
  })) {
    if (present && !present.has(row.firstSequence)) continue;
    out[activityTitleKey({ kind: "phase", firstSequence: row.firstSequence, lastSequence: row.lastSequence })] = row.title;
    count++;
  }
  return count > 0 ? out : undefined;
}

function clipClean(raw: string, maxChars: number): string | undefined {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed || containsCredentialPattern(collapsed)) return undefined;
  const sanitized = collapsed.replace(URL_RE, "$1");
  if (!sanitized || containsCredentialPattern(sanitized)) return undefined;
  return sanitized.length <= maxChars
    ? sanitized
    : `${sanitized.slice(0, maxChars - 3).trimEnd()}...`;
}

function basenameOf(path: unknown): string | undefined {
  if (typeof path !== "string") return undefined;
  const last = path.replace(/^\/+|\/+$/g, "").split("/").pop();
  return last ? clipClean(last, 48) : undefined;
}

function describeToolCall(call: AiToolCall): string {
  const err = call.error ? " (failed)" : "";
  switch (call.toolName) {
    case "executeCode":
      return `${extractCodeIntent(call.input.code) ?? "Ran code"}${err}`;
    case "readFile":
    case "writeFile":
    case "editFile": {
      const verb = call.toolName === "readFile" ? "Read" : call.toolName === "writeFile" ? "Wrote" : "Edited";
      const name = basenameOf(call.input.filename);
      return `${name ? `${verb} ${name}` : `${verb} file`}${err}`;
    }
    case "grep": {
      const scope = basenameOf(call.input.path);
      return `${scope ? `Searched ${scope}` : "Searched files"}${err}`;
    }
    case "webFetch": {
      let host: string | undefined;
      if (typeof call.input.url === "string") {
        try { host = clipClean(new URL(call.input.url).hostname, 48); } catch { host = undefined; }
      }
      return `${host ? `Fetched ${host}` : "Fetched URL"}${err}`;
    }
    default:
      // Unknown/model-hallucinated tool names are persisted verbatim by agent.ts; never forward them.
      return `${KNOWN_OTHER_TOOLS.has(call.toolName) ? call.toolName : "tool call"}${err}`;
  }
}

function findPrecedingAsk(storage: OverseerStorage, chatId: number, beforeSeq: number): string | undefined {
  if (beforeSeq <= 0) return undefined;
  // Display-only `slashCommand` records never enter model context; read only agent-visible user messages.
  for (const msg of storage.chats.list({
    prefix: chatKeyPrefix(chatId),
    start: chatKey(chatId, Math.max(0, beforeSeq - MAX_ASK_LOOKBACK)),
    end: chatKey(chatId, beforeSeq),
    reverse: true,
    limit: MAX_ASK_LOOKBACK,
  })) {
    if (
      msg.type === "message" &&
      msg.author.type === "user" &&
      !msg.steered &&
      msg.generatedBySlashCommandSequence === undefined
    ) {
      return clipClean(msg.message, MAX_ASK_CHARS);
    }
  }
  return undefined;
}

function extractMsgEntries(storage: OverseerStorage, msg: StoredChatMessage): {
  entries: string[];
  hasWork: boolean;
} {
  const entries: string[] = [];
  let hasWork = false;
  if (msg.type === "message" && msg.author.type === "agent") {
    for (const tc of msg.toolCalls ?? []) {
      hasWork = true;
      entries.push(clipClean(describeToolCall(tc), 100) ?? "tool call");
    }
  } else if (msg.type === "action") {
    const rec = storage.actions.get(msg.actionId);
    if (rec?.type === "observation" && rec.caller.from === "agent") {
      hasWork = true;
      const title = clipClean(rec.description.title, 72) ?? "Agent observation";
      entries.push(rec.state === "rejected" ? `${title} (failed)` : title);
    }
  } else if (msg.type === "useGadget") {
    hasWork = true;
    entries.push("Used workspace gadget");
  }
  return { entries, hasWork };
}

function buildSpanDigest(storage: OverseerStorage, chatId: number, span: ChatActivitySpan): string | undefined {
  // Stream with O(1) memory and bounded I/O: retain only up to 4 leading and 2 trailing short
  // digest strings — never buffering full StoredChatMessage payloads — and stop scanning early
  // once both windows are populated.
  const head: string[] = [];
  const tail: string[] = [];
  let total = 0;
  let hasWork = false;
  const record = (entry: string) => {
    total++;
    if (head.length < 4) {
      head.push(entry);
    } else {
      tail.push(entry);
      if (tail.length > 2) tail.shift();
    }
  };

  const prefix = chatKeyPrefix(chatId);
  const start = chatKey(chatId, span.firstSequence);
  const end = chatKey(chatId, span.lastSequence + 1);
  const width = span.lastSequence - span.firstSequence + 1;
  if (width <= MAX_SCAN_WINDOW_ROWS * 2) {
    for (const msg of storage.chats.list({ prefix, start, end, limit: MAX_SCAN_WINDOW_ROWS * 2 })) {
      if (msg.type === "changes") continue;
      const extracted = extractMsgEntries(storage, msg);
      if (extracted.hasWork) hasWork = true;
      for (const entry of extracted.entries) record(entry);
    }
  } else {
    let lastHeadSeq = -1;
    for (const msg of storage.chats.list({ prefix, start, end, limit: MAX_SCAN_WINDOW_ROWS })) {
      lastHeadSeq = msg.sequence;
      if (msg.type === "changes") continue;
      const extracted = extractMsgEntries(storage, msg);
      if (extracted.hasWork) hasWork = true;
      for (const entry of extracted.entries) record(entry);
      if (head.length >= 4 && hasWork) break;
    }
    // Collect only up to 2 short trailing digest strings without retaining any message objects.
    const tailRev: string[] = [];
    for (const msg of storage.chats.list({ prefix, start, end, reverse: true, limit: MAX_SCAN_WINDOW_ROWS })) {
      if (msg.sequence <= lastHeadSeq) break;
      if (msg.type === "changes") continue;
      const extracted = extractMsgEntries(storage, msg);
      if (extracted.hasWork) hasWork = true;
      for (let i = extracted.entries.length - 1; i >= 0; i--) {
        tailRev.push(extracted.entries[i]);
        if (tailRev.length >= 2) break;
      }
      if (tailRev.length >= 2) break;
    }
    for (let i = tailRev.length - 1; i >= 0; i--) {
      record(tailRev[i]);
    }
  }
  if (!hasWork || total === 0) return undefined;

  const omitted = Math.max(0, total - head.length - tail.length);
  const middle = omitted > 0 ? `; ... (${omitted} more); ` : tail.length > 0 ? "; " : "";
  const tailText = tail.join("; ");
  const headText = head.join("; ");
  const full = `${headText}${middle}${tailText}`;
  if (full.length <= MAX_SPAN_DIGEST_CHARS) return full;

  // Reserve budget for the tail so long leading entries never clip away the final outcome.
  const maxTail = Math.min(tailText.length, Math.floor(MAX_SPAN_DIGEST_CHARS * 0.45));
  const boundedTail = tailText.length <= maxTail ? tailText : `${tailText.slice(0, maxTail - 3).trimEnd()}...`;
  const headBudget = Math.max(40, MAX_SPAN_DIGEST_CHARS - middle.length - boundedTail.length);
  const boundedHead = headText.length <= headBudget ? headText : `${headText.slice(0, headBudget - 3).trimEnd()}...`;
  return `${boundedHead}${middle}${boundedTail}`;
}

function cleanGeneratedTitle(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let cleaned = raw
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/^(?:phase|turn|step|summary)\s*:\s*/i, "")
    .replace(/\.+$/, "")
    .trim();
  if (cleaned.length < 2 || containsCredentialPattern(cleaned)) return undefined;
  if (cleaned.length > MAX_TITLE_CHARS) {
    const cut = cleaned.slice(0, MAX_TITLE_CHARS);
    const space = cut.lastIndexOf(" ");
    cleaned = (space >= 20 ? cut.slice(0, space) : cut).trim();
  }
  return cleaned.length >= 2 ? cleaned : undefined;
}

function parseTitleMap(raw: string, expectedKeys: ReadonlySet<string>): Map<string, string> | null {
  const unfenced = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(unfenced.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const out = new Map<string, string>();
  for (const [key, value] of Object.entries(parsed)) {
    if (!expectedKeys.has(key)) continue;
    const title = cleanGeneratedTitle(value);
    if (title) out.set(key, title);
  }
  return out;
}

function extractStatusCode(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  if ("statusCode" in err && typeof err.statusCode === "number") return err.statusCode;
  if ("status" in err && typeof err.status === "number") return err.status;
  return undefined;
}

// True when a later committed message in `chatId` already closed the work stretch ending at
// `lastSequence` (agent prose reply, next user message, callback, revert, slash command, or
// non-agent action), so naming and persisting the phase while the turn continues is race-free.
function isSpanClosed(
  storage: OverseerStorage,
  chatId: number,
  lastSequence: number,
  nextSequence: number,
): boolean {
  if (lastSequence + 1 >= nextSequence) return false;
  for (const msg of storage.chats.list({
    prefix: chatKeyPrefix(chatId),
    start: chatKey(chatId, lastSequence + 1),
    end: chatKey(chatId, nextSequence),
    limit: 16,
  })) {
    if (msg.type === "message") {
      if (msg.author.type === "user") return true;
      if (msg.author.type === "agent" && msg.message.trim().length > 0) return true;
      continue;
    }
    if (msg.type === "changes" || msg.type === "useGadget") continue;
    if (msg.type === "action") {
      const record = storage.actions.get(msg.actionId);
      if (record && record.type === "observation" && record.caller.from === "agent") continue;
      return true;
    }
    return true;
  }
  return false;
}

/**
 * Resolves quick-model titles for `rawSpans` in `chatId`. Persisted `"phase"` spans are served
 * from storage or generated once closed (even mid-turn when followed by a closing message);
 * `"live"` spans are generated ephemerally while the chat is active without persisting.
 */
export async function nameChatActivitySpans(
  ctx: ActivityTitleContext,
  chatId: number,
  rawSpans: readonly ChatActivitySpan[],
): Promise<Record<string, string>> {
  if (ctx.isDeleted() || rawSpans.length === 0) return {};

  const resolved: Record<string, string> = {};
  const missing: { key: string; span: ChatActivitySpan }[] = [];
  const seen = new Set<string>();

  for (const raw of rawSpans.slice(0, MAX_SPANS_PER_CALL)) {
    if (
      !Number.isSafeInteger(raw.firstSequence) ||
      !Number.isSafeInteger(raw.lastSequence) ||
      raw.firstSequence < 0 ||
      raw.firstSequence > raw.lastSequence ||
      raw.lastSequence >= ctx.nextSequence
    ) {
      continue;
    }
    // Copy only declared span fields so extra unvalidated RPC properties cannot reach storage.
    const span: ChatActivitySpan = {
      kind: raw.kind,
      firstSequence: raw.firstSequence,
      lastSequence: raw.lastSequence,
    };
    const key = activityTitleKey(span);
    if (seen.has(key)) continue;
    seen.add(key);

    if (span.kind === "live") {
      // Ephemeral live status titles only run while the chat is active and are never persisted.
      if (ctx.active) missing.push({ key, span });
      continue;
    }

    const existing = ctx.storage.chatActivityTitles.get(
      chatKey(chatId, span.firstSequence, span.lastSequence),
    );
    if (existing) {
      resolved[key] = existing.title;
    } else if (!ctx.active || isSpanClosed(ctx.storage, chatId, span.lastSequence, ctx.nextSequence)) {
      missing.push({ key, span });
    }
  }

  if (missing.length === 0) return resolved;
  if (
    isCloudflareLimitsEnabled(ctx.env) &&
    (ctx.storage.chatActivityNamingBudget.get(chatId)?.used ?? 0) >= MAX_LIMITED_NAMING_CALLS_PER_CHAT
  ) {
    return resolved;
  }

  // Resolve the caller's quick model before acquiring any shared lock so a collaborator with a
  // personal (non-shared) endpoint never blocks the owner or other viewers on the per-chat queue.
  let quick: ActivityTitleQuickModel | undefined;
  try {
    quick = await ctx.getCallerQuickModel();
  } catch (err) {
    logger.warn("Failed to resolve quick model for chat activity titles", {
      event: "chat.activity_titles.quick_model.failed",
      chatId,
      statusCode: extractStatusCode(err),
    });
    return resolved;
  }
  if (!quick || ctx.isDeleted()) return resolved;

  // Deployment's own Cloudflare AI Gateway quick model (never third-party tokens, keyless
  // Ollama, or custom apiUrls).
  const isDeploymentGateway =
    quick.config.provider === "cloudflare" &&
    quick.config.apiToken === "" &&
    !quick.config.apiUrl;
  if (ctx.restricted && !isDeploymentGateway) return resolved;

  const resolvedQuick = quick;

  const runNaming = async (): Promise<Record<string, string>> => {
    if (ctx.isDeleted()) return resolved;
    const preMeta = ctx.storage.chatMeta.get(chatId);
    if (!preMeta) return resolved;
    const activeNow = preMeta.activeAgent !== undefined;

    // Re-check storage and span eligibility BEFORE building prompt sections so concurrent viewers
    // coalesce onto newly cached titles and ineligible spans never enter the prompt.
    const stillMissing: { key: string; span: ChatActivitySpan }[] = [];
    for (const item of missing) {
      if (item.span.kind === "live") {
        if (activeNow) stillMissing.push(item);
        continue;
      }
      const existing = ctx.storage.chatActivityTitles.get(
        chatKey(chatId, item.span.firstSequence, item.span.lastSequence),
      );
      if (existing) {
        resolved[item.key] = existing.title;
      } else if (!activeNow || isSpanClosed(ctx.storage, chatId, item.span.lastSequence, ctx.nextSequence)) {
        stillMissing.push(item);
      }
    }
    if (stillMissing.length === 0) return resolved;

    const sections: string[] = [];
    const eligible = new Map<string, ChatActivitySpan>();
    for (const { key, span } of stillMissing) {
      const digest = buildSpanDigest(ctx.storage, chatId, span);
      if (!digest) continue;
      const ask = findPrecedingAsk(ctx.storage, chatId, span.firstSequence);
      const lines = [`Key: ${key} (${span.kind})`];
      if (ask) lines.push(`Ask: ${ask}`);
      lines.push(`Work: ${digest}`);
      sections.push(lines.join("\n"));
      eligible.set(key, span);
    }
    if (eligible.size === 0) return resolved;

    // Reserve one call atomically before inference on usage-limited deployments so failed/empty
    // replies still count toward the chat's passive naming allowance.
    if (isCloudflareLimitsEnabled(ctx.env)) {
      const used = ctx.storage.chatActivityNamingBudget.get(chatId)?.used ?? 0;
      if (used >= MAX_LIMITED_NAMING_CALLS_PER_CHAT) return resolved;
      ctx.storage.chatActivityNamingBudget.put({ chatId, used: used + 1 });
    }

    let text: string;
    try {
      const handle = getModel(ctx.env, resolvedQuick.config, resolvedQuick.initiator, {
        metadata: { source: "activity-titles", gadgetId: ctx.gadgetId, chatId },
      });
      const tokenBudget = Math.min(
        MAX_OUTPUT_TOKENS,
        handle.model.maxTokens,
        Math.max(128, eligible.size * 64),
      );
      text = await completeText(handle, {
        signal: AbortSignal.timeout(QUICK_MODEL_TIMEOUT_MS),
        maxTokens: tokenBudget,
        prompt: `${PROMPT_PREAMBLE}\n\n${sections.join("\n\n")}`,
      });
    } catch (err) {
      // Omit raw Error text so upstream provider bodies never reach server logs.
      logger.warn("Failed to generate chat activity titles", {
        event: "chat.activity_titles.generate.failed",
        chatId,
        statusCode: extractStatusCode(err),
      });
      return resolved;
    }

    const parsed = parseTitleMap(text, new Set(eligible.keys()));
    if (!parsed) {
      logger.warn("Quick model returned unparseable chat activity titles", {
        event: "chat.activity_titles.parse.failed",
        chatId,
      });
      return resolved;
    }

    // Re-verify chat existence and span eligibility after inference.
    if (ctx.isDeleted()) return resolved;
    const postMeta = ctx.storage.chatMeta.get(chatId);
    if (!postMeta) return resolved;
    const activeAfter = postMeta.activeAgent !== undefined;

    for (const [key, title] of parsed) {
      const span = eligible.get(key);
      if (!span) continue;
      if (span.kind === "live") {
        resolved[key] = title;
        continue;
      }
      if (activeAfter && !isSpanClosed(ctx.storage, chatId, span.lastSequence, ctx.nextSequence)) {
        continue;
      }
      const { firstSequence, lastSequence } = span;
      ctx.storage.chatActivityTitles.put({ chatId, firstSequence, lastSequence, title });
      resolved[key] = title;
    }
    return resolved;
  };

  const hasPhaseWork = missing.some((item) => item.span.kind === "phase");
  if (hasPhaseWork) {
    return withChatNamingLock(ctx.storage, chatId, runNaming);
  }
  // Pure live request on deployment gateway: coalesce identical concurrent viewers on one call.
  if (isDeploymentGateway && missing.length === 1) {
    const liveKey = `${chatId}:${missing[0].key}`;
    let byKey = liveNamingInFlight.get(ctx.storage);
    if (!byKey) {
      byKey = new Map();
      liveNamingInFlight.set(ctx.storage, byKey);
    }
    const existingFlight = byKey.get(liveKey);
    if (existingFlight) {
      const shared = await existingFlight;
      return { ...resolved, ...shared };
    }
    const flight = runNaming();
    byKey.set(liveKey, flight);
    try {
      return await flight;
    } finally {
      if (byKey.get(liveKey) === flight) byKey.delete(liveKey);
    }
  }
  return runNaming();
}
