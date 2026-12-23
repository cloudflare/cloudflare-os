import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import type {
  ConsoleLogEvent, ConsoleLogSubscriber, GadgetClient, Overseer, WorkpieceId,
} from "@gadgets/workshop-shared/api";
import { diffFiles, type CodeContent } from "@gadgets/workshop-shared/code-change";
import { startTestGatekeeperHarness, type Harness } from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  connect, nextUsernames, RpcTarget, signUp, stubFor, waitFor, WorkpieceRecorder,
} from "../src/rpc-client.js";

const network = new NetworkInterceptor();
let harness: Harness;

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

type Log = { chatId: number | null; level: ConsoleLogEvent["level"]; message: unknown[] };

class LogRecorder extends RpcTarget implements ConsoleLogSubscriber {
  readonly logs: Log[] = [];
  async event(chatId: number | null, logs: ConsoleLogEvent[]) {
    this.logs.push(...logs.map(({ level, message }) => ({ chatId, level, message })));
  }
  /** Wait for the log of the call that greeted `name`. */
  logged(name: string) {
    return waitFor(`the log greeting ${name}`, async () =>
      this.logs.find(log => log.message[1] === name) ?? null);
  }
}

const server = (label: string, level: "log" | "warn") =>
  `import { DurableObject } from "cloudflare:workers";
export class Gadget extends DurableObject {
  greet(name) { console.${level}("${label}", name); return name; }
  hang() { return new Promise(() => {}); }
  fail() { throw new Error("${label} failed"); }
}
`;
const MAINLINE = server("mainline", "log");

const files = (gadgetId: WorkpieceId, text?: string): CodeContent =>
  new Map([[gadgetId, new Map(text === undefined ? [] : [["server.js", text]])]]);

type Owner = {
  ws: RpcStub<Overseer>;
  gadget: RpcStub<GadgetClient>;
  gadgetId: WorkpieceId;
  head: string;
};

/** Sign up an owner whose workspace has gadget `APP` with the `MAINLINE` server merged. */
async function withLoggingGadget<T>(fn: (owner: Owner) => Promise<T>): Promise<T> {
  const [username] = nextUsernames("logowner");
  using publicApi = connect(harness.url);
  using api = await signUp(publicApi, username!);
  using ws = await api.newWorkspace();
  const workpieces = new WorkpieceRecorder();
  using workpiecesStub = stubFor(workpieces);
  using _workpieces = await ws.subscribeToWorkpieces(workpiecesStub);
  await workpieces.loaded;
  using gadget = await ws.createGadget("App", undefined, "APP");
  const gadgetId = await gadget.getId();
  const headOf = (after?: string) => waitFor(`a new head for gadget ${gadgetId}`, async () => {
    const summary = workpieces.summaries.get(gadgetId);
    return summary?.type === "gadget" && summary.commitId !== undefined &&
        summary.commitId !== after ? summary.commitId : null;
  });
  const empty = await headOf();
  const seed = await ws.newChat("Seed", null, "auto");
  await ws.submitCodeChange(seed, {
    generation: 0, revision: 0, clientId: "seed", seq: 1, pins: [{ gadgetId, baseCommit: empty }],
    change: diffFiles(files(gadgetId), files(gadgetId, MAINLINE)),
  });
  expect(await ws.mergeChanges(seed)).toEqual({ outcome: "merged" });
  return await fn({ ws, gadget, gadgetId, head: await headOf(empty) });
}

/** Call the gadget's server, as the mainline or `chatId`'s draft. */
async function greet(gadget: RpcStub<GadgetClient>, name: string, chatId?: number) {
  using facet = await gadget.connectToGadget(chatId) as RpcStub<{ greet(name: string): string }>;
  expect(await facet.greet(name)).toBe(name);
}

it.concurrent("gadget console logs reach subscribers, labelled with their draft or mainline",
    async () => {
  await withLoggingGadget(async ({ ws, gadget, gadgetId, head }) => {
    const draft = await ws.newChat("Draft", null, "auto");
    await ws.submitCodeChange(draft, {
      generation: 0, revision: 0, clientId: "draft", seq: 1, pins: [{ gadgetId, baseCommit: head }],
      change: diffFiles(files(gadgetId, MAINLINE), files(gadgetId, server("draft", "warn"))),
    });
    await ws.finalizeChatDraft(draft);
    const recorder = new LogRecorder();
    using recorderStub = stubFor(recorder);
    using _logs = await ws.subscribeToConsoleLogs(recorderStub);

    await greet(gadget, "Ada", draft);
    await greet(gadget, "Grace");
    expect(await recorder.logged("Ada"))
        .toEqual({ chatId: draft, level: "warn", message: ["draft", "Ada"] });
    expect(await recorder.logged("Grace"))
        .toEqual({ chatId: null, level: "log", message: ["mainline", "Grace"] });
  });
});

