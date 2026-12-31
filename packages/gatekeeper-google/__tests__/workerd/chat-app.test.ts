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
import {escapeCardHtml, type ChatCardButton, type ChatCardV2} from "../../src/chat-app-cards";
import type {ChatMessageInfo} from "../../src/chat-types";
import type {ChatAppQuestion, ChatHookDriver, ChatListenerDelivery} from "../../src/chat-hooks";
import type {PushHooksEnv} from "../../src/pubsub-push";
import {GOOGLE_CHAT_APP_SPACE_RESOURCE, GOOGLE_CHAT_SPACE_RESOURCE} from "../../src/resources";
import {connectCallbackEvents, failingExpiries, failingRestores, heldExpiries, type TestHooks} from "./worker";

declare module "vitest" {
  interface ProvidedContext {
    /** The public half of the Chat app's service-account key (vitest.worker.config.ts). */
    chatAppPublicKey: string;
  }
}

const testEnv = env as unknown as ChatAppEnv & PushHooksEnv & {
  CLIENT_ID?: string;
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
// What the app says where nothing is connected, as its cards' fallback text.
const HOW_TO_CONNECT = "To connect one, open a gadget's Connections in Cloudflare OS, add \"Google Chat Bot\", and turn on its hook.";
const NOT_CONNECTED = `No gadget is connected to this conversation yet. ${HOW_TO_CONNECT}`;
const HELLO = `Hi, I'm Cloudflare OS. ${NOT_CONNECTED}`;
// A question's status message, headed by its gadget's name, as asText() renders its card.
const THINKING = "*Ping Bot*\nThinking...";
const STILL_WORKING = "*Ping Bot*\nStill working...";
const WAITING_APPROVAL = "*Ping Bot*\nFinished. Waiting for owner approval to post\n[Waiting for approval]";
const SENDING = "*Ping Bot*\nSending...";
const NOT_ALLOWED = "*Ping Bot*\nThis bot was not allowed to post its response.";
const NO_ANSWER = "*Ping Bot*\nNo answer is coming for this question.";
const STATUS = /^\*[^*\n]+\*\n(?:Thinking\.\.\.|Still working\.\.\.|Sending\.\.\.|Finished\. Waiting for owner approval to post\n\[Waiting for approval\]|This bot was not allowed to post its response\.|No answer is coming for this question\.)$/;
const ANOTHER_OWNER = "Someone else's gadget already answers as the Cloudflare OS app in this conversation. " +
  "Only one person's gadgets can answer in a conversation.";
const NOT_CONFIGURED = "The Cloudflare OS Chat app is not configured on this deployment.";
const NOT_GRANTED = "This Google account has not granted access to the requested resource. Reconnect to grant it.";
const OWNER_LEFT = "The person who connected this gadget is no longer in this Google Chat conversation.";
/** The Google profile names of the test accounts; `ops`'s has Markdown punctuation. */
const NAMES: Record<string, string> = {ada: "Ada Lovelace", bob: "Bob Builder", ops: "Ada *Ops*"};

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

afterEach(async () => {
  vi.useRealTimers();
  // Nothing else waits for these, which would run on into a later test, on its fake timers.
  await statusesPosted();
  vi.unstubAllGlobals();
  // Disarm any 10 s STILL_WORKING or retry alarm left on this test's driver so it cannot fire into a later test.
  await runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => state.storage.deleteAlarm());
});

/** A message as the app sends it to `messages.create`. */
type SentBody = {
  text?: string; cardsV2?: ChatCardV2[]; fallbackText?: string;
  thread?: {name: string}; privateMessageViewer?: {name: string};
};

type Posted = {
  bearer: string | null;
  requestId: string | null;
  /** The client-assigned ID the post asked for, if any. */
  messageId?: string;
  replyOption: string | null;
  /** The post with its cards as asText() renders them, in `text`; `cardsOf` has them as sent. */
  body: {text: string; thread?: {name: string}; privateMessageViewer?: {name: string}};
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * A message as one block of text: its text, or its cards' header title as `*title*`, subtitle,
 * text paragraphs (as read, their quotes unescaped), decorated texts' labels below them, and chips
 * as `[label]`, one per line.
 */
function asText(body: {text?: string; cardsV2?: ChatCardV2[]}): string {
  if (body.text !== undefined) return body.text;
  return (body.cardsV2 ?? []).flatMap(({card}) => [
    ...(card.header ? [`*${card.header.title}*`, ...(card.header.subtitle ? [card.header.subtitle] : [])] : []),
    ...card.sections.flatMap(section => section.widgets.flatMap(widget =>
      "textParagraph" in widget ? [widget.textParagraph.text.replaceAll("&quot;", "\"").replaceAll("&#39;", "'")]
        : "decoratedText" in widget ? widget.decoratedText.bottomLabel ?? []
          : "chipList" in widget ? widget.chipList.chips.map(chip => `[${chip.label}]`) : [])),
  ]).join("\n");
}

/** What the app posted, besides questions' status messages. */
const said = (google: {posted: Posted[]}) => google.posted.filter(posted => !STATUS.test(posted.body.text));

/** The gadget buttons of a "Which gadget is this for?" picker the app posted. */
function pickerButtons(google: {cardsOf: WeakMap<Posted, {cardsV2: ChatCardV2[]}>}, posted: Posted): ChatCardButton[] {
  const [card] = google.cardsOf.get(posted)!.cardsV2;
  expect(card.cardId).toBe("gadget-picker");
  return card.card.sections[0].widgets.flatMap(widget => "buttonList" in widget ? widget.buttonList.buttons : []);
}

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
    /** The cards of each post that had any, as sent. */
    cardsOf: new WeakMap<Posted, {cardsV2: ChatCardV2[]; fallbackText?: string}>(),
    /** The message each request ID created, which Google answers a repeat of that request with. */
    createdBy: new Map<string, string>(),
    /** The cards of each status message patched, in order. */
    patchedCards: [] as {name: string; cardsV2: ChatCardV2[]}[],
    /**
     * How the next posts fail, in order: each is still listed in `posted`, as sent, and one that
     * `lands` is stored all the same, as when its response is lost.
     */
    failPosts: [] as {status: number; lands?: boolean}[],
    /** While set, a post with this text is held before it is taken; `heldPosts` counts those held. */
    holdPostOf: undefined as string | undefined,
    /** As `holdPostOf`, whatever the post's text, while set. */
    holdPosts: false,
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
    /** Whether the Chat app has been added to the conversation, and how it is refused there when not. */
    appInSpace: true,
    absentStatus: 403,
    /** The accounts that have joined the conversation. */
    members: new Set(["ada", "bob"]),
    /** While set, the conversation hides its member list from the Chat app, whoever has joined it. */
    hideMembers: false,
    /**
     * The query of each page asked for of the conversations a person is in, which has this one on
     * its second page; each is held while `holdSpaceLists`, until its request is aborted.
     */
    spaceLists: [] as string[],
    holdSpaceLists: false,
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
    /** How long each answer that someone is a member takes, counted by timers the test fakes. */
    joinedDelayMs: 0,
    /** Settled once such an answer is being delayed. */
    delayingJoined: Promise.withResolvers<void>(),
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
    /** The topics Workspace Events subscriptions were made to, those deleted, and how many times one was renewed. */
    subscribed: [] as string[],
    unsubscribed: [] as string[],
    renewals: 0,
    /**
     * While set, the first read of a subscription is held, and then refused if `failHeldSubscriptionRead`;
     * `heldSubscriptionReads` counts those held.
     */
    holdSubscriptionRead: false,
    failHeldSubscriptionRead: false,
    heldSubscriptionReads: 0,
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
    if (url.hostname === "workspaceevents.googleapis.com") {
      if (method === "POST") {
        google.subscribed.push((JSON.parse(init.body as string) as {notificationEndpoint: {pubsubTopic: string}})
          .notificationEndpoint.pubsubTopic);
      }
      const response = {
        name: `subscriptions/${subject}`, state: "ACTIVE", authority: `users/${subject}`,
        expireTime: new Date(Date.now() + 4 * 3_600_000).toISOString(),
        notificationEndpoint: {pubsubTopic: google.subscribed.at(-1)},
      };
      if (method === "GET") {
        if (google.holdSubscriptionRead && google.heldSubscriptionReads === 0) {
          google.heldSubscriptionReads++;
          while (google.holdSubscriptionRead) await scheduler.wait(5);
          if (google.failHeldSubscriptionRead) return chatError(403, "PERMISSION_DENIED");
        }
        return json(response);
      }
      if (method === "PATCH") google.renewals++;
      if (method === "DELETE") google.unsubscribed.push(response.name);
      return json({name: "operations/1", done: true, ...(method === "DELETE" ? {} : {response})});
    }
    if (url.hostname !== "chat.googleapis.com") throw new Error(`Unexpected request: ${method} ${url}`);
    if (url.pathname === `/v1/${SPACE}` && method === "GET") {
      // A person may open one they could join, though not in it.
      if (app && !google.appInSpace) return chatError(google.absentStatus, "PERMISSION_DENIED");
      if (!app) google.spaceReads++;
      if (!app && google.holdSpaceRead) {
        google.heldSpaceReads++;
        while (google.holdSpaceRead) await scheduler.wait(5);
        return new Response(null, {status: 429, headers: {"Retry-After": "0"}});
      }
      return json({name: SPACE, ...google.space});
    }
    if (url.pathname === "/v1/spaces" && method === "GET" && !app) {
      google.spaceLists.push(url.search);
      while (google.holdSpaceLists && !init.signal?.aborted) await scheduler.wait(5);
      init.signal?.throwIfAborted();
      if (!url.searchParams.has("pageToken")) {
        return json({spaces: [{name: "spaces/other", spaceType: "SPACE"}], nextPageToken: "second"});
      }
      const joined = google.members.has(subject!) && !google.memberStates.has(subject!);
      return json({spaces: joined ? [{name: SPACE, ...google.space}] : []});
    }
    // The app's own membership, which only a person is shown.
    if (!app && [SPACE, google.appDm].some(space => url.pathname === `/v1/${space}/members/app`)) {
      const shown = url.pathname !== `/v1/${SPACE}/members/app` || (google.appInSpace && !google.hideMembers);
      return shown ? json({name: "members/app", state: "JOINED", member: {name: "users/113", type: "BOT"}})
        : chatError(403, "PERMISSION_DENIED");
    }
    const member = new RegExp(`^/v1/${SPACE}/members/([^/]+)$`).exec(url.pathname)?.[1];
    if (member !== undefined && method === "GET") {
      google.membershipChecks++;
      if (app && !google.appInSpace) return chatError(google.absentStatus, "PERMISSION_DENIED");
      if (app && google.hideMembers) return chatError(403, "PERMISSION_DENIED");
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
      if (google.joinedDelayMs > 0) {
        google.delayingJoined.resolve();
        const {promise, resolve, reject} = Promise.withResolvers<void>();
        const onAbort = () => { clearTimeout(timer); reject(init.signal!.reason); };
        const timer = setTimeout(() => { init.signal?.removeEventListener("abort", onAbort); resolve(); }, google.joinedDelayMs);
        if (init.signal?.aborted) onAbort();
        else init.signal?.addEventListener("abort", onAbort, {once: true});
        await promise;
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
      const sent = JSON.parse(init.body as string) as SentBody;
      const {cardsV2, fallbackText, ...rest} = sent;
      const body = {...rest, text: asText(sent)};
      const holding = () => google.holdPosts || google.holdPostOf === body.text;
      if (holding()) {
        google.heldPosts++;
        // Held until released or, as a fetch is, aborted.
        while (holding() && !init.signal?.aborted) await scheduler.wait(5);
        init.signal?.throwIfAborted();
      }
      const record: Posted = {
        bearer, requestId: url.searchParams.get("requestId"), messageId: url.searchParams.get("messageId") ?? undefined,
        replyOption: url.searchParams.get("messageReplyOption"), body,
      };
      google.posted.push(record);
      if (cardsV2 !== undefined) google.cardsOf.set(record, {cardsV2, fallbackText});
      const failure = google.failPosts.shift();
      if (failure && !failure.lands) return chatError(failure.status, "UNAVAILABLE");
      const requestId = url.searchParams.get("requestId");
      const created = requestId === null ? undefined : google.messages.get(google.createdBy.get(requestId) ?? "");
      // A replayed create answers with the message it created, but echoes this request's body, as
      // Google does; only reading the message back shows what was stored.
      if (created) {
        return failure ? chatError(failure.status, "UNAVAILABLE") : json({...created, ...sent, name: created.name});
      }
      // A post outside a thread starts its own, as in a threaded space.
      const posted: ChatMessageRaw = {
        name: `${SPACE}/messages/app-${google.posted.length}`, sender: {name: "users/113", type: "BOT"},
        space: {name: SPACE}, createTime: new Date().toISOString(),
        thread: {name: `${SPACE}/threads/app-${google.posted.length}`}, ...sent,
        ...(google.misplaceNextPost ? {thread: {name: `${SPACE}/threads/stray`}} : {}),
      };
      const echoThread = google.misplaceNextPost === "stored";
      google.misplaceNextPost = false;
      google.messages.set(posted.name!, posted);
      if (requestId !== null) google.createdBy.set(requestId, posted.name!);
      // Also read by the name the request gave it.
      const messageId = url.searchParams.get("messageId");
      if (messageId) google.messages.set(`${SPACE}/messages/${messageId}`, posted);
      return failure ? chatError(failure.status, "UNAVAILABLE") : json(echoThread ? {...posted, thread: body.thread} : posted);
    }
    const named = url.pathname.slice("/v1/".length);
    if (named.startsWith(`${SPACE}/messages/`) && method === "PATCH" && ["text", "cardsV2"].includes(url.searchParams.get("updateMask") ?? "")) {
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
      // A person's text, or the app's cards, as asText() renders them.
      const updateMask = url.searchParams.get("updateMask") as "text" | "cardsV2";
      const patch = JSON.parse(init.body as string) as {text?: string; cardsV2?: ChatCardV2[]};
      if (!(updateMask in patch)) return chatError(400, "INVALID_ARGUMENT");
      const masked: {text: string} | {cardsV2: ChatCardV2[]} = updateMask === "cardsV2"
        ? {cardsV2: patch.cardsV2!} : {text: patch.text!};
      google.patched.push({bearer, name: named, text: asText(masked)});
      if ("cardsV2" in masked) google.patchedCards.push({name: named, cardsV2: masked.cardsV2});
      const updated = {...existing, ...masked};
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

/** Google pushes `messages`, as one batch if several, to `subscriber`'s subscription to the space. */
async function push(messages: ChatMessageRaw[], subscriber = "ada"): Promise<number> {
  const token = await signedToken({audience: PUSH_URL, email: PUSH_ACCOUNT});
  const response = await SELF.fetch(PUSH_URL, {
    method: "POST",
    headers: {Authorization: `Bearer ${token}`, "Content-Type": "application/json"},
    body: JSON.stringify({message: {
      attributes: {
        "ce-type": `google.workspace.chat.message.v1.${messages.length === 1 ? "created" : "batchCreated"}`,
        "ce-source": `//workspaceevents.googleapis.com/subscriptions/${subscriber}`,
        "ce-subject": `//chat.googleapis.com/${SPACE}`,
      },
      data: btoa(JSON.stringify(messages.length === 1 ? {message: messages[0]} : {messages: messages.map(message => ({message}))})),
    }}),
  });
  return response.status;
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
const handedOver = () => vi.waitFor(() => runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => {
  const due = [...state.storage.kv.list<{at?: number}>({prefix: "msg:"})].filter(([, row]) => row.at! <= Date.now());
  if (due.length > 0) throw new Error(`${due.length} deliveries due`);
}));

/** Wait until no status message is still being posted, which a gadget handed a question does not wait for. */
const statusesPosted = () => vi.waitFor(async () => {
  const posting = (await noteRows()).filter(([, row]) => {
    const note = row as {unstarted?: true; posted?: string; retryAt?: number; outcome?: string};
    return !note.unstarted && note.posted === undefined && note.retryAt === undefined && note.outcome === undefined;
  });
  if (posting.length > 0) throw new Error(`${posting.length} status messages being posted`);
});

/** Wait until every delivery due is made, and the status message of each question handed over posted. */
async function deliver(): Promise<void> {
  await handedOver();
  await statusesPosted();
}

/**
 * Run the space driver's alarm `ms` from now, on a faked clock the runtime will not wake it for.
 * An alarm the driver armed for now (as settling notes inline does) is first left to the runtime,
 * which would otherwise run it on the faked clock alongside this one.
 */
async function later(ms: number): Promise<void> {
  await vi.waitFor(async () => {
    const {entries, alarm} = await driverState();
    // Each of these keeps an alarm armed, so none means the runtime is running it.
    const scheduled = entries.some(([key]) => /^(note|route|seenAt|msg|pick|reg):/.test(key));
    if (scheduled && (alarm === null || alarm <= Date.now())) throw new Error("The driver's own alarm is due.");
  });
  vi.setSystemTime(Date.now() + ms);
  try {
    await runDurableObjectAlarm(driver());
    await statusesPosted();
  } finally {
    vi.useRealTimers();
  }
}

/**
 * One person's connection to the space, shown in Chat as `displayName` (a Chat bot connection) or,
 * when that is null, watching it as theirs (a conversation connection); `allowedAskers` limits who
 * besides them may prompt a Chat bot connection's gadget, which `listenAll` gives every message.
 * `account` names another Workshop account of theirs to connect it with.
 */
async function connection(subject: string, displayName: string | null = "Ping Bot", allowedAskers?: string[], listenAll = false,
                          account = subject) {
  const name = `chat-app-${crypto.randomUUID()}`;
  // One Google account per person in each test, whichever gadgets they connect it to.
  const userObject = testEnv.UserAccount.get(testEnv.UserAccount.idFromName(`${SPACE}:${account}`));
  await runInDurableObject(userObject, (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("refreshToken", `refresh-${subject}`);
    state.storage.kv.put("accessToken", {token: `token-${subject}`, expires: new Date(Date.now() + 24 * 3_600_000)});
    // What connecting each kind of connection grants.
    state.storage.kv.put("grantedResources", [GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern, GOOGLE_CHAT_SPACE_RESOURCE.urlPattern]);
    state.storage.kv.put("grantedScopes", CHAT_SCOPES);
  });
  const props: GoogleChatGatekeeperImplProps = {
    userObjectId: userObject.id.toString(), spaceId: SPACE.slice("spaces/".length),
    ...(displayName === null ? {} : {app: {
      displayName, ...(allowedAskers ? {allowedAskers} : {}), ...(listenAll ? {listenAll} : {}),
    }}),
  };
  const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName(name));
  const facet = {facetName: `chat-${name}`, id: testEnv.GoogleChatGatekeeperImpl.idFromName(name).toString(), props};
  return {hooks, facet, ...facet};
}

/** `connection()`, its hook subscribed through the restored facet and enabled. */
async function enabled(subject: string, displayName: string | null = "Ping Bot", allowedAskers?: string[], listenAll = false) {
  const connected = await connection(subject, displayName, allowedAskers, listenAll);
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
])("tells the asker alone, as the app, that nothing is connected in $kind, and stores only that it did", async ({space, thread, private: isPrivate}) => {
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
  // Anyone can add the app to any conversation, so nothing of what they asked is kept.
  const {entries, alarm} = await driverState();
  expect(entries).toEqual([
    [`seen:${SPACE}/messages/m1`, expect.any(Number)], [expect.stringMatching(/^seenAt:/), true],
  ]);
  expect(alarm).toBeGreaterThan(Date.now());
  await later(25 * 3_600_000);
  const forgotten = await driverState();
  expect(forgotten.entries.filter(([key]) => key.startsWith("seen"))).toEqual([]);
  expect(forgotten.alarm).toBeNull();
});

it.each([
  {when: "nothing was connected", change: async () => {}},
  {when: "the gadget there was found to have lost its owner", change: async (google: ReturnType<typeof mockGoogle>) => {
    await enabled("ada", "Old Bot");
    google.members.delete("ada");
  }},
])("does not hand a question answered that $when to a gadget connected before Google sends it again", async ({change}) => {
  const google = mockGoogle();
  await change(google);
  await pastOwnerCheck(() => ask(google));
  expect(google.posted.map(posted => posted.body.text)).toEqual([NOT_CONNECTED]);

  google.members.add("ada");
  const ada = await enabled("ada");
  expect((await ask(google)).status).toBe(200);
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect(google.posted.map(posted => posted.body.text)).toEqual([NOT_CONNECTED]);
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

  // Posted, though Google never says so.
  google.failPosts = [{status: 408, lands: true}];
  await send(mention());
  await send(mention());
  await send(mention({message: {name: `${SPACE}/messages/m2`}}));

  const [first, again, other] = google.posted.map(posted => posted.requestId);
  expect(first).toMatch(UUID);
  expect(again).toBe(first);
  expect(other).toMatch(UUID);
  expect(other).not.toBe(first);
});

it("says hello as the app when added to a conversation, to whoever added it, once for each time it is added", async () => {
  const google = mockGoogle();

  expect((await send(added("2026-12-07T10:00:00.000000Z"))).status).toBe(200);
  await send(added("2026-12-07T10:00:00.000000Z"));
  await send(added("2026-12-07T11:00:00.000000Z"));

  expect(google.posted).toEqual(Array.from({length: 3}, () => ({
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), replyOption: null,
    body: {text: HELLO, privateMessageViewer: {name: "users/ada"}},
  })));
  // With no Workshop address on this deployment, no button to it.
  expect(google.cardsOf.get(google.posted[0])).toEqual({
    cardsV2: [{cardId: "connect-space", card: {sections: [{widgets: [
      {decoratedText: {startIcon: {materialIcon: {name: "link"}}, text: "<b>Connect this space</b>", wrapText: true}},
      {textParagraph: {text: escapeCardHtml(HELLO)}},
    ]}]}}],
    fallbackText: HELLO,
  });
  const [first, again, readded] = google.posted.map(posted => posted.requestId);
  expect(again).toBe(first);
  expect(readded).not.toBe(first);
  expect(await driverState()).toEqual({entries: [], alarm: null});
});

it.each([
  {kind: "how to connect a gadget", event: () => mention(), text: NOT_CONNECTED, stored: ["seen", "seenAt"]},
  {kind: "hello", event: () => added("2026-12-07T10:00:00.000000Z"), text: HELLO, stored: []},
])("fails an event whose answer, $kind, Chat would not take, and posts it once Google sends the event again", async ({event, text, stored}) => {
  const google = mockGoogle();
  // Every attempt of the first delivery's post, the last of which lands with its response lost.
  google.failPosts = [{status: 503}, {status: 503}, {status: 503, lands: true}];

  expect((await send(event())).status).toBe(500);
  expect(google.failPosts).toEqual([]);
  expect(await driverState()).toEqual({entries: [], alarm: null});
  expect((await send(event())).status).toBe(200);

  expect(google.posted.map(posted => posted.body.text)).toEqual(Array(4).fill(text));
  expect(new Set(google.posted.map(posted => posted.requestId)).size).toBe(1);
  expect(google.messages.size).toBe(1);
  expect((await driverState()).entries.map(([key]) => key.split(":")[0])).toEqual(stored);
});

