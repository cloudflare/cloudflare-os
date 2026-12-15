import { compileWithForge, type RawOpenApiDocument } from "../../scripts/forge-compiler.js";
import type { GatekeeperOverlayDocument } from "../../src/metadata/overlay-policy.js";

export type TestOverlaySlice = GatekeeperOverlayDocument["slices"][string];
export type TestOverlayOperation = GatekeeperOverlayDocument["operations"][string];
export type TestFullReplaceSpec = NonNullable<
  NonNullable<TestOverlayOperation["stateMapping"]>["fullReplace"]
>;

export const TEST_FORGE_COMPILE_OPTIONS = { forgePackageVersion: "0.4.0-test" } as const;

export const DEFAULT_ITEM_SETTINGS_PATH = "/accounts/{account_id}/items/{id}/settings";
export const DEFAULT_ITEM_UPLOAD_PATH = "/accounts/{account_id}/items/{id}/upload";
export const DEFAULT_ITEM_UPLOAD_OP_KEY = `POST ${DEFAULT_ITEM_UPLOAD_PATH}`;

export function pathParams(...names: string[]) {
  return names.map((name) => ({
    name,
    in: "path" as const,
    required: true,
    schema: { type: "string" },
  }));
}

export const ACCOUNT_PATH_PARAMS = pathParams("account_id");
export const ITEM_PATH_PARAMS = pathParams("account_id", "id");

export function jsonResultResponse(resultSchema: Record<string, unknown>, description = "OK") {
  return {
    "200": {
      description,
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              result: resultSchema,
            },
          },
        },
      },
    },
  };
}

export function jsonOkResponse(
  schema: Record<string, unknown> = { type: "object" },
  description = "OK",
) {
  return {
    "200": {
      description,
      content: {
        "application/json": {
          schema,
        },
      },
    },
  };
}

export function jsonRequestBody(schema: Record<string, unknown>, required = true) {
  return {
    required,
    content: {
      "application/json": {
        schema,
      },
    },
  };
}

export function multipartRequestBody(schema: Record<string, unknown>, required = true) {
  return {
    required,
    content: {
      "multipart/form-data": {
        schema,
      },
    },
  };
}

export function makeMultipartBlobTransport(
  overrides: Partial<NonNullable<TestOverlayOperation["blobTransport"]>> = {},
): NonNullable<TestOverlayOperation["blobTransport"]> {
  return {
    direction: "upload",
    mediaTypes: ["multipart/form-data"],
    maxBytes: 1024 * 1024,
    timeoutMs: 30000,
    upload: {
      metadataPartName: "metadata",
      metadataFilename: "metadata.json",
      reservedPartNames: ["metadata"],
      maxParts: 10,
      maxStoredTotalBytes: 1024 * 1024,
      fileSweepGraceMs: 60000,
      maxPartPreviewBytes: 4096,
      maxTotalPreviewBytes: 8192,
      maxDescriptionBytes: 16384,
      storageStrategy: "action-file-store",
    },
    ...overrides,
  };
}

export function makeTestSlice(
  id = "items",
  overrides: Partial<TestOverlaySlice> = {},
): TestOverlaySlice {
  return {
    id,
    title: id === "items" ? "Items" : id.toUpperCase(),
    boundParams: ["account_id", "id"],
    dualScope: { oauthScopes: ["items.write"], apiTokenGroups: ["Items Write"] },
    observerStrategy: "per-resource-probe",
    ...overrides,
  };
}

export function makeTestReadOp(
  overrides: Partial<TestOverlayOperation> = {},
): TestOverlayOperation {
  return {
    family: "Items",
    slice: "items",
    methodName: "getItemSettings",
    semantics: { access: "read", dataExposure: "metadata" },
    ...overrides,
  };
}

