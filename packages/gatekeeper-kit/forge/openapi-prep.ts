/**
 * OpenAPI 3.x document preparation, `x-fern-audiences` checks, sensitive
 * annotation mirroring, and `x-gatekeeper` extension injection prior to
 * running `@cloudflare/forge`'s parser.
 */

import type { GatekeeperOverlayDocument, PayloadCodecKind } from "../src/policy.ts";

export const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

export interface RawOpenApiDocument {
  openapi?: string;
  info?: Record<string, unknown>;
  paths?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

export interface CompileWithForgeOptions {
  readonly forgePackageVersion?: string;
  readonly openApiCollisions?: readonly (readonly [path: string, methodLower: string])[];
  readonly openApiUrl?: string;
  readonly openApiSha256?: string;
  readonly overlaySha256?: string;
  readonly compilerSha256?: string;
  readonly allowedFernAudiences?: readonly string[];
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function defineOwnJsonProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
}

export function normalizeMethodKey(httpMethod: string, path: string): string {
  return `${httpMethod.toUpperCase()} ${path}`;
}

export function normalizeOpenApiMediaType(rawMediaType: string): string {
  return (rawMediaType.split(";")[0] ?? "").trim().toLowerCase();
}

export function isJsonMediaType(rawMediaType: string): boolean {
  const norm = normalizeOpenApiMediaType(rawMediaType);
  return norm === "application/json" || (norm.startsWith("application/") && norm.endsWith("+json"));
}

export function isTextMediaType(rawMediaType: string): boolean {
  const norm = normalizeOpenApiMediaType(rawMediaType);
  return (
    norm.startsWith("text/") ||
    norm === "application/javascript" ||
    norm === "application/x-javascript" ||
    norm === "application/ecmascript" ||
    norm === "application/x-www-form-urlencoded"
  );
}

export function mapOpenApiMediaTypeToCodec(rawMediaType: string): PayloadCodecKind | undefined {
  const norm = normalizeOpenApiMediaType(rawMediaType);
  if (norm === "multipart/form-data") return "multipart";
  if (isJsonMediaType(norm)) return "json";
  if (norm === "application/octet-stream") return "octet-stream";
  if (isTextMediaType(norm)) return "text";
  return undefined;
}

/** Resolves a local RFC 6901 JSON Pointer fragment without traversing inherited properties. */
export function resolveOpenApiJsonPointerValue(openApiDoc: RawOpenApiDocument, pointer: string): unknown {
  if (!pointer.startsWith("#")) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pointer.slice(1));
  } catch {
    return undefined;
  }
  if (decoded === "") return openApiDoc;
  if (!decoded.startsWith("/")) return undefined;
  let current: unknown = openApiDoc;
  for (const rawSeg of decoded.slice(1).split("/")) {
    const seg = rawSeg.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9]\d*)$/.test(seg)) return undefined;
      current = current[Number(seg)];
    } else if (isPlainRecord(current)) {
      current = Object.hasOwn(current, seg) ? current[seg] : undefined;
    } else {
      return undefined;
    }
    if (current === undefined) return undefined;
  }
  return current;
}

export function inlinePathItems(openApiDoc: RawOpenApiDocument): void {
  const paths = openApiDoc.paths;
  if (!isPlainRecord(paths)) return;
  for (const [path, item] of Object.entries(paths)) {
    if (!isPlainRecord(item) || typeof item["$ref"] !== "string") continue;
    const { $ref: ref, ...own } = item;
    const named = ref.startsWith("#") ? resolveOpenApiJsonPointerValue(openApiDoc, ref) : undefined;
    if (named === openApiDoc || !isPlainRecord(named) || "$ref" in named) {
      throw new Error(`${path} is a $ref to "${ref}", which is not a path item of the document`);
    }
    paths[path] = { ...structuredClone(named), ...own };
  }
}

export function cloneWithInlinedPathItems(openApiDoc: RawOpenApiDocument): RawOpenApiDocument {
  if (!isPlainRecord(openApiDoc.paths)) return openApiDoc;
  const hasRef = Object.values(openApiDoc.paths).some((it) => isPlainRecord(it) && typeof it["$ref"] === "string");
  if (!hasRef) return openApiDoc;
  const cloned: RawOpenApiDocument = { ...openApiDoc, paths: { ...openApiDoc.paths } };
  inlinePathItems(cloned);
  return cloned;
}

export function lookupOpenApiOperation(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
  context: string,
): Record<string, unknown> {
  const spaceIdx = opKey.indexOf(" ");
  if (spaceIdx <= 0) throw new Error(`${context}: invalid OpenAPI operation key "${opKey}".`);
  const verb = opKey.slice(0, spaceIdx).toLowerCase();
  const path = opKey.slice(spaceIdx + 1);
  const resolvedDoc = cloneWithInlinedPathItems(openApiDoc);
  const pathItem = resolvedDoc.paths?.[path];
  const opObj = isPlainRecord(pathItem) ? pathItem[verb] : undefined;
  if (!isPlainRecord(opObj)) throw new Error(`${context}: OpenAPI operation "${opKey}" was not found.`);
  return opObj;
}

