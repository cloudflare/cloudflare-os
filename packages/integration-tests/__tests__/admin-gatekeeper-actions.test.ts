import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { AdminApi, Overseer } from "@gadgets/workshop-shared/api";
import type { Harness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { waitFor, waitForIdleChat } from "../src/rpc-client.js";
import {
  addAdminConnection, adminActions, adminApiOf, agentTurn, isRestricted, newMember, newUser,
  newWorkspace, OWNER, pendingActions, startAdminHarness, TAGS, turnModels, writesMade,
  type AdminConnection, type Suite, type SuiteUser,
} from "./admin-gatekeeper-harness.js";

// The admin connection's write to a workspace: it waits in the workspace for a person, and is
// made once approved as the owner, through the connection.
//
// The audit log is deployment-wide, so this file owns its harness and runs serially.
const models = turnModels();
const network = new NetworkInterceptor({ handlers: [models.handler] });
const scope = new DisposableStack();
let harness: Harness;
let suite: Suite;
let owner: SuiteUser;
let admin: RpcStub<AdminApi>;

beforeAll(async () => {
  network.install();
  harness = await startAdminHarness([], { ADMIN_WORKSPACE_WRITES: "on" });
  suite = { harness, models, scope };
  owner = await newUser(suite, OWNER);
  admin = await adminApiOf(suite, owner);
});

afterAll(async () => {
  try {
    scope.dispose();
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

const json = JSON.stringify;

type Triage = { ws: RpcStub<Overseer>; id: string; connection: AdminConnection };

/** A workspace of the owner with the admin connection. */
async function triageWorkspace(title: string): Promise<Triage> {
  const { ws, id } = await newWorkspace(suite, owner, title);
  const connection = await addAdminConnection(ws);
  return { ws, id, connection };
}

/** Code that calls `call` on the admin binding and records how it ends under `name`. */
const attempt = (name: string, call: string) => `await attempt(${json(name)}, () => ${call});`;

it("holds a write for a person and makes it once approved, as the owner through the connection",
    async () => {
  const wanted = await newMember(suite, "target");
  const theirs = await newWorkspace(suite, wanted, "Target");
  const { ws, id, connection } = await triageWorkspace("Triage, writes");
  const reason = "The owner asked us to restart it";

  const turn = await agentTurn(owner, ws, attempt("write", `env.ADMIN.writeWorkspace(
      ${json(theirs.id)}, "restartWorkspace", {}, ${json(reason)})`), { connection });
  expect(turn.paused()).toBe(true);
  const [write] = await pendingActions(ws, 1);
  expect(write).toMatchObject({ description: {
    title: `Restart workspace ${theirs.id}`, autoApprovable: false,
    actionKind: { tag: TAGS.workspaceWriteRequest },
  } });
  expect(await writesMade(admin, theirs.id)).toEqual([]);

  // A restart ends the target owner's whole RPC session.
  let restarted = false;
  theirs.ws.onRpcBroken(() => { restarted = true; });
  await ws.approveAction(write!.id);
  expect(await turn.resumed()).toEqual({ write: { value: null } });
  await waitFor("the target owner's session to end", async () => restarted || null);
  expect(await writesMade(admin, theirs.id)).toEqual([expect.objectContaining({
    method: "restartWorkspace", admin: OWNER, via: "gatekeeper", reason, agent: { workspaceId: id },
  })]);
  // Queuing and applying read nothing through the binding, so neither marked the workspace.
  expect(await isRestricted(ws)).toBe(false);
});

it("does nothing for a write a person rejects, and refuses one to its own workspace", async () => {
  const wanted = await newMember(suite, "other");
  const theirs = await newWorkspace(suite, wanted, "Other target");
  const { ws, id, connection } = await triageWorkspace("Triage, rejections");

  const refused = await agentTurn(owner, ws, attempt("write", `env.ADMIN.writeWorkspace(
      ${json(theirs.id)}, "restartWorkspace", {}, "Not this one")`), { connection });
  const [first] = await pendingActions(ws, 1);
  await ws.rejectAction(first!.id);
  await pendingActions(ws, 0);
  await waitForIdleChat(ws, refused.chatId);
  expect(await writesMade(admin, theirs.id)).toEqual([]);

  const own = await agentTurn(owner, ws, attempt("write", `env.ADMIN.writeWorkspace(
      ${json(id)}, "restartWorkspace", {}, "Restart us")`), { chatId: refused.chatId });
  expect(await own.results()).toEqual({ write: {
    error: "The admin connection cannot write to the workspace that holds it.",
  } });
  expect((await adminActions(ws)).map(action => action.description.actionKind?.tag))
      .toEqual([TAGS.workspaceWriteRequest]);
});

it("fails for good a write the Admin API refuses once approved, so that it can only be rejected",
    async () => {
  const { ws, connection } = await triageWorkspace("Triage, refusals");
  // In the form listWorkspaces() gives, so it is queued, but no workspace of this deployment.
  const nowhere = "0".repeat(64);

  const turn = await agentTurn(owner, ws, attempt("write", `env.ADMIN.writeWorkspace(
      ${json(nowhere)}, "restartWorkspace", {}, "Restart it")`), { connection });
  const [write] = await pendingActions(ws, 1);
  await expect(ws.approveAction(write!.id)).rejects.toThrow();
  const [failed] = await pendingActions(ws, 1);
  expect(failed).toMatchObject({ id: write!.id, applyError: {
    message: expect.stringContaining("This action will not run again"), retryable: false,
  } });
  expect(failed!.applyError).not.toHaveProperty("outcomeUnknown");

  await ws.rejectAction(write!.id);
  await pendingActions(ws, 0);
  await waitForIdleChat(ws, turn.chatId);
});
