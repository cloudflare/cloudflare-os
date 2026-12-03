import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RpcStub } from "capnweb";
import {
  openAgentSession, type AgentSessionOptions, type Connection, type WorkshopAgentSession,
} from "@gadgets/integration-tests/agent-session";
import {
  ADMIN_USERNAME, startHarness, TEST_GATEKEEPER_BINDING, TEST_GATEKEEPER_DIR, TEST_VENDOR_ID,
  type Harness, type WorkerConfig,
} from "@gadgets/integration-tests/harness";
import { NetworkInterceptor } from "@gadgets/integration-tests/network-interceptor";
import { connect, signUp } from "@gadgets/integration-tests/rpc-client";
import type {
  AiModelProvider, ChatMessageOptions, GatewayModelSettings,
} from "@gadgets/workshop-shared/api";
import type { ContextApi } from "../../gatekeeper-context/src/context-types.js";
import type { EvalModel } from "./config.js";
import { linkedThings, type EvalSkill, type EvalTurn } from "./task.js";

// The Skills library, the real Context gatekeeper, which a turn's `skills` write to. It is optional
// and lists no connectable resources, so a user who never turns it on doesn't see it.
const SKILLS_VENDOR_ID = "context";
const SKILLS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../gatekeeper-context");

/**
 * Gateway access uses one of the backend's two AiGatewayConfig transports. With
 * CF_AI_GATEWAY_USE_BINDING unset, a CF_AI_GATEWAY_API_TOKEN selects HTTPS and its absence selects
 * the Workers AI binding; the flag overrides that choice either way, and "true" keeps any token
 * available for providers whose inference cannot ride the binding. Direct access is Workers AI's
 * own REST endpoint.
 */
export type LocalModelAccess = {
  kind: "gateway";
  gateway: string;
  accountId: string;
  transport: "binding";
  apiToken?: string;
} | {
  kind: "gateway";
  gateway: string;
  accountId: string;
  transport: "https";
  apiToken: string;
} | {
  kind: "direct";
  accountId: string;
  apiToken: string;
};

type GatewayAccess = Extract<LocalModelAccess, { kind: "gateway" }>;

const GATEWAY_COST_ACCOUNTING_TIMEOUT_MS = 10_000;

/** The gateway route each provider's inference is addressed through (see gatewayNativeModel). */
const GATEWAY_ROUTES: Readonly<Partial<Record<AiModelProvider, string>>> = {
  cloudflare: "workers-ai",
  anthropic: "anthropic",
  openai: "openai",
  google: "google-ai-studio",
};

// The events with which agent.ts logs a compaction that failed, and one that could not keep the
// messages it summarized as files.
const COMPACTION_FAILURE_EVENTS =
    ["agent.compaction.failed", "agent.compaction.earlier.messages.failed"];
// The two things agent.ts itself says of a compaction that got no summary, where the logged
// error's text begins with one. Any other error's text can be a provider's response body, which
// a trial's uploaded result must not hold, and such a body can quote either sentence.
const WORKSHOP_REASON =
    /^Compaction produced (?:no summary \(stop reason \w+\)|an empty summary)\./;

export type LocalEvalTarget = AsyncDisposable & {
  session: WorkshopAgentSession;
  /**
   * Each time the Workshop logged that a compaction in the session's workspace failed, or could
   * not keep the messages it summarized as files: the event, with the HTTP status of a refused
   * request or what the Workshop itself said of the failure. The chat records neither, so the
   * log alone says why. The error's own text is left out (see WORKSHOP_REASON).
   */
  compactionFailures(): string[];
};

// Workshops started and not yet confirmed stopped, whether still running or refusing to shut down.
// Such a workerd may still run model-authored code whose requests route through this process's
// fetch, so the egress filter must outlive it (see defineTaskEval).
let unconfirmedRuntimes = 0;

/** How many eval runtimes this process has started and not confirmed stopped. */
export function runtimesStillRunning(): number {
  return unconfirmedRuntimes;
}

function value(environment: NodeJS.ProcessEnv, key: string): string | undefined {
  const candidate = environment[key]?.trim();
  return candidate === "" ? undefined : candidate;
}

