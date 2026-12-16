/**
 * Declarative Cloudflare Gatekeeper security policy (`policy.config.ts`).
 *
 * Mirrors `cloudflare.config.ts` (`defineGadgetsWorker`): pure TypeScript data
 * checked by `tsc`, validated fail-closed against the pinned OpenAPI spec via
 * `@cloudflare/forge`, and compiled into `src/metadata/generated/cf-catalog.ts`.
 *
 * Scope: only security & runtime policy invariants that OpenAPI lacks (access,
 * approval/escalation, confinement, write-only redaction, state-mapping /
 * full-replace, blob transport, execution outcomes, OAuth scopes, and resource
 * lifecycles). Configurator UIs live in `src/configurator/*.tsx` and error
 * remediation copy lives in `src/metadata/remediation.ts`.
 *
 * Run `pnpm --filter @gadgets/cloudflare-gatekeeper run compile:metadata` after
 * editing this file. Never add functions, runtime imports, or `POLICY_TODO`
 * placeholders to the exported object — the compiler rejects non-data values
 * and unfilled blanks fail-closed.
 */

import {
  NON_IDEMPOTENT_WRITE_OUTCOME,
  WRITE_ONLY_SECRET_DEFAULTS,
  defineGatekeeperPolicy,
  type GatekeeperConfinementSpec,
  type GatekeeperProvisionalIdSpec,
  type ResourceUrlParamSpec,
} from "./src/metadata/overlay-policy.ts";

const DASH_ORIGIN = "https://dash.cloudflare.com";
const WORKER_ADMIN_GRANT_URL = `${DASH_ORIGIN}/workers-and-pages/admin`;
const WORKER_ADMIN_SCOPES = ["workers-scripts.admin"] as const;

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

const OBSERVABILITY_QUERY_OP = "POST /accounts/{account_id}/workers/observability/telemetry/query";
const OBSERVABILITY_CONFINEMENT_BASE = {
  scopeField: "$metadata.service",
  boundParam: "worker_name",
  tokenScopeCoarserThanBoundResource: true,
  filterBounds: { maxDepth: 3, maxNodes: 100 },
  fieldAliases: [{ stripPrefix: "source." }],
  postFilter: {
    rowField: "$metadata.service",
    logEvent: "observability.scope_filter.ignored",
  },
  redactFilterErrors: true,
} as const satisfies Partial<GatekeeperConfinementSpec>;

const OBSERVABILITY_FALLBACK_CONFINEMENT: GatekeeperConfinementSpec = {
  ...OBSERVABILITY_CONFINEMENT_BASE,
  filterUnreliable: true,
  fallbackOperation: OBSERVABILITY_QUERY_OP,
};

const WORKER_SETTINGS_OP = "GET /accounts/{account_id}/workers/scripts/{script_name}/settings";
const WORKER_SECRETS_OP = "GET /accounts/{account_id}/workers/scripts/{script_name}/secrets";
const WORKER_DEPLOYMENTS_OP = "GET /accounts/{account_id}/workers/scripts/{script_name}/deployments";
const WORKER_VERSIONS_OP = "GET /accounts/{account_id}/workers/scripts/{script_name}/versions";
const WORKER_SUBDOMAIN_OP = "GET /accounts/{account_id}/workers/scripts/{script_name}/subdomain";

const WORKER_VERSION_UPLOAD_FETCH = [
  WORKER_SETTINGS_OP,
  WORKER_SECRETS_OP,
  WORKER_SUBDOMAIN_OP,
  WORKER_VERSIONS_OP,
  "GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}",
  "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
] as const;

const WORKER_VERSION_PROVISIONAL_ID: GatekeeperProvisionalIdSpec = {
  prefix: "prov:ver:",
  resultField: "provisionalVersionId",
  responsePath: "result.id",
};

const WORKER_LONG_WRITE_OUTCOME = {
  ...NON_IDEMPOTENT_WRITE_OUTCOME,
  timeoutMs: 60000,
} as const;

const IGNORED_SCRIPT_LEVEL_READ_FIELDS = {
  logpush:
    "Script-level setting configured via PATCH /workers/scripts/{script_name}/script-settings; version uploads do not accept or overwrite script-level logpush.",
  observability:
    "Script-level setting configured via PATCH /workers/scripts/{script_name}/script-settings; version uploads do not accept or overwrite script-level observability.",
  tags: "Script-level setting configured via PATCH /workers/scripts/{script_name}/script-settings; version uploads do not accept or overwrite script-level tags.",
  tail_consumers:
    "Script-level setting configured via PATCH /workers/scripts/{script_name}/script-settings; version uploads do not accept or overwrite script-level tail_consumers.",
} as const;