export function isOperationAllowedForGatekeeperAudience(
  rawOp: Record<string, unknown>,
  allowedAudiences?: readonly string[],
): boolean {
  if (allowedAudiences === undefined) return true;
  if (!Object.hasOwn(rawOp, "x-fern-audiences") || rawOp["x-fern-audiences"] === undefined) return true;
  const audiences = rawOp["x-fern-audiences"];
  if (!Array.isArray(audiences) || audiences.length === 0) return false;
  if (audiences.some((a) => typeof a !== "string" || a.trim().length === 0)) return false;
  return audiences.some((a) => allowedAudiences.includes(a));
}

export function assertGatekeeperAudience(
  rawOp: Record<string, unknown>,
  context: string,
  opKey: string,
  allowedAudiences?: readonly string[],
): void {
  if (allowedAudiences === undefined) return;
  if (!isOperationAllowedForGatekeeperAudience(rawOp, allowedAudiences)) {
    throw new Error(`${context} entry "${opKey}" targets disallowed x-fern-audiences (${JSON.stringify(rawOp["x-fern-audiences"])}).`);
  }
  if (Array.isArray(rawOp["x-forge-aliases"]) && rawOp["x-forge-aliases"].length > 0) {
    const ok = rawOp["x-forge-aliases"].some(
      (alias) => isPlainRecord(alias) && isOperationAllowedForGatekeeperAudience(alias, allowedAudiences),
    );
    if (!ok) throw new Error(`${context} entry "${opKey}" targets disallowed x-fern-audiences across all x-forge-aliases.`);
  }
}

function mirrorSensitiveAnnotationsInValue(value: unknown, seen = new WeakMap<object, unknown>()): unknown {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const updated = mirrorSensitiveAnnotationsInValue(item, seen);
      if (updated !== item) changed = true;
      return updated;
    });
    const result = changed ? next : value;
    seen.set(value, result);
    return result;
  }
  const rec = value as Record<string, unknown>;
  const needsMirror = rec["x-sensitive"] === true && rec["x-forge-sensitive"] === undefined;
  let changed = needsMirror;
  let nextObj: Record<string, unknown> | undefined = needsMirror ? { ...rec, "x-forge-sensitive": true } : undefined;
  for (const [k, v] of Object.entries(rec)) {
    const updated = mirrorSensitiveAnnotationsInValue(v, seen);
    if (updated !== v) {
      if (!nextObj) nextObj = { ...rec };
      defineOwnJsonProperty(nextObj, k, updated);
      changed = true;
    }
  }
  const result = changed && nextObj ? nextObj : value;
  seen.set(value, result);
  return result;
}

export function prepareOpenApiForForge(
  openApiDoc: RawOpenApiDocument,
  options?: Pick<CompileWithForgeOptions, "openApiCollisions"> & { readonly sensitiveSchemas?: readonly string[] },
): RawOpenApiDocument {
  if (!openApiDoc.paths || typeof openApiDoc.paths !== "object") {
    throw new Error("OpenAPI document is missing a top-level `paths` object.");
  }
  const normalizedDoc = cloneWithInlinedPathItems(openApiDoc);
  const srcPaths = normalizedDoc.paths!;
  let mirroredComponents =
    normalizedDoc["components"] !== undefined ? mirrorSensitiveAnnotationsInValue(normalizedDoc["components"]) : undefined;

  if (options?.sensitiveSchemas !== undefined) {
    if (!Array.isArray(options.sensitiveSchemas) || options.sensitiveSchemas.some((n) => typeof n !== "string" || !n.trim())) {
      throw new Error("sensitiveSchemas must be an array of non-empty schema names.");
    }
    if (options.sensitiveSchemas.length > 0) {
      if (!isPlainRecord(mirroredComponents) || !isPlainRecord(mirroredComponents["schemas"])) {
        throw new Error("sensitiveSchemas requires components.schemas in the OpenAPI document.");
      }
      const clonedSchemas: Record<string, unknown> = { ...mirroredComponents["schemas"] };
      for (const name of options.sensitiveSchemas) {
        const target = clonedSchemas[name];
        if (!Object.hasOwn(clonedSchemas, name) || !isPlainRecord(target)) {
          throw new Error(`sensitiveSchemas references unknown schema "${name}" in components.schemas.`);
        }
        defineOwnJsonProperty(clonedSchemas, name, { ...target, "x-forge-sensitive": true });
      }
      mirroredComponents = { ...mirroredComponents, schemas: clonedSchemas };
    }
  }

  const clonedPaths: Record<string, Record<string, unknown>> = {};
  for (const [pathKey, rawPathItem] of Object.entries(srcPaths)) {
    if (!isPlainRecord(rawPathItem)) continue;
    const mirroredItem = mirrorSensitiveAnnotationsInValue(rawPathItem) as Record<string, unknown>;
    const clonedItem: Record<string, unknown> = { ...mirroredItem };
    for (const [verb, op] of Object.entries(mirroredItem)) {
      if (!HTTP_VERBS.has(verb.toLowerCase()) || !isPlainRecord(op)) continue;
      const clonedOp: Record<string, unknown> = { ...op };
      if (clonedOp["x-forge-hidden"] === true) {
        const responses = isPlainRecord(clonedOp["responses"]) ? clonedOp["responses"] : {};
        if (!Object.keys(responses).some((code) => /^2(?:\d\d|XX)$/i.test(code))) clonedOp["x-forge-skip"] = true;
      }
      defineOwnJsonProperty(clonedItem, verb, clonedOp);
    }
    defineOwnJsonProperty(clonedPaths, pathKey, clonedItem);
  }

  for (const [collisionPath, collisionVerb] of options?.openApiCollisions ?? []) {
    const op = clonedPaths[collisionPath]?.[collisionVerb];
    if (isPlainRecord(op)) op["x-forge-skip"] = true;
  }

  return {
    ...openApiDoc,
    ...(mirroredComponents !== undefined ? { components: mirroredComponents } : {}),
    paths: clonedPaths,
  };
}

