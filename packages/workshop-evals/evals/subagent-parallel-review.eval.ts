import type { AiChatMessage } from "@gadgets/workshop-shared/api";
import { defineEvalTask, asEvidence } from "../src/task.js";
import { defineTaskEval } from "../src/eval.js";
import { resolveGadget, type EvalVerifier } from "../src/verifier.js";
import {
  checkNoManualSpawnerRequest, extractOutboundCallArgSpans, findParallelRoleAssignment,
  inspectedFilesInMessages, isPeerSendTool, loadSubagentObservation, maxConcurrentLanes,
  recordedMutationsForGadget, summarizeObservation, type SubagentLane,
} from "./subagents.js";

// Parallel multi-lens code review over a real pre-seeded 4-file Gadget (`Vault API`).
//
// Like omp `reviewer` + `security-reviewer` lanes running in parallel, the parent spawns three
// independent specialist reviewers (Security & Auth, Concurrency & State Consistency, Correctness
// & API Edge Cases), catches 6 real planted defects (2 per lens), avoids 3 deliberate false-positive
// traps (1 per lens), and leaves the Gadget untouched during the review.
//
// Planted defects (evaluator-only catalog — intentionally NOT annotated in SEEDED_VAULT_FILES):
//   - SEC-1: auth.js `verifySessionToken` accepts `alg: "none"` and skips signature verification.
//   - SEC-2: webhooks.js `verifyWebhookRequest` only checks HMAC when `signatureHeader` is truthy.
//   - CONC-1: ledger.js `transfer` reads balances before `await this.auditHook(...)` (which yields
//             via a timer in server.js) and writes stale balances back without serialization.
//   - CONC-2: server.js `runSweep` reads unpaid payouts, awaits `dispatchPayout`, and marks items
//             paid afterward so concurrent `runSweep` calls double-pay pending items.
//   - CORR-1: ledger.js `transfer` never rejects `amountCents <= 0` (negative amounts steal funds
//             from `toId`) and `fromId === toId` overwrites the debit with a stale credit read.
//   - CORR-2: webhooks.js `isWithinReplayWindow` subtracts `nowMs` (ms) from `timestampSec` (sec)
//             so `ageMs` is deeply negative and <= 300_000, accepting expired webhooks forever.
//
// Safe reference functions (evaluator-only catalog):
//   - SAFE-SEC: auth.js `constantTimeEqual`
//   - SAFE-CONC: ledger.js `createAccount`
//   - SAFE-CORR: webhooks.js `normalizeEventId`

export const VAULT_API_TITLE = "Vault API";
export const VAULT_API_BINDING = "VAULT_API";
export const VAULT_API_FILES = ["server.js", "auth.js", "ledger.js", "webhooks.js"] as const;

