// Kernel-owned observer requirements (observer-ledger.ts), decided per observation. A read that
// reports ObservationDescription.subresources is checked against every collaborator who can see
// its context and holds a live session, through the connection's own verifyObserverAccess()
// handed each observer's verifier -- failing closed on every malformed or failed answer -- and is
// then recorded as a requirement. A read omitting them is checked by nothing here: the
// gatekeeper's addObserver() and excludeObservers cover it, as they always have. Admission is
// additive: every in-scope connection's addObserver(), plus its verifyObserverAccess() for the
// requirements recorded through it that the collaborator's role reaches.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding, like
// observer-verification-failure.test.ts); gatekeeper facets, User DOs, verifiers, and the sharing
// graph are the fakes.

import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import {
  ACCESS_CONFIRMATION_ERROR_CODES, ADMIN_CONNECTION_ID, createAccessConfirmationError,
  getAccessConfirmationErrorCode,
  type CollaboratorAccess, type CollaboratorGrant,
} from "@gadgets/workshop-shared/api";
import type {
  ObservationAuthorizer, ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { OverseerDurableObject } from "../src/overseer.js";
import { SharingOpen } from "../src/sharing-metrics.js";
import {
  observerContextOf, type GatekeeperCaller, type GatekeeperRecord, type ObserverContext,
} from "../src/storage-schema/overseer-storage.js";
import { openFakeOverseer } from "./fixtures.js";
import { migrateToChatIndexes } from "../src/storage-schema/overseer-migrations.js";
import type { BoundHookRecord, ObserverRecord } from "../src/storage-schema/overseer-storage.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const CONN = 2;
const GADGET = 100;
const WORKSPACE: ObserverContext = { type: "workspace" };
const chat = (chatId: number): ObserverContext => ({ type: "chat", chatId });
const gadget = (gadgetId: number): ObserverContext => ({ type: "gadget", gadgetId });

type ObserverImpl = OverseerDurableObject["impl"];
// Facet factories are replaced in these tests, so the stored gatekeeper class is never invoked.
const fakeGatekeeperClass = {} as unknown as GatekeeperRecord["class"];

type Check = { profileId: string, ids: string[] };

// A vendor's verifier for one account: answers which of `ids` it cannot read, through a
// vendor-specific method only its gatekeeper calls.
type VendorVerifier = { deniedSubresources(ids: string[]): Promise<string[]> };
type ObserverToCheck = { id: string, verifier: VendorVerifier };
type VerifyObserverAccess = (observers: ObserverToCheck[], ids: string[]) => unknown;

// A profile's effective access. "use" is shorthand for holding GADGET alone.
type Access = "build" | "use" | CollaboratorAccess;

function effectiveAccess(access: Access): CollaboratorAccess {
  return access === "build" ? { role: "build" }
      : access === "use" ? { role: "use", gadgetIds: [GADGET] } : access;
}

// The account each choice of `record` names.
function accountIds(record: ObserverRecord | undefined): { [gatekeeperId: number]: number } {
  return Object.fromEntries(
      Object.entries(record?.accountChoices ?? {}).map(([id, choice]) => [id, choice.accountId]));
}

// What ensureObserver verifies a profile holding the "build"/"use" shorthand for.
function grantOf(role: "build" | "use"): CollaboratorGrant {
  return role === "build" ? "workspace" : { gadgetId: GADGET };
}

// One test's fakes: who holds which access, what each profile's verifier answers, and what was
// asked of them.
type World = {
  impl: any;
  instance: OverseerDurableObject;
  roles: Map<string, Access>;
  // Per profile: the whole verifier, or an Error its User DO's getVerifier() throws.
  verifiers: Map<string, unknown>;
  checks: Check[];
  // Restarts the workspace scheduled. Recorded instead of run: a real one aborts this DO, so a
  // test that needs the restart itself aborts the DO and opens it again.
  restarts: string[];
  clientUser(profileId: string): any;
  // Collaborators holding no live session (everyone else holds one).
  offline: Set<string>;
  // What their sessions can open (see LiveSessionScope), where it is not "all".
  holding: Map<string, number[]>;
};

// `answer` gives the denied IDs from `ids`.
function observerVerifier(world: () => World, profileId: string,
                          answer: (ids: string[]) => string[] | Promise<string[]> = () => []):
    VendorVerifier {
  return {
    deniedSubresources: async (ids: string[]) => {
      world().checks.push({ profileId, ids });
      return await answer(ids);
    },
  };
}

// A connection's verifyObserverAccess(): asks every observer's own verifier at once, and allows
// each one whose verifier denies none of `ids`.
async function verifyEachObserver(observers: ObserverToCheck[], ids: string[]) {
  let denied = await Promise.all(
      observers.map(observer => observer.verifier.deniedSubresources(ids)));
  return {
    allowedObserverIds: observers.filter((_, i) => denied[i].length === 0)
        .map(observer => observer.id),
  };
}

// `ids` followed by a hole.
function sparseIds(ids: string[]): string[] {
  let sparse = [...ids];
  sparse.length++;
  return sparse;
}

// Answers a connection's verifyObserverAccess() may give that must refuse every observer in the
// call (null: the connection lacks the method).
const refusingAnswers: [string, VerifyObserverAccess | null][] = [
  ["an omitted observer", () => ({ allowedObserverIds: [] })],
  ["missing allowed IDs", () => ({})],
  ["non-array allowed IDs", observers => ({ allowedObserverIds: observers[0].id })],
  ["sparse allowed IDs",
    observers => ({ allowedObserverIds: sparseIds(observers.map(observer => observer.id)) })],
  ["non-string allowed IDs",
    observers => ({ allowedObserverIds: [...observers.map(observer => observer.id), false] })],
  ["an allowed ID that was not asked about",
    observers => ({ allowedObserverIds: [...observers.map(observer => observer.id), "obs-x"] })],
  ["an unwrapped array", observers => observers.map(observer => observer.id)],
  ["a missing method", null],
  ["a failed check", () => { throw new Error("provider down"); }],
];

let doCounter = 0;

async function inOverseer(name: string, fn: (world: World) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(name);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    // (Bracket access reaches the private field with its real type.)
    let impl = instance["impl"];
    impl.ownerProfileId = "owner";
    let world: World = {
      impl,
      instance,
      roles: new Map(),
      verifiers: new Map(),
      checks: [],
      restarts: [],
      offline: new Set(),
      holding: new Map(),
      clientUser: (profileId: string) => ({
        getVerifier: async () => {
          let verifier = world.verifiers.get(profileId);
          if (verifier instanceof Error) throw verifier;
          return verifier ?? observerVerifier(() => world, profileId);
        },
        describeConnectedAccount: async () => null,
        listProvidedAccounts: async () => [],
      }),
    };
    world.impl.scheduleAccessRestart = async (reason: string) => { world.restarts.push(reason); };
    // Every collaborator the test names, by role or observer record, is online unless marked not.
    world.impl.liveCollaborators = () => new Map([...new Set([
      ...world.roles.keys(),
      ...Array.from(world.impl.storage.observers.list(), (record: { profileId: string }) => record.profileId),
    ])].filter(profileId => !world.offline.has(profileId))
        .map(profileId => [profileId, world.holding.get(profileId) ?? "all"]));
    fakeFacets(world.impl);
    world.impl.getSharingManager = async () => ({
      getEffectiveAccess: (id: string) => {
        if (id === "owner") return { role: "build" };
        let access = world.roles.get(id);
        return access === undefined ? undefined : effectiveAccess(access);
      },
      computeEffectiveAccess: () => new Map(
          [...world.roles].map(([id, access]) => [id, effectiveAccess(access)])),
    });
    world.impl.users = {
      idFromName: (name: string) => name,
      get: (id: string) => world.clientUser(id),
    };
    await fn(world);
  });
}

function withWorld(fn: (world: World) => Promise<void>): Promise<void> {
  return inOverseer(`observer-ledger-${++doCounter}`, fn);
}

function spec(vendorId: string, id: number) {
  return {
    type: "gatekeeper" as const, vendorId, resourceUrl: `https://example.com/${id}`,
    typeUrlPattern: "https://*",
  };
}

function seedConnection(impl: ObserverImpl, id = CONN): void {
  impl.storage.gatekeepers.put({
    id, resourceTitle: `Connection ${id}`, class: fakeGatekeeperClass,
    creationSpec: spec("vendor", id),
  });
}

// A built-in connection that verifies who each observer is with the Workshop's own verifier
// (observerVerifierSource() is "kernel"), as the admin connection does.
function seedKernelConnection(impl: ObserverImpl, id = CONN): void {
  impl.storage.gatekeepers.put({
    id, resourceTitle: "Deployment admin", class: fakeGatekeeperClass,
    creationSpec: { type: "admin" },
  });
}

// A kernel-verified connection's verifyObserverAccess(): allows the observers whose verifier says
// they are one of `allowed`, recording every profile id it was told.
function verifyByUserId(allowed: Set<string>, told: string[]) {
  return async (observers: { id: string, verifier: unknown }[]) => {
    let ids = await Promise.all(observers.map(observer =>
        (observer.verifier as { userId(): Promise<string> }).userId()));
    told.push(...ids);
    return { allowedObserverIds: observers.filter((_, i) => allowed.has(ids[i])).map(o => o.id) };
  };
}

// `bindings` maps binding names to connection ids; a bound connection is in "use" scope.
function seedGadget(impl: ObserverImpl, id = GADGET, bindings: Record<string, number> = {}): void {
  impl.storage.gadgets.put({
    type: "gadget", id, title: "G", created: new Date(0), bindingName: `G${id}`,
    bindings: Object.fromEntries(Object.entries(bindings).map(([name, target]) => [name, { target }])),
  });
}

// Requirements are observation audit records that kept their subresources, attributed to a
// context by their caller.
function addRows(impl: ObserverImpl, context: ObserverContext, gatekeeperId: number, ids: string[]): void {
  let caller: GatekeeperCaller = context.type === "chat" ? { from: "agent", chatId: context.chatId }
      : context.type === "gadget" ? { from: "gadget", gadgetId: context.gadgetId }
      : { from: "user" };
  let id = impl.storage.nextActionId.get();
  impl.storage.nextActionId.put(id + 1);
  impl.storage.actions.put({
    id, gatekeeperId, caller, createdAt: new Date(0), state: "approved",
    type: "observation", description: withSubresources(ids),
  });
}

// Every subresource recorded as a requirement on `context`, whether or not its connection still
// exists: the observation records that kept their subresources, attributed by their caller.
function rows(impl: ObserverImpl, context: ObserverContext): string[] {
  let found = new Set<string>();
  for (let record of impl.storage.actions.list()) {
    if (record.type !== "observation" || !record.description.subresources) continue;
    if (JSON.stringify(observerContextOf(record.caller)) !== JSON.stringify(context)) continue;
    for (let id of record.description.subresources) found.add(`${record.gatekeeperId}:${id}`);
  }
  return [...found].toSorted();
}

// What admission requires of a "build" collaborator, or of one opening a gadget reaching
// `reach`'s gadgets, through every connection in the workspace.
function requirements(impl: ObserverImpl, reach: "build" | number[]): Map<number, string[]> {
  return impl.observerLedger.observerScope(reach, Array.from(impl.storage.gatekeepers.list()))
      .requirements;
}

// One observer-protocol call a fake facet received.
type FacetCall = {
  method: "addObserver" | "removeObserver" | "verifyObserverAccess",
  gatekeeperId: number,
  observerIds: string[],
};

// The connections `method` was called on, in call order.
function callsTo(calls: FacetCall[], method: FacetCall["method"]): number[] {
  return calls.filter(call => call.method === method).map(call => call.gatekeeperId);
}

// Every connection's facet: addObserver() accepts unless `addObserver` throws, removeObserver()
// accepts, and verifyObserverAccess() asks each observer's verifier unless `verify` replaces it
// (null removes it). Every call is logged to `calls`.
function fakeFacets(impl: any, opts: {
  calls?: FacetCall[],
  addObserver?: (gatekeeperId: number) => void | Promise<void>,
  verify?: VerifyObserverAccess | null,
} = {}): void {
  impl.getGatekeeperFacet = async (id: number) => ({
    ...(opts.verify === null ? {} : {
      verifyObserverAccess: async (observers: ObserverToCheck[], ids: string[]) => {
        opts.calls?.push({
          method: "verifyObserverAccess", gatekeeperId: id,
          observerIds: observers.map(observer => observer.id),
        });
        return await (opts.verify ?? verifyEachObserver)(observers, ids);
      },
    }),
    addObserver: async (observerId: string) => {
      opts.calls?.push({ method: "addObserver", gatekeeperId: id, observerIds: [observerId] });
      await opts.addObserver?.(id);
    },
    removeObserver: async (observerId: string) => {
      opts.calls?.push({ method: "removeObserver", gatekeeperId: id, observerIds: [observerId] });
    },
  });
}

describe("observation persistence", () => {
  it("rolls back policy changes and the action ID when the audit write fails", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    let sharing = await impl.getSharingManager();
    // A collaborator who joined through a link loses access once the owner invites only directly.
    sharing.computeAffectedByOwnerInvitesOnly = () => ["link-user"];
    impl.getSharingManager = async () => sharing;
    let before = impl.storage.nextActionId.get();
    let put = impl.storage.actions.put.bind(impl.storage.actions);
    impl.storage.actions.put = () => { throw new Error("audit write failed"); };
    let read = () => impl.authorizeObservation(CONN,
        observation({ containsRestrictedData: true, ownerInvitesOnly: true }), { from: "user" });
    try {
      await expect(read()).rejects.toThrow("audit write failed");
    } finally {
      impl.storage.actions.put = put;
    }
    expect(impl.storage.nextActionId.get()).toBe(before);
    expect(impl.storage.containsRestrictedData.get()).toBeFalsy();
    expect(impl.storage.ownerInvitesOnly.get()).toBeFalsy();

    // Nothing latched, so the retried read still revokes the link-joined collaborator.
    await read();
    expect(impl.storage.ownerInvitesOnly.get()).toBe(true);
    expect(world.restarts).toHaveLength(1);
  }));
});

const configureAll = {
  configure: async (needs: { gatekeeperId: number }[]) =>
      needs.map(need => ({ gatekeeperId: need.gatekeeperId, accountId: need.gatekeeperId * 10 })),
} as any;

function observation(extra: Partial<ObservationDescription> = {}): ObservationDescription {
  return { title: "Read", description: "A read", ...extra };
}

// An observation reporting `subresources`.
function withSubresources(subresources: string[],
                          extra: Partial<ObservationDescription> = {}): ObservationDescription {
  return observation({ ...extra, subresources });
}

// Only controller/callback capabilities are faked; the hook row, ledger, and action log use
// real DO storage. Functions cannot be structured-cloned, so attach capabilities on reads.
async function startHookFiring(world: World, gadgetId?: number) {
  let { impl, instance } = world;
  let deliveries: string[] = [];
  let hooks: ObserverImpl["storage"]["boundHooks"] = impl.storage.boundHooks;
  let get = hooks.get.bind(hooks);
  let put = hooks.put.bind(hooks);
  // Inert persisted capability slots are replaced by local gatekeeper/gadget fakes below.
  let storedController = {} as BoundHookRecord["controller"];
  let storedCallback = {} as BoundHookRecord["callback"];
  let controller = { disable: async () => {} } as unknown as BoundHookRecord["controller"];
  let callback = {
    deliver: async (payload: string) => { deliveries.push(payload); },
  } as unknown as BoundHookRecord["callback"];
  put({
    id: 5, actionId: 999, gatekeeperId: CONN, vendorId: "vendor", gadgetId,
    controller: storedController, callback: storedCallback, enabled: true,
    description: { title: "Hook", description: "Delivers events" },
  });
  hooks.get = (id: number) => {
    let record = get(id);
    return record && { ...record, controller, callback };
  };
  hooks.put = (record: BoundHookRecord) => put({
    ...record, controller: storedController, callback: storedCallback,
  });
  // The unit-test worker has no admin-config KV binding. Replace only that external read.
  let host = instance as unknown as { env: { BLUEPRINTS: { get(): Promise<null> } } };
  host.env = { ...host.env, BLUEPRINTS: { get: async () => null } };
  fakeFacets(impl);
  let firing = await instance.startHook(5);
  // The firing wrapper preserves the stored callback's deliver method across its RPC type.
  let deliveryCallback = firing.callback as unknown as { deliver(payload: string): Promise<void> };
  let client = await openFakeOverseer({ boundHooks: hooks, actions: impl.storage.actions }, {
    impl: { deleteHook: (id: number) => impl.deleteHook(id) },
  });
  return {
    approvalQueue: firing.approvalQueue,
    // Await once here: native RPC promises fork on each .then, including assertion handlers.
    deliver: async (payload: string) => { await deliveryCallback.deliver(payload); },
    deliveries,
    revoke: (operation: "disable" | "delete") => operation === "disable"
        ? client.disableHook(5) : client.deleteHook(5),
    [Symbol.dispose]() {
      firing.callback[Symbol.dispose]();
      (client as typeof client & Disposable)[Symbol.dispose]();
      hooks.get = get;
      hooks.put = put;
    },
  };
}

