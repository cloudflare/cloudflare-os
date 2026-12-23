/**
 * Vendor-agnostic build-time `@cloudflare/forge` + `x-gatekeeper` OpenAPI
 * overlay compiler and ASCII-safe catalog code generator.
 */

import { validateWriteOnlyRedaction } from "./write-only-redaction.ts";
import { createRequire } from "node:module";
import { parse, type Forge } from "@cloudflare/forge";
import type {
  CompiledActionPolicy,
  CompiledForgeCatalog,
  CompiledOperationMetadata,
  CompiledPlatformClientOperation,
  CompiledStateMapping,
  GatekeeperOperationExtension,
  GatekeeperOverlayDocument,
  PayloadCodecKind,
  SliceMetadataInput,
  SliceMetadataSpec,
} from "../src/policy.ts";
import { sanitizeCompiledCatalog } from "./catalog-codegen.ts";
import {
  collectMethodSensitiveFields, collectRequestMediaTypes, collectResponseMediaTypes,
  extractApiTokenGroups, filterMethodsByGatekeeperAudience, prepareOpenApiWithSchemaTransforms,
  readRawForgeConfirmation, renderCompactDtsSignature,
} from "./forge-introspection.ts";
import {
  assertGatekeeperAudience,
  cloneWithInlinedPathItems,
  injectGatekeeperExtensions,
  isPlainRecord,
  normalizeMethodKey,
  validatePlatformClientOperations,
  type CompileWithForgeOptions,
  type RawOpenApiDocument,
} from "./openapi-prep.ts";
import { validateConfinement } from "./confinement-validators.ts";
import {
  assertPurePolicyData, compileActionFromSpec, validateBlobTransport, validateExecutionOutcome,
  validateOperationOAuthScopes, validateOperationResponseShape, validateSliceOAuthScopeTokens,
} from "./policy-validators.ts";
import {
  collectResponseSensitivePaths,
  validateResponseProjection,
} from "./response-projection.ts";
import {
  validateCatalogGrantPatterns,
  validateOperationBoundParams,
  validateSliceBoundParams,
  validateSliceLifecycle,
  validateSliceRemediation,
} from "./slice-validators.ts";
import { mergeStateMapping, resolveAndValidateStateMapping } from "./state-mapping.ts";

export {
  renderCompiledCatalogModule,
  sanitizeAsciiString,
  sanitizeCompiledCatalog,
  type RenderCompiledCatalogOptions,
} from "./catalog-codegen.ts";
export { scaffoldPolicyBlanks, type ScaffoldedOperationBlank } from "./forge-introspection.ts";
export {
  assertGatekeeperAudience,
  deriveOpenApiClientOperations,
  injectGatekeeperExtensions,
  isOperationAllowedForGatekeeperAudience,
  prepareOpenApiForForge,
  resolveOpenApiJsonPointerValue,
  validatePlatformClientOperations,
  type CompileWithForgeOptions,
  type DerivedOpenApiClientOperation,
  type RawOpenApiDocument,
} from "./openapi-prep.ts";
export {
  applySchemaTransformsToOpenApiDocument,
  compileSchemaTransformsToOverlay,
  type CompiledOpenApiOverlayAction,
  type CompiledOpenApiOverlayDocument,
  type CompileSchemaTransformsOptions,
} from "./openapi-transforms.ts";
export { assertPurePolicyData, validateOperationResponseShape } from "./policy-validators.ts";
export {
  validateCatalogGrantPatterns,
  validateSliceLifecycle,
  validateSliceRemediation,
} from "./slice-validators.ts";

function readInstalledForgeVersion(): string {
  const req = createRequire(import.meta.url);
  const pkg = req("@cloudflare/forge/package.json") as { version?: unknown };
  if (typeof pkg.version !== "string" || pkg.version.trim().length === 0) {
    throw new Error("Unable to resolve installed @cloudflare/forge package version.");
  }
  return pkg.version.trim();
}

/** Exact version of `@cloudflare/forge` installed with `@gadgets/gatekeeper-kit`. */
export const INSTALLED_FORGE_VERSION: string = readInstalledForgeVersion();

