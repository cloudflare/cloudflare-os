/** Read-only listings and read authorization for a bound Worker script. */
import { orNullOnNotFound } from "./cloudflare-client.js";
import type { WorkersDeployment } from "./openapi/index.d.ts";
import { workerLegacyVersionSubresourceId, workerVersionsSubresourceId, workerVersionSubresourceId } from "./resources.js";
import { readLegacyBoundToPinnedWorker, validateBoundedInt, validateOptionalTimestamp, workerClient, type BoundWorkerActionHost, type fetchLatestWorkerVersionState } from "./worker-script-actions.js";
import type { ListWorkerDeploymentsInput, WorkerDeploymentSummary } from "./worker-script-types.js";

const DEFAULT_LIST_DEPLOYMENTS_PER_PAGE = 10;
const MAX_LIST_DEPLOYMENTS_PER_PAGE = 100;
const MAX_LIST_DEPLOYMENTS_PAGE = 1000;

/**
 * Subresources an approval card discloses by naming versions displaced from the
 * 100-version windows. Base Worker access does not cover these versions.
 */
export function displacedVersionSubresources(bound: BoundWorkerActionHost, impact: { readonly displacedRollbackVersion?: string; readonly displacedRetentionVersion?: string }): string[] {
  const subs = new Set<string>();
  for (const displaced of [impact.displacedRollbackVersion, impact.displacedRetentionVersion]) {
    if (displaced === "unknown") { if (bound.workerId) subs.add(workerVersionsSubresourceId(bound.accountId, bound.workerId)); }
    else if (displaced) subs.add(workerLegacyVersionSubresourceId(bound.accountId, bound.workerId ?? bound.scriptName, displaced, true));
  }
  return [...subs];
}

/**
 * Which version reads a live baseline was built from. Each read is reported
 * before it starts and corrected once it settles, so when one throws, the last
 * report names it. Nothing is reported while only base Worker reads have failed.
 */
export interface BaselineVersionReads {
  readonly latest: Awaited<ReturnType<typeof fetchLatestWorkerVersionState>>;
  readonly modernDetail: boolean;
  readonly legacyDetail: boolean;
}

/**
 * Subresources behind a baseline's version state, beyond base Worker access.
 * Listing versions and reading one are separate permissions, so each answer
 * needs the read it came from. An unknown state could have come from either.
 */
export function baselineVersionSubresources(bound: BoundWorkerActionHost, reads: BaselineVersionReads): string[] {
  const { latest } = reads, { accountId, workerId } = bound;
  if (latest.status !== "version") {
    if (!workerId) return [];
    return [workerVersionsSubresourceId(accountId, workerId), ...(latest.status === "unknown" ? [workerVersionSubresourceId(accountId, workerId)] : [])];
  }
  return [
    ...(workerId && (reads.modernDetail || latest.proof !== "legacy") ? [workerVersionSubresourceId(accountId, workerId, latest.versionId)] : []),
    ...(reads.legacyDetail ? [workerLegacyVersionSubresourceId(accountId, workerId ?? bound.scriptName, latest.versionId, true)] : []),
  ];
}

/** Lists deployments newest first; `authorizeRead` records the observation before anything is returned. */
export async function listWorkerDeployments(bound: BoundWorkerActionHost, input: ListWorkerDeploymentsInput | undefined, authorizeRead: (title: string, description: string) => Promise<void>): Promise<WorkerDeploymentSummary[]> {
  const page = validateBoundedInt(input?.page, 1, 1, MAX_LIST_DEPLOYMENTS_PAGE, "Deployments page");
  const perPage = validateBoundedInt(input?.perPage, DEFAULT_LIST_DEPLOYMENTS_PER_PAGE, 1, MAX_LIST_DEPLOYMENTS_PER_PAGE, "Deployments perPage");
  const since = validateOptionalTimestamp(input?.since, "Deployments since"), until = validateOptionalTimestamp(input?.until, "Deployments until");
  if (since && until && Date.parse(since) > Date.parse(until)) throw new Error("Deployments since must not be later than until.");
  const client = workerClient(bound, { suppressNotFoundWarn: true });
  const { value: legacy } = await readLegacyBoundToPinnedWorker(bound, () =>
    orNullOnNotFound(() => client.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments", { query: { page, per_page: perPage, ...(since ? { since } : {}), ...(until ? { until } : {}) } })),
  );
  const rawList = (legacy?.result?.deployments ?? []) as WorkersDeployment[];
  const deployments: WorkerDeploymentSummary[] = rawList.map((d) => ({
    id: d.id,
    ...(d.created_on ? { createdOn: d.created_on } : {}),
    ...(d.source ? { source: d.source } : {}),
    ...(d.author_email ? { authorEmail: d.author_email } : {}),
    ...(d.annotations?.["workers/message"] ? { message: d.annotations["workers/message"] } : {}),
    versions: (d.versions ?? []).map((v) => ({ versionId: v.version_id, percentage: v.percentage })),
  }));
  await authorizeRead(
    `List deployments for Worker "${bound.scriptName}"`,
    `Listed ${deployments.length} deployment(s) for Worker "${bound.scriptName}" (page=${page}, perPage=${perPage})`,
  );
  return deployments;
}
