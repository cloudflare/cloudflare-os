/**
 * Declarative Cloudflare Gatekeeper policy config (`policy.config.ts`).
 *
 * Mirrors `cloudflare.config.ts` (`defineGadgetsWorker`): pure TypeScript data
 * checked by `tsc`, validated fail-closed against the pinned OpenAPI spec via
 * `@cloudflare/forge`, and compiled into `src/metadata/generated/cf-catalog.ts`.
 *
 * Run `pnpm --filter @gadgets/cloudflare-gatekeeper run compile:metadata` after
 * editing this file. Never add functions, runtime imports, or `POLICY_TODO`
 * placeholders to the exported object — the compiler rejects non-data values
 * and unfilled blanks fail-closed.
 */

import {
  defineGatekeeperPolicy,
  type ResourceUrlParamSpec,
} from "@gadgets/gatekeeper-kit/policy";

const DASH_ORIGIN = "https://dash.cloudflare.com";
const WORKER_ADMIN_GRANT_URL = `${DASH_ORIGIN}/workers-and-pages/admin`;

const ACCOUNT_ID_PARAM: ResourceUrlParamSpec = {
  name: "accountId",
  pattern: "^[a-f0-9]{32}$",
  flags: "i",
  normalize: "lowercase",
};

const SCRIPT_NAME_PARAM: ResourceUrlParamSpec = {
  name: "scriptName",
  pattern: "^[a-z0-9_][a-z0-9_-]{0,254}$",
  flags: "i",
};

const WORKER_ACCEPTED_PARENT_URLS = [
  "/{accountId}/workers-and-pages",
  "/{accountId}",
  "/{accountId}/workers-and-pages/observability",
  "/{accountId}/workers/services/view/{scriptName}",
  "/{accountId}/workers/services/view/{scriptName}/production/observability",
] as const;

const WORKER_ADMIN_SCOPES = ["workers-scripts.admin"] as const;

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

