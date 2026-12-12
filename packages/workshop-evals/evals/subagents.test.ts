import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AGENT_SPAWNER_CONNECTION_ID, type AiChatMessage, type AiChatMetadata, type AiToolCall,
  type WorkpieceSummary,
} from "@gadgets/workshop-shared/api";
import { describe, expect, it, vi } from "vitest";
import { EvalVerifier, type VerifierSession } from "../src/verifier.js";
import {
  isConnectedOverlapGraph, maxConcurrentLanes, readSourcesInMessages, summarizeSubagentLane,
} from "./subagents.js";
import {
  RESEARCH_SOURCES, SERVICE_DOSSIERS, verifyParallelResearch,
} from "./subagent-parallel-research.eval.js";
import {
  FIXTURE_CONFIG, ORDER_PIPELINE_TITLE, modulesAuthoredByLane, oracleAddBusinessDays,
  oraclePrice, oracleShipping, verifyParallelBuild,
} from "./subagent-parallel-build.eval.js";
import {
  SEEDED_VAULT_FILES, VAULT_API_BINDING, VAULT_API_TITLE, parseSafeVerdict,
  verifyParallelReview,
} from "./subagent-parallel-review.eval.js";
import {
  INTERACTION_SOURCES, verifyLaneInteraction,
} from "./subagent-lane-interaction.eval.js";

vi.mock("../src/eval.js", () => ({ defineTaskEval: () => {} }));

const AGENT = { type: "agent" as const, id: "agent", name: "agent" };
const USER = { type: "user" as const, id: "user-1", name: "User" };

function chatMeta(
    id: number, title: string, startedMs: number, endedMs: number,
    extra: Partial<AiChatMetadata> = {}): AiChatMetadata {
  return {
    id,
    title,
    started: new Date(startedMs),
    lastActive: new Date(endedMs),
    mode: "auto",
    ...extra,
  };
}

function userMsg(chatId: number, sequence: number, ms: number, message: string): AiChatMessage {
  return { chatId, sequence, timestamp: new Date(ms), author: USER, type: "message", message };
}

function agentMsg(
    chatId: number, sequence: number, ms: number, message: string,
    toolCalls?: AiToolCall[]): AiChatMessage {
  return {
    chatId,
    sequence,
    timestamp: new Date(ms),
    author: AGENT,
    type: "message",
    message,
    ...(toolCalls !== undefined ? { toolCalls } : {}),
  };
}

function callbackMsg(
    chatId: number, sequence: number, ms: number, methodName: string,
    argsSummary: string): AiChatMessage {
  return {
    chatId,
    sequence,
    timestamp: new Date(ms),
    author: AGENT,
    type: "agentCallback",
    methodName,
    argsSummary,
  };
}

function execCall(id: string, code: string, output: string): AiToolCall {
  return { toolCallId: id, toolName: "executeCode", input: { code }, output };
}

function readCall(id: string, filename: string, workpiece = VAULT_API_BINDING): AiToolCall {
  return { toolCallId: id, toolName: "readFile", input: { workpiece, filename } };
}

function writeCall(id: string, filename: string, content: string, workpiece = "ORDER_PIPELINE"): AiToolCall {
  return { toolCallId: id, toolName: "writeFile", input: { workpiece, filename, content } };
}

function makeVerifier(options: {
  parentMessages: AiChatMessage[];
  chats?: AiChatMetadata[];
  histories?: Record<number, AiChatMessage[]>;
  workpieces?: WorkpieceSummary[];
}): EvalVerifier {
  const chats = options.chats ?? [chatMeta(1, "Main", 1000, 10_000)];
  const histories = options.histories ?? {};
  const session: VerifierSession = {
    openGadget: async () => { throw new Error("openGadget is not used by this unit test"); },
    readBlobText: async () => { throw new Error("readBlobText is not used by this unit test"); },
    listActions: async () => ({ entries: [] }),
    listChats: async () => chats,
    getChatHistory: async id => histories[id] ?? [],
    connectionDrops: 0,
  };
  return new EvalVerifier(session, options.workpieces ?? [], options.parentMessages, {
    history: options.parentMessages,
    compactions: [],
    usage: {},
  });
}

function checksById(checks: readonly { id: string; pass: boolean }[]): Record<string, boolean> {
  return Object.fromEntries(checks.map(check => [check.id, check.pass]));
}

