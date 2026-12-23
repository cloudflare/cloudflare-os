/** Agent-facing TypeScript declarations for a single Cloudflare Worker script (`{account_id}/{script_name}`): two-step deploys (`uploadVersion` -> `deployVersion` -> `rollbackDeployment`), version/deployment/subdomain inspection, and lifecycle operations. Secret values are never returned in reads. */
/** Binding summary exposed on a Worker script's settings or version (secret values are omitted). */
export interface WorkerBindingSummary { name: string; type: string; }

/** Configuration summary for the bound Worker script. */
export interface WorkerScriptSettings {
  scriptName: string;
  compatibilityDate?: string;
  compatibilityFlags: string[];
  /** Verified active binding summaries, or `null` when `/settings` omitted `bindings` and no single 100% active version could supply them (inspect deployed versions with `listDeployments()` and `getVersion()`). */
  bindings: WorkerBindingSummary[] | null;
  /** Whether top-level Workers observability is enabled (`observability.enabled`). */
  observabilityEnabled?: boolean;
  /** Whether Workers Logs are enabled (`observability.logs.enabled`). */
  logsEnabled?: boolean;
  usageModel?: string;
  /** Script-level runtime settings returned for this Worker (e.g. `limits`, `placement`, `cache_options`). */
  runtimeSettings?: { [key: string]: WorkerJsonValue };
}

/** A single module or asset returned when downloading a Worker script's content. */
export interface WorkerScriptContentModule {
  filename: string;
  contentType: string;
  sizeBytes: number;
  /** UTF-8 source text; omitted when `isBinary` or `contentOmitted` is `true`. */
  content?: string;
  isBinary: boolean;
  /** True when a text module's `content` was omitted due to the inline inspection cap. */
  contentOmitted?: boolean;
}

/** Options for downloading source modules of the bound Worker script (`versionId` defaults to the latest uploaded script). */
export interface GetScriptContentInput { versionId?: string; }

/** Downloaded source content for the bound Worker script. */
export interface WorkerScriptContent {
  scriptName: string;
  versionId?: string;
  mainModule?: string;
  format: "multipart" | "javascript" | "empty";
  contentType?: string;
  totalBytes: number;
  modules: WorkerScriptContentModule[];
  /** True when source maps were omitted because fetching modules with source maps exceeded the response size limit. */
  sourcemapsOmitted?: boolean;
}

/** Workers.dev subdomain availability and URLs for the bound Worker script. */
export interface WorkerSubdomainStatus {
  /** Whether the `workers.dev` route is enabled, or `null` when Cloudflare omits `enabled`. */
  enabled: boolean | null;
  /** Whether per-version preview URLs are enabled, or `null` when Cloudflare omits `previews_enabled`. */
  previewsEnabled: boolean | null;
  url?: string;
  /** Preview URL suffix (`-<script>.<subdomain>.workers.dev`); prepend an alias or 8-char version prefix. */
  previewUrlSuffix?: string;
}

/** Input for enabling or disabling `workers.dev` routing and preview URLs on the bound Worker script. */
export interface SetWorkerSubdomainInput {
  /** Whether the Worker should serve traffic on the account's `workers.dev` subdomain. */
  enabled: boolean;
  /** Optional override for whether per-version preview URLs are enabled on `workers.dev`. */
  previewsEnabled?: boolean;
}

/** Submission receipt returned when queuing a `workers.dev` subdomain update; call `getSubdomain()` to confirm live state. */
export interface SetWorkerSubdomainResult {
  /** Bound Worker script name. */
  scriptName: string;
  /** `"submitted"` once the subdomain update is queued for confirmation; live `workers.dev` routing does not change until applied. Call `getSubdomain()` to confirm live state. */
  status: "submitted";
  /** Requested `workers.dev` enabled state queued for application (not yet live). */
  enabled: boolean;
  /** Requested preview URL enabled state queued for application (not yet live). */
  previewsEnabled: boolean;
  /** Current `workers.dev` URL observed before the queued update, if available. */
  url?: string;
  /** Current preview URL suffix observed before the queued update, if available. */
  previewUrlSuffix?: string;
}

/** Query options for listing immutable versions of the bound Worker script. */
export interface ListWorkerVersionsInput {
  /** When `true`, returns only deployable versions (ignores pagination). */
  deployable?: boolean;
  page?: number;
  perPage?: number;
}

