// Authorization and per-connection observer verification run only at open() (only reads reporting
// subresources are also checked as they happen), so widening what a collaborator must be verified
// against would otherwise leave their live session holding access nobody checked. Each
// widening restarts the workspace (scheduleAccessRestart), forcing every client to re-open and
// re-verify against the new scope -- and a workspace where no collaborator is actually connected is
// never disturbed, since severing sessions is all a restart does and the owner is never an
// observer.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding). scheduleAccessRestart is
// replaced with a recorder: a real ctx.abort() would kill the test DO.

import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { PROPERTY_RUN_OPTIONS } from "@gadgets/scripts/property-runs";
import type { AiChatAuthorInfo, Overseer, WorkpieceId } from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { SeedBindingInfo } from "../src/agent.js";
import { openFakeOverseer } from "./fixtures.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const OWNER = "owner";
const AGENT: AiChatAuthorInfo = { type: "agent", id: "some-model", name: "Agent" };
const USER_META = { profile: { type: "user", id: OWNER, name: "Owner" } as AiChatAuthorInfo };

let doCounter = 0;

async function withImpl(
    fn: (impl: any, restarts: string[], instance: OverseerDurableObject) => Promise<void>)
    : Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`observer-scope-restart-${++doCounter}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as { impl: any }).impl;
    // Seed the cached owner profile id so the sharing manager needs no User DO round trip.
    impl.ownerProfileId = OWNER;
    let restarts: string[] = [];
    impl.scheduleAccessRestart = async (reason: string) => { restarts.push(reason); };
    await fn(impl, restarts, instance);
  });
}

// Open a collaborator session -- a "build" one, or a "use" one holding the given gadget -- which is
// what the restart gate counts (an entry in the sharing table is not: a collaborator who isn't
// connected has no session to sever).
function joinSession(impl: any, holds: "build" | number = "build"): () => void {
  return holds === "build"
    ? impl.joinSession({ kind: "build", profileId: "alice" })
    : impl.joinSession({ kind: "use", profileId: "alice" }, holds);
}

function seedGatekeeper(impl: any, id: number): void {
  impl.storage.gatekeepers.put({
    id,
    resourceTitle: `Connection ${id}`,
    class: {} as any,
    creationSpec: {
      type: "gatekeeper",
      vendorId: "testvendor",
      resourceUrl: `https://example.com/${id}`,
      typeUrlPattern: "https://*",
    },
  });
}

// A vendorless connection (an AI model), which no collaborator is ever verified against.
function seedVendorlessGatekeeper(impl: any, id: number): void {
  impl.storage.gatekeepers.put({
    id,
    resourceTitle: `Model ${id}`,
    class: {} as any,
    creationSpec: {
      type: "aiModel", modelId: `m${id}`, provider: "anthropic", modelName: "claude",
    },
  });
}

function seedGadget(impl: any, id: number): void {
  impl.storage.gadgets.put(
      { type: "gadget", id, title: "G", created: new Date(0), bindingName: `G${id}`, bindings: {} });
}

// Record a requirement on a connection attributed to `gadgetId`, as a read reporting
// subresources that the gadget made through it would.
function seedGadgetHistory(impl: any, gadgetId: number, gatekeeperId: number): void {
  let id = impl.storage.nextActionId.get();
  impl.storage.nextActionId.put(id + 1);
  impl.storage.actions.put({
    id, gatekeeperId, caller: { from: "gadget", gadgetId }, createdAt: new Date(0),
    state: "approved", type: "observation",
    description: { title: "Read", description: "Read", subresources: [`doc-${gadgetId}`] },
  });
}

// A facet that lets addGatekeeper's describe() succeed.
function stubFacets(impl: any): void {
  impl.getGatekeeperFacet = () => ({
    describe: async () => ({ title: "Test", url: "https://example.com/new" }),
  });
}

const CONNECTION_SPEC = {
  type: "gatekeeper" as const,
  vendorId: "testvendor",
  resourceUrl: "https://example.com/new",
  typeUrlPattern: "https://*",
};

