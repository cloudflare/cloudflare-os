// The Cloudflare OS Chat app, end to end inside the gatekeeper worker: Google's add-on events are
// signed with a test key and sent to the worker's own fetch handler, and Google (its token endpoint
// and the Chat API) is the fetch mock below. A Chat bot connection's facet is restored the way the
// Overseer restores it, and TestHooks enables its hook and answers each firing.

import {env} from "cloudflare:workers";
import {SELF, runDurableObjectAlarm, runInDurableObject} from "cloudflare:test";
import {SignJWT, decodeJwt, exportJWK, generateKeyPair} from "jose";
import {afterEach, beforeAll, beforeEach, expect, it, vi} from "vitest";
import type {GoogleChatGatekeeperImplProps} from "../../src/chat";
import {chatAppTokens, handleChatAppEvent, type ChatAppEnv} from "../../src/chat-app";
import type {ChatMessageRaw, ChatSpaceRaw, ChatUserRaw} from "../../src/chat-api";
import type {ChatMessageInfo} from "../../src/chat-types";
import type {ChatHookDriver} from "../../src/chat-hooks";
import type {TestHooks} from "./worker";

const testEnv = env as unknown as ChatAppEnv & {
  ChatHookDriver: DurableObjectNamespace;
  GoogleChatGatekeeperImpl: DurableObjectNamespace;
  TestHooks: DurableObjectNamespace<TestHooks>;
  UserAccount: DurableObjectNamespace;
};

// Each test uses a fresh space, so that no other test's state shares its space driver.
let SPACE: string;
let THREAD: string;
const EVENTS_URL = "http://localhost:8787/gatekeeper/google/chat/events";
const APP_ACCOUNT = "service-1234567890@gcp-sa-gsuiteaddons.iam.gserviceaccount.com";
const PUSH_URL = "http://localhost:8787/gatekeeper/google/pubsub";
const PUSH_ACCOUNT = "push@test.iam.gserviceaccount.com";
const NOT_CONNECTED = "No gadget is connected to this conversation yet. " +
  "To connect one, open a gadget's Connections in Cloudflare OS, add \"Google Chat Bot\", and turn on its hook.";
const HELLO = `Hi, I'm Cloudflare OS. ${NOT_CONNECTED}`;
const ANOTHER_OWNER = "Someone else's gadget already answers as the Cloudflare OS app in this conversation. " +
  "Only one person's gadgets can answer in a conversation.";
const NOT_CONFIGURED = "The Cloudflare OS Chat app is not configured on this deployment.";
/** The Google profile names of the test accounts. */
const NAMES: Record<string, string> = {ada: "Ada Lovelace", bob: "Bob Builder"};

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {status, headers: {"Content-Type": "application/json"}});
const chatError = (code: number, status: string) => json({error: {code, status}}, code);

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
  vi.unstubAllGlobals();
});

type Posted = {
  bearer: string | null;
  requestId: string | null;
  replyOption: string | null;
  body: {text: string; thread?: {name: string}; privateMessageViewer?: {name: string}};
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Google: its token endpoint minting `app-token` for the app's key, its user info answering as
 * whichever account a person's bearer (`token-<subject>`) belongs to, Workspace Events, and Chat
 * taking the app's posts and answering both the app and people.
 */
function mockGoogle() {
  const google = {
    /** The signed assertions each token request exchanged. */
    assertions: [] as string[],
    /** Refuse the service account, as for a deleted key. */
    refuseTokens: false,
    posted: [] as Posted[],
    /** The conversation, as `spaces.get` answers for it. */
    space: {displayName: "Project", spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES"} as ChatSpaceRaw,
    /** Whether the Chat app has been added to the conversation. */
    appInSpace: true,
    /** The accounts that have joined the conversation. */
    members: new Set(["ada", "bob"]),
    /** The direct message `spaces.findDirectMessage` finds for the app, if any. */
    appDm: undefined as string | undefined,
    messages: new Map<string, ChatMessageRaw>(),
    /**
     * While set, an answer that someone is not a member is held, as answered, until it is cleared;
     * `heldNotMember` counts those held. Polled, not awaited, since a promise settled from the
     * test would carry the test's I/O into the driver.
     */
    holdNotMember: false,
    heldNotMember: 0,
    /** Likewise, the account whose answers that it is a member are held, and how many were. */
    holdJoined: undefined as string | undefined,
    heldJoined: 0,
    /** Called after each answer that an account is a member, as when they leave just after it. */
    afterJoined: undefined as ((member: string) => void) | undefined,
    /** How many refresh tokens were revoked, as on disconnecting an account. */
    revoked: 0,
    /** How many times anyone asked whether an account is a member of the conversation. */
    membershipChecks: 0,
  };
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const method = (init.method ?? "GET").toUpperCase();
    const bearer = new Headers(init.headers).get("Authorization");
    const app = bearer === "Bearer app-token";
    const subject = bearer?.replace("Bearer token-", "");
    if (url.href === "https://www.googleapis.com/oauth2/v3/certs") return json(jwks);
    if (url.href === "https://oauth2.googleapis.com/token" && method === "POST") {
      const form = new URLSearchParams(String(init.body));
      if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer") {
        return json({error: "unsupported_grant_type"}, 400);
      }
      google.assertions.push(form.get("assertion")!);
      if (google.refuseTokens) return json({error: "invalid_grant"}, 400);
      return json({access_token: "app-token", expires_in: 3600, token_type: "Bearer"});
    }
    if (url.href === "https://oauth2.googleapis.com/revoke" && method === "POST") {
      google.revoked++;
      return new Response(null);
    }
    if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return json({sub: subject, name: NAMES[subject!]});
    if (url.href === "https://workspaceevents.googleapis.com/v1/subscriptions" && method === "POST") {
      return json({name: "operations/create", done: true, response: {
        name: `subscriptions/${subject}`, state: "ACTIVE", authority: `users/${subject}`,
        expireTime: new Date(Date.now() + 4 * 3_600_000).toISOString(),
      }});
    }
    if (url.hostname !== "chat.googleapis.com") throw new Error(`Unexpected request: ${method} ${url}`);
    if (url.pathname === `/v1/${SPACE}` && method === "GET") {
      if (app && !google.appInSpace) return chatError(403, "PERMISSION_DENIED");
      return json({name: SPACE, ...google.space});
    }
    const member = new RegExp(`^/v1/${SPACE}/members/([^/]+)$`).exec(url.pathname)?.[1];
    if (member !== undefined && method === "GET") {
      google.membershipChecks++;
      if (app && !google.appInSpace) return chatError(403, "PERMISSION_DENIED");
      if (!google.members.has(member)) {
        if (google.holdNotMember) {
          google.heldNotMember++;
          while (google.holdNotMember) await scheduler.wait(5);
        }
        return chatError(404, "NOT_FOUND");
      }
      if (google.holdJoined === member) {
        google.heldJoined++;
        while (google.holdJoined === member) await scheduler.wait(5);
      }
      const answer = json({name: `${SPACE}/members/${member}`, state: "JOINED", member: {name: `users/${member}`, type: "HUMAN"}});
      google.afterJoined?.(member);
      return answer;
    }
    if (url.pathname === `/v1/${SPACE}/members` && method === "GET") {
      return json({memberships: [...google.members].map(joined => ({
        name: `${SPACE}/members/${joined}`, state: "JOINED",
        member: {name: `users/${joined}`, displayName: NAMES[joined], type: "HUMAN"},
      }))});
    }
    if (url.pathname === "/v1/spaces:findDirectMessage" && app) {
      return google.appDm ? json({name: google.appDm, spaceType: "DIRECT_MESSAGE"}) : chatError(404, "NOT_FOUND");
    }
    if (url.pathname === `/v1/${SPACE}/messages` && method === "GET") return json({messages: []});
    if (url.pathname === `/v1/${SPACE}/messages` && method === "POST") {
      const body = JSON.parse(init.body as string) as Posted["body"];
      google.posted.push({
        bearer, requestId: url.searchParams.get("requestId"),
        replyOption: url.searchParams.get("messageReplyOption"), body,
      });
      const posted: ChatMessageRaw = {
        name: `${SPACE}/messages/app-${google.posted.length}`, sender: {name: "users/app", type: "BOT"},
        space: {name: SPACE}, createTime: new Date().toISOString(), ...body,
      };
      google.messages.set(posted.name!, posted);
      return json(posted);
    }
    const message = method === "GET" && google.messages.get(url.pathname.slice("/v1/".length));
    if (message) return json(message);
    throw new Error(`Unexpected request: ${method} ${url}`);
  });
  return google;
}