it("does not have Google send again an added event with no time, whose hello could then be posted twice", async () => {
  const google = mockGoogle();
  google.failPosts = [{status: 503, lands: true}];
  const {eventTime: _eventTime, ...chat} = added("").chat;

  expect((await send({chat})).status).toBe(200);

  expect(google.posted.map(({requestId, body}) => ({requestId, text: body.text}))).toEqual([{requestId: null, text: HELLO}]);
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

it("gives up on a Google that stops answering before Chat stops waiting, failing so that Google sends the message again", async () => {
  const google = mockGoogle();
  google.stall = true;
  const {user, messagePayload: {space, message}} = mention().chat;

  // In the driver, whose timers then run where it awaits them. Its clock is faked too, since the
  // deadline is counted from when the event arrived, not from when the stalled request went out.
  const outcome = await runInDurableObject(driver(), async (instance: ChatHookDriver) => {
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout", "Date"]});
    let settled = false;
    const asked = instance.ingestAppMessage({space, message, user})
      .then(() => "answered", () => "failed").finally(() => { settled = true; });
    await google.stalled.promise;
    await vi.advanceTimersByTimeAsync(INTERACTION_DEADLINE_MS - 1);
    const early = settled;
    await vi.advanceTimersByTimeAsync(1);
    return {early, result: await asked};
  });

  expect(outcome).toEqual({early: false, result: "failed"});
  expect(google.posted).toEqual([]);
});

it("gives up on a stalled picker post within Chat's wait counted from the event, after a slow owner check", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  google.joinedDelayMs = 9_000;
  google.afterJoined = () => { google.stall = true; };
  const {user, messagePayload: {space, message}} = mention().chat;

  const settled = await runInDurableObject(driver(), async (instance: ChatHookDriver) => {
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout", "Date"]});
    // Past the yes enabling the hooks earned, so that the owner is asked about.
    vi.setSystemTime(Date.now() + 11_000);
    const start = Date.now();
    let at: number | undefined;
    const asked = instance.ingestAppMessage({space, message, user}).then(() => "posted", () => "failed")
      .finally(() => { at = Date.now() - start; });
    await google.delayingJoined.promise;
    await vi.advanceTimersByTimeAsync(9_000);
    await google.stalled.promise;
    await vi.advanceTimersByTimeAsync(INTERACTION_DEADLINE_MS - 9_000 - 1);
    const early = at;
    await vi.advanceTimersByTimeAsync(1);
    return {early, outcome: await asked, at};
  });

  expect(settled).toEqual({early: undefined, outcome: "failed", at: INTERACTION_DEADLINE_MS});
  expect(google.posted).toEqual([]);
});

it("gives up on posting a picker before Chat stops waiting, failing so that Google sends the message again", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  google.stall = true;
  const {user, messagePayload: {space, message}} = mention().chat;

  const outcome = await runInDurableObject(driver(), async (instance: ChatHookDriver) => {
    // The clock too, since the deadline is counted from when the event arrived.
    vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout", "Date"]});
    let settled = false;
    const asked = instance.ingestAppMessage({space, message, user})
      .then(() => "answered", () => "failed").finally(() => { settled = true; });
    await google.stalled.promise;
    await vi.advanceTimersByTimeAsync(INTERACTION_DEADLINE_MS - 1);
    const early = settled;
    await vi.advanceTimersByTimeAsync(1);
    return {early, result: await asked};
  });

  expect(outcome).toEqual({early: false, result: "failed"});
  expect(google.posted).toEqual([]);
});

it("says hello to the whole conversation when no person added it, with a button to the Workshop", async () => {
  const google = mockGoogle();
  const {user: _user, ...chat} = added("2026-12-07T10:00:00.000000Z").chat;
  testEnv.WORKSHOP_URL = "https://workshop.example.com";
  try {
    await send({chat});
  } finally {
    delete testEnv.WORKSHOP_URL;
  }

  expect(google.posted).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), replyOption: null, body: {text: HELLO},
  }]);
  expect(google.cardsOf.get(google.posted[0])!.cardsV2[0].card.sections[0].widgets[2]).toEqual({buttonList: {buttons: [{
    text: "Connect a gadget", type: "FILLED", color: {red: 0.043, green: 0.341, blue: 0.816},
    onClick: {openLink: {url: "https://workshop.example.com/"}},
  }]}});
});

it("offers no button to a Workshop served over http, which Chat would open as https", async () => {
  const google = mockGoogle();
  testEnv.WORKSHOP_URL = "http://localhost:3000";
  try {
    await send(added("2026-12-07T10:00:00.000000Z"));
  } finally {
    delete testEnv.WORKSHOP_URL;
  }

  expect(google.cardsOf.get(google.posted[0])!.cardsV2[0].card.sections[0].widgets.map(Object.keys))
    .toEqual([["decoratedText"], ["textParagraph"]]);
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

it("sends a gadget's reply as the app, as a card headed by its name and its owner's, in the question's thread", async () => {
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
    body: {text: "*Ping Bot*\nAda Lovelace's gadget\nhi", thread: {name: THREAD}},
  }]);
  // No icon in the header, and no notice or links where the gadget gave none.
  expect(google.cardsOf.get(said(google)[0])).toEqual({
    cardsV2: [{cardId: "bot-reply", card: {
      header: {title: "Ping Bot", subtitle: "Ada Lovelace's gadget"},
      sections: [{widgets: [{textParagraph: {text: "hi", textSyntax: "MARKDOWN"}}]}],
    }}],
    fallbackText: "Ping Bot: hi",
  });
});

it("shows a reply's notice and links to its approver, and sends them on its card", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "**Deploy** done", options: {
    notice: " Data as of 10:00 ", links: [{label: "Dashboard", url: "https://dash.example.com/d?x=1"}],
  }});

  await ask(google);
  await deliver();

  const [submission] = (await ada.hooks.readHook()).submissions as
    (Submission & {description: {description: string; fields: unknown[]}})[];
  // Everything the card will show: the gadget's name, its owner's under it, and the rest.
  expect(submission.description.description).toContain(`signed "Ping Bot"`);
  expect(submission.description.fields).toEqual(expect.arrayContaining([
    {label: "Subtitle", kind: "inline", value: "Ada Lovelace's gadget"},
    {label: "Notice", kind: "text", value: "Data as of 10:00"},
    {label: "Links", kind: "json", value: JSON.stringify([{label: "Dashboard", url: "https://dash.example.com/d?x=1"}], null, 2)},
  ]));
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, submission.actionId);
  expect(google.cardsOf.get(said(google)[0])!.cardsV2).toEqual([{cardId: "bot-reply", card: {
    header: {title: "Ping Bot", subtitle: "Ada Lovelace's gadget"},
    sections: [{widgets: [
      {textParagraph: {text: "**Deploy** done", textSyntax: "MARKDOWN"}},
      {chipList: {chips: [{label: "Data as of 10:00", icon: {materialIcon: {name: "schedule"}}, disabled: true}]}},
      {buttonList: {buttons: [{
        text: "Dashboard", icon: {materialIcon: {name: "open_in_new"}}, type: "OUTLINED",
        onClick: {openLink: {url: "https://dash.example.com/d?x=1"}},
      }]}},
    ]}],
  }}]);
});

it("shows its owner's profile name to the approver of a reply as it is, Markdown punctuation and all", async () => {
  const google = mockGoogle();
  google.members.add("ops");
  const ops = await enabled("ops");
  await ops.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();

  const [submission] = (await ops.hooks.readHook()).submissions as (Submission & {description: {fields: unknown[]}})[];
  expect(submission.description.fields).toEqual(expect.arrayContaining([
    {label: "Subtitle", kind: "inline", value: "Ada *Ops*'s gadget"},
  ]));
});

it("refuses a reply whose card options are invalid, queueing nothing", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi", options: {links: [{label: "Bad", url: "javascript:alert(1)"}]}});

  await ask(google);
  await deliver();

  expect((await ada.hooks.readHook()).submissions).toEqual([]);
});

type DescribedSubmission = Submission & {description: {fields: {label: string; kind: string; value?: string; items?: string[]}[]}};

it("sends a reply with a notice and links, one with a calendar icon, as its approver saw it", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const text = "**Spec review** moved to Thursday.\n- Bring notes";
  await ada.hooks.setHookBehavior({reply: text, options: {notice: "As of 10:00", links: [
    {label: "Open spec", url: "https://docs.example.com/spec"},
    {label: "Open event", url: "https://calendar.example.com/e?id=1", icon: "calendar"},
  ]}});
  await ask(google);
  await deliver();

  const [submission] = (await ada.hooks.readHook()).submissions as DescribedSubmission[];
  expect(submission.description.actionKind.tag).toBe("chatAppReply");
  expect(submission.description.fields).toEqual([
    {label: "Subtitle", kind: "inline", value: "Ada Lovelace's gadget"},
    {label: "Message", kind: "text", value: text},
    {label: "Notice", kind: "text", value: "As of 10:00"},
    {label: "Links", kind: "json", value: JSON.stringify([
      {label: "Open spec", url: "https://docs.example.com/spec"},
      {label: "Open event", url: "https://calendar.example.com/e?id=1", icon: "calendar"},
    ], null, 2)},
  ]);
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, submission.actionId);
  const [sent] = said(google);
  expect(sent).toMatchObject({bearer: "Bearer app-token", body: {thread: {name: THREAD}}});
  expect(google.cardsOf.get(sent)).toEqual({
    cardsV2: [{cardId: "bot-reply", card: {
      header: {title: "Ping Bot", subtitle: "Ada Lovelace's gadget"},
      sections: [{widgets: [
        {textParagraph: {text, textSyntax: "MARKDOWN"}},
        {chipList: {chips: [{label: "As of 10:00", icon: {materialIcon: {name: "schedule"}}, disabled: true}]}},
        {buttonList: {buttons: [
          {text: "Open spec", icon: {materialIcon: {name: "open_in_new"}}, type: "OUTLINED",
            onClick: {openLink: {url: "https://docs.example.com/spec"}}},
          {text: "Open event", icon: {materialIcon: {name: "calendar_today"}}, type: "OUTLINED",
            onClick: {openLink: {url: "https://calendar.example.com/e?id=1"}}},
        ]}},
      ]}],
    }}],
    fallbackText: `Ping Bot: ${text}`,
  });

  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  const [stored] = [...new Set(google.messages.values())].filter(message => message.cardsV2?.[0]?.cardId === "bot-reply");
  const committed = await ada.hooks.runChatOperation(
    ada.facetName, ada.id, ada.props, queueId, "space.getMessage", [stored.name]) as ChatMessageInfo;
  expect(committed.cards).toEqual([{
    title: "Ping Bot", subtitle: "Ada Lovelace's gadget", text: `${text}\nAs of 10:00`,
    links: [
      {label: "Open spec", url: "https://docs.example.com/spec"},
      {label: "Open event", url: "https://calendar.example.com/e?id=1"},
    ],
  }]);
});

it("posts a heading, fields, a borderless link and collapsed details with no text, read alike pending and posted", async () => {
  const google = mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  const details = "    SELECT 1\n    FROM t";
  const pending = await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "space.post", ["", {
    heading: {title: "Deploy <prod> finished", subtitle: "api-worker v42 - 3 min", icon: "check"},
    fields: [
      {label: "Commit", value: "a1b2c3d fix: retry <timeouts>", icon: "code"},
      {label: "Checks", value: "Unit: passed\r\nE2E: passed"},
    ],
    links: [{label: "View logs", url: "https://ci.example.com/run/42", style: "borderless"}],
    details: {title: "Changed files", text: details},
  }]) as ChatMessageInfo;

  const [submission] = (await ada.hooks.readQueue(queueId) as {submissions: DescribedSubmission[]}).submissions;
  expect(submission.description.actionKind.tag).toBe("chatAppPost");
  // No message, its text being blank; every part apart, icons and styles included.
  expect(submission.description.fields).toEqual([
    {label: "Subtitle", kind: "inline", value: "Ada Lovelace's gadget"},
    {label: "Heading", kind: "inline", value: "Deploy <prod> finished"},
    {label: "Heading subtitle", kind: "inline", value: "api-worker v42 - 3 min"},
    {label: "Heading icon", kind: "inline", value: "check"},
    {label: "Fields", kind: "json", value: JSON.stringify([
      {label: "Commit", value: "a1b2c3d fix: retry <timeouts>", icon: "code"},
      {label: "Checks", value: "Unit: passed\nE2E: passed"},
    ], null, 2)},
    {label: "Details title", kind: "inline", value: "Changed files"},
    {label: "Details", kind: "text", value: details},
    {label: "Links", kind: "json", value: JSON.stringify(
      [{label: "View logs", url: "https://ci.example.com/run/42", style: "borderless"}], null, 2)},
  ]);

  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, submission.actionId);
  const [sent] = google.posted;
  expect(sent.bearer).toBe("Bearer app-token");
  expect(google.cardsOf.get(sent)).toEqual({
    cardsV2: [{cardId: "bot-reply", card: {
      header: {title: "Ping Bot", subtitle: "Ada Lovelace's gadget"},
      sections: [
        {widgets: [
          {decoratedText: {
            startIcon: {materialIcon: {name: "check_circle"}}, text: "<b>Deploy &lt;prod&gt; finished</b>",
            bottomLabel: "api-worker v42 - 3 min", wrapText: true,
          }},
          {decoratedText: {
            startIcon: {materialIcon: {name: "code"}}, topLabel: "Commit",
            text: "a1b2c3d fix: retry &lt;timeouts&gt;", wrapText: true,
          }},
          {decoratedText: {topLabel: "Checks", text: "Unit: passed<br>E2E: passed", wrapText: true}},
          {buttonList: {buttons: [
            {text: "View logs", type: "BORDERLESS", onClick: {openLink: {url: "https://ci.example.com/run/42"}}},
          ]}},
        ]},
        {
          header: "Changed files", collapsible: true, uncollapsibleWidgetsCount: 0,
          widgets: [{textParagraph: {text: details, textSyntax: "MARKDOWN"}}],
        },
      ],
    }}],
    fallbackText: "Ping Bot: Deploy <prod> finished - api-worker v42 - 3 min",
  });

  const card = {
    title: "Ping Bot",
    text: [
      "<b>Deploy &lt;prod&gt; finished</b>", "api-worker v42 - 3 min", "Commit", "a1b2c3d fix: retry &lt;timeouts&gt;",
      "Checks", "Unit: passed<br>E2E: passed", "Changed files", details,
    ].join("\n"),
    links: [{label: "View logs", url: "https://ci.example.com/run/42"}],
  };
  expect(pending).toMatchObject({text: "", cards: [card]});
  const [stored] = [...new Set(google.messages.values())];
  const committed = await ada.hooks.runChatOperation(
    ada.facetName, ada.id, ada.props, queueId, "space.getMessage", [stored.name]) as ChatMessageInfo;
  expect(committed).toMatchObject({text: "", cards: [{...card, subtitle: "Ada Lovelace's gadget"}]});
});

it("shows an approver what sets apart posts differing only in an icon, a style, or where a field's label ends", async () => {
  mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  const base = {
    heading: {title: "Deploy", icon: "check"},
    fields: [{label: "Status", value: "ok"}],
    links: [{label: "Logs", url: "https://ci.example.com/"}],
  };
  const variants = [
    base,
    {...base, heading: {title: "Deploy", icon: "alert"}},
    {...base, fields: [{label: "Status", value: "ok", icon: "check"}]},
    {...base, links: [{label: "Logs", url: "https://ci.example.com/", style: "filled"}]},
    {...base, fields: [{label: "A: B", value: "C"}]},
    {...base, fields: [{label: "A", value: "B: C"}]},
  ];
  for (const options of variants) {
    await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "space.post", ["", options]);
  }

  const {submissions} = await ada.hooks.readQueue(queueId) as {submissions: DescribedSubmission[]};
  const shown = submissions.map(submission => JSON.stringify(submission.description.fields));
  expect(new Set(shown).size).toBe(variants.length);
});

it("refuses a Chat bot post with blank text and nothing in its place, queueing nothing", async () => {
  mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  for (const options of [undefined, {notice: "As of 10:00"}, {links: [{label: "Open", url: "https://example.com/"}]},
    {details: {text: "More"}}, {fields: []}]) {
    await expect(Promise.resolve(ada.hooks.runChatOperation(
      ada.facetName, ada.id, ada.props, queueId, "space.post", [" \n", options])))
      .rejects.toThrow("A message needs some text.");
  }
  expect((await ada.hooks.readQueue(queueId) as {submissions: unknown[]}).submissions).toEqual([]);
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
    bearer: "Bearer app-token",
    body: {text: "Which gadget is this for?\n<i>status?</i>", thread: {name: elsewhere}, privateMessageViewer: {name: "users/bob"}},
  });
  const buttons = pickerButtons(google, list);
  expect(buttons.map(button => button.text).toSorted()).toEqual(["Echo Two", "Ping Bot"]);
  for (const button of buttons) {
    expect(button).toMatchObject({type: "OUTLINED", onClick: {action: {function: EVENTS_URL, parameters: [
      {key: "action", value: "pickBot"}, {key: "pickId", value: expect.any(String)},
      {key: "connectionId", value: expect.any(String)},
    ]}}});
  }

  await ask(google, {name: `${SPACE}/messages/followup`, argumentText: " and then?"});
  await deliver();
  expect((await ping.hooks.readHook()).received).toEqual([]);
  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["hi", "and then?"]);
});

/** The answer to a click that replaces the picker's cards with `text`. */
const pickerSays = (text: string) => ({hostAppDataAction: {chatDataAction: {updateMessageAction: {message: {cardsV2: [
  {cardId: "gadget-picker", card: {sections: [{widgets: [{textParagraph: {text, textSyntax: "MARKDOWN"}}]}]}},
]}}}}});

/**
 * `clicker` (Bob, the asker, unless set) clicks `button` of a picker at `eventTime`, as Google
 * sends the click.
 */
async function click(button: ChatCardButton, clicker = "bob", eventTime?: string): Promise<unknown> {
  if (!("action" in button.onClick)) throw new Error("Not a picker button.");
  const parameters = Object.fromEntries((button.onClick.action.parameters ?? []).map(({key, value}) => [key, value]));
  const response = await send({
    commonEventObject: {parameters},
    chat: {
      user: {name: `users/${clicker}`, type: "HUMAN"}, ...(eventTime ? {eventTime} : {}),
      buttonClickedPayload: {
        space: {name: SPACE, spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES"},
        message: {name: `${SPACE}/messages/picker`},
      },
    },
  });
  expect(response.status).toBe(200);
  return await response.json();
}

// Per test, as the space is.
const pickedThread = () => `${SPACE}/threads/T2`;
const bare = () => ({name: `${SPACE}/messages/bare`, argumentText: " status?", thread: {name: pickedThread()}});

/** Ping Bot and Echo Two answer in the space; Bob asks a question naming neither, and is asked which. */
async function picking(google: ReturnType<typeof mockGoogle>) {
  const ping = await enabled("ada", "Ping Bot");
  const echo = await enabled("ada", "Echo Two");
  await ask(google, bare());
  const [picker] = said(google);
  const buttons = pickerButtons(google, picker);
  return {ping, echo, picker, button: (text: string) => buttons.find(button => button.text === text)!};
}

const pickRows = async () => (await driverState()).entries.filter(([key]) => key.startsWith("pick:"));

it("does not say a question was sent to the gadget picked once its owner's account no longer authorizes it", async () => {
  const google = mockGoogle();
  const {ping, echo, button} = await picking(google);
  await refuseRefresh(google, ping, "invalid_grant");

  expect(await click(button("Echo Two"))).toEqual(pickerSays("That gadget is no longer connected to this conversation."));
  await deliver();

  expect((await echo.hooks.readHook()).received).toEqual([]);
  expect(await noteRows()).toEqual([]);
  // Nothing was picked, so that once she reconnects the picker still works.
  await reconnectAs(ping, "ada");
  expect(await click(button("Echo Two"))).toEqual(pickerSays("Sent to **Echo Two**."));
  await deliver();
  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["status?"]);
});

it("queues a question for the gadget its asker picks, once however often anyone clicks", async () => {
  const google = mockGoogle();
  const {ping, echo, picker, button} = await picking(google);
  expect(await pickRows()).toHaveLength(1);

  // Google sending the question again offers the same pick, which Google posts once.
  await ask(google, bare());
  expect(said(google).map(posted => posted.requestId)).toEqual([picker.requestId, picker.requestId]);
  expect(await pickRows()).toHaveLength(1);

  // Someone else's click changes nothing.
  expect(await click(button("Echo Two"), "carol")).toEqual({});
  expect(await click(button("Echo Two"))).toEqual(pickerSays("Sent to **Echo Two**."));
  await deliver();
  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["status?"]);
  expect(google.posted.filter(posted => posted.body.text === "*Echo Two*\nThinking...").map(posted => posted.body.thread))
    .toEqual([{name: pickedThread()}]);

  // Clicked again, either button, or the question sent again: nothing more is queued.
  expect(await click(button("Echo Two"))).toEqual(pickerSays("Sent to **Echo Two**."));
  expect(await click(button("Ping Bot"))).toEqual(pickerSays("Sent to **Echo Two**."));
  await ask(google, bare());
  await deliver();
  expect((await echo.hooks.readHook()).received).toHaveLength(1);
  expect((await ping.hooks.readHook()).received).toEqual([]);

  // The thread now follows the gadget picked.
  await ask(google, {name: `${SPACE}/messages/followup`, argumentText: " and then?", thread: {name: pickedThread()}});
  await deliver();
  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["status?", "and then?"]);
});

it("arms the alarm again for a pick's question when the click is sent again", async () => {
  const google = mockGoogle();
  const {echo, button} = await picking(google);
  await echo.hooks.setHookBehavior({failures: 1});
  await click(button("Echo Two"));
  await deliver();
  // The failed delivery is due again later; lose the alarm write that would deliver it.
  await runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => state.storage.deleteAlarm());

  await click(button("Echo Two"));

  expect((await driverState()).alarm).not.toBeNull();
});

