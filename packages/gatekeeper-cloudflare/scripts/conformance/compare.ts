/// <reference types="node" />
import { isDeepStrictEqual } from "node:util";
import { DIFFERENCES, FAILS_UPSTREAM, type Difference } from "./expected.ts";
import type { Run, Sent } from "./run-wrangler.ts";

export type TestResult = { test: string; passed: boolean };
export type Side = { results: TestResult[]; runs: Run[] };

/** Names a test the same way in Vitest's report and in our own records. */
export const testName = (file: string, name: string) =>
  `${file.split(/\/(?:__tests__|conformance)\//).at(-1)} > ${name}`;

/**
 * What the gate reads by itself before a change: what is live, and the versions its
 * card describes. The groups are set for the Worker, and for one of its versions.
 */
export const LIVE_READ =
  /\/workers\/(?:workers\/([^/]+)(?:\/versions\/([^/]+))?|scripts\/[^/]+\/deployments)$/;

/** A Worker's ID, which the gate looks up before and after a read about one Worker. */
const ID_READ = /\/workers\/workers\/[^/]+$/;

/** Our run without the ID lookups that `cf` did not ask for. Any other extra request still shows. */
const withoutLookups = (ours: Run, real: Run): Run => {
  const asked = real.requests.map(({ url }) => url);
  const requests = ours.requests.filter(({ method, url }) => {
    if (method !== "GET" || !ID_READ.test(new URL(url).pathname)) return true;
    // `cf` can ask for the same thing itself, so as many stay as it sent.
    const at = asked.indexOf(url);
    if (at !== -1) asked.splice(at, 1);
    return at !== -1;
  });
  return { ...ours, requests };
};

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};
const comparable = (requests: Sent[]) =>
  requests.map(({ method, url, body }) => ({ method, url, body: parse(body) }));
const isRead = ({ method }: Sent) => method === "GET" || method === "HEAD";
const writes = (requests: Sent[] = []) => comparable(requests.filter((sent) => !isRead(sent)));
const reads = (requests: Sent[]) => comparable(requests.filter(isRead));

/** The JSON error that `cf` prints last, or all it printed. */
export function errorOf(stderr: string): { message: string; hint?: string } {
  const last = parse(stderr.trim().split("\n").at(-1)!);
  return (last as { error?: { message: string } } | null)?.error ?? { message: stderr };
}

const hide = (text: string, names: readonly string[]): unknown =>
  JSON.parse(text, (name, value: unknown) =>
    names.includes(name) && value !== null ? "[hidden]" : value,
  );

/** `approval` is part of it, so that a command which also queued a change is never the same. */
const outcome = ({ exitCode, stdout, stderr, requests, approval }: Run) => ({
  approval,
  exitCode,
  stdout: parse(stdout),
  stderr: parse(stderr),
  requests: comparable(requests),
});

/** Why our shell did not do what the row says it does, or undefined. */
function broken(row: Difference, real: Run, ours: Run): string | undefined {
  if ("adds" in row) {
    const { adds } = row;
    const without = (body: string) =>
      JSON.stringify(
        JSON.parse(body, (name, value: unknown) =>
          isDeepStrictEqual(value, adds[name]) ? undefined : value,
        ),
      );
    const requests = ours.requests.map((sent) => ({ ...sent, body: without(sent.body) }));
    return isDeepStrictEqual(outcome({ ...ours, requests }), outcome(real))
      ? undefined
      : "differs by more than the added fields";
  }
  if ("hides" in row) {
    const expected = { ...outcome(real), stdout: hide(real.stdout, row.hides) };
    return isDeepStrictEqual(outcome(withoutLookups(ours, real)), expected)
      ? undefined
      : "differs by more than its hidden values";
  }
  if (writes(ours.requests).length) return "sent a change without approval";
  if (ours.exitCode === 0) return "reported success";
  if ("refused" in row) {
    const { message, hint } = errorOf(ours.stderr);
    if (ours.approval) return "was queued, not refused";
    if (!`${message}\n${ours.stderr}`.includes(row.refused)) return `did not say "${row.refused}"`;
    if (hint !== row.hint) return `gave the hint "${hint}"`;
    return undefined;
  }
  const { approval } = ours;
  if (!approval || !ours.stderr.includes("Queued for approval")) return "was not queued";
  if (row.queued === "ours only") {
    if (real.exitCode !== 127) return "is a command that cf has too";
    return approval.failed || writes(approval.sent).length !== 1 ? "was not sent once" : undefined;
  }
  if (!isDeepStrictEqual(writes(approval.sent), writes(real.requests))) {
    return "sent a different request once approved";
  }
  const own = ours.requests.filter(({ url }) => !LIVE_READ.test(new URL(url).pathname));
  if (!isDeepStrictEqual(reads(own), reads(real.requests))) return "read something else first";
  if (real.exitCode === 0) return approval.failed && `failed: ${approval.failed.message}`;
  return approval.failed?.message.includes(errorOf(real.stderr).message)
    ? undefined
    : "did not pass on Cloudflare's error";
}

