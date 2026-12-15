import { afterAll, beforeAll, expect, it } from "vitest";
import type { RpcPromise, RpcStub } from "capnweb";
import { uiModuleKey } from "@gadgets/workshop-shared/ui-page";
import {
  actionChangeTime, type ActionHistoryFilter, type ActionLogEntry, type ActionsSubscriber,
  type AuthenticatedApi, type GatekeeperClient, type Overseer,
} from "@gadgets/workshop-shared/api";
import type { TestSession } from "../fixtures/gatekeeper-test/src/test-gatekeeper.js";
import {
  startTestGatekeeperHarness, TEST_VENDOR_ID, testActionState, type Harness,
} from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  accountLabel, connect, listConnectedAccounts, logIn, MAX_OBSERVER_PROMPTS, nextUsernames,
  ObserverConfigRecorder, RpcTarget, signUp, stubFor, waitFor, type ConnectedAccount,
} from "../src/rpc-client.js";

let harness: Harness;
const network = new NetworkInterceptor();

beforeAll(async () => {
  network.install();
  harness = await startTestGatekeeperHarness();
});

afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

class ActionRecorder extends RpcTarget implements ActionsSubscriber {
  readonly entries: ActionLogEntry[] = [];
  readonly #ready = Promise.withResolvers<void>();
  readonly loaded = this.#ready.promise;
  entry(record: ActionLogEntry) { this.entries.push(record); }
  ready() { this.#ready.resolve(); }
}

async function listAll(ws: RpcStub<Overseer>, filter: ActionHistoryFilter, beforeId?: number) {
  const entries: ActionLogEntry[] = [];
  let pages = 0;
  do {
    const page = await ws.listActions({ filter, beforeId });
    entries.push(...page.entries);
    beforeId = page.nextBeforeId;
    pages++;
  } while (beforeId !== undefined);
  return { entries, pages };
}

async function approveWrite(ws: RpcStub<Overseer>, value: number): Promise<number> {
  const { entries } = await listAll(ws, "pending");
  const write = entries.find(e => e.description.title === `Set the test value to ${value}`);
  if (!write) throw new Error(`No pending write of ${value}`);
  await ws.approveAction(write.id);
  return write.id;
}

async function writeValues(session: RpcStub<TestSession>, from: number, to: number) {
  // Sequential, so action ids follow the values.
  for (let value = from; value < to; value++) await session.writeValue(value);
}

const ids = (entries: ActionLogEntry[]) => entries.map(e => e.id);
const idsDown = (from: number, to: number) =>
  Array.from({ length: from - to + 1 }, (_, i) => from - i);

const actionState = (label: string) => testActionState(harness, label);

async function provisionAccount(api: RpcStub<AuthenticatedApi>): Promise<ConnectedAccount> {
  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  return waitFor("the test account to be provisioned", async () => {
    const accounts = await listConnectedAccounts(api);
    return accounts.find(a => a.vendorId === TEST_VENDOR_ID) ?? null;
  });
}

async function reopenAfterRestart(
    workspaceId: string, username: string, observerAccountId?: number) {
  return waitFor("the workspace to come back after the restart", async () => {
    using stack = new DisposableStack();
    // A fresh recorder per attempt, so a failed attempt can't consume a later one's responses.
    using callback = observerAccountId === undefined ? undefined : stubFor(
        new ObserverConfigRecorder().alwaysChoose(observerAccountId, MAX_OBSERVER_PROMPTS));
    try {
      const api = await logIn(stack.use(connect(harness.url)), username);
      const overseer = stack.use(await api.openWorkspace(workspaceId, undefined, callback));
      await overseer.getMetadata();
      return Object.assign(stack.move(), { overseer });
    } catch {
      return null;
    }
  });
}

it("pages, filters, streams and replays a workspace's action history", async () => {
  const [owner] = nextUsernames("historyowner");
  let workspaceId: string;
  let gatekeeperId: number;
  let watermark: Date;

  {
    using publicApi = connect(harness.url);
    using api = await signUp(publicApi, owner);
    await api.provisionAmbientAccount(TEST_VENDOR_ID);
    const account = await waitFor("the test account", async () =>
      (await listConnectedAccounts(api)).find(a => a.vendorId === TEST_VENDOR_ID) ?? null);
    using ws = await api.newWorkspace();
    workspaceId = (await ws.getMetadata()).id;
    using gatekeeper = await ws.newGatekeeper(
        account.id, "https://gadgets-test.example/things/action-history");
    if (!gatekeeper) throw new Error("Failed to create the test connection");
    gatekeeperId = await gatekeeper.getId();
    using session = await gatekeeper.openSession() as RpcStub<TestSession>;
    // Staged writes apply at once unless staging holds them, as it does once the workspace has
    // read restricted data: this read is record 0.
    await session.readValue(true);
    await writeValues(session, 1000, 1055);

    const live = new ActionRecorder();
    using liveStub = stubFor(live);
    using _subscription = await ws.subscribeToActions(liveStub);
    await live.loaded;
    expect(live.entries).toEqual([]);
    await session.readValue();
    await waitFor("the live observation", async () => live.entries[0] ?? null);
    expect(live.entries).toMatchObject([{ id: 56, type: "observation" }]);

    const firstPending = await ws.listActions({ filter: "pending" });
    expect(firstPending.nextBeforeId).toBeDefined();
    const approvedId = await approveWrite(ws, 1000);
    const approved = await waitFor("the live approval", async () =>
      live.entries.find(e => e.id === approvedId && e.state === "approved") ?? null);
    const restPending = await listAll(ws, "pending", firstPending.nextBeforeId);
    expect(ids([...firstPending.entries, ...restPending.entries])).toEqual(idsDown(55, 2));

    const [all, actions, observations, pending] = await Promise.all(
        (["all", "action", "observation", "pending"] as const).map(filter => listAll(ws, filter)));
    expect(ids(all.entries)).toEqual(idsDown(56, 0));
    expect(all.pages).toBeGreaterThan(1);
    expect(ids([...observations.entries, ...actions.entries]).toSorted((a, b) => b - a))
        .toEqual(ids(all.entries));
    expect(observations.entries).toMatchObject([
      { state: "approved", description: { title: "Read the test value" } },
      { id: 0, state: "approved", description: { title: "Read the test value" } },
    ]);
    expect(actions.entries.map(e => e.state)).toEqual([...Array(54).fill("pending"), "approved"]);
    expect(pending.entries).toEqual(actions.entries.filter(e => e.state === "pending"));

    watermark = actionChangeTime(approved);
  }

  using publicApi = connect(harness.url);
  using api = await logIn(publicApi, owner);
  using ws = await api.openWorkspace(workspaceId);
  using gatekeeper = await ws.getGatekeeperById(gatekeeperId);
  using session = await gatekeeper.openSession() as RpcStub<TestSession>;
  await writeValues(session, 1055, 1058);
  await approveWrite(ws, 1001);

  const replay = new ActionRecorder();
  using replayStub = stubFor(replay);
  const subscribing = ws.subscribeToActions(replayStub, watermark);
  const { entries } = await listAll(ws, "all");
  using _subscription = await subscribing;
  await replay.loaded;

  const replayed = new Map(replay.entries.map(e => [e.id, e]));
  expect(replayed.size).toBe(replay.entries.length);
  expect(replayed).toEqual(new Map(entries
      .filter(e => actionChangeTime(e) >= watermark)
      .map(e => [e.id, e])));
  expect([...replayed.keys()]).toEqual(expect.arrayContaining([1, 2, 57, 58, 59]));
  // Unchanged since long before the watermark; also fails if approval stops stamping appliedAt.
  expect(replayed.has(3)).toBe(false);
  const times = replay.entries.map(e => actionChangeTime(e).getTime());
  expect(times).toEqual(times.toSorted((a, b) => a - b));
});

it("applies route to the account whose connection staged the write", async () => {
  const [alice, bob] = nextUsernames("routingalice", "routingbob");
  // Released before reopening; `using` covers early failures.
  using setup = new DisposableStack();
  const aliceApi = setup.use(await signUp(setup.use(connect(harness.url)), alice));
  const aliceAccount = await provisionAccount(aliceApi);
  const ws = setup.use(await aliceApi.newWorkspace());
  const workspaceId = (await ws.getMetadata()).id;
  const aliceGatekeeper = await ws.newGatekeeper(
      aliceAccount.id, "https://gadgets-test.example/things/routing-alice");
  if (!aliceGatekeeper) throw new Error("Failed to create Alice's connection");
  const aliceGatekeeperId = await setup.use(aliceGatekeeper).getId();

  const bobApi = setup.use(await signUp(setup.use(connect(harness.url)), bob));
  const bobAccount = await provisionAccount(bobApi);
  if (!await ws.addCollaborator(bob, "workspace")) throw new Error("Failed to add Bob");
  const callback = setup.use(stubFor(
      new ObserverConfigRecorder().alwaysChoose(bobAccount.id, MAX_OBSERVER_PROMPTS)));
  const bobWs = setup.use(await bobApi.openWorkspace(workspaceId, undefined, callback));
  // A live build collaborator makes this account-requiring connection restart the workspace
  // ~100ms after the call; pipelining getId() fetches the id before the abort.
  const bobGatekeeperId = await (bobWs.newGatekeeper(
      bobAccount.id, "https://gadgets-test.example/things/routing-bob") as
      RpcPromise<GatekeeperClient<any>>).getId();

  await waitFor("the restart to fell the old workspace instance", () =>
    ws.getMetadata().then(() => null, () => true));
  setup.dispose();

  using aliceSide = await reopenAfterRestart(workspaceId, alice);
  using bobSide = await reopenAfterRestart(workspaceId, bob, bobAccount.id);
  using aliceConnection = await aliceSide.overseer.getGatekeeperById(aliceGatekeeperId);
  using aliceSession = await aliceConnection.openSession() as RpcStub<TestSession>;
  using bobConnection = await bobSide.overseer.getGatekeeperById(bobGatekeeperId);
  using bobSession = await bobConnection.openSession() as RpcStub<TestSession>;
  // The fixture numbers actions per account.
  expect(await Promise.all([aliceSession.writeValue(21), bobSession.writeValue(22)]))
      .toEqual([1, 1]);

  // Staged writes apply at once, each through the connection, and so the account, that staged it.
  const aliceLabel = accountLabel(aliceAccount);
  const bobLabel = accountLabel(bobAccount);
  await waitFor("both writes to apply", async () =>
    (await actionState(aliceLabel)).applyCount === 1 &&
        (await actionState(bobLabel)).applyCount === 1 || null);
  await expect(actionState(aliceLabel)).resolves.toEqual({ pending: [], value: 21, applyCount: 1 });
  await expect(actionState(bobLabel)).resolves.toEqual({ pending: [], value: 22, applyCount: 1 });
  expect((await listAll(aliceSide.overseer, "pending")).entries).toEqual([]);
});

it("hands a client the UI code its connection's gatekeeper supplies, built from its modules", async () => {
  const [owner] = nextUsernames("uiowner");
  using publicApi = connect(harness.url);
  using api = await signUp(publicApi, owner);
  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  const account = await waitFor("the test account", async () =>
    (await listConnectedAccounts(api)).find(a => a.vendorId === TEST_VENDOR_ID) ?? null);
  using ws = await api.newWorkspace();
  using gatekeeper = await ws.newGatekeeper(account.id, "https://gadgets-test.example/things/drawn");
  if (!gatekeeper) throw new Error("Failed to create the test connection");

  expect(await gatekeeper.describe()).toMatchObject({ hasGadgetUi: true, hasActionCard: true });
  // Built as a gadget's UI is: the import rewritten, and only what client.js reaches included.
  expect(await gatekeeper.getUiBundle()).toEqual({ modules: [
    { path: "client.js", code: `import { text } from "${uiModuleKey("ui/text.js")}";\n` +
      `export default { main() { document.body.textContent = text; } };\n` },
    { path: "ui/text.js", code: `export const text = "test UI";\n` },
  ] });

  // An action says where its change shows, for the client to send the connection's UI there.
  using session = await gatekeeper.openSession() as RpcStub<TestSession>;
  await session.writeValue(7, { location: "part" });
  // No chat made it, so it applies at once, and is listed whether or not it has yet.
  const { entries: [write] } = await ws.listActions({ filter: "action" });
  expect(write.description).toMatchObject({ location: { anchor: "part", label: "Item part" } });
});

it("renders gatekeeper approval cards on demand via renderActionCard and refuses restricted or decided actions", async () => {
  const [owner] = nextUsernames("cardrpc");
  using publicApi = connect(harness.url);
  using api = await signUp(publicApi, owner);
  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  const account = await waitFor("the test account", async () =>
    (await listConnectedAccounts(api)).find(a => a.vendorId === TEST_VENDOR_ID) ?? null);
  using ws = await api.newWorkspace();
  using gatekeeper = await ws.newGatekeeper(account.id, "https://gadgets-test.example/things/carded");
  if (!gatekeeper) throw new Error("Failed to create the test connection");

  // Stage writes on a Fork chat so they stay pending for on-demand rendering.
  const fork = await ws.newChat("Fork", null, "fork");
  using branched = await gatekeeper.connectToGadget(fork) as RpcStub<TestSession>;
  await branched.writeValue(11);
  await branched.writeValue(22);

  const { entries } = await ws.listActions({ filter: "pending" });
  expect(entries).toHaveLength(2);
  const first = entries.find(e => e.type === "action" && e.description.title.includes("11"))!;
  const second = entries.find(e => e.type === "action" && e.description.title.includes("22"))!;

  // Card markup is never stored on ActionDescription in SQL.
  expect("cardHtml" in first.description).toBe(false);
  expect(await ws.renderActionCard(first.id)).toBe(`<div class="c"><p>Set the test value to 11: 11</p></div>`);

  // Once rejected, renderActionCard returns null.
  await ws.rejectAction(first.id);
  expect(await ws.renderActionCard(first.id)).toBeNull();

  // Once the workspace observes restricted data, renderActionCard refuses server-side even for
  // actions that are still pending.
  expect(await ws.renderActionCard(second.id)).toBe(`<div class="c"><p>Set the test value to 22: 22</p></div>`);
  using reader = await gatekeeper.openSession() as RpcStub<TestSession>;
  await reader.readValue(true);
  expect(await ws.renderActionCard(second.id)).toBeNull();
});

it("puts a connection's UI on the branch of a forked chat it is opened for", async () => {
  const [owner] = nextUsernames("uibranch");
  using publicApi = connect(harness.url);
  using api = await signUp(publicApi, owner);
  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  const account = await waitFor("the test account", async () =>
    (await listConnectedAccounts(api)).find(a => a.vendorId === TEST_VENDOR_ID) ?? null);
  using ws = await api.newWorkspace();
  using gatekeeper = await ws.newGatekeeper(account.id, "https://gadgets-test.example/things/branched");
  if (!gatekeeper) throw new Error("Failed to create the test connection");
  const pending = async () => (await ws.listActions({ filter: "pending" })).entries;

  // A chat with nothing to accept is not forked: what its UI submits applies at once.
  const review = await ws.newChat("Review", null, "review");
  using direct = await gatekeeper.connectToGadget(review) as RpcStub<TestSession>;
  await direct.writeValue(1);
  await waitFor("the write to apply", async () => (await pending()).length === 0 || null);

  // A chat in Fork is: the write waits on its branch, with the chat's other changes.
  const fork = await ws.newChat("Fork", null, "fork");
  using branched = await gatekeeper.connectToGadget(fork) as RpcStub<TestSession>;
  await branched.writeValue(2);
  expect(await pending()).toMatchObject([{ type: "action", chatId: fork }]);
  expect((await ws.getChatMetadata(fork))?.pendingActions).toBe(1);
});
