// How CF OS uses Cloudflare's API: the connection types, what needs a person's
// approval, reply checks and error advice. Paths and permissions stay in
// Cloudflare's API description, and upstream-metadata.test.ts compares our calls
// with both.
import type {
  GatekeeperResponseShapeSpec,
  OperationRoute,
  PlatformRoute,
  SliceMetadataSpec,
} from "./types";

/** Something a user can connect, and the scopes to ask for when they do. */
export interface ConnectionType {
  readonly title: string;
  readonly description: string;
  readonly urlPattern: string;
  readonly scopes: readonly string[];
}

const DASHBOARD = "https://dash.cloudflare.com";
export const OBSERVABILITY_SCOPE = "workers-observability.read";
/** Reads anything about a Worker except its source. */
export const WORKER_METADATA_SCOPE = "workers-scripts.metadata_read";
const TELEMETRY = [OBSERVABILITY_SCOPE, WORKER_METADATA_SCOPE];
const READ_WORKER = [WORKER_METADATA_SCOPE, "workers-scripts.content_read"];

export const CF_CONNECTIONS = {
  "account-observability": {
    title: "Cloudflare account observability",
    description: "Query logs, metrics, invocations, and traces across an account's Workers.",
    urlPattern: `${DASHBOARD}/:accountId/workers-and-pages/observability`,
    scopes: TELEMETRY,
  },
  "worker-observability": {
    title: "Cloudflare Worker observability",
    description: "Query logs, metrics, invocations, and traces for one Worker.",
    urlPattern: `${DASHBOARD}/:accountId/workers/services/view/:workerName/production/observability`,
    scopes: TELEMETRY,
  },
  "worker-script": {
    title: "Cloudflare Worker",
    description: "Read the settings, source code, versions, and deployments of one Worker.",
    urlPattern: `${DASHBOARD}/:accountId/workers/services/view/:scriptName`,
    scopes: READ_WORKER,
  },
  // The dashboard's code editor, because scopes are asked for per type: someone
  // who only wants to read a Worker isn't asked to let Workshop edit every Worker
  // in the account. Unlike `workers-scripts.write`, `edit` can't delete one.
  "worker-script-deploy": {
    title: "Cloudflare Worker (read and deploy)",
    description:
      "Read one Worker, and upload, deploy and roll back its versions. An agent asks you each time; " +
      "a gadget you've accepted may not.",
    urlPattern: `${DASHBOARD}/:accountId/workers/services/edit/:scriptName/production`,
    scopes: [...READ_WORKER, "workers-scripts.edit"],
  },
} satisfies Readonly<Record<string, ConnectionType>>;

const WORKERS_OBSERVABILITY_ERROR_CODES = {
  "10104": {
    kind: "missing_permission",
    action: "reconnect_token",
    summary:
      "Cloudflare rejected the Workers observability request because the OAuth token lacks permission for this Worker or account (code 10104).",
    steps: [
      "Reconnect Cloudflare so the OAuth grant includes Workers Observability Read scope.",
      "Verify your Cloudflare user role grants access to this account's Workers telemetry.",
    ],
  },
} as const;

