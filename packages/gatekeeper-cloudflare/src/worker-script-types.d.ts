/**
 * Agent-facing TypeScript declarations for the Cloudflare Worker Script gatekeeper.
 *
 * Scoped to a single Cloudflare Worker script (`{account_id}/{script_name}`).
 * Supports Worker settings, source content, subdomain status, version, and deployment inspection.
 * Secret values and sensitive binding fields are never returned in reads.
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



/** JSON object value accepted by Worker settings and bindings. */
export interface WorkerJsonObject {
  [key: string]: WorkerJsonValue;
}

/** JSON value accepted by Worker settings and bindings. */
export type WorkerJsonValue =
  | null
  | boolean
  | number
  | string
  | WorkerJsonValue[]
  | WorkerJsonObject;

/** Agent-facing session for a single bound Cloudflare Worker script. */
export interface CloudflareWorkerScriptSession {
  /** Downloads the bound Worker script's source modules for `input.versionId` or the latest uploaded script when omitted (binary modules omit `content`). */
  getScriptContent(input?: GetScriptContentInput): Promise<WorkerScriptContent>;

  /** Returns settings, compatibility flags, observability status, and binding summaries (no secret values). */
  getSettings(): Promise<WorkerScriptSettings>;

  /** Returns whether the Worker and version preview URLs are enabled on `workers.dev`, along with any assigned URLs. */
  getSubdomain(): Promise<WorkerSubdomainStatus>;

  /** Lists immutable versions of the bound Worker script (newest first). */
  listVersions(input?: ListWorkerVersionsInput): Promise<WorkerVersionSummary[]>;

  /** Returns detailed metadata, handlers, runtime config, and bindings for one Worker version. */
  getVersion(versionId: string): Promise<WorkerVersionDetail>;

  /** Lists recent deployments and active percentage splits for the bound Worker script in newest-first order. Index `0` is the active deployment currently serving production traffic (when the array is non-empty). */
  listDeployments(): Promise<WorkerDeploymentSummary[]>;
}
