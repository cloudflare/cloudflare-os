// Agent memory in a chat: the "memory" message the agent writes before the model request that
// first sees a memory, and what each request then holds.
//
// Runs agent turns against a real OverseerDurableObject (the TEST_OVERSEER binding) and a
// scripted model. The always-available connection's facet is the only fake: a gatekeeper class
// cannot be minted in a test.

import {env} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";
import {describe, expect, it, vi} from "vitest";
import {
  createFauxCore, fauxAssistantMessage, fauxText, type AssistantMessage, type Message,
} from "@earendil-works/pi-ai";
import type {AiChatAuthorInfo, AiChatMessage} from "@gadgets/workshop-shared/api";
import {
  AGENT_MEMORY_MAX_ENTRIES, AGENT_MEMORY_MAX_ENTRY_LENGTH, AGENT_MEMORY_MAX_LENGTH,
  type AgentMemoryEntry, type Gatekeeper,
} from "@gadgets/workshop-shared/gatekeeper";
import type {OverseerDurableObject} from "../src/overseer";
import type {GatekeeperRecord} from "../src/storage-schema/overseer-storage";
import {runAgent} from "../src/agent";
import {
  formatAgentMemory, normalizeAgentMemory, type AgentMemoryMessage,
} from "../src/agent-catalog";
import {earlierMessageFiles} from "../src/agent-compaction";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

type Impl = OverseerDurableObject["impl"];
const OWNER: AiChatAuthorInfo = {type: "user", id: "owner@example.com", name: "Owner"};
const AGENT: AiChatAuthorInfo = {type: "agent", id: "faux-model", name: "Faux"};
const CHAT = 1;
const CONNECTION = 1;
const BINDING = "CONTEXT";

const entry = (key: string, text: string, day: number): AgentMemoryEntry =>
    ({key, text, updated: new Date(Date.UTC(2026, 10, day))});
const DOG = entry("dog", "Their dog is called Rex.", 3);
const CITY = entry("city", "They live in Lisbon.", 5);
const TEA = entry("tea", "They drink oolong tea.", 9);

// The account's memory as its gatekeeper holds it. `revision` undefined: Memory is turned off.
type Account = {
  revision: string | undefined;
  entries: AgentMemoryEntry[];
  failRead: boolean;
  reads: number;
  // What a read waits for before it answers, if set.
  held?: Promise<void>;
};

// Runs `test` in a workspace that nobody but its owner can open, whose one always-available
// connection keeps `account`'s memory, with one chat whose turn its owner's message started.
async function withMemory(test: (impl: Impl, account: Account) => Promise<void>): Promise<void> {
  await runInDurableObject(env.TEST_OVERSEER.getByName(crypto.randomUUID()), async instance => {
    let impl = instance.impl;
    let account: Account = {revision: "rev-1", entries: [DOG, CITY], failRead: false, reads: 0};
    let facet = {
      describe: async () => ({
        title: "Context", url: "https://example.com", snippet: "",
        suggestedBindingName: BINDING, tsType: "Context",
      }),
      // A catalog with an entry is shown to the agent, so anything riding in it would show too.
      getAgentCatalog: async () => ({
        entries: [{id: "notes", title: "Notes", description: "A collection."}],
        ...(account.revision === undefined ? {} : {memoryRevision: account.revision}),
      }),
      readAgentMemory: async () => {
        account.reads++;
        await account.held;
        if (account.failRead) throw new Error("the account is unreachable");
        return account.revision === undefined ? null : {
          revision: account.revision, entries: account.entries,
          instructions: "Save with remember(key, text).",
        };
      },
    } satisfies Required<Pick<Gatekeeper<never>, "describe" | "getAgentCatalog" | "readAgentMemory">>;
    impl.getGatekeeperFacet = (async () => facet) as unknown as Impl["getGatekeeperFacet"];
    impl.storage.gatekeepers.put({
      id: CONNECTION, resourceTitle: "Context", class: {} as unknown as GatekeeperRecord["class"],
      creationSpec: {type: "ambient", vendorId: "context", accountId: 1},
    });
    impl.ownerProfileId = OWNER.id;
    impl.storage.chatMeta.put({id: CHAT, title: "Chat", started: new Date(0), lastActive: new Date(0)});
    startTurn(impl, false);
    await test(impl, account);
  });
}

