import { createExecutionContext, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ActionDescription, ActionField, ApprovalQueue, GatekeeperUserSelectionExchange, GitCache,
  ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  AGENT_MEMORY_MAX_ENTRY_LENGTH, AGENT_MEMORY_MAX_LENGTH,
} from "@gadgets/workshop-shared/gatekeeper";
import type { RpcStub } from "cloudflare:workers";
import { ContextApiImpl } from "../src/context-api.js";
import { ContextCollectionDurableObject } from "../src/context-collection.js";
import type { UserLibraryDurableObject } from "../src/user-library.js";
import type { LibraryRegistryDurableObject } from "../src/registry-do.js";
import { publicCollectionsKvKey } from "../src/collection-kv.js";
import { domainName } from "../src/domain.js";
import { ContextAccount, ContextGatekeeper, ContextVerifier } from "../src/library-gatekeeper.js";
import { AccountMemory } from "../src/memory.js";

// Storage persists across the file's tests, so each gets its own sharing domain.
let domain = "";
let domains = 0;
beforeEach(() => {
  domain = `memory-${domains++}.example`;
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

/** The Memory page's API for `accountId`. */
function api(accountId: string): ContextApiImpl {
  let exchange = {
    async redeem() { return []; },
  } as unknown as Fetcher<GatekeeperUserSelectionExchange>;
  return new ContextApiImpl(
    testEnv, domain, accountId, false,
    testEnv.COLLECTIONS, testEnv.USER_LIBRARIES, testEnv.REGISTRIES, exchange);
}

function account(accountId: string): ContextAccount {
  return new ContextAccount(Object.assign(createExecutionContext(), {
    props: { sharingDomain: domain, accountId },
  }), testEnv);
}

/** The ID of the collection the account's Memory lives in, which only its library knows. */
async function memoryCollectionId(accountId: string): Promise<string> {
  let { collectionId } = await library(accountId).memoryState();
  if (!collectionId) throw new Error("Memory has no collection.");
  return collectionId;
}

/** Whether anything is stored under a collection ID. */
async function collectionStored(id: string): Promise<boolean> {
  return runInDurableObject(collection(id), async (_instance, state) =>
    (await state.storage.list()).size > 0);
}

const REFUSAL = "The Workshop refused this caller.";

/**
 * A caller's approval queue, as the Workshop hands one to a session. `eligible: false` is a caller
 * the owner-private rule refuses: a gadget, a spawned agent, anyone in a shared workspace.
 */
class FakeQueue {
  readonly actions: { id: number; description: ActionDescription }[] = [];
  readonly observations: ObservationDescription[] = [];

  constructor(private eligible = true) {}

  async authorizeObservation(description: ObservationDescription): Promise<void> {
    if (description.ownerPrivate && !this.eligible) throw new Error(REFUSAL);
    this.observations.push(description);
  }

  async submitAction(id: number, description: ActionDescription): Promise<void> {
    if (description.ownerPrivate && !this.eligible) throw new Error(REFUSAL);
    this.actions.push({ id, description });
  }

  dup(): this { return this; }
  [Symbol.dispose](): void {}

  get stub(): RpcStub<ApprovalQueue> {
    return this as unknown as RpcStub<ApprovalQueue>;
  }

  /** The ID of the one action submitted since the last call. */
  takeAction(): number {
    if (this.actions.length !== 1) throw new Error(`Expected one action, got ${this.actions.length}.`);
    return this.actions.splice(0)[0]!.id;
  }
}

// The Workshop passes every apply a git cache, which a Memory action never touches.
const NO_CACHE = new FakeQueue().stub as unknown as RpcStub<GitCache>;

/**
 * Runs `run` with the Context gatekeeper of one workspace of `accountId`. In the Workshop that
 * is a facet with its own storage; here it borrows the storage of an otherwise unused object, and
 * each call builds it anew, as after a restart.
 */
function inWorkspace<T>(
    workspace: string, accountId: string,
    run: (gatekeeper: ContextGatekeeper) => Promise<T>): Promise<T> {
  let host = testEnv.REGISTRIES.getByName(`${domain}/workspace/${workspace}`);
  return runInDurableObject(host, (_instance, state) => {
    let ctx = Object.defineProperty(state, "props", {
      value: { sharingDomain: domain, accountId }, configurable: true,
    });
    return run(new ContextGatekeeper(ctx, testEnv));
  });
}

const fieldValues = (description: ActionDescription, label: string) =>
  (description.fields ?? []).filter((field): field is Extract<ActionField, { value: string }> =>
    field.label === label && "value" in field).map(field => field.value);

async function entries(accountId: string): Promise<Record<string, string>> {
  let memory = await api(accountId).getMemory();
  return Object.fromEntries(memory.entries.map(entry => [entry.key, entry.text]));
}

/** Fills alice's Memory to its total length with `count` entries, named `filler-N`. */
async function fill(count: number): Promise<void> {
  for (let n = 0; n < count; n++) {
    await api("alice").addMemoryEntry("x".repeat(AGENT_MEMORY_MAX_ENTRY_LENGTH), `filler-${n}`);
  }
}
const FULL = AGENT_MEMORY_MAX_LENGTH / AGENT_MEMORY_MAX_ENTRY_LENGTH;

describe("the Memory collection is guarded", () => {
  it("returns nothing to search, list and read by its ID", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    let id = await memoryCollectionId("alice");
    let queue = new FakeQueue();

    await inWorkspace("w", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(queue.stub);
      expect(await session.search("metric", { collectionId: id })).toEqual([]);
      expect(await session.search("metric")).toEqual([]);
      expect((await session.list({ collectionId: id })).entries).toEqual([]);
      expect((await session.list()).entries).toEqual([]);
      expect(await session.read(`${id}/units`)).toBeNull();
      expect((await (await gatekeeper.getAgentCatalog()).entries)).toEqual([]);
    });
    expect(queue.observations).toEqual([]);
    // Nor do the collection's own content reads, whoever calls them.
    expect(await collection(id).search("metric")).toEqual([]);
    expect(await collection(id).listContextDocuments()).toEqual([]);
    expect(await collection(id).getContextDocument("units")).toBeNull();
    expect(await collection(id).listAgentSkills()).toEqual([]);
  });

  it("answers every management call as it does for a collection that does not exist", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    let id = await memoryCollectionId("alice");
    let owner = api("alice");
    let doc = { description: "", body: "---\nname: s\ndescription: d\n---\n" };
    let calls: Record<string, (collectionId: string) => Promise<unknown>> = {
      updateContextCollection: c => owner.updateContextCollection(c, { title: "Mine" }),
      syncContextCollectionArtifactSource: c => owner.syncContextCollectionArtifactSource(c),
      createContextCollectionGitToken: c => owner.createContextCollectionGitToken(c),
      listContextCollectionGitTokens: c => owner.listContextCollectionGitTokens(c),
      revokeContextCollectionGitToken: c => owner.revokeContextCollectionGitToken(c, "token"),
      deleteContextCollection: c => owner.deleteContextCollection(c),
      getContextCollectionMetadata: c => owner.getContextCollectionMetadata(c),
      listContextDocuments: c => owner.listContextDocuments(c),
      getContextDocument: c => owner.getContextDocument(c, "units"),
      putContextDocument: c => owner.putContextDocument(c, "units", doc),
      createContextSkill: c => owner.createContextSkill(c, "s/SKILL.md", doc),
      deleteContextDocument: c => owner.deleteContextDocument(c, "units"),
      deleteContextSkill: c => owner.deleteContextSkill(c, "s/SKILL.md"),
      deleteContextDocumentTree: c => owner.deleteContextDocumentTree(c, "units"),
      moveContextDocument: c => owner.moveContextDocument(c, "units", "other"),
      moveContextSkill: c => owner.moveContextSkill(c, "s/SKILL.md", ""),
      renameContextSkill: c => owner.renameContextSkill(c, "s/SKILL.md", "t"),
      getContextCollectionPermissions: c => owner.getContextCollectionPermissions(c),
      getContextCollectionSharing: c => owner.getContextCollectionSharing(c),
      shareContextCollection: c => owner.shareContextCollection(c, "ticket", "viewer"),
      setContextCollectionMemberRole: c => owner.setContextCollectionMemberRole(c, "alice", "viewer"),
      removeContextCollectionMember: c => owner.removeContextCollectionMember(c, "alice"),
      leaveContextCollection: c => owner.leaveContextCollection(c),
      setContextCollectionEveryoneCanView: c => owner.setContextCollectionEveryoneCanView(c, true),
    };
    // Every method of the API that names a collection is in the table.
    let named = Object.getOwnPropertyNames(ContextApiImpl.prototype).filter(name =>
      /Context(Collection|Document|Skill)/.test(name) && name !== "createContextCollection"
      && name !== "listEnabledContextCollections");
    expect(Object.keys(calls).toSorted()).toEqual(named.toSorted());

    let outcome = (call: Promise<unknown>) => call.then(
      value => ({ value }), (error: Error) => ({ error: error.message }));
    for (let [name, call] of Object.entries(calls)) {
      expect(await outcome(call(id)), name).toEqual(await outcome(call("no-such-collection")));
    }
    expect(await entries("alice")).toEqual({ units: "Prefers metric units" });
  });

  it("refuses sharing, a role change, everyone-can-view, a git token and every other way in", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    let id = await memoryCollectionId("alice");
    let stub = collection(id);
    let bob = [{ accountId: "bob", displayName: "bob" }];

    await expect(settled(stub.share("alice", bob, "viewer"))).rejects.toThrow("not found");
    await expect(settled(stub.setMemberRole("alice", "alice", "editor"))).rejects.toThrow("no longer has access");
    await expect(settled(stub.setEveryoneCanView("alice", true))).rejects.toThrow("not found");
    await expect(settled(stub.createGitToken("alice"))).rejects.toThrow("not found");
    await expect(settled(stub.removeMember("alice", "alice"))).rejects.toThrow("not found");
    await expect(settled(stub.deleteSelf("alice", true))).rejects.toThrow("not found");
    await expect(settled(stub.updateMetadata({ title: "Mine" }))).rejects.toThrow("not found");
    await expect(settled(stub.putContextDocument("units", { description: "", body: "x" })))
      .rejects.toThrow("not found");
    await expect(settled(stub.deleteContextDocument("units"))).rejects.toThrow("not found");
    await expect(settled(stub.createContextSkill("units/SKILL.md", { description: "", body: "x" })))
      .rejects.toThrow("not found");
    // The disconnect path for ordinary collections leaves it alone too.
    await stub.removeAccount("alice");

    let verifier = new ContextVerifier(Object.assign(createExecutionContext(), {
      props: { sharingDomain: domain, accountId: "alice" },
    }), testEnv);
    expect(await verifier.hasCollectionsAccess(domain, [id])).toEqual([false]);
    expect(await library("alice").listLibrary(domain, "alice")).toEqual([]);
    expect(await library("alice").hasPrivateLibraryCollection(domain, "alice", id)).toBe(false);
    expect(await testEnv.REGISTRIES.getByName(domain).isPublic(id)).toBe(false);
    expect(await testEnv.CONTEXT_COLLECTIONS.get(publicCollectionsKvKey(domain))).toBeNull();
    expect(await entries("alice")).toEqual({ units: "Prefers metric units" });
  });

  it("serves its entries only to its owner, under the generation it was created in", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    let { collectionId, generation } = await library("alice").memoryState();
    let stub = collection(collectionId!);
    let change = { saves: [{ key: "k", text: "t", expected: { revision: null } }], removes: [] };

    expect(await stub.readMemory("bob", generation)).toBeNull();
    expect(await stub.readMemory("alice", "another-generation")).toBeNull();
    expect(await stub.writeMemory("bob", generation, change)).toEqual({ outcome: "gone" });
    expect(await stub.writeMemory("alice", "another-generation", change)).toEqual({ outcome: "gone" });
    await expect(settled(stub.deleteMemory("bob", generation))).rejects.toThrow("not found");
    await expect(settled(stub.deleteMemory("alice", "another-generation"))).rejects.toThrow("not found");
    expect(await entries("alice")).toEqual({ units: "Prefers metric units" });
    // And another account's API reaches its own Memory, never this one.
    expect(await entries("bob")).toEqual({});
  });
});

