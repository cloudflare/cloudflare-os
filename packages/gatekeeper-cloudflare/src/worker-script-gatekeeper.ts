// The read-only binding for one Cloudflare Worker.

import { DurableObject, RpcStub, RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import type {
  ActionKind, ApprovalQueue, Gatekeeper, GatekeeperUserVerifier, GitCache, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { CloudflareVerifierApi } from "./cloudflare.js";
import type { WorkersVersion } from "./openapi/index.d.ts";
import {
  parseWorkerSubresourceId, workerScriptUrl, workerSubresourceId, type WorkerDisclosure,
} from "./resources.js";
import { WorkerScriptApi } from "./worker-script-api.js";
import type {
  CloudflareWorkerScriptSession, GetScriptContentInput, ListWorkerDeploymentsInput,
  ListWorkerVersionsInput, WorkerDeploymentSummary, WorkerScriptContent, WorkerScriptContentModule,
  WorkerScriptSettings, WorkerSubdomainStatus, WorkerVersionConfiguration, WorkerVersionDetail,
  WorkerVersionSummary,
} from "./worker-script-types.js";
import WORKER_SCRIPT_TYPES_CODE from "./worker-script-types.txt";

const DEFAULT_PER_PAGE = 20;

export type CloudflareWorkerScriptGatekeeperProps = {
  userObjectId: string;
  accountId: string;
  /** The name when connected, for display and the reads Cloudflare only offers by name. */
  scriptName: string;
  workerId: string;
};

// Fields are copied one by one, never spread: Cloudflare's version also carries plain-text binding
// values and an asset upload token, which must not reach the agent.
function versionSummary(version: WorkersVersion): WorkerVersionSummary {
  const { "workers/message": message, "workers/tag": tag } = version.annotations ?? {};
  return {
    id: version.id,
    number: version.number,
    createdOn: version.created_on,
    ...(version.source ? { source: version.source } : {}),
    ...(version.author_email ? { authorEmail: version.author_email } : {}),
    ...(message ? { message } : {}),
    ...(tag ? { tag } : {}),
  };
}

function versionConfiguration(version: WorkersVersion | null): WorkerVersionConfiguration {
  const { cpu_ms: cpuMs, subrequests } = version?.limits ?? {};
  return {
    ...(version?.compatibility_date ? { compatibilityDate: version.compatibility_date } : {}),
    compatibilityFlags: [...version?.compatibility_flags ?? []],
    ...(version?.usage_model ? { usageModel: version.usage_model } : {}),
    ...(version?.limits ? {
      limits: {
        ...(cpuMs === undefined ? {} : { cpuMs }),
        ...(subrequests === undefined ? {} : { subrequests }),
      },
    } : {}),
    bindings: (version?.bindings ?? []).map(({ name, type }) => ({ name, type })),
  };
}

function decodeModule(
  { name, content_type: contentType, content_base64: encoded }:
    NonNullable<WorkersVersion["modules"]>[number],
): WorkerScriptContentModule {
  const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  const module = { name, contentType, sizeBytes: bytes.byteLength };
  try {
    const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    // A small WebAssembly module can be valid UTF-8, but source text never holds a NUL.
    return content.includes("\0") ? module : { ...module, content };
  } catch {
    return module;
  }
}

/** Every method reads, then records what it read with `#observe` before returning it. */
@validateRpc()
export class CloudflareWorkerScriptSessionImpl extends RpcTarget
    implements CloudflareWorkerScriptSession {
  readonly #api: WorkerScriptApi;
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #props: CloudflareWorkerScriptGatekeeperProps;

  constructor(
    api: WorkerScriptApi, queue: RpcStub<ApprovalQueue>, props: CloudflareWorkerScriptGatekeeperProps,
  ) {
    super();
    this.#api = api;
    this.#queue = queue;
    this.#props = props;
  }

  [Symbol.dispose](): void { this.#queue[Symbol.dispose](); }

  async #observe<T>(
    title: string, description: string, result: T, disclosure: WorkerDisclosure,
  ): Promise<T> {
    const { accountId, workerId, scriptName } = this.#props;
    await this.#queue.authorizeObservation({
      title,
      description: `Worker ${scriptName}: ${description}.`,
      subresources: [workerSubresourceId({ accountId, workerId, ...disclosure })],
    });
    return result;
  }

  async getSettings(): Promise<WorkerScriptSettings> {
    const [worker, version] =
      await Promise.all([this.#api.getWorker(), this.#api.findLatestVersion()]);
    const { enabled, logs } = worker.observability;
    return this.#observe("Read Worker settings", "settings and binding names", {
      scriptName: worker.name,
      ...(version ? { versionId: version.id } : {}),
      // `observability.enabled` is Cloudflare's shorthand for `logs.enabled`. Without `persist`
      // logs are only exported, so there are none to query here.
      logsEnabled: (logs?.enabled ?? enabled ?? false) && logs?.persist !== false,
      ...versionConfiguration(version),
    }, { kind: version ? "worker-version" : "worker" });
  }

  async getSubdomain(): Promise<WorkerSubdomainStatus> {
    const { subdomain } = await this.#api.getWorker();
    return this.#observe("Read Worker workers.dev status", "workers.dev status and address", {
      enabled: subdomain.enabled ?? false,
      previewsEnabled: subdomain.previews_enabled ?? false,
      ...(subdomain.url ? { url: subdomain.url } : {}),
      ...(subdomain.preview_url_suffix ? { previewUrlSuffix: subdomain.preview_url_suffix } : {}),
    }, { kind: "worker" });
  }

  async getScriptContent(input?: GetScriptContentInput): Promise<WorkerScriptContent> {
    const version = input?.versionId === undefined
      ? await this.#api.findLatestVersion({ source: true })
      : await this.#api.getVersion(input.versionId, { source: true });
    if (!version) {
      return this.#observe("Read Worker source", "nothing uploaded yet", { modules: [] }, { kind: "worker" });
    }
    if (!version.modules) throw new Error("Cloudflare returned this version without its source.");
    const modules = version.modules.map(decodeModule);
    return this.#observe("Read Worker source",
      `${modules.length} modules of version ${version.id}`, {
        versionId: version.id,
        ...(version.main_module ? { mainModule: version.main_module } : {}),
        modules,
      }, modules.length > 0 ?
      { kind: "worker-source", versionId: version.id } :
      // A Worker of static assets alone has no source, so nobody could be shown to have access to it.
      { kind: "worker-version" });
  }

  async listVersions(input?: ListWorkerVersionsInput): Promise<WorkerVersionSummary[]> {
    const versions =
      await this.#api.listVersions(input?.page ?? 1, input?.perPage ?? DEFAULT_PER_PAGE);
    return this.#observe("List Worker versions", `${versions.length} versions`,
      versions.map(versionSummary),
      { kind: "worker" });
  }

  async getVersion(versionId: string): Promise<WorkerVersionDetail> {
    const version = await this.#api.getVersion(versionId);
    return this.#observe("Read Worker version", `configuration of version ${version.id}`,
      { ...versionSummary(version), ...versionConfiguration(version) }, { kind: "worker-version" });
  }

  async listDeployments(input?: ListWorkerDeploymentsInput): Promise<WorkerDeploymentSummary[]> {
    const deployments = await this.#api.listDeployments(this.#props.scriptName, {
      page: input?.page ?? 1,
      per_page: input?.perPage ?? DEFAULT_PER_PAGE,
      ...(input?.since ? { since: input.since } : {}),
      ...(input?.until ? { until: input.until } : {}),
    });
    return this.#observe("List Worker deployments", `${deployments.length} deployments`,
      deployments.map(deployment => {
        const message = deployment.annotations?.["workers/message"];
        return {
          id: deployment.id,
          createdOn: deployment.created_on,
          source: deployment.source,
          ...(deployment.author_email ? { authorEmail: deployment.author_email } : {}),
          ...(message ? { message } : {}),
          versions: deployment.versions.map(version =>
            ({ versionId: version.version_id, percentage: version.percentage })),
        };
      }), { kind: "worker" });
  }
}

