import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import {
  NON_IDEMPOTENT_WRITE_OUTCOME,
  type GatekeeperExecutionOutcomeSpec,
} from "@gadgets/gatekeeper-kit/policy";
import {
  buildOperationRouteMatchers,
  resolveOperationTimeoutMs,
} from "@gadgets/gatekeeper-kit/policy-l1";
import {
  classifyMutationOutcome,
  classifyPreDispatchOutcome,
  classifyPreDispatchToActionError,
  isOutcomeUnknownStatus,
  runMutationWithOutcome,
} from "@gadgets/gatekeeper-kit/transport-policy";
import { describe, expect, it } from "vitest";

const NON_IDEMPOTENT_OUTCOME: GatekeeperExecutionOutcomeSpec = {
  claimBeforeApply: false,
  retryableHttpStatuses: [401, 429],
  outcomeUnknownHttpStatuses: [408],
  retry5xx: false,
  unknownOnPostDispatchTransportError: true,
  preDispatchRetryableStatuses: [401, 408, 429],
  timeoutMs: 30_000,
};

const IDEMPOTENT_OUTCOME: GatekeeperExecutionOutcomeSpec = {
  claimBeforeApply: false,
  retryableHttpStatuses: [401, 408, 429],
  outcomeUnknownHttpStatuses: [],
  retry5xx: true,
  unknownOnPostDispatchTransportError: false,
  preDispatchRetryableStatuses: [401, 408, 429],
  timeoutMs: 30_000,
};

