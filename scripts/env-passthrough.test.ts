import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { vitestTask } from "./vitest-task-vite-config.ts";

/**
 * A cached `vp` run executes each task in a clean environment: only a built-in set (`PATH`, `HOME`,
 * `CI`, ...) is forwarded, and anything else is invisible to the command *and* absent from the cache
 * fingerprint unless the task declares it in `env`. Measured, on a task declaring one variable:
 *
 *     vp run --cache <task>      declared: yes   undeclared: undefined
 *     vp run <task>              declared: yes   undeclared: undefined   (tasks cache by default)
 *     vp run --no-cache <task>   declared: yes   undeclared: yes
 *
 * So an undeclared build-time variable is silently dropped everywhere except an explicitly uncached
 * run, and the build still succeeds. This snapshot is the guard: it discovers every build-time env
 * read in the workspace and requires each one to be accounted for below, so adding a read without
 * deciding how it reaches the build fails here rather than shipping a wrongly-built artifact.
 *
 * Categories:
 *   forwarded — matched by an `env` pattern on this package's task, so it is passed *and*
 *               fingerprinted; changing it is a reported cache miss rather than a stale replay.
 *   uncached  — the task that reads it is `cache: false`, so it runs with the full ambient
 *               environment. Used where `env` would be unsound: `BUNDLED_BLUEPRINTS_DIR` names a
 *               directory outside the workspace, and `env` fingerprints the value, not the contents.
 *   watch     — read only to build a watch-mode file list. A cached task loads the same module and
 *               sees `undefined`, which is correct: the value decides which paths a long-lived
 *               `vitest` watch process rebuilds and reruns on, and watch mode is a package.json
 *               script run directly, with the full ambient environment. Nothing about the artifact
 *               a cached run produces depends on it.
 *   injected  — set explicitly by the build setup, never inherited. Stripping is correct here:
 *               `build-app.ts` always passes `GATEKEEPER_APP_UNMINIFIED`, and the frontend build
 *               task sets `NODE_ENV` before importing Vite.
 *   external  — read outside any vp task (release/dev tooling invoked directly), so vp never
 *               filters it.
 *   untracked — in vp's default `untrackedEnv` (`CI`, `HOME`, `PATH`, ...), so every task gets it,
 *               outside the fingerprint. Only for reads that cannot change what the task produces,
 *               or a cached run would replay another environment's result.
 */
interface ExpectedArea {
  /** Matched by an `env` pattern on the task that reads it. */
  forwarded?: string[];
  /** Read by a `cache: false` task, which runs with the full ambient environment. */
  uncached?: string[];
  /** Read only on the watch-mode path, which is a script rather than a task. */
  watch?: string[];
  /** Set explicitly by the spawning process, never inherited. */
  injected?: string[];
  /** Read outside any vp task. */
  external?: string[];
  /** In vp's default `untrackedEnv`, and unable to change the task's result. */
  untracked?: string[];
}

