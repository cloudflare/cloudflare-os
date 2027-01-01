// Which of upstream's tests say something about what this gatekeeper offers.

/** Upstream test files to run, under `packages/wrangler-tests/src/__tests__`. */
export const SUITES = [
  "versions/**/*.test.ts",
  "deployments.test.ts",
  "deploy/core.test.ts",
  "delete.test.ts",
  "index.test.ts",
  "rollback.test.ts",
  "secret.test.ts",
  "tail.test.ts",
  "version.test.ts",
  "worker-namespace.test.ts",
];

/**
 * Tests of something the gatekeeper does not offer, so a difference in how one ends is reported and
 * does not fail the run. They still run, and their commands are still compared. This is not a place
 * for a command that an agent could use here: fix the difference instead.
 */
export const OUT_OF_SCOPE = [
  {
    test: "deploy authentication with temporary preview accounts",
    // `--temporary-account` makes a new Cloudflare account for someone who has none. A connection is
    // to one existing account, and the gate refuses the request: see `shell.test.ts`.
    why: "makes a new account, and a connection is to an existing one",
    // `cf` writes the account to a file that only its owner may read (0600, which is 384). A
    // Worker's files have no permissions and always say 0644 (420). Nothing outlives the script.
    known: "expected 420 to be 384",
  },
];
