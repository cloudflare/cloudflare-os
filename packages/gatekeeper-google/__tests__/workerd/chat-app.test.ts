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
import {connectCallbackEvents, failingExpiries, failingRestores, heldExpiries, type TestHooks} from "./worker";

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
// A question's status message, headed by its gadget's name.
const THINKING = "*Ping Bot*\nThinking...";
const STILL_WORKING = "*Ping Bot*\nStill working...";
const WAITING_APPROVAL = "*Ping Bot*\nFinished. Waiting for owner approval to post";
const NOT_ALLOWED = "*Ping Bot*\nThis bot was not allowed to post its response.";
const NO_ANSWER = "*Ping Bot*\nNo answer is coming for this question.";
const STATUS = /^\*[^*\n]+\*\n(?:Thinking\.\.\.|Still working\.\.\.|Finished\. Waiting for owner approval to post|This bot was not allowed to post its response\.|No answer is coming for this question\.)$/;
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
/** A transient failure, which the client may retry at once. */
const transient = (code: number, status: string) => new Response(JSON.stringify({error: {code, status}}),
  {status: code, headers: {"Content-Type": "application/json", "Retry-After": "0"}});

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
  /** The client-assigned ID the post asked for, if any. */
  messageId?: string;
  replyOption: string | null;
  body: {text: string; thread?: {name: string}; privateMessageViewer?: {name: string}};
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What the app posted, besides questions' status messages. */
const said = (google: {posted: Posted[]}) => google.posted.filter(posted => !STATUS.test(posted.body.text));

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
    /**
     * While set, the next token request stalls, whatever aborts it, until this is cleared;
     * `heldToken` counts those stalled, and `tokenAborted` says its request was aborted
     * meanwhile. Later ones are answered at once.
     */
    stallTokenOnce: false,
    heldToken: 0,
    tokenAborted: false,
    posted: [] as Posted[],
    /** The message texts replaced, and the messages deleted, with the bearer each was asked with. */
    patched: [] as {bearer: string | null; name: string; text: string}[],
    deleted: [] as {bearer: string | null; name: string}[],
    /**
     * How the next posts fail, in order: each is still listed in `posted`, as sent, and one that
     * `lands` is stored all the same, as when its response is lost.
     */
    failPosts: [] as {status: number; lands?: boolean}[],
    /** While set, a post with this text is held before it is taken; `heldPosts` counts those held. */
    holdPostOf: undefined as string | undefined,
    heldPosts: 0,
    /**
     * While set, a read, or a delete, of the messages this matches is held until it is cleared or
     * the request aborted; `heldReads` and `heldDeletes` count those held.
     */
    holdReadsOf: undefined as RegExp | undefined,
    heldReads: 0,
    holdDeletesOf: undefined as RegExp | undefined,
    heldDeletes: 0,
    /** Reads of the messages this matches fail, for now, with 503. */
    failReadsOf: undefined as RegExp | undefined,
    /**
     * While set, Chat throttles every message delete, or text update, with 429; besides, it
     * throttles the next `throttledDeletes` deletes, and `throttledPatches` updates.
     */
    throttleDeletes: false,
    throttledDeletes: 0,
    throttlePatches: false,
    throttledPatches: 0,
    /** While set, an update of the messages this matches is held as `holdDeletesOf` holds deletes. */
    holdPatchesOf: undefined as RegExp | undefined,
    heldPatches: 0,
    /**
     * How the next updates fail, in order, as `failPosts` has posts fail; one that is to `hold` is
     * held, counted in `heldPatches`, until that is cleared or the request aborted.
     */
    failPatches: [] as {status: number; lands?: boolean; hold?: boolean}[],
    /**
     * While set, Chat puts the next post in a thread of its own, whatever thread it names; when
     * "stored", it answers with the thread named all the same, as a replayed create may.
     */
    misplaceNextPost: false as boolean | "stored",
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
    /**
     * While set, the next answer that this account is a member stalls, whatever aborts it, until
     * this is cleared; `stalledJoined` counts those stalled, and `stallAborted` says its request
     * was aborted meanwhile. Later ones are answered at once.
     */
    stallJoinedOnce: undefined as string | undefined,
    stalledJoined: 0,
    stallAborted: false,
    /** Called after each answer that an account is a member, as when they leave just after it. */
    afterJoined: undefined as ((member: string) => void) | undefined,
    /**
     * While set, user info answers are held, as `holdJoined` holds membership answers, until
     * released or aborted; `heldUserInfo` counts them.
     */
    holdUserInfo: false,
    heldUserInfo: 0,
    /** How Google answers a person's token refresh: refusing it with `error`, or as `subject`'s. */
    refresh: undefined as {error: string} | {subject: string} | undefined,
    refreshes: 0,
    /** Called after each user info answer, as when the next one is to be held. */
    afterUserInfo: undefined as (() => void) | undefined,
    /** Called before each listing of the conversation's members, as when Google is slow to answer it. */
    beforeListMembers: undefined as (() => void) | undefined,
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
      if (form.get("grant_type") === "refresh_token") {
        google.refreshes++;
        const refresh = google.refresh ?? {subject: form.get("refresh_token")?.match(/^refresh-(.+)$/)?.[1]};
        if ("error" in refresh) return json({error: refresh.error}, 400);
        if (refresh.subject === undefined) return json({error: "invalid_grant"}, 400);
        return json({access_token: `token-${refresh.subject}`, expires_in: 3600, token_type: "Bearer"});
      }
      if (form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer") {
        return json({error: "unsupported_grant_type"}, 400);
      }
      google.assertions.push(form.get("assertion")!);
      if (google.refuseTokens) return json({error: "invalid_grant"}, 400);
      if (google.stallTokenOnce && google.heldToken === 0) {
        google.heldToken++;
        const stalling = () => google.stallTokenOnce;
        while (stalling()) {
          if (init.signal?.aborted) google.tokenAborted = true;
          await scheduler.wait(5);
        }
      }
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
        while (google.holdUserInfo && !init.signal?.aborted) await scheduler.wait(5);
        init.signal?.throwIfAborted();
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
      if (google.stallJoinedOnce === member && google.stalledJoined === 0) {
        google.stalledJoined++;
        const stalling = () => google.stallJoinedOnce === member;
        while (stalling()) {
          if (init.signal?.aborted) google.stallAborted = true;
          await scheduler.wait(5);
        }
      }
      if (google.holdJoined === member) {
        google.heldJoined++;
        // Held until released or, as a fetch is, aborted.
        const holding = () => google.holdJoined === member;
        while (holding() && !init.signal?.aborted) await scheduler.wait(5);
        init.signal?.throwIfAborted();
      }
      const state = google.memberStates.has(member) ? google.memberStates.get(member) : "JOINED";
      const answer = json({name: `${SPACE}/members/${member}`, ...(state !== undefined ? {state} : {}),
        member: {name: `users/${member}`, type: "HUMAN"}});
      google.afterJoined?.(member);
      return answer;
    }
    if (url.pathname === `/v1/${SPACE}/members` && method === "GET") {
      google.beforeListMembers?.();
      return json({memberships: [...google.members].map(joined => ({
        name: `${SPACE}/members/${joined}`, state: "JOINED",
        member: {name: `users/${joined}`, displayName: NAMES[joined], type: "HUMAN"},
      }))});
    }
    if (url.pathname === "/v1/spaces:findDirectMessage" && app) {
      return google.appDm ? json({name: google.appDm, spaceType: "DIRECT_MESSAGE"}) : chatError(404, "NOT_FOUND");
    }
    if (url.pathname === `/v1/${SPACE}/messages` && method === "GET") {
      // A thread's messages, as stored; any other listing finds none.
      const filter = url.searchParams.get("filter") ?? "";
      const messages = [...new Set(google.messages.values())]
        .filter(message => message.thread?.name !== undefined && filter.includes(`thread.name = ${message.thread.name}`));
      if (app || !google.holdMessageList) return json({messages});
      const held = async () => {
        google.heldMessageLists++;
        while (google.holdMessageList) await scheduler.wait(5);
      };
      if (google.holdMessageList === "headers") return held().then(() => json({messages}));
      const encoder = new TextEncoder();
      const tail = `${JSON.stringify(messages)}}`;
      return new Response(new ReadableStream({
        start: controller => controller.enqueue(encoder.encode("{\"messages\":")),
        // Held once the first half has been read.
        async pull(controller) {
          await held();
          controller.enqueue(encoder.encode(tail));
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
      if (google.holdPostOf === body.text) {
        google.heldPosts++;
        // Held until released or, as a fetch is, aborted.
        while (google.holdPostOf === body.text && !init.signal?.aborted) await scheduler.wait(5);
        init.signal?.throwIfAborted();
      }
      google.posted.push({
        bearer, requestId: url.searchParams.get("requestId"), messageId: url.searchParams.get("messageId") ?? undefined,
        replyOption: url.searchParams.get("messageReplyOption"), body,
      });
      const failure = google.failPosts.shift();
      if (failure && !failure.lands) return chatError(failure.status, "UNAVAILABLE");
      // A post outside a thread starts its own, as in a threaded space.
      const posted: ChatMessageRaw = {
        name: `${SPACE}/messages/app-${google.posted.length}`, sender: {name: "users/app", type: "BOT"},
        space: {name: SPACE}, createTime: new Date().toISOString(),
        thread: {name: `${SPACE}/threads/app-${google.posted.length}`}, ...body,
        ...(google.misplaceNextPost ? {thread: {name: `${SPACE}/threads/stray`}} : {}),
      };
      const echoThread = google.misplaceNextPost === "stored";
      google.misplaceNextPost = false;
      google.messages.set(posted.name!, posted);
      // Also read by the name the request gave it.
      const messageId = url.searchParams.get("messageId");
      if (messageId) google.messages.set(`${SPACE}/messages/${messageId}`, posted);
      return failure ? chatError(failure.status, "UNAVAILABLE") : json(echoThread ? {...posted, thread: body.thread} : posted);
    }
    const named = url.pathname.slice("/v1/".length);
    if (named.startsWith(`${SPACE}/messages/`) && method === "PATCH" && url.searchParams.get("updateMask") === "text") {
      if (google.holdPatchesOf?.test(named)) {
        google.heldPatches++;
        const holding = () => google.holdPatchesOf?.test(named) === true;
        while (holding() && !init.signal?.aborted) await scheduler.wait(5);
        init.signal?.throwIfAborted();
      }
      if (google.throttlePatches || (google.throttledPatches > 0 && google.throttledPatches--)) {
        return transient(429, "RESOURCE_EXHAUSTED");
      }
      const existing = google.messages.get(named);
      if (!existing) return chatError(404, "NOT_FOUND");
      const failure = google.failPatches.shift();
      if (failure?.hold) {
        google.heldPatches++;
        while (failure.hold && !init.signal?.aborted) await scheduler.wait(5);
        init.signal?.throwIfAborted();
      }
      if (failure && !failure.lands) return chatError(failure.status, "UNAVAILABLE");
      const {text} = JSON.parse(init.body as string) as {text: string};
      google.patched.push({bearer, name: named, text});
      const updated = {...existing, text};
      google.messages.set(named, updated);
      return failure ? chatError(failure.status, "UNAVAILABLE") : json(updated);
    }
    if (named.startsWith(`${SPACE}/messages/`) && method === "DELETE") {
      if (google.holdDeletesOf?.test(named)) {
        google.heldDeletes++;
        const holding = () => google.holdDeletesOf?.test(named) === true;
        while (holding() && !init.signal?.aborted) await scheduler.wait(5);
        init.signal?.throwIfAborted();
      }
      if (google.throttleDeletes || (google.throttledDeletes > 0 && google.throttledDeletes--)) {
        return transient(429, "RESOURCE_EXHAUSTED");
      }
      if (!google.messages.delete(named)) return chatError(404, "NOT_FOUND");
      google.deleted.push({bearer, name: named});
      return json({});
    }
    if (method === "GET" && google.holdReadsOf?.test(named)) {
      google.heldReads++;
      const holding = () => google.holdReadsOf?.test(named) === true;
      while (holding() && !init.signal?.aborted) await scheduler.wait(5);
      init.signal?.throwIfAborted();
    }
    if (method === "GET" && google.failReadsOf?.test(named)) return transient(503, "UNAVAILABLE");
    const message = method === "GET" && google.messages.get(named);
    if (message) {
      google.afterMessageRead?.();
      return json(message);
    }
    if (method === "GET" && named.startsWith(`${SPACE}/messages/`)) return chatError(404, "NOT_FOUND");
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

/**
 * Run the space driver's alarm `ms` from now, on a faked clock the runtime will not wake it for.
 * An alarm the driver armed for now (as settling notes inline does) is first left to the runtime,
 * which would otherwise run it on the faked clock alongside this one.
 */
async function later(ms: number): Promise<void> {
  await vi.waitFor(async () => {
    const {entries, alarm} = await driverState();
    // Each of these keeps an alarm armed, so none means the runtime is running it.
    const scheduled = entries.some(([key]) => /^(note|route|seenAt|msg):/.test(key));
    if (scheduled && (alarm === null || alarm <= Date.now())) throw new Error("The driver's own alarm is due.");
  });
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
    state.storage.kv.put("refreshToken", `refresh-${subject}`);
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
  // One status message for the one question, however often Google sent it.
  expect(google.posted).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), messageId: expect.stringMatching(/^client-/),
    replyOption: "REPLY_MESSAGE_OR_FAIL",
    body: {text: THINKING, thread: {name: THREAD}},
  }]);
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
  expect(said(google)).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), messageId: expect.stringMatching(/^client-/),
    replyOption: "REPLY_MESSAGE_OR_FAIL",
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
  expect(said(google)).toHaveLength(1);
  const [list] = said(google);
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
  expect(said(google)).toEqual([]);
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
  expect(google.posted.filter(posted => !posted.body.text.endsWith("\nThinking...")).map(posted => posted.body.text.split("\n")[0]))
    .toEqual(["Which gadget is this for?"]);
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
  expect(google.posted.filter(posted => !posted.body.text.endsWith("\nThinking..."))).toEqual([]);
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
  expect(google.posted.filter(posted => !posted.body.text.endsWith("\nThinking...")).map(posted => posted.body.text.split("\n")[0]))
    .toEqual(["Which gadget is this for?"]);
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
  expect(said(google).map(posted => posted.body.text)).toEqual([NOT_CONNECTED]);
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
  // Ada's gadget no longer answers here, and the question it was not told of has no note.
  await ask(google, {name: `${SPACE}/messages/m2`});
  expect(said(google).map(posted => posted.body.text)).toEqual([NOT_CONNECTED]);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("note:"))).toEqual([]);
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
  expect(said(google)).toEqual([]);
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
  expect(said(google)).toEqual([]);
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
  expect(said(google)).toEqual([]);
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
  expect(said(google)).toHaveLength(1);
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
  expect(said(google)).toEqual([]);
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
  // Nor does the app say a gadget that can't be told the question is thinking about it.
  expect(postedNames(google, THINKING)).toHaveLength(1);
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

  google.posted.length = 0;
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

  google.posted.length = 0;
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

  google.posted.length = 0;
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

  google.posted.length = 0;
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
  const attempts = google.postAttempts;
  google.failNextPost = () => google.members.delete("ada");

  await expect(apply()).rejects.toThrow(OWNER_LEFT);
  expect(google.postAttempts - attempts).toBe(1);
  // Only the question's status message.
  expect(google.posted.map(posted => posted.body.text)).toEqual([THINKING]);
});

