/**
 * Cloudflare Worker live-snapshot model, 7 Worker mutation diff/patch rules, and
 * guarded Worker snapshot canonicalization built on `./state-diff-core.js`.
 */

import {
  PROVISIONAL_VERSION_PREFIX,
  areJsonValuesEqual,
  canonicalizeJsonValue,
  computeCanonicalSnapshotDigest,
  createProvisionalVersionId,
  extractLiveFullReplaceSettings,
  formatVersionRefForDiff,
  isProvisionalVersionId,
  projectAndDiffFullReplaceSettings,
  summarizeStateDiffEntries,
  type FullReplaceProjectionSpec,
  type ProjectedFullReplaceSettings,
  type StateDiffEntry as KitStateDiffEntry,
  type StateDiffOp,
  type TraceStateDiff as KitTraceStateDiff,
} from "./state-diff-core.js";
import { CF_OPERATIONS } from "./metadata/generated/cf-catalog.js";

export {
  PROVISIONAL_VERSION_PREFIX,
  areJsonValuesEqual,
  canonicalizeJsonValue,
  createProvisionalVersionId,
  extractLiveFullReplaceSettings,
  formatVersionRefForDiff,
  isProvisionalVersionId,
  projectAndDiffFullReplaceSettings,
  type FullReplaceProjectionSpec,
  type ProjectedFullReplaceSettings,
  type StateDiffOp,
};

/**
 * Compiled OpenAPI schema intersection (`GET /settings` & `POST /versions`)
 * emitted by `forge-compiler.ts` into `cf-catalog.ts` -- zero hand-maintained field lists.
 */
export const WORKER_UPLOAD_FULL_REPLACE_SPEC: FullReplaceProjectionSpec = (() => {
  const spec =
    CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]
      ?.stateMapping?.fullReplaceProjection;
  if (!spec) {
    throw new Error(
      "Compiled catalog is missing fullReplaceProjection on POST /accounts/{account_id}/workers/scripts/{script_name}/versions",
    );
  }
  return spec;
})();
export interface WorkerBindingSnapshot {
  readonly name: string;
  readonly type: string;
}

export interface WorkerDeploymentSplitSnapshot {
  readonly versionId: string;
  readonly percentage: number;
}

export interface WorkerSubdomainSnapshot {
  readonly enabled: boolean;
  readonly previewsEnabled?: boolean;
  /** True when prior subdomain state was unestablished and a staged setSubdomain omitted previewsEnabled. */
  readonly previewsEnabledIndeterminate?: boolean;
  readonly url?: string;
  readonly previewUrlSuffix?: string;
}

/**
 * Resolves effective Version URL (`previews_enabled`) status from a subdomain snapshot.
 * Cloudflare defaults an unset `previews_enabled` flag to match `enabled` (`workers.dev`),
 * while an absent or indeterminate snapshot returns `null`.
 */
export function resolveEffectivePreviewsEnabled(
  subdomain: WorkerSubdomainSnapshot | null | undefined,
): boolean | null {
  if (!subdomain || subdomain.previewsEnabledIndeterminate) return null;
  if (typeof subdomain.previewsEnabled === "boolean") return subdomain.previewsEnabled;
  return subdomain.enabled;
}

export interface WorkerStagedVersionSnapshot {
  readonly versionId: string;
  readonly number?: number;
  readonly bindings: readonly WorkerBindingSnapshot[];
  readonly secrets?: readonly string[];
  readonly compatibilityDate?: string;
  readonly compatibilityFlags?: readonly string[];
  readonly usageModel?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly unmodeledLiveFields?: Readonly<Record<string, unknown>>;
  readonly mainModule?: string;
  readonly modules?: readonly string[];
  readonly message?: string;
  readonly tag?: string;
  readonly alias?: string;
}

export interface WorkerStagedDeploymentSnapshot {
  readonly id: string;
  readonly source: string;
  readonly message?: string;
  readonly versions: readonly WorkerDeploymentSplitSnapshot[];
}

export interface WorkerLiveSnapshot {
  readonly accountId: string;
  readonly scriptName: string;
  readonly workerId?: string;
  readonly resourceId: string;
  readonly bindings: readonly WorkerBindingSnapshot[];
  readonly secrets: readonly string[];
  readonly compatibilityDate?: string;
  readonly compatibilityFlags?: readonly string[];
  readonly usageModel?: string;
  readonly liveSettings?: Readonly<Record<string, unknown>>;
  readonly unmodeledLiveFields?: Readonly<Record<string, unknown>>;
  readonly modules?: readonly string[];
  readonly activeDeploymentId?: string;
  readonly activeDeployment?: readonly WorkerDeploymentSplitSnapshot[];
  readonly latestVersionId?: string | null;
  readonly latestStagedVersionId?: string;
  /** Latest applied version's recorded settings/bindings when resolved by this gatekeeper. */
  readonly latestResolvedVersion?: WorkerStagedVersionSnapshot;
  readonly subdomain?: WorkerSubdomainSnapshot;
  readonly versionCount?: number;
  readonly stagedVersions?: Readonly<Record<string, WorkerStagedVersionSnapshot>>;
  readonly stagedDeployments?: readonly WorkerStagedDeploymentSnapshot[];
  readonly deleted?: boolean;
}

