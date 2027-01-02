// Admin transfers of workspace ownership: requested, approved by a super admin, who may be the
// new owner, and carried out by the workspace, at the approval when its new owner is verified without
// being asked anything, or else when they open it.
//
// Nothing is stubbed but the network: the real workshop-backend runs under workerd with the
// fixture gatekeeper, whose connections are what a new owner has to be verified against.

import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ADMIN_GRANT_ERROR_CODES, OPEN_WORKSPACE_ERROR_CODES, getAdminAccessErrorCode,
  getAdminGrantErrorCode, getOpenWorkspaceErrorCode, type AdminApi, type AdminGrantRecord,
  type AuthenticatedApi, type Overseer,
} from "@gadgets/workshop-shared/api";
import type { TestSession } from "../fixtures/gatekeeper-test/src/test-gatekeeper.js";
import {
  ADMIN_USERNAME, settleRestart, startHarness, TEST_GATEKEEPER_BINDING, TEST_GATEKEEPER_DIR,
  TEST_VENDOR_ID, testControl, type Harness,
} from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  accountLabel, connect, listConnectedAccounts, logIn, MAX_OBSERVER_PROMPTS, nextUsernames,
  ObserverConfigRecorder, signUp, stubFor, waitFor, type ConnectedAccount,
} from "../src/rpc-client.js";

// ADMIN_USERNAME and HOPPER are super admins; GRACE is an admin who is not.
const GRACE = "grace";
const HOPPER = "hopper";
const REASON = "Its owner moved teams and someone else runs it now";

const network = new NetworkInterceptor();
const fileScope = new DisposableStack();
let harness: Harness;
let superAdmin: RpcStub<AdminApi>;
let grace: RpcStub<AdminApi>;
let hopper: RpcStub<AdminApi>;

async function adminApiOf(username: string): Promise<RpcStub<AdminApi>> {
  const api = fileScope.use(await signUp(fileScope.use(connect(harness.url)), username));
  const stub = await api.getAdminApi();
  if (stub === null) throw new Error(`The admin API was unavailable to ${username}`);
  return fileScope.use(stub);
}

beforeAll(async () => {
  network.install();
  harness = await startHarness({
    gatekeepers: [{ binding: TEST_GATEKEEPER_BINDING, dir: TEST_GATEKEEPER_DIR }],
    patchWorkshop: config => {
      config.vars = {
        ...config.vars, ADMINS: [ADMIN_USERNAME, GRACE, HOPPER],
        SUPER_ADMINS: [ADMIN_USERNAME, HOPPER], ADMIN_WORKSPACE_WRITES: "on",
      };
    },
  });
  superAdmin = await adminApiOf(ADMIN_USERNAME);
  grace = await adminApiOf(GRACE);
  hopper = await adminApiOf(HOPPER);
});

