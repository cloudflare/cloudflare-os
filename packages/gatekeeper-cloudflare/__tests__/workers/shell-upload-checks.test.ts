/// <reference types="node" />
import { expect, test } from "vitest";
import {
  API,
  LIVE_VERSION,
  UPLOAD,
  approve,
  changes,
  cloudflare,
  run,
} from "./shell-setup";

test("an upload cannot replace a secret or a resource with a variable", async () => {
  for (const [name, type] of [["KEY", "secret_text"], ["CARTS", "kv_namespace"]]) {
    const { stderr, submitted } = await run(UPLOAD.replace("MODE=new", `${name}=new`));
    expect(stderr).toContain(`"${name}" is already a ${type} binding`);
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
    );
  const binding = { type: "json", name: "CONFIG", json };

  for (const [fields, problem] of [
    [{ bindings: [{ ...binding, force: true }] }, "bindings[0].force"],
    [{ bindings: [binding], annotations: { force: "x" } }, "annotations.force"],
    [{ bindings: [binding], force: true }, "force"],
    [{ bindings: [{ ...binding, json: "text" }] }, "bindings[0]"],
  ] as const) {
    const refused = await upload(fields);
    expect(refused.stdout).toContain(problem);
    expect(refused).toMatchObject({ submitted: [], files: 0 });
  }

  const queued = await upload({ bindings: [binding] });
  expect(queued.stdout).toContain("Queued for approval as action 1");
  expect(await approve(1)).toEqual({ applied: [1] });
  expect(JSON.parse(changes()[0]!.body).bindings).toContainEqual(binding);
});

test("curl does not upload a file that is missing or empty", async () => {
  const upload = (setup: string) =>
    run(
      `echo 'export default {}' > a.js; ${setup}; curl -sS ` +
        `-F 'metadata={"main_module":"a.js"};type=application/json' ` +
        `-F 'a.js=@a.js;type=application/javascript+module' ` +
        `-F 'page.txt=@page.txt;type=text/plain' ${API}/workers/scripts/api/versions`,
    );
  for (const setup of ["true", "touch page.txt"]) {
    const refused = await upload(setup);
    expect(refused.stderr).toContain('Not sent: "page.txt" is missing or empty');
    expect(refused).toMatchObject({ stdout: "", exitCode: 1, submitted: [], files: 0 });
  }
  expect((await upload("echo hi > page.txt")).submitted).toHaveLength(1);
});

test("upload-version can upload an empty file", async () => {
  const uploaded = await run(
    "echo 'export default {}' > a.js; touch page.txt; upload-version --worker api a.js page.txt",
  );
  expect(uploaded.submitted).toHaveLength(1);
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

const MAIN = "-F 'a.js=@a.js;type=application/javascript+module'";

const meta = (fields: object) =>
  `-F 'metadata=${JSON.stringify({ main_module: "a.js", ...fields })};type=application/json'`;

test.each([
  ["no files", meta({}), "no files"],
  ["no metadata", MAIN, 'one "metadata" part'],
  ["two metadata parts", `${MAIN} ${meta({})} ${meta({})}`, 'one "metadata" part'],
  ["the same file twice", `${MAIN} ${MAIN} ${meta({})}`, "more than once"],
  ["another field", `${MAIN} ${meta({})} -F 'force=true'`, 'cannot set "force"'],
  ["a name that differs from its file", `${MAIN} ${meta({})} -F 'b.js=@a.js;type=text/plain'`, "after its file"],
  ["a binary type", `${meta({})} -F 'a.js=@a.js;type=application/wasm'`, "has type"],
  ["a missing main module", `${MAIN} ${meta({ main_module: "b.js" })}`, "not one of the files"],
  ["migrations", `${MAIN} ${meta({ migrations: { new_tag: "v1" } })}`, "migrations"],
  ["exports", `${MAIN} ${meta({ exports: {} })}`, "cannot set exports"],
  ["a resource", `${MAIN} ${meta({ bindings: [{ type: "kv_namespace", name: "K", namespace_id: "x" }] })}`, "only set plain_text"],
  ["a hidden value", `${MAIN} ${meta({ bindings: [{ type: "plain_text", name: "MODE", text: "[hidden]" }] })}`, "stands for a value that is not shown"],
  ["another binding's field", `${MAIN} ${meta({ bindings: [{ type: "plain_text", name: "X", text: "x", service: "web" }] })}`, "cannot set bindings[0].service"],
  ["one variable twice", `${MAIN} ${meta({ bindings: [1, 2].map((n) => ({ type: "plain_text", name: "X", text: `${n}` })) })}`, "more than once"],
])("an upload with %s is refused", async (_, args, message) => {
  const result = await run(`echo 1 > a.js; curl -s ${args} ${API}/workers/scripts/api/versions`);
  expect(JSON.parse(result.stdout).errors[0].message).toContain(message);
  expect(result).toMatchObject({ submitted: [], files: 0 });
  expect(changes()).toEqual([]);
});

test("an upload has to be a form, stay in its Worker, and fit the limit", async () => {
  const url = `${API}/workers/scripts/api/versions`;
  expect((await run(`curl -s -X POST -d '{}' ${url}`)).stdout).toContain("takes a form");
  expect((await run(UPLOAD, { worker: "web" })).stderr).toContain('covers only the Worker "web"');
  const big = await run(
    `printf '%06000000d' 1 > a.js; curl -s ${MAIN} ${meta({})} ${url}`,
  );
  expect(big.stdout).toContain("at most 5242880 bytes");
  expect(cloudflare.sent).toEqual([]);
});

test("upload-version adds up its files and settings before it reads any", async () => {
  const upload = "upload-version --worker api";
  // A folder cannot be read as a file, so reading before adding up would fail with that instead.
  const files = await run(`printf '%3000000s' > a.js; cp a.js b.js; mkdir c; ${upload} a.js b.js c`);
  // Together with the settings, one byte too many or more.
  const settings = await run(`printf '%5242800s' > a.js; ${upload} --var A=${"x".repeat(80)} a.js`);
  for (const refused of [files, settings]) {
    expect(refused).toMatchObject({ exitCode: 1, gateCalls: 0 });
    expect(refused.stderr).toContain("an upload can hold at most 5242880 bytes");
  }
});

test("an upload with a file too large to compare names it on the card", async () => {
  const large = `printf '%0150000d' 1 | tr 0 '\\n' >> lib/name.js; upload-version`;
  const { submitted } = await run(UPLOAD.replace("upload-version", large));
  const { description } = submitted[0]!;
  const cut = description.fields!.filter((field) => "truncated" in field && field.truncated);
  expect(cut.map(({ label }) => label)).toEqual([expect.stringContaining("lib/name.js")]);
  expect(description).not.toHaveProperty("descriptionIsComplete");
});