// The record of the chat's running turn, which says whether a person's message started it.
const startTurn = (impl: Impl, callbackInitiated: boolean) => impl.storage.activeAgents.put({
  chatId: CHAT, initiatorUserId: "owner", modelId: AGENT.id, initiator: OWNER, callbackInitiated,
});

const say = (impl: Impl, message: string) =>
    impl.addChatMessages(CHAT, OWNER, [{type: "message", message}]);
const reply = (text = "Done.") => fauxAssistantMessage(fauxText(text));

// One scripted model for every turn: a replayed message names the model that wrote it.
const faux = createFauxCore({models: [{id: "faux-model"}]});

// Runs one turn against scripted model responses, and returns each request's messages as the
// model is sent them. A message's timestamp is not sent, and a replayed record's differs from
// the one it had when written.
async function turn(impl: Impl, ...responses: AssistantMessage[]): Promise<object[][]> {
  faux.setResponses(responses);
  let requests: Message[][] = [];
  await runAgent(impl, {
    model: faux.getModel(),
    stream: (model, context, options) => {
      requests.push(structuredClone(context.messages));
      return faux.stream(model, context, options);
    },
  }, CHAT, AGENT, new AbortController().signal, OWNER,
      {provider: "cloudflare", model: "faux-model", apiToken: ""});
  return requests.map(request => request.map(({timestamp: _, ...sent}) => sent));
}

async function compact(impl: Impl, summary: string): Promise<object[][]> {
  impl.addChatMessages(CHAT, OWNER, [{
    type: "slashCommand", request: {id: {builtin: true, commandId: "compact"}, args: ""},
  }]);
  return await turn(impl, reply(summary));
}

const memoryRows = (impl: Impl) => [...impl.storage.chats.list()].flatMap(
    (row): AgentMemoryMessage[] => row.type === "memory" ? [row] : []);
const times = (request: object[], text: string) => JSON.stringify(request).split(text).length - 1;
const marks = (impl: Impl) => ({
  chat: impl.storage.chatMeta.get(CHAT)?.holdsOwnerPrivateData,
  workspace: impl.storage.ownerPrivateData.get(),
});

