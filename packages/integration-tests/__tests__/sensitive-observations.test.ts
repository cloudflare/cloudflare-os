// Tests for the sensitive-data (`containsRestrictedData`) observation policy.
//
// Coverage is enforced at admission, not at the read: every collaborator passes the producing
// gatekeeper's `addObserver` at their most recent open and cannot open without passing it, and
// anything that widens what they must pass restarts the workspace so every live session re-opens
// against the new scope. So sensitive observations are not blocked by an unverified collaborator,
// and sharing stays available. The observation also sets `containsRestrictedData`, putting the
// workspace into a restricted mode: once it is set, every action pends for manual approval and is
// never auto-approved, a git push is refused, and the workspace may fetch only from admin-trusted
// hosts (covered by workshop-restricted-web-fetch.test.ts). An observation that also carries
// `ownerInvitesOnly` sets that flag too: from then on only the owner's invitations count, so
// no link policy admits anyone or can be turned on, and people who joined through a link or were
// invited by another collaborator lose access.
//
// The fixture gatekeeper's session drives all of this through the real ApprovalQueue funnel:
// `readValue(true)` records a `containsRestrictedData` observation, `writeValue()` submits an
// action (held for the owner's approval, so a test that wants it to go through approves it via
// the overseer).

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RpcPromise, RpcStub } from "capnweb";
import {
  OPEN_WORKSPACE_ERROR_CODES, type AuthenticatedApi, type GatekeeperClient, type Overseer,
  type PublicApi,
} from "@gadgets/workshop-shared/api";
import {
  startTestGatekeeperHarness, TEST_VENDOR_ID, testControl, type Harness,
} from "../src/harness.js";
import type { TestSession } from "../fixtures/gatekeeper-test/src/test-gatekeeper.js";
import {
  accountLabel, connect, listConnectedAccounts, logIn, MAX_OBSERVER_PROMPTS, nextUsernames,
  ObserverConfigRecorder, signUp, stubFor, waitFor, workspaceUrlId, type ConnectedAccount,
} from "../src/rpc-client.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";

let harness: Harness;
let interceptor: NetworkInterceptor;

beforeAll(async () => {
  interceptor = new NetworkInterceptor();
  interceptor.install();
  harness = await startTestGatekeeperHarness();
});

afterAll(async () => {
  const unmocked = interceptor.getUnmockedCalls();
  await harness?.server.close();
  interceptor.uninstall();
  interceptor.reset();
  expect(unmocked).toEqual([]);
});

async function withSession<T>(body: (api: RpcStub<PublicApi>) => Promise<T>): Promise<T> {
  const publicApi = connect(harness.url);
  try {
    return await body(publicApi);
  } finally {
    publicApi[Symbol.dispose]();
  }
}

function thingUrl(name: string): string {
  return `https://gadgets-test.example/things/${name}`;
}

async function provisionAccount(api: RpcStub<AuthenticatedApi>): Promise<ConnectedAccount> {
  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  return waitFor("the test account to be provisioned", async () => {
    const accounts = await listConnectedAccounts(api);
    return accounts.find(a => a.vendorId === TEST_VENDOR_ID) ?? null;
  });
}

/**
 * Tell the fixture gatekeeper whether to admit `label` as an observer -- everywhere, or (with
 * `resourceUrl`) at one bound resource only, which wins over the account-wide outcome.
 */
function setVerifyOutcome(
    label: string, outcome: { allow: true } | { allow: false; reason: string },
    resourceUrl?: string): Promise<void> {
  return testControl(harness, "verify-outcome", { label, resourceUrl, ...outcome });
}

type Workspace = {
  gadgetId: string;
  overseer: RpcStub<Overseer>;
  alice: string;
  aliceApi: RpcStub<AuthenticatedApi>;
  /** The fixture session bound to the workspace's (first) gatekeeper. */
  session: RpcStub<TestSession>;
  gatekeeperId: number;
};

