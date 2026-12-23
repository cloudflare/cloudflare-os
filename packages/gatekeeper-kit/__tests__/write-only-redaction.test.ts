import { describe, expect, it } from "vitest";
import { parseResponseProjectionPath } from "../src/policy-l1";
import { scaffoldWriteOnlyRedaction } from "../forge/write-only-redaction";
import { compileWithForge } from "../forge/policy-compiler";
import type { RawOpenApiDocument } from "../forge/openapi-prep";
import { defineGatekeeperPolicy, NON_IDEMPOTENT_WRITE_OUTCOME, WRITE_ONLY_SECRET_DEFAULTS, type GatekeeperWriteOnlyRedactionSpec } from "../src/policy";

const spec = (...fields: string[]): GatekeeperWriteOnlyRedactionSpec => ({ fields, ...WRITE_ONLY_SECRET_DEFAULTS });

describe("writeOnlyRedaction compilation", () => {
  const op = "PUT /accounts/{account_id}/secrets";
  const compile = (properties: Record<string, unknown>, writeOnlyRedaction?: unknown, extra: { op?: unknown[]; path?: unknown[]; schemas?: Record<string, unknown> } = {}) => {
    const doc = {
      openapi: "3.1.0",
      info: { title: "Secrets", version: "1.0.0" },
      components: { schemas: extra.schemas ?? {} },
      paths: { "/accounts/{account_id}/secrets": { ...(extra.path ? { parameters: extra.path } : {}), put: {
        operationId: "putSecret",
        parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, ...(extra.op ?? [])],
        requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties } } } },
        responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
      } } },
    } as unknown as RawOpenApiDocument;
    return compileWithForge(doc, defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { secrets: { title: "Secrets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: { [op]: {
        family: "Secrets", slice: "secrets", methodName: "putSecret",
        semantics: { access: "write", dataExposure: "none" },
        actionKind: { tag: "secret.put", label: "Put" },
        delivery: "await-decision",
        risk: { effect: "modify", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
        autoApprovable: false,
        executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        ...(writeOnlyRedaction ? { writeOnlyRedaction: writeOnlyRedaction as GatekeeperWriteOnlyRedactionSpec } : {}),
      } },
    })).operations[op]!;
  };
  const secret = { name: { type: "string" }, text: { type: "string", "x-sensitive": true } };

  it("emits a covering spec and rejects a missing or partial one", () => {
    expect(compile(secret, spec("text")).writeOnlyRedaction).toEqual(spec("text"));
    expect(() => compile(secret)).toThrow(/sensitive request fields \[text\] and must declare writeOnlyRedaction/);
    expect(() => compile(secret, spec("name"))).toThrow(/must cover sensitive request field "text"/);
  });

  it("rejects disabled flags, unknown formats, and malformed fields", () => {
    for (const flag of ["redactInApprovalCard", "redactInLogsAndErrors", "neverReadBack"]) {
      expect(() => compile(secret, { ...spec("text"), [flag]: false })).toThrow(new RegExp(`${flag} must be true`));
    }
    expect(() => compile(secret, { ...spec("text"), redactedFormat: "plain" })).toThrow(/redactedFormat must be/);
    expect(() => compile(secret, spec())).toThrow(/must be non-empty/);
    expect(() => compile(secret, spec("text", "text"))).toThrow(/duplicate path/);
    expect(() => compile(secret, spec("text["))).toThrow(/invalid path/);
  });

  it("rejects sensitive map keys, which value redaction cannot protect", () => {
    const map = { env: { type: "object", propertyNames: { type: "string", "x-sensitive": true }, additionalProperties: { type: "string" } } };
    expect(() => compile(map, spec("env"))).toThrow(/propertyNames are sensitive/);
    for (const name of ["default", "example", "examples"]) expect(() => compile({ [name]: map.env }, spec(`${name}.*`)), name).toThrow(/propertyNames are sensitive/);
  });

  it("rejects sensitive map keys in operation, path, and referenced parameters", () => {
    const Env = { type: "object", propertyNames: { type: "string", "x-sensitive": true }, additionalProperties: { type: "string" } };
    const param = (schema: unknown) => [{ name: "env", in: "query", schema }];
    const plain = { type: "object", additionalProperties: { type: "string", "x-sensitive": true } };
    expect(() => compile({}, spec("env.*"), { op: param(plain) })).not.toThrow();
    for (const extra of [{ op: param(Env) }, { path: param(Env) }, { op: param({ $ref: "#/components/schemas/Env" }), schemas: { Env } }]) {
      expect(() => compile({}, spec("env.*"), extra)).toThrow(/propertyNames are sensitive/);
    }
  });

  it("scaffolds a spec in the grammar the validator accepts", () => {
    const fields = scaffoldWriteOnlyRedaction(['metadata["auth.secret"]', '["items[]"]', "env.*.text", "list[].key"])!.fields;
    expect(fields).toEqual(["metadata.auth\\.secret", "items\\[\\]", "env.*.text", "list[].key"]);
    expect(parseResponseProjectionPath(fields[1]!)).toEqual([{ kind: "prop", name: "items[]" }]);
    const spaced = scaffoldWriteOnlyRedaction(['["api token"]'])!.fields;
    expect(parseResponseProjectionPath(spaced[0]!)).toEqual([{ kind: "prop", name: "api token" }]);
    expect(scaffoldWriteOnlyRedaction(['["token "]'])).toBeUndefined();
    expect(scaffoldWriteOnlyRedaction(["*"])).toBeUndefined();
    expect(scaffoldWriteOnlyRedaction([])).toBeUndefined();
  });
});
