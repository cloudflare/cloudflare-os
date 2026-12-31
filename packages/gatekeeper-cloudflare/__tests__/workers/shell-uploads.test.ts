/// <reference types="node" />
import { expect, test } from "vitest";
import {
  ACCOUNT,
  API,
  CODE,
  LIVE_VERSION,
  ROLLBACK,
  TOKEN,
  UPLOAD,
  approve,
  changes,
  cloudflare,
  equals,
  logSearch,
  preview,
  reject,
  run,
} from "./shell-setup";

test("an upload keeps the live version's bindings, and is sent once exactly as approved", async () => {
  const queued = await run(UPLOAD);
  expect(queued).toMatchObject({ exitCode: 1, files: 2 });
  // The card names what the upload keeps, and holds no code that is live.
  expect(queued.observations).toMatchObject([
    {
      title: "What is live, to prepare POST /accounts/{account_id}/workers/workers/{worker_id}/versions",
      subresources: [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/w1`],
    },
  ]);
  expect(queued.stderr).toContain("Queued for approval as action 1");
  expect(changes()).toEqual([]);

  const metadata = {
    compatibility_date: "2026-04-01",
    usage_model: "standard",
    main_module: "main.js",
    annotations: { "workers/message": "Fix totals" },
    bindings: [
      { type: "inherit", name: "CARTS", version_id: "v2" },
      { type: "inherit", name: "KEY", version_id: "v2" },
      { type: "plain_text", name: "MODE", text: "new" },
    ],
  };
  const { description } = queued.submitted[0]!;
  expect(description).toMatchObject({
    title: 'Upload a new version of Worker "api"',
    descriptionIsComplete: true,
    autoApprovable: false,
    awaitDecision: true,
    location: {
      anchor: expect.stringMatching(/^change-[0-9a-f]{64}$/),
      label: 'Upload a new version of Worker "api"',
    },
  });
  const type = "application/javascript+module";
  expect(description.fields).toEqual([
    { label: "Message", kind: "inline", value: '"Fix totals"' },
    { label: 'Variable "MODE" (plain_text)', kind: "inline", value: "new" },
    {
      label: "Settings",
      kind: "list",
      items: ['compatibility_date: "2026-04-01"', 'usage_model: "standard"', 'main_module: "main.js"'],
    },
    { label: "Bindings kept from the live version", kind: "list", items: ["CARTS", "KEY"] },
    { label: "Exact request, sent once", kind: "inline", value: `POST ${API}/workers/workers/w1/versions` },
    { label: "Request body", kind: "json", value: JSON.stringify({ ...metadata, modules: ["main.js", "lib/name.js"].map((name) => ({
      name, content_type: type, content_base64: `[contents of file "${name}": ${name}]`,
    })) }, null, 2) },
    { label: `File "main.js": main.js (${type})`, kind: "text", value: CODE },
    { label: `File "lib/name.js": lib/name.js (${type})`, kind: "text", value: 'export const name = "caf\u00e9";\n' },
  ]);
  // The live value of the variable it replaces is not on the card.
  expect(JSON.stringify(description)).not.toContain("value-1");
  const again = await run(UPLOAD);
  expect(again.stderr).toContain("Already queued for approval as action 1");
  expect(again).toMatchObject({ files: 2 });
  const other = await run(UPLOAD.replace("new Response(name)", "new Response()"));
  expect(other.stderr).toContain("Queued for approval as action 2");

  expect(await approve(1)).toEqual({ applied: [1] });
  expect(await approve(1)).toEqual({ applied: [1] });
  expect(changes()).toHaveLength(1);
  // By ID: the name could pass to another Worker right after the last check.
  expect(changes()[0]!.url).toBe(`${API}/workers/workers/w1/versions`);
  const module = (name: string, text: string) => ({
    name,
    content_type: "application/javascript+module",
    content_base64: Buffer.from(text).toString("base64"),
  });
  expect(JSON.parse(changes()[0]!.body)).toEqual({
    ...metadata,
    modules: [module("main.js", CODE), module("lib/name.js", 'export const name = "caf\u00e9";\n')],
  });
  await reject(2);
  expect(await run("true")).toMatchObject({ files: 0 });
});

const encoded = (name: string, content: string | Uint8Array, type = "application/javascript+module") => ({
  name,
  content_type: type,
  content_base64: Buffer.from(content).toString("base64"),
});

test("live code reaches the preview of an upload, and never its card or storage", async () => {
  cloudflare.modules = [
    encoded("main.js", `const live = "old-code";\n${CODE}`),
    encoded("gone.js", "const gone = 'gone-code';\n"),
    encoded("gone.wasm", new Uint8Array([0, 0xff]), "application/wasm"),
  ];
  const queued = await run(UPLOAD);
  const { description } = queued.submitted[0]!;
  expect(cloudflare.sent.filter(({ url }) => url.includes("include="))).toEqual([]);
  const { shown, stored } = await preview(description.location!.anchor);
  expect(shown).toEqual({
    state: "waiting",
    title: 'Upload a new version of Worker "api"',
    stale: false,
    live: 'version 2, "Cache lookups" (v2)',
    files: [
      {
        name: "main.js",
        status: "changed",
        lines: { added: 0, removed: 1 },
        notes: [],
        diff: expect.stringContaining('\n-const live = "old-code";\n import { name }'),
      },
      expect.objectContaining({ name: "lib/name.js", status: "new" }),
      { name: "gone.js", status: "removed", lines: { added: 0, removed: 1 }, notes: [] },
      { name: "gone.wasm", status: "removed", notes: ["2 bytes, not text"] },
      { name: "main.js.map", status: "removed", lines: { added: 0, removed: 1 }, notes: [] },
    ],
    settings: ['main_module: "old.js" to "main.js"'],
    bindings: [
      "CARTS (kv_namespace): kept as it is",
      "KEY (secret_text): kept as it is",
      "MODE (plain_text): replaces the live plain_text, value hidden",
    ],
  });
  expect(JSON.stringify(shown)).not.toContain("value-1");
  for (const kept of [JSON.stringify(description), stored]) {
    // What it sends is there, so this looks in the right place.
    expect(kept).toContain("caf\u00e9");
    expect(kept).not.toMatch(/old-code|gone-code|value-1/);
  }
});

/** Puts these versions live, sharing the traffic. */
const live = (...versions: string[]) =>
  (cloudflare.deployments = versions.length
    ? [{ id: "d3", versions: versions.map((id) => ({ version_id: id, percentage: 100 / versions.length })) }]
    : []);

test("a preview says when nothing is live, or something else is", async () => {
  const queued = await run(UPLOAD);
  const { anchor } = queued.submitted[0]!.description.location!;
  live();
  const first = (await preview(anchor)).shown;
  expect(first).toMatchObject({ state: "waiting", stale: true, files: [{ status: "new" }, { status: "new" }] });
  expect(first).not.toHaveProperty("live");
  live("v2");
  expect((await preview(anchor)).shown).toMatchObject({ state: "waiting", stale: true, live: expect.stringContaining("v2") });
  live("v1", "v2");
  expect((await preview(anchor)).shown).toMatchObject({ state: "unavailable", reason: expect.stringContaining("split") });
  live("v2");
  cloudflare.permanentId = "w2";
  expect((await preview(anchor)).shown).toMatchObject({ state: "unavailable", reason: expect.stringContaining("is gone") });
  cloudflare.permanentId = "w1";
  // An answer that cannot be read is not quoted.
  live("v404");
  expect((await preview(anchor)).shown).toEqual({
    state: "unavailable",
    reason: "What is live now could not be read. Try again.",
  });
  expect((await preview("change-unknown")).shown).toEqual({ state: "settled" });
});

test("a waiting upload leads the versions list, by name or ID, and cannot go live", async () => {
  await run(UPLOAD);
  for (const worker of ["api", "w1"]) {
    const list = await run(`cf workers versions list --worker-id ${worker}`);
    const [waiting, live] = JSON.parse(list.stdout);
    expect(waiting).toMatchObject({
      id: "waiting-for-approval-1",
      annotations: { "workers/message": "Fix totals" },
      // Hidden as it is once this is a version: a variable often holds a key.
      bindings: expect.arrayContaining([{ type: "plain_text", name: "MODE", text: "[hidden]" }]),
    });
    expect(live.id).toBe("v2");
  }
  const early = await run(ROLLBACK.replace("v1", "waiting-for-approval-1"));
  expect(early.stderr).toContain("still waiting for approval");
  expect(early.submitted).toHaveLength(1);
  await reject(1);
  const after = await run("cf workers versions list --worker-id api | jq -r '.[].id'");
  expect(after.stdout).toBe("v2\n");
});

test("the files of a waiting upload can be read, and only when asked for", async () => {
  await run(UPLOAD);
  const get = "cf workers versions get waiting-for-approval-1 --worker-id api";
  expect(JSON.parse((await run(get)).stdout)).not.toHaveProperty("modules");
  const asked = await run(`${get} --include modules | jq -r '.modules[] | select(.name == "main.js") | .content_base64' | base64 -d`);
  expect(asked.stdout).toBe(CODE);
  expect(asked.observations[0]!.subresources).toContain(`account/${ACCOUNT}/source/w1`);
});

const READS = [
  "cf workers versions get v2 --worker api",
  "cf workers versions get v2 --worker api --include modules",
  "cf workers versions list --worker-id api",
  "cf workers deployments list --worker api",
  "cf workers versions get waiting-for-approval-1 --worker api --include modules",
  `curl -s ${API}/workers/scripts/api/content/v2`,
  `curl -s ${API}/workers/scripts/typo/content/v2`,
  `curl -s ${API}/workers/scripts/api/settings`,
  `curl -s ${API}/workers/scripts/broken/settings`,
  `curl -s ${API}/workers/scripts/refused/settings`,
  logSearch([equals("$metadata.typo")]),
  logSearch([]),
];

test.each(READS)("nothing of a read the workspace refuses reaches the script: %s", async (read) => {
  await run(UPLOAD);
  cloudflare.logs = { count: 0, events: [] };
  const allowed = await run(read);
  const refused = await run(read, { denyReads: true });
  expect(allowed.observations.length).toBe(1);
  expect(allowed.stdout + allowed.stderr).not.toContain("workspace refused");
  expect(refused.stdout + refused.stderr).toContain("The workspace refused this read");
  expect(refused.stdout + refused.stderr).not.toMatch(
    /old\.js|main\.js|v2|value-|HTTP 404|not found|could not be checked|field named|"events"/,
  );
});

test("a change refused because of what is live is a read too", async () => {
  cloudflare.liveVersion = { ...LIVE_VERSION, placement: { mode: "smart" } };
  const told = await run(UPLOAD);
  expect(told.stderr).toContain("placement");
  expect(told.observations).toMatchObject([
    { title: "What is live, to prepare POST /accounts/{account_id}/workers/workers/{worker_id}/versions", subresources: [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/w1`] },
  ]);
  const withheld = await run(UPLOAD, { denyReads: true });
  expect(withheld.stderr).not.toContain("placement");
  expect(withheld).toMatchObject({ submitted: [], files: 0 });
});