// Alice creates a workspace bound to one Test Thing and opens a session on its gatekeeper. Every
// test starts here; collaborators and links are layered on per test.
async function newWorkspace(publicApi: RpcStub<PublicApi>, thingName: string): Promise<Workspace> {
  const [alice] = nextUsernames("alice");
  const aliceApi = await signUp(publicApi, alice);
  const account = await provisionAccount(aliceApi);

  const overseer = await aliceApi.newWorkspace();
  const gatekeeper = await overseer.newGatekeeper(account.id, thingUrl(thingName));
  if (!gatekeeper) throw new Error("Failed to create the test connection");
  const gatekeeperId = await gatekeeper.getId();
  const session = await gatekeeper.openSession() as RpcStub<TestSession>;
  const { id: gadgetId } = await overseer.getMetadata();
  return { gadgetId, overseer, alice, aliceApi, session, gatekeeperId };
}

type Bob = {
  bob: string;
  bobProfileId: string;
  bobApi: RpcStub<AuthenticatedApi>;
  bobAccount: ConnectedAccount;
  bobLabel: string;
};

// Sign Bob up, add him as a collaborator, and give him his own fixture account.
async function addBob(publicApi: RpcStub<PublicApi>, ws: Workspace): Promise<Bob> {
  const [bob] = nextUsernames("bob");
  const bobApi = await signUp(publicApi, bob);
  const bobAccount = await provisionAccount(bobApi);
  const collaborator = await ws.overseer.addCollaborator(bob, "workspace");
  if (!collaborator) throw new Error(`Failed to share the gadget with ${bob}`);
  return {
    bob, bobProfileId: collaborator.profile.id, bobApi, bobAccount,
    bobLabel: accountLabel(bobAccount),
  };
}

// Bob opens the workspace, answering observer prompts with his own account. This is what writes
// his observer record, i.e. verifies him against every in-scope gatekeeper. Pass a `recorder` to
// assert *which* connections the open asked him about.
async function bobOpens(gadgetId: string, bobApi: RpcStub<AuthenticatedApi>,
                        bobAccount: ConnectedAccount,
                        recorder?: ObserverConfigRecorder): Promise<RpcStub<Overseer>> {
  const callback = stubFor(
      recorder ?? new ObserverConfigRecorder().alwaysChoose(bobAccount.id, MAX_OBSERVER_PROMPTS));
  try {
    return await bobApi.openWorkspace(gadgetId, undefined, callback);
  } finally {
    callback[Symbol.dispose]();
  }
}

// Wait out a restart and come back on a fresh connection, returning the owner's re-opened
// workspace and a session on `gatekeeperId`.
//
// A restart aborts the DO shortly after the triggering call returns, killing every stub from the
// connection that made it. A probe on a fresh connection can only detect a DO that is *already*
// dead -- never one about to die -- so a reopen attempted inside the pre-abort window can fully
// succeed against the doomed instance and then lose its session under the assertions that follow.
// Hence two steps: watch the pre-restart session die, then reopen with retries.
async function reopenAfterRestart(ws: Workspace, gatekeeperId = ws.gatekeeperId): Promise<{
  publicApi: RpcStub<PublicApi>;
  overseer: RpcStub<Overseer>;
  session: RpcStub<TestSession>;
}> {
  await waitFor("the restart to fell the old workspace instance", () =>
      ws.session.readValue().then(() => null, () => true));

  return waitFor("the workspace to come back after the restart", async () => {
    const publicApi = connect(harness.url);
    try {
      const aliceApi = await logIn(publicApi, ws.alice);
      const overseer = await aliceApi.openWorkspace(ws.gadgetId);
      const gatekeeper = await overseer.getGatekeeperById(gatekeeperId);
      const session = await gatekeeper.openSession() as RpcStub<TestSession>;
      // Probe with a benign read, so a session felled by the abort retries here rather than
      // failing an assertion below.
      await session.readValue();
      return { publicApi, overseer, session };
    } catch {
      publicApi[Symbol.dispose]();
      return null;
    }
  });
}

// Bob's forced re-open, on the fresh connection his browser would reconnect with. The restart
// killed the whole session his `bobApi` came from -- every client of the workspace loses its
// connection, not just its workspace stubs -- so reusing it here would fail on a dead socket
// rather than exercising the re-verification this asserts.
async function bobReopens(
    ws: Workspace, bob: Bob, recorder: ObserverConfigRecorder): Promise<void> {
  const publicApi = connect(harness.url);
  try {
    const bobApi = await logIn(publicApi, bob.bob);
    (await bobOpens(ws.gadgetId, bobApi, bob.bobAccount, recorder))[Symbol.dispose]();
  } finally {
    publicApi[Symbol.dispose]();
  }
}