describe("transport-policy", () => {
  it("classifies pre-dispatch and post-dispatch mutation outcomes across 3-outcome semantics", () => {
    expect(
      classifyPreDispatchOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 401,
        isAuthUnavailable: false,
        isAbortOrTimeout: false,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });

    expect(
      classifyPreDispatchOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 403,
        isAuthUnavailable: false,
        isAbortOrTimeout: false,
      }),
    ).toMatchObject({ outcome: "failed_pre_dispatch", retryable: false });

    expect(
      classifyPreDispatchOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: undefined,
        isAuthUnavailable: false,
        isAbortOrTimeout: true,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });

    // Pre-dispatch 5xx and 408 stay retryable even on non-idempotent operations (no mutation ran yet)
    expect(
      classifyPreDispatchOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 503,
        isAuthUnavailable: false,
        isAbortOrTimeout: false,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });

    expect(
      classifyPreDispatchOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 408,
        isAuthUnavailable: false,
        isAbortOrTimeout: false,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });

    // Non-idempotent POST 500 -> outcome_unknown, non-retryable
    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 500,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
      }),
    ).toMatchObject({ outcome: "outcome_unknown", retryable: false });

    // Non-idempotent POST 408 -> outcome_unknown, non-retryable
    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 408,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
      }),
    ).toMatchObject({ outcome: "outcome_unknown", retryable: false });

    // Idempotent PUT/DELETE 500 & 408 -> retryable_pre_dispatch, retryable
    expect(
      classifyMutationOutcome(IDEMPOTENT_OUTCOME, {
        httpStatus: 500,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });

    expect(
      classifyMutationOutcome(IDEMPOTENT_OUTCOME, {
        httpStatus: 408,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });

    // Built-in HTTP 408 -> outcome_unknown rule applies even when 408 is omitted from outcomeUnknownHttpStatuses
    const unlisted408: GatekeeperExecutionOutcomeSpec = {
      idempotent: false,
      claimBeforeApply: true,
      retryableHttpStatuses: [429],
      outcomeUnknownHttpStatuses: [],
      retry5xx: false,
      unknownOnPostDispatchTransportError: true,
      preDispatchRetryableStatuses: [429],
    };
    expect(
      classifyMutationOutcome(unlisted408, {
        httpStatus: 408,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
      }).outcome,
    ).toBe("outcome_unknown");
    expect(
      classifyMutationOutcome(unlisted408, {
        httpStatus: 400,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
      }).outcome,
    ).toBe("failed_pre_dispatch");
  });

  it("maps 400 to ActionApplyError and 502 to ActionOutcomeUnknownError in runMutationWithOutcome", async () => {
    const adapter = {
      extractUpstreamError: (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("400")) return { httpStatus: 400, agentMessage: "Bad script syntax" };
        if (msg.includes("502")) return { httpStatus: 502, agentMessage: "Bad gateway" };
        return null;
      },
      unknownOutcomeFallbackMessage:
        "Upstream transport failure left the mutation outcome unknown.",
    };

    await expect(
      runMutationWithOutcome(
        async () => {
          throw new Error("upstream 400");
        },
        NON_IDEMPOTENT_OUTCOME,
        adapter,
      ),
    ).rejects.toBeInstanceOf(ActionApplyError);

    let badGatewayErr: unknown;
    try {
      await runMutationWithOutcome(
        async () => {
          throw new Error("upstream 502");
        },
        NON_IDEMPOTENT_OUTCOME,
        adapter,
      );
    } catch (err) {
      badGatewayErr = err;
    }
    expect(badGatewayErr).toBeInstanceOf(ActionOutcomeUnknownError);
    expect((badGatewayErr as Error).message).toBe(
      "Upstream transport failure left the mutation outcome unknown. (HTTP 502)",
    );
    // Non-upstream transport/JSON parse errors must use the safe fallback message instead of leaking raw error text
    const SECRET = "RAW_UPSTREAM_BODY_SNIPPET_4499";
    let unknownErr: unknown;
    try {
      await runMutationWithOutcome(
        async () => {
          throw new SyntaxError(
            `Unexpected token '<', "<html>${SECRET}</html>" is not valid JSON`,
          );
        },
        NON_IDEMPOTENT_OUTCOME,
        adapter,
      );
    } catch (err) {
      unknownErr = err;
    }
    expect(unknownErr).toBeInstanceOf(ActionOutcomeUnknownError);
    expect((unknownErr as Error).message).toBe(
      "Upstream transport failure left the mutation outcome unknown.",
    );
    expect((unknownErr as Error).message).not.toContain(SECRET);
  });

  it("classifies HTTP 200 explicitRefusal as failed_pre_dispatch and explicitRateLimit as retryable_pre_dispatch", () => {
    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 200,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        explicitRefusal: true,
      }),
    ).toMatchObject({ outcome: "failed_pre_dispatch", retryable: false });

    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 200,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        explicitRateLimit: true,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });
  });

  it("uses identical unknown-outcome status semantics in isOutcomeUnknownStatus and classifyMutationOutcome for 202, 303, 408, and 5xx", async () => {
    for (const status of [202, 303, 408, 502]) {
      expect(isOutcomeUnknownStatus(status, NON_IDEMPOTENT_WRITE_OUTCOME)).toBe(true);
      expect(
        classifyMutationOutcome(NON_IDEMPOTENT_WRITE_OUTCOME, {
          httpStatus: status,
          isAuthUnavailable: false,
          isAlreadyTerminalApply: false,
          isAlreadyOutcomeUnknown: false,
        }),
      ).toMatchObject({ outcome: "outcome_unknown", retryable: false });
    }

    // 403 forbiddenMessage override applies only when confirmedPermissionRefusal is true
    const ambiguous403Adapter = {
      extractUpstreamError: () => ({
        httpStatus: 403,
        agentMessage: "Enable feature on dashboard",
        explicitRefusal: true,
        confirmedPermissionRefusal: false,
      }),
      forbiddenMessage: "Missing Write permission",
    };
    const confirmed403Adapter = {
      extractUpstreamError: () => ({
        httpStatus: 403,
        agentMessage: "Code 10023",
        explicitRefusal: true,
        confirmedPermissionRefusal: true,
      }),
      forbiddenMessage: "Missing Write permission",
    };
    expect(
      classifyPreDispatchToActionError(
        new Error("403"),
        NON_IDEMPOTENT_WRITE_OUTCOME,
        ambiguous403Adapter,
      ),
    ).toBeInstanceOf(ActionApplyError);
    await expect(
      runMutationWithOutcome(
        async () => {
          throw new Error("403");
        },
        NON_IDEMPOTENT_WRITE_OUTCOME,
        ambiguous403Adapter,
      ),
    ).rejects.toThrow("Enable feature on dashboard");
    await expect(
      runMutationWithOutcome(
        async () => {
          throw new Error("403");
        },
        NON_IDEMPOTENT_WRITE_OUTCOME,
        confirmed403Adapter,
      ),
    ).rejects.toThrow("Missing Write permission");
  });

  it("classifies 5xx as outcome_unknown whenever retry5xx is false and keeps 303 outcome_unknown even with rate-limit/refusal flags", () => {
    const noRetry5xxSpec: GatekeeperExecutionOutcomeSpec = {
      idempotent: true,
      claimBeforeApply: false,
      retryableHttpStatuses: [401, 429],
      outcomeUnknownHttpStatuses: [],
      retry5xx: false,
      unknownOnPostDispatchTransportError: false,
      preDispatchRetryableStatuses: [401, 408, 429],
      timeoutMs: 30_000,
    };
    expect(
      classifyMutationOutcome(noRetry5xxSpec, {
        httpStatus: 502,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
      }),
    ).toMatchObject({ outcome: "outcome_unknown", retryable: false });
    for (const extra of [
      { explicitRateLimit: true },
      { confirmedPermissionRefusal: true },
      { explicitRefusal: true },
    ]) {
      expect(
        classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
          httpStatus: 303,
          isAuthUnavailable: false,
          isAlreadyTerminalApply: false,
          isAlreadyOutcomeUnknown: false,
          ...extra,
        }),
      ).toMatchObject({ outcome: "outcome_unknown", retryable: false });
    }
    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 400,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        routingFailure: true,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });
    expect(
      classifyPreDispatchOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 404,
        isAuthUnavailable: false,
        isAbortOrTimeout: false,
        unconfirmedNotFound: true,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });
  });

  it("keeps interrupted pre-dispatch error body reads retryable across 4xx statuses", () => {
    for (const httpStatus of [400, 403, 404, 422]) {
      expect(
        classifyPreDispatchOutcome(NON_IDEMPOTENT_OUTCOME, {
          httpStatus,
          isAuthUnavailable: false,
          isAbortOrTimeout: false,
          unreadableErrorBody: true,
        }),
      ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });
    }
  });

  it("resolves per-operation timeoutMs from compiled operation route matchers with explicit override precedence", () => {
    const matchers = buildOperationRouteMatchers({
      operations: {
        "POST /items/{id}/upload": {
          key: "POST /items/{id}/upload",
          httpMethod: "POST",
          path: "/items/{id}/upload",
          forgeGroup: "items",
          forgeMethod: "upload",
          summary: "Upload",
          deprecated: false,
          hidden: false,
          apiTokenGroups: [],

          requestMediaTypes: [],
          sensitiveFields: [],
          dtsSignature: "upload(): void",
          family: "Items",
          slice: "items",
          methodName: "upload",
          access: "write",
          dataExposure: "content",
          actionTags: [],
          executionOutcome: { ...NON_IDEMPOTENT_WRITE_OUTCOME, timeoutMs: 60_000 },
        },
      },
    });
    expect(
      resolveOperationTimeoutMs(matchers, "POST", "/items/123/upload", {
        defaultTimeoutMs: 30_000,
      }),
    ).toBe(60_000);
    expect(
      resolveOperationTimeoutMs(matchers, "POST", "/items/123/upload", {
        explicitTimeoutMs: 12_345,
        defaultTimeoutMs: 30_000,
      }),
    ).toBe(12_345);
    expect(
      resolveOperationTimeoutMs(matchers, "GET", "/items/123", {
        defaultTimeoutMs: 30_000,
      }),
    ).toBe(30_000);
  });
});
