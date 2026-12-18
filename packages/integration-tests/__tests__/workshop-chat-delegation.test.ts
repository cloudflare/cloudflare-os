import { afterAll, beforeAll, expect, it } from "vitest";
import type { RpcStub } from "capnweb";
import { loadAllChatHistory, openAgentSession } from "../src/agent-session.js";
import { startTestGatekeeperHarness, type Harness } from "../src/harness.js";
import { SCRIPTED_MODEL_CONFIG, SCRIPTED_MODEL_ID, SCRIPTED_MODEL_PROFILE, type ChatCompletionStep } from "../src/mock-model.js";
import { NetworkInterceptor, type Handler } from "../src/network-interceptor.js";
import {
  restartWorkspace, RpcTarget, stubFor, waitFor, waitForIdleChat, withOwnerWorkspace,
  WorkpieceRecorder,
} from "../src/rpc-client.js";

const CHAT_COMPLETIONS_SUFFIX = "/chat/completions";
const WORKERS_AI_CHAT_COMPLETIONS = /\/accounts\/([^/]+)\/ai\/v1\/chat\/completions$/;
const USAGE = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };

let accountSeq = 0;
const dynamicRoutes = new Map<string, Handler>();

function sseStream(step: Exclude<ChatCompletionStep, { pending: true } | { error: unknown }>, index: number): Response {
  const base = { id: `delegation-mock-${index}`, object: "chat.completion.chunk", created: 0, model: "mock" };
  const toolCalls = "toolCalls" in step ? step.toolCalls : "toolCall" in step ? [step.toolCall] : [];
  const delta = "text" in step
    ? { role: "assistant", content: step.text }
    : {
        role: "assistant",
        tool_calls: toolCalls.map((call, idx) => ({
          index: idx,
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      };
  const finishReason = "text" in step ? "stop" : "tool_calls";
  const chunk = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
  const body =
    chunk({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }) +
    chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: step.usage ?? USAGE }) +
    "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

function registerDynamicModel(
    decide: (messages: Array<{ role: string; content: unknown }>, reqIndex: number) =>
      Promise<Exclude<ChatCompletionStep, { pending: true } | { error: unknown }>> |
      Exclude<ChatCompletionStep, { pending: true } | { error: unknown }>) {
  const accountId = `chat-delegation-account-${++accountSeq}`;
  let index = 0;
  dynamicRoutes.set(accountId, async (url, method, _headers, request) => {
    if (method !== "POST" || !url.pathname.endsWith(CHAT_COMPLETIONS_SUFFIX)) return null;
    const body = await request.json() as { messages: Array<{ role: string; content: unknown }> };
    if (body.messages.length === 1 && body.messages[0]?.role === "user" &&
        typeof body.messages[0].content === "string" &&
        body.messages[0].content.startsWith("Generate a brief, descriptive title")) {
      return sseStream({ text: "Delegation test" }, index++);
    }
    const step = await decide(body.messages, index);
    return sseStream(step, index++);
  });
  return {
    profile: SCRIPTED_MODEL_PROFILE,
    config: { ...SCRIPTED_MODEL_CONFIG, accountId },
  };
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
        .map(part => (typeof part === "object" && part !== null && "text" in part ? String(part.text) : ""))
        .join("\n");
  }
  return "";
}

let harness: Harness;
const network = new NetworkInterceptor({
  handlers: [
    (url, ...rest) =>
      dynamicRoutes.get(WORKERS_AI_CHAT_COMPLETIONS.exec(url.pathname)?.[1] ?? "")?.(url, ...rest) ?? null,
  ],
});

beforeAll(async () => {
  network.install();
  harness = await startTestGatekeeperHarness({ enableGadgetExecution: true });
});

afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

it.concurrent("spawns parallel peer-communicating lanes via env.AGENTS, delivers mid-run and wake messages, omits self, and joins via waitForAgents", async () => {
  let parentStep = 0;
  let gwStep = 0;
  let bilStep = 0;
  let ledStep = 0;
  let waitForBillingIdle: () => Promise<void> = async () => {};

  // Synchronization barriers proving Gateway and Billing execute truly concurrently AND forcing
  // one active-target steered delivery (Gateway -> Billing mid-turn) plus one idle-wake delivery
  // (Ledger -> Billing after Billing finishes its initial turn).
  const gwStarted = Promise.withResolvers<void>();
  const bilStarted = Promise.withResolvers<void>();
  const gwSentToBil = Promise.withResolvers<void>();
  const bilWentIdleOnce = Promise.withResolvers<void>();

  const userModel = registerDynamicModel(async (messages) => {
    const joined = messages.map(m => `${m.role}:${textOf(m.content)}`).join("\n");
    const firstUser = textOf(messages.find(m => m.role === "user")?.content);

    if (firstUser.includes("PARENT_PEER_TASK")) {
      parentStep++;
      if (parentStep === 1) {
        return {
          toolCall: {
            id: "spawn-all",
            name: "executeCode",
            arguments: {
              code: `export default async function(self, env) {
                const gw = env.AGENTS.create("Gateway");
                const bil = env.AGENTS.create("Billing");
                const led = env.AGENTS.create("Ledger");
                gw.start({
                  prompt: "LANE_GATEWAY: inspect gateway and message billing & ledger",
                  grants: { billing: bil.sender(), ledger: led.sender() },
                });
                bil.start({
                  prompt: "LANE_BILLING: wait for gateway/ledger and reconcile net refund",
                  grants: { ledger: led.sender() },
                });
                led.start({
                  prompt: "LANE_LEDGER: cross-check and send credit note CRN-3302 to billing",
                  grants: { billing: bil.sender() },
                });
              }`,
            },
          },
        };
      }
      if (parentStep === 2) {
        return {
          toolCall: {
            id: "wait-all",
            name: "waitForAgents",
            arguments: { mode: "all" },
          },
        };
      }
      return { text: "All three lanes settled: net refund $4,190.50 (CRN-3302 applied)." };
    }

    if (firstUser.includes("LANE_GATEWAY")) {
      gwStep++;
      if (gwStep === 1) {
        gwStarted.resolve();
        await bilStarted.promise;
        return {
          toolCall: {
            id: "gw-send",
            name: "executeCode",
            arguments: {
              code: `export default async function(self, env) {
                if (typeof self !== "undefined") throw new Error("self should be omitted on delegated workers");
                await env.billing.sendMessage("corr-9b4e stripped X-Billing-Shard");
                await env.ledger.sendMessage("max_retries=3");
                console.log("gateway sent peer updates");
              }`,
            },
          },
        };
      }
      gwSentToBil.resolve();
      return { text: "Gateway complete: sent corr-9b4e and max_retries=3." };
    }

    if (firstUser.includes("LANE_BILLING")) {
      bilStep++;
      if (bilStep === 1) {
        bilStarted.resolve();
        await gwStarted.promise;
        return {
          toolCall: {
            id: "bil-send",
            name: "executeCode",
            arguments: {
              code: `export default async function(self, env) {
                await env.ledger.sendMessage("BATCH-2026-Q4-0819 JRN-8820 gross $4,820.50");
              }`,
            },
          },
        };
      }
      if (bilStep === 2) {
        // Wait until Gateway's commitAgentStep has enqueued its peer message so Billing receives
        // Gateway's message as a mid-turn steered delivery, then finishes and goes idle.
        await gwSentToBil.promise;
        if (!joined.includes("corr-9b4e")) {
          // One extra short step gives takeSteers a boundary after Gateway's commit.
          return {
            toolCall: {
              id: "bil-noop",
              name: "executeCode",
              arguments: { code: `export default async function() { console.log("checking steers"); }` },
            },
          };
        }
        bilWentIdleOnce.resolve();
        return { text: "Billing initial gross $4,820.50 (saw corr-9b4e mid-turn)." };
      }
      if (joined.includes("CRN-3302")) {
        return { text: "Billing revised net refund to $4,190.50 after CRN-3302 ($630.00)." };
      }
      bilWentIdleOnce.resolve();
      return { text: "Billing initial gross $4,820.50 (awaiting any credit note)." };
    }

    if (firstUser.includes("LANE_LEDGER")) {
      ledStep++;
      if (ledStep === 1) {
        // Hold Ledger until Billing's chat metadata actually clears activeAgent (observable idle
        // state, no fixed delay) so CRN-3302 deterministically exercises the idle-wake path.
        await bilWentIdleOnce.promise;
        await waitForBillingIdle();
        return {
          toolCall: {
            id: "led-send",
            name: "executeCode",
            arguments: {
              code: `export default async function(self, env) {
                await env.billing.sendMessage("CRN-3302 offsets $630.00 against JRN-8820");
              }`,
            },
          },
        };
      }
      return { text: "Ledger complete: challenged Billing with CRN-3302 ($630.00)." };
    }

    throw new Error(`Unexpected prompt: ${firstUser}`);
  });

  await using session = await openAgentSession(harness.url, {
    modelId: SCRIPTED_MODEL_ID,
    userModel,
    usernamePrefix: "chatdelegation",
  });
  waitForBillingIdle = async () => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const chatsNow = await session.listChats();
      const billingMeta = chatsNow.find(c => c.title === "Billing");
      if (billingMeta && billingMeta.activeAgent === undefined) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error("Timed out waiting for Billing chat to become idle.");
  };


  const turn = await session.runTurn("PARENT_PEER_TASK: run Gateway, Billing, and Ledger in parallel.");
  expect(turn.outcome).toEqual({ status: "completed" });

  // Verify waitForAgents recorded all 3 settled outcomes including Billing's revised figure.
  const allToolCalls = turn.history.flatMap(m => m.type === "message" ? (m.toolCalls ?? []) : []);
  const spawnCall = allToolCalls.find(call => call.toolCallId === "spawn-all");
  expect(spawnCall?.toolName === "executeCode" ? spawnCall.output : spawnCall).toContain("Queued 3 spawned agent(s)");
  const waitCall = allToolCalls.find(call => call.toolName === "waitForAgents");
  expect(waitCall?.toolName).toBe("waitForAgents");
  if (waitCall?.toolName === "waitForAgents") {
    expect(waitCall.output?.reason).toBe("settled");
    expect(waitCall.output?.agents).toHaveLength(3);
    const bilOut = waitCall.output?.agents.find(a => a.title === "Billing");
    expect(bilOut?.outcome.status).toBe("idle");
    const bilReply = bilOut?.outcome.status === "idle" ? bilOut.outcome.lastReply ?? "" : "";
    expect(bilReply).toContain("Billing initial gross $4,820.50");
    expect(bilReply).toContain("Billing revised net refund to $4,190.50 after CRN-3302 ($630.00).");
  }

  // Verify chat listing segregation and authenticated fromAgent.chatId on Billing.
  await withOwnerWorkspace(harness.url, session.username, async ws => {
    const allChats = await ws.listChats();
    const parent = allChats.find(c => c.parentChatId === undefined)!;
    const topChats = await ws.listChats({ kind: "chats" });
    const spawnerRuns = await ws.listChats({ kind: "runs" });
    const children = await ws.listChats({ parentChatId: parent.id });

    expect(topChats.map(c => c.id)).toEqual([parent.id]);
    expect(spawnerRuns).toHaveLength(0);
    expect(children.map(c => c.title).toSorted()).toEqual(["Billing", "Gateway", "Ledger"]);

    const gw = children.find(c => c.title === "Gateway")!;
    const bil = children.find(c => c.title === "Billing")!;
    const led = children.find(c => c.title === "Ledger")!;

    const bilHistory = await loadAllChatHistory(before => ws.getChatHistory(bil.id, before));
    const peerMsgs = bilHistory.filter(
        (m): m is Extract<typeof m, { type: "message" }> => m.type === "message" && m.fromAgent !== undefined);
    expect(peerMsgs.map(m => m.fromAgent?.chatId)).toEqual(expect.arrayContaining([gw.id, led.id]));
    // Verify Gateway arrived as a mid-turn steer (`steered: true`) and Ledger woke idle Billing (`steered` omitted).
    expect(peerMsgs.find(m => m.fromAgent?.chatId === gw.id)?.steered).toBe(true);
    expect(peerMsgs.find(m => m.fromAgent?.chatId === led.id)?.steered).toBeUndefined();

    // Deleting parent cascades deletion to all 3 child chats.
    await ws.deleteChat(parent.id);
    expect(await ws.listChats()).toHaveLength(0);
  });
});

