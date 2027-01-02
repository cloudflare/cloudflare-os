import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";

/** What the user connected: a whole account, or one Worker in it. */
export type GateBinding = { accountId: string; worker?: string };

/**
 * The same, holding one Worker to the permanent ID it had when it was picked. Its name can be given
 * to another Worker, which the user did not connect.
 */
export type PinnedBinding =
  | { accountId: string; worker?: undefined; workerId?: undefined }
  | { accountId: string; worker: string; workerId: string };

const DASHBOARD = "https://dash.cloudflare.com";

export const ACCOUNT_WORKERS_RESOURCE: SupportedResource = {
  id: "account-workers",
  urlPattern: `${DASHBOARD}/:accountId/workers-and-pages`,
  title: "Cloudflare account deployments",
  description:
    "Read code and search logs in one account. With your approval, upload code to any of its Workers and choose which version is live.",
  grantable: true,
};

export const WORKER_RESOURCE: SupportedResource = {
  id: "worker",
  urlPattern: `${DASHBOARD}/:accountId/workers/services/view/:workerName`,
  title: "Cloudflare Worker deployments",
  description:
    "Read code and search logs of one Worker. With your approval, upload code to it and choose which version is live.",
  grantable: true,
};

export const WORKERS_RESOURCES = [ACCOUNT_WORKERS_RESOURCE, WORKER_RESOURCE];

/** What a dashboard URL connects, or undefined when it is not one of these types. */
export function parseWorkersResourceUrl(
  url: string,
): { binding: GateBinding; resource: SupportedResource } | undefined {
  for (const resource of WORKERS_RESOURCES) {
    const groups = new URLPattern(resource.urlPattern).exec(url)?.pathname.groups;
    const { accountId, workerName: worker } = groups ?? {};
    if (!accountId || !/^[0-9a-f]{32}$/.test(accountId)) continue;
    if (worker !== undefined && !/^[\w-]+$/.test(worker)) continue;
    return { binding: worker === undefined ? { accountId } : { accountId, worker }, resource };
  }
  return undefined;
}

export function resourceUrl({ accountId, worker }: GateBinding): string {
  return worker === undefined
    ? `${DASHBOARD}/${accountId}/workers-and-pages`
    : `${DASHBOARD}/${accountId}/workers/services/view/${worker}`;
}

/**
 * What a read disclosed. Each kind takes different access at Cloudflare, so each is checked apart:
 * that an account has Workers, one Worker's settings, versions and deployments, with `source` its
 * code, and with `logs` the logs of the whole account. Workers go by permanent ID, because a
 * deleted one's name can be given to another.
 */
export type Subresource = {
  accountId: string;
  workerId?: string;
  source?: boolean;
  logs?: boolean;
};

/** The ID a read reports, which collaborators are checked against. */
export function subresourceId({ accountId, workerId, source, logs }: Subresource): string {
  return formatSubresourceId({
    fragments: [
      { name: "account", id: accountId },
      ...(logs ? [{ name: "telemetry", id: "workers" }] : []),
      ...(workerId === undefined ? [] : [{ name: source ? "source" : "worker", id: workerId }]),
    ],
  });
}

export function parseSubresource(id: string): Subresource {
  const [account, part] = parseSubresourceId(id).fragments;
  const logs = part?.name === "telemetry";
  const subresource: Subresource = {
    accountId: account!.id,
    workerId: logs ? undefined : part?.id,
    source: part?.name === "source",
    logs,
  };
  if (subresourceId(subresource) !== id) throw new Error("Not a Cloudflare Workers subresource.");
  return subresource;
}
