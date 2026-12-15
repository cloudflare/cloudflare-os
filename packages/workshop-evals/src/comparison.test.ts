import { expect, it } from "vitest";
import { compareEvalResults, renderEvalComparison, type EvalComparison } from "./comparison.js";
import { validateEvalResults } from "./results.js";

const MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
const BASE_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);
const SHAS = { baselineSha: BASE_SHA, candidateSha: HEAD_SHA };
const VERSION = "c".repeat(64);

type Turn = {
  outcome: { status: "completed" | "error" | "timedOut" | "cancelled" };
  checks: { id: string; pass: boolean; evidence?: string }[];
};

type TrialOptions = {
  taskId?: string;
  taskVersion?: string;
  gitCommit?: string;
  status?: "passed" | "failed";
  duration?: number;
  modelTurns?: number;
  toolCalls?: number;
  toolErrors?: number;
  tokens?: { prompt: number; cached: number };
  steps?: { sequence: number; uncachedTokens: number; cacheReadTokens: number;
    cacheWriteTokens: number; modelSteps?: number }[];
  errors?: { name: string; message: string }[];
  outcomeStatus?: "completed" | "error" | "timedOut" | "cancelled";
  checks?: { id: string; pass: boolean; evidence?: string }[];
  events?: object[];
  /** Every turn, in place of one built from `outcomeStatus` and `checks`. */
  turns?: Turn[];
};

function trial(options: TrialOptions = {}) {
  const {
    taskId = "project-doc",
    taskVersion = VERSION,
    gitCommit = BASE_SHA,
    status = "passed",
    duration = 100,
    modelTurns = 2,
    toolCalls = 3,
    toolErrors = 0,
    tokens,
    steps,
    errors = [],
    outcomeStatus = "completed",
    checks = [],
    events = [],
    turns = [{ outcome: { status: outcomeStatus }, checks }],
  } = options;
  return {
    status,
    duration,
    meta: {
      harness: {
        run: {
          session: { metadata: { taskId, taskVersion, gitCommit }, events },
          usage: {
            model: MODEL,
            metadata: {
              ...tokens === undefined ? {} : {
                cumulativePromptTokens: tokens.prompt, cumulativeCacheReadTokens: tokens.cached,
              },
              ...steps === undefined ? {} : { steps },
            },
          },
          output: {
            metrics: { modelTurns, toolCalls, toolErrors },
            turns,
          },
          errors,
        },
      },
    },
  };
}

function taskOf(assertion: ReturnType<typeof trial>) {
  return assertion.meta.harness.run.session.metadata.taskId;
}

/** A completed turn with one check. */
function turn(id: string, pass: boolean): Turn {
  return { outcome: { status: "completed" }, checks: [{ id, pass }] };
}

/** The rendered comment, reading the non-breaking spaces inside values as spaces. */
function rendered(comparison: EvalComparison): string {
  return renderEvalComparison(comparison).replaceAll("\u00a0", " ");
}

/** A report as `pnpm evals` writes it: one file per task, named after the task. */
function report(
    assertions: ReturnType<typeof trial>[],
    ...emptyFiles: { name: string; message: string }[]): string {
  return JSON.stringify({ testResults: [
    ...[...new Set(assertions.map(taskOf))].map(task => ({
      name: `/evals/${task}.eval.ts`,
      assertionResults: assertions.filter(assertion => taskOf(assertion) === task),
    })),
    ...emptyFiles.map(file => ({ ...file, assertionResults: [] })),
  ] });
}

