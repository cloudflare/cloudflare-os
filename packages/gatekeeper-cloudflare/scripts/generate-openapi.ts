import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  PINNED_OPENAPI_SHA256,
  PINNED_OPENAPI_URL,
  formatOpenApiSourceForError,
  loadOpenApiRaw,
  loadPolicyConfig,
  parseOpenApiDocument,
  sha256Hex,
} from "./compile-cf-metadata.ts";
import type { GatekeeperOverlayDocument } from "../src/metadata/overlay-policy.ts";
import { deriveOpenApiClientOperations } from "./forge-compiler.ts";

const PKG_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const OVERLAY_PATH = resolve(PKG_DIR, "overlays/openapi.overlay.json");
const OUT_DIR = resolve(PKG_DIR, "src/openapi");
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
  readonly overlayPath?: string;
  readonly execFile?: typeof execFileSync;
}

/**
 * Generates typed OpenAPI client definitions from a fetched/read OpenAPI spec,
 * invoking the kit's TypeScript CLI through `process.execPath` so it runs cleanly
 * on Windows as well as POSIX, and redacting diagnostics when the spec came from
 * a remote HTTP(S) URL so untrusted spec fields are never echoed to stderr/logs.
 */
export function runOpenApiGeneration(options: RunOpenApiGenerationOptions): void {
  const {
    openApiSource,
    raw,
    actualSha,
    overlayDoc,
    outDir = OUT_DIR,
    overlayPath = OVERLAY_PATH,
    execFile = execFileSync,
  } = options;
  const isRemote = /^https?:\/\//i.test(openApiSource);
  const openApiDoc = parseOpenApiDocument(raw, openApiSource);

  let operations;
  try {
    operations = deriveOpenApiClientOperations(openApiDoc, overlayDoc);
  } catch (err) {
    if (isRemote) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- omit raw diagnostics that may echo untrusted response body values from downloaded OpenAPI spec
      throw new Error(
        `Failed to derive OpenAPI client operations from ${formatOpenApiSourceForError(openApiSource)} (the downloaded spec failed validation; download it locally and re-run against the local file for full diagnostics).`,
      );
    }
    throw err;
  }

  const tmpDir = mkdtempSync(join(tmpdir(), "cf-gatekeeper-openapi-"));
  try {
    const opsFilePath = join(tmpDir, "operations.jsonl");
    const jsonl = `${operations.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
    writeFileSync(opsFilePath, jsonl, "utf8");

    const localSpecPath = isRemote ? join(tmpDir, "openapi.json") : openApiSource;
    if (isRemote) {
      writeFileSync(localSpecPath, raw);
    }

    const args = [
      OPENAPI_SCHEMA_BIN,
      localSpecPath,
      "--out",
      outDir,
      "--sha256",
      actualSha,
      "--operations",
      opsFilePath,
      "--overlay",
      overlayPath,
      "--scopes-extension",
      "x-forge-oauth-scopes",
      "--scopes-extension",
      "x-api-token-group",
    ];
    try {
      execFile(process.execPath, args, { stdio: isRemote ? "pipe" : "inherit" });
    } catch (err) {
      if (isRemote) {
        // oxlint-disable-next-line eslint/preserve-caught-error -- omit child stdout/stderr that may echo untrusted values from downloaded OpenAPI spec
        throw new Error(
          `Failed to generate OpenAPI client types from ${formatOpenApiSourceForError(openApiSource)} (the generator rejected the downloaded spec; download it locally and re-run against the local file for full diagnostics).`,
        );
      }
      throw err;
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cliArgs = new Set(argv);
  const allowUnpinned = cliArgs.has("--allow-unpinned");
  const positionalArgs = argv.filter((arg) => !arg.startsWith("--"));

  const openApiSource =
    positionalArgs[0] ??
    process.env["CF_OPENAPI_PATH"] ??
    process.env["CF_OPENAPI_SPEC"] ??
    PINNED_OPENAPI_URL;

  const raw = await loadOpenApiRaw(openApiSource);
  const actualSha = sha256Hex(raw);
  if (!allowUnpinned && actualSha !== PINNED_OPENAPI_SHA256) {
    throw new Error(
      `OpenAPI spec SHA-256 mismatch for ${formatOpenApiSourceForError(openApiSource)}: expected ${PINNED_OPENAPI_SHA256}, got ${actualSha} (pass --allow-unpinned when upgrading the pinned OpenAPI spec).`,
    );
  }

  const { overlayDoc } = await loadPolicyConfig();
  runOpenApiGeneration({ openApiSource, raw, actualSha, overlayDoc });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
