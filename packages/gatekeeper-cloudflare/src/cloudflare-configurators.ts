import { RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { listAccountsResult } from "./cloudflare-api.js";
import {
  CLOUDFLARE_ROUTING_FAILURE_CODES,
  CloudflareObservabilityApi,
  deniesAccess,
} from "./observability-api.js";
import { CloudflareUpstreamError } from "./metadata/remediation.js";
import {
  CloudflareResponseBodyReadError,
  createCloudflareClient,
  orNullOnNotFound,
  scopeTo,
  type AccessTokenOptions,
} from "./cloudflare-client.js";
import { WORKER_READ_ONLY_SLICE, WORKER_SCRIPT_NAME_PATTERN } from "./resources.js";
import type { ConfiguratorUIOption } from "@gadgets/configurator-ui";
import type {
  CloudflareAccountConfiguratorRpc,
  CloudflarePlatformConfiguratorRpc,
  CloudflareWorkerConfiguratorRpc,
  CloudflareWorkerCreationConfiguratorRpc,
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

function workerToOption(worker: {
  readonly name?: unknown;
  readonly updated_on?: unknown;
  readonly created_on?: unknown;
}): ConfiguratorUIOption | undefined {
  if (typeof worker.name !== "string" || worker.name.length === 0) return undefined;
  const subtitle =
    typeof worker.updated_on === "string" && worker.updated_on.length > 0
      ? worker.updated_on
      : typeof worker.created_on === "string" && worker.created_on.length > 0
        ? worker.created_on
        : undefined;
  return {
    value: worker.name,
    title: worker.name,
    ...(subtitle ? { subtitle } : {}),
  };
}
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
const editorAccessCheckers = new WeakMap<object, () => Promise<boolean>>();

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
        slice: WORKER_READ_ONLY_SLICE,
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
 * RPC handler for the Cloudflare Worker creation configurator UI (`worker-script` create flow).
 */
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
    return checker ? checker() : false;
  }
}

/**
 * RPC handler for the Cloudflare Worker script configurator UI (`worker-script`).
 * Lists Cloudflare accounts and Workers using the bound account's OAuth token.
 */
