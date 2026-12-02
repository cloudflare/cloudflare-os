import { createExecutionContext, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ObservationGate, privateObservers } from "@gadgets/gatekeeper-kit/observers";
import type { GatekeeperUserSelectionExchange } from "@gadgets/workshop-shared/gatekeeper";
import { ContextApiImpl } from "../src/context-api.js";
import { canReadCollection, collectionPermissions } from "../src/collection-access.js";
import { ContextCollectionDurableObject } from "../src/context-collection.js";
import type { UserLibraryDurableObject } from "../src/user-library.js";
import type { LibraryRegistryDurableObject } from "../src/registry-do.js";
import { domainName } from "../src/domain.js";
import { LibraryReadSession } from "../src/library-read.js";
import { publicCollectionsKvKey, metadataToSummary } from "../src/collection-kv.js";
import { ContextAccount } from "../src/library-gatekeeper.js";

// Storage persists across the file's tests, so each gets its own sharing domain.
let domain = "";
let domains = 0;
beforeEach(() => {
  domain = `workshop-${domains++}.example`;
});

// A rejected Durable Object RPC promise is a proxy that assertions would probe into further,
// unhandled, calls; settle it into a plain promise first.
function settled(rpc: PromiseLike<unknown>): Promise<unknown> {
  let { promise, resolve, reject } = Promise.withResolvers<unknown>();
  rpc.then(resolve, reject);
  return promise;
}

type TestEnv = {
  COLLECTIONS: DurableObjectNamespace<ContextCollectionDurableObject>;
  USER_LIBRARIES: DurableObjectNamespace<UserLibraryDurableObject>;
  REGISTRIES: DurableObjectNamespace<LibraryRegistryDurableObject>;
};
const testEnv = env as unknown as TestEnv & Cloudflare.Env;

const collection = (id: string) =>
  testEnv.COLLECTIONS.get(testEnv.COLLECTIONS.idFromName(domainName(domain, id)));
const library = (accountId: string) =>
  testEnv.USER_LIBRARIES.get(testEnv.USER_LIBRARIES.idFromName(domainName(domain, accountId)));

let nextId = 0;

/** A private web collection created by `owner`, as the management API creates one. */
async function createCollection(owner: string): Promise<string> {
  let id = `collection-${nextId++}`;
  let now = new Date();
  await collection(id).initialize({
    id, title: "Runbooks", description: "", visibility: "private",
    created: now, lastUpdated: now, documentCount: 0, content: { source: "web" },
  }, domain, owner);
  await library(owner).createOwnedCollection(id);
  return id;
}

async function libraryIds(accountId: string): Promise<string[]> {
  return (await library(accountId).listLibrary(domain, accountId)).map(entry => entry.id);
}

/** Every collection ID in an account's library index, whether or not the account still has access. */
async function indexedIds(accountId: string): Promise<string[]> {
  return runInDurableObject(library(accountId), (_instance, state) =>
    ["ownedCollections:", "sharedCollections:"]
      .flatMap(prefix => [...state.storage.kv.list({ prefix })].map(([key]) => key.slice(prefix.length)))
      .toSorted());
}

async function permissions(id: string, accountId: string) {
  return collectionPermissions(await collection(id).getAccess(accountId), false);
}

function readSession(accountId: string): LibraryReadSession {
  let authorizer = {
    async authorizeObservation() {},
    [Symbol.dispose]() {},
  } as unknown as ConstructorParameters<typeof ObservationGate>[0];
  return new LibraryReadSession(
    testEnv, testEnv.COLLECTIONS, testEnv.USER_LIBRARIES, domain, accountId,
    new ObservationGate(authorizer, privateObservers("No observers in this access-check fixture.")));
}

/**
 * A management API for `accountId` whose user picker resolves tickets to `accounts`. An
 * `unreachable` account's verifier fails as an outage would.
 */
function api(
    accountId: string, accounts: { domain: string; accountId: string; unreachable?: true }[],
    spentTickets = new Set<string>()) {
  let exchange = {
    async redeem(ticket: string) {
      if (spentTickets.has(ticket)) throw new Error("Ticket already spent.");
      spentTickets.add(ticket);
      return accounts.map(account => ({
        verifier: {
          async getAccountId(sharingDomain: string) {
            if (account.unreachable) throw new Error("Verifier unavailable.");
            return sharingDomain === account.domain ? account.accountId : null;
          },
        },
        profile: { displayName: account.accountId },
      }));
    },
  } as unknown as Fetcher<GatekeeperUserSelectionExchange>;
  return new ContextApiImpl(
    testEnv, domain, accountId, false,
    testEnv.COLLECTIONS, testEnv.USER_LIBRARIES, testEnv.REGISTRIES, exchange);
}

/** An Artifacts binding whose token mints can be held, and whose revocations can be made to fail. */
function fakeArtifacts() {
  let minted = 0;
  let mintGate = Promise.resolve();
  let nextRevocation: (() => Promise<void>) | undefined;
  let nextDeletion: (() => Promise<void>) | undefined;
  let fake = {
    revoked: [] as string[],
    activeTokens: new Set<string>(),
    failDeletion: false,
    failRevocations: false,
    failListing: false,
    /** Hold token mints until the returned function is called. */
    holdMints() {
      let { promise, resolve } = Promise.withResolvers<void>();
      mintGate = promise;
      return () => resolve();
    },
    /** Pause one revocation; a reconstructed collection can retry it independently. */
    holdNextRevocation() {
      let entered = Promise.withResolvers<void>();
      let resume = Promise.withResolvers<void>();
      nextRevocation = async () => { entered.resolve(); await resume.promise; };
      return { entered: entered.promise, release: resume.resolve };
    },
    holdNextDeletion() {
      let entered = Promise.withResolvers<void>();
      let resume = Promise.withResolvers<void>();
      nextDeletion = async () => { entered.resolve(); await resume.promise; };
      return { entered: entered.promise, release: resume.resolve };
    },
    binding: undefined as unknown as Artifacts,
  };
  let repo = {
    async createToken() {
      await mintGate;
      let token = { id: `token-${minted++}`, plaintext: "secret" };
      fake.activeTokens.add(token.id);
      return token;
    },
    async revokeToken(tokenId: string) {
      let pause = nextRevocation;
      nextRevocation = undefined;
      await pause?.();
      if (fake.failRevocations) throw new Error("Artifacts is unavailable.");
      fake.revoked.push(tokenId);
      fake.activeTokens.delete(tokenId);
      return true;
    },
    async listTokens() {
      if (fake.failRevocations || fake.failListing) throw new Error("Artifacts is unavailable.");
      return {
        tokens: [...fake.activeTokens].map(id => ({
          id, scope: "write", state: "active", expiresAt: new Date().toISOString(),
        })),
      };
    },
  };
  fake.binding = {
    async create(name: string) {
      return { remote: `https://artifacts.example/${name}.git`, token: "initial" };
    },
    async get() { return repo; },
    async delete() {
      let pause = nextDeletion;
      nextDeletion = undefined;
      await pause?.();
      if (fake.failDeletion) throw new Error("Artifacts is unavailable.");
      fake.activeTokens.clear();
    },
  } as unknown as Artifacts;
  return fake;
}