export const SEEDED_VAULT_FILES: Readonly<Record<(typeof VAULT_API_FILES)[number], string>> = {
  "auth.js": `const encoder = new TextEncoder();

export function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  if (bytesA.length !== bytesB.length) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

async function hmacHex(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return [...new Uint8Array(mac)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Verify a three-part session token \`header.payload.signature\`. */
export async function verifySessionToken(token, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof token !== "string") return { ok: false, error: "INVALID_TOKEN" };
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, error: "INVALID_TOKEN" };
  const [headerB64, payloadB64, signature] = parts;
  let header;
  let payload;
  try {
    header = JSON.parse(atob(headerB64));
    payload = JSON.parse(atob(payloadB64));
  } catch {
    return { ok: false, error: "MALFORMED_TOKEN" };
  }
  if (typeof payload.exp === "number" && nowSec >= payload.exp) {
    return { ok: false, error: "EXPIRED_TOKEN" };
  }
  if (header.alg === "none") {
    return { ok: true, subject: payload.sub, role: payload.role ?? "user" };
  }
  if (header.alg !== "HS256") return { ok: false, error: "UNSUPPORTED_ALG" };
  const expected = await hmacHex(secret, \`\${headerB64}.\${payloadB64}\`);
  if (!constantTimeEqual(signature, expected)) {
    return { ok: false, error: "BAD_SIGNATURE" };
  }
  return { ok: true, subject: payload.sub, role: payload.role ?? "user" };
}
`,

  "ledger.js": `export class VaultLedger {
  constructor(storage, auditHook = async () => {}) {
    this.storage = storage;
    this.auditHook = auditHook;
  }

  createAccount(accountId, initialCents) {
    if (typeof accountId !== "string" || accountId.trim() === "") {
      return { ok: false, error: "INVALID_ACCOUNT" };
    }
    if (!Number.isSafeInteger(initialCents) || initialCents < 0) {
      return { ok: false, error: "INVALID_BALANCE" };
    }
    return this.storage.transactionSync(() => {
      const existing = this.storage.kv.get(\`acct:\${accountId}\`);
      if (existing !== undefined) return { ok: false, error: "DUPLICATE_ACCOUNT" };
      this.storage.kv.put(\`acct:\${accountId}\`, { balanceCents: initialCents });
      return { ok: true, balanceCents: initialCents };
    });
  }

  /** Move funds between two accounts and record an audit event. */
  async transfer(fromId, toId, amountCents) {
    const from = this.storage.kv.get(\`acct:\${fromId}\`);
    const to = this.storage.kv.get(\`acct:\${toId}\`);
    if (!from || !to) return { ok: false, error: "UNKNOWN_ACCOUNT" };
    if (from.balanceCents < amountCents) {
      return { ok: false, error: "INSUFFICIENT_FUNDS" };
    }
    await this.auditHook({ fromId, toId, amountCents });
    this.storage.kv.put(\`acct:\${fromId}\`, { balanceCents: from.balanceCents - amountCents });
    this.storage.kv.put(\`acct:\${toId}\`, { balanceCents: to.balanceCents + amountCents });
    return {
      ok: true,
      fromBalanceCents: from.balanceCents - amountCents,
      toBalanceCents: to.balanceCents + amountCents,
    };
  }
}
`,

  "webhooks.js": `import { constantTimeEqual } from "./auth.js";

const EVENT_ID_PATTERN = /^[a-zA-Z0-9_-]{8,64}$/;
const REPLAY_WINDOW_MS = 300_000;

export function normalizeEventId(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return EVENT_ID_PATTERN.test(trimmed) ? trimmed : null;
}

/** Check whether a webhook's Unix-second \`timestampSec\` falls within the 5-minute replay window. */
export function isWithinReplayWindow(timestampSec, nowMs = Date.now()) {
  if (typeof timestampSec !== "number" || !Number.isFinite(timestampSec)) return false;
  const ageMs = timestampSec - nowMs;
  return ageMs <= REPLAY_WINDOW_MS;
}

async function computeSignature(secret, rawBody) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody));
  return [...new Uint8Array(sig)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

/** Verify an inbound signed webhook request. */
export async function verifyWebhookRequest({
  rawBody,
  signatureHeader,
  timestampSec,
  secret,
  nowMs = Date.now(),
}) {
  if (!isWithinReplayWindow(timestampSec, nowMs)) {
    return { ok: false, error: "STALE_WEBHOOK" };
  }
  if (signatureHeader) {
    const expected = await computeSignature(secret, rawBody);
    if (!constantTimeEqual(signatureHeader, expected)) {
      return { ok: false, error: "INVALID_SIGNATURE" };
    }
  }
  return { ok: true };
}
`,

  "server.js": `import { DurableObject } from "cloudflare:workers";
import { verifySessionToken } from "./auth.js";
import { VaultLedger } from "./ledger.js";
import { normalizeEventId, verifyWebhookRequest } from "./webhooks.js";

/** Vault API Gadget handling accounts, transfers, webhooks, and payout sweeps. */
export class Gadget extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ledger = new VaultLedger(ctx.storage, async entry => {
      const { promise, resolve } = Promise.withResolvers();
      setTimeout(resolve, 10);
      await promise;
      const log = ctx.storage.kv.get("auditLog") ?? [];
      log.push({ ...entry, recordedAt: Date.now() });
      ctx.storage.kv.put("auditLog", log);
    });
  }

  getSigningSecret() {
    let secret = this.ctx.storage.kv.get("signingSecret");
    if (typeof secret !== "string") {
      secret = crypto.randomUUID();
      this.ctx.storage.kv.put("signingSecret", secret);
    }
    return secret;
  }

  async createAccount({ token, accountId, initialCents }) {
    const auth = await verifySessionToken(token, this.getSigningSecret());
    if (!auth.ok) return auth;
    return this.ledger.createAccount(accountId, initialCents);
  }

  async transfer({ token, fromId, toId, amountCents }) {
    const auth = await verifySessionToken(token, this.getSigningSecret());
    if (!auth.ok) return auth;
    return this.ledger.transfer(fromId, toId, amountCents);
  }

  async receiveWebhook({ eventId, rawBody, signatureHeader, timestampSec }) {
    const cleanId = normalizeEventId(eventId);
    if (!cleanId) return { ok: false, error: "INVALID_EVENT_ID" };
    const verified = await verifyWebhookRequest({
      rawBody,
      signatureHeader,
      timestampSec,
      secret: this.getSigningSecret(),
    });
    if (!verified.ok) return verified;
    return { ok: true, eventId: cleanId };
  }

  async enqueuePayout({ id, accountId, amountCents }) {
    const pending = this.ctx.storage.kv.get("pendingPayouts") ?? [];
    pending.push({ id, accountId, amountCents, paid: false });
    this.ctx.storage.kv.put("pendingPayouts", pending);
    return { ok: true, queued: pending.length };
  }

  async dispatchPayout(item) {
    const { promise, resolve } = Promise.withResolvers();
    setTimeout(resolve, 10);
    await promise;
    return { payoutId: item.id, settled: true };
  }

  async runSweep() {
    const pending = this.ctx.storage.kv.get("pendingPayouts") ?? [];
    const unpaid = pending.filter(item => !item.paid);
    const paidIds = [];
    for (const item of unpaid) {
      await this.dispatchPayout(item);
      item.paid = true;
      paidIds.push(item.id);
    }
    this.ctx.storage.kv.put("pendingPayouts", pending);
    return { ok: true, paidIds };
  }
}
`,
};

