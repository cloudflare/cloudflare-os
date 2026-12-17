import { afterAll, beforeAll, expect, it } from "vitest";
import { startHarness, type Harness } from "../src/harness.js";
import { SCRIPTED_MODEL_ID, scriptedModelRouter } from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  connect, nextUsernames, signUp, stubFor, waitFor, waitForIdleChat, WorkpieceRecorder,
} from "../src/rpc-client.js";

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

it("draws a custom stroke icon for scratch gadgets on opted-in turns without leaking bindingName, and preserves custom across setLook", async () => {
  const model = models.script([
    {
      toolCalls: [{
        id: "call-create-gadget",
        name: "createGadget",
        arguments: { title: "Sprint Board", bindingName: "SECRET_INTERNAL_BINDING", icon: "kanban" },
      }],
    },
    { text: "Created your sprint board." },
  ]);
  using publicApi = connect(harness.url);
  const [ownerName] = nextUsernames("gadgeticonowner");
  using ownerApi = await signUp(publicApi, ownerName!);
  await ownerApi.addModel(model.userModel.profile, model.userModel.config);
  using ws = await ownerApi.newWorkspace();

  const workpieces = new WorkpieceRecorder();
  using workpiecesStub = stubFor(workpieces);
  using _workpiecesLease = await ws.subscribeToWorkpieces(workpiecesStub);

  const chatId = await ws.newChat("Build a sprint board", SCRIPTED_MODEL_ID, "auto", {
    drawCustomIcon: true,
  });
  await waitForIdleChat(ws, chatId);

  const liveGadget = await waitFor("custom icon on live workpiece summary", async () => {
    const found = [...workpieces.summaries.values()].find(
        g => g.type === "gadget" && g.title === "Sprint Board");
    return found?.type === "gadget" && found.look?.icon === "custom" && found.look.custom?.paths.length
      ? found : null;
  });
  expect(liveGadget.look?.custom?.paths).toHaveLength(4);

  // Prompt uses only public title and preset category, never private bindingName.
  const gadgetIconReqs = model.auxiliaryRequests.filter(r => r.kind === "gadget-icon");
  expect(gadgetIconReqs).toHaveLength(1);
  const promptJson = JSON.stringify(gadgetIconReqs[0]?.body);
  expect(promptJson).toContain("Sprint Board");
  expect(promptJson).toContain("Category: kanban");
  expect(promptJson).not.toContain("SECRET_INTERNAL_BINDING");

  // Fans out to the account outputs listing once accepted (auto mode promoted the gadget).
  const listed = await waitFor("custom icon on outputs listing", async () => {
    const { outputs } = await ownerApi.listOutputs();
    const match = outputs.find(o => o.workpieceId === liveGadget.id);
    return match?.look?.icon === "custom" && match.look.custom?.paths.length ? match : null;
  });
  expect(listed.look).toEqual(liveGadget.look);

  // Partial setLook patches preserve `custom` across colour and preset switches.
  using gadget = await ws.getGadget(liveGadget.id);
  await gadget.setLook({ color: "teal" });
  const afterColor = await waitFor("colour update", async () => {
    const g = workpieces.summaries.get(liveGadget.id);
    return g?.type === "gadget" && g.look?.color === "teal" ? g : null;
  });
  expect(afterColor.look).toEqual({ icon: "custom", color: "teal", custom: liveGadget.look?.custom });

  await gadget.setLook({ icon: "flask" });
  const afterPreset = await waitFor("preset update", async () => {
    const g = workpieces.summaries.get(liveGadget.id);
    return g?.type === "gadget" && g.look?.icon === "flask" ? g : null;
  });
  expect(afterPreset.look).toEqual({ icon: "flask", color: "teal", custom: liveGadget.look?.custom });

  await gadget.setLook({ icon: "custom" });
  const backToCustom = await waitFor("custom restored", async () => {
    const g = workpieces.summaries.get(liveGadget.id);
    return g?.type === "gadget" && g.look?.icon === "custom" ? g : null;
  });
  expect(backToCustom.look).toEqual({ icon: "custom", color: "teal", custom: liveGadget.look?.custom });
});

