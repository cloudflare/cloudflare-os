import { afterAll, beforeAll, expect, it } from "vitest";
import { ADMIN_USERNAME, startHarness, type Harness } from "../src/harness.js";
import { SCRIPTED_MODEL_ID, scriptedChatCompletions } from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  connect, nextUsernames, signUp, stubFor, waitFor, waitForIdleChat, WorkpieceRecorder,
} from "../src/rpc-client.js";

const GATEWAY_BASE = "https://gateway.ai.cloudflare.com/v1/gateway-account-id/platform-gateway";
const ANTHROPIC_URL = `${GATEWAY_BASE}/anthropic/v1/messages`;
const LOG_BASE = "https://api.cloudflare.com/client/v4/accounts/gateway-account-id/" +
    "ai-gateway/gateways/platform-gateway/logs/";

const WORKSPACE_SVG =
  '<svg viewBox="0 0 64 60">' +
  '<g id="back"><rect x="8" y="8" width="48" height="44" rx="12"/></g>' +
  '<g id="front"><rect x="12" y="18" width="40" height="34" rx="10"/></g>' +
  '<g id="marks"><circle cx="32" cy="35" r="5"/></g>' +
  "</svg>";

const GADGET_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
  '<rect x="3" y="3" width="18" height="18" rx="4"/>' +
  '<line x1="8" y1="8" x2="8" y2="14"/>' +
  '<line x1="12" y1="8" x2="12" y2="12"/>' +
  '<line x1="16" y1="8" x2="16" y2="16"/>' +
  "</svg>";

function anthropicSse(text: string, logId: string): Response {
  const chunks = [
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
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 80 },
    },
    { type: "message_stop" },
  ];
  const body = chunks.map(ev => `event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`).join("");
  return new Response(body, {
    headers: { "content-type": "text/event-stream", "cf-aig-log-id": logId },
  });
}

const model = scriptedChatCompletions([
  {
    toolCalls: [{
      id: "call-create-gadget",
      name: "createGadget",
      arguments: { title: "Release Tracker", bindingName: "RELEASE_TRACKER", icon: "kanban" },
    }],
  },
  { text: "Built the release tracker." },
  { text: "Fallback workspace reply." },
]);

type CapturedAnthropicCall = {
  url: string;
  auth: string | null;
  collectLogPayload: string | null;
  metadata: Record<string, unknown> | null;
  body: Record<string, unknown>;
};

const anthropicCalls: CapturedAnthropicCall[] = [];
let chatLogReads = 0;
let iconLogReads = 0;
let fallbackIconLogReads = 0;

const network = new NetworkInterceptor({
  handlers: [async (url, method, headers, request) => {
    if (method === "GET" && url.href.startsWith(LOG_BASE)) {
      const logId = url.href.slice(LOG_BASE.length);
      if (logId === "chat-log") {
        chatLogReads++;
        return Response.json({ success: true, result: { cost: 1.25 } });
      }
      if (logId === "icon-log") {
        iconLogReads++;
        return Response.json({ success: true, result: { cost: 9.99 } });
      }
      if (logId === "fallback-icon-log") {
        fallbackIconLogReads++;
        return Response.json({ success: true, result: { cost: 0.5 } });
      }
    }

    if (method === "POST" && `${url.origin}${url.pathname}` === ANTHROPIC_URL) {
      const body = await request.json() as Record<string, unknown>;
      const rawMeta = headers.get("cf-aig-metadata");
      const metadata = rawMeta ? JSON.parse(rawMeta) as Record<string, unknown> : null;
      anthropicCalls.push({
        url: url.href,
        auth: headers.get("cf-aig-authorization"),
        collectLogPayload: headers.get("cf-aig-collect-log-payload"),
        metadata,
        body,
      });
      const svg = metadata?.source === "gadget-icon" ? GADGET_SVG : WORKSPACE_SVG;
      return anthropicSse(svg, "icon-log");
    }

    const rawMeta = headers.get("cf-aig-metadata");
    const parsedMeta: unknown = rawMeta ? JSON.parse(rawMeta) : null;
    const source = typeof parsedMeta === "object" && parsedMeta !== null && "source" in parsedMeta &&
        typeof parsedMeta.source === "string"
      ? parsedMeta.source
      : undefined;
    const response = await model.handler(url, method, headers, request);
    if (!response) return null;
    const logId = source === "chat"
        ? "chat-log"
        : source === "workspace-icon" || source === "gadget-icon"
            ? "fallback-icon-log"
            : undefined;
    return new Response(response.body, {
      status: response.status,
      headers: {
        ...Object.fromEntries(response.headers),
        ...(logId ? { "cf-aig-log-id": logId } : {}),
      },
    });
  }],
});

let harness: Harness;