describe("the life of Memory", () => {
  it("is deleted when the account disconnects", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    let id = await memoryCollectionId("alice");

    await account("alice").revoke();

    expect(await collectionStored(id)).toBe(false);
    expect((await api("alice").getMemory()).on).toBe(false);
    await expect(api("alice").addMemoryEntry("Lives in Lisbon")).rejects.toThrow("turned off");
    await expect(settled(library("alice").setMemoryOn(true))).rejects.toThrow("disconnected");
  });

  it("is deleted from the library's alarm when the first attempt on disconnecting fails", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    let id = await memoryCollectionId("alice");
    let deleteMemory = ContextCollectionDurableObject.prototype.deleteMemory;
    ContextCollectionDurableObject.prototype.deleteMemory = async () => {
      throw new Error("The collection is unreachable.");
    };
    try {
      // The library wipes itself at the end of this, and the queued deletion survives the wipe.
      await account("alice").revoke();
    } finally {
      ContextCollectionDurableObject.prototype.deleteMemory = deleteMemory;
    }
    expect(await collectionStored(id)).toBe(true);
    expect((await api("alice").getMemory()).on).toBe(false);

    expect(await runDurableObjectAlarm(library("alice"))).toBe(true);

    expect(await collectionStored(id)).toBe(false);
    await runInDurableObject(library("alice"), async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("is deleted when turned off, fails a save queued before for good, and starts again only once turned on", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    let id = await memoryCollectionId("alice");
    let queue = new FakeQueue();
    await inWorkspace("w", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(queue.stub);
      await session.remember("city", "Lives in Lisbon");
      let queuedBefore = queue.takeAction();
      await session.remember("diet", "Is vegan");
      let appliedLate = queue.takeAction();

      expect((await api("alice").setMemoryOn(false)).on).toBe(false);
      expect(await collectionStored(id)).toBe(false);
      expect(await gatekeeper.readAgentMemory()).toBeNull();

      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(gatekeeper.applyAction(queuedBefore, NO_CACHE))
          .rejects.toThrow("Memory was turned off after this was queued");
      }
      // While it is off nothing saves: not the agent, not the owner, not a command.
      await expect(session.remember("city", "Lives in Lisbon")).rejects.toThrow("turned off");
      await expect(api("alice").addMemoryEntry("Lives in Lisbon")).rejects.toThrow("turned off");
      let provider = await gatekeeper.getSlashCommandProvider();
      await provider.invoke("remember", "Lives in Porto", queue.stub);
      let typedWhileOff = queue.takeAction();
      await expect(gatekeeper.applyAction(typedWhileOff, NO_CACHE)).rejects.toThrow("turned off");
      expect((await library("alice").memoryState()).collectionId).toBeNull();

      expect(await api("alice").setMemoryOn(true)).toMatchObject({ on: true, entries: [] });
      // Still nothing until a save: the one from before stays failed, the one typed since applies.
      expect((await library("alice").memoryState()).collectionId).toBeNull();
      await expect(gatekeeper.applyAction(queuedBefore, NO_CACHE))
        .rejects.toThrow("Memory was turned off after this was queued");
      expect((await library("alice").memoryState()).collectionId).toBeNull();
      await gatekeeper.applyAction(typedWhileOff, NO_CACHE);
      // Nor does a save from before reach the list that has since replaced the deleted one. Asked
      // for again, it is a new save: the one still waiting from before can no longer be applied.
      await session.remember("diet", "Is vegan");
      let askedAgain = queue.takeAction();
      await expect(gatekeeper.applyAction(appliedLate, NO_CACHE))
        .rejects.toThrow("Memory was turned off after this was queued");
      await gatekeeper.applyAction(askedAgain, NO_CACHE);
    });
    expect(Object.values(await entries("alice")).toSorted()).toEqual(["Is vegan", "Lives in Porto"]);
    expect(await memoryCollectionId("alice")).not.toBe(id);
  });

  it("leaves no collection when its creation races a disconnect", async () => {
    let created: string[] = [];
    let initializeMemory = ContextCollectionDurableObject.prototype.initializeMemory;
    ContextCollectionDurableObject.prototype.initializeMemory = function (id, ...rest) {
      created.push(id);
      return initializeMemory.call(this, id, ...rest);
    };
    try {
      await runInDurableObject(library("alice"), async (instance: UserLibraryDurableObject) => {
        // The creation is waiting on the collection when the disconnect begins.
        let creating = instance.ensureMemoryCollection(domain, "alice", null);
        let disconnecting = instance.beginDisconnect();
        expect(await creating).toMatchObject({ on: false, collectionId: null });
        await disconnecting;
      });
    } finally {
      ContextCollectionDurableObject.prototype.initializeMemory = initializeMemory;
    }
    expect(created).toHaveLength(1);
    expect(await collectionStored(created[0]!)).toBe(false);
    expect((await library("alice").memoryState()).collectionId).toBeNull();
  });

  it("keeps one collection when two first saves race", async () => {
    let created: string[] = [];
    let initializeMemory = ContextCollectionDurableObject.prototype.initializeMemory;
    ContextCollectionDurableObject.prototype.initializeMemory = function (id, ...rest) {
      created.push(id);
      return initializeMemory.call(this, id, ...rest);
    };
    try {
      await Promise.all([
        api("alice").addMemoryEntry("Prefers metric units", "units"),
        api("alice").addMemoryEntry("Lives in Lisbon", "city"),
      ]);
    } finally {
      ContextCollectionDurableObject.prototype.initializeMemory = initializeMemory;
    }
    expect(created).toHaveLength(2);
    let kept = await memoryCollectionId("alice");
    for (let id of created) expect(await collectionStored(id)).toBe(id === kept);
    expect(await entries("alice")).toEqual({ units: "Prefers metric units", city: "Lives in Lisbon" });
  });
});