/** Query options for listing deployments of the bound Worker script. */
export interface ListWorkerDeploymentsInput {
  /** Start of the deployment creation time range, inclusive (ISO-8601 timestamp). */
  since?: string;
  /** End of the deployment creation time range, inclusive (ISO-8601 timestamp). */
  until?: string;
  /** 1-based page number (defaults to 1, max 1000). */
  page?: number;
  /** Results per page (defaults to 10, max 100). */
  perPage?: number;
}

/** Summary of an uploaded immutable Worker version. */
export interface WorkerVersionSummary {
  id: string;
  number?: number;
  createdOn?: string;
  source?: string;
  authorEmail?: string;
  message?: string;
  tag?: string;
  alias?: string;
  hasPreview?: boolean;
}

/** Detailed inspection of a single immutable Worker version. */
export interface WorkerVersionDetail extends WorkerVersionSummary {
  etag?: string;
  handlers?: string[];
  compatibilityDate?: string;
  compatibilityFlags: string[];
  usageModel?: string;
  bindings: WorkerBindingSummary[];
  runtimeSettings?: { [key: string]: WorkerJsonValue };
}

/** A single version allocation inside a Worker deployment. */
export interface WorkerDeploymentVersionSplit {
  versionId: string;
  /** Percentage of production traffic routed to this version (`0` to `100`). */
  percentage: number;
}

/** Deployment summary for the bound Worker script. */
export interface WorkerDeploymentSummary {
  id: string;
  createdOn?: string;
  source?: string;
  authorEmail?: string;
  message?: string;
  versions: WorkerDeploymentVersionSplit[];
}

/** Supported MIME types for Worker upload modules. */
export type WorkerModuleContentType =
  | "application/javascript+module"
  | "text/javascript+module"
  | "application/javascript"
  | "text/javascript"
  | "application/source-map"
  | "text/plain"
  | "application/wasm"
  | "application/octet-stream";

/** UTF-8 source module uploaded inline in a Worker version. */
export interface WorkerTextModuleFile {
  /** Module filename (for example, `"index.js"` or `"lib/router.js"`). Must not contain `..` or leading `/`. */
  filename: string;
  /** UTF-8 source contents of the module. */
  content: string;
  /** Optional MIME type. Defaults to `"application/javascript+module"` for `.js`/`.mjs`, `"application/source-map"` for `.map`, `"text/plain"` for `.txt`/`_headers`/`_redirects`, and `"application/octet-stream"` for other extensions. */
  contentType?: WorkerModuleContentType;
}

/** Raw binary module (for example, WebAssembly or binary data) uploaded as standard base64. */
export interface WorkerBinaryModuleFile {
  /** Module filename (for example, `"math.wasm"` or `"assets/data.bin"`). Must not contain `..` or leading `/`. */
  filename: string;
  /** Standard base64-encoded raw bytes of the module. */
  contentBase64: string;
  /** Optional MIME type. Defaults to `"application/wasm"` for `.wasm` and `"application/octet-stream"` for other binary extensions. */
  contentType?: WorkerModuleContentType;
}

/** A single ES module or binary module included in a Worker version upload. */
export type WorkerModuleFile = WorkerTextModuleFile | WorkerBinaryModuleFile;

/** JSON object value accepted by Worker settings and `"json"` Worker bindings. */
export interface WorkerJsonObject {
  [key: string]: WorkerJsonValue;
}

/** JSON value accepted by Worker settings and `"json"` Worker bindings. */
export type WorkerJsonValue =
  | null
  | boolean
  | number
  | string
  | WorkerJsonValue[]
  | WorkerJsonObject;

/** Non-secret Worker-local binding attached to an uploaded Worker version. Cross-resource and secret bindings require separate destination grants and cannot be attached or retargeted via `uploadVersion`. An `"assets"` binding can only bind an inherited static asset bundle on a Worker that already has static assets (`uploadVersion` does not upload new asset bundles). */
export type WorkerBindingInput =
  | { name: string; type: "plain_text"; text: string }
  | { name: string; type: "json"; json: WorkerJsonValue }
  | { name: string; type: "version_metadata" }
  | { name: string; type: "assets" };

