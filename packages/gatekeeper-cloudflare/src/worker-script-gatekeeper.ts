// The binding for one Cloudflare Worker, read-only unless it was connected to deploy too.

import { DurableObject, RpcStub, RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import {
  ActionJournal, type ActionRejection, type ActionSession,
} from "@gadgets/gatekeeper-kit/actions";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import type {
  ActionKind, ApplyActionsResult, ApprovalQueue, BranchView, Gatekeeper,
  GatekeeperUserVerifier, GitCache, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { CloudflareVerifierApi } from "./cloudflare.js";
import type { WorkersVersion } from "./openapi/index.d.ts";
import {
  parseWorkerSubresourceId, workerDeployUrl, workerScriptUrl, workerSubresourceId,
  type WorkerDisclosure,
} from "./resources.js";
import {
  versionInputFrom, workerScriptActions, type WorkerScriptAction, type WorkerScriptActions,
} from "./worker-script-actions.js";
import { WorkerScriptApi, type WorkerScriptReader } from "./worker-script-api.js";
import type {
  CloudflareWorkerDeploySession, CloudflareWorkerScriptSession, DeployWorkerVersionInput,
  GetScriptContentInput, ListWorkerDeploymentsInput, ListWorkerVersionsInput,
  UploadWorkerVersionInput, WorkerDeploymentSummary, WorkerScriptContent,
  WorkerScriptContentModule, WorkerScriptSettings, WorkerSubdomainStatus,
  WorkerVersionConfiguration, WorkerVersionDetail, WorkerVersionSummary,
} from "./worker-script-types.js";
import WORKER_SCRIPT_TYPES_CODE from "./worker-script-types.txt";

const DEFAULT_PER_PAGE = 20;

export type CloudflareWorkerScriptGatekeeperProps = {
  userObjectId: string;
  accountId: string;
  /** The name when connected, for display and the reads Cloudflare only offers by name. */
  scriptName: string;
  workerId: string;
  /** Whether it can upload and deploy, chosen when it was connected. */
  canDeploy: boolean;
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

/** Checks that everyone in the workspace may see what was read, and records the read. */
async function recordRead(
  queue: RpcStub<ApprovalQueue>, props: CloudflareWorkerScriptGatekeeperProps,
  title: string, description: string, disclosure: WorkerDisclosure,
): Promise<void> {
  const { accountId, workerId, scriptName } = props;
  await queue.authorizeObservation({
    title,
    description: `Worker ${scriptName}: ${description}.`,
    subresources: [workerSubresourceId({ accountId, workerId, ...disclosure })],
  });
}

/** Every method reads, then records what it read with `#observe` before returning it. */
@validateRpc()
export class CloudflareWorkerScriptSessionImpl extends RpcTarget
    implements CloudflareWorkerScriptSession {
  readonly #api: WorkerScriptReader;
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #props: CloudflareWorkerScriptGatekeeperProps;

  constructor(
    api: WorkerScriptReader, queue: RpcStub<ApprovalQueue>, props: CloudflareWorkerScriptGatekeeperProps,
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
    await recordRead(this.#queue, this.#props, title, description, disclosure);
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

// The journal stores what is waiting for approval, and a stored value can be at most 2 MB. Text can
// take 2 bytes a character there.
const MAX_REPLACED_CHARACTERS = 900_000;

function requireMessage(message: string): string {
  const trimmed = message.trim();
  if (!trimmed || trimmed.length > 100) throw new Error("Give a message of 1 to 100 characters.");
  return trimmed;
}

/**
 * What a change reads reaches others through its approval prompt and its errors, so each method
 * records its reads before either.
 */
@validateRpc()
export class CloudflareWorkerDeploySessionImpl extends CloudflareWorkerScriptSessionImpl
    implements CloudflareWorkerDeploySession {
  readonly #api: WorkerScriptReader;
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #actions: ActionSession<WorkerScriptActions>;
  readonly #props: CloudflareWorkerScriptGatekeeperProps;

  constructor(
    api: WorkerScriptReader, queue: RpcStub<ApprovalQueue>, props: CloudflareWorkerScriptGatekeeperProps,
    actions: ActionSession<WorkerScriptActions>,
  ) {
    super(api, queue, props);
    this.#api = api;
    this.#queue = queue;
    this.#actions = actions;
    this.#props = props;
  }

  async uploadVersion({ baseVersionId, modules, message }: UploadWorkerVersionInput): Promise<void> {
    const note = requireMessage(message);
    if (modules.length === 0) throw new Error("Give at least one module to replace.");
    const size = modules.reduce((total, { content }) => total + content.length, 0);
    if (size > MAX_REPLACED_CHARACTERS) {
      throw new Error("The new modules are over 900,000 characters. Deploy with Wrangler instead.");
    }
    const base = await this.#api.getVersion(baseVersionId, { source: true, sourceMaps: true });
    await recordRead(this.#queue, this.#props, "Read Worker source",
      `version ${base.id}, to upload a change to it`,
      base.modules?.length ? { kind: "worker-source", versionId: base.id } : { kind: "worker-version" });
    // New code is sent as text, which would corrupt a module that holds bytes.
    const binary = base.modules?.find(module =>
      modules.some(({ name }) => name === module.name) && decodeModule(module).content === undefined);
    if (binary) throw new Error(`"${binary.name}" is a binary module, so it can't be replaced here.`);
    versionInputFrom(base, modules, note);  // Refuses now what couldn't be uploaded once approved.
    await this.#actions.submit("uploadVersion", {
      baseVersionId: base.id,
      baseNumber: base.number,
      modules: modules.map(({ name, content }) => ({ name, content })),
      message: note,
    });
  }

  async deployVersion({ versionId, message }: DeployWorkerVersionInput): Promise<void> {
    const note = requireMessage(message);
    const version = await this.#api.getVersion(versionId);
    const [current] = await this.#api.listDeployments(
      this.#props.scriptName, { page: 1, per_page: 1 });
    await recordRead(this.#queue, this.#props, "Read Worker version",
      `version ${version.id} and what is live, to deploy it`, { kind: "worker-version" });
    if (current?.versions.length === 1 && current.versions[0]!.version_id === version.id) {
      throw new Error("This version already serves all of the Worker's traffic.");
    }
    // Deploying applies these, and one can delete a class with everything it stored. A version that
    // has been live before has a tag, and nothing left to apply.
    if (version.migrations && !version.migration_tag) {
      throw new Error(
        "Deploying this version would also run its Durable Object migrations, which can delete " +
        "stored data. Deploy it with Wrangler instead.");
    }
    const versionMessage = version.annotations?.["workers/message"];
    await this.#actions.submit("deployVersion", {
      versionId: version.id,
      number: version.number,
      createdOn: version.created_on,
      ...(versionMessage ? { versionMessage } : {}),
      replaces: current ? {
        id: current.id,
        versions: current.versions.map(({ version_id, percentage }) =>
          `${version_id} (${percentage}% of traffic)`),
      } : null,
      message: note,
    });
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
  readonly #api = new WorkerScriptApi(
    options => this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId)).getAccessToken(options),
    this.ctx.props.accountId, this.ctx.props.workerId);
  readonly #actions = workerScriptActions.bind(
    new ActionJournal<WorkerScriptAction>(this.ctx.storage.kv, { namespace: "worker" }),
    { api: this.#api, scriptName: this.ctx.props.scriptName });

  async describe(): Promise<ResourceDescription> {
    const { accountId, scriptName, canDeploy } = this.ctx.props;
    return {
      url: (canDeploy ? workerDeployUrl : workerScriptUrl)(accountId, scriptName),
      title: `${scriptName} Worker`,
      snippet: `Read the settings, source code, versions, and deployments of ${scriptName}` +
        `${canDeploy ? ", and upload and deploy new versions" : ""}.`,
      suggestedBindingName: "CLOUDFLARE_WORKER",
      tsType: canDeploy ? "CloudflareWorkerDeploySession" : "CloudflareWorkerScriptSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> { return WORKER_SCRIPT_TYPES_CODE; }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#actions.autoApprovableKinds();
  }

  async startSession(
    approvalQueue: RpcStub<ApprovalQueue>, branch?: BranchView,
  ): Promise<CloudflareWorkerScriptSession> {
    const queue = approvalQueue.dup();
    if (!this.ctx.props.canDeploy) {
      return new CloudflareWorkerScriptSessionImpl(this.#api, queue, this.ctx.props);
    }
    try {
      return new CloudflareWorkerDeploySessionImpl(
        this.#api, queue, this.ctx.props, await this.#actions.session(queue, branch));
    } catch (error) {
      queue[Symbol.dispose]();
      throw error;
    }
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

  async applyActions(
    branch: BranchView, actions: number[], gitCache: RpcStub<GitCache>,
  ): Promise<ApplyActionsResult> {
    return await this.#actions.applyList(branch, actions, { gitCache });
  }

  async rejectAction(action: number): Promise<ActionRejection> {
    return await this.#actions.rejectAction(action);
  }

  async revertAction(_action: number): Promise<{ message: string; canRetry: boolean }> {
    return { message: "Deploy an earlier version of the Worker instead.", canRetry: false };
  }
}