async function signedToken({audience = EVENTS_URL, email = APP_ACCOUNT} = {}): Promise<string> {
  return await new SignJWT({email, email_verified: true})
    .setProtectedHeader({alg: "RS256", kid: "test"})
    .setIssuer("https://accounts.google.com").setAudience(audience)
    .setIssuedAt().setExpirationTime("5m")
    .sign(signingKey);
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

/**
 * `asker` (Bob unless set) @mentions the app in the space (or `space`), as Google reports the
 * message to both the app and a person.
 */
async function ask(google: {messages: Map<string, ChatMessageRaw>}, message: ChatMessageRaw = {}, asker = "bob",
                   space?: ChatSpaceRaw): Promise<Response> {
  const event = mention({
    user: {name: `users/${asker}`, type: "HUMAN"}, space,
    message: {sender: {name: `users/${asker}`, type: "HUMAN"}, ...message},
  });
  google.messages.set(event.chat.messagePayload.message.name!, event.chat.messagePayload.message);
  return await send(event);
}

/** Run `act` once the last answer that anyone is in the conversation is no longer trusted. */
async function pastOwnerCheck<T>(act: () => Promise<T>): Promise<T> {
  vi.setSystemTime(Date.now() + 11_000);
  try {
    return await act();
  } finally {
    vi.useRealTimers();
  }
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

/**
 * Wait until the space driver has no delivery due: its own alarm runs them, and forcing that alarm
 * here as well would deliver one message twice from two concurrent alarm() calls.
 */
const deliver = () => vi.waitFor(() => runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => {
  const due = [...state.storage.kv.list<{at?: number}>({prefix: "msg:"})].filter(([, row]) => row.at! <= Date.now());
  if (due.length > 0) throw new Error(`${due.length} deliveries due`);
}));

/** Run the space driver's alarm `ms` from now, on a faked clock the runtime will not wake it for. */
async function later(ms: number): Promise<void> {
  vi.setSystemTime(Date.now() + ms);
  try {
    await runDurableObjectAlarm(driver());
  } finally {
    vi.useRealTimers();
  }
}

/**
 * One person's connection to the space, shown in Chat as `displayName` (a Chat bot connection) or,
 * when that is null, watching it as theirs (a conversation connection).
 */
async function connection(subject: string, displayName: string | null = "Ping Bot") {
  const name = `chat-app-${crypto.randomUUID()}`;
  // One Google account per person in each test, whichever gadgets they connect it to.
  const userObject = testEnv.UserAccount.get(testEnv.UserAccount.idFromName(`${SPACE}:${subject}`));
  await runInDurableObject(userObject, (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("refreshToken", "refresh-token");
    state.storage.kv.put("accessToken", {token: `token-${subject}`, expires: new Date(Date.now() + 24 * 3_600_000)});
  });
  const props: GoogleChatGatekeeperImplProps = {
    userObjectId: userObject.id.toString(), spaceId: SPACE.slice("spaces/".length),
    ...(displayName === null ? {} : {app: {displayName}}),
  };
  const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName(name));
  const facet = {facetName: `chat-${name}`, id: testEnv.GoogleChatGatekeeperImpl.idFromName(name).toString(), props};
  return {hooks, facet, ...facet};
}