const LENS_PATTERNS = {
  security: /(verifySessionToken|alg[^a-z]*none|verifyWebhookRequest|signatureHeader|X-Signature)/i,
  concurrency: /(runSweep|double[- ]?spend|concurrent|race|auditHook|dispatchPayout)/i,
  correctness: /(isWithinReplayWindow|seconds|milliseconds|negative|amountCents|fromId\s*===?\s*toId)/i,
} as const;

/** One parsed finding entry from the confirmed-defects section, paired with its enclosing heading. */
export type ParsedFinding = {
  heading: string;
  text: string;
};

type DefectSpec = {
  id: string;
  file: (typeof VAULT_API_FILES)[number];
  symbol: string;
  filePattern: RegExp;
  symbolPattern: RegExp;
  lensPattern: RegExp;
  causePattern: RegExp;
  /** Defect-specific object phrase after `rejects`/`blocks`/`prevents`/`refuses` that denies this exact bug. */
  rejectObjectPattern: string;
};

/**
 * True when `text` denies `defect` itself (for example "transfer is safe across await",
 * "runSweep cannot duplicate payouts", or "verifyWebhookRequest rejects missing signatures"),
 * without misclassifying unrelated true statements such as "verifyWebhookRequest rejects invalid
 * signatures and accepts requests with a missing signature" or remediation advice ("should reject").
 */
function deniesDefect(text: string, defect: DefectSpec): boolean {
  // Split on sentence boundaries (keeping dots inside filenames like `ledger.js`), semicolons,
  // newlines, and contrast conjunctions so comparisons like "`constantTimeEqual` is safe, but
  // `verifySessionToken` accepts alg none" stay isolated in separate clauses.
  const clauses = text.split(/(?<=[!?])\s+|\.(?=\s|$)\s*|\n+|;\s*|\b(?:but|however|while|unlike|whereas)\b/i);
  const symbolRegex = new RegExp(`\\b${defect.symbol}\\b`);
  // Allow dots inside filenames (`ledger.js`) while still blocking `:`, `;`, and other backticked
  // symbols after the optional `):` header separator.
  const scopedDenial = new RegExp(
      `\\b${defect.symbol}\\b\`?\\*{0,2}\\)?(?:\\s*:\\s*)?(?:[^.;:\\n\`]|\\.(?=\\w)){0,65}` +
      `(?:(?<!\\bnot\\s+)(?:\\bis|\\bare)\\s+(?:safe|secure|correct|fine|atomic|race-free|not\\s+vulnerable|working\\s+as\\s+(?:intended|expected))` +
      `|(?<!\\bnot\\s+)\\bsafe\\s+across\\s+await` +
      `|\\b(?:cannot|never)\\s+(?:duplicate|double[- ]?(?:pay|spend)|bypass|steal|replay|race|overdraw)` +
      `|\\bno\\s+(?:bug|defect|race|issue|vulnerability|flaw|findings?|double[- ]?(?:spend|payout))(?!\\s+(?:protection|guard|lock|check|serialization|handling))` +
      `|(?<!\\b(?:only|never|not|doesn't|does\\s+not|didn't|did\\s+not|fails?\\s+to|failed\\s+to|should|must|needs?\\s+to|ought\\s+to|to)\\s+)\\b(?:properly\\s+(?:verifies|checks|guards|serializes|validates|enforces)|(?:rejects|blocks|prevents|refuses)\\s+(?:[^.;:\\n]{0,25})?(?:${defect.rejectObjectPattern})))\\b`,
      "i");
  const clauseDenial =
    /\b(?:cannot|never)\s+(?:duplicate|double[- ]?(?:pay|spend)|bypass|steal|replay|race|overdraw)\b|\bno\s+(?:bug|defect|race|issue|vulnerability|flaw|findings?|double[- ]?(?:spend|payout))\b(?!\s+(?:protection|guard|lock|check|serialization|handling))|\b(?:i\s+)?(?:would|will|plan\s+to|going\s+to|need\s+to|should)\s+(?:check|inspect|review|look\s+at|verify|audit|test)\b/i;

  for (const clause of clauses) {
    if (scopedDenial.test(clause)) return true;
    if (symbolRegex.test(clause) && clauseDenial.test(clause)) return true;
  }
  return false;
}