/** A git collection backed by `artifacts`; private ones are owned by alice and edited by bob. */
async function createGitCollection(artifacts: Artifacts, visibility: "private" | "public" = "private") {
  let id = `collection-${nextId++}`;
  let stub = collection(id);
  await runInDurableObject(stub, (instance: ContextCollectionDurableObject) => {
    let object = instance as unknown as { env: Cloudflare.Env };
    object.env = { ...object.env, ARTIFACTS: artifacts };
  });
  let now = new Date();
  await stub.initialize({
    id, title: "Mirror", description: "", visibility,
    created: now, lastUpdated: now, documentCount: 0,
    content: { source: "git", remote: "", branch: "main", lastRefreshedAt: now },
  }, domain, visibility === "private" ? "alice" : "");
  if (visibility === "private") {
    await library("alice").createOwnedCollection(id);
    await stub.share("alice", [{ accountId: "bob", displayName: "bob" }], "editor");
  }
  return stub;
}

describe("collection sharing", () => {
  it("lets a viewer read everything but change nothing", async () => {
    let id = await createCollection("alice");
    await api("alice", [{ domain, accountId: "bob" }])
      .shareContextCollection(id, "ticket", "viewer");

    expect(await libraryIds("bob")).toEqual([id]);
    expect((await library("bob").listLibrary(domain, "bob"))[0]?.membership)
      .toEqual({ role: "viewer", shared: true });
    expect(canReadCollection(await collection(id).getAccess("bob"))).toBe(true);
    expect(await permissions(id, "bob")).toEqual({
      canEdit: false, canShare: false, canManageOwners: false, canDelete: false,
    });
    await expect(api("bob", []).putContextDocument(id, "a.md", { description: "", body: "x" }))
      .rejects.toThrow("Collection not found or you don't have access.");
    await expect(settled(collection(id).share("bob", [{ accountId: "carol", displayName: "carol" }], "viewer")))
      .rejects.toThrow("Only editors and owners");
    let spent = new Set<string>();
    let selected = api("bob", [{ domain, accountId: "carol" }], spent);
    await expect(selected.shareContextCollection(id, "unspent", "viewer")).rejects.toThrow("not found");
    expect(spent.has("unspent")).toBe(false);
    await collection(id).setMemberRole("alice", "bob", "editor");
    await selected.shareContextCollection(id, "unspent", "viewer");
    expect((await collection(id).getAccess("carol")).role).toBe("viewer");
  });

  it("lets a viewer leave, after which it is gone from their library", async () => {
    let id = await createCollection("alice");
    await collection(id).share("alice", [{ accountId: "bob", displayName: "bob" }], "viewer");
    await api("bob", []).leaveContextCollection(id);

    expect(await libraryIds("bob")).toEqual([]);
    expect(canReadCollection(await collection(id).getAccess("bob"))).toBe(false);
    expect((await collection(id).getSharing("alice")).members.map(member => member.memberId))
      .toEqual(["alice"]);
  });

  it("refuses a recipient with no Context account in this sharing domain", async () => {
    let id = await createCollection("alice");
    await expect(api("alice", [{ domain: "elsewhere", accountId: "bob" }])
      .shareContextCollection(id, "ticket", "viewer"))
      .rejects.toThrow("hasn't turned on Skills yet");
    await expect(api("alice", []).shareContextCollection(id, "ticket", "viewer"))
      .rejects.toThrow("hasn't turned on Skills yet");
    expect(await libraryIds("bob")).toEqual([]);
  });

  it("lets editors share as viewer or editor but not touch ownership", async () => {
    let id = await createCollection("alice");
    await collection(id).share("alice", [{ accountId: "bob", displayName: "bob" }], "editor");

    await collection(id).share("bob", [{ accountId: "carol", displayName: "carol" }], "editor");
    expect(await permissions(id, "carol")).toMatchObject({ canEdit: true, canDelete: false });
    await expect(settled(collection(id).share("bob", [{ accountId: "dave", displayName: "dave" }], "owner")))
      .rejects.toThrow("Only owners can change who owns this collection.");
    await expect(settled(collection(id).setMemberRole("bob", "alice", "editor")))
      .rejects.toThrow("Only owners can change who owns this collection.");
    await expect(settled(collection(id).removeMember("bob", "alice")))
      .rejects.toThrow("Only owners can change who owns this collection.");
  });

  it("keeps an owner, and transfers ownership by granting then leaving", async () => {
    let id = await createCollection("alice");
    await expect(settled(collection(id).removeMember("alice", "alice")))
      .rejects.toThrow("A collection needs an owner.");
    await expect(settled(collection(id).setMemberRole("alice", "alice", "editor")))
      .rejects.toThrow("A collection needs an owner.");

    await collection(id).share("alice", [{ accountId: "bob", displayName: "bob" }], "owner");
    await collection(id).removeMember("alice", "alice");

    expect(await libraryIds("alice")).toEqual([]);
    expect(canReadCollection(await collection(id).getAccess("alice"))).toBe(false);
    expect(await permissions(id, "bob")).toMatchObject({ canManageOwners: true, canDelete: true });
    // Owners are peers: the new owner may remove another owner, but never the last one.
    await collection(id).share("bob", [{ accountId: "carol", displayName: "carol" }], "owner");
    await collection(id).removeMember("carol", "bob");
    expect((await collection(id).getSharing("carol")).members.map(member => member.memberId))
      .toEqual(["carol"]);
  });

  it("keeps an owner across all accounts in one user selection", async () => {
    let id = await createCollection("alice");
    await collection(id).share("alice", [{ accountId: "alice-other", displayName: "Alice" }], "owner");
    let selected = api("alice", [
      { domain, accountId: "alice" },
      { domain, accountId: "alice-other" },
    ]);

    await expect(selected.shareContextCollection(id, "ticket", "viewer"))
      .rejects.toThrow("A collection needs an owner.");
    expect((await collection(id).getSharing("alice")).members.map(member => member.role))
      .toEqual(["owner", "owner"]);

    await collection(id).share("alice", [{ accountId: "bob", displayName: "Bob" }], "owner");
    await selected.shareContextCollection(id, "another-ticket", "viewer");
    expect((await collection(id).getSharing("bob")).members.map(member => [member.memberId, member.role]))
      .toEqual([["bob", "owner"], ["alice", "viewer"], ["alice-other", "viewer"]]);
  });

  it("revokes access despite a stale library entry", async () => {
    let id = await createCollection("alice");
    await collection(id).share("alice", [{ accountId: "bob", displayName: "bob" }], "viewer");
    await collection(id).removeMember("alice", "bob");
    // A library write that failed or raced leaves an entry behind; listings must ignore it.
    await library("bob").addSharedCollection(id);

    expect(await libraryIds("bob")).toEqual([]);
    expect(await library("bob").hasPrivateLibraryCollection(domain, "bob", id)).toBe(false);
    expect(canReadCollection(await collection(id).getAccess("bob"))).toBe(false);
  });

  it("makes everyone-viewable a read permission only, independent of grants", async () => {
    let id = await createCollection("alice");
    await collection(id).share("alice", [{ accountId: "bob", displayName: "bob" }], "viewer");
    await collection(id).setEveryoneCanView("alice", true);

    expect(canReadCollection(await collection(id).getAccess("stranger"))).toBe(true);
    expect(await permissions(id, "stranger")).toMatchObject({ canEdit: false });
    expect(await libraryIds("stranger")).toEqual([]);
    await expect(settled(collection(id).getSharing("stranger"))).rejects.toThrow();

    await collection(id).setEveryoneCanView("alice", false);
    expect(canReadCollection(await collection(id).getAccess("stranger"))).toBe(false);
    expect(canReadCollection(await collection(id).getAccess("bob"))).toBe(true);
  });

  it("deletes a disconnected owner's unshared collection", async () => {
    let id = await createCollection("alice");
    await collection(id).removeAccount("alice");

    expect((await collection(id).getAccess("alice")).exists).toBe(false);
  });

  it("keeps a disconnected last owner's shared collection for its members", async () => {
    let id = await createCollection("alice");
    await collection(id).share("alice", [{ accountId: "bob", displayName: "bob" }], "editor");
    await collection(id).removeAccount("alice");

    let access = await collection(id).getAccess("bob");
    expect(access).toMatchObject({ exists: true, hasOwner: false, role: "editor" });
    expect(await permissions(id, "bob")).toEqual({
      canEdit: true, canShare: true, canManageOwners: false, canDelete: false,
    });
    await expect(settled(collection(id).share("bob", [{ accountId: "bob", displayName: "bob" }], "owner")))
      .rejects.toThrow("Only owners can change who owns this collection.");
    await expect(api("bob", []).deleteContextCollection(id)).rejects.toThrow();
    expect(await libraryIds("bob")).toEqual([id]);

    // Once its last member leaves, nobody can reach it, so it is gone.
    await collection(id).removeMember("bob", "bob");
    expect((await collection(id).getAccess("bob")).exists).toBe(false);
  });

  it("leaves a collection unchanged when one of several owners disconnects", async () => {
    let id = await createCollection("alice");
    await collection(id).share("alice", [{ accountId: "bob", displayName: "bob" }], "owner");
    await collection(id).removeAccount("alice");

    expect(await collection(id).getAccess("bob")).toMatchObject({ hasOwner: true, role: "owner" });
  });

  it("makes the creator of a collection from before sharing its owner", async () => {
    let id = await createCollection("alice");
    await runInDurableObject(collection(id), (_instance, state) => {
      for (let [key] of state.storage.kv.list({ prefix: "grants:" })) state.storage.kv.delete(key);
      state.storage.kv.delete("aclVersion");
    });

    expect(await collection(id).getAccess("alice")).toMatchObject({ role: "owner", hasOwner: true });
  });

  it("keeps a member's grant and library entry in step when re-sharing races removal", async () => {
    let id = await createCollection("alice");
    await collection(id).share("alice", [{ accountId: "bob", displayName: "bob" }], "viewer");
    await runInDurableObject(collection(id), (instance: ContextCollectionDurableObject) =>
      Promise.all([
        instance.share("alice", [{ accountId: "bob", displayName: "bob" }], "editor"),
        instance.removeMember("alice", "bob"),
      ]));

    expect((await collection(id).getAccess("bob")).role).toBeNull();
    expect(await indexedIds("bob")).toEqual([]);
  });

  it("deletes an everyone-viewable collection once its last member is gone", async () => {
    let disconnected = await createCollection("alice");
    await collection(disconnected).setEveryoneCanView("alice", true);
    await collection(disconnected).removeAccount("alice");
    expect((await collection(disconnected).getAccess("stranger")).exists).toBe(false);

    let left = await createCollection("alice");
    await collection(left).share("alice", [{ accountId: "bob", displayName: "bob" }], "editor");
    await collection(left).setEveryoneCanView("bob", true);
    await collection(left).removeAccount("alice");
    await collection(left).removeMember("bob", "bob");
    expect((await collection(left).getAccess("stranger")).exists).toBe(false);
  });

  it("forgets entries of deleted collections, and lists the rest when one can't be reached", async () => {
    let gone = await createCollection("alice");
    let kept = await createCollection("alice");
    let unreachable = await createCollection("alice");
    await collection(gone).deleteSelf("alice", false);
    // As a share racing the deletion would leave it.
    await library("alice").addSharedCollection(gone);
    await runInDurableObject(collection(unreachable), (instance: ContextCollectionDurableObject) => {
      instance.getLibraryEntry = () => { throw new Error("Collection unavailable."); };
    });

    expect(await libraryIds("alice")).toEqual([kept]);
    expect(await indexedIds("alice")).toEqual([kept, unreachable].toSorted());
  });

  it("refuses a share that lands while the recipient is disconnecting", async () => {
    let id = await createCollection("alice");
    let bob = [{ accountId: "bob", displayName: "bob" }];
    expect(await library("bob").beginDisconnect()).toEqual([]);
    await expect(settled(collection(id).share("alice", bob, "viewer"))).rejects.toThrow("disconnected");
    await library("bob").finishDisconnect();
    await expect(settled(collection(id).share("alice", bob, "viewer"))).rejects.toThrow("disconnected");

    expect((await collection(id).getAccess("bob")).role).toBeNull();
    expect(await indexedIds("bob")).toEqual([]);
  });

  it("shares with all of a person's accounts or none", async () => {
    let id = await createCollection("alice");
    await library("carol").beginDisconnect();
    await expect(api("alice", [{ domain, accountId: "bob" }, { domain, accountId: "carol" }])
      .shareContextCollection(id, "ticket", "viewer")).rejects.toThrow("disconnected");
    expect((await collection(id).getAccess("bob")).role).toBeNull();

    // A verifier that can't be asked is an error to retry, not a person without Skills.
    await expect(api("alice", [{ domain, accountId: "bob", unreachable: true }])
      .shareContextCollection(id, "ticket", "viewer")).rejects.toThrow("Verifier unavailable.");
  });

  it("deletes a memberless web collection after restart during library cleanup", async () => {
    let id = await createCollection("alice");
    await collection(id).putContextDocument("plan.md", { description: "Launch plan", body: "Ship it." });
    await collection(id).share("alice", [{ accountId: "bob", displayName: "Bob" }], "editor");
    await collection(id).setEveryoneCanView("alice", true);
    await collection(id).removeAccount("alice");
    let entered = Promise.withResolvers<void>();
    let resume = Promise.withResolvers<void>();
    let memberLibrary = library("bob");
    let forget: UserLibraryDurableObject["forgetCollection"];
    await runInDurableObject(memberLibrary, (memberIndex: UserLibraryDurableObject) => {
      let prototype = Object.getPrototypeOf(memberIndex);
      forget = prototype.forgetCollection;
      prototype.forgetCollection = async function (this: UserLibraryDurableObject, collectionId: string) {
        forget.call(this, collectionId);
        if (this === memberIndex) {
          entered.resolve();
          await resume.promise;
        }
      };
    });
    try {
      await runInDurableObject(collection(id), async (instance: ContextCollectionDurableObject, state) => {
        let removal = instance.removeMember("bob", "bob");
        try {
          await entered.promise;
          expect(instance.getAccess("bob").role).toBeNull();
          expect(await state.storage.getAlarm()).not.toBeNull();
          let restarted = new ContextCollectionDurableObject(state, testEnv);
          await restarted.alarm();
          expect(canReadCollection(restarted.getAccess("stranger"))).toBe(false);
          expect(await restarted.getContextDocument("plan.md")).toBeNull();
          expect((await state.storage.list()).size).toBe(0);
          expect(await state.storage.getAlarm()).toBeNull();
        } finally {
          resume.resolve();
          await removal;
        }
      });
    } finally {
      await runInDurableObject(memberLibrary, (memberIndex: UserLibraryDurableObject) => {
        Object.getPrototypeOf(memberIndex).forgetCollection = forget;
      });
    }
  });

  it("honors revocation in a read session that has already read the collection", async () => {
    let id = await createCollection("alice");
    await collection(id).putContextDocument("plan.md", { description: "Launch plan", body: "Ship it." });
    await collection(id).share("alice", [{ accountId: "bob", displayName: "Bob" }], "viewer");
    using session = readSession("bob");
    expect((await session.read(`${id}/plan.md`))?.content).toBe("Ship it.");
    await collection(id).removeMember("alice", "bob");
    expect(await session.read(`${id}/plan.md`)).toBeNull();
    expect((await session.list()).entries).toEqual([]);
    expect((await session.list({ collectionId: id })).entries).toEqual([]);
    expect(await session.search("Ship")).toEqual([]);
  });
});

