/**
 * Operation-level semantic policy validators: pure-data / `POLICY_TODO` checks,
 * manual-approval risk floors, OAuth scope satisfiability, and response-shape
 * semantic consistency.
 */

import type { Method } from "@cloudflare/forge";
import {
  POLICY_TODO, escalatePolicyHints, policyHintsRequireManualApproval,
  type ActionDeliveryMode, type CompiledActionPolicy, type GatekeeperBlobTransportSpec,
  type GatekeeperExecutionOutcomeSpec, type GatekeeperOperationExtension,
  type GatekeeperResponseShapeSpec, type CompiledStateMapping, type MetadataActionKind, type MetadataActionPolicyHints,
  type PayloadCodecKind, type SliceMetadataSpec,
} from "../src/policy.ts";
import { isPlainRecord, lookupOpenApiOperation, normalizeOpenApiMediaType, type RawOpenApiDocument } from "./openapi-prep.ts";

const FAIL_CLOSED_POLICY_HINTS: MetadataActionPolicyHints = {
  effect: "destructive", reversibility: "irreversible", blastRadius: "account",
  costImpact: "dynamic", permissionChange: true, dataExposure: "public",
};

const VALID_EFFECTS = new Set(["none", "additive", "modify", "destructive"]);
const VALID_REVERSIBILITIES = new Set(["automatic", "manual", "irreversible"]);
const VALID_COST_IMPACTS = new Set(["none", "metered", "purchase", "dynamic"]);
const VALID_DATA_EXPOSURES = new Set(["none", "metadata", "content", "public"]);

function normalizePolicyHints(raw: MetadataActionPolicyHints | undefined, fallbackDataExposure?: MetadataActionPolicyHints["dataExposure"]): MetadataActionPolicyHints {
  if (!raw) return FAIL_CLOSED_POLICY_HINTS;
  const fallback = VALID_DATA_EXPOSURES.has(fallbackDataExposure as string) ? (fallbackDataExposure as MetadataActionPolicyHints["dataExposure"]) : FAIL_CLOSED_POLICY_HINTS.dataExposure;
  return {
    effect: VALID_EFFECTS.has(raw.effect as string) ? raw.effect : FAIL_CLOSED_POLICY_HINTS.effect,
    reversibility: VALID_REVERSIBILITIES.has(raw.reversibility as string) ? raw.reversibility : FAIL_CLOSED_POLICY_HINTS.reversibility,
    blastRadius: raw.blastRadius ?? FAIL_CLOSED_POLICY_HINTS.blastRadius,
    costImpact: VALID_COST_IMPACTS.has(raw.costImpact as string) ? raw.costImpact : FAIL_CLOSED_POLICY_HINTS.costImpact,
    permissionChange: typeof raw.permissionChange === "boolean" ? raw.permissionChange : FAIL_CLOSED_POLICY_HINTS.permissionChange,
    dataExposure: VALID_DATA_EXPOSURES.has(raw.dataExposure as string) ? raw.dataExposure : fallback,
  };
}

/**
 * Verifies that a policy document exported from `policy.config.ts` is pure
 * JSON-serializable data with zero functions, accessors, symbols, non-plain
 * prototypes, circular references, or unfilled `POLICY_TODO` blanks.
 */
export function assertPurePolicyData(value: unknown, path = "policy", seen = new Set<object>()): void {
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "string") {
    if (value === POLICY_TODO || value.includes(POLICY_TODO)) {
      throw new Error(`Policy contains unfilled POLICY_TODO blank at ${path}.`);
    }
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`Policy value at ${path} must be a finite number.`);
    return;
  }
  if (typeof value !== "object") {
    throw new Error(`Policy must be pure data; disallowed ${typeof value} at ${path}.`);
  }
  if (seen.has(value)) throw new Error(`Policy contains circular reference at ${path}.`);
  seen.add(value);
  try {
    if (Object.getOwnPropertySymbols(value).length > 0) {
      throw new Error(`Policy must not contain symbol keys at ${path}.`);
    }
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) {
        throw new Error(`Policy must contain only plain arrays at ${path}.`);
      }
      for (const key of Object.getOwnPropertyNames(value)) {
        if (key === "length") continue;
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (desc?.get || desc?.set) throw new Error(`Policy must be pure data; accessor property at ${path}[${key}].`);
        const idx = Number(key);
        if (!Number.isInteger(idx) || idx < 0 || idx >= value.length || String(idx) !== key) {
          throw new Error(`Policy array at ${path} must not contain extra property "${key}".`);
        }
      }
      for (let i = 0; i < value.length; i++) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (!desc) throw new Error(`Policy array at ${path} must not contain sparse holes.`);
        assertPurePolicyData(desc.value, `${path}[${i}]`, seen);
      }
      return;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`Policy must contain only plain objects at ${path}.`);
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc?.get || desc?.set) {
        throw new Error(`Policy must be pure data; accessor property at ${path}.${key}.`);
      }
      if (desc?.value !== undefined) assertPurePolicyData(desc.value, `${path}.${key}`, seen);
    }
  } finally {
    seen.delete(value);
  }
}