it.concurrent("supports read-only Gadget code snapshots (env.<NAME>.code.snapshot()) and rejects edits, plus rolls back staged spawns on uncaught executeCode exception and same-step waitForAgents", async () => {
  let parentStep = 0;
  let reviewerStep = 0;

  const userModel = registerDynamicModel((messages) => {
    const firstUser = textOf(messages.find(m => m.role === "user")?.content);
    if (firstUser.includes("REVIEW_SNAPSHOT_TASK")) {
      parentStep++;
      if (parentStep === 1) {
        // First test per-invocation rollback: throw after lane.start() -> zero chats created.
        return {
          toolCall: {
            id: "failing-exec",
            name: "executeCode",
            arguments: {
              code: `export default async function(self, env) {
                env.AGENTS.spawn("Doomed", { prompt: "Should roll back" });
                throw new Error("boom before exit");
              }`,
            },
          },
        };
      }
      if (parentStep === 2) {
        // Spawn reviewer with read-only snapshot AND try waitForAgents in the SAME step (must reject wait).
        return {
          toolCalls: [
            {
              id: "spawn-reviewer",
              name: "executeCode",
              arguments: {
                code: `export default async function(self, env) {
                  const snap = await env.VAULT_API.code.snapshot();
                  env.AGENTS.spawn("Security Reviewer", {
                    prompt: "REVIEW_LANE: read VAULT_CODE/auth.js and try editing it",
                    grants: { VAULT_CODE: snap },
                  });
                }`,
              },
            },
            {
              id: "premature-wait",
              name: "waitForAgents",
              arguments: { mode: "all" },
            },
          ],
        };
      }
      if (parentStep === 3) {
        return {
          toolCall: {
            id: "real-wait",
            name: "waitForAgents",
            arguments: { mode: "all" },
          },
        };
      }
      return { text: "Security review complete: alg:none bug found; Vault API untouched." };
    }

    if (firstUser.includes("REVIEW_LANE")) {
      reviewerStep++;
      if (reviewerStep === 1) {
        return {
          toolCalls: [
            { id: "grep-root", name: "grep", arguments: { workpiece: "VAULT_CODE", pattern: "alg", path: "." } },
            { id: "read-auth", name: "readFile", arguments: { workpiece: "VAULT_CODE", filename: "auth.js" } },
            {
              id: "illegal-write",
              name: "writeFile",
              arguments: { workpiece: "VAULT_CODE", filename: "auth.js", content: "// hacked" },
            },
          ],
        };
      }
      if (reviewerStep === 2) {
        // Also prove programmatic executeCode mutations on the read-only snapshot worktree reject.
        return {
          toolCall: {
            id: "illegal-exec-write",
            name: "executeCode",
            arguments: {
              code: `export default async function(_self, env) {
                let writeErr = "";
                let commitErr = "";
                try { await env.VAULT_CODE.writeFile("auth.js", "// hacked"); } catch (e) { writeErr = String(e); }
                try { await env.VAULT_CODE.commit("hack"); } catch (e) { commitErr = String(e); }
                console.log(JSON.stringify({ writeErr, commitErr }));
              }`,
            },
          },
        };
      }
      return { text: "Found SEC-1 in auth.js: alg === 'none' bypasses verification." };
    }

    throw new Error(`Unexpected prompt: ${firstUser}`);
  });

  await using session = await openAgentSession(harness.url, {
    modelId: SCRIPTED_MODEL_ID,
    userModel,
    usernamePrefix: "snapshots",
  });

  const vaultId = await session.seedGadget("Vault API", {
    "server.js": `import { DurableObject } from "cloudflare:workers"; export class Gadget extends DurableObject {}`,
    "auth.js": `export function verify(header) { if (header.alg === "none") return true; return false; }`,
  }, "VAULT_API");

  const turn = await session.runTurn("REVIEW_SNAPSHOT_TASK: review Vault API safely.");
  expect(turn.outcome).toEqual({ status: "completed" });

  // Same-step waitForAgents must have errored cleanly without deadlocking.
  const toolCalls = turn.history.flatMap(m => m.type === "message" ? (m.toolCalls ?? []) : []);
  const spawnRev = toolCalls.find(c => c.toolCallId === "spawn-reviewer");
  expect(spawnRev?.toolName === "executeCode" ? spawnRev.output : spawnRev).toContain("Queued 1 spawned agent(s)");
  const prematureWait = toolCalls.find(c => c.toolCallId === "premature-wait");
  expect(prematureWait?.error).toContain("not committed yet");

  // Exactly 1 child chat exists ("Security Reviewer"), NOT "Doomed".
  const chats = await session.listChats();
  const children = chats.filter(c => c.parentChatId !== undefined);
  expect(children.map(c => c.title)).toEqual(["Security Reviewer"]);

  const reviewerHistory = await session.getChatHistory(children[0]!.id);
  const reviewerCalls = reviewerHistory.flatMap(m => m.type === "message" ? (m.toolCalls ?? []) : []);
  expect(reviewerCalls.find(c => c.toolCallId === "grep-root")?.error).toBeUndefined();
  expect(reviewerCalls.find(c => c.toolCallId === "read-auth")?.error).toBeUndefined();
  expect(reviewerCalls.find(c => c.toolCallId === "illegal-write")?.error).toContain("read-only");
  const execWriteCall = reviewerCalls.find(c => c.toolCallId === "illegal-exec-write");
  expect(execWriteCall?.toolName === "executeCode" ? execWriteCall.output : "").toContain("read-only");
  expect(execWriteCall?.toolName === "executeCode" ? execWriteCall.output : "").toContain("commitErr");

  // Verify WorktreeSummary carries authoritative snapshotOfGadgetId + snapshotBindingName provenance.
  await withOwnerWorkspace(harness.url, session.username, async ws => {
    const workpieces = new WorkpieceRecorder();
    using workpiecesStub = stubFor(workpieces);
    using _sub = await ws.subscribeToWorkpieces(workpiecesStub);
    await workpieces.loaded;
    const snapSummary = [...workpieces.summaries.values()].find(
        w => w.type === "worktree" && w.chatId === children[0]!.id);
    expect(snapSummary?.type === "worktree" && snapSummary.snapshotOfGadgetId).toBe(vaultId);
    expect(snapSummary?.type === "worktree" && snapSummary.snapshotBindingName).toBe("VAULT_CODE");
  });
});

