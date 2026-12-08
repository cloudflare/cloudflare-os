// The Cloudflare OS Chat app, end to end inside the gatekeeper worker: Google's add-on events are
// signed with a test key and sent to the worker's own fetch handler, and Google (its token endpoint
// and the Chat API) is the fetch mock below. A Chat bot connection's facet is restored the way the
// Overseer restores it, and TestHooks enables its hook and answers each firing.

import {env} from "cloudflare:workers";
import {SELF, runDurableObjectAlarm, runInDurableObject} from "cloudflare:test";
import {SignJWT, exportJWK, generateKeyPair, importSPKI, jwtVerify} from "jose";
import {afterEach, beforeAll, beforeEach, expect, inject, it, vi} from "vitest";
import type {GoogleChatGatekeeperImplProps} from "../../src/chat";
import {INTERACTION_DEADLINE_MS, chatAppTokens, handleChatAppEvent, type ChatAppEnv} from "../../src/chat-app";
import type {ChatMessageRaw, ChatSpaceRaw, ChatUserRaw} from "../../src/chat-api";
import type {ChatMessageInfo} from "../../src/chat-types";
import type {ChatHookDriver} from "../../src/chat-hooks";
import {GOOGLE_CHAT_APP_SPACE_RESOURCE} from "../../src/resources";
import type {TestHooks} from "./worker";

declare module "vitest" {
  interface ProvidedContext {
    /** The public half of the Chat app's service-account key (vitest.worker.config.ts). */
    chatAppPublicKey: string;
  }
}

