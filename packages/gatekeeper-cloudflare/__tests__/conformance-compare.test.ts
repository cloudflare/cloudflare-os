import { expect, test } from "vitest";
import { compare } from "../scripts/conformance/compare";
import type { Run } from "../scripts/conformance/run-wrangler";

const TEST = "a.test.ts > lists";
const ran = (script: string): Run => ({
  test: TEST,
  script,
  exitCode: 0,
  stdout: "",
  stderr: "",
  requests: [],
});
const results = [{ test: TEST, passed: true }];

test("a command that only our shell ran is a problem, even at the end of a test", () => {
  const real = { results, runs: [ran("cf workers list")] };
  const about = (runs: Run[]) =>
    compare(real, { results, runs }).problems.filter((problem) => problem.startsWith(TEST));
  expect(about(real.runs)).toEqual([]);
  expect(about([...real.runs, ran("cf workers delete api")])).toEqual([
    expect.stringContaining("ran a command that cf did not"),
  ]);
});

test("a read that also queued a change is a problem, even if all else matches", () => {
  const real = { results, runs: [ran("cf workers list")] };
  const approval = { applied: [1], sent: [] } as unknown as Run["approval"];
  const { problems } = compare(real, { results, runs: [{ ...ran("cf workers list"), approval }] });
  expect(problems.filter((problem) => problem.startsWith(TEST))).toEqual([
    expect.stringContaining("differs, and expected.ts does not say so"),
  ]);
});
