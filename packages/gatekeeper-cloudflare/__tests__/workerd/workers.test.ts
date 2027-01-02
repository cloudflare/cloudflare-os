/// <reference types="@cloudflare/vitest-plugin/types" />
import { SELF, env, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, test } from "vitest";
import {
  ACCOUNT,
  BAD_VERSION,
  CODES,
  GOOD_VERSION,
  SOURCE,
  UPLOADED_VERSION,
  TOKEN,
  type Sent,
} from "../../scripts/fake-cloudflare";
import type { ApplyActionsResult } from "@gadgets/workshop-shared/gatekeeper";
import type { UserAccount } from "../../src/cloudflare";
import { WORKER_RESOURCE } from "../../src/workers/resources";
import type { Workshop } from "../workshop";

const ACCOUNT_URL = `https://dash.cloudflare.com/${ACCOUNT}/workers-and-pages`;
const WEB_URL = `https://dash.cloudflare.com/${ACCOUNT}/workers/services/view/web`;
const DEPLOYMENTS = `/accounts/${ACCOUNT}/workers/scripts/api/deployments`;
const ROLLBACK =
  "cf workers deployments create --worker api --strategy percentage " +
  `--versions '[{"version_id":"${GOOD_VERSION}","percentage":100}]'`;

const { WORKSHOP, USER_ACCOUNT } = env as unknown as {
  WORKSHOP: DurableObjectNamespace<Workshop>;
  USER_ACCOUNT: DurableObjectNamespace<UserAccount>;
};
let count = 0;
let name = "";
const workshop = () => WORKSHOP.getByName(name);
const sent = async () => (await fetch("http://localhost:8911/sent")).json<Sent[]>();

/** Opens a connect link and returns where Cloudflare's sign-in was asked to go. */
async function signIn(url: string): Promise<URL> {
  const response = await SELF.fetch(url, { redirect: "manual" });
  expect(response.status).toBe(302);
  return new URL(response.headers.get("location")!);
}

/** Plays Cloudflare sending the browser back. */
async function comeBack(signInUrl: URL, answer: Record<string, string>) {
  const back = new URL("http://localhost:8787/gatekeeper/cloudflare/oauth");
  back.search = new URLSearchParams({
    state: signInUrl.searchParams.get("state")!,
    ...answer,
  }).toString();
  const response = await SELF.fetch(back);
  return { status: response.status, text: await response.text() };
}

/** Connects the account as a user does: open the link, sign in, come back. */
async function connect(code = CODES.good): Promise<void> {
  const signInUrl = await signIn(await workshop().connectUrl(name));
  expect((await comeBack(signInUrl, { code })).text).toContain("/connect/handoff");
}

beforeEach(async () => {
  name = `workshop-${(count += 1)}`;
  await sent();
});

/** An upload as `cf` takes it: a Build Output folder, with nothing left to build. */
const uploadOf = (code: string) => `out=.cloudflare/output/v1/workers/default; mkdir -p $out/bundle
echo '{"buildContext":{"isPreview":false}}' > .cloudflare/output/v1/config.json
echo '${JSON.stringify({
  name: "api",
  compatibilityDate: "2026-01-01",
  env: {},
  manifest: { type: "partial", mainModule: "main.js", modules: {} },
})}' > $out/worker.config.json
echo '${code}' > $out/bundle/main.js
cf workers versions create --prebuilt`;

test("access that cannot be renewed asks the user to reconnect", async () => {
  await connect(CODES.expiring);
  await fetch("https://dash.cloudflare.com/oauth2/expire-all");
  for (let i = 0; i < 2; i += 1) {
    expect(await workshop().runError(ACCOUNT_URL, "cf --version")).toContain("Reconnect");
  }
  expect(await workshop().expiredCount()).toBeGreaterThan(0);
});