it("compares three-trial task cohorts", () => {
  // The cached share is over all prompt tokens: the baseline's per-trial shares average 37%.
  const cold = { prompt: 1000, cached: 100 };
  const long = { prompt: 2000, cached: 1800 };
  const baseline = report([
    trial({ status: "passed", duration: 60_000, tokens: cold }),
    trial({ status: "failed", duration: 120_000, toolErrors: 1, tokens: cold }),
    trial({ status: "passed", duration: 180_000, tokens: long }),
  ]);
  const warm = { prompt: 1000, cached: 700 };
  const candidate = report([
    trial({ gitCommit: HEAD_SHA, duration: 120_000, tokens: warm }),
    trial({ gitCommit: HEAD_SHA, duration: 180_000, tokens: warm }),
    trial({ gitCommit: HEAD_SHA, duration: 240_000, tokens: warm }),
  ]);

  const comparison = compareEvalResults(baseline, candidate, SHAS);

  expect(comparison.baselineSha).toBe(BASE_SHA);
  expect(comparison.candidateSha).toBe(HEAD_SHA);
  const noFailures = {
    infrastructureTrials: 0, failedChecks: [], turnsReached: [3], toolErrors: [], infrastructureErrors: [],
  };
  expect(comparison.verdict).toBe("unchanged");
  expect(comparison.rows).toEqual([{
    taskId: "project-doc",
    model: MODEL,
    reason: null,
    pValue: expect.closeTo(1),
    // Of the 20 ways to split the six trials' rates three and three, 4 give the candidate rates at
    // least this high, and the test doubles that.
    cacheHitPValue: expect.closeTo(0.4),
    cacheBreakPValue: null,
    baseline: {
      trials: 3,
      passed: 2,
      meanDurationMs: 120_000,
      meanModelTurns: 2,
      meanToolCalls: 3,
      meanToolErrors: 1 / 3,
      cacheHitRate: 0.5,
      cacheBreakRate: null,
      ...noFailures,
    },
    candidate: {
      trials: 3,
      passed: 3,
      meanDurationMs: 180_000,
      meanModelTurns: 2,
      meanToolCalls: 3,
      meanToolErrors: 0,
      cacheHitRate: 0.7,
      cacheBreakRate: null,
      ...noFailures,
    },
  }]);
  const markdown = rendered(comparison);
  expect(markdown).toContain("**Verdict: \u26AA Unchanged.**");
  // A 33 pp rise over three trials is noise, so it is not marked significant.
  expect(markdown).toContain("| project-doc | 67% \u2192 100% | +33 pp | p = 1.00 | " +
    "50% \u2192 70%<br>+20 pp | 2.0 \u2192 3.0 | 2.0 |");
});

it("calls a significant fall a regression and a small one noise", () => {
  const passes = (passed: number, gitCommit: string) => report(Array.from({ length: 10 }, (_, index) =>
    trial({ gitCommit, status: index < passed ? "passed" : "failed" })));
  const fell = compareEvalResults(passes(9, BASE_SHA), passes(3, HEAD_SHA), SHAS);
  expect(fell.verdict).toBe("regressed");
  expect(rendered(fell)).toContain(
    "| 90% \u2192 30% | \u221260 pp | **p = 0.02**<br>significant |");
  const collapsed = compareEvalResults(passes(10, BASE_SHA), passes(0, HEAD_SHA), SHAS);
  expect(rendered(collapsed)).toContain(
    "| 100% \u2192 0% | \u2212100 pp | **p < 0.01**<br>significant |");
  expect(compareEvalResults(passes(9, BASE_SHA), passes(7, HEAD_SHA), SHAS).verdict).toBe("unchanged");
  expect(compareEvalResults(passes(3, BASE_SHA), passes(9, HEAD_SHA), SHAS).verdict).toBe("improved");
});

it("reports each failing check and tool error once, with how many trials hit it", () => {
  const failed = (evidence: string) => trial({
    gitCommit: HEAD_SHA, status: "failed",
    checks: [{ id: "shows-the-target", pass: false, evidence }, { id: "builds", pass: true }],
    events: [
      { type: "tool_call", id: "1", name: "createGadget" },
      { type: "tool_result", toolCallId: "1", name: "createGadget",
        error: { name: "Error", message: "Key `@here` is empty\nat kv.get" } },
    ],
  });
  const comparison = compareEvalResults(report([trial(), trial()]), report([failed("`@here` shown $40M"), failed("again")]), SHAS);
  const { candidate } = comparison.rows[0];
  expect(candidate?.failedChecks).toEqual([
    { turn: 1, check: "shows-the-target", trials: 2, evidence: JSON.stringify("`@here` shown $40M") },
  ]);
  expect(candidate?.toolErrors).toEqual(
    [{ tool: "createGadget", message: "Key `@here` is empty", count: 2 }]);
});