/**
 * Selects the representative highest-percentage deployment split.
 * Shared between staging (`deployVersion`) and simulation (`applyMutationPatchToSnapshot`)
 * so both project the same split's version configuration.
 */
export function selectPrimaryDeploymentSplit<T extends { readonly percentage: number }>(
  versions: readonly T[],
): T | undefined {
  let primary = versions[0];
  for (const split of versions) {
    if (primary && split.percentage > primary.percentage) {
      primary = split;
    }
  }
  return primary;
}

/** Returns true for Cloudflare Worker secret binding types (`secret_text` and `secret_key`). */
export function isSecretBindingType(type: string): boolean {
  return type === "secret_text" || type === "secret_key";
}

/**
 * Resolves the inheritance base for `uploadVersion`: Cloudflare's POST `/versions`
 * inherits bindings (`keep_bindings`) and runtime defaults from the previous version
 * (`latestVersionId`), rather than the active deployment, so chained uploads inherit
 * from the latest staged version when one exists.
 */
export function resolveUploadInheritanceBase(snapshot: WorkerLiveSnapshot): WorkerLiveSnapshot {
  const prevId = snapshot.latestStagedVersionId;
  const prev = prevId ? snapshot.stagedVersions?.[prevId] : snapshot.latestResolvedVersion;
  if (!prev) return snapshot;
  return {
    ...snapshot,
    bindings: prev.bindings,
    secrets:
      prev.secrets ?? prev.bindings.filter((b) => isSecretBindingType(b.type)).map((b) => b.name),
    compatibilityDate: prev.compatibilityDate,
    compatibilityFlags: prev.compatibilityFlags,
    usageModel: prev.usageModel,
    liveSettings: prev.settings,
    unmodeledLiveFields: prev.unmodeledLiveFields ?? snapshot.unmodeledLiveFields,
    ...(prev.modules ? { modules: prev.modules } : {}),
  };
}

export type StateDiffEntityKind =
  | "binding"
  | "secret"
  | "module"
  | "runtime"
  | "deployment"
  | "resource";
export type StateDiffEntry = KitStateDiffEntry<StateDiffEntityKind>;
export type TraceStateDiff = KitTraceStateDiff<StateDiffEntityKind>;
export type WorkerMutationDiffPatch =
  | {
      readonly kind: "uploadVersion";
      readonly keepBindings: boolean;
      readonly bindings?: readonly WorkerBindingSnapshot[];
      readonly compatibilityDate?: string;
      readonly compatibilityFlags?: readonly string[];
      readonly usageModel?: string;
      readonly settings?: Readonly<Record<string, unknown>>;
      readonly mainModule?: string;
      readonly modules?: readonly string[];
      readonly provisionalVersionId?: string;
      readonly stagedVersionProjection?: WorkerStagedVersionSnapshot;
      readonly message?: string;
      readonly tag?: string;
      readonly alias?: string;
    }
  | {
      readonly kind: "deployVersion";
      readonly versions: readonly WorkerDeploymentSplitSnapshot[];
      readonly message?: string;
      readonly targetVersionConfig?: WorkerStagedVersionSnapshot;
    }
  | {
      readonly kind: "rollbackDeployment";
      readonly versionId: string;
      readonly message?: string;
      readonly targetVersionConfig?: WorkerStagedVersionSnapshot;
    }
  | {
      readonly kind: "setSubdomain";
      readonly enabled: boolean;
      readonly previewsEnabled?: boolean;
    }
  | {
      readonly kind: "putSecret";
      readonly name: string;
      readonly provisionalDeploymentId?: string;
    }
  | {
      readonly kind: "deleteSecret";
      readonly name: string;
      readonly provisionalDeploymentId?: string;
    }
  | {
      readonly kind: "deleteScript";
    }
  | {
      readonly kind: "createWorker";
      readonly scriptName: string;
    };

const LEGACY_TOP_LEVEL_SETTING_KEYS = new Set([
  "compatibility_date",
  "compatibility_flags",
  "usage_model",
]);

/**
 * Reconstructs the full normalized `liveSettings` map from a `WorkerLiveSnapshot`,
 * merging any explicit `snapshot.liveSettings` with top-level compatibility/usage fields.
 */
export function buildSnapshotLiveSettings(snapshot: WorkerLiveSnapshot): Record<string, unknown> {
  const base: Record<string, unknown> = { ...snapshot.liveSettings };
  if (snapshot.compatibilityDate !== undefined && base.compatibility_date === undefined) {
    base.compatibility_date = snapshot.compatibilityDate;
  }
  if (snapshot.compatibilityFlags !== undefined && base.compatibility_flags === undefined) {
    base.compatibility_flags = [...snapshot.compatibilityFlags];
  }
  if (snapshot.usageModel !== undefined && base.usage_model === undefined) {
    base.usage_model = snapshot.usageModel;
  }
  return base;
}

