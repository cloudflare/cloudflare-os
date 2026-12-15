import { afterEach, describe, expect, it, vi } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { AiChatAuthorInfo, AiModelConfig } from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import {
  nameChatActivitySpans,
  readPageActivityTitles,
  type ActivityTitleDeps,
  type ActivityTitleQuickModel,
} from "../src/activity-titles.js";
import {
  chatKey,
  makeOverseerStorage,
  type OverseerStorage,
  type StoredChatMessage,
} from "../src/storage-schema/overseer-storage.js";
import { makeMockStorage } from "./mock-storage.js";
import { openFakeOverseer } from "./fixtures.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const USER: AiChatAuthorInfo = { type: "user", id: "user-1", name: "Alice" };
const AGENT: AiChatAuthorInfo = { type: "agent", id: "model-1", name: "Agent" };
const QUICK_CONFIG: AiModelConfig = {
  provider: "openai",
  model: "gpt-6-luna",
  apiToken: "test-key",
};

function makeSseResponse(text: string): Response {
  const itemAdded = {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
  };
  const delta = {
    type: "response.output_text.delta",
    item_id: "msg_1",
    output_index: 0,
    content_index: 0,
    delta: text,
  };
  const itemDone = {
    type: "response.output_item.done",
    output_index: 0,
    item: {
      type: "message",
      id: "msg_1",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    },
  };
  const completed = {
    type: "response.completed",
    response: {
      id: "resp_1",
      status: "completed",
      output: [itemDone.item],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
  };
  return new Response(
    `event: response.output_item.added\ndata: ${JSON.stringify(itemAdded)}\n\n` +
      `event: response.output_text.delta\ndata: ${JSON.stringify(delta)}\n\n` +
      `event: response.output_item.done\ndata: ${JSON.stringify(itemDone)}\n\n` +
      `event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

function extractTextContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  const parts: string[] = [];
  for (const part of value) {
    if (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string") {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

function extractPromptFromRequest(init?: RequestInit): string {
  if (typeof init?.body !== "string") return "";
  const parsed: unknown = JSON.parse(init.body);
  if (typeof parsed !== "object" || parsed === null) return "";
  const items = "input" in parsed && Array.isArray(parsed.input)
    ? parsed.input
    : "messages" in parsed && Array.isArray(parsed.messages)
      ? parsed.messages
      : [];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item === "object" && item !== null && "content" in item) {
      out.push(extractTextContent(item.content));
    }
  }
  return out.join("\n");
}

function spyFetch(responder: (prompt: string) => Promise<Response> | Response) {
  const prompts: string[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const prompt = extractPromptFromRequest(init);
    prompts.push(prompt);
    return responder(prompt);
  });
  return { spy, prompts };
}

function seedChat(storage: OverseerStorage, chatId = 1, activeAgent?: AiChatAuthorInfo) {
  const baseTime = chatId * 10_000;
  storage.chatMeta.put({
    id: chatId,
    title: "Test chat",
    mode: "ask",
    started: new Date(baseTime + 1000),
    lastActive: new Date(baseTime + 2000),
    ...(activeAgent ? { activeAgent } : {}),
  });
  storage.nextChatSequences.put({
    chatId,
    nextSequence: 3,
    notificationParticipants: [],
  });

  const messages: StoredChatMessage[] = [
    {
      chatId,
      sequence: 0,
      timestamp: new Date(baseTime + 1000),
      author: USER,
      type: "message",
      message: "Fix the webhook retry bug and add tests",
    },
    {
      chatId,
      sequence: 1,
      timestamp: new Date(baseTime + 1100),
      author: AGENT,
      type: "message",
      message: "",
      reasoning: "Checking internal thoughts",
      toolCalls: [
        { toolCallId: "c1", toolName: "readFile", input: { filename: "src/webhook.ts" } },
        {
          toolCallId: "c2",
          toolName: "executeCode",
          input: { code: "// List recent webhook failures\nexport default async function() {}" },
        },
      ],
    },
    {
      chatId,
      sequence: 2,
      timestamp: new Date(baseTime + 1200),
      author: AGENT,
      type: "message",
      message: "Found the duplicate retry path. Patching it next.",
      toolCalls: [
        {
          toolCallId: "c3",
          toolName: "editFile",
          input: { filename: "src/webhook.ts", textToReplace: "old", replacement: "new" },
        },
        {
          toolCallId: "c4",
          toolName: "executeCode",
          input: { code: "// Run webhook tests\nexport default async function() {}" },
        },
      ],
    },
  ];
  for (const msg of messages) storage.chats.put(msg);
  return { nextSequence: messages.length };
}

function makeDeps(
  storage: OverseerStorage,
  opts: {
    nextSequence?: number;
    inFlight?: Map<string, Promise<string | undefined>>;
    anchorOwner?: Map<string, symbol>;
    isDeleted?: () => boolean;
    getCallerQuickModel?: () => Promise<ActivityTitleQuickModel | undefined>;
  } = {},
): ActivityTitleDeps {
  return {
    env,
    gadgetId: "gadget-1",
    storage,
    inFlight: opts.inFlight ?? new Map(),
    anchorOwner: opts.anchorOwner ?? new Map(),
    isDeleted: opts.isDeleted ?? (() => false),
    getChatMetaOrThrow: (id) => {
      const m = storage.chatMeta.get(id);
      if (!m) throw new Error("No such chat");
      return m;
    },
    nextChatSequencePeek: () => opts.nextSequence ?? 3,
    getCallerQuickModel:
      opts.getCallerQuickModel ?? (async () => ({ config: QUICK_CONFIG, initiator: USER })),
  };
}

describe("activity-titles", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("batches phase and rollup naming, persists titles, ignores unexpected keys, and serves subsequent calls from storage", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    const { nextSequence } = seedChat(storage, 1);
    const { spy, prompts } = spyFetch(() =>
      makeSseResponse(JSON.stringify({
        "p:1:1": "Investigated webhook retry failures.",
        "r:1:2": "\"Fixed webhook retry bug and verified tests\"",
        "p:99:100": "Unexpected unsolicited key",
      })),
    );
    const deps = makeDeps(storage, { nextSequence });

    const first = await nameChatActivitySpans(deps, 1, [
      { kind: "phase", firstSequence: 1, lastSequence: 1 },
      { kind: "rollup", firstSequence: 1, lastSequence: 2 },
      { kind: "phase", firstSequence: 0, lastSequence: 99 }, // past nextSequence, skipped
    ]);
    expect(first).toEqual({
      "p:1:1": "Investigated webhook retry failures",
      "r:1:2": "Fixed webhook retry bug and verified tests",
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toContain("Ask #1: Fix the webhook retry bug and add tests");
    expect(prompts[0]).toContain("List recent webhook failures");
    expect(prompts[0]).not.toContain("Checking internal thoughts");

    // Second call hits storage with zero model calls.
    const second = await nameChatActivitySpans(deps, 1, [
      { kind: "phase", firstSequence: 1, lastSequence: 1 },
      { kind: "rollup", firstSequence: 1, lastSequence: 2 },
    ]);
    expect(second).toEqual(first);
    expect(spy).toHaveBeenCalledTimes(1);

    // Overwriting same anchor with a new lastSequence replaces the stored row in place.
    spy.mockImplementationOnce(async () =>
      makeSseResponse(JSON.stringify({ "p:1:2": "Patched and tested webhook retries" })),
    );
    const regrouped = await nameChatActivitySpans(deps, 1, [
      { kind: "phase", firstSequence: 1, lastSequence: 2 },
    ]);
    expect(regrouped).toEqual({ "p:1:2": "Patched and tested webhook retries" });
    expect(storage.chatActivityTitles.get(chatKey(1, 1, 0))?.lastSequence).toBe(2);
  });

  it("screens credentials in ask/prose/code-intents, omits display-only slash commands, and preserves rollup boundaries when prose is filtered", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    storage.chatMeta.put({
      id: 1,
      title: "Sensitive chat",
      mode: "ask",
      started: new Date(1000),
      lastActive: new Date(2000),
    });
    storage.chats.put({
      chatId: 1,
      sequence: 0,
      timestamp: new Date(1000),
      author: USER,
      type: "slashCommand",
      request: { id: { gatekeeperId: 42, commandId: "secret-cmd" }, args: "raw-slash-arg" },
    });
    storage.chats.put({
      chatId: 1,
      sequence: 1,
      timestamp: new Date(1050),
      author: USER,
      type: "message",
      message: "Rotate token sk-ant-secret12345678901234567890 immediately",
    });
    storage.chats.put({
      chatId: 1,
      sequence: 2,
      timestamp: new Date(1100),
      author: AGENT,
      type: "message",
      message: "",
      toolCalls: [
        { toolCallId: "c1", toolName: "executeCode", input: { code: "// Use sk-ant-secret12345678901234567890\nexport default async function() {}" } },
      ],
    });
    storage.chats.put({
      chatId: 1,
      sequence: 3,
      timestamp: new Date(1150),
      author: AGENT,
      type: "message",
      message: "Found Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature in config",
      toolCalls: [
        {
          toolCallId: "c2",
          toolName: "editFile",
          input: { filename: "config.ts", textToReplace: "a", replacement: "b" },
        },
      ],
    });
    // Pre-save child phase title for seq 2..2 so we verify filtered prose at seq 3 preserves its boundary.
    storage.chatActivityTitles.put({
      chatId: 1,
      kind: "phase",
      firstSequence: 2,
      lastSequence: 2,
      title: "Checked rotation script",
    });

    const { prompts } = spyFetch(() =>
      makeSseResponse(JSON.stringify({ "r:2:3": "Rotated credentials safely" })),
    );
    const res = await nameChatActivitySpans(makeDeps(storage, { nextSequence: 4 }), 1, [
      { kind: "rollup", firstSequence: 2, lastSequence: 3 },
    ]);
    expect(res).toEqual({ "r:2:3": "Rotated credentials safely" });
    expect(prompts[0]).not.toContain("sk-ant-secret");
    expect(prompts[0]).not.toContain("eyJhbGci");
    expect(prompts[0]).not.toContain("raw-slash-arg");
    expect(prompts[0]).not.toContain("secret-cmd");
    expect(prompts[0]).toContain("Phase: Checked rotation script");
  });

  it("defers uncached generation while agent is active, serves cached hits, and skips when caller has no quick model", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    const { nextSequence } = seedChat(storage, 1, AGENT);
    storage.chatActivityTitles.put({
      chatId: 1,
      kind: "phase",
      firstSequence: 1,
      lastSequence: 1,
      title: "Already cached title",
    });
    const { spy } = spyFetch(() => makeSseResponse("{}"));
    const deps = makeDeps(storage, { nextSequence });

    const res = await nameChatActivitySpans(deps, 1, [
      { kind: "phase", firstSequence: 1, lastSequence: 1 },
      { kind: "rollup", firstSequence: 1, lastSequence: 2 },
    ]);
    expect(res).toEqual({ "p:1:1": "Already cached title" });
    expect(spy).not.toHaveBeenCalled();

    // Idle chat, but caller has no quick model configured -> returns cached only, zero model calls.
    const meta = storage.chatMeta.get(1)!;
    delete meta.activeAgent;
    storage.chatMeta.put(meta);
    const noModel = await nameChatActivitySpans(
      makeDeps(storage, { nextSequence, getCallerQuickModel: async () => undefined }),
      1,
      [{ kind: "rollup", firstSequence: 1, lastSequence: 2 }],
    );
    expect(noModel).toEqual({});
    expect(spy).not.toHaveBeenCalled();
  });

  it("deduplicates concurrent requests via single-flight and prevents older anchor writers overwriting newer regroups", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    const { nextSequence } = seedChat(storage, 1);
    const inFlight = new Map<string, Promise<string | undefined>>();
    const anchorOwner = new Map<string, symbol>();

    const gate1 = Promise.withResolvers<void>();
    const gate2 = Promise.withResolvers<void>();
    let callCount = 0;
    const { spy } = spyFetch(async () => {
      callCount++;
      if (callCount === 1) {
        await gate1.promise;
        return makeSseResponse(JSON.stringify({ "p:1:1": "Older narrow title" }));
      }
      await gate2.promise;
      return makeSseResponse(JSON.stringify({ "p:1:2": "Newer wider title" }));
    });
    const deps = makeDeps(storage, { nextSequence, inFlight, anchorOwner });

    const p1a = nameChatActivitySpans(deps, 1, [{ kind: "phase", firstSequence: 1, lastSequence: 1 }]);
    const p1b = nameChatActivitySpans(deps, 1, [{ kind: "phase", firstSequence: 1, lastSequence: 1 }]);
    await Promise.resolve();
    await Promise.resolve();

    const p2 = nameChatActivitySpans(deps, 1, [{ kind: "phase", firstSequence: 1, lastSequence: 2 }]);
    await Promise.resolve();
    await Promise.resolve();

    // Newer regroup finishes first; older narrow call finishes last and must not overwrite it.
    gate2.resolve();
    expect(await p2).toEqual({ "p:1:2": "Newer wider title" });
    gate1.resolve();
    expect(await p1a).toEqual({});
    expect(await p1b).toEqual({});

    expect(spy).toHaveBeenCalledTimes(2);
    expect(storage.chatActivityTitles.get(chatKey(1, 1, 0))).toEqual({
      chatId: 1,
      kind: "phase",
      firstSequence: 1,
      lastSequence: 2,
      title: "Newer wider title",
    });
    expect(inFlight.size).toBe(0);
    expect(anchorOwner.size).toBe(0);
  });

  it("drops writes when chat is deleted or becomes active during inference, and cleans inFlight on provider error", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    const { nextSequence } = seedChat(storage, 1);
    const inFlight = new Map<string, Promise<string | undefined>>();
    const anchorOwner = new Map<string, symbol>();

    // Case 1: chat deleted mid-inference (after fetch actually started).
    let fetchStarted = false;
    const { spy } = spyFetch(async () => {
      fetchStarted = true;
      storage.chatMeta.delete(1);
      return makeSseResponse(JSON.stringify({ "p:1:1": "Should not persist" }));
    });
    const deletedResult = await nameChatActivitySpans(
      makeDeps(storage, { nextSequence, inFlight, anchorOwner }),
      1,
      [{ kind: "phase", firstSequence: 1, lastSequence: 1 }],
    );
    expect(fetchStarted).toBe(true);
    expect(deletedResult).toEqual({});
    expect([...storage.chatActivityTitles.list()]).toEqual([]);

    // Case 2: new agent turn starts mid-inference.
    seedChat(storage, 2);
    spy.mockImplementationOnce(async () => {
      const m = storage.chatMeta.get(2)!;
      m.activeAgent = AGENT;
      storage.chatMeta.put(m);
      return makeSseResponse(JSON.stringify({ "p:1:1": "Stale while active" }));
    });
    const activeResult = await nameChatActivitySpans(
      makeDeps(storage, { nextSequence, inFlight, anchorOwner }),
      2,
      [{ kind: "phase", firstSequence: 1, lastSequence: 1 }],
    );
    expect(activeResult).toEqual({});
    expect([...storage.chatActivityTitles.list()]).toEqual([]);

    // Case 3: provider error clears inFlight cleanly.
    seedChat(storage, 3);
    spy.mockImplementationOnce(async () => new Response("rate limited", { status: 429 }));
    const errResult = await nameChatActivitySpans(
      makeDeps(storage, { nextSequence, inFlight, anchorOwner }),
      3,
      [{ kind: "phase", firstSequence: 1, lastSequence: 1 }],
    );
    expect(errResult).toEqual({});
    expect(inFlight.size).toBe(0);
    expect(anchorOwner.size).toBe(0);
  });

  it("rejects credential-bearing titles and malformed JSON safely", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    const { nextSequence } = seedChat(storage, 1);
    const { spy } = spyFetch(() =>
      makeSseResponse(JSON.stringify({ "p:1:1": "Rotated sk-ant-secret12345678901234567890" })),
    );
    const deps = makeDeps(storage, { nextSequence });

    const res = await nameChatActivitySpans(deps, 1, [
      { kind: "phase", firstSequence: 1, lastSequence: 1 },
    ]);
    expect(res).toEqual({});
    expect([...storage.chatActivityTitles.list()]).toEqual([]);

    spy.mockImplementationOnce(async () => makeSseResponse("not json at all"));
    const res2 = await nameChatActivitySpans(deps, 1, [
      { kind: "phase", firstSequence: 1, lastSequence: 1 },
    ]);
    expect(res2).toEqual({});
  });

  it("runs nameChatActivity through Overseer DO, hydrates history pages, and sweeps titles on deleteChat", () =>
    runInDurableObject(
      env.TEST_OVERSEER.getByName(crypto.randomUUID()),
      async (instance: OverseerDurableObject) => {
        const impl = Reflect.get(instance, "impl") as {
          storage: OverseerStorage;
          ownerId?: string;
          ensureAmbientCapsules: () => Promise<void>;
          markListingDirty: () => void;
          startAgent: () => void;
          users: unknown;
        };
        const owner = {
          id: USER.id,
          whoami: async () => USER,
          getChatContext: async () => ({ quickModel: QUICK_CONFIG, profile: USER }),
          setWorkspaceLastActive: async () => {},
        };
        Object.assign(impl, {
          ownerId: USER.id,
          ensureAmbientCapsules: async () => {},
          markListingDirty: () => {},
          startAgent: () => {},
          users: { idFromString: (id: string) => id, idFromName: () => USER.id, get: () => owner },
        });
        seedChat(impl.storage, 7);
        impl.storage.nextChatId.put(8);

        const { spy } = spyFetch(() =>
          makeSseResponse(JSON.stringify({ "p:1:1": "Checked webhook failures" })),
        );
        using notifyClosed = new NativeRpcStub<() => void>(() => {});
        using client = await instance.open(USER.id, USER.id, notifyClosed);

        const named = await client.nameChatActivity(7, [
          { kind: "phase", firstSequence: 1, lastSequence: 1 },
        ]);
        expect(named).toEqual({ "p:1:1": "Checked webhook failures" });
        expect(spy).toHaveBeenCalledTimes(1);

        const checkpointPage = await client.getChatHistory(7);
        expect(checkpointPage.activityTitles).toEqual({ "p:1:1": "Checked webhook failures" });

        const boundedPage = await client.getChatHistory(7, undefined, 10);
        expect(boundedPage.activityTitles).toEqual({ "p:1:1": "Checked webhook failures" });

        await client.deleteChat(7);
        expect([...impl.storage.chatActivityTitles.list()]).toEqual([]);
      },
    ));

  it("denies nameChatActivity to use-only sessions", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    seedChat(storage, 1);
    const useOverseer = await openFakeOverseer(storage, { role: "use" });
    try {
      await expect(useOverseer.nameChatActivity(1, [
        { kind: "phase", firstSequence: 1, lastSequence: 2 },
      ])).rejects.toThrow(/Unauthorized/);
    } finally {
      const dispose = Reflect.get(useOverseer, Symbol.dispose);
      if (typeof dispose === "function") dispose.call(useOverseer);
    }
  });

  it("reads only page-scoped titles, handles sparse pages and hex boundaries, and omits empty pages", () => {
    const storage = makeOverseerStorage(makeMockStorage());
    storage.chatActivityTitles.put({ chatId: 1, kind: "phase", firstSequence: 8, lastSequence: 9, title: "Eight" });
    storage.chatActivityTitles.put({ chatId: 1, kind: "phase", firstSequence: 16, lastSequence: 20, title: "Sixteen" });
    storage.chatActivityTitles.put({ chatId: 1, kind: "rollup", firstSequence: 16, lastSequence: 25, title: "Turn sixteen" });
    storage.chatActivityTitles.put({ chatId: 1, kind: "phase", firstSequence: 30, lastSequence: 35, title: "Thirty" });

    expect(readPageActivityTitles(storage, 1, [{ sequence: 10 }, { sequence: 16 }, { sequence: 20 }])).toEqual({
      "p:16:20": "Sixteen",
      "r:16:25": "Turn sixteen",
    });
    // Sparse page missing sequence 16 must not project titles anchored at 16.
    expect(readPageActivityTitles(storage, 1, [{ sequence: 10 }, { sequence: 20 }])).toBeUndefined();
    expect(readPageActivityTitles(storage, 1, [{ sequence: 100 }])).toBeUndefined();
    expect(readPageActivityTitles(storage, 1, [])).toBeUndefined();
  });
});
