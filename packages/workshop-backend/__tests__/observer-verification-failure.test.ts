// What ensureObserver does with a binding it could not verify: every failure is collected and
// reported as a denial the user can act on, and no registration another admission may share is
// torn down.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding, like
// git-migration-do.test.ts); the gatekeeper facet and the client's User DO are the only fakes.

import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { SharingMetricInput } from "@gadgets/observability/metrics";
import {
  ACCESS_CONFIRMATION_ERROR_CODES, createAccessConfirmationError,
} from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import { SharingOpen } from "../src/sharing-metrics.js";
import type { GatekeeperRecord, ObserverRecord } from "../src/storage-schema/overseer-storage.js";

const recorded: SharingMetricInput[] = [];
vi.mock("@gadgets/observability/metrics", async (original) => ({
  ...await original<object>(),
  recordSharing: (input: SharingMetricInput) => recorded.push(input),
}));

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

type ObserverImpl = OverseerDurableObject["impl"];
type ObserverClientUser = Parameters<ObserverImpl["ensureObserver"]>[1];
type ObserverConfigureCallback = NonNullable<Parameters<ObserverImpl["ensureObserver"]>[3]>;

// Tests replace the facet factory, so the stored class is never instantiated.
const fakeGatekeeperClass = {} as unknown as GatekeeperRecord["class"];

// The account each choice of `record` names.
function accountIds(record: ObserverRecord | undefined): { [gatekeeperId: number]: number } {
  return Object.fromEntries(
      Object.entries(record?.accountChoices ?? {}).map(([id, choice]) => [id, choice.accountId]));
}

// Seed the owner profile id, so the sharing manager needs no User DO round trip.
function seedOwner(impl: ObserverImpl): void {
  impl.ownerProfileId = "owner";
}

function seedGatekeepers(impl: ObserverImpl, ids: number[] = [1, 2]): void {
  for (let id of ids) {
    impl.storage.gatekeepers.put({
      id,
      resourceTitle: `Connection ${id}`,
      class: fakeGatekeeperClass,
      creationSpec: {
        type: "gatekeeper",
        vendorId: "testvendor",
        resourceUrl: `https://example.com/${id}`,
        typeUrlPattern: "https://*",
      },
    });
  }
}

// Facets for every seeded connection, each registering observers through `hooks`.
function setObserverFacets(impl: ObserverImpl, hooks: {
  addObserver?(id: number, observerId: string, facet: object): Promise<void>;
  removeObserver?(id: number, observerId: string): Promise<void>;
} = {}): void {
  const getFacet = async (id: number) => {
    const facet = {
      addObserver: async (observerId: string) => {
        await hooks.addObserver?.(id, observerId, facet);
      },
      removeObserver: async (observerId: string) => {
        await hooks.removeObserver?.(id, observerId);
      },
    };
    return facet;
  };
  // These direct-DO tests exercise only the observer methods admission calls, not the full RPC
  // facet.
  impl.getGatekeeperFacet = getFacet as unknown as ObserverImpl["getGatekeeperFacet"];
}

// Direct-DO test doubles supply only the RPC methods admission exercises.
const configureAll = {
  configure: async (needs: {gatekeeperId: number}[]) =>
      needs.map(need => ({ gatekeeperId: need.gatekeeperId, accountId: need.gatekeeperId * 10 })),
} as unknown as ObserverConfigureCallback;

// A client User DO that always has the account and always mints a verifier.
const fakeClientUser = {
  getVerifier: async () => ({}),
  describeConnectedAccount: async () => null,
} as unknown as ObserverClientUser;

