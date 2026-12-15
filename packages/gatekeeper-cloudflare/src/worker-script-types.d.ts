/**
 * Agent-facing TypeScript declarations for the Cloudflare Worker Script gatekeeper.
 *
 * Scoped to a single Cloudflare Worker script (`{account_id}/{script_name}`).
 * Supports safe two-step deploys (`uploadVersion` at 0% traffic -> `deployVersion`
 * for canary splits or 100% rollout -> `rollbackDeployment`), version & deployment
 * inspection, subdomain status, and secret / script lifecycle operations.
 * Secret values are never returned in reads.
 */

/** Binding summary exposed on a Worker script's settings or version (secret values are never returned). */
export interface WorkerBindingSummary {
  /** Binding name in Worker `env`. */
  name: string;
  /** Binding type (for example, `"kv_namespace"`, `"r2_bucket"`, `"secret_text"`, `"plain_text"`). */
  type: string;
}

/** Configuration summary for the bound Worker script. */
export interface WorkerScriptSettings {
  /** Worker script name. */
  scriptName: string;
  /** Compatibility date string, when configured. */
  compatibilityDate?: string;
  /** Enabled compatibility flags. */
  compatibilityFlags: string[];
  /** Configured bindings (names and types only; secret values are omitted). */
  bindings: WorkerBindingSummary[];
  /** Whether top-level Workers Observability is enabled on this script (`observability.enabled`). */
  observabilityEnabled?: boolean;
  /** Whether Workers Logs is enabled on this script (`observability.logs.enabled`, or `false` when observability is disabled). */
  logsEnabled?: boolean;
  /** Whether Logpush is enabled on this script. */
  logpush?: boolean;
  /** Auto-carried OpenAPI-writable version settings currently active on this Worker (for example `limits`, `placement`, `cache_options`). */
  runtimeSettings?: { [key: string]: WorkerJsonValue };
  /** Non-round-trippable live fields observed on `GET /settings` that a version upload cannot preserve (for example `containers`, `assets`, `migrations`). */
  unmodeledLiveFields?: { [key: string]: WorkerJsonValue };
}

/** A single module or asset returned when downloading a Worker script's content. */
export interface WorkerScriptContentModule {
  /** Module filename or form part name (for example, `"index.js"` or `"helper.mjs"`). */
  filename: string;
  /** Normalized media type for this module (for example, `"application/javascript+module"`). */
  contentType: string;
  /** Byte length of this module. */
  sizeBytes: number;
  /** UTF-8 source text; omitted when `isBinary` is `true` or when `contentOmitted` is `true`. */
  content?: string;
  /** True when the module is binary (for example, WebAssembly) and `content` is omitted. */
  isBinary: boolean;
  /** True when a text module's `content` was omitted because inline source output exceeded the inspection cap. */
  contentOmitted?: boolean;
}

/** Options for downloading source modules of the bound Worker script. */
export interface GetScriptContentInput {
  /** Optional version identifier to inspect; returns the latest uploaded script when omitted. */
  versionId?: string;
}

/** Downloaded source content for the bound Worker script. */
export interface WorkerScriptContent {
  /** Worker script name. */
  scriptName: string;
  /** Immutable version identifier for live reads, or staged version handle for pending uploads, when available. */
  versionId?: string;
  /** Entrypoint module filename when reported by version metadata. */
  mainModule?: string;
  /**
   * Decoded source representation: `"multipart"` for multi-module bundles (including JSON
   * version-module payloads), `"javascript"` for single-file script downloads, or `"empty"` when
   * the response contains no source modules (which does not imply the Worker has no versions
   * or is undeployed).
   */
  format: "multipart" | "javascript" | "empty";
  /**
   * Normalized top-level response media type without parameters (for example,
   * `"multipart/form-data"`, `"application/json"`, or `"application/javascript"`); omitted when
   * `format` is `"empty"`.
   */
  contentType?: string;
  /** Total downloaded payload size in bytes. */
  totalBytes: number;
  /** Individual modules or single-file script entry extracted from the download. */
  modules: WorkerScriptContentModule[];
}

