// A pin declaration re-roots its gadget: every fold of a chat's log restarts the gadget's content
// at the declared commit, dropping what earlier messages changed in it. Most of these tests write
// the log by hand, in the shape an update from mainline writes it -- a merge commit `M = [H, S]`
// declared as the pin's base, with the head it merged as the declaration's `mergedCommit` -- so
// that they can also build what nothing writes any more, such as an update from before merges
// were commits. The last suite runs the real update, for what the agent is told of it. Runs the
// real OverseerImpl, and for the agent's fold the real runAgent with pi's faux provider standing
// in for the model.

import { describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type Context,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { PROPERTY_RUN_OPTIONS } from "@gadgets/scripts/property-runs";
import { keyString } from "@gadgets/typed-storage";
import type {
  AiChatAuthorInfo, AiChatMessage, AiChatMessageBody, ChatGadgetPinState,
} from "@gadgets/workshop-shared/api";
import {
  applyCodeChange, composeEpochChanges, diffFiles, type CodeContent,
} from "@gadgets/workshop-shared/code-change";
import { runAgent } from "../src/agent";
import { buildCompactionState } from "../src/agent-compaction";
import { releaseMergeHeader, releasesMergedBy } from "../src/blueprint-release";
import type { OverseerDurableObject } from "../src/overseer.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const USER: AiChatAuthorInfo = { type: "user", id: "alice@example.com", name: "Alice" };
const USER_META = { profile: USER };
const GADGET = 1;
const CHAT = 1;

let doCounter = 0;
async function withImpl(fn: (impl: any) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`chat-reroot-${++doCounter}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    await fn((instance as unknown as { impl: any }).impl);
  });
}

let commitCounter = 0;
async function commitFiles(
    impl: any, files: Record<string, string>, parents: string[] = []): Promise<string> {
  return await impl.gitCache.writeFilesAsCommit(new Map(Object.entries(files)), {
    parents,
    author: { name: "Alice", email: "alice@example.com" },
    message: `test commit ${++commitCounter}`,
    timestamp: new Date(1700000000_000),
  });
}

function setHead(impl: any, commitId: string): void {
  impl.storage.gadgets.put({ ...impl.storage.gadgets.get(GADGET), commitId });
}

function head(impl: any): string {
  return impl.storage.gadgets.get(GADGET).commitId;
}

function chatMessages(impl: any, chatId = CHAT): AiChatMessage[] {
  return [...impl.storage.chats.list({ prefix: `${keyString(chatId)}.` })];
}

function pin(impl: any, chatId = CHAT): ChatGadgetPinState | undefined {
  return impl.storage.chatMeta.get(chatId).codeBase?.pins
      .find((p: ChatGadgetPinState) => p.gadgetId === GADGET);
}

function putMessage(impl: any, body: AiChatMessageBody, chatId = CHAT): number {
  let sequence = impl.nextChatSequence(chatId);
  impl.storage.chats.put(
      { chatId, sequence, timestamp: impl.getChatTimestamp(), author: USER, ...body });
  return sequence;
}

// The gadget's files as the chat holds them, rebuilt from the log rather than from the cache.
async function chatFiles(impl: any, chatId = CHAT): Promise<Record<string, string>> {
  impl.invalidateChatContent(chatId);
  let content = await impl.getCurrentChatContent(chatId, impl.storage.chatMeta.get(chatId));
  return Object.fromEntries(content.get(GADGET) ?? new Map());
}

async function commitTree(impl: any, commitId: string): Promise<CodeContent> {
  return new Map([[GADGET, impl.gitCache.readCommitFiles(commitId)]]);
}

// The user edits the chat's copy of the gadget from `before` to `after`, declaring the pin if
// the gadget has none yet. A `late` edit was typed before the editor heard of the accept that
// closed its stream: it is rooted where that stream ended (see ChatCodeBase.prior) and declares
// nothing, the gadget having been pinned there.
async function submitEdit(
    impl: any, before: Record<string, string>, after: Record<string, string>, chatId = CHAT,
    late = false): Promise<void> {
  let codeBase = impl.storage.chatMeta.get(chatId).codeBase ?? { generation: 0, revision: 0 };
  let content = (files: Record<string, string>): CodeContent =>
      new Map([[GADGET, new Map(Object.entries(files))]]);
  await impl.submitCodeChange(chatId, {
    generation: late ? codeBase.prior.generation : codeBase.generation,
    revision: late ? codeBase.prior.finalRevision : codeBase.revision,
    clientId: `cli-${codeBase.generation}`, seq: codeBase.revision + 1,
    ...(!late && pin(impl, chatId) === undefined
        ? { pins: [{ gadgetId: GADGET, baseCommit: head(impl) }] } : {}),
    change: diffFiles(content(before), content(after)),
  }, USER, "alice-user-do");
}

// The same, with the edit materialized into a message.
async function edit(impl: any, before: Record<string, string>, after: Record<string, string>)
    : Promise<number> {
  await submitEdit(impl, before, after);
  return impl.materializeChatChanges(CHAT)!.sequence;
}

// Brings the chat up to date with the gadget's head as an update from mainline does: commits
// the chat's files as `S` on the pin's base and the merged `files` as `M = [head, S]`, declares
// `{M, mergedCommit: head}` on a message recording the merge, and moves the live pin there with
// a destructive generation bump.
async function reroot(impl: any, files: Record<string, string>)
    : Promise<{ merge: string, snapshot: string, sequence: number }> {
  let current = pin(impl)!;
  let mainline = head(impl);
  let snapshot = await commitFiles(impl, await chatFiles(impl), [current.baseCommit]);
  let merge = await commitFiles(impl, files, [mainline, snapshot]);
  let sequence = putMessage(impl, {
    type: "changes",
    pins: [{ gadgetId: GADGET, baseCommit: merge, mergedCommit: mainline }],
    mainlineMerge: {
      conflictPaths: [],
      gadgets: [{
        gadgetId: GADGET, baseCommit: current.mergedCommit, chatCommit: snapshot,
        conflictPaths: [],
      }],
    },
  });
  impl.deleteAllChatChanges(CHAT);
  let meta = impl.storage.chatMeta.get(CHAT);
  let codeBase = meta.codeBase;
  codeBase.pins = codeBase.pins.map((p: ChatGadgetPinState) => p.gadgetId === GADGET
      ? { gadgetId: GADGET, baseCommit: merge, mergedCommit: mainline } : p);
  codeBase.generation += 1;
  codeBase.revision = 0;
  delete codeBase.prior;
  impl.storage.chatMeta.put(meta);
  return { merge, snapshot, sequence };
}

// Brings the chat up to date as an update from before re-roots did: the merge recorded as an
// ordinary change, the pin's `mergedCommit` advanced and nothing declared.
async function updateAsBefore(impl: any, files: Record<string, string>): Promise<void> {
  let change = diffFiles(new Map([[GADGET, new Map(Object.entries(await chatFiles(impl)))]]),
                         new Map([[GADGET, new Map(Object.entries(files))]]));
  putMessage(impl, { type: "changes", change, mainlineMerge: { conflictPaths: [] } });
  let meta = impl.storage.chatMeta.get(CHAT);
  meta.codeBase.pins.find((p: ChatGadgetPinState) => p.gadgetId === GADGET).mergedCommit =
      head(impl);
  impl.storage.chatMeta.put(meta);
  impl.invalidateChatContent(CHAT);
}

// Publishes a checkpoint compacting everything before `compactedTo`, as a compaction would.
// Returns its pins and the change it composes to.
function compact(impl: any, compactedTo: number) {
  let previous = impl.getActiveChatCompaction(CHAT);
  let messages = chatMessages(impl)
      .filter(msg => previous === undefined || msg.sequence >= previous.compactedTo);
  let checkpoint = { chatId: CHAT, compactedTo, summary: "Earlier work.",
                     ...buildCompactionState(messages, compactedTo, [], previous) };
  impl.storage.chatCompactions.put(checkpoint);
  impl.storage.chatMeta.put({ ...impl.storage.chatMeta.get(CHAT), compactedTo });
  return { pins: checkpoint.pins, proposedChange: impl.compactedChange(checkpoint) };
}

// Runs one agent turn, prompted by a new user message, in which the model makes `calls` and
// then stops. Returns the text of each call's result.
async function agentTurn(impl: any, calls: ReturnType<typeof fauxToolCall>[], chatId = CHAT)
    : Promise<string[]> {
  putMessage(impl, { type: "message", message: "Go." }, chatId);
  let faux = createFauxCore({ models: [{ id: "faux-model" }] });
  let contexts: Context[] = [];
  faux.setResponses([
    fauxAssistantMessage(calls, { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxText("Done.")),
  ].map(step => (context: TranscriptContext) => {
    contexts.push({ messages: structuredClone(context.messages) });
    return step;
  }));
  await runAgent(impl, { model: faux.getModel(), stream: faux.stream }, chatId,
      { type: "agent", id: "faux-model", name: "Faux" }, new AbortController().signal, USER,
      { provider: "cloudflare", model: "faux-model", apiToken: "" } as any);
  return contexts[1].messages.flatMap(message => message.role === "toolResult"
      ? [message.content.map(part => part.type === "text" ? part.text : "").join("")]
      : []).slice(-calls.length);
}

// The gadget's files as the agent's replay of the log reads them.
async function agentReads(impl: any, files: Record<string, string>, chatId = CHAT)
    : Promise<Record<string, string>> {
  let names = Object.keys(files);
  let texts = await agentTurn(impl, names.map(filename =>
      fauxToolCall("readFile", { workpiece: "APP", filename })), chatId);
  return Object.fromEntries(names.map((name, i) => [name, texts[i]]));
}

// Every fold of the chat's log agrees that the gadget holds `expected`.
async function expectLogFolds(impl: any, expected: Record<string, string>, chatId = CHAT)
    : Promise<void> {
  expect(Object.fromEntries((await impl.buildChatContent(chatId)).get(GADGET))).toEqual(expected);

  // The epoch's composed change, as a client folds it, over the live pin's tree.
  let messages = chatMessages(impl, chatId);
  let epoch = impl.storage.chatMeta.get(chatId).codeBase.epoch ?? -1;
  let reverted = new Set(messages.filter(msg => msg.type === "revert")
      .flatMap(revert => messages.filter(msg =>
          msg.sequence >= (revert as any).revertFrom && msg.sequence < revert.sequence))
      .map(msg => msg.sequence));
  let composed = composeEpochChanges(messages.filter(msg =>
      msg.type === "changes" && msg.sequence >= epoch && !reverted.has(msg.sequence)) as any);
  let base = await commitTree(impl, pin(impl, chatId)!.baseCommit);
  let folded = composed === undefined ? base : applyCodeChange(base, composed);
  expect(Object.fromEntries(folded.get(GADGET)!)).toEqual(expected);

  // A checkpoint of the whole log replays to it: its pins' trees, then its change.
  let state = buildCompactionState(messages, messages.at(-1)!.sequence + 1, [], undefined);
  let checkpointPin = state.pins!.find(p => p.gadgetId === GADGET)!;
  expect(checkpointPin.baseCommit).toBe(pin(impl, chatId)!.baseCommit);
  let replayed = await commitTree(impl, checkpointPin.baseCommit);
  let change = impl.compactedChange({ chatId, ...state });
  if (change) replayed = applyCodeChange(replayed, change);
  expect(Object.fromEntries(replayed.get(GADGET)!)).toEqual(expected);
}

// So do its content cache and the agent's replay.
async function expectEveryFold(impl: any, expected: Record<string, string>): Promise<void> {
  await expectLogFolds(impl, expected);
  expect(await chatFiles(impl)).toEqual(expected);
  expect(await agentReads(impl, expected)).toEqual(expected);
}

const H0_FILES = { "a.txt": "one\n", "b.txt": "bee\n" };
const CHAT_EDIT = { "a.txt": "one\nchat\n", "b.txt": "bee\n" };
const MAINLINE_EDIT = { "a.txt": "one\n", "b.txt": "bee\nmain\n" };
const MERGED = { "a.txt": "one\nchat\n", "b.txt": "bee\nmain\n" };

// A gadget at H0 and a chat that edited it, pinned there, with mainline since moved on to H1.
async function staleChat(impl: any): Promise<{ h0: string, h1: string }> {
  let h0 = await commitFiles(impl, H0_FILES);
  impl.storage.gadgets.put({
    type: "gadget", id: GADGET, title: "App", created: new Date(0), bindingName: "APP",
    bindings: {}, commitId: h0,
  });
  impl.storage.chatMeta.put(
      { id: CHAT, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });
  await edit(impl, H0_FILES, CHAT_EDIT);
  let h1 = await commitFiles(impl, MAINLINE_EDIT, [h0]);
  setHead(impl, h1);
  return { h0, h1 };
}

describe("a pin declaration re-roots its gadget", () => {
  it("every fold agrees on the content after a re-root, and after it is reverted",
      () => withImpl(async impl => {
    let { h0 } = await staleChat(impl);
    let { sequence } = await reroot(impl, MERGED);
    await edit(impl, MERGED, { ...MERGED, "b.txt": "bee\nmain\nmore\n" });
    await expectEveryFold(impl, { ...MERGED, "b.txt": "bee\nmain\nmore\n" });

    // Reverting the re-root brings back the declaration before it, the changes recorded
    // since, and the mainline commit the chat had merged before it. So the chat is stale again.
    await impl.revertChanges(CHAT, sequence, USER);
    expect(pin(impl)).toEqual({ gadgetId: GADGET, baseCommit: h0, mergedCommit: h0 });
    await expectEveryFold(impl, CHAT_EDIT);
    expect(await impl.mergeChanges(CHAT, USER_META, "alice-user-do"))
        .toEqual({ outcome: "stale" });
  }));

  it("a checkpoint taken after a re-root replays to the same content, and one before it too",
      () => withImpl(async impl => {
    await staleChat(impl);
    let { merge, sequence } = await reroot(impl, MERGED);
    let expected = { ...MERGED, "b.txt": "bee\nmain\nmore\n" };

    // Before: the checkpoint holds the edit the re-root drops, and the tail's re-root drops it.
    compact(impl, sequence);
    await edit(impl, MERGED, expected);
    expect(await agentReads(impl, expected)).toEqual(expected);

    // After: the checkpoint is rooted at the merge, and drops its predecessor's edit too.
    let state = compact(impl, chatMessages(impl).at(-1)!.sequence + 1);
    expect(state.pins).toEqual(
        [{ gadgetId: GADGET, baseCommit: merge, mergedCommit: head(impl) }]);
    expect(state.proposedChange).toEqual(diffFiles(
        new Map([[GADGET, new Map(Object.entries(MERGED))]]),
        new Map([[GADGET, new Map(Object.entries(expected))]])));
    expect(await agentReads(impl, expected)).toEqual(expected);
  }));

  it("makes the agent read a file again that the re-root changed, before it edits it",
      () => withImpl(async impl => {
    await staleChat(impl);
    expect(await agentReads(impl, CHAT_EDIT)).toEqual(CHAT_EDIT);
    await reroot(impl, { "a.txt": "one\nchat\n", "b.txt": "bee\nmain\n" });

    // a.txt is as the agent read it; b.txt is not.
    let [kept, refused] = await agentTurn(impl, [
      fauxToolCall("editFile",
          { workpiece: "APP", filename: "a.txt", textToReplace: "chat", replacement: "chat!" }),
      fauxToolCall("editFile",
          { workpiece: "APP", filename: "b.txt", textToReplace: "bee", replacement: "bee!" }),
    ]);
    expect(kept).toContain("success");
    expect(refused).toContain("You must read a file before you can edit it.");
  }));
});

describe("accepting a re-rooted chat", () => {
  it("makes the merge commit the head when nothing was edited since", () => withImpl(async impl => {
    await staleChat(impl);
    let { merge } = await reroot(impl, MERGED);
    expect(await impl.mergeChanges(CHAT, USER_META, "alice-user-do"))
        .toEqual({ outcome: "merged" });
    expect(head(impl)).toBe(merge);
    expect(chatMessages(impl).at(-1)).toMatchObject(
        { type: "merge", commits: [{ gadgetId: GADGET, commitId: merge }] });
  }));

  it("commits on top of the merge commit when something was edited since",
      () => withImpl(async impl => {
    await staleChat(impl);
    let { merge } = await reroot(impl, MERGED);
    let edited = { ...MERGED, "b.txt": "bee\nmain\nmore\n" };
    await edit(impl, MERGED, edited);
    expect(await impl.mergeChanges(CHAT, USER_META, "alice-user-do"))
        .toEqual({ outcome: "merged" });
    expect(Object.fromEntries(impl.gitCache.readCommitFiles(head(impl)))).toEqual(edited);
    expect(impl.gitCache.readCommitObject(head(impl)).parents).toEqual([merge]);
  }));

  it("moves the head to the merge commit though a checkpoint covers the re-root",
      () => withImpl(async impl => {
    await staleChat(impl);
    let { merge } = await reroot(impl, MERGED);
    // The checkpoint holds the pin and nothing else: the re-root dropped the only change.
    let state = compact(impl, chatMessages(impl).at(-1)!.sequence + 1);
    expect(state.proposedChange).toBeUndefined();
    expect(await impl.mergeChanges(CHAT, USER_META, "alice-user-do"))
        .toEqual({ outcome: "merged" });
    expect(head(impl)).toBe(merge);
  }));

  it("still adds a release that the merge commit's history lacks, and marks the commit",
      () => withImpl(async impl => {
    await staleChat(impl);
    // A blueprint proposal recorded before proposals were merge commits: the release is only
    // named, and accept is what gives the gadget's history the release as a parent.
    let release = await commitFiles(impl, { "a.txt": "released\n" });
    putMessage(impl, {
      type: "changes",
      blueprintMerges: [{
        gadgetId: GADGET, blueprintId: "blueprint-id", title: "Starter", version: 1,
        commitId: release, kind: "follow", conflictPaths: [],
      }],
    });
    let { merge } = await reroot(impl, MERGED);
    expect(await impl.mergeChanges(CHAT, USER_META, "alice-user-do"))
        .toEqual({ outcome: "merged" });
    let accepted = head(impl);
    expect(impl.gitCache.readCommitObject(accepted).parents).toEqual([merge, release]);
    expect(releasesMergedBy(impl.gitCache.readLocalObject(accepted).payload, accepted))
        .toEqual([release]);
    expect(impl.storage.gadgets.get(GADGET).upstream)
        .toEqual({ blueprintId: "blueprint-id", commitId: release });
  }));

  it("adds nothing for a release the merge commit's history already holds",
      () => withImpl(async impl => {
    await staleChat(impl);
    let release = await commitFiles(impl, { "a.txt": "released\n" });
    putMessage(impl, {
      type: "changes",
      blueprintMerges: [{
        gadgetId: GADGET, blueprintId: "blueprint-id", title: "Starter", version: 1,
        commitId: release, kind: "follow", conflictPaths: [],
      }],
    });
    // The merge commit merges the release, as an applied blueprint's will.
    let merge = await impl.gitCache.writeFilesAsCommit(
        new Map(Object.entries(MAINLINE_EDIT)), {
          parents: [head(impl), release], headers: [releaseMergeHeader(release)],
          author: { name: "Alice", email: "alice@example.com" }, message: "Merge blueprint",
          timestamp: new Date(1700000000_000),
        });
    let current = pin(impl)!;
    putMessage(impl, {
      type: "changes", pins: [{ gadgetId: GADGET, baseCommit: merge, mergedCommit: head(impl) }],
    });
    let meta = impl.storage.chatMeta.get(CHAT);
    meta.codeBase.pins = [{ ...current, baseCommit: merge, mergedCommit: head(impl) }];
    meta.codeBase.generation += 1;
    impl.storage.chatMeta.put(meta);

    expect(await impl.mergeChanges(CHAT, USER_META, "alice-user-do"))
        .toEqual({ outcome: "merged" });
    expect(head(impl)).toBe(merge);
  }));

  it("accepts a pin that an update from before re-roots advanced, as it did",
      () => withImpl(async impl => {
    let { h1 } = await staleChat(impl);
    await updateAsBefore(impl, MERGED);
    expect(pin(impl)!.mergedCommit).toBe(h1);
    expect(await impl.mergeChanges(CHAT, USER_META, "alice-user-do"))
        .toEqual({ outcome: "merged" });
    expect(Object.fromEntries(impl.gitCache.readCommitFiles(head(impl)))).toEqual(MERGED);
    expect(impl.gitCache.readCommitObject(head(impl)).parents).toEqual([h1]);
  }));
});

// Two re-roots of a stale chat, the second after mainline moved again.
async function twoReroots(impl: any) {
  let { h0, h1 } = await staleChat(impl);
  let first = await reroot(impl, MERGED);
  let h2 = await commitFiles(impl, { ...MAINLINE_EDIT, "c.txt": "sea\n" }, [h1]);
  setHead(impl, h2);
  let second = await reroot(impl, { ...MERGED, "c.txt": "sea\n" });
  return { h0, h1, first, second };
}

describe("reverting a re-root", () => {
  it("leaves mergedCommit where an update from before re-roots put it",
      () => withImpl(async impl => {
    let { h0, h1 } = await staleChat(impl);
    await updateAsBefore(impl, MERGED);

    // Mainline moves again, and this time the chat is re-rooted. Its declaration from before
    // still says the pin's mergedCommit was h0, but the chat's content had merged h1.
    let h2 = await commitFiles(impl, { ...MAINLINE_EDIT, "c.txt": "sea\n" }, [h1]);
    setHead(impl, h2);
    let { sequence } = await reroot(impl, { ...MERGED, "c.txt": "sea\n" });

    await impl.revertChanges(CHAT, sequence, USER);
    expect(pin(impl)).toEqual({ gadgetId: GADGET, baseCommit: h0, mergedCommit: h1 });
    expect(await chatFiles(impl)).toEqual(MERGED);
  }));

  it("puts back what the earliest of the re-roots it covers records", async () => {
    // Both at once: back to where the chat was before either.
    await withImpl(async impl => {
      let { h0, first } = await twoReroots(impl);
      await impl.revertChanges(CHAT, first.sequence, USER);
      expect(pin(impl)).toEqual({ gadgetId: GADGET, baseCommit: h0, mergedCommit: h0 });
      expect(await chatFiles(impl)).toEqual(CHAT_EDIT);
    });
    // The second alone: back to the first.
    await withImpl(async impl => {
      let { h1, first, second } = await twoReroots(impl);
      await impl.revertChanges(CHAT, second.sequence, USER);
      expect(pin(impl)).toEqual({ gadgetId: GADGET, baseCommit: first.merge, mergedCommit: h1 });
      expect(await chatFiles(impl)).toEqual(MERGED);
    });
  });
});

describe("reverting across a compaction checkpoint", () => {
  // A revert changes what the chat proposes, not what was said: the checkpoint keeps its
  // summary, and its code is refolded so that the agent's replay agrees with every other fold.
  it("keeps the checkpoint's summary and refolds its code", () => withImpl(async impl => {
    await staleChat(impl);
    let { sequence } = await reroot(impl, MERGED);
    let edited = { ...MERGED, "b.txt": "bee\nmain\nmore\n" };
    await edit(impl, MERGED, edited);
    let compactedTo = chatMessages(impl).at(-1)!.sequence + 1;
    compact(impl, compactedTo);

    await impl.revertChanges(CHAT, sequence, USER);
    expect(impl.storage.chatMeta.get(CHAT).compactedTo).toBe(compactedTo);
    expect(impl.getActiveChatCompaction(CHAT))
        .toMatchObject({ compactedTo, summary: "Earlier work." });
    await expectEveryFold(impl, CHAT_EDIT);
  }));

  // A revert seeds the refold from the newest checkpoint it leaves alone, and each checkpoint
  // above it from the one before, as just refolded.
  it("refolds every checkpoint above the revert", () => withImpl(async impl => {
    await staleChat(impl);
    let second = { ...CHAT_EDIT, "b.txt": "bee\ntwo\n" };
    let third = { ...second, "b.txt": "bee\ntwo\nthree\n" };
    let secondSequence = await edit(impl, CHAT_EDIT, second);
    compact(impl, secondSequence + 1);
    let thirdSequence = await edit(impl, second, third);
    compact(impl, thirdSequence + 1);

    await impl.revertChanges(CHAT, thirdSequence, USER);
    await expectEveryFold(impl, second);
    await impl.revertChanges(CHAT, secondSequence, USER);
    await expectEveryFold(impl, CHAT_EDIT);
  }));
});

describe("what the agent is told of a revert", () => {
  it("names the first change a revert discarded, not one an earlier revert did",
      () => withImpl(async impl => {
    await staleChat(impl);
    await impl.revertChanges(CHAT, 0, USER);
    await edit(impl, MAINLINE_EDIT, { ...MAINLINE_EDIT, "a.txt": "two\n" });
    await impl.revertChanges(CHAT, 0, USER);

    let reverts = (await observations(impl)).filter(text => text.startsWith("The user reverted"));
    expect(reverts).toEqual([
      expect.stringContaining("starting from change 0 onward"),
      expect.stringContaining("starting from change 1 onward"),
    ]);
  }));
});

describe("what the agent is told of a denial", () => {
  it("names the action the user denied", () => withImpl(async impl => {
    impl.storage.chatMeta.put(
        { id: CHAT, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });
    putMessage(impl, { type: "actionDenied", actionId: 3, title: "Send the email" });
    expect(await observations(impl)).toEqual([
      `The user denied a pending change in this conversation, "Send the email". It will not ` +
          `be applied, and reads no longer reflect it.`,
    ]);
  }));

  it("says a denied action may have taken effect when its outcome was unknown", () =>
      withImpl(async impl => {
    impl.storage.chatMeta.put(
        { id: CHAT, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });
    putMessage(impl, {
      type: "actionDenied", actionId: 3, title: "Send the email", outcomeUnknown: true,
    });
    expect(await observations(impl)).toEqual([
      `The user denied a pending change in this conversation, "Send the email". An earlier ` +
          `attempt to apply it may have taken effect anyway, so check the resource before ` +
          `making the change again.`,
    ]);
  }));
});

// What the agent is shown of the user's changes at the start of its next turn: the results of
// the observeUserChanges calls that replay inserts, in order.
async function observations(impl: any): Promise<string[]> {
  putMessage(impl, { type: "message", message: "Go." });
  let faux = createFauxCore({ models: [{ id: "faux-model" }] });
  let contexts: Context[] = [];
  faux.setResponses([(context: TranscriptContext) => {
    contexts.push({ messages: structuredClone(context.messages) });
    return fauxAssistantMessage(fauxText("Done."));
  }]);
  await runAgent(impl, { model: faux.getModel(), stream: faux.stream }, CHAT,
      { type: "agent", id: "faux-model", name: "Faux" }, new AbortController().signal, USER,
      { provider: "cloudflare", model: "faux-model", apiToken: "" } as any);
  return contexts[0].messages.flatMap(message =>
      message.role === "toolResult" && message.toolName === "observeUserChanges"
          ? [message.content.map(part => part.type === "text" ? part.text : "").join("")]
          : []);
}

// The update from mainline the chat last recorded, and its commits for the gadget.
function lastUpdate(impl: any) {
  let message = chatMessages(impl).filter(msg => msg.type === "changes" && msg.mainlineMerge)
      .at(-1) as any;
  let [entry] = message.mainlineMerge.gadgets;
  let [declaration] = message.pins;
  return {
    base: entry.baseCommit, mainline: declaration.mergedCommit ?? declaration.baseCommit,
    chat: entry.chatCommit, result: declaration.baseCommit,
  };
}

// The agent's summary of an update, as it is given for the commits of `lastUpdate()`.
function summary(impl: any, lists: string[]): string {
  let { base, mainline, chat, result } = lastUpdate(impl);
  return [
    `The user updated this chat with the changes accepted from other chats since it was last ` +
        `brought up to date.`,
    ``,
    `The files of \`env.APP\` in this chat are now the result of a three-way merge.`,
    ``,
    `The commits that were merged, and the result:`,
    `* merged base, the version this chat was last based on: ${base}`,
    `* mainline, with the other chats' changes: ${mainline}`,
    `* this chat, before the update: ${chat}`,
    `* the result, which this chat's files now start from: ${result}`,
    ``,
    `To see what changed from one commit to another, run in \`executeCode\`:`,
    `  (await env.GIT.newWorktree("<to>")).diff("<from>")`,
    `From merged base to mainline is what the other chats changed. From this chat before the ` +
        `update to the result is what the update did to this chat's files.`,
    ...lists,
  ].join("\n");
}

