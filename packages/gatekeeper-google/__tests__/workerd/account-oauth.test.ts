import {env, exports} from "cloudflare:workers";
import {runInDurableObject, SELF} from "cloudflare:test";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import type {GatekeeperConnectOptions} from "@gadgets/workshop-shared/gatekeeper";
import {GatekeeperUserImpl, GatekeeperVendor, type UserAccount} from "../../src/google";
import {TestHookInitiator} from "./worker";

// Connecting and reconnecting a Google account over the Worker's own routes, with Google's token
// endpoint faked: what each request answers, what the Workshop is told, and what the account
// stores, by its literal keys. What the pages say is not asserted.

const BASE = "http://localhost:8787/gatekeeper/google";
const DOC = "https://docs.google.com/document/d/:docId/*";
const BIGQUERY = "https://bigquery.googleapis.com/:projectId/*";
const IDENTITY = [
  "https://www.googleapis.com/auth/userinfo.email", "https://www.googleapis.com/auth/userinfo.profile", "openid",
];
const DOC_SCOPES = [
  "https://www.googleapis.com/auth/documents", "https://www.googleapis.com/auth/drive.metadata.readonly",
];
const BIGQUERY_SCOPE = "https://www.googleapis.com/auth/bigquery";
const NONCE = /^[0-9a-f]{64}$/;

const testEnv = env as unknown as {UserAccount: DurableObjectNamespace<UserAccount>};

/** What the Workshop was told, in order, and what its connect callback does when told. */
let workshop: {told: string[]; refuse?: string};
/** The form each token request posted, and Google's answer to the next. */
let google: {exchanges: Record<string, string>[]; answer: () => Response};

/**
 * The Workshop's connect callback. An account stores it, so it has to be a stub to an entrypoint of
 * the pool's Worker: it is this one's, given the callback's methods here.
 */
const callbackMethods = TestHookInitiator.prototype as unknown as Record<string, (arg: never) => Promise<unknown>>;
callbackMethods.complete = async (user: Fetcher<GatekeeperUserImpl>) => {
  // Reached through the handle it was given, while the account waits for this answer.
  workshop.told.push(`complete ${await user.getAuthenticatedEmail()}`);
  if (workshop.refuse) throw new Error(workshop.refuse);
  return {targetOrigin: "https://workshop.example", ticket: "ticket-connect"};
};
callbackMethods.reconnectComplete = async (stageId: string) => {
  workshop.told.push(`reconnectComplete ${stageId}`);
  return {targetOrigin: "https://workshop.example", ticket: "ticket-reconnect"};
};

const workerExports = exports as unknown as Cloudflare.Exports & {
  TestHookInitiator(options: {props: {hooks: string}}): Fetcher;
};
const connectCallback = (from = workerExports) => from.TestHookInitiator({props: {hooks: "connect"}});

function grant(refreshToken: string, scopes: string[]): Response {
  return Response.json({
    access_token: `${refreshToken}-access`, refresh_token: refreshToken, expires_in: 3600, scope: scopes.join(" "),
  });
}

beforeEach(() => {
  workshop = {told: []};
  google = {exchanges: [], answer: () => grant("first", [...IDENTITY, ...DOC_SCOPES])};
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (request.url === "https://oauth2.googleapis.com/token") {
      google.exchanges.push(Object.fromEntries(new URLSearchParams(await request.text())));
      return google.answer();
    }
    if (request.url === "https://www.googleapis.com/oauth2/v3/userinfo") {
      const holder = request.headers.get("Authorization")?.replace(/^Bearer (.*)-access$/, "$1");
      return Response.json({sub: `sub-${holder}`, email: `${holder}@example.com`, email_verified: true});
    }
    throw new Error(`Unexpected request: ${request.url}`);
  });
});

afterEach(() => vi.unstubAllGlobals());

/** Asks the Worker for `url` as the pop-up's browser does, without following a redirect. */
const browse = (url: string) => SELF.fetch(url, {redirect: "manual"});
const callback = (params: Record<string, string>) => browse(`${BASE}/oauth?${new URLSearchParams(params)}`);

/** A pop-up's account and nonce, as the link it opens names them. */
function linked(url: string): {id: string; nonce: string} {
  const [id, nonce] = url.slice(`${BASE}/`.length).split("/");
  expect(url).toBe(`${BASE}/${id}/${nonce}`);
  expect([id, nonce]).toEqual([expect.stringMatching(NONCE), expect.stringMatching(NONCE)]);
  return {id: id!, nonce: nonce!};
}