// Asks each observer's own connection about everything the reads disclosed. IDs are parsed before
// anything is asked, so one this gatekeeper never reports fails the whole call.
const verifyWorkerAccess = observerAccessVerifier({
  hasCollectionAccess: (verifier: Fetcher<CloudflareVerifierApi>, subresources: readonly string[]) =>
    verifier.checkWorkerAccess(subresources.map(parseWorkerSubresourceId)),
});

@validateRpc()
export class CloudflareWorkerScriptGatekeeper
    extends DurableObject<Cloudflare.Env, CloudflareWorkerScriptGatekeeperProps>
    implements Gatekeeper<CloudflareWorkerScriptSession> {
  async describe(): Promise<ResourceDescription> {
    const { accountId, scriptName } = this.ctx.props;
    return {
      url: workerScriptUrl(accountId, scriptName),
      title: `${scriptName} Worker`,
      snippet: `Read the settings, source code, versions, and deployments of ${scriptName}.`,
      suggestedBindingName: "CLOUDFLARE_WORKER",
      tsType: "CloudflareWorkerScriptSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> { return WORKER_SCRIPT_TYPES_CODE; }

  async getAutoApprovableActions(): Promise<ActionKind[]> { return []; }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<CloudflareWorkerScriptSession> {
    const { userObjectId, accountId, workerId } = this.ctx.props;
    const id = this.ctx.exports.UserAccount.idFromString(userObjectId);
    const account = this.ctx.exports.UserAccount.get(id);
    return new CloudflareWorkerScriptSessionImpl(
      new WorkerScriptApi(options => account.getAccessToken(options), accountId, workerId),
      approvalQueue.dup(), this.ctx.props);
  }

  async verifyObserverAccess(
    observers: { id: string, verifier: Fetcher<GatekeeperUserVerifier> }[], subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    return verifyWorkerAccess(observers, subresources);
  }

  /** Every read reports what it disclosed, so nothing is kept from before or checked on admission. */
  async getHistoricalSubresources(): Promise<string[]> { return []; }
  async addObserver(_id: string, _user: Fetcher<GatekeeperUserVerifier>): Promise<void> {}
  async removeObserver(_id: string): Promise<void> {}

  async applyAction(_action: number, _cache: RpcStub<GitCache>): Promise<void> {
    throw new Error("This resource is read-only.");
  }
  async rejectAction(_action: number): Promise<void> { throw new Error("This resource is read-only."); }
  async revertAction(_action: number): Promise<void> { throw new Error("This resource is read-only."); }
}
