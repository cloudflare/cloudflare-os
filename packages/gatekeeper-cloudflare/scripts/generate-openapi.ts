import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  compileSchemaTransformsToOverlay,
  deriveOpenApiClientOperations,
} from "@gadgets/gatekeeper-kit/policy-compiler";
import type { GatekeeperOverlayDocument } from "@gadgets/gatekeeper-kit/policy";

import {
  CLOUDFLARE_ALLOWED_FERN_AUDIENCES,
  PINNED_OPENAPI_SHA256,
  formatOpenApiSourceForError,
  isHttpOpenApiUrl,
  isUrlLikeOpenApiSource,
  loadOpenApiRaw,
  loadPolicyConfig,
  parseOpenApiDocument,
  repairCloudflareAccountOrZoneRoutes,
  resolveOpenApiSource,
  sha256Hex,
} from "./compile-cf-metadata.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = resolve(__dirname, "..");

export const OUT_DIR = resolve(PKG_DIR, "src/openapi");
export const OPENAPI_SCHEMA_BIN = resolve(
  PKG_DIR,
  "node_modules/@gadgets/gatekeeper-kit/bin/openapi-schema.ts",
);

export interface RunOpenApiGenerationOptions {
  readonly openApiSource: string;
  readonly raw: Buffer;
  readonly actualSha: string;
  readonly overlayDoc: GatekeeperOverlayDocument;
  readonly outDir?: string;
  readonly checkOnly?: boolean;
  readonly execFile?: typeof execFileSync;
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function listFilesSorted(dir: string): readonly string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .toSorted();
}

/**
 * Generates typed OpenAPI client definitions from a fetched/read OpenAPI spec,
 * deriving the operation allowlist and OpenAPI Overlay 1.0.0 directly from
 * `policy.config.ts` via `@gadgets/gatekeeper-kit/policy-compiler`, then invoking
 * `gatekeeper-openapi-schema` through `process.execPath` so it runs cleanly on
 * Windows as well as POSIX. Redacts diagnostics when the spec came from a remote
 * HTTP(S) URL so untrusted spec fields are never echoed to stderr/logs.
 */