it("forgets a pick 15 minutes on, and says so when it is clicked after", async () => {
  const google = mockGoogle();
  const {echo, button} = await picking(google);

  await later(15 * MINUTE + 1_000);
  expect(await pickRows()).toEqual([]);

  expect(await click(button("Echo Two"))).toEqual(
    pickerSays("That prompt expired. Mention me again or use `slug:` to pick a gadget."));
  await deliver();
  expect((await echo.hooks.readHook()).received).toEqual([]);
});

it("forgets each pick once it expires, by when it was made, and wakes for the next", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  vi.setSystemTime(Date.now() - 10 * MINUTE);
  try {
    await ask(google, {name: `${SPACE}/messages/old`, argumentText: " old?"});
  } finally {
    vi.useRealTimers();
  }
  await ask(google, {name: `${SPACE}/messages/new`, argumentText: " new?"});

  await later(5 * MINUTE + 1_000);

  const {entries, alarm} = await driverState();
  const picks = entries.filter(([key]) => key.startsWith("pick:")) as [string, {prompt: string; createdAt: number}][];
  expect(picks.map(([, pick]) => pick.prompt)).toEqual(["new?"]);
  expect(entries.filter(([key]) => key.startsWith("pickAt:"))).toHaveLength(1);
  expect(alarm).toBe(picks[0][1].createdAt + 15 * MINUTE + 1);
});

/** The buttons of the picker a click's answer redraws. */
function redrawn(answer: unknown): {widgets: ChatCardV2["card"]["sections"][number]["widgets"]; buttons: ChatCardButton[]} {
  const {cardsV2} = (answer as {hostAppDataAction: {chatDataAction: {updateMessageAction: {message: {cardsV2: ChatCardV2[]}}}}})
    .hostAppDataAction.chatDataAction.updateMessageAction.message;
  expect(cardsV2[0].cardId).toBe("gadget-picker");
  const {widgets} = cardsV2[0].card.sections[0];
  return {widgets, buttons: widgets.flatMap(widget => "buttonList" in widget ? widget.buttonList.buttons : [])};
}

it("offers the gadgets left once the one picked is gone, and queues the question for the one picked from those", async () => {
  const google = mockGoogle();
  const {ping, echo, button} = await picking(google);
  const third = await enabled("ada", "Third One");
  await echo.hooks.chatDisableHook();

  const {widgets, buttons} = redrawn(await click(button("Echo Two")));
  expect(widgets.slice(0, 2)).toEqual([
    {textParagraph: {text: "That gadget is no longer available. Choose another:"}},
    {textParagraph: {text: "<i>status?</i>"}},
  ]);
  expect(buttons.map(each => each.text).toSorted()).toEqual(["Ping Bot", "Third One"]);
  expect(await pickRows()).toHaveLength(1);

  expect(await click(buttons.find(each => each.text === "Third One")!)).toEqual(pickerSays("Sent to **Third One**."));
  await deliver();
  expect((await third.hooks.readHook()).received.map(info => info.prompt)).toEqual(["status?"]);
  expect((await ping.hooks.readHook()).received).toEqual([]);
  expect((await echo.hooks.readHook()).received).toEqual([]);
});

it("says a picked gadget is gone once every gadget here is turned off, queueing nothing", async () => {
  const google = mockGoogle();
  const {ping, echo, button} = await picking(google);
  await ping.hooks.chatDisableHook();
  await echo.hooks.chatDisableHook();

  expect(await click(button("Echo Two"))).toEqual(pickerSays("That gadget is no longer connected to this conversation."));
  expect((await echo.hooks.readHook()).received).toEqual([]);
});

it("repeats the start of the question on its picker, escaped", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  await ask(google, {name: `${SPACE}/messages/m`, argumentText: " <b>is</b>\n\n*this* on?"});

  expect(google.cardsOf.get(said(google)[0])!.cardsV2[0].card.sections[0].widgets[1])
    .toEqual({textParagraph: {text: "<i>&lt;b&gt;is&lt;/b&gt; *this* on?</i>"}});
});

it("says a picked gadget is gone once its owner has left the conversation, and stops its owner's gadgets", async () => {
  const google = mockGoogle();
  const {ping, echo, button} = await picking(google);
  google.members.delete("ada");

  expect(await pastOwnerCheck(() => click(button("Echo Two"))))
    .toEqual(pickerSays("That gadget is no longer connected to this conversation."));
  await ask(google, {name: `${SPACE}/messages/m3`, argumentText: " echo-two: hi"});
  await deliver();
  expect((await echo.hooks.readHook()).received).toEqual([]);
  expect((await ping.hooks.readHook()).received).toEqual([]);
  expect(said(google).at(-1)!.body.text).toBe(NOT_CONNECTED);
});

it("offers none of an owner's other gadgets once the one picked is gone and its owner has left, and stops them", async () => {
  const google = mockGoogle();
  const {ping, echo, button} = await picking(google);
  await echo.hooks.chatDisableHook();
  google.members.delete("ada");

  expect(await pastOwnerCheck(() => click(button("Echo Two"))))
    .toEqual(pickerSays("That gadget is no longer connected to this conversation."));
  expect((await driverState()).entries.filter(([key]) => key.startsWith("reg:"))).toEqual([]);
  await deliver();
  expect((await ping.hooks.readHook()).received).toEqual([]);
});

it("offers only the gadgets of the member who took the conversation over once the one picked is gone", async () => {
  const google = mockGoogle();
  const {echo, button} = await picking(google);
  await echo.hooks.chatDisableHook();
  google.members.delete("ada");
  // Ada has left, so Bob's gadget takes the conversation over, dropping her Ping Bot.
  await pastOwnerCheck(() => enabled("bob", "Bob Bot"));

  const {buttons} = redrawn(await click(button("Echo Two")));
  expect(buttons.map(each => each.text)).toEqual(["Bob Bot"]);
});

it("lists the gadgets left by name when the one picked is gone and more are left than fit as buttons", async () => {
  const google = mockGoogle();
  const {echo, button} = await picking(google);
  for (let i = 3; i <= 12; i++) await enabled("ada", `Bot ${i}`);
  await echo.hooks.chatDisableHook();

  const answer = await click(button("Echo Two")) as {hostAppDataAction: {chatDataAction: {updateMessageAction: {
    message: {cardsV2: ChatCardV2[]};
  }}}};
  const [card] = answer.hostAppDataAction.chatDataAction.updateMessageAction.message.cardsV2;
  expect(card.cardId).toBe("gadget-help");
  expect(card.card.header).toEqual({title: "That gadget is no longer available. Choose another:"});
  const listed = card.card.sections[0].widgets[0];
  expect("textParagraph" in listed && listed.textParagraph.text.split("\n")).toHaveLength(11);
  expect(JSON.stringify(listed)).toContain("`ping-bot:` Ping Bot");
  expect(JSON.stringify(listed)).not.toContain("echo-two");
  // Still open, to be answered by naming one.
  expect(await pickRows()).toHaveLength(1);
});

it("does not queue a question picked from a picker offered before the app was removed and added back", async () => {
  const google = mockGoogle();
  const {echo, button} = await picking(google);
  expect((await send({chat: {eventTime: new Date().toISOString(), removedFromSpacePayload: {space: {name: SPACE}}}})).status)
    .toBe(200);
  expect((await send(added(new Date().toISOString()))).status).toBe(200);

  expect(await click(button("Echo Two"))).toEqual(
    pickerSays("That prompt expired. Mention me again or use `slug:` to pick a gadget."));
  await deliver();
  expect((await echo.hooks.readHook()).received).toEqual([]);
  const {entries} = await driverState();
  // Only the question is kept, as seen, so that Google sending it again asks nothing.
  expect(entries.filter(([key]) => /^(pick|route|seen|msg):/.test(key)).map(([key]) => key)).toEqual([`seen:${bare().name}`]);
});

it("does not queue a question picked from a picker whose gadgets were all off when the app was removed, once one is back", async () => {
  const google = mockGoogle();
  const {ping, echo, button} = await picking(google);
  await ping.hooks.chatDisableHook();
  await echo.hooks.chatDisableHook();
  expect((await send({chat: {eventTime: new Date().toISOString(), removedFromSpacePayload: {space: {name: SPACE}}}})).status)
    .toBe(200);
  expect((await send(added(new Date().toISOString()))).status).toBe(200);
  await echo.hooks.chatEnableHook();

  expect(await click(button("Echo Two"))).toEqual(
    pickerSays("That prompt expired. Mention me again or use `slug:` to pick a gadget."));
  await deliver();
  expect((await echo.hooks.readHook()).received).toEqual([]);
});

it("still queues a question picked from a picker offered after a removal Google reports late", async () => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot");
  const echo = await enabled("ada", "Echo Two");
  const askedAt = Date.now();
  await ask(google, {...bare(), createTime: new Date(askedAt).toISOString()});
  const echoButton = pickerButtons(google, said(google)[0]).find(each => each.text === "Echo Two")!;
  // The app was removed a minute before the question, and added back before it was asked.
  const removal = {chat: {eventTime: new Date(askedAt - 60_000).toISOString(), removedFromSpacePayload: {space: {name: SPACE}}}};
  expect((await send(removal)).status).toBe(200);

  expect(await click(echoButton)).toEqual(pickerSays("Sent to **Echo Two**."));
  await deliver();
  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["status?"]);
  expect((await ping.hooks.readHook()).received).toEqual([]);
});

