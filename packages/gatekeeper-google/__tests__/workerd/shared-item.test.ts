// One shared email, inside the gatekeeper worker: the owner's mailbox, Cloud Identity and Google's
// userinfo are the fetch mock below, and each observer opens it through a real GoogleVerifier with
// their own token.

import {env} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";
import {afterEach, describe, expect, it, vi} from "vitest";
import type {ResourceDescription} from "@gadgets/workshop-shared/gatekeeper";
import type {SharedItemGatekeeperImplProps} from "../../src/shared-item";
import type {GmailSharedMessage} from "../../src/types";

type TestHooks = {
  serveAsSharedItem(facetName: string, props: SharedItemGatekeeperImplProps): Promise<void>;
  startSession(facetName: string, id: string, props: object, queueId: string): Promise<void>;
  openGmailSession(facetName: string, id: string, props: object, queueId: string):
    Promise<GmailSharedMessage & Disposable>;
  gmailVerifyObserverAccess(
      facetName: string, id: string, props: object,
      observers: Array<{id: string; userObjectId: string}>, subresources: string[],
  ): Promise<{allowedObserverIds: string[]}>;
  describe(facetName: string, id: string, props: object): Promise<ResourceDescription>;
  readQueue(queueId: string): Promise<{observations: Array<{title: string; subresources?: string[]}>}>;
};

const testEnv = env as unknown as {
  SharedItemGatekeeperImpl: DurableObjectNamespace;
  UserAccount: DurableObjectNamespace;
  TestHooks: DurableObjectNamespace;
};

const OWNER = "owner@example.com";
const TEAM = "team@example.com";
const OTHER = "other@example.com";
const BOUNCE = "team+bncabc123@example.com";
const SIGNATURE = "J1MSAw4BYwbhRuTjoELVtm2BX1xZDrrrPB2pXf";

/** Each observer: the address Google verified for their account, if any. */
const PEOPLE: Record<string, {sub: string; email: string; verified?: false}> = {
  owner: {sub: "owner-subject", email: OWNER},
  member: {sub: "member-subject", email: "member@example.com"},
  otherMember: {sub: "other-member-subject", email: "other-member@example.com"},
  carol: {sub: "carol-subject", email: "carol@example.org"},
  unverified: {sub: "unverified-subject", email: "carol@example.org", verified: false},
  // Carol again, through a token Google has stopped taking before it expires.
  rotated: {sub: "carol-subject", email: "carol@example.org"},
  outsider: {sub: "outsider-subject", email: "eve@example.org"},
};

/** Direct members of each group. */
const MEMBERS: Record<string, string[]> = {
  "groups/0team": ["member@example.com"],
  "groups/0other": ["other-member@example.com"],
};
const GROUPS: Record<string, string> = {[TEAM]: "groups/0team", [OTHER]: "groups/0other"};

type Message = {id: string; headers: Array<[string, string]>; labelIds?: string[]};

const MAILBOX: Message[] = [
  // Google Groups delivered it through team@, though it names other@ and carol@ too. Its sender
  // isn't authenticated, so who it names can't be trusted.
  {id: "d1", headers: [
    ["Return-Path", `<${BOUNCE}>`],
    ["Authentication-Results",
      `mx.google.com; dkim=pass header.i=@example.com header.b=J1MSAw4B; spf=pass smtp.mailfrom=${BOUNCE}`],
    ["DKIM-Signature", `v=1; d=example.com; s=s1; h=list-id:from:to:subject; b=${SIGNATURE}`],
    ["From", "Ada <ada@example.net>"], ["To", TEAM], ["Cc", `${OTHER}, carol@example.org`],
    ["Subject", "Launch notes"], ["List-ID", "<team.example.com>"],
  ]},
  // Straight to carol@, authenticated as its sender's, naming team@ only in Cc from outside its domain.
  {id: "a1", headers: [
    ["Authentication-Results", "mx.google.com; dmarc=pass (p=REJECT) header.from=example.org"],
    ["From", "Bea <bea@example.org>"], ["To", "Carol <carol@example.org>"], ["Cc", TEAM],
    ["Subject", "Venue"],
  ]},
  // Claims to be to team@, but fails authentication and never came through the group.
  {id: "f1", headers: [
    ["Authentication-Results", "mx.google.com; dmarc=fail header.from=example.org"],
    ["From", "Mallory <mallory@example.org>"], ["To", TEAM], ["Subject", "Forged"],
  ]},
  // The owner's own mail to the group, with a Bcc nobody else is shown.
  {id: "c1", labelIds: ["SENT"], headers: [
    ["From", OWNER], ["To", TEAM], ["Bcc", "hidden@example.org"], ["Subject", "Kickoff"],
  ]},
  // The owner's own mail to team@ and carol@, Bcc'ing other@, which its other readers never saw.
  {id: "b1", labelIds: ["SENT"], headers: [
    ["From", OWNER], ["To", `${TEAM}, carol@example.org`], ["Bcc", OTHER], ["Subject", "Budget"],
  ]},
  // The owner's own mail to an address Cloud Identity can't take, which is RFC 5322's all the same.
  {id: "ac1", labelIds: ["SENT"], headers: [
    ["From", OWNER], ["To", `"Sales & Ops" <sales&ops@example.com>, carol@example.org`], ["Cc", TEAM],
    ["Subject", "Pricing"],
  ]},
  // The owner's own mail to a hundred people, then the group, then carol@: past what is looked up.
  {id: "ad1", labelIds: ["SENT"], headers: [
    ["From", OWNER], ["To", Array.from({length: 100}, (_, index) => `p${index}@example.net`).join(", ")],
    ["Cc", `${TEAM}, carol@example.org`], ["Subject", "All of you"],
  ]},
];

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {status, headers: {"Content-Type": "application/json"}});