function omitBindingSecrets(prefix: string): readonly string[] {
  return [`${prefix}.text`, `${prefix}.json`, `${prefix}.key_base64`, `${prefix}.key_jwk`];
}

export default defineGatekeeperPolicy({
  overlay: "1.0.0",

  // Internal read-only identity/account/picker endpoints needed by the typed
  // OpenAPI client (never exposed as agent-callable Gatekeeper actions).
  platformClientOperations: [
    "GET /accounts",
    "GET /accounts/{account_id}",
    "GET /user",
    "GET /accounts/{account_id}/workers/scripts",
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
      lifecycle: {
        urlOrigin: DASH_ORIGIN,
        urlPattern: `${DASH_ORIGIN}/:accountId/workers-and-pages/observability`,
        urlTemplate: "/{accountId}/workers-and-pages/observability",
        urlParams: [ACCOUNT_ID_PARAM],
        baselineOAuthScopes: ["workers-observability.read"],
        creatable: false,
      },
    },

    "worker-observability": {
      title: "Cloudflare Worker Observability",
      parent: "account",
      boundParams: ["account_id", "worker_name"],
      dualScope: {
        scopeParam: "account_id",
        idParam: "worker_name",
        oauthScopes: ["workers-observability.read", "workers-scripts.metadata_read"],
        apiTokenGroups: ["Account: Workers Observability: Read", "Account: Workers Scripts: Read"],
        supportsResourceScopedGrants: true,
      },
      subresourceFragments: [{ name: "account", param: "account_id" }],
      observerStrategy: "account-or-role-check",
      lifecycle: {
        urlOrigin: DASH_ORIGIN,
        urlPattern: `${DASH_ORIGIN}/:accountId/workers/services/view/:workerName/production/observability`,
        urlTemplate: "/{accountId}/workers/services/view/{workerName}/production/observability",
        urlParams: [ACCOUNT_ID_PARAM, { name: "workerName", pattern: "^.+$" }],
        baselineOAuthScopes: ["workers-observability.read", "workers-scripts.metadata_read"],
        creatable: false,
      },
    },

    "worker-script": {
      title: "Cloudflare Worker Script",
      parent: "account",
      boundParams: ["account_id", "script_name", "worker_id"],
      dualScope: {
        scopeParam: "account_id",
        idParam: "worker_id",
        oauthScopes: ["workers-scripts.metadata_read", "workers-scripts.edit"],
        oauthAnyOf: [
          ["workers-scripts.metadata_read", "workers-scripts.edit"],
          ["workers-scripts.metadata_read", "workers-scripts.edit", "workers-scripts.admin"],
        ],
        apiTokenGroups: ["Account: Workers Scripts: Read", "Account: Workers Scripts: Write"],
        supportsResourceScopedGrants: true,
      },
      subresourceFragments: [
        { name: "account", param: "account_id" },
        { name: "worker", param: "worker_id" },
      ],
      observerStrategy: "per-resource-probe",
      lifecycle: {
        urlOrigin: DASH_ORIGIN,
        urlPattern: `${DASH_ORIGIN}/:accountId/workers/services/view/:scriptName`,
        urlTemplate: "/{accountId}/workers/services/view/{scriptName}",
        urlParams: [
          ACCOUNT_ID_PARAM,
          {
            ...SCRIPT_NAME_PARAM,
            creatablePattern: "^[a-z0-9][a-z0-9-]{0,62}$",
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
    },
  },

  operations: {
    // -------------------------------------------------------------------------
    // Workers Observability (account-scoped OAuth token; runtime confinement
    // enforces $metadata.service == boundWorker when bound to a single Worker)
    // -------------------------------------------------------------------------
    [OBSERVABILITY_QUERY_OP]: {
      family: "Workers Observability",
      slice: "account-observability",
      methodName: "queryTelemetry",
      openapiClient: false,
      // Dynamic: read-only when dry-run, mutating when saving a query.
      semantics: { access: "dynamic", dataExposure: "content" },
      actionKind: {
        tag: "observability.telemetry_query.save",
        label: "Run & Save Telemetry Query",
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
      quirks: { dynamicEvaluator: "observability-telemetry-query" },
      confinement: {
        ...OBSERVABILITY_CONFINEMENT_BASE,
        requiredFilterCombination: "and",
        filterUnreliable: false,
        modePolicies: {
          allowedViews: ["events", "invocations", "calculations"],
          traces: "reject-when-scoped",
          calculations: "filter-only-unverifiable",
        },
      },
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
    },

    "POST /accounts/{account_id}/workers/observability/telemetry/keys": {
      family: "Workers Observability",
      slice: "account-observability",
      methodName: "listTelemetryKeys",
      openapiClient: false,
      semantics: { access: "read", dataExposure: "metadata" },
      // Upstream /keys filters are unreliable for single-Worker confinement;
      // fall back to confined /query rows and post-filter.
      confinement: OBSERVABILITY_FALLBACK_CONFINEMENT,
    },

    "POST /accounts/{account_id}/workers/observability/telemetry/values": {
      family: "Workers Observability",
      slice: "account-observability",
      methodName: "listTelemetryValues",
      openapiClient: false,
      semantics: { access: "read", dataExposure: "content" },
      confinement: OBSERVABILITY_FALLBACK_CONFINEMENT,
    },

    // -------------------------------------------------------------------------
    // Workers Deploy & Script Management
    // -------------------------------------------------------------------------
    "GET /accounts/{account_id}/workers/scripts/{script_name}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getScriptContent",
      semantics: { access: "read", dataExposure: "content", responseCodec: "multipart" },
      blobTransport: {
        direction: "download",
        mediaTypes: [
          "multipart/form-data",
          "application/javascript",
          "application/javascript+module",
          "application/octet-stream",
        ],
        maxBytes: 2097152,
        timeoutMs: 30000,
        download: {
          binaryMediaTypes: ["application/wasm", "application/octet-stream"],
          binaryExtensions: [".wasm", ".bin"],
          omitBinaryContent: true,
          allowNotFound: true,
        },
      },
    },

    [WORKER_SETTINGS_OP]: {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getSettings",
      semantics: { access: "read", dataExposure: "metadata" },
      responseProjection: { omitFields: omitBindingSecrets("result.bindings[]") },
    },

    [WORKER_SUBDOMAIN_OP]: {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getSubdomain",
      semantics: { access: "read", dataExposure: "metadata" },
    },

    "POST /accounts/{account_id}/workers/scripts/{script_name}/subdomain": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "setSubdomain",
      semantics: { access: "write", dataExposure: "public" },
      actionKind: { tag: "worker.subdomain.update", label: "Update Worker subdomain" },
      delivery: "await-decision",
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
      stateMapping: {
        fetch: [WORKER_SETTINGS_OP, WORKER_SECRETS_OP, WORKER_SUBDOMAIN_OP],
        patch: "setSubdomain",
        staleDiffGuard: true,
      },
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
    },

    [WORKER_VERSIONS_OP]: {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listVersions",
      semantics: { access: "read", dataExposure: "metadata" },
    },

    "GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getVersion",
      semantics: { access: "read", dataExposure: "metadata" },
      responseProjection: { omitFields: omitBindingSecrets("result.resources.bindings[]") },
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
      // Uploading an undeployed code-only version is auto-approvable;
      // worker-version-upload escalates config/binding edits to manual approval.
      autoApprovable: true,
      variants: {
        "worker.version.upload_config": {
          actionKind: {
            tag: "worker.version.upload_config",
            label: "Upload Worker version (config change)",
          },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: true,
            dataExposure: "content",
          },
          autoApprovable: false,
        },
      },
      quirks: { dynamicEvaluator: "worker-version-upload" },
      stateMapping: {
        fetch: [...WORKER_VERSION_UPLOAD_FETCH],
        patch: "uploadVersion",
        provisionalId: WORKER_VERSION_PROVISIONAL_ID,
        staleDiffGuard: true,
        fullReplace: {
          readOperation: WORKER_SETTINGS_OP,
          writePropertyPath: "metadata",
          managedFields: ["annotations", "bindings", "keep_bindings", "main_module"],
          verifiedSpecOmissions: {
            limits: {
              reason:
                "Wrangler createWorkerUploadForm sends limits in multipart metadata on POST /workers/scripts/{script_name}/versions; omitted from the multipart OpenAPI schema but typed on POST /workers/workers/{worker_id}/versions.",
              schemaFromWriteOperation:
                "POST /accounts/{account_id}/workers/workers/{worker_id}/versions",
            },
            placement: {
              reason:
                "Wrangler createWorkerUploadForm sends placement in multipart metadata on POST /workers/scripts/{script_name}/versions; omitted from the multipart OpenAPI schema but typed on POST /workers/workers/{worker_id}/versions.",
              schemaFromWriteOperation:
                "POST /accounts/{account_id}/workers/workers/{worker_id}/versions",
            },
          },
          ignoredReadFields: IGNORED_SCRIPT_LEVEL_READ_FIELDS,
        },
      },
      blobTransport: {
        direction: "upload",
        mediaTypes: ["multipart/form-data"],
        maxBytes: 25165824,
        timeoutMs: 60000,
        upload: {
          metadataPartName: "metadata",
          metadataFilename: "metadata.json",
          reservedPartNames: ["metadata"],
          maxParts: 100,
          maxStoredTotalBytes: 100663296,
          fileSweepGraceMs: 3600000,
          maxPartPreviewBytes: 8192,
          maxTotalPreviewBytes: 16384,
          maxDescriptionBytes: 24576,
          storageStrategy: "action-file-store",
        },
      },
      writeOnlyRedaction: {
        fields: [
          "metadata.assets.jwt",
          "metadata.bindings[].key_base64",
          "metadata.bindings[].key_jwk",
          "metadata.bindings[].text",
        ],
        ...WRITE_ONLY_SECRET_DEFAULTS,
      },
      executionOutcome: WORKER_LONG_WRITE_OUTCOME,
    },

    [WORKER_DEPLOYMENTS_OP]: {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listDeployments",
      semantics: { access: "read", dataExposure: "metadata" },
    },

    "POST /accounts/{account_id}/workers/scripts/{script_name}/deployments": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "deployVersion",
      semantics: { access: "write", dataExposure: "none" },
      actionKind: { tag: "worker.deployment.deploy", label: "Deploy Worker version" },
      delivery: "await-decision",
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
      variants: {
        rollback: {
          actionKind: {
            tag: "worker.deployment.rollback",
            label: "Rollback Worker deployment",
          },
          delivery: "await-decision",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
          stateMapping: { patch: "rollbackDeployment", dependsOn: [] },
        },
      },
      stateMapping: {
        fetch: [WORKER_SETTINGS_OP, WORKER_SECRETS_OP, WORKER_DEPLOYMENTS_OP],
        patch: "deployVersion",
        dependsOn: ["versions[].versionId"],
        staleDiffGuard: true,
      },
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
    },

    [WORKER_SECRETS_OP]: {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listSecrets",
      semantics: { access: "read", dataExposure: "metadata" },
      responseProjection: {
        omitFields: ["result[].text", "result[].key_base64", "result[].key_jwk"],
      },
    },

    "PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "putSecret",
      semantics: { access: "write", dataExposure: "none" },
      actionKind: { tag: "worker.secret.put", label: "Set Worker secret" },
      delivery: "await-decision",
      risk: {
        effect: "modify",
        reversibility: "manual",
        blastRadius: "resource",
        costImpact: "none",
        permissionChange: true,
        dataExposure: "none",
      },
      autoApprovable: false,
      stateMapping: {
        fetch: [WORKER_SETTINGS_OP, WORKER_SECRETS_OP, WORKER_VERSIONS_OP],
        patch: "putSecret",
        staleDiffGuard: true,
      },
      writeOnlyRedaction: {
        fields: ["text", "key_base64", "key_jwk"],
        ...WRITE_ONLY_SECRET_DEFAULTS,
      },
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
    },

    "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "deleteSecret",
      semantics: { access: "write", dataExposure: "none" },
      actionKind: { tag: "worker.secret.delete", label: "Delete Worker secret" },
      delivery: "await-decision",
      risk: {
        effect: "destructive",
        reversibility: "manual",
        blastRadius: "resource",
        costImpact: "none",
        permissionChange: true,
        dataExposure: "none",
      },
      autoApprovable: false,
      stateMapping: {
        fetch: [WORKER_SETTINGS_OP, WORKER_SECRETS_OP, WORKER_VERSIONS_OP],
        patch: "deleteSecret",
        staleDiffGuard: true,
      },
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
    },

    "GET /accounts/{account_id}/workers/workers": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listWorkerResources",
      semantics: { access: "read", dataExposure: "metadata" },
      responseProjection: { omitFields: ["result[].previews_base_config.env"] },
    },

    "POST /accounts/{account_id}/workers/workers": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "createWorker",
      semantics: { access: "write", dataExposure: "none" },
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
      stateMapping: { patch: "createWorker", staleDiffGuard: false },
      writeOnlyRedaction: {
        fields: [
          "previews_base_config.env.*.key_base64",
          "previews_base_config.env.*.key_jwk",
          "previews_base_config.env.*.text",
        ],
        ...WRITE_ONLY_SECRET_DEFAULTS,
      },
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
    },

    "GET /accounts/{account_id}/workers/workers/{worker_id}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getWorker",
      semantics: { access: "read", dataExposure: "metadata" },
      responseProjection: { omitFields: ["result.previews_base_config.env"] },
    },

    "GET /accounts/{account_id}/workers/workers/{worker_id}/versions": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listWorkerVersions",
      semantics: { access: "read", dataExposure: "metadata" },
      responseProjection: {
        omitFields: [
          "result[].assets.jwt",
          ...omitBindingSecrets("result[].bindings[]"),
          "result[].env",
        ],
      },
    },

    "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getWorkerVersion",
      semantics: { access: "read", dataExposure: "content" },
      responseProjection: {
        omitFields: [
          "result.assets.jwt",
          ...omitBindingSecrets("result.bindings[]"),
          "result.env",
        ],
      },
    },

    "POST /accounts/{account_id}/workers/workers/{worker_id}/versions": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "createWorkerVersion",
      semantics: { access: "write", dataExposure: "content" },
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
      autoApprovable: true,
      variants: {
        config: {
          actionKind: {
            tag: "worker.resource.version.create_config",
            label: "Create Worker version (config change)",
          },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: true,
            dataExposure: "content",
          },
          autoApprovable: false,
        },
        deploy: {
          actionKind: {
            tag: "worker.resource.version.deploy",
            label: "Create and deploy Worker version",
          },
          delivery: "await-decision",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "metered",
            permissionChange: false,
            dataExposure: "public",
          },
          autoApprovable: false,
        },
      },
      quirks: { dynamicEvaluator: "worker-version-upload" },
      stateMapping: {
        fetch: [
          "GET /accounts/{account_id}/workers/workers/{worker_id}",
          "GET /accounts/{account_id}/workers/workers/{worker_id}/versions",
          "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
          WORKER_SETTINGS_OP,
        ],
        patch: "uploadVersion",
        provisionalId: WORKER_VERSION_PROVISIONAL_ID,
        staleDiffGuard: true,
        fullReplace: {
          readOperation: WORKER_SETTINGS_OP,
          managedFields: ["annotations", "bindings", "main_module", "modules"],
          ignoredReadFields: IGNORED_SCRIPT_LEVEL_READ_FIELDS,
        },
      },
      writeOnlyRedaction: {
        fields: [
          "assets.jwt",
          "bindings[].key_base64",
          "bindings[].key_jwk",
          "bindings[].text",
          "env.*.key_base64",
          "env.*.key_jwk",
          "env.*.text",
        ],
        ...WRITE_ONLY_SECRET_DEFAULTS,
      },
      executionOutcome: WORKER_LONG_WRITE_OUTCOME,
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
      variants: {
        force: {
          actionKind: {
            tag: "worker.script.force_delete",
            label: "Force-delete Worker script",
          },
          delivery: "await-decision",
          risk: {
            effect: "destructive",
            reversibility: "irreversible",
            blastRadius: "account",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
        },
      },
      quirks: { dynamicEvaluator: "worker-script-delete" },
      stateMapping: {
        fetch: [WORKER_SETTINGS_OP, WORKER_SECRETS_OP, WORKER_DEPLOYMENTS_OP],
        patch: "deleteScript",
        staleDiffGuard: true,
      },
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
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
      variants: {
        force: {
          actionKind: {
            tag: "worker.resource.force_delete",
            label: "Force-delete Worker",
          },
          delivery: "await-decision",
          risk: {
            effect: "destructive",
            reversibility: "irreversible",
            blastRadius: "account",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
        },
      },
      quirks: { dynamicEvaluator: "worker-script-delete" },
      stateMapping: {
        fetch: [WORKER_SETTINGS_OP, WORKER_SECRETS_OP, WORKER_DEPLOYMENTS_OP],
        patch: "deleteScript",
        staleDiffGuard: true,
      },
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
    },
  },
});