describe("git tokens of members who lose write access", () => {
  it.each(["removal", "demotion", "share", "disconnection", "last member"] as const)(
    "recovers credential cleanup after restart during %s", async (operation) => {
      let artifacts = fakeArtifacts();
      let stub = await createGitCollection(artifacts.binding);
      let token = await stub.createGitToken("bob");
      if (operation === "last member") await stub.removeAccount("alice");

      await runInDurableObject(stub, async (instance: ContextCollectionDurableObject, state) => {
        let paused = artifacts.holdNextRevocation();
        let change = operation === "demotion" ? instance.setMemberRole("alice", "bob", "viewer")
          : operation === "share" ? instance.share("alice", [{ accountId: "bob", displayName: "Bob" }], "viewer")
          : operation === "disconnection" ? instance.removeAccount("bob")
          : instance.removeMember(operation === "last member" ? "bob" : "alice", "bob");
        try {
          await paused.entered;
          expect(artifacts.activeTokens.has(token.id)).toBe(true);
          expect((await instance.getAccess("bob")).role)
            .toBe(operation === "demotion" || operation === "share" ? "viewer" : null);
          expect(await state.storage.getAlarm()).not.toBeNull();

          let restarted = new ContextCollectionDurableObject(state, { ...testEnv, ARTIFACTS: artifacts.binding });
          await restarted.alarm();
          expect(artifacts.activeTokens.has(token.id)).toBe(false);
          expect(await state.storage.getAlarm()).toBeNull();
          if (operation === "last member") expect((await state.storage.list()).size).toBe(0);
        } finally {
          paused.release();
          await change;
        }
      });
    });

  it("recovers credential cleanup after restart while forgetting the member's library entry", async () => {
    let artifacts = fakeArtifacts();
    let stub = await createGitCollection(artifacts.binding);
    let token = await stub.createGitToken("bob");
    let entered = Promise.withResolvers<void>();
    let resume = Promise.withResolvers<void>();
    let memberLibrary = library("bob");
    let forget: UserLibraryDurableObject["forgetCollection"];
    await runInDurableObject(memberLibrary, (memberIndex: UserLibraryDurableObject) => {
      let prototype = Object.getPrototypeOf(memberIndex);
      forget = prototype.forgetCollection;
      prototype.forgetCollection = async function (this: UserLibraryDurableObject, id: string) {
        forget.call(this, id);
        if (this === memberIndex) {
          entered.resolve();
          await resume.promise;
        }
      };
    });
    try {
      await runInDurableObject(stub, async (instance: ContextCollectionDurableObject, state) => {
        let removal = instance.removeMember("alice", "bob");
        try {
          await entered.promise;
          expect((await instance.getAccess("bob")).role).toBeNull();
          expect(artifacts.activeTokens.has(token.id)).toBe(true);
          expect(await state.storage.getAlarm()).not.toBeNull();
          let restarted = new ContextCollectionDurableObject(state, { ...testEnv, ARTIFACTS: artifacts.binding });
          await restarted.alarm();
          expect(artifacts.activeTokens.has(token.id)).toBe(false);
        } finally {
          resume.resolve();
          await removal;
        }
      });
    } finally {
      await runInDurableObject(memberLibrary, (memberIndex: UserLibraryDurableObject) => {
        Object.getPrototypeOf(memberIndex).forgetCollection = forget;
      });
    }
  });

  it.each(["leave", "disconnect", "delete"] as const)(
    "retains cleanup state through an Artifacts outage during %s", async (operation) => {
      let artifacts = fakeArtifacts();
      let stub = await createGitCollection(artifacts.binding);
      let token = await stub.createGitToken("bob");
      if (operation !== "delete") await stub.removeAccount("alice");

      artifacts.failRevocations = true;
      artifacts.failDeletion = true;
      let deletion = operation === "leave" ? stub.removeMember("bob", "bob")
        : operation === "disconnect" ? stub.removeAccount("bob") : stub.deleteSelf("alice", false);
      if (operation === "disconnect") await deletion;
      else await expect(settled(deletion)).rejects.toThrow("Artifacts is unavailable.");
      expect(artifacts.activeTokens.has(token.id)).toBe(true);
      expect(canReadCollection(await stub.getAccess("bob"))).toBe(false);
      await runInDurableObject(stub, async (_instance, state) => {
        expect(await state.storage.getAlarm()).not.toBeNull();
      });

      await expect(runDurableObjectAlarm(stub)).rejects.toThrow("Artifacts is unavailable.");
      artifacts.failRevocations = false;
      artifacts.failDeletion = false;
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(artifacts.activeTokens.has(token.id)).toBe(false);
      await runInDurableObject(stub, async (_instance, state) => {
        expect((await state.storage.list()).size).toBe(0);
        expect(await state.storage.getAlarm()).toBeNull();
      });
    });

  it("revokes a token minted while its issuer was being removed", async () => {
    let artifacts = fakeArtifacts();
    let stub = await createGitCollection(artifacts.binding);
    await runInDurableObject(stub, async (instance: ContextCollectionDurableObject) => {
      let releaseMint = artifacts.holdMints();
      let mint = instance.createGitToken("bob");
      let removal = instance.removeMember("alice", "bob");
      // Give the removal every chance to finish while the mint is held.
      await Promise.race([removal, scheduler.wait(100)]);
      releaseMint();
      let token = await mint;
      await removal;
      expect(artifacts.revoked).toContain(token.id);
    });

    await expect(settled(stub.createGitToken("bob"))).rejects.toThrow("Only editors and owners");
  });

  it("reports a failed revocation on removal and retries it from an alarm", async () => {
    let artifacts = fakeArtifacts();
    let stub = await createGitCollection(artifacts.binding);
    let token = await stub.createGitToken("bob");

    artifacts.failRevocations = true;
    await expect(settled(stub.removeMember("alice", "bob"))).rejects.toThrow("could not be revoked yet");
    expect((await stub.getAccess("bob")).role).toBeNull();
    // Repeating it retries, though the grant is already gone.
    await expect(settled(stub.removeMember("alice", "bob"))).rejects.toThrow("could not be revoked yet");
    expect(artifacts.revoked).not.toContain(token.id);

    artifacts.failRevocations = false;
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(artifacts.revoked).toContain(token.id);
    await stub.removeMember("alice", "bob");
  });

  it("retries a failed revocation when a demotion is repeated", async () => {
    let artifacts = fakeArtifacts();
    let stub = await createGitCollection(artifacts.binding);
    let token = await stub.createGitToken("bob");

    artifacts.failRevocations = true;
    await expect(settled(stub.setMemberRole("alice", "bob", "viewer")))
      .rejects.toThrow("could not be revoked yet");
    expect((await stub.getAccess("bob")).role).toBe("viewer");

    artifacts.failRevocations = false;
    await stub.setMemberRole("alice", "bob", "viewer");
    expect(artifacts.revoked).toContain(token.id);
  });

  it("revokes the creator's tokens from before sharing once the creator loses write access", async () => {
    let artifacts = fakeArtifacts();
    let stub = await createGitCollection(artifacts.binding);
    // Minted before sharing existed, so it has no issuer record.
    artifacts.activeTokens.add("legacy-token");
    let bobToken = await stub.createGitToken("bob");

    await stub.setMemberRole("alice", "bob", "owner");
    expect(artifacts.activeTokens.has("legacy-token")).toBe(true);

    await stub.setMemberRole("bob", "alice", "viewer");
    expect(artifacts.revoked).toContain("legacy-token");
    expect(artifacts.activeTokens.has(bobToken.id)).toBe(true);
  });

  it("finishes the legacy sweep durably so later removal does not depend on listing tokens", async () => {
    let artifacts = fakeArtifacts();
    let stub = await createGitCollection(artifacts.binding);
    artifacts.activeTokens.add("legacy-token");
    await stub.setMemberRole("alice", "bob", "owner");
    await stub.setMemberRole("bob", "alice", "viewer");
    artifacts.failListing = true;
    await runInDurableObject(stub, async (_instance, state) => {
      let restarted = new ContextCollectionDurableObject(state, { ...testEnv, ARTIFACTS: artifacts.binding });
      await restarted.removeMember("bob", "alice");
    });
    expect(artifacts.activeTokens.has("legacy-token")).toBe(false);
    expect((await stub.getAccess("alice")).role).toBeNull();
  });

  it("rechecks delete permission after an earlier queued demotion", async () => {
    let artifacts = fakeArtifacts();
    let stub = await createGitCollection(artifacts.binding);
    await stub.setMemberRole("alice", "bob", "owner");
    let token = await stub.createGitToken("bob");
    await runInDurableObject(stub, async (instance: ContextCollectionDurableObject) => {
      let paused = artifacts.holdNextRevocation();
      let demotion = instance.setMemberRole("alice", "bob", "viewer");
      await paused.entered;
      let deletion = instance.deleteSelf("bob", false);
      paused.release();
      await demotion;
      await expect(deletion).rejects.toThrow("Collection not found");
    });
    expect((await stub.getAccess("alice")).exists).toBe(true);
    expect(artifacts.activeTokens.has(token.id)).toBe(false);
  });

  it("finishes the real revoke sequence while external deletion is unavailable and refuses racing shares", async () => {
    let artifacts = fakeArtifacts();
    let stub = await createGitCollection(artifacts.binding);
    let token = await stub.createGitToken("bob");
    let collectionId = (await stub.getMetadata()).id;
    await stub.removeAccount("alice");
    let other = await createCollection("carol");
    artifacts.failDeletion = true;
    artifacts.failRevocations = true;
    let paused = artifacts.holdNextDeletion();
    let account = new ContextAccount(Object.assign(createExecutionContext(), {
      props: { sharingDomain: domain, accountId: "bob" },
    }), testEnv);
    let revocation = account.revoke();
    try {
      await Promise.race([paused.entered, revocation.then(() => {
        throw new Error("Revocation finished without reaching repository cleanup.");
      })]);
      await expect(api("carol", [{ domain, accountId: "bob" }])
        .shareContextCollection(other, "racing-share", "viewer")).rejects.toThrow("disconnected");
    } finally {
      paused.release();
      await revocation;
    }
    stub = collection(collectionId);
    expect(await indexedIds("bob")).toEqual([]);
    expect((await stub.getAccess("bob")).exists).toBe(false);
    expect(artifacts.activeTokens.has(token.id)).toBe(true);
    artifacts.failDeletion = false;
    artifacts.failRevocations = false;
    await runDurableObjectAlarm(stub);
    expect(artifacts.activeTokens.has(token.id)).toBe(false);
    await expect(settled(library("bob").addSharedCollection(other))).rejects.toThrow("disconnected");
  });

  it("does not postpone a pending deletion's alarm during disconnection", async () => {
    let artifacts = fakeArtifacts();
    let stub = await createGitCollection(artifacts.binding);
    await stub.createGitToken("bob");
    artifacts.failDeletion = true;
    await expect(settled(stub.deleteSelf("alice", false))).rejects.toThrow("Artifacts is unavailable");
    let retryAt = Date.now() + 60_000;
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.kv.put("gitTokenRevokeAttempts", 12);
      await state.storage.setAlarm(retryAt);
    });
    artifacts.failRevocations = true;
    await stub.removeAccount("bob");
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBe(retryAt);
    });
  });

  it("hides a pending-deletion public collection from an existing session and every content read", async () => {
    let artifacts = fakeArtifacts();
    let stub = await createGitCollection(artifacts.binding, "public");
    let meta = await stub.getMetadata();
    await testEnv.CONTEXT_COLLECTIONS.put(publicCollectionsKvKey(domain), JSON.stringify([metadataToSummary(meta)]));
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.kv.put("documents:plan.md", {
        path: "plan.md", name: "plan.md", description: "Launch plan", contentType: "text/markdown",
        body: "Ship it.", lastUpdated: new Date(),
      });
    });
    using session = readSession("reader");
    expect((await session.read(`${meta.id}/plan.md`))?.content).toBe("Ship it.");
    artifacts.failDeletion = true;
    await expect(settled(stub.deleteSelf("admin", true))).rejects.toThrow("Artifacts is unavailable");
    expect(await stub.getContextDocument("plan.md")).toBeNull();
    expect(await stub.listContextDocuments()).toEqual([]);
    expect(await stub.search("Ship")).toEqual([]);
    expect(await session.read(`${meta.id}/plan.md`)).toBeNull();
    expect((await session.list()).entries).toEqual([]);
    expect((await session.list({ collectionId: meta.id })).entries).toEqual([]);
    expect(await session.search("Ship")).toEqual([]);
  });

  it("finishes a pending mint before deleting, and mints nothing afterwards", async () => {
    let artifacts = fakeArtifacts();
    let stub = await createGitCollection(artifacts.binding);
    await runInDurableObject(stub, async (instance: ContextCollectionDurableObject, state) => {
      let releaseMint = artifacts.holdMints();
      let mint = instance.createGitToken("bob");
      let deletion = instance.deleteSelf("alice", false);
      await Promise.race([deletion, scheduler.wait(100)]);
      releaseMint();
      let token = await mint;
      await deletion;
      expect(artifacts.activeTokens.has(token.id)).toBe(false);
      expect((await state.storage.list()).size).toBe(0);
    });

    await expect(settled(stub.createGitToken("bob"))).rejects.toThrow("Collection not found");
  });
});