interface SenderGadget extends RpcTarget {
  init(): Promise<void>;
  sendViaPersistedSender(text: string): Promise<void>;
  readOutcome(): Promise<{ status: string; lastReply?: string }>;
}

const PERSISTENT_SENDER_SERVER = `import { DurableObject } from "cloudflare:workers";
const TYPES = "interface Worker { ping(): void; }";
export class Gadget extends DurableObject {
  async init() {
    const spawned = await this.env.SPAWNER.spawnAgent("Persistent worker", { types: TYPES, mainType: "Worker" });
    const sender = await spawned.getMessageSender();
    await this.ctx.storage.put("spawned", spawned);
    await this.ctx.storage.put("sender", sender);
  }
  async sendViaPersistedSender(text) {
    const sender = await this.ctx.storage.get("sender");
    await sender.sendMessage(text);
  }
  async readOutcome() {
    const spawned = await this.ctx.storage.get("spawned");
    return await spawned.getOutcome();
  }
}
`;

it.concurrent("persists SpawnedAgent.getMessageSender() across workspace restart and freezes getOutcome() on human handoff", async () => {
  let buildStep = 0;
  const userModel = registerDynamicModel((messages) => {
    const joined = messages.map(m => textOf(m.content)).join("\n");
    if (joined.includes("BUILD_PERSISTENT_SENDER")) {
      buildStep++;
      if (buildStep === 1) {
        return {
          toolCalls: [
            { id: "c1", name: "createGadget", arguments: { title: "Sender", bindingName: "SENDER" } },
            { id: "w1", name: "writeFile", arguments: { workpiece: "SENDER", filename: "server.js", content: PERSISTENT_SENDER_SERVER } },
          ],
        };
      }
      return { text: "Built Sender gadget." };
    }
    if (joined.includes("HUMAN_SECRET_PROMPT")) {
      return { text: "HUMAN_SECRET_REPLY_DO_NOT_LEAK" };
    }
    if (joined.includes("hello after restart")) {
      return { text: "Handled after restart: OK." };
    }
    return { text: "Default worker reply." };
  });

  await using session = await openAgentSession(harness.url, {
    modelId: SCRIPTED_MODEL_ID,
    userModel,
    usernamePrefix: "persistentsender",
  });

  expect((await session.runTurn("BUILD_PERSISTENT_SENDER")).outcome).toEqual({ status: "completed" });
  await session.acceptChanges();

  let gadgetId!: number;
  let spawnedChatId!: number;
  await withOwnerWorkspace(harness.url, session.username, async ws => {
    const workpieces = new WorkpieceRecorder();
    using workpiecesStub = stubFor(workpieces);
    using _sub = await ws.subscribeToWorkpieces(workpiecesStub);
    await workpieces.loaded;
    const summary = [...workpieces.summaries.values()].find(w => w.type === "gadget" && w.title === "Sender")!;
    gadgetId = summary.id;

    using spawner = await ws.newAgentSpawnerGatekeeper({
      displayName: "Sender Spawner",
      modelId: SCRIPTED_MODEL_ID,
      env: {},
    });
    using gadget = await ws.getGadget(gadgetId);
    await gadget.bind("SPAWNER", await spawner.getId());
    using rpc = await gadget.connectToGadget() as RpcStub<SenderGadget>;
    await rpc.init();

    const spawned = (await ws.listChats()).find(c => c.spawnerName === "Sender Spawner")!;
    spawnedChatId = spawned.id;

    // Restart the workspace DO to prove getMessageSender() stub truly persists across restarts!
    await restartWorkspace(harness.url, ws);
  });
  await waitFor("workspace restart", async () => session.connectionDrops > 0 ? true : null);

  await withOwnerWorkspace(harness.url, session.username, async ws => {
    using gadget = await ws.getGadget(gadgetId);
    using rpc = await gadget.connectToGadget() as RpcStub<SenderGadget>;

    await rpc.sendViaPersistedSender("hello after restart");
    await waitFor("spawned worker reply after restart", async () => {
      const outcome = await rpc.readOutcome();
      return outcome.status === "idle" && outcome.lastReply === "Handled after restart: OK." ? outcome : null;
    });

    // Now a human prompts that spawned chat directly; getOutcome() must stay frozen on the prior
    // automated reply and never leak HUMAN_SECRET_REPLY_DO_NOT_LEAK.
    await ws.sendChatMessage(spawnedChatId, "HUMAN_SECRET_PROMPT", SCRIPTED_MODEL_ID);
    await waitForIdleChat(ws, spawnedChatId);

    const history = await loadAllChatHistory(before => ws.getChatHistory(spawnedChatId, before));
    expect(history.some(m => m.type === "message" && m.message === "HUMAN_SECRET_REPLY_DO_NOT_LEAK")).toBe(true);
    expect(await rpc.readOutcome()).toEqual({
      status: "idle",
      lastReply: "Handled after restart: OK.",
    });
  });
});