/**
 * Extracts any OpenAPI-writable settings in `liveSettings` beyond the three
 * legacy top-level fields (`compatibility_date`, `compatibility_flags`, `usage_model`).
 */
export function extractExtraRuntimeSettings(
  liveSettings: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!liveSettings) return out;
  for (const key of Object.keys(liveSettings).toSorted()) {
    if (LEGACY_TOP_LEVEL_SETTING_KEYS.has(key)) continue;
    const val = liveSettings[key];
    if (val !== undefined) {
      out[key] = canonicalizeJsonValue(val);
    }
  }
  return out;
}

/**
 * Projects auto-carried live Worker settings + caller overrides against the
 * compiled OpenAPI `WORKER_UPLOAD_FULL_REPLACE_SPEC` and computes generic
 * `terraform plan`-style diff entries.
 */
export function projectWorkerUploadSettings(
  before: WorkerLiveSnapshot,
  patch: Extract<WorkerMutationDiffPatch, { kind: "uploadVersion" }>,
): ProjectedFullReplaceSettings<StateDiffEntityKind> {
  const inheritanceBase = resolveUploadInheritanceBase(before);
  const callerOverrides: Record<string, unknown> = { ...patch.settings };
  if (patch.compatibilityDate !== undefined) {
    callerOverrides.compatibility_date = patch.compatibilityDate;
  }
  if (patch.compatibilityFlags !== undefined) {
    callerOverrides.compatibility_flags = [...patch.compatibilityFlags];
  }
  if (patch.usageModel !== undefined) {
    callerOverrides.usage_model = patch.usageModel;
  }
  const projectedFromInheritance = projectAndDiffFullReplaceSettings({
    spec: WORKER_UPLOAD_FULL_REPLACE_SPEC,
    kind: "runtime",
    liveSettings: buildSnapshotLiveSettings(inheritanceBase),
    unmodeledLiveFields: inheritanceBase.unmodeledLiveFields,
    callerOverrides,
  });
  if (inheritanceBase === before) {
    return projectedFromInheritance;
  }
  const liveSettings = buildSnapshotLiveSettings(before);
  const effectiveOverrides: Record<string, unknown> = {};
  for (const key of Object.keys(liveSettings)) {
    if (!(key in projectedFromInheritance.outgoingSettings)) {
      effectiveOverrides[key] = null;
    }
  }
  for (const [key, value] of Object.entries(projectedFromInheritance.outgoingSettings)) {
    effectiveOverrides[key] = value;
  }
  const diffVsLive = projectAndDiffFullReplaceSettings({
    spec: WORKER_UPLOAD_FULL_REPLACE_SPEC,
    kind: "runtime",
    liveSettings,
    unmodeledLiveFields: before.unmodeledLiveFields,
    callerOverrides: effectiveOverrides,
  });
  const liveChangedKeys = new Set(diffVsLive.changes.map((c) => c.key));
  const changes = [
    ...diffVsLive.changes,
    ...projectedFromInheritance.changes.filter((c) => !liveChangedKeys.has(c.key)),
  ];
  return {
    changes,
    outgoingSettings: projectedFromInheritance.outgoingSettings,
  };
}
/**
 * Computes an exact structural before -> after diff between a fetched live
 *
 * In particular, `uploadVersion({ keepBindings: false })` expands every
 * inherited binding and secret present in `liveSnapshot` into concrete
 * `- <NAME> (<type>)` removals rather than leaving raw request flags opaque.
 */
