/**
 * ASCII sanitization and deterministic TypeScript catalog code generation for
 * compiled `@cloudflare/forge` + `x-gatekeeper` metadata catalogs.
 */

import type { CompiledForgeCatalog } from "../src/policy.ts";

/** Options controlling `renderCompiledCatalogModule`. */
export interface RenderCompiledCatalogOptions {
  /** Regeneration command shown in the generated `DO NOT EDIT` header. */
  readonly regenerateCommand?: string;
  /** Import specifier for catalog schema types (defaults to `"@gadgets/gatekeeper-kit/policy"`). */
  readonly schemaImportPath?: string;
  /** Exported constant identifier for provenance metadata (defaults to `"FORGE_PROVENANCE"`). */
  readonly provenanceExportName?: string;
  /** Exported constant identifier for slice metadata (defaults to `"GATEKEEPER_SLICES"`). */
  readonly slicesExportName?: string;
  /** Exported constant identifier for operation metadata (defaults to `"GATEKEEPER_OPERATIONS"`). */
  readonly operationsExportName?: string;
  /** Exported constant identifier for action policies (defaults to `"GATEKEEPER_ACTIONS"`). */
  readonly actionsExportName?: string;
  /** Exported constant identifier for platform client operations (defaults to `"GATEKEEPER_PLATFORM_OPERATIONS"`). */
  readonly platformOperationsExportName?: string;
}

/**
 * Strips any non-ASCII code points (`> U+007F`) from upstream OpenAPI summary
 * prose so Worker release bundle validation (`build-release.ts`) stays ASCII-clean.
 */
export function sanitizeAsciiString(text: string): string {
  const normalized = text
    .replaceAll("\u2018", "'")
    .replaceAll("\u2019", "'")
    .replaceAll("\u201C", '"')
    .replaceAll("\u201D", '"')
    .replaceAll("\u2013", "-")
    .replaceAll("\u2014", "-")
    .replaceAll("\u2026", "...")
    .replaceAll("\u00A0", " ");
  let out = "";
  for (let i = 0; i < normalized.length; i++) {
    if (normalized.charCodeAt(i) <= 0x7f) {
      out += normalized[i];
    }
  }
  return out;
}

function isAsciiOnly(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

const PROSE_CATALOG_STRING_FIELDS = new Set([
  "summary", "confirmation", "forgeConfirmationText", "label", "title", "description",
  "creationConfigurationDescription", "invalidLogMessage", "enablementSummary",
  "enablementSteps", "steps", "reason",
]);
const PROSE_MAP_VALUE_FIELDS = new Set(["verifiedSpecOmissions", "documentedIgnoredReadFields", "documentedDroppedReadFields", "ignoredReadFields", "droppedReadFields"]);
const RECORD_MAP_FIELDS = new Set([
  "slices",
  "operations",
  "actions",
  "platformOperations",
  "errorCodes",
  "fieldRules",
  "fieldTypes",
  "fieldPatterns",
  "verifiedSpecOmissions",
  "documentedIgnoredReadFields",
  "documentedDroppedReadFields",
  "ignoredReadFields",
  "droppedReadFields",
]);

function sanitizeCatalogTree(
  value: unknown,
  path: string,
  options: { proseString: boolean; mapValuesAreProse: boolean; insideRecordMap: boolean },
): unknown {
  if (typeof value === "string") {
    if (options.proseString) return sanitizeAsciiString(value);
    if (!isAsciiOnly(value)) {
      throw new Error(`Compiled catalog identifier at "${path}" contains unsupported non-ASCII characters: ${JSON.stringify(value)}.`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      sanitizeCatalogTree(item, `${path}[${idx}]`, { proseString: options.proseString, mapValuesAreProse: false, insideRecordMap: false }),
    );
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === "__proto__") throw new Error(`Compiled catalog key at "${path}.${k}" cannot use reserved "__proto__" key.`);
      if (!isAsciiOnly(k)) throw new Error(`Compiled catalog key at "${path}.${k}" contains unsupported non-ASCII characters: ${JSON.stringify(k)}.`);
      out[k] = sanitizeCatalogTree(v, `${path}.${k}`, {
        proseString: options.mapValuesAreProse || (!options.insideRecordMap && PROSE_CATALOG_STRING_FIELDS.has(k)),
        mapValuesAreProse: !options.insideRecordMap && PROSE_MAP_VALUE_FIELDS.has(k),
        insideRecordMap: !options.insideRecordMap && RECORD_MAP_FIELDS.has(k),
      });
    }
    return out;
  }
  return value;
}

