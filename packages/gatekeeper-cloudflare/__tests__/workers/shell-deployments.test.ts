import { expect, test } from "vitest";
import {
  ACCOUNT,
  API,
  DEPLOYMENTS,
  LIVE_VERSION,
  OLD_VERSION,
  ROLLBACK,
  TOKEN,
  approve,
  changes,
  cloudflare,
  reject,
  run,
  CF,
} from "./shell-setup";

test("a rollback is queued, then sent once, exactly as approved", async () => {
  const queued = await run(`${ROLLBACK} && echo deployed`);
  expect(queued.exitCode).toBe(1);
  expect(queued.stdout).not.toContain("deployed");
  expect(queued.stderr).toContain("Queued for approval as action 1, and not sent yet");
  expect(queued.stderr).not.toContain("token permissions");
  expect(changes()).toEqual([]);
  // The card says which version is live, so the workspace checks who may see it.
  expect(queued.observations).toMatchObject([
    { title: 'What is live in Worker "api", to check a change', subresources: [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/w1`] },
  ]);

  const url = `${API}/workers/scripts/api/deployments`;
  const body = { strategy: "percentage", versions: [{ version_id: "v1", percentage: 100 }] };
  expect(queued.submitted).toEqual([
    {
      id: 1,
      description: {
        title: 'Change the live version of Worker "api" to v1',
        description: "Approving this changes which version visitors get, right away.",
        fields: [
          { label: "Live now", kind: "list", items: ["100% to version v2"] },
          { label: "Live after approval", kind: "list", items: ["100% to version v1"] },
          {
            label: "Bindings removed: visitors' version will not have these",
            kind: "list",
            items: ["CARTS (kv_namespace)", "MODE (plain_text)"],
          },
          {
            label: "What the version brings",
            kind: "text",
            value: expect.stringMatching(/secrets, variables and settings.*cannot be detected/),
          },
          { label: "Exact request, sent once", kind: "inline", value: `POST ${url}` },
          { label: "Request body", kind: "json", value: JSON.stringify(body, null, 2) },
        ],
        descriptionIsComplete: true,
        implementsRevert: false,
        awaitDecision: true,
        autoApprovable: false,
        actionKind: { tag: "create-worker-deployment", label: "Deploy or roll back a Worker" },
      },
    },
  ]);

  const again = await run(ROLLBACK);
  expect(again.stderr).toContain("Already queued for approval as action 1");
  expect(again.submitted).toHaveLength(1);

  expect(await approve(1)).toEqual({ applied: [1] });
  expect(await approve(1)).toEqual({ applied: [1] });
  expect(changes()).toEqual([
    { method: "POST", url, authorization: `Bearer ${TOKEN}`, client: CF, body: JSON.stringify(body) },
  ]);
});

test.each([
  [{ mode: "deferred", max_delay: 86_400 }, "for up to 24 hours after"],
  [{ mode: "deferred", max_delay: 5400 }, "for up to 90 minutes after"],
  [{ mode: "deferred", max_delay: 1 }, "for up to 1 second after"],
  [{ mode: "deferred", max_delay: 0 }, "for up to 0 seconds after"],
  [{ mode: "deferred", max_delay: null }, "for up to Cloudflare's default maximum delay after"],
  [{ mode: "deferred" }, "for up to Cloudflare's default maximum delay after"],
  [{ mode: "immediate" }, undefined],
  [null, undefined],
])("the card says when Durable Objects keep their old code: %j", async (strategy, expected) => {
  const versions = [{ version_id: "v1", percentage: 100 }];
  const body = JSON.stringify({ strategy: "percentage", versions, code_update_strategy: strategy });
  const { submitted } = await run(`curl -s -X POST -d '${body}' ${API}/workers/scripts/api/deployments`);
  expect(submitted).toHaveLength(1);
  const fields = submitted[0].description.fields as { label: string; value: unknown }[];
  const about = fields.find(({ label }) => label === "Durable Objects");
  if (expected === undefined) expect(about).toBeUndefined();
  else expect(about!.value).toContain(expected);
});

const HAS_MIGRATIONS = "Version v1 has Durable Object migrations";
const NEVER_DEPLOYED = "version v1 does not look like it was ever deployed";
const half = (version_id: string) => ({ version_id, percentage: 50 });
const SPLIT = [{ id: "d3", versions: [half("v2"), half("v3")] }];

test.each<[string, object, object, object[], string]>([
  ["shows migrations", { migrations: { deleted_classes: ["Room"] } }, {}, DEPLOYMENTS, HAS_MIGRATIONS],
  ["shows migrations in steps", { migrations: { steps: [{ new_classes: ["Room"] }] } }, {}, DEPLOYMENTS, HAS_MIGRATIONS],
  ["shows migrations and nothing is live", { migrations: { new_tag: "m2" } }, {}, [], HAS_MIGRATIONS],
  [
    "shows migrations and was deployed",
    { migrations: { new_tag: "m2" }, migration_tag: "m2" },
    { migration_tag: "m1" },
    DEPLOYMENTS,
    HAS_MIGRATIONS,
  ],
  ["has no tag and the live one has", {}, { migration_tag: "m1" }, DEPLOYMENTS, NEVER_DEPLOYED],
  ["has no tag and one of two live ones has", {}, {}, SPLIT, NEVER_DEPLOYED],
])("a version that %s cannot go live from here", async (_, target, live, deployments, reason) => {
  cloudflare.oldVersion = { ...OLD_VERSION, ...target };
  cloudflare.liveVersion = { ...LIVE_VERSION, ...live };
  cloudflare.deployments = deployments;
  const refused = await run(ROLLBACK);
  expect(refused.exitCode).toBe(1);
  expect(refused.stderr).toContain(reason);
  expect(refused.stderr).toContain("Migrations can delete stored data");
  expect(refused.submitted).toEqual([]);
  expect(changes()).toEqual([]);
});

test.each<[string, object, object]>([
  ["was deployed before", { migration_tag: "m1" }, { migration_tag: "m2" }],
  ["lists no migrations", { migrations: { steps: [], deleted_classes: [] } }, {}],
  ["is of a Worker without Durable Objects", {}, {}],
])("a version that %s can go live", async (_, target, live) => {
  cloudflare.oldVersion = { ...OLD_VERSION, ...target };
  cloudflare.liveVersion = { ...LIVE_VERSION, ...live };
  expect((await run(ROLLBACK)).submitted).toHaveLength(1);
});

const TEXT = { type: "secret_text", name: "KEY" };
const SIGN = {
  type: "secret_key",
  name: "SIGN",
  format: "raw",
  algorithm: { name: "HMAC", hash: "SHA-256" },
  usages: ["sign", "verify"],
};
const STORED = { type: "secrets_store_secret", name: "STORED", store_id: "s1", secret_name: "db" };

test.each<[string, object[], object, string]>([
  ["lacks a secret", [SIGN, STORED], {}, 'remove the live secret "KEY"'],
  ["lacks a key", [TEXT, STORED], {}, 'remove the live secret "SIGN"'],
  ["lacks a stored secret", [TEXT, SIGN], {}, 'remove the live secret "STORED"'],
  ["has a variable instead", [{ type: "plain_text", name: "KEY", text: "value-9" }, SIGN, STORED], {}, 'change the live secret "KEY"'],
  ["has a key of another algorithm", [TEXT, { ...SIGN, algorithm: { name: "HMAC", hash: "SHA-1" } }, STORED], {}, 'change the live secret "SIGN"'],
  ["has a key of another format", [TEXT, { ...SIGN, format: "jwk" }, STORED], {}, 'change the live secret "SIGN"'],
  ["has a key of other uses", [TEXT, { ...SIGN, usages: ["sign"] }, STORED], {}, 'change the live secret "SIGN"'],
  ["uses another store", [TEXT, SIGN, { ...STORED, store_id: "s2" }], {}, 'change the live secret "STORED"'],
  ["uses another stored secret", [TEXT, SIGN, { ...STORED, secret_name: "old" }], {}, 'change the live secret "STORED"'],
  ["lacks two", [TEXT], {}, 'remove the live secret "SIGN" and remove the live secret "STORED"'],
  ["lacks one that only `env` lists", [TEXT, SIGN, STORED], { env: { ONLY: { type: "secret_text" } } }, 'remove the live secret "ONLY"'],
])("a version that %s cannot go live from here", async (_, bindings, live, reason) => {
  cloudflare.oldVersion = { ...OLD_VERSION, bindings };
  cloudflare.liveVersion = { ...LIVE_VERSION, bindings: [TEXT, SIGN, STORED], ...live };
  const refused = await run(ROLLBACK);
  expect(refused.exitCode).toBe(1);
  // `cf` prints its errors as JSON.
  expect(refused.stderr.replaceAll("\\", "")).toContain(
    `Deploying version v1 would ${reason}, and the user could not see that`,
  );
  expect(refused.stderr).not.toContain("value-");
  expect(refused.submitted).toEqual([]);
  expect(changes()).toEqual([]);
});

test("a secret that only one of two live versions has is kept from being removed", async () => {
  // The other live one, v3, has only the secret that this one has too.
  cloudflare.deployments = SPLIT;
  cloudflare.liveVersion = { ...LIVE_VERSION, bindings: [TEXT, SIGN] };
  cloudflare.oldVersion = { ...OLD_VERSION, migration_tag: "m1" };
  const refused = await run(ROLLBACK);
  expect(refused.stderr.replaceAll("\\", "")).toContain('would remove the live secret "SIGN", and');
  expect(refused.submitted).toEqual([]);
});

/** The lists of bindings on a card. */
const listed = ([action]: { description: unknown }[]) => {
  const { fields } = action!.description as { fields: { label: string; items?: string[] }[] };
  const lists = fields.filter(({ label }) => label.startsWith("Bindings"));
  return Object.fromEntries(lists.map(({ label, items }) => [label, items]));
};
const LOST = "Bindings removed: visitors' version will not have these";

const MODE = { type: "plain_text", name: "MODE", text: "value-1" };
const CARTS = { type: "kv_namespace", name: "CARTS", namespace_id: "value-2" };
test.each<[string, object[], object[], object]>([
  ["loses", [], [MODE, CARTS], { [LOST]: ["CARTS (kv_namespace)", "MODE (plain_text)"] }],
  ["gains", [MODE, CARTS], [], { "Bindings added": ["CARTS (kv_namespace)", "MODE (plain_text)"] }],
  [
    "sees changed",
    [{ ...MODE, text: "value-3" }, { ...CARTS, namespace_id: "value-4" }],
    [MODE, CARTS],
    { "Bindings changed": ["CARTS (kv_namespace)", "MODE (plain_text)"] },
  ],
  [
    "sees become another type",
    [{ type: "json", name: "MODE", json: "value-1" }],
    [MODE],
    { "Bindings changed": ["MODE (json)"] },
  ],
  ["keeps", [CARTS, MODE], [MODE, CARTS], {}],
  [
    "sees put in another order",
    [{ type: "json", name: "REGIONS", json: ["us", "eu"] }],
    [{ type: "json", name: "REGIONS", json: ["eu", "us"] }],
    { "Bindings changed": ["REGIONS (json)"] },
  ],
  [
    "keeps with its fields in another order",
    [{ name: "RULES", json: [{ b: 1, a: 2 }], type: "json" }],
    [{ type: "json", name: "RULES", json: [{ a: 2, b: 1 }] }],
    {},
  ],
])("a deployment card names the bindings a visitor %s, without values", async (_, next, live, lists) => {
  cloudflare.oldVersion = { ...OLD_VERSION, bindings: next };
  cloudflare.liveVersion = { ...LIVE_VERSION, env: undefined, bindings: live };
  const { submitted } = await run(ROLLBACK);
  expect(listed(submitted)).toEqual(lists);
  expect(JSON.stringify(submitted)).not.toContain("value-");
});

test.each<[string, object[], object]>([
  ["loses", [], { [LOST]: ["CARTS (kv_namespace)"] }],
  ["gains", [CARTS], { "Bindings added": ["CARTS (kv_namespace)"] }],
])("a card names the binding that only some visitors %s", async (_, next, lists) => {
  // The other live one, v3, has no bindings but the secret.
  cloudflare.deployments = SPLIT;
  cloudflare.liveVersion = { ...LIVE_VERSION, env: undefined, bindings: [TEXT, CARTS] };
  cloudflare.oldVersion = { ...OLD_VERSION, migration_tag: "m1", bindings: [TEXT, ...next] };
  expect(listed((await run(ROLLBACK)).submitted)).toEqual(lists);
});

test("a version with the same secrets can go live, and its card names only the one it adds", async () => {
  cloudflare.liveVersion = { ...LIVE_VERSION, env: undefined, bindings: [TEXT, SIGN, STORED] };
  const reordered = { ...SIGN, algorithm: { hash: "SHA-256", name: "HMAC" }, usages: ["verify", "sign"] };
  const added = { type: "secret_text", name: "ADDED" };
  cloudflare.oldVersion = { ...OLD_VERSION, bindings: [STORED, reordered, TEXT, added] };
  const { submitted } = await run(ROLLBACK);
  expect(submitted).toHaveLength(1);
  expect(JSON.stringify(submitted)).toContain("cannot be detected");
  expect(listed(submitted)).toEqual({ "Bindings added": ["ADDED (secret_text)"] });
  expect(JSON.stringify(submitted)).not.toMatch(/KEY|SIGN|STORED/);
});

test.each([
  ["does not exist", undefined, "The Worker has no version v1."],
  ["is answered with another one", { ...OLD_VERSION, id: "v2" }, "could not be read"],
])("a version that %s is not queued", async (_, answer, why) => {
  cloudflare.oldVersion = answer;
  const refused = await run(ROLLBACK);
  expect(refused.stderr).toContain(why);
  expect(refused.submitted).toEqual([]);
});

test("a deployment card keeps no version's message, which would outlast access to the account", async () => {
  const read = await run("cf workers versions get v2 --worker api");
  expect(read.stdout).toContain("Cache lookups");
  const { submitted } = await run(ROLLBACK);
  expect(submitted).toHaveLength(1);
  expect(JSON.stringify(submitted)).not.toMatch(/Cache lookups|First|try/);
});

test("curl queues the same change, and one Worker's connection cannot queue another's", async () => {
  const post = `curl -s -X POST -d '{"strategy":"percentage","versions":[{"version_id":"v1","percentage":100}]}' ${API}/workers/scripts/api/deployments`;
  const other = await run(post, { worker: "web" });
  expect(other.stdout).toContain("covers only the Worker");
  expect(other.submitted).toEqual([]);
  const queued = await run(`${post} -w '%{http_code}'`);
  expect(queued.stdout).toContain('"success":false');
  expect(queued.stdout).toMatch(/422$/);
  expect(queued.submitted).toHaveLength(1);
  expect(changes()).toEqual([]);
});

test("a script that relies on curl -f stops at a queued change", async () => {
  const body = '{"strategy":"percentage","versions":[{"version_id":"v1","percentage":100}]}';
  const url = `${API}/workers/scripts/api/deployments`;
  const queued = await run(`curl -sf -X POST -d '${body}' ${url} && echo deployed`);
  expect(queued.exitCode).toBe(22);
  expect(queued.stdout).not.toContain("deployed");
  expect(queued.submitted).toHaveLength(1);
  expect(changes()).toEqual([]);
});

const IDS = "| jq -r '.deployments[].id'";

test("a waiting rollback is in no list, and asking again says it waits", async () => {
  const list = `cf workers deployments list --worker api ${IDS}`;
  expect((await run(`${ROLLBACK}\n${list}`)).stdout).toBe("d2\n");
  const again = await run(ROLLBACK);
  expect(again.stderr).toContain("Already queued for approval as action 1");
  expect(again.submitted).toHaveLength(1);
  expect(changes()).toEqual([]);
  expect(await approve(1)).toEqual({ applied: [1] });
  expect(changes()).toHaveLength(1);
});

test("a split is refused, and so is an entry the card could not show", async () => {
  const queue = (versions: unknown[]) =>
    run(
      `curl -s -X POST -d '${JSON.stringify({ strategy: "percentage", versions })}' ${API}/workers/scripts/api/deployments`,
    );
  const split = [
    { version_id: "v2", percentage: 90 },
    { version_id: "gone", percentage: 10 },
  ];
  for (const versions of [split, [{ version_id: "v1", percentage: 50 }], []]) {
    const { stdout, submitted } = await queue(versions);
    expect(stdout).toMatch(/Not sent: (A deployment here has to send 100%|versions must )/);
    expect(submitted).toEqual([]);
  }
  const { submitted } = await queue([{ version_id: "v3", percentage: 100 }]);
  expect(submitted[0].description.fields![1]).toMatchObject({
    items: ["100% to version v3"],
  });
  for (const odd of [{ version_id: "v1" }, { version_id: ["v1"], percentage: 10 }, null]) {
    const refused = await queue([split[0], odd]);
    expect(refused.stdout).toMatch(/json\/versions\/1.*: (required|type)/);
    expect(refused.submitted).toHaveLength(1);
  }
});

test("a rollback is not sent once something else is live, or the Worker was replaced", async () => {
  await run(ROLLBACK);
  cloudflare.deployments = [{ id: "d3", versions: [{ version_id: "v2", percentage: 100 }] }, ...DEPLOYMENTS];
  const older = await approve(1);
  expect(older).toMatchObject({ applied: [], failed: { retryable: false } });
  // Two requests can have the same title, so the error also says what this one would do.
  expect(older.failed!.message).toMatch(
    /^Request 1, "Change the live version of Worker "api" to v1" \([\d-]+ [\d:]+ UTC\), was not sent: what it was prepared against has changed since\. Deny this request before asking for another change\./,
  );
  await reject(1);
  await run(ROLLBACK);
  cloudflare.permanentId = "w2";
  expect((await approve(2)).failed!.message).toContain("was not sent");
  expect(changes()).toEqual([]);
});