const testEnv = env as unknown as ChatAppEnv & {
  ChatHookDriver: DurableObjectNamespace<ChatHookDriver>;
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
const NOT_GRANTED = "This Google account has not granted access to the requested resource. Reconnect to grant it.";
const OWNER_LEFT = "The person who connected this gadget is no longer in this Google Chat conversation.";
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
    /** Never answer token or post requests, which then end only when their signal aborts. */
    stall: false,
    /** Settled once a request is left unanswered. */
    stalled: Promise.withResolvers<void>(),
    posted: [] as Posted[],
    /** The conversation, as `spaces.get` answers for it. */
    space: {displayName: "Project", spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES"} as ChatSpaceRaw,
    /** Whether the Chat app has been added to the conversation. */
    appInSpace: true,
    /** The accounts that have joined the conversation. */
    members: new Set(["ada", "bob"]),
    /** The membership state `members.get` states for a member, by account, where not `JOINED`; `undefined` states none. */
    memberStates: new Map<string, string | undefined>(),
    /**
     * While set, the next read of the conversation with a person's access is held, as `holdJoined`
     * holds membership answers, and then refused with a 429; `spaceReads` counts those reads.
     */
    holdSpaceRead: false,
    heldSpaceReads: 0,
    spaceReads: 0,
    /**
     * Likewise, while set, a page of messages read with a person's access is held, then answered:
     * before its headers, or between the two halves of its body.
     */
    holdMessageList: false as false | "headers" | "body",
    heldMessageLists: 0,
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
    /** While set, user info answers are held, as `holdJoined` holds membership answers; `heldUserInfo` counts them. */
    holdUserInfo: false,
    heldUserInfo: 0,
    /** Called after each user info answer, as when the next one is to be held. */
    afterUserInfo: undefined as (() => void) | undefined,
    /** How many refresh tokens were revoked, as on disconnecting an account; each held while set. */
    revoked: 0,
    holdRevoke: false,
    revokeStatus: 200,
    /** Each account's name, as user info answers it. */
    names: {...NAMES},
    /** How many times anyone asked whether an account is a member of the conversation. */
    membershipChecks: 0,
    /** How many posts and uploads reached Google, answered or not. */
    postAttempts: 0,
    uploads: 0,
    /** Called once for the next post, which then fails with a 500, leaving its outcome unknown. */
    failNextPost: undefined as (() => void) | undefined,
    /** Called after each upload is answered. */
    afterUpload: undefined as (() => void) | undefined,
    /** Called after each message Google is asked for, as when its owner leaves just after. */
    afterMessageRead: undefined as (() => void) | undefined,
    /** The messages deleted, by name. */
    deleted: [] as string[],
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
    const bearer = new Headers(init.headers).get("Authorization");
    const app = bearer === "Bearer app-token";
    const subject = bearer?.replace("Bearer token-", "");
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
    if (url.href === "https://oauth2.googleapis.com/revoke" && method === "POST") {
      google.revoked++;
      while (google.holdRevoke) await scheduler.wait(5);
      return new Response(null, {status: google.revokeStatus});
    }
    if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") {
      if (google.holdUserInfo) {
        google.heldUserInfo++;
        while (google.holdUserInfo) await scheduler.wait(5);
      }
      const answer = json({sub: subject, name: google.names[subject!]});
      google.afterUserInfo?.();
      return answer;
    }
    if (url.href === "https://workspaceevents.googleapis.com/v1/subscriptions" && method === "POST") {
      return json({name: "operations/create", done: true, response: {
        name: `subscriptions/${subject}`, state: "ACTIVE", authority: `users/${subject}`,
        expireTime: new Date(Date.now() + 4 * 3_600_000).toISOString(),
      }});
    }
    if (url.hostname !== "chat.googleapis.com") throw new Error(`Unexpected request: ${method} ${url}`);
    if (url.pathname === `/v1/${SPACE}` && method === "GET") {
      if (app && !google.appInSpace) return chatError(403, "PERMISSION_DENIED");
      if (!app) google.spaceReads++;
      if (!app && google.holdSpaceRead) {
        google.heldSpaceReads++;
        while (google.holdSpaceRead) await scheduler.wait(5);
        return new Response(null, {status: 429, headers: {"Retry-After": "0"}});
      }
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
      const state = google.memberStates.has(member) ? google.memberStates.get(member) : "JOINED";
      const answer = json({name: `${SPACE}/members/${member}`, ...(state !== undefined ? {state} : {}),
        member: {name: `users/${member}`, type: "HUMAN"}});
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
    if (url.pathname === `/v1/${SPACE}/messages` && method === "GET") {
      if (app || !google.holdMessageList) return json({messages: []});
      const held = async () => {
        google.heldMessageLists++;
        while (google.holdMessageList) await scheduler.wait(5);
      };
      if (google.holdMessageList === "headers") return held().then(() => json({messages: []}));
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        start: controller => controller.enqueue(encoder.encode("{\"messages\":")),
        // Held once the first half has been read.
        async pull(controller) {
          await held();
          controller.enqueue(encoder.encode("[]}"));
          controller.close();
        },
      }), {headers: {"Content-Type": "application/json"}});
    }
    if (url.pathname === `/upload/v1/${SPACE}/attachments:upload` && method === "POST") {
      const n = ++google.uploads;
      google.afterUpload?.();
      return json({attachmentDataRef: {resourceName: `media-${n}`, attachmentUploadToken: `upload-${n}`}});
    }
    if (url.pathname === `/v1/${SPACE}/messages` && method === "POST") {
      if (google.stall) return await hang(init);
      google.postAttempts++;
      const fail = google.failNextPost;
      if (fail) {
        google.failNextPost = undefined;
        fail();
        return chatError(500, "INTERNAL");
      }
      // Every post is in Chat's own syntax (its signature's `*bold*`), whatever the app's default.
      const {markupSyntax, ...body} = JSON.parse(init.body as string) as Posted["body"] & {markupSyntax?: string};
      if (markupSyntax !== "MARKUP_SYNTAX_CHAT") throw new Error(`Post without Chat markup: ${markupSyntax}`);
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
    const path = url.pathname.slice("/v1/".length);
    const message = method === "GET" && google.messages.get(path);
    if (message) {
      google.afterMessageRead?.();
      return json(message);
    }
    if (method === "DELETE" && google.messages.delete(path)) {
      google.deleted.push(path);
      return json({});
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
    // What connecting a Chat bot connection grants.
    state.storage.kv.put("grantedResources", [GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern]);
    state.storage.kv.put("grantedScopes", CHAT_SCOPES);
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

const CHAT_SCOPES = [
  "https://www.googleapis.com/auth/chat.spaces.readonly",
  "https://www.googleapis.com/auth/chat.messages",
  "https://www.googleapis.com/auth/chat.memberships.readonly",
];

/** The Google account `connection(subject)` used, as a stub of its UserAccount. */
const accountOf = (connected: {props: GoogleChatGatekeeperImplProps}) =>
  testEnv.UserAccount.get(testEnv.UserAccount.idFromString(connected.props.userObjectId));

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

  // In the driver, whose timers then run where it awaits them. Its clock is faked too, since the
  // deadline is counted from when the event arrived, not from when the stalled request went out.
  const settledEarly = await runInDurableObject(driver(), async (instance: ChatHookDriver) => {
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout", "Date"]});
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

it("keeps a thread with the gadget named last in it when Google sends an earlier question late, and asks which gadget a late bare one is for", async () => {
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
  // Written after "alpha: a" and before "beta: b", so the thread's later route is not its own.
  await ask(google, {name: `${SPACE}/messages/late-bare`, argumentText: " d",
    createTime: new Date(written + 500).toISOString()});
  await deliver();

  await ask(google, {name: `${SPACE}/messages/bare`, argumentText: " c"});
  await deliver();

  expect((await alpha.hooks.readHook()).received.map(info => info.prompt)).toEqual(["a"]);
  expect((await beta.hooks.readHook()).received.map(info => info.prompt)).toEqual(["b", "c"]);
  expect(google.posted.map(posted => posted.body.text.split("\n")[0])).toEqual(["Which gadget is this for?"]);
});

it("sends bare follow-ups Google delivers out of order to the gadget their thread went to before both", async () => {
  const google = mockGoogle();
  const alpha = await enabled("ada", "Alpha");
  await enabled("ada", "Beta");
  const at = (minute: number) => new Date(Date.parse("2026-12-01T10:00:00Z") + minute * 60_000).toISOString();
  await ask(google, {name: `${SPACE}/messages/named`, argumentText: " alpha: status?", createTime: at(0)});
  await deliver();
  await ask(google, {name: `${SPACE}/messages/third`, argumentText: " anything blocked?", createTime: at(2)});
  await deliver();
  await ask(google, {name: `${SPACE}/messages/second`, argumentText: " and deploys?", createTime: at(1)});
  await deliver();

  expect((await alpha.hooks.readHook()).received.map(info => info.prompt))
    .toEqual(["status?", "anything blocked?", "and deploys?"]);
  expect(google.posted).toEqual([]);
});

it("keeps a thread with the gadget named again in it when Google sends a message naming another, written in between, late", async () => {
  const google = mockGoogle();
  const alpha = await enabled("ada", "Alpha");
  const beta = await enabled("ada", "Beta");
  const at = (minute: number) => new Date(Date.parse("2026-12-01T10:00:00Z") + minute * 60_000).toISOString();
  await ask(google, {name: `${SPACE}/messages/first`, argumentText: " alpha: a", createTime: at(0)});
  await deliver();
  await ask(google, {name: `${SPACE}/messages/third`, argumentText: " alpha: c", createTime: at(3)});
  await deliver();
  await ask(google, {name: `${SPACE}/messages/second`, argumentText: " beta: b", createTime: at(2)});
  await deliver();

  await ask(google, {name: `${SPACE}/messages/bare`, argumentText: " d"});
  await deliver();

  expect((await alpha.hooks.readHook()).received.map(info => info.prompt)).toEqual(["a", "c", "d"]);
  expect((await beta.hooks.readHook()).received.map(info => info.prompt)).toEqual(["b"]);
});

it("asks which gadget a late bare question is for once the gadget a later message routed its thread to is turned off", async () => {
  const google = mockGoogle();
  const alpha = await enabled("ada", "Alpha");
  const beta = await enabled("ada", "Beta");
  const written = Date.parse("2026-12-01T10:00:00Z");
  await ask(google, {name: `${SPACE}/messages/later`, argumentText: " beta: b",
    createTime: new Date(written + 1000).toISOString()});
  await deliver();
  await beta.hooks.chatDisableHook();

  await ask(google, {name: `${SPACE}/messages/late-bare`, argumentText: " d",
    createTime: new Date(written + 500).toISOString()});
  await deliver();

  expect((await alpha.hooks.readHook()).received).toEqual([]);
  expect(google.posted.map(posted => posted.body.text.split("\n")[0])).toEqual(["Which gadget is this for?"]);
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
  const ada = await enabled("ada");
  const written = new Date().toISOString();
  // The app is removed just after Ada's first gadget here is enabled, before its event arrives.
  google.appInSpace = false;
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
  // Turning it on asks too, and is held as well.
  const enabling = Promise.resolve(other.hooks.chatEnableHook());
  await vi.waitFor(() => expect(google.heldJoined).toBe(2));
  google.holdJoined = undefined;
  await enabling;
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
  // In a new thread: the one Ada's gadget was answering in asks which gadget is meant.
  await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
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

  // Turned on again while she is still gone, her hook is refused.
  await expect(Promise.resolve(ada.hooks.chatEnableHook())).rejects.toThrow("You are not a member of this conversation.");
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
  // Turning it on asks too, and is held as well.
  const enabling = Promise.resolve(ada.hooks.chatEnableHook());
  await vi.waitFor(() => expect(google.heldJoined).toBe(2));
  google.holdJoined = undefined;
  await enabling;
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

it.each(["Ada Lovelace", "Ada\nLovelace"])("shows a Chat bot connection's pending post as the app's, as its gadget wrote it, while the approver sees it signed by %j", async name => {
  const google = mockGoogle();
  google.names.ada = name;
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  const posted = await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "space.post", ["pong: hi"]) as ChatMessageInfo;

  const pages = await ada.hooks.runChatOperation(
    ada.facetName, ada.id, ada.props, queueId, "space.listMessages", [{}]) as ChatMessageInfo[][];
  // The signature line names the owner, whom the gadget may learn only through an authorized read.
  expect([posted, ...pages.flat()]).toEqual([posted, posted].map(() => expect.objectContaining({
    sender: {id: "users/app", name: "Cloudflare OS", type: "app"}, text: "pong: hi", formattedText: "pong: hi",
  })));
  // What posts, signed, is what the approver sees (as applied in the reply test above).
  const [post] = (await ada.hooks.readQueue(queueId) as {submissions: Submission[]}).submissions;
  expect(JSON.stringify(post.description)).toContain("*Ping Bot* · Ada Lovelace's gadget\\npong: hi");
});

it("does not describe a Chat bot connection whose account is disconnected while it is checked", async () => {
  const google = mockGoogle();
  const ada = await connection("ada");
  google.holdJoined = "ada";
  const described = Promise.resolve(ada.hooks.chatDescribe(ada.facetName, ada.id, ada.props));
  described.catch(() => {});
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));
  await (accountOf(ada) as unknown as {revoke(): Promise<void>}).revoke();
  google.holdJoined = undefined;

  await expect(described).rejects.toThrow("Google account credentials changed while verifying binding.");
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
  await (accountOf(ada) as unknown as {revoke(): Promise<void>}).revoke();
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

it("refuses a Chat bot connection, and stops delivering to its hook, once its account no longer grants it", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();

  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("grantedResources");
  });
  await expect(Promise.resolve(ada.hooks.chatDescribe(ada.facetName, ada.id, ada.props))).rejects.toThrow(NOT_GRANTED);
  await expect(Promise.resolve(ada.hooks.chatSubscribe(ada.facet))).rejects.toThrow(NOT_GRANTED);
  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();

  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});

it("refuses a read on an open Chat bot session once a reconnect drops its grant, though Google still takes the old token", async () => {
  mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  const space = await ada.hooks.openChatSession(ada.facetName, ada.id, ada.props, queueId);
  await expect(Promise.resolve(space.getMetadata())).resolves.toMatchObject({name: "Project"});

  // Ada reconnects without granting Chat, which installs new credentials; her old bearer still works.
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("grantedResources");
    state.storage.kv.put("credentialsId", crypto.randomUUID());
  });

  await expect(Promise.resolve(space.getMetadata())).rejects.toThrow(NOT_GRANTED);
});