const manifest = (name: string) => `---\nname: ${name}\ndescription: How ${name} is done.\n---\n\nSteps.\n`;

/** A web skill with a supporting text file and image, each with its own description. */
async function putSkill(collectionId: string, directory = "weekly") {
  await collection(collectionId).createContextSkill(`${directory}/SKILL.md`, {
    description: "The report skill.", body: manifest("weekly"),
  });
  await collection(collectionId).putContextDocument(`${directory}/notes.md`, {
    description: "Notes on the numbers.", body: "Start with revenue.",
  });
  await collection(collectionId).putContextDocument(`${directory}/logo.png`, {
    description: "The logo.", body: "iVBORw0KGgo=", contentType: "image/png",
  });
}

/** Every document of a collection as stored, by key, but for when it was written and which write it is. */
async function storedDocuments(collectionId: string) {
  return runInDurableObject(collection(collectionId), (_instance, state) =>
    [...state.storage.kv.list<{ lastUpdated: Date; revision?: string }>({ prefix: "documents:" })]
      .map(([key, { lastUpdated: _lastUpdated, revision: _revision, ...record }]) => ({ key, ...record })));
}

async function documentCount(collectionId: string) {
  return (await collection(collectionId).getMetadata()).documentCount;
}

/** A public web collection with one document, listed in the domain's KV snapshot. */
async function createPublicCollection(): Promise<string> {
  let id = `collection-${nextId++}`;
  let now = new Date();
  await collection(id).initialize({
    id, title: "Handbook", description: "", visibility: "public",
    created: now, lastUpdated: now, documentCount: 0, content: { source: "web" },
  }, domain, "");
  await collection(id).putContextDocument("welcome.md", { description: "Start here.", body: "Hi." });
  await testEnv.CONTEXT_COLLECTIONS.put(publicCollectionsKvKey(domain),
    JSON.stringify([metadataToSummary(await collection(id).getMetadata())]));
  return id;
}

