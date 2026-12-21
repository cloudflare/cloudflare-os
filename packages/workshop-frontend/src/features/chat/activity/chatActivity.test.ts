import { describe, expect, it } from "vitest";
import type { ActionLogEntry, AiChatAuthorInfo, AiChatMessage, AiToolCall } from "@gadgets/workshop-shared/api";
import { extractCodeIntent, extractThoughtSummary } from "@gadgets/workshop-shared/chat-activity";
import { buildChatDisplayEntries } from "../../../ChatInterface";
import {
  describeExecuteCodeClassic,
  describeObservationLabel,
  describeProvisionalBatch,
  describeProvisionalCallLabel,
  stepKeyForCall,
  stepKeyForGadgetUse,
  stepKeyForObservation,
  summarizeWorkItems,
  type ObservationChatMessage,
  type WorkActivityItem,
} from "./activityModel";

const USER: AiChatAuthorInfo = { type: "user", id: "user-1", name: "Ada" };
const AGENT: AiChatAuthorInfo = { type: "agent", id: "claude-sonnet", name: "Claude" };

function msg(sequence: number, body: Partial<Extract<AiChatMessage, { type: "message" }>> & { author?: AiChatAuthorInfo }): AiChatMessage {
  return {
    type: "message",
    chatId: 7,
    sequence,
    timestamp: new Date(1_700_000_000_000 + sequence * 1000),
    author: body.author ?? AGENT,
    message: body.message ?? "",
    ...(body.reasoning !== undefined ? { reasoning: body.reasoning } : {}),
    ...(body.toolCalls !== undefined ? { toolCalls: body.toolCalls } : {}),
    ...(body.embeds !== undefined ? { embeds: body.embeds } : {}),
    ...(body.steered ? { steered: true } : {}),
  };
}

function readCall(id: string, filename: string, error?: string): AiToolCall {
  return {
    toolCallId: id,
    toolName: "readFile",
    input: { filename },
    ...(error ? { error } : {}),
  };
}

function editCall(id: string, filename: string, error?: string): AiToolCall {
  return {
    toolCallId: id,
    toolName: "editFile",
    input: { filename, textToReplace: "a", replacement: "b" },
    ...(error ? { error } : {}),
  };
}

function execCall(id: string, code: string, error?: string): AiToolCall {
  return {
    toolCallId: id,
    toolName: "executeCode",
    input: { code },
    ...(error ? { error } : {}),
  };
}

function observationMsg(
  sequence: number,
  title: string,
  options?: { from?: "agent" | "gadget"; resourceTitle?: string },
): ObservationChatMessage {
  const createdAt = new Date(1_700_000_000_000 + sequence * 1000);
  const actionLog: ObservationChatMessage["actionLog"] = {
    id: sequence,
    type: "observation",
    gatekeeperId: 1,
    chatId: 7,
    from: options?.from ?? "agent",
    resourceTitle: options?.resourceTitle ?? title,
    createdAt,
    state: "approved",
    description: { title, description: `Observed ${title}`, fields: [] },
  };
  return {
    type: "action",
    chatId: 7,
    sequence,
    timestamp: createdAt,
    author: AGENT,
    actionId: sequence,
    actionLog,
  };
}

function approvalActionMsg(sequence: number, title: string): AiChatMessage {
  const createdAt = new Date(1_700_000_000_000 + sequence * 1000);
  const actionLog: ActionLogEntry = {
    id: sequence,
    type: "action",
    gatekeeperId: 1,
    chatId: 7,
    from: "agent",
    resourceTitle: "cloudflare-os",
    createdAt,
    state: "pending",
    description: {
      title,
      description: "Approve action",
      fields: [],
      implementsRevert: false,
      autoApprovable: false,
    },
  };
  return {
    type: "action",
    chatId: 7,
    sequence,
    timestamp: createdAt,
    author: AGENT,
    actionId: sequence,
    actionLog,
  };
}

function useGadgetMsg(sequence: number): Extract<AiChatMessage, { type: "useGadget" }> {
  return {
    type: "useGadget",
    chatId: 7,
    sequence,
    timestamp: new Date(1_700_000_000_000 + sequence * 1000),
    author: AGENT,
  };
}

