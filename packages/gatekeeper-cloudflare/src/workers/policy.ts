// What this gatekeeper decides about Cloudflare's API, for the shared HTTP gate: what a connection
// reaches, which changes it offers, what it hides, and what the user reads. `pnpm generate:routes`
// checks it against the API's schema. Corrections to the schema itself go in schema-corrections.json.

import type { AnyPolicy } from "@gadgets/gatekeeper-http/policy";
import { deployment } from "./deployments";
import { subresourceId } from "./resources";
import { upload } from "./upload";

export const API_ORIGIN = "https://api.cloudflare.com";
export const API_BASE_PATH = "/client/v4";

const WORKERS = "/accounts/{account_id}/workers";
const TELEMETRY = `${WORKERS}/observability/telemetry`;

export const WORKER = `GET ${WORKERS}/workers/{worker_id}`;
export const CONTENT = `GET ${WORKERS}/scripts/{script_name}/content/v2`;
export const TELEMETRY_QUERY = `POST ${TELEMETRY}/query`;
export const TELEMETRY_KEYS = `POST ${TELEMETRY}/keys`;
export const TELEMETRY_VALUES = `POST ${TELEMETRY}/values`;
export const CREATE_DEPLOYMENT = `POST ${WORKERS}/scripts/{script_name}/deployments`;
/** What a script uploads to. Cloudflare keeps bindings of the latest upload only there. */
export const UPLOAD = `POST ${WORKERS}/scripts/{script_name}/versions`;
/** What the gate sends an upload to, by permanent ID. */
export const CREATE_VERSION = `POST ${WORKERS}/workers/{worker_id}/versions`;

/** The only logs a connection covers. Left open, a search also reads those of other products. */
export const LOG_DATASETS = ["cloudflare-workers"];

/** File types an upload may hold: ones an approval card can show as text. */
export const FILE_TYPES = ["application/javascript+module", "text/plain", "application/source-map"];

/** The most one upload may hold. All of it is stored until the user decides. */
export const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;

/** Each file is stored, and has its own line on the approval card. */
export const MAX_UPLOAD_FILES = 200;

/** A read about one Worker, which its path names or gives the ID of. */
const ABOUT_WORKER = { subresources: "everyRead", providerErrors: true } as const;
const BY_NAME = { ...ABOUT_WORKER, unbound: { worker_id: "The pin holds the name to its ID." } };
const BY_ID = { ...ABOUT_WORKER, unbound: { script_name: "The pin holds the ID to its name." } };

/** Names that only look like a credential, or that the schema says are never sent back. */
const waive = (why: string, ...names: string[]) => Object.fromEntries(names.map((name) => [`*.${name}`, why]));
const STRATEGY = waive("How a deployment replaces running code.", "code_update_strategy");
const MOVED = waive("The name of a class or a Worker.", "renamed_to", "transferred_to");
const MIGRATIONS = waive(
  "Names of Durable Object classes and of migrations.",
  "new_tag", "old_tag", "steps", "new_classes", "new_sqlite_classes", "deleted_classes",
  "renamed_classes", "transferred_classes", "from", "to", "from_script",
);
const SECRET_NAME = waive("The name of a secret. Its value is never sent back.", "secret_name");
const VERSION_FIELDS = { ...MIGRATIONS, ...MOVED, ...SECRET_NAME };

/**
 * By path and not by name, because log entries are whatever a Worker logged: a field called `key` or
 * `token` in one stays hidden.
 */
const LOG_FIELD_NAMES = Object.fromEntries(
  [
    "agents[].inputTokens", "agents[].outputTokens",
    "calculations[].aggregates[].groups[].key", "calculations[].series[].data[].groups[].key",
    "compare[].aggregates[].groups[].key", "compare[].series[].data[].groups[].key",
    "events.fields[].key", "run.query.parameters.calculations[].key",
    "run.query.parameters.calculations[].keyType", "run.query.parameters.filters[].key",
    "run.query.parameters.havings[].key",
  ].map((path) => [`result.${path}`, "The name of a log field, or a count."]),
);

/** Logs take access of their own, which covers the whole account. */
const LOGS = [
  ({ path }: { path: Readonly<Record<string, string>> }) => [
    subresourceId({ accountId: path.account_id!, logs: true }),
  ],
] as const;
const OF_LOGS = { subresources: LOGS, providerErrors: { subresources: LOGS } };

/** The Workers in a list, by permanent ID. A name can pass to another Worker. */
const listed = (field: string) => [{ account: "path:account_id", worker: `response:result[].${field}` }] as const;

/** What a telemetry query has to say for it to only read. */
export const NOT_DRY = 'A telemetry query is saved to the account unless its body has "dry": true';

/**
 * The only routes a script may read. One belongs here if the user would let every collaborator who
 * can read the same thing in Cloudflare see all of it, beyond the fields we hide. A title is a noun,
 * because the chat puts "Read" in front of it.
 *
 * `everyRead` reports the account alone. gate.ts adds the Worker, which most answers do not name by
 * its permanent ID, and whether they show its code.
 */