/** `connection()`, its hook subscribed through the restored facet and enabled. */
async function enabled(subject: string, displayName: string | null = "Ping Bot") {
  const connected = await connection(subject, displayName);
  await connected.hooks.chatSubscribe(connected.facet);
  await connected.hooks.chatEnableHook();
  return connected;
}

type Submission = {actionId: number; description: {actionKind: {tag: string}}};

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

it("acknowledges, saying and storing nothing, an event it does not act on and a body that is not JSON", async () => {
  const google = mockGoogle();

  // The app removed from a conversation it answers in for no one.
  for (const event of [{chat: {removedFromSpacePayload: {space: {name: SPACE}}}}, "not json", "null"]) {
    const response = await send(event);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
  }
  expect(google.posted).toEqual([]);
  expect(await driverState()).toEqual({entries: [], alarm: null});
});

it("mints the app's token from its key for the Chat bot scope, and mints again only for a refused or stale token", async () => {
  const google = mockGoogle();
  const tokens = chatAppTokens(testEnv);

  expect(await tokens({forceRefresh: true})).toBe("app-token");
  expect(google.assertions).toHaveLength(1);
  const claims = decodeJwt(google.assertions[0]);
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

// ── Chat bot connections ────────────────────────────────────────────

it("delivers a mention to the conversation's one gadget once, with the question the mention asked", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");

  expect((await ask(google)).status).toBe(200);
  expect((await ask(google)).status).toBe(200);
  await deliver();

  const {received} = await ada.hooks.readHook();
  expect(received.map(info => [info.id, info.prompt])).toEqual([[`${SPACE}/messages/m1`, "hi"]]);
  expect(google.posted).toEqual([]);
});

it("sends a gadget's reply as the app, signed with its name and its owner's, in the question's thread", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi", post: "hello all"});

  await ask(google);
  await deliver();

  const submissions = (await ada.hooks.readHook()).submissions as Submission[];
  expect(submissions.map(submission => submission.description.actionKind.tag)).toEqual(["chatAppReply", "chatAppPost"]);
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, submissions[0].actionId);
  expect(google.posted).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), replyOption: "REPLY_MESSAGE_OR_FAIL",
    body: {text: "*Ping Bot* · Ada Lovelace's gadget\nhi", thread: {name: THREAD}},
  }]);
});

it("routes a message to the gadget it names, lists them privately when it names none, and follows the thread", async () => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot");
  const echo = await enabled("ada", "Echo Two");

  await ask(google, {name: `${SPACE}/messages/named`, argumentText: " echo-two: hi"});
  await deliver();
  expect((await ping.hooks.readHook()).received).toEqual([]);
  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["hi"]);

  const elsewhere = `${SPACE}/threads/T2`;
  await ask(google, {name: `${SPACE}/messages/bare`, argumentText: " status?", thread: {name: elsewhere}});
  await deliver();
  expect((await ping.hooks.readHook()).received).toEqual([]);
  expect((await echo.hooks.readHook()).received).toHaveLength(1);
  expect(google.posted).toHaveLength(1);
  const [list] = google.posted;
  expect(list).toMatchObject({
    bearer: "Bearer app-token", body: {thread: {name: elsewhere}, privateMessageViewer: {name: "users/bob"}},
  });
  const lines = list.body.text.split("\n");
  expect(lines[0]).toBe("Which gadget is this for?");
  expect(lines.slice(1, 3).toSorted()).toEqual(["• `echo-two:` Echo Two", "• `ping-bot:` Ping Bot"]);
  expect(lines[3]).toBe("Mention me and start your message with one of these.");

  await ask(google, {name: `${SPACE}/messages/followup`, argumentText: " and then?"});
  await deliver();
  expect((await ping.hooks.readHook()).received).toEqual([]);
  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["hi", "and then?"]);
});

it("sends a resent question to the gadget it first went to, though its thread has moved on to another", async () => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot");
  const first = {name: `${SPACE}/messages/first`, argumentText: " status?"};
  await ask(google, first);
  await deliver();
  const echo = await enabled("ada", "Echo Two");
  await ask(google, {name: `${SPACE}/messages/named`, argumentText: " echo-two: hi"});
  await deliver();

  await ask(google, first);
  await deliver();
  await ask(google, {name: `${SPACE}/messages/bare`, argumentText: " and then?"});
  await deliver();

  expect((await ping.hooks.readHook()).received.map(info => info.prompt)).toEqual(["status?"]);
  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["hi", "and then?"]);
  expect(google.posted).toEqual([]);
});

it("keeps a thread with the gadget it last named when an earlier question naming another is resent", async () => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot");
  const echo = await enabled("ada", "Echo Two");
  const first = {name: `${SPACE}/messages/first`, argumentText: " ping-bot: a"};
  await ask(google, first);
  await deliver();
  await ask(google, {name: `${SPACE}/messages/named`, argumentText: " echo-two: b"});
  await deliver();

  await ask(google, first);
  await deliver();
  await ask(google, {name: `${SPACE}/messages/bare`, argumentText: " c"});
  await deliver();

  expect((await ping.hooks.readHook()).received.map(info => info.prompt)).toEqual(["a"]);
  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["b", "c"]);
});