describe("extractCodeIntent", () => {
  it("extracts a leading // intent comment and strips trailing punctuation", () => {
    expect(
      extractCodeIntent("// Fetch open PRs for cloudflare-os.\nexport default async function() {}"),
    ).toBe("Fetch open PRs for cloudflare-os");
  });

  it("waits for a newline when streaming so partial tokens do not flash", () => {
    expect(extractCodeIntent("// Fetch open PR", { streaming: true })).toBeNull();
    expect(extractCodeIntent("// Fetch open PRs\nexport default", { streaming: true })).toBe(
      "Fetch open PRs",
    );
  });

  it("ignores pragmas, triple-slash references, placeholders, and non-string values", () => {
    expect(extractCodeIntent("/// <reference types='node' />\nexport default async () => {}")).toBeNull();
    expect(extractCodeIntent("// @ts-expect-error\nexport default async () => {}")).toBeNull();
    expect(extractCodeIntent("// eslint-disable-next-line\nexport default async () => {}")).toBeNull();
    expect(extractCodeIntent("// ...\nexport default async () => {}")).toBeNull();
    expect(extractCodeIntent("// ... code to execute ...\nexport default async () => {}")).toBeNull();
    expect(extractCodeIntent(undefined)).toBeNull();
    expect(extractCodeIntent({ broken: true })).toBeNull();
  });

  it("falls back to null for credential-bearing comments, including quoted JSON assignments", () => {
    expect(extractCodeIntent("// Fetch data with ghp_1234567890abcdef\nreturn 1;")).toBeNull();
    expect(extractCodeIntent("// sk-proj-secretvalue123456\nreturn 1;")).toBeNull();
    expect(extractCodeIntent('// Use {"apiKey": "mockcredential000"}\nreturn 1;')).toBeNull();
    expect(extractCodeIntent("// 'password': 'mockpassword123'\nreturn 1;")).toBeNull();
  });

  it("handles pathological trailing dots and oversized single-line streamed buffers in bounded prefix time", () => {
    const longDots = `// Check status${".".repeat(250)}\nreturn 1;`;
    expect(extractCodeIntent(longDots)).toBe("Check status");
    expect(extractCodeIntent(`// Check status${".".repeat(20_000)}\nreturn 1;`)).toBeNull();
    expect(extractCodeIntent(`export default "${"a".repeat(200_000)}"`, { streaming: true })).toBeNull();
    expect(extractCodeIntent(`// Load PR list\nexport default "${"a".repeat(200_000)}"`, { streaming: true })).toBe("Load PR list");
    expect(extractCodeIntent("// Check CR ending\rexport default async () => {}")).toBe("Check CR ending");
    expect(extractCodeIntent(`// Check LS ending${String.fromCharCode(0x2028)}export default 1`)).toBe("Check LS ending");
    expect(extractCodeIntent(`// Check PS ending${String.fromCharCode(0x2029)}export default 1`)).toBe("Check PS ending");
  });
});

describe("extractThoughtSummary", () => {
  it("extracts the first explicit standalone heading from a completed thought", () => {
    const trace = "**Inspecting PR rules**\nChecking REVIEW.md.\n\n**Updating layout**\nChanging ChatInterface.";
    expect(extractThoughtSummary(trace)).toBe("Inspecting PR rules");
  });

  it("falls back to the first clean sentence when no heading is present", () => {
    expect(extractThoughtSummary("Let me check the config file first. Then I will edit main.ts.")).toBe(
      "Let me check the config file first",
    );
  });

  it("skips generic headings like Thinking", () => {
    expect(extractThoughtSummary("**Thinking**\nChecking open pull requests now.")).toBe(
      "Checking open pull requests now",
    );
  });

  it("falls back to null for credential-bearing thoughts, including quoted keys and Markdown keys", () => {
    expect(extractThoughtSummary("**Using ghp_1234567890abcdef to authenticate**\nSafe second line.")).toBeNull();
    expect(extractThoughtSummary("Checking token ghp_1234567890abcdef now.")).toBeNull();
    expect(extractThoughtSummary("**password**: exampleSecret123")).toBeNull();
    expect(extractThoughtSummary("Checking **api_key**: secretValue9999 now.")).toBeNull();
    expect(extractThoughtSummary('Inspecting {"apiKey": "mockcredential000"} payload.')).toBeNull();
    expect(extractThoughtSummary('**Checking "apiKey": "mockcredential000"**')).toBeNull();
  });

  it("strips Markdown links linearly without backtracking on repeated brackets or empty labels", () => {
    expect(extractThoughtSummary("Read [the review guide](https://example.com/guide) first.")).toBe(
      "Read the review guide first",
    );
    expect(extractThoughtSummary(`${"[".repeat(5_000)}[a](${"(".repeat(5_000)}`)).not.toBeNull();
    const emptyLabels = `${"[](".repeat(10_000)}end)`;
    expect(extractThoughtSummary(emptyLabels)).not.toBeNull();
  });

  it("preserves literal underscores and tildes in code spans, identifiers, and paths", () => {
    expect(extractThoughtSummary("**Check `get_user` in `~/src`**")).toBe("Check get_user in ~/src");
    expect(extractThoughtSummary("Inspecting get_user_profile and ~/src/config.ts.")).toBe(
      "Inspecting get_user_profile and ~/src/config.ts",
    );
    expect(extractThoughtSummary("Checking *italic* and _emphasized_ labels.")).toBe(
      "Checking italic and emphasized labels",
    );
  });
});