afterAll(async () => {
  try {
    fileScope.dispose();
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

/** The code `call` is refused with; throws if it succeeds. */
async function codeOf(call: PromiseLike<unknown>): Promise<string | undefined> {
  try {
    await call;
  } catch (error) {
    return getAdminAccessErrorCode(error) ?? getAdminGrantErrorCode(error)
        ?? getOpenWorkspaceErrorCode(error);
  }
  throw new Error("The call was not refused");
}

type Person = { name: string; api: RpcStub<AuthenticatedApi> };

async function person(stack: DisposableStack, prefix: string): Promise<Person> {
  const [name] = nextUsernames(prefix);
  return { name: name!, api: stack.use(await signUp(stack.use(connect(harness.url)), name!)) };
}

/** `who` on a new connection: a change of hands ends every session on the workspace, and with it
 * the connection of anyone who had it open. */
async function reconnected(stack: DisposableStack, who: Person): Promise<Person> {
  return { name: who.name, api: stack.use(await logIn(stack.use(connect(harness.url)), who.name)) };
}

/** A workspace of `owner`'s, once the directory lists it under them. */
async function newWorkspace(stack: DisposableStack, owner: Person)
    : Promise<{ id: string; ws: RpcStub<Overseer> }> {
  const ws = stack.use(await owner.api.newWorkspace());
  const id = (await ws.getMetadata()).id;
  await ws.setTitle(`Workspace ${id.slice(0, 8)}`);
  await waitForOwner(id, owner.name);
  return { id, ws };
}

/** Waits for the directory to list workspace `id` under `owner`. */
function waitForOwner(id: string, owner: string): Promise<true> {
  return waitFor(`${owner} to be listed as the owner`, async () =>
    (await superAdmin.listWorkspaces({ owner })).workspaces
        .some(workspace => workspace.id === id) || null);
}

/** How `who`'s account lists workspace `id`: "owned", "shared", or not at all (null). */
async function listed(who: Person, id: string): Promise<"owned" | "shared" | null> {
  const workspace = (await who.api.listWorkspaces()).find(entry => entry.id === id);
  return workspace ? workspace.owner ? "shared" : "owned" : null;
}

/** The records the audit log holds of request `requestId`, oldest first. */
async function transferRecords(id: string, requestId: string): Promise<AdminGrantRecord[]> {
  const records =
      (await superAdmin.listAdminAudit({ workspace: id, kind: "grant", limit: 200 })).records;
  return records
      .flatMap(record => record.kind === "grant" && record.requestId === requestId ? [record] : [])
      .toReversed();
}

/** Mint this user's test-gatekeeper account, with no auth flow, and read it back. */
async function provisionAccount(api: RpcStub<AuthenticatedApi>): Promise<ConnectedAccount> {
  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  return waitFor("the test account to be provisioned", async () =>
    (await listConnectedAccounts(api)).find(account => account.vendorId === TEST_VENDOR_ID) ?? null);
}

it("gives a workspace with nothing to verify to its new owner at once, keeping its members",
    async () => {
  using stack = new DisposableStack();
  const [from, to, member] = await Promise.all(
      ["from", "to", "member"].map(prefix => person(stack, prefix)));
  const { id, ws } = await newWorkspace(stack, from!);
  expect(await ws.addCollaborator(member!.name, "workspace")).not.toBeNull();
  // The member lists it once they have opened it.
  (await member!.api.openWorkspace(id))[Symbol.dispose]();

  const request = await superAdmin.requestOwnershipTransfer(id, to!.name, true, REASON);
  expect(request).toMatchObject({
    workspaceId: id, workspaceOwner: from!.name, state: "approved", resolvedBy: ADMIN_USERNAME,
    transfer: { newOwner: to!.name, keepPreviousOwner: true, completed: true },
  });
  // The session the previous owner still holds is no longer the owner's, restarted or not.
  await expect(ws.deleteSelf()).rejects.toThrow();
  await waitForOwner(id, to!.name);
  await settleRestart();
  const previous = await reconnected(stack, from!);
  // Each account lists it as the workspace now has it, before any has opened it again: the
  // member's names its new owner too.
  await waitFor("every account to take the change", async () =>
    (await listed(to!, id)) === "owned" && (await listed(previous, id)) === "shared" &&
    (await member!.api.listWorkspaces()).find(entry => entry.id === id)?.owner?.id === to!.name || null);

  // The new owner's session is the owner's: no owner is named to them, and they may delete it.
  using owned = await to!.api.openWorkspace(id);
  expect((await owned.getMetadata()).owner).toBeUndefined();
  // The previous owner is a collaborator who can edit, and the member they added still is one.
  using kept = await previous.api.openWorkspace(id);
  expect(await kept.getMetadata()).toMatchObject({ role: "build", owner: { id: to!.name } });
  await expect(kept.deleteSelf()).rejects.toThrow("Only the workspace owner can delete it.");
  using stillMember = await member!.api.openWorkspace(id);
  expect((await stillMember.getMetadata()).owner).toMatchObject({ id: to!.name });
  expect((await owned.listCollaborators()).map(({ profile }) => profile.id).toSorted())
      .toEqual([from!.name, member!.name].toSorted());

  const steps = await transferRecords(id, request.id);
  expect(steps.map(step => step.method))
      .toEqual(["requestOwnershipTransfer", "approveOwnershipTransfer"]);
  for (const step of steps) {
    expect(step).toMatchObject({
      admin: ADMIN_USERNAME, workspaceOwner: from!.name, reason: REASON,
      transfer: { newOwner: to!.name, keepPreviousOwner: true },
    });
  }
});

it("leaves the previous owner with no access when they are not kept", async () => {
  using stack = new DisposableStack();
  const [from, to, member] = await Promise.all(
      ["gone", "taker", "stays"].map(prefix => person(stack, prefix)));
  const { id, ws } = await newWorkspace(stack, from!);
  expect(await ws.addCollaborator(member!.name, "workspace")).not.toBeNull();

  const request = await superAdmin.requestOwnershipTransfer(id, to!.name, false, REASON);
  expect(request.transfer).toEqual({ newOwner: to!.name, keepPreviousOwner: false, completed: true });
  await waitForOwner(id, to!.name);
  await settleRestart();
  const previous = await reconnected(stack, from!);

  expect(await codeOf(previous.api.openWorkspace(id)))
      .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied);
  await waitFor("the previous owner's listing to go", async () =>
    (await listed(previous, id)) === null || null);
  // Someone only the previous owner had added keeps their access, now through the new owner.
  using stillMember = await member!.api.openWorkspace(id);
  expect(await stillMember.getMetadata()).toMatchObject({ role: "build", owner: { id: to!.name } });
  using owned = await to!.api.openWorkspace(id);
  expect((await owned.listCollaborators()).map(({ profile }) => profile.id)).toEqual([member!.name]);
});

it("holds a workspace whose new owner must choose an account until they open it", async () => {
  using stack = new DisposableStack();
  const [from, to] = await Promise.all(["holder", "heir"].map(prefix => person(stack, prefix)));
  const { id, ws } = await newWorkspace(stack, from!);
  const account = await provisionAccount(from!.api);
  using connection =
      await ws.newGatekeeper(account.id, `https://gadgets-test.example/things/${id.slice(0, 8)}`);
  if (!connection) throw new Error("Failed to create the test connection");
  const heirAccount = await provisionAccount(to!.api);

  const request = await superAdmin.requestOwnershipTransfer(id, to!.name, true, REASON);
  expect(request).toMatchObject({
    state: "approved", transfer: { newOwner: to!.name, completed: false },
  });
  // Nothing has changed hands, and the new owner is listed nowhere.
  expect((await superAdmin.listWorkspaces({ owner: from!.name })).workspaces
      .some(workspace => workspace.id === id)).toBe(true);
  expect(await ws.listCollaborators()).toEqual([]);

  // Opening it verifies them against the connection, with the account they choose, and the
  // workspace is theirs from then on.
  const recorder = new ObserverConfigRecorder().alwaysChoose(heirAccount.id, MAX_OBSERVER_PROMPTS);
  const callback = stubFor(recorder);
  (await to!.api.openWorkspace(id, undefined, callback))[Symbol.dispose]();
  callback[Symbol.dispose]();
  expect(recorder.callCount).toBe(1);
  await waitForOwner(id, to!.name);
  await settleRestart();

  using owned = await to!.api.openWorkspace(id);
  expect((await owned.getMetadata()).owner).toBeUndefined();
  expect((await owned.listCollaborators()).map(({ profile }) => profile.id)).toEqual([from!.name]);
  await waitFor("the new owner's account to list it as theirs", async () =>
    (await listed(to!, id)) === "owned" || null);
});

it("gives a held workspace to whoever the latest approval names", async () => {
  using stack = new DisposableStack();
  const [from, first, second] = await Promise.all(
      ["keeper", "mistyped", "meant"].map(prefix => person(stack, prefix)));
  const { id, ws } = await newWorkspace(stack, from!);
  const account = await provisionAccount(from!.api);
  using connection =
      await ws.newGatekeeper(account.id, `https://gadgets-test.example/things/${id.slice(0, 8)}`);
  if (!connection) throw new Error("Failed to create the test connection");
  const [firstAccount, secondAccount] =
      await Promise.all([provisionAccount(first!.api), provisionAccount(second!.api)]);
  /** Opens the workspace as `who`, choosing `accountId` when asked. */
  const opens = async (who: Person, accountId: number) => {
    const callback = stubFor(new ObserverConfigRecorder().alwaysChoose(accountId, MAX_OBSERVER_PROMPTS));
    try {
      (await who.api.openWorkspace(id, undefined, callback))[Symbol.dispose]();
    } finally {
      callback[Symbol.dispose]();
    }
  };

  // Held for the wrong person, then approved again for the right one: the first holds nothing.
  expect((await superAdmin.requestOwnershipTransfer(id, first!.name, true, REASON)).transfer)
      .toMatchObject({ completed: false });
  expect((await superAdmin.requestOwnershipTransfer(id, second!.name, true, REASON)).transfer)
      .toMatchObject({ newOwner: second!.name, completed: false });
  // Replacing a held transfer ends every session, so that the first is not left mid-verification.
  await settleRestart();
  expect(await codeOf(opens(first!, firstAccount.id)))
      .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied);

  await opens(second!, secondAccount.id);
  await waitForOwner(id, second!.name);
});

it("lets a previous owner who is left out back in by no link of theirs", async () => {
  using stack = new DisposableStack();
  const [from, to, joiner] = await Promise.all(
      ["linker", "inheritor", "joiner"].map(prefix => person(stack, prefix)));
  const { id, ws } = await newWorkspace(stack, from!);
  const { key } = await ws.createShareLink("workspace");
  (await joiner!.api.openWorkspace(id, key))[Symbol.dispose]();

  expect((await superAdmin.requestOwnershipTransfer(id, to!.name, false, REASON)).transfer)
      .toMatchObject({ completed: true });
  await waitForOwner(id, to!.name);
  await settleRestart();
  const previous = await reconnected(stack, from!);

  // Whoever joined by the link keeps their access; the link itself is dead, to its creator too.
  using stillIn = await (await reconnected(stack, joiner!)).api.openWorkspace(id);
  expect(await stillIn.getMetadata()).toMatchObject({ role: "build", owner: { id: to!.name } });
  expect(await codeOf(previous.api.openWorkspace(id, key))).toBeDefined();
  expect(await codeOf(previous.api.openWorkspace(id)))
      .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied);
});

