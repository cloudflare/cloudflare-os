// A Google Group binding, inside the gatekeeper worker: the owner's mailbox and Cloud Identity are
// the fetch mock below, and members open it through a real GoogleVerifier with their own token.
// Every scenario runs against both classes that serve one: the Gmail class, which connections made
// before Google Group connections had their own class keep, and GoogleGroupGatekeeperImpl.

import {env} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";
import {afterEach, describe, expect, it, vi} from "vitest";
import type {ActionKind, Cursor, ResourceDescription} from "@gadgets/workshop-shared/gatekeeper";
import type {GmailGatekeeperImplProps} from "../../src/gmail";
import type {GoogleGroupGatekeeperImplProps} from "../../src/groups";
import type {GoogleGroupSession} from "../../src/google-group-types";
import type {GoogleGroupMember} from "../../src/groups-types";
import type {
  GmailAttachment, GmailGroupMessage, GmailGroupMessageInfo, GmailGroupThread, GmailGroupThreadEntry,
  GmailGroupThreadInfo,
} from "../../src/types";

type TestHooks = {
  serveAsGoogleGroup(facetName: string, props: GoogleGroupGatekeeperImplProps): Promise<void>;
  startSession(facetName: string, id: string, props: GmailGatekeeperImplProps, queueId: string): Promise<void>;
  openGmailSession(facetName: string, id: string, props: GmailGatekeeperImplProps, queueId: string):
    Promise<GoogleGroupSession & Disposable>;
  gmailVerifyObserverAccess(
      facetName: string, id: string, props: GmailGatekeeperImplProps,
      observers: Array<{id: string; userObjectId: string}>, subresources: string[],
  ): Promise<{allowedObserverIds: string[]}>;
  gmailDeliverOnce(
      facetName: string, id: string, props: GmailGatekeeperImplProps, queueId: string,
      messageId: string): Promise<GmailGroupMessageInfo[]>;
  gmailScreen(facetName: string, id: string, props: GmailGatekeeperImplProps, messageId: string): Promise<boolean>;
  describe(facetName: string, id: string, props: GmailGatekeeperImplProps): Promise<ResourceDescription>;
  getAutoApprovableActions(facetName: string, id: string, props: GmailGatekeeperImplProps):
    Promise<ActionKind[]>;
  readQueue(queueId: string): Promise<{observations: unknown[]}>;
};

const testEnv = env as unknown as {
  GmailGatekeeperImpl: DurableObjectNamespace;
  GoogleGroupGatekeeperImpl: DurableObjectNamespace;
  UserAccount: DurableObjectNamespace;
  TestHooks: DurableObjectNamespace;
};

/** The two classes a Google Group connection can be served by. */
const CLASSES = ["GmailGatekeeperImpl", "GoogleGroupGatekeeperImpl"] as const;
type ServingClass = typeof CLASSES[number];

const GROUP = "team@example.com";
const GROUP_NAME = "groups/0abc123";
/** What every mail read of the group reports, and a member's own account is checked against. */
const GROUP_SUBRESOURCE = "gmail/group/0abc123";
/** What a read of the group's details reports, and of its members. */
const DETAILS_SUBRESOURCE = "groups/group/0abc123";
const MEMBERS_SUBRESOURCE = "groups/members/0abc123";
const OWNER = "owner@example.com";
const MEMBER = "member@example.com";
const BOUNCE = "team+bncabc123@example.com";
const SIGNATURE = "J1MSAw4BYwbhRuTjoELVtm2BX1xZDrrrPB2pXf";
const DMARC_PASS = "mx.google.com; dmarc=pass (p=REJECT) header.from=example.org";
/** Authenticated as from the group's own domain: a colleague's mail. */
const INSIDE_PASS = "mx.google.com; dmarc=pass (p=REJECT) header.from=example.com";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {status, headers: {"Content-Type": "application/json"}});

const day = (iso: string) => Date.parse(`${iso}T12:00:00Z`);

type Message = {
  id: string; threadId: string; arrived: number; headers: Array<[string, string]>; labelIds?: string[];
  /** Headers in a shape the metadata parser can't read. */
  malformed?: boolean;
  /** The text of a file attached as `notes.txt`. */
  attachment?: string;
};

/** A copy Google Groups delivered. */
const delivered = (id: string, threadId: string, arrived: number, subject: string): Message => ({
  id, threadId, arrived, headers: [
    ["Return-Path", `<${BOUNCE}>`],
    ["Authentication-Results",
      `mx.google.com; dkim=pass header.i=@example.com header.b=J1MSAw4B; spf=pass smtp.mailfrom=${BOUNCE}`],
    ["DKIM-Signature", `v=1; d=example.com; s=s1; h=list-id:from:to:subject; b=${SIGNATURE}`],
    ["From", "Ada <ada@example.net>"],
    ["To", GROUP],
    ["Subject", subject],
    ["List-ID", "<team.example.com>"],
  ],
});

/** Mail that reached the owner directly, authenticated as from example.org. */
const direct = (
    id: string, threadId: string, arrived: number, from: string, to: string, subject: string,
    auth = DMARC_PASS): Message => ({
  id, threadId, arrived, headers: [
    ["Authentication-Results", auth], ["From", from], ["To", to], ["Subject", subject],
  ],
});

/**
 * The owner's mailbox: the group's conversations, a private reply in one, a forgery, and the
 * owner's own message to the group with a Bcc members aren't shown.
 */
const MAILBOX: Message[] = [
  delivered("a1", "f1", day("2026-03-01"), "Launch notes"),
  direct("a2", "f1", day("2026-03-02"), "Cy <cy@example.org>", OWNER, "Re: Launch notes, just between us"),
  direct("a3", "f2", day("2026-06-01"), "Bea <bea@example.com>", GROUP, "Venue", INSIDE_PASS),
  direct("a4", "f3", day("2026-06-02"), "Mallory <mallory@example.org>", GROUP, "Forged",
    "mx.google.com; dmarc=fail header.from=example.org"),
  {id: "a5", threadId: "f4", arrived: day("2026-02-01"), labelIds: ["SENT"], headers: [
    ["From", OWNER], ["To", GROUP], ["Bcc", "hidden@example.org"], ["Subject", "Kickoff"],
  ]},
];

/** A file in the owner's Drive: how the group can reach it, and what its owner restricts. */
type DriveFake = {
  id: string; name: string; mimeType: string; content: string;
  /** The group's role on it, as Drive's `in readers` and `in writers` search finds it and its permissions list it. */
  group?: "reader" | "commenter" | "writer";
  /** Whether readers, or editors too, may not download it. */
  restrictedForReaders?: boolean;
  restrictedForWriters?: boolean;
  /** Whether only editors may download, print or copy it, an older setting of the same kind. */
  copyRequiresWriterPermission?: boolean;
  /** Whether the owner may comment on it, and so sees its comments. */
  ownerCanComment?: boolean;
  /** Whether Drive refuses the owner its permission list, as for one who can't share it. */
  permissionsHidden?: boolean;
  /** Whether Drive answers a read of it with a rate limit. */
  rateLimited?: boolean;
};

