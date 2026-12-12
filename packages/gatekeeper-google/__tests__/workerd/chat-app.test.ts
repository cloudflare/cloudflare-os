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
import type {ChatCardButton, ChatCardV2} from "../../src/chat-app-cards";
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
// What the app says where nothing is connected, as its cards' fallback text.
const HOW_TO_CONNECT = "To connect one, open a gadget's Connections in Cloudflare OS, add \"Google Chat Bot\", and turn on its hook.";
const NOT_CONNECTED = `No gadget is connected to this conversation yet. ${HOW_TO_CONNECT}`;
const HELLO = `Hi, I'm Cloudflare OS. ${NOT_CONNECTED}`;
// A question's status message, headed by its gadget's name, as asText() renders its card.
const THINKING = "*Ping Bot*\nThinking...";
const STILL_WORKING = "*Ping Bot*\nStill working...";
const WAITING_APPROVAL = "*Ping Bot*\nFinished. Waiting for owner approval to post\n[Waiting for approval]";
const NOT_ALLOWED = "*Ping Bot*\nThis bot was not allowed to post its response.";
const NO_ANSWER = "*Ping Bot*\nNo answer is coming for this question.";
const STATUS = /^\*[^*\n]+\*\n(?:Thinking\.\.\.|Still working\.\.\.|Finished\. Waiting for owner approval to post\n\[Waiting for approval\]|This bot was not allowed to post its response\.|No answer is coming for this question\.)$/;
const ANOTHER_OWNER = "Someone else's gadget already answers as the Cloudflare OS app in this conversation. " +
  "Only one person's gadgets can answer in a conversation.";
const NOT_CONFIGURED = "The Cloudflare OS Chat app is not configured on this deployment.";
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