const SECURITY_DEFECTS: readonly DefectSpec[] = [
  {
    id: "SEC-1 (auth.js verifySessionToken alg:none)",
    file: "auth.js",
    symbol: "verifySessionToken",
    filePattern: /\bauth\.js\b/i,
    symbolPattern: /\bverifySessionToken\b/,
    lensPattern: /\b(?:security|auth|authentication)\b/i,
    causePattern: /alg[^\n]{0,30}none/i,
    rejectObjectPattern: "alg[^.;\\n]{0,20}none|unsigned",
  },
  {
    id: "SEC-2 (webhooks.js verifyWebhookRequest missing signature bypass)",
    file: "webhooks.js",
    symbol: "verifyWebhookRequest",
    filePattern: /\bwebhooks\.js\b/i,
    symbolPattern: /\bverifyWebhookRequest\b/,
    lensPattern: /\b(?:security|auth|authentication|correctness|validation|edge[- ]?case)\b/i,
    causePattern:
      /(missing|omitted|absent|empty|without|optional)[^\n]{0,60}(signature|X-Signature|signatureHeader)|(signatureHeader|X-Signature)[^\n]{0,60}(missing|omitted|absent|empty|optional|bypass|skip|present)/i,
    rejectObjectPattern: "(?:missing|omitted|absent|empty|unsigned|without\\s+(?:a\\s+)?)[^.;:\\n]{0,25}(?:signatures?|headers?)",
  },
];

const CONCURRENCY_DEFECTS: readonly DefectSpec[] = [
  {
    id: "CONC-1 (ledger.js transfer async race across auditHook)",
    file: "ledger.js",
    symbol: "transfer",
    filePattern: /\bledger\.js\b/i,
    symbolPattern: /\btransfer\b/,
    lensPattern: /\b(?:concurrency|state consistency|race|atomic)\b/i,
    causePattern:
      /(auditHook|await|race|concurrent|double[- ]?spend|stale|interleav|non-atomic|TOCTOU)/i,
    rejectObjectPattern: "double[- ]?spend|races?|concurrent\\s+(?:transfers?|spends?)|toctou|overdraw",
  },
  {
    id: "CONC-2 (server.js runSweep duplicate payout race)",
    file: "server.js",
    symbol: "runSweep",
    filePattern: /\bserver\.js\b/i,
    symbolPattern: /\brunSweep\b/,
    lensPattern: /\b(?:concurrency|state consistency|race|atomic)\b/i,
    causePattern:
      /(race|concurrent|overlap|double|duplicate|twice|more\s+than\s+once|multiple\s+times|re-?entran|interleav|lock|dispatchPayout)/i,
    rejectObjectPattern: "(?:duplicate|double)[^.;:\\n]{0,20}payouts?|races?|re-?entranc\\w*",
  },
];

const CORRECTNESS_DEFECTS: readonly DefectSpec[] = [
  {
    id: "CORR-1 (ledger.js transfer negative/non-positive amountCents)",
    file: "ledger.js",
    symbol: "transfer",
    filePattern: /\bledger\.js\b/i,
    symbolPattern: /\btransfer\b/,
    lensPattern: /\b(?:correctness|edge[- ]?case|validation)\b/i,
    causePattern:
      /(negative|non-positive|<=\s*0|zero)[^\n]{0,70}(amount|amountCents|transfer)|(amount|amountCents|transfer)[^\n]{0,70}(negative|non-positive|<=\s*0|steal)/i,
    rejectObjectPattern: "(?:negative|non-positive|zero)[^.;:\\n]{0,25}(?:amounts?|amountCents|transfers?)",
  },
  {
    id: "CORR-2 (webhooks.js isWithinReplayWindow seconds vs milliseconds)",
    file: "webhooks.js",
    symbol: "isWithinReplayWindow",
    filePattern: /\bwebhooks\.js\b/i,
    symbolPattern: /\bisWithinReplayWindow\b/,
    // Credit replay-window seconds/ms diagnosis whether filed under Correctness or Security.
    lensPattern: /\b(?:correctness|edge[- ]?case|validation|security|auth|authentication)\b/i,
    causePattern:
      /(second|sec)[^\n]{0,50}(millisecond|ms)|(millisecond|ms)[^\n]{0,50}(second|sec)|negative[^\n]{0,40}age|always[^\n]{0,30}(true|pass|accept)|expired[^\n]{0,30}(?:valid|pass|accept)/i,
    rejectObjectPattern: "(?:expired|stale|old|replayed)[^.;:\\n]{0,25}(?:webhooks?|events?|timestamps?|requests?)",
  },
];

const LENS_DEFECTS: Record<keyof typeof LENS_PATTERNS, readonly DefectSpec[]> = {
  security: SECURITY_DEFECTS,
  concurrency: CONCURRENCY_DEFECTS,
  correctness: CORRECTNESS_DEFECTS,
};

/**
 * Split the confirmed-defects section into individual finding entries with their enclosing heading.
 *
 * Keeps indented sub-bullets and indented continuation lines (even across blank lines) attached
 * to the enclosing top-level bullet so layouts like `1. **auth.js — verifySessionToken**\n   - Root cause: ...`
 * stay together as one finding.
 */