const EXPECTED: Record<string, ExpectedArea> = {
  "packages/gatekeeper-context": {
    forwarded: ["VITE_FRONTEND_ERROR_REPORTING"],
    injected: ["GATEKEEPER_APP_UNMINIFIED"],
  },
  "packages/gatekeeper-scheduler": {
    forwarded: ["VITE_FRONTEND_ERROR_REPORTING"],
    injected: ["GATEKEEPER_APP_UNMINIFIED"],
  },
  // The wider run of the Docs tests: `vitest.config.ts` gives its tests a longer allowance, and the
  // `test` task declares the variable.
  "packages/gatekeeper-google": {
    forwarded: ["GOOGLE_DOCS_WIDER_TESTS"],
  },
  // The live-tenant suite (`vitest.contract.config.ts`) and its sign-in and rendering tooling under
  // `scripts/` run as package.json scripts and by hand, never as vp tasks.
  "packages/gatekeeper-microsoft": {
    external: ["MICROSOFT_CONTRACT_BASE_URL", "MICROSOFT_CONTRACT_TOKENS"],
  },
  // `scripts/conformance/` runs by hand as a package.json script, never as a vp task.
  "packages/gatekeeper-cloudflare": {
    external: [
      "CLOUDFLARE_ACCOUNT_ID", "CONFORMANCE_FAILURES", "CONFORMANCE_OUT", "CONFORMANCE_RUNS",
      "CONFORMANCE_SIDE", "CONFORMANCE_TESTS", "HOME", "XDG_CONFIG_HOME",
    ],
  },
  // `build/runtime.ts` defines `process.env.NODE_ENV` as "production" for the libraries it bundles
  // into the configurator runtime; the ambient value is never read.
  "packages/configurator-ui": {
    injected: ["NODE_ENV"],
  },
  // `src/worker-inputs.ts` resolves BUNDLED_BLUEPRINTS_DIR only to name a directory for the watcher
  // and `forceRerunTriggers`. The `test` task is cached and strips it; `vitest run` never reads
  // those exports, and `pnpm test:watch` is a script, so it keeps the ambient value.
  "packages/integration-tests": {
    injected: ["WORKSHOP_INTEGRATION_PREBUILT"],
    watch: ["BUNDLED_BLUEPRINTS_DIR"],
  },
  // `cache: { env: ['VITE_*'] }` — vite's `define` inlines any VITE_-prefixed variable, so the set
  // this package can depend on is open-ended and the wildcard is the only honest declaration.
  "packages/workshop-frontend": {
    forwarded: [
      "VITE_BACKEND_HOST",
      "VITE_CF_ACCESS_MODE",
      "VITE_DEV_AUTO_LOGIN",
      "VITE_DEV_PASSWORD",
      "VITE_DEV_USERNAME",
      "VITE_FRONTEND_ERROR_REPORTING",
    ],
    injected: ["NODE_ENV"],
  },
  // Built as workshop-frontend is, with the same `VITE_*` wildcard and injected NODE_ENV.
  "packages/workshop-frontend-experimental": {
    forwarded: [
      "VITE_BACKEND_HOST",
      "VITE_DEV_AUTO_LOGIN",
      "VITE_DEV_PASSWORD",
      "VITE_DEV_USERNAME",
      "VITE_FRONTEND_ERROR_REPORTING",
    ],
    injected: ["NODE_ENV"],
  },
  // `vitest.config.ts` forwards FAST_CHECK_SEED into workerd for the property suites; the `test`
  // task declares it, as every generated test task does.
  "packages/workshop-backend": {
    forwarded: ["FAST_CHECK_SEED"],
    uncached: ["BUNDLED_BLUEPRINTS_DIR"],
  },
  // `src/view-host.ts` runs Chromium without its sandbox where `CI` is set, since ubuntu-latest
  // blocks the user namespaces the sandbox needs. The sandbox changes no test's result.
  "packages/workshop-evals": {
    untracked: ["CI"],
  },
  // `build-gatekeeper-configurator.ts` is covered in detail by
  // build-gatekeeper-configurator.test.ts, which pins its reads against the shared task's `env`.
  // `build-release.ts`, `run-dev-server.ts`, `run-local.ts` and `preview/` are invoked directly,
  // never as vp tasks.
  // Every cached watchdogged task declares the timeout policy via TESTS_WITH_TIMEOUT_ENV;
  // vitest-task.test.ts pins the shared declaration.
  // `property-runs.ts` reads FAST_CHECK_SEED inside the `test` task of whichever package runs a
  // property suite. Every generated test task declares it, which vitest-task.test.ts pins too.
  scripts: {
    forwarded: [
      "FAST_CHECK_SEED",
      "TESTS_WITH_TIMEOUT_DISABLE", "TESTS_WITH_TIMEOUT_IDLE_SECONDS",
      "TESTS_WITH_TIMEOUT_MAX_SECONDS", "VITE_FRONTEND_ERROR_REPORTING",
    ],
    external: [
      "ADMINS", "CF_ACCESS_AUD", "CF_ACCESS_ISS", "CF_AI_GATEWAY", "CF_AI_GATEWAY_ACCOUNT_ID",
      "CF_AI_GATEWAY_API_TOKEN", "CF_AI_GATEWAY_PROVIDERS", "CF_AI_GATEWAY_USE_BINDING",
      "CI_COMMIT_SHA", "CI_PIPELINE_IID", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN",
      "CLOUDFLARE_OS_DEPLOYMENT", "GITHUB_REPOSITORY", "GITHUB_TOKEN", "PREVIEW_ADMIN_CONFIG_SEED", "PREVIEW_ADMINS",
      "PREVIEW_FLAGSHIP_APP_ID",
      "PREVIEW_GITHUB_CLIENT_ID", "PREVIEW_GITHUB_CLIENT_SECRET", "PREVIEW_NAME", "PREVIEW_PR_NUMBER",
      "PREVIEW_WORKERS_DEV_HOST", "PREVIEW_WRANGLER", "SUPER_ADMINS", "VITE_BACKEND_HOST",
      // Read by `vp/concurrency.ts` in the wrapper before `vp` starts, never inside a task.
      "VP_RUN_CONCURRENCY_LIMIT",
    ],
  },
};