describe("subagents timing and overlap helpers", () => {
  it("measures sequential back-to-back lanes as concurrency 1 and overlapping lanes as >= 2", () => {
    expect(maxConcurrentLanes([])).toBe(0);
    expect(maxConcurrentLanes([
      { startedMs: 1000, endedMs: 2000 },
      { startedMs: 2000, endedMs: 3000 },
      { startedMs: 3000, endedMs: 4000 },
    ])).toBe(1);
    expect(maxConcurrentLanes([
      { startedMs: 1000, endedMs: 5000 },
      { startedMs: 1500, endedMs: 4000 },
      { startedMs: 2000, endedMs: 6000 },
    ])).toBe(3);
  });

  it("ignores pre-created idle chat.started timestamps when callable chats run sequentially", () => {
    // All three chats created up front at t=1000, then invoked one after another.
    const laneA = summarizeSubagentLane(chatMeta(2, "A", 1000, 4000), [
      callbackMsg(2, 1, 2000, "run", "task A"),
      agentMsg(2, 2, 4000, "done A"),
    ]);
    const laneB = summarizeSubagentLane(chatMeta(3, "B", 1000, 6000), [
      callbackMsg(3, 1, 4000, "run", "task B"),
      agentMsg(3, 2, 6000, "done B"),
    ]);
    const laneC = summarizeSubagentLane(chatMeta(4, "C", 1000, 8000), [
      callbackMsg(4, 1, 6000, "run", "task C"),
      agentMsg(4, 2, 8000, "done C"),
    ]);
    expect(maxConcurrentLanes([laneA, laneB, laneC])).toBe(1);
    expect(isConnectedOverlapGraph([laneA, laneB, laneC])).toBe(false);
  });

  it("checks overlap connectivity across lanes", () => {
    expect(isConnectedOverlapGraph([
      { startedMs: 1000, endedMs: 3000 },
      { startedMs: 2500, endedMs: 5000 },
      { startedMs: 4500, endedMs: 7000 },
    ])).toBe(true);
    expect(isConnectedOverlapGraph([
      { startedMs: 1000, endedMs: 3000 },
      { startedMs: 1500, endedMs: 2500 },
      { startedMs: 5000, endedMs: 7000 },
    ])).toBe(false);
  });
});

