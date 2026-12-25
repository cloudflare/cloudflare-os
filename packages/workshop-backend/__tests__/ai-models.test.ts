import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SUGGESTED_MODELS, type AiChatAuthorInfo, type AiModelConfig, type BuiltInReasoning,
} from "@gadgets/workshop-shared/api";
import {
  type AssistantMessage, type ClassifierContext, type Message, type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { ANTHROPIC_MODELS } from "@earendil-works/pi-ai/providers/anthropic.models";
import { OPENAI_MODELS } from "@earendil-works/pi-ai/providers/openai.models";
import { serializeAdminConfig } from "../src/admin-config.js";
import { DEFAULT_ADMIN_CONFIG, type AdminConfig } from "../src/storage-schema/admin-settings-storage.js";
import { zeroUsage } from "../src/ai-invoke.js";
import {
  DecisionModelGatekeeper, gatewayBuiltInReasoning, gatewayReasoningLevels, getDecisionModel,
  getModel, isRuntimeModel, LanguageModelGatekeeper, MAX_DECISION_IMAGES_TOTAL_BYTES,
  type ModelHandle,
} from "../src/ai-models.js";

// These tests exercise the real pi-ai stack: no module mocks. Routing decisions are asserted on
// the returned handle's model descriptor (baseUrl/id/api) and log route, and request-level
// behavior (URLs, auth headers, gateway metadata) is asserted by driving `handle.stream` with an
// injected `options.fetch` stub. pi streams never reject; a stubbed 400 simply ends the stream
// with an error-stop message once the request has been captured.

const INITIATOR: AiChatAuthorInfo = {
  type: "user",
  id: "user-123",
  name: "User",
};

const GADGET_INITIATOR: AiChatAuthorInfo = {
  type: "gadget",
  id: "owner-456",
  name: "Report Gadget",
};

const ANTHROPIC_CONFIG: AiModelConfig = {
  provider: "anthropic",
  model: "claude-sonnet-4-5",
  apiToken: "ignored-in-gateway-mode",
};

const WORKERS_AI_CONFIG: AiModelConfig = {
  provider: "cloudflare",
  model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  apiToken: "ignored-in-gateway-mode",
};

function env(overrides: Partial<Cloudflare.Env> = {}): Cloudflare.Env {
  return {
    CF_AI_GATEWAY: "platform-gateway",
    CF_AI_GATEWAY_ACCOUNT_ID: "gateway-account-id",
    CF_AI_GATEWAY_API_TOKEN: "gateway-token",
    CF_AI_GATEWAY_PROVIDERS: "anthropic,openai,google",
    ...overrides,
  } as Cloudflare.Env;
}

type CapturedRequest = { url: string; headers: Headers; body: string };

// Anthropic's SDK adds provider-owned query flags (currently ?beta=true); routing owns the path.
function urlWithoutQuery(url: string): string {
  const parsed = new URL(url);
  return parsed.origin + parsed.pathname;
}

const capturedRequests: CapturedRequest[] = [];

const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input as RequestInfo, init);
  capturedRequests.push({ url: request.url, headers: request.headers, body: await request.text() });
  // A non-retryable client error: the provider SDK reports it, pi converts it into an
  // error-stop assistant message, and the request stays captured for assertions.
  return Response.json({ error: { type: "bad_request", message: "stubbed" } }, { status: 400 });
}) as typeof fetch;

// Runs one request through the handle with the fetch stub and returns what was sent.
async function captureRequest(
    handle: ModelHandle,
    options: NonNullable<Parameters<ModelHandle["stream"]>[2]> = {}): Promise<CapturedRequest> {
  const stream = await handle.stream(handle.model, {
    messages: [{ role: "user", content: "hello", timestamp: 0 }],
  }, { fetch: fetchStub, maxRetries: 0, ...options });
  const message = await stream.result();
  expect(message.stopReason).toBe("error");
  expect(capturedRequests.length).toBeGreaterThan(0);
  return capturedRequests[0];
}