it("keeps a post marked as perhaps sent when the check before trying it again fails", async () => {
  const google = mockGoogle();
  const {apply, attempted} = await replyWaiting(google);
  const attempts = google.postAttempts;
  // The attempt's outcome is unknown, and Google then refuses to say whether Ada is still there.
  google.failNextPost = () => { google.appInSpace = false; };

  await expect(apply()).rejects.toThrow();
  expect(google.postAttempts - attempts).toBe(1);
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
  const [reply] = postedNames(google, said(google)[0].body.text);
  google.afterMessageRead = () => google.members.delete("ada");

  await expect(revert()).rejects.toThrow(OWNER_LEFT);
  expect(google.deleted.map(({name}) => name)).not.toContain(reply);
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
  expect(said(google)).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), messageId: expect.stringMatching(/^client-/),
    replyOption: "REPLY_MESSAGE_OR_FAIL",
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

  google.posted.length = 0;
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
  // Nor does its status message go on to say the gadget is still working on it.
  expect(google.patched).toEqual([]);
  expect(google.deleted.map(deleted => deleted.name)).toEqual(postedNames(google, THINKING));
  expect(await noteRows()).toEqual([]);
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

  const {received, firings} = await ada.hooks.readHook();
  expect(received).toEqual([]);
  // Nor does its retry start another firing, finding the grant gone, or leave its status message
  // to say the gadget is still working on it.
  await later(MINUTE + 1_000);
  expect(google.deleted.map(deleted => deleted.name)).toEqual(postedNames(google, THINKING));
  expect(await noteRows()).toEqual([]);
  expect(await ada.hooks.readHook()).toMatchObject({received: [], firings});
});

it("hands its gadget a question on a retry once a reconnect keeping the Chat bot grant replaces its credentials while it is delivered", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const storage = (act: (kv: DurableObjectState["storage"]["kv"]) => unknown) =>
    runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => act(state.storage.kv));
  await ada.hooks.pauseHookObservation("Receive a new Google Chat message");
  await ask(google);
  await ada.hooks.waitForPausedHookObservation();

  // Replaced while the last check before the hand-over asks for the account's grants.
  await storage(kv => kv.put("test:holdGrants", true));
  await ada.hooks.releasePausedHookObservation();
  try {
    await vi.waitFor(async () => expect(await storage(kv => kv.get("test:grantsHeld"))).toBe(true));
    await storage(kv => kv.put("credentialsId", crypto.randomUUID()));
  } finally {
    await storage(kv => kv.delete("test:holdGrants"));
  }
  await deliver();
  expect((await ada.hooks.readHook()).received).toEqual([]);

  await later(MINUTE + 1_000);

  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
  expect(google.deleted).toEqual([]);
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

// ── Status messages ─────────────────────────────────────────────────

const IN_DM: ChatSpaceRaw = {spaceType: "DIRECT_MESSAGE", spaceThreadingState: "UNTHREADED_MESSAGES"};
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** The name the mock gave the app's post with this text, in the order posted. */
const postedNames = (google: {posted: Posted[]}, text: string) => google.posted
  .flatMap((posted, index) => posted.body.text === text ? [`${SPACE}/messages/app-${index + 1}`] : []);

/**
 * The status messages' edits, by message and text, but for WAITING_APPROVAL, which a slow run may
 * see where a reply waits for approval for longer than the 2 s before it is said.
 */
const edits = (google: {patched: {name: string; text: string}[]}) => google.patched
  .filter(patched => patched.text !== WAITING_APPROVAL).map(patched => [patched.name, patched.text]);

/** The space driver's note rows. */
const noteRows = async () => (await driverState()).entries.filter(([key]) => key.startsWith("note:"));

/**
 * Run `act` on a clock an hour ahead of the runtime's, which therefore fires none of the driver's
 * alarms itself: `tick(ms)` moves the clock on by `ms` and runs the driver's alarm.
 */
async function aheadOfRuntime(act: (tick: (ms: number) => Promise<void>) => Promise<void>): Promise<void> {
  vi.setSystemTime(Date.now() + HOUR);
  try {
    await act(async ms => {
      vi.setSystemTime(Date.now() + ms);
      await runDurableObjectAlarm(driver());
    });
  } finally {
    vi.useRealTimers();
  }
}

/** Ada asks her gadget in her direct message with the app. */
async function askInDm(google: {messages: Map<string, ChatMessageRaw>}): Promise<Response> {
  const event = mention({
    user: {name: "users/ada", type: "HUMAN"}, space: IN_DM, message: {sender: {name: "users/ada", type: "HUMAN"}},
  });
  google.messages.set(event.chat.messagePayload.message.name!, event.chat.messagePayload.message);
  return await send(event);
}

/** A reply to `messageName` queued by Ada's gadget on a session of its connection. */
async function queueReply(ada: Awaited<ReturnType<typeof enabled>>, messageName: string): Promise<Submission> {
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "message.reply", [messageName, "hi"]);
  return (await ada.hooks.readQueue(queueId) as {submissions: Submission[]}).submissions.at(-1)!;
}

it.each([
  {kind: "a threaded space", dm: false},
  {kind: "a direct message", dm: true},
])("says publicly at once that a gadget in $kind is thinking, and that it is still working a minute on", async ({dm}) => {
  const google = mockGoogle();
  if (dm) {
    google.space = IN_DM;
    google.appDm = SPACE;
  }
  const ada = await enabled("ada");
  await (dm ? askInDm(google) : ask(google));
  expect(google.posted).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), messageId: expect.stringMatching(/^client-[0-9a-f-]{36}$/),
    replyOption: dm ? null : "REPLY_MESSAGE_OR_FAIL",
    body: {text: THINKING, ...(dm ? {} : {thread: {name: THREAD}})},
  }]);
  await deliver();
  expect((await ada.hooks.readHook()).received).toHaveLength(1);
  const [status] = postedNames(google, THINKING);

  await later(MINUTE - 1_000);
  expect(google.patched).toEqual([]);
  await later(MINUTE + 1_000);
  await later(5 * MINUTE);

  expect(google.patched).toEqual([{bearer: "Bearer app-token", name: status, text: STILL_WORKING}]);
  expect(google.posted).toHaveLength(1);
});

it("tries a status message that failed to post again a minute later, with the same request ID", async () => {
  const google = mockGoogle();
  await enabled("ada");
  google.failPosts = [{status: 403}];
  await ask(google);
  await deliver();
  await later(30_000);
  expect(google.posted).toHaveLength(1);

  await later(MINUTE + 1_000);
  const [refused, retried] = google.posted;
  expect(google.posted).toHaveLength(2);
  expect(retried).toEqual(refused);
  expect(retried.body.text).toBe(THINKING);
});

it("deletes a question's status message once the gadget's reply in its thread is sent", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  const t2 = `${SPACE}/threads/T2`;
  await ask(google);
  await deliver();
  await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: t2}});
  await deliver();
  const [inThread, inT2] = postedNames(google, THINKING);
  expect(google.posted.map(posted => posted.body.thread?.name)).toEqual([THREAD, t2]);

  const [first, second] = (await ada.hooks.readHook()).submissions as Submission[];
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, first.actionId);
  // The other thread's question is still waiting.
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: inThread}]);
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, second.actionId);
  expect(google.deleted.map(deleted => deleted.name)).toEqual([inThread, inT2]);
  expect(await noteRows()).toEqual([]);
});

it.each([
  {kind: "a reply in its thread", dm: false},
  {kind: "a post in its DM", dm: true},
])("says a question waits for approval once its gadget's $kind has waited 2 s, and never once sent by then", async ({dm}) => {
  const google = mockGoogle();
  if (dm) {
    google.space = IN_DM;
    google.appDm = SPACE;
  }
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior(dm ? {post: "hi"} : {reply: "hi"});
  const [asker, space] = dm ? ["ada", IN_DM] : ["bob", undefined];
  await aheadOfRuntime(async tick => {
    // Sent within 2 s: its status message is deleted, never having said the reply waits.
    await ask(google, {}, asker, space);
    await tick(0);
    const [sent] = (await ada.hooks.readHook()).submissions as Submission[];
    await tick(1_900);
    await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, sent.actionId);
    await tick(MINUTE);
    const [first] = postedNames(google, THINKING);
    expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: first}]);
    expect(google.patched).toEqual([]);

    // Still queued 2 s on: the same message says so.
    await ask(google, {name: `${SPACE}/messages/m2`}, asker, space);
    await tick(0);
    await tick(1_900);
    expect(google.patched).toEqual([]);
    await tick(200);
    const [, second] = postedNames(google, THINKING);
    expect(google.patched).toEqual([{bearer: "Bearer app-token", name: second, text: WAITING_APPROVAL}]);
  });
});

it("says a question still being worked on waits for approval 2 s after its reply is queued, and that it was not allowed once denied", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    await tick(MINUTE);
    expect(google.patched.map(patched => patched.text)).toEqual([STILL_WORKING]);

    const reply = await queueReply(ada, `${SPACE}/messages/m1`);
    await tick(1_900);
    expect(google.patched.map(patched => patched.text)).toEqual([STILL_WORKING]);
    await tick(200);
    await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  });

  const [status] = postedNames(google, THINKING);
  expect(google.patched).toEqual([STILL_WORKING, WAITING_APPROVAL, NOT_ALLOWED]
    .map(text => ({bearer: "Bearer app-token", name: status, text})));
  expect(await noteRows()).toEqual([]);
});

it("says nothing of approval while an approved reply is slow to send, and deletes the status message once it is sent", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];

    google.holdPostOf = "*Ping Bot* · Ada Lovelace's gadget\nhi";
    const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
    try {
      await vi.waitFor(() => expect(google.heldPosts).toBe(1));
      await tick(3_000);
      expect(google.patched).toEqual([]);
    } finally {
      google.holdPostOf = undefined;
    }
    await applied;
  });

  const [status] = postedNames(google, THINKING);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect(google.patched).toEqual([]);
  expect(await noteRows()).toEqual([]);
});