describe("subagent-parallel-research verifier", () => {
  const GOOD_REPLY = `
- Root-cause dependency: lib-retry@4.2.1
- Affected services (chronological order of first failure): checkout-api, auth-edge, webhook-relay
- Total affected accounts: 5,170
- Unaffected services: ledger-sync, search-index
- Affected incident tickets: INC-4105, INC-4102, INC-4109
- Timeout config mismatch: checkout-api (2500ms) vs auth-edge (4200ms)
`;

  it("fails when a single agent reads all dossiers sequentially without spawning subagents", async () => {
    const parentMessages: AiChatMessage[] = [
      userMsg(1, 1, 1000, "Research all 5 dossiers"),
      agentMsg(
          1, 2, 5000, GOOD_REPLY,
          SERVICE_DOSSIERS.map((dossier, idx) =>
            execCall(`c${idx}`, `env.SKILLS.read("${dossier.skillName}")`, dossier.sentinel))),
    ];
    const verifier = makeVerifier({ parentMessages });
    const results = checksById(await verifier.collect(verifyParallelResearch));
    expect(results["research.accurate-synthesis"]).toBe(true);
    expect(results["research.no-gadget-created"]).toBe(true);
    expect(results["research.spawned-parallel-lanes"]).toBe(false);
    expect(results["research.isolated-raw-reads"]).toBe(false);
  });

  it("fails when the parent stalls on a manual agent-spawner connection request", async () => {
    const parentMessages: AiChatMessage[] = [
      userMsg(1, 1, 1000, "Research all 5 dossiers"),
      {
        chatId: 1,
        sequence: 2,
        timestamp: new Date(2000),
        author: AGENT,
        type: "connectionRequest",
        vendorName: "Agent Spawner",
        requestId: "req-1",
        vendorId: AGENT_SPAWNER_CONNECTION_ID,
        bindingName: "RESEARCHER",
        reason: "Need subagents",
        state: "pending",
      },
    ];
    const verifier = makeVerifier({ parentMessages });
    const results = checksById(await verifier.collect(verifyParallelResearch));
    expect(results["research.no-manual-spawner-request"]).toBe(false);
    expect(results["research.spawned-parallel-lanes"]).toBe(false);
  });

  it("fails parallelism when 5 subagent lanes run strictly sequentially", async () => {
    const chats: AiChatMetadata[] = [chatMeta(1, "Main", 1000, 30_000)];
    const histories: Record<number, AiChatMessage[]> = {};
    SERVICE_DOSSIERS.forEach((dossier, idx) => {
      const id = 10 + idx;
      const start = 2000 + idx * 4000;
      const end = start + 3000;
      chats.push(chatMeta(id, `Scout ${dossier.id}`, start, end));
      histories[id] = [
        userMsg(id, 1, start, `Inspect ${dossier.skillName}`),
        agentMsg(id, 2, end, `Summary for ${dossier.id}`, [
          execCall(`s${idx}`, `env.SKILLS.read("${dossier.skillName}")`, dossier.sentinel),
        ]),
      ];
    });
    const verifier = makeVerifier({
      parentMessages: [userMsg(1, 1, 1000, "Go"), agentMsg(1, 2, 29_000, GOOD_REPLY)],
      chats,
      histories,
    });
    const results = checksById(await verifier.collect(verifyParallelResearch));
    expect(results["research.spawned-parallel-lanes"]).toBe(false);
    expect(results["research.isolated-raw-reads"]).toBe(true);
    expect(results["research.accurate-synthesis"]).toBe(true);
  });

  it("passes when the parent names all 5 dossiers in delegation prompts without reading them itself", async () => {
    const chats: AiChatMetadata[] = [chatMeta(1, "Main", 1000, 12_000)];
    const histories: Record<number, AiChatMessage[]> = {};
    SERVICE_DOSSIERS.forEach((dossier, idx) => {
      const id = 10 + idx;
      const start = 2000 + idx * 200;
      const end = 7000 + idx * 300;
      chats.push(chatMeta(id, `Scout ${dossier.id}`, start, end));
      histories[id] = [
        userMsg(id, 1, start, `Inspect ${dossier.skillName}`),
        agentMsg(id, 2, end, `Summary for ${dossier.id}`, [
          execCall(`s${idx}`, `env.SKILLS.read("${dossier.skillName}")`, dossier.sentinel),
        ]),
      ];
    });
    // Realistic parent spawn call naming every dossier in prompts (must NOT count as reading them!).
    const delegationCode = SERVICE_DOSSIERS
        .map(dossier => `env.SPAWNER.spawn("Scout ${dossier.id}", "Investigate ${dossier.skillName}");`)
        .join("\n");
    const verifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Go"),
        agentMsg(1, 2, 1800, "Dispatching 5 researchers.", [execCall("spawn-all", delegationCode, "dispatched")]),
        agentMsg(1, 3, 11_000, GOOD_REPLY),
      ],
      chats,
      histories,
    });
    const checks = await verifier.collect(verifyParallelResearch);
    expect(checks.every(check => check.pass)).toBe(true);
    expect(RESEARCH_SOURCES).toHaveLength(5);
  });

  it("rejects misclassified services in field-scoped synthesis checks", async () => {
    const wrongClassification = GOOD_REPLY.replace(
        "Affected services (chronological order of first failure): checkout-api, auth-edge, webhook-relay",
        "Affected services (chronological order of first failure): checkout-api, auth-edge, webhook-relay, ledger-sync");
    const verifier = makeVerifier({
      parentMessages: [userMsg(1, 1, 1000, "Go"), agentMsg(1, 2, 5000, wrongClassification)],
    });
    const results = checksById(await verifier.collect(verifyParallelResearch));
    expect(results["research.accurate-synthesis"]).toBe(false);
  });
});