export function injectGatekeeperExtensions(
  openApiDoc: RawOpenApiDocument,
  overlay: GatekeeperOverlayDocument,
  options?: CompileWithForgeOptions,
): RawOpenApiDocument {
  const prepared = prepareOpenApiForForge(openApiDoc, {
    ...(options?.openApiCollisions ? { openApiCollisions: options.openApiCollisions } : {}),
    ...(overlay.sensitiveSchemas ? { sensitiveSchemas: overlay.sensitiveSchemas } : {}),
  });
  const srcPaths = prepared.paths as Record<string, Record<string, unknown>>;
  const clonedPaths: Record<string, Record<string, unknown>> = {};
  for (const [pathKey, pathItem] of Object.entries(srcPaths)) {
    if (!isPlainRecord(pathItem)) continue;
    const clonedItem: Record<string, unknown> = { ...pathItem };
    for (const [verb, op] of Object.entries(pathItem)) {
      if (!HTTP_VERBS.has(verb.toLowerCase()) || !isPlainRecord(op)) continue;
      const clonedOp: Record<string, unknown> = { ...op };
      delete clonedOp["x-gatekeeper"];
      if (Array.isArray(clonedOp["x-forge-aliases"])) {
        clonedOp["x-forge-aliases"] = clonedOp["x-forge-aliases"].map((alias) => {
          if (!isPlainRecord(alias)) return alias;
          const clonedAlias = { ...alias };
          delete clonedAlias["x-gatekeeper"];
          return clonedAlias;
        });
      }
      clonedItem[verb] = clonedOp;
    }
    clonedPaths[pathKey] = clonedItem;
  }

  for (const [opKey, ext] of Object.entries(overlay.operations)) {
    const spaceIdx = opKey.indexOf(" ");
    if (spaceIdx <= 0) throw new Error(`Invalid overlay operation key "${opKey}"; expected "METHOD /path".`);
    const verb = opKey.slice(0, spaceIdx).toLowerCase();
    const path = opKey.slice(spaceIdx + 1);
    const op = clonedPaths[path]?.[verb];
    if (!isPlainRecord(op)) throw new Error(`Overlay operation "${opKey}" was not found in the OpenAPI specification.`);
    assertGatekeeperAudience(op, "Overlay operation", opKey, options?.allowedFernAudiences);
    op["x-gatekeeper"] = ext;
    if (Array.isArray(op["x-forge-aliases"])) {
      const parentConfirm = op["x-forge-require-confirmation"];
      const parentHidden = op["x-forge-hidden"];
      op["x-forge-aliases"] = op["x-forge-aliases"].map((alias) =>
        isPlainRecord(alias)
          ? {
              ...alias,
              "x-gatekeeper": ext,
              ...(parentConfirm !== undefined && alias["x-forge-require-confirmation"] === undefined
                ? { "x-forge-require-confirmation": parentConfirm }
                : {}),
              ...(parentHidden === true && alias["x-forge-hidden"] === undefined
                ? { "x-forge-hidden": true }
                : {}),
            }
          : alias,
      );
    }
    if (ext.forgeBridge?.groupName) op["x-forge-group-name"] = ext.forgeBridge.groupName;
    if (ext.forgeBridge?.operationId && !op["operationId"]) op["operationId"] = ext.forgeBridge.operationId;
  }

  return { ...prepared, paths: clonedPaths };
}