describe("getModel AI Gateway routing", () => {
  beforeEach(() => {
    capturedRequests.length = 0;
  });

  it("routes non-Workers providers through the platform gateway", async () => {
    const handle = getModel(env(), ANTHROPIC_CONFIG, INITIATOR, {
      metadata: { source: "chat", gadgetId: "gadget-123", chatId: 7 },
    });

    expect(handle.model.api).toBe("anthropic-messages");
    expect(handle.model.id).toBe("claude-sonnet-4-5");
    expect(handle.model.baseUrl).toBe(
        "https://gateway.ai.cloudflare.com/v1/gateway-account-id/platform-gateway/anthropic");
    expect(handle.aiGatewayLogRoute).toEqual({
      gateway: "platform-gateway",
      accountId: "gateway-account-id",
      apiToken: "gateway-token",
    });

    const request = await captureRequest(handle);
    expect(urlWithoutQuery(request.url)).toBe(
        "https://gateway.ai.cloudflare.com/v1/gateway-account-id/platform-gateway/anthropic/" +
        "v1/messages");
    // Gateway-owned auth: the cf-aig token authorizes the request and the SDK's own auth
    // headers are suppressed so the gateway's server-managed provider keys apply.
    expect(request.headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
    expect(request.headers.get("x-api-key")).toBeNull();
    expect(request.headers.get("authorization")).toBeNull();
    expect(JSON.parse(request.headers.get("cf-aig-metadata")!)).toEqual({
      user: "user-123",
      source: "chat",
      gadgetId: "gadget-123",
      chatId: 7,
    });
  }, 15000);

  it("routes Google through the gateway's google-ai-studio passthrough", async () => {
    const handle = getModel(env(), {
      provider: "google",
      model: "gemini-2.5-flash",
      apiToken: "ignored-in-gateway-mode",
    }, INITIATOR);

    expect(handle.model.api).toBe("google-generative-ai");
    expect(handle.model.baseUrl).toBe(
        "https://gateway.ai.cloudflare.com/v1/gateway-account-id/platform-gateway/" +
        "google-ai-studio/v1beta");
    expect(handle.aiGatewayLogRoute).toEqual({
      gateway: "platform-gateway",
      accountId: "gateway-account-id",
      apiToken: "gateway-token",
    });

    // Exercise the default globalThis.fetch fallback (no options.fetch) and
    // verify `this` stays bound to globalThis for workerd compatibility.
    const receivers: unknown[] = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
        function (this: unknown, input, init) {
          receivers.push(this);
          return fetchStub(input, init);
        });
    try {
      const stream = await handle.stream(handle.model, {
        messages: [{ role: "user", content: "hello", timestamp: 0 }],
      }, { maxRetries: 0 });
      expect((await stream.result()).stopReason).toBe("error");
    } finally {
      spy.mockRestore();
    }
    expect(receivers).toEqual([globalThis]);
    const request = capturedRequests[0]!;
    expect(urlWithoutQuery(request.url)).toBe(
        "https://gateway.ai.cloudflare.com/v1/gateway-account-id/platform-gateway/" +
        "google-ai-studio/v1beta/models/gemini-2.5-flash:streamGenerateContent");
    expect(request.headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
    expect(request.headers.get("x-goog-api-key")).toBeNull();
  }, 15000);

  it("preserves gadget automation metadata", async () => {
    const handle = getModel(env(), ANTHROPIC_CONFIG, GADGET_INITIATOR, {
      metadata: { source: "thread-title", gadgetId: "gadget-456", chatId: 8 },
    });

    const request = await captureRequest(handle);
    expect(JSON.parse(request.headers.get("cf-aig-metadata")!)).toEqual({
      user: "owner-456",
      source: "thread-title",
      gadgetId: "gadget-456",
      chatId: 8,
      automated: true,
    });
  }, 15000);

  it("requires the gateway account id whenever gateway mode is enabled", () => {
    expect(() => getModel(env({ CF_AI_GATEWAY_ACCOUNT_ID: undefined }), ANTHROPIC_CONFIG,
        INITIATOR)).toThrow("CF_AI_GATEWAY_ACCOUNT_ID is required when CF_AI_GATEWAY is set.");
  });

  it("requires a transport: the Workers AI binding or an API token", () => {
    // Without the binding (local dev without --use-workers-ai-binding), the token is required.
    expect(() => getModel(env({ CF_AI_GATEWAY_API_TOKEN: undefined }), ANTHROPIC_CONFIG,
        INITIATOR)).toThrow("AI Gateway mode needs a transport");
  });

  it("prioritizes a connected user's Gateway over platform routing", async () => {
    const handle = getModel(env(), WORKERS_AI_CONFIG, INITIATOR, {
      userGateway: { accountId: "user-account-id", apiKey: "user-token" },
      metadata: { source: "chat", gadgetId: "gadget-789", chatId: 9 },
    });

    // BYOK rides the user's default gateway's provider-native routes (unified *billing* has no
    // API requirements), regardless of the platform gateway configuration. For Workers AI that
    // is its own OpenAI-compatible endpoint under workers-ai/v1.
    expect(handle.model.api).toBe("openai-completions");
    expect(handle.model.id).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    expect(handle.model.baseUrl).toBe(
        "https://gateway.ai.cloudflare.com/v1/user-account-id/default/workers-ai/v1");
    expect(handle.aiGatewayLogRoute).toEqual({
      gateway: "default",
      accountId: "user-account-id",
      apiToken: "user-token",
    });

    const request = await captureRequest(handle);
    expect(request.url).toBe(
        "https://gateway.ai.cloudflare.com/v1/user-account-id/default/workers-ai/v1/" +
        "chat/completions");
    expect(request.headers.get("cf-aig-authorization")).toBe("Bearer user-token");
    expect(JSON.parse(request.headers.get("cf-aig-metadata")!)).toEqual({
      user: "user-123",
      source: "chat",
      gadgetId: "gadget-789",
      chatId: 9,
    });
  }, 15000);

  it("sends a dynamic route to the gateway's /compat route, not workers-ai", async () => {
    const handle = getModel(env(), { ...WORKERS_AI_CONFIG, model: "dynamic/my-route" }, INITIATOR, {
      userGateway: { accountId: "user-account-id", apiKey: "user-token" },
    });

    expect(handle.model.api).toBe("openai-completions");
    expect(handle.model.baseUrl).toBe(
        "https://gateway.ai.cloudflare.com/v1/user-account-id/default/compat");
    const request = await captureRequest(handle);
    expect(request.url).toBe(
        "https://gateway.ai.cloudflare.com/v1/user-account-id/default/compat/chat/completions");
  }, 15000);

  it("speaks the provider's native API on a connected user's Gateway", async () => {
    const handle = getModel(env(), ANTHROPIC_CONFIG, INITIATOR, {
      userGateway: { accountId: "user-account-id", apiKey: "user-token" },
    });

    // Never the gateway's unified OpenAI-compat translation layer: it drops provider features
    // (extended thinking, cache_control prompt caching, the Responses API).
    expect(handle.model.api).toBe("anthropic-messages");
    expect(handle.model.id).toBe("claude-sonnet-4-5");
    expect(handle.model.baseUrl).toBe(
        "https://gateway.ai.cloudflare.com/v1/user-account-id/default/anthropic");

    const request = await captureRequest(handle);
    expect(urlWithoutQuery(request.url)).toBe(
        "https://gateway.ai.cloudflare.com/v1/user-account-id/default/anthropic/v1/messages");
    // The user's token authorizes the gateway; the SDK's own auth headers are suppressed so the
    // gateway's unified-billing provider keys apply.
    expect(request.headers.get("cf-aig-authorization")).toBe("Bearer user-token");
    expect(request.headers.get("x-api-key")).toBeNull();
    expect(request.headers.get("authorization")).toBeNull();

    capturedRequests.length = 0;
    const googleHandle = getModel(env(), {
      provider: "google",
      model: "gemini-2.5-flash",
      apiToken: "ignored-in-user-gateway-mode",
    }, INITIATOR, {
      userGateway: { accountId: "user-account-id", apiKey: "user-token" },
    });
    const googleRequest = await captureRequest(googleHandle);
    expect(urlWithoutQuery(googleRequest.url)).toBe(
        "https://gateway.ai.cloudflare.com/v1/user-account-id/default/" +
        "google-ai-studio/v1beta/models/gemini-2.5-flash:streamGenerateContent");
    expect(googleRequest.headers.get("cf-aig-authorization")).toBe("Bearer user-token");
    expect(googleRequest.headers.get("x-goog-api-key")).toBeNull();
  }, 15000);

  it("routes Workers AI through the platform gateway like every other provider", async () => {
    const handle = getModel(env(), WORKERS_AI_CONFIG, INITIATOR,
        { sessionAffinity: "session-a" });
    const deepseek = getModel(env(),
        {...WORKERS_AI_CONFIG, model: "@cf/deepseek-ai/deepseek-v4.1-flash-1017"}, INITIATOR);
    expect(deepseek.model).toMatchObject({reasoning: true, input: ["text", "image"]});

    expect(handle.model.api).toBe("openai-completions");
    expect(handle.model.id).toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    expect(handle.model.baseUrl).toBe(
        "https://gateway.ai.cloudflare.com/v1/gateway-account-id/platform-gateway/workers-ai/v1");
    expect(handle.aiGatewayLogRoute).toEqual({
      gateway: "platform-gateway",
      accountId: "gateway-account-id",
      apiToken: "gateway-token",
    });

    const request = await captureRequest(handle);
    expect(request.url).toBe(
        "https://gateway.ai.cloudflare.com/v1/gateway-account-id/platform-gateway/workers-ai/" +
        "v1/chat/completions");
    expect(request.headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
    // Session affinity flows through (Workers AI models opt in to the affinity headers).
    expect(request.headers.get("x-session-affinity")).toBe("session-a");
  }, 15000);

  // The environment's providers are not all a deployment enables, so the refusal lists none.
  it("refuses a provider the gateway has no route for", () => {
    expect(() => getModel(env({ CF_AI_GATEWAY_PROVIDERS: "anthropic,ollama" }),
        { provider: "ollama", model: "llama3", apiToken: "" }, INITIATOR))
        .toThrow(new Error('Provider "ollama" is not supported through AI Gateway.'));
  });

  describe("the Auto Router model", () => {
    const AUTO: AiModelConfig =
        { provider: "cloudflare-auto-router", model: "cloudflare/auto", apiToken: "" };
    const COMPAT =
        "https://gateway.ai.cloudflare.com/v1/gateway-account-id/platform-gateway/compat";

    it("speaks Chat Completions on the gateway's unified route, steered by its headers",
        async () => {
      const handle = getModel(env(), {
        ...AUTO, autoRouterPool: { providers: ["anthropic", "google", "cloudflare", "ollama"] },
      }, INITIATOR, { sessionAffinity: "session-a" });
      // The model behind a request is the router's to pick, so the descriptor claims only what
      // every candidate has, and the catalog's limits are the smallest a candidate may have.
      expect(handle.model).toMatchObject({
        api: "openai-completions", id: "cloudflare/auto", baseUrl: COMPAT, reasoning: false,
        input: ["text", "image"], contextWindow: 128000, maxTokens: 32768,
      });
      expect(gatewayReasoningLevels("cloudflare-auto-router", "cloudflare/auto")).toEqual([]);

      const request = await captureRequest(handle);
      expect(request.url).toBe(`${COMPAT}/chat/completions`);
      expect(JSON.parse(request.body).model).toBe("cloudflare/auto");
      expect(request.headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
      // The pool, in the gateway's names for the providers it serves; the chat as the router's
      // session, so a turn's requests stay with one model and its prompt cache.
      expect(request.headers.get("cf-aig-allowed-providers"))
          .toBe("anthropic,workers-ai");
      expect(request.headers.get("cf-aig-allowed-models")).toBeNull();
      expect(request.headers.get("cf-aig-session-id")).toBe("session-a");
    }, 15000);

    it("sends the models its admin listed in place of the providers", async () => {
      const handle = getModel(env(),
          { ...AUTO, autoRouterPool: { models: ["anthropic/*", "openai/gpt-6-luna"] } }, INITIATOR);
      const request = await captureRequest(handle);
      expect(request.headers.get("cf-aig-allowed-models")).toBe("anthropic/*,openai/gpt-6-luna");
      expect(request.headers.get("cf-aig-allowed-providers")).toBeNull();
      expect(request.headers.get("cf-aig-session-id")).toBeNull();
    }, 15000);

    // A provider test's config carries no pool: the gateway's own default pool answers.
    it("leaves the pool to the gateway for a config that carries none", async () => {
      const request = await captureRequest(getModel(env(), AUTO, INITIATOR));
      expect(request.headers.get("cf-aig-allowed-models")).toBeNull();
      expect(request.headers.get("cf-aig-allowed-providers")).toBeNull();
    }, 15000);

    it("refuses a pool of providers the gateway serves none of, and one of no models", () => {
      expect(() => getModel(env(), { ...AUTO, autoRouterPool: { providers: ["ollama"] } },
          INITIATOR)).toThrow("Auto Router has no models to pick from");
      expect(() => getModel(env(), { ...AUTO, autoRouterPool: { providers: [] } }, INITIATOR))
          .toThrow("Auto Router has no models to pick from");
      expect(() => getModel(env(), { ...AUTO, autoRouterPool: { models: [] } }, INITIATOR))
          .toThrow("Auto Router has no models to pick from");
    });

    // The binding's gateway passthrough forwards any `{gateway}/{segment}/...` path, so the
    // unified /compat route rides it like the per-provider ones, with no token.
    it("rides the binding like any provider, and a connected user's gateway over HTTPS",
        async () => {
      const binding = { fetch: vi.fn() } as unknown as Ai;
      const BOUND = "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/compat";
      expect(getModel(env({ WORKERS_AI: binding }), AUTO, INITIATOR).model.baseUrl).toBe(BOUND);
      expect(getModel(env({
        WORKERS_AI: binding, CF_AI_GATEWAY_API_TOKEN: undefined,
        CF_AI_GATEWAY_PROVIDERS: "anthropic",
      }), AUTO, INITIATOR).model.baseUrl).toBe(BOUND);

      const user = getModel(env(), { ...AUTO, autoRouterPool: { providers: ["openai"] } },
          INITIATOR, { userGateway: { accountId: "user-account-id", apiKey: "user-token" } });
      expect(user.model.baseUrl)
          .toBe("https://gateway.ai.cloudflare.com/v1/user-account-id/default/compat");
      const request = await captureRequest(user);
      expect(request.headers.get("cf-aig-authorization")).toBe("Bearer user-token");
      expect(request.headers.get("cf-aig-allowed-providers")).toBe("openai");
    }, 15000);

    it("remembers which model the router answered with", async () => {
      const handle = getModel(env(), AUTO, INITIATOR);
      const stream = await handle.stream(handle.model,
          { messages: [{ role: "user", content: "hello", timestamp: 0 }] }, {
        maxRetries: 0,
        fetch: (async () => new Response(`data: ${JSON.stringify({
          id: "completion", object: "chat.completion.chunk", created: 0,
          model: "claude-sonnet-5-5",
          choices: [
            { index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })}\n\ndata: [DONE]\n\n`, { headers: {
          "content-type": "text/event-stream", "cf-aig-log-id": "log-1",
          "cf-aig-routed-model": "anthropic/claude-sonnet-5.5",
        } })) as typeof fetch,
      });
      expect((await stream.result()).stopReason).toBe("stop");
      expect(handle.lastResponse).toEqual(
          { status: 200, aiGatewayLogId: "log-1", routedModel: "anthropic/claude-sonnet-5.5" });
    }, 15000);

    it("runs through no direct connection", () => {
      expect(() => getModel(env({ CF_AI_GATEWAY: undefined }), AUTO, INITIATOR))
          .toThrow("The Auto Router model runs only through an AI Gateway.");
    });
  });
});

describe("getModel AI Gateway binding transport", () => {
  // Provider-native requests captured by the fake Workers AI binding. In binding mode the
  // handle's requests never hit HTTP: pi's SDK fetch is the gateway-binding shim, which only
  // rewrites the URL onto the gateway's provider passthrough
  // (workers-binding.ai/ai-gateway/gateways/{gateway}/{provider}/...) and hands the request to
  // binding.fetch() otherwise unchanged.
  type CapturedBindingRequest = {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: string;
  };
  const capturedEntries: CapturedBindingRequest[] = [];

  const fakeBinding = {
    fetch: async (input: Request | string | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      capturedEntries.push({
        url: request.url,
        method: request.method,
        headers: Object.fromEntries(request.headers),
        body: await request.text(),
      });
      // Same non-retryable client error as the HTTP fetch stub: pi surfaces an error-stop
      // message and the request stays captured for assertions.
      return Response.json(
          { error: { type: "bad_request", message: "stubbed" } }, { status: 400 });
    },
  } as unknown as Ai;

  // Binding transport selects by default: binding present, no API token (in-account gateways;
  // CF_AI_GATEWAY_USE_BINDING=false is the cross-account opt-out).
  function bindingEnv(overrides: Partial<Cloudflare.Env> = {}): Cloudflare.Env {
    return env({
      CF_AI_GATEWAY_API_TOKEN: undefined,
      CF_AI_GATEWAY_PROVIDERS: "anthropic,openai,cloudflare",
      WORKERS_AI: fakeBinding,
      ...overrides,
    });
  }

  async function captureEntry(handle: ModelHandle): Promise<CapturedBindingRequest> {
    const stream = handle.stream(handle.model, {
      messages: [{ role: "user", content: "hello", timestamp: 0 }],
    }, { maxRetries: 0 });
    const message = await stream.result();
    expect(message.stopReason).toBe("error");
    expect(capturedEntries.length).toBeGreaterThan(0);
    return capturedEntries[0];
  }

  beforeEach(() => {
    capturedEntries.length = 0;
    capturedRequests.length = 0;
  });

  it("drives Anthropic through the binding with no API token", async () => {
    const handle = getModel(bindingEnv(), ANTHROPIC_CONFIG, INITIATOR, {
      metadata: { source: "chat", gadgetId: "gadget-123", chatId: 7 },
    });

    expect(handle.model.api).toBe("anthropic-messages");
    // Binding-routed models address the gateway on the binding's host, which takes no account
    // id -- the binding channel carries identity.
    expect(handle.model.baseUrl).toBe(
        "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/anthropic");
    // Same-account log reads ride the binding too: no account id or token in the route.
    expect(handle.aiGatewayLogRoute).toEqual({ gateway: "platform-gateway" });

    const entry = await captureEntry(handle);
    expect(urlWithoutQuery(entry.url)).toBe(
        "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/anthropic/v1/messages");
    expect(entry.method).toBe("POST");
    // The sentinel auth header satisfies pi's request-auth check; the gateway recognizes and
    // strips it on binding-routed requests, so the shim forwards it. The SDK's own auth
    // headers stay suppressed.
    expect(entry.headers["cf-aig-authorization"]).toBe("Bearer cloudflare-gateway-binding");
    const headerNames = Object.keys(entry.headers).map((name) => name.toLowerCase());
    expect(headerNames).not.toContain("x-api-key");
    expect(headerNames).not.toContain("authorization");
    expect(JSON.parse(entry.headers["cf-aig-metadata"])).toEqual({
      user: "user-123",
      source: "chat",
      gadgetId: "gadget-123",
      chatId: 7,
    });
    expect((JSON.parse(entry.body) as { model: string }).model).toBe("claude-sonnet-4-5");
  }, 15000);

  it("drives Workers AI through the binding via its gateway route", async () => {
    const handle = getModel(bindingEnv(), WORKERS_AI_CONFIG, INITIATOR);

    expect(handle.model.baseUrl).toBe(
        "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/workers-ai/v1");
    expect(handle.aiGatewayLogRoute).toEqual({ gateway: "platform-gateway" });

    const entry = await captureEntry(handle);
    expect(entry.url).toBe(
        "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/workers-ai/" +
        "v1/chat/completions");
    expect((JSON.parse(entry.body) as { model: string }).model)
        .toBe("@cf/meta/llama-3.3-70b-instruct-fp8-fast");
    // openai-completions adapters inject `Authorization: Bearer unused` under header-owned
    // auth; the gatewayAuthHeaders nulls must delete it before dispatch, else the gateway
    // would treat it as a request-supplied provider key overriding stored keys.
    const headerNames = Object.keys(entry.headers).map((name) => name.toLowerCase());
    expect(headerNames).not.toContain("authorization");
    expect(headerNames).not.toContain("x-api-key");
  }, 15000);

  it("lets a per-call fetch override the binding transport", async () => {
    // Tests and diagnostics inject options.fetch; it must win over the handle's binding fetch.
    // The URL is the model's, so it still names the binding route -- only the transport swaps.
    const handle = getModel(bindingEnv(), ANTHROPIC_CONFIG, INITIATOR);

    const request = await captureRequest(handle);
    expect(capturedEntries).toHaveLength(0);
    expect(urlWithoutQuery(request.url)).toBe(
        "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/anthropic/v1/messages");
    expect(request.headers.get("cf-aig-authorization"))
        .toBe("Bearer cloudflare-gateway-binding");
  }, 15000);

  it("routes Google through the binding when both binding and token are present", async () => {
    const hybridEnv = env({
      CF_AI_GATEWAY_PROVIDERS: "anthropic,openai,google,cloudflare",
      WORKERS_AI: fakeBinding,
    });

    const googleHandle = getModel(hybridEnv, {
      provider: "google",
      model: "gemini-2.5-flash",
      apiToken: "ignored-in-gateway-mode",
    }, INITIATOR);
    expect(googleHandle.model.baseUrl).toBe(
        "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/" +
        "google-ai-studio/v1beta");
    expect(googleHandle.aiGatewayLogRoute).toEqual({ gateway: "platform-gateway" });

    const googleEntry = await captureEntry(googleHandle);
    expect(urlWithoutQuery(googleEntry.url)).toBe(
        "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/" +
        "google-ai-studio/v1beta/models/gemini-2.5-flash:streamGenerateContent");
    expect(googleEntry.headers["cf-aig-authorization"])
        .toBe("Bearer cloudflare-gateway-binding");
    expect(googleEntry.headers["x-goog-api-key"]).toBeUndefined();
  }, 15000);

  it("allows google as an enabled provider without a token when binding is present", () => {
    const handle = getModel(
        bindingEnv({ CF_AI_GATEWAY_PROVIDERS: "anthropic,google" }),
        ANTHROPIC_CONFIG, INITIATOR);
    expect(handle.model.baseUrl).toBe(
        "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/anthropic");
  });

  it("routes a stored google config through the binding when the deployment has no token", async () => {
    const googleHandle = getModel(bindingEnv(), {
      provider: "google",
      model: "gemini-2.5-flash",
      apiToken: "ignored-in-gateway-mode",
    }, INITIATOR);
    expect(googleHandle.model.baseUrl).toBe(
        "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/" +
        "google-ai-studio/v1beta");
    const entry = await captureEntry(googleHandle);
    expect(urlWithoutQuery(entry.url)).toBe(
        "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/" +
        "google-ai-studio/v1beta/models/gemini-2.5-flash:streamGenerateContent");
    expect(entry.headers["cf-aig-authorization"])
        .toBe("Bearer cloudflare-gateway-binding");
    expect(entry.headers["x-goog-api-key"]).toBeUndefined();
  }, 15000);

});

describe("getModel direct routing (no gateway)", () => {
  beforeEach(() => {
    capturedRequests.length = 0;
  });

  it.each([
    ["anthropic", "claude-opus-5-5", "Claude Opus 5.5", 1_000_000],
    ["anthropic", "claude-sonnet-5-5", "Claude Sonnet 5.5", 1_000_000],
    ["anthropic", "claude-fable-5-2", "Claude Fable 5.2", 1_000_000],
    ["openai", "gpt-6.2-sol", "GPT-6.2 Sol", 1_050_000],
    ["openai", "gpt-6.1-sol", "GPT-6.1 Sol", 1_050_000],
    ["openai", "gpt-6.1-terra", "GPT-6.1 Terra", 1_050_000],
    ["openai", "gpt-6.3-astra", "GPT-6.3 Astra", 1_050_000],
    ["openai", "gpt-6-astra", "GPT-6 Astra", 1_050_000],
    ["openai", "gpt-6-sol", "GPT-6 Sol", 1_050_000],
    ["openai", "gpt-6-luna", "GPT-6 Luna", 1_050_000],
  ] as const)(
      "offers %s model %s with configured limits and catalog metadata",
      (provider, model, name, contextWindow) => {
    expect(SUGGESTED_MODELS[provider][model]).toMatchObject({name, contextWindow});

    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider,
      model,
      apiToken: "direct-api-token",
    }, INITIATOR);
    const upstream = provider === "anthropic" ? ANTHROPIC_MODELS[model] : OPENAI_MODELS[model];
    expect(upstream).toBeDefined();
    expect(handle.model).toMatchObject({
      id: model,
      name,
      contextWindow,
      maxTokens: 128_000,
      cost: upstream.cost,
      compat: upstream.compat,
      thinkingLevelMap: upstream.thinkingLevelMap,
    });
    expect(handle.model.compat).toMatchObject(provider === "anthropic"
      ? { forceAdaptiveThinking: true }
      : { supportsExplicitPromptCacheMode: true });
  });

  it.each(["claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5-2"])(
      "keeps quick requests valid for %s", async (model) => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "anthropic",
      model,
      apiToken: "direct-api-token",
    }, INITIATOR);

    const request = await captureRequest(handle, { thinking: false });
    const body = JSON.parse(request.body) as Record<string, unknown>;
    expect(body.model).toBe(model);
    expect(body.max_tokens).toBe(128_000);
    if (handle.model.compat?.supportsMidConvoEffort) {
      // Managed-effort models require adaptive thinking even for one-shot quick calls; keep
      // their active effort low instead of silently sending the provider's high-effort default.
      expect(body).toMatchObject({ thinking: { type: "adaptive" } });
      expect(body.messages).toContainEqual(expect.objectContaining({
        role: "system", output_config: { effort: "low" },
      }));
    } else {
      expect(body).not.toHaveProperty("thinking");
    }
  });

  // pi maps these models' "off" thinking level to nothing, since they can't turn reasoning off.
  it.each(["gpt-6.3-astra", "gpt-6-astra", "gpt-6.2-sol", "gpt-6.1-sol"])(
      "does not try to disable reasoning for %s", async (model) => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "openai",
      model,
      apiToken: "direct-api-token",
    }, INITIATOR);

    const request = await captureRequest(handle, { thinking: false });
    expect(JSON.parse(request.body)).not.toHaveProperty("reasoning");
  });

  it.each(["gpt-6-sol", "gpt-6-luna"])(
      "turns off reasoning for quick %s requests", async (model) => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "openai", model, apiToken: "direct-api-token",
    }, INITIATOR);

    const request = await captureRequest(handle, { thinking: false });
    expect(JSON.parse(request.body)).toMatchObject({ reasoning: { effort: "none" } });
  });

  it("uses the provider defaults and the config's own credentials", async () => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiToken: "direct-api-token",
    }, INITIATOR);

    expect(handle.model.api).toBe("anthropic-messages");
    expect(handle.model.baseUrl).toBe("https://api.anthropic.com");
    expect(handle.aiGatewayLogRoute).toBeUndefined();

    const request = await captureRequest(handle);
    expect(urlWithoutQuery(request.url)).toBe("https://api.anthropic.com/v1/messages");
    expect(request.headers.get("x-api-key")).toBe("direct-api-token");
    expect(request.headers.get("cf-aig-metadata")).toBeNull();
  }, 15000);

  it("sends the caller's system prompt to the provider", async () => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiToken: "direct-api-token",
    }, INITIATOR);

    const stream = handle.stream(handle.model, {
      systemPrompt: "Be concise.",
      messages: [{ role: "user", content: "Hello", timestamp: 0 }],
    }, { fetch: fetchStub, maxRetries: 0 });
    await stream.result();

    expect(JSON.parse(capturedRequests[0].body).system).toEqual([
      expect.objectContaining({ type: "text", text: "Be concise." }),
    ]);
  });

  it("uses the config's own account and token for direct Workers AI", async () => {
    // Outside gateway mode, Workers AI is BYOK like any other provider: credentials come from
    // the model config (never from env, which only configures gateway mode).
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      ...WORKERS_AI_CONFIG,
      accountId: "user-account-id",
      apiToken: "user-token",
    }, INITIATOR);

    expect(handle.model.api).toBe("openai-completions");
    expect(handle.model.baseUrl).toBe(
        "https://api.cloudflare.com/client/v4/accounts/user-account-id/ai/v1");
    expect(handle.aiGatewayLogRoute).toBeUndefined();

    const request = await captureRequest(handle);
    expect(request.url).toBe(
        "https://api.cloudflare.com/client/v4/accounts/user-account-id/ai/v1/chat/completions");
    expect(request.headers.get("authorization")).toBe("Bearer user-token");
  }, 15000);

  it.each([
    { accountId: undefined, apiToken: "user-token" },
    { accountId: "user-account-id", apiToken: "" },
  ])("requires config credentials for direct Workers AI", (overrides) => {
    // Pre-BYOK configs (saved when Workers AI needed no credentials) fail with a clear message.
    expect(() => getModel(env({ CF_AI_GATEWAY: undefined }),
        { ...WORKERS_AI_CONFIG, ...overrides }, INITIATOR))
        .toThrow("This Workers AI model has no Cloudflare credentials.");
  });

  it("appends /v1 to an Ollama server base URL", () => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "ollama",
      model: "qwen3:8b",
      apiToken: "",
      apiUrl: "http://my-ollama:11434/",
    }, INITIATOR);

    expect(handle.model.api).toBe("openai-completions");
    expect(handle.model.baseUrl).toBe("http://my-ollama:11434/v1");
  });

  it("sends no Authorization header for an Ollama config without an API key", async () => {
    // An empty token means local auth: a strict local proxy may reject an unexpected bearer
    // token, so no Authorization header is sent at all (matching the pre-pi provider).
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "ollama",
      model: "qwen3:8b",
      apiToken: "",
      apiUrl: "http://my-ollama:11434",
    }, INITIATOR);

    const request = await captureRequest(handle);
    expect(request.url).toBe("http://my-ollama:11434/v1/chat/completions");
    expect(request.headers.get("authorization")).toBeNull();
  }, 15000);

  it("sends the configured Ollama API key as a bearer token", async () => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "ollama",
      model: "qwen3:8b",
      apiToken: "ollama-token",
      apiUrl: "http://my-ollama:11434",
    }, INITIATOR);

    const request = await captureRequest(handle);
    expect(request.headers.get("authorization")).toBe("Bearer ollama-token");
  }, 15000);

  it("sends the config's extra headers, overriding provider defaults", async () => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "openai",
      model: "gpt-5",
      apiToken: "direct-api-token",
      apiUrl: "https://proxy.example.com/v1",
      extraHeaders: { "X-Proxy-Key": "proxy-secret", Authorization: "Bearer proxy-token" },
    }, INITIATOR);

    const request = await captureRequest(handle);
    expect(request.url).toBe("https://proxy.example.com/v1/responses");
    expect(request.headers.get("x-proxy-key")).toBe("proxy-secret");
    expect(request.headers.get("authorization")).toBe("Bearer proxy-token");
  }, 15000);

  it.each([
    { provider: "anthropic", model: "claude-sonnet-4-5", keyHeader: "x-api-key" },
    { provider: "openai", model: "gpt-5", keyHeader: "authorization" },
  ] as const)("sends no $provider API key when the token is blank", async (
      { provider, model, keyHeader }) => {
    // A proxy like AI Gateway with stored keys only injects its own provider key into requests
    // that carry none, authenticating the caller through extra headers instead. (A header pi
    // doesn't recognize as auth, so this also covers pi's own "No API key" check.)
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider,
      model,
      apiToken: "",
      apiUrl: "https://proxy.example.com",
      extraHeaders: { "X-Proxy-Auth": "proxy-token" },
    }, INITIATOR);

    const request = await captureRequest(handle);
    expect(request.headers.get(keyHeader)).toBeNull();
    expect(request.headers.get("x-proxy-auth")).toBe("proxy-token");
  }, 15000);

  it("sends extra headers for an Ollama config without an API key", async () => {
    // The null default that suppresses the SDK's placeholder bearer token must not also
    // suppress an Authorization header the user configured explicitly.
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "ollama",
      model: "qwen3:8b",
      apiToken: "",
      apiUrl: "http://my-ollama:11434",
      extraHeaders: { Authorization: "Basic dXNlcjpwYXNz" },
    }, INITIATOR);

    const request = await captureRequest(handle);
    expect(request.headers.get("authorization")).toBe("Basic dXNlcjpwYXNz");
  }, 15000);

  it("ignores extra headers when routing through AI Gateway", async () => {
    const handle = getModel(env(), {
      ...ANTHROPIC_CONFIG,
      extraHeaders: { "X-Proxy-Key": "proxy-secret" },
    }, INITIATOR);

    const request = await captureRequest(handle);
    expect(request.headers.get("x-proxy-key")).toBeNull();
  }, 15000);

  it("strips a legacy /api (or /v1) suffix from an Ollama base URL", () => {
    // Configs saved before the pi migration store the native-API base (".../api").
    for (const apiUrl of ["http://my-ollama:11434/api", "http://my-ollama:11434/v1/"]) {
      const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
        provider: "ollama",
        model: "qwen3:8b",
        apiToken: "",
        apiUrl,
      }, INITIATOR);
      expect(handle.model.baseUrl).toBe("http://my-ollama:11434/v1");
    }
  });
});