describe("a binding that fails verification", () => {
  it("refuses at once when the admin connection denies, with no prompt to repair an account",
      async () => {
    let stub = env.TEST_OVERSEER.getByName("observer-verify-kernel-refusal");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl, [1]);
      impl.storage.gatekeepers.put({
        id: 2, resourceTitle: "Deployment admin", class: fakeGatekeeperClass,
        creationSpec: { type: "admin" },
      });
      impl.storage.observers.put(
          { profileId: "alice", observerId: "obs-1", accountChoices: { 1: 10 } });
      // Both connections refuse her: the vendor's account, and the admin connection itself.
      setObserverFacets(impl, {
        addObserver: async () => { throw new Error("Not permitted."); },
      });
      let prompts = 0;
      let configure = {
        configure: async (needs: {gatekeeperId: number}[]) => {
          prompts++;
          return configureAll.configure(needs);
        },
      } as unknown as ObserverConfigureCallback;

      await expect(impl.ensureObserver("alice", fakeClientUser, "workspace", configure))
          .rejects.toThrow(
              "This workspace could not confirm that you are permitted to observe all of the " +
              "data it has accessed:\nDeployment admin — Not permitted.\n" +
              "Connection 1 (an account you have since disconnected) — Not permitted.");
      // An account could repair the vendor's refusal, but not the admin connection's.
      expect(prompts).toBe(0);
    });
  });

  it("reports a verifier rejection as a denial, not as the raw RPC error", async () => {
    let stub = env.TEST_OVERSEER.getByName("observer-verify-getverifier");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl);
      // Already-configured coverage for both gatekeepers, as a previous successful open left it.
      impl.storage.observers.put(
          { profileId: "alice", observerId: "obs-1", accountChoices: { 1: { accountId: 10 }, 2: { accountId: 20 } } });

      let removed: number[] = [];
      setObserverFacets(impl, { removeObserver: async id => { removed.push(id); } });

      // Gatekeeper 1's verifier never materializes: the client's User DO *rejects* (the
      // deterministic vendor-mismatch throw, or any cross-worker transport failure) rather than
      // returning null.
      let failingClientUser = {
        getVerifier: async (accountId: number) => {
          if (accountId === 10) throw new Error("account is for a different vendor");
          return {};
        },
        describeConnectedAccount: async () => null,
      } as unknown as ObserverClientUser;

      // The rejection is caught per binding like any other refusal, so with no repair channel the
      // open is denied with the descriptive message that names what to fix -- rather than the
      // transport error escaping mid-Promise.all.
      await expect(impl.ensureObserver("alice", failingClientUser, "workspace"))
          .rejects.toThrow(/could not confirm/);

      // Her registrations are what make gatekeepers name her in `excludeObservers`, so dropping
      // one would be fail-open.
      expect(removed).toEqual([]);

      // Neither producer's restricted reads are blocked, though -- both are verifiable, so
      // admission is the whole enforcement and nobody unverified can be watching.
      let restricted = { title: "t", description: "d", containsRestrictedData: true };
      await expect(impl.authorizeObservation(1, restricted, { from: "user" }))
          .resolves.toBeUndefined();
      await expect(impl.authorizeObservation(2, restricted, { from: "user" }))
          .resolves.toBeUndefined();
    });
  });

  it("keeps all of a returning observer's registrations, including ones this call added",
      async () => {
    let stub = env.TEST_OVERSEER.getByName("observer-verify-keeps-registration");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl);
      // Alice's previous open covered gatekeeper 1 only; gatekeeper 2 is a binding added since,
      // which she has never been verified against.
      impl.storage.observers.put(
          { profileId: "alice", observerId: "obs-1", accountChoices: { 1: { accountId: 10 } } });

      let removed: number[] = [];
      setObserverFacets(impl, {
        // The connection Alice was already admitted for has now revoked her access upstream.
        addObserver: async id => { if (id === 1) throw new Error("access revoked upstream"); },
        removeObserver: async id => { removed.push(id); },
      });

      await expect(impl.ensureObserver("alice", fakeClientUser, "workspace", configureAll))
          .rejects.toThrow(/could not confirm/);

      // Gatekeeper 1's registration predates this call and survives, so it keeps naming her in
      // `excludeObservers`. Gatekeeper 2's was created by this call -- but her persisted
      // observerId is shared with any concurrent open, which may have registered (and persisted)
      // the very same gatekeeper, so it is kept too: de-registering is the fail-open direction,
      // a spurious registration only blocks fail-closed until a later open re-verifies it.
      expect(removed).toEqual([]);
    });
  });

  it.each(["returning", "first-time"])(
      "a failed open does not roll back registrations a concurrent open published (%s observer)",
      async kind => {
    let stub = env.TEST_OVERSEER.getByName(`observer-verify-concurrent-${kind}`);
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl, [1, 2, 3]);
      // A returning Alice's record predates connections 2 and 3; a first-time Alice has none. Both
      // opens must register her with both under one observerId they share.
      if (kind === "returning") {
        impl.storage.observers.put(
            { profileId: "alice", observerId: "obs-1", accountChoices: { 1: { accountId: 10 } } });
      }

      let removed: number[] = [];
      let registered = new Set<string>();
      // Call A parks on connection 3's *verifier* -- deliberately outside the per-(observer,
      // gatekeeper) serialization of the addObserver RPCs themselves, which would otherwise queue
      // call B's registration behind a parked one. Connection 3 then admits only call B's
      // registration (the 1st): call A's attempts (the 2nd, and the 3rd after its repair
      // re-prompt) are refused.
      let releaseVerifier!: () => void;
      let verifierParked = new Promise<void>(resolve => { releaseVerifier = resolve; });
      let reached!: () => void;
      let verifierReached = new Promise<void>(resolve => { reached = resolve; });
      let gk3Verifiers = 0;
      // A local stand-in for the client's User DO, supplying only the methods admission calls.
      let parkingClientUser = {
        getVerifier: async (accountId: number) => {
          if (accountId === 30 && ++gk3Verifiers === 1) { reached(); await verifierParked; }
          return {};
        },
        describeConnectedAccount: async () => null,
      } as unknown as ObserverClientUser;
      let gk3Adds = 0;
      setObserverFacets(impl, {
        addObserver: async (id, observerId) => {
          registered.add(observerId);
          if (id === 3 && ++gk3Adds > 1) throw new Error("no access");
        },
        removeObserver: async id => { removed.push(id); },
      });

      // Call A registers her with connection 2, then parks before registering with connection 3.
      let callA = impl.ensureObserver("alice", parkingClientUser, "workspace", configureAll);
      callA.catch(() => {});  // asserted below; not unhandled in the meantime
      await verifierReached;

      // Call B -- the same observer opening concurrently -- verifies everything and publishes the
      // choices asserting all three registrations.
      await impl.ensureObserver("alice", fakeClientUser, "workspace", configureAll);
      expect(accountIds(impl.storage.observers.get("alice"))).toEqual({ 1: 10, 2: 20, 3: 30 });

      // Now connection 3 refuses call A terminally.
      releaseVerifier();
      await expect(callA).rejects.toThrow(/could not confirm/);

      // Call A also registered her with connection 2 before failing on 3, but must not roll that
      // back: the registration is keyed by the shared observerId, so removing it would delete the
      // one call B just made -- while B's published choices assert it exists, breaking every
      // future exclusion that names her.
      expect(removed).toEqual([]);
      let record = impl.storage.observers.get("alice");
      expect(accountIds(record)).toEqual({ 1: 10, 2: 20, 3: 30 });
      expect(registered).toEqual(new Set([record?.observerId]));
    });
  });

  it.each([
    { mode: "deleted", outcome: "verifies" },
    { mode: "replaced", outcome: "verifies" },
    { mode: "deleted", outcome: "fails" },
    { mode: "replaced", outcome: "fails" },
  ])("de-registers the id of an admission that $outcome after its record was $mode",
      async ({ mode, outcome }) => {
    let stub = env.TEST_OVERSEER.getByName(`observer-verify-stale-${mode}-${outcome}`);
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl);
      let registrations = new Set<string>();
      setObserverFacets(impl, {
        addObserver: async (id, observerId) => {
          // A failing admission is refused by connection 2 after connection 1 registered her.
          if (outcome === "fails" && id === 2) throw new Error("no access");
          registrations.add(`${id}:${observerId}`);
        },
        removeObserver: async (id, observerId) => { registrations.delete(`${id}:${observerId}`); },
      });

      // Alice loses access while her first admission waits on its account prompt: the teardown
      // deletes her record before the admission registers anything ("replaced": and a later
      // admission has since reserved a new one).
      let release!: () => void;
      let parked = new Promise<void>(resolve => { release = resolve; });
      let prompted!: () => void;
      let promptOpen = new Promise<void>(resolve => { prompted = resolve; });
      let admission = impl.ensureObserver("alice", fakeClientUser, "workspace", {
        configure: async (needs: {gatekeeperId: number}[]) => {
          prompted();
          await parked;
          return needs.map(need => ({ gatekeeperId: need.gatekeeperId, accountId: 10 }));
        },
      } as unknown as ObserverConfigureCallback);
      await promptOpen;
      impl.storage.observers.delete("alice");
      let replacement = { profileId: "alice", observerId: "obs-new", accountChoices: { 1: { accountId: 99 } } };
      if (mode === "replaced") impl.storage.observers.put(replacement);
      release();

      await expect(admission).rejects.toThrow(
          outcome === "fails" ? /could not confirm/ : /access to this workspace changed/);
      expect(impl.storage.observers.get("alice"))
          .toEqual(mode === "replaced" ? replacement : undefined);
      expect(registrations).toEqual(new Set());
    });
  });
});