export function computeWorkerStateDiff(
  before: WorkerLiveSnapshot,
  patch: WorkerMutationDiffPatch,
): TraceStateDiff {
  const changes: StateDiffEntry[] = [];
  let omitsInheritedBindings = false;

  if (patch.kind === "uploadVersion") {
    const inheritanceBase = resolveUploadInheritanceBase(before);
    const liveBindings = new Map<string, string>();
    for (const b of before.bindings) liveBindings.set(b.name, b.type);
    const liveSecrets = new Set(before.secrets);
    for (const s of liveSecrets) {
      if (!liveBindings.has(s)) liveBindings.set(s, "secret_text");
    }
    const inheritedBindings = new Map<string, string>();
    for (const b of inheritanceBase.bindings) inheritedBindings.set(b.name, b.type);
    const inheritedSecrets = new Set(inheritanceBase.secrets);
    for (const s of inheritedSecrets) {
      if (!inheritedBindings.has(s)) inheritedBindings.set(s, "secret_text");
    }
    const declaredBindings = new Map<string, string>();
    for (const b of patch.bindings ?? []) declaredBindings.set(b.name, b.type);
    const outgoingBindings = new Map<string, string>();
    if (patch.keepBindings) {
      for (const [name, type] of inheritedBindings.entries()) outgoingBindings.set(name, type);
    } else {
      omitsInheritedBindings = true;
    }
    for (const [name, type] of declaredBindings.entries()) outgoingBindings.set(name, type);

    // Diff effective outgoing bindings against live deployment bindings/secrets so inherited
    // removals, additions, or type changes from an undeployed predecessor are always surfaced.
    const reportedRemoved = new Set<string>();
    for (const [name, liveType] of liveBindings.entries()) {
      const outType = outgoingBindings.get(name);
      if (outType === undefined) {
        reportedRemoved.add(name);
        const isSecret = isSecretBindingType(liveType) || liveSecrets.has(name);
        changes.push({
          op: "remove",
          kind: isSecret ? "secret" : "binding",
          key: name,
          label: `- ${name} (${liveType})`,
          destructive: true,
          before: { name, type: liveType },
        });
      } else if (outType !== liveType) {
        const isSecret =
          isSecretBindingType(liveType) ||
          isSecretBindingType(outType) ||
          liveSecrets.has(name);
        changes.push({
          op: "modify",
          kind: isSecret ? "secret" : "binding",
          key: name,
          label: `~ ${name} (${liveType} -> ${outType})`,
          destructive: true,
          before: { name, type: liveType },
          after: { name, type: outType },
        });
      } else if (declaredBindings.has(name)) {
        const isSecret = isSecretBindingType(outType) || liveSecrets.has(name);
        const inheritedType = inheritedBindings.get(name);
        const inheritedTypeChanged = inheritedType !== undefined && inheritedType !== outType;
        changes.push({
          op: "modify",
          kind: isSecret ? "secret" : "binding",
          key: name,
          label: inheritedTypeChanged
            ? `~ ${name} (${inheritedType} -> ${outType})`
            : `~ ${name} (${outType})`,
          destructive: inheritedTypeChanged,
          before: { name, type: inheritedType ?? liveType },
          after: { name, type: outType },
        });
      }
    }
    for (const [name, outType] of outgoingBindings.entries()) {
      if (!liveBindings.has(name)) {
        const isSecret = isSecretBindingType(outType) || inheritedSecrets.has(name);
        changes.push({
          op: "add",
          kind: isSecret ? "secret" : "binding",
          key: name,
          label: `+ ${name} (${outType})`,
          destructive: false,
          after: { name, type: outType },
        });
      }
    }
    if (inheritanceBase !== before && !patch.keepBindings) {
      for (const [name, inheritedType] of inheritedBindings.entries()) {
        if (!outgoingBindings.has(name) && !reportedRemoved.has(name)) {
          const isSecret = isSecretBindingType(inheritedType) || inheritedSecrets.has(name);
          changes.push({
            op: "remove",
            kind: isSecret ? "secret" : "binding",
            key: name,
            label: `- ${name} (${inheritedType})`,
            destructive: true,
            before: { name, type: inheritedType },
          });
        }
      }
    }
    const settingsProjection = projectWorkerUploadSettings(before, patch);
    changes.push(...settingsProjection.changes);
    if (patch.modules && patch.modules.length > 0) {
      const hasExistingLiveWorker =
        before.modules === undefined &&
        !before.deleted &&
        (before.compatibilityDate !== undefined ||
          before.compatibilityFlags !== undefined ||
          before.usageModel !== undefined ||
          before.bindings.length > 0 ||
          before.secrets.length > 0 ||
          (before.activeDeployment?.length ?? 0) > 0 ||
          before.liveSettings !== undefined);
      const prevModules = new Set(before.modules ?? []);
      const nextModules = new Set(patch.modules);
      for (const mod of nextModules) {
        const isUpdate = prevModules.has(mod) || hasExistingLiveWorker;
        changes.push({
          op: isUpdate ? "modify" : "add",
          kind: "module",
          key: mod,
          label: `${isUpdate ? "~" : "+"} module ${mod}`,
          destructive: false,
          before: isUpdate ? mod : undefined,
          after: mod,
        });
      }
      for (const prevMod of prevModules) {
        if (!nextModules.has(prevMod)) {
          changes.push({
            op: "remove",
            kind: "module",
            key: prevMod,
            label: `- module ${prevMod}`,
            destructive: true,
            before: prevMod,
          });
        }
      }
    }
  } else if (patch.kind === "deployVersion") {
    const prevSummary = (before.activeDeployment ?? [])
      .map((v) => `${formatVersionRefForDiff(v.versionId)}@${v.percentage}%`)
      .join(", ");
    const nextSummary = patch.versions
      .map((v) => `${formatVersionRefForDiff(v.versionId)}@${v.percentage}%`)
      .join(", ");
    changes.push({
      op: "modify",
      kind: "deployment",
      key: "traffic_split",
      label: `traffic_split: ${prevSummary || "<none>"} -> ${nextSummary}`,
      destructive: false,
      before: before.activeDeployment ?? [],
      after: patch.versions,
    });
  } else if (patch.kind === "rollbackDeployment") {
    const prevSummary = (before.activeDeployment ?? [])
      .map((v) => `${formatVersionRefForDiff(v.versionId)}@${v.percentage}%`)
      .join(", ");
    const nextVersions: WorkerDeploymentSplitSnapshot[] = [
      { versionId: patch.versionId, percentage: 100 },
    ];
    const nextSummary = `${formatVersionRefForDiff(patch.versionId)}@100%`;
    changes.push({
      op: "modify",
      kind: "deployment",
      key: "traffic_split",
      label: `traffic_split: ${prevSummary || "<none>"} -> ${nextSummary}`,
      destructive: false,
      before: before.activeDeployment ?? [],
      after: nextVersions,
    });
  } else if (patch.kind === "setSubdomain") {
    const prevEnabled = before.subdomain?.enabled ?? false;
    if (before.subdomain === undefined || prevEnabled !== patch.enabled) {
      changes.push({
        op: "modify",
        kind: "runtime",
        key: "workers_dev_subdomain",
        label: `workers_dev_subdomain: ${String(prevEnabled)} -> ${String(patch.enabled)}`,
        destructive: before.subdomain?.enabled === true && patch.enabled === false,
        before: prevEnabled,
        after: patch.enabled,
      });
    }
    if (patch.previewsEnabled !== undefined) {
      const prevPreviews = resolveEffectivePreviewsEnabled(before.subdomain);
      if (prevPreviews === null || prevPreviews !== patch.previewsEnabled) {
        changes.push({
          op: "modify",
          kind: "runtime",
          key: "workers_dev_previews",
          label: `workers_dev_previews: ${prevPreviews === null ? "unknown" : String(prevPreviews)} -> ${String(patch.previewsEnabled)}`,
          destructive: prevPreviews === true && patch.previewsEnabled === false,
          before: prevPreviews,
          after: patch.previewsEnabled,
        });
      }
    }
  } else if (patch.kind === "putSecret") {
    const exists =
      before.secrets.includes(patch.name) ||
      before.bindings.some((b) => b.name === patch.name && isSecretBindingType(b.type));
    changes.push({
      op: exists ? "modify" : "add",
      kind: "secret",
      key: patch.name,
      label: `${exists ? "~" : "+"} ${patch.name} (secret_text, redacted)`,
      destructive: false,
      before: exists ? "<redacted>" : undefined,
      after: "<redacted>",
    });
  } else if (patch.kind === "deleteSecret") {
    const existingSecretType =
      before.bindings.find((b) => b.name === patch.name && isSecretBindingType(b.type))?.type ??
      "secret_text";
    changes.push({
      op: "remove",
      kind: "secret",
      key: patch.name,
      label: `- ${patch.name} (${existingSecretType})`,
      destructive: true,
      before: "<redacted>",
    });
  } else if (patch.kind === "deleteScript") {
    changes.push({
      op: "remove",
      kind: "resource",
      key: before.scriptName,
      label: `- worker ${before.scriptName}`,
      destructive: true,
      before: before.resourceId,
    });
  } else if (patch.kind === "createWorker") {
    changes.push({
      op: "add",
      kind: "resource",
      key: patch.scriptName,
      label: `+ worker ${patch.scriptName}`,
      destructive: false,
      after: patch.scriptName,
    });
  }
  return summarizeStateDiffEntries(changes, { omitsInheritedBindings });
}
/**
 * Pure snapshot reducer applying a single queued `WorkerMutationDiffPatch` onto
 * a `WorkerLiveSnapshot`.
 *
 * Replaces ad-hoc `#simulatePendingBindings()` and `#simulatePendingSecrets()`
 * helpers so both read-after-write simulation (`getSettings` / `listSecrets`)
 * and multi-step staging diffs fold pending journal mutations identically.
 *
 * Note: `uploadVersion` stages an immutable version at 0% live traffic and does
 * NOT mutate live `/settings`, `/secrets`, or `/deployments` on Cloudflare until
 * a subsequent `deployVersion` promotes it, so it only increments `versionCount`.
 */