const show = (run: Run | undefined) => (run ? JSON.stringify(run, null, 2).slice(0, 3000) : "nothing");

/** Compares both sides, command by command and then test by test. */
export function compare(real: Side, ours: Side): { summary: string[]; problems: string[] } {
  const problems: string[] = [];
  const used = new Set<Difference>();
  /** Tests that stopped at a command we refuse, so may fail. */
  const refused = new Set<string>();
  const count = { same: 0, different: 0, notReached: 0 };
  const byTest = Map.groupBy(ours.runs, ({ test }) => test);

  for (const [test, commands] of Map.groupBy(real.runs, (run) => run.test)) {
    const own = byTest.get(test) ?? [];
    byTest.delete(test);
    for (const [index, command] of commands.entries()) {
      const mine = own[index];
      if (!mine && refused.has(test)) {
        count.notReached += 1;
        continue;
      }
      if (mine?.script !== command.script) {
        problems.push(`${test}\nran another command: ${command.script}\nours: ${show(mine)}`);
        break;
      }
      if (isDeepStrictEqual(outcome(withoutLookups(mine, command)), outcome(command))) {
        count.same += 1;
        continue;
      }
      const row = DIFFERENCES.find(({ command: pattern }) => pattern.test(command.script));
      const reason = row ? broken(row, command, mine) : "differs, and expected.ts does not say so";
      if (row) used.add(row);
      if (row && "refused" in row) refused.add(test);
      if (reason) {
        problems.push(`${test}\n$ ${command.script}\n${reason}\ncf: ${show(command)}\nours: ${show(mine)}`);
      } else count.different += 1;
    }
    for (const extra of own.slice(commands.length)) {
      problems.push(`${test}\nran a command that cf did not: ${show(extra)}`);
    }
  }
  for (const test of byTest.keys()) problems.push(`${test}\nran only in our shell`);
  for (const row of DIFFERENCES) {
    if (!used.has(row)) problems.push(`No command needs this row any more: ${row.command} (${row.reason})`);
  }

  const passed = new Map(ours.results.map((result) => [result.test, result.passed]));
  const tests = { both: 0, refused: 0, upstream: 0 };
  const failing = new Set(FAILS_UPSTREAM.flatMap(({ tests: names }) => names));
  for (const result of real.results) {
    const { test } = result;
    if (!passed.has(test)) problems.push(`${test}\ndid not run in our shell`);
    if (result.passed === failing.has(test)) {
      problems.push(
        `${test}\n${result.passed ? "passes with cf now, so remove it from" : "fails with cf itself, and is not in"} FAILS_UPSTREAM`,
      );
    }
    failing.delete(test);
    if (!result.passed) tests.upstream += 1;
    else if (passed.get(test)) tests.both += 1;
    else if (refused.has(test)) tests.refused += 1;
    else problems.push(`${test}\npasses with cf and fails in our shell`);
  }
  for (const test of failing) problems.push(`${test}\nis in FAILS_UPSTREAM and no longer exists`);

  const gaps = DIFFERENCES.filter(({ gap }) => gap);
  return {
    problems,
    summary: [
      `${real.results.length} tests: ${tests.both} pass with both, ${tests.refused} stop at a command we refuse, ${tests.upstream} fail with cf itself here`,
      `${real.runs.length} commands: ${count.same} the same, ${count.different} different as expected, ${count.notReached} after a refusal, so not run`,
      ...gaps.map(({ reason }) => `Known gap: ${reason}`),
    ],
  };
}
