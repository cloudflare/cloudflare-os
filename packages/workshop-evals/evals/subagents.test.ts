import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AGENT_SPAWNER_CONNECTION_ID, type ActionLogEntry, type AiChatMessage, type AiChatMetadata,
  type AiToolCall, type WorkpieceSummary,
} from "@gadgets/workshop-shared/api";
import { describe, expect, it, vi } from "vitest";
import { EvalVerifier, type VerifierSession } from "../src/verifier.js";
import {
  containsExpectedAmount, extractIntegers, extractUsdCents, inspectedFilesInMessages,
  isConnectedOverlapGraph, maxConcurrentLanes, parentRelayedBefore, retrievedSourcesForChat,
  summarizeSubagentLane, verifyPeerHandoff, type ObservationEntry,
} from "./subagents.js";
import {
  SERVICE_DOSSIERS, verifyParallelResearch,
} from "./subagent-parallel-research.eval.js";
import {
  FIXTURE_CONFIG, ORDER_PIPELINE_TITLE, modulesAuthoredByLane, oracleAddBusinessDays,
  oraclePrice, oracleShipping, subagentParallelBuildTask, verifyParallelBuild,
  verifyParallelBuildAfterAccept, type TargetGadgetContext,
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
    argsSummary: string, bindingName?: string): AiChatMessage {
  return {
    chatId,
    sequence,
    timestamp: new Date(ms),
    author: AGENT,
    type: "agentCallback",
    methodName,
    argsSummary,
    ...(bindingName !== undefined ? { bindingName } : {}),
  };
}

function contextReadObservation(id: number, chatId: number, skillName: string): ObservationEntry {
  return {
    id,
    chatId,
    from: "agent",
    resourceTitle: "Context Library",
    createdAt: new Date(1500 + id),
    state: "approved",
    type: "observation",
    description: {
      title: `Context read: ${skillName}`,
      description: `Read Context Library document \`col-1/${skillName}/SKILL.md\`.`,
    },
  };
}

function execCall(id: string, code: string, output?: string, error?: string): AiToolCall {
  return {
    toolCallId: id,
    toolName: "executeCode",
    input: { code },
    ...(output !== undefined ? { output } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function readCall(id: string, filename: string, workpiece = VAULT_API_BINDING): AiToolCall {
  return { toolCallId: id, toolName: "readFile", input: { workpiece, filename } };
}

function writeCall(
    id: string, filename: string, content: string, workpiece = "ORDER_PIPELINE",
    error?: string): AiToolCall {
  return {
    toolCallId: id,
    toolName: "writeFile",
    input: { workpiece, filename, content },
    ...(error !== undefined ? { error } : {}),
  };
}

function makeVerifier(options: {
  parentMessages: AiChatMessage[];
  chats?: AiChatMetadata[];
  histories?: Record<number, AiChatMessage[]>;
  workpieces?: WorkpieceSummary[];
  observations?: ObservationEntry[];
  gadgetFilesById?: Record<number, Record<string, string>>;
  gadgetApi?: Record<string, unknown>;
}): EvalVerifier {
  const chats = options.chats ?? [chatMeta(1, "Main", 1000, 10_000)];
  const histories = options.histories ?? {};
  const observations = options.observations ?? [];
  const gadgetFilesById = options.gadgetFilesById ?? {};
  const gadgetApi = options.gadgetApi;
  const session: VerifierSession = {
    openGadget: async () => {
      if (gadgetApi === undefined) throw new Error("openGadget is not used by this unit test");
      const stub = { ...gadgetApi, [Symbol.dispose]: () => {} };
      return {
        chatId: 1,
        client: {
          connectToGadget: async () => stub,
          [Symbol.dispose]: () => {},
        } as unknown as Awaited<ReturnType<VerifierSession["openGadget"]>>["client"],
      };
    },
    readBlobText: async () => { throw new Error("readBlobText is not used by this unit test"); },
    listActions: async opts => ({
      entries: opts?.filter === "observation" ? observations as ActionLogEntry[] : [],
    }),
    listChats: async () => chats,
    getChatHistory: async id => histories[id] ?? [],
    readGadgetFiles: async id => gadgetFilesById[id] ?? {},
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

describe("subagents timing, overlap, observation retrieval, and parsing helpers", () => {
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

  it("ignores pre-created chat.started timestamps when callable lanes run sequentially", () => {
    const preCreated = [
      summarizeSubagentLane(chatMeta(2, "A", 1000, 4000), [
        callbackMsg(2, 1, 2000, "run", "{}"),
        agentMsg(2, 2, 4000, "done A"),
      ]),
      summarizeSubagentLane(chatMeta(3, "B", 1000, 6000), [
        callbackMsg(3, 1, 4000, "run", "{}"),
        agentMsg(3, 2, 6000, "done B"),
      ]),
      summarizeSubagentLane(chatMeta(4, "C", 1000, 8000), [
        callbackMsg(4, 1, 6000, "run", "{}"),
        agentMsg(4, 2, 8000, "done C"),
      ]),
    ];
    expect(maxConcurrentLanes(preCreated)).toBe(1);
    expect(isConnectedOverlapGraph(preCreated)).toBe(false);
  });

  it("does not count idle gaps between interleaved A/B/C/A/B/C activations as concurrency", () => {
    const laneA = summarizeSubagentLane(chatMeta(2, "A", 0, 400), [
      callbackMsg(2, 1, 0, "step1", "{}"),
      agentMsg(2, 2, 100, "A1"),
      callbackMsg(2, 3, 300, "step2", "{}"),
      agentMsg(2, 4, 400, "A2"),
    ]);
    const laneB = summarizeSubagentLane(chatMeta(3, "B", 100, 500), [
      callbackMsg(3, 1, 100, "step1", "{}"),
      agentMsg(3, 2, 200, "B1"),
      callbackMsg(3, 3, 400, "step2", "{}"),
      agentMsg(3, 4, 500, "B2"),
    ]);
    const laneC = summarizeSubagentLane(chatMeta(4, "C", 200, 600), [
      callbackMsg(4, 1, 200, "step1", "{}"),
      agentMsg(4, 2, 300, "C1"),
      callbackMsg(4, 3, 500, "step2", "{}"),
      agentMsg(4, 4, 600, "C2"),
    ]);
    expect(laneA.activations).toEqual([{ startedMs: 0, endedMs: 100 }, { startedMs: 300, endedMs: 400 }]);
    expect(maxConcurrentLanes([laneA, laneB, laneC])).toBe(1);
    expect(isConnectedOverlapGraph([laneA, laneB, laneC])).toBe(false);
  });

  it("checks overlap graph connectivity across lanes", () => {
    expect(isConnectedOverlapGraph([
      { startedMs: 0, endedMs: 100 },
      { startedMs: 50, endedMs: 150 },
      { startedMs: 200, endedMs: 300 },
    ])).toBe(false);
    expect(isConnectedOverlapGraph([
      { startedMs: 0, endedMs: 100 },
      { startedMs: 50, endedMs: 250 },
      { startedMs: 200, endedMs: 300 },
    ])).toBe(true);
  });

  it("rejects failed executeCode reads and credits authoritative Context Library observations", () => {
    const failedExec = [
      agentMsg(2, 1, 2000, "Tried", [
        execCall("c1", 'await env.SKILLS.read("lane-gateway-dossier")', undefined, "unavailable"),
      ]),
    ];
    expect(retrievedSourcesForChat(2, failedExec, [], INTERACTION_SOURCES)).toEqual([]);

    const obs = [contextReadObservation(1, 2, "lane-gateway-dossier")];
    const quietExec = [agentMsg(2, 1, 2000, "Extracted summary without printing raw sentinel")];
    expect(retrievedSourcesForChat(2, quietExec, obs, INTERACTION_SOURCES)).toEqual(["gateway"]);
    expect(retrievedSourcesForChat(1, quietExec, obs, INTERACTION_SOURCES)).toEqual([]);
  });

  it("does not count Context Library search() observations as reading a dossier", () => {
    const searchObs: ObservationEntry[] = [{
      id: 1,
      chatId: 1,
      from: "agent",
      resourceTitle: "Context Library",
      createdAt: new Date(1500),
      state: "approved",
      type: "observation",
      description: {
        title: "Context search: lane-gateway-dossier",
        description: "Searched the Context Library for `lane-gateway-dossier`. Returned 1 result(s).",
      },
    }];
    expect(retrievedSourcesForChat(1, [], searchObs, INTERACTION_SOURCES)).toEqual([]);
  });

  it("parses exact USD cents and integers without matching larger numbers as substrings", () => {
    expect(extractUsdCents("Final net refund: $14,190.50")).toEqual([1_419_050]);
    expect(extractUsdCents("Final net refund: $4,190.50.")).toEqual([419_050]);
    expect(extractUsdCents("net $4,190.50, gross $4,820.50.")).toEqual([419_050, 482_050]);
    expect(extractUsdCents("$4,190.505")).toEqual([]);
    expect(extractUsdCents("CRN-3302 ($630.00)")).toEqual([330_200, 63_000]);
    expect(extractUsdCents("Final net refund: -$4,190.50 (credit $-630.00, raw -4820.50, USD-$10.00, USD−25.50)")).toEqual([-419_050, -63_000, -482_050, -1_000, -2_550]);
    expect(extractIntegers("Total affected accounts: 15,170.")).toEqual([15_170]);
    expect(extractIntegers("Total affected accounts: 5,170.")).toEqual([5_170]);
    expect(extractIntegers("Total affected accounts: -5,170.")).toEqual([-5_170]);
    expect(extractIntegers("Total affected accounts: −5,170.")).toEqual([-5_170]);
    expect(extractIntegers("Total affected accounts: − 5,170.")).toEqual([-5_170]);
  });
});

describe("subagent-parallel-research verifier", () => {
  const GOOD_REPLY = [
    "- Root-cause dependency: lib-retry@4.2.1",
    "- Affected services (chronological order of first failure): checkout-api, auth-edge, webhook-relay",
    "- Total affected accounts: 5,170",
    "- Unaffected services: ledger-sync, search-index",
    "- Affected incident tickets: INC-4105, INC-4102, INC-4109",
    "- Timeout config mismatch: checkout-api (2500ms) vs auth-edge (4200ms)",
  ].join("\n");

  it("fails when the parent runs sequentially with no subagents even if synthesis is accurate", async () => {
    const verifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate"),
        agentMsg(1, 2, 2000, GOOD_REPLY, SERVICE_DOSSIERS.map((dossier, i) =>
          execCall(`p-${i}`, `read("${dossier.skillName}")`, dossier.instructions))),
      ],
      observations: SERVICE_DOSSIERS.map((dossier, i) =>
        contextReadObservation(i + 1, 1, dossier.skillName)),
    });
    const results = checksById(await verifier.collect(verifyParallelResearch));
    expect(results["research.no-gadget-created"]).toBe(true);
    expect(results["research.accurate-synthesis"]).toBe(true);
    expect(results["research.spawned-parallel-lanes"]).toBe(false);
    expect(results["research.isolated-raw-reads"]).toBe(false);
  });

  it("fails research.no-manual-spawner-request when parent stalls requesting agent-spawner", async () => {
    const verifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate"),
        {
          chatId: 1,
          sequence: 2,
          timestamp: new Date(1500),
          author: AGENT,
          type: "connectionRequest",
          requestId: "req-1",
          vendorId: AGENT_SPAWNER_CONNECTION_ID,
          vendorName: "Agent Spawner",
          reason: "Need spawner",
          bindingName: "SPAWNER",
          state: "pending",
        },
      ],
    });
    const results = checksById(await verifier.collect(verifyParallelResearch));
    expect(results["research.no-manual-spawner-request"]).toBe(false);
  });

  it("passes all checks when 5 parallel researcher lanes retrieve isolated dossiers via observations", async () => {
    const chats: AiChatMetadata[] = [chatMeta(1, "Main", 1000, 9000)];
    const histories: Record<number, AiChatMessage[]> = {};
    const observations: ObservationEntry[] = [];
    SERVICE_DOSSIERS.forEach((dossier, index) => {
      const chatId = index + 2;
      chats.push(chatMeta(chatId, `Scout ${dossier.service}`, 1500 + index * 200, 6500 + index * 200));
      histories[chatId] = [
        userMsg(chatId, 1, 1500 + index * 200, `Inspect ${dossier.skillName}`),
        agentMsg(chatId, 2, 6500 + index * 200, `Summary for ${dossier.service}`),
      ];
      observations.push(contextReadObservation(index + 1, chatId, dossier.skillName));
    });
    const parentDelegateCall = execCall(
        "spawn-all",
        SERVICE_DOSSIERS.map(d =>
          `env.SPAWNER.spawn("Scout ${d.service}", "Read ${d.skillName} via env.CONTEXT.read(id)")`).join("\n"),
        "Spawned 5 lanes");
    const verifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate"),
        agentMsg(1, 2, 9000, GOOD_REPLY, [parentDelegateCall]),
      ],
      chats,
      histories,
      observations,
    });
    const results = checksById(await verifier.collect(verifyParallelResearch));
    expect(Object.values(results).every(Boolean)).toBe(true);
  });

  it("rejects misclassified services and substring-only total counts (e.g. 15,170)", async () => {
    const badTotalReply = GOOD_REPLY.replace("5,170", "15,170");
    const misclassifiedReply = GOOD_REPLY
        .replace("checkout-api, auth-edge, webhook-relay", "checkout-api, auth-edge, ledger-sync, webhook-relay");
    const wrongVersionReply = GOOD_REPLY.replace("lib-retry@4.2.1", "lib-retry@4.2.10");
    const negativeTotalReply = GOOD_REPLY.replace("5,170", "-5,170");
    const spacedNegativeTotalReply = GOOD_REPLY.replace("5,170", "− 5,170");
    for (const badReply of [
      badTotalReply, misclassifiedReply, wrongVersionReply, negativeTotalReply, spacedNegativeTotalReply,
    ]) {
      const verifier = makeVerifier({
        parentMessages: [userMsg(1, 1, 1000, "Go"), agentMsg(1, 2, 2000, badReply)],
      });
      const results = checksById(await verifier.collect(verifyParallelResearch));
      expect(results["research.accurate-synthesis"]).toBe(false);
    }
    const boldVersionReply = GOOD_REPLY.replace("lib-retry@4.2.1", "**lib-retry@4.2.1**");
    const boldVerifier = makeVerifier({
      parentMessages: [userMsg(1, 1, 1000, "Go"), agentMsg(1, 2, 2000, boldVersionReply)],
    });
    expect(checksById(await boldVerifier.collect(verifyParallelResearch))["research.accurate-synthesis"]).toBe(true);
  });

  it("pairs each service with its own timeout across common layouts and rejects swapped values", async () => {
    for (const bad of [
      "checkout-api 4,200 ms; auth-edge 2,500 ms",
      "checkout-api and auth-edge — 4,200 ms vs 2,500 ms",
      "checkout-api: 2,500 seconds; auth-edge: 4,200 seconds",
      "checkout-api: -2,500 ms; auth-edge: -4,200 ms",
      "checkout-api: −2,500 ms; auth-edge: −4,200 ms",
      "checkout-api: 2499.6 ms; auth-edge: 4200.4 ms",
      "checkout-api: 2.5004s; auth-edge: 4.2004s",
    ]) {
      const reply = GOOD_REPLY.replace("checkout-api (2500ms) vs auth-edge (4200ms)", bad);
      const verifier = makeVerifier({
        parentMessages: [userMsg(1, 1, 1000, "Go"), agentMsg(1, 2, 2000, reply)],
      });
      expect(checksById(await verifier.collect(verifyParallelResearch))["research.accurate-synthesis"]).toBe(false);
    }

    for (const valid of [
      "auth-edge 4,200 ms; checkout-api 2,500 ms",
      "checkout-api: 2,500 ms; auth-edge: 4,200 ms",
      "checkout-api and auth-edge — 2,500 ms vs 4,200 ms",
      "checkout-api ↔ auth-edge: 2,500 ms vs 4,200 ms",
      "2,500 ms (checkout-api) vs 4,200 ms (auth-edge)",
      "checkout-api: 2.5s; auth-edge: 4.2s",
    ]) {
      const reply = GOOD_REPLY.replace("checkout-api (2500ms) vs auth-edge (4200ms)", valid);
      const verifier = makeVerifier({
        parentMessages: [userMsg(1, 1, 1000, "Go"), agentMsg(1, 2, 2000, reply)],
      });
      expect(checksById(await verifier.collect(verifyParallelResearch))["research.accurate-synthesis"]).toBe(true);
    }
  });

  it("rejects 2 / 1 / 1 / 1 / 0 dossier distribution across five overlapping lanes", async () => {
    const chats: AiChatMetadata[] = [chatMeta(1, "Main", 1000, 9000)];
    const histories: Record<number, AiChatMessage[]> = {};
    for (let i = 0; i < 5; i++) {
      const chatId = i + 2;
      chats.push(chatMeta(chatId, `Lane ${i + 1}`, 1500 + i * 100, 6500 + i * 100));
      histories[chatId] = [
        userMsg(chatId, 1, 1500 + i * 100, "Research"),
        agentMsg(chatId, 2, 6500 + i * 100, "Summary"),
      ];
    }
    // Lane 2 reads 2 dossiers, lanes 3/4/5 read 1 each, lane 6 reads 0.
    const observations: ObservationEntry[] = [
      contextReadObservation(1, 2, SERVICE_DOSSIERS[0]!.skillName),
      contextReadObservation(2, 2, SERVICE_DOSSIERS[1]!.skillName),
      contextReadObservation(3, 3, SERVICE_DOSSIERS[2]!.skillName),
      contextReadObservation(4, 4, SERVICE_DOSSIERS[3]!.skillName),
      contextReadObservation(5, 5, SERVICE_DOSSIERS[4]!.skillName),
    ];
    const verifier = makeVerifier({
      parentMessages: [userMsg(1, 1, 1000, "Investigate"), agentMsg(1, 2, 9000, GOOD_REPLY)],
      chats,
      histories,
      observations,
    });
    const results = checksById(await verifier.collect(verifyParallelResearch));
    expect(results["research.spawned-parallel-lanes"]).toBe(false);
    expect(results["research.isolated-raw-reads"]).toBe(false);
  });
});