export function applyMutationPatchToSnapshot(
  snapshot: WorkerLiveSnapshot,
  patch: WorkerMutationDiffPatch,
): WorkerLiveSnapshot {
  if (patch.kind === "putSecret") {
    const nextSecrets = snapshot.secrets.includes(patch.name)
      ? [...snapshot.secrets]
      : [...snapshot.secrets, patch.name].toSorted();
    const nextBindings = [...snapshot.bindings];
    const existingIdx = nextBindings.findIndex((b) => b.name === patch.name);
    if (existingIdx >= 0 && !isSecretBindingType(nextBindings[existingIdx]!.type)) {
      throw new Error(
        `Cannot set secret "${patch.name}": a non-secret binding of type "${nextBindings[existingIdx]?.type}" already exists.`,
      );
    }
    const entry: WorkerBindingSnapshot = { name: patch.name, type: "secret_text" };
    if (existingIdx >= 0) {
      nextBindings[existingIdx] = entry;
    } else {
      nextBindings.push(entry);
    }
    const hasDeploymentScope =
      snapshot.activeDeploymentId !== undefined || snapshot.activeDeployment !== undefined;
    const prevStagedDeps = snapshot.stagedDeployments ?? [];
    const nextStagedDeps =
      patch.provisionalDeploymentId && hasDeploymentScope
        ? [
            {
              id: `prov:dep:${prevStagedDeps.length + 1}`,
              source: "gatekeeper-staged" as const,
              message: `Pending secret update (${patch.name})`,
              versions: [{ versionId: patch.provisionalDeploymentId, percentage: 100 }],
            },
            ...prevStagedDeps,
          ]
        : snapshot.stagedDeployments;
    return {
      ...snapshot,
      bindings: nextBindings,
      secrets: nextSecrets,
      latestStagedVersionId: undefined,
      latestResolvedVersion: undefined,
      ...(patch.provisionalDeploymentId && hasDeploymentScope
        ? {
            activeDeploymentId: patch.provisionalDeploymentId,
            activeDeployment: [{ versionId: patch.provisionalDeploymentId, percentage: 100 }],
          }
        : {}),
      ...(nextStagedDeps !== undefined ? { stagedDeployments: nextStagedDeps } : {}),
      ...(patch.provisionalDeploymentId && snapshot.latestVersionId !== undefined
        ? { latestVersionId: patch.provisionalDeploymentId }
        : {}),
    };
  }
  if (patch.kind === "deleteSecret") {
    const nextSecrets = snapshot.secrets.filter((s) => s !== patch.name);
    const nextBindings = snapshot.bindings.filter(
      (b) => !(b.name === patch.name && isSecretBindingType(b.type)),
    );
    const hasDeploymentScope =
      snapshot.activeDeploymentId !== undefined || snapshot.activeDeployment !== undefined;
    const prevStagedDeps = snapshot.stagedDeployments ?? [];
    const nextStagedDeps =
      patch.provisionalDeploymentId && hasDeploymentScope
        ? [
            {
              id: `prov:dep:${prevStagedDeps.length + 1}`,
              source: "gatekeeper-staged" as const,
              message: `Pending secret deletion (${patch.name})`,
              versions: [{ versionId: patch.provisionalDeploymentId, percentage: 100 }],
            },
            ...prevStagedDeps,
          ]
        : snapshot.stagedDeployments;
    return {
      ...snapshot,
      bindings: nextBindings,
      secrets: nextSecrets,
      latestStagedVersionId: undefined,
      latestResolvedVersion: undefined,
      ...(patch.provisionalDeploymentId && hasDeploymentScope
        ? {
            activeDeploymentId: patch.provisionalDeploymentId,
            activeDeployment: [{ versionId: patch.provisionalDeploymentId, percentage: 100 }],
          }
        : {}),
      ...(nextStagedDeps !== undefined ? { stagedDeployments: nextStagedDeps } : {}),
      ...(patch.provisionalDeploymentId && snapshot.latestVersionId !== undefined
        ? { latestVersionId: patch.provisionalDeploymentId }
        : {}),
    };
  }
  if (patch.kind === "uploadVersion") {
    const inheritanceBase = resolveUploadInheritanceBase(snapshot);
    const nextCount = (snapshot.versionCount ?? 0) + 1;
    let resolvedBindings: WorkerBindingSnapshot[];
    if (patch.keepBindings) {
      const merged = new Map<string, WorkerBindingSnapshot>();
      for (const b of inheritanceBase.bindings) {
        merged.set(b.name, { name: b.name, type: b.type });
      }
      for (const s of inheritanceBase.secrets) {
        if (!merged.has(s)) {
          merged.set(s, { name: s, type: "secret_text" });
        }
      }
      for (const b of patch.bindings ?? []) {
        merged.set(b.name, { name: b.name, type: b.type });
      }
      resolvedBindings = [...merged.values()];
    } else {
      resolvedBindings = (patch.bindings ?? []).map((b) => ({ name: b.name, type: b.type }));
    }
    const nextStagedVersions: Record<string, WorkerStagedVersionSnapshot> = {
      ...snapshot.stagedVersions,
    };
    if (patch.provisionalVersionId) {
      if (patch.stagedVersionProjection) {
        nextStagedVersions[patch.provisionalVersionId] = {
          ...patch.stagedVersionProjection,
          versionId: patch.provisionalVersionId,
          number: nextCount,
        };
      } else {
        const projectedSettings = projectWorkerUploadSettings(snapshot, patch).outgoingSettings;
        const projectedCompatDate =
          typeof projectedSettings.compatibility_date === "string"
            ? projectedSettings.compatibility_date
            : undefined;
        const projectedCompatFlags = Array.isArray(projectedSettings.compatibility_flags)
          ? (projectedSettings.compatibility_flags as string[])
          : undefined;
        const projectedUsageModel =
          typeof projectedSettings.usage_model === "string"
            ? projectedSettings.usage_model
            : undefined;
        nextStagedVersions[patch.provisionalVersionId] = {
          versionId: patch.provisionalVersionId,
          number: nextCount,
          bindings: resolvedBindings,
          secrets: resolvedBindings
            .filter((b) => isSecretBindingType(b.type))
            .map((b) => b.name),
          ...(projectedCompatDate !== undefined
            ? { compatibilityDate: projectedCompatDate }
            : {}),
          ...(projectedCompatFlags !== undefined
            ? { compatibilityFlags: projectedCompatFlags }
            : {}),
          ...(projectedUsageModel !== undefined ? { usageModel: projectedUsageModel } : {}),
          settings: projectedSettings,
          ...(patch.mainModule ? { mainModule: patch.mainModule } : {}),
          ...(patch.modules ? { modules: [...patch.modules] } : {}),
          ...(patch.message ? { message: patch.message } : {}),
          ...(patch.tag ? { tag: patch.tag } : {}),
          ...(patch.alias ? { alias: patch.alias } : {}),
        };
      }
    }
    return {
      ...snapshot,
      deleted: false,
      versionCount: nextCount,
      ...(patch.provisionalVersionId ? { latestStagedVersionId: patch.provisionalVersionId } : {}),
      ...(snapshot.latestVersionId !== undefined && patch.provisionalVersionId
        ? { latestVersionId: patch.provisionalVersionId }
        : {}),
      stagedVersions: nextStagedVersions,
    };
  }
  if (patch.kind === "deployVersion") {
    const nextSplits = patch.versions.map((v) => ({
      versionId: v.versionId,
      percentage: v.percentage,
    }));
    const prevStagedDeps = snapshot.stagedDeployments ?? [];
    const stagedDep: WorkerStagedDeploymentSnapshot = {
      id: `prov:dep:${prevStagedDeps.length + 1}`,
      source: "gatekeeper-staged",
      ...(patch.message ? { message: patch.message } : {}),
      versions: nextSplits,
    };
    const primarySplit = selectPrimaryDeploymentSplit(nextSplits);
    const promoted = primarySplit
      ? ((patch.targetVersionConfig?.versionId === primarySplit.versionId
          ? patch.targetVersionConfig
          : undefined) ?? snapshot.stagedVersions?.[primarySplit.versionId])
      : undefined;
    if (promoted) {
      const promotedSecrets = [
        ...new Set([
          ...promoted.bindings.filter((b) => isSecretBindingType(b.type)).map((b) => b.name),
          ...(promoted.secrets ?? []),
        ]),
      ].toSorted((a, b) => a.localeCompare(b));
      return {
        ...snapshot,
        bindings: promoted.bindings,
        secrets: promotedSecrets,
        compatibilityDate: promoted.compatibilityDate,
        compatibilityFlags: promoted.compatibilityFlags,
        usageModel: promoted.usageModel,
        liveSettings: promoted.settings,
        unmodeledLiveFields: promoted.unmodeledLiveFields,
        ...(promoted.modules ? { modules: promoted.modules } : {}),
        activeDeploymentId: undefined,
        activeDeployment: nextSplits,
        stagedDeployments: [stagedDep, ...prevStagedDeps],
      };
    }
    return {
      ...snapshot,
      activeDeploymentId: undefined,
      activeDeployment: nextSplits,
      stagedDeployments: [stagedDep, ...prevStagedDeps],
    };
  }
  if (patch.kind === "rollbackDeployment") {
    const prevStagedDeps = snapshot.stagedDeployments ?? [];
    const stagedDep: WorkerStagedDeploymentSnapshot = {
      id: `prov:dep:${prevStagedDeps.length + 1}`,
      source: "rollback",
      ...(patch.message ? { message: patch.message } : {}),
      versions: [{ versionId: patch.versionId, percentage: 100 }],
    };
    const targetConfig = snapshot.stagedVersions?.[patch.versionId] ?? patch.targetVersionConfig;
    if (targetConfig) {
      const targetSecrets = [
        ...new Set([
          ...targetConfig.bindings.filter((b) => isSecretBindingType(b.type)).map((b) => b.name),
          ...(targetConfig.secrets ?? []),
        ]),
      ].toSorted((a, b) => a.localeCompare(b));
      return {
        ...snapshot,
        bindings: targetConfig.bindings,
        secrets: targetSecrets,
        compatibilityDate: targetConfig.compatibilityDate,
        compatibilityFlags: targetConfig.compatibilityFlags,
        usageModel: targetConfig.usageModel,
        liveSettings: targetConfig.settings,
        unmodeledLiveFields: targetConfig.unmodeledLiveFields,
        ...(targetConfig.modules ? { modules: targetConfig.modules } : {}),
        activeDeploymentId: undefined,
        activeDeployment: [{ versionId: patch.versionId, percentage: 100 }],
        stagedDeployments: [stagedDep, ...prevStagedDeps],
      };
    }
    return {
      ...snapshot,
      activeDeploymentId: undefined,
      activeDeployment: [{ versionId: patch.versionId, percentage: 100 }],
      stagedDeployments: [stagedDep, ...prevStagedDeps],
    };
  }
  if (patch.kind === "setSubdomain") {
    const current = snapshot.subdomain ?? { enabled: false };
    const nextPreviewsIndeterminate =
      patch.previewsEnabled !== undefined
        ? false
        : snapshot.subdomain === undefined || current.previewsEnabledIndeterminate === true;
    return {
      ...snapshot,
      subdomain: {
        ...current,
        enabled: patch.enabled,
        ...(patch.previewsEnabled !== undefined ? { previewsEnabled: patch.previewsEnabled } : {}),
        ...(nextPreviewsIndeterminate
          ? { previewsEnabledIndeterminate: true }
          : { previewsEnabledIndeterminate: false }),
      },
    };
  }

  if (patch.kind === "deleteScript") {
    return {
      ...snapshot,
      bindings: [],
      secrets: [],
      activeDeployment: [],
      latestStagedVersionId: undefined,
      latestResolvedVersion: undefined,
      ...(snapshot.latestVersionId !== undefined ? { latestVersionId: null } : {}),
      versionCount: 0,
      stagedVersions: {},
      stagedDeployments: [],
      deleted: true,
      ...(snapshot.subdomain
        ? { subdomain: { ...snapshot.subdomain, enabled: false, previewsEnabled: false } }
        : {}),
    };
  }

  return snapshot;
}