describe("remember and forget", () => {
  it("gives a caller the Workshop refuses that refusal, whatever Memory holds", async () => {
    await fill(FULL - 1);
    await api("alice").addMemoryEntry("y".repeat(AGENT_MEMORY_MAX_ENTRY_LENGTH - 10), "units");
    let stored = await entries("alice");
    let unitsText = stored.units!;
    let refused = new FakeQueue(false);

    await inWorkspace("shared", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(refused.stub);
      let provider = await gatekeeper.getSlashCommandProvider();
      let attempts: Record<string, () => Promise<unknown>> = {
        "a new key": () => session.remember("city", "Lisbon"),
        "an exact duplicate": () => session.remember("units", unitsText),
        "a replacement": () => session.remember("units", "Prefers imperial units"),
        "a removal": () => session.forget(["units"]),
        "a removal of nothing": () => session.forget(["no-such-key"]),
        "a save over the limit": () => session.remember("city", "z".repeat(11)),
        "a typed save": () => provider.invoke("remember", "Lives in Lisbon", refused.stub),
        "a proposal": () => gatekeeper.proposeAgentMemory(refused.stub, [
          { key: "units", text: unitsText, quote: "q" }, { key: "city", text: "Lisbon", quote: "q" },
        ]),
      };
      for (let [name, attempt] of Object.entries(attempts)) {
        // The whole message: nothing appended that depends on what Memory holds.
        await expect(attempt().then(() => "returned", (error: Error) => error.message), name)
          .resolves.toBe(REFUSAL);
      }

      await api("alice").setMemoryOn(false);
      await expect(session.remember("city", "Lisbon")).rejects.toThrow(new Error(REFUSAL));
      await expect(session.forget(["units"])).rejects.toThrow(new Error(REFUSAL));
    });
    expect(refused.actions).toEqual([]);
    expect(refused.observations).toEqual([]);
  });

  it("queues a new key without reading, and reads before any outcome that shows what Memory holds", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    let queue = new FakeQueue();

    await inWorkspace("w", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(queue.stub);
      await session.remember("city", "Lives in Lisbon");
      expect(queue.observations).toEqual([]);
      let [added] = queue.actions.splice(0);
      expect(added!.description).toMatchObject({
        ownerPrivate: true, autoApprovable: true, descriptionIsComplete: true,
        implementsRevert: false, actionKind: { tag: "memory.save", label: "Save to Memory" },
      });
      expect(fieldValues(added!.description, "Key")).toEqual(["city"]);
      expect(fieldValues(added!.description, "Text")).toEqual(["Lives in Lisbon"]);

      // An exact duplicate is ignored, after the read that lets the caller learn that.
      await session.remember("units", "Prefers metric units");
      expect(queue.actions).toEqual([]);
      expect(queue.observations).toHaveLength(1);
      expect(queue.observations[0]).toMatchObject({ ownerPrivate: true });
      expect(queue.observations[0]).not.toHaveProperty("subresources");

      // A replacement shows the text it replaces.
      await session.remember("units", "Prefers imperial units");
      expect(queue.observations).toHaveLength(2);
      let [replaced] = queue.actions.splice(0);
      expect(fieldValues(replaced!.description, "Replaces")).toEqual(["Prefers metric units"]);
      await gatekeeper.applyAction(replaced!.id, NO_CACHE);
      expect(await entries("alice")).toEqual({ units: "Prefers imperial units" });

      // A removal shows the text it removes. A key with no entry is ignored.
      await session.forget(["units", "no-such-key"]);
      expect(queue.observations).toHaveLength(3);
      let [removed] = queue.actions.splice(0);
      expect(removed!.description).toMatchObject({
        ownerPrivate: true, descriptionIsComplete: true,
        actionKind: { tag: "memory.forget", label: "Remove from Memory" },
      });
      expect(fieldValues(removed!.description, "Key")).toEqual(["units"]);
      expect(fieldValues(removed!.description, "Text")).toEqual(["Prefers imperial units"]);
      // Asked again while that is queued, it queues nothing more.
      await session.forget(["units"]);
      expect(queue.actions).toEqual([]);
      await gatekeeper.applyAction(removed!.id, NO_CACHE);
      expect(await entries("alice")).toEqual({});

      // Titles name neither a key nor a text.
      for (let { title } of [added!, replaced!, removed!].map(action => action.description)) {
        expect(title).not.toMatch(/units|city|Lisbon|metric|imperial/);
      }
      for (let { title, description } of queue.observations) {
        expect(title + description).not.toMatch(/units|city|Lisbon|metric|imperial/);
      }
    });
  });

  it("offers a standing approval for saves only, so that a removal always asks the owner", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    let queue = new FakeQueue();

    await inWorkspace("w", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(queue.stub);
      expect(await gatekeeper.getAutoApprovableActions()).toEqual([
        { tag: "memory.save", label: "Save to Memory" },
      ]);

      await session.forget(["units"]);
      expect(queue.actions.splice(0)[0]!.description).toMatchObject({ autoApprovable: false });
    });
  });

  it("fails at a limit without the list, which the agent was given", async () => {
    await fill(FULL);
    let queue = new FakeQueue();

    await inWorkspace("w", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(queue.stub);
      let failure = await session.remember("city", "Lives in Lisbon").then(
        () => "saved", (error: Error) => error.message);
      expect(failure).toContain("Memory is full");
      // The Workshop copies the failure into the tool's result, which outlives the Memory row.
      expect(failure).not.toContain("xxx");
      expect(queue.observations).toHaveLength(1);
      expect(queue.actions).toEqual([]);

      // Merging frees room.
      await session.forget(["filler-0"]);
      await gatekeeper.applyAction(queue.takeAction(), NO_CACHE);
      await session.remember("city", "Lives in Lisbon");
      await gatekeeper.applyAction(queue.takeAction(), NO_CACHE);
    });
    expect((await entries("alice")).city).toBe("Lives in Lisbon");
  });

  it("keeps a queued save out of Memory, ignores it asked again, and lets a later save correct it", async () => {
    let queue = new FakeQueue();
    await inWorkspace("w", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(queue.stub);
      await session.remember("diet", "Is vegetarian");
      let first = queue.takeAction();
      expect(await gatekeeper.readAgentMemory()).toMatchObject({ entries: [] });
      expect(await entries("alice")).toEqual({});

      await session.remember("diet", "Is vegetarian");
      expect(queue.actions).toEqual([]);

      // The correction is planned against the save still waiting, which its card shows.
      await session.remember("diet", "Is vegan");
      let [correction] = queue.actions.splice(0);
      expect(fieldValues(correction!.description, "Replaces, if saved first")).toEqual(["Is vegetarian"]);
      await gatekeeper.applyAction(first, NO_CACHE);
      await gatekeeper.applyAction(correction!.id, NO_CACHE);
      expect(await entries("alice")).toEqual({ diet: "Is vegan" });

      // And it applies as well when the save it corrected is rejected instead.
      await session.remember("city", "Lives in Lisbon");
      let rejected = queue.takeAction();
      await session.remember("city", "Lives in Porto");
      let kept = queue.takeAction();
      await gatekeeper.rejectAction(rejected);
      await gatekeeper.applyAction(kept, NO_CACHE);
      expect(await entries("alice")).toEqual({ diet: "Is vegan", city: "Lives in Porto" });

      // Forgetting a key that only exists in a pending save queues a removal against that save.
      await session.remember("pets", "Has two cats");
      let pendingSave = queue.takeAction();
      await session.forget(["pets"]);
      let [pendingForget] = queue.actions.splice(0);
      expect(fieldValues(pendingForget!.description, "Key")).toEqual(["pets"]);
      expect(fieldValues(pendingForget!.description, "Removes, if saved first")).toEqual(["Has two cats"]);
      // Asking to forget the same pending save again does not duplicate the card.
      await session.forget(["pets"]);
      expect(queue.actions).toEqual([]);
      await gatekeeper.applyAction(pendingSave, NO_CACHE);
      await gatekeeper.applyAction(pendingForget!.id, NO_CACHE);
      expect((await entries("alice")).pets).toBeUndefined();
    });
  });

  it("refuses a text shaped like a credential, and not one that only mentions one", async () => {
    let queue = new FakeQueue();
    let credentials = [
      "-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END OPENSSH PRIVATE KEY-----",
      `Deploys with ghp_${"a1B2".repeat(9)}`,
      "AWS key AKIAIOSFODNN7EXAMPLE",
      `The API key is sk-${"abcdefghij".repeat(3)}`,
    ];
    let mentions = [
      "Keeps the PRIVATE KEY for deploys in 1Password, never in chat",
      "GitHub tokens of theirs start with ghp_ and are rotated monthly",
      "Their AWS account alias is AKIA-team",
      "Calls the internal tool sk-lint",
    ];

    await inWorkspace("w", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(queue.stub);
      let provider = await gatekeeper.getSlashCommandProvider();
      for (let text of credentials) {
        await expect(session.remember("secret", text)).rejects.toThrow("looks like a credential");
        await expect(provider.invoke("remember", text, queue.stub)).rejects.toThrow("looks like a credential");
        await expect(api("alice").addMemoryEntry(text)).rejects.toThrow("looks like a credential");
      }
      // Dropped from a proposal by itself; the rest is still proposed.
      await gatekeeper.proposeAgentMemory(queue.stub, [
        { key: "secret", text: credentials[0]!, quote: "q" },
        { key: "leaked-quote", text: "Lives in Lisbon", quote: `I live in Lisbon, token ${credentials[0]!}` },
        { key: "city", text: "Lives in Lisbon", quote: "I live in Lisbon" },
      ]);
      expect(fieldValues(queue.actions.splice(0)[0]!.description, "Key")).toEqual(["city"]);

      for (let [index, text] of mentions.entries()) await session.remember(`note-${index}`, text);
      expect(queue.actions).toHaveLength(mentions.length);
    });
    expect(queue.observations).toEqual([]);
  });

  it("refuses a malformed key and an overlong text before it looks at Memory", async () => {
    let refused = new FakeQueue(false);
    await inWorkspace("w", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(refused.stub);
      for (let key of ["", "Units", "-units", "my units", "a".repeat(65)]) {
        await expect(session.remember(key, "text"), key).rejects.toThrow("A Memory key is");
        await expect(session.forget([key]), key).rejects.toThrow("A Memory key is");
      }
      await expect(session.remember("units", "x".repeat(AGENT_MEMORY_MAX_ENTRY_LENGTH + 1)))
        .rejects.toThrow("at most 500 characters");
      await expect(session.remember("units", "  ")).rejects.toThrow("needs some text");
      // Nothing to remove is nothing to ask the Workshop about.
      await session.forget([]);
    });
  });
});