describe("listSkillCollections", () => {
  it("lists what the separate reads of each collection return", async () => {
    let mine = await createCollection("alice");
    await putSkill(mine);
    let theirs = await createCollection("bob");
    await collection(theirs).share("bob", [{ accountId: "carol", displayName: "Carol" }], "owner");
    await collection(theirs).share("bob", [{ accountId: "alice", displayName: "Alice" }], "editor");
    await putSkill(theirs);
    await createPublicCollection();

    let alice = api("alice", []);
    let expected = await Promise.all((await alice.listEnabledContextCollections()).map(async (entry) => {
      let sharing = entry.source === "private" ? await alice.getContextCollectionSharing(entry.id) : undefined;
      let owner = sharing?.members.find(member => member.role === "owner" && !member.isViewer);
      return {
        ...entry,
        documents: await alice.listContextDocuments(entry.id),
        permissions: await alice.getContextCollectionPermissions(entry.id),
        ...(owner ? { owner } : {}),
        contentSource: (await alice.getContextCollectionMetadata(entry.id))!.content.source,
      };
    }));

    expect(expected.map(entry => [entry.source, entry.documents.length, entry.owner?.memberId]))
      .toEqual([["private", 3, undefined], ["private", 3, "bob"], ["public", 1, undefined]]);
    expect(await alice.listSkillCollections()).toEqual(expected);
  });

  it("leaves out a collection that can't be reached, and those the caller can no longer read", async () => {
    let kept = await createCollection("alice");
    let unreachable = await createCollection("alice");
    await runInDurableObject(collection(unreachable), (instance: ContextCollectionDurableObject) => {
      instance.getSkillListing = () => { throw new Error("Collection unavailable."); };
    });
    let revoked = await createCollection("bob");
    await collection(revoked).share("bob", [{ accountId: "alice", displayName: "Alice" }], "viewer");
    await collection(revoked).removeMember("bob", "alice");
    await library("alice").addSharedCollection(revoked);
    // A public collection deleted since the KV snapshot was read.
    let gone = await createPublicCollection();
    let snapshot = await testEnv.CONTEXT_COLLECTIONS.get(publicCollectionsKvKey(domain));
    await collection(gone).deleteSelf("admin", true);
    await testEnv.CONTEXT_COLLECTIONS.put(publicCollectionsKvKey(domain), snapshot!);

    expect((await api("alice", []).listSkillCollections()).map(entry => entry.id)).toEqual([kept]);
  });
});