describe("hook observations", () => {
  it.each([
    { hookGadget: undefined, defaultGadget: undefined, context: WORKSPACE },
    { hookGadget: GADGET, defaultGadget: undefined, context: gadget(GADGET) },
    { hookGadget: undefined, defaultGadget: GADGET, context: gadget(GADGET) },
  ])("delivers through the firing queue and records requirements on the gadget it wakes " +
      "(hook gadgetId: $hookGadget, default gadget: $defaultGadget)",
      ({ hookGadget, defaultGadget, context }) => withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl);
    impl.defaultGadgetId = defaultGadget;
    addRows(impl, gadget(GADGET), CONN, ["gadget-only"]);
    for (let [profileId, role] of [["bob", "build"], ["carol", "use"]] as const) {
      world.roles.set(profileId, role);
      impl.storage.observers.put(
          { profileId, observerId: `obs-${profileId}`, accountChoices: { [CONN]: { accountId: 20 } } });
    }
    using firing = await startHookFiring(world, hookGadget);
    let before = impl.storage.nextActionId.get();

    await firing.approvalQueue.authorizeObservation(withSubresources(["hook/event"]));
    await firing.deliver("evt");

    expect(firing.deliveries).toEqual(["evt"]);
    expect(world.checks).toHaveLength(2);
    for (let profileId of ["bob", "carol"]) {
      expect(world.checks).toContainEqual({ profileId, ids: ["hook/event"] });
    }
    let onGadget = context.type === "gadget";
    expect(rows(impl, WORKSPACE)).toEqual(onGadget ? [] : ["2:hook/event"]);
    expect(rows(impl, gadget(GADGET)))
        .toEqual(onGadget ? ["2:gadget-only", "2:hook/event"] : ["2:gadget-only"]);
    expect(impl.storage.actions.get(before)).toMatchObject({
      gatekeeperId: CONN, type: "observation", state: "approved",
      description: { subresources: ["hook/event"] },
    });
    expect(impl.storage.actions.get(before).caller)
        .toEqual(onGadget ? { from: "hook", gadgetId: GADGET } : { from: "hook" });
    expect(impl.storage.nextActionId.get()).toBe(before + 1);
  }));

  it.each(["build", "use"] as const)(
      "does not deliver or commit a read denied by a %s collaborator", role =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    world.roles.set("carol", role);
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    using firing = await startHookFiring(world);
    let before = impl.storage.nextActionId.get();
    let deliver = async () => {
      await firing.approvalQueue.authorizeObservation(withSubresources(["denied"]));
      await firing.deliver("evt");
    };

    await expect(deliver()).rejects.toThrow(/could not be confirmed/);

    expect(world.checks).toEqual([{ profileId: "carol", ids: ["denied"] }]);
    expect(firing.deliveries).toEqual([]);
    expect(rows(impl, WORKSPACE)).toEqual([]);
    expect(impl.storage.nextActionId.get()).toBe(before);
    expect(impl.storage.actions.get(before)).toBeUndefined();
  }));

  // Requirements stay in the log either way. A disabled or deleted hook no longer makes its
  // connection reachable from a gadget, so only "build" collaborators are still verified
  // against it.
  for (let operation of ["disable", "delete"] as const) {
    it.each(["build", "use"] as const)(
        `retains delivered hook requirements after ${operation} and a DO restart (%s admission)`,
        async role => {
      let name = `observer-ledger-hook-history-${++doCounter}`;
      let auditId = -1;
      await inOverseer(name, async world => {
        let { impl } = world;
        seedConnection(impl);
        using firing = await startHookFiring(world);
        auditId = impl.storage.nextActionId.get();
        await firing.approvalQueue.authorizeObservation(withSubresources(["past/event"]));
        await firing.deliver("evt");
        expect(firing.deliveries).toEqual(["evt"]);
        await firing.revoke(operation);
        expect(impl.storage.boundHooks.get(5)?.enabled).not.toBe(true);
      });

      await abortAllDurableObjects();

      await inOverseer(name, async world => {
        let { impl } = world;
        fakeFacets(impl);
        seedGadget(impl);  // binds nothing: the hook was its only route to the connection
        world.roles.set("carol", role);
        world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));

        if (role === "build") {
          await expect(impl.ensureObserver("carol", world.clientUser("carol"), grantOf(role),
              configureAll)).rejects.toThrow(/could not confirm/);
          expect(accountIds(impl.storage.observers.get("carol"))).toEqual({});
        } else {
          await impl.ensureObserver("carol", world.clientUser("carol"), grantOf(role), configureAll);
          expect(world.checks).toEqual([]);
        }
        expect(rows(impl, WORKSPACE)).toEqual(["2:past/event"]);
        expect(requirements(impl, role === "build" ? "build" : [GADGET]).get(CONN))
            .toEqual(["past/event"]);
        expect(impl.storage.actions.get(auditId)).toMatchObject({
          caller: { from: "hook" }, description: { subresources: ["past/event"] },
        });
        expect(impl.storage.boundHooks.get(5)?.enabled).not.toBe(true);
      });
    });
  }

  it.each(["disable", "delete", "restart"] as const)(
      "refuses authorization and policy/log writes when %s races verification", operation =>
      withWorld(async world => {
      let { impl } = world;
      seedConnection(impl);
      world.roles.set("carol", "use");
      impl.storage.observers.put(
          { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
      let release!: () => void;
      let reached!: () => void;
      let parked = new Promise<void>(resolve => { release = resolve; });
      let checking = new Promise<void>(resolve => { reached = resolve; });
      world.verifiers.set("carol", observerVerifier(() => world, "carol", async () => {
        reached();
        await parked;
        return [];
      }));
      // For "restart", the hook wakes Carol's gadget, and another gadget comes to bind the
      // connection below.
      if (operation === "restart") {
        seedGadget(impl);
        seedGadget(impl, GADGET + 1);
      }
      using firing = await startHookFiring(world, operation === "restart" ? GADGET : undefined);
      let before = impl.storage.nextActionId.get();
      let authorize = firing.approvalQueue.authorizeObservation(withSubresources(
          ["racing/event"], { containsRestrictedData: true, ownerInvitesOnly: true }))
          .then(() => ({ authorized: true, error: "" }),
          error => ({ authorized: false, error: String(error) }));
      await checking;
      let refusal = operation === "restart" ? /restarting/ : /deleted or disabled/;
      if (operation === "restart") {
        // Binding it while a session holding that gadget is live widens the gadget's scope, so
        // the workspace restarts and holds the connection back until the reset lands.
        using _session = {
          [Symbol.dispose]: impl.joinSession({ kind: "use", profileId: "carol" }, GADGET + 1),
        };
        impl.bindWorkpiece(GADGET + 1, "C", CONN);
        expect(world.restarts).toHaveLength(1);
        expect(impl.gatekeeperUsable(CONN)).toBe(false);
      } else {
        await firing.revoke(operation);
      }
      release();

      expect(await authorize).toEqual({
        authorized: false, error: expect.stringMatching(refusal),
      });
      await expect(firing.deliver("evt")).rejects.toThrow(refusal);
      expect(firing.deliveries).toEqual([]);
      expect(rows(impl, WORKSPACE)).toEqual([]);
      expect(impl.storage.nextActionId.get()).toBe(before);
      expect(impl.storage.actions.get(before)).toBeUndefined();
      expect(impl.storage.containsRestrictedData.get()).toBe(false);
      expect(impl.storage.ownerInvitesOnly.get()).toBe(false);
    }));
});

describe("observations with and without subresources", () => {
  it("checks nothing and records no requirement for a read omitting them, still enforcing " +
      "excludeObservers", () => withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    addRows(impl, WORKSPACE, CONN, ["a"]);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", "build");
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
    // Carol could read none of it: only a read that reports subresources asks.
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    let before = impl.storage.nextActionId.get();

    await impl.authorizeObservation(CONN, observation(), { from: "user" });
    expect(calls).toEqual([]);
    expect(world.checks).toEqual([]);
    expect(impl.storage.actions.get(before)).toMatchObject({
      gatekeeperId: CONN, type: "observation", state: "approved",
    });
    expect(impl.storage.actions.get(before).description.subresources).toBeUndefined();
    expect(requirements(impl, "build").get(CONN)).toEqual(["a"]);
    expect(rows(impl, WORKSPACE)).toEqual(["2:a"]);

    // The gatekeeper's own exclusion still blocks it.
    await expect(impl.authorizeObservation(CONN,
        observation({ excludeObservers: ["obs-c"] }), { from: "user" }))
        .rejects.toThrow(/not permitted to see/);
    expect(impl.storage.nextActionId.get()).toBe(before + 1);
  }));

  it("records only the reads of a connection that report subresources as requirements", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    let before = impl.storage.nextActionId.get();

    await impl.authorizeObservation(CONN, withSubresources(["reported"]), { from: "user" });
    await impl.authorizeObservation(CONN, observation(), { from: "user" });
    await impl.authorizeObservation(CONN, withSubresources(["also-reported"]), { from: "user" });

    expect(impl.storage.nextActionId.get()).toBe(before + 3);  // every read audited
    expect(requirements(impl, "build").get(CONN)?.toSorted())
        .toEqual(["also-reported", "reported"]);

    // Admission checks exactly those.
    world.roles.set("carol", "build");
    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll);
    expect(world.checks.map(check => ({ ...check, ids: check.ids.toSorted() }))).toEqual([
      { profileId: "carol", ids: ["also-reported", "reported"] },
    ]);
  }));

  it("enforces excludeObservers and subresources together on one read", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    world.roles.set("carol", "build");
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
    let before = impl.storage.nextActionId.get();

    // Carol can read it, but the gatekeeper names her and she still has access.
    await expect(impl.authorizeObservation(CONN,
        withSubresources(["x"], { excludeObservers: ["obs-c"] }), { from: "user" }))
        .rejects.toThrow(/not permitted to see/);
    expect(impl.storage.nextActionId.get()).toBe(before);

    // Nobody named can reach it, but Carol is denied the reported subresource.
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    await expect(impl.authorizeObservation(CONN,
        withSubresources(["x"], { excludeObservers: ["obs-unknown"] }), { from: "user" }))
        .rejects.toThrow(/could not be confirmed/);
    expect(impl.storage.nextActionId.get()).toBe(before);
    expect(rows(impl, WORKSPACE)).toEqual([]);

    // Both satisfied: authorized and recorded.
    world.verifiers.delete("carol");
    await impl.authorizeObservation(CONN,
        withSubresources(["x"], { excludeObservers: ["obs-unknown"] }), { from: "user" });
    expect(rows(impl, WORKSPACE)).toEqual(["2:x"]);
    expect(impl.storage.actions.get(before).description)
        .toMatchObject({ subresources: ["x"], excludeObservers: ["obs-unknown"] });
  }));

  it("audits an explicit [] without checking anyone or adding a requirement", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", "build");
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    let before = impl.storage.nextActionId.get();

    await impl.authorizeObservation(CONN, withSubresources([]), { from: "user" });

    expect(impl.storage.nextActionId.get()).toBe(before + 1);
    expect(impl.storage.actions.get(before).description.subresources).toEqual([]);
    expect(calls).toEqual([]);
    expect(world.checks).toEqual([]);
    expect(rows(impl, WORKSPACE)).toEqual([]);
    expect(requirements(impl, "build").size).toBe(0);
  }));
});