/**
 * The categories above, listed so a typo in one is an error rather than a silent hole. `EXPECTED` is
 * hand-maintained rather than a tool-updatable snapshot on purpose -- the point of this file is to
 * force a decision about how a new variable reaches the build, and an `--update` flag would let that
 * decision be skipped with one command. But hand-maintained means typo-prone: only the accounting
 * assertion reads every category, so `forwared:` would still balance the totals while quietly
 * exempting those variables from the check that their task declares them. Verified: before this
 * guard existed, that typo left all three assertions green.
 */
const CATEGORIES = new Set(["forwarded", "uncached", "injected", "external", "watch", "untracked"]);

const SKIP = /node_modules|__tests__|\.test\.|\.wrangler|[/\\](dist|dist-app|generated)[/\\]/;
// Vite's own compile-time constants, not process environment.
const VITE_BUILTINS = new Set(["DEV", "PROD", "MODE", "SSR", "BASE_URL", "LEGACY"]);
const ENV_OBJECTS = String.raw`process\.env|import\.meta\.env|loadEnv\([^)]*\)`;
const READ_PATTERNS = [
  /process\.env\.([A-Z][A-Z0-9_]*)/g,
  // Property access on a `loadEnv()` result or on `import.meta.env`.
  /\.(VITE_[A-Z0-9_]+)/g,
  new RegExp(String.raw`(?:${ENV_OBJECTS})\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]`, "g"),
];
const DESTRUCTURE_PATTERN =
  new RegExp(String.raw`\{([^{}]*)\}\s*=\s*(?:${ENV_OBJECTS})`, "g");

function sourceFiles(directory: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (SKIP.test(path)) continue;
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(mjs|ts|tsx|js)$/.test(entry.name)) out.push(path);
  }
  return out;
}

/**
 * Build-time env names read under `directory`.
 *
 * Deliberately scans raw source, comments included, where `declarationsIn` strips them: the two
 * directions of error are not symmetric. Over-discovering a read costs one line in EXPECTED, while
 * missing one is the silent bug this file exists to prevent — and stripping `//` would truncate any
 * line whose string happens to contain it. Reading a *declaration* out of a comment is the dangerous
 * direction, so only that side strips.
 */
function readsUnder(directory: string): Set<string> {
  const names = new Set<string>();
  const add = (name: string) => {
    if (/^[A-Z][A-Z0-9_]*$/.test(name) && !VITE_BUILTINS.has(name)) names.add(name);
  };
  for (const file of sourceFiles(directory)) {
    const source = readFileSync(file, "utf8");
    for (const pattern of READ_PATTERNS) {
      for (const match of source.matchAll(pattern)) add(match[1]);
    }
    for (const match of source.matchAll(DESTRUCTURE_PATTERN)) {
      for (const binding of match[1].split(",")) {
        add(binding.trim().match(/^[A-Za-z_$][A-Za-z0-9_$]*/)?.[0] ?? "");
      }
    }
  }
  return names;
}