it("refuses a read's retry on an open Chat bot session once a reconnect drops its grant while the read waits", async () => {
  const google = mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  const space = await ada.hooks.openChatSession(ada.facetName, ada.id, ada.props, queueId);
  await expect(Promise.resolve(space.getMetadata())).resolves.toMatchObject({name: "Project"});
  google.spaceReads = 0;
  google.holdSpaceRead = true;
  const read = Promise.resolve(space.getMetadata());
  read.catch(() => {});
  await vi.waitFor(() => expect(google.heldSpaceReads).toBe(1));

  // Google answers the read with a 429, to be retried, once Ada has reconnected without granting Chat.
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("grantedResources");
    state.storage.kv.put("credentialsId", crypto.randomUUID());
  });
  google.holdSpaceRead = false;

  await expect(read).rejects.toThrow("Google account credentials changed while verifying binding.");
  expect(google.spaceReads).toBe(1);
});

it.each(["headers", "body"] as const)("does not hand an open Chat bot session a page whose %s Google sends once a reconnect drops its grant", async hold => {
  const google = mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  const space = await ada.hooks.openChatSession(ada.facetName, ada.id, ada.props, queueId);
  using messages = await space.listMessages();
  google.holdMessageList = hold;
  const page = Promise.resolve(messages.next());
  page.catch(() => {});
  await vi.waitFor(() => expect(google.heldMessageLists).toBe(1));

  // Google answers the page once Ada has reconnected without granting Chat.
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("grantedResources");
    state.storage.kv.put("credentialsId", crypto.randomUUID());
  });
  google.holdMessageList = false;

  await expect(page).rejects.toThrow("Google account credentials changed while verifying binding.");
});