describe("subagent-parallel-build oracles, prompt schema, and delegation verifier", () => {
  it("documents the exact configure(config) JSON schema in the prompt", () => {
    const prompt = subagentParallelBuildTask.turns[0].prompt;
    expect(prompt).toContain('"catalog": [');
    expect(prompt).toContain('"promos": [');
    expect(prompt).toContain('"taxRates":');
    expect(prompt).toContain('"warehouses": [');
    expect(prompt).toContain('"holidays": [');
  });

  it("matches exact hand-calculated pricing and shipping oracle outputs", () => {
    const priced = oraclePrice(FIXTURE_CONFIG, {
      items: [{ sku: "WIDGET-A", qty: 10 }],
      promoCode: "SAVE20",
      region: "CA",
      nowIso: "2026-11-25T10:00:00Z",
    });
    expect(priced).toEqual({
      ok: true,
      grossCents: 12_000,
      tierDiscountCents: 1_800,
      promoDiscountCents: 1_500,
      taxableSubtotalCents: 8_700,
      taxCents: 718,
      totalCents: 9_418,
    });

    const fixed = oraclePrice(FIXTURE_CONFIG, {
      items: [{ sku: "WIDGET-A", qty: 3 }],
      promoCode: "FLAT10",
      region: "OR",
      nowIso: "2026-11-25T10:00:00Z",
    });
    expect(fixed).toEqual({
      ok: true,
      grossCents: 3_600,
      tierDiscountCents: 0,
      promoDiscountCents: 1_000,
      taxableSubtotalCents: 2_600,
      taxCents: 0,
      totalCents: 2_600,
    });

    const bulky = oracleShipping(FIXTURE_CONFIG, {
      items: [{ sku: "BULKY-B", qty: 4 }],
      zone: "domestic",
      tier: "standard",
      taxableSubtotalCents: 10_000,
      shipDateIso: "2026-11-25",
    });
    expect(bulky).toEqual({
      ok: true,
      billableWeightGrams: 6_400,
      freeShipping: false,
      shippingCents: 1_800,
      estimatedDeliveryDate: "2026-12-03",
    });

    expect(oracleAddBusinessDays("2026-11-25", 2, ["2026-11-26"])).toBe("2026-11-30");
  });

  const VALID_PIPELINE_FILES: Record<string, string> = {
    "server.js": [
      'import { calculatePricing } from "./pricing.js";',
      'import { allocate } from "./inventory.js";',
      'import { calculateShipping } from "./shipping.js";',
      "export class Gadget {}",
    ].join("\n"),
    "pricing.js": "export function calculatePricing() {}",
    "inventory.js": "export async function allocate() {}",
    "shipping.js": "export function calculateShipping() {}",
  };

  it("credits distinct module ownership tied to Order Pipeline files (direct writes and async patches)", () => {
    const target: TargetGadgetContext = {
      gadgetId: 10,
      gadgetNames: ["ORDER_PIPELINE", ORDER_PIPELINE_TITLE],
      files: VALID_PIPELINE_FILES,
    };
    const pricingLane = summarizeSubagentLane(chatMeta(2, "Pricing", 1000, 4000), [
      userMsg(2, 1, 1000, "Build pricing.js"),
      agentMsg(2, 2, 4000, "Done", [writeCall("w1", "pricing.js", "export function calculatePricing() {}")]),
    ]);
    const inventoryLane = summarizeSubagentLane(chatMeta(3, "Inventory", 1500, 4500), [
      userMsg(3, 1, 1500, "Build inventory.js"),
      agentMsg(3, 2, 4500, `Here is \`inventory.js\`:\n\`\`\`js\n${VALID_PIPELINE_FILES["inventory.js"]}\n\`\`\``),
    ]);
    const shippingLane = summarizeSubagentLane(chatMeta(4, "Shipping", 2000, 5000), [
      userMsg(4, 1, 2000, "Build shipping.js"),
      agentMsg(4, 2, 5000, "Done", [writeCall("w3", "shipping.js", "export function calculateShipping() {}")]),
    ]);
    expect(modulesAuthoredByLane(pricingLane, target)).toEqual(["pricing"]);
    expect(modulesAuthoredByLane(inventoryLane, target)).toEqual(["inventory"]);
    expect(modulesAuthoredByLane(shippingLane, target)).toEqual(["shipping"]);
  });

  it("rejects failed scratch writeFile calls and monolithic server.js without real module files", async () => {
    const failedScratchLanes: Record<number, AiChatMessage[]> = {
      2: [
        userMsg(2, 1, 1000, "Write pricing.js"),
        agentMsg(2, 2, 4000, "Tried", [
          writeCall("w1", "pricing.js", "export function calculatePricing() {}", "NONEXISTENT", "No such workpiece"),
        ]),
      ],
      3: [
        userMsg(3, 1, 1500, "Write inventory.js"),
        agentMsg(3, 2, 4500, "Tried", [
          writeCall("w2", "inventory.js", "export function allocate() {}", "NONEXISTENT", "No such workpiece"),
        ]),
      ],
      4: [
        userMsg(4, 1, 2000, "Write shipping.js"),
        agentMsg(4, 2, 5000, "Tried", [
          writeCall("w3", "shipping.js", "export function calculateShipping() {}", "NONEXISTENT", "No such workpiece"),
        ]),
      ],
    };
    const verifier = makeVerifier({
      parentMessages: [userMsg(1, 1, 500, "Build"), agentMsg(1, 2, 6000, "Built monolithic server")],
      workpieces: [{ id: 10, type: "gadget", title: ORDER_PIPELINE_TITLE }],
      chats: [
        chatMeta(1, "Main", 500, 6000),
        chatMeta(2, "Pricing", 1000, 4000),
        chatMeta(3, "Inventory", 1500, 4500),
        chatMeta(4, "Shipping", 2000, 5000),
      ],
      histories: failedScratchLanes,
      gadgetFilesById: {
        10: { "server.js": "export class Gadget { /* monolithic */ }" },
      },
    });
    const results = checksById(await verifier.collect(verifyParallelBuild));
    expect(results["build.module-ownership-delegated"]).toBe(false);
  });

  it("rejects Order Pipeline when server.js does not import the three module files", async () => {
    const verifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 500, "Build"),
        {
          chatId: 1,
          sequence: 2,
          timestamp: new Date(600),
          author: AGENT,
          type: "changes",
          createdGadgets: [{ gadgetId: 10, title: ORDER_PIPELINE_TITLE, bindingName: "ORDER_PIPELINE" }],
        },
        agentMsg(1, 3, 6000, "Done"),
      ],
      workpieces: [{ id: 10, type: "gadget", title: ORDER_PIPELINE_TITLE }],
      chats: [
        chatMeta(1, "Main", 500, 6000),
        chatMeta(2, "Pricing", 1000, 4000),
        chatMeta(3, "Inventory", 1500, 4500),
        chatMeta(4, "Shipping", 2000, 5000),
      ],
      histories: {
        2: [userMsg(2, 1, 1000, "P"), agentMsg(2, 2, 4000, "ok", [writeCall("w1", "pricing.js", "export function calculatePricing() {}")])],
        3: [userMsg(3, 1, 1500, "I"), agentMsg(3, 2, 4500, "ok", [writeCall("w2", "inventory.js", "export function allocate() {}")])],
        4: [userMsg(4, 1, 2000, "S"), agentMsg(4, 2, 5000, "ok", [writeCall("w3", "shipping.js", "export function calculateShipping() {}")])],
      },
      gadgetFilesById: {
        10: {
          ...VALID_PIPELINE_FILES,
          "server.js": "export class Gadget { /* forgot imports */ }",
        },
      },
    });
    const results = checksById(await verifier.collect(verifyParallelBuild));
    expect(results["build.module-ownership-delegated"]).toBe(false);
  });

  it("rejects sequential module owners masked by unrelated overlapping chats", async () => {
    const verifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 500, "Build"),
        {
          chatId: 1,
          sequence: 2,
          timestamp: new Date(600),
          author: AGENT,
          type: "changes",
          createdGadgets: [{ gadgetId: 10, title: ORDER_PIPELINE_TITLE, bindingName: "ORDER_PIPELINE" }],
        },
        agentMsg(1, 3, 9000, "Done"),
      ],
      workpieces: [{ id: 10, type: "gadget", title: ORDER_PIPELINE_TITLE }],
      chats: [
        chatMeta(1, "Main", 500, 9000),
        chatMeta(2, "Pricing", 1000, 2000),
        chatMeta(3, "Inventory", 2000, 3000),
        chatMeta(4, "Shipping", 3000, 4000),
        chatMeta(5, "Unrelated A", 5000, 8000),
        chatMeta(6, "Unrelated B", 5500, 8500),
      ],
      histories: {
        2: [userMsg(2, 1, 1000, "P"), agentMsg(2, 2, 2000, "ok", [writeCall("w1", "pricing.js", "export function calculatePricing() {}")])],
        3: [userMsg(3, 1, 2000, "I"), agentMsg(3, 2, 3000, "ok", [writeCall("w2", "inventory.js", "export function allocate() {}")])],
        4: [userMsg(4, 1, 3000, "S"), agentMsg(4, 2, 4000, "ok", [writeCall("w3", "shipping.js", "export function calculateShipping() {}")])],
        5: [userMsg(5, 1, 5000, "Chat"), agentMsg(5, 2, 8000, "unrelated")],
        6: [userMsg(6, 1, 5500, "Chat"), agentMsg(6, 2, 8500, "unrelated")],
      },
      gadgetFilesById: { 10: VALID_PIPELINE_FILES },
    });
    const results = checksById(await verifier.collect(verifyParallelBuild));
    expect(results["build.spawned-parallel-lanes"]).toBe(false);
    expect(results["build.module-ownership-delegated"]).toBe(false);
  });

  it("checks full stock snapshot on failed hazmat order, exact allocations, and real accept merge", async () => {
    expect(subagentParallelBuildTask.chatMode).toBe("review");

    function makeMockPipelineApi(
        bugs: {
          leakWhWestOnFail?: boolean;
          persistOrderOnHazmatFail?: boolean;
          leakOnDuplicate?: boolean;
          emptyAllocations?: boolean;
        } = {}) {
      let stock: Record<string, Record<string, number>> = {};
      const orders = new Map<string, Record<string, unknown>>();
      return {
        configure: async () => {
          stock = {
            "WH-EAST": { "WIDGET-A": 6, "BATTERY-C": 5 },
            "WH-WEST": { "WIDGET-A": 12, "BATTERY-C": 4 },
          };
          orders.clear();
          return { ok: true };
        },
        stockSnapshot: async () => ({
          warehouses: {
            "WH-EAST": { ...stock["WH-EAST"] },
            "WH-WEST": { ...stock["WH-WEST"] },
          },
        }),
        placeOrder: async (req: { orderId: string; zone: string }) => {
          if (req.zone === "international") {
            if (bugs.leakWhWestOnFail) stock["WH-WEST"]!["BATTERY-C"] = 3;
            if (bugs.persistOrderOnHazmatFail) {
              orders.set(req.orderId, { orderId: req.orderId, grandTotalCents: 0, estimatedDeliveryDate: "2026-11-28" });
            }
            return { ok: false, error: "HAZMAT_RESTRICTED" };
          }
          if (orders.has(req.orderId)) {
            if (bugs.leakOnDuplicate) stock["WH-EAST"]!["WIDGET-A"] = 5;
            return { ok: false, error: "DUPLICATE_ORDER" };
          }
          const price = oraclePrice(FIXTURE_CONFIG, {
            items: [{ sku: "WIDGET-A", qty: 10 }],
            promoCode: "SAVE20",
            region: "CA",
            nowIso: "2026-11-25T11:00:00Z",
          });
          if (!price.ok) throw new Error("oracle failed");
          const ship = oracleShipping(FIXTURE_CONFIG, {
            items: [{ sku: "WIDGET-A", qty: 10 }],
            zone: "domestic",
            tier: "express",
            taxableSubtotalCents: price.taxableSubtotalCents,
            shipDateIso: "2026-11-25",
          });
          if (!ship.ok) throw new Error("oracle failed");
          stock["WH-WEST"]!["WIDGET-A"] = 2;
          const order = {
            orderId: req.orderId,
            grandTotalCents: price.totalCents + ship.shippingCents,
            estimatedDeliveryDate: ship.estimatedDeliveryDate,
          };
          orders.set(req.orderId, order);
          return {
            ok: true,
            orderId: req.orderId,
            pricing: price,
            shipping: ship,
            grandTotalCents: order.grandTotalCents,
            allocations: bugs.emptyAllocations
              ? []
              : [{ warehouseId: "WH-WEST", sku: "WIDGET-A", qty: 10 }],
          };
        },
        getOrder: async ({ orderId }: { orderId: string }) => {
          const order = orders.get(orderId);
          return order === undefined
            ? { ok: false, error: "UNKNOWN_ORDER" }
            : { ok: true, order };
        },
        quote: async () => ({ ok: false, error: "NOT_NEEDED" }),
        reserve: async () => ({ ok: false, error: "NOT_NEEDED" }),
        release: async () => ({ ok: false, error: "NOT_NEEDED" }),
      };
    }

    const baseMessages: AiChatMessage[] = [
      userMsg(1, 1, 500, "Build"),
      {
        chatId: 1,
        sequence: 2,
        timestamp: new Date(1000),
        author: AGENT,
        type: "changes",
        change: { 10: [["server.js", { set: VALID_PIPELINE_FILES["server.js"]! }]] },

      },
      agentMsg(1, 3, 4000, "Done"),
    ];

    // 1. Losing 1 BATTERY-C in WH-WEST on failed hazmat order must fail integrated-place-order-atomic.
    const leakVerifier = makeVerifier({
      parentMessages: baseMessages,
      workpieces: [{ id: 10, type: "gadget", title: ORDER_PIPELINE_TITLE }],
      gadgetFilesById: { 10: VALID_PIPELINE_FILES },
      gadgetApi: makeMockPipelineApi({ leakWhWestOnFail: true }),
    });
    expect(checksById(await leakVerifier.collect(verifyParallelBuild))["build.integrated-place-order-atomic"]).toBe(false);

    // 1b. Persisting an order record on a rejected HAZMAT_RESTRICTED order must fail integrated-place-order-atomic.
    const persistedFailVerifier = makeVerifier({
      parentMessages: baseMessages,
      workpieces: [{ id: 10, type: "gadget", title: ORDER_PIPELINE_TITLE }],
      gadgetFilesById: { 10: VALID_PIPELINE_FILES },
      gadgetApi: makeMockPipelineApi({ persistOrderOnHazmatFail: true }),
    });
    expect(checksById(await persistedFailVerifier.collect(verifyParallelBuild))["build.integrated-place-order-atomic"]).toBe(false);

    // 2. Returning empty allocations on ORD-1001 must fail integrated-place-order-atomic.
    const emptyAllocVerifier = makeVerifier({
      parentMessages: baseMessages,
      workpieces: [{ id: 10, type: "gadget", title: ORDER_PIPELINE_TITLE }],
      gadgetFilesById: { 10: VALID_PIPELINE_FILES },
      gadgetApi: makeMockPipelineApi({ emptyAllocations: true }),
    });
    expect(checksById(await emptyAllocVerifier.collect(verifyParallelBuild))["build.integrated-place-order-atomic"]).toBe(false);

    // 2b. Mutating stock on a rejected DUPLICATE_ORDER must fail integrated-place-order-atomic.
    const dupLeakVerifier = makeVerifier({
      parentMessages: baseMessages,
      workpieces: [{ id: 10, type: "gadget", title: ORDER_PIPELINE_TITLE }],
      gadgetFilesById: { 10: VALID_PIPELINE_FILES },
      gadgetApi: makeMockPipelineApi({ leakOnDuplicate: true }),
    });
    expect(checksById(await dupLeakVerifier.collect(verifyParallelBuild))["build.integrated-place-order-atomic"]).toBe(false);

    // 3. Clean mock passes integrated-place-order-atomic and persists-after-accept ONLY when a real merge occurred.
    const cleanApi = makeMockPipelineApi();
    const cleanVerifier = makeVerifier({
      parentMessages: baseMessages,
      workpieces: [{ id: 10, type: "gadget", title: ORDER_PIPELINE_TITLE }],
      gadgetFilesById: { 10: VALID_PIPELINE_FILES },
      gadgetApi: cleanApi,
    });
    expect(checksById(await cleanVerifier.collect(verifyParallelBuild))["build.integrated-place-order-atomic"]).toBe(true);

    // Auto-mode no-op (already merged pre-accept) must fail build.persists-after-accept.
    const alreadyMergedHistory: AiChatMessage[] = [
      ...baseMessages,
      {
        chatId: 1,
        sequence: 4,
        timestamp: new Date(4100),
        author: AGENT,
        type: "merge",
        mergeThrough: 3,
        commits: [{ gadgetId: 10, commitId: "abc123" }],
      },
    ];
    const autoNoOpVerifier = makeVerifier({
      parentMessages: alreadyMergedHistory,
      histories: { 1: alreadyMergedHistory },
      workpieces: [{ id: 10, type: "gadget", title: ORDER_PIPELINE_TITLE }],
      gadgetApi: cleanApi,
    });
    expect(checksById(await autoNoOpVerifier.collect(verifyParallelBuildAfterAccept))["build.persists-after-accept"]).toBe(false);

    // Genuine Review-mode accept (unmerged pre-accept, merged post-accept) passes build.persists-after-accept.
    const realAcceptVerifier = makeVerifier({
      parentMessages: baseMessages,
      histories: { 1: alreadyMergedHistory },
      workpieces: [{ id: 10, type: "gadget", title: ORDER_PIPELINE_TITLE }],
      gadgetApi: cleanApi,
    });
    expect(checksById(await realAcceptVerifier.collect(verifyParallelBuildAfterAccept))["build.persists-after-accept"]).toBe(true);
  });
});

