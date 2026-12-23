import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  INSTALLED_FORGE_VERSION,
  applySchemaTransformsToOpenApiDocument,
  compileSchemaTransformsToOverlay,
  compileWithForge,
  deriveOpenApiClientOperations,
  scaffoldPolicyBlanks,
  validateOperationResponseShape,
  validateSliceRemediation,
  type RawOpenApiDocument,
} from "../forge/policy-compiler";
import {
  FAIL_CLOSED_POLICY_HINTS,
  POLICY_TODO,
  createPolicyCatalogResolver,
  defineGatekeeperPolicy,
  evaluateOperationPolicy,
  NON_IDEMPOTENT_WRITE_OUTCOME,
  WRITE_ONLY_SECRET_DEFAULTS,
  type CompiledActionPolicy,
  type CompiledOperationMetadata,
  type GatekeeperBlobTransportSpec,
  type GatekeeperResponseShapeSpec,
  type OpenApiSchemaTransform,
  type SliceMetadataSpec,
} from "../src/policy";
import { resolveAndValidateStateMapping } from "../forge/state-mapping";
import { projectFullReplaceSettings } from "../src/policy-l1";
import { matchesResourceUrlPattern } from "@gadgets/workshop-shared/gatekeeper";
import {
  buildResourceUrlFromSpec,
  computeGrantedResourcePatterns,
  computeOAuthScopesForResourcePatterns,
  deriveSupportedResources,
  matchUrlTemplate,
  parseParentCreationUrlFromSpec,
  parseResourceUrlFromSpec,
  renderUrlTemplate,
  resolveLifecycleUrlPattern,
} from "../src/resource-lifecycle";

function makeTestUploadBlobTransport(
  mediaTypes: readonly string[] = ["multipart/form-data"],
): GatekeeperBlobTransportSpec {
  return {
    direction: "upload",
    mediaTypes,
    maxBytes: 1024 * 1024,
    timeoutMs: 30_000,
    upload: {
      metadataPartName: "metadata",
      metadataFilename: "metadata.json",
      reservedPartNames: ["metadata"],
      maxParts: 10,
      maxStoredTotalBytes: 1024 * 1024,
      fileSweepGraceMs: 60_000,
      maxPartPreviewBytes: 4096,
      maxTotalPreviewBytes: 8192,
      maxDescriptionBytes: 16384,
      storageStrategy: "action-file-store",
    },
  };
}

describe("validateOperationResponseShape", () => {
  it("accepts valid envelope, raw, and no-body response shapes", () => {
    const validShapes: GatekeeperResponseShapeSpec[] = [
      { bodyKind: "no-body" },
      { bodyKind: "raw" },
      {
        bodyKind: "envelope",
        resultPresence: "optional",
        resultShape: { kind: "array" },
      },
      {
        bodyKind: "envelope",
        resultPresence: "required",
        resultShape: {
          kind: "object",
          requiredFields: ["id"],
          fieldTypes: { id: "uuid", count: "number", enabled: "boolean" },
        },
      },
      {
        resultPresence: "nullable",
        resultShape: { kind: "any" },
      },
    ];

    for (const shape of validShapes) {
      expect(() => validateOperationResponseShape("GET /items/{id}", shape)).not.toThrow();
    }
  });

  it("rejects raw/no-body combined with resultShape or resultPresence", () => {
    expect(() =>
      validateOperationResponseShape("GET /items", {
        bodyKind: "raw",
        resultShape: { kind: "object" },
      }),
    ).toThrow(/cannot be combined/);

    expect(() =>
      validateOperationResponseShape("DELETE /items/{id}", {
        bodyKind: "no-body",
        resultPresence: "optional",
      }),
    ).toThrow(/cannot be combined/);
  });

  it("rejects malformed empty object resultShape field names", () => {
    expect(() =>
      validateOperationResponseShape("GET /items/{id}", {
        resultShape: { kind: "object", requiredFields: [""] },
      }),
    ).toThrow(/non-empty strings/);

    expect(() =>
      validateOperationResponseShape("GET /items/{id}", {
        resultShape: { kind: "object", fieldTypes: { " ": "string" } },
      }),
    ).toThrow(/empty field name/);
  });
});

describe("validateSliceRemediation", () => {
  const baseSlice: SliceMetadataSpec = {
    id: "widget",
    title: "Widget",
    boundParams: ["accountId", "widgetId"],
    observerStrategy: "per-resource-probe",
    lifecycle: {
      urlOrigin: "https://dash.example.com",
      urlPattern: "https://dash.example.com/:accountId/widgets/:widgetId",
      urlTemplate: "/{accountId}/widgets/{widgetId}",
      urlParams: [
        { name: "accountId", pattern: "^[a-f0-9]{32}$" },
        { name: "widgetId", pattern: "^[a-z0-9-]+$" },
      ],
      baselineOAuthScopes: ["widgets.read"],
      creatable: false,
    },
    remediation: {
      dashboardPath: "/{accountId}/widgets/{widgetId}",
      requiredPermissions: ["Widgets: Read"],
      enablementSummary: "Enable widgets in the dashboard.",
      enablementSteps: ["Open the Widgets tab."],
      errorCodes: {
        "10001": {
          kind: "missing_permission",
          action: "reconnect_token",
          summary: "Token lacks widget read permission.",
          steps: ["Reconnect with Widgets Read scope."],
          dashboardPath: "/{accountId}/widgets",
        },
      },
    },
  };

  it("accepts valid remediation metadata whose dashboard templates match slice params", () => {
    expect(() => validateSliceRemediation("widget", baseSlice)).not.toThrow();
  });

  it("rejects dashboardPath without leading slash or referencing undeclared params", () => {
    expect(() =>
      validateSliceRemediation("widget", {
        ...baseSlice,
        remediation: {
          ...baseSlice.remediation!,
          dashboardPath: "{accountId}/widgets",
        },
      }),
    ).toThrow(/must start with "\/"/);

    expect(() =>
      validateSliceRemediation("widget", {
        ...baseSlice,
        remediation: {
          ...baseSlice.remediation!,
          dashboardPath: "/{accountId}/{unknownParam}",
        },
      }),
    ).toThrow(/undeclared param/);
  });

  it("rejects non-numeric error codes and empty remediation prose", () => {
    expect(() =>
      validateSliceRemediation("widget", {
        ...baseSlice,
        remediation: {
          ...baseSlice.remediation!,
          enablementSummary: "   ",
        },
      }),
    ).toThrow(/enablementSummary must be non-empty/);

    expect(() =>
      validateSliceRemediation("widget", {
        ...baseSlice,
        remediation: {
          ...baseSlice.remediation!,
          errorCodes: {
            NOT_NUMERIC: {
              kind: "invalid_request",
              action: "check_input",
              summary: "Bad input",
              steps: ["Fix input"],
            },
          },
        },
      }),
    ).toThrow(/positive ASCII integer/);
  });
});

describe("compileSchemaTransformsToOverlay", () => {
  const sampleDoc: RawOpenApiDocument = {
    openapi: "3.1.0",
    info: { title: "Sample API", version: "1.0.0" },
    paths: {
      "/accounts/{account_id}/items": {
        post: {
          operationId: "createItem",
          requestBody: {
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ItemResponse" },
              },
            },
          },
          responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
        },
      },
    },
    components: {
      schemas: {
        ItemResponse: {
          type: "object",
          required: ["id", "name", "secret_hash"],
          properties: {
            id: { type: "string", readOnly: true },
            name: { type: "string" },
            secret_hash: { type: "string" },
            meta: {
              type: "object",
              properties: {
                created_at: { type: "string", readOnly: true },
              },
            },
            annotations: {
              type: "object",
              properties: {
                "workers/triggered_by": { type: "string", readOnly: true },
              },
            },
          },
        },
        BindingUnion: {
          oneOf: [
            { $ref: "#/components/schemas/SecretBinding" },
            { $ref: "#/components/schemas/PlainBinding" },
          ],
          discriminator: {
            propertyName: "type",
            mapping: {
              secret_text: "#/components/schemas/SecretBinding",
              plain_text: "#/components/schemas/PlainBinding",
            },
          },
        },
        SecretBinding: {
          type: "object",
          required: ["type", "text"],
          properties: {
            type: { const: "secret_text" },
            text: { type: "string" },
          },
        },
        PlainBinding: {
          type: "object",
          required: ["type", "text"],
          properties: {
            type: { const: "plain_text" },
            text: { type: "string" },
          },
        },
      },
    },
  };

  it("compiles all 6 schema transform kinds into deterministic OpenAPI Overlay 1.0.0 actions", () => {
    const transforms: OpenApiSchemaTransform[] = [
      {
        kind: "defineSchema",
        name: "CustomTag",
        schema: { type: "string", minLength: 1 },
        description: "Define CustomTag",
      },
      {
        kind: "omitSchemaFields",
        sourceSchema: "SecretBinding",
        targetSchema: "SecretBindingRedacted",
        omitFields: ["text"],
        description: "Redact secret text from SecretBinding",
        schemaDescription: "Redacted secret binding",
      },
      {
        kind: "rewriteDiscriminatedUnion",
        sourceSchema: "BindingUnion",
        targetSchema: "BindingUnionRedacted",
        replaceVariants: {
          SecretBinding: "SecretBindingRedacted",
        },
        arrayWrapper: "BindingListRedacted",
        description: "Rewrite BindingUnion to use redacted secret variant",
      },
      {
        kind: "deriveWriteInputSchema",
        sourceSchema: "ItemResponse",
        targetSchema: "ItemWriteInput",
        omitFields: ["secret_hash"],
        stripReadOnlyOnSource: true,
        clearReadOnlyNestedFields: [["meta", "*"], ["annotations", "workers/triggered_by"]],
        description: "Derive write input schema from ItemResponse",
      },
      {
        kind: "retargetRef",
        target:
          "$.paths['/accounts/{account_id}/items'].post.requestBody.content['application/json'].schema",
        schemaName: "ItemWriteInput",
        description: "Retarget createItem request body to ItemWriteInput",
      },
      {
        kind: "patchSchema",
        target: "$.components.schemas.ItemResponse.properties.name",
        update: { maxLength: 64 },
        description: "Bound ItemResponse.name maxLength",
      },
    ];

    const overlay = compileSchemaTransformsToOverlay(sampleDoc, transforms, {
      title: "Sample Overlay",
      version: "1.2.3",
    });

    expect(overlay.overlay).toBe("1.0.0");
    expect(overlay.info).toEqual({ title: "Sample Overlay", version: "1.2.3" });

    // 1 defineSchema + 1 omitSchemaFields + 1 rewriteDiscriminatedUnion + 4 deriveWriteInputSchema (update + stripReadOnly + 2 clearNested) + 1 retargetRef + 1 patchSchema = 9
    expect(overlay.actions).toHaveLength(9);
    for (const action of overlay.actions) {
      expect(action.description.trim().length).toBeGreaterThan(0);
    }

    const omitted = overlay.actions[1]?.update?.SecretBindingRedacted as Record<string, unknown>;
    expect(omitted.required).toEqual(["type"]);
    expect(Object.keys(omitted.properties as Record<string, unknown>)).toEqual(["type"]);

    const unionUpdate = overlay.actions[2]?.update as Record<string, Record<string, unknown>>;
    expect(unionUpdate.BindingUnionRedacted.oneOf).toEqual([
      { $ref: "#/components/schemas/SecretBindingRedacted" },
      { $ref: "#/components/schemas/PlainBinding" },
    ]);
    expect(
      (unionUpdate.BindingUnionRedacted.discriminator as { mapping: Record<string, string> })
        .mapping.secret_text,
    ).toBe("#/components/schemas/SecretBindingRedacted");
    expect(unionUpdate.BindingListRedacted).toEqual({
      type: "array",
      items: { $ref: "#/components/schemas/BindingUnionRedacted" },
    });

    const writeInput = overlay.actions[3]?.update?.ItemWriteInput as Record<string, unknown>;
    expect(writeInput.required).toEqual(["id", "name"]);
    expect((writeInput.properties as Record<string, Record<string, unknown>>).id.readOnly).toBeUndefined();
    expect(overlay.actions[4]).toMatchObject({
      target: "$.components.schemas.ItemResponse.properties.*.readOnly",
      remove: true,
    });
    expect(overlay.actions[5]).toMatchObject({
      target: "$.components.schemas.ItemResponse.properties.meta.properties.*.readOnly",
      remove: true,
    });
    expect(overlay.actions[6]).toMatchObject({
      target:
        "$.components.schemas.ItemResponse.properties.annotations.properties['workers/triggered_by'].readOnly",
      remove: true,
    });
    expect(overlay.actions[7]).toMatchObject({
      update: { $ref: "#/components/schemas/ItemWriteInput" },
    });
    expect(overlay.actions[8]).toMatchObject({
      target: "$.components.schemas.ItemResponse.properties.name",
      update: { maxLength: 64 },
    });
  });


  it("removes operation parameters by name/in even when upstream parameter order shifts or uses $ref", () => {
    const paramDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Param Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/workers/{worker_id}": {
          delete: {
            operationId: "deleteWorker",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "dry_run", in: "query", required: false, schema: { type: "boolean" } },
              { $ref: "#/components/parameters/ForceQueryParam" },
              { name: "worker_id", in: "path", required: true, schema: { type: "string" } },
              { name: "force", in: "header", required: false, schema: { type: "string" } },
            ],
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/shared/{id}": {
          parameters: [{ name: "force", in: "query", schema: { type: "boolean" } }],
          delete: {
            operationId: "deleteShared",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
      components: {
        parameters: {
          ForceQueryParam: {
            name: "force",
            in: "query",
            required: false,
            schema: { type: "boolean" },
          },
        },
      },
    };

    // Ambiguous name across query + header fails closed unless parameterIn is specified
    expect(() =>
      compileSchemaTransformsToOverlay(paramDoc, [
        {
          kind: "removeOperationParameter",
          path: "/accounts/{account_id}/workers/{worker_id}",
          method: "delete",
          parameterName: "force",
          description: "Ambiguous force removal",
        },
      ]),
    ).toThrow(/matched 2 parameters.*specify parameterIn/);

    // Removing two parameters sequentially adjusts the second emitted index after the first splice
    const overlay = compileSchemaTransformsToOverlay(paramDoc, [
      {
        kind: "removeOperationParameter",
        path: "/accounts/{account_id}/workers/{worker_id}",
        method: "delete",
        parameterName: "dry_run",
        parameterIn: "query",
        description: "Remove dry_run query param",
      },
      {
        kind: "removeOperationParameter",
        path: "/accounts/{account_id}/workers/{worker_id}",
        method: "delete",
        parameterName: "force",
        parameterIn: "query",
        description: "Remove force query param",
      },
    ]);
    expect(overlay.actions).toEqual([
      {
        target: "$.paths['/accounts/{account_id}/workers/{worker_id}'].delete.parameters[1]",
        description: "Remove dry_run query param",
        remove: true,
      },
      {
        target: "$.paths['/accounts/{account_id}/workers/{worker_id}'].delete.parameters[1]",
        description: "Remove force query param",
        remove: true,
      },
    ]);

    const transformed = applySchemaTransformsToOpenApiDocument(paramDoc, [
      {
        kind: "removeOperationParameter",
        path: "/accounts/{account_id}/workers/{worker_id}",
        method: "delete",
        parameterName: "dry_run",
        parameterIn: "query",
        description: "Remove dry_run query param",
      },
      {
        kind: "removeOperationParameter",
        path: "/accounts/{account_id}/workers/{worker_id}",
        method: "delete",
        parameterName: "force",
        parameterIn: "query",
        description: "Remove force query param",
      },
    ]);
    const deleteOp = transformed.paths?.["/accounts/{account_id}/workers/{worker_id}"]?.delete as
      | { parameters?: Array<{ name?: string; in?: string }> }
      | undefined;
    expect(deleteOp?.parameters?.map((p) => `${p.in}:${p.name}`)).toEqual([
      "path:account_id",
      "path:worker_id",
      "header:force",
    ]);

    // Missing parameter fails closed
    expect(() =>
      compileSchemaTransformsToOverlay(paramDoc, [
        {
          kind: "removeOperationParameter",
          path: "/accounts/{account_id}/workers/{worker_id}",
          method: "delete",
          parameterName: "nonexistent",
          description: "Missing param",
        },
      ]),
    ).toThrow(/was not found/);

    });

  it("rejects schema name collisions in schema-creating transforms unless removed first", () => {
    expect(() =>
      compileSchemaTransformsToOverlay(sampleDoc, [
        {
          kind: "defineSchema",
          name: "SecretBinding",
          schema: { type: "object" },
          description: "Overwrite existing schema",
        },
      ]),
    ).toThrow(/already exists in components\.schemas/);

    expect(() =>
      compileSchemaTransformsToOverlay(sampleDoc, [
        {
          kind: "omitSchemaFields",
          sourceSchema: "SecretBinding",
          targetSchema: "SecretBinding",
          omitFields: ["text"],
          description: "Overwrite source in place",
        },
      ]),
    ).toThrow(/already exists in components\.schemas/);

    expect(() =>
      compileSchemaTransformsToOverlay(sampleDoc, [
        {
          kind: "deriveWriteInputSchema",
          sourceSchema: "ItemResponse",
          targetSchema: "PlainBinding",
          description: "Collide with existing schema",
        },
      ]),
    ).toThrow(/already exists in components\.schemas/);

    expect(() =>
      compileSchemaTransformsToOverlay(sampleDoc, [
        {
          kind: "rewriteDiscriminatedUnion",
          sourceSchema: "BindingUnion",
          targetSchema: "BindingUnionClean",
          replaceVariants: { SecretBinding: "PlainBinding" },
          arrayWrapper: "ItemResponse",
          description: "Collide arrayWrapper with existing schema",
        },
      ]),
    ).toThrow(/already exists in components\.schemas/);

    // Removing the schema first allows re-defining it cleanly without recursive merge leftovers
    const replaced = compileSchemaTransformsToOverlay(sampleDoc, [
      {
        kind: "patchSchema",
        target: "$.components.schemas.PlainBinding",
        remove: true,
        description: "Remove PlainBinding before redefining",
      },
      {
        kind: "defineSchema",
        name: "PlainBinding",
        schema: { type: "object", properties: { name: { type: "string" } } },
        description: "Redefine PlainBinding cleanly",
      },
    ]);
    expect(replaced.actions).toHaveLength(2);
  });

  it("preserves payload properties and examples literally named readOnly in deriveWriteInputSchema", () => {
    const readOnlyFieldDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "ReadOnly Field API", version: "1.0.0" },
      components: {
        schemas: {
          MountConfig: {
            type: "object",
            required: ["id", "readOnly"],
            example: { id: "m1", readOnly: true },
            properties: {
              id: { type: "string", readOnly: true },
              readOnly: {
                type: "boolean",
                description: "Whether the mount is read-only",
                default: false,
              },
              nested: {
                type: "object",
                additionalProperties: {
                  type: "string",
                  readOnly: true,
                },
                properties: {
                  readOnly: { type: "boolean", readOnly: true },
                },
              },
            },
          },
        },
      },
    };

    const overlay = compileSchemaTransformsToOverlay(readOnlyFieldDoc, [
      {
        kind: "deriveWriteInputSchema",
        sourceSchema: "MountConfig",
        targetSchema: "MountConfigInput",
        description: "Derive write input preserving readOnly payload field",
      },
    ]);
    const derived = overlay.actions[0]?.update?.["MountConfigInput"] as {
      required?: string[];
      example?: Record<string, unknown>;
      properties: {
        id: Record<string, unknown>;
        readOnly: Record<string, unknown>;
        nested: {
          additionalProperties: Record<string, unknown>;
          properties: { readOnly: Record<string, unknown> };
        };
      };
    };

    expect(derived.required).toEqual(["id", "readOnly"]);
    expect(derived.example).toEqual({ id: "m1", readOnly: true });
    expect(derived.properties.id).toEqual({ type: "string" });
    expect(derived.properties.readOnly).toEqual({
      type: "boolean",
      description: "Whether the mount is read-only",
      default: false,
    });
    expect(derived.properties.nested.additionalProperties).toEqual({ type: "string" });
    expect(derived.properties.nested.properties.readOnly).toEqual({ type: "boolean" });
  });


  it("rejects rewriteDiscriminatedUnion when a target variant only appears in discriminator.mapping or nested inside allOf", () => {
    const nestedAllOfDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Nested Union API", version: "1.0.0" },
      components: {
        schemas: {
          SecretBinding: { type: "object", properties: { text: { type: "string" } } },
          PlainBinding: { type: "object", properties: { name: { type: "string" } } },
          NestedUnion: {
            oneOf: [
              { allOf: [{ $ref: "#/components/schemas/SecretBinding" }] },
              { $ref: "#/components/schemas/PlainBinding" },
            ],
            discriminator: {
              propertyName: "type",
              mapping: {
                secret_text: "#/components/schemas/SecretBinding",
                plain_text: "#/components/schemas/PlainBinding",
              },
            },
          },
        },
      },
    };

    expect(() =>
      compileSchemaTransformsToOverlay(nestedAllOfDoc, [
        {
          kind: "rewriteDiscriminatedUnion",
          sourceSchema: "NestedUnion",
          targetSchema: "NestedUnionClean",
          replaceVariants: { SecretBinding: "PlainBinding" },
          description: "Cannot silently leave SecretBinding wrapped inside allOf",
        },
      ]),
    ).toThrow(/direct \$ref member of oneOf/);

  });

  it("throws when omitting a missing field, rewriting an unknown variant, retargeting an unknown schema, or omitting description", () => {
    expect(() =>
      compileSchemaTransformsToOverlay(sampleDoc, [
        {
          kind: "omitSchemaFields",
          sourceSchema: "SecretBinding",
          targetSchema: "BadOmit",
          omitFields: ["does_not_exist"],
          description: "Invalid omit",
        },
      ]),
    ).toThrow(/cannot omit missing property/);

    expect(() =>
      compileSchemaTransformsToOverlay(sampleDoc, [
        {
          kind: "rewriteDiscriminatedUnion",
          sourceSchema: "BindingUnion",
          targetSchema: "BadUnion",
          replaceVariants: { MissingVariant: "PlainBinding" },
          description: "Invalid union rewrite",
        },
      ]),
    ).toThrow(/did not find variant/);

    expect(() =>
      compileSchemaTransformsToOverlay(sampleDoc, [
        {
          kind: "retargetRef",
          target: "$.components.schemas.ItemResponse",
          schemaName: "DoesNotExist",
          description: "Invalid retarget",
        },
      ]),
    ).toThrow(/unknown schema/);

    expect(() =>
      compileSchemaTransformsToOverlay(sampleDoc, [
        {
          kind: "patchSchema",
          target: "$.components.schemas.ItemResponse.properties.name",
          update: { maxLength: 64 },
          description: "   ",
        },
      ]),
    ).toThrow(/non-empty description/);
  });
});

describe("compileWithForge integration with responseShape and remediation", () => {
  it("validates responseShape and slice remediation during compilation and emits them into the catalog", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Widget API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          get: {
            operationId: "getWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { id: { type: "string" } } },
                  },
                },
              },
            },
          },
        },
      },
    };

    const policy = defineGatekeeperPolicy({
      overlay: "test-widgets-v1",
      slices: {
        widget: {
          title: "Widget",
          boundParams: ["account_id", "widget_id"],
          observerStrategy: "per-resource-probe",
          lifecycle: {
            urlOrigin: "https://dash.example.com",
            urlPattern: "https://dash.example.com/:accountId/widgets/:widgetId",
            urlTemplate: "/{accountId}/widgets/{widgetId}",
            urlParams: [
              { name: "accountId", pattern: "^[a-f0-9]{32}$" },
              { name: "widgetId", pattern: "^[a-z0-9-]+$" },
            ],
            baselineOAuthScopes: ["widgets.read"],
            creatable: false,
          },
          resourceDescriptor: {
            title: "Example Widget",
            description: "Inspect a widget.",
            grantable: true,
          },
          remediation: {
            dashboardPath: "/{accountId}/widgets/{widgetId}",
            requiredPermissions: ["Widgets: Read"],
            enablementSummary: "Enable widgets.",
            enablementSteps: ["Open Widgets."],
          },
        },
      },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widget",
          methodName: "getWidget",
          semantics: {
            access: "read",
            dataExposure: "metadata",
            requestCodec: "none",
            responseCodecs: ["json"],
          },
          responseShape: {
            bodyKind: "envelope",
            resultPresence: "required",
            resultShape: {
              kind: "object",
              requiredFields: ["id"],
              fieldTypes: { id: "string" },
            },
          },
        },
      },
    });

    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    const compiledOp = compiled.operations["GET /accounts/{account_id}/widgets/{widget_id}"];
    expect(compiledOp?.requestCodec).toBe("none");
    expect(compiledOp?.responseCodecs).toEqual(["json"]);
    expect(compiledOp?.responseShape).toEqual({
      bodyKind: "envelope",
      resultPresence: "required",
      resultShape: {
        kind: "object",
        requiredFields: ["id"],
        fieldTypes: { id: "string" },
      },
    });

    const resources = deriveSupportedResources(compiled.slices);
    expect(resources).toEqual([
      {
        id: "widget",
        urlPattern: "https://dash.example.com/:accountId/widgets/:widgetId",
        title: "Example Widget",
        description: "Inspect a widget.",
        grantable: true,
      },
    ]);
  });

  it("validates every dualScope oauthAnyOf grant alternative even when lifecycle.baselineOAuthScopes is set", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Widget API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          get: {
            operationId: "getWidget",
            "x-forge-oauth-scopes": ["widgets.read"],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const policy = defineGatekeeperPolicy({
      overlay: "test-widgets-oauth-v1",
      slices: {
        widget: {
          title: "Widget",
          boundParams: ["account_id", "widget_id"],
          observerStrategy: "per-resource-probe",
          dualScope: {
            scopeParam: "account_id",
            oauthScopes: ["widgets.read"],
            oauthAnyOf: [["widgets.metadata"], ["widgets.read"]],
          },
          lifecycle: {
            urlOrigin: "https://dash.example.com",
            urlPattern: "https://dash.example.com/:accountId/widgets/:widgetId",
            urlTemplate: "/{accountId}/widgets/{widgetId}",
            urlParams: [
              { name: "accountId", pattern: "^[a-f0-9]{32}$" },
              { name: "widgetId", pattern: "^[a-z0-9-]+$" },
            ],
            baselineOAuthScopes: ["widgets.read"],
            creatable: false,
          },
        },
      },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widget",
          methodName: "getWidget",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });

    expect(() => compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" })).toThrow(
      /oauthAnyOf group \[widgets\.metadata\]/,
    );
  });

  it("rejects requiredOAuthScopes that cannot be jointly satisfied by one obtainable grant set", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Step-up API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          delete: {
            operationId: "deleteWidget",
            "x-forge-oauth-scopes": ["step.a", "step.b"],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const splitPolicy = defineGatekeeperPolicy({
      overlay: "test-split-stepup-v1",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id", "widget_id"],
          observerStrategy: "per-resource-probe",
          dualScope: {
            scopeParam: "account_id",
            oauthScopes: ["base"],
            oauthAnyOf: [
              ["base", "step.a"],
              ["base", "step.b"],
            ],
          },
          lifecycle: {
            urlOrigin: "https://dash.example.com",
            urlPattern: "https://dash.example.com/:accountId/widgets/:widgetId",
            urlTemplate: "/{accountId}/widgets/{widgetId}",
            urlParams: [
              { name: "accountId", pattern: "^[a-f0-9]{32}$" },
              { name: "widgetId", pattern: "^[a-z0-9-]+$" },
            ],
            baselineOAuthScopes: ["base"],
            incrementalGrant: {
              id: "step-a",
              grantPattern: "https://dash.example.com/:accountId/admin",
              scopes: ["step.a"],
              pollMs: 1000,
              waitMs: 5000,
            },
            creatable: false,
          },
        },
      },
      operations: {
        "DELETE /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widgets",
          methodName: "deleteWidget",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "widget.delete", label: "Delete Widget" },
          delivery: "await-decision",
          risk: {
            effect: "destructive",
            reversibility: "irreversible",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          requiredOAuthScopes: ["step.a", "step.b"],
        },
      },
    });

    expect(() => compileWithForge(doc, splitPolicy, { forgePackageVersion: "0.4.0" })).toThrow(
      /cannot be obtained together via slice "widgets" lifecycle baseline \+ incrementalGrant scopes/,
    );

    // Without lifecycle, oauthAnyOf still rejects scopes split across disjoint alternatives.
    const noLifecyclePolicy = defineGatekeeperPolicy({
      overlay: "test-split-anyof-v1",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id", "widget_id"],
          observerStrategy: "per-resource-probe",
          dualScope: {
            scopeParam: "account_id",
            oauthScopes: ["base"],
            oauthAnyOf: [
              ["base", "step.a"],
              ["base", "step.b"],
            ],
          },
        },
      },
      operations: splitPolicy.operations,
    });

    expect(() =>
      compileWithForge(doc, noLifecyclePolicy, { forgePackageVersion: "0.4.0" }),
    ).toThrow(/not jointly supplied by any single slice "widgets" oauthAnyOf grant set/);
  });

  it("marks policy sensitiveSchemas with x-forge-sensitive without mutating input OpenAPI", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Env Map API", version: "1.0.0" },
      components: {
        schemas: {
          OpenEnvMap: {
            type: "object",
            additionalProperties: {
              type: "object",
              properties: { type: { type: "string" } },
              additionalProperties: true,
            },
          },
          VersionPayload: {
            type: "object",
            properties: {
              name: { type: "string" },
              env: { allOf: [{ $ref: "#/components/schemas/OpenEnvMap" }] },
            },
          },
        },
      },
      paths: {
        "/accounts/{account_id}/versions": {
          post: {
            operationId: "createVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/VersionPayload" },
                },
              },
            },
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/VersionPayload" },
                  },
                },
              },
            },
          },
        },
      },
    };

    const policy = defineGatekeeperPolicy({
      overlay: "test-sensitive-schemas-v1",
      sensitiveSchemas: ["OpenEnvMap"],
      slices: {
        versions: {
          title: "Versions",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/versions": {
          family: "Versions",
          slice: "versions",
          methodName: "createVersion",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "version.create", label: "Create Version" },
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          writeOnlyRedaction: { fields: ["env"], ...WRITE_ONLY_SECRET_DEFAULTS },
        },
      },
    });

    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    expect(compiled.operations["POST /accounts/{account_id}/versions"]?.sensitiveFields).toEqual([
      "env",
    ]);
    expect(
      (
        (doc["components"] as { schemas?: Record<string, Record<string, unknown>> } | undefined)
          ?.schemas
      )?.OpenEnvMap?.["x-forge-sensitive"],
    ).toBeUndefined();

    const missingSchemaPolicy = defineGatekeeperPolicy({
      ...policy,
      sensitiveSchemas: ["DoesNotExist"],
    });
    expect(() =>
      compileWithForge(doc, missingSchemaPolicy, { forgePackageVersion: "0.4.0" }),
    ).toThrow(/sensitiveSchemas references unknown schema "DoesNotExist"/);
  });

  it("rejects access='read' combined with quirks.dynamicEvaluator at compile time and fails closed at runtime", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Widget API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets": {
          get: {
            operationId: "listWidgets",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const policy = defineGatekeeperPolicy({
      overlay: "test-read-dynamic-v1",
      slices: {
        widget: {
          title: "Widget",
          boundParams: ["account_id"],
          observerStrategy: "account-or-role-check",
        },
      },
      operations: {
        "GET /accounts/{account_id}/widgets": {
          family: "Widgets",
          slice: "widget",
          methodName: "listWidgets",
          semantics: { access: "read", dataExposure: "metadata" },
          quirks: { dynamicEvaluator: "evalWidget" },
        },
      },
    });

    expect(() => compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" })).toThrow(
      /quirks\.dynamicEvaluator.*cannot be classified as access="read"/,
    );

    const malformedOp: CompiledOperationMetadata = {
      key: "GET /accounts/{account_id}/widgets",
      httpMethod: "GET",
      path: "/accounts/{account_id}/widgets",
      forgeGroup: "widgets",
      forgeMethod: "listWidgets",
      summary: "List widgets",
      deprecated: false,
      hidden: false,
      apiTokenGroups: [],
      requestMediaTypes: [],
      sensitiveFields: [],
      dtsSignature: "() => Promise<unknown>",
      family: "Widgets",
      slice: "widget",
      methodName: "listWidgets",
      access: "read",
      dataExposure: "metadata",
      actionTags: [],
      quirks: { dynamicEvaluator: "evalWidget" },
    };

    const verdict = evaluateOperationPolicy({}, malformedOp, {}, {
      evalWidget: () => ({ resolvedAccess: "write", reason: "mutates" }),
    });
    expect(verdict.effectiveAccess).toBe("write");
    expect(verdict.autoApprovable).toBe(false);
    expect(verdict.delivery).toBe("await-decision");
  });

    it("blocks dynamic read short-circuit when evaluator sets forbidAutoApprove or forceAwaitDecision", () => {
      const dynamicOp: CompiledOperationMetadata = {
        key: "POST /accounts/{account_id}/widgets/run",
        httpMethod: "POST",
        path: "/accounts/{account_id}/widgets/run",
        forgeGroup: "widgets",
        forgeMethod: "runWidget",
        summary: "Run widget action",
        deprecated: false,
        hidden: false,
        apiTokenGroups: [],
        requestMediaTypes: ["application/json"],
        sensitiveFields: [],
        dtsSignature: "() => Promise<unknown>",
        family: "Widgets",
        slice: "widget",
        methodName: "runWidget",
        access: "dynamic",
        dataExposure: "metadata",
        actionTags: ["widget.run"],
        quirks: {
          dynamicEvaluator: "evalRun",
          readOnlyPostReason: "Widget dry-run query never mutates state.",
        },
      };
    const actions: Record<string, CompiledActionPolicy> = {
      "widget.run": {
        tag: "widget.run",
        label: "Run widget",
        operationKey: dynamicOp.key,
        slice: "widget",
        autoApprovable: true,
        delivery: "continue-with-simulation",
        policyHints: {
          effect: "modify",
          reversibility: "automatic",
          blastRadius: "item",
          costImpact: "none",
          permissionChange: false,
          dataExposure: "metadata",
        },
        forgeRequiresConfirmation: false,
        clampedByForgeConfirmation: false,
      },
    };

    const forbidVerdict = evaluateOperationPolicy(actions, dynamicOp, {}, {
      evalRun: () => ({ resolvedAccess: "read", forbidAutoApprove: true }),
    });
    expect(forbidVerdict.autoApprovable).toBe(false);
    expect(forbidVerdict.delivery).toBe("await-decision");
    expect(forbidVerdict.escalationReason).toMatch(/cannot short-circuit as a read/);

    const awaitVerdict = evaluateOperationPolicy(actions, dynamicOp, {}, {
      evalRun: () => ({ resolvedAccess: "read", forceAwaitDecision: true }),
    });
    expect(awaitVerdict.effectiveAccess).toBe("write");
    expect(awaitVerdict.autoApprovable).toBe(false);
    expect(awaitVerdict.delivery).toBe("await-decision");
    expect(awaitVerdict.escalationReason).toMatch(/cannot short-circuit as a read/);

    const explicitWriteAwaitVerdict = evaluateOperationPolicy(actions, dynamicOp, {}, {
      evalRun: () => ({ resolvedAccess: "write", forceAwaitDecision: true }),
    });
    expect(explicitWriteAwaitVerdict.effectiveAccess).toBe("write");
    expect(explicitWriteAwaitVerdict.autoApprovable).toBe(true);
    expect(explicitWriteAwaitVerdict.delivery).toBe("await-decision");

    const bothVerdict = evaluateOperationPolicy(actions, dynamicOp, {}, {
      evalRun: () => ({
        resolvedAccess: "read",
        forbidAutoApprove: true,
        forceAwaitDecision: true,
        reason: "Manual review required",
      }),
    });
    expect(bothVerdict.autoApprovable).toBe(false);
    expect(bothVerdict.delivery).toBe("await-decision");
    expect(bothVerdict.escalationReason).toBe("Manual review required");
  });

  it("rejects declared requestCodec when the OpenAPI operation has no requestBody", () => {
    const noBodyDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "No Body API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          post: {
            operationId: "triggerWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const withCodec = defineGatekeeperPolicy({
      overlay: "test-nobody-codec-v1",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id", "widget_id"],
          observerStrategy: "per-resource-probe",
          lifecycle: {
            urlOrigin: "https://dash.example.com",
            urlPattern: "https://dash.example.com/:accountId/widgets/:widgetId",
            urlTemplate: "/{accountId}/widgets/{widgetId}",
            urlParams: [
              { name: "accountId", pattern: "^[a-f0-9]{32}$" },
              { name: "widgetId", pattern: "^[a-z0-9-]+$" },
            ],
            baselineOAuthScopes: ["widgets.write"],
            creatable: false,
          },
        },
      },
      operations: {
        "POST /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widgets",
          methodName: "triggerWidget",
          semantics: {
            access: "write",
            dataExposure: "metadata",
            requestCodec: "multipart",
            responseCodecs: ["json"],
          },
          actionKind: {
            tag: "widget.trigger",
            label: "Trigger widget",
          },
          autoApprovable: false,
          delivery: "await-decision",
          blobTransport: makeTestUploadBlobTransport(),
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          risk: {
            effect: "modify",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
        },
      },
    });

    expect(() => compileWithForge(noBodyDoc, withCodec, { forgePackageVersion: "0.4.0" })).toThrow(
      /defines no requestBody/,
    );

    const { blobTransport: _omittedBlobTransport, ...withoutBlobTransport } =
      withCodec.operations["POST /accounts/{account_id}/widgets/{widget_id}"]!;
    const withNoneCodec = defineGatekeeperPolicy({
      ...withCodec,
      operations: {
        "POST /accounts/{account_id}/widgets/{widget_id}": {
          ...withoutBlobTransport,
          semantics: {
            access: "write",
            dataExposure: "metadata",
            requestCodec: "none",
            responseCodecs: ["json"],
          },
        },
      },
    });
    const compiled = compileWithForge(noBodyDoc, withNoneCodec, { forgePackageVersion: "0.4.0" });
    expect(compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}"]?.requestCodec).toBe(
      "none",
    );

    const emptyContentBodyDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Empty Body Media API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          post: {
            operationId: "triggerWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {},
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const withTextCodec = defineGatekeeperPolicy({
      overlay: "test-empty-body-codec",
      slices: {
        widget: {
          title: "Widgets",
          boundParams: ["account_id", "widget_id"],
          observerStrategy: "per-resource-probe",
          lifecycle: {
            urlOrigin: "https://dash.example.com",
            urlPattern: "https://dash.example.com/:accountId/widgets/:widgetId",
            urlTemplate: "/{accountId}/widgets/{widgetId}",
            urlParams: [
              { name: "accountId", pattern: "^[a-f0-9]{32}$" },
              { name: "widgetId", pattern: "^[a-z0-9-]+$" },
            ],
            baselineOAuthScopes: ["widgets:read"],
            creatable: false,
          },
        },
      },
      operations: {
        "POST /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widget",
          methodName: "triggerWidget",
          semantics: {
            access: "write",
            dataExposure: "metadata",
            requestCodec: "text",
            responseCodecs: ["json"],
          },
          actionKind: { tag: "widget.trigger", label: "Trigger Widget" },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          delivery: "await-decision",
          risk: {
            effect: "modify",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
        },
      },
    });
    expect(() =>
      compileWithForge(emptyContentBodyDoc, withTextCodec, { forgePackageVersion: "0.4.0" }),
    ).toThrow(/requestBody has no media types/);
  });

  it("allows any x-fern-audiences by default and enforces allowedFernAudiences when configured", () => {
    const audienceDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Audience API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/public-items": {
          get: {
            operationId: "listPublicItems",
            "x-fern-audiences": ["public"],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-audience-v1",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
          lifecycle: {
            urlOrigin: "https://dash.example.com",
            urlPattern: "https://dash.example.com/:accountId/items",
            urlTemplate: "/{accountId}/items",
            urlParams: [{ name: "accountId", pattern: "^[a-f0-9]{32}$" }],
            baselineOAuthScopes: ["items.read"],
            creatable: false,
          },
        },
      },
      operations: {
        "GET /accounts/{account_id}/public-items": {
          family: "Items",
          slice: "items",
          methodName: "listPublicItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });

    // Provider-agnostic default: allows x-fern-audiences: ["public"]
    expect(
      compileWithForge(audienceDoc, policy, { forgePackageVersion: "0.4.0" }).operations[
        "GET /accounts/{account_id}/public-items"
      ]?.methodName,
    ).toBe("listPublicItems");
    expect(
      scaffoldPolicyBlanks(audienceDoc, ["GET /accounts/{account_id}/public-items"]),
    ).toHaveLength(1);

    // Configured provider allowlist: rejects ["public"] when only ["sdk"] is allowed
    expect(() =>
      compileWithForge(audienceDoc, policy, {
        forgePackageVersion: "0.4.0",
        allowedFernAudiences: ["sdk"],
      }),
    ).toThrow(/disallowed x-fern-audiences/);
    expect(() =>
      scaffoldPolicyBlanks(audienceDoc, ["GET /accounts/{account_id}/public-items"], undefined, {
        allowedFernAudiences: ["sdk"],
      }),
    ).toThrow(/disallowed x-fern-audiences/);
  });

  it("emits dataExposure inside semantics in scaffoldPolicyBlanks", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Widget API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets": {
          get: {
            operationId: "listWidgets",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const [blank] = scaffoldPolicyBlanks(doc, ["GET /accounts/{account_id}/widgets"]);
    expect(blank).toBeDefined();
    if (!blank) return;
    expect(blank.policy).not.toHaveProperty("dataExposure");
    expect((blank.policy as { semantics?: Record<string, unknown> }).semantics).toEqual({
      access: "read",
      dataExposure: "__GATEKEEPER_POLICY_TODO__",
    });
  });
});

describe("Pass 5 compiler & runtime invariants", () => {
  it("preserves whole-body and container sensitivity when sensitiveSchemas is used directly as payload, array, or map", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Sensitive Payload API", version: "1.0.0" },
      components: {
        schemas: {
          SecretMap: {
            type: "object",
            additionalProperties: { type: "string" },
          },
          SecretStr: {
            type: "string",
            "x-sensitive": true,
          },
        },
      },
      paths: {
        "/accounts/{account_id}/secrets/bare": {
          post: {
            operationId: "postBareSecret",
            "x-forge-group-name": "secrets",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": { schema: { $ref: "#/components/schemas/SecretMap" } },
              },
            },
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": { schema: { $ref: "#/components/schemas/SecretMap" } },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/secrets/array": {
          post: {
            operationId: "postSecretArray",
            "x-forge-group-name": "secrets",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "array", items: { $ref: "#/components/schemas/SecretStr" } },
                },
              },
            },
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      additionalProperties: { $ref: "#/components/schemas/SecretStr" },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };

    const policy = defineGatekeeperPolicy({
      overlay: "test-sensitive-payloads-v1",
      sensitiveSchemas: ["SecretMap"],
      slices: {
        secrets: {
          title: "Secrets",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/secrets/bare": {
          family: "Secrets",
          slice: "secrets",
          methodName: "postBareSecret",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "secrets.bare", label: "Post Bare Secret" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
        "POST /accounts/{account_id}/secrets/array": {
          family: "Secrets",
          slice: "secrets",
          methodName: "postSecretArray",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "secrets.array", label: "Post Secret Array" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });

    // A secret body or top-level array has no field a redaction spec could name.
    for (const op of Object.keys(policy.operations)) {
      const single = { ...policy, operations: { [op]: policy.operations[op]! } };
      expect(() => compileWithForge(doc, single, { forgePackageVersion: "0.4.0" })).toThrow(
        /cannot protect sensitive request body/,
      );
    }

    const blanks = scaffoldPolicyBlanks(
      doc,
      [
        "POST /accounts/{account_id}/secrets/bare",
        "POST /accounts/{account_id}/secrets/array",
      ],
      {
        overlay: "test-sensitive-payloads-v1",
        sensitiveSchemas: ["SecretMap"],
        slices: policy.slices,
        operations: {},
      },
    );
    expect(blanks[0]?.sensitiveRequestFields).toEqual(["*"]);
    expect(blanks[0]?.sensitiveResponseFields).toEqual(["*"]);
    expect(blanks[1]?.sensitiveRequestFields).toEqual(["[]"]);
    expect(blanks[1]?.sensitiveResponseFields).toEqual(["*"]);
  });

  it("allows benign autoApprovable=true with delivery='await-decision' while still enforcing risk and confirmation gates", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Await Decision API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets": {
          post: {
            operationId: "createWidget",
            "x-forge-group-name": "widgets",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}": {
          delete: {
            operationId: "deleteWidget",
            "x-forge-group-name": "widgets",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const benignPolicy = defineGatekeeperPolicy({
      overlay: "test-benign-await-v1",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/widgets": {
          family: "Widgets",
          slice: "widgets",
          methodName: "createWidget",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widgets.create", label: "Create Widget" },
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    const compiled = compileWithForge(doc, benignPolicy, { forgePackageVersion: "0.4.0" });
    const createAction = compiled.actions["widgets.create"];
    expect(createAction?.delivery).toBe("await-decision");
    expect(createAction?.autoApprovable).toBe(true);

    const benignResolver = createPolicyCatalogResolver(compiled);
    expect(benignResolver.resolveActionPolicy("widgets.create")).toMatchObject({
      delivery: "await-decision",
      autoApprovable: true,
    });
    expect(
      benignResolver.resolveActionPolicy("widgets.create", {
        policyHints: { costImpact: "metered" },
      }).autoApprovable,
    ).toBe(false);
    expect(
      benignResolver.evaluateCompiledOperationPolicy(
        compiled.operations["POST /accounts/{account_id}/widgets"],
        {},
      ),
    ).toMatchObject({
      effectiveAccess: "write",
      delivery: "await-decision",
      autoApprovable: true,
    });

    // High-risk await-decision actions still fail compile-time and runtime checks.
    const highRiskPolicy = defineGatekeeperPolicy({
      overlay: "test-high-risk-await-v1",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "DELETE /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widgets",
          methodName: "deleteWidget",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widgets.delete", label: "Delete Widget" },
          delivery: "await-decision",
          risk: {
            effect: "destructive",
            reversibility: "irreversible",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    expect(() => compileWithForge(doc, highRiskPolicy, { forgePackageVersion: "0.4.0" })).toThrow(
      /high-risk policy hints/,
    );

    const resolver = createPolicyCatalogResolver({
      slices: {},
      operations: {},
      actions: {
        "widgets.delete": {
          tag: "widgets.delete",
          label: "Delete Widget",
          operationKey: "DELETE /accounts/{account_id}/widgets/{widget_id}",
          slice: "widgets",
          autoApprovable: true,
          delivery: "await-decision",
          policyHints: {
            effect: "destructive",
            reversibility: "irreversible",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          forgeRequiresConfirmation: false,
          clampedByForgeConfirmation: false,
        },
      },
    });
    expect(resolver.resolveActionPolicy("widgets.delete").autoApprovable).toBe(false);
  });

  it("rejects deriveWriteInputSchema omitFields on allOf schemas without top-level properties", () => {
    const allOfDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "AllOf Source API", version: "1.0.0" },
      components: {
        schemas: {
          BaseRecord: {
            type: "object",
            required: ["internalId", "name"],
            properties: {
              internalId: { type: "string", readOnly: true },
              name: { type: "string" },
            },
          },
          ComposedRecord: {
            allOf: [{ $ref: "#/components/schemas/BaseRecord" }],
          },
        },
      },
      paths: {},
    };
    const transforms: OpenApiSchemaTransform[] = [
      {
        kind: "deriveWriteInputSchema",
        sourceSchema: "ComposedRecord",
        targetSchema: "ComposedRecordInput",
        omitFields: ["internalId"],
        description: "Cannot silently skip omitFields on allOf without top-level properties",
      },
    ];
    expect(() => compileSchemaTransformsToOverlay(allOfDoc, transforms)).toThrow(
      /has no top-level properties object/,
    );
  });

  it("rewrites discriminator.mapping entries that use bare OpenAPI 3.0 schema names", () => {
    const bareMappingDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Bare Mapping API", version: "1.0.0" },
      components: {
        schemas: {
          OldSecret: { type: "object", properties: { secret: { type: "string" } } },
          NewPlain: { type: "object", properties: { text: { type: "string" } } },
          BindingUnion: {
            oneOf: [{ $ref: "#/components/schemas/OldSecret" }],
            discriminator: {
              propertyName: "type",
              mapping: {
                secret_binding: "OldSecret",
              },
            },
          },
        },
      },
      paths: {},
    };
    const transforms: OpenApiSchemaTransform[] = [
      {
        kind: "rewriteDiscriminatedUnion",
        sourceSchema: "BindingUnion",
        targetSchema: "BindingUnionClean",
        replaceVariants: { OldSecret: "NewPlain" },
        description: "Rewrite bare schema names in discriminator.mapping",
      },
    ];
    const overlay = compileSchemaTransformsToOverlay(bareMappingDoc, transforms);
    const update = overlay.actions[0]?.update as Record<
      string,
      { discriminator?: { mapping?: Record<string, string> } }
    >;
    expect(update["BindingUnionClean"]?.discriminator?.mapping?.["secret_binding"]).toBe(
      "#/components/schemas/NewPlain",
    );
  });

  it("fails closed in resolveActionPolicy for actions with a dynamicEvaluator while keeping static metadata in getCompiledActionPolicy", () => {
    const resolver = createPolicyCatalogResolver({
      slices: {},
      operations: {},
      actions: {
        "widget.run": {
          tag: "widget.run",
          label: "Run Widget",
          operationKey: "POST /accounts/{account_id}/widgets/run",
          slice: "widgets",
          delivery: "continue-with-simulation",
          autoApprovable: true,
          policyHints: {
            effect: "modify",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          forgeRequiresConfirmation: false,
          clampedByForgeConfirmation: false,
          dynamicEvaluator: "evalRun",
        },
      },
    });

    const compiled = resolver.getCompiledActionPolicy("widget.run");
    expect(compiled.autoApprovable).toBe(true);
    expect(compiled.delivery).toBe("continue-with-simulation");
    expect(compiled.dynamicEvaluator).toBe("evalRun");

    const resolved = resolver.resolveActionPolicy("widget.run");
    expect(resolved.autoApprovable).toBe(false);
    expect(resolved.delivery).toBe("await-decision");
  });

  it("validates requiredOAuthScopes combined with accepted baseline/dualScope grants against Forge x-forge-oauth-scopes", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Combined OAuth Scope API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          put: {
            operationId: "updateWidget",
            "x-forge-group-name": "widgets",
            "x-forge-oauth-scopes": ["widgets.edit"],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-combined-oauth-v1",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
          dualScope: {
            scopeParam: "account_id",
            oauthScopes: ["widgets.edit"],
            oauthAnyOf: [["widgets.edit"], ["widgets.edit", "widgets.admin"]],
            apiTokenGroups: ["Widgets Edit"],
          },
          lifecycle: {
            urlOrigin: "https://dash.example.com",
            urlPattern: "https://dash.example.com/:account_id/widgets",
            urlTemplate: "/{account_id}/widgets",
            urlParams: [{ name: "account_id", pattern: "^[a-f0-9]{32}$" }],
            baselineOAuthScopes: ["widgets.edit"],
            incrementalGrant: {
              id: "widget-admin",
              grantPattern: "https://dash.example.com/:account_id/admin",
              scopes: ["widgets.admin"],
              pollMs: 1000,
              waitMs: 5000,
            },
            creatable: false,
          },
        },
      },
      operations: {
        "PUT /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widgets",
          methodName: "updateWidget",
          requiredOAuthScopes: ["widgets.admin"],
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widgets.update", label: "Update Widget" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });

    // Baseline already satisfies Forge's ["widgets.edit"], while policy also requires ["widgets.admin"]
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    expect(
      compiled.operations["PUT /accounts/{account_id}/widgets/{widget_id}"]?.requiredOAuthScopes,
    ).toEqual(["widgets.admin"]);
  });

  it("rejects lifecycle.creation.operationKey that is read-only or belongs to another slice", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Creation Validation API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            "x-forge-group-name": "items",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
          post: {
            operationId: "createItem",
            "x-forge-group-name": "items",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const baseLifecycle = {
      urlOrigin: "https://dash.example.com",
      urlPattern: "https://dash.example.com/:accountId/items/:itemId",
      urlTemplate: "/{accountId}/items/{itemId}",
      urlParams: [
        { name: "accountId", pattern: "^[a-f0-9]{32}$" },
        { name: "itemId", pattern: "^[a-z0-9-]+$" },
      ],
      baselineOAuthScopes: ["items.write"],
      creatable: true,
    } as const;
    const baseCreation = {
      fenceStorageKey: "fence",
      receiptStorageKey: "receipt",
      fencePrefix: "pending:",
      conflictHttpStatus: 409,
      forbiddenHttpStatus: 403,
      parentUrlTemplate: "/{accountId}/items",
      transitions: [{ from: "pending-creation" as const, to: "bound" as const, via: "applyCreation" }],
    };

    const readCreationPolicy = defineGatekeeperPolicy({
      overlay: "test-creation-read-v1",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
          lifecycle: {
            ...baseLifecycle,
            creation: { ...baseCreation, operationKey: "GET /accounts/{account_id}/items" },
          },
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });
    expect(() =>
      compileWithForge(doc, readCreationPolicy, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/must be a write operation with a compiled action/);

    const crossSlicePolicy = defineGatekeeperPolicy({
      overlay: "test-creation-cross-slice-v1",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
          lifecycle: {
            ...baseLifecycle,
            creation: { ...baseCreation, operationKey: "POST /accounts/{account_id}/items" },
          },
        },
        other: {
          title: "Other",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/items": {
          family: "Other",
          slice: "other",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "other.create", label: "Create other" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    expect(() =>
      compileWithForge(doc, crossSlicePolicy, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/belongs to slice "other", not "items"/);
  });

  it("recognizes OpenAPI 3.0 2XX response ranges on hidden operations instead of skipping them", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "2XX Hidden API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            "x-forge-group-name": "items",
            "x-forge-hidden": true,
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: {
              "2XX": {
                description: "ok",
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-2xx-hidden-v1",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata", responseCodecs: ["json"] },
          quirks: { allowHidden: true },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0-test" });
    expect(compiled.operations["GET /accounts/{account_id}/items"]?.hidden).toBe(true);
    expect(compiled.operations["GET /accounts/{account_id}/items"]?.responseCodecs).toEqual(["json"]);
  });

  it("rejects unknown keys at compile time via defineGatekeeperPolicy type checking", () => {
    const badOpPolicy = defineGatekeeperPolicy({
      overlay: "test-unknown-op-key",
      slices: {
        items: { title: "Items", boundParams: ["accountId"], observerStrategy: "account-probe" },
      },
      operations: {
        "POST /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          // @ts-expect-error -- excess property 'quiks' must fail typecheck on defineGatekeeperPolicy
          quiks: { dynamicEvaluator: "item-guard" },
        },
      },
    });
    expect(badOpPolicy.overlay).toBe("test-unknown-op-key");

    const badQuirkPolicy = defineGatekeeperPolicy({
      overlay: "test-unknown-quirk-key",
      slices: {
        items: { title: "Items", boundParams: ["accountId"], observerStrategy: "account-probe" },
      },
      operations: {
        "POST /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          quirks: {
            // @ts-expect-error -- excess property 'allowHiden' must fail typecheck on quirks
            allowHiden: true,
          },
        },
      },
    });
    expect(badQuirkPolicy.overlay).toBe("test-unknown-quirk-key");
  });

  it("forces autoApprovable=false when high-risk policy hints are declared or escalated at runtime", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Risk Floor API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "uploadItem",
            "x-forge-group-name": "Items",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const highRiskAutoPolicy = defineGatekeeperPolicy({
      overlay: "test-high-risk-auto",
      slices: {
        items: { title: "Items", boundParams: ["account_id"], observerStrategy: "account-probe" },
      },
      operations: {
        "POST /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "uploadItem",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "items.upload", label: "Upload Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: true,
            dataExposure: "metadata",
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    expect(() =>
      compileWithForge(doc, highRiskAutoPolicy, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/high-risk policy hints/);

    const op: CompiledOperationMetadata = {
      key: "POST /accounts/{account_id}/items",
      httpMethod: "POST",
      path: "/accounts/{account_id}/items",
      forgeGroup: "items",
      forgeMethod: "uploadItem",
      summary: "Upload item",
      deprecated: false,
      hidden: false,
      apiTokenGroups: [],
      requestMediaTypes: ["application/json"],
      sensitiveFields: [],
      dtsSignature: "() => Promise<unknown>",
      family: "Items",
      slice: "items",
      methodName: "uploadItem",
      access: "write",
      dataExposure: "metadata",
      actionTags: ["items.upload"],
      quirks: { dynamicEvaluator: "uploadGuard" },
    };
    const actions: Record<string, CompiledActionPolicy> = {
      "items.upload": {
        tag: "items.upload",
        label: "Upload Item",
        operationKey: op.key,
        slice: "items",
        autoApprovable: true,
        delivery: "continue-with-simulation",
        policyHints: {
          effect: "additive",
          reversibility: "manual",
          blastRadius: "item",
          costImpact: "none",
          permissionChange: false,
          dataExposure: "metadata",
        },
        forgeRequiresConfirmation: false,
        clampedByForgeConfirmation: false,
      },
    };
    const escalated = evaluateOperationPolicy(actions, op, {}, {
      uploadGuard: () => ({
        riskOverrides: { effect: "destructive", permissionChange: true },
        reason: "Binds secret permissions",
      }),
    });
    expect(escalated.policyHints.effect).toBe("destructive");
    expect(escalated.policyHints.permissionChange).toBe(true);
    expect(escalated.autoApprovable).toBe(false);

    const resolver = createPolicyCatalogResolver({ slices: {}, operations: { [op.key]: op }, actions });
    const resolvedEscalated = resolver.resolveActionPolicy("items.upload", {
      policyHints: { permissionChange: true },
    });
    expect(resolvedEscalated.autoApprovable).toBe(false);
  });

  it("quotes dotted sourceSchema names in deriveWriteInputSchema cleanup targets", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Dotted Schema API", version: "1.0.0" },
      components: {
        schemas: {
          "accounts.v1.Item": {
            type: "object",
            properties: {
              id: { type: "string", readOnly: true },
              meta: {
                type: "object",
                properties: { etag: { type: "string", readOnly: true } },
              },
            },
          },
        },
      },
      paths: {},
    };
    const overlay = compileSchemaTransformsToOverlay(doc, [
      {
        kind: "deriveWriteInputSchema",
        sourceSchema: "accounts.v1.Item",
        targetSchema: "ItemWriteInput",
        stripReadOnlyOnSource: true,
        clearReadOnlyNestedFields: [["meta", "etag"]],
        description: "Derive write input for dotted source schema",
      },
    ]);
    expect(overlay.actions[1]?.target).toBe(
      "$.components.schemas['accounts.v1.Item'].properties.*.readOnly",
    );
    expect(overlay.actions[2]?.target).toBe(
      "$.components.schemas['accounts.v1.Item'].properties.meta.properties.etag.readOnly",
    );
  });

  it("rejects dot segments in renderUrlTemplate and matchUrlTemplate via pathSegment", () => {
    const params = [{ name: "accountId", pattern: "^[^/]+$" }];
    expect(() => renderUrlTemplate("/{accountId}/items", params, { accountId: "." })).toThrow();
    expect(() => renderUrlTemplate("/{accountId}/items", params, { accountId: ".." })).toThrow();
    expect(
      matchUrlTemplate("https://dash.example.com", "/{accountId}/items", params, "https://dash.example.com/./items", false),
    ).toBeNull();
    expect(
      matchUrlTemplate("https://dash.example.com", "/{accountId}/items", params, "https://dash.example.com/../items", false),
    ).toBeNull();
  });

  it("distinguishes literal dotted, bracketed, and wildcard sensitive keys from nested paths", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Literal Sensitive Key API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/tokens": {
          post: {
            operationId: "putTokens",
            "x-forge-group-name": "Tokens",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              {
                name: "x-api.token",
                in: "header",
                required: false,
                schema: { type: "string", "x-sensitive": true },
              },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      "vendor.token": { type: "string", "x-forge-sensitive": true },
                      vendor: {
                        type: "object",
                        properties: {
                          token: { type: "string", "x-forge-sensitive": true },
                        },
                      },
                      metadata: {
                        type: "object",
                        properties: {
                          "auth.secret": { type: "string", "x-sensitive": true },
                        },
                      },
                      "*": { type: "string", "x-sensitive": true },
                      "items[]": { type: "string", "x-sensitive": true },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-literal-sensitive-keys",
      slices: {
        tokens: { title: "Tokens", boundParams: ["account_id"], observerStrategy: "account-probe" },
      },
      operations: {
        "POST /accounts/{account_id}/tokens": {
          family: "Tokens",
          slice: "tokens",
          methodName: "putTokens",
          semantics: { access: "write", dataExposure: "content", requestCodec: "json" },
          actionKind: { tag: "tokens.put", label: "Put Tokens" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          writeOnlyRedaction: { fields: ["\\*", "items\\[\\]", "vendor\\.token", "x-api\\.token", "metadata.auth\\.secret", "vendor.token"], ...WRITE_ONLY_SECRET_DEFAULTS },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0-test" });
    expect(compiled.operations["POST /accounts/{account_id}/tokens"]?.sensitiveFields).toEqual([
      '["*"]',
      '["items[]"]',
      '["vendor.token"]',
      '["x-api.token"]',
      'metadata["auth.secret"]',
      "vendor.token",
    ]);
  });

  it("rejects embedded placeholders and malformed lifecycle URL templates that matchUrlTemplate cannot parse", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Template Validation API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            "x-forge-group-name": "Items",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const compileWithTemplate = (urlTemplate: string) =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "test-bad-template",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
          lifecycle: {
            urlOrigin: "https://dash.example.com",
            urlPattern: "https://dash.example.com/:accountId/items/:version",
            urlTemplate,
            urlParams: [
              { name: "accountId", pattern: "^[a-f0-9]{32}$" },
              { name: "version", pattern: "^[0-9]+$" },
            ],
            baselineOAuthScopes: ["items:read"],
            creatable: false,
          },
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
              family: "Items",
              slice: "items",
              methodName: "listItems",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      );

    for (const badTemplate of [
      "/{accountId}/items/v{version}",
      "/{accountId}/items/v:version",
      "/{accountId}/items/{version}-beta",
      "/{accountId}/items/{version}/",
      "/{accountId}//items/{version}",
      "/{accountId}/items/{version}?foo=1",
    ]) {
      expect(() => compileWithTemplate(badTemplate)).toThrow(/template/);
    }

    // Whole-segment `{param}` and `:param` templates still compile cleanly.
    expect(() => compileWithTemplate("/{accountId}/items/:version")).not.toThrow();
  });

    it("rejects contradictory dynamic read verdicts with write escalations and preserves read riskOverrides", () => {
      const dynamicOp: CompiledOperationMetadata = {
        key: "POST /accounts/{account_id}/widgets/run",
        httpMethod: "POST",
        path: "/accounts/{account_id}/widgets/run",
        forgeGroup: "widgets",
        forgeMethod: "runWidget",
        summary: "Run widget action",
        deprecated: false,
        hidden: false,
        apiTokenGroups: [],
        requestMediaTypes: ["application/json"],
        sensitiveFields: [],
        dtsSignature: "() => Promise<unknown>",
        family: "Widgets",
        slice: "widget",
        methodName: "runWidget",
        access: "dynamic",
        dataExposure: "metadata",
        actionTags: ["widget.run"],
        quirks: {
          dynamicEvaluator: "evalRun",
          readOnlyPostReason: "Widget dry-run query never mutates state.",
        },
      };
    const actions: Record<string, CompiledActionPolicy> = {
      "widget.run": {
        tag: "widget.run",
        label: "Run widget",
        operationKey: dynamicOp.key,
        slice: "widget",
        autoApprovable: false,
        delivery: "await-decision",
        policyHints: {
          effect: "modify",
          reversibility: "manual",
          blastRadius: "resource",
          costImpact: "none",
          permissionChange: false,
          dataExposure: "metadata",
        },
        forgeRequiresConfirmation: false,
        clampedByForgeConfirmation: false,
      },
    };

    // Contradictory read verdict with write-only escalation fails closed to write + await-decision.
    const destructiveRead = evaluateOperationPolicy(actions, dynamicOp, {}, {
      evalRun: () => ({
        resolvedAccess: "read",
        riskOverrides: { effect: "destructive", permissionChange: true },
      }),
    });
    expect(destructiveRead.effectiveAccess).toBe("write");
    expect(destructiveRead.autoApprovable).toBe(false);
    expect(destructiveRead.delivery).toBe("await-decision");
    expect(destructiveRead.policyHints.effect).toBe("destructive");
    expect(destructiveRead.policyHints.permissionChange).toBe(true);
    expect(destructiveRead.escalationReason).toMatch(/contradictory read verdict/i);

    const manualReversibilityRead = evaluateOperationPolicy(actions, dynamicOp, {}, {
      evalRun: () => ({
        resolvedAccess: "read",
        riskOverrides: { reversibility: "manual" },
      }),
    });
    expect(manualReversibilityRead.effectiveAccess).toBe("write");
    expect(manualReversibilityRead.autoApprovable).toBe(false);

    // Any billed cost impact (metered, purchase, or dynamic) must stay on the manual approval path
    for (const costImpact of ["metered", "purchase", "dynamic"] as const) {
      const billedRead = evaluateOperationPolicy(actions, dynamicOp, {}, {
        evalRun: () => ({
          resolvedAccess: "read",
          riskOverrides: { costImpact },
          reason: `Billed query (${costImpact})`,
        }),
      });
      expect(billedRead.effectiveAccess).toBe("write");
      expect(billedRead.autoApprovable).toBe(false);
      expect(billedRead.delivery).toBe("await-decision");
      expect(billedRead.escalationReason).toMatch(/contradictory read verdict/i);
    }

    // Contradictory read verdict with actionTagOverride (declared manual-only or undeclared) fails closed (Pass 6 Finding 2).
    for (const actionTagOverride of ["widget.run", "widget.undeclared"]) {
      const taggedRead = evaluateOperationPolicy(actions, dynamicOp, {}, {
        evalRun: () => ({
          resolvedAccess: "read",
          actionTagOverride,
        }),
      });
      expect(taggedRead.effectiveAccess).toBe("write");
      expect(taggedRead.autoApprovable).toBe(false);
      expect(taggedRead.delivery).toBe("await-decision");
      expect(taggedRead.escalationReason).toMatch(/contradictory resolvedAccess "read" with actionTagOverride/i);
    }

    // Valid read verdict still preserves monotonic read escalations like dataExposure / blastRadius.
    const escalatedRead = evaluateOperationPolicy(actions, dynamicOp, {}, {
      evalRun: () => ({
        resolvedAccess: "read",
        riskOverrides: { dataExposure: "content", blastRadius: "account" },
        reason: "Account-wide dry-run query",
      }),
    });
    expect(escalatedRead.effectiveAccess).toBe("read");
    expect(escalatedRead.autoApprovable).toBe(true);
    expect(escalatedRead.delivery).toBe("continue-with-simulation");
    expect(escalatedRead.policyHints.effect).toBe("none");
    expect(escalatedRead.policyHints.reversibility).toBe("automatic");
    expect(escalatedRead.policyHints.permissionChange).toBe(false);
    expect(escalatedRead.policyHints.dataExposure).toBe("content");
    expect(escalatedRead.policyHints.blastRadius).toBe("account");
    expect(escalatedRead.policyHints.costImpact).toBe("none");
    expect(escalatedRead.escalationReason).toBe("Account-wide dry-run query");
  });

  it("rejects access='dynamic' operations that omit quirks.dynamicEvaluator at compile time", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Dynamic Validation API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/query": {
          post: {
            operationId: "queryItems",
            "x-forge-group-name": "Items",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-dynamic-no-eval",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/items/query": {
          family: "Items",
          slice: "items",
          methodName: "queryItems",
          semantics: { access: "dynamic", dataExposure: "content" },
          actionKind: { tag: "items.query.save", label: "Save Query" },
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    expect(() => compileWithForge(doc, policy)).toThrow(/without quirks\.dynamicEvaluator/);
  });

  it("initializes missing components/schemas containers in compileSchemaTransformsToOverlay", () => {
    const noComponentsDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "No Components API", version: "1.0.0" },
      paths: {
        "/items": {
          get: {
            operationId: "listItems",
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { $ref: "#/components/schemas/LegacyItem" } } },
              },
            },
          },
        },
      },
    };
    const overlayFromEmpty = compileSchemaTransformsToOverlay(noComponentsDoc, [
      {
        kind: "defineSchema",
        name: "Item",
        schema: { type: "object", properties: { id: { type: "string" } } },
        description: "Define Item schema",
      },
      {
        kind: "retargetRef",
        target: "$.paths['/items'].get.responses['200'].content['application/json'].schema",
        schemaName: "Item",
        description: "Point GET /items response at Item",
      },
    ]);
    expect(overlayFromEmpty.actions[0]).toMatchObject({
      target: "$",
      update: { components: { schemas: {} } },
    });
    expect(overlayFromEmpty.actions[1]).toMatchObject({
      target: "$.components.schemas",
      update: { Item: { type: "object", properties: { id: { type: "string" } } } },
    });
    expect(overlayFromEmpty.actions[2]).toMatchObject({
      target: "$.paths['/items'].get.responses['200'].content['application/json'].schema",
      update: { $ref: "#/components/schemas/Item" },
    });

    const componentsWithoutSchemasDoc: RawOpenApiDocument = {
      ...noComponentsDoc,
      components: {
        parameters: {
          AccountId: { name: "account_id", in: "path", required: true, schema: { type: "string" } },
        },
      },
    };
    const overlayFromParamsOnly = compileSchemaTransformsToOverlay(componentsWithoutSchemasDoc, [
      {
        kind: "defineSchema",
        name: "Item",
        schema: { type: "object", properties: { id: { type: "string" } } },
        description: "Define Item schema",
      },
    ]);
    expect(overlayFromParamsOnly.actions[0]).toMatchObject({
      target: "$.components",
      update: { schemas: {} },
    });
    expect(overlayFromParamsOnly.actions[1]).toMatchObject({
      target: "$.components.schemas",
    });

    // Rejects non-object components or components.schemas containers.
    expect(() =>
      compileSchemaTransformsToOverlay({ ...noComponentsDoc, components: "bad" }, []),
    ).toThrow(/non-object components/);
    expect(() =>
      compileSchemaTransformsToOverlay({ ...noComponentsDoc, components: { schemas: [] } }, []),
    ).toThrow(/non-object components\.schemas/);
  });

  it("rejects defining a schema name already introduced by an earlier patchSchema", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Patch Collision API", version: "1.0.0" },
      paths: {},
      components: {
        schemas: {
          Base: { type: "object", properties: { id: { type: "string" }, secret: { type: "string" } } },
        },
      },
    };

    // Direct $.components.schemas patch introducing Input
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "patchSchema",
          target: "$.components.schemas",
          update: { Input: { type: "object", required: ["secret"] } },
          description: "Add Input via patch",
        },
        {
          kind: "defineSchema",
          name: "Input",
          schema: { type: "object", properties: { name: { type: "string" } } },
          description: "Redefine Input",
        },
      ]),
    ).toThrow(/already exists in components\.schemas/);

    // Parent $.components patch introducing Input via nested schemas map
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "patchSchema",
          target: "$.components",
          update: { schemas: { Input: { type: "object" } } },
          description: "Add Input via components patch",
        },
        {
          kind: "omitSchemaFields",
          sourceSchema: "Base",
          targetSchema: "Input",
          omitFields: ["secret"],
          description: "Derive Input after components patch",
        },
      ]),
    ).toThrow(/already exists in components\.schemas/);

    // Root $ patch introducing Input via components.schemas
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "patchSchema",
          target: "$",
          update: { components: { schemas: { Input: { type: "object" } } } },
          description: "Add Input via root patch",
        },
        {
          kind: "defineSchema",
          name: "Input",
          schema: { type: "object" },
          description: "Redefine Input",
        },
      ]),
    ).toThrow(/already exists in components\.schemas/);

    // Opaque bracket/wildcard patch makes schema names uncertain
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "patchSchema",
          target: "$['components']['schemas']",
          update: { Input: { type: "object" } },
          description: "Opaque bracket patch",
        },
        {
          kind: "defineSchema",
          name: "Input",
          schema: { type: "object" },
          description: "Define Input after opaque patch",
        },
      ]),
    ).toThrow(/already exists in components\.schemas/);

    // Removing the patch-introduced schema first allows defining it cleanly, and unrelated names still succeed
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "patchSchema",
          target: "$.components.schemas",
          update: { Input: { type: "object" } },
          description: "Add Input via patch",
        },
        {
          kind: "defineSchema",
          name: "Other",
          schema: { type: "object" },
          description: "Define unrelated schema",
        },
        {
          kind: "patchSchema",
          target: "$.components.schemas.Input",
          remove: true,
          description: "Remove Input first",
        },
        {
          kind: "defineSchema",
          name: "Input",
          schema: { type: "object" },
          description: "Define Input after removal",
        },
      ]),
    ).not.toThrow();
  });

  it("defaults catalog forgePackage provenance to the kit's installed @cloudflare/forge version", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Provenance API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            "x-forge-group-name": "Items",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-provenance",
      slices: {
        items: { title: "Items", boundParams: ["account_id"], observerStrategy: "account-probe" },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });
    const compiled = compileWithForge(doc, policy);
    expect(compiled.provenance.forgePackage).toBe(`@cloudflare/forge@${INSTALLED_FORGE_VERSION}`);
  });

  it("conservatively redacts recursive subtrees that can contain sensitive fields while ignoring non-sensitive cycles", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Recursive Sensitive API", version: "1.0.0" },
      components: {
        schemas: {
          SecretNode: {
            type: "object",
            properties: {
              value: { type: "string", "x-forge-sensitive": true },
              child: { $ref: "#/components/schemas/SecretNode" },
              children: {
                type: "array",
                items: { $ref: "#/components/schemas/SecretNode" },
              },
            },
          },
          PublicNode: {
            type: "object",
            properties: {
              label: { type: "string" },
              child: { $ref: "#/components/schemas/PublicNode" },
            },
          },
        },
      },
      paths: {
        "/accounts/{account_id}/nodes": {
          post: {
            operationId: "submitNode",
            "x-forge-group-name": "Nodes",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      secretTree: { $ref: "#/components/schemas/SecretNode" },
                      publicTree: { $ref: "#/components/schemas/PublicNode" },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/SecretNode" },
                  },
                },
              },
            },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-recursive-sensitive",
      slices: {
        nodes: { title: "Nodes", boundParams: ["account_id"], observerStrategy: "account-probe" },
      },
      operations: {
        "POST /accounts/{account_id}/nodes": {
          family: "Nodes",
          slice: "nodes",
          methodName: "submitNode",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "nodes.submit", label: "Submit Node" },
          delivery: "await-decision",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          writeOnlyRedaction: { fields: ["secretTree.child", "secretTree.children[]", "secretTree.value"], ...WRITE_ONLY_SECRET_DEFAULTS },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    const op = compiled.operations["POST /accounts/{account_id}/nodes"]!;
    expect(op.sensitiveFields).toContain("secretTree.value");
    expect(op.sensitiveFields).toContain("secretTree.child");
    expect(op.sensitiveFields).toContain("secretTree.children[]");
    expect(op.sensitiveFields.some((p) => p.startsWith("publicTree"))).toBe(false);
    expect(op.sensitiveFields).toContain("value");
    expect(op.sensitiveFields).toContain("child");
    expect(op.sensitiveFields).toContain("children[]");
  });

  it("derives valid URLPattern strings with :param segments when lifecycle.urlPattern is omitted", () => {
    const slices: Readonly<Record<string, SliceMetadataSpec>> = {
      account: {
        id: "account",
        title: "Account",
        boundParams: ["accountId"],
        observerStrategy: "account-probe",
        resourceDescriptor: {
          description: "Inspect an account.",
          grantable: true,
        },
        lifecycle: {
          urlOrigin: "https://example.com",
          urlTemplate: "/accounts/{accountId}",
          urlParams: [{ name: "accountId", pattern: "^[0-9]+$" }],
          baselineOAuthScopes: ["accounts.read"],
          creatable: false,
        },
      },
    };

    const derivedPattern = resolveLifecycleUrlPattern(slices.account!.lifecycle!);
    expect(derivedPattern).toBe("https://example.com/accounts/:accountId");
    expect(parseResourceUrlFromSpec(slices.account!.lifecycle!, "https://example.com/accounts/123")).toEqual({
      accountId: "123",
    });
    expect(matchesResourceUrlPattern(derivedPattern, "https://example.com/accounts/123")).toBe(true);

    const granted = computeGrantedResourcePatterns(slices, ["accounts.read"]);
    expect(granted).toEqual(["https://example.com/accounts/:accountId"]);
    expect(computeOAuthScopesForResourcePatterns(slices, granted)).toEqual(["accounts.read"]);
    expect(deriveSupportedResources(slices)).toEqual([
      {
        id: "account",
        urlPattern: "https://example.com/accounts/:accountId",
        title: "Account",
        description: "Inspect an account.",
        grantable: true,
      },
    ]);
  });

  it("merges operation semantics.dataExposure into compiled action risk and rejects public auto-approval even when risk.dataExposure is omitted", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Public Publish API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/pages": {
          post: {
            operationId: "publishPage",
            "x-forge-group-name": "Pages",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object" } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const makePolicy = (autoApprovable: boolean) =>
      defineGatekeeperPolicy({
        overlay: "test-public-exposure",
        slices: {
          pages: {
            title: "Pages",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
          },
        },
        operations: {
          "POST /accounts/{account_id}/pages": {
            family: "Pages",
            slice: "pages",
          methodName: "publishPage",
          semantics: { access: "write", dataExposure: "public" },
          actionKind: { tag: "pages.publish", label: "Publish Page" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
          },
          autoApprovable,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          },
        },
      });

    expect(() =>
      compileWithForge(doc, makePolicy(true), { forgePackageVersion: "0.4.0" }),
    ).toThrow(/autoApprovable=true with high-risk policy hints/);

    const compiled = compileWithForge(doc, makePolicy(false), { forgePackageVersion: "0.4.0" });
    expect(compiled.actions["pages.publish"]?.policyHints.dataExposure).toBe("public");
  });

  it("rejects lifecycle.baselineOAuthScopes that do not satisfy slice.dualScope", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Items API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            "x-forge-group-name": "Items",
            "x-forge-oauth-scopes": ["items.read", "items.admin"],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-baseline-dualscope",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
          dualScope: {
            scopeParam: "account_id",
            oauthScopes: ["items.read"],
            oauthAnyOf: [["items.read", "items.admin"]],
          },
          lifecycle: {
            urlOrigin: "https://example.com",
            urlTemplate: "/accounts/{accountId}/items",
            urlParams: [{ name: "accountId", pattern: "^[a-f0-9]{32}$" }],
            baselineOAuthScopes: ["items.read"],
            creatable: false,
          },
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });

    expect(() => compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" })).toThrow(
      /baselineOAuthScopes \[items\.read\] does not satisfy slice\.dualScope/,
    );
  });

  it("emits FormData for multipart bodies, Uint8Array | ArrayBuffer for octet-stream, and string for text bodies in dtsSignature", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Uploads API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/uploads/multipart": {
          post: {
            operationId: "uploadMultipart",
            "x-forge-group-name": "Uploads",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "multipart/form-data": { schema: { type: "object" } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/uploads/binary": {
          post: {
            operationId: "uploadBinary",
            "x-forge-group-name": "Uploads",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/uploads/text": {
          post: {
            operationId: "uploadText",
            "x-forge-group-name": "Uploads",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "text/plain": { schema: { type: "string" } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const writeAction = (tag: string, label: string) => ({
      actionKind: { tag, label },
      delivery: "await-decision" as const,
      risk: {
        effect: "additive" as const,
        reversibility: "manual" as const,
        blastRadius: "item" as const,
        costImpact: "none" as const,
        permissionChange: false,
      },
      autoApprovable: false,
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
    });
    const policy = defineGatekeeperPolicy({
      overlay: "test-body-codecs",
      slices: {
        uploads: {
          title: "Uploads",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/uploads/multipart": {
          family: "Uploads",
          slice: "uploads",
          methodName: "uploadMultipart",
          semantics: { access: "write", dataExposure: "content", requestCodec: "multipart" },
          blobTransport: makeTestUploadBlobTransport(["multipart/form-data"]),
          ...writeAction("uploads.multipart", "Upload Multipart"),
        },
        "POST /accounts/{account_id}/uploads/binary": {
          family: "Uploads",
          slice: "uploads",
          methodName: "uploadBinary",
          semantics: { access: "write", dataExposure: "content", requestCodec: "octet-stream" },
          blobTransport: makeTestUploadBlobTransport(["application/octet-stream"]),
          ...writeAction("uploads.binary", "Upload Binary"),
        },
        "POST /accounts/{account_id}/uploads/text": {
          family: "Uploads",
          slice: "uploads",
          methodName: "uploadText",
          semantics: { access: "write", dataExposure: "content", requestCodec: "text" },
          ...writeAction("uploads.text", "Upload Text"),
        },
      },
    });

    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    expect(compiled.operations["POST /accounts/{account_id}/uploads/multipart"]?.dtsSignature).toBe(
      "uploadMultipart(params: { body: FormData }): Promise<unknown>",
    );
    expect(compiled.operations["POST /accounts/{account_id}/uploads/binary"]?.dtsSignature).toBe(
      "uploadBinary(params: { body: Uint8Array | ArrayBuffer }): Promise<unknown>",
    );
    expect(compiled.operations["POST /accounts/{account_id}/uploads/text"]?.dtsSignature).toBe(
      "uploadText(params: { body: string }): Promise<unknown>",
    );
  });

  it("rejects non-form-data multipart encodings such as multipart/mixed for requestCodec and responseCodecs", () => {
    const mixedReqDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Multipart Mixed API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/uploads/mixed": {
          post: {
            operationId: "uploadMixed",
            "x-forge-group-name": "Uploads",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              required: true,
              content: { "multipart/mixed": { schema: { type: "object" } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const mixedReqPolicy = defineGatekeeperPolicy({
      overlay: "test-mixed-multipart",
      slices: {
        uploads: {
          title: "Uploads",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/uploads/mixed": {
          family: "Uploads",
          slice: "uploads",
          methodName: "uploadMixed",
          semantics: { access: "write", dataExposure: "content", requestCodec: "multipart" },
          actionKind: { tag: "uploads.mixed", label: "Upload Mixed" },
          delivery: "await-decision",
          blobTransport: makeTestUploadBlobTransport(["multipart/form-data", "multipart/mixed"]),
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    expect(() =>
      compileWithForge(mixedReqDoc, mixedReqPolicy, { forgePackageVersion: "0.4.0" }),
    ).toThrow(/declares requestCodec "multipart" but requestBody has no matching media type/);

  });

  it("keeps metered writes on the manual-approval path at compile time and runtime", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Metered API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/jobs": {
          post: {
            operationId: "runMeteredJob",
            "x-forge-group-name": "Jobs",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const makePolicy = (autoApprovable: boolean) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          jobs: {
            title: "Jobs",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
          },
        },
        operations: {
          "POST /accounts/{account_id}/jobs": {
            family: "Jobs",
            slice: "jobs",
          methodName: "runMeteredJob",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "jobs.run", label: "Run Metered Job" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "metered",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          },
        },
      });

    expect(() => compileWithForge(doc, makePolicy(true), { forgePackageVersion: "0.4.0" })).toThrow(
      /autoApprovable=true with high-risk policy hints/,
    );
    const compiled = compileWithForge(doc, makePolicy(false), { forgePackageVersion: "0.4.0" });
    const resolver = createPolicyCatalogResolver({
      slices: compiled.slices,
      operations: compiled.operations,
      actions: compiled.actions,
    });
    expect(resolver.resolveActionPolicy("jobs.run").autoApprovable).toBe(false);
    expect(
      resolver.resolveActionPolicy("jobs.run", {
        policyHints: { costImpact: "metered" },
      }).autoApprovable,
    ).toBe(false);
    // Escalating a normally auto-approvable action to costImpact="metered" must also disable auto-approval at runtime
    const safePolicy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        jobs: {
          title: "Jobs",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/jobs": {
          family: "Jobs",
          slice: "jobs",
          methodName: "runMeteredJob",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "jobs.run", label: "Run Job" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    const compiledSafe = compileWithForge(doc, safePolicy, { forgePackageVersion: "0.4.0" });
    const safeResolver = createPolicyCatalogResolver({
      slices: compiledSafe.slices,
      operations: compiledSafe.operations,
      actions: compiledSafe.actions,
    });
    expect(safeResolver.resolveActionPolicy("jobs.run").autoApprovable).toBe(true);
    expect(
      safeResolver.resolveActionPolicy("jobs.run", {
        policyHints: { costImpact: "metered" },
      }).autoApprovable,
    ).toBe(false);
  });



  it("rejects blank quirks.dynamicEvaluator on writes at compile time and fails closed at runtime", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Dynamic Write API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "createItem",
            "x-forge-group-name": "Items",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const makePolicy = (dynamicEvaluator: string) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          items: {
            title: "Items",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
          },
        },
        operations: {
          "POST /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          quirks: { dynamicEvaluator },
          },
        },
      });

    expect(() =>
      compileWithForge(doc, makePolicy(""), { forgePackageVersion: "0.4.0" }),
    ).toThrow(/empty quirks\.dynamicEvaluator/);
    expect(() =>
      compileWithForge(doc, makePolicy("   "), { forgePackageVersion: "0.4.0" }),
    ).toThrow(/empty quirks\.dynamicEvaluator/);

    // Runtime defense-in-depth: a hand-crafted operation with blank dynamicEvaluator fails closed.
    const validPolicy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    const compiled = compileWithForge(doc, validPolicy, { forgePackageVersion: "0.4.0" });
    const op = compiled.operations["POST /accounts/{account_id}/items"]!;
    for (const blank of ["", "   "]) {
      const res = evaluateOperationPolicy(compiled.actions, {
        ...op,
        quirks: { dynamicEvaluator: blank },
      });
      expect(res.effectiveAccess).toBe("write");
      expect(res.autoApprovable).toBe(false);
      expect(res.delivery).toBe("await-decision");
      expect(res.escalationReason).toMatch(/blank dynamicEvaluator/);
    }
  });

  it("collects sensitive response headers including referenced headers and header schemas", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Header Secret API", version: "1.0.0" },
      components: {
        headers: {
          RefSecretHeader: {
            description: "Referenced sensitive header",
            "x-forge-sensitive": true,
            schema: { type: "string" },
          },
        },
        schemas: {
          SensitiveHeaderValue: {
            type: "string",
            "x-sensitive": true,
          },
        },
      },
      paths: {
        "/accounts/{account_id}/tokens": {
          get: {
            operationId: "getToken",
            "x-forge-group-name": "Tokens",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object" } } },
                headers: {
                  "X-Inline-Secret": {
                    "x-forge-sensitive": true,
                    schema: { type: "string" },
                  },
                  "X-Ref-Secret": {
                    $ref: "#/components/headers/RefSecretHeader",
                  },
                  "X-Schema-Secret": {
                    schema: { $ref: "#/components/schemas/SensitiveHeaderValue" },
                  },
                  "X-Public-Header": {
                    schema: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        tokens: {
          title: "Tokens",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/tokens": {
          family: "Tokens",
          slice: "tokens",
          methodName: "getToken",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    const op = compiled.operations["GET /accounts/{account_id}/tokens"]!;
    expect(op.sensitiveFields).toEqual(["X-Inline-Secret", "X-Ref-Secret", "X-Schema-Secret"]);
  });

  it("quotes non-identifier query parameter wire names in dtsSignature", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Audit Logs API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/audit_logs": {
          get: {
            operationId: "listAuditLogs",
            "x-forge-group-name": "AuditLogs",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "action.type", in: "query", required: false, schema: { type: "string" } },
              { name: "actor.ip", in: "query", required: true, schema: { type: "string" } },
              { name: "per_page", in: "query", required: false, schema: { type: "number" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        audit: {
          title: "Audit Logs",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/audit_logs": {
          family: "AuditLogs",
          slice: "audit",
          methodName: "listAuditLogs",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    expect(compiled.operations["GET /accounts/{account_id}/audit_logs"]?.dtsSignature).toBe(
      'listAuditLogs(params: { query: { "action.type"?: string; "actor.ip": string; per_page?: number } }): Promise<unknown>',
    );
  });

  it("keeps scalar and union allOf intersections accurate in dtsSignature instead of forcing Record<string, unknown>", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Scalar AllOf API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{item_slug}": {
          post: {
            operationId: "updateItem",
            "x-forge-group-name": "Items",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              {
                name: "item_slug",
                in: "path",
                required: true,
                schema: { allOf: [{ type: "string" }, { type: "string", maxLength: 20 }] },
              },
              {
                name: "mode",
                in: "query",
                required: false,
                schema: { allOf: [{ type: "string" }, { enum: ["fast", "safe"] }] },
              },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { allOf: [{ type: "string" }, { type: "string", minLength: 1 }] },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/items/{item_slug}": {
          family: "Items",
          slice: "items",
          methodName: "updateItem",
          actionKind: { tag: "items.update", label: "Update item" },
          delivery: "await-decision",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          semantics: { access: "write", dataExposure: "none" },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    expect(compiled.operations["POST /accounts/{account_id}/items/{item_slug}"]?.dtsSignature).toBe(
      'updateItem(params: { pathParams: { item_slug: string }; query?: { mode?: string & ("fast" | "safe") }; body: string }): Promise<unknown>',
    );
  });

  it("requires an explicit resolvedAccess='write' verdict before auto-approving a dynamic operation", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Dynamic Auto-Approve API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/queries": {
          post: {
            operationId: "runQuery",
            "x-forge-group-name": "Queries",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        queries: {
          title: "Queries",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/queries": {
          family: "Queries",
          slice: "queries",
          methodName: "runQuery",
          semantics: { access: "dynamic", dataExposure: "metadata" },
          actionKind: { tag: "queries.run", label: "Run Query" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          quirks: {
            dynamicEvaluator: "classifyQuery",
            readOnlyPostReason: "Read-only query mode never mutates state.",
          },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    const op = compiled.operations["POST /accounts/{account_id}/queries"]!;

    // Returning undefined or omitting resolvedAccess must fail closed to manual approval.
    const undefinedVerdict = evaluateOperationPolicy(compiled.actions, op, {}, {
      classifyQuery: () => undefined,
    });
    expect(undefinedVerdict.effectiveAccess).toBe("write");
    expect(undefinedVerdict.autoApprovable).toBe(false);
    expect(undefinedVerdict.delivery).toBe("await-decision");
    expect(undefinedVerdict.escalationReason).toMatch(/did not classify/i);

    const omittedAccessVerdict = evaluateOperationPolicy(compiled.actions, op, {}, {
      classifyQuery: () => ({ reason: "Indeterminate query body" }),
    });
    expect(omittedAccessVerdict.effectiveAccess).toBe("write");
    expect(omittedAccessVerdict.autoApprovable).toBe(false);
    expect(omittedAccessVerdict.delivery).toBe("await-decision");
    expect(omittedAccessVerdict.escalationReason).toBe("Indeterminate query body");

    // Explicitly returning resolvedAccess: "write" honors the compiled auto-approval rule.
    const explicitWriteVerdict = evaluateOperationPolicy(compiled.actions, op, {}, {
      classifyQuery: () => ({ resolvedAccess: "write" }),
    });
    expect(explicitWriteVerdict.effectiveAccess).toBe("write");
    expect(explicitWriteVerdict.autoApprovable).toBe(true);
    expect(explicitWriteVerdict.delivery).toBe("continue-with-simulation");

    // Explicitly returning resolvedAccess: "read" short-circuits as a read.
    const explicitReadVerdict = evaluateOperationPolicy(compiled.actions, op, {}, {
      classifyQuery: () => ({ resolvedAccess: "read" }),
    });
    expect(explicitReadVerdict.effectiveAccess).toBe("read");
    expect(explicitReadVerdict.autoApprovable).toBe(true);
  });

  it("collects sensitivity annotations placed on requestBody, response, and media-type wrappers", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Sensitive Wrapper API", version: "1.0.0" },
      components: {
        requestBodies: {
          SensitiveBody: {
            "x-forge-sensitive": true,
            required: true,
            content: { "application/json": { schema: { type: "object" } } },
          },
        },
        responses: {
          SensitiveResponse: {
            description: "Sensitive response",
            "x-sensitive": true,
            content: { "application/json": { schema: { type: "object" } } },
          },
        },
      },
      paths: {
        "/accounts/{account_id}/secrets/req": {
          post: {
            operationId: "sendSensitiveReq",
            "x-forge-group-name": "Secrets",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: { $ref: "#/components/requestBodies/SensitiveBody" },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/secrets/res": {
          post: {
            operationId: "createSensitiveRes",
            "x-forge-group-name": "Secrets",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { $ref: "#/components/responses/SensitiveResponse" } },
          },
        },
        "/accounts/{account_id}/secrets/media": {
          post: {
            operationId: "sendSensitiveMedia",
            "x-forge-group-name": "Secrets",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              required: true,
              content: {
                "application/octet-stream": {
                  "x-forge-sensitive": true,
                  schema: { type: "string", format: "binary" },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        secrets: {
          title: "Secrets",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/secrets/req": {
          family: "Secrets",
          slice: "secrets",
          methodName: "sendSensitiveReq",
          semantics: { access: "write", dataExposure: "none", requestCodec: "json" },
          actionKind: { tag: "secrets.req", label: "Send Secret Req" },
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
        "POST /accounts/{account_id}/secrets/res": {
          family: "Secrets",
          slice: "secrets",
          methodName: "createSensitiveRes",
          semantics: { access: "write", dataExposure: "content", responseCodecs: ["json"] },
          actionKind: { tag: "secrets.res", label: "Create Secret Res" },
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
        "POST /accounts/{account_id}/secrets/media": {
          family: "Secrets",
          slice: "secrets",
          methodName: "sendSensitiveMedia",
          semantics: { access: "write", dataExposure: "none", requestCodec: "octet-stream" },
          actionKind: { tag: "secrets.media", label: "Send Secret Media" },
          delivery: "await-decision",
          blobTransport: makeTestUploadBlobTransport(["application/octet-stream"]),
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    const only = (op: string) => ({ ...policy, operations: { [op]: policy.operations[op]! } });
    const resOp = "POST /accounts/{account_id}/secrets/res";
    const compiled = compileWithForge(doc, only(resOp), { forgePackageVersion: "0.4.0" });
    expect(compiled.operations[resOp]?.sensitiveFields).toContain("*");
    for (const name of ["req", "media"]) {
      expect(() =>
        compileWithForge(doc, only(`POST /accounts/{account_id}/secrets/${name}`), { forgePackageVersion: "0.4.0" }),
      ).toThrow(/cannot protect sensitive request body/);
    }

    // Pass 2 Finding 3: compileWithForge rejects read operations whose response/media type is sensitive even without a schema
    for (const responseEntry of [
      { description: "ok", "x-forge-sensitive": true, content: { "application/json": {} } },
      { description: "ok", content: { "application/json": { "x-sensitive": true } } },
    ]) {
      const readDoc: RawOpenApiDocument = {
        openapi: "3.1.0",
        info: { title: "Schemaless Sensitive Read", version: "1.0.0" },
        paths: {
          "/accounts/{account_id}/secrets/raw": {
            get: {
              operationId: "getRawSecret",
              "x-forge-group-name": "Secrets",
              parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
              responses: { "200": responseEntry },
            },
          },
        },
      };
      const readPolicy = defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          secrets: { title: "Secrets", boundParams: ["account_id"], observerStrategy: "account-probe" },
        },
        operations: {
          "GET /accounts/{account_id}/secrets/raw": {
            family: "Secrets",
            slice: "secrets",
            methodName: "getRawSecret",
            semantics: { access: "read", dataExposure: "content" },
          },
        },
      });
      expect(() => compileWithForge(readDoc, readPolicy, { forgePackageVersion: "0.4.0" })).toThrow(
        /whole-response Forge-sensitive data/i,
      );
    }
  });

  it("rejects mismatched lifecycle.urlPattern and invalid incrementalGrant.grantPattern syntax", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "URL Pattern Validation API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets": {
          get: {
            operationId: "listWidgets",
            "x-forge-group-name": "Widgets",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const makePolicy = (
      urlPattern: string | undefined,
      grantPattern = "https://dash.example.com/:accountId/admin",
      trailingOptionalPath?: boolean,
    ) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
          lifecycle: {
            urlOrigin: "https://dash.example.com",
            ...(urlPattern !== undefined ? { urlPattern } : {}),
            urlTemplate: "/{accountId}/widgets",
              ...(trailingOptionalPath !== undefined ? { trailingOptionalPath } : {}),
              urlParams: [{ name: "accountId", pattern: "^[a-f0-9]{32}$" }],
              baselineOAuthScopes: ["widgets.read"],
              incrementalGrant: {
                id: "widget-admin",
                grantPattern,
                scopes: ["widgets.admin"],
                pollMs: 1000,
                waitMs: 5000,
              },
              creatable: false,
            },
          },
        },
        operations: {
          "GET /accounts/{account_id}/widgets": {
            family: "Widgets",
            slice: "widgets",
            methodName: "listWidgets",
            semantics: { access: "read", dataExposure: "metadata" },
          },
        },
      });

    // Different path segment in explicit urlPattern is rejected.
    expect(() =>
      compileWithForge(doc, makePolicy("https://dash.example.com/:accountId/other-path"), {
        forgePackageVersion: "0.4.0",
      }),
    ).toThrow(/does not match canonical pattern/);

    // Curly-brace placeholder syntax in explicit urlPattern is rejected.
    expect(() =>
      compileWithForge(doc, makePolicy("https://dash.example.com/{accountId}/widgets"), {
        forgePackageVersion: "0.4.0",
      }),
    ).toThrow(/does not match canonical pattern/);

    // Curly-brace placeholder syntax or spoofed origin in grantPattern is rejected.
    expect(() =>
      compileWithForge(
        doc,
        makePolicy(undefined, "https://dash.example.com/{accountId}/admin"),
        { forgePackageVersion: "0.4.0" },
      ),
    ).toThrow(/URLPattern syntax/);
    expect(() =>
      compileWithForge(
        doc,
        makePolicy(undefined, "https://dash.example.com.evil.test/:accountId/admin"),
        { forgePackageVersion: "0.4.0" },
      ),
    ).toThrow(/must start with/);

    // Canonical pattern (and trailingOptionalPath canonical pattern) compiles cleanly.
    const compiled = compileWithForge(
      doc,
      makePolicy("https://dash.example.com/:accountId/widgets"),
      { forgePackageVersion: "0.4.0" },
    );
    expect(resolveLifecycleUrlPattern(compiled.slices["widgets"]!.lifecycle!)).toBe(
      "https://dash.example.com/:accountId/widgets",
    );

    const compiledTrailing = compileWithForge(
      doc,
      makePolicy("https://dash.example.com/:accountId/widgets{/*}?", undefined, true),
      { forgePackageVersion: "0.4.0" },
    );
    const trailingLifecycle = compiledTrailing.slices["widgets"]!.lifecycle!;
    const trailingPattern = resolveLifecycleUrlPattern(trailingLifecycle);
    expect(trailingPattern).toBe("https://dash.example.com/:accountId/widgets{/*}?");
    expect(
      matchesResourceUrlPattern(
        trailingPattern,
        "https://dash.example.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/widgets",
      ),
    ).toBe(true);
    expect(
      matchesResourceUrlPattern(
        trailingPattern,
        "https://dash.example.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/widgets/settings",
      ),
    ).toBe(true);
    expect(
      matchesResourceUrlPattern(
        trailingPattern,
        "https://dash.example.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/widgets-other",
      ),
    ).toBe(false);
    expect(
      parseResourceUrlFromSpec(
        trailingLifecycle,
        "https://dash.example.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/widgets/settings",
      ),
    ).toEqual({ accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });

    // Named trailing parameter with trailingOptionalPath matches both bare and sub-path URLs.
    const namedTrailingPattern = resolveLifecycleUrlPattern({
      ...trailingLifecycle,
      urlPattern: undefined,
      urlTemplate: "/{accountId}/widgets/{widgetId}",
      urlParams: [
        ...trailingLifecycle.urlParams,
        { name: "widgetId", pattern: "^[a-z0-9-]+$" },
      ],
    });
    expect(namedTrailingPattern).toBe(
      "https://dash.example.com/:accountId/widgets/:widgetId{/*}?",
    );
    expect(
      matchesResourceUrlPattern(
        namedTrailingPattern,
        "https://dash.example.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/widgets/my-widget",
      ),
    ).toBe(true);
    expect(
      matchesResourceUrlPattern(
        namedTrailingPattern,
        "https://dash.example.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/widgets/my-widget/settings",
      ),
    ).toBe(true);
    expect(
      matchesResourceUrlPattern(
        namedTrailingPattern,
        "https://dash.example.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/widgets",
      ),
    ).toBe(false);
  });

  it("blocks dynamic and static read short-circuit when dataExposure is public", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Public Exposure API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/publish": {
          post: {
            operationId: "publishCheck",
            "x-forge-group-name": "Publish",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/static-public": {
          get: {
            operationId: "staticPublic",
            "x-forge-group-name": "Publish",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        publish: {
          title: "Publish",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/publish": {
          family: "Publish",
          slice: "publish",
          methodName: "publishCheck",
          semantics: { access: "dynamic", dataExposure: "metadata" },
          actionKind: { tag: "publish.run", label: "Publish Run" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          quirks: {
            dynamicEvaluator: "classifyPublish",
            readOnlyPostReason: "Dry-run publish preview never mutates state.",
          },
        },
        "GET /accounts/{account_id}/static-public": {
          family: "Publish",
          slice: "publish",
          methodName: "staticPublic",
          semantics: { access: "read", dataExposure: "public" },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    const dynamicOp = compiled.operations["POST /accounts/{account_id}/publish"]!;
    const publicRead = evaluateOperationPolicy(compiled.actions, dynamicOp, {}, {
      classifyPublish: () => ({
        resolvedAccess: "read",
        riskOverrides: { dataExposure: "public" },
        reason: "Publishes public artifact",
      }),
    });
    expect(publicRead.effectiveAccess).toBe("write");
    expect(publicRead.autoApprovable).toBe(false);
    expect(publicRead.delivery).toBe("await-decision");
    expect(publicRead.policyHints.dataExposure).toBe("public");
    expect(publicRead.escalationReason).toMatch(/contradictory read verdict/i);

    const staticPublicOp = compiled.operations["GET /accounts/{account_id}/static-public"]!;
    const staticPublicVerdict = evaluateOperationPolicy(compiled.actions, staticPublicOp, {});
    expect(staticPublicVerdict.effectiveAccess).toBe("write");
    expect(staticPublicVerdict.autoApprovable).toBe(false);
    expect(staticPublicVerdict.delivery).toBe("await-decision");
    expect(staticPublicVerdict.policyHints.dataExposure).toBe("public");
  });

  it("rejects scaffoldPolicyBlanks targets skipped by openApiCollisions or x-forge-skip", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Collision API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/stream/webhook": {
          get: {
            operationId: "getWebhook",
            "x-forge-group-name": "Stream",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    expect(() =>
      scaffoldPolicyBlanks(doc, ["GET /accounts/{account_id}/stream/webhook"], undefined, {
        openApiCollisions: [["/accounts/{account_id}/stream/webhook", "get"]],
      }),
    ).toThrow(/was not emitted by @cloudflare\/forge parse\(\)/);
  });

  it("preserves non-object JSON request body types in dtsSignature", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "JSON Body Shapes API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/tags": {
          post: {
            operationId: "setTags",
            "x-forge-group-name": "Tags",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "array", items: { type: "string" } },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/flag": {
          put: {
            operationId: "setFlag",
            "x-forge-group-name": "Tags",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "boolean" },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/config": {
          patch: {
            operationId: "patchConfig",
            "x-forge-group-name": "Tags",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", properties: { name: { type: "string" } } },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const writeAction = (tag: string, label: string) => ({
      actionKind: { tag, label },
      delivery: "await-decision" as const,
      risk: {
        effect: "modify" as const,
        reversibility: "manual" as const,
        blastRadius: "item" as const,
        costImpact: "none" as const,
        permissionChange: false,
        dataExposure: "none" as const,
      },
      autoApprovable: false,
      executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        tags: { title: "Tags", boundParams: ["account_id"], observerStrategy: "account-probe" },
      },
      operations: {
        "POST /accounts/{account_id}/tags": {
          family: "Tags",
          slice: "tags",
          methodName: "setTags",
          semantics: { access: "write", dataExposure: "none", requestCodec: "json" },
          ...writeAction("tags.set", "Set Tags"),
        },
        "PUT /accounts/{account_id}/flag": {
          family: "Tags",
          slice: "tags",
          methodName: "setFlag",
          semantics: { access: "write", dataExposure: "none", requestCodec: "json" },
          ...writeAction("tags.flag", "Set Flag"),
        },
        "PATCH /accounts/{account_id}/config": {
          family: "Tags",
          slice: "tags",
          methodName: "patchConfig",
          semantics: { access: "write", dataExposure: "none", requestCodec: "json" },
          ...writeAction("tags.config", "Patch Config"),
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    expect(compiled.operations["POST /accounts/{account_id}/tags"]?.dtsSignature).toBe(
      "setTags(params: { body: Array<string> }): Promise<unknown>",
    );
    expect(compiled.operations["PUT /accounts/{account_id}/flag"]?.dtsSignature).toBe(
      "setFlag(params: { body: boolean }): Promise<unknown>",
    );
    expect(compiled.operations["PATCH /accounts/{account_id}/config"]?.dtsSignature).toBe(
      "patchConfig(params: { body: Record<string, unknown> }): Promise<unknown>",
    );
  });

  it("rejects read policies that declare write-action fields", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Read Action Contradiction API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "mutateItems",
            "x-forge-group-name": "Items",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const makeReadPolicy = (extra: Record<string, unknown>) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          items: { title: "Items", boundParams: ["account_id"], observerStrategy: "account-probe" },
        },
        operations: {
          "POST /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
            methodName: "mutateItems",
            semantics: { access: "read", dataExposure: "metadata" },
            quirks: { readOnlyPostReason: "Fixture read-only POST query" },
            ...extra,
          },
        },
      });
    expect(() =>
      compileWithForge(
        doc,
        makeReadPolicy({
          delivery: "await-decision",
          risk: {
            effect: "destructive",
            reversibility: "irreversible",
            blastRadius: "account",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
        }),
        { forgePackageVersion: "0.4.0" },
      ),
    ).toThrow(/cannot declare write-action fields.*delivery, risk, autoApprovable/);
    expect(() =>
      compileWithForge(
        doc,
        makeReadPolicy({ actionKind: { tag: "items.delete", label: "Delete" } }),
        { forgePackageVersion: "0.4.0" },
      ),
    ).toThrow(/cannot declare write-action fields.*actionKind/);
  });


  it("validates retargetRef targets against the working OpenAPI document", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Retarget API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "getItem",
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/ItemRaw" },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          ItemRaw: {
            type: "object",
            properties: {
              id: { type: "string" },
              secret: { type: "string" },
            },
          },
          ItemSafe: {
            type: "object",
            properties: {
              id: { type: "string" },
            },
          },
          ItemUnion: {
            oneOf: [
              { $ref: "#/components/schemas/ItemRaw" },
              { type: "object", properties: { kind: { type: "string" } } },
            ],
          },
        },
      },
    };

    // Missing path or moved response code must fail instead of silently emitting a no-op overlay action
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "retargetRef",
          target: "$.paths['/accounts/{account_id}/missing'].get.responses['200'].content['application/json'].schema",
          schemaName: "ItemSafe",
          description: "Missing path",
        },
      ]),
    ).toThrow(/matched no nodes/);

    // Invalid or non-singular JSONPath (wildcards, filters, slices, descendants) must fail closed
    for (const badTarget of [
      "$.paths[/bad",
      "$.components.schemas.ItemUnion.oneOf[*]",
      "$.components.schemas.ItemUnion.oneOf[?@['$ref']=='#/components/schemas/ItemRaw']",
      "$.components.schemas.ItemUnion.oneOf[0:1]",
      "$..ItemRaw",
    ]) {
      expect(() =>
        compileSchemaTransformsToOverlay(doc, [
          {
            kind: "retargetRef",
            target: badTarget,
            schemaName: "ItemSafe",
            description: "Unsupported JSONPath",
          },
        ]),
      ).toThrow(/JSONPath/);
    }

    // Non-schema objects (media-type, info, properties map, array, root) must fail
    for (const nonSchemaTarget of [
      "$.paths['/accounts/{account_id}/items'].get.responses['200'].content['application/json']",
      "$.components.schemas.ItemRaw.properties",
      "$.info.title",
      "$.components.schemas.ItemUnion.oneOf",
    ]) {
      expect(() =>
        compileSchemaTransformsToOverlay(doc, [
          {
            kind: "retargetRef",
            target: nonSchemaTarget,
            schemaName: "ItemSafe",
            description: "Non-schema target",
          },
        ]),
      ).toThrow(/must select a \$ref schema object/);
    }

    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "retargetRef",
          target: "$",
          schemaName: "ItemSafe",
          description: "Root target",
        },
      ]),
    ).toThrow(/must select a \$ref schema object/);

    // Working-doc tracking: retargeting a node introduced by an earlier defineSchema succeeds
    const createdThenRetargeted = compileSchemaTransformsToOverlay(doc, [
      {
        kind: "defineSchema",
        name: "Wrapper",
        schema: {
          type: "object",
          properties: {
            item: { $ref: "#/components/schemas/ItemRaw" },
          },
        },
        description: "Define Wrapper schema",
      },
      {
        kind: "retargetRef",
        target: "$.components.schemas.Wrapper.properties.item",
        schemaName: "ItemSafe",
        description: "Retarget Wrapper.item",
      },
    ]);
    expect(createdThenRetargeted.actions).toHaveLength(2);

    // Working-doc tracking: Forge replaces arrays inside object updates, so replacing oneOf invalidates removed indices
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "patchSchema",
          target: "$.components.schemas.ItemUnion",
          update: { oneOf: [{ $ref: "#/components/schemas/ItemSafe" }] },
          description: "Replace oneOf with single branch",
        },
        {
          kind: "retargetRef",
          target: "$.components.schemas.ItemUnion.oneOf[1]",
          schemaName: "ItemSafe",
          description: "Retarget removed branch index",
        },
      ]),
    ).toThrow(/matched no nodes/);

    // Working-doc tracking: retargeting a node removed by an earlier patchSchema fails
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "patchSchema",
          target: "$.paths['/accounts/{account_id}/items'].get.responses['200'].content['application/json'].schema",
          remove: true,
          description: "Remove response schema",
        },
        {
          kind: "retargetRef",
          target: "$.paths['/accounts/{account_id}/items'].get.responses['200'].content['application/json'].schema",
          schemaName: "ItemSafe",
          description: "Retarget removed response schema",
        },
      ]),
    ).toThrow(/matched no nodes/);

    // Working-doc tracking: unsupported JSONPath filter fails closed immediately
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "patchSchema",
          target: "$.components.schemas.ItemUnion.oneOf[?@['$ref']=='#/components/schemas/ItemRaw']",
          remove: true,
          description: "Opaque filter patch",
        },
      ]),
    ).toThrow(/Unsupported/);
  });

  it("bracket-quotes dollar signs in generated JSONPath members for clearReadOnlyNestedFields", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Dollar Field API", version: "1.0.0" },
      paths: {},
      components: {
        schemas: {
          Record: {
            type: "object",
            properties: {
              $id: { type: "string", readOnly: true },
            },
          },
        },
      },
    };
    const overlay = compileSchemaTransformsToOverlay(doc, [
      {
        kind: "deriveWriteInputSchema",
        sourceSchema: "Record",
        targetSchema: "RecordInput",
        clearReadOnlyNestedFields: [["$id"]],
        description: "Derive write input with $id field",
      },
    ]);
    expect(overlay.actions.some((a) => a.target === "$.components.schemas.Record.properties['$id'].readOnly")).toBe(
      true,
    );
  });


  it("rejects retargetRef targeting removed replacement schemas or inline schemas", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Retarget Safety API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "getItem",
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/ItemRaw" },
                  },
                },
              },
            },
          },
          post: {
            operationId: "createItem",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { secret: { type: "string" } },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
      components: {
        schemas: {
          ItemRaw: {
            type: "object",
            properties: { id: { type: "string" } },
          },
          ItemSafe: {
            type: "object",
            properties: { id: { type: "string" } },
          },
          RefWithSiblingConstraint: {
            $ref: "#/components/schemas/ItemRaw",
            type: "object",
          },
        },
      },
    };

    // Bracket-quoted removal of replacement schema must fail retargetRef instead of emitting dangling $ref
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "patchSchema",
          target: "$['components']['schemas']['ItemSafe']",
          remove: true,
          description: "Remove ItemSafe via bracket path",
        },
        {
          kind: "retargetRef",
          target:
            "$.paths['/accounts/{account_id}/items'].get.responses['200'].content['application/json'].schema",
          schemaName: "ItemSafe",
          description: "Retarget to removed ItemSafe",
        },
      ]),
    ).toThrow(/unknown schema "ItemSafe"/);

    // Inline schema objects must be rejected because Overlay update merges $ref without removing inline keywords
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "retargetRef",
          target:
            "$.paths['/accounts/{account_id}/items'].post.requestBody.content['application/json'].schema",
          schemaName: "ItemSafe",
          description: "Retarget inline object",
        },
      ]),
    ).toThrow(/must select a \$ref schema object without inline schema keywords/);

    // $ref objects with inline sibling schema constraints must also be rejected
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "retargetRef",
          target: "$.components.schemas.RefWithSiblingConstraint",
          schemaName: "ItemSafe",
          description: "Retarget $ref with inline constraint",
        },
      ]),
    ).toThrow(/must select a \$ref schema object without inline schema keywords/);
  });

  it("applies overlay schemaTransforms before Forge parsing in compileWithForge", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "SchemaTransform Compile API", version: "1.0.0" },
      components: {
        schemas: {
          AssetsSpec: {
            type: "object",
            properties: {
              jwt: { type: "string", "x-sensitive": true },
            },
          },
        },
        requestBodies: {
          "upload-post": {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  properties: {
                    metadata: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      paths: {
        "/accounts/{account_id}/uploads": {
          post: {
            operationId: "uploadArtifact",
            "x-forge-group-name": "Uploads",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: { $ref: "#/components/requestBodies/upload-post" },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      schemaTransforms: [
        {
          kind: "patchSchema",
          target:
            "$.components.requestBodies['upload-post'].content['multipart/form-data'].schema.properties.metadata.properties",
          update: {
            assets: { $ref: "#/components/schemas/AssetsSpec" },
          },
          description: "Add undocumented metadata.assets.jwt to upload multipart schema",
        },
      ],
      slices: {
        uploads: {
          title: "Uploads",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/uploads": {
          family: "Uploads",
          slice: "uploads",
          methodName: "uploadArtifact",
          semantics: { access: "write", dataExposure: "content", requestCodec: "multipart" },
          actionKind: { tag: "uploads.create", label: "Upload artifact" },
          delivery: "await-decision",
          blobTransport: makeTestUploadBlobTransport(["multipart/form-data"]),
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          writeOnlyRedaction: { fields: ["metadata.assets.jwt"], ...WRITE_ONLY_SECRET_DEFAULTS },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    expect(compiled.operations["POST /accounts/{account_id}/uploads"]?.sensitiveFields).toContain(
      "metadata.assets.jwt",
    );
  });

  it("rejects patchSchema transforms whose target matches no nodes or only non-patchable nodes", () => {
    // Simulates an upstream OpenAPI refactor moving multipart metadata behind a $ref so
    // `.schema.properties.metadata.properties` no longer exists.
    const refactoredUploadDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Refactored Upload API", version: "1.0.0" },
      components: {
        schemas: {
          AssetsSpec: {
            type: "object",
            properties: { jwt: { type: "string", "x-sensitive": true } },
          },
          UploadMetadata: {
            type: "object",
            properties: { name: { type: "string" } },
          },
        },
        requestBodies: {
          "upload-post": {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  properties: {
                    metadata: { $ref: "#/components/schemas/UploadMetadata" },
                  },
                },
              },
            },
          },
        },
      },
      paths: {
        "/accounts/{account_id}/uploads": {
          post: {
            operationId: "uploadArtifact",
            "x-forge-group-name": "Uploads",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: { $ref: "#/components/requestBodies/upload-post" },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const stalePatchPolicy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      schemaTransforms: [
        {
          kind: "patchSchema",
          target:
            "$.components.requestBodies['upload-post'].content['multipart/form-data'].schema.properties.metadata.properties",
          update: { assets: { $ref: "#/components/schemas/AssetsSpec" } },
          description: "Add undocumented metadata.assets.jwt to upload multipart schema",
        },
      ],
      slices: {
        uploads: {
          title: "Uploads",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/uploads": {
          family: "Uploads",
          slice: "uploads",
          methodName: "uploadArtifact",
          semantics: { access: "write", dataExposure: "content", requestCodec: "multipart" },
          actionKind: { tag: "uploads.create", label: "Upload artifact" },
          delivery: "await-decision",
          blobTransport: makeTestUploadBlobTransport(["multipart/form-data"]),
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    expect(() =>
      compileWithForge(refactoredUploadDoc, stalePatchPolicy, { forgePackageVersion: "0.4.0" }),
    ).toThrow(/matched no nodes in the OpenAPI document/);

    expect(() =>
      compileSchemaTransformsToOverlay(refactoredUploadDoc, [
        {
          kind: "patchSchema",
          target: "$.components.schemas.MissingSchema",
          remove: true,
          description: "Remove missing schema",
        },
      ]),
    ).toThrow(/matched no nodes in the OpenAPI document/);

    expect(() =>
      compileSchemaTransformsToOverlay(refactoredUploadDoc, [
        {
          kind: "patchSchema",
          target: "$.info.title",
          update: { extra: true },
          description: "Attempt object merge onto primitive string",
        },
      ]),
    ).toThrow(/matched a primitive value \(string\)/);

    // No-op patch when upstream already has the exact property value must fail closed
    const alreadyFixedUploadDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Already Fixed Upload API", version: "1.0.0" },
      components: {
        schemas: {
          AssetsSpec: {
            type: "object",
            properties: { jwt: { type: "string", "x-sensitive": true } },
          },
        },
        requestBodies: {
          "upload-post": {
            required: true,
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  properties: {
                    metadata: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                        assets: { $ref: "#/components/schemas/AssetsSpec" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      paths: {
        "/accounts/{account_id}/uploads": {
          post: {
            operationId: "uploadArtifact",
            "x-forge-group-name": "Uploads",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: { $ref: "#/components/requestBodies/upload-post" },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    expect(() =>
      compileWithForge(alreadyFixedUploadDoc, stalePatchPolicy, { forgePackageVersion: "0.4.0" }),
    ).toThrow(/did not modify any node in the OpenAPI document/);
  });

  it("rejects write and dynamic operations that omit an explicit autoApprovable verdict", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Missing Verdict API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "createItem",
            "x-forge-group-name": "Items",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const writeWithoutVerdict = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    expect(() =>
      compileWithForge(doc, writeWithoutVerdict, { forgePackageVersion: "0.4.0" }),
    ).toThrow(/must declare actionKind, delivery, risk, and boolean autoApprovable/);

    const dynamicWithoutVerdict = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "createItem",
          semantics: { access: "dynamic", dataExposure: "metadata" },
          actionKind: { tag: "items.query", label: "Query Items" },
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          quirks: { dynamicEvaluator: "items-query" },
        },
      },
    });
    expect(() =>
      compileWithForge(doc, dynamicWithoutVerdict, { forgePackageVersion: "0.4.0" }),
    ).toThrow(/must declare actionKind, delivery, risk, and boolean autoApprovable/);
  });

  it("preserves upstream sensitive field paths as a monotonic floor when schemaTransforms retarget schemas", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Sensitive Retarget Floor API", version: "1.0.0" },
      components: {
        schemas: {
          UpstreamRequest: {
            type: "object",
            properties: {
              name: { type: "string" },
              token: { type: "string", "x-sensitive": true },
            },
          },
          NewSecret: {
            type: "object",
            properties: {
              extra_key: { type: "string", "x-sensitive": true },
            },
          },
        },
      },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "createItem",
            "x-forge-group-name": "Items",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/UpstreamRequest" },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      schemaTransforms: [
        {
          kind: "defineSchema",
          name: "RetargetedRequest",
          schema: {
            type: "object",
            properties: {
              name: { type: "string" },
              token: { type: "string" },
              extra: { $ref: "#/components/schemas/NewSecret" },
            },
          },
          description: "Define retargeted request omitting x-sensitive on token",
        },
        {
          kind: "retargetRef",
          target: "$.paths['/accounts/{account_id}/items'].post.requestBody.content['application/json'].schema",
          schemaName: "RetargetedRequest",
          description: "Retarget request body to schema that drops x-sensitive on token",
        },
      ],
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          writeOnlyRedaction: { fields: ["extra.extra_key", "token"], ...WRITE_ONLY_SECRET_DEFAULTS },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    expect(compiled.operations["POST /accounts/{account_id}/items"]?.sensitiveFields).toEqual([
      "extra.extra_key",
      "token",
    ]);
  });

  it("preserves canonical operation apiTokenGroups and availability when Forge emits an alias", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Aliased Metadata API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/telemetry/query": {
          post: {
            operationId: "queryTelemetry",
            summary: "Run a query",
            "x-forge-group-name": "telemetry",
            "x-forge-availability": "generally-available",
            "x-api-token-group": ["Observability Read", "Observability Write"],
            "x-forge-aliases": [
              {
                "x-forge-group-name": "o11y.telemetry",
                "x-forge-method-name": "query",
              },
            ],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/telemetry/alias-only": {
          get: {
            operationId: "aliasOnlyMetadata",
            summary: "Alias fallback",
            "x-forge-group-name": "telemetry",
            "x-forge-aliases": [
              {
                "x-forge-group-name": "o11y.telemetry",
                "x-forge-method-name": "aliasOnly",
                "x-forge-availability": "beta",
                "x-api-token-group": ["Alias Token Group"],
              },
            ],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        telemetry: {
          title: "Telemetry",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/telemetry/query": {
          family: "Telemetry",
          slice: "telemetry",
          methodName: "queryTelemetry",
          semantics: { access: "read", dataExposure: "metadata" },
          quirks: { readOnlyPostReason: "Telemetry query POST is strictly read-only" },
        },
        "GET /accounts/{account_id}/telemetry/alias-only": {
          family: "Telemetry",
          slice: "telemetry",
          methodName: "aliasOnlyMetadata",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    const queryOp = compiled.operations["POST /accounts/{account_id}/telemetry/query"];
    expect(queryOp?.availability).toBe("generally-available");
    expect(queryOp?.apiTokenGroups).toEqual(["Observability Read", "Observability Write"]);

    const aliasOnlyOp = compiled.operations["GET /accounts/{account_id}/telemetry/alias-only"];
    expect(aliasOnlyOp?.availability).toBe("beta");
    expect(aliasOnlyOp?.apiTokenGroups).toEqual(["Alias Token Group"]);
  });

  it("requires explicit resolvedAccess: 'write' before auto-approving evaluator-gated writes", () => {
    const op: CompiledOperationMetadata = {
      key: "POST /accounts/{account_id}/items/versions",
      httpMethod: "POST",
      path: "/accounts/{account_id}/items/versions",
      forgeGroup: "items",
      forgeMethod: "createVersion",
      summary: "Create item version",
      deprecated: false,
      hidden: false,
      apiTokenGroups: [],
      requestMediaTypes: ["application/json"],
      sensitiveFields: [],
      dtsSignature: "createVersion(): Promise<unknown>",
      family: "Items",
      slice: "items",
      methodName: "createVersion",
      access: "write",
      dataExposure: "content",
      actionTags: ["items.version.create"],
      quirks: { dynamicEvaluator: "version-upload" },
    };
    const actions: Record<string, CompiledActionPolicy> = {
      "items.version.create": {
        tag: "items.version.create",
        label: "Create Item Version",
        operationKey: op.key,
        slice: "items",
        delivery: "continue-with-simulation",
        autoApprovable: true,
        policyHints: {
          effect: "additive",
          reversibility: "manual",
          blastRadius: "resource",
          costImpact: "none",
          permissionChange: false,
          dataExposure: "content",
        },
        forgeRequiresConfirmation: false,
        clampedByForgeConfirmation: false,
        dynamicEvaluator: "version-upload",
      },
    };

    const emptyVerdict = evaluateOperationPolicy(actions, op, {}, {
      "version-upload": () => ({}),
    });
    expect(emptyVerdict.effectiveAccess).toBe("write");
    expect(emptyVerdict.autoApprovable).toBe(false);
    expect(emptyVerdict.delivery).toBe("await-decision");
    expect(emptyVerdict.escalationReason).toMatch(/did not confirm resolvedAccess: "write"/);

    const readVerdict = evaluateOperationPolicy(actions, op, {}, {
      "version-upload": () => ({ resolvedAccess: "read" }),
    });
    expect(readVerdict.effectiveAccess).toBe("write");
    expect(readVerdict.autoApprovable).toBe(false);
    expect(readVerdict.delivery).toBe("await-decision");
    expect(readVerdict.escalationReason).toMatch(/non-write verdict/);

    const readForceAwaitVerdict = evaluateOperationPolicy(actions, op, {}, {
      "version-upload": () => ({ resolvedAccess: "read", forceAwaitDecision: true }),
    });
    expect(readForceAwaitVerdict.effectiveAccess).toBe("write");
    expect(readForceAwaitVerdict.autoApprovable).toBe(false);
    expect(readForceAwaitVerdict.delivery).toBe("await-decision");

    const confirmedWriteVerdict = evaluateOperationPolicy(actions, op, {}, {
      "version-upload": () => ({ resolvedAccess: "write" }),
    });
    expect(confirmedWriteVerdict.effectiveAccess).toBe("write");
    expect(confirmedWriteVerdict.autoApprovable).toBe(true);
    expect(confirmedWriteVerdict.delivery).toBe("continue-with-simulation");

    const forbiddenWriteVerdict = evaluateOperationPolicy(actions, op, {}, {
      "version-upload": () => ({
        resolvedAccess: "write",
        forbidAutoApprove: true,
        reason: "Changes runtime bindings.",
      }),
    });
    expect(forbiddenWriteVerdict.effectiveAccess).toBe("write");
    expect(forbiddenWriteVerdict.autoApprovable).toBe(false);
    expect(forbiddenWriteVerdict.escalationReason).toBe("Changes runtime bindings.");
  });

  it("escapes literal URLPattern metacharacters when deriving lifecycle urlPattern and rejects backslashes", () => {
    const lifecycle = {
      urlOrigin: "https://dash.example.com",
      urlTemplate: "/{accountId}/workers(v2)/v1+beta/a*b",
      urlParams: [{ name: "accountId", pattern: "[a-f0-9]{32}" }],
      baselineOAuthScopes: ["items:read"],
      creatable: false,
    } as const;
    const derivedPattern = resolveLifecycleUrlPattern(lifecycle);
    expect(derivedPattern).toBe("https://dash.example.com/:accountId/workers\\(v2\\)/v1\\+beta/a\\*b");

    const builtUrl = buildResourceUrlFromSpec(lifecycle, {
      accountId: "0123456789abcdef0123456789abcdef",
    });
    expect(builtUrl).toBe(
      "https://dash.example.com/0123456789abcdef0123456789abcdef/workers(v2)/v1+beta/a*b",
    );
    expect(matchesResourceUrlPattern(derivedPattern, builtUrl)).toBe(true);
    expect(
      matchesResourceUrlPattern(
        derivedPattern,
        "https://dash.example.com/0123456789abcdef0123456789abcdef/workersv2/v11beta/axb",
      ),
    ).toBe(false);

    const trailingPattern = resolveLifecycleUrlPattern({
      ...lifecycle,
      trailingOptionalPath: true,
    });
    expect(matchesResourceUrlPattern(trailingPattern, builtUrl)).toBe(true);
    expect(matchesResourceUrlPattern(trailingPattern, `${builtUrl}/settings`)).toBe(true);
    expect(
      matchesResourceUrlPattern(
        trailingPattern,
        "https://dash.example.com/0123456789abcdef0123456789abcdef/workersv2/v11beta/axb/settings",
      ),
    ).toBe(false);

    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Metachar Lifecycle API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            "x-forge-group-name": "Items",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const buildPolicy = (urlTemplate: string, urlPattern?: string) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          items: {
            title: "Items",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
            lifecycle: {
              urlOrigin: "https://dash.example.com",
              urlTemplate,
              ...(urlPattern !== undefined ? { urlPattern } : {}),
              urlParams: [{ name: "accountId", pattern: "[a-f0-9]{32}" }],
              baselineOAuthScopes: ["items:read"],
              creatable: false,
            },
          },
        },
        operations: {
          "GET /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
            methodName: "listItems",
            semantics: { access: "read", dataExposure: "metadata" },
          },
        },
      });

    // Omitting urlPattern derives the escaped canonical pattern and compiles cleanly.
    const compiled = compileWithForge(doc, buildPolicy("/{accountId}/workers(v2)"), {
      forgePackageVersion: "0.4.0",
    });
    expect(resolveLifecycleUrlPattern(compiled.slices["items"]!.lifecycle!)).toBe(
      "https://dash.example.com/:accountId/workers\\(v2\\)",
    );
    // Explicitly providing the unescaped urlPattern is rejected because it diverges from canonical.
    expect(() =>
      compileWithForge(
        doc,
        buildPolicy("/{accountId}/workers(v2)", "https://dash.example.com/:accountId/workers(v2)"),
        { forgePackageVersion: "0.4.0" },
      ),
    ).toThrow(/does not match canonical pattern/);
    // Backslashes cannot round-trip through WHATWG URL parsing and are rejected at compile time.
    expect(() =>
      compileWithForge(doc, buildPolicy("/{accountId}/workers\\v2"), {
        forgePackageVersion: "0.4.0",
      }),
    ).toThrow(/backslash/);

    // Dot segments (including percent-encoded forms) collapse during URL normalization and are rejected.
    for (const badTemplate of [
      "/{accountId}/./settings",
      "/{accountId}/../settings",
      "/{accountId}/%2e/settings",
      "/{accountId}/%2E/settings",
      "/{accountId}/.%2e/settings",
      "/{accountId}/%2e./settings",
      "/{accountId}/%2e%2E/settings",
    ]) {
      expect(() =>
        compileWithForge(doc, buildPolicy(badTemplate), {
          forgePackageVersion: "0.4.0",
        }),
      ).toThrow(/dot path segment/);
    }

    // Creation parentUrlTemplate and acceptedParentUrlTemplates also reject dot segments.
    const creatableDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Creatable Dot Segment API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "createItem",
            "x-forge-group-name": "items",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const buildCreatablePolicy = (
      parentUrlTemplate: string,
      acceptedParentUrlTemplates?: readonly string[],
    ) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
          lifecycle: {
            urlOrigin: "https://dash.example.com",
            urlTemplate: "/{accountId}/items",
            urlParams: [{ name: "accountId", pattern: "^[a-f0-9]{32}$" }],
            baselineOAuthScopes: ["items:read"],
            creatable: true,
            creation: {
              operationKey: "POST /accounts/{account_id}/items",
                parentUrlTemplate,
                ...(acceptedParentUrlTemplates ? { acceptedParentUrlTemplates } : {}),
                fenceStorageKey: "items:fence",
                receiptStorageKey: "items:receipt",
                fencePrefix: "items",
                conflictHttpStatus: 409,
                forbiddenHttpStatus: 403,
                transitions: [{ from: "pending-creation", to: "bound" }],
              },
            },
          },
        },
        operations: {
          "POST /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
          methodName: "createItem",
          semantics: {
            access: "write",
            dataExposure: "metadata",
          },
          actionKind: { tag: "items.create", label: "Create Item" },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          },
        },
      });
    expect(() =>
      compileWithForge(creatableDoc, buildCreatablePolicy("/{accountId}/../items"), {
        forgePackageVersion: "0.4.0",
      }),
    ).toThrow(/dot path segment/);
    expect(() =>
      compileWithForge(
        creatableDoc,
        buildCreatablePolicy("/{accountId}/items", ["/{accountId}/%2e%2e/legacy-items"]),
        { forgePackageVersion: "0.4.0" },
      ),
    ).toThrow(/dot path segment/);
  });

  it("enforces boundParams alignment with OpenAPI path params and omits only path params in dtsSignature", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Bound Params API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "filter", in: "query", required: false, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/scripts/{script_name}": {
          get: {
            operationId: "getScript",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "script_name", in: "path", required: true, schema: { type: "string" } },
              { name: "worker_id", in: "query", required: false, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/{org_id}/{account_id}/items": {
          get: {
            operationId: "listOrgAccountItems",
            parameters: [
              { name: "org_id", in: "path", required: true, schema: { type: "string" } },
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/orgs/{org_id}/accounts/{account_id}/workers/{worker_uuid}": {
          get: {
            operationId: "getUnboundWorker",
            parameters: [
              { name: "org_id", in: "path", required: true, schema: { type: "string" } },
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "worker_uuid", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    // Valid snake_case binding with explicit resourceIdAliases omits only path parameters,
    // preserving a query parameter whose name matches another boundParam.
    const validCompiled = compileWithForge(
      doc,
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          scripts: {
            title: "Scripts",
            boundParams: ["account_id", "script_name", "worker_id"],
            resourceIdAliases: ["script_name"],
            observerStrategy: "per-resource-probe",
          },
        },
        operations: {
          "GET /accounts/{account_id}/scripts/{script_name}": {
            family: "Scripts",
            slice: "scripts",
            methodName: "getScript",
            semantics: { access: "read", dataExposure: "metadata" },
          },
        },
      }),
      { forgePackageVersion: "0.4.0-test" },
    );
    expect(
      validCompiled.operations["GET /accounts/{account_id}/scripts/{script_name}"]?.dtsSignature,
    ).toBe("getScript(params: { query?: { worker_id?: string } }): Promise<unknown>");

    // Mismatched camelCase boundParams fails loudly at compile time instead of leaking into dtsSignature.
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: {
            items: {
              title: "Items",
              boundParams: ["accountId"],
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "GET /accounts/{account_id}/items": {
              family: "Items",
              slice: "items",
              methodName: "listItems",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/missing bound path parameter\(s\) \[accountId\]/);

    // Bound parameter after an unbound outer path parameter is rejected.
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: {
            items: {
              title: "Items",
              boundParams: ["account_id"],
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "GET /{org_id}/{account_id}/items": {
              family: "Items",
              slice: "items",
              methodName: "listOrgAccountItems",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/after an unbound path parameter/);

    // Per-resource route with bound ancestors (org_id, account_id) but an unbound resource ID (worker_uuid) must fail.
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: {
            workers: {
              title: "Workers",
              boundParams: ["org_id", "account_id", "worker_id"],
              dualScope: { scopeParam: "org_id", idParam: "worker_id", oauthScopes: ["workers:read"] },
              observerStrategy: "per-resource-probe",
            },
          },
          operations: {
            "GET /orgs/{org_id}/accounts/{account_id}/workers/{worker_uuid}": {
              family: "Workers",
              slice: "workers",
              methodName: "getWorker",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/missing bound resource ID path parameter "worker_id"/);

    // dualScope.scopeParam must be declared in boundParams.
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: {
            items: {
              title: "Items",
              boundParams: ["account_id"],
              dualScope: { scopeParam: "wrong_scope", oauthScopes: ["items:read"] },
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "GET /accounts/{account_id}/items": {
              family: "Items",
              slice: "items",
              methodName: "listItems",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/dualScope\.scopeParam "wrong_scope" must be declared in boundParams/);

    // Creation route must still require scopeParam even when dualScope sets idParam === scopeParam.
    const creationScopeDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Creation Scope API", version: "1.0.0" },
      paths: {
        "/items": {
          post: {
            operationId: "createItemNoScope",
            "x-forge-group-name": "Items",
            "x-forge-method-name": "createItemNoScope",
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/items": {
          post: {
            operationId: "createItemWithScope",
            "x-forge-group-name": "Items",
            "x-forge-method-name": "createItemWithScope",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const makeCreationScopePolicy = (opKey: string) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          items: {
            title: "Items",
            boundParams: ["account_id"],
            dualScope: { scopeParam: "account_id", idParam: "account_id", oauthScopes: ["items:write"] },
            observerStrategy: "account-probe",
            lifecycle: {
              urlOrigin: "https://dash.example.com",
              urlPattern: "https://dash.example.com/:accountId/items",
              urlTemplate: "/{accountId}/items",
              urlParams: [{ name: "accountId", pattern: "[a-f0-9]{32}" }],
              baselineOAuthScopes: ["items:write"],
              creatable: true,
              creation: {
                operationKey: opKey,
                parentUrlTemplate: "/{accountId}/items",
                fenceStorageKey: "items:fence",
                receiptStorageKey: "items:receipt",
                fencePrefix: "items",
                conflictHttpStatus: 409,
                forbiddenHttpStatus: 403,
                transitions: [{ from: "pending-creation", to: "bound" }],
              },
            },
          },
        },
        operations: {
          [opKey]: {
            family: "Items",
            slice: "items",
            methodName: "createItem",
            actionKind: { tag: "items.create", label: "Create item" },
            delivery: "await-decision",
            risk: {
              effect: "additive",
              reversibility: "manual",
              blastRadius: "item",
              costImpact: "none",
              permissionChange: false,
              dataExposure: "none",
            },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            semantics: { access: "write", dataExposure: "none" },
          },
        },
      });
    expect(() =>
      compileWithForge(creationScopeDoc, makeCreationScopePolicy("POST /items"), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/missing bound path parameter\(s\) \[account_id\]/);
    expect(() =>
      compileWithForge(creationScopeDoc, makeCreationScopePolicy("POST /accounts/{account_id}/items"), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).not.toThrow();
  });

  it("preserves upstream alias confirmation, hidden, and OAuth requirements even when schemaTransforms replace x-forge-aliases", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Aliased Transform API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "mutateItem",
            "x-forge-group-name": "items",
            "x-forge-oauth-scopes": ["items:write"],
            "x-forge-aliases": [
              {
                "x-forge-group-name": "items.alias",
                "x-forge-method-name": "mutate",
                "x-forge-require-confirmation": "Confirm dangerous mutation",
                "x-forge-oauth-scopes": ["items:write"],
              },
            ],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const compiled = compileWithForge(
      doc,
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        schemaTransforms: [
          {
            kind: "patchSchema",
            target: "$.paths['/accounts/{account_id}/items'].post",
            description: "Rename alias without repeating x-forge-require-confirmation",
            update: {
              "x-forge-aliases": [
                {
                  "x-forge-group-name": "items.renamed",
                  "x-forge-method-name": "mutate",
                  "x-forge-oauth-scopes": ["items:write"],
                },
              ],
            },
          },
        ],
        slices: {
          items: {
            title: "Items",
            boundParams: ["account_id"],
            dualScope: { scopeParam: "account_id", oauthScopes: ["items:write"] },
            observerStrategy: "account-probe",
          },
        },
        operations: {
          "POST /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
          methodName: "mutateItem",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "items.mutate", label: "Mutate Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          },
        },
      }),
      { forgePackageVersion: "0.4.0-test", compilerSha256: "a".repeat(64) },
    );

    const action = compiled.actions["items.mutate"];
    expect(action?.autoApprovable).toBe(false);
    expect(action?.forgeRequiresConfirmation).toBe(true);
    expect(action?.clampedByForgeConfirmation).toBe(true);
    expect(action?.forgeConfirmationText).toBe("Confirm dangerous mutation");
    expect(compiled.operations["POST /accounts/{account_id}/items"]?.confirmation).toBe(
      "Confirm dangerous mutation",
    );
    expect(compiled.provenance.compilerSha256).toBe("a".repeat(64));

    // Replacing an alias that had stricter x-forge-oauth-scopes must still enforce the original alias's scopes.
    const stricterOAuthDoc: RawOpenApiDocument = {
      ...doc,
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            ...((doc.paths as Record<string, Record<string, unknown>>)["/accounts/{account_id}/items"]!.post as Record<string, unknown>),
            "x-forge-aliases": [
              {
                "x-forge-group-name": "items.alias",
                "x-forge-method-name": "mutate",
                "x-forge-oauth-scopes": ["items:admin"],
              },
            ],
          },
        },
      },
    };
    expect(() =>
      compileWithForge(
        stricterOAuthDoc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          schemaTransforms: [
            {
              kind: "patchSchema",
              target: "$.paths['/accounts/{account_id}/items'].post",
              description: "Replace alias with weaker OAuth scopes",
              update: {
                "x-forge-aliases": [
                  {
                    "x-forge-group-name": "items.renamed",
                    "x-forge-method-name": "mutate",
                    "x-forge-oauth-scopes": ["items:write"],
                  },
                ],
              },
            },
          ],
          slices: {
            items: {
              title: "Items",
              boundParams: ["account_id"],
              dualScope: { scopeParam: "account_id", oauthScopes: ["items:write"] },
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "POST /accounts/{account_id}/items": {
              family: "Items",
              slice: "items",
          methodName: "mutateItem",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "items.mutate", label: "Mutate Item" },
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/requires one of \[items:admin\]/);

    // Replacing an alias that had x-forge-hidden=true must still require quirks.allowHidden=true.
    const hiddenDoc: RawOpenApiDocument = {
      ...doc,
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            ...((doc.paths as Record<string, Record<string, unknown>>)["/accounts/{account_id}/items"]!.post as Record<string, unknown>),
            "x-forge-aliases": [
              {
                "x-forge-group-name": "items.alias",
                "x-forge-method-name": "mutate",
                "x-forge-hidden": true,
                "x-forge-oauth-scopes": ["items:write"],
              },
            ],
          },
        },
      },
    };
    expect(() =>
      compileWithForge(
        hiddenDoc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          schemaTransforms: [
            {
              kind: "patchSchema",
              target: "$.paths['/accounts/{account_id}/items'].post",
              description: "Replace hidden alias without x-forge-hidden",
              update: {
                "x-forge-aliases": [
                  {
                    "x-forge-group-name": "items.renamed",
                    "x-forge-method-name": "mutate",
                    "x-forge-oauth-scopes": ["items:write"],
                  },
                ],
              },
            },
          ],
          slices: {
            items: {
              title: "Items",
              boundParams: ["account_id"],
              dualScope: { scopeParam: "account_id", oauthScopes: ["items:write"] },
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "POST /accounts/{account_id}/items": {
              family: "Items",
              slice: "items",
          methodName: "mutateItem",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "items.mutate", label: "Mutate Item" },
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/marked x-forge-hidden=true/);
  });

  it("enforces x-forge-oauth-scopes across all Forge aliases rather than only the primary alias", () => {
    const buildAliasedDoc = (aliasScopes: readonly string[]): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "Aliased OAuth API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            "x-forge-group-name": "items",
            "x-forge-oauth-scopes": ["items:read"],
            "x-forge-aliases": [
              {
                "x-forge-group-name": "items.alias",
                "x-forge-method-name": "list",
                "x-forge-oauth-scopes": aliasScopes,
              },
            ],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          dualScope: { scopeParam: "account_id", oauthScopes: ["items:read"] },
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });

    expect(() =>
      compileWithForge(buildAliasedDoc(["items:admin"]), policy, {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/requires one of \[items:admin\]/);

    expect(() =>
      compileWithForge(buildAliasedDoc([]), policy, {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/empty x-forge-oauth-scopes list/);

    // Reject mixed malformed x-forge-oauth-scopes lists rather than silently dropping invalid entries
    expect(() =>
      compileWithForge(
        buildAliasedDoc(["items:read", 20 as unknown as string]),
        policy,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/invalid x-forge-oauth-scopes entry/);
    expect(() =>
      compileWithForge(
        buildAliasedDoc(["items:read", "   "]),
        policy,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/invalid x-forge-oauth-scopes entry/);

    // Reject multi-token, whitespace-padded, or non-RFC-6749 OAuth scope strings across OpenAPI and policy
    expect(() =>
      compileWithForge(buildAliasedDoc(["items:read items:write"]), policy, {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/single RFC 6749 scope token/);
    expect(() =>
      compileWithForge(buildAliasedDoc([" items:read "]), policy, {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/single RFC 6749 scope token/);

    const badSliceScopePolicy = defineGatekeeperPolicy({
      overlay: "test-bad-slice-scope",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          dualScope: { scopeParam: "account_id", oauthScopes: ["items:read items:write"] },
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });
    expect(() =>
      compileWithForge(buildAliasedDoc(["items:read"]), badSliceScopePolicy, {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/single RFC 6749 scope token/);

    const badRequiredScopePolicy = defineGatekeeperPolicy({
      overlay: "test-bad-required-scope",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          dualScope: { scopeParam: "account_id", oauthScopes: ["items:read"] },
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
          requiredOAuthScopes: ["items:read\titems:write"],
        },
      },
    });
    expect(() =>
      compileWithForge(buildAliasedDoc(["items:read"]), badRequiredScopePolicy, {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/single RFC 6749 scope token/);
  });


  it("rejects non-matching stripReadOnlyOnSource and clearReadOnlyNestedFields targets in deriveWriteInputSchema", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "ReadOnly Cleanup API", version: "1.0.0" },
      components: {
        schemas: {
          PlainItem: {
            type: "object",
            properties: {
              name: { type: "string" },
            },
          },
          ItemWithReadOnly: {
            type: "object",
            properties: {
              id: { type: "string", readOnly: true },
              name: { type: "string" },
            },
          },
        },
      },
      paths: {},
    };

    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "deriveWriteInputSchema",
          sourceSchema: "PlainItem",
          targetSchema: "PlainItemInput",
          stripReadOnlyOnSource: true,
          description: "No top-level readOnly properties to strip",
        },
      ]),
    ).toThrow(/stripReadOnlyOnSource target .* matched no nodes/);

    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "deriveWriteInputSchema",
          sourceSchema: "ItemWithReadOnly",
          targetSchema: "ItemWithReadOnlyInput",
          clearReadOnlyNestedFields: [["annotations", "missing/field"]],
          description: "Missing nested readOnly field",
        },
      ]),
    ).toThrow(/clearReadOnlyNestedFields target .* matched no nodes/);
  });

  it("preserves sensitive annotations through percent-encoded local $refs and fails on unresolved local $refs", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Percent Encoded Refs API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/secrets": {
          get: {
            operationId: "getSecret",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                headers: {
                  "X-Raw-Token": { $ref: "#/components/headers/Secret Header" },
                  "X-Encoded-Token": { $ref: "#/components/headers/Secret%20Header" },
                },
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Secret%20Envelope" },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        headers: {
          "Secret Header": {
            "x-sensitive": true,
            schema: { type: "string" },
          },
        },
        schemas: {
          "Secret Envelope": {
            type: "object",
            properties: {
              token: { type: "string", "x-sensitive": true },
            },
          },
        },
      },
    };

    const compiled = compileWithForge(
      doc,
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          secrets: {
            title: "Secrets",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
          },
        },
        operations: {
          "GET /accounts/{account_id}/secrets": {
            family: "Secrets",
            slice: "secrets",
            methodName: "getSecret",
            semantics: { access: "read", dataExposure: "metadata" },
            responseProjection: { omitFields: ["token"] },
          },
        },
      }),
      { forgePackageVersion: "0.4.0-test" },
    );

    const sensitive = compiled.operations["GET /accounts/{account_id}/secrets"]!.sensitiveFields;
    expect(sensitive).toContain("X-Raw-Token");
    expect(sensitive).toContain("X-Encoded-Token");
    expect(sensitive).toContain("token");

    const brokenRefDoc: RawOpenApiDocument = {
      ...doc,
      paths: {
        "/accounts/{account_id}/secrets": {
          get: {
            operationId: "getSecret",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                headers: {
                  "X-Missing": { $ref: "#/components/headers/Does%20Not%20Exist" },
                },
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { ok: { type: "boolean" } } },
                  },
                },
              },
            },
          },
        },
      },
    };

    expect(() =>
      compileWithForge(
        brokenRefDoc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: {
            secrets: {
              title: "Secrets",
              boundParams: ["account_id"],
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "GET /accounts/{account_id}/secrets": {
              family: "Secrets",
              slice: "secrets",
              methodName: "getSecret",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/Unresolved local OpenAPI \$ref "#\/components\/headers\/Does%20Not%20Exist"/);

    // Fail closed on external or circular OpenAPI $ref in headers during sensitive-field extraction
    const secretsPolicy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        secrets: {
          title: "Secrets",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
          dualScope: { scopeParam: "account_id", oauthScopes: ["secrets.read"] },
        },
      },
      operations: {
        "GET /accounts/{account_id}/secrets": {
          family: "Secrets",
          slice: "secrets",
          methodName: "getSecret",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });

    const externalHeaderRefDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "External Ref Header API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/secrets": {
          get: {
            operationId: "getSecret",
            "x-forge-group-name": "Secrets",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: {
              "200": {
                description: "ok",
                headers: { "X-Secret": { $ref: "external.json#/components/headers/Secret" } },
                content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } },
              },
            },
          },
        },
      },
    };
    expect(() =>
      compileWithForge(externalHeaderRefDoc, secretsPolicy, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/Unsupported external OpenAPI \$ref "external\.json#\/components\/headers\/Secret"/);

    const circularHeaderRefDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Circular Ref Header API", version: "1.0.0" },
      components: {
        headers: {
          LoopA: { $ref: "#/components/headers/LoopB" },
          LoopB: { $ref: "#/components/headers/LoopA" },
        },
      },
      paths: {
        "/accounts/{account_id}/secrets": {
          get: {
            operationId: "getSecret",
            "x-forge-group-name": "Secrets",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: {
              "200": {
                description: "ok",
                headers: { "X-Loop": { $ref: "#/components/headers/LoopA" } },
                content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } },
              },
            },
          },
        },
      },
    };
    expect(() =>
      compileWithForge(circularHeaderRefDoc, secretsPolicy, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/Circular OpenAPI \$ref "#\/components\/headers\/LoopA"/);
  });

  it("checks upstream x-fern-audiences before schemaTransforms so patches cannot widen the allowlist", () => {
    const internalDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Internal Audience API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/internal-items": {
          get: {
            operationId: "listInternalItems",
            "x-fern-audiences": ["internal"],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
      },
    };

    expect(() =>
      compileWithForge(
        internalDoc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          schemaTransforms: [
            {
              kind: "patchSchema",
              target: "$.paths['/accounts/{account_id}/internal-items'].get",
              description: "Attempt to widen upstream internal audience to sdk",
              update: {
                "x-fern-audiences": ["sdk"],
              },
            },
          ],
          slices: {
            items: {
              title: "Items",
              boundParams: ["account_id"],
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "GET /accounts/{account_id}/internal-items": {
              family: "Items",
              slice: "items",
              methodName: "listInternalItems",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        {
          forgePackageVersion: "0.4.0-test",
          allowedFernAudiences: ["sdk"],
        },
      ),
    ).toThrow(/disallowed x-fern-audiences/);
  });

  it("resolves components.pathItems $refs consistently across compileWithForge and scaffoldPolicyBlanks", () => {
    const pathItemDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "PathItems API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          $ref: "#/components/pathItems/Account%20Items",
        },
        "/accounts/{account_id}/internal-items": {
          $ref: "#/components/pathItems/InternalItems",
        },
      },
      components: {
        pathItems: {
          "Account Items": {
            get: {
              operationId: "listItems",
              "x-fern-audiences": ["sdk"],
              parameters: [
                { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              ],
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: {
                        type: "object",
                        properties: { id: { type: "string" } },
                      },
                    },
                  },
                },
              },
            },
          },
          InternalItems: {
            get: {
              operationId: "listInternalItems",
              "x-fern-audiences": ["internal"],
              parameters: [
                { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              ],
              responses: {
                "200": {
                  description: "ok",
                  content: { "application/json": { schema: { type: "object" } } },
                },
              },
            },
          },
        },
      },
    };

    const compiled = compileWithForge(
      pathItemDoc,
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          items: {
            title: "Items",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
          },
        },
        operations: {
          "GET /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
            methodName: "listItems",
            semantics: {
              access: "read",
              dataExposure: "metadata",
              responseCodecs: ["json"],
            },
          },
        },
      }),
      {
        forgePackageVersion: "0.4.0-test",
        allowedFernAudiences: ["sdk"],
      },
    );
    expect(compiled.operations["GET /accounts/{account_id}/items"]?.methodName).toBe("listItems");

    const blanks = scaffoldPolicyBlanks(pathItemDoc, ["GET /accounts/{account_id}/items"], undefined, {
      allowedFernAudiences: ["sdk"],
    });
    expect(blanks).toHaveLength(1);
    expect(blanks[0]?.key).toBe("GET /accounts/{account_id}/items");

    expect(() =>
      compileWithForge(
        pathItemDoc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: {
            items: {
              title: "Items",
              boundParams: ["account_id"],
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "GET /accounts/{account_id}/internal-items": {
              family: "Items",
              slice: "items",
              methodName: "listInternalItems",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        {
          forgePackageVersion: "0.4.0-test",
          allowedFernAudiences: ["sdk"],
        },
      ),
    ).toThrow(/disallowed x-fern-audiences/);
  });

  it("rejects malformed x-fern-audiences values when allowedFernAudiences is active while allowing absent annotations", () => {
    const buildAudienceDoc = (audiences: unknown): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "Malformed Audience API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            ...(audiences !== undefined ? { "x-fern-audiences": audiences } : {}),
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });

    // Absent x-fern-audiences remains unrestricted.
    expect(
      compileWithForge(buildAudienceDoc(undefined), policy, {
        forgePackageVersion: "0.4.0-test",
        allowedFernAudiences: ["sdk"],
      }).operations["GET /accounts/{account_id}/items"]?.methodName,
    ).toBe("listItems");

    // Non-array, null, empty array, blank string, or mixed non-string arrays fail closed.
    for (const malformed of ["internal", "sdk", null, {}, [], [""], ["sdk", 123]]) {
      expect(() =>
        compileWithForge(buildAudienceDoc(malformed), policy, {
          forgePackageVersion: "0.4.0-test",
          allowedFernAudiences: ["sdk"],
        }),
      ).toThrow(/disallowed x-fern-audiences/);
    }
  });

  it("detects schema-name collisions against existing boolean schemas in components.schemas", () => {
    const boolSchemaDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Boolean Schema API", version: "1.0.0" },
      components: {
        schemas: {
          DenyAll: false,
          AllowAll: true,
          SourceItem: {
            type: "object",
            properties: {
              id: { type: "string", readOnly: true },
              name: { type: "string" },
            },
          },
        },
      },
      paths: {},
    };

    expect(() =>
      compileSchemaTransformsToOverlay(boolSchemaDoc, [
        {
          kind: "defineSchema",
          name: "DenyAll",
          description: "Attempt to overwrite boolean schema false",
          schema: { type: "object", properties: { ok: { type: "boolean" } } },
        },
      ]),
    ).toThrow(/cannot define "DenyAll" because it already exists in components\.schemas/);

    expect(() =>
      compileSchemaTransformsToOverlay(boolSchemaDoc, [
        {
          kind: "deriveWriteInputSchema",
          sourceSchema: "SourceItem",
          targetSchema: "AllowAll",
          description: "Attempt to overwrite boolean schema true",
        },
      ]),
    ).toThrow(/cannot define "AllowAll" because it already exists in components\.schemas/);

    // Removing the boolean schema first allows defining a replacement schema with that name.
    const overlay = compileSchemaTransformsToOverlay(boolSchemaDoc, [
      {
        kind: "patchSchema",
        target: "$.components.schemas.DenyAll",
        description: "Remove existing boolean schema before redefining",
        remove: true,
      },
      {
        kind: "defineSchema",
        name: "DenyAll",
        description: "Define replacement object schema",
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
      },
    ]);
    expect(overlay.actions).toHaveLength(2);
  });

  it("fails closed in rewriteDiscriminatedUnion when discriminator omits explicit mapping", () => {
    const implicitUnionDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Implicit Discriminator API", version: "1.0.0" },
      paths: {},
      components: {
        schemas: {
          Foo: { type: "object", properties: { type: { type: "string" } } },
          FooInput: { type: "object", properties: { type: { type: "string" } } },
          ImplicitUnion: {
            oneOf: [{ $ref: "#/components/schemas/Foo" }],
            discriminator: { propertyName: "type" },
          },
        },
      },
    };
    expect(() =>
      compileSchemaTransformsToOverlay(implicitUnionDoc, [
        {
          kind: "rewriteDiscriminatedUnion",
          sourceSchema: "ImplicitUnion",
          targetSchema: "ImplicitUnionInput",
          replaceVariants: { Foo: "FooInput" },
          description: "Fail closed without explicit mapping",
        },
      ]),
    ).toThrow(/requires an explicit discriminator\.mapping/);
  });

  it("checks confirmation across all Forge aliases in scaffoldPolicyBlanks", () => {
    const aliasedConfirmDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Aliased Confirm GET API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/audit-export": {
          get: {
            operationId: "getAuditExport",
            "x-forge-group-name": "audit",
            "x-forge-method-name": "get",
            "x-forge-aliases": [
              {
                "x-forge-group-name": "audit.legacy",
                "x-forge-method-name": "export",
                "x-forge-require-confirmation": "Confirm audit export",
              },
            ],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const blanks = scaffoldPolicyBlanks(aliasedConfirmDoc, [
      "GET /accounts/{account_id}/audit-export",
    ]);
    expect(blanks).toHaveLength(1);
    const blank = blanks[0]!;
    expect(blank.requiresConfirmation).toBe(true);
    expect((blank.policy["semantics"] as { access?: string }).access).toBe("write");
    expect(blank.policy).toHaveProperty("actionKind");
    expect(blank.policy).toHaveProperty("delivery", "await-decision");
    expect(blank.policy).toHaveProperty("risk");
    expect(blank.policy).toHaveProperty("autoApprovable", false);
  });

  it("rejects wildcard overlay updates when any matched node is a primitive", () => {
    const mixedSchemaDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Mixed Schemas API", version: "1.0.0" },
      components: {
        schemas: {
          ObjSchema: { type: "object", properties: { id: { type: "string" } } },
          BoolSchema: false,
        },
      },
      paths: {},
    };

    expect(() =>
      compileSchemaTransformsToOverlay(mixedSchemaDoc, [
        {
          kind: "patchSchema",
          target: "$.components.schemas.*",
          update: { description: "Added" },
          description: "Attempt wildcard update across object and boolean schemas",
        },
      ]),
    ).toThrow(/matched a primitive value \(boolean\)/);
  });

  it("normalizes scaffolded dotted operationIds with Forge and rejects invalid methodNames", () => {
    const dottedOpDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Dotted Op API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/workers/previews": {
          get: {
            operationId: "workers.previews.list",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/numeric": {
          get: {
            operationId: "123",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const blanks = scaffoldPolicyBlanks(dottedOpDoc, [
      "GET /accounts/{account_id}/workers/previews",
      "GET /accounts/{account_id}/numeric",
    ]);
    expect(blanks).toHaveLength(2);
    expect(blanks[0]?.policy["methodName"]).toBe("list");
    expect(blanks[1]?.policy["methodName"]).toBe(POLICY_TODO);

    expect(() =>
      compileWithForge(
        dottedOpDoc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: {
            previews: {
              title: "Previews",
              boundParams: ["account_id"],
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "GET /accounts/{account_id}/workers/previews": {
              family: "Workers",
              slice: "previews",
              methodName: "workers.previews.list",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/invalid methodName "workers\.previews\.list"/);
  });

  it("rejects array getters without invoking them in assertPurePolicyData", () => {
    const getterInvocations: string[] = [];
    const evilScopes: string[] = [];
    Object.defineProperty(evilScopes, 0, {
      enumerable: true,
      get() {
        getterInvocations.push("index-0");
        return "items:read";
      },
    });
    evilScopes.length = 1;

    const nonEnumGetterArr: string[] = ["ok"];
    Object.defineProperty(nonEnumGetterArr, "extra", {
      enumerable: false,
      get() {
        getterInvocations.push("extra");
        return "sneaky";
      },
    });

    const nonEnumGetterObj: Record<string, unknown> = { ok: true };
    Object.defineProperty(nonEnumGetterObj, "hidden", {
      enumerable: false,
      get() {
        getterInvocations.push("hidden");
        return "sneaky";
      },
    });

    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Pure Policy API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: {
            items: {
              title: "Items",
              boundParams: ["account_id"],
              dualScope: { scopeParam: "account_id", oauthScopes: evilScopes },
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "GET /accounts/{account_id}/items": {
              family: "Items",
              slice: "items",
              methodName: "listItems",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/accessor property at policy\.slices\.items\.dualScope\.oauthScopes\[0\]/);

    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: {
            items: {
              title: "Items",
              boundParams: nonEnumGetterArr,
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "GET /accounts/{account_id}/items": {
              family: "Items",
              slice: "items",
              methodName: "listItems",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/accessor property at policy\.slices\.items\.boundParams\[extra\]/);

    expect(() =>
      compileWithForge(
        doc,
        nonEnumGetterObj as unknown as ReturnType<typeof defineGatekeeperPolicy>,
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/accessor property at policy\.hidden/);

    expect(getterInvocations).toEqual([]);
  });

  it("requires quirks.readOnlyPostReason for POST reads, rejects non-GET/POST reads, and fails closed at runtime", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Read Method Guard API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/scripts/{script_name}/subdomain": {
          post: {
            operationId: "setSubdomain",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "script_name", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
          delete: {
            operationId: "deleteSubdomain",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "script_name", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/telemetry/keys": {
          post: {
            operationId: "listTelemetryKeys",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const slices = {
      items: {
        title: "Items",
        boundParams: ["account_id"],
        observerStrategy: "account-probe" as const,
      },
    };

    // Misclassifying a mutating POST (like setSubdomain) as access="read" without opt-in fails closed.
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices,
          operations: {
            "POST /accounts/{account_id}/scripts/{script_name}/subdomain": {
              family: "Items",
              slice: "items",
              methodName: "setSubdomain",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/uses HTTP POST and cannot be classified as access="read" without a non-empty quirks\.readOnlyPostReason/);

    // Whitespace-only readOnlyPostReason is rejected.
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices,
          operations: {
            "POST /accounts/{account_id}/telemetry/keys": {
              family: "Items",
              slice: "items",
              methodName: "listTelemetryKeys",
              semantics: { access: "read", dataExposure: "metadata" },
              quirks: { readOnlyPostReason: "   " },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/declares an empty quirks\.readOnlyPostReason/);

    // Non-GET/POST methods (e.g. DELETE) can never be classified as access="read".
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices,
          operations: {
            "DELETE /accounts/{account_id}/scripts/{script_name}/subdomain": {
              family: "Items",
              slice: "items",
              methodName: "deleteSubdomain",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/uses HTTP DELETE and cannot be classified as access="read"/);

    // readOnlyPostReason is rejected on GET and on POST writes.
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices,
          operations: {
            "GET /accounts/{account_id}/items": {
              family: "Items",
              slice: "items",
              methodName: "listItems",
              semantics: { access: "read", dataExposure: "metadata" },
              quirks: { readOnlyPostReason: "Unnecessary on GET" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/only valid on POST operations classified as access="read"/);

    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices,
          operations: {
            "POST /accounts/{account_id}/scripts/{script_name}/subdomain": {
              family: "Items",
              slice: "items",
          methodName: "setSubdomain",
          semantics: { access: "write", dataExposure: "public" },
          actionKind: { tag: "items.subdomain", label: "Set subdomain" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: true,
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          quirks: { readOnlyPostReason: "Invalid on write op" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/only valid on POST operations classified as access="read"/);

    // Documented read-only POST compiles and resolves as read at runtime.
    const compiled = compileWithForge(
      doc,
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices,
        operations: {
          "POST /accounts/{account_id}/telemetry/keys": {
            family: "Items",
            slice: "items",
            methodName: "listTelemetryKeys",
            semantics: { access: "read", dataExposure: "metadata" },
            quirks: { readOnlyPostReason: "Structured query POST that never mutates state." },
          },
        },
      }),
      { forgePackageVersion: "0.4.0-test" },
    );
    const compiledReadPost = compiled.operations["POST /accounts/{account_id}/telemetry/keys"]!;
    expect(compiledReadPost.quirks?.readOnlyPostReason).toBe(
      "Structured query POST that never mutates state.",
    );
    const allowedRead = evaluateOperationPolicy(compiled.actions, compiledReadPost, {});
    expect(allowedRead.effectiveAccess).toBe("read");
    expect(allowedRead.autoApprovable).toBe(true);

    // Runtime defense-in-depth: hand-crafted POST/DELETE read ops without readOnlyPostReason fail closed.
    const unoptedPostRead: CompiledOperationMetadata = {
      ...compiledReadPost,
      key: "POST /accounts/{account_id}/scripts/{script_name}/subdomain",
      path: "/accounts/{account_id}/scripts/{script_name}/subdomain",
      methodName: "setSubdomain",
      quirks: undefined,
    };
    const deniedPostRead = evaluateOperationPolicy({}, unoptedPostRead, {});
    expect(deniedPostRead.effectiveAccess).toBe("write");
    expect(deniedPostRead.autoApprovable).toBe(false);
    expect(deniedPostRead.delivery).toBe("await-decision");
    expect(deniedPostRead.escalationReason).toMatch(/uses HTTP POST without quirks\.readOnlyPostReason/);

    const deniedDeleteRead: CompiledOperationMetadata = {
      ...unoptedPostRead,
      key: "DELETE /accounts/{account_id}/scripts/{script_name}/subdomain",
      httpMethod: "DELETE",
      quirks: { readOnlyPostReason: "Cannot override DELETE" },
    };
    const deniedDeleteVerdict = evaluateOperationPolicy({}, deniedDeleteRead, {});
    expect(deniedDeleteVerdict.effectiveAccess).toBe("write");
    expect(deniedDeleteVerdict.autoApprovable).toBe(false);
    expect(deniedDeleteVerdict.delivery).toBe("await-decision");
    expect(deniedDeleteVerdict.escalationReason).toMatch(/uses HTTP DELETE/);
  });

  it("enforces HTTP method guard on dynamic operations at compile time and runtime", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Dynamic Method Guard API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/telemetry/query": {
          post: {
            operationId: "queryTelemetry",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
          delete: {
            operationId: "deleteTelemetry",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
          put: {
            operationId: "replaceTelemetry",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
          patch: {
            operationId: "patchTelemetry",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/items": {
          get: {
            operationId: "getItems",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const slices = {
      items: {
        title: "Items",
        boundParams: ["account_id"],
        observerStrategy: "account-probe" as const,
      },
    };
    const writeMeta = {
      family: "Items",
      slice: "items",
          semantics: { access: "dynamic" as const, dataExposure: "metadata" as const },
          actionKind: { tag: "items.mutate", label: "Mutate item" },
          delivery: "await-decision" as const,
          risk: {
            effect: "modify" as const,
            reversibility: "manual" as const,
            blastRadius: "item" as const,
            costImpact: "none" as const,
            permissionChange: false,
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
    };

    // Dynamic POST without readOnlyPostReason is rejected at compile time.
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices,
          operations: {
            "POST /accounts/{account_id}/telemetry/query": {
              ...writeMeta,
              methodName: "queryTelemetry",
              quirks: { dynamicEvaluator: "evalTelemetry" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(
      /uses HTTP POST and cannot be classified as access="dynamic" without a non-empty quirks\.readOnlyPostReason/,
    );

    // Dynamic DELETE, PUT, and PATCH are always rejected at compile time.
    for (const [opKey, methodName, verb] of [
      ["DELETE /accounts/{account_id}/telemetry/query", "deleteTelemetry", "DELETE"],
      ["PUT /accounts/{account_id}/telemetry/query", "replaceTelemetry", "PUT"],
      ["PATCH /accounts/{account_id}/telemetry/query", "patchTelemetry", "PATCH"],
    ] as const) {
      expect(() =>
        compileWithForge(
          doc,
          defineGatekeeperPolicy({
            overlay: "1.0.0",
            slices,
            operations: {
              [opKey]: {
                ...writeMeta,
                methodName,
                quirks: { dynamicEvaluator: "evalTelemetry" },
              },
            },
          }),
          { forgePackageVersion: "0.4.0-test" },
        ),
      ).toThrow(new RegExp(`uses HTTP ${verb} and cannot be classified as access="dynamic"`));
    }

    // Dynamic POST with non-empty readOnlyPostReason compiles and allows read verdict at runtime.
    const compiled = compileWithForge(
      doc,
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices,
        operations: {
          "POST /accounts/{account_id}/telemetry/query": {
            ...writeMeta,
            methodName: "queryTelemetry",
            quirks: {
              dynamicEvaluator: "evalTelemetry",
              readOnlyPostReason: "Dry-run telemetry query never persists state.",
            },
          },
          "GET /accounts/{account_id}/items": {
            ...writeMeta,
            actionKind: { tag: "items.getDynamic", label: "Get items dynamic" },
            methodName: "getItems",
            quirks: { dynamicEvaluator: "evalGet" },
          },
        },
      }),
      { forgePackageVersion: "0.4.0-test" },
    );

    const postOp = compiled.operations["POST /accounts/{account_id}/telemetry/query"]!;
    const allowedPostRead = evaluateOperationPolicy(compiled.actions, postOp, {}, {
      evalTelemetry: () => ({ resolvedAccess: "read", reason: "dry: true" }),
    });
    expect(allowedPostRead.effectiveAccess).toBe("read");
    expect(allowedPostRead.autoApprovable).toBe(true);

    // Runtime defense-in-depth: hand-crafted dynamic DELETE/PUT/PATCH or POST without readOnlyPostReason fail closed.
    const unoptedPostOp: CompiledOperationMetadata = {
      ...postOp,
      quirks: { dynamicEvaluator: "evalTelemetry" },
    };
    const deniedPostRead = evaluateOperationPolicy(compiled.actions, unoptedPostOp, {}, {
      evalTelemetry: () => ({ resolvedAccess: "read", reason: "mistaken read verdict" }),
    });
    expect(deniedPostRead.effectiveAccess).toBe("write");
    expect(deniedPostRead.autoApprovable).toBe(false);
    expect(deniedPostRead.delivery).toBe("await-decision");
    expect(deniedPostRead.escalationReason).toMatch(/uses HTTP POST without quirks\.readOnlyPostReason/);

    for (const verb of ["DELETE", "PUT", "PATCH"] as const) {
      const mutatingOp: CompiledOperationMetadata = {
        ...postOp,
        key: `${verb} /accounts/{account_id}/telemetry/query`,
        httpMethod: verb,
        quirks: {
          dynamicEvaluator: "evalTelemetry",
          readOnlyPostReason: "Cannot override non-POST mutating verb",
        },
      };
      const deniedVerbRead = evaluateOperationPolicy(compiled.actions, mutatingOp, {}, {
        evalTelemetry: () => ({ resolvedAccess: "read", reason: "mistaken read verdict" }),
      });
      expect(deniedVerbRead.effectiveAccess).toBe("write");
      expect(deniedVerbRead.autoApprovable).toBe(false);
      expect(deniedVerbRead.delivery).toBe("await-decision");
      expect(deniedVerbRead.escalationReason).toMatch(new RegExp(`uses HTTP ${verb}`));
    }
  });

  it("enforces allowedFernAudiences on Forge aliases while preserving confirmation across aliases", () => {
    const aliasDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Alias Audience API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/internal-alias": {
          get: {
            operationId: "CanonicalInternalAlias",
            "x-fern-audiences": ["sdk"],
            "x-forge-group-name": "Widgets",
            "x-forge-aliases": [
              {
                "x-forge-group-name": "Internal",
                "x-forge-method-name": "internalWidget",
                "x-fern-audiences": ["internal"],
              },
            ],
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/mixed-aliases": {
          post: {
            operationId: "CanonicalMixedAlias",
            "x-fern-audiences": ["sdk"],
            "x-forge-group-name": "Widgets",
            "x-forge-aliases": [
              {
                "x-forge-group-name": "Internal",
                "x-forge-method-name": "internalMixedWidget",
                "x-fern-audiences": ["internal"],
                "x-forge-require-confirmation": "confirm internal",
              },
              {
                "x-forge-group-name": "Public",
                "x-forge-method-name": "publicWidget",
                "x-fern-audiences": ["sdk"],
              },
            ],
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const slices = {
      items: {
        title: "Items",
        boundParams: ["account_id"],
        observerStrategy: "account-probe" as const,
      },
    };

    // Op marked sdk whose only alias is internal must fail in both compileWithForge and scaffoldPolicyBlanks.
    const internalOnlyPolicy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices,
      operations: {
        "GET /accounts/{account_id}/internal-alias": {
          family: "Items",
          slice: "items",
          methodName: "getWidget",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });
    expect(() =>
      compileWithForge(aliasDoc, internalOnlyPolicy, {
        forgePackageVersion: "0.4.0-test",
        allowedFernAudiences: ["sdk"],
      }),
    ).toThrow(/disallowed x-fern-audiences across all x-forge-aliases/);
    expect(() =>
      scaffoldPolicyBlanks(aliasDoc, ["GET /accounts/{account_id}/internal-alias"], undefined, {
        allowedFernAudiences: ["sdk"],
      }),
    ).toThrow(/disallowed x-fern-audiences across all x-forge-aliases/);

    // Mixed aliases: selects the allowed sdk alias while preserving confirmation from the internal alias.
    const mixedPolicy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices,
      operations: {
        "POST /accounts/{account_id}/mixed-aliases": {
          family: "Items",
          slice: "items",
          methodName: "mutateWidget",
          actionKind: { tag: "items.mutate", label: "Mutate item" },
          delivery: "await-decision",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          semantics: { access: "write", dataExposure: "metadata" },
        },
      },
    });
    const compiled = compileWithForge(aliasDoc, mixedPolicy, {
      forgePackageVersion: "0.4.0-test",
      allowedFernAudiences: ["sdk"],
    });
    const compiledOp = compiled.operations["POST /accounts/{account_id}/mixed-aliases"]!;
    expect(compiledOp.forgeMethod).toBe("publicWidget");
    expect(compiledOp.forgeGroup).toBe("public");
    expect(compiledOp.confirmation).toBe("confirm internal");

    const blanks = scaffoldPolicyBlanks(
      aliasDoc,
      ["POST /accounts/{account_id}/mixed-aliases"],
      undefined,
      { allowedFernAudiences: ["sdk"] },
    );
    expect(blanks).toHaveLength(1);
    expect(blanks[0]?.policy["methodName"]).toBe("publicWidget");
    expect(blanks[0]?.requiresConfirmation).toBe(true);
  });

  it("includes required and optional header parameters in rendered dtsSignature", () => {
    const headersDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Headers API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{id}": {
          put: {
            operationId: "UpdateItem",
            "x-forge-group-name": "Items",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "id", in: "path", required: true, schema: { type: "string" } },
              { name: "If-Match", in: "header", required: true, schema: { type: "string" } },
              { name: "X-Mode", in: "header", required: false, schema: { type: "string", enum: ["fast", "safe"] } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", properties: { name: { type: "string" } } },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
          get: {
            operationId: "GetItem",
            "x-forge-group-name": "Items",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "id", in: "path", required: true, schema: { type: "string" } },
              { name: "If-None-Match", in: "header", required: false, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "PUT /accounts/{account_id}/items/{id}": {
          family: "Items",
          slice: "items",
          methodName: "updateItem",
          actionKind: { tag: "items.update", label: "Update item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          semantics: { access: "write", dataExposure: "metadata" },
        },
        "GET /accounts/{account_id}/items/{id}": {
          family: "Items",
          slice: "items",
          methodName: "getItem",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });
    const compiled = compileWithForge(headersDoc, policy, {
      forgePackageVersion: "0.4.0-test",
    });
    expect(compiled.operations["PUT /accounts/{account_id}/items/{id}"]?.dtsSignature).toBe(
      'updateItem(params: { pathParams: { id: string }; headers: { "If-Match": string; "X-Mode"?: "fast" | "safe" }; body: Record<string, unknown> }): Promise<unknown>',
    );
    expect(compiled.operations["GET /accounts/{account_id}/items/{id}"]?.dtsSignature).toBe(
      'getItem(params: { pathParams: { id: string }; headers?: { "If-None-Match"?: string } }): Promise<unknown>',
    );
  });

  it("resolves retargetRef targets against schemas added or removed by earlier patchSchema operations", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Retarget After Patch API", version: "1.0.0" },
      components: {
        schemas: {
          A: { type: "object", properties: { name: { type: "string" } } },
        },
      },
      paths: {
        "/items": {
          post: {
            operationId: "CreateItem",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/A" },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const transformed = applySchemaTransformsToOpenApiDocument(doc, [
      {
        kind: "patchSchema",
        target: "$.components.schemas",
        update: { B: { type: "object", properties: { id: { type: "string" } } } },
        description: "Add schema B via patchSchema",
      },
      {
        kind: "retargetRef",
        target: "$.paths['/items'].post.requestBody.content['application/json'].schema",
        schemaName: "B",
        description: "Retarget requestBody schema to newly patched B",
      },
    ]);
    const transformedPaths = transformed.paths as Record<string, Record<string, Record<string, Record<string, Record<string, Record<string, unknown>>>>>>;
    expect(
      transformedPaths["/items"]?.["post"]?.["requestBody"]?.["content"]?.["application/json"]?.["schema"],
    ).toEqual({ $ref: "#/components/schemas/B" });

    // Removing a schema via patchSchema must cause a subsequent retargetRef to fail closed.
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        {
          kind: "patchSchema",
          target: "$.components.schemas.A",
          remove: true,
          description: "Remove schema A",
        },
        {
          kind: "retargetRef",
          target: "$.paths['/items'].post.requestBody.content['application/json'].schema",
          schemaName: "A",
          description: "Attempt retarget to removed schema A",
        },
      ]),
    ).toThrow(/unknown schema "A"/);
  });

  it("enforces schemaTransforms x-forge-oauth-scopes patched on aliased canonical operations", () => {
    const aliasedDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Aliased OAuth Patch API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            "x-forge-group-name": "items",
            "x-forge-aliases": [
              {
                "x-forge-group-name": "items.alias",
                "x-forge-method-name": "list",
              },
            ],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const makePolicy = (oauthScopes: readonly string[], patchedScopes: readonly string[]) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        schemaTransforms: [
          {
            kind: "patchSchema",
            target: "$.paths['/accounts/{account_id}/items'].get",
            description: "Add missing OAuth scope requirement on aliased canonical operation",
            update: { "x-forge-oauth-scopes": patchedScopes },
          },
        ],
        slices: {
          items: {
            title: "Items",
            boundParams: ["account_id"],
            dualScope: { scopeParam: "account_id", oauthScopes: [...oauthScopes] },
            observerStrategy: "account-probe",
          },
        },
        operations: {
          "GET /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
            methodName: "listItems",
            semantics: { access: "read", dataExposure: "metadata" },
          },
        },
      });

    // Slice lacking the patched canonical scope must fail closed even though Forge aliases don't inherit it.
    expect(() =>
      compileWithForge(aliasedDoc, makePolicy(["items:read"], ["items:telemetry"]), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/cannot be satisfied.*items:telemetry/);

    // Empty patched canonical scope list on an aliased endpoint must also fail closed.
    expect(() =>
      compileWithForge(aliasedDoc, makePolicy(["items:read"], []), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/empty x-forge-oauth-scopes list on transformed canonical operation/);

    // Slice granting the patched canonical scope compiles cleanly.
    expect(() =>
      compileWithForge(aliasedDoc, makePolicy(["items:telemetry"], ["items:telemetry"]), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).not.toThrow();
  });

  it("enforces x-forge-hidden, x-forge-require-confirmation, and deprecated introduced by schemaTransforms on aliased operations", () => {
    const aliasedDoc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Transformed Metadata Alias API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "ListItems",
            "x-forge-group-name": "Items",
            "x-forge-aliases": [
              { "x-forge-group-name": "ItemsAlias", "x-forge-method-name": "listItemsAlias" },
            ],
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    // Marking the canonical operation hidden via patchSchema must fail closed even though aliases do not inherit x-forge-hidden.
    expect(() =>
      compileWithForge(
        aliasedDoc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          schemaTransforms: [
            {
              kind: "patchSchema",
              target: "$.paths['/accounts/{account_id}/items'].get",
              description: "Hide canonical operation",
              update: { "x-forge-hidden": true },
            },
          ],
          slices: {
            items: { title: "Items", boundParams: ["account_id"], observerStrategy: "account-probe" },
          },
          operations: {
            "GET /accounts/{account_id}/items": {
              family: "Items",
              slice: "items",
              methodName: "listItems",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/marked x-forge-hidden=true.*allowHidden=true/);

    // Allowing hidden + patching confirmation/deprecated on the canonical operation preserves both flags in compiled metadata.
    expect(() =>
      compileWithForge(
        aliasedDoc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          schemaTransforms: [
            {
              kind: "patchSchema",
              target: "$.paths['/accounts/{account_id}/items'].get",
              description: "Require confirmation on canonical operation",
              update: { "x-forge-require-confirmation": "Confirm read" },
            },
          ],
          slices: {
            items: { title: "Items", boundParams: ["account_id"], observerStrategy: "account-probe" },
          },
          operations: {
            "GET /accounts/{account_id}/items": {
              family: "Items",
              slice: "items",
              methodName: "listItems",
              semantics: { access: "read", dataExposure: "metadata" },
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/upstream x-forge-require-confirmation and cannot be classified as access="read"/);

    const compiled = compileWithForge(
      aliasedDoc,
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        schemaTransforms: [
          {
            kind: "patchSchema",
            target: "$.paths['/accounts/{account_id}/items'].get",
            description: "Mark canonical operation hidden and deprecated",
            update: { "x-forge-hidden": true, deprecated: true, "x-forge-availability": "beta" },
          },
        ],
        slices: {
          items: { title: "Items", boundParams: ["account_id"], observerStrategy: "account-probe" },
        },
        operations: {
          "GET /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
            methodName: "listItems",
            quirks: { allowHidden: true },
            semantics: { access: "read", dataExposure: "metadata" },
          },
        },
      }),
      { forgePackageVersion: "0.4.0-test" },
    );
    const op = compiled.operations["GET /accounts/{account_id}/items"];
    expect(op?.hidden).toBe(true);
    expect(op?.deprecated).toBe(true);
    expect(op?.availability).toBe("beta");
  });

  it("keeps pathParams, query, headers, and body in separate dtsSignature namespaces when parameter names collide", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Namespace Collision API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items/{headers}": {
          post: {
            operationId: "CreateItem",
            "x-forge-group-name": "Items",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "headers", in: "path", required: true, schema: { type: "string" } },
              { name: "body", in: "query", required: true, schema: { type: "string" } },
              { name: "X-Custom", in: "header", required: false, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { name: { type: "string" } },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        items: { title: "Items", boundParams: ["account_id"], observerStrategy: "account-probe" },
      },
      operations: {
        "POST /accounts/{account_id}/items/{headers}": {
          family: "Items",
          slice: "items",
          methodName: "createItem",
          actionKind: { tag: "items.create", label: "Create item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
          },
          autoApprovable: true,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          semantics: { access: "write", dataExposure: "none", requestCodec: "json" },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0-test" });
    expect(compiled.operations["POST /accounts/{account_id}/items/{headers}"]?.dtsSignature).toBe(
      'createItem(params: { pathParams: { headers: string }; query: { body: string }; headers?: { "X-Custom"?: string }; body: Record<string, unknown> }): Promise<unknown>',
    );
  });

  it("canonicalizes URL template literal segments consistently across build, match, URLPattern, and compile-time validation", () => {
    const spaceLifecycle = {
      urlOrigin: "https://dash.example.com",
      urlTemplate: "/my items/{accountId}/café",
      urlParams: [{ name: "accountId", pattern: "[a-f0-9]{32}" }],
      baselineOAuthScopes: ["items:read"],
      creatable: false,
    };
    const builtUrl = buildResourceUrlFromSpec(spaceLifecycle, {
      accountId: "0123456789abcdef0123456789abcdef",
    });
    expect(builtUrl).toBe(
      "https://dash.example.com/my%20items/0123456789abcdef0123456789abcdef/caf%C3%A9",
    );
    expect(parseResourceUrlFromSpec(spaceLifecycle, builtUrl)).toEqual({
      accountId: "0123456789abcdef0123456789abcdef",
    });
    expect(
      parseResourceUrlFromSpec(
        spaceLifecycle,
        "https://dash.example.com/my items/0123456789abcdef0123456789abcdef/café",
      ),
    ).toEqual({
      accountId: "0123456789abcdef0123456789abcdef",
    });
    const derivedPattern = resolveLifecycleUrlPattern(spaceLifecycle);
    expect(derivedPattern).toBe("https://dash.example.com/my%20items/:accountId/caf%C3%A9");
    expect(matchesResourceUrlPattern(derivedPattern, builtUrl)).toBe(true);

    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Template Canonicalization API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "ListItems",
            "x-forge-group-name": "Items",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const buildPolicy = (urlTemplate: string) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          items: {
            title: "Items",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
            lifecycle: { ...spaceLifecycle, urlTemplate },
          },
        },
        operations: {
          "GET /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
            methodName: "listItems",
            semantics: { access: "read", dataExposure: "metadata" },
          },
        },
      });

    const compiledSpace = compileWithForge(doc, buildPolicy("/my items/{accountId}"), {
      forgePackageVersion: "0.4.0-test",
    });
    const compiledSpaceLifecycle = compiledSpace.slices.items?.lifecycle;
    expect(compiledSpaceLifecycle).toBeDefined();
    expect(resolveLifecycleUrlPattern(compiledSpaceLifecycle!)).toBe(
      "https://dash.example.com/my%20items/:accountId",
    );
    expect(() =>
      renderUrlTemplate("/%2e/{accountId}", spaceLifecycle.urlParams, {
        accountId: "0123456789abcdef0123456789abcdef",
      }),
    ).toThrow(/must not collapse or dot-normalize/);
    expect(() =>
      compileWithForge(doc, buildPolicy("/%2e/{accountId}"), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/must not contain dot path segment/);
    expect(() =>
      compileWithForge(doc, buildPolicy("/a\tb/{accountId}"), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/invalid literal segment/);
  });

  it("rejects subresourceFragments referencing unbound params or invalid fragment names", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Subresource Fragment Validation API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/workers/{worker_id}": {
          get: {
            operationId: "GetWorker",
            "x-forge-group-name": "Workers",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "worker_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const buildPolicy = (
      subresourceFragments: Array<{ name: string; param: string }>,
    ) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          workers: {
            title: "Workers",
            boundParams: ["account_id", "worker_id"],
            subresourceFragments,
            observerStrategy: "per-resource-probe",
          },
        },
        operations: {
          "GET /accounts/{account_id}/workers/{worker_id}": {
            family: "Workers",
            slice: "workers",
            methodName: "getWorker",
            semantics: { access: "read", dataExposure: "metadata" },
          },
        },
      });

    expect(() =>
      compileWithForge(
        doc,
        buildPolicy([
          { name: "account", param: "account_id" },
          { name: "worker", param: "worker_id" },
        ]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).not.toThrow();
    expect(() =>
      compileWithForge(
        doc,
        buildPolicy([
          { name: "account", param: "account_id" },
          { name: "worker", param: "worker_identifier" },
        ]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/references param "worker_identifier" which must be declared in boundParams/);
    expect(() =>
      compileWithForge(
        doc,
        buildPolicy([
          { name: "account", param: "account_id" },
          { name: "account", param: "worker_id" },
        ]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/duplicate fragment name "account"/);
    expect(() =>
      compileWithForge(doc, buildPolicy([{ name: " account", param: "account_id" }]), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/empty or padded fragment name/);
    expect(() =>
      compileWithForge(doc, buildPolicy([{ name: "account", param: " account_id" }]), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/empty or padded parameter name/);
  });

  it("preserves literal __proto__ JSON keys as own properties during patchSchema and sensitive-field propagation", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Proto Key Patch", version: "1.0.0" },
      components: {
        schemas: {
          ItemPayload: {
            type: "object",
            properties: {
              name: { type: "string" },
            },
          },
        },
      },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "CreateItem",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/ItemPayload" },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const protoUpdate = JSON.parse(
      '{"__proto__":{"type":"string","x-sensitive":true}}',
    ) as Record<string, unknown>;
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      schemaTransforms: [
        {
          kind: "patchSchema",
          target: "$.components.schemas.ItemPayload.properties",
          update: protoUpdate,
          description: "Add literal __proto__ property with x-sensitive annotation",
        },
      ],
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "await-decision",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });

    const transformed = applySchemaTransformsToOpenApiDocument(doc, policy.schemaTransforms!);
    const props = (
      (transformed.components as Record<string, unknown>)["schemas"] as Record<
        string,
        Record<string, unknown>
      >
    )["ItemPayload"]!["properties"] as Record<string, unknown>;
    expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
    expect(Object.hasOwn(props, "__proto__")).toBe(true);
    expect(props["__proto__"]).toEqual({ type: "string", "x-sensitive": true });

    // `__proto__` is never a valid redaction path, so the operation must not compile.
    expect(() => compileWithForge(doc, policy, { forgePackageVersion: "0.4.0-test" })).toThrow(
      /sensitive request fields \[__proto__\]/,
    );
  });

  it("applies policy schemaTransforms in scaffoldPolicyBlanks while preserving upstream audience, confirmation, and sensitivity checks", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Scaffold With Transforms", version: "1.0.0" },
      components: {
        schemas: {
          BasePayload: {
            type: "object",
            properties: {
              upstream_secret: { type: "string", "x-sensitive": true },
              label: { type: "string" },
            },
          },
        },
      },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "CreateItem",
            "x-forge-require-confirmation": "Confirm create",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/BasePayload" },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
          get: {
            operationId: "ListItems",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/internal-only": {
          get: {
            operationId: "GetInternalOnly",
            "x-fern-audiences": ["internal"],
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const existingPolicy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      sensitiveSchemas: ["InjectedSecretBag"],
      schemaTransforms: [
        {
          kind: "defineSchema",
          name: "InjectedSecretBag",
          schema: {
            type: "object",
            properties: {
              token: { type: "string" },
            },
          },
          description: "Define injected sensitive schema",
        },
        {
          kind: "patchSchema",
          target: "$.components.schemas.BasePayload.properties",
          update: {
            injected: { $ref: "#/components/schemas/InjectedSecretBag" },
          },
          description: "Attach injected sensitive schema to BasePayload",
        },
        {
          kind: "patchSchema",
          target: "$.paths['/accounts/{account_id}/items'].post['x-forge-require-confirmation']",
          remove: true,
          description: "Remove confirmation after transform to verify pre-transform confirmation sticks",
        },
        {
          kind: "patchSchema",
          target: "$.paths['/accounts/{account_id}/internal-only'].get['x-fern-audiences']",
          remove: true,
          description: "Strip upstream audience to verify pre-transform audience gate sticks",
        },
      ],
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
      },
    });

    const blanks = scaffoldPolicyBlanks(
      doc,
      ["POST /accounts/{account_id}/items"],
      existingPolicy,
      { allowedFernAudiences: ["public"] },
    );
    expect(blanks).toHaveLength(1);
    expect(blanks[0]!.requiresConfirmation).toBe(true);
    expect(blanks[0]!.sensitiveRequestFields).toEqual(
      expect.arrayContaining(["upstream_secret", "injected"]),
    );

    expect(() =>
      scaffoldPolicyBlanks(
        doc,
        ["GET /accounts/{account_id}/internal-only"],
        existingPolicy,
        { allowedFernAudiences: ["public"] },
      ),
    ).toThrow(/disallowed x-fern-audiences/);
  });

  it("rejects incomplete risk profiles for auto-approvable writes and fails closed when autoApprovable is false", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Risk Completeness", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "CreateItem",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const makePolicy = (
      risk: Record<string, unknown>,
      autoApprovable: boolean,
      semanticsDataExposure?: "none" | "metadata" | "content" | "public",
    ) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          items: {
            title: "Items",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
          },
        },
        operations: {
          "POST /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
          methodName: "createItem",
          semantics: {
            access: "write",
            dataExposure: semanticsDataExposure,
          },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "continue-with-simulation",
          risk: risk as never,
          autoApprovable,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          },
        },
      });

    // Empty risk object with autoApprovable: true must fail compile.
    expect(() =>
      compileWithForge(doc, makePolicy({}, true, "none"), { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/incomplete risk hints.*effect.*reversibility.*costImpact.*permissionChange/);

    // Omitting any single manual-approval-gating field must fail compile for autoApprovable: true.
    const completeRisk = {
      effect: "additive",
      reversibility: "manual",
      blastRadius: "item",
      costImpact: "none",
      permissionChange: false,
      dataExposure: "none",
    };
    for (const omitted of ["effect", "reversibility", "costImpact", "permissionChange"] as const) {
      const partial = { ...completeRisk };
      delete partial[omitted];
      expect(() =>
        compileWithForge(doc, makePolicy(partial, true, "none"), {
          forgePackageVersion: "0.4.0-test",
        }),
      ).toThrow(new RegExp(`incomplete risk hints.*${omitted}`));
    }

    // Omitting dataExposure on both risk and semantics must fail compile for autoApprovable: true.
    const withoutExposure = { ...completeRisk };
    delete (withoutExposure as Record<string, unknown>).dataExposure;
    expect(() =>
      compileWithForge(doc, makePolicy(withoutExposure, true, undefined), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/incomplete risk hints.*dataExposure/);

    // With autoApprovable: false, omitted risk fields fail closed rather than defaulting benign.
    const compiled = compileWithForge(doc, makePolicy({}, false, "none"), {
      forgePackageVersion: "0.4.0-test",
    });
    expect(compiled.actions["items.create"]?.autoApprovable).toBe(false);
    expect(compiled.actions["items.create"]?.policyHints).toEqual({
      effect: "destructive",
      reversibility: "irreversible",
      blastRadius: "account",
      costImpact: "dynamic",
      permissionChange: true,
      dataExposure: "none",
    });
  });

  it("rejects reserved JavaScript prototype keys in slice IDs, action tags, and undeclared slice lookups", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Prototype Key Safety", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "CreateItem",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const protoSlice = JSON.parse(
      '{"__proto__":{"title":"Proto","boundParams":["account_id"],"observerStrategy":"account-probe"}}',
    ) as Record<string, SliceMetadataSpec>;
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: protoSlice,
          operations: {
            "POST /accounts/{account_id}/items": {
              family: "Items",
              slice: "__proto__",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/Invalid slice key "__proto__"/);

    // Operation referencing inherited Object.prototype property name fails closed as unknown slice.
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: {
            items: {
              title: "Items",
              boundParams: ["account_id"],
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "POST /accounts/{account_id}/items": {
              family: "Items",
              slice: "toString",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "items.create", label: "Create Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/unknown slice "toString"/);

    // Action tag using reserved prototype key is rejected.
    expect(() =>
      compileWithForge(
        doc,
        defineGatekeeperPolicy({
          overlay: "1.0.0",
          slices: {
            items: {
              title: "Items",
              boundParams: ["account_id"],
              observerStrategy: "account-probe",
            },
          },
          operations: {
            "POST /accounts/{account_id}/items": {
              family: "Items",
              slice: "items",
          methodName: "createItem",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "__proto__", label: "Create Item" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "none",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            },
          },
        }),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/invalid actionKind\.tag "__proto__"/);
  });

  it("emits root wildcard URLPattern for urlTemplate '/' with trailingOptionalPath matching parseResourceUrlFromSpec", () => {
    const trailingRootLifecycle = {
      urlOrigin: "https://dashboard.example",
      urlTemplate: "/",
      trailingOptionalPath: true,
      urlParams: [],
      baselineOAuthScopes: ["read"],
      creatable: false,
    } as const;

    const trailingPattern = resolveLifecycleUrlPattern(trailingRootLifecycle);
    expect(trailingPattern).toBe("https://dashboard.example/*");

    for (const acceptedUrl of [
      "https://dashboard.example",
      "https://dashboard.example/",
      "https://dashboard.example/overview",
      "https://dashboard.example/a/b/c",
    ]) {
      expect(matchesResourceUrlPattern(trailingPattern, acceptedUrl)).toBe(true);
      expect(parseResourceUrlFromSpec(trailingRootLifecycle, acceptedUrl)).toEqual({});
    }
    expect(
      matchesResourceUrlPattern(trailingPattern, "https://other.example/overview"),
    ).toBe(false);
    expect(
      parseResourceUrlFromSpec(trailingRootLifecycle, "https://other.example/overview"),
    ).toBeNull();

    const exactRootLifecycle = {
      urlOrigin: "https://dashboard.example",
      urlTemplate: "/",
      trailingOptionalPath: false,
      urlParams: [],
      baselineOAuthScopes: ["read"],
      creatable: false,
    } as const;
    const exactPattern = resolveLifecycleUrlPattern(exactRootLifecycle);
    expect(exactPattern).toBe("https://dashboard.example/");
    expect(matchesResourceUrlPattern(exactPattern, "https://dashboard.example")).toBe(true);
    expect(matchesResourceUrlPattern(exactPattern, "https://dashboard.example/")).toBe(true);
    expect(matchesResourceUrlPattern(exactPattern, "https://dashboard.example/overview")).toBe(
      false,
    );
    expect(parseResourceUrlFromSpec(exactRootLifecycle, "https://dashboard.example/")).toEqual({});
    expect(
      parseResourceUrlFromSpec(exactRootLifecycle, "https://dashboard.example/overview"),
    ).toBeNull();
  });

  it("rejects same-slice and cross-slice collisions between baseline and incremental OAuth grant patterns", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Grant Pattern Collision API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          get: {
            operationId: "getWidget",
            "x-forge-group-name": "Widgets",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/gadgets": {
          get: {
            operationId: "listGadgets",
            "x-forge-group-name": "Gadgets",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const makeCollisionPolicy = (
      widgetGrantPattern: string,
      gadgetGrantPattern?: string,
      widgetTrailingOptionalPath = false,
    ) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          widgets: {
            title: "Widgets",
            boundParams: ["account_id", "widget_id"],
            observerStrategy: "per-resource-probe",
            lifecycle: {
              urlOrigin: "https://dash.example.com",
              urlTemplate: "/{account_id}/widgets/{widget_id}",
              trailingOptionalPath: widgetTrailingOptionalPath,
              urlParams: [
                { name: "account_id", pattern: "^[a-f0-9]{32}$" },
                { name: "widget_id", pattern: "^[a-z0-9-]+$" },
              ],
              baselineOAuthScopes: ["widgets.read"],
              incrementalGrant: {
                id: "widget-admin",
                grantPattern: widgetGrantPattern,
                scopes: ["widgets.admin"],
                pollMs: 1000,
                waitMs: 5000,
              },
              creatable: false,
            },
          },
          gadgets: {
            title: "Gadgets",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
            lifecycle: {
              urlOrigin: "https://dash.example.com",
              urlTemplate: "/{account_id}/gadgets",
              urlParams: [{ name: "account_id", pattern: "^[a-f0-9]{32}$" }],
              baselineOAuthScopes: ["gadgets.read"],
              ...(gadgetGrantPattern
                ? {
                    incrementalGrant: {
                      id: "gadget-admin",
                      grantPattern: gadgetGrantPattern,
                      scopes: ["gadgets.admin"],
                      pollMs: 1000,
                      waitMs: 5000,
                    },
                  }
                : {}),
              creatable: false,
            },
          },
        },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}": {
            family: "Widgets",
            slice: "widgets",
            methodName: "getWidget",
            semantics: { access: "read", dataExposure: "metadata" },
          },
          "GET /accounts/{account_id}/gadgets": {
            family: "Gadgets",
            slice: "gadgets",
            methodName: "listGadgets",
            semantics: { access: "read", dataExposure: "metadata" },
          },
        },
      });

    // Same-slice exact baseline collision
    expect(() =>
      compileWithForge(
        doc,
        makeCollisionPolicy("https://dash.example.com/:account_id/widgets/:widget_id"),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/collides with baseline urlPattern/);

    // Same-slice trailing-slash and trailingOptionalPath baseline collision
    expect(() =>
      compileWithForge(
        doc,
        makeCollisionPolicy("https://dash.example.com/:account_id/widgets/:widget_id/"),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/collides with baseline urlPattern/);
    expect(() =>
      compileWithForge(
        doc,
        makeCollisionPolicy("https://dash.example.com/:account_id/widgets/:widget_id", undefined, true),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/collides with baseline urlPattern/);

    // Cross-slice collision: widgets incremental grant collides with gadgets baseline pattern
    expect(() =>
      compileWithForge(
        doc,
        makeCollisionPolicy("https://dash.example.com/:account_id/gadgets"),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/collides with baseline urlPattern.*of slice "gadgets"/);

    // Cross-slice collision: two slices share the same incremental grant pattern
    expect(() =>
      compileWithForge(
        doc,
        makeCollisionPolicy("https://dash.example.com/shared-admin", "https://dash.example.com/shared-admin/"),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/collides with incrementalGrant\.grantPattern/);

    // Distinct patterns compile cleanly
    expect(() =>
      compileWithForge(
        doc,
        makeCollisionPolicy("https://dash.example.com/widgets/admin", "https://dash.example.com/gadgets/admin"),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).not.toThrow();

    // Empty interior path segments and query/fragment components in incrementalGrant.grantPattern are rejected up front
    expect(() =>
      compileWithForge(
        doc,
        makeCollisionPolicy(
          "https://dash.example.com/section/*/settings",
          "https://dash.example.com/section//settings",
        ),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/must not contain empty path segments/);
    expect(() =>
      compileWithForge(
        doc,
        makeCollisionPolicy(
          "https://dash.example.com/widgets/admin?tab=1",
          "https://dash.example.com/gadgets/admin",
        ),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/must not specify query/);
    expect(() =>
      compileWithForge(
        doc,
        makeCollisionPolicy(
          "https://dash.example.com/widgets/admin#sec",
          "https://dash.example.com/gadgets/admin",
        ),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/must not specify query/);
  });

  it("classifies text/script/form request media types consistently with requestCodec: 'text' and dtsSignature", () => {
    for (const mediaType of [
      "application/javascript",
      "application/x-javascript",
      "application/ecmascript",
      "application/x-www-form-urlencoded",
      "text/plain",
    ]) {
      const scriptDoc: RawOpenApiDocument = {
        openapi: "3.0.3",
        info: { title: "Script Upload API", version: "1.0.0" },
        paths: {
          "/accounts/{account_id}/scripts/{script_name}": {
            put: {
              operationId: "uploadScript",
              "x-forge-group-name": "Scripts",
              parameters: [
                { name: "account_id", in: "path", required: true, schema: { type: "string" } },
                { name: "script_name", in: "path", required: true, schema: { type: "string" } },
              ],
              requestBody: {
                required: true,
                content: { [mediaType]: { schema: { type: "string" } } },
              },
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
            },
          },
        },
      };

      const policy = defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          scripts: {
            title: "Scripts",
            boundParams: ["account_id", "script_name"],
            observerStrategy: "per-resource-probe",
          },
        },
        operations: {
          "PUT /accounts/{account_id}/scripts/{script_name}": {
            family: "Scripts",
            slice: "scripts",
            methodName: "uploadScript",
            semantics: { access: "write", dataExposure: "content", requestCodec: "text" },
            actionKind: { tag: "script.upload", label: "Upload Script" },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            delivery: "await-decision",
            risk: {
              effect: "modify",
              reversibility: "manual",
              blastRadius: "resource",
              costImpact: "none",
              permissionChange: false,
              dataExposure: "content",
            },
          },
        },
      });

      const compiled = compileWithForge(scriptDoc, policy, { forgePackageVersion: "0.4.0-test" });
      const op = compiled.operations["PUT /accounts/{account_id}/scripts/{script_name}"];
      expect(op?.requestCodec).toBe("text");
      expect(op?.dtsSignature).toContain("body: string");
    }

    // Ambiguous multiple text media types still fail closed when requestCodec is "text"
    const ambiguousDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Ambiguous Text API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/scripts/{script_name}": {
          put: {
            operationId: "uploadScript",
            "x-forge-group-name": "Scripts",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "script_name", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "text/plain": { schema: { type: "string" } },
                "application/javascript": { schema: { type: "string" } },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const ambiguousPolicy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        scripts: {
          title: "Scripts",
          boundParams: ["account_id", "script_name"],
          observerStrategy: "per-resource-probe",
        },
      },
      operations: {
        "PUT /accounts/{account_id}/scripts/{script_name}": {
          family: "Scripts",
          slice: "scripts",
          methodName: "uploadScript",
          semantics: { access: "write", dataExposure: "content", requestCodec: "text" },
          actionKind: { tag: "script.upload", label: "Upload Script" },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          delivery: "await-decision",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
        },
      },
    });
    expect(() =>
      compileWithForge(ambiguousDoc, ambiguousPolicy, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/multiple ambiguous media types matching requestCodec "text"/);
  });

  it("rejects duplicate placeholders in lifecycle and creation URL templates and fails closed at runtime", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Duplicate Placeholder API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets": {
          post: {
            operationId: "createWidget",
            "x-forge-group-name": "Widgets",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object" } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };

    const makeCreationPolicy = (
      urlTemplate: string,
      parentUrlTemplate: string,
      acceptedParentUrlTemplates: readonly string[],
    ) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: {
          widgets: {
            title: "Widgets",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
            lifecycle: {
              urlOrigin: "https://dash.example.com",
              urlTemplate,
              urlParams: [
                { name: "account_id", pattern: "^[a-f0-9]{32}$" },
                { name: "widget_id", pattern: "^[a-z0-9-]+$" },
              ],
              baselineOAuthScopes: ["widgets.write"],
              creatable: true,
              creation: {
                operationKey: "POST /accounts/{account_id}/widgets",
                fenceStorageKey: "fence",
                receiptStorageKey: "receipt",
                fencePrefix: "pending:",
                conflictHttpStatus: 409,
                forbiddenHttpStatus: 403,
                parentUrlTemplate,
                acceptedParentUrlTemplates,
                transitions: [{ from: "pending-creation", to: "bound", via: "applyCreation" }],
              },
            },
          },
        },
        operations: {
          "POST /accounts/{account_id}/widgets": {
            family: "Widgets",
            slice: "widgets",
            methodName: "createWidget",
            semantics: { access: "write", dataExposure: "none" },
            actionKind: { tag: "widget.create", label: "Create widget" },
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            delivery: "await-decision",
            risk: {
              effect: "additive",
              reversibility: "manual",
              blastRadius: "account",
              costImpact: "none",
              permissionChange: false,
              dataExposure: "none",
            },
            autoApprovable: false,
          },
        },
      });

    // Duplicate placeholder in creation alias
    expect(() =>
      compileWithForge(
        doc,
        makeCreationPolicy("/{account_id}/widgets/{widget_id}", "/{account_id}/widgets", [
          "/{account_id}/widgets/{account_id}",
        ]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/contains duplicate placeholder "account_id"/);

    // Duplicate placeholder mixing {param} and :param in parentUrlTemplate
    expect(() =>
      compileWithForge(
        doc,
        makeCreationPolicy("/{account_id}/widgets/{widget_id}", "/{account_id}/widgets/:account_id", []),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/contains duplicate placeholder "account_id"/);

    // Duplicate placeholder in lifecycle urlTemplate
    expect(() =>
      compileWithForge(
        doc,
        makeCreationPolicy("/{account_id}/widgets/{account_id}", "/{account_id}/widgets", []),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/contains duplicate placeholder "account_id"/);

    // Accepted creation URL alias missing canonical parent parameter must be rejected
    expect(() =>
      compileWithForge(
        doc,
        makeCreationPolicy("/{account_id}/widgets/{widget_id}", "/{account_id}/widgets", [
          "/widgets",
        ]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).toThrow(/must capture all parentUrlTemplate parameter\(s\) \[account_id\] \(missing: \[account_id\]\)/);

    // Accepted creation URL alias capturing parent params plus extra params is allowed
    expect(() =>
      compileWithForge(
        doc,
        makeCreationPolicy("/{account_id}/widgets/{widget_id}", "/{account_id}/widgets", [
          "/{account_id}/widgets",
          "/{account_id}/widgets/{widget_id}",
        ]),
        { forgePackageVersion: "0.4.0-test" },
      ),
    ).not.toThrow();

    // Runtime matcher also fails closed on hand-crafted duplicate-placeholder templates
    const uncompiledSpec = {
      urlOrigin: "https://dash.example.com",
      urlTemplate: "/{account_id}/widgets/{account_id}",
      urlParams: [{ name: "account_id", pattern: "^[a-f0-9]{32}$" }],
      baselineOAuthScopes: ["widgets.write"],
      creatable: true,
      creation: {
        operationKey: "POST /accounts/{account_id}/widgets",
        fenceStorageKey: "fence",
        receiptStorageKey: "receipt",
        fencePrefix: "pending:",
        conflictHttpStatus: 409,
        forbiddenHttpStatus: 403,
        parentUrlTemplate: "/{account_id}/widgets/{account_id}",
        transitions: [{ from: "pending-creation", to: "bound", via: "applyCreation" }],
      },
    } as const;
    const acctA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const acctB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    expect(
      parseResourceUrlFromSpec(uncompiledSpec, `https://dash.example.com/${acctA}/widgets/${acctB}`),
    ).toBeNull();
    expect(
      parseParentCreationUrlFromSpec(
        uncompiledSpec,
        `https://dash.example.com/${acctA}/widgets/${acctB}`,
      ),
    ).toBeNull();
  });

  it("validates confinement invariants at compile time (postFilter, fallbackOperation, allowedViews, requiredFilterCombination)", () => {
    const queryDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Confinement API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/query": {
          post: {
            operationId: "queryTelemetry",
            "x-forge-group-name": "Telemetry",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      view: { type: "string", enum: ["events", "invocations", "calculations", "traces"] },
                      parameters: {
                        type: "object",
                        properties: {
                          filterCombination: { type: "string", enum: ["and", "or"] },
                        },
                      },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/keys": {
          post: {
            operationId: "listKeys",
            "x-forge-group-name": "Telemetry",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const validPolicy = defineGatekeeperPolicy({
      overlay: "test-confinement-valid",
      slices: {
        telemetry: { title: "Telemetry", boundParams: ["account_id"], observerStrategy: "account-probe" },
      },
      operations: {
        "POST /accounts/{account_id}/query": {
          family: "Telemetry",
          slice: "telemetry",
          methodName: "queryTelemetry",
          semantics: { access: "read", dataExposure: "content" },
          quirks: { readOnlyPostReason: "Read-only telemetry query fixture." },
          confinement: {
            scopeField: "$metadata.service",
            boundParam: "workerName",
            tokenScopeCoarserThanBoundResource: true,
            filterUnreliable: false,
            requiredFilterCombination: "and",
            filterBounds: { maxDepth: 3, maxNodes: 100 },
            fieldAliases: [{ stripPrefix: "source." }],
            postFilter: { rowField: "$metadata.service", logEvent: "scope_filter_ignored" },
            modePolicies: {
              allowedViews: ["events", "invocations", "calculations"],
              traces: "reject-when-scoped",
            },
            redactFilterErrors: true,
          },
        },
        "POST /accounts/{account_id}/keys": {
          family: "Telemetry",
          slice: "telemetry",
          methodName: "listKeys",
          semantics: { access: "read", dataExposure: "metadata" },
          quirks: { readOnlyPostReason: "Read-only telemetry keys fixture." },
          confinement: {
            scopeField: "$metadata.service",
            boundParam: "workerName",
            tokenScopeCoarserThanBoundResource: true,
            filterUnreliable: true,
            fallbackOperation: "POST /accounts/{account_id}/query",
            postFilter: { rowField: "$metadata.service", logEvent: "scope_filter_ignored" },
          },
        },
      },
    });
    const compiled = compileWithForge(queryDoc, validPolicy, { forgePackageVersion: "0.4.0-test" });
    expect(compiled.operations["POST /accounts/{account_id}/query"]?.confinement?.scopeField).toBe(
      "$metadata.service",
    );

    // Missing postFilter when tokenScopeCoarserThanBoundResource=true
    expect(() =>
      compileWithForge(queryDoc, {
        ...validPolicy,
        operations: {
          ...validPolicy.operations,
          "POST /accounts/{account_id}/query": {
            ...validPolicy.operations["POST /accounts/{account_id}/query"]!,
            confinement: {
              ...validPolicy.operations["POST /accounts/{account_id}/query"]!.confinement!,
              postFilter: undefined,
            },
          },
        },
      }, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/without confinement\.postFilter/);

    // Missing allowedViews when OpenAPI declares multiple view enum values
    expect(() =>
      compileWithForge(queryDoc, {
        ...validPolicy,
        operations: {
          ...validPolicy.operations,
          "POST /accounts/{account_id}/query": {
            ...validPolicy.operations["POST /accounts/{account_id}/query"]!,
            confinement: {
              ...validPolicy.operations["POST /accounts/{account_id}/query"]!.confinement!,
              modePolicies: { traces: "reject-when-scoped" },
            },
          },
        },
      }, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/must declare confinement\.modePolicies\.allowedViews|omits confinement\.modePolicies\.allowedViews/);

    // Missing requiredFilterCombination="and" when OpenAPI accepts "or"
    expect(() =>
      compileWithForge(queryDoc, {
        ...validPolicy,
        operations: {
          ...validPolicy.operations,
          "POST /accounts/{account_id}/query": {
            ...validPolicy.operations["POST /accounts/{account_id}/query"]!,
            confinement: {
              ...validPolicy.operations["POST /accounts/{account_id}/query"]!.confinement!,
              requiredFilterCombination: undefined,
            },
          },
        },
      }, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/requiredFilterCombination: "and"/);

    // filterUnreliable=true without fallbackOperation
    expect(() =>
      compileWithForge(queryDoc, {
        ...validPolicy,
        operations: {
          ...validPolicy.operations,
          "POST /accounts/{account_id}/keys": {
            ...validPolicy.operations["POST /accounts/{account_id}/keys"]!,
            confinement: {
              ...validPolicy.operations["POST /accounts/{account_id}/keys"]!.confinement!,
              fallbackOperation: undefined,
            },
          },
        },
      }, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/without a fallbackOperation/);

    // Unknown view in allowedViews
    expect(() =>
      compileWithForge(queryDoc, {
        ...validPolicy,
        operations: {
          ...validPolicy.operations,
          "POST /accounts/{account_id}/query": {
            ...validPolicy.operations["POST /accounts/{account_id}/query"]!,
            confinement: {
              ...validPolicy.operations["POST /accounts/{account_id}/query"]!.confinement!,
              modePolicies: { allowedViews: ["events", "bogus"] },
            },
          },
        },
      }, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/unknown view "bogus"/);

    // Prototype segment in postFilter.rowField
    expect(() =>
      compileWithForge(queryDoc, {
        ...validPolicy,
        operations: {
          ...validPolicy.operations,
          "POST /accounts/{account_id}/query": {
            ...validPolicy.operations["POST /accounts/{account_id}/query"]!,
            confinement: {
              ...validPolicy.operations["POST /accounts/{account_id}/query"]!.confinement!,
              postFilter: { rowField: "__proto__.service", logEvent: "bad" },
            },
          },
        },
      }, { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/valid dot-separated field path/);

    // Non-canonical verb casing and surrounding whitespace in fallbackOperation are normalized in the emitted catalog
    const compiledNormalizedFallback = compileWithForge(
      queryDoc,
      {
        ...validPolicy,
        operations: {
          ...validPolicy.operations,
          "POST /accounts/{account_id}/keys": {
            ...validPolicy.operations["POST /accounts/{account_id}/keys"]!,
            confinement: {
              ...validPolicy.operations["POST /accounts/{account_id}/keys"]!.confinement!,
              fallbackOperation: "  post /accounts/{account_id}/query  ",
            },
          },
        },
      },
      { forgePackageVersion: "0.4.0-test" },
    );
    const emittedFallback =
      compiledNormalizedFallback.operations["POST /accounts/{account_id}/keys"]?.confinement
        ?.fallbackOperation;
    expect(emittedFallback).toBe("POST /accounts/{account_id}/query");
    expect(compiledNormalizedFallback.operations[emittedFallback!]).toBeDefined();
  });

  it("validates composed oneOf/anyOf OpenAPI view and filterCombination schemas and fails closed on unconstrained shapes", () => {
    const makeComposedDoc = (
      viewSchema: Record<string, unknown>,
      filterCombinationSchema: Record<string, unknown> = {
        anyOf: [{ enum: ["and", "or"] }, { type: "null" }],
      },
    ): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "Composed Confinement API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/query": {
          post: {
            operationId: "queryTelemetry",
            "x-forge-group-name": "Telemetry",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      view: viewSchema,
                      parameters: {
                        type: "object",
                        properties: {
                          filterCombination: filterCombinationSchema,
                        },
                      },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });

    const makePolicy = (
      allowedViews: readonly string[] | undefined,
      requiredFilterCombination: "and" | null = "and",
    ) =>
      defineGatekeeperPolicy({
        overlay: "test-composed-confinement",
        slices: {
          telemetry: { title: "Telemetry", boundParams: ["account_id"], observerStrategy: "account-probe" },
        },
        operations: {
          "POST /accounts/{account_id}/query": {
            family: "Telemetry",
            slice: "telemetry",
            methodName: "queryTelemetry",
            semantics: { access: "read", dataExposure: "content" },
            quirks: { readOnlyPostReason: "Read-only telemetry query fixture." },
            confinement: {
              scopeField: "$metadata.service",
              boundParam: "WorkerName",
              tokenScopeCoarserThanBoundResource: true,
              filterUnreliable: false,
              ...(requiredFilterCombination ? { requiredFilterCombination } : {}),
              postFilter: { rowField: "$metadata.service", logEvent: "scope_filter_ignored" },
              modePolicies: {
                ...(allowedViews ? { allowedViews } : {}),
                traces: "reject-when-scoped",
              },
            },
          },
        },
      });

    // 1. oneOf of const values validates allowedViews and rejects misspelled views
    const oneOfDoc = makeComposedDoc({
      oneOf: [{ const: "events" }, { const: "invocations" }, { const: "traces" }],
    });
    expect(() =>
      compileWithForge(oneOfDoc, makePolicy(["events", "invocations"]), { forgePackageVersion: "0.4.0-test" }),
    ).not.toThrow();
    expect(() =>
      compileWithForge(oneOfDoc, makePolicy(["events", "bogus"]), { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/unknown view "bogus"/);
    expect(() =>
      compileWithForge(oneOfDoc, makePolicy(undefined), { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/omits confinement\.modePolicies\.allowedViews/);

    // 2. anyOf with nullable branch still enforces requiredFilterCombination="and"
    expect(() =>
      compileWithForge(oneOfDoc, makePolicy(["events", "invocations"], null), {
        forgePackageVersion: "0.4.0-test",
      }),
    ).toThrow(/requiredFilterCombination: "and"/);

    // 3. Request-body-level oneOf variants merge view enums across branches
    const bodyOneOfDoc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Body OneOf API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/query": {
          post: {
            operationId: "queryTelemetry",
            "x-forge-group-name": "Telemetry",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    oneOf: [
                      { type: "object", properties: { view: { const: "events" } } },
                      { type: "object", properties: { view: { const: "calculations" } } },
                    ],
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    expect(() =>
      compileWithForge(bodyOneOfDoc, makePolicy(["events", "bogus"]), { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/unknown view "bogus"/);

    // 4. Unconstrained oneOf branch and unsupported `not` keyword fail closed explicitly
    const unconstrainedOneOfDoc = makeComposedDoc({
      oneOf: [{ const: "events" }, { type: "string" }],
    });
    expect(() =>
      compileWithForge(unconstrainedOneOfDoc, makePolicy(["events"]), { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/unconstrained OpenAPI oneOf branch/);

    const unsupportedNotDoc = makeComposedDoc({
      not: { const: "traces" },
    });
    expect(() =>
      compileWithForge(unsupportedNotDoc, makePolicy(["events"]), { forgePackageVersion: "0.4.0-test" }),
    ).toThrow(/unsupported OpenAPI schema keyword "not"/);
  });
});

describe("runtime import boundary", () => {
  it("never imports @cloudflare/forge, forge/*, or node:* in Worker-safe runtime modules", () => {
    const runtimeFiles = [
      "src/policy.ts",
      "src/policy-l1.ts",
      "src/confinement.ts",
      "src/resource-lifecycle.ts",
      "src/transport-policy.ts",
    ];

    for (const relPath of runtimeFiles) {
      const source = readFileSync(resolve(import.meta.dirname, "..", relPath), "utf8");
      expect(source).not.toMatch(/from\s+["']@cloudflare\/forge/);
      expect(source).not.toMatch(/from\s+["']node:/);
      expect(source).not.toMatch(/from\s+["']\.\.\/forge\//);
    }
  });

  it("rejects removeOperationParameter when parameter is also inherited from path item", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Inherited Param API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/workers/{worker_id}": {
          parameters: [{ name: "force", in: "query", schema: { type: "boolean" } }],
          delete: {
            operationId: "deleteWorker",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "worker_id", in: "path", required: true, schema: { type: "string" } },
              { name: "force", in: "query", schema: { type: "boolean" } },
            ],
            responses: { "200": { description: "ok" } },
          },
        },
      },
    };
    expect(() =>
      compileSchemaTransformsToOverlay(doc, [
        { kind: "removeOperationParameter", path: "/accounts/{account_id}/workers/{worker_id}", method: "delete", parameterName: "force", parameterIn: "query", description: "Strip force" },
      ]),
    ).toThrow(/shared path-item parameter/);
  });

  it("preserves sensitivity annotations on patternProperties map entries", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "PatternProps API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/secrets": {
          post: {
            operationId: "putSecrets",
            "x-forge-group-name": "Secrets",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      secrets: {
                        type: "object",
                        patternProperties: { "^[A-Z_]+$": { type: "string", "x-sensitive": true } },
                      },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-pattern-props",
      slices: { secrets: { title: "Secrets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "POST /accounts/{account_id}/secrets": {
          family: "Secrets",
          slice: "secrets",
          methodName: "putSecrets",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "put-secrets", label: "Put Secrets" },
          delivery: "await-decision",
          risk: { effect: "modify", reversibility: "manual", blastRadius: "account", costImpact: "none", permissionChange: false, dataExposure: "none" },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          writeOnlyRedaction: { fields: ["secrets.*"], ...WRITE_ONLY_SECRET_DEFAULTS },
        },
      },
    });
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0-test" });
    expect(compiled.operations["POST /accounts/{account_id}/secrets"]?.sensitiveFields).toContain("secrets.*");
  });

  it("enforces standard OpenAPI security OAuth scope requirements when x-forge-oauth-scopes is absent", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Standard OAuth Security API", version: "1.0.0" },
      components: {
        securitySchemes: {
          oauth: { type: "oauth2", flows: { clientCredentials: { tokenUrl: "https://example.com/token", scopes: { "items.admin": "Admin", "items.write": "Write" } } } },
        },
      },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "adminItems",
            "x-forge-group-name": "Items",
            security: [{ oauth: ["items.admin"] }],
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-standard-oauth-sec",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          dualScope: { scopeParam: "account_id", oauthScopes: ["items.write"] },
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "POST /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "adminItems",
          semantics: { access: "write", dataExposure: "none" },
          actionKind: { tag: "admin-items", label: "Admin Items" },
          delivery: "await-decision",
          risk: { effect: "modify", reversibility: "manual", blastRadius: "account", costImpact: "none", permissionChange: false, dataExposure: "none" },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    expect(() => compileWithForge(doc, policy, { forgePackageVersion: "0.4.0-test" })).toThrow(/OpenAPI security requires OAuth scopes.*items\.admin/);
  });

  it("excludes blobTransport operations from deriveOpenApiClientOperations by default unless openapiClient is true", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Blob Client Derivation API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          get: {
            operationId: "listItems",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/uploads": {
          post: {
            operationId: "uploadBlob",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              required: true,
              content: { "multipart/form-data": { schema: { type: "object" } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/downloads": {
          get: {
            operationId: "downloadBlob",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "multipart/form-data": { schema: { type: "string" } },
                  "application/javascript": { schema: { type: "string" } },
                },
              },
            },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-blob-client-derivation",
      slices: {
        items: {
          title: "Items",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/items": {
          family: "Items",
          slice: "items",
          methodName: "listItems",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/uploads": {
          family: "Items",
          slice: "items",
          methodName: "uploadBlob",
          semantics: { access: "write", dataExposure: "content", requestCodec: "multipart" },
          actionKind: { tag: "items.upload", label: "Upload Blob" },
          delivery: "await-decision",
          blobTransport: makeTestUploadBlobTransport(["multipart/form-data"]),
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
        "GET /accounts/{account_id}/downloads": {
          family: "Items",
          slice: "items",
          methodName: "downloadBlob",
          openapiClient: true,
          semantics: { access: "read", dataExposure: "content", responseCodecs: ["multipart", "text"] },
          blobTransport: {
            direction: "download",
            mediaTypes: ["multipart/form-data", "application/javascript"],
            maxBytes: 1024,
            timeoutMs: 30_000,
            download: {
              binaryMediaTypes: ["application/wasm"],
              binaryExtensions: [".wasm"],
              omitBinaryContent: true,
              allowNotFound: true,
            },
          },
        },
      },
    });
    const derived = deriveOpenApiClientOperations(doc, policy);
    expect(derived.map((op) => op.operationId)).toEqual(["downloadBlob", "listItems"]);
  });

  it("rejects non-raw responseShape on blobTransport download operations even when responseCodecs is omitted", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Blob Download Shape API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/downloads": {
          get: {
            operationId: "downloadBlob",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "multipart/form-data": { schema: { type: "string" } },
                  "application/javascript": { schema: { type: "string" } },
                },
              },
            },
          },
        },
      },
    };
    const makePolicy = (responseShape?: GatekeeperResponseShapeSpec) =>
      defineGatekeeperPolicy({
        overlay: "test-blob-download-shape",
        slices: {
          items: {
            title: "Items",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
          },
        },
        operations: {
          "GET /accounts/{account_id}/downloads": {
            family: "Items",
            slice: "items",
            methodName: "downloadBlob",
            semantics: { access: "read", dataExposure: "content" },
            ...(responseShape ? { responseShape } : {}),
            blobTransport: {
              direction: "download",
              mediaTypes: ["multipart/form-data", "application/javascript"],
              maxBytes: 1024,
              timeoutMs: 30_000,
              download: {
                binaryMediaTypes: ["application/wasm"],
                binaryExtensions: [".wasm"],
                omitBinaryContent: true,
                allowNotFound: true,
              },
            },
          },
        },
      });

    expect(() => compileWithForge(doc, makePolicy({ bodyKind: "envelope" }))).toThrow(
      /blobTransport\.direction="download" and responseShape\.bodyKind="envelope"/,
    );
    expect(() => compileWithForge(doc, makePolicy({}))).toThrow(
      /blobTransport\.direction="download" and responseShape\.bodyKind="envelope"/,
    );
    expect(() => compileWithForge(doc, makePolicy({ bodyKind: "no-body" }))).toThrow(
      /blobTransport\.direction="download" and responseShape\.bodyKind="no-body"/,
    );
    expect(() => compileWithForge(doc, makePolicy({ bodyKind: "raw" }))).not.toThrow();
    expect(() => compileWithForge(doc, makePolicy(undefined))).not.toThrow();
  });

  it("honors explicit JSON requestCodec when OpenAPI declares both JSON and multipart request bodies", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Dual Request Body API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/items": {
          post: {
            operationId: "createItem",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", properties: { label: { type: "string" } } },
                },
                "multipart/form-data": {
                  schema: { type: "object", properties: { label: { type: "string" } } },
                },
              },
            },
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
      },
    };
    const makePolicy = (
      opts: { requestCodec?: "json" | "multipart"; withBlobTransport?: boolean } = {},
    ) =>
      defineGatekeeperPolicy({
        overlay: "test-dual-request-codec",
        slices: {
          items: {
            title: "Items",
            boundParams: ["account_id"],
            observerStrategy: "account-probe",
          },
        },
        operations: {
          "POST /accounts/{account_id}/items": {
            family: "Items",
            slice: "items",
            methodName: "createItem",
            semantics: {
              access: "write",
              dataExposure: "metadata",
              ...(opts.requestCodec ? { requestCodec: opts.requestCodec } : {}),
            },
            actionKind: { tag: "items.create", label: "Create Item" },
            delivery: "await-decision",
            risk: {
              effect: "additive",
              reversibility: "manual",
              blastRadius: "item",
              costImpact: "none",
              permissionChange: false,
              dataExposure: "metadata",
            },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            ...(opts.withBlobTransport
              ? { blobTransport: makeTestUploadBlobTransport(["multipart/form-data"]) }
              : {}),
          },
        },
      });

    // Explicit JSON requestCodec does not require blobTransport even when OpenAPI also advertises multipart.
    expect(() => compileWithForge(doc, makePolicy({ requestCodec: "json" }))).not.toThrow();

    // Explicit JSON requestCodec rejects a contradictory blobTransport declaration.
    expect(() =>
      compileWithForge(doc, makePolicy({ requestCodec: "json", withBlobTransport: true })),
    ).toThrow(/declares blobTransport but neither its OpenAPI request media types nor semantics use multipart\/binary transport/);

    // Omitting requestCodec falls back to OpenAPI multipart detection and still requires blobTransport.
    expect(() => compileWithForge(doc, makePolicy())).toThrow(
      /uses multipart\/binary request transport and must declare blobTransport with direction="upload"/,
    );

    // Explicit multipart requestCodec requires blobTransport and compiles when declared.
    expect(() => compileWithForge(doc, makePolicy({ requestCodec: "multipart" }))).toThrow(
      /uses multipart\/binary request transport and must declare blobTransport with direction="upload"/,
    );
    expect(() =>
      compileWithForge(doc, makePolicy({ requestCodec: "multipart", withBlobTransport: true })),
    ).not.toThrow();
  });

  it("compiles and validates stateMapping fullReplace projections including isSetArray and readOnly fields", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "State Mapping API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "widget_settings_get",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                            properties: {
                              id: { type: "string", readOnly: true },
                              script_tag: { type: "string" },
                              name: { type: "string" },
                              flags: { type: "array", items: { type: "string" }, uniqueItems: true },
                            tags: {
                              type: "array",
                              items: { type: "string" },
                              "x-stainless-collection-type": "set",
                            },
                            limits: {
                              type: "object",
                              additionalProperties: false,
                              properties: { cpu_ms: { type: "integer" } },
                            },
                            main_module: { type: "string" },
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
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "widget_version_upload",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      flags: { type: "array", items: { type: "string" }, uniqueItems: true },
                      tags: {
                        type: "array",
                        items: { type: "string" },
                        "x-stainless-collection-type": "set",
                      },
                      limits: {
                        type: "object",
                        additionalProperties: false,
                        properties: { cpu_ms: { type: "integer" } },
                      },
                      main_module: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          required: ["id"],
                          properties: { id: { type: "string", minLength: 1 } },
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

    const policy = defineGatekeeperPolicy({
      overlay: "test-state-mapping",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id", "widget_id"],
          observerStrategy: "per-resource-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "getWidgetSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "Widgets",
          slice: "widgets",
          methodName: "uploadWidgetVersion",
          semantics: { access: "write", dataExposure: "content", requestCodec: "json" },
          actionKind: { tag: "widget.version.upload", label: "Upload Widget Version" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "additive",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "content",
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            provisionalId: {
              prefix: "prov:widget:",
            },
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: ["main_module"],
              ignoredReadFields: {
                script_tag: "Script-level setting; ignored on version upload.",
              },
            },
          },
        },
      },
    });

    const compiled = compileWithForge(doc, policy);
    const op = compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"];
    expect(op?.stateMapping?.fullReplaceProjection).toBeDefined();
    expect(op?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual([
      "flags",
      "limits",
      "name",
      "tags",
    ]);
    // Plain uniqueItems prohibits duplicates without making order irrelevant (Pass 24 Finding 2);
    // only explicit set declarations ("x-stainless-collection-type": "set") emit isSetArray.
    expect(op?.stateMapping?.fullReplaceProjection?.fieldRules.flags?.isSetArray).toBeUndefined();
    expect(op?.stateMapping?.fullReplaceProjection?.fieldRules.tags?.isSetArray).toBe(true);
    expect(op?.stateMapping?.fullReplaceProjection?.fieldRules.limits?.allowedSubkeys).toEqual([
      "cpu_ms",
    ]);
    expect(op?.stateMapping?.fullReplaceProjection?.ignoredReadFields).toEqual([
      "id",
      "script_tag",
    ]);
  });

  it("rejects fullReplace auto-carry of write-required fields unless read schema guarantees non-null presence (Pass 5 Finding 4)", () => {
    const makeDoc = (
      readModeSchema: Record<string, unknown>,
      readRequired?: readonly string[],
      writeModeSchema: Record<string, unknown> = { type: "string" },
    ): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "Required Read-Side Guarantee API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          ...(readRequired ? { required: [...readRequired] } : {}),
                          properties: { mode: readModeSchema },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["mode"],
                    properties: { mode: writeModeSchema },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "test-required-read-guarantee",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets", slice: "widgets", methodName: "getWidget", semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadWidget",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" },
          delivery: "continue-with-simulation", risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false, dataExposure: "content" },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] },
          },
        },
      },
    });

    // Optional on read, required on write -> must fail closed at compile time
    expect(() => compileWithForge(makeDoc({ type: "string" }), policy)).toThrow(/required field "mode" is not guaranteed to be preserved/);
    // Required on read and nullable on both read & write -> compiles with preserveNull and preserves live null (Pass 18 Finding 2)
    const nullableOk = compileWithForge(makeDoc({ type: ["string", "null"] }, ["mode"], { type: ["string", "null"] }), policy);
    const nullableSpec = nullableOk.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!nullableSpec) throw new Error("expected fullReplaceProjection");
    expect(nullableSpec.autoCarryFields).toEqual(["mode"]);
    expect(nullableSpec.fieldRules.mode?.preserveNull).toBe(true);
    const nullableProjected = projectFullReplaceSettings({ liveRaw: { mode: null }, overrides: {}, spec: nullableSpec });
    expect(nullableProjected.outgoing).toEqual({ mode: null });
    expect(nullableProjected.unmodeledDroppedKeys).toEqual([]);
    // Required on read, nullable on read but non-nullable on write -> still rejected
    expect(() => compileWithForge(makeDoc({ type: ["string", "null"] }, ["mode"], { type: "string" }), policy)).toThrow(
      /incompatible read\/write/,
    );
    // Required and non-nullable on read -> compiles cleanly, retains `required: true`, and rejects null clears before staging (Pass 108 Finding 2)
    const ok = compileWithForge(makeDoc({ type: "string" }, ["mode"]), policy);
    const okSpec = ok.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!okSpec) throw new Error("expected fullReplaceProjection");
    expect(okSpec.autoCarryFields).toEqual(["mode"]);
    expect(okSpec.fieldRules.mode?.required).toBe(true);
    expect(okSpec.fieldRules.mode?.preserveNull).toBeUndefined();
    expect(() => projectFullReplaceSettings({ liveRaw: { mode: "fast" }, overrides: { mode: null }, spec: okSpec })).toThrow(
      /Runtime setting "mode" is required and cannot be cleared/,
    );
    expect(projectFullReplaceSettings({ liveRaw: { mode: "fast" }, overrides: { mode: "slow" }, spec: okSpec }).outgoing).toEqual({
      mode: "slow",
    });
    // Required AND nullable field retains both `required: true` and `preserveNull: true` so schema-valid null is preserved instead of rejected
    expect(nullableSpec.fieldRules.mode?.required).toBe(true);
    expect(projectFullReplaceSettings({ liveRaw: { mode: "fast" }, overrides: { mode: null }, spec: nullableSpec }).outgoing).toEqual({
      mode: null,
    });
    // Required non-nullable object field with required subkey rejects null clear, empty object, and clearing the required subkey
    const objSchema = {
      type: "object",
      required: ["name"],
      additionalProperties: false,
      properties: { name: { type: "string" }, tag: { type: "string" } },
    };
    const objOk = compileWithForge(makeDoc(objSchema, ["mode"], objSchema), policy);
    const objSpec = objOk.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!objSpec) throw new Error("expected fullReplaceProjection");
    expect(objSpec.fieldRules.mode?.required).toBe(true);
    expect(objSpec.fieldRules.mode?.requiredSubkeys).toEqual(["name"]);
    expect(objSpec.fieldRules.mode?.omitEmptyObject).toBeUndefined();
    expect(() =>
      projectFullReplaceSettings({ liveRaw: { mode: { name: "a", tag: "v1" } }, overrides: { mode: null }, spec: objSpec }),
    ).toThrow(/Runtime setting "mode" is required and cannot be cleared/);
    expect(() =>
      projectFullReplaceSettings({ liveRaw: { mode: { name: "a", tag: "v1" } }, overrides: { mode: {} }, spec: objSpec }),
    ).toThrow(/requires "name"/);
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { mode: { name: "a", tag: "v1" } },
        overrides: { mode: { name: null } },
        spec: objSpec,
        mergeableKeys: new Set(["mode"]),
      }),
    ).toThrow(/requires "name"/);
    expect(
      projectFullReplaceSettings({
        liveRaw: { mode: { name: "a", tag: "v1" } },
        overrides: { mode: { tag: null } },
        spec: objSpec,
        mergeableKeys: new Set(["mode"]),
      }).outgoing,
    ).toEqual({ mode: { name: "a" } });
  });

  it("preserves schema-valid null subkeys on required object fields without dropping the field (Pass 18 Finding 2)", () => {
    const makeDoc = (additionalProperties?: boolean): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "Nullable Subkey API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          properties: {
                            config: {
                              type: "object",
                              ...(additionalProperties !== undefined ? { additionalProperties } : {}),
                              required: ["name"],
                              properties: { name: { type: ["string", "null"] } },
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
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      config: {
                        type: "object",
                        ...(additionalProperties !== undefined ? { additionalProperties } : {}),
                        required: ["name"],
                        properties: { name: { type: ["string", "null"] } },
                      },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadWidget", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] } },
        },
      },
    });
    for (const additionalProperties of [undefined, false] as const) {
      const compiled = compileWithForge(makeDoc(additionalProperties), policy);
      const spec = compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
      if (!spec) throw new Error("expected fullReplaceProjection");
      expect(spec.autoCarryFields).toEqual(["config"]);
      expect(spec.fieldRules.config?.requiredSubkeys).toEqual(["name"]);
      expect(spec.fieldRules.config?.nullableSubkeys).toEqual(["name"]);
      const projected = projectFullReplaceSettings({ liveRaw: { config: { name: null } }, overrides: {}, spec });
      expect(projected.outgoing).toEqual({ config: { name: null } });
      expect(projected.unmodeledDroppedKeys).toEqual([]);
      const overridden = projectFullReplaceSettings({ liveRaw: { config: { name: "a" } }, overrides: { config: { name: null } }, spec });
      expect(overridden.outgoing).toEqual({ config: { name: null } });
      expect(overridden.changedKeys).toEqual(["config"]);
    }
  });

  it("uses destination nullability for explicit overrides while keeping read/write intersection for inherited values (Pass 114 Finding 2)", () => {
    const makeDoc = (readCfg: Record<string, unknown>, writeCfg: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "Override Nullability API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          required: ["label", "config"],
                          properties: { label: { type: "string" }, config: readCfg },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["label", "config"],
                    properties: { label: { type: ["string", "null"] }, config: writeCfg },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadWidget", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] } },
        },
      },
    });
    // Closed object and open object: required config.mode is string on read, string | null on write
    for (const additionalProperties of [false, undefined] as const) {
      const readCfg = { type: "object", required: ["mode"], properties: { mode: { type: "string" }, tag: { type: "string" } }, ...(additionalProperties !== undefined ? { additionalProperties } : {}) };
      const writeCfg = { type: "object", required: ["mode"], properties: { mode: { type: ["string", "null"] }, tag: { type: "string" } }, ...(additionalProperties !== undefined ? { additionalProperties } : {}) };
      const compiled = compileWithForge(makeDoc(readCfg, writeCfg), policy);
      const spec = compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
      if (!spec) throw new Error("expected fullReplaceProjection");
      expect(spec.fieldRules.label?.preserveNull).toBeUndefined();
      expect(spec.fieldRules.label?.overridePreserveNull).toBe(true);
      if (additionalProperties === false) {
        expect(spec.fieldRules.config?.nullableSubkeys).toBeUndefined();
        expect(spec.fieldRules.config?.overrideNullableSubkeys).toEqual(["mode"]);
      } else {
        expect(spec.fieldRules.config?.preserveNullSubkeys).toBe(true);
        expect(spec.fieldRules.config?.nonNullableSubkeys).toEqual(["mode", "tag"]);
        expect(spec.fieldRules.config?.overrideNonNullableSubkeys).toEqual(["tag"]);
      }
      // Explicit overrides accept destination-valid null for both mergeable and non-mergeable objects, and top-level label: null
      for (const mergeableKeys of [undefined, new Set(["config"])] as const) {
        const res = projectFullReplaceSettings({
          liveRaw: { label: "v1", config: { mode: "fast", tag: "t1" } },
          overrides: { label: null, config: { mode: null, ...(mergeableKeys ? {} : { tag: "t1" }) } },
          spec,
          mergeableKeys,
        });
        expect(res.outgoing).toEqual({ label: null, config: { mode: null, tag: "t1" } });
        expect(res.changedKeys).toEqual(["config", "label"]);
        expect(res.clearedKeys).toEqual([]);
      }
      // Inherited live values still use read∩write intersection (unexpected live null is stripped, not preserved)
      expect(() =>
        projectFullReplaceSettings({ liveRaw: { label: "v1", config: { mode: null, tag: "t1" } }, overrides: {}, spec }),
      ).toThrow(/Runtime setting "config" is required and cannot be omitted/);
      expect(() =>
        projectFullReplaceSettings({ liveRaw: { label: null, config: { mode: "fast" } }, overrides: {}, spec }),
      ).toThrow(/Runtime setting "label" is required and cannot be omitted/);
    }
    // Closed read -> open write: destination preserves undeclared and nullable subkey nulls on override while stripping non-nullable tag
    const closedToOpen = compileWithForge(
      makeDoc(
        { type: "object", additionalProperties: false, required: ["mode"], properties: { mode: { type: "string" }, tag: { type: "string" } } },
        { type: "object", required: ["mode"], properties: { mode: { type: ["string", "null"] }, tag: { type: "string" } } },
      ),
      policy,
    ).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!closedToOpen) throw new Error("expected fullReplaceProjection");
    expect(closedToOpen.fieldRules.config?.preserveNullSubkeys).toBeUndefined();
    expect(closedToOpen.fieldRules.config?.overridePreserveNullSubkeys).toBe(true);
    expect(closedToOpen.fieldRules.config?.overrideNonNullableSubkeys).toEqual(["tag"]);
    const c2o = projectFullReplaceSettings({
      liveRaw: { label: "v1", config: { mode: "fast", tag: "t1" } },
      overrides: { config: { mode: null, tag: null, custom: null } },
      spec: closedToOpen,
      mergeableKeys: new Set(["config"]),
    });
    expect(c2o.outgoing).toEqual({ label: "v1", config: { custom: null, mode: null } });
    expect(c2o.clearedKeys).toEqual(["config"]);
  });

  it("checks oneOf exclusivity before emitting preserveNull or overridePreserveNull on fields and object subkeys", () => {
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadVersion", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload widget" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] } },
        },
      },
    });
    const makeDoc = (
      openapi: "3.0.3" | "3.1.0",
      readProps: Record<string, unknown>,
      writeProps: Record<string, unknown>,
    ): RawOpenApiDocument => ({
      openapi,
      info: { title: "OneOf Null Exclusivity API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: readProps } } } } },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object", properties: writeProps } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } } } },
          },
        },
      },
    });
    const ambiguousNullOneOf = { oneOf: [{ type: "string" }, { type: "null" }, { enum: [null, 5] }] };
    const disjointNullOneOf = { oneOf: [{ type: "string" }, { type: "null" }] };
    const spec = compileWithForge(
      makeDoc(
        "3.1.0",
        {
          mode: { type: "string" },
          clean: { type: "string" },
          closedObj: { type: "object", additionalProperties: false, properties: { mode: { type: "string" }, ok: { type: "string" } } },
          openObj: { type: "object", additionalProperties: false, properties: { mode: { type: "string" } } },
        },
        {
          mode: ambiguousNullOneOf,
          clean: disjointNullOneOf,
          closedObj: { type: "object", additionalProperties: false, properties: { mode: ambiguousNullOneOf, ok: disjointNullOneOf } },
          openObj: { type: "object", additionalProperties: ambiguousNullOneOf, properties: { mode: { type: "string" } } },
        },
      ),
      policy,
    ).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!spec) throw new Error("expected fullReplaceProjection");

    // Ambiguous oneOf (null matches 2 branches) emits neither preserveNull nor overridePreserveNull and strips null at runtime
    expect(spec.fieldRules.mode?.preserveNull).toBeUndefined();
    expect(spec.fieldRules.mode?.overridePreserveNull).toBeUndefined();
    // Disjoint oneOf (null matches 1 branch) emits overridePreserveNull and forwards null at runtime
    expect(spec.fieldRules.clean?.preserveNull).toBeUndefined();
    expect(spec.fieldRules.clean?.overridePreserveNull).toBe(true);
    // Object subkey with ambiguous oneOf does not emit nullableSubkeys/overrideNullableSubkeys; disjoint subkey does
    expect(spec.fieldRules.closedObj?.nullableSubkeys).toBeUndefined();
    expect(spec.fieldRules.closedObj?.overrideNullableSubkeys).toEqual(["ok"]);
    // Open object additionalProperties with ambiguous oneOf does not emit overridePreserveNullSubkeys
    expect(spec.fieldRules.openObj?.preserveNullSubkeys).toBeUndefined();
    expect(spec.fieldRules.openObj?.overridePreserveNullSubkeys).toBeUndefined();

    const projected = projectFullReplaceSettings({
      liveRaw: { mode: "fast", clean: "v1", closedObj: { mode: "a", ok: "b" }, openObj: { mode: "x" } },
      overrides: { mode: null, clean: null, closedObj: { mode: null, ok: null }, openObj: { extra: null } },
      spec,
      mergeableKeys: new Set(["closedObj", "openObj"]),
    });
    expect(projected.outgoing).toEqual({ clean: null, closedObj: { ok: null }, openObj: { mode: "x" } });
    expect(projected.clearedKeys).toEqual(["closedObj", "mode"]);

    // OAS 3.0 outer nullable: true without a branch accepting null does NOT bypass oneOf;
    // only a oneOf where exactly one branch itself accepts null preserves null on the projected request.
    const oas30Spec = compileWithForge(
      makeDoc(
        "3.0.3",
        { single: { type: "string" }, wrapped: { type: "string" }, nullableBranch: { type: "string" }, ambig30: { type: "string" } },
        {
          single: { nullable: true, oneOf: [{ type: "string" }] },
          wrapped: { nullable: true, oneOf: [{ type: "string" }, { type: "integer" }] },
          nullableBranch: { nullable: true, oneOf: [{ type: "string", nullable: true }, { type: "integer" }] },
          ambig30: { oneOf: [{ type: "string", nullable: true }, { enum: [null, 5] }] },
        },
      ),
      policy,
    ).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!oas30Spec) throw new Error("expected fullReplaceProjection");
    expect(oas30Spec.fieldRules.single?.preserveNull).toBeUndefined();
    expect(oas30Spec.fieldRules.single?.overridePreserveNull).toBeUndefined();
    expect(oas30Spec.fieldRules.wrapped?.preserveNull).toBeUndefined();
    expect(oas30Spec.fieldRules.wrapped?.overridePreserveNull).toBeUndefined();
    expect(oas30Spec.fieldRules.nullableBranch?.overridePreserveNull).toBe(true);
    expect(oas30Spec.fieldRules.ambig30?.preserveNull).toBeUndefined();
    expect(oas30Spec.fieldRules.ambig30?.overridePreserveNull).toBeUndefined();

    const oas30Projected = projectFullReplaceSettings({
      liveRaw: { single: "a", wrapped: "b", nullableBranch: "c", ambig30: "d" },
      overrides: { single: null, wrapped: null, nullableBranch: null, ambig30: null },
      spec: oas30Spec,
    });
    expect(oas30Projected.outgoing).toEqual({ nullableBranch: null });
    expect(oas30Projected.clearedKeys).toEqual(["ambig30", "single", "wrapped"]);
  });

  it("intersects overlapping allOf property, items, additionalProperties, and enum constraints in stateMapping (Pass 7 Finding 3)", () => {
    const makeDoc = (
      readProps: Record<string, unknown>,
      writeSchema: Record<string, unknown>,
    ): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "AllOf Intersection API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: readProps } } },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: writeSchema } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "test-allof-intersection",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets", slice: "widgets", methodName: "getWidget", semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadWidget",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" },
          delivery: "continue-with-simulation", risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false, dataExposure: "content" },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] },
          },
        },
      },
    });

    const writeAllOfRestricted = {
      allOf: [
        { type: "object", properties: { mode: { enum: ["safe"] } } },
        { type: "object", properties: { mode: { type: "string" } } },
      ],
    };
    // Read allows "other", but first allOf branch restricts write mode to enum ["safe"] -> MUST reject (no last-wins)
    expect(() => compileWithForge(makeDoc({ mode: { enum: ["other"] } }, writeAllOfRestricted), policy)).toThrow(
      /field "mode" has incompatible read\/write OpenAPI schemas/,
    );
    // Read restricted to enum ["safe"] satisfies both branches -> compiles cleanly
    const ok = compileWithForge(makeDoc({ mode: { enum: ["safe"] } }, writeAllOfRestricted), policy);
    expect(ok.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["mode"]);

    // Overlapping allOf array items: first branch restricts item enum, second widens to string -> rejects wider read items
    const writeItemsAllOf = {
      allOf: [
        { type: "object", properties: { tags: { type: "array", items: { enum: ["prod"] } } } },
        { type: "object", properties: { tags: { type: "array", items: { type: "string" } } } },
      ],
    };
    expect(() => compileWithForge(makeDoc({ tags: { type: "array", items: { type: "string" } } }, writeItemsAllOf), policy)).toThrow(
      /field "tags" has incompatible read\/write OpenAPI schemas/,
    );
    expect(
      compileWithForge(makeDoc({ tags: { type: "array", items: { enum: ["prod"] } } }, writeItemsAllOf), policy)
        .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["tags"]);

    // Disjoint allOf enums produce an unsatisfiable schema and fail closed
    const writeDisjointEnum = {
      allOf: [
        { type: "object", properties: { mode: { enum: ["a"] } } },
        { type: "object", properties: { mode: { enum: ["b"] } } },
      ],
    };
    expect(() => compileWithForge(makeDoc({ mode: { enum: ["a"] } }, writeDisjointEnum), policy)).toThrow(
      /field "mode" has incompatible read\/write OpenAPI schemas/,
    );

    // Overlapping additionalProperties false + schema fails closed when read allows arbitrary string map
    const writeAdditionalFalse = {
      allOf: [
        { type: "object", properties: { meta: { type: "object", additionalProperties: false } } },
        { type: "object", properties: { meta: { type: "object", additionalProperties: { type: "string" } } } },
      ],
    };
    expect(() => compileWithForge(makeDoc({ meta: { type: "object", additionalProperties: { type: "string" } } }, writeAdditionalFalse), policy)).toThrow(
      /field "meta" has incompatible read\/write OpenAPI schemas/,
    );
  });

  it("rejects optional read-side nested fields when write-side requires them inside objects (Pass 8 Finding 3)", () => {
    const policy = defineGatekeeperPolicy({
      overlay: "nested-required-compat",
      slices: {
        widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "per-resource-probe" },
      },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets", slice: "widgets", methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadWidget",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" },
          delivery: "continue-with-simulation", risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false, dataExposure: "content" },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] },
          },
        },
      },
    });
    const makeDoc = (readOptionsRequired?: string[]): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "Nested Required API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          properties: {
                            options: {
                              type: "object",
                              ...(readOptionsRequired ? { required: readOptionsRequired } : {}),
                              properties: { enabled: { type: "boolean" } },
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
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      options: {
                        type: "object",
                        required: ["enabled"],
                        properties: { enabled: { type: "boolean" } },
                      },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });

    // Optional read-side `options.enabled` must fail closed against required write-side `options.enabled`
    expect(() => compileWithForge(makeDoc(), policy)).toThrow(
      /field "options" has incompatible read\/write OpenAPI schemas/,
    );
    // Once read-side guarantees `options.enabled` as required, compilation succeeds cleanly
    const compiled = compileWithForge(makeDoc(["enabled"]), policy);
    expect(compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["options"]);
  });

  it("enforces branch-specific required fields in full-replace request oneOf schemas (Pass 9 Finding 3)", () => {
    const makePolicy = (managedFields: readonly string[]) =>
      defineGatekeeperPolicy({
        overlay: "branch-required-compat",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "per-resource-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "widgets",
            slice: "widgets",
            methodName: "getSettings",
            semantics: { access: "read", dataExposure: "metadata" },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "widgets",
            slice: "widgets",
            methodName: "uploadWidget",
            semantics: { access: "write", dataExposure: "content" },
            actionKind: { tag: "widget_upload", label: "Upload Widget" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false, dataExposure: "content" },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields },
            },
          },
        },
      });
    const makeDoc = (readOneOf?: readonly Record<string, unknown>[]): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "Branch Required API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                        primaryTarget: { type: "string" },
                        fallbackTarget: { type: "string" },
                      },
                      required: ["name"],
                      ...(readOneOf ? { oneOf: readOneOf } : {}),
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      primaryTarget: { type: "string" },
                      fallbackTarget: { type: "string" },
                    },
                    oneOf: [{ required: ["primaryTarget"] }, { required: ["fallbackTarget"] }],
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });

    // Neither primaryTarget nor fallbackTarget is guaranteed by readSchema or managedFields -> must reject
    expect(() => compileWithForge(makeDoc(), makePolicy([]))).toThrow(
      /branch requirements \(fallbackTarget, primaryTarget\) are not guaranteed to be preserved/,
    );
    // Managing only primaryTarget leaves fallbackTarget auto-carried, so both oneOf branches could still match -> fail closed (Pass 15 Finding 4)
    expect(() => compileWithForge(makeDoc(), makePolicy(["primaryTarget"]))).toThrow(
      /oneOf branches are not guaranteed to match exclusively/,
    );
    // Overlapping oneOf branches requiring different managed keys fail closed unless branches are schema-disjoint
    expect(() => compileWithForge(makeDoc(), makePolicy(["primaryTarget", "fallbackTarget"]))).toThrow(
      /oneOf branches are not guaranteed to match exclusively/,
    );
    // Disjoint oneOf branches (each forbids the other key via additionalProperties: false) with both keys in managedFields compile cleanly
    const disjointDoc = makeDoc();
    ((disjointDoc.paths as Record<string, Record<string, Record<string, Record<string, Record<string, Record<string, Record<string, unknown>>>>>>>)["/accounts/{account_id}/widgets/{widget_id}/versions"]!["post"]!["requestBody"]!["content"]!["application/json"]!["schema"]!["oneOf"] = [
      { required: ["primaryTarget"], properties: { name: { type: "string" }, primaryTarget: { type: "string" } }, additionalProperties: false },
      { required: ["fallbackTarget"], properties: { name: { type: "string" }, fallbackTarget: { type: "string" } }, additionalProperties: false },
    ]);
    const withManaged = compileWithForge(disjointDoc, makePolicy(["primaryTarget", "fallbackTarget"]));
    expect(withManaged.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.managedFields).toEqual(["fallbackTarget", "primaryTarget"]);
    // Overlapping oneOf branches without disjoint discriminators fail closed even with matching read oneOf (Pass 15 Finding 4)
    expect(() => compileWithForge(
      makeDoc([{ required: ["primaryTarget"] }, { required: ["fallbackTarget"] }]),
      makePolicy([]),
    )).toThrow(/oneOf branches are not guaranteed to match exclusively/);
  });

  it("rejects overlapping or subsumed oneOf branches even when all required keys are in managedFields (Pass 115 Finding 2)", () => {
    const makeOneOfDoc = (writeOneOf: readonly Record<string, unknown>[]): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "Managed OneOf Exclusivity API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["name"],
                      properties: { name: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["name"],
                    properties: { name: { type: "string" } },
                    oneOf: [...writeOneOf],
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makePolicy = (managedFields: readonly string[]) => defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadWidget", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false, dataExposure: "content" },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields },
          },
        },
      },
    });
    // Identical overlapping oneOf branches with managed required key still fail closed (Pass 115 Finding 2)
    expect(() => compileWithForge(
      makeOneOfDoc([
        { required: ["target"], properties: { target: { type: "string" } } },
        { required: ["target"], properties: { target: { type: "string" } } },
      ]),
      makePolicy(["target"]),
    )).toThrow(/oneOf branches are not guaranteed to match exclusively/);
    // Two overlapping oneOf branches requiring different managed keys also fail closed
    expect(() => compileWithForge(
      makeOneOfDoc([
        { required: ["a"], properties: { a: { type: "string" } } },
        { required: ["b"], properties: { b: { type: "string" } } },
      ]),
      makePolicy(["a", "b"]),
    )).toThrow(/oneOf branches are not guaranteed to match exclusively/);
    // Subsumed oneOf branches (second requires a superset of first's required keys) fail closed even when both keys are managed
    expect(() => compileWithForge(
      makeOneOfDoc([
        { required: ["target"], properties: { target: { type: "string" } } },
        { required: ["target", "extra"], properties: { target: { type: "string" }, extra: { type: "string" } } },
      ]),
      makePolicy(["target", "extra"]),
    )).toThrow(/oneOf branches are not guaranteed to match exclusively/);
    // Disjoint managed discriminator branches compile cleanly
    const discCompiled = compileWithForge(
      makeOneOfDoc([
        { required: ["kind"], properties: { kind: { const: "a" } } },
        { required: ["kind"], properties: { kind: { const: "b" } } },
      ]),
      makePolicy(["kind"]),
    );
    expect(discCompiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.managedFields).toEqual(["kind"]);
    // Closed-object branch forbidding extra separates from branch requiring extra
    const closedCompiled = compileWithForge(
      makeOneOfDoc([
        { required: ["target"], additionalProperties: false, properties: { name: { type: "string" }, target: { type: "string" } } },
        { required: ["target", "extra"], properties: { target: { type: "string" }, extra: { type: "string" } } },
      ]),
      makePolicy(["target", "extra"]),
    );
    expect(closedCompiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.managedFields).toEqual(["extra", "target"]);
  });

  it("validates stateMapping against transformedDoc after schemaTransforms (Pass 10 Finding 3)", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Transformed StateMapping API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: {
                        name: { type: "string" },
                        quota: { type: "string" },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      quota: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      schemaTransforms: [
        {
          kind: "patchSchema",
          target: "$.paths['/accounts/{account_id}/widgets/{widget_id}/versions'].post.requestBody.content['application/json'].schema.properties.quota",
          update: { type: "integer" },
          description: "Change write-side quota from string to integer",
        },
      ],
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "Widgets",
          slice: "widgets",
          methodName: "uploadWidget",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false, dataExposure: "none" },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: [],
            },
          },
        },
      },
    });
    expect(() => compileWithForge(doc, policy)).toThrow(/field "quota" has incompatible read\/write OpenAPI schemas/);
  });

  it("rejects stricter destination schema constraints in stateMapping while accepting equal or looser ones (Pass 10 Finding 4)", () => {
    const makePair = (readProp: Record<string, unknown>, writeProp: Record<string, unknown>) => {
      const doc: RawOpenApiDocument = {
        openapi: "3.0.3",
        info: { title: "Constraint Compatibility API", version: "1.0.0" },
        paths: {
          "/accounts/{account_id}/widgets/{widget_id}/settings": {
            get: {
              operationId: "getSettings",
              parameters: [
                { name: "account_id", in: "path", required: true, schema: { type: "string" } },
                { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
              ],
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { type: "object", properties: { val: readProp } },
                    },
                  },
                },
              },
            },
          },
          "/accounts/{account_id}/widgets/{widget_id}/versions": {
            post: {
              operationId: "uploadWidget",
              parameters: [
                { name: "account_id", in: "path", required: true, schema: { type: "string" } },
                { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
              ],
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { val: writeProp } },
                  },
                },
              },
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
            },
          },
        },
      };
      const policy = defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "Widgets",
            slice: "widgets",
            methodName: "getSettings",
            semantics: { access: "read", dataExposure: "metadata" },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "Widgets",
            slice: "widgets",
            methodName: "uploadWidget",
            semantics: { access: "write", dataExposure: "content" },
            actionKind: { tag: "widget.upload", label: "Upload Widget" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false, dataExposure: "none" },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: {
                readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
                managedFields: [],
              },
            },
          },
        },
      });
      return { doc, policy };
    };

    // Stricter destination constraints must fail
    const incompatiblePairs: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ type: "integer", minimum: 1 }, { type: "integer", minimum: 10 }],
      [{ type: "integer", maximum: 100 }, { type: "integer", maximum: 50 }],
      [{ type: "number", minimum: 10 }, { type: "number", exclusiveMinimum: 10 }],
      [{ type: "number", maximum: 10 }, { type: "number", exclusiveMaximum: 10 }],
      [{ type: "integer" }, { type: "integer", multipleOf: 5 }],
      [{ type: "string", minLength: 1 }, { type: "string", minLength: 5 }],
      [{ type: "string", maxLength: 64 }, { type: "string", maxLength: 32 }],
      [{ type: "string" }, { type: "string", pattern: "^[a-z]+$" }],
      [{ type: "string" }, { type: "string", format: "uuid" }],
      [{ type: "array", items: { type: "string" }, minItems: 1 }, { type: "array", items: { type: "string" }, minItems: 2 }],
      [{ type: "array", items: { type: "string" }, maxItems: 10 }, { type: "array", items: { type: "string" }, maxItems: 5 }],
      [{ type: "array", items: { type: "string" } }, { type: "array", items: { type: "string" }, uniqueItems: true }],
      [{ type: "object", properties: { a: { type: "string" } }, minProperties: 1 }, { type: "object", properties: { a: { type: "string" } }, minProperties: 2 }],
      [{ type: "object", properties: { a: { type: "string" } }, maxProperties: 10 }, { type: "object", properties: { a: { type: "string" } }, maxProperties: 5 }],
    ];
    for (const [r, w] of incompatiblePairs) {
      const { doc, policy } = makePair(r, w);
      expect(() => compileWithForge(doc, policy)).toThrow(/field "val" has incompatible read\/write OpenAPI schemas/);
    }

    // Equal or looser destination constraints must compile cleanly
    const compatiblePairs: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ type: "integer", minimum: 10, maximum: 50 }, { type: "integer", minimum: 1, maximum: 100 }],
      [{ type: "number", exclusiveMinimum: 10, exclusiveMaximum: 50 }, { type: "number", minimum: 10, maximum: 50 }],
      [{ type: "integer", multipleOf: 5 }, { type: "integer", multipleOf: 5 }],
      [{ type: "string", minLength: 5, maxLength: 32, pattern: "^[a-z]+$", format: "email" }, { type: "string", minLength: 1, maxLength: 64, pattern: "^[a-z]+$", format: "email" }],
      [{ type: "array", items: { type: "string" }, minItems: 2, maxItems: 5 }, { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10 }],
      [{ type: "array", items: { type: "string" }, uniqueItems: true }, { type: "array", items: { type: "string" }, uniqueItems: true }],
      [{ type: "array", items: { type: "string" }, uniqueItems: true }, { type: "array", items: { type: "string" } }],
    ];
    for (const [r, w] of compatiblePairs) {
      const { doc, policy } = makePair(r, w);
      const compiled = compileWithForge(doc, policy);
      expect(compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["val"]);
    }
  });

  it("includes branch-only oneOf/anyOf fields in fullReplaceProjection instead of dropping them (Pass 12)", () => {
    const makeOneOfPair = (readResult: Record<string, unknown>, writeBody: Record<string, unknown>) => {
      const doc: RawOpenApiDocument = {
        openapi: "3.1.0",
        paths: {
          "/accounts/{account_id}/widgets/{widget_id}/settings": {
            get: {
              operationId: "getSettings",
              parameters: [
                { name: "account_id", in: "path", required: true, schema: { type: "string" } },
                { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
              ],
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { type: "object", required: ["result"], properties: { result: readResult } },
                    },
                  },
                },
              },
            },
          },
          "/accounts/{account_id}/widgets/{widget_id}/versions": {
            post: {
              operationId: "uploadWidget",
              parameters: [
                { name: "account_id", in: "path", required: true, schema: { type: "string" } },
                { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
              ],
              requestBody: {
                required: true,
                content: {
                  "application/json": { schema: writeBody },
                },
              },
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
            },
          },
        },
      };
      const policy = defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "Widgets",
            slice: "widgets",
            methodName: "getSettings",
            semantics: { access: "read", dataExposure: "metadata" },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "Widgets",
            slice: "widgets",
            methodName: "uploadWidget",
            semantics: { access: "write", dataExposure: "content" },
            actionKind: { tag: "widget.upload", label: "Upload Widget" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false, dataExposure: "none" },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: {
                readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
                managedFields: [],
              },
            },
          },
        },
      });
      return { doc, policy };
    };

    // 1. Branch-only `destination` in read oneOf and write oneOf (with disjoint mode discriminators) must be carried, not dropped or marked unreadable
    const branchRead = {
      oneOf: [
        { type: "object", properties: { mode: { type: "string", enum: ["direct"] } }, required: ["mode"] },
        { type: "object", properties: { mode: { type: "string", enum: ["routed"] }, destination: { type: "string" } }, required: ["mode"] },
      ],
    };
    const branchWrite = {
      oneOf: [
        { type: "object", properties: { mode: { type: "string", enum: ["direct"] } }, required: ["mode"] },
        { type: "object", properties: { mode: { type: "string", enum: ["routed"] }, destination: { type: "string" } }, required: ["mode"] },
      ],
    };
    const ok = compileWithForge(...Object.values(makeOneOfPair(branchRead, branchWrite)) as [RawOpenApiDocument, ReturnType<typeof defineGatekeeperPolicy>]);
    const proj = ok.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(proj?.autoCarryFields).toEqual(["destination", "mode"]);
    expect(proj?.unreadableWriteFields).toEqual([]);

    // 2. Branch-only read field absent from write must fail closed instead of being silently dropped
    const writeMissingDest = {
      type: "object",
      properties: { mode: { type: "string" } },
    };
    const missing = makeOneOfPair(branchRead, writeMissingDest);
    expect(() => compileWithForge(missing.doc, missing.policy)).toThrow(/read field "destination" is not marked readOnly and is absent from destination/);

    // 3. Branch-only read/write field with incompatible schema must fail closed
    const writeBadDest = {
      oneOf: [
        { type: "object", properties: { mode: { type: "string", enum: ["direct"] } } },
        { type: "object", properties: { mode: { type: "string", enum: ["routed"] }, destination: { type: "integer" } } },
      ],
    };
    const bad = makeOneOfPair(branchRead, writeBadDest);
    expect(() => compileWithForge(bad.doc, bad.policy)).toThrow(/field "destination" has incompatible read\/write OpenAPI schemas/);
  });

  it("compiles and strips declared read-only subkeys even on open destination objects (Pass 13)", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          properties: {
                            setting: {
                              type: "object",
                              properties: {
                                name: { type: "string" },
                                revision: { type: "integer", readOnly: true },
                              },
                              additionalProperties: true,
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
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      setting: {
                        type: "object",
                        properties: {
                          name: { type: "string" },
                        },
                        additionalProperties: true,
                      },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "Widgets",
          slice: "widgets",
          methodName: "uploadWidget",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false, dataExposure: "none" },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: [],
            },
          },
        },
      },
    });

    const compiled = compileWithForge(doc, policy);
    const proj = compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(proj?.autoCarryFields).toEqual(["setting"]);
    expect(proj?.fieldRules.setting?.allowedSubkeys).toBeUndefined();
    expect(proj?.fieldRules.setting?.readonlySubkeys).toEqual(["revision"]);

    // Projection strips declared read-only subkey while carrying writable + open additionalProperties
    const projected = projectFullReplaceSettings({
      liveRaw: { setting: { name: "a", revision: 7, custom: 42 } },
      overrides: {},
      spec: proj!,
    });
    expect(projected.outgoing).toEqual({ setting: { custom: 42, name: "a" } });
    expect(projected.changedKeys).toEqual([]);
    expect(projected.unmodeledDroppedKeys).toEqual([]);

    // Caller override attempting to set a declared read-only subkey fails closed
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { setting: { name: "a", revision: 7 } },
        overrides: { setting: { name: "b", revision: 8 } },
        spec: proj!,
      }),
    ).toThrow(/does not allow read-only subkey "revision"/);
  });

  it("rejects carry-forward rules when readOnly subkey stripping removes a required write subkey (Pass 14 Finding 3)", () => {
    const makePair = (readSchema: Record<string, unknown>, writeSchema: Record<string, unknown>) => {
      const doc: RawOpenApiDocument = {
        openapi: "3.1.0",
        paths: {
          "/accounts/{account_id}/widgets/{widget_id}/settings": {
            get: {
              operationId: "getSettings",
              parameters: [
                { name: "account_id", in: "path", required: true, schema: { type: "string" } },
                { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
              ],
              responses: {
                "200": {
                  description: "ok",
                    content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: readSchema } } } },
                },
              },
            },
          },
          "/accounts/{account_id}/widgets/{widget_id}/versions": {
            post: {
              operationId: "uploadWidget",
              parameters: [
                { name: "account_id", in: "path", required: true, schema: { type: "string" } },
                { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
              ],
              requestBody: {
                required: true,
                content: { "application/json": { schema: writeSchema } },
              },
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
            },
          },
        },
      };
      const policy = defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "widgets",
            slice: "widgets",
            methodName: "getSettings",
            semantics: { access: "read", dataExposure: "metadata" },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "widgets",
            slice: "widgets",
            methodName: "uploadWidget",
            semantics: { access: "write", dataExposure: "content" },
            actionKind: { tag: "widget.upload", label: "Upload Widget" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: {
                readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
                managedFields: [],
              },
            },
          },
        },
      });
      return { doc, policy };
    };

    // Case 1: read marks settings.id readOnly while write requires settings.id
    const directCase = makePair(
      {
        type: "object",
        properties: {
          settings: {
            type: "object",
            properties: {
              id: { type: "string", readOnly: true },
              name: { type: "string" },
            },
          },
        },
      },
      {
        type: "object",
        properties: {
          settings: {
            type: "object",
            required: ["id"],
            properties: {
              id: { type: "string" },
              name: { type: "string" },
            },
          },
        },
      },
    );
    expect(() => compileWithForge(directCase.doc, directCase.policy)).toThrow(/incompatible read\/write|strips required destination subkey/i);

    // Case 2: multi-branch union where read branch B marks `id` readOnly (matching write branch B)
    // while write branch A requires `id` -> stripping `id` across the rule would break write branch A
    const unionCase = makePair(
      {
        type: "object",
        properties: {
          settings: {
            oneOf: [
              {
                type: "object",
                required: ["id", "mode"],
                properties: { id: { type: "string" }, mode: { const: "a" } },
                additionalProperties: false,
              },
              {
                type: "object",
                required: ["mode"],
                properties: { id: { type: "string", readOnly: true }, mode: { const: "b" } },
              },
            ],
          },
        },
      },
      {
        type: "object",
        properties: {
          settings: {
            oneOf: [
              {
                type: "object",
                required: ["id", "mode"],
                properties: { id: { type: "string" }, mode: { const: "a" } },
              },
              {
                type: "object",
                required: ["mode"],
                properties: { mode: { const: "b" } },
              },
            ],
          },
        },
      },
    );
    expect(() => compileWithForge(unionCase.doc, unionCase.policy)).toThrow(/strips required destination subkey\(s\) \(id\)/);
  });

  it("enforces OpenAPI const constraints in state-mapping forward compatibility (Pass 14 Finding 4)", () => {
    const makePair = (readProp: Record<string, unknown>, writeProp: Record<string, unknown>) => {
      const doc: RawOpenApiDocument = {
        openapi: "3.1.0",
        paths: {
          "/accounts/{account_id}/widgets/{widget_id}/settings": {
            get: {
              operationId: "getSettings",
              parameters: [
                { name: "account_id", in: "path", required: true, schema: { type: "string" } },
                { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
              ],
              responses: {
                "200": {
                  description: "ok",
                  content: {
                    "application/json": {
                      schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { env: readProp } } } },
                    },
                  },
                },
              },
            },
          },
          "/accounts/{account_id}/widgets/{widget_id}/versions": {
            post: {
              operationId: "uploadWidget",
              parameters: [
                { name: "account_id", in: "path", required: true, schema: { type: "string" } },
                { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
              ],
              requestBody: {
                required: true,
                content: { "application/json": { schema: { type: "object", properties: { env: writeProp } } } },
              },
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
            },
          },
        },
      };
      const policy = defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "widgets",
            slice: "widgets",
            methodName: "getSettings",
            semantics: { access: "read", dataExposure: "metadata" },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "widgets",
            slice: "widgets",
            methodName: "uploadWidget",
            semantics: { access: "write", dataExposure: "content" },
            actionKind: { tag: "widget.upload", label: "Upload Widget" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: {
                readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
                managedFields: [],
              },
            },
          },
        },
      });
      return { doc, policy };
    };

    // Unconstrained string read cannot carry into write const: "production"
    const wideRead = makePair({ type: "string" }, { const: "production" });
    expect(() => compileWithForge(wideRead.doc, wideRead.policy)).toThrow(/incompatible read\/write/i);

    // Mismatched read const: "staging" cannot carry into write const: "production"
    const mismatchConst = makePair({ const: "staging" }, { const: "production" });
    expect(() => compileWithForge(mismatchConst.doc, mismatchConst.policy)).toThrow(/incompatible read\/write/i);

    // Read enum wider than write const fails
    const wideEnum = makePair({ enum: ["staging", "production"] }, { const: "production" });
    expect(() => compileWithForge(wideEnum.doc, wideEnum.policy)).toThrow(/incompatible read\/write/i);

      // Identical const or read const subset of write enum succeeds
      const sameConst = makePair({ const: "production" }, { const: "production" });
      expect(compileWithForge(sameConst.doc, sameConst.policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["env"]);
      const constToEnum = makePair({ const: "production" }, { enum: ["staging", "production"] });
      expect(compileWithForge(constToEnum.doc, constToEnum.policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["env"]);
    });

    it("rejects carry-forward fullReplace when read supplies fields matching multiple write oneOf branches (Pass 15 Finding 4)", () => {
      const makeDoc = (writeKind: "oneOf" | "anyOf"): RawOpenApiDocument => ({
        openapi: "3.1.0",
        paths: {
          "/accounts/{account_id}/widgets/{widget_id}/settings": {
            get: {
              operationId: "getSettings",
              parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { primary: { type: "string" }, fallback: { type: "string" } }, required: ["primary", "fallback"] } } } } } } },
            },
          },
          "/accounts/{account_id}/widgets/{widget_id}/versions": {
            post: {
              operationId: "uploadWidget",
              parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
              requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { primary: { type: "string" }, fallback: { type: "string" } }, [writeKind]: [{ required: ["primary"] }, { required: ["fallback"] }] } } } },
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
            },
          },
        },
      });
      const makePolicy = (managedFields: readonly string[]) => defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "Widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "Widgets", slice: "widgets", methodName: "uploadWidget", semantics: { access: "write", dataExposure: "content" },
            actionKind: { tag: "widget.upload", label: "Upload Widget" }, delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields } },
          },
        },
      });
      // Read supplies BOTH primary and fallback -> violates write oneOf exclusivity; must fail closed unless explicitly mapped
      expect(() => compileWithForge(makeDoc("oneOf"), makePolicy([]))).toThrow(/oneOf branches are not guaranteed to match exclusively/);
      // Overlapping oneOf branches requiring different managed keys still fail closed unless schema-disjoint
      expect(() => compileWithForge(makeDoc("oneOf"), makePolicy(["primary", "fallback"]))).toThrow(/oneOf branches are not guaranteed to match exclusively/);
      // Disjoint oneOf branches (additionalProperties: false) with explicit managedFields compile cleanly
      const disjointOneOfDoc = makeDoc("oneOf");
      ((disjointOneOfDoc.paths as Record<string, Record<string, Record<string, Record<string, Record<string, Record<string, Record<string, unknown>>>>>>>)["/accounts/{account_id}/widgets/{widget_id}/versions"]!["post"]!["requestBody"]!["content"]!["application/json"]!["schema"]!["oneOf"] = [
        { required: ["primary"], properties: { primary: { type: "string" } }, additionalProperties: false },
        { required: ["fallback"], properties: { fallback: { type: "string" } }, additionalProperties: false },
      ]);
      expect(compileWithForge(disjointOneOfDoc, makePolicy(["primary", "fallback"])).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.managedFields).toEqual(["fallback", "primary"]);
      // Inclusive anyOf allows both branches to match simultaneously, while conditionally required keys must be declared in managedFields
      expect(() => compileWithForge(makeDoc("anyOf"), makePolicy([]))).toThrow(/conditionally required across destination/);
      expect(compileWithForge(makeDoc("anyOf"), makePolicy(["primary", "fallback"])).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.managedFields).toEqual(["fallback", "primary"]);
    });

    it("rejects nested field schemas matching multiple branches of a nested write oneOf (Pass 16 Finding 2)", () => {
      const makeNestedDoc = (readField: Record<string, unknown>, writeField: Record<string, unknown>): RawOpenApiDocument => ({
        openapi: "3.1.0",
        paths: {
          "/accounts/{account_id}/widgets/{widget_id}/settings": {
            get: {
              operationId: "getSettings",
              parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { threshold: readField } } } } } } } },
            },
          },
          "/accounts/{account_id}/widgets/{widget_id}/versions": {
            post: {
              operationId: "uploadWidget",
              parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
              requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { threshold: writeField } } } } },
              responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
            },
          },
        },
      });
      const policy = defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "Widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "Widgets", slice: "widgets", methodName: "uploadWidget", semantics: { access: "write", dataExposure: "content" },
            actionKind: { tag: "widget.upload", label: "Upload Widget" }, delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] } },
          },
        },
      });
      // Integer read value matches BOTH `number` and `integer` branches of write `oneOf` -> must fail closed
      expect(() => compileWithForge(makeNestedDoc({ type: "integer" }, { oneOf: [{ type: "number" }, { type: "integer" }] }), policy)).toThrow(/incompatible read\/write/i);
      // Inclusive `anyOf` with identical branches compiles cleanly
      expect(compileWithForge(makeNestedDoc({ type: "integer" }, { anyOf: [{ type: "number" }, { type: "integer" }] }), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["threshold"]);
      // Disjoint `oneOf` (`string` vs `integer`) matches uniquely -> compiles cleanly
    expect(compileWithForge(makeNestedDoc({ type: "integer" }, { oneOf: [{ type: "string" }, { type: "integer" }] }), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["threshold"]);
    // Pass 70 Finding 3: nested `anyOf` inside `oneOf` preserves group boundaries (source `"a"` matches both inner `anyOf` branches but only one outer `oneOf` branch)
    expect(compileWithForge(makeNestedDoc({ const: "a" }, { oneOf: [{ anyOf: [{ enum: ["a", "b"] }, { enum: ["a", "c"] }] }, { type: "number" }] }), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["threshold"]);
    // Nested `oneOf` inside `anyOf` compiles when the outer `anyOf` allows multiple matches and the inner `oneOf` is exclusive
    expect(compileWithForge(makeNestedDoc({ const: "a" }, { anyOf: [{ oneOf: [{ type: "string" }, { type: "number" }] }, { enum: ["a", "b"] }] }), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["threshold"]);
    // Outer `oneOf` still fails closed when a second outer branch also matches `"a"`
    expect(() => compileWithForge(makeNestedDoc({ const: "a" }, { oneOf: [{ anyOf: [{ enum: ["a", "b"] }, { enum: ["a", "c"] }] }, { enum: ["a", "d"] }] }), policy)).toThrow(/incompatible read\/write/i);
    // Inner `oneOf` inside `anyOf` still fails closed when the only matching `anyOf` branch violates its inner `oneOf`
    expect(() => compileWithForge(makeNestedDoc({ type: "integer" }, { anyOf: [{ oneOf: [{ type: "number" }, { type: "integer" }] }, { type: "boolean" }] }), policy)).toThrow(/incompatible read\/write/i);
  });

  it("preserves nested oneOf/anyOf groups at top-level requestBody fullReplace (Pass 70 Finding 3)", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: { operationId: "getSettings", parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", required: ["a", "b", "mode"], properties: { a: { type: "string" }, b: { type: "string" }, mode: { const: "ab" } } } } } } } } } },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { a: { type: "string" }, b: { type: "string" }, c: { type: "string" }, mode: { type: "string" } },
                    oneOf: [
                      { anyOf: [{ required: ["a"] }, { required: ["b"] }] },
                      { required: ["c"], properties: { mode: { const: "c" } } },
                    ],
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "Widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "Widgets", slice: "widgets", methodName: "uploadWidget", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: ["a", "b"] } },
        },
      },
    });
    const unmanagedPolicy = defineGatekeeperPolicy({
      ...policy,
      operations: {
        ...policy.operations,
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          ...policy.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] } },
        },
      },
    });
    expect(() => compileWithForge(doc, unmanagedPolicy)).toThrow(/conditionally required across destination/);
    expect(compileWithForge(doc, policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["mode"]);
  });

  it("rejects unmanaged conditionally required fields across matched write branches and marks all-matched required fields", () => {
    const makeDiscriminatedDoc = (readResultSchema: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: readResultSchema } } } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    oneOf: [
                      { type: "object", required: ["kind", "value"], properties: { kind: { const: "a" }, value: { type: "string" } }, additionalProperties: false },
                      { type: "object", required: ["kind"], properties: { kind: { const: "b" } }, additionalProperties: false },
                    ],
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makePolicy = (managedFields: readonly string[]) => defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "Widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "Widgets", slice: "widgets", methodName: "uploadWidget", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields } },
        },
      },
    });
    const dualReadDoc = makeDiscriminatedDoc({
      oneOf: [
        { type: "object", required: ["kind", "value"], properties: { kind: { const: "a" }, value: { type: "string" } }, additionalProperties: false },
        { type: "object", required: ["kind"], properties: { kind: { const: "b" } }, additionalProperties: false },
      ],
    });
    // Both write branches match; `value` is only required on branch "a", so leaving it unmanaged must fail closed
    expect(() => compileWithForge(dualReadDoc, makePolicy([]))).toThrow(/field "value" is conditionally required across destination/);
    // Declaring `value` in managedFields compiles cleanly and still marks `kind` required
    const managedProj = compileWithForge(dualReadDoc, makePolicy(["value"])).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(managedProj?.autoCarryFields).toEqual(["kind"]);
    expect(managedProj?.fieldRules["kind"]?.required).toBe(true);
    // When read only matches branch "a", both `kind` and `value` are required across all matched write branches and clearing `value` fails at runtime
    const branchAReadDoc = makeDiscriminatedDoc({ type: "object", required: ["kind", "value"], properties: { kind: { const: "a" }, value: { type: "string" } }, additionalProperties: false });
    const branchAProj = compileWithForge(branchAReadDoc, makePolicy([])).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(branchAProj).toBeDefined();
    expect(branchAProj?.autoCarryFields).toEqual(["kind", "value"]);
    expect(branchAProj?.fieldRules["kind"]?.required).toBe(true);
    expect(branchAProj?.fieldRules["value"]?.required).toBe(true);
    expect(() => projectFullReplaceSettings({ liveRaw: { kind: "a", value: "v1" }, overrides: { value: null }, spec: branchAProj! })).toThrow(/required and cannot be cleared/);
  });

  it("rejects incompatible undeclared destination properties on open response objects (Pass 17 Finding 3)", () => {
    const makeOpenDoc = (readSchema: Record<string, unknown>, writeSchema: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: { operationId: "getSettings", parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { config: readSchema } } } } } } } } },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: { operationId: "uploadWidget", parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { config: writeSchema } } } } }, responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } } },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0", slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadWidget", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false }, autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] } },
        },
      },
    });
    const dest = { type: "object", properties: { name: { type: "string" }, retries: { type: "integer" } } };
    const narrowDest = { type: "object", additionalProperties: { type: "integer" }, properties: { name: { type: "string" } } };
    expect(() => compileWithForge(makeOpenDoc({ type: "object", additionalProperties: true, properties: { name: { type: "string" } } }, dest), policy)).toThrow(/incompatible read\/write/i);
    // Pass 19 Finding 3: omitted additionalProperties is unrestricted even when properties are declared
    expect(() => compileWithForge(makeOpenDoc({ type: "object", properties: { name: { type: "string" } } }, dest), policy)).toThrow(/incompatible read\/write/i);
    expect(() => compileWithForge(makeOpenDoc({ type: "object", properties: { name: { type: "string" } } }, narrowDest), policy)).toThrow(/incompatible read\/write/i);
    expect(() => compileWithForge(makeOpenDoc({ type: "object", properties: { name: { type: "string" } } }, { type: "object", additionalProperties: false, properties: { name: { type: "string" } } }), policy)).toThrow(/incompatible read\/write/i);
    expect(() => compileWithForge(makeOpenDoc({ type: "object", additionalProperties: { type: "string" }, properties: { name: { type: "string" } } }, dest), policy)).toThrow(/incompatible read\/write/i);
    expect(compileWithForge(makeOpenDoc({ type: "object", additionalProperties: { type: "integer" }, properties: { name: { type: "string" } } }, dest), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["config"]);
    expect(compileWithForge(makeOpenDoc({ type: "object", additionalProperties: false, properties: { name: { type: "string" } } }, dest), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["config"]);

    // Pass 19 Finding 2: open objects with declared non-nullable subkeys emit nonNullableSubkeys so clearing a named subkey omits it while keeping siblings and undeclared null extras
    const openLimitsSchema = { type: "object", properties: { cpu_ms: { type: "integer" }, subrequests: { type: "integer" } } };
    const openLimitsProj = compileWithForge(makeOpenDoc(openLimitsSchema, openLimitsSchema), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!openLimitsProj) throw new Error("expected fullReplaceProjection");
    expect(openLimitsProj.fieldRules.config).toMatchObject({ preserveNullSubkeys: true, nonNullableSubkeys: ["cpu_ms", "subrequests"] });
    const projectedOpenLimits = projectFullReplaceSettings({
      liveRaw: { config: { cpu_ms: 50, subrequests: 100, custom_extra: null } },
      overrides: { config: { cpu_ms: null } },
      spec: openLimitsProj,
      mergeableKeys: new Set(["config"]),
    });
    expect(projectedOpenLimits.outgoing).toEqual({ config: { custom_extra: null, subrequests: 100 } });
    expect(projectedOpenLimits.changedKeys).toEqual(["config"]);
    expect(projectedOpenLimits.clearedKeys).toEqual(["config"]);
  });

  it("merges OpenAPI 3.1 constraints and keywords adjacent to $ref in stateMapping (Pass 20 Finding 2)", () => {
    const makeRefDoc = (readField: Record<string, unknown>, writeField: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "Ref Sibling API", version: "1.0.0" },
      components: {
        schemas: {
          Label: { type: "string" },
        },
      },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { label: readField } } } } } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { label: writeField } } } } },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0", slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadWidget", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false }, autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] } },
        },
      },
    });
    // Unconstrained $ref read vs $ref + minLength: 3 write must fail closed
    expect(() =>
      compileWithForge(makeRefDoc({ $ref: "#/components/schemas/Label" }, { $ref: "#/components/schemas/Label", minLength: 3 }), policy),
    ).toThrow(/incompatible read\/write/i);
    // Matching or stricter read $ref sibling constraints compile cleanly
    const compiled = compileWithForge(
      makeRefDoc({ $ref: "#/components/schemas/Label", minLength: 5 }, { $ref: "#/components/schemas/Label", minLength: 3 }),
      policy,
    );
    expect(compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["label"]);
    // Contradictory type sibling next to $ref fails closed
    expect(() =>
      compileWithForge(makeRefDoc({ $ref: "#/components/schemas/Label" }, { $ref: "#/components/schemas/Label", type: "null" }), policy),
    ).toThrow(/unsatisfiable|incompatible/i);
  });

  it("ignores $ref sibling constraints under OpenAPI 3.0.x while preserving them under OpenAPI 3.1+ (Pass 104 Finding 2)", () => {
    const makeTagsDoc = (openapi: string, readTags: Record<string, unknown>, writeTags: Record<string, unknown>): RawOpenApiDocument => ({
      openapi, info: { title: "Ref Sibling Version API", version: "1.0.0" },
      components: { schemas: { Tags: { type: "array", items: { type: "string" } } } },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", properties: { tags: readTags } } } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { tags: writeTags } } } } },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0", slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadWidget", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false }, autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] } },
        },
      },
    });
    // Under OpenAPI 3.0.3, sibling `maxItems: 1` next to `$ref` on the read schema is ignored by the spec -> read array is unconstrained, so write `maxItems: 1` MUST fail closed!
    expect(() =>
      compileWithForge(
        makeTagsDoc("3.0.3", { $ref: "#/components/schemas/Tags", maxItems: 1 }, { type: "array", items: { type: "string" }, maxItems: 1 }),
        policy,
      ),
    ).toThrow(/incompatible read\/write/i);
    // Under OpenAPI 3.0.3, an ignored sibling `maxItems: 1` next to `$ref` on the write schema is also ignored (so unconstrained read -> unconstrained ref compiles cleanly).
    const compiled30 = compileWithForge(
      makeTagsDoc("3.0.3", { $ref: "#/components/schemas/Tags" }, { $ref: "#/components/schemas/Tags", maxItems: 1 }),
      policy,
    );
    expect(compiled30.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["tags"]);
    // Under OpenAPI 3.1.0, sibling `maxItems: 1` next to `$ref` on the read schema IS active and satisfies write `maxItems: 1`.
    const compiled31 = compileWithForge(
      makeTagsDoc("3.1.0", { $ref: "#/components/schemas/Tags", maxItems: 1 }, { type: "array", items: { type: "string" }, maxItems: 1 }),
      policy,
    );
    expect(compiled31.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["tags"]);
  });

  it("validates inherited fields against the receiving destination branch additionalProperties schema (Pass 21 Finding 1)", () => {
    const makeBranchDoc = (readSchema: Record<string, unknown>, writeSchema: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.0.3", info: { title: "Branch AdditionalProps API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: readSchema } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: { required: true, content: { "application/json": { schema: writeSchema } } },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0", slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadWidget", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false }, autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] } },
        },
      },
    });
    // Carrying integer config into mode: "a" branch whose additionalProperties only accepts strings must fail closed
    const badRead = { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["a"] }, config: { type: "integer" } } };
    const branchedWrite = {
      anyOf: [
        { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["a"] } }, additionalProperties: { type: "string" } },
        { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["b"] }, config: { type: "integer" } } },
      ],
    };
    expect(() => compileWithForge(makeBranchDoc(badRead, branchedWrite), policy)).toThrow(/branch requirements.*not guaranteed to be preserved/i);

    // Compatible string config carried into mode: "a" branch with string additionalProperties compiles cleanly
    const goodRead = { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["a"] }, config: { type: "string" } } };
    const goodWrite = {
      anyOf: [
        { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["a"] } }, additionalProperties: { type: "string" } },
        { type: "object", required: ["mode"], properties: { mode: { type: "string", enum: ["b"] }, config: { type: "string" } } },
      ],
    };
    expect(
      compileWithForge(makeBranchDoc(goodRead, goodWrite), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["config", "mode"]);

    // oneOf branch with typed additionalProperties: { type: "string" } is disjoint from required integer config
    const oneOfRead = { type: "object", required: ["config"], properties: { config: { type: "integer" } } };
    const oneOfWrite = {
      oneOf: [
        { type: "object", properties: {}, additionalProperties: { type: "string" } },
        { type: "object", required: ["config"], properties: { config: { type: "integer" } } },
      ],
    };
    expect(
      compileWithForge(makeBranchDoc(oneOfRead, oneOfWrite), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["config"]);
  });

  it("checks minProperties after readOnly/subkey normalization (Pass 22 Finding 3)", () => {
    const makeMinPropsDoc = (
      readConfig: Record<string, unknown>,
      writeConfig: Record<string, unknown>,
      required: boolean,
    ): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "MinProperties API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", ...(required ? { required: ["config"] } : {}), properties: { config: readConfig } } } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: { required: true, content: { "application/json": { schema: { type: "object", ...(required ? { required: ["config"] } : {}), properties: { config: writeConfig } } } } },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadWidget",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] } },
        },
      },
    });

    // Required config with minProperties: 1 and readOnly status: { status: "ready" } normalizes to {} and violates write schema
    const roConfig = {
      type: "object",
      minProperties: 1,
      properties: { status: { type: "string", readOnly: true }, mode: { type: "string" } },
    };
    expect(() => compileWithForge(makeMinPropsDoc(roConfig, roConfig, true), policy)).toThrow(/minProperties/i);
    expect(() =>
      compileWithForge(makeMinPropsDoc({ ...roConfig, additionalProperties: false }, { ...roConfig, additionalProperties: false }, true), policy),
    ).toThrow(/minProperties/i);

    // Optional config with minProperties: 2 fails because stripping status from { status, mode } leaves { mode } (1 < 2, not omitted)
    const roMin2 = {
      type: "object",
      minProperties: 2,
      additionalProperties: false,
      properties: { status: { type: "string", readOnly: true }, mode: { type: "string" }, env: { type: "string" } },
    };
    expect(() => compileWithForge(makeMinPropsDoc(roMin2, roMin2, false), policy)).toThrow(/minProperties/i);

    // Optional config with minProperties: 1 compiles cleanly because empty {} is omitted via omitEmptyObject
    const optProj = compileWithForge(makeMinPropsDoc(roConfig, roConfig, false), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!optProj) throw new Error("expected fullReplaceProjection");
    expect(optProj.fieldRules.config?.omitEmptyObject).toBe(true);
    expect(projectFullReplaceSettings({ liveRaw: { config: { status: "ready" } }, overrides: {}, spec: optProj }).outgoing).toEqual({});
    expect(projectFullReplaceSettings({ liveRaw: { config: { status: "ready", mode: "fast" } }, overrides: {}, spec: optProj }).outgoing).toEqual({ config: { mode: "fast" } });

    // Required config with a required writable subkey guarantees >= 1 surviving property
    const reqWritable = {
      type: "object",
      minProperties: 1,
      required: ["mode"],
      properties: { status: { type: "string", readOnly: true }, mode: { type: "string" } },
    };
    expect(
      compileWithForge(makeMinPropsDoc(reqWritable, reqWritable, true), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["config"]);

    // Required closed read config with minProperties: 2 and 1 strippable readOnly subkey satisfies write minProperties: 1
    expect(
      compileWithForge(makeMinPropsDoc(roMin2, { ...roMin2, minProperties: 1 }, true), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["config"]);

    // Pass 54 Finding 2: optional named-property object without minProperties or required subkeys preserves explicit `{}`
    const emptyAccepting = {
      type: "object",
      additionalProperties: false,
      properties: { mode: { type: "string" }, env: { type: "string" } },
    };
    const emptyAcceptingProj = compileWithForge(
      makeMinPropsDoc(emptyAccepting, emptyAccepting, false),
      policy,
    ).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!emptyAcceptingProj) throw new Error("expected fullReplaceProjection");
    expect(emptyAcceptingProj.fieldRules.config?.omitEmptyObject).toBeUndefined();
    const liveEmpty = projectFullReplaceSettings({ liveRaw: { config: {} }, overrides: {}, spec: emptyAcceptingProj });
    expect(liveEmpty.outgoing).toEqual({ config: {} });
    expect(liveEmpty.changedKeys).toEqual([]);
    const overrideEmpty = projectFullReplaceSettings({ liveRaw: { config: { mode: "fast" } }, overrides: { config: {} }, spec: emptyAcceptingProj });
    expect(overrideEmpty.outgoing).toEqual({ config: {} });
    expect(overrideEmpty.changedKeys).toEqual(["config"]);
    expect(overrideEmpty.clearedKeys).toEqual([]);

    // Pass 56 Finding 2: union write schemas only set omitEmptyString when NO satisfiable destination branch accepts ""
    const emptyAcceptingUnion = { anyOf: [{ const: "" }, { type: "string", minLength: 1 }] };
    const unionAcceptingProj = compileWithForge(makeMinPropsDoc(emptyAcceptingUnion, emptyAcceptingUnion, false), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!unionAcceptingProj) throw new Error("expected fullReplaceProjection");
    expect(unionAcceptingProj.fieldRules.config?.omitEmptyString).toBeUndefined();
    const keptEmpty = projectFullReplaceSettings({ liveRaw: { config: "" }, overrides: {}, spec: unionAcceptingProj });
    expect(keptEmpty.outgoing).toEqual({ config: "" });
    expect(keptEmpty.unmodeledDroppedKeys).toEqual([]);

    const nonEmptyUnion = { anyOf: [{ type: "string", enum: ["standard", "unbound"] }, { type: "string", minLength: 1 }] };
    const unionRejectingProj = compileWithForge(makeMinPropsDoc(nonEmptyUnion, nonEmptyUnion, false), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!unionRejectingProj) throw new Error("expected fullReplaceProjection");
    expect(unionRejectingProj.fieldRules.config?.omitEmptyString).toBe(true);
    expect(projectFullReplaceSettings({ liveRaw: { config: "" }, overrides: {}, spec: unionRejectingProj }).outgoing).toEqual({});

    const nullableNonEmpty = { anyOf: [{ type: "null" }, { type: "string", minLength: 1 }] };
    const nullableNonEmptyProj = compileWithForge(makeMinPropsDoc(nullableNonEmpty, nullableNonEmpty, false), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    if (!nullableNonEmptyProj) throw new Error("expected fullReplaceProjection");
    expect(nullableNonEmptyProj.fieldRules.config?.omitEmptyString).toBe(true);
    expect(nullableNonEmptyProj.fieldRules.config?.preserveNull).toBe(true);
  });

  it("rejects nested readOnly properties below top-level subkey depth in full-replace auto-carry (Pass 23 Finding 2)", () => {
    const makeNestedDoc = (readConfig: Record<string, unknown>, writeConfig: Record<string, unknown>) => ({
      openapi: "3.1.0",
      info: { title: "NestedReadOnlyAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { config: readConfig } } } } } },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object", properties: { config: writeConfig } } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets", slice: "widgets", methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "Widgets", slice: "widgets", methodName: "uploadVersion",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] },
          },
        },
      },
    });

    // Nested readOnly on inner.status (depth 1) cannot be stripped by shallow readonlySubkeys -> rejected
    const nestedObj = {
      type: "object",
      properties: {
        inner: { type: "object", properties: { status: { type: "string", readOnly: true }, mode: { type: "string" } } },
      },
    };
    expect(() => compileWithForge(makeNestedDoc(nestedObj, nestedObj), policy)).toThrow(/incompatible read\/write|cannot carry/i);

    // Nested readOnly inside array items -> rejected
    const nestedArray = {
      type: "object",
      properties: {
        items: { type: "array", items: { type: "object", properties: { id: { type: "string", readOnly: true }, name: { type: "string" } } } },
      },
    };
    expect(() => compileWithForge(makeNestedDoc(nestedArray, nestedArray), policy)).toThrow(/incompatible read\/write|cannot carry/i);

    // Nested readOnly inside open additionalProperties -> rejected
    const nestedExtra = {
      type: "object",
      additionalProperties: { type: "object", properties: { computed: { type: "string", readOnly: true }, value: { type: "string" } } },
    };
    expect(() => compileWithForge(makeNestedDoc(nestedExtra, nestedExtra), policy)).toThrow(/incompatible read\/write|cannot carry/i);

    // Top-level readOnly subkey (depth 0) continues to compile cleanly and strip via readonlySubkeys
    const topLevelOnly = {
      type: "object",
      properties: { status: { type: "string", readOnly: true }, inner: { type: "object", properties: { mode: { type: "string" } } } },
    };
    const proj = compileWithForge(makeNestedDoc(topLevelOnly, topLevelOnly), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(proj?.autoCarryFields).toEqual(["config"]);
    expect(proj?.fieldRules.config?.readonlySubkeys).toEqual(["status"]);

    // Pass 47 Finding 3: shallow readOnly property present ONLY in readSchema is stripped via readonlySubkeys
    // across closed (additionalProperties: false), typed additionalProperties, and open write schemas,
    // while depth-1 nested readOnly properties in read-only extra fields remain rejected.
    const readWithExtraRo = {
      type: "object",
      properties: { created_on: { type: "string", readOnly: true }, mode: { type: "string" } },
      additionalProperties: false,
    };
    const writeClosed = {
      type: "object",
      properties: { mode: { type: "string" } },
      additionalProperties: false,
    };
    const closedProj = compileWithForge(makeNestedDoc(readWithExtraRo, writeClosed), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(closedProj?.autoCarryFields).toEqual(["config"]);
    expect(closedProj?.fieldRules.config?.readonlySubkeys).toEqual(["created_on"]);

    const writeTypedExtra = {
      type: "object",
      properties: { mode: { type: "string" } },
      additionalProperties: { type: "number" },
    };
    const typedExtraProj = compileWithForge(makeNestedDoc(readWithExtraRo, writeTypedExtra), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(typedExtraProj?.autoCarryFields).toEqual(["config"]);
    expect(typedExtraProj?.fieldRules.config?.readonlySubkeys).toEqual(["created_on"]);

    const writeOpen = {
      type: "object",
      properties: { mode: { type: "string" } },
    };
    const openProj = compileWithForge(makeNestedDoc(readWithExtraRo, writeOpen), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(openProj?.autoCarryFields).toEqual(["config"]);
    expect(openProj?.fieldRules.config?.readonlySubkeys).toEqual(["created_on"]);

    const readWithNestedExtraRo = {
      type: "object",
      properties: {
        mode: { type: "string" },
        meta: { type: "object", properties: { computed: { type: "string", readOnly: true } } },
      },
    };
    expect(() => compileWithForge(makeNestedDoc(readWithNestedExtraRo, writeOpen), policy)).toThrow(/incompatible read\/write|cannot carry/i);

    // Pass 52 Finding 2: a subkey marked readOnly ONLY on the destination write schema must NOT be
    // silently stripped as if it were server-read-only on the source schema.
    const readWritableRegion = {
      type: "object",
      properties: { mode: { type: "string" }, region: { type: "string" } },
      additionalProperties: false,
    };
    const writeReadOnlyRegion = {
      type: "object",
      properties: { mode: { type: "string" }, region: { type: "string", readOnly: true } },
      additionalProperties: false,
    };
    expect(() => compileWithForge(makeNestedDoc(readWritableRegion, writeReadOnlyRegion), policy)).toThrow(/incompatible read\/write/i);

    // Open read schema (additionalProperties: true) could also carry a live `region` subkey -> rejected.
    const readOpenForWriteRo = {
      type: "object",
      properties: { mode: { type: "string" } },
    };
    expect(() => compileWithForge(makeNestedDoc(readOpenForWriteRo, writeReadOnlyRegion), policy)).toThrow(/incompatible read\/write/i);

    // Closed read schema that does NOT declare `region` compiles with allowedSubkeys: ["mode"] and
    // NO readonlySubkeys: ["region"], so an undocumented live `region` is reported as unmodeledDroppedKeys.
    const readClosedNoRegion = {
      type: "object",
      properties: { mode: { type: "string" } },
      additionalProperties: false,
    };
    const closedWriteRoProj = compileWithForge(makeNestedDoc(readClosedNoRegion, writeReadOnlyRegion), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(closedWriteRoProj?.fieldRules.config?.allowedSubkeys).toEqual(["mode"]);
    expect(closedWriteRoProj?.fieldRules.config?.readonlySubkeys).toBeUndefined();
    const runtimeProj = projectFullReplaceSettings({
      liveRaw: { config: { mode: "active", region: "west" } },
      overrides: {},
      spec: closedWriteRoProj!,
    });
    expect(runtimeProj.outgoing).toEqual({ config: { mode: "active" } });
    expect(runtimeProj.unmodeledDroppedKeys).toEqual(["config.region"]);
  });

  it("preserves array order for uniqueItems-only schemas and rejects unverified prefixItems/tuple constraints (Pass 24 Findings 2 & 3)", () => {
    const makeArrDoc = (readField: Record<string, unknown>, writeField: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "ArraySemanticsAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { cols: readField } } } } } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { cols: writeField } } } } },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets", slice: "widgets", methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "Widgets", slice: "widgets", methodName: "uploadVersion",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] },
          },
        },
      },
    });

    // Finding 2: uniqueItems-only array does NOT emit isSetArray; reversing order is a real change and preserves order.
    const uniqueOnly = { type: "array", items: { type: "string" }, uniqueItems: true };
    const uniqueProj = compileWithForge(makeArrDoc(uniqueOnly, uniqueOnly), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(uniqueProj?.autoCarryFields).toEqual(["cols"]);
    expect(uniqueProj?.fieldRules.cols?.isSetArray).toBeUndefined();
    const reordered = projectFullReplaceSettings({
      liveRaw: { cols: ["title", "updatedAt"] },
      overrides: { cols: ["updatedAt", "title"] },
      spec: uniqueProj!,
    });
    expect(reordered.changedKeys).toEqual(["cols"]);
    expect(reordered.outgoing["cols"]).toEqual(["updatedAt", "title"]);

    // Finding 3: OpenAPI 3.1 prefixItems tuple constraints (on write or read) and items: false must be rejected.
    const plainStrings = { type: "array", items: { type: "string" } };
    const withPrefixItems = { type: "array", prefixItems: [{ const: "v1" }], items: { type: "string" } };
    expect(() => compileWithForge(makeArrDoc(plainStrings, withPrefixItems), policy)).toThrow(/incompatible read\/write|cannot carry/i);
    expect(() => compileWithForge(makeArrDoc(withPrefixItems, withPrefixItems), policy)).toThrow(/incompatible read\/write|cannot carry/i);
    expect(() => compileWithForge(makeArrDoc(plainStrings, { prefixItems: [{ const: "v1" }] }), policy)).toThrow(/incompatible read\/write|cannot carry/i);
    expect(() => compileWithForge(makeArrDoc(plainStrings, { type: "array", items: false }), policy)).toThrow(/incompatible read\/write|cannot carry/i);
    expect(() => compileWithForge(makeArrDoc(withPrefixItems, plainStrings), policy)).toThrow(/incompatible read\/write|cannot carry/i);
  });

  it("preserves closed-object additionalProperties constraints across allOf subschemas (Pass 25 Finding 1)", () => {
    const makeCfgDoc = (readCfg: Record<string, unknown>, writeCfg: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "ClosedAllOfAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                  content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { cfg: readCfg } } } } } },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object", properties: { cfg: writeCfg } } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "Widgets", slice: "widgets", methodName: "uploadVersion",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] },
          },
        },
      },
    });
    const readLabelRegion = {
      type: "object",
      properties: { label: { type: "string" }, region: { type: "string" } },
      additionalProperties: false,
    };
    const closedLabelOnly = { type: "object", properties: { label: { type: "string" } }, additionalProperties: false };
    const openRegionOnly = { type: "object", properties: { region: { type: "string" } } };

    // Extending a closed base via allOf in either order still rejects `region` under JSON Schema.
    expect(() => compileWithForge(makeCfgDoc(readLabelRegion, { allOf: [closedLabelOnly, openRegionOnly] }), policy)).toThrow(/incompatible read\/write/i);
    expect(() => compileWithForge(makeCfgDoc(readLabelRegion, { allOf: [openRegionOnly, closedLabelOnly] }), policy)).toThrow(/incompatible read\/write/i);

    // Requiring a key rejected by a closed sibling makes the intersection unsatisfiable, even for `{ label }` reads.
    expect(() =>
      compileWithForge(
        makeCfgDoc(closedLabelOnly, { allOf: [closedLabelOnly, { type: "object", properties: { region: { type: "string" } }, required: ["region"] }] }),
        policy,
      ),
    ).toThrow(/incompatible read\/write/i);

    // Non-false additionalProperties schema on one allOf subschema still constrains keys declared only on another subschema.
    expect(() =>
      compileWithForge(
        makeCfgDoc(readLabelRegion, {
          allOf: [
            { type: "object", properties: { label: { type: "string" } }, additionalProperties: { type: "string", minLength: 3 } },
            openRegionOnly,
          ],
        }),
        policy,
      ),
    ).toThrow(/incompatible read\/write/i);

    // Tightening a property declared on BOTH closed/open allOf subschemas remains compatible when read satisfies it.
    const readTightLabel = { type: "object", properties: { label: { type: "string", minLength: 2 } }, additionalProperties: false };
    const tightProj = compileWithForge(
      makeCfgDoc(readTightLabel, { allOf: [closedLabelOnly, { type: "object", properties: { label: { type: "string", minLength: 2 } } }] }),
      policy,
    ).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(tightProj?.autoCarryFields).toEqual(["cfg"]);
    expect(tightProj?.fieldRules.cfg?.allowedSubkeys).toEqual(["label"]);
  });

  it("enforces top-level destination object bounds and fails closed on unsupported object constraints (Pass 26 Finding 2)", () => {
    const makeTopDoc = (readObj: Record<string, unknown>, writeObj: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "TopObjConstraintsAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: readObj } } } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: { required: true, content: { "application/json": { schema: writeObj } } },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makeTopPolicy = (managedFields: readonly string[] = []) => defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadVersion",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [...managedFields] } },
        },
      },
    });
    const twoProps = { type: "object", properties: { a: { type: "string" }, b: { type: "string" } } };
    // Top-level maxProperties: 2 auto-carried keys can exceed maxProperties: 1
    expect(() => compileWithForge(makeTopDoc(twoProps, { ...twoProps, maxProperties: 1 }), makeTopPolicy())).toThrow(/branch requirements.*not guaranteed to be preserved/i);
    // Allowed when read schema already bounds maxProperties: 1 and no managed fields can add extra keys
    const bounded = compileWithForge(makeTopDoc({ ...twoProps, maxProperties: 1 }, { ...twoProps, maxProperties: 1 }), makeTopPolicy()).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(bounded?.autoCarryFields).toEqual(["a", "b"]);
    // Rejected when managed field m plus 1 auto-carried key can exceed maxProperties: 1
    expect(() => compileWithForge(makeTopDoc({ ...twoProps, maxProperties: 1 }, { type: "object", properties: { a: { type: "string" }, b: { type: "string" }, m: { type: "string" } }, maxProperties: 1 }), makeTopPolicy(["m"]))).toThrow(/branch requirements.*not guaranteed to be preserved/i);
    // Pass 130 Finding 2: managed-only schemas must still enforce top-level maxProperties against required keys
    expect(() => compileWithForge(makeTopDoc(twoProps, { ...twoProps, required: ["a", "b"], maxProperties: 1 }), makeTopPolicy(["a", "b"]))).toThrow(/branch requirements.*not guaranteed to be preserved/i);
    expect(() => compileWithForge(makeTopDoc(twoProps, { ...twoProps, required: ["a", "b"], minProperties: 2, maxProperties: 1 }), makeTopPolicy(["a", "b"]))).toThrow(/branch requirements.*not guaranteed to be preserved/i);
    const managedMaxOk = compileWithForge(makeTopDoc(twoProps, { ...twoProps, required: ["a", "b"], maxProperties: 2 }), makeTopPolicy(["a", "b"])).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(managedMaxOk?.autoCarryFields).toEqual([]);
    expect(managedMaxOk?.managedFields).toEqual(["a", "b"]);
    const managedOptMaxOk = compileWithForge(makeTopDoc(twoProps, { ...twoProps, maxProperties: 1 }), makeTopPolicy(["a", "b"])).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(managedOptMaxOk?.autoCarryFields).toEqual([]);
    expect(managedOptMaxOk?.managedFields).toEqual(["a", "b"]);
    // Top-level minProperties: stripping readOnly key ro from read minProperties: 1 can leave 0 keys
    const readWithRo = { type: "object", properties: { a: { type: "string" }, ro: { type: "string", readOnly: true } }, minProperties: 1, additionalProperties: false };
    expect(() => compileWithForge(makeTopDoc(readWithRo, { type: "object", properties: { a: { type: "string" } }, minProperties: 1 }), makeTopPolicy())).toThrow(/branch requirements.*not guaranteed to be preserved/i);
    // Allowed when required non-strippable key a guarantees minProperties: 1
    const minOk = compileWithForge(makeTopDoc({ ...readWithRo, required: ["a"] }, { type: "object", properties: { a: { type: "string" } }, minProperties: 1 }), makeTopPolicy()).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(minOk?.autoCarryFields).toEqual(["a"]);
    // Pass 66 Finding 2: optional managed fields do NOT count toward top-level minProperties
    const optionalManagedWrite = { type: "object", properties: { m: { type: "string" } }, minProperties: 1 };
    expect(() => compileWithForge(makeTopDoc({ type: "object", properties: { m: { type: "string" } } }, optionalManagedWrite), makeTopPolicy(["m"]))).toThrow(/branch requirements.*not guaranteed to be preserved/i);
    // Required managed field + optional managed field cannot satisfy minProperties: 2
    const partialManagedWrite = { type: "object", properties: { m: { type: "string" }, opt: { type: "string" } }, required: ["m"], minProperties: 2 };
    expect(() => compileWithForge(makeTopDoc({ type: "object", properties: { m: { type: "string" }, opt: { type: "string" } } }, partialManagedWrite), makeTopPolicy(["m", "opt"]))).toThrow(/branch requirements.*not guaranteed to be preserved/i);
    // Required managed field alone satisfies minProperties: 1
    const reqManagedOk = compileWithForge(makeTopDoc({ type: "object", properties: { m: { type: "string" } } }, { ...optionalManagedWrite, required: ["m"] }), makeTopPolicy(["m"])).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(reqManagedOk?.managedFields).toEqual(["m"]);
    // Required auto-carried key + required managed field satisfies minProperties: 2
    const combinedMinOk = compileWithForge(makeTopDoc({ type: "object", properties: { a: { type: "string" }, m: { type: "string" } }, required: ["a"] }, { type: "object", properties: { a: { type: "string" }, m: { type: "string" } }, required: ["m"], minProperties: 2 }), makeTopPolicy(["m"])).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(combinedMinOk?.autoCarryFields).toEqual(["a"]);
    expect(combinedMinOk?.managedFields).toEqual(["m"]);
    // Fail-closed on unsupported top-level write-object constraint keywords
    const unsupportedKeywords: readonly Record<string, unknown>[] = [
      { dependentRequired: { a: ["b"] } },
      { dependentSchemas: { a: { required: ["b"] } } },
      { dependencies: { a: ["b"] } },
      { propertyNames: { minLength: 2 } },
      { patternProperties: { "^a": { type: "string", minLength: 3 } } },
      { unevaluatedProperties: false },
      { not: { required: ["a"] } },
      JSON.parse('{"if":{"required":["a"]},"then":{"required":["b"]}}') as Record<string, unknown>,
    ];
    for (const kw of unsupportedKeywords) {
      expect(() => compileWithForge(makeTopDoc(twoProps, { ...twoProps, ...kw }), makeTopPolicy())).toThrow(/branch requirements.*not guaranteed to be preserved/i);
    }
    // Fail-closed on unsupported nested write-object constraint keywords
    const nestedRead = { type: "object", properties: { cfg: twoProps } };
    expect(() => compileWithForge(makeTopDoc(nestedRead, { type: "object", properties: { cfg: { ...twoProps, dependentRequired: { a: ["b"] } } } }), makeTopPolicy())).toThrow(/incompatible read\/write|cannot carry/i);
    // Pass 67 Finding 2: stripped readOnly subkey must NOT prove oneOf branches disjoint
    const readWithRoSubkey = {
      type: "object",
      properties: {
        cfg: {
          type: "object",
          properties: { ro: { type: "string", readOnly: true }, value: { type: "string" } },
          required: ["ro", "value"],
          additionalProperties: false,
        },
      },
      required: ["cfg"],
    };
    const ambiguousOneOfWrite = {
      type: "object",
      properties: {
        cfg: {
          oneOf: [
            { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
            { type: "object", properties: { value: { type: "string", const: "special" } }, required: ["value"], additionalProperties: false },
          ],
        },
      },
      required: ["cfg"],
    };
    expect(() => compileWithForge(makeTopDoc(readWithRoSubkey, ambiguousOneOfWrite), makeTopPolicy())).toThrow(/incompatible read\/write/i);
    // Stripped nullable subkey must NOT prove oneOf branches disjoint either
    const readWithNullableSubkey = {
      type: "object",
      properties: {
        cfg: {
          type: "object",
          properties: { opt: { type: ["string", "null"] }, value: { type: "string" } },
          required: ["opt", "value"],
        },
      },
      required: ["cfg"],
    };
    const ambiguousNullableOneOfWrite = {
      type: "object",
      properties: {
        cfg: {
          oneOf: [
            { type: "object", properties: { opt: { type: "string" }, value: { type: "string" } }, required: ["value"] },
            { type: "object", properties: { value: { type: "string", const: "special" } }, required: ["value"], additionalProperties: false },
          ],
        },
      },
      required: ["cfg"],
    };
    expect(() => compileWithForge(makeTopDoc(readWithNullableSubkey, ambiguousNullableOneOfWrite), makeTopPolicy())).toThrow(/incompatible read\/write/i);
    // Top-level oneOf write body must also check disjointness against normalized field shape
    const topLevelOneOfWrite = {
      oneOf: [
        { type: "object", properties: { cfg: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false } }, required: ["cfg"], additionalProperties: false },
        { type: "object", properties: { cfg: { type: "object", properties: { value: { type: "string", const: "special" } }, required: ["value"], additionalProperties: false } }, required: ["cfg"], additionalProperties: false },
      ],
    };
    expect(() => compileWithForge(makeTopDoc(readWithRoSubkey, topLevelOneOfWrite), makeTopPolicy())).toThrow(/oneOf branches are not guaranteed to match exclusively/i);
    // Positive case: genuinely disjoint normalized value still compiles cleanly
    const readDisjointWithRo = {
      type: "object",
      properties: {
        cfg: {
          type: "object",
          properties: { ro: { type: "string", readOnly: true }, value: { type: "string", const: "normal" } },
          required: ["ro", "value"],
          additionalProperties: false,
        },
      },
      required: ["cfg"],
    };
    const disjointOneOfWrite = {
      type: "object",
      properties: {
        cfg: {
          oneOf: [
            { type: "object", properties: { value: { type: "string", const: "normal" } }, required: ["value"], additionalProperties: false },
            { type: "object", properties: { value: { type: "string", const: "special" } }, required: ["value"], additionalProperties: false },
          ],
        },
      },
      required: ["cfg"],
    };
    const disjointOk = compileWithForge(makeTopDoc(readDisjointWithRo, disjointOneOfWrite), makeTopPolicy()).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(disjointOk?.autoCarryFields).toEqual(["cfg"]);
    expect(disjointOk?.fieldRules["cfg"]?.readonlySubkeys).toEqual(["ro"]);
  });

  it("rejects OpenAPI 3.1 boolean false schemas uniformly across properties, items, additionalProperties, and combinators (Pass 27 Finding 2)", () => {
    const makeDoc = (readObj: unknown, writeObj: unknown): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "BoolFalseAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: { operationId: "getSettings", parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: readObj } } } } } } },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: { operationId: "uploadVersion", parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: writeObj } } }, responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } } },
        },
      },
    });
    const makePolicy = (managedFields: readonly string[] = []) => defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadVersion", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [...managedFields] } },
        },
      },
    });
    // properties: { setting: false } must fail-closed (not auto-carried)
    const strRead = { type: "object", properties: { setting: { type: "string" }, ok: { type: "string" } } };
    expect(() => compileWithForge(makeDoc(strRead, { type: "object", properties: { setting: false, ok: { type: "string" } } }), makePolicy())).toThrow(/incompatible read\/write|cannot carry/i);
    // Explicitly managing `setting` allows compiling and carrying `ok`
    const managedProj = compileWithForge(makeDoc(strRead, { type: "object", properties: { setting: false, ok: { type: "string" } } }), makePolicy(["setting"])).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(managedProj?.autoCarryFields).toEqual(["ok"]);
    // items: false on array field must fail-closed
    const arrRead = { type: "object", properties: { list: { type: "array", items: { type: "string" } } } };
    expect(() => compileWithForge(makeDoc(arrRead, { type: "object", properties: { list: { type: "array", items: false } } }), makePolicy())).toThrow(/incompatible read\/write|cannot carry/i);
    // Combinators with boolean false: allOf fails closed, oneOf/anyOf with false branch only accepts non-false branch
    expect(() => compileWithForge(makeDoc(strRead, { type: "object", properties: { setting: { allOf: [{ type: "string" }, false] }, ok: { type: "string" } } }), makePolicy())).toThrow(/incompatible read\/write|cannot carry/i);
    expect(() => compileWithForge(makeDoc(strRead, { type: "object", properties: { setting: { oneOf: [false] }, ok: { type: "string" } } }), makePolicy())).toThrow(/incompatible read\/write|cannot carry/i);
    expect(() => compileWithForge(makeDoc(strRead, { type: "object", properties: { setting: { anyOf: [false] }, ok: { type: "string" } } }), makePolicy())).toThrow(/incompatible read\/write|cannot carry/i);
    // Top-level boolean false read and write schemas fail closed
    expect(() => compileWithForge(makeDoc(false, strRead), makePolicy())).toThrow(/boolean false schema|unsupported schema intersection/i);
    expect(() => compileWithForge(makeDoc(strRead, false), makePolicy())).toThrow(/exposed 0 object properties|boolean false schema/i);
    // Open nested read could carry a key forbidden by nested write `nope: false`, so it fails closed
    const openNestedRead = { type: "object", properties: { cfg: { type: "object", properties: { a: { type: "string" } } } } };
    const nestedWrite = { type: "object", properties: { cfg: { type: "object", properties: { a: { type: "string" }, nope: false }, additionalProperties: false }, dead: false } };
    expect(() => compileWithForge(makeDoc(openNestedRead, nestedWrite), makePolicy())).toThrow(/incompatible read\/write|cannot carry/i);
    // Closed nested read guarantees `nope` is absent; write-only boolean false keys are excluded from unreadableWriteFields and allowedSubkeys
    const closedNestedRead = { type: "object", properties: { cfg: { type: "object", properties: { a: { type: "string" } }, additionalProperties: false } } };
    const nestedProj = compileWithForge(makeDoc(closedNestedRead, nestedWrite), makePolicy()).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(nestedProj?.unreadableWriteFields).toEqual([]);
    expect(nestedProj?.fieldRules.cfg?.allowedSubkeys).toEqual(["a"]);
  });

  it("fails closed when union branches disagree on subkey readOnly or nullable status (Pass 28 Finding 2)", () => {
    const makeDoc = (readCfg: unknown, writeCfg: unknown): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "UnionSubkeyConflictAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { cfg: readCfg, ok: { type: "string" } } } } } } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { cfg: writeCfg, ok: { type: "string" } } } } } },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makePolicy = (managedFields: readonly string[] = []) => defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadVersion", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [...managedFields] } },
        },
      },
    });
    // Branch A has readOnly `flag`, Branch B has writable `flag` -> must fail closed unless explicitly managed
    const roDisagree = {
      oneOf: [
        { type: "object", properties: { kind: { const: "a" }, flag: { type: "boolean", readOnly: true } }, required: ["kind"], additionalProperties: false },
        { type: "object", properties: { kind: { const: "b" }, flag: { type: "boolean" } }, required: ["kind"], additionalProperties: false },
      ],
    };
    expect(() => compileWithForge(makeDoc(roDisagree, roDisagree), makePolicy())).toThrow(/conflicting subkey readOnly\/nullable semantics.*flag/i);
    // Explicit managedFields override succeeds
    const managedProj = compileWithForge(makeDoc(roDisagree, roDisagree), makePolicy(["cfg"])).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(managedProj?.managedFields).toEqual(["cfg"]);
    // Branch A has nullable `val`, Branch B has non-nullable `val` -> must fail closed
    const nullDisagree = {
      oneOf: [
        { type: "object", properties: { kind: { const: "a" }, val: { type: ["string", "null"] } }, required: ["kind"], additionalProperties: false },
        { type: "object", properties: { kind: { const: "b" }, val: { type: "string" } }, required: ["kind"], additionalProperties: false },
      ],
    };
    expect(() => compileWithForge(makeDoc(nullDisagree, nullDisagree), makePolicy())).toThrow(/conflicting subkey readOnly\/nullable semantics.*val/i);
    // Branches that agree on `flag` readOnly compile cleanly and preserve writable `val`
    const roAgree = {
      oneOf: [
        { type: "object", properties: { kind: { const: "a" }, flag: { type: "boolean", readOnly: true }, val: { type: "string" } }, required: ["kind"], additionalProperties: false },
        { type: "object", properties: { kind: { const: "b" }, flag: { type: "boolean", readOnly: true }, val: { type: "string" } }, required: ["kind"], additionalProperties: false },
      ],
    };
    const agreeProj = compileWithForge(makeDoc(roAgree, roAgree), makePolicy()).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(agreeProj?.fieldRules.cfg?.readonlySubkeys).toEqual(["flag"]);
    expect(agreeProj?.fieldRules.cfg?.allowedSubkeys).toEqual(["kind", "val"]);
  });

  it("checks undeclared auto-carried fields in open read branches against matching write branches (Pass 29 Finding 1)", () => {
    const makeDoc = (readResult: unknown, writeBody: unknown): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "OpenReadBranchAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: readResult } } } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [{ name: "account_id", in: "path", required: true, schema: { type: "string" } }, { name: "widget_id", in: "path", required: true, schema: { type: "string" } }],
            requestBody: { required: true, content: { "application/json": { schema: writeBody } } },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makePolicy = (managedFields: readonly string[] = []) => defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": { family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets", slice: "widgets", methodName: "uploadVersion", semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload" }, delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [...managedFields] } },
        },
      },
    });
    const branch = (mode: string, config: boolean, additionalProperties?: unknown) => ({
      type: "object",
      required: ["mode"],
      properties: { mode: { type: "string", enum: [mode] }, ...(config ? { config: { type: "integer" } } : {}) },
      ...(additionalProperties !== undefined ? { additionalProperties } : {}),
    });
    const openRead = { anyOf: [branch("a", false), branch("b", true)] };
    const closedWrite = { anyOf: [branch("a", false, false), branch("b", true, false)] };
    // Open read branch `a` can emit `config` (auto-carried from branch `b`), which closed write branch `a` rejects -> must fail closed
    expect(() => compileWithForge(makeDoc(openRead, closedWrite), makePolicy())).toThrow(/branch requirements.*not guaranteed to be preserved/i);
    // Declaring `config` in managedFields succeeds
    const managedProj = compileWithForge(makeDoc(openRead, closedWrite), makePolicy(["config"])).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(managedProj?.managedFields).toEqual(["config"]);
    expect(managedProj?.autoCarryFields).toEqual(["mode"]);
    // Closed read branch `a` cannot emit `config`, so closed write branch `a` compiles cleanly
    const closedRead = { anyOf: [branch("a", false, false), branch("b", true, false)] };
    const closedProj = compileWithForge(makeDoc(closedRead, closedWrite), makePolicy()).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(closedProj?.autoCarryFields).toEqual(["config", "mode"]);
    // Open read branch `a` + open write branch `a` compiles cleanly
    const openWrite = { anyOf: [branch("a", false), branch("b", true, false)] };
    expect(compileWithForge(makeDoc(openRead, openWrite), makePolicy()).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["config", "mode"]);
    // Open read branch `a` (unconstrained additionalProperties) + typed write additionalProperties fails closed
    const typedWriteInt = { anyOf: [branch("a", false, { type: "integer" }), branch("b", true, false)] };
    expect(() => compileWithForge(makeDoc(openRead, typedWriteInt), makePolicy())).toThrow(/branch requirements.*not guaranteed to be preserved/i);
    // Typed read additionalProperties matching typed write additionalProperties compiles cleanly; mismatched type fails closed
    const typedReadInt = { anyOf: [branch("a", false, { type: "integer" }), branch("b", true, false)] };
    expect(compileWithForge(makeDoc(typedReadInt, typedWriteInt), makePolicy()).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["config", "mode"]);
    const typedWriteStr = { anyOf: [branch("a", false, { type: "string" }), branch("b", true, false)] };
    expect(() => compileWithForge(makeDoc(typedReadInt, typedWriteStr), makePolicy())).toThrow(/branch requirements.*not guaranteed to be preserved/i);
  });

  it("rejects empty/whitespace provisionalId prefix and unsupported provisionalId fields (Pass 105 Finding 3)", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "ProvisionalIdWhitespaceAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", required: ["id"], properties: { id: { type: "string", minLength: 1 } } } } } } },
              },
            },
          },
        },
      },
    };
    const makePolicy = (provisionalId: Record<string, unknown>) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
        operations: {
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "widgets",
            slice: "widgets",
            methodName: "uploadWidget",
            semantics: { access: "write", dataExposure: "content" },
            actionKind: { tag: "widget.upload", label: "Upload Widget" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: { provisionalId: provisionalId as { prefix: string } },
          },
        },
      });
    for (const bad of [{ prefix: "" }, { prefix: "   " }, { prefix: " prov:" }, { prefix: "prov: " }]) {
      expect(() => compileWithForge(doc, makePolicy(bad))).toThrow(/trimmed non-empty prefix/i);
    }
    for (const bad of [
      { prefix: "prov:", resultField: "versionId" },
      { prefix: "prov:", responsePath: "result.id" },
    ]) {
      expect(() => compileWithForge(doc, makePolicy(bad))).toThrow(/stateMapping\.provisionalId contains unsupported field/i);
    }
    expect(compileWithForge(doc, makePolicy({ prefix: "prov:" })).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.provisionalId).toEqual({
      prefix: "prov:",
    });
  });


  it("validates fullReplace readOperation across every declared 2xx status and JSON media type (Pass 101 Finding 2)", () => {
    const makeDoc = (readResponses: Record<string, unknown>, writeRequired: string[] = []): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "FullReplaceMultiJsonAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: readResponses,
          },
          put: {
            operationId: "putSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    ...(writeRequired.length > 0 ? { required: writeRequired } : {}),
                    properties: {
                      mode: { type: "string" },
                      label: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "test-state-mapping",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "PUT /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "putSettings",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widget.update", label: "Update Settings" },
          delivery: "continue-with-simulation",
          risk: { effect: "modify", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false, dataExposure: "metadata" },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: ["label"] },
          },
        },
      },
    });

    // Incompatible vendor +json media type on 200 must be rejected even when application/json is compatible
    expect(() =>
      compileWithForge(
        makeDoc({
          "200": {
            description: "ok",
            content: {
              "application/json": { schema: { type: "object", properties: { mode: { type: "string" }, label: { type: "string" } } } },
              "application/vnd.example+json": { schema: { type: "object", properties: { mode: { type: "integer" }, label: { type: "string" } } } },
            },
          },
        }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // Incompatible secondary 2xx status (201) must also be rejected
    expect(() =>
      compileWithForge(
        makeDoc({
          "200": { description: "ok", content: { "application/json": { schema: { type: "object", properties: { mode: { type: "string" }, label: { type: "string" } } } } } },
          "201": { description: "created", content: { "application/json": { schema: { type: "object", properties: { mode: { type: "integer" }, label: { type: "string" } } } } } },
        }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // Required destination field omitted by an alternate JSON media type must be rejected
    expect(() =>
      compileWithForge(
        makeDoc(
          {
            "200": {
              description: "ok",
              content: {
                "application/json": { schema: { type: "object", required: ["mode"], properties: { mode: { type: "string" }, label: { type: "string" } } } },
                "application/vnd.example+json": { schema: { type: "object", properties: { label: { type: "string" } } } },
              },
            },
          },
          ["mode"],
        ),
        policy,
      ),
    ).toThrow(/required field "mode" is not guaranteed to be preserved/);

    // Compatible across all declared 2xx JSON media types compiles cleanly
    const ok = compileWithForge(
      makeDoc(
        {
          "200": {
            description: "ok",
            content: {
              "application/json": { schema: { type: "object", required: ["mode"], properties: { mode: { type: "string" }, label: { type: "string" } } } },
              "application/vnd.example+json": { schema: { type: "object", required: ["mode"], properties: { mode: { type: "string" }, label: { type: "string" } } } },
            },
          },
        },
        ["mode"],
      ),
      policy,
    );
    expect(ok.operations["PUT /accounts/{account_id}/widgets/{widget_id}/settings"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["mode"]);
  });


  it("rejects destination array schemas using contains before auto-carrying a field (Pass 31 Finding 2)", () => {
    const makeDoc = (readTags: Record<string, unknown>, writeTags: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "ContainsArrayAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { tags: readTags } },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", properties: { tags: writeTags } },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makePolicy = (managedFields: readonly string[] = []) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "widgets",
            slice: "widgets",
            methodName: "getSettings",
            semantics: { access: "read", dataExposure: "metadata" },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "widgets",
            slice: "widgets",
            methodName: "uploadVersion",
            semantics: { access: "write", dataExposure: "content" },
            actionKind: { tag: "widget.upload", label: "Upload" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: {
                readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
                managedFields: [...managedFields],
              },
            },
          },
        },
      });

    const plainStringArray = { type: "array", items: { type: "string" } };
    // Destination `contains` variants (including empty `{}` / `true` / `false` / `allOf`) must fail closed
    for (const writeTags of [
      { type: "array", items: { type: "string" }, contains: { const: "red" } },
      { type: "array", items: { type: "string" }, contains: {} },
      { type: "array", items: { type: "string" }, contains: true },
      { type: "array", items: { type: "string" }, contains: false },
      { allOf: [{ type: "array", items: { type: "string" } }, { contains: { const: "red" } }] },
    ]) {
      expect(() => compileWithForge(makeDoc(plainStringArray, writeTags), makePolicy())).toThrow(
        /field "tags" has incompatible read\/write OpenAPI schemas/i,
      );
    }
    // Even when both read and write declare `contains`, fail closed until compatibility can be proved
    expect(() =>
      compileWithForge(
        makeDoc(
          { type: "array", items: { type: "string" }, contains: { const: "blue" } },
          { type: "array", items: { type: "string" }, contains: { const: "red" } },
        ),
        makePolicy(),
      ),
    ).toThrow(/field "tags" has incompatible read\/write OpenAPI schemas/i);
    // Declaring `tags` in managedFields compiles cleanly
    const managed = compileWithForge(
      makeDoc(plainStringArray, { type: "array", items: { type: "string" }, contains: { const: "red" } }),
      makePolicy(["tags"]),
    ).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(managed?.managedFields).toEqual(["tags"]);
    expect(managed?.autoCarryFields).toEqual([]);
    // Read-only `contains` into unconstrained destination string array is strictly wider and auto-carries cleanly
    const wider = compileWithForge(
      makeDoc({ type: "array", items: { type: "string" }, contains: { const: "red" } }, plainStringArray),
      makePolicy(),
    ).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(wider?.autoCarryFields).toEqual(["tags"]);
  });

  it("excludes responseProjection.omitFields from read schemas before compiling fullReplace and provisionalId (Pass 32 Finding 2)", () => {
    const makeDoc = (writeRequired: readonly string[] = []): RawOpenApiDocument => ({
      openapi: "3.1.0",
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          required: ["name", "secret_note", "config"],
                          properties: {
                            name: { type: "string" },
                            secret_note: { type: "string" },
                            config: {
                              type: "object",
                              properties: {
                                label: { type: "string" },
                                api_key: { type: "string" },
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
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: [...writeRequired],
                    properties: {
                      name: { type: "string" },
                      secret_note: { type: "string" },
                      config: {
                        type: "object",
                        properties: {
                          label: { type: "string" },
                          api_key: { type: "string" },
                        },
                      },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          required: ["id"],
                          properties: { id: { type: "string" } },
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
    });
    const makePolicy = (opts: {
      readOmitFields?: readonly string[];
      writeOmitFields?: readonly string[];
      managedFields?: readonly string[];
      withProvisionalId?: boolean;
    }) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "widgets",
            slice: "widgets",
            methodName: "getSettings",
            semantics: { access: "read", dataExposure: "metadata" },
            ...(opts.readOmitFields ? { responseProjection: { omitFields: [...opts.readOmitFields] } } : {}),
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "widgets",
            slice: "widgets",
            methodName: "uploadVersion",
            semantics: { access: opts.writeOmitFields ? "dynamic" : "write", dataExposure: "content" },
            ...(opts.writeOmitFields
              ? { quirks: { dynamicEvaluator: "evalWidgetUpload", readOnlyPostReason: "Supports read-only dry-run mode" } }
              : {}),
            actionKind: { tag: "widget.upload", label: "Upload" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            ...(opts.writeOmitFields ? { responseProjection: { omitFields: [...opts.writeOmitFields] } } : {}),
            stateMapping: {
              ...(opts.withProvisionalId
                ? { provisionalId: { prefix: "prov:widget:" } }
                : {}),
              fullReplace: {
                readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
                managedFields: [...(opts.managedFields ?? [])],
              },
            },
          },
        },
      });

    // Top-level omitted field is excluded from autoCarryFields and tracked as unreadableWriteFields when optional
    const topOmitted = compileWithForge(
      makeDoc(),
      makePolicy({ readOmitFields: ["result.secret_note"] }),
    ).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(topOmitted?.autoCarryFields).toEqual(["config", "name"]);
    expect(topOmitted?.unreadableWriteFields).toEqual(["secret_note"]);

    // Top-level omitted field fails closed when required on destination write schema
    expect(() =>
      compileWithForge(makeDoc(["secret_note"]), makePolicy({ readOmitFields: ["result.secret_note"] })),
    ).toThrow(/required field "secret_note" is not guaranteed to be preserved/i);

    // Nested omitted subfield rejects auto-carrying the partially redacted parent unless declared in managedFields
    expect(() =>
      compileWithForge(makeDoc(), makePolicy({ readOmitFields: ["result.config.api_key"] })),
    ).toThrow(/field "config" is partially redacted by readOperation .* responseProjection\.omitFields/i);
    const managedNested = compileWithForge(
      makeDoc(),
      makePolicy({ readOmitFields: ["result.config.api_key"], managedFields: ["config"] }),
    ).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(managedNested?.managedFields).toEqual(["config"]);
    expect(managedNested?.autoCarryFields).toEqual(["name", "secret_note"]);

  });

  it("requires source-side uniqueItems for uniqueItems destinations without conflating x-stainless-collection-type set (Pass 32 Finding 3)", () => {
    const makeDoc = (readTags: Record<string, unknown>, writeTags: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { tags: readTags } } } },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", properties: { tags: writeTags } },
                },
              },
            },
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets",
          slice: "widgets",
          methodName: "uploadVersion",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: [],
            },
          },
        },
      },
    });

    const plain = { type: "array", items: { type: "string" } };
    const uniqueOnly = { type: "array", items: { type: "string" }, uniqueItems: true };
    const setOnly = { type: "array", items: { type: "string" }, "x-stainless-collection-type": "set" };
    const both = { type: "array", items: { type: "string" }, uniqueItems: true, "x-stainless-collection-type": "set" };

    // Destination `uniqueItems: true` rejects plain array and set-only array without `uniqueItems: true`
    expect(() => compileWithForge(makeDoc(plain, uniqueOnly), policy)).toThrow(
      /field "tags" has incompatible read\/write OpenAPI schemas/i,
    );
    expect(() => compileWithForge(makeDoc(setOnly, uniqueOnly), policy)).toThrow(
      /field "tags" has incompatible read\/write OpenAPI schemas/i,
    );
    // Destination `x-stainless-collection-type: "set"` rejects plain array
    expect(() => compileWithForge(makeDoc(plain, setOnly), policy)).toThrow(
      /field "tags" has incompatible read\/write OpenAPI schemas/i,
    );
    // Source `uniqueItems: true` into destination `uniqueItems: true` compiles without emitting `isSetArray`
    const uniqToUniq = compileWithForge(makeDoc(uniqueOnly, uniqueOnly), policy)
      .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(uniqToUniq?.autoCarryFields).toEqual(["tags"]);
    expect(uniqToUniq?.fieldRules.tags?.isSetArray).toBeUndefined();
    // Source `uniqueItems: true` into destination `set` compiles while preserving order (no `isSetArray`)
    const uniqToSet = compileWithForge(makeDoc(uniqueOnly, setOnly), policy)
      .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(uniqToSet?.autoCarryFields).toEqual(["tags"]);
    expect(uniqToSet?.fieldRules.tags?.isSetArray).toBeUndefined();
    // Source `set` into destination `set` (and both->both) compiles and emits `isSetArray: true`
    const setToSet = compileWithForge(makeDoc(setOnly, setOnly), policy)
      .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(setToSet?.fieldRules.tags?.isSetArray).toBe(true);
    const bothToBoth = compileWithForge(makeDoc(both, both), policy)
      .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(bothToBoth?.fieldRules.tags?.isSetArray).toBe(true);

    // Pass 33 Finding 2: deduplication MUST NOT emit `isSetArray: true` when destination `minItems > 1`
    // unless source already guarantees uniqueness (`uniqueItems: true` / `enum`), otherwise `["same","same"]`
    // would collapse to `["same"]` and violate `minItems: 2`.
    const setMin2 = { ...setOnly, minItems: 2 };
    const setMin1 = { ...setOnly, minItems: 1 };
    const bothMin2 = { ...both, minItems: 2 };
    const setMin2Compiled = compileWithForge(makeDoc(setMin2, setMin2), policy)
      .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(setMin2Compiled?.autoCarryFields).toEqual(["tags"]);
    expect(setMin2Compiled?.fieldRules.tags?.isSetArray).toBeUndefined();
    const setMin1Compiled = compileWithForge(makeDoc(setMin1, setMin1), policy)
      .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(setMin1Compiled?.fieldRules.tags?.isSetArray).toBe(true);
    const bothMin2Compiled = compileWithForge(makeDoc(bothMin2, bothMin2), policy).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(bothMin2Compiled?.fieldRules.tags?.isSetArray).toBe(true);

    // Destination union with a write-only non-set array branch must NOT emit `isSetArray: true`,
    // otherwise caller overrides matching the write-only branch are silently reordered/deduplicated.
    const writeWithOrderedIntArray = {
      anyOf: [setOnly, { type: "array", items: { type: "integer" }, minItems: 2 }],
    };
    const orderedUnionProj = compileWithForge(makeDoc(setOnly, writeWithOrderedIntArray), policy)
      .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(orderedUnionProj?.autoCarryFields).toEqual(["tags"]);
    expect(orderedUnionProj?.fieldRules.tags?.isSetArray).toBeUndefined();
    expect(
      projectFullReplaceSettings({ liveRaw: { tags: ["b", "a"] }, overrides: { tags: [2, 2] }, spec: orderedUnionProj! }).outgoing,
    ).toEqual({ tags: [2, 2] });
    expect(
      projectFullReplaceSettings({ liveRaw: { tags: ["b", "a"] }, overrides: { tags: [2, 1] }, spec: orderedUnionProj! }).outgoing,
    ).toEqual({ tags: [2, 1] });

    // Write-only set branch with minItems > 1 (no uniqueItems), enum, prefixItems, contains, or untyped branch must also suppress isSetArray.
    const writeSetMin2Union = {
      anyOf: [setOnly, { type: "array", items: { type: "integer" }, "x-stainless-collection-type": "set", minItems: 2 }],
    };
    expect(
      compileWithForge(makeDoc(setOnly, writeSetMin2Union), policy)
        .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.fieldRules.tags?.isSetArray,
    ).toBeUndefined();
    expect(
      compileWithForge(makeDoc(bothMin2, setMin2), policy)
        .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.fieldRules.tags?.isSetArray,
    ).toBeUndefined();
    const writeEnumSetUnion = {
      anyOf: [setOnly, { type: "array", items: { type: "integer" }, "x-stainless-collection-type": "set", enum: [[2, 1]] }],
    };
    expect(
      compileWithForge(makeDoc(setOnly, writeEnumSetUnion), policy)
        .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.fieldRules.tags?.isSetArray,
    ).toBeUndefined();
    const writePrefixSetUnion = {
      anyOf: [setOnly, { type: "array", items: { type: "integer" }, "x-stainless-collection-type": "set", prefixItems: [{ const: 1 }] }],
    };
    expect(
      compileWithForge(makeDoc(setOnly, writePrefixSetUnion), policy)
        .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.fieldRules.tags?.isSetArray,
    ).toBeUndefined();
    const writeContainsSetUnion = {
      anyOf: [setOnly, { type: "array", items: { type: "integer" }, "x-stainless-collection-type": "set", contains: { const: 1 }, minContains: 2 }],
    };
    expect(
      compileWithForge(makeDoc(setOnly, writeContainsSetUnion), policy)
        .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.fieldRules.tags?.isSetArray,
    ).toBeUndefined();
    const writeUntypedUnion = { anyOf: [setOnly, {}] };
    expect(
      compileWithForge(makeDoc(setOnly, writeUntypedUnion), policy)
        .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.fieldRules.tags?.isSetArray,
    ).toBeUndefined();

    // When every writable array branch is a safe set (or extra branches are non-array), isSetArray stays enabled.
    const writeAllSetsUnion = {
      anyOf: [setOnly, { type: "array", items: { type: "integer" }, "x-stainless-collection-type": "set" }],
    };
    const allSetsProj = compileWithForge(makeDoc(setOnly, writeAllSetsUnion), policy)
      .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(allSetsProj?.fieldRules.tags?.isSetArray).toBe(true);
    expect(
      projectFullReplaceSettings({ liveRaw: { tags: ["b", "a"] }, overrides: { tags: [2, 1, 2] }, spec: allSetsProj! }).outgoing,
    ).toEqual({ tags: [1, 2] });
    const writeNonArrayUnion = { oneOf: [setOnly, { type: "string" }] };
    const nonArrayUnionProj = compileWithForge(makeDoc(setOnly, writeNonArrayUnion), policy)
      .operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(nonArrayUnionProj?.fieldRules.tags?.isSetArray).toBe(true);
    expect(
      projectFullReplaceSettings({ liveRaw: { tags: ["b", "a"] }, overrides: { tags: "raw" }, spec: nonArrayUnionProj! }).outgoing,
    ).toEqual({ tags: "raw" });
  });

  it("does not infer type 'object' or 'array' from properties/items alone on untyped schemas (Pass 34 Finding 2)", () => {
    const makeDoc = (readField: Record<string, unknown>, writeField: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { target: readField } } } },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", properties: { target: writeField } },
                },
              },
            },
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets",
          slice: "widgets",
          methodName: "uploadVersion",
          semantics: { access: "write", dataExposure: "content" },
          actionKind: { tag: "widget.upload", label: "Upload" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: [],
            },
          },
        },
      },
    });
    // Untyped source with `properties` only (no `type: "object"`) can hold non-object JSON values -> MUST fail against an object-only destination
    expect(() =>
      compileWithForge(
        makeDoc({ properties: { cpu_ms: { type: "number" } } }, { type: "object", properties: { cpu_ms: { type: "number" } } }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    // Untyped source with `items` only (no `type: "array"`) can hold non-array JSON values -> MUST fail against an array-only destination
    expect(() =>
      compileWithForge(
        makeDoc({ items: { type: "string" } }, { type: "array", items: { type: "string" } }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    // Both untyped with incompatible `properties` or `items` MUST also be rejected
    expect(() =>
      compileWithForge(
        makeDoc({ properties: { cpu_ms: { type: "string" } } }, { properties: { cpu_ms: { type: "number" } } }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    expect(() =>
      compileWithForge(
        makeDoc({ items: { type: "string" } }, { items: { type: "number" } }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    // Both untyped with identical `properties` still compiles cleanly
    const sameUntyped = compileWithForge(
      makeDoc({ properties: { cpu_ms: { type: "number" } } }, { properties: { cpu_ms: { type: "number" } } }),
      policy,
    ).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
    expect(sameUntyped?.autoCarryFields).toEqual(["target"]);
  });

  it("rejects precompiled fullReplaceProjection supplied directly in policy source (Pass 37 Finding 4)", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Projection Guard API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { name: { type: "string" } } } } } } },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object", properties: { name: { type: "string" } } } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const fakeProjection = {
      autoCarryFields: ["anything_unvalidated"],
      managedFields: [],
      ignoredReadFields: [],
      unreadableWriteFields: [],
      fieldRules: {},
    };
    const makePolicyWithInjected = (stateMapping: Record<string, unknown>, variantStateMapping?: Record<string, unknown>) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "widgets",
            slice: "widgets",
            methodName: "getSettings",
            semantics: { access: "read", dataExposure: "metadata" },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "widgets",
            slice: "widgets",
            methodName: "uploadVersion",
            semantics: { access: "write", dataExposure: "content" },
            actionKind: { tag: "widget.upload", label: "Upload" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: stateMapping as never,
            ...(variantStateMapping
              ? {
                  variants: {
                    alt: {
                      actionKind: { tag: "widget.upload.alt", label: "Upload Alt" },
                      delivery: "continue-with-simulation",
                      risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
                      autoApprovable: false,
                      stateMapping: variantStateMapping as never,
                    },
                  },
                }
              : {}),
          },
        },
      });
    // Primary operation with injected fullReplaceProjection and no fullReplace -> rejected
    expect(() =>
      compileWithForge(
        doc,
        makePolicyWithInjected({
          fullReplaceProjection: fakeProjection,
        }),
      ),
    ).toThrow(/must not supply precompiled fullReplaceProjection/);
    // Variant with injected fullReplaceProjection -> rejected
    expect(() =>
      compileWithForge(
        doc,
        makePolicyWithInjected(
          {},
          { fullReplaceProjection: fakeProjection },
        ),
      ),
    ).toThrow(/must not supply precompiled fullReplaceProjection/);
    // Primary operation with explicit `fullReplaceProjection: undefined` own property -> rejected
    expect(() =>
      compileWithForge(
        doc,
        makePolicyWithInjected({
          fullReplaceProjection: undefined,
        }),
      ),
    ).toThrow(/must not supply precompiled fullReplaceProjection/);
    // Unenforced/unsupported stateMapping fields -> rejected at compile time
    for (const badField of [
      { fetch: ["GET /accounts/{account_id}/widgets/{widget_id}/settings"] },
      { patch: "uploadVersion" },
      { dependsOn: ["versions[].versionId"] },
      { staleDiffGuard: true },
    ]) {
      expect(() =>
        compileWithForge(doc, makePolicyWithInjected(badField)),
      ).toThrow(/stateMapping contains unsupported field\(s\):/);
    }
  });

  it("rejects read operations as fullReplace writeOperation or schemaFromWriteOperation targets (Pass 40 Finding 2)", () => {
    const pathParams = [
      { name: "account_id", in: "path", required: true, schema: { type: "string" } },
      { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
    ];
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      info: { title: "Widgets", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getWidgetSettings",
            parameters: pathParams,
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          properties: {
                            name: { type: "string" },
                            extra: { type: "string" },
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
        "/accounts/{account_id}/widgets/{widget_id}/query": {
          post: {
            operationId: "queryWidget",
            parameters: pathParams,
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      extra: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidgetVersion",
            parameters: pathParams,
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const makePolicy = (fullReplace: Record<string, unknown>) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "widgets",
            slice: "widgets",
            methodName: "getSettings",
            semantics: { access: "read", dataExposure: "metadata" },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/query": {
            family: "widgets",
            slice: "widgets",
            methodName: "queryWidget",
            semantics: { access: "read", dataExposure: "metadata" },
            quirks: { readOnlyPostReason: "Read-only query endpoint that does not mutate state." },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "widgets",
            slice: "widgets",
            methodName: "uploadVersion",
            semantics: { access: "write", dataExposure: "content" },
            actionKind: { tag: "widget.upload", label: "Upload" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: fullReplace as never,
            },
          },
        },
      });
    // Read-only POST operation as fullReplace.writeOperation -> rejected
    expect(() =>
      compileWithForge(
        doc,
        makePolicy({
          readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
          writeOperation: "POST /accounts/{account_id}/widgets/{widget_id}/query",
          managedFields: [],
        }),
      ),
    ).toThrow(/writeOperation.*must reference an overlaid write or dynamic operation/);
    // Non-overlaid operation as fullReplace.writeOperation -> rejected
    expect(() =>
      compileWithForge(
        doc,
        makePolicy({
          readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
          writeOperation: "POST /accounts/{account_id}/widgets/{widget_id}/missing",
          managedFields: [],
        }),
      ),
    ).toThrow(/writeOperation.*must reference an overlaid write or dynamic operation/);
    // Read-only POST operation as verifiedSpecOmissions.schemaFromWriteOperation -> rejected
    expect(() =>
      compileWithForge(
        doc,
        makePolicy({
          readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
          managedFields: ["name"],
          verifiedSpecOmissions: {
            extra: {
              reason: "Attempt to borrow schema from read-only POST operation.",
              schemaFromWriteOperation: "POST /accounts/{account_id}/widgets/{widget_id}/query",
            },
          },
        }),
      ),
    ).toThrow(/schemaFromWriteOperation.*must reference an overlaid write or dynamic operation/);
    // Positive control: overlaid write operation succeeds
    const compiled = compileWithForge(
      doc,
      makePolicy({
        readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
        writeOperation: "POST /accounts/{account_id}/widgets/{widget_id}/versions",
        managedFields: ["name"],
        ignoredReadFields: { extra: "Not written by versions endpoint." },
      }),
    );
    expect(compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.managedFields).toEqual(["name"]);
  });

  it("checks destination enum membership and unsupported constraints before auto-carrying null-only read fields (Pass 41 Finding 2)", () => {
    const pathParams = [
      { name: "account_id", in: "path", required: true, schema: { type: "string" } },
      { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
    ];
    const makeDoc = (readModeSchema: Record<string, unknown>, writeModeSchema: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "Widgets", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getWidgetSettings",
            parameters: pathParams,
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          properties: { name: { type: "string" }, mode: readModeSchema },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidgetVersion",
            parameters: pathParams,
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { name: { type: "string" }, mode: writeModeSchema },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets",
          slice: "widgets",
          methodName: "uploadVersion",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widget.upload", label: "Upload" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: ["name"],
            },
          },
        },
      },
    });

    // Null-only read field cannot auto-carry into nullable write field whose enum excludes null
    expect(() =>
      compileWithForge(makeDoc({ type: "null" }, { type: ["string", "null"], enum: ["safe"] }), policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // Union read field containing a null branch cannot auto-carry into enum excluding null
    expect(() =>
      compileWithForge(
        makeDoc({ anyOf: [{ type: "string", enum: ["safe"] }, { type: "null" }] }, { type: ["string", "null"], enum: ["safe"] }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // Null-only read field cannot auto-carry into nullable write field with unsupported `not` constraint
    expect(() =>
      compileWithForge(makeDoc({ type: "null" }, { type: ["string", "null"], not: { const: null } }), policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // Positive control: destination enum explicitly includes null -> auto-carry succeeds
    const compiled = compileWithForge(makeDoc({ type: "null" }, { type: ["string", "null"], enum: ["safe", null] }), policy);
    expect(compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["mode"]);
  });

  it("excludes scalar and enum-constrained non-object branches from full-replace destination validation (Pass 42 Finding 2)", () => {
    const pathParams = [
      { name: "account_id", in: "path", required: true, schema: { type: "string" } },
      { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
    ];
    const makeDoc = (readSchema: Record<string, unknown>, writeSchema: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "Widgets", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getWidgetSettings",
            parameters: pathParams,
            responses: { "200": { description: "ok", content: { "application/json": { schema: readSchema } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidgetVersion",
            parameters: pathParams,
            requestBody: { required: true, content: { "application/json": { schema: writeSchema } } },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets",
          slice: "widgets",
          methodName: "uploadVersion",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widget.upload", label: "Upload" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: [],
            },
          },
        },
      },
    });

    const sourceModeOnly = { type: "object", properties: { mode: { type: "string" } }, required: ["mode"] };

    // Scalar `string` anyOf branch must NOT satisfy full-replace validation when the object branch requires `confirm`
    expect(() =>
      compileWithForge(
        makeDoc(sourceModeOnly, {
          anyOf: [
            { type: "string" },
            { type: "object", properties: { mode: { type: "string" }, confirm: { type: "boolean" } }, required: ["mode", "confirm"] },
          ],
        }),
        policy,
      ),
    ).toThrow(/branch requirements \(confirm\) are not guaranteed to be preserved/);

    // Scalar-only destination is rejected (either by extractWriteBodySchema or writeSchemaBranches filter)
    expect(() =>
      compileWithForge(makeDoc(sourceModeOnly, { anyOf: [{ type: "string" }, { type: "number" }] }), policy),
    ).toThrow(/has no satisfiable object schema branches|exposed 0 object properties/);

    // Scalar branch with non-applicable `properties` keyword still has no satisfiable object branch
    expect(() =>
      compileWithForge(makeDoc(sourceModeOnly, { type: "string", properties: { mode: { type: "string" } } }), policy),
    ).toThrow(/has no satisfiable object schema branches/);

    // Enum-constrained object branch cannot accept arbitrary projected objects either
    expect(() =>
      compileWithForge(
        makeDoc(sourceModeOnly, {
          anyOf: [
            { enum: [{ mode: "fixed" }] },
            { type: "object", properties: { mode: { type: "string" }, confirm: { type: "boolean" } }, required: ["mode", "confirm"] },
          ],
        }),
        policy,
      ),
    ).toThrow(/branch requirements \(confirm\) are not guaranteed to be preserved/);

    // Positive control: object branch requirements satisfied by source -> succeeds despite scalar sibling branch
    const compiled = compileWithForge(
      makeDoc(sourceModeOnly, {
        anyOf: [
          { type: "string" },
          { type: "object", properties: { mode: { type: "string" } }, required: ["mode"] },
        ],
      }),
      policy,
    );
    expect(compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["mode"]);
  });

  it("rejects carry-forward mappings whose source object uses patternProperties (Pass 43 Finding 2)", () => {
    const pathParams = [
      { name: "account_id", in: "path", required: true, schema: { type: "string" } },
      { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
    ];
    const makeDoc = (readMeta: Record<string, unknown>, writeMeta: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "Widgets", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getWidgetSettings",
            parameters: pathParams,
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      properties: { meta: readMeta, label: { type: "string" } },
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidgetVersion",
            parameters: pathParams,
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: { meta: writeMeta, label: { type: "string" } },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets",
          slice: "widgets",
          methodName: "uploadVersion",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widget.upload", label: "Upload" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: ["label"],
            },
          },
        },
      },
    });

    const sourcePatternClosed = {
      type: "object",
      properties: { mode: { type: "string" } },
      patternProperties: { "^x-": { type: "string" } },
      additionalProperties: false,
    };
    const destClosed = {
      type: "object",
      properties: { mode: { type: "string" } },
      additionalProperties: false,
    };

    // Source object with patternProperties + additionalProperties: false can carry x-* keys that closed destination rejects
    expect(() => compileWithForge(makeDoc(sourcePatternClosed, destClosed), policy)).toThrow(
      /incompatible read\/write OpenAPI schemas/,
    );

    // Also rejected when destination has typed additionalProperties or open additionalProperties (patternProperties not proven compatible)
    expect(() =>
      compileWithForge(
        makeDoc(sourcePatternClosed, {
          type: "object",
          properties: { mode: { type: "string" } },
          additionalProperties: { type: "number" },
        }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // Also rejected when patternProperties arrives via allOf alongside additionalProperties: false
    expect(() =>
      compileWithForge(
        makeDoc(
          {
            allOf: [
              { type: "object", properties: { mode: { type: "string" } }, patternProperties: { "^x-": { type: "string" } } },
              { type: "object", additionalProperties: false },
            ],
          },
          destClosed,
        ),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // Positive control: identical closed source without patternProperties compiles and auto-carries `meta`
    const compiled = compileWithForge(
      makeDoc(
        { type: "object", properties: { mode: { type: "string" } }, additionalProperties: false },
        destClosed,
      ),
      policy,
    );
    expect(
      compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields,
    ).toEqual(["meta"]);
  });

  it("keeps nullOnly intersection when allOf branches overlap only on null (Pass 46 Finding 3)", () => {
    const makeDoc = (sourceField: Record<string, unknown>, destField: Record<string, unknown>) => ({
      openapi: "3.1.0",
      info: { title: "allOf-null-overlap", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          get: {
            operationId: "getWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: { result: { type: "object", properties: { name: { type: "string" }, note: sourceField } } },
                    },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "updateWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", properties: { name: { type: "string" }, note: destField } },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}": {
          family: "widgets",
          slice: "widgets",
          methodName: "getWidget",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets",
          slice: "widgets",
          methodName: "updateWidget",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widget.update", label: "Update" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}",
              managedFields: ["name"],
            },
          },
        },
      },
    });
    const allOfNullOnly = { allOf: [{ type: ["number", "null"] }, { type: ["boolean", "null"] }] };

    // Matches direct `{ type: "null" }` against `{ type: "null" }` and `{ type: ["string", "null"] }` with preserveNull: true
    for (const destField of [{ type: "null" }, { type: ["string", "null"] }]) {
      const compiledAllOf = compileWithForge(makeDoc(allOfNullOnly, destField), policy);
      const compiledDirect = compileWithForge(makeDoc({ type: "null" }, destField), policy);
      const projAllOf = compiledAllOf.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
      const projDirect = compiledDirect.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection;
      expect(projAllOf?.autoCarryFields).toEqual(["note"]);
      expect(projAllOf?.fieldRules.note?.preserveNull).toBe(true);
      expect(projAllOf).toEqual(projDirect);
    }

    // Rejected against non-nullable destination
    expect(() => compileWithForge(makeDoc(allOfNullOnly, { type: "string" }), policy)).toThrow(/incompatible read\/write OpenAPI schemas/);

    // Still unsatisfiable when only one branch allows null
    expect(() =>
      compileWithForge(makeDoc({ allOf: [{ type: ["number", "null"] }, { type: "boolean" }] }, { type: ["string", "null"] }), policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // Enum values that exclude null remain unsatisfiable when narrowed to nullOnly
    expect(() =>
      compileWithForge(makeDoc({ allOf: [{ type: ["number", "null"], enum: [1] }, { type: ["boolean", "null"] }] }, { type: "null" }), policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
  });

  it("treats unconstrained {} schemas as nullable and guards __proto__ fieldRules without prototype mutation (Pass 49 Findings 1 & 2)", () => {
    const passTag = "Pass49";
    const makeDoc = (readProps: Record<string, unknown>, writeProps: Record<string, unknown>, readReq: string[] = [], writeReq: string[] = []): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: passTag, version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          get: {
            operationId: "getWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { name: { type: "string" }, ...readProps }, required: readReq },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "updateWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", properties: { name: { type: "string" }, ...writeProps }, required: writeReq },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}": {
          family: "widgets",
          slice: "widgets",
          methodName: "getWidget",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets",
          slice: "widgets",
          methodName: "updateWidget",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widget.update", label: "Update" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}",
              managedFields: ["name"],
            },
          },
        },
      },
    });

    // Finding 1a: required unconstrained `{}` subkey preserves valid `null` instead of dropping it
    const configSchema = { type: "object", properties: { value: {} }, required: ["value"] };
    const compiledConfig = compileWithForge(makeDoc({ config: configSchema, anyVal: {} }, { config: configSchema, anyVal: {} }), policy);
    const configProj = compiledConfig.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!;
    expect(configProj.fieldRules.config?.nullableSubkeys).toEqual(["value"]);
    expect(configProj.fieldRules.anyVal?.preserveNull).toBe(true);
    expect(configProj.fieldRules.anyVal?.preserveNullSubkeys).toBe(true);
    expect(projectFullReplaceSettings({ liveRaw: { config: { value: null }, anyVal: null }, overrides: {}, spec: configProj }).outgoing).toEqual({
      config: { value: null },
      anyVal: null,
    });
    expect(projectFullReplaceSettings({ liveRaw: { config: { value: null }, anyVal: { nested: null } }, overrides: {}, spec: configProj }).outgoing).toEqual({
      config: { value: null },
      anyVal: { nested: null },
    });

    // Finding 1b: unconstrained `{}` on read is rejected against non-nullable write `{ type: "string" }`,
    // and explicit nullable `oneOf` on read is also rejected (3.0 branch `nullable: true` and 3.1 `{ type: "null" }`),
    // while OAS 3.0 outer `nullable: true` over a non-nullable `oneOf` stays non-nullable.
    expect(() => compileWithForge(makeDoc({ note: {} }, { note: { type: "string" } }), policy)).toThrow(/incompatible read\/write OpenAPI schemas/);
    expect(() =>
      compileWithForge({ ...makeDoc({ note: { oneOf: [{ type: "string", nullable: true }] } }, { note: { type: "string" } }), openapi: "3.0.3" }, policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    const oas30OuterNullableRead = compileWithForge(
      { ...makeDoc({ note: { nullable: true, oneOf: [{ type: "string" }] } }, { note: { type: "string" } }), openapi: "3.0.3" },
      policy,
    ).operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!;
    expect(oas30OuterNullableRead.fieldRules.note?.preserveNull).toBeUndefined();
    expect(() =>
      compileWithForge(makeDoc({ note: { oneOf: [{ type: "string" }, { type: "null" }] } }, { note: { type: "string" } }), policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);


    // Finding 2: own `"__proto__"` schema property defines an own `fieldRules["__proto__"]` rule without mutating prototype,
    // so direct compilation preserves the rule and `compileWithForge` (via sanitizeCompiledCatalog) rejects the reserved key
    // instead of silently mutating Object.prototype / bypassing the normalization rule.
    const protoProps = JSON.parse(
      '{"__proto__":{"type":"object","properties":{"keep":{"type":"string"},"ro":{"type":"string","readOnly":true}}}}',
    ) as Record<string, unknown>;
    const protoDoc = makeDoc(protoProps, protoProps);
    expect(() => compileWithForge(protoDoc, policy)).toThrow(/cannot use reserved "__proto__" key/);
    const postOp = policy.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!;
    const resolvedProto = resolveAndValidateStateMapping(
      "POST /accounts/{account_id}/widgets/{widget_id}/versions",
      postOp.stateMapping!,
      policy.operations,
      protoDoc,
    );
    const protoProj = resolvedProto!.fullReplaceProjection!;
    expect(Object.getPrototypeOf(protoProj.fieldRules)).toBe(Object.prototype);
    expect(Object.hasOwn(protoProj.fieldRules, "__proto__")).toBe(true);
    expect(protoProj.fieldRules["__proto__"]?.readonlySubkeys).toEqual(["ro"]);
    const liveProto = JSON.parse('{"__proto__":{"keep":"ok","ro":"strip-me"}}') as Record<string, unknown>;
    const projectedProto = projectFullReplaceSettings({ liveRaw: liveProto, overrides: {}, spec: protoProj });
    expect(Object.hasOwn(projectedProto.outgoing, "__proto__")).toBe(true);
    expect(projectedProto.outgoing["__proto__"]).toEqual({ keep: "ok" });
  });

  it("never sets preserveNull or strips enum-constrained objects when destination enum forbids the normalized value (Pass 50 Finding 2)", () => {
    const passTag = "Pass50";
    const makeDoc = (readProps: Record<string, unknown>, writeProps: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: passTag, version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          get: {
            operationId: "getWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object", properties: readProps } } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "updateWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: writeProps } } } },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}": {
          family: "widgets",
          slice: "widgets",
          methodName: "getWidget",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets",
          slice: "widgets",
          methodName: "updateWidget",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widget.update", label: "Update" },
          delivery: "await-decision",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}", managedFields: [] },
          },
        },
      },
    });

    // 1. Enum excluding null overrides type:["string","null"] / nullable:true and rejects nullable source instead of emitting preserveNull:true.
    expect(() =>
      compileWithForge(
        makeDoc(
          { mode: { type: ["string", "null"], enum: ["a", null] } },
          { mode: { type: ["string", "null"], enum: ["a"] } },
        ),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    expect(() =>
      compileWithForge(
        makeDoc(
          { mode: { type: ["string", "null"], enum: ["a", null] } },
          { mode: { type: "string", nullable: true, enum: ["a"] } },
        ),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    expect(() =>
      compileWithForge(
        makeDoc(
          { mode: { type: ["string", "null"], enum: ["a", null] } },
          { mode: { allOf: [{ type: ["string", "null"] }, { enum: ["a"] }] } },
        ),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    expect(() =>
      compileWithForge(
        makeDoc(
          { mode: { type: ["string", "null"], enum: ["a", null] } },
          { mode: { allOf: [{ type: "string", nullable: true }, { enum: ["a"] }] } },
        ),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // 2. Same-type source with enum:["a"] against write { type:["string","null"], enum:["a"] } compiles WITHOUT preserveNull:true.
    const narrowedCompiled = compileWithForge(
      makeDoc(
        { mode: { type: "string", enum: ["a"] } },
        { mode: { type: ["string", "null"], enum: ["a"] } },
      ),
      policy,
    );
    const narrowedProj = narrowedCompiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!;
    expect(narrowedProj.autoCarryFields).toEqual(["mode"]);
    expect(narrowedProj.fieldRules["mode"]?.preserveNull).toBeUndefined();

    // 3. When destination enum explicitly includes null, nullable source compiles WITH preserveNull:true and preserves null at runtime.
    const nullableEnumCompiled = compileWithForge(
      makeDoc(
        { mode: { type: ["string", "null"], enum: ["a", null] } },
        { mode: { type: ["string", "null"], enum: ["a", null] } },
      ),
      policy,
    );
    const nullableEnumProj = nullableEnumCompiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!;
    expect(nullableEnumProj.fieldRules["mode"]?.preserveNull).toBe(true);
    expect(projectFullReplaceSettings({ liveRaw: { mode: null }, overrides: {}, spec: nullableEnumProj }).outgoing).toEqual({ mode: null });

    // 4. allOf narrowing { type:["string","null"] } with { enum:[null] } produces nullOnly, rejecting non-null source and accepting null-only source.
    expect(() =>
      compileWithForge(
        makeDoc(
          { mode: { type: ["string", "null"], enum: ["a", null] } },
          { mode: { allOf: [{ type: ["string", "null"] }, { enum: [null] }] } },
        ),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    const nullOnlyEnumCompiled = compileWithForge(
      makeDoc(
        { mode: { type: "null" } },
        { mode: { allOf: [{ type: ["string", "null"] }, { enum: [null] }] } },
      ),
      policy,
    );
    expect(nullOnlyEnumCompiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!.fieldRules["mode"]?.preserveNull).toBe(true);

    // 5. Object destination with enum rejects subkey-stripping normalization that could mutate the object outside the allowed enum.
    expect(() =>
      compileWithForge(
        makeDoc(
          { cfg: { type: "object", properties: { a: { type: ["string", "null"] }, ro: { type: "string", readOnly: true } }, enum: [{ a: null, ro: "x" }] } },
          { cfg: { type: "object", properties: { a: { type: ["string", "null"] } }, enum: [{ a: null, ro: "x" }] } },
        ),
        policy,
      ),
    ).toThrow(/violate destination enum after object normalization/);
    expect(() =>
      compileWithForge(
        makeDoc(
          { cfg: { type: "object", properties: { a: { type: ["string", "null"] } }, additionalProperties: false, enum: [{ a: null }] } },
          { cfg: { type: "object", properties: { a: { type: ["string", "null"] } }, additionalProperties: false, enum: [{ a: null }] } },
        ),
        policy,
      ),
    ).toThrow(/violate destination enum after object normalization/);
  });

  it("requires fullReplace readOperation 200 response to guarantee a non-null object unless ruled out by responseShape (Pass 57 Finding 2)", () => {
    const makeDoc = (readResponseSchema: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "ReadContractAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "ok", content: { "application/json": { schema: readResponseSchema } } } },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", required: ["mode"], properties: { mode: { type: "string" } } },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makePolicy = (readResponseShape?: Record<string, unknown>) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "account-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "Widgets",
            slice: "widgets",
            methodName: "getSettings",
            semantics: { access: "read", dataExposure: "metadata" },
            ...(readResponseShape ? { responseShape: readResponseShape as never } : {}),
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "Widgets",
            slice: "widgets",
            methodName: "uploadWidget",
            semantics: { access: "write", dataExposure: "metadata" },
            actionKind: { tag: "widget.upload", label: "Upload Widget" },
            delivery: "await-decision",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] },
            },
          },
        },
      });
    const requiredModeObj = { type: "object", required: ["mode"], properties: { mode: { type: "string" } } };

    // 1. Envelope missing required: ["result"] is rejected when read operation lacks a responseShape requiring result.
    expect(() =>
      compileWithForge(makeDoc({ type: "object", properties: { result: requiredModeObj } }), makePolicy()),
    ).toThrow(/does not guarantee a non-null object response/);

    // 2. Envelope with nullable result or union non-object result is rejected without a runtime responseShape contract.
    expect(() =>
      compileWithForge(
        { ...makeDoc({ type: "object", required: ["result"], properties: { result: { ...requiredModeObj, nullable: true } } }), openapi: "3.0.3" },
        makePolicy(),
      ),
    ).toThrow(/does not guarantee a non-null object response/);
    expect(() =>
      compileWithForge(
        makeDoc({ type: "object", required: ["result"], properties: { result: { oneOf: [requiredModeObj, { type: "null" }] } } }),
        makePolicy(),
      ),
    ).toThrow(/does not guarantee a non-null object response/);
    expect(() =>
      compileWithForge(
        makeDoc({ type: "object", required: ["result"], properties: { result: { oneOf: [requiredModeObj, { type: "string" }] } } }),
        makePolicy(),
      ),
    ).toThrow(/does not guarantee a non-null object response/);

    // 3. Direct (non-envelope) nullable or union non-object response is rejected.
    expect(() =>
      compileWithForge({ ...makeDoc({ ...requiredModeObj, nullable: true }), openapi: "3.0.3" }, makePolicy()),
    ).toThrow(/does not guarantee a non-null object response/);
    expect(() =>
      compileWithForge(makeDoc({ ...requiredModeObj, type: ["object", "null"] }), makePolicy()),
    ).toThrow(/does not guarantee a non-null object response/);
    expect(() =>
      compileWithForge(makeDoc({ oneOf: [requiredModeObj, { type: "string" }] }), makePolicy()),
    ).toThrow(/does not guarantee a non-null object response/);

    // 4. Read operation responseShape requiring a non-null object result rules out optional/nullable/non-object result branches.
    const strictEnvelopeShape = { resultPresence: "required", resultShape: { kind: "object" } };
    const compiledOptionalResult = compileWithForge(
      makeDoc({ type: "object", properties: { result: { ...requiredModeObj, nullable: true } } }),
      makePolicy(strictEnvelopeShape),
    );
    expect(compiledOptionalResult.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!.autoCarryFields).toEqual(["mode"]);

    const compiledUnionResult = compileWithForge(
      makeDoc({ type: "object", properties: { result: { oneOf: [requiredModeObj, { type: "string" }, { type: "null" }] } } }),
      makePolicy(strictEnvelopeShape),
    );
    expect(compiledUnionResult.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!.autoCarryFields).toEqual(["mode"]);

    // 5. Even with responseShape, allowEmptyBody or resultPresence: "optional" cannot rescue optional/nullable result.
    expect(() =>
      compileWithForge(
        makeDoc({ type: "object", properties: { result: requiredModeObj } }),
        makePolicy({ resultPresence: "required", allowEmptyBody: true, resultShape: { kind: "object" } }),
      ),
    ).toThrow(/does not guarantee a non-null object response/);
    expect(() =>
      compileWithForge(
        makeDoc({ type: "object", properties: { result: requiredModeObj } }),
        makePolicy({ resultPresence: "optional", resultShape: { kind: "object" } }),
      ),
    ).toThrow(/does not guarantee a non-null object response/);
    expect(() =>
      compileWithForge(
        makeDoc({ type: "object", required: ["result"], properties: { result: requiredModeObj } }),
        makePolicy({ resultPresence: "required", resultShape: { kind: "array" } }),
      ),
    ).toThrow(/does not guarantee a non-null object response/);
  });

  it("rejects nested writeOnly subschemas on read or write branches during fullReplace auto-carry (Pass 59 Finding 2)", () => {
    const makeDoc = (readField: Record<string, unknown>, writeField: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "NestedWriteOnlyAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", required: ["result"], properties: { result: { type: "object", properties: { cfg: readField, ok: { type: "string" } } } } },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object", properties: { cfg: writeField, ok: { type: "string" } } } } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makePolicy = (managedFields: string[] = []) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "account-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "Widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "Widgets", slice: "widgets", methodName: "uploadVersion", semantics: { access: "write", dataExposure: "metadata" },
            actionKind: { tag: "widget.upload", label: "Upload" }, delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields },
            },
          },
        },
      });
    const objWithWriteOnlyProp = { type: "object", properties: { name: { type: "string" }, token: { type: "string", writeOnly: true } } };
    const plainObj = { type: "object", properties: { name: { type: "string" }, token: { type: "string" } } };
    const arrWithWriteOnlyItems = { type: "array", items: { type: "object", properties: { secret: { type: "string", writeOnly: true } } } };
    const plainArr = { type: "array", items: { type: "object", properties: { secret: { type: "string" } } } };
    const objWithWriteOnlyAddl = { type: "object", additionalProperties: { type: "string", writeOnly: true } };
    const plainAddl = { type: "object", additionalProperties: { type: "string" } };
    const contradictoryProp = { type: "object", properties: { secret: { type: "string", readOnly: true, writeOnly: true } } };
    const unionWithWriteOnly = { oneOf: [{ type: "object", properties: { mode: { type: "string" } } }, objWithWriteOnlyProp] };
    const plainUnion = { oneOf: [{ type: "object", properties: { mode: { type: "string" } } }, plainObj] };

    for (const [readSchema, writeSchema] of [
      [objWithWriteOnlyProp, plainObj],
      [plainObj, objWithWriteOnlyProp],
      [objWithWriteOnlyProp, objWithWriteOnlyProp],
      [arrWithWriteOnlyItems, plainArr],
      [plainArr, arrWithWriteOnlyItems],
      [objWithWriteOnlyAddl, plainAddl],
      [plainAddl, objWithWriteOnlyAddl],
      [contradictoryProp, plainObj],
      [plainObj, contradictoryProp],
      [unionWithWriteOnly, plainUnion],
      [plainUnion, unionWithWriteOnly],
    ] as const) {
      expect(() => compileWithForge(makeDoc(readSchema, writeSchema), makePolicy())).toThrow(/incompatible read\/write/);
    }
    const managed = compileWithForge(makeDoc(objWithWriteOnlyProp, objWithWriteOnlyProp), makePolicy(["cfg"]));
    expect(managed.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!.autoCarryFields).toEqual(["ok"]);
  });

  it("compiles droppedReadFields and fallbackFullReplace projections with validation (Pass 59 Finding 1)", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "FallbackReplaceAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/versions/{version_id}": {
          get: {
            operationId: "getModern",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
              { name: "version_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          properties: {
                            mode: { type: "string" },
                            id: { type: "string" },
                            deps: { type: "array", items: { type: "string" } },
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
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getLegacy",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          properties: {
                            mode: { type: "string" },
                            legacy_only: { type: "boolean" },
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
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
              schema: {
                type: "object",
                properties: {
                  mode: { type: "string" },
                  secret_seed: { type: "string", writeOnly: true },
                },
              },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const makePolicy = (stateMapping: Record<string, unknown>) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "account-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/versions/{version_id}": {
            family: "Widgets", slice: "widgets", methodName: "getModern", semantics: { access: "read", dataExposure: "metadata" },
          },
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "Widgets", slice: "widgets", methodName: "getLegacy", semantics: { access: "read", dataExposure: "metadata" },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "Widgets", slice: "widgets", methodName: "uploadVersion", semantics: { access: "write", dataExposure: "metadata" },
            actionKind: { tag: "widget.upload", label: "Upload" }, delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: stateMapping as never,
          },
        },
      });
    const compiled = compileWithForge(
      doc,
      makePolicy({
        fullReplace: {
          readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/versions/{version_id}",
          managedFields: [],
          ignoredReadFields: { id: "Read-only version ID." },
          droppedReadFields: { deps: "Intentionally dropped so runtime escalates when populated." },
        },
        fallbackFullReplace: [
          {
            readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
            managedFields: [],
            ignoredReadFields: { legacy_only: "Script-level setting not overwritten by version upload." },
          },
        ],
      }),
    );
    const sm = compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!;
    expect(sm.fullReplaceProjection!.autoCarryFields).toEqual(["mode"]);
    expect(sm.fullReplaceProjection!.ignoredReadFields).toEqual(["id"]);
    expect(sm.fullReplaceProjection!.droppedReadFields).toEqual(["deps"]);
    expect(sm.fullReplaceProjection!.documentedDroppedReadFields).toEqual({
      deps: "Intentionally dropped so runtime escalates when populated.",
    });
    expect(sm.fullReplaceProjection!.unreadableWriteFields).toEqual(["secret_seed"]);
    expect(sm.fallbackFullReplaceProjections).toHaveLength(1);
    expect(sm.fallbackFullReplaceProjections![0]!.autoCarryFields).toEqual(["mode"]);
    expect(sm.fallbackFullReplaceProjections![0]!.ignoredReadFields).toEqual(["legacy_only"]);

    // Duplicate readOperation in fallbackFullReplace fails closed
    expect(() =>
      compileWithForge(
        doc,
        makePolicy({
          fullReplace: {
            readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/versions/{version_id}",
            managedFields: [],
            ignoredReadFields: { id: "Read-only." },
            droppedReadFields: { deps: "Dropped." },
          },
          fallbackFullReplace: [
            {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/versions/{version_id}",
              managedFields: [],
              ignoredReadFields: { id: "Read-only." },
              droppedReadFields: { deps: "Dropped." },
            },
          ],
        }),
      ),
    ).toThrow(/duplicates readOperation/);

    // fallbackFullReplace without primary fullReplace fails closed
    expect(() =>
      compileWithForge(
        doc,
        makePolicy({
          fallbackFullReplace: [
            {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: [],
              ignoredReadFields: { legacy_only: "Ignored." },
            },
          ],
        }),
      ),
    ).toThrow(/requires fullReplace/);

    // droppedReadFields rejecting missing field
    expect(() =>
      compileWithForge(
        doc,
        makePolicy({
          fullReplace: {
            readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/versions/{version_id}",
            managedFields: [],
            ignoredReadFields: { id: "Read-only." },
            droppedReadFields: { nonexistent: "Bad." },
          },
        }),
      ),
    ).toThrow(/does not exist in readOperation/);

    // droppedReadFields rejecting a field that is writable in the destination write schema
    expect(() =>
      compileWithForge(
        doc,
        makePolicy({
          fullReplace: {
            readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/versions/{version_id}",
            managedFields: [],
            ignoredReadFields: { id: "Read-only." },
            droppedReadFields: { mode: "Stale drop entry for a field the write schema now accepts." },
          },
        }),
      ),
    ).toThrow(/is already writable in destination/);
  });

  it("resolves writePropertyPath through oneOf/anyOf request schema branches and rejects partial coverage (Pass 64 Finding 1)", () => {
    const settingsPath = "/accounts/{account_id}/widgets/{widget_id}/settings";
    const versionsPath = "/accounts/{account_id}/widgets/{widget_id}/versions";
    const getOp = `GET ${settingsPath}`;
    const postOp = `POST ${versionsPath}`;
    const makeDoc = (multipartSchema: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "Widget API", version: "1.0.0" },
      paths: {
        [settingsPath]: {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          required: ["mode"],
                          properties: {
                            mode: { type: "string" },
                            compatibility_date: { type: "string" },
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
        [versionsPath]: {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "multipart/form-data": { schema: multipartSchema } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makePolicy = (writePropertyPath: string) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "account-probe" } },
        operations: {
          [getOp]: {
            family: "Widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" },
          },
          [postOp]: {
            family: "Widgets", slice: "widgets", methodName: "uploadVersion",
            semantics: { access: "write", dataExposure: "metadata", requestCodec: "multipart" },
            blobTransport: makeTestUploadBlobTransport(["multipart/form-data"]),
            actionKind: { tag: "widget.upload", label: "Upload" }, delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false, executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: {
                readOperation: getOp,
                writePropertyPath,
                managedFields: ["main_module"],
              },
            },
          },
        },
      });
    const metaSchema = {
      type: "object",
      required: ["main_module", "mode"],
      properties: {
        main_module: { type: "string" },
        mode: { type: "string" },
        compatibility_date: { type: "string" },
      },
    };
    // Both anyOf branches supply metadata -> compiles cleanly
    const compiled = compileWithForge(
      makeDoc({
        anyOf: [
          { type: "object", required: ["metadata", "files"], properties: { metadata: metaSchema, files: { type: "string" } } },
          { type: "object", required: ["metadata", "script"], properties: { metadata: metaSchema, script: { type: "string" } } },
        ],
      }),
      makePolicy("metadata"),
    );
    const proj = compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!;
    expect(proj.autoCarryFields).toEqual(["compatibility_date", "mode"]);
    expect(proj.managedFields).toEqual(["main_module"]);

    // Identical oneOf metadata branches cannot prove exclusivity -> fails closed
    expect(() =>
      compileWithForge(
        makeDoc({
          oneOf: [
            { type: "object", required: ["metadata", "files"], properties: { metadata: metaSchema, files: { type: "string" } } },
            { type: "object", required: ["metadata", "script"], properties: { metadata: metaSchema, script: { type: "string" } } },
          ],
        }),
        makePolicy("metadata"),
      ),
    ).toThrow(/oneOf branches are not guaranteed to match exclusively/);

    // Nested multi-segment writePropertyPath through anyOf + oneOf -> compiles cleanly
    const nested = compileWithForge(
      makeDoc({
        anyOf: [
          {
            type: "object",
            properties: {
              wrapper: {
                oneOf: [
                  { type: "object", properties: { metadata: metaSchema, a: { type: "string" } } },
                  { type: "object", properties: { metadata: metaSchema, b: { type: "string" } } },
                ],
              },
            },
          },
          { type: "object", properties: { wrapper: { type: "object", properties: { metadata: metaSchema } } } },
        ],
      }),
      makePolicy("wrapper.metadata"),
    );
    expect(nested.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!.autoCarryFields).toEqual([
      "compatibility_date",
      "mode",
    ]);

    // Missing metadata in one viable oneOf branch fails closed
    expect(() =>
      compileWithForge(
        makeDoc({
          oneOf: [
            { type: "object", required: ["metadata"], properties: { metadata: metaSchema } },
            { type: "object", required: ["raw_only"], properties: { raw_only: { type: "string" } } },
          ],
        }),
        makePolicy("metadata"),
      ),
    ).toThrow(/property "metadata" \(from "metadata"\) was not found/);

    // Non-object (null) viable oneOf branch fails closed
    expect(() =>
      compileWithForge(
        makeDoc({
          oneOf: [
            { type: "object", required: ["metadata"], properties: { metadata: metaSchema } },
            { type: "null" },
          ],
        }),
        makePolicy("metadata"),
      ),
    ).toThrow(/property "metadata" \(from "metadata"\) was not found/);

    // Viable oneOf branch with unsatisfiable property (false) fails closed
    expect(() =>
      compileWithForge(
        makeDoc({
          oneOf: [
            { type: "object", required: ["metadata"], properties: { metadata: metaSchema } },
            { type: "object", properties: { metadata: false } },
          ],
        }),
        makePolicy("metadata"),
      ),
    ).toThrow(/property "metadata" \(from "metadata"\) is unsatisfiable/);
  });

  it("preserves parent oneOf exclusivity when descending writePropertyPath into nested write schemas", () => {
    const settingsPath = "/accounts/{account_id}/widgets/{widget_id}/settings";
    const versionsPath = "/accounts/{account_id}/widgets/{widget_id}/versions";
    const getOp = `GET ${settingsPath}`;
    const postOp = `POST ${versionsPath}`;
    const makeDoc = (readSettingSchema: Record<string, unknown>, writeBodySchema: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "Widget API", version: "1.0.0" },
      paths: {
        [settingsPath]: {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          required: ["setting"],
                          properties: { setting: readSettingSchema },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        [versionsPath]: {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "multipart/form-data": { schema: writeBodySchema } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makePolicy = (writePropertyPath: string) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
        operations: {
          [getOp]: { family: "Widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
          [postOp]: {
            family: "Widgets",
            slice: "widgets",
            methodName: "uploadVersion",
            semantics: { access: "write", dataExposure: "metadata", requestCodec: "multipart" },
            blobTransport: makeTestUploadBlobTransport(["multipart/form-data"]),
            actionKind: { tag: "widget.upload", label: "Upload" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: { fullReplace: { readOperation: getOp, writePropertyPath, managedFields: ["main_module"] } },
          },
        },
      });
    const metaBranch = (settingSchema: Record<string, unknown>) => ({
      type: "object",
      required: ["main_module", "setting"],
      properties: { main_module: { type: "string" }, setting: settingSchema },
    });

    // Overlapping oneOf branches (maxLength: 6 vs minLength: 4 allows "editor" in both) must fail closed
    expect(() =>
      compileWithForge(
        makeDoc(
          { type: "string", maxLength: 6 },
          {
            oneOf: [
              { type: "object", required: ["metadata"], properties: { metadata: metaBranch({ type: "string", maxLength: 6 }) } },
              { type: "object", required: ["metadata"], properties: { metadata: metaBranch({ type: "string", minLength: 4 }) } },
            ],
          },
        ),
        makePolicy("metadata"),
      ),
    ).toThrow(/oneOf branches are not guaranteed to match exclusively/);

    // Multi-segment writePropertyPath preserves nested oneOf exclusivity
    expect(() =>
      compileWithForge(
        makeDoc(
          { type: "string", maxLength: 6 },
          {
            type: "object",
            properties: {
              wrapper: {
                oneOf: [
                  { type: "object", required: ["metadata"], properties: { metadata: metaBranch({ type: "string", maxLength: 6 }) } },
                  { type: "object", required: ["metadata"], properties: { metadata: metaBranch({ type: "string", minLength: 4 }) } },
                ],
              },
            },
          },
        ),
        makePolicy("wrapper.metadata"),
      ),
    ).toThrow(/oneOf branches are not guaranteed to match exclusively/);

    // allOf base + oneOf overlapping branches must also fail closed
    expect(() =>
      compileWithForge(
        makeDoc(
          { type: "string", maxLength: 6 },
          {
            type: "object",
            properties: { metadata: { type: "object", required: ["main_module"], properties: { main_module: { type: "string" } } } },
            oneOf: [
              { type: "object", properties: { metadata: { type: "object", required: ["setting"], properties: { setting: { type: "string", maxLength: 6 } } } } },
              { type: "object", properties: { metadata: { type: "object", required: ["setting"], properties: { setting: { type: "string", minLength: 4 } } } } },
            ],
          },
        ),
        makePolicy("metadata"),
      ),
    ).toThrow(/oneOf branches are not guaranteed to match exclusively/);

    // Mutually exclusive oneOf branches (maxLength: 3 vs minLength: 4) with matching read schema compile cleanly
    const exclusive = compileWithForge(
      makeDoc(
        { type: "string", maxLength: 3 },
        {
          oneOf: [
            { type: "object", required: ["metadata"], properties: { metadata: metaBranch({ type: "string", maxLength: 3 }) } },
            { type: "object", required: ["metadata"], properties: { metadata: metaBranch({ type: "string", minLength: 4 }) } },
          ],
        },
      ),
      makePolicy("metadata"),
    );
    expect(exclusive.operations[postOp]!.stateMapping!.fullReplaceProjection!.autoCarryFields).toEqual(["setting"]);
    // Non-object sibling metadata branch in oneOf is disjoint from object payload and neither matches nor conflicts
    const objVsString = compileWithForge(
      makeDoc(
        { type: "string", maxLength: 3 },
        {
          oneOf: [
            { type: "object", required: ["metadata"], properties: { metadata: metaBranch({ type: "string", maxLength: 3 }) } },
            { type: "object", required: ["metadata"], properties: { metadata: { type: "string" } } },
          ],
        },
      ),
      makePolicy("metadata"),
    );
    expect(objVsString.operations[postOp]!.stateMapping!.fullReplaceProjection!.autoCarryFields).toEqual(["setting"]);
  });

  it("compiles minProperties, maxProperties, and oneOf objectBranches into fieldRules and enforces them after merging overrides (Pass 68 Finding 3)", () => {
    const policyFieldSchema = {
      oneOf: [
        {
          type: "object",
          required: ["retries"],
          maxProperties: 1,
          additionalProperties: { type: "number" },
          properties: { retries: { type: "number" } },
        },
        {
          type: "object",
          required: ["duration"],
          maxProperties: 1,
          additionalProperties: { type: "number" },
          properties: { duration: { type: "number" } },
        },
      ],
    };
    const closedUnionSchema = {
      oneOf: [
        {
          type: "object",
          required: ["region"],
          additionalProperties: false,
          properties: { region: { type: "string" } },
        },
        {
          type: "object",
          required: ["hostname"],
          additionalProperties: false,
          properties: { hostname: { type: "string" } },
        },
        {
          type: "object",
          required: ["mode", "region"],
          additionalProperties: false,
          properties: { mode: { type: "string" }, region: { type: "string" } },
        },
      ],
    };
    const boundedSchema = {
      type: "object",
      minProperties: 2,
      maxProperties: 3,
      additionalProperties: false,
      properties: {
        a: { type: "number" },
        b: { type: "number" },
        c: { type: "number" },
        d: { type: "number" },
      },
    };
    const objSchema = {
      type: "object",
      properties: {
        policy: policyFieldSchema,
        placement: closedUnionSchema,
        bounds: boundedSchema,
      },
    };
    const doc = {
      openapi: "3.1.0",
      info: { title: "Object Bounds API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "OK",
                content: { "application/json": { schema: objSchema } },
              },
            },
          },
          patch: {
            operationId: "patchSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: objSchema } },
            },
            responses: {
              "200": {
                description: "OK",
                content: { "application/json": { schema: objSchema } },
              },
            },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id", "widget_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "PATCH /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "patchSettings",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widget.patch", label: "Patch" },
          delivery: "continue-with-simulation",
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "resource",
            costImpact: "none",
            permissionChange: false,
          },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: [],
            },
          },
        },
      },
    });
    const compiled = compileWithForge(doc, policy);
    const spec = compiled.operations["PATCH /accounts/{account_id}/widgets/{widget_id}/settings"]?.stateMapping?.fullReplaceProjection;
    if (!spec) throw new Error("expected fullReplaceProjection");

    expect(spec.fieldRules.policy?.objectBranches).toEqual([
      { requiredSubkeys: ["duration"], maxProperties: 1 },
      { requiredSubkeys: ["retries"], maxProperties: 1 },
    ]);
    expect(spec.fieldRules.placement?.objectBranches).toEqual([
      { allowedSubkeys: ["hostname"], requiredSubkeys: ["hostname"] },
      { allowedSubkeys: ["mode", "region"], requiredSubkeys: ["mode", "region"] },
      { allowedSubkeys: ["region"], requiredSubkeys: ["region"] },
    ]);
    expect(spec.fieldRules.bounds?.minProperties).toBe(2);
    expect(spec.fieldRules.bounds?.maxProperties).toBe(3);

    const mergeableKeys = new Set(["policy", "placement", "bounds"]);
    // Merging { duration: 5 } onto live { retries: 2 } fails closed
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { policy: { retries: 2 } },
        overrides: { policy: { duration: 5 } },
        spec,
        mergeableKeys,
      }),
    ).toThrow(/do not match any allowed schema branch/);
    // Clearing retries and setting duration succeeds
    expect(
      projectFullReplaceSettings({
        liveRaw: { policy: { retries: 2 } },
        overrides: { policy: { retries: null, duration: 5 } },
        spec,
        mergeableKeys,
      }).outgoing,
    ).toEqual({ policy: { duration: 5 } });

    // Cross-branch placement combination { region, hostname } fails closed, valid branch succeeds
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { placement: { region: "aws:us-east-1" } },
        overrides: { placement: { hostname: "api.example.com" } },
        spec,
        mergeableKeys,
      }),
    ).toThrow(/do not match any allowed schema branch/);
    expect(
      projectFullReplaceSettings({
        liveRaw: { placement: { region: "aws:us-east-1" } },
        overrides: { placement: { mode: "targeted" } },
        spec,
        mergeableKeys,
      }).outgoing,
    ).toEqual({ placement: { mode: "targeted", region: "aws:us-east-1" } });

    // Single-branch minProperties/maxProperties enforced after merge
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { bounds: { a: 1, b: 2, c: 3 } },
        overrides: { bounds: { d: 4 } },
        spec,
        mergeableKeys,
      }),
    ).toThrow(/allows at most 3 properties/);
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { bounds: { a: 1, b: 2 } },
        overrides: { bounds: { b: null } },
        spec,
        mergeableKeys,
      }),
    ).toThrow(/requires at least 2 properties/);
    expect(
      projectFullReplaceSettings({
        liveRaw: { bounds: { a: 1, b: 2 } },
        overrides: { bounds: { c: 3 } },
        spec,
        mergeableKeys,
      }).outgoing,
    ).toEqual({ bounds: { a: 1, b: 2, c: 3 } });
  });

  it("rejects merged overrides that match two oneOf branches unless the branches are value-disjoint or anyOf", () => {
    const num = { type: "number" };
    const branch = (required: string[], extra: Record<string, unknown> = {}) => ({
      type: "object",
      required,
      additionalProperties: false,
      properties: { a: num, b: num, ...extra },
    });
    const kind = (value: string) => ({ kind: { type: "string", enum: [value] } });
    const onlyA = { type: "object", required: ["a"], additionalProperties: false, properties: { a: num } };
    const settings = (properties: Record<string, unknown>) => ({ "application/json": { schema: { type: "object", properties } } });
    const path = "/accounts/{account_id}/widgets/{widget_id}/settings";
    const parameters = ["account_id", "widget_id"].map((name) => ({ name, in: "path", required: true, schema: { type: "string" } }));
    const boxed = { oneOf: [["x", "a"], ["y", "b"]].map(([mode, key]) => ({ type: "object", required: ["kind", key], additionalProperties: false, properties: { [key!]: num, kind: { type: "object", properties: { mode: { type: "string" }, level: num }, const: { mode, level: 1 } } } })) };
    // JSON has one zero, so these two branches carry the same discriminator.
    // Key rules ignore numeric bounds, so these branches compile to one rule.
    const twin = (maximum: number) => branch(["kind", "a"], { kind: { const: { level: 0 } }, a: { type: "number", maximum } });
    const signed = { oneOf: [branch(["kind", "a"], { kind: { const: { level: -0 } } }), branch(["kind", "b"], { kind: { const: { level: 0 } } })] };
    const readContent = settings({
      twin: twin(5), boxed, signed: { ...onlyA, required: ["kind", "a"], properties: { a: num, kind: { const: { level: -0 } } } },
      variant: { oneOf: [["x", "a"], ["y", "b"]].map(([tag, key]) => ({ type: "object", required: ["kind", key], additionalProperties: false, properties: { [key!]: num, ...kind(tag!) } })) },
      exclusive: onlyA,
      nested: onlyA,
      loose: onlyA,
      tagged: { type: "object", required: ["kind", "a"], additionalProperties: false, properties: { a: num, ...kind("x") } },
    });
    const writeContent = settings({
      twin: { anyOf: [twin(5), twin(9)] }, boxed, signed,
      variant: { oneOf: [["x", "a"], ["y", "b"]].map(([tag, key]) => ({ type: "object", required: ["kind", key], additionalProperties: false, properties: { [key!]: num, ...kind(tag!) } })) },
      exclusive: { oneOf: [branch(["a"]), branch(["b"])] },
      nested: { anyOf: [{ oneOf: [branch(["a"]), branch(["b"])] }, branch(["a", "b", "c"], { c: num })] },
      loose: { anyOf: [branch(["a"]), branch(["b"])] },
      tagged: { oneOf: [branch(["kind"], kind("x")), branch(["kind"], kind("y"))] },
    });
    const doc = {
      openapi: "3.1.0",
      info: { title: "Exclusive Branch API", version: "1.0.0" },
      paths: {
        [path]: {
          get: { operationId: "getSettings", parameters, responses: { "200": { description: "OK", content: readContent } } },
          patch: {
            operationId: "patchSettings",
            parameters,
            requestBody: { required: true, content: writeContent },
            responses: { "200": { description: "OK", content: readContent } },
          },
        },
      },
    } as unknown as RawOpenApiDocument;
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "account-probe" } },
      operations: {
        [`GET ${path}`]: {
          family: "Widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        [`PATCH ${path}`]: {
          family: "Widgets",
          slice: "widgets",
          methodName: "patchSettings",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widget.patch", label: "Patch" },
          delivery: "continue-with-simulation",
          risk: { effect: "modify", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: `GET ${path}`, managedFields: [] } },
        },
      },
    });
    const spec = compileWithForge(doc, policy).operations[`PATCH ${path}`]?.stateMapping?.fullReplaceProjection;
    if (!spec) throw new Error("expected fullReplaceProjection");
    const project = (field: string, live: Record<string, unknown>, override: Record<string, unknown>) =>
      projectFullReplaceSettings({ liveRaw: { [field]: live }, overrides: { [field]: override }, spec, mergeableKeys: new Set([field]) }).outgoing[field];

    expect(() => project("exclusive", { a: 1 }, { b: 2 })).toThrow(/do not match any allowed schema branch/);
    expect(project("exclusive", { a: 1 }, { a: 3 })).toEqual({ a: 3 });
    expect(project("exclusive", { a: 1 }, { a: null, b: 2 })).toEqual({ b: 2 });
    expect(() => project("nested", { a: 1 }, { b: 2 })).toThrow(/do not match any allowed schema branch/);
    expect(project("nested", { a: 1 }, { b: 2, c: 3 })).toEqual({ a: 1, b: 2, c: 3 });
    expect(project("loose", { a: 1 }, { b: 2 })).toEqual({ a: 1, b: 2 });
    expect(project("tagged", { kind: "x", a: 1 }, { b: 2 })).toEqual({ kind: "x", a: 1, b: 2 });

    // A discriminator's merged value picks the branch, so matching keys alone must not pass.
    expect(() => project("variant", { kind: "x", a: 1 }, { kind: "y" })).toThrow(/do not match any allowed schema branch/);
    expect(project("variant", { kind: "x", a: 1 }, { kind: "y", a: null, b: 2 })).toEqual({ kind: "y", b: 2 });
    expect(project("variant", { kind: "x", a: 1 }, { a: 3 })).toEqual({ kind: "x", a: 3 });
    // An object-valued discriminator is compared by JSON value, not by reference or key order.
    expect(project("boxed", { kind: { level: 1, mode: "x" }, a: 1 }, { a: 3 })).toEqual({ kind: { level: 1, mode: "x" }, a: 3 });
    expect(() => project("boxed", { kind: { level: 1, mode: "x" }, a: 1 }, { kind: { mode: "y", level: 1 } })).toThrow(/do not match any allowed schema branch/);
    expect(() => project("signed", { kind: { level: 0 }, a: 1 }, { b: 2 })).toThrow(/do not match any allowed schema branch/);
    expect(project("signed", { kind: { level: 0 }, a: 1 }, { a: 3 })).toEqual({ kind: { level: 0 }, a: 3 });
    // A constant every branch shares tells none apart, yet other values match no branch.
    expect(() => project("signed", { kind: { level: 0 }, a: 1 }, { kind: { level: 1 } })).toThrow(/do not match any allowed schema branch/);
    expect(() => project("twin", { kind: { level: 0 }, a: 1 }, { kind: { level: 1 } })).toThrow(/do not match any allowed schema branch/);
    expect(project("twin", { kind: { level: 0 }, a: 1 }, { a: 3 })).toEqual({ kind: { level: 0 }, a: 3 });
    const typed = structuredClone(doc) as unknown as { paths: Record<string, { patch: { requestBody: { content: typeof writeContent } } }> };
    const closed = (properties: Record<string, unknown>) => ({ type: "object", required: Object.keys(properties), additionalProperties: false, properties });
    Object.assign(typed.paths[path]!.patch.requestBody.content["application/json"].schema.properties, { exclusive: { anyOf: [closed({ a: { type: "string" }, b: num }), closed({ a: num })] } });
    expect(() => compileWithForge(typed as unknown as RawOpenApiDocument, policy)).toThrow(/told apart by the type of "a"/);
    // Rules that only see keys cannot express these overlaps, so they must not compile.
    const c = { c: num };
    const undecidable = {
      "sibling constrains a shared value": { oneOf: [branch(["a"], { kind: { type: "string", enum: ["x", "y"] } }), branch(["b"], kind("y"))] },
      "sibling has its own overlapping oneOf": { oneOf: [branch(["a"], c), { oneOf: [branch(["b"], c), branch(["c"], c)] }] },
    };
    for (const [name, exclusive] of Object.entries(undecidable)) {
      const clash = structuredClone(doc) as unknown as { paths: Record<string, { patch: { requestBody: { content: typeof writeContent } } }> };
      Object.assign(clash.paths[path]!.patch.requestBody.content["application/json"].schema.properties, { exclusive });
      expect(() => compileWithForge(clash as unknown as RawOpenApiDocument, policy), name).toThrow(
        /field "exclusive" has overlapping oneOf branches that object keys alone cannot tell apart/,
      );
    }
  });

  it("enforces owning operation primary constraints and fail-closed lookup in resolveActionPolicy/resolveActionPolicyHints (Pass 69 Finding 2)", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.1.0",
      info: { title: "Variant Policy API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          delete: {
            operationId: "deleteWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "DELETE /accounts/{account_id}/widgets/{widget_id}": {
          family: "Widgets",
          slice: "widgets",
          methodName: "deleteWidget",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widgets.delete", label: "Delete Widget" },
          delivery: "await-decision",
          risk: { effect: "destructive", reversibility: "irreversible", blastRadius: "account", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          variants: {
            force: {
              actionKind: { tag: "widgets.force_delete", label: "Force Delete Widget" },
              delivery: "continue-with-simulation",
              risk: { effect: "modify", reversibility: "automatic", blastRadius: "item", costImpact: "none", permissionChange: false },
              autoApprovable: true,
            },
          },
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    const compiled = compileWithForge(doc, policy);
    const resolver = createPolicyCatalogResolver(compiled);

    // Variant direct lookup monotonically inherits primary's stricter delivery, autoApprovable, and policyHints
    const resolvedVariant = resolver.resolveActionPolicy("widgets.force_delete");
    expect(resolvedVariant.autoApprovable).toBe(false);
    expect(resolvedVariant.delivery).toBe("await-decision");
    expect(resolvedVariant.policyHints).toEqual({
      effect: "destructive",
      reversibility: "irreversible",
      blastRadius: "account",
      costImpact: "none",
      permissionChange: false,
      dataExposure: "metadata",
    });
    expect(resolver.resolveActionPolicyHints("widgets.force_delete")).toEqual(resolvedVariant.policyHints);

    // Missing owning operation fails closed on both resolveActionPolicy and resolveActionPolicyHints
    const orphanResolver = createPolicyCatalogResolver({
      slices: compiled.slices,
      operations: {},
      actions: {
        "widgets.safe": {
          tag: "widgets.safe",
          label: "Safe Widget",
          operationKey: "POST /accounts/{account_id}/widgets/missing",
          slice: "widgets",
          delivery: "continue-with-simulation",
          autoApprovable: true,
          policyHints: {
            effect: "additive",
            reversibility: "automatic",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          forgeRequiresConfirmation: false,
          clampedByForgeConfirmation: false,
        },
      },
    });
    const orphanResolved = orphanResolver.resolveActionPolicy("widgets.safe");
    expect(orphanResolved.autoApprovable).toBe(false);
    expect(orphanResolved.delivery).toBe("await-decision");
    expect(orphanResolved.policyHints).toEqual(FAIL_CLOSED_POLICY_HINTS);
    expect(orphanResolver.resolveActionPolicyHints("widgets.safe")).toEqual(FAIL_CLOSED_POLICY_HINTS);

    // Undeclared variant tag on an existing operation also fails closed
    const op = compiled.operations["DELETE /accounts/{account_id}/widgets/{widget_id}"]!;
    const undeclaredResolver = createPolicyCatalogResolver({
      slices: compiled.slices,
      operations: { [op.key]: { ...op, actionTags: ["widgets.delete"] } },
      actions: compiled.actions,
    });
    expect(undeclaredResolver.resolveActionPolicy("widgets.force_delete").autoApprovable).toBe(false);
    expect(undeclaredResolver.resolveActionPolicy("widgets.force_delete").delivery).toBe("await-decision");
    expect(undeclaredResolver.resolveActionPolicyHints("widgets.force_delete")).toEqual(FAIL_CLOSED_POLICY_HINTS);
  });

  it("honors declared responseShape.bodyKind when compiling full-replace carry-forward (Pass 74 Finding 1)", () => {
    const rawWithResultFieldDoc = {
      openapi: "3.1.0",
      info: { title: "RawBodyResultFieldAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: false,
                  required: ["setting", "result"],
                  properties: {
                    setting: { type: "number" },
                    result: {
                      type: "object",
                      additionalProperties: false,
                      properties: { setting: { type: "string" } },
                    },
                  },
                },
                  },
                },
              },
            },
          },
          put: {
            operationId: "putSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      setting: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "OK",
                content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } },
              },
            },
          },
        },
      },
    };

    const makeRawPolicy = (readResponseShape?: { bodyKind: "raw" | "envelope" }, managedFields: string[] = []) => defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
          ...(readResponseShape ? { responseShape: readResponseShape } : {}),
        },
        "PUT /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "putSettings",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widgets.put", label: "Put Widget Settings" },
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
          },
          delivery: "await-decision",
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields,
            },
          },
        },
      },
    });

    // With explicit bodyKind: "raw", top-level `result` is treated as a regular field (not an envelope) and top-level `setting: number` is checked against write `setting: string`.
    expect(() =>
      compileWithForge(rawWithResultFieldDoc, makeRawPolicy({ bodyKind: "raw" })),
    ).toThrow(/read field "result" is not marked readOnly and is absent from destination/i);
    expect(() =>
      compileWithForge(rawWithResultFieldDoc, makeRawPolicy({ bodyKind: "raw" }, ["result"])),
    ).toThrow(/read field "result" .*does not exist|incompatible read\/write OpenAPI schemas/i);

    // When write schema matches top-level raw fields, bodyKind: "raw" carries top-level `setting` and `result` verbatim.
    const matchingWriteDoc = structuredClone(rawWithResultFieldDoc);
    matchingWriteDoc.paths["/accounts/{account_id}/widgets/{widget_id}/settings"].put.requestBody.content["application/json"].schema = {
      type: "object",
      additionalProperties: false,
      properties: {
        setting: { type: "number" },
        result: {
          type: "object",
          additionalProperties: false,
          properties: { setting: { type: "string" } },
        },
      },
    } as never;
    const rawProj = compileWithForge(matchingWriteDoc, makeRawPolicy({ bodyKind: "raw" })).operations[
      "PUT /accounts/{account_id}/widgets/{widget_id}/settings"
    ]?.stateMapping?.fullReplaceProjection;
    expect(rawProj?.autoCarryFields).toEqual(["result", "setting"]);
    expect(
      projectFullReplaceSettings({
        liveRaw: { setting: 42, result: { setting: "nested" } },
        overrides: {},
        spec: rawProj!,
      }).outgoing,
    ).toEqual({ setting: 42, result: { setting: "nested" } });

    // Without responseShape, envelope inference still unwraps `result`.
    const inferredProj = compileWithForge(rawWithResultFieldDoc, makeRawPolicy(undefined)).operations[
      "PUT /accounts/{account_id}/widgets/{widget_id}/settings"
    ]?.stateMapping?.fullReplaceProjection;
    expect(inferredProj?.autoCarryFields).toEqual(["setting"]);

    // With explicit bodyKind: "envelope" and no `result` property in 200 schema, compilation fails closed.
    const noResultDoc = structuredClone(rawWithResultFieldDoc);
    noResultDoc.paths["/accounts/{account_id}/widgets/{widget_id}/settings"].get.responses["200"].content["application/json"].schema = {
      type: "object",
      additionalProperties: false,
      properties: { setting: { type: "string" } },
    } as never;
    expect(() =>
      compileWithForge(noResultDoc, makeRawPolicy({ bodyKind: "envelope" })),
    ).toThrow(/does not guarantee a non-null object response/i);
  });

  it("derives override object rules across all satisfiable destination branches, not only read-compatible ones (Pass 75 Finding 4)", () => {
    const multiBranchDoc = {
      openapi: "3.1.0",
      info: { title: "MultiBranchOverrideAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      additionalProperties: false,
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          additionalProperties: false,
                          properties: {
                            target: { type: "string" },
                            placement: {
                              type: "object",
                              additionalProperties: false,
                              required: ["region"],
                              properties: { region: { type: "string" } },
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
          put: {
            operationId: "putSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      target: {
                        oneOf: [
                          { type: "string" },
                          {
                            type: "object",
                            additionalProperties: false,
                            required: ["host"],
                            properties: {
                              host: { type: "string" },
                              port: { type: ["integer", "null"] },
                            },
                          },
                        ],
                      },
                      placement: {
                        oneOf: [
                          {
                            type: "object",
                            additionalProperties: false,
                            required: ["region"],
                            properties: { region: { type: "string" } },
                          },
                          {
                            type: "object",
                            additionalProperties: false,
                            required: ["hostname"],
                            properties: {
                              hostname: { type: "string" },
                              hint: { type: ["string", "null"] },
                            },
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { ok: { type: "boolean" } } },
                  },
                },
              },
            },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "PUT /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "putSettings",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widgets.put", label: "Put Widget Settings" },
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          delivery: "await-decision",
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: [],
            },
          },
        },
      },
    });
    const compiled = compileWithForge(multiBranchDoc, policy);
    const spec = compiled.operations["PUT /accounts/{account_id}/widgets/{widget_id}/settings"]?.stateMapping?.fullReplaceProjection;
    if (!spec) throw new Error("expected fullReplaceProjection");

    expect(spec.fieldRules.placement?.allowedSubkeys).toEqual(["hint", "hostname", "region"]);
    expect(spec.fieldRules.placement?.nullableSubkeys).toEqual(["hint"]);
    expect(spec.fieldRules.placement?.objectBranches).toEqual([
      { allowedSubkeys: ["hint", "hostname"], requiredSubkeys: ["hostname"] },
      { allowedSubkeys: ["region"], requiredSubkeys: ["region"] },
    ]);
    expect(
      projectFullReplaceSettings({
        liveRaw: { placement: { region: "aws:us-east-1" } },
        overrides: { placement: { hostname: "api.example.com", hint: null } },
        spec,
      }).outgoing,
    ).toEqual({ placement: { hostname: "api.example.com", hint: null } });
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { placement: { region: "aws:us-east-1" } },
        overrides: { placement: { bogus: "x" } },
        spec,
      }),
    ).toThrow(/does not allow subkey "bogus"/i);

    expect(spec.fieldRules.target?.allowedSubkeys).toEqual(["host", "port"]);
    expect(spec.fieldRules.target?.nullableSubkeys).toEqual(["port"]);
    expect(
      projectFullReplaceSettings({
        liveRaw: { target: "legacy-string" },
        overrides: { target: { host: "edge.example.com", port: null } },
        spec,
      }).outgoing,
    ).toEqual({ target: { host: "edge.example.com", port: null } });
    expect(() =>
      projectFullReplaceSettings({
        liveRaw: { target: "legacy-string" },
        overrides: { target: { bogus: "x" } },
        spec,
      }),
    ).toThrow(/does not allow subkey "bogus"/i);
  });

  it("never auto-carries top-level readOnly response fields even when writable in destination (Pass 76 Finding 2)", () => {
    const makeDoc = (opts: { requiredWrite?: boolean; mixedReadOnly?: boolean }): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "ReadOnlyCarryAPI", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      additionalProperties: false,
                      required: ["result"],
                      properties: {
                        result: opts.mixedReadOnly
                          ? {
                              oneOf: [
                                {
                                  type: "object",
                                  additionalProperties: false,
                                  properties: {
                                    etag: { type: "string", readOnly: true },
                                    name: { type: "string" },
                                  },
                                },
                                {
                                  type: "object",
                                  additionalProperties: false,
                                  properties: {
                                    etag: { type: "string" },
                                    name: { type: "string" },
                                  },
                                },
                              ],
                            }
                          : {
                              type: "object",
                              additionalProperties: false,
                              properties: {
                                etag: { type: "string", readOnly: true },
                                name: { type: "string" },
                              },
                            },
                      },
                    },
                  },
                },
              },
            },
          },
          put: {
            operationId: "putSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    additionalProperties: false,
                    ...(opts.requiredWrite ? { required: ["etag"] } : {}),
                    properties: {
                      etag: { type: "string" },
                      name: { type: "string" },
                    },
                  },
                },
              },
            },
            responses: {
              "200": {
                description: "OK",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { ok: { type: "boolean" } } },
                  },
                },
              },
            },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: {
        widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" },
      },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "PUT /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "Widgets",
          slice: "widgets",
          methodName: "putSettings",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widgets.put", label: "Put Widget Settings" },
          risk: {
            effect: "modify",
            reversibility: "manual",
            blastRadius: "item",
            costImpact: "none",
            permissionChange: false,
            dataExposure: "metadata",
          },
          delivery: "await-decision",
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: {
              readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
              managedFields: [],
            },
          },
        },
      },
    });

    // Optional writable destination field whose read schema is readOnly: not auto-carried, tracked as ignoredRead + unreadableWrite.
    const compiled = compileWithForge(makeDoc({}), policy);
    const spec = compiled.operations["PUT /accounts/{account_id}/widgets/{widget_id}/settings"]?.stateMapping?.fullReplaceProjection;
    if (!spec) throw new Error("expected fullReplaceProjection");
    expect(spec.autoCarryFields).toEqual(["name"]);
    expect(spec.ignoredReadFields).toEqual(["etag"]);
    expect(spec.unreadableWriteFields).toEqual(["etag"]);
    expect(
      projectFullReplaceSettings({
        liveRaw: { etag: "server-v1", name: "alpha" },
        overrides: {},
        spec,
      }).outgoing,
    ).toEqual({ name: "alpha" });

    // Required writable destination field whose read schema is readOnly: fails closed requiring managedFields.
    expect(() => compileWithForge(makeDoc({ requiredWrite: true }), policy)).toThrow(
      /destination .* required field "etag" is not guaranteed to be preserved; declare it in managedFields/i,
    );

    // Mixed readOnly across read branches while writable: fails closed requiring explicit mapping / managedFields.
    expect(() => compileWithForge(makeDoc({ mixedReadOnly: true }), policy)).toThrow(
      /field "etag" has conflicting readOnly semantics across read schema branches/i,
    );
  });

  it("checks readOnly across expanded field-level oneOf/anyOf branches on read, write, and verifiedSpecOmissions (Pass 77 Finding 1)", () => {
    const makeFieldUnionDoc = (opts: {
      readField: Record<string, unknown>;
      writeField: Record<string, unknown>;
      extraReadField?: Record<string, unknown>;
      extraWriteField?: Record<string, unknown>;
    }): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "Field Union ReadOnly Test", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      additionalProperties: false,
                      properties: {
                        name: { type: "string" },
                        tag: opts.readField,
                        ...(opts.extraReadField ? { borrowed: opts.extraReadField } : {}),
                      },
                    },
                  },
                },
              },
            },
          },
          put: {
            operationId: "putSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      name: { type: "string" },
                      tag: opts.writeField,
                      ...(opts.extraWriteField ? { borrowed: opts.extraWriteField } : {}),
                    },
                  },
                },
              },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });

    const makePolicy = (extra?: { managedFields?: string[]; verifiedSpecOmissions?: Record<string, { reason: string; schemaFromWriteOperation?: string }> }) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id", "widget_id"], observerStrategy: "account-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" },
          },
          "PUT /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "widgets", slice: "widgets", methodName: "putSettings",
            actionKind: { tag: "widgets.put", label: "Put Widget Settings" },
            semantics: { access: "write", dataExposure: "metadata" },
            risk: { effect: "modify", reversibility: "manual", blastRadius: "item", costImpact: "none", permissionChange: false, dataExposure: "metadata" },
            delivery: "await-decision",
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: {
                readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
                managedFields: extra?.managedFields ?? [],
                ...(extra?.verifiedSpecOmissions ? { verifiedSpecOmissions: extra.verifiedSpecOmissions } : {}),
              },
            },
          },
        },
      });

    // 1. Read field has a oneOf with one readOnly branch and one writable branch -> must reject unless mapped/managed.
    const mixedReadUnion = makeFieldUnionDoc({
      readField: { oneOf: [{ type: "string", readOnly: true }, { type: "integer" }] },
      writeField: { oneOf: [{ type: "string" }, { type: "integer" }] },
    });
    expect(() => compileWithForge(mixedReadUnion, makePolicy())).toThrow(
      /field "tag" has conflicting readOnly semantics across read schema branches/i,
    );
    expect(() => compileWithForge(mixedReadUnion, makePolicy({ managedFields: ["tag"] }))).not.toThrow();

    // 2. Read field has all oneOf branches readOnly -> treated as read-only (ignoredReadFields + unreadableWriteFields), never auto-carried.
    const allReadOnlyReadUnion = makeFieldUnionDoc({
      readField: { oneOf: [{ type: "string", readOnly: true }, { type: "integer", readOnly: true }] },
      writeField: { oneOf: [{ type: "string" }, { type: "integer" }] },
    });
    const compiledAllRoRead = compileWithForge(allReadOnlyReadUnion, makePolicy());
    const allRoSpec = compiledAllRoRead.operations["PUT /accounts/{account_id}/widgets/{widget_id}/settings"]?.stateMapping?.fullReplaceProjection;
    expect(allRoSpec?.autoCarryFields).toEqual(["name"]);
    expect(allRoSpec?.ignoredReadFields).toEqual(["tag"]);
    expect(allRoSpec?.unreadableWriteFields).toEqual(["tag"]);

    // 3. Write destination field has a oneOf with one readOnly branch and one writable branch -> must reject unless managed.
    const mixedWriteUnion = makeFieldUnionDoc({
      readField: { oneOf: [{ type: "string" }, { type: "integer" }] },
      writeField: { oneOf: [{ type: "string", readOnly: true }, { type: "integer" }] },
    });
    expect(() => compileWithForge(mixedWriteUnion, makePolicy())).toThrow(
      /field "tag" has conflicting readOnly semantics across write schema branches/i,
    );
    expect(() => compileWithForge(mixedWriteUnion, makePolicy({ managedFields: ["tag"] }))).not.toThrow();

    // 4. Write destination field has all oneOf branches readOnly -> cannot auto-carry writable read field into readOnly destination.
    const allReadOnlyWriteUnion = makeFieldUnionDoc({
      readField: { oneOf: [{ type: "string" }, { type: "integer" }] },
      writeField: { oneOf: [{ type: "string", readOnly: true }, { type: "integer", readOnly: true }] },
    });
    expect(() => compileWithForge(allReadOnlyWriteUnion, makePolicy())).toThrow(
      /field "tag" is not marked readOnly and is absent from destination/i,
    );

    // 5. verifiedSpecOmissions borrowing a write field whose expanded oneOf branches are all readOnly -> rejected.
    const borrowedRoUnionDoc = makeFieldUnionDoc({
      readField: { type: "string" },
      writeField: { type: "string" },
      extraReadField: { type: "string" },
    });
    (borrowedRoUnionDoc.paths as Record<string, unknown>)["/accounts/{account_id}/widgets/{widget_id}/other"] = {
      post: {
        operationId: "postOther",
        parameters: [
          { name: "account_id", in: "path", required: true, schema: { type: "string" } },
          { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
        ],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                additionalProperties: false,
                properties: {
                  borrowed: { oneOf: [{ type: "string", readOnly: true }, { type: "integer", readOnly: true }] },
                },
              },
            },
          },
        },
        responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
      },
    };
    const baseBorrowedPolicy = makePolicy({
      verifiedSpecOmissions: {
        borrowed: {
          reason: "test borrowed union",
          schemaFromWriteOperation: "POST /accounts/{account_id}/widgets/{widget_id}/other",
        },
      },
    });
    const borrowedPolicy = defineGatekeeperPolicy({
      ...baseBorrowedPolicy,
      operations: {
        ...baseBorrowedPolicy.operations,
        "POST /accounts/{account_id}/widgets/{widget_id}/other": {
          family: "widgets",
          slice: "widgets",
          methodName: "postOther",
          actionKind: { tag: "widgets.other", label: "Post Other" },
          semantics: { access: "write", dataExposure: "metadata" },
          risk: { effect: "modify", reversibility: "manual", blastRadius: "item", costImpact: "none", permissionChange: false, dataExposure: "metadata" },
          delivery: "await-decision",
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
        },
      },
    });
    expect(() => compileWithForge(borrowedRoUnionDoc, borrowedPolicy)).toThrow(
      /verifiedSpecOmissions\["borrowed"\] borrowed from .* is marked readOnly/i,
    );
  });

  it("selects exact application/json over vendor +json media types in stateMapping regardless of key order (Pass 80 Finding 3)", () => {
    const makeMediaOrderDoc = (writeContent: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "Media Order API", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { mode: { type: "integer" } } },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: { required: true, content: writeContent },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
          family: "widgets",
          slice: "widgets",
          methodName: "getSettings",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets",
          slice: "widgets",
          methodName: "uploadWidget",
          semantics: { access: "write", dataExposure: "content", requestCodec: "json" },
          actionKind: { tag: "widget.upload", label: "Upload Widget" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings", managedFields: [] },
          },
        },
      },
    });
    const vendorEntry = { schema: { type: "object", properties: { mode: { type: "string" } } } };
    const exactJsonEntry = { schema: { type: "object", properties: { mode: { type: "integer" } } } };
    // Vendor +json listed BEFORE application/json: compiler must still pick exact application/json (integer), matching the kit client
    const vendorFirst = compileWithForge(
      makeMediaOrderDoc({ "application/vnd.example+json": vendorEntry, "application/json": exactJsonEntry }),
      policy,
    );
    const jsonFirst = compileWithForge(
      makeMediaOrderDoc({ "application/json": exactJsonEntry, "application/vnd.example+json": vendorEntry }),
      policy,
    );
    expect(vendorFirst.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["mode"]);
    expect(jsonFirst.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["mode"]);
    // When exact application/json is incompatible (string vs integer), vendor-first order must still fail closed on exact application/json
    expect(() =>
      compileWithForge(
        makeMediaOrderDoc({ "application/vnd.example+json": exactJsonEntry, "application/json": vendorEntry }),
        policy,
      ),
    ).toThrow(/incompatible read\/write/i);
    // Ambiguous vendor +json media types without exact application/json must fail closed
    expect(() =>
      compileWithForge(
        makeMediaOrderDoc({ "application/vnd.a+json": exactJsonEntry, "application/vnd.b+json": exactJsonEntry }),
        policy,
      ),
    ).toThrow(/multiple ambiguous media types matching requestCodec/i);
  });

  it("rejects readOnly destinations in writePropertyPath, schemaPropertyPath, and root request schemas (Pass 94 Finding 1)", () => {
    const makeDoc = (writeSchema: Record<string, unknown>, components?: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "test", version: "1.0.0" },
      ...(components ? { components } : {}),
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}/settings": {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { limit: { type: "number" } } },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "uploadWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "multipart/form-data": { schema: writeSchema } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makePolicy = (writePropertyPath?: string) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "per-resource-probe" } },
        operations: {
          "GET /accounts/{account_id}/widgets/{widget_id}/settings": {
            family: "widgets",
            slice: "widgets",
            methodName: "getSettings",
            semantics: { access: "read", dataExposure: "metadata" },
          },
          "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
            family: "widgets",
            slice: "widgets",
            methodName: "uploadWidget",
            semantics: { access: "write", dataExposure: "content", requestCodec: "multipart" },
            blobTransport: makeTestUploadBlobTransport(["multipart/form-data"]),
            actionKind: { tag: "widget.upload", label: "Upload Widget" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: {
              fullReplace: {
                readOperation: "GET /accounts/{account_id}/widgets/{widget_id}/settings",
                ...(writePropertyPath ? { writePropertyPath } : {}),
                managedFields: [],
              },
            },
          },
        },
      });
    // 1. Direct readOnly on terminal writePropertyPath segment
    expect(() =>
      compileWithForge(
        makeDoc({
          type: "object",
          properties: {
            metadata: { type: "object", readOnly: true, properties: { limit: { type: "number" } } },
          },
        }),
        makePolicy("metadata"),
      ),
    ).toThrow(/property "metadata" \(from "metadata"\) is marked readOnly/i);
    // 2. Intermediate segment marked readOnly via $ref while leaf segment is writable
    expect(() =>
      compileWithForge(
        makeDoc(
          { type: "object", properties: { outer: { $ref: "#/components/schemas/ReadOnlyOuter" } } },
          {
            schemas: {
              ReadOnlyOuter: {
                type: "object",
                readOnly: true,
                properties: { metadata: { type: "object", properties: { limit: { type: "number" } } } },
              },
            },
          },
        ),
        makePolicy("outer.metadata"),
      ),
    ).toThrow(/property "outer" \(from "outer\.metadata"\) is marked readOnly/i);
    // 3. oneOf branch where one viable branch of the writePropertyPath segment is readOnly
    expect(() =>
      compileWithForge(
        makeDoc({
          type: "object",
          properties: {
            metadata: {
              oneOf: [
                { type: "object", readOnly: true, properties: { limit: { type: "number" } } },
                { type: "object", properties: { limit: { type: "number" } } },
              ],
            },
          },
        }),
        makePolicy("metadata"),
      ),
    ).toThrow(/property "metadata" \(from "metadata"\) is marked readOnly/i);
    // 4. Root request schema marked readOnly (even without writePropertyPath)
    expect(() =>
      compileWithForge(
        makeDoc({ type: "object", readOnly: true, properties: { limit: { type: "number" } } }),
        makePolicy(),
      ),
    ).toThrow(/request schema is marked readOnly/i);
    // 5. Writable writePropertyPath still compiles cleanly
    const compiled = compileWithForge(
      makeDoc({
        type: "object",
        properties: { metadata: { type: "object", properties: { limit: { type: "number" } } } },
      }),
      makePolicy("metadata"),
    );
    expect(compiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["limit"]);

    // 6. Ancestor cardinality & required-sibling satisfiability on writePropertyPath
    // (a) required sibling + optional metadata + maxProperties: 1 rejects
    expect(() =>
      compileWithForge(
        makeDoc({
          type: "object",
          required: ["mode"],
          maxProperties: 1,
          properties: {
            mode: { type: "string" },
            metadata: { type: "object", properties: { limit: { type: "number" } } },
          },
        }),
        makePolicy("metadata"),
      ),
    ).toThrow(/ancestor for "metadata" \(from "metadata"\) is unsatisfiable/i);
    // (b) maxProperties: 0 rejects
    expect(() =>
      compileWithForge(
        makeDoc({
          type: "object",
          maxProperties: 0,
          properties: { metadata: { type: "object", properties: { limit: { type: "number" } } } },
        }),
        makePolicy("metadata"),
      ),
    ).toThrow(/ancestor for "metadata" \(from "metadata"\) is unsatisfiable/i);
    // (c) contradictory minProperties > maxProperties and closed-object minProperties > writable properties reject
    expect(() =>
      compileWithForge(
        makeDoc({
          type: "object",
          minProperties: 3,
          maxProperties: 2,
          properties: { metadata: { type: "object", properties: { limit: { type: "number" } } } },
        }),
        makePolicy("metadata"),
      ),
    ).toThrow(/ancestor for "metadata" \(from "metadata"\) is unsatisfiable/i);
    expect(() =>
      compileWithForge(
        makeDoc({
          type: "object",
          minProperties: 2,
          additionalProperties: false,
          properties: {
            readonlySibling: { type: "string", readOnly: true },
            metadata: { type: "object", properties: { limit: { type: "number" } } },
          },
        }),
        makePolicy("metadata"),
      ),
    ).toThrow(/ancestor for "metadata" \(from "metadata"\) is unsatisfiable/i);
    expect(() =>
      compileWithForge(
        makeDoc({
          type: "object",
          required: ["forbiddenSibling"],
          additionalProperties: false,
          properties: {
            metadata: { type: "object", properties: { limit: { type: "number" } } },
          },
        }),
        makePolicy("metadata"),
      ),
    ).toThrow(/ancestor for "metadata" \(from "metadata"\) is unsatisfiable/i);
    // (d) required: ["mode"], optional metadata, maxProperties: 2 AND required: ["metadata"], maxProperties: 1 compile cleanly
    const compiledMax2 = compileWithForge(
      makeDoc({
        type: "object",
        required: ["mode"],
        maxProperties: 2,
        properties: {
          mode: { type: "string" },
          metadata: { type: "object", properties: { limit: { type: "number" } } },
        },
      }),
      makePolicy("metadata"),
    );
    expect(compiledMax2.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["limit"]);
    const compiledReqMetaMax1 = compileWithForge(
      makeDoc({
        type: "object",
        required: ["metadata"],
        maxProperties: 1,
        properties: {
          mode: { type: "string" },
          metadata: { type: "object", properties: { limit: { type: "number" } } },
        },
      }),
      makePolicy("metadata"),
    );
    expect(compiledReqMetaMax1.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]?.stateMapping?.fullReplaceProjection?.autoCarryFields).toEqual(["limit"]);
  });

  it("rejects stateMapping declared on read operations", () => {
    const doc: RawOpenApiDocument = {
      openapi: "3.0.3",
      paths: {
        "/accounts/{account_id}/widgets": {
          get: {
            operationId: "listWidgets",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { items: { type: "array", items: { type: "string" } } } },
                  },
                },
              },
            },
          },
        },
      },
    };
    const policy = defineGatekeeperPolicy({
      overlay: "test-read-state-mapping",
      slices: {
        widgets: {
          title: "Widgets",
          boundParams: ["account_id"],
          observerStrategy: "account-probe",
        },
      },
      operations: {
        "GET /accounts/{account_id}/widgets": {
          slice: "widgets",
          family: "widgets",
          methodName: "listWidgets",
          semantics: {
            access: "read",
            dataExposure: "metadata",
          },
          stateMapping: {
            provisionalId: { prefix: "prov:widget:" },
          },
        },
      },
    });
    expect(() => compileWithForge(doc, policy)).toThrow(
      /Read operation "GET \/accounts\/\{account_id\}\/widgets" cannot declare write-action fields \(stateMapping\)/,
    );
  });

  it("preserves non-nullable allOf/$ref null exclusion under OAS 3.0.3 nullable: true while keeping local nullable oneOf/anyOf unions", () => {
    const makeDoc = (readNote: Record<string, unknown>, writeNote: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.0.3",
      info: { title: "Oas303NullableAllOf", version: "1.0.0" },
      components: {
        schemas: {
          NonNullString: { type: "string" },
        },
      },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          get: {
            operationId: "getWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: { type: "object", properties: { name: { type: "string" }, note: readNote }, required: ["name"] },
                  },
                },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "updateWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", properties: { name: { type: "string" }, note: writeNote }, required: ["name"] },
                },
              },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        "GET /accounts/{account_id}/widgets/{widget_id}": {
          family: "widgets",
          slice: "widgets",
          methodName: "getWidget",
          semantics: { access: "read", dataExposure: "metadata" },
        },
        "POST /accounts/{account_id}/widgets/{widget_id}/versions": {
          family: "widgets",
          slice: "widgets",
          methodName: "updateWidget",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widget.update", label: "Update" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: {
            fullReplace: { readOperation: "GET /accounts/{account_id}/widgets/{widget_id}", managedFields: ["name"] },
          },
        },
      },
    });

    // 1. OAS 3.0.3 destination { nullable: true, allOf: [{ $ref: NonNullString }] } rejects null because allOf member is non-nullable
    expect(() =>
      compileWithForge(
        makeDoc({ type: "string", nullable: true }, { nullable: true, allOf: [{ $ref: "#/components/schemas/NonNullString" }] }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // 2. OAS 3.0.3 destination { nullable: true, allOf: [{ oneOf: [string, number] }], anyOf: [{ minLength: 1 }] }
    // keeps allOf's oneOfGroups outside the local null union so null is still rejected
    expect(() =>
      compileWithForge(
        makeDoc(
          { type: "string", nullable: true },
          { nullable: true, allOf: [{ oneOf: [{ type: "string" }, { type: "number" }] }], anyOf: [{ minLength: 1 }] },
        ),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // 3. { nullable: true, allOf: [{ $ref: NonNullString }] } on read is non-nullable and compiles cleanly against { type: "string" } write
    const nonNullCompiled = compileWithForge(
      makeDoc({ nullable: true, allOf: [{ $ref: "#/components/schemas/NonNullString" }] }, { type: "string" }),
      policy,
    );
    const nonNullProj = nonNullCompiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!;
    expect(nonNullProj.autoCarryFields).toEqual(["note"]);
    expect(nonNullProj.fieldRules.note?.preserveNull).toBeUndefined();

    // 4. Outer { nullable: true, oneOf: [{ $ref: NonNullString }] } does NOT bypass oneOf:
    //    null is rejected against nullable read and stripped on explicit clear, whereas a oneOf with a nullable branch still permits null.
    expect(() =>
      compileWithForge(
        makeDoc({ type: "string", nullable: true }, { nullable: true, oneOf: [{ $ref: "#/components/schemas/NonNullString" }] }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    const outerNonNullCompiled = compileWithForge(
      makeDoc({ type: "string" }, { nullable: true, oneOf: [{ $ref: "#/components/schemas/NonNullString" }] }),
      policy,
    );
    const outerNonNullProj = outerNonNullCompiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!;
    expect(outerNonNullProj.fieldRules.note?.preserveNull).toBeUndefined();
    expect(outerNonNullProj.fieldRules.note?.overridePreserveNull).toBeUndefined();
    expect(projectFullReplaceSettings({ liveRaw: { name: "w", note: "v" }, overrides: { note: null }, spec: outerNonNullProj }).outgoing).toEqual({});
    const branchNullableCompiled = compileWithForge(
      makeDoc(
        { oneOf: [{ $ref: "#/components/schemas/NonNullString" }, { enum: [null] }] },
        { oneOf: [{ $ref: "#/components/schemas/NonNullString" }, { enum: [null] }] },
      ),
      policy,
    );
    const branchNullableProj = branchNullableCompiled.operations["POST /accounts/{account_id}/widgets/{widget_id}/versions"]!.stateMapping!.fullReplaceProjection!;
    expect(branchNullableProj.fieldRules.note?.preserveNull).toBe(true);
    expect(projectFullReplaceSettings({ liveRaw: { name: "w", note: null }, overrides: {}, spec: branchNullableProj }).outgoing).toEqual({ note: null });
    expect(() =>
      compileWithForge(
        makeDoc({ oneOf: [{ $ref: "#/components/schemas/NonNullString" }, { enum: [null] }] }, { type: "string" }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    expect(() =>
      compileWithForge(
        makeDoc({ oneOf: [{ $ref: "#/components/schemas/NonNullString" }, { enum: [null] }] }, { nullable: true, allOf: [{ $ref: "#/components/schemas/NonNullString" }] }),
        policy,
      ),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
  });

  it("rejects ancestor constraints that writePropertyPath cannot preserve (Round 29)", () => {
    const settingsPath = "/accounts/{account_id}/widgets/{widget_id}/settings";
    const versionsPath = "/accounts/{account_id}/widgets/{widget_id}/versions";
    const getOp = `GET ${settingsPath}`;
    const postOp = `POST ${versionsPath}`;
    const makeDoc = (writeBodySchema: Record<string, unknown>): RawOpenApiDocument => ({
      openapi: "3.1.0",
      info: { title: "Widget API", version: "1.0.0" },
      paths: {
        [settingsPath]: {
          get: {
            operationId: "getSettings",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["result"],
                      properties: {
                        result: {
                          type: "object",
                          required: ["main_module", "mode"],
                          properties: { main_module: { type: "string" }, mode: { type: "string" } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        [versionsPath]: {
          post: {
            operationId: "uploadVersion",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "multipart/form-data": { schema: writeBodySchema } },
            },
            responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } },
          },
        },
      },
    });
    const makePolicy = (writePropertyPath: string) =>
      defineGatekeeperPolicy({
        overlay: "1.0.0",
        slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
        operations: {
          [getOp]: { family: "Widgets", slice: "widgets", methodName: "getSettings", semantics: { access: "read", dataExposure: "metadata" } },
          [postOp]: {
            family: "Widgets",
            slice: "widgets",
            methodName: "uploadVersion",
            semantics: { access: "write", dataExposure: "metadata", requestCodec: "multipart" },
            blobTransport: makeTestUploadBlobTransport(["multipart/form-data"]),
            actionKind: { tag: "widget.upload", label: "Upload" },
            delivery: "continue-with-simulation",
            risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
            autoApprovable: false,
            executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
            stateMapping: { fullReplace: { readOperation: getOp, writePropertyPath, managedFields: ["main_module"] } },
          },
        },
      });
    const settingsObj = {
      type: "object",
      required: ["main_module", "mode"],
      properties: { main_module: { type: "string" }, mode: { type: "string" } },
    };

    // 1. Request-level if/then requiring settings.mode === "safe" must fail closed
    expect(() =>
      compileWithForge(
        makeDoc({
          type: "object",
          required: ["settings"],
          properties: { settings: settingsObj, strict: { type: "boolean" } },
          ...(JSON.parse(
            '{"if":{"required":["strict"],"properties":{"strict":{"const":true}}},"then":{"properties":{"settings":{"properties":{"mode":{"const":"safe"}}}}}}',
          ) as Record<string, unknown>),
        }),
        makePolicy("settings"),
      ),
    ).toThrow(/ancestor for "settings" \(from "settings"\) has unsupported constraints/);

    // 2. Request-level dependentRequired on ancestor must fail closed
    expect(() =>
      compileWithForge(
        makeDoc({
          type: "object",
          required: ["settings"],
          properties: { settings: settingsObj, audit_token: { type: "string" } },
          dependentRequired: { settings: ["audit_token"] },
        }),
        makePolicy("settings"),
      ),
    ).toThrow(/ancestor for "settings" \(from "settings"\) has unsupported constraints/);

    // 3. Parent enum/const on ancestor must fail closed
    expect(() =>
      compileWithForge(
        makeDoc({
          type: "object",
          required: ["settings"],
          properties: { settings: settingsObj },
          enum: [{ settings: { main_module: "index.js", mode: "safe" } }],
        }),
        makePolicy("settings"),
      ),
    ).toThrow(/ancestor for "settings" \(from "settings"\) has unsupported constraints/);

    expect(() =>
      compileWithForge(
        makeDoc({
          type: "object",
          required: ["settings"],
          properties: { settings: settingsObj },
          const: { settings: { main_module: "index.js", mode: "safe" } },
        }),
        makePolicy("settings"),
      ),
    ).toThrow(/ancestor for "settings" \(from "settings"\) has unsupported constraints/);

    // 4. Ancestor constraint inside allOf/oneOf/anyOf and intermediate multi-segment wrapper must fail closed
    expect(() =>
      compileWithForge(
        makeDoc({
          allOf: [
            { type: "object", required: ["wrapper"], properties: { wrapper: { type: "object", required: ["settings"], properties: { settings: settingsObj }, not: { properties: { settings: { properties: { mode: { const: "unsafe" } } } } } } } },
          ],
        }),
        makePolicy("wrapper.settings"),
      ),
    ).toThrow(/ancestor for "settings" \(from "wrapper\.settings"\) has unsupported constraints/);

    expect(() =>
      compileWithForge(
        makeDoc({
          oneOf: [
            {
              type: "object",
              required: ["settings"],
              properties: { settings: settingsObj },
              patternProperties: { "^x-": { type: "string" } },
            },
          ],
        }),
        makePolicy("settings"),
      ),
    ).toThrow(/ancestor for "settings" \(from "settings"\) has unsupported constraints/);

    // 5. Plain unconstrained ancestor still compiles cleanly
    const clean = compileWithForge(
      makeDoc({ type: "object", required: ["settings"], properties: { settings: settingsObj } }),
      makePolicy("settings"),
    );
    expect(clean.operations[postOp]!.stateMapping!.fullReplaceProjection!.autoCarryFields).toEqual(["mode"]);
  });

  it("derives nullability by OpenAPI version: ignores nullable on 3.1+ while honoring it on 3.0 (Round 31 Finding 4)", () => {
    const getOp = "GET /accounts/{account_id}/widgets/{widget_id}";
    const postOp = "POST /accounts/{account_id}/widgets/{widget_id}/versions";
    const makeDoc = (openapi: string, readField: Record<string, unknown>, writeField: Record<string, unknown>): RawOpenApiDocument => ({
      openapi,
      info: { title: "Round31Nullability", version: "1.0.0" },
      paths: {
        "/accounts/{account_id}/widgets/{widget_id}": {
          get: {
            operationId: "getWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            responses: {
              "200": {
                description: "ok",
                content: { "application/json": { schema: { type: "object", properties: { name: { type: "string" }, mode: readField } } } },
              },
            },
          },
        },
        "/accounts/{account_id}/widgets/{widget_id}/versions": {
          post: {
            operationId: "updateWidget",
            parameters: [
              { name: "account_id", in: "path", required: true, schema: { type: "string" } },
              { name: "widget_id", in: "path", required: true, schema: { type: "string" } },
            ],
            requestBody: {
              required: true,
              content: { "application/json": { schema: { type: "object", properties: { name: { type: "string" }, mode: writeField } } } },
            },
            responses: { "200": { description: "ok" } },
          },
        },
      },
    });
    const policy = defineGatekeeperPolicy({
      overlay: "1.0.0",
      slices: { widgets: { title: "Widgets", boundParams: ["account_id"], observerStrategy: "account-probe" } },
      operations: {
        [getOp]: { family: "widgets", slice: "widgets", methodName: "getWidget", semantics: { access: "read", dataExposure: "metadata" } },
        [postOp]: {
          family: "widgets",
          slice: "widgets",
          methodName: "updateWidget",
          semantics: { access: "write", dataExposure: "metadata" },
          actionKind: { tag: "widget.update", label: "Update" },
          delivery: "continue-with-simulation",
          risk: { effect: "additive", reversibility: "manual", blastRadius: "resource", costImpact: "none", permissionChange: false },
          autoApprovable: false,
          executionOutcome: NON_IDEMPOTENT_WRITE_OUTCOME,
          stateMapping: { fullReplace: { readOperation: getOp, managedFields: ["name"] } },
        },
      },
    });

    // 1. OpenAPI 3.1.0 ignores `nullable: true` on both plain and oneOf write schemas -> rejects nullable 3.1 read field
    expect(() =>
      compileWithForge(makeDoc("3.1.0", { type: ["string", "null"] }, { type: "string", nullable: true }), policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    expect(() =>
      compileWithForge(makeDoc("3.1.0", { type: ["string", "null"] }, { oneOf: [{ type: "string" }], nullable: true }), policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // 2. OpenAPI 3.1.0 derives nullability from JSON Schema types/constraints and ignores `nullable: false` on untyped schemas
    const oas31Typed = compileWithForge(makeDoc("3.1.0", { type: ["string", "null"] }, { type: ["string", "null"] }), policy);
    expect(oas31Typed.operations[postOp]!.stateMapping!.fullReplaceProjection!.fieldRules.mode?.preserveNull).toBe(true);
    expect(() =>
      compileWithForge(makeDoc("3.1.0", { nullable: false }, { type: "string" }), policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    const oas31Untyped = compileWithForge(makeDoc("3.1.0", { nullable: false }, {}), policy);
    expect(oas31Untyped.operations[postOp]!.stateMapping!.fullReplaceProjection!.fieldRules.mode?.preserveNull).toBe(true);

    // 3. OpenAPI 3.0.3 honors `nullable: true` on typed schemas and nullable oneOf branches,
    //    while outer `nullable: true` does NOT bypass a non-nullable oneOf on compiled flags or projected requests.
    const oas30Plain = compileWithForge(makeDoc("3.0.3", { type: "string", nullable: true }, { type: "string", nullable: true }), policy);
    expect(oas30Plain.operations[postOp]!.stateMapping!.fullReplaceProjection!.fieldRules.mode?.preserveNull).toBe(true);
    const oas30OuterOneOfProj = compileWithForge(
      makeDoc("3.0.3", { oneOf: [{ type: "string" }], nullable: true }, { oneOf: [{ type: "string" }], nullable: true }),
      policy,
    ).operations[postOp]!.stateMapping!.fullReplaceProjection!;
    expect(oas30OuterOneOfProj.fieldRules.mode?.preserveNull).toBeUndefined();
    expect(oas30OuterOneOfProj.fieldRules.mode?.overridePreserveNull).toBeUndefined();
    expect(projectFullReplaceSettings({ liveRaw: { mode: "fast" }, overrides: { mode: null }, spec: oas30OuterOneOfProj }).outgoing).toEqual({});
    const oas30BranchOneOfProj = compileWithForge(
      makeDoc("3.0.3", { oneOf: [{ type: "string", nullable: true }], nullable: true }, { oneOf: [{ type: "string", nullable: true }], nullable: true }),
      policy,
    ).operations[postOp]!.stateMapping!.fullReplaceProjection!;
    expect(oas30BranchOneOfProj.fieldRules.mode?.preserveNull).toBe(true);
    expect(projectFullReplaceSettings({ liveRaw: { mode: "fast" }, overrides: { mode: null }, spec: oas30BranchOneOfProj }).outgoing).toEqual({ mode: null });
    const oas30Untyped = compileWithForge(makeDoc("3.0.3", { nullable: false }, {}), policy);
    expect(oas30Untyped.operations[postOp]!.stateMapping!.fullReplaceProjection!.fieldRules.mode?.preserveNull).toBeUndefined();
    expect(() =>
      compileWithForge(makeDoc("3.0.3", {}, { nullable: false }), policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);

    // 4. Conflicting object-only allOf constraints on a nullable branch downgrade to null-only rather than
    //    unsatisfiable, so a oneOf with another nullable branch must reject null (both branches match null),
    //    while a non-nullable object read remains disjoint from the null-only branch.
    const oas31NullConflictOneOf = {
      oneOf: [
        { type: ["object", "null"], properties: { a: { type: "string" } } },
        {
          allOf: [
            { type: ["object", "null"], properties: { a: { type: "string" } }, additionalProperties: false },
            { type: ["object", "null"], required: ["b"] },
          ],
        },
      ],
    };
    expect(() =>
      compileWithForge(makeDoc("3.1.0", { type: ["object", "null"], properties: { a: { type: "string" } } }, oas31NullConflictOneOf), policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    expect(() =>
      compileWithForge(makeDoc("3.1.0", { type: "object", properties: { a: { type: "string" } } }, oas31NullConflictOneOf), policy),
    ).not.toThrow();

    const oas30NullConflictOneOf = {
      oneOf: [
        { type: "object", nullable: true, properties: { a: { type: "string" } } },
        {
          allOf: [
            { type: "object", nullable: true, properties: { a: { type: "string" } }, additionalProperties: false },
            { type: "object", nullable: true, required: ["b"] },
          ],
        },
      ],
    };
    expect(() =>
      compileWithForge(makeDoc("3.0.3", { type: "object", nullable: true, properties: { a: { type: "string" } } }, oas30NullConflictOneOf), policy),
    ).toThrow(/incompatible read\/write OpenAPI schemas/);
    expect(() =>
      compileWithForge(makeDoc("3.0.3", { type: "object", properties: { a: { type: "string" } } }, oas30NullConflictOneOf), policy),
    ).not.toThrow();

    // Non-nullable conflicting allOf branch remains unsatisfiable (disjoint from nullable branch).
    const oas31NonNullConflictOneOf = {
      oneOf: [
        { type: ["object", "null"], properties: { a: { type: "string" } } },
        {
          allOf: [
            { type: "object", properties: { a: { type: "string" } }, additionalProperties: false },
            { type: "object", required: ["b"] },
          ],
        },
      ],
    };
    expect(() =>
      compileWithForge(makeDoc("3.1.0", { type: ["object", "null"], properties: { a: { type: "string" } } }, oas31NonNullConflictOneOf), policy),
    ).not.toThrow();

    // Nullable enum with conflicting object constraints downgrades enumValues to [null] alongside nullOnly: true.
    const oas31NullEnumConflictOneOf = {
      oneOf: [
        { type: "object", properties: { a: { type: "string" } } },
        {
          allOf: [
            { type: ["object", "null"], enum: [{ a: "x" }, null], properties: { a: { type: "string" } }, additionalProperties: false },
            { type: ["object", "null"], required: ["b"] },
          ],
        },
      ],
    };
    expect(() =>
      compileWithForge(makeDoc("3.1.0", { type: "object", properties: { a: { type: "string" } } }, oas31NullEnumConflictOneOf), policy),
    ).not.toThrow();
  });
});


