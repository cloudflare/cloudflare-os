import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EvalModel } from "./config.js";
import type { LocalModelAccess } from "./target.js";

type CapturedConfig = {
  account_id?: string;
  ai?: { binding: string; remote?: boolean };
  vars?: Record<string, string>;
};

type StartOptions = {
  patchWorkshop?: (config: CapturedConfig) => void;
};

const fakes = vi.hoisted(() => {
  const configs: CapturedConfig[] = [];
  const session = { workspaceId: "workspace", close: vi.fn(() => Promise.resolve()) };
  return {
    configs,
    session,
    openSession: vi.fn(() => Promise.resolve(session)),
    server: {
      close: vi.fn(() => Promise.resolve()),
      getLogs: vi.fn((): { message: string }[] => []),
    },
  };
});

vi.mock("@gadgets/integration-tests/agent-session", () => ({
  openAgentSession: fakes.openSession,
}));

vi.mock("@gadgets/integration-tests/harness", () => ({
  startHarness: vi.fn((options: StartOptions) => {
    const config: CapturedConfig = {};
    options.patchWorkshop?.(config);
    fakes.configs.push(config);
    return Promise.resolve({
      url: new URL("http://127.0.0.1:8787"),
      server: fakes.server,
    });
  }),
}));

import {
  closeLocalEvalRuntimes, evalNetworkInterceptor, openLocalEvalTarget, runtimesStillRunning,
} from "./target.js";

const realFetch = globalThis.fetch;

beforeEach(() => {
  fakes.configs.splice(0);
  fakes.openSession.mockImplementation(() => Promise.resolve(fakes.session));
  fakes.session.close.mockImplementation(() => Promise.resolve());
  fakes.server.close.mockImplementation(() => Promise.resolve());
  globalThis.fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 })));
});

afterEach(async () => {
  fakes.server.close.mockImplementation(() => Promise.resolve());
  await closeLocalEvalRuntimes();
  globalThis.fetch = realFetch;
  vi.clearAllMocks();
});

const WORKERS_AI_MODEL: EvalModel = { provider: "cloudflare", model: "@cf/zai-org/glm-5.3" };
const GEMINI: EvalModel = { provider: "google", model: "gemini-3.6-flash" };
const CLAUDE: EvalModel = { provider: "anthropic", model: "claude-sonnet-5" };
const DIRECT: LocalModelAccess = { kind: "direct", accountId: "account-id", apiToken: "token" };
const BINDING: LocalModelAccess = {
  kind: "gateway", gateway: "gateway", accountId: "account-id", transport: "binding",
};
const BINDING_WITH_TOKEN: LocalModelAccess = { ...BINDING, apiToken: "token" };
const HTTPS: LocalModelAccess = {
  kind: "gateway", gateway: "gateway", accountId: "account-id", transport: "https",
  apiToken: "token",
};

const DIRECT_INFERENCE_URL =
    "https://api.cloudflare.com/client/v4/accounts/account-id/ai/v1/chat/completions";
const WORKERS_AI_INFERENCE_URL =
    "https://gateway.ai.cloudflare.com/v1/account-id/gateway/workers-ai/v1/chat/completions";
const GEMINI_INFERENCE_URL =
    "https://gateway.ai.cloudflare.com/v1/account-id/gateway/google-ai-studio/v1beta/models/gemini-3.6-flash:streamGenerateContent";
const CLAUDE_INFERENCE_URL =
    "https://gateway.ai.cloudflare.com/v1/account-id/gateway/anthropic/v1/messages";
const COST_LOG_URL =
    "https://api.cloudflare.com/client/v4/accounts/account-id/ai-gateway/gateways/gateway/logs/log-id";

/** Statuses the Workshop would see for `urls` with the filter for `access` and `models` installed. */
async function egress(
    access: LocalModelAccess, models: EvalModel[], urls: string[]): Promise<number[]> {
  const network = evalNetworkInterceptor(access, models);
  network.install();
  try {
    const statuses: number[] = [];
    for (const url of urls) {
      const method = url.includes("/logs/") ? "GET" : "POST";
      statuses.push((await fetch(url, { method })).status);
    }
    return statuses;
  } finally {
    network.uninstall();
  }
}