describe("applying a Memory action", () => {
  it("fails a save for good when its entry changed since, with a message that carries no text", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    let queue = new FakeQueue();
    await inWorkspace("w", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(queue.stub);
      await session.remember("units", "Prefers imperial units");
      let save = queue.takeAction();
      await session.forget(["units"]);
      let removal = queue.takeAction();

      let [{ revision }] = (await api("alice").getMemory()).entries;
      await api("alice").updateMemoryEntry("units", "Uses SI units at work", revision);

      for (let action of [save, removal, save]) {
        let failure = await gatekeeper.applyAction(action, NO_CACHE).then(
          () => "applied", (error: Error) => error.message);
        expect(failure).toContain("changed or removed after this was queued");
        expect(failure).not.toMatch(/units|metric|imperial|SI/);
      }
    });
    expect(await entries("alice")).toEqual({ units: "Uses SI units at work" });
  });

  it("writes once when the Workshop applies an action again after losing the reply", async () => {
    let queue = new FakeQueue();
    await inWorkspace("w", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(queue.stub);
      await session.remember("units", "Prefers metric units");
      let save = queue.takeAction();

      // The collection writes, and the answer never reaches the gatekeeper.
      let writeMemory = ContextCollectionDurableObject.prototype.writeMemory;
      ContextCollectionDurableObject.prototype.writeMemory = function (...args) {
        writeMemory.apply(this, args);
        throw new Error("The reply was lost.");
      };
      try {
        await expect(gatekeeper.applyAction(save, NO_CACHE)).rejects.toThrow("The reply was lost.");
      } finally {
        ContextCollectionDurableObject.prototype.writeMemory = writeMemory;
      }
      let written = await api("alice").getMemory();
      let catalog = await gatekeeper.getAgentCatalog();

      // Meanwhile the owner's own change of the entry would make the save stale, were it compared again.
      await gatekeeper.applyAction(save, NO_CACHE);
      await gatekeeper.applyAction(save, NO_CACHE);

      expect(await api("alice").getMemory()).toEqual(written);
      expect(written.entries).toMatchObject([{ key: "units", text: "Prefers metric units" }]);
      expect((await gatekeeper.getAgentCatalog()).memoryRevision).toBe(catalog.memoryRevision);
    });
  });

  it("applies only one of two saves that fit alone and exceed a limit together", async () => {
    await fill(FULL - 1);
    let text = (letter: string) => letter.repeat(AGENT_MEMORY_MAX_ENTRY_LENGTH - 100);
    let first = new FakeQueue();
    let second = new FakeQueue();
    await inWorkspace("one", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(first.stub);
      await session.remember("a", text("a"));
    });
    await inWorkspace("two", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(second.stub);
      await session.remember("b", text("b"));
    });
    // Each fit when it was queued, so neither needed a read.
    expect([...first.observations, ...second.observations]).toEqual([]);

    await inWorkspace("one", "alice", gatekeeper => gatekeeper.applyAction(first.takeAction(), NO_CACHE));
    let late = second.takeAction();
    await inWorkspace("two", "alice", async gatekeeper => {
      let failure = await gatekeeper.applyAction(late, NO_CACHE).then(
        () => "applied", (error: Error) => error.message);
      expect(failure).toContain("Memory is full");
      expect(failure).not.toContain("xxx");
    });
    expect(await entries("alice")).toMatchObject({ a: text("a") });
    expect(await entries("alice")).not.toHaveProperty("b");

    // The owner makes room, and the same action then applies.
    let { key, revision } = (await api("alice").getMemory()).entries
      .find(entry => entry.key === "filler-0")!;
    await api("alice").removeMemoryEntries([{ key, revision }]);
    await inWorkspace("two", "alice", gatekeeper => gatekeeper.applyAction(late, NO_CACHE));
    expect(await entries("alice")).toMatchObject({ a: text("a"), b: text("b") });
  });
});