it("says the gadget was not allowed to post in place of its status once its reply is denied, or posts that if it had none", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);

  const [first] = (await ada.hooks.readHook()).submissions as Submission[];
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, first.actionId);
  expect(edits(google)).toEqual([[status, NOT_ALLOWED]]);

  // Denied before its status message could be posted: one is posted saying so, once, under the
  // client-assigned ID the status message asked for, so that the two can't both be posted.
  const t2 = `${SPACE}/threads/T2`;
  google.failPosts = [{status: 403}];
  await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: t2}});
  await deliver();
  const [, second] = (await ada.hooks.readHook()).submissions as Submission[];
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, second.actionId);
  await later(MINUTE + 1_000);
  const statusId = google.posted[1].messageId;
  expect(statusId).toMatch(/^client-[0-9a-f-]{36}$/);
  expect(google.posted.slice(2)).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), messageId: statusId,
    replyOption: "REPLY_MESSAGE_OR_FAIL", body: {text: NOT_ALLOWED, thread: {name: t2}},
  }]);
  expect(await noteRows()).toEqual([]);
});

it("says no answer is coming in place of the status message a day after a question no reply came for", async () => {
  const google = mockGoogle();
  await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);

  await later(MINUTE + 1_000);
  await later(24 * HOUR + 1_000);

  expect(google.patched).toEqual([STILL_WORKING, NO_ANSWER]
    .map(text => ({bearer: "Bearer app-token", name: status, text})));
  expect(await noteRows()).toEqual([]);
});

it("posts no second status message for a question sent again after it was answered", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId);

  await ask(google);
  await deliver();
  await later(MINUTE + 1_000);

  expect(google.posted.map(posted => posted.body.text)).toEqual([THINKING, "*Ping Bot* · Ada Lovelace's gadget\nhi"]);
  expect(google.deleted.map(deleted => deleted.name)).toEqual(postedNames(google, THINKING));
  expect((await ada.hooks.readHook()).received).toHaveLength(1);
});

it.each([
  {kind: "switches the app off, and deletes its status message once back", offAs: "", offFor: 0, deletes: true},
  {kind: "switches another app in, and deletes its status message once back", offAs: "999", offFor: 0, deletes: true},
  {kind: "switches the app off for over an hour, and drops it unsaid", offAs: "", offFor: HOUR, deletes: false},
  {kind: "switches another app in for over an hour, and drops it unsaid", offAs: "999", offFor: HOUR, deletes: false},
])("says nothing more of a question while the deployment $kind", async ({offAs, offFor, deletes}) => {
  const google = mockGoogle();
  await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);

  const projectNumber = testEnv.CHAT_APP_PROJECT_NUMBER;
  try {
    testEnv.CHAT_APP_PROJECT_NUMBER = offAs;
    await later(MINUTE + 1_000);
    expect(google.deleted).toEqual([]);
    if (offFor) {
      await later(offFor + 2 * MINUTE);
      // Gone while the app that posted it is still away, so that it no longer wakes the driver.
      expect(await noteRows()).toEqual([]);
    }
    testEnv.CHAT_APP_PROJECT_NUMBER = projectNumber;
    await later(offFor + 4 * MINUTE);
  } finally {
    testEnv.CHAT_APP_PROJECT_NUMBER = projectNumber;
  }

  expect(google.posted.map(posted => posted.body.text)).toEqual([THINKING]);
  expect(google.patched).toEqual([]);
  expect(google.deleted.map(deleted => deleted.name)).toEqual(deletes ? [status] : []);
  expect(await noteRows()).toEqual([]);
});

it("forgets a week later which gadget a thread's questions went to, though nothing else wakes it", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  await ask(google, {argumentText: " echo-two: hi"});
  await deliver();
  // A day on, the question's note and its resends are done with.
  await later(25 * 3_600_000);
  const {entries, alarm} = await driverState();
  expect(entries.filter(([key]) => /^(note|seen)/.test(key))).toEqual([]);
  const route = entries.find(([key]) => key === `route:${THREAD}`)?.[1] as {at: number} | undefined;
  const routedAt = route!.at;
  expect(alarm).toBe(routedAt + 7 * 24 * 3_600_000);

  // Past then, a bare mention in the thread is not routed by it, though it is still stored.
  vi.setSystemTime(routedAt + 7 * 24 * 3_600_000 + 1_000);
  try {
    await ask(google, {name: `${SPACE}/messages/m2`, argumentText: " and then?"});
  } finally {
    vi.useRealTimers();
  }
  expect(google.posted.at(-1)?.body.text.split("\n")[0]).toBe("Which gadget is this for?");

  await later(7 * 24 * 3_600_000 + 1_000);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("route:"))).toEqual([]);
});

it("deletes a status message that was still being posted when the gadget's reply was sent", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  google.holdPostOf = THINKING;
  const asked = ask(google);
  try {
    await vi.waitFor(() => expect(google.heldPosts).toBe(1));
    await deliver();
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
    await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId);
  } finally {
    google.holdPostOf = undefined;
  }
  expect((await asked).status).toBe(200);

  const [status] = postedNames(google, THINKING);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect(await noteRows()).toEqual([]);
});

it("does not post a status message saying it is thinking once its reply was denied while Chat throttled posting it", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  google.holdPostOf = THINKING;
  google.failPosts = [{status: 429}];
  const asked = ask(google);
  try {
    await vi.waitFor(() => expect(google.heldPosts).toBe(1));
    await deliver();
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
    await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  } finally {
    google.holdPostOf = undefined;
  }
  expect((await asked).status).toBe(200);

  await vi.waitFor(async () => expect(await noteRows()).toEqual([]));
  expect(google.posted.map(posted => posted.body.text)).toEqual([THINKING, NOT_ALLOWED]);
  expect(google.patched).toEqual([]);
});

it.each([
  {kind: "its gadget's hook is turned off", leaves: false},
  {kind: "its gadget's owner leaves the conversation", leaves: true},
])("deletes a question's status message once $kind", async ({leaves}) => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  if (leaves) google.members.delete("ada");
  else await ada.hooks.chatDisableHook();

  await later(MINUTE + 1_000);

  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect(google.patched).toEqual([]);
  expect(await noteRows()).toEqual([]);
});

it.each([
  {kind: "it says the gadget is still working", replies: false},
  {kind: "it says a reply waits for approval", replies: true},
])("deletes a question's status message at once when its gadget's hook is turned off once $kind", async ({replies}) => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  if (replies) await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  const shown = [replies ? WAITING_APPROVAL : STILL_WORKING];
  await later(replies ? 3_000 : MINUTE + 1_000);
  expect(google.patched.map(patched => patched.text)).toEqual(shown);

  await ada.hooks.chatDisableHook();
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]));
  await later(25 * HOUR);

  expect(google.patched.map(patched => patched.text)).toEqual(shown);
  expect(await noteRows()).toEqual([]);
});

it.each([
  {kind: "deletes it once its question is answered", answered: true},
  {kind: "says in it that the gadget was not allowed to post once its reply is denied", answered: false},
])("finds a status message Google took though its response was lost, and $kind", async ({answered}) => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  google.failPosts = [{status: 408, lands: true}];
  await ask(google);
  await deliver();
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];

  if (answered) await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId);
  else await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);

  // Known by the name the post asked for, as Google gave no other.
  const status = expect.stringMatching(new RegExp(`^${SPACE}/messages/client-[0-9a-f-]{36}$`));
  expect(google.posted.filter(posted => STATUS.test(posted.body.text)).map(posted => posted.body.text)).toEqual([THINKING]);
  expect({deleted: google.deleted, edited: edits(google)}).toEqual(answered
    ? {deleted: [{bearer: "Bearer app-token", name: status}], edited: []}
    : {deleted: [], edited: [[status, NOT_ALLOWED]]});
  expect(await noteRows()).toEqual([]);
});

it("says nothing of approval when a reply's sending began while a membership check for its status message awaited", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  const replyText = "*Ping Bot* · Ada Lovelace's gadget\nhi";
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];

    // Past the trust in the check the question passed, saying the reply waits needs another.
    google.holdJoined = "ada";
    google.holdPostOf = replyText;
    vi.setSystemTime(Date.now() + 11_000);
    const alarm = runDurableObjectAlarm(driver());
    let applied: Promise<unknown> | undefined;
    try {
      await vi.waitFor(() => expect(google.heldJoined).toBe(1));
      applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
      await vi.waitFor(() => expect(google.heldJoined).toBe(2));
      google.holdJoined = undefined;
      await vi.waitFor(() => expect(google.heldPosts).toBe(1));
      await alarm;
      expect(google.patched).toEqual([]);
    } finally {
      google.holdJoined = undefined;
      google.holdPostOf = undefined;
    }
    await applied;
  });

  const [status] = postedNames(google, THINKING);
  expect(google.patched).toEqual([]);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
});

it.each([
  {kind: "never says it waits for approval when sent next", sentNext: true},
  {kind: "says it waits for approval 2 s after the one before was sent, when not sent next", sentNext: false},
])("holds a question's status while its reply is queued behind another being sent, and $kind", async ({sentNext}) => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  const replyText = "*Ping Bot* · Ada Lovelace's gadget\nhi";
  await aheadOfRuntime(async tick => {
    await ask(google);
    await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
    await tick(0);
    const [first, second] = (await ada.hooks.readHook()).submissions as Submission[];

    // The first reply is slow to send, and the second waits behind it, as the approval queue does.
    google.holdPostOf = replyText;
    const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, first.actionId));
    try {
      await vi.waitFor(() => expect(google.heldPosts).toBe(1));
      await tick(3_000);
      expect(google.patched).toEqual([]);
    } finally {
      google.holdPostOf = undefined;
    }
    await applied;

    await tick(1_900);
    expect(google.patched).toEqual([]);
    if (sentNext) {
      await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, second.actionId);
      await tick(MINUTE);
    } else {
      await tick(200);
    }
  });

  const [firsts, seconds] = postedNames(google, THINKING);
  expect({deleted: google.deleted.map(deleted => deleted.name), patched: google.patched})
    .toEqual(sentNext
      ? {deleted: [firsts, seconds], patched: []}
      : {deleted: [firsts], patched: [{bearer: "Bearer app-token", name: seconds, text: WAITING_APPROVAL}]});
});

/** The connection Ada's gadget's questions here were asked of, as the driver noted them. */
const noteConnection = async () => ((await noteRows())[0][1] as {connectionId: string}).connectionId;

/** Call the space driver as a gatekeeper does, inside it. */
const callDriver = (call: (instance: ChatHookDriver) => Promise<void>) =>
  runInDurableObject(driver(), (instance: unknown) => call(instance as ChatHookDriver));

it("says a question waits for approval once a send whose end was never told has counted as busy for 2 minutes", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    // Another post of the connection's began to be sent, and the call saying it ended was lost.
    const connectionId = await noteConnection();
    await callDriver(instance => instance.applying(connectionId, `${SPACE}/threads/other`, Date.now(), undefined, 999));
    await tick(3_000);
    await tick(MINUTE);
    expect(google.patched).toEqual([]);
    await tick(MINUTE);
  });

  const [status] = postedNames(google, THINKING);
  expect(google.patched).toEqual([{bearer: "Bearer app-token", name: status, text: WAITING_APPROVAL}]);
});

it.each([
  {kind: "sent", failed: false},
  {kind: "failed", failed: true},
])("says a question waits for approval 2 s after a send that a reset forgot but for its note is $kind", async ({failed}) => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await aheadOfRuntime(async tick => {
    await ask(google);
    await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
    await tick(0);
    const [first] = (await ada.hooks.readHook()).submissions as Submission[];
    // The first reply's sending began before the driver was reset: only its question's note says so.
    await runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => {
      const key = `note:${SPACE}/messages/m1`;
      const {pendingActions: _pending, approvalQueuedAt: _queuedAt, ...note} = state.storage.kv.get<Record<string, unknown>>(key)!;
      state.storage.kv.put(key, {...note, applyingActions: [first.actionId], applyingUntil: Date.now() + 2 * MINUTE});
    });
    await tick(3_000);
    expect(google.patched).toEqual([]);

    const connectionId = await noteConnection();
    await callDriver(instance => failed
      ? instance.applyFailed(connectionId, THREAD, Date.now(), `${SPACE}/messages/m1`, first.actionId)
      : instance.answered(connectionId, THREAD, undefined, Date.now(), `${SPACE}/messages/m1`, first.actionId));
    await tick(1_900);
    expect(google.patched).toEqual([]);
    await tick(200);
  });

  const [firsts, seconds] = postedNames(google, THINKING);
  expect(google.patched.map(patched => [patched.name, patched.text]))
    .toEqual([...failed ? [[firsts, WAITING_APPROVAL]] : [], [seconds, WAITING_APPROVAL]]);
});

it.each([
  {kind: "sent on a later try", sent: true},
  {kind: "then denied", sent: false},
])("says a reply waits for approval 2 s after it failed to be sent, and settles it once $kind", async ({sent}) => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
    // Unavailable for every one of the client's tries.
    google.failPosts = [{status: 503}, {status: 503}, {status: 503}];
    await expect(Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId)))
      .rejects.toThrow();

    await tick(1_900);
    expect(google.patched).toEqual([]);
    await tick(200);
    expect(google.patched.map(patched => patched.text)).toEqual([WAITING_APPROVAL]);

    if (sent) await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId);
    else await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  });

  const [status] = postedNames(google, THINKING);
  expect({deleted: google.deleted.map(deleted => deleted.name), edited: google.patched.map(patched => patched.text)})
    .toEqual(sent ? {deleted: [status], edited: [WAITING_APPROVAL]} : {deleted: [], edited: [WAITING_APPROVAL, NOT_ALLOWED]});
  expect(await noteRows()).toEqual([]);
});