export function makeTestWriteOp(
  overrides: Partial<TestOverlayOperation> = {},
): TestOverlayOperation {
  return {
    family: "Items",
    slice: "items",
    methodName: "putItemSettings",
    semantics: { access: "write", dataExposure: "metadata" },
    actionKind: { tag: "items.settings.put", label: "Put item settings" },
    delivery: "await-decision",
    risk: {
      effect: "modify",
      reversibility: "manual",
      blastRadius: "resource",
      costImpact: "none",
      permissionChange: false,
      dataExposure: "metadata",
    },
    autoApprovable: false,
    executionOutcome: {
      claimBeforeApply: true,
      retryableHttpStatuses: [429],
      outcomeUnknownHttpStatuses: [408],
      retry5xx: false,
      unknownOnPostDispatchTransportError: true,
      preDispatchRetryableStatuses: [429],
      timeoutMs: 30000,
    },
    ...overrides,
  };
}

export interface SettingsReadWriteSpecOptions {
  readonly readResultSchema: Record<string, unknown>;
  readonly writeSchema: Record<string, unknown>;
  readonly writeMethod?: "put" | "post" | "patch";
  readonly readPath?: string;
  readonly writePath?: string;
  readonly openapi?: string;
  readonly title?: string;
  readonly readOperationId?: string;
  readonly writeOperationId?: string;
  readonly readParameters?: ReturnType<typeof pathParams>;
  readonly writeParameters?: ReturnType<typeof pathParams>;
  readonly writeResponses?: Record<string, unknown>;
  readonly components?: Record<string, unknown>;
}

export function makeSettingsReadWriteSpec(
  options: SettingsReadWriteSpecOptions,
): RawOpenApiDocument {
  const readPath = options.readPath ?? DEFAULT_ITEM_SETTINGS_PATH;
  const writePath = options.writePath ?? readPath;
  const writeMethod = options.writeMethod ?? "put";
  const readOp = {
    operationId: options.readOperationId ?? "getItemSettings",
    parameters: options.readParameters ?? ITEM_PATH_PARAMS,
    responses: jsonResultResponse(options.readResultSchema),
  };
  const writeOp = {
    operationId: options.writeOperationId ?? `${writeMethod}ItemSettings`,
    parameters: options.writeParameters ?? ITEM_PATH_PARAMS,
    requestBody: jsonRequestBody(options.writeSchema),
    responses: options.writeResponses ?? jsonOkResponse(),
  };
  const paths: Record<string, Record<string, unknown>> =
    readPath === writePath
      ? { [readPath]: { get: readOp, [writeMethod]: writeOp } }
      : { [readPath]: { get: readOp }, [writePath]: { [writeMethod]: writeOp } };
  return {
    openapi: options.openapi ?? "3.0.3",
    info: { title: options.title ?? "Synthetic Settings Read/Write Test", version: "1.0.0" },
    ...(options.components ? { components: options.components } : {}),
    paths,
  };
}

export interface SettingsReadWriteOverlayOptions {
  readonly overlay: string;
  readonly sliceId?: string;
  readonly readPath?: string;
  readonly writePath?: string;
  readonly writeMethod?: "PUT" | "POST" | "PATCH";
  readonly managedFields?: readonly string[];
  readonly fullReplace?: Partial<TestFullReplaceSpec>;
  readonly sliceOverrides?: Partial<TestOverlaySlice>;
  readonly readOpOverrides?: Partial<TestOverlayOperation>;
  readonly writeOpOverrides?: Partial<TestOverlayOperation>;
}