/**
 * Input for uploading a new immutable Worker version at 0% production traffic.
 * By default, omitted bindings (when `keepBindings` is `true` or omitted) and omitted runtime settings
 * (`compatibilityDate`, `compatibilityFlags`, `usageModel`, `settings`) inherit from the latest uploaded
 * version (matching Cloudflare's `POST /versions` inheritance semantics).
 */
export interface UploadWorkerVersionInput {
  /** Entrypoint module filename matching one of the entries in `modules` (for example, `"index.js"`). */
  mainModule: string;
  /** Complete module bundle for the new version (replaces the entire module set; unchanged modules are not carried forward by reference, so supply all files from original build artifacts whenever `getScriptContent()` omits binary or oversized module bytes). */
  modules: WorkerModuleFile[];
  /** Optional human-readable version message (`annotations["workers/message"]`). */
  message?: string;
  /** Optional version tag (`annotations["workers/tag"]`). Maximum 100 UTF-8 bytes. */
  tag?: string;
  /** Optional preview alias (`annotations["workers/alias"]`). Must start with a lowercase ASCII letter, contain only lowercase ASCII letters, digits, and `-` hyphens, and the combined `<alias>-<workerName>` subdomain label must be at most 63 characters. Unsupported on the first upload of a 0-version Worker (Cloudflare's modern versions API does not accept `workers/alias`). */
  alias?: string;
  /** Non-secret Worker-local bindings (`plain_text`, `json`, `version_metadata`, `assets`) to attach to this version. An `"assets"` binding can only bind an inherited static asset bundle (rejected when the Worker has no assets, including on the first upload). Cross-resource and secret bindings are rejected here; existing cross-resource and secret bindings are preserved unchanged when `keepBindings` is true or omitted. */
  bindings?: WorkerBindingInput[];
  /** Preserve existing bindings (including inherited cross-resource and secret bindings) from the latest version not overridden by `bindings`. Defaults to `true`. Setting `false` clears unpreserved bindings. */
  keepBindings?: boolean;
  /** Selectively remove specific inherited binding names while preserving all other bindings (including inherited cross-resource and secret bindings). Requires `keepBindings` to be `true` (or omitted). Removing a secret requires Workers Admin permission. */
  removeBindings?: string[];
  /** Optional compatibility date override (`YYYY-MM-DD`); inherits from the latest uploaded version when omitted (or uses the default date for a 0-version Worker). */
  compatibilityDate?: string;
  /** Optional compatibility flags override; inherits from the latest uploaded version when omitted, or clears them when set to `[]`. */
  compatibilityFlags?: string[];
  /** Optional usage model override; inherits from the latest uploaded version when omitted. */
  usageModel?: "standard" | "bundled" | "unbound";
  /** Optional version-scoped runtime settings overrides (for example `limits`, `placement`, `cache_options`). Omitted fields are automatically carried forward from the latest uploaded version; set a key to `null` to clear an inherited setting. */
  settings?: { [key: string]: WorkerJsonValue };
}

/** Submission receipt returned when queuing a new Worker version upload (0% live traffic until deployed). `getVersion(receipt.versionId)` and `listVersions()` can return staged data while the upload is pending: if the returned `id` still matches `receipt.versionId`, the upload is still pending; a provider UUID confirms it was uploaded (not deployed). */
export interface UploadWorkerVersionResult {
  /** Bound Worker script name. */
  scriptName: string;
  /** Version handle queued for this upload that can be passed directly to `deployVersion()`, `rollbackDeployment()`, `getVersion()`, or `getScriptContent()`. Resolves automatically to the provider's immutable version UUID once uploaded. */
  versionId: string;
}

/** Input for shifting live traffic to up to two uploaded Worker versions (canary split or 100% rollout). */
export interface DeployWorkerVersionInput {
  /** Target version allocations (1 or 2 full version UUIDs); each percentage must be `0` or `0.01`–`100` and sum to `100` (`0` allowed for smoke tests). */
  versions: WorkerDeploymentVersionSplit[];
  /** Optional human-readable deployment message (`annotations["workers/message"]`). */
  message?: string;
}

/** Submission receipt returned when queuing a Worker deployment; call `listDeployments()` to confirm live state and inspect the created deployment UUID and timestamps. */
export interface WorkerDeploymentResult {
  /** Bound Worker script name. */
  scriptName: string;
  /** `"submitted"` once the deployment request is queued for confirmation; live traffic routing does not change until applied. Call `listDeployments()` to confirm live state. */
  status: "submitted";
  /** Requested version percentage splits queued for deployment (not yet active). */
  versions: WorkerDeploymentVersionSplit[];
}