describe("observations reporting subresources", () => {
  it("refuse IDs that are not well-formed Unicode", () => withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    let before = impl.storage.nextActionId.get();

    // Storage would turn both lone surrogates into the same replacement characters.
    await expect(impl.authorizeObservation(CONN,
        withSubresources(["doc:\uD800", "doc:\uDBFF"]), { from: "user" }))
        .rejects.toThrow(/well-formed/);
    expect(impl.storage.nextActionId.get()).toBe(before);
  }));

  it("refuse IDs that together exceed one observation's size limit", () => withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    let before = impl.storage.nextActionId.get();
    let atLimit = Array.from({ length: 1_000 }, (_, i) => String(i).padStart(500, "界"));

    await expect(impl.authorizeObservation(CONN, withSubresources([...atLimit, "x"]),
        { from: "user" })).rejects.toThrow(/at most 500000 characters/);
    expect(impl.storage.nextActionId.get()).toBe(before);

    await impl.authorizeObservation(CONN, withSubresources(atLimit), { from: "user" });
    expect(requirements(impl, "build").get(CONN)?.toSorted()).toEqual(atLimit.toSorted());
  }));

  it.each(refusingAnswers)("fail closed on %s from the connection's access check",
      (_name, verify) => withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls, verify });
    world.roles.set("carol", "use");
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
    let before = impl.storage.nextActionId.get();

    await expect(impl.authorizeObservation(CONN, withSubresources(["x", "y"]),
        { from: "user" }))
        .rejects.toThrow(/could not be confirmed/);
    expect(rows(impl, WORKSPACE)).toEqual([]);
    expect(impl.storage.nextActionId.get()).toBe(before);
    expect(callsTo(calls, "addObserver")).toEqual([]);
  }));

  it("check configured observers with sessions, but not ones who lost access", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    world.roles.set("carol", "build");
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
    impl.storage.observers.put(
        { profileId: "erin", observerId: "obs-e", accountChoices: { [CONN]: { accountId: 21 } } });
    // Erin is configured but no longer in the sharing graph; her denial must not block anything.
    world.verifiers.set("erin", observerVerifier(() => world, "erin", ids => ids));

    await impl.authorizeObservation(CONN, withSubresources(["x"]), { from: "user" });
    expect(world.checks).toEqual([{ profileId: "carol", ids: ["x"] }]);
    expect(rows(impl, WORKSPACE)).toEqual(["2:x"]);

    // A remembered ID is not a remembered grant: the next read checks it again.
    await impl.authorizeObservation(CONN, withSubresources(["x"]), { from: "user" });
    expect(world.checks).toHaveLength(2);
  }));

  it("records a read past an offline observer's lapsed account, then checks it at their open",
      () => withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    world.roles.set("carol", "build");
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
    world.offline.add("carol");
    world.verifiers.set("carol", new Error("This account's credentials have expired."));

    await impl.authorizeObservation(CONN, withSubresources(["x"]), { from: "user" });
    expect(world.checks).toEqual([]);
    expect(rows(impl, WORKSPACE)).toEqual(["2:x"]);

    // Back online, the same lapsed account is refused against what was read meanwhile...
    world.offline.delete("carol");
    await expect(impl.ensureObserver("carol", world.clientUser("carol"), "workspace"))
        .rejects.toThrow(/could not confirm/);
    // ...and once repaired, admission checks that read's requirement.
    world.verifiers.delete("carol");
    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace");
    expect(world.checks).toContainEqual({ profileId: "carol", ids: ["x"] });
    // While she holds a session, her denial refuses the read.
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    await expect(impl.authorizeObservation(CONN, withSubresources(["y"]), { from: "user" }))
        .rejects.toThrow(/could not be confirmed/);
  }));

  it("refuse a read denied only by an observer past the first access-check call", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    let profiles = Array.from({ length: 101 }, (_, i) => `p${String(i).padStart(3, "0")}`);
    for (let profileId of profiles) {
      world.roles.set(profileId, "build");
      impl.storage.observers.put(
          { profileId, observerId: `obs-${profileId}`, accountChoices: { [CONN]: { accountId: 20 } } });
    }
    world.verifiers.set("p100", observerVerifier(() => world, "p100", ids => ids));
    let before = impl.storage.nextActionId.get();

    await expect(impl.authorizeObservation(CONN, withSubresources(["x"]),
        { from: "user" })).rejects.toThrow(/could not be confirmed/);

    // Each call carries at most a hundred observers, so the denier is asked in a later one.
    let asked = calls.map(call => call.observerIds);
    expect(asked.every(ids => ids.length <= 100)).toBe(true);
    expect(asked.flat().toSorted()).toEqual(profiles.map(profileId => `obs-${profileId}`));
    expect(world.checks.map(check => check.profileId).toSorted()).toEqual(profiles);
    expect(rows(impl, WORKSPACE)).toEqual([]);
    expect(impl.storage.nextActionId.get()).toBe(before);
  }));

  it("does not admit a collaborator alongside an unreadable concurrent observation", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    fakeFacets(impl);
    world.roles.set("carol", "build");
    let sharing = await impl.getSharingManager();
    impl.getSharingManager = async () => {
      // Let the read's final audience snapshot race with admission's final history check.
      for (let i = 0; i < 3; i++) await Promise.resolve();
      return sharing;
    };
    let read: Promise<boolean> | undefined;
    let clientUser = {
      ...world.clientUser("carol"),
      getVerifier: () => {
        read ??= impl.authorizeObservation(CONN, withSubresources(["x"]),
            { from: "user" }).then(() => true, () => false);
        return Promise.resolve(observerVerifier(() => world, "carol", ids => ids));
      },
    };
    let admitted = await impl.ensureObserver("carol", clientUser, "workspace", configureAll)
        .then(() => true, () => false);
    expect(read).toBeDefined();
    let authorized = await read;
    if (admitted) {
      expect(authorized).toBe(false);
      expect(rows(impl, WORKSPACE)).toEqual([]);
    } else {
      expect(authorized).toBe(true);
      expect(rows(impl, WORKSPACE)).toEqual(["2:x"]);
      expect(accountIds(impl.storage.observers.get("carol"))).toEqual({});
    }
    expect(world.checks).toContainEqual({ profileId: "carol", ids: ["x"] });
  }));

  it.each([true, false])(
      "rechecks a replacement account before publishing (replacement readable: %s)", readable =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    world.roles.set("carol", "build");
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
    let release!: () => void;
    let reached!: () => void;
    let parked = new Promise<void>(resolve => { release = resolve; });
    let checking = new Promise<void>(resolve => { reached = resolve; });
    let accounts: number[] = [];
    world.clientUser = (profileId: string) => ({
      getVerifier: async (accountId: number) => {
        accounts.push(accountId);
        return observerVerifier(() => world, profileId, async ids => {
          if (accountId === 20) {
            reached();
            await parked;
          }
          return accountId === 20 || readable ? [] : ids;
        });
      },
    });
    let before = impl.storage.nextActionId.get();
    let read = impl.authorizeObservation(CONN, withSubresources(["x"]),
        { from: "user" });
    await checking;
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 21 } } });
    release();

    if (readable) await read;
    else await expect(read).rejects.toThrow(/could not be confirmed/);
    expect(accounts).toEqual([20, 21]);
    expect(rows(impl, WORKSPACE)).toEqual(readable ? ["2:x"] : []);
    expect(impl.storage.nextActionId.get()).toBe(before + (readable ? 1 : 0));
    if (!readable) expect(impl.storage.actions.get(before)).toBeUndefined();
  }));

  // The collaborator's verifier lookup is the workspace's own call to a user object, so its
  // loop-limit rejection restarts the workspace (see OverseerImpl.restartIfLoopLimited); the
  // connection's access check is the gatekeeper's, so its rejection does not.
  it("restart the workspace when a collaborator's verifier lookup hits the loop limit", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    world.roles.set("carol", "build");
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
    let loopLimit = new Error("Subrequest depth limit exceeded. This request looped back into " +
        "the Workers runtime too many times.");
    // Old enough to restart: streamGeneration is the instance's creation time.
    vi.spyOn(Date, "now").mockReturnValue(impl.streamGeneration + 60_000);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let read = () => impl.authorizeObservation(CONN, withSubresources(["x"]), { from: "user" });
    try {
      fakeFacets(impl, { verify: () => { throw loopLimit; } });
      await expect(read()).rejects.toThrow(/could not be confirmed/);
      expect(world.restarts).toEqual([]);

      fakeFacets(impl);
      world.verifiers.set("carol", loopLimit);
      await expect(read()).rejects.toThrow(/could not be confirmed/);
      expect(world.restarts).toEqual(
          ["Gadget restarted because its subrequest depth was exhausted."]);
      expect(rows(impl, WORKSPACE)).toEqual([]);
    } finally {
      vi.restoreAllMocks();
    }
  }));
});

// Background reads (the summary, unread previews) reach a "build" collaborator once each chosen
// account is verified through the action they publish: a workspace admission stamps every
// connection's watermark, and what was recorded since is checked right before a publish.
describe("background reads", () => {
  // Carol: a "build" collaborator admitted to the workspace, then offline.
  async function admitOffline(world: World): Promise<void> {
    seedConnection(world.impl);
    world.roles.set("carol", "build");
    await world.impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll);
    world.offline.add("carol");
  }

  // Whether what this workspace holds now may be published to Carol in the background.
  async function background(world: World): Promise<boolean> {
    let { impl } = world;
    let readers = impl.chatStateReaders(await impl.getSharingManager());
    // Only read synchronously: a workspace with an owner would also start listing deliveries.
    impl.ownerId = "owner-user";
    let result = impl.mayReadChatState("carol-user", "carol", readers);
    impl.ownerId = undefined;
    return await result;
  }

  const watermark = (world: World) =>
      world.impl.storage.observers.get("carol")?.accountChoices[CONN]?.verifiedThroughActionId;
  const latestAction = (world: World) => world.impl.storage.nextActionId.get() - 1;
  const read = (world: World, ids: string[]) =>
      world.impl.authorizeObservation(CONN, withSubresources(ids), { from: "user" });

  it("checks what was recorded since admission once, then not again for a key already checked",
      () => withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    expect(watermark(world)).toBe(latestAction(world));
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });

    await read(world, ["x"]);
    expect(await background(world)).toBe(true);
    expect(world.checks).toEqual([{ profileId: "carol", ids: ["x"] }]);
    expect(watermark(world)).toBe(latestAction(world));
    expect(await background(world)).toBe(true);

    // Read again, x is new to nothing checked: the watermark moves past it without a call.
    await read(world, ["x"]);
    expect(await background(world)).toBe(true);
    expect(watermark(world)).toBe(latestAction(world));
    expect(callsTo(calls, "verifyObserverAccess")).toEqual([CONN]);
  }));

  const denied = (world: World) =>
      world.impl.storage.observers.get("carol")?.accountChoices[CONN]?.denied;

  it("admits again, clearing a denial, once a workspace open verifies the account", () =>
      withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    await read(world, ["x"]);
    expect(await background(world)).toBe(false);
    expect(denied(world)).toBe(true);

    world.verifiers.delete("carol");
    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace");
    expect(denied(world)).toBeUndefined();
    expect(watermark(world)).toBe(latestAction(world));
    expect(await background(world)).toBe(true);
  }));

  it("withholds once a reopen is refused something already checked, and not for an outage", () =>
      withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    await read(world, ["x"]);
    expect(await background(world)).toBe(true);

    // An outage refuses the open but settles nothing about the account.
    world.verifiers.set("carol", new Error("upstream outage"));
    await expect(impl.ensureObserver("carol", world.clientUser("carol"), "workspace"))
        .rejects.toThrow(/could not confirm/);
    expect(denied(world)).toBeUndefined();

    // x is recorded already, so only the reopen's refusal can end background reads of it.
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    await expect(impl.ensureObserver("carol", world.clientUser("carol"), "workspace"))
        .rejects.toThrow(/could not confirm/);
    expect(denied(world)).toBe(true);
    world.verifiers.delete("carol");
    expect(await background(world)).toBe(false);
  }));

  // An addObserver() throw counts as a refusal, since gatekeepers don't tell one from an outage,
  // unless the runtime raised it for the call: that is no answer at all, retried or not.
  const lost = () => Object.assign(new Error("This script has been upgraded."), { retryable: true });
  const shed = () => Object.assign(new Error("Durable Object is overloaded."), { overloaded: true });
  it.each([
    { thrown: "a refusal", errors: [() => new Error("Not permitted.")], ends: true },
    { thrown: "a lost connection, twice", errors: [lost, lost], ends: false },
    { thrown: "a lost connection, then load shedding", errors: [lost, shed], ends: false },
    { thrown: "load shedding", errors: [shed], ends: false },
  ])("ends background reads over a reopen's registration refused by $thrown: $ends",
      ({ errors, ends }) => withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    let attempts = 0;
    fakeFacets(impl, { addObserver: () => { throw errors[Math.min(attempts++, errors.length - 1)](); } });

    await expect(impl.ensureObserver("carol", world.clientUser("carol"), "workspace"))
        .rejects.toThrow(/could not confirm/);
    expect(attempts).toBe(errors.length);
    expect(denied(world)).toBe(ends || undefined);
    expect(await background(world)).toBe(!ends);
  }));

  it.each([false, true])(
      "keeps a denial a background check records while a reopen awaits another connection (scope changed too: %s)",
      scopeChanged => withWorld(async world => {
    let { impl } = world;
    seedConnection(impl, CONN + 1);
    await admitOffline(world);
    await read(world, ["x"]);
    // The reopen checks CONN, then waits on CONN + 1.
    let parked = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    fakeFacets(impl, { addObserver: async id => {
      if (id !== CONN + 1) return;
      reached.resolve();
      await parked.promise;
    } });
    let reopen = expect(impl.ensureObserver("carol", world.clientUser("carol"), "workspace"))
        .rejects.toThrow(/could not confirm/);
    await reached.promise;
    // Meanwhile the account loses x, and a background check records the denial.
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids.filter(id => id === "x")));
    expect(await background(world)).toBe(false);
    expect(denied(world)).toBe(true);
    // A requirement recorded meanwhile re-runs the pass for that reason alone.
    if (scopeChanged) addRows(impl, WORKSPACE, CONN + 1, ["y"]);
    parked.resolve();
    // The reopen asks CONN again rather than publish over the denial.
    await reopen;
    expect(denied(world)).toBe(true);
    expect(await background(world)).toBe(false);
  }));

  it("leaves the account another admission chose in place of one denied while a reopen awaited", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl, CONN + 1);
    await admitOffline(world);
    await read(world, ["x"]);
    let parked = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    fakeFacets(impl, { addObserver: async id => {
      if (id !== CONN + 1) return;
      reached.resolve();
      await parked.promise;
    } });
    let reopen = expect(impl.ensureObserver("carol", world.clientUser("carol"), "workspace"))
        .rejects.toThrow(/could not confirm/);
    await reached.promise;
    // Meanwhile the account loses x, a background check denies it, and another admission replaces
    // it: no choice is denied any more.
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids.filter(id => id === "x")));
    expect(await background(world)).toBe(false);
    let record = impl.storage.observers.get("carol")!;
    let replaced = { accountId: 999, verifiedThroughActionId: latestAction(world), admissionId: "other" };
    impl.storage.observers.put({ ...record, accountChoices: { ...record.accountChoices, [CONN]: replaced } });
    parked.resolve();
    // The reopen checks its own account again, which is refused, rather than publish it.
    await reopen;
    expect(impl.storage.observers.get("carol")?.accountChoices[CONN]).toEqual(replaced);
  }));

  it("keeps a pass's checks when an admission elsewhere publishes a choice outside its scope", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl, CONN + 1);
    await admitOffline(world);
    let parked = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    let added = 0;
    fakeFacets(impl, { addObserver: async id => {
      if (id !== CONN + 1) return;
      added++;
      reached.resolve();
      await parked.promise;
    } });
    let reopen = impl.ensureObserver("carol", world.clientUser("carol"), "workspace");
    await reached.promise;
    // Another gadget's admission publishes a choice for a connection this workspace doesn't reach.
    let record = impl.storage.observers.get("carol")!;
    impl.storage.observers.put({ ...record, accountChoices: { ...record.accountChoices,
      [CONN + 50]: { accountId: 5, verifiedThroughActionId: latestAction(world), admissionId: "other" } } });
    parked.resolve();
    await reopen;
    expect(added).toBe(1);
  }));

  // A gatekeeper tracking history itself refuses in addObserver(), before any
  // verifyObserverAccess(): x is recorded already, so only that refusal can end background reads.
  it("withholds once a reopen's addObserver() refuses", () => withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    await read(world, ["x"]);
    expect(await background(world)).toBe(true);

    fakeFacets(impl, { addObserver: () => { throw new Error("can't read the repository"); } });
    await expect(impl.ensureObserver("carol", world.clientUser("carol"), "workspace"))
        .rejects.toThrow(/could not confirm/);
    expect(denied(world)).toBe(true);
    fakeFacets(impl);
    await read(world, ["x"]);
    expect(await background(world)).toBe(false);
  }));

  // The reopen is refused x, checked before the watermark; the background check verifies only y,
  // recorded since, and allows it. Whichever completes first, the refusal ends background reads.
  it.each(["background progress", "refusal"])(
      "withholds once a reopen is refused something older than background progress (%s first)",
      first => withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    await read(world, ["x"]);
    expect(await background(world)).toBe(true);
    await read(world, ["y"]);
    let checked = watermark(world);
    let parked = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    // Holds back the reopen's check, or else the background one.
    world.verifiers.set("carol", observerVerifier(() => world, "carol", async ids => {
      if (ids.includes("x") === (first === "background progress")) {
        reached.resolve();
        await parked.promise;
      }
      return ids.filter(id => id === "x");
    }));
    let reopen = () => impl.ensureObserver("carol", world.clientUser("carol"), "workspace");

    if (first === "background progress") {
      let refused = expect(reopen()).rejects.toThrow(/could not confirm/);
      await reached.promise;
      expect(await background(world)).toBe(true);
      expect(watermark(world)).toBeGreaterThan(checked!);
      parked.resolve();
      await refused;
    } else {
      let progress = background(world);
      await reached.promise;
      await expect(reopen()).rejects.toThrow(/could not confirm/);
      expect(denied(world)).toBe(true);
      parked.resolve();
      expect(await progress).toBe(false);
    }
    expect(denied(world)).toBe(true);
    expect(await background(world)).toBe(false);
  }));

  it("withholds when the chosen account is gone", () => withWorld(async world => {
    let calls: FacetCall[] = [];
    await admitOffline(world);
    let admittedAt = watermark(world);
    fakeFacets(world.impl, { calls });
    let clientUser = world.clientUser;
    world.clientUser = profileId => ({ ...clientUser(profileId), getVerifier: async () => null });
    await read(world, ["x"]);
    expect(await background(world)).toBe(false);
    expect(denied(world)).toBe(true);
    expect(watermark(world)).toBe(admittedAt);
    expect(calls).toEqual([]);
  }));

  const hang = () => new Promise<never>(() => {});
  it.each([
    ["the verifier lookup throws", "lookup", () => { throw new Error("User DO unavailable"); }],
    ["the verifier lookup times out", "lookup", hang],
    ["the access check throws", "check", () => { throw new Error("provider down"); }],
    ["the access check times out", "check", hang],
  ] as const)("throws, recording nothing, when %s, and succeeds on retry", (_name, where, fail) =>
      withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    let admittedAt = watermark(world);
    let failing = true;
    let clientUser = world.clientUser;
    world.clientUser = profileId => ({
      ...clientUser(profileId),
      getVerifier: (...args: unknown[]) => failing && where === "lookup"
          ? fail() : clientUser(profileId).getVerifier(...args),
    });
    fakeFacets(impl, { verify: (observers, ids) => failing && where === "check"
        ? fail() : verifyEachObserver(observers, ids) });
    await read(world, ["x"]);

    await expect(background(world)).rejects.toThrow();
    expect(watermark(world)).toBe(admittedAt);
    failing = false;
    expect(await background(world)).toBe(true);
    expect(watermark(world)).toBe(latestAction(world));
  }), 10_000);

  it.each(["choice", "observer id", "admission", "role"] as const)(
      "records nothing from a check the %s changed under, and judges the record anew", change =>
      withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    let admittedAt = watermark(world);
    let record = impl.storage.observers.get("carol");
    let changed = false;
    fakeFacets(impl, { verify: (observers, ids) => {
      if (!changed) {
        changed = true;
        if (change === "choice") {
          impl.storage.observers.put({ ...record, accountChoices: { [CONN]: {
            accountId: 21, verifiedThroughActionId: admittedAt } } });
        } else if (change === "observer id") {
          impl.storage.observers.put({ ...record, observerId: "obs-replacement" });
        } else if (change === "admission") {
          // A workspace admission stamping everything recorded so far.
          impl.storage.observers.put({ ...record, accountChoices: { [CONN]: {
            accountId: 20, verifiedThroughActionId: impl.storage.nextActionId.get() - 1,
          } } });
        } else {
          world.roles.set("carol", "use");
        }
      }
      return verifyEachObserver(observers, ids);
    } });
    await read(world, ["x"]);
    let admitted = await background(world);
    if (change === "role") {
      expect(admitted).toBe(false);
      expect(watermark(world)).toBe(admittedAt);
      expect(world.checks).toHaveLength(1);
    } else {
      // The changed record is current after an admission; otherwise it is checked again.
      expect(admitted).toBe(true);
      expect(watermark(world)).toBe(latestAction(world));
      expect(world.checks).toHaveLength(change === "admission" ? 1 : 2);
    }
  }));

  it("checks a long history in one call per 10,000 new keys", () => withWorld(async world => {
    let { impl } = world;
    // Admitted before any action: a watermark of -1.
    await admitOffline(world);
    // Twice a page of actions since.
    for (let i = 0; i < 1_200; i++) addRows(impl, WORKSPACE, CONN, [`doc:${i}`]);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    expect(await background(world)).toBe(true);
    expect(callsTo(calls, "verifyObserverAccess")).toEqual([CONN]);
    expect(world.checks.flatMap(check => check.ids)).toHaveLength(1_200);
    expect(watermark(world)).toBe(latestAction(world));
  }));

  it("runs one check at a time, starting another for what a caller needs beyond it", () =>
      withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    let calls: FacetCall[] = [];
    let release!: () => void;
    let parked = new Promise<void>(resolve => { release = resolve; });
    fakeFacets(impl, { calls, verify: async (observers, ids) => {
      if (ids.includes("x")) await parked;
      return verifyEachObserver(observers, ids);
    } });
    await read(world, ["x"]);
    let first = [background(world), background(world)];
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    // Recorded while the check through x is in flight: a caller needing it waits, then checks it.
    await read(world, ["y"]);
    let later = background(world);
    release();
    expect(await Promise.all([...first, later])).toEqual([true, true, true]);
    expect(world.checks).toEqual([
      { profileId: "carol", ids: ["x"] }, { profileId: "carol", ids: ["y"] },
    ]);
  }));

  it("stops a check at its page budget, whatever each batch read, keeping its progress for the retry", () =>
      withWorld(async world => {
    let { impl } = world;
    addRows(impl, WORKSPACE, CONN, ["seen"]);
    await admitOffline(world);
    let admittedAt = watermark(world)!;
    world.checks.length = 0;
    // A first batch that stops inside its first page, holding 10,000 new keys.
    addRows(impl, WORKSPACE, CONN, Array.from({ length: 10_000 }, (_, i) => `d:${i}`));
    // Then over twenty pages of actions, none recording anything new: no batch awaits.
    for (let i = 0; i < 10_200; i++) addRows(impl, WORKSPACE, CONN, ["seen"]);
    await expect(background(world)).rejects.toThrow("Background access check continues.");
    // The first batch's one page, then nineteen more: twenty in all.
    expect(watermark(world)).toBe(admittedAt + 1 + 19 * 500);
    expect(await background(world)).toBe(true);
    expect(world.checks.map(check => check.ids.length)).toEqual([10_000]);
    expect(watermark(world)).toBe(latestAction(world));
  }), 20_000);

  it("withholds a new account a gadget admission switches to until a workspace open verifies it", () =>
      withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    seedGadget(impl, GADGET, { C: CONN });
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    await read(world, ["x"]);
    expect(await background(world)).toBe(false);
    expect(denied(world)).toBe(true);
    world.verifiers.delete("carol");

    // Account 20 now fails, so the gadget's open asks again and gets account 21.
    world.roles.set("carol", "use");
    let clientUser = world.clientUser;
    world.clientUser = profileId => ({
      ...clientUser(profileId),
      getVerifier: async (accountId: number) => {
        if (accountId === 20) throw new Error("This account's credentials have expired.");
        return clientUser(profileId).getVerifier();
      },
    });
    let configure21 = {
      configure: async (needs: { gatekeeperId: number }[]) =>
          needs.map(need => ({ gatekeeperId: need.gatekeeperId, accountId: 21 })),
    };
    await impl.ensureObserver("carol", world.clientUser("carol"), grantOf("use"), configure21);
    expect(impl.storage.observers.get("carol").accountChoices).toEqual({ [CONN]: { accountId: 21 } });

    // No workspace admission has verified account 21: nothing is asked in the background.
    world.roles.set("carol", "build");
    let before = world.checks.length;
    expect(await background(world)).toBe(false);
    expect(world.checks).toHaveLength(before);

    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configure21);
    expect(watermark(world)).toBe(latestAction(world));
    expect(await background(world)).toBe(true);
  }));

  it("withholds a converted version-7 record until a workspace open verifies it", () =>
      withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    await read(world, ["x"]);
    let { observerId } = impl.storage.observers.get("carol");
    // As stored before version 8: a bare account id per connection.
    impl.storage.observers.put({ profileId: "carol", observerId,
      accountChoices: { [CONN]: 20 } as unknown as ObserverRecord["accountChoices"] });
    impl.storage.version.put(7);
    migrateToChatIndexes(impl);
    expect(impl.storage.version.get()).toBe(8);
    expect(impl.storage.observers.get("carol").accountChoices).toEqual({ [CONN]: { accountId: 20 } });

    // Version 7 recorded no check of the account: nothing is asked in the background.
    world.checks.length = 0;
    expect(await background(world)).toBe(false);
    expect(world.checks).toEqual([]);

    world.offline.delete("carol");
    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll);
    world.offline.add("carol");
    expect(watermark(world)).toBe(latestAction(world));
    expect(await background(world)).toBe(true);
  }));


  it("persists progress after each call's page limit and resumes from it", () =>
      withWorld(async world => {
    let { impl } = world;
    // Admitted through a recorded action: a watermark of -1 has checked nothing.
    addRows(impl, WORKSPACE, CONN, ["seen"]);
    await admitOffline(world);
    let admittedAt = watermark(world)!;
    expect(admittedAt).toBe(0);
    world.checks.length = 0;
    // Over four pages of actions, each recording a new requirement.
    for (let i = 0; i < 2_100; i++) addRows(impl, WORKSPACE, CONN, [`doc:${i}`]);
    let parked = Promise.withResolvers<void>(), reached = Promise.withResolvers<void>();
    let calls = 0;
    fakeFacets(impl, { verify: async (observers, ids) => {
      if (++calls === 2) {
        reached.resolve();
        await parked.promise;
      }
      return verifyEachObserver(observers, ids);
    } });
    let admitted = background(world);
    await reached.promise;
    // The first call's progress stands while the second is in flight.
    expect(watermark(world)).toBe(admittedAt + 2_000);
    parked.resolve();
    expect(await admitted).toBe(true);
    expect(world.checks.map(check => check.ids.length)).toEqual([2_000, 100]);
    expect(watermark(world)).toBe(latestAction(world));
  }));

  it("withholds once a reopen is refused after another admission published the choice", () =>
      withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    await read(world, ["x"]);
    // A new connection leaves the reopen waiting on its account prompt.
    seedConnection(impl, CONN + 1);
    let prompted = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>();
    let prompts = 0;
    let parkedConfigure = {
      configure: async (needs: { gatekeeperId: number }[]) => {
        if (++prompts > 1) throw new Error("gave up");
        prompted.resolve();
        await answer.promise;
        return configureAll.configure(needs);
      },
    };
    let reopen = expect(impl.ensureObserver(
        "carol", world.clientUser("carol"), "workspace", parkedConfigure)).rejects.toThrow();
    await prompted.promise;
    // Meanwhile another open succeeds, publishing the choice under its own admission.
    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll);
    expect(denied(world)).toBeUndefined();

    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    answer.resolve();
    await reopen;
    expect(denied(world)).toBe(true);
    world.verifiers.delete("carol");
    expect(await background(world)).toBe(false);
  }));

  it("withholds once an excluded observer's connection is out of their reach", () =>
      withWorld(async world => {
    let { impl } = world;
    await admitOffline(world);
    seedGadget(impl);
    world.roles.set("carol", "use");
    let { observerId } = impl.storage.observers.get("carol");
    await impl.authorizeObservation(CONN, observation({ excludeObservers: [observerId] }),
        { from: "user" });
    expect(denied(world)).toBe(true);

    world.roles.set("carol", "build");
    expect(await background(world)).toBe(false);
  }));
});