/** Opens a connect link, and returns the consent it sends the browser to. */
async function consent(url: string): Promise<URLSearchParams> {
  const response = await browse(url);
  expect(response.status).toBe(302);
  const location = new URL(response.headers.get("Location")!);
  expect(`${location.origin}${location.pathname}`).toBe("https://accounts.google.com/o/oauth2/v2/auth");
  return location.searchParams;
}

const connect = (options: GatekeeperConnectOptions = {resourceUrlPatterns: [DOC]}) =>
  new GatekeeperVendor({exports} as never, env as never)
    .connectAccount(connectCallback() as never, options).then(({url}) => url);

const user = (userObjectId: string) =>
  new GatekeeperUserImpl({props: {userObjectId}, exports} as never, env as never);

/** Everything the account stores but its callback, and when its alarm is set for. */
function stored(id: string): Promise<{kv: Record<string, any>; alarm: number | null}> {
  return runInDurableObject(testEnv.UserAccount.get(testEnv.UserAccount.idFromString(id)),
    async (_instance: UserAccount, {storage}: DurableObjectState) => ({
      kv: Object.fromEntries([...storage.kv.list()].filter(([key]) => key !== "callback")),
      alarm: await storage.getAlarm(),
    }));
}

/** Stores `values` in the account, beside the Workshop's callback. */
function store(id: string, values: Record<string, unknown>): Promise<void> {
  return runInDurableObject(testEnv.UserAccount.get(testEnv.UserAccount.idFromString(id)),
    (_instance: UserAccount, {storage, exports: from}: DurableObjectState) => {
      storage.kv.put("callback", connectCallback(from as unknown as typeof workerExports));
      for (const [key, value] of Object.entries(values)) storage.kv.put(key, value);
    });
}

