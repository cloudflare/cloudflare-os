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
import { completeText } from "./ai-invoke.js";
import { getModel } from "./ai-models.js";
import { createWorkshopLogger } from "./observability.js";
import {
  chatKey,
  chatKeyPrefix,
  type ChatActivityTitleRecord,
  type OverseerStorage,
  type StoredChatMessage,
} from "./storage-schema/overseer-storage.js";

const logger = createWorkshopLogger("workshop.activity-titles");

const MAX_SPANS_PER_REQUEST = 32;
const MAX_TITLE_CHARS = 80;
const MAX_ASK_CHARS = 200;
const MAX_STEP_CHARS = 120;
const MAX_PROSE_CHARS = 140;
const MAX_ASK_LOOKBACK = 40;
const MAX_PROMPT_CHARS = 10_000;
const QUICK_MODEL_TIMEOUT_MS = 15_000;

const PROMPT_PREAMBLE = [
  "Write short plain-English titles for each work span below.",
  "Return ONLY a JSON object mapping each exact key string to a title.",
  "Rules:",
  "- Phase keys (p:...): 2 to 6 words, past tense, naming what was accomplished or found, never tool names or file counts (e.g. \"Fixed webhook retry bug\", \"Checked deployment logs\").",
  "- Rollup keys (r:...): 3 to 7 words summarizing the whole turn.",
  "- Plain text only, no quotes, no prefixes like \"Phase:\", no trailing period.",
  "- Never include secrets, tokens, or credentials. Omit any key you cannot summarize cleanly.",
].join("\n");

export type ActivityTitleQuickModel = {
  config: AiModelConfig;
  initiator: AiChatAuthorInfo;
};

export type ActivityTitleDeps = {
  env: Cloudflare.Env;
  gadgetId: string;
  storage: OverseerStorage;
  inFlight: Map<string, Promise<string | undefined>>;
  anchorOwner: Map<string, symbol>;
  isDeleted: () => boolean;
  getChatMetaOrThrow: (chatId: number) => { activeAgent?: unknown };
  nextChatSequencePeek: (chatId: number) => number;
  getCallerQuickModel: () => Promise<ActivityTitleQuickModel | undefined>;
};

function isValidSpan(span: ChatActivitySpan, nextSequence: number): boolean {
  return (
    Number.isSafeInteger(span.firstSequence) &&
    Number.isSafeInteger(span.lastSequence) &&
    span.firstSequence >= 0 &&
    span.firstSequence <= span.lastSequence &&
    span.lastSequence < nextSequence
  );
}

/**
 * Reads persisted quick-model activity titles whose first message sits in `messages` (assumed
 * ascending by `sequence`, as returned by `chatHistoryPage` and `getChatHistory`). Returns
 * `undefined` when empty so callers omit `activityTitles` from wire pages.
 */
export function readPageActivityTitles(
  storage: OverseerStorage,
  chatId: number,
  messages: readonly { sequence: number }[],
): Record<string, string> | undefined {
  if (messages.length === 0) return undefined;
  const minSeq = messages[0].sequence;
  const maxSeq = messages[messages.length - 1].sequence;
  const isContiguous = messages.length === maxSeq - minSeq + 1;
  const present = isContiguous ? null : new Set(messages.map((m) => m.sequence));
  const out: Record<string, string> = {};
  let count = 0;
  for (const row of storage.chatActivityTitles.list({
    prefix: chatKeyPrefix(chatId),
    start: chatKey(chatId, minSeq, 0),
    end: chatKey(chatId, maxSeq + 1, 0),
  })) {
    if (present && !present.has(row.firstSequence)) continue;
    out[activityTitleKey(row)] = row.title;
    count++;
  }
  return count > 0 ? out : undefined;
}

