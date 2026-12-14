import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileConfiguratorUiModules } from "./configurator-compiler.ts";
import { compileWithForge, renderCompiledCatalogModule } from "./forge-compiler.ts";
import type { GatekeeperOverlayDocument } from "../src/metadata/overlay-policy.ts";

/** Known upstream Cloudflare OpenAPI duplicate-method collisions skipped before `@cloudflare/forge` parse. */
const CLOUDFLARE_OPENAPI_COLLISIONS: ReadonlyArray<readonly [string, string]> = [
  ["/accounts/{account_id}/cloudflare-one/v2/requests/{project_type}", "get"],
  ["/accounts/{account_id}/gateway/configuration", "put"],
  ["/accounts/{account_id}/realtime/kit/{app_id}/webhooks/{webhook_id}", "delete"],
  ["/accounts/{account_id}/stream/webhook", "get"],
  ["/accounts/{account_id}/stream/webhook", "put"],
];

export const PINNED_OPENAPI_COMMIT = "53f3f8467d4b2ee87fd90479a478735f4d287459";
export const PINNED_OPENAPI_URL = `https://raw.githubusercontent.com/cloudflare/api-schemas/${PINNED_OPENAPI_COMMIT}/openapi.json`;
export const PINNED_OPENAPI_SHA256 =
  "016897ec570c50ceca9368032d581f16aa2284ecf43b0ea1bd6aa598ff3232cc";
const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OVERLAY_PATH = resolve(PKG_DIR, "overlays/cf-gatekeeper.policy.json");
const OUTPUT_PATH = resolve(PKG_DIR, "src/metadata/generated/cf-catalog.ts");
const PKG_JSON_PATH = resolve(PKG_DIR, "package.json");

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

export function formatOpenApiSourceForError(openApiSource: string): string {
  if (openApiSource === PINNED_OPENAPI_URL) return PINNED_OPENAPI_URL;
  return /^https?:\/\//i.test(openApiSource) ? "configured OpenAPI URL" : openApiSource;
}

export function resolveProvenanceOpenApiUrl(actualSha256: string): string | undefined {
  return actualSha256 === PINNED_OPENAPI_SHA256 ? PINNED_OPENAPI_URL : undefined;
}

export async function loadOpenApiRaw(openApiSource: string): Promise<Buffer> {
  if (/^https?:\/\//i.test(openApiSource)) {
    let res: Response;
    try {
      res = await fetch(openApiSource);
    } catch {
      // oxlint-disable-next-line eslint/preserve-caught-error -- omit raw fetch error that may include credentials in openApiSource URL
      throw new Error(
        `Failed to download OpenAPI spec from ${formatOpenApiSourceForError(openApiSource)}: network or URL error`,
      );
    }
    if (!res.ok) {
      throw new Error(
        `Failed to download OpenAPI spec from ${formatOpenApiSourceForError(openApiSource)}: HTTP ${res.status}`,
      );
    }
    try {
      return Buffer.from(await res.arrayBuffer());
    } catch {
      // oxlint-disable-next-line eslint/preserve-caught-error -- omit raw stream error that may include credentials in openApiSource URL
      throw new Error(
        `Failed to download OpenAPI spec from ${formatOpenApiSourceForError(openApiSource)}: response read error`,
      );
    }
  }
  return readFileSync(openApiSource);
}

/**
 * Compiles the metadata catalog and configurator modules from a parsed OpenAPI document,
 * redacting compiler diagnostics when the OpenAPI document came from a remote HTTP(S) URL
 * so untrusted response body values cannot leak into stderr/logs.
 */
