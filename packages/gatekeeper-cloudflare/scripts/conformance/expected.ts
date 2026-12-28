// Where our shell differs from `cf` on purpose. A difference that is not here is
// a problem, and so is a row that no command needs any more.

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

export type Difference = {
  /** The scripts it covers. The first row that matches is the one that counts. */
  command: RegExp;
  reason: string;
  /** Not on purpose: to be fixed, and the row removed. */
  gap?: true;
} & (
  | /** Fails with this text, and sends no change. */ { refused: string; hint?: string }
  | /** Sends nothing until approved, and then what `cf` sends. */ { queued: "as cf" }
  | /** The same for a command that only our shell has. */ { queued: "ours only" }
  | /** Prints `[hidden]` for these JSON fields, and is otherwise the same. */ { hides: string[] }
  | /** Sends these JSON fields too, and is otherwise the same. */ { adds: Record<string, unknown> }
);

export const DIFFERENCES: Difference[] = [
  {
    command: /(workers|secrets|deployments|versions)'? '?delete/,
    reason: "Deletes are refused at once, before cf asks for --force or looks anything up",
    refused: "is not a change this connection offers",
  },
  {
    command: /--bypass-deployment-checks/,
    reason: "The flag skips Cloudflare's own safety checks",
    refused: "the query cannot set force",
  },
  {
    command: /deployments'? '?create.*"percentage":(?!100\b)/,
    reason: "Splitting visitors between versions is not offered yet",
    refused: "A deployment here has to send 100% of visitors to one version",
  },
  {
    command: /deployments'? '?create/,
    reason: "Changes what visitors get, so the user approves it first",
    queued: "as cf",
  },
  {
    command: /upload-version/,
    reason: "Uploads code without the local build that cf needs",
    queued: "ours only",
  },
  {
    command: /versions'? '?(get|list)/,
    reason: "Variables can hold credentials",
    hides: ["text", "json", "jwt", "key_base64", "key_jwk"],
  },
  {
    command: /versions'? '?create|cf '?deploy\b/,
    reason: "Builds on a local machine",
    refused: "To upload Worker code, run `upload-version`",
  },
  {
    command: /workers'? '?secrets/,
    reason: "Secrets cannot be listed or changed",
    refused: "this connection offers",
  },
  {
    command: /"dry":true.*telemetry query|telemetry query.*"dry":true|telemetry keys/,
    reason: "Cloudflare would also search the logs of other products",
    adds: { datasets: ["cloudflare-workers"] },
  },
  {
    command: /telemetry query(?!.*(--dry|"dry":true))/,
    reason: "Cloudflare would save the query to the account",
    refused: 'unless its body has "dry": true',
  },
  {
    command: /cf '?(workers-for-platforms|observability|kv|auth)/,
    reason: "Not a product this connection covers",
    refused: "is not available in this shell",
  },
];

/** Tests that fail with the published `cf` too, so say nothing about our shell. */
export const FAILS_UPSTREAM: { reason: string; tests: string[] }[] = [
  {
    reason: "They answer a prompt or pipe a value by replacing parts of cf's own build",
    tests: [
      "delete.test.ts > delete should delete an entire service by name",
      "delete.test.ts > delete should delete a service using positional name argument",
      'delete.test.ts > delete shouldn\'t delete when the user says "no"',
      "deploy/core.test.ts > deploy authentication aborts in interactive mode when the terms are not accepted",
      "secret.test.ts > workers secrets delete should delete a secret",
      "secret.test.ts > workers secrets delete should delete a secret which name includes special characters",
      "secret.test.ts > workers secrets update interactive should prompt for the secret value when --text is missing",
      "secret.test.ts > workers secrets update non-interactive should create a secret, from piped input",
      "secret.test.ts > workers secrets update non-interactive should error if the piped input fails",
      "secret.test.ts > workers secrets update non-interactive should trim stdin secret value, from piped input",
      "versions/secrets/delete.test.ts > versions secret delete can delete a new secret (interactive)",
    ],
  },
  {
    reason: "They replace the version that cf's own build prints",
    tests: [
      "version.test.ts > version should output current version if !isTTY calling with `--version` flag",
      "version.test.ts > version should output current version if !isTTY calling with `-v` flag",
    ],
  },
  {
    reason: "It checks which address cf calls, and we give cf our own",
    tests: [
      "deploy/core.test.ts > deploy authentication with temporary preview accounts provisions the preview account against the staging API and caches it per-environment",
    ],
  },
];