// Bob's session, opened on its own connection (the one his browser holds) and kept live until
// close(). What a widening restarts is a live session: a collaborator who is only named in the
// sharing table, or who opened and left, has nothing to sever -- so a test that expects the
// restart must have Bob connected when the widening lands.
type HeldSession = { overseer: RpcStub<Overseer>, close: () => void };

async function bobHolds(ws: Workspace, bob: Bob): Promise<HeldSession> {
  const publicApi = connect(harness.url);
  try {
    const bobApi = await logIn(publicApi, bob.bob);
    const overseer = await bobOpens(ws.gadgetId, bobApi, bob.bobAccount);
    return {
      overseer,
      close: () => {
        overseer[Symbol.dispose]();
        publicApi[Symbol.dispose]();
      },
    };
  } catch (error) {
    publicApi[Symbol.dispose]();
    throw error;
  }
}

describe("sensitive observations", () => {
  it.concurrent("containsRestrictedData: actions pend for manual approval and metadata reports it",
      async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "restricted-mode");

      // Before the flag is set, a write outside any chat applies at once, and metadata is clean.
      await expect(ws.session.writeValue(7)).resolves.toEqual(expect.any(Number));
      await waitFor("the write to apply", async () => {
        const { entries } = await ws.overseer.listActions({ filter: "action" });
        return entries[0]?.state === "approved" || null;
      });
      expect((await ws.overseer.getMetadata()).containsRestrictedData).toBeFalsy();

      await expect(ws.session.readValue(true)).resolves.toBe(42);

      expect((await ws.overseer.getMetadata()).containsRestrictedData).toBe(true);

      // A write whose gatekeeper does not vouch for its description is not refused: it pends like
      // any other, carrying no completeness claim for the approval surfaces to flag.
      const incompleteWrite = ws.session.writeValue(0, { incomplete: true });
      const [incomplete] = await waitFor("the incomplete write to be held for approval", async () => {
        const { entries } = await ws.overseer.listActions({ filter: "pending" });
        return entries.length > 0 ? entries : null;
      });
      expect(incomplete.type === "action" && incomplete.description.descriptionIsComplete)
          .toBeFalsy();
      await ws.overseer.rejectAction(incomplete.id);
      await expect(incompleteWrite).resolves.toEqual(expect.any(Number));

      // A write back to the producing connection is held for approval and goes through once
      // approved...
      const latchedWrite = ws.session.writeValue(8);
      const [pending] = await waitFor("the latched write to be held for approval", async () => {
        const { entries } = await ws.overseer.listActions({ filter: "pending" });
        return entries.length > 0 ? entries : null;
      });
      await ws.overseer.approveAction(pending.id);
      await expect(latchedWrite).resolves.toEqual(expect.any(Number));

      // ...and so is a write to any other connection: the latch does not distinguish targets, it
      // only insists on a human decision.
      const accounts = await listConnectedAccounts(ws.aliceApi);
      const account = accounts.find(a => a.vendorId === TEST_VENDOR_ID)!;
      const other = await ws.overseer.newGatekeeper(account.id, thingUrl("latch-other"));
      if (!other) throw new Error("Failed to create the second test connection");
      const otherSession = await other.openSession() as RpcStub<TestSession>;
      const otherWrite = otherSession.writeValue(9);
      const [otherPending] = await waitFor("the other connection's write to be held for approval",
          async () => {
        const { entries } = await ws.overseer.listActions({ filter: "pending" });
        return entries.length > 0 ? entries : null;
      });
      await ws.overseer.rejectAction(otherPending.id);
      await expect(otherWrite).resolves.toEqual(expect.any(Number));

      // Reads -- sensitive or not -- keep working.
      await expect(ws.session.readValue()).resolves.toBe(42);
      await expect(ws.session.readValue(true)).resolves.toBe(42);
    });
  });

  it.concurrent("a link policy nobody has opened does not block a sensitive observation",
      async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "unopened-link");
      await ws.overseer.setLinkPolicy("workspace", "join", []);

      // A policy gives nobody anything until they open the link, so the observation proceeds.
      await expect(ws.session.readValue(true)).resolves.toBe(42);
    });
  });

  it.concurrent("ownerInvitesOnly: link joiners lose access, the owner adds people directly",
      async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "owner-invites-only");
      await ws.overseer.setLinkPolicy("workspace", "join", []);
      const link = await workspaceUrlId(ws.overseer);
      const [dave, erin, carol] = nextUsernames("dave", "erin", "carol");
      const opens = async (api: RpcStub<AuthenticatedApi>, account: ConnectedAccount) => {
        const callback = stubFor(
            new ObserverConfigRecorder().alwaysChoose(account.id, MAX_OBSERVER_PROMPTS));
        try {
          return await api.openWorkspace(link, undefined, callback);
        } finally {
          callback[Symbol.dispose]();
        }
      };

      // Dave joins through the workspace's link before ownerInvitesOnly is set, and invites Erin.
      const daveSignedUp = await signUp(publicApi, dave);
      const daveAccount = await provisionAccount(daveSignedUp);
      await signUp(publicApi, erin);
      {
        using daveOverseer = await opens(daveSignedUp, daveAccount);
        await expect(daveOverseer.addCollaborator(erin, "workspace")).resolves.toMatchObject({
          addedBy: [expect.objectContaining({ type: "user", sharer: dave })],
        });
      }
      expect((await ws.overseer.listCollaborators()).map(c => c.profile.id).toSorted())
          .toEqual([dave, erin].toSorted());

      // The read sets ownerInvitesOnly. Only the owner's invitations count from then on: Dave
      // holds only a link grant and Erin only Dave's invitation, so both lose access, the policy
      // is no longer listed, and the workspace restarts.
      await expect(ws.session.readValue(true, true)).resolves.toBe(42);
      const reopened = await reopenAfterRestart(ws);
      try {
        const overseer = reopened.overseer;
        await expect(overseer.getMetadata()).resolves.toMatchObject({
          containsRestrictedData: true,
          ownerInvitesOnly: true,
        });
        expect(await overseer.listCollaborators()).toEqual([]);
        expect(await overseer.listLinkPolicies()).toEqual([]);

        // No policy can be turned on, for the workspace or a gadget.
        using gadget = await overseer.createGadget("Shared Gadget", undefined, "SHARED_GADGET");
        const gadgetId = await gadget.getId();
        await expect(overseer.setLinkPolicy("workspace", "join", [])).rejects.toThrow();
        await expect(overseer.setLinkPolicy({ gadgetId }, "use", [])).rejects.toThrow();
        expect(await overseer.listLinkPolicies()).toEqual([]);

        // The link admits neither Dave, who joined through it, nor Carol, who is new.
        const daveApi = await logIn(reopened.publicApi, dave);
        await expect(opens(daveApi, daveAccount)).rejects.toMatchObject({
          code: OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied,
        });
        const carolApi = await signUp(reopened.publicApi, carol);
        const carolAccount = await provisionAccount(carolApi);
        await expect(opens(carolApi, carolAccount)).rejects.toMatchObject({
          code: OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied,
        });
        expect(await overseer.listCollaborators()).toEqual([]);

        // Turning a policy off is still allowed, and affects nobody.
        await expect(overseer.setLinkPolicy("workspace", null, [])).resolves.toEqual([]);

        // The owner invites Dave. He opens after verifying his own access, but cannot add people
        // himself.
        await expect(overseer.addCollaborator(dave, "workspace")).resolves.toMatchObject({
          access: { role: "build" },
        });
        using daveOverseer = await opens(daveApi, daveAccount);
        await expect(daveOverseer.preflightShare([carol], { gadgetId }))
            .rejects.toThrow(/Only the workspace owner/);
        await expect(daveOverseer.addCollaborator(carol, { gadgetId })).rejects.toThrow();
      } finally {
        reopened.publicApi[Symbol.dispose]();
      }
    });
  });

  it.concurrent("sharing stays available after containsRestrictedData is set", async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "share-after");
      await expect(ws.session.readValue(true)).resolves.toBe(42);

      // Sharing stays available after containsRestrictedData is set, across every sharing RPC.
      const [carol] = nextUsernames("carol");
      await signUp(publicApi, carol);
      await expect(ws.overseer.addCollaborator(carol, "workspace")).resolves.toMatchObject({
        profile: expect.objectContaining({ id: expect.any(String) }),
      });
      using gadget = await ws.overseer.createGadget("Shared Gadget", undefined, "SHARED_GADGET");
      const gadgetId = await gadget.getId();
      await expect(ws.overseer.setLinkPolicy({ gadgetId }, "use", [])).resolves.toEqual([]);
      await expect(ws.overseer.setLinkPolicy("workspace", "join", [])).resolves.toEqual([]);
      expect((await ws.overseer.listLinkPolicies()).map(policy => policy.target)).toEqual(
          expect.arrayContaining(["workspace", { gadgetId }]));
    });
  });

  it.concurrent("an unverified collaborator does not block a sensitive observation", async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "unverified");
      const bob = await addBob(publicApi, ws);

      // Bob has access but has never opened, so he holds no observer record for this gatekeeper
      // -- and no session either, because verification is a precondition of getting one. There is
      // nothing for the read to fail closed against.
      await expect(ws.session.readValue(true)).resolves.toBe(42);

      // Admission is where the coverage requirement bites: the gatekeeper refuses him, so his
      // open is denied and he never reaches the workspace, let alone the observation.
      await setVerifyOutcome(bob.bobLabel, { allow: false, reason: "You do not have access." });
      await expect(bobOpens(ws.gadgetId, bob.bobApi, bob.bobAccount))
          .rejects.toThrow(/could not confirm/i);

      // His refusal costs the owner nothing: only his open is denied, so nothing was severed and
      // reads keep flowing.
      await expect(ws.session.readValue(true)).resolves.toBe(42);
    });
  });

  it.concurrent("a verified collaborator allows the sensitive observation through", async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "verified");
      const bob = await addBob(publicApi, ws);
      (await bobOpens(ws.gadgetId, bob.bobApi, bob.bobAccount))[Symbol.dispose]();

      await expect(ws.session.readValue(true)).resolves.toBe(42);
    });
  });

  it.concurrent("adding a connection restarts the workspace so collaborators re-verify",
      async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "covered");
      const bob = await addBob(publicApi, ws);

      // Bob verifies against the one connection and stays connected.
      const bobSession = await bobHolds(ws, bob);
      let lateId: number;
      try {
        // A second connection Bob has never been verified against. It is in his verification
        // scope the moment it exists -- a "build" session can open a session on it with no
        // observer check -- and his live session was admitted without it, so adding it severs
        // every session.
        //
        // Pipeline getId() onto the creation rather than awaiting the stub first: the restart
        // lands ~100ms after newGatekeeper() returns and kills this connection, so a separate
        // round trip for the id can lose that race on a loaded runner. (The test vendor always
        // yields a connection, so the null case is not handled.)
        const accounts = await listConnectedAccounts(ws.aliceApi);
        const account = accounts.find(a => a.vendorId === TEST_VENDOR_ID)!;
        const late = ws.overseer.newGatekeeper(account.id, thingUrl("late")) as
            RpcPromise<GatekeeperClient<any>>;
        lateId = await late.getId();
      } finally {
        bobSession.close();
      }

      const reopened = await reopenAfterRestart(ws, lateId);
      try {
        // Nothing is blocked: the owner reads restricted data through the new connection...
        await expect(reopened.session.readValue(true)).resolves.toBe(42);

        // ...and Bob's forced re-open is where it gets verified. He is asked about exactly it,
        // since his coverage for the connections that predate it survived.
        const recorder = new ObserverConfigRecorder()
            .alwaysChoose(bob.bobAccount.id, MAX_OBSERVER_PROMPTS);
        await bobReopens(ws, bob, recorder);
        expect(recorder.callCount).toBe(1);
        expect(recorder.calls[0].map(need => need.gatekeeperId)).toEqual([lateId]);
      } finally {
        reopened.publicApi[Symbol.dispose]();
      }
    });
  });

  it.concurrent("a collaborator can open a workspace that set containsRestrictedData before they were added",
      async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "open-after");
      await expect(ws.session.readValue(true)).resolves.toBe(42);

      // Bob's open runs observer verification, which the fixture admits by default, so
      // containsRestrictedData does not shut him out.
      const bob = await addBob(publicApi, ws);
      using bobOverseer = await bobOpens(ws.gadgetId, bob.bobApi, bob.bobAccount);
      await expect(bobOverseer.getMetadata()).resolves.toMatchObject({
        id: ws.gadgetId,
        containsRestrictedData: true,
      });
    });
  });

  it.concurrent("a collaborator the gatekeeper refuses is denied at open, with its reason",
      async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "refused");
      await expect(ws.session.readValue(true)).resolves.toBe(42);

      const bob = await addBob(publicApi, ws);
      const reason = "You do not have access to this thing.";
      await setVerifyOutcome(bob.bobLabel, { allow: false, reason });

      // This is the strategy-A shape: enforcement lives in the gatekeeper's addObserver(), so
      // the user sees the gatekeeper's own message.
      const error = await bobOpens(ws.gadgetId, bob.bobApi, bob.bobAccount).then(
        overseer => { overseer[Symbol.dispose](); return null; },
        (err: unknown) => err as Error);
      expect(error).not.toBeNull();
      expect(error!.message).toMatch(/could not confirm/i);
      expect(error!.message).toContain(reason);
    });
  });

  it.concurrent("a failed re-verification denies that open and nothing else", async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "revoked");
      // A second producer, so the test can prove the denial is scoped to the one that refused.
      // Added before Bob, so it widens nobody's scope and restarts nothing.
      const accounts = await listConnectedAccounts(ws.aliceApi);
      const account = accounts.find(a => a.vendorId === TEST_VENDOR_ID)!;
      const second = await ws.overseer.newGatekeeper(account.id, thingUrl("revoked-2"));
      if (!second) throw new Error("Failed to create the second test connection");
      const secondSession = await second.openSession() as RpcStub<TestSession>;

      // Bob verifies against both producers.
      const bob = await addBob(publicApi, ws);
      (await bobOpens(ws.gadgetId, bob.bobApi, bob.bobAccount))[Symbol.dispose]();
      await expect(ws.session.readValue(true)).resolves.toBe(42);
      await expect(secondSession.readValue(true)).resolves.toBe(42);

      // Bob's access to the first producer's resource is revoked; his next open is denied...
      await setVerifyOutcome(
          bob.bobLabel, { allow: false, reason: "Access revoked." }, thingUrl("revoked"));
      await expect(bobOpens(ws.gadgetId, bob.bobApi, bob.bobAccount))
          .rejects.toThrow(/could not confirm/i);

      // ...and only that open. Nothing is severed and the owner's reads keep flowing through both
      // producers: Bob cannot be admitted again without re-verifying, which is the whole of the
      // enforcement (the lazy-revocation residual documented in docs/observers.md).
      await expect(ws.session.readValue(true)).resolves.toBe(42);
      await expect(secondSession.readValue(true)).resolves.toBe(42);

      // A returning observer's coverage survives the failure, so once repaired his re-open
      // re-verifies both producers from his persisted choices without prompting (the recorder has
      // no queued responses, so an unexpected prompt throws).
      await setVerifyOutcome(bob.bobLabel, { allow: true }, thingUrl("revoked"));
      const recorder = new ObserverConfigRecorder();
      (await bobOpens(ws.gadgetId, bob.bobApi, bob.bobAccount, recorder))[Symbol.dispose]();
      expect(recorder.callCount).toBe(0);
    });
  });

  it.concurrent("a link opener the gatekeeper refuses stays a collaborator and blocks no reads",
      async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "refused-link");
      await expect(ws.session.readValue(true)).resolves.toBe(42);
      await ws.overseer.setLinkPolicy("workspace", "join", []);
      const link = await workspaceUrlId(ws.overseer);

      const [dave] = nextUsernames("dave");
      const daveApi = await signUp(publicApi, dave);
      const daveAccount = await provisionAccount(daveApi);
      await setVerifyOutcome(
          accountLabel(daveAccount), { allow: false, reason: "You do not have access." });
      const daveOpens = async () => {
        const callback = stubFor(
            new ObserverConfigRecorder().alwaysChoose(daveAccount.id, MAX_OBSERVER_PROMPTS));
        try {
          return await daveApi.openWorkspace(link, undefined, callback);
        } finally {
          callback[Symbol.dispose]();
        }
      };

      // The policy admits Dave, recording him as he opens, and verification then refuses him: he
      // stays a listed collaborator who has never opened. The owner's reads are untouched, and
      // nothing was severed, since only his own open was denied.
      const recorded = [expect.objectContaining({
        profile: expect.objectContaining({ id: dave }),
        addedBy: [{ type: "link", role: "build", created: expect.any(Date) }],
        access: { role: "build" },
      })];
      await expect(daveOpens()).rejects.not.toMatchObject({
        code: OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied,
      });
      expect(await ws.overseer.listCollaborators()).toEqual(recorded);
      await expect(ws.session.readValue(true)).resolves.toBe(42);

      // Once the gatekeeper admits him, his open succeeds and records nothing more.
      await setVerifyOutcome(accountLabel(daveAccount), { allow: true });
      (await daveOpens())[Symbol.dispose]();
      expect(await ws.overseer.listCollaborators()).toEqual(recorded);
    });
  });

  it.concurrent("concurrent opens of the same link both verify and record one grant", async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "raced");
      await ws.overseer.setLinkPolicy("workspace", "join", []);
      const link = await workspaceUrlId(ws.overseer);

      const [dave] = nextUsernames("dave");
      const daveApi = await signUp(publicApi, dave);
      const daveAccount = await provisionAccount(daveApi);

      const callbacks = [0, 1].map(() => stubFor(
          new ObserverConfigRecorder().alwaysChoose(daveAccount.id, MAX_OBSERVER_PROMPTS)));
      try {
        // Each open records what the policy gives unless the other already has, and is verified,
        // so neither is turned away.
        const overseers = await Promise.all(
            callbacks.map(cb => daveApi.openWorkspace(link, undefined, cb)));
        for (const overseer of overseers) overseer[Symbol.dispose]();
      } finally {
        for (const cb of callbacks) cb[Symbol.dispose]();
      }

      const collaborators = await ws.overseer.listCollaborators();
      expect(collaborators).toHaveLength(1);
      expect(collaborators[0].addedBy).toEqual([expect.objectContaining({ type: "link" })]);
    });
  });

  it.concurrent("removal restarts the workspace and tears down the observer record", async () => {
    await withSession(async publicApi => {
      const ws = await newWorkspace(publicApi, "removal");
      const bob = await addBob(publicApi, ws);
      (await bobOpens(ws.gadgetId, bob.bobApi, bob.bobAccount))[Symbol.dispose]();
      await expect(ws.session.readValue(true)).resolves.toBe(42);

      // The revocation restart kills every stub, including Bob's session. It can overtake the
      // ACK on a loaded runner; the fresh session below verifies the persisted removal/cleanup.
      await ws.overseer.removeCollaborator(bob.bobProfileId, []).catch(error => {
        if (!(error instanceof Error && error.message.startsWith("Peer closed WebSocket: 3000 "))) throw error;
      });
      const reopened = await reopenAfterRestart(ws);

      try {
        // Bob's collaborator record lingers in storage (lazy revocation), and the owner's reads
        // are unaffected either way.
        await expect(reopened.session.readValue(true)).resolves.toBe(42);

        // Removal also tore down his observer record, so re-adding him must not silently restore
        // his coverage: his next open has to name an account for the producer and pass
        // addObserver again.
        await reopened.overseer.addCollaborator(bob.bob, "workspace");
        const recorder = new ObserverConfigRecorder()
            .alwaysChoose(bob.bobAccount.id, MAX_OBSERVER_PROMPTS);
        await bobReopens(ws, bob, recorder);
        expect(recorder.calls[0].map(need => need.gatekeeperId)).toContain(ws.gatekeeperId);
      } finally {
        reopened.publicApi[Symbol.dispose]();
      }
    });
  });
});