describe("describeExecuteCodeClassic & describeObservationLabel", () => {
  it("uses the leading // comment as written and falls back to Ran code without leaking raw JS", () => {
    expect(
      describeExecuteCodeClassic(
        "// Fetch open PRs for cloudflare-os\nexport default async () => {}",
      ),
    ).toEqual({ label: "Fetch open PRs for cloudflare-os", hasIntent: true });
    expect(
      describeExecuteCodeClassic(
        "const r = await env.GITHUB_CLOUDFLARE_CLOUDFLARE_OS.get_pull_request({ number: 1093 });",
      ),
    ).toEqual({ label: "Ran code", hasIntent: false });
  });

  it("uses descriptive observation titles verbatim and synthesizes Read only for resource fallback", () => {
    expect(describeObservationLabel(observationMsg(1, "Fetched example.com"))).toBe("Fetched example.com");
    expect(
      describeObservationLabel(observationMsg(2, "", { resourceTitle: "GitHub PR #1093" })),
    ).toBe("Read GitHub PR #1093");
  });
});

describe("summarizeWorkItems", () => {
  it("produces clean outcome-first summaries with no Phase: prefix", () => {
    const items: WorkActivityItem[] = [
      { kind: "call", key: stepKeyForCall("c1"), call: execCall("c1", "// Fetch open PRs\nexport default async () => {}") },
      { kind: "call", key: stepKeyForCall("c2"), call: readCall("c2", "src/config.ts") },
      { kind: "call", key: stepKeyForCall("c3"), call: editCall("c3", "src/config.ts") },
      { kind: "call", key: stepKeyForCall("c4"), call: editCall("c4", "src/layout.tsx") },
    ];
    const summary = summarizeWorkItems(items);
    expect(summary.phaseKey).toBe("phase:call:c1");
    expect(summary.title).toBe("Updated config.ts and layout.tsx, fetch open PRs");
    expect(summary.title).not.toMatch(/phase/i);
    expect(summary.workCount).toBe(4);
    expect(summary.failedCount).toBe(0);
  });

  it("never claims success when every call in a group failed, including malformed non-string filenames", () => {
    const malformedEdit: AiToolCall = JSON.parse(
      '{"toolCallId":"e-bad","toolName":"editFile","input":{"filename":42,"textToReplace":"a","replacement":"b"},"error":"Invalid tool arguments"}',
    );
    const items: WorkActivityItem[] = [
      { kind: "call", key: stepKeyForCall("e1"), call: editCall("e1", "src/a.ts", "Text not found") },
      { kind: "call", key: stepKeyForCall("e-bad"), call: malformedEdit },
    ];
    const summary = summarizeWorkItems(items);
    expect(summary.title).toBe("Attempted 2 file edits");
    expect(summary.failedCount).toBe(2);
  });

  it("keeps code intent neutral instead of asserting a completed side effect", () => {
    const items: WorkActivityItem[] = [
      { kind: "call", key: stepKeyForCall("s1"), call: execCall("s1", "// Send notification\nexport default async () => {}") },
      { kind: "call", key: stepKeyForCall("s2"), call: readCall("s2", "src/config.ts") },
    ];
    const summary = summarizeWorkItems(items);
    expect(summary.title).toBe("Send notification, read config.ts");
  });

  it("distinguishes connection requests from completed binding edits", () => {
    const items: WorkActivityItem[] = [
      {
        kind: "call",
        key: stepKeyForCall("lc1"),
        call: { toolCallId: "lc1", toolName: "listConnectableResources", input: { vendorId: "github" } },
      },
      {
        kind: "call",
        key: stepKeyForCall("rc1"),
        call: {
          toolCallId: "rc1",
          toolName: "requestConnection",
          input: { vendorId: "github", reason: "Read repository pull requests" },
        },
      },
    ];
    expect(summarizeWorkItems(items).title).toBe("Requested github connection, checked workspace resources");
  });

  it("preserves file identity across directories and workpieces when deduplicating", () => {
    const sameBasename: WorkActivityItem[] = [
      { kind: "call", key: stepKeyForCall("c1"), call: editCall("c1", "client/index.ts") },
      { kind: "call", key: stepKeyForCall("c2"), call: editCall("c2", "server/index.ts") },
    ];
    expect(summarizeWorkItems(sameBasename).title).toBe("Updated client/index.ts and server/index.ts");

    const crossWorkpiece: WorkActivityItem[] = [
      {
        kind: "call",
        key: stepKeyForCall("w1"),
        call: { toolCallId: "w1", toolName: "editFile", input: { workpiece: "A", filename: "index.ts", textToReplace: "a", replacement: "b" } },
      },
      {
        kind: "call",
        key: stepKeyForCall("w2"),
        call: { toolCallId: "w2", toolName: "editFile", input: { workpiece: "B", filename: "index.ts", textToReplace: "a", replacement: "b" } },
      },
    ];
    expect(summarizeWorkItems(crossWorkpiece).title).toBe("Updated 2 files");
  });

  it("assigns distinct chat-scoped phase keys to observation-only and gadget-use-only groups", () => {
    const obs1 = observationMsg(10, "PR #1093");
    const obs2 = observationMsg(11, "PR #1094");
    const obsSummary = summarizeWorkItems([
      { kind: "observation", key: stepKeyForObservation(7, 10), message: obs1 },
      { kind: "observation", key: stepKeyForObservation(7, 11), message: obs2 },
    ]);
    expect(obsSummary.phaseKey).toBe("phase:obs:7:10");
    expect(obsSummary.title).toBe("Read 2 resources");

    const g1 = useGadgetMsg(20);
    const g2 = useGadgetMsg(21);
    const gadgetSummary = summarizeWorkItems([
      { kind: "useGadget", key: stepKeyForGadgetUse(7, 20), message: g1 },
      { kind: "useGadget", key: stepKeyForGadgetUse(7, 21), message: g2 },
    ]);
    expect(gadgetSummary.phaseKey).toBe("phase:gadget:7:20");
    expect(gadgetSummary.title).toBe("Used the gadget 2 times");
  });

  it("omits duplicate observation clauses that repeat a webFetch tool clause", () => {
    const items: WorkActivityItem[] = [
      {
        kind: "call",
        key: stepKeyForCall("wf1"),
        call: { toolCallId: "wf1", toolName: "webFetch", input: { url: "https://example.com/docs" } },
      },
      {
        kind: "observation",
        key: stepKeyForObservation(7, 2),
        message: observationMsg(2, "Fetched example.com"),
      },
    ];
    expect(summarizeWorkItems(items).title).toBe("Fetched example.com");
  });

  it("formats live provisional executeCode calls with their streamed intent verbatim", () => {
    expect(
      describeProvisionalCallLabel({
        toolCallId: "x",
        toolName: "executeCode",
        target: null,
        code: "// Fetch open PRs\nexport default",
        output: "",
      }),
    ).toBe("Fetch open PRs");
    expect(
      describeProvisionalBatch([
        { toolCallId: "x1", toolName: "readFile", target: "src/a.ts", code: "", output: "" },
        { toolCallId: "x2", toolName: "readFile", target: "src/b.ts", code: "", output: "" },
      ]),
    ).toBe("Reading 2 files");
    expect(
      describeProvisionalBatch(
        [{
          toolCallId: "x3",
          toolName: "executeCode",
          target: null,
          code: "// Fetch private repo PRs\nexport default async () => {}",
          output: "",
        }],
        { includeCodeIntent: false },
      ),
    ).toBe("Running code");
  });
});