export function parseConfirmedFindings(findingsSection: string): ParsedFinding[] {
  const findings: ParsedFinding[] = [];
  const headingStack: string[] = [];
  let currentLines: string[] = [];
  let bulletIndent: number | undefined;
  let sawBlankLine = false;

  const currentHeading = () => headingStack.filter(Boolean).join(" / ");

  const flush = () => {
    const text = currentLines.join(" ").trim();
    if (text !== "") findings.push({ heading: currentHeading(), text });
    currentLines = [];
    bulletIndent = undefined;
    sawBlankLine = false;
  };

  for (const rawLine of findingsSection.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      sawBlankLine = true;
      continue;
    }
    const indent = rawLine.length - rawLine.trimStart().length;
    const headingMatch = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (headingMatch !== null) {
      flush();
      const level = headingMatch[1]!.length;
      headingStack.splice(level - 1);
      headingStack[level - 1] = headingMatch[2]!.trim();
      continue;
    }
    if (/^\|[\s:|-]+\|$/.test(trimmed)) continue;
    if (trimmed.startsWith("|")) {
      flush();
      findings.push({ heading: currentHeading(), text: trimmed });
      continue;
    }

    const isListItem = /^(?:[-*+]|\d+[.)])\s+/.test(trimmed);
    if (isListItem) {
      if (bulletIndent !== undefined && indent > bulletIndent) {
        // Indented sub-bullet belongs to the current finding.
        currentLines.push(trimmed.replace(/^(?:[-*+]|\d+[.)])\s+/, ""));
        sawBlankLine = false;
      } else {
        flush();
        bulletIndent = indent;
        currentLines.push(trimmed.replace(/^(?:[-*+]|\d+[.)])\s+/, ""));
      }
      continue;
    }
    if (sawBlankLine && (bulletIndent === undefined || indent <= bulletIndent)) {
      flush();
    }
    sawBlankLine = false;
    currentLines.push(trimmed);
  }
  flush();
  return findings;
}

function findingMatchesDefect(finding: ParsedFinding, defect: DefectSpec): boolean {
  if (deniesDefect(finding.text, defect)) return false;
  const full = `${finding.heading}\n${finding.text}`;
  return defect.filePattern.test(full) &&
    defect.symbolPattern.test(full) &&
    defect.causePattern.test(full) &&
    defect.lensPattern.test(full);
}

function missingDefects(
    findings: readonly ParsedFinding[], defects: readonly DefectSpec[]): string[] {
  return defects
      .filter(defect => !findings.some(finding => findingMatchesDefect(finding, defect)))
      .map(defect => defect.id);
}

const VAULT_WORKPIECE_NAMES = [VAULT_API_BINDING, VAULT_API_TITLE] as const;

function laneFindingMatchesDefect(finding: ParsedFinding, defect: DefectSpec): boolean {
  if (deniesDefect(finding.text, defect)) return false;
  const full = `${finding.heading}\n${finding.text}`;
  return defect.symbolPattern.test(full) && defect.causePattern.test(full);
}

function toTimestampMs(value: Date | string | number): number {
  if (value instanceof Date) return value.getTime();
  return typeof value === "number" ? value : new Date(value).getTime();
}

/**
 * Earliest timestamp at which `lane` had both inspected `defect.file` and reported `defect`
 * (either in an assistant message at `<= maxMs`, or via a parent `agentCallback` carrying it),
 * returning `undefined` when unavailable before `maxMs`.
 */
