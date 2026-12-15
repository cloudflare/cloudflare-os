import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { describe, expect, it } from "vitest";
import type {
  GatekeeperBlobDownloadSpec,
  GatekeeperExecutionOutcomeSpec,
  GatekeeperMultipartUploadSpec,
  GatekeeperWriteOnlyRedactionSpec,
} from "../src/metadata/overlay-policy.js";
import {
  classifyMutationOutcome,
  classifyPreDispatchOutcome,
  computeUploadPreviewAllowance,
  formatWriteOnlyRedaction,
  inferContentTypeFromFilename,
  isBinaryBlobPart,
  type MutationErrorAdapter,
  redactWriteOnlyPayload,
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

    const invalidFilenames: ReadonlyArray<readonly [string, string | RegExp]> = [
      ["", "non-empty"],
      ["/abs.js", "relative"],
      ["\\win.js", "relative"],
      ["../escape.js", "invalid path segment"],
      ["a/./b.js", "invalid path segment"],
      ["METADATA", "reserved"],
      ["index.js\r\nX-Evil: 1", /control characters/i],
      ["index.js\u0000.txt", /control characters/i],
      ["a\u007fb.js", /control characters/i],
      ['routes/a"b.js', /double quotes/i],
      ["lib\\index.js", /backslashes/i],
      // Unpaired UTF-16 surrogates normalize to U+FFFD in FormData/JSON round-trips (1397-P24-3)
      ["bad\uD800.js", /unpaired UTF-16 surrogates/i],
      ["bad\uDC00.js", /unpaired UTF-16 surrogates/i],
    ];
    for (const [name, expected] of invalidFilenames) {
      expect(() => validateUploadBlobPartFilename(name, UPLOAD_SPEC)).toThrow(expected);
    }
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
    const binaryCases: ReadonlyArray<readonly [string, string | undefined, boolean]> = [
      ["mod.wasm", "application/wasm", true],
      ["mod.bin", "application/octet-stream", true],
      ["logo.png", "image/png", true],
      ["mod.WASM", undefined, true],
      ["index.mjs", "application/javascript+module", false],
      ["index.js", "application/javascript", false],
      ["config.json", "application/json", false],
      ["notes.txt", "text/plain", false],
      ["types.ts", "text/typescript", false],
    ];
    for (const [file, ct, expected] of binaryCases) {
      expect(isBinaryBlobPart(file, ct, DOWNLOAD_SPEC)).toBe(expected);
    }
    // Multipart Worker upload encoding lists text/plain (not application/json) for JSON modules.
    expect(inferContentTypeFromFilename("config.json")).toBe("text/plain");
    expect(inferContentTypeFromFilename("index.js")).toBe("application/javascript+module");
    expect(inferContentTypeFromFilename("bundle.map")).toBe("application/source-map");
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
    const secretBytes = new TextEncoder().encode(secret).byteLength;
    expect(formatWriteOnlyRedaction(secret, lengthOnlySpec)).toBe(
      `[redacted, ${secretBytes} bytes]`,
    );
    expect(formatWriteOnlyRedaction(secret, constantSpec)).toBe("[redacted]");

    const redacted = redactWriteOnlyPayload({ name: "STRIPE_KEY", text: secret }, lengthOnlySpec);
    expect(redacted.redactedPayload.name).toBe("STRIPE_KEY");
    expect(redacted.redactedPayload.text).toBe(`[redacted, ${secretBytes} bytes]`);

    // Multi-byte UTF-8 values report UTF-8 byte count rather than UTF-16 code units
    expect(formatWriteOnlyRedaction("caf\u00e9", lengthOnlySpec)).toBe("[redacted, 5 bytes]");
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
    expect(clean.redactedPayload.key_jwk).toMatch(/^\[redacted, \d+ bytes\]$/);
    expect((clean.redactedPayload.nested as Record<string, unknown>).key_data).toMatch(
      /^\[redacted, \d+ bytes\]$/,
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

  it("preserves __proto__ own properties and supports dotted/array writeOnlyRedaction paths (1397-P2-2)", () => {
    const payload = JSON.parse(
      '{"metadata":{"assets":{"jwt":"UPLOAD_JWT_SECRET_123"},"bindings":[{"name":"VAR","text":"BINDING_SECRET_456"}],"__proto__":{"keep":true}}}',
    ) as Record<string, unknown>;

    const spec = {
      fields: ["metadata.assets.jwt", "metadata.bindings[].text"],
      redactedFormat: "length-only" as const,
      redactInApprovalCard: true,
      redactInLogsAndErrors: true,
      neverReadBack: true,
    };

    const result = redactWriteOnlyPayload(payload, spec);
    expect(result.leaked).toBe(false);
    const metadata = result.redactedPayload["metadata"] as Record<string, unknown>;
    expect(Object.hasOwn(metadata, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(metadata, "__proto__")?.value).toEqual({ keep: true });
    expect((metadata["assets"] as Record<string, unknown>)["jwt"]).toBe("[redacted, 21 bytes]");
    expect((metadata["bindings"] as Record<string, unknown>[])[0]?.["text"]).toBe(
      "[redacted, 18 bytes]",
    );
  });

  it("unconditionally redacts declared bindings[].text and env.*.text paths regardless of type discriminator", () => {
    const versionSpec: GatekeeperWriteOnlyRedactionSpec = {
      fields: [
        "assets.jwt",
        "bindings[].key_base64",
        "bindings[].key_jwk",
        "bindings[].text",
        "env.*.key_base64",
        "env.*.key_jwk",
        "env.*.text",
      ],
      redactedFormat: "length-only",
      redactInApprovalCard: true,
      redactInLogsAndErrors: true,
      neverReadBack: true,
    };

    const clean = redactWriteOnlyPayload(
      {
        env: {
          PUBLIC_ENV: { type: "plain_text", text: "staging" },
          API_SECRET: { type: "secret_text", text: "sk_live_env_secret_999" },
          SIGNING_KEY: {
            type: "secret_key",
            key_base64: "c2VjcmV0X2tleV9iYXNlNjQ=",
            key_jwk: { kty: "oct", k: "jwk_secret_material_777", key_ops: ["sign"] },
          },
          UNTYPED_SECRET: { text: "untyped_secret_fail_closed" },
        },
        bindings: [
          { name: "APP_MODE", type: "plain_text", text: "strict" },
          { name: "TOKEN", type: "secret_text", text: "tok_secret_value_111" },
        ],
      },
      versionSpec,
    );
    expect(clean.leaked).toBe(false);
    expect(clean.leakedCount).toBe(0);
    const envOut = clean.redactedPayload["env"] as Record<string, Record<string, unknown>>;
    expect(envOut["PUBLIC_ENV"]?.["text"]).toBe("[redacted, 7 bytes]");
    expect(envOut["API_SECRET"]?.["text"]).toBe("[redacted, 22 bytes]");
    expect(envOut["SIGNING_KEY"]?.["key_base64"]).toBe("[redacted, 24 bytes]");
    expect(envOut["SIGNING_KEY"]?.["key_jwk"]).toMatch(/^\[redacted, \d+ bytes\]$/);
    expect(envOut["UNTYPED_SECRET"]?.["text"]).toBe("[redacted, 26 bytes]");
    const bindingsOut = clean.redactedPayload["bindings"] as Record<string, unknown>[];
    expect(bindingsOut[0]?.["text"]).toBe("[redacted, 6 bytes]");
    expect(bindingsOut[1]?.["text"]).toBe("[redacted, 20 bytes]");
    expect(JSON.stringify(clean.redactedPayload)).not.toContain("sk_live_env_secret_999");
    expect(JSON.stringify(clean.redactedPayload)).not.toContain("jwk_secret_material_777");
    expect(JSON.stringify(clean.redactedPayload)).not.toContain("untyped_secret_fail_closed");

    // Secret echoed in a retained field or wildcard-matched dynamic object key must trigger leak detection (#1452.2)
    const leaked = redactWriteOnlyPayload(
      {
        note: "sk_live_leaked_in_note",
        env: {
          API_SECRET: { type: "secret_text", text: "sk_live_leaked_in_note" },
        },
      },
      versionSpec,
    );
    expect(leaked.leaked).toBe(true);
    expect(leaked.leakedCount).toBe(1);
    const leakedKey = redactWriteOnlyPayload(
      {
        env: {
          sk_live_key_secret_999: { type: "plain_text", text: "sk_live_key_secret_999" },
        },
      },
      versionSpec,
    );
    expect(leakedKey.leaked).toBe(true);
    expect(leakedKey.leakedCount).toBe(1);

    // Object keys spelled "[]" or "*" must still match wildcard "*" segments (1397-P4-1)
    const bracketKey = redactWriteOnlyPayload(
      {
        env: {
          "[]": { type: "secret_text", text: "sk_live_bracket_key_secret" },
          "*": { type: "secret_text", text: "sk_live_star_key_secret" },
        },
      },
      versionSpec,
    );
    expect(bracketKey.leaked).toBe(false);
    const bracketEnv = bracketKey.redactedPayload["env"] as Record<string, Record<string, unknown>>;
    expect(bracketEnv["[]"]?.["text"]).toBe("[redacted, 26 bytes]");
    expect(bracketEnv["*"]?.["text"]).toBe("[redacted, 23 bytes]");
    expect(JSON.stringify(bracketKey.redactedPayload)).not.toContain("sk_live_bracket_key_secret");
    expect(JSON.stringify(bracketKey.redactedPayload)).not.toContain("sk_live_star_key_secret");
  });

  it("distinguishes literal dotted wire keys via bracket quoting and redacts scalar array items", () => {
    const literalDotSpec: GatekeeperWriteOnlyRedactionSpec = {
      fields: ['["auth.token"]', 'metadata["sub.secret"]', "tokens[]"],
      redactedFormat: "length-only",
      redactInApprovalCard: true,
      redactInLogsAndErrors: true,
      neverReadBack: true,
    };
    const res = redactWriteOnlyPayload(
      {
        "auth.token": "literal_dotted_secret_123",
        auth: { token: "nested_not_targeted" },
        metadata: { "sub.secret": "nested_dotted_secret_456" },
        tokens: ["arr_secret_one", "arr_secret_two"],
      },
      literalDotSpec,
    );
    expect(res.leaked).toBe(false);
    expect(res.redactedPayload["auth.token"]).toBe("[redacted, 25 bytes]");
    expect((res.redactedPayload["auth"] as Record<string, unknown>)["token"]).toBe(
      "nested_not_targeted",
    );
    expect((res.redactedPayload["metadata"] as Record<string, unknown>)["sub.secret"]).toBe(
      "[redacted, 24 bytes]",
    );
    expect(res.redactedPayload["tokens"]).toEqual(["[redacted, 14 bytes]", "[redacted, 14 bytes]"]);
    expect(JSON.stringify(res.redactedPayload)).not.toContain("literal_dotted_secret_123");
    expect(JSON.stringify(res.redactedPayload)).not.toContain("nested_dotted_secret_456");
    expect(JSON.stringify(res.redactedPayload)).not.toContain("arr_secret_one");

    // Unquoted "auth.token" matches nested { auth: { token } }, NOT literal key "auth.token"
    const nestedDotSpec: GatekeeperWriteOnlyRedactionSpec = {
      fields: ["auth.token"],
      redactedFormat: "constant",
      redactInApprovalCard: true,
      redactInLogsAndErrors: true,
      neverReadBack: true,
    };
    const nestedRes = redactWriteOnlyPayload(
      {
        "auth.token": "literal_untouched",
        auth: { token: "nested_secret" },
      },
      nestedDotSpec,
    );
    expect(nestedRes.redactedPayload["auth.token"]).toBe("literal_untouched");
    expect((nestedRes.redactedPayload["auth"] as Record<string, unknown>)["token"]).toBe(
      "[redacted]",
    );
  });
});