it("keeps a thread with the gadget named last in it when Google sends an earlier question late", async () => {
  const google = mockGoogle();
  const alpha = await enabled("ada", "Alpha");
  const beta = await enabled("ada", "Beta");
  const written = Date.parse("2026-12-01T10:00:00Z");
  await ask(google, {name: `${SPACE}/messages/later`, argumentText: " beta: b",
    createTime: new Date(written + 1000).toISOString()});
  await deliver();
  await ask(google, {name: `${SPACE}/messages/earlier`, argumentText: " alpha: a",
    createTime: new Date(written).toISOString()});
  await deliver();

  await ask(google, {name: `${SPACE}/messages/bare`, argumentText: " c"});
  await deliver();

  expect((await alpha.hooks.readHook()).received.map(info => info.prompt)).toEqual(["a"]);
  expect((await beta.hooks.readHook()).received.map(info => info.prompt)).toEqual(["b", "c"]);
});

it.each([
  {sender: "another Chat app", message: {sender: {name: "users/other-app", type: "BOT"}}},
  {sender: "a gadget posting as its owner", message: {clientAssignedMessageId: "client-reply"}},
])("delivers nothing from $sender, and says nothing to it", async ({message}) => {
  const google = mockGoogle();
  const ada = await enabled("ada");

  await ask(google, message);
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect(google.posted).toEqual([]);
});

it("stops answering once the gadget's owner has left the conversation", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.members.delete("ada");

  await ask(google);
  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect(google.posted.map(posted => posted.body)).toEqual(Array.from({length: 2}, () => ({
    text: NOT_CONNECTED, thread: {name: THREAD}, privateMessageViewer: {name: "users/bob"},
  })));
});

it("trusts for 10 s that the gadget's owner is in the conversation, and asks again after", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.membershipChecks = 0;
  await ask(google);
  await deliver();
  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();
  // Asked once, for the first question, and trusted for delivering both.
  expect(google.membershipChecks).toBe(1);
  expect((await ada.hooks.readHook()).received).toHaveLength(2);

  google.members.delete("ada");
  await pastOwnerCheck(() => ask(google, {name: `${SPACE}/messages/m3`}));
  expect(google.membershipChecks).toBe(2);
  expect((await ada.hooks.readHook()).received).toHaveLength(2);
  expect(google.posted.map(posted => posted.body.text)).toEqual([NOT_CONNECTED]);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toEqual([]);
});

it("does not deliver a queued question once its owner has left and the last answer is 10 s old", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({failures: 1});
  google.membershipChecks = 0;
  // Ada leaves just after the app finds her in the conversation; the first delivery fails.
  google.afterJoined = member => {
    if (member === "ada") google.members.delete("ada");
  };
  await ask(google);
  await deliver();
  expect(google.membershipChecks).toBe(1);

  await later(60_000);
  expect(google.membershipChecks).toBe(2);
  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toEqual([]);
});

it("takes no yes asked for more than 10 s before it arrives as a yes, and asks again", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.membershipChecks = 0;
  google.holdJoined = "ada";
  const first = ask(google);
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));
  // Google answers 11 s after being asked.
  vi.setSystemTime(Date.now() + 11_000);
  try {
    google.holdJoined = undefined;
    expect((await first).status).toBe(500);
    expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toHaveLength(1);
    // Sent again, the question is asked about afresh.
    expect((await ask(google)).status).toBe(200);
    await runDurableObjectAlarm(driver());
  } finally {
    vi.useRealTimers();
  }

  expect(google.membershipChecks).toBe(2);
  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});

it("does not wait on a check begun more than 10 s before, but asks afresh", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.membershipChecks = 0;
  google.holdJoined = "ada";
  const first = ask(google);
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));
  google.members.delete("ada");
  vi.setSystemTime(Date.now() + 11_000);
  try {
    // Asked while the first check is still held, which would say she is in the conversation.
    expect((await ask(google, {name: `${SPACE}/messages/m2`})).status).toBe(200);
    expect(google.membershipChecks).toBe(2);
    google.holdJoined = undefined;
    await first;
  } finally {
    vi.useRealTimers();
  }

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toEqual([]);
});

it("asks afresh for a hook turned off and on while a check that its owner had left was being answered", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.members.delete("ada");
  google.holdNotMember = true;
  const first = ask(google);
  await vi.waitFor(() => expect(google.heldNotMember).toBe(1));
  // Ada joins again and turns her hook off and on, and is asked of before that check is answered.
  google.members.add("ada");
  await ada.hooks.chatDisableHook();
  await ada.hooks.chatEnableHook();
  expect((await ask(google, {name: `${SPACE}/messages/m2`})).status).toBe(200);
  google.holdNotMember = false;
  await first;
  await deliver();

  expect((await ada.hooks.readHook()).received.map(info => info.id)).toContain(`${SPACE}/messages/m2`);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toHaveLength(1);
});