describe("agent memory in a chat", () => {
  it("is added after everything the model was sent, and changes none of it",
      () => withMemory(async (impl, account) => {
    say(impl, "Hello.");
    let [first] = await turn(impl, reply());
    expect(memoryRows(impl)).toMatchObject([{bindingName: BINDING, revision: "rev-1"}]);
    expect(times(first, DOG.text)).toBe(1);
    expect(times(first, CITY.text)).toBe(1);
    // The revision is the Workshop's own: no request shows it, and it changes no catalog.
    expect(times(first, "rev-1")).toBe(0);

    say(impl, "Once more.");
    let [second] = await turn(impl, reply());
    expect(second.slice(0, first.length)).toEqual(first);

    // A change reaches the model as what changed, after everything it was sent before.
    account.revision = "rev-2";
    account.entries = [CITY, TEA];
    say(impl, "And again.");
    let [third] = await turn(impl, reply());
    expect(third.slice(0, second.length)).toEqual(second);
    expect(times(third, TEA.text)).toBe(1);
    expect(times(third, CITY.text)).toBe(1);
    expect(JSON.stringify(third.slice(second.length))).toContain(DOG.key);
    expect([...impl.storage.chats.list()].some(row => row.type === "catalogChange")).toBe(false);
  }));

  it("reads the memory once while its revision stays the same",
      () => withMemory(async (impl, account) => {
    say(impl, "Hello.");
    await turn(impl, reply());
    say(impl, "Once more.");
    await turn(impl, reply());
    expect(account.reads).toBe(1);
    expect(memoryRows(impl)).toHaveLength(1);
  }));

  it("marks the chat and the workspace when it holds entries, and neither when it is empty",
      () => withMemory(async (impl, account) => {
    account.entries = [];
    say(impl, "Hello.");
    await turn(impl, reply());
    expect(memoryRows(impl)).toMatchObject([{revision: "rev-1", entries: []}]);
    expect(marks(impl)).toEqual({chat: undefined, workspace: undefined});

    account.revision = "rev-2";
    account.entries = [DOG];
    say(impl, "Once more.");
    await turn(impl, reply());
    expect(memoryRows(impl)).toHaveLength(2);
    expect(marks(impl)).toEqual({chat: true, workspace: "held"});
  }));

  it.each([
    ["a chat an agent spawner started", async (impl: Impl) => {
      impl.storage.chatMeta.put({...impl.getChatMetaOrThrow(CHAT), spawnerId: 9});
    }],
    ["a turn a callback started", async (impl: Impl) => startTurn(impl, true)],
    ["a workspace someone else can open", async (impl: Impl) => {
      await (await impl.getSharingManager()).createShareLink(
          {caller: {profileId: OWNER.id, isOwner: true}, grant: "workspace"});
    }],
  ])("is not read for %s", (_name, arrange) => withMemory(async (impl, account) => {
    await arrange(impl);
    say(impl, "Hello.");
    let [request] = await turn(impl, reply());

    expect(request).toBeDefined();
    expect(account.reads).toBe(0);
    expect(memoryRows(impl)).toEqual([]);
    expect(times(request, DOG.text)).toBe(0);
    expect(marks(impl)).toEqual({chat: undefined, workspace: undefined});
  }));

  it("is not written when the workspace is shared while the read is under way",
      () => withMemory(async (impl, account) => {
    let release = Promise.withResolvers<void>();
    account.held = release.promise;
    say(impl, "Hello.");
    let running = turn(impl, reply());
    await vi.waitFor(() => expect(account.reads).toBe(1));
    await (await impl.getSharingManager()).createShareLink(
        {caller: {profileId: OWNER.id, isOwner: true}, grant: "workspace"});
    release.resolve();

    let [request] = await running;
    expect(times(request, DOG.text)).toBe(0);
    expect(memoryRows(impl)).toEqual([]);
    expect(marks(impl)).toEqual({chat: undefined, workspace: undefined});
  }));

  it("writes nothing when the read fails, lets the turn finish, and reads again next turn",
      () => withMemory(async (impl, account) => {
    account.failRead = true;
    say(impl, "Hello.");
    let [request] = await turn(impl, reply("Answered anyway."));
    expect(request).toBeDefined();
    expect(memoryRows(impl)).toEqual([]);
    expect(marks(impl)).toEqual({chat: undefined, workspace: undefined});
    expect([...impl.storage.chats.list()].at(-1)).toMatchObject({message: "Answered anyway."});

    account.failRead = false;
    say(impl, "Once more.");
    let [next] = await turn(impl, reply());
    expect(memoryRows(impl)).toHaveLength(1);
    expect(times(next, DOG.text)).toBe(1);
  }));

  it.each([
    ["is turned off", (_impl: Impl, account: Account) => { account.revision = undefined; }],
    ["is disconnected", (impl: Impl) => { impl.storage.gatekeepers.delete(CONNECTION); }],
  ])("says once that the memory is gone when its account %s", (_name, end) =>
      withMemory(async (impl, account) => {
    say(impl, "Hello.");
    let [first] = await turn(impl, reply());

    end(impl, account);
    say(impl, "Once more.");
    let [second] = await turn(impl, reply());
    say(impl, "And again.");
    let [third] = await turn(impl, reply());

    let rows = memoryRows(impl);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual(expect.objectContaining({bindingName: BINDING, entries: []}));
    expect(rows[1].revision).toBeUndefined();
    expect(account.reads).toBe(1);
    // What the model was sent stays as it was, with the notice after it. (The system prompt is
    // left out of the comparison: it stops listing a resource the chat can no longer reach.)
    expect(second.slice(1, first.length)).toEqual(first.slice(1));
    expect(third.slice(0, second.length)).toEqual(second);
    expect(second.length).toBeGreaterThan(first.length + 2);
  }));

  it("tells any chat that the memory is gone, since that holds nothing private",
      () => withMemory(async (impl, account) => {
    say(impl, "Hello.");
    await turn(impl, reply());

    // The chat holds the memory, so the owner discloses before the workspace can be shared.
    impl.storage.ownerPrivateData.put("disclosed");
    await (await impl.getSharingManager()).createShareLink(
        {caller: {profileId: OWNER.id, isOwner: true}, grant: "workspace"});
    account.revision = undefined;
    say(impl, "Once more.");
    await turn(impl, reply());
    expect(memoryRows(impl)).toHaveLength(2);
    expect(memoryRows(impl)[1].revision).toBeUndefined();
  }));

  it("is never read through a connection that is not always available",
      () => withMemory(async (impl, account) => {
    impl.storage.gatekeepers.put({
      ...impl.storage.gatekeepers.get(CONNECTION)!,
      creationSpec: {type: "gatekeeper", vendorId: "context", resourceUrl: "https://example.com/x",
                     typeUrlPattern: "https://*"},
    });
    impl.storage.chatContext.put({...impl.getChatAgentContext(CHAT), bindings: {[BINDING]: CONNECTION}});

    expect(await impl.recordAgentMemory(CHAT, AGENT, BINDING, "rev-1")).toBeUndefined();
    expect(account.reads).toBe(0);
    expect(memoryRows(impl)).toEqual([]);
  }));
});