it("does not hand an open Chat bot session a page once a reconnect drops its grant while the page awaits authorization", async () => {
  mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  const space = await ada.hooks.openChatSession(ada.facetName, ada.id, ada.props, queueId);
  using messages = await space.listMessages();
  await ada.hooks.pauseObservation(queueId, "Read Google Chat messages");
  const page = Promise.resolve(messages.next());
  page.catch(() => {});
  await ada.hooks.waitForPausedObservation(queueId);

  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("grantedResources");
    state.storage.kv.put("credentialsId", crypto.randomUUID());
  });
  await ada.hooks.releasePausedObservation(queueId);

  await expect(page).rejects.toThrow("Google account credentials changed while verifying binding.");
});

it("refuses to turn a Chat bot hook on again once its account no longer grants it, leaving the conversation free", async () => {
  mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.chatDisableHook();
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("grantedResources");
  });

  await expect(Promise.resolve(ada.hooks.chatEnableHook())).rejects.toThrow(NOT_GRANTED);
  expect(await runInDurableObject(driver(), (instance: unknown) => (instance as ChatHookDriver).appOwner())).toBeUndefined();
});

it.each([
  {change: "a reconnect drops its grant", leaves: false},
  {change: "its owner leaves", leaves: true},
])("does not post as the app when $change while the send's owner is being confirmed", async ({leaves}) => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
  // Held is the send's own check of who the owner is, after the one that applying it begins with.
  google.afterUserInfo = () => {
    google.afterUserInfo = undefined;
    google.holdUserInfo = true;
  };

  const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
  await vi.waitFor(() => expect(google.heldUserInfo).toBe(1));
  if (leaves) {
    google.members.delete("ada");
  } else {
    await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
      state.storage.kv.delete("grantedResources");
      state.storage.kv.put("credentialsId", crypto.randomUUID());
    });
  }
  google.holdUserInfo = false;

  await expect(applied).rejects.toThrow();
  expect(google.posted).toEqual([]);
});

