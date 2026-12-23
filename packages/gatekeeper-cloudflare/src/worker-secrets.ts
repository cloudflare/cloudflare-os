/** Secret bindings of one Worker script: listing, and staging and applying `deleteSecret`. */
import { ActionApplyError, type ActionDefinition } from "@gadgets/gatekeeper-kit/actions";
import { sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import { CloudflareAuthUnavailableError, orNullOnNotFound, type CloudflareTokenProvider } from "./cloudflare-client.js";
import { cfPolicyResolver } from "./metadata/evaluators.js";
import { CF_OPERATIONS } from "./metadata/generated/cf-catalog.js";
import { classifyCloudflarePreDispatchError, runCloudflareMutation } from "./platform-api.js";
import { baselineVersionSubresources, displacedVersionSubresources } from "./worker-reads.js";
import { captureLiveBaseline, fetchLiveDeployments, fetchUploadVersionWindowImpact, normalizeUsableVersionId, readLegacyBoundToPinnedWorker, requireBoundHost, runGuardedWriteWithAuthRetry, verifyLiveBaselineUnchanged, workerClient, workerDesc, type BoundWorkerActionHost, type WorkerActionHost, type WorkerLiveBaseline } from "./worker-script-actions.js";
import type { WorkerSecretMetadata } from "./worker-script-types.js";

const SECRET_FORBIDDEN_MESSAGE = "Cloudflare rejected the Worker secret change with HTTP 403. Ensure Workers Admin permission (workers-scripts.admin) is granted on the Cloudflare connection.";

export interface NormalizedDeleteSecretPayload {
  readonly name: string;
  readonly baseline: WorkerLiveBaseline;
  /** Versions the new deployment pushes out of the 100-version windows, or `"unknown"`. */
  readonly displacedRollbackVersion?: string;
  readonly displacedRetentionVersion?: string;
}
type AuthorizeRead = (title: string, description: string) => Promise<void>;

const PROMOTE_ONLY_IF_INTENDED = "If the latest version is already meant for production, deploy it at 100% first. Otherwise do not promote it just for this: ask the user to change the secret in the Cloudflare dashboard.";
const deleteOperation = () => CF_OPERATIONS["DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}"];

/** Rejects a blank secret name before any live read. */
export function normalizeSecretName(rawName: string): string {
  const name = rawName.trim();
  if (!name) throw new Error("Worker secret name must be non-empty.");
  return name;
}

/** Reads the script's own secrets, or null when Cloudflare returns no usable inventory. */
async function readSecretInventory(host: BoundWorkerActionHost, token?: CloudflareTokenProvider): Promise<WorkerSecretMetadata[] | null> {
  const { value } = await readLegacyBoundToPinnedWorker(host, () => orNullOnNotFound(() => workerClient(host, { suppressNotFoundWarn: true, token }).get("/accounts/{account_id}/workers/scripts/{script_name}/secrets")), token);
  const rows: unknown = value?.result;
  const secrets = Array.isArray(rows) ? rows.map((row: { name?: unknown; type?: unknown } | null) => ({ name: row?.name, type: row?.type })) : null;
  return secrets?.every((s): s is WorkerSecretMetadata => typeof s.name === "string" && s.name !== "" && typeof s.type === "string") ? secrets : null;
}

/** Lists secret names and types. A response without an inventory is an error, never an empty list. */
export async function listWorkerSecrets(host: BoundWorkerActionHost, authorizeRead: AuthorizeRead): Promise<WorkerSecretMetadata[]> {
  const valid = await readSecretInventory(host);
  await authorizeRead(`List secret names for Worker "${host.scriptName}"`, valid ? `Listed ${valid.length} secret name(s) for Worker "${host.scriptName}"` : `Secret names for Worker "${host.scriptName}" were unavailable`);
  if (!valid) throw new Error(`Cloudflare did not return a secret inventory for Worker "${host.scriptName}", so it may still have secrets. Retry listSecrets once; if it fails again, stop and check the Worker in the Cloudflare dashboard.`);
  return valid;
}

/**
 * Explains why the active deployment is not the latest version at exactly 100%.
 * Reads the raw allocation because the shared baseline keeps only well-formed
 * version IDs, so there a malformed or partial split looks like a finished rollout.
 */
async function soleDeploymentRefusal(host: BoundWorkerActionHost, baseline: WorkerLiveBaseline, token: CloudflareTokenProvider | undefined): Promise<string | undefined> {
  const active = (await fetchLiveDeployments(host, token))?.[0], versions = active?.versions ?? [], [only] = versions;
  if (!active?.id || active.id !== baseline.activeDeploymentId || !only) return `it has no verifiable active deployment. ${PROMOTE_ONLY_IF_INTENDED}`;
  if (versions.length !== 1 || only.percentage !== 100) return `a gradual deployment is active and this change would end it. ${PROMOTE_ONLY_IF_INTENDED}`;
  if (normalizeUsableVersionId(only.version_id) !== baseline.latestVersionId) return `the latest version is not the deployed one and this change would deploy it. ${PROMOTE_ONLY_IF_INTENDED}`;
  return undefined;
}

/**
 * Repeats the staging checks right before dispatch. The paginated window reads
 * go first and the deployment read last: a deployment that lands during a later
 * read would go unseen, and the delete would redeploy a version nobody approved.
 */
async function verifySecretBaseline(host: BoundWorkerActionHost, payload: NormalizedDeleteSecretPayload, token: CloudflareTokenProvider): Promise<void> {
  const live = await fetchUploadVersionWindowImpact(host, token).catch((err: unknown) => { throw classifyCloudflarePreDispatchError(err); });
  for (const key of ["displacedRollbackVersion", "displacedRetentionVersion"] as const) {
    if (live[key] !== undefined && live[key] !== payload[key]) throw new ActionApplyError(`Worker "${host.scriptName}" changed after approval: deleting the secret would now displace a different old version. Call deleteSecret again.`);
  }
  await verifyLiveBaselineUnchanged(host, payload.baseline, "deleteSecret", token);
  const refusal = await soleDeploymentRefusal(host, payload.baseline, token).catch((err: unknown) => { throw classifyCloudflarePreDispatchError(err); });
  if (refusal) throw new ActionApplyError(`Worker "${host.scriptName}" changed after approval: ${refusal}`);
}

/**
 * Captures the state a secret change depends on, or refuses to stage it.
 *
 * Cloudflare's script-level secret endpoint deploys a copy of the latest version
 * at 100%. It would end a gradual rollout, or ship a version nobody deployed, so
 * the only safe starting point is the latest version already serving all traffic.
 * Every check reads `baseline`, so what is verified here is exactly what apply
 * compares against.
 */
export async function captureDeleteSecretPayload(host: BoundWorkerActionHost, name: string, token: CloudflareTokenProvider | undefined, authorizeVersions: (subresources: string[]) => Promise<void>): Promise<NormalizedDeleteSecretPayload> {
  let versionReads: string[] = [];
  const authorizeReads = async (): Promise<void> => { if (versionReads.length > 0) await authorizeVersions(versionReads); };
  const [baseline, inventory] = await Promise.all([
    captureLiveBaseline(host, { includeLatestVersion: true, includeActiveDeployment: true, includeSecrets: true, includeSettings: true, onVersionReads: (reads) => { versionReads = baselineVersionSubresources(host, reads); } }, token).catch(async (err: unknown) => { await authorizeReads(); throw err; }),
    readSecretInventory(host, token),
  ]);
  // Never echo the requested name: a caller that passes the secret value by
  // mistake would otherwise copy it into an error that can be logged.
  const prefix = `Cannot delete that secret on Worker "${host.scriptName}":`;
  // One message for every unverified read. It says nothing about a version, so
  // it needs no version access: requiring access to a version that is missing
  // would lock out later collaborators, since nobody can pass that check.
  const unverified = `${prefix} its live versions, deployment, settings, or secret names could not be verified. Retry once the Worker's state is readable.`;
  if (baseline.latestVersionStatus === "unknown" || baseline.activeDeploymentStatus !== "verified" || baseline.settingsStatus !== "verified" || !baseline.secretNames || !inventory) throw new Error(unverified);
  // Every refusal below, like a read error above, can reveal version state, so
  // authorize its source first.
  await authorizeReads();
  const refusal = await soleDeploymentRefusal(host, baseline, token);
  if (refusal) throw new Error(`${prefix} ${refusal}`);
  // `baseline.secretNames` also covers names that only a version binds, such as
  // Secrets Store references, which the script-level endpoint does not manage.
  if (!inventory.some((s) => s.name === name)) throw new Error(`${prefix} no such secret exists. Call listSecrets to see the secrets it can delete.`);
  // Read last, so a failed history read cannot hide a refusal above.
  const impact = await fetchUploadVersionWindowImpact(host, token).catch((err: unknown) => {
    throw err instanceof CloudflareAuthUnavailableError ? err : new Error(unverified);
  });
  // Only the approval card names displaced versions, so a refusal must not
  // depend on access to them.
  const displaced = displacedVersionSubresources(host, impact);
  if (displaced.length > 0) await authorizeVersions(displaced);
  return { name, baseline, ...impact };
}

/** Built on demand because this module and `worker-script-actions` import each other. */
export function makeSecretActionDefs(): { deleteSecret: ActionDefinition<NormalizedDeleteSecretPayload, WorkerActionHost> } {
  const del = cfPolicyResolver.resolveActionPolicy("worker.secret.delete");
  const deleteOutcome = deleteOperation().executionOutcome!;
  return {
    deleteSecret: {
      kind: del.kind, autoApprovable: del.autoApprovable, delivery: del.delivery, claimBeforeApply: deleteOutcome.claimBeforeApply,
      describe: (payload, host) => {
        const desc = workerDesc("Deletes a secret and immediately deploys a new version at 100% traffic. The value cannot be recovered.", host).inline("Secret name", payload.name);
        const { displacedRollbackVersion: rollback, displacedRetentionVersion: retention } = payload;
        if (rollback) desc.inline("Rollback window", rollback === "unknown" ? "Could not verify the 100-version rollback window; the oldest deployable version may be displaced." : `100-version rollback window is full; version ${rollback} can no longer be rolled back to.`);
        if (retention && retention !== rollback) desc.inline("Version retention", retention === "unknown" ? "Could not verify the 100-version retention window; an older version may become eligible for deletion." : `100-version retention window is full; version ${retention} becomes eligible for deletion.`);
        return { title: sanitizeTitle(`Delete secret "${payload.name}" from Worker "${host.scriptName}"`), ...desc.finish(), implementsRevert: false };
      },
      apply: async (payload, host, ctx) => {
        const bound = requireBoundHost(host);
        await runGuardedWriteWithAuthRetry(bound, async (token, markDispatched) => {
          await verifySecretBaseline(bound, payload, token);
          const client = workerClient(bound, { mode: "write", token, timeoutMs: deleteOutcome.timeoutMs });
          await markDispatched();
          await runCloudflareMutation(() => client.delete("/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}", { path: { secret_name: payload.name }, query: { url_encoded: true } }), { forbiddenMessage: SECRET_FORBIDDEN_MESSAGE, outcomeSpec: deleteOutcome });
        }, { approvedFence: ctx.fence, requireAdmin: true, actionId: ctx.id, actionLabel: "deleteSecret" });
      },
    },
  };
}