/** Resolve the model transport used by the local Workshop. */
export function resolveModelAccess(
    environment: NodeJS.ProcessEnv = process.env): LocalModelAccess {
  const gateway = value(environment, "CF_AI_GATEWAY");
  const gatewayAccountId = value(environment, "CF_AI_GATEWAY_ACCOUNT_ID");
  const gatewayApiToken = value(environment, "CF_AI_GATEWAY_API_TOKEN");
  // Normalized like the backend, so a stray " False " opts out rather than reading as unset.
  const useBinding = value(environment, "CF_AI_GATEWAY_USE_BINDING")?.toLowerCase();
  if (gateway !== undefined || gatewayAccountId !== undefined || gatewayApiToken !== undefined ||
      useBinding !== undefined) {
    if (gateway === undefined || gatewayAccountId === undefined) {
      throw new Error(
        "Local AI Gateway evals require CF_AI_GATEWAY and CF_AI_GATEWAY_ACCOUNT_ID together",
      );
    }
    if (useBinding !== undefined && useBinding !== "true" && useBinding !== "false") {
      throw new Error('CF_AI_GATEWAY_USE_BINDING must be "true" or "false"');
    }
    // Unset: the token decides, so an injected token rides HTTPS unless the binding is asked for.
    const ridesHttps =
        useBinding === undefined ? gatewayApiToken !== undefined : useBinding === "false";
    if (ridesHttps) {
      if (gatewayApiToken === undefined) {
        throw new Error(
          "CF_AI_GATEWAY_API_TOKEN must be set when CF_AI_GATEWAY_USE_BINDING is false: " +
          "opting out of the Workers AI binding leaves HTTPS as the only gateway transport",
        );
      }
      return {
        kind: "gateway", gateway, accountId: gatewayAccountId, transport: "https",
        apiToken: gatewayApiToken,
      };
    }
    return gatewayApiToken === undefined
      ? { kind: "gateway", gateway, accountId: gatewayAccountId, transport: "binding" }
      : {
        kind: "gateway", gateway, accountId: gatewayAccountId, transport: "binding",
        apiToken: gatewayApiToken,
      };
  }

  const accountId = value(environment, "CLOUDFLARE_ACCOUNT_ID");
  const apiToken = value(environment, "CLOUDFLARE_API_TOKEN");
  if (accountId !== undefined && apiToken !== undefined) {
    return { kind: "direct", accountId, apiToken };
  }
  throw new Error(
    "Local Workshop evals need model access: configure an AI Gateway name and account, or " +
    "CLOUDFLARE_ACCOUNT_ID with CLOUDFLARE_API_TOKEN",
  );
}

/**
 * Reject a model the configured access cannot serve, so a misconfigured matrix
 * fails before inference.
 */
export function assertModelAccess(access: LocalModelAccess, model: EvalModel): void {
  if (access.kind === "direct" && model.provider !== "cloudflare") {
    throw new Error(
      `Direct Workers AI credentials only run cloudflare models, not ${model.provider} ` +
      `(${model.model}). Configure an AI Gateway that serves it, or set WORKSHOP_EVAL_MODELS ` +
      "to a Workers AI model; those results are not comparable to published baselines.",
    );
  }
}

function configureGateway(config: WorkerConfig, access: GatewayAccess, model: EvalModel): void {
  config.vars = {
    ...config.vars,
    CF_AI_GATEWAY: access.gateway,
    CF_AI_GATEWAY_ACCOUNT_ID: access.accountId,
    CF_AI_GATEWAY_PROVIDERS: model.provider,
    // Explicit, so the backend fails loudly if the binding it expects went missing.
    CF_AI_GATEWAY_USE_BINDING: access.transport === "binding" ? "true" : "false",
    ...(access.apiToken === undefined ? {} : { CF_AI_GATEWAY_API_TOKEN: access.apiToken }),
  };
  if (access.transport === "binding") {
    config.account_id = access.accountId;
    config.ai = { binding: "WORKERS_AI", remote: true };
  } else {
    delete config.ai;
  }
}