it("does not post as the app once its owner leaves while the send checks that the last owner's gadgets still hold the conversation", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
  // Bob's gadgets take the conversation from Ada's, and he leaves it.
  await ada.hooks.chatDisableHook();
  await enabled("bob", "Bob Bot");
  google.members.delete("bob");
  google.holdNotMember = true;

  const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
  await vi.waitFor(() => expect(google.heldNotMember).toBe(1));
  google.members.delete("ada");
  google.holdNotMember = false;

  await expect(applied).rejects.toThrow(OWNER_LEFT);
  expect(google.posted).toEqual([]);
});

it("does not post as the app while its owner's account is being disconnected", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
  google.holdRevoke = true;
  const revoked = (accountOf(ada) as unknown as {revoke(): Promise<void>}).revoke();
  await vi.waitFor(() => expect(google.revoked).toBe(1));

  await expect(Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId)))
    .rejects.toThrow("has been disconnected");
  expect(google.posted).toEqual([]);
  google.holdRevoke = false;
  await revoked;
});

it("keeps its owner's gadgets answering in a conversation while a disconnect is pending, and after it fails", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  google.holdRevoke = true;
  const revoked = Promise.resolve((accountOf(ada) as unknown as {revoke(): Promise<void>}).revoke());
  revoked.catch(() => {});
  await vi.waitFor(() => expect(google.revoked).toBe(1));

  const bobs = await connection("bob", "Bob Bot");
  await expect(Promise.resolve(bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props))).rejects.toThrow(ANOTHER_OWNER);
  google.revokeStatus = 503;
  google.holdRevoke = false;
  await expect(revoked).rejects.toThrow();

  await ask(google);
  await deliver();
  expect((await ada.hooks.readHook()).received).toHaveLength(1);
});