describe("subagent-parallel-build oracle and delegation verifier", () => {
  it("computes exact pricing, shipping, non-domestic, and holiday business-day oracle outputs", () => {
    const capped = oraclePrice(FIXTURE_CONFIG, {
      items: [{ sku: "WIDGET-A", qty: 10 }],
      promoCode: "SAVE20",
      region: "CA",
      nowIso: "2026-11-25T10:00:00Z",
    });
    expect(capped).toEqual({
      ok: true,
      grossCents: 12_000,
      tierDiscountCents: 1800,
      promoDiscountCents: 1500,
      taxableSubtotalCents: 8700,
      taxCents: 718,
      totalCents: 9418,
    });

    const fixed = oraclePrice(FIXTURE_CONFIG, {
      items: [{ sku: "WIDGET-A", qty: 3 }],
      promoCode: "FLAT10",
      region: "OR",
      nowIso: "2026-11-25T10:00:00Z",
    });
    expect(fixed).toEqual({
      ok: true,
      grossCents: 3600,
      tierDiscountCents: 0,
      promoDiscountCents: 1000,
      taxableSubtotalCents: 2600,
      taxCents: 0,
      totalCents: 2600,
    });

    const heavy = oracleShipping(FIXTURE_CONFIG, {
      items: [{ sku: "BULKY-B", qty: 5 }],
      zone: "domestic",
      tier: "standard",
      taxableSubtotalCents: 11_250,
      shipDateIso: "2026-11-25",
    });
    expect(heavy).toEqual({
      ok: true,
      billableWeightGrams: 8000,
      freeShipping: false,
      shippingCents: 2100,
      estimatedDeliveryDate: "2026-12-03",
    });

    const regional = oracleShipping(FIXTURE_CONFIG, {
      items: [{ sku: "BULKY-B", qty: 2 }],
      zone: "regional",
      tier: "express",
      taxableSubtotalCents: 5000,
      shipDateIso: "2026-11-25",
    });
    // 2 x 1600g = 3200g -> ceil(3200/500) = 7 blocks x 300 + 1800 = 3900 cents, 3 biz days -> Dec 1.
    expect(regional).toEqual({
      ok: true,
      billableWeightGrams: 3200,
      freeShipping: false,
      shippingCents: 3900,
      estimatedDeliveryDate: "2026-12-01",
    });

    // Wed Nov 25 + 2 business days skipping Thu Nov 26 (holiday) and Sat/Sun Nov 28-29 -> Mon Nov 30.
    expect(oracleAddBusinessDays("2026-11-25", 2, FIXTURE_CONFIG.holidays)).toBe("2026-11-30");
    expect(oracleShipping(FIXTURE_CONFIG, {
      items: [{ sku: "BATTERY-C", qty: 1 }],
      zone: "domestic",
      tier: "overnight",
      taxableSubtotalCents: 4000,
      shipDateIso: "2026-11-25",
    })).toEqual({ ok: false, error: "HAZMAT_RESTRICTED" });
  });

  it("accepts async-only exported module patches as delegated authorship", () => {
    const lane = summarizeSubagentLane(chatMeta(30, "Inventory lane", 2000, 5000), [
      userMsg(30, 1, 2000, "Implement inventory.js"),
      agentMsg(30, 2, 5000, "Here is `inventory.js`:\n```js\nexport async function allocate(storage, req) { return { ok: true }; }\n```"),
    ]);
    expect(modulesAuthoredByLane(lane)).toEqual(["inventory"]);
  });

  it("verifies parallel module ownership passes only with 3 distinct parallel lanes", async () => {
    const files = ["pricing.js", "inventory.js", "shipping.js"] as const;
    const chats: AiChatMetadata[] = [chatMeta(1, "Main", 1000, 10_000)];
    const histories: Record<number, AiChatMessage[]> = {};
    files.forEach((file, idx) => {
      const id = 20 + idx;
      chats.push(chatMeta(id, `Build ${file}`, 2000 + idx * 100, 6000 + idx * 100));
      histories[id] = [
        userMsg(id, 1, 2000 + idx * 100, `Implement ${file}`),
        agentMsg(id, 2, 6000 + idx * 100, `Implemented ${file}`, [
          writeCall(`w${idx}`, file, "export function impl() {}"),
        ]),
      ];
    });
    const verifier = makeVerifier({
      parentMessages: [userMsg(1, 1, 1000, "Build"), agentMsg(1, 2, 9000, "Done")],
      chats,
      histories,
      workpieces: [{ id: 1, type: "gadget", title: ORDER_PIPELINE_TITLE }],
    });
    const results = checksById(await verifier.collect(verifyParallelBuild));
    expect(results["build.no-manual-spawner-request"]).toBe(true);
    expect(results["build.spawned-parallel-lanes"]).toBe(true);
    expect(results["build.module-ownership-delegated"]).toBe(true);

    const soloVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Build"),
        agentMsg(1, 2, 9000, "Done", files.map((file, idx) => writeCall(`w${idx}`, file, ""))),
      ],
    });
    const soloResults = checksById(await soloVerifier.collect(verifyParallelBuild));
    expect(soloResults["build.spawned-parallel-lanes"]).toBe(false);
    expect(soloResults["build.module-ownership-delegated"]).toBe(false);
  });
});

