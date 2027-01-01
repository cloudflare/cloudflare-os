import { expect, test } from "vitest";
import {
  ACCOUNT,
  API,
  CODE,
  ROLLBACK,
  TELEMETRY,
  cloudflare,
  equals,
  logSearch,
  run, } from "./shell-setup";

test("a Worker created under a deleted one's name is not the connected one", async () => {
  cloudflare.permanentId = "w2";
  const read = await run("cf workers deployments list --worker api", { worker: "api" });
  expect(read.exitCode).not.toBe(0);
  expect(read.stdout).not.toContain("d2");
  expect(read.stdout + read.stderr).toContain("was replaced by another one with its name");
  const write = await run(ROLLBACK, { worker: "api" });
  expect(write.stderr).toContain("Not sent: The Worker");
  expect(write.submitted).toEqual([]);
});

test("code is withheld when its Worker is replaced while it is read", async () => {
  cloudflare.replacedByRead = true;
  const { stdout, observations } = await run(`curl -s ${API}/workers/scripts/api/content/v2`);
  expect(stdout).toContain("was replaced");
  expect(stdout).not.toContain("Response");
  expect(observations).toHaveLength(1);
});

test("what the gate asks Cloudflare by itself counts toward a script's requests", async () => {
  cloudflare.logs = { count: 0, events: [] };
  const filters = Array.from({ length: 20 }, (_, i) => equals(`field-${i}`));
  const search = logSearch(filters).replace("cf o11y telemetry query --body", "");
  const { stdout } = await run(`
    for i in $(seq 1 16); do
      curl -s -X POST -H 'content-type: application/json' https://api.cloudflare.com${TELEMETRY}/query -d ${search}
    done`);
  // Without counting them, the 16 searches would send 336. The last few may still be on their way.
  expect(cloudflare.sent.length).toBeGreaterThan(290);
  expect(cloudflare.sent.length).toBeLessThanOrEqual(300);
  expect(stdout).toContain("used up its 300 requests");
});

test("a connection to one Worker cannot read the others or the account", async () => {
  const own = await run("cf workers deployments list --worker api", { worker: "api" });
  expect(own.exitCode).toBe(0);
  expect(own.observations[0].subresources).toEqual([`account/${ACCOUNT}/worker/w1`]);
  cloudflare.sent = [];
  const other = await run("cf workers deployments list --worker web", { worker: "api" });
  const account = await run(`curl -s ${API}/workers/scripts`, { worker: "api" });
  expect(other.exitCode).not.toBe(0);
  expect(account.stdout).toContain("reads the whole account");
  expect(cloudflare.sent).toEqual([]);
});

test("a connection to one Worker can read it by the permanent ID it is shown", async () => {
  const shown = await run(`curl -s ${API}/workers/workers/api`, { worker: "api" });
  const { id } = JSON.parse(shown.stdout).result;
  expect(id).toBe("w1");
  for (const script of [
    `cf workers versions list --worker-id ${id}`,
    `curl -sf ${API}/workers/workers/${id}`,
    `curl -sf ${API}/workers/workers/${id}/versions/latest`,
    `curl -sf '${API}/workers/workers/${id}/versions/v2?include=modules'`,
  ]) {
    const read = await run(script, { worker: "api" });
    expect(read, script).toMatchObject({ exitCode: 0, submitted: [] });
    const [observation, ...more] = read.observations;
    expect(more).toEqual([]);
    expect(observation!.title).toContain('of Worker "api"');
    // The same as by name: the code of a version is for those who may see the code.
    expect(observation!.subresources).toContain(`account/${ACCOUNT}/worker/${id}`);
  }
});

test("an ID opens nothing else to a connection to one Worker", async () => {
  for (const path of [
    // Another Worker's ID, and one that only looks like its own.
    "workers/w9/versions",
    "workers/W1/versions",
    // These paths take a name, which another Worker could have that is this one's ID.
    "scripts/w1/deployments",
    "scripts/w1/content/v2",
  ]) {
    const read = await run(`curl -s ${API}/workers/${path}`, { worker: "api" });
    expect(read.stdout, path).toContain('covers only the Worker \\"api\\"');
    expect(read.observations).toEqual([]);
  }
  const write = await run(ROLLBACK.replaceAll("api", "w1"), { worker: "api" });
  expect(write.submitted).toEqual([]);
  expect(cloudflare.sent).toEqual([]);
});