it("does not post as the app once another member's gadgets take the conversation over while the send checks its owner is in it", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
  google.heldJoined = 0;
  google.holdJoined = "ada";

  const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));
  // Ada turns her last gadget here off, and Bob's takes the conversation; she stays in it.
  await ada.hooks.chatDisableHook();
  await enabled("bob", "Bob Bot");
  google.holdJoined = undefined;

  await expect(applied).rejects.toThrow(ANOTHER_OWNER);
  expect(google.posted).toEqual([]);
});

/** Ada's Chat bot connection, its hook answering each question with a reply waiting for approval. */
async function replyWaiting(google: {messages: Map<string, ChatMessageRaw>}) {
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [reply] = (await ada.hooks.readHook()).submissions;
  return {apply: () => Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId)),
    revert: () => Promise.resolve(ada.hooks.chatRevertAction(ada.facetName, ada.id, ada.props, reply.actionId)),
    attempted: () => Promise.resolve(ada.hooks.chatStorageKeys(ada.facetName, ada.id, ada.props, "chat:attempted:"))};
}

it("does not try a post again once its owner has left the conversation after an attempt with no answer", async () => {
  const google = mockGoogle();
  const {apply} = await replyWaiting(google);
  google.failNextPost = () => google.members.delete("ada");

  await expect(apply()).rejects.toThrow(OWNER_LEFT);
  expect(google.postAttempts).toBe(1);
  expect(google.posted).toEqual([]);
});

it("keeps a post marked as perhaps sent when the check before trying it again fails", async () => {
  const google = mockGoogle();
  const {apply, attempted} = await replyWaiting(google);
  // The attempt's outcome is unknown, and Google then refuses to say whether Ada is still there.
  google.failNextPost = () => { google.appInSpace = false; };

  await expect(apply()).rejects.toThrow();
  expect(google.postAttempts).toBe(1);
  expect(await attempted()).toHaveLength(1);
});

it("uploads no more of a post's files once its owner has left the conversation", async () => {
  const google = mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  const file = (filename: string) => ({filename, mimeType: "text/plain", content: new Uint8Array([1]).buffer});
  await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "space.post",
    ["files", {attachments: [file("a.txt"), file("b.txt")]}]);
  const [post] = (await ada.hooks.readQueue(queueId) as {submissions: Submission[]}).submissions;
  google.afterUpload = () => google.members.delete("ada");

  await expect(Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, post.actionId)))
    .rejects.toThrow(OWNER_LEFT);
  expect(google.uploads).toBe(1);
  expect(google.postAttempts).toBe(0);
});

it("does not take back a post as the app once its owner has left the conversation", async () => {
  const google = mockGoogle();
  const {apply, revert} = await replyWaiting(google);
  await apply();
  google.members.delete("ada");

  await expect(revert()).rejects.toThrow(OWNER_LEFT);
});

it("does not take back a post as the app once its owner leaves while the post is being read", async () => {
  const google = mockGoogle();
  const {apply, revert} = await replyWaiting(google);
  await apply();
  google.afterMessageRead = () => google.members.delete("ada");

  await expect(revert()).rejects.toThrow(OWNER_LEFT);
  expect(google.deleted).toEqual([]);
});

it("delivers no thread from a conversation without threads, though Google names one", async () => {
  const google = mockGoogle();
  const dm: ChatSpaceRaw = {spaceType: "DIRECT_MESSAGE", spaceThreadingState: "UNTHREADED_MESSAGES"};
  google.space = dm;
  google.appDm = SPACE;
  const ada = await enabled("ada");

  await ask(google, {}, "ada", dm);
  await deliver();

  expect((await ada.hooks.readHook()).received.map(info => [info.id, info.threadId]))
    .toEqual([[`${SPACE}/messages/m1`, undefined]]);
});