test("an error cannot carry a value or an unlisted header", async () => {
  const refused = await run(`curl -s ${API}/workers/scripts/refused/settings`);
  expect(refused.stdout).toContain('"message":"bad"');
  const broken = await run(`curl -s -w '%{http_code}' ${API}/workers/scripts/broken/settings`);
  expect(broken.stdout).toMatch(/Cloudflare answered HTTP 500.*500$/s);
  const headers = await run(`curl -si ${API}/workers/scripts/headers/deployments`);
  expect(headers.stdout).toMatch(/retry-after: 7/i);
  expect(headers.stdout).not.toMatch(/cookie|authenticate|location|x-debug/i);
  for (const { stdout } of [refused, broken, headers]) expect(stdout).not.toContain("value-");
});

test("what a read is recorded as holds no filter, body, token or value", async () => {
  const { observations } = await run(`
    ${logSearch([{ ...equals("$metadata.level"), value: "jo@example.com" }])}
    curl -s '${API}/workers/scripts-search?name=jo@example.com'
    curl -s -H 'authorization: Bearer mine' -H 'cookie: a=mine' ${API}/workers/scripts/api/settings
    curl -s ${API}/workers/scripts/refused/settings
    cf workers versions get v2 --worker api --include modules`);
  expect(observations).toHaveLength(5);
  const recorded = JSON.stringify(observations);
  expect(recorded).toContain("Query fields");
  for (const secret of ["jo@", "level", "mine", TOKEN, "value-", "MODE", "import {"]) {
    expect(recorded).not.toContain(secret);
  }
});