export function compileMetadataFromDocument(options: {
  openApiDoc: Record<string, unknown>;
  overlayDoc: GatekeeperOverlayDocument;
  openApiSource: string;
  forgePackageVersion: string;
  openApiUrl?: string;
  openApiSha256: string;
  overlaySha256: string;
}): {
  catalog: ReturnType<typeof compileWithForge>;
  source: string;
  configuratorModules: ReturnType<typeof compileConfiguratorUiModules>;
} {
  const isRemoteOpenApiSource = /^https?:\/\//i.test(options.openApiSource);
  try {
    const catalog = compileWithForge(options.openApiDoc, options.overlayDoc, {
      forgePackageVersion: options.forgePackageVersion,
      openApiCollisions: CLOUDFLARE_OPENAPI_COLLISIONS,
      ...(options.openApiUrl ? { openApiUrl: options.openApiUrl } : {}),
      openApiSha256: options.openApiSha256,
      overlaySha256: options.overlaySha256,
    });
    const source = renderCompiledCatalogModule(catalog, {
      regenerateCommand: "pnpm --filter @gadgets/cloudflare-gatekeeper run compile:metadata",
      schemaImportPath: "../overlay-policy.ts",
      slicesExportName: "CF_SLICES",
      operationsExportName: "CF_OPERATIONS",
      actionsExportName: "CF_ACTIONS",
    });
    for (let i = 0; i < source.length; i++) {
      const code = source.charCodeAt(i);
      if (code > 0xff) {
        throw new Error(
          `Generated metadata catalog contains non-Latin1 code point U+${code.toString(16)} at offset ${i}.`,
        );
      }
    }
    const configuratorModules = compileConfiguratorUiModules(catalog, {
      regenerateCommand: "pnpm --filter @gadgets/cloudflare-gatekeeper run compile:metadata",
      typesImportPath: "./cloudflare-configurator-types",
      grantConstantName: "WORKER_ADMIN_GRANT",
      grantHandlerName: "grantWorkerAdminAccess",
    });
    for (const mod of configuratorModules) {
      for (let i = 0; i < mod.source.length; i++) {
        const code = mod.source.charCodeAt(i);
        if (code > 0x7f) {
          throw new Error(
            `Generated configurator module ${mod.fileName} contains non-ASCII code point U+${code.toString(16)} at offset ${i}.`,
          );
        }
      }
    }
    return { catalog, source, configuratorModules };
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
  const cliArgs = new Set(process.argv.slice(2));
  const checkOnly = cliArgs.has("--check");
  const allowUnpinned = cliArgs.has("--allow-unpinned");

  const localPath = process.env["CF_OPENAPI_PATH"];
  const openApiSource = localPath ?? process.env["CF_OPENAPI_SPEC"] ?? PINNED_OPENAPI_URL;

  const pkgJson = JSON.parse(readFileSync(PKG_JSON_PATH, "utf8")) as {
    devDependencies?: Record<string, string>;
  };
  const forgePackageVersion = (pkgJson.devDependencies?.["@cloudflare/forge"] ?? "0.4.0").replace(
    /^[^0-9]*/,
    "",
  );

  const raw = await loadOpenApiRaw(openApiSource);
  const actualSha = sha256Hex(raw);
  if (!allowUnpinned && actualSha !== PINNED_OPENAPI_SHA256) {
    throw new Error(
      `OpenAPI spec SHA-256 mismatch for ${formatOpenApiSourceForError(openApiSource)}: expected ${PINNED_OPENAPI_SHA256}, got ${actualSha} (pass --allow-unpinned when upgrading package.json + catalog together).`,
    );
  }
  const openApiDoc = parseOpenApiDocument(raw, openApiSource);

  const overlayRaw = normalizeLineEndings(readFileSync(OVERLAY_PATH, "utf8"));
  const overlaySha256 = sha256Hex(overlayRaw);
  const overlayDoc = JSON.parse(overlayRaw) as GatekeeperOverlayDocument;
  const openApiUrl = resolveProvenanceOpenApiUrl(actualSha);
  const { catalog, source, configuratorModules } = compileMetadataFromDocument({
    openApiDoc,
    overlayDoc,
    openApiSource,
    forgePackageVersion,
    openApiUrl,
    openApiSha256: actualSha,
    overlaySha256,
  });

  if (checkOnly) {
    const mismatches: string[] = [];
    const committedCatalog = existsSync(OUTPUT_PATH)
      ? normalizeLineEndings(readFileSync(OUTPUT_PATH, "utf8"))
      : null;
    if (committedCatalog !== normalizeLineEndings(source)) {
      mismatches.push("src/metadata/generated/cf-catalog.ts");
    }
    for (const mod of configuratorModules) {
      const modPath = resolve(PKG_DIR, "src/configurator", mod.fileName);
      const committed = existsSync(modPath)
        ? normalizeLineEndings(readFileSync(modPath, "utf8"))
        : null;
      if (committed !== normalizeLineEndings(mod.source)) {
        mismatches.push(`src/configurator/${mod.fileName}`);
      }
    }
    if (mismatches.length > 0) {
      throw new Error(
        `Compiled policy artifacts are out of sync with overlays/cf-gatekeeper.policy.json: ${mismatches.join(", ")}. Run: pnpm --filter @gadgets/cloudflare-gatekeeper run compile:metadata`,
      );
    }
    console.log(
      `Verified compiled policy catalog and ${configuratorModules.length} configurator UIs match overlays/cf-gatekeeper.policy.json (overlay sha256=${overlaySha256.slice(0, 12)}, openapi sha256=${actualSha.slice(0, 12)}).`,
    );
    return;
  }

  mkdirSync(dirname(OUTPUT_PATH), { recursive: true });
  writeFileSync(OUTPUT_PATH, source, "utf8");
  for (const mod of configuratorModules) {
    const modPath = resolve(PKG_DIR, "src/configurator", mod.fileName);
    mkdirSync(dirname(modPath), { recursive: true });
    writeFileSync(modPath, mod.source, "utf8");
  }
  console.log(
    `Compiled ${catalog.provenance.overlaidOperations} Cloudflare operations, ${catalog.provenance.compiledActions} Gatekeeper actions, and ${configuratorModules.length} configurator UIs across ${catalog.provenance.compiledSlices} slices via ${catalog.provenance.forgePackage} (${catalog.provenance.totalForgeMethods} Forge methods, ${catalog.provenance.totalConfirmationMethods} upstream confirmations, ${catalog.provenance.totalHiddenMethods} hidden) -> ${OUTPUT_PATH}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