it("replies in the asker's thread of a connected DM with the app that keeps conversations in threads", async () => {
  const google = mockGoogle();
  const dm: ChatSpaceRaw = {spaceType: "DIRECT_MESSAGE", spaceThreadingState: undefined, sessionState: "THREAD"};
  google.space = dm;
  google.appDm = SPACE;
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});

  await ask(google, {}, "ada", dm);
  await deliver();

  const {received, submissions} = await ada.hooks.readHook();
  expect(received.map(info => info.threadId)).toEqual([THREAD]);
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, (submissions as Submission[])[0].actionId);
  expect(google.posted).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), replyOption: "REPLY_MESSAGE_OR_FAIL",
    body: {text: "*Ping Bot* · Ada Lovelace's gadget\nhi", thread: {name: THREAD}},
  }]);
});

it("refuses to turn a Chat bot hook on again for someone who has left the conversation, storing nothing", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.chatDisableHook();
  google.members.delete("ada");

  await expect(Promise.resolve(ada.hooks.chatEnableHook())).rejects.toThrow("You are not a member of this conversation.");
  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toEqual([]);
});

it.each([
  {stated: "MEMBERSHIP_STATE_UNSPECIFIED", state: "MEMBERSHIP_STATE_UNSPECIFIED"},
  {stated: "no state", state: undefined},
])("takes a membership with $stated as not joined, refusing to post, connect or deliver", async ({state}) => {
  const google = mockGoogle();
  const {apply} = await replyWaiting(google);
  google.memberStates.set("ada", state);

  await expect(apply()).rejects.toThrow(OWNER_LEFT);
  const echo = await connection("ada", "Echo Two");
  await expect(Promise.resolve(echo.hooks.chatDescribe(echo.facetName, echo.id, echo.props)))
    .rejects.toThrow("You are not a member of this conversation.");
  await pastOwnerCheck(async () => {
    await ask(google, {name: `${SPACE}/messages/m2`});
    await deliver();
  });

  expect(google.posted.map(posted => posted.body.text)).toEqual([NOT_CONNECTED]);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toEqual([]);
});

it("lets another member's gadget answer once the account whose gadgets answered is disconnected, though its owner stays", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  // Ada disconnects her Google account, which can't reach the driver to drop her gadget's hook.
  await runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => state.storage.kv.put("test:unreachable", true));
  await (accountOf(ada) as unknown as {revoke(): Promise<void>}).revoke();
  await runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => state.storage.kv.delete("test:unreachable"));

  const bobs = await enabled("bob", "Bob Bot");
  await ask(google);
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect((await bobs.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});

it("lets another member's gadget answer once the account whose gadgets answered no longer grants them", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  // Ada reconnects her Google account without granting Chat, and stays in the conversation.
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("grantedResources");
  });

  const bobs = await enabled("bob", "Bob Bot");
  await ask(google);
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect((await bobs.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});

it("does not route a resent question it asked the asker to address, once one of the gadgets listed is turned off", async () => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot");
  const echo = await enabled("ada", "Echo Two");
  await ask(google);
  await deliver();
  await echo.hooks.chatDisableHook();

  await ask(google);
  await deliver();

  expect((await ping.hooks.readHook()).received).toEqual([]);
  expect(google.posted.map(posted => posted.body.text.split("\n")[0])).toEqual(["Which gadget is this for?"]);
});

it.each([
  {question: "help", header: "Gadgets in this conversation:", disabled: "one"},
  {question: "status?", header: "Which gadget is this for?", disabled: "one"},
  {question: "status?", header: "Which gadget is this for?", disabled: "both"},
])("lists the gadgets for $question as first decided once Google sends it again after the list could not be posted, with $disabled turned off meanwhile", async ({question, header, disabled}) => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot");
  const echo = await enabled("ada", "Echo Two");
  // Every attempt of the first delivery's post fails.
  let failures = 3;
  const fail = () => {
    if (--failures > 0) google.failNextPost = fail;
  };
  google.failNextPost = fail;
  expect((await ask(google, {argumentText: ` ${question}`})).status).toBe(500);
  expect(google.posted).toEqual([]);
  // Left with one gadget, a bare question would now go to it; left with none, nothing would be connected.
  await echo.hooks.chatDisableHook();
  if (disabled === "both") await ping.hooks.chatDisableHook();

  expect((await ask(google, {argumentText: ` ${question}`})).status).toBe(200);
  await deliver();

  expect((await ping.hooks.readHook()).received).toEqual([]);
  expect(google.posted).toHaveLength(1);
  const lines = google.posted[0].body.text.split("\n");
  expect(lines).toHaveLength(4);
  expect([lines[0], lines[3]]).toEqual([header, "Mention me and start your message with one of these."]);
  expect(lines.slice(1, 3).toSorted()).toEqual(["• `echo-two:` Echo Two", "• `ping-bot:` Ping Bot"]);
});

