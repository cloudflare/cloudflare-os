import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { parse } from "yaml";

// Every new upstream workflow needs an explicit decision before it runs in the fork. Two layers,
// both checked here, because they stop different things:
//
//   1. `on:` triggers decide whether a RUN IS CREATED on the fork. This is the layer GitHub's
//      fork heuristic reads -- it disabled Actions on this fork twice over inherited crons, and a
//      skipped run still counts. Nothing on the fork may run unprompted.
//   2. Job-level `if:` guards decide whether a created run DOES ANY WORK. They prove a job cannot
//      start in the fork, not that a started job is harmless.
//
// Step conditions remain the reviewer's call, and disabling a workflow in repository settings is a
// third layer that does NOT survive a re-fork -- so it cannot be the fix. See
// docs/fork-automation.md.
const SHARED = ["ci.yml", "github-contract.yml", "google-wider-tests.yml", "label-pr.yml"];
const UPSTREAM_ONLY = [
  "bonk-pr.yml", "bonk.yml", "contribution-policy.yml",
  "preview.yml", "workshop-evals-pr.yml", "workshop-evals.yml",
];
const FORK_ONLY = ["sync-upstream.yml"];

// A workflow is "fork-reachable" when it declares any trigger beyond `workflow_dispatch`, i.e.
// something other than a person pressing Run workflow can start it. Allowed only where the fork
// wants the run: its own CI, its own labels, and the wider Google Docs tests -- the same suite as
// ci.yml's Google leg over more seeds, with no cron, no secrets and a path scope.
// sync-upstream.yml is dispatch-only by design.
const TRIGGERS_WANTED_ON_FORK = ["ci.yml", "google-wider-tests.yml", "label-pr.yml"];

// workshop-evals-pr.yml keeps upstream's `on:` verbatim: its two duplicated `paths:` lists are
// long and move whenever upstream adds an eval-relevant source path, and rewriting them here
// would conflict on every sync for a list the fork does not care about. It is reachable only by a
// fork pull request touching those paths, and every one of its jobs carries the upstream guard.
const TRIGGERS_REVIEWED_EXCEPTION = ["workshop-evals-pr.yml"];

interface Workflow {
  on: Record<string, unknown> & { push?: { branches?: string[] }; pull_request?: unknown };
  jobs: Record<string, { if?: string }>;
}

const readWorkflow = (name: string): Workflow =>
  parse(readFileSync(`.github/workflows/${name}`, "utf8"));

describe("Serspace fork workflow policy", () => {
  it("requires an explicit policy for every workflow, including upstream additions", () => {
    const workflows = readdirSync(".github/workflows").filter((name) => /\.ya?ml$/.test(name));
    assert.deepEqual(workflows.toSorted(), [...SHARED, ...UPSTREAM_ONLY, ...FORK_ONLY].toSorted());
  });

  for (const name of FORK_ONLY) {
    it(`restricts every job in ${name} to the Serspace fork`, () => {
      const jobs = Object.entries(readWorkflow(name).jobs);
      assert.ok(jobs.length > 0);
      for (const [job, config] of jobs) {
        const condition = (config.if ?? "").trim().replace(/^\$\{\{\s*|\s*\}\}$/g, "");
        const guard = "github.repository == 'serspace-org/cloudflare-os'";
        assert.ok(condition === guard || condition.startsWith(`${guard} &&`), `${name}:${job} needs the fork guard first`);
      }
    });
  }

  for (const name of UPSTREAM_ONLY) {
    it(`restricts every job in ${name} to the upstream repository`, () => {
      const jobs = Object.entries(readWorkflow(name).jobs);
      assert.ok(jobs.length > 0);
      for (const [job, config] of jobs) {
        const condition = (config.if ?? "").trim().replace(/^\$\{\{\s*|\s*\}\}$/g, "");
        const guard = "github.repository == 'cloudflare/cloudflare-os'";
        assert.ok(condition === guard || condition.startsWith(`${guard} &&`), `${name}:${job} needs the upstream guard first`);
        // An unparenthesized OR could bypass the leading guard. Ignore operators in strings
        // and allow ORs only inside parentheses, as in event and dependency alternatives.
        let depth = 0;
        const expression = condition.replace(/'[^']*'/g, "''");
        for (let i = 0; i < expression.length; i++) {
          if (expression[i] === "(") depth++;
          if (expression[i] === ")") depth--;
          if (expression.slice(i, i + 2) === "||") {
            assert.ok(depth > 0, `${name}:${job} must not bypass the repository guard`);
          }
        }
        assert.equal(depth, 0, `${name}:${job} has unbalanced parentheses`);
      }
    });
  }

  it("leaves no workflow scheduled on the fork", () => {
    // A cron is the one trigger that fires with nobody asking, so it is the one GitHub's
    // heuristic punishes. Upstream may schedule whatever it likes; the fork's copy may not.
    for (const name of [...SHARED, ...UPSTREAM_ONLY, ...FORK_ONLY]) {
      const triggers = readWorkflow(name).on;
      assert.ok(
        !Object.hasOwn(triggers, "schedule"),
        `${name} is scheduled; drop the cron from the fork's copy (docs/fork-automation.md)`,
      );
    }
  });

  it("gives upstream-only workflows no trigger the fork can reach", () => {
    for (const name of UPSTREAM_ONLY) {
      if (TRIGGERS_REVIEWED_EXCEPTION.includes(name)) continue;
      const triggers = Object.keys(readWorkflow(name).on);
      assert.deepEqual(
        triggers, ["workflow_dispatch"],
        `${name} can start a run on the fork; narrow its \`on:\` to workflow_dispatch`,
      );
    }
  });

  it("accounts for every workflow that can start a run on the fork", () => {
    // Keeps the exception list from growing silently: a new upstream workflow with fork-reachable
    // triggers has to be named here, and named in docs/fork-automation.md, before CI goes green.
    const reachable = [...SHARED, ...UPSTREAM_ONLY, ...FORK_ONLY].filter((name) => {
      const triggers = Object.keys(readWorkflow(name).on);
      return triggers.some((trigger) => trigger !== "workflow_dispatch");
    });
    assert.deepEqual(
      reachable.toSorted(),
      [...TRIGGERS_WANTED_ON_FORK, ...TRIGGERS_REVIEWED_EXCEPTION].toSorted(),
    );
  });

  it("keeps quality CI enabled for Serspace pushes and pull requests", () => {
    const workflow = readWorkflow("ci.yml");
    assert.ok(workflow.on.push?.branches?.includes("serspace"));
    assert.ok(Object.hasOwn(workflow.on, "pull_request"));
    assert.equal(workflow.jobs.lint.if, undefined);
    assert.equal(workflow.jobs.test.if, undefined);
    assert.equal(workflow.jobs["build-and-test"].if, "${{ always() }}");
  });
});
