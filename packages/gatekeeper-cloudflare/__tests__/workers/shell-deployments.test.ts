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
    { title: "What is live, to prepare POST /accounts/{account_id}/workers/scripts/{script_name}/deployments", subresources: [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/w1`] },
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
    { method: "POST", url, authorization: `Bearer ${TOKEN}`, body: JSON.stringify(body) },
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

test("a version with the same secrets can go live, and its card names none of its bindings", async () => {
  cloudflare.liveVersion = { ...LIVE_VERSION, bindings: [TEXT, SIGN, STORED] };
  const reordered = { ...SIGN, algorithm: { hash: "SHA-256", name: "HMAC" }, usages: ["verify", "sign"] };
  const added = { type: "secret_text", name: "ADDED" };
  cloudflare.oldVersion = { ...OLD_VERSION, bindings: [STORED, reordered, TEXT, added] };
  const { submitted } = await run(ROLLBACK);
  expect(submitted).toHaveLength(1);
  expect(JSON.stringify(submitted)).toContain("cannot be detected");
  expect(JSON.stringify(submitted)).not.toMatch(/KEY|SIGN|STORED|ADDED|MODE|CARTS/);
});

test.each([
  ["does not exist", undefined],
  ["is answered with another one", { ...OLD_VERSION, id: "v2" }],
])("a version that %s is not queued", async (_, answer) => {
  cloudflare.oldVersion = answer;
  const refused = await run(ROLLBACK);
  expect(refused.stderr).toContain("The Worker has no version v1 that could be read");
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

test("a waiting rollback leads the list, and goes once it is decided", async () => {
  const list = `cf workers deployments list --worker api ${IDS}`;
  // The same script that queues it already sees it.
  const same = await run(`${ROLLBACK}\n${list}`);
  expect(same).toMatchObject({ stdout: "waiting-for-approval-1\nd2\n", exitCode: 0 });
  const seen = [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/w1`];
  expect(same.observations.map((o) => o.subresources)).toEqual([seen, seen]);

  const entry = JSON.parse(
    (await run("cf workers deployments list --worker api | jq '.deployments[0]'")).stdout,
  );
  expect(entry).toEqual({
    id: "waiting-for-approval-1",
    created_on: expect.stringMatching(/^\d{4}-.*Z$/),
    source: "api",
    strategy: "percentage",
    versions: [{ version_id: "v1", percentage: 100 }],
  });
  cloudflare.sent = [];
  const one = await run("cf workers deployments get waiting-for-approval-1 --worker api");
  expect(JSON.parse(one.stdout)).toEqual(entry);
  expect(one.observations).toHaveLength(1);
  // Read out of the list, since Cloudflare has nothing under that ID.
  expect(JSON.stringify(cloudflare.sent)).not.toContain("waiting-for-approval");
  // Another Worker's list is not touched.
  expect((await run(`curl -s ${API}/workers/scripts/echo/deployments`)).stdout).not.toContain("waiting");

  await reject(1);
  expect((await run(list)).stdout).toBe("d2\n");
  await run(ROLLBACK);
  expect((await run(list)).stdout).toBe("waiting-for-approval-2\nd2\n");
  expect(await approve(2)).toEqual({ applied: [2] });
  expect((await run(list)).stdout).toBe("d2\n");
});

test("a waiting change is not shown as a new Worker's of the same name", async () => {
  await run(ROLLBACK);
  const list = `cf workers deployments list --worker api ${IDS}`;
  const one = "cf workers deployments get waiting-for-approval-1 --worker api";
  expect((await run(list)).stdout).toBe("waiting-for-approval-1\nd2\n");
  cloudflare.permanentId = "w2";
  const after = await run(list);
  expect(after).toMatchObject({ stdout: "d2\n", exitCode: 0 });
  expect(after.observations[0]!.subresources).toContain(`account/${ACCOUNT}/worker/w2`);
  const gone = await run(one);
  expect(gone.exitCode).not.toBe(0);
  expect(gone.stdout + gone.stderr).not.toContain('"v1"');
  cloudflare.permanentId = "w1";
  expect((await run(one)).exitCode).toBe(0);
});

test("a list that cannot show a waiting change fails instead of leaving it out", async () => {
  await run(ROLLBACK);
  cloudflare.deployments = undefined;
  const result = await run("cf workers deployments list --worker api");
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout + result.stderr).toContain("could not be checked, sent or shown");
  expect(result.observations).toHaveLength(1);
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
    expect(refused.stdout).toMatch(/versions\[1\].* (is required|must be)/);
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
    /^Request 1, "Change the live version of Worker "api" to v1" \([\d-]+ [\d:]+ UTC\), was not sent: what it was prepared against has changed since\. Deny this request before approving newer ones\./,
  );
  await run(ROLLBACK);
  cloudflare.permanentId = "w2";
  expect((await approve(2)).failed!.message).toContain("was not sent");
  expect(changes()).toEqual([]);
});

test("when an older request stops a newer one, the error names the older one", async () => {
  await run(ROLLBACK);
  cloudflare.deployments = [{ id: "d3", versions: [{ version_id: "v2", percentage: 100 }] }, ...DEPLOYMENTS];
  const newer = await run(ROLLBACK.replace("v1", "v3"));
  expect(newer.submitted).toHaveLength(2);
  // The Workshop approves everything the chat queued before a request along with it.
  const { applied, failed } = await approve(1, 2);
  expect(applied).toEqual([]);
  expect(failed!.message).toMatch(/^Request 1, .* to v1" .*Deny this request/);
  expect(changes()).toEqual([]);
});