describe("restarting sessions when verification scope widens", () => {
  it("forwards the stored type ID in observer requirements", () => withImpl(async impl => {
    seedGatekeeper(impl, 1);
    const record = impl.storage.gatekeepers.get(1);
    impl.storage.gatekeepers.put({ ...record,
      creationSpec: { ...record.creationSpec, resourceTypeId: "document" },
    });
    expect(impl.listObserverRequirements("workspace")).toMatchObject([
      { gatekeeperId: 1, resourceTypeId: "document" },
    ]);
  }));

  it("adding a connection restarts a connected build collaborator",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl);
    stubFacets(impl);

    // A new account-requiring connection is immediately in every "build" collaborator's scope,
    // and this live session was never verified against it.
    await impl.addGatekeeper({} as any, CONNECTION_SPEC);

    expect(restarts).toHaveLength(1);
  }));

  it("a connection under construction is unreachable until the restart is scheduled",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl);
    let releaseDescribe!: () => void;
    let describing = new Promise<void>(resolve => { releaseDescribe = resolve; });
    impl.getGatekeeperFacet = () => ({
      describe: async () => {
        await describing;
        return { title: "Test", url: "https://example.com/new" };
      },
    });
    // A "build" client interface over this DO's real gatekeeper table, which is all
    // getGatekeeperById consults.
    let client = await openFakeOverseer({ gatekeepers: impl.storage.gatekeepers });

    // Ids are allocated sequentially, so a client can simply guess the next one.
    let id = impl.storage.nextGatekeeperId.get();
    let added = impl.addGatekeeper({} as any, CONNECTION_SPEC);

    // The DO's input gate is open across describe(), so a live build session gets a turn here --
    // before the restart has severed it. Nothing is published for it to find.
    expect(impl.storage.gatekeepers.get(id)).toBeUndefined();
    await expect(client.getGatekeeperById(id)).rejects.toThrow(/No such gatekeeper id/);
    expect(restarts).toEqual([]);

    releaseDescribe();
    await added;

    expect(impl.storage.gatekeepers.get(id).resourceTitle).toBe("Test");
    expect(restarts).toHaveLength(1);
  }));

  it("the added connection stays blocked until the scheduled reset lands",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl);
    stubFacets(impl);
    // A "build" client interface whose blocked-connection check is the real impl's.
    let client = await openFakeOverseer(
        { gatekeepers: impl.storage.gatekeepers },
        { impl: {
          assertGatekeeperUsable: (id: number) => impl.assertGatekeeperUsable(id),
          getGatekeeperFacet: (id: number) => impl.getGatekeeperFacet(id),
        } });

    let added = await impl.addGatekeeper({} as any, CONNECTION_SPEC);
    let id = await added.getId();
    expect(restarts).toHaveLength(1);

    // The record had to be published before the reset (or the connection would be lost with the
    // restart), but the sessions the reset is about to sever stay live for its response-delivery
    // delay. Until the reset lands -- destroying this object, in-memory mark and all -- every
    // route to the new connection is refused: the mint a stale client can pipeline on...
    await expect(client.getGatekeeperById(id)).rejects.toThrow(/restarting/);
    // ...and the session chokepoint itself, which binding loopbacks also pass through.
    await expect(added.openSession()).rejects.toThrow(/restarting/);
    // ...and its UI's code, refused before the facet, which here has none, is asked for it.
    await expect(added.getUiBundle()).rejects.toThrow(/restarting/);
  }));

  it("with nobody to sever, the added connection is immediately usable",
      () => withImpl(async (impl, restarts) => {
    stubFacets(impl);

    // No restart is scheduled, so nothing will ever clear a mark: the connection must not be
    // blocked, or an unshared workspace would brick every new connection.
    let added = await impl.addGatekeeper({} as any, CONNECTION_SPEC);
    expect(restarts).toEqual([]);
    expect(() => impl.assertGatekeeperUsable(added.id)).not.toThrow();
  }));

  it("adding a connection with no collaborator connected disturbs nobody",
      () => withImpl(async (impl, restarts) => {
    stubFacets(impl);

    // Severing sessions is all a restart does, and the owner is never an observer, so with no
    // collaborator session live there is nothing to sever.
    await impl.addGatekeeper({} as any, CONNECTION_SPEC);

    expect(restarts).toEqual([]);
  }));

  it("adding a vendorless connection widens nothing", () => withImpl(async (impl, restarts) => {
    joinSession(impl);
    stubFacets(impl);

    // #inScopeGatekeepers skips a spec with no vendorId, so no collaborator is ever verified
    // against an AI model binding and adding one cannot leave anyone under-verified.
    await impl.addGatekeeper({} as any, {
      type: "aiModel", modelId: "m", provider: "anthropic", modelName: "claude",
    });

    expect(restarts).toEqual([]);
  }));

  it("adding the admin connection restarts a connected build collaborator and blocks it",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl);
    stubFacets(impl);

    // It verifies each collaborator as themselves (observerVerifierSource() is "kernel"), so it
    // is in every "build" collaborator's scope as an account-requiring connection is.
    let id = await (await impl.addGatekeeper({} as any, { type: "admin" })).getId();

    expect(restarts).toHaveLength(1);
    expect(() => impl.assertGatekeeperUsable(id)).toThrow(/restarting/);
  }));

  it("binding the admin connection into a gadget restarts a connected use collaborator",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl, 100);
    impl.storage.gatekeepers.put({
      id: 1, resourceTitle: "Deployment admin", class: {} as any, creationSpec: { type: "admin" },
    });
    seedGadget(impl, 100);

    impl.bindWorkpiece(100, "ADMIN", 1);

    expect(restarts).toHaveLength(1);
    expect(() => impl.assertGatekeeperUsable(1)).toThrow(/restarting/);
  }));

  it("binding a connection into a gadget restarts a connected use collaborator holding it",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl, 100);
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);

    // A permanent edge puts the connection into the gadget's scope: the gadget UI the collaborator
    // drives can now invoke it.
    impl.bindWorkpiece(100, "DB", 1);

    expect(restarts).toHaveLength(1);
    // The severed sessions stay live for the reset's delay, and a gadget facet reload in that
    // window would mint fresh binding loopbacks onto the connection -- so, like a newly added
    // one, it is blocked until the reset lands (loopbacks funnel through openSession, which
    // checks this).
    expect(() => impl.assertGatekeeperUsable(1)).toThrow(/restarting/);
  }));

  it("refuses observations through the blocked connection's existing sessions until the reset",
      () => withImpl(async impl => {
    joinSession(impl, 100);
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);
    impl.bindWorkpiece(100, "DB", 1);
    let before = impl.storage.nextActionId.get();

    // A session opened before the binding outlives it until the reset lands; nothing it reads,
    // whether or not the read reports subresources, may commit meanwhile.
    for (let description of [
      { title: "Read", description: "A read" },
      { title: "Read", description: "A read", subresources: [] },
    ]) {
      await expect(impl.authorizeObservation(1, description, { from: "user" }))
          .rejects.toThrow(/restarting/);
    }
    expect(impl.storage.nextActionId.get()).toBe(before);
  }));

  it("binding a connection into another gadget leaves a session holding only this one alone",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl, 100);
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);
    seedGadget(impl, 101);

    // Gadget 100's scope is unchanged: nothing the session holds can reach the connection.
    impl.bindWorkpiece(101, "DB", 1);

    expect(restarts).toEqual([]);
    expect(() => impl.assertGatekeeperUsable(1)).not.toThrow();
  }));

  it("a use workspace shell holding no gadget is not severed by a gadget's widening",
      () => withImpl(async (impl, restarts) => {
    // The shell lists gadgets but shows nothing any gadget read; each gadget is verified as it is
    // got, and a session holding it counts for it then.
    impl.joinSession({ kind: "use", profileId: "alice" });
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);

    impl.bindWorkpiece(100, "DB", 1);

    expect(restarts).toEqual([]);
  }));

  it("binding with nobody to sever leaves the connection immediately usable",
      () => withImpl(async (impl, restarts) => {
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);

    // No restart is scheduled, so nothing would ever clear a mark: the connection must not be
    // blocked, or binding in a solo workspace would brick it.
    impl.bindWorkpiece(100, "DB", 1);

    expect(restarts).toEqual([]);
    expect(() => impl.assertGatekeeperUsable(1)).not.toThrow();
  }));

  it("a merge that promotes only a vendorless edge restarts nothing",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl, 100);
    seedVendorlessGatekeeper(impl, 1);
    seedGadget(impl, 100);
    impl.storage.chatMeta.put(
        { id: 1, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });

    impl.bindWorkpiece(100, "MODEL", 1, 1);
    await impl.commitAgentStep(1, AGENT, [{ type: "message", message: "bound a model" }], {
      changes: [],
      createdGadgets: [],
      addedBindings: [{ gadgetId: 100, name: "MODEL", target: 1 }],
      createdWorktrees: [],
      worktreeCommits: [],
    });

    expect(await impl.mergeChanges(1, USER_META, "owner-user-do"))
        .toEqual({ outcome: "merged" });

    // The edge is promoted, but a vendorless connection is in nobody's verification scope, so the
    // effective scope is unchanged and no collaborator's session is interrupted. (The trigger
    // compares scopes rather than restarting on any promotion, which most merges are.)
    expect(impl.storage.gadgets.get(100).bindings.MODEL.pending).toBeUndefined();
    expect(restarts).toEqual([]);
  }));

  it("a session of the unaffected role is left alone", () => withImpl(async (impl, restarts) => {
    joinSession(impl, "build");
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);

    // Binding widens the gadget's scope only. The connection has been in "build" scope since it
    // was created, so this session's verification requirements don't change.
    impl.bindWorkpiece(100, "DB", 1);

    expect(restarts).toEqual([]);
  }));

  it("an open parked in verification counts as a session of its role",
      () => withImpl(async (impl, restarts) => {
    stubFacets(impl);
    impl.getSharingManager = async () => ({ getEffectiveAccess: () => ({ role: "build" }) });
    // Verification parks on collaborator-controlled awaits (the configuration prompt, verifier
    // RPCs), and the parked open holds no client interface yet -- only the authorization lease
    // counts it.
    let release!: () => void;
    let reached = new Promise<void>(resolve => {
      impl.ensureObserver = () => {
        resolve();
        return new Promise<void>(r => { release = r; });
      };
    });
    let parked = impl.authorizeCollaborator("carol", {} as any, {});
    await reached;

    // A connection added while the open is parked widens the scope it is being verified against,
    // so the restart must fire -- resetting the DO takes the parked open with it and the client
    // retries against the new scope.
    await impl.addGatekeeper({} as any, CONNECTION_SPEC);
    expect(restarts).toHaveLength(1);

    release();
    expect(await parked).toEqual({ role: "build" });

    // The lease ended with the call (the caller's interface, not tested here, takes over the
    // count), so a further widening finds nothing to sever.
    await impl.addGatekeeper({} as any, CONNECTION_SPEC);
    expect(restarts).toHaveLength(1);
  }));

  it("a retained connection capability holds the gate open after its interface is gone",
      () => withImpl(async (impl, restarts) => {
    stubFacets(impl);

    // A connection capability minted into a collaborator's session (joinAs "build") counts for
    // its own lifetime: the client can dispose the interface that minted it and retain this.
    let added = await impl.addGatekeeper({} as any, CONNECTION_SPEC, OWNER,
        { kind: "build", profileId: "alice" });
    expect(restarts).toEqual([]);

    await impl.addGatekeeper({} as any, CONNECTION_SPEC);
    expect(restarts).toHaveLength(1);

    added[Symbol.dispose]();
    await impl.addGatekeeper({} as any, CONNECTION_SPEC);
    expect(restarts).toHaveLength(1);
  }));

  it("a retained gadget capability from a use session holds the gate open",
      () => withImpl(async (impl, restarts) => {
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);
    // A real "use" client interface whose session counting is the real impl's. (Per-gadget
    // authorization is covered with the real authorizeGadget below.)
    let client = await openFakeOverseer(
        { gadgets: impl.storage.gadgets },
        { role: "use", impl: {
            joinSession: (holder: unknown, gadgetId?: number) => impl.joinSession(holder, gadgetId),
            authorizeGadget: async () => true,
            getGadgetRecord: (id: number) => impl.getGadgetRecord(id),
          } });
    let child = await client.getGadget(100);

    // Disposing the top-level interface leaves the child capability live, and the gadget UI it
    // reaches can invoke whatever the gadget binds -- so it must keep counting.
    (client as any)[Symbol.dispose]();
    impl.bindWorkpiece(100, "DB", 1);
    expect(restarts).toHaveLength(1);

    // Only once it too is gone does a widening find nothing to sever.
    (child as any)[Symbol.dispose]();
    seedGatekeeper(impl, 2);
    impl.bindWorkpiece(100, "DB2", 2);
    expect(restarts).toHaveLength(1);
  }));

  it("a session that has closed no longer holds the gate open",
      () => withImpl(async (impl, restarts) => {
    let leave = joinSession(impl, 100);
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);

    // The collaborator is still in the sharing graph, but their session is gone: there is nothing
    // left holding access that was admitted at the narrower scope.
    leave();
    impl.bindWorkpiece(100, "DB", 1);

    expect(restarts).toEqual([]);
  }));

  it("a failed re-verification leaves the collaborator's other sessions alone",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl);
    seedGatekeeper(impl, 1);
    impl.storage.observers.put(
        { profileId: "alice", observerId: "obs-1", accountChoices: { 1: { accountId: 10 } } });
    impl.getGatekeeperFacet = () => ({
      addObserver: async () => { throw new Error("access revoked upstream"); },
      removeObserver: async () => {},
    });
    let fakeClientUser =
        { getVerifier: async () => ({}), describeConnectedAccount: async () => null } as any;
    // Answers every prompt with the same account, so the attempt fails the same way each pass.
    let configureCb = { configure: async (needs: { gatekeeperId: number }[]) =>
        needs.map(need => ({ gatekeeperId: need.gatekeeperId, accountId: 10 })) } as any;

    await expect(impl.ensureObserver("alice", fakeClientUser, "workspace", configureCb))
        .rejects.toThrow(/could not confirm/);

    // Only this open is denied. Nothing widened, so Alice's other sessions keep the access their
    // own opens verified until they next re-open (lazy revocation), and her record still holds the
    // choice she made -- it records that choice, not a verification result.
    expect(impl.storage.observers.get("alice").accountChoices).toEqual({ 1: { accountId: 10 } });
    expect(restarts).toEqual([]);
  }));

  // A pre-creationSpec record, which observerVendorId() refuses to classify: nobody can be
  // verified against it, so sharing anything that reaches it requires the owner to remove it first.
  function seedLegacyGatekeeper(impl: any, id: number): void {
    impl.storage.gatekeepers.put({ id, resourceTitle: `Legacy ${id}`, class: {} as any });
  }

  it("an unrelated legacy connection does not block a use collaborator",
      () => withImpl(async (impl) => {
    seedLegacyGatekeeper(impl, 1);
    seedGadget(impl, 100);

    // Nothing binds the legacy record and no hook feeds it, so a session holding the gadget can't
    // reach it: the scope filter must drop it before the legacy check throws, or one stale record
    // would block every gadget open in the workspace.
    expect(impl.listObserverRequirements({ gadgetId: 100 })).toEqual([]);
    let fakeClientUser = { listProvidedAccounts: async () => [] } as any;
    await expect(impl.ensureObserver("alice", fakeClientUser, { gadgetId: 100 }))
        .resolves.toBeUndefined();
  }));

  it("...but a legacy connection still blocks a build collaborator",
      () => withImpl(async (impl) => {
    seedLegacyGatekeeper(impl, 1);

    // "Build" scope is everything, so the record is in scope and the intended fail-closed error
    // still fires: the owner must remove it before the workspace can be shared at that level.
    expect(() => impl.listObserverRequirements("workspace")).toThrow(/cannot verify collaborators/);
  }));

  it("...and still blocks opening the gadget that binds it, and only that one",
      () => withImpl(async (impl) => {
    seedLegacyGatekeeper(impl, 1);
    seedGadget(impl, 100);
    seedGadget(impl, 101);

    // Bound, the record is genuinely in gadget 100's scope, and verification can't proceed without
    // knowing what to verify against -- same fail-closed refusal as "build". Gadget 101 can't reach
    // it, so opening that one is unaffected.
    impl.bindWorkpiece(100, "DB", 1);
    expect(() => impl.listObserverRequirements({ gadgetId: 100 }))
        .toThrow(/cannot verify collaborators/);
    expect(impl.listObserverRequirements({ gadgetId: 101 })).toEqual([]);
  }));

  it("lists no requirements for a gadget that can't be opened",
      () => withImpl(async (impl) => {
    seedGatekeeper(impl, 1);
    impl.storage.gadgets.put({
      type: "gadget", id: 100, title: "G", created: new Date(0), bindingName: "G",
      bindings: { DB: { target: 1 } }, pending: { chatId: 1 },
    });

    // Neither a provisional gadget nor a missing one is shareable, so neither reveals what it
    // binds.
    expect(() => impl.listObserverRequirements({ gadgetId: 100 })).toThrow(/No such gadget/);
    expect(() => impl.listObserverRequirements({ gadgetId: 999 })).toThrow(/No such gadget/);
  }));

  it("binding a legacy connection restarts a connected use collaborator and quarantines it",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl, 100);
    seedLegacyGatekeeper(impl, 1);
    seedGadget(impl, 100);

    // A legacy record has no vendor, so nobody CAN be verified against it -- but that must make
    // it count on the widening diff, not vanish from both sides of it: binding it is still the
    // moment live use sessions gain a route to it. The restart severs them and the quarantine
    // holds until the reset; fresh use opens then fail closed (/cannot verify collaborators/,
    // above).
    impl.bindWorkpiece(100, "DB", 1);

    expect(restarts).toHaveLength(1);
    expect(() => impl.assertGatekeeperUsable(1)).toThrow(/restarting/);
  }));
});

