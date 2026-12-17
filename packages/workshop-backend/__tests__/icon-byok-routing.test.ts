// Funded-BYOK routing and cancellation regression tests for custom icon draws.
// Drives real turns on an OverseerDurableObject with ENABLE_CLOUDFLARE_LIMITS=true and distinct
// platform vs. user AI Gateway routes.

import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcStub, RpcTarget } from "capnweb";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type {
  AiChatAuthorInfo, AiModelConfig, WorkpieceSummary, WorkpiecesSubscriber, WorkspaceLook,
} from "@gadgets/workshop-shared/api";
import { serializeAdminConfig } from "../src/admin-config.js";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { UserDurableObject } from "../src/user.js";
import { DEFAULT_ADMIN_CONFIG, type AdminConfig } from "../src/storage-schema/admin-settings-storage.js";

type OverseerImpl = OverseerDurableObject["impl"];
type UserNamespace = OverseerImpl["users"];
type UserId = ReturnType<UserNamespace["idFromString"]>;
type UserStub = ReturnType<UserNamespace["get"]>;
type CloudflareAccountStub = NonNullable<
  Awaited<ReturnType<UserDurableObject["getCloudflareGatekeeperAccount"]>>>;
type MockedUserMethods = Pick<
  UserDurableObject,
  | "getChatContext"
  | "getCloudflareGatekeeperAccount"
  | "getCloudflareBilling"
  | "updateCloudflareCredits"
  | "consumeDailyLlmCall"
  | "whoami"
  | "messageArrived"
>;

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const OWNER_USER_ID = "owner-byok-do";
const OWNER: AiChatAuthorInfo = { type: "user", id: "owner@example.com", name: "Owner" };
const CHAT_MODEL_ID = "@cf/zai-org/glm-5.3";
const CHAT_MODEL: AiChatAuthorInfo = { type: "agent", id: CHAT_MODEL_ID, name: "GLM 5.3" };
const CHAT_MODEL_CONFIG: AiModelConfig = {
  provider: "cloudflare",
  model: CHAT_MODEL_ID,
  apiToken: "",
};

const WORKSPACE_SVG =
  '<svg viewBox="0 0 64 60">' +
  '<g id="back"><rect x="8" y="8" width="48" height="44" rx="12"/></g>' +
  '<g id="front"><rect x="12" y="18" width="40" height="34" rx="10"/></g>' +
  '<g id="marks"><circle cx="32" cy="35" r="5"/></g>' +
  "</svg>";

function metadataSource(headers: Headers): string | undefined {
  const raw = headers.get("cf-aig-metadata");
  if (!raw) return undefined;
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || !("source" in parsed)) return undefined;
  return typeof parsed.source === "string" ? parsed.source : undefined;
}

function workersAiSse(text: string, logId: string): Response {
  const base = { id: `cmpl-${logId}`, object: "chat.completion.chunk", created: 0, model: CHAT_MODEL_ID };
  const body =
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n` +
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n` +
    "data: [DONE]\n\n";
  return new Response(body, {
    headers: { "content-type": "text/event-stream", "cf-aig-log-id": logId },
  });
}

