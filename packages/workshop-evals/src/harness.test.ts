import { afterEach, expect, it, vi } from "vitest";
import type {
  AgentTurnOutcome, AgentTurnResult, WorkshopAgentSession,
} from "@gadgets/integration-tests/agent-session";
import type { AiChatMessage, WorkpieceSummary } from "@gadgets/workshop-shared/api";
import { getHarnessRunFromError } from "vitest-evals";
import { EVAL_VERIFICATION_BUDGET_MS } from "./budgets.js";
import { createWorkshopHarness } from "./harness.js";
import { hasInfrastructureFailure, parseResults } from "./results.js";
import { openLocalEvalTarget, type LocalEvalTarget, type LocalModelAccess } from "./target.js";
import type { EvalTask } from "./task.js";

const fakes = vi.hoisted(() => {
  let phaseDelayMs = 0;
  const outcome: AgentTurnOutcome = { status: "completed" };
  const workpieces: WorkpieceSummary[] = [{ id: 1, type: "gadget", title: "Gadget" }];
  const history: AiChatMessage[] = [{
    chatId: 1,
    sequence: 1,
    timestamp: new Date(),
    author: { type: "agent", id: "agent", name: "agent" },
    type: "message",
    message: "done",
  }, {
    chatId: 1,
    sequence: 2,
    timestamp: new Date(),
    author: { type: "agent", id: "agent", name: "agent" },
    type: "changes",
  }];
  const result: AgentTurnResult = { outcome, history, compactions: [], workpieces, usage: {} };
  const session: WorkshopAgentSession = {
    username: "agent",
    connectionDrops: 0,
    runTurn: async () => result,
    approveActionsAndWait: async () => result,
    approveWebFetchRequestsAndWait: async () => result,
    denyWebFetchRequest: async () => { throw new Error("denyWebFetchRequest is not used by this test"); },
    listActions: async () => ({ entries: [] }),
    listChats: async () => [],
    getChatHistory: async () => [],
    settleChat: async () => {},
    waitForChatCostAccounting: async () => ({ metadata: undefined, settled: true }),
    refreshTurnSnapshot: async (startSeq, _timeoutMs, observedOutcome = { status: "completed" }) => {
      const latest = await session.getChatHistory(1);
      const effectiveHistory = latest.length > 0 ? latest : history;
      const err = effectiveHistory.filter(m => m.sequence > startSeq).find(m => m.type === "error");
      const nextOutcome = err !== undefined && observedOutcome.status !== "timedOut"
        ? { status: "error" as const, message: err.message }
        : observedOutcome;
      return {
        outcome: nextOutcome,
        history: effectiveHistory,
        compactions: [],
        workpieces,
        usage: result.usage,
      };
    },
    seedGadget: vi.fn(async () => 1),
    readGadgetFiles: async () => ({}),
    readCommitFiles: async () => ({}),
    connectedAccount: () => { throw new Error("connectedAccount is not used by this test"); },
    connect: async () => { throw new Error("connect is not used by this test"); },
    enableAmbientGatekeeper: async () => {
      throw new Error("enableAmbientGatekeeper is not used by this test");
    },
    openGatekeeperApp: async () => { throw new Error("openGatekeeperApp is not used by this test"); },
    openGadget: async () => { throw new Error("openGadget is not used by this test"); },
    readBlobText: async () => { throw new Error("readBlobText is not used by this test"); },
    acceptChanges: vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, phaseDelayMs));
    }),
    revertChanges: async () => { throw new Error("revertChanges is not used by this test"); },
    close: async () => {},
    [Symbol.asyncDispose]: async () => {},
  };
  const target: LocalEvalTarget = {
    session,
    [Symbol.asyncDispose]: async () => {},
  };
  return { target, setPhaseDelay: (ms: number) => { phaseDelayMs = ms; } };
});

vi.mock("./target.js", () => ({
  openLocalEvalTarget: vi.fn(() => Promise.resolve(fakes.target)),
}));

