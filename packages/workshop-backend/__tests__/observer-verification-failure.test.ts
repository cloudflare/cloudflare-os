// What ensureObserver does with a binding it could not verify: every failure is collected and
// reported as a denial the user can act on, a failed admission publishes nothing and leaves what
// a concurrent one published, and an admission whose record was deleted or replaced is refused.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding, like
// git-migration-do.test.ts); the gatekeeper facet and the client's User DO are the only fakes.

import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { SharingMetricInput } from "@gadgets/observability/metrics";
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
function accountIds(record: ObserverRecord | undefined): { [gatekeeperId: number]: number | null } {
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

// Records a read through connection `gatekeeperId` that reported a subresource, so admission asks
// the connection whether each collaborator can read it.
function seedRequirement(impl: ObserverImpl, gatekeeperId: number): void {
  let id = impl.storage.nextActionId.get();
  impl.storage.nextActionId.put(id + 1);
  impl.storage.actions.put({
    id, gatekeeperId, caller: { from: "user" }, createdAt: new Date(0), state: "approved",
    type: "observation",
    description: { title: "Read", description: "A read", subresources: ["thing"] },
  });
}

// Facets for every seeded connection, each allowing every observer it is asked about unless
// `allows` says otherwise for the connection.
function setObserverFacets(
    impl: ObserverImpl, allows: (id: number) => boolean = () => true): void {
  const getFacet = async (id: number) => ({
    verifyObserverAccess: async (observers: { id: string }[]) =>
        ({ allowedObserverIds: allows(id) ? observers.map(observer => observer.id) : [] }),
  });
  // These direct-DO tests exercise only the observer method admission calls, not the full RPC
  // facet.
  impl.getGatekeeperFacet = getFacet as unknown as ObserverImpl["getGatekeeperFacet"];
}

// Direct-DO test doubles supply only the RPC methods admission exercises.
const configureAll = {
  configure: async (needs: {gatekeeperId: number}[]) =>
      needs.map(need => ({ gatekeeperId: need.gatekeeperId, accountId: need.gatekeeperId * 10 })),
} as unknown as ObserverConfigureCallback;

// A client User DO whose accounts mint a verifier, unless `verifier` answers otherwise for one:
// null for an account since disconnected.
function clientUser(verifier: (accountId: number) => Promise<object | null> = async () => ({}))
    : ObserverClientUser {
  return {
    getVerifier: verifier,
    describeConnectedAccount: async () => null,
  } as unknown as ObserverClientUser;
}

describe("a binding that fails verification", () => {
  it("refuses at once when the admin connection denies, with no prompt to repair an account",
      async () => {
    let stub = env.TEST_OVERSEER.getByName("observer-verify-kernel-refusal");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl, [1]);
      seedRequirement(impl, 1);
      impl.storage.gatekeepers.put({
        id: 2, resourceTitle: "Deployment admin", class: fakeGatekeeperClass,
        creationSpec: { type: "admin" },
      });
      impl.storage.observers.put(
          { profileId: "alice", observerId: "obs-1", accountChoices: { 1: { accountId: 10 } } });
      // Both connections refuse her: the vendor's account, and the admin connection itself.
      setObserverFacets(impl, () => false);
      let prompts = 0;
      let configure = {
        configure: async (needs: {gatekeeperId: number}[]) => {
          prompts++;
          return configureAll.configure(needs);
        },
      } as unknown as ObserverConfigureCallback;

      await expect(impl.ensureObserver("alice", clientUser(), "workspace", configure))
          .rejects.toThrow(
              "This workspace could not confirm that you are permitted to observe all of the " +
              "data it has accessed:\n" +
              "Deployment admin — Only a deployment admin can see what this connection reads.\n" +
              "Connection 1 (an account you have since disconnected) — Your account can't access " +
              "some of the data read from this resource.");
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
      let record = {
        profileId: "alice", observerId: "obs-1",
        accountChoices: { 1: { accountId: 10 }, 2: { accountId: 20 } },
      };
      impl.storage.observers.put(record);
      setObserverFacets(impl);

      // Gatekeeper 1's verifier never materializes: the client's User DO *rejects* (the
      // deterministic vendor-mismatch throw, or any cross-worker transport failure) rather than
      // returning null.
      let failingClientUser = clientUser(async accountId => {
        if (accountId === 10) throw new Error("account is for a different vendor");
        return {};
      });

      // The rejection is caught per binding like any other refusal, so with no repair channel the
      // open is denied with the descriptive message that names what to fix -- rather than the
      // transport error escaping mid-Promise.all.
      let admission = impl.ensureObserver("alice", failingClientUser, "workspace");
      await expect(admission).rejects.toThrow(/could not confirm/);
      await expect(admission).rejects.toThrow(/Connection 1 .*account is for a different vendor/);
      expect(impl.storage.observers.get("alice")).toEqual(record);
    });
  });

  it.each(["returning", "first-time"])(
      "a failed admission leaves the choices a concurrent one published (%s observer)",
      async kind => {
    let stub = env.TEST_OVERSEER.getByName(`observer-verify-concurrent-${kind}`);
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl, [1, 2, 3]);
      seedRequirement(impl, 3);
      // A returning Alice's record predates connections 2 and 3; a first-time Alice has none. Both
      // admissions verify her under one observerId they share.
      if (kind === "returning") {
        impl.storage.observers.put(
            { profileId: "alice", observerId: "obs-1", accountChoices: { 1: { accountId: 10 } } });
      }

      // Call A parks on connection 3's verifier. Connection 3 then allows only the first check it
      // is asked for, call B's: call A's (after it resumes, and after its repair re-prompt) are
      // refused.
      let verifierParked = Promise.withResolvers<void>();
      let verifierReached = Promise.withResolvers<void>();
      let gk3Verifiers = 0;
      let parkingClientUser = clientUser(async accountId => {
        if (accountId === 30 && ++gk3Verifiers === 1) {
          verifierReached.resolve();
          await verifierParked.promise;
        }
        return {};
      });
      let gk3Checks = 0;
      let observerIds = new Set<string>();
      impl.getGatekeeperFacet = (async (id: number) => ({
        verifyObserverAccess: async (observers: { id: string }[]) => {
          for (let observer of observers) observerIds.add(observer.id);
          let allowed = id !== 3 || ++gk3Checks === 1;
          return { allowedObserverIds: allowed ? observers.map(observer => observer.id) : [] };
        },
      })) as unknown as ObserverImpl["getGatekeeperFacet"];

      let callA = impl.ensureObserver("alice", parkingClientUser, "workspace", configureAll);
      callA.catch(() => {});  // asserted below; not unhandled in the meantime
      await verifierReached.promise;

      // Call B -- the same observer opening concurrently -- verifies everything and publishes its
      // choices.
      await impl.ensureObserver("alice", clientUser(), "workspace", configureAll);
      expect(accountIds(impl.storage.observers.get("alice"))).toEqual({ 1: 10, 2: 20, 3: 30 });

      // Now connection 3 refuses call A terminally.
      verifierParked.resolve();
      await expect(callA).rejects.toThrow(/could not confirm/);

      // Call A publishes nothing, and takes away none of the accounts call B published.
      let record = impl.storage.observers.get("alice");
      expect(accountIds(record)).toEqual({ 1: 10, 2: 20, 3: 30 });
      expect(observerIds).toEqual(new Set([record?.observerId]));
    });
  });

  it.each([
    { mode: "deleted", outcome: "verifies" },
    { mode: "replaced", outcome: "verifies" },
    { mode: "deleted", outcome: "fails" },
    { mode: "replaced", outcome: "fails" },
  ])("refuses an admission that $outcome after its record was $mode, leaving the record as it stands",
      async ({ mode, outcome }) => {
    let stub = env.TEST_OVERSEER.getByName(`observer-verify-stale-${mode}-${outcome}`);
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedOwner(impl);
      seedGatekeepers(impl);
      setObserverFacets(impl);
      // A failing admission finds the account it chose for connection 2 disconnected.
      let user = clientUser(async accountId => outcome === "fails" && accountId === 20 ? null : {});

      // Alice loses access while her first admission waits on its account prompt: the teardown
      // deletes her record ("replaced": and a later admission has since reserved a new one).
      let parked = Promise.withResolvers<void>();
      let promptOpen = Promise.withResolvers<void>();
      let admission = impl.ensureObserver("alice", user, "workspace", {
        configure: async (needs: {gatekeeperId: number}[]) => {
          promptOpen.resolve();
          await parked.promise;
          return configureAll.configure(needs);
        },
      } as unknown as ObserverConfigureCallback);
      await promptOpen.promise;
      impl.storage.observers.delete("alice");
      let replacement = { profileId: "alice", observerId: "obs-new", accountChoices: { 1: { accountId: 99 } } };
      if (mode === "replaced") impl.storage.observers.put(replacement);
      parked.resolve();

      await expect(admission).rejects.toThrow(
          outcome === "fails" ? /could not confirm/ : /access to this workspace changed/);
      expect(impl.storage.observers.get("alice"))
          .toEqual(mode === "replaced" ? replacement : undefined);
    });
  });
});