it("does not say a reply waits for approval once its owner approved it while Chat throttled saying so", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    const [status] = postedNames(google, THINKING);
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
    google.holdPatchesOf = new RegExp(`^${status}$`);
    google.throttledPatches = 1;
    google.holdPostOf = "*Ping Bot* · Ada Lovelace's gadget\nhi";
    const stepped = tick(2_100);
    let applied: Promise<unknown> = Promise.resolve();
    try {
      await vi.waitFor(() => expect(google.heldPatches).toBe(1));
      // Approved while saying it waits for approval is throttled: its reply is being sent.
      applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
      await vi.waitFor(() => expect(google.heldPosts).toBe(1));
      google.holdPatchesOf = undefined;
      await stepped;
    } finally {
      google.holdPatchesOf = undefined;
      google.holdPostOf = undefined;
    }
    await applied;
  });

  const [status] = postedNames(google, THINKING);
  expect(google.patched).toEqual([]);
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]));
  expect(await noteRows()).toEqual([]);
});

/** Change the note of the first question, as the driver's own writes would have left it. */
const editNote = (edit: Record<string, unknown>) => runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => {
  const key = `note:${SPACE}/messages/m1`;
  state.storage.kv.put(key, {...state.storage.kv.get<Record<string, unknown>>(key)!, ...edit});
});

it("says again how a question stands once its reply outlasts being sent, after saying it waits for approval may have landed", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    const [status] = postedNames(google, THINKING);
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
    // It already said it was still working.
    await editNote({shown: "stillWorking"});
    // Saying it waits for approval fails every try, to be tried again a minute on.
    google.failPatches = [{status: 503}, {status: 503}, {status: 503}];
    await tick(2_100);
    expect(google.patched).toEqual([]);
    // Then it lands, but its answer is lost; it is approved before the retry.
    google.holdPatchesOf = new RegExp(`^${status}$`);
    google.failPatches = [{status: 503, lands: true}];
    google.holdPostOf = "*Ping Bot* · Ada Lovelace's gadget\nhi";
    const stepped = tick(MINUTE + 1_000);
    let applied: Promise<unknown> = Promise.resolve();
    try {
      await vi.waitFor(() => expect(google.heldPatches).toBe(1));
      applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
      await vi.waitFor(() => expect(google.heldPosts).toBe(1));
      google.holdPatchesOf = undefined;
      await stepped;
      expect(google.patched.map(patched => patched.text)).toEqual([WAITING_APPROVAL]);
      // Nothing is said while the reply is being sent, though a failed write would be retried by now.
      await editNote({retryAt: Date.now()});
      await tick(30_000);
      expect(google.patched.map(patched => patched.text)).toEqual([WAITING_APPROVAL]);
      // The reply's send is not said to end within its lease.
      await tick(2 * MINUTE);
      expect(google.patched.map(patched => patched.text)).toEqual([WAITING_APPROVAL, STILL_WORKING]);
    } finally {
      google.holdPatchesOf = undefined;
      google.holdPostOf = undefined;
    }
    await applied;
  });

  const [status] = postedNames(google, THINKING);
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]));
  expect(await noteRows()).toEqual([]);
});

it("says again how a question stands once its reply outlasts being sent, after the last try of saying it waits for approval may have landed", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
    await editNote({shown: "stillWorking"});
    // Every try fails, the last landing all the same; it is approved while that is answered.
    const last = {status: 503, lands: true, hold: true};
    google.failPatches = [{status: 503}, {status: 503}, last];
    google.holdPostOf = "*Ping Bot* · Ada Lovelace's gadget\nhi";
    const stepped = tick(2_100);
    let applied: Promise<unknown> = Promise.resolve();
    try {
      // Reached after two backoffs, of up to 1.5 s together.
      await vi.waitFor(() => expect(google.heldPatches).toBe(1), {timeout: 5_000});
      applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
      await vi.waitFor(() => expect(google.heldPosts).toBe(1));
      last.hold = false;
      await stepped;
      expect(google.patched.map(patched => patched.text)).toEqual([WAITING_APPROVAL]);
      await tick(30_000);
      expect(google.patched.map(patched => patched.text)).toEqual([WAITING_APPROVAL]);
      // The reply's send is not said to end within its lease.
      await tick(2 * MINUTE);
      expect(google.patched.map(patched => patched.text)).toEqual([WAITING_APPROVAL, STILL_WORKING]);
    } finally {
      last.hold = false;
      google.holdPostOf = undefined;
    }
    await applied;
  });
});

it("says a question waits for approval 2 s after its reply is queued, though saying it was still working failed meanwhile", async () => {
  const google = mockGoogle();
  await enabled("ada");
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    const [status] = postedNames(google, THINKING);
    const failing = {status: 400, hold: true};
    google.failPatches = [failing];
    const stepped = tick(MINUTE + 1_000);
    try {
      await vi.waitFor(() => expect(google.heldPatches).toBe(1));
      // A reply is queued for approval while saying it is still working is answered.
      const connectionId = await noteConnection();
      await callDriver(instance => instance.queued(connectionId, THREAD, Date.now(), `${SPACE}/messages/m1`, 999));
    } finally {
      failing.hold = false;
    }
    await stepped;
    expect(google.patched).toEqual([]);
    await tick(2_100);
    expect(google.patched).toEqual([{bearer: "Bearer app-token", name: status, text: WAITING_APPROVAL}]);
  });
});

it("keeps a question's status message while another reply to it waits, once one is denied, and deletes it once that is sent", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  const [first] = (await ada.hooks.readHook()).submissions as Submission[];
  const second = await queueReply(ada, `${SPACE}/messages/m1`);

  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, second.actionId);
  expect(edits(google)).toEqual([]);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m1`, expect.not.objectContaining({outcome: expect.anything()})]]);

  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, first.actionId);
  await later(MINUTE + 1_000);
  expect(edits(google)).toEqual([]);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect(await noteRows()).toEqual([]);
});

it("waits 2 s from when a reply entered the approval queue before saying so, however long naming its DM took", async () => {
  const google = mockGoogle();
  google.space = IN_DM;
  google.appDm = SPACE;
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({post: "hi"});
  await aheadOfRuntime(async tick => {
    await askInDm(google);
    // Naming the DM for the approval queue lists its members, which takes Google 3 s.
    google.beforeListMembers = () => vi.setSystemTime(Date.now() + 3_000);
    try {
      await tick(0);
    } finally {
      google.beforeListMembers = undefined;
    }
    expect((await ada.hooks.readHook()).submissions).toHaveLength(1);
    await tick(0);
    await tick(1_900);
    expect(google.patched).toEqual([]);
    await tick(200);
    expect(google.patched.map(patched => patched.text)).toEqual([WAITING_APPROVAL]);
  });
});

/**
 * Ada's gadget replies to Bob's question in the thread, or, with `dm`, posts in answer to her own
 * in her DM with the app, whose status message then says the reply waits for approval.
 */
async function noted(google: ReturnType<typeof mockGoogle>, dm = false) {
  if (dm) {
    google.space = IN_DM;
    google.appDm = SPACE;
  }
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior(dm ? {post: "hi"} : {reply: "hi"});
  await (dm ? askInDm(google) : ask(google));
  await deliver();
  const [note] = postedNames(google, THINKING);
  await later(3_000);
  expect(google.patched).toEqual([{bearer: "Bearer app-token", name: note, text: WAITING_APPROVAL}]);
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
  return {ada, note, reply};
}

/** `noted()`, its reply's send failing so that it may or may not have reached Google. */
async function attempted(google: ReturnType<typeof mockGoogle>, lands: boolean) {
  const noting = await noted(google);
  const {ada, reply} = noting;
  google.failPosts = [{status: 408, lands}];
  await expect(Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId)))
    .rejects.toThrow();
  return noting;
}

it("deletes a status message once a reply is sent though Chat throttled the first delete, trying again a minute on", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);

  google.throttleDeletes = true;
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId);
  expect(google.deleted).toEqual([]);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m1`, expect.objectContaining({outcome: "answered", posted: note})]]);

  google.throttleDeletes = false;
  await later(MINUTE + 1_000);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]);
  expect(await noteRows()).toEqual([]);
});

it("says the gadget was not allowed to post once a reply is denied though Chat throttled the first update", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);

  google.throttlePatches = true;
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  expect(edits(google)).toEqual([]);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m1`, expect.objectContaining({outcome: "declined", posted: note})]]);

  google.throttlePatches = false;
  await later(MINUTE + 1_000);
  expect(edits(google)).toEqual([[note, NOT_ALLOWED]]);
  expect(await noteRows()).toEqual([]);
});

it("gives up posting a status message that Chat holds too long, answering Google and delivering the question", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");

  google.holdPostOf = THINKING;
  vi.useFakeTimers({toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now() + MINUTE});
  try {
    const asked = ask(google);
    await vi.waitFor(() => expect(google.heldPosts).toBe(1));
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await asked).status).toBe(200);
    await runDurableObjectAlarm(driver());

    expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
    expect(google.posted).toEqual([]);
    expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m1`, expect.objectContaining({retryAt: expect.any(Number)})]]);
  } finally {
    google.holdPostOf = undefined;
    vi.useRealTimers();
  }
});

it("keeps the note of a question asked in the thread after the reply was posted, before it was confirmed", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
  const [first] = postedNames(google, THINKING);

  // The reply is posted, after the question's status message, and is read back only once a
  // follow-up has been asked.
  google.holdReadsOf = new RegExp(`^${SPACE}/messages/app-2$`);
  const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
  await vi.waitFor(() => expect(google.heldReads).toBe(1));
  await ask(google, {name: `${SPACE}/messages/m2`, createTime: new Date(Date.now() + 1_000).toISOString()});
  await deliver();
  google.holdReadsOf = undefined;
  await applied;

  expect(google.deleted.map(deleted => deleted.name)).toEqual([first]);
  expect((await noteRows()).map(([key]) => key)).toEqual([`note:${SPACE}/messages/m2`]);
});

it.each([
  {kind: "it reached Google", lands: true, unreadable: false},
  {kind: "it never reached Google", lands: false, unreadable: false},
  {kind: "Google cannot say whether it did", lands: false, unreadable: true},
])("settles the note of a reply denied after an attempt that failed, by whether $kind", async ({lands, unreadable}) => {
  const google = mockGoogle();
  const {ada, note, reply} = await attempted(google, lands);
  if (unreadable) google.failReadsOf = /\/messages\/client-/;

  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);

  expect({deleted: google.deleted.map(deleted => deleted.name), edited: edits(google).map(([, text]) => text)})
    .toEqual(lands ? {deleted: [note], edited: []} : {deleted: [], edited: unreadable ? [] : [NOT_ALLOWED]});
  expect(google.posted.filter(posted => posted.body.text === NOT_ALLOWED)).toEqual([]);
  expect((await noteRows()).map(([, row]) => row)).toEqual(unreadable
    ? [expect.objectContaining({outcome: "uncertain", posted: note})] : []);
});

it("deletes the status message of a question whose denied reply is still being looked for once its hook is turned off", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await attempted(google, false);
  google.failReadsOf = /\/messages\/client-/;
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m1`, expect.objectContaining({outcome: "uncertain"})]]);

  await ada.hooks.chatDisableHook();
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]));
  // Google could say now that the reply was never sent, which nothing is left to ask.
  google.failReadsOf = undefined;
  await later(2 * MINUTE);

  expect(edits(google)).toEqual([]);
  expect(await noteRows()).toEqual([]);
});

it("says a day on that no answer is coming though Chat throttled the first update", async () => {
  const google = mockGoogle();
  const {note} = await noted(google);

  google.throttlePatches = true;
  await later(24 * HOUR + 2 * MINUTE);
  expect(edits(google)).toEqual([]);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m1`, expect.objectContaining({outcome: "expired", posted: note})]]);

  google.throttlePatches = false;
  await later(24 * HOUR + 4 * MINUTE);
  expect(edits(google)).toEqual([[note, NO_ANSWER]]);
  expect(await noteRows()).toEqual([]);
});