const ACCESS: LocalModelAccess = {
  kind: "direct",
  accountId: "account",
  apiToken: "token",
};
const IDENTITY = { gitCommit: "a".repeat(40), taskVersion: "v1" };
const MODEL = "@cf/zai-org/glm-5.2";

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("shares one deadline across verification, acceptance, and post-accept checks", async () => {
  vi.useFakeTimers();
  const phaseDelay = Math.floor(EVAL_VERIFICATION_BUDGET_MS * 0.4);
  fakes.setPhaseDelay(phaseDelay);
  const task: EvalTask = {
    id: "deadline",
    turns: [{
      prompt: "Build it",
      verify: async () => {
        await new Promise(resolve => setTimeout(resolve, phaseDelay));
      },
      verifyAfterAccept: async () => {
        await new Promise(resolve => setTimeout(resolve, phaseDelay));
      },
    }],
  };
  const harness = createWorkshopHarness(task, ACCESS, IDENTITY);
  const running = harness.run({ model: MODEL, trial: 1 }, {
    signal: undefined,
    artifacts: {},
    setArtifact: () => {},
  });
  const failure = expect(running)
    .rejects.toThrow("Post-accept verification exceeded its time budget");

  await vi.advanceTimersByTimeAsync(EVAL_VERIFICATION_BUDGET_MS + 1);
  await failure;
});

it("does not accept changes after a failed verification", async () => {
  fakes.setPhaseDelay(0);
  const task: EvalTask = {
    id: "failed-check",
    turns: [{
      prompt: "Build it",
      verify: async verifier => {
        await verifier.check("failed", () => Promise.resolve({ pass: false }));
      },
      verifyAfterAccept: async () => {},
    }],
  };
  const harness = createWorkshopHarness(task, ACCESS, IDENTITY);

  const result = await harness.run({ model: MODEL, trial: 1 }, {
    signal: undefined,
    artifacts: {},
    setArtifact: () => {},
  });

  expect(result.output.success).toBe(false);
  expect(fakes.target.session.acceptChanges).not.toHaveBeenCalled();
});

it("seeds turn.gadgets before running the turn", async () => {
  fakes.setPhaseDelay(0);
  const callOrder: string[] = [];
  const originalRunTurn = fakes.target.session.runTurn;
  fakes.target.session.seedGadget = vi.fn(async title => {
    callOrder.push(`seed:${title}`);
    return 7;
  });
  fakes.target.session.runTurn = vi.fn(async (prompt, options) => {
    callOrder.push(`turn:${prompt}`);
    return originalRunTurn(prompt, options);
  });
  try {
    const task: EvalTask = {
      id: "seed-gadget",
      turns: [{
        gadgets: [{
          title: "Vault API",
          bindingName: "VAULT_API",
          files: { "server.js": "export default class {}" },
        }],
        prompt: "Review Vault API",
        verify: async verifier => {
          await verifier.check("ok", async () => ({ pass: true }));
        },
      }],
    };
    const harness = createWorkshopHarness(task, ACCESS, IDENTITY);
    const result = await harness.run({ model: MODEL, trial: 1 }, {
      signal: undefined,
      artifacts: {},
      setArtifact: () => {},
    });
    expect(result.output.success).toBe(true);
    expect(fakes.target.session.seedGadget).toHaveBeenCalledWith(
        "Vault API", { "server.js": "export default class {}" }, "VAULT_API");
    expect(callOrder).toEqual(["seed:Vault API", "turn:Review Vault API"]);
  } finally {
    fakes.target.session.runTurn = originalRunTurn;
  }
});

