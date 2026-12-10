/**
 * Pure, vendor-agnostic resource URL template rendering/parsing, creation
 * state-machine transitions, idempotency guards (creation fences), create-once
 * receipts, and incremental OAuth scope expansion.
 */

import type {
  ResourceLifecycleState,
  ResourceUrlParamSpec,
  SliceLifecycleSpec,
  SliceMetadataSpec,
} from "./metadata/overlay-policy";

/** Minimal synchronous KV surface (for example `DurableObjectStorage.kv`) used to persist create-once idempotency guards. */
export interface CreationFenceKv {
  get<T = unknown>(key: string): T | undefined;
  put(key: string, value: unknown): void;
}

/** Durable create-once receipt persisted after `applyCreation` creates a resource upstream. */
export interface CreationReceiptRecord<K extends string = string> {
  readonly userObjectId: string;
  readonly accountId: string;
  readonly resourceKind: K;
  readonly resourceId: string;
  readonly authorityId: string;
  readonly creationFence: string;
  readonly createdAt: string;
}

/**
 * Validates and normalizes a single resource URL template parameter in either
 * `"bind"` (existing resource) or `"create"` (stricter naming rules) mode.
 */
export function validateUrlParam(
  paramSpec: ResourceUrlParamSpec,
  rawValue: string,
  mode: "bind" | "create" = "bind",
): string {
  let normalized = rawValue;
  if (paramSpec.normalize === "trim") {
    normalized = normalized.trim();
  } else if (paramSpec.normalize === "lowercase") {
    normalized = rawValue.trim().toLowerCase();
  }

  if (paramSpec.maxLength !== undefined && normalized.length > paramSpec.maxLength) {
    throw new Error(
      `URL param '${paramSpec.name}' exceeds maxLength ${paramSpec.maxLength}`,
    );
  }

  const useCreatable = mode === "create" && paramSpec.creatablePattern !== undefined;
  const pattern = useCreatable ? paramSpec.creatablePattern! : paramSpec.pattern;
  const flags = useCreatable ? (paramSpec.creatableFlags ?? "") : paramSpec.flags;

  const regex = new RegExp(pattern, flags);
  if (!regex.test(normalized)) {
    throw new Error(
      `Invalid URL param '${paramSpec.name}' for mode '${mode}': value does not match pattern /${pattern}/${flags}`,
    );
  }
  return normalized;
}

/** Renders a `{paramName}` or `:paramName` URL path template with validated & URI-encoded parameter values. */
export function renderUrlTemplate(
  template: string,
  paramSpecs: readonly ResourceUrlParamSpec[],
  params: Readonly<Record<string, string>>,
  mode: "bind" | "create" = "bind",
): string {
  const byName = new Map(paramSpecs.map((p) => [p.name, p]));
  return template.replace(/\{([a-zA-Z0-9_]+)\}|:([a-zA-Z0-9_]+)/g, (_m, braceName?: string, colonName?: string) => {
    const paramName = (braceName ?? colonName)!;
    const spec = byName.get(paramName);
    if (!spec) {
      throw new Error(`Unknown URL param '${paramName}' in template '${template}'`);
    }
    const raw = params[paramName];
    if (raw === undefined) {
      throw new Error(`Missing required URL param '${paramName}'`);
    }
    const validated = validateUrlParam(spec, raw, mode);
    return encodeURIComponent(validated);
  });
}

/** Matches a raw URL against an expected origin + `{paramName}` / `:paramName` path template. */
export function matchUrlTemplate(
  origin: string,
  template: string,
  paramSpecs: readonly ResourceUrlParamSpec[],
  rawUrl: string,
  trailingOptionalPath: boolean,
): Record<string, string> | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.origin !== origin) {
    return null;
  }

  const byName = new Map(paramSpecs.map((p) => [p.name, p]));
  const templateSegments = template.split("/").filter(Boolean);
  const actualSegments = parsed.pathname.split("/").filter(Boolean);

  if (trailingOptionalPath) {
    if (actualSegments.length < templateSegments.length) return null;
  } else if (actualSegments.length !== templateSegments.length) {
    return null;
  }

  const result: Record<string, string> = {};
  for (let i = 0; i < templateSegments.length; i++) {
    const tplSeg = templateSegments[i]!;
    const actualSeg = actualSegments[i]!;
    const paramMatch = /^(?:\{([a-zA-Z0-9_]+)\}|:([a-zA-Z0-9_]+))$/.exec(tplSeg);
    if (paramMatch) {
      const paramName = (paramMatch[1] ?? paramMatch[2])!;
      const spec = byName.get(paramName);
      if (!spec) return null;
      let decoded: string;
      try {
        decoded = decodeURIComponent(actualSeg);
      } catch {
        return null;
      }
      try {
        result[paramName] = validateUrlParam(spec, decoded, "bind");
      } catch {
        return null;
      }
    } else if (tplSeg !== actualSeg) {
      return null;
    }
  }
  return result;
}

