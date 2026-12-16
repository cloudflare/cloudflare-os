import { afterAll, beforeAll, expect, it } from "vitest";
import { startHarness, type Harness } from "../src/harness.js";
import { SCRIPTED_MODEL_ID, scriptedModelRouter } from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { connect, nextUsernames, signUp, waitFor, waitForIdleChat } from "../src/rpc-client.js";

let harness: Harness;
const models = scriptedModelRouter();
const network = new NetworkInterceptor({ handlers: [models.handler] });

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

it("draws a custom workspace icon once on chat 0, preserves it across colour/preset switches, and shares it live", async () => {
  const model = models.script([{ text: "Hello." }, { text: "Again." }]);
  using publicApi = connect(harness.url);
  const [ownerName, collabName] = nextUsernames("dyniconowner", "dyniconcollab");
  using ownerApi = await signUp(publicApi, ownerName!);
  using collabApi = await signUp(publicApi, collabName!);
  await ownerApi.addModel(model.userModel.profile, model.userModel.config);
  using ws = await ownerApi.newWorkspace();
  const { id } = await ws.getMetadata();

  // Share the workspace with a collaborator before chat 0 finishes so live fanout is verified.
  const wsShare = await ws.createShareLink("workspace");
  using collabWs = await collabApi.openWorkspace(id, wsShare.key);
  await collabWs.getMetadata();

  const chatId = await ws.newChat("A tracker for my sourdough starter", SCRIPTED_MODEL_ID, "auto", {
    drawCustomIcon: true,
  });
  await waitForIdleChat(ws, chatId);

  const ownerListed = await waitFor("the custom icon on the owner's workspace listing", async () => {
    const found = (await ownerApi.listWorkspaces()).find(w => w.id === id);
    return found?.look?.shape === "custom" && found.look.custom ? found : null;
  });
  expect(ownerListed.look?.custom?.layers).toHaveLength(2);
  expect(ownerListed.look?.custom?.marks).toBeTruthy();

  const collabListed = await waitFor("the custom icon on the collaborator's listing", async () => {
    const found = (await collabApi.listWorkspaces()).find(w => w.id === id);
    return found?.look?.shape === "custom" && found.look.custom ? found : null;
  });
  expect(collabListed.look).toEqual(ownerListed.look);

  // Changing colour preserves shape="custom" and the generated artwork; toggling to a preset keeps
  // `custom` stored so the user can switch back to it.
  await ws.setLook({ color: "orange" });
  expect((await ownerApi.listWorkspaces()).find(w => w.id === id)?.look).toEqual({
    shape: "custom",
    color: "orange",
    custom: ownerListed.look?.custom,
  });
  await ws.setLook({ shape: "rocket" });
  expect((await ownerApi.listWorkspaces()).find(w => w.id === id)?.look).toEqual({
    shape: "rocket",
    color: "orange",
    custom: ownerListed.look?.custom,
  });
  await ws.setLook({ shape: "custom" });
  expect((await ownerApi.listWorkspaces()).find(w => w.id === id)?.look).toEqual({
    shape: "custom",
    color: "orange",
    custom: ownerListed.look?.custom,
  });

  // Later chat 0 turns do not trigger (or pay for) another icon request.
  await ws.sendChatMessage(chatId, "And another thing", SCRIPTED_MODEL_ID);
  await waitFor("the second reply", async () => model.remainingSteps() === 0 || null);
  await waitForIdleChat(ws, chatId);
  const iconRequests = model.auxiliaryRequests.filter(request => request.kind === "workspace-icon");
  expect(iconRequests).toHaveLength(1);
  expect(JSON.stringify(iconRequests[0]?.body)).toContain("A tracker for my sourdough starter");

  // Also share a gadget so revoking the workspace link downgrades the collaborator to "use",
  // and verify the downgrade strips prompt-derived custom artwork while keeping the colour.
  using sharedGadget = await ws.createGadget("Starter Log", undefined, "STARTER_LOG");
  const gadgetId = await sharedGadget.getId();
  const gadgetShare = await ws.createShareLink({ gadgetId });
  using _collabGadgetAccess = await collabApi.openWorkspace(id, gadgetShare.key);
  await ws.revokeShareLink(wsShare.linkId, []);
  const downgraded = await waitFor("custom artwork stripped on downgrade to use", async () => {
    const found = (await collabApi.listWorkspaces()).find(w => w.id === id);
    return found && found.role === "use" && found.look?.custom === undefined && found.look?.shape !== "custom"
      ? found : null;
  });
  expect(downgraded.look).toEqual({ color: "orange" });

  // Deleting chat 0 strips prompt-derived custom artwork from the workspace look while keeping
  // the user-chosen colour.
  await ws.deleteChat(chatId);
  const afterDelete = await waitFor("custom artwork cleared after deleteChat(0)", async () => {
    const found = (await ownerApi.listWorkspaces()).find(w => w.id === id);
    return found && found.look?.custom === undefined && found.look?.shape !== "custom" ? found : null;
  });
  expect(afterDelete.look).toEqual({ color: "orange" });
});

it("does not draw a custom icon unless requested by chat 0 or when chat 0 is human-only", async () => {
  const model = models.script([{ text: "Classic reply." }, { text: "Noted." }]);
  using publicApi = connect(harness.url);
  const [ownerName] = nextUsernames("dyniconoptin");
  using ownerApi = await signUp(publicApi, ownerName!);
  await ownerApi.addModel(model.userModel.profile, model.userModel.config);

  // Omitting `drawCustomIcon` (classic UI) incurs no background icon draw.
  using classicWs = await ownerApi.newWorkspace();
  const classicChat = await classicWs.newChat("Classic workspace prompt", SCRIPTED_MODEL_ID, "auto");
  await waitForIdleChat(classicWs, classicChat);

  // Opening chat 0 without a model does not draw retroactively on a later model turn.
  using humanWs = await ownerApi.newWorkspace();
  const humanChat = await humanWs.newChat("Human note only", null, "auto", { drawCustomIcon: true });
  await humanWs.sendChatMessage(humanChat, "Now answer with the model", SCRIPTED_MODEL_ID);
  await waitFor("human-chat follow-up reply", async () => model.remainingSteps() === 0 || null);
  await waitForIdleChat(humanWs, humanChat);

  expect(model.auxiliaryRequests.filter(request => request.kind === "workspace-icon")).toHaveLength(0);
});
