// How CF OS uses Cloudflare's API, where that isn't in Cloudflare's own API description.

/** Something a user can connect, and the scopes to ask for when they do. */
export interface ConnectionType {
  readonly title: string;
  readonly description: string;
  readonly urlPattern: string;
  readonly scopes: readonly string[];
}

const DASHBOARD = "https://dash.cloudflare.com";
export const OBSERVABILITY_SCOPE = "workers-observability.read";
/** Reads anything about a Worker except its source. */
export const WORKER_METADATA_SCOPE = "workers-scripts.metadata_read";
const TELEMETRY = [OBSERVABILITY_SCOPE, WORKER_METADATA_SCOPE];

export const CF_CONNECTIONS = {
  "account-observability": {
    title: "Cloudflare account observability",
    description: "Query logs, metrics, invocations, and traces across an account's Workers.",
    urlPattern: `${DASHBOARD}/:accountId/workers-and-pages/observability`,
    scopes: TELEMETRY,
  },
  "worker-observability": {
    title: "Cloudflare Worker observability",
    description: "Query logs, metrics, invocations, and traces for one Worker.",
    urlPattern: `${DASHBOARD}/:accountId/workers/services/view/:workerName/production/observability`,
    scopes: TELEMETRY,
  },
} satisfies Readonly<Record<string, ConnectionType>>;
