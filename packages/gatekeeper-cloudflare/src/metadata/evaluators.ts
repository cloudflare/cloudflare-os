/** Built-in dynamic risk evaluators for Cloudflare operations (`policy.config.ts`). */
import { createPolicyCatalogResolver, type DynamicRiskEvaluator, type PolicyCatalogResolver } from "@gadgets/gatekeeper-kit/policy";
import { normalizeMediaType } from "@gadgets/gatekeeper-kit/transport-policy";
import { CF_ACTIONS, CF_OPERATIONS, CF_SLICES } from "./generated/cf-catalog.js";
export const isStaticAssetRuleModuleName = (filename: string): filename is "_headers" | "_redirects" => filename === "_headers" || filename === "_redirects", isStaticAssetRuleModule = (filename: string, contentType: string | undefined): filename is "_headers" | "_redirects" => isStaticAssetRuleModuleName(filename) && normalizeMediaType(contentType) === "text/plain";

const COMPATIBILITY_DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;
const KNOWN_USAGE_MODELS = new Set(["standard", "bundled", "unbound"]);
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isValidKeyList = (v: unknown): v is readonly string[] =>
  Array.isArray(v) && v.every((k) => typeof k === "string" && k.trim().length > 0);

const NON_RUNTIME_CONTROL_KEYS = new Set([
  "main_module", "mainModule", "compatibility_date", "compatibilityDate",
  "compatibility_flags", "compatibilityFlags", "usage_model", "usageModel",
  "bindings", "bindings_inherit", "keep_bindings", "keep_assets", "env",
  "annotations", "alias", "modules", "settings", "isZeroVersion", "deploy",
  "exports", "exports_reconciliation", "migrations",
  "liveRuntimeKnown", "liveBindingsKnown", "hasLiveBindings", "liveAssetsKnown",
  "hasLiveAssets", "runtimeChangedKeys", "runtimeClearedKeys", "effectiveRuntimeSettings",
  "removedInheritedBindingCount", "replacesLiveSecret", "previewsEnabledKnown",
  "previewsEnabled", "unmodeledDroppedKeys", "displacesDeployableVersion", "displacesRetentionVersion",
]);
const KNOWN_RUNTIME_KEYS = new Set<string>([
  "compatibility_date", "compatibility_flags", "usage_model", "cache_options", "limits",
  "placement", "assets", "containers", "observability", "logpush", "tail_consumers",
  "keep_assets", "bindings", "migrations", "exports", "exports_reconciliation",
  "keep_bindings", "migration_tag", "placement_mode", "tags",
]);
const ALWAYS_UNREADABLE_UPLOAD_WRITE_FIELDS = new Set([
  "migrations", "exports_reconciliation", "keep_assets", "keep_bindings", "bindings_inherit",
]);

function formatNamedScalarReason(key: "compatibility_date" | "usage_model", val: unknown, cleared: boolean): string {
  if (cleared) return `clears ${key}`;
  if (typeof val === "string") {
    const trimmed = val.trim();
    const valid = key === "compatibility_date"
      ? COMPATIBILITY_DATE_FORMAT.test(trimmed)
      : KNOWN_USAGE_MODELS.has(trimmed);
    if (valid) return `changes ${key} (${trimmed})`;
  }
  return `changes ${key}`;
}