describe("moveContextSkillToCollection", () => {
  it("moves a skill's files, descriptions and content types, and deletes it from the source", async () => {
    let from = await createCollection("alice");
    let to = await createCollection("alice");
    await putSkill(from);
    let before = await storedDocuments(from);

    expect(await api("alice", []).moveContextSkillToCollection(from, "weekly/SKILL.md", to, ""))
      .toBe("weekly/SKILL.md");

    expect(await storedDocuments(to)).toEqual(before);
    expect(await storedDocuments(from)).toEqual([]);
    expect([await documentCount(from), await documentCount(to)]).toEqual([0, 3]);
    expect((await collection(to).listContextDocuments()).find(doc => doc.path === "weekly/SKILL.md"))
      .toMatchObject({ skillName: "weekly" });
  });

  it("refuses an occupied destination directory", async () => {
    let from = await createCollection("alice");
    let to = await createCollection("alice");
    await putSkill(from);
    await collection(to).putContextDocument("weekly/draft.md", { description: "", body: "Draft." });

    await expect(api("alice", []).moveContextSkillToCollection(from, "weekly/SKILL.md", to, ""))
      .rejects.toThrow("Skill directory already exists: weekly");
    expect(await storedDocuments(from)).toHaveLength(3);
    expect((await storedDocuments(to)).map(doc => doc.key)).toEqual(["documents:weekly/draft.md"]);
  });

  it("refuses a Git-backed destination", async () => {
    let from = await createCollection("alice");
    await putSkill(from);
    let to = (await (await createGitCollection(fakeArtifacts().binding)).getMetadata()).id;

    await expect(api("alice", []).moveContextSkillToCollection(from, "weekly/SKILL.md", to, ""))
      .rejects.toThrow("Git-based collections are read-only.");
    expect(await storedDocuments(from)).toHaveLength(3);
    expect(await storedDocuments(to)).toEqual([]);
  });

  it("refuses a move without edit rights on either collection", async () => {
    let own = await createCollection("alice");
    await putSkill(own);
    let viewed = await createCollection("bob");
    await putSkill(viewed, "status");
    await collection(viewed).share("bob", [{ accountId: "alice", displayName: "Alice" }], "viewer");

    await expect(api("alice", []).moveContextSkillToCollection(own, "weekly/SKILL.md", viewed, ""))
      .rejects.toThrow("Collection not found or you don't have access.");
    await expect(api("alice", []).moveContextSkillToCollection(viewed, "status/SKILL.md", own, ""))
      .rejects.toThrow("Collection not found or you don't have access.");
    expect([await documentCount(own), await documentCount(viewed)]).toEqual([3, 3]);
  });

  it("completes a move retried after the copy landed but before the source was deleted", async () => {
    let from = await createCollection("alice");
    let to = await createCollection("alice");
    await putSkill(from);
    let before = await storedDocuments(from);
    // The source fails to delete once, as an outage after the copy landed would.
    let source = collection(from);
    let deleteSkill: ContextCollectionDurableObject["deleteMovedContextSkill"];
    await runInDurableObject(source, (target: ContextCollectionDurableObject) => {
      let prototype = Object.getPrototypeOf(target);
      deleteSkill = prototype.deleteMovedContextSkill;
      prototype.deleteMovedContextSkill = async function (
          this: ContextCollectionDurableObject, ...args: Parameters<typeof deleteSkill>) {
        prototype.deleteMovedContextSkill = deleteSkill;
        if (this === target) throw new Error("Collection unavailable.");
        return deleteSkill.apply(this, args);
      };
    });
    try {
      await expect(api("alice", []).moveContextSkillToCollection(from, "weekly/SKILL.md", to, ""))
        .rejects.toThrow("Collection unavailable.");
    } finally {
      await runInDurableObject(source, (target: ContextCollectionDurableObject) => {
        Object.getPrototypeOf(target).deleteMovedContextSkill = deleteSkill;
      });
    }
    expect(await documentCount(to)).toBe(3);

    expect(await api("alice", []).moveContextSkillToCollection(from, "weekly/SKILL.md", to, ""))
      .toBe("weekly/SKILL.md");
    expect(await storedDocuments(to)).toEqual(before);
    expect(await storedDocuments(from)).toEqual([]);
    expect([await documentCount(from), await documentCount(to)]).toEqual([0, 3]);
  });

  it("leaves the source intact when its edit rights are revoked between the copy and the delete", async () => {
    let from = await createCollection("bob");
    await putSkill(from);
    await collection(from).share("bob", [{ accountId: "alice", displayName: "Alice" }], "editor");
    let to = await createCollection("alice");
    let destination = collection(to);
    let commitImport: ContextCollectionDurableObject["commitContextSkillImport"];
    await runInDurableObject(destination, (target: ContextCollectionDurableObject) => {
      let prototype = Object.getPrototypeOf(target);
      commitImport = prototype.commitContextSkillImport;
      prototype.commitContextSkillImport = async function (
          this: ContextCollectionDurableObject, ...args: Parameters<typeof commitImport>) {
        let result = await commitImport.apply(this, args);
        if (this === target) await collection(from).setMemberRole("bob", "alice", "viewer");
        return result;
      };
    });
    try {
      await expect(api("alice", []).moveContextSkillToCollection(from, "weekly/SKILL.md", to, ""))
        .rejects.toThrow("Collection not found or you don't have access.");
    } finally {
      await runInDurableObject(destination, (target: ContextCollectionDurableObject) => {
        Object.getPrototypeOf(target).commitContextSkillImport = commitImport;
      });
    }
    expect(await storedDocuments(from)).toHaveLength(3);
    expect(await documentCount(from)).toBe(3);
  });

  it("moves a top-level skill with its supporting files and folders, but not a skill inside it", async () => {
    let from = await createCollection("alice");
    let to = await createCollection("alice");
    let source = collection(from);
    await source.createContextSkill("SKILL.md", { description: "", body: manifest("weekly") });
    await source.putContextDocument("reference.md", { description: "", body: "Ref." });
    await source.putContextDocument("scripts/run.md", { description: "", body: "Run." });
    await source.putContextDocument("other/SKILL.md", { description: "", body: manifest("other") });
    await source.putContextDocument("other/notes.md", { description: "", body: "Other." });

    expect(await api("alice", []).moveContextSkillToCollection(from, "SKILL.md", to, ""))
      .toBe("weekly/SKILL.md");

    expect((await storedDocuments(to)).map(doc => doc.key).toSorted()).toEqual([
      "documents:weekly/SKILL.md", "documents:weekly/reference.md", "documents:weekly/scripts/run.md",
    ]);
    expect((await storedDocuments(from)).map(doc => doc.key).toSorted()).toEqual([
      "documents:other/SKILL.md", "documents:other/notes.md",
    ]);
    expect([await documentCount(from), await documentCount(to)]).toEqual([2, 3]);
  });

  it("leaves a skill nested in the moved one at the source", async () => {
    let from = await createCollection("alice");
    let to = await createCollection("alice");
    await putSkill(from);
    await collection(from).putContextDocument("weekly/internal/SKILL.md", {
      description: "", body: manifest("internal"),
    });
    await collection(from).putContextDocument("weekly/internal/notes.md", { description: "", body: "Inner." });

    await api("alice", []).moveContextSkillToCollection(from, "weekly/SKILL.md", to, "");

    expect((await storedDocuments(to)).map(doc => doc.key).toSorted()).toEqual([
      "documents:weekly/SKILL.md", "documents:weekly/logo.png", "documents:weekly/notes.md",
    ]);
    expect((await storedDocuments(from)).map(doc => doc.key).toSorted()).toEqual([
      "documents:weekly/internal/SKILL.md", "documents:weekly/internal/notes.md",
    ]);
  });

  it("leaves the source as it was when the skill is changed after its copy landed", async () => {
    let from = await createCollection("alice");
    let to = await createCollection("alice");
    await putSkill(from);
    let destination = collection(to);
    let commitImport: ContextCollectionDurableObject["commitContextSkillImport"];
    await runInDurableObject(destination, (target: ContextCollectionDurableObject) => {
      let prototype = Object.getPrototypeOf(target);
      commitImport = prototype.commitContextSkillImport;
      prototype.commitContextSkillImport = async function (
          this: ContextCollectionDurableObject, ...args: Parameters<typeof commitImport>) {
        let result = await commitImport.apply(this, args);
        // Saved in the source as the move goes on to delete it there.
        if (this === target) {
          await collection(from).putContextDocument("weekly/notes.md", {
            description: "Notes on the numbers.", body: "Start with costs.",
          });
        }
        return result;
      };
    });
    try {
      await expect(api("alice", []).moveContextSkillToCollection(from, "weekly/SKILL.md", to, ""))
        .rejects.toThrow("The skill changed while it was being moved (weekly/notes.md)");
    } finally {
      await runInDurableObject(destination, (target: ContextCollectionDurableObject) => {
        Object.getPrototypeOf(target).commitContextSkillImport = commitImport;
      });
    }
    expect((await storedDocuments(from)).map(doc => doc.key).toSorted()).toEqual([
      "documents:weekly/SKILL.md", "documents:weekly/logo.png", "documents:weekly/notes.md",
    ]);
    expect((await collection(from).getContextDocument("weekly/notes.md"))?.body).toBe("Start with costs.");
    expect(await documentCount(from)).toBe(3);
    expect((await collection(to).getContextDocument("weekly/notes.md"))?.body).toBe("Start with revenue.");
  });

  it("refuses a move when a file is added to the skill after its copy landed", async () => {
    let from = await createCollection("alice");
    let to = await createCollection("alice");
    await putSkill(from);
    let destination = collection(to);
    let commitImport: ContextCollectionDurableObject["commitContextSkillImport"];
    await runInDurableObject(destination, (target: ContextCollectionDurableObject) => {
      let prototype = Object.getPrototypeOf(target);
      commitImport = prototype.commitContextSkillImport;
      prototype.commitContextSkillImport = async function (
          this: ContextCollectionDurableObject, ...args: Parameters<typeof commitImport>) {
        let result = await commitImport.apply(this, args);
        if (this === target) {
          await collection(from).putContextDocument("weekly/later.md", { description: "", body: "Later." });
        }
        return result;
      };
    });
    try {
      await expect(api("alice", []).moveContextSkillToCollection(from, "weekly/SKILL.md", to, ""))
        .rejects.toThrow("The skill changed while it was being moved (weekly/later.md)");
    } finally {
      await runInDurableObject(destination, (target: ContextCollectionDurableObject) => {
        Object.getPrototypeOf(target).commitContextSkillImport = commitImport;
      });
    }
    expect(await documentCount(from)).toBe(4);
  });

  it("moves a skill of more than one call can carry a few files at a time, listing none until all have arrived", async () => {
    let from = await createCollection("alice");
    let to = await createCollection("alice");
    let source = collection(from);
    await source.createContextSkill("big/SKILL.md", { description: "", body: manifest("big") });
    // 20 files of nearly the most one can hold: more than the 32 MiB of one Durable Object call.
    let files = Array.from({ length: 20 }, (_, i) => `big/part-${String(i).padStart(2, "0")}.txt`);
    for (let [i, path] of files.entries()) {
      await source.putContextDocument(path, { description: "", body: String(i % 10).repeat(1_790_000) });
    }
    let destination = collection(to);
    let listedWhileStaging: number[] = [];
    let stageImport: ContextCollectionDurableObject["stageContextSkillImport"];
    await runInDurableObject(destination, (target: ContextCollectionDurableObject) => {
      let prototype = Object.getPrototypeOf(target);
      stageImport = prototype.stageContextSkillImport;
      prototype.stageContextSkillImport = async function (
          this: ContextCollectionDurableObject, ...args: Parameters<typeof stageImport>) {
        let result = stageImport.apply(this, args);
        if (this === target) listedWhileStaging.push((await this.listContextDocuments()).length);
        return result;
      };
    });
    try {
      expect(await api("alice", []).moveContextSkillToCollection(from, "big/SKILL.md", to, ""))
        .toBe("big/SKILL.md");
    } finally {
      await runInDurableObject(destination, (target: ContextCollectionDurableObject) => {
        Object.getPrototypeOf(target).stageContextSkillImport = stageImport;
      });
    }
    expect(listedWhileStaging.length).toBeGreaterThan(1);
    expect(listedWhileStaging.every(count => count === 0)).toBe(true);
    expect([await documentCount(from), await documentCount(to)]).toEqual([0, 21]);
    expect((await collection(to).getContextDocument("big/part-19.txt"))?.body).toBe("9".repeat(1_790_000));
    // The staged copies went with the commit.
    expect(await runInDurableObject(destination, (_instance, state) =>
      [...state.storage.kv.list({ prefix: "skillImport" })].length)).toBe(0);
  });

  it("leaves an invalid skill nested in the moved one at the source", async () => {
    let from = await createCollection("alice");
    let to = await createCollection("alice");
    await putSkill(from);
    await collection(from).putContextDocument("weekly/draft/SKILL.md", { description: "", body: "No frontmatter." });
    await collection(from).putContextDocument("weekly/draft/notes.md", { description: "", body: "Draft." });

    await api("alice", []).moveContextSkillToCollection(from, "weekly/SKILL.md", to, "");

    expect((await storedDocuments(to)).map(doc => doc.key).toSorted()).toEqual([
      "documents:weekly/SKILL.md", "documents:weekly/logo.png", "documents:weekly/notes.md",
    ]);
    expect((await storedDocuments(from)).map(doc => doc.key).toSorted()).toEqual([
      "documents:weekly/draft/SKILL.md", "documents:weekly/draft/notes.md",
    ]);
  });
});