test("a change is not queued when the workspace may not see what its card quotes", async () => {
  for (const script of [ROLLBACK, UPLOAD]) {
    const refused = await run(script, { denyReads: true });
    expect(refused.stderr).toContain("could not be read or shown to the user");
    expect(refused).toMatchObject({ submitted: [], files: 0 });
  }
});

test("an upload is not sent once something else is live", async () => {
  await run(UPLOAD);
  cloudflare.deployments = [{ id: "d3", versions: [{ version_id: "v3", percentage: 100 }] }];
  expect((await approve(1)).failed).toMatchObject({ retryable: false });
  expect(changes()).toEqual([]);
  // Dismissing a failed change does not call reject(), so nothing else deletes them.
  expect(await run("true")).toMatchObject({ files: 0 });
});

test("an upload that Cloudflare refuses keeps no files", async () => {
  await run(UPLOAD);
  cloudflare.uploadStatus = 400;
  expect((await approve(1)).failed).toMatchObject({ retryable: false });
  expect(await run("true")).toMatchObject({ files: 0 });
});

test("one Worker's connection uploads by name to that Worker only", async () => {
  const make = "echo 'export default {};' > main.js; upload-version main.js --worker";
  const other = await run(`${make} web`, { worker: "api" });
  expect(other.stderr + other.stdout).toContain("covers only the Worker");
  expect(other.submitted).toEqual([]);
  const own = await run(`${make} api`, { worker: "api" });
  expect(own.stderr + own.stdout).toContain("Queued for approval as action 1");
  expect(own.submitted).toHaveLength(1);
});