it("rolls child subagent chat metrics, usage, errors, and transcripts into the trial report", async () => {
  fakes.setPhaseDelay(0);
  const originalRunTurn = fakes.target.session.runTurn;
  const originalListChats = fakes.target.session.listChats;
  const originalGetChatHistory = fakes.target.session.getChatHistory;
  const parentResult: AgentTurnResult = {
    outcome: { status: "completed" },
    history: [{
      chatId: 1,
      sequence: 1,
      timestamp: new Date("2026-12-01T10:00:00Z"),
      author: { type: "agent", id: "agent", name: "agent" },
      type: "message",
      message: "Synthesized.",
    }],
    compactions: [],
    workpieces: [],
    usage: {
      observedCumulativeChatCostUsd: 0.01,
      cumulativePromptTokens: 1000,
      cumulativeCacheReadTokens: 800,
      cumulativeCacheWriteTokens: 100,
    },
  };
  const childHistory: AiChatMessage[] = [
    {
      chatId: 2,
      sequence: 1,
      timestamp: new Date("2026-12-01T10:00:01Z"),
      author: { type: "user", id: "u", name: "u" },
      type: "message",
      message: "Check auth-edge.",
    },
    {
      chatId: 2,
      sequence: 2,
      timestamp: new Date("2026-12-01T10:00:02Z"),
      author: { type: "agent", id: "agent", name: "agent" },
      type: "message",
      message: "auth-edge failed on lib-retry@4.2.1.",
      toolCalls: [
        { toolCallId: "c1", toolName: "executeCode", input: { code: "ok()" }, output: "done" },
        { toolCallId: "c2", toolName: "executeCode", input: { code: "bad()" }, error: "boom" },
      ],
    },
    {
      chatId: 2,
      sequence: 3,
      timestamp: new Date("2026-12-01T10:00:03Z"),
      author: { type: "agent", id: "agent", name: "agent" },
      type: "error",
      message: "child warning error",
    },
  ];
  fakes.target.session.runTurn = vi.fn(async () => parentResult);
  fakes.target.session.listChats = vi.fn(async () => [
    {
      id: 1,
      title: "Parent",
      started: new Date("2026-12-01T10:00:00Z"),
      lastActive: new Date("2026-12-01T10:00:05Z"),
      mode: "auto" as const,
      totalCost: 0.01,
      promptTokens: 1000,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
    },
    {
      id: 2,
      title: "Scout auth-edge",
      started: new Date("2026-12-01T10:00:01Z"),
      lastActive: new Date("2026-12-01T10:00:03Z"),
      mode: "auto" as const,
      totalCost: 0.025,
      promptTokens: 2500,
      cacheReadTokens: 1500,
      cacheWriteTokens: 250,
    },
  ]);
  fakes.target.session.getChatHistory = vi.fn(async id => (id === 2 ? childHistory : []));
  try {
    const task: EvalTask = {
      id: "subagent-metrics",
      turns: [{
        prompt: "Delegate",
        verify: async verifier => {
          await verifier.check("ok", async () => ({ pass: true }));
        },
      }],
    };
    const harness = createWorkshopHarness(task, ACCESS, IDENTITY);
    const result = await harness.run({ model: MODEL, trial: 1 }, {
      signal: undefined,
      artifacts: {},
      setArtifact: () => {},
    });
    expect(result.output.metrics).toEqual({ modelTurns: 2, toolCalls: 2, toolErrors: 1 });
    expect(result.usage.toolCalls).toBe(2);
    expect(result.usage.metadata?.observedCumulativeChatCostUsd).toBeCloseTo(0.035, 6);
    expect(result.usage.metadata?.cumulativePromptTokens).toBe(3500);
    expect(result.usage.metadata?.cumulativeCacheReadTokens).toBe(2300);
    expect(result.usage.metadata?.cumulativeCacheWriteTokens).toBe(350);
    expect(result.usage.metadata?.subagentChats).toBe(1);

    expect(result.session.events.some(e =>
      e.type === "message" && e.role === "system" &&
      String(e.content).includes("Subagent chat #2: Scout auth-edge"))).toBe(true);
    expect(result.session.events.some(e =>
      e.type === "message" && e.role === "assistant" &&
      String(e.content).includes("auth-edge failed") &&
      e.metadata?.chatId === 2 && e.metadata?.sequence === undefined)).toBe(true);

    expect(result.errors).toContainEqual({
      name: "SubagentError",
      message: "[chat #2] child warning error",
    });
    // Terminal non-stopped child runtime errors (such as provider HTTP 503) count as
    // infrastructure failures so validateEvalResults() will not cache them as valid model runs.
    const [parsedSubagentFail] = parseResults("subagent-metrics", JSON.stringify({
      testResults: [{
        name: "subagent-metrics.eval.ts",
        assertionResults: [{
          fullName: "subagent-metrics",
          status: "failed",
          duration: 10,
          meta: { harness: { run: result } },
        }],
      }],
    }));
    expect(hasInfrastructureFailure(parsedSubagentFail!.assertionResults[0]!)).toBe(true);

    // Timeout-cleanup `stopped` child errors and recovered earlier errors do NOT emit SubagentError.
    const stoppedAndRecoveredHistory: AiChatMessage[] = [
      {
        chatId: 2, sequence: 1, timestamp: new Date("2026-12-01T10:00:01Z"),
        author: { type: "agent", id: "agent", name: "agent" },
        type: "error", message: "transient 503",
      },
      {
        chatId: 2, sequence: 2, timestamp: new Date("2026-12-01T10:00:02Z"),
        author: { type: "agent", id: "agent", name: "agent" },
        type: "message", message: "Recovered child answer.",
      },
      {
        chatId: 2, sequence: 3, timestamp: new Date("2026-12-01T10:00:03Z"),
        author: { type: "agent", id: "agent", name: "agent" },
        type: "error", code: "stopped", message: "The user stopped the agent.",
      },
    ];
    fakes.target.session.getChatHistory = vi.fn(async id => (id === 2 ? stoppedAndRecoveredHistory : []));
    const cleanResult = await harness.run({ model: MODEL, trial: 2 }, {
      signal: undefined, artifacts: {}, setArtifact: () => {},
    });
    expect(cleanResult.errors).toEqual([]);
  } finally {
    fakes.target.session.runTurn = originalRunTurn;
    fakes.target.session.listChats = originalListChats;
    fakes.target.session.getChatHistory = originalGetChatHistory;
  }
});