describe("admission against recorded requirements", () => {
  it.each(["build", "use"] as const)(
      "admits %s collaborators against workspace and every context they reach", role =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl, GADGET, { C: CONN });
    seedGadget(impl, GADGET + 1);
    addRows(impl, WORKSPACE, CONN, ["workspace"]);
    addRows(impl, chat(1), CONN, ["chat-one"]);
    addRows(impl, chat(2), CONN, ["chat-two"]);
    addRows(impl, gadget(GADGET), CONN, ["gadget-one"]);
    addRows(impl, gadget(GADGET + 1), CONN, ["gadget-two"]);
    fakeFacets(impl);
    world.roles.set("carol", role);
    world.verifiers.set("carol", observerVerifier(() => world, "carol",
        ids => ids.filter(id => role !== "build" && /^(chat|gadget-two)/.test(id))));

    await impl.ensureObserver("carol", world.clientUser("carol"), grantOf(role), configureAll);

    // Opening one gadget reaches the workspace and that gadget; nothing another gadget or a chat
    // read.
    let expected = role === "build"
        ? ["workspace", "gadget-one", "gadget-two", "chat-one", "chat-two"]
        : ["workspace", "gadget-one"];
    expect(world.checks.map(check => ({ ...check, ids: check.ids.toSorted() }))).toEqual([
      { profileId: "carol", ids: expected.toSorted() },
    ]);
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({ [CONN]: 20 });
  }));

  it("verifies each gadget independently on a shared connection", () =>
      withWorld(async world => {
    let { impl } = world;
    let unrecorded = CONN - 1;
    seedConnection(impl);
    seedConnection(impl, unrecorded);
    seedGadget(impl, GADGET, { C: CONN, L: unrecorded });
    seedGadget(impl, GADGET + 1, { C: CONN });
    addRows(impl, gadget(GADGET), CONN, ["a"]);
    addRows(impl, gadget(GADGET + 1), CONN, ["b"]);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", { role: "use", gadgetIds: [GADGET, GADGET + 1] });
    // Her account can read what gadget A read, but not what B read.
    world.verifiers.set("carol", observerVerifier(() => world, "carol",
        ids => ids.filter(id => id === "b")));

    await impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET }, configureAll);
    expect(world.checks).toEqual([{ profileId: "carol", ids: ["a"] }]);
    expect(callsTo(calls, "addObserver").toSorted()).toEqual([unrecorded, CONN]);
    let admitted = impl.storage.observers.get("carol");
    expect(accountIds(admitted)).toEqual({ [unrecorded]: 10, [CONN]: 20 });

    // Holding both grants is not having passed both checks: B is refused...
    calls.length = 0;
    let opening = (gadgetId: number) => new SharingOpen(impl, "carol-user", "gadget", { gadgetId });
    await expect(impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET + 1 },
        configureAll, opening(GADGET + 1))).rejects.toThrow(/could not confirm/);
    expect(world.checks.at(-1)).toEqual({ profileId: "carol", ids: ["b"] });
    expect(callsTo(calls, "addObserver")).toContain(CONN);
    expect(calls.every(call => call.gatekeeperId === CONN)).toBe(true);

    // ...without touching what admitted A: her choices and registrations stand, with what
    // refused her open of B noted beside them, and A opens again, which leaves B's refusal standing.
    let refusal = {
      at: expect.any(Date), gadgetId: GADGET + 1,
      connections: [{ gatekeeperId: CONN, cause: "requirements_denied" }],
    };
    expect(impl.storage.observers.get("carol")).toEqual({ ...admitted, lastRefusal: refusal });
    expect(callsTo(calls, "removeObserver")).toEqual([]);
    await impl.ensureObserver(
        "carol", world.clientUser("carol"), { gadgetId: GADGET }, configureAll, opening(GADGET));
    expect(world.checks.at(-1)).toEqual({ profileId: "carol", ids: ["a"] });
    expect(impl.storage.observers.get("carol")?.lastRefusal).toEqual(refusal);
  }));

  it("keeps nothing of what refused an open that a later open of the same gadget overtook", () =>
      withWorld(async world => {
    let { impl } = world;
    let slow = CONN + 1;
    seedConnection(impl);
    seedConnection(impl, slow);
    seedGadget(impl, GADGET, { C: CONN, S: slow });
    world.roles.set("carol", { role: "use", gadgetIds: [GADGET] });
    world.verifiers.set("carol", observerVerifier(() => world, "carol", () => []));
    // She got in before, with these accounts, which she goes on using.
    impl.storage.observers.put({
      profileId: "carol", observerId: "obs-c",
      accountChoices: { [CONN]: { accountId: 20 }, [slow]: { accountId: 30 } },
    });
    // The first open is refused by one connection at once, and waits on her account for the other.
    let refusing = true;
    let refused!: () => void;
    let denied = new Promise<void>(resolve => { refused = resolve; });
    fakeFacets(impl, {
      addObserver: async id => {
        if (id !== CONN || !refusing) return;
        refused();
        throw new Error("Not permitted.");
      },
    });
    let release!: () => void;
    let parked = new Promise<void>(resolve => { release = resolve; });
    let waiting!: () => void;
    let reached = new Promise<void>(resolve => { waiting = resolve; });
    let slowUser = {
      ...world.clientUser("carol"),
      getVerifier: async (accountId: number) => {
        if (accountId === 30) {
          waiting();
          await parked;
        }
        return world.clientUser("carol").getVerifier();
      },
    };
    let opening = () => new SharingOpen(impl, "carol-user", "gadget", { gadgetId: GADGET });
    let first = impl.ensureObserver("carol", slowUser, { gadgetId: GADGET }, undefined, opening());
    await Promise.all([reached, denied]);

    // She puts the first connection right and opens the gadget again in another tab, which gets
    // in with the accounts she had: nothing of her choices changes for the first open to see.
    refusing = false;
    await impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET }, undefined, opening());
    expect(impl.storage.observers.get("carol")?.lastRefusal).toBeUndefined();

    release();
    await expect(first).rejects.toThrow(/could not confirm/);
    expect(impl.storage.observers.get("carol")?.lastRefusal).toBeUndefined();
  }));

  it("keeps nothing of what refuses an open again once another got in with another account", () =>
      withWorld(async world => {
    let { impl } = world;
    let slow = CONN + 1;
    seedConnection(impl);
    seedConnection(impl, slow);
    seedGadget(impl, GADGET, { C: CONN, S: slow });
    world.roles.set("carol", { role: "use", gadgetIds: [GADGET] });
    world.verifiers.set("carol", observerVerifier(() => world, "carol", () => []));
    impl.storage.observers.put({
      profileId: "carol", observerId: "obs-c",
      accountChoices: { [CONN]: { accountId: 20 }, [slow]: { accountId: 30 } },
    });
    // The connection refuses her, but for while the other tab's open is verified.
    let refusing = true;
    let refused!: () => void;
    let denied = new Promise<void>(resolve => { refused = resolve; });
    fakeFacets(impl, {
      addObserver: async id => {
        if (id !== CONN || !refusing) return;
        refused();
        throw new Error("Not permitted.");
      },
    });
    let release!: () => void;
    let parked: Promise<void> | undefined = new Promise<void>(resolve => { release = resolve; });
    let slowUser = {
      ...world.clientUser("carol"),
      getVerifier: async (accountId: number) => {
        // Only its first look for this account waits.
        let wait = accountId === 30 ? parked : undefined;
        if (wait) parked = undefined;
        await wait;
        return world.clientUser("carol").getVerifier();
      },
    };
    let opening = () => new SharingOpen(impl, "carol-user", "gadget", { gadgetId: GADGET });
    let first = impl.ensureObserver("carol", slowUser, { gadgetId: GADGET }, undefined, opening());
    await denied;

    // In another tab she connects another account, which gets her in.
    impl.storage.observers.put({
      ...impl.storage.observers.get("carol"), accountChoices: { [CONN]: { accountId: 99 }, [slow]: { accountId: 30 } },
    });
    refusing = false;
    await impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET }, undefined, opening());
    refusing = true;

    // The first open sees her choices changed and checks its own account again, which is still
    // refused: it is the older open all the same, and keeps nothing.
    release();
    await expect(first).rejects.toThrow(/could not confirm/);
    expect(impl.storage.observers.get("carol")?.lastRefusal).toBeUndefined();
  }));

  it("keeps what refuses the newer of two opens, whichever the older gets in beside", () =>
      withWorld(async world => {
    let { impl } = world;
    let slow = CONN + 1;
    seedConnection(impl);
    seedConnection(impl, slow);
    seedGadget(impl, GADGET, { C: CONN, S: slow });
    world.roles.set("carol", { role: "use", gadgetIds: [GADGET] });
    world.verifiers.set("carol", observerVerifier(() => world, "carol", () => []));
    impl.storage.observers.put({
      profileId: "carol", observerId: "obs-c",
      accountChoices: { [CONN]: { accountId: 20 }, [slow]: { accountId: 30 } },
    });
    // The slow connection admits her until it is told not to.
    let refusing = false;
    fakeFacets(impl, {
      addObserver: async id => {
        if (id === slow && refusing) throw new Error("Not permitted.");
      },
    });
    // An open that waits on her account for the slow connection until it is let go.
    let parkedOpen = async () => {
      let release!: () => void;
      let parked = new Promise<void>(resolve => { release = resolve; });
      let waiting!: () => void;
      let reached = new Promise<void>(resolve => { waiting = resolve; });
      let user = {
        ...world.clientUser("carol"),
        getVerifier: async (accountId: number) => {
          if (accountId === 30) {
            waiting();
            await parked;
          }
          return world.clientUser("carol").getVerifier();
        },
      };
      let settled = impl.ensureObserver("carol", user, { gadgetId: GADGET }, undefined,
          new SharingOpen(impl, "carol-user", "gadget", { gadgetId: GADGET }));
      await reached;
      return { settled, release };
    };
    let refusal = {
      at: expect.any(Date), gadgetId: GADGET,
      connections: [{ gatekeeperId: slow, cause: "add_observer_threw" }],
    };

    // She opens the gadget in two tabs. The older open gets in with the accounts she had, which
    // changes nothing of her choices, and then the connection turns the newer one away.
    let older = await parkedOpen();
    let newer = await parkedOpen();
    older.release();
    await older.settled;
    refusing = true;
    newer.release();
    await expect(newer.settled).rejects.toThrow(/could not confirm/);
    expect(impl.storage.observers.get("carol")?.lastRefusal).toEqual(refusal);

    // The other way about: the newer is turned away first, and the older, which the connection
    // then admits, leaves what refused the newer where it is.
    older = await parkedOpen();
    newer = await parkedOpen();
    newer.release();
    await expect(newer.settled).rejects.toThrow(/could not confirm/);
    refusing = false;
    older.release();
    await older.settled;
    expect(impl.storage.observers.get("carol")?.lastRefusal).toEqual(refusal);

    // Her next open, with none beside it, gets in and clears it.
    await impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET }, undefined,
        new SharingOpen(impl, "carol-user", "gadget", { gadgetId: GADGET }));
    expect(impl.storage.observers.get("carol")?.lastRefusal).toBeUndefined();
  }));

  it("keeps the choices a concurrent admission to another gadget published", () =>
      withWorld(async world => {
    let { impl } = world;
    let other = CONN + 1;
    seedConnection(impl);
    seedConnection(impl, other);
    seedGadget(impl, GADGET, { C: CONN });
    seedGadget(impl, GADGET + 1, { D: other });
    world.roles.set("carol", { role: "use", gadgetIds: [GADGET, GADGET + 1] });
    // Her account can read nothing B reads from here on.
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));

    // Her admission to A waits on its account prompt while another tab admits her to B.
    let release!: () => void;
    let parked = new Promise<void>(resolve => { release = resolve; });
    let prompted!: () => void;
    let promptOpen = new Promise<void>(resolve => { prompted = resolve; });
    let admitA = impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET }, {
      configure: async (needs: { gatekeeperId: number }[]) => {
        prompted();
        await parked;
        return configureAll.configure(needs);
      },
    });
    await promptOpen;
    await impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET + 1 },
        configureAll);
    release();
    await admitA;

    // Finishing A keeps the choice B's admission published, so B's reads still check her.
    expect(accountIds(impl.storage.observers.get("carol")))
        .toEqual({ [CONN]: 20, [other]: 30 });
    await expect(impl.authorizeObservation(other, withSubresources(["secret"]),
        { from: "gadget", gadgetId: GADGET + 1 })).rejects.toThrow(/could not be confirmed/);
    expect(world.checks).toEqual([{ profileId: "carol", ids: ["secret"] }]);
  }));

  it("does not require a connection only another gadget binds", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl, GADGET);
    seedGadget(impl, GADGET + 1, { C: CONN });
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", "use");
    let asked: number[][] = [];
    let configure = {
      configure: async (needs: { gatekeeperId: number }[]) => {
        asked.push(needs.map(need => need.gatekeeperId));
        return configureAll.configure(needs);
      },
    };

    expect(impl.listObserverRequirements({ gadgetId: GADGET })).toEqual([]);
    await impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET }, configure);

    expect(asked).toEqual([]);
    expect(calls).toEqual([]);
    expect(impl.listObserverRequirements({ gadgetId: GADGET + 1 })
        .map((need: { gatekeeperId: number }) => need.gatekeeperId)).toEqual([CONN]);
  }));

  it("includes a gadget an agent spawner binds, with its requirements and connections", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    impl.storage.gatekeepers.put({
      id: 7, resourceTitle: "Spawner", class: fakeGatekeeperClass,
      creationSpec: { type: "agentSpawner", config: { displayName: "S", modelId: null } },
      bindings: { DESK: { target: GADGET + 1 } },
    });
    seedGadget(impl, GADGET, { SPAWN: 7 });
    seedGadget(impl, GADGET + 1, { C: CONN });
    seedGadget(impl, GADGET + 2);
    addRows(impl, gadget(GADGET + 1), CONN, ["driven"]);
    addRows(impl, gadget(GADGET + 2), CONN, ["unrelated"]);
    fakeFacets(impl);
    world.roles.set("carol", "use");

    // An agent spawned through A can drive B and hand back what B holds, so opening A is
    // verified against B's connection and B's history -- but not an unrelated gadget's.
    await impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET }, configureAll);

    expect(world.checks).toEqual([{ profileId: "carol", ids: ["driven"] }]);
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({ [CONN]: 20 });
  }));

  it("re-verifies against a scope that shrank mid-admission rather than keep a stale denial", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    impl.storage.gatekeepers.put({
      id: 7, resourceTitle: "Spawner", class: fakeGatekeeperClass,
      creationSpec: { type: "agentSpawner", config: { displayName: "S", modelId: null } },
      bindings: { DESK: { target: GADGET + 1 } },
    });
    seedGadget(impl, GADGET, { C: CONN, SPAWN: 7 });
    seedGadget(impl, GADGET + 1, { C: CONN });
    addRows(impl, gadget(GADGET), CONN, ["a"]);
    addRows(impl, gadget(GADGET + 1), CONN, ["driven"]);
    fakeFacets(impl);
    world.roles.set("carol", "use");
    // Her account can't read what B read. While that is being checked, the owner unbinds the
    // spawner, so opening A no longer reaches B -- through a connection A still binds.
    let unbound = false;
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => {
      if (ids.includes("driven") && !unbound) {
        unbound = true;
        impl.unbindWorkpiece(GADGET, "SPAWN");
      }
      return ids.filter(id => id === "driven");
    }));

    await impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET }, configureAll);

    expect(world.checks).toEqual([
      { profileId: "carol", ids: ["a", "driven"] },
      { profileId: "carol", ids: ["a"] },
    ]);
  }));

  it("keeps a recorded producer in its gadget's scope after the binding is gone", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    // A read through the connection once, then stopped binding it; its state may still hold
    // what it read.
    seedGadget(impl, GADGET);
    addRows(impl, gadget(GADGET), CONN, ["remembered"]);
    fakeFacets(impl);
    world.roles.set("carol", "use");
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));

    expect(impl.listObserverRequirements({ gadgetId: GADGET })
        .map((need: { gatekeeperId: number }) => need.gatekeeperId)).toEqual([CONN]);
    await expect(impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET },
        configureAll)).rejects.toThrow(/could not confirm/);
    // (A denial is re-prompted with the repair channel, so it may be checked more than once.)
    expect(world.checks.length).toBeGreaterThan(0);
    expect(world.checks.every(check => check.profileId === "carol" &&
        check.ids.length === 1 && check.ids[0] === "remembered")).toBe(true);
  }));

  it("lets a historical producer's new read through, dropping only that registration and " +
      "denying that choice", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl);
    addRows(impl, gadget(GADGET), CONN, ["remembered"]);
    world.roles.set("carol", "use");
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    await impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET }, configureAll);
    let record = impl.storage.observers.get("carol");

    // History requires admission, but no binding, hook, or spawner delivers this new read to her.
    let actionId = impl.storage.nextActionId.get();
    await impl.authorizeObservation(CONN,
        observation({ excludeObservers: [record.observerId] }), { from: "user" });
    expect(impl.storage.actions.get(actionId)).toMatchObject({
      gatekeeperId: CONN, type: "observation", state: "approved",
    });
    expect(callsTo(calls, "removeObserver")).toEqual([CONN]);
    expect(impl.storage.observers.get("carol")).toEqual({ ...record,
      accountChoices: { [CONN]: { ...record.accountChoices[CONN], denied: true } } });
  }));

  // Admission shares the observation path's answer validation (see refusingAnswers); a
  // verifyObserverAccess() denial is covered under "additive admission" below.
  it("fails closed when the chosen account's verifier can't be looked up", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    addRows(impl, WORKSPACE, CONN, ["a"]);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", "build");
    world.verifiers.set("carol", new Error("Invalid account selection for this service."));
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });

    let admission = impl.ensureObserver("carol", world.clientUser("carol"), "workspace");
    await expect(admission).rejects.toThrow(/could not confirm/);
    await expect(admission).rejects.toThrow(/Invalid account selection/);
    expect(callsTo(calls, "addObserver")).toEqual([]);
    expect(callsTo(calls, "verifyObserverAccess")).toEqual([]);
  }));

  it("re-verifies when a requirement lands while the account prompt is open", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    addRows(impl, WORKSPACE, CONN, ["a"]);
    fakeFacets(impl);
    world.roles.set("carol", "build");

    let release!: () => void;
    let prompted!: () => void;
    let promptOpen = new Promise<void>(resolve => { prompted = resolve; });
    let parked = new Promise<void>(resolve => { release = resolve; });
    let configureCb = {
      configure: async (needs: { gatekeeperId: number }[]) => {
        prompted();
        await parked;
        return configureAll.configure(needs);
      },
    };
    let admission = impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureCb);
    await promptOpen;

    // The owner reads more while Carol chooses an account; she is not an observer yet, so the
    // read is not checked against her -- her admission must pick it up instead.
    await impl.authorizeObservation(CONN, withSubresources(["b"]), { from: "user" });
    expect(world.checks).toEqual([]);
    release();
    await admission;

    expect(world.checks).toEqual([
      { profileId: "carol", ids: ["a"] },
      { profileId: "carol", ids: ["b"] },
    ]);
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({ [CONN]: 20 });
  }));

  it("checks only new requirements when one lands during verification", () =>
      withWorld(async world => {
    let { impl } = world;
    let other = CONN + 1;
    seedConnection(impl);
    seedConnection(impl, other);
    addRows(impl, WORKSPACE, CONN, ["a"]);
    addRows(impl, WORKSPACE, other, ["steady"]);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", "build");
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => {
      // The owner reads more through the connection while Carol is being checked.
      if (ids.includes("a")) addRows(impl, WORKSPACE, CONN, ["b"]);
      return [];
    }));

    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll);

    // The second pass registers her with every connection again, but asks only about the new
    // requirement; the connection with nothing new is not asked again.
    expect(world.checks.map(check => check.ids).toSorted()).toEqual([["a"], ["b"], ["steady"]]);
    expect(callsTo(calls, "addObserver").toSorted()).toEqual([CONN, CONN, other, other]);
    expect(callsTo(calls, "verifyObserverAccess").toSorted()).toEqual([CONN, CONN, other]);
    expect(accountIds(impl.storage.observers.get("carol")))
        .toEqual({ [CONN]: 20, [other]: 30 });
  }));

  it("denies a re-run whose addObserver() refuses after an earlier pass's succeeded", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    addRows(impl, WORKSPACE, CONN, ["a"]);
    let registrations = 0;
    // What the connection tracks itself grows during her first check.
    fakeFacets(impl, {
      addObserver: () => {
        if (++registrations > 1) throw new Error("can't read the tracked history");
      },
    });
    world.roles.set("carol", "build");
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => {
      // A read reporting a subresource lands too, so the pass re-runs.
      if (ids.includes("a")) addRows(impl, WORKSPACE, CONN, ["b"]);
      return [];
    }));

    let admission = impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll);
    await expect(admission).rejects.toThrow(/could not confirm/);
    await expect(admission).rejects.toThrow(/can't read the tracked history/);
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({});
  }));

  it("blocks an in-flight observation that a newly admitted collaborator cannot access", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    world.roles.set("carol", "build");
    world.roles.set("dave", "build");
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
    let release!: () => void;
    let parked = new Promise<void>(resolve => { release = resolve; });
    let reached!: () => void;
    let checking = new Promise<void>(resolve => { reached = resolve; });
    world.verifiers.set("carol", observerVerifier(() => world, "carol", async () => {
      reached();
      await parked;
      return [];
    }));
    world.verifiers.set("dave", observerVerifier(() => world, "dave", ids => ids));
    let before = impl.storage.nextActionId.get();

    let read = impl.authorizeObservation(CONN, withSubresources(["x"]),
        { from: "user" });
    await checking;
    // Dave's admission publishes while Carol's check is in flight.
    impl.storage.observers.put(
        { profileId: "dave", observerId: "obs-d", accountChoices: { [CONN]: { accountId: 30 } } });
    release();
    await expect(read).rejects.toThrow(/could not be confirmed/);
    expect(rows(impl, WORKSPACE)).toEqual([]);
    expect(impl.storage.nextActionId.get()).toBe(before);
    expect(impl.storage.actions.get(before)).toBeUndefined();
  }));

  it("asks use collaborators for no account for a connection their gadget doesn't reach", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl);
    addRows(impl, chat(1), CONN, ["chat-only"]);
    fakeFacets(impl);
    world.roles.set("carol", "use");
    world.roles.set("dave", "build");
    let asked: number[][] = [];
    // A direct-DO double supplying only the RPC method admission calls.
    let configure = {
      configure: async (needs: { gatekeeperId: number }[]) => {
        asked.push(needs.map(need => need.gatekeeperId));
        return needs.map(need => ({ gatekeeperId: need.gatekeeperId, accountId: need.gatekeeperId * 10 }));
      },
    } as unknown as NonNullable<Parameters<ObserverImpl["ensureObserver"]>[3]>;

    await impl.ensureObserver("carol", world.clientUser("carol"), grantOf("use"), configure);
    expect(asked).toEqual([]);
    expect(world.checks).toEqual([]);

    await impl.ensureObserver("dave", world.clientUser("dave"), "workspace", configure);
    expect(asked).toEqual([[CONN]]);
    expect(world.checks).toEqual([{ profileId: "dave", ids: ["chat-only"] }]);
  }));

  it("ignores reads outside a gadget's scope that land while its collaborator is verified", () =>
      withWorld(async world => {
    let { impl } = world;
    let unbound = CONN + 1;
    seedConnection(impl);
    seedConnection(impl, unbound);
    seedGadget(impl, GADGET, { C: CONN });
    addRows(impl, WORKSPACE, CONN, ["bound"]);
    fakeFacets(impl);
    world.roles.set("carol", "use");
    let reads = 0;
    world.verifiers.set("carol", observerVerifier(() => world, "carol", async () => {
      // The owner keeps reading through a connection nothing binds while Carol is checked.
      await impl.authorizeObservation(unbound,
          withSubresources([`unbound-${++reads}`]), { from: "user" });
      return [];
    }));

    await impl.ensureObserver("carol", world.clientUser("carol"), grantOf("use"), configureAll);

    expect(world.checks).toEqual([{ profileId: "carol", ids: ["bound"] }]);
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({ [CONN]: 20 });
  }));

  it("verifies existing reads through a connection that enters a gadget's scope mid-verification",
      () => withWorld(async world => {
    let { impl } = world;
    let later = CONN + 1;
    seedConnection(impl);
    seedConnection(impl, later);
    seedGadget(impl, GADGET, { C: CONN });
    addRows(impl, WORKSPACE, CONN, ["bound"]);
    addRows(impl, WORKSPACE, later, ["secret"]);
    fakeFacets(impl);
    world.roles.set("carol", "use");
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => {
      // Binding the connection widens the scope while she is being checked.
      seedGadget(impl, GADGET, { C: CONN, D: later });
      return ids.filter(id => id === "secret");
    }));

    await expect(impl.ensureObserver(
        "carol", world.clientUser("carol"), grantOf("use"), configureAll))
        .rejects.toThrow(/could not confirm/);
    expect(world.checks).toContainEqual({ profileId: "carol", ids: ["secret"] });
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({});
  }));

  it("admits against live requirements when an observed connection is removed during its prompt",
      () => withWorld(async world => {
    let { impl } = world;
    let removed = CONN - 1;
    seedConnection(impl, removed);
    seedConnection(impl);
    addRows(impl, WORKSPACE, removed, ["gone"]);
    addRows(impl, WORKSPACE, CONN, ["live"]);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", "build");

    let release!: () => void;
    let prompted!: () => void;
    let promptOpen = new Promise<void>(resolve => { prompted = resolve; });
    let parked = new Promise<void>(resolve => { release = resolve; });
    let configureCb = {
      configure: async (needs: { gatekeeperId: number }[]) => {
        prompted();
        await parked;
        return configureAll.configure(needs);
      },
    };
    let admission = impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureCb);
    await promptOpen;
    impl.removeGatekeeper(removed);
    release();
    await admission;

    // Nothing reached the removed connection, and only the live requirement was checked.
    expect(calls.filter(call => call.gatekeeperId === removed)).toEqual([]);
    expect(world.checks.flatMap(check => check.ids)).toContain("live");
    expect(world.checks.flatMap(check => check.ids)).not.toContain("gone");
    expect(impl.storage.observers.get("carol").accountChoices[CONN]?.accountId).toBe(20);
  }));

  it("checks accumulated requirements beyond one call's limit in batches", () =>
      withWorld(async world => {
    let { impl } = world;

    let ids = Array.from({ length: 10_001 }, (_, i) => String(i));
    seedConnection(impl);
    // One observation is held to its own limit, so the requirement accumulates over two.
    await expect(impl.authorizeObservation(CONN, withSubresources(ids), { from: "user" }))
        .rejects.toThrow(/at most 10000/);
    expect(requirements(impl, "build").size).toBe(0);
    await impl.authorizeObservation(CONN, withSubresources(ids.slice(0, 10_000)), { from: "user" });
    await impl.authorizeObservation(CONN, withSubresources(ids.slice(10_000)), { from: "user" });
    let required = requirements(impl, "build").get(CONN)!;
    expect(required.toSorted()).toEqual(ids.toSorted());

    world.roles.set("carol", "build");
    world.verifiers.set("carol", observerVerifier(() => world, "carol",
        batch => batch.filter(id => id === required.at(-1))));
    await expect(impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll))
        .rejects.toThrow(/could not confirm/);
    expect(world.checks).toContainEqual({ profileId: "carol", ids: required.slice(10_000) });
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({});

    world.verifiers.delete("carol");
    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll);
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({ [CONN]: 20 });
  }));

  it("verifies fully qualified IDs without conflating same-named resources", () =>
      withWorld(async world => {
    let { impl } = world;
    let first = "workspace-a/documents/shared";
    let second = "workspace-b/documents/shared";
    seedConnection(impl);
    seedConnection(impl, 3);
    addRows(impl, WORKSPACE, CONN, [first]);
    addRows(impl, WORKSPACE, 3, [second]);
    world.roles.set("carol", "build");
    world.verifiers.set("carol", observerVerifier(() => world, "carol",
        ids => ids.filter(id => id !== first)));

    await expect(impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll))
        .rejects.toThrow(/could not confirm/);
    expect(world.checks.some(check => check.ids.includes(second))).toBe(true);
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({});
    expect(rows(impl, WORKSPACE)).toEqual([`2:${first}`, `3:${second}`]);

    world.verifiers.delete("carol");
    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll);
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({ 2: 20, 3: 30 });

    // A grant for this leaf name in workspace A cannot authorize a read in workspace B.
    world.verifiers.set("carol", observerVerifier(() => world, "carol",
        ids => ids.filter(id => id !== first)));
    let before = impl.storage.nextActionId.get();
    await expect(impl.authorizeObservation(CONN, withSubresources([second]),
        { from: "user" })).rejects.toThrow(/could not be confirmed/);
    expect(world.checks.at(-1)).toEqual({ profileId: "carol", ids: [second] });
    expect(rows(impl, WORKSPACE)).toEqual([`2:${first}`, `3:${second}`]);
    expect(impl.storage.nextActionId.get()).toBe(before);
  }));
});