/** Tokens Google refuses, though unexpired: each refresh mints `<who>-fresh-token` instead. */
const REVOKED = new Set(["rotated-token"]);

function fakeGoogle() {
  const google = {refreshes: 0};
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (url.href === "https://oauth2.googleapis.com/token") {
      google.refreshes++;
      const refresh = new URLSearchParams(init.body as URLSearchParams).get("refresh_token") ?? "";
      return json({access_token: `${refresh.replace(/-refresh$/, "")}-fresh-token`, expires_in: 3600});
    }
    const token = (new Headers(init.headers).get("Authorization") ?? "").replace(/^Bearer /, "");
    const who = token.replace(/-token$/, "").replace(/-fresh$/, "");
    if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") {
      const person = REVOKED.has(token) ? undefined : PEOPLE[who];
      return person ? json({sub: person.sub, email: person.email, email_verified: person.verified !== false})
        : json({error: "invalid_token"}, 401);
    }
    if (url.hostname === "cloudidentity.googleapis.com") {
      const path = url.pathname.slice("/v1/".length);
      if (path === "groups:lookup") {
        const name = GROUPS[url.searchParams.get("groupKey.id") ?? ""];
        return name ? json({name}) : json({error: {code: 404}}, 404);
      }
      const address = Object.entries(GROUPS).find(([, name]) => name === path)?.[0];
      if (address) {
        return json({
          name: path, groupKey: {id: address}, displayName: address,
          labels: {"cloudidentity.googleapis.com/groups.discussion_forum": ""}, createTime: "2020-01-01T00:00:00Z",
        });
      }
      const lookup = /^(groups\/\w+)\/memberships:lookup$/.exec(path);
      if (lookup) {
        if (who === "owner") throw new Error("A membership was looked up with the owner's token.");
        const member = url.searchParams.get("memberKey.id")!;
        return (MEMBERS[lookup[1]] ?? []).includes(member)
          ? json({name: `${lookup[1]}/memberships/m1`}) : json({error: {code: 404}}, 404);
      }
    }
    if (url.hostname === "gmail.googleapis.com") {
      if (who !== "owner") throw new Error("The mailbox was read with someone else's token.");
      const match = /^\/gmail\/v1\/users\/me\/messages\/(\w+)$/.exec(url.pathname);
      const message = match && MAILBOX.find(candidate => candidate.id === match[1]);
      if (!message) return json({error: {code: 404}}, 404);
      return json({
        id: message.id, threadId: `t${message.id}`, labelIds: message.labelIds ?? ["INBOX", "UNREAD", "IMPORTANT"],
        internalDate: String(Date.parse("2026-03-01T12:00:00Z")), snippet: `Opening words of ${message.id}`,
        payload: {
          mimeType: "text/plain", headers: message.headers.map(([name, value]) => ({name, value})),
          ...(url.searchParams.get("format") === "full"
            ? {body: {size: 5, data: btoa(`Body of ${message.id}`).replaceAll("+", "-").replaceAll("/", "_")}} : {}),
        },
      });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  return google;
}