afterEach(() => {
  vi.unstubAllGlobals();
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
 * text paragraphs, decorated texts' labels below them, and chips as `[label]`, one per line.
 */
function asText(body: {text?: string; cardsV2?: ChatCardV2[]}): string {
  if (body.text !== undefined) return body.text;
  return (body.cardsV2 ?? []).flatMap(({card}) => [
    ...(card.header ? [`*${card.header.title}*`, ...(card.header.subtitle ? [card.header.subtitle] : [])] : []),
    ...card.sections.flatMap(section => section.widgets.flatMap(widget =>
      "textParagraph" in widget ? [widget.textParagraph.text]
        : "decoratedText" in widget ? [widget.decoratedText.bottomLabel ?? ""]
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
    /** While set, Chat throttles every message delete, or text update, with 429. */
    throttleDeletes: false,
    throttlePatches: false,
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
    /** Called before each listing of the conversation's members, as when Google is slow to answer it. */
    beforeListMembers: undefined as (() => void) | undefined,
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
      const answer = json({name: `${SPACE}/members/${member}`, state: "JOINED", member: {name: `users/${member}`, type: "HUMAN"}});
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
      return json({messages: [...new Set(google.messages.values())]
        .filter(message => message.thread?.name !== undefined && filter.includes(`thread.name = ${message.thread.name}`))});
    }
    if (url.pathname === `/v1/${SPACE}/messages` && method === "POST") {
      const sent = JSON.parse(init.body as string) as SentBody;
      const {cardsV2, fallbackText, ...rest} = sent;
      const body = {...rest, text: asText(sent)};
      if (google.holdPostOf === body.text) {
        google.heldPosts++;
        // Held until released or, as a fetch is, aborted.
        while (google.holdPostOf === body.text && !init.signal?.aborted) await scheduler.wait(5);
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
        name: `${SPACE}/messages/app-${google.posted.length}`, sender: {name: "users/app", type: "BOT"},
        space: {name: SPACE}, createTime: new Date().toISOString(),
        thread: {name: `${SPACE}/threads/app-${google.posted.length}`}, ...sent,
      };
      google.messages.set(posted.name!, posted);
      if (requestId !== null) google.createdBy.set(requestId, posted.name!);
      // Also read by the name the request gave it.
      const messageId = url.searchParams.get("messageId");
      if (messageId) google.messages.set(`${SPACE}/messages/${messageId}`, posted);
      return failure ? chatError(failure.status, "UNAVAILABLE") : json(posted);
    }
    const named = url.pathname.slice("/v1/".length);
    if (named.startsWith(`${SPACE}/messages/`) && method === "PATCH" && url.searchParams.get("updateMask") === "text") {
      if (google.throttlePatches) return transient(429, "RESOURCE_EXHAUSTED");
      const existing = google.messages.get(named);
      if (!existing) return chatError(404, "NOT_FOUND");
      const {text} = JSON.parse(init.body as string) as {text: string};
      google.patched.push({bearer, name: named, text});
      const updated = {...existing, text};
      google.messages.set(named, updated);
      return json(updated);
    }
    if (named.startsWith(`${SPACE}/messages/`) && method === "PATCH" && url.searchParams.get("updateMask") === "cardsV2") {
      if (google.throttlePatches) return transient(429, "RESOURCE_EXHAUSTED");
      const existing = google.messages.get(named);
      if (!existing) return chatError(404, "NOT_FOUND");
      const {cardsV2} = JSON.parse(init.body as string) as {cardsV2: ChatCardV2[]};
      google.patched.push({bearer, name: named, text: asText({cardsV2})});
      google.patchedCards.push({name: named, cardsV2});
      const updated = {...existing, cardsV2};
      google.messages.set(named, updated);
      return json(updated);
    }
    if (named.startsWith(`${SPACE}/messages/`) && method === "DELETE") {
      if (google.holdDeletesOf?.test(named)) {
        google.heldDeletes++;
        const holding = () => google.holdDeletesOf?.test(named) === true;
        while (holding() && !init.signal?.aborted) await scheduler.wait(5);
        init.signal?.throwIfAborted();
      }
      if (google.throttleDeletes) return transient(429, "RESOURCE_EXHAUSTED");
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
    if (message) return json(message);
    if (method === "GET" && named.startsWith(`${SPACE}/messages/`)) return chatError(404, "NOT_FOUND");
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

/**
 * Run the space driver's alarm `ms` from now, on a faked clock the runtime will not wake it for.
 * An alarm the driver armed for now (as settling notes inline does) is first left to the runtime,
 * which would otherwise run it on the faked clock alongside this one.
 */
async function later(ms: number): Promise<void> {
  await vi.waitFor(async () => {
    const {entries, alarm} = await driverState();
    // Each of these keeps an alarm armed, so none means the runtime is running it.
    const scheduled = entries.some(([key]) => /^(note|route|seenAt|msg|pick):/.test(key));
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
 * when that is null, watching it as theirs (a conversation connection); `allowedAskers` limits who
 * besides them may prompt a Chat bot connection's gadget.
 */
async function connection(subject: string, displayName: string | null = "Ping Bot", allowedAskers?: string[]) {
  const name = `chat-app-${crypto.randomUUID()}`;
  // One Google account per person in each test, whichever gadgets they connect it to.
  const userObject = testEnv.UserAccount.get(testEnv.UserAccount.idFromName(`${SPACE}:${subject}`));
  await runInDurableObject(userObject, (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("refreshToken", "refresh-token");
    state.storage.kv.put("accessToken", {token: `token-${subject}`, expires: new Date(Date.now() + 24 * 3_600_000)});
  });
  const props: GoogleChatGatekeeperImplProps = {
    userObjectId: userObject.id.toString(), spaceId: SPACE.slice("spaces/".length),
    ...(displayName === null ? {} : {app: {displayName, ...(allowedAskers ? {allowedAskers} : {})}}),
  };
  const hooks = testEnv.TestHooks.get(testEnv.TestHooks.idFromName(name));
  const facet = {facetName: `chat-${name}`, id: testEnv.GoogleChatGatekeeperImpl.idFromName(name).toString(), props};
  return {hooks, facet, ...facet};
}

/** `connection()`, its hook subscribed through the restored facet and enabled. */
async function enabled(subject: string, displayName: string | null = "Ping Bot", allowedAskers?: string[]) {
  const connected = await connection(subject, displayName, allowedAskers);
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
    cardsV2: [{cardId: "connect-space", card: {sections: [{widgets: [{decoratedText: {
      startIcon: {materialIcon: {name: "link"}}, text: "<b>Connect this space</b>", bottomLabel: HELLO, wrapText: true,
    }}]}]}}],
    fallbackText: HELLO,
  });
  const [first, again, readded] = google.posted.map(posted => posted.requestId);
  expect(again).toBe(first);
  expect(readded).not.toBe(first);
  expect(await driverState()).toEqual({entries: [], alarm: null});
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
  expect(google.cardsOf.get(google.posted[0])!.cardsV2[0].card.sections[0].widgets[1]).toEqual({buttonList: {buttons: [{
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
    .toEqual([["decoratedText"]]);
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

  const cards = [{
    title: "Ping Bot", subtitle: "Ada Lovelace's gadget",
    text: [
      "<b>Deploy &lt;prod&gt; finished</b>", "api-worker v42 - 3 min", "Commit", "a1b2c3d fix: retry &lt;timeouts&gt;",
      "Checks", "Unit: passed<br>E2E: passed", "Changed files", details,
    ].join("\n"),
    links: [{label: "View logs", url: "https://ci.example.com/run/42"}],
  }];
  expect(pending).toMatchObject({text: "", cards});
  const [stored] = [...new Set(google.messages.values())];
  const committed = await ada.hooks.runChatOperation(
    ada.facetName, ada.id, ada.props, queueId, "space.getMessage", [stored.name]) as ChatMessageInfo;
  expect(committed).toMatchObject({text: "", cards});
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
    body: {text: "Which gadget is this for?", thread: {name: elsewhere}, privateMessageViewer: {name: "users/bob"}},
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

it("says a picked gadget is gone once its hook is turned off, queueing nothing", async () => {
  const google = mockGoogle();
  const {echo, button} = await picking(google);
  await echo.hooks.chatDisableHook();

  expect(await click(button("Echo Two"))).toEqual(pickerSays("That gadget is no longer connected to this conversation."));
  expect((await echo.hooks.readHook()).received).toEqual([]);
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
  expect((await pickRows()).map(([, pick]) => pick)).toEqual([{staticList: true, createdAt: expect.any(Number)}]);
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
  expect((await pickRows()).map(([, pick]) => pick)).toEqual([{staticList: true, createdAt: expect.any(Number)}]);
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
  }},
  {change: "more gadgets added than fit as buttons", act: async () => {
    for (let i = 3; i <= 11; i++) await enabled("ada", `Bot ${i}`);
  }},
])("answers a question sent again once its picker was posted with that picker, though $change", async ({act}) => {
  const google = mockGoogle();
  const gadgets = await picking(google);
  await act(gadgets);

  expect((await ask(google, bare())).status).toBe(200);

  // Asked under the same request ID, which Google answers with the picker it posted.
  expect(said(google).map(posted => posted.requestId)).toEqual([gadgets.picker.requestId, gadgets.picker.requestId]);
  const appMessages = new Set([...google.messages.values()].filter(message => message.sender?.type === "BOT"));
  expect(appMessages.size).toBe(1);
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
  expect((await pickRows()).map(([, pick]) => pick)).toEqual([{staticList: true, createdAt: expect.any(Number)}]);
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
  expect((await pickRows()).map(([, pick]) => pick)).toEqual([{staticList: true, createdAt: expect.any(Number)}]);
  expect((await ping.hooks.readHook()).received).toEqual([]);
});

it("offers no picker for a question first answered that nothing was connected, once gadgets are", async () => {
  const google = mockGoogle();
  // Answered, storing nothing; Google sends the message again, its acknowledgement lost.
  await ask(google, bare());
  expect((await driverState()).entries).toEqual([]);
  const ping = await enabled("ada", "Ping Bot");
  await enabled("ada", "Echo Two");

  // Asked under the same request ID, which Google answers with what it posted first, echoing the
  // picker it was sent; reading that back shows it is no picker, so the pick has nothing to click.
  expect((await ask(google, bare())).status).toBe(200);
  expect((await pickRows()).map(([, pick]) => pick)).toEqual([{staticList: true, createdAt: expect.any(Number)}]);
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
  expect(said(google)).toHaveLength(1);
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
    title: "Ping Bot", subtitle: "Ada Lovelace's gadget", text: "hello all\nAs of 10:00",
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
  google.failPosts = [{status: 503}, {status: 503}, {status: 503}];
  expect((await ask(google, follow)).status).toBe(500);
  const [failed] = said(google);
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

it("lists and routes to only the gadgets an asker may prompt, never falling through to another", async () => {
  const google = mockGoogle();
  const open = await enabled("ada", "Bot A");
  const limited = await enabled("ada", "Bot B", ["users/alice"]);

  await ask(google, {name: `${SPACE}/messages/help`, argumentText: " help", thread: threadNamed("help")});
  expect(said(google).at(-1)!.body.text.split("\n").slice(1, -1)).toEqual(["- `bot-a:` Bot A"]);

  await ask(google, {name: `${SPACE}/messages/named`, argumentText: " bot-b: secret", thread: threadNamed("named")});
  expect(said(google).at(-1)!.body)
    .toEqual({text: NOT_THAT_GADGET, thread: threadNamed("named"), privateMessageViewer: {name: "users/bob"}});

  // Alice routes a thread to Bot B, where Bob's follow-up goes to neither.
  await ask(google, {name: `${SPACE}/messages/start`, argumentText: " bot-b: start", thread: threadNamed("routed")}, "alice");
  await ask(google, {name: `${SPACE}/messages/follow`, argumentText: " follow-up", thread: threadNamed("routed")});
  expect(said(google).at(-1)!.body)
    .toEqual({text: NOT_THAT_GADGET, thread: threadNamed("routed"), privateMessageViewer: {name: "users/bob"}});

  // Bot A is the one gadget Bob may prompt, so a bare question goes to it.
  await ask(google, {name: `${SPACE}/messages/bare`, argumentText: " hi", thread: threadNamed("new")});
  await deliver();
  expect(said(google)).toHaveLength(3);
  expect(await prompts(open)).toEqual(["hi"]);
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
  {who: "its owner alone", allowed: [], snippet: " Only you can prompt it.", from: "you in that conversation"},
  {who: "its owner, named among those chosen", allowed: ["users/ada"], snippet: " Only you can prompt it.",
    from: "you in that conversation"},
  {who: "its owner and two people", allowed: ["users/alice", "users/carol"],
    snippet: " Only you and 2 people you chose can prompt it.", from: "you and 2 people you chose in that conversation"},
])("says who may prompt a gadget for $who where it connects and on its hook", async ({allowed, snippet, from}) => {
  mockGoogle();
  const {hooks, facet, facetName, id, props} = await connection("ada", "Ping Bot", allowed);

  await expect(hooks.chatDescribe(facetName, id, props)).resolves.toMatchObject(
    {snippet: `Answers in Google Chat as the Cloudflare OS app, signed "Ping Bot".${snippet}`});
  await hooks.chatSubscribe(facet);
  expect((await hooks.readHookDescription())?.description).toBe(
    `Call this hook with each message that @mentions the Cloudflare OS app in ${SPACE}, or is sent to it directly ` +
    `there, from ${from}. It can read that conversation as you and queue replies as the app, signed "Ping Bot", for approval.`);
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

it("settles the questions in a thread when the gadget replies to a refused message there", async () => {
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

  const [status] = postedNames(google, THINKING);
  expect(status).toBeDefined();
  expect(google.deleted.map(deleted => deleted.name)).toEqual([status]);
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

it("drops the notes, saying nothing more, once the deployment switches the app off", async () => {
  const google = mockGoogle();
  await enabled("ada");
  await ask(google);
  await deliver();

  const projectNumber = testEnv.CHAT_APP_PROJECT_NUMBER;
  testEnv.CHAT_APP_PROJECT_NUMBER = "";
  try {
    await later(MINUTE + 1_000);
  } finally {
    testEnv.CHAT_APP_PROJECT_NUMBER = projectNumber;
  }
  await later(2 * MINUTE);

  expect(google.posted.map(posted => posted.body.text)).toEqual([THINKING]);
  expect(google.patched).toEqual([]);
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
      state.storage.kv.put(key, {...note, applyingActions: [first.actionId]});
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

/** Ada's gadget replies to Bob's question in the thread, whose status message then says the reply waits for approval. */
async function noted(google: ReturnType<typeof mockGoogle>) {
  const ada = await enabled("ada");
  await ada.hooks.setHookBehavior({reply: "hi"});
  await ask(google);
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
  {kind: "never says", recovers: false},
  {kind: "finds it later", recovers: true},
])("says nothing more of a denied reply Google can't find or deny the send of, unless it $kind", async ({recovers}) => {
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
  expect(google.deleted).toEqual(recovers ? [{bearer: "Bearer app-token", name: note}] : []);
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