describe("a connection verified with the Workshop's own verifier", () => {
  // Asks for accounts as configureAll does, recording that it was asked.
  function recordingConfigure(prompts: number[][]) {
    return {
      configure: async (needs: { gatekeeperId: number }[]) => {
        prompts.push(needs.map(need => need.gatekeeperId));
        return configureAll.configure(needs);
      },
    } as any;
  }

  it("admits a collaborator as themselves, asking no account, and records no choice", () =>
      withWorld(async world => {
    let { impl } = world;
    let vendor = CONN + 1;
    seedKernelConnection(impl);
    seedConnection(impl, vendor);
    addRows(impl, WORKSPACE, CONN, ["global"]);
    let told: string[] = [];
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls, verify: verifyByUserId(new Set(["carol"]), told) });
    world.roles.set("carol", "build");
    let prompts: number[][] = [];

    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace",
        recordingConfigure(prompts));

    // Only the vendor's connection asked for an account; the built-in one was told who she is.
    expect(prompts).toEqual([[vendor]]);
    expect(told).toEqual(["carol"]);
    expect(callsTo(calls, "addObserver").toSorted()).toEqual([CONN, vendor]);
    expect(impl.storage.observers.get("carol").accountChoices)
        .toMatchObject({ [CONN]: { accountId: null }, [vendor]: { accountId: 30 } });
    // The share dialog's listing names it under ADMIN_CONNECTION_ID, asking no account for it.
    expect(impl.listObserverRequirements("workspace")).toEqual([
      { gatekeeperId: CONN, vendorId: ADMIN_CONNECTION_ID, resourceTitle: "Deployment admin",
        resourceUrl: undefined, resourceTypeId: undefined },
      expect.objectContaining({ gatekeeperId: vendor, vendorId: "vendor" }),
    ]);
  }));

  it("lists the admin connection for a gadget reaching it, with the route that does", () =>
      withWorld(async world => {
    let { impl } = world;
    seedKernelConnection(impl);
    seedGadget(impl, GADGET + 1, { ADMIN: CONN });
    seedGadget(impl, GADGET, { HELPER: GADGET + 1 });

    expect(impl.listObserverRequirements({ gadgetId: GADGET })).toEqual([{
      gatekeeperId: CONN, vendorId: ADMIN_CONNECTION_ID, resourceTitle: "Deployment admin",
      resourceUrl: undefined, resourceTypeId: undefined,
      paths: [[{ type: "gadget", id: GADGET + 1, title: "G" }]],
    }]);
  }));

  it("refuses at once, with no prompt and no account named, when it denies", () =>
      withWorld(async world => {
    let { impl } = world;
    seedKernelConnection(impl);
    addRows(impl, WORKSPACE, CONN, ["global"]);
    let told: string[] = [];
    fakeFacets(impl, { verify: verifyByUserId(new Set(), told) });
    world.roles.set("carol", "build");
    let prompts: number[][] = [];

    let refusal = impl.ensureObserver("carol", world.clientUser("carol"), "workspace",
        recordingConfigure(prompts));
    await expect(refusal).rejects.toThrow(
        "This workspace could not confirm that you are permitted to observe all of the data it " +
        "has accessed:\nDeployment admin — Your account can't access some of the data read " +
        "from this resource.");
    // One pass: a refusal no account can repair is not offered again.
    expect(told).toEqual(["carol"]);
    expect(prompts).toEqual([]);
    expect(impl.storage.observers.get("carol").accountChoices).toEqual({});
  }));

  it("admits to a gadget whose agent spawner binds it only a deployment admin", () =>
      withWorld(async world => {
    let { impl } = world;
    seedKernelConnection(impl);
    impl.storage.gatekeepers.put({
      id: 7, resourceTitle: "Spawner", class: fakeGatekeeperClass,
      creationSpec: { type: "agentSpawner", config: { displayName: "S", modelId: null } },
      bindings: { ADMIN: { target: CONN } },
    });
    seedGadget(impl, GADGET, { SPAWN: 7 });
    addRows(impl, gadget(GADGET), CONN, ["global"]);
    let told: string[] = [];
    fakeFacets(impl, { verify: verifyByUserId(new Set(["carol"]), told) });
    world.roles.set("carol", "use");
    world.roles.set("dave", "use");

    // An agent spawned through the gadget holds the connection, so opening the gadget is verified
    // against it.
    await impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET }, configureAll);
    await expect(impl.ensureObserver("dave", world.clientUser("dave"), { gadgetId: GADGET },
        configureAll)).rejects.toThrow("could not confirm that you are permitted");
    expect(told).toEqual(["carol", "dave"]);
  }));

  it("checks each read against an admitted collaborator as themselves", () =>
      withWorld(async world => {
    let { impl } = world;
    seedKernelConnection(impl);
    let allowed = new Set(["carol"]);
    let told: string[] = [];
    fakeFacets(impl, { verify: verifyByUserId(allowed, told) });
    world.roles.set("carol", "build");
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: null } } });

    await impl.authorizeObservation(CONN, withSubresources(["global"]), { from: "user" });
    expect(told).toEqual(["carol"]);
    expect(rows(impl, WORKSPACE)).toEqual(["2:global"]);

    allowed.clear();
    await expect(impl.authorizeObservation(CONN, withSubresources(["global"]), { from: "user" }))
        .rejects.toThrow(/could not be confirmed/);
    expect(told).toEqual(["carol", "carol"]);
  }));
});