export const CLOUDFLARE_DYNAMIC_EVALUATORS: Readonly<Record<string, DynamicRiskEvaluator>> = Object.freeze({
  "worker-version-upload": (payload, operation) => {
    const reasons: string[] = [];
    let touchesBindings = false;
    let changesUsageModel = false;
    let provisionsCacheZone = false;

    const requestsImmediateDeploy = payload.deploy !== undefined && payload.deploy !== false;
    if (requestsImmediateDeploy) reasons.push("sets deploy query parameter (immediately shifts 100% of production traffic)");
    const exposesPreviewUrl = payload.previewsEnabledKnown === true && payload.previewsEnabled === true;
    const previewStateUnknown = !(payload.previewsEnabledKnown === true && payload.previewsEnabled === false) && !exposesPreviewUrl;
    if (exposesPreviewUrl) reasons.push("publishes runnable code at a public Version URL because Worker preview URLs are enabled");
    else if (previewStateUnknown) reasons.push("cannot verify Worker preview URLs are disabled (subdomain state unknown)");

    const annotations = isPlainObject(payload.annotations) ? payload.annotations : undefined;
    const setsVersionAlias =
      (typeof payload.alias === "string" && payload.alias.trim().length > 0) ||
      (typeof annotations?.["workers/alias"] === "string" && annotations["workers/alias"].trim().length > 0);
    if (setsVersionAlias) reasons.push("publishes a named preview version alias URL");

    const hasExportsReconciliation = payload.exports !== undefined || payload.exports_reconciliation !== undefined;
    const hasDurableObjectMigrations = payload.migrations !== undefined;
    const mutatesDurableObjects = hasExportsReconciliation || hasDurableObjectMigrations;
    if (hasExportsReconciliation) reasons.push("includes Durable Object exports reconciliation block (can create, rename, or delete namespaces)");
    if (hasDurableObjectMigrations) reasons.push("includes Durable Object migrations block");

    const supportsMultipart = operation?.requestMediaTypes.some((m) => m.toLowerCase().includes("multipart/form-data")) ?? false;
    const isJsonCreate = operation !== undefined && !supportsMultipart && operation.requestMediaTypes.some((m) => m.toLowerCase().includes("application/json")) && operation.path.includes("/accounts/{account_id}/workers/workers/");
    const liveRuntimeKnown = payload.liveRuntimeKnown === true;
    if (!liveRuntimeKnown) reasons.push("cannot verify live runtime settings before upload (liveRuntimeKnown is not true)");

    // Static assets preservation (decoupled from keepBindings; escalates when live assets exist or cannot be verified)
    const clearingAssets = payload.keep_assets === false;
    if (payload.keep_assets !== undefined && payload.keep_assets !== true) {
      if (clearingAssets) reasons.push("clears inherited static assets (keep_assets: false)");
      else reasons.push("specifies non-boolean keep_assets parameter");
    } else if (isJsonCreate) {
      if (payload.liveAssetsKnown !== true || typeof payload.hasLiveAssets !== "boolean") reasons.push("cannot verify whether Worker has static assets before JSON version create (liveAssetsKnown is not true)");
      else if (payload.hasLiveAssets) reasons.push("JSON version create does not support keep_assets and cannot preserve existing static assets automatically");
    } else if (payload.keep_assets !== true && (payload.liveAssetsKnown !== true || payload.hasLiveAssets !== false)) {
      reasons.push(payload.liveAssetsKnown === true && payload.hasLiveAssets === true
        ? "does not preserve existing static assets (set keep_assets: true when Worker has static assets)"
        : "cannot verify static assets preservation before full-replace upload (set keep_assets: true or verify liveAssetsKnown with hasLiveAssets: false)");
    } else if (payload.isZeroVersion !== true && (payload.liveAssetsKnown !== true || payload.hasLiveAssets !== false)) {
      reasons.push("cannot verify preservation of existing static-asset _headers/_redirects modules (keep_assets only inherits the asset bundle and assets.config)");
    }

    const validChangedKeys = isValidKeyList(payload.runtimeChangedKeys) ? payload.runtimeChangedKeys : undefined;
    const validClearedKeys = isValidKeyList(payload.runtimeClearedKeys) ? payload.runtimeClearedKeys : undefined;
    if (liveRuntimeKnown && (!validChangedKeys || !validClearedKeys)) {
      reasons.push("cannot verify live runtime settings diff (runtimeChangedKeys and runtimeClearedKeys must be string arrays)");
    }
    const changedSet = liveRuntimeKnown && validChangedKeys ? new Set(validChangedKeys) : undefined;
    const clearedSet = liveRuntimeKnown && validClearedKeys ? new Set(validClearedKeys) : undefined;
    const isKeyChanged = (k: string, rawIsNonEmpty: boolean): boolean => changedSet ? changedSet.has(k) : rawIsNonEmpty;
    const isKeyCleared = (k: string, rawIsClear: boolean): boolean => clearedSet ? clearedSet.has(k) : rawIsClear;

    const addBindingReason = (r: string): void => { touchesBindings = true; reasons.push(r); };
    if (payload.bindings_inherit !== undefined) {
      if (isJsonCreate) addBindingReason("specifies bindings_inherit on JSON version create endpoint");
      else if (payload.bindings_inherit !== "strict") addBindingReason("specifies non-strict bindings_inherit value");
    } else if (!isJsonCreate && payload.keep_bindings === true) {
      addBindingReason('omits bindings_inherit: "strict" while relying on binding inheritance (keepBindings: true)');
    }

    if (isJsonCreate && payload.keep_bindings !== false) {
      if (payload.liveBindingsKnown !== true) addBindingReason("cannot verify whether Worker has existing bindings before JSON version create (liveBindingsKnown is not true)");
      else if (payload.hasLiveBindings === true) addBindingReason("JSON version create does not support keep_bindings/bindings_inherit and cannot preserve existing bindings automatically");
    } else if (payload.keep_bindings === true) {
      if (payload.liveBindingsKnown !== true) addBindingReason("cannot verify whether full-replace upload drops inherited Worker bindings (liveBindingsKnown is not true)");
      else if (payload.removedInheritedBindingCount === undefined) addBindingReason("cannot verify whether full-replace upload drops inherited Worker bindings (removedInheritedBindingCount is missing)");
      else if (typeof payload.removedInheritedBindingCount !== "number" || !Number.isInteger(payload.removedInheritedBindingCount) || payload.removedInheritedBindingCount < 0) {
        addBindingReason("specifies invalid removedInheritedBindingCount value");
      } else if (payload.removedInheritedBindingCount > 0) {
        addBindingReason("drops inherited Worker bindings");
      }
    } else if (payload.keep_bindings === false) {
      addBindingReason(Array.isArray(payload.bindings) && payload.bindings.length > 0
        ? "Replaces Worker binding table (keepBindings: false)"
        : "Clears Worker binding table (keepBindings: false)");
    } else if (payload.keep_bindings !== undefined && typeof payload.keep_bindings !== "boolean") {
      addBindingReason("specifies invalid keep_bindings value");
    } else if (!isJsonCreate && payload.keep_bindings === undefined) {
      addBindingReason("omits verified keep_bindings");
    }

    if (payload.replacesLiveSecret === true) addBindingReason("replaces an existing Worker secret binding with a non-secret binding");
    if (Array.isArray(payload.bindings)) {
      if (payload.bindings.length > 0) addBindingReason(`declares ${payload.bindings.length} explicit Worker binding change(s)`);
      else if (payload.keep_bindings !== true && payload.keep_bindings !== false) addBindingReason("declares explicit empty bindings array without keepBindings: true");
    }
    if (payload.env !== undefined) {
      if (isPlainObject(payload.env)) {
        const envKeys = Object.keys(payload.env);
        if (envKeys.length > 0) addBindingReason(`declares ${envKeys.length} explicit env binding change(s)`);
        else if (payload.keep_bindings !== true && payload.keep_bindings !== false) addBindingReason("declares explicit empty env binding map without keepBindings: true");
      } else {
        addBindingReason("declares explicit env binding configuration");
      }
    }

    const unreadableWriteFields = new Set<string>([
      ...ALWAYS_UNREADABLE_UPLOAD_WRITE_FIELDS,
      ...(operation?.stateMapping?.fullReplaceProjection?.unreadableWriteFields ?? []),
      ...(operation?.stateMapping?.fallbackFullReplaceProjections?.flatMap((p) => p.unreadableWriteFields) ?? []),
    ]);
    const evaluatedSettingsKeys = new Set<string>();
    const recordTopScalar = (key: "compatibility_date" | "usage_model", val: unknown): void => {
      const isBlank = val === null || (typeof val === "string" && val.trim().length === 0);
      if (val !== undefined && isKeyChanged(key, !isBlank) || isKeyCleared(key, isBlank && val !== undefined)) {
        evaluatedSettingsKeys.add(key);
        if (key === "usage_model") changesUsageModel = true;
        reasons.push(formatNamedScalarReason(key, val, isKeyCleared(key, isBlank)));
      }
    };
    recordTopScalar("compatibility_date", payload.compatibility_date ?? payload.compatibilityDate);
    recordTopScalar("usage_model", payload.usage_model ?? payload.usageModel);

    const rawFlags = payload.compatibility_flags ?? payload.compatibilityFlags;
    if (rawFlags !== undefined || isKeyChanged("compatibility_flags", false)) {
      const cleared = isKeyCleared("compatibility_flags", Array.isArray(rawFlags) ? rawFlags.length === 0 : rawFlags === null);
      if (cleared || (rawFlags !== undefined && isKeyChanged("compatibility_flags", true))) {
        evaluatedSettingsKeys.add("compatibility_flags");
        reasons.push(cleared
          ? "clears compatibility flags"
          : Array.isArray(rawFlags) && rawFlags.length > 0
            ? `sets ${rawFlags.length} compatibility flag(s)`
            : "changes compatibility flags");
      }
    }

    let unrecognizedChanged = 0, unrecognizedCleared = 0;
    const recordSetting = (k: string, val: unknown, force = false): void => {
      if ((!force && val === undefined) || evaluatedSettingsKeys.has(k)) return;
      const isKnown = KNOWN_RUNTIME_KEYS.has(k);
      if (!force && isKnown && !unreadableWriteFields.has(k) && !isKeyChanged(k, true)) return;
      evaluatedSettingsKeys.add(k);
      const cleared = isKeyCleared(k, val === null);
      if (k === "compatibility_date" || k === "usage_model") {
        if (k === "usage_model") changesUsageModel = true;
        reasons.push(formatNamedScalarReason(k, val, cleared));
      } else if (k === "compatibility_flags") {
        reasons.push(cleared ? "clears compatibility flags" : Array.isArray(val) && val.length > 0 ? `sets ${val.length} compatibility flag(s)` : "changes compatibility flags");
      } else if (isKnown) {
        const enablesCacheZone = k === "cache_options" && isPlainObject(val) && val.enabled === true;
        if (enablesCacheZone) provisionsCacheZone = true;
        reasons.push(cleared ? `clears ${k}` : enablesCacheZone ? "enables cache_options (can provision an account-level cloudflare.app zone)" : `changes ${k}`);
      } else if (cleared) unrecognizedCleared += 1;
      else unrecognizedChanged += 1;
    };
    const settingsObj = isPlainObject(payload.settings) ? payload.settings : undefined;
    const effectiveSettings = isPlainObject(payload.effectiveRuntimeSettings) ? payload.effectiveRuntimeSettings : undefined;
    for (const k of Object.keys(payload).toSorted()) if (!NON_RUNTIME_CONTROL_KEYS.has(k)) recordSetting(k, payload[k]);
    for (const k of Object.keys(settingsObj ?? {}).toSorted()) recordSetting(k, settingsObj![k]);
    for (const k of Object.keys(effectiveSettings ?? {}).toSorted()) {
      if (!KNOWN_RUNTIME_KEYS.has(k) || unreadableWriteFields.has(k)) recordSetting(k, effectiveSettings![k]);
    }
    for (const k of [...new Set([...(validChangedKeys ?? []), ...(validClearedKeys ?? [])])].toSorted()) {
      recordSetting(k, effectiveSettings?.[k] ?? settingsObj?.[k] ?? payload[k], true);
    }
    if (unrecognizedChanged > 0) reasons.push(`changes ${unrecognizedChanged} unrecognized runtime setting(s)`);
    if (unrecognizedCleared > 0) reasons.push(`clears ${unrecognizedCleared} unrecognized runtime setting(s)`);
    if (Array.isArray(payload.unmodeledDroppedKeys) && payload.unmodeledDroppedKeys.some((k) => typeof k === "string" && k.length > 0)) reasons.push("may drop non-round-trippable live Worker settings");
    const configAssetModules = Array.isArray(payload.modules) ? [...new Set(payload.modules.flatMap((m) => { const raw = typeof m === "string" ? m : isPlainObject(m) ? (typeof m.name === "string" ? m.name : typeof m.filename === "string" ? m.filename : "") : "", ct = isPlainObject(m) ? (typeof m.contentType === "string" ? m.contentType : typeof m.content_type === "string" ? m.content_type : undefined) : undefined; return isStaticAssetRuleModule(raw, ct) ? [raw] : []; }))].toSorted() : [];
    if (configAssetModules.length > 0) reasons.push(`uploads static-asset config module(s) (${configAssetModules.join(", ")})`);
    const isFirstVersionUpload = isJsonCreate || payload.isZeroVersion === true, displacesDeployable = payload.displacesDeployableVersion === true, displacesUnknown = !isFirstVersionUpload && typeof payload.displacesDeployableVersion !== "boolean", displacesRetention = payload.displacesRetentionVersion === true, retentionUnknown = !isFirstVersionUpload && typeof payload.displacesRetentionVersion !== "boolean";
    if (isFirstVersionUpload) reasons.push("uploads the initial version for a 0-version Worker");
    if (displacesDeployable || displacesUnknown) reasons.push(displacesDeployable ? "pushes the oldest deployable version out of the 100-version rollback window" : "cannot verify whether upload ages out the oldest rollback version in the 100-version window");
    if ((displacesRetention && !displacesDeployable) || (retentionUnknown && !displacesUnknown)) reasons.push(displacesRetention ? "pushes the oldest version out of the 100-version retention window, making it eligible for deletion" : "cannot verify whether upload ages out a version in the 100-version retention window");
    if (reasons.length === 0) return { resolvedAccess: "write" };
    const requiresAwaitDecision = requestsImmediateDeploy || exposesPreviewUrl || previewStateUnknown || setsVersionAlias || mutatesDurableObjects || provisionsCacheZone;
    const actionTagOverride = requestsImmediateDeploy
      ? operation?.actionTags.includes("worker.resource.version.deploy") ? "worker.resource.version.deploy" : operation?.actionTags.includes("worker.version.upload_config") ? "worker.version.upload_config" : undefined
      : operation?.actionTags.includes("worker.resource.version.create_config") ? "worker.resource.version.create_config" : operation?.actionTags.includes("worker.version.upload_config") ? "worker.version.upload_config" : undefined;
    return {
      resolvedAccess: "write", ...(actionTagOverride ? { actionTagOverride } : {}), forbidAutoApprove: true,
      ...(requiresAwaitDecision ? { forceAwaitDecision: true } : {}),
      riskOverrides: { effect: mutatesDurableObjects || displacesDeployable || displacesUnknown || displacesRetention || retentionUnknown ? "destructive" : "modify", ...(provisionsCacheZone ? { blastRadius: "account" } : {}), ...(touchesBindings ? { permissionChange: true } : {}), ...(changesUsageModel || requestsImmediateDeploy || isFirstVersionUpload ? { costImpact: "metered" } : {}), ...(exposesPreviewUrl || previewStateUnknown || setsVersionAlias ? { dataExposure: "public" } : {}) },
      reason: `Worker version upload requires manual approval: ${reasons.join("; ")}.`,
    };
  },

  "worker-script-delete": (payload, operation) => {
    if (payload.force !== true) return { resolvedAccess: "write" };
    const actionTagOverride = operation?.actionTags.includes("worker.script.force_delete")
      ? "worker.script.force_delete"
      : operation?.actionTags.includes("worker.resource.force_delete")
        ? "worker.resource.force_delete"
        : undefined;
    return {
      resolvedAccess: "write",
      ...(actionTagOverride ? { actionTagOverride } : {}),
      forbidAutoApprove: true,
      forceAwaitDecision: true,
      riskOverrides: { effect: "destructive", reversibility: "irreversible", blastRadius: "account" },
      reason: "Forced deletion removes script regardless of whether Workers reference it via service bindings or Durable Object namespaces, deleting referenced Durable Object namespaces and data across the account",
    };
  },

  "observability-telemetry-query": (payload) => {
    if (payload.dry === true) return { resolvedAccess: "read" };
    return {
      resolvedAccess: "write",
      forbidAutoApprove: true,
      forceAwaitDecision: true,
      reason: "Telemetry query without dry: true runs the query and persists its telemetry results in Cloudflare Observability; manual approval required.",
    };
  },
});

export const cfPolicyResolver: PolicyCatalogResolver = createPolicyCatalogResolver({
  slices: CF_SLICES,
  operations: CF_OPERATIONS,
  actions: CF_ACTIONS,
  evaluators: CLOUDFLARE_DYNAMIC_EVALUATORS,
});
