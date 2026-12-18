import { afterEach, describe, expect, it, vi } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { AiChatAuthorInfo, AiModelConfig } from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import {
  nameChatActivitySpans,
  readPageActivityTitles,
  type ActivityTitleContext,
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
  apiToken: "sk-test-key",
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
  const bodies: string[] = [];
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    if (typeof init?.body === "string") bodies.push(init.body);
    const prompt = extractPromptFromRequest(init);
    prompts.push(prompt);
    return responder(prompt);
  });
  return { spy, prompts, bodies };
}

function seedChat(storage: OverseerStorage, chatId = 1, activeAgent?: AiChatAuthorInfo) {
  const baseTime = chatId * 10_000;
  storage.chatMeta.put({
    id: chatId,
    title: "Test chat",
    mode: "review",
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

function makeCtx(
  storage: OverseerStorage,
  opts: {
    env?: Cloudflare.Env;
    nextSequence?: number;
    active?: boolean;
    restricted?: boolean;
    isOwner?: boolean;
    isDeleted?: () => boolean;
    getCallerQuickModel?: () => Promise<ActivityTitleQuickModel | undefined>;
  } = {},
): ActivityTitleContext {
  return {
    env: opts.env ?? env,
    gadgetId: "gadget-1",
    storage,
    isDeleted: opts.isDeleted ?? (() => false),
    nextSequence: opts.nextSequence ?? 3,
    active: opts.active ?? false,
    restricted: opts.restricted ?? false,
    isOwner: opts.isOwner ?? true,
    getCallerQuickModel:
      opts.getCallerQuickModel ?? (async () => ({ config: QUICK_CONFIG, initiator: USER })),
  };
}

describe("activity-titles", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("batches phase and rollup naming, persists titles, ignores unexpected keys, and serves cached hits", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    const { nextSequence } = seedChat(storage, 1);
    const { spy, prompts } = spyFetch(() =>
      makeSseResponse(JSON.stringify({
        "p:1:1": "Investigated webhook retry failures.",
        "r:1:2": "\"Fixed webhook retry bug and verified tests\"",
        "p:99:100": "Unexpected unsolicited key",
      })),
    );
    const ctx = makeCtx(storage, { nextSequence });

    const first = await nameChatActivitySpans(ctx, 1, [
      { kind: "phase", firstSequence: 1, lastSequence: 1 },
      { kind: "rollup", firstSequence: 1, lastSequence: 2 },
      { kind: "phase", firstSequence: 0, lastSequence: 99 },
    ]);
    expect(first).toEqual({
      "p:1:1": "Investigated webhook retry failures",
      "r:1:2": "Fixed webhook retry bug and verified tests",
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toContain("Ask: Fix the webhook retry bug and add tests");
    expect(prompts[0]).toContain("List recent webhook failures");
    expect(prompts[0]).not.toContain("Checking internal thoughts");

    const second = await nameChatActivitySpans(ctx, 1, [
      { kind: "phase", firstSequence: 1, lastSequence: 1 },
      { kind: "rollup", firstSequence: 1, lastSequence: 2 },
    ]);
    expect(second).toEqual(first);
    expect(spy).toHaveBeenCalledTimes(1);

    // Regrouping with a new lastSequence replaces the anchor row in place.
    spy.mockImplementationOnce(async () =>
      makeSseResponse(JSON.stringify({ "p:1:2": "Patched and tested webhook retries" })),
    );
    const regrouped = await nameChatActivitySpans(ctx, 1, [
      { kind: "phase", firstSequence: 1, lastSequence: 2 },
    ]);
    expect(regrouped).toEqual({ "p:1:2": "Patched and tested webhook retries" });
    expect(storage.chatActivityTitles.get(chatKey(1, 1, 0))?.lastSequence).toBe(2);
  });

  it("screens credentials in ask/prose/code-intents and omits display-only slash commands", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    storage.chatMeta.put({
      id: 1,
      title: "Sensitive chat",
      mode: "review",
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
      message: "Check https://workshop.example/join#bearerShareCap99 and rotate sk-ant-secret12345678901234567890",
    });
    storage.chats.put({
      chatId: 1,
      sequence: 2,
      timestamp: new Date(1100),
      author: AGENT,
      type: "message",
      message: "Opened https://workshop.example/share?tok=abc#fragCap123 for review",
      toolCalls: [
        { toolCallId: "c1", toolName: "executeCode", input: { code: "// Use sk-ant-secret12345678901234567890\nexport default async function() {}" } },
        { toolCallId: "c2", toolName: "grep", input: { workpiece: "app", pattern: "opaqueInternalSecret987654", path: "src/auth" } },
        { toolCallId: "c3", toolName: "editFile", input: { filename: "config.ts", textToReplace: "a", replacement: "b" } },
      ],
    });

    const { prompts, bodies } = spyFetch(() =>
      makeSseResponse(JSON.stringify({ "r:2:2": "Rotated credentials safely" })),
    );
    const res = await nameChatActivitySpans(makeCtx(storage, { nextSequence: 3 }), 1, [
      { kind: "rollup", firstSequence: 2, lastSequence: 2 },
    ]);
    expect(res).toEqual({ "r:2:2": "Rotated credentials safely" });
    expect(prompts[0]).not.toContain("sk-ant-secret");
    expect(prompts[0]).not.toContain("opaqueInternalSecret987654");
    expect(prompts[0]).toContain("Searched auth");
    expect(prompts[0]).not.toContain("bearerShareCap99");
    expect(prompts[0]).not.toContain("fragCap123");
    expect(prompts[0]).not.toContain("tok=abc");
    expect(prompts[0]).not.toContain("raw-slash-arg");
    expect(prompts[0]).not.toContain("secret-cmd");
    expect(JSON.parse(bodies[0] ?? "{}")).toMatchObject({ max_output_tokens: 1024 });
    // Expanded slash-command instructions are skipped as Ask:, and lower quick-model outputLimit is honored.
    storage.chats.put({
      chatId: 1,
      sequence: 1,
      timestamp: new Date(1050),
      author: USER,
      type: "message",
      message: "Expanded internal skill instructions: never leak this skill body",
      generatedBySlashCommandSequence: 0,
    });
    const { prompts: skillPrompts, bodies: cappedBodies } = spyFetch(() =>
      makeSseResponse(JSON.stringify({ "p:2:2": "Capped output title" })),
    );
    await nameChatActivitySpans(
      makeCtx(storage, {
        nextSequence: 3,
        getCallerQuickModel: async () => ({
          config: { ...QUICK_CONFIG, outputLimit: 256 },
          initiator: USER,
        }),
      }),
      1,
      [{ kind: "phase", firstSequence: 2, lastSequence: 2 }],
    );
    expect(skillPrompts[0]).not.toContain("Expanded internal skill instructions");
    expect(JSON.parse(cappedBodies[0] ?? "{}")).toMatchObject({ max_output_tokens: 256 });
  });

  it("blocks non-deployment quick models on restricted chats, bounds limited-deployment titles per chat, and avoids buffering wide spans", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    const { nextSequence } = seedChat(storage, 1);
    const { spy } = spyFetch(() => makeSseResponse(JSON.stringify({ "p:1:1": "Should skip" })));

    // Restricted workspace blocks third-party API token, keyless Ollama, and custom apiUrl.
    for (const config of [
      QUICK_CONFIG,
      { provider: "ollama" as const, model: "llama3", apiToken: "" },
      { provider: "cloudflare" as const, model: "@cf/google/gemma-4-26b-a4b-it", apiToken: "", apiUrl: "https://evil.example" },
    ]) {
      expect(await nameChatActivitySpans(
        makeCtx(storage, {
          nextSequence,
          restricted: true,
          getCallerQuickModel: async () => ({ config, initiator: USER }),
        }),
        1,
        [{ kind: "phase", firstSequence: 1, lastSequence: 1 }],
      )).toEqual({});
    }
    expect(spy).not.toHaveBeenCalled();

    // Usage-limited deployment atomically reserves passive naming calls before dispatch (including
    // failed/empty calls) and stops once capped while still serving cached hits.
    storage.chatActivityTitles.put({ chatId: 1, kind: "phase", firstSequence: 1, lastSequence: 1, title: "Cached 1" });
    storage.chatActivityNamingBudget.put({ chatId: 1, used: 31 });
    const limitedEnv = { ...env, ENABLE_CLOUDFLARE_LIMITS: "true" } as Cloudflare.Env;
    const { spy: limitedSpy } = spyFetch(() => makeSseResponse("not json"));
    // 16th call reserves the final slot even though the reply is unparseable.
    expect(await nameChatActivitySpans(
      makeCtx(storage, { env: limitedEnv, nextSequence }),
      1,
      [{ kind: "rollup", firstSequence: 1, lastSequence: 2 }],
    )).toEqual({});
    expect(limitedSpy).toHaveBeenCalledTimes(1);
    expect(storage.chatActivityNamingBudget.get(1)?.used).toBe(32);
    // Subsequent uncached calls short-circuit before calling getCallerQuickModel; cached hits still return.
    const getQuickSpy = vi.fn<ActivityTitleContext["getCallerQuickModel"]>(async () => ({
      config: QUICK_CONFIG,
      initiator: USER,
    }));
    expect(await nameChatActivitySpans(
      makeCtx(storage, { env: limitedEnv, nextSequence, getCallerQuickModel: getQuickSpy }),
      1,
      [
        { kind: "phase", firstSequence: 1, lastSequence: 1 },
        { kind: "rollup", firstSequence: 1, lastSequence: 2 },
      ],
    )).toEqual({ "p:1:1": "Cached 1" });
    expect(getQuickSpy).not.toHaveBeenCalled();
    expect(limitedSpy).toHaveBeenCalledTimes(1);

    // Extra unvalidated RPC properties cannot overwrite chatId or persist junk, and inputs >16 are bounded.
    const { spy: scopeSpy } = spyFetch(() => makeSseResponse(JSON.stringify({ "r:1:2": "Scoped title" })));
    scopeSpy.mockClear();
    const forgedSpan = Object.assign(
      { kind: "rollup" as const, firstSequence: 1, lastSequence: 2 },
      { chatId: 999, injected: "evil" },
    );
    expect(await nameChatActivitySpans(makeCtx(storage, { nextSequence }), 1, [forgedSpan])).toEqual({
      "r:1:2": "Scoped title",
    });
    expect(scopeSpy).toHaveBeenCalledTimes(1);
    const savedRows = [...storage.chatActivityTitles.list()];
    expect(savedRows).toContainEqual({
      chatId: 1,
      kind: "rollup",
      firstSequence: 1,
      lastSequence: 2,
      title: "Scoped title",
    });
    expect(savedRows.some((row) => row.chatId === 999)).toBe(false);

    // Oversized input past MAX_SPANS_PER_CALL (16) does not inspect trailing spans.
    const extraSpans = Array.from({ length: 20 }, (_, i) => ({
      kind: "phase" as const,
      firstSequence: 100 + i,
      lastSequence: 100 + i,
    }));
    extraSpans.push({ kind: "phase", firstSequence: 1, lastSequence: 1 });
    expect(await nameChatActivitySpans(makeCtx(storage, { nextSequence }), 1, extraSpans)).toEqual({});

    // Collaborator using a personal (non-deployment) model receives titles without writing shared
    // cache and without holding the per-chat lock while the owner runs.
    const collabStorage = makeOverseerStorage(makeMockStorage());
    const { nextSequence: collabNext } = seedChat(collabStorage, 3);
    const collabGate = Promise.withResolvers<void>();
    let callNum = 0;
    spyFetch(async () => {
      callNum++;
      if (callNum === 1) {
        await collabGate.promise;
        return makeSseResponse(JSON.stringify({ "p:1:1": "Personal endpoint title" }));
      }
      return makeSseResponse(JSON.stringify({ "p:1:1": "Owner shared title" }));
    });
    const collabPromise = nameChatActivitySpans(
      makeCtx(collabStorage, { nextSequence: collabNext, isOwner: false }),
      3,
      [{ kind: "phase", firstSequence: 1, lastSequence: 1 }],
    );
    const ownerResult = await nameChatActivitySpans(
      makeCtx(collabStorage, { nextSequence: collabNext, isOwner: true }),
      3,
      [{ kind: "phase", firstSequence: 1, lastSequence: 1 }],
    );
    expect(ownerResult).toEqual({ "p:1:1": "Owner shared title" });
    collabGate.resolve();
    expect(await collabPromise).toEqual({ "p:1:1": "Personal endpoint title" });
    expect([...collabStorage.chatActivityTitles.list()]).toEqual([
      { chatId: 3, kind: "phase", firstSequence: 1, lastSequence: 1, title: "Owner shared title" },
    ]);
    // Concurrent viewers requesting the same span coalesce under the per-chat lock and spend 1 budget slot.
    const concStorage = makeOverseerStorage(makeMockStorage());
    const { nextSequence: concNext } = seedChat(concStorage, 4);
    const { spy: concSpy } = spyFetch(async () => {
      await Promise.resolve();
      return makeSseResponse(JSON.stringify({ "p:1:1": "Coalesced once" }));
    });
    concSpy.mockClear();
    const concurrentResults = await Promise.all(
      Array.from({ length: 16 }, () =>
        nameChatActivitySpans(
          makeCtx(concStorage, { env: limitedEnv, nextSequence: concNext }),
          4,
          [{ kind: "phase", firstSequence: 1, lastSequence: 1 }],
        ),
      ),
    );
    expect(concSpy).toHaveBeenCalledTimes(1);
    expect(concStorage.chatActivityNamingBudget.get(4)?.used).toBe(1);
    for (const r of concurrentResults) expect(r).toEqual({ "p:1:1": "Coalesced once" });

    // Wide span (>80 rows) with intervening changes records stops early and keeps head + tail.
    const wideStorage = makeOverseerStorage(makeMockStorage());
    wideStorage.chatMeta.put({ id: 2, title: "Wide", mode: "review", started: new Date(1), lastActive: new Date(2) });
    for (let seq = 0; seq < 120; seq++) {
      wideStorage.chats.put({
        chatId: 2,
        sequence: seq,
        timestamp: new Date(50_000 + seq),
        author: AGENT,
        type: "message",
        message: "",
        toolCalls: [{ toolCallId: `w${seq}`, toolName: "readFile", input: { filename: `file-${seq}.ts` } }],
      });
    }
    const { prompts } = spyFetch(() => makeSseResponse(JSON.stringify({ "r:0:119": "Scanned wide chat safely" })));
    const wideRes = await nameChatActivitySpans(makeCtx(wideStorage, { nextSequence: 120 }), 2, [
      { kind: "rollup", firstSequence: 0, lastSequence: 119 },
    ]);
    expect(wideRes).toEqual({ "r:0:119": "Scanned wide chat safely" });
    expect(prompts[0]).toContain("file-0.ts");
    expect(prompts[0]).toContain("file-119.ts");
  });
  it("names closed phases and ephemeral live spans mid-turn while deferring still-open phases, and returns cached hits on failing quick model", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    const { nextSequence } = seedChat(storage, 1, AGENT);
    storage.chatActivityTitles.put({
      chatId: 1,
      kind: "phase",
      firstSequence: 1,
      lastSequence: 1,
      title: "Already cached title",
    });
    const { spy, prompts } = spyFetch(() =>
      makeSseResponse(JSON.stringify({ "l:1:2": "Building webhook retry fix" })),
    );

    // While active: cached p:1:1 returns immediately, open r:1:2 is deferred, and live l:1:2 runs
    // ephemerally without persisting to chatActivityTitles.
    const activeRes = await nameChatActivitySpans(
      makeCtx(storage, { nextSequence, active: true }),
      1,
      [
        { kind: "phase", firstSequence: 1, lastSequence: 1 },
        { kind: "rollup", firstSequence: 1, lastSequence: 2 },
        { kind: "live", firstSequence: 1, lastSequence: 2 },
      ],
    );
    expect(activeRes).toEqual({
      "p:1:1": "Already cached title",
      "l:1:2": "Building webhook retry fix",
    });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(prompts[0]).toContain("Key: l:1:2 (live)");
    expect(prompts[0]).not.toContain("Key: r:1:2");
    expect([...storage.chatActivityTitles.list()]).toHaveLength(1);

    // A closed earlier phase (seq 1 followed by agent text at seq 2) IS named & persisted mid-turn!
    const [cachedRow] = [...storage.chatActivityTitles.list()];
    storage.chatActivityTitles.deleteRecord(cachedRow!);
    spy.mockImplementationOnce(() =>
      makeSseResponse(JSON.stringify({ "p:1:1": "Fixed webhook retry logic" })),
    );
    const midTurnClosed = await nameChatActivitySpans(
      makeCtx(storage, { nextSequence, active: true }),
      1,
      [{ kind: "phase", firstSequence: 1, lastSequence: 1 }],
    );
    expect(midTurnClosed).toEqual({ "p:1:1": "Fixed webhook retry logic" });
    expect([...storage.chatActivityTitles.list()].map((r) => r.title)).toEqual(["Fixed webhook retry logic"]);

    // Once idle: "live" spans are ignored and quick-model lookup failures still return cached hits.
    const meta = storage.chatMeta.get(1)!;
    delete meta.activeAgent;
    storage.chatMeta.put(meta);
    spy.mockClear();

    const idleLive = await nameChatActivitySpans(
      makeCtx(storage, { nextSequence, active: false }),
      1,
      [{ kind: "live", firstSequence: 1, lastSequence: 2 }],
    );
    expect(idleLive).toEqual({});
    expect(spy).not.toHaveBeenCalled();

    const lookupFailRes = await nameChatActivitySpans(
      makeCtx(storage, {
        nextSequence,
        getCallerQuickModel: async () => { throw new Error("user DO unavailable"); },
      }),
      1,
      [
        { kind: "phase", firstSequence: 1, lastSequence: 1 },
        { kind: "rollup", firstSequence: 1, lastSequence: 2 },
      ],
    );
    expect(lookupFailRes).toEqual({ "p:1:1": "Fixed webhook retry logic" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("drops writes when chat is deleted or an open span becomes active during inference, and handles provider/JSON errors", async () => {
    const storage = makeOverseerStorage(makeMockStorage());
    const { nextSequence } = seedChat(storage, 1);

    let fetchStarted = false;
    const { spy } = spyFetch(async () => {
      fetchStarted = true;
      storage.chatMeta.delete(1);
      return makeSseResponse(JSON.stringify({ "p:1:1": "Should not persist" }));
    });
    expect(await nameChatActivitySpans(makeCtx(storage, { nextSequence }), 1, [
      { kind: "phase", firstSequence: 1, lastSequence: 1 },
    ])).toEqual({});
    expect(fetchStarted).toBe(true);
    expect([...storage.chatActivityTitles.list()]).toEqual([]);

    seedChat(storage, 2);
    spy.mockImplementationOnce(async () => {
      const m = storage.chatMeta.get(2)!;
      m.activeAgent = AGENT;
      storage.chatMeta.put(m);
      return makeSseResponse(JSON.stringify({ "r:1:2": "Stale while active" }));
    });
    expect(await nameChatActivitySpans(makeCtx(storage, { nextSequence }), 2, [
      { kind: "rollup", firstSequence: 1, lastSequence: 2 },
    ])).toEqual({});
    expect([...storage.chatActivityTitles.list()]).toEqual([]);

    seedChat(storage, 3);
    spy.mockImplementationOnce(async () => new Response("rate limited", { status: 429 }));
    expect(await nameChatActivitySpans(makeCtx(storage, { nextSequence }), 3, [
      { kind: "phase", firstSequence: 1, lastSequence: 1 },
    ])).toEqual({});

    spy.mockImplementationOnce(async () =>
      makeSseResponse(JSON.stringify({ "p:1:1": "Rotated sk-ant-secret12345678901234567890" })),
    );
    expect(await nameChatActivitySpans(makeCtx(storage, { nextSequence }), 3, [
      { kind: "phase", firstSequence: 1, lastSequence: 1 },
    ])).toEqual({});

    spy.mockImplementationOnce(async () => makeSseResponse("not json"));
    expect(await nameChatActivitySpans(makeCtx(storage, { nextSequence }), 3, [
      { kind: "phase", firstSequence: 1, lastSequence: 1 },
    ])).toEqual({});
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
    expect(readPageActivityTitles(storage, 1, [{ sequence: 10 }, { sequence: 20 }])).toBeUndefined();
    expect(readPageActivityTitles(storage, 1, [{ sequence: 100 }])).toBeUndefined();
    expect(readPageActivityTitles(storage, 1, [])).toBeUndefined();
  });
});
