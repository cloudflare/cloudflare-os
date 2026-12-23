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
  NON_IDEMPOTENT_WRITE_OUTCOME,
  WRITE_ONLY_SECRET_DEFAULTS,
  type GatekeeperConfinementSpec,
  type GatekeeperProvisionalIdSpec,
  type GatekeeperResponseShapeSpec,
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

const WORKER_EDITOR_SCOPES = ["workers-scripts.edit"] as const;
const WORKER_ADMIN_SCOPES = ["workers-scripts.admin"] as const;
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
const WORKER_VERSION_GET_OP =
  "GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}";
const WORKER_VERSION_PROVISIONAL_ID: GatekeeperProvisionalIdSpec = {
  prefix: "prov:ver:",
};
const WORKER_LONG_WRITE_OUTCOME = {
  ...NON_IDEMPOTENT_WRITE_OUTCOME,
  timeoutMs: 60000,
} as const;
const IGNORED_SCRIPT_LEVEL_READ_FIELDS = {
  exports_reconciliation:
    "Response-only Durable Object export reconciliation status whose readOnly flag is cleared by schemaTransforms; version uploads do not accept or overwrite it.",
  logpush:
    "Script-level setting configured via PATCH /workers/scripts/{script_name}/script-settings; version uploads do not accept or overwrite script-level logpush.",
  observability:
    "Script-level setting configured via PATCH /workers/scripts/{script_name}/script-settings; version uploads do not accept or overwrite script-level observability.",
  tags: "Script-level setting configured via PATCH /workers/scripts/{script_name}/script-settings; version uploads do not accept or overwrite script-level tags.",
  tail_consumers:
    "Script-level setting configured via PATCH /workers/scripts/{script_name}/script-settings; version uploads do not accept or overwrite script-level tail_consumers.",
} as const;
const IGNORED_VERSION_LEVEL_READ_FIELDS = {
  author_email: "Read-only Cloudflare version author email metadata; not an upload input.",
  author_id: "Read-only Cloudflare version author identifier metadata; not an upload input.",
  created_on: "Read-only Cloudflare version creation timestamp; not an upload input.",
  exports_reconciliation:
    "Response-only Durable Object export reconciliation status whose readOnly flag is cleared by schemaTransforms; version uploads do not accept or overwrite it.",
  id: "Read-only Cloudflare version UUID assigned by Cloudflare; not an upload input.",
  migration_tag: "Read-only Cloudflare migration tag metadata; not an upload input.",
  number: "Read-only monotonic Cloudflare version number; not an upload input.",
  source: "Read-only Cloudflare version upload source metadata; not an upload input.",
  startup_time_ms: "Read-only Cloudflare version startup timing metadata; not an upload input.",
  urls: "Read-only Cloudflare version preview URL list; not an upload input.",
} as const;

const MULTIPART_UPLOAD_VERIFIED_SPEC_OMISSIONS = {
  limits: {
    reason:
      "Wrangler createWorkerUploadForm sends limits in multipart metadata on POST /workers/scripts/{script_name}/versions; omitted from the multipart OpenAPI schema but typed on POST /accounts/{account_id}/workers/workers/{worker_id}/versions",
    schemaFromWriteOperation:
      "POST /accounts/{account_id}/workers/workers/{worker_id}/versions",
  },
  placement: {
    reason:
      "Wrangler createWorkerUploadForm sends placement in multipart metadata on POST /workers/scripts/{script_name}/versions; omitted from the multipart OpenAPI schema but typed on POST /accounts/{account_id}/workers/workers/{worker_id}/versions",
    schemaFromWriteOperation:
      "POST /accounts/{account_id}/workers/workers/{worker_id}/versions",
  },
} as const;

/** Request fields that carry secret binding material under one binding object. */
function bindingSecretFields(prefix: string): readonly string[] {
  return [`${prefix}text`, `${prefix}key_base64`, `${prefix}key_jwk`];
}