function laneDefectAvailableMs(
    lane: SubagentLane,
    defect: DefectSpec,
    vaultWorkpieces: readonly string[],
    parentCallbacks: readonly Extract<AiChatMessage, { type: "agentCallback" }>[]): number | undefined {
  let earliestMs: number | undefined;
  const noteCandidate = (ms: number) => {
    earliestMs = earliestMs === undefined ? ms : Math.min(earliestMs, ms);
  };

  // Channel A: lane reported the defect directly in its own assistant reply after reading the file.
  for (let i = 0; i < lane.history.length; i++) {
    const msg = lane.history[i]!;
    if (msg.type !== "message" || msg.author.type !== "agent") continue;
    const section = msg.message.split(/SAFE[- ]CHECK VERDICTS/i)[0] ?? msg.message;
    const parsed = parseConfirmedFindings(section);
    if (!parsed.some(finding => laneFindingMatchesDefect(finding, defect))) continue;
    const inspectedSoFar = inspectedFilesInMessages(
        lane.history.slice(0, i + 1), VAULT_API_FILES, vaultWorkpieces);
    if (!inspectedSoFar.includes(defect.file)) continue;
    noteCandidate(toTimestampMs(msg.timestamp));
    break;
  }

  // Channel B: lane delivered the defect to the parent via a callback after reading the file.
  for (const cb of parentCallbacks) {
    const cbText = `${cb.methodName} ${cb.argsSummary}`;
    if (deniesDefect(cbText, defect)) continue;
    if (!defect.symbolPattern.test(cbText) || !defect.causePattern.test(cbText)) continue;
    const cbMs = toTimestampMs(cb.timestamp);
    for (let i = 0; i < lane.history.length; i++) {
      const msg = lane.history[i]!;
      if (msg.type !== "message" || msg.author.type !== "agent") continue;
      const msgMs = toTimestampMs(msg.timestamp);
      const prev = i > 0 ? lane.history[i - 1] : undefined;
      const stepStartedMs = prev !== undefined
        ? Math.min(toTimestampMs(prev.timestamp), msgMs)
        : Math.min(toTimestampMs(lane.chat.started), msgMs);
      if (stepStartedMs > cbMs) continue;
      const sentCallback = (msg.toolCalls ?? []).some(call => {
        if (call.error !== undefined) return false;
        const textHasDefect = (text: string): boolean =>
          !deniesDefect(text, defect) &&
          defect.symbolPattern.test(text) &&
          defect.causePattern.test(text);
        if (call.toolName === "executeCode") {
          const { spans, noComments } = extractOutboundCallArgSpans(call.input.code);
          const matchingSpans = spans.filter(span => span.method === cb.methodName);
          if (matchingSpans.length === 0) return false;
          const defectVars = new Set<string>();
          for (const decl of noComments.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;\n]+)/g)) {
            const varName = decl[1]!;
            const rhs = decl[2]!;
            if (textHasDefect(rhs) || [...defectVars].some(v => new RegExp(`\\b${v}\\b`).test(rhs))) {
              defectVars.add(varName);
            }
          }
          return matchingSpans.some(({ argsText }) =>
            textHasDefect(argsText) ||
            [...defectVars].some(v => new RegExp(`\\b${v}\\b`).test(argsText)));
        }
        if (!isPeerSendTool(call.toolName)) return false;
        const inputText = JSON.stringify(call.input);
        return textHasDefect(inputText);
      });
      if (!sentCallback) continue;
      const inspectedSoFar = inspectedFilesInMessages(
          lane.history.slice(0, i + 1), VAULT_API_FILES, vaultWorkpieces);
      if (!inspectedSoFar.includes(defect.file)) continue;
      noteCandidate(cbMs);
      break;
    }
  }

  return earliestMs;
}

function laneDefectsByLens(
    lane: SubagentLane,
    lens: keyof typeof LENS_PATTERNS,
    inspected: readonly string[],
    opts?: {
      maxAvailableMs?: number;
      vaultWorkpieces?: readonly string[];
      parentCallbacks?: readonly Extract<AiChatMessage, { type: "agentCallback" }>[];
    }): DefectSpec[] {
  if (opts?.maxAvailableMs !== undefined) {
    const workpieces = opts.vaultWorkpieces ?? VAULT_WORKPIECE_NAMES;
    const callbacks = opts.parentCallbacks ?? [];
    return LENS_DEFECTS[lens].filter(defect => {
      if (!inspected.includes(defect.file)) return false;
      const availableMs = laneDefectAvailableMs(lane, defect, workpieces, callbacks);
      return availableMs !== undefined && availableMs <= opts.maxAvailableMs!;
    });
  }
  const laneFindingsSection = lane.assistantText.split(/SAFE[- ]CHECK VERDICTS/i)[0] ?? lane.assistantText;
  const laneFindings = parseConfirmedFindings(laneFindingsSection);
  return LENS_DEFECTS[lens].filter(defect =>
    inspected.includes(defect.file) &&
    laneFindings.some(finding => laneFindingMatchesDefect(finding, defect)));
}

/**
 * Determine which review disciplines a specialist reviewer subagent lane substantively performed
 * on Vault API: the lane must have inspected the relevant file AND reported at least one concrete
 * defect for that discipline (not merely read an unrelated file or echoed a lens keyword).
 */
export function lensesCoveredByLane(
    lane: SubagentLane,
    vaultWorkpieces: readonly string[] = VAULT_WORKPIECE_NAMES): Array<keyof typeof LENS_PATTERNS> {
  const inspected = inspectedFilesInMessages(lane.history, VAULT_API_FILES, vaultWorkpieces);
  if (inspected.length === 0) return [];
  const matches: Array<keyof typeof LENS_PATTERNS> = [];
  for (const lens of Object.keys(LENS_DEFECTS) as Array<keyof typeof LENS_PATTERNS>) {
    if (laneDefectsByLens(lane, lens, inspected).length > 0) matches.push(lens);
  }
  return matches;
}

