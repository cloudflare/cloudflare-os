import { describe, expect, it } from "vitest";
import {
  applyResponseProjection,
  parseResponseProjectionPath,
} from "../src/policy-l1.js";
import type { RawOpenApiDocument } from "../forge/openapi-prep.ts";
import {
  collectResponseSensitivePaths,
  formatResponseProjectionPath,
  isResponsePathCoveredByOmit,
  validateResponseProjection,
} from "../forge/response-projection.ts";
import { collectResponseSensitiveFields } from "../forge/sensitive-fields.ts";

describe("responseProjection runtime (policy-l1)", () => {
  it("strips nested array, wildcard, and literal dotted paths immutably", () => {
    const input = {
      result: {
        name: "w1",
        bindings: [
          { name: "SECRET", type: "secret_text", text: "super-secret" },
          { name: "KV", type: "kv_namespace" },
        ],
        env: {
          API_KEY: { text: "tok-1", type: "secret_text" },
          PUBLIC: { type: "plain_text" },
        },
        "a.b": "literal-dot-secret",
      },
    };

    const projected = applyResponseProjection(input, [
      "result.bindings[].text",
      "result.env.*.text",
      "result.a\\.b",
    ]);

    expect(projected).toEqual({
      result: {
        name: "w1",
        bindings: [
          { name: "SECRET", type: "secret_text" },
          { name: "KV", type: "kv_namespace" },
        ],
        env: {
          API_KEY: { type: "secret_text" },
          PUBLIC: { type: "plain_text" },
        },
      },
    });
    // Original object is untouched
    expect(input.result.bindings[0]!.text).toBe("super-secret");
    expect(input.result["a.b"]).toBe("literal-dot-secret");
  });

  it("rejects prototype-polluting or malformed projection paths", () => {
    expect(() => parseResponseProjectionPath("__proto__.secret")).toThrow(/forbidden/i);
    expect(() => parseResponseProjectionPath("result.constructor.secret")).toThrow(/forbidden/i);
    expect(() => parseResponseProjectionPath("result.prototype")).toThrow(/forbidden/i);
    expect(() => parseResponseProjectionPath("")).toThrow(/non-empty/i);
  });
});