function clipClean(raw: string, maxChars: number): string | undefined {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed || containsCredentialPattern(collapsed)) return undefined;
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, maxChars - 3).trimEnd()}...`;
}

function safeField(value: unknown, maxChars = 64): string | undefined {
  return typeof value === "string" ? clipClean(value, maxChars) : undefined;
}

function basenameOf(path: unknown): string | undefined {
  if (typeof path !== "string") return undefined;
  const cleaned = path.replace(/^\/+|\/+$/g, "");
  if (!cleaned) return undefined;
  const last = cleaned.split("/").pop() ?? cleaned;
  return clipClean(last, 48);
}

function hostOf(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  try {
    return clipClean(new URL(url).hostname, 48);
  } catch {
    return undefined;
  }
}

function describeToolCall(call: AiToolCall): string {
  const err = call.error ? " (failed)" : "";
  switch (call.toolName) {
    case "executeCode": {
      const intent = extractCodeIntent(call.input.code);
      return `${intent ?? "Ran code"}${err}`;
    }
    case "readFile": {
      const name = basenameOf(call.input.filename);
      return `${name ? `Read ${name}` : "Read file"}${err}`;
    }
    case "writeFile": {
      const name = basenameOf(call.input.filename);
      return `${name ? `Wrote ${name}` : "Wrote file"}${err}`;
    }
    case "editFile": {
      const name = basenameOf(call.input.filename);
      return `${name ? `Edited ${name}` : "Edited file"}${err}`;
    }
    case "grep": {
      const pat = safeField(call.input.pattern, 40);
      return `${pat ? `Searched for "${pat}"` : "Searched files"}${err}`;
    }
    case "webFetch": {
      const host = hostOf(call.input.url);
      return `${host ? `Fetched ${host}` : "Fetched URL"}${err}`;
    }
    case "describeBinding": {
      const binding = safeField(String(call.input.name), 48);
      return `${binding ? `Inspected ${binding} binding` : "Inspected binding"}${err}`;
    }
    case "setBindingHook": {
      const binding = safeField(call.input.bindingName, 48);
      return `${binding ? `Configured ${binding} hook` : "Configured hook"}${err}`;
    }
    case "setGadgetBinding": {
      const binding = safeField(call.input.name ?? call.input.gadget, 48);
      return `${binding ? `Connected ${binding} binding` : "Updated gadget binding"}${err}`;
    }
    case "saveCapsuleAsBinding":
      return `Saved capsule as binding${err}`;
    case "createGadget":
      return `Created gadget${err}`;
    case "createWorktree":
      return `Created worktree${err}`;
    case "giveUp":
      return `Stopped work${err}`;
    case "observeUserChanges":
      return `Reviewed user edits${err}`;
    case "listBlueprints":
      return `Listed blueprints${err}`;
    case "listConnectableResources":
      return `Listed connectable resources${err}`;
    case "requestConnection":
      return `Requested connection${err}`;
    case "createExternalResource":
      return `Created external resource${err}`;
    default:
      // Unknown or model-hallucinated tool names are persisted verbatim by agent.ts; never
      // forward arbitrary unchecked strings into quick-model prompts.
      return `tool call${err}`;
  }
}

function describeActionObservation(
  storage: OverseerStorage,
  msg: Extract<StoredChatMessage, { type: "action" }>,
): string | undefined {
  const record = storage.actions.get(msg.actionId);
  if (!record || record.type !== "observation" || record.caller.from !== "agent") {
    return undefined;
  }
  const title = safeField(record.description.title, 72);
  const failed = record.state === "rejected" ? " (failed)" : "";
  return `${title ?? "Agent observation"}${failed}`;
}

function findPrecedingAsk(
  storage: OverseerStorage,
  chatId: number,
  beforeSequence: number,
  askCache: Map<number, string | undefined>,
): string | undefined {
  if (beforeSequence <= 0) return undefined;
  const cached = askCache.get(beforeSequence);
  if (cached !== undefined || askCache.has(beforeSequence)) return cached;

  const startSeq = Math.max(0, beforeSequence - MAX_ASK_LOOKBACK);
  let found: string | undefined;
  // Original `slashCommand` records are display-only and never enter model context
  // (api.ts); read only agent-visible user `message` records, filtered through `clipClean`.
  for (const msg of storage.chats.list({
    prefix: chatKeyPrefix(chatId),
    start: chatKey(chatId, startSeq),
    end: chatKey(chatId, beforeSequence),
    reverse: true,
    limit: MAX_ASK_LOOKBACK,
  })) {
    if (msg.type === "message" && msg.author.type === "user" && !msg.steered) {
      found = clipClean(msg.message, MAX_ASK_CHARS);
      break;
    }
  }
  askCache.set(beforeSequence, found);
  return found;
}

function clipStepList(steps: readonly string[], budgetChars: number): string {
  if (steps.length === 0 || budgetChars <= 0) return "";
  const joined = steps.join("; ");
  if (joined.length <= budgetChars) return joined;

  // Keep head and tail steps so both initial intent and final outcome remain visible.
  const headBudget = Math.max(60, Math.floor(budgetChars * 0.55));
  const tailBudget = Math.max(40, budgetChars - headBudget - 24);
  const head: string[] = [];
  let headLen = 0;
  for (const s of steps) {
    if (headLen + s.length + 2 > headBudget && head.length > 0) break;
    head.push(s);
    headLen += s.length + 2;
  }
  const tail: string[] = [];
  let tailLen = 0;
  for (let i = steps.length - 1; i >= head.length; i--) {
    const s = steps[i];
    if (tailLen + s.length + 2 > tailBudget && tail.length > 0) break;
    tail.unshift(s);
    tailLen += s.length + 2;
  }
  const omitted = steps.length - head.length - tail.length;
  if (omitted <= 0) return [...head, ...tail].join("; ").slice(0, budgetChars);
  return `${head.join("; ")}; ... (${omitted} more); ${tail.join("; ")}`.slice(0, budgetChars);
}

function mergeSpanIntervals(spans: readonly ChatActivitySpan[]): { start: number; end: number }[] {
  const sorted = spans.toSorted(
    (a, b) => a.firstSequence - b.firstSequence || a.lastSequence - b.lastSequence,
  );
  const merged: { start: number; end: number }[] = [];
  for (const s of sorted) {
    const prev = merged[merged.length - 1];
    if (prev && s.firstSequence <= prev.end + 1) {
      if (s.lastSequence > prev.end) prev.end = s.lastSequence;
    } else {
      merged.push({ start: s.firstSequence, end: s.lastSequence });
    }
  }
  return merged;
}

function sliceMessagesForSpan(
  sortedMessages: readonly StoredChatMessage[],
  span: ChatActivitySpan,
): StoredChatMessage[] {
  const slice: StoredChatMessage[] = [];
  for (const msg of sortedMessages) {
    if (msg.sequence < span.firstSequence) continue;
    if (msg.sequence > span.lastSequence) break;
    slice.push(msg);
  }
  return slice;
}

function buildPhaseDigest(
  storage: OverseerStorage,
  messages: readonly StoredChatMessage[],
  budgetChars: number,
): { hasWork: boolean; text: string } {
  const steps: string[] = [];
  for (const msg of messages) {
    if (msg.type === "message" && msg.author.type === "agent" && msg.toolCalls?.length) {
      for (const tc of msg.toolCalls) {
        steps.push(clipClean(describeToolCall(tc), MAX_STEP_CHARS) ?? "tool call");
      }
    } else if (msg.type === "action") {
      const obs = describeActionObservation(storage, msg);
      if (obs) steps.push(clipClean(obs, MAX_STEP_CHARS) ?? "Agent observation");
    } else if (msg.type === "useGadget") {
      steps.push("Used workspace gadget");
    }
  }
  return { hasWork: steps.length > 0, text: clipStepList(steps, budgetChars) };
}

function buildRollupDigest(
  storage: OverseerStorage,
  chatId: number,
  messages: readonly StoredChatMessage[],
  budgetChars: number,
): { hasWork: boolean; text: string } {
  // Reuse already-persisted child phase titles in this rollup span when available so long turns
  // summarize every phase instead of sampling only the earliest tool calls.
  const childTitles = new Map<string, string>();
  if (messages.length > 0) {
    const firstSeq = messages[0].sequence;
    const lastSeq = messages[messages.length - 1].sequence;
    for (const row of storage.chatActivityTitles.list({
      prefix: chatKeyPrefix(chatId),
      start: chatKey(chatId, firstSeq, 0),
      end: chatKey(chatId, lastSeq + 1, 0),
    })) {
      if (row.kind === "phase") {
        childTitles.set(`${row.firstSequence}:${row.lastSequence}`, row.title);
      }
    }
  }

  const parts: string[] = [];
  let hasWork = false;
  let stretchStart: number | null = null;
  let stretchEnd: number | null = null;
  let stretchSteps: string[] = [];

  const flushStretch = () => {
    if (stretchStart === null || stretchEnd === null || stretchSteps.length === 0) {
      stretchStart = null;
      stretchEnd = null;
      stretchSteps = [];
      return;
    }
    const saved = childTitles.get(`${stretchStart}:${stretchEnd}`);
    if (saved) {
      parts.push(`Phase: ${saved}`);
    } else {
      const preview = clipStepList(stretchSteps, 180);
      parts.push(`Phase: ${preview}`);
    }
    stretchStart = null;
    stretchEnd = null;
    stretchSteps = [];
  };

  for (const msg of messages) {
    if (msg.type === "message" && msg.author.type === "agent") {
      // Detect structural prose boundaries before screening text so filtered prose never merges
      // neighboring phases into a single stretch.
      const hasProse = msg.message.trim().length > 0;
      const prose = hasProse ? clipClean(msg.message, MAX_PROSE_CHARS) : undefined;
      if (hasProse) {
        flushStretch();
        if (prose) parts.push(`Note: ${prose}`);
      }
      if (msg.toolCalls?.length) {
        hasWork = true;
        if (stretchStart === null) stretchStart = msg.sequence;
        stretchEnd = msg.sequence;
        for (const tc of msg.toolCalls) {
          stretchSteps.push(clipClean(describeToolCall(tc), MAX_STEP_CHARS) ?? "tool call");
        }
      }
    } else if (msg.type === "action") {
      const obs = describeActionObservation(storage, msg);
      if (obs) {
        hasWork = true;
        if (stretchStart === null) stretchStart = msg.sequence;
        stretchEnd = msg.sequence;
        stretchSteps.push(clipClean(obs, MAX_STEP_CHARS) ?? "Agent observation");
      }
    } else if (msg.type === "useGadget") {
      hasWork = true;
      if (stretchStart === null) stretchStart = msg.sequence;
      stretchEnd = msg.sequence;
      stretchSteps.push("Used workspace gadget");
    } else if (msg.type !== "changes") {
      flushStretch();
    }
  }
  flushStretch();

  return { hasWork, text: clipStepList(parts, budgetChars) };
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
  const unfenced = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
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

/**
 * Resolves persisted quick-model titles for `rawSpans` in `chatId`, lazily generating missing
 * titles in one batched quick-model request while the chat is idle.
 */
export async function nameChatActivitySpans(
  deps: ActivityTitleDeps,
  chatId: number,
  rawSpans: readonly ChatActivitySpan[],
): Promise<Record<string, string>> {
  if (deps.isDeleted()) return {};
  const meta = deps.getChatMetaOrThrow(chatId);
  if (rawSpans.length === 0) return {};

  const nextSequence = deps.nextChatSequencePeek(chatId);
  const uniqueSpans = new Map<string, ChatActivitySpan>();
  for (const span of rawSpans) {
    if (!isValidSpan(span, nextSequence)) continue;
    const key = activityTitleKey(span);
    if (!uniqueSpans.has(key)) uniqueSpans.set(key, span);
  }
  if (uniqueSpans.size === 0) return {};

  const resolved: Record<string, string> = {};
  const missing: { key: string; span: ChatActivitySpan }[] = [];

  for (const [key, span] of uniqueSpans) {
    const existing = deps.storage.chatActivityTitles.get(
      chatKey(chatId, span.firstSequence, span.kind === "rollup" ? 1 : 0),
    );
    if (existing && existing.lastSequence === span.lastSequence) {
      resolved[key] = existing.title;
    } else if (missing.length < MAX_SPANS_PER_REQUEST) {
      missing.push({ key, span });
    }
  }

  // Only generate titles while the chat is idle so live phases never freeze prematurely.
  if (missing.length === 0 || meta.activeAgent !== undefined) {
    return resolved;
  }

  // Resolve the caller's quick model BEFORE taking single-flight reservations so a caller with
  // no quick model configured never blanks a concurrent caller's in-flight slot. Lookup failures
  // degrade to cached results instead of failing the RPC.
  let quick: ActivityTitleQuickModel | undefined;
  try {
    quick = await deps.getCallerQuickModel();
  } catch (err) {
    logger.warn("Failed to resolve quick model for chat activity titles", {
      event: "chat.activity_titles.quick_model.failed",
      chatId,
      statusCode: extractStatusCode(err),
    });
    return resolved;
  }
  if (!quick) return resolved;

  if (deps.isDeleted()) return resolved;
  const freshMetaBeforeReserve = deps.storage.chatMeta.get(chatId);
  if (!freshMetaBeforeReserve || freshMetaBeforeReserve.activeAgent !== undefined) {
    return resolved;
  }

  // Re-check storage and claim single-flight + per-anchor latest-writer tokens synchronously.
  const batchToken = Symbol("activity-titles-batch");
  const waiters: { key: string; promise: Promise<string | undefined> }[] = [];
  const reservations: {
    key: string;
    flightId: string;
    anchorId: string;
    span: ChatActivitySpan;
    deferred: PromiseWithResolvers<string | undefined>;
  }[] = [];

  for (const item of missing) {
    const existing = deps.storage.chatActivityTitles.get(
      chatKey(chatId, item.span.firstSequence, item.span.kind === "rollup" ? 1 : 0),
    );
    if (existing && existing.lastSequence === item.span.lastSequence) {
      resolved[item.key] = existing.title;
      continue;
    }

    const flightId = `${chatId}:${item.key}`;
    const existingFlight = deps.inFlight.get(flightId);
    if (existingFlight) {
      waiters.push({ key: item.key, promise: existingFlight });
      continue;
    }

    const anchorId = `${chatId}:${item.span.firstSequence}:${item.span.kind === "rollup" ? 1 : 0}`;
    const deferred = Promise.withResolvers<string | undefined>();
    deps.inFlight.set(flightId, deferred.promise);
    deps.anchorOwner.set(anchorId, batchToken);
    reservations.push({
      key: item.key,
      flightId,
      anchorId,
      span: item.span,
      deferred,
    });
  }

  if (reservations.length > 0) {
    const produced = new Map<string, string>();
    try {
      // Read only merged requested intervals so widely separated spans never materialize gaps.
      const intervals = mergeSpanIntervals(reservations.map((r) => r.span));
      const fetchedMessages: StoredChatMessage[] = [];
      for (const interval of intervals) {
        for (const msg of deps.storage.chats.list({
          prefix: chatKeyPrefix(chatId),
          start: chatKey(chatId, interval.start),
          end: chatKey(chatId, interval.end + 1),
        })) {
          fetchedMessages.push(msg);
        }
      }

      // Share repeated preceding asks across spans from the same turn and enforce MAX_PROMPT_CHARS
      // across the complete serialized prompt (preamble + asks + span blocks).
      const askCache = new Map<number, string | undefined>();
      const uniqueAsks = new Map<string, number>();
      const askLines: string[] = [];
      const prepared: {
        item: (typeof reservations)[number];
        askRef: number | undefined;
        slice: StoredChatMessage[];
      }[] = [];

      for (const item of reservations) {
        const slice = sliceMessagesForSpan(fetchedMessages, item.span);
        const ask = findPrecedingAsk(deps.storage, chatId, item.span.firstSequence, askCache);
        let askRef: number | undefined;
        if (ask) {
          askRef = uniqueAsks.get(ask);
          if (askRef === undefined) {
            askRef = uniqueAsks.size + 1;
            uniqueAsks.set(ask, askRef);
            askLines.push(`Ask #${askRef}: ${ask}`);
          }
        }
        prepared.push({ item, askRef, slice });
      }

      const headerBlock = askLines.length > 0
        ? `${PROMPT_PREAMBLE}\n\n${askLines.join("\n")}`
        : PROMPT_PREAMBLE;
      const availableBodyChars = Math.max(0, MAX_PROMPT_CHARS - headerBlock.length - 4);
      const overheadPerSpan = 48;
      const perSpanDigestBudget = Math.max(
        40,
        Math.floor(availableBodyChars / prepared.length) - overheadPerSpan,
      );

      const sections: string[] = [];
      const eligible = new Map<string, (typeof reservations)[number]>();
      let usedChars = headerBlock.length + 2;

      for (const entry of prepared) {
        const digest = entry.item.span.kind === "rollup"
          ? buildRollupDigest(deps.storage, chatId, entry.slice, perSpanDigestBudget)
          : buildPhaseDigest(deps.storage, entry.slice, perSpanDigestBudget);
        if (!digest.hasWork || !digest.text) continue;

        const askTag = entry.askRef !== undefined ? ` (Ask #${entry.askRef})` : "";
        const section = `Key: ${entry.item.key} (${entry.item.span.kind})${askTag}\nWork: ${digest.text}`;
        if (usedChars + section.length + 2 > MAX_PROMPT_CHARS && sections.length > 0) {
          break;
        }
        usedChars += section.length + 2;
        sections.push(section);
        eligible.set(entry.item.key, entry.item);
      }

      if (eligible.size > 0) {
        const prompt = `${headerBlock}\n\n${sections.join("\n\n")}`;
        let text: string | undefined;
        try {
          text = await completeText(
            getModel(deps.env, quick.config, quick.initiator, {
              metadata: { source: "activity-titles", gadgetId: deps.gadgetId, chatId },
            }),
            {
              signal: AbortSignal.timeout(QUICK_MODEL_TIMEOUT_MS),
              prompt,
            },
          );
        } catch (err) {
          // Omit the raw Error object so upstream provider response bodies never reach server logs.
          logger.warn("Failed to generate chat activity titles", {
            event: "chat.activity_titles.generate.failed",
            chatId,
            statusCode: extractStatusCode(err),
          });
        }

        if (text !== undefined) {
          const parsed = parseTitleMap(text, new Set(eligible.keys()));
          if (!parsed) {
            logger.warn("Quick model returned unparseable chat activity titles", {
              event: "chat.activity_titles.parse.failed",
              chatId,
            });
          } else if (!deps.isDeleted()) {
            const freshMeta = deps.storage.chatMeta.get(chatId);
            // Re-verify chat existence and idle state after inference so an active turn or deleted
            // chat never receives stale titles.
            if (freshMeta && freshMeta.activeAgent === undefined) {
              for (const [key, title] of parsed) {
                const entry = eligible.get(key);
                if (!entry) continue;
                // Only the latest reservation for a given storage anchor may write it, preventing
                // an older concurrent span (`p:1:2`) from overwriting a newer regroup (`p:1:5`).
                if (deps.anchorOwner.get(entry.anchorId) !== batchToken) continue;
                const record: ChatActivityTitleRecord = {
                  chatId,
                  kind: entry.span.kind,
                  firstSequence: entry.span.firstSequence,
                  lastSequence: entry.span.lastSequence,
                  title,
                };
                deps.storage.chatActivityTitles.put(record);
                produced.set(key, title);
                resolved[key] = title;
              }
            }
          }
        }
      }
    } finally {
      for (const item of reservations) {
        if (deps.inFlight.get(item.flightId) === item.deferred.promise) {
          deps.inFlight.delete(item.flightId);
        }
        if (deps.anchorOwner.get(item.anchorId) === batchToken) {
          deps.anchorOwner.delete(item.anchorId);
        }
        item.deferred.resolve(produced.get(item.key));
      }
    }
  }

  if (waiters.length > 0) {
    const settled = await Promise.all(waiters.map((w) => w.promise));
    for (let i = 0; i < waiters.length; i++) {
      const title = settled[i];
      if (title) resolved[waiters[i].key] = title;
    }
  }

  return resolved;
}