it("omits partial usage totals when a child with model turns does not report cost or tokens", async () => {
  fakes.setPhaseDelay(0);
  const originalRunTurn = fakes.target.session.runTurn;
  const originalListChats = fakes.target.session.listChats;
  const originalGetChatHistory = fakes.target.session.getChatHistory;
  fakes.target.session.runTurn = vi.fn(async (): Promise<AgentTurnResult> => ({
    outcome: { status: "completed" },
    history: [{
      chatId: 1,
      sequence: 1,
      timestamp: new Date("2026-12-01T10:00:00Z"),
      author: { type: "agent", id: "agent", name: "agent" },
      type: "message",
      message: "Done.",
    }],
    compactions: [],
    workpieces: [],
    usage: {
      observedCumulativeChatCostUsd: 0.01,
      cumulativePromptTokens: 1000,
    },
  }));
  fakes.target.session.listChats = vi.fn(async () => [
    {
      id: 1,
      title: "Parent",
      started: new Date("2026-12-01T10:00:00Z"),
      lastActive: new Date("2026-12-01T10:00:05Z"),
      mode: "auto" as const,
      totalCost: 0.01,
      promptTokens: 1000,
    },
    {
      id: 2,
      title: "Child without usage",
      started: new Date("2026-12-01T10:00:01Z"),
      lastActive: new Date("2026-12-01T10:00:03Z"),
      mode: "auto" as const,
    },
  ]);
  fakes.target.session.getChatHistory = vi.fn(async id => (id === 2
    ? [{
      chatId: 2,
      sequence: 1,
      timestamp: new Date("2026-12-01T10:00:02Z"),
      author: { type: "agent" as const, id: "agent", name: "agent" },
      type: "message" as const,
      message: "Child work.",
    }]
    : []));
  try {
    const task: EvalTask = {
      id: "subagent-partial-usage",
      turns: [{
        prompt: "Delegate",
        verify: async verifier => {
          await verifier.check("ok", async () => ({ pass: true }));
        },
      }],
    };
    const harness = createWorkshopHarness(task, ACCESS, IDENTITY);
    const result = await harness.run({ model: MODEL, trial: 1 }, {
      signal: undefined,
      artifacts: {},
      setArtifact: () => {},
    });
    expect(result.usage.metadata?.observedCumulativeChatCostUsd).toBeUndefined();
    expect(result.usage.metadata?.cumulativePromptTokens).toBeUndefined();
    expect(result.usage.metadata?.subagentChats).toBe(1);
  } finally {
    fakes.target.session.runTurn = originalRunTurn;
    fakes.target.session.listChats = originalListChats;
    fakes.target.session.getChatHistory = originalGetChatHistory;
  }
});