export interface BaseActionSpec {
  readonly actionKind: MetadataActionKind;
  readonly delivery: ActionDeliveryMode;
  readonly risk: MetadataActionPolicyHints;
  readonly autoApprovable: boolean;
  readonly dataExposure?: MetadataActionPolicyHints["dataExposure"];
  readonly stateMapping?: CompiledStateMapping;
}

const FORBIDDEN_ACTION_TAGS = new Set(["__proto__", "constructor", "prototype"]);

export function compileActionFromSpec(
  opKey: string,
  slice: string,
  spec: BaseActionSpec,
  forgeConfirmation: string | undefined,
  dynamicEvaluator?: string,
): CompiledActionPolicy {
  if (
    typeof spec.actionKind?.tag !== "string" ||
    !spec.actionKind.tag.trim() ||
    spec.actionKind.tag !== spec.actionKind.tag.trim() ||
    FORBIDDEN_ACTION_TAGS.has(spec.actionKind.tag)
  ) {
    throw new Error(`Operation "${opKey}" declares invalid actionKind.tag "${String(spec.actionKind?.tag)}".`);
  }
  const missing: string[] = [];
  if (!VALID_EFFECTS.has(spec.risk?.effect as string)) missing.push("effect");
  if (!VALID_REVERSIBILITIES.has(spec.risk?.reversibility as string)) missing.push("reversibility");
  if (!VALID_COST_IMPACTS.has(spec.risk?.costImpact as string)) missing.push("costImpact");
  if (typeof spec.risk?.permissionChange !== "boolean") missing.push("permissionChange");
  if (!VALID_DATA_EXPOSURES.has((spec.risk?.dataExposure ?? spec.dataExposure) as string)) missing.push("dataExposure");
  if (spec.autoApprovable && missing.length > 0) {
    throw new Error(`Operation "${opKey}" declares autoApprovable=true with incomplete risk hints (missing: ${missing.join(", ")}).`);
  }
  const baseHints = normalizePolicyHints(spec.risk, spec.dataExposure);
  const policyHints =
    spec.dataExposure !== undefined ? escalatePolicyHints(baseHints, { dataExposure: spec.dataExposure }) : baseHints;
  if (spec.autoApprovable && policyHintsRequireManualApproval(policyHints)) {
    throw new Error(`Operation "${opKey}" declares autoApprovable=true with high-risk policy hints; set autoApprovable=false.`);
  }
  if (dynamicEvaluator !== undefined && dynamicEvaluator.trim().length === 0) {
    throw new Error(`Operation "${opKey}" declares an empty dynamicEvaluator.`);
  }
  const forgeRequiresConfirmation = typeof forgeConfirmation === "string";
  // Fail-closed invariant: upstream x-forge-require-confirmation always disables auto-approval.
  const autoApprovable = !forgeRequiresConfirmation && spec.autoApprovable;
  const clampedByForgeConfirmation = forgeRequiresConfirmation && spec.autoApprovable;
  return {
    tag: spec.actionKind.tag,
    label: spec.actionKind.label,
    operationKey: opKey,
    slice,
    delivery: spec.delivery,
    autoApprovable,
    policyHints,
    forgeRequiresConfirmation,
    ...(forgeRequiresConfirmation && forgeConfirmation.trim().length > 0 ? { forgeConfirmationText: forgeConfirmation } : {}),
    clampedByForgeConfirmation,
    ...(dynamicEvaluator ? { dynamicEvaluator } : {}),
    ...(spec.stateMapping ? { stateMapping: spec.stateMapping } : {}),
  };
}