describe("agent memory across a compaction", () => {
  it("gives the first request the whole memory again when no kept message holds it, and the " +
     "summary none of it", () => withMemory(async (impl, account) => {
    say(impl, "Remember the harbor.");
    await turn(impl, reply("The harbor is noted."));
    say(impl, "Carry on.");
    await turn(impl, reply());
    let [summarized] = await compact(impl, "They spoke of a harbor.");

    // The summarizer was given the conversation, and nothing of the memory.
    expect(times(summarized, "Remember the harbor.")).toBe(1);
    expect(times(summarized, DOG.text)).toBe(0);
    expect(times(summarized, CITY.text)).toBe(0);
    // Nor do the files that keep the summarized messages hold it.
    let commit = impl.loadChatHistory(CHAT).checkpoint?.earlierMessagesCommit;
    if (commit === undefined) throw new Error("the checkpoint kept no messages");
    let files = [...impl.gitCache.readCommitFiles(commit).values()].join("\n");
    expect(files).toContain("Remember the harbor.");
    expect(files).not.toContain(DOG.text);

    say(impl, "What is my dog called?");
    let [request] = await turn(impl, reply());
    expect(times(request, DOG.text)).toBe(1);
    expect(times(request, CITY.text)).toBe(1);
    // The revision had not changed: the read is for the list the summary dropped.
    expect(account.reads).toBe(2);
  }));

  it("gives the first request the whole memory from a kept message that recorded only a change",
      () => withMemory(async (impl, account) => {
    say(impl, "Hello.");
    await turn(impl, reply());

    // The memory changes, and the chat records the change behind a message nothing has answered,
    // so the compaction keeps both.
    account.revision = "rev-2";
    account.entries = [DOG, CITY, TEA];
    say(impl, "What do I drink?");
    await impl.recordAgentMemory(CHAT, AGENT, BINDING, "rev-2");
    await compact(impl, "They said hello.");
    let reads = account.reads;

    say(impl, "Go on.");
    let [request] = await turn(impl, reply());
    for (let {text} of [DOG, CITY, TEA]) expect(times(request, text)).toBe(1);
    expect(account.reads).toBe(reads);
    expect(memoryRows(impl)).toHaveLength(2);
  }));
});

