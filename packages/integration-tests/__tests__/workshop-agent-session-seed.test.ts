import type { RpcCompatible, RpcStub } from "capnweb";
import type { GadgetClient } from "@gadgets/workshop-shared/api";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openAgentSession } from "../src/agent-session.js";
import { startTestGatekeeperHarness, type Harness } from "../src/harness.js";
import {
  scriptedChatCompletions, SCRIPTED_MODEL_CONFIG, SCRIPTED_MODEL_ID,
  SCRIPTED_MODEL_PROFILE,
} from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";

interface SeededGadgetApi {
  ping(name: string): Promise<{ ok: true; greeting: string; marker: string; calls: number }>;
}

function connectTyped<Session extends RpcCompatible<Session>>(
    client: RpcStub<GadgetClient>, chatId: number): Promise<RpcStub<Session>>;
function connectTyped(client: RpcStub<GadgetClient>, chatId: number) {
  return client.connectToGadget(chatId);
}

let harness: Harness;
const model = scriptedChatCompletions([
  {
    toolCall: {
      id: "read-seeded",
      name: "readFile",
      arguments: { workpiece: "VAULT_SEED", filename: "helper.js" },
    },
  },
  {
    toolCall: {
      id: "write-extra",
      name: "writeFile",
      arguments: {
        workpiece: "VAULT_SEED",
        filename: "extra.js",
        content: "export const EXTRA = 42;\n",
      },
    },
  },
  { text: "Inspected helper.js and added extra.js." },
]);
const network = new NetworkInterceptor({ handlers: [model.handler] });

beforeAll(async () => {
  network.install();
  harness = await startTestGatekeeperHarness({ enableGadgetExecution: true });
});

afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

it("seeds a runnable mainline gadget without leaving an extra chat and exposes workspace chat histories", async () => {
  await using session = await openAgentSession(harness.url, {
    modelId: SCRIPTED_MODEL_ID,
    mode: "review",
    userModel: { profile: SCRIPTED_MODEL_PROFILE, config: SCRIPTED_MODEL_CONFIG },
  });

  const gadgetId = await session.seedGadget("Vault Seed", {
    "helper.js": "export const MARKER = 'seeded-helper-ok';\n",
    "server.js": [
      'import { DurableObject } from "cloudflare:workers";',
      'import { MARKER } from "./helper.js";',
      "export class Gadget extends DurableObject {",
      "  ping(name) {",
      '    const calls = (this.ctx.storage.kv.get("calls") ?? 0) + 1;',
      '    this.ctx.storage.kv.put("calls", calls);',
      "    return { ok: true, greeting: `hello ${name}`, marker: MARKER, calls };",
      "  }",
      "}",
    ].join("\n"),
  }, "VAULT_SEED");

  expect(gadgetId).toBeGreaterThanOrEqual(0);
  // Seeding deletes its temporary commit chat so the workspace has no phantom chats before turn 1.
  expect(await session.listChats()).toEqual([]);
  // Before any chat turn, readGadgetFiles returns the committed mainline seeded files.
  const seededFiles = await session.readGadgetFiles(gadgetId);
  expect(seededFiles["helper.js"]).toBe("export const MARKER = 'seeded-helper-ok';\n");
  expect(seededFiles["server.js"]).toContain("export class Gadget extends DurableObject");

  const result = await session.runTurn("Read helper.js and add extra.js in Vault Seed.");
  expect(result.outcome).toEqual({ status: "completed" });
  expect(result.workpieces).toContainEqual(
      expect.objectContaining({ id: gadgetId, type: "gadget", title: "Vault Seed" }));
  // After a provisional edit on the chat branch, readGadgetFiles reflects both committed and new files.
  const branchFiles = await session.readGadgetFiles(gadgetId);
  expect(branchFiles["helper.js"]).toBe("export const MARKER = 'seeded-helper-ok';\n");
  expect(branchFiles["extra.js"]).toBe("export const EXTRA = 42;\n");

  // Connect to the seeded Gadget over real workerd RPC to verify export class Gadget + ctx.storage.kv.
  const opened = await session.openGadget(gadgetId);
  try {
    using api = await connectTyped<SeededGadgetApi>(opened.client, opened.chatId);
    expect(await api.ping("reviewer")).toEqual({
      ok: true,
      greeting: "hello reviewer",
      marker: "seeded-helper-ok",
      calls: 1,
    });
  } finally {
    opened.client[Symbol.dispose]();
  }

  const chats = await session.listChats();
  expect(chats).toHaveLength(1);
  const mainChat = chats[0];
  if (mainChat === undefined) throw new Error("Expected main chat");
  const loadedHistory = await session.getChatHistory(mainChat.id);
  expect(loadedHistory).toEqual(result.history);
  // In review mode, extra.js stays unmerged on the chat branch until acceptChanges() runs.
  expect(loadedHistory.some(msg => msg.type === "merge")).toBe(false);

  await session.acceptChanges();
  const postAcceptHistory = await session.getChatHistory(mainChat.id);
  expect(postAcceptHistory.some(msg =>
    msg.type === "merge" &&
    msg.commits.some(commit => commit.gadgetId === gadgetId && commit.commitId !== ""))).toBe(true);

  const reopened = await session.openGadget(gadgetId);
  try {
    using api = await connectTyped<SeededGadgetApi>(reopened.client, reopened.chatId);
    expect(await api.ping("after-accept")).toEqual({
      ok: true,
      greeting: "hello after-accept",
      marker: "seeded-helper-ok",
      calls: 2,
    });
  } finally {
    reopened.client[Symbol.dispose]();
  }
  expect(model.remainingSteps()).toBe(0);
});