describe("/remember", () => {
  it("stores the typed text byte for byte under a new key, and never replaces an entry", async () => {
    let typed = "  I prefer metric units.\n\tAlways \u2014 even for recipes \u{1F9EA}  ";
    let queue = new FakeQueue();

    await inWorkspace("w", "alice", async gatekeeper => {
      let provider = await gatekeeper.getSlashCommandProvider();
      expect(await provider.list()).toContainEqual(expect.objectContaining({ id: "remember", name: "remember" }));

      // Typed twice before either is approved, then once more after.
      expect(await provider.invoke("remember", typed, queue.stub)).toEqual({});
      expect(await provider.invoke("remember", typed, queue.stub)).toEqual({});
      for (let { id, description } of queue.actions.splice(0)) {
        expect(description).toMatchObject({ ownerPrivate: true, descriptionIsComplete: true });
        expect(description.title).toBe("Save to Memory");
        expect(fieldValues(description, "Replaces")).toEqual([]);
        await gatekeeper.applyAction(id, NO_CACHE);
      }
      await provider.invoke("remember", typed, queue.stub);
      await gatekeeper.applyAction(queue.takeAction(), NO_CACHE);

      // The key a typed save was shown is taken before the save is approved.
      await provider.invoke("remember", typed, queue.stub);
      let [late] = queue.actions.splice(0);
      await api("alice").addMemoryEntry("Something else entirely", fieldValues(late!.description, "Key")[0]);
      await expect(gatekeeper.applyAction(late!.id, NO_CACHE)).rejects.toThrow();

      await expect(provider.invoke("remember", "", queue.stub)).rejects.toThrow("needs some text");
      await expect(provider.invoke("no-such-command", "x", queue.stub)).rejects.toThrow();
    });
    expect(queue.observations).toEqual([]);
    let memory = await api("alice").getMemory();
    expect(memory.entries.map(entry => entry.text).toSorted())
      .toEqual(["Something else entirely", typed, typed, typed].toSorted());
    for (let { key } of memory.entries) expect(key).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
  });

  it("shows a key that does not depend on what Memory holds", async () => {
    let typed = "I prefer metric units";
    // Each save draws the same random values, so that Memory is all that differs between them.
    let shownKey = async (workspace: string) => {
      let queue = new FakeQueue();
      let random = vi.spyOn(crypto, "randomUUID")
        .mockReturnValue("00000000-0000-4000-8000-000000000000");
      try {
        await inWorkspace(workspace, "alice", async gatekeeper => {
          let provider = await gatekeeper.getSlashCommandProvider();
          await provider.invoke("remember", typed, queue.stub);
        });
      } finally {
        random.mockRestore();
      }
      expect(queue.observations).toEqual([]);
      return fieldValues(queue.actions[0]!.description, "Key");
    };

    let whileEmpty = await shownKey("one");
    // Memory now holds that key, and the key the Memory page makes from the same text.
    await api("alice").addMemoryEntry("Something else entirely", whileEmpty[0]);
    await api("alice").addMemoryEntry(typed);
    expect(await shownKey("two")).toEqual(whileEmpty);
  });
});