describe("what the agent is told of an update from mainline", () => {
  // The chat's own file, one that both sides change, and one that only mainline changes.
  const BASE = { "a.txt": "one\n", "both.txt": "1\n2\n3\n4\n5\n", "main.txt": "main\n" };
  const CHATS = { ...BASE, "a.txt": "one\nchat\n", "both.txt": "1\nchat\n3\n4\n5\n" };

  // A gadget at H0 = BASE and a chat that changed it to CHATS, with mainline since moved on to
  // `mainline`. The chat is then updated.
  async function update(impl: any, mainline: Record<string, string>): Promise<void> {
    let h0 = await commitFiles(impl, BASE);
    impl.storage.gadgets.put({
      type: "gadget", id: GADGET, title: "App", created: new Date(0), bindingName: "APP",
      bindings: {}, commitId: h0,
    });
    impl.storage.chatMeta.put(
        { id: CHAT, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });
    await edit(impl, BASE, CHATS);
    setHead(impl, await commitFiles(impl, mainline, [h0]));
    await impl.updateChatFromMainline(CHAT, USER);
  }

  it("names the commits and lists the files a clean merge changed", () => withImpl(async impl => {
    await update(impl, { ...BASE, "both.txt": "1\n2\n3\n4\nmain\n", "main.txt": "main!\n" });
    let [, told] = await observations(impl);
    expect(told).toBe(summary(impl, [
      ``,
      `Files that this chat and mainline both changed, merged with no conflict found:`,
      `* "both.txt"`,
      ``,
      `Files that only mainline changed:`,
      `* "main.txt"`,
    ]));
  }));

  it("lists the conflicts", () => withImpl(async impl => {
    await update(impl, { ...BASE, "both.txt": "1\nmain\n3\n4\n5\n" });
    let [, told] = await observations(impl);
    expect(told).toBe(summary(impl, [
      ``,
      `Files with conflicts:`,
      `* "both.txt"`,
      `A file listed as conflicted that has no markers in it was deleted on one side and ` +
          `changed on the other: it holds the changed version.`,
    ]));
  }));

  it("is no larger for a file mainline rewrote whole", () => withImpl(async impl => {
    await update(impl, { ...BASE, "main.txt": "a long line of mainline's own\n".repeat(20_000) });
    let [, told] = await observations(impl);
    expect(told).toBe(summary(impl, [``, `Files that only mainline changed:`, `* "main.txt"`]));
  }));

  it("names the files the agent read that the update changed, which it must read again",
      () => withImpl(async impl => {
    let h0 = await commitFiles(impl, BASE);
    impl.storage.gadgets.put({
      type: "gadget", id: GADGET, title: "App", created: new Date(0), bindingName: "APP",
      bindings: {}, commitId: h0,
    });
    impl.storage.chatMeta.put(
        { id: CHAT, title: "Chat", mode: "auto", started: new Date(0), lastActive: new Date(0) });
    await edit(impl, BASE, CHATS);
    expect(await agentReads(impl, CHATS)).toEqual(CHATS);
    setHead(impl, await commitFiles(impl, { ...BASE, "main.txt": "main!\n" }, [h0]));
    await impl.updateChatFromMainline(CHAT, USER);

    let told = (await observations(impl)).at(-1)!;
    expect(told).toBe(summary(impl, [
      ``,
      `Files that only mainline changed:`,
      `* "main.txt"`,
      ``,
      `Files you read earlier that the update changed, which you must read again before ` +
          `editing them:`,
      `* "main.txt"`,
    ]));
    let [kept, refused] = await agentTurn(impl, [
      fauxToolCall("editFile",
          { workpiece: "APP", filename: "a.txt", textToReplace: "chat", replacement: "chat!" }),
      fauxToolCall("editFile",
          { workpiece: "APP", filename: "main.txt", textToReplace: "main", replacement: "x" }),
    ]);
    expect(kept).toContain("success");
    expect(refused).toContain("You must read a file before you can edit it.");
  }));

  it("replays an update from before merges were commits as a diff", () => withImpl(async impl => {
    await staleChat(impl);
    await updateAsBefore(impl, MERGED);
    let [, told] = await observations(impl);
    expect(told).toContain("==== env.APP ====");
    expect(told).toContain("+main");
    expect(told).not.toContain("three-way merge");
    let old = chatMessages(impl).find(msg => msg.type === "changes" && msg.mainlineMerge)!;
    await expect(impl.revertChanges(CHAT, old.sequence, USER))
        .rejects.toThrow(/update from mainline/);
  }));
});