/** Workers.dev subdomain availability and URLs for the bound Worker script. */
export interface WorkerSubdomainStatus {
  /** Whether the Worker is reachable on the account's `workers.dev` subdomain. */
  enabled: boolean;
  /**
   * Whether per-version preview URLs are enabled on `workers.dev`.
   * Follows `enabled` when Cloudflare omits `previews_enabled`, or `null` when
   * the API cannot establish subdomain state (e.g. a 0-version Worker whose
   * subdomain endpoint returns 404 and has no established Worker subdomain state).
   */
  previewsEnabled: boolean | null;
  url?: string;
  /**
   * Raw host suffix from Cloudflare's `preview_url_suffix` field, when the account owns a `workers.dev` subdomain.
   * Prepend a preview alias or the first 8 characters of a version UUID directly (`https://<prefix><previewUrlSuffix>`,
   * since Cloudflare includes the leading hyphen, for example `-my-worker.my-subdomain.workers.dev`).
   * Present whenever the account owns a `workers.dev` subdomain even if `previewsEnabled` is `false`.
   */
  previewUrlSuffix?: string;
}

/** Input for enabling or disabling `workers.dev` routing and preview URLs on the bound Worker script. */
export interface SetWorkerSubdomainInput {
  /** Whether the Worker should serve traffic on the account's `workers.dev` subdomain. */
  enabled: boolean;
  /** Optional override for whether per-version preview URLs are enabled on `workers.dev`. */
  previewsEnabled?: boolean;
}

/** Result returned after updating `workers.dev` availability for the bound Worker script. */
export interface SetWorkerSubdomainResult extends WorkerSubdomainStatus {
  /** Bound Worker script name. */
  scriptName: string;
}

/** Query options for listing immutable versions of the bound Worker script. */
export interface ListWorkerVersionsInput {
  /** When `true`, returns only versions that can be used in a deployment (ignores pagination). */
  deployable?: boolean;
  /** 1-based page number. */
  page?: number;
  /** Number of versions per page. */
  perPage?: number;
}

/** Summary of an uploaded immutable Worker version. */
export interface WorkerVersionSummary {
  /** Immutable version UUID. */
  id: string;
  /** Sequential version number, when reported. */
  number?: number;
  /** ISO-8601 creation timestamp, when reported. */
  createdOn?: string;
  /** Source that created the version (for example, `"api"`, `"wrangler"`, `"dash"`). */
  source?: string;
  /** Author email when reported. */
  authorEmail?: string;
  /** Human-readable version message annotation (`workers/message`), when present. */
  message?: string;
  /** Version tag annotation (`workers/tag`), when present. */
  tag?: string;
  /** Version preview alias annotation (`workers/alias`), when present. */
  alias?: string;
  /** Whether a preview URL is available for this version. */
  hasPreview?: boolean;
}

/** Detailed inspection of a single immutable Worker version. */
export interface WorkerVersionDetail extends WorkerVersionSummary {
  /** Hashed script content ETag, when reported. */
  etag?: string;
  /** Exported default handler names (for example, `["fetch"]`), when reported by Cloudflare. */
  handlers?: string[];
  /** Compatibility date recorded on this version, when set. */
  compatibilityDate?: string;
  /** Compatibility flags recorded on this version. */
  compatibilityFlags: string[];
  /** Usage model recorded on this version, when set. */
  usageModel?: string;
  /** Bindings attached to this version (names and types only; secret values omitted). */
  bindings: WorkerBindingSummary[];
  /** Additional runtime settings recorded on this version (for example `limits`, `placement`, `cache_options`), when present. */
  runtimeSettings?: { [key: string]: WorkerJsonValue };
}

/** A single version allocation inside a Worker deployment. */
export interface WorkerDeploymentVersionSplit {
  /** Worker version UUID. */
  versionId: string;
  /** Percentage of production traffic routed to this version (`>= 0` and `<= 100`, e.g. `0` for smoke-test entries or `0.01 - 100`). */
  percentage: number;
}

/** Deployment summary for the bound Worker script. */
export interface WorkerDeploymentSummary {
  /** Deployment UUID. */
  id: string;
  /** ISO-8601 creation timestamp, when reported. */
  createdOn?: string;
  /** Deployment source (for example, `"api"`, `"wrangler"`, `"rollback"`). */
  source?: string;
  /** Author email when reported. */
  authorEmail?: string;
  /** Human-readable deployment message, when reported. */
  message?: string;
  /** Version splits active in this deployment. */
  versions: WorkerDeploymentVersionSplit[];
}

/** Metadata for a secret configured on the bound Worker script (value is never returned). */
export interface WorkerSecretMetadata {
  /** Secret binding name. */
  name: string;
  /** Secret type (typically `"secret_text"`). */
  type: string;
}

/** Supported MIME types for Worker upload modules. */
export type WorkerModuleContentType =
  | "application/javascript+module"
  | "application/javascript"
  | "text/javascript"
  | "application/source-map"
  | "text/plain"
  | "text/html"
  | "text/css"
  | "application/wasm"
  | "application/octet-stream";