it("does not compare cache hit rates from different trial populations", () => {
  const tokens = { prompt: 1000, cached: 500 };
  const baseline = report([trial({ tokens }), trial(), trial({ tokens })]);
  const candidate = report([
    trial({ gitCommit: HEAD_SHA, tokens }),
    trial({ gitCommit: HEAD_SHA, tokens }),
    trial({ gitCommit: HEAD_SHA, tokens }),
  ]);

  const comparison = compareEvalResults(baseline, candidate, SHAS);
  const row = comparison.rows[0];
  expect(row.baseline?.cacheHitRate).toBeNull();
  expect(row.candidate?.cacheHitRate).toBe(0.5);
  expect(row).toMatchObject({ cacheHitPValue: null });
  expect(rendered(comparison)).toContain("| \u2014 \u2192 50% |");
});

it("counts as cache breaks only tokens the step before sent that a step could not read", () => {
  const step = (sequence: number, cacheReadTokens: number, cacheWriteTokens: number,
      modelSteps?: number) => ({
    sequence, uncachedTokens: 0, cacheReadTokens, cacheWriteTokens,
    ...modelSteps === undefined ? {} : { modelSteps },
  });
  const steps = [
    step(1, 0, 1000),
    // Reads all 1000 tokens the step before sent, and adds 200: no break.
    step(2, 1000, 200),
    // Reads none of the 1200: all of them break.
    step(3, 0, 1300),
    // The totals of two steps at once, which say nothing about either step on its own.
    step(6, 1300, 3000, 2),
    step(7, 0, 4400),
    // Compaction shortened the prompt, so at most its own 1000 tokens repeat: 500 break.
    step(8, 500, 500),
  ];
  const comparison = compareEvalResults(
    report([trial({ steps })]), report([trial({ gitCommit: HEAD_SHA, steps })]), SHAS);
  expect(comparison.rows[0].candidate?.cacheBreakRate).toBeCloseTo((1200 + 500) / (1000 + 1200 + 1000));
});

it("tests cache rates on each trial's own rate, and bolds a cache hit change beyond noise", () => {
  const side = (gitCommit: string, cached: number, read: number) =>
    report(Array.from({ length: 10 }, () => trial({
      gitCommit, tokens: { prompt: 1000, cached },
      steps: [
        { sequence: 1, uncachedTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 400 },
        { sequence: 2, uncachedTokens: 0, cacheReadTokens: read, cacheWriteTokens: 600 - read },
      ],
    })));
  const comparison = compareEvalResults(side(BASE_SHA, 500, 0), side(HEAD_SHA, 700, 400), SHAS);
  // Every candidate trial beats every baseline trial, as 1 of the 184,756 ways to split 20 trials
  // in half does, and the test doubles that.
  const separated = expect.closeTo(2 / 184_756, 12);
  expect(comparison.rows[0]).toMatchObject({
    cacheHitPValue: separated, cacheBreakPValue: separated,
    baseline: { cacheHitRate: 0.5, cacheBreakRate: 1 },
    candidate: { cacheHitRate: 0.7, cacheBreakRate: 0 },
  });
  expect(rendered(comparison)).toContain("| 50% \u2192 70%<br>**+20 pp** |");
});

it("does not mark a pooled cache hit change that most trials moved against", () => {
  const side = (gitCommit: string, runs: { rate: number; prompt: number; count: number }[]) =>
    report(runs.flatMap(({ rate, prompt, count }) => Array.from({ length: count },
      () => trial({ gitCommit, tokens: { prompt, cached: rate * prompt } }))));
  const comparison = compareEvalResults(
    side(BASE_SHA, [{ rate: 0.9, prompt: 100_000, count: 10 }]),
    // Most trials rose, but two long ones fell far enough to pull the pooled rate down.
    side(HEAD_SHA, [{ rate: 0.95, prompt: 50_000, count: 8 }, { rate: 0.8, prompt: 400_000, count: 2 }]),
    SHAS);
  expect(rendered(comparison)).toContain("| 90% \u2192 85%<br>\u22125 pp |");
});