// A binding pointed at another gatekeeper in one step (GadgetClient.rebind): refused unless it
// still points where the caller read it did, keeping the rest of the edge, and restarting only
// where the new target widens what the gadget reaches, as binding it would.
describe("rebinding a binding", () => {
  const ANNOTATION = { title: "Writer", description: "Writes the summary" };

  function seedBound(impl: Parameters<Parameters<typeof withImpl>[0]>[0]): void {
    seedGadget(impl, 100);
    seedVendorlessGatekeeper(impl, 1);
    seedVendorlessGatekeeper(impl, 2);
    seedGatekeeper(impl, 3);
    let gadget = impl.storage.gadgets.get(100);
    gadget.bindings.LLM = { target: 1, blueprintAnnotation: ANNOTATION };
    impl.storage.gadgets.put(gadget);
  }

  it("refuses a binding pointed elsewhere since it was read, changing nothing",
      () => withImpl(async (impl, restarts) => {
    seedBound(impl);
    joinSession(impl, 100);

    expect(() => impl.rebindWorkpiece(100, "LLM", 2, 3)).toThrow(/changed since it was read/);
    expect(impl.storage.gadgets.get(100).bindings.LLM)
        .toEqual({ target: 1, blueprintAnnotation: ANNOTATION });
    expect(restarts).toEqual([]);
  }));

  it("points it at another model, keeping its annotation and every session",
      () => withImpl(async (impl, restarts) => {
    seedBound(impl);
    joinSession(impl, 100);

    impl.rebindWorkpiece(100, "LLM", 1, 2);
    expect(impl.storage.gadgets.get(100).bindings.LLM)
        .toEqual({ target: 2, blueprintAnnotation: ANNOTATION });
    // A model is vendorless, so nobody is verified against it and nobody's scope widened.
    expect(restarts).toEqual([]);
  }));

  it("restarts a use collaborator when the new target widens the gadget's reach",
      () => withImpl(async (impl, restarts) => {
    seedBound(impl);
    joinSession(impl, 100);

    impl.rebindWorkpiece(100, "LLM", 1, 3);
    expect(restarts).toHaveLength(1);
  }));

  it("refuses a binding a chat proposes, and a target that is no gatekeeper",
      () => withImpl(async impl => {
    seedBound(impl);
    seedGadget(impl, 101);
    let gadget = impl.storage.gadgets.get(100);
    gadget.bindings.PROPOSED = { target: 1, pending: { chatId: 7 } };
    impl.storage.gadgets.put(gadget);

    expect(() => impl.rebindWorkpiece(100, "PROPOSED", 1, 2)).toThrow(/No such binding/);
    expect(() => impl.rebindWorkpiece(100, "LLM", 1, 101)).toThrow(/Gadget-to-gadget/);
    expect(() => impl.rebindWorkpiece(100, "LLM", 1, 99)).toThrow(/No such gatekeeper/);
    expect(impl.storage.gadgets.get(100).bindings.LLM.target).toBe(1);
  }));

  it("refuses replacing an AI model binding with a model of a different kind",
      () => withImpl(async impl => {
    seedGadget(impl, 100);
    impl.storage.gatekeepers.put({
      id: 1,
      class: {} as any,
      creationSpec: { type: "aiModel", modelId: "m1", provider: "anthropic", modelName: "claude-sonnet" },
    });
    impl.storage.gatekeepers.put({
      id: 2,
      class: {} as any,
      creationSpec: { type: "aiModel", modelId: "m2", provider: "cloudflare", modelName: "@cf/cloudflare/clef" },
    });
    let gadget = impl.storage.gadgets.get(100);
    gadget.bindings.LLM = { target: 1 };
    impl.storage.gadgets.put(gadget);

    expect(() => impl.rebindWorkpiece(100, "LLM", 1, 2)).toThrow(/different kind/);
    expect(impl.storage.gadgets.get(100).bindings.LLM.target).toBe(1);
  }));

  it("atomically rebinds and renames a binding, preserving its annotation",
      () => withImpl(async impl => {
    seedBound(impl);
    impl.rebindWorkpiece(100, "LLM", 1, 2, "CHAT_LLM");

    let bindings = impl.storage.gadgets.get(100).bindings;
    expect(bindings.LLM).toBeUndefined();
    expect(bindings.CHAT_LLM).toEqual({
      target: 2,
      blueprintAnnotation: { title: "Writer", description: "Writes the summary" },
    });
  }));

  it("renames in place without changing target when target === expectedTarget",
      () => withImpl(async (impl, restarts) => {
    seedBound(impl);
    joinSession(impl, "build");
    impl.rebindWorkpiece(100, "LLM", 1, 1, "CHAT_LLM");

    let bindings = impl.storage.gadgets.get(100).bindings;
    expect(bindings.LLM).toBeUndefined();
    expect(bindings.CHAT_LLM).toEqual({
      target: 1,
      blueprintAnnotation: { title: "Writer", description: "Writes the summary" },
    });
    expect(restarts).toEqual([]);
  }));

  it("rejects atomic rebind+rename when newName collides with a pending chat binding, changing nothing",
      () => withImpl(async (impl, restarts) => {
    seedBound(impl);
    let gadget = impl.storage.gadgets.get(100);
    gadget.bindings.TAKEN = { target: 3, pending: 42 };
    impl.storage.gadgets.put(gadget);

    expect(() => impl.assertCanRebind(100, "LLM", 1, "TAKEN")).toThrow(/already a binding named "TAKEN"/);
    expect(() => impl.rebindWorkpiece(100, "LLM", 1, 2, "TAKEN")).toThrow(/already a binding named "TAKEN"/);
    expect(() => impl.rebindWorkpiece(100, "LLM", 1, 2, "GADGET")).toThrow(/reserved/);

    let after = impl.storage.gadgets.get(100).bindings;
    expect(after.LLM.target).toBe(1);
    expect(after.TAKEN).toEqual({ target: 3, pending: 42 });
    expect(restarts).toEqual([]);
  }));

  it("leaves hooks on the old target untouched when rebinding, matching unbind()",
      () => withImpl(async impl => {
    seedBound(impl);
    let disabled: number[] = [];
    let hooks = new Map<number, any>();
    impl.storage.boundHooks = {
      get: (id: number) => hooks.get(id),
      put: (r: any) => hooks.set(r.id, r),
      delete: (id: number) => hooks.delete(id),
      list: () => hooks.values(),
    };
    hooks.set(1, {
      id: 1, actionId: 901, gatekeeperId: 1, gadgetId: 100, vendorId: "testvendor",
      controller: { disable: async () => { disabled.push(1); } },
      callback: {},
      description: { title: "Hook 1", description: "" },
      enabled: true,
    });

    impl.rebindWorkpiece(100, "LLM", 1, 2);
    expect(hooks.get(1)).toBeDefined();
    expect(disabled).toEqual([]);
  }));

  it("rolls back addGatekeeperRecord when afterPublish throws, leaving no orphan or restart",
      () => withImpl(async (impl, restarts) => {
    seedBound(impl);
    stubFacets(impl);
    joinSession(impl, "build");

    let countBefore = Array.from(impl.storage.gatekeepers.list()).length;
    await expect(impl.addGatekeeperRecord({} as any, CONNECTION_SPEC, {
      creatorUserId: "user-a",
      createdAccountId: 42,
      afterPublish: (id: number) => impl.rebindWorkpiece(100, "LLM", 999, id),
    })).rejects.toThrow(/changed since it was read/);

    expect(Array.from(impl.storage.gatekeepers.list())).toHaveLength(countBefore);
    expect(restarts).toEqual([]);
  }));

  it("exposes createdAccountId only to the user who created the gatekeeper",
      () => withImpl(async impl => {
    stubFacets(impl);
    let clientA = await impl.addGatekeeper(
        {} as any, CONNECTION_SPEC, "user-a", undefined, undefined, undefined,
        { userId: "user-a", accountId: 42 });
    let id = await clientA.getId();
    expect(await clientA.getCreatedAccountId()).toBe(42);
    expect(impl.storage.gatekeepers.get(id).creatorUserId).toBe("user-a");
    expect(impl.storage.gatekeepers.get(id).createdAccountId).toBe(42);

    // Simulate a collaborator reading the same gatekeeper via GatekeeperClientImpl.
    let record = impl.storage.gatekeepers.get(id);
    record.creatorUserId = "user-other";
    impl.storage.gatekeepers.put(record);
    expect(await clientA.getCreatedAccountId()).toBeNull();
  }));
});

describe("updating an agent spawner in place", () => {
  function seedSpawner(impl: any, id: number, opts: {
    displayName?: string;
    modelId?: string | null;
    creatorUserId?: string;
    bindings?: Record<string, any>;
  } = {}): void {
    impl.storage.gatekeepers.put({
      id,
      resourceTitle: opts.displayName ?? "Old Agent",
      class: {} as any,
      ...(opts.creatorUserId !== undefined ? { creatorUserId: opts.creatorUserId } : {}),
      creationSpec: {
        type: "agentSpawner",
        config: { displayName: opts.displayName ?? "Old Agent", modelId: opts.modelId ?? "m1" },
        modelProvider: "anthropic",
        modelName: "claude-old",
      },
      bindings: opts.bindings ?? {},
    });
  }

  it("updates config and env in place, preserves pending edges, and restarts when scope widens",
      () => withImpl(async (impl, restarts) => {
    seedGadget(impl, 100);
    seedGatekeeper(impl, 3);
    seedVendorlessGatekeeper(impl, 2);
    seedSpawner(impl, 10, {
      creatorUserId: "alice",
      bindings: {
        OLD: { target: 2 },
        DRAFT: { target: 2, pending: { chatId: 7 } },
      },
    });
    let gadget = impl.storage.gadgets.get(100);
    gadget.bindings.AGENT = { target: 10 };
    impl.storage.gadgets.put(gadget);
    joinSession(impl, 100);

    // Colliding with a pending chat edge is refused without modifying the spawner.
    expect(() => impl.updateAgentSpawner(10, { displayName: "New", modelId: "m1" },
        { DRAFT: 2 }, { modelChanged: false, modelProvider: "anthropic", modelName: "claude-old", actorUserId: "bob" }))
        .toThrow(/proposed in a chat/);

    // Updating display name + vendorless env without changing model keeps original creatorUserId
    // and widens no collaborator scope.
    impl.updateAgentSpawner(10, { displayName: "Renamed", modelId: "m1" },
        { MODEL: 2 }, { modelChanged: false, modelProvider: "anthropic", modelName: "claude-old", actorUserId: "bob" });
    let afterRename = impl.storage.gatekeepers.get(10);
    expect(afterRename.id).toBe(10);
    expect(afterRename.resourceTitle).toBe("Renamed");
    expect(afterRename.creatorUserId).toBe("alice");
    expect(afterRename.bindings).toEqual({
      DRAFT: { target: 2, pending: { chatId: 7 } },
      MODEL: { target: 2 },
    });
    expect(restarts).toEqual([]);

    // Adding a vendor connection to env and changing model updates creatorUserId and restarts the
    // gadget's live "use" collaborator.
    impl.updateAgentSpawner(10, { displayName: "Renamed", modelId: "m2" },
        { MODEL: 2, REPO: 3 }, { modelChanged: true, modelProvider: "anthropic", modelName: "claude-new", actorUserId: "bob" });
    let afterWiden = impl.storage.gatekeepers.get(10);
    expect(afterWiden.creatorUserId).toBe("bob");
    expect(afterWiden.creationSpec).toEqual({
      type: "agentSpawner",
      config: { displayName: "Renamed", modelId: "m2" },
      modelProvider: "anthropic",
      modelName: "claude-new",
    });
    expect(restarts).toHaveLength(1);
  }));

  it("rejects non-spawner workpieces", () => withImpl(async impl => {
    seedVendorlessGatekeeper(impl, 2);
    expect(() => impl.updateAgentSpawner(2, { displayName: "X", modelId: null }, {},
        { modelChanged: false, actorUserId: "alice" })).toThrow(/No such agent spawner/);
  }));

  it("uses the updated display name in describeGatekeeper for legacy spawners without creatorUserId",
      () => withImpl(async impl => {
    seedSpawner(impl, 10, { displayName: "Old Agent", modelId: "m1" });
    impl.getGatekeeperFacet = async () => ({
      describe: async () => ({ title: "Old Agent", tsType: "AgentSpawnerBinding" }),
      getTypeScriptTypes: async () => "interface AgentSpawnerBinding {}",
    });

    impl.updateAgentSpawner(10, { displayName: "New Agent", modelId: "m1" }, {},
        { modelChanged: false, modelProvider: "anthropic", modelName: "claude-old", actorUserId: "bob" });

    let record = impl.storage.gatekeepers.get(10);
    let described = await impl.describeGatekeeper("AGENT", record, 1);
    expect(described).toContain("Title: New Agent\n");
  }));

  it("is a no-op without bumping bound gadget versions when config and accepted env are unchanged",
      () => withImpl(async impl => {
    seedVendorlessGatekeeper(impl, 2);
    seedGadget(impl, 100);
    seedSpawner(impl, 10, {
      displayName: "Agent",
      modelId: "m1",
      creatorUserId: "alice",
      bindings: {
        DRAFT: { target: 2, pending: { chatId: 7 } },
        MODEL: { target: 2 },
      },
    });
    let gadget = impl.storage.gadgets.get(100);
    gadget.bindings.AGENT = { target: 10 };
    impl.storage.gadgets.put(gadget);

    let bumped: WorkpieceId[][] = [];
    impl.bumpVersion = (ids: WorkpieceId[]) => { bumped.push(ids); };
    let aborted: string[] = [];
    impl.ctx.facets.abort = (name: string) => { aborted.push(name); };

    impl.updateAgentSpawner(10, { displayName: "Agent", modelId: "m1" },
        { MODEL: 2 }, { modelChanged: false, modelProvider: "anthropic", modelName: "claude-old", actorUserId: "bob" });

    expect(bumped).toEqual([]);
    expect(aborted).toEqual([]);
  }));
});