it("arms the alarm before deleting a status message inline, and runs it meanwhile, waking for that note only to recover it", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);
  await ada.hooks.setHookBehavior({reply: undefined});
  await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
  await deliver();
  const [, other] = postedNames(google, THINKING);

  google.holdDeletesOf = new RegExp(`^${note}$`);
  // Ahead of the runtime's clock, so that it fires no alarm of its own meanwhile, but before the
  // other question's status message is due to change, which the alarm was armed for.
  vi.setSystemTime(Date.now() + 30_000);
  try {
    const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
    await vi.waitFor(() => expect(google.heldDeletes).toBe(1));
    expect((await driverState()).alarm).toBeLessThanOrEqual(Date.now());

    // The other question's status message changes while the delete awaits, and the alarm is left
    // for a bounded wake that would recover the one being deleted, were the driver reset meanwhile.
    vi.setSystemTime(Date.now() + MINUTE);
    await runDurableObjectAlarm(driver());
    expect(google.patched.at(-1)).toEqual({bearer: "Bearer app-token", name: other, text: STILL_WORKING});
    const {alarm} = await driverState();
    expect(alarm).toBeGreaterThan(Date.now());
    expect(alarm).toBeLessThanOrEqual(Date.now() + 5_000);

    google.holdDeletesOf = undefined;
    await applied;
  } finally {
    google.holdDeletesOf = undefined;
    vi.useRealTimers();
  }
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]);
  expect((await noteRows()).map(([key]) => key)).toEqual([`note:${SPACE}/messages/m2`]);
});

it("deletes a status message once a later reply to its question is sent, though a denial was still being told there", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);
  google.throttlePatches = true;
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  const second = await queueReply(ada, `${SPACE}/messages/m1`);
  google.throttlePatches = false;

  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, second.actionId);
  await later(2 * MINUTE);

  expect(edits(google)).toEqual([]);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]);
  expect(await noteRows()).toEqual([]);
});

it("denies a reply without waiting long for Google to say whether it was sent, settling it later", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await attempted(google, true);

  google.holdReadsOf = /\/messages\/client-/;
  vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout"]});
  try {
    const rejected = Promise.resolve(ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId));
    await vi.waitFor(() => expect(google.heldReads).toBe(1));
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
  } finally {
    google.holdReadsOf = undefined;
    vi.useRealTimers();
  }
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m1`, expect.objectContaining({outcome: "uncertain"})]]);

  await later(2 * MINUTE);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]);
  expect(await noteRows()).toEqual([]);
});

it("keeps the note of a question asked while a denied reply's send was being looked for", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await attempted(google, false);

  google.holdReadsOf = /\/messages\/client-/;
  const rejected = Promise.resolve(ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId));
  await vi.waitFor(() => expect(google.heldReads).toBe(1));
  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();
  google.holdReadsOf = undefined;
  await rejected;

  expect(edits(google)).toEqual([[note, NOT_ALLOWED]]);
  expect(postedNames(google, THINKING)).toHaveLength(2);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m2`, expect.not.objectContaining({outcome: expect.anything()})]]);
});

it("keeps the note of a question asked after a denied reply that an earlier attempt sent", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [first] = postedNames(google, THINKING);
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
  google.failPosts = [{status: 408, lands: true}];
  await expect(Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId)))
    .rejects.toThrow();
  // Asked in the thread after the reply reached it, before its owner denied the failed send.
  await ask(google, {name: `${SPACE}/messages/m2`, createTime: new Date(Date.now() + 1_000).toISOString()});
  await deliver();
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);

  expect(google.deleted.map(deleted => deleted.name)).toEqual([first]);
  expect(edits(google)).toEqual([]);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m2`, expect.not.objectContaining({outcome: expect.anything()})]]);
});

it.each([
  {kind: "gives up looking", recovers: false},
  {kind: "finds it", recovers: true},
])("says nothing more of a denied reply Google can't find or deny the send of, deleting its status message once it $kind", async ({recovers}) => {
  const google = mockGoogle();
  const {ada, note, reply} = await attempted(google, true);
  google.failReadsOf = /\/messages\/client-/;
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  if (recovers) google.failReadsOf = undefined;

  await later(2 * MINUTE);
  await later(2 * HOUR);
  await later(25 * HOUR);

  expect(edits(google)).toEqual([]);
  expect(google.posted.filter(posted => posted.body.text === NOT_ALLOWED)).toEqual([]);
  // Either way its status message is deleted, not left saying that the question waits.
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]);
  expect(await noteRows()).toEqual([]);
});

/**
 * Bob asks two questions in the thread, the second once Ada's gadget had queued its reply to the
 * first, which it then replies to as well.
 */
async function twoQuestions(google: ReturnType<typeof mockGoogle>) {
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  vi.setSystemTime(Date.now() - 1_000);
  try {
    await ask(google);
    await deliver();
  } finally {
    vi.useRealTimers();
  }
  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();
  const [first, second] = (await ada.hooks.readHook()).submissions as Submission[];
  return {ada, first, second};
}

it.each([
  {kind: "sent", sent: true},
  {kind: "denied", sent: false},
])("leaves a question asked after a reply was queued waiting, when that reply is $kind", async ({sent}) => {
  const google = mockGoogle();
  const {ada, first} = await twoQuestions(google);
  const [firsts] = postedNames(google, THINKING);

  if (sent) await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, first.actionId);
  else await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, first.actionId);
  expect(google.deleted.map(deleted => deleted.name)).toEqual(sent ? [firsts] : []);
  expect(edits(google)).toEqual(sent ? [] : [[firsts, NOT_ALLOWED]]);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m2`, expect.not.objectContaining({outcome: expect.anything()})]]);
});

it("leaves a question in a thread waiting when the gadget posts outside it", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({post: "hello all"});
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  const [post] = (await ada.hooks.readHook()).submissions as Submission[];

  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, post.actionId);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m1`, expect.not.objectContaining({outcome: expect.anything()})]]);

  await later(MINUTE + 1_000);
  expect(google.patched).toEqual([{bearer: "Bearer app-token", name: status, text: STILL_WORKING}]);
});

/** The space driver's `route:` and `routeAt:` rows. */
const routeRows = async () => (await driverState()).entries.filter(([key]) => key.startsWith("route"));

it("indexes a thread's route once by when it last moved, and forgets both a week on", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  vi.setSystemTime(Date.now() - 1_000);
  try {
    await ask(google, {argumentText: " echo-two: hi"});
    await deliver();
  } finally {
    vi.useRealTimers();
  }
  await ask(google, {name: `${SPACE}/messages/m2`, argumentText: " ping-bot: and you?"});
  await deliver();

  const rows = await routeRows();
  const {at} = rows.find(([key]) => key === `route:${THREAD}`)![1] as {at: number};
  // Listed in key order.
  expect(rows.map(([key]) => key))
    .toEqual([`route:${THREAD}`, `routeAt:${String(at).padStart(15, "0")}:${THREAD}`]);

  await later(25 * HOUR);
  await later(7 * 24 * HOUR);
  expect(await routeRows()).toEqual([]);
});

it("routes a thread by a question Google wrote before the one that last routed it, once that route is a week old", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  const written = Date.now();
  await ask(google, {argumentText: " echo-two: hi", createTime: new Date(written).toISOString()});
  await deliver();
  const before = (await routeRows()).find(([key]) => key === `route:${THREAD}`)?.[1] as {connectionId: string; at: number};

  vi.setSystemTime(before.at + 7 * 24 * HOUR + 1_000);
  try {
    await ask(google, {
      name: `${SPACE}/messages/m2`, argumentText: " ping-bot: hi", createTime: new Date(written - 1_000).toISOString(),
    });
  } finally {
    vi.useRealTimers();
  }
  const rows = await routeRows();
  const after = rows.find(([key]) => key === `route:${THREAD}`)?.[1] as {connectionId: string; at: number};
  expect(after.connectionId).not.toBe(before.connectionId);
  expect(rows.map(([key]) => key))
    .toEqual([`route:${THREAD}`, `routeAt:${String(after.at).padStart(15, "0")}:${THREAD}`]);
});

/**
 * Bob asks Ada's gadget a question in the thread, and Carol another there, before the gadget acts;
 * answering with what it then queues on a session of its connection.
 */
async function askedTwice(google: ReturnType<typeof mockGoogle>) {
  const ada = await enabled("ada");
  await ask(google);
  const carolsQuestion = mention({
    user: {name: "users/carol", displayName: "Carol", type: "HUMAN"},
    message: {name: `${SPACE}/messages/m2`, sender: {name: "users/carol", type: "HUMAN"}},
  });
  google.messages.set(carolsQuestion.chat.messagePayload.message.name!, carolsQuestion.chat.messagePayload.message);
  await send(carolsQuestion);
  await deliver();
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  const queue = async (operation: "message.reply" | "thread.post", target: string) => {
    await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, operation, [target, "hi"]);
    return (await ada.hooks.readQueue(queueId) as {submissions: Submission[]}).submissions.at(-1)!;
  };
  const [bobs, carols] = postedNames(google, THINKING);
  return {ada, queue, statuses: {bobs, carols}};
}

it.each([
  {kind: "sent", sent: true},
  {kind: "denied", sent: false},
])("settles only the question a reply to it answers, when that reply is $kind", async ({sent}) => {
  const google = mockGoogle();
  const {ada, queue, statuses} = await askedTwice(google);
  const reply = await queue("message.reply", `${SPACE}/messages/m1`);

  if (sent) await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId);
  else await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  const denied = sent ? [] : [[statuses.bobs, NOT_ALLOWED]];
  expect(edits(google)).toEqual(denied);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m2`, expect.not.objectContaining({outcome: expect.anything()})]]);

  await later(MINUTE + 1_000);
  expect(edits(google)).toEqual([...denied, [statuses.carols, STILL_WORKING]]);
});

it("settles no other question when a second reply to an answered one is denied", async () => {
  const google = mockGoogle();
  const {ada, queue} = await askedTwice(google);
  const first = await queue("message.reply", `${SPACE}/messages/m1`);
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, first.actionId);
  const second = await queue("message.reply", `${SPACE}/messages/m1`);

  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, second.actionId);
  expect(edits(google)).toEqual([]);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m2`, expect.not.objectContaining({outcome: expect.anything()})]]);
});

it("settles every question asked in a thread before a post there that replies to none", async () => {
  const google = mockGoogle();
  const {ada, queue, statuses} = await askedTwice(google);
  const post = await queue("thread.post", THREAD);

  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, post.actionId);
  expect(await noteRows()).toEqual([]);
  expect(google.deleted.map(deleted => deleted.name)).toEqual([statuses.bobs, statuses.carols]);
});

/**
 * Make the space driver's sweeps wait for abortSweep() rather than their budget, and its owner
 * checks for abortOwnerProbe() rather than their deadline; or with undefined, restore them.
 */
const tuneDriver = (knobs: {manualSweepAbort?: true; manualProbeAbort?: true}) =>
  runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => {
    for (const [knob, value] of Object.entries(knobs)) {
      if (value === undefined) state.storage.kv.delete(`test:${knob}`);
      else state.storage.kv.put(`test:${knob}`, value);
    }
  });

/** The space driver's test controls (see the test ChatHookDriver). */
type TestDriver = {
  appMessagesIngesting: number; abortSweep(): void; sweepWaiting(): boolean; abortOwnerProbe(): void;
};
const testDriver = <T>(act: (instance: TestDriver) => T) =>
  runInDurableObject(driver(), (instance: unknown) => act(instance as TestDriver));

/** How many of the Chat app's messages the space driver is handling. */
const ingesting = () => testDriver(instance => instance.appMessagesIngesting);

it("answers a question that joined a note's owner check, though the note's sweep gave up waiting on it", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();

  // Its status message is due to say it is still being worked on, and the owner check its
  // question passed has lapsed.
  await tuneDriver({manualSweepAbort: true});
  google.holdJoined = "ada";
  google.membershipChecks = 0;
  vi.setSystemTime(Date.now() + MINUTE + 1_000);
  let asked: Promise<Response>;
  try {
    const alarm = runDurableObjectAlarm(driver());
    await vi.waitFor(() => expect(google.heldJoined).toBe(1));
    asked = ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
    await vi.waitFor(async () => expect(await ingesting()).toBe(1));
    // Both the sweep and the question wait on the one held check.
    expect({sweeping: await testDriver(instance => instance.sweepWaiting()), held: google.heldJoined,
      checks: google.membershipChecks}).toEqual({sweeping: true, held: 1, checks: 1});

    await testDriver(instance => instance.abortSweep());
    await alarm;
    // The sweep gave up, leaving the question waiting on the check, which is still held.
    expect(google.patched).toEqual([]);
    expect(await noteRows()).toContainEqual([`note:${SPACE}/messages/m1`, expect.objectContaining({retryAt: expect.any(Number)})]);
    expect({held: google.heldJoined, checks: google.membershipChecks, ingesting: await ingesting()})
      .toEqual({held: 1, checks: 1, ingesting: 1});
  } finally {
    google.holdJoined = undefined;
    vi.useRealTimers();
    await tuneDriver({manualSweepAbort: undefined});
  }

  expect((await asked).status).toBe(200);
  expect(google.membershipChecks).toBe(1);
  await later(MINUTE + 1_000);
  expect((await ada.hooks.readHook()).received.map(info => info.id))
    .toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m2`]);
});