it("separates infrastructure errors from failed agent outcomes", () => {
  const baselineError = report([
    trial({ errors: [{ name: "EvalCleanupError", message: "Cleanup failed." }] }),
    trial(),
    trial(),
  ]);
  const baseline = report([trial(), trial(), trial()]);
  const candidateInfrastructure = report([
    trial({ gitCommit: HEAD_SHA, status: "failed", errors: [{
      name: "EvalRunError", message: "Verifier failed.",
    }] }),
    trial({ gitCommit: HEAD_SHA }),
    trial({ gitCommit: HEAD_SHA }),
  ]);
  const candidateAgentFailure = report([
    trial({ gitCommit: HEAD_SHA, status: "failed", errors: [{
      name: "AgentError", message: "Agent stopped.",
    }] }),
    trial({ gitCommit: HEAD_SHA, status: "failed", outcomeStatus: "timedOut", errors: [{
      name: "AgentTimeout", message: "Agent timed out.",
    }, {
      name: "EvalRunError", message: "Agent timed out.",
    }] }),
    trial({ gitCommit: HEAD_SHA }),
  ]);

  expect(compareEvalResults(baselineError, candidateAgentFailure, SHAS).rows[0].reason)
    .toBe("baseline run errors");
  expect(compareEvalResults(baseline, candidateInfrastructure, SHAS).rows[0].reason)
    .toBe("candidate run errors");
  expect(compareEvalResults(baseline, candidateAgentFailure, SHAS).rows[0]).toMatchObject({
    reason: null,
    candidate: { trials: 3, passed: 1 },
  });
});

it("counts a failed check against the trials that reached its turn, leaving out run errors", () => {
  const cleanupFailed = () => trial({ status: "failed",
    errors: [{ name: "EvalCleanupError", message: "Cleanup failed." }],
    turns: [turn("builds", true), turn("saves", false)] });
  const baseline = report([
    trial({ turns: [turn("builds", true), turn("saves", true)] }),
    trial({ status: "failed", turns: [turn("builds", false)] }),
    cleanupFailed(),
  ]);
  const candidate = report([
    trial({ gitCommit: HEAD_SHA, turns: [turn("builds", true), turn("saves", true)] }),
    trial({ gitCommit: HEAD_SHA, status: "failed", turns: [turn("builds", true), turn("saves", false)] }),
    trial({ gitCommit: HEAD_SHA, status: "failed",
      turns: [turn("builds", true), { outcome: { status: "timedOut" }, checks: [] }],
      errors: [{ name: "AgentTimeout", message: "Agent timed out." }, { name: "EvalRunError", message: "Agent timed out." }] }),
  ]);

  const markdown = rendered(compareEvalResults(baseline, candidate, SHAS));

  expect(markdown).toContain("| project-doc | 50% (1 run error) \u2192 33% | _baseline run errors_ |");
  expect(markdown).toContain([
    "<details><summary>Failed checks</summary>", "",
    "| Task | Check | Failed |", "| --- | --- | --- |",
    "| project-doc | t1 builds | 1/2 \u2192 0/3 |",
    "| project-doc | t2 saves | 0/1 \u2192 1/3 |",
    "| project-doc | t2 agent.timedOut | 0/1 \u2192 1/3 |",
  ].join("\n"));
  const allFailed = report([cleanupFailed(), cleanupFailed(), cleanupFailed()]);
  expect(rendered(compareEvalResults(allFailed, candidate, SHAS)))
    .toContain("| project-doc | 3 run errors \u2192 33% |");
});

it("does not compare changed tasks or unequal trial counts", () => {
  const baseline = report([trial(), trial(), trial()]);
  const changed = report([
    trial({ gitCommit: HEAD_SHA, taskVersion: "changed" }),
    trial({ gitCommit: HEAD_SHA, taskVersion: "changed" }),
    trial({ gitCommit: HEAD_SHA, taskVersion: "changed" }),
  ]);
  const shorter = report([
    trial({ gitCommit: HEAD_SHA }),
    trial({ gitCommit: HEAD_SHA }),
  ]);

  expect(compareEvalResults(baseline, changed, SHAS).rows[0].reason).toBe("task version changed");
  expect(compareEvalResults(baseline, shorter, SHAS).rows[0].reason).toBe("run counts differ");
});

