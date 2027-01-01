/// <reference types="node" />
import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import {
  ACCOUNT,
  API,
  CF,
  CODE,
  ENV,
  LIVE_VERSION,
  MODULES,
  NATIVE_UPLOAD,
  ROLLBACK,
  TOKEN,
  UPLOAD,
  approve,
  changes,
  cloudflare,
  equals,
  logSearch,
  preview,
  project,
  reject,
  run,
  uploadWith,
} from "./shell-setup";

test("an upload keeps the live version's bindings, and is sent once exactly as approved", async () => {
  const queued = await run(UPLOAD);
  expect(queued).toMatchObject({ exitCode: 1, files: 2 });
  // The card names what the upload keeps, and holds no code that is live.
  expect(queued.observations.slice(-1)).toMatchObject([
    {
      title: 'What is live in Worker "api", to check a change',
      subresources: [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/w1`, `account/${ACCOUNT}/source/w1`],
    },
  ]);
  expect(queued.stderr).toContain("Queued for approval as action 1");
  expect(changes()).toEqual([]);

  const metadata = {
    usage_model: "standard",
    main_module: "main.js",
    bindings: [
      { type: "inherit", name: "KEY", version_id: "v2" },
      { name: "MODE", type: "plain_text", text: "new" },
      { type: "inherit", name: "CARTS", version_id: "v2" },
    ],
    compatibility_date: "2026-04-01",
    compatibility_flags: [],
    annotations: { "workers/message": "Fix totals" },
  };
  const { description } = queued.submitted[0]!;
  expect(description).toMatchObject({
    title: 'Upload a new version of Worker "api"',
    descriptionIsComplete: true,
    autoApprovable: false,
    awaitDecision: true,
    location: {
      anchor: expect.stringMatching(/^change-[0-9a-f-]{36}$/),
      label: 'Upload a new version of Worker "api"',
    },
  });
  const type = "application/javascript+module";
  expect(description.fields).toEqual([
    { label: "Message", kind: "inline", value: '"Fix totals"' },
    {
      label: "Files removed: live now, and not in the new version",
      kind: "list",
      items: ["main.js.map"],
    },
    { label: "Bindings changed", kind: "list", items: ["MODE (plain_text)"] },
    {
      label: "Settings changed from the live version",
      kind: "list",
      items: ['main_module: "old.js" to "main.js"'],
    },
    { label: "Bindings kept from the live version", kind: "list", items: ["KEY", "CARTS"] },
    { label: 'Variable "MODE" (plain_text)', kind: "inline", value: "new" },
    { label: "Exact request, sent once", kind: "inline", value: `POST ${API}/workers/workers/w1/versions` },
    { label: "Request body", kind: "json", value: JSON.stringify({ ...metadata, modules: ["main.js", "lib/name.js"].map((name) => ({
      name, content_type: type, content_base64: `[contents of file ${name}]`,
    })) }, null, 2) },
    { label: `File "main.js" (${type})`, kind: "text", value: CODE },
    { label: `File "lib/name.js" (${type})`, kind: "text", value: 'export const name = "caf\u00e9";\n' },
  ]);
  expect(JSON.stringify(description)).toContain("a file or binding that is live now and not listed here is left out");
  // The live value of the variable it replaces is not on the card.
  expect(JSON.stringify(description)).not.toContain("value-1");
  const again = await run(UPLOAD);
  expect(again.stderr).toContain("Already queued for approval as action 1");
  expect(again).toMatchObject({ files: 2 });
  const other = await run(UPLOAD.replace("new Response(name)", "new Response()"));
  expect(other.stderr).toMatch(/Not sent: action 1, .* still waits for the user/);
  expect(other).toMatchObject({ files: 2 });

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
  expect(description.fields).toContainEqual({
    label: "Files removed: live now, and not in the new version",
    kind: "list",
    items: ["gone.js", "gone.wasm", "main.js.map"],
  });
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
      "MODE (plain_text): replaces the live one, value hidden",
      "CARTS (kv_namespace): kept as it is",
      "KEY (secret_text): kept as it is",
    ],
  });
  expect(JSON.stringify(shown)).not.toContain("value-1");
  for (const kept of [JSON.stringify(description), stored]) {
    // What it sends is there, so this looks in the right place.
    expect(kept).toContain("lib/name.js");
    expect(kept).not.toMatch(/old-code|gone-code|value-1/);
  }
});

test("a preview writes out characters that hide or reorder code, and the upload keeps them", async () => {
  const code = `const a = "x\u200by"; /* \u202e } \u2066 */\n${CODE}`;
  cloudflare.modules = [encoded("gone\u202esj.js", "1;\n"), encoded("main.js", CODE)];
  cloudflare.liveVersion = {
    ...LIVE_VERSION,
    annotations: { "workers/message": "Cache\u2067 lookups" },
  };
  const queued = await run(UPLOAD.replace(CODE, () => code));
  const { shown } = await preview(queued.submitted[0]!.description.location!.anchor);
  expect(shown).toMatchObject({
    state: "waiting",
    live: expect.stringContaining("Cache\\u2067 lookups"),
    files: expect.arrayContaining([
      expect.objectContaining({
        name: "main.js",
        diff: expect.stringContaining('\n+const a = "x\\u200by"; /* \\u202e } \\u2066 */\n'),
      }),
      expect.objectContaining({ name: "gone\\u202esj.js", status: "removed" }),
    ]),
  });
  expect(JSON.stringify(shown)).not.toMatch(/[\u200b\u202e\u2066\u2067]/);

  expect(await approve(1)).toEqual({ applied: [1] });
  const { modules } = JSON.parse(changes()[0]!.body) as { modules: unknown[] };
  expect(modules).toContainEqual(encoded("main.js", code));
});

test.each(["\r", "\u2028", "\u2029"])("an upload keeps the hidden line break its preview writes out: %j", async (character) => {
  const code = `// safe${character}globalThis.ran = true;\n${CODE}`;
  const queued = await run(UPLOAD.replace(CODE, () => code));
  const { shown } = await preview(queued.submitted[0]!.description.location!.anchor);
  const written = `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
  expect(JSON.stringify(shown)).not.toContain(JSON.stringify(character).slice(1, -1));
  expect(shown).toMatchObject({
    files: expect.arrayContaining([
      expect.objectContaining({ diff: expect.stringContaining(`+// safe${written}globalThis.ran = true;\n`) }),
    ]),
  });
  await approve(1);
  const { modules } = JSON.parse(changes()[0]!.body) as { modules: unknown[] };
  expect(modules).toContainEqual(encoded("main.js", code));
});