it("gives up on an owner check Google stalls on, so that a later question checks again", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();

  // The note's owner check stalls, past the sweep's budget and its own deadline.
  await tuneDriver({manualSweepAbort: true, manualProbeAbort: true});
  google.stallJoinedOnce = "ada";
  google.membershipChecks = 0;
  vi.setSystemTime(Date.now() + MINUTE + 1_000);
  try {
    const alarm = runDurableObjectAlarm(driver());
    await vi.waitFor(() => expect(google.stalledJoined).toBe(1));
    await testDriver(instance => instance.abortSweep());
    await alarm;
    expect(await noteRows()).toContainEqual([`note:${SPACE}/messages/m1`, expect.objectContaining({retryAt: expect.any(Number)})]);
    expect({stalled: google.stalledJoined, aborted: google.stallAborted}).toEqual({stalled: 1, aborted: false});

    await testDriver(instance => instance.abortOwnerProbe());
    await vi.waitFor(() => expect(google.stallAborted).toBe(true));
    await tuneDriver({manualProbeAbort: undefined});

    // Still stalled, the first check no longer holds a question asked now.
    const asked = ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
    const status = await Promise.race([asked.then(response => response.status), scheduler.wait(2_000).then(() => "hung")]);
    expect(status).toBe(200);
    expect(google.membershipChecks).toBe(2);
  } finally {
    google.stallJoinedOnce = undefined;
    vi.useRealTimers();
    await tuneDriver({manualSweepAbort: undefined, manualProbeAbort: undefined});
  }

  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toHaveLength(1);
  await later(MINUTE + 1_000);
  expect((await ada.hooks.readHook()).received.map(info => info.id))
    .toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m2`]);
});

it("cancels the app's token exchange of an owner check that timed out, so that a later question mints again", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();

  // The app's token, minted now, has expired hours on, and its next exchange stalls past the
  // check's deadline.
  await chatAppTokens(testEnv)({forceRefresh: true});
  await tuneDriver({manualProbeAbort: true});
  google.stallTokenOnce = true;
  google.membershipChecks = 0;
  vi.setSystemTime(Date.now() + 2 * HOUR);
  try {
    const alarm = runDurableObjectAlarm(driver());
    await vi.waitFor(() => expect(google.heldToken).toBe(1));
    await testDriver(instance => instance.abortOwnerProbe());
    await vi.waitFor(() => expect(google.tokenAborted).toBe(true));
    await alarm;
    expect(google.membershipChecks).toBe(0);
    await tuneDriver({manualProbeAbort: undefined});

    // Still stalled, the first exchange no longer holds a question asked now.
    const asked = ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
    const status = await Promise.race([asked.then(response => response.status), scheduler.wait(2_000).then(() => "hung")]);
    expect(status).toBe(200);
    expect(google.membershipChecks).toBe(1);
  } finally {
    google.stallTokenOnce = false;
    vi.useRealTimers();
    await tuneDriver({manualProbeAbort: undefined});
  }

  await later(2 * HOUR + MINUTE);
  expect((await ada.hooks.readHook()).received.map(info => info.id))
    .toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m2`]);
});

it.each([
  {kind: "the app is not found back there", found: false},
  {kind: "Google says its owner is not there", found: true},
])("changes no status message in a DM the app was removed from, when $kind, keeping its gadget's hook there", async ({found}) => {
  const google = mockGoogle();
  google.space = IN_DM;
  google.appDm = SPACE;
  await enabled("ada");
  // The first question finds the app in the DM; the second is delivered unchecked.
  await ask(google, {}, "ada", IN_DM);
  await deliver();
  await ask(google, {name: `${SPACE}/messages/m2`}, "ada", IN_DM);
  await deliver();

  expect((await send({chat: {removedFromSpacePayload: {space: {name: SPACE, ...IN_DM}}}})).status).toBe(200);
  if (found) google.members.delete("ada");
  else google.appInSpace = false;
  google.membershipChecks = 0;
  await later(MINUTE + 1_000);

  // Checked, rather than written unchecked: refused, the notes are tried again; denied, their
  // status messages are deleted.
  expect(google.membershipChecks).toBeGreaterThan(0);
  expect(google.patched).toEqual([]);
  expect(google.deleted.map(deleted => deleted.name)).toEqual(found ? postedNames(google, THINKING) : []);
  expect((await noteRows()).map(([, row]) => row)).toEqual(found ? [] : [
    expect.objectContaining({retryAt: expect.any(Number)}), expect.objectContaining({retryAt: expect.any(Number)}),
  ]);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toHaveLength(1);
});

it.each([
  {kind: "sent", outcome: "sent"},
  {kind: "denied", outcome: "denied"},
  {kind: "withdrawn after a failed send", outcome: "withdrawn"},
])("settles no other question when a reply to one no longer noted is $kind", async ({outcome}) => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  // Carol asks in the thread before the gadget replies to Bob.
  await ask(google, {name: `${SPACE}/messages/m2`}, "carol");
  await deliver();
  const reply = await queueReply(ada, `${SPACE}/messages/m1`);
  // Bob's question is forgotten, as it is a day after he asked, before its reply is approved or denied.
  await runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete(`note:${SPACE}/messages/m1`);
    state.storage.kv.delete(`seen:${SPACE}/messages/m1`);
  });

  if (outcome === "sent") {
    await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId);
  } else {
    if (outcome === "withdrawn") {
      google.failPosts = [{status: 408, lands: false}];
      await expect(Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId)))
        .rejects.toThrow();
    }
    await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  }

  expect(google.deleted).toEqual([]);
  expect(edits(google)).toEqual([]);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m2`, expect.not.objectContaining({outcome: expect.anything()})]]);
});

it("lets a question's status move on 2 minutes after a send of its reply began whose end was never told", async () => {
  const google = mockGoogle();
  await enabled("ada");
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    // Its reply began to be sent, and the facet sending it was reset before saying how that ended.
    const connectionId = await noteConnection();
    await callDriver(instance => instance.applying(connectionId, THREAD, Date.now(), `${SPACE}/messages/m1`, 999));
    await tick(MINUTE + 1_000);
    expect(google.patched).toEqual([]);
    await tick(MINUTE);
  });

  const [status] = postedNames(google, THINKING);
  expect(google.patched).toEqual([{bearer: "Bearer app-token", name: status, text: STILL_WORKING}]);
  expect((await noteRows()).map(([, row]) => row))
    .toEqual([expect.not.objectContaining({applyingActions: expect.anything()})]);
});

it("says no answer is coming for a question once its gadget's hook failed to take it too often", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({failures: 100});
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    // Tried eight times in all, at most an hour apart.
    for (let attempt = 2; attempt <= 8; attempt++) await tick(HOUR);
  });

  const [status] = postedNames(google, THINKING);
  expect(edits(google)).toEqual([[status, STILL_WORKING], [status, NO_ANSWER]]);
  expect(await noteRows()).toEqual([]);
});

it.each([
  {kind: "a day on", denied: false},
  {kind: "once its reply is denied", denied: true},
])("deletes, rather than closes, the status of a question closed $kind after its gadget's owner left", async ({denied}) => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    const reply = denied ? await queueReply(ada, `${SPACE}/messages/m1`) : undefined;
    await tick(MINUTE + 1_000);
    google.members.delete("ada");
    // Past the last answer that she was in the conversation.
    await tick(11_000);
    if (reply) await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
    else await tick(24 * HOUR);
  });

  const [status] = postedNames(google, THINKING);
  expect(google.patched.map(patched => patched.text)).toEqual([denied ? WAITING_APPROVAL : STILL_WORKING]);
  expect(google.posted).toHaveLength(1);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect(await noteRows()).toEqual([]);
});

it("deletes a status message at once once a reply is sent though Chat throttled the first delete", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);

  google.throttledDeletes = 1;
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]);
  expect(await noteRows()).toEqual([]);
});

it("does not wait on a reply whose queueing is told only after its denial", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  const first = await queueReply(ada, `${SPACE}/messages/m1`);
  const connectionId = await noteConnection();
  await callDriver(async instance => {
    await instance.declined(connectionId, THREAD, Date.now(), `${SPACE}/messages/m1`, 999);
    await instance.queued(connectionId, THREAD, Date.now(), `${SPACE}/messages/m1`, 999);
  });
  expect((await noteRows()).map(([, row]) => (row as {pendingActions?: number[]}).pendingActions))
    .toEqual([[first.actionId]]);

  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, first.actionId);
  const [status] = postedNames(google, THINKING);
  expect(edits(google)).toEqual([[status, NOT_ALLOWED]]);
  expect(await noteRows()).toEqual([]);
});

it("settles no question when a reply to the gadget's own pending reply is denied", async () => {
  const google = mockGoogle();
  const {ada, queue} = await askedTwice(google);
  const first = await queue("message.reply", `${SPACE}/messages/m1`);
  const followUp = await queue("message.reply", `pending:send:${first.actionId}`);

  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, followUp.actionId);

  expect(edits(google)).toEqual([]);
  expect((await noteRows()).map(([key, row]) => [key, (row as {outcome?: string}).outcome]))
    .toEqual([[`note:${SPACE}/messages/m1`, undefined], [`note:${SPACE}/messages/m2`, undefined]]);
});

it("deletes a notice that a reply was not allowed, whose post's answer was lost, once a later reply to its question is sent", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  google.failPosts = [{status: 403}];
  await ask(google);
  await deliver();
  // As for a question denied before its status message's first post began.
  await runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => {
    const key = `note:${SPACE}/messages/m1`;
    const {creating: _creating, ...note} = state.storage.kv.get<Record<string, unknown>>(key)!;
    state.storage.kv.put(key, note);
  });
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
  google.failPosts = [{status: 408, lands: true}];
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  const notice = google.posted.at(-1)!;
  expect(notice.body.text).toBe(NOT_ALLOWED);

  const second = await queueReply(ada, `${SPACE}/messages/m1`);
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, second.actionId);

  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: `${SPACE}/messages/${notice.messageId}`}]);
  expect(await noteRows()).toEqual([]);
});

it("says a reply waits for approval once its send fails after counting as being sent for 2 minutes", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
    google.holdPostOf = "*Ping Bot* · Ada Lovelace's gadget\nhi";
    const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
    try {
      await vi.waitFor(() => expect(google.heldPosts).toBe(1));
      // Google holds the send past the time it counts as being sent, then refuses every try.
      await tick(2 * MINUTE + 1_000);
      google.failPosts = [{status: 503}, {status: 503}, {status: 503}];
    } finally {
      google.holdPostOf = undefined;
    }
    await expect(applied).rejects.toThrow();
    await tick(1_900);
    expect(google.patched.map(patched => patched.text)).toEqual([STILL_WORKING]);
    await tick(200);
  });

  expect(google.patched.map(patched => patched.text)).toEqual([STILL_WORKING, WAITING_APPROVAL]);
});

it("lets a reply being sent when its question turns a day old answer it, rather than saying no answer is coming", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
    // Asked almost a day ago.
    await runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => {
      const key = `note:${SPACE}/messages/m1`;
      state.storage.kv.put(key, {...state.storage.kv.get<Record<string, unknown>>(key)!, askedAt: Date.now() - 24 * HOUR + 30_000});
    });
    google.holdPostOf = "*Ping Bot* · Ada Lovelace's gadget\nhi";
    const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
    try {
      await vi.waitFor(() => expect(google.heldPosts).toBe(1));
      await tick(MINUTE);
      expect(edits(google)).toEqual([]);
    } finally {
      google.holdPostOf = undefined;
    }
    await applied;
  });

  const [status] = postedNames(google, THINKING);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect(edits(google)).toEqual([]);
  expect(await noteRows()).toEqual([]);
});

it("deletes a status message still saying a reply waits once Chat throttles saying it was denied for an hour", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);
  google.throttlePatches = true;
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);

  await later(HOUR + 2 * MINUTE);

  expect(edits(google)).toEqual([]);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]);
  expect(await noteRows()).toEqual([]);
});

it("says the gadget was not allowed to post once a denied reply an earlier attempt sent turns out to be in another thread", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await attempted(google, true);
  for (const [name, message] of google.messages) {
    if (message.text === "*Ping Bot* · Ada Lovelace's gadget\nhi") {
      google.messages.set(name, {...message, thread: {name: `${SPACE}/threads/stray`}});
    }
  }

  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);

  expect(google.deleted).toEqual([]);
  expect(edits(google)).toEqual([[note, NOT_ALLOWED]]);
  expect(await noteRows()).toEqual([]);
});

it("takes back a status message Chat put outside the question's thread, and posts it there again a minute on", async () => {
  const google = mockGoogle();
  await enabled("ada");
  google.misplaceNextPost = true;
  await ask(google);
  await deliver();
  const [stray] = postedNames(google, THINKING);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: stray}]);
  // Nor does the note name it any more.
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m1`, expect.not.objectContaining({creating: expect.anything()})]]);

  await later(MINUTE + 1_000);

  const [, status] = postedNames(google, THINKING);
  expect(google.messages.get(status)?.thread?.name).toBe(THREAD);
  expect(edits(google)).toEqual([[status, STILL_WORKING]]);
  // A new request, which Google can't answer with the deleted one.
  const [first, second] = google.posted.filter(posted => posted.body.text === THINKING);
  expect(second.requestId).not.toBe(first.requestId);
  expect(second.messageId).not.toBe(first.messageId);
});

