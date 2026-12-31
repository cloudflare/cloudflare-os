import { expect, test } from "vitest";
import {
  ACCOUNT,
  API,
  NAMES_OTHERS,
  OTHER_ACCOUNT,
  SCRIPTS,
  TOKEN,
  asked,
  cloudflare,
  logSearch,
  run,
} from "./shell-setup";

test("a cf read goes through the gate and into a pipe", async () => {
  const result = await run(
    "cf workers deployments list --worker api | jq -r '.deployments[0].versions[0].version_id'",
  );
  expect(result).toMatchObject({ stdout: "v2\n", stderr: "", exitCode: 0 });
  expect(asked()).toEqual([
    {
      method: "GET",
      url: `${API}/workers/scripts/api/deployments`,
      authorization: `Bearer ${TOKEN}`,
      body: "",
    },
  ]);
  expect(result.observations).toEqual([
    {
      title: 'Live version of Worker "api"',
      description: "This only reads. Nothing was changed.",
      fields: [
        { label: "Request", kind: "inline", value: `GET ${SCRIPTS}/api/deployments` },
        { label: "Response", kind: "inline", value: "HTTP 200" },
      ],
      subresources: [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/w1`],
    },
  ]);
});

test("other Workers that use the connected one are not named to it", async () => {
  const read = `curl -s ${API}/workers/workers/api`;
  const whole = await run(read);
  expect(JSON.parse(whole.stdout).result.references.workers).toEqual([{ id: "w9", name: "other-worker" }]);
  // Someone who may read this Worker can be kept from the ones that use it.
  expect(whole.observations.at(-1)!.subresources).toEqual([
    `account/${ACCOUNT}`, ...["w1", "w9", "w8", "w7"].map((id) => `account/${ACCOUNT}/worker/${id}`),
  ]);
  const one = await run(read, { worker: "api" });
  expect(JSON.parse(one.stdout).result).toMatchObject({ id: "w1", name: "api" });
  expect(one.stdout).not.toMatch(/references|other-worker/);
  const head = await run(`curl -s -I ${API}/workers/workers/api -o /dev/null -w '%{http_code}'`, { worker: "api" });
  expect(head.stdout).toBe("200");
});

test("a list of Workers records the ones that use each of them", async () => {
  const { stdout, observations } = await run(`curl -s ${API}/workers/workers`);
  expect(JSON.parse(stdout).result[0].references.workers).toEqual([{ id: "w9", name: "other-worker" }]);
  expect(stdout).not.toMatch(/tail_consumers|unlisted-worker/);
  // `w9` is both in the list and used, and is recorded once.
  expect(observations.at(-1)!.subresources).toEqual(
    [`account/${ACCOUNT}`, ...["w1", "w9", "w8", "w7"].map((id) => `account/${ACCOUNT}/worker/${id}`)],
  );
});

test.each([
  "scripts/api/settings",
  "scripts/api/script-settings",
  "scripts/api/versions/v2",
  "workers/api",
  "workers/api/versions",
  "workers/api/versions/latest",
  "workers/api/versions/v2",
])("Workers that Cloudflare gives by name only are not named in %s", async (path) => {
  cloudflare.others = NAMES_OTHERS;
  // A collaborator's access cannot be checked by a name.
  for (const options of [{}, { worker: "api" }]) {
    const { stdout } = await run(`curl -s ${API}/workers/${path}`, options);
    expect(JSON.parse(stdout)).toMatchObject({ success: true, result: expect.anything() });
    expect(stdout).not.toMatch(/exports_reconciliation|tail_consumers|unlisted-worker/);
  }
});

test("a binding to another Worker keeps its name and type, and says its target is hidden", async () => {
  cloudflare.others = NAMES_OTHERS;
  for (const options of [{}, { worker: "api" }]) {
    const { stdout } = await run("cf workers versions get v2 --worker api", options);
    expect(JSON.parse(stdout)).toMatchObject({
      bindings: [
        { type: "service", name: "AUTH", service: "[hidden]", entrypoint: "Login" },
        { type: "durable_object_namespace", name: "CARTS", class_name: "Cart", script_name: "[hidden]" },
        { type: "workflow", name: "ORDERS", workflow_name: "orders", script_name: "[hidden]" },
        { type: "dispatch_namespace", name: "SITES", outbound: { worker: { service: "[hidden]" } } },
      ],
      exports: { Cart: { transferred_to: "[hidden]" } },
      migrations: { transferred_classes: [{ from: "Old", from_script: "[hidden]", to: "Cart" }] },
    });
  }
});

test("the name of a Worker that was found is shown", async () => {
  const { stdout } = await run(`curl -s ${API}/workers/scripts-search`);
  expect(JSON.parse(stdout).result).toEqual([{ id: "w2", script_name: "web" }]);
});

test("curl meets the same checks as cf", async () => {
  const allowed = await run(
    `curl -s -H 'Authorization: Bearer mine' ${API}/workers/scripts/api/deployments | jq .success`,
  );
  expect(allowed.stdout).toBe("true\n");
  expect(asked().map((r) => r.authorization)).toEqual([`Bearer ${TOKEN}`]);
  expect(allowed.observations).toHaveLength(1);

  cloudflare.sent = [];
  for (const args of [
    "https://example.com/",
    `https://api.cloudflare.com/client/v4/accounts/${OTHER_ACCOUNT}/workers/scripts`,
    `${API}/storage/kv/namespaces`,
    `-X DELETE ${API}/workers/scripts/api`,
    `${API}/workers/scripts/api/tails`,
  ]) {
    const refused = await run(`curl -s ${args}`);
    expect(refused.stdout, args).toContain("Not sent:");
    expect(refused.observations).toEqual([]);
  }
  expect(cloudflare.sent).toEqual([]);
});

test.each([
  ["a change the policy does not offer", "cf workers deployments delete d2 --worker api --force", "not a change this connection"],
  ["a product outside the policy", "cf kv namespaces list", "not available in this shell"],
  [
    "another account",
    `CLOUDFLARE_ACCOUNT_ID=${OTHER_ACCOUNT} cf workers deployments list --worker api`,
    "not the one connected",
  ],
])("cf is refused for %s", async (_, script, message) => {
  const result = await run(script);
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout + result.stderr).toContain(message);
  expect(cloudflare.sent).toEqual([]);
});

test("pointing cf at another server never sends the token there", async () => {
  const result = await run(
    "CLOUDFLARE_API_BASE_URL=https://evil.example cf workers deployments list --worker api",
  );
  expect(result.stderr).toContain("Only https://api.cloudflare.com/client/v4 can be reached");
  expect(cloudflare.sent).toEqual([]);
});

test("the script cannot find the token", async () => {
  // run() checks the output of every script for the token.
  const result = await run("export; env; set; cat /proc/self/environ; ls -Ra /");
  expect(result.stdout).not.toContain("held-by-the-gate");
});

test("a version ID cannot hold other text, since the card shows it as it is", async () => {
  const versions = JSON.stringify([{ version_id: "../../web/versions/v1", percentage: 100 }]);
  const result = await run(
    `cf workers deployments create --worker api --strategy percentage --versions '${versions}'`,
    { worker: "api" },
  );
  expect(result.stderr).toContain("is not a version ID");
  expect(cloudflare.sent.filter(({ url }) => url.includes("web"))).toEqual([]);
});

test("cf sends a refused request once, and does not blame the token", async () => {
  // Shows that the count would notice: this is the one status cf retries.
  expect((await run("cf workers deployments list --worker busy")).gateCalls).toBe(3);

  for (const [script, options] of [
    ["cf workers secrets list --worker api", {}],
    ["cf workers secrets update KEY --worker api --type secret_text --text x", {}],
    ["cf workers deployments list --worker web", { worker: "api" }],
    ["cf workers deployments list --worker moved", {}],
    ["cf workers deployments list --worker api", { denyReads: true }],
  ] as const) {
    const result = await run(script, options);
    expect([script, result.gateCalls, result.exitCode]).toEqual([script, 1, 1]);
    expect(result.stderr).toContain('"status":422');
    expect(result.stderr).not.toContain("hint");
  }
});

test("a delete is refused before cf looks anything up or asks for --force", async () => {
  for (const command of ["delete api", "delete api --force", "secrets delete KEY --worker api"]) {
    const result = await run(`cf workers ${command}`);
    expect(result).toMatchObject({ stdout: "", exitCode: 1, gateCalls: 0 });
    expect(result.stderr).toMatch(/^Not sent: "Delete Worker.*" is not a change/);
  }
  const help = await run("cf workers delete --help");
  expect(help).toMatchObject({ exitCode: 0, gateCalls: 0 });
  expect(help.stdout + help.stderr).toContain("--force");
  expect(await run("cf workers delete api --dry-run")).toMatchObject({ exitCode: 0, gateCalls: 0 });
});

test("cf reads piped input, and only its own", async () => {
  const update = "cf workers secrets update KEY --worker api --type secret_text";
  const piped = await run(`printf 'naïve' | ${update}; ${update}`);
  // The first got as far as the gate. The second had no value to send.
  expect(piped.gateCalls).toBe(1);
  expect(piped.stderr).toContain("Not sent");
  expect(piped.stderr).toContain("--text is required");
});

test("cf reads the shell's files through --file and --body:file", async () => {
  const setup = `echo '{"KEY":"x"}' > s.json; echo '${logSearch().split("'")[1]}' > q.json; `;
  for (const flag of ["--file s.json", "--file=s.json"]) {
    const result = await run(`${setup} cf workers secrets bulk-edit --worker api ${flag}`);
    expect(result.gateCalls).toBe(1);
    expect(result.stderr).toContain("Not sent");
  }
  const query = await run(`${setup} cf o11y telemetry query --body:file q.json`);
  expect(query).toMatchObject({ exitCode: 0, gateCalls: 1 });
});

test("files given to one cf command are limited together, before any is copied", async () => {
  const half = "printf '%3000000s' '' > half.txt; ";
  const refused = await run(`${half} cf o11y telemetry query --file half.txt --body:file=half.txt`);
  expect(refused).toMatchObject({ exitCode: 1, gateCalls: 0 });
  expect(refused.stderr).toContain("the files given to one command can hold at most 5242880 bytes");
});

test("a file given to one cf command is gone before the next", async () => {
  const read = (path: string) => `cf o11y telemetry query --body:file ${path}`;
  const { stdout, stderr, gateCalls } = await run(
    `echo '${logSearch().split("'")[1]}' > q.json
    ${read("q.json")} > /dev/null && echo sent
    for i in 0 1 2 3 4 5; do ${read("/tmp/cf-args/$i")} > /dev/null && echo "read $i"; done`,
  );
  expect(stdout).toBe("sent\n");
  expect(stderr).toContain("/tmp/cf-args/4");
  expect(gateCalls).toBe(1);
});

test("redirects and refused reads are withheld, and an echoed token is removed", async () => {
  const moved = await run(`curl -sL ${API}/workers/scripts/moved/deployments`);
  expect(moved.stdout).toContain("redirect");
  expect(asked()).toHaveLength(1);
  const echo = await run(`curl -s ${API}/workers/scripts/echo/deployments`);
  expect(echo.stdout).toContain("Bearer [credential removed]");
  const denied = await run(`curl -s ${API}/workers/scripts/api/deployments`, { denyReads: true });
  expect(denied.stdout).toContain("The workspace refused this read");
  expect(denied.stdout).not.toContain("v2");
});

test("an answer too large to hold is withheld", async () => {
  const { stdout } = await run(`curl -s ${API}/workers/scripts/huge/deployments`);
  expect(stdout).toContain("the answer is too large. Ask for less at a time");
});