function omitBindingSecrets(prefix: string): readonly string[] {
  return [`${prefix}.text`, `${prefix}.json`, `${prefix}.key_base64`, `${prefix}.key_jwk`];
}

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
const VERSION_UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
const WORKER_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$";

const OPTIONAL_COLLECTION_SHAPE: GatekeeperResponseShapeSpec = {
  resultPresence: "optional",
  resultShape: { kind: "array" },
  invalidEvent: "cloudflare.api.invalid_collection_result",
  invalidLogMessage: "Cloudflare API collection response returned non-array result",
};

const OPTIONAL_IDENTITY_OBJECT_SHAPE: GatekeeperResponseShapeSpec = {
  resultPresence: "optional",
  resultShape: {
    kind: "object",
    requiredFields: ["id"],
    fieldTypes: { id: "non-empty-string" },
  },
  invalidEvent: "cloudflare.api.invalid_identity_result",
  invalidLogMessage: "Cloudflare identity response missing valid object id",
};


const REQUIRED_COLLECTION_SHAPE: GatekeeperResponseShapeSpec = {
  resultPresence: "required",
  resultShape: { kind: "array" },
  invalidEvent: "cloudflare.api.invalid_collection_result",
  invalidLogMessage: "Cloudflare API collection response returned non-array result",
};

const SUBDOMAIN_RESPONSE_SHAPE: GatekeeperResponseShapeSpec = {
  resultPresence: "required",
  resultShape: {
    kind: "object",
    requiredFields: ["enabled", "previews_enabled"],
    fieldTypes: { enabled: "boolean", previews_enabled: "boolean" },
  },
  invalidEvent: "cloudflare.api.invalid_subdomain_result",
  invalidLogMessage: "Cloudflare Worker subdomain response missing required boolean flags",
};

const WORKER_ID_RESPONSE_SHAPE: GatekeeperResponseShapeSpec = {
  resultPresence: "required",
  resultShape: {
    kind: "object",
    requiredFields: ["id"],
    fieldPatterns: { id: WORKER_ID_PATTERN },
  },
  invalidEvent: "cloudflare.api.invalid_worker_result",
  invalidLogMessage: "Cloudflare Worker response missing valid Worker ID",
};

const VERSION_UPLOAD_RESPONSE_SHAPE: GatekeeperResponseShapeSpec = {
  resultPresence: "required",
  resultShape: {
    kind: "object",
    requiredFields: ["id"],
    fieldPatterns: { id: VERSION_UUID_PATTERN },
  },
  invalidEvent: "cloudflare.api.invalid_upload_result",
  invalidLogMessage: "Cloudflare version upload response missing valid version UUID",
};