/**
 * Folds an ordered sequence of queued/pending mutation patches onto a fetched
 * live Worker snapshot.
 */
export function foldPendingPatches(
  base: WorkerLiveSnapshot,
  patches: readonly WorkerMutationDiffPatch[],
): WorkerLiveSnapshot {
  let current = base;
  for (const patch of patches) {
    current = applyMutationPatchToSnapshot(current, patch);
  }
  return current;
}

/**
 * Canonical JSON serialization of the live Worker state fields hashed by the
 * pre-apply optimistic lock (`bindings`, `secrets`, `compatibilityDate`,
 * `compatibilityFlags`, `usageModel`, `activeDeployment`).
 *
 * Intentionally excludes volatile `versionCount` and `modules` so uploading a
 * 0%-traffic version in step 1 of an approved `uploadVersion -> deployVersion`
 * batch does not falsely trip the optimistic lock check on step 2.
 */
export function canonicalizeSnapshotForDigest(snapshot: WorkerLiveSnapshot): string {
  const bindings = [...snapshot.bindings]
    .map((b) => ({ name: b.name, type: b.type }))
    .toSorted((a, b) =>
      a.name === b.name ? a.type.localeCompare(b.type) : a.name.localeCompare(b.name),
    );
  const secrets = [...new Set(snapshot.secrets)].toSorted();
  const compatibilityFlags = [...(snapshot.compatibilityFlags ?? [])].toSorted();
  const activeDeployment = [...(snapshot.activeDeployment ?? [])]
    .map((v) => ({ versionId: v.versionId, percentage: v.percentage }))
    .toSorted((a, b) =>
      a.versionId === b.versionId
        ? a.percentage - b.percentage
        : a.versionId.localeCompare(b.versionId),
    );
  const extraLiveSettings = extractExtraRuntimeSettings(snapshot.liveSettings);
  const unmodeledLiveFields = snapshot.unmodeledLiveFields
    ? (canonicalizeJsonValue(snapshot.unmodeledLiveFields) as Record<string, unknown>)
    : {};
  return JSON.stringify({
    scriptName: snapshot.scriptName,
    ...(snapshot.workerId !== undefined ? { workerId: snapshot.workerId } : {}),
    resourceId: snapshot.resourceId,
    bindings,
    secrets,
    compatibilityDate: snapshot.compatibilityDate ?? null,
    compatibilityFlags,
    usageModel: snapshot.usageModel ?? null,
    ...(Object.keys(extraLiveSettings).length > 0 ? { extraLiveSettings } : {}),
    ...(Object.keys(unmodeledLiveFields).length > 0 ? { unmodeledLiveFields } : {}),
    ...(snapshot.activeDeploymentId !== undefined
      ? { activeDeploymentId: snapshot.activeDeploymentId }
      : {}),
    activeDeployment,
    ...(snapshot.latestVersionId !== undefined
      ? { latestVersionId: snapshot.latestVersionId }
      : {}),
    ...(snapshot.subdomain !== undefined
      ? {
          subdomain: {
            enabled: snapshot.subdomain.enabled,
            previewsEnabled: snapshot.subdomain.previewsEnabled ?? null,
            ...(snapshot.subdomain.previewsEnabledIndeterminate
              ? { previewsEnabledIndeterminate: true }
              : {}),
          },
        }
      : {}),
  });
}

/**
 * Normalizes ONLY the identity fields (`accountId`, `workerId`, `resourceId`) that do not exist
 * until `createWorker` runs, preserving every live Worker state field for pre-creation drift checks.
 */
export function normalizePendingCreationSnapshot(snapshot: WorkerLiveSnapshot): WorkerLiveSnapshot {
  const { workerId: _workerId, ...rest } = snapshot;
  return {
    ...rest,
    accountId: "",
    resourceId: "",
  };
}

/**
 * Computes the canonicalized `WorkerLiveSnapshot` digest for the pre-apply optimistic lock check.
 */
export function computeSnapshotDigest(snapshot: WorkerLiveSnapshot): string {
  return computeCanonicalSnapshotDigest(snapshot, canonicalizeSnapshotForDigest);
}