// An enabled hook is a live write channel into the gadget it wakes -- the one its record names,
// which its firings are attributed to -- so its connection is in that gadget's verification scope
// regardless of binding edges, or in every gadget's when it names none; enabling one is a scope
// widening like binding one.
describe("hooks widen the scope of the gadget they wake", () => {
  function seedHook(
      impl: any,
      opts: { enabled?: boolean; controller?: object; gadgetId?: number } = {}): void {
    impl.storage.boundHooks.put({
      id: 5,
      actionId: 999,
      gatekeeperId: 1,
      ...(opts.gadgetId !== undefined ? { gadgetId: opts.gadgetId } : {}),
      vendorId: "testvendor",
      controller: (opts.controller ?? {}) as any,
      callback: {} as any,
      description: { title: "Hook", description: "Delivers events" },
      enabled: opts.enabled ?? false,
    });
  }

  // A gadget still provisional to `chatId`: proposed in that chat, invisible to "use"
  // collaborators until a merge promotes it.
  function seedPendingGadget(impl: any, id: number, chatId: number): void {
    impl.storage.gadgets.put({
      type: "gadget", id, title: "G", created: new Date(0), bindingName: "G", bindings: {},
      pending: { chatId },
    });
  }

  it("enabling a hook on an already-bound connection widens nothing",
      () => withImpl(async (impl, restarts) => {
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);
    impl.bindWorkpiece(100, "DB", 1);  // nobody connected yet: no restart, no mark
    joinSession(impl, 100);
    seedHook(impl);

    // The binding already put the connection in the gadget's scope, so the live session was
    // verified against it and the hook adds nothing new.
    impl.enableHookRecord(impl.storage.boundHooks.get(5));

    expect(restarts).toEqual([]);
    expect(() => impl.assertGatekeeperUsable(1)).not.toThrow();
  }));

  it("promoting the hook's gadget at merge widens only that gadget's scope",
      () => withImpl(async (impl, restarts) => {
    // Another gadget's session is live; nobody can hold the provisional one.
    seedGadget(impl, 101);
    joinSession(impl, 101);
    seedGatekeeper(impl, 1);
    seedPendingGadget(impl, 100, 1);
    seedHook(impl, { gadgetId: 100 });
    impl.storage.chatMeta.put(
        { id: 1, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });

    impl.enableHookRecord(impl.storage.boundHooks.get(5));
    expect(restarts).toEqual([]);
    // The creation lands on a "changes" message, stamping the pending record for merge coverage.
    await impl.commitAgentStep(1, AGENT, [{ type: "message", message: "created a gadget" }], {
      changes: [],
      createdGadgets: [{ gadgetId: 100, title: "G", bindingName: "G" }],
      addedBindings: [],
      createdWorktrees: [],
      worktreeCommits: [],
    });
    expect(restarts).toEqual([]);

    expect(await impl.mergeChanges(1, USER_META, "owner-user-do"))
        .toEqual({ outcome: "merged" });

    // Accepting the creation makes the hook live for real, in gadget 100's scope -- which nobody
    // can have opened yet -- and not in gadget 101's, whose live session has nothing new.
    expect(impl.storage.gadgets.get(100).pending).toBeUndefined();
    expect(restarts).toEqual([]);
    expect(() => impl.assertGatekeeperUsable(1)).not.toThrow();
    expect(impl.listObserverRequirements({ gadgetId: 100 }).map(
        (need: { gatekeeperId: number }) => need.gatekeeperId)).toEqual([1]);
    expect(impl.listObserverRequirements({ gadgetId: 101 })).toEqual([]);
  }));

  it("enabling a hook recorded for another gadget leaves a session holding this one alone",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl, 100);
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);
    seedGadget(impl, 101);
    seedHook(impl, { gadgetId: 101 });

    impl.enableHookRecord(impl.storage.boundHooks.get(5));

    expect(restarts).toEqual([]);
    expect(() => impl.assertGatekeeperUsable(1)).not.toThrow();
    expect(impl.listObserverRequirements({ gadgetId: 100 })).toEqual([]);
    expect(impl.listObserverRequirements({ gadgetId: 101 }).map(
        (need: { gatekeeperId: number }) => need.gatekeeperId)).toEqual([1]);
  }));

  it("enabling a hook that names no gadget restarts a session holding any gadget",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl, 100);
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);
    seedGadget(impl, 101);
    seedHook(impl);

    // Neither the record nor a default gadget says where it delivers, so it reaches every
    // gadget, fail-closed, as its firings are attributed to the whole workspace.
    impl.enableHookRecord(impl.storage.boundHooks.get(5));

    expect(restarts).toHaveLength(1);
    expect(() => impl.assertGatekeeperUsable(1)).toThrow(/restarting/);
    for (let gadgetId of [100, 101]) {
      expect(impl.listObserverRequirements({ gadgetId }).map(
          (need: { gatekeeperId: number }) => need.gatekeeperId)).toEqual([1]);
    }
  }));

  it("hook delivery is refused while the connection is blocked pending the restart",
      () => withImpl(async (impl, restarts, instance) => {
    joinSession(impl, 100);
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);
    seedHook(impl, { gadgetId: 100 });

    // The enable is itself the widening that schedules the restart and marks the connection.
    impl.enableHookRecord(impl.storage.boundHooks.get(5));
    expect(restarts).toHaveLength(1);

    // The severed sessions stay live for the reset's delay, and the gatekeeper can fire the
    // just-armed hook immediately -- the inbound delivery route must refuse like every
    // client-reachable one, or the hook writes into a gadget those sessions still read.
    await expect(instance.startHook(5)).rejects.toThrow(/restarting/);
  }));

  it("a connection removed while its hook enable was in flight is not resurrected",
      () => withImpl(async (impl) => {
    seedGatekeeper(impl, 1);
    let disabled = 0;
    let releaseEnable!: () => void;
    let record = {
      id: 5, actionId: 999, gatekeeperId: 1, vendorId: "testvendor",
      controller: {
        enable: () => new Promise<void>(resolve => { releaseEnable = resolve; }),
        disable: async () => { disabled++; },
      },
      callback: {},
      description: { title: "Hook", description: "Delivers events" },
      enabled: false,
    };
    let hooks = new Map<number, object>([[5, record]]);
    impl.storage.boundHooks = {
      get: (id: number) => hooks.get(id),
      put: (r: { id: number }) => hooks.set(r.id, r),
      delete: (id: number) => hooks.delete(id),
      list: () => [...hooks.values()],
    };
    // A client interface over the real impl's hook flip, so enableHook's post-await call is the
    // real revalidation.
    let client = await openFakeOverseer(
        { boundHooks: impl.storage.boundHooks, actions: { get: () => undefined, put: () => {} } },
        {
          exports: { GatekeeperHookLoopback: ({ props }: { props: object }) => props },
          impl: { enableHookRecord: (r: object) => impl.enableHookRecord(r) },
        });

    let pending = client.enableHook(5);
    await new Promise(resolve => setTimeout(resolve, 0));
    // The gatekeeper-side enable is parked with the input gate open; the connection is removed
    // in that window. The teardown's snapshot sees enabled=false, so it sends no disable of its
    // own -- only the post-await revalidation stands between the captured record and a
    // resurrected enabled hook on a connection nobody can see (or ever be verified against).
    impl.removeGatekeeper(1);
    expect(impl.storage.boundHooks.get(5)).toBeUndefined();
    releaseEnable();

    await expect(pending).rejects.toThrow(/removed while/);
    expect(hooks.size).toBe(0);
    // The compensating gatekeeper-side disable is fired best-effort.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(disabled).toBe(1);
  }));

  it("a hook deleted while its disable was in flight is not resurrected as a zombie", async () => {
    let releaseDisable!: () => void;
    let record = {
      id: 5, actionId: 999, gatekeeperId: 1, vendorId: "testvendor",
      controller: { disable: () => new Promise<void>(resolve => { releaseDisable = resolve; }) },
      callback: {},
      description: { title: "Hook", description: "Delivers events" },
      enabled: true,
    };
    let hooks = new Map<number, object>([[5, record]]);
    let client = await openFakeOverseer({
      boundHooks: {
        get: (id: number) => hooks.get(id),
        put: (r: { id: number }) => hooks.set(r.id, r),
        delete: (id: number) => hooks.delete(id),
        list: () => [...hooks.values()],
      },
      actions: { get: () => undefined, put: () => {} },
    });

    let pending = client.disableHook(5);
    await new Promise(resolve => setTimeout(resolve, 0));
    // deleteHook/removeGatekeeper land while the gatekeeper-side disable is parked: deleting the
    // record is the authoritative kill, and the captured record must not undo it.
    hooks.delete(5);
    releaseDisable();
    await pending;

    expect(hooks.size).toBe(0);
  });

  it("removing a connection synchronously deletes its hooks",
      () => withImpl(async (impl, restarts, instance) => {
    seedGatekeeper(impl, 1);
    // A live controller stub can't be persisted through the test's real storage (functions don't
    // structured-clone), so this test fakes the collection.
    let disabled = 0;
    let record = {
      id: 5, actionId: 999, gatekeeperId: 1, vendorId: "testvendor",
      controller: { disable: async () => { disabled++; } },
      callback: {},
      description: { title: "Hook", description: "Delivers events" },
      enabled: true,
    };
    let hooks = new Map([[5, record]]);
    impl.storage.boundHooks = {
      get: (id: number) => hooks.get(id),
      put: (r: any) => hooks.set(r.id, r),
      delete: (id: number) => hooks.delete(id),
      list: () => hooks.values(),
    };

    impl.removeGatekeeper(1);

    // The record delete is the authoritative kill: delivery refuses even before (or without) the
    // gatekeeper-side disable landing, which is fired best-effort rather than awaited.
    expect(impl.storage.boundHooks.get(5)).toBeUndefined();
    await expect(instance.startHook(5)).rejects.toThrow(/deleted or disabled/);
    expect(disabled).toBe(1);
  }));
});