/** UTF-8 source module uploaded inline in a Worker version. */
export interface WorkerTextModuleFile {
  /** Module filename (for example, `"index.js"` or `"lib/router.js"`). Must not contain `..` or leading `/`. */
  filename: string;
  /** UTF-8 source contents of the module. */
  content: string;
  /**
   * Optional MIME type. Defaults to `"application/javascript+module"` for `.js`/`.mjs`,
   * `"application/source-map"` for `.map`, and `"text/plain"` for `.txt`, `.json`, `_headers`, and `_redirects`.
   */
  contentType?: WorkerModuleContentType;
}

/** Raw binary module (for example, WebAssembly or binary data) uploaded as standard base64. */
export interface WorkerBinaryModuleFile {
  /** Module filename (for example, `"math.wasm"` or `"assets/data.bin"`). Must not contain `..` or leading `/`. */
  filename: string;
  /** Standard base64-encoded raw bytes of the module. */
  contentBase64: string;
  /**
   * Optional MIME type. Defaults to `"application/wasm"` for `.wasm` and
   * `"application/octet-stream"` for other binary extensions.
   */
  contentType?: WorkerModuleContentType;
}

/** A single ES module or binary module included in a Worker version upload. */
export type WorkerModuleFile = WorkerTextModuleFile | WorkerBinaryModuleFile;

/** JSON object accepted by Worker settings and `"json"` Worker bindings. */
export interface WorkerJsonObject {
  [key: string]: WorkerJsonValue;
}

/** JSON value accepted by `"json"` Worker bindings. */
export type WorkerJsonValue =
  | null
  | boolean
  | number
  | string
  | WorkerJsonValue[]
  | WorkerJsonObject;

/**
 * Non-secret Worker binding attached to an uploaded Worker version.
 * Secret bindings must never be passed here; use `putSecret` and `deleteSecret` instead.
 */
export type WorkerBindingInput =
  | { name: string; type: "plain_text"; text: string }
  | { name: string; type: "json"; json: WorkerJsonValue }
  | { name: string; type: "kv_namespace"; namespace_id: string }
  | { name: string; type: "d1"; id: string }
  | {
      name: string;
      type: "r2_bucket";
      bucket_name: string;
      jurisdiction?: "eu" | "fedramp" | "fedramp-high" | "us";
    }
  | { name: string; type: "service"; service: string; environment?: string; entrypoint?: string }
  | {
      name: string;
      type: "durable_object_namespace";
      class_name?: string;
      namespace_id?: string;
      script_name?: string;
      environment?: string;
    }
  | { name: string; type: "queue"; queue_name: string }
  | { name: string; type: "ai" }
  | { name: string; type: "images" }
  | { name: string; type: "browser" }
  | { name: string; type: "version_metadata" }
  | { name: string; type: "assets" }
  | { name: string; type: "vectorize"; index_name: string }
  | { name: string; type: "hyperdrive"; id: string }
  | { name: string; type: "analytics_engine"; dataset: string }
  | {
      name: string;
      type: "workflow";
      workflow_name: string;
      class_name?: string;
      script_name?: string;
    }
  | {
      name: string;
      type: "send_email";
      destination_address?: string;
      allowed_destination_addresses?: string[];
      allowed_sender_addresses?: string[];
    }
  | { name: string; type: "secrets_store_secret"; store_id: string; secret_name: string }
  | { name: string; type: "mtls_certificate"; certificate_id: string }
  | { name: string; type: "pipelines"; pipeline: string }
  | { name: string; type: "dispatch_namespace"; namespace: string }
  | {
      name: string;
      type: "ratelimit";
      namespace_id: string;
      simple: { limit: number; period: 10 | 60 };
    };

/**
 * Input for uploading a new immutable Worker version at 0% production traffic.
 *
 * By default, omitted bindings (when `keepBindings` is `true` or omitted) and
 * omitted runtime settings (`compatibilityDate`, `compatibilityFlags`,
 * `usageModel`, `settings`) inherit from the latest uploaded version (matching
 * Cloudflare's `POST /versions` inheritance semantics).
 */
