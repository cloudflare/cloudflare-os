import { z } from "zod";
import type { AiChatAuthorInfo, AiModelConfig } from "@gadgets/workshop-shared/api";
import type { Handler } from "./network-interceptor.js";

const CHAT_COMPLETIONS_SUFFIX = "/chat/completions";
const USAGE = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
const AUXILIARY_REQUEST = z.object({
  messages: z.tuple([z.object({ role: z.literal("user"), content: z.string() })]),
});

type AuxiliaryRequestKind =
  | "thread-title"
  | "gadget-title"
  | "binding-name"
  | "workspace-icon"
  | "gadget-icon";
type AuxiliaryCompletion = {
  kind: AuxiliaryRequestKind;
  promptPrefix: string;
  response: string;
};

const TEST_WORKSPACE_ICON_SVG =
  '<svg viewBox="0 0 64 60">' +
  '<g id="back"><rect x="8" y="8" width="48" height="44" rx="12"/></g>' +
  '<g id="front"><rect x="12" y="18" width="40" height="34" rx="10"/></g>' +
  '<g id="marks"><circle cx="32" cy="35" r="5"/></g>' +
  "</svg>";

const TEST_GADGET_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
  '<rect x="3" y="3" width="18" height="18" rx="4"/>' +
  '<line x1="8" y1="8" x2="8" y2="14"/>' +
  '<line x1="12" y1="8" x2="12" y2="12"/>' +
  '<line x1="16" y1="8" x2="16" y2="16"/>' +
  "</svg>";

// Auxiliary one-shot calls share the agent endpoint but are not agent steps, so they have their own queue.
const AUXILIARY_COMPLETIONS: AuxiliaryCompletion[] = [
  {
    kind: "thread-title",
    promptPrefix: "Generate a brief, descriptive title",
    response: "Test chat",
  },
  {
    kind: "gadget-title",
    promptPrefix: "Below is the log of a chat session that led to a coding agent writing code",
    response: "Test Gadget",
  },
  {
    kind: "binding-name",
    promptPrefix: "Choose a short, meaningful JavaScript identifier in ALL_CAPS_WITH_UNDERSCORES",
    response: "TEST_BINDING",
  },
  {
    kind: "workspace-icon",
    promptPrefix: "Draw a custom workspace icon in one flat layered silhouette.",
    response: TEST_WORKSPACE_ICON_SVG,
  },
  {
    kind: "gadget-icon",
    promptPrefix: "Draw a custom gadget icon in crisp stroke-only line art.",
    response: TEST_GADGET_ICON_SVG,
  },
];

function auxiliaryCompletion(body: unknown): AuxiliaryCompletion | undefined {
  const parsed = AUXILIARY_REQUEST.safeParse(body);
  if (!parsed.success) return undefined;
  return AUXILIARY_COMPLETIONS.find(
      completion => parsed.data.messages[0].content.startsWith(completion.promptPrefix));
}

/** Whether a decoded `/chat/completions` payload is a Workshop auxiliary one-shot request. */
export function isAuxiliaryModelRequest(body: unknown): boolean {
  return auxiliaryCompletion(body) !== undefined;
}


const SYSTEM_PROMPT_REQUEST = z.object({
  messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
});

/** The system prompt of one recorded agent request. */
export function systemPromptOf(request: unknown): string {
  const system = SYSTEM_PROMPT_REQUEST.parse(request).messages.find(m => m.role === "system");
  if (typeof system?.content !== "string") throw new Error("The request has no system prompt");
  return system.content;
}

export const SCRIPTED_MODEL_ID = "@cf/zai-org/glm-5.3";
export const SCRIPTED_MODEL_PROFILE: AiChatAuthorInfo = {
  type: "agent",
  id: SCRIPTED_MODEL_ID,
  name: "Scripted model",
};
export const SCRIPTED_MODEL_CONFIG: AiModelConfig = {
  provider: "cloudflare",
  model: SCRIPTED_MODEL_ID,
  accountId: "test-account",
  apiToken: "test-token",
};

type ToolCall = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

// One model response: text, or one or more tool calls the agent runs in that step, with optional
// token usage (pi sums prompt and completion tokens; it ignores `total_tokens`). A response with
// `after` waits for it to settle, so a test can act while the agent waits on the model.
type StreamedCompletionStep = ({ text: string } | { toolCall: ToolCall } | { toolCalls: ToolCall[] }) &
  { usage?: typeof USAGE; after?: Promise<void> };
export type ChatCompletionStep = StreamedCompletionStep |
  { error: { status: number; message: string }; after?: Promise<void> } |
  { pending: true };