// An agent spawner's env is a reachability edge: once a gadget binds the spawner, anyone holding
// that gadget can spawn an agent seeded with the env's connections (connectToGadget ->
// spawn/spawnCallable), so those connections join the gadget's verification scope transitively --
// and binding the spawner is the widening moment, exactly like binding the connection itself.
describe("agent spawner envs widen the binding gadget's scope", () => {
  function seedSpawner(impl: any, id: number, env: Record<string, number>): void {
    impl.storage.gatekeepers.put({
      id,
      resourceTitle: `Spawner ${id}`,
      class: {} as any,
      creationSpec: { type: "agentSpawner", config: { displayName: "S", modelId: null } },
      bindings: Object.fromEntries(
          Object.entries(env).map(([name, target]) => [name, { target }])),
    });
  }

  it("explains each route to a requirement once, through spawners, nested gadgets, hooks and " +
      "history, without looping", () => withImpl(async (impl) => {
    seedGadget(impl, 100);
    seedGadget(impl, 101);
    for (let id of [1, 2, 3, 4, 5, 6]) seedGatekeeper(impl, id);
    seedSpawner(impl, 10, {SHARED: 1, SHARED_AGAIN: 1, ONLY_AGENT: 2});
    seedSpawner(impl, 11, {DESK: 101, SELF: 100});
    // A second edge to the same workpiece adds no route.
    impl.bindWorkpiece(100, "DIRECT", 1);
    impl.bindWorkpiece(100, "DIRECT_AGAIN", 1);
    impl.bindWorkpiece(100, "WORKER", 10);
    impl.bindWorkpiece(100, "LOOKUP", 11);
    impl.bindWorkpiece(100, "LOOKUP_AGAIN", 11);
    impl.bindWorkpiece(101, "DOCUMENTS", 3);
    seedGadgetHistory(impl, 101, 4);
    // History through a connection the gadget still binds adds no route: the binding lists it.
    seedGadgetHistory(impl, 101, 3);
    for (let id of [5, 6]) {
      impl.storage.boundHooks.put({
        id, actionId: 999, gatekeeperId: id, gadgetId: 101, enabled: id === 5,
        controller: {}, callback: {}, description: {title: "On update", description: "Private"},
      });
    }

    let worker = {type: "agentSpawner", id: 10, title: "Spawner 10"};
    let lookup = {type: "agentSpawner", id: 11, title: "Spawner 11"};
    let desk = {type: "gadget", id: 101, title: "G"};
    let hook = {type: "hook", id: 5, title: "On update"};
    let history = {type: "historicalRequirement"};
    expect(impl.listObserverRequirements({gadgetId: 100})).toEqual([
      expect.objectContaining({gatekeeperId: 1, paths: [[], [worker]]}),
      expect.objectContaining({gatekeeperId: 2, paths: [[worker]]}),
      expect.objectContaining({gatekeeperId: 3, paths: [[lookup, desk]]}),
      expect.objectContaining({gatekeeperId: 4, paths: [[lookup, desk, history]]}),
      expect.objectContaining({gatekeeperId: 5, paths: [[lookup, desk, hook]]}),
    ]);
    expect(impl.listObserverRequirements({gadgetId: 100, mode: "view"})).toEqual([]);
  }));

  it("binding a spawner restarts a connected use collaborator and quarantines its env targets",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl, 100);
    seedGatekeeper(impl, 1);
    seedSpawner(impl, 2, { DB: 1 });
    seedGadget(impl, 100);

    impl.bindWorkpiece(100, "SPAWN", 2);

    expect(restarts).toHaveLength(1);
    // The env target is what the widening exposed, so it is blocked until the reset lands; the
    // spawner itself is vendorless -- nobody is ever verified against it -- and stays usable.
    expect(() => impl.assertGatekeeperUsable(1)).toThrow(/restarting/);
    expect(() => impl.assertGatekeeperUsable(2)).not.toThrow();
  }));

  it("spawner-to-spawner env edges widen transitively",
      () => withImpl(async (impl, restarts) => {
    joinSession(impl, 100);
    seedGatekeeper(impl, 1);
    seedSpawner(impl, 2, { DB: 1 });
    seedSpawner(impl, 3, { INNER: 2 });
    seedGadget(impl, 100);

    // Binding the outer spawner reaches the connection through the inner one: the spawned agent's
    // env includes the inner spawner, whose own spawns seed from *its* env.
    impl.bindWorkpiece(100, "SPAWN", 3);

    expect(restarts).toHaveLength(1);
    expect(() => impl.assertGatekeeperUsable(1)).toThrow(/restarting/);
  }));

  it("binding a spawner whose env targets are already in scope widens nothing",
      () => withImpl(async (impl, restarts) => {
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);
    impl.bindWorkpiece(100, "DB", 1);  // nobody connected yet: no restart, no mark
    joinSession(impl, 100);
    seedSpawner(impl, 2, { DB: 1 });

    // The direct binding already put the connection in scope, so the live session was verified
    // against it and the spawner's env adds nothing new.
    impl.bindWorkpiece(100, "SPAWN", 2);

    expect(restarts).toEqual([]);
    expect(() => impl.assertGatekeeperUsable(1)).not.toThrow();
  }));

  it("a chat's binding into a bound spawner widens scope when accepted, not when proposed",
      () => withImpl(async (impl, restarts) => {
    seedSpawner(impl, 2, {});
    seedGadget(impl, 100);
    impl.bindWorkpiece(100, "SPAWN", 2);  // nobody connected yet: no restart, no mark
    joinSession(impl, 100);
    seedGatekeeper(impl, 1);
    impl.storage.chatMeta.put(
        { id: 1, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });

    // Proposed: no agent the spawner starts gets the binding yet.
    impl.addGadgetBinding(2, "DB", 1, 1);
    await impl.commitAgentStep(1, AGENT, [{ type: "message", message: "gave it the db" }], {
      changes: [],
      createdGadgets: [],
      addedBindings: [{ gadgetId: 2, name: "DB", target: 1 }],
      createdWorktrees: [],
      worktreeCommits: [],
    });
    expect(restarts).toEqual([]);
    expect(impl.proposedChangeWorkpieceIds(1, impl.storage.chatMeta.get(1))).toEqual([2]);

    expect(await impl.mergeChanges(1, USER_META, "owner-user-do"))
        .toEqual({ outcome: "merged" });

    expect(impl.storage.gatekeepers.get(2).bindings.DB).toEqual({ target: 1 });
    expect(restarts).toHaveLength(1);
    expect(() => impl.assertGatekeeperUsable(1)).toThrow(/restarting/);
  }));

  it("a gadget a bound spawner binds widens the binding gadget's scope with its own",
      () => withImpl(async (impl, restarts) => {
    seedGadget(impl, 100);
    seedGadget(impl, 101);
    seedSpawner(impl, 2, { DESK: 101 });
    impl.bindWorkpiece(100, "SPAWN", 2);  // nobody connected yet: no restart, no mark
    joinSession(impl, 100);
    seedGatekeeper(impl, 1);

    // An agent spawned through gadget 100 can drive gadget 101, so binding a connection into 101
    // widens what a session holding 100 reaches.
    impl.bindWorkpiece(101, "DB", 1);

    expect(restarts).toHaveLength(1);
    expect(() => impl.assertGatekeeperUsable(1)).toThrow(/restarting/);
    expect(impl.listObserverRequirements({ gadgetId: 100 }).map(
        (need: { gatekeeperId: number }) => need.gatekeeperId)).toEqual([1]);
  }));

  // A gadget a spawner newly exposes brings its recorded history -- and the connections it
  // was read through -- into the binding gadget's scope even when no connection is newly reachable,
  // so the binding gadget's live sessions must re-verify.
  it("binding a spawner that exposes another gadget's history restarts sessions holding the " +
      "binding gadget, though no connection is new", () => withImpl(async (impl, restarts) => {
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);
    seedGadget(impl, 101);
    // Both gadgets bind the connection, but 101 also read through it before, and through a
    // connection it no longer binds.
    impl.bindWorkpiece(100, "DB", 1);
    impl.bindWorkpiece(101, "DB", 1);
    seedGatekeeper(impl, 3);
    seedGadgetHistory(impl, 101, 1);
    seedGadgetHistory(impl, 101, 3);
    seedSpawner(impl, 2, { DESK: 101 });
    let leave = joinSession(impl, 100);

    impl.bindWorkpiece(100, "SPAWN", 2);

    expect(restarts).toHaveLength(1);
    // What reopening gadget 100 now demands: gadget 101's history on both connections.
    expect(impl.listObserverRequirements({ gadgetId: 100 })
        .map((need: { gatekeeperId: number }) => need.gatekeeperId)).toEqual([1, 3]);
    // The spawner is the newly exposed route to gadget 101, so it is blocked until the reset
    // lands; the connection reachable before stays usable.
    expect(() => impl.assertGatekeeperUsable(2)).toThrow(/restarting/);
    expect(() => impl.assertGatekeeperUsable(1)).not.toThrow();
    leave();
  }));

  it("a session holding only the exposed gadget is not severed for the binding gadget's widening",
      () => withImpl(async (impl, restarts) => {
    seedGadget(impl, 100);
    seedGadget(impl, 101);
    seedSpawner(impl, 2, { DESK: 101 });
    joinSession(impl, 101);

    impl.bindWorkpiece(100, "SPAWN", 2);

    expect(restarts).toEqual([]);
    expect(() => impl.assertGatekeeperUsable(2)).not.toThrow();
  }));

  it("a spawner session opened before the block starts no agent while it is blocked",
      () => withImpl(async (impl, restarts) => {
    seedGadget(impl, 100);
    seedGadget(impl, 101);
    seedSpawner(impl, 2, { DESK: 101 });
    impl.ownerId = "owner-user-id";
    impl.users = {
      idFromString: (id: string) => ({ toString: () => id }),
      get: () => ({
        getChatContext: async () => ({ profile: USER_META.profile }),
        // Best-effort bookkeeping the bind triggers for the owner.
        setGadgetLastActive: async () => {},
        syncWorkspaceListing: () => {},
      }),
    };
    // The queue the spawner's facet would wrap, minted while the spawner was still usable.
    impl.getGatekeeperFacet = async () => ({ startSession: (queue: unknown) => queue });
    let queue = await impl.openGatekeeperSession(
        2, await impl.getGatekeeperFacet(2), { from: "gadget", gadgetId: 100 });
    joinSession(impl, 100);

    impl.bindWorkpiece(100, "SPAWN", 2);

    expect(restarts).toHaveLength(1);
    await expect(queue.spawnAgent("Desk", "use the desk")).rejects.toThrow(/restarting/);
    expect([...impl.storage.chatMeta.list()]).toEqual([]);
  }));

  it("removing a gadget a spawner binds removes the spawner's bindings to it, and the " +
      "proposal of a chat that had one pending", () => withImpl(async (impl) => {
    seedGadget(impl, 100);
    seedSpawner(impl, 2, { DESK: 100 });
    impl.storage.chatMeta.put(
        { id: 1, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });
    let spawner = impl.storage.gatekeepers.get(2);
    spawner.bindings.AGAIN = { target: 100, pending: { chatId: 1 } };
    impl.storage.gatekeepers.put(spawner);
    let delivered: unknown[] = [];
    impl.storage.chatMeta.subscribe({
      add: () => {},
      update: (_old: unknown, next: unknown) => {
        delivered.push(impl.chatMetaForClient(next).proposedChangeWorkpieces);
      },
      remove: () => {},
    });

    await impl.removeWorkpiece(100);

    // Left behind, an edge would hold its name for good and fail every blueprint export.
    expect(impl.storage.gatekeepers.get(2).bindings).toEqual({});
    // The chat proposed the spawner only through its edge: it must stop offering accept/discard.
    expect(delivered.length).toBeGreaterThan(0);
    expect(delivered.at(-1)).toBeUndefined();
  }));
});

