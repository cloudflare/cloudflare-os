// Funded-BYOK routing and cancellation regression tests for custom icon draws.
// Drives real turns on an OverseerDurableObject with ENABLE_CLOUDFLARE_LIMITS=true and distinct
// platform vs. user AI Gateway routes.

import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type {
  AiChatAuthorInfo, AiChatMessage, AiChatMetadata, AiModelConfig, WorkspaceLook,
} from "@gadgets/workshop-shared/api";
import { serializeAdminConfig } from "../src/admin-config.js";
import type { OverseerDurableObject } from "../src/overseer.js";
import { DEFAULT_ADMIN_CONFIG, type AdminConfig } from "../src/storage-schema/admin-settings-storage.js";

type CustomIconState = "pending" | "done" | "pinned";

interface OverseerInternals {
  env: Cloudflare.Env;
  ownerId: string;
  users: {
    idFromString(id: string): string;
    idFromName(name: string): string;
    get(id: string): {
      getChatContext(): Promise<{ profile: AiChatAuthorInfo; aiModel: { profile: AiChatAuthorInfo; config: AiModelConfig } }>;
      getCloudflareGatekeeperAccount(): Promise<{ getUsableAccessToken(): Promise<string>; [Symbol.dispose](): void }>;
      getCloudflareBilling(): Promise<{ accountId: string; accountName: string; creditsRemaining: number; creditsUpdatedAt: number }>;
      updateCloudflareCredits(balance: number): Promise<void>;
      consumeDailyLlmCall(): Promise<{ withinLimits: boolean }>;
      whoami(): Promise<AiChatAuthorInfo>;
      messageArrived(): Promise<void>;
    };
  };
  storage: {
    chatMeta: { get(id: number): AiChatMetadata | undefined; put(meta: AiChatMetadata): void };
    chats: { put(message: AiChatMessage): void };
    look: { get(): WorkspaceLook | undefined };
    customIcon: { get(): CustomIconState | undefined; put(status: CustomIconState): void };
    totalCost: { get(): number };
    chatNotifications: OverseerDurableObject["impl"]["storage"]["chatNotifications"];
  };
  nextChatSequence(chatId: number): number;
  startAgent(chatId: number, aiModel: { profile: AiChatAuthorInfo; config: AiModelConfig },
             initiator: AiChatAuthorInfo, initiatorUserId: string,
             callbackInitiated?: boolean, drawCustomIcon?: boolean): void;
  waitForAllAgentsToComplete(): Promise<void>;
  cancelAgent(chatId: number): void;
}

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
  source: string | undefined;
};

async function runByokWorkspaceTurn(options: {
  adminConfig?: Partial<AdminConfig>;
  cancelDuringConfigRead?: boolean;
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
    calls.push({ url, auth: req.headers.get("cf-aig-authorization"), source });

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

  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    const impl = (instance as unknown as { impl: OverseerInternals }).impl;
    const serialized = serializeAdminConfig({ ...DEFAULT_ADMIN_CONFIG, ...options.adminConfig });
    impl.env = {
      ...impl.env,
      ENABLE_CLOUDFLARE_LIMITS: "true",
      CF_AI_GATEWAY: "platform-gateway",
      CF_AI_GATEWAY_ACCOUNT_ID: "platform-account-id",
      CF_AI_GATEWAY_API_TOKEN: "platform-token",
      CF_AI_GATEWAY_USE_BINDING: "false",
      CF_AI_GATEWAY_PROVIDERS: "anthropic,cloudflare",
      BLUEPRINTS: {
        get: async () => {
          adminConfigRead.resolve();
          if (options.cancelDuringConfigRead) {
            await releaseAdminConfig.promise;
          }
          return serialized;
        },
      } as unknown as KVNamespace,
    };
    impl.ownerId = OWNER_USER_ID;
    impl.users = {
      idFromString: (id: string) => id,
      idFromName: () => OWNER_USER_ID,
      get: () => ({
        getChatContext: async () => ({
          profile: OWNER,
          aiModel: { profile: CHAT_MODEL, config: CHAT_MODEL_CONFIG },
        }),
        getCloudflareGatekeeperAccount: async () => ({
          getUsableAccessToken: async () => "user-byok-token",
          [Symbol.dispose]() {},
        }),
        getCloudflareBilling: async () => ({
          accountId: "user-account-id",
          accountName: "User Account",
          creditsRemaining: 25,
          creditsUpdatedAt: Date.now(),
        }),
        updateCloudflareCredits: async () => {
          balanceRefreshes++;
          if (balanceRefreshes === 1) turnBalanceRefreshed.resolve();
        },
        consumeDailyLlmCall: async () => ({ withinLimits: true }),
        whoami: async () => OWNER,
        messageArrived: async () => {},
      }),
    };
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

  return { calls, iconLogReads, getBalanceRefreshes: () => balanceRefreshes, totalCost, look };
}

describe("custom icon BYOK isolation and cancellation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("routes chat to the funded user's BYOK gateway while routing FAST_QUALITY_MODEL icons to the platform gateway without billing or extra balance refresh", async () => {
    const result = await runByokWorkspaceTurn({});

    const chatCall = result.calls.find(c => c.source === "chat");
    expect(chatCall?.url).toContain("/v1/user-account-id/default/workers-ai/");
    expect(chatCall?.auth).toBe("Bearer user-byok-token");

    const iconCall = result.calls.find(c => c.source === "workspace-icon");
    expect(iconCall?.url).toContain("/v1/platform-account-id/platform-gateway/anthropic/v1/messages");
    expect(iconCall?.auth).toBe("Bearer platform-token");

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

    expect(result.look?.shape).toBe("custom");
    expect(result.iconLogReads).toHaveLength(1);
    expect(result.totalCost).toBe(1.75);
    expect(result.getBalanceRefreshes()).toBe(2);
  });

  it("does not dispatch a workspace icon request if Stop arrives while resolving gateway models", async () => {
    const result = await runByokWorkspaceTurn({ cancelDuringConfigRead: true });

    expect(result.calls.filter(c => c.source === "workspace-icon")).toHaveLength(0);
    expect(result.look).toBeUndefined();
  });
});