const reads: AnyPolicy["reads"] = {
  // The first list's `id` is the name.
  [`GET ${WORKERS}/scripts`]: { title: "Your Workers", providerErrors: "everyRead", subresources: listed("tag"), waive: MOVED },
  [`GET ${WORKERS}/scripts-search`]: { title: "Your Workers", providerErrors: "everyRead", subresources: listed("id") },
  [`GET ${WORKERS}/workers`]: { title: "Your Workers", providerErrors: "everyRead", subresources: listed("id") },
  [`GET ${WORKERS}/scripts/{script_name}`]: {
    ...BY_NAME, title: 'Source code of Worker "{script_name}"', text: true,
  },
  [CONTENT]: {
    ...BY_NAME, title: 'Source code of Worker "{script_name}"', text: true,
  },
  [`GET ${WORKERS}/scripts/{script_name}/deployments`]: {
    ...BY_NAME, title: 'Live version of Worker "{script_name}"', waive: STRATEGY,
  },
  [`GET ${WORKERS}/scripts/{script_name}/deployments/{deployment_id}`]: {
    ...BY_NAME, title: 'A deployment of Worker "{script_name}"', waive: STRATEGY,
  },
  [`GET ${WORKERS}/scripts/{script_name}/schedules`]: {
    ...BY_NAME, title: 'Schedule of Worker "{script_name}"',
  },
  [`GET ${WORKERS}/scripts/{script_name}/script-settings`]: {
    ...BY_NAME, title: 'Settings of Worker "{script_name}"',
  },
  [`GET ${WORKERS}/scripts/{script_name}/settings`]: {
    ...BY_NAME, title: 'Settings of Worker "{script_name}"',
    waive: { ...VERSION_FIELDS, ...waive("Durable Object classes, by name.", "exports", "migrations") },
  },
  [`GET ${WORKERS}/scripts/{script_name}/subdomain`]: {
    ...BY_NAME, title: 'Public address of Worker "{script_name}"',
  },
  [`GET ${WORKERS}/scripts/{script_name}/versions/{version_id}`]: {
    ...BY_NAME, title: 'A version of Worker "{script_name}"',
    waive: { ...MOVED, ...SECRET_NAME },
  },
  // By the ID in the answer, since the path may have the name.
  [WORKER]: {
    ...BY_ID, title: 'Settings of Worker "{worker_id}"',
    // About the account alone: a name that leads to no Worker must not shut collaborators out.
    providerErrors: { subresources: [({ path }) => [subresourceId({ accountId: path.account_id! })]] },
    subresources: [{ account: "path:account_id", worker: "response:result.id" }],
  },
  [`GET ${WORKERS}/workers/{worker_id}/versions`]: {
    ...BY_ID, title: 'Versions of Worker "{worker_id}"',
    waive: VERSION_FIELDS,
  },
  [`GET ${WORKERS}/workers/{worker_id}/versions/latest`]: {
    ...BY_ID, title: 'A version of Worker "{worker_id}"',
    waive: VERSION_FIELDS,
  },
  [`GET ${WORKERS}/workers/{worker_id}/versions/{version_id}`]: {
    ...BY_ID, title: 'A version of Worker "{worker_id}"',
    waive: VERSION_FIELDS,
  },
  [`GET ${WORKERS}/observability/issues`]: { ...OF_LOGS, title: "Worker errors" },
  [`GET ${WORKERS}/observability/issues/summary`]: { ...OF_LOGS, title: "Summary of Worker errors" },
  [`GET ${WORKERS}/observability/issues/{issueId}`]: { ...OF_LOGS, title: "A Worker error" },
  [TELEMETRY_QUERY]: {
    ...OF_LOGS, title: "Worker logs", waive: LOG_FIELD_NAMES,
    unbound: {
      script_name: "telemetry.ts limits the search to the Worker.",
      worker_id: "telemetry.ts keeps only logs of the Worker's own versions.",
    },
    check: ({ body }) =>
      (body as unknown as { dry?: unknown }).dry === true
        ? undefined
        : { refuse: NOT_DRY },
  },
  [TELEMETRY_KEYS]: { ...OF_LOGS, title: "Searchable log fields", waive: { "result[].key": "The name of a log field." } },
  [TELEMETRY_VALUES]: { ...OF_LOGS, title: "Values of a log field", waive: { "result[].key": "The name of a log field." } },
};

const writes = { [CREATE_DEPLOYMENT]: deployment, [CREATE_VERSION]: upload } as AnyPolicy["writes"];

const shared = {
  provider: "Cloudflare",
  baseUrl: `${API_ORIGIN}${API_BASE_PATH}`,
  bind: ["account_id", "script_name", "worker_id"],
  // A name can pass to another Worker once the first is deleted.
  pin: { script_name: { read: WORKER as `GET /${string}`, from: "response:result.name" } },
  // Values of variables, which often hold a key, and in logs the headers of a request.
  redact: ["json", "text", "key_base64", "key_jwk", "jwt", "headers"],
  reads,
  writes,
} satisfies Partial<AnyPolicy>;

export const policy: AnyPolicy = { ...shared, everyRead: [{ account: "binding:account_id" }] };

/**
 * For a connection to one Worker. Its reads name that Worker and not the account, which someone who
 * may see only the Worker could not be shown to have access to.
 */
export const workerPolicy: AnyPolicy = {
  ...shared,
  everyRead: [{ account: "binding:account_id", worker: "binding:worker_id" }],
};