// ---------------------------------------------------------------------------------------------
// Property: two chats about one gadget. fast-check generates what their users do, in any order
// -- edit, save the draft or discard it, ask the agent, accept, take the update that a stale
// accept offers, revert to a saved batch or discard everything pending -- and replays it against
// the real OverseerImpl. After every step each chat's files are read from its content cache and
// from every fold of its log, and the gadget's head is read too; the agent's replay reads them
// whenever it is asked. An edit silently lost, or one a revert brought back, shows as a read that
// differs from the model.
//
// The model keeps mainline as the versions accepts made of it and, for a chat that has changed
// something, a copy of the files with the version that copy last merged, plus what each pending
// batch of changes replaced. Its rules are the documented ones. A chat with no copy reads the
// head. A revert puts back what its batch replaced, with whatever that had merged. An accept is
// stale when the copy changed something and the version it merged is no longer the head;
// otherwise it commits the copy, if that changed anything, and the chat has no copy again. An
// update keeps the chat's own changes on mainline's files: each chat edits only its own file, so
// what the merge gives needs no oracle.
//
// Steps are ones the Workshop offers: saving or discarding needs a draft, accepting or discarding
// everything needs pending changes, a revert names a batch still pending, and an update follows
// the stale accept that offers it. Scenarios a seed might miss are pinned as `examples`.

