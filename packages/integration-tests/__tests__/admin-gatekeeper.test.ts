import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  ADMIN_ACCESS_ERROR_CODES, ADMIN_CONNECTION_ID, createAdminAccessError, type AdminApi,
} from "@gadgets/workshop-shared/api";
import { loadAllChatHistory } from "../src/agent-session.js";
import type { Harness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, waitFor, waitForIdleChat } from "../src/rpc-client.js";
import {
  addAdminConnection, adminApiOf, agentTurn, auditRecords, codeResults, codeStep,
  collaboratorIds, connectionKinds, GRACE, HEIDI, isRestricted, newMember, newUser, newWorkspace,
  observationTitles, observerStep, openAs, opening, OWNER, reconnect, scriptedTurn, signedInAgain,
  startAdminHarness, turnModels, withAdmins, type Suite, type SuiteUser,
} from "./admin-gatekeeper-harness.js";

// The built-in admin connection: who may add it, what an agent reads through it and how each read
// is recorded, who may open a workspace that has read through it, how an agent asks for it, and
// what a demotion ends.
//
// The deployment's admins and its audit log are deployment-wide, so this file owns its harness
// and its cases run in order.
const models = turnModels();
const network = new NetworkInterceptor({ handlers: [models.handler] });
const scope = new DisposableStack();
let harness: Harness;
let suite: Suite;
let owner: SuiteUser;
let grace: SuiteUser;
let admin: RpcStub<AdminApi>;

