import {
  createPolicyCatalogResolver,
  escalatePolicyHints,
  satisfiesDualScopeOAuth,
  type DynamicRiskEscalation,
  type DynamicRiskEvaluator,
  type OperationPolicyResolution,
  type ResolvedActionSpec,
} from "./overlay-policy.js";
import { CF_ACTIONS, CF_OPERATIONS, CF_SLICES } from "./generated/cf-catalog.js";

export {
  escalatePolicyHints,
  satisfiesDualScopeOAuth,
  type DynamicRiskEscalation,
  type DynamicRiskEvaluator,
  type OperationPolicyResolution,
  type ResolvedActionSpec,
};

const COMPATIBILITY_DATE_FORMAT = /^\d{4}-\d{2}-\d{2}$/;
const KNOWN_USAGE_MODELS = new Set(["standard", "bundled", "unbound"]);
/**
 * Top-level keys on a version upload payload that are non-runtime control or
 * separately validated metadata fields (not generic runtime settings). Any
 * other top-level key is evaluated through `recordRuntimeSetting` so
 * unmodeled or newly introduced OpenAPI runtime fields fail closed.
 */
const NON_RUNTIME_UPLOAD_CONTROL_KEYS = new Set<string>([
  "main_module",
  "mainModule",
  "modules",
  "annotations",
  "package_dependencies",
  "deploy",
  "keepBindings",
  "keep_bindings",
  "bindings",
  "env",
  "exports",
  "exports_reconciliation",
  "migrations",
  "compatibility_date",
  "compatibilityDate",
  "compatibility_flags",
  "compatibilityFlags",
  "usage_model",
  "usageModel",
  "settings",
  "liveRuntimeKnown",
  "runtimeChangedKeys",
  "clearedRuntimeKeys",
  "effectiveRuntimeSettings",
  "removedInheritedBindingCount",
  "changedInheritedBindingCount",
  "previewsEnabledKnown",
  "previewsEnabled",
  "unmodeledDroppedKeys",
]);

const KNOWN_RUNTIME_SETTING_KEYS = new Set<string>([
  "compatibility_date",
  "compatibility_flags",
  "usage_model",
  "cache_options",
  "limits",
  "placement",
  "assets",
  "containers",
  "observability",
  "logpush",
  "tail_consumers",
  "keep_assets",
  "bindings",
  "migrations",
  "exports",
  "exports_reconciliation",
  "keep_bindings",
  "migration_tag",
  "placement_mode",
  "tags",
]);

/**
 * Built-in Cloudflare `DynamicRiskEvaluator` registry referenced by name from
 * `overlays/cf-gatekeeper.policy.json` (`quirks.dynamicEvaluator`), compiled into
 * `src/metadata/generated/cf-catalog.ts` via `@cloudflare/forge`.
 */