type Files = Record<string, string>;
// A chat's copy of the gadget, and the mainline version (an index) it last merged.
type Copy = { files: Files, merged: number };
type ModelChat = {
  id: number,
  own: string,  // the one file it edits
  copy?: Copy,
  // What each pending batch replaced, oldest first. A draft is last, with no sequence yet.
  pending: { sequence?: number, replaced?: Copy }[],
  batches: number,  // the "changes" messages its log should hold
};

// `at` and `to` pick, modulo the count, a line of the chat's file and a revert target. A `late`
// edit that directly follows its chat's accept is sent as typed before the accept landed.
type Step =
  | { kind: "edit", chat: number, at: number, remove: boolean, late: boolean }
  | { kind: "save" | "discard" | "ask", chat: number }
  | { kind: "accept", chat: number, update: boolean }
  | { kind: "revert", chat: number, to: number };

function replayChats(steps: Step[]): Promise<void> {
  return withImpl(async impl => {
    let mainline: { files: Files, commit: string }[] =
        [{ files: H0_FILES, commit: await commitFiles(impl, H0_FILES) }];
    impl.storage.gadgets.put({
      type: "gadget", id: GADGET, title: "App", created: new Date(0), bindingName: "APP",
      bindings: {}, commitId: mainline[0].commit,
    });
    let chats = Object.keys(H0_FILES)
        .map((own, i): ModelChat => ({ id: CHAT + i, own, pending: [], batches: 0 }));
    for (let { id } of chats) {
      impl.storage.chatMeta.put(
          { id, title: `Chat ${id}`, mode: "auto", started: new Date(0), lastActive: new Date(id) });
    }
    let latest = () => mainline.length - 1;
    let draft = (chat: ModelChat) =>
        chat.pending.at(-1)?.sequence === undefined ? chat.pending.at(-1) : undefined;
    // The step just taken saved the chat's draft, if it had one, as its newest batch.
    let saved = (chat: ModelChat) => {
      let batch = draft(chat);
      if (batch === undefined) return;
      chat.batches++;
      batch.sequence =
          chatMessages(impl, chat.id).findLast(msg => msg.type === "changes")!.sequence;
    };

    // The chat whose accept, in the step before, closed its stream with the content carried over.
    let carried: ModelChat | undefined;
    for (let [index, step] of steps.entries()) {
      let chat = chats[step.chat], label = `step ${index}, ${step.kind} in chat ${chat.id}`;
      let handedOff = carried === chat;
      carried = undefined;
      switch (step.kind) {
        case "edit": {
          let files = chat.copy?.files ?? mainline[latest()].files;
          let lines = files[chat.own].split("\n").slice(0, -1);
          if (step.remove && lines.length > 1) lines.splice(step.at % lines.length, 1);
          else lines.splice(step.at % (lines.length + 1), 0, `${chat.own} ${index}`);
          let edited = { ...files, [chat.own]: lines.map(line => `${line}\n`).join("") };
          await submitEdit(impl, files, edited, chat.id, step.late && handedOff);
          if (draft(chat) === undefined) chat.pending.push({ replaced: chat.copy });
          chat.copy = { files: edited, merged: chat.copy?.merged ?? latest() };
          break;
        }
        case "save":
          if (draft(chat) === undefined) break;
          impl.materializeChatChanges(chat.id);
          saved(chat);
          break;
        case "discard":
          if (draft(chat) === undefined) break;
          impl.discardChatDraftChanges(chat.id);
          chat.copy = chat.pending.pop()!.replaced;
          break;
        case "ask": {
          // Sending a message saves the draft; the agent then reads each file.
          impl.materializeChatChanges(chat.id);
          saved(chat);
          let files = chat.copy?.files ?? mainline[latest()].files;
          expect(await agentReads(impl, files, chat.id), `${label}: the agent's reads`)
              .toEqual(files);
          break;
        }
        case "accept": {
          if (chat.copy === undefined) break;
          let { files, merged } = chat.copy;
          let changed = files[chat.own] !== mainline[merged].files[chat.own];
          let stale = changed && merged !== latest();
          expect(await impl.mergeChanges(chat.id, USER_META, "alice-user-do"), label)
              .toEqual({ outcome: stale ? "stale" : "merged" });
          saved(chat);
          if (!stale) {
            // A copy that changed nothing is dropped where it stood. If that was behind the
            // head, the chat's content does not carry over, and its editors are told so.
            let carries = changed || merged === latest();
            expect(impl.storage.chatMeta.get(chat.id).codeBase.prior.discontinuousGadgets,
                `${label}: what did not carry over`).toEqual(carries ? [] : [GADGET]);
            if (carries) carried = chat;
            if (changed) {
              let before = mainline[latest()].commit;
              expect(head(impl) !== before && impl.gitCache.isAncestor(before, head(impl)),
                  `${label}: the head fast-forwards`).toBe(true);
              mainline.push({ files, commit: head(impl) });
            }
            chat.copy = undefined;
            chat.pending = [];
          } else if (step.update) {
            expect(await impl.updateChatFromMainline(chat.id, USER), `${label}: the update`)
                .toEqual({ conflictPaths: [] });
            chat.pending.push({ replaced: chat.copy });
            saved(chat);
            chat.copy = {
              files: { ...mainline[latest()].files, [chat.own]: files[chat.own] },
              merged: latest(),
            };
          }
          break;
        }
        case "revert": {
          if (chat.pending.length === 0) break;
          // Sequence 0 is the banner's "discard pending changes"; the rest name a saved batch.
          let targets = [0, ...chat.pending.flatMap(batch => batch.sequence ?? [])];
          let to = step.to % targets.length;
          await impl.revertChanges(chat.id, targets[to], USER);
          let kept = Math.max(to - 1, 0);
          chat.copy = chat.pending[kept].replaced;
          chat.pending.length = kept;
          break;
        }
      }

      expect(head(impl), `${label}: the head`).toBe(mainline[latest()].commit);
      expect(Object.fromEntries(impl.gitCache.readCommitFiles(head(impl))),
          `${label}: the head's files`).toEqual(mainline[latest()].files);
      for (let each of chats) {
        let where = `${label}: chat ${each.id}`;
        expect(chatMessages(impl, each.id).filter(msg => msg.type === "changes").length,
            `${where}'s batches`).toBe(each.batches);
        expect(pin(impl, each.id)?.mergedCommit, `${where}'s merged commit`)
            .toBe(each.copy && mainline[each.copy.merged].commit);
        // With its draft: the content cache as the step left it, and as rebuilt from the log.
        let cached = (await impl.getCurrentChatContent(
            each.id, impl.storage.chatMeta.get(each.id))).get(GADGET);
        expect(Object.fromEntries(cached ?? []), `${where}'s cached files`)
            .toEqual(each.copy?.files ?? {});
        expect(await chatFiles(impl, each.id), `${where}'s files`)
            .toEqual(each.copy?.files ?? {});
        // Without it: every fold of the log.
        let logged = draft(each) ? draft(each)!.replaced : each.copy;
        if (logged) await expectLogFolds(impl, logged.files, each.id);
        else expect((await impl.buildChatContent(each.id)).has(GADGET), where).toBe(false);
      }
    }
  });
}