function allowsModelEgress(
    access: LocalModelAccess, model: EvalModel, url: URL, method: string): boolean {
  const account = encodeURIComponent(access.accountId);
  if (access.kind === "gateway") {
    // Inference and cost-log reads ride the binding unless HTTPS was chosen.
    if (access.transport !== "https") return false;
    const gateway = encodeURIComponent(access.gateway);
    if (method === "POST") {
      const route = GATEWAY_ROUTES[model.provider];
      return route !== undefined &&
        url.origin === "https://gateway.ai.cloudflare.com" &&
        url.pathname.startsWith(`/v1/${account}/${gateway}/${route}/`);
    }
    const logPrefix =
        `/client/v4/accounts/${account}/ai-gateway/gateways/${gateway}/logs/`;
    const logId = url.pathname.slice(logPrefix.length);
    return method === "GET" && url.origin === "https://api.cloudflare.com" &&
      url.pathname.startsWith(logPrefix) && logId !== "" && !logId.includes("/");
  }
  return method === "POST" && url.origin === "https://api.cloudflare.com" &&
    url.pathname === `/client/v4/accounts/${account}/ai/v1/chat/completions`;
}

/**
 * The egress filter for a process running evals: every request the Workshop makes is denied except
 * inference (and cost-log reads) for the configured access and one of `models`. Trials in one file
 * run concurrently and globalThis.fetch is shared, so the filter is installed once per file rather
 * than per target.
 */
export function evalNetworkInterceptor(
    access: LocalModelAccess, models: readonly EvalModel[]): NetworkInterceptor {
  return new NetworkInterceptor({
    handlers: [
      () => new Response("External network access is disabled during this eval.", { status: 403 }),
    ],
    allow: (url, method) => models.some(model => allowsModelEgress(access, model, url, method)),
    allowLoopback: false,
  });
}

// One Workshop per model and model settings per test process, shared by that eval file's
// concurrent trials; each trial still signs up its own user with its own workspace. On one 16 GB
// runner, 40 trials on four
// Workshops peaked at 7.7 GB, where 40 Workshops ran out of memory. The price is that a workerd
// crash drops every trial's socket on the Workshop: turns reconnect, and a check that fails in
// flight makes the trial a run error (EvalVerifier.collect), which is never stored as the agent's
// failure. Deleting a workspace that ran a Gadget can crash local workerd if no client is left
// when its DO aborts, so WorkshopAgentSession.close() stays connected until that abort.
const workshops = new Map<string, Promise<Harness>>();

// Settings are applied before the Workshop is handed to any trial, so none runs without them.
// Only a task with Test Things has their gatekeeper, so that no other task's agent is offered it.
async function startWorkshop(
    access: LocalModelAccess, model: EvalModel,
    modelSettings: GatewayModelSettings | undefined, things: boolean): Promise<Harness> {
  const workshop = await startHarness({
    gatekeepers: [
      { binding: "CONTEXT", dir: SKILLS_DIR, patch: config => { delete config.build; } },
      ...(things ? [{ binding: TEST_GATEKEEPER_BINDING, dir: TEST_GATEKEEPER_DIR }] : []),
    ],
    enableGadgetExecution: true,
    ...(access.kind === "gateway"
      ? { patchWorkshop: (config: WorkerConfig) => configureGateway(config, access, model) }
      : {}),
  });
  if (modelSettings === undefined) return workshop;
  try {
    using publicApi = connect(workshop.url);
    using user = await signUp(publicApi, ADMIN_USERNAME);
    using admin = await user.getAdminApi();
    if (admin === null) throw new Error("The eval Workshop's admin API was unavailable");
    await admin.setGatewayModelSettings(model.model, modelSettings);
    return workshop;
  } catch (error) {
    await workshop.server.close();
    throw error;
  }
}

function workshopFor(
    access: LocalModelAccess, model: EvalModel,
    modelSettings: GatewayModelSettings | undefined, things: boolean): Promise<Harness> {
  const key = `${model.provider}/${model.model}/${JSON.stringify(modelSettings ?? null)}/${things}`;
  let workshop = workshops.get(key);
  if (workshop === undefined) {
    unconfirmedRuntimes++;
    workshop = startWorkshop(access, model, modelSettings, things);
    workshops.set(key, workshop);
  }
  return workshop;
}