// Admit "alice" to the workspace as an open would, with her accounts answering as `verifier`
// does, returning the `sharing/v1` points the open recorded.
async function recordedOpen(name: string, verifier: (accountId: number) => Promise<object | null>)
    : Promise<SharingMetricInput[]> {
  let stub = env.TEST_OVERSEER.getByName(name);
  return await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = instance["impl"];
    seedOwner(impl);
    // A workspace that exists: SharingOpen records nothing for one with no owner.
    impl.ownerId = "owner-user";
    seedGatekeepers(impl);
    impl.storage.observers.put({
      profileId: "alice", observerId: "obs-1",
      accountChoices: { 1: { accountId: 10 }, 2: { accountId: 20 } },
    });
    setObserverFacets(impl);
    recorded.length = 0;
    let open = new SharingOpen(impl, "alice-user", "workspace");
    await open.track(() =>
        impl.ensureObserver("alice", clientUser(verifier), "workspace", configureAll, open))
        .catch(() => {});
    return [...recorded];
  });
}

// The `sharing/v1` points an open writes for what admission did with each failed binding (see
// SharingOpen).
describe("an open's recorded verification failures", () => {
  it("records a binding that still fails as what refused the open", async () => {
    let points = await recordedOpen("observer-metrics-refused",
        async accountId => accountId === 10 ? null : {});
    expect(points).toMatchObject([
      { eventType: "open", outcome: "refused", stage: "verify", reason: "verify_failed",
        connectionsInScope: 2 },
      { eventType: "connection.failed", vendorId: "testvendor", cause: "account_gone",
        disposition: "refused" },
    ]);
  });

  it("records a binding that passes once asked again as repaired, in an admitted open",
      async () => {
    let attempts = 0;
    let points = await recordedOpen("observer-metrics-repaired",
        async accountId => accountId === 10 && attempts++ === 0 ? null : {});
    expect(points).toMatchObject([
      { eventType: "open", outcome: "admitted", stage: "verify" },
      { eventType: "connection.failed", vendorId: "testvendor", cause: "account_gone",
        disposition: "repaired" },
    ]);
  });
});
