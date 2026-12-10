import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { describe, expect, it } from "vitest";
import type {
  GatekeeperBlobDownloadSpec,
  GatekeeperExecutionOutcomeSpec,
  GatekeeperMultipartUploadSpec,
  GatekeeperWriteOnlyRedactionSpec,
} from "../src/metadata/overlay-policy.js";
import {
  base64ToUint8Array,
  classifyMutationOutcome,
  classifyPreDispatchOutcome,
  computeUploadPreviewAllowance,
  formatWriteOnlyRedaction,
  isBinaryBlobPart,
  type MutationErrorAdapter,
  previewTextForApproval,
  redactWriteOnlyPayload,
  runMutationWithOutcome,
  uint8ArrayToBase64,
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
  });

  it("round-trips base64 byte helpers and truncates approval previews safely across surrogate pairs", () => {
    const bytes = new Uint8Array([1, 2, 3, 254, 255]);
    expect(Array.from(base64ToUint8Array(uint8ArrayToBase64(bytes)))).toEqual(Array.from(bytes));
    expect(previewTextForApproval("abcdef", 4)).toEqual({
      preview: "abcd\n... [truncated 2 characters]",
      complete: false,
    });
    // U+1F600 is two UTF-16 units; cutting at 3 must not split the surrogate pair
    const emoji = previewTextForApproval("ab\u{1F600}cd", 3);
    expect(emoji.complete).toBe(false);
    expect(emoji.preview).toBe("ab\n... [truncated 4 characters]");
  });

  it("redacts write-only secret fields without leaking raw values", () => {
    const lengthOnlySpec: GatekeeperWriteOnlyRedactionSpec = {
      fields: ["text"],
      redactedFormat: "length-only",
      redactInApprovalCard: true,
      redactInLogsAndErrors: true,
      neverReadBack: true,
    };
    const constantSpec: GatekeeperWriteOnlyRedactionSpec = {
      fields: ["text"],
      redactedFormat: "constant",
      redactInApprovalCard: true,
      redactInLogsAndErrors: true,
      neverReadBack: true,
    };

    const secret = "sk_live_canary_value_999";
    expect(formatWriteOnlyRedaction(secret, lengthOnlySpec)).toBe(
      `[redacted, ${secret.length} chars]`,
    );
    expect(formatWriteOnlyRedaction(secret, constantSpec)).toBe("[redacted]");

    const redacted = redactWriteOnlyPayload({ name: "STRIPE_KEY", text: secret }, lengthOnlySpec);
    expect(redacted.redactedPayload.name).toBe("STRIPE_KEY");
    expect(redacted.redactedPayload.text).toBe(`[redacted, ${secret.length} chars]`);
    expect(redacted.leakedCount).toBe(0);
    expect(redacted.matchedIndexes).toEqual([]);
    expect(JSON.stringify(redacted)).not.toContain(secret);

    // Detects raw and JSON-escaped secret substrings leaked inside nested payloads
    const escapedSecret = 'line1\nkey="a\\b"';
    const leaked = redactWriteOnlyPayload(
      { text: escapedSecret, nested: [{ echo: escapedSecret }] },
      lengthOnlySpec,
    );
    expect(leaked.leaked).toBe(true);
    expect(leaked.leakedCount).toBe(1);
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
        hasForbiddenMessageOverride: false,
      }),
    ).toMatchObject({ outcome: "outcome_unknown", retryable: false });

    // Non-idempotent POST 408 -> outcome_unknown, non-retryable
    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 408,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        hasForbiddenMessageOverride: false,
      }),
    ).toMatchObject({ outcome: "outcome_unknown", retryable: false });

    // Idempotent PUT/DELETE 500 & 408 -> retryable_pre_dispatch, retryable
    expect(
      classifyMutationOutcome(IDEMPOTENT_OUTCOME, {
        httpStatus: 500,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        hasForbiddenMessageOverride: false,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });

    expect(
      classifyMutationOutcome(IDEMPOTENT_OUTCOME, {
        httpStatus: 408,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        hasForbiddenMessageOverride: false,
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
        hasForbiddenMessageOverride: false,
      }).outcome,
    ).toBe("outcome_unknown");
    expect(
      classifyMutationOutcome(unlisted408, {
        httpStatus: 400,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        hasForbiddenMessageOverride: false,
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
        hasForbiddenMessageOverride: false,
        explicitRefusal: true,
      }),
    ).toMatchObject({ outcome: "failed_pre_dispatch", retryable: false });

    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 200,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        hasForbiddenMessageOverride: false,
        explicitRateLimit: true,
      }),
    ).toMatchObject({ outcome: "retryable_pre_dispatch", retryable: true });
  });

  it("redacts nested structured/object and array write-only fields and detects leaked serialized or leaf secrets", () => {
    const jwkSpec: GatekeeperWriteOnlyRedactionSpec = {
      fields: ["key_jwk", "key_data"],
      redactedFormat: "length-only",
      redactInApprovalCard: true,
      redactInLogsAndErrors: true,
      neverReadBack: true,
    };
    const clean = redactWriteOnlyPayload(
      {
        name: "jwt-key",
        key_jwk: { kty: "RSA", n: "SUPER_SECRET_MODULUS_9911", extra: ["SECRET_ARR_ITEM_7722"] },
        nested: { key_data: ["SECRET_BYTE_1", "SECRET_BYTE_2"] },
      },
      jwkSpec,
    );
    expect(clean.leaked).toBe(false);
    expect(clean.redactedPayload.key_jwk).toMatch(/^\[redacted, \d+ chars\]$/);
    expect((clean.redactedPayload.nested as Record<string, unknown>).key_data).toMatch(
      /^\[redacted, \d+ chars\]$/,
    );
    expect(JSON.stringify(clean.redactedPayload)).not.toContain("SUPER_SECRET_MODULUS_9911");
    expect(JSON.stringify(clean.redactedPayload)).not.toContain("SECRET_BYTE_1");

    const leaked = redactWriteOnlyPayload(
      {
        name: "jwt-key",
        key_jwk: { kty: "RSA", n: "SUPER_SECRET_MODULUS_9911" },
        echo: "leaked SUPER_SECRET_MODULUS_9911 here",
      },
      jwkSpec,
    );
    expect(leaked.leaked).toBe(true);
    expect(leaked.leakedCount).toBeGreaterThan(0);
  });

  it("prioritizes outcomeUnknownHttpStatuses and non-retryable 5xx over explicitRateLimit, and treats pre-dispatch abort as retryable", async () => {
    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 408,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        hasForbiddenMessageOverride: false,
        explicitRateLimit: true,
      }),
    ).toMatchObject({ outcome: "outcome_unknown", retryable: false });

    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 502,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        hasForbiddenMessageOverride: false,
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
        hasForbiddenMessageOverride: false,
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

  it("gives confirmedPermissionRefusal precedence over retryable HTTP 401 in both post-dispatch and pre-dispatch classification (#1397.1)", () => {
    expect(
      classifyMutationOutcome(NON_IDEMPOTENT_OUTCOME, {
        httpStatus: 401,
        isAuthUnavailable: false,
        isAlreadyTerminalApply: false,
        isAlreadyOutcomeUnknown: false,
        hasForbiddenMessageOverride: false,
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

  it("ignores public JWK metadata and generated redaction markers in redactWriteOnlyPayload while detecting real secret leaks (#1397.6)", () => {
    const putSecretSpec: GatekeeperWriteOnlyRedactionSpec = {
      fields: ["text", "key_base64", "key_jwk"],
      redactedFormat: "length-only",
      redactInApprovalCard: true,
      redactInLogsAndErrors: true,
      neverReadBack: true,
    };

    // 1. Web Crypto-exported HMAC JWK with key_ops matching retained usages must not false-positive
    const hmacClean = redactWriteOnlyPayload(
      {
        name: "hmac-signing-key",
        type: "secret_key",
        format: "jwk",
        algorithm: { name: "HMAC", hash: "SHA-256" },
        usages: ["sign"],
        key_jwk: {
          kty: "oct",
          k: "REAL_HMAC_SECRET_MATERIAL_9876",
          alg: "HS256",
          ext: true,
          key_ops: ["sign"],
        },
      },
      putSecretSpec,
    );
    expect(hmacClean.leaked).toBe(false);
    expect(hmacClean.leakedCount).toBe(0);
    expect(hmacClean.redactedPayload.key_jwk).toMatch(/^\[redacted, \d+ chars\]$/);
    expect(hmacClean.redactedPayload.usages).toEqual(["sign"]);

    // 2. Real HMAC key material echoed in a retained field MUST still be caught
    const hmacLeaked = redactWriteOnlyPayload(
      {
        name: "hmac-signing-key",
        usages: ["sign"],
        echo: "leaked REAL_HMAC_SECRET_MATERIAL_9876",
        key_jwk: {
          kty: "oct",
          k: "REAL_HMAC_SECRET_MATERIAL_9876",
          key_ops: ["sign"],
        },
      },
      putSecretSpec,
    );
    expect(hmacLeaked.leaked).toBe(true);
    expect(hmacLeaked.leakedCount).toBe(1);

    // 3. A secret text whose value is literally "redacted" must not match its own generated marker
    const literalRedactedClean = redactWriteOnlyPayload(
      { name: "api-key", type: "secret_text", text: "redacted" },
      putSecretSpec,
    );
    expect(literalRedactedClean.leaked).toBe(false);
    expect(literalRedactedClean.leakedCount).toBe(0);
    expect(literalRedactedClean.redactedPayload.text).toBe("[redacted, 8 chars]");

    // 4. If "redacted" is actually echoed in another retained value, leak detection still triggers
    const literalRedactedLeaked = redactWriteOnlyPayload(
      { name: "api-key", type: "secret_text", text: "redacted", description: "contains redacted" },
      putSecretSpec,
    );
    expect(literalRedactedLeaked.leaked).toBe(true);
    expect(literalRedactedLeaked.leakedCount).toBe(1);
  });

  it("detects secret leaks in retained object keys and rejects non-standard/free-form JWK exemptions", () => {
    const putSecretSpec: GatekeeperWriteOnlyRedactionSpec = {
      fields: ["text", "key_base64", "key_jwk"],
      redactedFormat: "length-only",
      redactInApprovalCard: true,
      redactInLogsAndErrors: true,
      neverReadBack: true,
    };

    // 1. Secret echoed as a property key on the root or ancestor of a redacted field must be caught
    const keyLeak = redactWriteOnlyPayload(
      {
        name: "API_KEY",
        type: "secret_text",
        text: "sk_live_KEY_LEAK_999",
        sk_live_KEY_LEAK_999: "harmless",
      },
      putSecretSpec,
    );
    expect(keyLeak.leaked).toBe(true);
    expect(keyLeak.leakedCount).toBe(1);

    // 2. Non-key_jwk field with a `kty` property must NOT be treated as a JWK exemption
    const spoofedKty = redactWriteOnlyPayload(
      {
        name: "SPOOF",
        text: { kty: "oct", alg: "HS256", secret: "SECRET_VALUE_1" } as unknown,
        echo: "HS256",
      },
      putSecretSpec,
    );
    expect(spoofedKty.leaked).toBe(true);

    // 3. Free-form JWK fields (`kid`, `x5u`, non-allowlisted `alg`/`use`/`key_ops`) must NOT be exempted
    const kidLeak = redactWriteOnlyPayload(
      {
        name: "SIGNING_KEY",
        key_jwk: { kty: "oct", k: "OTHER_KEY", kid: "REAL_KID_SECRET_999" },
        echo: "REAL_KID_SECRET_999",
      },
      putSecretSpec,
    );
    expect(kidLeak.leaked).toBe(true);

    const badAlgLeak = redactWriteOnlyPayload(
      {
        name: "SIGNING_KEY",
        key_jwk: { kty: "oct", k: "OTHER_KEY", alg: "CUSTOM_SECRET_ALG_999" },
        echo: "CUSTOM_SECRET_ALG_999",
      },
      putSecretSpec,
    );
    expect(badAlgLeak.leaked).toBe(true);

    // 4. Non-string primitives (numbers) under key_jwk must still be collected and caught
    const numericJwkLeak = redactWriteOnlyPayload(
      {
        name: "SIGNING_KEY",
        key_jwk: { kty: "oct", pin: 987654321 },
        echo: "987654321",
      },
      putSecretSpec,
    );
    expect(numericJwkLeak.leaked).toBe(true);
  });
});
