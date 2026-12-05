import { afterAll, beforeAll, expect, it } from "vitest";
import type {
  ChatReadState,
  AuthenticatedApi,
  UnreadStateSubscriber,
  UserUnreadState,
} from "@gadgets/workshop-shared/api";
import { type Harness, startHarness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { mockChatCompletion } from "../src/mock-model.js";
import {
  RpcTarget,
  connect,
  logIn,
  nextUsernames,
  signUp,
  stubFor,
  waitFor,
} from "../src/rpc-client.js";

class UnreadRecorder extends RpcTarget implements UnreadStateSubscriber {
  state: UserUnreadState | undefined;
  async updated(state: UserUnreadState): Promise<void> {
    this.state = state;
  }
  async summaryUpdated(summary: Parameters<UnreadStateSubscriber["summaryUpdated"]>[0]): Promise<void> {
    if (!this.state) return;
    const workspaces = this.state.workspaces.filter(item => item.workspaceId !== summary.workspace.workspaceId);
    if (summary.workspace.unreadMessageCount > 0) workspaces.push(summary.workspace);
    this.state = {...this.state, unreadChatCount: summary.unreadChatCount,
      unreadMessageCount: summary.unreadMessageCount, workspaces};
  }
  async chatUpdated(workspaceId: string, chatId: number, chat: ChatReadState | null,
      counts: Parameters<UnreadStateSubscriber["summaryUpdated"]>[0]): Promise<void> {
    if (!this.state) return;
    const chats = this.state.chats.filter(item => item.workspaceId !== workspaceId || item.chatId !== chatId);
    if (chat) chats.push(chat);
    await this.summaryUpdated(counts);
    this.state = {...this.state, chats};
  }
}

const observedChat = async (api: Pick<AuthenticatedApi, "getUnreadThreads">, workspaceId: string, chatId: number) =>
  (await api.getUnreadThreads()).find(chat => chat.workspaceId === workspaceId && chat.chatId === chatId) ?? null;
let harness: Harness | undefined;
const network = new NetworkInterceptor({ handlers: [mockChatCompletion("Test chat")] });
beforeAll(async () => {
  network.install();
  harness = await startHarness({ gatekeepers: [] });
});
afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

it("synchronizes real timeline cursors across WebSocket sessions without leaking use-only chats", async () => {
  if (!harness) throw new Error("Workshop harness did not start");
  const [ownerName, builderName, viewerName] = nextUsernames(
    "unreadowner",
    "unreadbuilder",
    "unreadviewer",
  );
  using publicApi = connect(harness.url);
  using secondPublic = connect(harness.url);
  using builderPublic = connect(harness.url);
  using viewerPublic = connect(harness.url);
  using owner = await signUp(publicApi, ownerName);
  using secondDevice = await logIn(secondPublic, ownerName);
  using builder = await signUp(builderPublic, builderName);
  using viewer = await signUp(viewerPublic, viewerName);
  using workspace = await owner.newWorkspace();
  const { id: workspaceId } = await workspace.getMetadata();
  using secondWorkspace = await secondDevice.openWorkspace(workspaceId);
  const first = new UnreadRecorder(),
    second = new UnreadRecorder(), summary = new UnreadRecorder();
  using firstStub = stubFor(first);
  using secondStub = stubFor(second);
  using summaryStub = stubFor(summary);
  using _first = await owner.subscribeToUnreadState("unread", firstStub);
  using _second = await secondDevice.subscribeToUnreadState({workspaceId}, secondStub);
  using _summary = await owner.subscribeToUnreadState("summary", summaryStub);
  await waitFor("scoped initial unread snapshots", async () =>
    first.state && second.state && summary.state ? true : null,
  );

  const chatId = await workspace.newChat("First persisted item", null, "auto");
  const ownFirst = await waitFor("a caught-up sender consuming their own message", async () =>
    (await owner.getWorkspaceUnreadState(workspaceId)).find(chat => chat.chatId === chatId) ?? null);
  expect(ownFirst.unreadMessageCount).toBe(0);
  expect(ownFirst.readThroughSequence).toBeGreaterThanOrEqual(0);
  expect(await owner.getUnreadThreads()).toEqual([]);
  await secondWorkspace.markChatUnread(chatId, ownFirst.readThroughSequence);
  const initial = await waitFor("the newly persisted thread", async () => {
    const chat = await observedChat(owner, workspaceId, chatId);
    return chat && chat.latestSequence >= 0 ? chat : null;
  });
  expect(initial.readThroughSequence).toBe(-1);
  expect(initial.unreadMessageCount).toBe(1);
  expect(initial.latestMessagePreview).toBe("First persisted item");
  expect(initial.latestActivityAt).toBeInstanceOf(Date);
  expect(await owner.getUnreadThreads()).toEqual([initial]);
  expect(await owner.getWorkspaceUnreadState(workspaceId)).toEqual([
    {workspaceId, chatId, unreadMessageCount: 1, readThroughSequence: -1, notificationsEnabled: true, participated: true},
  ]);
  expect(await owner.getUnreadSummary()).toEqual({unreadChatCount: 1, unreadMessageCount: 1,
    workspaces: [{workspaceId, unreadChatCount: 1, unreadMessageCount: 1}]});
  await waitFor("live badge rollups without thread rows", async () =>
    summary.state?.unreadMessageCount === 1 ? true : null);
  expect(summary.state?.chats).toEqual([]);
  expect(summary.state?.workspaces).toEqual([{workspaceId, unreadChatCount: 1, unreadMessageCount: 1}]);
  await secondWorkspace.markChatRead(chatId, initial.latestSequence);
  await waitFor("cross-device read delivery", async () =>
    first.state?.unreadChatCount === 0 &&
    second.state?.unreadChatCount === 0 &&
    first.state?.chats.length === 0 && second.state?.chats.length === 1
      ? true
      : null,
  );

  await workspace.sendChatMessage(chatId, "Second persisted item", null);
  const ownNext = await waitFor("the next own message advancing the read horizon", async () => {
    const chat = (await owner.getWorkspaceUnreadState(workspaceId)).find(chat => chat.chatId === chatId);
    return chat && chat.readThroughSequence > initial.latestSequence ? chat : null;
  });
  expect(ownNext.unreadMessageCount).toBe(0);
  await secondWorkspace.markChatUnread(chatId);
  const next = await waitFor("new activity beyond the read pointer", async () => {
    const chat = await observedChat(owner, workspaceId, chatId);
    return chat && chat.latestSequence > initial.latestSequence ? chat : null;
  });
  expect(next.latestMessagePreview).toBe("Second persisted item");
  expect(next.unreadMessageCount).toBe(1);
  await workspace.markChatRead(chatId, initial.latestSequence);
  expect(await owner.getUnreadSummary()).toMatchObject({ unreadChatCount: 1, unreadMessageCount: 1 });
  await workspace.markChatRead(chatId, next.latestSequence);
  expect(await secondWorkspace.markChatUnread(chatId, initial.latestSequence)).toBe(true);
  await workspace.markChatRead(chatId, next.latestSequence); // A later-processed read clears the manual unread.
  await waitFor("the later read clearing both devices", async () =>
    first.state?.unreadMessageCount === 0 && second.state?.unreadMessageCount === 0 ? true : null,
  );
  expect(await secondWorkspace.markChatUnread(chatId, initial.latestSequence)).toBe(true);
  expect(await secondWorkspace.markChatUnread(chatId, initial.latestSequence)).toBe(false);
  await waitFor("the manual unread boundary on both devices", async () =>
    first.state?.chats[0]?.readThroughSequence === initial.latestSequence - 1 &&
    second.state?.chats[0]?.readThroughSequence === initial.latestSequence - 1 ? true : null,
  );
  expect(first.state?.chats[0]?.readThroughSequence).toBe(initial.latestSequence - 1);
  expect(first.state?.unreadMessageCount).toBe(2);

  using sharedGadget = workspace.createGadget("Shared gadget");
  const gadgetId = await sharedGadget.getId();
  await workspace.addCollaborator(builderName, "workspace");
  await workspace.addCollaborator(viewerName, {gadgetId});
  using _builderWorkspace = await builder.openWorkspace(workspaceId);
  using _viewerWorkspace = await viewer.openWorkspace(workspaceId);
  expect(await builder.getWorkspaceUnreadState(workspaceId)).toEqual([]);
  await expect(_viewerWorkspace.markChatRead(chatId)).rejects.toThrow();
  await expect(_viewerWorkspace.markChatUnread(chatId)).rejects.toThrow();
  expect(await viewer.getUnreadThreads()).toEqual([]);
  expect(await viewer.getWorkspaceUnreadState(workspaceId)).toEqual([]);
  expect((await viewer.getUnreadSummary()).workspaces).toEqual([]);
  // Workspace admission does not enroll untouched chats. First view catches up their history.
  expect((await builder.getUnreadSummary()).unreadChatCount).toBe(0);
  expect((await owner.getUnreadSummary()).unreadChatCount).toBe(1);
  using _builderView = await _builderWorkspace.viewChat(chatId);
  const builderInitial = await waitFor("first-view catch-up for the build collaborator", async () =>
    (await builder.getWorkspaceUnreadState(workspaceId))[0] ?? null);
  expect(builderInitial).toMatchObject({readThroughSequence: -1, unreadMessageCount: 2, notificationsEnabled: false});
  await _builderWorkspace.markChatRead(chatId);

  const builderUpdates = new UnreadRecorder(), viewerUpdates = new UnreadRecorder();
  using builderStub = stubFor(builderUpdates);
  using viewerStub = stubFor(viewerUpdates);
  using _builderUpdates = await builder.subscribeToUnreadState("unread", builderStub);
  using _viewerUpdates = await viewer.subscribeToUnreadState("unread", viewerStub);
  await waitFor("collaborators' initial snapshots", async () =>
    builderUpdates.state?.unreadMessageCount === 0 && viewerUpdates.state?.chats.length === 0
      ? true : null,
  );

  // Opening is not participation. A reader can still explicitly follow a chat before posting.
  expect((await builder.getWorkspaceUnreadState(workspaceId))[0].notificationsEnabled).toBe(false);
  await _builderWorkspace.setChatNotificationsEnabled(chatId, true);
  // No polling/reopening the workspace: ordinary message fanout must drive every user's badges.
  await workspace.sendChatMessage(chatId, "Third persisted item\nNot part of the preview", null);
  await waitFor("the same message reaching both users' live subscriptions", async () =>
    first.state?.unreadMessageCount === 3 && second.state?.unreadMessageCount === 3 &&
    builderUpdates.state?.unreadMessageCount === 1 ? true : null,
  );
  const third = (await observedChat(owner, workspaceId, chatId))!;
  expect(third.latestMessagePreview).toBe("Third persisted item");
  expect(builderUpdates.state!.chats[0]).toMatchObject({
    readThroughSequence: next.latestSequence, unreadMessageCount: 1,
  });
  expect(viewerUpdates.state!.chats).toEqual([]);

  await secondWorkspace.markChatRead(chatId, next.latestSequence);
  await waitFor("an observed partial read leaving the later message unread", async () =>
    first.state?.unreadMessageCount === 1 && second.state?.unreadMessageCount === 1 ? true : null,
  );
  await owner.markWorkspaceRead(workspaceId);
  await waitFor("the owner's read clearing both devices but not the collaborator", async () =>
    first.state?.unreadMessageCount === 0 && second.state?.unreadMessageCount === 0 ? true : null,
  );
  expect(builderUpdates.state!.unreadMessageCount).toBe(1);

  await workspace.setChatTitle(chatId, "Renamed thread");
  await waitFor("the renamed unread thread", async () =>
    (await builder.getUnreadThreads()).find(chat => chat.chatId === chatId)?.chatTitle === "Renamed thread" ? true : null,
  );
  await builder.markAllRead();
  await waitFor("local mark-all-read reaching the collaborator's subscription", async () =>
    builderUpdates.state?.unreadMessageCount === 0 && builderUpdates.state.chats.length === 0 ? true : null,
  );
  await workspace.deleteChat(chatId);
  await waitFor("thread removal on every device", async () =>
    first.state?.chats.length === 0 &&
    second.state?.chats.length === 0 &&
    (await builder.getWorkspaceUnreadState(workspaceId)).length === 0
      ? true
      : null,
  );
  const other = await workspace.newChat("Another thread", null, "auto");
  expect((await builder.getWorkspaceUnreadState(workspaceId)).some(chat => chat.chatId === other)).toBe(false);
  using _otherView = await _builderWorkspace.viewChat(other);
  await waitFor("another enrolled thread", async () =>
    (await owner.getWorkspaceUnreadState(workspaceId)).some(chat => chat.chatId === other) &&
    (await builder.getWorkspaceUnreadState(workspaceId)).some(chat => chat.chatId === other) ? true : null);
  // Deletion returns after owner cleanup; collaborator cleanup is durable background work.
  // A session holding an open workspace is intentionally disconnected by its restart. Observe
  // eventual cleanup from a separate session, like a hidden native badge listener.
  using backgroundPublic = connect(harness.url);
  using backgroundBuilder = await logIn(backgroundPublic, builderName);
  await workspace.deleteSelf();
  await waitFor("workspace removal", async () =>
    first.state?.chats.length === 0 && second.state?.chats.length === 0 &&
    (await backgroundBuilder.getUnreadSummary()).unreadMessageCount === 0 &&
    (await backgroundBuilder.getWorkspaceUnreadState(workspaceId)).length === 0 ? true : null,
  );
});
