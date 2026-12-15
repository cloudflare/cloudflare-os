/**
 * Cloudflare-specific dynamic risk evaluators and bound catalog policy helpers.
 *
 * The generic evaluation/escalation engine lives in `./overlay-policy.js`; this module
 * registers the Cloudflare `x-gatekeeper.quirks.dynamicEvaluator` hooks and binds the
 * Forge-compiled `CF_SLICES` / `CF_OPERATIONS` / `CF_ACTIONS` tables.
 */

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

/**
 * Cloudflare dynamic risk evaluators referenced by `x-gatekeeper.quirks.dynamicEvaluator`.
 *
 * Each evaluator returns `DynamicRiskEscalation` to escalate beyond the static Forge
 * policy floor (or resolve `"dynamic"` access to `"read"` vs `"write"`).
 */
export const CLOUDFLARE_DYNAMIC_EVALUATORS: Readonly<Record<string, DynamicRiskEvaluator>> =
  Object.freeze({
    "observability-telemetry-query": (payload) => {
      // `POST /workers/observability/telemetry/query` is read-only ONLY when `dry === true`.
      // Omitting `dry` or setting `dry: false` persists both the query definition and its
      // results in Cloudflare Observability (`dry === false` is the upstream default).
      if (payload?.dry === true) {
        return { resolvedAccess: "read" };
      }
      return {
        resolvedAccess: "write",
        autoApprovable: false,
        reason:
          "Telemetry query without dry: true runs the query and persists both the saved query definition and its telemetry results in Cloudflare Observability; manual approval required.",
      };
    },
  });

/**
 * Bound policy catalog resolver for Forge-compiled `CF_SLICES`, `CF_OPERATIONS`,
 * and `CF_ACTIONS`.
 */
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