it("does not compare a task whose definition changed, and only that task", () => {
  const both = (gitCommit: string) =>
    report([trial({ gitCommit }), trial({ gitCommit, taskId: "expense-ledger" })]);

  const { rows } = compareEvalResults(both(BASE_SHA), both(HEAD_SHA), {
    ...SHAS,
    definitionsChanged: taskId => taskId === "expense-ledger",
  });

  expect(rows.map(row => [row.taskId, row.reason])).toEqual(
    [["expense-ledger", "eval definition changed"], ["project-doc", null]]);
});

it("reports a result both sides share as unchanged, unless it failed to run", () => {
  const shared = report([trial(), trial({ status: "failed", checks: [{ id: "shows-it", pass: false }] })]);

  const comparison = compareEvalResults(shared, shared, SHAS);

  expect(comparison.rows[0].reason).toBe("same inputs");
  expect(comparison.verdict).toBe("unchanged");
  const markdown = rendered(comparison);
  expect(markdown).toContain("Nothing the evals run changed, so every result is reused.");
  expect(markdown).toContain(
    "| project-doc | 50% | _same inputs_ | \u2014 | \u2014 | 0.0 | 2.0 |");
  expect(markdown).not.toContain("Failed checks");

  const crashed = report([
    trial(),
    trial({ status: "failed", errors: [{ name: "EvalCleanupError", message: "Cleanup failed." }] }),
  ]);
  const errored = compareEvalResults(crashed, crashed, SHAS);
  expect(errored.rows[0].reason).toBe("baseline run errors");
  expect(errored.verdict).toBe("inconclusive");
  expect(errored.rows[0].baseline?.infrastructureErrors).toEqual([{ message: "Cleanup failed.", trials: 1 }]);
});

it("accepts a complete baseline with agent failures but not infrastructure failures", () => {
  const complete = report([
    trial(),
    trial({ status: "failed", errors: [{ name: "AgentError", message: "Agent stopped." }] }),
    trial({ taskId: "expense-ledger" }),
    trial({ taskId: "expense-ledger" }),
  ]);
  const short = report([trial(), trial(), trial({ taskId: "expense-ledger" })]);
  const infrastructure = report([
    trial(),
    trial({ status: "failed", errors: [{ name: "EvalRunError", message: "Verifier failed." }] }),
  ]);
  const mixedCommits = report([trial(), trial({ gitCommit: HEAD_SHA })]);
  const uncollected = report(
    [trial(), trial()],
    { name: "/evals/appointment-desk.eval.ts", message: "Cannot find module './verifier.js'" });

  expect(() => validateEvalResults(complete, 2)).not.toThrow();
  expect(() => validateEvalResults(short, 2)).toThrow("expense-ledger on");
  expect(() => validateEvalResults(infrastructure, 2)).toThrow("infrastructure failures");
  expect(() => validateEvalResults(mixedCommits, 2)).toThrow("inconsistent commits");
  expect(() => validateEvalResults(uncollected, 2))
    .toThrow("appointment-desk.eval.ts ran no trials: Cannot find module");
});

it("rejects a task whose id is not its file name, since results are stored per file", () => {
  const misnamed = JSON.stringify({ testResults: [
    { name: "/evals/project-doc.eval.ts", assertionResults: [trial({ taskId: "doc" })] },
  ] });

  expect(() => validateEvalResults(misnamed, 1)).toThrow("its id must be project-doc");
  expect(() => compareEvalResults(misnamed, misnamed, SHAS)).toThrow("its id must be project-doc");
});

it("rejects malformed reports", () => {
  expect(() => compareEvalResults("not json", report([trial()]), SHAS))
    .toThrow("baseline results are not valid JSON");
  expect(() => compareEvalResults("{}", report([trial()]), SHAS))
    .toThrow("baseline results are invalid");
});
