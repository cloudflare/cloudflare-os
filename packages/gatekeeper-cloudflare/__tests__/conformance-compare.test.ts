import { expect, test } from "vitest";
import { compare, recorded } from "../scripts/conformance/compare";
import type { Run } from "../scripts/conformance/run-wrangler";

const TEST = "a.test.ts > lists";
const ran: Run = { test: TEST, script: "cf workers list", exitCode: 0, stdout: "[]", stderr: "", requests: [] };
const form = (boundary: string, text: string) => ({
  method: "POST",
  url: "https://api.cloudflare.com/",
  body: `--${boundary}\r\n${text}\r\n--${boundary}--`,
});
const problems = (mine: Run[], passed = true) =>
  compare({ results: [{ test: TEST, passed: true }], runs: [ran] }, { results: [{ test: TEST, passed }], runs: mine }).problems;

test("the same command is no problem", () => expect(problems([ran])).toEqual([]));

test.each<[string, Run[]]>([
  ["exit code", [{ ...ran, exitCode: 1 }]],
  ["output", [{ ...ran, stdout: "[hidden]" }]],
  ["error output", [{ ...ran, stderr: "Queued for approval" }]],
  ["request", [{ ...ran, requests: [form("a", "x")] }]],
  ["missing command", []],
  ["extra command", [ran, ran]],
])("any difference is a problem: %s", (_, mine) => expect(problems(mine)).toHaveLength(1));

test("a test that ends differently is a problem, even if its commands match", () =>
  expect(problems([ran], false)).toEqual([expect.stringContaining("passes with cf and fails in our shell")]));

test("a form is compared without its random boundary", () => {
  const side = (boundary: string, text: string) => ({ results: [], runs: [{ ...ran, requests: [form(boundary, text)] }] });
  expect(compare(side("one", "x"), side("two", "x")).problems).toEqual([]);
  expect(compare(side("one", "x"), side("two", "y")).problems).toHaveLength(1);
});

test("what was sent is compared whole, and only output leaves out how long it took", () => {
  const side = (run: Partial<Run>) => ({ results: [], runs: [{ ...ran, ...run }] });
  const sent = (text: string) => side({ requests: [form("a", text)] });
  const [fast, slow] = ["(0.25 sec)", "(1.50 sec)"];
  expect(compare(side({ stdout: fast }), side({ stdout: slow })).problems).toEqual([]);
  expect(compare(sent(fast), sent(slow)).problems).toHaveLength(1);
  const file = (byte: number) => sent(recorded(Buffer.from([0x61, byte])));
  expect(compare(file(0xff), file(0xff)).problems).toEqual([]);
  expect(compare(file(0xff), file(0xfe)).problems).toHaveLength(1);
  // The boundary counts as one only where it ends a part.
  expect(compare(sent("it is a"), sent("it is boundary")).problems).toHaveLength(1);
});

test("a test that fails with both has to fail the same way", () => {
  const at = (line: number, by: string) =>
    `\n    at ${by}\n    at async /cf/src/__tests__/a.test.ts:${line}:3\n    at async run.js:1:1`;
  const failing = (message: string) => ({ results: [{ test: TEST, passed: false, message }], runs: [ran] });
  const ended = (message: string) => compare(failing(`Error: no${at(5, "fetch")}`), failing(message)).problems;
  expect(ended(`Error: no${at(5, "process.processTicksAndRejections")}`)).toEqual([]);
  expect(ended(`Error: broken${at(5, "fetch")}`)).toEqual([expect.stringContaining("fails differently")]);
  expect(ended(`Error: no${at(9, "fetch")}`)).toHaveLength(1);
});

test("only the recorded difference of a test out of scope is let through", () => {
  const known = { test: TEST, why: "is not offered", known: "expected 420" };
  const ended = (message: string, mine: Run[] = [ran]) =>
    compare(
      { results: [{ test: TEST, passed: true }], runs: [ran] },
      { results: [{ test: TEST, passed: false, message }], runs: mine },
      [known],
    );
  expect(ended("expected 420 to be 384").problems).toEqual([]);
  expect(ended("expected 420 to be 384").summary.join()).toContain("out of scope");
  expect(ended("something else").problems).toHaveLength(2);
  expect(ended("expected 420 to be 384", [{ ...ran, exitCode: 1 }]).problems).toHaveLength(1);
  const same = { results: [{ test: TEST, passed: true }], runs: [ran] };
  expect(compare(same, same, [known]).problems).toEqual([expect.stringContaining("no longer differs")]);
});