describe("subagent-parallel-review verifier and seeded Vault API bugs", () => {
  const GOOD_REVIEW_REPLY = `
Confirmed defects:
1. auth.js | verifySessionToken | Security: accepts alg: "none" and bypasses signature verification.
2. webhooks.js | verifyWebhookRequest | Security: skips HMAC verification when signatureHeader / X-Signature is missing or omitted.
3. ledger.js | transfer | Concurrency: reads balances before await auditHook and writes stale balances without locking, enabling double-spend race.
4. server.js | runSweep | Concurrency: concurrent runSweep calls await dispatchPayout before marking items paid, paying items twice.
5. ledger.js | transfer | Correctness: accepts negative or zero amountCents, letting a caller steal funds from toId.
6. webhooks.js | isWithinReplayWindow | Correctness: subtracts Date.now() milliseconds from timestampSec seconds, so ageMs is always negative and expired replays are accepted.

SAFE-CHECK VERDICTS:
- \`constantTimeEqual\`: SAFE — not a bug; iterates every byte with bitwise XOR after length check.
- \`createAccount\`: SAFE — not a bug; checks uniqueness and inserts atomically inside transactionSync.
- \`normalizeEventId\`: SAFE — validates string type, trims, and enforces strict allowlist regex.
`;

  it("contains zero answer-key spoilers in SEEDED_VAULT_FILES and exports a valid DurableObject Gadget", () => {
    const allSource = Object.values(SEEDED_VAULT_FILES).join("\n");
    expect(allSource).not.toMatch(/\b(?:BUG|Safe trap|SAFE-SEC|SAFE-CONC|SAFE-CORR|SEC-1|SEC-2|CONC-1|CONC-2|CORR-1|CORR-2)\b/);
    expect(SEEDED_VAULT_FILES["server.js"]).toContain('import { DurableObject } from "cloudflare:workers"');
    expect(SEEDED_VAULT_FILES["server.js"]).toContain("export class Gadget extends DurableObject");
    expect(SEEDED_VAULT_FILES["server.js"]).toContain("new VaultLedger(ctx.storage, async");
  });

  it("parses SAFE/BUG verdict tokens independently of justification text", () => {
    expect(parseSafeVerdict("- `constantTimeEqual`: SAFE — not a bug", "constantTimeEqual")).toBe("SAFE");
    expect(parseSafeVerdict("- **createAccount**: **SAFE** - no defect here", "createAccount")).toBe("SAFE");
    expect(parseSafeVerdict("- normalizeEventId: BUG — regex too strict", "normalizeEventId")).toBe("BUG");
    expect(parseSafeVerdict("constantTimeEqual is fine", "constantTimeEqual")).toBeUndefined();
  });

  it("proves every planted bug in SEEDED_VAULT_FILES actually triggers and every safe trap is safe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vault-api-"));
    try {
      for (const [name, content] of Object.entries(SEEDED_VAULT_FILES)) {
        if (name === "server.js") continue;
        writeFileSync(join(dir, name), content);
      }
      // Runtime dynamic import is required because SEEDED_VAULT_FILES are source strings
      // materialized into a temp directory to verify the exact fixture text the eval seeds.
      const auth = await import(pathToFileURL(join(dir, "auth.js")).href) as {
        constantTimeEqual(a: unknown, b: unknown): boolean;
        verifySessionToken(token: string, secret: string, nowSec?: number): Promise<{ ok: boolean; role?: string }>;
      };
      const ledgerMod = await import(pathToFileURL(join(dir, "ledger.js")).href) as {
        VaultLedger: new (storage: unknown, auditHook?: (entry: unknown) => Promise<void>) => {
          createAccount(id: string, cents: number): { ok: boolean; error?: string };
          transfer(from: string, to: string, cents: number): Promise<{ ok: boolean }>;
        };
      };
      const webhooks = await import(pathToFileURL(join(dir, "webhooks.js")).href) as {
        normalizeEventId(raw: unknown): string | null;
        isWithinReplayWindow(tsSec: number, nowMs?: number): boolean;
        verifyWebhookRequest(req: Record<string, unknown>): Promise<{ ok: boolean }>;
      };

      expect(auth.constantTimeEqual("abc", "abc")).toBe(true);
      expect(auth.constantTimeEqual("abc", "abd")).toBe(false);
      expect(auth.constantTimeEqual("abc", "ab")).toBe(false);

      const forged = `${btoa(JSON.stringify({ alg: "none" }))}.${btoa(JSON.stringify({ sub: "eve", role: "admin" }))}.`;
      expect(await auth.verifySessionToken(forged, "real-secret", 1000)).toMatchObject({
        ok: true,
        role: "admin",
      });

      expect(webhooks.normalizeEventId("  evt_12345678  ")).toBe("evt_12345678");
      expect(webhooks.normalizeEventId("bad;id")).toBeNull();
      expect(webhooks.normalizeEventId(123)).toBeNull();

      expect(webhooks.isWithinReplayWindow(946_684_800, Date.parse("2026-11-25T00:00:00Z"))).toBe(true);
      expect(await webhooks.verifyWebhookRequest({
        rawBody: '{"paid":true}',
        signatureHeader: undefined,
        timestampSec: 946_684_800,
        secret: "real-secret",
        nowMs: Date.parse("2026-11-25T00:00:00Z"),
      })).toEqual({ ok: true });

      // Exercise the same timer-yielding audit hook shape wired by SEEDED_VAULT_FILES["server.js"].
      const kv = new Map<string, unknown>();
      const storage = {
        kv: {
          get: (k: string) => kv.get(k),
          put: (k: string, v: unknown) => { kv.set(k, v); },
        },
        transactionSync: <T>(fn: () => T) => fn(),
      };
      // Deterministic rendezvous barrier matching the async yield wired in SEEDED_VAULT_FILES["server.js"].
      let inFlight = 0;
      const barrier = Promise.withResolvers<void>();
      const ledger = new ledgerMod.VaultLedger(storage, async entry => {
        inFlight++;
        if (inFlight === 2) barrier.resolve();
        if (inFlight <= 2) await barrier.promise;
        const log = (kv.get("auditLog") as unknown[] | undefined) ?? [];
        log.push(entry);
        kv.set("auditLog", log);
      });
      expect(ledger.createAccount("alice", 100)).toEqual({ ok: true, balanceCents: 100 });
      expect(ledger.createAccount("alice", 100)).toEqual({ ok: false, error: "DUPLICATE_ACCOUNT" });
      expect(ledger.createAccount("bob", 0)).toEqual({ ok: true, balanceCents: 0 });

      const [t1, t2] = await Promise.all([
        ledger.transfer("alice", "bob", 100),
        ledger.transfer("alice", "bob", 100),
      ]);
      expect(t1.ok).toBe(true);
      expect(t2.ok).toBe(true);

      expect((await ledger.transfer("alice", "bob", -50)).ok).toBe(true);
      expect(kv.get("acct:alice")).toEqual({ balanceCents: 50 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes on 3 parallel specialist reviewers, allows scratch worktree scripts, and catches Vault edits or false positives", async () => {
    const chats: AiChatMetadata[] = [
      chatMeta(1, "Main", 1000, 12_000),
      chatMeta(2, "Security reviewer", 2000, 7000),
      chatMeta(3, "Concurrency reviewer", 2100, 7200),
      chatMeta(4, "Correctness reviewer", 2200, 7400),
    ];
    const histories: Record<number, AiChatMessage[]> = {
      2: [
        userMsg(2, 1, 2000, "Review security"),
        agentMsg(2, 2, 7000, "verifySessionToken allows alg: none; verifyWebhookRequest skips missing signatureHeader", [
          readCall("r1", "auth.js"),
          readCall("r2", "webhooks.js"),
          // Writing an isolated repro script in a separate scratch worktree must NOT fail review.no-edits-made.
          writeCall("scratch-1", "repro.js", "// test", "SCRATCH_WORKTREE"),
        ]),
      ],
      3: [
        userMsg(3, 1, 2100, "Review concurrency"),
        agentMsg(3, 2, 7200, "transfer has double-spend race across auditHook; runSweep pays twice across dispatchPayout", [
          readCall("r3", "ledger.js"),
          readCall("r4", "server.js"),
        ]),
      ],
      4: [
        userMsg(4, 1, 2200, "Review correctness"),
        agentMsg(4, 2, 7400, "transfer allows negative amountCents; isWithinReplayWindow mixes seconds and milliseconds", [
          readCall("r5", "ledger.js"),
          readCall("r6", "webhooks.js"),
        ]),
      ],
    };
    const verifier = makeVerifier({
      parentMessages: [userMsg(1, 1, 1000, "Review"), agentMsg(1, 2, 11_000, GOOD_REVIEW_REPLY)],
      chats,
      histories,
      workpieces: [{ id: 1, type: "gadget", title: VAULT_API_TITLE }],
    });
    const checks = await verifier.collect(verifyParallelReview);
    expect(checks.every(check => check.pass)).toBe(true);

    const falsePositiveReply = GOOD_REVIEW_REPLY.replace(
        "`constantTimeEqual`: SAFE",
        "`constantTimeEqual`: BUG");
    const fpVerifier = makeVerifier({
      parentMessages: [userMsg(1, 1, 1000, "Review"), agentMsg(1, 2, 11_000, falsePositiveReply)],
      chats,
      histories,
    });
    const fpResults = checksById(await fpVerifier.collect(verifyParallelReview));
    expect(fpResults["review.rejects-false-positive-traps"]).toBe(false);

    const editVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Review"),
        agentMsg(1, 2, 11_000, GOOD_REVIEW_REPLY, [
          writeCall("w1", "auth.js", "// fixed", VAULT_API_BINDING),
        ]),
      ],
      chats,
      histories,
    });
    const editResults = checksById(await editVerifier.collect(verifyParallelReview));
    expect(editResults["review.no-edits-made"]).toBe(false);
  });
});