describe("two chats about one gadget", () => {
  const chat = fc.constantFrom(0, 1);
  const pick = fc.nat({ max: 7 });
  const step: fc.Arbitrary<Step> = fc.oneof(
    { arbitrary: fc.record({ kind: fc.constant("edit" as const), chat, at: pick,
                             remove: fc.boolean(), late: fc.boolean() }), weight: 6 },
    { arbitrary: fc.record({ kind: fc.constant("save" as const), chat }), weight: 3 },
    { arbitrary: fc.record({ kind: fc.constantFrom("discard" as const, "ask" as const), chat }),
      weight: 2 },
    { arbitrary: fc.record({ kind: fc.constant("accept" as const), chat, update: fc.boolean() }),
      weight: 3 },
    { arbitrary: fc.record({ kind: fc.constant("revert" as const), chat, to: pick }), weight: 1 },
  );

  const edit = (chat: number, at = 0, remove = false, late = false): Step =>
      ({ kind: "edit", chat, at, remove, late });
  const save = (chat: number): Step => ({ kind: "save", chat });
  const accept = (chat: number, update = true): Step => ({ kind: "accept", chat, update });
  const revert = (chat: number, to: number): Step => ({ kind: "revert", chat, to });
  // Chat 1 saved an edit and chat 2's accept then moved the head: a seed takes a while to get
  // here, so two runs in three open with it, and half of those with chat 1 updated as well.
  const overtaken = [edit(0), save(0), edit(1), accept(1)];
  const opening = fc.constantFrom([], overtaken, [...overtaken, accept(0)]);

  const examples: [Step[]][] = [
    // Updated, chat 1 edits on and reverts the update: stale again, holding the edit from before
    // it. It declines the next update, then takes it and accepts.
    [[
      ...overtaken, accept(0), edit(0, 1), { kind: "ask", chat: 0 }, revert(0, 2),
      accept(0, false), accept(0), accept(0), { kind: "ask", chat: 1 },
    ]],
    // A chat that undid its only edit accepts though the head moved: nothing is committed, and
    // it reads a head it never merged. Its next edit starts from there.
    [[edit(0), edit(1), accept(1), edit(0, 0, true), accept(0), edit(0), accept(0)]],
    // Typing through an accept: the edit lands on what was accepted, in the next epoch. The
    // other chat, now two versions behind, is stale until it updates.
    [[
      edit(1), edit(0), accept(0), edit(0, 1, false, true), accept(0), accept(1), accept(1),
      edit(1, 0, false, true), { kind: "discard", chat: 1 },
    ]],
    // A revert takes the draft with it, back past an update or to no copy at all, and the edit
    // after that starts from the head as it then is.
    [[
      ...overtaken, accept(0), edit(0, 1), save(0), edit(0, 2), revert(0, 2), accept(0, false),
      edit(0), revert(0, 0), edit(0), accept(0),
    ]],
  ];

  it("each chat reads its own changes on what it last merged, and an accept commits them",
      async () => {
    // An agent turn logs a screenful, and hundreds would bury a failure's report.
    using _debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const steps = fc.tuple(opening, fc.array(step, { maxLength: 24, size: "max" }))
        .map(([opened, rest]) => [...opened, ...rest]);
    await fc.assert(fc.asyncProperty(steps, replayChats),
        { ...PROPERTY_RUN_OPTIONS, numRuns: 100, examples });
  }, 120_000);  // a failure's shrink may run to PROPERTY_RUN_OPTIONS' time limit
});