// Subscriptions are exports minted into a collaborator's session: a client can dispose the
// interface while retaining one, and it keeps delivering workspace data -- so each counts toward
// #hasCollaboratorSession for its own lifetime, like every other retained capability.
describe("subscriptions count as sessions", () => {
  it("a retained subscription from a build session holds the gate open",
      () => withImpl(async (impl, restarts) => {
    stubFacets(impl);
    // A collaborator's (non-owner) build session whose session counting is the real impl's.
    let client = await openFakeOverseer({ chatMeta: { list: () => [] } }, { impl: {
      ownerId: "real-owner-id",
      joinSession: (kind: string) => impl.joinSession(kind),
      subscribeToConsoleLogs: async () => new NativeRpcStub<{}>({ [Symbol.dispose]() {} } as any),
    } });
    let sub = await client.subscribeToConsoleLogs(
        new NativeRpcStub({ event: async () => {} } as any) as any);

    // Disposing the interface leaves the subscription live, still delivering workspace data.
    (client as any)[Symbol.dispose]();
    await impl.addGatekeeper({} as any, CONNECTION_SPEC);
    expect(restarts).toHaveLength(1);

    // Only once it too is gone does a widening find nothing to sever. (Stub disposal reaches the
    // wrapped target's disposer asynchronously, so let it settle.)
    (sub as any)[Symbol.dispose]();
    await new Promise(resolve => setTimeout(resolve, 0));
    await impl.addGatekeeper({} as any, CONNECTION_SPEC);
    expect(restarts).toHaveLength(1);
  }));

  it("a retained subscription from a use session holds the gate open",
      () => withImpl(async (impl, restarts) => {
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);
    let client = await openFakeOverseer({}, { role: "use", impl: {
      joinSession: (kind: string, gadgetId?: number) => impl.joinSession(kind, gadgetId),
      subscribeToWorkpieces: () => new NativeRpcStub<{}>({ [Symbol.dispose]() {} } as any),
    } });
    let sub = await client.subscribeToWorkpieces(
        new NativeRpcStub({ init: async () => {} } as any) as any);

    // The workspace shell holds no gadget, so a gadget's widening leaves it be; but a restart
    // that must sever every collaborator session (approving a resource's creation, which the
    // connection may already be bound for) still counts it.
    impl.traceAgentActionApproval = () => {};
    impl.getGatekeeperFacet = async () => ({
      applyCreation: async () => ({ class: {}, resourceUrl: "https://example.com/real" }),
    });
    let approveCreation = async (id: number) => {
      let record = {
        id, gatekeeperId: 1, type: "action", action: "create", state: "pending",
        caller: { from: "user" }, createdAt: new Date(0),
        description: { title: "Create", description: "Create", implementsRevert: false },
      };
      impl.storage.actions.put(record);
      await impl.applyPendingAction(record, { type: "user", id: "owner", name: "Owner" },
          { creator: {}, configuration: null });
    };
    (client as any)[Symbol.dispose]();
    impl.bindWorkpiece(100, "DB", 1);
    expect(restarts).toEqual([]);
    await approveCreation(1);
    expect(restarts).toHaveLength(1);

    // (Stub disposal reaches the wrapped target's disposer asynchronously, so let it settle.)
    (sub as any)[Symbol.dispose]();
    await new Promise(resolve => setTimeout(resolve, 0));
    await approveCreation(2);
    expect(restarts).toHaveLength(1);
  }));

  it("disposing a chat subscription that already tore down is a no-op", async () => {
    let unsubs: string[] = [];
    let client = await openFakeOverseer({
      chats: { subscribe() {}, unsubscribe: () => unsubs.push("chats") },
      chatMeta: { subscribe() {}, unsubscribe: () => unsubs.push("chatMeta") },
      chatChanges: { list: () => [] },
    }, { impl: {
      addChatSubscriber() {},
      removeChatSubscriber: () => unsubs.push("removeChatSubscriber"),
      streamGeneration: 1,
      logger: { debug() {} },
    } });

    // The failed generation delivery tears the subscription down before the client disposes it.
    // (onRpcBroken must exist on the mock: a native stub over a plain object forwards it.)
    using subscriber = new NativeRpcStub({
      onRpcBroken: () => {},
      streamGeneration: async () => { throw new Error("client gone"); },
    } as any);
    let sub = await client.subscribeToChat(subscriber as any);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(unsubs).toEqual(["chats", "chatMeta", "removeChatSubscriber"]);

    // The later dispose must not tear down (or dispose the subscriber) a second time. (Stub
    // disposal reaches the wrapped target's disposer asynchronously, so let it settle.)
    (sub as any)[Symbol.dispose]();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(unsubs).toEqual(["chats", "chatMeta", "removeChatSubscriber"]);
  });
});

// The raw gadget facet stub returned by connectToGadget() is a capability like any other export:
// a client can dispose every counted wrapper while retaining it, and it is the very stub a
// hook-enable widening's data flows through (the hook writes into the gadget it reads) -- so it
// counts toward #hasCollaboratorSession for its own lifetime.
describe("gadget facet stubs count as sessions", () => {
  it("a retained connectToGadget facet from a use session holds the gate open",
      () => withImpl(async (impl, restarts) => {
    seedGatekeeper(impl, 1);
    seedGadget(impl, 100);
    impl.getGadgetFacetFetcher = () => ({});
    // A real "use" client whose session counting and facet minting are the real impl's.
    let client = await openFakeOverseer({ gadgets: impl.storage.gadgets }, { role: "use", impl: {
      joinSession: (kind: string, gadgetId?: number) => impl.joinSession(kind, gadgetId),
      authorizeGadget: async () => true,
      getGadgetRecord: (id: number) => impl.getGadgetRecord(id),
      getGadgetFacet: (id: number, chatId?: number, joinAs?: string) =>
          impl.getGadgetFacet(id, chatId, joinAs),
      recordGadgetAnalytics: () => {},
      users: { idFromString: (id: string) => id,
               get: () => ({
                 id: { toString: () => "viewer-user-do" },
                 whoami: async () => ({ type: "user", id: "viewer", name: "Viewer" }),
                 recordSharedWorkspaceOpen: async () => {},
               }) },
    } });
    let child = await client.getGadget(100);
    let facet = await (child as any).connectToGadget();

    // With every wrapper disposed, the retained facet must keep counting on its own, or a
    // widening would find no session to sever while the stub kept reading gadget state.
    (client as any)[Symbol.dispose]();
    (child as any)[Symbol.dispose]();
    impl.bindWorkpiece(100, "DB", 1);
    expect(restarts).toHaveLength(1);

    // Only once the facet too is gone does a widening find nothing to sever. (Stub disposal
    // reaches the wrapped target's disposer asynchronously, so let it settle.)
    (facet as any)[Symbol.dispose]();
    await new Promise(resolve => setTimeout(resolve, 0));
    seedGatekeeper(impl, 2);
    impl.bindWorkpiece(100, "DB2", 2);
    expect(restarts).toHaveLength(1);
  }));
});

// Revoking access must sever the revoked collaborator's live sessions promptly: the restart is
// scheduled in the same synchronous step as the sharing mutation, never behind the best-effort
// cross-DO cleanup, which can stall or hang.
describe("revocation restart ordering", () => {
  let affected = [{
    profile: { type: "user", id: "carol", name: "Carol" }, addedBy: [],
    oldAccess: { role: "use", gadgetIds: [100] }, newAccess: null,
  }];
  let changed = { key: "key", linkId: "new-link", affected };
  // Each RPC that revokes access, with what its SharingManager method returns.
  it.each([
    ["removeCollaborator", affected, (client: Overseer) => client.removeCollaborator("carol", [])],
    ["revokeShareLink", affected, (client: Overseer) => client.revokeShareLink("link", [])],
    ["changeDefaultShareLink", changed,
      (client: Overseer) => client.changeDefaultShareLink("link", { gadgetId: 100 }, [])],
  ] as const)("%s acknowledges before cleanup can stall the restart", async (method, result, call) => {
    let restarts: string[] = [];
    let cleanup = Promise.withResolvers<void>();
    let background: Promise<unknown>[] = [];
    let client = await openFakeOverseer({}, { impl: {
      getSharingManager: async () => ({[method]: () => result}),
      ctx: {waitUntil: (work: Promise<unknown>) => { background.push(work); }},
      // Neither gatekeeper teardown nor User DO delivery can hold up the response.
      tearDownLostObservers: () => cleanup.promise,
      refreshAffectedCollaboratorListings: () => cleanup.promise,
      scheduleAccessRestart: (reason: string) => {
        restarts.push(reason);
        return Promise.resolve();
      },
    } });

    try {
      expect(await call(client)).toEqual(result);
      expect(restarts).toHaveLength(1);
      expect(background).toHaveLength(1);
    } finally {
      cleanup.resolve();
      await Promise.all(background);
    }
  });
});

// Every client-reachable route to a connection blocked pending a scope-widening restart is gated:
// the direct routes throw (getGatekeeperById/openSession, covered above; the slash-command invoke
// here), and the enumerating routes silently omit it until the reset lands.
describe("connections blocked pending restart", () => {
  // rpcPromise-style provider stub, as collectSlashCommands sees over RPC.
  function slashProvider(commandId: string) {
    return {
      getSlashCommandProvider: () => Object.assign(Promise.resolve({
        list: async () => [{ id: commandId, name: commandId, description: "d" }],
        [Symbol.dispose]() {},
      }), { [Symbol.dispose]() {} }),
    };
  }

  it("a blocked connection's slash-command invoke is refused",
      () => withImpl(async (impl) => {
    joinSession(impl);
    impl.getGatekeeperFacet = () => ({
      describe: async () =>
          ({ title: "Test", url: "https://example.com/new", hasSlashCommands: true }),
    });
    let added = await impl.addGatekeeper({} as any, CONNECTION_SPEC);
    let id = await added.getId();
    impl.storage.chatMeta.put(
        { id: 1, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });

    // The id is client-supplied: without the gate this would read the connection and mint an
    // observation on behalf of a session the reset is about to sever.
    await expect(impl.sendChatMessage(
        { id: { toString: () => "user-do" } } as any, USER_META as any, 1,
        { id: { gatekeeperId: id, commandId: "deploy" }, args: "" } as any))
        .rejects.toThrow(/restarting/);
  }));

  it("a blocked connection's slash commands are omitted from the listing",
      () => withImpl(async (impl) => {
    joinSession(impl);
    impl.env = { BLUEPRINTS: { get: async () => null } };
    impl.storage.gatekeepers.put({
      id: 1, resourceTitle: "Usable", class: {} as any, hasSlashCommands: true,
      creationSpec: {
        type: "gatekeeper", vendorId: "testvendor",
        resourceUrl: "https://example.com/1", typeUrlPattern: "https://*",
      },
    });
    impl.getGatekeeperFacet = async (id: number) => ({
      describe: async () =>
          ({ title: "Test", url: "https://example.com/new", hasSlashCommands: true }),
      ...slashProvider(id === 1 ? "usable" : "blocked"),
    });
    let added = await impl.addGatekeeper({} as any, CONNECTION_SPEC);
    await added.getId();

    let names = (await impl.listSlashCommands()).map((choice: any) => choice.name);
    expect(names).toContain("usable");
    expect(names).not.toContain("blocked");
  }));

  it("usable ambient catalogs retry and refresh while blocked connections stay skipped",
      () => withImpl(async (impl) => {
    joinSession(impl);
    let catalogLoads: number[] = [];
    let catalogAttempt = 0;
    impl.getGatekeeperFacet = (id: number) => ({
      describe: async () =>
          ({ title: `T${id}`, url: "https://example.com", suggestedBindingName: "RES" }),
      getAgentCatalog: async () => {
        catalogLoads.push(id);
        if (++catalogAttempt === 1) throw new Error("transient catalog failure");
        return {
          entries: [{
            id: `entry-${catalogAttempt}`,
            title: `Entry ${catalogAttempt}`,
            description: "test",
          }],
        };
      },
    });
    seedGatekeeper(impl, 1);
    let usable = impl.storage.gatekeepers.get(1);
    usable.resourceTitle = "Usable";
    usable.creationSpec = { type: "ambient", vendorId: "v1" };
    impl.storage.gatekeepers.put(usable);
    let added = await impl.addGatekeeper(
        usable.class, { type: "ambient", vendorId: "v2" });
    let blockedId = await added.getId();
    impl.storage.chatMeta.put(
        { id: 1, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });

    let prepare = (): Promise<SeedBindingInfo[]> => impl.prepareChatBindings(1, []);
    let failed = await prepare();
    let recovered = await prepare();
    let refreshed = await prepare();

    expect(catalogLoads).toEqual([1, 1, 1]);
    for (let seeds of [failed, recovered, refreshed]) {
      expect(seeds.some(seed => seed.target === blockedId)).toBe(false);
    }
    expect(failed.find(seed => seed.target === 1)?.catalog).toBeNull();
    expect(recovered.find(seed => seed.target === 1)?.catalog?.entries[0]?.id).toBe("entry-2");
    expect(refreshed.find(seed => seed.target === 1)?.catalog?.entries[0]?.id).toBe("entry-3");
  }));
});