describe("responseProjection compile-time validation (forge/response-projection)", () => {
  it("treats application/* and */* as JSON-capable media ranges and enforces sensitive paths", () => {
    const doc = {
      openapi: "3.1.0",
      info: { title: "Demo", version: "1.0.0" },
      paths: {
        "/demo": {
          get: {
            operationId: "getDemo",
            responses: {
              "200": {
                description: "OK",
                content: {
                  "*/*": {
                    schema: {
                      type: "object",
                      properties: {
                        result: {
                          type: "object",
                          properties: {
                            secret_value: { type: "string", "x-forge-sensitive": true },
                            safe: { type: "string" },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const sensitive = collectResponseSensitivePaths(undefined, doc, "GET /demo");
    expect(sensitive.map(formatResponseProjectionPath)).toEqual(["result.secret_value"]);

    expect(() =>
      validateResponseProjection(
        "GET /demo",
        undefined,
        { access: "read", dataExposure: "metadata" },
        sensitive,
        doc,
      ),
    ).toThrow(/must declare responseProjection\.omitFields/);

    expect(() =>
      validateResponseProjection(
        "GET /demo",
        { omitFields: ["result.secret_value"] },
        { access: "read", dataExposure: "metadata" },
        sensitive,
        doc,
      ),
    ).not.toThrow();
  });

  it("merges allOf branches non-destructively when validating nested sensitive paths", () => {
    const doc = {
      openapi: "3.1.0",
      info: { title: "AllOf", version: "1.0.0" },
      paths: {
        "/allof": {
          get: {
            operationId: "getAllOf",
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/*": {
                    schema: {
                      allOf: [
                        {
                          type: "object",
                          properties: {
                            result: {
                              type: "object",
                              properties: { a: { type: "string" } },
                            },
                          },
                        },
                        {
                          type: "object",
                          properties: {
                            result: {
                              type: "object",
                              properties: {
                                secret: { type: "string", "x-forge-sensitive": true },
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const sensitive = collectResponseSensitivePaths(undefined, doc, "GET /allof");
    expect(sensitive.map(formatResponseProjectionPath)).toEqual(["result.secret"]);

    expect(() =>
      validateResponseProjection(
        "GET /allof",
        { omitFields: ["result.secret", "result.a"] },
        { access: "read", dataExposure: "metadata" },
        sensitive,
        doc,
      ),
    ).not.toThrow();
  });

  it("rejects whole-response root sensitivity even when omitFields includes '*' (Finding #1)", () => {
    const doc = {
      openapi: "3.1.0",
      info: { title: "RootSensitive", version: "1.0.0" },
      paths: {
        "/root-sensitive": {
          get: {
            operationId: "getRootSensitive",
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      oneOf: [
                        {
                          type: "object",
                          properties: { a: { type: "string" } },
                        },
                        {
                          type: "array",
                          items: { type: "string" },
                        },
                      ],
                      "x-forge-sensitive": true,
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const sensitive = collectResponseSensitivePaths(undefined, doc, "GET /root-sensitive");
    expect(sensitive).toEqual([[]]);
    expect(isResponsePathCoveredByOmit([], [{ kind: "wildcard" }])).toBe(false);

    expect(() =>
      validateResponseProjection(
        "GET /root-sensitive",
        { omitFields: ["*"] },
        { access: "read", dataExposure: "metadata" },
        sensitive,
        doc,
      ),
    ).toThrow(/whole-response Forge-sensitive data.*cannot be redacted/);
  });

  it("fails closed when omitFields references unknown paths or closed objects", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "ClosedObj", version: "1.0.0" },
      paths: {
        "/closed": {
          get: {
            operationId: "getClosed",
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        result: {
                          type: "object",
                          properties: { allowed: { type: "string" } },
                          additionalProperties: false,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    const meta = { access: "read", dataExposure: "metadata" } as const;
    expect(() => validateResponseProjection("GET /closed", { omitFields: ["result.typo"] }, meta, [], doc)).toThrow(
      /not found in OpenAPI 2xx JSON-capable response schema/,
    );
    expect(() => validateResponseProjection("GET /closed", { omitFields: ["result.allowed"] }, meta, [], doc)).not.toThrow();
  });

  it("rejects whole-response sensitivity on response or media entries even when schema is absent (Pass 2 Finding 3)", () => {
    const cases: Array<{ label: string; doc: RawOpenApiDocument }> = [
      {
        label: "response-level x-forge-sensitive with schemaless application/json",
        doc: {
          openapi: "3.1.0",
          info: { title: "SchemalessResponse", version: "1.0.0" },
          paths: {
            "/raw": {
              get: {
                operationId: "getRaw",
                responses: {
                  "200": {
                    description: "OK",
                    "x-forge-sensitive": true,
                    content: { "application/json": {} },
                  },
                },
              },
            },
          },
        },
      },
      {
        label: "media-level x-sensitive with schemaless application/json",
        doc: {
          openapi: "3.1.0",
          info: { title: "SchemalessMedia", version: "1.0.0" },
          paths: {
            "/raw": {
              get: {
                operationId: "getRaw",
                responses: {
                  "200": {
                    description: "OK",
                    content: { "application/json": { "x-sensitive": true } },
                  },
                },
              },
            },
          },
        },
      },
      {
        label: "non-JSON media-level x-forge-sensitive without schema",
        doc: {
          openapi: "3.1.0",
          info: { title: "SchemalessText", version: "1.0.0" },
          paths: {
            "/raw": {
              get: {
                operationId: "getRaw",
                responses: {
                  "200": {
                    description: "OK",
                    content: { "text/plain": { "x-forge-sensitive": true } },
                  },
                },
              },
            },
          },
        },
      },
    ];

    for (const { label, doc } of cases) {
      const sensitive = collectResponseSensitivePaths(undefined, doc, "GET /raw");
      expect(sensitive, label).toEqual([[]]);
      expect(
        () => validateResponseProjection("GET /raw", undefined, { access: "read", dataExposure: "content" }, sensitive, doc),
        `${label} (no projection)`,
      ).toThrow(/whole-response Forge-sensitive data/i);
      expect(
        () => validateResponseProjection("GET /raw", { omitFields: ["*"] }, { access: "read", dataExposure: "content" }, sensitive, doc),
        `${label} (wildcard projection)`,
      ).toThrow(/whole-response Forge-sensitive data/i);
    }
  });

  it("preserves OpenAPI 3.1 $ref sibling constraints in path validation and root sensitivity (Pass 3 Finding 3)", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "RefSiblings", version: "1.0.0" },
      components: {
        schemas: {
          BaseItem: {
            type: "object",
            properties: {
              id: { type: "string" },
            },
          },
          SensitiveRoot: {
            type: "object",
            "x-forge-sensitive": true,
          },
        },
      },
      paths: {
        "/ref-sibling": {
          get: {
            operationId: "getRefSibling",
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        result: {
                          $ref: "#/components/schemas/BaseItem",
                          properties: {
                            siblingSecret: { type: "string", "x-forge-sensitive": true },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "/ref-root-sibling": {
          get: {
            operationId: "getRefRootSibling",
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      $ref: "#/components/schemas/BaseItem",
                      allOf: [{ $ref: "#/components/schemas/SensitiveRoot" }],
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    const sensitive = collectResponseSensitivePaths(undefined, doc, "GET /ref-sibling");
    expect(sensitive).toEqual([[{ kind: "prop", name: "result" }, { kind: "prop", name: "siblingSecret" }]]);
    expect(() =>
      validateResponseProjection(
        "GET /ref-sibling",
        { omitFields: ["result.siblingSecret", "result.id"] },
        { access: "read", dataExposure: "metadata" },
        sensitive,
        doc,
      ),
    ).not.toThrow();

    const rootSensitive = collectResponseSensitivePaths(undefined, doc, "GET /ref-root-sibling");
    expect(rootSensitive).toEqual([[]]);
    expect(() =>
      validateResponseProjection(
        "GET /ref-root-sibling",
        undefined,
        { access: "read", dataExposure: "metadata" },
        rootSensitive,
        doc,
      ),
    ).toThrow(/whole-response Forge-sensitive data/i);
  });

  it("parses quoted sensitive property names containing closing brackets or escaped quotes (Pass 4 Finding 4)", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "BracketKey", version: "1.0.0" },
      paths: {
        "/bracket-key": {
          get: {
            operationId: "getBracketKey",
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        result: {
                          type: "object",
                          properties: {
                            "literal]bracket": { type: "string", "x-forge-sensitive": true },
                            'quoted"]bracket': { type: "string", "x-forge-sensitive": true },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    const sensitive = collectResponseSensitivePaths(undefined, doc, "GET /bracket-key");
    expect(sensitive).toEqual([
      [{ kind: "prop", name: "result" }, { kind: "prop", name: "literal]bracket" }],
      [{ kind: "prop", name: "result" }, { kind: "prop", name: 'quoted"]bracket' }],
    ]);
    expect(() =>
      validateResponseProjection(
        "GET /bracket-key",
        { omitFields: ["result"] },
        { access: "read", dataExposure: "metadata" },
        sensitive,
        doc,
      ),
    ).not.toThrow();
    expect(() =>
      validateResponseProjection(
        "GET /bracket-key",
        { omitFields: ["result.literal\\]bracket"] },
        { access: "read", dataExposure: "metadata" },
        sensitive,
        doc,
      ),
    ).toThrow(/quoted\\"\]bracket/);
    expect(() =>
      validateResponseProjection(
        "GET /bracket-key",
        { omitFields: ["result.literal\\]bracket", 'result.quoted"\\]bracket'] },
        { access: "read", dataExposure: "metadata" },
        sensitive,
        doc,
      ),
    ).not.toThrow();
  });


  it("detects and requires projection for sensitive map keys declared via propertyNames (Pass 6 Finding 1)", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "SensitivePropertyNames", version: "1.0.0" },
      components: {
        schemas: {
          SensitiveKeyName: { type: "string", "x-forge-sensitive": true },
        },
      },
      paths: {
        "/secret-keys": {
          get: {
            operationId: "getSecretKeys",
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        result: {
                          type: "object",
                          propertyNames: { type: "string", "x-forge-sensitive": true },
                          additionalProperties: { type: "string" },
                        },
                        viaRef: {
                          type: "object",
                          propertyNames: { $ref: "#/components/schemas/SensitiveKeyName" },
                          additionalProperties: { type: "string" },
                        },
                        safe: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    const sensitive = collectResponseSensitivePaths(undefined, doc, "GET /secret-keys");
    expect(sensitive.map(formatResponseProjectionPath).toSorted()).toEqual(["result.*", "viaRef.*"]);
    const meta = { access: "read" as const, dataExposure: "metadata" as const };
    expect(() => validateResponseProjection("GET /secret-keys", undefined, meta, sensitive, doc)).toThrow(
      /result\.\*/,
    );
    expect(() => validateResponseProjection("GET /secret-keys", { omitFields: ["safe"] }, meta, sensitive, doc)).toThrow(
      /must cover Forge-sensitive response field/,
    );
    expect(() =>
      validateResponseProjection("GET /secret-keys", { omitFields: ["result.*", "viaRef"] }, meta, sensitive, doc),
    ).not.toThrow();
    expect(
      applyResponseProjection(
        { result: { secret_key_a: "1", secret_key_b: "2" }, viaRef: { secret_key_c: "3" }, safe: "ok" },
        ["result.*", "viaRef"],
      ),
    ).toEqual({ result: {}, safe: "ok" });
  });


  it("rejects OpenAPI $dynamicRef and $recursiveRef instead of silently skipping sensitivity or projection analysis (Pass 9 Finding 2)", () => {
    for (const refKeyword of ["$dynamicRef", "$recursiveRef"] as const) {
      const doc: RawOpenApiDocument = {
        openapi: "3.1.0",
        info: { title: "DynamicRef", version: "1.0.0" },
        components: {
          schemas: {
            SecretNode: {
              $dynamicAnchor: "node",
              $recursiveAnchor: true,
              type: "object",
              properties: {
                secret: { type: "string", "x-forge-sensitive": true },
              },
            },
          },
        },
        paths: {
          "/dynamic": {
            get: {
              operationId: "getDynamic",
              responses: {
                "200": {
                  description: "OK",
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: {
                          result: { [refKeyword]: "#node" },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      };
      expect(() => collectResponseSensitivePaths(undefined, doc, "GET /dynamic")).toThrow(
        new RegExp(`Unsupported OpenAPI \\${refKeyword}`),
      );
      expect(() => collectResponseSensitiveFields(undefined, doc, "/dynamic", "get")).toThrow(
        new RegExp(`Unsupported OpenAPI \\${refKeyword}`),
      );
      expect(() =>
        validateResponseProjection(
          "GET /dynamic",
          { omitFields: ["result.secret"] },
          { access: "read", dataExposure: "metadata" },
          [],
          doc,
        ),
      ).toThrow(new RegExp(`Unsupported OpenAPI \\${refKeyword}`));
    }
  });

});