/** Builds a canonical bound resource URL from a slice's `SliceLifecycleSpec`. */
export function buildResourceUrlFromSpec(
  spec: SliceLifecycleSpec,
  params: Readonly<Record<string, string>>,
): string {
  const path = renderUrlTemplate(spec.urlTemplate, spec.urlParams, params, "bind");
  return `${spec.urlOrigin}${path}`;
}

/** Parses and validates a bound resource URL against a slice's `SliceLifecycleSpec`. */
export function parseResourceUrlFromSpec(
  spec: SliceLifecycleSpec,
  rawUrl: string,
): Record<string, string> | null {
  return matchUrlTemplate(
    spec.urlOrigin,
    spec.urlTemplate,
    spec.urlParams,
    rawUrl,
    spec.trailingOptionalPath ?? false,
  );
}

/** Builds the parent container URL used when minting a pending-creation Gatekeeper. */
export function buildParentCreationUrlFromSpec(
  spec: SliceLifecycleSpec,
  params: Readonly<Record<string, string>>,
): string {
  if (!spec.creation) {
    throw new Error("Slice lifecycle does not declare creation spec");
  }
  const path = renderUrlTemplate(spec.creation.parentUrlTemplate, spec.urlParams, params, "bind");
  return `${spec.urlOrigin}${path}`;
}

/** Parses a parent container URL (primary or accepted alias) for resource creation. */
export function parseParentCreationUrlFromSpec(
  spec: SliceLifecycleSpec,
  rawUrl: string,
): Record<string, string> | null {
  if (!spec.creation) {
    return null;
  }
  const direct = matchUrlTemplate(
    spec.urlOrigin,
    spec.creation.parentUrlTemplate,
    spec.urlParams,
    rawUrl,
    false,
  );
  if (direct) return direct;

  for (const template of spec.creation.acceptedParentUrlTemplates ?? []) {
    const matched = matchUrlTemplate(spec.urlOrigin, template, spec.urlParams, rawUrl, false);
    if (matched) return matched;
  }
  return null;
}

/** Asserts that a lifecycle state transition (`from -> to` via optional trigger) is allowed. */
export function assertLifecycleTransition(
  spec: SliceLifecycleSpec,
  from: ResourceLifecycleState,
  to: ResourceLifecycleState,
  via?: string,
): void {
  const allowed =
    spec.creation?.transitions.some(
      (t) => t.from === from && t.to === to && (via === undefined || t.via === via),
    ) ?? false;
  if (!allowed) {
    throw new Error(
      `Invalid lifecycle transition from '${from}' to '${to}'${via ? ` via '${via}'` : ""}`,
    );
  }
}

/** Formats an idempotency token (creation fence) using the slice's configured prefix and a fresh nonce. */
export function formatCreationFence(spec: SliceLifecycleSpec, nonce: string): string {
  const prefix = spec.creation?.fencePrefix ?? "pending-creation:";
  return `${prefix}${nonce}`;
}

/**
 * Reads or mints-and-persists the durable idempotency guard (creation fence) for a pending-creation
 * Gatekeeper Durable Object so actions queued before `applyCreation` share a
 * stable generation token.
 */
export function getOrCreateCreationFence(
  kv: CreationFenceKv,
  spec: SliceLifecycleSpec,
  generateNonce: () => string,
): string {
  const storageKey = spec.creation?.fenceStorageKey ?? "creationFence";
  const existing = kv.get<string>(storageKey);
  if (existing) return existing;
  const fence = formatCreationFence(spec, generateNonce());
  kv.put(storageKey, fence);
  return fence;
}

/** Returns true when `status` matches the slice's configured creation conflict status (e.g. 409). */
export function isCreationConflictStatus(spec: SliceLifecycleSpec, status: number): boolean {
  return spec.creation?.conflictHttpStatus === status;
}

/** Returns true when `status` matches the slice's configured creation forbidden status (e.g. 403). */
export function isCreationForbiddenStatus(spec: SliceLifecycleSpec, status: number): boolean {
  return spec.creation?.forbiddenHttpStatus === status;
}

/**
 * Validates whether a persisted `CreationReceiptRecord` can be idempotently
 * replayed on retry, rejecting cross-owner, cross-account, or resource-mismatch replays.
 */
export function validateCreationReceiptReplay(
  receipt: CreationReceiptRecord,
  expectedUserObjectId: string,
  expectedAccountId: string,
  expectedResourceId?: string,
):
  | { readonly valid: true }
  | {
      readonly valid: false;
      readonly reason:
        | "cross_owner_replay_rejected"
        | "cross_account_replay_rejected"
        | "resource_mismatch_rejected";
    } {
  if (receipt.userObjectId !== expectedUserObjectId) {
    return { valid: false, reason: "cross_owner_replay_rejected" };
  }
  if (receipt.accountId !== expectedAccountId) {
    return { valid: false, reason: "cross_account_replay_rejected" };
  }
  if (expectedResourceId !== undefined && receipt.resourceId !== expectedResourceId) {
    return { valid: false, reason: "resource_mismatch_rejected" };
  }
  return { valid: true };
}

