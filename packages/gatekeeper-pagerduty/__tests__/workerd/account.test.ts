// A connection: which user, account and region PagerDuty's ID token names, the checks the token and
// the code exchange must pass, the scopes it must grant, the user a reconnect must come back as,
// and which links the connection can bind.

import { env, runInDurableObject } from "cloudflare:test";
import { generateKeyPair } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import { getRedirectUri, RESOURCES, type Env } from "../../src/pagerduty-env";
import { ACME, ALICE, BOB, DAVE, EURO, FakePagerDuty, accountStub, failure, hooks, json, seedAccount, unwrap, type FakeUser } from "./fake-pagerduty";

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * Runs a first connect up to PagerDuty's callback, PagerDuty authorizing `who`. Only refusals are
 * reached here: a grant that goes live mints the account entrypoint, which the test pool can't.
 */
async function connect(pd: FakePagerDuty, who: FakeUser, codeChallenge?: string) {
  const userObjectId = env.USER_ACCOUNT.newUniqueId().toString();
  const initiation = generateNonce();
  await hooks().installCallback(userObjectId, initiation);
  return { userObjectId, result: await authorize(pd, userObjectId, who, initiation, codeChallenge) };
}

/** Reconnects `who`'s account as PagerDuty authorizing `as`, up to the grant it stages. */
async function stageReconnect(pd: FakePagerDuty, who: FakeUser, as = who) {
  const userObjectId = await seedAccount(pd, who);
  await hooks().installCallback(userObjectId, generateNonce());
  const { url } = unwrap(await hooks().user(userObjectId, "reconnect")) as { url: string };
  return { userObjectId, result: await authorize(pd, userObjectId, as, url.split("/").at(-1)!) };
}

/** As `stageReconnect`, committing the grant. */
async function reconnect(pd: FakePagerDuty, who: FakeUser, as = who) {
  const staged = await stageReconnect(pd, who, as);
  const { userObjectId, result } = staged;
  if ("handoff" in result!) unwrap(await hooks().user(userObjectId, "commitReconnect", result.handoff.ticket));
  return staged;
}

/**
 * Takes the account through PagerDuty's authorization of `who`, from an armed initiation nonce.
 * PagerDuty holds the code to the authorize request's PKCE challenge, or to `codeChallenge`.
 */
async function authorize(pd: FakePagerDuty, userObjectId: string, who: FakeUser, initiation: string, codeChallenge?: string) {
  return await runInDurableObject(accountStub(userObjectId), async instance => {
    const flow = await instance.beginOAuthFlow(initiation, getRedirectUri(env as Env));
    if (!flow) throw new Error("the connect flow did not start");
    const code = `code-${crypto.randomUUID()}`;
    pd.codes.set(code, { userId: who.id, codeChallenge: codeChallenge ?? flow.codeChallenge });
    try {
      return await instance.acceptAuthCode(code, flow.oauthNonce);
    } catch (error) {
      return { error: (error as Error).message };
    }
  });
}

