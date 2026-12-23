/**
 * Strict subresource ID parser and per-resource observer access prober for
 * Cloudflare Gatekeeper Durable Objects.
 */

import { GLOBAL_SUBRESOURCE_ID, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import { createCloudflareClient, MAX_VERSION_MODULES_RESPONSE_BYTES, type AccessTokenOptions } from "./cloudflare-client.js";
import { CloudflareUpstreamError } from "./metadata/remediation.js";
import { WORKER_READ_ONLY_SLICE } from "./resources.js";
import { obsContext } from "./observability.js";
import { cfApiFetchRawBytes, createVersionModulesCompactOptions, parseVersionModulesContent, parseWorkerScriptContent } from "./platform-api.js";
import { VENDOR_ID } from "./vendor.js";

const logger = obsContext.createLogger({ component: "gatekeeper.cloudflare.observer_probe", vendorId: VENDOR_ID });
const CANONICAL_ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/;
const PROBE_VERSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WORKER_VERSION_PATH = "/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}";
const WORKER_CONTENT_READ_OAUTH_SCOPES: ReadonlySet<string> = new Set(["workers-scripts.content_read", "workers-scripts.read", "workers-scripts.write", "workers-scripts.edit", "workers-scripts.admin"]);

export type ParsedCloudflareProbeTarget =
  | { readonly kind: "account"; readonly accountId: string }
  | { readonly kind: "worker"; readonly accountId: string; readonly workerId: string }
  | { readonly kind: "worker-version"; readonly accountId: string; readonly workerId: string; readonly versionId?: string }
  | { readonly kind: "worker-versions"; readonly accountId: string; readonly workerId: string }
  | { readonly kind: "worker-content"; readonly accountId: string; readonly workerId: string; readonly versionId?: string }
  | { readonly kind: "worker-legacy-version"; readonly accountId: string; readonly workerId: string; readonly versionId: string; readonly exact?: true }
  | { readonly kind: "worker-legacy-version-content"; readonly accountId: string; readonly workerId: string; readonly versionId: string; readonly exact?: true }
  | { readonly kind: "worker-legacy-content"; readonly accountId: string; readonly workerId: string };

const nonEmpty = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

/**
 * Verifies a Worker version payload returned readable module source using the exact same
 * parser as the Worker script session. Returns `false` for metadata-only replies (no `modules`
 * field), and throws (treated as an indeterminate probe error, never cached) on malformed or
 * undecodable module bundles.
 */
function verifyVersionModulesReadable(
  scriptName: string, versionId: string, result: { readonly main_module?: unknown; readonly modules?: unknown }, omittedPrefix?: string,
): boolean {
  if (result.modules === undefined) return false;
  parseVersionModulesContent({
    scriptName, versionId, ...(typeof result.main_module === "string" ? { mainModule: result.main_module } : {}),
    modules: result.modules as readonly unknown[], ...(omittedPrefix ? { omittedPrefix } : {}),
  });
  return true;
}

/** Returns true when `target` authorizes reading Worker source code bytes rather than metadata alone. */
export function isWorkerContentProbeTarget(target: ParsedCloudflareProbeTarget): boolean {
  return target.kind === "worker-content" || target.kind === "worker-legacy-version-content" || target.kind === "worker-legacy-content";
}

/** Strict parser for Cloudflare subresource IDs accepted by `probeCloudflareSubresourceAccess`. */
export function parseCloudflareProbeTarget(subresourceId: string): ParsedCloudflareProbeTarget | null {
  if (subresourceId === GLOBAL_SUBRESOURCE_ID) return null;
  let parsed: ReturnType<typeof parseSubresourceId>;
  try {
    parsed = parseSubresourceId(subresourceId);
  } catch {
    return null;
  }
  if (parsed.namespace !== undefined) return null;
  const [first, second, third, ...rest] = parsed.fragments;
  if (rest.length > 0 || !first || first.name !== "account" || !CANONICAL_ACCOUNT_ID_PATTERN.test(first.id)) return null;
  if (!second) return { kind: "account", accountId: first.id };
  if (!second.id) return null;
  if (third) {
    if ((third.name !== "version" && third.name !== "legacy-version" && third.name !== "legacy-version-exact") || !PROBE_VERSION_UUID_RE.test(third.id)) return null;
    if (third.name === "version") return second.name === "worker" || second.name === "worker-content" ? { kind: second.name === "worker" ? "worker-version" : "worker-content", accountId: first.id, workerId: second.id, versionId: third.id.toLowerCase() } : null;
    return second.name === "worker" || second.name === "worker-content" ? { kind: second.name === "worker" ? "worker-legacy-version" : "worker-legacy-version-content", accountId: first.id, workerId: second.id, versionId: third.id.toLowerCase(), ...(third.name === "legacy-version-exact" ? { exact: true as const } : {}) } : null;
  }
  switch (second.name) {
    case "worker": case "worker-version": case "worker-versions": case "worker-content": case "worker-legacy-content":
      return { kind: second.name, accountId: first.id, workerId: second.id };
    default: return null;
  }
}

class ProbeTokenRotatedError extends Error {
  constructor() { super("Cloudflare observer probe token rotated mid-probe."); this.name = "ProbeTokenRotatedError"; }
}

/** Returns whether the granted Cloudflare OAuth scopes authorize reading Worker script source content. */
export function hasWorkerContentReadOAuthScope(scopes: readonly string[] | undefined): boolean {
  return Boolean(scopes?.some((scope) => WORKER_CONTENT_READ_OAUTH_SCOPES.has(scope)));
}

/** Options for `probeCloudflareSubresourceAccess`. */
export interface ProbeCloudflareSubresourceAccessOptions {
  readonly getGrantGeneration?: () => number;
  readonly grantedScopes?: readonly string[];
  readonly getGrantedScopes?: () => readonly string[] | undefined;
}

/** Thrown when the Cloudflare grant changes while an observer probe is in flight. */
export class CloudflareGrantChangedError extends Error {
  constructor() { super("Cloudflare connection was reconnected while its access was being checked."); this.name = "CloudflareGrantChangedError"; }
}

function probeRouteForTarget(target: ParsedCloudflareProbeTarget): string {
  switch (target.kind) {
    case "account": return "/accounts/{account_id}";
    case "worker": return "/accounts/{account_id}/workers/workers/{worker_id}";
    case "worker-versions": return "/accounts/{account_id}/workers/workers/{worker_id}/versions";
    case "worker-legacy-version":
    case "worker-legacy-version-content":
      return "/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}";
    case "worker-legacy-content": return "/accounts/{account_id}/workers/scripts/{script_name}";
    default: return WORKER_VERSION_PATH;
  }
}

/**
 * Probes whether a collaborator's token can read a canonical Cloudflare subresource,
 * pinning a single access token across multi-step probes and failing closed on
 * indeterminate errors or grant changes.
 */
export async function probeCloudflareSubresourceAccess(
  token: string,
  subresourceId: string,
  options?: Partial<ProbeCloudflareSubresourceAccessOptions>,
): Promise<boolean>;
export async function probeCloudflareSubresourceAccess(
  tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string | null>),
  subresourceId: string,
  options: ProbeCloudflareSubresourceAccessOptions,
): Promise<boolean>;
export async function probeCloudflareSubresourceAccess(
  tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string | null>),
  subresourceId: string,
  options?: Partial<ProbeCloudflareSubresourceAccessOptions>,
): Promise<boolean> {
  const getGrantGen = options?.getGrantGeneration;
  if (typeof tokenOrGetter === "function" && typeof getGrantGen !== "function") {
    throw new TypeError("probeCloudflareSubresourceAccess requires options.getGrantGeneration when given a refreshable token getter.");
  }
  const target = parseCloudflareProbeTarget(subresourceId);
  if (!target) return false;
  const requiresContentScope = isWorkerContentProbeTarget(target);
  if (requiresContentScope && typeof tokenOrGetter === "function" && typeof options?.getGrantedScopes !== "function") {
    throw new TypeError("probeCloudflareSubresourceAccess requires options.getGrantedScopes for worker-content probes when given a refreshable token getter.");
  }
  const initialGen = getGrantGen?.();
  const assertSameGrant = (): void => { if (getGrantGen && getGrantGen() !== initialGen) throw new CloudflareGrantChangedError(); };
  const hasRequiredContentScope = (): boolean =>
    !requiresContentScope ||
    hasWorkerContentReadOAuthScope(typeof options?.getGrantedScopes === "function" ? options.getGrantedScopes() : options?.grantedScopes);
  const probeRoute = probeRouteForTarget(target);
  const sliceScope = target.kind !== "account" ? { slice: WORKER_READ_ONLY_SLICE, boundValues: { account_id: target.accountId } } : undefined;
  const isExplicitNotFound = (err: unknown): boolean => err instanceof CloudflareUpstreamError && !err.classification.observerIndeterminate && err.classification.kind === "resource_not_found" && err.explicitEnvelopeFailure;

  const runProbeWithToken = async (attemptTokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>)): Promise<boolean> => {
    const client = createCloudflareClient(attemptTokenOrGetter, sliceScope, { suppressNotFoundWarn: true });
    if (target.kind === "account") {
      const resp = await client.get("/accounts/{account_id}", { path: { account_id: target.accountId } });
      assertSameGrant();
      const verifiedId = nonEmpty(resp.data.result?.id)?.toLowerCase();
      if (!verifiedId) throw new Error("Indeterminate Cloudflare account probe response: missing account id");
      return verifiedId === target.accountId;
    }

    const fetchPinnedWorker = async (): Promise<{ id: string; name?: string }> => {
      const resp = await client.get("/accounts/{account_id}/workers/workers/{worker_id}", { path: { account_id: target.accountId, worker_id: target.workerId } });
      assertSameGrant();
      const id = nonEmpty(resp.data.result?.id);
      if (!id) throw new Error("Indeterminate Cloudflare worker probe response: missing worker id");
      return { id, name: nonEmpty(resp.data.result?.name) };
    };

      const worker = await fetchPinnedWorker();
      if (worker.id !== target.workerId) return false;
      if (target.kind === "worker") return true;
      if (target.kind === "worker-versions") {
        const listResp = await client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions", { path: { account_id: target.accountId, worker_id: target.workerId }, query: { page: 1, per_page: 1 } });
        assertSameGrant();
        if (!Array.isArray(listResp.data.result)) throw new Error(`Indeterminate Cloudflare ${target.kind} probe response: expected versions array`);
        return true;
      }
    if (requiresContentScope && !hasRequiredContentScope()) return false;
    const compactBase64 = requiresContentScope ? createVersionModulesCompactOptions() : undefined;
    const verClient = requiresContentScope ? createCloudflareClient(attemptTokenOrGetter, sliceScope, { suppressNotFoundWarn: true, maxResponseBytes: MAX_VERSION_MODULES_RESPONSE_BYTES, ...(compactBase64 ? { compactBase64 } : {}) }) : client;

    if (target.kind === "worker-legacy-version" || target.kind === "worker-legacy-version-content" || target.kind === "worker-legacy-content") {
      if (!worker.name) throw new Error(`Indeterminate Cloudflare ${target.kind} probe response: missing Worker name`);
      const scriptName = worker.name;
      if (target.kind !== "worker-legacy-content") {
        const probeLegacyVersion = async (versionId: string): Promise<"ok" | "not_found" | "denied"> => {
          try {
            const resp = await verClient.get("/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}", { path: { account_id: target.accountId, script_name: scriptName, version_id: versionId } });
            assertSameGrant();
            const result = resp.data.result as { readonly id?: unknown; readonly main_module?: unknown; readonly modules?: unknown } | undefined;
            if (!result || typeof result !== "object") throw new Error(`Indeterminate Cloudflare ${target.kind} probe response: missing result`);
            if (result.id !== undefined && result.id !== null && (typeof result.id !== "string" || result.id.trim().toLowerCase() !== versionId)) return "denied";
            if (requiresContentScope && (!verifyVersionModulesReadable(scriptName, versionId, result, compactBase64?.omittedPrefix) || !hasRequiredContentScope())) return "denied";
            return "ok";
          } catch (err) {
            if (err instanceof CloudflareGrantChangedError) throw err;
            assertSameGrant();
            if (isExplicitNotFound(err)) return "not_found";
            throw err;
          }
        };
        let outcome = await probeLegacyVersion(target.versionId);
        if (outcome === "not_found" && !target.exact) {
          const listResp = await client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions", { path: { account_id: target.accountId, script_name: scriptName }, query: { page: 1, per_page: 20 } });
          assertSameGrant();
          const items = listResp.data.result?.items;
          if (!Array.isArray(items)) throw new Error(`Indeterminate Cloudflare ${target.kind} probe response: missing versions list`);
          const liveVersionId = items.map((item) => (item && typeof item === "object" && typeof item.id === "string" ? item.id.trim().toLowerCase() : "")).find((id) => PROBE_VERSION_UUID_RE.test(id) && id !== target.versionId);
          if (!liveVersionId) return false;
          outcome = await probeLegacyVersion(liveVersionId);
        }
        if (outcome !== "ok") return false;
      } else {
        const rawGetter = typeof attemptTokenOrGetter === "function" ? attemptTokenOrGetter : () => Promise.resolve(attemptTokenOrGetter);
          const raw = await cfApiFetchRawBytes(rawGetter, "GET", `/accounts/${encodeURIComponent(target.accountId)}/workers/scripts/${encodeURIComponent(scriptName)}`, { slice: WORKER_READ_ONLY_SLICE, boundValues: { account_id: target.accountId, script_name: scriptName }, allowNotFound: true });
        assertSameGrant();
        if (!raw) return false;
        await parseWorkerScriptContent(scriptName, raw.contentType, raw.bytes, raw.status);
        if (!hasRequiredContentScope()) return false;
      }
      const after = await fetchPinnedWorker();
      return after.id === target.workerId && after.name === scriptName;
    }

    const probeModernVersion = async (versionId: string, expectedVersionId?: string): Promise<"ok" | "not_found" | "denied"> => {
      try {
        const verResp = await verClient.get(WORKER_VERSION_PATH, { path: { account_id: target.accountId, worker_id: target.workerId, version_id: versionId }, ...(requiresContentScope ? { query: { include: "modules" } } : {}) });
        assertSameGrant();
        const verResult = verResp.data.result as { readonly id?: unknown; readonly main_module?: unknown; readonly modules?: unknown } | undefined;
        const verId = nonEmpty(verResult?.id);
        if (!verResult || !verId) throw new Error(`Indeterminate Cloudflare ${target.kind} probe response: missing version id`);
        if (expectedVersionId !== undefined && verId.toLowerCase() !== expectedVersionId) return "denied";
        if (requiresContentScope && !verifyVersionModulesReadable(worker.name ?? target.workerId, verId, verResult, compactBase64?.omittedPrefix)) return "denied";
        return !requiresContentScope || hasRequiredContentScope() ? "ok" : "denied";
      } catch (err) {
        if (err instanceof CloudflareGrantChangedError) throw err;
        assertSameGrant();
        if (isExplicitNotFound(err)) return "not_found";
        throw err;
      }
    };
    if (target.versionId !== undefined) return (await probeModernVersion(target.versionId, target.versionId)) === "ok";

    const latestOutcome = await probeModernVersion("latest");
    if (latestOutcome !== "not_found" || requiresContentScope) return latestOutcome === "ok";
    const listResp = await verClient.get("/accounts/{account_id}/workers/workers/{worker_id}/versions", { path: { account_id: target.accountId, worker_id: target.workerId }, query: { page: 1, per_page: 1 } });
    assertSameGrant();
    if (!Array.isArray(listResp.data.result)) throw new Error(`Indeterminate Cloudflare ${target.kind} probe response: expected versions array`);
    if (listResp.data.result.length === 0) return false;
    const firstId = nonEmpty((listResp.data.result[0] as { readonly id?: unknown } | undefined)?.id);
    if (!firstId) throw new Error(`Indeterminate Cloudflare ${target.kind} probe response: missing version id`);
    return (await probeModernVersion(firstId, firstId.toLowerCase())) === "ok";
  };

  const classifyProbeError = (err: unknown): boolean => {
    if (err instanceof CloudflareGrantChangedError) throw err;
    assertSameGrant();
    if (err instanceof CloudflareUpstreamError) {
      const { kind, observerIndeterminate } = err.classification;
      if (!observerIndeterminate && (kind === "missing_permission" || (kind === "resource_not_found" && err.explicitEnvelopeFailure))) return false;
      logger.warn("Indeterminate Cloudflare collaborator probe error", {
        event: "cloudflare.observer_probe.indeterminate",
        path: err.path ?? probeRoute,
        ...err.toSafeTelemetry(),
      });
    }
    throw new Error(`Indeterminate Cloudflare observer probe error (${target.kind} ${probeRoute})`, { cause: err });
  };

  if (typeof tokenOrGetter === "string") {
    if (!hasRequiredContentScope()) return false;
    try { return await runProbeWithToken(tokenOrGetter); } catch (err) { return classifyProbeError(err); }
  }

  let refreshedOn401 = false;
  let restartedForConcurrentRotation = false;
  if (!hasRequiredContentScope()) return false;
  let activeToken = await tokenOrGetter({ forceRefresh: false });
  assertSameGrant();
  if (!activeToken) return false;
  for (let attempt = 0; attempt < 3; attempt++) {
    assertSameGrant();
    if (!hasRequiredContentScope()) return false;
    let rotatedOn401 = false;
    let nextTokenAfter401: string | null = null;
    const attemptTokenOrGetter = async (opts?: AccessTokenOptions): Promise<string> => {
      assertSameGrant();
      if (!opts?.forceRefresh) return activeToken!;
      if (refreshedOn401) throw new Error("Cloudflare observer probe exhausted 401 refresh retry.");
      const refreshed = await tokenOrGetter(opts);
      assertSameGrant();
      rotatedOn401 = true;
      nextTokenAfter401 = refreshed;
      throw new ProbeTokenRotatedError();
    };
    let verdict: boolean;
    try {
      verdict = await runProbeWithToken(attemptTokenOrGetter);
    } catch (err) {
      if (err instanceof CloudflareGrantChangedError) throw err;
      assertSameGrant();
      if (rotatedOn401 || err instanceof ProbeTokenRotatedError) {
        if (!nextTokenAfter401) return false;
        refreshedOn401 = true;
        activeToken = nextTokenAfter401;
        continue;
      }
      verdict = classifyProbeError(err);
    }
    assertSameGrant();
    const postToken = await tokenOrGetter({ forceRefresh: false });
    assertSameGrant();
    if (!postToken) return false;
    if (postToken !== activeToken) {
      if (!restartedForConcurrentRotation) {
        restartedForConcurrentRotation = true;
        activeToken = postToken;
        continue;
      }
      throw new Error(`Cloudflare credentials changed while checking subresource access (${target.kind} ${probeRoute}).`);
    }
    return verdict && hasRequiredContentScope();
  }
  throw new Error(`Cloudflare credentials changed while checking subresource access (${target.kind} ${probeRoute}).`);
}