/** RFC 6749 §3.3 scope-token: printable ASCII excluding SP, `"`, and `\`. */
const OAUTH_SCOPE_TOKEN_RE = /^[\x21\x23-\x5B\x5D-\x7E]+$/;

export function assertValidOAuthScopeToken(raw: unknown, context: string, entryKind = "OAuth scope token"): string {
  if (typeof raw !== "string" || !OAUTH_SCOPE_TOKEN_RE.test(raw)) {
    throw new Error(`${context} declares invalid ${entryKind} (${JSON.stringify(raw)}); expected a single RFC 6749 scope token.`);
  }
  return raw;
}

export function validateSliceOAuthScopeTokens(sliceId: string, sliceSpec: SliceMetadataSpec): void {
  for (const s of sliceSpec.dualScope?.oauthScopes ?? []) {
    assertValidOAuthScopeToken(s, `Slice "${sliceId}" dualScope.oauthScopes`);
  }
  for (const group of sliceSpec.dualScope?.oauthAnyOf ?? []) {
    for (const s of group) {
      if (typeof s === "string" && s.trim().length === 0) continue;
      assertValidOAuthScopeToken(s, `Slice "${sliceId}" dualScope.oauthAnyOf`);
    }
  }
  for (const s of sliceSpec.lifecycle?.baselineOAuthScopes ?? []) {
    assertValidOAuthScopeToken(s, `Slice "${sliceId}" lifecycle.baselineOAuthScopes`);
  }
  for (const s of sliceSpec.lifecycle?.incrementalGrant?.scopes ?? []) {
    assertValidOAuthScopeToken(s, `Slice "${sliceId}" lifecycle.incrementalGrant.scopes`);
  }
}

function extractForgeOAuthScopeLists(
  opKey: string,
  methods: readonly Method[],
  openApiDoc: RawOpenApiDocument,
  transformedOpenApiDoc?: RawOpenApiDocument,
): readonly (readonly string[])[] {
  const lists: Array<readonly string[]> = [];
  const seen = new Set<string>();
  const record = (rawScopes: unknown, label: string): void => {
    if (!Array.isArray(rawScopes)) {
      throw new Error(`Operation "${opKey}" declares non-array x-forge-oauth-scopes on ${label}.`);
    }
    const normalized = [...new Set(rawScopes.map((s) => assertValidOAuthScopeToken(s, `Operation "${opKey}" ${label}`, "x-forge-oauth-scopes entry")))].toSorted();
    if (normalized.length === 0) {
      throw new Error(`Operation "${opKey}" declares empty x-forge-oauth-scopes list on ${label}.`);
    }
    const key = JSON.stringify(normalized);
    if (!seen.has(key)) {
      seen.add(key);
      lists.push(normalized);
    }
  };
  const scanDoc = (doc: RawOpenApiDocument, prefix: string): void => {
    const rawOp = lookupOpenApiOperation(doc, opKey, `Operation "${opKey}"`);
    if (rawOp["x-forge-oauth-scopes"] !== undefined) record(rawOp["x-forge-oauth-scopes"], `${prefix}canonical operation`);
    if (Array.isArray(rawOp["x-forge-aliases"])) {
      for (const [idx, alias] of rawOp["x-forge-aliases"].entries()) {
        if (isPlainRecord(alias) && alias["x-forge-oauth-scopes"] !== undefined) {
          record(alias["x-forge-oauth-scopes"], `${prefix}x-forge-aliases[${idx}]`);
        }
      }
    }
  };
  scanDoc(openApiDoc, "");
  if (transformedOpenApiDoc && transformedOpenApiDoc !== openApiDoc) scanDoc(transformedOpenApiDoc, "transformed ");
  for (const [idx, method] of methods.entries()) {
    const aliasScopes = method.extension("x-forge-oauth-scopes");
    if (aliasScopes !== undefined) record(aliasScopes, `Forge alias #${idx + 1}`);
  }
  return lists;
}