// Admit "alice" to the workspace as an open would, returning the `sharing/v1` points it recorded
// for what `addObserver` made of it, called with the connection and the facet it went through.
async function recordedOpen(name: string, seed: (impl: ObserverImpl) => void,
                            addObserver?: (id: number, facet: object) => Promise<void>)
    : Promise<SharingMetricInput[]> {
  let stub = env.TEST_OVERSEER.getByName(name);
  return await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = instance["impl"];
    seedOwner(impl);
    // A workspace that exists: SharingOpen records nothing for one with no owner.
    impl.ownerId = "owner-user";
    seed(impl);
    impl.storage.observers.put(
        { profileId: "alice", observerId: "obs-1", accountChoices: { 1: 10, 2: 20 } });
    setObserverFacets(impl, {
      addObserver: addObserver && ((id, _observerId, facet) => addObserver(id, facet)),
    });
    recorded.length = 0;
    let open = new SharingOpen(impl, "alice-user", "workspace");
    await open.track(() =>
        impl.ensureObserver("alice", fakeClientUser, "workspace", configureAll, open))
        .catch(() => {});
    return [...recorded];
  });
}

// The `sharing/v1` points an open writes for what admission did with each failed binding (see
// SharingOpen).
describe("an open's recorded verification failures", () => {
  it("records a binding that still fails as what refused the open", async () => {
    let points = await recordedOpen("observer-metrics-refused", impl => seedGatekeepers(impl),
        async id => { if (id === 1) throw new Error("Not permitted."); });
    expect(points).toMatchObject([
      { eventType: "open", outcome: "refused", stage: "verify", reason: "verify_failed",
        connectionsInScope: 2 },
      { eventType: "connection.failed", vendorId: "testvendor", cause: "add_observer_threw",
        disposition: "refused" },
    ]);
  });

  it("records a binding that passes once asked again as repaired, in an admitted open",
      async () => {
    let attempts = 0;
    let points = await recordedOpen("observer-metrics-repaired", impl => seedGatekeepers(impl),
        async id => { if (id === 1 && attempts++ === 0) throw new Error("Expired."); });
    expect(points).toMatchObject([
      { eventType: "open", outcome: "admitted", stage: "verify" },
      { eventType: "connection.failed", vendorId: "testvendor", cause: "add_observer_threw",
        disposition: "repaired" },
    ]);
  });

  it("retries a lost connection on a fresh facet, writing no failure for it", async () => {
    let info = vi.spyOn(console, "info").mockImplementation(() => {});
    let calls = 0;
    let broken: object | undefined;
    let points: SharingMetricInput[];
    let events: Record<string, unknown>[];
    try {
      points = await recordedOpen("observer-metrics-connection-lost",
          impl => seedGatekeepers(impl), async (id, facet) => {
            if (id !== 1) return;
            calls++;
            // The first facet is broken for good, as a reset leaves it; facets minted after it work.
            broken ??= facet;
            if (broken === facet) {
              throw Object.assign(new Error("Network connection lost."), { retryable: true });
            }
          });
      events = info.mock.calls.map(([entry]) => entry as Record<string, unknown>);
    } finally {
      info.mockRestore();
    }
    expect(calls).toBe(2);
    expect(points).toMatchObject([{ eventType: "open", outcome: "admitted", stage: "verify" }]);
    expect(points).toHaveLength(1);
    // Logged as the observer registration it recovered, not as a User DO reset.
    expect(events.filter(entry => entry.event === "gatekeeper.observer.add.recovered"))
        .toEqual([expect.objectContaining({ gatekeeperId: 1, observerId: "obs-1" })]);
    expect(events.some(entry => entry.event === "user_do.reset.recovered")).toBe(false);
  });
});