export default defineGatekeeperPolicy({
  overlay: "1.0.0",
  // `workers_env` accepts the same secret-bearing binding payloads as `workers_bindings`
  // keyed by binding name, but upstream `workers_env_binding_item` declares only `type`
  // with `additionalProperties: true` and omits `x-sensitive` annotations.
  sensitiveSchemas: ["workers_env"],
  // Cloudflare's direct-upload docs define `metadata.assets.jwt` on multipart version uploads,
  // but the pinned upstream OpenAPI spec omits `assets` from `workers_version-post.content['multipart/form-data'].schema.properties.metadata`.
  schemaTransforms: [
    {
      kind: "patchSchema",
      target:
        "$.components.requestBodies['workers_version-post'].content['multipart/form-data'].schema.properties.metadata.properties",
      update: {
        assets: {
          $ref: "#/components/schemas/workers_assets",
        },
      },
      description:
        "Add documented metadata.assets ($ref workers_assets, including sensitive static-assets completion jwt) to multipart Workers version uploads.",
    },
    {
      kind: "removeOperationParameter",
      path: "/accounts/{account_id}/workers/scripts/{script_name}",
      method: "delete",
      parameterName: "force",
      parameterIn: "query",
      description:
        "Remove cross-resource force query parameter from single-Worker deleteScript so single-Worker deletion cannot break referencing Workers or delete referenced Durable Object namespaces.",
    },
    {
      kind: "removeOperationParameter",
      path: "/accounts/{account_id}/workers/workers/{worker_id}",
      method: "delete",
      parameterName: "force",
      parameterIn: "query",
      description:
        "Remove cross-resource force query parameter from single-Worker deleteWorker so single-Worker deletion cannot break referencing Workers or delete referenced Durable Object namespaces.",
    },
  ],
  slices: {
    "account-observability": {

      title: "Cloudflare Account Observability",
      boundParams: ["account_id"],
      dualScope: {
        scopeParam: "account_id",
        oauthScopes: ["workers-observability.read"],
        apiTokenGroups: ["Account: Workers Observability: Read"],
        supportsResourceScopedGrants: false,
      },
      subresourceFragments: [{ name: "account", param: "account_id" }],
      observerStrategy: "account-or-role-check",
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
      lifecycle: {
        urlOrigin: DASH_ORIGIN,
        urlPattern: `${DASH_ORIGIN}/:accountId/workers-and-pages/observability`,
        urlTemplate: "/{accountId}/workers-and-pages/observability",
        urlParams: [ACCOUNT_ID_PARAM],
        baselineOAuthScopes: ["workers-observability.read"],
        creatable: false,
      },
      resourceDescriptor: {
        title: "Cloudflare account observability",
        description: "Query logs, metrics, invocations, and traces across an account's Workers.",
        grantable: true,
      },
    },

    "worker-observability": {
      title: "Cloudflare Worker Observability",
      parent: "account",
      boundParams: ["account_id", "worker_name"],
      dualScope: {
        scopeParam: "account_id",
        idParam: "worker_name",
        oauthScopes: ["workers-observability.read"],
        apiTokenGroups: ["Account: Workers Observability: Read"],
        supportsResourceScopedGrants: false,
      },
      subresourceFragments: [{ name: "account", param: "account_id" }],
      observerStrategy: "account-or-role-check",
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
      lifecycle: {
        urlOrigin: DASH_ORIGIN,
        urlPattern: `${DASH_ORIGIN}/:accountId/workers/services/view/:workerName/production/observability`,
        urlTemplate: "/{accountId}/workers/services/view/{workerName}/production/observability",
        urlParams: [
          ACCOUNT_ID_PARAM,
          { name: "workerName", pattern: "^.+$" },
        ],
        baselineOAuthScopes: ["workers-observability.read"],
        creatable: false,
      },
      resourceDescriptor: {
        title: "Cloudflare Worker observability",
        description: "Query logs, metrics, invocations, and traces for one Worker.",
        grantable: true,
      },
    },

    "worker-script": {
      title: "Cloudflare Worker Script",
      parent: "account",
      boundParams: ["account_id", "script_name", "worker_id"],
      resourceIdAliases: ["script_name"],
      dualScope: {
        scopeParam: "account_id",
        idParam: "worker_id",
        oauthScopes: ["workers-scripts.metadata_read", "workers-scripts.edit"],
        oauthAnyOf: [
          ["workers-scripts.metadata_read", "workers-scripts.edit"],
          ["workers-scripts.metadata_read", "workers-scripts.edit", "workers-scripts.admin"],
        ],
        apiTokenGroups: ["Workers Scripts Read", "Workers Scripts Write"],
        supportsResourceScopedGrants: true,
      },
      subresourceFragments: [
        { name: "account", param: "account_id" },
        { name: "worker", param: "worker_id" },
      ],
      observerStrategy: "per-resource-probe",
      remediation: {
        dashboardPath: "/{account_id}/workers-and-pages",
        requiredPermissions: [
          "Account: Workers Scripts: Read",
          "Account: Workers Scripts: Edit",
          "Account: Workers Admin (for creating or deleting Workers, or writing Worker secrets)",
        ],
        enablementSummary:
          "Workers must be initialized on the account (workers.dev subdomain / Workers plan) and the token must have Workers Scripts permissions (plus Workers Admin when creating or deleting a Worker, or writing Worker secrets).",
        enablementSteps: [
          "Open Workers & Pages in the Cloudflare Dashboard for this account.",
          "Confirm Workers is initialized and within your plan's script limit.",
          "Reconnect Cloudflare with Workers Scripts Read/Edit permissions (and Workers Admin when creating or deleting Workers, or managing secrets).",
        ],
        errorCodes: {
          "10023": {
            kind: "missing_permission",
            action: "reconnect_token",
            summary: "Cloudflare rejected the Worker request because the credential is not authorized for this action (code 10023).",
            steps: [
              "Reconnect Cloudflare to grant Workers Scripts Read and Write permissions (and Workers Admin when creating or deleting Workers, or managing Worker secrets).",
              "Verify your Cloudflare user role permits managing Workers on this account.",
            ],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10037": {
            kind: "quota_exceeded",
            action: "open_dashboard",
            summary: "This account has reached the maximum number of Workers allowed on its current plan (code 10037).",
            steps: ["Open Workers & Pages in the Cloudflare Dashboard to remove unused Workers or upgrade your Workers plan."],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "100103": {
            kind: "quota_exceeded",
            action: "check_input",
            summary: "This Worker has reached the maximum number of tags allowed (code 100103).",
            steps: ["Reduce the number of tags on the Worker and retry."],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10007": {
            kind: "resource_not_found",
            action: "check_input",
            summary: "The target Worker script does not exist in this Cloudflare account (code 10007).",
            steps: ["Verify the Worker script name in Workers & Pages and confirm it has been deployed."],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10016": {
            kind: "invalid_request",
            action: "check_input",
            summary: "Cloudflare rejected the Worker name as invalid (code 10016).",
            steps: ["Use 1 to 63 lowercase ASCII letters, digits, hyphens, or underscores starting with a letter or digit."],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10040": {
            kind: "invalid_request",
            action: "check_input",
            summary: "A Worker with this name already exists in the Cloudflare account (code 10040).",
            steps: ["Connect the existing Worker instead, or choose a different Worker name."],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "100315": {
            kind: "invalid_request",
            action: "check_input",
            summary: "Cloudflare rejected the Worker name because preview URLs require names of 54 characters or fewer (code 100315).",
            steps: ["Choose a Worker name with 54 or fewer characters."],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10021": {
            kind: "invalid_request",
            action: "check_input",
            summary: "Cloudflare rejected the Worker request because the payload or module source failed validation (code 10021).",
            steps: ["Review the Worker request fields, settings, or uploaded module source for invalid values, syntax errors, or unsupported runtime constructs and retry."],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "100146": {
            kind: "resource_not_found",
            action: "check_input",
            summary: "The target Worker version ID does not exist for this Worker script (code 100146).",
            steps: ["Call listVersions to retrieve valid immutable version UUIDs for this Worker script."],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10214": {
            kind: "invalid_request",
            action: "check_input",
            summary: "Secrets cannot be modified at the script level while a partial traffic split or undeployed newer Worker version exists (code 10214).",
            steps: [
              "Deploy the latest uploaded Worker version to 100% traffic with deployVersion before using putSecret or deleteSecret, or upload a new version with secret_text bindings via uploadVersion to avoid promoting an unrelated staged version.",
              "Reject any failed secret action and propose a fresh putSecret or deleteSecret after 100% rollout.",
            ],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10215": {
            kind: "invalid_request",
            action: "check_input",
            summary: "Secrets cannot be modified at the script level while an undeployed newer Worker version or partial traffic split exists (code 10215).",
            steps: [
              "Deploy the latest uploaded Worker version to 100% traffic with deployVersion before using putSecret or deleteSecret, or upload a new version with secret_text bindings via uploadVersion to avoid promoting an unrelated staged version.",
              "Reject any failed secret action and propose a fresh putSecret or deleteSecret after 100% rollout.",
            ],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10056": {
            kind: "resource_not_found",
            action: "check_input",
            summary: "The target Worker secret does not exist on this Worker script (code 10056).",
            steps: ["Call listSecrets to verify the exact secret name on this Worker script before retrying deleteSecret."],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10210": {
            kind: "invalid_request",
            action: "check_input",
            summary: "Cloudflare rejected the Worker deployment request because one or more target version IDs or deployment parameters are invalid (code 10210).",
            steps: [
              "Call listVersions to verify every target versionId exists for this Worker script and is deployable.",
              "Confirm version split percentages are each between 0 and 100 (inclusive) and sum to 100, then retry deployVersion or rollbackDeployment.",
            ],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
        },
      },
      lifecycle: {
        urlOrigin: DASH_ORIGIN,
        urlPattern: `${DASH_ORIGIN}/:accountId/workers/services/view/:scriptName`,
        urlTemplate: "/{accountId}/workers/services/view/{scriptName}",
        urlParams: [
          ACCOUNT_ID_PARAM,
          {
            ...SCRIPT_NAME_PARAM,
            creatablePattern: "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$",
          },
        ],
        baselineOAuthScopes: ["workers-scripts.metadata_read", "workers-scripts.edit"],
        incrementalGrant: {
          id: "worker-admin",
          grantPattern: WORKER_ADMIN_GRANT_URL,
          scopes: [...WORKER_ADMIN_SCOPES],
          requiredForCreate: true,
          optionalForBind: true,
          pollMs: 1500,
          waitMs: 180000,
        },
        creatable: true,
        creation: {
          operationKey: "POST /accounts/{account_id}/workers/workers",
          fenceStorageKey: "creation-fence",
          receiptStorageKey: "created-worker",
          fencePrefix: "pending-creation:",
          conflictHttpStatus: 409,
          forbiddenHttpStatus: 403,
          parentUrlTemplate: "/{accountId}/workers-and-pages",
          acceptedParentUrlTemplates: [...WORKER_ACCEPTED_PARENT_URLS],
          transitions: [
            { from: "pending-creation", to: "bound", via: "applyCreation" },
            { from: "bound", to: "deleted", via: "deleteResource" },
          ],
        },
      },
      resourceDescriptor: {
        description:
          "Upload versions, deploy traffic splits, inspect settings/deployments, and manage secrets for a single Worker script.",
        grantable: true,
        creationConfigurator: true,
        creationConfigurationDescription:
          "A Cloudflare Dashboard account URL (https://dash.cloudflare.com/<accountId>/workers-and-pages).",
      },
    },
  },

  operations: {
    // -------------------------------------------------------------------------
    // Workers Observability
    // -------------------------------------------------------------------------
    "POST /accounts/{account_id}/workers/observability/telemetry/query": {
      family: "Workers Observability",
      slice: "account-observability",
      methodName: "queryTelemetry",
      // Dynamic: read-only when dry: true; without dry: true, runs the query and persists telemetry results.
      semantics: { access: "dynamic", dataExposure: "content", requestCodec: "json" },
      actionKind: {
        tag: "observability.telemetry_query.save",
        label: "Run and persist telemetry results",
      },
      delivery: "await-decision",
      risk: {
        effect: "additive",
        reversibility: "manual",
        blastRadius: "resource",
        costImpact: "none",
        permissionChange: false,
        dataExposure: "content",
      },
      autoApprovable: false,
      quirks: {
        dynamicEvaluator: "observability-telemetry-query",
        readOnlyPostReason:
          "Cloudflare Workers observability telemetry query endpoint is strictly read-only when dry: true and only persists saved queries when dry: false.",
      },
    },

    "POST /accounts/{account_id}/workers/observability/telemetry/keys": {
      family: "Workers Observability",
      slice: "account-observability",
      methodName: "listTelemetryKeys",
      semantics: { access: "read", dataExposure: "metadata", requestCodec: "json" },
      quirks: {
        readOnlyPostReason:
          "Cloudflare Workers Observability telemetry keys endpoint uses POST for structured filter queries and never mutates state.",
      },
    },
    "POST /accounts/{account_id}/workers/observability/telemetry/values": {
      family: "Workers Observability",
      slice: "account-observability",
      methodName: "listTelemetryValues",
      semantics: { access: "read", dataExposure: "content", requestCodec: "json" },
      quirks: {
        readOnlyPostReason:
          "Cloudflare Workers Observability telemetry values endpoint uses POST for structured filter queries and never mutates state.",
      },
    },

    // -------------------------------------------------------------------------
    // Workers Deploy & Script Management
    // -------------------------------------------------------------------------
    "GET /accounts/{account_id}/workers/scripts/{script_name}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getScriptContent",
      semantics: {
        access: "read",
        dataExposure: "content",
        responseCodecs: ["multipart", "text", "none"],
      },
    },

    "GET /accounts/{account_id}/workers/scripts/{script_name}/settings": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getSettings",
      semantics: { access: "read", dataExposure: "content" },
    },

    "GET /accounts/{account_id}/workers/scripts/{script_name}/subdomain": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getSubdomain",
      semantics: { access: "read", dataExposure: "metadata" },
    },

    "POST /accounts/{account_id}/workers/scripts/{script_name}/subdomain": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "setSubdomain",
      semantics: { access: "write", dataExposure: "public", requestCodec: "json" },
      actionKind: { tag: "worker.subdomain.update", label: "Update Worker subdomain" },
      delivery: "continue-with-simulation",
      risk: {
        effect: "modify",
        reversibility: "manual",
        blastRadius: "resource",
        costImpact: "none",
        permissionChange: true,
        dataExposure: "public",
      },
      // Exposes or hides a public *.workers.dev endpoint -> always requires approval.
      autoApprovable: false,
    },

    "GET /accounts/{account_id}/workers/scripts/{script_name}/versions": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listVersions",
      semantics: { access: "read", dataExposure: "metadata" },
    },

    "GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getVersion",
      semantics: { access: "read", dataExposure: "content" },
    },

    "POST /accounts/{account_id}/workers/scripts/{script_name}/versions": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "uploadVersion",
      semantics: { access: "write", dataExposure: "content", requestCodec: "multipart" },
      actionKind: { tag: "worker.version.upload", label: "Upload Worker version" },
      delivery: "continue-with-simulation",
      risk: {
        effect: "additive",
        reversibility: "manual",
        blastRadius: "resource",
        costImpact: "none",
        permissionChange: false,
        dataExposure: "content",
      },
      // Cloudflare's OpenAPI drops unresolved inherited bindings unless
      // `bindings_inherit=strict` is pinned; require dynamic payload evaluation
      // before auto-approving so omitted/non-strict inheritance fails closed.
      autoApprovable: true,
      quirks: { dynamicEvaluator: "worker-version-upload" },
    },

    "GET /accounts/{account_id}/workers/scripts/{script_name}/deployments": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listDeployments",
      semantics: { access: "read", dataExposure: "metadata" },
    },

    "POST /accounts/{account_id}/workers/scripts/{script_name}/deployments": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "deployVersion",
      semantics: { access: "write", dataExposure: "none", requestCodec: "json" },
      actionKind: { tag: "worker.deployment.deploy", label: "Deploy Worker version" },
      delivery: "continue-with-simulation",
      risk: {
        effect: "modify",
        reversibility: "manual",
        blastRadius: "resource",
        costImpact: "metered",
        permissionChange: false,
        dataExposure: "none",
      },
      // Production traffic shift -> always requires human approval.
      autoApprovable: false,
    },

    "GET /accounts/{account_id}/workers/scripts/{script_name}/secrets": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listSecrets",
      semantics: { access: "read", dataExposure: "metadata" },
    },

    "PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "putSecret",
      semantics: { access: "write", dataExposure: "none", requestCodec: "json" },
      actionKind: { tag: "worker.secret.put", label: "Set Worker secret" },
      delivery: "continue-with-simulation",
      risk: {
        effect: "modify",
        reversibility: "manual",
        blastRadius: "resource",
        costImpact: "none",
        permissionChange: true,
        dataExposure: "none",
      },
      autoApprovable: false,
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
    },

    "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "deleteSecret",
      semantics: { access: "write", dataExposure: "none" },
      actionKind: { tag: "worker.secret.delete", label: "Delete Worker secret" },
      delivery: "continue-with-simulation",
      risk: {
        effect: "destructive",
        reversibility: "manual",
        blastRadius: "resource",
        costImpact: "none",
        permissionChange: true,
        dataExposure: "none",
      },
      autoApprovable: false,
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
    },

    "POST /accounts/{account_id}/workers/workers": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "createWorker",
      semantics: { access: "write", dataExposure: "none", requestCodec: "json" },
      actionKind: { tag: "worker.script.create", label: "Create Worker" },
      delivery: "await-decision",
      risk: {
        effect: "additive",
        reversibility: "manual",
        blastRadius: "account",
        costImpact: "none",
        permissionChange: false,
        dataExposure: "none",
      },
      autoApprovable: false,
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
    },

    "GET /accounts/{account_id}/workers/workers/{worker_id}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getWorker",
      semantics: { access: "read", dataExposure: "content" },
    },

    "GET /accounts/{account_id}/workers/workers/{worker_id}/versions": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listWorkerVersions",
      semantics: { access: "read", dataExposure: "content" },
    },

    "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getWorkerVersion",
      semantics: { access: "read", dataExposure: "content" },
    },

    "POST /accounts/{account_id}/workers/workers/{worker_id}/versions": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "createWorkerVersion",
      semantics: { access: "write", dataExposure: "content", requestCodec: "json" },
      actionKind: { tag: "worker.resource.version.create", label: "Create Worker version" },
      delivery: "continue-with-simulation",
      risk: {
        effect: "additive",
        reversibility: "manual",
        blastRadius: "resource",
        costImpact: "none",
        permissionChange: false,
        dataExposure: "content",
      },
      // Require dynamic payload evaluation (e.g. `deploy=true` traffic shift,
      // binding inheritance, and runtime-control settings) before auto-approval.
      autoApprovable: true,
      quirks: { dynamicEvaluator: "worker-version-upload" },
    },

    "DELETE /accounts/{account_id}/workers/scripts/{script_name}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "deleteScript",
      semantics: { access: "write", dataExposure: "none" },
      actionKind: { tag: "worker.script.delete", label: "Delete Worker script" },
      delivery: "await-decision",
      risk: {
        effect: "destructive",
        reversibility: "irreversible",
        blastRadius: "resource",
        costImpact: "none",
        permissionChange: false,
        dataExposure: "none",
      },
      autoApprovable: false,
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
    },

    "DELETE /accounts/{account_id}/workers/workers/{worker_id}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "deleteWorker",
      semantics: { access: "write", dataExposure: "none" },
      actionKind: { tag: "worker.resource.delete", label: "Delete Worker" },
      delivery: "await-decision",
      risk: {
        effect: "destructive",
        reversibility: "irreversible",
        blastRadius: "resource",
        costImpact: "none",
        permissionChange: false,
        dataExposure: "none",
      },
      autoApprovable: false,
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
    },
  },
});