export function validateOperationOAuthScopes(
  opKey: string,
  sliceSpec: SliceMetadataSpec,
  requiredOAuthScopes: readonly string[] | undefined,
  methods: Method | readonly Method[],
  openApiDoc: RawOpenApiDocument,
  transformedOpenApiDoc?: RawOpenApiDocument,
): void {
  if (requiredOAuthScopes !== undefined) {
    if (requiredOAuthScopes.length === 0) {
      throw new Error(`Operation "${opKey}" requiredOAuthScopes must be non-empty.`);
    }
    for (const s of requiredOAuthScopes) assertValidOAuthScopeToken(s, `Operation "${opKey}" requiredOAuthScopes`);
  }

  const oauthAnyOf = sliceSpec.dualScope?.oauthAnyOf;
  const dualScopeOAuthScopes = sliceSpec.dualScope?.oauthScopes;
  const baselineScopes: readonly string[] = sliceSpec.lifecycle?.baselineOAuthScopes ?? dualScopeOAuthScopes ?? [];
  const grantableScopes = new Set<string>([
    ...baselineScopes,
    ...(dualScopeOAuthScopes ?? []),
    ...(sliceSpec.lifecycle?.incrementalGrant?.scopes ?? []),
    ...(oauthAnyOf?.flat() ?? []),
  ]);

  if (requiredOAuthScopes !== undefined) {
    for (const reqScope of requiredOAuthScopes) {
      if (!grantableScopes.has(reqScope)) {
        throw new Error(`Operation "${opKey}" requiredOAuthScopes ["${reqScope}"] is outside slice "${sliceSpec.id}" configured OAuth grants.`);
      }
    }
    const lifecycleObtainable = sliceSpec.lifecycle
      ? new Set<string>([...sliceSpec.lifecycle.baselineOAuthScopes, ...(sliceSpec.lifecycle.incrementalGrant?.scopes ?? [])])
      : undefined;
    if (lifecycleObtainable) {
      const unobtainable = requiredOAuthScopes.filter((s) => !lifecycleObtainable.has(s));
      if (unobtainable.length > 0) {
        throw new Error(`Operation "${opKey}" requiredOAuthScopes [${unobtainable.join(", ")}] cannot be obtained together via slice "${sliceSpec.id}" lifecycle baseline + incrementalGrant scopes.`);
      }
    }
    if (oauthAnyOf && oauthAnyOf.length > 0) {
      const matchingGroups = oauthAnyOf.filter((group) => requiredOAuthScopes.every((req) => group.includes(req)));
      if (matchingGroups.length === 0) {
        throw new Error(`Operation "${opKey}" requiredOAuthScopes [${requiredOAuthScopes.join(", ")}] are not jointly supplied by any single slice "${sliceSpec.id}" oauthAnyOf grant set.`);
      }
      if (lifecycleObtainable && !matchingGroups.some((g) => g.every((s) => lifecycleObtainable.has(s)))) {
        throw new Error(`Operation "${opKey}" requiredOAuthScopes cannot be obtained together via slice "${sliceSpec.id}" lifecycle baseline + incrementalGrant scopes.`);
      }
    }
  }

  const grantSets: Array<{ readonly label: string; readonly scopes: readonly string[] }> = [];
  if (baselineScopes.length > 0) grantSets.push({ label: `baseline OAuth scopes [${baselineScopes.join(", ")}]`, scopes: baselineScopes });
  if (oauthAnyOf && oauthAnyOf.length > 0) {
    for (const g of oauthAnyOf) grantSets.push({ label: `oauthAnyOf group [${g.join(", ")}]`, scopes: g });
  } else if (dualScopeOAuthScopes && dualScopeOAuthScopes.length > 0) {
    grantSets.push({ label: `dualScope oauthScopes [${dualScopeOAuthScopes.join(", ")}]`, scopes: dualScopeOAuthScopes });
  }

  const specLists = extractForgeOAuthScopeLists(opKey, Array.isArray(methods) ? methods : [methods], openApiDoc, transformedOpenApiDoc);
  if (specLists.length === 0) {
    const activeDoc = transformedOpenApiDoc ?? openApiDoc;
    const rawOp = lookupOpenApiOperation(activeDoc, opKey, `Operation "${opKey}"`);
    const security = rawOp["security"] !== undefined ? rawOp["security"] : (activeDoc as Record<string, unknown>)["security"];
    if (!Array.isArray(security) || security.length === 0) return;
    const schemes = isPlainRecord(activeDoc.components) && isPlainRecord(activeDoc.components["securitySchemes"]) ? activeDoc.components["securitySchemes"] : undefined;
    const oauthAlts: string[][] = [];
    for (const req of security) {
      if (!isPlainRecord(req)) continue;
      const altScopes: string[] = [];
      for (const [name, rawScopes] of Object.entries(req)) {
        const scheme = schemes && isPlainRecord(schemes[name]) ? schemes[name] : undefined;
        const isOAuth = scheme?.["type"] === "oauth2" || scheme?.["type"] === "openIdConnect";
        if (Array.isArray(rawScopes) && (isOAuth || rawScopes.length > 0)) {
          for (const s of rawScopes) altScopes.push(assertValidOAuthScopeToken(s, `Operation "${opKey}" OpenAPI security "${name}"`));
        }
      }
      if (altScopes.length > 0) oauthAlts.push(altScopes);
    }
    if (oauthAlts.length === 0) return;
    const targets = grantSets.length > 0 ? grantSets : [{ label: "configured scopes", scopes: [] as readonly string[] }];
    for (const grantSet of targets) {
      const effective = new Set(requiredOAuthScopes ? [...grantSet.scopes, ...requiredOAuthScopes] : grantSet.scopes);
      if (!oauthAlts.some((alt) => alt.every((s) => effective.has(s)))) {
        throw new Error(`Operation "${opKey}" OpenAPI security requires OAuth scopes [${oauthAlts.map((a) => a.join(" & ")).join(" | ")}] not satisfied by slice "${sliceSpec.id}" ${grantSet.label}.`);
      }
    }
    return;
  }

  for (const specScopes of specLists) {
    if (grantSets.length === 0) {
      if (!requiredOAuthScopes?.some((s) => specScopes.includes(s))) {
        throw new Error(`Operation "${opKey}" requires one of [${specScopes.join(", ")}] (OpenAPI x-forge-oauth-scopes) not covered by slice "${sliceSpec.id}".`);
      }
      continue;
    }
    for (const grantSet of grantSets) {
      const effective = requiredOAuthScopes ? [...grantSet.scopes, ...requiredOAuthScopes] : grantSet.scopes;
      if (!effective.some((s) => specScopes.includes(s))) {
        throw new Error(
          requiredOAuthScopes
            ? `Operation "${opKey}" requiredOAuthScopes [${requiredOAuthScopes.join(", ")}] with slice "${sliceSpec.id}" ${grantSet.label} do not satisfy OpenAPI x-forge-oauth-scopes [${specScopes.join(", ")}].`
            : `Operation "${opKey}" cannot be satisfied by slice "${sliceSpec.id}" ${grantSet.label}; OpenAPI x-forge-oauth-scopes requires one of [${specScopes.join(", ")}].`,
        );
      }
    }
  }
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

function isValidHttpStatus(status: number): boolean {
  return Number.isInteger(status) && status >= 100 && status <= 599;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * Validates multipart/raw-bytes `blobTransport` policy against OpenAPI request
 * and 2xx response media types, semantic codecs, byte caps, and preview limits.
 */
export function validateBlobTransport(
  opKey: string,
  spec: GatekeeperBlobTransportSpec | undefined,
  semantics: GatekeeperOperationExtension["semantics"],
  requestMediaTypes: readonly string[],
  responseMediaTypes: readonly string[],
): void {
  const normalizedRequestTypes = requestMediaTypes.map(normalizeOpenApiMediaType);
  const normalizedResponseTypes = responseMediaTypes.map(normalizeOpenApiMediaType);
  const responseCodecs = semantics.responseCodecs ?? [];
  const requiresUploadBlob =
    semantics.requestCodec !== undefined
      ? semantics.requestCodec === "multipart" || semantics.requestCodec === "octet-stream"
      : normalizedRequestTypes.includes("multipart/form-data") ||
        normalizedRequestTypes.includes("application/octet-stream");
  const requiresDownloadBlob =
    normalizedResponseTypes.includes("multipart/form-data") ||
    normalizedResponseTypes.includes("application/octet-stream") ||
    responseCodecs.includes("multipart") ||
    responseCodecs.includes("octet-stream");
  if (requiresUploadBlob && requiresDownloadBlob) {
    throw new Error(
      `Operation "${opKey}" uses multipart/binary transport on both request and response, which cannot be validated by a single blobTransport direction.`,
    );
  }
  const requiredDirection: "upload" | "download" | undefined = requiresUploadBlob
    ? "upload"
    : requiresDownloadBlob
      ? "download"
      : undefined;
  if (requiredDirection && !spec) {
    throw new Error(
      `Operation "${opKey}" uses multipart/binary ${requiredDirection === "upload" ? "request" : "response"} transport and must declare blobTransport with direction="${requiredDirection}" in x-gatekeeper.`,
    );
  }
  if (!spec) return;
  if (!requiredDirection) {
    throw new Error(
      `Operation "${opKey}" declares blobTransport but neither its OpenAPI ${spec.direction === "upload" ? "request" : "response"} media types nor semantics use multipart/binary transport.`,
    );
  }
  if (spec.direction !== requiredDirection) {
    throw new Error(
      `Operation "${opKey}" declares blobTransport.direction="${spec.direction}" but requires direction="${requiredDirection}" for its multipart/binary ${requiredDirection === "upload" ? "request" : "response"}.`,
    );
  }
  if (spec.mediaTypes.length === 0 || spec.mediaTypes.some((m) => !m.trim())) {
    throw new Error(`Operation "${opKey}" blobTransport.mediaTypes must contain non-empty strings.`);
  }
  const allowedMediaTypes = new Set(spec.mediaTypes.map(normalizeOpenApiMediaType));
  const requiredMediaTypes = [
    ...new Set(
      spec.direction === "upload"
        ? semantics.requestCodec === "multipart"
          ? ["multipart/form-data"]
          : semantics.requestCodec === "octet-stream"
            ? ["application/octet-stream"]
            : normalizedRequestTypes
        : [
            ...(responseCodecs.includes("multipart") ? ["multipart/form-data"] : []),
            ...(responseCodecs.includes("octet-stream") ? ["application/octet-stream"] : []),
            ...normalizedResponseTypes,
          ],
    ),
  ];
  for (const requiredMediaType of requiredMediaTypes) {
    if (!allowedMediaTypes.has(requiredMediaType)) {
      throw new Error(
        `Operation "${opKey}" blobTransport.mediaTypes must include "${requiredMediaType}" for its ${spec.direction} transport.`,
      );
    }
  }
  if (!isPositiveInteger(spec.maxBytes)) {
    throw new Error(`Operation "${opKey}" blobTransport.maxBytes must be a positive integer (got ${spec.maxBytes}).`);
  }
  if (!isPositiveInteger(spec.timeoutMs)) {
    throw new Error(`Operation "${opKey}" blobTransport.timeoutMs must be a positive integer (got ${spec.timeoutMs}).`);
  }
  if (spec.direction === "upload") {
    if (!spec.upload) {
      throw new Error(`Operation "${opKey}" blobTransport.direction="upload" requires upload spec.`);
    }
    if (spec.download !== undefined) {
      throw new Error(`Operation "${opKey}" blobTransport.direction="upload" must not declare download spec.`);
    }
    const u = spec.upload;
    if (!u.metadataPartName.trim() || !u.metadataFilename.trim()) {
      throw new Error(`Operation "${opKey}" blobTransport.upload must declare non-empty metadataPartName and metadataFilename.`);
    }
    if (!u.reservedPartNames.includes(u.metadataPartName)) {
      throw new Error(`Operation "${opKey}" blobTransport.upload.reservedPartNames must include metadataPartName "${u.metadataPartName}".`);
    }
    if (!isPositiveInteger(u.maxParts)) {
      throw new Error(`Operation "${opKey}" blobTransport.upload.maxParts must be a positive integer (got ${u.maxParts}).`);
    }
    if (!isPositiveInteger(u.maxStoredTotalBytes) || u.maxStoredTotalBytes < spec.maxBytes) {
      throw new Error(
        `Operation "${opKey}" blobTransport.upload.maxStoredTotalBytes must be a positive integer >= maxBytes (${spec.maxBytes}).`,
      );
    }
    if (!isPositiveInteger(u.fileSweepGraceMs)) {
      throw new Error(`Operation "${opKey}" blobTransport.upload.fileSweepGraceMs must be a positive integer.`);
    }
    if (
      !isNonNegativeInteger(u.maxPartPreviewBytes) ||
      !isNonNegativeInteger(u.maxTotalPreviewBytes) ||
      u.maxPartPreviewBytes > u.maxTotalPreviewBytes
    ) {
      throw new Error(
        `Operation "${opKey}" blobTransport.upload preview limits must be non-negative integers with maxPartPreviewBytes <= maxTotalPreviewBytes.`,
      );
    }
    if (!isPositiveInteger(u.maxDescriptionBytes)) {
      throw new Error(`Operation "${opKey}" blobTransport.upload.maxDescriptionBytes must be a positive integer.`);
    }
    return;
  }
  if (!spec.download) {
    throw new Error(`Operation "${opKey}" blobTransport.direction="download" requires download spec.`);
  }
  if (spec.upload !== undefined) {
    throw new Error(`Operation "${opKey}" blobTransport.direction="download" must not declare upload spec.`);
  }
  if (spec.download.binaryMediaTypes.length === 0 || spec.download.binaryMediaTypes.some((m) => !m.trim())) {
    throw new Error(`Operation "${opKey}" blobTransport.download.binaryMediaTypes must contain non-empty strings.`);
  }
  if (spec.download.binaryExtensions.some((ext) => !ext.startsWith("."))) {
    throw new Error(`Operation "${opKey}" blobTransport.download.binaryExtensions entries must start with "." (e.g. ".wasm").`);
  }
}

/**
 * Validates fail-closed semantic invariants on a write/dynamic operation's
 * declarative `executionOutcome` policy.
 */
export function validateExecutionOutcome(
  opKey: string,
  access: GatekeeperOperationExtension["semantics"]["access"],
  spec: GatekeeperExecutionOutcomeSpec | undefined,
): void {
  if ((access === "write" || access === "dynamic") && !spec) {
    throw new Error(
      `Write/dynamic operation "${opKey}" must declare executionOutcome in x-gatekeeper.`,
    );
  }
  if (!spec) return;

  const retryableSet = new Set<number>();
  for (const status of spec.retryableHttpStatuses) {
    if (!isValidHttpStatus(status)) {
      throw new Error(
        `Operation "${opKey}" executionOutcome.retryableHttpStatuses contains invalid HTTP status ${status}.`,
      );
    }
    if (status >= 200 && status <= 299) {
      throw new Error(
        `Operation "${opKey}" executionOutcome.retryableHttpStatuses cannot include 2xx status ${status}; incomplete 2xx responses must remain outcome-unknown.`,
      );
    }
    retryableSet.add(status);
  }

  for (const status of spec.outcomeUnknownHttpStatuses) {
    if (!isValidHttpStatus(status)) {
      throw new Error(
        `Operation "${opKey}" executionOutcome.outcomeUnknownHttpStatuses contains invalid HTTP status ${status}.`,
      );
    }
    if (retryableSet.has(status)) {
      throw new Error(
        `Operation "${opKey}" executionOutcome status ${status} cannot appear in both retryableHttpStatuses and outcomeUnknownHttpStatuses.`,
      );
    }
  }

  for (const status of spec.preDispatchRetryableStatuses) {
    if (!isValidHttpStatus(status)) {
      throw new Error(
        `Operation "${opKey}" executionOutcome.preDispatchRetryableStatuses contains invalid HTTP status ${status}.`,
      );
    }
  }

  if (!spec.retry5xx) {
    const forbidden5xx = spec.retryableHttpStatuses.filter((status) => status >= 500 && status <= 599);
    if (forbidden5xx.length > 0) {
      throw new Error(
        `Operation "${opKey}" executionOutcome.retryableHttpStatuses cannot include 5xx status(es) [${forbidden5xx.join(", ")}] when retry5xx=false.`,
      );
    }
  }

  if (spec.idempotent !== true) {
    if (spec.retry5xx) {
      throw new Error(
        `Operation "${opKey}" executionOutcome cannot set retry5xx=true unless idempotent=true.`,
      );
    }
    if (!spec.unknownOnPostDispatchTransportError) {
      throw new Error(
        `Operation "${opKey}" executionOutcome cannot set unknownOnPostDispatchTransportError=false unless idempotent=true.`,
      );
    }
    if (retryableSet.has(408)) {
      throw new Error(
        `Operation "${opKey}" executionOutcome cannot include 408 in retryableHttpStatuses unless idempotent=true.`,
      );
    }
    const forbidden3xx = spec.retryableHttpStatuses.filter((s) => s >= 300 && s <= 399);
    if (forbidden3xx.length > 0) {
      throw new Error(
        `Operation "${opKey}" executionOutcome.retryableHttpStatuses cannot include 3xx status(es) [${forbidden3xx.join(", ")}] unless idempotent=true.`,
      );
    }
  }

  if (spec.claimBeforeApply) {
    if (!spec.unknownOnPostDispatchTransportError) {
      throw new Error(
        `Operation "${opKey}" with claimBeforeApply=true must set unknownOnPostDispatchTransportError=true (fail-closed).`,
      );
    }
    if (spec.retry5xx) {
      throw new Error(
        `Operation "${opKey}" with claimBeforeApply=true must set retry5xx=false (fail-closed).`,
      );
    }
    if (!spec.outcomeUnknownHttpStatuses.includes(408)) {
      throw new Error(
        `Operation "${opKey}" with claimBeforeApply=true must include 408 in outcomeUnknownHttpStatuses (fail-closed).`,
      );
    }
  } else if (
    spec.unknownOnPostDispatchTransportError ||
    spec.outcomeUnknownHttpStatuses.length > 0 ||
    !spec.retry5xx
  ) {
    throw new Error(
      `Operation "${opKey}" executionOutcome can report ActionOutcomeUnknownError and must set claimBeforeApply=true.`,
    );
  }

  if (spec.timeoutMs !== undefined && !isPositiveInteger(spec.timeoutMs)) {
    throw new Error(
      `Operation "${opKey}" executionOutcome.timeoutMs must be a positive integer when provided (got ${String(spec.timeoutMs)}).`,
    );
  }
}

/** Validates semantic constraints on an operation's declarative `responseShape` spec. */
export function validateOperationResponseShape(
  opKey: string,
  spec: GatekeeperResponseShapeSpec,
  responseCodecs?: readonly PayloadCodecKind[],
  blobTransport?: GatekeeperBlobTransportSpec,
): void {
  const bodyKind = spec.bodyKind ?? "envelope";
  if (blobTransport?.direction === "download" && bodyKind !== "raw") {
    throw new Error(
      `Operation "${opKey}" declares blobTransport.direction="download" and responseShape.bodyKind="${bodyKind}"; blob downloads must use responseShape.bodyKind="raw" or omit responseShape.`,
    );
  }
  if (bodyKind === "raw" && spec.allowEmptyBody === true) {
    throw new Error(
      `Operation "${opKey}" responseShape.allowEmptyBody cannot be combined with bodyKind="raw".`,
    );
  }
  if (responseCodecs !== undefined) {
    if (bodyKind === "envelope" && (responseCodecs.length !== 1 || responseCodecs[0] !== "json")) {
      throw new Error(`Operation "${opKey}" responseShape.bodyKind="envelope" requires responseCodecs ["json"] (got [${responseCodecs.join(", ")}]).`);
    }
    if (bodyKind === "raw" && responseCodecs.every((c) => c === "none")) {
      throw new Error(`Operation "${opKey}" responseShape.bodyKind="raw" cannot use responseCodecs ["none"]; use bodyKind="no-body".`);
    }
  }
  if ((bodyKind === "raw" || bodyKind === "no-body") && (spec.resultShape !== undefined || spec.resultPresence !== undefined)) {
    throw new Error(`Operation "${opKey}" responseShape.resultShape/resultPresence cannot be combined with bodyKind="${bodyKind}".`);
  }
  if (spec.resultPresence === "null-or-absent" && spec.resultShape !== undefined) {
    throw new Error(
      `Operation "${opKey}" responseShape.resultShape cannot be combined with resultPresence="null-or-absent".`,
    );
  }
  if (spec.resultShape?.kind === "object") {
    for (const field of spec.resultShape.requiredFields ?? []) {
      if (!field.trim()) throw new Error(`Operation "${opKey}" responseShape.resultShape.requiredFields must contain non-empty strings.`);
    }
    for (const field of Object.keys(spec.resultShape.fieldTypes ?? {})) {
      if (!field.trim()) throw new Error(`Operation "${opKey}" responseShape.resultShape.fieldTypes contains an empty field name.`);
    }
    for (const [field, pattern] of Object.entries(spec.resultShape.fieldPatterns ?? {})) {
      if (!field.trim()) throw new Error(`Operation "${opKey}" responseShape.resultShape.fieldPatterns contains an empty field name.`);
      try {
        const compiled = new RegExp(pattern);
        void compiled;
      } catch (err) {
        throw new Error(
          `Operation "${opKey}" responseShape.resultShape.fieldPatterns["${field}"] has invalid regex "${pattern}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    }
  }
}