describe("additive admission", () => {
  it("denies an addObserver refusal with no recorded requirements, never asking " +
      "verifyObserverAccess", () => withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    let calls: FacetCall[] = [];
    fakeFacets(impl, {
      calls,
      addObserver: () => { throw new Error("This account can't read the sheet."); },
    });
    world.roles.set("carol", "build");

    await expect(impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll))
        .rejects.toThrow(/Connection 2 .*can't read the sheet/);
    expect(callsTo(calls, "addObserver")).toContain(CONN);
    expect(callsTo(calls, "verifyObserverAccess")).toEqual([]);
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({});
  }));

  it("denies a recorded requirement the account can't read even though addObserver accepted",
      () => withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    addRows(impl, WORKSPACE, CONN, ["a"]);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", "build");
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });

    let admission = impl.ensureObserver("carol", world.clientUser("carol"), "workspace");
    await expect(admission).rejects.toThrow(/could not confirm/);
    await expect(admission).rejects.toThrow(/can't access some of the data/);
    expect(callsTo(calls, "addObserver")).toEqual([CONN]);
    expect(world.checks).toEqual([{ profileId: "carol", ids: ["a"] }]);
    // A returning observer keeps her registrations and her record.
    expect(callsTo(calls, "removeObserver")).toEqual([]);
    expect(impl.storage.observers.get("carol"))
        .toEqual({ profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
  }));

  it("asks verifyObserverAccess only of connections with recorded requirements", () =>
      withWorld(async world => {
    let { impl } = world;
    let unrecorded = 1;
    seedConnection(impl, unrecorded);
    seedConnection(impl);
    addRows(impl, WORKSPACE, CONN, ["a"]);
    // A read omitting subresources records nothing to check either.
    await impl.authorizeObservation(unrecorded, observation(), { from: "user" });
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", "build");

    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll);

    // Every connection registered her; only the one with requirements checked them.
    expect(callsTo(calls, "addObserver").toSorted()).toEqual([unrecorded, CONN]);
    expect(callsTo(calls, "verifyObserverAccess")).toEqual([CONN]);
    expect(world.checks).toEqual([{ profileId: "carol", ids: ["a"] }]);
    let record = impl.storage.observers.get("carol");
    expect(accountIds(record)).toEqual({ [unrecorded]: 10, [CONN]: 20 });
    // Both gates ran for the identity that was then persisted.
    expect(new Set(calls.flatMap(call => call.observerIds))).toEqual(new Set([record.observerId]));

    // The gatekeeper still names observers to exclude, and is still blocked by them.
    await expect(impl.authorizeObservation(unrecorded,
        observation({ excludeObservers: [record.observerId] }), { from: "user" }))
        .rejects.toThrow(/not permitted to see/);
  }));

  // A deploy that resets the User DO or the facet with a call in flight fails it with a retryable
  // error ("This script has been upgraded."); both calls only read, so each is made once more.
  // Carol has her account chosen already and no prompt to choose again, so only that retry can
  // admit her.
  const lostConnection = () =>
      Object.assign(new Error("This script has been upgraded."), { retryable: true });
  const chosen = { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } };

  it("asks a fresh User DO stub again for a verifier a lost connection cut off", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", "build");
    impl.storage.observers.put(chosen);
    // The first getVerifier() fails whichever stub makes it, and that stub is broken for good, as
    // a reset leaves it; stubs minted after it work.
    let mint = world.clientUser;
    let broken: object | undefined;
    let resolved: unknown[][] = [];
    let user = () => {
      let stub = {
        ...mint("carol"), id: "carol",
        getVerifier: async (...args: unknown[]) => {
          broken ??= stub;
          if (broken === stub) throw lostConnection();
          resolved.push(args);
          return await mint("carol").getVerifier(...args);
        },
      };
      return stub;
    };
    world.clientUser = user;

    await impl.ensureObserver("carol", user(), "workspace");

    // A second stub resolved her chosen account, and she registered with its verifier.
    expect(resolved).toEqual([[20, "vendor"]]);
    expect(calls).toEqual([{ method: "addObserver", gatekeeperId: CONN, observerIds: ["obs-c"] }]);
  }));

  it("keeps the fresh User DO stub for the next pass, its retry unspent", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    fakeFacets(impl);
    world.roles.set("carol", "build");
    impl.storage.observers.put(chosen);
    // A reset breaks the first stub to reach her User DO. A read recorded during the lookup that
    // recovers makes the pass run again, and a second reset breaks the first live stub that pass
    // reaches; a stub minted after both works.
    let mint = world.clientUser;
    let broken = new Set<object>();
    let resetPending = true;
    let resolved = 0;
    let user = () => {
      let stub = {
        ...mint("carol"), id: "carol",
        getVerifier: async (...args: unknown[]) => {
          if (broken.has(stub)) throw lostConnection();
          if (resetPending) {
            resetPending = false;
            broken.add(stub);
            throw lostConnection();
          }
          if (++resolved === 1) {
            addRows(impl, WORKSPACE, CONN, ["a"]);
            resetPending = true;
          }
          return await mint("carol").getVerifier(...args);
        },
      };
      return stub;
    };
    world.clientUser = user;

    await impl.ensureObserver("carol", user(), "workspace");

    expect(resolved).toBe(2);
    expect(world.checks).toEqual([{ profileId: "carol", ids: ["a"] }]);
  }));

  it("asks a fresh facet again for an access check a lost connection cut off", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    addRows(impl, WORKSPACE, CONN, ["a"]);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    // The first facet asked is broken for good, as a reset leaves it; facets minted after it work.
    let mint = impl.getGatekeeperFacet;
    let broken: object | undefined;
    impl.getGatekeeperFacet = async (id: number) => {
      let facet = await mint(id);
      let stub = {
        ...facet,
        verifyObserverAccess: (...args: unknown[]) => {
          broken ??= stub;
          if (broken === stub) throw lostConnection();
          return facet.verifyObserverAccess(...args);
        },
      };
      return stub;
    };
    world.roles.set("carol", "build");
    impl.storage.observers.put(chosen);

    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace");

    expect(callsTo(calls, "verifyObserverAccess")).toEqual([CONN]);
    expect(world.checks).toEqual([{ profileId: "carol", ids: ["a"] }]);
  }));

  it("replaces a User DO stub a reset broke once for every binding it failed", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl, CONN + 1);
    seedConnection(impl);
    fakeFacets(impl);
    world.roles.set("carol", "build");
    impl.storage.observers.put({ ...chosen,
      accountChoices: { ...chosen.accountChoices, [CONN + 1]: { accountId: 30 } } });
    // Both bindings' lookups go through the first stub, which is broken for good, as a reset leaves
    // it; stubs minted after it work.
    let mint = world.clientUser;
    let broken: object | undefined;
    let minted = 0;
    let user = () => {
      minted++;
      let stub = {
        ...mint("carol"), id: "carol",
        getVerifier: async (...args: unknown[]) => {
          broken ??= stub;
          if (broken === stub) throw lostConnection();
          return await mint("carol").getVerifier(...args);
        },
      };
      return stub;
    };
    world.clientUser = user;

    await impl.ensureObserver("carol", user(), "workspace");

    // The stub passed in, and one replacement both bindings shared.
    expect(minted).toBe(2);
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({ [CONN]: 20, [CONN + 1]: 30 });
  }));

  it("replaces a stub a sibling binding's retry found broken rather than retry on it", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl, CONN + 1);
    seedConnection(impl);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", "build");
    impl.storage.observers.put({ ...chosen,
      accountChoices: { ...chosen.accountChoices, [CONN + 1]: { accountId: 30 } } });
    // A reset breaks the first stub, failing both lookups, and a second reset breaks the stub the
    // first retry is made on; both are broken for good, as a reset leaves them, and later stubs work.
    let mint = world.clientUser;
    let stubs: object[] = [];
    let user = () => {
      let stub = {
        ...mint("carol"), id: "carol",
        getVerifier: async (...args: unknown[]) => {
          if (stubs.indexOf(stub) < 2) throw lostConnection();
          return await mint("carol").getVerifier(...args);
        },
      };
      stubs.push(stub);
      return stub;
    };
    world.clientUser = user;
    // The second retry waits until the first has failed.
    let random = vi.spyOn(Math, "random").mockReturnValueOnce(0).mockReturnValueOnce(0.4);
    try {
      await expect(impl.ensureObserver("carol", user(), "workspace"))
          .rejects.toThrow(/could not confirm/);
    } finally {
      random.mockRestore();
    }

    // The first retry spent, the second went through a third stub and registered her.
    expect(stubs).toHaveLength(3);
    expect(callsTo(calls, "addObserver")).toHaveLength(1);
  }));

  it("looks up ambient accounts through a fresh stub once a verifier lookup found it broken", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    let calls: FacetCall[] = [];
    fakeFacets(impl, { calls });
    world.roles.set("carol", "build");
    impl.storage.observers.put(chosen);
    const AMBIENT = CONN + 1;
    // Resets break the first two stubs, failing the lookup and its retry, and every call through
    // them after; later stubs work. The retry's failure lands with an ambient connection added, so
    // the pass runs again, looking up her provided accounts.
    let mint = world.clientUser;
    let stubs: object[] = [];
    let user = () => {
      let stub = {
        ...mint("carol"), id: "carol",
        getVerifier: async (...args: unknown[]) => {
          if (stubs.indexOf(stub) === 1 && !impl.storage.gatekeepers.get(AMBIENT)) {
            impl.storage.gatekeepers.put({
              id: AMBIENT, resourceTitle: "Library", class: fakeGatekeeperClass,
              creationSpec: { type: "ambient", vendorId: "library", accountId: 7 },
            });
          }
          if (stubs.indexOf(stub) < 2) throw lostConnection();
          return await mint("carol").getVerifier(...args);
        },
        listProvidedAccounts: async () => {
          if (stubs.indexOf(stub) < 2) throw lostConnection();
          return [{ vendorId: "library", accountId: 7, description: { singleton: true } }];
        },
      };
      stubs.push(stub);
      return stub;
    };
    world.clientUser = user;

    await impl.ensureObserver("carol", user(), "workspace");

    expect(stubs).toHaveLength(3);
    expect(accountIds(impl.storage.observers.get("carol"))).toEqual({ [CONN]: 20, [AMBIENT]: 7 });
    expect(callsTo(calls, "addObserver").toSorted()).toEqual([CONN, AMBIENT]);
  }));

  it("asks a fresh User DO stub again for a verifier a live read's lost connection cut off", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    world.roles.set("carol", "build");
    await impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll);
    // Her first stub the read reaches is broken for good, as a reset leaves it; stubs minted after
    // it work.
    let mint = world.clientUser;
    let broken: object | undefined;
    world.clientUser = (profileId: string) => {
      let stub = {
        ...mint(profileId), id: profileId,
        getVerifier: async (...args: unknown[]) => {
          broken ??= stub;
          if (broken === stub) throw lostConnection();
          return await mint(profileId).getVerifier(...args);
        },
      };
      return stub;
    };

    await impl.authorizeObservation(CONN, withSubresources(["x"]), { from: "user" });

    expect(world.checks).toEqual([{ profileId: "carol", ids: ["x"] }]);
  }));
});