it("treats failed subagent chat snapshots as infrastructure failures and preserves earlier run errors", async () => {
  fakes.setPhaseDelay(0);
  const originalRunTurn = fakes.target.session.runTurn;
  const originalListChats = fakes.target.session.listChats;
  const originalGetChatHistory = fakes.target.session.getChatHistory;
  const originalSettleChat = fakes.target.session.settleChat;
  const originalWaitCost = fakes.target.session.waitForChatCostAccounting;
  fakes.target.session.runTurn = vi.fn(async (): Promise<AgentTurnResult> => ({
    outcome: { status: "completed" },
    history: [{
      chatId: 1,
      sequence: 1,
      timestamp: new Date("2026-12-01T10:00:00Z"),
      author: { type: "agent", id: "agent", name: "agent" },
      type: "message",
      message: "Done.",
    }],
    compactions: [],
    workpieces: [],
    usage: {
      observedCumulativeChatCostUsd: 0.01,
      cumulativePromptTokens: 1000,
    },
  }));
  fakes.target.session.listChats = vi.fn(async () => [
    {
      id: 1, title: "Parent", started: new Date("2026-12-01T10:00:00Z"),
      lastActive: new Date("2026-12-01T10:00:05Z"), mode: "auto" as const,
      totalCost: 0.01, promptTokens: 1000,
    },
    {
      id: 2, title: "Child A", started: new Date("2026-12-01T10:00:01Z"),
      lastActive: new Date("2026-12-01T10:00:03Z"), mode: "auto" as const,
      totalCost: 0.02, promptTokens: 2000,
    },
    {
      id: 3, title: "Child B", started: new Date("2026-12-01T10:00:01Z"),
      lastActive: new Date("2026-12-01T10:00:03Z"), mode: "auto" as const,
      totalCost: 0.03, promptTokens: 3000,
    },
  ]);
  fakes.target.session.getChatHistory = vi.fn(async id => {
    if (id === 3) throw new Error("RPC socket closed");
    return [{
      chatId: id,
      sequence: 1,
      timestamp: new Date("2026-12-01T10:00:02Z"),
      author: { type: "agent" as const, id: "agent", name: "agent" },
      type: "message" as const,
      message: "Child A work.",
    }];
  });
  try {
    const task: EvalTask = {
      id: "subagent-snapshot-failure",
      chatMode: "review",
      turns: [{
        prompt: "Delegate",
        verify: async verifier => {
          await verifier.check("ok", async () => ({ pass: true }));
        },
      }],
    };
    const harness = createWorkshopHarness(task, ACCESS, IDENTITY);
    let caught: unknown;
    try {
      await harness.run({ model: MODEL, trial: 1 }, {
        signal: undefined,
        artifacts: {},
        setArtifact: () => {},
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(openLocalEvalTarget).toHaveBeenCalledWith(
        ACCESS, expect.objectContaining({ model: MODEL }), expect.any(Number),
        undefined, false, "review");

    const run = getHarnessRunFromError(caught);
    expect(run).toBeDefined();
    expect(run?.output).toMatchObject({ success: false });
    expect(run?.usage.metadata?.observedCumulativeChatCostUsd).toBeUndefined();
    expect(run?.usage.metadata?.cumulativePromptTokens).toBeUndefined();
    expect(run?.errors).toContainEqual({
      name: "SubagentSnapshotError",
      message: "RPC socket closed",
    });
    const [parsedFile] = parseResults("snapshot-failure", JSON.stringify({
      testResults: [{
        name: "subagent-snapshot-failure.eval.ts",
        assertionResults: [{
          fullName: "subagent-snapshot-failure",
          status: "failed",
          duration: 10,
          meta: { harness: { run } },
        }],
      }],
    }));
    const parsedAssertion = parsedFile?.assertionResults[0];
    expect(parsedAssertion).toBeDefined();
    expect(hasInfrastructureFailure(parsedAssertion!)).toBe(true);

    // Also preserve an earlier run error when subagent snapshotting also fails.
    fakes.target.session.runTurn = vi.fn(async (): Promise<AgentTurnResult> => ({
      outcome: { status: "error", message: "primary turn boom" },
      history: [{
        chatId: 1,
        sequence: 1,
        timestamp: new Date("2026-12-01T10:00:00Z"),
        author: { type: "user", id: "user-1", name: "User" },
        type: "message",
        message: "Delegate",
      }],
      compactions: [],
      workpieces: [],
      usage: {},
    }));
    const failingTask: EvalTask = {
      id: "subagent-snapshot-with-run-error",
      turns: [{
        prompt: "Delegate",
        verify: async () => {},
      }],
    };
    let bothCaught: unknown;
    try {
      await createWorkshopHarness(failingTask, ACCESS, IDENTITY).run({ model: MODEL, trial: 1 }, {
        signal: undefined,
        artifacts: {},
        setArtifact: () => {},
      });
    } catch (error) {
      bothCaught = error;
    }
    const bothRun = getHarnessRunFromError(bothCaught);
    expect(bothRun?.errors).toContainEqual({ name: "EvalRunError", message: "primary turn boom" });
    expect(bothRun?.errors).toContainEqual({ name: "SubagentSnapshotError", message: "RPC socket closed" });

    // An AgentTimeout with a failed subagent snapshot is still an incomplete snapshot and must not
    // be cached as reusable; an AgentTimeout with a complete snapshot (no SubagentSnapshotError)
    // remains a cacheable agent failure.
    const [timeoutIncompleteFile] = parseResults("timeout-snapshot-incomplete", JSON.stringify({
      testResults: [{
        name: "subagent-snapshot-failure.eval.ts",
        assertionResults: [{
          fullName: "timeout-snapshot-incomplete",
          status: "failed",
          duration: 10,
          meta: {
            harness: {
              run: {
                ...run,
                errors: [
                  { name: "AgentTimeout", message: "turn timed out" },
                  { name: "EvalRunError", message: "turn timed out" },
                  { name: "SubagentSnapshotError", message: "Reading subagent chat snapshots timed out" },
                ],
              },
            },
          },
        }],
      }],
    }));
    expect(hasInfrastructureFailure(timeoutIncompleteFile!.assertionResults[0]!)).toBe(true);

    const [timeoutCompleteFile] = parseResults("timeout-snapshot-complete", JSON.stringify({
      testResults: [{
        name: "subagent-snapshot-failure.eval.ts",
        assertionResults: [{
          fullName: "timeout-snapshot-complete",
          status: "failed",
          duration: 10,
          meta: {
            harness: {
              run: {
                ...run,
                errors: [
                  { name: "AgentTimeout", message: "turn timed out" },
                  { name: "EvalRunError", message: "turn timed out" },
                ],
              },
            },
          },
        }],
      }],
    }));
    expect(hasInfrastructureFailure(timeoutCompleteFile!.assertionResults[0]!)).toBe(false);

    // A still-running child chat that cannot be settled during snapshot must fail the snapshot
    // (SubagentSnapshotError) so live child histories are never cached as complete.
    const runningChildMeta = {
      id: 2,
      title: "Still running lane",
      started: new Date("2026-12-01T10:00:01Z"),
      lastActive: new Date("2026-12-01T10:00:05Z"),
      mode: "auto" as const,
      activeAgent: { type: "agent" as const, id: "agent", name: "agent" },
    };
    fakes.target.session.runTurn = vi.fn(async (): Promise<AgentTurnResult> => ({
      outcome: { status: "timedOut", message: "turn timed out" },
      history: [{
        chatId: 1,
        sequence: 1,
        timestamp: new Date("2026-12-01T10:00:00Z"),
        author: { type: "user", id: "user-1", name: "User" },
        type: "message",
        message: "Delegate",
      }],
      compactions: [],
      workpieces: [],
      usage: { observedCumulativeChatCostUsd: 0.01 },
    }));
    fakes.target.session.listChats = vi.fn(async () => [
      {
        id: 1,
        title: "Parent",
        started: new Date("2026-12-01T10:00:00Z"),
        lastActive: new Date("2026-12-01T10:00:05Z"),
        mode: "auto" as const,
      },
      runningChildMeta,
    ]);
    fakes.target.session.settleChat = vi.fn(async () => {});
    let activeChildCaught: unknown;
    try {
      await createWorkshopHarness(failingTask, ACCESS, IDENTITY).run({ model: MODEL, trial: 1 }, {
        signal: undefined,
        artifacts: {},
        setArtifact: () => {},
      });
    } catch (error) {
      activeChildCaught = error;
    }
    const activeChildRun = getHarnessRunFromError(activeChildCaught);
    expect(activeChildRun?.errors).toContainEqual(expect.objectContaining({
      name: "SubagentSnapshotError",
    }));

    // An idle multi-step child whose cost accounting has not settled must omit the aggregate
    // `observedCumulativeChatCostUsd` instead of caching a partial cost sum.
    fakes.target.session.runTurn = vi.fn(async (): Promise<AgentTurnResult> => ({
      outcome: { status: "completed" },
      history: [{
        chatId: 1,
        sequence: 1,
        timestamp: new Date("2026-12-01T10:00:00Z"),
        author: { type: "agent", id: "agent", name: "agent" },
        type: "message",
        message: "Done.",
      }],
      compactions: [],
      workpieces: [],
      usage: { observedCumulativeChatCostUsd: 0.01, cumulativePromptTokens: 1000 },
    }));
    fakes.target.session.listChats = vi.fn(async () => [
      {
        id: 1,
        title: "Parent",
        started: new Date("2026-12-01T10:00:00Z"),
        lastActive: new Date("2026-12-01T10:00:05Z"),
        mode: "auto" as const,
        totalCost: 0.01,
        promptTokens: 1000,
      },
      {
        id: 2,
        title: "Two-step child with partial cost",
        started: new Date("2026-12-01T10:00:01Z"),
        lastActive: new Date("2026-12-01T10:00:04Z"),
        mode: "auto" as const,
        totalCost: 0.005,
        promptTokens: 1200,
      },
    ]);
    fakes.target.session.getChatHistory = vi.fn(async id => (id === 2
      ? [
        {
          chatId: 2, sequence: 1, timestamp: new Date("2026-12-01T10:00:02Z"),
          author: { type: "agent" as const, id: "agent", name: "agent" },
          type: "message" as const, message: "Step 1",
        },
        {
          chatId: 2, sequence: 2, timestamp: new Date("2026-12-01T10:00:03Z"),
          author: { type: "agent" as const, id: "agent", name: "agent" },
          type: "message" as const, message: "Step 2",
        },
      ]
      : []));
    fakes.target.session.waitForChatCostAccounting = vi.fn(async () => ({
      metadata: undefined,
      settled: false,
    }));
    const partialCostTask: EvalTask = {
      id: "subagent-partial-child-cost",
      turns: [{
        prompt: "Delegate",
        verify: async verifier => {
          await verifier.check("ok", async () => ({ pass: true }));
        },
      }],
    };
    const partialCostResult = await createWorkshopHarness(partialCostTask, ACCESS, IDENTITY).run(
        { model: MODEL, trial: 1 }, { signal: undefined, artifacts: {}, setArtifact: () => {} });
    expect(partialCostResult.usage.metadata?.observedCumulativeChatCostUsd).toBeUndefined();
    expect(partialCostResult.usage.metadata?.cumulativePromptTokens).toBe(2200);

    // Child B sending a callback to Chat A after A's first settle must trigger a second settle pass.
    let settleCallsForA = 0;
    let chatALastActive = 1_500;
    fakes.target.session.listChats = async () => [
      { id: 1, title: "Parent", started: new Date(1_000), lastActive: new Date(2_000), mode: "auto" as const },
      { id: 2, title: "Child A", started: new Date(1_100), lastActive: new Date(chatALastActive), mode: "auto" as const },
      { id: 3, title: "Child B", started: new Date(1_200), lastActive: new Date(1_600), mode: "auto" as const },
    ];
    fakes.target.session.settleChat = async (chatId) => {
      if (chatId === 2) {
        settleCallsForA++;
      } else if (chatId === 3 && chatALastActive === 1_500) {
        chatALastActive = 1_900;
      }
    };
    fakes.target.session.waitForChatCostAccounting = async () => ({ metadata: undefined, settled: true });
    const recheckResult = await createWorkshopHarness(partialCostTask, ACCESS, IDENTITY).run(
        { model: MODEL, trial: 1 }, { signal: undefined, artifacts: {}, setArtifact: () => {} });
    expect(recheckResult.errors ?? []).toHaveLength(0);
    expect(settleCallsForA).toBeGreaterThanOrEqual(2);
    // When active child chats ran model steps, parent-only `steps` is omitted so cache-break
    // rates are not computed from parent steps alone over combined parent+child tokens.
    expect(partialCostResult.usage.metadata?.steps).toBeUndefined();

    // Parent continuation woken by a child callback after runTurn's first idle must be waited for
    // and refreshed before turn.verify runs.
    let parentContinuationDone = false;
    fakes.target.session.listChats = async () => [
      {
        id: 1, title: "Parent", started: new Date(1_000),
        lastActive: new Date(parentContinuationDone ? 5_000 : 2_000), mode: "auto" as const,
      },
      {
        id: 2, title: "Child Worker", started: new Date(1_100),
        lastActive: new Date(3_000), mode: "auto" as const,
        ...(parentContinuationDone ? {} : { activeAgent: { type: "agent" as const, id: "a", name: "Bot" } }),
      },
    ];
    fakes.target.session.settleChat = async (chatId) => {
      if (chatId === 2) parentContinuationDone = true;
    };
    fakes.target.session.getChatHistory = async (chatId) => (chatId === 1 && parentContinuationDone
      ? [
        {
          chatId: 1, sequence: 1, timestamp: new Date(1_000),
          author: { type: "user" as const, id: "u", name: "User" },
          type: "message" as const, message: "Delegate",
        },
        {
          chatId: 1, sequence: 2, timestamp: new Date(2_000),
          author: { type: "agent" as const, id: "a", name: "Bot" },
          type: "message" as const, message: "Interim waiting reply",
        },
        {
          chatId: 1, sequence: 3, timestamp: new Date(5_000),
          author: { type: "agent" as const, id: "a", name: "Bot" },
          type: "message" as const, message: "Final synthesized reply after callback",
        },
      ]
      : []);
    let verifiedFinalMessage = "";
    const continuationTask: EvalTask = {
      id: "subagent-parent-continuation",
      turns: [{
        prompt: "Delegate",
        verify: async verifier => {
          verifiedFinalMessage = verifier.replies.at(-1) ?? "";
          await verifier.check("saw-continuation", async () => ({
            pass: verifiedFinalMessage.includes("Final synthesized reply after callback"),
          }));
        },
      }],
    };
    const continuationResult = await createWorkshopHarness(continuationTask, ACCESS, IDENTITY).run(
        { model: MODEL, trial: 1 }, { signal: undefined, artifacts: {}, setArtifact: () => {} });
    expect(continuationResult.errors ?? []).toHaveLength(0);
    expect(verifiedFinalMessage).toContain("Final synthesized reply after callback");

    // When only the verifier's observation read fails (throwing SubagentSnapshotError), the harness
    // must still record SubagentSnapshotError AND capture healthy child trajectories for diagnosis.
    fakes.target.session.listChats = async () => [
      { id: 1, title: "Main", started: new Date(1_000), lastActive: new Date(2_000), mode: "auto" },
      { id: 2, title: "Worker Lane", started: new Date(1_100), lastActive: new Date(1_900), mode: "auto" },
    ];
    fakes.target.session.getChatHistory = async (chatId) => (chatId === 2
      ? [{
        chatId: 2, sequence: 1, timestamp: new Date(1_800),
        author: { type: "agent" as const, id: "a", name: "Bot" },
        type: "message" as const, message: "Worker diagnostic evidence",
      }]
      : []);
    const obsFailTask: EvalTask = {
      id: "subagent-obs-fail-keeps-child-trajectory",
      turns: [{
        prompt: "Delegate",
        verify: async () => {
          const { SubagentSnapshotError } = await import("./verifier.js");
          throw new SubagentSnapshotError("listActions failed");
        },
      }],
    };
    let obsFailCaught: unknown;
    try {
      await createWorkshopHarness(obsFailTask, ACCESS, IDENTITY).run(
          { model: MODEL, trial: 1 }, { signal: undefined, artifacts: {}, setArtifact: () => {} });
    } catch (error) {
      obsFailCaught = error;
    }
    const obsFailRun = getHarnessRunFromError(obsFailCaught);
    expect(obsFailRun?.errors).toContainEqual({
      name: "SubagentSnapshotError",
      message: "listActions failed",
    });
    expect(obsFailRun?.session.events).toContainEqual(expect.objectContaining({
      content: expect.stringContaining("Worker diagnostic evidence"),
    }));
  } finally {

    fakes.target.session.runTurn = originalRunTurn;
    fakes.target.session.listChats = originalListChats;
    fakes.target.session.getChatHistory = originalGetChatHistory;
    fakes.target.session.settleChat = originalSettleChat;
    fakes.target.session.waitForChatCostAccounting = originalWaitCost;

  }
});

