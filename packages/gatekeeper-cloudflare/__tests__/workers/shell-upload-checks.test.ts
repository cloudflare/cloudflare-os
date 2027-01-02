/// <reference types="node" />
import { expect, test } from "vitest";
import { API, CF, ENV, LIVE_VERSION, NATIVE_UPLOAD, UPLOAD, approve, changes, cloudflare, project, run, uploadWith } from "./shell-setup";

const textOf = async (part: File | string) => (typeof part === "string" ? part : part.text());

const MAIN = "-F 'a.js=@a.js;type=application/javascript+module'";

const meta = (fields: object) =>
  `-F 'metadata=${JSON.stringify({ main_module: "a.js", ...fields })};type=application/json'`;

/** Sends a form that the real `cf` never would, as if `cf` had. */
const sendForm = (args: string) =>
  run(`echo 'export default {}' > a.js; curl -s ${args} ${API}/workers/scripts/api/versions`, {
    sender: "cf",
  });

test("an upload cannot replace a secret or a resource with a variable", async () => {
  for (const [name, type] of [["KEY", "secret_text"], ["CARTS", "kv_namespace"]]) {
    const metadata = { bindings: [{ type: "plain_text", name, text: "new" }] };
    const { stdout, submitted } = await sendForm(`${MAIN} ${meta(metadata)}`);
    expect(stdout).toContain(`is already a ${type} binding`);
    expect(submitted).toEqual([]);
  }
  expect(changes()).toEqual([]);
});

test("an upload can set a json variable, and nothing the schema does not list", async () => {
  const json = { limits: { retries: 3 }, tags: ["a", "b"], "any key": null };
  const upload = (fields: object) =>
    run(
      `echo 'export default {}' > a.js; curl -s -F 'metadata=${JSON.stringify({
        main_module: "a.js",
        ...fields,
      })};type=application/json' -F 'a.js=@a.js;type=application/javascript+module' ` +
        `${API}/workers/scripts/api/versions`,
      { sender: "cf" },
    );
  const binding = { type: "json", name: "CONFIG", json };

  for (const [fields, problem] of [
    [{ bindings: [{ ...binding, force: true }] }, "form/metadata/bindings/0/force"],
    [{ bindings: [binding], annotations: { force: "x" } }, "form/metadata/annotations/force"],
    [{ bindings: [binding], force: true }, "force"],
  ] as const) {
    const refused = await upload(fields);
    expect(refused.stdout).toContain(problem);
    expect(refused).toMatchObject({ submitted: [], files: 0 });
  }

  const list = { ...binding, name: "REGIONS", json: ["eu", 1, null] };
  const queued = await upload({ bindings: [binding, list] });
  expect(queued.stdout).toContain("Queued for approval as action 1");
  expect(await approve(1)).toEqual({ applied: [1] });
  const { bindings } = JSON.parse(changes()[0]!.body);
  expect(bindings).toEqual(expect.arrayContaining([binding, list]));
});

test.each([
  ["under its own name", ""],
  ["as cf", `-A ${CF}`],
  ["as cf, in a header", `-H 'User-Agent: ${CF}'`],
])("only cf uploads files, as the shell's curl can change them: curl %s", async (_, name) => {
  const { stdout, submitted } = await run(
    `echo 'export default {}' > a.js; curl -s ${name} ${MAIN} ${meta({})} ${API}/workers/scripts/api/versions`,
  );
  expect(stdout).toContain("only `cf workers versions create --prebuilt` can upload files here");
  expect(submitted).toEqual([]);
  expect(cloudflare.sent).toEqual([]);
});

test("cf uploads each file as it is: nested, empty, or with a byte order mark", async () => {
  const files = { "a.js": "export default {}\n", "deep/er/b.js": "", "page.txt": "\ufeffhi\r\n" };
  const { submitted } = await run(
    project({ main: "a.js", env: ENV, types: { "page.txt": "text" } }) +
      Object.entries(files)
        .map(([file, text]) => {
          const base64 = Buffer.from(text).toString("base64");
          return `mkdir -p $(dirname $OUT/${file}); echo '${base64}' | base64 -d > $OUT/${file}\n`;
        })
        .join("") +
      NATIVE_UPLOAD,
  );
  // JSON, where the mark is written out: as plain text nobody could see it.
  expect(submitted[0]!.description).toMatchObject({
    descriptionIsComplete: true,
    fields: expect.arrayContaining([
      { label: 'File "page.txt" (text/plain)', kind: "json", value: '"\\ufeffhi\\r\\n"' },
    ]),
  });
  expect(await approve(1)).toEqual({ applied: [1] });
  const { modules } = JSON.parse(changes()[0]!.body) as { modules: Record<string, string>[] };
  const sent = modules.map(({ name, content_base64: text }) => [name, Buffer.from(text!, "base64").toString()]);
  expect(Object.fromEntries(sent)).toEqual(files);
});