it("deletes a status message Chat put outside the question's thread once it can, never writing in it", async () => {
  const google = mockGoogle();
  await enabled("ada");
  google.misplaceNextPost = true;
  google.throttleDeletes = true;
  await ask(google);
  await deliver();
  const [stray] = postedNames(google, THINKING);
  expect(google.deleted).toEqual([]);
  expect(await noteRows()).toEqual([[`note:${SPACE}/messages/m1`, expect.objectContaining({outcome: "answered", posted: stray})]]);

  google.throttleDeletes = false;
  await later(MINUTE + 1_000);

  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: stray}]);
  expect(google.patched).toEqual([]);
  expect(postedNames(google, THINKING)).toEqual([stray]);
  expect(await noteRows()).toEqual([]);
});

it("reads back a status message posted again after an attempt that may have posted it, taking it back from outside the thread", async () => {
  const google = mockGoogle();
  await enabled("ada");
  google.failPosts = [{status: 403}];
  await ask(google);
  await deliver();
  // Chat answers the retry with the thread it was asked for, though it stored it elsewhere.
  google.misplaceNextPost = "stored";

  await later(MINUTE + 1_000);

  const [, stray] = postedNames(google, THINKING);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: stray}]);
  expect(google.patched).toEqual([]);
});

it("drops the status message of a question still queued for a hook its connection binds again, keeping one already delivered", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  await ada.hooks.setHookBehavior({admissionFailures: 1});
  await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
  await deliver();
  const [, queued] = postedNames(google, THINKING);

  await ada.hooks.chatSubscribe(ada.facet);
  await ada.hooks.chatEnableHook();

  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: queued}]));
  expect((await noteRows()).map(([key]) => key)).toEqual([`note:${SPACE}/messages/m1`]);
  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});

it("keeps the status message of a question its hook is still taking when its connection binds the hook again", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({held: true});
  await ask(google);
  await vi.waitFor(async () => expect((await ada.hooks.readHook()).holding).toBe(true));

  await ada.hooks.chatSubscribe(ada.facet);
  await ada.hooks.chatEnableHook();
  await ada.hooks.setHookBehavior({held: false});
  await deliver();

  expect(google.deleted).toEqual([]);
  expect((await noteRows()).map(([key, row]) => [key, (row as {outcome?: string}).outcome]))
    .toEqual([[`note:${SPACE}/messages/m1`, undefined]]);
});

it("drops the status message of a question whose firing fails to start after its connection binds the hook again", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({startHeld: true});
  await ask(google);
  await vi.waitFor(async () => expect((await ada.hooks.readHook()).starting).toBe(true));
  const [status] = postedNames(google, THINKING);

  await ada.hooks.chatSubscribe(ada.facet);
  await ada.hooks.chatEnableHook();
  await ada.hooks.setHookBehavior({startHeld: false, admissionFailures: 1});
  await deliver();

  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]));
  expect(await noteRows()).toEqual([]);
  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it.each([
  {kind: "its hook is turned off", stop: (ada: Awaited<ReturnType<typeof enabled>>) => ada.hooks.chatDisableHook()},
  {kind: "its owner's account no longer grants it", stop: (ada: Awaited<ReturnType<typeof enabled>>) =>
    runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
      state.storage.kv.delete("grantedResources");
    })},
])("does not say a reply was not allowed once $kind while Chat throttles saying so", async ({stop}) => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);
  google.holdPatchesOf = new RegExp(`^${note}$`);
  google.throttledPatches = 1;
  const rejected = Promise.resolve(ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId));
  try {
    await vi.waitFor(() => expect(google.heldPatches).toBe(1));
    await stop(ada);
  } finally {
    google.holdPatchesOf = undefined;
  }
  await rejected;

  expect(edits(google)).toEqual([]);
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]));
  expect(await noteRows()).toEqual([]);
});

it.each([
  {kind: "a threaded space", dm: false},
  {kind: "a direct message", dm: true},
])("does not say a reply was not allowed in $kind once its hook is turned off while its owner's account is checked again", async ({dm}) => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google, dm);
  google.holdPatchesOf = new RegExp(`^${note}$`);
  google.throttledPatches = 1;
  const account = accountOf(ada);
  const storage = (act: (kv: DurableObjectState["storage"]["kv"]) => unknown) =>
    runInDurableObject(account, (_instance: unknown, state: DurableObjectState) => act(state.storage.kv));
  const rejected = Promise.resolve(ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId));
  try {
    // Its retry, once Chat throttles it, waits on the account.
    await vi.waitFor(() => expect(google.heldPatches).toBe(1));
    await storage(kv => kv.put("test:holdGrants", true));
    google.holdPatchesOf = undefined;
    await vi.waitFor(async () => expect(await storage(kv => kv.get("test:grantsHeld"))).toBe(true));
    await ada.hooks.chatDisableHook();
  } finally {
    google.holdPatchesOf = undefined;
    await storage(kv => kv.delete("test:holdGrants"));
  }
  await rejected;

  expect(edits(google)).toEqual([]);
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]));
  expect(await noteRows()).toEqual([]);
});

it("takes back a status message Chat put outside the thread, its response lost, rather than say in it a reply was not allowed", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  google.failPosts = [{status: 408, lands: true}];
  google.misplaceNextPost = true;
  await ask(google);
  await deliver();
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
  const stray = `${SPACE}/messages/${google.posted[0].messageId}`;

  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: stray}]);

  await later(MINUTE + 1_000);

  // Said instead in a status message of its own, in the thread.
  expect(google.patched).toEqual([]);
  expect(google.posted.filter(posted => posted.body.text === NOT_ALLOWED).map(posted => posted.body.thread))
    .toEqual([{name: THREAD}]);
  expect(await noteRows()).toEqual([]);
});

it("still answers privately in the asker's thread when Chat puts the answer elsewhere", async () => {
  const google = mockGoogle();
  google.misplaceNextPost = true;

  expect((await ask(google)).status).toBe(200);

  expect(said(google).map(posted => posted.body.text)).toEqual([NOT_CONNECTED]);
  expect(google.deleted).toEqual([]);
});

it("does not say a reply was not allowed once its owner leaves while Chat throttles saying so", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);
  google.holdPatchesOf = new RegExp(`^${note}$`);
  google.throttledPatches = 1;
  const rejected = Promise.resolve(ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId));
  await vi.waitFor(() => expect(google.heldPatches).toBe(1));
  google.members.delete("ada");
  // Its retry comes once the last answer that Ada is in the conversation is no longer trusted.
  await pastOwnerCheck(async () => {
    google.holdPatchesOf = undefined;
    await rejected;
    await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]));
  });

  expect(edits(google)).toEqual([]);
  expect(await noteRows()).toEqual([]);
});

it("does not say a reply was not allowed once a reconnect drops the Chat bot grant while its owner's membership is checked again", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);
  google.holdPatchesOf = new RegExp(`^${note}$`);
  google.throttledPatches = 1;
  const rejected = Promise.resolve(ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId));
  await vi.waitFor(() => expect(google.heldPatches).toBe(1));
  // Its retry comes once the last answer that Ada is in the conversation is no longer trusted.
  await pastOwnerCheck(async () => {
    google.holdJoined = "ada";
    google.holdPatchesOf = undefined;
    try {
      await vi.waitFor(() => expect(google.heldJoined).toBe(1));
      await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
        state.storage.kv.delete("grantedResources");
      });
    } finally {
      google.holdJoined = undefined;
    }
    await rejected;
    await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]));
  });

  expect(edits(google)).toEqual([]);
  expect(await noteRows()).toEqual([]);
});

it("gives up on a status message Chat keeps putting outside the question's thread, still handing the question over", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  google.misplaceNextPost = true;
  await ask(google);
  await deliver();
  // Each a minute after the last, on a clock later() sets from the runtime's.
  for (let attempt = 1; attempt < 4; attempt++) {
    google.misplaceNextPost = true;
    await later(attempt * (MINUTE + 1_000));
  }
  google.misplaceNextPost = false;

  const statuses = postedNames(google, THINKING);
  expect(statuses).toHaveLength(3);
  expect(google.deleted.map(deleted => deleted.name)).toEqual(statuses);
  expect(await noteRows()).toEqual([]);
  const {received, submissions} = await ada.hooks.readHook();
  expect(received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, (submissions as Submission[])[0].actionId);
  expect(said(google).map(posted => posted.body.text)).toEqual(["*Ping Bot* · Ada Lovelace's gadget\nhi"]);
});

/** Reconnect the Google account of `connected` as `subject`'s, keeping the Chat bot grant. */
const reconnectAs = (connected: {props: GoogleChatGatekeeperImplProps}, subject: string) =>
  runInDurableObject(accountOf(connected), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("credentialsId", crypto.randomUUID());
    state.storage.kv.put("accessToken", {token: `token-${subject}`, expires: new Date(Date.now() + 24 * 3_600_000)});
  });

/** Have Google refuse to refresh the access token of `connected` with `error`, though it has not run out. */
async function refuseRefresh(google: ReturnType<typeof mockGoogle>, connected: {props: GoogleChatGatekeeperImplProps}, error: string) {
  google.refresh = {error};
  await runInDurableObject(accountOf(connected), async (account: unknown) => {
    const request = (account as {getAccessToken(opts: {forceRefresh: boolean}): Promise<unknown>}).getAccessToken({forceRefresh: true});
    await expect(request).rejects.toThrow();
  });
}

it("says nothing more, and hands nothing over, once its owner reconnects as another Google account, until back as theirs", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);

  await reconnectAs(ada, "bob");
  await later(MINUTE + 1_000);
  // Its status message goes, rather than saying the gadget is still working.
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect(edits(google)).toEqual([]);
  await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
  await deliver();
  expect(postedNames(google, THINKING)).toEqual([status]);
  expect(await noteRows()).toEqual([]);

  await reconnectAs(ada, "ada");
  await ask(google, {name: `${SPACE}/messages/m3`, thread: {name: `${SPACE}/threads/T3`}});
  await deliver();

  expect(postedNames(google, THINKING)).toHaveLength(2);
  expect((await ada.hooks.readHook()).received.map(info => info.id))
    .toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m3`]);
});

it("does not say a reply was not allowed once its owner reconnects as another Google account", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);

  await reconnectAs(ada, "bob");
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);

  expect(edits(google)).toEqual([]);
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]));
  expect(await noteRows()).toEqual([]);
});

it("deletes a status message once Google refuses its owner's credentials for good, until they reconnect", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  // Their access token runs out, and refreshing it finds the grant revoked.
  await refuseRefresh(google, ada, "invalid_grant");

  await later(MINUTE + 1_000);
  expect(edits(google)).toEqual([]);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect(await noteRows()).toEqual([]);
  // Not asked again, though past the cooldown in which an admin's block would be.
  expect(google.refreshes).toBe(1);

  await reconnectAs(ada, "ada");
  await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
  await deliver();
  expect(postedNames(google, THINKING)).toHaveLength(2);
  expect((await ada.hooks.readHook()).received.map(info => info.id))
    .toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m2`]);
});

it("hands a queued question over to no gadget once Google refuses its owner's credentials while finding them in the conversation", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({failures: 1});
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  // Its status message says no more, so that only the delivery retried asks whether Ada is still there.
  await editNote({shown: "stillWorking"});
  google.holdUserInfo = true;
  try {
    const retried = later(MINUTE);
    // Found in the conversation before the firing; the yes is 11 s old when the facet asks again.
    await vi.waitFor(() => expect(google.heldUserInfo).toBe(1));
    vi.setSystemTime(Date.now() + 11_000);
    google.holdJoined = "ada";
    google.holdUserInfo = false;
    await vi.waitFor(() => expect(google.heldJoined).toBe(1));
    // Her grant is revoked meanwhile, which leaves her credentials' ID as it was.
    await refuseRefresh(google, ada, "invalid_grant");
    google.holdJoined = undefined;
    await retried;
  } finally {
    google.holdUserInfo = false;
    google.holdJoined = undefined;
  }

  expect((await ada.hooks.readHook()).received).toEqual([]);
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]));
  expect(await noteRows()).toEqual([]);
});

it("deletes a status message once a refresh, for its owner's token having run out, finds the grant revoked", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("accessToken", {token: "token-ada", expires: new Date(Date.now() - 1_000)});
  });
  google.refresh = {error: "invalid_grant"};

  await later(MINUTE + 1_000);
  expect(google.refreshes).toBe(1);
  expect(edits(google)).toEqual([]);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect(await noteRows()).toEqual([]);
});