export function runOpenApiGeneration(options: RunOpenApiGenerationOptions): {
  readonly operationCount: number;
  readonly transformActionCount: number;
  readonly outDir: string;
} {
  const normalizedSource = options.openApiSource.trim();
  const isRemote = isHttpOpenApiUrl(normalizedSource) || isUrlLikeOpenApiSource(normalizedSource);
  const outDir = options.outDir ?? OUT_DIR;
  const execFile = options.execFile ?? execFileSync;

  const openApiDoc = parseOpenApiDocument(options.raw, normalizedSource);
  let repairedDoc: Record<string, unknown>;
  let operations: ReturnType<typeof deriveOpenApiClientOperations>;
  let compiledOverlay: ReturnType<typeof compileSchemaTransformsToOverlay> | undefined;
  try {
    repairedDoc = repairCloudflareAccountOrZoneRoutes(openApiDoc);
    operations = deriveOpenApiClientOperations(repairedDoc, options.overlayDoc, {
      allowedFernAudiences: CLOUDFLARE_ALLOWED_FERN_AUDIENCES,
    });
    if (options.overlayDoc.schemaTransforms && options.overlayDoc.schemaTransforms.length > 0) {
      compiledOverlay = compileSchemaTransformsToOverlay(
        repairedDoc,
        options.overlayDoc.schemaTransforms,
        {
          title: "Cloudflare Gatekeeper OpenAPI Overlay",
          version: options.overlayDoc.overlay,
        },
      );
    }
  } catch (err) {
    if (isRemote) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- omit raw diagnostics that may echo untrusted response body values from downloaded OpenAPI spec
      throw new Error(
        `Failed to derive OpenAPI client artifacts from ${formatOpenApiSourceForError(normalizedSource)} (the downloaded spec failed validation; download it locally and re-run against the local file path for full diagnostics)`,
      );
    }
    throw err;
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "cf-gatekeeper-openapi-"));
  try {
    const opsFilePath = join(tmpDir, "operations.jsonl");
    const jsonl = `${operations.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    writeFileSync(opsFilePath, jsonl, "utf8");

    const isRepaired = repairedDoc !== openApiDoc;
    const localSpecPath =
      isRepaired || isRemote ? join(tmpDir, "openapi.json") : normalizedSource;
    let specSha = options.actualSha;
    if (isRepaired) {
      const repairedBytes = Buffer.from(JSON.stringify(repairedDoc), "utf8");
      writeFileSync(localSpecPath, repairedBytes);
      specSha = sha256Hex(repairedBytes);
    } else if (isRemote) {
      writeFileSync(localSpecPath, options.raw);
    }

    let overlayArgs: string[] = [];
    if (compiledOverlay && compiledOverlay.actions.length > 0) {
      const overlayPath = join(tmpDir, "compiled.overlay.json");
      writeFileSync(overlayPath, `${JSON.stringify(compiledOverlay, null, 2)}\n`, "utf8");
      overlayArgs = ["--overlay", overlayPath];
    }

    const targetDir = options.checkOnly ? join(tmpDir, "out") : outDir;

    try {
      execFile(
        process.execPath,
        [
          OPENAPI_SCHEMA_BIN,
          localSpecPath,
          "--out",
          targetDir,
          "--sha256",
          specSha,
          "--operations",
          opsFilePath,
          ...overlayArgs,
          "--scopes-extension",
          "x-forge-oauth-scopes",
          "--scopes-extension",
          "x-api-token-group",
        ],
        {
          // oxlint-disable-next-line eslint/preserve-caught-error -- omit child stdout/stderr that may echo untrusted values from downloaded OpenAPI spec
          stdio: isRemote ? "pipe" : "inherit",
        },
      );
    } catch (err) {
      if (isRemote) {
        // oxlint-disable-next-line eslint/preserve-caught-error -- omit child stdout/stderr that may echo untrusted values from downloaded OpenAPI spec
        throw new Error(
          `Failed to generate OpenAPI client types from ${formatOpenApiSourceForError(normalizedSource)} (the generator rejected the downloaded spec; download it locally and re-run against the local file path for full diagnostics)`,
        );
      }
      throw err;
    }

    if (options.checkOnly) {
      const expectedFiles = listFilesSorted(targetDir);
      const committedFiles = listFilesSorted(outDir);
      const filesMatch =
        expectedFiles.length === committedFiles.length &&
        expectedFiles.every((file, index) => file === committedFiles[index]);
      if (!filesMatch) {
        throw new Error(
          "Generated OpenAPI client files are out of sync with policy.config.ts: src/openapi. Run: pnpm --filter @gadgets/cloudflare-gatekeeper run generate:openapi",
        );
      }
      for (const file of expectedFiles) {
        const expected = normalizeLineEndings(readFileSync(join(targetDir, file), "utf8"));
        const committed = normalizeLineEndings(readFileSync(join(outDir, file), "utf8"));
        if (committed !== expected) {
          throw new Error(
            `Generated OpenAPI client types are out of sync with policy.config.ts: src/openapi/${file}. Run: pnpm --filter @gadgets/cloudflare-gatekeeper run generate:openapi`,
          );
        }
      }
    }

    return {
      operationCount: operations.length,
      transformActionCount: compiledOverlay?.actions.length ?? 0,
      outDir,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cliArgs = new Set(argv);
  const checkOnly = cliArgs.has("--check");
  const allowUnpinned = cliArgs.has("--allow-unpinned");
  const positionalArgs = argv.filter((arg) => !arg.startsWith("--"));

  const localPath = positionalArgs[0]?.trim() || undefined;
  const openApiSource = localPath ?? resolveOpenApiSource();

  const raw = await loadOpenApiRaw(openApiSource);
  const actualSha = sha256Hex(raw);
  if (!allowUnpinned && actualSha !== PINNED_OPENAPI_SHA256) {
    throw new Error(
      `OpenAPI spec SHA-256 mismatch for ${formatOpenApiSourceForError(openApiSource)}: expected ${PINNED_OPENAPI_SHA256}, got ${actualSha} (pass --allow-unpinned when upgrading the pinned OpenAPI spec).`,
    );
  }

  const { overlayDoc } = await loadPolicyConfig();
  const result = runOpenApiGeneration({
    openApiSource,
    raw,
    actualSha,
    overlayDoc,
    checkOnly,
  });

  if (checkOnly) {
    console.log(
      `Verified generated OpenAPI client types match policy.config.ts (${result.operationCount} operations, ${result.transformActionCount} compiled overlay actions, openapi sha256=${actualSha.slice(0, 12)}).`,
    );
    return;
  }

  console.log(
    `Generated OpenAPI client types (${result.operationCount} operations, ${result.transformActionCount} compiled overlay actions) -> ${result.outDir}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