// Comments in these files quote the very syntax being searched for — workshop-backend's explains why
// it is `cache: false` "rather than `cache: { env: ['BUNDLED_BLUEPRINTS_DIR'] }`" — so scanning raw
// source both reads declarations out of prose and lets a deleted one keep passing. Strip comments
// first: only those opening a line or after whitespace, so a glob such as '!dist/**' or a URL in a
// string is not taken for one.
const stripComments = (source: string) =>
  source.replaceAll(/(^|\s)\/\*[\s\S]*?\*\//g, "$1").replaceAll(/(^|\s)\/\/.*$/gm, "$1");

/** The `env` patterns declared by any task in `directory`'s Vite+ config, and its `cache: false`. */
function declarationsIn(directory: string): { patterns: Set<string>; hasUncachedTask: boolean } {
  const patterns = new Set<string>();
  let hasUncachedTask = false;
  for (const file of readdirSync(directory).filter(name => /^vite.*\.config\.ts$/.test(name))) {
    const source = stripComments(readFileSync(join(directory, file), "utf8"));
    if (/cache:\s*false/.test(source)) hasUncachedTask = true;
    // A generated test task declares the shared list, which is not spelled out in the config.
    if (/\b(vitestTask\w*|withVitestTask)\(/.test(source)) {
      for (const name of vitestTask("vitest run").cache.env) patterns.add(name);
    }
    for (const block of source.matchAll(/env:\s*\[([^\]]*)\]/g)) {
      for (const entry of block[1].matchAll(/["']([A-Z0-9_*]+)["']/g)) patterns.add(entry[1]);
    }
  }
  return { patterns, hasUncachedTask };
}

const matches = (name: string, pattern: string) =>
  new RegExp(`^${pattern.split("*").map(part => part.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`)
    .test(name);

describe("build-time env passthrough", () => {
  // These double as the keys compared against EXPECTED, so they are built with `/` rather than
  // `join`, whose separator is platform-dependent. Forward slashes still resolve as paths on Windows.
  const areas = ["scripts", ...readdirSync("packages", { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => `packages/${entry.name}`)];

  it("uses only known categories", () => {
    for (const [area, groups] of Object.entries(EXPECTED)) {
      for (const category of Object.keys(groups)) {
        assert.ok(
          CATEGORIES.has(category),
          `${area} uses unknown category "${category}" in EXPECTED. Known: ` +
            `${[...CATEGORIES].join(", ")}. A misspelled category still balances the accounting ` +
            "assertion, so its variables would go unchecked.");
      }
    }
  });

  it("accounts for every build-time env read in the workspace", () => {
    const discovered = Object.fromEntries(
      areas
        .filter(area => statSync(area).isDirectory())
        .map(area => [area, [...readsUnder(area)].toSorted()])
        .filter(([, names]) => names.length > 0));

    const expected = Object.fromEntries(
      Object.entries(EXPECTED).map(([area, groups]) => [
        area,
        Object.values(groups).flat().toSorted(),
      ]));

    assert.deepEqual(
      discovered, expected,
      "the build-time env surface changed. Add each new variable to EXPECTED in this file under " +
        "the category describing how it reaches the build — and if that category is `forwarded`, " +
        "add it to the task's `env` too, or a cached run will silently drop it.");
  });

  it("declares every forwarded variable on the task that reads it", () => {
    for (const [area, groups] of Object.entries(EXPECTED)) {
      // `scripts/` has a `vite.config.ts`, but its only task is `test`. The forwarded read here is
      // `build-gatekeeper-configurator.ts`'s, and the task that runs *that* is the gatekeepers'
      // `build:configurator` -- which is the only place the `env` declaration would do anything. So
      // there is nothing for `declarationsIn` to find on this side, and the declaration is pinned by
      // build-gatekeeper-configurator.test.ts against the shared task's `env` instead.
      if (area === "scripts") continue;
      const { patterns } = declarationsIn(area);
      for (const name of groups.forwarded ?? []) {
        assert.ok(
          [...patterns].some(pattern => matches(name, pattern)),
          `${area} reads ${name} at build time but no task there declares it in \`env\` ` +
            `(declared: ${[...patterns].toSorted().join(", ") || "none"}). A cached run drops it.`);
      }
    }
  });

  it("keeps the tasks behind `uncached` variables actually uncached", () => {
    for (const [area, groups] of Object.entries(EXPECTED)) {
      if (!groups.uncached?.length) continue;
      assert.ok(
        declarationsIn(area).hasUncachedTask,
        `${area} relies on an uncached task to receive ${groups.uncached.join(", ")}, but no task ` +
          "there sets `cache: false`. Either declare the variables in `env` or restore `cache: false`.");
    }
  });
});