it("still delivers a question queued directly after a removal Google reports late, but not one asked before it", async () => {
  const google = mockGoogle();
  const ping = await enabled("ada");
  // On a clock the runtime will not wake the driver's alarm for, so both questions stay queued.
  vi.setSystemTime(Date.now() + 60_000);
  try {
    const askedAt = Date.now();
    await ask(google, {name: `${SPACE}/messages/before`, createTime: new Date(askedAt - 120_000).toISOString()});
    await ask(google, {name: `${SPACE}/messages/after`, createTime: new Date(askedAt).toISOString()});
    // The app was removed a minute before the second question, and added back before it was asked.
    const removal = {chat: {eventTime: new Date(askedAt - 60_000).toISOString(), removedFromSpacePayload: {space: {name: SPACE}}}};
    expect((await send(removal)).status).toBe(200);
    await runDurableObjectAlarm(driver());
  } finally {
    vi.useRealTimers();
  }
  expect((await ping.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/after`]);
});

it("does not queue a question picked from a picker offered before a removal Google reports without a time", async () => {
  const google = mockGoogle();
  const echo = await enabled("ada", "Echo Two");
  const ping = await enabled("ada", "Ping Bot");
  const askedAt = Date.now();
  const removedAt = new Date(askedAt - 120_000).toISOString();
  expect((await send({chat: {eventTime: removedAt, removedFromSpacePayload: {space: {name: SPACE}}}})).status).toBe(200);
  expect((await send(added(new Date(askedAt - 60_000).toISOString()))).status).toBe(200);
  const question = {...bare(), createTime: new Date(askedAt).toISOString()};
  await ask(google, question);
  const echoButton = pickerButtons(google, said(google).at(-1)!).find(each => each.text === "Echo Two")!;
  expect((await send({chat: {removedFromSpacePayload: {space: {name: SPACE}}}})).status).toBe(200);

  expect(await click(echoButton)).toEqual(
    pickerSays("That prompt expired. Mention me again or use `slug:` to pick a gadget."));
  // Nor is the question queued once Google sends it again after the app is added back, where only
  // Echo Two is left to take it.
  await ping.hooks.chatDisableHook();
  expect((await send(added(new Date().toISOString()))).status).toBe(200);
  await ask(google, question);
  await deliver();
  expect((await echo.hooks.readHook()).received).toEqual([]);
});

it("gives up on a click within Chat's wait counted from the click when the owner check is slow", async () => {
  const google = mockGoogle();
  const {button} = await picking(google);
  const {onClick} = button("Echo Two");
  if (!("action" in onClick)) throw new Error("Not a picker button.");
  const parameters = Object.fromEntries((onClick.action.parameters ?? []).map(({key, value}) => [key, value]));
  // An owner check slower than Chat waits for the click's answer, which no budget of its own ends.
  google.joinedDelayMs = 30_000;
  await tuneDriver({manualProbeAbort: true});
  try {
    const outcome = await runInDurableObject(driver(), async (instance: ChatHookDriver) => {
      vi.useFakeTimers({toFake: ["setTimeout", "clearTimeout", "Date"]});
      try {
        // Past the yes the question earned, so that the owner is asked about.
        vi.setSystemTime(Date.now() + 11_000);
        let settled = false;
        const clicked = instance.handleButtonClick({
          space: {name: SPACE, spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES"},
          user: {name: "users/bob", type: "HUMAN"}, parameters,
        }).then(() => "answered", () => "failed").finally(() => { settled = true; });
        await google.delayingJoined.promise;
        await vi.advanceTimersByTimeAsync(INTERACTION_DEADLINE_MS - 1);
        const early = settled;
        await vi.advanceTimersByTimeAsync(1);
        return {early, result: await clicked};
      } finally {
        await vi.advanceTimersByTimeAsync(google.joinedDelayMs);
        await (instance as unknown as TestDriver).waitOwnerProbe();
        vi.useRealTimers();
      }
    });

    expect(outcome).toEqual({early: false, result: "failed"});
  } finally {
    await tuneDriver({manualProbeAbort: undefined});
  }
});

it("lists the conversation's gadgets privately when asked for help", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");

  await ask(google, {argumentText: " help"});

  expect(said(google)).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), replyOption: "REPLY_MESSAGE_OR_FAIL",
    body: {text: expect.any(String), thread: {name: THREAD}, privateMessageViewer: {name: "users/bob"}},
  }]);
  const lines = said(google)[0].body.text.split("\n");
  expect(lines[0]).toBe("*Gadgets in this conversation*");
  expect(lines.slice(1, -1).toSorted()).toEqual(["- `echo-two:` Echo Two", "- `ping-bot:` Ping Bot"]);
  expect(lines.at(-1)).toBe("Mention me and start your message with one of these.");
  expect(google.cardsOf.get(said(google)[0])!.cardsV2[0].cardId).toBe("gadget-help");
  // Listed once, it is not listed again.
  expect((await ask(google, {argumentText: " help"})).status).toBe(200);
  expect(said(google)).toHaveLength(1);
});

it("lists more than 10 gadgets by name instead of offering a button for each", async () => {
  const google = mockGoogle();
  for (let i = 1; i <= 11; i++) await enabled("ada", `Bot ${i}`);

  await ask(google);

  const [list] = said(google);
  expect(google.cardsOf.get(list)!.cardsV2[0].cardId).toBe("gadget-help");
  expect(list.body.text.split("\n")[0]).toBe("*Which gadget is this for?*");
  expect(list.body.text).toContain("- `bot-11:` Bot 11");
  // Kept, with nothing to click, so that the question sent again draws the list again.
  expect((await pickRows()).map(([, pick]) => pick)).toEqual([{staticList: true, appGeneration: 0, createdAt: expect.any(Number)}]);
});

it("does not read back a message posted for an already-static gadget list", async () => {
  const google = mockGoogle();
  for (let i = 1; i <= 11; i++) await enabled("ada", `Bot ${i}`);
  google.failReadsOf = /\/messages\//;

  expect((await ask(google)).status).toBe(200);
  expect((await pickRows()).map(([, pick]) => pick)).toEqual([{staticList: true, appGeneration: 0, createdAt: expect.any(Number)}]);
});

it.each([
  {posted: "landed", failPosts: []},
  {posted: "landed with its response lost", failPosts: [{status: 503, lands: true}, {status: 503}, {status: 503}]},
])("lists the gadgets again, routing nothing, for a question sent again once its list $posted, though the thread was routed and a gadget turned off", async ({failPosts}) => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot");
  const echo = await enabled("ada", "Echo Two");
  const extra = [];
  for (let i = 3; i <= 11; i++) extra.push(await enabled("ada", `Bot ${i}`));
  google.failPosts = [...failPosts];
  expect((await ask(google, bare())).status).toBe(failPosts.length > 0 ? 500 : 200);
  await ask(google, {name: `${SPACE}/messages/carol`, argumentText: " echo-two: hi", thread: {name: pickedThread()}}, "carol");
  await deliver();
  // Ten left, which would fit as buttons.
  await extra[0].hooks.chatDisableHook();

  expect((await ask(google, bare())).status).toBe(200);
  await deliver();

  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["hi"]);
  expect((await ping.hooks.readHook()).received).toEqual([]);
  const answers = said(google);
  expect(new Set(answers.map(posted => posted.requestId)).size).toBe(1);
  expect(answers.map(posted => google.cardsOf.get(posted)!.cardsV2[0].cardId)).toEqual(answers.map(() => "gadget-help"));
  const lists = [...new Set(google.messages.values())].filter(message => message.cardsV2?.[0]?.cardId === "gadget-help");
  expect(lists).toHaveLength(1);
  expect((await pickRows()).map(([, pick]) => pick)).toEqual([{staticList: true, appGeneration: 0, createdAt: expect.any(Number)}]);
});

it("keeps a question's open pick when it is sent again after another question routed its thread", async () => {
  const google = mockGoogle();
  const {ping, echo, picker, button} = await picking(google);
  await ask(google, {name: `${SPACE}/messages/carol`, argumentText: " echo-two: hi", thread: {name: pickedThread()}}, "carol");
  await deliver();

  // Bob's question, sent again, is offered the same pick rather than following the thread to Echo Two.
  await ask(google, bare());
  await deliver();
  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["hi"]);
  expect(said(google).map(posted => posted.requestId)).toEqual([picker.requestId, picker.requestId]);

  expect(await click(button("Ping Bot"))).toEqual(pickerSays("Sent to **Ping Bot**."));
  await deliver();
  expect((await ping.hooks.readHook()).received.map(info => info.prompt)).toEqual(["status?"]);
  expect((await echo.hooks.readHook()).received).toHaveLength(1);
});

it("answers 500 when the picker can't be posted, so that Google sends the question again, offering the same pick", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  // Through every retry.
  google.failPosts = [{status: 503}, {status: 503}, {status: 503}];

  expect((await ask(google, bare())).status).toBe(500);
  expect(google.failPosts).toEqual([]);
  expect((await ask(google, bare())).status).toBe(200);

  const attempts = said(google);
  expect(attempts).toHaveLength(4);
  expect(new Set(attempts.map(posted => posted.requestId)).size).toBe(1);
  const pickers = new Set([...google.messages.values()].filter(message => message.sender?.type === "BOT"));
  expect(pickers.size).toBe(1);
  expect(await pickRows()).toHaveLength(1);
});

it("routes a thread to the gadget picked as of the click, after a question named another meanwhile", async () => {
  const google = mockGoogle();
  const start = Date.now() - 60_000;
  const at = (second: number) => new Date(start + second * 1_000).toISOString();
  const ping = await enabled("ada", "Ping Bot");
  const echo = await enabled("ada", "Echo Two");
  await ask(google, {...bare(), createTime: at(1)});
  const pingButton = pickerButtons(google, said(google)[0]).find(button => button.text === "Ping Bot")!;
  await ask(google, {
    name: `${SPACE}/messages/carol`, argumentText: " echo-two: hi", thread: {name: pickedThread()}, createTime: at(2),
  }, "carol");
  await deliver();

  expect(await click(pingButton, "bob", at(3))).toEqual(pickerSays("Sent to **Ping Bot**."));
  await ask(google, {
    name: `${SPACE}/messages/followup`, argumentText: " and then?", thread: {name: pickedThread()}, createTime: at(4),
  });
  await deliver();

  expect((await ping.hooks.readHook()).received.map(info => info.prompt)).toEqual(["status?", "and then?"]);
  expect((await echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(["hi"]);
});

it.each([
  {change: "every gadget turned off", act: async (gadgets: Awaited<ReturnType<typeof picking>>) => {
    await gadgets.ping.hooks.chatDisableHook();
    await gadgets.echo.hooks.chatDisableHook();
  }, clicked: "That gadget is no longer connected to this conversation.", received: []},
  {change: "more gadgets added than fit as buttons", act: async () => {
    for (let i = 3; i <= 11; i++) await enabled("ada", `Bot ${i}`);
  }, clicked: "Sent to **Echo Two**.", received: ["status?"]},
])("answers a question sent again once its picker was posted with that picker, though $change", async ({act, clicked, received}) => {
  const google = mockGoogle();
  const gadgets = await picking(google);
  await act(gadgets);

  expect((await ask(google, bare())).status).toBe(200);

  // Asked under the same request ID, which Google answers with the picker it posted.
  expect(said(google).map(posted => posted.requestId)).toEqual([gadgets.picker.requestId, gadgets.picker.requestId]);
  const appMessages = new Set([...google.messages.values()].filter(message => message.sender?.type === "BOT"));
  expect(appMessages.size).toBe(1);
  // And its buttons still pick.
  expect(await click(gadgets.button("Echo Two"))).toEqual(pickerSays(clicked));
  await deliver();
  expect((await gadgets.echo.hooks.readHook()).received.map(info => info.prompt)).toEqual(received);
});

it("lists the gadgets by name for a question sent again once its picker never posted and more gadgets were added, and keeps listing them", async () => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  // Through every retry.
  google.failPosts = [{status: 503}, {status: 503}, {status: 503}];
  expect((await ask(google, bare())).status).toBe(500);
  const extra = [];
  for (let i = 3; i <= 11; i++) extra.push(await enabled("ada", `Bot ${i}`));

  expect((await ask(google, bare())).status).toBe(200);
  // The pick is a list now, as Google holds it, though ten gadgets would fit as buttons again.
  expect((await pickRows()).map(([, pick]) => pick)).toEqual([{staticList: true, appGeneration: 0, createdAt: expect.any(Number)}]);
  await extra[0].hooks.chatDisableHook();
  expect((await ask(google, bare())).status).toBe(200);
  await deliver();

  const attempts = said(google);
  expect(new Set(attempts.map(posted => posted.requestId)).size).toBe(1);
  expect(attempts.map(posted => google.cardsOf.get(posted)!.cardsV2[0].cardId))
    .toEqual(["gadget-picker", "gadget-picker", "gadget-picker", "gadget-help", "gadget-help"]);
  const stored = [...new Set([...google.messages.values()].filter(posted => posted.sender?.type === "BOT"))];
  expect(stored.map(message => message.cardsV2?.[0])).toEqual([
    expect.objectContaining({cardId: "gadget-help", card: expect.objectContaining({header: {title: "Which gadget is this for?"}})}),
  ]);
  expect((await pickRows()).map(([, pick]) => pick)).toEqual([{staticList: true, appGeneration: 0, createdAt: expect.any(Number)}]);
  expect((await ping.hooks.readHook()).received).toEqual([]);
});

it("offers no picker for a question first answered that nothing was connected, unknown to it, once gadgets are", async () => {
  const google = mockGoogle();
  // Answered, though Google never says so, storing nothing; Google then sends the message again.
  google.failPosts = [{status: 408, lands: true}];
  expect((await ask(google, bare())).status).toBe(500);
  expect((await driverState()).entries).toEqual([]);
  const ping = await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");

  // Asked under the same request ID, which Google answers with what it posted first, echoing the
  // picker it was sent; reading that back shows it is no picker, so the pick has nothing to click.
  expect((await ask(google, bare())).status).toBe(200);
  expect((await pickRows()).map(([, pick]) => pick)).toEqual([{staticList: true, appGeneration: 0, createdAt: expect.any(Number)}]);
  expect((await ask(google, bare())).status).toBe(200);
  await deliver();

  const attempts = said(google);
  expect(new Set(attempts.map(posted => posted.requestId)).size).toBe(1);
  expect(attempts.map(posted => google.cardsOf.get(posted)!.cardsV2[0].cardId))
    .toEqual(["connect-space", "gadget-picker", "gadget-help"]);
  const stored = [...new Set([...google.messages.values()].filter(posted => posted.sender?.type === "BOT"))];
  expect(stored.map(message => message.cardsV2?.[0]?.cardId)).toEqual(["connect-space"]);
  expect((await ping.hooks.readHook()).received).toEqual([]);
});

it("says a pick expired when it ran out while its owner check awaited, queueing nothing", async () => {
  const google = mockGoogle();
  const {echo, button} = await picking(google);
  const start = Date.now();
  google.holdJoined = "ada";
  try {
    // Just within the pick's 15 minutes, long past the owner check's trust; then past them,
    // within the 10 s the owner check has to answer.
    vi.setSystemTime(start + 15 * MINUTE - 3_000);
    const clicked = click(button("Echo Two"));
    await vi.waitFor(() => expect(google.heldJoined).toBe(1));
    vi.setSystemTime(start + 15 * MINUTE + 2_000);
    google.holdJoined = undefined;

    expect(await clicked).toEqual(pickerSays("That prompt expired. Mention me again or use `slug:` to pick a gadget."));
  } finally {
    google.holdJoined = undefined;
    vi.useRealTimers();
  }

  const {entries} = await driverState();
  expect(entries.filter(([key]) => /^(pick|route|seen|msg):/.test(key))).toEqual([]);
  expect((await echo.hooks.readHook()).received).toEqual([]);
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

/** When a message was written, `minute` minutes into a conversation. */
const writtenAt = (minute: number) => new Date(Date.parse("2026-12-01T10:00:00Z") + minute * 60_000).toISOString();

it("sends bare follow-ups Google delivers out of order to the gadget their thread went to before both", async () => {
  const google = mockGoogle();
  const alpha = await enabled("ada", "Alpha");
  await enabled("ada", "Beta");
  await ask(google, {name: `${SPACE}/messages/named`, argumentText: " alpha: status?", createTime: writtenAt(0)});
  await deliver();
  await ask(google, {name: `${SPACE}/messages/third`, argumentText: " anything blocked?", createTime: writtenAt(2)});
  await deliver();
  await ask(google, {name: `${SPACE}/messages/second`, argumentText: " and deploys?", createTime: writtenAt(1)});
  await deliver();

  expect((await alpha.hooks.readHook()).received.map(info => info.prompt))
    .toEqual(["status?", "anything blocked?", "and deploys?"]);
  expect(google.posted.filter(posted => !posted.body.text.endsWith("\nThinking..."))).toEqual([]);
});

it("keeps a thread with the gadget named again in it when Google sends a message naming another, written in between, late", async () => {
  const google = mockGoogle();
  const alpha = await enabled("ada", "Alpha");
  const beta = await enabled("ada", "Beta");
  await ask(google, {name: `${SPACE}/messages/first`, argumentText: " alpha: a", createTime: writtenAt(0)});
  await deliver();
  await ask(google, {name: `${SPACE}/messages/third`, argumentText: " alpha: c", createTime: writtenAt(3)});
  await deliver();
  await ask(google, {name: `${SPACE}/messages/second`, argumentText: " beta: b", createTime: writtenAt(2)});
  await deliver();

  await ask(google, {name: `${SPACE}/messages/bare`, argumentText: " d"});
  await deliver();

  expect((await alpha.hooks.readHook()).received.map(info => info.prompt)).toEqual(["a", "c", "d"]);
  expect((await beta.hooks.readHook()).received.map(info => info.prompt)).toEqual(["b"]);
});

it("asks which gadget a late bare question is for, though only the one its thread went to since is left", async () => {
  const google = mockGoogle();
  const alpha = await enabled("ada", "Alpha");
  const beta = await enabled("ada", "Beta");
  await ask(google, {name: `${SPACE}/messages/first`, argumentText: " alpha: a", createTime: writtenAt(0)});
  await deliver();
  await ask(google, {name: `${SPACE}/messages/third`, argumentText: " beta: c", createTime: writtenAt(2)});
  await deliver();
  await alpha.hooks.chatDisableHook();

  // Asked of Alpha, whose thread it still was when it was written.
  await ask(google, {name: `${SPACE}/messages/second`, argumentText: " b", createTime: writtenAt(1)});
  await ask(google, {name: `${SPACE}/messages/named`, argumentText: " beta: d", createTime: writtenAt(1)});
  await deliver();

  expect((await alpha.hooks.readHook()).received.map(info => info.prompt)).toEqual(["a"]);
  expect((await beta.hooks.readHook()).received.map(info => info.prompt)).toEqual(["c", "d"]);
  expect(said(google).map(posted => posted.body.text.split("\n")[0])).toEqual(["Which gadget is this for?"]);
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

it("asks which gadget a late bare question is for when the one gadget its asker may prompt is not its thread's", async () => {
  const google = mockGoogle();
  const alpha = await enabled("ada", "Alpha");
  await enabled("ada", "Finance", []);
  const gamma = await enabled("ada", "Gamma");
  const written = Date.parse("2026-12-01T10:00:00Z");
  await ask(google, {name: `${SPACE}/messages/later`, argumentText: " gamma: b",
    createTime: new Date(written + 1000).toISOString()});
  await deliver();
  await gamma.hooks.chatDisableHook();

  // Alpha is the only gadget left that Bob may prompt, Finance being Ada's alone.
  await ask(google, {name: `${SPACE}/messages/late-bare`, argumentText: " d",
    createTime: new Date(written + 500).toISOString()});
  await deliver();

  expect((await alpha.hooks.readHook()).received).toEqual([]);
  const picker = said(google).at(-1)!;
  expect(picker.body.text.split("\n")[0]).toBe("Which gadget is this for?");
  expect(pickerButtons(google, picker).map(button => button.text)).toEqual(["Alpha"]);
});

it("asks which gadget a late bare question is for, rather than refusing it, when a later message routed its thread to a gadget its asker may not prompt", async () => {
  const google = mockGoogle();
  const docs = await enabled("ada", "Docs");
  await enabled("ada", "Finance", []);
  const written = Date.parse("2026-12-01T10:00:00Z");
  await ask(google, {name: `${SPACE}/messages/later`, argumentText: " finance: q4?",
    createTime: new Date(written + 1000).toISOString()}, "ada");
  await deliver();

  await ask(google, {name: `${SPACE}/messages/late-bare`, argumentText: " d",
    createTime: new Date(written + 500).toISOString()});
  await deliver();

  expect((await docs.hooks.readHook()).received).toEqual([]);
  const picker = said(google).at(-1)!;
  expect(picker.body.text.split("\n")[0]).toBe("Which gadget is this for?");
  expect(pickerButtons(google, picker).map(button => button.text)).toEqual(["Docs"]);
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

it.each(["Ada Lovelace", "Ada\nLovelace"])("shows a Chat bot connection's pending post with no sender, as its gadget wrote it, while the approver sees it signed by %j", async name => {
  const google = mockGoogle();
  google.names.ada = name;
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  const posted = await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "space.post", ["pong: hi"]) as ChatMessageInfo;

  const pages = await ada.hooks.runChatOperation(
    ada.facetName, ada.id, ada.props, queueId, "space.listMessages", [{}]) as ChatMessageInfo[][];
  // The card subtitle names the owner, whom the gadget may learn only through an authorized read.
  expect([posted, ...pages.flat()]).toEqual([posted, posted].map(() => expect.objectContaining({
    text: "", formattedText: "", cards: [{title: "Ping Bot", text: "pong: hi", links: []}],
  })));
  // Whom the app is to Google is first known once it posts.
  for (const info of [posted, ...pages.flat()]) expect(info).not.toHaveProperty("sender");
  // What posts, signed, is what the approver sees (as applied in the reply test above).
  const [post] = (await ada.hooks.readQueue(queueId) as {submissions: Submission[]}).submissions;
  expect(JSON.stringify(post.description)).toContain("Ada Lovelace's gadget");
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

it("shows a pending Chat bot post's notice and links in the conversation's messages, as its card will", async () => {
  mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "space.post",
    ["hello all", {notice: "As of 10:00", links: [{label: "Open", url: "https://example.com/"}]}]);

  const pages = await ada.hooks.runChatOperation(
    ada.facetName, ada.id, ada.props, queueId, "space.listMessages", [{}]) as ChatMessageInfo[][];
  expect(pages.flat().map(info => info.cards)).toEqual([[{
    title: "Ping Bot", text: "hello all\nAs of 10:00",
    links: [{label: "Open", url: "https://example.com/"}],
  }]]);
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
  expect(await push([message])).toBe(204);
  await deliver();

  expect((await watching.hooks.readHook()).received.map(info => info.id)).toEqual([message.name]);
  expect((await bot.hooks.readHook()).received).toEqual([]);
});

it("answers in a conversation for one person's gadgets, each under its own name, and through one hook per connection", async () => {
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

  // A second hook of the connection's is refused, and the first keeps answering until turned off.
  const received = async () => (await ada.hooks.readHook()).received.map(info => info.id);
  await ada.hooks.chatSubscribe(ada.facet);
  await expect(Promise.resolve(ada.hooks.chatEnableHook())).rejects.toThrow(
    "This connection already has an active hook in this conversation. " +
    "Disable or delete the existing hook first, then enable this one.");
  await ask(google);
  await deliver();
  expect(await received()).toEqual([`${SPACE}/messages/m1`]);

  await ada.hooks.chatDisablePreviousHook();
  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();
  expect(await received()).toEqual([`${SPACE}/messages/m1`]);

  await ada.hooks.chatEnableHook();
  await ask(google, {name: `${SPACE}/messages/m3`});
  await deliver();
  expect(await received()).toEqual([`${SPACE}/messages/m1`, `${SPACE}/messages/m3`]);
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

/** What `connected`, a connection of Ada's, says of its conversation. */
async function metadata({hooks, facetName, id, props}: Awaited<ReturnType<typeof connection>>) {
  const queueId = crypto.randomUUID();
  await hooks.chatStartSession(facetName, id, props, queueId);
  return (await hooks.openChatSession(facetName, id, props, queueId)).getMetadata();
}

/** Runs `run` on a deployment that names its Chat app `name`. */
async function withAppName(name: string | undefined, run: () => Promise<void>) {
  testEnv.CHAT_APP_NAME = name;
  try {
    await run();
  } finally {
    delete testEnv.CHAT_APP_NAME;
  }
}

it("tells a room's bot its names and whether it hears every message, leaves the latter out in a direct message, and says neither on a user's own connection", async () => {
  const google = mockGoogle();
  const bot = {connectionId: expect.stringMatching(UUID), appName: "Cloudflare OS", botName: "Ping Bot", slug: "ping-bot"};
  expect((await metadata(await connection("ada"))).bot).toEqual({...bot, listenAll: false});
  expect((await metadata(await connection("ada", "Ping Bot", undefined, true))).bot).toEqual({...bot, listenAll: true});
  expect(await metadata(await connection("ada", null))).not.toHaveProperty("bot");

  google.space = {spaceType: "DIRECT_MESSAGE", spaceThreadingState: "UNTHREADED_MESSAGES"};
  google.appDm = SPACE;
  const direct = await metadata(await connection("ada"));
  expect(direct.type).toBe("directMessage");
  expect(direct.bot).toEqual(bot);
  expect(direct.bot).not.toHaveProperty("listenAll");
});

it("tells a connection from the one that replaced it in the same room and mode", async () => {
  mockGoogle();
  const [first, second] = [await connection("ada"), await connection("ada")];
  const id = (await metadata(first)).bot!.connectionId;
  expect((await metadata(first)).bot!.connectionId).toBe(id);
  expect((await metadata(second)).bot!.connectionId).not.toBe(id);
});

it.each([
  ["cfos-staging", "cfos-staging"],
  [" Acme Bot ", "Acme Bot"],
  ["  ", "Cloudflare OS"],
  [undefined, "Cloudflare OS"],
])("goes by the name the deployment gives its app, %j, in what it tells the bot and on its hooks", async (name, appName) => {
  mockGoogle();
  await withAppName(name, async () => {
    const mentions = await connection("ada");
    expect((await metadata(mentions)).bot).toMatchObject({appName, botName: "Ping Bot", slug: "ping-bot"});
    await mentions.hooks.chatSubscribe(mentions.facet);
    expect(await mentions.hooks.readHookDescription()).toMatchObject({
      title: `Answer in Google Chat as the ${appName} app`,
      description: expect.stringContaining(`@mentions the ${appName} app in ${SPACE}`),
    });

    const listening = await connection("ada", "Ping Bot", undefined, true);
    await listening.hooks.chatSubscribe(listening.facet);
    expect(await listening.hooks.readHookDescription()).toMatchObject({
      title: "Listen to every message in a Google Chat conversation",
      description: expect.stringContaining(`@mention the ${appName} app.`),
    });
  });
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

it.each(["invalid_grant", "admin_policy_enforced"])(
  "does not hand an open Chat bot session a page once Google refuses its owner's credentials with %s while the page awaits authorization", async error => {
    const google = mockGoogle();
    const {message} = mention().chat.messagePayload;
    google.messages.set(message.name, message);
    const ada = await connection("ada");
    const queueId = crypto.randomUUID();
    await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
    const space = await ada.hooks.openChatSession(ada.facetName, ada.id, ada.props, queueId);
    const {thread} = await space.getThread(THREAD);
    using messages = await thread.listMessages();
    await ada.hooks.pauseObservation(queueId, "Read Google Chat thread messages");
    const page = Promise.resolve(messages.next());
    page.catch(() => {});
    await ada.hooks.waitForPausedObservation(queueId);

    // Which leaves her credentials' ID as it was, and her access token yet to run out.
    await refuseRefresh(google, ada, error);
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

it.each(["invalid_grant", "admin_policy_enforced"])(
  "does not post as the app once Google refuses its owner's credentials with %s while finding them in the conversation", async error => {
    const google = mockGoogle();
    const {ada, apply} = await replyWaiting(google);
    google.holdJoined = "ada";

    google.posted.length = 0;
    const applied = apply();
    await vi.waitFor(() => expect(google.heldJoined).toBe(1));
    await refuseRefresh(google, ada, error);
    google.holdJoined = undefined;

    await expect(applied).rejects.toThrow("Google no longer lets this connection act for the person who connected this gadget.");
    expect(google.posted).toEqual([]);
  });

it("does not post as the app once an admin's block outlasts its cooldown, until a refresh finds it lifted", async () => {
  const google = mockGoogle();
  // With no hook, so that no driver alarm asks Google about the block meanwhile.
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "space.post", ["hello all"]);
  const [post] = (await ada.hooks.readQueue(queueId) as {submissions: Submission[]}).submissions;
  const apply = () => Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, post.actionId));
  await refuseRefresh(google, ada, "admin_policy_enforced");

  vi.setSystemTime(Date.now() + MINUTE + 1_000);
  // Her access token has yet to run out, so posting asks Google for no other.
  await expect(apply()).rejects.toThrow("Google no longer lets this connection act for the person who connected this gadget.");
  expect(google.refreshes).toBe(1);
  expect(google.posted).toEqual([]);

  google.refresh = {subject: "ada"};
  expect(await runInDurableObject(accountOf(ada), (account: unknown) =>
    (account as {getGrantedAccountSubject(urlPattern: string): Promise<string | undefined>})
      .getGrantedAccountSubject(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern))).toBe("ada");
  await apply();
  expect(google.posted.map(posted => posted.body.text)).toEqual(["*Ping Bot*\nAda Lovelace's gadget\nhello all"]);
});

it("connects a gadget and posts its reply where the conversation hides its members, only while its owner and the app are in it", async () => {
  const google = mockGoogle();
  google.hideMembers = true;
  const {ada, apply} = await replyWaiting(google);
  expect((await ada.hooks.readHook()).received).toHaveLength(1);
  const describe = () => Promise.resolve(ada.hooks.chatDescribe(ada.facetName, ada.id, ada.props));
  google.spaceLists.length = 0;
  await expect(describe()).resolves.toMatchObject({title: "Project (bot: Ping Bot)"});
  expect(google.spaceLists.map(query => Object.fromEntries(new URLSearchParams(query)))).toEqual([
    {pageSize: "1000", filter: 'spaceType = "SPACE" OR spaceType = "GROUP_CHAT"'},
    {pageSize: "1000", filter: 'spaceType = "SPACE" OR spaceType = "GROUP_CHAT"', pageToken: "second"},
  ]);

  google.posted.length = 0;
  // Left, or invited and yet to join, though she may still open the conversation.
  for (const leave of [() => google.members.delete("ada"), () => google.memberStates.set("ada", "INVITED")]) {
    leave();
    await expect(describe()).rejects.toThrow("You are not a member of this conversation.");
    await expect(apply()).rejects.toThrow(OWNER_LEFT);
    google.members.add("ada");
    google.memberStates.clear();
  }
  google.appInSpace = false;
  await expect(describe()).rejects.toThrow("Add the Cloudflare OS app to this conversation");
  await expect(apply()).rejects.toThrow("spaces.get failed");
  expect(google.posted).toEqual([]);

  google.appInSpace = true;
  await apply();
  expect(said(google).map(posted => posted.body.text)).toEqual(["*Ping Bot*\nAda Lovelace's gadget\nhi"]);
});

it("fails, rather than finding its owner gone, when Google takes too long to say which conversations they are in", async () => {
  const google = mockGoogle();
  google.hideMembers = true;
  const {ada, apply} = await replyWaiting(google);
  await ada.hooks.chatSetProfileTimeout(ada.facetName, ada.id, ada.props, 200);
  google.posted.length = 0;
  google.holdSpaceLists = true;

  await expect(Promise.resolve(ada.hooks.chatDescribe(ada.facetName, ada.id, ada.props))).rejects.toThrow("timeout");
  await expect(apply()).rejects.toThrow("timeout");
  expect(google.posted).toEqual([]);
  expect(await hookAuthorities()).toEqual(["users/ada"]);

  google.holdSpaceLists = false;
  await apply();
  expect(said(google)).toHaveLength(1);
});

it("hands over questions where the conversation hides its members, until its owner leaves it", async () => {
  const google = mockGoogle();
  google.hideMembers = true;
  const ada = await enabled("ada");
  await aheadOfRuntime(async tick => {
    // Each once the last yes is no longer trusted.
    const askAgain = async (name: string) => {
      vi.setSystemTime(Date.now() + 11_000);
      const {status} = await ask(google, {name: `${SPACE}/messages/${name}`});
      await tick(0);
      return status;
    };
    expect(await askAgain("m1")).toBe(200);

    // Nobody can say while the app is out of the conversation, so the hook stays.
    google.appInSpace = false;
    expect(await askAgain("m2")).toBe(500);
    expect(await hookAuthorities()).toEqual(["users/ada"]);
    google.appInSpace = true;
    // Nor while her account is connected as Bob's, who is not asked in her place.
    await reconnectAs(ada, "bob");
    expect(await askAgain("m3")).toBe(500);
    expect(await hookAuthorities()).toEqual(["users/ada"]);
    await reconnectAs(ada, "ada");
    google.members.delete("ada");
    expect(await askAgain("m4")).toBe(200);
  });

  expect(await hookAuthorities()).toEqual([]);
  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});

/** Ada's Chat bot connection, its hook answering each question with a reply waiting for approval. */
async function replyWaiting(google: {messages: Map<string, ChatMessageRaw>}) {
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
  await deliver();
  const [reply] = (await ada.hooks.readHook()).submissions;
  return {ada, apply: () => Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId)),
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
  const {apply, attempted: attemptMarks} = await replyWaiting(google);
  const attempts = google.postAttempts;
  // The attempt's outcome is unknown, and Google then refuses to say whether Ada is still there.
  google.failNextPost = () => { google.appInSpace = false; };

  await expect(apply()).rejects.toThrow();
  expect(google.postAttempts - attempts).toBe(1);
  expect(await attemptMarks()).toHaveLength(1);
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

it("posts files with no text as the app, its card naming them", async () => {
  const google = mockGoogle();
  const ada = await connection("ada");
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "space.post",
    ["", {attachments: [{filename: "a.txt", mimeType: "text/plain", content: new Uint8Array([1]).buffer}]}]);
  const [post] = (await ada.hooks.readQueue(queueId) as {submissions: Submission[]}).submissions;

  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, post.actionId);

  expect(google.uploads).toBe(1);
  expect(google.posted.at(-1)!.body).toMatchObject(
    {attachment: [{attachmentDataRef: {resourceName: "media-1", attachmentUploadToken: "upload-1"}}]});
  expect(google.cardsOf.get(google.posted.at(-1)!)!.cardsV2[0].card.sections[0].widgets).toEqual([{decoratedText: {
    startIcon: {materialIcon: {name: "attach_file"}}, topLabel: "Attached file", text: "a.txt", wrapText: true,
  }}]);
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
  await ada.hooks.setHookBehavior({post: "hi"});

  await ask(google, {}, "ada", dm);
  await deliver();

  const {received, submissions} = await ada.hooks.readHook();
  expect(received.map(info => [info.id, info.threadId])).toEqual([[`${SPACE}/messages/m1`, undefined]]);
  expect((submissions as Submission[]).map(s => s.description.actionKind.tag)).toEqual(["chatAppReply"]);
});

it("replies in the asker's thread of a connected DM with the app that keeps conversations in threads", async () => {
  const google = mockGoogle();
  const dm: ChatSpaceRaw = {spaceType: "DIRECT_MESSAGE", spaceThreadingState: undefined, sessionState: "THREAD"};
  google.space = dm;
  google.appDm = SPACE;
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi", post: "new thread"});

  await ask(google, {}, "ada", dm);
  await deliver();

  const {received, submissions} = await ada.hooks.readHook();
  expect(received.map(info => info.threadId)).toEqual([THREAD]);
  expect((submissions as Submission[]).map(s => s.description.actionKind.tag)).toEqual(["chatAppReply", "chatAppPost"]);
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, (submissions as Submission[])[0].actionId);
  expect(said(google)).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), messageId: expect.stringMatching(/^client-/),
    replyOption: "REPLY_MESSAGE_OR_FAIL",
    body: {text: "*Ping Bot*\nAda Lovelace's gadget\nhi", thread: {name: THREAD}},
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

/** Whether a disconnect can reach the space's driver from now on. */
const reachable = (yes: boolean) => runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) =>
  yes ? state.storage.kv.delete("test:unreachable") : state.storage.kv.put("test:unreachable", true));

it("drops the hook of an account whose disconnect could not reach it, though nobody asks anything, trying again after a while", async () => {
  mockGoogle();
  const ada = await enabled("ada");
  const enabledAt = Date.now();
  const {alarm} = await driverState();
  expect(alarm).toBeGreaterThan(enabledAt + 23 * HOUR);
  expect(alarm).toBeLessThanOrEqual(enabledAt + 24 * HOUR);
  await reachable(false);
  await (accountOf(ada) as unknown as {revoke(): Promise<void>}).revoke();
  expect(await hookAuthorities()).toEqual(["users/ada"]);

  vi.setSystemTime(alarm!);
  try {
    await runDurableObjectAlarm(driver());
    // Failed again, so due soon, but not at once.
    expect(await hookAuthorities()).toEqual(["users/ada"]);
    const retry = (await driverState()).alarm!;
    expect(retry - Date.now()).toBe(15 * MINUTE);

    await reachable(true);
    vi.setSystemTime(retry);
    await runDurableObjectAlarm(driver());
  } finally {
    vi.useRealTimers();
  }
  expect(await hookAuthorities()).toEqual([]);
  expect((await driverState()).alarm).toBeNull();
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
  // The picker offered again, under the same request ID, which Google posts once.
  const [picker, again] = google.posted;
  expect(google.posted.map(posted => posted.body.text.split("\n")[0])).toEqual(Array(2).fill("Which gadget is this for?"));
  expect(again.requestId).toBe(picker.requestId);
});

it.each([
  {left: "the gadgets its asker may still prompt", echo: "restricted", ping: "open", says: "- `ping-bot:` Ping Bot"},
  {left: "that they may prompt none", echo: "restricted", ping: "off", says: "You don't have access to any gadgets in this conversation."},
  {left: "that nothing is connected", echo: "off", ping: "off", says: NOT_CONNECTED},
  {left: "that nothing is connected once their owner has left", echo: "open", ping: "open", ownerLeft: true, says: NOT_CONNECTED},
])("answers a request for help sent again after its list could not be posted with $left", async ({echo, ping, ownerLeft, says}) => {
  const google = mockGoogle();
  const pingBot = await enabled("ada", "Ping Bot");
  const echoTwo = await enabled("ada", "Echo Two");
  // Every attempt of the first delivery's post fails.
  google.failPosts = [{status: 503}, {status: 503}, {status: 503}];
  expect((await ask(google, {argumentText: " help"})).status).toBe(500);
  const [failed] = said(google);
  expect(failed.body.text).toContain("`echo-two:`");
  const posts = said(google).length;
  if (echo !== "open") await echoTwo.hooks.chatDisableHook();
  if (echo === "restricted") await enabled("ada", "Echo Two", ["users/alice"]);
  if (ping === "off") await pingBot.hooks.chatDisableHook();
  if (ownerLeft) google.members.delete("ada");

  const again = () => ask(google, {argumentText: " help"});
  if (ownerLeft) await pastOwnerCheck(again);
  else expect((await again()).status).toBe(200);
  await deliver();

  const answers = said(google).slice(posts);
  expect(answers).toHaveLength(1);
  expect(answers[0].requestId).toBe(failed.requestId);
  expect(answers[0].body.text).toContain(says);
  expect(answers[0].body.text).not.toContain("Echo Two");
  expect((await pingBot.hooks.readHook()).received).toEqual([]);
});

it("does not post a list of gadgets asked for before the app was removed once Google sends its question again after the app is added back", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  const question = {argumentText: " help", createTime: "2024-12-31T23:59:00Z"};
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

// ── Who may prompt ──────────────────────────────────────────────────

const NO_ACCESS = "You don't have access to any gadgets in this conversation.";
const NOT_THAT_GADGET = "You can't prompt that gadget.";
const threadNamed = (name: string) => ({name: `${SPACE}/threads/${name}`});
const prompts = async (connected: {hooks: {readHook(): Promise<{received: ChatMessageInfo[]}>}}) =>
  (await connected.hooks.readHook()).received.map(info => info.prompt);

it("lets only its owner and the people chosen prompt a gadget limited to them, telling anyone else alone", async () => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot", ["users/alice"]);

  await ask(google, {name: `${SPACE}/messages/by-ada`, argumentText: " from ada", thread: threadNamed("ada")}, "ada");
  await ask(google, {name: `${SPACE}/messages/by-alice`, argumentText: " from alice", thread: threadNamed("alice")}, "alice");
  expect((await ask(google, {name: `${SPACE}/messages/by-bob`, argumentText: " from bob", thread: threadNamed("bob")})).status)
    .toBe(200);
  await deliver();

  expect((await prompts(ping)).toSorted()).toEqual(["from ada", "from alice"]);
  expect(said(google)).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), replyOption: "REPLY_MESSAGE_OR_FAIL",
    body: {text: NO_ACCESS, thread: threadNamed("bob"), privateMessageViewer: {name: "users/bob"}},
  }]);
  expect(google.cardsOf.get(said(google)[0])!.cardsV2[0].cardId).toBe("access-denied");
  // Bob's question is neither queued, noted nor routed; only kept as answered, to forget in a day.
  const state = await driverState();
  expect(state.entries.filter(([key]) => key.includes("by-bob") || key.includes(threadNamed("bob").name))
    .map(([key]) => key.split(":")[0]).toSorted()).toEqual(["seen", "seenAt"]);
  expect(state.alarm).not.toBeNull();
});

it("keeps a refusal when the question is sent again after its thread has moved on to a gadget the asker may prompt", async () => {
  const google = mockGoogle();
  const open = await enabled("ada", "Bot A");
  await enabled("ada", "Bot B", ["users/alice"]);
  const follow = {name: `${SPACE}/messages/follow`, argumentText: " follow-up", thread: threadNamed("routed")};

  await ask(google, {name: `${SPACE}/messages/start`, argumentText: " bot-b: start", thread: threadNamed("routed")}, "alice");
  await ask(google, follow);
  await ask(google, {name: `${SPACE}/messages/switch`, argumentText: " bot-a: switch", thread: threadNamed("routed")});
  await deliver();
  // Lost, as if the object were reset before the refusal woke the alarm to forget it.
  await runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => state.storage.deleteAlarm());
  await ask(google, follow);
  await deliver();

  expect(await prompts(open)).toEqual(["switch"]);
  expect(said(google).map(posted => posted.body.text)).toEqual([NOT_THAT_GADGET]);
  const {entries, alarm} = await driverState();
  const seen = entries.find(([key]) => key === `seen:${follow.name}`)![1] as {at: number; denied: true};
  expect(seen.denied).toBe(true);
  expect(alarm).toBe(seen.at + 24 * 60 * 60_000);
});

it("has Google send a refused question again until its asker is told, still routing it nowhere", async () => {
  const google = mockGoogle();
  const open = await enabled("ada", "Bot A");
  await enabled("ada", "Bot B", ["users/alice"]);
  const follow = {name: `${SPACE}/messages/follow`, argumentText: " follow-up", thread: threadNamed("routed")};
  const seen = async () => (await driverState()).entries.find(([key]) => key === `seen:${follow.name}`)?.[1];

  await ask(google, {name: `${SPACE}/messages/start`, argumentText: " bot-b: start", thread: threadNamed("routed")}, "alice");
  await deliver();
  const beforeFail = said(google).length;
  google.failPosts = [{status: 503}, {status: 503}, {status: 503}];
  expect((await ask(google, follow)).status).toBe(500);
  const [failed] = said(google).slice(beforeFail);
  expect(failed.body.text).toBe(NOT_THAT_GADGET);
  expect(await seen()).toEqual({at: expect.any(Number), denied: "gadget"});

  await ask(google, {name: `${SPACE}/messages/switch`, argumentText: " bot-a: switch", thread: threadNamed("routed")});
  const posts = said(google).length;
  expect((await ask(google, follow)).status).toBe(200);
  await deliver();

  const [told] = said(google).slice(posts);
  expect(told).toMatchObject({requestId: failed.requestId,
    body: {text: NOT_THAT_GADGET, thread: threadNamed("routed"), privateMessageViewer: {name: "users/bob"}}});
  expect(await prompts(open)).toEqual(["switch"]);
  expect(await seen()).toEqual({at: expect.any(Number), denied: true});
  expect((await ask(google, follow)).status).toBe(200);
  expect(said(google)).toHaveLength(posts + 1);
});

it.each([
  {told: "was told", failPosts: [], status: 200},
  {told: "was never told", failPosts: [{status: 503}, {status: 503}, {status: 503}], status: 500},
])("forgets a refusal its asker $told, a day on", async ({failPosts, status}) => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot", []);
  await aheadOfRuntime(async tick => {
    google.failPosts = [...failPosts];
    expect((await ask(google)).status).toBe(status);
    expect((await driverState()).entries.filter(([key]) => key.startsWith("seen"))).toHaveLength(2);
    await tick(24 * HOUR);
    expect((await driverState()).entries.filter(([key]) => key.startsWith("seen"))).toEqual([]);
  });
});

it("lets only its owner prompt a gadget limited to nobody else", async () => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot", []);

  await ask(google, {name: `${SPACE}/messages/by-ada`, argumentText: " mine"}, "ada");
  await ask(google, {name: `${SPACE}/messages/by-alice`, argumentText: " mine too?"}, "alice");
  await deliver();

  expect(await prompts(ping)).toEqual(["mine"]);
  expect(said(google).map(posted => posted.body)).toEqual([
    {text: NO_ACCESS, thread: {name: THREAD}, privateMessageViewer: {name: "users/alice"}},
  ]);
});

it("lists and routes to only the gadgets an asker may prompt, telling them of no other", async () => {
  const google = mockGoogle();
  const open = await enabled("ada", "Bot A");
  const limited = await enabled("ada", "Bot B", ["users/alice"]);

  await ask(google, {name: `${SPACE}/messages/help`, argumentText: " help", thread: threadNamed("help")});
  expect(said(google).at(-1)!.body.text.split("\n").slice(1, -1)).toEqual(["- `bot-a:` Bot A"]);

  // Naming Bot B tells Bob no more than naming no gadget does: both are ordinary text.
  await ask(google, {name: `${SPACE}/messages/named`, argumentText: " bot-b: secret", thread: threadNamed("named")});
  await ask(google, {name: `${SPACE}/messages/unknown`, argumentText: " bot-x: secret", thread: threadNamed("unknown")});
  expect(said(google)).toHaveLength(1);

  // Alice routes a thread to Bot B, where Bob's follow-up goes to neither.
  await ask(google, {name: `${SPACE}/messages/start`, argumentText: " bot-b: start", thread: threadNamed("routed")}, "alice");
  await ask(google, {name: `${SPACE}/messages/follow`, argumentText: " follow-up", thread: threadNamed("routed")});
  expect(said(google).at(-1)!.body)
    .toEqual({text: NOT_THAT_GADGET, thread: threadNamed("routed"), privateMessageViewer: {name: "users/bob"}});

  // Bot A is the one gadget Bob may prompt, so a bare question goes to it.
  await ask(google, {name: `${SPACE}/messages/bare`, argumentText: " hi", thread: threadNamed("new")});
  await deliver();
  expect(said(google)).toHaveLength(2);
  expect((await prompts(open)).toSorted()).toEqual(["bot-b: secret", "bot-x: secret", "hi"]);
  expect(await prompts(limited)).toEqual(["start"]);
});

it("offers an asker a pick of only the gadgets they may prompt", async () => {
  const google = mockGoogle();
  await enabled("ada", "Bot A");
  await enabled("ada", "Bot B", ["users/alice"]);
  await enabled("ada", "Bot C");

  await ask(google, {argumentText: " hi"});

  const [picker] = said(google);
  expect(pickerButtons(google, picker).map(button => button.text).toSorted()).toEqual(["Bot A", "Bot C"]);
});

it.each([
  {card: "picker", question: " hi", more: 0},
  {card: "list of more gadgets than fit as buttons", question: " hi", more: 9},
  {card: "help", question: " help", more: 0},
])("names no gadget its asker may no longer prompt when the $card is retried, but answers again for the rest", async ({question, more}) => {
  const google = mockGoogle();
  const secret = await enabled("ada", "Secret Bot");
  await enabled("ada", "Bot C");
  for (let i = 0; i < more; i++) await enabled("ada", `Extra ${i}`);
  // The first attempt fails, never landing, once the owner has limited who may prompt a gadget it names.
  google.holdPosts = true;
  google.failPosts = [{status: 503}];

  const asked = ask(google, {argumentText: question});
  await vi.waitFor(() => expect(google.heldPosts).toBe(1));
  await secret.hooks.chatDisableHook();
  await enabled("ada", "Secret Bot", ["users/alice"]);
  google.holdPosts = false;
  expect((await asked).status).toBe(500);
  expect(said(google)).toHaveLength(1);

  expect((await ask(google, {argumentText: question})).status).toBe(200);
  const [first, second, ...rest] = said(google).map(posted => ({
    requestId: posted.requestId, card: JSON.stringify(google.cardsOf.get(posted)),
  }));
  expect(rest).toEqual([]);
  expect(first.card).toContain("Secret Bot");
  expect(second.requestId).toBe(first.requestId);
  expect(second.card).toContain("Bot C");
  expect(second.card).not.toContain("Secret Bot");
});

it.each([
  {change: "it is opened to them", owner: "ada"},
  {change: "another person's gadget answers instead", owner: "bob"},
])("refuses no one help who may prompt a gadget by the time the refusal is retried, listing it instead, as $change", async ({owner}) => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot", ["users/alice"]);
  google.holdPosts = true;
  google.failPosts = [{status: 503}];

  const asked = ask(google, {argumentText: " help"});
  await vi.waitFor(() => expect(google.heldPosts).toBe(1));
  await ping.hooks.chatDisableHook();
  await enabled(owner, "Ping Bot");
  google.holdPosts = false;
  expect((await asked).status).toBe(500);
  expect((await ask(google, {argumentText: " help"})).status).toBe(200);

  expect(said(google).map(posted => google.cardsOf.get(posted)!.cardsV2[0].cardId)).toEqual(["access-denied", "gadget-help"]);
});

it.each([
  {card: "picker", question: " hi", timed: true}, {card: "picker", question: " hi", timed: false},
  {card: "help", question: " help", timed: true}, {card: "help", question: " help", timed: false},
])("posts no $card once the app is removed while it is retried, nor when its question comes again (removal timed: $timed)", async ({question, timed}) => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  const asking = {argumentText: question, createTime: new Date(Date.now() - 1_000).toISOString()};
  google.holdPosts = true;
  google.failPosts = [{status: 503}];

  const asked = ask(google, asking);
  await vi.waitFor(() => expect(google.heldPosts).toBe(1));
  const now = new Date().toISOString();
  expect((await send({chat: {...timed && {eventTime: now}, removedFromSpacePayload: {space: {name: SPACE}}}})).status).toBe(200);
  google.holdPosts = false;
  expect((await asked).status).toBe(500);
  expect(await pickRows()).toEqual([]);
  expect((await send(added(new Date().toISOString()))).status).toBe(200);
  expect((await ask(google, asking)).status).toBe(200);

  expect(said(google)).toHaveLength(1);
});

it.each([
  {card: "picker", gadgets: 2}, {card: "list of more gadgets than fit as buttons", gadgets: 11},
])("forgets a pick whose $card never landed once the app is removed without a time, offering it no more", async ({gadgets}) => {
  const google = mockGoogle();
  for (let i = 1; i <= gadgets; i++) await enabled("ada", `Bot ${i}`);
  google.failPosts = [{status: 503}, {status: 503}, {status: 503}];
  expect((await ask(google, bare())).status).toBe(500);
  expect((await send({chat: {removedFromSpacePayload: {space: {name: SPACE}}}})).status).toBe(200);
  expect((await send(added(new Date().toISOString()))).status).toBe(200);

  expect((await ask(google, bare())).status).toBe(200);
  expect(said(google)).toHaveLength(3);
  expect(await pickRows()).toEqual([]);
});

it("keeps an open pick when its question comes again after its asker may prompt none of its gadgets, refusing at the click", async () => {
  const google = mockGoogle();
  const a = await enabled("ada", "Bot A");
  const c = await enabled("ada", "Bot C");
  await ask(google, {argumentText: " hi"});
  const [picker] = said(google);
  const button = pickerButtons(google, picker).find(each => each.text === "Bot A")!;
  const pick = await pickRows();
  await a.hooks.chatDisableHook();
  await c.hooks.chatDisableHook();
  await enabled("ada", "Bot B", ["users/alice"]);

  await ask(google, {argumentText: " hi"});

  // Refused under the request ID the picker was posted with, which Google keeps the picker under.
  expect(said(google).map(posted => [posted.requestId, posted.body.text.split("\n")[0]]))
    .toEqual([[picker.requestId, "Which gadget is this for?"], [picker.requestId, NO_ACCESS]]);
  expect([...google.messages.values()].filter(message => message.sender?.type === "BOT")).toHaveLength(1);
  expect(await pickRows()).toEqual(pick);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("seen:"))).toEqual([]);
  expect(await click(button)).toEqual(pickerSays("That gadget is no longer connected to this conversation."));
});

it("refuses, forgetting its pick, a question sent again after its picker never landed and its asker lost access", async () => {
  const google = mockGoogle();
  const a = await enabled("ada", "Bot A");
  const c = await enabled("ada", "Bot C");
  // Through every retry.
  google.failPosts = [{status: 503}, {status: 503}, {status: 503}];
  expect((await ask(google, {argumentText: " hi"})).status).toBe(500);
  expect(await pickRows()).toHaveLength(1);
  await a.hooks.chatDisableHook();
  await c.hooks.chatDisableHook();
  await enabled("ada", "Bot B", ["users/alice"]);

  expect((await ask(google, {argumentText: " hi"})).status).toBe(200);
  expect((await ask(google, {argumentText: " hi"})).status).toBe(200);

  const landed = [...google.messages.values()].filter(message => message.sender?.type === "BOT");
  expect(landed.map(message => message.cardsV2?.[0].cardId)).toEqual(["access-denied"]);
  // Three failed picker attempts, then the refusal, once.
  expect(said(google).map(posted => posted.body.text.split("\n")[0]))
    .toEqual([...Array(3).fill("Which gadget is this for?"), NO_ACCESS]);
  expect(await pickRows()).toEqual([]);
  expect((await driverState()).entries.filter(([key]) => key.startsWith("seen:")).map(([, entry]) => entry))
    .toEqual([{at: expect.any(Number), denied: true}]);
});

it("refuses a follow-up in a thread routed to a gadget its asker may not prompt, and offers a pick once that gadget is gone", async () => {
  const google = mockGoogle();
  const deploy = await enabled("ada", "Deploy", []);
  const docs = await enabled("ada", "Docs");
  await ask(google, {name: `${SPACE}/messages/start`, argumentText: " deploy: ship it", thread: threadNamed("T")}, "ada");
  await deliver();
  await ask(google, {name: `${SPACE}/messages/carol`, argumentText: " and docs?", thread: threadNamed("T")}, "carol");
  expect(said(google).at(-1)!.body)
    .toEqual({text: NOT_THAT_GADGET, thread: threadNamed("T"), privateMessageViewer: {name: "users/carol"}});

  await deploy.hooks.chatDisableHook();
  await ask(google, {name: `${SPACE}/messages/carol-again`, argumentText: " still there?", thread: threadNamed("T")}, "carol");
  await deliver();

  const picker = said(google).at(-1)!;
  expect(picker.body.text.split("\n")[0]).toBe("Which gadget is this for?");
  expect(pickerButtons(google, picker).map(button => button.text)).toEqual(["Docs"]);
  expect(await prompts(deploy)).toEqual(["ship it"]);
  expect(await prompts(docs)).toEqual([]);
});

it("stops a departed owner's gadgets when someone they did not allow asks, saying nothing is connected", async () => {
  const google = mockGoogle();
  const ping = await enabled("ada", "Ping Bot", []);
  google.members.delete("ada");

  await ask(google);
  // Ada back in the conversation finds her gadget stopped, not refusing Bob.
  google.members.add("ada");
  await ask(google, {name: `${SPACE}/messages/m2`});
  await deliver();

  expect(await prompts(ping)).toEqual([]);
  expect(said(google).map(posted => posted.body)).toEqual(Array.from({length: 2}, () => ({
    text: NOT_CONNECTED, thread: {name: THREAD}, privateMessageViewer: {name: "users/bob"},
  })));
});

it.each([
  {who: "anyone", allowed: undefined as string[] | undefined, snippet: "", from: "anyone in that conversation"},
  {who: "its owner alone", allowed: [], snippet: " Hooks on this connection can be prompted only by you.",
    from: "you in that conversation"},
  {who: "its owner, named among those chosen", allowed: ["users/ada"],
    snippet: " Hooks on this connection can be prompted only by you.", from: "you in that conversation"},
  {who: "its owner and two people", allowed: ["users/alice", "users/carol"],
    snippet: " Hooks on this connection can be prompted only by you and 2 people you chose.",
    from: "you and 2 people you chose in that conversation"},
])("says who may prompt a gadget for $who where it connects and on its hook", async ({allowed, snippet, from}) => {
  mockGoogle();
  const {hooks, facet, facetName, id, props} = await connection("ada", "Ping Bot", allowed);

  await expect(hooks.chatDescribe(facetName, id, props)).resolves.toMatchObject(
    {snippet: `Answers in Google Chat as the Cloudflare OS app, signed "Ping Bot".${snippet}`});
  await hooks.chatSubscribe(facet);
  expect((await hooks.readHookDescription())?.description).toBe(
    `Call this hook with each message that @mentions the Cloudflare OS app in ${SPACE}, or is sent to it directly ` +
    `there, from ${from}. It can read that conversation as you and queue replies as the app, signed "Ping Bot", ` +
    `for approval. While a question waits, the app also posts and updates a public status message there, signed ` +
    `"Ping Bot", saying it is thinking, still working, waiting for your approval, sending, or was not allowed to post, ` +
    "without asking you.");
});

it("limits no one in its owner's direct message with the app, where no one else is", async () => {
  const google = mockGoogle();
  google.space = {spaceType: "DIRECT_MESSAGE", spaceThreadingState: "UNTHREADED_MESSAGES"};
  google.appDm = SPACE;
  const {hooks, facet, facetName, id, props} = await connection("ada", "Ping Bot", []);

  await expect(hooks.chatDescribe(facetName, id, props)).resolves.toMatchObject(
    {snippet: "Answers in Google Chat as the Cloudflare OS app, signed \"Ping Bot\"."});
  await hooks.chatSubscribe(facet);
  expect((await hooks.readHookDescription())?.description).toContain("from anyone in that conversation.");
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
 * see where a reply waits for approval for longer than the 2 s before it is said, and SENDING,
 * which then follows it.
 */
const edits = (google: {patched: {name: string; text: string}[]}) => google.patched
  .filter(patched => patched.text !== WAITING_APPROVAL && patched.text !== SENDING).map(patched => [patched.name, patched.text]);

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
      await statusesPosted();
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
])("says publicly once handed a question that a gadget in $kind is thinking, and that it is still working a minute on", async ({dm}) => {
  const google = mockGoogle();
  if (dm) {
    google.space = IN_DM;
    google.appDm = SPACE;
  }
  const ada = await enabled("ada");
  await (dm ? askInDm(google) : ask(google));
  await deliver();
  expect(google.posted).toEqual([{
    bearer: "Bearer app-token", requestId: expect.stringMatching(UUID), messageId: expect.stringMatching(/^client-[0-9a-f-]{36}$/),
    replyOption: dm ? null : "REPLY_MESSAGE_OR_FAIL",
    body: {text: THINKING, ...(dm ? {} : {thread: {name: THREAD}})},
  }]);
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

it("settles no other question in a thread when the gadget replies to a refused message there", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada", "Ping Bot", ["users/alice"]);
  await ask(google, {}, "alice");
  await deliver();
  const refused = `${SPACE}/messages/by-bob`;
  await ask(google, {name: refused, argumentText: " me too"});
  expect((await driverState()).entries.find(([key]) => key === `seen:${refused}`)?.[1])
    .toEqual({at: expect.any(Number), denied: true});

  const reply = await queueReply(ada, refused);
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId);

  // A reply names the message it answers, here no question: Alice's still waits for its own.
  expect(google.deleted).toEqual([]);
  expect(await noteRows()).toHaveLength(1);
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
  // Public cards headed by the gadget's name alone: no icon, and no owner's name.
  expect(google.patchedCards.slice(1).map(patched => patched.cardsV2)).toEqual([
    [{cardId: "bot-status", card: {header: {title: "Ping Bot"}, sections: [{widgets: [
      {textParagraph: {text: "Finished. Waiting for owner approval to post"}},
      {chipList: {chips: [{label: "Waiting for approval", icon: {materialIcon: {name: "schedule"}}, disabled: true}]}},
    ]}]}}],
    [{cardId: "bot-status", card: {header: {title: "Ping Bot"}, sections: [{widgets: [
      {textParagraph: {text: "This bot was not allowed to post its response."}},
    ]}]}}],
  ]);
  // Its fallback, which the edits leave as posted, names no stage, so stays true once denied.
  expect(google.messages.get(status)?.fallbackText).toBe("Ping Bot: Open Google Chat for question status");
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

    google.holdPostOf = "*Ping Bot*\nAda Lovelace's gadget\nhi";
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

  expect(google.posted.map(posted => posted.body.text)).toEqual([THINKING, "*Ping Bot*\nAda Lovelace's gadget\nhi"]);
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

it("forgets a week later which gadget a thread's questions went to", async () => {
  const google = mockGoogle();
  await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");
  await ask(google, {argumentText: " echo-two: hi"});
  await deliver();
  // A day on, the question's note and its resends are done with.
  await later(25 * 3_600_000);
  const {entries} = await driverState();
  expect(entries.filter(([key]) => /^(note|seen)/.test(key))).toEqual([]);
  const route = entries.find(([key]) => key === `route:${THREAD}`)?.[1] as {at: number} | undefined;
  const routedAt = route!.at;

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
  await ask(google);
  try {
    await vi.waitFor(() => expect(google.heldPosts).toBe(1));
    await handedOver();
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
    await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId);
  } finally {
    google.holdPostOf = undefined;
  }

  await vi.waitFor(async () => expect(await noteRows()).toEqual([]));
  const [status] = postedNames(google, THINKING);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
});

it("says nothing of a question the Workshop won't start a firing for, until it does", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({admissionFailures: 1});
  await ask(google);
  await deliver();
  expect((await ada.hooks.readHook()).firings).toBe(1);

  // Nor does denying a post its gadget made for no question say it was not allowed to answer.
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "message.reply", [`${SPACE}/messages/m1`, "hi"]);
  const [post] = (await ada.hooks.readQueue(queueId) as {submissions: Submission[]}).submissions;
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, post.actionId);
  expect(google.posted).toEqual([]);

  await later(5 * MINUTE);
  expect(google.posted.map(posted => posted.body.text)).toEqual([THINKING]);
  expect((await ada.hooks.readHook()).received).toHaveLength(1);
});

it("posts no status message for a question already answered when the Workshop starts its firing", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({admissionFailures: 1});
  await ask(google);
  await deliver();
  const queueId = crypto.randomUUID();
  await ada.hooks.chatStartSession(ada.facetName, ada.id, ada.props, queueId);
  await ada.hooks.runChatOperation(ada.facetName, ada.id, ada.props, queueId, "message.reply", [`${SPACE}/messages/m1`, "hi"]);
  const [post] = (await ada.hooks.readQueue(queueId) as {submissions: Submission[]}).submissions;
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, post.actionId);
  expect(await noteRows()).toEqual([]);

  await later(5 * MINUTE);
  expect((await ada.hooks.readHook()).received).toHaveLength(1);
  expect(google.posted.map(posted => posted.body.text)).toEqual(["*Ping Bot*\nAda Lovelace's gadget\nhi"]);
  expect(google.deleted).toEqual([]);
});

it("starts no question once the app is removed while its owner's credentials are checked", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({admissionFailures: 1});
  await ask(google);
  await deliver();
  const account = <T>(act: (kv: DurableObjectState["storage"]["kv"]) => T) =>
    runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => act(state.storage.kv));
  const credentialsId = await runInDurableObject(accountOf(ada), (instance: unknown) =>
    (instance as {getCredentialsId(): Promise<string>}).getCredentialsId());
  const [, row] = (await driverState()).entries.find(([key]) => key.startsWith("msg:"))!;
  const {queuedFor} = (row as {message: {queuedFor: ChatAppQuestion}}).message;

  await account(kv => kv.put("test:holdCredentials", true));
  let handedTo: boolean | undefined;
  const started = callDriver(async instance => {
    handedTo = await instance.startQuestion(queuedFor, `${SPACE}/messages/m1`, credentialsId);
  });
  try {
    await vi.waitFor(async () => expect(await account(kv => kv.get("test:credentialsHeld"))).toBe(true));
    const removal = {eventTime: new Date().toISOString(), removedFromSpacePayload: {space: {name: SPACE}}};
    expect((await send({chat: removal})).status).toBe(200);
  } finally {
    await account(kv => kv.delete("test:holdCredentials"));
  }
  await started;

  expect(handedTo).toBe(false);
  expect(await noteRows()).toEqual([]);
  expect(google.postAttempts).toBe(0);
});

it("says nothing of a question the Workshop never starts a firing for", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({admissionFailures: 100});
  await ask(google);
  await deliver();
  for (let hours = 0; (await noteRows()).length > 0 && hours < 48; hours++) await later(hours * HOUR);

  expect(await noteRows()).toEqual([]);
  expect(google.postAttempts).toBe(0);
  expect(google.deleted).toEqual([]);
});

it.each([
  {shown: "that it waits for approval", waited: true, says: [WAITING_APPROVAL, SENDING]},
  {shown: "only that it is thinking", waited: false, says: []},
])("says a reply is being sent while Google is slow to take it, having said $shown", async ({waited, says}) => {
  const google = mockGoogle();
  const {ada, apply} = await replyWaiting(google);
  const [status] = postedNames(google, THINKING);
  // At once, though the send still waits.
  if (waited) await later(3_000);
  google.holdPostOf = "*Ping Bot*\nAda Lovelace's gadget\nhi";
  const applied = apply();
  try {
    await vi.waitFor(() => expect(google.heldPosts).toBe(1));
    await vi.waitFor(() => expect(google.patched.map(patched => patched.text)).toEqual(says));
  } finally {
    google.holdPostOf = undefined;
  }
  await applied;

  await vi.waitFor(async () => expect(await noteRows()).toEqual([]));
  expect(google.patched.map(patched => patched.text)).toEqual(says);
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: status}]);
  expect((await ada.hooks.readHook()).received).toHaveLength(1);
});

it("says a reply is being sent though another question's delivery holds up the driver's alarm", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);
  await ada.hooks.setHookBehavior({reply: undefined, held: true});
  await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
  await vi.waitFor(async () => expect((await ada.hooks.readHook()).holding).toBe(true));
  google.holdPostOf = "*Ping Bot*\nAda Lovelace's gadget\nhi";
  const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
  try {
    await vi.waitFor(() => expect(google.patched.at(-1)).toEqual({bearer: "Bearer app-token", name: note, text: SENDING}));
    expect((await ada.hooks.readHook()).holding).toBe(true);
  } finally {
    google.holdPostOf = undefined;
    await ada.hooks.setHookBehavior({held: false});
  }
  await applied;
  await deliver();
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]));
});

it("tries again a minute on to say a reply is being sent, once Chat throttled saying so", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await noted(google);
  google.patched.length = 0;
  // As often as one update is tried.
  google.throttledPatches = 3;
  google.holdPostOf = "*Ping Bot*\nAda Lovelace's gadget\nhi";
  const applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
  try {
    await vi.waitFor(async () => expect((await noteRows())[0][1]).toMatchObject({retryAt: expect.any(Number)}));
    expect(google.throttledPatches).toBe(0);
    await later(30_000);
    expect(google.patched).toEqual([]);
    await later(MINUTE + 1_000);
    expect(google.patched).toEqual([{bearer: "Bearer app-token", name: note, text: SENDING}]);
  } finally {
    google.holdPostOf = undefined;
  }
  await applied;
  await vi.waitFor(() => expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]));
});

it("does not post a status message saying it is thinking once its reply was denied while Chat throttled posting it", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  google.holdPostOf = THINKING;
  google.failPosts = [{status: 429}];
  await ask(google);
  try {
    await vi.waitFor(() => expect(google.heldPosts).toBe(1));
    await handedOver();
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
    await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  } finally {
    google.holdPostOf = undefined;
  }

  // The throttled post first waits to be tried again.
  await vi.waitFor(async () => expect(await noteRows()).toEqual([]), {timeout: 5_000});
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
  const replyText = "*Ping Bot*\nAda Lovelace's gadget\nhi";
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
  const replyText = "*Ping Bot*\nAda Lovelace's gadget\nhi";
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
    google.holdPostOf = "*Ping Bot*\nAda Lovelace's gadget\nhi";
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

it("says a reply is being sent once its owner approved it while the status message was made to say it waits", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await aheadOfRuntime(async tick => {
    await ask(google);
    await tick(0);
    const [status] = postedNames(google, THINKING);
    const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
    google.holdPatchesOf = new RegExp(`^${status}$`);
    google.holdPostOf = "*Ping Bot*\nAda Lovelace's gadget\nhi";
    const stepped = tick(2_100);
    let applied: Promise<unknown> = Promise.resolve();
    try {
      await vi.waitFor(() => expect(google.heldPatches).toBe(1));
      applied = Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, reply.actionId));
      await vi.waitFor(() => expect(google.heldPosts).toBe(1));
      google.holdPatchesOf = undefined;
      await stepped;
      expect(google.patched.map(patched => patched.text)).toEqual([WAITING_APPROVAL, SENDING]);
    } finally {
      google.holdPatchesOf = undefined;
      google.holdPostOf = undefined;
    }
    await applied;
  });
  await vi.waitFor(async () => expect(await noteRows()).toEqual([]));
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
    google.holdPostOf = "*Ping Bot*\nAda Lovelace's gadget\nhi";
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
    google.holdPostOf = "*Ping Bot*\nAda Lovelace's gadget\nhi";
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

it("gives up posting a status message that Chat holds too long, delivering the question meanwhile", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");

  google.holdPostOf = THINKING;
  vi.useFakeTimers({toFake: ["Date", "setTimeout", "clearTimeout"], now: Date.now() + MINUTE});
  try {
    expect((await ask(google)).status).toBe(200);
    await runDurableObjectAlarm(driver());
    await vi.waitFor(() => expect(google.heldPosts).toBe(1));
    expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);

    // In the driver, whose timers then run where it awaits them, not in this test's context.
    await runInDurableObject(driver(), async () => { await vi.advanceTimersByTimeAsync(5_000); });
    await vi.waitFor(async () => expect(await noteRows())
      .toEqual([[`note:${SPACE}/messages/m1`, expect.objectContaining({retryAt: expect.any(Number)})]]));
    expect(google.posted).toEqual([]);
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

it.each([
  {kind: "deletes the status message of a question whose second denied reply reached Google", lands: true},
  {kind: "says the gadget was not allowed to post once neither of two denied replies reached Google", lands: false},
])("$kind, though the first was still being looked for when the second was denied", async ({lands}) => {
  const google = mockGoogle();
  const {ada, note, reply} = await attempted(google, false);
  const second = await queueReply(ada, `${SPACE}/messages/m1`);
  google.failReadsOf = /\/messages\/client-/;
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  google.failPosts = [{status: 408, lands}];
  await expect(Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, second.actionId)))
    .rejects.toThrow();
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, second.actionId);

  google.failReadsOf = undefined;
  await later(2 * MINUTE);

  expect({deleted: google.deleted.map(deleted => deleted.name), edited: edits(google).map(([, text]) => text)})
    .toEqual(lands ? {deleted: [note], edited: []} : {deleted: [], edited: [NOT_ALLOWED]});
  expect(await noteRows()).toEqual([]);
});

it("looks for a question's other denied reply next while Google cannot say whether the first was sent", async () => {
  const google = mockGoogle();
  const {ada, note, reply} = await attempted(google, false);
  const second = await queueReply(ada, `${SPACE}/messages/m1`);
  google.failReadsOf = /\/messages\/client-/;
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, reply.actionId);
  google.failPosts = [{status: 408, lands: true}];
  await expect(Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, second.actionId)))
    .rejects.toThrow();
  await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, second.actionId);
  const checked = async () => ((await noteRows())[0][1] as {checkMessageNames: string[]}).checkMessageNames;
  const [first, landed] = await checked();

  // Google can say again of the second alone, which reached it.
  google.failReadsOf = new RegExp(`^${first}$`);
  await later(2 * MINUTE);
  expect(google.deleted).toEqual([]);
  expect(await checked()).toEqual([landed, first]);
  await later(4 * MINUTE);

  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]);
  expect(edits(google)).toEqual([]);
  expect(await noteRows()).toEqual([]);
});

it.each([
  {order: "one posted before the question, then one never sent", sends: [true, false]},
  {order: "one never sent, then one posted before the question", sends: [false, true]},
  {order: "one denied before it was sent, then one posted before the question", sends: [undefined, true]},
  {order: "one posted before the question, then one denied before it was sent", sends: [true, undefined]},
])("says the gadget was not allowed to post once two denied replies turn out to be $order", async ({sends}) => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  // Sent, by Google's clock, after either reply could have been.
  await ask(google, {createTime: new Date(Date.now() + HOUR).toISOString()});
  await deliver();
  const [note] = postedNames(google, THINKING);
  const [reply] = (await ada.hooks.readHook()).submissions as Submission[];
  const second = await queueReply(ada, `${SPACE}/messages/m1`);
  google.failReadsOf = /\/messages\/client-/;
  // Each attempted, failing whether or not it `lands`, unless denied before it was sent.
  for (const [i, {actionId}] of [reply, second].entries()) {
    const lands = sends[i];
    if (lands !== undefined) {
      google.failPosts = [{status: 408, lands}];
      await expect(Promise.resolve(ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, actionId))).rejects.toThrow();
    }
    await ada.hooks.chatRejectAction(ada.facetName, ada.id, ada.props, actionId);
  }

  google.failReadsOf = undefined;
  await later(2 * MINUTE);

  expect(google.deleted).toEqual([]);
  expect(edits(google)).toEqual([[note, NOT_ALLOWED]]);
  expect(await noteRows()).toEqual([]);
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
    // Or, having run already to say the reply is being sent, in the bounded wake set below.
    await vi.waitFor(async () => {
      const {alarm} = await driverState();
      expect(alarm).not.toBeNull();
      expect(alarm).toBeLessThanOrEqual(Date.now() + 5_000);
    });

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
  // Deleted by whichever is writing it, which may still be saying that the reply is being sent.
  await vi.waitFor(async () => expect((await noteRows()).map(([key]) => key)).toEqual([`note:${SPACE}/messages/m2`]));
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]);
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
    // In the driver, whose timers then run where it awaits them, not in this test's context.
    await runInDurableObject(driver(), async () => { await vi.advanceTimersByTimeAsync(5_000); });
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
  appMessagesIngesting: number; abortSweep(): void; sweepWaiting(): boolean;
  abortOwnerProbe(): void; waitOwnerProbe(): Promise<void>;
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

it.each([
  {of: "15 s", waits: undefined},
  {of: "its caller's own, when shorter", waits: 15_000},
])("gives up a token exchange Google never answers by a deadline of $of", async ({waits}) => {
  const google = mockGoogle();
  google.stall = true;
  const deadline = new AbortController();
  const caller = new AbortController();
  const asked: number[] = [];
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
    asked.push(ms);
    return deadline.signal;
  });
  try {
    const minted = chatAppTokens(testEnv, waits === undefined ? undefined : caller.signal)({forceRefresh: true});
    const refused = expect(minted).rejects.toThrow("Timed out");
    await google.stalled.promise;
    (waits === undefined ? deadline : caller).abort(new DOMException("Timed out", "TimeoutError"));
    await refused;
    expect(asked).toEqual([15_000]);
  } finally {
    timeout.mockRestore();
  }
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
  await vi.waitFor(async () => expect(await noteRows()).toEqual([]));
  expect(google.deleted).toEqual([{bearer: "Bearer app-token", name: note}]);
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
    google.holdPostOf = "*Ping Bot*\nAda Lovelace's gadget\nhi";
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
    google.holdPostOf = "*Ping Bot*\nAda Lovelace's gadget\nhi";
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
    if (asText(message as SentBody) === "*Ping Bot*\nAda Lovelace's gadget\nhi") {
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
  await vi.waitFor(async () => expect(((await noteRows())[0]?.[1] as {retryAt?: number} | undefined)?.retryAt).toBeGreaterThan(Date.now()));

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

it("posts no status message for a question still queued for a hook turned on again, keeping one already delivered", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ask(google);
  await deliver();
  await ada.hooks.setHookBehavior({admissionFailures: 1});
  await ask(google, {name: `${SPACE}/messages/m2`, thread: {name: `${SPACE}/threads/T2`}});
  await deliver();

  await ada.hooks.chatEnableHook();
  await later(MINUTE + 1_000);

  await vi.waitFor(async () => expect((await noteRows()).map(([key]) => key)).toEqual([`note:${SPACE}/messages/m1`]));
  expect(google.posted.map(posted => posted.body.text)).toEqual([THINKING]);
  expect(google.deleted).toEqual([]);
  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});

it("keeps the status message of a question its hook is still taking when the hook is turned on again", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({held: true});
  await ask(google);
  await vi.waitFor(async () => expect((await ada.hooks.readHook()).holding).toBe(true));

  await ada.hooks.chatEnableHook();
  await ada.hooks.setHookBehavior({held: false});
  await deliver();

  expect(google.deleted).toEqual([]);
  expect((await noteRows()).map(([key, row]) => [key, (row as {outcome?: string}).outcome]))
    .toEqual([[`note:${SPACE}/messages/m1`, undefined]]);
});

it("posts no status message for a question whose firing fails to start after its hook is turned on again", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({startHeld: true});
  await ask(google);
  await vi.waitFor(async () => expect((await ada.hooks.readHook()).starting).toBe(true));

  await ada.hooks.chatEnableHook();
  await ada.hooks.setHookBehavior({startHeld: false, admissionFailures: 1});
  await deliver();
  await later(MINUTE + 1_000);

  await vi.waitFor(async () => expect(await noteRows()).toEqual([]));
  expect(google.posted).toEqual([]);
  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it("posts no status message for a question whose observation fails after its hook is turned on again", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.pauseHookObservation("Receive a new Google Chat message");
  await ask(google);
  await ada.hooks.waitForPausedHookObservation();

  await ada.hooks.chatEnableHook();
  await ada.hooks.releasePausedHookObservation("The test Workshop refused the observation.");
  await deliver();

  await vi.waitFor(async () => expect(await noteRows()).toEqual([]));
  expect(google.posted).toEqual([]);
  expect((await ada.hooks.readHook()).received).toEqual([]);
});

it("keeps the status message of a question whose observation fails while its owner is briefly another Google account, handing it over on a retry", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.pauseHookObservation("Receive a new Google Chat message");
  await ask(google);
  await ada.hooks.waitForPausedHookObservation();

  await reconnectAs(ada, "bob");
  await ada.hooks.releasePausedHookObservation("The test Workshop refused the observation.");
  await deliver();
  expect(google.deleted).toEqual([]);
  expect(await noteRows()).toHaveLength(1);

  await reconnectAs(ada, "ada");
  await later(MINUTE + 1_000);
  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
  expect(google.deleted).toEqual([]);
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
  expect(said(google).map(posted => posted.body.text)).toEqual(["*Ping Bot*\nAda Lovelace's gadget\nhi"]);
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

it("refuses to turn a Chat bot hook on again once its owner reconnects as another Google account, leaving the conversation free", async () => {
  mockGoogle();
  const ada = await enabled("ada");
  await ada.hooks.chatDisableHook();
  await reconnectAs(ada, "bob");

  await expect(Promise.resolve(ada.hooks.chatEnableHook())).rejects.toThrow(
    "This Google Chat connection now belongs to a different Google account.");
  expect(await runInDurableObject(driver(), (instance: unknown) => (instance as ChatHookDriver).appOwner())).toBeUndefined();
});

it("lets another person's gadget answer once the owner of the gadgets there reconnects as another Google account", async () => {
  mockGoogle();
  const ada = await enabled("ada");
  await reconnectAs(ada, "bob");

  const bobs = await enabled("bob", "Bob Bot");

  expect(await runInDurableObject(driver(), (instance: unknown) => (instance as ChatHookDriver).appOwner()))
    .toBe(bobs.props.userObjectId);
});

it("lets a gadget connected once its account is reconnected as another Google account answer in place of the ones before", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  // The same account's, shown in Chat under the same name.
  const bobs = await connection("ada");
  await reconnectAs(ada, "bob");
  let lookups = 0;
  google.afterUserInfo = () => { lookups++; };

  await expect(Promise.resolve(bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props)))
    .resolves.toMatchObject({title: "Project (bot: Ping Bot)"});
  expect(lookups).toBe(1);
  // Until turned on, it replaces nothing.
  expect(await hookAuthorities()).toEqual(["users/ada"]);
  await bobs.hooks.chatSubscribe(bobs.facet);
  await bobs.hooks.chatEnableHook();
  await ask(google);
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect((await bobs.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});

it("keeps a gadget's hook though its owner connects another as another Google account, delivering once back as theirs", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const bobs = await connection("ada", "Bob Bot");
  await reconnectAs(ada, "bob");
  await bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props);
  // Kept, but not to act as her meanwhile.
  await expect(Promise.resolve(ada.hooks.chatDescribe(ada.facetName, ada.id, ada.props))).rejects.toThrow(
    "belongs to a different Google account.");

  await reconnectAs(ada, "ada");
  await ask(google);
  await deliver();

  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});

it("lets another person's gadget answer once Google revokes the grant of the owner of the gadgets there", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const bobs = await connection("bob", "Bob Bot");
  await refuseRefresh(google, ada, "admin_policy_enforced");
  await expect(Promise.resolve(bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props))).rejects.toThrow(ANOTHER_OWNER);
  expect(await hookAuthorities()).toEqual(["users/ada"]);

  // Asked again once the block's cooldown has passed, Google says the grant is gone for good.
  google.refresh = {error: "invalid_grant"};
  vi.setSystemTime(Date.now() + HOUR);
  try {
    await bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props);
    await bobs.hooks.chatSubscribe(bobs.facet);
    await bobs.hooks.chatEnableHook();
  } finally {
    vi.useRealTimers();
  }

  expect(await hookAuthorities()).toEqual(["users/bob"]);
});

it("keeps a gadget's hook when its owner reconnects just after another person's connect check finds their grant revoked", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const bobs = await connection("bob", "Bob Bot");
  await refuseRefresh(google, ada, "invalid_grant");
  const hold = (held: boolean) => runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) =>
    state.storage.kv.put("test:holdRevoked", held));
  await hold(true);
  const described = Promise.resolve(bobs.hooks.chatDescribe(bobs.facetName, bobs.id, bobs.props));
  const refused = expect(described).rejects.toThrow(ANOTHER_OWNER);
  await vi.waitFor(async () => expect(await runInDurableObject(accountOf(ada),
    (_instance: unknown, state: DurableObjectState) => state.storage.kv.get("test:revokedHeld"))).toBe(true));
  google.refresh = undefined;
  await reconnectAs(ada, "ada");
  await hold(false);

  await refused;
  await ask(google);
  await deliver();
  expect((await ada.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});

it("asks Google once who its owner is on connecting another gadget after they reconnect, keeping the hook there", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const echo = await connection("ada", "Echo Two");
  await reconnectAs(ada, "ada");
  let lookups = 0;
  google.afterUserInfo = () => { lookups++; };

  await echo.hooks.chatDescribe(echo.facetName, echo.id, echo.props);

  expect(lookups).toBe(1);
  expect(await runInDurableObject(driver(), (instance: unknown) => (instance as ChatHookDriver).appOwner()))
    .toBe(ada.props.userObjectId);
});

/** The Google account each hook enabled in the space was enabled as. */
const hookAuthorities = async () => (await driverState()).entries.filter(([key]) => key.startsWith("reg:"))
  .map(([, row]) => (row as {authority: string}).authority);

it("drops the hooks from before an account was reconnected as another Google account only on turning on one of that account's", async () => {
  const google = mockGoogle();
  // Bob's hook is bound, though not turned on, before the account is Ada's.
  const bobs = await connection("ada");
  await reconnectAs(bobs, "bob");
  await bobs.hooks.chatSubscribe(bobs.facet);
  await reconnectAs(bobs, "ada");
  const ada = await enabled("ada");
  const echo = await connection("ada", "Echo Two");
  await echo.hooks.chatSubscribe(echo.facet);
  await reconnectAs(ada, "bob");

  await expect(Promise.resolve(echo.hooks.chatEnableHook())).rejects.toThrow(
    "This Google Chat connection now belongs to a different Google account.");
  expect(await hookAuthorities()).toEqual(["users/ada"]);
  await bobs.hooks.chatEnableHook();
  expect(await hookAuthorities()).toEqual(["users/bob"]);
  await ask(google);
  await deliver();

  expect((await ada.hooks.readHook()).received).toEqual([]);
  expect((await bobs.hooks.readHook()).received.map(info => info.id)).toEqual([`${SPACE}/messages/m1`]);
});

it("keeps a hook turned on after a reconnect as another Google account while a gadget of the account before is being connected", async () => {
  const google = mockGoogle();
  const ada = await connection("ada");
  const bobs = await connection("ada", "Bob Bot");
  google.holdJoined = "ada";
  const described = Promise.resolve(ada.hooks.chatDescribe(ada.facetName, ada.id, ada.props));
  await vi.waitFor(() => expect(google.heldJoined).toBe(1));
  await reconnectAs(bobs, "bob");
  await bobs.hooks.chatSubscribe(bobs.facet);
  await bobs.hooks.chatEnableHook();

  google.holdJoined = undefined;
  await expect(described).rejects.toThrow("Google account credentials changed while verifying binding.");

  expect(await runInDurableObject(driver(), (instance: unknown) => (instance as ChatHookDriver).appOwner()))
    .toBe(bobs.props.userObjectId);
});

it("keeps a gadget's hook while an admin blocks its owner's credentials, though the same account connects another", async () => {
  const google = mockGoogle();
  const ada = await enabled("ada");
  const echo = await connection("ada", "Echo Two");
  await echo.hooks.chatSubscribe(echo.facet);
  await refuseRefresh(google, ada, "admin_policy_enforced");

  await expect(Promise.resolve(echo.hooks.chatDescribe(echo.facetName, echo.id, echo.props)))
    .rejects.toThrow("Google account credentials changed while verifying binding.");
  await expect(Promise.resolve(echo.hooks.chatEnableHook())).rejects.toThrow(NOT_GRANTED);

  expect(await runInDurableObject(driver(), (instance: unknown) => (instance as ChatHookDriver).appOwner()))
    .toBe(ada.props.userObjectId);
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

  // Another person's connect check during a recoverable admin block does not drop Ada's hook.
  const bob = await connection("bob");
  await expect(Promise.resolve(bob.hooks.chatDescribe(bob.facetName, bob.id, bob.props))).rejects.toThrow(ANOTHER_OWNER);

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

// ── Always listening ────────────────────────────────────────────────

const APP_USER = "users/113";
const mentions = (name: string) => [{type: "USER_MENTION", userMention: {type: "MENTION", user: {name, type: "BOT"}}}];
const NO_MENTION_GADGETS = "No @mention gadgets are available to you here. Always-listening gadgets already see messages automatically, " +
  "without an @mention. To address one directly, mention me and start your message with its `slug:`.";

/** `enabled()`, for a Chat bot connection given every message, not just @mentions. */
const listening = (subject: string, displayName = "Triage", allowedAskers?: string[]) =>
  enabled(subject, displayName, allowedAskers, true);

/** Google pushes a message `author` wrote, now unless the message says when, to Ada's subscription. */
async function chatter(google: {messages: Map<string, ChatMessageRaw>}, name: string, message: ChatMessageRaw = {}, author = "bob") {
  const written: ChatMessageRaw = {
    name: `${SPACE}/messages/${name}`, sender: {name: `users/${author}`, type: "HUMAN"}, createTime: new Date().toISOString(),
    text: "it is down again", thread: {name: THREAD}, space: {name: SPACE}, ...message,
  };
  google.messages.set(written.name!, written);
  expect(await push([written])).toBe(204);
}

/** `asker` @mentions the app, which Google both sends to the app and pushes to Ada's subscription. */
async function mentionApp(google: {messages: Map<string, ChatMessageRaw>}, text: string, asker = "bob", message: ChatMessageRaw = {}) {
  const sent = {argumentText: ` ${text}`, createTime: new Date().toISOString(), annotations: mentions(APP_USER), ...message};
  expect((await ask(google, sent, asker)).status).toBe(200);
  await push([google.messages.get(message.name ?? `${SPACE}/messages/m1`)!]);
  await deliver();
}

const heard = async (connected: {hooks: {readHook(): Promise<{received: ChatMessageInfo[]}>}}) =>
  (await connected.hooks.readHook()).received.map(info => info.id.slice(`${SPACE}/messages/`.length));

/** An event that Ada added the app to the space by @mentioning it, which Google also sends as a message. */
const addedByMention = (eventTime: string) => {
  const {chat} = added(eventTime);
  return {chat: {...chat, addedToSpacePayload: {...chat.addedToSpacePayload, interactionAdd: true}}};
};

/** An event that the app was removed from the space at `eventTime`. */
const removed = (eventTime: string) => ({chat: {eventTime, removedFromSpacePayload: {space: {name: SPACE}}}});

/** Times `seconds` from the call, as Google writes them. */
const timeline = () => {
  const start = Date.now();
  return (seconds: number) => new Date(start + seconds * 1_000).toISOString();
};

it("gives an Always-listening gadget what people who may prompt it write, its owner included, and nothing else", async () => {
  const google = mockGoogle();
  const ada = await listening("ada", "Triage", ["users/bob"]);

  await chatter(google, "bobs");
  await chatter(google, "adas", {}, "ada");
  await chatter(google, "carols", {}, "carol");
  await chatter(google, "alert", {sender: {name: "users/other-app", type: "BOT"}});
  await chatter(google, "echo", {clientAssignedMessageId: "client-reply"}, "ada");
  await chatter(google, "private", {privateMessageViewer: {name: "users/ada"}});
  await deliver();
  // Pushed again, in one batch.
  await push([...google.messages.values()]);
  await deliver();

  const {received, firings} = await ada.hooks.readHook();
  expect(received.map(info => [info.id, info.prompt])).toEqual(
    [[`${SPACE}/messages/bobs`, undefined], [`${SPACE}/messages/adas`, undefined]]);
  // Nor does the Workshop start a firing, which its owner would see, for the rest.
  expect(firings).toBe(2);
  expect(google.posted).toEqual([]);
});

it("says nothing of an Always-listening gadget's reply but the reply, even while it waits for approval", async () => {
  const google = mockGoogle();
  const ada = await listening("ada");
  await ada.hooks.setHookBehavior({reply: "On it."});
  await chatter(google, "m1");
  await deliver();
  await later(5_000);
  await later(2 * MINUTE);
  expect(google.posted).toEqual([]);
  expect(await noteRows()).toEqual([]);

  const [submission] = (await ada.hooks.readHook()).submissions;
  await ada.hooks.chatApplyAction(ada.facetName, ada.id, ada.props, submission.actionId);
  expect(google.posted.map(({body}) => [body.text, body.thread])).toEqual([["*Triage*\nAda Lovelace's gadget\nOn it.", {name: THREAD}]]);
  expect(await noteRows()).toEqual([]);
});

it("hands a bare @mention to every Always-listening gadget its asker may prompt, telling them alone, where none answers @mentions", async () => {
  const google = mockGoogle();
  const triage = await listening("ada", "Triage");
  const audit = await listening("ada", "Audit");
  const secret = await listening("ada", "Secret", []);

  await mentionApp(google, "hello");

  for (const gadget of [triage, audit]) expect(await prompts(gadget)).toEqual(["hello"]);
  expect(await heard(secret)).toEqual([]);
  expect(google.posted.map(({body}) => body)).toEqual(
    [{text: NO_MENTION_GADGETS, thread: {name: THREAD}, privateMessageViewer: {name: "users/bob"}}]);
  expect(await noteRows()).toEqual([]);
  expect(await routeRows()).toEqual([]);
});

it("tells the asker of a bare @mention handed to Always-listening gadgets once Google sends it again, when it could not before", async () => {
  const google = mockGoogle();
  const triage = await listening("ada");
  google.failPosts = [{status: 503}, {status: 503}, {status: 503}];
  expect((await ask(google)).status).toBe(500);
  expect((await ask(google)).status).toBe(200);
  expect((await ask(google)).status).toBe(200);
  await deliver();

  expect(await prompts(triage)).toEqual(["hi"]);
  expect(google.posted.map(({body}) => body.text)).toEqual(Array(4).fill(NO_MENTION_GADGETS));
  expect(new Set(google.posted.map(({requestId}) => requestId)).size).toBe(1);
});

it.each([
  {asked: "a bare question", text: "hello", says: NO_ACCESS},
  {asked: "one naming the gadget", text: "secret: hello", says: NO_ACCESS},
  {asked: "help", text: "help", says: NO_ACCESS},
])("tells someone who may prompt no Always-listening gadget here nothing of any, asked $asked", async ({text, says}) => {
  const google = mockGoogle();
  const secret = await listening("ada", "Secret", []);

  await mentionApp(google, text);

  expect(await heard(secret)).toEqual([]);
  expect(google.posted.map(({body}) => [body.text, body.privateMessageViewer])).toEqual([[says, {name: "users/bob"}]]);
});

it("lists the Always-listening gadgets an asker may prompt when asked for help, waking none", async () => {
  const google = mockGoogle();
  const research = await enabled("ada", "Research");
  const triage = await listening("ada", "Triage");
  const secret = await listening("ada", "Secret", []);

  await mentionApp(google, "help");

  for (const gadget of [research, triage, secret]) expect(await heard(gadget)).toEqual([]);
  expect(google.posted).toHaveLength(1);
  const card = JSON.stringify(google.cardsOf.get(google.posted[0]));
  expect(card).toContain("`research:` Research");
  expect(card).toContain("`triage:` Triage");
  expect(card).not.toContain("Secret");
});

it.each<{asked: string; text: string; allowed?: string[]; research: string[]; triage: string[]; says: string[]; followed: number}>([
  {asked: "one naming the gadget answering @mentions", text: "research: hi", research: ["hi"], triage: [], says: [], followed: 1},
  {asked: "one naming the listener", text: "triage: hi", research: [], triage: ["hi"], says: [], followed: 0},
  // Refused directly rather than falling through to Research.
  {asked: "one naming a listener its asker may not prompt", text: "triage: hi", allowed: [], research: [], triage: [],
    says: [NOT_THAT_GADGET], followed: 0},
  {asked: "a bare one", text: "hi", research: ["hi"], triage: [], says: [], followed: 1},
])("reaches one gadget with an @mention where one answers those and another listens: $asked", async (
  {text, allowed, research, triage, says, followed}) => {
  const google = mockGoogle();
  const researching = await enabled("ada", "Research");
  const triaging = await listening("ada", "Triage", allowed);

  await mentionApp(google, text);

  expect(await prompts(researching)).toEqual(research);
  expect(await prompts(triaging)).toEqual(triage);
  expect(said(google).map(({body}) => body.text)).toEqual(says);
  // Only the gadget answering @mentions has a status message, and a thread to follow.
  expect(await noteRows()).toHaveLength(followed);
  expect((await routeRows()).filter(([key]) => key.startsWith("route:"))).toHaveLength(followed);
});

it("hands a bare @mention to the listener its asker may prompt where they may prompt no gadget answering @mentions", async () => {
  const google = mockGoogle();
  const secret = await enabled("ada", "Secret", []);
  const triage = await listening("ada", "Triage");

  await mentionApp(google, "hello");

  expect(await heard(secret)).toEqual([]);
  expect(await prompts(triage)).toEqual(["hello"]);
  expect(google.posted.map(({body}) => body.text)).toEqual([NO_MENTION_GADGETS]);
});

it("gives an unaddressed message to the listener alone, though its thread is routed to a gadget answering @mentions", async () => {
  const google = mockGoogle();
  const research = await enabled("ada", "Research");
  const triage = await listening("ada", "Triage");
  await mentionApp(google, "research: hi");

  await chatter(google, "aside");
  await deliver();

  expect(await heard(research)).toEqual(["m1"]);
  expect(await heard(triage)).toEqual(["aside"]);
});

const appUserRows = async () => (await driverState()).entries.filter(([key]) => key.startsWith("appUser:"));

it.each([
  {shown: "its membership of the room", hidden: false, dm: false},
  {shown: "its direct message with the gadget's owner, where the room hides its members", hidden: true, dm: true},
])("tells the app from other apps people @mention by $shown", async ({hidden, dm}) => {
  const google = mockGoogle();
  google.hideMembers = hidden;
  if (dm) google.appDm = "spaces/DM1";
  const triage = await listening("ada");
  expect(await appUserRows()).toEqual([["appUser:1234567890", APP_USER]]);

  await chatter(google, "other", {annotations: mentions("users/other-app")});
  await chatter(google, "app", {annotations: [...mentions("users/other-app"), ...mentions(APP_USER)]});
  await deliver();
  expect(await heard(triage)).toEqual(["other"]);
});

it("takes any app @mentioned for the Chat app until a room's message to it shows which it is", async () => {
  const google = mockGoogle();
  google.hideMembers = true;
  const triage = await listening("ada");
  await chatter(google, "plain");
  await chatter(google, "unsure", {annotations: mentions("users/other-app")});
  await deliver();
  expect(await heard(triage)).toEqual(["plain"]);

  // Which of two it is, a message mentioning both does not show.
  await ask(google, {name: `${SPACE}/messages/both`, argumentText: "help",
    annotations: [...mentions("users/other-app"), ...mentions(APP_USER)]});
  expect(await appUserRows()).toEqual([]);
  await ask(google, {name: `${SPACE}/messages/one`, argumentText: "help", annotations: mentions(APP_USER)});
  expect(await appUserRows()).toEqual([["appUser:1234567890", APP_USER]]);
  await chatter(google, "sure", {annotations: mentions("users/other-app")});
  await deliver();
  expect(await heard(triage)).toEqual(["plain", "sure"]);
});

it("does not ask who the app is as an OAuth client of another Cloud project, whose own app Google would name", async () => {
  const google = mockGoogle();
  const clientId = testEnv.CLIENT_ID;
  testEnv.CLIENT_ID = "9999999999-other.apps.googleusercontent.com";
  let triage;
  try {
    triage = await listening("ada");
  } finally {
    testEnv.CLIENT_ID = clientId;
  }
  expect(await appUserRows()).toEqual([]);
  await chatter(google, "unsure", {annotations: mentions("users/other-app")});
  await ask(google, {argumentText: "help", annotations: mentions(APP_USER)});
  expect(await appUserRows()).toEqual([["appUser:1234567890", APP_USER]]);
  await chatter(google, "sure", {annotations: mentions("users/other-app")});
  await deliver();
  expect(await heard(triage)).toEqual(["sure"]);
});

it("does not take an app @mentioned in a direct message with the Chat app for it", async () => {
  const google = mockGoogle();
  google.space = IN_DM;
  google.appDm = SPACE;
  await enabled("ada");
  await ask(google, {annotations: mentions("users/other-app")}, "ada", IN_DM);
  await deliver();
  expect(await appUserRows()).toEqual([]);
});

it("pauses Always-listening gadgets while the app is removed, asking Google nothing, and resumes without what was written meanwhile", async () => {
  const google = mockGoogle();
  const at = timeline();
  const triage = await listening("ada");
  const watching = await enabled("ada", null);
  await chatter(google, "before", {createTime: at(1)});
  await deliver();

  google.appInSpace = false;
  expect((await send(removed(at(10)))).status).toBe(200);
  const checks = google.membershipChecks;
  await chatter(google, "during", {createTime: at(11)});
  await deliver();
  expect(google.membershipChecks).toBe(checks);
  expect(await heard(triage)).toEqual(["before"]);
  expect(await heard(watching)).toEqual(["before", "during"]);

  google.appInSpace = true;
  expect((await send(added(at(20)))).status).toBe(200);
  // Pushed only once the app is back.
  await chatter(google, "late", {createTime: at(12)});
  await chatter(google, "after", {createTime: at(21)});
  await deliver();
  expect(await heard(triage)).toEqual(["before", "after"]);
  expect(google.posted).toEqual([]);
});

it.each<{told: string; events: (at: (seconds: number) => string) => unknown[]; hears: boolean}>([
  {told: "a removal, then late an @mention written before it", hears: false,
    events: at => [removed(at(10)), mention({message: {createTime: at(5), argumentText: "help"}})]},
  {told: "a removal, then an @mention written after it", hears: true,
    events: at => [removed(at(10)), mention({message: {createTime: at(15), argumentText: "help"}})]},
  {told: "its being added back, then late the removal before that", hears: true, events: at => [added(at(20)), removed(at(10))]},
  {told: "an @mention, then late a removal before it", hears: true,
    events: at => [mention({message: {createTime: at(15), argumentText: "help"}}), removed(at(10))]},
  {told: "its being added, then a removal after that", hears: false, events: at => [added(at(10)), removed(at(20))]},
  {told: "a removal, then late its being added before that", hears: false, events: at => [removed(at(20)), added(at(10))]},
])("goes by Google's times, not the order of its events, on whether the app is there: told $told", async ({events, hears}) => {
  const google = mockGoogle();
  const at = timeline();
  const triage = await listening("ada");
  for (const event of events(at)) expect((await send(event)).status).toBe(200);

  await chatter(google, "next", {createTime: at(30)});
  await deliver();

  expect(await heard(triage)).toEqual(hears ? ["next"] : []);
});

it.each<{order: string; events: (at: (seconds: number) => string) => unknown[]}>([
  {order: "its being added back, then late its removal", events: at => [added(at(20)), removed(at(10))]},
  {order: "an @mention, then late both, its removal first",
    events: at => [mention({message: {createTime: at(25), argumentText: "help"}}), removed(at(10)), added(at(20))]},
  {order: "an @mention, then late both, its being added back first",
    events: at => [mention({message: {createTime: at(25), argumentText: "help"}}), added(at(20)), removed(at(10))]},
  {order: "its being added back by an @mention, then late its removal",
    events: at => [addedByMention(at(20)), mention({message: {createTime: at(19), argumentText: "help"}}), removed(at(10))]},
  {order: "its removal, then an @mention, then late that it was added back before",
    events: at => [removed(at(10)), mention({message: {createTime: at(25), argumentText: "help"}}), added(at(20))]},
])("gives an Always-listening gadget nothing written while the app was away, told $order", async ({events}) => {
  const google = mockGoogle();
  const at = timeline();
  const triage = await listening("ada");
  for (const event of events(at)) expect((await send(event)).status).toBe(200);

  await chatter(google, "during", {createTime: at(15)});
  await chatter(google, "after", {createTime: at(21)});
  await deliver();

  expect(await heard(triage)).toEqual(["after"]);
});

it.each<{told: string; events: (at: (seconds: number) => string) => unknown[]}>([
  {told: "its being added back", events: at => [added(at(20))]},
  {told: "an @mention, then late its being added back",
    events: at => [mention({message: {createTime: at(25), argumentText: "help"}}), added(at(20))]},
])("gives an Always-listening gadget nothing written while the app was away, its removal unreported, once a check found it gone, told $told", async ({events}) => {
  const google = mockGoogle();
  const triage = await listening("ada");
  google.appInSpace = false;
  await chatter(google, "first");
  await deliver();
  google.appInSpace = true;
  const at = timeline();
  for (const event of events(at)) expect((await send(event)).status).toBe(200);

  await chatter(google, "during", {createTime: at(15)});
  await chatter(google, "after", {createTime: at(21)});
  await deliver();

  expect(await heard(triage)).toEqual(["after"]);
});

it("takes an @mention its owner wrote before a check found the app gone as showing neither the app nor its owner there", async () => {
  const google = mockGoogle();
  const triage = await listening("ada");
  await chatter(google, "present");
  await deliver();
  expect(await heard(triage)).toEqual(["present"]);
  google.appInSpace = false;
  // Past the yes that gave, so that the next has Google asked again.
  vi.setSystemTime(Date.now() + 11_000);
  try {
    await chatter(google, "first");
    await runDurableObjectAlarm(driver());
    const delayed = {createTime: new Date(Date.now() - 1_000).toISOString(), argumentText: "help"};
    // Asked of Google, who still says the app is gone, rather than answered.
    expect((await ask(google, delayed, "ada")).status).toBe(500);
    google.appInSpace = true;
    const checks = google.membershipChecks;
    await chatter(google, "next");
    await runDurableObjectAlarm(driver());
    expect(google.membershipChecks).toBe(checks);
  } finally {
    vi.useRealTimers();
  }
  expect(await heard(triage)).toEqual(["present"]);
});

it("takes an @mention its owner wrote while a check ran that found the app gone as showing neither the app nor its owner there", async () => {
  const google = mockGoogle();
  const triage = await listening("ada");
  await chatter(google, "present");
  await deliver();
  // Past the yes that gave, so that the next has Google asked again.
  const start = Date.now() + 11_000;
  vi.setSystemTime(start);
  try {
    google.members.delete("ada");
    google.holdNotMember = true;
    await chatter(google, "first");
    const checking = runDurableObjectAlarm(driver());
    await vi.waitFor(() => expect(google.heldNotMember).toBe(1));
    vi.setSystemTime(start + 5_000);
    google.appInSpace = false;
    google.holdNotMember = false;
    await checking;

    const delayed = {createTime: new Date(start + 2_000).toISOString(), argumentText: "help"};
    expect((await ask(google, delayed, "ada")).status).toBe(500);
    google.members.add("ada");
    google.appInSpace = true;
    const checks = google.membershipChecks;
    await chatter(google, "next");
    await runDurableObjectAlarm(driver());
    expect(google.membershipChecks).toBe(checks);
  } finally {
    google.holdNotMember = false;
    vi.useRealTimers();
  }
  expect(await heard(triage)).toEqual(["present"]);
});

it("goes on giving an Always-listening gadget what is written after the app is added back while a check finds it gone", async () => {
  const google = mockGoogle();
  const triage = await listening("ada");
  google.members.delete("ada");
  google.holdNotMember = true;
  await chatter(google, "first");
  await vi.waitFor(() => expect(google.heldNotMember).toBe(1));
  const during = new Date().toISOString();
  await scheduler.wait(5);
  expect((await send(added(new Date().toISOString()))).status).toBe(200);
  google.appInSpace = false;
  google.holdNotMember = false;
  await deliver();
  google.members.add("ada");
  google.appInSpace = true;

  await chatter(google, "during", {createTime: during});
  await chatter(google, "after");
  await deliver();
  expect(await heard(triage)).toEqual(["after"]);
});

it("gives an Always-listening gadget nothing written before a check found the app back, however long it took", async () => {
  const google = mockGoogle();
  const triage = await listening("ada");
  expect((await send(removed(new Date().toISOString()))).status).toBe(200);
  google.holdJoined = "ada";
  // With no time of its own, it has Google asked.
  const asking = ask(google, {argumentText: "help"});
  let during: string;
  try {
    await vi.waitFor(() => expect(google.heldJoined).toBe(1));
    await scheduler.wait(5);
    during = new Date().toISOString();
    await scheduler.wait(5);
  } finally {
    google.holdJoined = undefined;
  }
  expect((await asking).status).toBe(200);
  await scheduler.wait(5);

  await chatter(google, "during", {createTime: during});
  await chatter(google, "after");
  await deliver();
  expect(await heard(triage)).toEqual(["after"]);
});

it("hands an Always-listening gadget the @mention that adds the app back, written just before Google says it was added", async () => {
  const google = mockGoogle();
  const at = timeline();
  const triage = await listening("ada");
  expect((await send(removed(at(10)))).status).toBe(200);
  expect((await send(addedByMention(at(20)))).status).toBe(200);
  await mentionApp(google, "hello", "bob", {createTime: at(19)});
  expect(await prompts(triage)).toEqual(["hello"]);
  expect(google.posted.map(({body}) => body.text)).toEqual([NO_MENTION_GADGETS]);
});

it("still gives an Always-listening gadget a message pushed after the app was sent an @mention written later", async () => {
  const google = mockGoogle();
  const at = timeline();
  const triage = await listening("ada");
  await mentionApp(google, "hello", "bob", {createTime: at(10)});
  await chatter(google, "earlier", {createTime: at(5)});
  await deliver();
  expect(await heard(triage)).toEqual(["m1", "earlier"]);
});

it.each([
  {when: "while its firing is authorized", retried: false}, {when: "before it is retried", retried: true},
])("drops a message once the app was removed and added back $when", async ({retried}) => {
  const google = mockGoogle();
  const at = timeline();
  const triage = await listening("ada");
  if (retried) await triage.hooks.setHookBehavior({failures: 1});
  else await triage.hooks.pauseHookObservation("Receive a new Google Chat message");
  await chatter(google, "before", {createTime: at(1)});
  if (retried) await deliver();
  else await triage.hooks.waitForPausedHookObservation();

  expect((await send(removed(at(2)))).status).toBe(200);
  expect((await send(added(at(3)))).status).toBe(200);
  if (retried) {
    await later(MINUTE);
  } else {
    await triage.hooks.releasePausedHookObservation();
    await deliver();
  }

  expect(await triage.hooks.readHook()).toMatchObject({received: [], firings: 1});
});

it.each([403, 404])("pauses, rather than drops, Always-listening gadgets once a check finds the app gone (HTTP %i) though no removal was reported", async status => {
  const google = mockGoogle();
  const triage = await listening("ada");
  google.appInSpace = false;
  google.absentStatus = status;
  await chatter(google, "first");
  await deliver();
  const checks = google.membershipChecks;
  await chatter(google, "second");
  await deliver();
  expect(google.membershipChecks).toBe(checks);
  expect(await hookAuthorities()).toEqual(["users/ada"]);

  google.appInSpace = true;
  const at = timeline();
  await send(added(at(1)));
  await chatter(google, "third", {createTime: at(2)});
  await deliver();
  expect(await heard(triage)).toEqual(["third"]);
});

it.each([
  {gone: "a check found it gone", reported: false, hears: ["third"]},
  {gone: "a check found it gone and then its removal was reported", reported: true, hears: []},
])("checks again whether the app is back 5 minutes on, giving the gadget the message that has it check, only while no more is known than that $gone", async (
  {reported, hears}) => {
  const google = mockGoogle();
  const triage = await listening("ada");
  google.appInSpace = false;
  await chatter(google, "first");
  await deliver();
  if (reported) expect((await send(removed(new Date().toISOString()))).status).toBe(200);
  const checks = google.membershipChecks;
  google.appInSpace = true;

  // Nor as the first is retried.
  await later(MINUTE);
  expect(google.membershipChecks).toBe(checks);
  vi.setSystemTime(Date.now() + 6 * MINUTE);
  try {
    await chatter(google, "third");
    await runDurableObjectAlarm(driver());
  } finally {
    vi.useRealTimers();
  }
  expect(google.membershipChecks > checks).toBe(!reported);
  expect(await heard(triage)).toEqual(hears);
});

it("hands a message to no Always-listening gadget once Google refuses its owner's credentials at the last check", async () => {
  const google = mockGoogle();
  const ada = await listening("ada");
  await ada.hooks.setHookBehavior({admissionFailures: 1});
  await chatter(google, "m1");
  await deliver();
  const account = <T>(act: (kv: DurableObjectState["storage"]["kv"]) => T) =>
    runInDurableObject(accountOf(ada), (_instance: unknown, state: DurableObjectState) => act(state.storage.kv));
  const credentialsId = await runInDurableObject(accountOf(ada), (instance: unknown) =>
    (instance as {getCredentialsId(): Promise<string>}).getCredentialsId());
  const [, row] = (await driverState()).entries.find(([key]) => key.startsWith("msg:"))!;
  const {listener} = (row as {message: {listener: ChatListenerDelivery}}).message;

  await account(kv => kv.put("test:holdCredentials", true));
  let handedTo: boolean | undefined;
  const admitting = callDriver(async instance => { handedTo = await instance.admitListenerDelivery(listener, credentialsId); });
  try {
    await vi.waitFor(async () => expect(await account(kv => kv.get("test:credentialsHeld"))).toBe(true));
    // Which leaves her credentials' ID as it was.
    await account(kv => kv.put("credentialsDead", {credentialsId}));
  } finally {
    await account(kv => kv.delete("test:holdCredentials"));
  }
  await admitting;
  expect(handedTo).toBe(false);
});

it("drops the hooks of an Always-listening gadget whose owner left the conversation", async () => {
  const google = mockGoogle();
  const triage = await listening("ada");
  google.members.delete("ada");
  await chatter(google, "m1");
  await deliver();
  expect(await heard(triage)).toEqual([]);
  expect(await hookAuthorities()).toEqual([]);
});

const CHAT_TOPIC = "projects/test/topics/chat";
/** Run `act` with the deployment's Chat topic set to `topic`, or unset. */
async function withTopic<T>(topic: string | undefined, act: () => Promise<T>): Promise<T> {
  testEnv.PUBSUB_CHAT_TOPIC = topic;
  try {
    return await act();
  } finally {
    testEnv.PUBSUB_CHAT_TOPIC = CHAT_TOPIC;
  }
}
const grant = (connected: {props: GoogleChatGatekeeperImplProps}, ...urlPatterns: string[]) =>
  runInDurableObject(accountOf(connected), (_instance: unknown, state: DurableObjectState) =>
    state.storage.kv.put("grantedResources", urlPatterns));

it.each([
  {kept: "both gadgets'", grants: [GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern], renewals: 1},
  {kept: "only a watching gadget's", grants: [GOOGLE_CHAT_SPACE_RESOURCE.urlPattern], renewals: 1},
  {kept: "neither's", grants: [], renewals: 0},
])("renews an account's subscription while its grants keep $kept", async ({grants, renewals}) => {
  const google = mockGoogle();
  const triage = await listening("ada");
  await enabled("ada", null);
  expect(google.subscribed).toEqual([CHAT_TOPIC]);
  await grant(triage, ...grants);

  await later(3 * HOUR);

  expect(google.renewals).toBe(renewals);
  // Tried again before it lapses.
  expect((await driverState()).alarm).toBeGreaterThan(Date.now());
});

it("renews no subscription for a listener alone once its account no longer grants a Chat bot connection", async () => {
  const google = mockGoogle();
  const triage = await listening("ada");
  await grant(triage, GOOGLE_CHAT_SPACE_RESOURCE.urlPattern);
  await later(3 * HOUR);
  expect(google.renewals).toBe(0);
});

it.each([
  {sibling: true, midway: "between its requests", renewals: 1}, {sibling: false, midway: "between its requests", renewals: 0},
  {sibling: true, midway: "as its token is checked", renewals: 1}, {sibling: false, midway: "as its token is checked", renewals: 0},
])("renews a subscription whose account loses its grant $midway as another hook's account of theirs, if any (has one: $sibling)", async (
  {sibling, midway, renewals}) => {
  const google = mockGoogle();
  const hooks = [await listening("ada")];
  if (sibling) {
    const watching = await connection("ada", null, undefined, false, "ada-too");
    await watching.hooks.chatSubscribe(watching.facet);
    await watching.hooks.chatEnableHook();
    hooks.push(watching);
  }
  // Tried in the order the driver holds them.
  const [[, first]] = (await driverState()).entries.filter(([key]) => key.startsWith("reg:")) as [string, {userObjectId: string}][];
  const losing = hooks.find(({props}) => props.userObjectId === first.userObjectId)!;
  if (midway === "between its requests") {
    google.holdSubscriptionRead = true;
    const renewing = later(3 * HOUR);
    try {
      await vi.waitFor(() => expect(google.heldSubscriptionReads).toBe(1));
      await grant(losing);
    } finally {
      google.holdSubscriptionRead = false;
    }
    await renewing;
  } else {
    const account = <T>(act: (kv: DurableObjectState["storage"]["kv"]) => T) =>
      runInDurableObject(accountOf(losing), (_instance: unknown, state: DurableObjectState) => act(state.storage.kv));
    const credentialsId = await runInDurableObject(accountOf(losing), (instance: unknown) =>
      (instance as {getCredentialsId(): Promise<string>}).getCredentialsId());
    await account(kv => kv.put("test:holdCredentials", true));
    const renewing = later(3 * HOUR);
    try {
      await vi.waitFor(async () => expect(await account(kv => kv.get("test:credentialsHeld"))).toBe(true));
      // Google refuses them, which leaves their ID as it was.
      await account(kv => kv.put("credentialsDead", {credentialsId}));
    } finally {
      await account(kv => kv.delete("test:holdCredentials"));
    }
    await renewing;
  }
  expect(google.renewals).toBe(renewals);
});

it("subscribes afresh for a listener being turned on while the alarm drops the expired subscription no hook used", async () => {
  const google = mockGoogle();
  const watching = await enabled("ada", null);
  await watching.hooks.chatDisableHook();
  const triage = await connection("ada", "Triage", undefined, true);
  await triage.hooks.chatSubscribe(triage.facet);
  const account = <T>(act: (kv: DurableObjectState["storage"]["kv"]) => T) =>
    runInDurableObject(accountOf(triage), (_instance: unknown, state: DurableObjectState) => act(state.storage.kv));

  // Held as the app's user is looked up.
  await account(kv => kv.put("test:holdCredentials", true));
  const enabling = triage.hooks.chatEnableHook();
  try {
    await vi.waitFor(async () => expect(await account(kv => kv.get("test:credentialsHeld"))).toBe(true));
    vi.setSystemTime(Date.now() + 5 * HOUR);
    await runDurableObjectAlarm(driver());
  } finally {
    vi.useRealTimers();
    await account(kv => kv.delete("test:holdCredentials"));
  }
  await enabling;

  expect(google.subscribed).toEqual([CHAT_TOPIC, CHAT_TOPIC]);
  await chatter(google, "m1");
  await deliver();
  expect(await heard(triage)).toEqual(["m1"]);
});

it("replaces a subscription stored as publishing to another topic though its stored time has passed, as Google may still hold it", async () => {
  const google = mockGoogle();
  const watching = await enabled("ada", null);
  await watching.hooks.chatDisableHook();
  google.subscribed = ["projects/test/topics/before"];
  await storedSubscription(row => ({...row, topic: "projects/test/topics/before", expireTime: Date.now() - 1}));

  await listening("ada");

  expect(google.unsubscribed).toEqual(["subscriptions/ada"]);
  expect(google.subscribed).toEqual(["projects/test/topics/before", CHAT_TOPIC]);
});

it("keeps what turning on a hook found of a subscription while the alarm's renewal of it was failing", async () => {
  const google = mockGoogle();
  await listening("ada");
  // As one stored before its topic was.
  const before = await storedSubscription(({topic: _topic, ...row}) => row);
  google.holdSubscriptionRead = true;
  google.failHeldSubscriptionRead = true;
  const renewing = later(3 * HOUR);
  try {
    await vi.waitFor(() => expect(google.heldSubscriptionReads).toBe(1));
    await enabled("ada", null);
  } finally {
    google.holdSubscriptionRead = false;
  }
  await renewing;

  const after = await storedSubscription();
  expect(after).toMatchObject({name: before.name, topic: CHAT_TOPIC});
  expect(after.expireTime).toBeGreaterThan(before.expireTime as number);
});

/** Ada's subscription as the driver stores it, once `edit` has changed it. */
const storedSubscription = (edit: (row: Record<string, unknown>) => Record<string, unknown> = row => row) =>
  runInDurableObject(driver(), (_instance: unknown, state: DurableObjectState) => {
    const row = edit(state.storage.kv.get<Record<string, unknown>>("sub:users/ada")!);
    state.storage.kv.put("sub:users/ada", row);
    return row;
  });

it.each([
  {publishes: "to the deployment's topic", topic: CHAT_TOPIC, replaced: false},
  {publishes: "to another", topic: "projects/test/topics/before", replaced: true},
])("asks Google where a subscription stored without its topic publishes before reusing it: $publishes", async ({topic, replaced}) => {
  const google = mockGoogle();
  await listening("ada");
  google.subscribed = [topic];
  await storedSubscription(({topic: _topic, ...row}) => row);

  await enabled("ada", null);

  expect(google.unsubscribed).toEqual(replaced ? ["subscriptions/ada"] : []);
  expect(google.subscribed).toEqual(replaced ? [topic, CHAT_TOPIC] : [topic]);
  expect(await storedSubscription()).toMatchObject({topic: CHAT_TOPIC});
});

it("neither renews a subscription, turns on a listener, nor gives one a message while the deployment has push delivery off", async () => {
  const google = mockGoogle();
  const triage = await listening("ada");
  const audit = await connection("ada", "Audit", undefined, true);
  await audit.hooks.chatSubscribe(audit.facet);
  await withTopic(undefined, async () => {
    await expect(Promise.resolve(audit.hooks.chatEnableHook())).rejects.toThrow("Google Chat hooks are not configured");
    await expect(Promise.resolve(audit.hooks.chatSubscribe(audit.facet))).rejects.toThrow("Google Chat hooks are not configured");
    // Still taken by the endpoint, which Gmail's hooks share.
    await chatter(google, "m1");
    await later(3 * HOUR);
  });
  expect(google.renewals).toBe(0);
  expect(await heard(triage)).toEqual([]);
});

it.each([
  {on: "turning on another gadget", act: async () => void await enabled("ada", null)},
  {on: "renewing it", act: () => later(3 * HOUR)},
])("replaces a subscription that publishes to a topic the deployment has since changed, on $on", async ({act}) => {
  const google = mockGoogle();
  await listening("ada");
  await withTopic("projects/test/topics/moved", act);
  expect(google.unsubscribed).toEqual(["subscriptions/ada"]);
  expect(google.subscribed).toEqual([CHAT_TOPIC, "projects/test/topics/moved"]);
  expect(google.renewals).toBe(0);
});

it("gives an Always-listening gadget nothing written before it was turned on, though a subscription was live", async () => {
  const google = mockGoogle();
  const watching = await enabled("ada", null);
  const written = new Date(Date.now() - 1_000).toISOString();
  const triage = await listening("ada");
  await chatter(google, "old", {createTime: written});
  await chatter(google, "new");
  await deliver();
  expect(await heard(triage)).toEqual(["new"]);
  expect(await heard(watching)).toEqual(["old", "new"]);
});

it("drops an unaddressed message over 5 minutes old, on arrival or on a retry, but still retries an @mention", async () => {
  const google = mockGoogle();
  const at = timeline();
  const triage = await listening("ada");
  await triage.hooks.setHookBehavior({failures: 3});
  await chatter(google, "failing", {createTime: at(1)});
  await mentionApp(google, "hello", "bob", {createTime: at(1)});
  expect(await triage.hooks.readHook()).toMatchObject({failures: 1, received: [], firings: 2});

  vi.setSystemTime(Date.now() + 6 * MINUTE);
  try {
    await chatter(google, "stale", {createTime: at(30)});
    await chatter(google, "recent", {createTime: at(4 * 60)});
  } finally {
    vi.useRealTimers();
  }
  await triage.hooks.setHookBehavior({failures: 0});
  await later(6 * MINUTE);

  expect((await heard(triage)).toSorted()).toEqual(["m1", "recent"]);
});

it("delivers no thread to an Always-listening gadget in a conversation without threads, though Google names one", async () => {
  const google = mockGoogle();
  google.space = {spaceType: "GROUP_CHAT", spaceThreadingState: "UNTHREADED_MESSAGES"};
  const triage = await listening("ada");
  await chatter(google, "m1");
  await deliver();
  const {received} = await triage.hooks.readHook();
  expect(received).toHaveLength(1);
  expect(received[0]).not.toHaveProperty("threadId");
});

it.each([
  {who: "anyone", allowed: undefined as string[] | undefined, snippet: "anyone in the conversation", from: "anyone in that conversation"},
  {who: "its owner and one person", allowed: ["users/bob"], snippet: "you and 1 person you chose", from: "you and 1 person you chose"},
])("says where it connects, and on its hook, that an Always-listening gadget is given every message from $who, and may reply unreviewed", async (
  {allowed, snippet, from}) => {
  mockGoogle();
  const {hooks, facet, facetName, id, props} = await connection("ada", "Triage", allowed, true);
  await expect(hooks.chatDescribe(facetName, id, props)).resolves.toMatchObject({snippet:
    `Answers in Google Chat as the Cloudflare OS app, signed "Triage". Always listening: its hook receives every message from ${snippet}, ` +
    "not just @mentions, and posts no automatic status messages. Replies follow the workspace's approval policy and may post without review."});
  await hooks.chatSubscribe(facet);
  const description = (await hooks.readHookDescription())?.description;
  expect(description).toContain(`every new message in ${SPACE} from ${from}, not just those that @mention`);
  expect(description).toContain("may post without your review");
});

it("refuses an Always-listening connection to its owner's direct message with the app", async () => {
  const google = mockGoogle();
  google.space = IN_DM;
  google.appDm = SPACE;
  const {hooks, facetName, id, props} = await connection("ada", "Triage", undefined, true);
  await expect(Promise.resolve(hooks.chatDescribe(facetName, id, props))).rejects.toThrow("Always listening applies only to rooms");
});
