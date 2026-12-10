// The whole-account Google Groups connection and the group capability both Groups connections hand
// out, inside the gatekeeper worker: Cloud Identity and Google's userinfo are the fake below, which
// answers each request as the account its token names, with Google's visibility rules.

import {env} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";
import type {RpcStub} from "cloudflare:workers";
import type {ApprovalQueue, ObservationDescription, ResourceDescription} from "@gadgets/workshop-shared/gatekeeper";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {CloudIdentityApi} from "../../src/cloud-identity-api";
import {GoogleGroupImpl} from "../../src/groups-directory";
import {GoogleGroupsSessionImpl, type GoogleGroupGatekeeperImplProps} from "../../src/groups";
import type {
  Cursor, GoogleGroupEntry, GoogleGroupMember, GoogleGroupMembershipEntry, GoogleGroupsSession,
} from "../../src/groups-types";
import {SharedApprovalQueue} from "../../src/shared-approval-queue";

const FORUM = "cloudidentity.googleapis.com/groups.discussion_forum";

/**
 * The approval queue as the sessions call it: it records what it authorizes, refuses an observation
 * when told to, and notes when the last capability holding it lets it go.
 */
class FakeQueue {
  readonly observations: ObservationDescription[] = [];
  /** Titles of observations to refuse, each once. */
  readonly refusing = new Set<string>();
  disposed = false;

  async authorizeObservation(description: ObservationDescription): Promise<void> {
    if (this.refusing.delete(description.title)) throw new Error("Refused by the test.");
    this.observations.push(description);
  }

  async submitAction(): Promise<void> {
    throw new Error("Google Groups is read-only and must queue nothing");
  }

  [Symbol.dispose](): void {
    this.disposed = true;
  }
}

const tokenFor = (account: string) => `token-${account}`;

type FakeMember = {email: string; type: string; roles: string[]};

type FakeGroup = {
  id: string;
  email: string;
  displayName?: string;
  parent?: string;
  members: FakeMember[];
  /** Accounts Google refuses the group to outright, as it does someone who can't see it. */
  hiddenFrom?: string[];
  /** Accounts Google tells the group doesn't exist. */
  notFoundFor?: string[];
  /** Accounts that can see the group but not its members. */
  membersHiddenFrom?: string[];
};

const member = (email: string, ...roles: string[]): FakeMember =>
  ({email, type: "USER", roles: ["MEMBER", ...roles]});

function json(body: unknown, status = 200): Response {
  return Response.json(status === 200 ? body : {error: {code: status}}, {status});
}

class FakeGoogle {
  groups: FakeGroup[] = [];
  /** Each request, with the account it was made as. */
  requests: {path: string; account: string; params: URLSearchParams}[] = [];
  /** Accounts whose requests reach a project that hasn't enabled the Cloud Identity API. */
  disabled = new Set<string>();
  /** The Google account each test account's token stands for, when not its own. */
  subs = new Map<string, string>();
  searchPageSize = Infinity;
  /** Accounts whose tokens Google has stopped taking, though they haven't expired. */
  revoked = new Set<string>();