/** Runs `call` and returns the message it was refused with, for calls whose stubs vitest cannot await. */
async function refusal(call: () => Promise<unknown>): Promise<string> {
  try {
    await call();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("The call was not refused.");
}

/** What a connected account stores, whose grant came with `refreshToken`. */
const live = (refreshToken: string, scopes: string[]) => ({
  refreshToken,
  accessToken: {token: `${refreshToken}-access`, expires: expect.any(Date)},
  credentialsId: expect.any(String),
  grantedScopes: scopes,
});

/** A Doc account connected as a deployment before this one stored it. */
async function connectedAccount(): Promise<string> {
  const id = testEnv.UserAccount.newUniqueId().toString();
  await store(id, {
    refreshToken: "first",
    accessToken: {token: "first-access", expires: new Date(Date.now() + 3_600_000)}, credentialsId: "credentials-1",
    grantedScopes: [...IDENTITY, ...DOC_SCOPES], grantedResources: [DOC], grantedResourceTypeIds: ["document"],
  });
  return id;
}

describe("connecting a Google account", () => {
  it("exchanges the consent's code, stores the grant and hands the browser the Workshop's ticket", async () => {
    const url = await connect();
    const {id, nonce} = linked(url);
    expect(await stored(id)).toEqual({
      kv: {oauthFlow: {
        value: nonce, expiresAt: expect.any(Number), stage: "initiation", mode: "connect", requestedResources: [DOC],
      }},
      alarm: expect.any(Number),
    });

    const asked = await consent(url);
    const {state, scope, ...rest} = Object.fromEntries(asked);
    expect(rest).toEqual({
      client_id: "test-client", redirect_uri: `${BASE}/oauth`, response_type: "code",
      access_type: "offline", prompt: "consent", include_granted_scopes: "true",
    });
    expect(scope!.split(" ").toSorted()).toEqual([...IDENTITY, ...DOC_SCOPES].toSorted());
    const [stateId, oauthNonce] = state!.split(":");
    expect(stateId).toBe(id);
    expect(oauthNonce).not.toBe(nonce);
    expect((await stored(id)).kv).toEqual({oauthFlow: {
      value: oauthNonce, expiresAt: expect.any(Number), stage: "oauth", mode: "connect",
      requestedResources: [DOC], oauthRedirectUri: `${BASE}/oauth`,
    }});

    const landed = await callback({state: state!, code: "code-1"});
    expect(landed.status).toBe(200);
    expect(await landed.text()).toContain("ticket-connect");
    expect(google.exchanges).toEqual([{
      code: "code-1", client_id: "test-client", client_secret: "test-secret",
      redirect_uri: `${BASE}/oauth`, grant_type: "authorization_code",
    }]);
    expect(workshop.told).toEqual(["complete first@example.com"]);
    // The alarm that would have deleted an account nobody finished connecting is gone.
    expect(await stored(id)).toEqual({
      kv: {
        ...live("first", [...IDENTITY, ...DOC_SCOPES]),
        grantedResources: [DOC], grantedResourceTypeIds: ["document"],
      },
      alarm: null,
    });
    expect(await user(id).getAuthenticatedEmail()).toBe("first@example.com");

    // The link and the callback each work once.
    expect((await browse(url)).status).toBe(200);
    expect((await callback({state: state!, code: "code-2"})).status).toBe(200);
    expect(google.exchanges).toHaveLength(1);
    expect(workshop.told).toHaveLength(1);
  });

  it("asks a sign-in for no resource, and deletes its grant soon after", async () => {
    const url = await connect({scopes: "auth"});
    const asked = await consent(url);
    expect(asked.get("scope")!.split(" ").toSorted()).toEqual([...IDENTITY].toSorted());
    google.answer = () => grant("first", IDENTITY);
    expect((await callback({state: asked.get("state")!, code: "code-1"})).status).toBe(200);

    const {kv, alarm} = await stored(linked(url).id);
    expect(kv).toEqual({
      ...live("first", IDENTITY), grantedResources: [], grantedResourceTypeIds: [], deleteCredentialsOnAlarm: true,
    });
    expect(alarm! - Date.now()).toBeLessThanOrEqual(2 * 60 * 1000);
  });

  it("keeps no credentials when the Workshop does not take the account", async () => {
    const url = await connect();
    const state = (await consent(url)).get("state")!;
    workshop.refuse = "The Workshop is unavailable.";
    expect(await refusal(() => callback({state, code: "code-1"}))).toContain("The Workshop is unavailable.");
    expect((await stored(linked(url).id)).kv).not.toHaveProperty("refreshToken");
  });

  it("spends the attempt when Google refuses the code", async () => {
    const url = await connect();
    const state = (await consent(url)).get("state")!;
    google.answer = () => Response.json({error: "invalid_grant", error_description: "Bad code."}, {status: 400});
    expect(await refusal(() => callback({state, code: "code-1"}))).toContain("invalid_grant");
    expect((await stored(linked(url).id)).kv).toEqual({});
    expect((await callback({state, code: "code-1"})).status).toBe(200);
    expect(google.exchanges).toHaveLength(1);
    expect(workshop.told).toEqual([]);
  });

  it("spends the attempt when consent is denied", async () => {
    const url = await connect();
    const state = (await consent(url)).get("state")!;
    expect((await callback({state, error: "access_denied"})).status).toBe(400);
    expect((await stored(linked(url).id)).kv).toEqual({});

    expect((await callback({state, error: "access_denied"})).status).toBe(200);
    expect((await callback({state, code: "code-1"})).status).toBe(200);
    expect([google.exchanges, workshop.told]).toEqual([[], []]);
  });

  it("refuses a state that is missing, malformed or of another attempt, leaving the live one usable", async () => {
    const url = await connect();
    const {id, nonce} = linked(url);
    const state = (await consent(url)).get("state")!;
    const pending = await stored(id);

    expect((await callback({code: "code-1"})).status).toBe(400);
    for (const malformed of ["nonsense", id, `${id}:short`, `${"0".repeat(64)}:${"0".repeat(64)}`]) {
      expect((await callback({state: malformed, code: "code-1"})).status, malformed).toBe(400);
    }
    // No code: refused before the attempt is spent.
    expect((await callback({state})).status).toBe(400);
    // The link's own nonce is not the consent's, and nor is another's.
    for (const other of [nonce, "0".repeat(64)]) {
      expect(await (await callback({state: `${id}:${other}`, code: "code-1"})).text()).not.toContain("ticket-");
      await (await callback({state: `${id}:${other}`, error: "access_denied"})).text();
    }
    expect(await stored(id)).toEqual(pending);
    expect([google.exchanges, workshop.told]).toEqual([[], []]);

    expect(await (await callback({state, code: "code-1"})).text()).toContain("ticket-connect");
  });

  it("finishes a consent that was open when this version was deployed, unless it has expired", async () => {
    const attempt = async (expiresAt: number) => {
      const id = testEnv.UserAccount.newUniqueId().toString();
      await store(id, {oauthFlow: {
        value: "a".repeat(64), expiresAt, stage: "oauth", mode: "connect", requestedResources: [DOC],
        oauthRedirectUri: "https://earlier.example/oauth",
      }});
      const landed = await callback({state: `${id}:${"a".repeat(64)}`, code: "code-1"});
      return (await landed.text()).includes("ticket-connect");
    };
    expect(await attempt(Date.now() - 1)).toBe(false);
    expect(google.exchanges).toEqual([]);
    expect(await attempt(Date.now() + 60_000)).toBe(true);
    // Google requires the URI the consent was asked with.
    expect(google.exchanges).toEqual([expect.objectContaining({redirect_uri: "https://earlier.example/oauth"})]);
  });
});

describe("reconnecting a Google account", () => {
  it("stages the new grant, and makes it live only when its own stage is committed", async () => {
    const id = await connectedAccount();
    const before = await stored(id);
    expect(await user(id).ensureResources([DOC])).toEqual({});

    const {url} = await user(id).ensureResources([BIGQUERY]);
    const asked = await consent(url!);
    expect(linked(url!).id).toBe(id);
    expect(asked.get("scope")!.split(" ").toSorted())
      .toEqual([...IDENTITY, ...DOC_SCOPES, BIGQUERY_SCOPE].toSorted());
    const granted = [...IDENTITY, ...DOC_SCOPES, BIGQUERY_SCOPE];
    google.answer = () => grant("second", granted);
    const landed = await callback({state: asked.get("state")!, code: "code-1"});
    expect(landed.status).toBe(200);
    expect(await landed.text()).toContain("ticket-reconnect");

    const staged = (await stored(id)).kv.stagedCredentials;
    expect(staged).toEqual({
      creds: {
        refreshToken: "second", accessToken: {token: "second-access", expires: expect.any(Date)},
        grantedScopes: granted, requestedResources: [DOC, BIGQUERY],
      },
      stageId: expect.stringMatching(NONCE), expiresAt: expect.any(Number),
    });
    expect(workshop.told).toEqual([`reconnectComplete ${staged.stageId}`]);
    // Everything bound to the account goes on using the grant it had.
    expect((await stored(id)).kv).toEqual({...before.kv, stagedCredentials: staged});
    expect(await user(id).getAuthenticatedEmail()).toBe("first@example.com");

    expect(await refusal(() => user(id).commitReconnect("f".repeat(64)))).toContain("No reconnect is awaiting");
    expect((await stored(id)).kv).toEqual({...before.kv, stagedCredentials: staged});
    await user(id).commitReconnect(staged.stageId);
    const {kv} = await stored(id);
    expect(kv).toEqual({
      ...live("second", granted), grantedResources: [DOC, BIGQUERY], grantedResourceTypeIds: ["document", "bigquery"],
    });
    expect(kv.credentialsId).not.toBe("credentials-1");
    expect(await user(id).getAuthenticatedEmail()).toBe("second@example.com");
    expect(await refusal(() => user(id).commitReconnect(staged.stageId))).toContain("No reconnect is awaiting");
  });

  it("leaves the account as it was when consent is denied or the link is superseded", async () => {
    const id = await connectedAccount();
    const before = await stored(id);
    const first = (await consent((await user(id).reconnect()).url)).get("state")!;
    const {url} = await user(id).reconnect();
    // Asking for a second link spends the first one's consent.
    expect(await (await callback({state: first, code: "code-1"})).text()).not.toContain("ticket-");
    expect(google.exchanges).toEqual([]);

    const second = (await consent(url)).get("state")!;
    expect((await callback({state: second, error: "access_denied"})).status).toBe(400);
    expect(await stored(id)).toEqual(before);
    expect(workshop.told).toEqual([]);
  });

  it("commits credentials an earlier deployment staged, and none whose time has passed", async () => {
    const stage = (stageId: string, expiresAt: number) => ({stagedCredentials: {
      creds: {
        refreshToken: "second", accessToken: {token: "second-access", expires: new Date(Date.now() + 3_600_000)},
        grantedScopes: [...IDENTITY, BIGQUERY_SCOPE], requestedResources: [BIGQUERY],
      },
      stageId, expiresAt,
    }});
    const id = await connectedAccount();
    await store(id, stage("stage-1", Date.now() - 1));
    expect(await refusal(() => user(id).commitReconnect("stage-1"))).toContain("No reconnect is awaiting");
    expect((await stored(id)).kv.refreshToken).toBe("first");

    await store(id, stage("stage-2", Date.now() + 60_000));
    await user(id).commitReconnect("stage-2");
    expect((await stored(id)).kv).toMatchObject({
      refreshToken: "second", grantedResources: [DOC, BIGQUERY], grantedResourceTypeIds: ["document", "bigquery"],
    });
  });
});