describe("connecting", () => {
  it("takes the user, account and US region from the ID token, and the user's details from PagerDuty", async () => {
    const pd = new FakePagerDuty().install();
    pd.users.get(ALICE.id)!.name = "Alice Liddell";
    const { userObjectId } = await reconnect(pd, ALICE);
    expect(await accountStub(userObjectId).getIdentity()).toMatchObject({
      userId: ALICE.id, accountId: ACME.id, subdomain: "acme", region: "us", email: ALICE.email, name: "Alice Liddell", role: "user",
    });
    expect(pd.matching("GET", /^\/users\/me$/)[0].url.origin).toBe("https://api.pagerduty.com");
    expect(unwrap(await hooks().user(userObjectId, "describe"))).toMatchObject({
      displayName: "Alice Liddell", uniqueName: "alice@acme.test · acme.pagerduty.com",
    });
  });

  it("reads an EU account's region from the audience and asks PagerDuty's EU host", async () => {
    const pd = new FakePagerDuty().install();
    const { userObjectId } = await reconnect(pd, DAVE);
    expect(await accountStub(userObjectId).getIdentity()).toMatchObject({ accountId: EURO.id, subdomain: "euro", region: "eu" });
    expect(pd.matching("GET", /^\/users\/me$/)[0].url.origin).toBe("https://api.eu.pagerduty.com");
  });

  it("falls back to the region claim when the audience names no REST host", async () => {
    const pd = new FakePagerDuty().install();
    pd.claims = (_user, claims) => ({ ...claims, aud: ["test-client-id"] });
    const { userObjectId } = await reconnect(pd, DAVE);
    expect(await accountStub(userObjectId).getIdentity()).toMatchObject({ region: "eu" });
    expect(pd.matching("GET", /^\/users\/me$/)[0].url.origin).toBe("https://api.eu.pagerduty.com");
  });

  it("refuses an ID token that doesn't name the account", async () => {
    const pd = new FakePagerDuty().install();
    pd.claims = (_user, { account_id: _account, ...claims }) => claims;
    const { result } = await connect(pd, ALICE);
    expect(result).toEqual({ error: expect.stringMatching(/Could not read which PagerDuty user/) });
  });

  it.each<[string, (pd: FakePagerDuty) => Promise<void> | void]>([
    ["signed with a key PagerDuty never published", async pd => {
      pd.idTokenKey = (await generateKeyPair("RS256")).privateKey;
    }],
    ["from another issuer, such as the identity host PagerDuty's docs name", pd => {
      pd.claims = (_user, claims) => ({ ...claims, iss: "https://identity.pagerduty.com/global/oauth/anonymous" });
    }],
    ["that has expired", pd => {
      pd.claims = (_user, claims) => ({ ...claims, exp: Math.floor(Date.now() / 1000) - 60 });
    }],
    ["for another app", pd => {
      pd.claims = (_user, claims) => ({ ...claims, aud: ["https://api.pagerduty.com", "other-client-id"] });
    }],
  ])("refuses an ID token %s, before asking who the user is", async (_name, tamper) => {
    const pd = new FakePagerDuty().install();
    await tamper(pd);
    const { result } = await connect(pd, ALICE);
    expect(result).toEqual({ error: expect.stringMatching(/Could not read which PagerDuty user/) });
    expect(pd.matching("GET", /^\/users\/me$/)).toHaveLength(0);
  });

  it("sends the PKCE verifier its authorize request committed to, which PagerDuty checks", async () => {
    const pd = new FakePagerDuty().install();
    const { result } = await connect(pd, ALICE, "a-challenge-the-gatekeeper-never-sent");
    expect(result).toHaveProperty("error");
    expect(pd.matching("GET", /^\/users\/me$/)).toHaveLength(0);
    const exchange = pd.requests.find(r => r.url.pathname === "/oauth/token")!;
    expect(new URLSearchParams(exchange.body).get("code_verifier")).toMatch(/^[\w-]{43,128}$/);
  });

  it("refuses a grant PagerDuty silently narrowed, naming what it dropped", async () => {
    const pd = new FakePagerDuty().install();
    pd.grantedScopes = "openid incidents.read";
    const { userObjectId, result } = await connect(pd, ALICE);
    expect(result).toMatchObject({
      refused: { title: "The PagerDuty app is missing permissions", detail: expect.stringMatching(/incidents\.write, services\.read/) },
    });
    expect(failure(await hooks().user(userObjectId, "describe"))).toMatch(/Reconnect the PagerDuty account/);
  });

  it("keeps a reconnect's grant inactive until the Workshop commits it", async () => {
    const pd = new FakePagerDuty().install();
    pd.users.get(ALICE.id)!.name = "Alice Liddell";
    const { userObjectId, result } = await stageReconnect(pd, ALICE);
    const account = accountStub(userObjectId);
    const before = (await account.getCredentials()).creds.accessToken;
    expect(await account.getIdentity()).toMatchObject({ name: "Alice" });
    if (!result || !("handoff" in result)) throw new Error("the reconnect staged no grant");
    unwrap(await hooks().user(userObjectId, "commitReconnect", result.handoff.ticket));
    expect((await account.getCredentials()).creds.accessToken).not.toBe(before);
    expect(await account.getIdentity()).toMatchObject({ name: "Alice Liddell" });
  });

  it("clears the connect timeout once an account is connected, not on an unknown nonce or a refused grant", async () => {
    const pd = new FakePagerDuty().install();
    const alarmAfter = async (scopes?: string) => {
      if (scopes !== undefined) pd.grantedScopes = scopes;
      const userObjectId = env.USER_ACCOUNT.newUniqueId().toString();
      const initiation = generateNonce();
      await hooks().installCallback(userObjectId, initiation);
      await runInDurableObject(accountStub(userObjectId), async (instance, state) => {
        // This pool cannot mint the decorated account entrypoint; its undecorated twin stands in.
        Object.defineProperty(state.exports, "GatekeeperUserImpl", { value: Reflect.get(state.exports, "TestUser") });
        expect(await instance.acceptAuthCode("code", "unknown-nonce")).toBeNull();
        expect(await state.storage.getAlarm()).not.toBeNull();
      });
      const result = await authorize(pd, userObjectId, ALICE, initiation);
      const alarm = await runInDurableObject(accountStub(userObjectId), (_instance, state) => state.storage.getAlarm());
      return { result, alarm };
    };
    expect(await alarmAfter()).toMatchObject({ result: { handoff: { ticket: "connected" } }, alarm: null });
    expect(await alarmAfter("openid incidents.read")).toMatchObject({
      result: { refused: {} }, alarm: expect.any(Number),
    });
  });

  it("clears the account's alarm once a reconnect is staged", async () => {
    const pd = new FakePagerDuty().install();
    const userObjectId = await seedAccount(pd, ALICE);
    await hooks().installCallback(userObjectId, generateNonce());
    const { url } = unwrap(await hooks().user(userObjectId, "reconnect")) as { url: string };
    await runInDurableObject(accountStub(userObjectId), async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await authorize(pd, userObjectId, ALICE, url.split("/").at(-1)!)).toHaveProperty("handoff");
    await runInDurableObject(accountStub(userObjectId), async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("refuses a reconnect that comes back as another user", async () => {
    const pd = new FakePagerDuty().install();
    const { userObjectId, result } = await reconnect(pd, ALICE, BOB);
    expect(result).toMatchObject({ refused: { title: "That's a different PagerDuty user" } });
    expect(await accountStub(userObjectId).getIdentity()).toMatchObject({ userId: ALICE.id });
  });

  it("does not resurrect identity storage when revoke() lands during a getIdentity() refresh", async () => {
    const pd = new FakePagerDuty().install();
    const userObjectId = await seedAccount(pd, ALICE);
    let revoked = false;
    pd.on("GET", /^\/users\/me$/, async () => {
      if (!revoked) {
        revoked = true;
        await runInDurableObject(accountStub(userObjectId), instance => instance.revoke());
      }
      return json({
        user: { id: ALICE.id, name: "Alice Refreshed", email: ALICE.email, role: ALICE.role },
      });
    });

    const outcome = await runInDurableObject(accountStub(userObjectId), instance =>
      instance.getIdentity({ maxAgeMs: 0 }).then(
        () => ({ ok: true }),
        (error: Error) => ({ error: error.message }),
      ));
    expect(outcome).toEqual({ error: expect.stringMatching(/Reconnect the PagerDuty account/) });
    const remainingKeys = await runInDurableObject(accountStub(userObjectId),
      (_instance, state) => [...state.storage.kv.list()].map(([k]) => k));
    expect(remainingKeys).toEqual([]);
  });

  it("does not let a slower older reconnect clobber a newer reconnect's staged grant", async () => {
    const pd = new FakePagerDuty().install();
    const userObjectId = await seedAccount(pd, ALICE);
    await hooks().installCallback(userObjectId, generateNonce());

    // Reconnect B runs to staging while Reconnect A, its code exchanged, is reading its user.
    const { url: urlA } = unwrap(await hooks().user(userObjectId, "reconnect")) as { url: string };
    let stageBTicket: string | undefined;
    let enteredB = false;
    pd.on("GET", /^\/users\/me$/, async () => {
      if (!enteredB) {
        enteredB = true;
        pd.users.get(ALICE.id)!.name = "Alice Reconnect B";
        const { url: urlB } = unwrap(await hooks().user(userObjectId, "reconnect")) as { url: string };
        const resultB = await authorize(pd, userObjectId, ALICE, urlB.split("/").at(-1)!);
        if (!resultB || !("handoff" in resultB)) throw new Error("Reconnect B did not stage a grant");
        stageBTicket = resultB.handoff.ticket;
      }
      return undefined;
    });

    const outcomeA = await authorize(pd, userObjectId, ALICE, urlA.split("/").at(-1)!);
    expect(outcomeA).toEqual({ error: expect.stringMatching(/reconnected again/i) });
    expect(stageBTicket).toBeTruthy();

    // Reconnect B's staged ticket must still commit cleanly.
    unwrap(await hooks().user(userObjectId, "commitReconnect", stageBTicket!));
    expect(await accountStub(userObjectId).getIdentity()).toMatchObject({ name: "Alice Reconnect B" });
  });
});

describe("binding", () => {
  it.each([
    ["https://acme.pagerduty.com", "account"],
    ["https://acme.pagerduty.com/teams/PTEAM01", "team"],
    ["https://acme.pagerduty.com/service-directory/PSVC001/activity", "service"],
    ["https://acme.pagerduty.com/incidents/PINC001", "incident"],
    ["https://acme.pagerduty.com/schedules/PSCH001", "schedule"],
  ] as const)("binds %s as the %s", async (url, kind) => {
    const pd = new FakePagerDuty().install();
    const userObjectId = await seedAccount(pd, ALICE);
    expect(unwrap(await hooks().user(userObjectId, "getGatekeeperClassFor", url))).toMatchObject({ resource: RESOURCES[kind] });
  });

  it("binds an EU account's links to an EU connection", async () => {
    const pd = new FakePagerDuty().install();
    const userObjectId = await seedAccount(pd, DAVE);
    const bound = unwrap(await hooks().user(userObjectId, "getGatekeeperClassFor", "https://euro.eu.pagerduty.com/teams/PTEAM09"));
    expect(bound).toMatchObject({ resource: RESOURCES.team });
  });

  it.each([
    ["https://other.pagerduty.com/teams/PTEAM01", /other\.pagerduty\.com, but this connection is to acme\.pagerduty\.com/],
    ["https://acme.eu.pagerduty.com/teams/PTEAM01", /acme\.eu\.pagerduty\.com, but this connection is to acme\.pagerduty\.com/],
    ["https://example.com/teams/PTEAM01", /Not a PagerDuty link/],
    ["https://acme.pagerduty.com/users/PALICE1", /Not a PagerDuty link/],
  ])("refuses %s", async (url, message) => {
    const pd = new FakePagerDuty().install();
    const userObjectId = await seedAccount(pd, ALICE);
    expect(failure(await hooks().user(userObjectId, "getGatekeeperClassFor", url))).toMatch(message);
  });
});