beforeAll(async () => {
  network.install();
  harness = await startHarness({
    gatekeepers: [],
    patchWorkshop: config => {
      config.vars = {
        ...config.vars,
        CF_AI_GATEWAY: "platform-gateway",
        CF_AI_GATEWAY_ACCOUNT_ID: "gateway-account-id",
        CF_AI_GATEWAY_API_TOKEN: "read-run-token",
        CF_AI_GATEWAY_USE_BINDING: "false",
        CF_AI_GATEWAY_PROVIDERS: "anthropic,cloudflare",
      };
    },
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

it("routes workspace and gadget icons through FAST_QUALITY_MODEL on the platform gateway without billing the chat, and falls back when disabled", async () => {
  using publicApi = connect(harness.url);
  using ownerApi = await signUp(publicApi, nextUsernames("iconrouting")[0]!);
  using ws = await ownerApi.newWorkspace();
  const { id: wsId } = await ws.getMetadata();

  const workpieces = new WorkpieceRecorder();
  using workpiecesStub = stubFor(workpieces);
  using _workpiecesLease = await ws.subscribeToWorkpieces(workpiecesStub);

  const chatId = await ws.newChat("Track quarterly releases", SCRIPTED_MODEL_ID, "auto", {
    drawCustomIcon: true,
  });
  await waitForIdleChat(ws, chatId);

  const listed = await waitFor("custom workspace icon", async () => {
    const found = (await ownerApi.listWorkspaces()).find(w => w.id === wsId);
    return found?.look?.shape === "custom" && found.look.custom ? found : null;
  });
  expect(listed.look?.custom?.layers).toHaveLength(2);

  const gadget = await waitFor("custom gadget icon", async () => {
    const found = [...workpieces.summaries.values()].find(
        g => g.type === "gadget" && g.title === "Release Tracker");
    return found?.type === "gadget" && found.look?.icon === "custom" && found.look.custom?.paths.length
      ? found : null;
  });
  expect(gadget.look?.custom?.paths).toHaveLength(4);

  // Both icons went to Anthropic claude-sonnet-5-5 at low effort on the platform gateway, not the
  // chat's Workers AI model.
  expect(anthropicCalls).toHaveLength(2);
  expect(anthropicCalls.map(c => c.metadata?.source).toSorted()).toEqual([
    "gadget-icon",
    "workspace-icon",
  ]);
  for (const call of anthropicCalls) {
    expect(call.auth).toBe("Bearer read-run-token");
    expect(call.collectLogPayload).toBe("false");
    expect(call.body.model).toBe("claude-sonnet-5-5");
    expect(call.body.thinking).toMatchObject({ type: "adaptive" });
    expect(call.body.output_config).toEqual({ effort: "low" });
    expect(call.body.messages).toContainEqual(expect.objectContaining({
      role: "system",
      output_config: { effort: "low" },
    }));
  }
  expect(model.auxiliaryRequests.filter(
      r => r.kind === "workspace-icon" || r.kind === "gadget-icon")).toHaveLength(0);

  // Only the two chat-turn model calls ($1.25 each) were billed; icon logs were never read.
  await waitFor("chat cost settled", async () =>
    (await ws.listChats()).find(c => c.id === chatId)?.totalCost === 2.5 || null);
  expect((await ws.getMetadata()).totalCost).toBe(2.5);
  expect(chatLogReads).toBe(2);
  expect(iconLogReads).toBe(0);

  // When an admin disables claude-sonnet-5-5, icon draws fall back cleanly to the turn's model.
  using adminPublic = connect(harness.url);
  using adminUser = await signUp(adminPublic, ADMIN_USERNAME);
  using admin = await adminUser.getAdminApi();
  if (!admin) throw new Error("Admin API unavailable");
  await admin.setGatewayModelMode("claude-sonnet-5-5", "disabled");

  using fallbackWs = await ownerApi.newWorkspace();
  const { id: fallbackWsId } = await fallbackWs.getMetadata();
  const fallbackChatId = await fallbackWs.newChat("Fallback sourdough log", SCRIPTED_MODEL_ID, "auto", {
    drawCustomIcon: true,
  });
  await waitForIdleChat(fallbackWs, fallbackChatId);

  await waitFor("fallback workspace icon", async () => {
    const found = (await ownerApi.listWorkspaces()).find(w => w.id === fallbackWsId);
    return found?.look?.shape === "custom" && found.look.custom ? found : null;
  });
  // No additional Anthropic call was made; the draw fell back to Workers AI and billed normally.
  expect(anthropicCalls).toHaveLength(2);
  expect(model.auxiliaryRequests.filter(r => r.kind === "workspace-icon")).toHaveLength(1);
  await waitFor("fallback workspace cost includes chat + fallback icon", async () =>
    (await fallbackWs.getMetadata()).totalCost === 1.75 || null);
  expect(fallbackIconLogReads).toBe(1);
});