/** Error advice, by the part of the API a call belongs to. */
export const CF_SLICES = {
  "account-observability": {
    id: "account-observability",
    title: "Cloudflare Account Observability",
    remediation: {
      dashboardPath: "/{account_id}/workers-and-pages/observability",
      requiredPermissions: ["Account: Workers Observability: Read"],
      enablementSummary:
        "Workers Observability must be enabled on the target Worker (observability.enabled = true) and the account must allow telemetry reads.",
      enablementSteps: [
        "Open Workers Observability in the Cloudflare Dashboard for this account.",
        "Ensure observability logging is enabled on the target Worker and the account is authorized for reading logs.",
        "Reconnect your Cloudflare account in the Gatekeeper if the OAuth grant lacks Workers Observability Read scope.",
      ],
      errorCodes: WORKERS_OBSERVABILITY_ERROR_CODES,
    },
  },

  "worker-observability": {
    id: "worker-observability",
    title: "Cloudflare Worker Observability",
    remediation: {
      dashboardPath: "/{account_id}/workers/services/view/{worker_name}/production/observability",
      requiredPermissions: ["Account: Workers Observability: Read"],
      enablementSummary:
        "Workers Observability must be enabled for this Worker and the token must grant Workers Observability Read scope.",
      enablementSteps: [
        "Open the Worker's Observability tab in the Cloudflare Dashboard.",
        "Ensure observability logging is enabled on the Worker.",
        "Reconnect Cloudflare if the token lacks Workers Observability Read scope.",
      ],
      errorCodes: WORKERS_OBSERVABILITY_ERROR_CODES,
    },
  },

  "worker-script": {
    id: "worker-script",
    title: "Cloudflare Worker Script",
    remediation: {
      dashboardPath: "/{account_id}/workers-and-pages",
      requiredPermissions: ["Account: Workers Scripts: Read (Edit to upload or deploy)"],
      enablementSummary:
        "Workers must be initialized on the account (workers.dev subdomain / Workers plan) and the token must have Workers Scripts permissions.",
      enablementSteps: [
        "Open Workers & Pages in the Cloudflare Dashboard for this account.",
        "Confirm Workers is initialized and within your plan's script limit.",
        "Reconnect Cloudflare with access to Workers Scripts.",
      ],
      errorCodes: {
        "10023": {
          kind: "missing_permission",
          action: "reconnect_token",
          summary: "Cloudflare rejected the Worker request because the credential is not authorized for this action (code 10023).",
          steps: [
            "Reconnect Cloudflare to grant access to Workers Scripts.",
            "Verify your Cloudflare user role permits managing Workers on this account.",
          ],
        },
        "100103": {
          kind: "quota_exceeded",
          action: "check_input",
          summary: "This Worker has reached the maximum number of tags allowed (code 100103).",
          steps: ["Reduce the number of tags on the Worker and retry."],
        },
        "10007": {
          kind: "resource_not_found",
          action: "check_input",
          summary: "The target Worker script does not exist in this Cloudflare account (code 10007).",
          steps: ["Verify the Worker script name in Workers & Pages and confirm it has been deployed."],
        },
        "10021": {
          kind: "invalid_request",
          action: "check_input",
          summary: "Cloudflare rejected the Worker request because the payload or module source failed validation (code 10021).",
          steps: ["Review the Worker request fields, settings, or uploaded module source for invalid values, syntax errors, or unsupported runtime constructs and retry."],
        },
        "100146": {
          kind: "resource_not_found",
          action: "check_input",
          summary: "The target Worker version ID does not exist for this Worker script (code 100146).",
          steps: ["Call listVersions to retrieve valid immutable version UUIDs for this Worker script."],
        },
        "10071": {
          kind: "resource_not_found",
          action: "check_input",
          summary: "The target Worker version ID does not exist for this Worker (code 10071).",
          steps: ["Call listVersions to retrieve valid immutable version UUIDs for this Worker."],
        },
        "10222": {
          kind: "resource_not_found",
          action: "check_input",
          summary: "This Worker has no versions yet (code 10222).",
          steps: ["Upload a first version with uploadVersion, then retry."],
        },
        "10220": {
          kind: "invalid_request",
          action: "check_input",
          summary: "Cloudflare refused this version because the Worker's secrets have changed since it was deployed (code 10220).",
          steps: [
            "Do not retry: the same request will be refused again.",
            "Ask the user to review the changed secrets and confirm the rollback in the Cloudflare dashboard, or upload the older code as a new version.",
          ],
        },
        "10210": {
          kind: "invalid_request",
          action: "check_input",
          summary: "Cloudflare rejected the Worker deployment request because one or more target version IDs or deployment parameters are invalid (code 10210).",
          steps: [
            "Call listVersions to verify every target versionId exists for this Worker script and is deployable.",
            "Confirm version split percentages are each between 0 and 100 (inclusive) and sum to 100, then retry deployVersion.",
          ],
        },
      },
    },
  },
} satisfies Readonly<Record<string, SliceMetadataSpec>>;

const COLLECTION: GatekeeperResponseShapeSpec = { resultShape: { kind: "array" } };
const WORKER: GatekeeperResponseShapeSpec = {
  resultShape: {
    kind: "object",
    requiredFields: ["id"],
    fieldPatterns: { id: "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$" },
  },
};
const UUID_OBJECT: GatekeeperResponseShapeSpec = {
  resultShape: { kind: "object", requiredFields: ["id"], fieldTypes: { id: "uuid" } },
};

/** What the client must know about a call that its generated type can't say. */
export const CF_OPERATIONS: Readonly<Record<string, OperationRoute>> = {
  // The query saves its results unless it asks for a dry run. The other two only read.
  "POST /accounts/{account_id}/workers/observability/telemetry/query": {
    slice: "account-observability",
    access: "dynamic",
    openapiClient: false,
  },
  "POST /accounts/{account_id}/workers/observability/telemetry/keys": {
    slice: "account-observability",
    access: "read",
    openapiClient: false,
  },
  "POST /accounts/{account_id}/workers/observability/telemetry/values": {
    slice: "account-observability",
    access: "read",
    openapiClient: false,
  },
  "GET /accounts/{account_id}/workers/scripts/{script_name}/deployments": {
    slice: "worker-script",
    responseShape: {
      resultShape: {
        kind: "object",
        requiredFields: ["deployments"],
        fieldTypes: { deployments: "array" },
      },
    },
  },
  "POST /accounts/{account_id}/workers/scripts/{script_name}/deployments": {
    slice: "worker-script",
    // Changes what the Worker's visitors get.
    approval: "person",
    responseShape: UUID_OBJECT,
  },
  "GET /accounts/{account_id}/workers/workers/{worker_id}": {
    slice: "worker-script",
    responseShape: WORKER,
  },
  "GET /accounts/{account_id}/workers/workers/{worker_id}/versions": {
    slice: "worker-script",
    responseShape: COLLECTION,
  },
  "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}": {
    slice: "worker-script",
    responseShape: UUID_OBJECT,
  },
  "POST /accounts/{account_id}/workers/workers/{worker_id}/versions": {
    slice: "worker-script",
    // Can run at a preview URL straight away, with the Worker's real bindings and secrets.
    approval: "person",
    responseShape: UUID_OBJECT,
  },
};

/** Reads that belong to no resource: sign-in and the pickers. */
export const CF_PLATFORM_OPERATIONS: Readonly<Record<string, PlatformRoute>> = {
  "GET /accounts": { responseShape: { ...COLLECTION, resultPresence: "optional" } },
  "GET /user": {
    responseShape: {
      resultPresence: "optional",
      resultShape: { kind: "object", requiredFields: ["id"], fieldTypes: { id: "non-empty-string" } },
    },
  },
  "GET /accounts/{account_id}/workers/scripts-search": { responseShape: COLLECTION },
};
