// Reads one Worker through Cloudflare's Workers API, addressing it by its permanent ID.
//
// A name is not enough to identify a Worker: deleting it and creating another under the same name
// would silently point a binding at different code. Deployments are the one read Cloudflare only
// offers by name, so listDeployments checks who holds the name.

import {
  CloudflareAuthUnavailableError, MAX_VERSION_MODULES_RESPONSE_BYTES, createCloudflareClient,
  orNullOnNotFound, scopeTo, type CloudflareTokenRequestOptions,
} from "./cloudflare-client.js";
import { VERSION_ID_PATTERN } from "./resources.js";
import type { WorkersDeployment, WorkersVersion, WorkersWorker } from "./openapi/index.d.ts";

/** Reads made with whatever account `getToken` returns a token for. */
export class WorkerScriptApi {
  readonly #getToken: (options?: CloudflareTokenRequestOptions) => Promise<string | null>;
  readonly #path: { account_id: string; worker_id: string };

  /** @param workerId The Worker's ID. Cloudflare takes a name here too, which is how to look one up. */
  constructor(
    getToken: (options?: CloudflareTokenRequestOptions) => Promise<string | null>,
    accountId: string, workerId: string,
  ) {
    this.#getToken = getToken;
    this.#path = { account_id: accountId, worker_id: workerId };
  }

  #client() {
    return createCloudflareClient(async request => {
      const token = await this.#getToken(request);
      if (!token) {
        throw new CloudflareAuthUnavailableError(
          "The Cloudflare account is disconnected. Reconnect it to continue.");
      }
      return token;
    }, {}, {
      suppressNotFoundWarn: true,
      // Settings can pass the default limit too: Cloudflare lists each variable's value twice.
      maxResponseBytes: MAX_VERSION_MODULES_RESPONSE_BYTES,
    });
  }

  #worker() {
    return scopeTo(this.#client(),
      { "/accounts/{account_id}/workers/workers/{worker_id}": this.#path });
  }

  /**
   * The Worker, or null when it doesn't exist or this account can't see it. Cloudflare matches names
   * as well as IDs, and a name can look like an ID, so check which Worker came back.
   */
  async findWorker(): Promise<WorkersWorker | null> {
    const client = this.#worker();
    const data = await orNullOnNotFound(
      () => client.get("/accounts/{account_id}/workers/workers/{worker_id}"));
    return data?.result ?? null;
  }

  async getWorker(): Promise<WorkersWorker> {
    const worker = await this.findWorker();
    if (worker?.id !== this.#path.worker_id) {
      throw new Error("This Worker was deleted, or this connection can no longer see it.");
    }
    return worker;
  }

  // Versions don't say which Worker they belong to, so each read of them confirms afterwards that the
  // ID still finds this Worker. IDs are never reused, so it did during the read too.

  /** A page of versions, newest first. */
  async listVersions(page: number, perPage: number): Promise<WorkersVersion[]> {
    const client = this.#worker();
    const data = await orNullOnNotFound(
      () => client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions",
        { query: { page, per_page: perPage } }));
    await this.getWorker();
    return data?.result ?? [];
  }

  /**
   * The most recently uploaded version, or null when nothing has been uploaded.
   * @param options.source Whether to include the version's modules.
   */
  async findLatestVersion(options?: { source: boolean }): Promise<WorkersVersion | null> {
    return this.findVersion("latest", options?.source);
  }

  /** @param options.source Whether to include the version's modules. */
  async getVersion(versionId: string, options?: { source: boolean }): Promise<WorkersVersion> {
    if (!VERSION_ID_PATTERN.test(versionId)) {
      throw new Error("A version ID must be the full ID that listVersions() returns.");
    }
    const version = await this.findVersion(versionId, options?.source);
    if (!version) throw new Error(`This Worker has no version ${versionId}.`);
    return version;
  }

  /** A version by ID, or null when Cloudflare no longer has it. */
  async findVersion(versionId: string, source = false): Promise<WorkersVersion | null> {
    const client = this.#worker();
    const data = await orNullOnNotFound(
      () => client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
        path: { version_id: versionId },
        ...(source ? { query: { include: "modules" } } : {}),
      }));
    await this.getWorker();
    return data?.result ?? null;
  }

  async #workerNamed(scriptName: string): Promise<WorkersWorker> {
    const worker = await this.getWorker();
    if (worker.name !== scriptName) {
      throw new Error(
        `This Worker is no longer named "${scriptName}". Connect it again under its new name.`);
    }
    return worker;
  }

  /** @param scriptName The name this Worker had when it was connected. */
  async listDeployments(scriptName: string, query: {
    page: number; per_page: number; since?: string; until?: string;
  }): Promise<WorkersDeployment[]> {
    const client = this.#client();
    const before = await this.#workerNamed(scriptName);
    const data = await orNullOnNotFound(
      () => client.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments",
        { path: { account_id: this.#path.account_id, script_name: scriptName }, query }));
    const after = await this.#workerNamed(scriptName);
    // It could still have lost the name and got it back in between, leaving another Worker's
    // deployments here. This assumes a rename changes `updated_on`, which Cloudflare doesn't
    // document. We accept that gap: nothing else says which version is live, and hitting it
    // takes two renames during one read.
    if (!after.updated_on || after.updated_on !== before.updated_on) {
      throw new Error("This Worker changed while its deployments were being read. Try again.");
    }
    return data?.result?.deployments ?? [];
  }
}