test("the connected ID is refused once it leads to another Worker", async () => {
  cloudflare.permanentId = "w2";
  const read = await run(`curl -s ${API}/workers/workers/w1/versions`, { worker: "api" });
  expect(read.stdout).toContain("was replaced by another one");
  expect(read.stdout).not.toContain("bindings");
  expect(cloudflare.sent.map(({ url }) => url)).toEqual([`${API}/workers/workers/w1`]);
});

test("cf can search its commands and show a request schema", async () => {
  const search = await run("cf cli search 'list worker deployments'");
  expect(search).toMatchObject({ exitCode: 0, stderr: "" });
  expect(search.stdout).toContain("cf workers deployments list");
  const schema = await run("cf schema workers deployments create");
  expect(schema.exitCode).toBe(0);
  expect(schema.stdout).toContain("/workers/scripts/{script_name}/deployments");
  expect(cloudflare.sent).toEqual([]);
});

test("a syntax error stops the script before its first command", async () => {
  const result = await run("cf workers deployments list --worker api\nif true; then echo hi");
  expect(result.exitCode).toBe(2);
  expect(result.stderr).toContain("syntax error");
  expect(cloudflare.sent).toEqual([]);
});

test("a command outside the connection is refused by the gate, in `cf`'s own words", async () => {
  const { stderr } = await run("cf kv namespaces list");
  expect(stderr).toContain("Not sent: ");
  expect(cloudflare.sent).toEqual([]);
});

test("what `cf` reads before an upload names no other Worker, and holds no secret", async () => {
  const { stdout, observations } = await run(
    `for path in services/api scripts/api/secrets; do curl -s ${API}/workers/$path; echo; done`,
  );
  expect(stdout.trim().split("\n").map((line) => JSON.parse(line).result)).toEqual([
    { default_environment: { environment: "production", script: { tag: "w1", last_deployed_from: "cf_cli" } } },
    [{ name: "KEY", type: "secret_text", text: "[hidden]" }],
  ]);
  const seen = [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/w1`];
  expect(observations.map(({ subresources }) => subresources)).toEqual([seen, seen]);
  const other = await run(`curl -s ${API}/workers/services/api`, { worker: "web" });
  expect(other.stdout).toContain("covers only the Worker");
});

test("values that could be credentials are hidden, and their names are not", async () => {
  const result = await run("cf workers versions list --worker-id api");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).not.toMatch(/value-\d/);
  const [version] = JSON.parse(result.stdout);
  expect(version.bindings).toEqual([
    { type: "plain_text", name: "MODE", text: "[hidden]" },
    { type: "json", name: "CONFIG", json: "[hidden]" },
    { type: "secret_text", name: "KEY", text: "[hidden]" },
  ]);
  const head = await run(`curl -s -I ${API}/workers/workers/api/versions -o /dev/null -w '%{http_code}'`);
  expect(head.stdout).toMatch(/200$/);
});

test("an answer that cannot be checked for credentials is withheld", async () => {
  const result = await run(`curl -s ${API}/workers/scripts/garbled/settings`);
  expect(result.stdout).toContain("did not answer with JSON, so it was withheld");
  expect(result.stdout).not.toContain("value-5");
});

test("source code can be read, without the values of variables", async () => {
  const own = `account/${ACCOUNT}`;
  const result = await run(`
    cf workers versions get v2 --worker api --include modules > version.json
    jq -r '.modules[] | select(.name == "main.js") | .content_base64' version.json | base64 -d
    jq -c '[.bindings[], .env.MODE] | map(.text // empty)' version.json
  `);
  expect(result).toMatchObject({ stdout: `${CODE}["[hidden]","[hidden]"]\n`, exitCode: 0 });
  expect(result.observations).toMatchObject([
    { title: 'Source code of Worker "api"', subresources: [own, `${own}/worker/w1`, `${own}/source/w1`] },
  ]);

  const raw = await run(`curl -s ${API}/workers/scripts/api/content/v2`, { worker: "api" });
  expect(raw.stdout).toBe(CODE);
  expect(raw.observations.map((o) => o.subresources)).toEqual([
    [`${own}/worker/w1`, `${own}/source/w1`],
  ]);
});

test("the latest version without its code does not need code access, but one by its ID does", async () => {
  const byId = await run("cf workers versions get v2 --worker api");
  expect(byId.observations).toMatchObject([
    { title: 'A version of Worker "api"', subresources: [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/w1`, `account/${ACCOUNT}/source/w1`] },
  ]);
  const result = await run(`
    curl -s ${API}/workers/workers/api/versions/latest
    cf workers versions list --worker-id api
    ${logSearch([])}`);
  expect(result.stdout).toContain("old.js");
  expect(result.observations.length).toBeGreaterThan(2);
  for (const { subresources } of result.observations) expect(subresources!.join()).not.toContain("source");
  expect(result.observations[0]!.title).toBe('A version of Worker "api"');
});

