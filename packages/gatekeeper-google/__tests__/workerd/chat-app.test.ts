// The Cloudflare OS Chat app, end to end inside the gatekeeper worker: Google's add-on events are
// signed with a test key and sent to the worker's own fetch handler, and Google (its token endpoint
// and the Chat API) is the fetch mock below.

import {env} from "cloudflare:workers";
import {SELF, runInDurableObject} from "cloudflare:test";
import {SignJWT, exportJWK, generateKeyPair, importSPKI, jwtVerify} from "jose";
import {afterEach, beforeAll, beforeEach, expect, inject, it, vi} from "vitest";
import {INTERACTION_DEADLINE_MS, chatAppTokens, handleChatAppEvent, type ChatAppEnv} from "../../src/chat-app";
import type {ChatMessageRaw, ChatSpaceRaw, ChatUserRaw} from "../../src/chat-api";
import type {ChatHookDriver} from "../../src/chat-hooks";

declare module "vitest" {
  interface ProvidedContext {
    /** The public half of the Chat app's service-account key (vitest.worker.config.ts). */
    chatAppPublicKey: string;
  }
}

const testEnv = env as unknown as ChatAppEnv & {ChatHookDriver: DurableObjectNamespace<ChatHookDriver>};

// Each test uses a fresh space, so that no other test's state shares its space driver.
let SPACE: string;
let THREAD: string;
const EVENTS_URL = "http://localhost:8787/gatekeeper/google/chat/events";
const APP_ACCOUNT = "service-1234567890@gcp-sa-gsuiteaddons.iam.gserviceaccount.com";
const NOT_CONNECTED = "No gadget is connected to this conversation yet. " +
  "To connect one, open a gadget's Connections in Cloudflare OS, add \"Google Chat Bot\", and turn on its hook.";
const HELLO = `Hi, I'm Cloudflare OS. ${NOT_CONNECTED}`;

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {status, headers: {"Content-Type": "application/json"}});

let signingKey: CryptoKey;
let jwks: unknown;

beforeAll(async () => {
  const keys = await generateKeyPair("RS256");
  signingKey = keys.privateKey;
  jwks = {keys: [{...await exportJWK(keys.publicKey), kid: "test", alg: "RS256", use: "sig"}]};
});