export type ScriptedChatCompletions = {
  handler: Handler;
  requests: unknown[];
  auxiliaryRequests: { kind: AuxiliaryRequestKind; body: unknown }[];
  remainingSteps(): number;
};

function event(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function stream(step: StreamedCompletionStep, index: number): Response {
  const base = {
    id: `mock-completion-${index}`,
    object: "chat.completion.chunk",
    created: 0,
    model: "mock",
  };
  const toolCalls = "toolCalls" in step ? step.toolCalls : "toolCall" in step ? [step.toolCall] : [];
  const delta = "text" in step
    ? { role: "assistant", content: step.text }
    : {
        role: "assistant",
        tool_calls: toolCalls.map((call, index) => ({
          index,
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        })),
      };
  const finishReason = "text" in step ? "stop" : "tool_calls";
  const body = event({
    ...base,
    choices: [{ index: 0, delta, finish_reason: null }],
  }) + event({
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
    usage: step.usage ?? USAGE,
  }) + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** Answer matching model requests with scripted text or tool-call responses, in order. */
export function scriptedChatCompletions(
  script: readonly ChatCompletionStep[],
  options?: {
    onAuxiliary?: (kind: AuxiliaryRequestKind, body: unknown) => Promise<string | undefined> | string | undefined;
  },
): ScriptedChatCompletions {
  const requests: unknown[] = [];
  const auxiliaryRequests: { kind: AuxiliaryRequestKind; body: unknown }[] = [];
  const steps = [...script];
  let responseIndex = 0;
  return {
    requests,
    auxiliaryRequests,
    remainingSteps: () => steps.length,
    handler: async (url, method, _headers, request) => {
      if (method !== "POST" || !url.pathname.endsWith(CHAT_COMPLETIONS_SUFFIX)) return null;
      const body: unknown = await request.json();
      const auxiliary = auxiliaryCompletion(body);
      if (auxiliary !== undefined) {
        auxiliaryRequests.push({ kind: auxiliary.kind, body });
        const custom = await options?.onAuxiliary?.(auxiliary.kind, body);
        return stream({ text: custom ?? auxiliary.response }, responseIndex++);
      }
      requests.push(body);
      const step = steps.shift();
      if (step === undefined) throw new Error("The fake model received more requests than scripted");
      if ("pending" in step) {
        const response = Promise.withResolvers<Response>();
        const onAbort = () => {
          const reason = request.signal.reason;
          response.reject(reason instanceof Error ? reason : new Error("Model request aborted"));
        };
        if (request.signal.aborted) onAbort();
        else request.signal.addEventListener("abort", onAbort, { once: true });
        return response.promise.finally(() =>
          request.signal.removeEventListener("abort", onAbort));
      }
      await step.after;
      if ("error" in step) {
        return new Response(step.error.message, { status: step.error.status });
      }
      return stream(step, responseIndex++);
    },
  };
}

const WORKERS_AI_CHAT_COMPLETIONS = /\/accounts\/([^/]+)\/ai\/v1\/chat\/completions$/;
let routedAccountSeq = 0;

/** One test's script, answering only requests made with its `userModel`. */
export type RoutedScriptedModel = Omit<ScriptedChatCompletions, "handler"> & {
  userModel: { profile: AiChatAuthorInfo; config: AiModelConfig };
};

/**
 * Routes model requests to per-test scripts by Workers AI account id, so concurrent tests sharing
 * one NetworkInterceptor each consume only their own queue. Unknown accounts are declined.
 */
export function scriptedModelRouter(): {
  handler: Handler;
  script(
    steps: readonly ChatCompletionStep[],
    options?: {
      onAuxiliary?: (kind: AuxiliaryRequestKind, body: unknown) => Promise<string | undefined> | string | undefined;
    },
  ): RoutedScriptedModel;
} {
  const routes = new Map<string, Handler>();
  return {
    handler: (url, ...rest) =>
      routes.get(WORKERS_AI_CHAT_COMPLETIONS.exec(url.pathname)?.[1] ?? "")?.(url, ...rest) ?? null,
    script(steps, options) {
      const accountId = `scripted-account-${++routedAccountSeq}`;
      const { handler, ...model } = scriptedChatCompletions(steps, options);
      routes.set(accountId, handler);
      return {
        ...model,
        userModel: { profile: SCRIPTED_MODEL_PROFILE, config: { ...SCRIPTED_MODEL_CONFIG, accountId } },
      };
    },
  };
}

/** Answer an OpenAI-compatible streaming chat request with one fixed text response. */
export function mockChatCompletion(text: string): Handler {
  return (url, method) => method === "POST" && url.pathname.endsWith(CHAT_COMPLETIONS_SUFFIX)
    ? stream({ text }, 0) : null;
}