test("reading code stays inside the connection, and a failed read does not need code access", async () => {
  const other = await run(`curl -s ${API}/workers/scripts/api/content/v2`, { worker: "web" });
  expect(other.stdout).toContain("covers only the Worker");
  expect(cloudflare.sent).toEqual([]);
  const typo = await run(`curl -s ${API}/workers/scripts/typo/content/v2`);
  expect(typo.stdout).toContain("not found");
  expect(typo.observations.map((o) => o.subresources)).toEqual([[`account/${ACCOUNT}`]]);
});

test("a read is recorded as every Worker it showed, by permanent ID", async () => {
  const own = `account/${ACCOUNT}`;
  const [api, web] = [`${own}/worker/w1`, `${own}/worker/w2`];
  const { observations } = await run(`
    curl -s ${API}/workers/workers/api
    curl -s ${API}/workers/scripts/api/deployments
    curl -s ${API}/workers/workers
    curl -s ${API}/workers/scripts
    curl -s ${API}/workers/scripts-search?name=web
    curl -sI ${API}/workers/scripts
    curl -s ${API}/workers/scripts/api/deployments/gone
    curl -s ${API}/workers/scripts/api/versions/gone
    curl -s ${API}/workers/scripts/typo/deployments
    ${logSearch()}
    curl -s ${API}/workers/observability/issues`);
  const usesApi = ["w9", "w8", "w7"].map((id) => `${own}/worker/${id}`);
  expect(observations.map((o) => o.subresources)).toEqual([
    [own, api, ...usesApi],
    [own, api],
    [own, api, ...usesApi],
    [own, api, web],
    [own, web],
    // The gate has no HEAD, so this counts as the list it is about.
    [own, api, web],
    // An error can describe the Worker, but shows no code.
    [own, api],
    [own, api],
    [own],
    [own, `${own}/telemetry/workers`],
    [own, `${own}/telemetry/workers`],
  ]);
});

test("a list that does not say which Workers it holds is withheld", async () => {
  cloudflare.scripts = [{ id: "api", tag: "w1" }, { id: "secret-worker" }];
  const { stdout } = await run(`curl -s ${API}/workers/scripts`);
  expect(stdout).toContain("could not be told, so it was withheld");
  expect(stdout).not.toContain("secret-worker");
});

test("the values of preview variables are hidden", async () => {
  const { stdout } = await run(`curl -s ${API}/workers/workers/api`);
  expect(JSON.parse(stdout).result.previews_base_config.env.KEY).toEqual("[hidden]");
});

const FORM =
  `-F 'metadata={"main_module":"a.js"};type=application/json' ` +
  `-F 'a.js=@a.js;type=application/javascript+module'`;

test.each([
  ["a rollback", ROLLBACK.replace("--worker api", "--worker w1")],
  ["an upload", `echo 1 > a.js; curl -sS ${FORM} ${API}/workers/scripts/w1/versions >&2`],
])("%s for a name that is another Worker's ID is refused", async (_, script) => {
  const refused = await run(script, { sender: "cf" });
  expect(refused.stderr).toContain("Not sent: No Worker has that name");
  expect(refused.submitted).toEqual([]);
  expect(cloudflare.sent.some(({ url }) => url.includes("/scripts/api/"))).toBe(false);
});

test("a Worker's name is matched however the URL spells it", async () => {
  const body = JSON.stringify({ strategy: "percentage", versions: [{ version_id: "v1", percentage: 100 }] });
  const { submitted } = await run(`curl -s -X POST -d '${body}' ${API}/workers/scripts/%61pi/deployments`);
  expect(submitted).toHaveLength(1);
});