beforeEach(() => {
  SPACE = `spaces/${crypto.randomUUID().replaceAll("-", "")}`;
  THREAD = `${SPACE}/threads/T1`;
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

type Posted = {
  bearer: string | null;
  requestId: string | null;
  replyOption: string | null;
  body: {text: string; thread?: {name: string}; privateMessageViewer?: {name: string}};
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Google: its token endpoint minting `app-token` for the app's key, and Chat taking the app's posts. */
function mockGoogle() {
  const google = {
    /** The signed assertions each token request exchanged. */
    assertions: [] as string[],
    /** Refuse the service account, as for a deleted key. */
    refuseTokens: false,
    /** Never answer token or post requests, which then end only when their signal aborts. */
    stall: false,
    /** Settled once a request is left unanswered. */
    stalled: Promise.withResolvers<void>(),
    posted: [] as Posted[],
  };
  /** No answer, as from a Google that has stopped responding, until `init.signal` aborts. */
  const hang = (init: RequestInit) => {
    google.stalled.resolve();
    const {promise, reject} = Promise.withResolvers<Response>();
    init.signal?.addEventListener("abort", () => reject(init.signal!.reason), {once: true});
    return promise;
  };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = (init.method ?? "GET").toUpperCase();
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs") return json(jwks);
    if (url.href === "https://oauth2.googleapis.com/token" && method === "POST") {
      if (google.stall) return await hang(init);
      const form = new URLSearchParams(String(init.body));
      if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer") {
        return json({error: "unsupported_grant_type"}, 400);
      }
      google.assertions.push(form.get("assertion")!);
      if (google.refuseTokens) return json({error: "invalid_grant"}, 400);
      return json({access_token: "app-token", expires_in: 3600, token_type: "Bearer"});
    }
    if (url.hostname === "chat.googleapis.com" && url.pathname === `/v1/${SPACE}/messages` && method === "POST") {
      if (google.stall) return await hang(init);
      const body = JSON.parse(init.body as string) as Posted["body"];
      google.posted.push({
        bearer: new Headers(init.headers).get("Authorization"), requestId: url.searchParams.get("requestId"),
        replyOption: url.searchParams.get("messageReplyOption"), body,
      });
      return json({name: `${SPACE}/messages/app-${google.posted.length}`, sender: {name: "users/app", type: "BOT"}, ...body});
    }
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  return google;
}

async function signedToken({audience = EVENTS_URL, email = APP_ACCOUNT, key = signingKey, expires = true} = {}): Promise<string> {
  const jwt = new SignJWT({email, email_verified: true})
    .setProtectedHeader({alg: "RS256", kid: "test"})
    .setIssuer("https://accounts.google.com").setAudience(audience)
    .setIssuedAt();
  return await (expires ? jwt.setExpirationTime("5m") : jwt).sign(key);
}

/** Send the app an event as Google does, signed unless `token` is null. */
async function send(event: unknown, {token}: {token?: string | null} = {}): Promise<Response> {
  const bearer = token === undefined ? await signedToken() : token;
  return await SELF.fetch(EVENTS_URL, {
    method: "POST",
    headers: {...(bearer === null ? {} : {Authorization: `Bearer ${bearer}`}), "Content-Type": "application/json"},
    body: typeof event === "string" ? event : JSON.stringify(event),
  });
}

/** Bob @mentions the app in a threaded space, with whatever the case changes. */
function mention({user, space, message}: {user?: ChatUserRaw | null; space?: ChatSpaceRaw; message?: ChatMessageRaw} = {}) {
  return {chat: {
    ...(user === null ? {} : {user: user ?? {name: "users/bob", displayName: "Bob", type: "HUMAN"}}),
    messagePayload: {
      space: {name: SPACE, spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES", ...space},
      message: {
        name: `${SPACE}/messages/m1`, sender: {name: "users/bob", type: "HUMAN"},
        text: "@Cloudflare OS hi", argumentText: " hi", thread: {name: THREAD}, space: {name: SPACE}, ...message,
      },
    },
  }};
}

/** Ada adds the app to the space at `eventTime`. */
const added = (eventTime: string) => ({chat: {
  user: {name: "users/ada", type: "HUMAN"}, eventTime,
  addedToSpacePayload: {space: {name: SPACE, spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES"}},
}});

const driver = () => testEnv.ChatHookDriver.get(testEnv.ChatHookDriver.idFromName(SPACE));

/** Everything the space's driver stored, and its alarm. */
const driverState = () => runInDurableObject(driver(), async (_instance: unknown, state: DurableObjectState) => ({
  entries: [...state.storage.kv.list()], alarm: await state.storage.getAlarm(),
}));

it("is not there when the deployment has not configured the app", async () => {
  const google = mockGoogle();
  const request = new Request(EVENTS_URL, {
    method: "POST", headers: {Authorization: `Bearer ${await signedToken()}`}, body: JSON.stringify(mention()),
  });
  const response = await handleChatAppEvent(request, {} as Parameters<typeof handleChatAppEvent>[1], {} as Cloudflare.Exports);

  expect(response.status).toBe(404);
  expect(google.posted).toEqual([]);
});

it("refuses events not signed by Google for this endpoint as the app's add-on account", async () => {
  const google = mockGoogle();

  expect((await send(mention(), {token: null})).status).toBe(401);
  expect((await send(mention(), {token: await signedToken({email: "someone@test.iam.gserviceaccount.com"})})).status).toBe(401);
  expect((await send(mention(), {token: await signedToken({audience: "http://localhost:8787/gatekeeper/google/pubsub"})})).status).toBe(401);
  const forger = await generateKeyPair("RS256");
  expect((await send(mention(), {token: await signedToken({key: forger.privateKey})})).status).toBe(401);
  // A token that never expires could be replayed forever.
  expect((await send(mention(), {token: await signedToken({expires: false})})).status).toBe(401);

  expect(google.posted).toEqual([]);
  expect(await driverState()).toEqual({entries: [], alarm: null});
});

it.each([
  {kind: "a threaded space", space: {}, thread: true, private: true},
  {kind: "a group chat", space: {spaceType: "GROUP_CHAT", spaceThreadingState: "UNTHREADED_MESSAGES"}, thread: false, private: true},
  {kind: "a direct message", space: {spaceType: "DIRECT_MESSAGE", spaceThreadingState: "UNTHREADED_MESSAGES"}, thread: false, private: false},
])("tells the asker alone, as the app, that nothing is connected in $kind, and stores nothing", async ({space, thread, private: isPrivate}) => {
  const google = mockGoogle();

  const response = await send(mention({space}));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({});

  expect(google.posted).toEqual([{
    bearer: "Bearer app-token",
    requestId: expect.stringMatching(UUID),
    replyOption: thread ? "REPLY_MESSAGE_OR_FAIL" : null,
    body: {
      text: NOT_CONNECTED,
      ...(thread ? {thread: {name: THREAD}} : {}),
      ...(isPrivate ? {privateMessageViewer: {name: "users/bob"}} : {}),
    },
  }]);
  // Anyone can add the app to any conversation.
  expect(await driverState()).toEqual({entries: [], alarm: null});
});

it("replies in the asker's thread of a direct message that keeps conversations in threads", async () => {
  const google = mockGoogle();

  await send(mention({space: {spaceType: "DIRECT_MESSAGE", spaceThreadingState: undefined, sessionState: "THREAD"}}));

  expect(google.posted).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), replyOption: "REPLY_MESSAGE_OR_FAIL",
    body: {text: NOT_CONNECTED, thread: {name: THREAD}},
  }]);
});

it("sends one request ID for each delivery of a message, so that Google posts its answer once", async () => {
  const google = mockGoogle();

  await send(mention());
  await send(mention());
  await send(mention({message: {name: `${SPACE}/messages/m2`}}));

  const [first, again, other] = google.posted.map(posted => posted.requestId);
  expect(first).toMatch(UUID);
  expect(again).toBe(first);
  expect(other).toMatch(UUID);
  expect(other).not.toBe(first);
});

it("says hello as the app when added to a conversation, once for each time it is added", async () => {
  const google = mockGoogle();

  expect((await send(added("2026-12-07T10:00:00.000000Z"))).status).toBe(200);
  await send(added("2026-12-07T10:00:00.000000Z"));
  await send(added("2026-12-07T11:00:00.000000Z"));

  expect(google.posted).toEqual(Array.from({length: 3}, () => ({
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), replyOption: null, body: {text: HELLO},
  })));
  const [first, again, readded] = google.posted.map(posted => posted.requestId);
  expect(again).toBe(first);
  expect(readded).not.toBe(first);
  expect(await driverState()).toEqual({entries: [], alarm: null});
});