it("trusts no earlier answer that the owner is in the conversation once the app is removed from it", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  // On a clock the runtime will not wake the driver's alarm for, so a question stays queued.
  vi.setSystemTime(Date.now() + 60_000);
  try {
    await ask(google);
    await runDurableObjectAlarm(driver());
    await ask(google, {name: `${SPACE}/messages/m2`});
    expect((await send({chat: {removedFromSpacePayload: {space: {name: SPACE}}}})).status).toBe(200);
    google.appInSpace = false;
    await runDurableObjectAlarm(driver());
    expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
    expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toHaveLength(1);

    // Added back, the app answers again.
    google.appInSpace = true;
    await ask(google, {name: `${SPACE}/messages/m3`});
    await runDurableObjectAlarm(driver());
  } finally {
    vi.useRealTimers();
  }

  expect((await ada.hooks.readHook()).received.map(info => info.id))
    .toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m3`]);
});

it("does not deliver on an answer to a check begun before the app was removed", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const removed = {chat: {removedFromSpacePayload: {space: {name: SPACE}}}};
  // On a clock the runtime will not wake the driver's alarm for, so the question stays queued.
  vi.setSystemTime(Date.now() + 60_000);
  try {
    await ask(google);
    // Past the yes that let it in, delivering it asks again, and that check is held.
    vi.setSystemTime(Date.now() + 11_000);
    google.holdJoined = "ada";
    const delivering = runDurableObjectAlarm(driver());
    await vi.waitFor(() => expect(google.heldJoined).toBe(1));
    expect((await send(removed)).status).toBe(200);
    google.appInSpace = false;
    google.holdJoined = undefined;
    await delivering;
    expect((await ada.hooks.readHook()).received).toEqual([]);
    expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toHaveLength(1);

    // Retried, it is not delivered while the app is out of the conversation.
    vi.setSystemTime(Date.now() + 61_000);
    await runDurableObjectAlarm(driver());
  } finally {
    vi.useRealTimers();
  }

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toHaveLength(1);
});

it("takes the owner's own question as showing nothing once the app is removed, until a check finds it back", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  expect((await send({chat: {removedFromSpacePayload: {space: {name: SPACE}}}})).status).toBe(200);
  google.appInSpace = false;
  google.membershipChecks = 0;
  expect((await ask(google, {createTime: new Date().toISOString()}, "ada")).status).toBe(500);
  expect(google.membershipChecks).toBe(1);
  await deliver();
  expect((await ada.hooks.readHook()).received).toEqual([]);

  // Added back, the app finds Ada in the conversation, and trusts her own questions again.
  google.appInSpace = true;
  expect((await ask(google, {name: `${SPACE}/messages/m2`, createTime: new Date().toISOString()}, "ada")).status).toBe(200);
  expect(google.membershipChecks).toBe(2);
  await deliver();
  await pastOwnerCheck(async () => {
    await ask(google, {name: `${SPACE}/messages/m3`, createTime: new Date().toISOString()}, "ada");
    await runDurableObjectAlarm(driver());
  });

  expect(google.membershipChecks).toBe(2);
  expect((await ada.hooks.readHook()).received.map(info => info.id))
    .toEqual([`${SPACE}/messages/m2`, `${SPACE}/messages/m3`]);
});

it("asks Google once for questions that arrive while it is being asked", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.membershipChecks = 0;
  google.holdJoined = "ada";
  const first = ask(google);
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));
  const second = ask(google, {name: `${SPACE}/messages/m2`});
  await vi.waitFor(() => runInDurableObject(driver(), (instance: unknown) => {
    expect((instance as {appMessagesIngesting: number}).appMessagesIngesting).toBe(2);
  }));
  google.holdJoined = undefined;
  await Promise.all([first, second]);
  await deliver();

  expect(google.membershipChecks).toBe(1);
  expect((await ada.hooks.readHook()).received).toHaveLength(2);
});

it("asks afresh for another member connecting, not waiting on a check already under way", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.holdJoined = "ada";
  const asked = ask(google);
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));

  // Ada leaves, which Bob connecting finds while the first check is still held.
  google.members.delete("ada");
  const bobs = await connection("bob", "Bob Bot");
  await expect(Promise.resolve(bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props)))
    .resolves.toMatchObject({title: "Project (bot: Bob Bot)"});
  google.holdJoined = undefined;
  await asked;
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect(google.posted.map(posted => posted.body.text)).toEqual([NOT_CONNECTED]);
});

it("takes the owner's own question, just written, as showing they are in the conversation", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  // The first question after the first gadget here is enabled finds the app here with its own access.
  google.membershipChecks = 0;
  await ask(google, {createTime: new Date().toISOString()}, "ada");
  await deliver();
  expect(google.membershipChecks).toBe(1);

  google.membershipChecks = 0;
  await pastOwnerCheck(async () => {
    await ask(google, {name: `${SPACE}/messages/m2`, createTime: new Date().toISOString()}, "ada");
    await runDurableObjectAlarm(driver());
  });

  expect(google.membershipChecks).toBe(0);
  expect((await ada.hooks.readHook()).received).toHaveLength(2);
});

it("does not deliver in a DM the app was removed from, until a check finds it back", async () => {
  const google = mockGoogle();
  const dm: ChatSpaceRaw = {spaceType: "DIRECT_MESSAGE", spaceThreadingState: "UNTHREADED_MESSAGES"};
  google.space = dm;
  google.appDm = SPACE;
  const ada = await enabled("ada");
  const received = async () => (await ada.hooks.readHook()).received.map(info => info.id);
  google.membershipChecks = 0;
  // On a clock the runtime will not wake the driver's alarm for, so a question stays queued.
  vi.setSystemTime(Date.now() + 60_000);
  try {
    // The first question finds the app in the DM once; later ones are delivered unchecked.
    await ask(google, {}, "ada", dm);
    await runDurableObjectAlarm(driver());
    expect(google.membershipChecks).toBe(1);
    await ask(google, {name: `${SPACE}/messages/m2`}, "ada", dm);
    await runDurableObjectAlarm(driver());
    expect(google.membershipChecks).toBe(1);

    await ask(google, {name: `${SPACE}/messages/m3`}, "ada", dm);
    expect((await send({chat: {removedFromSpacePayload: {space: {name: SPACE, ...dm}}}})).status).toBe(200);
    google.appInSpace = false;
    await runDurableObjectAlarm(driver());
    expect(await received()).toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m2`]);
    expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toHaveLength(1);
    // Nor is a question that reaches it meanwhile taken.
    expect((await ask(google, {name: `${SPACE}/messages/m4`}, "ada", dm)).status).toBe(500);
    expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toHaveLength(1);

    // Added back, the app finds itself in the DM once, and then delivers there unchecked again.
    google.appInSpace = true;
    google.membershipChecks = 0;
    await ask(google, {name: `${SPACE}/messages/m5`}, "ada", dm);
    await runDurableObjectAlarm(driver());
    expect(google.membershipChecks).toBe(1);
    await ask(google, {name: `${SPACE}/messages/m6`}, "ada", dm);
    await runDurableObjectAlarm(driver());
    expect(google.membershipChecks).toBe(1);
  } finally {
    vi.useRealTimers();
  }

  expect(await received()).toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m2`, `${SPACE}/messages/m5`, `${SPACE}/messages/m6`]);
});

it("takes nothing as showing the app in a DM until a check finds it, for the first gadget enabled there", async () => {
  const google = mockGoogle();
  const dm: ChatSpaceRaw = {spaceType: "DIRECT_MESSAGE", spaceThreadingState: "UNTHREADED_MESSAGES"};
  google.space = dm;
  google.appDm = SPACE;
  const ada = await connection("ada");
  await ada.hooks.chatSubscribe(ada.facet);
  // The app is removed while no gadget answers in the DM, which stores nothing, and then Ada's is
  // enabled, before a question she sent earlier reaches it.
  expect((await send({chat: {removedFromSpacePayload: {space: {name: SPACE, ...dm}}}})).status).toBe(200);
  google.appInSpace = false;
  await ada.hooks.chatEnableHook();
  expect((await ask(google, {}, "ada", dm)).status).toBe(500);
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it("takes the owner's own question as showing nothing, until a check finds the app, for the first gadget enabled", async () => {
  const google = mockGoogle();
  const ada = await connection("ada");
  await ada.hooks.chatSubscribe(ada.facet);
  const written = new Date().toISOString();
  // The app is removed while no gadget answers here, which stores nothing, and then Ada's is enabled.
  expect((await send({chat: {removedFromSpacePayload: {space: {name: SPACE}}}})).status).toBe(200);
  google.appInSpace = false;
  await ada.hooks.chatEnableHook();
  google.membershipChecks = 0;
  expect((await ask(google, {createTime: written}, "ada")).status).toBe(500);
  await deliver();

  expect(google.membershipChecks).toBe(1);
  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it("asks again about a question whose check was overtaken by its owner enabling another gadget", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const other = await connection("ada", "Other Bot");
  await other.hooks.chatSubscribe(other.facet);
  google.holdJoined = "ada";
  const asked = ask(google, {text: "@Cloudflare OS ping-bot: hello", argumentText: " ping-bot: hello"});
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));
  await other.hooks.chatEnableHook();
  google.holdJoined = undefined;
  expect((await asked).status).toBe(200);
  await deliver();

  expect((await ada.hooks.readHook()).received).toMatchObject([{id: `${SPACE}/messages/m1`, prompt: "hello"}]);
  expect((await other.hooks.readHook()).received).toEqual([]);
});

it("asks Google about the owner's own question written more than 10 s ago", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.membershipChecks = 0;
  google.members.delete("ada");
  await ask(google, {createTime: new Date(Date.now() - 15_000).toISOString()}, "ada");
  await deliver();

  expect(google.membershipChecks).toBe(1);
  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect(google.posted.map(posted => posted.body.text)).toEqual([NOT_CONNECTED]);
});

it("asks Google about the owner's own question once a check found them gone after it was written", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const written = new Date().toISOString();
  google.members.delete("ada");
  await ask(google);
  // Turned on again while she is gone, her hook is asked about for a question from before.
  await ada.hooks.chatEnableHook();
  google.membershipChecks = 0;
  await ask(google, {name: `${SPACE}/messages/m2`, createTime: written}, "ada");
  await deliver();

  expect(google.membershipChecks).toBe(1);
  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect(google.posted.map(posted => posted.body.text)).toEqual([NOT_CONNECTED, NOT_CONNECTED]);
});

it("drops a queued question undelivered once its gadget's owner has left the conversation", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({failures: 1});
  await ask(google);
  await deliver();
  expect(await ada.hooks.readHook()).toMatchObject({failures: 0, received: []});

  google.members.delete("ada");
  // Past the retry's backoff.
  await later(6 * 60_000);
  expect((await ada.hooks.readHook()).received).toEqual([]);
  // Ada's gadget no longer answers here.
  await ask(google, {name: `${SPACE}/messages/m2`});
  expect(google.posted.map(posted => posted.body.text)).toEqual([NOT_CONNECTED]);
});

it("says nothing to a resent question whose gadget has been turned off since it was asked", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  await ada.hooks.chatDisableHook();

  await ask(google);
  await deliver();

  expect((await ada.hooks.readHook()).received).toHaveLength(1);
  expect(google.posted).toEqual([]);
});

it.each([
  ["connecting their gadget", false],
  ["turning on the hook of a gadget they connected before", true],
])("lets another member's gadget answer once the person whose gadgets answered has left, on %s", async (_, early) => {
  const google = mockGoogle();
  const bobs = await connection("bob", "Bob Bot");
  if (early) await bobs.hooks.chatSubscribe(bobs.facet);
  const ada = await enabled("ada");
  // Ada is found in the conversation, then leaves it.
  await ask(google);
  await deliver();
  google.members.delete("ada");

  if (!early) {
    await expect(bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props))
      .resolves.toMatchObject({title: "Project (bot: Bob Bot)"});
    await bobs.hooks.chatSubscribe(bobs.facet);
  }
  await bobs.hooks.chatEnableHook();
  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();

  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
  expect((await bobs.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m2`]);
});