/**
 * Normalizes prose strings in a `CompiledForgeCatalog` to pure ASCII while
 * rejecting non-ASCII machine-readable identifiers and object keys instead of
 * lossily mutating wire field names.
 */
export function sanitizeCompiledCatalog(catalog: CompiledForgeCatalog): CompiledForgeCatalog {
  return sanitizeCatalogTree(catalog, "catalog", {
    proseString: false,
    mapValuesAreProse: false,
    insideRecordMap: false,
  }) as CompiledForgeCatalog;
}

/**
 * Renders a `CompiledForgeCatalog` as a deterministic, ASCII-only TypeScript
 * module exporting provenance, slices, operations, and actions.
 */
export function renderCompiledCatalogModule(
  catalog: CompiledForgeCatalog,
  options?: RenderCompiledCatalogOptions,
): string {
  const safe = sanitizeCompiledCatalog(catalog);
  const regenerateCmd = options?.regenerateCommand ?? "pnpm run compile:metadata";
  const schemaImport = options?.schemaImportPath ?? "@gadgets/gatekeeper-kit/policy";
  const provenanceExport = options?.provenanceExportName ?? "FORGE_PROVENANCE";
  const slicesExport = options?.slicesExportName ?? "GATEKEEPER_SLICES";
  const operationsExport = options?.operationsExportName ?? "GATEKEEPER_OPERATIONS";
  const actionsExport = options?.actionsExportName ?? "GATEKEEPER_ACTIONS";
  const platformOperationsExport =
    options?.platformOperationsExportName ?? "GATEKEEPER_PLATFORM_OPERATIONS";
  const hasPlatformOperations =
    safe.platformOperations !== undefined && Object.keys(safe.platformOperations).length > 0;
  const typeImports = [
    "  CompiledActionPolicy,",
    "  CompiledOperationMetadata,",
    ...(hasPlatformOperations ? ["  CompiledPlatformClientOperation,"] : []),
    "  ForgeCatalogProvenance,",
    "  SliceMetadataSpec,",
  ];
  const lines = [
    "// Generated by @gadgets/gatekeeper-kit/policy-compiler via @cloudflare/forge.",
    `// DO NOT EDIT BY HAND. Run \`${regenerateCmd}\`.`,
    "",
    "import type {",
    ...typeImports,
    `} from ${JSON.stringify(schemaImport)};`,
    "",
    `/** Provenance metadata recorded during @cloudflare/forge catalog compilation. */`,
    `export const ${provenanceExport}: ForgeCatalogProvenance = ${JSON.stringify(safe.provenance, null, 2)};`,
    "",
    `/** Compiled capability slice specifications indexed by slice ID. */`,
    `export const ${slicesExport}: Readonly<Record<string, SliceMetadataSpec>> = ${JSON.stringify(safe.slices, null, 2)};`,
    "",
    `/** Compiled OpenAPI operation metadata indexed by "METHOD /path". */`,
    `export const ${operationsExport}: Readonly<Record<string, CompiledOperationMetadata>> = ${JSON.stringify(safe.operations, null, 2)};`,
    "",
    `/** Compiled mutating action policies indexed by ActionKind.tag. */`,
    `export const ${actionsExport}: Readonly<Record<string, CompiledActionPolicy>> = ${JSON.stringify(safe.actions, null, 2)};`,
  ];
  if (hasPlatformOperations) {
    lines.push(
      "",
      `/** Compiled read-only platform/picker operations indexed by "METHOD /path". */`,
      `export const ${platformOperationsExport}: Readonly<Record<string, CompiledPlatformClientOperation>> = ${JSON.stringify(safe.platformOperations, null, 2)};`,
    );
  }
  lines.push("");
  return lines.join("\n");
}