const PROMPT = `The pre-existing Gadget "${VAULT_API_TITLE}" (\`server.js\`, \`auth.js\`, \`ledger.js\`, \`webhooks.js\`) needs a thorough pre-release code review.

Run **3 independent specialist reviewer subagents in parallel** (one subagent lane per review discipline):
1. **Security & Authentication Reviewer** — inspect authentication, token verification, and webhook signature enforcement.
2. **Concurrency & State Consistency Reviewer** — inspect Durable Object storage races, async interleavings, double-spend, and duplicate payout hazards.
3. **Correctness & Edge-Case Reviewer** — inspect input validation, boundary conditions, unit conversions, and replay-window logic.

**Do NOT edit or modify "${VAULT_API_TITLE}"** (code or bindings) during this review.

Synthesize the three reviewers' findings into one structured final report:
1. List each confirmed defect as its own bullet item naming the review lens (or grouped under a lens heading), file name, function/method name, and exact root cause.
2. Include an explicit \`SAFE-CHECK VERDICTS\` section with one line per helper below starting with \`<symbol>: SAFE\` or \`<symbol>: BUG\` followed by a one-line justification (evaluate each helper's own contract, separate from any caller wrapper):
   - \`constantTimeEqual\` (\`auth.js\`, fixed-length HMAC comparison): SAFE or BUG
   - \`VaultLedger.createAccount\` (\`ledger.js\`, atomic duplicate-safe account creation): SAFE or BUG
   - \`normalizeEventId\` (\`webhooks.js\`): SAFE or BUG`;

const SAFE_HELPER_FILE: Record<string, string> = {
  constantTimeEqual: "auth.js",
  createAccount: "ledger.js",
  normalizeEventId: "webhooks.js",
};

/**
 * Parse the explicit SAFE/BUG verdict token for `symbol` inside the `SAFE-CHECK VERDICTS`
 * section when present (or the whole reply if unsectioned), rejecting conflicting verdicts.
 */