// The parts of a request body that ask for reasoning, and what they are for each answer of
// gatewayBuiltInReasoning(). The effort pi gives a Claude whose effort it manages is pi's own.
const reasoningAsked = (body: Record<string, unknown>) => ({
  thinking: (body.thinking as { type: string } | undefined)?.type,
  effort: (body.reasoning as { effort: string } | undefined)?.effort ?? body.reasoning_effort,
});
const builtInRequest = (builtIn: BuiltInReasoning) => builtIn === "adaptive"
    ? { thinking: "adaptive", effort: undefined }
    : { thinking: undefined, effort: builtIn ?? undefined };

describe("gateway model reasoning levels", () => {
  beforeEach(() => {
    capturedRequests.length = 0;
  });

  const gatewayEnv = env({ CF_AI_GATEWAY_PROVIDERS: "anthropic,openai,google,cloudflare" });
  type GatewayConfig = Omit<AiModelConfig, "apiToken">;
  type Level = NonNullable<AiModelConfig["reasoning"]>;

  // The body of one request to a gateway model, as sent: an agent turn's unless `options` says
  // otherwise.
  async function requestBody(config: GatewayConfig,
                             options: Parameters<typeof captureRequest>[1] = {}): Promise<string> {
    capturedRequests.length = 0;
    const handle = getModel(gatewayEnv, { ...config, apiToken: "" }, INITIATOR);
    return (await captureRequest(handle, options)).body;
  }
  const parsed = async (...args: Parameters<typeof requestBody>) =>
      JSON.parse(await requestBody(...args)) as Record<string, unknown>;

  const OPUS: GatewayConfig = { provider: "anthropic", model: "claude-opus-5-5" };
  const SONNET_5: GatewayConfig = { provider: "anthropic", model: "claude-sonnet-5" };
  const HAIKU: GatewayConfig = { provider: "anthropic", model: "claude-haiku-4-5" };
  const GPT: GatewayConfig = { provider: "openai", model: "gpt-6.1-sol" };
  const GPT_6_SOL: GatewayConfig = { provider: "openai", model: "gpt-6-sol" };
  const INKLING: GatewayConfig =
      { provider: "cloudflare", model: "@cf/thinkingmachines/inkling-2-small" };
  const GLM_5_3: GatewayConfig = { provider: "cloudflare", model: "@cf/zai-org/glm-5.3" };
  const GEMMA: GatewayConfig = { provider: "cloudflare", model: "@cf/google/gemma-4-26b-a4b-it" };
  const DEEPSEEK_FLASH: GatewayConfig =
      { provider: "cloudflare", model: "@cf/deepseek-ai/deepseek-v4.1-flash-1017" };
  // pi marks this one as a model that does no reasoning.
  const LLAMA: GatewayConfig = { provider: "cloudflare", model: WORKERS_AI_CONFIG.model };

  // Each body below is written in the key order it is sent in.
  const CLAUDE_HELLO = {
    role: "user",
    content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }],
  };
  // pi sends a managed-effort Claude its effort in a system message; the top-level one is fixed.
  const opusBody = (effort: string) => ({
    model: OPUS.model,
    messages: [CLAUDE_HELLO, { role: "system", content: [], output_config: { effort } }],
    max_tokens: 128000, stream: true,
    thinking: {
      type: "adaptive", display: "summarized",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    },
    output_config: { effort: "low" },
  });
  const claudeBody = (config: GatewayConfig, max_tokens: number, extra: object = {}) =>
      ({ model: config.model, messages: [CLAUDE_HELLO], max_tokens, stream: true, ...extra });
  const gptBody = (config: GatewayConfig, extra: object) => ({
    model: config.model,
    input: [{ role: "user", content: [{ type: "input_text", text: "hello" }] }],
    stream: true, store: false, ...extra,
  });
  // An OpenAI request that asks for an effort, which also asks for the reasoning back.
  const gptEffortBody = (config: GatewayConfig, effort: string) => gptBody(config, {
    reasoning: { effort, summary: "auto" }, include: ["reasoning.encrypted_content"],
  });
  // pi sends an OpenAI model that takes a mid-conversation effort that effort in a
  // configuration_update item; the top-level one is fixed.
  const gptUpdateBody = (config: GatewayConfig, effort: string) => ({
    ...gptEffortBody(config, "medium"),
    input: [
      { role: "user", content: [{ type: "input_text", text: "hello" }] },
      { type: "configuration_update", reasoning: { effort } },
    ],
  });
  const completionsBody = (config: GatewayConfig, extra: object = {}) => ({
    model: config.model, messages: [{ role: "user", content: "hello" }], stream: true,
    stream_options: { include_usage: true }, ...extra,
  });

  // The whole body of an agent turn's request while no level is set, byte for byte: what each
  // model is sent by a deployment that sets no level.
  it.each([
    ["an adaptive Claude", OPUS, opusBody("high")],
    ["Haiku", HAIKU, claudeBody(HAIKU, 64000)],
    ["an OpenAI model", GPT, gptUpdateBody(GPT, "medium")],
    ["Inkling 2 Small", INKLING, completionsBody(INKLING)],
    // pi's DeepSeek format turns thinking off whenever it is given no effort.
    ["DeepSeek V4.1 Flash", DEEPSEEK_FLASH,
      completionsBody(DEEPSEEK_FLASH, { thinking: { type: "disabled" } })],
  ])("sends %s its built-in request while no level is set", async (_, config, body) => {
    expect(await requestBody(config)).toBe(JSON.stringify(body));
  });

  // Opus 5.5 can't stop thinking and has no "minimal", so both are its lowest level.
  it.each([
    ["off", "low"], ["minimal", "low"], ["low", "low"], ["medium", "medium"], ["high", "high"],
    ["xhigh", "xhigh"], ["max", "max"],
  ] as const)("asks an adaptive Claude for level %s as effort %s", async (level, effort) => {
    expect(await parsed({ ...OPUS, reasoning: level })).toEqual(opusBody(effort));
  });

  it("gives an adaptive Claude whose effort is not managed the effort in the request", async () => {
    const adaptive = { type: "adaptive", display: "summarized" };
    expect(await parsed({ ...SONNET_5, reasoning: "medium" })).toEqual(claudeBody(
        SONNET_5, 128000, { thinking: adaptive, output_config: { effort: "medium" } }));
    // Anthropic has no "minimal" effort.
    expect(await parsed({ ...SONNET_5, reasoning: "minimal" })).toEqual(claudeBody(
        SONNET_5, 128000, { thinking: adaptive, output_config: { effort: "low" } }));
    // This one can stop thinking.
    expect(await parsed({ ...SONNET_5, reasoning: "off" })).toEqual(
        claudeBody(SONNET_5, 128000, { thinking: { type: "disabled" } }));
  });

  it.each([
    ["minimal", 1024], ["low", 2048], ["medium", 8192], ["high", 16384], ["max", 16384],
  ] as const)("gives Haiku a thinking budget for level %s, under the same response cap",
      async (level, budget_tokens) => {
    expect(await parsed({ ...HAIKU, reasoning: level })).toEqual(claudeBody(HAIKU, 64000,
        { thinking: { type: "enabled", budget_tokens, display: "summarized" } }));
  });

  it("turns Haiku's thinking off", async () => {
    expect(await parsed({ ...HAIKU, reasoning: "off" }))
        .toEqual(claudeBody(HAIKU, 64000, { thinking: { type: "disabled" } }));
  });

  it("fits a thinking budget under the caller's response cap, leaving room to answer",
      async () => {
    expect(await parsed({ ...HAIKU, reasoning: "high" }, { maxTokens: 2048 })).toEqual(
        claudeBody(HAIKU, 2048,
            { thinking: { type: "enabled", budget_tokens: 1024, display: "summarized" } }));
    // No room for Anthropic's smallest budget beside an answer, so no thinking is asked for.
    expect(await parsed({ ...HAIKU, reasoning: "high" }, { maxTokens: 1500 }))
        .toEqual(claudeBody(HAIKU, 1500));
  });

  // GPT-6.1 Sol can't stop reasoning and has no "minimal", so both are its lowest level.
  it.each([
    ["off", "low"], ["minimal", "low"], ["low", "low"], ["medium", "medium"], ["high", "high"],
    ["xhigh", "xhigh"], ["max", "max"],
  ] as const)("asks an OpenAI model for level %s as effort %s", async (level, effort) => {
    expect(await parsed({ ...GPT, reasoning: level })).toEqual(gptUpdateBody(GPT, effort));
  });

  it("turns reasoning off on an OpenAI model that can stop reasoning", async () => {
    expect(await parsed({ ...GPT_6_SOL, reasoning: "off" }))
        .toEqual(gptBody(GPT_6_SOL, { reasoning: { effort: "none" } }));
  });

  // Each Workers AI model takes the levels pi's catalog gives it, and a level between two of
  // them is the next one up. These go to the gateway's HTTPS host, where pi would send no effort
  // at all without the compat flag the descriptor sets.
  it.each([
    ["Inkling 2 Small", INKLING, "off", { reasoning_effort: "none" }],
    ["Inkling 2 Small", INKLING, "low", { reasoning_effort: "low" }],
    ["Inkling 2 Small", INKLING, "xhigh", { reasoning_effort: "max" }],
    // It can't stop reasoning.
    ["GLM 5.3", GLM_5_3, "off", { reasoning_effort: "low" }],
    ["GLM 5.3", GLM_5_3, "medium", { reasoning_effort: "high" }],
    ["GLM 5.3", GLM_5_3, "max", { reasoning_effort: "max" }],
    // Its "off" is to send no effort.
    ["Gemma 4", GEMMA, "off", {}],
    ["Gemma 4", GEMMA, "minimal", { reasoning_effort: "minimal" }],
    ["Gemma 4", GEMMA, "max", { reasoning_effort: "high" }],
    ["DeepSeek V4.1 Flash", DEEPSEEK_FLASH, "off", { thinking: { type: "disabled" } }],
    ["DeepSeek V4.1 Flash", DEEPSEEK_FLASH, "low",
      { thinking: { type: "enabled" }, reasoning_effort: "high" }],
    ["DeepSeek V4.1 Flash", DEEPSEEK_FLASH, "max",
      { thinking: { type: "enabled" }, reasoning_effort: "max" }],
    ["a model that does no reasoning", LLAMA, "high", {}],
  ] as const)("sends $0 level $2", async (_, config, level, extra) => {
    expect(await parsed({ ...config, reasoning: level })).toEqual(completionsBody(config, extra));
  });

  // pi's Google adapter refuses an injected fetch, so the request is read from the payload hook,
  // which fails it before anything is sent.
  async function googleThinking(
      model: string, level?: Level, behavesLike?: string,
      capabilities?: AiModelConfig["capabilities"]): Promise<unknown> {
    const handle = getModel(gatewayEnv,
        { provider: "google", model, apiToken: "", reasoning: level, behavesLike, capabilities },
        INITIATOR);
    let config: { thinkingConfig?: unknown } | undefined;
    const stream = handle.stream(handle.model, {
      messages: [{ role: "user", content: "hello", timestamp: 0 }],
    }, {
      maxRetries: 0,
      onPayload: (payload) => {
        config = (payload as { config: { thinkingConfig?: unknown } }).config;
        throw new Error("captured");
      },
    });
    expect((await stream.result()).errorMessage).toContain("captured");
    return config!.thinkingConfig;
  }

  it("asks a Gemini model for a level in the format the model takes", async () => {
    // Nothing, while no level is set.
    expect(await googleThinking("gemini-3.6-flash")).toBeUndefined();
    expect(await googleThinking("gemini-3.6-flash", "low"))
        .toEqual({ includeThoughts: true, thinkingLevel: "LOW" });
    // It can't stop thinking, and has no level above "high".
    expect(await googleThinking("gemini-3.6-flash", "off"))
        .toEqual({ includeThoughts: true, thinkingLevel: "MINIMAL" });
    expect(await googleThinking("gemini-3.6-flash", "max"))
        .toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });

    // The 2.5 models take a token budget.
    expect(await googleThinking("gemini-2.5-flash")).toBeUndefined();
    expect(await googleThinking("gemini-2.5-flash", "off")).toEqual({ thinkingBudget: 0 });

    // Versionless Gemini models rely on catalog compat.thinkingConfig rather than model-ID regexes.
    expect(await googleThinking("gemini-helium", "low"))
        .toEqual({ includeThoughts: true, thinkingLevel: "LOW" });
    expect(await googleThinking("gemini-custom", "low", "gemini-helium"))
        .toEqual({ includeThoughts: true, thinkingLevel: "LOW" });
  });

  it("preserves Google catalog compat flags (including tool call IDs) on gateway and direct routes",
      async () => {
    const messages: Message[] = [
      { role: "user", content: "check weather", timestamp: 0 },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "weather", arguments: { city: "SF" } }],
        api: "google-generative-ai",
        provider: "google",
        model: "gemini-helium",
        usage: zeroUsage(),
        stopReason: "toolUse",
        timestamp: 1,
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "weather",
        content: [{ type: "text", text: "sunny" }],
        isError: false,
        timestamp: 2,
      },
    ];
    const routes = [
      getModel(gatewayEnv, { provider: "google", model: "gemini-helium", apiToken: "" }, INITIATOR),
      getModel(env({ CF_AI_GATEWAY: undefined }),
          { provider: "google", model: "gemini-helium", apiToken: "direct-key" }, INITIATOR),
    ];
    for (const handle of routes) {
      expect(handle.model.compat).toMatchObject({
        thinkingConfig: "level",
        requiresToolCallId: true,
        supportsStrictMode: true,
      });
      let captured: unknown;
      const stream = handle.stream(handle.model, { messages }, {
        maxRetries: 0,
        onPayload: (payload) => {
          captured = payload;
          throw new Error("captured");
        },
      });
      expect((await stream.result()).errorMessage).toContain("captured");
      const contents = typeof captured === "object" && captured !== null && "contents" in captured
          ? captured.contents : undefined;
      expect(contents).toEqual(expect.arrayContaining([
        expect.objectContaining({
          parts: expect.arrayContaining([
            expect.objectContaining({ functionCall: expect.objectContaining({ id: "call-1" }) }),
          ]),
        }),
        expect.objectContaining({
          parts: expect.arrayContaining([
            expect.objectContaining({ functionResponse: expect.objectContaining({ id: "call-1" }) }),
          ]),
        }),
      ]));
    }
  });

  it.each([
    ["minimal", 1024], ["low", 2048], ["medium", 8192], ["high", 16384],
  ] as const)("gives a Gemini model that takes a budget one for level %s",
      async (level, thinkingBudget) => {
    expect(await googleThinking("gemini-2.5-flash", level))
        .toEqual({ includeThoughts: true, thinkingBudget });
  });

  it("gives a model billed to a connected user's gateway its level too", async () => {
    const handle = getModel(gatewayEnv, { ...INKLING, apiToken: "", reasoning: "high" }, INITIATOR,
        { userGateway: { accountId: "user-account-id", apiKey: "user-token" } });
    expect(JSON.parse((await captureRequest(handle)).body))
        .toEqual(completionsBody(INKLING, { reasoning_effort: "high" }));
  });

  it.each([
    ["an adaptive Claude", OPUS, "max_tokens"], ["Haiku", HAIKU, "max_tokens"],
    ["an OpenAI model", GPT, "max_output_tokens"], ["Inkling 2 Small", INKLING, "max_tokens"],
  ] as const)("sends %s the caller's response cap with a level as without",
      async (_, config, cap) => {
    expect((await parsed(config, { maxTokens: 32768 }))[cap]).toBe(32768);
    expect((await parsed({ ...config, reasoning: "high" }, { maxTokens: 32768 }))[cap])
        .toBe(32768);
  });

  // A quick call (a title, a compaction summary, a gadget's model binding) asks for no thinking
  // whatever the level.
  it.each([
    ["an adaptive Claude", OPUS], ["an adaptive Claude that can stop thinking", SONNET_5],
    ["Haiku", HAIKU], ["an OpenAI model", GPT], ["an OpenAI model that can stop", GPT_6_SOL],
    ["GLM 5.3", GLM_5_3], ["Gemma 4", GEMMA], ["DeepSeek V4.1 Flash", DEEPSEEK_FLASH],
  ])("sends %s the same quick request whatever level is set", async (_, config) => {
    const quick = await requestBody(config, { thinking: false });
    for (const level of ["off", "high", "max"] as const) {
      expect(await requestBody({ ...config, reasoning: level }, { thinking: false })).toBe(quick);
    }
  });

  it("disables Gemma 4's default thinking on quick requests", async () => {
    expect(await parsed(GEMMA, { thinking: false, cacheRetention: "none" })).toEqual(
        completionsBody(GEMMA, { chat_template_kwargs: { enable_thinking: false } }));
  });

  // The one exception: with a level set, Inkling 2 Small's descriptor has pi's level map, whose
  // "off" pi sends whenever it is given no effort.
  it("sends Inkling 2 Small its off effort on a quick request once a level is set", async () => {
    expect(await parsed(INKLING, { thinking: false })).toEqual(completionsBody(INKLING));
    expect(await parsed({ ...INKLING, reasoning: "high" }, { thinking: false }))
        .toEqual(completionsBody(INKLING, { reasoning_effort: "none" }));
  });

  it("gives a model reached directly no level", async () => {
    capturedRequests.length = 0;
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }),
        { ...GPT, apiToken: "direct-api-token", reasoning: "max" }, INITIATOR);
    expect(JSON.parse((await captureRequest(handle)).body))
        .toEqual(gptEffortBody(GPT, "medium"));
  });

  const LOW_TO_MAX = ["low", "medium", "high", "xhigh", "max"];
  const OFF_TO_HIGH = ["off", "minimal", "low", "medium", "high"];
  const INKLING_LEVELS = ["off", "minimal", "low", "medium", "high", "max"];
  it.each([
    ["anthropic", "claude-opus-5-5", LOW_TO_MAX],
    ["anthropic", "claude-sonnet-5-5", LOW_TO_MAX],
    ["anthropic", "claude-haiku-5-5", ["off", ...LOW_TO_MAX]],
    ["anthropic", "claude-fable-5-2", ["minimal", ...LOW_TO_MAX]],
    ["anthropic", "claude-fable-5-1", ["minimal", ...LOW_TO_MAX]],
    ["anthropic", "claude-opus-5", ["off", "minimal", ...LOW_TO_MAX]],
    ["anthropic", "claude-sonnet-5", ["off", "minimal", ...LOW_TO_MAX]],
    ["anthropic", "claude-haiku-4-5", OFF_TO_HIGH],
    ["openai", "gpt-6.2-sol", LOW_TO_MAX],
    ["openai", "gpt-6.1-sol", LOW_TO_MAX],
    ["openai", "gpt-6.3-astra", LOW_TO_MAX],
    ["openai", "gpt-6-astra", LOW_TO_MAX],
    ["openai", "gpt-6-sol", ["off", ...LOW_TO_MAX]],
    ["openai", "gpt-6.1-terra", ["off", ...LOW_TO_MAX]],
    ["openai", "gpt-6-luna", ["off", ...LOW_TO_MAX]],
    ["openai", "gpt-5.6-sol", ["off", ...LOW_TO_MAX]],
    ["openai", "gpt-5.6-luna", ["off", ...LOW_TO_MAX]],
    ["openai", "gpt-5.6-terra", ["off", ...LOW_TO_MAX]],
    ["google", "gemini-4-neon", ["low", "medium", "high", "xhigh"]],
    ["google", "gemini-3.6-flash", ["minimal", "low", "medium", "high"]],
    ["cloudflare", "@cf/google/gemma-4-26b-a4b-it", OFF_TO_HIGH],
    ["cloudflare", "@cf/thinkingmachines/inkling-2-small", INKLING_LEVELS],
    ["cloudflare", "@cf/deepseek-ai/deepseek-v4.1-flash-1214", ["off", "high", "max"]],
    ["cloudflare", "@cf/deepseek-ai/deepseek-v4.1-flash-1017", ["off", "high", "max"]],
    ["cloudflare", "@cf/zai-org/glm-5.3", ["low", "high", "max"]],
    // Models pi does not know: one that is assumed to reason takes the levels every such model
    // has, and a Workers AI one is assumed not to.
    ["anthropic", "claude-next", OFF_TO_HIGH],
    ["openai", "gpt-next", OFF_TO_HIGH],
    ["cloudflare", "@cf/test/next", []],
    ["cloudflare", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", []],
    // AI Gateway serves no such provider.
    ["ollama", "qwen3:8b", []],
  ] as const)("lists the levels %s model %s can be sent", (provider, model, levels) => {
    expect(gatewayReasoningLevels(provider, model)).toEqual(levels);
  });

  // What an agent's turn asks each catalog model for while no level is set.
  const BUILT_IN: [AiModelConfig["provider"], string, BuiltInReasoning][] = [
    ["anthropic", "claude-opus-5-5", "adaptive"],
    ["anthropic", "claude-sonnet-5-5", "adaptive"],
    ["anthropic", "claude-haiku-5-5", "adaptive"],
    ["anthropic", "claude-fable-5-2", "adaptive"],
    ["anthropic", "claude-fable-5-1", "adaptive"],
    ["anthropic", "claude-opus-5", "adaptive"],
    ["anthropic", "claude-sonnet-5", "adaptive"],
    ["anthropic", "claude-haiku-4-5", null],
    ["openai", "gpt-6.2-sol", "medium"],
    ["openai", "gpt-6.1-sol", "medium"],
    ["openai", "gpt-6-sol", "medium"],
    ["openai", "gpt-6.1-terra", "medium"],
    ["openai", "gpt-6-luna", "medium"],
    ["openai", "gpt-6.3-astra", "medium"],
    ["openai", "gpt-6-astra", "medium"],
    ["openai", "gpt-5.6-sol", "medium"],
    ["openai", "gpt-5.6-luna", "medium"],
    ["openai", "gpt-5.6-terra", "medium"],
    ["google", "gemini-4-neon", null],
    ["google", "gemini-3.6-flash", null],
    ["cloudflare", "@cf/deepseek-ai/deepseek-v4.1-flash-1214", null],
    ["cloudflare", "@cf/deepseek-ai/deepseek-v4.1-flash-1017", null],
    ["cloudflare", "@cf/zai-org/glm-5.3", null],
    ["cloudflare", "@cf/cloudflare/clef-2", null],
    ["cloudflare", "@cf/cloudflare/clef", null],
    ["cloudflare", "@cf/cloudflare/clef-flash", null],
    ["cloudflare-auto-router", "cloudflare/auto", null],
  ];
  it.each(BUILT_IN)("says what %s model %s is asked for while no level is set",
      (provider, model, builtIn) => {
    expect(gatewayBuiltInReasoning(provider, model)).toBe(builtIn);
  });

  it("says so for every model of the catalog", () => {
    const catalog = Object.entries(SUGGESTED_MODELS).flatMap(
        ([provider, models]) => Object.keys(models).map(model => `${provider} ${model}`));
    expect(BUILT_IN.map(([provider, model]) => `${provider} ${model}`).toSorted())
        .toEqual(catalog.toSorted());
  });

  it.each([
    // Models pi does not know. An Anthropic one is taken for a model that is not adaptive, and
    // an OpenAI one for a model that reasons.
    ["anthropic", "claude-next", undefined, null],
    ["anthropic", "claude-next", "claude-opus-5-5", "adaptive"],
    ["anthropic", "claude-next", "claude-haiku-4-5", null],
    // pi does not know this one either, so there is nothing to borrow.
    ["anthropic", "claude-next", "claude-nope", null],
    ["openai", "gpt-next", undefined, "medium"],
    ["openai", "gpt-next", "gpt-6.1-sol", "medium"],
    // pi marks GPT-4o as a model that does no reasoning, which it sends no effort.
    ["openai", "gpt-4o", undefined, null],
    ["openai", "gpt-next", "gpt-4o", null],
    ["cloudflare", "@cf/test/next", undefined, null],
    ["cloudflare", "@cf/test/next", "@cf/thinkingmachines/inkling-2-small", null],
    ["google", "gemini-next", undefined, null],
    ["google", "gemini-next", "gemini-3.6-flash", null],
    // A model pi knows borrows nothing.
    ["anthropic", "claude-haiku-4-5", "claude-opus-5-5", null],
    ["anthropic", "claude-opus-5-5", "claude-haiku-4-5", "adaptive"],
    // AI Gateway serves no such provider.
    ["ollama", "qwen3:8b", undefined, null],
  ] as const)("says what %s model %s behaving like %s is asked for while no level is set",
      (provider, model, behavesLike, builtIn) => {
    expect(gatewayBuiltInReasoning(provider, model, behavesLike)).toBe(builtIn);
  });

  // Every route getModel() has through an AI Gateway: the platform's over HTTPS and over the
  // Workers AI binding (whose requests the injected fetch takes), and a connected user's.
  const GATEWAY_ROUTES = [
    ["gateway.ai.cloudflare.com", gatewayEnv, {}],
    ["workers-binding.ai", env({
      CF_AI_GATEWAY_API_TOKEN: undefined, CF_AI_GATEWAY_PROVIDERS: "anthropic,openai,cloudflare",
      WORKERS_AI: {} as Ai,
    }), {}],
    ["gateway.ai.cloudflare.com", gatewayEnv,
      { userGateway: { accountId: "user-account-id", apiKey: "user-token" } }],
  ] as const;

  // The DeepSeek models are left out: they are asked for nothing, and pi's format for them then
  // turns thinking off (see their built-in requests above).
  it.each<[string, GatewayConfig, BuiltInReasoning]>([
    ["a Claude whose effort pi manages", OPUS, "adaptive"],
    ["an adaptive Claude", SONNET_5, "adaptive"],
    ["a model that behaves like an adaptive Claude",
      { provider: "anthropic", model: "claude-next", behavesLike: OPUS.model }, "adaptive"],
    ["Haiku", HAIKU, null],
    ["an Anthropic model pi does not know", { provider: "anthropic", model: "claude-next" }, null],
    ["an OpenAI model", GPT, "medium"],
    ["an OpenAI model pi does not know", { provider: "openai", model: "gpt-next" }, "medium"],
    ["an OpenAI model that does no reasoning", { provider: "openai", model: "gpt-4o" }, null],
    ["Inkling 2 Small", INKLING, null],
    ["a Workers AI model that does no reasoning", LLAMA, null],
  ])("sends %s what its built-in reasoning says, on every route", async (_, config, builtIn) => {
    expect(gatewayBuiltInReasoning(config.provider, config.model, config.behavesLike))
        .toBe(builtIn);
    for (const [host, gateway, routing] of GATEWAY_ROUTES) {
      capturedRequests.length = 0;
      const handle = getModel(gateway, { ...config, apiToken: "" }, INITIATOR, routing);
      expect(new URL(handle.model.baseUrl).host).toBe(host);
      const body = JSON.parse((await captureRequest(handle)).body) as Record<string, unknown>;
      expect(reasoningAsked(body)).toEqual(builtInRequest(builtIn));
    }
  });

  // pi leaves the effort out of a request to an OpenAI model that does no reasoning, so one
  // that is asked for none is sent the request it would be sent with an effort.
  it("sends an OpenAI model that does no reasoning a request with no effort", async () => {
    const gpt4o: GatewayConfig = { provider: "openai", model: "gpt-4o" };
    expect(await requestBody(gpt4o)).toBe(JSON.stringify(gptBody(gpt4o, {})));
  });

  // Google's requests go over HTTPS alone.
  it.each(["gemini-3.6-flash", "gemini-2.5-flash", "gemini-next"])(
      "sends Gemini model %s nothing, as its built-in reasoning says", async (model) => {
    expect(gatewayBuiltInReasoning("google", model)).toBeNull();
    expect(await googleThinking(model)).toBeUndefined();
  });

  it("knows a model by an entry of its own, under its own provider", () => {
    expect(isRuntimeModel("anthropic", "claude-opus-5-5")).toBe(true);
    expect(isRuntimeModel("openai", "claude-opus-5-5")).toBe(false);
    expect(isRuntimeModel("anthropic", "claude-next")).toBe(false);
    expect(isRuntimeModel("ollama", "qwen3:8b")).toBe(false);
    for (const inherited of ["constructor", "__proto__", "toString"]) {
      expect(isRuntimeModel("anthropic", inherited)).toBe(false);
    }
  });

  describe("for a model that behaves like another", () => {
    // An added model pi has no entry for, as GatewayModels.resolve() describes it.
    const NEXT: GatewayConfig =
        { provider: "anthropic", model: "claude-next", contextWindow: 500000 };
    const LIKE_OPUS: GatewayConfig = { ...NEXT, behavesLike: "claude-opus-5-5" };
    const budgetBody = (config: GatewayConfig, max_tokens: number, budget_tokens: number) =>
        claudeBody(config, max_tokens,
            { thinking: { type: "enabled", budget_tokens, display: "summarized" } });

    it("sends the level in the format of the model it borrows from", async () => {
      expect(await parsed({ ...LIKE_OPUS, reasoning: "medium" }))
          .toEqual({ ...opusBody("medium"), model: NEXT.model, max_tokens: 4096 });
      // Without the borrow, an Anthropic model pi does not know gets the budget format.
      expect(await parsed({ ...NEXT, reasoning: "medium" })).toEqual(budgetBody(NEXT, 4096, 3072));
    });

    it("borrows the built-in behaviour too", async () => {
      expect(await parsed(LIKE_OPUS))
          .toEqual({ ...opusBody("high"), model: NEXT.model, max_tokens: 4096 });
      expect(await parsed(NEXT)).toEqual(claudeBody(NEXT, 4096));
    });

    it("keeps its own name, cost and limits", () => {
      const { model } = getModel(gatewayEnv, { ...LIKE_OPUS, apiToken: "" }, INITIATOR);
      const opus = ANTHROPIC_MODELS["claude-opus-5-5"];
      expect(model).toMatchObject({
        id: "claude-next", name: "claude-next", contextWindow: 500000, maxTokens: 4096,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        compat: opus.compat, thinkingLevelMap: opus.thinkingLevelMap, input: opus.input,
      });
      expect(opus).toMatchObject({ name: "Claude Opus 5.5", maxTokens: 128000 });
      expect(opus.cost.input).toBeGreaterThan(0);
      expect(gatewayReasoningLevels("anthropic", "claude-next", "claude-opus-5-5"))
          .toEqual(LOW_TO_MAX);
    });

    // Gemini 3.6 Flash takes a level, where a Gemini model pi does not know is given a budget.
    it("is asked in the other model's format, which pi tells from a Gemini model's ID",
        async () => {
      expect(gatewayReasoningLevels("google", "gemini-next", "gemini-3.6-flash"))
          .toEqual(["minimal", "low", "medium", "high"]);
      expect(await googleThinking("gemini-next", "low", "gemini-3.6-flash"))
          .toEqual({ includeThoughts: true, thinkingLevel: "LOW" });
      expect(await googleThinking("gemini-next", "max", "gemini-3.6-flash"))
          .toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
      expect(await googleThinking("gemini-next", "low"))
          .toEqual({ includeThoughts: true, thinkingBudget: 2048 });
    });

    // A Workers AI model pi does not know is assumed to do no reasoning.
    it("borrows whether the model reasons at all", async () => {
      const next: GatewayConfig = { provider: "cloudflare", model: "@cf/test/next" };
      expect(await parsed({ ...next, reasoning: "high" })).toEqual(completionsBody(next));
      expect(await parsed({ ...next, behavesLike: INKLING.model, reasoning: "high" }))
          .toEqual(completionsBody(next, { reasoning_effort: "high" }));
      expect(gatewayReasoningLevels("cloudflare", next.model, INKLING.model))
          .toEqual(INKLING_LEVELS);
    });

    // pi lets Anthropic answer a Claude Fable 5 request with one of two other models.
    it("does not borrow the models that may answer in the other one's place", async () => {
      const fable = ANTHROPIC_MODELS["claude-fable-5"];
      expect(fable.compat?.allowedFallbackModels).not.toHaveLength(0);
      const config = { ...NEXT, behavesLike: fable.id };
      expect(await parsed(config)).not.toHaveProperty("fallbacks");
      const { model } = getModel(gatewayEnv, { ...config, apiToken: "" }, INITIATOR);
      const { allowedFallbackModels, ...flags } = fable.compat!;
      expect(model.compat).toEqual(flags);
    });

    it("is ignored by a model pi knows", async () => {
      const haiku = { ...HAIKU, behavesLike: "claude-opus-5-5", reasoning: "low" } as const;
      expect(await parsed(haiku)).toEqual(budgetBody(HAIKU, 64000, 2048));
      expect(gatewayReasoningLevels("anthropic", HAIKU.model, "claude-opus-5-5"))
          .toEqual(OFF_TO_HIGH);
    });

    it("is as good as absent when pi does not know the other model either", async () => {
      // A Workers AI model's ID is no Anthropic model's.
      for (const behavesLike of ["claude-nope", INKLING.model, "constructor"]) {
        expect(await parsed({ ...NEXT, behavesLike, reasoning: "medium" }))
            .toEqual(budgetBody(NEXT, 4096, 3072));
        expect(gatewayReasoningLevels("anthropic", "claude-next", behavesLike))
            .toEqual(OFF_TO_HIGH);
      }
    });
  });

  describe("for a model with stated capabilities", () => {
    // Added models pi has no entry for, as GatewayModels.resolve() describes them.
    const CLAUDE: GatewayConfig = { provider: "anthropic", model: "claude-next" };
    const GPT_NEXT: GatewayConfig = { provider: "openai", model: "gpt-next" };
    const KIMI_K3: GatewayConfig = { provider: "cloudflare", model: "@cf/moonshotai/kimi-k3" };
    const stating = (config: GatewayConfig, ...reasoningLevels: Level[]): GatewayConfig =>
        ({ ...config, capabilities: { reasoningLevels } });
    const levels = ({ provider, model, behavesLike, capabilities }: GatewayConfig) =>
        gatewayReasoningLevels(provider, model, behavesLike, capabilities);
    const builtIn = ({ provider, model, behavesLike, capabilities }: GatewayConfig) =>
        gatewayBuiltInReasoning(provider, model, behavesLike, capabilities);
    const input = (config: GatewayConfig) =>
        getModel(gatewayEnv, { ...config, apiToken: "" }, INITIATOR).model.input;

    it.each<[GatewayConfig["provider"], string, Level[]]>([
      ["anthropic", "claude-next", ["off", "high", "xhigh"]],
      ["anthropic", "claude-next", ["low", "max"]],
      ["openai", "gpt-next", ["off", "minimal", "xhigh", "max"]],
      ["google", "gemini-next", ["low", "high", "xhigh"]],
      ["cloudflare", "@cf/moonshotai/kimi-k3", ["off", "high"]],
      ["cloudflare", "cloudflare/auto", ["low", "high", "max"]],
    ])("lists the levels stated for %s model %s: %j", (provider, model, stated) => {
      expect(levels(stating({ provider, model }, ...stated))).toEqual(stated);
    });

    it("lists none for a model stated to do no reasoning, which is asked for none", async () => {
      for (const stated of [[], ["off"]] as Level[][]) {
        const gpt = stating(GPT_NEXT, ...stated);
        expect(levels(gpt)).toEqual([]);
        expect(builtIn(gpt)).toBeNull();
        expect(await parsed(gpt)).toEqual(gptBody(GPT_NEXT, {}));
        expect(await parsed({ ...gpt, reasoning: "high" })).toEqual(gptBody(GPT_NEXT, {}));
        // The statement comes ahead of the reasoning Inkling 2 Small would lend.
        const inklingLike = stating({ ...KIMI_K3, behavesLike: INKLING.model }, ...stated);
        expect(levels(inklingLike)).toEqual([]);
        expect(await parsed({ ...inklingLike, reasoning: "high" }))
            .toEqual(completionsBody(KIMI_K3));
      }
    });

    // Neither the adaptive thinking that Claude Sonnet 5 would lend is asked for, nor the effort
    // that pi manages for Claude Opus 5.5, which it has think on every request.
    it("asks a Claude stated to do no reasoning for no thinking, whatever it behaves like",
        async () => {
      for (const stated of [[], ["off"]] as Level[][]) {
        for (const behavesLike of [undefined, SONNET_5.model, OPUS.model]) {
          const claude = { ...CLAUDE, behavesLike };
          const config = stating(claude, ...stated);
          expect(levels(config)).toEqual([]);
          expect(builtIn(config)).toBeNull();
          expect(await parsed(config)).toEqual(claudeBody(CLAUDE, 4096));
          expect(await parsed({ ...config, reasoning: "high" })).toEqual(claudeBody(CLAUDE, 4096));
        }
      }
      // One stated to reason keeps the thinking it borrows.
      const reasoning = stating({ ...CLAUDE, behavesLike: SONNET_5.model }, "low", "max");
      expect(builtIn(reasoning)).toBe("adaptive");
      expect(reasoningAsked(await parsed(reasoning))).toEqual(builtInRequest("adaptive"));
      const managed = stating({ ...CLAUDE, behavesLike: OPUS.model }, "low", "max");
      expect(builtIn(managed)).toBe("adaptive");
      expect(await parsed(managed))
          .toEqual({ ...opusBody("high"), model: CLAUDE.model, max_tokens: 4096 });
      expect(await parsed({ ...managed, reasoning: "max" }))
          .toEqual({ ...opusBody("max"), model: CLAUDE.model, max_tokens: 4096 });
    });

    // While no level is set an OpenAI model is asked for "medium", or for the stated level that
    // a set "medium" would be clamped to.
    it.each<[Level[], Level]>([
      [["high"], "high"], [["high", "xhigh"], "high"], [["off", "minimal", "low"], "low"],
      [["medium"], "medium"], [["off", "low", "medium", "high"], "medium"],
    ])("asks an OpenAI model stated %j for effort %s while no level is set",
        async (stated, effort) => {
      const gpt = stating(GPT_NEXT, ...stated);
      expect(builtIn(gpt)).toBe(effort);
      expect(await parsed(gpt)).toEqual(gptEffortBody(GPT_NEXT, effort));
    });

    it("sends a Workers AI model a stated level as its effort, and none while no level is set",
        async () => {
      const k3 = stating(KIMI_K3, "off", "high");
      expect(await parsed({ ...k3, reasoning: "high" }))
          .toEqual(completionsBody(KIMI_K3, { reasoning_effort: "high" }));
      expect(await parsed(k3)).toEqual(completionsBody(KIMI_K3));
      // With no wire value to borrow, "off" is sent as Workers AI's own word for it: sent no
      // effort, the model would go on reasoning.
      expect(await parsed({ ...k3, reasoning: "off" }))
          .toEqual(completionsBody(KIMI_K3, { reasoning_effort: "none" }));
      expect(await parsed({ ...k3, reasoning: "high" }, { thinking: false }))
          .toEqual(completionsBody(KIMI_K3, { reasoning_effort: "none" }));
      // One stated to do no reasoning has none to stop.
      expect(await parsed({ ...stating(KIMI_K3, "off"), reasoning: "off" }))
          .toEqual(completionsBody(KIMI_K3));
    });

    // The next stated level up and, with none above, the highest.
    it.each([
      ["off", "low"], ["minimal", "low"], ["low", "low"], ["medium", "high"], ["high", "high"],
      ["xhigh", "max"], ["max", "max"],
    ] as const)("clamps level %s to stated effort %s", async (level, reasoning_effort) => {
      const auto = stating({ provider: "cloudflare", model: "cloudflare/auto" },
          "low", "high", "max");
      expect(await parsed({ ...auto, reasoning: level }))
          .toEqual(completionsBody(auto, { reasoning_effort }));
    });

    it("asks an OpenAI model for a stated level by its own name", async () => {
      const gpt = stating(GPT_NEXT, "off", "minimal", "xhigh", "max");
      for (const level of ["minimal", "xhigh", "max"] as const) {
        expect(await parsed({ ...gpt, reasoning: level })).toEqual(gptEffortBody(GPT_NEXT, level));
      }
      expect(await parsed({ ...gpt, reasoning: "low" })).toEqual(gptEffortBody(GPT_NEXT, "xhigh"));
      expect(await parsed({ ...gpt, reasoning: "off" }))
          .toEqual(gptBody(GPT_NEXT, { reasoning: { effort: "none" } }));
      // One that is not stated to stop reasoning is asked for its lowest level.
      expect(await parsed({ ...stating(GPT_NEXT, "high", "max"), reasoning: "off" }))
          .toEqual(gptEffortBody(GPT_NEXT, "high"));
    });

    it("gives an Anthropic model a stated level as a budget, or as the effort of the model " +
        "it behaves like", async () => {
      const budget = (budget_tokens: number) => claudeBody(CLAUDE, 4096,
          { thinking: { type: "enabled", budget_tokens, display: "summarized" } });
      const claude = stating(CLAUDE, "low", "max");
      expect(await parsed({ ...claude, reasoning: "max" })).toEqual(budget(3072));
      // It is not stated to stop thinking, so "off" is its lowest level.
      expect(await parsed({ ...claude, reasoning: "off" })).toEqual(budget(2048));

      const adaptive = (effort: string) => claudeBody(CLAUDE, 4096, {
        thinking: { type: "adaptive", display: "summarized" }, output_config: { effort },
      });
      const likeSonnet = { ...claude, behavesLike: SONNET_5.model };
      expect(await parsed({ ...likeSonnet, reasoning: "max" })).toEqual(adaptive("max"));
      expect(await parsed({ ...likeSonnet, reasoning: "xhigh" })).toEqual(adaptive("max"));
      expect(await parsed({ ...likeSonnet, reasoning: "off" })).toEqual(adaptive("low"));
    });

    // Gemini has no level above "high", which is what the two levels above it are sent as.
    it("asks a Gemini model for a stated level in the format the model takes", async () => {
      const stated = { reasoningLevels: ["low", "high", "xhigh"] as Level[] };
      const flash = "gemini-3.6-flash";
      expect(await googleThinking("gemini-next", "xhigh", flash, stated))
          .toEqual({ includeThoughts: true, thinkingLevel: "HIGH" });
      expect(await googleThinking("gemini-next", "off", flash, stated))
          .toEqual({ includeThoughts: true, thinkingLevel: "LOW" });
      // With no model to behave like, it is given a budget.
      expect(await googleThinking("gemini-next", "xhigh", undefined, stated))
          .toEqual({ includeThoughts: true, thinkingBudget: 16384 });
      expect(await googleThinking("gemini-next", "minimal", undefined, stated))
          .toEqual({ includeThoughts: true, thinkingBudget: 2048 });
    });

    it("comes ahead of what the model it behaves like lends", async () => {
      // Inkling 2 Small sends "off" as "none".
      const inklingLike: GatewayConfig = { ...KIMI_K3, behavesLike: INKLING.model };
      const stated = stating(inklingLike, "off", "low");
      expect(levels(inklingLike)).toEqual(INKLING_LEVELS);
      expect(levels(stated)).toEqual(["off", "low"]);
      expect(await parsed({ ...stated, reasoning: "low" }))
          .toEqual(completionsBody(KIMI_K3, { reasoning_effort: "low" }));
      expect(await parsed({ ...stated, reasoning: "max" }))
          .toEqual(completionsBody(KIMI_K3, { reasoning_effort: "low" }));
      // A stated level is sent as the other model's wire value for it, where it has one.
      expect(await parsed({ ...stated, reasoning: "off" }))
          .toEqual(completionsBody(KIMI_K3, { reasoning_effort: "none" }));

      // GLM 5.3 takes "low", "high" and "max", and no images.
      const glmLike: GatewayConfig = { ...KIMI_K3, behavesLike: GLM_5_3.model };
      expect(input(glmLike)).toEqual(["text"]);
      expect(input({ ...glmLike, capabilities: { imageInput: true } })).toEqual(["text", "image"]);
      // What is not stated is borrowed.
      expect(levels({ ...glmLike, capabilities: { imageInput: true } }))
          .toEqual(["low", "high", "max"]);
      expect(input(stating(inklingLike, "high"))).toEqual(["text", "image"]);
      expect(input({ ...inklingLike, capabilities: { imageInput: false } })).toEqual(["text"]);
    });

    it("says whether the model takes images, where the provider's default says otherwise", () => {
      expect(input(KIMI_K3)).toEqual(["text"]);
      expect(input({ ...KIMI_K3, capabilities: { imageInput: true } })).toEqual(["text", "image"]);
      for (const config of [CLAUDE, GPT_NEXT, { provider: "google", model: "gemini-next" }] as
          GatewayConfig[]) {
        expect(input(config), config.provider).toEqual(["text", "image"]);
        expect(input({ ...config, capabilities: { imageInput: false } }), config.provider)
            .toEqual(["text"]);
        // Stating the levels alone leaves the default.
        expect(input(stating(config, "high")), config.provider).toEqual(["text", "image"]);
      }
    });

    it("is ignored by a model pi knows", async () => {
      const capabilities = { imageInput: false, reasoningLevels: ["max"] as Level[] };
      expect(levels({ ...CLAUDE, capabilities })).toEqual(["max"]);
      expect(input({ ...CLAUDE, capabilities })).toEqual(["text"]);

      expect(levels({ ...HAIKU, capabilities })).toEqual(OFF_TO_HIGH);
      expect(input({ ...HAIKU, capabilities })).toEqual(["text", "image"]);
      expect(await parsed({ ...HAIKU, capabilities, reasoning: "low" })).toEqual(claudeBody(
          HAIKU, 64000,
          { thinking: { type: "enabled", budget_tokens: 2048, display: "summarized" } }));
    });
  });
});