describe("proposeAgentMemory", () => {
  it("submits one action for the proposals under keys Memory neither holds nor has waiting, each with its quote, or nothing", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    let queue = new FakeQueue();

    await inWorkspace("w", "alice", async gatekeeper => {
      await gatekeeper.proposeAgentMemory(queue.stub, [
        { key: "units", text: "Prefers imperial units", quote: "imperial, please" },
        { key: "diet", text: "Is vegan", quote: "I'm vegan" },
        { key: "Not A Key", text: "Dropped", quote: "dropped" },
        { key: "city", text: "Lives in Lisbon", quote: "I moved to Lisbon last year" },
      ]);
      expect(queue.actions).toHaveLength(1);
      let [{ id, description }] = queue.actions.splice(0);
      expect(description).toMatchObject({
        title: "Save 2 entries to Memory", ownerPrivate: true, autoApprovable: true,
        descriptionIsComplete: true, actionKind: { tag: "memory.save" },
      });
      expect(fieldValues(description, "1. Key")).toEqual(["diet"]);
      expect(fieldValues(description, "1. From the owner's message")).toEqual(["I'm vegan"]);
      expect(fieldValues(description, "2. Text")).toEqual(["Lives in Lisbon"]);
      expect(fieldValues(description, "2. From the owner's message")).toEqual(["I moved to Lisbon last year"]);
      expect(JSON.stringify(description)).not.toMatch(/metric|imperial|Dropped/);
      // One proposal was dropped for what Memory holds, which took a read.
      expect(queue.observations).toHaveLength(1);

      // A proposal never replaces: not a save that waits, and not an entry once it is applied.
      await gatekeeper.proposeAgentMemory(queue.stub, [{ key: "diet", text: "Eats fish", quote: "q" }]);
      await gatekeeper.applyAction(id, NO_CACHE);
      await gatekeeper.proposeAgentMemory(queue.stub, [
        { key: "units", text: "Prefers imperial units", quote: "q" },
        { key: "diet", text: "Eats fish", quote: "q" },
      ]);
      expect(queue.actions).toEqual([]);
    });
    expect(await entries("alice")).toEqual({
      units: "Prefers metric units", diet: "Is vegan", city: "Lives in Lisbon",
    });
  });
});

