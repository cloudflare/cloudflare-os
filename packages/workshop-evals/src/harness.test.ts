import { afterEach, expect, it, vi } from "vitest";
import type {
  AgentTurnOutcome, AgentTurnResult, WorkshopAgentSession,
} from "@gadgets/integration-tests/agent-session";
import type { AiChatMessage, WorkpieceSummary } from "@gadgets/workshop-shared/api";
import { EVAL_VERIFICATION_BUDGET_MS } from "./budgets.js";
import { createWorkshopHarness } from "./harness.js";
import type { LocalEvalTarget, LocalModelAccess } from "./target.js";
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
    seedGadget: vi.fn(async () => 1),
    readGadgetFiles: async () => ({}),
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