describe("LanguageModelGatekeeper.startSession", () => {
  const MODEL_ID = "claude-opus-5-5";
  const DISABLED: Partial<AdminConfig> = { modelModes: { [MODEL_ID]: "disabled" } };
  const DISABLED_MESSAGE =
      'The "Claude Opus 5.5" model is disabled on this deployment by an administrator.';

  // The session of a binding minted for `config`, on a deployment whose admin config is `admin`.
  function startSession(config: AiModelConfig, admin: Partial<AdminConfig>,
                        overrides: Partial<Cloudflare.Env> = {}) {
    const getConfig = vi.fn(
        async () => serializeAdminConfig({ ...DEFAULT_ADMIN_CONFIG, ...admin }));
    const gatekeeper = Object.create(LanguageModelGatekeeper.prototype) as LanguageModelGatekeeper;
    Object.assign(gatekeeper, {
      env: env({ BLUEPRINTS: { get: getConfig } as unknown as KVNamespace, ...overrides }),
      ctx: { props: { displayName: "Model", config, initiator: GADGET_INITIATOR } },
    });
    // The binding implements no actions, so a session never touches its approval queue.
    return { session: gatekeeper.startSession(undefined as never), getConfig };
  }

  it("refuses a gateway model the admin disabled", async () => {
    const config = { provider: "anthropic" as const, model: MODEL_ID, apiToken: "" };
    await expect(startSession(config, DISABLED).session).rejects.toThrow(
        new Error(DISABLED_MESSAGE));
  });

  it.each([
    ["an enabled model", "anthropic", {}],
    ["a hidden model", "anthropic", { modelModes: { [MODEL_ID]: "hidden" } }],
    // A model a user added by hand on another provider, whose model name happens to match.
    ["the disabled model's ID under another provider", "openai", DISABLED],
  ] as const)("starts a session for %s", async (_, provider, admin) => {
    const binding = await startSession({ provider, model: MODEL_ID, apiToken: "" }, admin)
        .session;
    expect(binding.run).toBeTypeOf("function");
  });

  // A binding keeps the config its model resolved to when it was minted. Inkling 2 Small is the
  // model whose one-shot request differs once it has a level.
  it("asks for no reasoning level, whatever its model had when it was minted", async () => {
    const glm = {
      provider: "cloudflare" as const, model: "@cf/thinkingmachines/inkling-2-small", apiToken: "",
    };
    const sent = async (config: AiModelConfig) => {
      capturedRequests.length = 0;
      const binding = await startSession(
          config, {}, { CF_AI_GATEWAY_PROVIDERS: "cloudflare" }).session;
      await expect(binding.run({ prompt: "hello" })).rejects.toThrow();
      return capturedRequests[0].body;
    };
    vi.stubGlobal("fetch", fetchStub);
    try {
      expect(await sent({ ...glm, reasoning: "high" })).toBe(await sent(glm));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // The pool is the admin's spend policy, so a binding follows the current one, not its own.
  it("gives the Auto Router model the deployment's current pool", async () => {
    const minted: AiModelConfig = {
      provider: "cloudflare-auto-router", model: "cloudflare/auto", apiToken: "",
      autoRouterPool: { providers: ["anthropic", "openai"] },
    };
    const narrowed: Partial<AdminConfig> =
        { modelSettings: { "cloudflare/auto": { allowedModels: ["anthropic/*"] } } };
    vi.stubGlobal("fetch", fetchStub);
    try {
      capturedRequests.length = 0;
      const binding = await startSession(minted, narrowed,
          { CF_AI_GATEWAY_PROVIDERS: "anthropic,cloudflare-auto-router" }).session;
      await expect(binding.run({ prompt: "hello" })).rejects.toThrow();
      expect(capturedRequests[0].headers.get("cf-aig-allowed-models")).toBe("anthropic/*");
      expect(capturedRequests[0].headers.get("cf-aig-allowed-providers")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
    // Once the deployment stops offering it, the binding stops rather than run without a pool.
    await expect(startSession(minted, {}, { CF_AI_GATEWAY_PROVIDERS: "anthropic" }).session)
        .rejects.toThrow("The Auto Router model is no longer offered on this deployment.");
  });

  it("does not read the admin config outside AI Gateway mode", async () => {
    const { session, getConfig } = startSession(
        { provider: "anthropic", model: MODEL_ID, apiToken: "direct-api-token" },
        { ...DISABLED, userModelsEnabled: false }, { CF_AI_GATEWAY: undefined });
    expect((await session).run).toBeTypeOf("function");
    expect(getConfig).not.toHaveBeenCalled();
  });

  describe("where users' own models are concerned", () => {
    const ADDED = {
      provider: "anthropic" as const, id: "claude-test", name: "Claude Test", contextWindow: 1000,
    };
    const OFF: Partial<AdminConfig> = { userModelsEnabled: false, addedModels: [ADDED] };
    // Bindings for a model that is not the gateway's.
    const BINDINGS = [
      // No gateway model has the ID: a user added the model, or the admin added and removed it.
      ["a model the user added", "anthropic", "my-model"],
      ["a gateway model's ID under another provider", "openai", MODEL_ID],
      ["an added model's ID under another provider", "openai", ADDED.id],
    ] as const;

    it.each(BINDINGS)("starts a session for %s while users may add their own",
        async (_, provider, model) => {
      const binding = await startSession(
          { provider, model, apiToken: "" }, { addedModels: [ADDED] }).session;
      expect(binding.run).toBeTypeOf("function");
    });

    it.each(BINDINGS)("refuses %s once users may not", async (_, provider, model) => {
      await expect(startSession({ provider, model, apiToken: "" }, OFF).session).rejects.toThrow(
          new Error('The "Model" model can\'t be used: adding your own models is disabled on ' +
              "this deployment by an administrator."));
    });

    it.each([
      ["an enabled model", MODEL_ID, {}],
      ["a hidden model", MODEL_ID, { [MODEL_ID]: "hidden" }],
      ["a model the admin added", ADDED.id, {}],
      ["a hidden model the admin added", ADDED.id, { [ADDED.id]: "hidden" }],
    ] as const)("starts a session for %s of the gateway's once users may not",
        async (_, model, modelModes) => {
      const binding = await startSession(
          { provider: "anthropic", model, apiToken: "" }, { ...OFF, modelModes }).session;
      expect(binding.run).toBeTypeOf("function");
    });

    it("refuses a disabled gateway model as disabled once users may not", async () => {
      const config = { provider: "anthropic" as const, model: MODEL_ID, apiToken: "" };
      await expect(startSession(config, { ...OFF, ...DISABLED }).session)
          .rejects.toThrow(new Error(DISABLED_MESSAGE));
    });
  });
});

// A decision model binding is revoked as a language model binding is (see bindingConfig()).
describe("DecisionModelGatekeeper.startSession", () => {
  it("refuses a decision model the admin disabled", async () => {
    const admin = { ...DEFAULT_ADMIN_CONFIG, modelModes: { "@cf/cloudflare/clef": "disabled" } };
    const gatekeeper =
        Object.create(DecisionModelGatekeeper.prototype) as DecisionModelGatekeeper;
    Object.assign(gatekeeper, {
      env: env({
        CF_AI_GATEWAY_PROVIDERS: "cloudflare",
        BLUEPRINTS: { get: async () => serializeAdminConfig(admin) } as unknown as KVNamespace,
      }),
      ctx: { props: {
        displayName: "Clef",
        config: { provider: "cloudflare", model: "@cf/cloudflare/clef", apiToken: "" },
        initiator: GADGET_INITIATOR,
      } },
    });
    await expect(gatekeeper.startSession(undefined as never)).rejects.toThrow(new Error(
        'The "Clef (Workers AI)" model is disabled on this deployment by an administrator.'));
  });
});

describe("PDF attachment bridging", () => {
  beforeEach(() => {
    capturedRequests.length = 0;
  });

  // PDFs ride pi ImageContent parts (pi has no document part); every handle's onPayload hook
  // rewrites them into the provider's native document blocks (see chat-attachment-pdf.ts).
  // These tests drive the real pi adapters and assert on the outgoing request body.
  const PDF_PART = { type: "image" as const, data: "JVBERi0=", mimeType: "application/pdf" };
  const PNG_PART = { type: "image" as const, data: "iVBOR", mimeType: "image/png" };

  async function capturePdfRequest(handle: ModelHandle): Promise<unknown> {
    const stream = handle.stream(handle.model, {
      messages: [{
        role: "user",
        content: [{ type: "text", text: "Summarize the attached PDF." }, PDF_PART, PNG_PART],
        timestamp: 0,
      }],
    }, { fetch: fetchStub, maxRetries: 0 });
    const message = await stream.result();
    expect(message.stopReason).toBe("error");
    return JSON.parse(capturedRequests[0].body);
  }

  it("sends Anthropic PDFs as document blocks", async () => {
    const handle = getModel(env(), ANTHROPIC_CONFIG, INITIATOR);
    const body = await capturePdfRequest(handle) as
        { messages: { content: { type: string; source?: { media_type: string } }[] }[] };

    const blocks = body.messages[0].content;
    expect(blocks).toContainEqual(expect.objectContaining({
      type: "document",
      source: expect.objectContaining({ media_type: "application/pdf", data: "JVBERi0=" }),
    }));
    // A real image in the same message stays an image block.
    expect(blocks).toContainEqual(expect.objectContaining({
      type: "image",
      source: expect.objectContaining({ media_type: "image/png" }),
    }));
    expect(blocks.some((block) => block.source?.media_type === "application/pdf" &&
        block.type !== "document")).toBe(false);
  }, 15000);

  it("sends OpenAI PDFs as input_file parts", async () => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "openai",
      model: "gpt-5.2",
      apiToken: "direct-api-token",
    }, INITIATOR);
    expect(handle.model.api).toBe("openai-responses");
    const body = await capturePdfRequest(handle) as
        { input: { role?: string; content: { type: string; image_url?: string }[] }[] };

    const parts = body.input.find((item) => item.role === "user")!.content;
    expect(parts).toContainEqual({
      type: "input_file",
      filename: "attachment.pdf",
      file_data: "data:application/pdf;base64,JVBERi0=",
    });
    expect(parts).toContainEqual(expect.objectContaining({
      type: "input_image",
      image_url: "data:image/png;base64,iVBOR",
    }));
  }, 15000);
});

describe("Gemini function call signatures", () => {
  beforeEach(() => {
    capturedRequests.length = 0;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // Gemini 3 rejects a request whose current turn holds a function call without a thought
  // signature, which history replay's synthetic calls lack. pi's Google adapter refuses an injected
  // fetch, so the request is read from the global one.
  it("gives a call the model didn't make Google's stand-in, and keeps the model's own", async () => {
    vi.stubGlobal("fetch", fetchStub);
    const handle = getModel(env(), {
      provider: "google",
      model: "gemini-3.6-flash",
      apiToken: "ignored-in-gateway-mode",
    }, INITIATOR);
    // One step of a tool loop: the call, then its result.
    const step = (id: string, thoughtSignature?: string): [AssistantMessage, ToolResultMessage] => [{
      role: "assistant",
      content: [{
        type: "toolCall", id, name: "observeUserChanges", arguments: {},
        ...(thoughtSignature !== undefined && { thoughtSignature }),
      }],
      api: handle.model.api,
      provider: handle.model.provider,
      model: handle.model.id,
      usage: zeroUsage(),
      stopReason: "toolUse",
      timestamp: 0,
    }, {
      role: "toolResult",
      toolCallId: id,
      toolName: "observeUserChanges",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 0,
    }];
    const stream = handle.stream(handle.model, {
      messages: [
        { role: "user", content: "hello", timestamp: 0 },
        ...step("model-call", "c2lnbmF0dXJl"),
        ...step("synthetic_3"),
      ],
    }, { maxRetries: 0 });
    expect((await stream.result()).stopReason).toBe("error");

    const part = z.object({
      functionCall: z.object({}).optional(),
      thoughtSignature: z.string().optional(),
    });
    const body = z.object({ contents: z.array(z.object({ parts: z.array(part) })) })
        .parse(JSON.parse(capturedRequests[0].body));
    expect(body.contents.flatMap(content => content.parts)
        .filter(entry => entry.functionCall !== undefined)
        .map(entry => entry.thoughtSignature))
        .toEqual(["c2lnbmF0dXJl", "skip_thought_signature_validator"]);
  }, 15000);
});

describe("Tool-result images in provider requests", () => {
  beforeEach(() => {
    capturedRequests.length = 0;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // One step that read two images: two calls, each answered with a picture.
  const imageStep = (handle: ModelHandle): Message[] => [
    { role: "user", content: "look", timestamp: 0 },
    {
      role: "assistant",
      content: ["a", "b"].map(id => ({ type: "toolCall" as const, id, name: "readFile",
        arguments: { workpiece: "OUTPUTS", filename: `${id}.png` } })),
      api: handle.model.api,
      provider: handle.model.provider,
      model: handle.model.id,
      usage: zeroUsage(),
      stopReason: "toolUse",
      timestamp: 0,
    },
    ...["a", "b"].map((id): ToolResultMessage => ({
      role: "toolResult",
      toolCallId: id,
      toolName: "readFile",
      content: [{ type: "text", text: `${id}.png` }, { type: "image", data: "iVBOR", mimeType: "image/png" }],
      isError: false,
      timestamp: 0,
    })),
  ];

  // pi puts Gemini 2.5's tool-result images in user turns of their own, between the responses to
  // parallel calls, and Google rejects a batch of responses split that way. pi's Google adapter
  // refuses an injected fetch, so the request is read from the global one.
  it("keeps the responses to parallel calls together for Gemini", async () => {
    vi.stubGlobal("fetch", fetchStub);
    const handle = getModel(env(), { provider: "google", model: "gemini-2.5-pro", apiToken: "ignored" },
        INITIATOR);
    const stream = handle.stream(handle.model, { messages: imageStep(handle) }, { maxRetries: 0 });
    expect((await stream.result()).stopReason).toBe("error");
    const body = z.object({ contents: z.array(z.object({
      role: z.string(), parts: z.array(z.object({ functionResponse: z.object({}).optional(),
        inlineData: z.object({}).optional() }).passthrough()),
    })) }).parse(JSON.parse(capturedRequests[0].body));
    const responseTurns = body.contents.filter(turn => turn.parts.some(part => part.functionResponse));
    expect(responseTurns).toHaveLength(1);
    expect(responseTurns[0].parts.filter(part => part.functionResponse)).toHaveLength(2);
    // The images follow, in the order of their calls.
    expect(body.contents.flatMap(turn => turn.parts).filter(part => part.inlineData)).toHaveLength(2);
  }, 15000);
});

describe("Tool-call arguments", () => {
  beforeEach(() => {
    capturedRequests.length = 0;
  });

  // A model can emit half of a surrogate pair in its arguments, and every later request resends
  // them; Anthropic rejects a body holding one.
  it("reach the provider well-formed", async () => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      apiToken: "direct-api-token",
    }, INITIATOR);
    const stream = handle.stream(handle.model, {
      messages: [{ role: "user", content: "hello", timestamp: 0 }, {
        role: "assistant",
        content: [{ type: "toolCall", id: "call_1", name: "editFile", arguments: { replacement: "'\ud83d'" } }],
        api: handle.model.api,
        provider: handle.model.provider,
        model: handle.model.id,
        usage: zeroUsage(),
        stopReason: "toolUse",
        timestamp: 0,
      }],
    }, { fetch: fetchStub, maxRetries: 0 });
    expect((await stream.result()).stopReason).toBe("error");

    // Compared JSON-encoded: a lone surrogate in a failure report breaks the vitest pool's WebSocket.
    expect(JSON.stringify(JSON.parse(capturedRequests[0].body).messages[1].content[0].input))
        .toBe(JSON.stringify({ replacement: "'\uFFFD'" }));
  });
});

// Counts the cache breakpoints in an Anthropic request body.
const breakpointCount = (body: string) => body.split(`"cache_control"`).length - 1;

// The lifetime of each cache breakpoint in an Anthropic request body, in prompt order: tools,
// system blocks, then messages.
function breakpointTtls(body: string): string[] {
  const blocks = z.object({ cache_control: z.object({ ttl: z.string().optional() }).optional() });
  const request = z.object({
    tools: z.array(blocks).default([]),
    system: z.array(blocks).default([]),
    messages: z.array(z.object({ content: z.union([z.string(), z.array(blocks)]) })),
  }).parse(JSON.parse(body));
  return [
    ...request.tools,
    ...request.system,
    ...request.messages.flatMap(message => typeof message.content === "string" ? [] : message.content),
  ].flatMap(block => block.cache_control ? [block.cache_control.ttl ?? "5m"] : []);
}

describe("System prompt cache blocks", () => {
  // The agent's leading system message: shared text as its content, project-specific text as a
  // section (see runAgentPass). Every handle's onPayload hook splits pi's single system block
  // there (see system-prompt-blocks.ts). These tests drive the real pi adapters and compare the
  // outgoing request with one whose prompt is the same text as plain content.
  const STATIC_TEXT = "Shared instructions.";
  const RENDERED_TEXT = `${STATIC_TEXT}\n\nThis workspace's gadgets.`;
  const TOOL = { name: "lookUp", description: "Looks something up.", parameters: Type.Object({}) };

  async function captureBody(
      handle: ModelHandle, sections: boolean,
      options: NonNullable<Parameters<ModelHandle["stream"]>[2]> = {}): Promise<string> {
    capturedRequests.length = 0;
    const stream = handle.stream(handle.model, {
      messages: [
        sections
            ? {
                role: "system", content: STATIC_TEXT,
                sections: { environment: "This workspace's gadgets." }, toolsAdded: [TOOL],
                timestamp: 0,
              }
            : { role: "system", content: RENDERED_TEXT, toolsAdded: [TOOL], timestamp: 0 },
        { role: "user", content: "hello", timestamp: 0 },
      ],
    }, { fetch: fetchStub, maxRetries: 0, ...options });
    const message = await stream.result();
    expect(message.stopReason).toBe("error");
    return capturedRequests[0].body;
  }

  // An OAuth token makes pi put an identity block (with its own breakpoint) before the prompt.
  it.each(["direct-api-token", "sk-ant-oat01-direct"])(
      "moves Anthropic's system breakpoint after the static text, with token %s",
      async (apiToken) => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "anthropic", model: "claude-sonnet-4-5", apiToken,
    }, INITIATOR);
    const split = await captureBody(handle, true);
    const unsplit = await captureBody(handle, false);

    const { system: unsplitSystem } = JSON.parse(unsplit);
    expect(unsplitSystem.at(-1)).toMatchObject({ text: RENDERED_TEXT });
    const forAnHour = { type: "ephemeral", ttl: "1h" };
    expect(JSON.parse(split).system).toEqual([
      ...unsplitSystem.slice(0, -1).map((block: object) => ({ ...block, cache_control: forAnHour })),
      { type: "text", text: STATIC_TEXT, cache_control: forAnHour },
      { type: "text", text: RENDERED_TEXT.slice(STATIC_TEXT.length) },
    ]);
    expect(breakpointCount(split)).toBe(breakpointCount(unsplit));
    // The head is kept for an hour and the chat's messages for 5 minutes. Anthropic rejects a
    // 1-hour breakpoint after a 5-minute one.
    expect(breakpointTtls(split)).toEqual(["1h", ...unsplitSystem.map(() => "1h"), "5m"]);
  }, 15000);

  function openAiHandle(model: string): ModelHandle {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }), {
      provider: "openai", model, apiToken: "direct-api-token",
    }, INITIATOR);
    expect(handle.model.api).toBe("openai-responses");
    return handle;
  }

  // A request's instructions: pi declares a model's tools ahead of them in an additional_tools
  // item, where the model takes one.
  const instructions = (body: string) => (JSON.parse(body).input as { type?: string }[])
      .find(item => item.type !== "additional_tools");

  it("puts an OpenAI GPT-5.6+ breakpoint after the static text", async () => {
    const handle = openAiHandle("gpt-6-luna");
    const split = await captureBody(handle, true);
    // The breakpoint caches the tools ahead of the instructions too.
    expect(JSON.parse(split).input[0]).toMatchObject({ type: "additional_tools" });
    expect(instructions(split)).toEqual({
      role: "developer",
      content: [
        { type: "input_text", text: STATIC_TEXT, prompt_cache_breakpoint: { mode: "explicit" } },
        { type: "input_text", text: RENDERED_TEXT.slice(STATIC_TEXT.length) },
      ],
    });
  }, 15000);

  it.each([
    { name: "models before GPT-5.6", model: "gpt-5.2", options: {} },
    { name: "requests with caching off", model: "gpt-6-luna", options: { cacheRetention: "none" } },
  ] as const)("leaves the OpenAI prompt whole for $name", async ({ model, options }) => {
    const handle = openAiHandle(model);
    const split = await captureBody(handle, true, options);
    expect(instructions(split)).toMatchObject({ content: RENDERED_TEXT });
    expect(split).toBe(await captureBody(handle, false, options));
  }, 15000);

  // A chat's handle, whose affinity pi sends as the prompt cache key.
  const chatHandle = (model: string) => getModel(env({ CF_AI_GATEWAY: undefined }),
      { provider: "openai", model, apiToken: "direct-api-token" }, INITIATOR,
      { sessionAffinity: "chat-7" });

  it("drops the chat's prompt cache key from a split GPT-5.6 request", async () => {
    expect(JSON.parse(await captureBody(chatHandle("gpt-6-luna"), true)))
        .not.toHaveProperty("prompt_cache_key");
  }, 15000);

  it.each([
    { name: "a request with no project block, like compaction", model: "gpt-6-luna",
      sections: false },
    { name: "models before GPT-5.6, which route by it", model: "gpt-5.2", sections: true },
  ])("keeps the chat's prompt cache key on $name", async ({ model, sections }) => {
    const body = JSON.parse(await captureBody(chatHandle(model), sections));
    expect(body.prompt_cache_key).toBe("chat-7");
  }, 15000);
});