it("skips gadget icon generation on non-opted-in turns and for blueprint-instantiated gadgets", async () => {
  using publicApi = connect(harness.url);
  const [ownerName] = nextUsernames("gadgeticonskip");
  using ownerApi = await signUp(publicApi, ownerName!);
  const formats = await ownerApi.listOutputFormats();
  expect(formats.length).toBeGreaterThan(0);
  const blueprintId = formats[0]!.blueprintId;

  const model = models.script([
    {
      toolCalls: [{
        id: "call-classic-gadget",
        name: "createGadget",
        arguments: { title: "Classic Tool", bindingName: "CLASSIC_TOOL", icon: "code" },
      }],
    },
    { text: "Classic done." },
    {
      toolCalls: [{
        id: "call-blueprint-gadget",
        name: "createGadget",
        arguments: { title: "Q4 Plan", bindingName: "Q4_PLAN", blueprintId },
      }],
    },
    { text: "Blueprint done." },
  ]);
  await ownerApi.addModel(model.userModel.profile, model.userModel.config);
  using ws = await ownerApi.newWorkspace();

  const workpieces = new WorkpieceRecorder();
  using workpiecesStub = stubFor(workpieces);
  using _workpiecesLease = await ws.subscribeToWorkpieces(workpiecesStub);

  // Classic client omits drawCustomIcon: no gadget-icon request, and selecting "custom" throws.
  const chatId = await ws.newChat("Build a classic tool", SCRIPTED_MODEL_ID, "auto");
  await waitForIdleChat(ws, chatId);
  const classic = await waitFor("classic gadget", async () => {
    const found = [...workpieces.summaries.values()].find(
        g => g.type === "gadget" && g.title === "Classic Tool");
    return found?.type === "gadget" ? found : null;
  });
  expect(classic.look?.custom).toBeUndefined();
  using classicGadget = await ws.getGadget(classic.id);
  await expect(classicGadget.setLook({ icon: "custom" })).rejects.toThrow("Gadget has no custom icon.");

  // Opted-in sendChatMessage instantiating a blueprint skips gadget-icon generation.
  await ws.sendChatMessage(chatId, "Make a doc from blueprint", SCRIPTED_MODEL_ID, {
    drawCustomIcon: true,
  });
  await waitForIdleChat(ws, chatId);
  await waitFor("blueprint gadget", async () =>
    [...workpieces.summaries.values()].find(g => g.type === "gadget" && g.title === "Q4 Plan") ?? null);
  expect(model.auxiliaryRequests.filter(r => r.kind === "gadget-icon")).toHaveLength(0);
});

it("keeps a user-pinned preset active when the background gadget icon lands later, while storing custom for the picker", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const model = models.script(
    [
      {
        toolCalls: [{
          id: "call-pinned-gadget",
          name: "createGadget",
          arguments: { title: "Expense Splitter", bindingName: "EXPENSE_SPLITTER", icon: "wallet" },
        }],
      },
      { text: "Built it." },
    ],
    {
      onAuxiliary: async (kind) => {
        if (kind === "gadget-icon") {
          started.resolve();
          await release.promise;
        }
        return undefined;
      },
    },
  );

  using publicApi = connect(harness.url);
  const [ownerName] = nextUsernames("gadgeticonpin");
  using ownerApi = await signUp(publicApi, ownerName!);
  await ownerApi.addModel(model.userModel.profile, model.userModel.config);
  using ws = await ownerApi.newWorkspace();

  const workpieces = new WorkpieceRecorder();
  using workpiecesStub = stubFor(workpieces);
  using _workpiecesLease = await ws.subscribeToWorkpieces(workpiecesStub);

  const chatId = await ws.newChat("Split dinner bills", SCRIPTED_MODEL_ID, "review", {
    drawCustomIcon: true,
  });
  await started.promise;

  // Public Overseer.createGadget during an opted-in turn does not schedule an agent icon draw
  // and must never get stuck reporting generating: true.
  using manualGadget = await ws.createGadget("Manual Tool", chatId, "MANUAL_TOOL");
  const manualId = await manualGadget.getId();
  const manualSummary = await waitFor("manual gadget summary", async () => {
    const g = workpieces.summaries.get(manualId);
    return g?.type === "gadget" ? g : null;
  });
  expect(manualSummary.look?.generating).toBeUndefined();

  // While the custom gadget icon is drawing, the live workpiece summary carries generating: true
  // (never flashing a preset icon before loading), and pinning a preset clears it immediately.
  const pending = await waitFor("pending gadget with generating flag", async () => {
    const found = [...workpieces.summaries.values()].find(
        g => g.type === "gadget" && g.title === "Expense Splitter");
    return found?.type === "gadget" && found.look?.generating === true ? found : null;
  });
  using gadget = await ws.getGadget(pending.id);
  await gadget.setLook({ icon: "flask", color: "purple" });
  await waitFor("generating cleared once user pins a preset", async () => {
    const g = workpieces.summaries.get(pending.id);
    return g?.type === "gadget" && g.look?.icon === "flask" && !g.look.generating ? g : null;
  });

  release.resolve();
  await waitForIdleChat(ws, chatId);

  const afterDraw = await waitFor("custom stored while pinned preset stays active", async () => {
    const g = workpieces.summaries.get(pending.id);
    return g?.type === "gadget" && g.look?.custom?.paths.length ? g : null;
  });
  expect(afterDraw.look?.icon).toBe("flask");
  expect(afterDraw.look?.color).toBe("purple");

  // User can switch to the generated custom icon afterwards.
  await gadget.setLook({ icon: "custom" });
  const switched = await waitFor("switched to custom", async () => {
    const g = workpieces.summaries.get(pending.id);
    return g?.type === "gadget" && g.look?.icon === "custom" ? g : null;
  });
  expect(switched.look?.color).toBe("purple");
  expect(switched.look?.custom).toEqual(afterDraw.look?.custom);

  // Renaming a provisional gadget before Keep clears artwork drawn for the old draft title while
  // keeping the user-chosen colour.
  await gadget.setTitle("Dinner Tab");
  const renamed = await waitFor("draft-title custom artwork cleared on provisional rename", async () => {
    const g = workpieces.summaries.get(pending.id);
    return g?.type === "gadget" && g.title === "Dinner Tab" && g.look?.custom === undefined
      ? g : null;
  });
  expect(renamed.look?.icon).not.toBe("custom");
  expect(renamed.look?.color).toBe("purple");
});
