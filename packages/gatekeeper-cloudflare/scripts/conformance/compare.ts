/// <reference types="node" />
// Our isolate has to run `cf` exactly as a terminal does, so every command has to match. What
// the gate refuses or holds for approval is not `cf`'s behavior, and has its own tests.
import { isDeepStrictEqual } from "node:util";
import type { Run, Sent } from "./run-wrangler.ts";

export type TestResult = { test: string; passed: boolean; message?: string };
/** See `OUT_OF_SCOPE` in suites.ts. */
export type Exclusion = { test: string; why: string; known: string };
export type Side = { results: TestResult[]; runs: Run[] };

/** Names a test the same way in Vitest's report and in our own records. */
export const testName = (file: string, name: string) =>
  `${file.split(/\/(?:__tests__|conformance)\//).at(-1)} > ${name}`;

/** How long an upload took is not behavior. */
const untimed = (output: string) => output.replace(/\(\d+\.\d+ sec\)/g, "(0.00 sec)");

/** A body as it is recorded: one character for each byte, since all that is not UTF-8 reads alike. */
export const recorded = (body: Buffer) => body.toString("latin1");

/** A form's boundary is random. All else in a body is what was asked for, so it has to match. */
const unbounded = (body: string) => {
  const boundary = /^--(\S+)\r\n/.exec(body)?.[1];
  return boundary ? `\r\n${body}`.replaceAll(`\r\n--${boundary}`, "\r\n--boundary") : body;
};

/** How a test failed, and where in its file. The rest of a stack depends on timing. */
const failureOf = ({ message = "" }: TestResult) => {
  const lines = message.split("\n");
  const isStack = (line: string) => /^\s+at /.test(line);
  return [
    ...lines.filter((line) => !isStack(line)),
    ...lines.filter((line) => isStack(line) && line.includes("/src/__tests__/")).map((line) => line.trim()),
  ].join("\n");
};

const comparable = ({ script, exitCode, stdout, stderr, requests }: Run) => ({
  script,
  exitCode,
  stdout: untimed(stdout),
  stderr: untimed(stderr),
  requests: requests.map(({ method, url, body }: Sent) => ({ method, url, body: unbounded(body) })),
});

const show = (run: unknown) => (run ? JSON.stringify(run, null, 2).slice(0, 3000) : "nothing");

/** Compares both sides, command by command and then test by test. */
export function compare(
  real: Side,
  ours: Side,
  excluded: Exclusion[] = [],
): { summary: string[]; problems: string[] } {
  const problems: string[] = [];
  const byTest = Map.groupBy(ours.runs, ({ test }) => test);
  let same = 0;
  for (const [test, commands] of Map.groupBy(real.runs, (run) => run.test)) {
    const own = byTest.get(test) ?? [];
    byTest.delete(test);
    for (let i = 0; i < Math.max(commands.length, own.length); i += 1) {
      const theirs = commands[i] && comparable(commands[i]!);
      const mine = own[i] && comparable(own[i]!);
      if (isDeepStrictEqual(theirs, mine)) same += 1;
      else problems.push(`${test}\n$ ${(theirs ?? mine)!.script}\ncf: ${show(theirs)}\nours: ${show(mine)}`);
    }
  }
  for (const test of byTest.keys()) problems.push(`${test}\nran only in our shell`);

  const passed = new Map(ours.results.map((result) => [result.test, result]));
  const unused = new Set(excluded);
  const outside: string[] = [];
  for (const theirs of real.results) {
    const { test, passed: expected } = theirs;
    const mine = passed.get(test);
    passed.delete(test);
    if (mine?.passed === expected) {
      // One that fails with both has to fail for the same reason, or it hides a new difference.
      if (!expected && failureOf(theirs) !== failureOf(mine))
        problems.push(`${test}\nfails differently\ncf: ${failureOf(theirs)}\nours: ${failureOf(mine)}`);
      continue;
    }
    // Only the difference on record: another one, or one in a command, is still a problem.
    const known = excluded.find(
      (one) => expected && test.includes(one.test) && mine?.message?.includes(one.known),
    );
    if (known) {
      unused.delete(known);
      outside.push(`out of scope: ${test}: ${known.known}. It ${known.why}`);
      continue;
    }
    const said = (value?: boolean) =>
      value === undefined ? "did not run" : value ? "passes" : "fails";
    problems.push(`${test}\n${said(expected)} with cf and ${said(mine?.passed)} in our shell`);
  }
  for (const { test } of unused) problems.push(`${test}\nno longer differs, so take it off the list`);
  for (const test of passed.keys()) problems.push(`${test}\nran only in our shell`);
  return {
    problems,
    summary: [
      `${real.results.length} tests: ${real.results.filter((result) => result.passed).length} pass with cf`,
      `${real.runs.length} commands: ${same} the same`,
      ...outside,
    ],
  };
}