describe("the catalog's memoryRevision", () => {
  it("changes with every change, never repeats, and is absent while Memory is off", async () => {
    let seen: (string | undefined)[] = [];
    let queue = new FakeQueue();
    await inWorkspace("w", "alice", async gatekeeper => {
      let revision = async () => {
        let { memoryRevision } = await gatekeeper.getAgentCatalog();
        expect((await gatekeeper.readAgentMemory())?.revision).toBe(memoryRevision);
        return memoryRevision;
      };
      let changed = async () => {
        let next = await revision();
        expect(next).toBeTypeOf("string");
        expect(seen).not.toContain(next);
        seen.push(next);
      };
      using session = await gatekeeper.startSession(queue.stub);

      await changed();
      await session.remember("units", "Prefers metric units");
      // Queued is not changed.
      expect(await revision()).toBe(seen.at(-1));
      await gatekeeper.applyAction(queue.takeAction(), NO_CACHE);
      await changed();
      let { entries: [{ revision: first }] } = await api("alice").getMemory();
      let { memory: { entries: [{ revision: second }] } } =
        await api("alice").updateMemoryEntry("units", "Prefers imperial units", first);
      await changed();
      // Writing what is already there is no change.
      await api("alice").updateMemoryEntry("units", "Prefers imperial units", second);
      expect(await revision()).toBe(seen.at(-1));
      await api("alice").removeMemoryEntries([{ key: "units", revision: second }]);
      await changed();

      await api("alice").setMemoryOn(false);
      expect(await revision()).toBeUndefined();
      await api("alice").setMemoryOn(true);
      await changed();
      await api("alice").addMemoryEntry("Prefers metric units", "units");
      await changed();
    });
  });

  it("is absent, and the catalog still lists skills, when Memory cannot be read", async () => {
    await api("alice").addMemoryEntry("Prefers metric units", "units");
    await inWorkspace("w", "alice", async gatekeeper => {
      let whole = await gatekeeper.getAgentCatalog();
      expect(whole.memoryRevision).toBeTypeOf("string");

      vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(AccountMemory.prototype, "read").mockRejectedValueOnce(new Error("unreachable"));
      try {
        let { memoryRevision, ...catalog } = await gatekeeper.getAgentCatalog();
        expect(memoryRevision).toBeUndefined();
        let { memoryRevision: _, ...expected } = whole;
        expect(catalog).toEqual(expected);
      } finally {
        vi.restoreAllMocks();
      }
    });
  });
});