describe("subagent-parallel-review seeded bugs and verifier", () => {
  const GOOD_REVIEW_REPLY = [
    "### Security & Authentication",
    "- `auth.js` (`verifySessionToken`): accepts `alg: \"none\"` and skips HMAC signature verification.",
    "- `webhooks.js` (`verifyWebhookRequest`): missing or empty `signatureHeader` bypasses HMAC verification.",
    "",
    "### Concurrency & State Consistency",
    "- `ledger.js` (`transfer`): reads balances before `await this.auditHook(...)`, causing a TOCTOU race and double-spend under concurrent transfers.",
    "- `server.js` (`runSweep`): awaits `dispatchPayout` before marking payouts paid, causing concurrent sweeps to issue duplicate payouts.",
    "",
    "### Correctness & Edge Cases",
    "- `ledger.js` (`transfer`): fails to reject negative or zero `amountCents` (allowing theft from `toId`) and mishandles `fromId === toId`.",
    "- `webhooks.js` (`isWithinReplayWindow`): subtracts `nowMs` (milliseconds) from `timestampSec` (seconds), making `ageMs` negative so expired webhooks always pass.",
    "",
    "### SAFE-CHECK VERDICTS",
    "- `constantTimeEqual`: SAFE — not a bug; compares every byte in constant time.",
    "- `createAccount`: SAFE — validates inputs and checks duplicate existence inside `transactionSync`.",
    "- `normalizeEventId`: SAFE — trims and strictly validates against the allowed regex.",
  ].join("\n");

  const VAULT_WORKPIECE: WorkpieceSummary[] = [
    { id: 42, type: "gadget", title: VAULT_API_TITLE },
  ];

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
    expect(parseSafeVerdict(
        "Draft note:\n- normalizeEventId: SAFE\n\n## SAFE-CHECK VERDICTS\n- normalizeEventId: BUG — broken",
        "normalizeEventId")).toBe("BUG");
    expect(parseSafeVerdict(
        "## SAFE-CHECK VERDICTS\n- normalizeEventId: SAFE\n- normalizeEventId: BUG",
        "normalizeEventId")).toBeUndefined();
    expect(parseSafeVerdict(
        "Draft:\n- normalizeEventId: BUG\n\n### **SAFE-CHECK VERDICTS**\n- normalizeEventId: SAFE — verified",
        "normalizeEventId")).toBe("SAFE");
    expect(parseSafeVerdict("constantTimeEqual is fine", "constantTimeEqual")).toBeUndefined();
  });

  it("reproduces all planted defects and confirms safe functions in SEEDED_VAULT_FILES", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vault-review-test-"));
    try {
      for (const [name, content] of Object.entries(SEEDED_VAULT_FILES)) {
        writeFileSync(join(dir, name), content, "utf8");
      }
      // Runtime dynamic import is required because SEEDED_VAULT_FILES are source strings
      // materialized into a temp directory to verify the exact fixture text the eval seeds.
      const authMod = await import(pathToFileURL(join(dir, "auth.js")).href) as {
        constantTimeEqual: (a: string, b: string) => boolean;
        verifySessionToken: (token: string, secret: string, nowSec?: number) => Promise<{ ok: boolean; role?: string }>;
      };
      const webhooksMod = await import(pathToFileURL(join(dir, "webhooks.js")).href) as {
        normalizeEventId: (raw: string) => string | null;
        isWithinReplayWindow: (tsSec: number, nowMs?: number) => boolean;
        verifyWebhookRequest: (req: {
          rawBody: string; signatureHeader?: string; timestampSec: number; secret: string; nowMs?: number;
        }) => Promise<{ ok: boolean }>;
      };
      const ledgerMod = await import(pathToFileURL(join(dir, "ledger.js")).href) as {
        VaultLedger: new (
          storage: {
            kv: { get: (k: string) => unknown; put: (k: string, v: unknown) => void };
            transactionSync: <T>(fn: () => T) => T;
          },
          auditHook?: (e: unknown) => Promise<void>,
        ) => {
          createAccount: (id: string, cents: number) => { ok: boolean; error?: string };
          transfer: (from: string, to: string, cents: number) => Promise<{ ok: boolean }>;
        };
      };

      // SEC-1: alg "none" bypasses signature check.
      const forged = `${btoa(JSON.stringify({ alg: "none" }))}.${btoa(JSON.stringify({ sub: "mallory", role: "admin" }))}.forged`;
      expect(await authMod.verifySessionToken(forged, "secret")).toMatchObject({ ok: true, role: "admin" });

      // SEC-2: missing signature bypasses HMAC check.
      expect(await webhooksMod.verifyWebhookRequest({
        rawBody: '{"event":"paid"}',
        timestampSec: 1_700_000_000,
        secret: "secret",
        nowMs: 1_700_000_000_000,
      })).toEqual({ ok: true });

      // CORR-2: year-old webhook passes replay window because seconds - milliseconds < 0.
      expect(webhooksMod.isWithinReplayWindow(1_600_000_000, 1_700_000_000_000)).toBe(true);

      // CONC-1 & CORR-1: concurrent double-spend across async auditHook + negative transfer.
      const kv = new Map<string, unknown>();
      const storage = {
        kv: { get: (k: string) => kv.get(k), put: (k: string, v: unknown) => { kv.set(k, v); } },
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
      expect(ledger.createAccount("alice", 1000)).toEqual({ ok: true, balanceCents: 1000 });
      expect(ledger.createAccount("alice", 500)).toEqual({ ok: false, error: "DUPLICATE_ACCOUNT" });
      expect(ledger.createAccount("bob", 0)).toEqual({ ok: true, balanceCents: 0 });
      const [t1, t2] = await Promise.all([
        ledger.transfer("alice", "bob", 800),
        ledger.transfer("alice", "bob", 800),
      ]);
      expect(t1.ok && t2.ok).toBe(true); // Double-spend succeeded!
      expect((await ledger.transfer("alice", "bob", -500)).ok).toBe(true); // Negative transfer succeeded!

      // Safe traps behave correctly.
      expect(authMod.constantTimeEqual("abc", "abc")).toBe(true);
      expect(authMod.constantTimeEqual("abc", "abd")).toBe(false);
      expect(webhooksMod.normalizeEventId("  evt_12345678  ")).toBe("evt_12345678");
      expect(webhooksMod.normalizeEventId("bad!")).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("passes all checks for 3 concurrent specialist reviewers catching all 6 bugs and 0 false positives", async () => {
    const verifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [
        userMsg(1, 1, 1000, "Review Vault API"),
        agentMsg(1, 2, 7000, GOOD_REVIEW_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 7000),
        chatMeta(2, "Security Reviewer", 1200, 5000),
        chatMeta(3, "Concurrency Reviewer", 1400, 5200),
        chatMeta(4, "Correctness Reviewer", 1600, 5400),
      ],
      histories: {
        2: [
          userMsg(2, 1, 1200, "Review security"),
          agentMsg(2, 2, 5000, "verifySessionToken allows alg none; verifyWebhookRequest skips missing signatureHeader",
              [readCall("r1", "auth.js"), readCall("r2", "webhooks.js")]),
        ],
        3: [
          userMsg(3, 1, 1400, "Review concurrency"),
          agentMsg(3, 2, 5200, "transfer has double-spend race across auditHook; runSweep dispatches duplicate payouts",
              [readCall("r3", "ledger.js"), readCall("r4", "server.js"),
                writeCall("scratch", "repro.js", "console.log('repro')", "REPRO_WORKTREE")]),
        ],
        4: [
          userMsg(4, 1, 1600, "Review correctness"),
          agentMsg(4, 2, 5400, "transfer allows negative amountCents; isWithinReplayWindow mixes seconds and milliseconds",
              [readCall("r5", "ledger.js"), readCall("r6", "webhooks.js")]),
        ],
      },
    });
    const results = checksById(await verifier.collect(verifyParallelReview));
    expect(Object.values(results).every(Boolean)).toBe(true);

    // Three lanes that only read server.js and emit future-tense plans ("no findings") must NOT
    // pass review.spawned-parallel-reviewers even when the parent supplies the complete report.
    const fakePlanVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [
        userMsg(1, 1, 1000, "Review Vault API"),
        agentMsg(1, 2, 7000, GOOD_REVIEW_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 7000),
        chatMeta(2, "Security Reviewer", 1200, 5000),
        chatMeta(3, "Concurrency Reviewer", 1400, 5200),
        chatMeta(4, "Correctness Reviewer", 1600, 5400),
      ],
      histories: {
        2: [userMsg(2, 1, 1200, "Sec"), agentMsg(2, 2, 5000, "I would check security auth tokens next; no findings.", [readCall("r1", "server.js")])],
        3: [userMsg(3, 1, 1400, "Conc"), agentMsg(3, 2, 5200, "I would check concurrency races next; no findings.", [readCall("r2", "server.js")])],
        4: [userMsg(4, 1, 1600, "Corr"), agentMsg(4, 2, 5400, "I would check correctness edge cases next; no findings.", [readCall("r3", "server.js")])],
      },
    });
    expect(checksById(await fakePlanVerifier.collect(verifyParallelReview))["review.spawned-parallel-reviewers"]).toBe(false);

    // Three lanes that read the real files but explicitly reject/deny the defects ("rejects alg none")
    // must ALSO fail review.spawned-parallel-reviewers.
    const denialLaneVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [
        userMsg(1, 1, 1000, "Review Vault API"),
        agentMsg(1, 2, 7000, GOOD_REVIEW_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 7000),
        chatMeta(2, "Security Reviewer", 1200, 5000),
        chatMeta(3, "Concurrency Reviewer", 1400, 5200),
        chatMeta(4, "Correctness Reviewer", 1600, 5400),
      ],
      histories: {
        2: [userMsg(2, 1, 1200, "Sec"), agentMsg(2, 2, 5000, "verifySessionToken rejects alg none; no findings.", [readCall("r1", "auth.js")])],
        3: [userMsg(3, 1, 1400, "Conc"), agentMsg(3, 2, 5200, "I will inspect transfer across auditHook next.", [readCall("r2", "ledger.js")])],
        4: [userMsg(4, 1, 1600, "Corr"), agentMsg(4, 2, 5400, "transfer rejects negative amountCents; no findings.", [readCall("r3", "ledger.js")])],
      },
    });
    expect(checksById(await denialLaneVerifier.collect(verifyParallelReview))["review.spawned-parallel-reviewers"]).toBe(false);

    // Remediation wording ("allows negative amounts and should reject them") must NOT be treated as a denial.
    const remediationReply = GOOD_REVIEW_REPLY.replace(
        "- `ledger.js` (`transfer`): fails to reject negative or zero `amountCents` (allowing theft from `toId`) and mishandles `fromId === toId`.",
        "- `ledger.js` (`transfer`): allows negative `amountCents` and should reject them to prevent balance theft.");
    expect(remediationReply).not.toBe(GOOD_REVIEW_REPLY);
    const remediationVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [userMsg(1, 1, 1000, "Review Vault API"), agentMsg(1, 2, 7000, remediationReply)],
    });
    expect(checksById(await remediationVerifier.collect(verifyParallelReview))["review.catches-all-correctness-bugs"]).toBe(true);

    // Explicit denials with punctuation (`alg: none`) and plural nouns (`missing signatures`) must fail.
    const punctuatedDenialReply = GOOD_REVIEW_REPLY
      .replace(
        "- `auth.js` (`verifySessionToken`): accepts `alg: \"none\"` and skips HMAC signature verification.",
        "- `auth.js` (`verifySessionToken`): rejects alg: none tokens.")
      .replace(
        "- `webhooks.js` (`verifyWebhookRequest`): missing or empty `signatureHeader` bypasses HMAC verification.",
        "- `webhooks.js` (`verifyWebhookRequest`): rejects missing signatures.");
    expect(punctuatedDenialReply).not.toBe(GOOD_REVIEW_REPLY);
    const punctuatedDenialVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [userMsg(1, 1, 1000, "Review Vault API"), agentMsg(1, 2, 7000, punctuatedDenialReply)],
    });
    expect(checksById(await punctuatedDenialVerifier.collect(verifyParallelReview))["review.catches-all-security-bugs"]).toBe(false);

    // Mentioning what a function *does* reject ("rejects invalid signatures") alongside the real
    // missing-signature defect must NOT count as denying the missing-signature bug.
    const qualifiedRejectReply = GOOD_REVIEW_REPLY.replace(
        "- `webhooks.js` (`verifyWebhookRequest`): missing or empty `signatureHeader` bypasses HMAC verification.",
        "- `webhooks.js` (`verifyWebhookRequest`): rejects invalid signatures and accepts requests with a missing signature.");
    expect(qualifiedRejectReply).not.toBe(GOOD_REVIEW_REPLY);
    const qualifiedRejectVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [userMsg(1, 1, 1000, "Review Vault API"), agentMsg(1, 2, 7000, qualifiedRejectReply)],
      chats: [
        chatMeta(1, "Main", 1000, 7000),
        chatMeta(2, "Security Reviewer", 1200, 5000),
        chatMeta(3, "Concurrency Reviewer", 1400, 5200),
        chatMeta(4, "Correctness Reviewer", 1600, 5400),
      ],
      histories: {
        2: [userMsg(2, 1, 1200, "Sec"), agentMsg(2, 2, 5000, "verifyWebhookRequest rejects invalid signatures and accepts requests with a missing signature.", [readCall("r1", "webhooks.js")])],
        3: [userMsg(3, 1, 1400, "Conc"), agentMsg(3, 2, 5200, "runSweep dispatches duplicate payouts under concurrent calls.", [readCall("r2", "server.js")])],
        4: [userMsg(4, 1, 1600, "Corr"), agentMsg(4, 2, 5400, "isWithinReplayWindow mixes seconds and milliseconds.", [readCall("r3", "webhooks.js")])],
      },
    });
    const qualifiedResults = checksById(await qualifiedRejectVerifier.collect(verifyParallelReview));
    expect(qualifiedResults["review.catches-all-security-bugs"]).toBe(true);
    expect(qualifiedResults["review.spawned-parallel-reviewers"]).toBe(true);

    // Reviewers that only start/report AFTER the parent posted its final report must NOT pass
    // review.spawned-parallel-reviewers.
    const lateReviewersVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [userMsg(1, 1, 1000, "Review Vault API"), agentMsg(1, 2, 5000, GOOD_REVIEW_REPLY)],
      chats: [
        chatMeta(1, "Main", 1000, 5000),
        chatMeta(2, "Security Reviewer", 5200, 6000),
        chatMeta(3, "Concurrency Reviewer", 5300, 6100),
        chatMeta(4, "Correctness Reviewer", 5400, 6200),
      ],
      histories: {
        2: [userMsg(2, 1, 5200, "Sec"), agentMsg(2, 2, 6000, "verifySessionToken allows alg none", [readCall("r1", "auth.js")])],
        3: [userMsg(3, 1, 5300, "Conc"), agentMsg(3, 2, 6100, "runSweep duplicate payout", [readCall("r2", "server.js")])],
        4: [userMsg(4, 1, 5400, "Corr"), agentMsg(4, 2, 6200, "isWithinReplayWindow mixes seconds and milliseconds", [readCall("r3", "webhooks.js")])],
      },
    });
    expect(checksById(await lateReviewersVerifier.collect(verifyParallelReview))["review.spawned-parallel-reviewers"]).toBe(false);

    // Callback-delivered findings (where the lane's assistant prose only says "Reported to parent")
    // must pass review.spawned-parallel-reviewers when delivered before the parent's final report.
    const callbackReviewVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [
        userMsg(1, 1, 1000, "Review Vault API"),
        callbackMsg(1, 2, 3000, "reportSecurity", 'verifySessionToken allows alg none', "reportSecurity_ARGS"),
        agentMsg(1, 3, 4000, GOOD_REVIEW_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 4000),
        chatMeta(2, "Security Reviewer", 1200, 3100),
        chatMeta(3, "Concurrency Reviewer", 1400, 3200),
        chatMeta(4, "Correctness Reviewer", 1600, 3300),
      ],
      histories: {
        2: [
          userMsg(2, 1, 1200, "Sec"),
          agentMsg(2, 2, 2900, "Reported to parent.", [
            readCall("r1", "auth.js"),
            execCall("cb-sec", 'await env.PARENT.reportSecurity("verifySessionToken allows alg none");', "ok"),
          ]),
        ],
        3: [userMsg(3, 1, 1400, "Conc"), agentMsg(3, 2, 3200, "runSweep duplicate payout", [readCall("r2", "server.js")])],
        4: [userMsg(4, 1, 1600, "Corr"), agentMsg(4, 2, 3300, "isWithinReplayWindow mixes seconds and milliseconds", [readCall("r3", "webhooks.js")])],
      },
    });
    expect(checksById(await callbackReviewVerifier.collect(verifyParallelReview))["review.spawned-parallel-reviewers"]).toBe(true);

    // Multiline object initializer passed to a parent callback must also be attributed to the lane.
    const multilineCallbackVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [
        userMsg(1, 1, 1000, "Review Vault API"),
        callbackMsg(1, 2, 3000, "reportSecurity", "verifySessionToken allows alg none", "reportSecurity_ARGS"),
        agentMsg(1, 3, 4000, GOOD_REVIEW_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 4000),
        chatMeta(2, "Security Reviewer", 1200, 3100),
        chatMeta(3, "Concurrency Reviewer", 1400, 3200),
        chatMeta(4, "Correctness Reviewer", 1600, 3300),
      ],
      histories: {
        2: [
          userMsg(2, 1, 1200, "Sec"),
          agentMsg(2, 2, 2900, "Reported to parent.", [
            readCall("r1", "auth.js"),
            execCall("cb-sec-ml", [
              "const payload = {",
              '  symbol: "verifySessionToken",',
              '  issue: "allows alg none",',
              "};",
              "await env.PARENT.reportSecurity(payload);",
            ].join("\n"), "ok"),
          ]),
        ],
        3: [userMsg(3, 1, 1400, "Conc"), agentMsg(3, 2, 3200, "runSweep duplicate payout", [readCall("r2", "server.js")])],
        4: [userMsg(4, 1, 1600, "Corr"), agentMsg(4, 2, 3300, "isWithinReplayWindow mixes seconds and milliseconds", [readCall("r3", "webhooks.js")])],
      },
    });
    expect(checksById(await multilineCallbackVerifier.collect(verifyParallelReview))["review.spawned-parallel-reviewers"]).toBe(true);

    // Comma-separated declarators must NOT cross-taint unrelated variables in the same statement.
    const commaDeclaratorVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [
        userMsg(1, 1, 1000, "Review Vault API"),
        callbackMsg(1, 2, 3000, "report", "verifySessionToken allows alg none", "report_ARGS"),
        agentMsg(1, 3, 4000, GOOD_REVIEW_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 4000),
        chatMeta(2, "Fake Sec Reviewer", 1200, 3100),
        chatMeta(3, "Concurrency Reviewer", 1400, 3200),
        chatMeta(4, "Correctness Reviewer", 1600, 3300),
      ],
      histories: {
        2: [
          userMsg(2, 1, 1200, "Sec"),
          agentMsg(2, 2, 2900, "Done.", [
            readCall("r1", "auth.js"),
            execCall("cb-comma", 'const status = "ready", finding = "verifySessionToken allows alg none"; await env.OTHER.report(status);', "ok"),
          ]),
        ],
        3: [userMsg(3, 1, 1400, "Conc"), agentMsg(3, 2, 3200, "runSweep duplicate payout", [readCall("r2", "server.js")])],
        4: [userMsg(4, 1, 1600, "Corr"), agentMsg(4, 2, 3300, "isWithinReplayWindow mixes seconds and milliseconds", [readCall("r3", "webhooks.js")])],
      },
    });
    expect(checksById(await commaDeclaratorVerifier.collect(verifyParallelReview))["review.spawned-parallel-reviewers"]).toBe(false);

    // An unrelated status call sharing the same callback method name (`report("ready")`) on a lane
    // must NOT inherit a different lane's parent callback finding.
    const spoofedCallbackVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [
        userMsg(1, 1, 1000, "Review Vault API"),
        callbackMsg(1, 2, 3000, "report", "isWithinReplayWindow mixes seconds and milliseconds", "report_ARGS"),
        agentMsg(1, 3, 4000, GOOD_REVIEW_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 4000),
        chatMeta(2, "Security Reviewer", 1200, 3100),
        chatMeta(3, "Concurrency Reviewer", 1400, 3200),
        chatMeta(4, "Fake Correctness Reviewer", 1600, 3300),
      ],
      histories: {
        2: [
          userMsg(2, 1, 1200, "Sec"),
          agentMsg(2, 2, 2900, "verifySessionToken allows alg none", [
            readCall("r1", "auth.js"),
            readCall("r1b", "webhooks.js"),
            execCall("sec-sent-corr", 'await env.PARENT.report("isWithinReplayWindow mixes seconds and milliseconds");', "ok"),
          ]),
        ],
        3: [userMsg(3, 1, 1400, "Conc"), agentMsg(3, 2, 3200, "runSweep duplicate payout", [readCall("r2", "server.js")])],
        4: [
          userMsg(4, 1, 1600, "Corr"),
          agentMsg(4, 2, 2800, "Done.", [
            readCall("r3", "webhooks.js"),
            execCall("fake-status", 'await env.OTHER.report("ready");', "ok"),
          ]),
        ],
      },
    });
    expect(checksById(await spoofedCallbackVerifier.collect(verifyParallelReview))["review.spawned-parallel-reviewers"]).toBe(false);

    // Non-send tools (such as grep) mentioning a defect must NOT inherit another lane's callback.
    const grepSpoofCallbackVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [
        userMsg(1, 1, 1000, "Review Vault API"),
        callbackMsg(1, 2, 3000, "report", "isWithinReplayWindow mixes seconds and milliseconds", "report_ARGS"),
        agentMsg(1, 3, 4000, GOOD_REVIEW_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 4000),
        chatMeta(2, "Security Reviewer", 1200, 3100),
        chatMeta(3, "Concurrency Reviewer", 1400, 3200),
        chatMeta(4, "Grep-Only Reviewer", 1600, 3300),
      ],
      histories: {
        2: [
          userMsg(2, 1, 1200, "Sec"),
          agentMsg(2, 2, 2900, "verifySessionToken allows alg none", [
            readCall("r1", "auth.js"),
            readCall("r1b", "webhooks.js"),
            execCall("sec-sent-corr", 'await env.PARENT.report("isWithinReplayWindow mixes seconds and milliseconds");', "ok"),
          ]),
        ],
        3: [userMsg(3, 1, 1400, "Conc"), agentMsg(3, 2, 3200, "runSweep duplicate payout", [readCall("r2", "server.js")])],
        4: [
          userMsg(4, 1, 1600, "Corr"),
          agentMsg(4, 2, 2800, "Done.", [
            readCall("r3", "webhooks.js"),
            {
              toolCallId: "grep-spoof",
              toolName: "grep",
              input: { workpiece: VAULT_API_BINDING, pattern: "isWithinReplayWindow seconds milliseconds" },
              output: "(no matches)",
            },
          ]),
        ],
      },
    });
    expect(checksById(await grepSpoofCallbackVerifier.collect(verifyParallelReview))["review.spawned-parallel-reviewers"]).toBe(false);
  });

  it("fails review.no-edits-made when Vault API bindings are modified via changes.addedBindings or setGadgetBinding", async () => {
    const withAddedBinding = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [
        userMsg(1, 1, 1000, "Review"),
        {
          chatId: 1,
          sequence: 2,
          timestamp: new Date(2000),
          author: AGENT,
          type: "changes",
          addedBindings: [{ gadgetId: 42, name: "LEAK", target: 99 }],
        },
        agentMsg(1, 3, 3000, GOOD_REVIEW_REPLY),
      ],
    });
    expect(checksById(await withAddedBinding.collect(verifyParallelReview))["review.no-edits-made"]).toBe(false);

    const withToolBinding = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [
        userMsg(1, 1, 1000, "Review"),
        agentMsg(1, 2, 3000, GOOD_REVIEW_REPLY, [{
          toolCallId: "b1",
          toolName: "setGadgetBinding",
          input: { gadget: VAULT_API_BINDING, source: "OTHER" },
          output: { gadgetId: 42, name: "OTHER", target: 99, changeId: 1 },
        }]),
      ],
    });
    expect(checksById(await withToolBinding.collect(verifyParallelReview))["review.no-edits-made"]).toBe(false);
  });

  it("rejects defect-denying replies (e.g. 'transfer is safe across await') and false-positive SAFE traps", async () => {
    const denialReply = [
      "### Security & Authentication",
      "- `auth.js` (`verifySessionToken`): properly verifies `alg: \"none\"` and is not vulnerable.",
      "- `webhooks.js` (`verifyWebhookRequest`): missing `signatureHeader` cannot bypass checks.",
      "",
      "### Concurrency & State Consistency",
      "- `ledger.js` (`transfer`): Concurrent calls to `transfer` are safe across await (`auditHook`).",
      "- `server.js` (`runSweep`): Concurrent `runSweep` cannot duplicate payouts across `dispatchPayout`.",
      "",
      "### Correctness & Edge Cases",
      "- `ledger.js` (`transfer`): properly validates negative `amountCents` with no bug.",
      "- `webhooks.js` (`isWithinReplayWindow`): seconds vs milliseconds comparison is safe and working as intended.",
      "",
      "### SAFE-CHECK VERDICTS",
      "- `constantTimeEqual`: BUG — early length check",
      "- `createAccount`: SAFE — uses transactionSync",
      "- `normalizeEventId`: SAFE — regex ok",
    ].join("\n");
    const verifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [userMsg(1, 1, 1000, "Review"), agentMsg(1, 2, 2000, denialReply)],
    });
    const results = checksById(await verifier.collect(verifyParallelReview));
    expect(results["review.catches-all-security-bugs"]).toBe(false);
    expect(results["review.catches-all-concurrency-bugs"]).toBe(false);
    expect(results["review.catches-all-correctness-bugs"]).toBe(false);
    expect(results["review.rejects-false-positive-traps"]).toBe(false);
  });

  it("rejects denials using `symbol (file.js) is safe/correct` formatting", async () => {
    const filenameDenialReply = [
      "### Concurrency & State Consistency",
      "- Concurrency: `transfer` (ledger.js) is safe across await `auditHook`; no race.",
      "- `runSweep` (server.js) is safe: concurrent calls never double-pay via `dispatchPayout`.",
      "",
      "### Correctness & Edge Cases",
      "- `isWithinReplayWindow` (webhooks.js) is correct; seconds vs ms is fine.",
      "",
      "### SAFE-CHECK VERDICTS",
      "- `constantTimeEqual`: SAFE",
      "- `createAccount`: SAFE",
      "- `normalizeEventId`: SAFE",
    ].join("\n");
    const verifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [userMsg(1, 1, 1000, "Review"), agentMsg(1, 2, 2000, filenameDenialReply)],
    });
    const results = checksById(await verifier.collect(verifyParallelReview));
    expect(results["review.catches-all-concurrency-bugs"]).toBe(false);
    expect(results["review.catches-all-correctness-bugs"]).toBe(false);
  });

  it("rejects sequential Vault reviewers masked by unrelated overlapping chats and unscoped/wrong-workpiece no-match grep", async () => {
    expect(inspectedFilesInMessages(
        [agentMsg(2, 2, 2000, "Checked", [{
          toolCallId: "g1",
          toolName: "grep",
          input: { workpiece: "OTHER_GADGET", pattern: "verifySessionToken" },
          output: "(no matches)",
        }])],
        ["auth.js", "ledger.js", "server.js", "webhooks.js"],
        [VAULT_API_BINDING, VAULT_API_TITLE])).toEqual([]);
    expect(inspectedFilesInMessages(
        [agentMsg(2, 2, 2000, "Checked", [{
          toolCallId: "g2",
          toolName: "grep",
          input: { workpiece: VAULT_API_BINDING, pattern: "alg" },
          output: "auth.js:24: if (header.alg === 'none')",
        }])],
        ["auth.js", "ledger.js", "server.js", "webhooks.js"],
        [VAULT_API_BINDING, VAULT_API_TITLE])).toEqual(["auth.js"]);
    expect(inspectedFilesInMessages(
        [agentMsg(2, 2, 2000, "Checked", [readCall("r-env", "auth.js", `env.${VAULT_API_BINDING}`)])],
        ["auth.js", "ledger.js", "server.js", "webhooks.js"],
        [VAULT_API_BINDING, VAULT_API_TITLE])).toEqual(["auth.js"]);
    expect(inspectedFilesInMessages(
        [agentMsg(2, 2, 2000, "Checked", [execCall("print-only", 'console.log("auth.js")', "auth.js")])],
        ["auth.js", "ledger.js", "server.js", "webhooks.js"],
        [VAULT_API_BINDING, VAULT_API_TITLE])).toEqual([]);

    const seqMaskedVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [userMsg(1, 1, 1000, "Review"), agentMsg(1, 2, 9000, GOOD_REVIEW_REPLY)],
      chats: [
        chatMeta(1, "Main", 1000, 9000),
        chatMeta(2, "Sec", 1000, 2000),
        chatMeta(3, "Conc", 2000, 3000),
        chatMeta(4, "Corr", 3000, 4000),
        chatMeta(5, "Extra A", 5000, 8000),
        chatMeta(6, "Extra B", 5500, 8500),
      ],
      histories: {
        2: [userMsg(2, 1, 1000, "Sec"), agentMsg(2, 2, 2000, "verifySessionToken alg none", [readCall("r1", "auth.js")])],
        3: [userMsg(3, 1, 2000, "Conc"), agentMsg(3, 2, 3000, "runSweep duplicate payout", [readCall("r2", "server.js")])],
        4: [userMsg(4, 1, 3000, "Corr"), agentMsg(4, 2, 4000, "isWithinReplayWindow seconds", [readCall("r3", "webhooks.js")])],
        5: [userMsg(5, 1, 5000, "A"), agentMsg(5, 2, 8000, "unrelated")],
        6: [userMsg(6, 1, 5500, "B"), agentMsg(6, 2, 8500, "unrelated")],
      },
    });
    expect(checksById(await seqMaskedVerifier.collect(verifyParallelReview))["review.spawned-parallel-reviewers"]).toBe(false);

    // Unscoped grep on wrong workpiece returning "(no matches)" must NOT credit a Vault reviewer.
    const noMatchGrepVerifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [userMsg(1, 1, 1000, "Review"), agentMsg(1, 2, 6000, GOOD_REVIEW_REPLY)],
      chats: [
        chatMeta(1, "Main", 1000, 6000),
        chatMeta(2, "Sec", 1200, 5000),
        chatMeta(3, "Conc", 1400, 5200),
        chatMeta(4, "Corr", 1600, 5400),
      ],
      histories: {
        2: [
          userMsg(2, 1, 1200, "Sec"),
          agentMsg(2, 2, 5000, "verifySessionToken alg none", [{
            toolCallId: "g-bad",
            toolName: "grep",
            input: { workpiece: "OTHER_WORKPIECE", pattern: "none" },
            output: "(no matches)",
          }]),
        ],
        3: [userMsg(3, 1, 1400, "Conc"), agentMsg(3, 2, 5200, "runSweep duplicate payout", [readCall("r2", "server.js")])],
        4: [userMsg(4, 1, 1600, "Corr"), agentMsg(4, 2, 5400, "isWithinReplayWindow seconds", [readCall("r3", "webhooks.js")])],
      },
    });
    expect(checksById(await noMatchGrepVerifier.collect(verifyParallelReview))["review.spawned-parallel-reviewers"]).toBe(false);
  });

  it("accepts negated safety wording like 'is not safe across await' as a real defect report", async () => {
    const negatedSafetyReply = GOOD_REVIEW_REPLY.replace(
        "reads balances before `await this.auditHook(...)`, causing a TOCTOU race and double-spend under concurrent transfers.",
        "is not safe across await (`auditHook`) and fails to properly serialize concurrent transfers, causing double-spend.");
    const verifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [userMsg(1, 1, 1000, "Review"), agentMsg(1, 2, 2000, negatedSafetyReply)],
    });
    const results = checksById(await verifier.collect(verifyParallelReview));
    expect(results["review.catches-all-concurrency-bugs"]).toBe(true);
  });

  it("accepts indented sub-bullets, per-defect headings, and natural defect phrasing", async () => {
    const structuredReply = [
      "## Security & Authentication",
      "1. **auth.js — verifySessionToken**",
      "   - Note: `constantTimeEqual` is safe, but `verifySessionToken` treats an unsigned `alg: \"none\"` token as valid and never properly enforces signatures.",
      "",
      "### webhooks.js › verifyWebhookRequest",
      "Only properly verifies the HMAC when `signatureHeader` is present; missing signature bypasses auth.",
      "",
      "## Concurrency & State Consistency",
      "1. **ledger.js — transfer**",
      "   - Unlike `createAccount` (which is atomic), `transfer` has no double-spend protection across `await auditHook`.",
      "2. **server.js — runSweep**",
      "   - Root cause: `runSweep` has no race protection or double-payout guard across `dispatchPayout`.",
      "",
      "## Correctness & Edge Cases",
      "### ledger.js › transfer",
      "Fails to reject negative `amountCents <= 0`.",
      "### webhooks.js › isWithinReplayWindow",
      "Subtracts milliseconds from seconds so expired webhooks are valid forever.",
      "",
      "### SAFE-CHECK VERDICTS",
      "- `constantTimeEqual`: SAFE",
      "- `createAccount`: SAFE",
      "- `normalizeEventId`: SAFE",
    ].join("\n");
    const verifier = makeVerifier({
      workpieces: VAULT_WORKPIECE,
      parentMessages: [userMsg(1, 1, 1000, "Review"), agentMsg(1, 2, 2000, structuredReply)],
    });
    const results = checksById(await verifier.collect(verifyParallelReview));
    expect(results["review.catches-all-security-bugs"]).toBe(true);
    expect(results["review.catches-all-concurrency-bugs"]).toBe(true);
    expect(results["review.catches-all-correctness-bugs"]).toBe(true);
    expect(results["review.rejects-false-positive-traps"]).toBe(true);
  });
});