/** Input parameters for `resolveCreationActionFence`. */
export interface ResolveCreationActionFenceInput {
  readonly currentAuthority: string;
  readonly recordFenceGeneration: string | undefined;
  readonly receipt:
    | Pick<CreationReceiptRecord, "creationFence" | "userObjectId" | "accountId" | "authorityId">
    | undefined;
  readonly userObjectId?: string | undefined;
  readonly accountId?: string | undefined;
}

/**
 * Resolves the authority fence generation used when applying a queued action:
 * actions staged while a resource was `"pending-creation"` carry `receipt.creationFence`
 * and bridge cleanly to the bound resource iff the owner, account, and OAuth
 * authority still match the creation receipt.
 */
export function resolveCreationActionFence(input: ResolveCreationActionFenceInput): string {
  const { currentAuthority, recordFenceGeneration, receipt, userObjectId, accountId } = input;
  if (
    receipt &&
    recordFenceGeneration === receipt.creationFence &&
    receipt.userObjectId === userObjectId &&
    receipt.accountId === accountId &&
    receipt.authorityId === currentAuthority
  ) {
    return receipt.creationFence;
  }
  return currentAuthority;
}

/** Summary of baseline vs incremental OAuth scope grants held for a slice. */
export interface IncrementalGrantEvaluation {
  readonly hasBaseline: boolean;
  readonly hasIncrementalGrant: boolean;
  readonly missingBaselineScopes: readonly string[];
  readonly missingIncrementalScopes: readonly string[];
}

/** Evaluates whether `grantedScopes` satisfies a slice's baseline and incremental OAuth scopes. */
export function evaluateIncrementalGrantStatus(
  spec: SliceLifecycleSpec,
  grantedScopes: readonly string[],
): IncrementalGrantEvaluation {
  const granted = new Set(grantedScopes);
  const missingBaselineScopes = spec.baselineOAuthScopes.filter((s) => !granted.has(s));
  const incrementalScopes = spec.incrementalGrant?.scopes ?? [];
  const missingIncrementalScopes = incrementalScopes.filter((s) => !granted.has(s));
  return {
    hasBaseline: missingBaselineScopes.length === 0,
    hasIncrementalGrant:
      incrementalScopes.length === 0 || missingIncrementalScopes.length === 0,
    missingBaselineScopes,
    missingIncrementalScopes,
  };
}

/** Computes all resource URL patterns (including private incremental grant patterns) unlocked by `grantedScopes`. */
export function computeGrantedResourcePatterns(
  slices: Readonly<Record<string, SliceMetadataSpec>>,
  grantedScopes: readonly string[],
): string[] {
  const patterns = new Set<string>();
  for (const slice of Object.values(slices)) {
    const lifecycle = slice.lifecycle;
    if (!lifecycle) continue;
    const status = evaluateIncrementalGrantStatus(lifecycle, grantedScopes);
    if (status.hasBaseline) {
      patterns.add(
        lifecycle.urlPattern ??
          (lifecycle.urlTemplate.startsWith("http")
            ? lifecycle.urlTemplate
            : `${lifecycle.urlOrigin}${lifecycle.urlTemplate}`),
      );
    }
    if (lifecycle.incrementalGrant && status.hasIncrementalGrant) {
      patterns.add(lifecycle.incrementalGrant.grantPattern);
    }
  }
  return [...patterns];
}

/** Options controlling `computeOAuthScopesForResourcePatterns`. */
export interface ComputeOAuthScopesOptions {
  readonly includePrivateGrants?: boolean;
  readonly onlySliceIds?: readonly string[];
}

/** Computes the minimal union of OAuth scopes required for a set of resource URL patterns. */
export function computeOAuthScopesForResourcePatterns(
  slices: Readonly<Record<string, SliceMetadataSpec>>,
  resourceUrlPatterns: readonly string[],
  options?: ComputeOAuthScopesOptions,
): string[] {
  const requested = new Set(resourceUrlPatterns);
  const scopes = new Set<string>();
  const includePrivateGrants = options?.includePrivateGrants ?? false;
  const onlySliceIds = options?.onlySliceIds ? new Set(options.onlySliceIds) : null;

  for (const [sliceId, slice] of Object.entries(slices)) {
    if (onlySliceIds && !onlySliceIds.has(sliceId)) continue;
    const lifecycle = slice.lifecycle;
    if (!lifecycle) continue;
    const urlPattern =
      lifecycle.urlPattern ??
      (lifecycle.urlTemplate.startsWith("http")
        ? lifecycle.urlTemplate
        : `${lifecycle.urlOrigin}${lifecycle.urlTemplate}`);
    if (requested.has(urlPattern)) {
      for (const scope of lifecycle.baselineOAuthScopes) {
        scopes.add(scope);
      }
    }
    if (
      includePrivateGrants &&
      lifecycle.incrementalGrant &&
      requested.has(lifecycle.incrementalGrant.grantPattern)
    ) {
      for (const scope of lifecycle.incrementalGrant.scopes) {
        scopes.add(scope);
      }
    }
  }

  return [...scopes];
}
