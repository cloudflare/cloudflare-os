import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ADMIN_ACCESS_ERROR_CODES, ADMIN_GRANT_ERROR_CODES, getAdminAccessErrorCode,
  getAdminGrantErrorCode, type AdminApi, type AdminGrantRecord, type AdminWorkspaceView,
} from "@gadgets/workshop-shared/api";
import { ADMIN_USERNAME, startHarness, type Harness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, nextUsernames, signUp, waitFor } from "../src/rpc-client.js";

// Two deployment admins beside ADMIN_USERNAME, who is the one super admin.
const GRACE = "grace";
const HOPPER = "hopper";
const REASON = "The owner cannot be reached and their gadget is failing";

// The level is deployment-wide and a case lowers it, so this file owns its harness and its cases
// run in order.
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
    gatekeepers: [],
    patchWorkshop: config => {
      config.vars = {
        ...config.vars, ADMINS: [ADMIN_USERNAME, GRACE, HOPPER], SUPER_ADMINS: [ADMIN_USERNAME],
        ADMIN_WORKSPACE_ACCESS_MAX: "content",
      };
    },
  });
  superAdmin = await adminApiOf(ADMIN_USERNAME);
  grace = await adminApiOf(GRACE);
  hopper = await adminApiOf(HOPPER);
  await superAdmin.setAdminWorkspaceAccess("content");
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
    return getAdminAccessErrorCode(error) ?? getAdminGrantErrorCode(error);
  }
  throw new Error("The call was not refused");
}

/** A fresh user's workspace holding a chat, once the directory lists it. */
async function newWorkspace(stack: DisposableStack, prefix: string)
    : Promise<{ id: string; chatId: number }> {
  const [name] = nextUsernames(prefix);
  const owner = stack.use(await signUp(stack.use(connect(harness.url)), name!));
  const ws = stack.use(await owner.newWorkspace());
  const id = (await ws.getMetadata()).id;
  const title = `Workspace ${id.slice(0, 8)} of ${name}`;
  await ws.setTitle(title);
  const chatId = await ws.newChat("hello", null, "auto");
  await waitFor(`${title} to be listed`, async () =>
    (await superAdmin.listWorkspaces({ owner: name })).workspaces
        .some(workspace => workspace.id === id && workspace.title === title) || null);
  return { id, chatId };
}

/** The grant records the audit log holds of request `requestId`, oldest first. */
async function grantRecords(id: string, requestId: string): Promise<AdminGrantRecord[]> {
  const records =
      (await superAdmin.listAdminAudit({ workspace: id, kind: "grant", limit: 200 })).records;
  return records
      .flatMap(record => record.kind === "grant" && record.requestId === requestId ? [record] : [])
      .toReversed();
}

/** Whether `admin` reads chat `chatId` of workspace `id` through a content view. */
async function readsChat(admin: RpcStub<AdminApi>, id: string, chatId: number): Promise<boolean> {
  using view = await (admin.inspectWorkspace(id, REASON, { access: "content" }) as
      unknown as Promise<RpcStub<AdminWorkspaceView>>);
  return (await view.getChat(chatId)).messages
      .some(message => "message" in message && message.message === "hello");
}

it("tells each admin whether they are a super admin", async () => {
  expect((await superAdmin.getSettings()).superAdmin).toBe(true);
  expect((await grace.getSettings()).superAdmin).toBe(false);
});

it("approves a super admin's own request at once, recording the request and the approval",
    async () => {
  using stack = new DisposableStack();
  const { id, chatId } = await newWorkspace(stack, "superown");

  const request = await superAdmin.requestContentAccess(id, REASON);
  expect(request).toMatchObject({
    workspaceId: id, requestedBy: ADMIN_USERNAME, resolvedBy: ADMIN_USERNAME, state: "approved",
    grantId: expect.any(String),
  });
  expect(await superAdmin.getContentAccessRequest(request.id)).toEqual(request);
  expect(await readsChat(superAdmin, id, chatId)).toBe(true);

  const steps = await grantRecords(id, request.id);
  expect(steps.map(step => step.method)).toEqual(["requestContentAccess", "approveContentAccess"]);
  expect(steps.at(-1)).toMatchObject(
      { admin: ADMIN_USERNAME, requestedBy: ADMIN_USERNAME, grantId: request.grantId });
});

it("leaves another admin's request pending until a super admin approves it", async () => {
  using stack = new DisposableStack();
  const { id, chatId } = await newWorkspace(stack, "superpending");

  const request = await grace.requestContentAccess(id, REASON);
  expect(request).toMatchObject({ requestedBy: GRACE, state: "pending" });
  // Neither its requester nor another admin who is not a super admin can approve it.
  for (const admin of [grace, hopper]) {
    expect(await codeOf(admin.approveContentAccess(request.id)))
        .toBe(ADMIN_GRANT_ERROR_CODES.superAdminRequired);
  }
  expect((await grace.getContentAccessRequest(request.id)).state).toBe("pending");

  const approved = await superAdmin.approveContentAccess(request.id);
  expect(approved).toMatchObject(
      { state: "approved", resolvedBy: ADMIN_USERNAME, grantId: expect.any(String) });
  expect(await readsChat(grace, id, chatId)).toBe(true);
  expect((await grantRecords(id, request.id)).map(step => [step.method, step.admin])).toEqual([
    ["requestContentAccess", GRACE], ["approveContentAccess", ADMIN_USERNAME],
  ]);
});

it("refuses a request below level content, a super admin's included", async () => {
  using stack = new DisposableStack();
  const { id } = await newWorkspace(stack, "superbelow");
  try {
    await superAdmin.setAdminWorkspaceAccess("metadata");
    for (const admin of [superAdmin, grace]) {
      expect(await codeOf(admin.requestContentAccess(id, REASON)))
          .toBe(ADMIN_ACCESS_ERROR_CODES.contentOff);
    }
  } finally {
    await superAdmin.setAdminWorkspaceAccess("content");
  }
  expect((await superAdmin.listContentAccessRequests())
      .filter(listed => listed.workspaceId === id)).toEqual([]);
});