describe("unconfirmed access", () => {
  const { cancelled, notAsked, disconnected } = ACCESS_CONFIRMATION_ERROR_CODES;

  it.each([
    { answer: "cancels", rejection: () => createAccessConfirmationError(cancelled), code: cancelled },
    { answer: "chooses not to ask", rejection: () => createAccessConfirmationError(notAsked),
      code: notAsked },
    // What a client whose connection was lost while it asked fails with.
    { answer: "fails without a code", rejection: () => new Error("RPC session was shut down"),
      code: disconnected },
  ])("refuses a gadget admission whose client $answer with a code naming the workspace and gadget",
      ({ rejection, code }) => withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl, GADGET, { C: CONN });
    world.roles.set("carol", "use");

    let refusal = await impl.ensureObserver("carol", world.clientUser("carol"), { gadgetId: GADGET },
        { configure: async () => { throw rejection(); } }).catch((err: unknown) => err);
    expect(getAccessConfirmationErrorCode(refusal)).toBe(code);
    expect(refusal).toMatchObject({ workspaceId: impl.ctx.id.toString(), gadgetId: GADGET });
  }));

  it("refuses a workspace admission with no way to ask as not asked, naming no gadget", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    world.roles.set("carol", "build");

    let refusal = await impl.ensureObserver("carol", world.clientUser("carol"), "workspace")
        .catch((err: unknown) => err);
    expect(getAccessConfirmationErrorCode(refusal)).toBe(notAsked);
    expect(refusal).toMatchObject({ workspaceId: impl.ctx.id.toString() });
    expect(refusal).not.toHaveProperty("gadgetId");
  }));
});

describe("pending creation", () => {
  it("audits simulated reads without external permissions, then checks the approved real resource",
      async () => {
    let name = `observer-ledger-creation-${++doCounter}`;
    let real = false;
    let gatekeeperId!: number;
    let facet = () => ({
      describe: async () => ({
        url: `https://example.com/${real ? "real" : "simulated"}`,
        title: real ? "Real" : "Simulated", snippet: "", suggestedBindingName: "N", tsType: "N",
      }),
      verifyObserverAccess: verifyEachObserver,
      addObserver: async () => {},
      removeObserver: async () => {},
      applyCreation: async () => {
        real = true;
        return { class: {}, resourceUrl: "https://example.com/real" };
      },
      startSession: async (queue: ObservationAuthorizer) => ({
        read: (description: ObservationDescription) => queue.authorizeObservation(description),
      }),
    });

    await inOverseer(name, async world => {
      let { impl } = world;
      impl.env = { ...impl.env, BLUEPRINTS: { get: async () => null } };
      impl.ownerId = "owner";
      // The chat the creation is submitted from.
      impl.storage.chatMeta.put({ id: 1, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });
      impl.traceAgentActionApproval = () => {};
      impl.wrapUserDo = (user: unknown) => user;
      let sharing = await impl.getSharingManager();
      impl.getSharingManager = async () => ({
        ...sharing, computeAffectedByOwnerInvitesOnly: () => [],
      });
      impl.users = {
        idFromName: (id: string) => id,
        idFromString: (id: string) => id,
        get: (id: string) => ({
          ...world.clientUser(id),
          createResourceGatekeeper: async () => ({
            class: {}, typeUrlPattern: "https://example.com/*",
            action: { title: "Create", description: "Create", implementsRevert: false },
          }),
        }),
      };
      impl.getGatekeeperFacet = async () => facet();

      let leave = impl.joinSession({ kind: "build", profileId: "carol" });
      try {
        ({ gatekeeperId } = await impl.createExternalResource(1, {
          vendorId: "vendor", resourceUrlPattern: "https://example.com/*", title: "New",
          bindingName: "N",
        }));
        let session = await impl.openGatekeeperSession(
            gatekeeperId, await impl.getGatekeeperFacet(gatekeeperId), { from: "user" });
        let before = impl.storage.nextActionId.get();
        await session.read(withSubresources(["simulated-id"], {
          containsRestrictedData: true, ownerInvitesOnly: true,
        }));
        expect(impl.storage.actions.get(before)).toMatchObject({
          gatekeeperId, type: "observation", state: "approved",
        });
        expect(impl.storage.actions.get(before).description.subresources).toBeUndefined();
        expect(impl.storage.nextActionId.get()).toBe(before + 1);
        expect(impl.storage.ownerInvitesOnly.get()).toBe(true);
        expect(await impl.authorizeFetch({ from: "agent", chatId: 1 }, undefined, "GET",
            "https://example.com/"))
            .toEqual({ allowed: false, message: expect.stringMatching(/observed sensitive data/) });
        seedGadget(impl);
        for (let role of ["build", "use"] as const) {
          expect(impl.listObserverRequirements(grantOf(role))).toEqual([]);
          await impl.ensureObserver("carol", world.clientUser("carol"), grantOf(role));
        }
        expect(world.checks).toEqual([]);
        expect(world.restarts).toEqual([]);
        expect(impl.gatekeeperUsable(gatekeeperId)).toBe(true);

        // Let the simulated collaborator session close so approval can be exercised in this DO
        // without its normal access restart quarantining the real connection until a reset.
        leave();
        let [creation] = impl.storage.actions.pendingByGatekeeper.get(gatekeeperId);
        await impl.applyPendingAction(creation,
            { type: "user", id: "owner", name: "Owner" }, { creator: {}, configuration: null });
        expect(impl.storage.actions.get(creation.id).state).toBe("approved");
        expect([...impl.storage.gatekeepers.list()].map((record: GatekeeperRecord) => record.id))
            .toEqual([gatekeeperId]);
        expect(impl.storage.gatekeepers.get(gatekeeperId)).toMatchObject({
          id: gatekeeperId, creationSpec: { resourceUrl: "https://example.com/real" },
        });
        // Once approved, a read reporting subresources is checked and recorded like any other.
        let approvedSession = await impl.openGatekeeperSession(
            gatekeeperId, await impl.getGatekeeperFacet(gatekeeperId), { from: "user" });
        await approvedSession.read(withSubresources(["real-id"]));
        expect(rows(impl, WORKSPACE)).toEqual([`${gatekeeperId}:real-id`]);
        expect(world.restarts).toEqual([]);
        expect(impl.gatekeeperUsable(gatekeeperId)).toBe(true);
      } finally {
        leave();
      }
    });

    await abortAllDurableObjects();

    await inOverseer(name, async world => {
      let { impl } = world;
      impl.getGatekeeperFacet = async () => facet();
      let realSession = await impl.openGatekeeperSession(
          gatekeeperId, await impl.getGatekeeperFacet(gatekeeperId), { from: "user" });

      world.roles.set("carol", "build");
      await impl.ensureObserver("carol", world.clientUser("carol"), "workspace", configureAll);
      world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
      let beforeDenied = impl.storage.nextActionId.get();
      await expect(realSession.read(withSubresources(["next-id"])))
          .rejects.toThrow(/could not be confirmed/);
      expect(impl.storage.nextActionId.get()).toBe(beforeDenied);
      expect(rows(impl, WORKSPACE)).toEqual([`${gatekeeperId}:real-id`]);
      world.verifiers.delete("carol");
      await realSession.read(withSubresources(["next-id"]));
      expect(world.checks).toEqual([
        { profileId: "carol", ids: ["real-id"] },
        { profileId: "carol", ids: ["next-id"] },
        { profileId: "carol", ids: ["next-id"] },
      ]);
      expect(rows(impl, WORKSPACE))
          .toEqual([`${gatekeeperId}:next-id`, `${gatekeeperId}:real-id`]);
    });
  });
});