type Backend = {
  /** Direct members; anyone else is not one. */
  members: Set<string>;
  /** The group's primary address as Cloud Identity reports it now. */
  groupAddress: string;
  /** When Cloud Identity says the group was created. */
  groupCreated: string;
  /** Addresses the group also answers at. */
  groupAliases: string[];
  /** Whether the group has been deleted since. */
  groupDeleted?: boolean;
  /** Requests made to Cloud Identity, and to Google's account endpoints. */
  identityRequests: number;
  accountRequests: number;
  /** Messages beyond {@link MAILBOX}. */
  extra: Message[];
  /** What Gmail returns for a thread, in place of the messages that carry its ID. */
  threads: Map<string, Message[]>;
  /** Status Cloud Identity's membership lookups answer with, when not 200. */
  membershipFailure?: number;
  /** Whose token the group won't show its member list to. */
  membersHiddenFrom?: "owner" | "observer";
  /** Whose token the group itself is hidden from. */
  groupHiddenFrom?: "owner" | "observer";
  /** Whether the owner's token may look a member up, as the group's details' `findMember` does. */
  ownerLookups?: boolean;
  /** The owner's calendar's events, as Google Calendar returns them. */
  events: object[];
  /** Files in the owner's Drive, with how the group can reach each. */
  files: DriveFake[];
  /** Which tokens lack the scope Cloud Identity needs. */
  scopeInsufficient?: "owner" | "observer";
  /** Whether Google has verified the observer's address. */
  observerVerified: boolean;
  /** The address Google verified for the observer's account. */
  observerEmail: string;
  /** The iCalendar UIDs of the events on the observer's own calendar. */
  observerEvents: Set<string>;
  /** The files the observer's own Drive sees, and whether it may download each. */
  observerFiles: Map<string, {canDownload: boolean}>;
  /** The scopes the observer's account was last granted; absent, an account from before scopes were recorded. */
  observerScopes?: string[];
  /** Every Gmail search, as sent. */
  queries: string[];
  /** How many times an attachment's bytes were fetched. */
  attachmentReads: number;
};

