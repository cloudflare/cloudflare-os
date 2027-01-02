/// <reference types="node" />

// Writes the Workers operations scripts may use, from Cloudflare's OpenAPI file at the commit `cf`
// was built from. Run after changing the `cf` version or `OPERATIONS`, and check the diff.
// `--check` only says whether the files are out of date. `--document <file>` reads a copy of that
// file, byte for byte, instead of downloading it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { generate, stale, write } from "@gadgets/forge-hono/generate";
import cf from "cf/package.json" with { type: "json" };
import { source as recorded } from "../src/workers/generated/source.ts";
import { hide } from "../src/workers/hide.ts";

/** Each by its `operationId`. Generating one does not serve it: a route in `workers.ts` does. */
const OPERATIONS = {
  listIssues: "issues.list",
  summarizeIssues: "issues.summary",
  getIssue: "issues.get",
  listScripts: "worker-script-list-workers",
  searchScripts: "worker-script-search-workers",
  downloadScript: "worker-script-download-worker",
  getContent: "worker-script-get-content",
  getScriptSettings: "worker-script-settings-get-settings",
  getSettings: "worker-script-get-settings",
  getSubdomain: "worker-script-get-subdomain",
  getService: "worker-service-get",
  listSecrets: "worker-list-script-secrets",
  getSchedules: "worker-cron-trigger-get-cron-triggers",
  listDeployments: "worker-deployments-list-deployments",
  getDeployment: "worker-deployments-get-deployment",
  createDeployment: "worker-deployments-create-deployment",
  getScriptVersion: "worker-versions-get-version-detail",
  uploadVersion: "worker-versions-upload-version",
  listWorkers: "listWorkers",
  getWorker: "getWorker",
  listVersions: "listWorkerVersions",
  getLatestVersion: "getLatestWorkerVersion",
  getVersion: "getWorkerVersion",
  createVersion: "createWorkerVersion",
  listLogFields: "telemetry.keys.list",
  listLogValues: "telemetry.values.list",
  searchLogs: "telemetry.query",
};

type Node = { [key: string]: any };
const { check, document: file } = parseArgs({
  options: { check: { type: "boolean" }, document: { type: "string" } },
}).values;
const { openApiVersion } = cf.config;
const from =
  file ??
  `https://raw.githubusercontent.com/cloudflare/api-schemas/${openApiVersion}/openapi.json`;

async function download() {
  const response = await fetch(from);
  if (!response.ok) throw new Error(`${from} answered HTTP ${response.status}.`);
  return Buffer.from(await response.arrayBuffer());
}
const bytes = file === undefined ? await download() : readFileSync(file);

// A file on disk does not say which commit it is from, so the digest is kept with the commit. For a
// commit not recorded yet there is nothing to compare with: `--check` without a file settles it.
const source = `${openApiVersion} sha256:${createHash("sha256").update(bytes).digest("hex")}`;
if (recorded.startsWith(openApiVersion) && recorded !== source)
  throw new Error(`${from} is not the document recorded for ${openApiVersion}.`);
const document = JSON.parse(bytes.toString()) as Node;

function resolve(node: Node): Node {
  if (typeof node.$ref !== "string") return node;
  const keys = node.$ref
    .slice(2)
    .split("/")
    .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
  return resolve(keys.reduce((at, key) => at[key], document));
}

// Where the document is wrong about the API. TO MOVE UPSTREAM: each correction is for the exact text
// it replaces, and stops here once that changes. Delete it then, if the new text is right.

// The variable takes any JSON value, as its own `x-stainless-any` says: Wrangler sends lists and
// numbers this way too. Delete once the document no longer says `type: object`.
const jsonBinding = document.components.schemas.workers_binding_kind_json.properties;
const { json } = jsonBinding;
if (json.type !== "object" || json.properties || json.additionalProperties !== undefined)
  throw new Error("workers_binding_kind_json.json is described now.");
jsonBinding.json = true;

// Each file is a part named after it, as `cf` sends them, and not in a part named "files". Delete
// once the form describes its other parts.
const upload = document.paths["/accounts/{account_id}/workers/scripts/{script_name}/versions"].post;
const form = resolve(resolve(upload.requestBody).content["multipart/form-data"].schema);
if (form.additionalProperties !== undefined)
  throw new Error("The upload form describes its other parts now.");