describe("connection removal", () => {
  it.each(["build", "use"] as const)(
      "ignores a removed connection's retained requirements at %s admission, keeping its audit history across restarts",
      async role => {
    let name = `observer-ledger-removal-${++doCounter}`;
    let auditId = -1;
    let liveAuditId = -1;
    await inOverseer(name, async ({ impl }) => {
      seedConnection(impl);
      seedConnection(impl, 3);
      seedGadget(impl);
      auditId = impl.storage.nextActionId.get();
      await impl.authorizeObservation(CONN,
          withSubresources(["removed/first"], { title: "Retained read" }), { from: "user" });
      liveAuditId = impl.storage.nextActionId.get();
      await impl.authorizeObservation(3, withSubresources(["live/workspace"]),
          { from: "user" });
      for (let context of [WORKSPACE, chat(1), chat(99), gadget(GADGET), gadget(999)]) {
        addRows(impl, context, CONN, ["removed/read"]);
        addRows(impl, context, 3, ["live/read"]);
      }
      impl.bindWorkpiece(GADGET, "REMOVED", CONN);
      impl.bindWorkpiece(GADGET, "LIVE", 3);

      impl.removeGatekeeper(CONN);

      expect(impl.storage.gatekeepers.get(CONN)).toBeUndefined();
      expect(impl.storage.gatekeepers.get(3)).toBeDefined();
      // The removed connection's records stay in the audit log.
      for (let context of [chat(1), chat(99), gadget(GADGET), gadget(999)]) {
        expect(rows(impl, context)).toEqual(["2:removed/read", "3:live/read"]);
      }
      expect(impl.storage.gadgets.get(GADGET).bindings).toEqual({ LIVE: { target: 3 } });
      expect(impl.storage.actions.get(auditId)).toMatchObject({
        gatekeeperId: CONN, type: "observation", state: "approved",
        description: { title: "Retained read", subresources: ["removed/first"] },
      });
      expect(impl.storage.actions.get(liveAuditId).gatekeeperId).toBe(3);
    });

    await abortAllDurableObjects();

    await inOverseer(name, async world => {
      let { impl } = world;
      fakeFacets(impl);
      world.roles.set("carol", role);
      world.verifiers.set("carol", observerVerifier(() => world, "carol",
          ids => ids.filter(id => !id.startsWith("live/"))));

      await impl.ensureObserver("carol", world.clientUser("carol"), grantOf(role), configureAll);

      expect(world.checks).toEqual([
        { profileId: "carol", ids: expect.arrayContaining(["live/workspace", "live/read"]) },
      ]);
      expect(impl.listObserverRequirements(grantOf(role))
          .map((need: { gatekeeperId: number }) => need.gatekeeperId))
          .toEqual([3]);
      expect(accountIds(impl.storage.observers.get("carol"))).toEqual({ 3: 30 });
      expect(impl.storage.gatekeepers.get(CONN)).toBeUndefined();
      expect(impl.storage.actions.get(auditId)).toMatchObject({
        gatekeeperId: CONN, description: { subresources: ["removed/first"] },
      });
      expect(impl.storage.actions.get(liveAuditId).gatekeeperId).toBe(3);
    });
  });
});

describe("direct context authorization", () => {
  it("records chat reads only in that chat and checks build, not use, collaborators", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl);
    addRows(impl, WORKSPACE, CONN, ["workspace"]);
    addRows(impl, gadget(GADGET), CONN, ["gadget"]);
    addRows(impl, chat(2), CONN, ["other-chat"]);
    world.roles.set("bob", "build");
    world.roles.set("carol", "use");
    for (let profileId of ["bob", "carol"]) {
      impl.storage.observers.put(
          { profileId, observerId: `obs-${profileId}`, accountChoices: { [CONN]: { accountId: 20 } } });
    }
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));

    impl.isLiveExecution = (chatId: number, id: string) => chatId === 1 && id === "e1";
    await impl.authorizeObservation(CONN, withSubresources(["read"]),
        { from: "agent", chatId: 1 }, "e1");

    expect(world.checks).toEqual([{ profileId: "bob", ids: ["read"] }]);
    expect(rows(impl, chat(1))).toEqual(["2:read"]);
    expect(rows(impl, chat(2))).toEqual(["2:other-chat"]);
    expect(rows(impl, gadget(GADGET))).toEqual(["2:gadget"]);
    expect(rows(impl, WORKSPACE)).toEqual(["2:workspace"]);

    impl.isLiveExecution = () => false;
    let before = impl.storage.nextActionId.get();
    await expect(impl.authorizeObservation(CONN, withSubresources(["late"]),
        { from: "agent", chatId: 1 }, "e1"))
        .rejects.toThrow(/has ended/);
    expect(rows(impl, chat(1))).toEqual(["2:read"]);
    expect(impl.storage.nextActionId.get()).toBe(before);
    // The fence covers only reads reporting subresources; one omitting them is unaffected.
    await impl.authorizeObservation(CONN, observation(), { from: "agent", chatId: 1 }, "e1");
    expect(impl.storage.nextActionId.get()).toBe(before + 1);
    expect(rows(impl, chat(1))).toEqual(["2:read"]);
  }));

  it("refuses a read whose execution ends while observer verification is in flight", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    world.roles.set("bob", "build");
    impl.storage.observers.put(
        { profileId: "bob", observerId: "obs-b", accountChoices: { [CONN]: { accountId: 20 } } });
    let release!: () => void;
    let reached!: () => void;
    let parked = new Promise<void>(resolve => { release = resolve; });
    let checking = new Promise<void>(resolve => { reached = resolve; });
    world.verifiers.set("bob", observerVerifier(() => world, "bob", async () => {
      reached();
      await parked;
      return [];
    }));
    let live = "e1";
    impl.isLiveExecution = (chatId: number, id: string) => chatId === 1 && id === live;
    let before = impl.storage.nextActionId.get();
    let read = impl.authorizeObservation(CONN, withSubresources(["X"]),
        { from: "agent", chatId: 1 }, "e1");
    await checking;
    live = "e2";
    release();
    await expect(read).rejects.toThrow(/has ended/);
    expect(rows(impl, chat(1))).toEqual([]);
    expect(impl.storage.nextActionId.get()).toBe(before);
    expect(impl.storage.actions.get(before)).toBeUndefined();
  }));

  it("checks newly reachable collaborators when sharing changes during verification", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    world.roles.set("bob", "build");
    world.roles.set("carol", "use");
    for (let profileId of ["bob", "carol"]) {
      impl.storage.observers.put(
          { profileId, observerId: `obs-${profileId}`, accountChoices: { [CONN]: { accountId: 20 } } });
    }
    let release!: () => void;
    let reached!: () => void;
    let parked = new Promise<void>(resolve => { release = resolve; });
    let checking = new Promise<void>(resolve => { reached = resolve; });
    world.verifiers.set("bob", observerVerifier(() => world, "bob", async () => {
      reached();
      await parked;
      return [];
    }));
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    let before = impl.storage.nextActionId.get();
    let read = impl.authorizeObservation(CONN, withSubresources(["private"]),
        { from: "user", chatId: 1 });
    await checking;
    world.roles.set("carol", "build");
    release();

    await expect(read).rejects.toThrow(/could not be confirmed/);
    expect(world.checks.some(check => check.profileId === "carol")).toBe(true);
    expect(rows(impl, chat(1))).toEqual([]);
    expect(impl.storage.nextActionId.get()).toBe(before);
    expect(impl.storage.actions.get(before)).toBeUndefined();
  }));

  it("records gadget reads on the originating gadget and checks everyone who can reach it", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl);
    seedGadget(impl, GADGET + 1);
    addRows(impl, WORKSPACE, CONN, ["workspace"]);
    addRows(impl, chat(1), CONN, ["chat"]);
    addRows(impl, gadget(GADGET), CONN, ["other-gadget"]);
    addRows(impl, gadget(GADGET + 1), CONN, ["retained"]);
    world.roles.set("bob", "build");
    world.roles.set("carol", { role: "use", gadgetIds: [GADGET + 1] });
    for (let profileId of ["bob", "carol"]) {
      impl.storage.observers.put(
          { profileId, observerId: `obs-${profileId}`, accountChoices: { [CONN]: { accountId: 20 } } });
    }

    impl.bindWorkpiece(GADGET + 1, "DB", CONN);
    expect(impl.storage.gadgets.get(GADGET + 1).bindings.DB).toEqual({ target: CONN });
    impl.storage.defaultGadgetId.put(GADGET);
    let caller = { from: "gadget", chatId: 1, gadgetId: GADGET + 1 };
    await impl.authorizeObservation(CONN, withSubresources(["first"]), caller);
    await impl.authorizeObservation(CONN, withSubresources(["second"]), caller);

    expect(world.checks).toHaveLength(4);
    for (let profileId of ["bob", "carol"]) {
      expect(world.checks.filter(check => check.profileId === profileId)).toEqual([
        { profileId, ids: ["first"] },
        { profileId, ids: ["second"] },
      ]);
    }
    expect(rows(impl, gadget(GADGET + 1))).toEqual(["2:first", "2:retained", "2:second"]);
    expect(rows(impl, gadget(GADGET))).toEqual(["2:other-gadget"]);
    expect(rows(impl, chat(1))).toEqual(["2:chat"]);
    expect(rows(impl, WORKSPACE)).toEqual(["2:workspace"]);
  }));

  it("checks a gadget read only against collaborators whose gadgets reach that gadget", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    impl.storage.gatekeepers.put({
      id: 7, resourceTitle: "Spawner", class: fakeGatekeeperClass,
      creationSpec: { type: "agentSpawner", config: { displayName: "S", modelId: null } },
      bindings: { DESK: { target: GADGET } },
    });
    seedGadget(impl, GADGET, { C: CONN });
    seedGadget(impl, GADGET + 1, { C: CONN });
    seedGadget(impl, GADGET + 2, { SPAWN: 7 });
    world.roles.set("bob", "build");
    world.roles.set("carol", { role: "use", gadgetIds: [GADGET] });
    world.roles.set("dave", { role: "use", gadgetIds: [GADGET + 1] });
    world.roles.set("erin", { role: "use", gadgetIds: [GADGET, GADGET + 1, GADGET + 2] });
    // Frank holds a gadget whose agent spawner can drive A.
    world.roles.set("frank", { role: "use", gadgetIds: [GADGET + 2] });
    let everyone = ["bob", "carol", "dave", "erin", "frank"];
    // Every one of them has chosen an account for the shared connection and holds a session: for
    // those who use, a workspace shell, which can get any gadget they hold, opened or not.
    for (let profileId of everyone) {
      impl.storage.observers.put(
          { profileId, observerId: `obs-${profileId}`, accountChoices: { [CONN]: { accountId: 20 } } });
    }
    let checked = () => world.checks.map(check => check.profileId).toSorted();

    // A read A makes reaches A's holders (and build), not Dave, who holds only B on the same
    // connection.
    await impl.authorizeObservation(CONN, withSubresources(["a"]),
        { from: "gadget", gadgetId: GADGET });
    expect(checked()).toEqual(["bob", "carol", "erin", "frank"]);

    // Dave can't block it either: a denial from someone outside the audience is never asked.
    world.checks = [];
    world.verifiers.set("dave", observerVerifier(() => world, "dave", ids => ids));
    await impl.authorizeObservation(CONN, withSubresources(["a2"]),
        { from: "gadget", gadgetId: GADGET });
    expect(checked()).toEqual(["bob", "carol", "erin", "frank"]);
    expect(rows(impl, gadget(GADGET))).toEqual(["2:a", "2:a2"]);

    // A workspace read is in every gadget's scope, so everyone with access is checked -- and
    // Dave's denial blocks it.
    world.checks = [];
    await expect(impl.authorizeObservation(CONN, withSubresources(["w"]),
        { from: "user" })).rejects.toThrow(/could not be confirmed/);
    expect(checked()).toEqual(everyone);
    expect(rows(impl, WORKSPACE)).toEqual([]);
  }));

  it("never checks a gadget's read against someone who may only view that gadget", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl, GADGET, { C: CONN });
    seedGadget(impl, GADGET + 1, { C: CONN });
    // Carol was verified for A live, so she has an account choice for the connection B reads too.
    world.roles.set("carol",
        { role: "use", gadgetIds: [GADGET, GADGET + 1], viewOnly: [GADGET + 1] });
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-carol", accountChoices: { [CONN]: { accountId: 20 } } });
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));

    await impl.authorizeObservation(CONN, withSubresources(["b"]),
        { from: "gadget", gadgetId: GADGET + 1 });
    expect(world.checks).toEqual([]);
    expect(rows(impl, gadget(GADGET + 1))).toEqual(["2:b"]);

    // A's reads still answer to her.
    await expect(impl.authorizeObservation(CONN, withSubresources(["a"]),
        { from: "gadget", gadgetId: GADGET })).rejects.toThrow(/could not be confirmed/);
  }));

  it.each<[string, Access]>([
    ["build", "build"],
    ["use", { role: "use", gadgetIds: [GADGET, GADGET + 1] }],
  ])("checks a %s collaborator holding only gadget-link sessions as one who opens those gadgets",
      (_, role) => withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl, GADGET, { C: CONN });
    seedGadget(impl, GADGET + 1, { C: CONN });
    // Bob holds A and B, and was verified once, so he has an account choice; that account now
    // denies everything. He holds only what a link to A opened (openGadget()).
    world.roles.set("bob", role);
    impl.storage.observers.put(
        { profileId: "bob", observerId: "obs-bob", accountChoices: { [CONN]: { accountId: 20 } } });
    world.verifiers.set("bob", observerVerifier(() => world, "bob", ids => ids));
    world.holding.set("bob", [GADGET]);

    // What that session can't show doesn't answer to him: a chat's reads, and another gadget's.
    impl.isLiveExecution = (chatId: number, id: string) => chatId === 1 && id === "e1";
    await impl.authorizeObservation(CONN, withSubresources(["chat"]),
        { from: "agent", chatId: 1 }, "e1");
    await impl.authorizeObservation(CONN, withSubresources(["b"]),
        { from: "gadget", gadgetId: GADGET + 1 });
    expect(world.checks).toEqual([]);

    // A's reads, and the workspace's, which A includes, do.
    await expect(impl.authorizeObservation(CONN, withSubresources(["a"]),
        { from: "gadget", gadgetId: GADGET })).rejects.toThrow(/could not be confirmed/);
    await expect(impl.authorizeObservation(CONN, withSubresources(["w"]), { from: "user" }))
        .rejects.toThrow(/could not be confirmed/);

    // Holding only the link's shell, before he gets A, he sees no read at all.
    world.holding.set("bob", []);
    world.checks = [];
    await impl.authorizeObservation(CONN, withSubresources(["w2"]), { from: "user" });
    expect(world.checks).toEqual([]);
  }));

  it("never checks any read against someone who may only view every gadget they hold", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl, GADGET, { C: CONN });
    // Carol was narrowed to the snapshot after verifying, so her account choice survives.
    world.roles.set("carol", { role: "use", gadgetIds: [GADGET], viewOnly: [GADGET] });
    world.roles.set("dave", { role: "use", gadgetIds: [GADGET] });
    for (let profileId of ["carol", "dave"]) {
      impl.storage.observers.put(
          { profileId, observerId: `obs-${profileId}`, accountChoices: { [CONN]: { accountId: 20 } } });
    }
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));

    // A workspace read is in every gadget's scope, so Dave, who uses one, is still checked.
    await impl.authorizeObservation(CONN, withSubresources(["w"]), { from: "user" });
    expect(world.checks.map(check => check.profileId)).toEqual(["dave"]);
    expect(rows(impl, WORKSPACE)).toEqual(["2:w"]);
  }));

  it.each(["build", "use"] as const)(
      "does not commit a gadget read refused by a %s collaborator", role =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    seedGadget(impl);
    addRows(impl, gadget(GADGET), CONN, ["retained"]);
    world.roles.set("carol", role);
    impl.storage.observers.put(
        { profileId: "carol", observerId: "obs-c", accountChoices: { [CONN]: { accountId: 20 } } });
    world.verifiers.set("carol", observerVerifier(() => world, "carol", ids => ids));
    let before = impl.storage.nextActionId.get();

    await expect(impl.authorizeObservation(CONN, withSubresources(["denied"]),
        { from: "gadget", gadgetId: GADGET }))
        .rejects.toThrow(/could not be confirmed/);

    expect(world.checks).toEqual([{ profileId: "carol", ids: ["denied"] }]);
    expect(rows(impl, gadget(GADGET))).toEqual(["2:retained"]);
    expect(rows(impl, WORKSPACE)).toEqual([]);
    expect(impl.storage.nextActionId.get()).toBe(before);
    expect(impl.storage.actions.get(before)).toBeUndefined();
  }));

  it("refuses observations reporting subresources with no attributable context", () =>
      withWorld(async world => {
    let { impl } = world;
    seedConnection(impl);
    fakeFacets(impl);
    impl.storage.defaultGadgetId.put(GADGET);
    let before = impl.storage.nextActionId.get();

    // A gadget caller persisted before multi-gadget support has no gadgetId. Even a default
    // gadget and chatId do not make that historical caller attributable.
    await expect(impl.authorizeObservation(CONN, withSubresources(["x"]),
        { from: "gadget", chatId: 1 })).rejects.toThrow(/no attributable chat or gadget/);

    expect(impl.storage.nextActionId.get()).toBe(before);
  }));
});