it("has a super admin approve, their own to themself at once, and lets any admin deny", async () => {
  using stack = new DisposableStack();
  const from = await person(stack, "asked");
  const { id } = await newWorkspace(stack, from);
  const other = await person(stack, "other");
  const { id: otherId } = await newWorkspace(stack, other);

  // An admin who is not a super admin asks, and cannot approve.
  const asked = await grace.requestOwnershipTransfer(id, GRACE, true, REASON);
  expect(asked).toMatchObject({ requestedBy: GRACE, state: "pending" });
  expect(asked.transfer).toEqual({ newOwner: GRACE, keepPreviousOwner: true });
  expect(await codeOf(grace.approveOwnershipTransfer(asked.id)))
      .toBe(ADMIN_GRANT_ERROR_CODES.superAdminRequired);
  // It is not a content access request, and a second request for the workspace waits for it.
  expect(await codeOf(superAdmin.approveContentAccess(asked.id)))
      .toBe(ADMIN_GRANT_ERROR_CODES.requestNotFound);
  expect(await codeOf(hopper.requestOwnershipTransfer(id, HOPPER, true, REASON)))
      .toBe(ADMIN_GRANT_ERROR_CODES.requestPending);
  await grace.denyOwnershipTransfer(asked.id);
  expect((await grace.getContentAccessRequest(asked.id)).state).toBe("denied");

  // Asked again, it waits for a super admin, who approves it.
  const again = await grace.requestOwnershipTransfer(id, GRACE, true, REASON);
  expect((await superAdmin.listContentAccessRequests({ pending: true })).map(request => request.id))
      .toContain(again.id);
  const approved = await hopper.approveOwnershipTransfer(again.id);
  expect(approved).toMatchObject({
    state: "approved", resolvedBy: HOPPER, transfer: { newOwner: GRACE, completed: true },
  });
  await waitForOwner(id, GRACE);

  // A super admin transfers a workspace alone, to themself included: asked for, it is approved.
  const own = await superAdmin.requestOwnershipTransfer(otherId, ADMIN_USERNAME, true, REASON);
  expect(own).toMatchObject({
    state: "approved", resolvedBy: ADMIN_USERNAME,
    transfer: { newOwner: ADMIN_USERNAME, completed: true },
  });
  await waitForOwner(otherId, ADMIN_USERNAME);

  expect((await transferRecords(id, asked.id)).map(step => step.method))
      .toEqual(["requestOwnershipTransfer", "denyOwnershipTransfer"]);
  expect((await transferRecords(id, again.id)).map(step => [step.method, step.admin]))
      .toEqual([["requestOwnershipTransfer", GRACE], ["approveOwnershipTransfer", HOPPER]]);
  expect((await transferRecords(otherId, own.id)).map(step => [step.method, step.admin]))
      .toEqual([["requestOwnershipTransfer", ADMIN_USERNAME],
        ["approveOwnershipTransfer", ADMIN_USERNAME]]);
});