  install(): this {
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const token = new Headers(init?.headers).get("Authorization")?.replace(/^Bearer /, "") ?? "";
      const account = token.startsWith("token-") ? token.slice("token-".length) : "unknown";
      this.requests.push({path: url.pathname, account, params: url.searchParams});
      return this.#answer(url, account);
    }));
    return this;
  }

  paths(account = "owner"): string[] {
    return this.requests.filter(request => request.account === account).map(request => request.path);
  }

  #answer(url: URL, account: string): Response {
    if (this.revoked.has(account)) return Response.json({error: {code: 401}}, {status: 401});
    if (url.hostname === "www.googleapis.com" && url.pathname === "/oauth2/v3/userinfo") {
      return json({
        sub: this.subs.get(account) ?? `sub-${account}`,
        email: account === "owner" ? "me@example.com" : `${account}@example.com`, email_verified: true,
      });
    }
    if (this.disabled.has(account)) {
      return Response.json({
        error: {code: 403, status: "PERMISSION_DENIED", details: [{reason: "SERVICE_DISABLED"}]},
      }, {status: 403});
    }
    const path = url.pathname;
    const params = url.searchParams;
    if (path === "/v1/groups:lookup") {
      const group = this.groups.find(candidate => candidate.email === params.get("groupKey.id"));
      if (!group) return json(null, 404);
      const refusal = this.#refusal(group, account);
      return refusal ? json(null, refusal) : json({name: `groups/${group.id}`});
    }
    if (path === "/v1/groups:search") return this.#search(params, account);
    if (path === "/v1/groups/-/memberships:searchDirectGroups") {
      const email = /member_key_id == "([^"]+)"/.exec(params.get("query") ?? "")?.[1];
      return json({
        memberships: this.groups
          .filter(group => !this.#refusal(group, account) && !group.membersHiddenFrom?.includes(account) &&
            group.members.some(entry => entry.email === email))
          .map(group => ({
            group: `groups/${group.id}`, groupKey: {id: group.email}, displayName: group.displayName,
            labels: {[FORUM]: ""},
            roles: group.members.find(entry => entry.email === email)!.roles.map(name => ({name})),
          })),
      });
    }
    const match = /^\/v1\/groups\/([^/:]+)(\/memberships(?::lookup|\/m(\d+))?)?$/.exec(path);
    const group = match && this.groups.find(candidate => candidate.id === match[1]);
    if (!match || !group) return json(null, 404);
    const refusal = this.#refusal(group, account);
    if (refusal) return json(null, refusal);
    if (match[2] === undefined) {
      return json({
        name: `groups/${group.id}`, groupKey: {id: group.email}, displayName: group.displayName,
        parent: group.parent, labels: {[FORUM]: ""},
      });
    }
    if (group.membersHiddenFrom?.includes(account)) return json(null, 403);
    if (match[2] === "/memberships:lookup") {
      const index = group.members.findIndex(entry => entry.email === params.get("memberKey.id"));
      return index < 0 ? json(null, 404) : json({name: `groups/${group.id}/memberships/m${index}`});
    }
    if (match[3] !== undefined) return json(membership(group.members[Number(match[3])]));
    const start = Number(params.get("pageToken") ?? 0);
    const end = start + Number(params.get("pageSize"));
    return json({
      memberships: group.members.slice(start, end).map(membership),
      ...(end < group.members.length ? {nextPageToken: String(end)} : {}),
    });
  }

  #search(params: URLSearchParams, account: string): Response {
    const query = params.get("query") ?? "";
    const parent = /parent == '([^']+)'/.exec(query)?.[1];
    const [, field, text] = /(display_name|group_key)\.contains\('((?:[^'\\]|\\.)*)'\)/.exec(query) ?? [];
    const found = this.groups.filter(group => group.parent === parent && !this.#refusal(group, account) &&
      (field === "display_name" ? group.displayName ?? "" : group.email).includes(text));
    // Page tokens with a colon in them, so a cursor that splits its own tokens carelessly breaks.
    const start = Number(params.get("pageToken")?.slice("page:".length) ?? 0);
    const end = start + this.searchPageSize;
    return json({
      groups: found.slice(start, end).map(group => ({
        name: `groups/${group.id}`, groupKey: {id: group.email}, displayName: group.displayName,
      })),
      ...(end < found.length ? {nextPageToken: `page:${end}`} : {}),
    });
  }

  #refusal(group: FakeGroup, account: string): number | undefined {
    if (group.hiddenFrom?.includes(account)) return 403;
    if (group.notFoundFor?.includes(account)) return 404;
    return undefined;
  }
}

function membership(entry: FakeMember) {
  return {preferredMemberKey: {id: entry.email}, type: entry.type, roles: entry.roles.map(name => ({name}))};
}

/** Drains a cursor, returning everything it yielded. */
async function drain<T>(cursor: {next(): Promise<T[] | null>}): Promise<T[]> {
  const all: T[] = [];
  for (let page = await cursor.next(); page !== null; page = await cursor.next()) all.push(...page);
  return all;
}

const dispose = (value: unknown) => (value as Disposable)[Symbol.dispose]();

const TEAM: FakeGroup = {
  id: "g1", email: "team@example.com", displayName: "Team", parent: "customers/C01",
  members: [member("me@example.com", "OWNER"), member("ada@example.com", "MANAGER"), member("bob@example.com")],
};
const ACCOUNT = "groups/user/sub-owner";

let google: FakeGoogle;
let queue: FakeQueue;

const read = () => ({
  api: new CloudIdentityApi(async () => tokenFor("owner")),
  queue: new SharedApprovalQueue(queue as unknown as RpcStub<ApprovalQueue>),
});