const FORBIDDEN_CATALOG_RECORD_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function resolvePolicySlices(
  slices: Readonly<Record<string, SliceMetadataInput>>,
): Record<string, SliceMetadataSpec> {
  const resolved: Record<string, SliceMetadataSpec> = {};
  for (const [sliceKey, sliceInput] of Object.entries(slices)) {
    if (!sliceKey.trim() || sliceKey !== sliceKey.trim() || FORBIDDEN_CATALOG_RECORD_KEYS.has(sliceKey)) {
      throw new Error(`Invalid slice key "${sliceKey}": slice IDs must be non-empty, trimmed, and not reserved prototype keys.`);
    }
    if (sliceInput.id !== undefined && sliceInput.id !== sliceKey) {
      throw new Error(`Slice key "${sliceKey}" does not match declared slice.id "${sliceInput.id}".`);
    }
    const { id: _omittedId, ...rest } = sliceInput;
    resolved[sliceKey] = { id: sliceKey, ...rest };
  }
  return resolved;
}

/** Compiles Gatekeeper runtime metadata by running `@cloudflare/forge`'s Rust/Wasm `parse()` over the enriched OpenAPI document. */
export function compileWithForge(
  openApiDoc: RawOpenApiDocument,
  overlay: GatekeeperOverlayDocument,
  options?: CompileWithForgeOptions,
): CompiledForgeCatalog {
  assertPurePolicyData(overlay);
  validatePlatformClientOperations(openApiDoc, overlay, options);
  const resolvedSlices = resolvePolicySlices(overlay.slices);
  for (const [sliceId, sliceSpec] of Object.entries(resolvedSlices)) {
    validateSliceBoundParams(sliceId, sliceSpec);
    validateSliceOAuthScopeTokens(sliceId, sliceSpec);
  }

  const originalDoc = cloneWithInlinedPathItems(openApiDoc);
  const hasSchemaTransforms = Boolean(overlay.schemaTransforms && overlay.schemaTransforms.length > 0);
  if (hasSchemaTransforms && options?.allowedFernAudiences !== undefined) {
    for (const rawKey of Object.keys(overlay.operations)) {
      const sp = rawKey.indexOf(" ");
      if (sp <= 0) continue;
      const originalOp = originalDoc.paths?.[rawKey.slice(sp + 1)]?.[rawKey.slice(0, sp).toLowerCase()];
      if (isPlainRecord(originalOp)) {
        assertGatekeeperAudience(originalOp, "Overlay operation", normalizeMethodKey(rawKey.slice(0, sp), rawKey.slice(sp + 1)), options.allowedFernAudiences);
      }
    }
  }

  const { transformedDoc, originalPrepared } = prepareOpenApiWithSchemaTransforms(openApiDoc, {
    originalDoc,
    ...(overlay.schemaTransforms ? { schemaTransforms: overlay.schemaTransforms } : {}),
    ...(overlay.sensitiveSchemas ? { sensitiveSchemas: overlay.sensitiveSchemas } : {}),
    ...(options?.openApiCollisions ? { openApiCollisions: options.openApiCollisions } : {}),
  });
  const enriched = injectGatekeeperExtensions(transformedDoc, overlay, options);
  const forge: Forge = parse(JSON.stringify(enriched));

  let totalForgeMethods = 0;
  let totalHiddenMethods = 0;
  let totalConfirmationMethods = 0;
  const operations: Record<string, CompiledOperationMetadata> = {};
  const actions: Record<string, CompiledActionPolicy> = {};
  const matchedKeys = new Set<string>();

  const overlayOperations = new Map<string, { readonly rawKey: string; readonly ext: GatekeeperOperationExtension }>();
  for (const [rawKey, ext] of Object.entries(overlay.operations)) {
    const sp = rawKey.indexOf(" ");
    if (sp > 0) overlayOperations.set(normalizeMethodKey(rawKey.slice(0, sp), rawKey.slice(sp + 1)), { rawKey, ext });
  }

  const platformOpKeys = new Set<string>();
  for (const entry of overlay.platformClientOperations ?? []) {
    const rawKey = typeof entry === "string" ? entry : entry.key;
    const sp = rawKey.indexOf(" ");
    if (sp > 0) platformOpKeys.add(normalizeMethodKey(rawKey.slice(0, sp), rawKey.slice(sp + 1)));
  }

  const matchedMethodsByOpKey = new Map<string, Array<{ groupPath: string; method: Forge["groups"][number]["methods"][number] }>>();
  const platformMethodsByOpKey = new Map<string, Forge["groups"][number]["methods"][number]>();
  for (const group of forge.groups) {
    const groupPath = group.path.map((segment) => segment.snake()).join(".");
    for (const method of group.methods) {
      totalForgeMethods++;
      if (method.hidden) totalHiddenMethods++;
      if (method.confirmation !== undefined) totalConfirmationMethods++;
      const opKey = normalizeMethodKey(method.httpMethod, method.path);
      if (platformOpKeys.has(opKey) && !platformMethodsByOpKey.has(opKey)) {
        platformMethodsByOpKey.set(opKey, method);
      }
      if (!overlayOperations.has(opKey)) continue;
      const list = matchedMethodsByOpKey.get(opKey) ?? [];
      list.push({ groupPath, method });
      matchedMethodsByOpKey.set(opKey, list);
    }
  }

  for (const [opKey, matches] of matchedMethodsByOpKey.entries()) {
    const overlayEntry = overlayOperations.get(opKey);
    if (!overlayEntry || matchedKeys.has(overlayEntry.rawKey)) continue;

    const sp = opKey.indexOf(" ");
    const verb = opKey.slice(0, sp).toLowerCase();
    const rawPath = opKey.slice(sp + 1);
    const rawOp = isPlainRecord(originalDoc.paths?.[rawPath]?.[verb]) ? (originalDoc.paths![rawPath]![verb] as Record<string, unknown>) : undefined;
    const rawAliases = Array.isArray(rawOp?.["x-forge-aliases"]) ? rawOp["x-forge-aliases"].filter(isPlainRecord) : [];
    const transformedOp = isPlainRecord(transformedDoc.paths?.[rawPath]?.[verb]) ? (transformedDoc.paths![rawPath]![verb] as Record<string, unknown>) : undefined;
    const transformedAliases = Array.isArray(transformedOp?.["x-forge-aliases"]) ? transformedOp["x-forge-aliases"].filter(isPlainRecord) : [];

    const allRawOps = [rawOp, transformedOp].filter((op): op is Record<string, unknown> => op !== undefined);
    const allRawAliases = [...rawAliases, ...transformedAliases];
    const rawConfirmation =
      allRawOps.map(readRawForgeConfirmation).find((c) => c !== undefined) ??
      allRawAliases.map(readRawForgeConfirmation).find((c) => c !== undefined);
    const rawAvailability = allRawOps
      .map((op) => (typeof op["x-forge-availability"] === "string" && op["x-forge-availability"].trim().length > 0 ? op["x-forge-availability"] : undefined))
      .find((a) => a !== undefined);
    const effectiveHidden =
      matches.some((m) => m.method.hidden) ||
      allRawAliases.some((alias) => alias["x-forge-hidden"] === true) ||
      allRawOps.some((op) => op["x-forge-hidden"] === true);
    const effectiveConfirmation = rawConfirmation ?? matches.find((m) => m.method.confirmation !== undefined)?.method.confirmation;
    const allowedMatches = filterMethodsByGatekeeperAudience(matches, (m) => m.method, "Overlay operation", opKey, options?.allowedFernAudiences);
    const primaryMatch = allowedMatches.find((m) => m.method.confirmation !== undefined) ?? allowedMatches[0]!;
    const { groupPath, method } = primaryMatch;
    const effectiveAvailability = rawAvailability ?? method.availability ?? matches.find((m) => m.method.availability !== undefined)?.method.availability;
    const effectiveDeprecated =
      allRawOps.some((op) => op["deprecated"] === true) ||
      allRawAliases.some((alias) => alias["deprecated"] === true) ||
      matches.some((m) => m.method.deprecated);

    const ext = overlayEntry.ext;
    const sliceSpec = Object.hasOwn(resolvedSlices, ext.slice) ? resolvedSlices[ext.slice] : undefined;
    if (!sliceSpec) throw new Error(`Operation "${opKey}" references unknown slice "${ext.slice}" not defined in overlay.slices.`);
    if (effectiveHidden && !ext.quirks?.allowHidden) {
      throw new Error(`Operation "${opKey}" is marked x-forge-hidden=true by Forge and requires quirks.allowHidden=true to admit.`);
    }

    const requestMediaTypes = collectRequestMediaTypes(method);
    const responseMediaTypes = collectResponseMediaTypes(method);
    const normalizedConfinement = validateConfinement(
      opKey,
      ext.confinement,
      overlay.operations,
      transformedDoc,
    );
    validateBlobTransport(opKey, ext.blobTransport, ext.semantics, requestMediaTypes, responseMediaTypes);
    validateExecutionOutcome(opKey, ext.semantics.access, ext.executionOutcome);
    validateWriteOnlyRedaction(opKey, ext.writeOnlyRedaction, method, [enriched, originalPrepared], rawPath, verb);
    validateOperationOAuthScopes(opKey, sliceSpec, ext.requiredOAuthScopes, matches.map((m) => m.method), originalDoc, transformedDoc);
    validateOperationBoundParams(opKey, sliceSpec, method);

    const expectedResponseCodecs: readonly PayloadCodecKind[] =
      ext.semantics.responseCodecs ?? (ext.responseShape?.bodyKind === "no-body" ? ["none"] : ["json"]);
    if (ext.responseShape) {
      validateOperationResponseShape(opKey, ext.responseShape, expectedResponseCodecs, ext.blobTransport);
    }
    const responseSensitivePaths = collectResponseSensitivePaths(
      method,
      enriched,
      opKey,
      originalPrepared,
    );
    validateResponseProjection(
      opKey,
      ext.responseProjection,
      ext.semantics,
      responseSensitivePaths,
      enriched,
      originalPrepared,
    );

    const actionTags: string[] = [];
    if (ext.semantics.access === "read" && effectiveConfirmation !== undefined) {
      throw new Error(`Operation "${opKey}" declares upstream x-forge-require-confirmation and cannot be classified as access="read"; classify it as a manual write action.`);
    }
    const dynamicEvaluator = ext.quirks?.dynamicEvaluator;
    if (dynamicEvaluator !== undefined && (typeof dynamicEvaluator !== "string" || dynamicEvaluator.trim().length === 0)) {
      throw new Error(`Operation "${opKey}" declares an empty quirks.dynamicEvaluator; provide a non-empty evaluator name or omit it.`);
    }
    if (ext.semantics.access === "read" && dynamicEvaluator !== undefined) {
      throw new Error(`Operation "${opKey}" declares quirks.dynamicEvaluator "${dynamicEvaluator}" and cannot be classified as access="read"; declare it as access="dynamic" (or "write").`);
    }
    const writeActionFields = [
      ext.actionKind !== undefined ? "actionKind" : undefined,
      ext.delivery !== undefined ? "delivery" : undefined,
      ext.risk !== undefined ? "risk" : undefined,
      ext.autoApprovable !== undefined ? "autoApprovable" : undefined,
      ext.stateMapping !== undefined ? "stateMapping" : undefined,
    ].filter((f): f is string => f !== undefined);
    if (ext.semantics.access === "read" && writeActionFields.length > 0) {
      throw new Error(`Read operation "${opKey}" cannot declare write-action fields (${writeActionFields.join(", ")}); omit them or classify the operation as access="write" or access="dynamic".`);
    }
    if (ext.semantics.access === "dynamic" && dynamicEvaluator === undefined) {
      throw new Error(`Operation "${opKey}" declares access="dynamic" without quirks.dynamicEvaluator; register a dynamicEvaluator or declare access="write".`);
    }

    const httpMethodUpper = method.httpMethod.toUpperCase();
    const canResolveToRead = ext.semantics.access === "read" || ext.semantics.access === "dynamic";
    if ((ext.semantics.access === "write" || ext.semantics.access === "dynamic") && (!ext.actionKind || !ext.delivery || !ext.risk || typeof ext.autoApprovable !== "boolean")) {
      throw new Error(`Write operation "${opKey}" must declare actionKind, delivery, risk, and boolean autoApprovable in x-gatekeeper.`);
    }
    if (ext.quirks?.readOnlyPostReason !== undefined) {
      if (typeof ext.quirks.readOnlyPostReason !== "string" || ext.quirks.readOnlyPostReason.trim().length === 0) {
        throw new Error(`Operation "${opKey}" declares an empty quirks.readOnlyPostReason; provide a non-empty justification or omit it.`);
      }
      if (httpMethodUpper !== "POST" || !canResolveToRead) {
        throw new Error(`Operation "${opKey}" declares quirks.readOnlyPostReason, which is only valid on POST operations classified as access="read" or access="dynamic".`);
      }
    }
    if (canResolveToRead && httpMethodUpper !== "GET") {
      if (httpMethodUpper === "POST") {
        if (ext.quirks?.readOnlyPostReason === undefined) {
          throw new Error(
            ext.semantics.access === "read"
              ? `Operation "${opKey}" uses HTTP POST and cannot be classified as access="read" without a non-empty quirks.readOnlyPostReason documenting why it never mutates state.`
              : `Operation "${opKey}" uses HTTP POST and cannot be classified as access="dynamic" without a non-empty quirks.readOnlyPostReason documenting why its read-only mode never mutates state.`,
          );
        }
      } else {
        throw new Error(`Operation "${opKey}" uses HTTP ${httpMethodUpper} and cannot be classified as access="${ext.semantics.access}"; only GET (or POST with quirks.readOnlyPostReason) may resolve to a read.`);
      }
    }

    if (ext.semantics.access === "read" && ext.variants && Object.keys(ext.variants).length > 0) {
      throw new Error(`Operation "${opKey}" declares variants but is classified as access="read".`);
    }

    let resolvedPrimaryStateMapping: CompiledStateMapping | undefined;
    if (ext.semantics.access === "write" || ext.semantics.access === "dynamic") {
      resolvedPrimaryStateMapping = resolveAndValidateStateMapping(
        opKey,
        ext.stateMapping,
        overlay.operations,
        transformedDoc,
      );
      const primaryAction = compileActionFromSpec(
        opKey,
        ext.slice,
        {
          actionKind: ext.actionKind!,
          delivery: ext.delivery!,
          risk: ext.risk!,
          autoApprovable: ext.autoApprovable!,
          dataExposure: ext.semantics.dataExposure,
          ...(resolvedPrimaryStateMapping ? { stateMapping: resolvedPrimaryStateMapping } : {}),
        },
        effectiveConfirmation,
        dynamicEvaluator,
      );
      if (Object.hasOwn(actions, primaryAction.tag)) {
        throw new Error(`Duplicate compiled action tag "${primaryAction.tag}" from "${opKey}".`);
      }
      actions[primaryAction.tag] = primaryAction;
      actionTags.push(primaryAction.tag);

      if (ext.variants) {
        for (const variantSpec of Object.values(ext.variants)) {
          const mergedVariantMapping = mergeStateMapping(ext.stateMapping, variantSpec.stateMapping);
          const resolvedVariantMapping = resolveAndValidateStateMapping(
            opKey,
            mergedVariantMapping,
            overlay.operations,
            transformedDoc,
          );
          const compiledVariant = compileActionFromSpec(
            opKey,
            ext.slice,
            {
              actionKind: variantSpec.actionKind,
              delivery: variantSpec.delivery,
              risk: variantSpec.risk,
              autoApprovable: variantSpec.autoApprovable ?? false,
              dataExposure: ext.semantics.dataExposure,
              ...(resolvedVariantMapping ? { stateMapping: resolvedVariantMapping } : {}),
            },
            effectiveConfirmation,
            dynamicEvaluator,
          );
          if (Object.hasOwn(actions, compiledVariant.tag)) {
            throw new Error(`Duplicate compiled variant action tag "${compiledVariant.tag}" from "${opKey}".`);
          }
          actions[compiledVariant.tag] = compiledVariant;
          actionTags.push(compiledVariant.tag);
        }
      }
    }

    matchedKeys.add(overlayEntry.rawKey);
    operations[opKey] = {
      key: opKey,
      httpMethod: method.httpMethod,
      path: method.path,
      forgeGroup: groupPath || "root",
      forgeMethod: method.name.camel(),
      summary: method.summary,
      deprecated: effectiveDeprecated,
      ...(effectiveAvailability !== undefined ? { availability: effectiveAvailability } : {}),
      hidden: effectiveHidden,
      ...(effectiveConfirmation !== undefined ? { confirmation: effectiveConfirmation } : {}),
      apiTokenGroups: extractApiTokenGroups(method, rawOp),
      requestMediaTypes,
      sensitiveFields: [...new Set([
        ...collectMethodSensitiveFields(method, enriched, rawPath, verb),
        ...(originalPrepared ? collectMethodSensitiveFields(undefined, originalPrepared, rawPath, verb) : []),
      ])].toSorted(),
      dtsSignature: renderCompactDtsSignature(method, ext.methodName, sliceSpec.boundParams, opKey, ext.semantics.requestCodec),
      family: ext.family,
      slice: ext.slice,
      methodName: ext.methodName,
      access: ext.semantics.access,
      dataExposure: ext.semantics.dataExposure,
      ...(ext.semantics.requestCodec !== undefined ? { requestCodec: ext.semantics.requestCodec } : {}),
      ...(ext.semantics.responseCodecs !== undefined ? { responseCodecs: [...ext.semantics.responseCodecs] } : {}),
      actionTags,
      ...(ext.quirks ? { quirks: ext.quirks } : {}),
      ...(resolvedPrimaryStateMapping ? { stateMapping: resolvedPrimaryStateMapping } : {}),
      ...(normalizedConfinement ? { confinement: normalizedConfinement } : {}),
      ...(ext.blobTransport ? { blobTransport: ext.blobTransport } : {}),
      ...(ext.executionOutcome ? { executionOutcome: ext.executionOutcome } : {}),
      ...(ext.writeOnlyRedaction ? { writeOnlyRedaction: { ...ext.writeOnlyRedaction, fields: [...ext.writeOnlyRedaction.fields].toSorted() } } : {}),
      ...(ext.responseShape ? { responseShape: ext.responseShape } : {}),
      ...(ext.responseProjection
        ? { responseProjection: { omitFields: [...ext.responseProjection.omitFields].toSorted() } }
        : {}),
      ...(ext.requiredOAuthScopes ? { requiredOAuthScopes: [...ext.requiredOAuthScopes] } : {}),
    };

  }

  const missingFromForge = Object.keys(overlay.operations).filter((k) => !matchedKeys.has(k));
  if (missingFromForge.length > 0) {
    throw new Error(`The following overlaid operations were not emitted by @cloudflare/forge parse(): ${missingFromForge.join(", ")}`);
  }

  const sortedOperations: Record<string, CompiledOperationMetadata> = {};
  for (const key of Object.keys(operations).toSorted()) sortedOperations[key] = operations[key]!;
  const sortedActions: Record<string, CompiledActionPolicy> = {};
  for (const key of Object.keys(actions).toSorted()) sortedActions[key] = actions[key]!;
  const sortedSlices: Record<string, SliceMetadataSpec> = {};
  for (const id of Object.keys(resolvedSlices).toSorted()) {
    const sliceSpec = resolvedSlices[id]!;
    if (sliceSpec.dualScope) {
      const hasOAuthScopes = (sliceSpec.dualScope.oauthScopes?.length ?? 0) > 0;
      const hasOAuthAnyOf = (sliceSpec.dualScope.oauthAnyOf?.length ?? 0) > 0;
      if (!hasOAuthScopes && !hasOAuthAnyOf) throw new Error(`Slice "${id}" dualScope must declare non-empty oauthScopes or oauthAnyOf.`);
      if (sliceSpec.dualScope.oauthScopes !== undefined && sliceSpec.dualScope.oauthScopes.length === 0) throw new Error(`Slice "${id}" dualScope.oauthScopes must not be empty when specified.`);
      if (sliceSpec.dualScope.oauthAnyOf !== undefined && (sliceSpec.dualScope.oauthAnyOf.length === 0 || sliceSpec.dualScope.oauthAnyOf.some((g) => g.length === 0 || g.some((s) => !s.trim())))) {
        throw new Error(`Slice "${id}" dualScope.oauthAnyOf must contain only non-empty scope alternatives.`);
      }
    }
    validateSliceLifecycle(id, sliceSpec, sortedOperations);
    validateSliceRemediation(id, sliceSpec);
    sortedSlices[id] = sliceSpec;
  }
  validateCatalogGrantPatterns(sortedSlices);

  let sortedPlatformOperations: Record<string, CompiledPlatformClientOperation> | undefined;
  if (overlay.platformClientOperations && overlay.platformClientOperations.length > 0) {
    const platformEntries: CompiledPlatformClientOperation[] = [];
    for (const entry of overlay.platformClientOperations) {
      const rawKey = typeof entry === "string" ? entry : entry.key;
      const spaceIdx = rawKey.indexOf(" ");
      const httpMethod = rawKey.slice(0, spaceIdx).toUpperCase();
      const path = rawKey.slice(spaceIdx + 1);
      const key = `${httpMethod} ${path}`;
      const responseShape = typeof entry === "string" ? undefined : entry.responseShape;
      const responseProjection = typeof entry === "string" ? undefined : entry.responseProjection;
      if (responseShape !== undefined) {
        validateOperationResponseShape(key, responseShape);
      }
      const platformSensitivePaths = collectResponseSensitivePaths(
        platformMethodsByOpKey.get(key),
        enriched,
        key,
        originalPrepared,
      );
      validateResponseProjection(
        key,
        responseProjection,
        { access: "read", dataExposure: "metadata" },
        platformSensitivePaths,
        enriched,
        originalPrepared,
      );
      platformEntries.push({
        key,
        httpMethod,
        path,
        ...(responseShape ? { responseShape } : {}),
        ...(responseProjection ? { responseProjection: { omitFields: [...responseProjection.omitFields] } } : {}),
      });
    }
    platformEntries.sort((a, b) => a.key.localeCompare(b.key));
    sortedPlatformOperations = {};
    for (const op of platformEntries) {
      sortedPlatformOperations[op.key] = op;
    }
  }

  const catalog: CompiledForgeCatalog = {
    provenance: {
      forgePackage: `@cloudflare/forge@${options?.forgePackageVersion ?? INSTALLED_FORGE_VERSION}`,
      overlayVersion: overlay.overlay,
      openApiVersion: forge.version,
      ...(options?.openApiUrl ? { openApiUrl: options.openApiUrl } : {}),
      ...(options?.openApiSha256 ? { openApiSha256: options.openApiSha256 } : {}),
      ...(options?.overlaySha256 ? { overlaySha256: options.overlaySha256 } : {}),
      ...(options?.compilerSha256 ? { compilerSha256: options.compilerSha256 } : {}),
      totalForgeGroups: forge.groups.length,
      totalForgeMethods,
      totalHiddenMethods,
      totalConfirmationMethods,
      overlaidOperations: Object.keys(sortedOperations).length,
      compiledActions: Object.keys(sortedActions).length,
      compiledSlices: Object.keys(sortedSlices).length,
    },
    slices: sortedSlices,
    operations: sortedOperations,
    actions: sortedActions,
    ...(sortedPlatformOperations ? { platformOperations: sortedPlatformOperations } : {}),
  };
  return sanitizeCompiledCatalog(catalog);
}