describe("buildChatDisplayEntries activity grouping & rollups", () => {
  it("collapses consecutive reasoning-carrying tool steps into one workRun instead of separate rows", () => {
    const messages: AiChatMessage[] = [
      msg(0, { author: USER, message: "Check PR #1093 and update layout" }),
      msg(1, { reasoning: "**Checking PR #1093**\nLet me fetch it.", toolCalls: [execCall("c1", "// Fetch PR #1093\nexport default async () => {}")] }),
      observationMsg(2, "PR #1093"),
      msg(3, { reasoning: "Now read the layout files.", toolCalls: [readCall("c2", "src/a.ts"), readCall("c3", "src/b.ts")] }),
      msg(4, { reasoning: "Now apply the updates.", toolCalls: [editCall("c4", "src/a.ts"), editCall("c5", "src/b.ts")] }),
      msg(5, { reasoning: "All verified.", message: "Updated both files from PR #1093." }),
    ];

    const entries = buildChatDisplayEntries(messages, new Map());
    expect(entries.map((e) => e.type)).toEqual(["message", "workRun", "message"]);

    expect(entries[1]).toMatchObject({
      type: "workRun",
      leadingThought: { sequence: 1, reasoning: "**Checking PR #1093**\nLet me fetch it." },
      workSummary: {
        phaseKey: "phase:call:c1",
        title: "Updated a.ts and b.ts, fetch PR #1093",
      },
    });
    const run = entries[1];
    expect(run.type === "workRun" ? run.workItems.map((i) => i.kind) : []).toEqual([
      "call",
      "observation",
      "thought",
      "call",
      "call",
      "thought",
      "call",
      "call",
    ]);
  });

  it("handles an approval barrier followed by an observation-only group cleanly", () => {
    const messages: AiChatMessage[] = [
      msg(0, { author: USER, message: "Run workflow" }),
      msg(1, { toolCalls: [execCall("c1", "// Submit action\nexport default async () => {}")] }),
      approvalActionMsg(2, "Post PR comment"),
      observationMsg(3, "PR #1093"),
      observationMsg(4, "PR #1094"),
    ];

    const entries = buildChatDisplayEntries(messages, new Map());
    expect(entries.map((e) => e.type)).toEqual(["message", "workRun", "message", "workRun"]);
    expect(entries[3]).toMatchObject({
      type: "workRun",
      workSummary: { phaseKey: "phase:obs:7:3", title: "Read 2 resources" },
    });
  });

  it("stops work grouping at compaction boundaries and model changes", () => {
    const otherAgent: AiChatAuthorInfo = { type: "agent", id: "gpt-6", name: "GPT" };
    const messages: AiChatMessage[] = [
      msg(0, { author: USER, message: "Check files" }),
      msg(1, { reasoning: "Step 1", toolCalls: [readCall("c1", "src/a.ts")] }),
      msg(2, { reasoning: "Step 2 after cut", toolCalls: [readCall("c2", "src/b.ts")] }),
      msg(3, { author: otherAgent, reasoning: "Step 3 new model", toolCalls: [editCall("c3", "src/b.ts")] }),
    ];

    const entries = buildChatDisplayEntries(
      messages,
      new Map(),
      [{ to: 2, summary: "Earlier context" }],
    );
    expect(entries.map((e) => e.type)).toEqual([
      "message",
      "workRun",
      "compactionBoundary",
      "workRun",
      "modelChange",
      "workRun",
    ]);
  });

  it("keeps gadget-initiated observations outside agent work runs so they cannot swallow the final answer", () => {
    const messages: AiChatMessage[] = [
      msg(0, { author: USER, message: "Build a widget" }),
      msg(1, { message: "Reading config.", toolCalls: [readCall("c1", "src/a.ts")] }),
      msg(2, { message: "Updating widget.", toolCalls: [editCall("c2", "src/a.ts")] }),
      msg(3, { message: "Your widget is ready." }),
      observationMsg(4, "Read calendar", { from: "gadget" }),
    ];

    const entries = buildChatDisplayEntries(messages, new Map());
    expect(entries.map((e) => e.type)).toEqual([
      "message",
      "message",
      "message",
      "message",
      "message",
    ]);
    expect(entries[3]).toMatchObject({
      type: "message",
      message: { sequence: 3, message: "Your widget is ready." },
    });
  });

  it("retains leadingThought key from answers.keys across stream commit", () => {
    const messages: AiChatMessage[] = [
      msg(0, { author: USER, message: "Check config" }),
      msg(1, { reasoning: "Reading config.", toolCalls: [readCall("c1", "src/a.ts")] }),
    ];

    const entries = buildChatDisplayEntries(messages, new Map(), [], undefined, {
      keys: new Map([[1, "answer-7-0"]]),
    });
    expect(entries[1]).toMatchObject({
      type: "workRun",
      leadingThought: { key: "thought-answer-7-0", sequence: 1 },
    });
  });
});