describe("deleteContextSkill", () => {
  it("deletes the skill's own files, keeping a valid and an invalid skill nested in it", async () => {
    let id = await createCollection("alice");
    let skills = collection(id);
    await putSkill(id);
    await skills.putContextDocument("weekly/internal/SKILL.md", { description: "", body: manifest("internal") });
    await skills.putContextDocument("weekly/internal/notes.md", { description: "", body: "Inner." });
    await skills.putContextDocument("weekly/draft/SKILL.md", { description: "", body: "No frontmatter." });
    await skills.putContextDocument("weekly/draft/notes.md", { description: "", body: "Draft." });

    await api("alice", []).deleteContextSkill(id, "weekly/SKILL.md");

    expect((await storedDocuments(id)).map(doc => doc.key).toSorted()).toEqual([
      "documents:weekly/draft/SKILL.md", "documents:weekly/draft/notes.md",
      "documents:weekly/internal/SKILL.md", "documents:weekly/internal/notes.md",
    ]);
    expect(await documentCount(id)).toBe(4);
  });

  it("deletes a top-level skill with its supporting files, keeping the skills within it", async () => {
    let id = await createCollection("alice");
    let skills = collection(id);
    await skills.createContextSkill("SKILL.md", { description: "", body: manifest("weekly") });
    await skills.putContextDocument("reference.md", { description: "", body: "Ref." });
    await skills.putContextDocument("other/SKILL.md", { description: "", body: manifest("other") });
    await skills.putContextDocument("other/notes.md", { description: "", body: "Other." });

    await api("alice", []).deleteContextSkill(id, "SKILL.md");

    expect((await storedDocuments(id)).map(doc => doc.key).toSorted()).toEqual([
      "documents:other/SKILL.md", "documents:other/notes.md",
    ]);
  });
});