// An open of the workspace by "alice", which is what keeps and clears what refused her.
const opening = (impl: ObserverImpl) => new SharingOpen(impl, "alice-user", "workspace");

describe("what a refused open leaves on the collaborator's record", () => {
  it("keeps which connections refused it and at which step, until an admission passes", async () => {
    let stub = env.TEST_OVERSEER.getByName("observer-verify-last-refusal");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl);
      impl.storage.observers.put({
        profileId: "alice", observerId: "obs-1",
        accountChoices: { 1: { accountId: 10 }, 2: { accountId: 20 } },
      });
      // Connection 2 refuses her, and connection 1 admits her.
      let refusing = true;
      setObserverFacets(impl, {
        addObserver: async id => {
          if (id === 2 && refusing) throw new Error("Not permitted.");
        },
      });

      let before = Date.now();
      await expect(impl.ensureObserver("alice", fakeClientUser, "workspace", undefined, opening(impl)))
          .rejects.toThrow(/could not confirm/);
      let refusal = impl.storage.observers.get("alice")?.lastRefusal;
      expect(refusal?.connections).toEqual([{ gatekeeperId: 2, cause: "add_observer_threw" }]);
      expect(refusal!.at.getTime()).toBeGreaterThanOrEqual(before);
      // What she chose is kept as it was: a refusal changes nothing an admission published.
      expect(accountIds(impl.storage.observers.get("alice"))).toEqual({ 1: 10, 2: 20 });

      // A check that is not an open, as a resumed turn's is, leaves it: she has not got in.
      refusing = false;
      await impl.ensureObserver("alice", fakeClientUser, "workspace");
      expect(impl.storage.observers.get("alice")?.lastRefusal).toEqual(refusal);

      // The next open of hers that every connection admits clears it.
      await impl.ensureObserver("alice", fakeClientUser, "workspace", undefined, opening(impl));
      expect(impl.storage.observers.get("alice")?.lastRefusal).toBeUndefined();

      // And one that fails outside an open keeps nothing: she did not try to open anything.
      refusing = true;
      await expect(impl.ensureObserver("alice", fakeClientUser, "workspace"))
          .rejects.toThrow(/could not confirm/);
      expect(impl.storage.observers.get("alice")?.lastRefusal).toBeUndefined();
    });
  });

  it("clears it on an open with nothing left to verify, as once the connection is removed",
      async () => {
    let stub = env.TEST_OVERSEER.getByName("observer-verify-last-refusal-unscoped");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl, [1]);
      setObserverFacets(impl, {
        addObserver: async () => { throw new Error("Not permitted."); },
      });
      await expect(impl.ensureObserver("alice", fakeClientUser, "workspace", configureAll, opening(impl)))
          .rejects.toThrow(/could not confirm/);
      expect(impl.storage.observers.get("alice")?.lastRefusal).toBeDefined();

      impl.storage.gatekeepers.delete(1);
      await impl.ensureObserver("alice", fakeClientUser, "workspace", undefined, opening(impl));
      let record = impl.storage.observers.get("alice");
      expect(record?.lastRefusal).toBeUndefined();
      // The record itself stands: only what refused her is gone from it.
      expect(record?.profileId).toBe("alice");
    });
  });

  it("names the admin connection among them, which refuses with no account to choose again",
      async () => {
    let stub = env.TEST_OVERSEER.getByName("observer-verify-last-refusal-kernel");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      impl.storage.gatekeepers.put({
        id: 2, resourceTitle: "Deployment admin", class: fakeGatekeeperClass,
        creationSpec: { type: "admin" },
      });
      setObserverFacets(impl, {
        addObserver: async () => { throw new Error("Not permitted."); },
      });

      await expect(impl.ensureObserver("alice", fakeClientUser, "workspace", configureAll, opening(impl)))
          .rejects.toThrow(/could not confirm/);
      expect(impl.storage.observers.get("alice")?.lastRefusal?.connections)
          .toEqual([{ gatekeeperId: 2, cause: "add_observer_threw" }]);
    });
  });

  it("leaves what another admission of hers published while it names the accounts refused",
      async () => {
    let stub = env.TEST_OVERSEER.getByName("observer-verify-last-refusal-mixed");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl, [1]);
      impl.storage.gatekeepers.put({
        id: 2, resourceTitle: "Deployment admin", class: fakeGatekeeperClass,
        creationSpec: { type: "admin" },
      });
      impl.storage.observers.put(
          { profileId: "alice", observerId: "obs-1", accountChoices: { 1: { accountId: 10 } } });
      // Both refuse her: the vendor's account, and the admin connection, which no account repairs.
      setObserverFacets(impl, {
        addObserver: async () => { throw new Error("Not permitted."); },
      });
      // Naming the account refused waits on her User DO, as long as the test holds it.
      let release!: () => void;
      let parked = new Promise<void>(resolve => { release = resolve; });
      let asked!: () => void;
      let describing = new Promise<void>(resolve => { asked = resolve; });
      let slowUser = {
        getVerifier: async () => ({}),
        describeConnectedAccount: async () => {
          asked();
          await parked;
          return null;
        },
      } as unknown as ObserverClientUser;

      let admission = impl.ensureObserver("alice", slowUser, "workspace", undefined, opening(impl));
      await describing;
      // What refused her is kept already, before the wait.
      expect(impl.storage.observers.get("alice")?.lastRefusal?.connections).toHaveLength(2);
      // Meanwhile another tab of hers gets in, which clears it.
      let { lastRefusal: _, ...admitted } = impl.storage.observers.get("alice")!;
      impl.storage.observers.put(admitted);
      release();

      await expect(admission).rejects.toThrow(/could not confirm/);
      expect(impl.storage.observers.get("alice")?.lastRefusal).toBeUndefined();
    });
  });

  it("keeps it when she declines the prompt to repair the account, though not the first prompt",
      async () => {
    let stub = env.TEST_OVERSEER.getByName("observer-verify-last-refusal-declined");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl);
      setObserverFacets(impl, {
        addObserver: async id => { if (id === 2) throw new Error("Not permitted."); },
      });
      // Answers its first `answered` prompts with an account for each, and declines the next.
      let asked: number[][] = [];
      let decliningAfter = (answered: number) => ({
        configure: async (needs: {gatekeeperId: number}[]) => {
          asked.push(needs.map(need => need.gatekeeperId));
          if (asked.length > answered) {
            throw createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.cancelled);
          }
          return configureAll.configure(needs);
        },
      }) as unknown as ObserverConfigureCallback;
      let declined = { code: ACCESS_CONFIRMATION_ERROR_CODES.cancelled };

      // Declined before anything was verified, so no connection refused her.
      await expect(impl.ensureObserver(
          "alice", fakeClientUser, "workspace", decliningAfter(0), opening(impl)))
          .rejects.toMatchObject(declined);
      expect(asked).toEqual([[1, 2]]);
      expect(impl.storage.observers.get("alice")?.lastRefusal).toBeUndefined();

      // She chooses accounts, connection 2 refuses hers, and she declines to choose another.
      asked = [];
      await expect(impl.ensureObserver(
          "alice", fakeClientUser, "workspace", decliningAfter(1), opening(impl)))
          .rejects.toMatchObject(declined);
      expect(asked).toEqual([[1, 2], [2]]);
      expect(impl.storage.observers.get("alice")?.lastRefusal?.connections)
          .toEqual([{ gatekeeperId: 2, cause: "add_observer_threw" }]);
    });
  });
});