test("what is sent means what cf's own form does", async () => {
  cloudflare.liveVersion = {
    ...LIVE_VERSION,
    bindings: [
      ...LIVE_VERSION.bindings,
      { type: "r2_bucket", name: "FILES", bucket_name: "files" },
      { type: "durable_object_namespace", name: "ROOM", class_name: "Room", namespace_id: "n1" },
      { type: "queue", name: "DROPPED", queue_name: "jobs" },
    ],
  };
  const env = {
    MODE: { type: "json", value: { a: [1, null] } },
    CARTS: { type: "kv", id: "kv1" },
    FILES: { type: "r2" },
    KEY: { type: "secret" },
  };
  const script =
    project({ env, types: { "page.txt": "text" } }) +
    `mkdir $OUT/lib; echo 'export default {}' > $OUT/main.js; touch $OUT/lib/empty.js
echo 77u/aGkK | base64 -d > $OUT/page.txt
${NATIVE_UPLOAD} --tag t1`;
  // First as `cf` sends it, with nothing in between.
  await run(script, { ungated: true });
  const own = changes()[0]!;
  const boundary = own.body.slice(2, own.body.indexOf("\r\n"));
  const form = await new Response(Buffer.from(own.body), {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  }).formData();
  const { keep_bindings, bindings, ...settings } = JSON.parse(await textOf(form.get("metadata")!));
  expect(keep_bindings).toEqual(["secret_text", "secret_key"]);
  cloudflare.sent = [];

  const { submitted } = await run(script);
  expect(await approve(1)).toEqual({ applied: [1] });
  const { modules, bindings: sent, ...rest } = JSON.parse(changes()[0]!.body);
  // The one setting that a form cannot say.
  expect(rest).toEqual({ ...settings, usage_model: "standard" });
  const files = [...form].filter(([name]) => name !== "metadata");
  expect(modules).toEqual(
    await Promise.all(
      files.map(async ([name, file]) => ({
        name,
        content_type: (file as File).type,
        content_base64: Buffer.from(await (file as File).arrayBuffer()).toString("base64"),
      })),
    ),
  );
  // Resources and secrets come from the live version, under the same names. The rest is equal.
  const live = (name: string) => ({ type: "inherit", name, version_id: "v2" });
  const isVariable = ({ type }: { type: string }) => type === "json" || type === "plain_text";
  expect(sent.filter(isVariable)).toEqual(bindings.filter(isVariable));
  const resources = bindings.filter((one: { type: string }) => !isVariable(one));
  const names = resources.map(({ name }: { name: string }) => name);
  expect(names.toSorted()).toEqual(["CARTS", "FILES", "KEY"]);
  expect(sent.filter((one: { type: string }) => !isVariable(one))).toEqual(names.map(live));

  const shown = (label: string) =>
    submitted[0]!.description.fields!.find((field) => field.label.startsWith(label));
  expect(shown("Bindings removed")).toMatchObject({
    items: ["ROOM (durable_object_namespace)", "DROPPED (queue)"],
  });
  expect(shown("Bindings changed")).toMatchObject({ items: ["MODE (plain_text) becomes json"] });
});

test.each([
  ["an ID that is not the live one", { type: "kv_namespace", name: "CARTS", namespace_id: "other" }],
  ["another type", { type: "r2_bucket", name: "CARTS", bucket_name: "kv1" }],
  ["a field the live one lacks", { type: "kv_namespace", name: "CARTS", namespace_id: "kv1", raw: true }],
  ["an older version to inherit from", { type: "inherit", name: "CARTS", version_id: "v1" }],
  ["another name to inherit", { type: "inherit", name: "CARTS", old_name: "KEY" }],
  ["nothing live to inherit", { type: "inherit", name: "NEW" }],
])("an upload that repeats a resource with %s is refused", async (_, binding) => {
  const { stdout, submitted } = await sendForm(`${MAIN} ${meta({ bindings: [binding] })}`);
  expect(stdout).toContain("Not sent: ");
  expect(submitted).toEqual([]);
  expect(changes()).toEqual([]);
});

test("a deployment cannot take the flag that only an upload has", async () => {
  const body = JSON.stringify({ strategy: "percentage", versions: [{ version_id: "v1", percentage: 100 }] });
  const url = `${API}/workers/scripts/api/deployments?bindings_inherit=strict`;
  const { submitted } = await run(`curl -s -d '${body}' '${url}'`);
  expect(submitted).toEqual([]);
});