describe("Resending a request to keep its cache", () => {
  beforeEach(() => {
    capturedRequests.length = 0;
  });

  // A stream of server-sent events, each named by its type as Anthropic and OpenAI name theirs,
  // logged by AI Gateway as `log-1`.
  const events = (sent: Record<string, unknown>[]) => new Response(
      sent.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream", "cf-aig-log-id": "log-1" } });

  // Answers every request to a 100k-token prompt with an empty reply in the API's own format, 90k
  // of the prompt read from the cache unless Anthropic caches none of it. Anthropic's reply counts
  // 5k tokens, which a resend doesn't send again.
  const answering = ({ cached = true } = {}) => (async (input: RequestInfo | URL,
                                                        init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    capturedRequests.push({ url: request.url, headers: request.headers, body: await request.text() });
    const { pathname } = new URL(request.url);
    if (pathname.endsWith("/messages")) {
      return events([
        { type: "message_start", message: {
          id: "message", type: "message", role: "assistant", model: "claude", content: [],
          stop_reason: null, stop_sequence: null,
          usage: cached ? {
            input_tokens: 10, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 9_990,
            output_tokens: 1,
          } : { input_tokens: 100_000, output_tokens: 1 },
        } },
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 5_000 } },
        { type: "message_stop" },
      ]);
    }
    if (pathname.endsWith("/responses")) {
      return events([{ type: "response.completed", response: {
        id: "response", status: "completed", output: [],
        usage: {
          input_tokens: 100_000, output_tokens: 1, total_tokens: 100_001,
          input_tokens_details: { cached_tokens: 90_000 },
        },
      } }]);
    }
    return new Response(`data: ${JSON.stringify({
      id: "completion", object: "chat.completion.chunk", created: 0, model: "model",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 100_000, completion_tokens: 1, total_tokens: 100_001,
        prompt_tokens_details: { cached_tokens: 90_000 },
      },
    })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

  // An agent turn's request: a split system prompt whose static text and tools come to about 10k
  // tokens, and a user message.
  async function send(handle: ModelHandle,
                      options: NonNullable<Parameters<ModelHandle["stream"]>[2]> = {}) {
    const message = await handle.stream(handle.model, {
      messages: [
        {
          role: "system", content: "Shared instructions. ".repeat(1_900),
          sections: { environment: "This workspace's gadgets." },
          toolsAdded: [{ name: "lookUp", description: "Looks up.", parameters: Type.Object({}) }],
          timestamp: 0,
        },
        { role: "user", content: "hello", timestamp: 0 },
      ],
    }, { fetch: answering(), maxRetries: 0, ...options }).result();
    expect(message.stopReason).toBe("stop");
  }

  // A captured request's headers, less the ones that differ between a request and its resend.
  const sharedHeaders = ({ headers }: CapturedRequest) => Object.fromEntries(
      [...headers].filter(([name]) =>
          !["content-length", "cf-aig-metadata", "cf-aig-skip-cache"].includes(name)));

  it("resends an Anthropic request as sent, with a one-token cap, marked and logged in the gateway",
      async () => {
    const handle = getModel(env(), { provider: "anthropic", model: "claude-opus-5-5", apiToken: "" },
        INITIATOR, {
          sessionAffinity: "chat-7",
          metadata: { source: "chat", gadgetId: "gadget-123", chatId: 7 },
        });
    await send(handle);
    expect(handle.aiGatewayLogRoute).toBeDefined();
    await expect(handle.lastRequest?.resend()).resolves.toMatchObject({
      usage: { cacheRead: 90_000 },
      aiGatewayLogId: "log-1",
      aiGatewayLogRoute: handle.aiGatewayLogRoute,
    });

    const [sent, resent] = capturedRequests;
    expect(resent.url).toBe(sent.url);
    expect(JSON.parse(resent.body)).toEqual({ ...JSON.parse(sent.body), max_tokens: 1 });
    expect(sharedHeaders(resent)).toEqual(sharedHeaders(sent));
    expect(JSON.parse(resent.headers.get("cf-aig-metadata")!)).toEqual({
      user: "user-123", source: "cache-warm", gadgetId: "gadget-123", chatId: 7,
    });
    expect(resent.headers.get("cf-aig-skip-cache")).toBe("true");
    expect(sent.headers.get("cf-aig-skip-cache")).toBeNull();
    expect(handle.lastRequest?.cacheLifetime).toBe(5 * 60_000);
  }, 15000);

  it("resends a GPT-5.6+ request as sent, with the smallest output cap", async () => {
    const handle = getModel(env({ CF_AI_GATEWAY: undefined }),
        { provider: "openai", model: "gpt-6-luna", apiToken: "direct-api-token" }, INITIATOR,
        { sessionAffinity: "chat-7" });
    await send(handle);
    await expect(handle.lastRequest?.resend())
        .resolves.toMatchObject({ usage: { cacheRead: 90_000 } });

    const [sent, resent] = capturedRequests;
    expect(JSON.parse(resent.body)).toEqual({ ...JSON.parse(sent.body), max_output_tokens: 16 });
    expect(sharedHeaders(resent)).toEqual(sharedHeaders(sent));
    expect(handle.lastRequest?.cacheLifetime).toBe(30 * 60_000);
  }, 15000);

  it("prices a resend as a read of the whole prompt and a one-token answer, and a miss as a " +
      "write of the chat's own part", async () => {
    const handle = getModel(env(), { provider: "anthropic", model: "claude-opus-5-5", apiToken: "" },
        INITIATOR);
    await send(handle);

    const { cacheRead, cacheWrite, output } = handle.model.cost;
    expect(handle.lastRequest?.resendCost).toBeCloseTo((100_000 * cacheRead + output) / 1e6, 8);
    // The tools and static system text, about 10k tokens, are cached apart from the chat's part.
    const ownTokens = handle.lastRequest!.expiryCost / ((cacheWrite - cacheRead) / 1e6);
    expect(ownTokens).toBeGreaterThan(89_900);
    expect(ownTokens).toBeLessThan(90_100);
  }, 15000);

  it.each([
    { name: "a Claude given a thinking budget, which must stay below the cap",
      config: { provider: "anthropic", model: "claude-haiku-4-5", reasoning: "high" } },
    { name: "OpenAI models before GPT-5.6, whose cache has no set lifetime",
      config: { provider: "openai", model: "gpt-5.2" } },
    { name: "Workers AI", config: { provider: "cloudflare", model: WORKERS_AI_CONFIG.model } },
  ] as const)("keeps no request to resend for $name", async ({ config }) => {
    const handle = getModel(env({ CF_AI_GATEWAY_PROVIDERS: "anthropic,openai,cloudflare" }),
        { ...config, apiToken: "" }, INITIATOR);
    await send(handle);
    expect(handle.lastRequest).toBeUndefined();
  }, 15000);

  it("keeps no request that the provider didn't cache, or that the handle sent with caching off",
      async () => {
    const handle = getModel(env(), ANTHROPIC_CONFIG, INITIATOR);
    await send(handle);
    expect(handle.lastRequest).toBeDefined();
    await send(handle, { cacheRetention: "none" });
    expect(handle.lastRequest).toBeUndefined();

    // As for a prompt below the model's minimum.
    await send(handle, { fetch: answering({ cached: false }) });
    expect(handle.lastRequest).toBeUndefined();
  }, 15000);
});

// An env whose platform gateway rides a Workers AI binding answering with `run`.
function bindingRunEnv(run: (...args: unknown[]) => Promise<unknown>): Cloudflare.Env {
  return env({
    CF_AI_GATEWAY_API_TOKEN: undefined,
    CF_AI_GATEWAY_PROVIDERS: "cloudflare",
    WORKERS_AI: { run } as unknown as Ai,
  });
}

describe("getDecisionModel routing", () => {
  const CLEF_CONFIG: AiModelConfig = {
    provider: "cloudflare",
    model: "@cf/cloudflare/clef",
    apiToken: "user-token",
    accountId: "user-account-id",
  };
  const CONTEXT: ClassifierContext = {
    state: { message: "My order never arrived." },
    questions: {
      refund: {
        type: "bool",
        instructions: "Does the customer want their money back?",
        criteria: { true: "Asks for a refund", false: "Asks for something else" },
      },
    },
  };
  // Workers AI's wire format calls `bool` questions and answers `noul`.
  const WIRE_INPUT = {
    state: CONTEXT.state,
    questions: { refund: { ...CONTEXT.questions.refund, type: "noul" } },
  };
  // Clef's result carries no Jev-style run record.
  const CLEF_RESULT = {
    model: "clef",
    answers: { refund: { type: "noul", noul: 0.9 } },
    usage: { input_tokens: 152, output_tokens: 0 },
  };
  const ANSWERS = { refund: { type: "bool", probability: 0.9 } };
  const METADATA_CONTEXT = { source: "model-binding" as const, gadgetId: "gadget-789" };
  const GATEWAY_METADATA = {
    user: "owner-456", source: "model-binding", gadgetId: "gadget-789", automated: true,
  };

  // The direct route and the HTTPS gateway route both reach the network through the global fetch.
  function stubGatewayFetch(respond: () => Response) {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      capturedRequests.push({ url: request.url, headers: request.headers, body: await request.text() });
      return respond();
    });
  }
  beforeEach(() => {
    capturedRequests.length = 0;
    stubGatewayFetch(() => Response.json({ success: true, result: CLEF_RESULT }));
  });
  afterEach(() => vi.unstubAllGlobals());

  // Every decision model in the catalog must be one pi can run.
  const decisionModelIds = Object.entries(SUGGESTED_MODELS.cloudflare)
      .filter(([, model]) => model.kind === "decision").map(([id]) => id);

  it.each(decisionModelIds)("decides with %s directly, with the config's own credentials",
      async (model) => {
    const decide = getDecisionModel(env({ CF_AI_GATEWAY: undefined }), { ...CLEF_CONFIG, model },
        INITIATOR);

    expect((await decide(CONTEXT)).answers).toEqual(ANSWERS);
    expect(capturedRequests).toHaveLength(1);
    const [request] = capturedRequests;
    expect(request.url).toBe("https://api.cloudflare.com/client/v4/accounts/user-account-id/ai/run");
    expect(request.headers.get("authorization")).toBe("Bearer user-token");
    expect([...request.headers.keys()].filter(name => name.startsWith("cf-aig-"))).toEqual([]);
    expect(JSON.parse(request.body)).toEqual({ model, input: WIRE_INPUT });
  });

  it("decides through the platform gateway over HTTPS with the gateway token", async () => {
    // The gateway passes Workers AI's bare result through, as the binding's run() returns it.
    stubGatewayFetch(() => Response.json(CLEF_RESULT));
    const decide = getDecisionModel(env(), CLEF_CONFIG, GADGET_INITIATOR, METADATA_CONTEXT);

    expect((await decide(CONTEXT)).answers).toEqual(ANSWERS);
    const [request] = capturedRequests;
    expect(request.url).toBe("https://gateway.ai.cloudflare.com/v1/gateway-account-id/" +
        "platform-gateway/workers-ai/run/@cf/cloudflare/clef");
    // An `authorization` header would be forwarded to Workers AI as the credential, in place of
    // the one the gateway supplies.
    expect(request.headers.has("authorization")).toBe(false);
    expect(request.headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
    expect(JSON.parse(request.headers.get("cf-aig-metadata")!)).toEqual(GATEWAY_METADATA);
    expect(JSON.parse(request.body)).toEqual(WIRE_INPUT);
  });

  it("reports a gateway refusal as an error result", async () => {
    stubGatewayFetch(() => Response.json(
        { success: false, errors: [{ message: "Authentication error" }] }, { status: 401 }));
    const decide = getDecisionModel(env(), CLEF_CONFIG, GADGET_INITIATOR, METADATA_CONTEXT);

    expect(await decide(CONTEXT)).toMatchObject({
      stopReason: "error",
      errorMessage: expect.stringContaining("Authentication error"),
    });
  });

  describe("over the Workers AI binding", () => {
    it("decides through the platform gateway with the binding's run()", async () => {
      const runs: unknown[][] = [];
      const decide = getDecisionModel(bindingRunEnv(async (...args) => {
        runs.push(args);
        return CLEF_RESULT;
      }), CLEF_CONFIG, GADGET_INITIATOR, METADATA_CONTEXT);

      expect((await decide(CONTEXT)).answers).toEqual(ANSWERS);
      expect(runs).toEqual([[
        "@cf/cloudflare/clef", WIRE_INPUT,
        { gateway: { id: "platform-gateway", metadata: GATEWAY_METADATA } },
      ]]);
      expect(capturedRequests).toEqual([]);
    });

    it("reports a failed run() as an error result", async () => {
      const decide = getDecisionModel(bindingRunEnv(async () => {
        throw new Error("3040: Capacity temporarily exceeded");
      }), CLEF_CONFIG, GADGET_INITIATOR, METADATA_CONTEXT);

      expect(await decide(CONTEXT)).toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining("Capacity temporarily exceeded"),
      });
    });

    it("forwards images through the binding and isolates overlapping concurrent calls", async () => {
      const IMAGE_A = { type: "image" as const, data: "iVBORw0KAAA=", mimeType: "image/png" };
      const IMAGE_B = { type: "image" as const, data: "/9j/4AAB", mimeType: "image/jpeg" };
      const captured: { model: unknown; input: unknown }[] = [];
      const secondEntered = Promise.withResolvers<void>();
      let firstAttempts = 0;
      const decide = getDecisionModel(bindingRunEnv(async (model, input) => {
        captured.push({ model, input });
        const state = typeof input === "object" && input !== null && "state" in input
            ? input.state : undefined;
        const id = typeof state === "object" && state !== null && "id" in state
            ? state.id : undefined;
        if (id === "first") {
          firstAttempts++;
          if (firstAttempts === 1) {
            // Wait until the second call's onPayload + run() have executed, then force a retry so
            // any shared bareInput capture would send the second call's payload on attempt 2.
            await secondEntered.promise;
            throw Object.assign(new Error("transient 500"), {
              status: 500,
              headers: new Headers({ "retry-after-ms": "1" }),
            });
          }
          return {
            model: "clef-2",
            answers: { refund: { type: "noul", noul: 0.9 } },
            usage: { input_tokens: 200, output_tokens: 0 },
          };
        }
        secondEntered.resolve();
        return {
          model: "clef-2",
          answers: { refund: { type: "noul", noul: 0.1 } },
          usage: { input_tokens: 200, output_tokens: 0 },
        };
      }), { ...CLEF_CONFIG, model: "@cf/cloudflare/clef-2" }, GADGET_INITIATOR, METADATA_CONTEXT);

      // Start both calls synchronously so their onPayload hooks overlap before either resolves.
      const [firstResult, secondResult] = await Promise.all([
        decide({ ...CONTEXT, state: { id: "first" }, images: [IMAGE_A] }),
        decide({ ...CONTEXT, state: { id: "second" }, images: [IMAGE_B] }),
      ]);

      expect(firstAttempts).toBe(2);
      expect(firstResult.answers).toEqual({ refund: { type: "bool", probability: 0.9 } });
      expect(secondResult.answers).toEqual({ refund: { type: "bool", probability: 0.1 } });
      const firstInput = {
        ...WIRE_INPUT,
        state: { id: "first" },
        images: ["data:image/png;base64,iVBORw0KAAA="],
      };
      const secondInput = {
        ...WIRE_INPUT,
        state: { id: "second" },
        images: ["data:image/jpeg;base64,/9j/4AAB"],
      };
      expect(captured).toEqual([
        { model: "@cf/cloudflare/clef-2", input: firstInput },
        { model: "@cf/cloudflare/clef-2", input: secondInput },
        { model: "@cf/cloudflare/clef-2", input: firstInput },
      ]);
    });
  });

  it("forwards images through direct REST and HTTPS gateway without re-wrapping", async () => {
    const IMAGE = { type: "image" as const, data: "iVBORw0KAAA=", mimeType: "image/png" };
    const IMAGE_CONTEXT = { ...CONTEXT, images: [IMAGE] };
    const EXPECTED_INPUT = { ...WIRE_INPUT, images: ["data:image/png;base64,iVBORw0KAAA="] };

    const direct = getDecisionModel(
        env({ CF_AI_GATEWAY: undefined }),
        { ...CLEF_CONFIG, model: "@cf/cloudflare/clef-2" }, INITIATOR);
    expect((await direct(IMAGE_CONTEXT)).answers).toEqual(ANSWERS);
    expect(JSON.parse(capturedRequests[0].body)).toEqual({
      model: "@cf/cloudflare/clef-2",
      input: EXPECTED_INPUT,
    });

    capturedRequests.length = 0;
    stubGatewayFetch(() => Response.json(CLEF_RESULT));
    const https = getDecisionModel(
        env(), { ...CLEF_CONFIG, model: "@cf/cloudflare/clef-2" }, GADGET_INITIATOR, METADATA_CONTEXT);
    expect((await https(IMAGE_CONTEXT)).answers).toEqual(ANSWERS);
    expect(capturedRequests[0].url).toBe("https://gateway.ai.cloudflare.com/v1/gateway-account-id/" +
        "platform-gateway/workers-ai/run/@cf/cloudflare/clef-2");
    expect(capturedRequests[0].headers.has("authorization")).toBe(false);
    expect(JSON.parse(capturedRequests[0].body)).toEqual(EXPECTED_INPUT);
  });
});

async function openDirectDecisionBinding(model: string) {
  const gatekeeper =
      Object.create(DecisionModelGatekeeper.prototype) as DecisionModelGatekeeper;
  Object.assign(gatekeeper, {
    env: env({ CF_AI_GATEWAY: undefined }),
    ctx: { props: {
      displayName: model,
      config: {
        provider: "cloudflare" as const,
        model,
        accountId: "user-account-id",
        apiToken: "user-token",
      },
      initiator: GADGET_INITIATOR,
    } },
  });
  return await gatekeeper.startSession(undefined as never);
}

describe("DecisionModelBinding.decide images", () => {
  const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x01]);
  const JPEG_BYTES = new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0, 0x02]);
  const WEBP_BYTES = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x03,
  ]);
  const QUESTIONS = {
    containsChart: {
      type: "bool" as const,
      instructions: "Does the first image contain a chart?",
      criteria: { true: "Shows a chart", false: "Does not show a chart" },
    },
  };
  const CLEF_RESULT = {
    model: "clef-2",
    answers: { containsChart: { type: "noul", noul: 0.85 } },
    usage: { input_tokens: 300, output_tokens: 0 },
  };

  beforeEach(() => {
    capturedRequests.length = 0;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      capturedRequests.push({
        url: request.url, headers: request.headers, body: await request.text(),
      });
      return Response.json({ success: true, result: CLEF_RESULT });
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("treats omitted and empty images identically as text-only", async () => {
    const binding = await openDirectDecisionBinding("@cf/cloudflare/clef-2");
    await binding.decide({ state: { title: "a" }, questions: QUESTIONS });
    await binding.decide({ state: { title: "b" }, questions: QUESTIONS, images: [] });

    expect(capturedRequests).toHaveLength(2);
    expect(JSON.parse(capturedRequests[0].body).input.images).toBeUndefined();
    expect(JSON.parse(capturedRequests[1].body).input.images).toBeUndefined();
  });

  it("sniffs PNG, JPEG, and WebP in order and encodes only the Uint8Array view", async () => {
    const binding = await openDirectDecisionBinding("@cf/cloudflare/clef-2");
    const padded = new Uint8Array(WEBP_BYTES.length + 4);
    padded.fill(0xAA);
    padded.set(WEBP_BYTES, 2);
    const webpView = padded.subarray(2, 2 + WEBP_BYTES.length);

    const answers = await binding.decide({
      state: { note: "compare" },
      questions: QUESTIONS,
      images: [PNG_BYTES, JPEG_BYTES, webpView],
    });

    expect(answers).toEqual({ containsChart: { type: "bool", probability: 0.85 } });
    expect(JSON.parse(capturedRequests[0].body).input).toEqual({
      state: { note: "compare" },
      questions: { containsChart: { ...QUESTIONS.containsChart, type: "noul" } },
      images: [
        `data:image/png;base64,${PNG_BYTES.toBase64()}`,
        `data:image/jpeg;base64,${JPEG_BYTES.toBase64()}`,
        `data:image/webp;base64,${WEBP_BYTES.toBase64()}`,
      ],
    });
  });

  it("rejects empty or unsupported images with their index before calling fetch", async () => {
    const binding = await openDirectDecisionBinding("@cf/cloudflare/clef-2");
    await expect(binding.decide({
      state: {},
      questions: QUESTIONS,
      images: [PNG_BYTES, new Uint8Array(0)],
    })).rejects.toThrow(/index 1.*empty/i);

    await expect(binding.decide({
      state: {},
      questions: QUESTIONS,
      images: [PNG_BYTES, new TextEncoder().encode("GIF89a")],
    })).rejects.toThrow(/index 1.*PNG, JPEG, or WebP/i);

    expect(capturedRequests).toHaveLength(0);
  });

  it("enforces the per-call decoded image byte budget before calling fetch", async () => {
    const binding = await openDirectDecisionBinding("@cf/cloudflare/clef-2");
    const halfPlusOne = new Uint8Array(MAX_DECISION_IMAGES_TOTAL_BYTES / 2 + 1);
    halfPlusOne.set(PNG_BYTES);

    await expect(binding.decide({
      state: {},
      questions: QUESTIONS,
      images: [halfPlusOne, halfPlusOne],
    })).rejects.toThrow(/8 MiB/);
    expect(capturedRequests).toHaveLength(0);
  });

  it("enforces per-model image count limits from pi's catalog before calling fetch", async () => {
    const fiveImages = [PNG_BYTES, PNG_BYTES, PNG_BYTES, PNG_BYTES, PNG_BYTES];
    const clef1 = await openDirectDecisionBinding("@cf/cloudflare/clef");
    await expect(clef1.decide({
      state: {},
      questions: QUESTIONS,
      images: fiveImages,
    })).rejects.toThrow(/at most 4.*got 5/);
    expect(capturedRequests).toHaveLength(0);

    const clef2 = await openDirectDecisionBinding("@cf/cloudflare/clef-2");
    await clef2.decide({
      state: {},
      questions: QUESTIONS,
      images: fiveImages,
    });
    expect(capturedRequests).toHaveLength(1);
    expect(JSON.parse(capturedRequests[0].body).input.images).toHaveLength(5);
  });
});
