import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { describe, expect, it } from "vitest";
import type {
  GatekeeperBlobDownloadSpec,
  GatekeeperExecutionOutcomeSpec,
  GatekeeperMultipartUploadSpec,
} from "../src/metadata/overlay-policy.js";
import {
  classifyMutationOutcome,
  classifyPreDispatchOutcome,
  computeUploadPreviewAllowance,
  inferContentTypeFromFilename,
  isBinaryBlobPart,
  type MutationErrorAdapter,
  runMutationWithOutcome,
  validateUploadBlobPartFilename,
} from "../src/transport-policy.js";
const UPLOAD_SPEC: GatekeeperMultipartUploadSpec = {
  metadataPartName: "metadata",
  metadataFilename: "metadata.json",
  reservedPartNames: ["metadata"],
  maxParts: 100,
  maxStoredTotalBytes: 100 * 1024 * 1024,
  fileSweepGraceMs: 60_000,
  maxPartPreviewBytes: 8 * 1024,
  maxTotalPreviewBytes: 16 * 1024,
  maxDescriptionBytes: 24 * 1024,
  storageStrategy: "action-file-store",
};

const DOWNLOAD_SPEC: GatekeeperBlobDownloadSpec = {
  binaryMediaTypes: ["application/wasm", "application/octet-stream"],
  binaryExtensions: [".wasm"],
  omitBinaryContent: true,
  allowNotFound: true,
};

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
  it("validates upload blob part filenames and rejects traversal or reserved names", () => {
    expect(validateUploadBlobPartFilename("index.mjs", UPLOAD_SPEC)).toBe("index.mjs");
    expect(validateUploadBlobPartFilename("lib/utils.ts", UPLOAD_SPEC)).toBe("lib/utils.ts");

    expect(() => validateUploadBlobPartFilename("", UPLOAD_SPEC)).toThrow("non-empty");
    expect(() => validateUploadBlobPartFilename("/abs.js", UPLOAD_SPEC)).toThrow("relative");
    expect(() => validateUploadBlobPartFilename("\\win.js", UPLOAD_SPEC)).toThrow("relative");
    expect(() => validateUploadBlobPartFilename("../escape.js", UPLOAD_SPEC)).toThrow(
      "invalid path segment",
    );
    expect(() => validateUploadBlobPartFilename("a/./b.js", UPLOAD_SPEC)).toThrow(
      "invalid path segment",
    );
    expect(() => validateUploadBlobPartFilename("METADATA", UPLOAD_SPEC)).toThrow("reserved");
    for (const name of ["index.js\r\nX-Evil: 1", "index.js\u0000.txt", "a\u007fb.js"]) {
      expect(() => validateUploadBlobPartFilename(name, UPLOAD_SPEC)).toThrow(
        /control characters/i,
      );
    }
    expect(() => validateUploadBlobPartFilename('routes/a"b.js', UPLOAD_SPEC)).toThrow(
      /double quotes/i,
    );
    expect(() => validateUploadBlobPartFilename("lib\\index.js", UPLOAD_SPEC)).toThrow(
      /backslashes/i,
    );
    // Unpaired UTF-16 surrogates normalize to U+FFFD in FormData/JSON round-trips (1397-P24-3)
    expect(() => validateUploadBlobPartFilename("bad\uD800.js", UPLOAD_SPEC)).toThrow(
      /unpaired UTF-16 surrogates/i,
    );
    expect(() => validateUploadBlobPartFilename("bad\uDC00.js", UPLOAD_SPEC)).toThrow(
      /unpaired UTF-16 surrogates/i,
    );
    // Valid astral Unicode characters remain accepted
    expect(validateUploadBlobPartFilename("dir/emoji-\u{1F680}.js", UPLOAD_SPEC)).toBe(
      "dir/emoji-\u{1F680}.js",
    );
    // The metadata part's own name is reserved whether or not reservedPartNames lists it
    const specWithoutReserved: GatekeeperMultipartUploadSpec = {
      ...UPLOAD_SPEC,
      reservedPartNames: [],
    };
    expect(() => validateUploadBlobPartFilename("Metadata", specWithoutReserved)).toThrow(
      /reserved/i,
    );
  });

  it("computes upload preview allowance within per-part and total budgets", () => {
    expect(computeUploadPreviewAllowance(100, 0, UPLOAD_SPEC)).toBe(true);
    expect(computeUploadPreviewAllowance(8 * 1024, 0, UPLOAD_SPEC)).toBe(true);
    expect(computeUploadPreviewAllowance(8 * 1024 + 1, 0, UPLOAD_SPEC)).toBe(false);
    expect(computeUploadPreviewAllowance(4 * 1024, 12 * 1024, UPLOAD_SPEC)).toBe(true);
    expect(computeUploadPreviewAllowance(4 * 1024 + 1, 12 * 1024, UPLOAD_SPEC)).toBe(false);
    expect(computeUploadPreviewAllowance(-1, 0, UPLOAD_SPEC)).toBe(false);
  });

  it("detects binary vs text/JS/TS/JSON blob parts", () => {
    expect(isBinaryBlobPart("mod.wasm", "application/wasm", DOWNLOAD_SPEC)).toBe(true);
    expect(isBinaryBlobPart("mod.bin", "application/octet-stream", DOWNLOAD_SPEC)).toBe(true);
    expect(isBinaryBlobPart("logo.png", "image/png", DOWNLOAD_SPEC)).toBe(true);
    expect(isBinaryBlobPart("mod.WASM", undefined, DOWNLOAD_SPEC)).toBe(true);

    expect(isBinaryBlobPart("index.mjs", "application/javascript+module", DOWNLOAD_SPEC)).toBe(
      false,
    );
    expect(isBinaryBlobPart("index.js", "application/javascript", DOWNLOAD_SPEC)).toBe(false);
    expect(isBinaryBlobPart("config.json", "application/json", DOWNLOAD_SPEC)).toBe(false);
    expect(isBinaryBlobPart("notes.txt", "text/plain", DOWNLOAD_SPEC)).toBe(false);
    expect(isBinaryBlobPart("types.ts", "text/typescript", DOWNLOAD_SPEC)).toBe(false);
    // Multipart Worker upload encoding lists text/plain (not application/json) for JSON modules.
    expect(inferContentTypeFromFilename("config.json")).toBe("text/plain");
    expect(inferContentTypeFromFilename("index.js")).toBe("application/javascript+module");
    expect(inferContentTypeFromFilename("bundle.map")).toBe("application/source-map");
  });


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
          throw new SyntaxError(`Unexpected token '<', "<html>${SECRET}</html>" is not valid JSON`);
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

  it("classifies 5xx as outcome_unknown whenever retry5xx is false even if unknownOnPostDispatchTransportError is false", () => {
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
    for (const extra of [{ explicitRateLimit: true }, { confirmedPermissionRefusal: true }, { explicitRefusal: true }]) {
      expect(classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, { httpStatus: 303, isAuthUnavailable: false, isAlreadyTerminalApply: false, isAlreadyOutcomeUnknown: false, ...extra })).toMatchObject({ outcome: "outcome_unknown", retryable: false });
    }
    expect(classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, { httpStatus: 400, isAuthUnavailable: false, isAlreadyTerminalApply: false, isAlreadyOutcomeUnknown: false, routingFailure: true })).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });
    expect(classifyPreDispatchOutcome(NON_IDEMPOTENT_OUTCOME, { httpStatus: 404, isAuthUnavailable: false, isAbortOrTimeout: false, unconfirmedNotFound: true })).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });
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

  it("prioritizes outcomeUnknownHttpStatuses and non-retryable 5xx over explicitRateLimit, and treats pre-dispatch abort as retryable", async () => {
    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 408,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        explicitRateLimit: true,
      }),
    ).toMatchObject({ outcome: "outcome_unknown", retryable: false });

    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 502,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        explicitRateLimit: true,
      }),
    ).toMatchObject({ outcome: "outcome_unknown", retryable: false });

    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: undefined,
        isAuthUnavailable: false,
        isPreDispatchAbort: true,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });

    const preDispatchErr = new Error("Aborted before dispatch");
    const adapter: MutationErrorAdapter = {
      extractUpstreamError: () => null,
      isAuthUnavailable: () => false,
      isPreDispatchAbort: (err) => err === preDispatchErr,
      unknownOutcomeFallbackMessage: "Unknown outcome",
    };
    await expect(
      runMutationWithOutcome(
        async () => {
          throw preDispatchErr;
        },
        NON_IDEMPOTENT_OUTCOME,
        adapter,
      ),
    ).rejects.toBe(preDispatchErr);

    await expect(
      runMutationWithOutcome(
        async () => {
          throw new DOMException("Post-dispatch abort", "AbortError");
        },
        NON_IDEMPOTENT_OUTCOME,
        adapter,
      ),
    ).rejects.toBeInstanceOf(ActionOutcomeUnknownError);
  });

  it("gives confirmedPermissionRefusal precedence over retryable HTTP 401 in both post-dispatch and pre-dispatch classification", () => {
    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 401,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        confirmedPermissionRefusal: true,
      }),
    ).toMatchObject({ outcome: "failed_pre_dispatch", retryable: false });

    expect(
      classifyPreDispatchOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 401,
        isAuthUnavailable: false,
        isAbortOrTimeout: false,
        confirmedPermissionRefusal: true,
      }),
    ).toMatchObject({ outcome: "failed_pre_dispatch", retryable: false });
  });
});