it.concurrent("disposing a console log subscription stops its logs but not others'", async () => {
  await withLoggingGadget(async ({ ws, gadget }) => {
    const stopped = new LogRecorder();
    const live = new LogRecorder();
    using stoppedStub = stubFor(stopped);
    using liveStub = stubFor(live);
    const subscription = await ws.subscribeToConsoleLogs(stoppedStub);
    using _live = await ws.subscribeToConsoleLogs(liveStub);
    await greet(gadget, "before");
    await Promise.all([stopped.logged("before"), live.logged("before")]);

    subscription[Symbol.dispose]();
    await greet(gadget, "after");
    await live.logged("after");
    // Both subscriptions share one connection, so a log sent to the stopped one is here by now.
    expect(stopped.logs.map(log => log.message[1])).toEqual(["before"]);
  });
});

it.concurrent("a use collaborator's console log subscription receives nothing", async () => {
  await withLoggingGadget(async ({ ws, gadget, gadgetId }) => {
    const [viewer] = nextUsernames("logviewer");
    using viewerPublic = connect(harness.url);
    using viewerApi = await signUp(viewerPublic, viewer!);
    if (!await ws.addCollaborator(viewer!, { gadgetId })) {
      throw new Error(`Failed to share with ${viewer}`);
    }
    using useWs = await viewerApi.openWorkspace((await ws.getMetadata()).id);
    const viewerLogs = new LogRecorder();
    const ownerLogs = new LogRecorder();
    using viewerStub = stubFor(viewerLogs);
    using ownerStub = stubFor(ownerLogs);
    using _viewer = await useWs.subscribeToConsoleLogs(viewerStub);
    using _owner = await ws.subscribeToConsoleLogs(ownerStub);

    await greet(gadget, "Ada");
    await ownerLogs.logged("Ada");
    // Anything already sent to the viewer's connection arrives before this reply.
    await useWs.getMetadata();
    expect(viewerLogs.logs).toEqual([]);
  });
});

it.concurrent("a call cut short by a code update is not logged, but the gadget's errors still are",
    async () => {
  await withLoggingGadget(async ({ ws, gadget, gadgetId, head }) => {
    const recorder = new LogRecorder();
    using recorderStub = stubFor(recorder);
    using _logs = await ws.subscribeToConsoleLogs(recorderStub);
    type Methods = { greet(name: string): string; hang(): void; fail(): void };
    using facet = await gadget.connectToGadget() as RpcStub<Methods>;
    const hung = facet.hang();
    // Calls on one stub arrive in order, so hang() is running once this returns.
    await facet.greet("ready");

    const update = await ws.newChat("Update", null, "auto");
    await ws.submitCodeChange(update, {
      generation: 0, revision: 0, clientId: "update", seq: 1, pins: [{ gadgetId, baseCommit: head }],
      change: diffFiles(files(gadgetId, MAINLINE), files(gadgetId, server("updated", "log"))),
    });
    expect(await ws.mergeChanges(update)).toEqual({ outcome: "merged" });
    await expect(hung).rejects.toThrow("Gadget restarted due to code update.");

    using updated = await gadget.connectToGadget() as RpcStub<Methods>;
    await expect(updated.fail()).rejects.toThrow("updated failed");
    // Logs reach the subscriber in order, so one for hang() would be here before this.
    const failed = await waitFor("the log of fail()", async () =>
      recorder.logs.find(log => log.level === "error") ?? null);
    expect(failed).toEqual(
        { chatId: null, level: "error", message: ["Error: updated failed\n    at fail()"] });
    expect(recorder.logs.filter(log => log.level === "error")).toEqual([failed]);
  });
});

it.concurrent("a stub reaches the gadget again once a code update has restarted it", async () => {
  await withLoggingGadget(async ({ ws, gadget, gadgetId, head }) => {
    const recorder = new LogRecorder();
    using recorderStub = stubFor(recorder);
    using _logs = await ws.subscribeToConsoleLogs(recorderStub);
    type Methods = { greet(name: string): string; hang(): void };
    using facet = await gadget.connectToGadget() as RpcStub<Methods>;
    const hung = facet.hang();
    await facet.greet("ready");

    const update = await ws.newChat("Update", null, "auto");
    await ws.submitCodeChange(update, {
      generation: 0, revision: 0, clientId: "update", seq: 1, pins: [{ gadgetId, baseCommit: head }],
      change: diffFiles(files(gadgetId, MAINLINE), files(gadgetId, server("updated", "log"))),
    });
    expect(await ws.mergeChanges(update)).toEqual({ outcome: "merged" });
    await expect(hung).rejects.toMatchObject(
        { message: "Gadget restarted due to code update.", gadgetRestart: true });

    // The stub made before the restart, with no new connection.
    expect(await facet.greet("after")).toBe("after");
    expect(await recorder.logged("after"))
        .toEqual({ chatId: null, level: "log", message: ["updated", "after"] });
  });
});