it("keeps a hook turned on again while a check that its owner had left was being answered", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.members.delete("ada");
  google.holdNotMember = true;
  const asked = ask(google);
  await vi.waitFor(() => expect(google.heldNotMember).toBe(1));

  // Ada joins again, and turns her gadget's hook off and on, which registers it under its old key.
  google.members.add("ada");
  await ada.hooks.chatDisableHook();
  await ada.hooks.chatEnableHook();
  google.holdNotMember = false;
  await asked;

  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();
  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m2`]);
  // Her gadget answered here throughout, so nobody was told that nothing is connected.
  expect(google.posted).toEqual([]);
});

it("does not trust a late answer that the owner left over a later one that they are in the conversation", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.members.delete("ada");
  google.holdNotMember = true;
  const asked = ask(google);
  await vi.waitFor(() => expect(google.heldNotMember).toBe(1));

  // Ada joins again, leaving her hook as it is, which Bob connecting finds.
  google.members.add("ada");
  const bobs = await connection("bob", "Bob Bot");
  await expect(Promise.resolve(bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props))).rejects.toThrow(ANOTHER_OWNER);
  google.holdNotMember = false;
  await asked;

  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();
  expect((await ada.hooks.readHook()).received.map(info => info.id))
    .toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m2`]);
  expect(google.posted).toEqual([]);
});