export default defineGatekeeperPolicy({
  overlay: "1.0.0",
  // `workers_env` accepts the same secret-bearing binding payloads as `workers_bindings`
  // keyed by binding name, but upstream `workers_env_binding_item` declares only `type`
  // with `additionalProperties: true` and omits `x-sensitive` annotations.
  sensitiveSchemas: ["workers_env"],
  // Read-only account/identity/picker endpoints needed by the typed OpenAPI client and
  // compiled L1 response validator (never exposed as agent-callable Gatekeeper actions).
  platformClientOperations: [
    { key: "GET /accounts", responseShape: OPTIONAL_COLLECTION_SHAPE },
    { key: "GET /accounts/{account_id}", responseShape: OPTIONAL_IDENTITY_OBJECT_SHAPE },
    { key: "GET /user", responseShape: OPTIONAL_IDENTITY_OBJECT_SHAPE },
    { key: "GET /accounts/{account_id}/workers/scripts", responseShape: REQUIRED_COLLECTION_SHAPE },
    {
      key: "GET /accounts/{account_id}/workers/workers",
      responseShape: REQUIRED_COLLECTION_SHAPE,
      responseProjection: { omitFields: ["result[].previews_base_config.env"] },
    },
  ],

  // Composable OpenAPI schema transforms compiled into an OpenAPI Overlay 1.0.0 document
  // before `gatekeeper-openapi-schema` generates `src/openapi/index.d.ts`.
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
    {
      kind: "patchSchema",
      target:
        "$.paths['/accounts/{account_id}/workers/workers'].post.requestBody.content['application/json'].schema.allOf",
      description:
        "Cloudflare's create-Worker endpoint reuses the full workers_Worker response schema via allOf, which spuriously marks optional response fields (logpush, observability, previews_base_config, subdomain, tags, tail_consumers) as required.",
      remove: true,
    },
    {
      kind: "patchSchema",
      target:
        "$.paths['/accounts/{account_id}/workers/workers'].post.requestBody.content['application/json'].schema",
      description:
        "Require only Worker name on POST /accounts/{account_id}/workers/workers while preserving optional Worker configuration fields.",
      update: {
        type: "object",
        required: ["name"],
        properties: {
          name: {
            type: "string",
            description: "Name of the Worker.",
          },
          logpush: {
            type: "boolean",
            description: "Whether Logpush is enabled for the Worker.",
          },
          observability: {
            $ref: "#/components/schemas/workers_observability",
          },
          previews_base_config: {
            $ref: "#/components/schemas/workers_PreviewsBaseConfig",
          },
          subdomain: {
            type: "object",
            description: "Subdomain settings for the Worker.",
            properties: {
              enabled: {
                type: "boolean",
                description: "Whether the *.workers.dev subdomain is enabled for the Worker.",
              },
              previews_enabled: {
                type: "boolean",
                description: "Whether preview URLs are enabled for the Worker.",
              },
            },
          },
          tags: {
            type: "array",
            description: "Tags associated with the Worker.",
            items: { type: "string" },
          },
          tail_consumers: {
            type: "array",
            description: "Other Workers that should consume logs from the Worker.",
            items: {
              type: "object",
              required: ["name"],
              properties: {
                name: {
                  type: "string",
                  description: "Name of the consumer Worker.",
                },
              },
            },
          },
        },
      },
    },
    {
      kind: "defineSchema",
      name: "workers_secret_metadata",
      description:
        "Add a metadata-only secret schema for secret list and PUT responses, which Cloudflare returns as name and type without the write-only secret text or key material.",
      schema: {
        type: "object",
        description:
          "Secret metadata returned by Cloudflare's secret list and PUT responses without secret values.",
        required: ["name", "type"],
        properties: {
          name: {
            $ref: "#/components/schemas/workers_binding_name",
          },
          type: {
            type: "string",
            enum: ["secret_text", "secret_key"],
            description: "The kind of secret binding.",
          },
        },
      },
    },
    {
      kind: "retargetRef",
      target:
        "$.paths['/accounts/{account_id}/workers/scripts/{script_name}/secrets'].get.responses['200'].content['application/json'].schema.allOf[1].properties.result.items",
      schemaName: "workers_secret_metadata",
      description:
        "Cloudflare's GET /workers/scripts/{script_name}/secrets returns secret metadata (name and type) without write-only secret values.",
    },
    {
      kind: "retargetRef",
      target:
        "$.paths['/accounts/{account_id}/workers/scripts/{script_name}/secrets'].put.responses['200'].content['application/json'].schema.allOf[1].properties.result",
      schemaName: "workers_secret_metadata",
      description:
        "Cloudflare's PUT /workers/scripts/{script_name}/secrets returns secret metadata (name and type) without echoing back the write-only secret value.",
    },
    {
      kind: "omitSchemaFields",
      sourceSchema: "workers_binding_kind_secret_text",
      targetSchema: "workers_binding_kind_secret_text_read",
      omitFields: ["text"],
      description:
        "Derive read-side secret_text binding schema without write-only secret text.",
      schemaDescription:
        "A secret_text binding as returned by read endpoints (omits the write-only secret text).",
    },
    {
      kind: "omitSchemaFields",
      sourceSchema: "workers_binding_kind_secret_key",
      targetSchema: "workers_binding_kind_secret_key_read",
      omitFields: ["key_base64", "key_jwk"],
      description:
        "Derive read-side secret_key binding schema without write-only key_base64 and key_jwk material.",
      schemaDescription:
        "A secret_key binding as returned by read endpoints (omits write-only key_base64 and key_jwk material).",
    },
    {
      kind: "rewriteDiscriminatedUnion",
      sourceSchema: "workers_binding_item",
      targetSchema: "workers_binding_read_item",
      replaceVariants: {
        workers_binding_kind_secret_text: "workers_binding_kind_secret_text_read",
        workers_binding_kind_secret_key: "workers_binding_kind_secret_key_read",
      },
      arrayWrapper: "workers_bindings_read",
      description:
        "Derive read-side workers_binding_read_item union and workers_bindings_read array so read endpoints omit write-only secret fields.",
      schemaDescription:
        "A binding attached to a Worker as returned by read endpoints (omits write-only secret values).",
      arrayDescription:
        "List of bindings attached to a Worker as returned by read endpoints (omits write-only secret values).",
    },
    {
      kind: "deriveWriteInputSchema",
      sourceSchema: "workers_Version",
      targetSchema: "workers_Version_input",
      omitFields: [
        "author_email",
        "author_id",
        "created_on",
        "exports_reconciliation",
        "id",
        "migration_tag",
        "number",
        "source",
        "startup_time_ms",
        "urls",
      ],
      stripReadOnlyOnSource: true,
      clearReadOnlyNestedFields: [["annotations", "workers/triggered_by"]],
      description:
        "Derive write-side workers_Version_input schema (retaining write-only secret bindings while omitting server-managed read-only fields) and clear readOnly on response-only workers_Version so Forge does not emit a duplicate WorkersVersionInput2.",
      schemaDescription:
        "Request payload for creating a Worker version (omits server-managed read-only fields while retaining write-only secret binding fields).",
    },
    {
      kind: "patchSchema",
      target:
        "$.components.schemas['workers_Version_input'].properties.annotations.properties['workers/triggered_by']",
      remove: true,
      description:
        "Omit server-managed workers/triggered_by annotation from write-side workers_Version_input.",
    },
    {
      kind: "retargetRef",
      target:
        "$.paths['/accounts/{account_id}/workers/workers/{worker_id}/versions'].post.requestBody.content['application/json'].schema",
      schemaName: "workers_Version_input",
      description:
        "Use write-side workers_Version_input on POST /accounts/{account_id}/workers/workers/{worker_id}/versions requestBody so callers can still upload write-only secret binding fields.",
    },
    {
      kind: "retargetRef",
      target: "$.components.schemas.workers_Version.properties.bindings.allOf[0]",
      schemaName: "workers_bindings_read",
      description:
        "Use read-side workers_bindings_read on workers_Version.bindings because Cloudflare read replies omit secret values from both bindings and env.",
    },
    {
      kind: "patchSchema",
      target: "$.components.schemas.workers_exports_reconciliation_result.readOnly",
      description:
        "Clear readOnly on response-only workers_exports_reconciliation_result so response-only workers_Version does not emit a duplicate workers_VersionInput2.",
      remove: true,
    },
    {
      kind: "retargetRef",
      target:
        "$.components.schemas['workers_version-item-full'].allOf[1].properties.resources.properties.bindings.allOf[0]",
      schemaName: "workers_bindings_read",
      description:
        "Use read-side workers_bindings_read on workers_version-item-full.resources.bindings.",
    },
    {
      kind: "retargetRef",
      target:
        "$.components.schemas['workers_version-item-full'].allOf[1].properties.resources.properties.bindings.items",
      schemaName: "workers_binding_read_item",
      description:
        "Use read-side workers_binding_read_item on workers_version-item-full.resources.bindings.items to match workers_bindings_read.",
    },
    {
      kind: "retargetRef",
      target:
        "$.components.schemas['workers_version-item-full'].allOf[1].properties.resources.properties.bindings.allOf[1].items",
      schemaName: "workers_binding_read_item",
      description:
        "Use read-side workers_binding_read_item on workers_version-item-full.resources.bindings.allOf[1].items to match workers_bindings_read.",
    },
    {
      kind: "retargetRef",
      target:
        "$.components.schemas['workers_script-and-version-settings-item'].properties.bindings.allOf[1].items",
      schemaName: "workers_binding_read_item",
      description:
        "Use read-side workers_binding_read_item on workers_script-and-version-settings-item.bindings.allOf[1].items to match workers_bindings_read.",
    },
    {
      kind: "retargetRef",
      target:
        "$.components.schemas['workers_script-and-version-settings-item'].properties.bindings.allOf[0]",
      schemaName: "workers_bindings_read",
      description:
        "Use read-side workers_bindings_read on workers_script-and-version-settings-item.bindings.",
    },
        {
          kind: "patchSchema",
          target: "$.components.schemas['workers_version-item-short'].properties",
          description:
            "Expose optional version annotations (workers/message, workers/tag, workers/triggered_by) returned by legacy script version list and detail endpoints on workers_version-item-short (inherited by workers_version-item-full).",
      update: {
        annotations: {
          description: "Metadata annotations associated with the version.",
          type: "object",
          readOnly: true,
          properties: {
            "workers/message": {
              description: "Human-readable message about the version.",
              type: "string",
            },
            "workers/tag": {
              description: "User-provided identifier for the version.",
              type: "string",
            },
            "workers/triggered_by": {
              description: "Operation that triggered the creation of the version.",
              type: "string",
            },
          },
        },
      },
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
        oauthScopes: ["workers-observability.read", "workers-scripts.metadata_read"],
        apiTokenGroups: ["Account: Workers Observability: Read", "Account: Workers Scripts: Read"],
        supportsResourceScopedGrants: true,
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
        baselineOAuthScopes: ["workers-observability.read", "workers-scripts.metadata_read"],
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
        oauthScopes: ["workers-scripts.metadata_read", "workers-scripts.content_read"],
        oauthAnyOf: [
          ["workers-scripts.metadata_read", "workers-scripts.content_read"],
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
          "Account: Workers Admin (for creating or deleting Workers, or replacing/clearing existing secret bindings during upload)",
        ],
        enablementSummary:
          "Workers must be initialized on the account (workers.dev subdomain / Workers plan) and the token must have Workers Scripts permissions (plus Workers Admin when creating or deleting a Worker, or replacing/clearing existing secret bindings during upload).",
        enablementSteps: [
          "Open Workers & Pages in the Cloudflare Dashboard for this account.",
          "Confirm Workers is initialized and within your plan's script limit.",
          "Reconnect Cloudflare with Workers Scripts Read/Edit permissions (and Workers Admin when creating or deleting Workers, or replacing/clearing existing secret bindings during upload).",
        ],
        errorCodes: {
          "10023": {
            kind: "missing_permission",
            action: "reconnect_token",
            summary: "Cloudflare rejected the Worker request because the credential is not authorized for this action (code 10023).",
            steps: [
              "Reconnect Cloudflare to grant Workers Scripts Read and Write permissions (and Workers Admin when creating or deleting Workers, or replacing/clearing existing secret bindings during upload).",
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
          "10071": {
            kind: "resource_not_found",
            action: "check_input",
            summary: "The target Worker version ID does not exist for this Worker (code 10071).",
            steps: ["Call listVersions to retrieve valid immutable version UUIDs for this Worker."],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10222": {
            kind: "resource_not_found",
            action: "check_input",
            summary: "This Worker has no versions yet (code 10222).",
            steps: ["Upload a first version with uploadVersion, then retry."],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10220": {
            kind: "invalid_request",
            action: "check_input",
            summary: "Cloudflare refused this version because the Worker's secrets have changed since it was deployed (code 10220).",
            steps: [
              "Do not retry: the same request will be refused again.",
              "Ask the user to review the changed secrets and confirm the rollback in the Cloudflare dashboard, or upload the older code as a new version.",
            ],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10214": {
            kind: "invalid_request",
            action: "check_input",
            summary: "Secrets cannot be modified at the script level while a partial traffic split or undeployed newer Worker version exists (code 10214).",
            steps: [
              "If the latest uploaded version is already meant for production, deploy it to 100% with deployVersion, then use deleteSecret. Otherwise do not promote it just for this: ask the user to change the secret in the Cloudflare dashboard.",
              "Reject any failed secret action and propose a fresh deleteSecret after 100% rollout.",
            ],
            dashboardPath: "/{account_id}/workers-and-pages",
          },
          "10215": {
            kind: "invalid_request",
            action: "check_input",
            summary: "Secrets cannot be modified at the script level while an undeployed newer Worker version or partial traffic split exists (code 10215).",
            steps: [
              "If the latest uploaded version is already meant for production, deploy it to 100% with deployVersion, then use deleteSecret. Otherwise do not promote it just for this: ask the user to change the secret in the Cloudflare dashboard.",
              "Reject any failed secret action and propose a fresh deleteSecret after 100% rollout.",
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
        baselineOAuthScopes: ["workers-scripts.metadata_read", "workers-scripts.content_read"],
        incrementalGrant: {
          id: "worker-admin",
          grantPattern: WORKER_ADMIN_GRANT_URL,
          scopes: [...WORKER_EDITOR_SCOPES, ...WORKER_ADMIN_SCOPES],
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
        "Upload versions, deploy traffic splits, and inspect settings/deployments for a single Worker script.",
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
    // Workers Observability (account-scoped OAuth token; runtime confinement
    // enforces $metadata.service == boundWorker when bound to a single Worker)
    [OBSERVABILITY_QUERY_OP]: {
      family: "Workers Observability",
      slice: "account-observability",
      methodName: "queryTelemetry",
      openapiClient: false,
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
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
      quirks: {
        dynamicEvaluator: "observability-telemetry-query",
        readOnlyPostReason:
          "Cloudflare Workers observability telemetry query endpoint is strictly read-only when dry: true and only persists saved queries when dry: false.",
      },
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
    },

    "POST /accounts/{account_id}/workers/observability/telemetry/keys": {
      family: "Workers Observability",
      slice: "account-observability",
      methodName: "listTelemetryKeys",
      openapiClient: false,
      semantics: { access: "read", dataExposure: "metadata", requestCodec: "json" },
      quirks: {
        readOnlyPostReason:
          "Cloudflare Workers Observability telemetry keys endpoint uses POST for structured filter queries and never mutates state.",
      },
      // Upstream /keys filters are unreliable for single-Worker confinement;
      // fall back to confined /query rows and post-filter.
      confinement: OBSERVABILITY_FALLBACK_CONFINEMENT,
    },
    "POST /accounts/{account_id}/workers/observability/telemetry/values": {
      family: "Workers Observability",
      slice: "account-observability",
      methodName: "listTelemetryValues",
      openapiClient: false,
      semantics: { access: "read", dataExposure: "content", requestCodec: "json" },
      quirks: {
        readOnlyPostReason:
          "Cloudflare Workers Observability telemetry values endpoint uses POST for structured filter queries and never mutates state.",
      },
      confinement: OBSERVABILITY_FALLBACK_CONFINEMENT,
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
      responseShape: { bodyKind: "raw" },
      blobTransport: {
        direction: "download",
        mediaTypes: [
          "multipart/form-data",
          "application/javascript",
          "application/javascript+module",
          "text/javascript",
          "text/javascript+module",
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

    "GET /accounts/{account_id}/workers/scripts/{script_name}/settings": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getSettings",
      semantics: { access: "read", dataExposure: "content" },
      responseShape: { resultPresence: "required", resultShape: { kind: "object" }, invalidEvent: "cloudflare.api.invalid_settings_result", invalidLogMessage: "Cloudflare Worker settings response missing object result" },
      responseProjection: { omitFields: omitBindingSecrets("result.bindings[]") },
    },

    "GET /accounts/{account_id}/workers/scripts/{script_name}/subdomain": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getSubdomain",
      semantics: { access: "read", dataExposure: "metadata" },
      responseShape: SUBDOMAIN_RESPONSE_SHAPE,
    },

    "POST /accounts/{account_id}/workers/scripts/{script_name}/subdomain": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "setSubdomain",
      semantics: { access: "write", dataExposure: "public", requestCodec: "json" },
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
      // Exposes or hides a public *.workers.dev endpoint -> always requires approval
      autoApprovable: false,
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
      requiredOAuthScopes: [...WORKER_EDITOR_SCOPES],
      responseShape: SUBDOMAIN_RESPONSE_SHAPE,
    },
    "GET /accounts/{account_id}/workers/scripts/{script_name}/versions": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listVersions",
      semantics: { access: "read", dataExposure: "metadata" },
      responseShape: {
        resultPresence: "required",
        resultShape: {
          kind: "object",
          fieldTypes: { items: "array" },
        },
        invalidEvent: "cloudflare.api.invalid_versions_collection",
        invalidLogMessage: "Cloudflare Worker version list response returned non-array items",
      },
    },

    "GET /accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getVersion",
      semantics: { access: "read", dataExposure: "content" },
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
        config: {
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
        provisionalId: WORKER_VERSION_PROVISIONAL_ID,
        fullReplace: {
          readOperation: WORKER_VERSION_GET_OP,
          writePropertyPath: "metadata",
          managedFields: [
            "annotations",
            "assets",
            "bindings",
            "containers",
            "exports",
            "keep_bindings",
            "main_module",
            "migrations",
            "modules",
            "package_dependencies",
          ],
          verifiedSpecOmissions: MULTIPART_UPLOAD_VERIFIED_SPEC_OMISSIONS,
          ignoredReadFields: IGNORED_VERSION_LEVEL_READ_FIELDS,
        },
        fallbackFullReplace: [
          {
            readOperation: WORKER_SETTINGS_OP,
            writePropertyPath: "metadata",
            managedFields: ["annotations", "bindings", "keep_bindings", "main_module"],
            verifiedSpecOmissions: MULTIPART_UPLOAD_VERIFIED_SPEC_OMISSIONS,
            ignoredReadFields: IGNORED_SCRIPT_LEVEL_READ_FIELDS,
          },
        ],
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
      executionOutcome: WORKER_LONG_WRITE_OUTCOME,
      writeOnlyRedaction: { fields: ["metadata.assets.jwt", ...bindingSecretFields("metadata.bindings[].")], ...WRITE_ONLY_SECRET_DEFAULTS },
      requiredOAuthScopes: [...WORKER_EDITOR_SCOPES],
      responseShape: VERSION_UPLOAD_RESPONSE_SHAPE,
    },
    "GET /accounts/{account_id}/workers/scripts/{script_name}/deployments": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listDeployments",
      semantics: { access: "read", dataExposure: "metadata" },
      responseShape: {
        resultPresence: "required",
        resultShape: {
          kind: "object",
          requiredFields: ["deployments"],
          fieldTypes: { deployments: "array" },
        },
        invalidEvent: "cloudflare.api.invalid_deployments_collection",
        invalidLogMessage: "Cloudflare Worker deployments response returned non-array deployments",
      },
    },

    "POST /accounts/{account_id}/workers/scripts/{script_name}/deployments": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "deployVersion",
      semantics: { access: "write", dataExposure: "none", requestCodec: "json" },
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
        },
      },
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
      requiredOAuthScopes: [...WORKER_EDITOR_SCOPES],
      responseShape: {
        resultPresence: "required",
        resultShape: {
          kind: "object",
          requiredFields: ["id"],
          fieldPatterns: { id: VERSION_UUID_PATTERN },
        },
        invalidEvent: "cloudflare.api.invalid_deployment_result",
        invalidLogMessage: "Cloudflare deployment creation response missing valid deployment UUID",
      },
    },

    "GET /accounts/{account_id}/workers/scripts/{script_name}/secrets": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listSecrets",
      semantics: { access: "read", dataExposure: "metadata" },
      responseShape: OPTIONAL_COLLECTION_SHAPE,
      responseProjection: { omitFields: ["result[].text", "result[].key_base64", "result[].key_jwk"] },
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
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
      writeOnlyRedaction: { fields: [...bindingSecretFields("")], ...WRITE_ONLY_SECRET_DEFAULTS },
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
      responseShape: {
        resultPresence: "optional",
        resultShape: {
          kind: "object",
          requiredFields: ["name", "type"],
          fieldTypes: { name: "non-empty-string", type: "non-empty-string" },
        },
        invalidEvent: "cloudflare.api.invalid_secret_result",
        invalidLogMessage: "Cloudflare Worker secret response missing required name/type metadata",
      },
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
      // Deletes a value that cannot be read back or restored -> always requires approval.
      autoApprovable: false,
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
      responseShape: { resultPresence: "null-or-absent" },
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
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
      writeOnlyRedaction: { fields: ["previews_base_config.env"], ...WRITE_ONLY_SECRET_DEFAULTS },
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
      responseShape: WORKER_ID_RESPONSE_SHAPE,
    },
    "GET /accounts/{account_id}/workers/workers/{worker_id}": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "getWorker",
      semantics: { access: "read", dataExposure: "content" },
      responseShape: WORKER_ID_RESPONSE_SHAPE,
      responseProjection: { omitFields: ["result.previews_base_config.env"] },
    },

    "GET /accounts/{account_id}/workers/workers/{worker_id}/versions": {
      family: "Workers Deploy",
      slice: "worker-script",
      methodName: "listWorkerVersions",
      semantics: { access: "read", dataExposure: "content" },
      responseShape: REQUIRED_COLLECTION_SHAPE,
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
        provisionalId: WORKER_VERSION_PROVISIONAL_ID,
        fullReplace: {
          readOperation: WORKER_VERSION_GET_OP,
          managedFields: [
            "annotations",
            "assets",
            "bindings",
            "containers",
            "exports",
            "main_module",
            "migrations",
            "modules",
            "package_dependencies",
          ],
          ignoredReadFields: IGNORED_VERSION_LEVEL_READ_FIELDS,
        },
        fallbackFullReplace: [
          {
            readOperation: WORKER_SETTINGS_OP,
            managedFields: ["annotations", "bindings", "main_module", "modules"],
            ignoredReadFields: IGNORED_SCRIPT_LEVEL_READ_FIELDS,
          },
        ],
      },
      executionOutcome: WORKER_LONG_WRITE_OUTCOME,
      writeOnlyRedaction: { fields: ["assets.jwt", ...bindingSecretFields("bindings[]."), "env"], ...WRITE_ONLY_SECRET_DEFAULTS },
      requiredOAuthScopes: [...WORKER_EDITOR_SCOPES],
      responseShape: VERSION_UPLOAD_RESPONSE_SHAPE,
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
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
      responseShape: {
        bodyKind: "envelope",
        allowEmptyBody: true,
        resultPresence: "null-or-absent",
      },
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
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
      requiredOAuthScopes: [...WORKER_ADMIN_SCOPES],
      responseShape: { resultPresence: "null-or-absent" },
    },
  },
});
