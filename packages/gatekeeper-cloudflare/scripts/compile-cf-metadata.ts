import { WRITE_ONLY_SECRET_DEFAULTS } from "@gadgets/gatekeeper-kit/policy";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  INSTALLED_FORGE_VERSION,
  compileWithForge,
  renderCompiledCatalogModule,
  resolveOpenApiJsonPointerValue,
  scaffoldPolicyBlanks,
  type RawOpenApiDocument,
} from "@gadgets/gatekeeper-kit/policy-compiler";
import { POLICY_TODO, type GatekeeperOverlayDocument } from "@gadgets/gatekeeper-kit/policy";

/** Known upstream Cloudflare OpenAPI duplicate-method collisions skipped before `@cloudflare/forge` parse. */
const CLOUDFLARE_OPENAPI_COLLISIONS: ReadonlyArray<readonly [string, string]> = [
  ["/accounts/{account_id}/cloudflare-one/v2/requests/{project_type}", "get"],
  ["/accounts/{account_id}/gateway/configuration", "put"],
  ["/accounts/{account_id}/realtime/kit/{app_id}/webhooks/{webhook_id}", "delete"],
  ["/accounts/{account_id}/stream/webhook", "get"],
  ["/accounts/{account_id}/stream/webhook", "put"],
];

/**
 * Cloudflare OpenAPI `x-fern-audiences` allowlist: only public/SDK operations
 * may be targeted by Cloudflare Gatekeeper policy or scaffolding.
 */
export const CLOUDFLARE_ALLOWED_FERN_AUDIENCES = ["sdk"] as const;

const ACCOUNT_OR_ZONE_SCOPE_RE =
  /(?:^|\/)\{(?:account_or_zone)\}\/\{(?:account_or_zone_id)\}(?:\/|$)/;