describe("a gatekeeper's agent memory", () => {
  const memory = (entries: AgentMemoryEntry[]) =>
      ({revision: "r", instructions: "Use\nremember().", entries});

  it("is cut to the caps, loses malformed and repeated entries, and is sorted oldest first", () => {
    let normalized = normalizeAgentMemory(memory([
      entry("zebra", "later", 9),
      entry("apple", "same day, sorted by key", 9),
      entry("first", `two\nlines ${"x".repeat(AGENT_MEMORY_MAX_ENTRY_LENGTH)}`, 1),
      entry("Not A Key", "dropped", 2),
      entry("first", "repeated key", 2),
      entry("empty", " \n ", 2),
      {key: "undated", text: "dropped", updated: new Date(NaN)},
    ]));

    expect(normalized.entries.map(({key}) => key)).toEqual(["first", "apple", "zebra"]);
    expect(normalized.entries[0].text).toHaveLength(AGENT_MEMORY_MAX_ENTRY_LENGTH);
    expect(normalized.entries[0].text).not.toContain("\n");
    expect(normalized.instructions).not.toContain("\n");
  });

  it("never exceeds the entry count or the total length", () => {
    let many = Array.from({length: AGENT_MEMORY_MAX_ENTRIES + 5}, (_, index) =>
        entry(`key-${index}`, "x".repeat(AGENT_MEMORY_MAX_ENTRY_LENGTH), 1));
    let {entries} = normalizeAgentMemory(memory(many));
    expect(entries.length).toBeLessThanOrEqual(AGENT_MEMORY_MAX_ENTRIES);
    expect(entries.reduce((sum, {text}) => sum + text.length, 0))
        .toBeLessThanOrEqual(AGENT_MEMORY_MAX_LENGTH);
    expect(normalizeAgentMemory(memory(Array.from({length: AGENT_MEMORY_MAX_ENTRIES + 5},
        (_, index) => entry(`key-${index}`, "x", 1)))).entries).toHaveLength(AGENT_MEMORY_MAX_ENTRIES);
  });

  const row = (revision: string | undefined, entries: AgentMemoryEntry[]): AgentMemoryMessage =>
      ({type: "memory", bindingName: BINDING, revision, instructions: "Use remember().", entries});

  it("is shown whole first, and then as what was added, changed and removed", () => {
    let whole = formatAgentMemory(row("1", [DOG, CITY]), undefined);
    expect(whole).toContain(BINDING);
    expect(whole).toContain("Use remember().");
    expect(whole.indexOf(DOG.text)).toBeLessThan(whole.indexOf(CITY.text));

    // The dog entry goes, the city changes, tea is new, and the cat stays as it was.
    let cat = entry("cat", "Their cat is called Tom.", 4);
    let moved = {...CITY, text: "They live in Porto."};
    let before = row("1", [DOG, cat, CITY]), after = row("2", [cat, moved, TEA]);
    let change = formatAgentMemory(after, before);
    expect(change).toContain(moved.text);
    expect(change).toContain(TEA.text);
    expect(change).toContain(DOG.key);
    for (let unchangedOrGone of [DOG.text, CITY.text, cat.text, "Use remember()."]) {
      expect(change).not.toContain(unchangedOrGone);
    }

    // Shown whole again once the model was told to disregard what it had.
    expect(formatAgentMemory(row("3", [DOG]), row(undefined, []))).toContain("Use remember().");
    expect(formatAgentMemory(row(undefined, []), row("1", [DOG]))).not.toContain(DOG.text);
    // The same two messages always give the same text.
    expect(formatAgentMemory(structuredClone(after), structuredClone(before))).toBe(change);
  });

  it("is left out of the files that keep a chat's earlier messages", () => {
    let rows: AiChatMessage[] = [{
      chatId: CHAT, sequence: 0, timestamp: new Date(0), author: AGENT, ...row("1", [DOG]),
    }];
    expect(earlierMessageFiles(rows, 1).size).toBe(0);
  });
});
