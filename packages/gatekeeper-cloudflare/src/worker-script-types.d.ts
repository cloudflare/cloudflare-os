/**
 * Agent-facing TypeScript declarations for the Cloudflare Worker script gatekeeper
 * (read-only inspection with `responseProjection` secret omission).
 */

/** Binding summary exposed on a Worker script's settings or version (secret values are omitted). */
export interface WorkerBindingSummary {
  name: string;
  type: string;
}

/** Configuration summary for the bound Worker script. */
export interface WorkerScriptSettings {
  scriptName: string;
  compatibilityDate?: string;
  compatibilityFlags: string[];
  bindings: WorkerBindingSummary[];
  /** Whether top-level Workers observability is enabled (`observability.enabled`). */
  observabilityEnabled?: boolean;
  /** Whether Workers Logs are enabled (`observability.logs.enabled`). */
  logsEnabled?: boolean;
  usageModel?: string;
  /** Runtime settings currently active on this Worker (e.g. `limits`, `placement`, `cache_options`). */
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

/** Options for downloading source modules of the bound Worker script. */
export interface GetScriptContentInput {
  /** Optional version UUID to inspect; returns the latest uploaded script when omitted. */
  versionId?: string;
}

/** Downloaded source content for the bound Worker script. */
export interface WorkerScriptContent {
  scriptName: string;
  versionId?: string;
  mainModule?: string;
  format: "multipart" | "javascript" | "empty";
  contentType?: string;
  totalBytes: number;
  modules: WorkerScriptContentModule[];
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

/** JSON object value accepted by Worker settings and bindings. */
export interface WorkerJsonObject {
  [key: string]: WorkerJsonValue;
}

/** JSON value accepted by Worker settings and bindings. */
export type WorkerJsonValue = null | boolean | number | string | WorkerJsonValue[] | WorkerJsonObject;

/** Agent-facing session for a single bound Cloudflare Worker script. */
export interface CloudflareWorkerScriptSession {
  /** Downloads source modules for `input.versionId` or the latest uploaded script (binary modules omit `content`). */
  getScriptContent(input?: GetScriptContentInput): Promise<WorkerScriptContent>;
  /** Returns settings, compatibility flags, observability status, and binding summaries (no secret values). */
  getSettings(): Promise<WorkerScriptSettings>;
  /** Returns whether `workers.dev` and preview URLs are enabled, along with canonical URLs. */
  getSubdomain(): Promise<WorkerSubdomainStatus>;
  /** Lists immutable uploaded versions for the bound Worker script. */
  listVersions(input?: ListWorkerVersionsInput): Promise<WorkerVersionSummary[]>;
  /** Returns detailed metadata, handlers, runtime config, and bindings for one Worker version. */
  getVersion(versionId: string): Promise<WorkerVersionDetail>;
  /** Lists deployments and active traffic splits in newest-first order with bounded pagination. */
  listDeployments(input?: ListWorkerDeploymentsInput): Promise<WorkerDeploymentSummary[]>;
}