it("refuses a new owner who has no account or owns it already, and an owner not the one expected",
    async () => {
  using stack = new DisposableStack();
  const from = await person(stack, "refuser");
  const { id } = await newWorkspace(stack, from);

  expect(await codeOf(superAdmin.requestOwnershipTransfer(id, "nobody-by-this-name", true, REASON)))
      .toBe(ADMIN_GRANT_ERROR_CODES.newOwnerNotFound);
  expect(await codeOf(superAdmin.requestOwnershipTransfer(id, from.name, true, REASON)))
      .toBe(ADMIN_GRANT_ERROR_CODES.alreadyOwner);
  // Nor is it taken from an owner other than the one the caller says they mean.
  expect(await codeOf(superAdmin.requestOwnershipTransfer(id, GRACE, true, REASON, HOPPER)))
      .toBe(ADMIN_GRANT_ERROR_CODES.workspaceChanged);
  expect(await superAdmin.listContentAccessRequests({ pending: true })).toEqual([]);
});

it("leaves a workspace with its owner when the new owner cannot read what it has read", async () => {
  using stack = new DisposableStack();
  const [from, to] = await Promise.all(["reader", "barred"].map(prefix => person(stack, prefix)));
  const { id, ws } = await newWorkspace(stack, from!);
  const account = await provisionAccount(from!.api);
  const url = `https://gadgets-test.example/things/read-${id.slice(0, 8)}`;
  await testControl(harness, "report-subresources", { resourceUrl: url });
  using connection = await ws.newGatekeeper(account.id, url);
  if (!connection) throw new Error("Failed to create the test connection");
  // The workspace reads something through the connection, which the new owner's account may not.
  using session = await connection.openSession() as RpcStub<TestSession>;
  await expect(session.readValue(false, false, undefined, ["doc-1"])).resolves.toBe(42);
  const heirAccount = await provisionAccount(to!.api);
  await testControl(harness, "verify-outcome", {
    label: accountLabel(heirAccount), resourceUrl: url, subresource: "doc-1", allow: false,
    reason: "The test refused this subresource.",
  });

  expect((await superAdmin.requestOwnershipTransfer(id, to!.name, true, REASON)).transfer)
      .toMatchObject({ completed: false });
  // Choosing the account that cannot read it verifies nobody, and the workspace stays where it is.
  const callback = stubFor(new ObserverConfigRecorder().alwaysChoose(heirAccount.id, MAX_OBSERVER_PROMPTS));
  try {
    await expect(to!.api.openWorkspace(id, undefined, callback)).rejects.toThrow();
  } finally {
    callback[Symbol.dispose]();
  }
  await settleRestart();
  expect((await superAdmin.listWorkspaces({ owner: from!.name })).workspaces
      .some(workspace => workspace.id === id)).toBe(true);
  expect((await superAdmin.listWorkspaces({ owner: to!.name })).workspaces).toEqual([]);
  // The owner's session was not ended: nothing changed hands.
  expect((await ws.getMetadata()).owner).toBeUndefined();
});