it("says nothing more when added by a mention, which Google also sends as the message it answers", async () => {
  const google = mockGoogle();
  const {chat} = added("2026-12-07T10:00:00.000000Z");
  const addedByMention = {chat: {...chat, addedToSpacePayload: {...chat.addedToSpacePayload, interactionAdd: true}}};

  expect((await send(addedByMention)).status).toBe(200);
  await send(mention());

  expect(google.posted).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), replyOption: "REPLY_MESSAGE_OR_FAIL",
    body: {text: NOT_CONNECTED, thread: {name: THREAD}, privateMessageViewer: {name: "users/bob"}},
  }]);
});

it("gives up on a Google that stops answering before Chat stops waiting for the event's answer", async () => {
  const google = mockGoogle();
  google.stall = true;
  const {user, messagePayload: {space, message}} = mention().chat;

  // In the driver, whose timers then run where it awaits them.
  const settledEarly = await runInDurableObject(driver(), async (instance: ChatHookDriver) => {
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
    let settled = false;
    const asked = instance.ingestAppMessage({space, message, user}).finally(() => { settled = true; });
    await google.stalled.promise;
    await vi.advanceTimersByTimeAsync(INTERACTION_DEADLINE_MS - 1);
    const early = settled;
    await vi.advanceTimersByTimeAsync(1);
    await asked;
    return early;
  });

  expect(settledEarly).toBe(false);
  expect(google.posted).toEqual([]);
});

it.each([
  {sender: "another Chat app", event: () => mention({user: {name: "users/other-app", type: "BOT"}})},
  {sender: "no one", event: () => mention({user: null})},
  {sender: "an app, by the message", event: () => mention({message: {sender: {name: "users/other-app", type: "BOT"}}})},
  {sender: "a gadget posting as its owner", event: () => mention({message: {clientAssignedMessageId: "client-reply"}})},
])("says nothing to a message from $sender", async ({event}) => {
  const google = mockGoogle();

  const response = await send(event());
  expect(response.status).toBe(200);

  expect(google.posted).toEqual([]);
  expect(await driverState()).toEqual({entries: [], alarm: null});
});

it("acknowledges, saying nothing, an event it does not act on and a body that is not JSON", async () => {
  const google = mockGoogle();

  for (const event of [{chat: {removedFromSpacePayload: {space: {name: SPACE}}}}, "not json", "null"]) {
    const response = await send(event);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
  }
  expect(google.posted).toEqual([]);
});

it("mints the app's token from its key for the Chat bot scope, and mints again only for a refused or stale token", async () => {
  const google = mockGoogle();
  const tokens = chatAppTokens(testEnv);

  expect(await tokens({forceRefresh: true})).toBe("app-token");
  expect(google.assertions).toHaveLength(1);
  // Signed with the app's own key, as Google requires of a service account's assertion.
  const {payload: claims} = await jwtVerify(google.assertions[0],
    await importSPKI(inject("chatAppPublicKey"), "RS256"), {algorithms: ["RS256"]});
  expect(claims).toMatchObject({
    iss: "bot@test.iam.gserviceaccount.com", aud: "https://oauth2.googleapis.com/token",
    scope: "https://www.googleapis.com/auth/chat.bot",
  });
  expect(claims.exp! - claims.iat!).toBe(3600);

  expect(await tokens()).toBe("app-token");
  expect(google.assertions).toHaveLength(1);
  expect(await tokens({staleToken: "app-token"})).toBe("app-token");
  expect(google.assertions).toHaveLength(2);

  google.refuseTokens = true;
  await expect(tokens({forceRefresh: true})).rejects.toThrow("Google refused the Chat app's service account.");
});