export function makeSettingsReadWriteOverlay(
  options: SettingsReadWriteOverlayOptions,
): GatekeeperOverlayDocument {
  const sliceId = options.sliceId ?? "items";
  const readPath = options.readPath ?? DEFAULT_ITEM_SETTINGS_PATH;
  const writePath = options.writePath ?? readPath;
  const writeMethod = options.writeMethod ?? "PUT";
  const readOpKey = `GET ${readPath}`;
  const writeOpKey = `${writeMethod} ${writePath}`;
  return {
    overlay: options.overlay,
    slices: {
      [sliceId]: makeTestSlice(sliceId, options.sliceOverrides),
    },
    operations: {
      [readOpKey]: makeTestReadOp({ slice: sliceId, ...options.readOpOverrides }),
      [writeOpKey]: makeTestWriteOp({
        slice: sliceId,
        stateMapping: {
          fetch: [readOpKey],
          patch: options.writeOpOverrides?.methodName ?? "putItemSettings",
          fullReplace: {
            readOperation: readOpKey,
            managedFields: [...(options.managedFields ?? [])],
            ...options.fullReplace,
          },
        },
        ...options.writeOpOverrides,
      }),
    },
  };
}

export interface CompileUploadProjectionOptions {
  readonly readResultSchema: Record<string, unknown>;
  readonly writeSchema: Record<string, unknown>;
  readonly openapi?: string;
  readonly title?: string;
  readonly components?: Record<string, unknown>;
  readonly overlay?: string;
  readonly writeMethod?: "put" | "post" | "patch";
  readonly writePath?: string;
  readonly managedFields?: readonly string[];
  readonly fullReplace?: Partial<TestFullReplaceSpec>;
  readonly readOpOverrides?: Partial<TestOverlayOperation>;
  readonly writeOpOverrides?: Partial<TestOverlayOperation>;
  readonly sliceOverrides?: Partial<TestOverlaySlice>;
}

export function compileUploadProjection(options: CompileUploadProjectionOptions) {
  const writeMethod = options.writeMethod ?? "post";
  const writePath = options.writePath ?? DEFAULT_ITEM_UPLOAD_PATH;
  const spec = makeSettingsReadWriteSpec({
    openapi: options.openapi ?? "3.1.0",
    title: options.title ?? "Upload Projection Test",
    writePath,
    writeMethod,
    writeOperationId: "uploadItem",
    readResultSchema: options.readResultSchema,
    writeSchema: options.writeSchema,
    ...(options.components ? { components: options.components } : {}),
  });
  const overlay = makeSettingsReadWriteOverlay({
    overlay: options.overlay ?? "upload-projection-test",
    writePath,
    writeMethod: writeMethod.toUpperCase() as "PUT" | "POST" | "PATCH",
    ...(options.managedFields ? { managedFields: options.managedFields } : {}),
    ...(options.fullReplace ? { fullReplace: options.fullReplace } : {}),
    ...(options.readOpOverrides ? { readOpOverrides: options.readOpOverrides } : {}),
    ...(options.writeOpOverrides ? { writeOpOverrides: options.writeOpOverrides } : {}),
    ...(options.sliceOverrides ? { sliceOverrides: options.sliceOverrides } : {}),
  });
  return compileWithForge(spec, overlay, TEST_FORGE_COMPILE_OPTIONS);
}

export interface CompileUploadPropsOptions
  extends Omit<CompileUploadProjectionOptions, "readResultSchema" | "writeSchema"> {
  readonly readProps: Record<string, unknown>;
  readonly writeProps: Record<string, unknown>;
  readonly readRequired?: readonly string[];
  readonly writeRequired?: readonly string[];
  readonly readAdditionalProperties?: boolean;
  readonly writeAdditionalProperties?: boolean;
}

export function compileUploadProps(options: CompileUploadPropsOptions) {
  return compileUploadProjection({
    ...options,
    readResultSchema: {
      type: "object",
      ...(options.readRequired ? { required: [...options.readRequired] } : {}),
      ...(options.readAdditionalProperties !== undefined
        ? { additionalProperties: options.readAdditionalProperties }
        : {}),
      properties: options.readProps,
    },
    writeSchema: {
      type: "object",
      ...(options.writeRequired ? { required: [...options.writeRequired] } : {}),
      ...(options.writeAdditionalProperties !== undefined
        ? { additionalProperties: options.writeAdditionalProperties }
        : {}),
      properties: options.writeProps,
    },
  });
}