form.additionalProperties = { type: "string", format: "binary" };

// `cf` asks this before it uploads, to warn about changes made elsewhere. Cloudflare documents the
// paths below it and not this one. The fields are those `cf` reads, and the route shows no others,
// as nothing says what they hold. Delete once the document has the path.
const service = "/accounts/{account_id}/workers/services/{script_name}";
if (Object.keys(document.paths).some((path) => /\/workers\/services\/\{\w+\}$/.test(path)))
  throw new Error(`${service} is described now.`);
const script = {
  type: "object",
  properties: {
    tag: { type: "string" },
    tags: { type: "array", items: { type: "string" } },
    migration_tag: { type: "string" },
    last_deployed_from: { type: "string" },
  },
};
document.paths[service] = {
  get: {
    operationId: OPERATIONS.getService,
    parameters: document.paths["/accounts/{account_id}/workers/scripts/{script_name}/settings"].get
      .parameters,
    responses: {
      200: {
        description: "Who changed a Worker last.",
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                result: {
                  type: "object",
                  properties: {
                    default_environment: {
                      type: "object",
                      properties: { environment: { type: "string" }, script },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
};

// The pattern is for new names. We could not rule out older Workers with capital letters, which it
// would make unreadable, so a path may have those and nothing else new. Delete once Cloudflare says
// there are none, or its pattern allows them.
const NEW_NAME = "^[a-z0-9_][a-z0-9-_]*$";
const ANY_NAME = "^[a-zA-Z0-9_][a-zA-Z0-9-_]*$";
function allowCapitals(parameters: Node[]) {
  for (const parameter of parameters.map(resolve)) {
    if (parameter.in !== "path" || parameter.name !== "script_name") continue;
    const { pattern, ...schema } = resolve(parameter.schema);
    // Operations share parameters, so this one may be done already.
    if (pattern === ANY_NAME) continue;
    if (pattern !== NEW_NAME) throw new Error(`A Worker's name in a path is now ${pattern}.`);
    // A copy, because a body may use the same schema for a name it gives.
    parameter.schema = { ...schema, pattern: ANY_NAME };
  }
}

/** Fields that Cloudflare marks as sensitive and hide.ts would show. */
function shownSecrets(node: unknown, seen = new Set<unknown>()): string[] {
  if (Array.isArray(node)) return node.flatMap((item) => shownSecrets(item, seen));
  if (typeof node !== "object" || node === null) return [];
  const schema = resolve(node);
  if (seen.has(schema)) return [];
  seen.add(schema);
  const own = Object.entries((schema.properties ?? {}) as Record<string, Node>)
    .filter(
      ([name, field]) =>
        resolve(field)["x-sensitive"] &&
        (hide({ [name]: "value" }, false) as Node)[name] === "value",
    )
    .map(([name]) => name);
  return [...own, ...Object.values(schema).flatMap((value) => shownSecrets(value, seen))];
}
const chosen = new Set(Object.values(OPERATIONS));
for (const [path, item] of Object.entries(document.paths as Record<string, Record<string, Node>>)) {
  for (const operation of Object.values(item)) {
    if (!chosen.has(operation.operationId)) continue;
    allowCapitals([...((item.parameters as Node[] | undefined) ?? []), ...(operation.parameters ?? [])]);
    const answer = operation.responses["200"] && resolve(operation.responses["200"]);
    const secrets = shownSecrets(answer?.content?.["application/json"]?.schema);
    if (secrets.length)
      throw new Error(
        `hide.ts shows ${secrets.join(", ")} of ${path}, which Cloudflare marks as sensitive.`,
      );
  }
}

const folder = fileURLToPath(new URL("../src/workers/generated", import.meta.url).href);
const files = generate(document, { operations: OPERATIONS, strict: true, source });
if (check) {
  const old = stale(files, folder);
  if (old.length)
    throw new Error(`Out of date: ${old.join(", ")}. Run \`pnpm generate:operations\`.`);
} else {
  write(files, folder);
}
console.log(`${Object.keys(OPERATIONS).length} operations from ${openApiVersion}`);