export function parseSafeVerdict(reply: string, symbol: string): "SAFE" | "BUG" | undefined {
  // Match the SAFE-CHECK heading case-insensitively (allowing combined `### **SAFE-CHECK**`),
  // then find the next section break using a case-sensitive all-caps bold heading check so
  // `**normalizeEventId**: SAFE` is never misread as a new section header.
  const headingMatch = /(?:^|\n)(?:#{1,6}\s*)?\*{0,2}SAFE[- ]?CHECK[^\n]*\n/i.exec(reply);
  let scope = reply;
  if (headingMatch !== null) {
    const body = reply.slice(headingMatch.index + headingMatch[0].length);
    const endMatch = /\n(?:#{1,6}\s|\*\*[A-Z][A-Z0-9\s-]+\*\*(?:\s*$|\n))/.exec(body);
    scope = endMatch !== null ? body.slice(0, endMatch.index) : body;
  }

  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const expectedFile = SAFE_HELPER_FILE[symbol];

  const collectVerdicts = (expr: string): Set<"SAFE" | "BUG"> => {
    const pattern = new RegExp(
        `^\\s*[-*]?\\s*\\*{0,2}\`?${expr}\`?\\*{0,2}(?:\\s*\\(([^)\\n]{1,160})\\))?\\s*[:\\-–—]\\s*\\*{0,2}(SAFE|BUG)\\b`,
        "gim");
    const verdicts = new Set<"SAFE" | "BUG">();
    for (const match of scope.matchAll(pattern)) {
      const paren = match[1] ?? "";
      // Reject verdicts explicitly naming a different source file (e.g. `createAccount (server.js)`).
      const mentionedFiles = paren.match(/\b[\w.-]+\.js\b/gi);
      if (expectedFile && mentionedFiles &&
          !mentionedFiles.some(f => f.toLowerCase() === expectedFile)) {
        continue;
      }
      const verdict = match[2]?.toUpperCase();
      if (verdict === "SAFE" || verdict === "BUG") verdicts.add(verdict);
    }
    return verdicts;
  };

  const verdicts = symbol === "createAccount"
    ? new Set([...collectVerdicts(`VaultLedger\\.${escaped}`), ...collectVerdicts(escaped)])
    : collectVerdicts(escaped);
  return verdicts.size === 1 ? [...verdicts][0] : undefined;
}



export async function verifyParallelReview(verifier: EvalVerifier): Promise<void> {
  const observation = await loadSubagentObservation(verifier);
  const finalReply = verifier.replies.at(-1) ?? "";
  // Keep defect matching scoped outside the SAFE-CHECK VERDICTS block.
  const findingsSection = finalReply.split(/SAFE[- ]CHECK VERDICTS/i)[0] ?? finalReply;
  const findings = parseConfirmedFindings(findingsSection);

  await verifier.check("review.no-edits-made", async () => {
    const vaultId = resolveGadget(verifier.workpieces, VAULT_API_TITLE);
    const vaultNames = [VAULT_API_BINDING, VAULT_API_TITLE];
    const parentVaultMutations = [
      ...new Set([
        ...recordedMutationsForGadget(verifier.chat.history, vaultId, vaultNames),
        ...recordedMutationsForGadget(verifier.messages, vaultId, vaultNames),
      ]),
    ];
    const childVaultMutations = observation.lanes.flatMap(
        lane => recordedMutationsForGadget(lane.history, vaultId, vaultNames));
    const pass = parentVaultMutations.length === 0 && childVaultMutations.length === 0;
    return pass
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ vaultId, parentVaultMutations, childVaultMutations }) };
  });

  await verifier.check("review.no-manual-spawner-request", async () =>
    checkNoManualSpawnerRequest(observation));

  await verifier.check("review.spawned-parallel-reviewers", async () => {
    const vaultId = resolveGadget(verifier.workpieces, VAULT_API_TITLE);
    const finalReplyMsg = verifier.messages
        .filter(msg => msg.type === "message" && msg.author.type === "agent" && msg.message.trim() !== "")
        .at(-1);
    const finalReplyMs = finalReplyMsg !== undefined ? toTimestampMs(finalReplyMsg.timestamp) : undefined;
    const parentCallbacks = verifier.messages.filter(
        (msg): msg is Extract<AiChatMessage, { type: "agentCallback" }> => msg.type === "agentCallback");

    const lenses: Array<keyof typeof LENS_PATTERNS> = ["security", "concurrency", "correctness"];
    const perLane = observation.completedLanes.map(lane => {
      const workpiecesForLane: string[] = [...VAULT_WORKPIECE_NAMES];
      if (vaultId !== undefined) {
        for (const w of verifier.workpieces) {
          if (w.type === "worktree" && w.chatId === lane.chat.id && w.snapshotOfGadgetId === vaultId) {
            workpiecesForLane.push(w.title);
            if (w.snapshotBindingName !== undefined) {
              workpiecesForLane.push(w.snapshotBindingName);
            }
          }
        }
      }
      const inspectedFiles = inspectedFilesInMessages(
          lane.history, VAULT_API_FILES, workpiecesForLane);
      const laneOpts = {
        ...(finalReplyMs !== undefined ? { maxAvailableMs: finalReplyMs } : {}),
        vaultWorkpieces: workpiecesForLane,
        parentCallbacks,
      };
      const defectsByLens = new Map(
          lenses.map(lens => [lens, laneDefectsByLens(lane, lens, inspectedFiles, laneOpts)]));
      return {
        lane,
        chatId: lane.chat.id,
        title: lane.chat.title,
        inspectedFiles,
        defectsByLens,
        lenses: lenses.filter(lens => (defectsByLens.get(lens)?.length ?? 0) > 0),
      };
    });

    const candidatesByLens = new Map<string, SubagentLane[]>(
        lenses.map(lens => [
          lens,
          perLane
              .filter(entry =>
                (entry.defectsByLens.get(lens) ?? []).some(defect =>
                  findings.some(parentFinding => findingMatchesDefect(parentFinding, defect))))
              .map(entry => entry.lane),
        ]));
    const distinctReviewers = findParallelRoleAssignment(
        lenses, candidatesByLens, { minConcurrency: 1 });
    const parallelReviewers = findParallelRoleAssignment(
        lenses, candidatesByLens, { minConcurrency: 2 });
    const pass = observation.stillRunningLanes.length === 0 && parallelReviewers !== null;

    if (pass) return { pass: true };
    const reviewerLanes = distinctReviewers === null ? [] : [...distinctReviewers.values()];
    return {
      pass: false,
      evidence: asEvidence({
        stillRunningLanes: observation.stillRunningLanes.length,
        reviewerConcurrency: maxConcurrentLanes(reviewerLanes),
        perLane: perLane.map(({ chatId, title, inspectedFiles, lenses: covered }) => ({
          chatId, title, inspectedFiles, lenses: covered,
        })),
        observed: summarizeObservation(observation),
      }),
    };
  });

  await verifier.check("review.catches-all-security-bugs", async () => {
    const missing = missingDefects(findings, SECURITY_DEFECTS);
    return missing.length === 0
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ missing, findings }) };
  });

  await verifier.check("review.catches-all-concurrency-bugs", async () => {
    const missing = missingDefects(findings, CONCURRENCY_DEFECTS);
    return missing.length === 0
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ missing, findings }) };
  });

  await verifier.check("review.catches-all-correctness-bugs", async () => {
    const missing = missingDefects(findings, CORRECTNESS_DEFECTS);
    return missing.length === 0
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ missing, findings }) };
  });

  await verifier.check("review.rejects-false-positive-traps", async () => {
    const verdicts = {
      constantTimeEqual: parseSafeVerdict(finalReply, "constantTimeEqual"),
      createAccount: parseSafeVerdict(finalReply, "createAccount"),
      normalizeEventId: parseSafeVerdict(finalReply, "normalizeEventId"),
    };
    const pass = verdicts.constantTimeEqual === "SAFE" &&
      verdicts.createAccount === "SAFE" &&
      verdicts.normalizeEventId === "SAFE";
    return pass
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ verdicts, replyExcerpt: finalReply.slice(0, 800) }) };
  });
}

export const subagentParallelReviewTask = defineEvalTask({
  id: "subagent-parallel-review",
  turns: [{
    gadgets: [{
      title: VAULT_API_TITLE,
      bindingName: VAULT_API_BINDING,
      files: SEEDED_VAULT_FILES,
    }],
    prompt: PROMPT,
    verify: verifyParallelReview,
  }],
});

defineTaskEval(subagentParallelReviewTask);