export interface UploadWorkerVersionInput {
  /** Entrypoint module filename matching one of the entries in `modules` (for example, `"index.js"`). */
  mainModule: string;
  /** One or more module files to upload. */
  modules: WorkerModuleFile[];
  /** Optional human-readable version message (`annotations["workers/message"]`). */
  message?: string;
  /** Optional version tag (`annotations["workers/tag"]`). Maximum 100 UTF-8 bytes. */
  tag?: string;
  /**
   * Optional preview alias (`annotations["workers/alias"]`). Must start with a
   * lowercase ASCII letter, contain only lowercase ASCII letters, digits, and
   * hyphens, and the combined `<alias>-<workerName>` subdomain label must be at
   * most 63 characters. Unsupported on the first upload of a 0-version Worker
   * (Cloudflare's modern versions API does not accept `workers/alias`).
   */
  alias?: string;
  /**
   * Non-secret Worker bindings to attach to this version.
   * Secret bindings are rejected here; use `putSecret` to manage secrets.
   */
  bindings?: WorkerBindingInput[];
  /**
   * Preserve bindings (including secrets) from the latest version not overridden by
   * `bindings`. Defaults to `true`. Setting `false` clears unpreserved bindings.
   */
  keepBindings?: boolean;
  /**
   * Optional compatibility date override (`YYYY-MM-DD`); inherits from the latest uploaded
   * version when omitted (or uses the default date for a 0-version Worker).
   */
  compatibilityDate?: string;
  /**
   * Optional compatibility flags override; inherits from the latest uploaded version when
   * omitted, or clears them when set to `[]`.
   */
  compatibilityFlags?: string[];
  /** Optional usage model override; inherits from the latest uploaded version when omitted. */
  usageModel?: "standard" | "bundled" | "unbound";
  /**
   * Optional version-scoped runtime settings overrides (for example `limits`, `placement`, `cache_options`).
   * Omitted fields are automatically carried forward from the latest uploaded version;
   * set a key to `null` to clear an inherited setting.
   */
  settings?: { [key: string]: WorkerJsonValue };
}

/** Result returned after uploading a new Worker version (0% live traffic until deployed). */
export interface UploadWorkerVersionResult {
  /** Bound Worker script name. */
  scriptName: string;
  /**
   * Version handle returned for this upload that can be passed directly to
   * `deployVersion()`, `rollbackDeployment()`, `getVersion()`, or `getScriptContent()`.
   * Resolves automatically to the provider's immutable version UUID once uploaded.
   */
  versionId: string;
}
/** Input for shifting live traffic to up to two uploaded Worker versions (canary split or 100% rollout). */
export interface DeployWorkerVersionInput {
  /** Target version allocations (1 or 2 full version UUIDs); percentages must sum to `100` (0% allowed for smoke tests). */
  versions: WorkerDeploymentVersionSplit[];
  /** Optional human-readable deployment message (`annotations["workers/message"]`). */
  message?: string;
}

/**
 * Result returned after creating a Worker deployment.
 * Call `listDeployments()` to inspect the created deployment UUID and timestamps.
 */
export interface WorkerDeploymentResult {
  /** Bound Worker script name. */
  scriptName: string;
  /** Active version percentage splits submitted for the deployment. */
  versions: WorkerDeploymentVersionSplit[];
}
/**
 * Input for creating or rotating a Worker secret binding.
 * Uses Cloudflare's legacy Worker script secret endpoint, which immediately creates and
 * deploys a new Worker version to production and is rejected if the Worker has an
 * uploaded version that has not yet been deployed.
 */
export interface PutWorkerSecretInput {
  /** Secret binding name (for example, `"STRIPE_API_KEY"`). Must not contain the secret value. */
  name: string;
  /**
   * Secret value to store (never returned in reads). Maximum 5 KB (5,120 UTF-8 bytes), well-formed UTF-16.
   * For pre-existing sensitive credentials that should not appear in model transcripts, prefer asking
   * the user to set them directly in the Cloudflare Dashboard or via `wrangler secret put`.
   */
  text: string;
}

/** Input for rolling back the bound Worker script 100% to a previous version. */
export interface RollbackWorkerInput {
  /** Target Worker version UUID to restore to 100% traffic. */
  versionId: string;
  /** Optional human-readable rollback message. */
  message?: string;
}

/** Result returned after setting or deleting a Worker secret (which creates and deploys a new Worker version). */
export interface WorkerSecretChangeResult {
  /** Bound Worker script name. */
  scriptName: string;
  /** Secret binding name affected. */
  name: string;
}

/**
 * Result returned after rolling back the bound Worker script to a previous version.
 * Call `listDeployments()` to inspect the created deployment UUID and timestamps.
 */
export interface WorkerRollbackResult {
  /** Bound Worker script name. */
  scriptName: string;
  /** Target version UUID activated at 100% traffic. */
  versionId: string;
}
/** Result returned after deleting the bound Worker script. */
export interface DeleteWorkerScriptResult {
  /** Name of the Worker script deleted. */
  scriptName: string;
}