beforeAll(async () => {
  network.install();
  harness = await startAdminHarness();
  suite = { harness, models, scope };
  owner = await newUser(suite, OWNER);
  grace = await newUser(suite, GRACE);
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

const NOT_ADMIN = createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.notAdmin).message;
const ONLY_ADMIN_OWNER =
    "Only a workspace owner who is a deployment admin can add the admin connection.";
const NOT_PERMITTED = "could not confirm that you are permitted to observe all of the data";

/** A turn's code that lists one user through the connection. */
const READ = `await attempt("users", () => env.ADMIN.listUsers({ limit: 1 }));`;
const TURNED_OFF = "The admin connection is turned off for this deployment.";
/** What READ records when the read is answered. */
const ANSWERED = { users: { value: expect.objectContaining({ users: [expect.anything()] }) } };

it("is added only by a workspace owner who is a deployment admin", async () => {
  const outsider = await newMember(suite, "outsider");
  const theirs = await newWorkspace(suite, outsider, "An outsider's workspace");
  await expect(theirs.ws.newAdminGatekeeper()).rejects.toThrow(ONLY_ADMIN_OWNER);
  const turn = await agentTurn(outsider, theirs.ws, `out.admin = { value: typeof env.ADMIN };`);
  expect(await turn.results()).toEqual({ admin: { value: "undefined" } });

  // A deployment admin who collaborates in the owner's workspace cannot add it there either: it
  // would read as the owner.
  const desk = await newWorkspace(suite, owner, "Triage, shared");
  expect(await desk.ws.addCollaborator(GRACE, "workspace")).not.toBeNull();
  using graceWs = await openAs(suite, grace, desk.id);
  await expect(graceWs.newAdminGatekeeper()).rejects.toThrow(ONLY_ADMIN_OWNER);

  await addAdminConnection(desk.ws);
  expect(await connectionKinds(admin, desk.id)).toEqual(["admin"]);
  expect(await connectionKinds(admin, theirs.id)).toEqual([]);
});

it("reads as the owner, each read observed and the views' calls audited through the gatekeeper",
    async () => {
  const subject = await newMember(suite, "subject");
  const theirs = await newWorkspace(suite, subject, "A user's workspace");
  await theirs.ws.newChat("hello", null);
  const triage = await newWorkspace(suite, owner, "Triage reads");
  const notes = await newWorkspace(suite, owner, "Notes");

  const connection = await addAdminConnection(triage.ws);
  expect(await isRestricted(triage.ws)).toBe(false);
  expect(await observationTitles(triage.ws)).toEqual([]);

  const turn = await agentTurn(owner, triage.ws, `
    ${READ}
    await attempt("view", async () => {
      const view = await env.ADMIN.inspectWorkspace(
          ${JSON.stringify(theirs.id)}, "Looking into a report");
      return { id: (await view.describe()).id, chats: (await view.listChats()).length };
    });
    await attempt("account", async () => {
      const view = await env.ADMIN.inspectUser(${JSON.stringify(subject.name)}, "Looking");
      return (await view.describe()).profile.id;
    });`, { connection });
  expect(await turn.results()).toEqual({
    ...ANSWERED,
    view: { value: { id: theirs.id, chats: 1 } },
    account: { value: subject.name },
  });

  // The views' opens and calls are recorded as the owner's, made through the gatekeeper, for the
  // reason the Workshop gives, which names the workspace they came from: the agent's own stays in
  // that workspace. A listing is read with no record in the audit log.
  const reason = `Opened through the admin connection of workspace ${triage.id}`;
  const records = await auditRecords(admin, { workspace: theirs.id });
  expect(records.map(record => record.method)).toEqual(["listChats", "describe", "inspectWorkspace"]);
  for (const record of records) {
    expect(record).toMatchObject({ kind: "workspace", admin: OWNER, via: "gatekeeper", reason });
  }
  const accountCalls = await auditRecords(admin, { kind: "user", owner: subject.name });
  expect(accountCalls.map(record => record.method).toSorted()).toEqual(["describe", "inspectUser"]);
  for (const record of accountCalls) {
    expect(record).toMatchObject({ kind: "user", admin: OWNER, via: "gatekeeper", reason });
  }

  // Each read, the unaudited ones included, is an observation of the workspace that made it,
  // and the first marked it as holding restricted data.
  expect((await observationTitles(triage.ws)).toReversed()).toEqual([
    "List users", "Open an admin view of a workspace", "Admin view: describe the workspace",
    "Admin view: list chats", "Open an admin view of a user's account",
    "Admin view: describe the account",
  ]);
  expect(await isRestricted(triage.ws)).toBe(true);
  expect(await isRestricted(notes.ws)).toBe(false);
});

it("refuses the methods the binding lacks, and changes nothing", async () => {
  // Each call below is one the Admin API would carry out for the owner. So what is unchanged
  // afterwards is unchanged because the call went nowhere.
  const { siteName, signupsEnabled } = await admin.getSettings();
  const settingRecords = (await auditRecords(admin, { kind: "setting" })).length;
  const triage = await newWorkspace(suite, owner, "Triage omitted");
  const connection = await addAdminConnection(triage.ws);

  const turn = await agentTurn(owner, triage.ws, `
    await attempt("setSiteName", () => env.ADMIN.setSiteName("Renamed by an agent"));
    await attempt("setSignupsEnabled", () => env.ADMIN.setSignupsEnabled(${!signupsEnabled}));
    await attempt("writeWorkspace", () => env.ADMIN.writeWorkspace(
        ${JSON.stringify(triage.id)}, "Restarting", "restartWorkspace", {}));
    await attempt("getUpdateStatus", () => env.ADMIN.getUpdateStatus());`, { connection });
  const results = await turn.results();
  expect(Object.keys(results)).toEqual(
      ["setSiteName", "setSignupsEnabled", "writeWorkspace", "getUpdateStatus"]);
  for (const [name, attempt] of Object.entries(results)) {
    expect(attempt, name).toEqual(
        { error: `The RPC receiver does not implement the method "${name}".` });
  }

  expect(await admin.getSettings()).toMatchObject({ siteName, signupsEnabled });
  expect(await auditRecords(admin, { kind: "setting" })).toHaveLength(settingRecords);
  // A call that reached nothing observed nothing.
  expect(await observationTitles(triage.ws)).toEqual([]);
  expect(await isRestricted(triage.ws)).toBe(false);
});

it("lets only deployment admins open a workspace that holds it, each as themselves with no " +
    "account to choose",
    async () => {
  const triage = await newWorkspace(suite, owner, "Triage desk");
  const { ws } = triage;
  const builder = await newMember(suite, "builder");
  expect(await ws.addCollaborator(builder.name, "workspace")).not.toBeNull();
  expect(await ws.addCollaborator(GRACE, "workspace")).not.toBeNull();
  const connection = await addAdminConnection(ws);

  // A collaborator who is no admin is refused as soon as the connection is in the workspace,
  // before it has read anything, and asked for no account.
  const refusal = { asked: [], outcome: expect.stringContaining(NOT_PERMITTED) };
  expect(await observerStep(suite, builder, triage.id)).toEqual(refusal);
  expect((await observerStep(suite, builder, triage.id)).outcome)
      .toContain("Deployment admin — Only a deployment admin can see what this connection reads.");
  const read = await agentTurn(owner, ws, READ, { connection });
  expect(await read.results()).toEqual(ANSWERED);
  expect(await isRestricted(ws)).toBe(true);
  expect(await observerStep(suite, builder, triage.id)).toEqual(refusal);
  // A deployment admin opens it as herself, asked for nothing.
  expect(await observerStep(suite, grace, triage.id)).toEqual({ asked: [], outcome: "opened" });
  using graceWs = await openAs(suite, grace, triage.id);
  expect(await collaboratorIds(ws)).toEqual(expect.arrayContaining([builder.name, GRACE]));

  // Her agent's calls through the connection are made as the owner, whoever's agent makes them.
  const turn = await agentTurn(grace, graceWs, `
    await attempt("view", async () => {
      const view = await env.ADMIN.inspectWorkspace(${JSON.stringify(triage.id)}, "Looking");
      return (await view.describe()).id;
    });`, { connection });
  expect(await turn.results()).toEqual({ view: { value: triage.id } });
  const [described] = await auditRecords(admin, { workspace: triage.id, method: "describe" });
  expect(described).toMatchObject({ admin: OWNER, via: "gatekeeper" });

  // An admin inspecting the workspace sees the connection, made by the owner, and asks a
  // recipient for no account for it; Grace's admission chose none.
  using view = await admin.inspectWorkspace(triage.id, "Checking the admin connection");
  expect((await view.listGatekeepers()).find(gk => gk.id === connection.id)).toMatchObject({
    resourceTitle: "Deployment admin", creationSpec: { type: "admin" },
    createdBy: expect.objectContaining({ id: OWNER }),
  });
  expect((await view.listGatekeepers()).find(gk => gk.id === connection.id)?.vendorId)
      .toBeUndefined();
  expect(await view.listObserverRequirements("workspace")).toEqual([]);
  const observers = await view.listObservers();
  expect(observers.find(observer => observer.profile.id === GRACE)?.accountChoices).toEqual([]);
});

it("is added when an agent asks for it and the owner sets it up, in one call that outlasts the " +
    "restart it schedules", async () => {
  const triage = await newWorkspace(suite, owner, "Triage, requested");
  const { chatId, script } = await scriptedTurn(owner, triage.ws, [
    { toolCall: { id: "request", name: "requestConnection", arguments: {
      vendorId: ADMIN_CONNECTION_ID, reason: "To list the deployment's users.",
      bindingName: "ADMIN",
    } } },
    codeStep(READ),
    { text: "Done." },
  ]);
  const history = () => loadAllChatHistory(before => triage.ws.getChatHistory(chatId, before));
  const card = (await history()).find(message => message.type === "connectionRequest");
  if (card?.type !== "connectionRequest") throw new Error("The agent did not request the connection");
  expect(card).toMatchObject(
      { vendorId: ADMIN_CONNECTION_ID, vendorName: "Deployment admin", state: "pending" });

  // A "build" collaborator is connected, so publishing the connection restarts the workspace and
  // ends both sessions; the request is accepted in the same call, before the restart.
  expect(await triage.ws.addCollaborator(GRACE, "workspace")).not.toBeNull();
  using graceWs = await openAs(suite, grace, triage.id);
  const created = triage.ws.newAdminGatekeeper(card.requestId);
  const [, id] = await Promise.all([created, created.getId()]);
  await waitFor("the collaborator's session to end", async () =>
      await graceWs.getMetadata().then(() => null, () => true));

  // The restarted workspace resumes the turn as it wakes, which the owner's reconnect does.
  const ws = suite.scope.use(await (await reconnect(suite, owner)).openWorkspace(triage.id));
  await waitFor("the resumed turn to end", async () => script.done() || null);
  await waitForIdleChat(ws, chatId);
  expect((await loadAllChatHistory(before => ws.getChatHistory(chatId, before)))
      .find(message => message.type === "connectionRequest"))
      .toMatchObject({ state: "accepted", gatekeeperId: id });
  expect((await codeResults(ws, chatId)).at(-1)).toEqual(ANSWERED);
});

it("reads nothing and is added nowhere while a deployment admin has it turned off", async () => {
  const triage = await newWorkspace(suite, owner, "Triage, switched off");
  const connection = await addAdminConnection(triage.ws);
  const first = await agentTurn(owner, triage.ws, READ, { connection });
  expect(await first.results()).toEqual(ANSWERED);
  const row = async () => (await admin.getSettings()).resourceVendors
      .find(vendor => vendor.vendorId === ADMIN_CONNECTION_ID);
  expect(await row()).toMatchObject({ enabled: true });

  using publicApi = connect(harness.url);
  await admin.setGatekeeperMode(ADMIN_CONNECTION_ID, "disabled");
  try {
    expect(await row()).toMatchObject({ enabled: false });
    expect((await publicApi.getServerConfig()).adminConnectionEnabled).toBe(false);
    // The connection the workspace holds opens no session, and no other can be added.
    const off = await agentTurn(owner, triage.ws, READ, { chatId: first.chatId });
    expect(await off.results()).toEqual({ users: { error: expect.stringContaining(TURNED_OFF) } });
    const other = await newWorkspace(suite, owner, "Triage, none added");
    await expect(other.ws.newAdminGatekeeper()).rejects.toThrow(TURNED_OFF);
    expect(await connectionKinds(admin, other.id)).toEqual([]);
  } finally {
    await admin.setGatekeeperMode(ADMIN_CONNECTION_ID, "enabled");
  }

  expect((await publicApi.getServerConfig()).adminConnectionEnabled).toBe(true);
  const on = await agentTurn(owner, triage.ws, READ, { chatId: first.chatId });
  expect(await on.results()).toEqual(ANSWERED);
});

// Last: each redeploy ends every session the cases above opened.
it("refuses a demoted owner's next read and a demoted collaborator's open, and answers again " +
    "once they are admins again", async () => {
  const triage = await newWorkspace(suite, owner, "Triage, demoted");
  expect(await triage.ws.addCollaborator(GRACE, "workspace")).not.toBeNull();
  const connection = await addAdminConnection(triage.ws);
  const first = await agentTurn(owner, triage.ws, READ, { connection });
  expect(await first.results()).toEqual(ANSWERED);
  expect(await opening(suite, grace, triage.id)).toBe("opened");

  await harness.redeployWorkshop(withAdmins([HEIDI]));
  const demoted = await signedInAgain(suite, owner);
  expect(await demoted.api.getAdminApi()).toBeNull();
  const ws = suite.scope.use(await demoted.api.openWorkspace(triage.id));
  const cut = await agentTurn(demoted, ws, READ, { chatId: first.chatId });
  expect(await cut.results()).toEqual({ users: { error: expect.stringContaining(NOT_ADMIN) } });
  await expect(ws.newAdminGatekeeper()).rejects.toThrow(ONLY_ADMIN_OWNER);
  // A collaborator demoted with them is no longer one who may see what it read.
  expect(await opening(suite, await signedInAgain(suite, grace), triage.id))
      .toContain(NOT_PERMITTED);

  await harness.redeployWorkshop(withAdmins());
  const restored = await signedInAgain(suite, owner);
  const again = suite.scope.use(await restored.api.openWorkspace(triage.id));
  const answered = await agentTurn(restored, again, READ, { chatId: first.chatId });
  expect(await answered.results()).toEqual(ANSWERED);
  expect(await opening(suite, await signedInAgain(suite, grace), triage.id)).toBe("opened");
});
