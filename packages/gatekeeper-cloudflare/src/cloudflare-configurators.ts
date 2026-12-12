import { RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { listAccounts } from "./cloudflare-api.js";
import { CloudflareObservabilityApi } from "./observability-api.js";
import { CF_SLICES } from "./metadata/generated/cf-catalog.js";
import { createCloudflareClient, scopeTo, type AccessTokenOptions } from "./cloudflare-client.js";
import type { ConfiguratorUIOption } from "@gadgets/configurator-ui";
import type {
  CloudflareAccountConfiguratorRpc,
  CloudflarePlatformConfiguratorRpc,
  CloudflareWorkerCreationConfiguratorRpc,
  CloudflareWorkerConfiguratorRpc,
} from "./configurator/cloudflare-configurator-types.js";


const OPTION_LIMIT = 100;
const DISCOVERY_LIMIT = 1000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000 - 60_000;

const tokenGetters = new WeakMap<
  object,
  (options?: AccessTokenOptions) => Promise<string | null>
>();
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
    const accounts = await listAccounts((opts) => requireTokenFor(this, opts));
    return accounts
      .filter(
        (account) =>
          !needle ||
          account.accountName.toLowerCase().includes(needle) ||
          account.accountId.toLowerCase().includes(needle),
      )
      .slice(0, OPTION_LIMIT)
      .map((account) => ({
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
    const [scriptsSettled, telemetrySettled] = await Promise.allSettled([
      client.get("/accounts/{account_id}/workers/scripts"),
      obsApi.listValues("$metadata.service", "string", {
        timeframe: { from: new Date(now - RETENTION_MS), to: new Date(now) },
        limit: DISCOVERY_LIMIT,
      }),
    ]);
    if (scriptsSettled.status === "rejected" && telemetrySettled.status === "rejected") {
      throw telemetrySettled.reason;
    }

    const byName = new Map<string, ConfiguratorUIOption>();
    if (scriptsSettled.status === "fulfilled") {
      const raw = scriptsSettled.value?.data;
      const rawList = Array.isArray(raw?.result)
        ? raw.result
        : Array.isArray(raw)
          ? raw
          : [];
      for (const s of rawList) {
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
    if (telemetrySettled.status === "fulfilled") {
      for (const item of telemetrySettled.value) {
        if (typeof item.value === "string" && item.value.length > 0 && !byName.has(item.value)) {
          byName.set(item.value, { value: item.value, title: item.value });
        }
      }
    }

    const needle = query.trim().toLowerCase();
    return [...byName.values()]
      .filter((opt) => !needle || opt.value.toLowerCase().includes(needle))
      .slice(0, OPTION_LIMIT);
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
    const { data: raw } = await client.get("/accounts/{account_id}/workers/scripts");
    const list = Array.isArray(raw?.result) ? raw.result : [];
    const needle = query.trim().toLowerCase();
    return list
      .filter((s): s is typeof s & { id: string } => typeof s.id === "string")
      .filter((s) => !needle || s.id.toLowerCase().includes(needle))
      .slice(0, OPTION_LIMIT)
      .map((s) => {
        const modifiedOn = s.modified_on;
        return { value: s.id, title: s.id, ...(modifiedOn ? { subtitle: modifiedOn } : {}) };
      });
  }
}