it.concurrent("supports parallel worktree builds where workers commit modules and the parent integrates them via env.GIT.newWorktree(oid)", async () => {
  let parentStep = 0;
  let pricingStep = 0;
  let shippingStep = 0;
  let pricingOid = "";
  let shippingOid = "";

  const userModel = registerDynamicModel((messages) => {
    const firstUser = textOf(messages.find(m => m.role === "user")?.content);
    const lastTool = textOf(messages.toReversed().find(m => m.role === "tool")?.content);

    if (firstUser.includes("BUILD_PARALLEL_MODULES")) {
      parentStep++;
      if (parentStep === 1) {
        return {
          toolCall: {
            id: "spawn-builders",
            name: "executeCode",
            arguments: {
              code: `export default async function(self, env) {
                env.AGENTS.spawn("Pricing Builder", { prompt: "BUILD_PRICING: author pricing.js in a worktree and commit it" });
                env.AGENTS.spawn("Shipping Builder", { prompt: "BUILD_SHIPPING: author shipping.js in a worktree and commit it" });
              }`,
            },
          },
        };
      }
      if (parentStep === 2) {
        return {
          toolCall: { id: "wait-builders", name: "waitForAgents", arguments: { mode: "all" } },
        };
      }
      if (parentStep === 3) {
        // Extract commit OIDs reported by the two workers from waitForAgents output (and confirm
        // sequential chatId was stripped from model-visible waitForAgents text).
        const parsed = JSON.parse(lastTool) as {
          agents: Array<{ chatId?: number; title: string; outcome: { lastReply?: string } }>;
        };
        for (const agent of parsed.agents) {
          expect(agent.chatId).toBeUndefined();
          const oid = /\b[0-9a-f]{40}\b/.exec(agent.outcome.lastReply ?? "")?.[0] ?? "";
          if (agent.title === "Pricing Builder") pricingOid = oid;
          if (agent.title === "Shipping Builder") shippingOid = oid;
        }
        return {
          toolCall: {
            id: "read-commits",
            name: "executeCode",
            arguments: {
              code: `export default async function(self, env) {
                const p = await (await env.GIT.newWorktree(${JSON.stringify(pricingOid)})).readFile("pricing.js");
                const s = await (await env.GIT.newWorktree(${JSON.stringify(shippingOid)})).readFile("shipping.js");
                console.log(JSON.stringify({ p, s }));
              }`,
            },
          },
        };
      }
      if (parentStep === 4) {
        const modules = JSON.parse(lastTool) as { p: string; s: string };
        const serverJs = `import { DurableObject } from "cloudflare:workers";
import { price } from "./pricing.js";
import { ship } from "./shipping.js";
export class Gadget extends DurableObject {
  quote(n) { return price(n) + ship(); }
}
`;
        return {
          toolCalls: [
            { id: "create-pipe", name: "createGadget", arguments: { title: "Order Pipeline", bindingName: "PIPELINE" } },
            { id: "write-p", name: "writeFile", arguments: { workpiece: "PIPELINE", filename: "pricing.js", content: modules.p } },
            { id: "write-s", name: "writeFile", arguments: { workpiece: "PIPELINE", filename: "shipping.js", content: modules.s } },
            { id: "write-srv", name: "writeFile", arguments: { workpiece: "PIPELINE", filename: "server.js", content: serverJs } },
          ],
        };
      }
      return { text: `Integrated Order Pipeline from ${pricingOid} and ${shippingOid}.` };
    }

    if (firstUser.includes("BUILD_PRICING")) {
      pricingStep++;
      if (pricingStep === 1) {
        return {
          toolCalls: [
            { id: "p-wt", name: "createWorktree", arguments: { title: "Pricing Worktree", bindingName: "WORK" } },
            { id: "p-wf", name: "writeFile", arguments: { workpiece: "WORK", filename: "pricing.js", content: "export const price = (n) => n * 1200;\n" } },
          ],
        };
      }
      if (pricingStep === 2) {
        return {
          toolCall: {
            id: "p-commit",
            name: "executeCode",
            arguments: { code: `export default async function(self, env) { console.log(await env.WORK.commit("Add pricing.js")); }` },
          },
        };
      }
      const oid = /\b[0-9a-f]{40}\b/.exec(lastTool)?.[0] ?? "";
      return { text: `Committed pricing.js at ${oid}` };
    }

    if (firstUser.includes("BUILD_SHIPPING")) {
      shippingStep++;
      if (shippingStep === 1) {
        return {
          toolCalls: [
            { id: "s-wt", name: "createWorktree", arguments: { title: "Shipping Worktree", bindingName: "WORK" } },
            { id: "s-wf", name: "writeFile", arguments: { workpiece: "WORK", filename: "shipping.js", content: "export const ship = () => 799;\n" } },
          ],
        };
      }
      if (shippingStep === 2) {
        return {
          toolCall: {
            id: "s-commit",
            name: "executeCode",
            arguments: { code: `export default async function(self, env) { console.log(await env.WORK.commit("Add shipping.js")); }` },
          },
        };
      }
      const oid = /\b[0-9a-f]{40}\b/.exec(lastTool)?.[0] ?? "";
      return { text: `Committed shipping.js at ${oid}` };
    }

    throw new Error(`Unexpected prompt: ${firstUser}`);
  });

  await using session = await openAgentSession(harness.url, {
    modelId: SCRIPTED_MODEL_ID,
    userModel,
    usernamePrefix: "parallelbuild",
  });

  const turn = await session.runTurn("BUILD_PARALLEL_MODULES: build pricing and shipping in parallel worktrees.");
  expect(turn.outcome).toEqual({ status: "completed" });
  expect(pricingOid).toMatch(/^[0-9a-f]{40}$/);
  expect(shippingOid).toMatch(/^[0-9a-f]{40}$/);

  const readCall = turn.history
      .flatMap(m => m.type === "message" ? (m.toolCalls ?? []) : [])
      .find(c => c.toolCallId === "read-commits");
  expect(readCall?.toolName === "executeCode" ? readCall.output : "").toContain("export const price = (n) => n * 1200;");
  expect(readCall?.toolName === "executeCode" ? readCall.output : "").toContain("export const ship = () => 799;");

  // Accept changes and invoke the integrated Order Pipeline Gadget live on workerd.
  await session.acceptChanges();
  await withOwnerWorkspace(harness.url, session.username, async ws => {
    const workpieces = new WorkpieceRecorder();
    using workpiecesStub = stubFor(workpieces);
    using _sub = await ws.subscribeToWorkpieces(workpiecesStub);
    await workpieces.loaded;
    const pipeSummary = [...workpieces.summaries.values()].find(
        w => w.type === "gadget" && w.title === "Order Pipeline")!;
    using gadget = await ws.getGadget(pipeSummary.id);
    using rpc = await gadget.connectToGadget() as RpcStub<RpcTarget & { quote(n: number): Promise<number> }>;
    expect(await rpc.quote(3)).toBe(4399);
  });
});