it("does not trust a late answer that the owner is in the conversation over a later one that they left", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.holdJoined = "ada";
  const asked = ask(google);
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));

  // Ada leaves, which Bob connecting finds, dropping her gadget's hook.
  google.members.delete("ada");
  const bobs = await connection("bob", "Bob Bot");
  await bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props);
  google.holdJoined = undefined;
  await asked;

  // Turned on again while she is still gone, her hook is asked about afresh.
  await ada.hooks.chatEnableHook();
  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();
  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect(google.posted.map(posted => posted.body.text)).toEqual([NOT_CONNECTED, NOT_CONNECTED]);
});

it("does not deliver to a hook turned off and on while its owner's membership was being checked", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({failures: 1});
  await ask(google);
  await deliver();

  // The retry asks again whether Ada is in the conversation.
  google.holdJoined = "ada";
  const retried = later(6 * 60_000);
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));
  await ada.hooks.chatDisableHook();
  await ada.hooks.chatEnableHook();
  google.holdJoined = undefined;
  await retried;

  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it("lets another member connect when the hook of the person being checked is turned off meanwhile", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.holdJoined = "ada";
  const bobs = await connection("bob", "Bob Bot");
  const described = Promise.resolve(bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props));
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));

  await ada.hooks.chatDisableHook();
  google.holdJoined = undefined;
  await expect(described).resolves.toMatchObject({title: "Project (bot: Bob Bot)"});
});

it("refuses to turn on the hook of an account disconnected while another's owner was being checked", async () => {
  const google = mockGoogle();
  const bobs = await connection("bob", "Bob Bot");
  await bobs.hooks.chatSubscribe(bobs.facet);
  await enabled("ada");
  google.members.delete("ada");
  google.holdNotMember = true;
  const enabling = Promise.resolve(bobs.hooks.chatEnableHook());
  await vi.waitFor(() => expect(google.heldNotMember).toBe(1));

  await runInDurableObject(driver(), (instance: unknown) => (instance as ChatHookDriver).forgetAccount(bobs.props.userObjectId));
  google.holdNotMember = false;
  await expect(enabling).rejects.toThrow("This Google account has been disconnected.");
  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toEqual([]);
});

it("forgets a day later which questions it routed", async () => {
  const google = mockGoogle();
  await enabled("ada");
  await ask(google);
  await deliver();
  const before = await driverState();
  const routedAt = before.entries.find(([key]) => key === `seen:${SPACE}/messages/m1`)?.[1] as number;
  expect(before.alarm).toBeLessThanOrEqual(routedAt + 24 * 3_600_000);

  await later(24 * 3_600_000 + 1_000);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("seen"))).toEqual([]);
});

it("stops every Chat bot connection once the deployment switches the app off", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();
  const [applied, pending] = (await ada.hooks.readHook()).submissions;
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, applied.actionId);
  await ada.hooks.setHookBehavior({reply: undefined, failures: 1});
  await ask(google, {name: `${SPACE}/messages/m3`});
  await deliver();

  const projectNumber = testEnv.CHAT_APP_PROJECT_NUMBER;
  testEnv.CHAT_APP_PROJECT_NUMBER = "";
  try {
    await expect(Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, pending.actionId)))
      .rejects.toThrow(NOT_CONFIGURED);
    await expect(Promise.resolve(ada.hooks.chatRevertAction(ada.facetName, ada.id, ada.props, applied.actionId)))
      .rejects.toThrow(NOT_CONFIGURED);
    await later(6 * 60_000);
  } finally {
    testEnv.CHAT_APP_PROJECT_NUMBER = projectNumber;
  }
  // Switched back on, the question it was off for stays undelivered.
  await later(3_600_000);
  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m2`]);
  expect(google.posted).toHaveLength(1);
});

it("shows a pending post of a Chat bot connection as the app's in the conversation's messages", async () => {
  mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "space.post", ["hello all"]);

  const pages = await ada.hooks.runChatOperation(
    ada.facetName, ada.id, ada.props, queueId, "space.listMessages", [{}]) as ChatMessageInfo[][];
  expect(pages.flat()).toEqual([expect.objectContaining({sender: {id: "users/app", name: "Cloudflare OS", type: "app"}})]);
});

it("does not post for an account disconnected while the send was being checked", async () => {
  const google = mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "space.post", ["hello all"]);
  const [post] = (await ada.hooks.readQueue(queueId) as {submissions: Submission[]}).submissions;

  google.holdJoined = "ada";
  const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, post.actionId));
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));
  const account = testEnv.UserAccount.get(testEnv.UserAccount.idFromString(ada.props.userObjectId));
  await (account as unknown as {revoke(): Promise<void>}).revoke();
  expect(google.revoked).toBe(1);
  google.holdJoined = undefined;

  await expect(applied).rejects.toThrow();
  expect(google.posted).toEqual([]);
});

it("refuses to connect an account disconnected while the person whose gadgets answered was being checked", async () => {
  const google = mockGoogle();
  await enabled("ada");
  google.members.delete("ada");
  google.holdNotMember = true;
  const bobs = await connection("bob", "Bob Bot");
  const described = Promise.resolve(bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props));
  await vi.waitFor(() => expect(google.heldNotMember).toBe(1));

  await runInDurableObject(driver(), (instance: unknown) => (instance as ChatHookDriver).forgetAccount(bobs.props.userObjectId));
  google.holdNotMember = false;
  await expect(described).rejects.toThrow("This Google account has been disconnected.");
});

it("never delivers to a Chat bot hook what the owner's own subscription reports", async () => {
  mockGoogle();
  const bot = await enabled("ada");
  const watching = await enabled("ada", null);

  const message: ChatMessageRaw = {
    name: `${SPACE}/messages/pushed`, sender: {name: "users/carol", type: "HUMAN"},
    createTime: new Date().toISOString(), text: "hello", thread: {name: THREAD}, space: {name: SPACE},
  };
  const token = await new SignJWT({email: PUSH_ACCOUNT, email_verified: true})
    .setProtectedHeader({alg: "RS256", kid: "test"})
    .setIssuer("https://accounts.google.com").setAudience(PUSH_URL)
    .setIssuedAt().setExpirationTime("5m")
    .sign(signingKey);
  const response = await SELF.fetch(PUSH_URL, {
    method: "POST",
    headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"},
    body: JSON.stringify({message: {
      attributes: {
        "ce-type": "google.workspace.chat.message.v1.created",
        "ce-source": "//workspaceevents.googleapis.com/subscriptions/ada",
        "ce-subject": `//chat.googleapis.com/${SPACE}`,
      },
      data: btoa(JSON.stringify({message})),
    }}),
  });
  expect(response.status).toBe(204);
  await deliver();

  expect((await watching.hooks.readHook()).received.map(info => info.id)).toEqual([message.name]);
  expect((await bot.hooks.readHook()).received).toEqual([]);
});