it("allows the direct Workers AI route", async () => {
  expect(await egress(DIRECT, [WORKERS_AI_MODEL], [DIRECT_INFERENCE_URL])).toEqual([204]);
});

it("allows AI Gateway inference and cost-log routes over HTTPS", async () => {
  expect(await egress(HTTPS, [WORKERS_AI_MODEL], [WORKERS_AI_INFERENCE_URL, COST_LOG_URL]))
    .toEqual([204, 204]);
  expect(await egress(HTTPS, [GEMINI], [GEMINI_INFERENCE_URL, COST_LOG_URL]))
    .toEqual([204, 204]);
});

it("keeps HTTPS model routes closed in binding mode, with or without a token", async () => {
  const urls = [GEMINI_INFERENCE_URL, WORKERS_AI_INFERENCE_URL, COST_LOG_URL];
  expect(await egress(BINDING, [GEMINI, WORKERS_AI_MODEL], urls)).toEqual([403, 403, 403]);
  expect(await egress(BINDING_WITH_TOKEN, [GEMINI, WORKERS_AI_MODEL], urls))
    .toEqual([403, 403, 403]);
});

it("scopes HTTPS inference to the gateway routes of the models in the matrix", async () => {
  const urls = [CLAUDE_INFERENCE_URL, WORKERS_AI_INFERENCE_URL, GEMINI_INFERENCE_URL];
  expect(await egress(HTTPS, [CLAUDE], urls)).toEqual([204, 403, 403]);
  expect(await egress(HTTPS, [CLAUDE, WORKERS_AI_MODEL], urls)).toEqual([204, 204, 403]);
  expect(await egress(HTTPS, [CLAUDE, WORKERS_AI_MODEL, GEMINI], urls)).toEqual([204, 204, 204]);
});