it("does not post a list of gadgets drawn before the app was removed once Google sends its question again after the app is added back", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  const question = {argumentText: " status?", createTime: "2024-12-31T23:59:00Z"};
  let failures = 3;
  const fail = () => {
    if (--failures > 0) google.failNextPost = fail;
  };
  google.failNextPost = fail;
  expect((await ask(google, question)).status).toBe(500);

  expect((await send({chat: {eventTime: "2025-01-01T00:00:00Z", removedFromSpacePayload: {space: {name: SPACE}}}})).status).toBe(200);
  expect((await send(added("2025-01-01T00:01:00Z"))).status).toBe(200);
  expect((await ask(google, question)).status).toBe(200);

  expect(google.posted).toEqual([]);
});

it("does not hand its gadget a question once the app is removed while the question is being delivered", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.pauseHookObservation("Receive a new Google Chat message");
  await ask(google);
  await ada.hooks.waitForPausedHookObservation();

  expect((await send({chat: {removedFromSpacePayload: {space: {name: SPACE}}}})).status).toBe(200);
  await ada.hooks.releasePausedHookObservation();
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it("discards a question asked before the app was removed without starting its firing, though the app is back by then", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({admissionFailures: 1});
  await ask(google);
  await deliver();

  expect((await send({chat: {removedFromSpacePayload: {space: {name: SPACE}}}})).status).toBe(200);
  expect((await send(added(new Date().toISOString()))).status).toBe(200);
  // The retry is due only on the faked clock, so the runtime will not wake the driver for it.
  await later(60_000);

  const hook = await ada.hooks.readHook();
  expect(hook.received).toEqual([]);
  expect(hook.observations).toEqual([]);
});

it("does not hand its gadget a question once its owner leaves, unreplaced, while the question waits more than 10 s to be delivered", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.pauseHookObservation("Receive a new Google Chat message");
  await ask(google);
  await ada.hooks.waitForPausedHookObservation();

  google.members.delete("ada");
  await pastOwnerCheck(async () => {
    await ada.hooks.releasePausedHookObservation();
    await deliver();
  });

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toEqual([]);
});

it("does not hand its gadget a question once a reconnect drops the Chat bot grant while the question is being delivered", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.pauseHookObservation("Receive a new Google Chat message");
  await ask(google);
  await ada.hooks.waitForPausedHookObservation();

  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("grantedResources");
    state.storage.kv.put("credentialsId", crypto.randomUUID());
  });
  await ada.hooks.releasePausedHookObservation();
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it("does not hand its gadget a question once another member's gadgets take the conversation over while it is being delivered", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.pauseHookObservation("Receive a new Google Chat message");
  await ask(google);
  await ada.hooks.waitForPausedHookObservation();

  google.members.delete("ada");
  const bobs = await enabled("bob", "Bob Bot");
  await ada.hooks.releasePausedHookObservation();
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect((await bobs.hooks.readHook()).received).toEqual([]);
});

it("delivers a question asked after the app is added back, though Google sends its earlier removal again, and drops one written before", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const removed = {chat: {eventTime: "2025-01-01T00:00:00Z", removedFromSpacePayload: {space: {name: SPACE}}}};
  expect((await send(removed)).status).toBe(200);
  expect((await send(added("2025-01-01T00:01:00Z"))).status).toBe(200);
  await ada.hooks.pauseHookObservation("Receive a new Google Chat message");
  await ask(google);
  await ada.hooks.waitForPausedHookObservation();

  expect((await send(removed)).status).toBe(200);
  await ada.hooks.releasePausedHookObservation();
  await deliver();
  // Written before the removal, sent late.
  await ask(google, {name: `${SPACE}/messages/m0`, createTime: "2024-12-31T23:59:00Z"});
  await deliver();

  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});
