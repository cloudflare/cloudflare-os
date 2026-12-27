/** Turns failed Cloudflare writes into the errors the action journal expects. */
import {
  classifyPreDispatchToActionError,
  type MutationErrorAdapter,
  runMutationWithOutcome,
} from "./transport-policy";
import {
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchRequestError,
  CloudflareResponseBodyReadError,
  isConfirmedNotFound,
  isConfirmedPermissionRefusal,
} from "./cloudflare-client";
import { CLOUDFLARE_ROUTING_FAILURE_CODES, CloudflareUpstreamError } from "./metadata/remediation";

const CLOUDFLARE_ERRORS: MutationErrorAdapter = {
  extractUpstreamError(err) {
    if (err instanceof CloudflareResponseBodyReadError) {
      return {
        httpStatus: err.status,
        agentMessage: err.message,
        explicitRateLimit: err.status === 429,
        unconfirmedNotFound: err.status === 404,
        unreadableErrorBody: true,
      };
    }
    if (!(err instanceof CloudflareUpstreamError)) return null;
    const { classification, explicitEnvelopeFailure } = err;
    return {
      httpStatus: classification.httpStatus,
      agentMessage: err.toAgentErrorMessage(),
      explicitRateLimit: classification.kind === "rate_limited",
      explicitRefusal: explicitEnvelopeFailure,
      confirmedPermissionRefusal: isConfirmedPermissionRefusal(classification),
      // Reconnecting fixes this, so it must not end the approval even on a 403.
      rejectedCredential:
        classification.kind === "authentication_failed" && classification.confidence === "exact-code",
      interstitialChallenge: err.interstitialChallenge,
      // Without an error envelope, a 403 may come from the edge, not the API. With
      // more codes than we read, one of the rest may be a rate limit.
      unreadableErrorBody: !explicitEnvelopeFailure || classification.codesTruncated === true,
      routingFailure: classification.codes.some((code) =>
        CLOUDFLARE_ROUTING_FAILURE_CODES.has(code),
      ),
      unconfirmedNotFound:
        classification.httpStatus === 404 &&
        classification.kind === "resource_not_found" &&
        !isConfirmedNotFound(classification, explicitEnvelopeFailure),
    };
  },
  isAuthUnavailable: (err) => err instanceof CloudflareAuthUnavailableError,
  isPreDispatchRefusal: (err) => err instanceof CloudflarePreDispatchRequestError,
  unknownOutcomeMessage:
    "Cloudflare may have applied the change; check the live state before submitting again.",
};

/** Converts an error from a read made before a write, such as a drift check. */
export function classifyCloudflarePreDispatchError(err: unknown): Error {
  return classifyPreDispatchToActionError(err, CLOUDFLARE_ERRORS);
}

/** Runs one Cloudflare write inside `apply()` and reports what its failure means. */
export function runCloudflareMutation<T>(
  op: () => Promise<T>,
  options?: { readonly forbiddenMessage?: string },
): Promise<T> {
  return runMutationWithOutcome(op, { ...CLOUDFLARE_ERRORS, ...options });
}