test("a Secrets Store binding is kept when `env` lists it, and dropped when it does not", async () => {
  const stored = { type: "secrets_store_secret", name: "STORED", store_id: "s1", secret_name: "db" };
  const listed = { type: "secrets-store-secret", storeId: "s1", secretName: "db" };
  cloudflare.liveVersion = { ...LIVE_VERSION, bindings: [...LIVE_VERSION.bindings, stored] };
  const kept = (await run(uploadWith({ ...ENV, STORED: listed }))).submitted[0]!.description;
  expect(kept.fields).toContainEqual({
    label: "Bindings kept from the live version",
    kind: "list",
    items: ["KEY", "CARTS", "STORED"],
  });
  await reject(1);
  const dropped = (await run(UPLOAD)).submitted.at(-1)!.description;
  expect(dropped.fields).toContainEqual({
    label: "Bindings removed: the new version cannot use these",
    kind: "list",
    items: ["STORED (secrets_store_secret)"],
  });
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

test.each([
  ["something else went live", "was not sent", false],
  ["Cloudflare refused it", "was refused by Cloudflare", false],
  ["Cloudflare did not answer properly", "may or may not have happened", true],
])("a preview of an approved upload says it was not done until it is denied: %s", async (why, reason, isUnknown) => {
  const queued = await run(UPLOAD);
  const { anchor } = queued.submitted[0]!.description.location!;
    expect((await preview(anchor)).stored).toContain(CODE);
  if (why.startsWith("something")) live("v1");
  else cloudflare.uploadStatus = isUnknown ? 502 : 400;
  await approve(1);
  const read = cloudflare.sent.length;
  const { shown, stored } = await preview(anchor);
  expect(shown).toEqual({
    state: "failed",
    title: 'Upload a new version of Worker "api"',
    reason: expect.stringContaining(reason),
    isUnknown,
  });
  expect(cloudflare.sent).toHaveLength(read);
  // The code it would have sent is not kept for this.
  expect(stored).not.toContain(CODE);
  await reject(1);
  expect((await preview(anchor)).shown).toEqual({ state: "settled" });
});

const READS = [
  "cf workers versions get v2 --worker api",
  "cf workers versions get v2 --worker api --include modules",
  "cf workers versions list --worker-id api",
  "cf workers deployments list --worker api",
  `curl -s ${API}/workers/scripts/api/content/v2`,
  `curl -s ${API}/workers/scripts/typo/content/v2`,
  `curl -s ${API}/workers/scripts/api/settings`,
  `curl -s ${API}/workers/scripts/broken/settings`,
  `curl -s ${API}/workers/scripts/refused/settings`,
  logSearch([equals("typo")]),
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
  expect(told.observations.slice(-1)).toMatchObject([
    { title: 'What is live in Worker "api", to check a change', subresources: [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/w1`, `account/${ACCOUNT}/source/w1`] },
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
    expect(refused.stderr).toMatch(/could not be read or shown to the user|The workspace refused this read/);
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
  const make = (worker: string) =>
    `${project({ worker })}echo 'export default {};' > $OUT/main.js; ${NATIVE_UPLOAD}`;
  const other = await run(make("web"), { worker: "api" });
  expect(other.stderr + other.stdout).toContain("covers only the Worker");
  expect(other.submitted).toEqual([]);
  const own = await run(make("api"), { worker: "api" });
  expect(own.stderr + own.stdout).toContain("Queued for approval as action 1");
  expect(own.submitted).toHaveLength(1);
});

test("the steps agents are given upload the live version again", async () => {
  const types = readFileSync(new URL("../../src/workers-types.d.ts", import.meta.url).pathname, "utf8");
  const steps = /To upload code[^]*?```sh\n([^]*?)\n\s*\* ```/.exec(types)![1]!.replace(/^ {3}\* ?/gm, "");
  cloudflare.liveVersion = { ...LIVE_VERSION, main_module: "main.js" };
  cloudflare.modules = [
    ...MODULES,
    { name: "a-b/page.html", content_type: "text/plain", content_base64: btoa("<p>hi</p>") },
    { name: "empty.js", content_type: "application/javascript+module", content_base64: "" },
  ];
  const { stderr } = await run(steps.replaceAll("my-worker", "api").replace("<live-id>", "v2"));
  expect(stderr).toContain("Queued for approval as action 1");
  expect(await approve(1)).toEqual({ applied: [1] });
  const sent = JSON.parse(changes()[0]!.body);
  const byName = (one: { name: string }, other: { name: string }) => (one.name < other.name ? -1 : 1);
  expect(sent.modules.toSorted(byName)).toEqual((cloudflare.modules as { name: string }[]).toSorted(byName));
  expect(sent.main_module).toBe("main.js");
});

test("Cloudflare is told that cf made a change only when it did", async () => {
  const body = JSON.stringify({ strategy: "percentage", versions: [{ version_id: "v1", percentage: 100 }] });
  for (const [id, script, client] of [
    [1, ROLLBACK, CF],
    [2, UPLOAD, CF],
    [3, `curl -s -d '${body}' ${API}/workers/scripts/api/deployments`, null],
    [4, `curl -s -A '${CF}' -d '${body}' ${API}/workers/scripts/api/deployments`, null],
  ] as const) {
    cloudflare.sent = [];
    await run(script);
    expect(await approve(id)).toEqual({ applied: [id] });
    expect(changes().map((change) => change.client)).toEqual([client]);
  }
  // Reads carry no such mark.
  await run("cf workers versions list --worker-id api");
  expect(cloudflare.sent.filter(({ method, client }) => method === "GET" && client)).toEqual([]);
});