/** Input for rolling back the bound Worker script 100% to a previous version. */
export interface RollbackWorkerInput {
  /** Target Worker version UUID to restore to 100% traffic. */
  versionId: string;
  /** Optional human-readable rollback message. */
  message?: string;
}

/** Submission receipt returned when queuing a rollback of the bound Worker script; call `listDeployments()` to confirm live state and inspect the created deployment UUID and timestamps. */
export interface WorkerRollbackResult {
  /** Bound Worker script name. */
  scriptName: string;
  /** `"submitted"` once the rollback request is queued for confirmation; live traffic remains on the current deployment until applied. Call `listDeployments()` to confirm live state. */
  status: "submitted";
  /** Requested target version UUID queued for 100% traffic rollback (not yet active). */
  versionId: string;
}

/** Result returned when queuing irreversible deletion of the bound Worker script. */
export interface DeleteWorkerScriptResult {
  /** Bound Worker script name. */
  scriptName: string;
  /** `"submitted"` once the deletion request is queued for confirmation; the Worker remains live until confirmed and applied. */
  status: "submitted";
}

/** Result returned when requesting reconciliation of an interrupted Worker mutation lock. */
export interface ReconcileUnknownOutcomeResult {
  /** Bound Worker script name. */
  scriptName: string;
  /** `"submitted"` when a reconciliation request was queued for an active lock; `"no_lock"` when no interrupted-write lock was active. */
  status: "submitted" | "no_lock";
}

/** Result returned when requesting reconciliation of unconfirmed staged Worker mutation submissions. */
export interface ReconcileStagedSubmissionResult {
  /** Worker script name. */
  scriptName: string;
  /** `"submitted"` when a confirmation request was queued for unconfirmed staged records; `"no_staged"` when none exist. */
  status: "submitted" | "no_staged";
}

/** Name and type of a secret on the bound Worker. Values are never returned. */
export interface WorkerSecretMetadata {
  name: string;
  /** Usually `"secret_text"`. */
  type: string;
}

/** Result of `deleteSecret()`. */
export interface WorkerSecretChangeResult {
  scriptName: string;
  name: string;
  /** The change was queued; call `listSecrets()` to confirm live state. */
  status: "submitted";
}

/** Read-only agent-facing session for a single bound Cloudflare Worker script (default for bare Worker URLs or `?access=read`; append `?access=edit` for an Editor binding or `?access=admin` for an Admin binding). */
export interface CloudflareWorkerScriptSession {
  /** Downloads source modules for `input.versionId` or the latest uploaded script. Binary modules omit `content` (`isBinary: true`), text modules past the 2 MiB inline budget omit `content` (`contentOmitted: true`), modern version JSON reads cap raw wire size at the 24 MiB upload budget, and when modern version endpoints are unavailable the legacy raw script fallback (2 MiB cap) only covers the latest version, not older versions. */
  getScriptContent(input?: GetScriptContentInput): Promise<WorkerScriptContent>;
  /** Returns script-level settings, compatibility flags, observability status, and binding summaries from Cloudflare's `/settings` endpoint (no secret values); when `/settings` returns 404, falls back to the active version only if the Worker is empty or resolves to a single 100% active deployment, and when `/settings` returns 200 without `bindings`, returns the script-level fields with `bindings: null` if no single 100% active version can supply them (use `listDeployments()` and `getVersion()` to inspect canary splits). */
  getSettings(): Promise<WorkerScriptSettings>;
  /** Returns whether `workers.dev` and preview URLs are enabled, along with canonical URLs. */
  getSubdomain(): Promise<WorkerSubdomainStatus>;
  /** Lists immutable uploaded versions for the bound Worker script (prepends a staged entry with the queued `receipt.versionId` while an upload is pending; only a provider UUID confirms Cloudflare accepted the upload); `deployable: true` never returns unfiltered modern versions (returns `[]` only when empty, otherwise throws directing callers to unfiltered `listVersions()`). */
  listVersions(input?: ListWorkerVersionsInput): Promise<WorkerVersionSummary[]>;
  /** Returns detailed metadata, handlers, runtime config, and bindings for one Worker version; when passed a pending upload receipt's `versionId`, returns staged details with that queued `id` until Cloudflare accepts the upload and resolves it to a provider UUID. */
  getVersion(versionId: string): Promise<WorkerVersionDetail>;
  /** Lists deployments and active traffic splits in newest-first order with bounded pagination. */
  listDeployments(input?: ListWorkerDeploymentsInput): Promise<WorkerDeploymentSummary[]>;
  /** Lists secret names and types. Throws when Cloudflare returns no inventory, so `[]` always means there are no secrets. */
  listSecrets(): Promise<WorkerSecretMetadata[]>;
}