// Last: the redeploy changes the deployment for every case after it.
it("carries out no held transfer once a redeploy turns admin writes off", async () => {
  using stack = new DisposableStack();
  const [from, to] = await Promise.all(["switched", "waiting"].map(prefix => person(stack, prefix)));
  const { id, ws } = await newWorkspace(stack, from!);
  const account = await provisionAccount(from!.api);
  using connection =
      await ws.newGatekeeper(account.id, `https://gadgets-test.example/things/${id.slice(0, 8)}`);
  if (!connection) throw new Error("Failed to create the test connection");
  const heirAccount = await provisionAccount(to!.api);
  expect((await superAdmin.requestOwnershipTransfer(id, to!.name, true, REASON)).transfer)
      .toMatchObject({ completed: false });

  await harness.redeployWorkshop(config => {
    config.vars = {
      ...config.vars, ADMINS: [ADMIN_USERNAME, GRACE, HOPPER], SUPER_ADMINS: [ADMIN_USERNAME, HOPPER],
    };
  });
  // The redeploy restarts every Worker, ending every session open at the time.
  const heir = await waitFor("the new owner to log in again", async () => {
    try {
      return stack.use(await logIn(stack.use(connect(harness.url)), to!.name));
    } catch {
      return null;
    }
  });

  // The switch that bounded the approval is off, so opening the workspace gives them nothing.
  const callback = stubFor(new ObserverConfigRecorder().alwaysChoose(heirAccount.id, MAX_OBSERVER_PROMPTS));
  try {
    expect(await codeOf(heir.openWorkspace(id, undefined, callback)))
        .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied);
  } finally {
    callback[Symbol.dispose]();
  }
});