it.concurrent("a stub fails while the gadget runs on another chat's branch, without taking it back",
    async () => {
  await withLoggingGadget(async ({ ws, gadget }) => {
    type Methods = { greet(name: string): string; hang(): void };
    using outside = await gadget.connectToGadget() as RpcStub<Methods>;
    await outside.greet("ready");

    // A chat in Fork runs every gadget opened in it on its branch, which restarts this one.
    const fork = await ws.newChat("Fork", null, "fork");
    using inChat = await gadget.connectToGadget(fork) as RpcStub<Methods>;
    let cutShort: unknown;
    inChat.hang().catch((error: unknown) => { cutShort = error; });
    await inChat.greet("on the branch");

    await expect(outside.greet("cut off")).rejects.toMatchObject(
        { message: "Gadget restarted to test proposed changes.", gadgetRestart: true });
    // Replies arrive in order, so a restart of the chat's variant would have failed hang() by now.
    await inChat.greet("still on the branch");
    expect(cutShort).toBeUndefined();

    // Connecting outside the chat moves the gadget back, for the stub made before as well.
    using again = await gadget.connectToGadget() as RpcStub<Methods>;
    expect(await again.greet("back")).toBe("back");
    expect(await outside.greet("back too")).toBe("back too");
    await expect(inChat.greet("cut off")).rejects.toMatchObject(
        { message: "Gadget restarted to switch back to main version.", gadgetRestart: true });
  });
});

it.concurrent("a stub off the gadget's branch fails as the move there fails calls, whatever restarted it first",
    async () => {
  await withLoggingGadget(async ({ ws, gadget, gadgetId, head }) => {
    type Methods = { greet(name: string): string };
    using outside = await gadget.connectToGadget() as RpcStub<Methods>;
    await outside.greet("ready");

    // A code update restarts the gadget, and then a chat in Fork takes it onto its branch.
    const update = await ws.newChat("Update", null, "auto");
    await ws.submitCodeChange(update, {
      generation: 0, revision: 0, clientId: "update", seq: 1, pins: [{ gadgetId, baseCommit: head }],
      change: diffFiles(files(gadgetId, MAINLINE), files(gadgetId, server("updated", "log"))),
    });
    expect(await ws.mergeChanges(update)).toEqual({ outcome: "merged" });
    const fork = await ws.newChat("Fork", null, "fork");
    using inChat = await gadget.connectToGadget(fork) as RpcStub<Methods>;
    await inChat.greet("on the branch");

    await expect(outside.greet("cut off")).rejects.toMatchObject(
        { message: "Gadget restarted to test proposed changes.", gadgetRestart: true });
  });
});

it.concurrent("a stub opened on a chat's branch does not go on to reach the gadget outside it", async () => {
  await withLoggingGadget(async ({ ws, gadget }) => {
    type Methods = { greet(name: string): string };
    const fork = await ws.newChat("Fork", null, "fork");
    using inChat = await gadget.connectToGadget(fork) as RpcStub<Methods>;
    await inChat.greet("on the branch");

    // Deleting the chat restarts the gadget and leaves the chat's ID to mean the gadget outside
    // it, where a stub minted now would be. Nothing else has connected, so the stub's own refusal
    // is what keeps the call from running there.
    await ws.deleteChat(fork);
    await expect(inChat.greet("off the branch")).rejects.toMatchObject({
      message: "Gadget restarted, and its chat no longer has proposed changes to test.",
      gadgetRestart: true,
    });
  });
});

it.concurrent("a stub opened outside any branch, through a chat that forks later, reaches the gadget once it is back",
    async () => {
  await withLoggingGadget(async ({ ws, gadget }) => {
    type Methods = { greet(name: string): string };
    // A chat with nothing to accept runs its gadgets outside it.
    const chat = await ws.newChat("Review", null, "review");
    using viaChat = await gadget.connectToGadget(chat) as RpcStub<Methods>;
    await viaChat.greet("ready");

    await ws.setChatMode(chat, "fork");
    using inChat = await gadget.connectToGadget(chat) as RpcStub<Methods>;
    await inChat.greet("on the branch");
    await expect(viaChat.greet("cut off")).rejects.toMatchObject(
        { message: "Gadget restarted to test proposed changes.", gadgetRestart: true });

    using outside = await gadget.connectToGadget() as RpcStub<Methods>;
    await outside.greet("back");
    expect(await viaChat.greet("back too")).toBe("back too");
  });
});