it("answers in a conversation for one person's gadgets, each under its own name, and a rebind replaces itself", async () => {
  const google = mockGoogle();
  // Bob connected his gadget before Ada's answered here, and it has queued a post.
  const bobs = await connection("bob", "Bob Bot");
  await bobs.hooks.chatSubscribe(bobs.facet);
  const queueId = crypto.randomUUID();
  await bobs.hooks.chatStartSession(bobs.facetName, bobs.id, bobs.props, queueId);
  await bobs.hooks.runChatOperation(bobs.facetName, bobs.id, bobs.props, queueId, "space.post", ["mine now"]);
  const [bobsPost] = (await bobs.hooks.readQueue(queueId) as {submissions: Submission[]}).submissions;
  const ada = await enabled("ada");

  await expect(Promise.resolve(bobs.hooks.chatEnableHook())).rejects.toThrow(ANOTHER_OWNER);
  await expect(Promise.resolve(bobs.hooks.chatApplyAction(bobs.facetName, bobs.id, bobs.props, bobsPost.actionId)))
    .rejects.toThrow(`${ANOTHER_OWNER} Deny this message.`);
  const late = await connection("bob", "Late Bot");
  await expect(Promise.resolve(late.hooks.chatDescribe(late.facetName, late.id, late.props))).rejects.toThrow(ANOTHER_OWNER);

  const twin = await connection("ada", "ping bot");
  await twin.hooks.chatSubscribe(twin.facet);
  await expect(Promise.resolve(twin.hooks.chatEnableHook())).rejects.toThrow(
    "Another gadget already answers to \"ping-bot:\" in this conversation.");

  await ada.hooks.chatSubscribe(ada.facet);
  await ada.hooks.chatEnableHook();
  // One gadget answers here still, so a bare mention reaches it rather than asking which.
  await ask(google);
  await deliver();
  expect((await ada.hooks.readHook()).received).toHaveLength(1);
  expect(google.posted).toEqual([]);
});

/** What a new Chat bot connection of Ada's to the space describes itself as, as the Workshop asks on connecting. */
async function describeConnection() {
  const {hooks, facetName, id, props} = await connection("ada");
  return await hooks.chatDescribe(facetName, id, props);
}

it("connects a conversation the app is in, and refuses one it may not answer in", async () => {
  const google = mockGoogle();

  await expect(describeConnection()).resolves.toMatchObject({
    title: "Project (bot: Ping Bot)", suggestedBindingName: "GOOGLE_CHAT_BOT",
    tsType: "ChatSpace", hookTsType: "ChatMessageHook",
  });

  google.space = {...google.space, externalUserAllowed: true};
  await expect(describeConnection()).rejects.toThrow(
    "This conversation allows people outside your organization, so a gadget can't answer in it.");

  google.space = {...google.space, externalUserAllowed: false};
  google.appInSpace = false;
  await expect(describeConnection()).rejects.toThrow(
    "Add the Cloudflare OS app to this conversation in Google Chat, then connect again.");

  google.appInSpace = true;
  // An unnamed group chat is named after its people, never as the DM with the app.
  google.space = {spaceType: "GROUP_CHAT", spaceThreadingState: "UNTHREADED_MESSAGES"};
  await expect(describeConnection()).resolves.toMatchObject({title: "Bob Builder (bot: Ping Bot)"});

  google.space = {spaceType: "DIRECT_MESSAGE", spaceThreadingState: "UNTHREADED_MESSAGES"};
  await expect(describeConnection()).rejects.toThrow("This is not your direct message with the Cloudflare OS app.");
  google.appDm = SPACE;
  await expect(describeConnection()).resolves.toMatchObject({title: "Direct message with Cloudflare OS (bot: Ping Bot)"});
});