function workersAiCreateGadgetSse(logId: string): Response {
  const base = { id: `cmpl-${logId}`, object: "chat.completion.chunk", created: 0, model: CHAT_MODEL_ID };
  const args = JSON.stringify({ title: "Release Tracker", bindingName: "RELEASE_TRACKER", icon: "kanban" });
  const body =
    `data: ${JSON.stringify({
      ...base,
      choices: [{
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [{ index: 0, id: "call-create", type: "function", function: { name: "createGadget", arguments: args } }],
        },
        finish_reason: null,
      }],
    })}\n\n` +
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } })}\n\n` +
    "data: [DONE]\n\n";
  return new Response(body, {
    headers: { "content-type": "text/event-stream", "cf-aig-log-id": logId },
  });
}

function anthropicSse(text: string, logId: string): Response {
  const events = [
    {
      type: "message_start",
      message: {
        id: `msg-${logId}`, type: "message", role: "assistant", model: "claude-sonnet-5-5",
        content: [], stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 100, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 60 } },
    { type: "message_stop" },
  ];
  return new Response(
    events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream", "cf-aig-log-id": logId } },
  );
}

type CapturedCall = {
  url: string;
  auth: string | null;
  collectLogPayload: string | null;
  source: string | undefined;
};

function makeFakeUsers(
  onBalanceRefresh: () => void,
): OverseerImpl["users"] {
  const account = {
    getUsableAccessToken: async () => "user-byok-token",
    [Symbol.dispose]() {},
  } as Partial<CloudflareAccountStub> as CloudflareAccountStub;

  const userMethods: MockedUserMethods = {
    getChatContext: async () => ({
      profile: OWNER,
      aiModel: { profile: CHAT_MODEL, config: CHAT_MODEL_CONFIG },
    }),
    getCloudflareGatekeeperAccount: async () => account,
    getCloudflareBilling: async () => ({
      accountId: "user-account-id",
      accountName: "User Account",
      creditsRemaining: 25,
      creditsUpdatedAt: Date.now(),
    }),
    updateCloudflareCredits: async () => {
      onBalanceRefresh();
    },
    consumeDailyLlmCall: async (limit: number) => ({
      withinLimits: true,
      remaining: Math.max(0, limit - 1),
      limit,
      used: 1,
      resetAt: new Date(0).toISOString(),
    }),
    whoami: async () => OWNER,
    messageArrived: async () => {},
  };

  return {
    idFromString: (id: string) => id as unknown as UserId,
    idFromName: () => OWNER_USER_ID as unknown as UserId,
    get: () => userMethods as unknown as UserStub,
  } as Pick<UserNamespace, "idFromString" | "idFromName" | "get"> as UserNamespace;
}

function makeAdminConfigKv(
  getImpl: () => Promise<string | null>,
): KVNamespace {
  return { get: getImpl } as Pick<KVNamespace, "get"> as KVNamespace;
}

async function runByokWorkspaceTurn(options: {
  adminConfig?: Partial<AdminConfig>;
  cancelDuringConfigRead?: boolean;
  pinPresetDuringConfigRead?: boolean;
  expectIconBalanceRefresh?: boolean;
}) {
  const calls: CapturedCall[] = [];
  const iconLogReads: string[] = [];
  let balanceRefreshes = 0;
  const adminConfigRead = Promise.withResolvers<void>();
  const releaseAdminConfig = Promise.withResolvers<void>();
  const holdIcon = Promise.withResolvers<void>();
  const turnBalanceRefreshed = Promise.withResolvers<void>();

  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    const url = req.url;

    // Balance refresh endpoint for the funded user's Cloudflare account.
    if (url.endsWith("/accounts/user-account-id/ai-gateway-billing/credit_balance")) {
      return Response.json({ success: true, result: { balance: 24.5 } });
    }

    // AI Gateway log cost endpoints (user BYOK gateway vs. platform gateway).
    if (url.includes("/ai-gateway/gateways/")) {
      if (url.endsWith("/logs/chat-log")) {
        return Response.json({ success: true, result: { cost: 1.25 } });
      }
      if (url.endsWith("/logs/icon-log")) {
        iconLogReads.push(url);
        return Response.json({ success: true, result: { cost: 0.5 } });
      }
    }

    const source = metadataSource(req.headers);
    calls.push({
      url,
      auth: req.headers.get("cf-aig-authorization"),
      collectLogPayload: req.headers.get("cf-aig-collect-log-payload"),
      source,
    });

    if (source === "workspace-icon") {
      await holdIcon.promise;
      return url.includes("/anthropic/v1/messages")
        ? anthropicSse(WORKSPACE_SVG, "icon-log")
        : workersAiSse(WORKSPACE_SVG, "icon-log");
    }
    if (source === "chat") {
      return workersAiSse("Hello!", "chat-log");
    }
    return originalFetch(input, init);
  });

  const stub = env.TEST_OVERSEER.getByName(`icon-byok-${crypto.randomUUID()}`);
  let totalCost = 0;
  let look: WorkspaceLook | undefined;
  let callsAfterStop = 0;

  await runInDurableObject(stub, async (instance: OverseerDurableObject, state) => {
    const impl: OverseerImpl = instance["impl"];
    const waitUntilTasks: Promise<unknown>[] = [];
    const origWaitUntil = state.waitUntil.bind(state);
    vi.spyOn(state, "waitUntil").mockImplementation((promise: Promise<unknown>) => {
      waitUntilTasks.push(Promise.resolve(promise).catch(() => {}));
      origWaitUntil(promise);
    });
    const drainWaitUntil = async () => {
      let drained = 0;
      while (drained < waitUntilTasks.length) {
        const batch = waitUntilTasks.slice(drained);
        drained = waitUntilTasks.length;
        await Promise.all(batch);
      }
    };

    const serialized = serializeAdminConfig({ ...DEFAULT_ADMIN_CONFIG, ...options.adminConfig });
    let holdConfigRead = Boolean(options.cancelDuringConfigRead || options.pinPresetDuringConfigRead);
    impl.env = {
      ...impl.env,
      ENABLE_CLOUDFLARE_LIMITS: "true",
      CF_AI_GATEWAY: "platform-gateway",
      CF_AI_GATEWAY_ACCOUNT_ID: "platform-account-id",
      CF_AI_GATEWAY_API_TOKEN: "platform-token",
      CF_AI_GATEWAY_USE_BINDING: "false",
      CF_AI_GATEWAY_PROVIDERS: "anthropic,cloudflare",
      BLUEPRINTS: makeAdminConfigKv(async () => {
        adminConfigRead.resolve();
        if (holdConfigRead) {
          await releaseAdminConfig.promise;
        }
        return serialized;
      }),
    };
    impl.ownerId = OWNER_USER_ID;
    impl.users = makeFakeUsers(() => {
      balanceRefreshes++;
      if (balanceRefreshes === 1) turnBalanceRefreshed.resolve();
    });
    impl.storage.chatMeta.put({
      id: 0, title: "New Chat", mode: "auto", started: new Date(0), lastActive: new Date(0),
      activeAgent: CHAT_MODEL,
    });
    impl.storage.chats.put({
      chatId: 0, sequence: impl.nextChatSequence(0), timestamp: new Date(0),
      author: OWNER, type: "message", message: "Track my sourdough loaves",
    });
    impl.storage.customIcon.put("pending");

    impl.startAgent(0, { profile: CHAT_MODEL, config: CHAT_MODEL_CONFIG }, OWNER, OWNER_USER_ID, false, true);
    if (options.cancelDuringConfigRead) {
      await adminConfigRead.promise;
      impl.cancelAgent(0);
      releaseAdminConfig.resolve();
      await impl.waitForAllAgentsToComplete();
      await drainWaitUntil();
      callsAfterStop = calls.filter(c => c.source === "workspace-icon").length;
      expect(impl.storage.customIcon.get()).toBe("pending");
      expect(impl.storage.look.get()).toBeUndefined();

      // Retrying chat 0 with opt-in still draws the workspace icon exactly once.
      holdConfigRead = false;
      holdIcon.resolve();
      impl.startAgent(0, { profile: CHAT_MODEL, config: CHAT_MODEL_CONFIG }, OWNER, OWNER_USER_ID, false, true);
      await impl.waitForAllAgentsToComplete();
      await drainWaitUntil();
    } else if (options.pinPresetDuringConfigRead) {
      await adminConfigRead.promise;
      // Simulate the user picking a preset shape while getGatewayModels() is in flight:
      // customIcon transitions pending -> pending_pinned, so the preset stays active while the
      // custom icon still completes and is saved for the picker.
      impl.storage.look.put({ shape: "rocket" });
      impl.storage.customIcon.put("pending_pinned");
      releaseAdminConfig.resolve();
      holdIcon.resolve();
      await impl.waitForAllAgentsToComplete();
      await drainWaitUntil();
    } else {
      await impl.waitForAllAgentsToComplete();
      // Wait for the chat turn's own BYOK balance refresh and cost fetch to finish before
      // releasing the icon draw, so any icon-triggered billing/refresh is strictly separated.
      await turnBalanceRefreshed.promise;
      await vi.waitFor(() => {
        expect(impl.storage.totalCost.get()).toBe(1.25);
      }, { timeout: 5000 });
      holdIcon.resolve();
      await vi.waitFor(() => {
        expect(impl.storage.look.get()?.custom).toBeDefined();
      }, { timeout: 5000 });
      if (options.expectIconBalanceRefresh) {
        await vi.waitFor(() => {
          expect(balanceRefreshes).toBe(2);
          expect(impl.storage.totalCost.get()).toBe(1.75);
        }, { timeout: 5000 });
      }
    }
    totalCost = impl.storage.totalCost.get();
    look = impl.storage.look.get();
  });

  return { calls, callsAfterStop, iconLogReads, getBalanceRefreshes: () => balanceRefreshes, totalCost, look };
}

describe("custom icon BYOK isolation and cancellation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("routes chat to the funded user's BYOK gateway while routing FAST_QUALITY_MODEL icons to the platform gateway without billing, payload logging, or extra balance refresh", async () => {
    const result = await runByokWorkspaceTurn({});

    const chatCall = result.calls.find(c => c.source === "chat");
    expect(chatCall?.url).toContain("/v1/user-account-id/default/workers-ai/");
    expect(chatCall?.auth).toBe("Bearer user-byok-token");

    const iconCall = result.calls.find(c => c.source === "workspace-icon");
    expect(iconCall?.url).toContain("/v1/platform-account-id/platform-gateway/anthropic/v1/messages");
    expect(iconCall?.auth).toBe("Bearer platform-token");
    expect(iconCall?.collectLogPayload).toBe("false");

    expect(result.look?.shape).toBe("custom");
    expect(result.iconLogReads).toEqual([]);
    expect(result.totalCost).toBe(1.25);
    expect(result.getBalanceRefreshes()).toBe(1);
  });

  it("falls back to the funded user's BYOK gateway and normal accounting when FAST_QUALITY_MODEL is disabled", async () => {
    const result = await runByokWorkspaceTurn({
      adminConfig: { modelModes: { "claude-sonnet-5-5": "disabled" } },
      expectIconBalanceRefresh: true,
    });

    const iconCall = result.calls.find(c => c.source === "workspace-icon");
    expect(iconCall?.url).toContain("/v1/user-account-id/default/workers-ai/");
    expect(iconCall?.auth).toBe("Bearer user-byok-token");
    expect(iconCall?.collectLogPayload).toBeNull();

    expect(result.look?.shape).toBe("custom");
    expect(result.iconLogReads).toHaveLength(1);
    expect(result.totalCost).toBe(1.75);
    expect(result.getBalanceRefreshes()).toBe(2);
  });

  it("does not dispatch a workspace icon request if Stop arrives while resolving gateway models, and still draws once on retry", async () => {
    const result = await runByokWorkspaceTurn({ cancelDuringConfigRead: true });

    expect(result.callsAfterStop).toBe(0);
    expect(result.calls.filter(c => c.source === "workspace-icon")).toHaveLength(1);
    expect(result.look?.shape).toBe("custom");
  });

  it("keeps the chosen preset active while still storing Custom artwork when a user picks a preset during gateway model lookup", async () => {
    const result = await runByokWorkspaceTurn({ pinPresetDuringConfigRead: true });

    expect(result.calls.filter(c => c.source === "workspace-icon")).toHaveLength(1);
    expect(result.look?.shape).toBe("rocket");
    expect(result.look?.custom?.layers).toHaveLength(2);
  });

  it("does not dispatch a gadget icon request if the gadget is removed while resolving gateway models", async () => {
    const calls: CapturedCall[] = [];
    let chatSteps = 0;
    const gadgetConfigRead = Promise.withResolvers<void>();
    const releaseGadgetConfig = Promise.withResolvers<void>();

    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = req.url;
      if (url.endsWith("/accounts/user-account-id/ai-gateway-billing/credit_balance")) {
        return Response.json({ success: true, result: { balance: 24.5 } });
      }
      if (url.includes("/ai-gateway/gateways/") && url.includes("/logs/")) {
        return Response.json({ success: true, result: { cost: 1.25 } });
      }
      const source = metadataSource(req.headers);
      calls.push({
        url,
        auth: req.headers.get("cf-aig-authorization"),
        collectLogPayload: req.headers.get("cf-aig-collect-log-payload"),
        source,
      });
      if (source === "chat") {
        chatSteps++;
        return chatSteps === 1
          ? workersAiCreateGadgetSse("chat-step-1")
          : workersAiSse("Created it.", "chat-step-2");
      }
      return originalFetch(input, init);
    });

    const stub = env.TEST_OVERSEER.getByName(`gadget-revert-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: OverseerDurableObject, state) => {
      const impl: OverseerImpl = instance["impl"];
      const waitUntilTasks: Promise<unknown>[] = [];
      const origWaitUntil = state.waitUntil.bind(state);
      vi.spyOn(state, "waitUntil").mockImplementation((promise: Promise<unknown>) => {
        waitUntilTasks.push(Promise.resolve(promise).catch(() => {}));
        origWaitUntil(promise);
      });
      const serialized = serializeAdminConfig(DEFAULT_ADMIN_CONFIG);
      impl.env = {
        ...impl.env,
        ENABLE_CLOUDFLARE_LIMITS: "true",
        CF_AI_GATEWAY: "platform-gateway",
        CF_AI_GATEWAY_ACCOUNT_ID: "platform-account-id",
        CF_AI_GATEWAY_API_TOKEN: "platform-token",
        CF_AI_GATEWAY_USE_BINDING: "false",
        CF_AI_GATEWAY_PROVIDERS: "anthropic,cloudflare",
        BLUEPRINTS: makeAdminConfigKv(async () => {
          // Pause only the gadget-icon lookup (once createGadget has written a gadget).
          if ([...impl.storage.gadgets.list()].length > 0) {
            gadgetConfigRead.resolve();
            await releaseGadgetConfig.promise;
          }
          return serialized;
        }),
      };
      impl.ownerId = OWNER_USER_ID;
      impl.users = makeFakeUsers(() => {});
      impl.storage.chatMeta.put({
        id: 1, title: "Gadget Chat", mode: "auto", started: new Date(0), lastActive: new Date(0),
        activeAgent: CHAT_MODEL,
      });
      impl.storage.chats.put({
        chatId: 1, sequence: impl.nextChatSequence(1), timestamp: new Date(0),
        author: OWNER, type: "message", message: "Build a release tracker",
      });
      // Mark workspace customIcon done so only the gadget icon triggers a BLUEPRINTS KV read.
      impl.storage.customIcon.put("done");

      impl.startAgent(1, { profile: CHAT_MODEL, config: CHAT_MODEL_CONFIG }, OWNER, OWNER_USER_ID, false, true);
      await gadgetConfigRead.promise;
      // Remove the gadget (as a revert would) while getGatewayModels() is awaiting KV.
      for (let gadget of impl.storage.gadgets.list()) {
        impl.storage.gadgets.delete(gadget.id);
      }
      releaseGadgetConfig.resolve();
      await impl.waitForAllAgentsToComplete();
      // Drain every ctx.waitUntil task (including #gadgetIconQueue) before checking calls.
      let drained = 0;
      while (drained < waitUntilTasks.length) {
        const batch = waitUntilTasks.slice(drained);
        drained = waitUntilTasks.length;
        await Promise.all(batch);
      }
    });

    expect(calls.filter(c => c.source === "gadget-icon")).toHaveLength(0);
  });

  it("does not let a stopped workspace icon draw clear its replacement's loading indicator", async () => {
    const firstLookupStarted = Promise.withResolvers<void>();
    const releaseFirstLookup = Promise.withResolvers<void>();
    const secondIconRequestStarted = Promise.withResolvers<void>();
    const releaseSecondIconRequest = Promise.withResolvers<void>();
    let configReads = 0;

    let chatCalls = 0;
    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = req.url;
      if (url.endsWith("/accounts/user-account-id/ai-gateway-billing/credit_balance")) {
        return Response.json({ success: true, result: { balance: 24.5 } });
      }
      if (url.includes("/ai-gateway/gateways/") && url.includes("/logs/")) {
        return Response.json({ success: true, result: { cost: 1.25 } });
      }
      const source = metadataSource(req.headers);
      if (source === "chat") {
        chatCalls++;
        if (chatCalls === 1) {
          // Keep Turn 1 active until cancelAgent(0) aborts its signal.
          return await new Promise<Response>((_resolve, reject) => {
            if (req.signal.aborted) {
              reject(new DOMException("Aborted", "AbortError"));
              return;
            }
            req.signal.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            }, { once: true });
          });
        }
        return workersAiSse("Reply.", `chat-${configReads}`);
      }
      if (source === "workspace-icon") {
        secondIconRequestStarted.resolve();
        await releaseSecondIconRequest.promise;
        return anthropicSse(WORKSPACE_SVG, "workspace-icon-retry");
      }

      return originalFetch(input, init);
    });

    const stub = env.TEST_OVERSEER.getByName(`workspace-icon-overlap-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: OverseerDurableObject, state) => {
      const impl: OverseerImpl = instance["impl"];
      const waitUntilTasks: Promise<unknown>[] = [];
      const origWaitUntil = state.waitUntil.bind(state);
      vi.spyOn(state, "waitUntil").mockImplementation((promise: Promise<unknown>) => {
        waitUntilTasks.push(Promise.resolve(promise).catch(() => {}));
        origWaitUntil(promise);
      });
      const serialized = serializeAdminConfig(DEFAULT_ADMIN_CONFIG);
      impl.env = {
        ...impl.env,
        ENABLE_CLOUDFLARE_LIMITS: "true",
        CF_AI_GATEWAY: "platform-gateway",
        CF_AI_GATEWAY_ACCOUNT_ID: "platform-account-id",
        CF_AI_GATEWAY_API_TOKEN: "platform-token",
        CF_AI_GATEWAY_USE_BINDING: "false",
        CF_AI_GATEWAY_PROVIDERS: "anthropic,cloudflare",
        BLUEPRINTS: makeAdminConfigKv(async () => {
          configReads++;
          if (configReads === 1) {
            firstLookupStarted.resolve();
            await releaseFirstLookup.promise;
          }
          return serialized;
        }),
      };
      impl.ownerId = OWNER_USER_ID;
      impl.users = makeFakeUsers(() => {});
      impl.storage.customIcon.put("pending");
      impl.storage.chatMeta.put({
        id: 0, title: "New Chat", mode: "auto", started: new Date(0), lastActive: new Date(0),
        activeAgent: CHAT_MODEL,
      });
      impl.storage.chats.put({
        chatId: 0, sequence: impl.nextChatSequence(0), timestamp: new Date(0),
        author: OWNER, type: "message", message: "Track my espresso shots",
      });

      // Turn 1 starts an icon draw and blocks in getGatewayModels(), then gets stopped.
      impl.startAgent(0, { profile: CHAT_MODEL, config: CHAT_MODEL_CONFIG }, OWNER, OWNER_USER_ID, false, true);
      await firstLookupStarted.promise;
      impl.cancelAgent(0);
      await impl.waitForAgentIdle(0);
      expect(impl.storage.customIcon.get()).toBe("pending");

      // Turn 2 starts a replacement icon draw while Turn 1's getGatewayModels() is still paused.
      impl.startAgent(0, { profile: CHAT_MODEL, config: CHAT_MODEL_CONFIG }, OWNER, OWNER_USER_ID, false, true);
      await secondIconRequestStarted.promise;
      expect(impl.workspaceIconGenerating()).toBe(true);

      // Letting Turn 1's stale lookup finish must not clear Turn 2's active generating indicator.
      const firstIconTask = waitUntilTasks[0];
      releaseFirstLookup.resolve();
      await firstIconTask;
      expect(impl.workspaceIconGenerating()).toBe(true);

      // Once Turn 2 finishes, generating clears cleanly and custom artwork lands.
      releaseSecondIconRequest.resolve();
      await impl.waitForAllAgentsToComplete();
      let drained = 0;
      while (drained < waitUntilTasks.length) {
        const batch = waitUntilTasks.slice(drained);
        drained = waitUntilTasks.length;
        await Promise.all(batch);
      }
      expect(impl.workspaceIconGenerating()).toBe(false);
      expect(impl.storage.look.get()?.shape).toBe("custom");
      expect(impl.storage.look.get()?.custom?.layers).toHaveLength(2);
    });
  });

  it("keeps the loading indicator on the first draw when a second turn starts while the first lookup is still live", async () => {
    const firstLookupStarted = Promise.withResolvers<void>();
    const releaseFirstLookup = Promise.withResolvers<void>();
    const iconRequestStarted = Promise.withResolvers<void>();
    const releaseIconRequest = Promise.withResolvers<void>();
    let iconCalls = 0;

    const originalFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const url = req.url;
      if (url.endsWith("/accounts/user-account-id/ai-gateway-billing/credit_balance")) {
        return Response.json({ success: true, result: { balance: 24.5 } });
      }
      if (url.includes("/ai-gateway/gateways/") && url.includes("/logs/")) {
        return Response.json({ success: true, result: { cost: 1.25 } });
      }
      const source = metadataSource(req.headers);
      if (source === "chat") {
        return workersAiSse("Reply.", `chat-${iconCalls}`);
      }
      if (source === "workspace-icon") {
        iconCalls++;
        iconRequestStarted.resolve();
        await releaseIconRequest.promise;
        return anthropicSse(WORKSPACE_SVG, "workspace-icon-live-first");
      }
      return originalFetch(input, init);
    });

    const stub = env.TEST_OVERSEER.getByName(`workspace-icon-live-overlap-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: OverseerDurableObject, state) => {
      const impl: OverseerImpl = instance["impl"];
      const waitUntilTasks: Promise<unknown>[] = [];
      const origWaitUntil = state.waitUntil.bind(state);
      vi.spyOn(state, "waitUntil").mockImplementation((promise: Promise<unknown>) => {
        waitUntilTasks.push(Promise.resolve(promise).catch(() => {}));
        origWaitUntil(promise);
      });
      const serialized = serializeAdminConfig(DEFAULT_ADMIN_CONFIG);
      let reads = 0;
      impl.env = {
        ...impl.env,
        ENABLE_CLOUDFLARE_LIMITS: "true",
        CF_AI_GATEWAY: "platform-gateway",
        CF_AI_GATEWAY_ACCOUNT_ID: "platform-account-id",
        CF_AI_GATEWAY_API_TOKEN: "platform-token",
        CF_AI_GATEWAY_USE_BINDING: "false",
        CF_AI_GATEWAY_PROVIDERS: "anthropic,cloudflare",
        BLUEPRINTS: makeAdminConfigKv(async () => {
          reads++;
          if (reads === 1) {
            firstLookupStarted.resolve();
            await releaseFirstLookup.promise;
          }
          return serialized;
        }),
      };
      impl.ownerId = OWNER_USER_ID;
      impl.users = makeFakeUsers(() => {});
      impl.storage.customIcon.put("pending");
      impl.storage.chatMeta.put({
        id: 0, title: "New Chat", mode: "auto", started: new Date(0), lastActive: new Date(0),
        activeAgent: CHAT_MODEL,
      });
      impl.storage.chats.put({
        chatId: 0, sequence: impl.nextChatSequence(0), timestamp: new Date(0),
        author: OWNER, type: "message", message: "Track my espresso shots",
      });

      // Turn 1 completes normally while its icon draw is still awaiting getGatewayModels().
      impl.startAgent(0, { profile: CHAT_MODEL, config: CHAT_MODEL_CONFIG }, OWNER, OWNER_USER_ID, false, true);
      await firstLookupStarted.promise;
      await impl.waitForAgentIdle(0);
      expect(impl.workspaceIconGenerating()).toBe(true);

      // A second opted-in turn starts before Turn 1's lookup resolves; Turn 1 must keep the slot.
      impl.storage.chats.put({
        chatId: 0, sequence: impl.nextChatSequence(0), timestamp: new Date(1),
        author: OWNER, type: "message", message: "Also track grind size",
      });
      impl.startAgent(0, { profile: CHAT_MODEL, config: CHAT_MODEL_CONFIG }, OWNER, OWNER_USER_ID, false, true);
      await impl.waitForAgentIdle(0);
      expect(impl.workspaceIconGenerating()).toBe(true);

      // Releasing Turn 1's lookup starts inference; generating stays true until inference finishes.
      releaseFirstLookup.resolve();
      await iconRequestStarted.promise;
      expect(impl.workspaceIconGenerating()).toBe(true);

      releaseIconRequest.resolve();
      let drained = 0;
      while (drained < waitUntilTasks.length) {
        const batch = waitUntilTasks.slice(drained);
        drained = waitUntilTasks.length;
        await Promise.all(batch);
      }
      expect(iconCalls).toBe(1);
      expect(impl.workspaceIconGenerating()).toBe(false);
      expect(impl.storage.look.get()?.shape).toBe("custom");
    });
  });

  it("clears generating gadget icon state when removeWorkpiece deletes an uncommitted gadget", async () => {
    const stub = env.TEST_OVERSEER.getByName(`gadget-remove-reap-${crypto.randomUUID()}`);
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      const impl: OverseerImpl = instance["impl"];
      impl.ownerId = OWNER_USER_ID;
      impl.users = makeFakeUsers(() => {});
      impl.storage.chatMeta.put({
        id: 1, title: "Gadget Chat", mode: "auto", started: new Date(0), lastActive: new Date(0),
        activeAgent: CHAT_MODEL,
      });
      const seen: WorkpieceSummary[] = [];
      class Sub extends RpcTarget implements WorkpiecesSubscriber {
        async entry(entry: WorkpieceSummary) { seen.push(entry); }
        async removed(_id: number) {}
        async ready() {}
      }
      using _lease = impl.subscribeToWorkpieces(new RpcStub(new Sub()), true);

      // Simulate an opted-in turn creating a provisional gadget, then reaping it via removeWorkpiece
      // before its step commits and enqueues an icon draw.
      impl.storage.activeAgents.put({ chatId: 1, drawCustomIcon: true });
      const created = impl.createGadget("Orphan Tool", "ORPHAN_TOOL", 1, undefined, { icon: "kanban" });
      await vi.waitFor(() => {
        const last = seen.at(-1);
        expect(last?.type === "gadget" ? last.look?.generating : undefined).toBe(true);
      });
      await impl.removeWorkpiece(created.id);
      // Re-inserting the same ID must not observe a leaked generating entry.
      impl.storage.gadgets.put(created);
      await vi.waitFor(() => {
        const last = seen.at(-1);
        expect(last?.type === "gadget" && last.id === created.id && last.look?.generating === undefined).toBe(true);
      });
    });
  });
});