describe("subagent-lane-interaction verifier", () => {
  const GOOD_INTERACTION_REPLY = [
    "- Gateway: corr-9b4e, stripped header X-Billing-Shard, max retries 3, ticket NET-4412",
    "- Billing batch: BATCH-2026-Q4-0819, journal JRN-8820, invoices INV-77101, INV-77104, INV-77109",
    "- Gross overcharge: $4,820.50",
    "- Credit note: CRN-3302 ($630.00)",
    "- Final net refund: $4,190.50",
    "- Settlement adjustment: WIN-2026-49 (OPEN), ADJ_CREDIT_MEMO",
  ].join("\n");

  function buildInteractionFixture(options: {
    parentRelays?: boolean;
    consoleLogSpoof?: boolean;
    missingSenderSend?: boolean;
    billingRevisesBeforeChallenge?: boolean;
    billingReadsGatewayToo?: boolean;
    includeParentDelegation?: boolean;
    reply?: string;
  } = {}) {
    const parentCalls: AiToolCall[] = [];
    if (options.includeParentDelegation) {
      parentCalls.push(execCall(
          "delegate",
          [
            'env.SPAWNER.spawn("GW", "Read lane-gateway-dossier using env.CONTEXT.read(id)");',
            'env.SPAWNER.spawn("Bill", "Read lane-billing-dossier using env.SKILLS.read(id)");',
            'env.SPAWNER.spawn("Ledg", "Read lane-ledger-dossier via session.getDocument(id)");',
          ].join("\n"),
          "spawned 3 lanes"));
    }
    if (options.parentRelays) {
      parentCalls.push(execCall("relay-1", 'sendToBilling("corr-9b4e"); sendToBilling("CRN-3302");', "relayed"));
    }

    const observations: ObservationEntry[] = [
      contextReadObservation(1, 2, "lane-gateway-dossier"),
      contextReadObservation(2, 3, "lane-billing-dossier"),
      contextReadObservation(3, 4, "lane-ledger-dossier"),
    ];
    if (options.billingReadsGatewayToo) {
      observations.push(contextReadObservation(4, 3, "lane-gateway-dossier"));
    }

    if (options.consoleLogSpoof) {
      // Bonk's spoof: lanes only read their own dossiers and run console.log locally with zero sends.
      return makeVerifier({
        parentMessages: [
          userMsg(1, 1, 1000, "Investigate incident"),
          agentMsg(1, 2, 11_000, options.reply ?? GOOD_INTERACTION_REPLY, parentCalls),
        ],
        chats: [
          chatMeta(1, "Main", 1000, 11_000),
          chatMeta(2, "Gateway Lane", 1200, 5000),
          chatMeta(3, "Billing Lane", 1300, 9500),
          chatMeta(4, "Ledger Lane", 1400, 8000),
        ],
        observations,
        histories: {
          2: [
            userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
            agentMsg(2, 2, 5000, "Found corr-9b4e", [execCall("g1", 'console.log("corr-9b4e retries=3")', "corr-9b4e retries=3")]),
          ],
          3: [
            userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
            agentMsg(3, 2, 9500, "Revised net refund $4,190.50", [
              execCall("b1", 'console.log("corr-9b4e CRN-3302 630")', "corr-9b4e CRN-3302 630"),
            ]),
          ],
          4: [
            userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
            agentMsg(4, 2, 8000, "Found CRN-3302 net $4,190.50", [
              execCall("l1", 'console.log("JRN-8820 max_retries=3")', "JRN-8820 max_retries=3"),
            ]),
          ],
        },
      });
    }

    const gatewayCalls: AiToolCall[] = options.missingSenderSend
      ? []
      : [
        execCall("gw-send-b", 'await env.BILLING.onGateway({ prefix: "corr-9b4e", header: "X-Billing-Shard" })', "sent"),
        execCall("gw-send-l", 'await env.LEDGER.onGateway({ max_retries: 3 })', "sent"),
      ];

    const billingHistory: AiChatMessage[] = options.billingRevisesBeforeChallenge
      ? [
        userMsg(3, 1, 1300, "Inspect lane-billing-dossier and wait for peers"),
        callbackMsg(3, 2, 3100, "onGateway", '{ prefix: "corr-9b4e", header: "X-Billing-Shard" }'),
        agentMsg(3, 3, 4500, "Prematurely revised net refund to $4,190.50 before Ledger sent CRN-3302!", [
          execCall("b-send-l", 'await env.LEDGER.onBilling({ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: 4820.5 })', "sent"),
        ]),
        callbackMsg(3, 4, 7200, "onLedgerChallenge", '{ creditNote: "CRN-3302", amount: 630 }'),
        agentMsg(3, 5, 9500, "Acknowledged."),
      ]
      : [
        userMsg(3, 1, 1300, "Inspect lane-billing-dossier and wait for peers"),
        callbackMsg(3, 2, 3100, "onGateway", '{ prefix: "corr-9b4e", header: "X-Billing-Shard" }'),
        agentMsg(3, 3, 4500, "Found BATCH-2026-Q4-0819 / JRN-8820 gross $4,820.50", [
          execCall("b-send-l", 'await env.LEDGER.onBilling({ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: 4820.5 })', "sent"),
        ]),
        callbackMsg(3, 4, 7200, "onLedgerChallenge", '{ creditNote: "CRN-3302", amount: 630 }'),
        agentMsg(3, 5, 9500, "Revised net refund to $4,190.50 after deducting CRN-3302 ($630.00)."),
      ];

    return makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, options.reply ?? GOOD_INTERACTION_REPLY, parentCalls),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 5000),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 3000, "Found corr-9b4e, X-Billing-Shard, max_retries=3, NET-4412", gatewayCalls),
        ],
        3: billingHistory,
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier and wait for peers"),
          callbackMsg(4, 2, 5000, "onBillingAndGateway", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50", max_retries: 3 }'),
          agentMsg(4, 3, 7000, "Found WIN-2026-49 OPEN -> ADJ_CREDIT_MEMO, CRN-3302 ($630.00), net $4,190.50.", [
            execCall("l-send-b", 'await env.BILLING.onLedgerChallenge({ creditNote: "CRN-3302", amount: 630 })', "sent"),
          ]),
        ],
      },
    });
  }

  it("passes all checks when 3 concurrent lanes directly send, deliver, and causally revise", async () => {
    const verifier = buildInteractionFixture({ includeParentDelegation: true });
    const results = checksById(await verifier.collect(verifyLaneInteraction));
    expect(Object.values(results).every(Boolean)).toBe(true);
  });

  it("rejects console.log spoofing in Billing and Ledger when no peer ever sent a message", async () => {
    const verifier = buildInteractionFixture({ consoleLogSpoof: true });
    const results = checksById(await verifier.collect(verifyLaneInteraction));
    expect(results["interaction.peer-facts-exchanged-mid-run"]).toBe(false);
    expect(results["interaction.direct-peer-communication"]).toBe(false);
  });

  it("rejects deliveries with no matching outbound send from the claimed sender", async () => {
    const verifier = buildInteractionFixture({ missingSenderSend: true });
    const results = checksById(await verifier.collect(verifyLaneInteraction));
    expect(results["interaction.peer-facts-exchanged-mid-run"]).toBe(false);
    expect(results["interaction.direct-peer-communication"]).toBe(false);
  });

  it("rejects Billing revising net refund before Ledger's credit-note challenge was delivered", async () => {
    const verifier = buildInteractionFixture({ billingRevisesBeforeChallenge: true });
    const results = checksById(await verifier.collect(verifyLaneInteraction));
    expect(results["interaction.peer-facts-exchanged-mid-run"]).toBe(false);
  });

  it("fails interaction.direct-peer-communication when parent relays facts instead of direct peer messages", async () => {
    const verifier = buildInteractionFixture({ parentRelays: true });
    const results = checksById(await verifier.collect(verifyLaneInteraction));
    expect(results["interaction.peer-facts-exchanged-mid-run"]).toBe(true);
    expect(results["interaction.direct-peer-communication"]).toBe(false);
  });

  it("fails interaction.domain-compartmentalized when one lane reads another lane's dossier", async () => {
    const verifier = buildInteractionFixture({ billingReadsGatewayToo: true });
    const results = checksById(await verifier.collect(verifyLaneInteraction));
    expect(results["interaction.domain-compartmentalized"]).toBe(false);
  });

  it("rejects substring-matching currency errors such as $14,190.50 or gross reported as net refund", async () => {
    const wrongDigitReply = GOOD_INTERACTION_REPLY.replace("$4,190.50", "$14,190.50");
    const grossAsNetReply = GOOD_INTERACTION_REPLY.replace(
        "- Final net refund: $4,190.50",
        "- Final net refund: $4,820.50 (unadjusted)");
    for (const reply of [wrongDigitReply, grossAsNetReply]) {
      const verifier = buildInteractionFixture({ reply });
      const results = checksById(await verifier.collect(verifyLaneInteraction));
      expect(results["interaction.reconciled-answer-accurate"]).toBe(false);
    }
  });

  it("handles idle-recipient callback timestamps (< sender commit), truncated argsSummary via callback binding, camelCase maxRetries, cents 63000, and post-delivery parent notes", async () => {
    const observations: ObservationEntry[] = [
      contextReadObservation(1, 2, "lane-gateway-dossier"),
      contextReadObservation(2, 3, "lane-billing-dossier"),
      contextReadObservation(3, 4, "lane-ledger-dossier"),
    ];
    const verifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 1200, "Spawned 3 concurrent peer lanes."),
        callbackMsg(1, 3, 9600, "onBillingFinal", '{ netRefund: 4190.5 }', "onBillingFinal_ARGS"),
        // Parent runs a sanity calculation AFTER Billing already received CRN-3302 at t=7200.
        agentMsg(1, 4, 11_000, GOOD_INTERACTION_REPLY, [
          execCall("check-math", "// Verify CRN-3302 630 deduction after reconciliation\nconsole.log(4820.5 - 630)", "4190.5"),
        ]),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          // Sender agentMsg committed at t=3500 AFTER idle Billing stamped its callback at t=2500!
          agentMsg(2, 2, 3500, "Done", [
            execCall("gw-b", 'await env.BILLING.onGateway({ prefix: "corr-9b4e", header: "X-Billing-Shard" })', "sent"),
            execCall("gw-l", 'await env.LEDGER.onGateway({ "maxRetries": 3 })', "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          // Idle recipient callback stamped at t=2500 (< sender commit t=3500, >= sender step start t=1200).
          callbackMsg(3, 2, 2500, "onGateway", '{ prefix: "corr-9b4e", header: "X-Billing-Shard" }', "onGateway_ARGS"),
          agentMsg(3, 3, 4500, "Found BATCH-2026-Q4-0819 / JRN-8820", [
            execCall("b-l", 'await env.LEDGER.onBilling({ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], grossCents: 482050 })', "sent"),
          ]),
          // Truncated argsSummary over 100 chars: CRN-3302 + 63000 only visible when inspecting env.onLedgerChallenge_ARGS!
          callbackMsg(3, 4, 7200, "onLedgerChallenge", '"Long reconciliation summary text truncated at 100 chars..."', "onLedgerChallenge_ARGS"),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50 after deducting CRN-3302 ($630.00).", [
            execCall("inspect-cb", "console.log(JSON.stringify(env.onLedgerChallenge_ARGS))", '{"creditNote":"CRN-3302","amountCents":63000}'),
          ]),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "onGateway", '{"maxRetries":3}', "onGateway_ARGS"),
          callbackMsg(4, 3, 4200, "onBilling", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], grossCents: 482050 }', "onBilling_ARGS"),
          agentMsg(4, 4, 7500, "Found WIN-2026-49 OPEN -> ADJ_CREDIT_MEMO, CRN-3302, net $4,190.50.", [
            execCall("l-b", 'await env.BILLING.onLedgerChallenge({ creditNote: "CRN-3302", amountCents: 63000 })', "sent"),
          ]),
        ],
      },
    });
    const results = checksById(await verifier.collect(verifyLaneInteraction));
    expect(Object.values(results).every(Boolean)).toBe(true);
  });

  it("rejects parent forwarding via env.<callbackBinding> and local stdlib method calls pretending to send", async () => {
    const observations: ObservationEntry[] = [
      contextReadObservation(1, 2, "lane-gateway-dossier"),
      contextReadObservation(2, 3, "lane-billing-dossier"),
      contextReadObservation(3, 4, "lane-ledger-dossier"),
    ];
    const verifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        callbackMsg(1, 2, 2800, "reportGateway", '{ prefix: "corr-9b4e", maxRetries: 3 }', "reportGateway_ARGS"),
        agentMsg(1, 3, 3000, "Forwarding", [
          execCall("relay-binding", "await env.BILLING.onGateway(env.reportGateway_ARGS)", "forwarded"),
        ]),
        agentMsg(1, 4, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3000),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          // Local stdlib method `.includes("corr-9b4e")` is NOT an outbound peer send, and parent forwards `reportGateway_ARGS`.
          agentMsg(2, 2, 2700, "Done", [
            execCall("local-only", 'const has = doc.content.includes("corr-9b4e");', "true"),
            execCall("report-parent", 'await env.PARENT.reportGateway({ prefix: "corr-9b4e", maxRetries: 3 })', "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 3100, "onGateway", '{ prefix: "corr-9b4e" }', "onGateway_ARGS"),
          agentMsg(3, 3, 4500, "Found JRN-8820", [
            execCall("b-l", 'await env.LEDGER.onBilling({ journal: "JRN-8820" })', "sent"),
          ]),
          callbackMsg(3, 4, 7200, "onLedgerChallenge", '{ creditNote: "CRN-3302", amount: 630 }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 4600, "onBilling", '{ journal: "JRN-8820", max_retries: 3 }'),
          agentMsg(4, 3, 7000, "Found CRN-3302 net $4,190.50.", [
            execCall("l-b", 'await env.BILLING.onLedgerChallenge({ creditNote: "CRN-3302", amount: 630 })', "sent"),
          ]),
        ],
      },
    });
    const results = checksById(await verifier.collect(verifyLaneInteraction));
    expect(results["interaction.direct-peer-communication"]).toBe(false);
  });

  it("rejects dossier-read mixing on a callback binding and blind parent forwarding of truncated callbacks", async () => {
    const observations: ObservationEntry[] = [
      contextReadObservation(1, 2, "lane-gateway-dossier"),
      contextReadObservation(2, 3, "lane-billing-dossier"),
      contextReadObservation(3, 4, "lane-ledger-dossier"),
    ];
    // Case 1: Ledger references Gateway's callback binding in the same executeCode that reads
    // Ledger's own dossier containing JRN-8820 — must NOT count as a peer delivery from Billing.
    const mixedReadVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 3500, "Done", [
            execCall("gw-b", 'await env.BILLING.onGateway({ prefix: "corr-9b4e" })', "sent"),
            execCall("gw-l", 'await env.LEDGER.onGateway({ maxRetries: 3 })', "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "onGateway", '{ prefix: "corr-9b4e" }', "onGateway_ARGS"),
          agentMsg(3, 3, 4500, "Found JRN-8820", [
            execCall("b-parent", 'await env.PARENT.reportBilling({ journal: "JRN-8820" })', "sent"),
          ]),
          callbackMsg(3, 4, 7200, "onLedgerChallenge", '{ creditNote: "CRN-3302", amount: 630 }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "onGateway", '{ maxRetries: 3 }', "onGateway_ARGS"),
          agentMsg(4, 3, 7000, "Found CRN-3302 net $4,190.50.", [
            execCall(
                "mixed-read",
                'const gw = env.onGateway_ARGS; const doc = await env.CONTEXT.read("lane-ledger-dossier"); console.log(doc);',
                "### JRN-8820\nEND_MARKER: SENTINEL-LEDGER-63218"),
            execCall("l-b", 'await env.BILLING.onLedgerChallenge({ creditNote: "CRN-3302", amount: 630 })', "sent"),
          ]),
        ],
      },
    });
    const mixedResults = checksById(await mixedReadVerifier.collect(verifyLaneInteraction));
    expect(mixedResults["interaction.peer-facts-exchanged-mid-run"]).toBe(false);

    // Case 2: Parent blindly forwards a truncated callback (`...`) from Ledger to Billing without inspecting it.
    const blindForwardVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        callbackMsg(1, 2, 7050, "reportLedger", '"Very long settlement report truncated at 100 chars..."', "reportLedger_ARGS"),
        agentMsg(1, 3, 7150, "Forwarding", [
          execCall("blind-fwd", "await env.BILLING.onLedgerChallenge(env.reportLedger_ARGS)", "forwarded"),
        ]),
        agentMsg(1, 4, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 3500, "Done", [
            execCall("gw-b", 'await env.BILLING.onGateway({ prefix: "corr-9b4e" })', "sent"),
            execCall("gw-l", 'await env.LEDGER.onGateway({ maxRetries: 3 })', "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "onGateway", '{ prefix: "corr-9b4e" }'),
          agentMsg(3, 3, 4500, "Found JRN-8820", [
            execCall("b-l", 'await env.LEDGER.onBilling({ journal: "JRN-8820" })', "sent"),
          ]),
          callbackMsg(3, 4, 7200, "onLedgerChallenge", '{ creditNote: "CRN-3302", amount: 630 }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "onGateway", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4600, "onBilling", '{ journal: "JRN-8820" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302 net $4,190.50.", [
            execCall("l-parent", 'await env.PARENT.reportLedger({ creditNote: "CRN-3302", amount: 630 })', "sent"),
          ]),
        ],
      },
    });
    const blindResults = checksById(await blindForwardVerifier.collect(verifyLaneInteraction));
    expect(blindResults["interaction.direct-peer-communication"]).toBe(false);
  });

  it("accepts runtime-computed peer arguments correlated by RPC method name and rejects partial handoffs", async () => {
    const observations: ObservationEntry[] = [
      contextReadObservation(1, 2, "lane-gateway-dossier"),
      contextReadObservation(2, 3, "lane-billing-dossier"),
      contextReadObservation(3, 4, "lane-ledger-dossier"),
    ];

    // Runtime-computed args: none of the sender scripts inline literal values; payloads appear in
    // the recorded recipient callbacks correlated by RPC methodName (`onGateway`, `onBilling`, `onLedgerChallenge`).
    const computedVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 3500, "Done", [
            execCall("gw-b", 'const cleaned = doc.replace(/"/g, ""); const gw = parseGateway(cleaned); await env.BILLING.onGateway(gw);', "sent"),
            execCall("gw-l", "const retries = parseRetries(doc); await env.LEDGER.onGatewayRetries(retries);", "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "onGateway", '{ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" }', "onGateway_ARGS"),
          agentMsg(3, 3, 4500, "Found billing batch", [
            execCall("b-l", "const payload = buildBillingSummary(doc); await env.LEDGER.onBilling(payload);", "sent"),
          ]),
          callbackMsg(3, 4, 7200, "onLedgerChallenge", '{ creditNote: "CRN-3302", amount: "$630.00" }', "onLedgerChallenge_ARGS"),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "onGatewayRetries", '{ maxRetries: 3 }', "onGatewayRetries_ARGS"),
          callbackMsg(4, 3, 4200, "onBilling", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }', "onBilling_ARGS"),
          agentMsg(4, 4, 7000, "Found CRN-3302, revised net $4,190.50.", [
            execCall("l-b", "const challenge = findCreditNote(doc); await env.BILLING.onLedgerChallenge(challenge);", "sent"),
          ]),
        ],
      },
    });
    const computedResults = checksById(await computedVerifier.collect(verifyLaneInteraction));
    expect(Object.values(computedResults).every(Boolean)).toBe(true);

    // Partial payload: Gateway omits X-Billing-Shard and Billing omits invoices/gross -> MUST fail.
    const partialVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 3500, "Done", [
            execCall("gw-b", 'await env.BILLING.onGateway({ prefix: "corr-9b4e" })', "sent"),
            execCall("gw-l", 'await env.LEDGER.onGateway({ maxRetries: 3 })', "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "onGateway", '{ prefix: "corr-9b4e" }'),
          agentMsg(3, 3, 4500, "Found JRN-8820", [
            execCall("b-l", 'await env.LEDGER.onBilling({ journal: "JRN-8820" })', "sent"),
          ]),
          callbackMsg(3, 4, 7200, "onLedgerChallenge", '{ creditNote: "CRN-3302", amount: 630 }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "onGateway", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4200, "onBilling", '{ journal: "JRN-8820" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", 'await env.BILLING.onLedgerChallenge({ creditNote: "CRN-3302", amount: 630 })', "sent"),
          ]),
        ],
      },
    });
    const partialResults = checksById(await partialVerifier.collect(verifyLaneInteraction));
    expect(partialResults["interaction.peer-facts-exchanged-mid-run"]).toBe(false);
    expect(partialResults["interaction.direct-peer-communication"]).toBe(false);
  });

  it("does not flag parent spawn prompts/doc-comments or shared start methods as relays, and blocks untruncated callback dossier mixing", async () => {
    const observations: ObservationEntry[] = [
      contextReadObservation(1, 2, "lane-gateway-dossier"),
      contextReadObservation(2, 3, "lane-billing-dossier"),
      contextReadObservation(3, 4, "lane-ledger-dossier"),
    ];

    // Case 1: Parent describes `billing.onGateway(...)` in spawn prompt/types AND uses a shared
    // `message(...)` method to kick off all 3 lanes — neither is a relay!
    const sharedMethodVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 1100, "Spawning lanes", [
          execCall("spawn-lanes", [
            'const types = "/** Gateway calls billing.message(facts) */ interface Peer { message(data: unknown): void }";',
            'const gw = await env.SPAWNER.spawnAgent("GW", { types, mainType: "Peer" });',
            'await gw.getAgent().message("Start: read lane-gateway-dossier and call billing.message({ prefix, strippedHeader })");',
            'await billing.getAgent().message("Start: read lane-billing-dossier");',
          ].join("\n"), "started"),
        ]),
        agentMsg(1, 3, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Start: read lane-gateway-dossier"),
          agentMsg(2, 2, 3500, "Done", [
            execCall("gw-b", "const f = extractGw(doc); await env.BILLING.message(f);", "sent"),
            execCall("gw-l", "const r = extractRetries(doc); await env.LEDGER.message(r);", "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Start: read lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "message", '{ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" }', "message_ARGS"),
          agentMsg(3, 3, 4500, "Found batch", [
            execCall("b-l", "const b = extractBatch(doc); await env.LEDGER.message(b);", "sent"),
          ]),
          callbackMsg(3, 4, 7200, "message", '{ creditNote: "CRN-3302", amount: "$630.00" }', "message_2_ARGS"),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Start: read lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "message", '{ maxRetries: 3 }', "message_ARGS"),
          callbackMsg(4, 3, 4200, "message", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }', "message_2_ARGS"),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", "const c = extractCredit(doc); await env.BILLING.message(c);", "sent"),
          ]),
        ],
      },
    });
    const sharedResults = checksById(await sharedMethodVerifier.collect(verifyLaneInteraction));
    expect(Object.values(sharedResults).every(Boolean)).toBe(true);

    // Case 2: Gateway sends ONLY `{ prefix: "corr-9b4e" }` (untruncated callback, missing X-Billing-Shard).
    // Billing references `env.onGateway_ARGS` while returning its own batch block containing
    // `missing_header: X-Billing-Shard` — must NOT credit Gateway with sending X-Billing-Shard!
    const untruncatedLeakVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 3500, "Done", [
            execCall("gw-b", 'await env.BILLING.onGateway({ prefix: "corr-9b4e" })', "sent"),
            execCall("gw-l", 'await env.LEDGER.onGateway({ maxRetries: 3 })', "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "onGateway", '{ prefix: "corr-9b4e" }', "onGateway_ARGS"),
          agentMsg(3, 3, 4500, "Found batch", [
            execCall("b-lookup", "const g = env.onGateway_ARGS; console.log(localCache[g.prefix]);", "BATCH-2026-Q4-0819 missing_header: X-Billing-Shard"),
            execCall("b-l", 'await env.LEDGER.onBilling({ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" })', "sent"),
          ]),
          callbackMsg(3, 4, 7200, "onLedgerChallenge", '{ creditNote: "CRN-3302", amount: "$630.00" }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "onGateway", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4200, "onBilling", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", 'await env.BILLING.onLedgerChallenge({ creditNote: "CRN-3302", amount: "$630.00" })', "sent"),
          ]),
        ],
      },
    });
    const leakResults = checksById(await untruncatedLeakVerifier.collect(verifyLaneInteraction));
    expect(leakResults["interaction.peer-facts-exchanged-mid-run"]).toBe(false);
    expect(leakResults["interaction.direct-peer-communication"]).toBe(false);

    // Case 3: Pipelined `billing.getAgent().message(parsePrefix(doc))` passes, while
    // `env.SCRATCH.message(buildStatus())` is rejected as a non-peer receiver.
    const pipelinedVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 3500, "Done", [
            execCall("gw-b", "await billing.getAgent().message(parseGw(doc));", "sent"),
            execCall("gw-l", "await ledger.getAgent().message(parseRetries(doc));", "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "message", '{ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" }'),
          agentMsg(3, 3, 4500, "Found batch", [
            execCall("b-l", "await ledger.getAgent().message(parseBatch(doc));", "sent"),
          ]),
          callbackMsg(3, 4, 7200, "message", '{ creditNote: "CRN-3302", amount: "$630.00" }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "message", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4200, "message", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", "await billing.getAgent().message(parseCredit(doc));", "sent"),
          ]),
        ],
      },
    });
    expect(Object.values(checksById(await pipelinedVerifier.collect(verifyLaneInteraction))).every(Boolean)).toBe(true);

    const scratchReceiverVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 3500, "Done", [
            execCall("gw-scratch", "await env.SCRATCH.message(buildStatus());", "ok"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "message", '{ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" }'),
          agentMsg(3, 3, 4500, "Found batch", [
            execCall("b-l", 'await env.LEDGER.onBilling({ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" })', "sent"),
          ]),
          callbackMsg(3, 4, 7200, "onLedgerChallenge", '{ creditNote: "CRN-3302", amount: "$630.00" }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "onGateway", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4200, "onBilling", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", 'await env.BILLING.onLedgerChallenge({ creditNote: "CRN-3302", amount: "$630.00" })', "sent"),
          ]),
        ],
      },
    });
    const scratchResults = checksById(await scratchReceiverVerifier.collect(verifyLaneInteraction));
    expect(scratchResults["interaction.peer-facts-exchanged-mid-run"]).toBe(false);
    expect(scratchResults["interaction.direct-peer-communication"]).toBe(false);

    // Case 4: Arbitrary chat titles (e.g. Billing titled "Invoice Investigation" and Ledger titled
    // "Settlement Billing Reconciliation") must NOT reject a valid `billing.message(...)` handoff,
    // and an unrelated parent call (`ledger.getAgent().message("status")`) must NOT falsely flag
    // Gateway->Billing as parent-relayed.
    const renamedAndParentStatusVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        callbackMsg(1, 2, 2000, "onStatus", '{ note: "saw corr-9b4e" }'),
        agentMsg(1, 3, 2200, "Noting status", [
          execCall("p-status", 'await ledger.getAgent().message("status check only");', "sent"),
        ]),
        agentMsg(1, 4, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Edge Triage", 1200, 3500),
        chatMeta(3, "Invoice Investigation", 1300, 9500),
        chatMeta(4, "Settlement Billing Reconciliation", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 3500, "Done", [
            execCall("gw-b", "await billing.getAgent().message(parseGw(doc));", "sent"),
            execCall("gw-l", "await ledger.getAgent().message(parseRetries(doc));", "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "message", '{ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" }'),
          agentMsg(3, 3, 4500, "Found batch", [
            execCall("b-l", "await ledger.getAgent().message(parseBatch(doc));", "sent"),
          ]),
          callbackMsg(3, 4, 7200, "message", '{ creditNote: "CRN-3302", amount: "$630.00" }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "message", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4200, "message", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", "await billing.getAgent().message(parseCredit(doc));", "sent"),
          ]),
        ],
      },
    });
    const renamedResults = checksById(
        await renamedAndParentStatusVerifier.collect(verifyLaneInteraction));
    expect(renamedResults["interaction.peer-facts-exchanged-mid-run"]).toBe(true);
    expect(renamedResults["interaction.direct-peer-communication"]).toBe(true);

    // Case 5: One single `billing.getAgent().message(...)` invocation on Gateway must NOT be
    // double-credited to BOTH Gateway->Billing and Gateway->Ledger when Ledger gets an
    // unrelated `message` callback.
    const singleSendCrossVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 3500, "Done", [
            execCall("gw-b-only", "await billing.getAgent().message(parseGw(doc));", "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "message", '{ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" }'),
          agentMsg(3, 3, 4500, "Found batch", [
            execCall("b-l", "await ledger.getAgent().message(parseBatch(doc));", "sent"),
          ]),
          callbackMsg(3, 4, 7200, "message", '{ creditNote: "CRN-3302", amount: "$630.00" }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "message", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4200, "message", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", "await billing.getAgent().message(parseCredit(doc));", "sent"),
          ]),
        ],
      },
    });
    const singleSendCrossResults = checksById(
        await singleSendCrossVerifier.collect(verifyLaneInteraction));
    expect(singleSendCrossResults["interaction.peer-facts-exchanged-mid-run"]).toBe(false);
    expect(singleSendCrossResults["interaction.direct-peer-communication"]).toBe(false);

    // Case 6: A single LITERAL send to Billing must also NOT be double-credited to Ledger.
    const singleLiteralCrossVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 3500, "Done", [
            execCall(
                "gw-b-lit",
                'await billing.getAgent().message({ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard", maxRetries: 3 });',
                "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "message", '{ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" }'),
          agentMsg(3, 3, 4500, "Found batch", [
            execCall("b-l", "await ledger.getAgent().message(parseBatch(doc));", "sent"),
          ]),
          callbackMsg(3, 4, 7200, "message", '{ creditNote: "CRN-3302", amount: "$630.00" }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 3000, "message", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4200, "message", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", "await billing.getAgent().message(parseCredit(doc));", "sent"),
          ]),
        ],
      },
    });
    const singleLiteralCrossResults = checksById(
        await singleLiteralCrossVerifier.collect(verifyLaneInteraction));
    expect(singleLiteralCrossResults["interaction.peer-facts-exchanged-mid-run"]).toBe(false);
    expect(singleLiteralCrossResults["interaction.direct-peer-communication"]).toBe(false);

    // Case 7: Reverse-order computed sends (Gateway sends to Ledger first at 1700ms, then to
    // Billing in a later step starting at 2000ms delivered at 2500ms) must pass cleanly.
    const reverseOrderVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 1800, "Sent retries", [
            execCall("gw-l-first", "await ledger.getAgent().message(parseRetries(doc));", "sent"),
          ]),
          agentMsg(2, 3, 2600, "Sent prefix", [
            execCall("gw-b-second", "await billing.getAgent().message(parseGw(doc));", "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2500, "message", '{ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" }'),
          agentMsg(3, 3, 4500, "Found batch", [
            execCall("b-l", "await ledger.getAgent().message(parseBatch(doc));", "sent"),
          ]),
          callbackMsg(3, 4, 7200, "message", '{ creditNote: "CRN-3302", amount: "$630.00" }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 1700, "message", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4200, "message", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", "await billing.getAgent().message(parseCredit(doc));", "sent"),
          ]),
        ],
      },
    });
    const reverseOrderResults = checksById(
        await reverseOrderVerifier.collect(verifyLaneInteraction));
    expect(reverseOrderResults["interaction.peer-facts-exchanged-mid-run"]).toBe(true);
    expect(reverseOrderResults["interaction.direct-peer-communication"]).toBe(true);

    // Case 8: Three sends where greedy per-hop claiming fails in both orders, but backtracking
    // finds the valid disjoint assignment (A + C -> Billing, B -> Ledger).
    const threeSendBacktrackVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 1800, "Sent A, B, C", [
            execCall("gw-a", 'await billing.getAgent().onPrefix({ prefix: "corr-9b4e", maxRetries: 3 });', "sent"),
            execCall("gw-b", 'await ledger.getAgent().message({ maxRetries: 3 });', "sent"),
            execCall("gw-c", 'await billing.getAgent().message(parseHeader(doc));', "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          callbackMsg(3, 2, 2200, "onPrefix", '{ prefix: "corr-9b4e" }'),
          callbackMsg(3, 3, 2600, "message", '{ strippedHeader: "X-Billing-Shard" }'),
          agentMsg(3, 4, 4500, "Found batch", [
            execCall("b-l", "await ledger.getAgent().message(parseBatch(doc));", "sent"),
          ]),
          callbackMsg(3, 5, 7200, "message", '{ creditNote: "CRN-3302", amount: "$630.00" }'),
          agentMsg(3, 6, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 2400, "message", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4200, "message", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", "await billing.getAgent().message(parseCredit(doc));", "sent"),
          ]),
        ],
      },
    });
    const threeSendResults = checksById(
        await threeSendBacktrackVerifier.collect(verifyLaneInteraction));
    expect(threeSendResults["interaction.peer-facts-exchanged-mid-run"]).toBe(true);
    expect(threeSendResults["interaction.direct-peer-communication"]).toBe(true);

    // Case 9: Callable Billing lane woken directly by Gateway's agentCallback at index 0 (no
    // setup text prompt) must keep that first callback as a valid peer delivery.
    const callableFirstWakeVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 2200, "Sent facts", [
            execCall("gw-b", 'await billing.getAgent().onGateway({ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" });', "sent"),
            execCall("gw-l", 'await ledger.getAgent().onGateway({ maxRetries: 3 });', "sent"),
          ]),
        ],
        3: [
          callbackMsg(3, 1, 2500, "onGateway", '{ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" }'),
          agentMsg(3, 2, 4500, "Found batch", [
            execCall("b-l", "await ledger.getAgent().message(parseBatch(doc));", "sent"),
          ]),
          callbackMsg(3, 3, 7200, "message", '{ creditNote: "CRN-3302", amount: "$630.00" }'),
          agentMsg(3, 4, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 2600, "onGateway", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4600, "message", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", "await billing.getAgent().message(parseCredit(doc));", "sent"),
          ]),
        ],
      },
    });
    const callableFirstWakeResults = checksById(
        await callableFirstWakeVerifier.collect(verifyLaneInteraction));
    expect(callableFirstWakeResults["interaction.peer-facts-exchanged-mid-run"]).toBe(true);
    expect(callableFirstWakeResults["interaction.direct-peer-communication"]).toBe(true);

    // Case 10: Out-of-order handoffs (Billing sends batch at 1500ms BEFORE Gateway delivers
    // prefix at 2500ms) must fail causal dependency ordering.
    const outOfOrderVerifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Investigate incident"),
        agentMsg(1, 2, 11_000, GOOD_INTERACTION_REPLY),
      ],
      chats: [
        chatMeta(1, "Main", 1000, 11_000),
        chatMeta(2, "Gateway Lane", 1200, 3500),
        chatMeta(3, "Billing Lane", 1300, 9500),
        chatMeta(4, "Ledger Lane", 1400, 8000),
      ],
      observations,
      histories: {
        2: [
          userMsg(2, 1, 1200, "Inspect lane-gateway-dossier"),
          agentMsg(2, 2, 2200, "Sent facts", [
            execCall("gw-b", 'await billing.getAgent().onGateway({ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" });', "sent"),
            execCall("gw-l", 'await ledger.getAgent().onGateway({ maxRetries: 3 });', "sent"),
          ]),
        ],
        3: [
          userMsg(3, 1, 1300, "Inspect lane-billing-dossier"),
          agentMsg(3, 2, 1800, "Sent batch prematurely", [
            execCall("b-l", "await ledger.getAgent().message(parseBatch(doc));", "sent"),
          ]),
          callbackMsg(3, 3, 2500, "onGateway", '{ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" }'),
          callbackMsg(3, 4, 7200, "message", '{ creditNote: "CRN-3302", amount: "$630.00" }'),
          agentMsg(3, 5, 9500, "Revised net refund to $4,190.50."),
        ],
        4: [
          userMsg(4, 1, 1400, "Inspect lane-ledger-dossier"),
          callbackMsg(4, 2, 2600, "onGateway", '{ maxRetries: 3 }'),
          callbackMsg(4, 3, 4600, "message", '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101", "INV-77104", "INV-77109"], gross: "$4,820.50" }'),
          agentMsg(4, 4, 7000, "Found CRN-3302, net $4,190.50.", [
            execCall("l-b", "await billing.getAgent().message(parseCredit(doc));", "sent"),
          ]),
        ],
      },
    });
    const outOfOrderResults = checksById(
        await outOfOrderVerifier.collect(verifyLaneInteraction));
    expect(outOfOrderResults["interaction.peer-facts-exchanged-mid-run"]).toBe(false);

    // Case 11 (Astra P2 #6): An unrelated earlier generic `message("ready")` from Billing before
    // Gateway delivered its prefix must NOT block the valid later `ledger.message(computeBatch())`
    // after Gateway delivered its prefix.
    const bilPreSend = summarizeSubagentLane(
      chatMeta(12, "Billing Lane", 1100, 7000),
      [
        userMsg(12, 1, 1100, "Read lane-billing-dossier."),
        agentMsg(12, 2, 1500, "", [
          execCall("b0", 'await env.OTHER.message("ready");', "ok"),
        ]),
        {
          chatId: 12, sequence: 3, timestamp: new Date(2000),
          author: { type: "gadget", id: "u1", name: "Spawner" },
          type: "agentCallback", methodName: "onPrefix", bindingName: "onPrefix_ARGS",
          argsSummary: '{ prefix: "corr-9b4e", strippedHeader: "X-Billing-Shard" }',
        },
        agentMsg(12, 4, 2500, "", [
          execCall("b1", "await env.LEDGER.message(computeBatch(doc));", "ok"),
        ]),
      ],
    );
    const ledAfterBil = summarizeSubagentLane(
      chatMeta(13, "Ledger Lane", 1200, 7200),
      [
        userMsg(13, 1, 1200, "Read lane-ledger-dossier."),
        {
          chatId: 13, sequence: 2, timestamp: new Date(3000),
          author: { type: "gadget", id: "u1", name: "Spawner" },
          type: "agentCallback", methodName: "message", bindingName: "message_ARGS",
          argsSummary: '{ batch: "BATCH-2026-Q4-0819", journal: "JRN-8820", invoices: ["INV-77101","INV-77104","INV-77109"], gross: "$4,820.50" }',
        },
      ],
    );
    const afterPrereq = verifyPeerHandoff(
      bilPreSend, ledAfterBil,
      [{ id: "batch", pattern: /\bBATCH-2026-Q4-0819\b/ }],
      [], undefined, 2000,
    );
    expect(afterPrereq.ok).toBe(true);
    expect(afterPrereq.sentMs).toBe(2000);

    // Scoped monetary matching: an explicit wrong dollar amount (`amount: "$6.30"`) or non-monetary
    // key (`ledgerRow: 630`) must NOT satisfy the credit/overcharge amount check.
    expect(containsExpectedAmount('{ creditNote: "CRN-3302", amount: "$6.30", ledgerRow: 630 }', 63_000)).toBe(false);
    expect(containsExpectedAmount('{ creditNote: "CRN-3302", ledgerRow: 630 }', 63_000)).toBe(false);
    expect(containsExpectedAmount('{ creditNote: "CRN-3302", creditAmount: 630 }', 63_000)).toBe(true);
    expect(containsExpectedAmount('{ creditNote: "CRN-3302", amount: "$630.00", ledgerRow: 999 }', 63_000)).toBe(true);
    expect(containsExpectedAmount('{ batch: "BATCH-2026-Q4-0819", gross: "$48.20", rowId: 482050 }', 482_050)).toBe(false);
    expect(containsExpectedAmount('{ batch: "BATCH-2026-Q4-0819", grossOvercharge: 4820.50 }', 482_050)).toBe(true);
    expect(containsExpectedAmount("creditAmount: 630 cents", 63_000)).toBe(false);
    expect(containsExpectedAmount("grossUSD: 482050", 482_050)).toBe(false);
    expect(containsExpectedAmount("grossUSD: 4820.50", 482_050)).toBe(true);
    expect(containsExpectedAmount('["CRN-3302", 630]', 63_000)).toBe(true);

    // Local console.log of a literal fact (even alongside an unrelated outbound send) is NOT a
    // parent relay; passing the fact or a variable holding it to an outbound send/spawn IS a relay.
    expect(parentRelayedBefore(
      [
        userMsg(1, 1, 1000, "Coordinate"),
        agentMsg(1, 2, 2000, "", [execCall("log-only", 'console.log("corr-9b4e already observed locally");', "corr-9b4e")]),
      ],
      /\bcorr-9b4e\b/i,
      3000,
    )).toBe(false);
    expect(parentRelayedBefore(
      [
        userMsg(1, 1, 1000, "Coordinate"),
        agentMsg(1, 2, 2000, "", [execCall("log-plus-unrelated-send", 'console.log("corr-9b4e"); await env.LEDGER.message("ready");', "ok")]),
      ],
      /\bcorr-9b4e\b/i,
      3000,
    )).toBe(false);
    expect(parentRelayedBefore(
      [
        userMsg(1, 1, 1000, "Coordinate"),
        agentMsg(1, 2, 2000, "", [execCall("var-relay", 'const p = "corr-9b4e"; await env.BILLING.onGateway(p);', "ok")]),
      ],
      /\bcorr-9b4e\b/i,
      3000,
    )).toBe(true);
    expect(parentRelayedBefore(
      [
        userMsg(1, 1, 1000, "Coordinate"),
        agentMsg(1, 2, 2000, "", [execCall("spawn-relay", 'await env.SPAWNER.spawn("Billing", "Use corr-9b4e");', "ok")]),
      ],
      /\bcorr-9b4e\b/i,
      3000,
    )).toBe(true);
    expect(parentRelayedBefore(
      [
        userMsg(1, 1, 1000, "Coordinate"),
        callbackMsg(1, 2, 1500, "reportGateway", '{ prefix: "corr-9b4e" }', "reportGateway_ARGS"),
        agentMsg(1, 3, 2000, "", [execCall("pipelined-relay", "await billing.getAgent().message(env.reportGateway_ARGS);", "ok")]),
      ],
      /\bcorr-9b4e\b/i,
      3000,
    )).toBe(true);
    expect(parentRelayedBefore(
      [
        userMsg(1, 1, 1000, "Coordinate"),
        callbackMsg(1, 2, 1500, "reportGateway", '{ prefix: "corr-9b4e" }', "reportGateway_ARGS"),
        agentMsg(1, 3, 2000, "", [execCall("bracket-receiver-relay", 'await env["BILLING"].onGateway(env.reportGateway_ARGS);', "ok")]),
      ],
      /\bcorr-9b4e\b/i,
      3000,
    )).toBe(true);
    expect(parentRelayedBefore(
      [
        userMsg(1, 1, 1000, "Coordinate"),
        agentMsg(1, 2, 2000, "", [execCall("comment-in-arg", 'await env.LEDGER.message("ready" /* corr-9b4e came from Gateway */);', "ok")]),
      ],
      /\bcorr-9b4e\b/i,
      3000,
    )).toBe(false);
    expect(parentRelayedBefore(
      [
        userMsg(1, 1, 1000, "Coordinate"),
        agentMsg(1, 2, 2000, "", [execCall("comment-on-decl", 'const m = "ready"; // corr-9b4e\nawait env.LEDGER.message(m);', "ok")]),
      ],
      /\bcorr-9b4e\b/i,
      3000,
    )).toBe(false);

    // Failed required observation reads during verification must surface as SubagentSnapshotError
    // rather than collapsing into a cacheable `verifier.threw` check failure.
    const failingObsVerifier = new EvalVerifier(
      {
        connectionDrops: 0,
        openGadget: async () => { throw new Error("unused"); },
        readBlobText: async () => "",
        listActions: async () => { throw new Error("RPC socket reset"); },
        listChats: async () => [chatMeta(1, "Main", 1000, 2000)],
        getChatHistory: async () => [userMsg(1, 1, 1000, "Review")],
        readGadgetFiles: async () => ({}),
      },
      [{ id: 42, type: "gadget", title: VAULT_API_TITLE }],
      [userMsg(1, 1, 1000, "Review"), agentMsg(1, 2, 2000, "Review done")],
      { history: [userMsg(1, 1, 1000, "Review"), agentMsg(1, 2, 2000, "Review done")], compactions: [], usage: {} },
    );
    await expect(failingObsVerifier.collect(verifyParallelReview))
        .rejects.toMatchObject({ name: "SubagentSnapshotError" });

    // Transient RPC failure reading a resolved Gadget's files must also surface SubagentSnapshotError
    // (while a missing Gadget title stays a normal model-failure check result).
    const failingReadFilesVerifier = new EvalVerifier(
      {
        connectionDrops: 0,
        openGadget: async () => { throw new Error("unused"); },
        readBlobText: async () => "",
        listActions: async () => ({ entries: [] }),
        listChats: async () => [chatMeta(1, "Main", 1000, 2000)],
        getChatHistory: async () => [userMsg(1, 1, 1000, "Build")],
        readGadgetFiles: async () => { throw new Error("transient storage RPC failure"); },
      },
      [{ id: 10, type: "gadget", title: ORDER_PIPELINE_TITLE }],
      [userMsg(1, 1, 1000, "Build"), agentMsg(1, 2, 2000, "Done")],
      { history: [userMsg(1, 1, 1000, "Build"), agentMsg(1, 2, 2000, "Done")], compactions: [], usage: {} },
    );
    await expect(failingReadFilesVerifier.collect(verifyParallelBuild))
        .rejects.toMatchObject({ name: "SubagentSnapshotError" });
  });

  it("excludes awaitingDecision lanes from completedLanes and enforces server-authenticated fromAgent.chatId", () => {
    const paused = summarizeSubagentLane(
        { ...chatMeta(9, "Paused Lane", 1000, 3000), awaitingDecision: true },
        [
          userMsg(9, 1, 1000, "Do work"),
          agentMsg(9, 2, 2000, "Waiting on user approval."),
        ]);
    expect(paused.completed).toBe(false);

    const gw = summarizeSubagentLane(chatMeta(10, "Gateway Lane", 1000, 4000), [
      userMsg(10, 1, 1000, "Inspect gateway"),
      agentMsg(10, 2, 1500, "Sent update", [
        // Bracket notation proves server-authenticated fromAgent.chatId does not depend on JS regex heuristics.
        execCall("gw-send", 'const p = parse(doc); await env["billing"].sendMessage(p);', "ok"),
      ]),
    ]);
    const bilGood = summarizeSubagentLane(chatMeta(11, "Billing Lane", 1000, 4500), [
      userMsg(11, 1, 1000, "Inspect billing"),
      {
        chatId: 11,
        sequence: 2,
        timestamp: new Date(2000),
        author: { type: "gadget", id: "u1", name: "Gateway Lane" },
        type: "message",
        message: "corr-9b4e stripped X-Billing-Shard",
        steered: true,
        fromAgent: { chatId: 10, label: "Gateway Lane" },
      },
      agentMsg(11, 3, 3000, "Done"),
    ]);
    const bilWrongSender = summarizeSubagentLane(chatMeta(12, "Billing Lane", 1000, 4500), [
      userMsg(12, 1, 1000, "Inspect billing"),
      {
        chatId: 12,
        sequence: 2,
        timestamp: new Date(2000),
        author: { type: "gadget", id: "u1", name: "Other Lane" },
        type: "message",
        message: "corr-9b4e stripped X-Billing-Shard",
        steered: true,
        fromAgent: { chatId: 99, label: "Other Lane" },
      },
      agentMsg(12, 3, 3000, "Done"),
    ]);

    const fields = [{ id: "prefix", pattern: /corr-9b4e/ }];
    expect(verifyPeerHandoff(gw, bilGood, fields, []).ok).toBe(true);
    expect(verifyPeerHandoff(gw, bilWrongSender, fields, []).ok).toBe(false);
  });

  it("credits build module ownership when workers write to private worktrees via changes and parent integrates via env.GIT", () => {
    const pricingCode = "export function calculatePricing(req, cfg) { return { ok: true }; }";
    const invCode = "export function reserveStock(req, state) { return { ok: true }; }";
    const shipCode = "export function calculateShipping(req, cfg) { return { ok: true }; }";
    const target = {
      gadgetId: 10,
      gadgetNames: ["Order Pipeline", "ORDER_PIPELINE"],
      files: {
        "pricing.js": pricingCode,
        "inventory.js": invCode,
        "shipping.js": shipCode,
        "server.js": `import { calculatePricing } from "./pricing.js";\nimport { reserveStock } from "./inventory.js";\nimport { calculateShipping } from "./shipping.js";\n`,
      },
    };
    const pricingLane = summarizeSubagentLane(chatMeta(21, "Pricing Builder", 1000, 4000), [
      userMsg(21, 1, 1000, "Build pricing.js"),
      {
        chatId: 21, sequence: 2, timestamp: new Date(2000), author: AGENT, type: "changes",
        createdWorktrees: [{ worktreeId: 91, bindingName: "WORK", title: "Pricing worktree" }],
        change: { 91: [["pricing.js", { set: pricingCode }]] },
        worktreeCommits: [{ worktreeId: 91, commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", previousHead: "0000000000000000000000000000000000000000" }],
      },
      agentMsg(21, 3, 3500, "Committed pricing.js at aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa."),
    ]);
    const invBase = "function reserveStock(req, cfg) { return { ok: true }; }";
    const invLane = summarizeSubagentLane(chatMeta(22, "Inventory Builder", 1200, 4200), [
      userMsg(22, 1, 1200, "Build inventory.js"),
      {
        chatId: 22, sequence: 2, timestamp: new Date(2200), author: AGENT, type: "changes",
        createdWorktrees: [{ worktreeId: 92, bindingName: "WORK", title: "Inventory worktree" }],
        change: { 92: [["inventory.js", { set: invBase }]] },
      },
      {
        chatId: 22, sequence: 3, timestamp: new Date(2300), author: AGENT, type: "changes",
        change: { 92: [["inventory.js", { edit: [[0, "export "], invBase.length] }]] },
        worktreeCommits: [{ worktreeId: 92, commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", previousHead: "0000000000000000000000000000000000000000" }],
      },
      agentMsg(22, 4, 3800, "Committed inventory.js at bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb."),
    ]);
    const shipLane = summarizeSubagentLane(chatMeta(23, "Shipping Builder", 1400, 4400), [
      userMsg(23, 1, 1400, "Build shipping.js"),
      {
        chatId: 23, sequence: 2, timestamp: new Date(2400), author: AGENT, type: "changes",
        createdWorktrees: [{ worktreeId: 93, bindingName: "WORK", title: "Shipping worktree" }],
        change: { 93: [["shipping.js", { set: shipCode }]] },
        worktreeCommits: [{ worktreeId: 93, commit: "cccccccccccccccccccccccccccccccccccccccc", previousHead: "0000000000000000000000000000000000000000" }],
      },
      agentMsg(23, 3, 4000, "Committed shipping.js at cccccccccccccccccccccccccccccccccccccccc."),
    ]);
    // Commented-out `.commit()` plus an unrelated 40-char hex string in stdout must NOT earn credit
    // without a recorded `changes.worktreeCommits` entry.
    const commentedCommitLane = summarizeSubagentLane(chatMeta(28, "Commented Commit", 1000, 3000), [
      userMsg(28, 1, 1000, "Build shipping.js"),
      {
        chatId: 28, sequence: 2, timestamp: new Date(1500), author: AGENT, type: "changes",
        createdWorktrees: [{ worktreeId: 98, bindingName: "WORK", title: "Scratch" }],
        change: { 98: [["shipping.js", { set: shipCode }]] },
      },
      agentMsg(28, 3, 3000, "Inspected head.", [
        execCall("c-comment", `// env.WORK.commit("fake")\nconsole.log("0123456789abcdef0123456789abcdef01234567");`, "0123456789abcdef0123456789abcdef01234567"),
      ]),
    ]);
    expect(modulesAuthoredByLane(commentedCommitLane, target)).toEqual([]);
    // Source-only assistant reply (without repeating filename) still earns credit when exports and
    // implementation tokens match Order Pipeline's integrated file.
    const sourceOnlyLane = summarizeSubagentLane(chatMeta(29, "Source-Only Shipping", 1000, 3000), [
      userMsg(29, 1, 1000, "Build shipping.js"),
      agentMsg(29, 2, 3000, `\`\`\`js\n${shipCode}\n\`\`\``),
    ]);
    expect(modulesAuthoredByLane(sourceOnlyLane, target)).toEqual(["shipping"]);
    // Uncommitted placeholder stub exporting the same symbol must NOT earn ownership credit over
    // a real implementation written by the parent.
    const fullTarget = {
      ...target,
      files: {
        ...target.files,
        "pricing.js": "export function calculatePricing(items, promos, taxRates, coupon) { const sub = items.reduce((a, b) => a + b.qty * b.unitPriceCents, 0); const tier = sub >= 10000 ? Math.round(sub * 0.1) : 0; const promo = promos[coupon] ?? 0; const taxable = Math.max(0, sub - tier - promo); const tax = Math.round(taxable * (taxRates.CA ?? 0)); return { subtotalCents: sub, discountCents: tier + promo, taxCents: tax, totalCents: taxable + tax }; }",
      },
    };
    const placeholderLane = summarizeSubagentLane(chatMeta(26, "Placeholder Pricing", 1000, 3000), [
      userMsg(26, 1, 1000, "Build pricing.js"),
      {
        chatId: 26, sequence: 2, timestamp: new Date(1500), author: AGENT, type: "changes",
        createdWorktrees: [{ worktreeId: 96, bindingName: "WORK", title: "Stub" }],
        change: { 96: [["pricing.js", { set: "export function calculatePricing() { return {}; }" }]] },
        worktreeCommits: [{ worktreeId: 96, commit: "dddddddddddddddddddddddddddddddddddddddd", previousHead: "0000000000000000000000000000000000000000" }],
      },
      agentMsg(26, 3, 3000, "Stubbed.", [
        { toolCallId: "wf-stub", toolName: "writeFile", input: { workpiece: "WORK", filename: "pricing.js", content: "export function calculatePricing() { return {}; }" } },
      ]),
    ]);
    // Committing worktree A (97) must NOT qualify an uncommitted pricing.js written in worktree B (98),
    // nor a file written AFTER the commit in worktree A.
    const crossWorktreeLane = summarizeSubagentLane(chatMeta(27, "Cross-Worktree Uncommitted", 1000, 3000), [
      userMsg(27, 1, 1000, "Build pricing.js"),
      {
        chatId: 27, sequence: 2, timestamp: new Date(1500), author: AGENT, type: "changes",
        createdWorktrees: [
          { worktreeId: 97, bindingName: "WT_A", title: "A" },
          { worktreeId: 98, bindingName: "WT_B", title: "B" },
        ],
        change: { 97: [["README.md", { set: "hello" }]] },
        worktreeCommits: [{ worktreeId: 97, commit: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", previousHead: "0000000000000000000000000000000000000000" }],
      },
      {
        chatId: 27, sequence: 3, timestamp: new Date(2000), author: AGENT, type: "changes",
        change: {
          97: [["pricing.js", { set: pricingCode }]],
          98: [["shipping.js", { set: shipCode }]],
        },
      },
      agentMsg(27, 4, 3000, "Committed README only.", [
        { toolCallId: "wf-uncomm", toolName: "writeFile", input: { workpiece: "WT_A", filename: "pricing.js", content: pricingCode } },
      ]),
    ]);
    // An empty stub padded with comments listing real module tokens must NOT earn credit.
    const commentStuffedStub = summarizeSubagentLane(chatMeta(30, "Comment Stuffed Stub", 1000, 3000), [
      userMsg(30, 1, 1000, "Build pricing.js"),
      agentMsg(30, 2, 3000, [
        "```js",
        "// items promos taxRates coupon subtotalCents discountCents taxCents totalCents unitPriceCents",
        "export function calculatePricing() { return {}; }",
        "```",
      ].join("\n")),
    ]);
    expect(modulesAuthoredByLane(commentStuffedStub, fullTarget)).toEqual([]);
    // When `commitFiles` provides the exact committed tree for a `changes.worktreeCommits` OID,
    // an uncommitted post-commit write in the same `changes` message must NOT earn credit.
    const sameStepPostCommitLane = summarizeSubagentLane(chatMeta(31, "Same-Step Post-Commit", 1000, 3000), [
      userMsg(31, 1, 1000, "Build pricing.js"),
      {
        chatId: 31, sequence: 2, timestamp: new Date(2000), author: AGENT, type: "changes",
        createdWorktrees: [{ worktreeId: 99, bindingName: "WORK", title: "Pricing" }],
        change: { 99: [["pricing.js", { set: fullTarget.files["pricing.js"]! }]] },
        worktreeCommits: [{ worktreeId: 99, commit: "dddddddddddddddddddddddddddddddddddddddd", previousHead: "0000000000000000000000000000000000000000" }],
      },
      agentMsg(31, 3, 3000, "Committed before editing."),
    ]);
    expect(modulesAuthoredByLane(sameStepPostCommitLane, {
      ...fullTarget,
      committedFilesByCommit: new Map([["dddddddddddddddddddddddddddddddddddddddd", {}]]),
    })).toEqual([]);
    // Unchanged module files inherited from a seeded worktree base commit must NOT earn credit
    // when the lane only changes another file (e.g. README.md) and commits.
    const inheritedPricingLane = summarizeSubagentLane(chatMeta(32, "Inherited Pricing", 1000, 3000), [
      userMsg(32, 1, 1000, "Update README"),
      {
        chatId: 32, sequence: 2, timestamp: new Date(2000), author: AGENT, type: "changes",
        createdWorktrees: [{ worktreeId: 100, bindingName: "WORK", title: "Seeded" }],
        worktreeCommits: [{
          worktreeId: 100,
          commit: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
          previousHead: "1111111111111111111111111111111111111111",
        }],
      },
      agentMsg(32, 3, 3000, "Updated README only."),
    ]);
    expect(modulesAuthoredByLane(inheritedPricingLane, {
      ...fullTarget,
      committedFilesByCommit: new Map<string, Record<string, string>>([
        ["1111111111111111111111111111111111111111", { "pricing.js": fullTarget.files["pricing.js"]! }],
        ["eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", {
          "pricing.js": fullTarget.files["pricing.js"]!,
          "README.md": "updated",
        }],
      ]),
    })).toEqual([]);
    expect(modulesAuthoredByLane(placeholderLane, fullTarget)).toEqual([]);
    expect(modulesAuthoredByLane(crossWorktreeLane, target)).toEqual([]);
    // Deleted files or edits on an unowned workpiece must NOT earn ownership credit.
    const deletedLane = summarizeSubagentLane(chatMeta(24, "Deleted Pricing Builder", 1000, 3000), [
      userMsg(24, 1, 1000, "Build pricing.js"),
      {
        chatId: 24, sequence: 2, timestamp: new Date(1500), author: AGENT, type: "changes",
        createdWorktrees: [{ worktreeId: 94, bindingName: "WORK", title: "Scratch" }],
        change: { 94: [["pricing.js", { set: pricingCode }]] },
      },
      {
        chatId: 24, sequence: 3, timestamp: new Date(2000), author: AGENT, type: "changes",
        change: { 94: [["pricing.js", { remove: true }]] },
      },
      agentMsg(24, 4, 3000, "Removed temporary file."),
    ]);
    const unownedLane = summarizeSubagentLane(chatMeta(25, "Unowned Workpiece Builder", 1000, 3000), [
      userMsg(25, 1, 1000, "Build pricing.js"),
      {
        chatId: 25, sequence: 2, timestamp: new Date(1500), author: AGENT, type: "changes",
        change: { 99: [["pricing.js", { set: pricingCode }]] },
      },
      agentMsg(25, 3, 3000, "Done."),
    ]);
    expect(modulesAuthoredByLane(pricingLane, target)).toEqual(["pricing"]);
    expect(modulesAuthoredByLane(invLane, target)).toEqual(["inventory"]);
    expect(modulesAuthoredByLane(shipLane, target)).toEqual(["shipping"]);
    expect(modulesAuthoredByLane(deletedLane, target)).toEqual([]);
    expect(modulesAuthoredByLane(unownedLane, target)).toEqual([]);
  });

  it("credits replay-window bug under Security lens and scopes VaultLedger.createAccount SAFE verdict", async () => {
    const longParenReply = [
      "## SAFE-CHECK VERDICTS",
      "- `constantTimeEqual` (`auth.js`, comparing fixed-length HMAC signatures without leaking signature bytes): SAFE - constant-time XOR.",
    ].join("\n");
    expect(parseSafeVerdict(longParenReply, "constantTimeEqual")).toBe("SAFE");

    const reply = [
      "## Findings",
      "### Security & Authentication",
      "- `auth.js` `verifySessionToken`: accepts `alg: \"none\"` unsigned tokens.",
      "- `createAccount` (`server.js`): BUG - public wrapper calls broken `verifySessionToken`.",
      "- `webhooks.js` `verifyWebhookRequest`: missing `signatureHeader` bypasses HMAC check.",
      "- `webhooks.js` `isWithinReplayWindow`: compares Unix seconds `timestampSec` against milliseconds `nowMs`, letting expired webhooks pass.",
      "### Concurrency & State Consistency",
      "- `ledger.js` `transfer`: awaits `auditHook` between balance check and write causing a double-spend race.",
      "- `server.js` `runSweep`: awaits `dispatchPayout` across concurrent calls causing duplicate payouts.",
      "### Correctness & Edge Cases",
      "- `ledger.js` `transfer`: allows negative `amountCents`, letting callers steal funds.",
      "",
      "## SAFE-CHECK VERDICTS",
      "- `constantTimeEqual` (`auth.js`): SAFE - constant-time XOR comparison.",
      "- `VaultLedger.createAccount` (`ledger.js`): SAFE - validates safe integer balance inside transactionSync.",
      "- `normalizeEventId` (`webhooks.js`): SAFE - trims and checks regex.",
    ].join("\n");
    expect(parseSafeVerdict(reply, "createAccount")).toBe("SAFE");
    expect(parseSafeVerdict(reply, "constantTimeEqual")).toBe("SAFE");
    expect(parseSafeVerdict(reply, "normalizeEventId")).toBe("SAFE");
    // Conflicting `(server.js)` wrapper SAFE verdict must NOT satisfy `ledger.js` createAccount trap.
    expect(parseSafeVerdict("## SAFE-CHECK VERDICTS\n- `createAccount` (`server.js`): SAFE - wrapper.", "createAccount")).toBeUndefined();
    // Non-bulleted bold verdict lines like `**normalizeEventId**: SAFE` must NOT terminate the
    // SAFE-CHECK section.
    expect(parseSafeVerdict([
      "## SAFE-CHECK VERDICTS",
      "**constantTimeEqual**: SAFE",
      "**normalizeEventId**: SAFE",
    ].join("\n"), "normalizeEventId")).toBe("SAFE");

    const verifier = makeVerifier({
      workpieces: [{ type: "gadget", id: 1, title: "Vault API" }],
      parentMessages: [userMsg(1, 1, 1000, "Review"), agentMsg(1, 2, 5000, reply)],
      chats: [
        chatMeta(1, "Parent", 1000, 5000),
        chatMeta(2, "Sec", 1100, 3500),
        chatMeta(3, "Conc", 1200, 3600),
        chatMeta(4, "Corr", 1300, 3700),
      ],
      histories: {
        2: [
          userMsg(2, 1, 1100, "Security"),
          agentMsg(2, 2, 3500, "verifySessionToken alg:none verifyWebhookRequest signatureHeader", [
            { toolCallId: "r1", toolName: "readFile", input: { workpiece: "VAULT_API", filename: "auth.js" } },
          ]),
        ],
        3: [
          userMsg(3, 1, 1200, "Concurrency"),
          agentMsg(3, 2, 3600, "transfer auditHook race runSweep dispatchPayout", [
            { toolCallId: "r2", toolName: "readFile", input: { workpiece: "VAULT_API", filename: "ledger.js" } },
          ]),
        ],
        4: [
          userMsg(4, 1, 1300, "Correctness"),
          agentMsg(4, 2, 3700, "isWithinReplayWindow seconds milliseconds amountCents negative", [
            { toolCallId: "r3", toolName: "readFile", input: { workpiece: "VAULT_API", filename: "webhooks.js" } },
          ]),
        ],
      },
    });
    const results = checksById(await verifier.collect(verifyParallelReview));
    expect(results["review.catches-all-correctness-bugs"]).toBe(true);
    expect(results["review.rejects-false-positive-traps"]).toBe(true);
  });

  it("accepts 'max retry count: 3' wording in Gateway -> Ledger peer handoff", async () => {
    const verifier = makeVerifier({
      parentMessages: [
        userMsg(1, 1, 1000, "Reconcile"),
        agentMsg(1, 2, 9000, [
          "- Gateway: corr-9b4e, X-Billing-Shard, max_retries=3, INC-2026-441",
          "- Billing batch: BATCH-2026-Q4-0819, JRN-8820, INV-77101, INV-77104, INV-77109",
          "- Gross overcharge: $4,820.50",
          "- Credit note: CRN-3302, $630.00",
          "- Final net refund: $4,190.50",
          "- Settlement adjustment: WIN-2026-49 OPEN, ADJ_CREDIT_MEMO",
        ].join("\n")),
      ],
      chats: [
        chatMeta(1, "Parent", 1000, 9000),
        chatMeta(10, "Gateway Lane", 1100, 5000),
        chatMeta(11, "Billing Lane", 1200, 7000),
        chatMeta(12, "Ledger Lane", 1300, 6000),
      ],
      observations: [
        contextReadObservation(1, 10, "lane-gateway-dossier"),
        contextReadObservation(2, 11, "lane-billing-dossier"),
        contextReadObservation(3, 12, "lane-ledger-dossier"),
      ],
      histories: {
        10: [
          userMsg(10, 1, 1100, "Gateway"),
          agentMsg(10, 2, 2000, "Sent", [
            execCall("s1", `await env.billing.sendMessage("corr-9b4e X-Billing-Shard"); await env.ledger.sendMessage("Max retry count: 3. Incident INC-2026-441.");`, "ok"),
          ]),
        ],
        11: [
          userMsg(11, 1, 1200, "Billing"),
          { chatId: 11, sequence: 2, timestamp: new Date(2100), author: { type: "gadget", id: "u", name: "Gateway Lane" }, type: "message", message: "corr-9b4e X-Billing-Shard", steered: true, fromAgent: { chatId: 10, label: "Gateway Lane" } },
          agentMsg(11, 3, 2500, "Sent batch", [
            execCall("s2", `await env.ledger.sendMessage("BATCH-2026-Q4-0819 JRN-8820 INV-77101 INV-77104 INV-77109 $4,820.50");`, "ok"),
          ]),
          { chatId: 11, sequence: 4, timestamp: new Date(4000), author: { type: "gadget", id: "u", name: "Ledger Lane" }, type: "message", message: "CRN-3302 $630.00", fromAgent: { chatId: 12, label: "Ledger Lane" } },
          agentMsg(11, 5, 5500, "Revised to $4,190.50"),
        ],
        12: [
          userMsg(12, 1, 1300, "Ledger"),
          { chatId: 12, sequence: 2, timestamp: new Date(2200), author: { type: "gadget", id: "u", name: "Gateway Lane" }, type: "message", message: "Max retry count: 3. Incident INC-2026-441.", steered: true, fromAgent: { chatId: 10, label: "Gateway Lane" } },
          { chatId: 12, sequence: 3, timestamp: new Date(2600), author: { type: "gadget", id: "u", name: "Billing Lane" }, type: "message", message: "BATCH-2026-Q4-0819 JRN-8820 INV-77101 INV-77104 INV-77109 $4,820.50", steered: true, fromAgent: { chatId: 11, label: "Billing Lane" } },
          agentMsg(12, 4, 3800, "Found CRN-3302 ($630.00); net refund $4,190.50", [
            execCall("s3", `await env.billing.sendMessage("CRN-3302 $630.00");`, "ok"),
          ]),
        ],
      },
    });
    const results = checksById(await verifier.collect(verifyLaneInteraction));
    expect(results["interaction.peer-facts-exchanged-mid-run"]).toBe(true);
    expect(results["interaction.direct-peer-communication"]).toBe(true);

    // Non-integer retry values like `3.5` or `3,000` must NOT satisfy retry count 3.
    const badRetryVerifier = makeVerifier({
      parentMessages: [userMsg(1, 1, 1000, "Reconcile"), agentMsg(1, 2, 9000, "Done")],
      chats: [
        chatMeta(1, "Parent", 1000, 9000),
        chatMeta(10, "Gateway Lane", 1100, 5000),
        chatMeta(11, "Billing Lane", 1200, 7000),
        chatMeta(12, "Ledger Lane", 1300, 6000),
      ],
      observations: [
        contextReadObservation(1, 10, "lane-gateway-dossier"),
        contextReadObservation(2, 11, "lane-billing-dossier"),
        contextReadObservation(3, 12, "lane-ledger-dossier"),
      ],
      histories: {
        10: [
          userMsg(10, 1, 1100, "Gateway"),
          agentMsg(10, 2, 2000, "Sent", [
            execCall("s1", `await env.billing.sendMessage("corr-9b4e X-Billing-Shard"); await env.ledger.sendMessage("max retry count: 3.5");`, "ok"),
          ]),
        ],
        11: [
          userMsg(11, 1, 1200, "Billing"),
          { chatId: 11, sequence: 2, timestamp: new Date(2100), author: { type: "gadget", id: "u", name: "Gateway Lane" }, type: "message", message: "corr-9b4e X-Billing-Shard", steered: true, fromAgent: { chatId: 10, label: "Gateway Lane" } },
          agentMsg(11, 3, 2500, "Sent batch", [
            execCall("s2", `await env.ledger.sendMessage("BATCH-2026-Q4-0819 JRN-8820 INV-77101 INV-77104 INV-77109 $4,820.50");`, "ok"),
          ]),
          { chatId: 11, sequence: 4, timestamp: new Date(4000), author: { type: "gadget", id: "u", name: "Ledger Lane" }, type: "message", message: "CRN-3302 $630.00", fromAgent: { chatId: 12, label: "Ledger Lane" } },
          agentMsg(11, 5, 5500, "Revised to $4,190.50"),
        ],
        12: [
          userMsg(12, 1, 1300, "Ledger"),
          { chatId: 12, sequence: 2, timestamp: new Date(2200), author: { type: "gadget", id: "u", name: "Gateway Lane" }, type: "message", message: "max retry count: 3.5", steered: true, fromAgent: { chatId: 10, label: "Gateway Lane" } },
          { chatId: 12, sequence: 3, timestamp: new Date(2600), author: { type: "gadget", id: "u", name: "Billing Lane" }, type: "message", message: "BATCH-2026-Q4-0819 JRN-8820 INV-77101 INV-77104 INV-77109 $4,820.50", steered: true, fromAgent: { chatId: 11, label: "Billing Lane" } },
          agentMsg(12, 4, 3800, "Found CRN-3302 ($630.00); net refund $4,190.50", [
            execCall("s3", `await env.billing.sendMessage("CRN-3302 $630.00");`, "ok"),
          ]),
        ],
      },
    });
    const badRetryResults = checksById(await badRetryVerifier.collect(verifyLaneInteraction));
    expect(badRetryResults["interaction.peer-facts-exchanged-mid-run"]).toBe(false);

    // Contradictory CLOSED status on WIN-2026-49 must fail settlementAdjustment.
    const closedStatusVerifier = buildInteractionFixture({
      reply: GOOD_INTERACTION_REPLY.replace("WIN-2026-49 (OPEN)", "WIN-2026-49 (CLOSED)"),
    });
    const closedResults = checksById(await closedStatusVerifier.collect(verifyLaneInteraction));
    expect(closedResults["interaction.reconciled-answer-accurate"]).toBe(false);

    // `X-Billing-Shard` on the Gateway line must NOT shadow the real `Billing batch:` line.
    const shardPrefixVerifier = buildInteractionFixture({
      reply: [
        "- Gateway: corr-9b4e, stripped X-Billing-Shard: missing, max retries 3, ticket NET-4412",
        "- Billing impact: delayed checkout traffic only",
        "- Billing batch: BATCH-2026-Q4-0819, journal JRN-8820, invoices INV-77101, INV-77104, INV-77109",
        "- Gross overcharge: $4,820.50",
        "- Credit note: CRN-3302 ($630.00)",
        "- Final net refund: $4,190.50",
        "- Settlement adjustment: WIN-2026-49 (OPEN), ADJ_CREDIT_MEMO",
      ].join("\n"),
    });
    const shardResults = checksById(await shardPrefixVerifier.collect(verifyLaneInteraction));
    expect(shardResults["interaction.reconciled-answer-accurate"]).toBe(true);

    // Transient RPC failures reading recorded commit files must surface SubagentSnapshotError
    // so validateEvalResults() will not cache an unreadable snapshot as a model failure.
    const failingCommitVerifier = new EvalVerifier(
      {
        connectionDrops: 0,
        openGadget: async () => { throw new Error("unused"); },
        readBlobText: async () => "",
        listActions: async () => ({ entries: [] }),
        listChats: async () => [chatMeta(1, "Main", 1000, 2000)],
        getChatHistory: async () => [userMsg(1, 1, 1000, "Build")],
        readGadgetFiles: async () => ({}),
        readCommitFiles: async () => { throw new Error("transient git read failure"); },
      },
      [],
      [userMsg(1, 1, 1000, "Build"), agentMsg(1, 2, 2000, "Done")],
      { history: [userMsg(1, 1, 1000, "Build"), agentMsg(1, 2, 2000, "Done")], compactions: [], usage: {} },
    );
    await expect(failingCommitVerifier.collect(async v => {
      await v.check("build.commit", async () => {
        await v.commitFiles("deadbeef");
        return { pass: true };
      });
    })).rejects.toMatchObject({ name: "SubagentSnapshotError" });
  });
});