/** A shared-email connection to `messageId`, owned by `owner`, opened as the Workshop does. */
function sharedEmail(messageId: string) {
  const google = fakeGoogle();
  const name = `item-${crypto.randomUUID()}`;
  const hook = testEnv.TestHooks.get(testEnv.TestHooks.idFromName(name)) as unknown as TestHooks;
  const id = testEnv.SharedItemGatekeeperImpl.idFromName(name).toString();
  const facetName = `item-${name}`;
  const account = (who: string) => testEnv.UserAccount.idFromName(`${name}-${who}`);
  const props: SharedItemGatekeeperImplProps = {userObjectId: account("owner").toString(), messageId};
  const queueId = `queue-${crypto.randomUUID()}`;
  const seed = (who: string) =>
    runInDurableObject(testEnv.UserAccount.get(account(who)), (_instance: unknown, state: DurableObjectState) => {
      state.storage.kv.put("refreshToken", `${who}-refresh`);
      state.storage.kv.put("accessToken", {token: `${who}-token`, expires: new Date(Date.now() + 3_600_000)});
    });
  const ready = Promise.all(Object.keys(PEOPLE).map(seed))
    .then(() => hook.serveAsSharedItem(facetName, props))
    .then(() => hook.startSession(facetName, id, props, queueId));
  return {
    google,
    session: () => ready.then(() => hook.openGmailSession(facetName, id, props, queueId)),
    observations: () => ready.then(() => hook.readQueue(queueId)).then(read => read.observations),
    describe: () => ready.then(() => hook.describe(facetName, id, props)),
    /** Whether `who`'s own account may read what the email's reads report. */
    admits: (who: string, subresources = [`item/gmailMessage/${messageId}`]) => ready
      .then(() => hook.gmailVerifyObserverAccess(
        facetName, id, props, [{id: who, userObjectId: account(who).toString()}], subresources))
      .then(({allowedObserverIds}) => allowedObserverIds.includes(who)),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a shared email", () => {
  it("opens to the members of the group that delivered it, and nobody else", async () => {
    const email = sharedEmail("d1");
    expect(await email.admits("member")).toBe(true);
    expect(await email.admits("outsider")).toBe(false);
    // It names other@ and carol@ as well, but a sender nobody authenticated could name anyone.
    expect(await email.admits("carol")).toBe(false);
    expect(await email.describe()).toMatchObject({
      url: "https://mail.google.com/mail/#all/d1", title: "Shared email",
      snippet: "One email, readable by the members of a Google Group", tsType: "GmailSharedMessage",
    });
  });

  it("opens to the people an authenticated email was sent to, by their verified address", async () => {
    const email = sharedEmail("a1");
    expect(await email.admits("carol")).toBe(true);
    expect(await email.admits("unverified")).toBe(false);
    // A token Google stopped taking is replaced, and the recipient asked again.
    expect(await email.admits("rotated")).toBe(true);
    expect(email.google.refreshes).toBe(1);
    // It names team@ from outside team@'s domain, which doesn't make it the group's.
    expect(await email.admits("member")).toBe(false);
  });

  it("keeps forged mail to a group private to the owner", async () => {
    const email = sharedEmail("f1");
    expect(await email.admits("member")).toBe(false);
    expect(await email.admits("outsider")).toBe(false);
    expect(await email.admits("owner")).toBe(true);
    expect(await email.describe()).toMatchObject({snippet: "One email, readable by you alone"});
  });

  it("opens the owner's own mail to a group to its members", async () => {
    expect(await sharedEmail("c1").admits("member")).toBe(true);
  });

  it("opens to a group the owner Bcc'd, without naming any group", async () => {
    const email = sharedEmail("b1");
    expect(await email.admits("member")).toBe(true);
    expect(await email.admits("otherMember")).toBe(true);
    expect(await email.admits("carol")).toBe(true);
    expect(await email.admits("outsider")).toBe(false);
    const {snippet} = await email.describe();
    expect(snippet).toBe("One email, readable by the members of 2 Google Groups and the person it was sent to");
  });

  it("leaves out an address Cloud Identity can't take, and opens to everyone else it was for", async () => {
    const email = sharedEmail("ac1");
    expect(await email.admits("member")).toBe(true);
    expect(await email.admits("carol")).toBe(true);
    expect(await email.admits("outsider")).toBe(false);
    expect((await email.describe()).snippet)
      .toBe("One email, readable by the members of a Google Group and the person it was sent to");
  });

  it("counts no address past the hundredth as a group or a person", async () => {
    const email = sharedEmail("ad1");
    expect(await email.admits("member")).toBe(false);
    expect(await email.admits("carol")).toBe(false);
    expect((await email.describe()).snippet).toBe("One email, readable by the 100 people it was sent to");
  });

  it("checks nothing but its own email", async () => {
    const email = sharedEmail("d1");
    await expect(email.admits("member", ["gmail/group/0team"])).rejects.toThrow("Not a subresource this shared email reports.");
    await expect(email.admits("member", ["item/gmailMessage/a1"])).rejects.toThrow("Not a subresource this shared email reports.");
  });

  it("shows only the email: no thread, labels, Bcc or anything else of the owner's", async () => {
    const email = sharedEmail("c1");
    using session = await email.session();
    expect(await session.getMetadata()).toEqual({
      id: "c1", from: {address: OWNER}, to: [{address: TEAM}], cc: [], subject: "Kickoff",
      snippet: "Opening words of c1", timestamp: new Date("2026-03-01T12:00:00Z"),
    });
    expect((await session.getContent()).text).toContain("Body of c1");
    const observations = await email.observations();
    expect(observations).toHaveLength(2);
    for (const observation of observations) expect(observation.subresources).toEqual(["item/gmailMessage/c1"]);
  });

  it("refuses an email that isn't in the mailbox", async () => {
    await expect(sharedEmail("e1").session()).rejects.toThrow("The shared email is no longer in the mailbox.");
  });
});
