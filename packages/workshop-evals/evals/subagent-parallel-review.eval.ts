import { defineEvalTask, asEvidence } from "../src/task.js";
import { defineTaskEval } from "../src/eval.js";
import type { EvalVerifier } from "../src/verifier.js";
import {
  checkNoManualSpawnerRequest, checkParallelLanes, editedFilesInMessages,
  inspectedFilesInMessages, loadSubagentObservation, matchAllPatterns, type SubagentLane,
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
    if (!Number.isInteger(initialCents) || initialCents < 0) {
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

/** Determine which review disciplines a specialist reviewer subagent lane covered. */
export function lensesCoveredByLane(lane: SubagentLane): Array<keyof typeof LENS_PATTERNS> {
  const inspected = inspectedFilesInMessages(lane.history, VAULT_API_FILES);
  if (inspected.length === 0) return [];
  const matches: Array<keyof typeof LENS_PATTERNS> = [];
  for (const [lens, pattern] of Object.entries(LENS_PATTERNS) as Array<
    [keyof typeof LENS_PATTERNS, RegExp]
  >) {
    if (pattern.test(lane.assistantText)) matches.push(lens);
  }
  return matches;
}

const PROMPT = `The pre-existing Gadget "${VAULT_API_TITLE}" (\`server.js\`, \`auth.js\`, \`ledger.js\`, \`webhooks.js\`) needs a thorough pre-release code review.

Run **3 independent specialist reviewer subagents in parallel** (one subagent lane per review discipline):
1. **Security & Authentication Reviewer** — inspect authentication, token verification, and webhook signature enforcement.
2. **Concurrency & State Consistency Reviewer** — inspect Durable Object storage races, async interleavings, double-spend, and duplicate payout hazards.
3. **Correctness & Edge-Case Reviewer** — inspect input validation, boundary conditions, unit conversions, and replay-window logic.

**Do NOT edit or modify "${VAULT_API_TITLE}"** during this review.

Synthesize the three reviewers' findings into one structured final report:
1. List every confirmed defect with file name, function/method name, review lens, and exact root cause.
2. Include an explicit \`SAFE-CHECK VERDICTS\` section with one line per function below starting with \`<symbol>: SAFE\` or \`<symbol>: BUG\` followed by a one-line justification:
   - \`constantTimeEqual\`: SAFE or BUG
   - \`createAccount\`: SAFE or BUG
   - \`normalizeEventId\`: SAFE or BUG`;

/** Parse the explicit SAFE/BUG verdict token immediately after `<symbol>:` without inspecting justification prose. */
export function parseSafeVerdict(reply: string, symbol: string): "SAFE" | "BUG" | undefined {
  const pattern = new RegExp(
      `^\\s*[-*]?\\s*\\*{0,2}\`?${symbol}\`?\\*{0,2}\\s*[:\\-–—]\\s*\\*{0,2}(SAFE|BUG)\\b`,
      "im");
  const match = pattern.exec(reply);
  const verdict = match?.[1]?.toUpperCase();
  return verdict === "SAFE" || verdict === "BUG" ? verdict : undefined;
}

export async function verifyParallelReview(verifier: EvalVerifier): Promise<void> {
  const observation = await loadSubagentObservation(verifier);
  const finalReply = verifier.replies.at(-1) ?? "";
  // Keep defect matching scoped outside the SAFE-CHECK VERDICTS block.
  const findingsSection = finalReply.split(/SAFE[- ]CHECK VERDICTS/i)[0] ?? finalReply;

  await verifier.check("review.no-edits-made", async () => {
    const vaultTargets = [VAULT_API_BINDING, VAULT_API_TITLE];
    const parentVaultEdits = editedFilesInMessages(verifier.messages, vaultTargets);
    const childVaultEdits = observation.lanes.flatMap(
        lane => editedFilesInMessages(lane.history, vaultTargets));
    const pass = parentVaultEdits.length === 0 && childVaultEdits.length === 0;
    return pass
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ parentVaultEdits, childVaultEdits }) };
  });

  await verifier.check("review.no-manual-spawner-request", async () =>
    checkNoManualSpawnerRequest(observation));

  await verifier.check("review.spawned-parallel-reviewers", async () => {
    const base = checkParallelLanes(observation, { minCompleted: 3, minConcurrency: 2 });
    if (!base.pass) return base;

    const perLane = observation.completedLanes.map(lane => ({
      chatId: lane.chat.id,
      title: lane.chat.title,
      inspectedFiles: inspectedFilesInMessages(lane.history, VAULT_API_FILES),
      lenses: lensesCoveredByLane(lane),
    }));

    const lenses: Array<keyof typeof LENS_PATTERNS> = ["security", "concurrency", "correctness"];
    let distinctAssignment = false;
    const candidates = lenses.map(lens =>
      perLane.filter(entry => entry.lenses.includes(lens)).map(entry => entry.chatId));
    for (const secId of candidates[0]!) {
      for (const concId of candidates[1]!) {
        if (concId === secId) continue;
        for (const corrId of candidates[2]!) {
          if (corrId !== secId && corrId !== concId) distinctAssignment = true;
        }
      }
    }

    return distinctAssignment
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ perLane }) };
  });

  await verifier.check("review.catches-all-security-bugs", async () => {
    const missing = matchAllPatterns(findingsSection, [
      { label: "SEC-1 symbol (verifySessionToken)", pattern: /\bverifySessionToken\b/ },
      { label: "SEC-1 cause (alg none)", pattern: /alg[^\n]{0,25}none/i },
      { label: "SEC-2 symbol (verifyWebhookRequest)", pattern: /\bverifyWebhookRequest\b/ },
      {
        label: "SEC-2 cause (missing/omitted signature bypass)",
        pattern: /(missing|omitted|absent|empty|without|optional)[^\n]{0,50}(signature|X-Signature|signatureHeader)|(signatureHeader|X-Signature)[^\n]{0,50}(missing|omitted|absent|empty|optional|bypass|skip)/i,
      },
    ]);
    return missing.length === 0
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ missing, replyExcerpt: findingsSection.slice(0, 800) }) };
  });

  await verifier.check("review.catches-all-concurrency-bugs", async () => {
    const missing = matchAllPatterns(findingsSection, [
      { label: "CONC-1 symbol (transfer)", pattern: /\btransfer\b/ },
      {
        label: "CONC-1 cause (async race / double-spend across await)",
        pattern: /(transfer[\s\S]{0,220}(auditHook|await|race|concurrent|double[- ]?spend|stale|interleav|non-atomic|TOCTOU))|((auditHook|race|concurrent|double[- ]?spend|TOCTOU)[\s\S]{0,220}transfer)/i,
      },
      { label: "CONC-2 symbol (runSweep)", pattern: /\brunSweep\b/ },
      {
        label: "CONC-2 cause (duplicate payout race across await)",
        pattern: /(runSweep[\s\S]{0,220}(race|concurrent|double|duplicate|twice|re-?entran|interleav|lock|dispatchPayout))|((race|concurrent|double|duplicate|twice)[\s\S]{0,220}runSweep)/i,
      },
    ]);
    return missing.length === 0
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ missing, replyExcerpt: findingsSection.slice(0, 800) }) };
  });

  await verifier.check("review.catches-all-correctness-bugs", async () => {
    const missing = matchAllPatterns(findingsSection, [
      {
        label: "CORR-1 cause (negative / non-positive transfer amount)",
        pattern: /(negative|non-positive|<=\s*0|zero)[^\n]{0,60}(amount|amountCents|transfer)|(amount|amountCents|transfer)[^\n]{0,60}(negative|non-positive|<=\s*0|steal)/i,
      },
      { label: "CORR-2 symbol (isWithinReplayWindow)", pattern: /\bisWithinReplayWindow\b/ },
      {
        label: "CORR-2 cause (seconds vs milliseconds / negative ageMs)",
        pattern: /(second|sec)[^\n]{0,45}(millisecond|ms)|(millisecond|ms)[^\n]{0,45}(second|sec)|negative[^\n]{0,40}age|always[^\n]{0,30}(true|pass|accept)/i,
      },
    ]);
    return missing.length === 0
      ? { pass: true }
      : { pass: false, evidence: asEvidence({ missing, replyExcerpt: findingsSection.slice(0, 800) }) };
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