function makeHarness(
    serving: ServingClass, binding: Pick<GmailGatekeeperImplProps, "groupOutsideSenders"> = {},
    options: {mail?: false; calendar?: true; drive?: true} = {}) {
  const backend: Backend = {
    members: new Set(), groupAddress: GROUP, groupCreated: "2020-01-01T00:00:00Z", groupAliases: [], identityRequests: 0, accountRequests: 0,
    extra: [], threads: new Map(), observerVerified: true, observerEmail: MEMBER, queries: [], attachmentReads: 0,
    events: [], files: [], observerEvents: new Set(), observerFiles: new Map(),
  };
  const mailbox = () => [...MAILBOX, ...backend.extra];
  const base64Url = (text: string) => btoa(text).replaceAll("+", "-").replaceAll("/", "_");
  const body = (message: Message) => ({size: 5, data: base64Url(`Body of ${message.id}`)});
  const raw = (message: Message, full: boolean) => ({
    id: message.id, threadId: message.threadId, labelIds: message.labelIds ?? ["INBOX"],
    internalDate: String(message.arrived), snippet: `Opening words of ${message.id}`,
    payload: {
      mimeType: !full ? undefined : message.attachment === undefined ? "text/plain" : "multipart/mixed",
      headers: message.malformed ? {} : message.headers.map(([name, value]) => ({name, value})),
      ...(!full ? {} : message.attachment === undefined ? {body: body(message)} : {parts: [
        {partId: "0", mimeType: "text/plain", body: body(message)},
        {
          partId: "1", mimeType: "text/plain", filename: "notes.txt",
          headers: [{name: "Content-Disposition", value: 'attachment; filename="notes.txt"'}],
          body: {attachmentId: "abc1", size: message.attachment.length},
        },
      ]}),
    },
  });
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const token = new Headers(init.headers).get("Authorization") ?? "";
    if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") {
      backend.accountRequests++;
      return json(token.endsWith("observer-token")
        ? {sub: "member-subject", email: backend.observerEmail, email_verified: backend.observerVerified}
        : {sub: "owner-subject", email: OWNER, email_verified: true});
    }
    if (url.hostname === "cloudidentity.googleapis.com") {
      backend.identityRequests++;
      const who = token.endsWith("observer-token") ? "observer" : "owner";
      if (backend.scopeInsufficient === who) {
        return json({error: {code: 403, details: [{reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT"}]}}, 403);
      }
      const path = url.pathname.slice("/v1/".length);
      if (path === "groups:lookup") {
        return url.searchParams.get("groupKey.id") === backend.groupAddress
          ? json({name: GROUP_NAME})
          : json({error: {code: 404}}, 404);
      }
      if (path === GROUP_NAME) {
        if (backend.groupDeleted) return json({error: {code: 404}}, 404);
        if (backend.groupHiddenFrom === who) return json({error: {code: 403}}, 403);
        return json({
          name: GROUP_NAME, groupKey: {id: backend.groupAddress}, displayName: "Team",
          additionalGroupKeys: backend.groupAliases.map(alias => ({id: alias})),
          labels: {"cloudidentity.googleapis.com/groups.discussion_forum": ""},
          createTime: backend.groupCreated,
        });
      }
      if (backend.membershipFailure) return json({error: {code: backend.membershipFailure}}, backend.membershipFailure);
      if (path.startsWith(`${GROUP_NAME}/memberships`) && backend.membersHiddenFrom === who) {
        return json({error: {code: 403}}, 403);
      }
      // The group's member list, as its details' reads list it, one member to a membership.
      const members = [...backend.members];
      if (path === `${GROUP_NAME}/memberships`) {
        const size = Number(url.searchParams.get("pageSize"));
        return json({memberships: members.slice(0, size).map(member => ({
          name: `${GROUP_NAME}/memberships/m${members.indexOf(member)}`,
          preferredMemberKey: {id: member}, type: "USER", roles: [{name: "MEMBER"}],
        }))});
      }
      const membership = new RegExp(`^${GROUP_NAME}/memberships/m(\\d+)$`).exec(path);
      if (membership && members[Number(membership[1])]) {
        return json({preferredMemberKey: {id: members[Number(membership[1])]}, type: "USER", roles: [{name: "MEMBER"}]});
      }
      if (path === `${GROUP_NAME}/memberships:lookup`) {
        // A member's own account asks after itself; the owner asks only through the group's details.
        if (who !== "observer" && !backend.ownerLookups) throw new Error("A membership was looked up with the owner's token.");
        const member = url.searchParams.get("memberKey.id")!;
        return backend.members.has(member)
          ? json({name: who === "observer"
            ? `${GROUP_NAME}/memberships/${btoa(member).replaceAll("=", "")}`
            : `${GROUP_NAME}/memberships/m${members.indexOf(member)}`})
          : json({error: {code: 404}}, 404);
      }
    }
    // An observer's own calendar, asked whether it holds one event.
    if (url.pathname === "/calendar/v3/calendars/primary/events" && url.searchParams.has("iCalUID")) {
      if (!token.endsWith("observer-token")) throw new Error("An event was looked up with the owner's token.");
      const uid = url.searchParams.get("iCalUID")!;
      return json({items: backend.observerEvents.has(uid) ? [{id: "x", iCalUID: uid, status: "confirmed"}] : []});
    }
    if (url.href.startsWith("https://www.googleapis.com/calendar/v3/calendars/primary/events?")) {
      return json({items: backend.events});
    }
    // An observer's own Drive, asked about files in one batch.
    if (url.href === "https://www.googleapis.com/batch/drive/v3") {
      if (!token.endsWith("observer-token")) throw new Error("Files were checked with the owner's token.");
      const ids = [...String(init?.body).matchAll(/GET \/drive\/v3\/files\/([\w-]+)/g)].map(match => match[1]);
      const boundary = "group_batch";
      const parts = ids.map((fileId, index) => {
        const seen = backend.observerFiles.get(fileId);
        return [
          `--${boundary}`, "Content-Type: application/http", `Content-ID: <response-item-${index}>`, "",
          seen ? "HTTP/1.1 200 OK" : "HTTP/1.1 404 Not Found", "Content-Type: application/json", "",
          JSON.stringify(seen
            ? {id: fileId, name: fileId, mimeType: "text/plain", trashed: false, capabilities: {canDownload: seen.canDownload}}
            : {error: {code: 404, message: "File not found"}}),
        ].join("\r\n");
      });
      return new Response(`${parts.join("\r\n")}\r\n--${boundary}--\r\n`,
        {headers: {"Content-Type": `multipart/mixed; boundary=${boundary}`}});
    }
    if (url.hostname === "www.googleapis.com" && url.pathname.startsWith("/drive/v3/files")) {
      // Drive's search for what the group can reach, as the owner: `in readers or in writers`, or
      // `in writers` alone, optionally narrowed to one name.
      const q = url.searchParams.get("q") ?? "";
      if (url.pathname === "/drive/v3/files") {
        const writers = q.includes(`'${GROUP}' in writers`) && !q.includes("in readers");
        const reachable = q.includes(`'${GROUP}' in`);
        const name = /name = '([^']*)'/.exec(q)?.[1];
        return json({files: backend.files
          .filter(file => !reachable || (writers ? file.group === "writer" : file.group !== undefined))
          .filter(file => name === undefined || file.name === name)
          .map(({id, name: fileName, mimeType, content}) => ({
            id, name: fileName, mimeType, size: String(content.length), modifiedTime: "2026-01-01T00:00:00Z",
            capabilities: {canDownload: true},
          }))});
      }
      const match = /^\/drive\/v3\/files\/(\w+)(\/export|\/permissions)?$/.exec(url.pathname);
      const file = match && backend.files.find(candidate => candidate.id === match[1]);
      if (!file) return json({error: {code: 404}}, 404);
      const refusal = (reason: string) => json({error: {code: 403, errors: [{reason}]}}, 403);
      if (file.rateLimited) return refusal("userRateLimitExceeded");
      if (match![2] === "/permissions") {
        if (file.permissionsHidden) return refusal("insufficientFilePermissions");
        return json({permissions: [
          {id: "owner", type: "user", role: "owner", emailAddress: OWNER},
          ...(file.group ? [{id: "team", type: "group", role: file.group, emailAddress: GROUP}] : []),
        ]});
      }
      if (match![2] || url.searchParams.get("alt") === "media") {
        return new Response(file.content, {status: url.searchParams.get("alt") === "media" ? 206 : 200, headers: {
          "Content-Range": `bytes 0-${file.content.length - 1}/${file.content.length}`,
        }});
      }
      if (url.searchParams.get("fields") === "capabilities(canComment)") {
        return json({capabilities: {canComment: file.ownerCanComment === true}});
      }
      if (url.searchParams.get("fields")?.startsWith("copyRequiresWriterPermission")) {
        return json({
          copyRequiresWriterPermission: file.copyRequiresWriterPermission === true,
          downloadRestrictions: {effectiveDownloadRestrictionWithContext: {
            restrictedForReaders: file.restrictedForReaders === true, restrictedForWriters: file.restrictedForWriters === true,
          }},
        });
      }
      return json({
        id: file.id, name: file.name, mimeType: file.mimeType, size: String(file.content.length),
        modifiedTime: "2026-01-01T00:00:00Z", capabilities: {canDownload: true},
      });
    }
    if (url.hostname === "gmail.googleapis.com") {
      const path = url.pathname.slice("/gmail/v1/users/me".length);
      if (path === "/messages") {
        backend.queries.push(url.searchParams.get("q") ?? "");
        // Gmail's own matching is not modelled: every message is a candidate, newest first, and
        // admission alone decides.
        const after = /after:(\d+)/.exec(url.searchParams.get("q") ?? "");
        const messages = mailbox()
          .filter(message => !after || message.arrived > Number(after[1]) * 1000)
          .toSorted((a, b) => b.arrived - a.arrived)
          .map(({id, threadId}) => ({id, threadId}));
        return json({messages});
      }
      const thread = /^\/threads\/(\w+)$/.exec(path);
      if (thread) {
        const messages = backend.threads.get(thread[1]) ?? mailbox().filter(message => message.threadId === thread[1]);
        return messages.length === 0
          ? json({error: {code: 404}}, 404)
          : json({id: thread[1], snippet: "Gmail's snippet of the whole thread", messages: messages.map(message => raw(message, false))});
      }
      const attachment = /^\/messages\/(\w+)\/attachments\/abc1$/.exec(path);
      if (attachment) {
        backend.attachmentReads++;
        const found = mailbox().find(candidate => candidate.id === attachment[1]);
        return found?.attachment === undefined
          ? json({error: {code: 404}}, 404)
          : json({size: found.attachment.length, data: base64Url(found.attachment)});
      }
      const message = /^\/messages\/(\w+)$/.exec(path);
      if (message) {
        const found = mailbox().find(candidate => candidate.id === message[1]);
        return found ? json(raw(found, url.searchParams.get("format") === "full")) : json({error: {code: 404}}, 404);
      }
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const name = `gmail-group-${crypto.randomUUID()}`;
  const hook = testEnv.TestHooks.get(testEnv.TestHooks.idFromName(name));
  const id = testEnv[serving].idFromName(name).toString();
  const facetName = `gmail-${name}`;
  const userObjectId = testEnv.UserAccount.idFromName(name).toString();
  const props: GmailGatekeeperImplProps = {userObjectId, groupAddress: GROUP, ...binding};
  // What GoogleGroupGatekeeperImpl's getGatekeeperClassFor() mints for the same URL.
  const groupProps: GoogleGroupGatekeeperImplProps = {
    userObjectId, groupAddress: GROUP,
    ...(binding.groupOutsideSenders ? {outsideSenders: true} : {}), ...(options.mail === false ? {mail: false} : {}),
    ...(options.calendar ? {calendar: true} : {}), ...(options.drive ? {drive: true} : {}),
  };
  const queueId = `queue-${crypto.randomUUID()}`;
  const observerId = testEnv.UserAccount.idFromName(`${name}-observer`);
  const seed = (userObject: DurableObjectId, token: string) =>
    runInDurableObject(testEnv.UserAccount.get(userObject), (_instance: unknown, state: DurableObjectState) => {
      state.storage.kv.put("refreshToken", `${token}-refresh`);
      state.storage.kv.put("accessToken", {token, expires: new Date(Date.now() + 3_600_000)});
    });
  const run = <T>(callback: (instance: TestHooks) => T | Promise<T>) =>
    runInDurableObject(hook, callback as never) as Promise<T>;
  const ready = seed(testEnv.UserAccount.idFromName(name), "access-token")
    .then(() => seed(observerId, "observer-token"))
    .then(() => backend.observerScopes === undefined ? undefined
      : runInDurableObject(testEnv.UserAccount.get(observerId), (_instance: unknown, state: DurableObjectState) => {
        state.storage.kv.put("grantedScopes", backend.observerScopes);
      }))
    .then(() => serving === "GoogleGroupGatekeeperImpl"
      ? run(instance => instance.serveAsGoogleGroup(facetName, groupProps)) : undefined)
    .then(() => run(instance => instance.startSession(facetName, id, props, queueId)));
  return {
    backend,
    session: () => ready.then(() => (hook as unknown as TestHooks).openGmailSession(facetName, id, props, queueId)),
    /** Whether the observer's own account may read `subresources`, as the Workshop asks. */
    admits: (subresources = [GROUP_SUBRESOURCE]) => ready
      .then(() => (hook as unknown as TestHooks).gmailVerifyObserverAccess(
        facetName, id, props, [{id: "viewer", userObjectId: observerId.toString()}], subresources))
      .then(({allowedObserverIds}) => allowedObserverIds.includes("viewer")),
    screen: (messageId: string) => ready.then(() =>
      (hook as unknown as TestHooks).gmailScreen(facetName, id, props, messageId)),
    deliver: (messageId: string) => ready.then(() =>
      (hook as unknown as TestHooks).gmailDeliverOnce(facetName, id, props, queueId, messageId)),
    describe: () => ready.then(() => run(instance => instance.describe(facetName, id, props))),
    autoApprovable: () => ready.then(() => run(instance => instance.getAutoApprovableActions(facetName, id, props))),
    observations: () => ready.then(() => run(instance => instance.readQueue(queueId))).then(queue => queue.observations),
  };
}

async function drain(cursor: Cursor<GmailGroupThreadEntry> & Disposable): Promise<GmailGroupThreadInfo[]> {
  const infos: GmailGroupThreadInfo[] = [];
  try {
    for (let page = await cursor.next(); page !== null; page = await cursor.next()) {
      for (const entry of page) {
        infos.push(entry.info);
        (entry.thread as unknown as Disposable)[Symbol.dispose]();
      }
    }
  } finally {
    cursor[Symbol.dispose]();
  }
  return infos;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe.each(CLASSES)("Google Group mail, served by %s", serving => {
  const harness = (...args: Parameters<typeof makeHarness> extends [unknown, ...infer Rest] ? Rest : never) =>
    makeHarness(serving, ...args);
  it("shows only the group's messages, and describes threads by them alone", async () => {
    const gmail = harness();
    using session = await gmail.session();
    const threads = await drain(await session.listThreads() as never);

    expect(threads.map(thread => thread.id)).toEqual(["f2", "f1", "f4"]);
    expect(threads[1]).toEqual({
      id: "f1", subject: "Launch notes", messageCount: 1, latestMessageId: "a1", snippet: "Opening words of a1",
      timestamp: new Date(day("2026-03-01")), participants: [{address: "ada@example.net", name: "Ada"}, {address: GROUP}],
    });
    expect(JSON.stringify(threads)).not.toMatch(/cy@example\.org|just between us|whole thread|Opening words of a2|INBOX|hidden@/);
    expect(gmail.backend.queries[0]).toBe(
      `{list:${GROUP} to:${GROUP} cc:${GROUP} bcc:${GROUP}} -in:drafts`);

    using thread = await session.getThread("f1") as GmailGroupThread & Disposable;
    using messages = await thread.messages() as never as Array<{info: GmailGroupMessageInfo}> & Disposable;
    expect(messages.map(entry => entry.info.id)).toEqual(["a1"]);
    expect(Object.keys(messages[0].info).toSorted()).toEqual(["cc", "from", "id", "snippet", "subject", "threadId", "timestamp", "to"]);

    for (const observation of await gmail.observations()) {
      // Shared by membership alone: as a mailbox's reads, the group's leave auto-approval on.
      expect(observation).toMatchObject({subresources: [GROUP_SUBRESOURCE]});
      expect(observation).not.toHaveProperty("containsRestrictedData");
    }
  });

  it("reads a message that isn't the group's the same as one that doesn't exist", async () => {
    const gmail = harness();
    using session = await gmail.session();
    for (const id of ["a2", "a4", "ffff"]) {
      await expect(Promise.resolve(session.getMessage(id)), id).rejects.toThrow("This isn't one of the group's messages.");
    }
    await expect(Promise.resolve(session.getThread("f3"))).rejects.toThrow("This isn't one of the group's messages.");
    await expect(Promise.resolve(session.getThread("ffff"))).rejects.toThrow("This isn't one of the group's messages.");

    using message = await session.getMessage("a3") as GmailGroupMessage & Disposable;
    expect(await message.getContent()).toEqual({text: "Body of a3"});
  });

  it("shows mail from outside the group's domain that only names the group as a reply, never on its own", async () => {
    const gmail = harness();
    // Sent to the owner alone with the group typed in To: the group never delivered it.
    gmail.backend.extra.push(
      direct("b1", "f5", day("2026-06-04"), "Dan <dan@example.org>", GROUP, "Read this"),
      {...direct("b2", "f1", day("2026-03-04"), "Dan <dan@example.org>", OWNER, "Re: Launch notes"),
        headers: [["Authentication-Results", DMARC_PASS], ["From", "Dan <dan@example.org>"], ["Reply-To", "Desk <desk@example.org>"],
          ["To", OWNER], ["Cc", GROUP], ["Subject", "Re: Launch notes"]]});
    using session = await gmail.session();

    const threads = await drain(await session.listThreads() as never);
    expect(threads.map(thread => thread.id)).toEqual(["f2", "f1", "f4"]);
    expect(threads[1]).toMatchObject({messageCount: 2, latestMessageId: "b2", snippet: "Opening words of b2"});
    await expect(Promise.resolve(session.getMessage("b1"))).rejects.toThrow("This isn't one of the group's messages.");
    await expect(Promise.resolve(session.getThread("f5"))).rejects.toThrow("This isn't one of the group's messages.");

    using reply = await session.getMessage("b2") as GmailGroupMessage & Disposable;
    expect(await reply.getMetadata()).toMatchObject({
      from: {address: "dan@example.org", name: "Dan"}, replyTo: [{address: "desk@example.org", name: "Desk"}],
    });
    expect(await reply.getContent()).toEqual({text: "Body of b2"});

    expect(await gmail.screen("b1")).toBe(false);
    expect(await gmail.deliver("b1")).toEqual([]);
    expect(await gmail.screen("b2")).toBe(true);
    expect(await gmail.deliver("b2")).toMatchObject([{id: "b2"}]);

    // Once the conversation's own message is gone, the reply is nobody's again.
    gmail.backend.threads.set("f1", [
      {...MAILBOX[0], labelIds: ["TRASH"]}, gmail.backend.extra[1],
    ]);
    await expect(Promise.resolve(reply.getContent())).rejects.toThrow("This isn't one of the group's messages.");
  });

  it("shows outside mail that names the group at once on a binding that takes any, hooks included", async () => {
    const gmail = harness({groupOutsideSenders: true});
    gmail.backend.extra.push(
      direct("b1", "f5", day("2026-06-04"), "Dan <dan@example.org>", GROUP, "Feedback"),
      direct("b4", "f6", day("2026-06-05"), "Dan <dan@example.org>", OWNER, "Just for you"));
    using session = await gmail.session();

    const threads = await drain(await session.listThreads() as never);
    expect(threads.map(thread => thread.id)).toEqual(["f5", "f2", "f1", "f4"]);
    expect(await gmail.screen("b1")).toBe(true);
    expect(await gmail.deliver("b1")).toMatchObject([{id: "b1", subject: "Feedback"}]);
    // Still only authenticated mail that names the group.
    for (const id of ["b4", "a2", "a4"]) {
      expect(await gmail.screen(id), id).toBe(false);
      await expect(Promise.resolve(session.getMessage(id)), id).rejects.toThrow("This isn't one of the group's messages.");
    }
    expect(await gmail.describe()).toMatchObject({
      url: "https://groups.google.com/a/example.com/g/team?senders=anyone",
    });
  });

  it("shows nothing that arrived before the group was created, at an address an earlier group had", async () => {
    const gmail = harness();
    gmail.backend.groupCreated = "2026-05-01T00:00:00Z";
    using session = await gmail.session();
    const threads = await drain(await session.listThreads() as never);
    expect(threads.map(thread => thread.id)).toEqual(["f2"]);
    await expect(Promise.resolve(session.getMessage("a1"))).rejects.toThrow("This isn't one of the group's messages.");
    expect(await gmail.screen("a1")).toBe(false);
  });

  it("reports the group before telling its name", async () => {
    const gmail = harness();
    using session = await gmail.session();
    expect(await session.getGroupAddress()).toEqual({address: GROUP, name: "Team"});
    expect(await gmail.observations()).toMatchObject([
      {subresources: [GROUP_SUBRESOURCE]},
    ]);
  });

  it("reads an attachment only while its message is still the group's", async () => {
    const gmail = harness();
    const filed = {...delivered("b3", "f5", day("2026-06-05"), "Notes attached"), attachment: "Agenda"};
    gmail.backend.extra.push(filed);
    using session = await gmail.session();
    using message = await session.getMessage("b3") as GmailGroupMessage & Disposable;
    using attachments = await message.attachments() as never as
      Array<{info: {filename?: string; size: number}; attachment: GmailAttachment}> & Disposable;
    expect(attachments.map(entry => entry.info)).toMatchObject([{filename: "notes.txt", size: 6}]);
    const [{attachment}] = attachments;

    expect(new TextDecoder().decode(await attachment.getContent())).toBe("Agenda");
    await expect(Promise.resolve(attachment.readPdf())).rejects.toThrow("This attachment is not a PDF.");
    for (const observation of await gmail.observations()) {
      expect(observation).toMatchObject({subresources: [GROUP_SUBRESOURCE]});
    }

    // The owner bins the message: a capability handed out before reads nothing more of it.
    filed.labelIds = ["TRASH"];
    const reads = gmail.backend.attachmentReads;
    for (const read of [() => attachment.getMetadata(), () => attachment.getContent()]) {
      await expect(Promise.resolve(read())).rejects.toThrow("This isn't one of the group's messages.");
    }
    expect(gmail.backend.attachmentReads).toBe(reads);
  });

  it("reads a thread that isn't the group's the same however Gmail answers for it", async () => {
    const gmail = harness();
    const forged = (id: string, threadId: string) =>
      direct(id, threadId, day("2026-06-03"), "Mallory <mallory@example.org>", GROUP, "Forged", "none");
    gmail.backend.threads.set("f6", Array.from({length: 1001}, (_, n) => forged(`c${n.toString(16)}`, "f6")));
    gmail.backend.threads.set("f7", [forged("d1", "f8")]);
    gmail.backend.extra.push({...forged("e1", "f9"), malformed: true});
    using session = await gmail.session();
    for (const id of ["f6", "f7", "f9"]) {
      await expect(Promise.resolve(session.getThread(id)), id).rejects.toThrow("This isn't one of the group's messages.");
    }
    await expect(Promise.resolve(session.getMessage("e1"))).rejects.toThrow("This isn't one of the group's messages.");
  });

  it("drops a message whose headers don't parse rather than failing the page", async () => {
    const gmail = harness();
    gmail.backend.extra.push({...delivered("e2", "f1", day("2026-03-03"), "Unreadable"), malformed: true});
    using session = await gmail.session();
    const threads = await drain(await session.listThreads() as never);
    expect(threads.map(thread => thread.id)).toEqual(["f2", "f1", "f4"]);
    expect(threads[1].latestMessageId).toBe("a1");
  });

  it("refuses searches that test the owner's own labels, stars or folders", async () => {
    const gmail = harness();
    using session = await gmail.session();
    for (const query of ["label:secret", "is:starred", "in:sent", "-category:social", "deliveredto:owner@example.com",
      "bcc:someone@example.com", "has:userlabels", "has:yellow-star", "(launch OR label:x)", "x.label:y"]) {
      await expect(Promise.resolve(session.searchThreads(query)), query).rejects.toThrow(/A group search can't use/);
    }
    for (const query of ["from:ada@example.net", "subject:\"label:x\"", "has:attachment newer_than:7d", "venue 10:30"]) {
      (await session.searchThreads(query) as unknown as Disposable)[Symbol.dispose]();
    }
  });

  it("never lists a conversation in search results because of the owner's hidden Bcc", async () => {
    const gmail = harness();
    using session = await gmail.session();
    // The mock matches every message, as a search for the Bcc'd address would match a5.
    const found = await drain(await session.searchThreads("hidden@example.org") as never);
    expect(found.map(thread => thread.id)).toEqual(["f2", "f1"]);
  });

  it("delivers the group's new mail to hooks, and nothing else", async () => {
    const gmail = harness();
    (await gmail.session())[Symbol.dispose]();
    const {identityRequests, accountRequests} = gmail.backend;
    // Screened before a firing starts, so the rest of the mailbox never wakes the workspace.
    expect(await gmail.screen("a3")).toBe(true);
    expect(await gmail.screen("a2")).toBe(false);
    expect(await gmail.screen("a4")).toBe(false);
    expect(await gmail.screen("ffff")).toBe(false);
    // Screening reads the group and mailbox as last resolved: each of the owner's messages costs only its read.
    expect(gmail.backend.identityRequests).toBe(identityRequests);
    expect(gmail.backend.accountRequests).toBe(accountRequests);
    expect(await gmail.deliver("a3")).toMatchObject([{id: "a3", subject: "Venue"}]);
    expect(await gmail.deliver("a2")).toEqual([]);
    expect(await gmail.deliver("a4")).toEqual([]);
  });

  it("describes a read-only binding", async () => {
    const gmail = harness();
    expect(await gmail.describe()).toMatchObject({
      url: "https://groups.google.com/a/example.com/g/team", title: `Google Group: ${GROUP}`, tsType: "GoogleGroupSession",
      hookTsType: "GmailGroupMessageHook",
      // A connection the Gmail class serves keeps the name its bindings were given.
      suggestedBindingName: serving === "GmailGatekeeperImpl" ? "GMAIL_GROUP" : "GOOGLE_GROUP",
    });
    expect(await gmail.autoApprovable()).toEqual([]);
  });

  it("asks to connect the group again when the account withdrew group access", async () => {
    const gmail = harness();
    gmail.backend.scopeInsufficient = "owner";
    await expect(gmail.session()).rejects.toThrow(
      "This account no longer lets this app see its groups. Connect the group again.");
  });

  it("refuses a group that now answers at another address", async () => {
    const gmail = harness();
    (await gmail.session())[Symbol.dispose]();
    gmail.backend.groupAddress = "renamed@example.com";
    await expect(gmail.session()).rejects.toThrow("The connected Google Group now answers at another address.");
  });

  it("stops a cursor opened before the group's addresses changed", async () => {
    const gmail = harness();
    using session = await gmail.session();
    using cursor = await session.listThreads() as never as Cursor<GmailGroupThreadEntry> & Disposable;

    // The group is renamed, and its old address may be another group's by now.
    gmail.backend.groupAddress = "renamed@example.com";
    await expect(Promise.resolve(cursor.next())).rejects.toThrow("The connected Google Group's addresses have changed.");

    gmail.backend.groupAddress = GROUP;
    gmail.backend.groupAliases = ["crew@example.com"];
    using again = await session.listThreads() as never as Cursor<GmailGroupThreadEntry> & Disposable;
    await expect(Promise.resolve(again.next())).rejects.toThrow("The connected Google Group's addresses have changed.");
  });

  it("starts no firing, and retries nothing, for a group that has been deleted", async () => {
    const gmail = harness();
    (await gmail.session())[Symbol.dispose]();
    gmail.backend.groupDeleted = true;

    // The delivery finds the group gone and takes the message as nobody's, rather than failing to be tried again.
    expect(await gmail.deliver("a1")).toEqual([]);
    const {identityRequests} = gmail.backend;
    expect(await gmail.screen("a1")).toBe(false);
    expect(gmail.backend.identityRequests).toBe(identityRequests);
    await expect(gmail.session()).rejects.toThrow("The connected Google Group no longer exists.");
  });
});

describe.each(CLASSES)("Google Group members, served by %s", serving => {
  const harness = (...args: Parameters<typeof makeHarness> extends [unknown, ...infer Rest] ? Rest : never) =>
    makeHarness(serving, ...args);
  it("reports the group on every read, and admits a direct member to it", async () => {
    const gmail = harness();
    gmail.backend.members.add(MEMBER);
    using session = await gmail.session();
    await drain(await session.listThreads() as never);
    const observations = await gmail.observations() as Array<{subresources?: string[]}>;
    expect(observations.length).toBeGreaterThan(0);
    for (const observation of observations) expect(observation.subresources).toEqual([GROUP_SUBRESOURCE]);

    const {identityRequests} = gmail.backend;
    expect(await gmail.admits()).toBe(true);
    // A member's own lookup alone: nothing is asked with the owner's token.
    expect(gmail.backend.identityRequests).toBe(identityRequests + 1);
  });

  it("refuses anyone who isn't a direct member", async () => {
    expect(await harness().admits()).toBe(false);
  });

  it("refuses a member the group hides its members from", async () => {
    const gmail = harness();
    gmail.backend.members.add(MEMBER);
    gmail.backend.membershipFailure = 403;
    expect(await gmail.admits()).toBe(false);
  });

  it("checks nothing but its own group: not the owner's mailbox, nor another product's resource", async () => {
    const gmail = harness();
    gmail.backend.members.add(MEMBER);
    await expect(gmail.admits(["gmail/user/owner-subject"])).rejects.toThrow(/Not a subresource this Google Group connection reports/);
    await expect(gmail.admits(["groups/user/owner-subject"])).rejects.toThrow(/Not a subresource this Google Group connection reports/);
    await expect(gmail.admits([GROUP_SUBRESOURCE, "chat/space/AAAA"])).rejects.toThrow();
    await expect(gmail.admits(["gmail/group/..%2F0abc123"])).rejects.toThrow();
    // Another group's, which a member of this one may well be in too.
    for (const other of ["gmail/group/0other", "groups/group/0other", "groups/members/0other"]) {
      await expect(gmail.admits([other])).rejects.toThrow(/Not a subresource this Google Group connection reports/);
    }
    // The membership only its events and files report, which this connection doesn't include.
    await expect(gmail.admits(["groups/member/0abc123"])).rejects.toThrow(/Not a subresource this Google Group connection reports/);
  });

  it("fails the check for an observer whose address Google hasn't verified", async () => {
    const gmail = harness();
    gmail.backend.members.add(MEMBER);
    gmail.backend.observerVerified = false;
    await expect(gmail.admits()).rejects.toThrow(/no verified email address/);
  });

  it("fails the check, saying what to grant, when a member's account hasn't allowed group access", async () => {
    const gmail = harness();
    gmail.backend.members.add(MEMBER);
    gmail.backend.scopeInsufficient = "observer";
    await expect(gmail.admits()).rejects.toThrow(/hasn't let this app see its groups/);
  });

  it("fails closed when Cloud Identity is down", async () => {
    const gmail = harness();
    gmail.backend.members.add(MEMBER);
    gmail.backend.membershipFailure = 503;
    await expect(gmail.admits()).rejects.toThrow(/Cloud Identity memberships.lookup failed/);
  });
});

async function drainMembers(cursor: Cursor<GoogleGroupMember>): Promise<GoogleGroupMember[]> {
  const members: GoogleGroupMember[] = [];
  try {
    for (let page = await cursor.next(); page !== null; page = await cursor.next()) members.push(...page);
  } finally {
    (cursor as Cursor<GoogleGroupMember> & Disposable)[Symbol.dispose]();
  }
  return members;
}

describe.each(CLASSES)("Google Group details and members, served by %s", serving => {
  const harness = (...args: Parameters<typeof makeHarness> extends [unknown, ...infer Rest] ? Rest : never) =>
    makeHarness(serving, ...args);

  it("reads the group's details and direct members, each reported as its own permission class", async () => {
    const group = harness();
    group.backend.members.add(OWNER).add(MEMBER);
    group.backend.ownerLookups = true;
    using session = await group.session();
    expect(await session.getInfo()).toMatchObject({id: GROUP_NAME, email: GROUP, name: "Team"});
    expect((await drainMembers(await session.listMembers())).map(member => member.email)).toEqual([OWNER, MEMBER]);
    expect(await session.findMember(MEMBER)).toMatchObject({email: MEMBER, role: "member"});
    expect(await session.findMember("stranger@example.com")).toBeNull();
    const observations = await group.observations() as Array<{title: string; subresources?: string[]}>;
    expect(observations.map(({title, subresources}) => [title, subresources])).toEqual([
      ["Read a Google Group", [DETAILS_SUBRESOURCE]],
      ["List Google Group members", [MEMBERS_SUBRESOURCE]],
      ["Look up a Google Group member", [MEMBERS_SUBRESOURCE]],
      ["Look up a Google Group member", [MEMBERS_SUBRESOURCE]],
    ]);
  });

  it("admits to the details whoever can see the group, and to the members only whoever can list them", async () => {
    const group = harness();
    group.backend.membersHiddenFrom = "observer";
    expect(await group.admits([DETAILS_SUBRESOURCE])).toBe(true);
    expect(await group.admits([MEMBERS_SUBRESOURCE])).toBe(false);
    expect(await group.admits([DETAILS_SUBRESOURCE, MEMBERS_SUBRESOURCE])).toBe(false);
  });

  it("refuses the details to someone the group is hidden from", async () => {
    const group = harness();
    group.backend.groupHiddenFrom = "observer";
    expect(await group.admits([DETAILS_SUBRESOURCE])).toBe(false);
  });

  // Neither says anything about the observer's access, so neither may read as a refusal.
  it("fails the check when the observer's account lacks the scope, or Cloud Identity is down", async () => {
    const unscoped = harness();
    unscoped.backend.scopeInsufficient = "observer";
    await expect(unscoped.admits([DETAILS_SUBRESOURCE])).rejects.toThrow(/hasn't let this app see its groups/);
    const down = harness();
    down.backend.membershipFailure = 503;
    await expect(down.admits([MEMBERS_SUBRESOURCE])).rejects.toThrow(/Cloud Identity memberships.list failed/);
  });
});

describe("A Google Group connection without its mail", () => {
  const harness = (binding: Pick<GmailGatekeeperImplProps, "groupOutsideSenders"> = {}) =>
    makeHarness("GoogleGroupGatekeeperImpl", binding, {mail: false});

  it("reads the group's details, and refuses every mail read without asking Gmail", async () => {
    const group = harness();
    using session = await group.session();
    expect(await session.getInfo()).toMatchObject({email: GROUP});
    for (const read of [() => session.listThreads(), () => session.getGroupAddress(), () => session.getMessage("a1")]) {
      await expect(Promise.resolve(read())).rejects.toThrow("leaves out the group's mail");
    }
    expect(group.backend.queries).toEqual([]);
  });

  it("describes itself with neither mail nor a hook", async () => {
    expect(await harness().describe()).toEqual({
      url: "https://groups.google.com/a/example.com/g/team?mail=off", title: `Google Group: ${GROUP}`,
      snippet: `The details and members of ${GROUP}, readable by the group's members`,
      suggestedBindingName: "GOOGLE_GROUP", tsType: "GoogleGroupSession",
    });
  });

  it("answers no hook stub", async () => {
    await expect(harness().screen("a1")).rejects.toThrow("leaves out the group's mail");
  });

  it("vouches for no mail read, which it never reports", async () => {
    const group = harness();
    group.backend.members.add(MEMBER);
    await expect(group.admits([GROUP_SUBRESOURCE])).rejects.toThrow(/Not a subresource this Google Group connection reports/);
    expect(await group.admits([DETAILS_SUBRESOURCE])).toBe(true);
  });

  it("refuses the group's events and files, which it doesn't include either", async () => {
    using session = await harness().session();
    await expect(Promise.resolve(session.listEvents({timeMin: new Date("2026-03-01"), timeMax: new Date("2026-03-31")})))
      .rejects.toThrow("leaves out the group's events");
    await expect(Promise.resolve(session.listFiles())).rejects.toThrow("leaves out the group's Drive files");
  });
});

/** What a read of the group's events or files reports, and a direct member's own account is checked against. */
const MEMBERSHIP_SUBRESOURCE = "groups/member/0abc123";
/** What a read of one of the group's events reports beside its membership. */
const eventSubresource = (uid: string) => `calendar/event/${encodeURIComponent(uid)}`;
/** What a read of one of the group's files reports beside its membership: its details, or its content. */
const fileSubresource = (id: string) => `drive/file/${id}`;
const contentSubresource = (id: string) => `drive/content/${id}`;

describe("A Google Group connection with the group's events and files", () => {
  const harness = () => makeHarness("GoogleGroupGatekeeperImpl", {}, {calendar: true, drive: true});
  const MARCH = {timeMin: new Date("2026-03-01T00:00:00Z"), timeMax: new Date("2026-03-31T00:00:00Z")};
  const at = (dateTime: string) => ({dateTime});
  const OWNED = {self: true, email: OWNER};

  it("lists only the events the owner organized with the group as a guest, as a member sees them", async () => {
    const group = harness();
    group.backend.events = [
      {
        id: "e1", iCalUID: "e1@google.com", summary: "Standup", start: at("2026-03-02T09:00:00Z"), end: at("2026-03-02T09:15:00Z"),
        attendees: [{email: "Team@Example.com"}, {email: OWNER, self: true, responseStatus: "accepted", comment: "on my way"}],
        description: "Notes", hangoutLink: "https://meet.google.com/abc", organizer: {...OWNED, displayName: "Owner"},
        reminders: {useDefault: false}, colorId: "5",
      },
      // The owner and someone else alone: not the group's, though the owner is in it.
      {id: "e2", iCalUID: "e2@google.com", summary: "1:1", start: at("2026-03-03T09:00:00Z"), end: at("2026-03-03T10:00:00Z"),
        attendees: [{email: OWNER}, {email: "boss@example.com"}], organizer: OWNED},
      // Its guests may not see each other, so neither may the group's members.
      {id: "e3", iCalUID: "e3@google.com", summary: "All hands", start: at("2026-03-04T09:00:00Z"), end: at("2026-03-04T10:00:00Z"),
        attendees: [{email: GROUP}, {email: "secret-guest@example.org"}], guestsCanSeeOtherGuests: false, organizer: OWNED},
      // Google cut its guest list short, so whether the group is on it can't be told.
      {id: "e4", iCalUID: "e4@google.com", summary: "Big", start: at("2026-03-05T09:00:00Z"), end: at("2026-03-05T10:00:00Z"),
        attendees: [{email: GROUP}], attendeesOmitted: true, organizer: OWNED},
      // A colleague's event inviting the group: the owner's copy of it can hold changes theirs alone.
      {id: "e5", iCalUID: "e5@google.com", summary: "Planning", start: at("2026-03-06T09:00:00Z"), end: at("2026-03-06T10:00:00Z"),
        attendees: [{email: GROUP}], organizer: {email: "lead@example.com"}},
      // Someone outside sent the owner an invitation naming the group, which the group never got.
      {id: "e6", iCalUID: "e6@evil.example", summary: "Urgent: read this", start: at("2026-03-07T09:00:00Z"),
        end: at("2026-03-07T10:00:00Z"), attendees: [{email: GROUP}], organizer: {email: "mallory@example.org"}},
    ];
    using session = await group.session();
    const events = await session.listEvents(MARCH);
    expect(events).toEqual([{
      id: "e1", title: "Standup", status: "confirmed",
      start: {kind: "dateTime", dateTime: new Date("2026-03-02T09:00:00Z")},
      end: {kind: "dateTime", dateTime: new Date("2026-03-02T09:15:00Z")},
      organizer: {email: OWNER, name: "Owner"},
      guests: [{email: GROUP}, {email: OWNER, responseStatus: "accepted"}],
      meetLink: "https://meet.google.com/abc",
    }, {
      id: "e3", title: "All hands", status: "confirmed",
      start: {kind: "dateTime", dateTime: new Date("2026-03-04T09:00:00Z")},
      end: {kind: "dateTime", dateTime: new Date("2026-03-04T10:00:00Z")},
      organizer: {email: OWNER},
    }]);
    expect((await session.listEvents({...MARCH, includeDescriptions: true}))[0]).toMatchObject({description: "Notes"});
    const observations = await group.observations() as Array<{subresources?: string[]}>;
    const reported = [MEMBERSHIP_SUBRESOURCE, eventSubresource("e1@google.com"), eventSubresource("e3@google.com")];
    expect(observations.map(observation => observation.subresources)).toEqual([reported, reported]);
  });

  it("refuses a window that isn't one, or is longer than a year", async () => {
    using session = await harness().session();
    await expect(Promise.resolve(session.listEvents({timeMin: MARCH.timeMax, timeMax: MARCH.timeMin})))
      .rejects.toThrow("timeMax must be after timeMin");
    await expect(Promise.resolve(session.listEvents({timeMin: new Date("2025-01-01"), timeMax: new Date("2026-06-01")})))
      .rejects.toThrow("at most a year at a time");
  });

  it("admits a direct member to the group's events, but each only when their own calendar holds it", async () => {
    const group = harness();
    group.backend.members.add(MEMBER);
    group.backend.observerEvents.add("e1@google.com");
    expect(await group.admits([MEMBERSHIP_SUBRESOURCE, eventSubresource("e1@google.com")])).toBe(true);
    // Someone who joined the group after the event passed, and was never invited to it.
    expect(await group.admits([MEMBERSHIP_SUBRESOURCE, eventSubresource("e3@google.com")])).toBe(false);
    expect(await harness().admits([MEMBERSHIP_SUBRESOURCE])).toBe(false);
  });

  it("admits a direct member to the group's files, but each only when their own Drive sees it", async () => {
    const group = harness();
    group.backend.members.add(MEMBER);
    group.backend.observerScopes = ["https://www.googleapis.com/auth/drive.readonly"];
    group.backend.observerFiles.set("f1", {canDownload: true});
    group.backend.observerFiles.set("f2", {canDownload: false});
    expect(await group.admits([MEMBERSHIP_SUBRESOURCE, fileSubresource("f1"), contentSubresource("f1")])).toBe(true);
    expect(await group.admits([MEMBERSHIP_SUBRESOURCE, fileSubresource("f2")])).toBe(true);
    // One they may see but not download, and one unshared from them, or kept from them by their organization.
    expect(await group.admits([MEMBERSHIP_SUBRESOURCE, contentSubresource("f2")])).toBe(false);
    expect(await group.admits([MEMBERSHIP_SUBRESOURCE, fileSubresource("f9")])).toBe(false);
  });

  it("refuses a member the files whose account holds no Drive grant", async () => {
    const group = harness();
    group.backend.members.add(MEMBER);
    group.backend.observerScopes = [];
    group.backend.observerFiles.set("f1", {canDownload: true});
    expect(await group.admits([MEMBERSHIP_SUBRESOURCE, fileSubresource("f1")])).toBe(false);
  });

  it("vouches for the events and files of only the parts it includes", async () => {
    const calendarOnly = makeHarness("GoogleGroupGatekeeperImpl", {}, {calendar: true});
    await expect(calendarOnly.admits([fileSubresource("f1")])).rejects.toThrow(/Not a subresource this Google Group connection reports/);
    const driveOnly = makeHarness("GoogleGroupGatekeeperImpl", {}, {drive: true});
    await expect(driveOnly.admits([eventSubresource("e1@google.com")])).rejects.toThrow(/Not a subresource this Google Group connection reports/);
    await expect(driveOnly.admits(["drive/folder/f1"])).rejects.toThrow(/Not a subresource this Google Group connection reports/);
  });

  it("lists the files shared with the group, and reads one only while it still is", async () => {
    const group = harness();
    group.backend.files = [
      {id: "f1", name: "plan.txt", mimeType: "text/plain", content: "the plan", group: "reader"},
      {id: "f2", name: "private.txt", mimeType: "text/plain", content: "mine alone"},
      {id: "f3", name: "budget.txt", mimeType: "text/plain", content: "numbers", group: "writer"},
    ];
    using session = await group.session();
    const listed: string[] = [];
    using cursor = await session.listFiles() as unknown as Cursor<{id: string}> & Disposable;
    for (let page = await cursor.next(); page !== null; page = await cursor.next()) listed.push(...page.map(file => file.id));
    expect(listed).toEqual(["f1", "f3"]);
    const read = async (id: string) => new TextDecoder().decode((await session.readFile(id)).content);
    expect(await read("f1")).toBe("the plan");
    expect(await session.getFile("f3")).toMatchObject({id: "f3", name: "budget.txt"});
    await expect(read("f2")).rejects.toThrow("This isn't a file shared with the group.");
    await expect(read("nonexistent")).rejects.toThrow("This isn't a file shared with the group.");
    group.backend.files[0].group = undefined;
    await expect(read("f1")).rejects.toThrow("This isn't a file shared with the group.");
    const observations = await group.observations() as Array<{description: string; subresources?: string[]}>;
    expect(observations.map(observation => observation.subresources)).toEqual([
      [MEMBERSHIP_SUBRESOURCE, fileSubresource("f1"), fileSubresource("f3")],
      [MEMBERSHIP_SUBRESOURCE, fileSubresource("f1"), contentSubresource("f1")],
      [MEMBERSHIP_SUBRESOURCE, fileSubresource("f3")],
    ]);
    // The action log outlives the connection, so it names no file.
    for (const {description} of observations) expect(description).not.toMatch(/plan|budget/);
  });

  it("says a rate limit is one, not that the file isn't the group's", async () => {
    const group = harness();
    group.backend.files = [{id: "f1", name: "plan.txt", mimeType: "text/plain", content: "the plan", group: "reader", rateLimited: true}];
    using session = await group.session();
    const read = Promise.resolve(session.getFile("f1"));
    await expect(read).rejects.toThrow(/Google Drive API request failed: 403/);
    await expect(read).rejects.not.toThrow("This isn't a file shared with the group.");
  });

  // An export carries the comments and suggested edits its exporter sees, which a viewer never does.
  it("exports a Doc only where the group sees all the owner does", async () => {
    const group = harness();
    const doc = (id: string, rest: Partial<DriveFake>): DriveFake =>
      ({id, name: `${id}.gdoc`, mimeType: "application/vnd.google-apps.document", content: `text of ${id}`, ...rest});
    group.backend.files = [
      doc("viewed", {group: "reader", ownerCanComment: true}),
      doc("hidden", {group: "reader", ownerCanComment: true, permissionsHidden: true}),
      doc("commented", {group: "commenter", ownerCanComment: true}),
      doc("edited", {group: "writer", ownerCanComment: true}),
      doc("viewedByBoth", {group: "reader"}),
    ];
    using session = await group.session();
    const exported = async (id: string) => new TextDecoder().decode((await session.exportFile(id, "txt")).content);
    for (const id of ["viewed", "hidden"]) {
      await expect(exported(id), id).rejects.toThrow("The group may only view this file");
    }
    for (const id of ["commented", "edited", "viewedByBoth"]) expect(await exported(id), id).toBe(`text of ${id}`);
  });

  // A file's owner can stop its readers downloading it, but its editors only with a stricter setting.
  it("reads a file's content only where a reader in the group could download it", async () => {
    const group = harness();
    group.backend.files = [
      {id: "f1", name: "locked.txt", mimeType: "text/plain", content: "locked", group: "reader", restrictedForReaders: true},
      {id: "f3", name: "editable.txt", mimeType: "text/plain", content: "editable", group: "writer", restrictedForReaders: true},
      {id: "f4", name: "sealed.txt", mimeType: "text/plain", content: "sealed", group: "writer", restrictedForWriters: true},
      {id: "f5", name: "nocopy.txt", mimeType: "text/plain", content: "nocopy", group: "reader", copyRequiresWriterPermission: true},
      {id: "f6", name: "editcopy.txt", mimeType: "text/plain", content: "editcopy", group: "writer", copyRequiresWriterPermission: true},
    ];
    using session = await group.session();
    const read = async (id: string) => new TextDecoder().decode((await session.readFile(id)).content);
    for (const id of ["f1", "f4", "f5"]) {
      await expect(read(id), id).rejects.toThrow("doesn't let the group's members download it");
    }
    expect(await read("f3")).toBe("editable");
    expect(await read("f6")).toBe("editcopy");
  });

  it("stops reading files once the group's addresses change, as Drive names the group by them", async () => {
    const group = harness();
    group.backend.files = [{id: "f1", name: "plan.txt", mimeType: "text/plain", content: "the plan", group: "reader"}];
    using session = await group.session();
    using cursor = await session.listFiles() as unknown as Cursor<{id: string}> & Disposable;
    group.backend.groupAddress = "renamed@example.com";
    await expect(Promise.resolve(cursor.next())).rejects.toThrow("The connected Google Group's addresses have changed.");
    await expect(Promise.resolve(session.getFile("f1"))).rejects.toThrow("The connected Google Group's addresses have changed.");
    await expect(Promise.resolve(session.readFile("f1"))).rejects.toThrow("The connected Google Group's addresses have changed.");
    expect(await group.observations()).toEqual([]);
  });

  it("describes the parts it includes", async () => {
    expect(await harness().describe()).toMatchObject({
      url: "https://groups.google.com/a/example.com/g/team?calendar=on&drive=on",
      snippet: `The details and members of ${GROUP}, the mail sent to it, the events it's invited to, ` +
        "the Drive files shared with it, readable by the group's members",
    });
  });
});