export const CLOUDFLARE_DYNAMIC_EVALUATORS: Readonly<Record<string, DynamicRiskEvaluator>> =
  Object.freeze({
    "worker-version-upload": (payload, operation) => {
      const reasons: string[] = [];
      let touchesBindings = false;
      let changesUsageModel = false;
      const requestsImmediateDeploy = payload.deploy !== undefined && payload.deploy !== false;
      if (requestsImmediateDeploy) {
        reasons.push("sets deploy query parameter (immediately shifts 100% of traffic)");
      }
      const exposesPreviewUrl = payload.previewsEnabled === true;
      const previewStateKnownDisabled =
        payload.previewsEnabledKnown === true && payload.previewsEnabled === false;
      const previewStateUnknown = !exposesPreviewUrl && !previewStateKnownDisabled;
      if (exposesPreviewUrl) {
        reasons.push(
          "publishes runnable code at a public Version URL because Worker preview URLs are enabled",
        );
      } else if (previewStateUnknown) {
        reasons.push("cannot verify Worker preview URLs are disabled (subdomain state unknown)");
      }
    const hasExportsReconciliation =
      payload.exports !== undefined || payload.exports_reconciliation !== undefined;
    const hasDurableObjectMigrations = payload.migrations !== undefined;
    const mutatesDurableObjects = hasExportsReconciliation || hasDurableObjectMigrations;
    if (hasExportsReconciliation) {
      reasons.push(
        "includes Durable Object exports reconciliation block (can create, rename, or delete namespaces)",
      );
    }
    if (hasDurableObjectMigrations) {
      reasons.push("includes Durable Object migrations block");
    }
      const liveRuntimeKnown = payload.liveRuntimeKnown === true;
      const runtimeChangedSet =
        liveRuntimeKnown && Array.isArray(payload.runtimeChangedKeys)
          ? new Set(payload.runtimeChangedKeys.filter((k): k is string => typeof k === "string"))
          : undefined;
      const clearedRuntimeSet =
        liveRuntimeKnown && Array.isArray(payload.clearedRuntimeKeys)
          ? new Set(payload.clearedRuntimeKeys.filter((k): k is string => typeof k === "string"))
          : undefined;
      const isRuntimeKeyChanged = (key: string): boolean =>
        runtimeChangedSet ? runtimeChangedSet.has(key) : true;
      const isRuntimeKeyCleared = (key: string, rawIsClear: boolean): boolean =>
        clearedRuntimeSet ? clearedRuntimeSet.has(key) : rawIsClear;

      if (payload.keep_bindings !== undefined) {
        touchesBindings = true;
        reasons.push("specifies raw keep_bindings parameter");
      }
      if (payload.keepBindings === false) {
        touchesBindings = true;
        if (liveRuntimeKnown && typeof payload.removedInheritedBindingCount === "number") {
          if (payload.removedInheritedBindingCount > 0) {
            reasons.push(
              `drops ${payload.removedInheritedBindingCount} inherited Worker binding(s) (keepBindings: false)`,
            );
          } else if (Array.isArray(payload.bindings) && payload.bindings.length > 0) {
            reasons.push("replaces Worker binding table (keepBindings: false)");
          } else {
            reasons.push("clears Worker binding table (keepBindings: false)");
          }
        } else {
          reasons.push("may drop inherited Worker bindings (keepBindings: false)");
        }
      } else if (Array.isArray(payload.bindings) && payload.bindings.length > 0) {
        touchesBindings = true;
        reasons.push(`declares ${payload.bindings.length} explicit binding change(s)`);
      } else if (payload.keepBindings !== true) {
        touchesBindings = true;
        reasons.push(
          Array.isArray(payload.bindings)
            ? "declares explicit empty bindings array without keepBindings: true"
            : "omits verified keepBindings: true",
        );
      } else if (liveRuntimeKnown) {
        if (
          typeof payload.removedInheritedBindingCount === "number" &&
          payload.removedInheritedBindingCount > 0
        ) {
          touchesBindings = true;
          reasons.push(
            `inherits removal of ${payload.removedInheritedBindingCount} live Worker binding(s)`,
          );
        }
        if (
          typeof payload.changedInheritedBindingCount === "number" &&
          payload.changedInheritedBindingCount > 0
        ) {
          touchesBindings = true;
          reasons.push(
            `inherits ${payload.changedInheritedBindingCount} live Worker binding change(s)`,
          );
        }
      }
      if (payload.env !== undefined) {
        if (
          typeof payload.env === "object" &&
          payload.env !== null &&
          !Array.isArray(payload.env)
        ) {
          const envKeys = Object.keys(payload.env);
          if (envKeys.length > 0) {
            touchesBindings = true;
            reasons.push(`declares ${envKeys.length} explicit env binding change(s)`);
          } else if (payload.keepBindings !== true && payload.keepBindings !== false) {
            touchesBindings = true;
            reasons.push("declares explicit empty env binding map without keepBindings: true");
          }
        } else {
          touchesBindings = true;
          reasons.push("declares explicit env binding configuration");
        }
      }
    let provisionsCacheZone = false;
    const evaluatedSettingsKeys = new Set<string>();
    const rawCompatibilityDate =
      payload.compatibilityDate !== undefined
        ? payload.compatibilityDate
        : payload.compatibility_date;
    if (rawCompatibilityDate !== undefined && isRuntimeKeyChanged("compatibility_date")) {
      evaluatedSettingsKeys.add("compatibility_date");
      if (
        rawCompatibilityDate === null ||
        (typeof rawCompatibilityDate === "string" && rawCompatibilityDate.trim().length === 0)
      ) {
        if (rawCompatibilityDate === null || isRuntimeKeyCleared("compatibility_date", true)) {
          reasons.push(
            isRuntimeKeyCleared("compatibility_date", true)
              ? "clears compatibility_date"
              : "changes compatibility_date",
          );
        }
      } else if (typeof rawCompatibilityDate === "string") {
        const trimmedDate = rawCompatibilityDate.trim();
        reasons.push(
          COMPATIBILITY_DATE_FORMAT.test(trimmedDate)
            ? `changes compatibility_date (${trimmedDate})`
            : "changes compatibility_date",
        );
      } else {
        reasons.push("changes compatibility_date");
      }
    }
    const rawCompatibilityFlags =
      payload.compatibilityFlags !== undefined
        ? payload.compatibilityFlags
        : payload.compatibility_flags;
    if (rawCompatibilityFlags !== undefined && isRuntimeKeyChanged("compatibility_flags")) {
      evaluatedSettingsKeys.add("compatibility_flags");
      if (Array.isArray(rawCompatibilityFlags)) {
        reasons.push(
          isRuntimeKeyCleared("compatibility_flags", rawCompatibilityFlags.length === 0)
            ? "clears compatibility flags"
            : `sets ${rawCompatibilityFlags.length} compatibility flag(s)`,
        );
      } else {
        reasons.push(
          isRuntimeKeyCleared("compatibility_flags", rawCompatibilityFlags === null)
            ? "clears compatibility flags"
            : "changes compatibility_flags",
        );
      }
    }
    const rawUsageModel =
      payload.usageModel !== undefined ? payload.usageModel : payload.usage_model;
    if (rawUsageModel !== undefined && isRuntimeKeyChanged("usage_model")) {
      evaluatedSettingsKeys.add("usage_model");
      if (
        rawUsageModel === null ||
        (typeof rawUsageModel === "string" && rawUsageModel.trim().length === 0)
      ) {
        if (rawUsageModel === null || isRuntimeKeyCleared("usage_model", true)) {
          changesUsageModel = true;
          reasons.push(
            isRuntimeKeyCleared("usage_model", true)
              ? "clears usage_model"
              : "changes usage_model",
          );
        }
      } else if (typeof rawUsageModel === "string") {
        changesUsageModel = true;
        const trimmedModel = rawUsageModel.trim();
        reasons.push(
          KNOWN_USAGE_MODELS.has(trimmedModel)
            ? `changes usage_model (${trimmedModel})`
            : "changes usage_model",
        );
      } else {
        changesUsageModel = true;
        reasons.push("changes usage_model");
      }
    }

    let unrecognizedChangedCount = 0;
    let unrecognizedClearedCount = 0;
    const recordRuntimeSetting = (key: string, val: unknown): void => {
      if (val === undefined || evaluatedSettingsKeys.has(key)) return;
      if (!isRuntimeKeyChanged(key)) return;
      evaluatedSettingsKeys.add(key);
      if (key === "usage_model") {
        changesUsageModel = true;
      }
      if (
        key === "cache_options" &&
        typeof val === "object" &&
        val !== null &&
        !Array.isArray(val) &&
        (val as Record<string, unknown>).enabled === true
      ) {
        provisionsCacheZone = true;
      }
      const cleared = isRuntimeKeyCleared(key, val === null);
      if (KNOWN_RUNTIME_SETTING_KEYS.has(key)) {
        reasons.push(cleared ? `clears ${key}` : `changes ${key}`);
      } else if (cleared) {
        unrecognizedClearedCount += 1;
      } else {
        unrecognizedChangedCount += 1;
      }
    };
      if (
        typeof payload.settings === "object" &&
        payload.settings !== null &&
        !Array.isArray(payload.settings)
      ) {
        const settingsRecord = payload.settings as Record<string, unknown>;
        for (const key of Object.keys(settingsRecord).toSorted()) {
          recordRuntimeSetting(key, settingsRecord[key]);
        }
      }
      for (const key of Object.keys(payload).toSorted()) {
        if (NON_RUNTIME_UPLOAD_CONTROL_KEYS.has(key)) continue;
        recordRuntimeSetting(key, payload[key]);
      }
      if (liveRuntimeKnown && (runtimeChangedSet || clearedRuntimeSet)) {
        const effectiveSettings =
          typeof payload.effectiveRuntimeSettings === "object" &&
          payload.effectiveRuntimeSettings !== null &&
          !Array.isArray(payload.effectiveRuntimeSettings)
            ? (payload.effectiveRuntimeSettings as Record<string, unknown>)
            : undefined;
        const remainingRuntimeKeys = new Set<string>([
          ...(runtimeChangedSet ?? []),
          ...(clearedRuntimeSet ?? []),
        ]);
        for (const key of [...remainingRuntimeKeys].toSorted()) {
          if (evaluatedSettingsKeys.has(key)) continue;
          const val = effectiveSettings?.[key];
          const cleared = isRuntimeKeyCleared(key, val === null || val === undefined);
          evaluatedSettingsKeys.add(key);
          if (key === "compatibility_date") {
            reasons.push(
              cleared
                ? "clears compatibility_date"
                : typeof val === "string" && COMPATIBILITY_DATE_FORMAT.test(val.trim())
                  ? `inherits compatibility_date (${val.trim()})`
                  : "inherits compatibility_date change",
            );
          } else if (key === "compatibility_flags") {
            reasons.push(
              cleared
                ? "clears compatibility_flags"
                : Array.isArray(val) && val.length > 0
                  ? `inherits compatibility_flags (${val.length} flag(s))`
                  : "inherits compatibility_flags change",
            );
          } else if (key === "usage_model") {
            changesUsageModel = true;
            reasons.push(
              cleared
                ? "clears usage_model"
                : typeof val === "string" && KNOWN_USAGE_MODELS.has(val.trim())
                  ? `inherits usage_model (${val.trim()})`
                  : "inherits usage_model change",
            );
          } else {
            if (
              key === "cache_options" &&
              typeof val === "object" &&
              val !== null &&
              !Array.isArray(val) &&
              (val as Record<string, unknown>).enabled === true
            ) {
              provisionsCacheZone = true;
            }
            if (KNOWN_RUNTIME_SETTING_KEYS.has(key)) {
              reasons.push(cleared ? `clears ${key}` : `inherits ${key} change`);
            } else if (cleared) {
              unrecognizedClearedCount += 1;
            } else {
              unrecognizedChangedCount += 1;
            }
          }
        }
      }
      if (unrecognizedChangedCount > 0) {
        reasons.push(`changes ${unrecognizedChangedCount} unrecognized runtime setting(s)`);
      }
      if (unrecognizedClearedCount > 0) {
        reasons.push(`clears ${unrecognizedClearedCount} unrecognized runtime setting(s)`);
      }
      if (Array.isArray(payload.unmodeledDroppedKeys) && payload.unmodeledDroppedKeys.length > 0) {
        const dropped = payload.unmodeledDroppedKeys.filter(
          (k): k is string => typeof k === "string" && k.length > 0,
        );
        if (dropped.length > 0) {
          const knownDropped = dropped.filter((k) => KNOWN_RUNTIME_SETTING_KEYS.has(k));
          const unknownDroppedCount = dropped.length - knownDropped.length;
          const parts: string[] = [...knownDropped];
          if (unknownDroppedCount > 0) {
            parts.push(`${unknownDroppedCount} unrecognized setting(s)`);
          }
          reasons.push(`drops non-round-trippable live setting(s) (${parts.join(", ")})`);
        }
      }

    if (reasons.length === 0) {
      return {};
    }
    const requiresAwaitDecision =
      requestsImmediateDeploy ||
      exposesPreviewUrl ||
      previewStateUnknown ||
      mutatesDurableObjects ||
      provisionsCacheZone;
      const actionTagOverride = requestsImmediateDeploy
        ? operation?.actionTags.includes("worker.resource.version.deploy")
          ? "worker.resource.version.deploy"
          : operation?.actionTags.includes("worker.version.upload_config")
            ? "worker.version.upload_config"
            : "worker.resource.version.deploy"
        : operation?.actionTags.includes("worker.resource.version.create_config")
          ? "worker.resource.version.create_config"
          : "worker.version.upload_config";
      return {
        actionTagOverride,
        forbidAutoApprove: true,
        ...(requiresAwaitDecision ? { forceAwaitDecision: true } : {}),
        riskOverrides: {
          effect: mutatesDurableObjects ? "destructive" : "modify",
          ...(touchesBindings ? { permissionChange: true } : {}),
          ...(changesUsageModel || requestsImmediateDeploy ? { costImpact: "metered" } : {}),
          ...(requestsImmediateDeploy || exposesPreviewUrl || previewStateUnknown
            ? { dataExposure: "public" }
            : {}),
        },
        reason: `Version upload ${reasons.join(", ")}; manual approval required.`,
      };
    },
    "observability-telemetry-query": (payload) => {
      if (payload.dry === true) {
        return { resolvedAccess: "read" };
      }
      return {
        forbidAutoApprove: true,
        forceAwaitDecision: true,
        reason:
          "Telemetry query without dry: true persists a saved query in Cloudflare Observability; manual approval required.",
      };
    },
  });

/** Bound policy catalog resolver for Forge-compiled `CF_SLICES`, `CF_OPERATIONS`, and `CF_ACTIONS`. */
export const {
  getCompiledActionPolicy,
  resolveActionPolicy,
  resolveActionPolicyHints,
  getCompiledSlice,
  getCompiledOperation,
  evaluateCompiledOperationPolicy,
} = createPolicyCatalogResolver({
  slices: CF_SLICES,
  operations: CF_OPERATIONS,
  actions: CF_ACTIONS,
  evaluators: CLOUDFLARE_DYNAMIC_EVALUATORS,
});