test("an agent finds the bad version, queues a rollback, and approval sends it once", async () => {
  await connect();
  await sent();
  const found = await workshop().run(
    ACCOUNT_URL,
    `now=$(date +%s)000
    cf o11y telemetry query --body "{\\"queryId\\":\\"q\\",\\"dry\\":true,\\"view\\":\\"events\\",\\"timeframe\\":{\\"from\\":$((now - 3600000)),\\"to\\":$now},\\"parameters\\":{}}" |
      jq -r '[.events.events[] | select(.source.level == "error")][0]["$workers"].scriptVersion.id'
    cf workers deployments list --worker api | jq -r '.deployments[0].versions[0].version_id'`,
  );
  expect(found).toMatchObject({ stdout: `${BAD_VERSION}\n${BAD_VERSION}\n`, exitCode: 0 });
  expect(found.observations.map((o) => o.subresources)).toEqual([
    [`account/${ACCOUNT}`, `account/${ACCOUNT}/telemetry/workers`],
    [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/api-permanent-id`],
  ]);

  await sent();
  const queued = await workshop().run(ACCOUNT_URL, ROLLBACK);
  expect(queued.exitCode).toBe(1);
  expect(queued.stderr).toContain("Queued for approval as action 1");
  expect(queued.submitted).toHaveLength(1);
  expect(queued.submitted[0]!.description).toMatchObject({
    awaitDecision: true,
    autoApprovable: false,
  });
  expect((await sent()).filter(({ method }) => method !== "GET")).toEqual([]);

  const listed = await workshop().run(
    ACCOUNT_URL,
    "cf workers deployments list --worker api | jq -r '.deployments[:2][] | .id + \" \" + .versions[0].version_id'",
  );
  expect(listed.stdout).toMatch(
    new RegExp(`^d0000000-\\S+ ${BAD_VERSION}\\n`),
  );
  expect(await workshop().approve(ACCOUNT_URL, 1)).toEqual({ applied: [1] });
  expect(await workshop().approve(ACCOUNT_URL, 1)).toEqual({ applied: [1] });
  const posts = (await sent()).filter((s) => s.method === "POST" && s.path === DEPLOYMENTS);
  expect(posts).toHaveLength(1);
  expect(JSON.parse(posts[0]!.body)).toEqual({
    strategy: "percentage",
    versions: [{ version_id: GOOD_VERSION, percentage: 100 }],
  });

  const live = await workshop().run(
    ACCOUNT_URL,
    "cf workers deployments list --worker api | jq -r '.deployments[0].versions[0].version_id'",
  );
  expect(live.stdout).toBe(`${GOOD_VERSION}\n`);
});

test("an uploaded fix is stored, sent once when approved, and can then go live", async () => {
  await connect();
  await sent();
  const queued = await workshop().run(
    ACCOUNT_URL,
    uploadOf("export default {}"),
  );
  expect(queued.stderr).toContain("Queued for approval as action 1");
  expect(queued.submitted[0]!.description).toMatchObject({ descriptionIsComplete: true });
  const list = "cf workers versions list --worker-id api | jq -r '.[0].id'";

  expect(await workshop().approve(ACCOUNT_URL, 1)).toEqual({ applied: [1] });
  const posts = (await sent()).filter(({ method, path }) => method === "POST" && path.endsWith("/versions"));
  expect(posts.map(({ path }) => path)).toEqual([
    `/accounts/${ACCOUNT}/workers/workers/api-permanent-id/versions`,
  ]);
  expect(JSON.parse(posts[0]!.body).modules).toEqual([
    {
      name: "main.js",
      content_type: "application/javascript+module",
      content_base64: btoa("export default {}\n"),
    },
  ]);
  expect((await workshop().run(ACCOUNT_URL, list)).stdout).toBe(`${UPLOADED_VERSION}\n`);
  await workshop().run(ACCOUNT_URL, ROLLBACK.replace(GOOD_VERSION, UPLOADED_VERSION));
  expect(await workshop().approve(ACCOUNT_URL, 2)).toEqual({ applied: [2] });
});

test("a connection to one Worker reaches only that Worker", async () => {
  await connect();
  const own = await workshop().run(WEB_URL, "cf workers deployments list --worker web");
  expect(own.exitCode).toBe(0);
  expect(own.observations[0]!.subresources).toEqual([`account/${ACCOUNT}/worker/web-permanent-id`]);
  await sent();
  const other = await workshop().run(WEB_URL, "cf workers deployments list --worker api");
  expect(other.exitCode).not.toBe(0);
  const logs = await workshop().run(WEB_URL, "cf o11y telemetry keys --body '{}'");
  expect(logs.stderr).toContain("ask the user for a connection to the whole account");
  expect(await sent()).toEqual([]);
});

test("a script cannot find the token", async () => {
  await connect();
  const { stdout, stderr } = await workshop().run(
    ACCOUNT_URL,
    "export; env; set; cat /proc/self/environ; ls -Ra /",
  );
  expect(stdout + stderr).not.toContain(TOKEN);
});

test("a collaborator is allowed only what their own token can read", async () => {
  await connect();
  const owner = name;
  name = `${owner}-friend`;
  await connect();
  const own = `account/${ACCOUNT}`;
  const host = WORKSHOP.getByName(owner);
  expect(await host.mayObserve(ACCOUNT_URL, own, name)).toBe(true);
  const elsewhere = "f".repeat(32);
  const url = ACCOUNT_URL.replace(ACCOUNT, elsewhere);
  expect(await host.mayObserve(url, `account/${elsewhere}`, name)).toBe(false);
  expect(await host.observeError(ACCOUNT_URL, `account/${elsewhere}`, name)).toContain(
    "never reported",
  );

  name = `${owner}-without-logs`;
  await connect(CODES.billing);
  expect(await host.mayObserve(ACCOUNT_URL, own, name)).toBe(false);
});

test("a collaborator whose access cannot be checked fails the check, and is not denied", async () => {
  await connect();
  const owner = name;
  const host = WORKSHOP.getByName(owner);
  const lapsed = (name = `${owner}-lapsed`);
  await connect(CODES.expiring);
  const revoked = (name = `${owner}-revoked`);
  await connect(CODES.revoked);
  await fetch("https://dash.cloudflare.com/oauth2/expire-all");
  const valid = (name = `${owner}-valid`);
  await connect();
  const unscoped = (name = `${owner}-unscoped`);
  await connect(CODES.billing);

  for (const [url, id] of [
    [ACCOUNT_URL, `account/${ACCOUNT}`],
    [ACCOUNT_URL, `account/${ACCOUNT}/source/api-permanent-id`],
    [WEB_URL, `account/${ACCOUNT}/worker/web-permanent-id`],
  ] as const) {
    for (const broken of [lapsed, revoked]) {
      // Whoever else is asked about: the Workshop retries an error, but remembers a denial.
      for (const asked of [[broken], [broken, valid], [valid, broken], [broken, unscoped, valid]]) {
        expect(await host.observeError(url, id, ...asked)).toContain("Reconnect the account");
      }
    }
    expect(await host.whoMayObserve(url, id, [valid])).toEqual([valid]);
  }
  // Cloudflare did answer about this one.
  expect(await host.whoMayObserve(ACCOUNT_URL, `account/${ACCOUNT}`, [unscoped, valid])).toEqual([valid]);
});

// The logs check answers "no" for a sign-in that is dead, which nobody may take for a denial.
test.each([
  ["whose token is withdrawn", CODES.withdrawn, "/withdraw", "/observability/queries"],
  ["whose sign-in expires", CODES.brief, "/oauth2/expire-all", "/workers/api-permanent-id"],
])("a collaborator %s while being checked is not denied", async (_, code, end, held) => {
  await connect(code);
  // Enough that the logs are only asked about once the first of these are answered.
  const workers = Array<string>(6).fill(`account/${ACCOUNT}/worker/api-permanent-id`);
  const error = await during(
    () => workshop().observeError(ACCOUNT_URL, [...workers, `account/${ACCOUNT}/telemetry/workers`], name),
    () => fetch(`https://dash.cloudflare.com${end}`),
    held,
  );
  expect(error).toContain("Reconnect the account");
});

test("source code is recorded apart from settings, so only people who can read it see it", async () => {
  await connect();
  const read = await workshop().run(
    ACCOUNT_URL,
    `cf workers versions get ${GOOD_VERSION} --worker api --include modules |
      jq -r '.modules[] | select(.name == "main.js") | .content_base64' | base64 -d`,
  );
  expect(read).toMatchObject({ stdout: SOURCE, exitCode: 0 });
  const code = `account/${ACCOUNT}/source/api-permanent-id`;
  expect(read.observations.map((o) => o.subresources)).toEqual([[`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/api-permanent-id`, code]]);

  const owner = name;
  const host = WORKSHOP.getByName(owner);
  name = `${owner}-developer`;
  await connect();
  expect(await host.mayObserve(ACCOUNT_URL, code, name)).toBe(true);
  expect(await host.mayObserve(WEB_URL, `account/${ACCOUNT}/source/web-permanent-id`, name)).toBe(true);
  // A name is not enough: it can belong to another Worker by now.
  expect(await host.mayObserve(ACCOUNT_URL, `account/${ACCOUNT}/source/api`, name)).toBe(false);
  expect(await host.mayObserve(ACCOUNT_URL, `account/${ACCOUNT}/source/gone`, name)).toBe(false);

  name = `${owner}-support`;
  await connect(CODES.metadata);
  expect(await host.mayObserve(ACCOUNT_URL, `account/${ACCOUNT}`, name)).toBe(true);
  expect(await host.mayObserve(ACCOUNT_URL, `account/${ACCOUNT}/worker/api-permanent-id`, name)).toBe(true);
  expect(await host.mayObserve(ACCOUNT_URL, code, name)).toBe(false);

  for (const [url, id] of [
    [WEB_URL, code],
    [ACCOUNT_URL, `account/${"f".repeat(32)}/source/api-permanent-id`],
  ]) {
    expect(await host.observeError(url, id, name)).toContain("never reported");
  }
});

const curl = (path: string) =>
  `curl -s https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers${path}`;

test("a collaborator is checked for the Workers that a listed one is used by", async () => {
  await connect();
  const owner = name;
  const { observations } = await workshop().run(ACCOUNT_URL, curl("/workers?page=2\\&per_page=1"));
  const [own, web, api] = observations.at(-1)!.subresources ?? [];
  expect([own, web, api]).toEqual([
    `account/${ACCOUNT}`, `account/${ACCOUNT}/worker/web-permanent-id`, `account/${ACCOUNT}/worker/api-permanent-id`,
  ]);

  const host = WORKSHOP.getByName(owner);
  name = `${owner}-partial`;
  await connect(CODES.partial);
  // The page lists only `web`, which this role may see, but it also names `api`.
  expect(await host.mayObserve(ACCOUNT_URL, web!, name)).toBe(true);
  expect(await host.mayObserve(ACCOUNT_URL, api!, name)).toBe(false);
});

test("a collaborator whose role covers one Worker is checked for each Worker a read showed", async () => {
  await connect();
  const owner = name;
  const own = `account/${ACCOUNT}`;
  const [api, web, logs] = [`${own}/worker/api-permanent-id`, `${own}/worker/web-permanent-id`, `${own}/telemetry/workers`];
  const { observations } = await workshop().run(
    ACCOUNT_URL,
    `${curl("/scripts")}; ${curl("/workers")}; ${curl("/scripts/web/deployments")}
    cf o11y telemetry keys --body '{}'`,
  );
  expect(observations.map((o) => o.subresources)).toEqual([
    [own, api, web],
    [own, api, web],
    [own, web],
    [own, logs],
  ]);

  const host = WORKSHOP.getByName(owner);
  name = `${owner}-partial`;
  await connect(CODES.partial);
  await sent();
  // Seeing the account and its one Worker takes no access to all logs, which this role lacks.
  for (const id of [own, web, `${own}/source/web-permanent-id`]) {
    expect(await host.mayObserve(ACCOUNT_URL, id, name)).toBe(true);
  }
  expect((await sent()).filter(({ path }) => path.includes("/observability/"))).toEqual([]);
  for (const id of [api, `${own}/source/api-permanent-id`, logs]) {
    expect(await host.mayObserve(ACCOUNT_URL, id, name)).toBe(false);
  }
  // Reading a list takes access to all of it.
  expect(await host.whoMayObserve(ACCOUNT_URL, [own, api, web], [name])).toEqual([]);
  // Cloudflare says nothing when it leaves a Worker out of a search, so one Worker's logs need them all.
  expect(await host.mayObserve(WEB_URL, web, name)).toBe(true);
  expect(await host.mayObserve(WEB_URL, logs, name)).toBe(false);
});

test("a collaborator who loses access to all logs is not let in on an earlier answer", async () => {
  await connect();
  const host = WORKSHOP.getByName(name);
  const logs = `account/${ACCOUNT}/telemetry/workers`;
  name = `${name}-narrowing`;
  await connect(CODES.narrowing);
  expect(await host.mayObserve(ACCOUNT_URL, logs, name)).toBe(true);
  await fetch("https://api.cloudflare.com/narrow");
  expect(await host.mayObserve(ACCOUNT_URL, logs, name)).toBe(false);
});

test("access to a long list of Workers is checked in full", async () => {
  await connect();
  const ids = Array.from({ length: 20 }, () => `account/${ACCOUNT}/worker/web-permanent-id`);
  expect(await workshop().whoMayObserve(ACCOUNT_URL, ids, [name])).toEqual([name]);
  const gone = `account/${ACCOUNT}/worker/gone-permanent-id`;
  expect(await workshop().whoMayObserve(ACCOUNT_URL, [...ids, gone], [name])).toEqual([]);
});

test("a one-Worker connection never reports the account or another Worker", async () => {
  await connect();
  for (const id of [`account/${ACCOUNT}`, `account/${ACCOUNT}/worker/api-permanent-id`]) {
    expect(await workshop().observeError(WEB_URL, id, name)).toContain("never reported");
  }
});

test.each([
  ["a session outside a chat", null, "agent"],
  ["a gadget on a chat's branch", "chat", "gadget"],
])("%s can read but not change anything", async (_, branch, from) => {
  await connect();
  await workshop().pick(ACCOUNT_URL);
  await sent();
  const refused = await workshop().run(ACCOUNT_URL, ROLLBACK, branch, from);
  expect(refused.stderr).toContain("only an agent in a chat can ask for");
  expect(refused).toMatchObject({ submitted: [], observations: [] });
  expect(await sent()).toEqual([]);
  const list = "cf workers deployments list --worker api";
  expect(await workshop().run(ACCOUNT_URL, list, branch, from)).toMatchObject({ exitCode: 0 });
});

/** Starts `work`, and runs `meanwhile` while it waits for its first read of `held`. */
async function during<T>(
  work: () => Promise<T>,
  meanwhile: () => Promise<unknown>,
  held = "/deployments",
): Promise<T> {
  await sent();
  await fetch(`http://localhost:8911/hold?path=${held}`);
  const working = work();
  try {
    const seen: Sent[] = [];
    await expect
      .poll(async () => {
        seen.push(...(await sent()));
        return seen.some(({ path }) => path.endsWith(held));
      })
      .toBe(true);
    await meanwhile();
  } finally {
    await fetch("http://localhost:8911/release");
  }
  return working;
}

/** Signs in again, which replaces the sign-in in use. */
async function reconnect(code: string = CODES.good): Promise<void> {
  await comeBack(await signIn(await workshop().reconnectUrl()), { code });
  await workshop().commitReconnect();
}

test.each(["disconnecting", "reconnecting"])("%s stops a script that is running", async (how) => {
  await connect();
  const list = `curl -s https://api.cloudflare.com/client/v4${DEPLOYMENTS}`;
  const { stdout } = await during(
    () => workshop().run(ACCOUNT_URL, `${list} > /dev/null\n${list}\n${list}`),
    () => (how === "reconnecting" ? reconnect() : workshop().revoke()),
  );
  expect(stdout.match(/disconnected or reconnected (meanwhile|while this ran)/g)).toHaveLength(2);
  expect((await sent()).filter(({ path }) => path.includes("/workers/"))).toEqual([]);
});

test("Stop ends what a script reads, while its code still runs", async () => {
  await connect();
  const list = `curl -s https://api.cloudflare.com/client/v4${DEPLOYMENTS}`;
  const { stdout, observations } = await during(
    () => workshop().run(ACCOUNT_URL, `${list}\n${list}\necho went on`),
    () => workshop().stop(),
  );
  expect(stdout.match(/this session has ended/g)).toHaveLength(2);
  expect(stdout).toContain("went on");
  expect(stdout).not.toContain(GOOD_VERSION);
  expect(observations).toEqual([]);
  expect((await sent()).filter(({ path }) => path.includes("/workers/"))).toEqual([]);
});

test("the Workshop is not left watching a script that is over", async () => {
  await connect();
  expect(await workshop().run(ACCOUNT_URL, "cf workers deployments list --worker api")).toMatchObject({ exitCode: 0 });
  await expect.poll(() => workshop().watched()).toEqual({ ever: 1, now: 0 });
});

test("a collaborator who signs in again while being checked is checked again", async () => {
  await connect();
  const id = `account/${ACCOUNT}/worker/api-permanent-id`;
  const error = await during(
    () => workshop().observeError(ACCOUNT_URL, id, name),
    () => reconnect(CODES.metadata),
    "/workers/api-permanent-id",
  );
  expect(error).toContain("changed while its access was being checked");
  expect(await workshop().mayObserve(ACCOUNT_URL, id, name)).toBe(true);
});

test("the reads behind a change count toward the script's requests", async () => {
  await connect();
  // The change needs two reads to see what is live.
  const { stdout, submitted } = await workshop().run(
    ACCOUNT_URL,
    `for i in $(seq 1 299); do
       curl -s https://api.cloudflare.com/client/v4${DEPLOYMENTS} > /dev/null
     done
     ${ROLLBACK} 2>&1`,
  );
  expect(stdout).toContain("used up its 300 requests");
  expect(submitted).toEqual([]);
  expect((await sent()).filter(({ path }) => path.includes("/workers/"))).toHaveLength(300);
});

test.each(["disconnecting", "reconnecting"])("%s while an approval is checked stops it", async (how) => {
  await connect();
  expect((await workshop().run(ACCOUNT_URL, ROLLBACK)).stderr).toContain("Queued for approval");
  if (how === "reconnecting") {
    await comeBack(await signIn(await workshop().reconnectUrl()), { code: CODES.good });
  }
  await sent();
  await fetch("http://localhost:8911/hold");
  const approving = workshop().approve(ACCOUNT_URL, 1);
  try {
    await expect
      .poll(async () => (await sent()).some(({ path }) => path === DEPLOYMENTS))
      .toBe(true);
    await (how === "reconnecting" ? workshop().commitReconnect() : workshop().revoke());
  } finally {
    await fetch("http://localhost:8911/release");
  }
  const { applied, failed } = await approving;
  expect(applied).toEqual([]);
  // Its next approval is under another sign-in, which settles it.
  expect(failed).toMatchObject({ action: 1, retryable: true });
  const again = await workshop().approve(ACCOUNT_URL, 1);
  expect(again.failed).toMatchObject({ action: 1, retryable: false });
  expect(failed!.message).toContain("was not sent: the Cloudflare account was disconnected");
  expect((await sent()).filter(({ method }) => method === "POST")).toEqual([]);
});

test("after disconnecting, scripts stop working", async () => {
  await connect();
  await workshop().revoke();
  expect(await workshop().runError(ACCOUNT_URL, "cf --version")).toContain("Reconnect");
});

test("a change queued before reconnecting is not sent afterwards", async () => {
  await connect();
  expect((await workshop().run(ACCOUNT_URL, ROLLBACK)).stderr).toContain("Queued for approval");
  const signInUrl = await signIn(await workshop().reconnectUrl());
  expect((await comeBack(signInUrl, { code: CODES.good })).text).toContain("/connect/handoff");
  await workshop().commitReconnect();
  await sent();
  const result = await workshop().approve(ACCOUNT_URL, 1);
  expect(result.applied).toEqual([]);
  expect(result.failed?.message).toMatch(/^Request 1, .*, was not sent: .*connection that has since been replaced/);
  expect((await sent()).filter((s) => s.method === "POST" && s.path === DEPLOYMENTS)).toEqual([]);
  expect(await workshop().runError(ACCOUNT_URL, "cf --version")).toBe("no error");
});

test("a sign-in Cloudflare refuses early is named, then renewed on the next run", async () => {
  await connect(CODES.revoked);
  const list = "cf workers deployments list --worker api";
  const refused = await workshop().run(ACCOUNT_URL, list);
  expect(refused.stderr).toContain("Cloudflare access has expired. Reconnect the account.");
  expect(refused.stderr).not.toContain("permissions");
  expect(refused.observations).toEqual([]);
  expect(await workshop().run(ACCOUNT_URL, list)).toMatchObject({ exitCode: 0 });

  name = `${name}-change`;
  await connect(CODES.revoked);
  expect((await workshop().run(ACCOUNT_URL, ROLLBACK)).stderr).toContain(
    "Not sent: Cloudflare access has expired. Reconnect the account.",
  );

  // With the grant dead as well, the Workshop hears of it and offers a reconnect.
  name = `${name}-dead`;
  await connect(CODES.revoked);
  await fetch("https://dash.cloudflare.com/oauth2/expire-all");
  await workshop().run(ACCOUNT_URL, list);
  expect(await workshop().runError(ACCOUNT_URL, list)).toContain("Reconnect the account.");
  await expect.poll(() => workshop().expiredCount()).toBeGreaterThan(0);
});

test("a change approved with a dead sign-in stays queued, and is reported as not sent", async () => {
  await connect();
  expect((await workshop().run(ACCOUNT_URL, ROLLBACK)).stderr).toContain("Queued for approval");
  const id = new URL(await workshop().reconnectUrl()).pathname.split("/").at(-2)!;
  await runInDurableObject(USER_ACCOUNT.get(USER_ACCOUNT.idFromString(id)), (_, { storage }) =>
    storage.kv.delete("accessToken"),
  );
  await fetch("https://dash.cloudflare.com/oauth2/expire-all");
  await sent();
  const { applied, failed } = await workshop().approve(ACCOUNT_URL, 1);
  expect(applied).toEqual([]);
  expect(failed).toMatchObject({ action: 1, retryable: true });
  expect(failed!.message).toContain("was not sent: Cloudflare access has expired. Reconnect the account");
  expect((await sent()).filter((s) => s.path !== "/oauth2/token")).toEqual([]);

  await workshop().revoke();
  const gone = (await workshop().approve(ACCOUNT_URL, 1)).failed;
  expect(gone).toMatchObject({ action: 1, retryable: false });
  expect(gone!.message).toMatch(/was not sent: .*connection that has since been replaced/);
});

test("the Worker picker lists deployed Workers", async () => {
  await connect();
  const picked = await workshop().pickWorkers(WORKER_RESOURCE.urlPattern, ACCOUNT, "AP");
  expect(picked).toEqual(["api"]);
});

// Last, because it changes which version the shared fake has live.
test("expired access is renewed without queued changes going stale", async () => {
  await connect(CODES.expiring);
  const queued = await workshop().run(ACCOUNT_URL, ROLLBACK);
  expect(queued.stderr).toContain("Queued for approval");
  expect(await workshop().approve(ACCOUNT_URL, 1)).toEqual({ applied: [1] });
  const calls = (await sent()).filter((s) => s.path === "/oauth2/token");
  expect(calls.map((s) => new URLSearchParams(s.body).get("grant_type"))).toEqual([
    "authorization_code",
    "refresh_token",
  ]);
});

// These change the shared fake too.
test("of two changes approved at once in different workspaces, only the first is sent", async () => {
  await connect();
  const API_URL = WEB_URL.replace("/web", "/api");
  for (const url of [ACCOUNT_URL, API_URL]) {
    expect((await workshop().run(url, ROLLBACK)).stderr).toContain("Queued for approval");
  }
  let second: Promise<ApplyActionsResult>;
  const first = await during(
    () => workshop().approve(ACCOUNT_URL, 1),
    async () => {
      second = workshop().approve(API_URL, 1);
      // Long enough for it to read what is live now, if nothing makes it wait.
      await new Promise((resolve) => setTimeout(resolve, 500));
    },
  );
  expect(first).toEqual({ applied: [1] });
  const { applied, failed } = await second!;
  expect(applied).toEqual([]);
  expect(failed!.message).toContain("what it was prepared against has changed");
  expect((await sent()).filter(({ method }) => method === "POST")).toHaveLength(1);
});

test("a connection means the Worker that had the name when the user picked it", async () => {
  await connect();
  const API_URL = WEB_URL.replace("/web", "/api");
  await workshop().pick(API_URL);
  await fetch("http://localhost:8911/replace?worker=api");
  const { stdout } = await workshop().run(
    API_URL,
    `curl -s https://api.cloudflare.com/client/v4${DEPLOYMENTS}`,
  );
  expect(stdout).toContain("was replaced by another one with its name");
});

test("a deleted Worker's name does not carry its connection or history to a new one", async () => {
  await connect();
  const path = DEPLOYMENTS.replace("api/deployments", "web/content/v2");
  const read = `curl -s https://api.cloudflare.com/client/v4${path}`;
  const before = await workshop().run(WEB_URL, read);
  expect(before.stdout).toBe(SOURCE);
  const ids = before.observations[0]!.subresources!;
  expect(ids).toEqual([
    `account/${ACCOUNT}/worker/web-permanent-id`,
    `account/${ACCOUNT}/source/web-permanent-id`,
  ]);
  const host = WORKSHOP.getByName(name);
  for (const id of ids) expect(await host.mayObserve(WEB_URL, id, name)).toBe(true);

  await fetch("http://localhost:8911/replace?worker=web");
  const after = await workshop().run(WEB_URL, read);
  expect(after.stdout).toContain("was replaced by another one with its name");
  expect(after.stdout).not.toContain(SOURCE);
  for (const id of ids) expect(await host.mayObserve(WEB_URL, id, name)).toBe(false);
});

test.each([
  // Nothing more is read for it either, so the live version it would build on never is.
  ["before its change is checked", false],
  ["while its change is checked", true],
])("a script that ends %s queues nothing", async (_, readsVersion) => {
  await connect();
  // Earlier tests deploy to the same Worker.
  const live = await workshop().run(
    ACCOUNT_URL,
    "cf workers deployments list --worker api | jq -r '.deployments[0].versions[0].version_id'",
  );
  const version = `/versions/${live.stdout.trim()}`;
  await sent();
  await fetch(`http://localhost:8911/hold?path=${readsVersion ? version : "/deployments"}`);
  const { submitted, stdout } = await workshop().runLeavingJob(
    ACCOUNT_URL,
    UPLOAD.replace("cf workers", "timeout 3 cf workers"),
    "sleep 1; cf workers versions list --worker api",
  );
  expect(submitted).toEqual([]);
  expect(stdout).toContain(GOOD_VERSION);
  const versionRead = (await sent()).some((request) => request.path.includes(version));
  expect(versionRead).toBe(readsVersion);
});

test("a change asked for again after a reconnect can be approved once the old one is denied", async () => {
  await connect();
  await workshop().run(ACCOUNT_URL, ROLLBACK);
  await reconnect();
  const ask = async () => (await workshop().run(ACCOUNT_URL, ROLLBACK)).stderr;
  expect(await ask()).toContain("Ask the user to deny it, then run this again");
  expect((await workshop().approve(ACCOUNT_URL, 1)).failed).toMatchObject({ retryable: false });
  await workshop().reject(ACCOUNT_URL, 1);
  expect(await ask()).toContain("Queued for approval as action 2");
  expect(await workshop().approve(ACCOUNT_URL, 2)).toEqual({ applied: [2] });
});

const UPLOAD = uploadOf("export default { fetch: () => new Response(1) };");

/** Queues an upload that replaces the live code, and returns what its card opens. */
async function queueUpload(): Promise<string> {
  const queued = await workshop().run(
    ACCOUNT_URL,
    UPLOAD,
  );
  const { description } = queued.submitted[0]!;
  expect(JSON.stringify(description)).not.toContain(SOURCE.trim().slice(-20));
  expect(description.location!.anchor).toMatch(/^change-[0-9a-f-]{36}$/);
  return description.location!.anchor;
}

test("a preview shows no upload that the Workshop has not confirmed it holds", async () => {
  await connect();
  expect(await workshop().previewUnconfirmed(ACCOUNT_URL, UPLOAD)).toEqual({ state: "settled" });
});

test("a preview compares a waiting upload with the live code, and records that it was read", async () => {
  await connect();
  const { hasGadgetUi, files } = await workshop().previewCode(ACCOUNT_URL);
  // Set, it would open this on every read, where there is no upload to show.
  expect(hasGadgetUi).toBeUndefined();
  expect(files).toEqual([{ path: "client.js", code: expect.stringContaining("export default { main };") }]);

  const anchor = await queueUpload();
  const { shown, observations } = await workshop().preview(ACCOUNT_URL, anchor);
  expect(shown).toMatchObject({
    state: "waiting",
    title: 'Upload a new version of Worker "api"',
    stale: false,
    files: [{ name: "main.js", status: "changed", lines: { added: 1, removed: 1 } }],
  });
  expect(JSON.stringify(shown)).toContain(`-${SOURCE.trim()}`);
  expect(observations.map((o) => o.subresources)).toEqual([
    [`account/${ACCOUNT}`, expect.stringContaining(`account/${ACCOUNT}/worker/api-permanent-id`),
      expect.stringContaining(`account/${ACCOUNT}/source/api-permanent-id`)],
  ]);
  expect(JSON.stringify(observations)).not.toContain("Response");
});

test.each([
  ["shown", false, "waiting"],
  ["refused", true, "unavailable"],
])("a preview that is %s gives the queue back, and not before it is done", async (_, denied, state) => {
  await connect();
  const anchor = await queueUpload();
  const { shown, observations, released } = await workshop().previewClosedEarly(ACCOUNT_URL, anchor, denied);
  expect(shown).toMatchObject({ state });
  expect(observations).toHaveLength(denied ? 0 : 1);
  expect(released).toBe(true);
});

test("a preview shows nothing when a collaborator may not see the code", async () => {
  await connect();
  const { shown, observations } = await workshop().preview(ACCOUNT_URL, await queueUpload(), true);
  expect(shown).toEqual({ state: "unavailable", reason: expect.stringContaining("Not everyone in this workspace") });
  expect(shown).toMatchObject({ reason: expect.stringContaining("may see what is live") });
  expect(observations).toEqual([]);
});

test.each(["approved", "denied"])("a preview of an upload that was %s says so, and reads nothing", async (how) => {
  await connect();
  const anchor = await queueUpload();
  if (how === "approved") expect(await workshop().approve(ACCOUNT_URL, 1)).toEqual({ applied: [1] });
  else await workshop().reject(ACCOUNT_URL, 1);
  await sent();
  expect(await workshop().preview(ACCOUNT_URL, anchor)).toEqual({ shown: { state: "settled" }, observations: [] });
  expect(await sent()).toEqual([]);
});

test("a preview stops working once the account is disconnected", async () => {
  await connect();
  const anchor = await queueUpload();
  await workshop().revoke();
  await sent();
  const { shown, observations } = await workshop().preview(ACCOUNT_URL, anchor);
  expect(shown).toEqual({ state: "unavailable", reason: expect.stringContaining("approving it will not send it") });
  expect(observations).toEqual([]);
  expect((await sent()).filter(({ path }) => path.includes("/workers/"))).toEqual([]);
});

test("a preview of an upload asked for before a reconnect says it cannot be sent, and reads nothing", async () => {
  await connect();
  const anchor = await queueUpload();
  await reconnect();
  await sent();
  const { shown, observations } = await workshop().preview(ACCOUNT_URL, anchor);
  expect(shown).toEqual({ state: "unavailable", reason: expect.stringContaining("approving it will not send it") });
  expect(observations).toEqual([]);
  expect((await sent()).filter(({ path }) => path.includes("/workers/"))).toEqual([]);
  // Denied and asked for again, it is on the new sign-in.
  await workshop().reject(ACCOUNT_URL, 1);
  expect((await workshop().preview(ACCOUNT_URL, await queueUpload())).shown).toMatchObject({ state: "waiting", stale: false });
});

test("a preview never compares an upload with another Worker that took the name", async () => {
  await connect();
  const anchor = await queueUpload();
  await fetch("http://localhost:8911/replace?worker=api");
  const { shown } = await workshop().preview(ACCOUNT_URL, anchor);
  expect(shown.state).toBe("unavailable");
  expect(JSON.stringify(shown)).not.toContain("Response");
});

/** Two users, each with a sign-in of their own, and each with a change that waits. */
async function twoUsers(script: string, otherScript = script, otherCode = CODES.good) {
  const users = [];
  for (const [asked, code] of [
    [script, CODES.good],
    [otherScript, otherCode],
  ] as const) {
    name = `${name}-${users.length}`;
    await connect(code);
    expect((await workshop().run(ACCOUNT_URL, asked)).stderr).toContain("Queued for approval");
    users.push(workshop());
  }
  await sent();
  return users as [DurableObjectStub<Workshop>, DurableObjectStub<Workshop>];
}

const posts = async () => (await sent()).filter(({ method }) => method === "POST");

/** Where changes to the Worker `api` take turns. Tests above gave its name to another Worker. */
async function coordinator() {
  const url = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/workers/api`;
  const response = await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } });
  const { result } = await response.json<{ result: { id: string } }>();
  return USER_ACCOUNT.getByName(`worker-turns/${ACCOUNT}/${result.id}`);
}

test("of two changes approved at once through separate sign-ins, only the first is sent", async () => {
  const [first, second] = await twoUsers(ROLLBACK);
  let later: Promise<ApplyActionsResult>;
  const earlier = await during(
    () => first.approve(ACCOUNT_URL, 1),
    async () => {
      later = second.approve(ACCOUNT_URL, 1);
      // Long enough for it to read what is live now, if nothing makes it wait.
      await new Promise((resolve) => setTimeout(resolve, 500));
    },
  );
  expect(earlier).toEqual({ applied: [1] });
  const { applied, failed } = await later!;
  expect(applied).toEqual([]);
  expect(failed!.message).toContain("what it was prepared against has changed");
  expect(await posts()).toHaveLength(1);

  // Both took their turn there, as the tests below show. Once they are settled it holds nothing.
  await runInDurableObject(await coordinator(), async (_, { storage }) => {
    expect([...storage.kv.list()]).toEqual([]);
    expect(await storage.getAlarm()).toBeNull();
  });
});

test("changes to two Workers do not wait for each other, and each uses its own sign-in", async () => {
  const [first, second] = await twoUsers(
    ROLLBACK,
    ROLLBACK.replace("--worker api", "--worker web"),
    CODES.partial,
  );
  const seen: Sent[] = [];
  const earlier = await during(
    () => first.approve(ACCOUNT_URL, 1),
    async () => {
      expect(await second.approve(ACCOUNT_URL, 1)).toEqual({ applied: [1] });
      seen.push(...(await posts()));
    },
    "/scripts/api/deployments",
  );
  expect(earlier).toEqual({ applied: [1] });
  seen.push(...(await posts()));
  expect(seen.map(({ path, authorization }) => [path, authorization])).toEqual([
    [DEPLOYMENTS.replace("/api/", "/web/"), "Bearer fake-partial-token"],
    [DEPLOYMENTS, `Bearer ${TOKEN}`],
  ]);
});

test("a coordinator that restarts while a deployment is sent still holds the next one back", async () => {
  const [first, second] = await twoUsers(ROLLBACK);
  const turns = await coordinator();
  const earlier = await during(
    () => first.approve(ACCOUNT_URL, 1),
    async () => {
      await expect(
        runInDurableObject(turns, (_, state) => state.abort("restarted")),
      ).rejects.toThrow("restarted");
      const { applied, failed } = await second.approve(ACCOUNT_URL, 1);
      expect(applied).toEqual([]);
      expect(failed).toMatchObject({ retryable: true });
      expect(failed!.message).toContain("has no known outcome");
    },
  );
  expect(earlier).toEqual({ applied: [1] });
  // The first is known to be done now, so the second gets to see what it changed.
  expect((await second.approve(ACCOUNT_URL, 1)).failed!.message).toContain("has changed since");
  expect(await posts()).toHaveLength(1);
});

const API_URL = WEB_URL.replace("/web", "/api");

test.each([
  ["the whole account", "one Worker", ACCOUNT_URL, API_URL],
  ["one Worker", "the whole account", API_URL, ACCOUNT_URL],
])(
  "in one workspace, an unresolved deployment through %s holds back one through %s",
  async (_, __, firstUrl, secondUrl) => {
    await fetch("http://localhost:8911/replace?worker=api");
    name = `${name}-both`;
    await connect();
    // Each connection numbers its own changes, so both of these are its first.
    for (const url of [firstUrl, secondUrl]) {
      expect((await workshop().run(url, ROLLBACK)).stderr).toContain("approval as action 1,");
    }
    await sent();
    await fetch("http://localhost:8911/lose-answer");
    const { failed } = await workshop().approve(firstUrl, 1);
    expect(failed).toMatchObject({ outcomeUnknown: true });
    expect(await posts()).toHaveLength(1);

    const held = await workshop().approve(secondUrl, 1);
    expect(held).toMatchObject({ applied: [], failed: { retryable: true } });
    expect(held.failed!.message).toContain("has no known outcome");
    expect(await posts()).toEqual([]);
  },
);

test("an unresolved deployment stored before attempts had their own ID still holds others back", async () => {
  await fetch("http://localhost:8911/replace?worker=api");
  name = `${name}-stored`;
  await connect();
  await workshop().run(ACCOUNT_URL, ROLLBACK);
  await sent();
  // As the last version stored it, with the ID that this very change would have had there.
  const stored = {
    id: `${await runInDurableObject(workshop(), (_, { id }) => id.toString())}/1`,
    startedAt: "2026-12-31T10:03:00.000Z",
  };
  const turns = await coordinator();
  await runInDurableObject(turns, (_, { storage }) => storage.kv.put("openDeployment", stored));

  const { applied, failed } = await workshop().approve(ACCOUNT_URL, 1);
  expect(applied).toEqual([]);
  expect(failed!.message).toContain("started 2026-12-31 10:03 UTC has no known outcome");
  expect(await posts()).toEqual([]);
  await runInDurableObject(turns, (_, { storage }) => {
    expect([...storage.kv.list()]).toEqual([["openDeployment", stored]]);
  });
});

test.each(["took effect", "was lost"])(
  "a deployment that got no clear answer and %s holds back other sign-ins, but no other Worker",
  async (how) => {
    // A Worker of its own, since nothing removes the mark.
    await fetch("http://localhost:8911/replace?worker=api");
    const [first, second] = await twoUsers(ROLLBACK);
    await fetch(`http://localhost:8911/lose-answer${how === "took effect" ? "?lands" : ""}`);
    const { failed } = await first.approve(ACCOUNT_URL, 1);
    expect(failed).toMatchObject({ retryable: false, outcomeUnknown: true });
    expect(await posts()).toHaveLength(1);

    // Denying it does not stop it, and the other user is told why theirs is not sent.
    await first.reject(ACCOUNT_URL, 1);
    for (let attempt = 0; attempt < 2; attempt++) {
      const held = (await second.approve(ACCOUNT_URL, 1)).failed;
      expect(held).toMatchObject({ retryable: true });
      expect(held!.message).toContain("has no known outcome");
    }
    expect(await posts()).toEqual([]);

    await runInDurableObject(await coordinator(), async (turns, { storage }) => {
      (turns as UserAccount).settleDeployment("another deployment");
      const stored = [...storage.kv.list()];
      expect(stored).toEqual([
        ["openDeployment", { id: expect.stringMatching(/^[0-9a-f-]{36}$/), startedAt: expect.any(String) }],
      ]);
    });

    name = `${name}-web`;
    await connect();
    await workshop().run(ACCOUNT_URL, ROLLBACK.replace("--worker api", "--worker web"));
    expect(await workshop().approve(ACCOUNT_URL, 1)).toEqual({ applied: [1] });
  },
);