const CLOUDFLARE_HTTP_VERBS = new Set([
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveLocalParameter(
  openApiDoc: RawOpenApiDocument,
  parameter: unknown,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(parameter)) return undefined;
  if (typeof parameter["$ref"] === "string") {
    const resolved = resolveOpenApiJsonPointerValue(openApiDoc, parameter["$ref"]);
    return isPlainRecord(resolved) ? resolved : undefined;
  }
  return parameter;
}

function repairAccountOrZoneParameters(
  openApiDoc: RawOpenApiDocument,
  owner: Record<string, unknown>,
): void {
  const params = owner["parameters"];
  if (!Array.isArray(params)) return;
  const resolved = params.map((param) => resolveLocalParameter(openApiDoc, param));
  const hasScopeParam = resolved.some(
    (param) => param?.["in"] === "path" && param?.["name"] === "account_or_zone",
  );
  if (!hasScopeParam) return;
  const hasScopeIdParam = resolved.some(
    (param) => param?.["in"] === "path" && param?.["name"] === "account_or_zone_id",
  );
  if (hasScopeIdParam) return;
  const accountIdIndex = resolved.findIndex(
    (param) => param?.["in"] === "path" && param?.["name"] === "account_id",
  );
  if (accountIdIndex < 0) return;
  const targetParam = resolved[accountIdIndex];
  if (!targetParam) return;
  const clonedParams = [...params];
  clonedParams[accountIdIndex] = { ...targetParam, name: "account_or_zone_id" };
  owner["parameters"] = clonedParams;
}

/**
 * Returns `true` when an OpenAPI path uses Cloudflare's combined
 * `/{account_or_zone}/{account_or_zone_id}` adjacent path parameters (as used
 * by DNS, WAF, Rulesets, and similar dual-scoped endpoints).
 */
export function hasAccountOrZoneScope(path: string): boolean {
  return ACCOUNT_OR_ZONE_SCOPE_RE.test(path);
}

/**
 * Clones a Cloudflare OpenAPI 3.x document and repairs dual-scoped
 * `/{account_or_zone}/{account_or_zone_id}` routes without mutating the input:
 * synthesizes missing `operationId`s and repairs paired `account_id` path
 * parameters while preserving upstream `x-forge-hidden` markers so hidden
 * operations still require explicit `quirks.allowHidden: true` opt-in.
 */
export function repairCloudflareAccountOrZoneRoutes(
  openApiDoc: RawOpenApiDocument,
): RawOpenApiDocument {
  const srcPaths = openApiDoc.paths;
  if (!srcPaths || typeof srcPaths !== "object") {
    return openApiDoc;
  }
  let changed = false;
  const clonedPaths: Record<string, Record<string, unknown>> = {};
  for (const [pathKey, rawPathItem] of Object.entries(srcPaths)) {
    if (!isPlainRecord(rawPathItem)) continue;
    if (!hasAccountOrZoneScope(pathKey)) {
      clonedPaths[pathKey] = rawPathItem;
      continue;
    }
    changed = true;
    const clonedItem: Record<string, unknown> = { ...rawPathItem };
    repairAccountOrZoneParameters(openApiDoc, clonedItem);
    for (const [verb, op] of Object.entries(rawPathItem)) {
      const verbLower = verb.toLowerCase();
      if (!CLOUDFLARE_HTTP_VERBS.has(verbLower) || !isPlainRecord(op)) continue;
      const clonedOp: Record<string, unknown> = { ...op };
      const group = clonedOp["x-forge-group-name"];
      const hasCommandGroup =
        typeof group === "string"
          ? group.trim().length > 0
          : Array.isArray(group) &&
            group.some((entry) => typeof entry === "string" && entry.trim().length > 0);
      const responses = isPlainRecord(clonedOp["responses"]) ? clonedOp["responses"] : {};
      const hasSuccessResponse = Object.keys(responses).some((code) =>
        /^2(?:\d\d|XX)$/i.test(code),
      );
      const generatesCommand =
        hasCommandGroup &&
        hasSuccessResponse &&
        clonedOp["x-forge-ignore"] !== true &&
        clonedOp["availability"] !== "deprecated";
      if (generatesCommand) {
        if (typeof clonedOp["operationId"] !== "string" || clonedOp["operationId"].length === 0) {
          clonedOp["operationId"] = `${verbLower}:${pathKey}`;
        }
      }
      repairAccountOrZoneParameters(openApiDoc, clonedOp);
      clonedItem[verb] = clonedOp;
    }
    clonedPaths[pathKey] = clonedItem;
  }
  return changed ? { ...openApiDoc, paths: clonedPaths } : openApiDoc;
}

export const PINNED_OPENAPI_COMMIT = "53f3f8467d4b2ee87fd90479a478735f4d287459";
export const PINNED_OPENAPI_URL = `https://raw.githubusercontent.com/cloudflare/api-schemas/${PINNED_OPENAPI_COMMIT}/openapi.json`;
export const PINNED_OPENAPI_SHA256 =
  "016897ec570c50ceca9368032d581f16aa2284ecf43b0ea1bd6aa598ff3232cc";
const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const KIT_DIR = resolve(PKG_DIR, "../gatekeeper-kit");
const POLICY_CONFIG_PATH = resolve(PKG_DIR, "policy.config.ts");
const OUTPUT_PATH = resolve(PKG_DIR, "src/metadata/generated/cf-catalog.ts");
const COMPILER_SOURCE_FILES_FIXED = [
  resolve(KIT_DIR, "src/endpoint.ts"),
  resolve(KIT_DIR, "src/policy.ts"),
  resolve(KIT_DIR, "src/policy-l1.ts"),
  resolve(KIT_DIR, "src/resource-lifecycle.ts"),
  resolve(PKG_DIR, "scripts/compile-cf-metadata.ts"),
] as const;

/**
 * Computes a deterministic SHA-256 digest over all compiler, schema, and codegen
 * source files so CI detects compiler-only catalog drift without network access.
 */
export function computeCompilerSourcesSha256(): string {
  const forgeDir = resolve(KIT_DIR, "forge");
  const forgeFiles = readdirSync(forgeDir)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .toSorted()
    .map((name) => resolve(forgeDir, name));
  if (forgeFiles.length === 0) {
    throw new Error(`No compiler sources found in ${forgeDir}`);
  }
  const hasher = createHash("sha256");
  for (const absPath of [...forgeFiles, ...COMPILER_SOURCE_FILES_FIXED]) {
    const relPath = relative(resolve(PKG_DIR, ".."), absPath).replaceAll("\\", "/");
    hasher.update(`${relPath}\0`);
    hasher.update(normalizeLineEndings(readFileSync(absPath, "utf8")));
    hasher.update("\0");
  }
  return hasher.digest("hex");
}

/**
 * Loads the typed `policy.config.ts` module and hashes its normalized source
 * for provenance/drift checks.
 */
export async function loadPolicyConfig(configPath = POLICY_CONFIG_PATH): Promise<{
  readonly overlayDoc: GatekeeperOverlayDocument;
  readonly overlaySha256: string;
}> {
  const policyRaw = normalizeLineEndings(readFileSync(configPath, "utf8"));
  const overlaySha256 = sha256Hex(policyRaw);
  const mod = (await import(pathToFileURL(configPath).href)) as Record<string, unknown>;
  const unexpectedExports = Object.keys(mod).filter((key) => key !== "default");
  if (unexpectedExports.length > 0) {
    throw new Error(
      `policy.config.ts may only export default (defineGatekeeperPolicy(...)); unexpected exports: ${unexpectedExports.join(", ")}`,
    );
  }
  const overlayDoc = mod["default"];
  if (!overlayDoc || typeof overlayDoc !== "object" || Array.isArray(overlayDoc)) {
    throw new Error("policy.config.ts default export must be a GatekeeperOverlayDocument object.");
  }
  return {
    overlayDoc: overlayDoc as GatekeeperOverlayDocument,
    overlaySha256,
  };
}

function renderScaffoldEntry(key: string, policy: Record<string, unknown>): string {
  const json = JSON.stringify(policy, null, 2).replaceAll(JSON.stringify(POLICY_TODO), "POLICY_TODO");
  return `  ${JSON.stringify(key)}: ${json.replace(/\n/g, "\n  ")},`;
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

export function isHttpOpenApiUrl(openApiSource: string): boolean {
  return /^https?:\/\//i.test(openApiSource.trim());
}

export function isUrlLikeOpenApiSource(openApiSource: string): boolean {
  const trimmed = openApiSource.trim();
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (trimmed.startsWith("//")) return true;
  if (/^[a-z]:[\\/]/i.test(trimmed)) return false;
  return /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
}

export function resolveOpenApiSource(
  // Named reads, so `scripts/env-passthrough.test.ts` can see both variables.
  env: Readonly<Record<string, string | undefined>> = {
    CF_OPENAPI_PATH: process.env.CF_OPENAPI_PATH,
    CF_OPENAPI_SPEC: process.env.CF_OPENAPI_SPEC,
  },
): string {
  const localPath = env["CF_OPENAPI_PATH"]?.trim();
  if (localPath) return localPath;
  const specUrl = env["CF_OPENAPI_SPEC"]?.trim();
  if (specUrl) return specUrl;
  return PINNED_OPENAPI_URL;
}

export function formatOpenApiSourceForError(openApiSource: string): string {
  const trimmed = openApiSource.trim();
  if (trimmed === PINNED_OPENAPI_URL) return PINNED_OPENAPI_URL;
  if (isUrlLikeOpenApiSource(trimmed)) return "configured OpenAPI URL";
  if (/[?#]/.test(trimmed)) return "configured OpenAPI source";
  return trimmed || "configured OpenAPI source";
}

export function resolveProvenanceOpenApiUrl(actualSha256: string): string | undefined {
  return actualSha256 === PINNED_OPENAPI_SHA256 ? PINNED_OPENAPI_URL : undefined;
}

export async function loadOpenApiRaw(openApiSource: string): Promise<Buffer> {
  const normalizedSource = openApiSource.trim();
  if (isHttpOpenApiUrl(normalizedSource)) {
    let res: Response;
    try {
      res = await fetch(normalizedSource);
    } catch {
      // oxlint-disable-next-line eslint/preserve-caught-error -- omit raw fetch error that may include credentials in openApiSource URL
      throw new Error(
        `Failed to download OpenAPI spec from ${formatOpenApiSourceForError(normalizedSource)}: network or URL error`,
      );
    }
    if (!res.ok) {
      throw new Error(
        `Failed to download OpenAPI spec from ${formatOpenApiSourceForError(normalizedSource)}: HTTP ${res.status}`,
      );
    }
    try {
      return Buffer.from(await res.arrayBuffer());
    } catch {
      // oxlint-disable-next-line eslint/preserve-caught-error -- omit raw stream error that may include credentials in openApiSource URL
      throw new Error(
        `Failed to download OpenAPI spec from ${formatOpenApiSourceForError(normalizedSource)}: response read error`,
      );
    }
  }
  if (isUrlLikeOpenApiSource(normalizedSource)) {
    throw new Error(
      `Failed to load OpenAPI spec from ${formatOpenApiSourceForError(normalizedSource)}: unsupported URL scheme`,
    );
  }
  try {
    return readFileSync(normalizedSource);
  } catch (err) {
    const code =
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : undefined;
    // oxlint-disable-next-line eslint/preserve-caught-error -- omit raw fs error message that echoes raw openApiSource input
    throw new Error(
      `Failed to read OpenAPI spec from ${formatOpenApiSourceForError(normalizedSource)}${code ? ` (${code})` : ""}`,
    );
  }
}

/**
 * Compiles the metadata catalog from a parsed OpenAPI document, redacting
 * compiler diagnostics when the OpenAPI document came from a remote HTTP(S) URL
 * so untrusted response body values cannot leak into stderr/logs.
 */
export function compileMetadataFromDocument(options: {
  openApiDoc: Record<string, unknown>;
  overlayDoc: GatekeeperOverlayDocument;
  openApiSource: string;
  forgePackageVersion?: string;
  openApiUrl?: string;
  openApiSha256: string;
  overlaySha256: string;
  compilerSha256?: string;
}): {
  catalog: ReturnType<typeof compileWithForge>;
  source: string;
} {
  const isRemoteOpenApiSource = isHttpOpenApiUrl(options.openApiSource);
  try {
    const repairedDoc = repairCloudflareAccountOrZoneRoutes(options.openApiDoc);
    const catalog = compileWithForge(repairedDoc, options.overlayDoc, {
      forgePackageVersion: options.forgePackageVersion ?? INSTALLED_FORGE_VERSION,
      openApiCollisions: CLOUDFLARE_OPENAPI_COLLISIONS,
      allowedFernAudiences: CLOUDFLARE_ALLOWED_FERN_AUDIENCES,
      ...(options.openApiUrl ? { openApiUrl: options.openApiUrl } : {}),
      openApiSha256: options.openApiSha256,
      overlaySha256: options.overlaySha256,
      ...(options.compilerSha256 ? { compilerSha256: options.compilerSha256 } : {}),
    });
    const source = renderCompiledCatalogModule(catalog, {
      regenerateCommand: "pnpm --filter @gadgets/cloudflare-gatekeeper run compile:metadata",
      schemaImportPath: "@gadgets/gatekeeper-kit/policy",
      slicesExportName: "CF_SLICES",
      operationsExportName: "CF_OPERATIONS",
      actionsExportName: "CF_ACTIONS",
      platformOperationsExportName: "CF_PLATFORM_OPERATIONS",
    });
    for (let i = 0; i < source.length; i++) {
      const code = source.charCodeAt(i);
      if (code > 0xff) {
        throw new Error(
          `Generated metadata catalog contains non-Latin1 code point U+${code.toString(16)} at offset ${i}.`,
        );
      }
    }
    return { catalog, source };
  } catch (err) {
    if (isRemoteOpenApiSource) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- omit compiler error details that may echo untrusted response body values from downloaded OpenAPI spec
      throw new Error(
        `Failed to compile metadata from ${formatOpenApiSourceForError(options.openApiSource)} (sha256=${options.openApiSha256.slice(0, 12)}): compiler rejected the downloaded OpenAPI document; save the document locally and rerun against the local file path to inspect diagnostics`,
      );
    }
    throw err;
  }
}

/**
 * Scaffolds fail-closed `POLICY_TODO` operation entries from a parsed OpenAPI
 * document, redacting compiler diagnostics when the OpenAPI document came from
 * a remote HTTP(S) URL so untrusted response body values cannot leak.
 */
export function scaffoldPolicyBlanksFromDocument(options: {
  openApiDoc: Record<string, unknown>;
  targetOperations: readonly string[];
  overlayDoc: GatekeeperOverlayDocument;
  openApiSource: string;
  openApiSha256: string;
}): ReturnType<typeof scaffoldPolicyBlanks> {
  const isRemoteOpenApiSource = isHttpOpenApiUrl(options.openApiSource);
  const isUnpinnedRemoteSource =
    isRemoteOpenApiSource && options.openApiSha256 !== PINNED_OPENAPI_SHA256;
  try {
    const repairedDoc = repairCloudflareAccountOrZoneRoutes(options.openApiDoc);
    const blanks = scaffoldPolicyBlanks(repairedDoc, options.targetOperations, options.overlayDoc, {
      openApiCollisions: CLOUDFLARE_OPENAPI_COLLISIONS,
      allowedFernAudiences: CLOUDFLARE_ALLOWED_FERN_AUDIENCES,
    });
    if (!isUnpinnedRemoteSource) return blanks;
    return blanks.map((blank) => {
      const actionKind = blank.policy["actionKind"];
      const sanitizedPolicy: Record<string, unknown> = {
        ...blank.policy,
        methodName: POLICY_TODO,
        ...(actionKind && typeof actionKind === "object" && !Array.isArray(actionKind)
          ? {
              actionKind: {
                ...(actionKind as Record<string, unknown>),
                label: POLICY_TODO,
              },
            }
          : {}),
        // Field names come from the untrusted document; keep only the need for a spec.
        ...(blank.policy["writeOnlyRedaction"]
          ? { writeOnlyRedaction: { ...WRITE_ONLY_SECRET_DEFAULTS, fields: [POLICY_TODO] } }
          : {}),
      };
      return {
        ...blank,
        sensitiveRequestFields: [],
        sensitiveResponseFields: [],
        policy: sanitizedPolicy,
      };
    });
  } catch (err) {
    if (isRemoteOpenApiSource) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- omit compiler error details that may echo untrusted response body values from downloaded OpenAPI spec
      throw new Error(
        `Failed to scaffold policy blanks from ${formatOpenApiSourceForError(options.openApiSource)} (sha256=${options.openApiSha256.slice(0, 12)}): compiler rejected the downloaded OpenAPI document; save the document locally and rerun against the local file path to inspect diagnostics`,
      );
    }
    throw err;
  }
}

export function parseOpenApiDocument(raw: Buffer, openApiSource: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new Error(
      `Failed to parse OpenAPI spec from ${formatOpenApiSourceForError(openApiSource)} as valid JSON.`,
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `OpenAPI spec from ${formatOpenApiSourceForError(openApiSource)} must be a JSON object.`,
    );
  }
  return parsed as Record<string, unknown>;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cliArgs = new Set(argv);
  const checkOnly = cliArgs.has("--check");
  const allowUnpinned = cliArgs.has("--allow-unpinned");
  const scaffoldMode = cliArgs.has("--scaffold");
  const positionalArgs = argv.filter((arg) => !arg.startsWith("--"));

  const openApiSource = resolveOpenApiSource();

  const forgePackageVersion = INSTALLED_FORGE_VERSION;
  const raw = await loadOpenApiRaw(openApiSource);
  const actualSha = sha256Hex(raw);
  if (!allowUnpinned && actualSha !== PINNED_OPENAPI_SHA256) {
    throw new Error(
      `OpenAPI spec SHA-256 mismatch for ${formatOpenApiSourceForError(openApiSource)}: expected ${PINNED_OPENAPI_SHA256}, got ${actualSha} (pass --allow-unpinned when upgrading package.json + catalog together).`,
    );
  }
  const openApiDoc = parseOpenApiDocument(raw, openApiSource);

  const { overlayDoc, overlaySha256 } = await loadPolicyConfig();
  if (scaffoldMode) {
    if (positionalArgs.length === 0) {
      throw new Error(
        'Usage: pnpm --filter @gadgets/cloudflare-gatekeeper run scaffold:policy -- "METHOD /path" ["METHOD /path" ...]',
      );
    }
    const blanks = scaffoldPolicyBlanksFromDocument({
      openApiDoc,
      targetOperations: positionalArgs,
      overlayDoc,
      openApiSource,
      openApiSha256: actualSha,
    });
    if (blanks.length === 0) {
      console.log("All target operations are already defined in policy.config.ts.");
      return;
    }
    console.log(
      `// Scaffolded ${blanks.length} fail-closed POLICY_TODO blank(s) for policy.config.ts\n// Paste into policy.config.ts operations and fill every POLICY_TODO before running compile:metadata.`,
    );
    for (const blank of blanks) {
      console.log(renderScaffoldEntry(blank.key, blank.policy));
    }
    return;
  }

  const openApiUrl = resolveProvenanceOpenApiUrl(actualSha);
  const compilerSha256 = computeCompilerSourcesSha256();
  const { catalog, source } = compileMetadataFromDocument({
    openApiDoc,
    overlayDoc,
    openApiSource,
    forgePackageVersion,
    openApiUrl,
    openApiSha256: actualSha,
    overlaySha256,
    compilerSha256,
  });

  if (checkOnly) {
    const committedCatalog = existsSync(OUTPUT_PATH)
      ? normalizeLineEndings(readFileSync(OUTPUT_PATH, "utf8"))
      : null;
    if (committedCatalog !== normalizeLineEndings(source)) {
      throw new Error(
        "Compiled policy catalog is out of sync with policy.config.ts: src/metadata/generated/cf-catalog.ts. Run: pnpm --filter @gadgets/cloudflare-gatekeeper run compile:metadata",
      );
    }
    console.log(
      `Verified compiled policy catalog matches policy.config.ts (policy sha256=${overlaySha256.slice(0, 12)}, openapi sha256=${actualSha.slice(0, 12)}).`,
    );
    return;
  }

  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  writeFileSync(OUTPUT_PATH, source, "utf8");
  console.log(
    `Compiled ${catalog.provenance.overlaidOperations} Cloudflare operations, ${catalog.provenance.compiledActions} Gatekeeper actions across ${catalog.provenance.compiledSlices} slices via ${catalog.provenance.forgePackage} (${catalog.provenance.totalForgeMethods} Forge methods, ${catalog.provenance.totalConfirmationMethods} upstream confirmations, ${catalog.provenance.totalHiddenMethods} hidden) -> ${OUTPUT_PATH}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