describe("the owner's own edits", () => {
  it("adds, changes and removes at once, and reports an entry that changed elsewhere", async () => {
    let owner = api("alice");
    expect(await owner.getMemory()).toMatchObject({
      on: true, entries: [], limits: { entries: 100, entryLength: 500, totalLength: 8000, keyLength: 64 },
    });

    let added = await owner.addMemoryEntry("Prefers metric units");
    expect(added.entries).toMatchObject([{ key: "prefers-metric-units", text: "Prefers metric units" }]);
    await owner.addMemoryEntry("Lives in Lisbon", "city");
    await expect(owner.addMemoryEntry("Lives in Porto", "city")).rejects.toThrow("already has an entry");
    await expect(owner.addMemoryEntry("x", "Not A Key")).rejects.toThrow("A Memory key is");

    let listed = (await owner.getMemory()).entries;
    let units = listed.find(entry => entry.key === "prefers-metric-units");
    let city = listed.find(entry => entry.key === "city");
    // Changed elsewhere: an agent's save, approved in some workspace.
    let queue = new FakeQueue();
    await inWorkspace("w", "alice", async gatekeeper => {
      using session = await gatekeeper.startSession(queue.stub);
      await session.remember("city", "Lives in Porto");
      await gatekeeper.applyAction(queue.takeAction(), NO_CACHE);
    });

    let conflict = await owner.updateMemoryEntry("city", "Lives in Faro", city!.revision);
    expect(conflict.applied).toBe(false);
    expect(conflict.memory.entries.find(entry => entry.key === "city")?.text).toBe("Lives in Porto");
    let stale = await owner.removeMemoryEntries([
      { key: "city", revision: city!.revision }, { key: units!.key, revision: units!.revision },
    ]);
    expect(stale.applied).toBe(false);
    expect(stale.memory.entries).toHaveLength(2);

    let current = stale.memory.entries.find(entry => entry.key === "city")!;
    let changed = await owner.updateMemoryEntry("city", "Lives in Faro", current.revision);
    expect(changed.applied).toBe(true);
    let latest = changed.memory.entries.find(entry => entry.key === "city")!;
    expect(latest).toMatchObject({ text: "Lives in Faro" });
    expect(latest.revision).not.toBe(current.revision);

    let removed = await owner.removeMemoryEntries([{ key: "city", revision: latest.revision }]);
    expect(removed).toMatchObject({ applied: true, memory: { entries: [{ key: units!.key }] } });
    // Already gone is removed.
    expect((await owner.removeMemoryEntries([{ key: "city", revision: latest.revision }])).applied).toBe(true);

    await fill(FULL - 1);
    await expect(owner.addMemoryEntry("z".repeat(AGENT_MEMORY_MAX_ENTRY_LENGTH)))
      .rejects.toThrow("Memory is full");
  });

  it("names no entry of a new list by a revision of the list it replaced, though the clock stood still", async () => {
    let owner = api("alice");
    // A page left open across turning Memory off and on holds revisions of the list that was
    // deleted. Both lists are written within one tick of the clock.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let [held] = (await owner.addMemoryEntry("Prefers metric units", "units")).entries;
      await owner.setMemoryOn(false);
      await owner.setMemoryOn(true);
      await owner.addMemoryEntry("Prefers imperial units", "units");

      let changed = await owner.updateMemoryEntry("units", "Overwritten", held!.revision);
      expect(changed.applied).toBe(false);
      let removed = await owner.removeMemoryEntries([{ key: "units", revision: held!.revision }]);
      expect(removed.applied).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    expect(await entries("alice")).toEqual({ units: "Prefers imperial units" });
  });
});
