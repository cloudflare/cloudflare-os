/// <reference types="node" />
// Writes down every failure that is not a test's own: of a file, a hook or the
// run. Vitest's JSON report leaves most of these out, and its exit code is no
// help, since some of these tests always fail.
import { writeFile } from "node:fs/promises";
import type { Reporter } from "vitest/node";

type Errors = readonly { message: string }[];

export default class FailuresReporter implements Reporter {
  async onTestRunEnd(...[modules, unhandled, reason]: Parameters<Required<Reporter>["onTestRunEnd"]>) {
    const named = (name: string, errors: Errors) =>
      errors.map(({ message }) => `${name}: ${message}`);
    const failures = modules.flatMap((module) => [
      ...named(module.moduleId, module.errors()),
      ...[...module.children.allSuites()].flatMap((suite) =>
        named(`${module.moduleId} > ${suite.fullName}`, suite.errors()),
      ),
      // As when its process crashes, which leaves no error of its own.
      ...(["passed", "failed", "skipped"].includes(module.state())
        ? []
        : [`${module.moduleId} did not finish.`]),
    ]);
    failures.push(...named("The run", unhandled));
    if (reason === "interrupted") failures.push("The run was interrupted.");
    await writeFile(process.env.CONFORMANCE_FAILURES!, JSON.stringify(failures));
    // The reports now hold every failure so far, so that a code still set at the
    // end can only come from what fails later, while Vitest closes.
    process.exitCode = 0;
  }
}