it("deletes a status message while an admin blocks its owner's credentials, and goes on once the block is lifted", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  const callback = `callback-${crypto.randomUUID()}`;
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    const exports = state.exports as unknown as {TestConnectCallback(options: {props: {name: string}}): unknown};
    state.storage.kv.put("callback", exports.TestConnectCallback({props: {name: callback}}));
  });
  // A refresh that recovers from nothing tells the Workshop nothing.
  await runInDurableObject(accountOf(ada), async (account: unknown) => {
    await (account as {getAccessToken(opts: {forceRefresh: boolean}): Promise<unknown>}).getAccessToken({forceRefresh: true});
  });
  await refuseRefresh(google, ada, "admin_policy_enforced");
  await vi.waitFor(() => expect(connectCallbackEvents.get(callback)).toEqual(["credentialsExpired"]));

  await later(MINUTE + 1_000);
  expect(edits(google)).toEqual([]);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect(await noteRows()).toEqual([]);

  // Lifted without a reconnect, which Google is asked about again once the cooldown has passed:
  // once, though asked by several together and while a token that has not run out is cached.
  google.refresh = {subject: "ada"};
  const refreshes = google.refreshes;
  // The Workshop misses being told it is restored, so is told again by the next call that finds it so.
  failingRestores.add(callback);
  // Told once of the block, though Google refused again once its cooldown passed.
  const restored = ["credentialsExpired", "credentialsRestored failed", "credentialsRestored"];
  await aheadOfRuntime(async tick => {
    const subjects = await runInDurableObject(accountOf(ada), (account: unknown) => Promise.all(Array.from({length: 5}, () =>
      (account as {getGrantedAccountSubject(urlPattern: string): Promise<string | undefined>})
        .getGrantedAccountSubject(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern))));
    expect(subjects).toEqual(Array.from({length: 5}, () => "ada"));
    expect(google.refreshes).toBe(refreshes + 1);
    await vi.waitFor(() => expect(connectCallbackEvents.get(callback)).toEqual(restored.slice(0, 2)));
    await vi.waitFor(async () => {
      await runInDurableObject(accountOf(ada), async (account: unknown) => {
        await (account as {getAccessToken(): Promise<unknown>}).getAccessToken();
      });
      expect(connectCallbackEvents.get(callback)).toEqual(restored);
    });
    await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
    await tick(0);
  });
  // Acknowledged, so not told again.
  expect(connectCallbackEvents.get(callback)).toEqual(restored);
  expect(postedNames(google, THINKING)).toHaveLength(2);
  expect((await ada.hooks.readHook()).received.map(info => info.id))
    .toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m2`]);
});

it("tells the Workshop again that its owner's credentials expired, at the next question, until it acknowledges", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const callback = `callback-${crypto.randomUUID()}`;
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    const exports = state.exports as unknown as {TestConnectCallback(options: {props: {name: string}}): unknown};
    state.storage.kv.put("callback", exports.TestConnectCallback({props: {name: callback}}));
  });
  failingExpiries.add(callback);
  await refuseRefresh(google, ada, "invalid_grant");
  await vi.waitFor(() => expect(connectCallbackEvents.get(callback)).toEqual(["credentialsExpired failed"]));

  await ask(google);
  await vi.waitFor(() => expect(connectCallbackEvents.get(callback))
    .toEqual(["credentialsExpired failed", "credentialsExpired"]));
  await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
  await later(MINUTE + 1_000);

  // Acknowledged, so not told again; nor is Google asked again about the revoked grant.
  expect(connectCallbackEvents.get(callback)).toEqual(["credentialsExpired failed", "credentialsExpired"]);
  expect(google.refreshes).toBe(1);
  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it("tells the Workshop its owner's credentials are restored only once telling it they expired is done", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const callback = `callback-${crypto.randomUUID()}`;
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    const exports = state.exports as unknown as {TestConnectCallback(options: {props: {name: string}}): unknown};
    state.storage.kv.put("callback", exports.TestConnectCallback({props: {name: callback}}));
  });
  heldExpiries.add(callback);
  try {
    await refuseRefresh(google, ada, "admin_policy_enforced");
    await vi.waitFor(() => expect(connectCallbackEvents.get(callback)).toEqual(["credentialsExpired held"]));

    // Lifted without a reconnect, which Google is asked about again once the cooldown has passed.
    google.refresh = {subject: "ada"};
    vi.setSystemTime(Date.now() + MINUTE + 1_000);
    try {
      expect(await runInDurableObject(accountOf(ada), (account: unknown) =>
        (account as {getGrantedAccountSubject(urlPattern: string): Promise<string | undefined>})
          .getGrantedAccountSubject(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern))).toBe("ada");
    } finally {
      vi.useRealTimers();
    }
    await scheduler.wait(50);
    expect(connectCallbackEvents.get(callback)).toEqual(["credentialsExpired held"]);
  } finally {
    heldExpiries.delete(callback);
  }

  await vi.waitFor(() => expect(connectCallbackEvents.get(callback))
    .toEqual(["credentialsExpired held", "credentialsExpired", "credentialsRestored"]));
});

it("hands a question over to no gadget once its owner's yes runs out while the account is checked after it, and they have left", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({failures: 1});
  await ask(google);
  await deliver();
  // Its status message says no more, so that only the delivery retried checks on Ada.
  await editNote({shown: "stillWorking"});
  // The queue's check and the facet's first account check pass; the facet's last is held.
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("test:holdGrants", 3);
  });
  const retried = later(MINUTE);
  await vi.waitFor(() => runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    expect(state.storage.kv.get("test:grantsHeld")).toBe(true);
  }));
  google.members.delete("ada");
  vi.setSystemTime(Date.now() + 11_000);
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("test:holdGrants");
  });
  await retried;
  expect((await ada.hooks.readHook()).received).toEqual([]);

  await later(5 * MINUTE);
  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it("writes nothing more in a status message once its owner's yes runs out while the account is checked after it, and they have left", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  // The sweep's check and the write's first account check pass; the write's last is held.
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("test:holdGrants", 3);
  });
  const swept = later(MINUTE + 1_000);
  await vi.waitFor(() => runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    expect(state.storage.kv.get("test:grantsHeld")).toBe(true);
  }));
  google.members.delete("ada");
  vi.setSystemTime(Date.now() + 11_000);
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("test:holdGrants");
  });
  await swept;
  expect(edits(google)).toEqual([]);

  // Past its retry, on a clock reset behind the faked one.
  await later(3 * MINUTE);
  expect(edits(google)).toEqual([]);
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]));
});

it("hands a question over to no gadget once a check made while the account is checked after its owner's yes finds them gone", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({failures: 1});
  await ask(google);
  await deliver();
  // Its status message says no more, so that only the delivery retried checks on Ada.
  await editNote({shown: "stillWorking"});
  // The queue's check and the facet's first account check pass; the facet's last is held.
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("test:holdGrants", 3);
  });
  const retried = later(MINUTE);
  await vi.waitFor(() => runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    expect(state.storage.kv.get("test:grantsHeld")).toBe(true);
  }));
  // She leaves, which turning her hook on again meanwhile finds, well within the yes's trust.
  google.members.delete("ada");
  await expect(Promise.resolve(ada.hooks.chatEnableHook())).rejects.toThrow("You are not a member of this conversation.");
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("test:holdGrants");
  });
  await retried;
  expect((await ada.hooks.readHook()).received).toEqual([]);

  await later(5 * MINUTE);
  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it("writes nothing more in a status message once a check made while the account is checked after its owner's yes finds them gone", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  // The sweep's check and the write's first account check pass; the write's last is held.
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("test:holdGrants", 3);
  });
  const swept = later(MINUTE + 1_000);
  await vi.waitFor(() => runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    expect(state.storage.kv.get("test:grantsHeld")).toBe(true);
  }));
  // She leaves, which turning her hook on again meanwhile finds, well within the yes's trust.
  google.members.delete("ada");
  await expect(Promise.resolve(ada.hooks.chatEnableHook())).rejects.toThrow("You are not a member of this conversation.");
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.delete("test:holdGrants");
  });
  await swept;
  expect(edits(google)).toEqual([]);

  await later(3 * MINUTE);
  expect(edits(google)).toEqual([]);
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]));
});

it("gives up on Google naming its owner's account in time, without holding up the driver, and goes on once it does", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  // Newly reconnected, so the account is asked again who it is, which Google is slow to answer.
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("test:subjectTimeoutMs", 200);
  });
  await reconnectAs(ada, "ada");
  google.holdUserInfo = true;
  try {
    expect((await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}})).status).toBe(200);
    const swept = later(MINUTE + 1_000).then(() => "swept");
    expect(await Promise.race([swept, scheduler.wait(5_000).then(() => "held")])).toBe("swept");
    expect(edits(google)).toEqual([]);
    expect(postedNames(google, THINKING)).toEqual([status]);
  } finally {
    google.holdUserInfo = false;
  }

  await later(4 * MINUTE);

  expect(edits(google)).toContainEqual([status, STILL_WORKING]);
  expect(postedNames(google, THINKING)).toHaveLength(2);
  expect((await ada.hooks.readHook()).received.map(info => info.id))
    .toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m2`]);
});

it("deletes a status message still working once its app is back, though another app was in its place when it was not due", async () => {
  const google = mockGoogle();
  await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  await later(MINUTE + 1_000);
  expect(edits(google)).toEqual([[status, STILL_WORKING]]);

  const projectNumber = testEnv.CHAT_APP_PROJECT_NUMBER;
  try {
    testEnv.CHAT_APP_PROJECT_NUMBER = "999";
    await later(2 * MINUTE);
    testEnv.CHAT_APP_PROJECT_NUMBER = projectNumber;
    await later(4 * MINUTE);
  } finally {
    testEnv.CHAT_APP_PROJECT_NUMBER = projectNumber;
  }

  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect(edits(google)).toEqual([[status, STILL_WORKING]]);
  expect(await noteRows()).toEqual([]);
});

it("neither posts a status message nor hands the mention over as another app switched in, for a question whose owner check failed before its first post", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  // Newly reconnected, so the account is asked again who it is, which Google is too slow to answer.
  await runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("test:subjectTimeoutMs", 200);
  });
  await reconnectAs(ada, "ada");
  google.holdUserInfo = true;
  try {
    expect((await ask(google)).status).toBe(200);
  } finally {
    google.holdUserInfo = false;
  }
  expect(postedNames(google, THINKING)).toEqual([]);
  expect(await noteRows()).toHaveLength(1);

  const projectNumber = testEnv.CHAT_APP_PROJECT_NUMBER;
  try {
    testEnv.CHAT_APP_PROJECT_NUMBER = "999";
    await later(MINUTE + 1_000);
    // And the alarm after, which retries the delivery.
    await later(5 * MINUTE);
  } finally {
    testEnv.CHAT_APP_PROJECT_NUMBER = projectNumber;
  }

  expect(postedNames(google, THINKING)).toEqual([]);
  expect(await noteRows()).toEqual([]);
  // Nor is the mention, asked of the app replaced, handed to the gadget.
  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it("tells the owner turning on its hook that the app posts status messages there without asking", async () => {
  mockGoogle();
  const ada = await enabled("ada");
  expect((await ada.hooks.readHook()).description)
    .toMatch(/posts and updates a public status message there, signed "Ping Bot".*without asking you\.$/);
});

it("gives up on Google naming the connection's account in time while handing a question over, without holding up the driver", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  const [status] = postedNames(google, THINKING);
  // Its account is known already, so only the facet asks Google again, which is slow to answer.
  await ada.hooks.chatSetProfileTimeout(ada.facetName, ada.id, ada.props, 200);
  google.holdUserInfo = true;
  try {
    expect((await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}})).status).toBe(200);
    await vi.waitFor(() => expect(google.heldUserInfo).toBeGreaterThan(0));
    const swept = later(MINUTE + 1_000).then(() => "swept");
    expect(await Promise.race([swept, scheduler.wait(5_000).then(() => "held")])).toBe("swept");
    expect(edits(google)).toContainEqual([status, STILL_WORKING]);
    expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
  } finally {
    google.holdUserInfo = false;
  }

  await later(4 * MINUTE);
  expect((await ada.hooks.readHook()).received.map(info => info.id))
    .toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m2`]);
});

it("writes the status message due longest first, when another due before it in the list holds the sweep up", async () => {
  const google = mockGoogle();
  await enabled("ada");
  await tuneDriver({manualSweepAbort: true});
  try {
    await aheadOfRuntime(async tick => {
      // Asked before the question listed ahead of it.
      await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
      await tick(0);
      await tick(5_000);
      await ask(google);
      await tick(0);
      const [older, newer] = postedNames(google, THINKING);
      google.holdPatchesOf = new RegExp(`^${newer}$`);
      try {
        const swept = tick(MINUTE);
        await vi.waitFor(() => expect(google.heldPatches).toBe(1));
        // Out of budget while the newer question's write is held.
        await testDriver(instance => instance.abortSweep());
        await swept;
      } finally {
        google.holdPatchesOf = undefined;
      }
      expect(edits(google)).toEqual([[older, STILL_WORKING]]);
    });
  } finally {
    await tuneDriver({manualSweepAbort: undefined});
  }
});