/** Editor agent-facing session for a single bound Cloudflare Worker script (requested via `?access=edit` or Worker creation; supports reads, uploads, deployments, rollbacks, and subdomain updates, without script deletion). */
export interface CloudflareWorkerScriptEditorSession extends CloudflareWorkerScriptSession {
  /** Queues a `workers.dev` routing and preview URLs update on the bound Worker script; call `getSubdomain()` to confirm live state. */
  setSubdomain(input: SetWorkerSubdomainInput): Promise<SetWorkerSubdomainResult>;
  /** Queues a new immutable ES-Module Worker version upload at 0% live deployment traffic; `getVersion(receipt.versionId)` and `listVersions()` can return staged data while the upload is pending (if the returned `id` still matches `receipt.versionId`, the upload is still pending; a provider UUID confirms it was uploaded, not deployed). `input.modules` replaces the entire module bundle (supply the complete bundle from original build artifacts when `getScriptContent()` omits binary/oversized bytes). Omitted bindings (with `keepBindings` true/omitted) and omitted runtime settings inherit from the latest uploaded version rather than the active production deployment when an undeployed newer version exists. Note: if preview URLs (`previews_enabled`) are enabled, Cloudflare may expose an HTTPS Version URL for the uploaded version before `deployVersion()` is called, running against configured bindings; check `getSubdomain()` first. */
  uploadVersion(input: UploadWorkerVersionInput): Promise<UploadWorkerVersionResult>;
  /** Queues a new percentage deployment for 1 or 2 versions (each percentage `0` or `0.01`-`100`, summing to `100`; `0` allowed for smoke tests; validates against Cloudflare's deployable versions list, accepting unfiltered modern versions only before the first deployment when legacy `deployable=true` returns 404); call `listDeployments()` to confirm live state. */
  deployVersion(input: DeployWorkerVersionInput): Promise<WorkerDeploymentResult>;
  /** Queues a 100% traffic rollback to a previously deployed version UUID (verified against deployment history and Cloudflare's filtered deployable versions list); call `listDeployments()` to confirm live state. */
  rollbackDeployment(input: RollbackWorkerInput): Promise<WorkerRollbackResult>;
  /** Queues a reconciliation request for provable unknown-outcome locks (such as `deleteScript`), or throws directing the caller to `clearUnknownOutcomeFence()` when live state cannot prove attribution. */
  reconcileUnknownOutcome(): Promise<ReconcileUnknownOutcomeResult>;
  /** Queues an explicit confirmation request to clear an indeterminate unknown-outcome mutation lock when live Cloudflare state has not confirmed the prior timed-out write. */
  clearUnknownOutcomeFence(): Promise<ReconcileUnknownOutcomeResult>;
  /** Queues an explicit confirmation request to clear unconfirmed local staged mutation records whose queue delivery was interrupted. */
  reconcileStagedSubmission(): Promise<ReconcileStagedSubmissionResult>;
}

/** Full-access (Admin) agent-facing session for a single bound Cloudflare Worker script (requested via `?access=admin`), including irreversible deletion and secret-replacing writes. */
export interface CloudflareWorkerScriptAdminSession extends CloudflareWorkerScriptEditorSession {
  /** Queues an irreversible deletion request for the bound Worker script, including its versions, deployments, and any Durable Object namespaces and stored data it owns (`await-decision`: the Worker remains live until confirmed and applied). */
  deleteScript(): Promise<DeleteWorkerScriptResult>;
  /** Queues deleting a secret (`await-decision`). Applying it deploys a new version at 100%, so it requires the latest version to be the only one deployed. To add or rotate a secret, ask the user to do it in the Cloudflare dashboard, and do not request the value here. */
  deleteSecret(name: string): Promise<WorkerSecretChangeResult>;
}