describe("ambient catalogs", () => {
  it("a connection that answers null is not asked again, in any chat",
      () => withImpl(async (impl) => {
    let catalogLoads: number[] = [];
    impl.getGatekeeperFacet = (id: number) => ({
      describe: async () =>
          ({ title: `T${id}`, url: "https://example.com", suggestedBindingName: `RES${id}` }),
      getAgentCatalog: async () => {
        catalogLoads.push(id);
        return id === 1 ? { entries: [] } : null;
      },
    });
    for (let id of [1, 2]) {
      seedGatekeeper(impl, id);
      let record = impl.storage.gatekeepers.get(id);
      record.creationSpec = { type: "ambient", vendorId: `v${id}` };
      impl.storage.gatekeepers.put(record);
    }
    for (let chatId of [1, 2]) {
      impl.storage.chatMeta.put(
          { id: chatId, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(chatId) });
    }

    await impl.prepareChatBindings(1, []);
    await impl.prepareChatBindings(1, []);
    let other: SeedBindingInfo[] = await impl.prepareChatBindings(2, []);

    // An empty catalog is asked for every time; null is remembered for the connection.
    expect(catalogLoads).toEqual([1, 2, 1, 1]);
    expect(other.find(seed => seed.target === 1)?.catalog).toEqual({ entries: [] });
    expect(other.find(seed => seed.target === 2)?.catalog).toBeNull();
  }));
});

describe("ambient resources a chat gains", () => {
  it("join a regular chat under a name free in its scope, never a spawned chat's env",
      () => withImpl(async (impl) => {
    impl.getGatekeeperFacet = (id: number) => ({
      describe: async () =>
          ({ title: `T${id}`, url: "https://example.com", suggestedBindingName: "RES" }),
      getAgentCatalog: async () => null,
    });
    let addAmbient = (id: number) => {
      seedGatekeeper(impl, id);
      let record = impl.storage.gatekeepers.get(id);
      record.creationSpec = { type: "ambient", vendorId: `v${id}` };
      impl.storage.gatekeepers.put(record);
    };
    addAmbient(1);
    for (let chatId of [1, 2]) {
      impl.storage.chatMeta.put(
          { id: chatId, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(chatId) });
    }
    impl.storage.chatContext.put({
      chatId: 2, spawnerConfig: { displayName: "Spawner", modelId: "m", env: {} }, bindings: {},
    });
    await impl.prepareChatBindings(1, []);
    await impl.prepareChatBindings(2, []);

    // The owner turns on another ambient gatekeeper after the user pasted a resource that the chat
    // named RES_2.
    addAmbient(3);
    let pasted = {
      type: "message", sequence: 3, capsules: [{ gatekeeperId: 9, bindingName: "RES_2" }],
    };
    let seeds: SeedBindingInfo[] = await impl.prepareChatBindings(1, [pasted]);
    await impl.prepareChatBindings(2, []);

    expect(impl.getChatAgentContext(1).bindings).toEqual({ RES: 1, RES_3: 3 });
    expect(seeds.find(seed => seed.target === 3)).toMatchObject({ name: "RES_3", catalog: null });
    expect(impl.getChatAgentContext(2).bindings).toEqual({});
  }));
});

// ---------------------------------------------------------------------------------------------
// Property: what an owner does to a workspace while collaborators have it open. fast-check
// generates a sequence of steps -- create a connection (one that needs an account, an AI model, or
// an agent spawner over existing workpieces), remove one, bind one into a gadget from the
// Connections tab (for good, or as the open chat's proposal), rename or remove a binding the tab
// lists, accept a chat's changes, a gadget binding a hook and the owner enabling, disabling or
// deleting it, a collaborator opening or closing the workspace ("build") or one gadget ("use") --
// and replays it through the owner's real client interface. After every step:
// - each gadget lists the model's bindings, with no chat open and with each, and opening the
//   workspace or a gadget demands the model's scope;
// - a restart was scheduled exactly if a session open across the step gained scope;
// - if one was, nothing a session gained is reachable through connections still usable; if none
//   was, every connection is usable.
//
// The model keeps only what the steps did, and takes scope from docs/observers.md ("Restarting
// when verification scope widens") rather than from #gadgetReach. A "build" session answers for
// every connection that needs an account. A "use" session answers for what its gadget reaches:
// what the gadget binds, the connection of each enabled hook that wakes it, and whatever an agent
// spawner so reached binds in turn, other gadgets included. A chat's proposal reaches nothing
// until accepted. A widening that goes unnoticed leaves a collaborator holding access nobody
// verified them for; a restart for nothing disconnects everyone.
//
// A restart destroys the workspace object, and with it the sessions and the blocks on what they
// gained. The recorder cannot, so the replay carries on in a fresh workspace that the same steps
// rebuild with nobody connected. Scenarios a seed might miss are pinned as `examples`.

const GADGETS: WorkpieceId[] = [100, 101];
const CHATS = [1, 2];
const MODEL_SPEC = { type: "aiModel", modelId: "m", provider: "anthropic", modelName: "claude" };

// `gadget` indexes GADGETS; `chat` is 0 with no chat open, else an index into CHATS plus one;
// `holds` is a gadget's index, or GADGETS.length for the workspace. Every other number picks,
// modulo the count, from what exists when the step runs, in creation order: `connection` among
// the connections (a hook's, among those that need an account), `env` among the gadgets and then
// the connections, `edge` among the bindings the tab lists, `hook` and `session` among those.
type Step =
  | { kind: "connect"; as: "account" | "model" }
  | { kind: "connect"; as: "spawner"; env: number[] }
  | { kind: "remove"; connection: number }
  | { kind: "bind"; gadget: number; connection: number; chat: number }
  | { kind: "unbind" | "rename"; gadget: number; edge: number; chat: number }
  | { kind: "accept"; chat: number }
  | { kind: "hook"; connection: number; gadget: number }
  | { kind: "enableHook" | "disableHook" | "deleteHook"; hook: number }
  | { kind: "join"; holds: number }
  | { kind: "leave"; session: number };

// One binding in the model; `chat` while it is still that chat's proposal.
type Edge = { name: string; target: WorkpieceId; chat?: number };

class ScopeModel {
  connections = new Map<WorkpieceId, "account" | "model" | "spawner">();
  /** What each gadget and each agent spawner binds. */
  edges = new Map<WorkpieceId, Edge[]>(GADGETS.map(id => [id, []]));
  hooks = new Map<number, { connection: WorkpieceId; gadget: WorkpieceId; enabled: boolean }>();
  /** Open collaborator sessions, by what each holds: the workspace, or one gadget. */
  sessions: { holds: "build" | WorkpieceId; leave: () => void }[] = [];

  accounts(): WorkpieceId[] {
    return [...this.connections].filter(([, kind]) => kind === "account").map(([id]) => id);
  }

  /** The gadget's bindings as the Connections tab lists them with `chat` open. */
  listed(gadget: WorkpieceId, chat?: number): Edge[] {
    return this.edges.get(gadget)!.filter(edge => edge.chat === undefined || edge.chat === chat);
  }

  /**
   * What a session holding `holds` answers for: connections that need an account and, for a
   * gadget, the gadgets it reaches. `usable` leaves out connections that refuse every caller.
   */
  scope(holds: "build" | WorkpieceId, usable = (_id: WorkpieceId) => true): Set<WorkpieceId> {
    if (holds === "build") return new Set(this.accounts().filter(usable));
    let reached = new Set<WorkpieceId>();
    let reach = (id: WorkpieceId) => {
      if (reached.has(id) || (this.connections.has(id) && !usable(id))) return;
      reached.add(id);
      for (let edge of this.edges.get(id) ?? []) if (edge.chat === undefined) reach(edge.target);
      for (let hook of this.hooks.values()) {
        if (hook.enabled && hook.gadget === id) reach(hook.connection);
      }
    };
    reach(holds);
    return new Set([...reached].filter(id => GADGETS.includes(id) || this.accounts().includes(id)));
  }
}

function pick<T>(list: T[], index: number): T | undefined {
  return list.length === 0 ? undefined : list[index % list.length];
}

