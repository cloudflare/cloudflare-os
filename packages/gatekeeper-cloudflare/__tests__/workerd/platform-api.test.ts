// Workerd runtime verification for multipart FormData filename round-tripping
// between `validateUploadBlobPartFilename` and `parseWorkerScriptContent`.

import { describe, expect, it } from "vitest";
import { CF_OPERATIONS } from "../../src/metadata/generated/cf-catalog.js";
import { parseWorkerScriptContent } from "../../src/platform-api.js";
import { validateUploadBlobPartFilename } from "@gadgets/gatekeeper-kit/transport-policy";

const UPLOAD_SPEC =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!
    .blobTransport!.upload!;

describe("workerd multipart FormData filename round-trip (1397-P20-2)", () => {
  it("round-trips accepted upload filenames verbatim through workerd FormData and rejects backslashes", async () => {
    // Backslash filenames are rejected up front so workerd's FormData serializer cannot escape them.
    for (const bad of ["lib\\index.js", "a\\\\b.js", "\\leading.js"]) {
      expect(() => validateUploadBlobPartFilename(bad, UPLOAD_SPEC)).toThrow(/backslashes|relative/i);
    }

    const acceptedNames = [
      "index.js",
      "lib/utils+v2.js",
      " leading.js ",
      "routes/file%22name.js",
      "_headers",
    ];

    const fd = new FormData();
    for (const name of acceptedNames) {
      const validated = validateUploadBlobPartFilename(name, UPLOAD_SPEC);
      expect(validated).toBe(name);
      fd.append(
        validated,
        new Blob([`export const name = ${JSON.stringify(validated)};`], {
          type: "application/javascript+module",
        }),
        validated,
      );
    }

    const resp = new Response(fd);
    const contentType = resp.headers.get("content-type");
    expect(contentType).toMatch(/^multipart\/form-data;\s*boundary=/i);
    const bytes = new Uint8Array(await resp.arrayBuffer());

    const parsed = await parseWorkerScriptContent("edge", contentType, bytes, 200);
    expect(parsed.format).toBe("multipart");
    expect(parsed.modules.map((m) => m.filename)).toEqual(acceptedNames);
  });
});
