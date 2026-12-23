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
  POLICY_TODO,
  createPolicyCatalogResolver,
  defineGatekeeperPolicy,
  evaluateOperationPolicy,
  NON_IDEMPOTENT_WRITE_OUTCOME,
  type CompiledActionPolicy,
  type CompiledOperationMetadata,
  type GatekeeperBlobTransportSpec,
  type GatekeeperResponseShapeSpec,
  type OpenApiSchemaTransform,
  type SliceMetadataSpec,
} from "../src/policy";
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

    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    expect(compiled.operations["POST /accounts/{account_id}/secrets/bare"]?.sensitiveFields).toEqual([
      "*",
    ]);
    expect(
      compiled.operations["POST /accounts/{account_id}/secrets/array"]?.sensitiveFields,
    ).toEqual(["*", "[]"]);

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
    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0" });
    expect(compiled.operations["POST /accounts/{account_id}/secrets/req"]?.sensitiveFields).toContain("*");
    expect(compiled.operations["POST /accounts/{account_id}/secrets/res"]?.sensitiveFields).toContain("*");
    expect(compiled.operations["POST /accounts/{account_id}/secrets/media"]?.sensitiveFields).toContain("*");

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

    const compiled = compileWithForge(doc, policy, { forgePackageVersion: "0.4.0-test" });
    expect(compiled.operations["POST /accounts/{account_id}/items"]?.sensitiveFields).toContain(
      "__proto__",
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
});