// Replays `steps`. Those before `from` rebuild what a restart left behind, with nobody connected.
async function replayOwnerSteps(steps: Step[], from = 0): Promise<void> {
  let restartedAt: number | undefined;
  await withImpl(async (impl, restarts, instance) => {
    // The owner's user DO, and the gatekeepers behind connections and hooks, faked.
    let user = {
      id: "owner-user",
      whoami: async () => USER_META.profile,
      getChatContext: async () => USER_META,
      getGatekeeperClassFor: async () =>
          ({ class: {}, vendorId: "testvendor", typeUrlPattern: "https://*" }),
      setWorkspaceLastActive: async () => {},
      messageArrived: async () => {},
    };
    impl.ownerId = user.id;
    impl.users = { idFromString: (id: string) => id, get: () => user };
    impl.ensureAmbientCapsules = async () => {};
    impl.markListingDirty = () => {};
    impl.getGatekeeperFacet = () => ({
      describe: async () =>
          ({ title: "Test", url: "https://example.com/new", suggestedBindingName: "RES" }),
    });
    // A live hook controller can't be persisted through the real storage, as above.
    let controller = { enable: async () => {}, disable: async () => {} };
    // Records are copied in and out, as real storage does: a change takes a put() to persist.
    let hookRecords = new Map<number, { id: number }>();
    impl.storage.boundHooks = {
      get: (id: number) => { let record = hookRecords.get(id); return record && { ...record }; },
      put: (record: { id: number }) => hookRecords.set(record.id, { ...record }),
      delete: (id: number) => hookRecords.delete(id),
      list: () => [...hookRecords.values()].map(record => ({ ...record })),
    };
    for (let id of GADGETS) seedGadget(impl, id);
    for (let id of CHATS) {
      impl.storage.chatMeta.put(
          { id, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(id) });
    }
    using notifyClosed = new NativeRpcStub<() => void>(() => {});
    // (The interface open() returns is disposable, which the Overseer type does not say.)
    using owner = await instance.open(user.id, OWNER, notifyClosed) as Overseer & Disposable;
    let gadgets = new Map<WorkpieceId, Awaited<ReturnType<typeof owner.getGadget>>>();
    for (let id of GADGETS) gadgets.set(id, await owner.getGadget(id));
    // Each connection's capability, as its creation returned it.
    let created = new Map<WorkpieceId, { remove(): PromiseLike<void> }>();

    let model = new ScopeModel();
    let usable = (id: WorkpieceId): boolean => impl.gatekeeperUsable(id);
    let needs = (grant: "workspace" | { gadgetId: WorkpieceId }): WorkpieceId[] =>
        impl.listObserverRequirements(grant)
            .map((need: { gatekeeperId: WorkpieceId }) => need.gatekeeperId)
            .toSorted((a: WorkpieceId, b: WorkpieceId) => a - b);
    let byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

    for (let [index, step] of steps.entries()) {
      let label = `step ${index} (${step.kind})`;
      let before = new Map(model.sessions.map(session => [session, model.scope(session.holds)]));
      let chat = "chat" in step ? CHATS[step.chat - 1] : undefined;
      switch (step.kind) {
        case "connect": {
          let env = Object.fromEntries((step.as === "spawner" ? step.env : []).map((choice, i) =>
              [`E${i}`, pick([...GADGETS, ...model.connections.keys()], choice)!]));
          let client = step.as === "account"
              ? await owner.newGatekeeper(1, "https://example.com/doc")
              : step.as === "spawner"
              ? await owner.newAgentSpawnerGatekeeper({ displayName: "Spawner", modelId: null, env })
              // (The model gatekeeper's entrypoint is not among the test Worker's exports.)
              : await impl.addGatekeeper({}, MODEL_SPEC, user.id);
          let id = await client.getId();
          created.set(id, client);
          model.connections.set(id, step.as);
          model.edges.set(id, Object.entries(env).map(([name, target]) => ({ name, target })));
          break;
        }
        case "remove": {
          let id = pick([...model.connections.keys()], step.connection);
          if (id === undefined) break;
          await created.get(id)!.remove();
          model.connections.delete(id);
          model.edges.delete(id);
          for (let [holder, edges] of model.edges) {
            model.edges.set(holder, edges.filter(edge => edge.target !== id));
          }
          for (let [hookId, hook] of model.hooks) {
            if (hook.connection === id) model.hooks.delete(hookId);
          }
          break;
        }
        case "bind": {
          let gadget = GADGETS[step.gadget], edges = model.edges.get(gadget)!;
          let target = pick([...model.connections.keys()], step.connection);
          if (target === undefined) break;
          let name = await gadgets.get(gadget)!.bindWithSuggestedName(target, chat);
          let bound = model.listed(gadget, chat).filter(edge => edge.target === target);
          if (bound.length > 0) {
            expect(bound.map(edge => edge.name), `${label}: its names here already`).toContain(name);
          } else {
            expect(edges.map(edge => edge.name), `${label}: names in use`).not.toContain(name);
            edges.push({ name, target, ...chat === undefined ? {} : { chat } });
          }
          break;
        }
        case "unbind": case "rename": {
          let gadget = GADGETS[step.gadget], edges = model.edges.get(gadget)!;
          let edge = pick(model.listed(gadget, chat), step.edge);
          if (!edge) break;
          if (step.kind === "unbind") {
            await gadgets.get(gadget)!.unbind(edge.name);
            edges.splice(edges.indexOf(edge), 1);
          } else {
            await gadgets.get(gadget)!.renameBinding(edge.name, edge.name = `B${index}`);
          }
          break;
        }
        case "accept": {
          expect(await owner.mergeChanges(chat!), label).toEqual({ outcome: "merged" });
          for (let edges of model.edges.values()) {
            for (let edge of edges) if (edge.chat === chat) delete edge.chat;
          }
          break;
        }
        case "hook": {
          let gadget = GADGETS[step.gadget], connection = pick(model.accounts(), step.connection);
          if (connection === undefined) break;
          let id: number = impl.storage.nextHookId.get();
          await impl.bindHook(connection, controller, {},
              { title: "Hook", description: "Delivers events" }, { from: "gadget", gadgetId: gadget });
          model.hooks.set(id, { connection, gadget, enabled: false });
          break;
        }
        case "enableHook": case "disableHook": case "deleteHook": {
          let id = pick([...model.hooks.keys()], step.hook);
          if (id === undefined) break;
          await owner[step.kind](id);
          if (step.kind === "deleteHook") model.hooks.delete(id);
          else model.hooks.get(id)!.enabled = step.kind === "enableHook";
          break;
        }
        case "join": {
          if (index < from) break;
          let holds = step.holds < GADGETS.length ? GADGETS[step.holds] : "build" as const;
          // A "use" collaborator also holds the workspace shell, which answers for nothing.
          let leaves: (() => void)[] = holds === "build"
              ? [joinSession(impl)] : [impl.joinSession("use"), joinSession(impl, holds)];
          model.sessions.push({ holds, leave: () => leaves.forEach(leave => leave()) });
          break;
        }
        case "leave": {
          let session = pick(model.sessions, step.session);
          if (!session) break;
          session.leave();
          model.sessions.splice(model.sessions.indexOf(session), 1);
          break;
        }
      }

      expect(needs("workspace"), `${label}: what opening the workspace demands`)
          .toEqual(model.accounts());
      for (let [id, client] of gadgets) {
        expect(needs({ gadgetId: id }), `${label}: what opening gadget ${id} demands`)
            .toEqual(model.accounts().filter(account => model.scope(id).has(account)));
        for (let open of [undefined, ...CHATS]) {
          let listed = await client.listBindings(open);
          expect(listed.map(({ name, target, chatId }) => ({ name, target, chat: chatId }))
              .toSorted(byName), `${label}: gadget ${id}'s bindings with chat ${open} open`)
              .toEqual(model.listed(id, open).toSorted(byName));
        }
      }

      // What the sessions open across the step gained, among what `reachable` connections reach.
      let gained = (reachable?: (id: WorkpieceId) => boolean) => [...before]
          .filter(([session]) => model.sessions.includes(session))
          .flatMap(([session, scope]) =>
              [...model.scope(session.holds, reachable)].filter(id => !scope.has(id)));
      let widened = gained().length > 0;
      expect(restarts.length, `${label}: restarts scheduled`).toBe(widened ? 1 : 0);
      expect(gained(usable), `${label}: gained and still reachable`).toEqual([]);
      if (widened) {
        restartedAt = index;
        return;
      }
      expect([...model.connections.keys()].filter(id => !usable(id)), `${label}: unusable`)
          .toEqual([]);
    }
  });
  if (restartedAt !== undefined) await replayOwnerSteps(steps, restartedAt + 1);
}

describe("scope widening property", () => {
  const BUILD = GADGETS.length;
  const of = <T extends string>(...values: T[]) => fc.constantFrom(...values);
  const choice = fc.nat({ max: 15 });
  const gadget = fc.nat({ max: GADGETS.length - 1 });
  // Most bindings are made with no chat open, and most collaborators hold a gadget.
  const chat = fc.constantFrom(0, 0, 1, 2);
  const holds = fc.constantFrom(0, 0, 1, 1, BUILD);
  const step: fc.Arbitrary<Step> = fc.oneof(
    { weight: 3, arbitrary: fc.record({
      kind: of("connect"), as: of("account", "account", "model") }) },
    { weight: 2, arbitrary: fc.record({
      kind: of("connect"), as: of("spawner"), env: fc.array(choice, { maxLength: 2 }) }) },
    { weight: 1, arbitrary: fc.record({ kind: of("remove"), connection: choice }) },
    { weight: 6, arbitrary: fc.record({ kind: of("bind"), gadget, connection: choice, chat }) },
    { weight: 2, arbitrary: fc.record({ kind: of("unbind", "rename"), gadget, edge: choice, chat }) },
    { weight: 3, arbitrary: fc.record({ kind: of("accept"), chat: fc.constantFrom(1, 2) }) },
    { weight: 2, arbitrary: fc.record({ kind: of("hook"), connection: choice, gadget }) },
    { weight: 3, arbitrary: fc.record({
      kind: of("enableHook", "enableHook", "disableHook", "deleteHook"), hook: choice }) },
    { weight: 4, arbitrary: fc.record({ kind: of("join"), holds }) },
    { weight: 1, arbitrary: fc.record({ kind: of("leave"), session: choice }) },
  );

  // Each comment marks a step that severs whoever is connected.
  const examples: [Step[]][] = [
    // A connection that needs an account severs a "build" collaborator when it is created, and a
    // gadget's holder when it is bound there. An AI model severs nobody.
    [[
      { kind: "join", holds: 0 }, { kind: "connect", as: "account" }, { kind: "join", holds: BUILD },
      { kind: "connect", as: "model" }, { kind: "bind", gadget: 0, connection: 1, chat: 0 },
      { kind: "connect", as: "account" },  // severs
      { kind: "join", holds: BUILD }, { kind: "join", holds: 1 },
      { kind: "bind", gadget: 0, connection: 0, chat: 0 },
      { kind: "bind", gadget: 1, connection: 0, chat: 0 },  // severs
    ]],
    // A chat's proposal severs nobody until that chat is accepted. A second name for a connection
    // the gadget reaches widens nothing; binding it again once both are gone does.
    [[
      { kind: "connect", as: "account" }, { kind: "join", holds: 0 },
      { kind: "bind", gadget: 0, connection: 0, chat: 1 },
      { kind: "bind", gadget: 0, connection: 0, chat: 2 },
      { kind: "rename", gadget: 0, edge: 0, chat: 1 },
      { kind: "accept", chat: 1 },  // severs
      { kind: "join", holds: 0 }, { kind: "accept", chat: 2 },
      { kind: "unbind", gadget: 0, edge: 0, chat: 0 }, { kind: "unbind", gadget: 0, edge: 0, chat: 0 },
      { kind: "bind", gadget: 0, connection: 0, chat: 0 },  // severs
    ]],
    // A hook widens the gadget it wakes whenever it is enabled, unless the gadget binds its
    // connection already.
    [[
      { kind: "connect", as: "account" }, { kind: "connect", as: "account" },
      { kind: "bind", gadget: 0, connection: 0, chat: 0 },
      { kind: "hook", connection: 0, gadget: 0 }, { kind: "hook", connection: 1, gadget: 0 },
      { kind: "join", holds: 0 }, { kind: "join", holds: 1 }, { kind: "enableHook", hook: 0 },
      { kind: "enableHook", hook: 1 },  // severs
      { kind: "join", holds: 0 }, { kind: "disableHook", hook: 1 },
      { kind: "enableHook", hook: 1 },  // severs
    ]],
    // A spawner bound into gadget 0 hands its holders gadget 1. That alone severs them, though no
    // connection is new, and from then on so does what gadget 1 gains: a binding, a hook and,
    // once a second spawner hands gadget 1's holders gadget 0 in turn, what gadget 0 gains.
    [[
      { kind: "connect", as: "spawner", env: [1] }, { kind: "connect", as: "account" },
      { kind: "connect", as: "account" }, { kind: "hook", connection: 1, gadget: 1 },
      { kind: "join", holds: 0 }, { kind: "join", holds: 1 },
      { kind: "bind", gadget: 0, connection: 0, chat: 0 },  // severs
      { kind: "join", holds: 0 },
      { kind: "bind", gadget: 1, connection: 1, chat: 0 },  // severs
      { kind: "join", holds: 0 },
      { kind: "enableHook", hook: 0 },  // severs
      { kind: "connect", as: "spawner", env: [0] },
      { kind: "bind", gadget: 1, connection: 3, chat: 0 }, { kind: "connect", as: "account" },
      { kind: "join", holds: 1 },
      { kind: "bind", gadget: 0, connection: 4, chat: 0 },  // severs
    ]],
  ];

  it("restarts exactly when an open session's scope widens, and blocks what it gained", async () => {
    await fc.assert(
        fc.asyncProperty(
            fc.array(step, { minLength: 1, maxLength: 30, size: "medium" }),
            steps => replayOwnerSteps(steps)),
        { ...PROPERTY_RUN_OPTIONS, numRuns: 200, examples });
  // Longer than the options' time limit, so a failure reports its shrunk case, not a timeout.
  }, 120_000);
});