it("returns a deterministic denial for every other route, loopback included", async () => {
  expect(await egress(DIRECT, [WORKERS_AI_MODEL], [
    "https://example.com/collect",
    "https://api.cloudflare.com/client/v4/accounts/account-id/ai/v1anything",
    "http://127.0.0.1:9999/admin",
  ])).toEqual([403, 403, 403]);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

async function open(access: LocalModelAccess, model: EvalModel = WORKERS_AI_MODEL): Promise<void> {
  const opened = await openLocalEvalTarget(access, model, 25);
  await opened[Symbol.asyncDispose]();
}

it("configures the Workshop for HTTPS gateway access", async () => {
  await open(HTTPS);
  expect(fakes.configs).toEqual([{
    vars: {
      CF_AI_GATEWAY: "gateway",
      CF_AI_GATEWAY_ACCOUNT_ID: "account-id",
      CF_AI_GATEWAY_API_TOKEN: "token",
      CF_AI_GATEWAY_PROVIDERS: "cloudflare",
      CF_AI_GATEWAY_USE_BINDING: "false",
    },
  }]);
});

it("configures the Workshop for the binding transport, retaining any token", async () => {
  await open(BINDING_WITH_TOKEN, GEMINI);
  expect(fakes.configs).toEqual([{
    account_id: "account-id",
    ai: { binding: "WORKERS_AI", remote: true },
    vars: {
      CF_AI_GATEWAY: "gateway",
      CF_AI_GATEWAY_ACCOUNT_ID: "account-id",
      CF_AI_GATEWAY_API_TOKEN: "token",
      CF_AI_GATEWAY_PROVIDERS: "google",
      CF_AI_GATEWAY_USE_BINDING: "true",
    },
  }]);
});

it("leaves the Workshop config alone for direct access", async () => {
  await open(DIRECT);
  expect(fakes.configs).toEqual([{}]);
});

it("gives a model's concurrent trials one Workshop with a session each", async () => {
  const first = { ...fakes.session, close: vi.fn(() => Promise.resolve()) };
  const second = { ...fakes.session, close: vi.fn(() => Promise.resolve()) };
  fakes.openSession.mockResolvedValueOnce(first).mockResolvedValueOnce(second);

  const [opened] = await Promise.all([
    openLocalEvalTarget(DIRECT, WORKERS_AI_MODEL, 25),
    openLocalEvalTarget(DIRECT, WORKERS_AI_MODEL, 25),
  ]);
  await opened[Symbol.asyncDispose]();

  expect(fakes.configs).toHaveLength(1);
  expect(first.close).toHaveBeenCalledOnce();
  expect(second.close).not.toHaveBeenCalled();
  expect(fakes.server.close).not.toHaveBeenCalled();
  await closeLocalEvalRuntimes();
  expect(fakes.server.close).toHaveBeenCalledOnce();
});

/** A log line as the Workshop's logger prints it, for a failure whose error reads `error`. */
function logged(workspaceId: string, event: string, statusCode: number | undefined, error: string)
    : { message: string } {
  return { message: `{ gadgetId: '${workspaceId}', chatId: 0, event: '${event}', ` +
    `statusCode: ${statusCode}, error: '${error}', errorStack: '${error}\\n    at runAgentPass' }` };
}

// Trials of one model share a Workshop, and so its log. A trial's result is uploaded, and an
// error's text can be a provider's response body.
it("lists a trial's own compaction failures by event, status and the Workshop's own words", async () => {
  fakes.openSession
    .mockResolvedValueOnce({ ...fakes.session, workspaceId: "workspace-a" })
    .mockResolvedValueOnce({ ...fakes.session, workspaceId: "workspace-b" });
  const [first, second] = await Promise.all([
    openLocalEvalTarget(DIRECT, WORKERS_AI_MODEL, 25),
    openLocalEvalTarget(DIRECT, WORKERS_AI_MODEL, 25),
  ]);
  fakes.server.getLogs.mockReturnValue([
    logged("workspace-a", "agent.compaction.failed", 400,
        `Error: 400 {"error":{"message":"PROVIDER-BODY"}}`),
    logged("workspace-a", "agent.compaction.failed", undefined,
        "Error: Compaction produced no summary (stop reason tool_use)."),
    logged("workspace-b", "agent.compaction.earlier.messages.failed", undefined,
        "Error: PROVIDER-BODY"),
    // A provider's text that holds the Workshop's sentence, or a status, supplies neither.
    logged("workspace-b", "agent.compaction.failed", 400,
        `Error: 400 {"message":"Compaction produced no summary (stop reason PROVIDER)."}`),
    logged("workspace-b", "agent.compaction.failed", undefined,
        "Error: upstream said statusCode: 500"),
    // A stream that opened with 200 and then failed: its status says nothing of why.
    logged("workspace-a", "agent.compaction.failed", 200, "Error: PROVIDER-BODY"),
    logged("workspace-a", "agent.compaction.started", undefined, ""),
    logged("workspace-a", "agent.run.finished", undefined, ""),
    // Another workspace's failure whose error mentions workspace-a, and an unrelated event whose
    // error quotes a compaction failure event name, must not be attributed to workspace-a.
    logged("workspace-b", "agent.compaction.failed", 500,
        "Error: upstream error mentioning 'workspace-a'"),
    logged("workspace-a", "agent.run.failed", 500,
        "Error: saw 'agent.compaction.failed' in upstream message"),
  ]);

  expect(first.compactionFailures()).toEqual([
    "agent.compaction.failed (HTTP 400)",
    "agent.compaction.failed: Compaction produced no summary (stop reason tool_use).",
    "agent.compaction.failed",
  ]);
  expect(second.compactionFailures()).toEqual([
    "agent.compaction.earlier.messages.failed",
    "agent.compaction.failed (HTTP 400)",
    "agent.compaction.failed",
    "agent.compaction.failed (HTTP 500)",
  ]);
});

it("keeps counting a Workshop that failed to stop", async () => {
  const before = runtimesStillRunning();
  await open(DIRECT);
  fakes.server.close.mockRejectedValueOnce(new Error("workerd failed to terminate"));

  await expect(closeLocalEvalRuntimes()).rejects.toThrow("workerd failed to terminate");
  expect(runtimesStillRunning()).toBe(before + 1);
});
