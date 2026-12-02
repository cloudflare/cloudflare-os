import type { UserModelEntitlement } from "./storage-schema/user-storage.js";
import { createWorkshopLogger } from "./observability";

const logger = createWorkshopLogger("workshop.model-entitlement");

// The raw values already reported as invalid, so each is logged once per isolate rather than on
// every sign-up that reads it.
const reportedInvalidDenial = new Set<unknown>();

/**
 * Whether a new non-admin account is created with no model access, waiting for an admin to assign
 * it a policy (DENY_NEW_ACCOUNT_MODELS, "on" or "off", off while unset).
 *
 * Env-driven, beside ADMINS, so a compromised admin session cannot turn gated registration off.
 *
 * Note which way this one fails: unlike the admin bounds in admin-access.ts, an unrecognised value
 * leaves it **off**, the less restrictive setting. On a deployment that never configured per-user
 * limits -- which is every deployment by default, and the whole integration suite -- failing to
 * "on" would deny every new sign-up a model they themselves added, with no admin to appeal to. The
 * restriction that must fail closed is the policy itself, and an assigned policy does.
 */
export function denyNewAccountModels(env: Cloudflare.Env): boolean {
  const raw: unknown = env.DENY_NEW_ACCOUNT_MODELS;
  // Never String(raw): that reads a JSON binding of ["on"] as "on" and of [] as blank, and throws
  // for an object whose toString is not a function.
  const value = typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
  if (raw === undefined || raw === null || value === "" || value === "off") return false;
  if (value === "on") return true;

  if (!reportedInvalidDenial.has(raw)) {
    reportedInvalidDenial.add(raw);
    logger.error(
        "DENY_NEW_ACCOUNT_MODELS is not on or off, so new accounts keep deployment defaults",
        { event: "model.entitlement.config.invalid" });
  }
  return false;
}

/** Bounds on a stored policy, not default grants or a deployment's usage allowance. */
export const MAX_ENTITLEMENT_MODELS = 500;
export const MAX_ENTITLEMENT_MODEL_ID_LENGTH = 200;
export const MAX_ENTITLEMENT_DAILY_CALLS = 1_000_000;
/** The largest allowance an admin may assign, in US dollars. */
export const MAX_ENTITLEMENT_SPEND_USD = 1_000_000;

/**
 * Validate before writing and copy only policy fields. Null explicitly clears the policy;
 * an empty allowlist is a policy that denies every model, not a request to clear it.
 * This is not an authorization or catalog check: the admin facade must perform those separately.
 */
export function sanitizeModelEntitlement(value: UserModelEntitlement | null): UserModelEntitlement | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid model entitlement.");
  }
  const { allowedModelIds, dailyCallLimit } = value;
  if (!Array.isArray(allowedModelIds) || allowedModelIds.length > MAX_ENTITLEMENT_MODELS) {
    throw new TypeError("Invalid allowed model IDs.");
  }
  // Iteration, rather than Array.some(), also rejects holes in a sparse array.
  for (const id of allowedModelIds) {
    // \p{Cc} names every Unicode control character (C0, DEL and C1) without spelling the code
    // points out, which would trip no-control-regex.
    if (typeof id !== "string" || id.length === 0 || id.length > MAX_ENTITLEMENT_MODEL_ID_LENGTH ||
        id.trim() !== id || /\p{Cc}/u.test(id)) {
      throw new TypeError("Invalid allowed model IDs.");
    }
  }
  if (new Set(allowedModelIds).size !== allowedModelIds.length) {
    throw new TypeError("Duplicate allowed model IDs.");
  }
  if (!Number.isSafeInteger(dailyCallLimit) || dailyCallLimit < 0 ||
      dailyCallLimit > MAX_ENTITLEMENT_DAILY_CALLS) {
    throw new TypeError("Daily call limit must be a whole number from 0 to 1,000,000.");
  }
  // Absent, rather than null, on a policy stored before the allowance existed: that account's
  // spend is uncapped, which is what it has been all along, and an admin opts it in.
  const { spendLimitUsd = null } = value;
  if (spendLimitUsd !== null &&
      (typeof spendLimitUsd !== "number" || !Number.isFinite(spendLimitUsd) ||
       spendLimitUsd < 0 || spendLimitUsd > MAX_ENTITLEMENT_SPEND_USD)) {
    throw new TypeError("Spend allowance must be null, or a number of dollars from 0 to 1,000,000.");
  }
  return {
    allowedModelIds: [...allowedModelIds],
    dailyCallLimit,
    // Rounded to the cent, so a policy round-trips through the editor unchanged and an audit
    // record does not record a difference no one asked for.
    spendLimitUsd: spendLimitUsd === null ? null : Math.round(spendLimitUsd * 100) / 100,
  };
}

/** Why a model request was refused by the account's policy, rather than by a failure. */
export type ModelEntitlementRefusal =
    "MODEL_NOT_ENTITLED" | "MODEL_QUOTA_EXHAUSTED" | "MODEL_ALLOWANCE_SPENT";

/**
 * A policy refusal from UserDurableObject.consumeModelRequest(): ordinary control flow, not an
 * incident. Carries the refusal so a caller can report it as a limit rather than an error, and
 * reaches a user as `message` (overseer turns it into a usage_limit failure).
 */
export class ModelEntitlementError extends Error {
  readonly refusal: ModelEntitlementRefusal;

  constructor(refusal: ModelEntitlementRefusal, resetAt?: string) {
    super(refusal === "MODEL_NOT_ENTITLED"
        ? "This model is not enabled for your account."
        : refusal === "MODEL_ALLOWANCE_SPENT"
          ? "Your account has used its model spending allowance. Ask an administrator to raise it."
          : `You have reached your daily model request limit.${
              resetAt === undefined ? "" : ` It resets at ${resetAt}.`}`);
    this.name = "ModelEntitlementError";
    this.refusal = refusal;
  }
}

/**
 * Whether `value` is a policy refusal, including one that crossed a Durable Object boundary: RPC
 * keeps an error's `name` and `message` but not its class or its own properties, so the name is
 * what a caller in another object can match on.
 */
export function isModelEntitlementRefusal(value: unknown): value is Error {
  return value instanceof Error && value.name === "ModelEntitlementError";
}