@validateRpc()
export class CloudflarePlatformConfiguratorUI
  extends CloudflareAccountConfiguratorUI
  implements CloudflarePlatformConfiguratorRpc
{
  constructor(
    getToken: (options?: AccessTokenOptions) => Promise<string | null>,
    hasWorkerAdminAccess?: () => Promise<boolean>,
    hasWorkerEditorAccess?: () => Promise<boolean>,
  ) {
    super(getToken);
    if (hasWorkerAdminAccess) adminAccessCheckers.set(this, hasWorkerAdminAccess);
    if (hasWorkerEditorAccess) editorAccessCheckers.set(this, hasWorkerEditorAccess);
  }

  async hasWorkerEditorAccess(): Promise<boolean> {
    const checker = editorAccessCheckers.get(this);
    return checker ? checker() : false;
  }

  async hasWorkerAdminAccess(): Promise<boolean> {
    const checker = adminAccessCheckers.get(this);
    return checker ? checker() : false;
  }

  async listWorkerScripts(accountId: string, query: string): Promise<ConfiguratorUIOption[]> {
    const baseClient = createCloudflareClient(
      (opts) => requireTokenFor(this, opts),
      {
        slice: WORKER_READ_ONLY_SLICE,
        boundValues: { account_id: accountId },
      },
      { suppressNotFoundWarn: true },
    );
    const client = scopeTo(baseClient, {
      "/accounts/{account_id}/workers/workers": { account_id: accountId },
    });
    const trimmed = query.trim();
    const needle = trimmed.toLowerCase();
    const byName = new Map<string, ConfiguratorUIOption>();
    const seenNames = new Set<string>();
    let exactMatch: ConfiguratorUIOption | undefined;
    let overflowOption: ConfiguratorUIOption | undefined;

    // Look up an exact Worker name directly so an exact match is never hidden behind
    // 100+ substring matches or past MAX_WORKER_PAGES.
    if (trimmed.length > 0 && WORKER_SCRIPT_NAME_PATTERN.test(trimmed)) {
      const exactClient = scopeTo(baseClient, {
        "/accounts/{account_id}/workers/workers/{worker_id}": {
          account_id: accountId,
          worker_id: trimmed,
        },
      });
      try {
        const exactResp = await orNullOnNotFound(() =>
          exactClient.get("/accounts/{account_id}/workers/workers/{worker_id}"),
        );
        const exactOpt = exactResp?.result ? workerToOption(exactResp.result) : undefined;
        if (exactOpt && exactOpt.value.toLowerCase() === needle) {
          exactMatch = exactOpt;
          byName.set(exactOpt.value, exactOpt);
        }
      } catch {
        // Fall back to the paginated list scan below (which will also surface auth/upstream errors).
      }
    }

    const finalize = (): ConfiguratorUIOption[] => {
      const out: ConfiguratorUIOption[] = [];
      if (exactMatch) out.push(exactMatch);
      for (const opt of byName.values()) {
        if (exactMatch && opt.value === exactMatch.value) continue;
        if (out.length >= OPTION_LIMIT) break;
        out.push(opt);
      }
      if (!exactMatch && overflowOption && out.length < OPTION_LIMIT && !byName.has(overflowOption.value)) {
        out.push(overflowOption);
      }
      return out;
    };

    let perPage = WORKERS_PER_PAGE;
    let page = 1;

    for (let requests = 0; requests < MAX_WORKER_PAGES; requests++) {
      let resp: ReturnType<typeof client.get<"/accounts/{account_id}/workers/workers">> extends Promise<
        infer R
      >
        ? R
        : never;
      try {
        resp = await client.get("/accounts/{account_id}/workers/workers", {
          query: { page, per_page: perPage },
        });
      } catch (err) {
        if (
          err instanceof CloudflareResponseBodyReadError &&
          err.failureKind === "body_too_large" &&
          perPage > 1
        ) {
          const nextPerPage = Math.max(1, Math.floor(perPage / 2));
          page = Math.floor(seenNames.size / nextPerPage) + 1;
          perPage = nextPerPage;
          continue;
        }
        if (exactMatch) return finalize();
        throw err;
      }
      const raw = resp.data;
      const list = Array.isArray(raw?.result) ? raw.result : [];
      if (list.length === 0) break;
      for (const worker of list) {
        const opt = workerToOption(worker);
        if (!opt) continue;
        seenNames.add(opt.value);
        if (byName.has(opt.value)) continue;
        if (needle && !opt.value.toLowerCase().includes(needle)) continue;
        const isExact = needle.length > 0 && opt.value.toLowerCase() === needle;
        if (isExact) {
          exactMatch = opt;
          byName.set(opt.value, opt);
          if (byName.size >= OPTION_LIMIT) return finalize();
          continue;
        }
        // Reserve one slot for an exact match on a later page while searching with a non-empty query.
        const maxNonExact = needle.length > 0 && !exactMatch ? OPTION_LIMIT - 1 : OPTION_LIMIT;
        if (byName.size < maxNonExact) {
          byName.set(opt.value, opt);
          if ((!needle || exactMatch) && byName.size >= OPTION_LIMIT) return finalize();
        } else if (!overflowOption) {
          overflowOption = opt;
        }
      }
      const info = raw?.result_info;
      const totalPages = typeof info?.total_pages === "number" ? info.total_pages : undefined;
      const totalCount = typeof info?.total_count === "number" ? info.total_count : undefined;
      if (totalPages !== undefined && page >= totalPages) break;
      if (totalCount !== undefined && seenNames.size >= totalCount) break;
      // Without authoritative total_pages or total_count metadata, continue until
      // an empty page or MAX_WORKER_PAGES instead of stopping on a short page.
      page++;
    }
    return finalize();
  }
}