function accountSession(customer: () => Promise<string> = async () => "customers/C01") {
  return new GoogleGroupsSessionImpl({...read(), selfEmail: async () => "me@example.com", customer}, ACCOUNT);
}

beforeEach(() => {
  google = new FakeGoogle().install();
  google.groups = [structuredClone(TEAM)];
  queue = new FakeQueue();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("a Google Group capability", () => {
  const team = () => new GoogleGroupImpl(read(), {id: "groups/g1", email: "team@example.com"});

  it("reads the group's details, reporting the group", async () => {
    const info = await team().getInfo();
    expect(info).toMatchObject({id: "groups/g1", email: "team@example.com", name: "Team"});
    expect(queue.observations).toEqual([{
      title: "Read a Google Group",
      description: 'Read the name, addresses, description and type of "Team" (`team@example.com`).',
      subresources: ["groups/group/g1"],
    }]);
  });

  it("lists direct members a page at a time, reporting the member list on each page", async () => {
    google.groups[0].members = Array.from({length: 201}, (_, i) => member(`user${i}@example.com`));
    const cursor = await team().listMembers();
    const first = await cursor.next();
    expect(first).toHaveLength(200);
    expect(first![0]).toEqual({email: "user0@example.com", kind: "user", role: "member"});
    expect(await cursor.next()).toEqual([{email: "user200@example.com", kind: "user", role: "member"}]);
    expect(await cursor.next()).toBeNull();
    expect(queue.observations.map(({description, subresources}) => [description, subresources])).toEqual([
      ["Read the addresses and roles of 200 direct member(s) of `team@example.com` (`groups/g1`).", ["groups/members/g1"]],
      ["Read the addresses and roles of 1 direct member(s) of `team@example.com` (`groups/g1`).", ["groups/members/g1"]],
    ]);
  });

  it("reports the member list for an empty group too", async () => {
    google.groups[0].members = [];
    expect(await drain(await team().listMembers())).toEqual([]);
    expect(queue.observations.map(observation => observation.subresources)).toEqual([["groups/members/g1"]]);
  });

  it("refuses to list members the account can't see, reporting nothing", async () => {
    google.groups[0].membersHiddenFrom = ["owner"];
    const cursor = await team().listMembers();
    await expect(cursor.next())
      .rejects.toThrow("This account cannot see the members of the Google Group team@example.com.");
    expect(queue.observations).toEqual([]);
  });

  it("finds a direct member, and that someone else isn't one, reporting the member list", async () => {
    const group = team();
    expect(await group.findMember("Ada@Example.com")).toEqual({email: "ada@example.com", kind: "user", role: "manager"});
    expect(await group.findMember("zed@example.com")).toBeNull();
    expect(queue.observations.map(({description, subresources}) => [description, subresources])).toEqual([
      // Never whom it was for, nor what it found: the log outlives the connection.
      ["Looked up whether someone is a direct member of `team@example.com` (`groups/g1`).", ["groups/members/g1"]],
      ["Looked up whether someone is a direct member of `team@example.com` (`groups/g1`).", ["groups/members/g1"]],
    ]);
  });

  // The lookup answers "not found" for a group that has gone as for someone not in it.
  it("doesn't report someone as no member of a group that has gone", async () => {
    const group = team();
    google.groups = [];
    await expect(group.findMember("zed@example.com"))
      .rejects.toThrow("This account cannot see the members of the Google Group team@example.com.");
    expect(queue.observations).toEqual([]);
  });

  it("refuses an address that isn't one, before asking Google", async () => {
    await expect(team().findMember("not an address")).rejects.toThrow("Expected an email address");
    expect(google.requests).toEqual([]);
  });

  it.each([
    ["details", "Read a Google Group", (group: GoogleGroupImpl) => group.getInfo()],
    ["a member lookup", "Look up a Google Group member", (group: GoogleGroupImpl) => group.findMember("ada@example.com")],
  ] as const)("withholds %s when its observation is refused", async (_name, title, readGroup) => {
    queue.refusing.add(title);
    await expect(readGroup(team())).rejects.toThrow("Refused by the test.");
  });

  it("says when the deployment hasn't enabled the Cloud Identity API", async () => {
    google.disabled.add("owner");
    await expect(team().getInfo()).rejects.toThrow(
      "The Cloud Identity API, which Google Groups needs, is not enabled in this deployment's Google Cloud project.");
  });
});

describe("a Google Groups account session", () => {
  it("opens the same group by address, ID, or a link into it, reporting the account", async () => {
    const session = accountSession();
    for (const reference of ["Team@Example.com", "groups/g1", "https://groups.google.com/a/example.com/g/team/c/abc123"]) {
      const entry: GoogleGroupEntry = await session.getGroup(reference);
      expect(entry.info.id).toBe("groups/g1");
    }
    const opens = queue.observations.filter(observation => observation.title === "Open a Google Group");
    expect(opens.map(observation => observation.subresources)).toEqual([[ACCOUNT], [ACCOUNT], [ACCOUNT]]);
  });

  it("explains a group it can't open, reporting nothing", async () => {
    google.groups.push({id: "g2", email: "secret@example.com", members: [], hiddenFrom: ["owner"]});
    const session = accountSession();
    await expect(session.getGroup("secret@example.com"))
      .rejects.toThrow("No Google Group secret@example.com exists that this account can see.");
    await expect(session.getGroup("nobody@example.com"))
      .rejects.toThrow("No Google Group nobody@example.com exists that this account can see.");
    expect(queue.observations).toEqual([]);
  });

  it("refuses a reference that names no group", async () => {
    await expect(accountSession().getGroup("https://groups.google.com/g/team"))
      .rejects.toThrow("or a link into it of the form https://groups.google.com/a/<domain>/g/<name>.");
  });

  it("lists the connected account's own groups by default, as capabilities that read them", async () => {
    const entries = await drain<GoogleGroupMembershipEntry>(await accountSession().listGroupsOf());
    expect(entries.map(entry => [entry.info.email, entry.role])).toEqual([["team@example.com", "owner"]]);
    expect(google.requests.at(-1)!.params.get("query")).toBe('member_key_id == "me@example.com"');
    expect(await entries[0].group.findMember("bob@example.com")).toMatchObject({role: "member"});
    expect(queue.observations[0]).toEqual({
      title: "List the Google Groups someone belongs to",
      description: "Read 1 group(s) someone directly belongs to, with their role in each.",
      subresources: [ACCOUNT],
    });
  });

  // Google leaves out groups whose members the caller can't see, and the session adds none back.
  it("lists someone else's groups only where the account can see the members", async () => {
    google.groups.push({
      id: "g2", email: "private@example.com", members: [member("ada@example.com")], membersHiddenFrom: ["owner"],
    });
    const entries = await drain<GoogleGroupMembershipEntry>(await accountSession().listGroupsOf("ada@example.com"));
    expect(entries.map(entry => [entry.info.email, entry.role])).toEqual([["team@example.com", "manager"]]);
  });

  it("searches names first, then addresses, returning each group once", async () => {
    google.groups = [
      {id: "g1", email: "eng-team@example.com", displayName: "Eng team", parent: "customers/C01", members: []},
      {id: "g2", email: "all@example.com", displayName: "Engineering", parent: "customers/C01", members: []},
      {id: "g3", email: "eng-platform@example.com", displayName: "Platform", parent: "customers/C01", members: []},
      {id: "g4", email: "eng@other.com", displayName: "Eng elsewhere", parent: "customers/C99", members: []},
    ];
    const entries = await drain<GoogleGroupEntry>(await accountSession().searchGroups(" Eng "));
    expect(entries.map(entry => entry.info.email))
      .toEqual(["eng-team@example.com", "all@example.com", "eng-platform@example.com"]);
    expect(queue.observations.map(observation => [observation.title, observation.subresources])).toEqual([
      ["Search Google Groups", [ACCOUNT]], ["Search Google Groups", [ACCOUNT]],
    ]);
    expect(google.requests.map(request => request.params.get("query"))).toEqual([
      `parent == 'customers/C01' && '${FORUM}' in labels && display_name.contains('Eng')`,
      `parent == 'customers/C01' && '${FORUM}' in labels && group_key.contains('eng')`,
    ]);
  });

  // The cursor's own page token wraps Google's, which must reach Google exactly as Google gave it.
  it("pages each search with Google's own page tokens", async () => {
    google.searchPageSize = 2;
    google.groups = [
      {id: "g1", email: "one@example.com", displayName: "Eng one", parent: "customers/C01", members: []},
      {id: "g2", email: "two@example.com", displayName: "Eng two", parent: "customers/C01", members: []},
      {id: "g3", email: "three@example.com", displayName: "Eng three", parent: "customers/C01", members: []},
      {id: "g4", email: "eng-platform@example.com", displayName: "Platform", parent: "customers/C01", members: []},
    ];
    const entries = await drain<GoogleGroupEntry>(await accountSession().searchGroups("Eng"));
    expect(entries.map(entry => entry.info.email))
      .toEqual(["one@example.com", "two@example.com", "three@example.com", "eng-platform@example.com"]);
    expect(google.requests.map(request => [
      /(display_name|group_key)/.exec(request.params.get("query")!)![1], request.params.get("pageToken"),
    ])).toEqual([["display_name", null], ["display_name", "page:2"], ["group_key", null]]);
  });

  // A refused page is offered again: the groups on it were never disclosed, so they must not be
  // skipped as already returned.
  it("offers a refused search page again, groups and all", async () => {
    const cursor = await accountSession().searchGroups("Team");
    queue.refusing.add("Search Google Groups");
    await expect(cursor.next()).rejects.toThrow("Refused by the test.");
    expect((await cursor.next())!.map(entry => entry.info.email)).toEqual(["team@example.com"]);
  });

  it("refuses a search before reaching Google when the organization is unknown", async () => {
    const session = accountSession(async () => { throw new Error("no organization"); });
    await expect(session.searchGroups("eng")).rejects.toThrow("no organization");
    expect(google.requests).toEqual([]);
  });

  // Capabilities outlive the session that made them, so the queue goes only with the last of them,
  // and those on a refused page are let go at once.
  it("lets the approval queue go only once every capability holding it has gone", async () => {
    const session = accountSession();
    const refused = await session.listGroupsOf();
    queue.refusing.add("List the Google Groups someone belongs to");
    await expect(refused.next()).rejects.toThrow("Refused by the test.");
    dispose(refused);
    const listed = await session.listGroupsOf();
    const [entry] = (await listed.next())!;
    dispose(listed);
    dispose(session);
    expect(queue.disposed).toBe(false);
    dispose(entry.group);
    expect(queue.disposed).toBe(true);
  });
});

type TestHooks = {
  serveAsGoogleGroup(facetName: string, props: GoogleGroupGatekeeperImplProps): Promise<void>;
  startSession(facetName: string, id: string, props: object, queueId: string): Promise<void>;
  openGmailSession(facetName: string, id: string, props: object, queueId: string):
    Promise<GoogleGroupsSession & Disposable>;
  gmailVerifyObserverAccess(
      facetName: string, id: string, props: object,
      observers: Array<{id: string; userObjectId: string}>, subresources: string[],
  ): Promise<{allowedObserverIds: string[]}>;
  describe(facetName: string, id: string, props: object): Promise<ResourceDescription>;
  readQueue(queueId: string): Promise<{observations: ObservationDescription[]}>;
};

const testEnv = env as unknown as {
  GoogleGroupGatekeeperImpl: DurableObjectNamespace;
  UserAccount: DurableObjectNamespace;
  TestHooks: DurableObjectNamespace;
};

/** A whole-account Google Groups connection, its owner's account `owner`, opened as the Workshop does. */
function accountConnection() {
  const name = `groups-${crypto.randomUUID()}`;
  const hook = testEnv.TestHooks.get(testEnv.TestHooks.idFromName(name)) as unknown as TestHooks;
  const id = testEnv.GoogleGroupGatekeeperImpl.idFromName(name).toString();
  const facetName = `groups-${name}`;
  const account = (who: string) => testEnv.UserAccount.idFromName(`${name}-${who}`);
  const props: GoogleGroupGatekeeperImplProps = {userObjectId: account("owner").toString()};
  const queueId = `queue-${crypto.randomUUID()}`;
  const seed = (who: string) =>
    runInDurableObject(testEnv.UserAccount.get(account(who)), (_instance: unknown, state: DurableObjectState) => {
      state.storage.kv.put("refreshToken", `${tokenFor(who)}-refresh`);
      state.storage.kv.put("accessToken", {token: tokenFor(who), expires: new Date(Date.now() + 3_600_000)});
    });
  const ready = Promise.all(["owner", "viewer"].map(seed))
    .then(() => hook.serveAsGoogleGroup(facetName, props))
    .then(() => hook.startSession(facetName, id, props, queueId));
  return {
    session: () => ready.then(() => hook.openGmailSession(facetName, id, props, queueId)),
    observations: () => ready.then(() => hook.readQueue(queueId)).then(read => read.observations),
    describe: () => ready.then(() => hook.describe(facetName, id, props)),
    /** The owner's account reconnected as `who`'s Google account: its stored token is `who`'s now. */
    reconnectAs: (who: string) => ready.then(() =>
      runInDurableObject(testEnv.UserAccount.get(account("owner")), (_instance: unknown, state: DurableObjectState) => {
        state.storage.kv.put("accessToken", {token: tokenFor(who), expires: new Date(Date.now() + 3_600_000)});
      })),
    /** Whether `who`'s own account may read `subresources`, as the Workshop asks. */
    admits: (who: string, subresources: string[]) => ready
      .then(() => hook.gmailVerifyObserverAccess(
        facetName, id, props, [{id: who, userObjectId: account(who).toString()}], subresources))
      .then(({allowedObserverIds}) => allowedObserverIds.includes(who)),
  };
}

describe("the whole-account Google Groups connection", () => {
  it("describes itself as every group the account can see", async () => {
    expect(await accountConnection().describe()).toEqual({
      url: "https://groups.google.com/",
      title: "Google Groups",
      snippet: "Find groups and read their members as the connected account. Read-only.",
      suggestedBindingName: "GOOGLE_GROUPS",
      tsType: "GoogleGroupsSession",
    });
  });

  // A group the account can see may not be one an observer can, so what the account finds through
  // it is never shared, the groups it opens included.
  it("reports only the account on every read, a group it hands out included", async () => {
    const connection = accountConnection();
    using session = await connection.session();
    const entry = await session.getGroup("team@example.com");
    await entry.group.getInfo();
    await drain<GoogleGroupMember>(await entry.group.listMembers() as Cursor<GoogleGroupMember>);
    dispose(entry.group);
    const observations = await connection.observations();
    expect(observations).toHaveLength(3);
    for (const observation of observations) expect(observation.subresources).toEqual([ACCOUNT]);
  });

  it("admits the same Google account alone, and checks nothing else", async () => {
    const connection = accountConnection();
    expect(await connection.admits("owner", [ACCOUNT])).toBe(true);
    expect(await connection.admits("viewer", [ACCOUNT])).toBe(false);
    await expect(connection.admits("owner", ["groups/group/g1"])).rejects.toThrow("Not a subresource this Google Groups connection reports.");
    await expect(connection.admits("owner", ["gmail/group/g1"])).rejects.toThrow();
  });

  it("finds the account's organization once, and again after a reconnect as another Google account", async () => {
    const connection = accountConnection();
    const search = async () => {
      using session = await connection.session();
      const entries = await drain<GoogleGroupEntry>(await session.searchGroups("Team") as Cursor<GoogleGroupEntry>);
      for (const entry of entries) dispose(entry.group);
      return entries.map(entry => entry.info.email);
    };
    const discoveries = () => google.paths().filter(path => path === "/v1/groups/-/memberships:searchDirectGroups").length;
    expect(await search()).toEqual(["team@example.com"]);
    expect(await search()).toEqual(["team@example.com"]);
    expect(discoveries()).toBe(1);
    google.subs.set("owner", "sub-someone-else");
    await search();
    expect(discoveries()).toBe(2);
  });

  // A session reports the account it opened as, so a reconnect must not lend it another's groups.
  it("fails a live session's reads once a reconnect hands its token to another Google account", async () => {
    const connection = accountConnection();
    using session = await connection.session();
    const mine = await drain<GoogleGroupMembershipEntry>(await session.listGroupsOf() as Cursor<GoogleGroupMembershipEntry>);
    for (const entry of mine) dispose(entry.group);
    await connection.reconnectAs("intruder");
    google.revoked.add("owner");
    await expect(Promise.resolve(session.listGroupsOf()))
      .rejects.toThrow("The connected Google account changed since this Google Groups session opened.");
    expect(google.paths("intruder")).toEqual(["/oauth2/v3/userinfo"]);
  });

  it("explains why it can't search for an account in no group of its own organization", async () => {
    google.groups[0].members = [];
    using session = await accountConnection().session();
    await expect(Promise.resolve(session.searchGroups("Team")))
      .rejects.toThrow("Could not tell which organization the connected account belongs to");
    expect(google.paths()).not.toContain("/v1/groups:search");
  });
});