test("an upload cannot start from a file that is not JavaScript", async () => {
  const { stdout, submitted } = await sendForm(`-F 'a.js=@a.js;type=text/plain' ${meta({})}`);
  expect(JSON.parse(stdout).errors[0].message).toContain('"a.js" is text/plain');
  expect(submitted).toEqual([]);
});

test.each<[string, object]>([
  ["Durable Objects", { migration_tag: "v1" }],
  ["assets", { assets: { config: { html_handling: "none" } } }],
  ["limits", { limits: { cpu_ms: 50 } }],
  ["a binding only `env` lists", { env: { OTHER: { type: "secret_text" } } }],
  ["a setting added since", { something_new: "on" }],
])("an upload that would drop %s is refused", async (_, extra) => {
  cloudflare.liveVersion = { ...LIVE_VERSION, ...extra };
  const result = await run(UPLOAD);
  expect(result.stderr).toContain(`The live version has ${Object.keys(extra)[0]}`);
  expect(result).toMatchObject({ submitted: [], files: 0 });
});

test("an upload is refused while traffic is split, as neither version is the one to keep", async () => {
  const half = (version_id: string) => ({ version_id, percentage: 50 });
  cloudflare.deployments = [{ id: "d3", versions: [half("v1"), half("v2")] }];
  expect((await run(UPLOAD)).stderr).toContain("does not have exactly one");
});

test.each([
  ["no files", meta({}), "no files"],
  ["no metadata", MAIN, "form/metadata: required"],
  ["two metadata parts", `${MAIN} ${meta({})} ${meta({})}`, "form/metadata: sent more than once"],
  ["the same file twice", `${MAIN} ${MAIN} ${meta({})}`, "more than once"],
  ["another field", `${MAIN} ${meta({})} -F 'force=true'`, "form/force: not a file"],
  ["a name that differs from its file", `${MAIN} ${meta({})} -F 'b.js=@a.js;type=text/plain'`, "is sent under another name"],
  ["a space in a name", `${MAIN} ${meta({})} -F 'b c.js=@a.js;filename=b c.js;type=text/plain'`, "cannot be uploaded from here"],
  ["a binary type", `${meta({})} -F 'a.js=@a.js;type=application/wasm'`, "has type"],
  ["a missing main module", `${MAIN} ${meta({ main_module: "b.js" })}`, "not one of the files"],
  ["migrations", `${MAIN} ${meta({ migrations: { new_tag: "v1" } })}`, "migrations"],
  ["exports", `${MAIN} ${meta({ exports: {} })}`, "cannot set exports"],
  ["a resource", `${MAIN} ${meta({ bindings: [{ type: "kv_namespace", name: "K", namespace_id: "x" }] })}`, "no binding just like it"],
  ["a hidden value", `${MAIN} ${meta({ bindings: [{ type: "plain_text", name: "MODE", text: "[hidden]" }] })}`, "stands for a value that is not shown"],
  ["another binding's field", `${MAIN} ${meta({ bindings: [{ type: "plain_text", name: "X", text: "x", service: "web" }] })}`, "form/metadata/bindings/0/service: unknown field"],
  ["one variable twice", `${MAIN} ${meta({ bindings: [1, 2].map((n) => ({ type: "plain_text", name: "X", text: `${n}` })) })}`, "more than once"],
])("an upload with %s is refused", async (_, args, message) => {
  const result = await sendForm(args);
  expect(JSON.parse(result.stdout).errors[0].message).toContain(message);
  expect(result).toMatchObject({ submitted: [], files: 0 });
  expect(changes()).toEqual([]);
});

test("an upload has to be a form, stay in its Worker, and fit the limit", async () => {
  const url = `${API}/workers/scripts/api/versions`;
  expect((await run(`curl -s -X POST -d '{}' ${url}`, { sender: "cf" })).stdout).toContain("content-type must be multipart/form-data");
  expect((await run(UPLOAD, { worker: "web" })).stderr).toContain("covers only the Worker");
  // The gate parses what is not an upload whole, so that is held to less.
  const deploy = `curl -s -H "Content-Type: application/json" -d @a.json ${API}/workers/scripts/api/deployments`;
  const big = await run(`printf '%06000000d' 1 > a.json; ${deploy}`);
  expect(big.stdout).toContain("at most 5242880 bytes");
  expect(cloudflare.sent).toEqual([]);
});

test("an upload with a file too large to compare names it on the card", async () => {
  const large = `printf '%0150000d' 1 | tr 0 '\\n' >> $OUT/lib/name.js\n`;
  const { submitted } = await run(uploadWith(ENV, large));
  const { description } = submitted[0]!;
  const cut = description.fields!.filter((field) => "truncated" in field && field.truncated);
  expect(cut.map(({ label }) => label)).toEqual([expect.stringContaining("lib/name.js")]);
  expect(description).not.toHaveProperty("descriptionIsComplete");
});
