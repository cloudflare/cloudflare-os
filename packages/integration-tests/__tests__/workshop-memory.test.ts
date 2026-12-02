// Memory end to end, on the real backend and the real Context gatekeeper: a fact the agent saves in
// one workspace, once its owner approves, loads into a chat of another, and stays out of a
// workspace anyone else can open. What the model was given is read from the requests the scripted
// model receives.

import { fileURLToPath, URL } from "node:url";
import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Overseer } from "@gadgets/workshop-shared/api";
import { loadAllChatHistory } from "../src/agent-session.js";
import { startHarness, type Harness } from "../src/harness.js";
import { SCRIPTED_MODEL_ID, scriptedModelRouter, type RoutedScriptedModel } from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  connect, listConnectedAccounts, nextUsernames, signUp, waitFor, waitForIdleChat,
} from "../src/rpc-client.js";

const CONTEXT_DIR = fileURLToPath(new URL("../../gatekeeper-context/", import.meta.url));
const VENDOR_ID = "context";
const FACT = "I use metric units, never miles.";

let harness: Harness;
const models = scriptedModelRouter();
const network = new NetworkInterceptor({ handlers: [models.handler] });

beforeAll(async () => {
  network.install();
  harness = await startHarness({
    gatekeepers: [{
      binding: "CONTEXT",
      dir: CONTEXT_DIR,
      // The task graph builds this tree before any test file boots a Worker.
      patch: config => { delete config.build; },
    }],
    enableGadgetExecution: true,
  });
});

afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

// A user with the Context Library turned on and no quick model, so that no title or capture
// request joins the script.
async function newUser(prefix: string, model?: RoutedScriptedModel) {
  const [username] = nextUsernames(prefix);
  if (username === undefined) throw new Error("Missing test username");
  using stack = new DisposableStack();
  const api = stack.use(await signUp(stack.use(connect(harness.url)), username));
  if (model !== undefined) await api.addModel(model.userModel.profile, model.userModel.config);
  await api.setQuickModel(null);
  await api.provisionAmbientAccount(VENDOR_ID);
  await waitFor("the Context account to be provisioned", async () =>
    (await listConnectedAccounts(api)).find(entry => entry.vendorId === VENDOR_ID) ?? null);
  return Object.assign(stack.move(), { username, api });
}

/** Start a chat and wait until the model has received `requests` requests in all and it is idle. */
async function chat(
    ws: RpcStub<Overseer>, model: RoutedScriptedModel, prompt: string, requests: number) {
  const chatId = await ws.newChat(prompt, SCRIPTED_MODEL_ID);
  await waitFor(`model request ${requests}`, async () => model.requests.length >= requests || null);
  await waitForIdleChat(ws, chatId);
  expect(model.requests).toHaveLength(requests);
  return chatId;
}

const memoryRows = async (ws: RpcStub<Overseer>, chatId: number) =>
  (await loadAllChatHistory(before => ws.getChatHistory(chatId, before)))
      .flatMap(message => message.type === "memory" ? [message] : []);

it("a fact saved in one workspace loads into the owner's chat in another, and nowhere shared",
    async () => {
  const model = models.script([
    { toolCall: { id: "save-units", name: "executeCode", arguments: {
      code: "export default async function(self, env) { " +
        `await env.CONTEXT.remember("units", ${JSON.stringify(FACT)}); }`,
    } } },
    { text: "Saved." },
    { text: "Metric." },
    { text: "Hello." },
    { text: "Hello again." },
  ]);
  using owner = await newUser("memoryowner", model);
  using builder = await newUser("memorybuilder");

  // Workspace one: the agent saves, and the save waits for its owner.
  using first = await owner.api.newWorkspace();
  const saving = await chat(first, model, "Remember that I use metric units.", 2);
  expect(await memoryRows(first, saving)).toMatchObject([{ entries: [] }]);
  const save = await waitFor("the save to wait for approval", async () => {
    const { entries } = await first.listActions({ filter: "pending" });
    return entries.at(0) ?? null;
  });
  if (save.type !== "action") throw new Error("The pending entry is not an action");
  expect(save.description).toMatchObject({ actionKind: { tag: "memory.save" }, ownerPrivate: true });
  // The admin metadata level keeps titles, so a title holds neither the key nor the text.
  expect(save.description.title).not.toContain("units");
  await first.approveAction(save.id);

  // Workspace two: the chat is given the entry before the model's first request, and is marked.
  using second = await owner.api.newWorkspace();
  const recalling = await chat(second, model, "Which units do I use?", 3);
  expect(await memoryRows(second, recalling)).toMatchObject([{
    entries: [{ key: "units", text: FACT }],
  }]);
  expect(JSON.stringify(model.requests[2])).toContain(FACT);
  expect((await second.listChats()).find(entry => entry.id === recalling))
      .toMatchObject({ holdsOwnerPrivateData: true });
  expect(await second.getMetadata()).toMatchObject({ ownerPrivateData: "held" });

  // Nobody is granted "build" there until the owner discloses. The refusal is read off the call
  // and the collaborator list: vitest's `.rejects` calls an RPC promise as a function, and that
  // call fails whatever the grant did.
  const granted = () => second.addCollaborator(builder.username, "workspace")
      .then(() => true, () => false);
  expect(await granted()).toBe(false);
  expect(await second.listCollaborators()).toEqual([]);
  await second.discloseOwnerPrivateData([recalling]);
  expect(await granted()).toBe(true);
  expect(await second.listCollaborators()).toHaveLength(1);
  expect(await second.getMetadata()).toMatchObject({ ownerPrivateData: "disclosed" });

  // Now that someone else can open it, a new chat there is given nothing.
  const shared = await chat(second, model, "Hello.", 4);
  expect(await memoryRows(second, shared)).toEqual([]);
  expect(JSON.stringify(model.requests[3])).not.toContain(FACT);

  // Workspace three was shared before any chat: the same.
  using third = await owner.api.newWorkspace();
  await third.addCollaborator(builder.username, "workspace");
  const never = await chat(third, model, "Hello again.", 5);
  expect(await memoryRows(third, never)).toEqual([]);
  expect(JSON.stringify(model.requests[4])).not.toContain(FACT);
  expect(await third.getMetadata()).not.toHaveProperty("ownerPrivateData", "held");
});
