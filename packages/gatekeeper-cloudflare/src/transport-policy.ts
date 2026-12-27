/**
 * Decides what a failed write means for the action journal. A provider error on
 * a write is not enough to say whether the write happened, and retrying one that
 * did applies it twice.
 */
import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";

/**
 * How the action journal should treat a failed write:
 * - `"retryable"`: nothing was applied, so the action returns to pending.
 * - `"refused"`: nothing was applied and a retry cannot help (`ActionApplyError`).
 * - `"unknown"`: the write may have been applied (`ActionOutcomeUnknownError`).
 */
export type MutationOutcome = "retryable" | "refused" | "unknown";

/** What a provider adapter could establish about an upstream error response. */
export interface UpstreamFailure {
  readonly httpStatus: number;
  /** Text safe to store in the journal. Omit it to use a fixed message. */
  readonly agentMessage?: string;
  /** The provider reported a rate limit, whatever the HTTP status. */
  readonly explicitRateLimit?: boolean;
  /** The provider's own error body says it rejected the request. */
  readonly explicitRefusal?: boolean;
  /** An exact error code says the credential lacks permission. */
  readonly confirmedPermissionRefusal?: boolean;
  /** An exact error code says the credential was rejected, whatever the HTTP status. */
  readonly rejectedCredential?: boolean;
  /** An edge or WAF challenge answered instead of the provider API. */
  readonly interstitialChallenge?: boolean;
  /** The body could not be read or parsed in full, so it may hide the real reason. */
  readonly unreadableErrorBody?: boolean;
  /** The provider's gateway could not route the request. */
  readonly routingFailure?: boolean;
  /** A 404 that does not prove the resource is missing. */
  readonly unconfirmedNotFound?: boolean;
}

/** Provider callbacks for `runMutationWithOutcome` and `classifyPreDispatchToActionError`. */
export interface MutationErrorAdapter {
  /**
   * Describes an upstream error response, or returns null for any other error.
   * Before a write, an error that returns null keeps its own message, so every
   * provider error whose text is unsafe to show must be recognised here.
   */
  extractUpstreamError(err: unknown): UpstreamFailure | null;
  /** True when no credential could be obtained, so nothing was sent. */
  isAuthUnavailable?(err: unknown): boolean;
  /** True when the request was refused locally, with a message safe to store. */
  isPreDispatchRefusal?(err: unknown): boolean;
  /** Replaces the message of a confirmed 403 permission refusal. */
  readonly forbiddenMessage?: string;
  /** Message for a write whose outcome is unknown. */
  readonly unknownOutcomeMessage?: string;
}

/**
 * True when an HTTP status on a write leaves its outcome unknown. A 2xx counts
 * unless the body is an explicit refusal, because callers only ask about replies
 * they could not accept. Remediation text and the journal both use this, so they
 * cannot disagree about whether a retry is safe.
 */
export function isOutcomeUnknownStatus(status: number, explicitRefusal = false): boolean {
  if (status === 202 || status === 408 || status >= 500) return true;
  if (status >= 300 && status < 400) return true;
  return status < 300 && !explicitRefusal;
}

/**
 * Classifies an upstream error response to a write that was sent. A 4xx other
 * than 408 is the provider rejecting the request, even if its body is unreadable.
 */
export function classifyMutationOutcome(failure: UpstreamFailure): MutationOutcome {
  const { httpStatus: status } = failure;
  if (failure.interstitialChallenge) return "retryable";
  // Before the provider's own codes: a 5xx carrying a rate-limit code may still
  // follow a write that was applied.
  if (
    isOutcomeUnknownStatus(status, Boolean(failure.explicitRefusal || failure.explicitRateLimit))
  ) {
    return "unknown";
  }
  if (failure.confirmedPermissionRefusal) return "refused";
  if (
    failure.routingFailure ||
    failure.unconfirmedNotFound ||
    failure.explicitRateLimit ||
    failure.rejectedCredential ||
    status === 401 ||
    status === 429
  ) {
    return "retryable";
  }
  // A 403, or a refusal whose body was only partly read, can be a rate limit that
  // only the unread part would have said.
  if (failure.unreadableErrorBody && (status === 403 || failure.explicitRefusal)) return "retryable";
  return "refused";
}

/**
 * Classifies an upstream error response to a read made before the write was
 * sent, such as a drift check. Nothing was applied, so it is never `"unknown"`.
 */
export function classifyPreDispatchOutcome(
  failure: UpstreamFailure,
): Exclude<MutationOutcome, "unknown"> {
  const { httpStatus: status } = failure;
  if (failure.interstitialChallenge) return "retryable";
  if (failure.confirmedPermissionRefusal && status < 500) return "refused";
  if (
    failure.unreadableErrorBody ||
    failure.routingFailure ||
    failure.unconfirmedNotFound ||
    failure.explicitRateLimit ||
    failure.rejectedCredential ||
    status === 401 ||
    status === 408 ||
    status === 429 ||
    status >= 500
  ) {
    return "retryable";
  }
  return status >= 400 || failure.explicitRefusal ? "refused" : "retryable";
}

function asError(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

// Agents and approvers read this message, so it never falls back to the
// original error, which can quote the provider's response.
function upstreamError(failure: UpstreamFailure, err: unknown, refused: boolean, override?: string) {
  const message =
    override ?? failure.agentMessage ?? `The provider returned HTTP ${failure.httpStatus}.`;
  return new (refused ? ActionApplyError : Error)(message, { cause: err });
}

/** Converts an error thrown before a write was sent into the error `apply()` should throw. */
export function classifyPreDispatchToActionError(
  err: unknown,
  adapter: MutationErrorAdapter,
): Error {
  if (adapter.isPreDispatchRefusal?.(err)) {
    return new ActionApplyError(asError(err).message, { cause: err });
  }
  const failure = adapter.extractUpstreamError(err);
  // The adapter recognizes every provider error, so this message is our own.
  if (!failure) return asError(err);
  return upstreamError(failure, err, classifyPreDispatchOutcome(failure) === "refused");
}

/**
 * Runs one upstream write and throws the error its outcome calls for. Use it on
 * an action with `claimBeforeApply`: without the claim, a restart between the
 * write and the journal entry leaves the action pending, and it can run twice.
 */
export async function runMutationWithOutcome<T>(
  op: () => Promise<T>,
  adapter: MutationErrorAdapter,
): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (err instanceof ActionApplyError || err instanceof ActionOutcomeUnknownError) throw err;
    if (adapter.isAuthUnavailable?.(err)) throw err;
    if (adapter.isPreDispatchRefusal?.(err)) {
      throw new ActionApplyError(asError(err).message, { cause: err });
    }
    const failure = adapter.extractUpstreamError(err);
    const outcome = failure ? classifyMutationOutcome(failure) : "unknown";
    if (failure && outcome !== "unknown") {
      const confirmed403 = failure.httpStatus === 403 && failure.confirmedPermissionRefusal;
      const override = confirmed403 ? adapter.forbiddenMessage : undefined;
      throw upstreamError(failure, err, outcome === "refused", override);
    }
    const message =
      adapter.unknownOutcomeMessage ??
      "The write may have been applied; check the live state before submitting again.";
    throw new ActionOutcomeUnknownError(
      failure ? `${message} (HTTP ${failure.httpStatus})` : message,
      { cause: err },
    );
  }
}