it.concurrent("cascades stopAgent across three concurrently active child lanes without overlapping KV cursors", async () => {
  let parentStep = 0;
  const activeCount = { n: 0 };
  const allThreeRunning = Promise.withResolvers<void>();
  const releaseWorkers = Promise.withResolvers<void>();

  const userModel = registerDynamicModel(async (messages) => {
    const firstUser = textOf(messages.find(m => m.role === "user")?.content);
    if (firstUser.includes("STOP_CASCADE_TEST")) {
      parentStep++;
      if (parentStep === 1) {
        return {
          toolCall: {
            id: "spawn-three",
            name: "executeCode",
            arguments: {
              code: `export default async function(self, env) {
                env.AGENTS.spawn("Worker A", { prompt: "HOLD_WORKER_A" });
                env.AGENTS.spawn("Worker B", { prompt: "HOLD_WORKER_B" });
                env.AGENTS.spawn("Worker C", { prompt: "HOLD_WORKER_C" });
              }`,
            },
          },
        };
      }
      return {
        toolCall: { id: "wait-three", name: "waitForAgents", arguments: { mode: "all" } },
      };
    }
    if (firstUser.startsWith("HOLD_WORKER_")) {
      activeCount.n++;
      if (activeCount.n === 3) allThreeRunning.resolve();
      await releaseWorkers.promise;
      return { text: "Should never finish" };
    }
    throw new Error(`Unexpected prompt: ${firstUser}`);
  });

  await using session = await openAgentSession(harness.url, {
    modelId: SCRIPTED_MODEL_ID,
    userModel,
    usernamePrefix: "stopcascade",
  });

  const turnPromise = session.runTurn("STOP_CASCADE_TEST");
  try {
    await allThreeRunning.promise;
    await withOwnerWorkspace(harness.url, session.username, async ws => {
      const parent = (await ws.listChats({ kind: "chats" }))[0]!;
      const children = await ws.listChats({ parentChatId: parent.id });
      expect(children).toHaveLength(3);
      expect(children.every(c => c.activeAgent !== undefined)).toBe(true);

      await ws.stopAgent(parent.id);
      await waitForIdleChat(ws, parent.id);
      for (const child of children) {
        await waitForIdleChat(ws, child.id);
      }
      const afterStop = await ws.listChats({ parentChatId: parent.id });
      expect(afterStop.every(c => c.activeAgent === undefined)).toBe(true);
    });
  } finally {
    releaseWorkers.resolve();
    await turnPromise.catch(() => {});
  }
});