/** Agent-facing session for a single bound Cloudflare Worker script. */
export interface CloudflareWorkerScriptSession {
  /** Downloads the bound Worker script's source modules for `input.versionId` or the latest uploaded script when omitted (binary modules omit `content`). */
  getScriptContent(input?: GetScriptContentInput): Promise<WorkerScriptContent>;
  /** Returns settings, compatibility flags, observability status, and binding summaries (no secret values). */
  getSettings(): Promise<WorkerScriptSettings>;
  /** Returns whether the Worker and version preview URLs are enabled on `workers.dev`, along with any assigned URLs. */
  getSubdomain(): Promise<WorkerSubdomainStatus>;
  /** Enables or disables `workers.dev` routing and preview URLs on the bound Worker script. */
  setSubdomain(input: SetWorkerSubdomainInput): Promise<SetWorkerSubdomainResult>;
  listVersions(input?: ListWorkerVersionsInput): Promise<WorkerVersionSummary[]>;
  /** Returns detailed metadata, handlers, runtime config, and bindings for one Worker version. */
  getVersion(versionId: string): Promise<WorkerVersionDetail>;
  /**
   * Lists recent deployments and active percentage splits for the bound Worker script in newest-first order.
   * Index `0` is the active deployment currently serving production traffic (when the array is non-empty).
   */
  listDeployments(): Promise<WorkerDeploymentSummary[]>;
  /** Lists secret binding names configured on the bound Worker script (values are never exposed). */
  listSecrets(): Promise<WorkerSecretMetadata[]>;
  /**
   * Uploads a new immutable ES-module Worker version at 0% live deployment traffic.
   * Omitted bindings (with `keepBindings` true/omitted) and omitted runtime settings inherit
   * from the latest uploaded version rather than the active production deployment
   * when an undeployed newer version exists; inspect `getVersion()` or pass explicit overrides
   * to target different settings.
   *
   * Note: if preview URLs (`previews_enabled`) are enabled and supported for the Worker (for
   * example, Workers that do not implement Durable Objects), Cloudflare may expose an HTTPS
   * Version URL for the uploaded version before `deployVersion()` is called, and requests to
   * that URL run against the Worker's configured bindings (including production bindings).
   * Check `getSubdomain()` before assuming an uploaded version is unreachable.
   */
  uploadVersion(input: UploadWorkerVersionInput): Promise<UploadWorkerVersionResult>;
  /** Creates a new percentage deployment for 1 or 2 versions (each percentage `>= 0` and `<= 100`, summing to `100`; `0` allowed for smoke tests). */
  deployVersion(input: DeployWorkerVersionInput): Promise<WorkerDeploymentResult>;
  /** Rolls back the bound Worker script 100% to a prior version UUID. */
  rollbackDeployment(input: RollbackWorkerInput): Promise<WorkerRollbackResult>;
  /**
   * Adds or updates a secret binding on the bound Worker script.
   * Uses `await-decision` delivery: pauses the agent turn until the human approves or rejects
   * the action so subsequent reads/mutations observe live state rather than assuming deployment.
   * The secret value is never logged, echoed in responses, or stored in the
   * action log; while pending execution it is encrypted in Durable Object storage
   * with an expiring wrapping key lease and deleted once applied, cancelled, or
   * terminally failed.
   * Uses Cloudflare's legacy script-level secret endpoint, which requires a single 100%
   * deployment of the latest version (error code 10215) and cannot preserve an active
   * gradual/split deployment or undeployed newer Worker version (use `wrangler versions secret put`
   * to rotate secrets without changing the current rollout).
   */
  putSecret(input: PutWorkerSecretInput): Promise<WorkerSecretChangeResult>;

  /**
   * Deletes a secret binding from the bound Worker script.
   * Uses `await-decision` delivery: pauses the agent turn until the human approves or rejects
   * the action so subsequent reads/mutations observe live state rather than assuming deployment.
   * Uses Cloudflare's legacy script-level secret endpoint, which requires a single 100%
   * deployment of the latest version (error code 10215) and cannot preserve an active
   * gradual/split deployment or undeployed newer Worker version (use `wrangler versions secret delete`
   * to remove secrets without changing the current rollout).
   */
  deleteSecret(name: string): Promise<WorkerSecretChangeResult>;
  /** Permanently deletes the bound Worker script (irreversible). */
  deleteScript(): Promise<DeleteWorkerScriptResult>;
}
