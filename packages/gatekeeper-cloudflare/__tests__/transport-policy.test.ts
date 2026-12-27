import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import {
  classifyMutationOutcome,
  classifyPreDispatchOutcome,
  classifyPreDispatchToActionError,
  isOutcomeUnknownStatus,
  type MutationErrorAdapter,
  runMutationWithOutcome,
  type UpstreamFailure,
} from "../src/transport-policy";
import { describe, expect, it } from "vitest";

const SECRET = "RAW_UPSTREAM_BODY";
const raw = new Error(SECRET);
const adapter = (
  failure: UpstreamFailure | null,
  extra?: Partial<MutationErrorAdapter>,
): MutationErrorAdapter => ({ extractUpstreamError: () => failure, ...extra });
const thrown = (with_: MutationErrorAdapter, err: unknown = raw): Promise<Error> =>
  runMutationWithOutcome(() => Promise.reject(err), with_).then(
    () => expect.unreachable("the write must fail"),
    (e: Error) => e,
  );

describe("failed write outcomes", () => {
  // [failure, after the write was sent, on a read before the write]
  it.each<[UpstreamFailure, string, string]>([
    [{ httpStatus: 200 }, "unknown", "retryable"],
    [{ httpStatus: 200, explicitRefusal: true }, "refused", "refused"],
    [{ httpStatus: 200, explicitRateLimit: true }, "retryable", "retryable"],
    [{ httpStatus: 202, explicitRefusal: true }, "unknown", "refused"],
    [{ httpStatus: 303, explicitRateLimit: true }, "unknown", "retryable"],
    [{ httpStatus: 303, confirmedPermissionRefusal: true }, "unknown", "refused"],
    [{ httpStatus: 400 }, "refused", "refused"],
    [{ httpStatus: 400, unreadableErrorBody: true }, "refused", "retryable"],
    [{ httpStatus: 401 }, "retryable", "retryable"],
    [{ httpStatus: 401, confirmedPermissionRefusal: true }, "refused", "refused"],
    [{ httpStatus: 403 }, "refused", "refused"],
    [{ httpStatus: 403, explicitRateLimit: true }, "retryable", "retryable"],
    [{ httpStatus: 403, rejectedCredential: true }, "retryable", "retryable"],
    [{ httpStatus: 503, rejectedCredential: true }, "unknown", "retryable"],
    [{ httpStatus: 403, unreadableErrorBody: true }, "retryable", "retryable"],
    [{ httpStatus: 200, explicitRefusal: true, unreadableErrorBody: true }, "retryable", "retryable"],
    [{ httpStatus: 403, interstitialChallenge: true }, "retryable", "retryable"],
    [{ httpStatus: 404, routingFailure: true }, "retryable", "retryable"],
    [{ httpStatus: 404, unconfirmedNotFound: true }, "retryable", "retryable"],
    [{ httpStatus: 408 }, "unknown", "retryable"],
    [{ httpStatus: 429 }, "retryable", "retryable"],
    [{ httpStatus: 500 }, "unknown", "retryable"],
    [{ httpStatus: 502, explicitRateLimit: true }, "unknown", "retryable"],
    [{ httpStatus: 503, confirmedPermissionRefusal: true }, "unknown", "retryable"],
    [{ httpStatus: 503, interstitialChallenge: true }, "retryable", "retryable"],
  ])("classifies %j as %s when sent and %s before", (failure, sent, before) => {
    expect(classifyMutationOutcome(failure)).toBe(sent);
    expect(classifyPreDispatchOutcome(failure)).toBe(before);
  });

  it("treats an explicit refusal as an answer only on a completed 2xx", () => {
    expect([200, 202, 303, 408, 502].map((s) => isOutcomeUnknownStatus(s, true))).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
    expect([200, 400, 404, 429].map((s) => isOutcomeUnknownStatus(s))).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });
});

describe("runMutationWithOutcome", () => {
  it("returns the result of a write that succeeds", async () => {
    expect(await runMutationWithOutcome(async () => "ok", adapter(null))).toBe("ok");
  });

  it("rethrows errors that say nothing was applied or that are already classified", async () => {
    expect(await thrown(adapter(null, { isAuthUnavailable: () => true }))).toBe(raw);
    for (const err of [new ActionApplyError("a"), new ActionOutcomeUnknownError("b")]) {
      expect(await thrown(adapter(null), err)).toBe(err);
      expect(classifyPreDispatchToActionError(err, adapter(null))).toBe(err);
    }
  });

  it("never copies upstream text into a stored message", async () => {
    const statusOnly = adapter({ httpStatus: 400 });
    const refused = [await thrown(statusOnly), classifyPreDispatchToActionError(raw, statusOnly)];
    for (const err of refused) {
      expect(err).toBeInstanceOf(ActionApplyError);
      expect(err.message).toBe("The provider returned HTTP 400.");
    }
    const limited = adapter({ httpStatus: 429 });
    for (const err of [await thrown(limited), classifyPreDispatchToActionError(raw, limited)]) {
      expect(err).not.toBeInstanceOf(ActionApplyError);
      expect(err.message).toBe("The provider returned HTTP 429.");
    }
    for (const failure of [null, { httpStatus: 502, agentMessage: SECRET }]) {
      const err = await thrown(adapter(failure));
      expect(err).toBeInstanceOf(ActionOutcomeUnknownError);
      expect(err.message).not.toContain(SECRET);
    }
  });

  it("uses the adapter's messages", async () => {
    const forbiddenMessage = "Missing write permission";
    const denied = { httpStatus: 403, agentMessage: "Enable the feature" };
    const confirmed = { ...denied, confirmedPermissionRefusal: true };
    expect((await thrown(adapter(denied, { forbiddenMessage }))).message).toBe(denied.agentMessage);
    expect((await thrown(adapter(confirmed, { forbiddenMessage }))).message).toBe(forbiddenMessage);
    const unknown = adapter({ httpStatus: 502 }, { unknownOutcomeMessage: "Check it." });
    expect((await thrown(unknown)).message).toBe("Check it. (HTTP 502)");
  });

  it("treats a local refusal as final, before or during the write", async () => {
    const local = adapter(null, { isPreDispatchRefusal: () => true });
    const refused = new Error("bad path");
    for (const err of [
      await thrown(local, refused),
      classifyPreDispatchToActionError(refused, local),
    ]) {
      expect(err).toBeInstanceOf(ActionApplyError);
      expect(err.message).toBe("bad path");
    }
    expect(classifyPreDispatchToActionError(raw, adapter(null))).toBe(raw);
  });
});
