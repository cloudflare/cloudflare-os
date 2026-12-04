// Rolling a chat back to before its first read through a connection (OverseerImpl.rollBackChat),
// which removing the connection does first (GatekeeperClient.remove()). Runs the real
// OverseerImpl. The reads are written by hand, as the step barrier records them: the agent's
// message, then a card per observation. Everything else goes through the real paths.

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { keyString } from "@gadgets/typed-storage";
import type { AiChatAuthorInfo, AiChatMessageBody } from "@gadgets/workshop-shared/api";
import { diffFiles } from "@gadgets/workshop-shared/code-change";
import { buildCompactionState } from "../src/agent-compaction";
import type { OverseerDurableObject } from "../src/overseer.js";
import {
  chatKey, type ActionRecord, type StoredChatMessage,
} from "../src/storage-schema/overseer-storage.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const USER: AiChatAuthorInfo = { type: "user", id: "alice@example.com", name: "Alice" };
const REMOVER: AiChatAuthorInfo = { type: "user", id: "bob@example.com", name: "Bob" };
const AGENT: AiChatAuthorInfo = { type: "agent", id: "faux-model", name: "Faux" };
const CHAT = 1;
const CALLER = { from: "agent", chatId: CHAT } as const;
// Connections, which a rollback needs no record of.
const A = 7;
const B = 8;
const NO_STEP = {
  changes: [], createdGadgets: [], createdWorktrees: [], addedBindings: [], worktreeCommits: [],
  blueprintMerges: [],
};

type Impl = OverseerDurableObject["impl"];

let doCounter = 0;
async function withImpl(fn: (impl: Impl) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`chat-rollback-${++doCounter}`);
  await runInDurableObject(stub, async instance => {
    instance.impl.storage.chatMeta.put(
        { id: CHAT, title: "Chat", started: new Date(0), lastActive: new Date(0) });
    await fn(instance.impl);
  });
}

async function commitFiles(impl: Impl, files: Record<string, string>): Promise<string> {
  return await impl.gitCache.writeFilesAsCommit(new Map(Object.entries(files)), {
    parents: [],
    author: { name: "Alice", email: "alice@example.com" },
    message: "test commit",
    timestamp: new Date(1700000000_000),
  });
}

function chatMessages(impl: Impl): StoredChatMessage[] {
  return [...impl.storage.chats.list({ prefix: `${keyString(CHAT)}.` })];
}

function putMessage(impl: Impl, body: AiChatMessageBody, author = USER): number {
  let sequence = impl.nextChatSequence(CHAT);
  impl.storage.chats.put(
      { chatId: CHAT, sequence, timestamp: impl.getChatTimestamp(), author, ...body });
  return sequence;
}

function putAction(impl: Impl, describe: (id: number) => ActionRecord): number {
  let id = impl.storage.nextActionId.get();
  impl.storage.nextActionId.put(id + 1);
  impl.storage.actions.put(describe(id));
  putMessage(impl, { type: "action", actionId: id }, AGENT);
  return id;
}

// An agent step that read through each of `connections`, recording a requirement. Returns its
// message's sequence, which is where a rollback before those reads cuts.
function readStep(impl: Impl, connections: number[]): number {
  let sequence = putMessage(impl, {
    type: "message", message: "",
    toolCalls: [{ toolCallId: "read", toolName: "executeCode", input: { code: "" }, output: "42" }],
  }, AGENT);
  for (let gatekeeperId of connections) {
    putAction(impl, id => ({
      id, gatekeeperId, caller: CALLER, createdAt: new Date(0), state: "approved",
      type: "observation",
      description: { title: "Read", description: "Read the value.", subresources: ["doc"] },
    }));
  }
  return sequence;
}

const cutoffs = (impl: Impl, gatekeeperId: number) =>
  impl.connectionChatRollbacks(gatekeeperId).map(chat => chat.cutoff?.sequence);
const sequences = (impl: Impl) => chatMessages(impl).map(message => message.sequence);

