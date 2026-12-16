import { RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { listAccountsResult } from "./cloudflare-api.js";
import {
  CLOUDFLARE_ROUTING_FAILURE_CODES,
  CloudflareObservabilityApi,
  deniesAccess,
} from "./observability-api.js";
import { CF_SLICES } from "./metadata/generated/cf-catalog.js";
import { CloudflareUpstreamError } from "./metadata/remediation.js";
import { ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import {
  CloudflareResponseBodyReadError,
  createCloudflareClient,
  scopeTo,
  type AccessTokenOptions,
} from "./cloudflare-client.js";
import type { ConfiguratorUIOption } from "@gadgets/configurator-ui";
import type {
  CloudflareAccountConfiguratorRpc,
  CloudflarePlatformConfiguratorRpc,
  CloudflareWorkerCreationConfiguratorRpc,
  CloudflareWorkerConfiguratorRpc,
} from "./configurator/cloudflare-configurator-types.js";

function isConfirmedScriptsPermissionDenial(error: unknown): boolean {
  if (!(error instanceof CloudflareUpstreamError)) return false;
  const { httpStatus, kind, observerIndeterminate, codes } = error.classification;
  if (observerIndeterminate) return false;
  if (codes.some((code) => CLOUDFLARE_ROUTING_FAILURE_CODES.has(code))) return false;
  if (
    kind !== "missing_permission" &&
    kind !== "product_not_enabled" &&
    kind !== "plan_upgrade_required" &&
    kind !== "payment_required" &&
    kind !== "tos_required" &&
    kind !== "authentication_failed"
  ) {
    return false;
  }
  // Require a structured Cloudflare error envelope (`success: false` with numeric error codes)
  // so plain proxy/WAF 403s and non-envelope JSON bodies still surface as failures.
  if (!error.explicitEnvelopeFailure || codes.length === 0) return false;
  return httpStatus === 401 || httpStatus === 402 || httpStatus === 403 || httpStatus === 200;
}


const OPTION_LIMIT = 100;
const DISCOVERY_LIMIT = 1000;
const WORKERS_PER_PAGE = 25;
const MAX_WORKER_PAGES = 200;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000 - 60_000;
/** Short wait budget for the slower lookup once either Worker source already has a match. */
const SECONDARY_SOURCE_GRACE_MS = 1_500;

function trackSettled<T>(promise: Promise<T>): {
  readonly done: Promise<PromiseSettledResult<T>>;
  readonly current: () => PromiseSettledResult<T> | undefined;
} {
  let result: PromiseSettledResult<T> | undefined;
  const done = promise.then(
    (value): PromiseSettledResult<T> => {
      result = { status: "fulfilled", value };
      return result;
    },
    (reason: unknown): PromiseSettledResult<T> => {
      result = { status: "rejected", reason };
      return result;
    },
  );
  return { done, current: () => result };
}

function mergeWorkerOptions(
  scriptsSettled:
    | PromiseSettledResult<readonly { readonly id?: unknown; readonly modified_on?: unknown }[]>
    | undefined,
  telemetrySettled: PromiseSettledResult<readonly { readonly value?: unknown }[]> | undefined,
  needle: string,
): ConfiguratorUIOption[] {
  const byName = new Map<string, ConfiguratorUIOption>();
  if (scriptsSettled?.status === "fulfilled") {
    for (const s of scriptsSettled.value) {
      if (typeof s?.id === "string" && s.id.length > 0) {
        const modifiedOn = typeof s.modified_on === "string" ? s.modified_on : undefined;
        byName.set(s.id, {
          value: s.id,
          title: s.id,
          ...(modifiedOn ? { subtitle: modifiedOn } : {}),
        });
      }
    }
  }
  if (telemetrySettled?.status === "fulfilled") {
    for (const item of telemetrySettled.value) {
      if (typeof item.value === "string" && item.value.length > 0 && !byName.has(item.value)) {
        byName.set(item.value, { value: item.value, title: item.value });
      }
    }
  }
  const filtered = [...byName.values()].filter(
    (opt) => !needle || opt.value.toLowerCase().includes(needle),
  );
  if (needle) {
    const exactIdx = filtered.findIndex((opt) => opt.value.toLowerCase() === needle);
    if (exactIdx > 0) {
      const [exact] = filtered.splice(exactIdx, 1);
      filtered.unshift(exact!);
    }
  }
  return filtered.slice(0, OPTION_LIMIT);
}

async function waitUpToGraceMs(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const tokenGetters = new WeakMap<
  object,
  (options?: AccessTokenOptions) => Promise<string | null>
>();
const workerObservabilityAccessCheckers = new WeakMap<object, () => Promise<boolean>>();
const adminAccessCheckers = new WeakMap<object, () => Promise<boolean>>();

function tokenFor(target: object, options?: AccessTokenOptions): Promise<string | null> {
  const getToken = tokenGetters.get(target);
  if (!getToken) throw new Error("Cloudflare configurator is not initialized.");
  return getToken(options);
}

async function requireTokenFor(target: object, options?: AccessTokenOptions): Promise<string> {
  const token = await tokenFor(target, options);
  if (!token) throw new Error("Cloudflare account is disconnected. Reconnect Cloudflare to continue.");
  return token;
}

@validateRpc()
export class CloudflareAccountConfiguratorUI
  extends RpcTarget
  implements CloudflareAccountConfiguratorRpc
{
  constructor(getToken: (options?: AccessTokenOptions) => Promise<string | null>) {
    super();
    tokenGetters.set(this, getToken);
  }

  async listAccounts(query: string): Promise<ConfiguratorUIOption[]> {
    const needle = query.trim().toLowerCase();
    const { accounts, incompleteError } = await listAccountsResult((opts) =>
      requireTokenFor(this, opts),
    );
    const matches = accounts.filter(
      (account) =>
        !needle ||
        account.accountName.toLowerCase().includes(needle) ||
        account.accountId.toLowerCase().includes(needle),
    );
    if (matches.length === 0 && incompleteError !== undefined) {
      throw new Error(
        "Could not finish loading all Cloudflare accounts; search results are incomplete.",
        { cause: incompleteError },
      );
    }
    return matches.slice(0, OPTION_LIMIT).map((account) => ({
      value: account.accountId,
      title: account.accountName,
      subtitle: account.accountId,
    }));
  }
}

@validateRpc()
export class CloudflareWorkerCreationConfiguratorUI
  extends CloudflareAccountConfiguratorUI
  implements CloudflareWorkerCreationConfiguratorRpc
{
  constructor(
    getToken: (options?: AccessTokenOptions) => Promise<string | null>,
    hasWorkerAdminAccess: () => Promise<boolean>,
  ) {
    super(getToken);
    adminAccessCheckers.set(this, hasWorkerAdminAccess);
  }

  async hasWorkerAdminAccess(): Promise<boolean> {
    const checker = adminAccessCheckers.get(this);
    if (!checker) throw new Error("Cloudflare configurator is not initialized.");
    return checker();
  }
}

@validateRpc()
export class CloudflareWorkerConfiguratorUI
  extends CloudflareAccountConfiguratorUI
  implements CloudflareWorkerConfiguratorRpc
{
  constructor(
    getToken: (options?: AccessTokenOptions) => Promise<string | null>,
    hasWorkerObservabilityAccess?: () => Promise<boolean>,
  ) {
    super(getToken);
    if (hasWorkerObservabilityAccess) {
      workerObservabilityAccessCheckers.set(this, hasWorkerObservabilityAccess);
    }
  }

  async hasWorkerObservabilityAccess(): Promise<boolean> {
    const checker = workerObservabilityAccessCheckers.get(this);
    return checker ? checker() : false;
  }

  async listWorkers(accountId: string, query: string): Promise<ConfiguratorUIOption[]> {
    const now = Date.now();
    const client = scopeTo(
      createCloudflareClient((opts) => requireTokenFor(this, opts), {
        slice: CF_SLICES["worker-script"],
        boundValues: { account_id: accountId },
      }),
      { "/accounts/{account_id}": { account_id: accountId } },
    );
    const obsApi = new CloudflareObservabilityApi((opts) => tokenFor(this, opts), accountId);
    const needle = query.trim().toLowerCase();
    const scripts = trackSettled(
      client.get("/accounts/{account_id}/workers/scripts").then((response) => {
        const raw = response?.data;
        if (!Array.isArray(raw?.result)) {
          throw new Error("Cloudflare /workers/scripts returned an unexpected response shape.");
        }
        for (const entry of raw.result) {
          if (
            typeof entry !== "object" ||
            entry === null ||
            Array.isArray(entry) ||
            typeof entry.id !== "string" ||
            entry.id.length === 0 ||
            (entry.modified_on !== undefined &&
              entry.modified_on !== null &&
              typeof entry.modified_on !== "string")
          ) {
            throw new Error("Cloudflare /workers/scripts returned an unexpected response shape.");
          }
        }
        return raw.result;
      }),
    );
    const telemetry = trackSettled(
      obsApi.listValues("$metadata.service", "string", {
        timeframe: { from: new Date(now - RETENTION_MS), to: new Date(now) },
        limit: DISCOVERY_LIMIT,
      }),
    );

    await Promise.race([scripts.done, telemetry.done]);
    const remaining =
      scripts.current() === undefined
        ? scripts.done
        : telemetry.current() === undefined
          ? telemetry.done
          : undefined;
    if (remaining !== undefined) {
      const earlyMatches = mergeWorkerOptions(scripts.current(), telemetry.current(), needle);
      const canCapWait =
        earlyMatches.length > 0 &&
        (needle === "" || earlyMatches.some((option) => option.value.toLowerCase() === needle));
      if (canCapWait) {
        await waitUpToGraceMs(remaining, SECONDARY_SOURCE_GRACE_MS);
      } else {
        await remaining;
      }
    }

    const scriptsSettled = scripts.current();
    const telemetrySettled = telemetry.current();
    if (scriptsSettled?.status === "rejected" && telemetrySettled?.status === "rejected") {
      if (
        deniesAccess(telemetrySettled.reason) &&
        !isConfirmedScriptsPermissionDenial(scriptsSettled.reason)
      ) {
        throw scriptsSettled.reason;
      }
      throw telemetrySettled.reason;
    }

    const matches = mergeWorkerOptions(scriptsSettled, telemetrySettled, needle);
    if (matches.length === 0) {
      if (telemetrySettled?.status === "rejected" && !deniesAccess(telemetrySettled.reason)) {
        throw telemetrySettled.reason;
      }
      if (
        scriptsSettled?.status === "rejected" &&
        !isConfirmedScriptsPermissionDenial(scriptsSettled.reason)
      ) {
        throw scriptsSettled.reason;
      }
    }
    return matches;
  }
}

/**
 * RPC handler for the Cloudflare Worker Script configurator UI.
 * Upstream 403/10000 errors surface structured Layer-2 remediation messages via createCloudflareClient.
 */
@validateRpc()
export class CloudflarePlatformConfiguratorUI
  extends CloudflareAccountConfiguratorUI
  implements CloudflarePlatformConfiguratorRpc
{
  constructor(
    getToken: (options?: AccessTokenOptions) => Promise<string | null>,
    hasWorkerAdminAccess?: () => Promise<boolean>,
  ) {
    super(getToken);
    if (hasWorkerAdminAccess) {
      adminAccessCheckers.set(this, hasWorkerAdminAccess);
    }
  }

  async hasWorkerAdminAccess(): Promise<boolean> {
    const checker = adminAccessCheckers.get(this);
    return checker ? checker() : false;
  }

  async listWorkerScripts(accountId: string, query: string): Promise<ConfiguratorUIOption[]> {
    const client = scopeTo(
      createCloudflareClient((opts) => requireTokenFor(this, opts), {
        slice: CF_SLICES["worker-script"],
        boundValues: { account_id: accountId },
      }),
      { "/accounts/{account_id}": { account_id: accountId } },
    );
    const needle = query.trim().toLowerCase();
    const byName = new Map<string, ConfiguratorUIOption>();
    const seenNames = new Set<string>();
    let perPage = WORKERS_PER_PAGE;
    let page = 1;
    let requests = 0;
    while (requests < MAX_WORKER_PAGES) {
      requests++;
      let raw: Awaited<
        ReturnType<typeof client.get<"/accounts/{account_id}/workers/workers">>
      >["data"];
      try {
        const resp = await client.get("/accounts/{account_id}/workers/workers", {
          query: { page, per_page: perPage },
        });
        raw = resp.data;
      } catch (err) {
        if (
          err instanceof CloudflareResponseBodyReadError &&
          err.cause instanceof ResponseTooLargeError &&
          perPage > 1
        ) {
          const nextPerPage = Math.max(1, Math.floor(perPage / 2));
          page = Math.floor(seenNames.size / nextPerPage) + 1;
          perPage = nextPerPage;
          continue;
        }
        throw err;
      }
      const list = Array.isArray(raw?.result) ? raw.result : [];
      if (list.length === 0) break;
      for (const worker of list) {
        if (typeof worker.name !== "string" || worker.name.length === 0) continue;
        seenNames.add(worker.name);
        if (byName.has(worker.name)) continue;
        if (needle && !worker.name.toLowerCase().includes(needle)) continue;
        const subtitle =
          typeof worker.updated_on === "string" && worker.updated_on.length > 0
            ? worker.updated_on
            : typeof worker.created_on === "string" && worker.created_on.length > 0
              ? worker.created_on
              : undefined;
        byName.set(worker.name, {
          value: worker.name,
          title: worker.name,
          ...(subtitle ? { subtitle } : {}),
        });
        if (byName.size >= OPTION_LIMIT) {
          return [...byName.values()];
        }
      }
      const info = raw?.result_info;
      const totalPages = typeof info?.total_pages === "number" ? info.total_pages : undefined;
      const totalCount = typeof info?.total_count === "number" ? info.total_count : undefined;
      if (totalPages !== undefined) {
        if (page >= totalPages) break;
        if (totalCount !== undefined && seenNames.size >= totalCount) break;
      } else if (totalCount !== undefined) {
        if (seenNames.size >= totalCount) break;
      }
      // Without authoritative total_pages or total_count metadata, continue until
      // an empty page or MAX_WORKER_PAGES instead of stopping on a short page.
      page++;
    }
    return [...byName.values()];
  }
}