/** Stop every Workshop this process started. Until this succeeds, the egress filter must stay. */
export async function closeLocalEvalRuntimes(): Promise<void> {
  const started = [...workshops.values()];
  workshops.clear();
  const failures: Error[] = [];
  for (const workshop of started) {
    try {
      await (await workshop).server.close();
      unconfirmedRuntimes--;
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  const first = failures.at(0);
  if (failures.length === 1 && first !== undefined) throw first;
  if (failures.length > 1) throw new AggregateError(failures, "Eval Workshop shutdown failed");
}

/**
 * Open one fresh agent session, as its own user, on this process's Workshop for `model`. With
 * `things`, the user has the account that connects Test Things.
 */
export async function openLocalEvalTarget(
    access: LocalModelAccess, model: EvalModel, turnTimeoutMs: number,
    modelSettings?: GatewayModelSettings, things = false): Promise<LocalEvalTarget> {
  const workshop = await workshopFor(access, model, modelSettings, things);
  const options: AgentSessionOptions = {
    modelId: model.model,
    turnTimeoutMs,
    ...(things ? { ambientVendorIds: [TEST_VENDOR_ID] } : {}),
    costAccountingTimeoutMs: access.kind === "gateway" ? GATEWAY_COST_ACCOUNTING_TIMEOUT_MS : 0,
    // A gateway serves every eval model, since each is a suggested model of the provider it
    // enables, and the Workshop refuses a hand-added model that a gateway model would shadow.
    userModel: access.kind === "gateway" ? undefined : {
      profile: { type: "agent", id: model.model, name: model.model },
      config: {
        provider: model.provider,
        model: model.model,
        accountId: access.accountId,
        apiToken: access.apiToken,
      },
    },
  };
  const session = await openAgentSession(workshop.url, options);
  return {
    session,
    // Trials of one model share a Workshop and its log. A line names its workspace and its
    // event, each in quotes, as the Workshop's logger prints them.
    compactionFailures: () => workshop.server.getLogs().flatMap(({ message }) => {
      const event = COMPACTION_FAILURE_EVENTS.find(name => message.includes(`'${name}'`));
      if (event === undefined || !message.includes(`'${session.workspaceId}'`)) return [];
      // The logger prints `statusCode` before `error`. The status is read from before the
      // error's text and the reason from its start, so a provider's words supply neither.
      const at = message.search(/\berror: /);
      const [fields, error] = at < 0 ? [message, ""] : [message.slice(0, at), message.slice(at)];
      const status = /\bstatusCode: (\d{3})\b/.exec(fields)?.[1];
      const text = /^error: ['"`](?:\w+: )?(.*)/s.exec(error)?.[1] ?? "";
      const reason = WORKSHOP_REASON.exec(text)?.[0];
      return [reason !== undefined ? `${event}: ${reason}`
        : status !== undefined ? `${event} (HTTP ${status})` : event];
    }),
    [Symbol.asyncDispose]: () => session.close(),
  };
}

/**
 * What a turn's message carries besides its prompt: each Test Thing linked in the prompt as the
 * link the user pasted there, and the one they were viewing as the message's focus. `things`
 * holds the ones already connected in the session's workspace, by URL.
 */
export async function messageOptions(
    session: WorkshopAgentSession, { prompt, focus }: Pick<EvalTurn, "prompt" | "focus">,
    things: Map<string, Connection>): Promise<ChatMessageOptions> {
  const thing = async (url: string) => {
    const connection = things.get(url) ?? await session.connect(TEST_VENDOR_ID, url);
    things.set(url, connection);
    return connection;
  };
  const options: ChatMessageOptions = {};
  for (const { url, position } of linkedThings(prompt)) {
    (options.capsules ??= []).push({ position, length: url.length, ...await thing(url) });
  }
  if (focus !== undefined) {
    const { gatekeeperId: gadgetId } = await thing(focus.url);
    options.focus = focus.spot === undefined ? { gadgetId } : { gadgetId, spot: focus.spot };
  }
  return options;
}

/** Turn on Skills for the session's user and add `skills` to a new private collection there. */
export async function addSkills(
    session: WorkshopAgentSession, skills: readonly EvalSkill[]): Promise<void> {
  await session.enableAmbientGatekeeper(SKILLS_VENDOR_ID);
  const app = await session.openGatekeeperApp(SKILLS_VENDOR_ID);
  // The Workshop hands over a management app untyped; this one is the Context Library's.
  using library = app.ui as unknown as RpcStub<ContextApi>;
  const collection =
      await library.createContextCollection("My skills", "Skills I wrote.", "private");
  for (const skill of skills) {
    await library.createContextSkill(collection.id, `${skill.name}/SKILL.md`, {
      description: skill.description,
      body: `---\nname: ${JSON.stringify(skill.name)}\n` +
        `description: ${JSON.stringify(skill.description)}\n---\n\n${skill.instructions}\n`,
    });
  }
}
