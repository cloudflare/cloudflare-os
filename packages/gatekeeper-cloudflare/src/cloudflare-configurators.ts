import { RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { listAccounts } from "./cloudflare-api.js";
import { createCloudflareClient } from "./cloudflare-client.js";
import { CloudflareObservabilityApi } from "./observability-api.js";
import { assertCloudflareAccountId } from "./resources.js";
import type { ConfiguratorUIOption } from "@gadgets/configurator-ui";
import type {
  CloudflareAccountConfiguratorRpc,
  CloudflareWorkerConfiguratorRpc,
} from "./configurator/cloudflare-configurator-types.js";

const OPTION_LIMIT = 100;
const DISCOVERY_LIMIT = 1000;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const tokenGetters = new WeakMap<object, () => Promise<string | null>>();

function tokenFor(target: object): Promise<string | null> {
  const getToken = tokenGetters.get(target);
  if (!getToken) throw new Error("Cloudflare configurator is not initialized.");
  return getToken();
}

@validateRpc()
export class CloudflareAccountConfiguratorUI extends RpcTarget
    implements CloudflareAccountConfiguratorRpc {
  constructor(getToken: () => Promise<string | null>) {
    super();
    tokenGetters.set(this, getToken);
  }

  async listAccounts(query: string): Promise<ConfiguratorUIOption[]> {
    const token = await tokenFor(this);
    if (!token) return [];
    const needle = query.trim().toLowerCase();
    return (await listAccounts(token))
      .filter(account => !needle || account.accountName.toLowerCase().includes(needle))
      .slice(0, OPTION_LIMIT)
      .map(account => ({ value: account.accountId, title: account.accountName }));
  }
}

@validateRpc()
export class CloudflareWorkerConfiguratorUI extends CloudflareAccountConfiguratorUI
    implements CloudflareWorkerConfiguratorRpc {
  async listWorkers(accountId: string, query: string): Promise<ConfiguratorUIOption[]> {
    const to = new Date();
    const values = await new CloudflareObservabilityApi(
      () => tokenFor(this), accountId,
    ).listValues("$metadata.service", "string", {
      timeframe: { from: new Date(to.valueOf() - RETENTION_MS), to },
      limit: DISCOVERY_LIMIT,
    });
    const needle = query.trim().toLowerCase();
    return values
      .filter((value): value is typeof value & { value: string } =>
        typeof value.value === "string" && (!needle || value.value.toLowerCase().includes(needle)))
      .slice(0, OPTION_LIMIT)
      .map(value => ({ value: value.value, title: value.value }));
  }
}

/** Offers every Worker in the account, unlike the telemetry picker, which only knows active ones. */
@validateRpc()
export class CloudflareWorkerScriptConfiguratorUI extends CloudflareAccountConfiguratorUI
    implements CloudflareWorkerConfiguratorRpc {
  async listWorkers(accountId: string, query: string): Promise<ConfiguratorUIOption[]> {
    const token = await tokenFor(this);
    if (!token) return [];
    const name = query.trim();
    const { data } = await createCloudflareClient(token)
      .get("/accounts/{account_id}/workers/scripts-search", {
        path: { account_id: assertCloudflareAccountId(accountId) },
        query: { ...(name ? { name } : {}), order_by: "name", per_page: OPTION_LIMIT },
      });
    // A Worker with several service environments is listed once for each.
    const names = new Set(data.result?.map(script => script.script_name));
    return [...names].flatMap(value => value ? [{ value, title: value }] : []);
  }
}
