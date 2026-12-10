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

function isValidRuntimeKeyList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((k) => typeof k === "string" && k.trim().length > 0);
}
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
  "deploy",
  "keepBindings",
  "keep_bindings",
  "bindings_inherit",
  "keep_assets",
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
  "liveAssetsKnown",
  "hasLiveAssets",
  "liveBindingsKnown",
  "hasLiveBindings",
  "runtimeChangedKeys",
  "clearedRuntimeKeys",
  "effectiveRuntimeSettings",
  "removedInheritedBindingCount",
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
 * Version upload fields that Cloudflare's `/settings` endpoint does not expose
 * reliably and that multipart OpenAPI schemas omit even though Wrangler accepts
 * them. Supplying them must always require manual approval regardless of
 * `runtimeChangedKeys`.
 */
const ALWAYS_UNREADABLE_UPLOAD_WRITE_FIELDS = new Set<string>([
  "assets",
  "containers",
  "exports",
  "migrations",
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
    const supportsMultipartUpload =
      operation?.requestMediaTypes.some((m) => m.toLowerCase().includes("multipart/form-data")) ??
      false;
    const isJsonVersionCreate =
      operation !== undefined &&
      !supportsMultipartUpload &&
      (operation.requestMediaTypes.some((m) => m.toLowerCase().includes("application/json")) ||
        operation.key === "POST /accounts/{account_id}/workers/workers/{worker_id}/versions");
    const liveRuntimeKnown = payload.liveRuntimeKnown === true;
    if (!liveRuntimeKnown) {
      reasons.push(
        "cannot verify live runtime settings before full-replace upload (liveRuntimeKnown is not true)",
      );
    }
    if (isJsonVersionCreate) {
      if (payload.keep_assets === false) {
        reasons.push("drops inherited static assets (keep_assets: false)");
      } else if (payload.keep_assets !== undefined && payload.keep_assets !== true) {
        reasons.push("specifies non-boolean keep_assets parameter");
      }
      if (payload.liveAssetsKnown !== true) {
        reasons.push(
          "cannot verify whether Worker has static assets before JSON version create (liveAssetsKnown is not true)",
        );
      } else if (payload.hasLiveAssets !== false) {
        reasons.push(
          "JSON version create does not support keep_assets and cannot preserve existing static assets automatically",
        );
      }
    } else if (payload.keep_assets === false) {
      reasons.push("drops inherited static assets (keep_assets: false)");
    } else if (payload.keep_assets !== undefined && payload.keep_assets !== true) {
      reasons.push("specifies non-boolean keep_assets parameter");
    } else if (payload.keep_assets !== true) {
      if (payload.liveAssetsKnown === true && payload.hasLiveAssets === true) {
        reasons.push(
          "drops inherited static assets (omits keep_assets: true while Worker has static assets)",
        );
      } else if (!(payload.liveAssetsKnown === true && payload.hasLiveAssets === false)) {
        reasons.push(
          "cannot verify static assets preservation before full-replace upload (set keep_assets: true or verify liveAssetsKnown with hasLiveAssets: false)",
        );
      }
    }
    const validRuntimeChangedKeys = isValidRuntimeKeyList(payload.runtimeChangedKeys)
      ? payload.runtimeChangedKeys
      : undefined;
    const validClearedRuntimeKeys = isValidRuntimeKeyList(payload.clearedRuntimeKeys)
      ? payload.clearedRuntimeKeys
      : undefined;
    if (liveRuntimeKnown && (!validRuntimeChangedKeys || !validClearedRuntimeKeys)) {
      reasons.push(
        "cannot verify live runtime settings diff before full-replace upload (runtimeChangedKeys and clearedRuntimeKeys must be string arrays)",
      );
    }
    const runtimeChangedSet =
      liveRuntimeKnown && validRuntimeChangedKeys
        ? new Set<string>(validRuntimeChangedKeys)
        : undefined;
    const clearedRuntimeSet =
      liveRuntimeKnown && validClearedRuntimeKeys
        ? new Set<string>(validClearedRuntimeKeys)
        : undefined;
    const isRuntimeKeyChanged = (key: string): boolean =>
      runtimeChangedSet ? runtimeChangedSet.has(key) : true;
    const isRuntimeKeyCleared = (key: string, rawIsClear: boolean): boolean =>
      clearedRuntimeSet ? clearedRuntimeSet.has(key) : rawIsClear;

      if (payload.keep_bindings !== undefined) {
        touchesBindings = true;
        reasons.push("specifies raw keep_bindings parameter");
      }
      if (payload.bindings_inherit !== undefined) {
        if (isJsonVersionCreate) {
          touchesBindings = true;
          reasons.push("specifies bindings_inherit on JSON version create endpoint");
        } else if (payload.bindings_inherit !== "strict") {
          touchesBindings = true;
          reasons.push('specifies non-"strict" bindings_inherit value');
        }
      } else if (!isJsonVersionCreate && payload.keepBindings === true) {
        touchesBindings = true;
        reasons.push(
          'omits bindings_inherit: "strict" while relying on binding inheritance (keepBindings: true)',
        );
      }
      if (isJsonVersionCreate) {
        if (payload.liveBindingsKnown !== true) {
          touchesBindings = true;
          reasons.push(
            "cannot verify whether Worker has existing bindings before JSON version create (liveBindingsKnown is not true)",
          );
        } else if (payload.hasLiveBindings !== false) {
          touchesBindings = true;
          reasons.push(
            "JSON version create does not support keep_bindings and cannot preserve existing bindings automatically",
          );
        }
      } else if (payload.keepBindings === true) {
        if (payload.liveBindingsKnown !== true) {
          touchesBindings = true;
          reasons.push(
            "cannot verify inherited Worker bindings before full-replace upload (liveBindingsKnown is not true)",
          );
        } else if (payload.removedInheritedBindingCount === undefined) {
          touchesBindings = true;
          reasons.push(
            "cannot verify whether full-replace upload drops inherited Worker bindings (removedInheritedBindingCount is missing)",
          );
        }
      }
      const hasPositiveRemovedBindingCount =
        typeof payload.removedInheritedBindingCount === "number" &&
        Number.isFinite(payload.removedInheritedBindingCount) &&
        payload.removedInheritedBindingCount > 0;
      if (hasPositiveRemovedBindingCount) {
        touchesBindings = true;
        reasons.push(
          `drops ${payload.removedInheritedBindingCount as number} inherited Worker binding(s)${payload.keepBindings === false ? " (keepBindings: false)" : ""}`,
        );
      } else if (
        payload.removedInheritedBindingCount !== undefined &&
        (typeof payload.removedInheritedBindingCount !== "number" ||
          !Number.isFinite(payload.removedInheritedBindingCount) ||
          payload.removedInheritedBindingCount < 0)
      ) {
        touchesBindings = true;
        reasons.push("specifies invalid removedInheritedBindingCount value");
      }
      if (payload.keepBindings === false) {
        touchesBindings = true;
        if (!hasPositiveRemovedBindingCount) {
          if (liveRuntimeKnown && payload.removedInheritedBindingCount === 0) {
            if (Array.isArray(payload.bindings) && payload.bindings.length > 0) {
              reasons.push("replaces Worker binding table (keepBindings: false)");
            } else {
              reasons.push("clears Worker binding table (keepBindings: false)");
            }
          } else {
            reasons.push("may drop inherited Worker bindings (keepBindings: false)");
          }
        }
      } else if (payload.keepBindings !== true) {
        touchesBindings = true;
        reasons.push("omits verified keepBindings: true");
      }

      if (Array.isArray(payload.bindings)) {
        if (payload.bindings.length > 0) {
          touchesBindings = true;
          reasons.push(`declares ${payload.bindings.length} explicit binding change(s)`);
        } else if (payload.keepBindings !== true && payload.keepBindings !== false) {
          touchesBindings = true;
          reasons.push("declares explicit empty bindings array without keepBindings: true");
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
      const unreadableWriteFields = new Set([
        ...ALWAYS_UNREADABLE_UPLOAD_WRITE_FIELDS,
        ...(operation?.stateMapping?.fullReplaceProjection?.unreadableWriteFields ?? []),
      ]);
    const evaluatedSettingsKeys = new Set<string>();
    const rawCompatibilityDate =
      payload.compatibilityDate !== undefined
        ? payload.compatibilityDate
        : payload.compatibility_date;
    if (rawCompatibilityDate !== undefined && isRuntimeKeyChanged("compatibility_date")) {
      if (
        rawCompatibilityDate === null ||
        (typeof rawCompatibilityDate === "string" && rawCompatibilityDate.trim().length === 0)
      ) {
        if (rawCompatibilityDate === null || isRuntimeKeyCleared("compatibility_date", true)) {
          evaluatedSettingsKeys.add("compatibility_date");
          reasons.push(
            isRuntimeKeyCleared("compatibility_date", true)
              ? "clears compatibility_date"
              : "changes compatibility_date",
          );
        }
      } else if (typeof rawCompatibilityDate === "string") {
        evaluatedSettingsKeys.add("compatibility_date");
        const trimmedDate = rawCompatibilityDate.trim();
        reasons.push(
          COMPATIBILITY_DATE_FORMAT.test(trimmedDate)
            ? `changes compatibility_date (${trimmedDate})`
            : "changes compatibility_date",
        );
      } else {
        evaluatedSettingsKeys.add("compatibility_date");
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
      if (
        rawUsageModel === null ||
        (typeof rawUsageModel === "string" && rawUsageModel.trim().length === 0)
      ) {
        if (rawUsageModel === null || isRuntimeKeyCleared("usage_model", true)) {
          evaluatedSettingsKeys.add("usage_model");
          changesUsageModel = true;
          reasons.push(
            isRuntimeKeyCleared("usage_model", true)
              ? "clears usage_model"
              : "changes usage_model",
          );
        }
      } else if (typeof rawUsageModel === "string") {
        evaluatedSettingsKeys.add("usage_model");
        changesUsageModel = true;
        const trimmedModel = rawUsageModel.trim();
        reasons.push(
          KNOWN_USAGE_MODELS.has(trimmedModel)
            ? `changes usage_model (${trimmedModel})`
            : "changes usage_model",
        );
      } else {
        evaluatedSettingsKeys.add("usage_model");
        changesUsageModel = true;
        reasons.push("changes usage_model");
      }
    }

    let unrecognizedChangedCount = 0;
    let unrecognizedClearedCount = 0;
      const recordRuntimeSetting = (key: string, val: unknown): void => {
        if (val === undefined || evaluatedSettingsKeys.has(key)) return;
        const isKnownKey = KNOWN_RUNTIME_SETTING_KEYS.has(key);
        const isUnreadableWriteField = unreadableWriteFields.has(key);
        // Only skip unchanged keys when the evaluator recognizes them and the
        // live settings read actually observes them; unmodeled keys and
        // unreadable write fields must fail closed even when liveRuntimeKnown
        // is true and runtimeChangedKeys / clearedRuntimeKeys are empty.
        if (isKnownKey && !isUnreadableWriteField && !isRuntimeKeyChanged(key)) return;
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
    for (const key of Object.keys(payload).toSorted()) {
      if (NON_RUNTIME_UPLOAD_CONTROL_KEYS.has(key)) continue;
      recordRuntimeSetting(key, payload[key]);
    }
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
      const effectiveSettings =
        typeof payload.effectiveRuntimeSettings === "object" &&
        payload.effectiveRuntimeSettings !== null &&
        !Array.isArray(payload.effectiveRuntimeSettings)
          ? (payload.effectiveRuntimeSettings as Record<string, unknown>)
          : undefined;
      if (effectiveSettings) {
        for (const key of Object.keys(effectiveSettings).toSorted()) {
          if (!KNOWN_RUNTIME_SETTING_KEYS.has(key) || unreadableWriteFields.has(key)) {
            recordRuntimeSetting(key, effectiveSettings[key]);
          }
        }
      }
      if (liveRuntimeKnown && (runtimeChangedSet || clearedRuntimeSet)) {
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
          if (cleared) {
            reasons.push("clears compatibility_date");
          } else if (typeof val === "string" && COMPATIBILITY_DATE_FORMAT.test(val.trim())) {
            reasons.push(`changes compatibility_date (${val.trim()})`);
          } else {
            reasons.push("changes compatibility_date");
          }
        } else if (key === "compatibility_flags") {
          if (cleared) {
            reasons.push("clears compatibility_flags");
          } else if (Array.isArray(val) && val.length > 0) {
            reasons.push(`sets ${val.length} compatibility flag(s)`);
          } else {
            reasons.push("changes compatibility_flags");
          }
        } else if (key === "usage_model") {
          changesUsageModel = true;
          if (cleared) {
            reasons.push("clears usage_model");
          } else if (typeof val === "string" && KNOWN_USAGE_MODELS.has(val.trim())) {
            reasons.push(`changes usage_model (${val.trim()})`);
          } else {
            reasons.push("changes usage_model");
          }
        } else if (key === "cache_options") {
          if (
            typeof val === "object" &&
            val !== null &&
            !Array.isArray(val) &&
            (val as Record<string, unknown>).enabled === true
          ) {
            provisionsCacheZone = true;
          }
          reasons.push(cleared ? "clears cache_options" : "changes cache_options");
        } else if (KNOWN_RUNTIME_SETTING_KEYS.has(key)) {
          reasons.push(cleared ? `clears ${key}` : `changes ${key}`);
        } else if (cleared) {
          unrecognizedClearedCount += 1;
        } else {
          unrecognizedChangedCount += 1;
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
  "worker-script-delete": (payload, operation) => {
    if (payload.force !== true) {
      return {};
    }
    const actionTagOverride = operation?.actionTags.includes("worker.script.force_delete")
      ? "worker.script.force_delete"
      : operation?.actionTags.includes("worker.resource.force_delete")
        ? "worker.resource.force_delete"
        : undefined;
    return {
      ...(actionTagOverride ? { actionTagOverride } : {}),
      forbidAutoApprove: true,
      forceAwaitDecision: true,
      riskOverrides: {
        effect: "destructive",
        reversibility: "irreversible",
        blastRadius: "account",
      },
      reason:
        "Forced deletion removes the Worker even when other Workers reference it via service bindings or Durable Object namespaces, leaving cross-Worker bindings broken and deleting referenced Durable Object namespaces.",
    };
  },

  "observability-telemetry-query": (payload) => {
    if (payload.dry === true) {
      return { resolvedAccess: "read" };
    }
    return {
      forbidAutoApprove: true,
      forceAwaitDecision: true,
      reason: "Telemetry query without dry: true runs the query and persists both the saved query definition and its telemetry results in Cloudflare Observability; manual approval required.",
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
