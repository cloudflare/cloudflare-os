/** A binding's name and kind, such as `kv_namespace` or `secret_text`. Its value is never returned. */
export interface WorkerBindingSummary {
  name: string;
  type: string;
}

/** How one version of a Worker is set up to run. */
export interface WorkerVersionConfiguration {
  /** `YYYY-MM-DD`. */
  compatibilityDate?: string;
  compatibilityFlags: string[];
  usageModel?: string;
  limits?: { cpuMs?: number; subrequests?: number };
  bindings: WorkerBindingSummary[];
}

/**
 * The Worker's own settings, with the configuration of its most recently uploaded version. That
 * version may not be the one serving traffic: see `listDeployments()` and `getVersion()`. A Worker
 * with nothing uploaded yet has no bindings and no compatibility settings.
 */
export interface WorkerScriptSettings extends WorkerVersionConfiguration {
  /**
   * The version this configuration is from, absent if nothing is uploaded yet. Pass it to
   * `getScriptContent()` to read the source that goes with it.
   */
  versionId?: string;
  scriptName: string;
  /** Whether Workers Logs keeps this Worker's logs. */
  logsEnabled: boolean;
}

/** Where the Worker is served on workers.dev. */
export interface WorkerSubdomainStatus {
  /** Whether the Worker is live at `url`. */
  enabled: boolean;
  /** Whether each version has its own preview URL. */
  previewsEnabled: boolean;
  /** The workers.dev address, present even while `enabled` is false. */
  url?: string;
  /**
   * Starts with `-`. Put a version ID's first 8 characters or an alias right
   * before it, and `https://` in front, to form a preview URL.
   */
  previewUrlSuffix?: string;
}

/** One uploaded version. Versions never change once uploaded. */
export interface WorkerVersionSummary {
  id: string;
  number: number;
  /** ISO 8601. */
  createdOn: string;
  /** The tool that uploaded it, such as `wrangler`. */
  source?: string;
  authorEmail?: string;
  message?: string;
  tag?: string;
}

export interface WorkerVersionDetail extends WorkerVersionSummary, WorkerVersionConfiguration {}

export interface ListWorkerVersionsInput {
  /** Starts at 1. */
  page?: number;
  /** 20 by default, at most 100. */
  perPage?: number;
}

export interface ListWorkerDeploymentsInput extends ListWorkerVersionsInput {
  /** Only deployments created at or after this ISO 8601 time. */
  since?: string;
  /** Only deployments created at or before this ISO 8601 time. */
  until?: string;
}

/** A change to which versions serve the Worker's traffic. */
export interface WorkerDeploymentSummary {
  id: string;
  /** ISO 8601. */
  createdOn: string;
  source: string;
  authorEmail?: string;
  message?: string;
  /** The versions serving traffic, whose percentages add up to 100. */
  versions: Array<{ versionId: string; percentage: number }>;
}

export interface GetScriptContentInput {
  /** A version's full `id`. The most recently uploaded version when omitted. */
  versionId?: string;
}

export interface WorkerScriptContentModule {
  name: string;
  contentType: string;
  sizeBytes: number;
  /** The module's text. Absent when its bytes aren't text, as in WebAssembly. */
  content?: string;
}

/** The code Cloudflare runs, which is the bundled output when a build tool uploaded it. */
export interface WorkerScriptContent {
  /** The version read. Absent when nothing has been uploaded yet. */
  versionId?: string;
  /** The name of the module the Worker starts from. */
  mainModule?: string;
  modules: WorkerScriptContentModule[];
}

/** Reads one Cloudflare Worker. */
export interface CloudflareWorkerScriptSession {
  getSettings(): Promise<WorkerScriptSettings>;

  /** Whether the Worker and its version previews are served on workers.dev, and where. */
  getSubdomain(): Promise<WorkerSubdomainStatus>;

  /** Reads a version's source. Throws when it is too large to return, at roughly 2 MB. */
  getScriptContent(input?: GetScriptContentInput): Promise<WorkerScriptContent>;

  /** Lists uploaded versions, newest first. An empty page means there are no more. */
  listVersions(input?: ListWorkerVersionsInput): Promise<WorkerVersionSummary[]>;

  /** Reads one version's configuration by its full `id`. */
  getVersion(versionId: string): Promise<WorkerVersionDetail>;

  /**
   * Lists deployments, newest first. Unless `until` is set, the first one on page 1 is serving
   * traffic now.
   */
  listDeployments(input?: ListWorkerDeploymentsInput): Promise<WorkerDeploymentSummary[]>;
}

/** New content for a module the version already has. */
export interface WorkerModuleReplacement {
  /** The module's `name`, as `getScriptContent()` returns it. */
  name: string;
  /** The module's whole new text. */
  content: string;
}

export interface UploadWorkerVersionInput {
  /**
   * The full `id` of the version to change. Everything not in `modules` is copied from it: the
   * other modules, settings, bindings and secrets. Use the `versionId` the source was read from.
   */
  baseVersionId: string;
  /** Modules to replace, up to 900,000 characters in total. The whole version can be 2 MB. */
  modules: WorkerModuleReplacement[];
  /**
   * What changed, shown in the Worker's version history. At most 100 characters. Use a different
   * one for each upload, since it's how you find the new version.
   */
  message: string;
}

export interface DeployWorkerVersionInput {
  /** The full `id` of the version to send all traffic to. */
  versionId: string;
  /** Why, shown in the Worker's deployment history. At most 100 characters. */
  message: string;
}

/** Access to one Cloudflare Worker that can also upload and deploy it. */
export interface CloudflareWorkerDeploySession extends CloudflareWorkerScriptSession {
  /**
   * Uploads a new version without moving the Worker's traffic to it. Once uploaded,
   * find it in `listVersions()` by its `message`, as someone else may have uploaded since, and pass
   * its `id` to `deployVersion()` to make it live. If `getSubdomain()` says `previewsEnabled`, its
   * preview URL runs it straight away, with the Worker's real bindings.
   *
   * Source maps are kept, except those of the modules replaced. To keep one, replace it too: it's
   * named after its module with `.map` added, and `getScriptContent()` doesn't list it. A map the
   * version doesn't have can't be added.
   *
   * Refuses a Worker with static assets, Durable Object classes or containers of its own, since
   * those can't be carried over to the new version.
   */
  uploadVersion(input: UploadWorkerVersionInput): Promise<void>;

  /**
   * Sends all of the Worker's traffic to a version. To roll back, deploy an earlier version from
   * `listDeployments()`. Fails if a secret has changed since the version was uploaded, or if
   * another deployment is found to have happened since this was requested. Cloudflare can't make
   * that check part of the deployment, so one made at the same moment can still be replaced.
   *
   * Refuses a version with Durable Object migrations that haven't run yet, since deploying it would
   * run them, and they can delete stored data.
   *
   * Returns once the deploy is requested, which can be long before it is
   * approved. Check `listDeployments()` before treating the version as live.
   * Durable Objects that are already running can keep the old code for a few minutes after that.
   */
  deployVersion(input: DeployWorkerVersionInput): Promise<void>;
}
