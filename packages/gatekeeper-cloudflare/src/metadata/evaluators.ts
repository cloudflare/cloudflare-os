import {
  createPolicyCatalogResolver,
  type DynamicRiskEvaluator,
  type PolicyCatalogResolver,
} from "@gadgets/gatekeeper-kit/policy";
import { CF_ACTIONS, CF_OPERATIONS, CF_SLICES } from "./generated/cf-catalog.js";

/**
 * Built-in Cloudflare `DynamicRiskEvaluator` registry referenced by name from
 * `policy.config.ts` (`quirks.dynamicEvaluator`), compiled into
 * `src/metadata/generated/cf-catalog.ts` via `@cloudflare/forge`.
 */
export const CLOUDFLARE_DYNAMIC_EVALUATORS: Readonly<Record<string, DynamicRiskEvaluator>> =
  Object.freeze({
    "observability-telemetry-query": (payload) => {
      if (payload.dry === true) {
        return { resolvedAccess: "read" };
      }
      return {
        forbidAutoApprove: true,
        forceAwaitDecision: true,
        reason:
          "Telemetry query without dry: true runs the query and persists its telemetry results in Cloudflare Observability; manual approval required.",
      };
    },
  });

/**
 * Bound policy resolver over the compiled Cloudflare catalog with built-in
 * dynamic evaluators (`CF_SLICES`, `CF_OPERATIONS`, `CF_ACTIONS`).
 */
export const cfPolicyResolver: PolicyCatalogResolver = createPolicyCatalogResolver({
  slices: CF_SLICES,
  operations: CF_OPERATIONS,
  actions: CF_ACTIONS,
  evaluators: CLOUDFLARE_DYNAMIC_EVALUATORS,
});