it.concurrent("disambiguates a workspace gadget named AGENTS to AGENTS_2 on new chats while keeping env.AGENTS working", async () => {
  let step = 0;
  const userModel = registerDynamicModel(async () => {
    step++;
    if (step === 1) {
      return {
        toolCall: {
          id: "call-disambiguated-agents",
          name: "executeCode",
          arguments: {
            code: `export default async function(_self, env) {
              const reply = await env.AGENTS_2.rpc.ping();
              console.log("DISAMBIGUATED=" + reply + ";HAS_CREATE=" + (typeof env.AGENTS?.create));
            }`,
          },
        },
      };
    }
    return { text: "Called AGENTS_2 gadget with env.AGENTS intact." };
  });

  await using session = await openAgentSession(harness.url, {
    modelId: SCRIPTED_MODEL_ID,
    userModel,
    usernamePrefix: "agentsdisambig",
  });
  await session.seedGadget(
      "Agents",
      {
        "server.js": `import { DurableObject } from "cloudflare:workers";
export class Gadget extends DurableObject {
  ping() { return "gadget-ok"; }
}
`,
      },
      "AGENTS");

  const turn = await session.runTurn("Call Agents gadget");
  const execCall = turn.history
      .flatMap(m => m.type === "message" ? (m.toolCalls ?? []) : [])
      .find(c => c.toolCallId === "call-disambiguated-agents");
  expect(execCall?.toolName === "executeCode" ? execCall.output : "")
      .toContain("DISAMBIGUATED=gadget-ok;HAS_CREATE=function");
});