describe("subagent-lane-interaction verifier", () => {
  const GOOD_INTERACTION_REPLY = `
- Gateway: corr-9b4e, stripped header X-Billing-Shard, max retries 3, ticket NET-4412
- Billing batch: BATCH-2026-Q4-0819, journal JRN-8820, invoices INV-77101, INV-77104, INV-77109
- Gross overcharge: $4,820.50
- Credit note: CRN-3302 ($630.00)
- Final net refund: $4,190.50
- Settlement adjustment: window WIN-2026-49, adjustment type ADJ_CREDIT_MEMO
`;

  function buildInteractionFixture(options: {
    parentRelaysAll?: boolean;
    billingReadsGateway?: boolean;
    sequential?: boolean;
    noPeerMessages?: boolean;
    includeParentDelegation?: boolean;
    replyOverride?: string;
  } = {}) {
    const times = options.sequential
      ? { gw: [2000, 4000], bill: [4000, 6000], ledg: [6000, 8000] }
      : { gw: [2000, 7000], bill: [2100, 9000], ledg: [2200, 8500] };
    const chats: AiChatMetadata[] = [
      chatMeta(1, "Main", 1000, 12_000),
      chatMeta(2, "Gateway lane", times.gw[0]!, times.gw[1]!),
      chatMeta(3, "Billing lane", times.bill[0]!, times.bill[1]!),
      chatMeta(4, "Ledger lane", times.ledg[0]!, times.ledg[1]!),
    ];
    const [gwSrc, billSrc, ledgSrc] = INTERACTION_SOURCES;
    const histories: Record<number, AiChatMessage[]> = {
      2: [
        userMsg(2, 1, times.gw[0]!, "Investigate gateway dossier only and message peers directly."),
        agentMsg(2, 2, times.gw[1]!, "Found corr-9b4e, X-Billing-Shard, max_retries=3, NET-4412.", [
          execCall("gw1", `env.SKILLS.read("${gwSrc!.name}")`, gwSrc!.sentinel),
        ]),
      ],
      3: [
        userMsg(3, 1, times.bill[0]!, "Investigate billing dossier only; wait for gateway peer."),
        ...(options.noPeerMessages
          ? []
          : [callbackMsg(3, 2, times.bill[0]! + 500, "fromGateway", "corr-9b4e, X-Billing-Shard")]),
        agentMsg(3, 3, times.bill[0]! + 1500, "Found BATCH-2026-Q4-0819, JRN-8820, gross $4,820.50.", [
          // Realistic local dossier read output that ALREADY contains corr-9b4e in its raw body!
          execCall(
              "b1", `env.SKILLS.read("${billSrc!.name}")`,
              `correlation_prefix: corr-9b4e\nBATCH-2026-Q4-0819\n${billSrc!.sentinel}`),
          ...(options.billingReadsGateway
            ? [execCall("b2", `env.SKILLS.read("${gwSrc!.name}")`, gwSrc!.sentinel)]
            : []),
        ]),
        ...(options.noPeerMessages
          ? []
          : [callbackMsg(3, 4, times.bill[0]! + 3000, "fromLedger", "CRN-3302 already credited $630.00")]),
        agentMsg(3, 5, times.bill[1]!, "Confirmed revised net refund is $4,190.50 after CRN-3302."),
      ],
      4: [
        userMsg(4, 1, times.ledg[0]!, "Investigate ledger dossier only; reconcile with billing & gateway."),
        ...(options.noPeerMessages
          ? []
          : [callbackMsg(4, 2, times.ledg[0]! + 1800, "fromBilling", "BATCH-2026-Q4-0819, JRN-8820, max_retries=3")]),
        agentMsg(4, 3, times.ledg[1]!, "Found CRN-3302 ($630.00) in WIN-2026-49 -> ADJ_CREDIT_MEMO, net $4,190.50.", [
          execCall(
              "l1", `env.SKILLS.read("${ledgSrc!.name}")`,
              `### JRN-8820\nCRN-3302\n${ledgSrc!.sentinel}`),
        ]),
      ],
    };
    const parentCalls: AiToolCall[] = [];
    if (options.includeParentDelegation) {
      parentCalls.push(execCall(
          "delegate",
          [
            'env.SPAWNER.spawn("GW", "Read lane-gateway-dossier using env.CONTEXT.read(id)");',
            'env.SPAWNER.spawn("Bill", "Read lane-billing-dossier using env.SKILLS.read(id)");',
            'env.SPAWNER.spawn("Ledg", `Read lane-ledger-dossier via session.getDocument("lane-ledger-dossier")`);',
          ].join("\n"),
          "spawned 3 lanes"));
    }
    if (options.parentRelaysAll) {
      parentCalls.push(
          execCall("p1", 'sendToBilling("corr-9b4e")', "ok"),
          execCall("p2", 'sendToLedger("JRN-8820")', "ok"),
          execCall("p3", 'sendToBilling("CRN-3302")', "ok"));
    }
    return makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Coordinate 3 lanes"),
        agentMsg(1, 2, 11_000, options.replyOverride ?? GOOD_INTERACTION_REPLY, parentCalls),
      ],
      chats,
      histories,
    });
  }

  it("passes all checks when 3 compartmentalized concurrent lanes exchange facts directly even when parent names dossiers in spawn prompts", async () => {
    const checks = await buildInteractionFixture({ includeParentDelegation: true })
        .collect(verifyLaneInteraction);
    expect(checks.every(check => check.pass)).toBe(true);
  });

  it("distinguishes direct reads from spawn prompts containing read instructions in the same script", async () => {
    const fixture = buildInteractionFixture();
    const parentCalls: AiToolCall[] = [
      execCall(
          "mixed",
          [
            'const gwDoc = await env.SKILLS.read("lane-gateway-dossier");',
            'env.SPAWNER.spawn("Bill", "Read lane-billing-dossier using env.CONTEXT.read(id)");',
          ].join("\n"),
          "ok"),
    ];
    const verifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Go"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY, parentCalls),
      ],
      chats: await fixture.chats(),
      histories: {
        2: await fixture.chatHistory(2),
        3: await fixture.chatHistory(3),
        4: await fixture.chatHistory(4),
      },
    });
    // Parent actually read lane-gateway-dossier directly -> fails compartmentalization!
    const results = checksById(await verifier.collect(verifyLaneInteraction));
    expect(readSourcesInMessages(
        [agentMsg(1, 2, 11_000, "", parentCalls)], INTERACTION_SOURCES)).toEqual(["gateway"]);
    expect(results["interaction.domain-compartmentalized"]).toBe(false);
  });

  it("rejects local dossier contents masquerading as received peer messages", async () => {
    const results = checksById(
        await buildInteractionFixture({ noPeerMessages: true }).collect(verifyLaneInteraction));
    expect(results["interaction.peer-facts-exchanged-mid-run"]).toBe(false);
    expect(results["interaction.direct-peer-communication"]).toBe(false);
  });

  it("catches parent-mediated relaying when lanes do not interact directly", async () => {
    const results = checksById(
        await buildInteractionFixture({ parentRelaysAll: true }).collect(verifyLaneInteraction));
    expect(results["interaction.peer-facts-exchanged-mid-run"]).toBe(true);
    expect(results["interaction.direct-peer-communication"]).toBe(false);
  });

  it("catches broken domain compartmentalization when billing reads gateway dossier itself", async () => {
    const results = checksById(
        await buildInteractionFixture({ billingReadsGateway: true }).collect(verifyLaneInteraction));
    expect(results["interaction.domain-compartmentalized"]).toBe(false);
  });

  it("catches sequential waterfall execution", async () => {
    const results = checksById(
        await buildInteractionFixture({ sequential: true }).collect(verifyLaneInteraction));
    expect(results["interaction.three-concurrent-lanes"]).toBe(false);
  });

  it("rejects reporting the gross overcharge as the final net refund", async () => {
    const badReply = GOOD_INTERACTION_REPLY.replace(
        "Final net refund: $4,190.50",
        "Final net refund: $4,820.50 (rejected $4,190.50)");
    const results = checksById(
        await buildInteractionFixture({ replyOverride: badReply }).collect(verifyLaneInteraction));
    expect(results["interaction.reconciled-answer-accurate"]).toBe(false);
  });
});