describe("rolling a chat back before a connection's first read", () => {
  it("removes that step and what followed, with the reads it held through any connection",
      () => withImpl(async impl => {
    putMessage(impl, { type: "message", message: "Go." });
    let early = readStep(impl, [B]);
    putMessage(impl, { type: "message", message: "Read it." }, AGENT);
    let cut = readStep(impl, [A, B]);
    readStep(impl, [B]);
    let recorded = [...impl.storage.actions.list()].length;
    expect(cutoffs(impl, A)).toEqual([cut]);
    expect(cutoffs(impl, B)).toEqual([early]);

    await impl.rollBackChat(CHAT, A, cut, REMOVER);
    expect(sequences(impl)).toEqual([0, 1, 2, 3]);
    expect(cutoffs(impl, A)).toEqual([]);
    // The other connection's read from before the cut still counts, at its own step. Had its
    // first read been in the removed part, the chat would no longer be listed at all.
    expect(cutoffs(impl, B)).toEqual([early]);
    expect(impl.storage.chatMeta.get(CHAT).historyRevision).toBe(1);

    await impl.rollBackChat(CHAT, B, early, REMOVER);
    expect(sequences(impl)).toEqual([0]);
    expect(cutoffs(impl, B)).toEqual([]);
    expect(impl.storage.chatMeta.get(CHAT).historyRevision).toBe(2);
    // The audit records stay.
    expect([...impl.storage.actions.list()]).toHaveLength(recorded);
  }));

  it("changes nothing when it can't proceed, and leaves no half when it does",
      () => withImpl(async impl => {
    putMessage(impl, { type: "message", message: "Go." });
    let cut = readStep(impl, [A]);
    let draft = impl.createGadget("Draft", "DRAFT", CHAT);
    await impl.commitAgentStep(CHAT, AGENT, [], {
      ...NO_STEP, createdGadgets: [{ gadgetId: draft.id, title: "Draft", bindingName: "DRAFT" }],
    });
    let queued = putAction(impl, id => ({
      id, gatekeeperId: 99, caller: CALLER, createdAt: new Date(0), state: "pending",
      type: "action", action: 5,
      description: { title: "Write", description: "Write the value.", implementsRevert: false },
    }));
    impl.storage.pendingAgentCalls.put({
      chatId: CHAT, callId: 0, methodName: "done", args: [1], argsSummary: "1",
      initiatorUserId: "user-do", initiatorModelId: null,
    });
    let before = chatMessages(impl);

    {
      using _decision = impl.claimDecision(queued);
      await expect(impl.rollBackChat(CHAT, A, cut, REMOVER)).rejects.toThrow("still in progress");
    }
    expect(chatMessages(impl)).toEqual(before);
    expect(impl.storage.gadgets.get(draft.id)?.pending?.sequence).toBeDefined();
    expect(impl.storage.actions.get(queued)).toMatchObject({ state: "pending" });
    expect(impl.hasPendingAgentCalls(CHAT)).toBe(true);
    expect(cutoffs(impl, A)).toEqual([cut]);

    await impl.rollBackChat(CHAT, A, cut, REMOVER);
    expect(sequences(impl)).toEqual([0]);
    expect(impl.storage.actions.get(queued)).toMatchObject({ state: "rejected", resolvedBy: REMOVER });
    expect(impl.hasPendingAgentCalls(CHAT)).toBe(false);
    // The gadget the removed steps created waits for its reaping, which no accept can pre-empt.
    expect(impl.storage.gadgets.get(draft.id)?.pending).toEqual({ chatId: CHAT, discarded: true });
    expect(impl.getChatAgentContext(CHAT).rollbackRejections).toEqual([queued]);

    expect(await impl.finishChatRollbacks([CHAT])).toEqual([]);
    expect(impl.storage.gadgets.get(draft.id)).toBeUndefined();
    expect(impl.getChatAgentContext(CHAT).rollbackRejections).toBeUndefined();
  }));

  it("proposes a worktree's edits from before the cut again after an accept that took them",
      () => withImpl(async impl => {
    let base = await commitFiles(impl, { "a.txt": "one\n" });
    let { id } = await impl.createWorktree("Repo", CHAT, base);
    await impl.commitAgentStep(CHAT, AGENT, [], {
      ...NO_STEP, createdWorktrees: [{ worktreeId: id, title: "Repo", bindingName: "REPO" }],
    });
    let early = readStep(impl, [B]);
    await impl.commitAgentStep(CHAT, AGENT, [], {
      ...NO_STEP, changes: [{ change: { [id]: [["note.txt", { set: "pre\n" }]] } }],
    });
    let cut = readStep(impl, [A]);
    await impl.commitAgentStep(CHAT, AGENT, [], {
      ...NO_STEP, changes: [{ change: { [id]: [["note.txt", { set: "post\n" }]] } }],
    });
    expect(await impl.mergeChanges(CHAT, { profile: USER }, "alice-user-do"))
        .toEqual({ outcome: "merged" });
    let accepted = impl.getWorktreeRecord(id).pinBase;
    expect(accepted).not.toBe(base);
    let before = chatMessages(impl);

    // An edit acknowledged while the rollback awaits appends no message. It is not dropped.
    let build = impl.buildChatContent.bind(impl);
    let moveStream = (by: number) => {
      let meta = impl.getChatMetaOrThrow(CHAT);
      meta.codeBase!.revision += by;
      impl.storage.chatMeta.put(meta);
    };
    impl.buildChatContent = async (...args: Parameters<Impl["buildChatContent"]>) => {
      let content = await build(...args);
      moveStream(1);
      return content;
    };
    await expect(impl.rollBackChat(CHAT, A, cut, REMOVER)).rejects.toThrow("changed during");
    impl.buildChatContent = build;
    moveStream(-1);
    expect(chatMessages(impl)).toEqual(before);
    expect(impl.storage.gadgets.get(id)).toMatchObject({ pinBase: accepted });

    await impl.rollBackChat(CHAT, A, cut, REMOVER);
    expect(impl.storage.gadgets.get(id)).toMatchObject({ pinBase: base, headCommit: base });
    let [merge, repin] = chatMessages(impl).slice(-2);
    // The accept stays on record as the accepting user's, now covering what remains.
    expect(merge).toMatchObject({
      type: "merge", author: USER, mergeThrough: cut - 1, commits: [],
      worktreeAccepts: [{ worktreeId: id, previousPinBase: base, pinBase: base }],
    });
    expect(impl.hydrateChatMessageForClient(merge)).not.toHaveProperty("worktreeAccepts");
    let pins = impl.getChatMetaOrThrow(CHAT).codeBase?.pins ?? [];
    expect(pins).toMatchObject([{ gadgetId: id, mergedCommit: base }]);
    expect(repin).toMatchObject({ type: "changes", author: REMOVER, pins });
    expect(repin).not.toHaveProperty("change");
    expect(Object.fromEntries(impl.gitCache.readCommitFiles(pins[0].baseCommit)))
        .toEqual({ "a.txt": "one\n", "note.txt": "pre\n" });

    // A rollback further back, past the accept's record, still knows the worktree's state.
    expect(cutoffs(impl, B)).toEqual([early]);
    await impl.rollBackChat(CHAT, B, early, REMOVER);
    expect(impl.storage.gadgets.get(id)).toMatchObject({ pinBase: base, headCommit: base });
    expect(impl.getChatMetaOrThrow(CHAT).codeBase?.pins).toEqual([]);
    expect(chatMessages(impl).at(-1)).toMatchObject({ type: "merge", author: USER });
  }));

  it("folds the checkpoints it keeps again once a revert it removes no longer applies",
      () => withImpl(async impl => {
    const GADGET = 1;
    let head = await commitFiles(impl, { "a.txt": "one\n" });
    impl.storage.gadgets.put({
      type: "gadget", id: GADGET, title: "App", created: new Date(0), bindingName: "APP",
      bindings: {}, commitId: head,
    });
    let files = (text: string) => new Map([[GADGET, new Map([["a.txt", text]])]]);
    let change = diffFiles(files("one\n"), files("one\nchat\n"));
    await impl.submitCodeChange(CHAT, {
      generation: 0, revision: 0, clientId: "cli", seq: 1,
      pins: [{ gadgetId: GADGET, baseCommit: head }], change,
    }, USER, "alice-user-do");
    impl.materializeChatChanges(CHAT);
    let compactedTo = putMessage(impl, { type: "message", message: "Edited." }, AGENT) + 1;
    impl.storage.chatCompactions.put({
      chatId: CHAT, compactedTo, summary: "Earlier work.",
      ...buildCompactionState(chatMessages(impl), compactedTo, [], undefined),
    });
    impl.storage.chatMeta.put({ ...impl.getChatMetaOrThrow(CHAT), compactedTo });
    let checkpoint = () => impl.storage.chatCompactions.get(chatKey(CHAT, compactedTo));
    expect(checkpoint()?.proposedChange).toEqual(change);

    let cut = readStep(impl, [A]);
    await impl.revertChanges(CHAT, 0, USER);
    expect(checkpoint()).toBeDefined();
    expect(checkpoint()?.proposedChange).toBeUndefined();

    await impl.rollBackChat(CHAT, A, cut, REMOVER);
    expect(checkpoint()?.proposedChange).toEqual(change);
    expect(impl.storage.chatMeta.get(CHAT)).toMatchObject({
      compactedTo,
      codeBase: { pins: [{ gadgetId: GADGET, baseCommit: head, mergedCommit: head }] },
    });
  }));
});
