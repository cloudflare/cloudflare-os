// Property-based end-to-end tests: fast-check generates sequences of the operations a real client
// performs, and each run replays one against the real Workshop over RPC, checked against a small
// model. Seeds and the shrink time limit come from `@gadgets/scripts/property-runs`; a failure
// prints the seed and the shrunk counterexample's path, which replay it when passed to that
// fc.assert().
// Scenarios a fixed seed might not reach are pinned as `examples`, which run on every seed.
//
// Every run allocates a fresh account (and so a fresh workspace and fixture-gatekeeper label),
// so runs, and shrink attempts, never see each other's state.

import { setTimeout as sleep } from "node:timers/promises";
import type { RpcStub } from "capnweb";
import * as fc from "fast-check";
import { afterAll, beforeAll, expect, it } from "vitest";
import type {
  AiChatAuthorInfo, AiChatMessage, AiChatMetadata, AiChatStreamEvent, AiChatSubscriber,
  ActionLogEntry, CodeChangeSubmission, Overseer, WorkpieceId,
} from "@gadgets/workshop-shared/api";
import {
  applyCodeChange, diffFiles, replaceSpanChange, type CodeChange, type CodeContent,
} from "@gadgets/workshop-shared/code-change";
import { PROPERTY_RUN_OPTIONS } from "@gadgets/scripts/property-runs";
import type { TestSession } from "../fixtures/gatekeeper-test/src/test-gatekeeper.js";
import { loadAllChatHistory } from "../src/agent-session.js";
import {
  startTestGatekeeperHarness, TEST_VENDOR_ID, testActionState, testControl, type Harness,
} from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  accountLabel, connect, listConnectedAccounts, nextUsernames, RpcTarget, signUp, stubFor, waitFor,
  WorkpieceRecorder,
} from "../src/rpc-client.js";

let harness: Harness;
const network = new NetworkInterceptor();

beforeAll(async () => {
  network.install();
  harness = await startTestGatekeeperHarness();
});

afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

// How long to wait for an effect that takes milliseconds when it happens at all. Far above that,
// yet short enough that a failing property's shrink attempts each give up quickly.
const SETTLE_MS = 5_000;

/** A fresh account's new workspace, released with the returned stack. */
async function freshWorkspace(stack: DisposableStack, prefix: string) {
  const [username] = nextUsernames(prefix);
  const api = stack.use(await signUp(stack.use(connect(harness.url)), username));
  const ws = stack.use(await api.newWorkspace());
  return { api, ws };
}

// ---------------------------------------------------------------------------------------------
// Approvals: writes a session outside any chat stages, which apply at once unless staging holds
// them (once the workspace has read restricted data), decided by the user in any order, with and
// without an auto-approval rule (which staging ignores), while the provider may fail one apply (a
// timeout, a 5xx). The fixture gatekeeper numbers its actions independently of the Workshop's
// ledger, so every decision also checks the ledger-to-gatekeeper id mapping: approving the wrong
// entry applies the wrong value, or throws in the fixture.

type Decision = "approve" | "reject" | "leave";
/** One staged write, and what the user does with it when they reach it (in `rank` order). */
type Write = { value: number; autoApprovable: boolean; decision: Decision; rank: number };
type ApprovalScenario = {
  writes: Write[];
  ruleEnabled: boolean;
  /** Whether staging holds the writes, the workspace having read restricted data. */
  held: boolean;
  concurrent: boolean;
  /**
   * When the provider fails one apply attempt, whichever write and path makes it: the first
   * attempt from staging the writes on (0), or from the user's nth decision on (n).
   */
  failBefore: number | null;
  /** What the user does when their own approval fails: approve again, or give up on the write. */
  afterFailure: "retry" | "reject";
};

class ApprovalModel {
  readonly states: ("pending" | "approved" | "rejected")[];
  /** Whether each approved write was applied at once rather than by the user. */
  readonly auto: boolean[];
  applied: number[] = [];
  attempts = 0;
  /** The provider fails the next apply attempt. */
  failNext = false;

  constructor(readonly values: number[], readonly held: boolean) {
    this.states = values.map(() => "pending");
    this.auto = values.map(() => false);
  }

  /** One apply attempt; false when it is the attempt the provider fails. */
  #apply(index: number, auto: boolean): boolean {
    this.attempts++;
    if (this.failNext) {
      this.failNext = false;
      return false;
    }
    this.states[index] = "approved";
    this.auto[index] = auto;
    this.applied.push(this.values[index]!);
    return true;
  }

  // Applies the pending writes up to and including `upTo`, in submission order, up to the first
  // that fails to apply.
  #applyThrough(upTo: number, auto: boolean): boolean {
    return this.states.every((state, i) => i > upTo || state !== "pending" || this.#apply(i, auto));
  }

  /**
   * The user's approval: what staging holds up to the write, in order, and then, unless staging
   * holds, the rest at once. False when an apply failed.
   */
  approve(index: number): boolean {
    if (!this.#applyThrough(index, false)) return false;
    this.drain();
    return true;
  }

  reject(index: number) {
    this.states[index] = "rejected";
  }

  // Staged writes applying at once, after each is staged and after each approval: every pending
  // write in submission order, stopping at the first that fails to apply, unless staging holds. A
  // write that failed stays pending until the user decides it or a later apply retries it.
  drain() {
    if (!this.held) this.#applyThrough(Infinity, true);
  }
}

const approvalScenario: fc.Arbitrary<ApprovalScenario> = fc.record({
  writes: fc.uniqueArray(fc.record({
    value: fc.integer({ min: -1_000_000, max: 1_000_000 }),
    autoApprovable: fc.boolean(),
    decision: fc.constantFrom<Decision>("approve", "reject", "leave"),
    rank: fc.nat(),
  }), { minLength: 1, maxLength: 6, selector: write => write.value }),
  ruleEnabled: fc.boolean(),
  held: fc.boolean(),
  concurrent: fc.boolean(),
  failBefore: fc.option(fc.nat({ max: 4 }), { freq: 2 }),
  afterFailure: fc.constantFrom("retry" as const, "reject" as const),
});

/**
 * Staging holds three writes; approving the last applies the two before it first, in order, and
 * a failure stops it there.
 */
const heldInOrder = (failBefore: number | null = null): ApprovalScenario => ({
  writes: [
    { value: 1, autoApprovable: false, decision: "leave", rank: 1 },
    { value: 2, autoApprovable: true, decision: "leave", rank: 1 },
    { value: 3, autoApprovable: true, decision: "approve", rank: 0 },
  ],
  ruleEnabled: true,
  held: true,
  concurrent: false,
  failBefore,
  afterFailure: "reject",
});

const failureExamples: ApprovalScenario[] = [
  // The user's approval fails at the first write and they deny the last instead, which must
  // withdraw it and leave the others held.
  heldInOrder(1),
  // An apply at once fails the only write and nothing retries it: it stays pending for the user to
  // decide, not dropped or recorded as applied, and approving it is then a manual approval.
  ...(["leave", "approve"] as const).map(decision => ({
    writes: [{ value: 1, autoApprovable: true, decision, rank: 0 }],
    ruleEnabled: true,
    held: false,
    concurrent: false,
    failBefore: 0,
    afterFailure: "retry" as const,
  })),
  // The next write staged retries the one that failed before applying itself.
  {
    writes: [
      { value: 1, autoApprovable: false, decision: "leave", rank: 0 },
      { value: 2, autoApprovable: false, decision: "leave", rank: 0 },
    ],
    ruleEnabled: false,
    held: false,
    concurrent: false,
    failBefore: 0,
    afterFailure: "retry",
  },
];

async function writesOf(ws: RpcStub<Overseer>, gatekeeperId: number) {
  const writes: (ActionLogEntry & { type: "action" })[] = [];
  let beforeId: number | undefined;
  do {
    const page = await ws.listActions({ filter: "action", beforeId });
    for (const entry of page.entries) {
      if (entry.type === "action" && entry.gatekeeperId === gatekeeperId) writes.push(entry);
    }
    beforeId = page.nextBeforeId;
  } while (beforeId !== undefined);
  return writes;
}

const valueOf = (entry: ActionLogEntry) => Number(/^Set the test value to (-?\d+)$/
    .exec(entry.description.title)?.[1]);

const PROVIDER_FAILURE = "The provider is temporarily unavailable.";

it.concurrent("decided writes apply exactly once, to the write the user decided", async () => {
  await fc.assert(fc.asyncProperty(approvalScenario, async scenario => {
    const { writes, ruleEnabled, held, concurrent, failBefore, afterFailure } = scenario;
    using stack = new DisposableStack();
    const { api, ws } = await freshWorkspace(stack, "approvals");
    await api.provisionAmbientAccount(TEST_VENDOR_ID);
    const account = await waitFor("the test account", async () =>
      (await listConnectedAccounts(api)).find(a => a.vendorId === TEST_VENDOR_ID) ?? null);
    const label = accountLabel(account);
    const gatekeeper = await ws.newGatekeeper(account.id, "https://gadgets-test.example/things/approvals");
    if (!gatekeeper) throw new Error("Failed to create the test connection");
    const gatekeeperId = await stack.use(gatekeeper).getId();
    const session = stack.use(await gatekeeper.openSession() as RpcStub<TestSession>);
    if (held) await session.readValue(true);
    if (ruleEnabled) {
      await ws.setAutoApprovedActionKind(gatekeeperId, { tag: "set-value", label: "Set value" });
    }
    const failNextApply = async () => {
      await testControl(harness, "fail-next-apply", { label, reason: PROVIDER_FAILURE });
      model.failNext = true;
    };

    const values = writes.map(write => write.value);
    const model = new ApprovalModel(values, held);
    if (failBefore === 0) await failNextApply();
    const submit = ({ value, autoApprovable }: Write) => session.writeValue(value, { autoApprovable });
    // A gadget may fire its writes concurrently, but applying at once then races submission, so
    // the model's order holds only for sequential submission, or while staging holds.
    if (concurrent && held) {
      await Promise.all(writes.map(submit));
    } else {
      for (const write of writes) {
        await submit(write);
        model.drain();
      }
    }

    const idOf = new Map((await writesOf(ws, gatekeeperId)).map(entry => [valueOf(entry), entry.id]));
    expect([...idOf.keys()].toSorted()).toEqual(values.toSorted());

    // Apply attempts settle too, and must have finished, not just started: a pending write whose
    // attempt is still in flight looks the same in the ledger as one that already failed, and
    // deciding it then would race that attempt for the one-shot failure. Every attempt reaching the
    // provider exactly once is itself part of the contract.
    const matchesModel = async () => {
      const { attempts, settled } = await testControl<{ attempts: number; settled: number }>(
        harness, "apply-attempts", { label });
      if (attempts !== model.attempts || settled !== attempts) return null;
      const entries = await writesOf(ws, gatekeeperId);
      const states = new Map(entries.map(entry => [valueOf(entry), entry.state]));
      return values.every((value, i) => states.get(value) === model.states[i]) ? entries : null;
    };
    const expectFixtureMatches = async () => {
      const pending = values.filter((_, i) => model.states[i] === "pending");
      const state = await testActionState(harness, label);
      expect(state.pending.map(action => action.value).toSorted()).toEqual(pending.toSorted());
      expect(state.applyCount).toBe(model.applied.length);
      expect(state.value).toBe(model.applied.at(-1));
    };

    await waitFor("the writes staged", matchesModel, SETTLE_MS);
    // The user works through the pending list: writes staging holds, or that failed to apply.
    let decisions = 0;
    for (const i of [...writes.keys()].toSorted((a, b) => writes[a]!.rank - writes[b]!.rank)) {
      const { value, decision } = writes[i]!;
      if (decision === "leave" || model.states[i] !== "pending") continue;
      if (++decisions === failBefore) await failNextApply();
      const id = idOf.get(value)!;
      let step: string = decision;
      if (decision === "reject") {
        await ws.rejectAction(id);
        model.reject(i);
      } else if (model.approve(i)) {
        await ws.approveAction(id);
      } else {
        const failure = await ws.approveAction(id).then(() => "approved", (error: unknown) => `${error}`);
        expect(failure, `the provider's failure to apply ${value}`).toContain(PROVIDER_FAILURE);
        await waitFor(`the ledger after the failed approval of ${value}`, matchesModel, SETTLE_MS);
        await expectFixtureMatches();
        step = `${afterFailure} after a failed approval`;
        if (afterFailure === "retry") {
          await ws.approveAction(id);
          model.approve(i);
        } else {
          await ws.rejectAction(id);
          model.reject(i);
        }
      }
      await waitFor(`the ledger after ${step} of ${value}`, matchesModel, SETTLE_MS);
      await expectFixtureMatches();
    }

    // An apply at once that wrongly runs while staging holds does so out of process
    // (ctx.waitUntil), so only a real delay can show it, and only while a write is still held.
    if (model.states.includes("pending")) await sleep(300);
    const entries = await matchesModel();
    expect(entries, "ledger states and apply attempts after settling").not.toBeNull();
    for (const entry of entries!) {
      const i = values.indexOf(valueOf(entry));
      if (model.states[i] === "approved") {
        expect(!!entry.autoApproved, `autoApproved of write ${values[i]}`).toBe(model.auto[i]);
      }
    }
    await expectFixtureMatches();

    // A second tab deciding an already decided write must not apply it again.
    const decided = values.findIndex((_, i) => model.states[i] !== "pending");
    if (decided !== -1) {
      const id = idOf.get(values[decided]!)!;
      await expect(ws.approveAction(id)).rejects.toThrow(`Action is not pending: ${id}`);
      await expect(ws.rejectAction(id)).rejects.toThrow(`Action is not pending: ${id}`);
      await expectFixtureMatches();
    }
  }), {
    ...PROPERTY_RUN_OPTIONS,
    numRuns: 15,
    examples: [heldInOrder(), ...failureExamples]
      .map(example => [example] as [ApprovalScenario]),
  });
});

// ---------------------------------------------------------------------------------------------
// Chats and their attachments: create, reply and delete chats, attaching uploaded files (some
// shared across messages and chats, some sharing a filename). Every attachment id resolves, to its
// file's exact bytes, in exactly the chat that holds it, and nowhere once its chat is deleted.

type File = { bytes: Uint8Array; mimeType: string; name: string };

const PNG_SIGNATURE = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
const file: fc.Arbitrary<File> = fc.oneof(
  fc.record({
    bytes: fc.string({ unit: "grapheme", maxLength: 200 }).map(text => new TextEncoder().encode(text)),
    mimeType: fc.constant("text/plain"),
    name: fc.constantFrom("notes.txt", "todo.txt"),
  }),
  fc.record({
    bytes: fc.uint8Array({ maxLength: 2048 }),
    mimeType: fc.constant("application/octet-stream"),
    name: fc.constantFrom("export.bin", "data.bin"),
  }),
  fc.record({
    bytes: fc.uint8Array({ maxLength: 1024 }).map(tail => new Uint8Array([...PNG_SIGNATURE, ...tail])),
    mimeType: fc.constant("image/png"),
    name: fc.constantFrom("screenshot.png", "photo.png"),
  }),
);

const attach = fc.uniqueArray(fc.nat(), { maxLength: 3 });
const message = fc.constantFrom("Here you go", "See attached", "Thoughts?", "Ünïcödé 👋");
const chatOp = fc.oneof(
  fc.record({ op: fc.constant("new" as const), text: message, attach }),
  fc.record({ op: fc.constant("send" as const), chat: fc.nat(), text: message, attach }),
  fc.record({ op: fc.constant("delete" as const), chat: fc.nat() }),
);

// A session opens with a chat carrying a file; the generated ops may then reply, delete, or start
// more. Without it, a run whose first chat carries nothing checks no attachment at all.
const opening = fc.record({
  op: fc.constant("new" as const), text: message, attach: fc.uniqueArray(fc.nat(), { minLength: 1, maxLength: 3 }),
});

type ModelMessage = { text: string; attachments: { id: string; file: number }[] };

it.concurrent("attachment ids resolve to their bytes in exactly the chat that holds them", async () => {
  await fc.assert(fc.asyncProperty(
      fc.array(file, { minLength: 1, maxLength: 4 }),
      fc.tuple(opening, fc.array(chatOp, { maxLength: 7 })).map(([first, rest]) => [first, ...rest]),
      async (files, ops) => {
    using stack = new DisposableStack();
    const { ws } = await freshWorkspace(stack, "attachments");
    const oids: string[] = [];
    for (const { bytes } of files) {
      const oid = await ws.uploadBlob(bytes);
      expect(await ws.uploadBlob(bytes.slice())).toBe(oid);
      oids.push(oid);
    }

    const live = new Map<number, ModelMessage[]>();
    const deleted = new Map<number, string[]>();
    // Send `text` with the files `picks` selects, as a new chat or into `chatId`, and record the
    // attachment ids the chat's history assigned them.
    const send = async (chatId: number | undefined, text: string, picks: number[]) => {
      const picked = [...new Set(picks.map(p => p % files.length))];
      const sent = picked.map(f => ({ oid: oids[f]!, mimeType: files[f]!.mimeType, name: files[f]!.name }));
      if (chatId === undefined) {
        chatId = await ws.newChat(text, null, "auto", {attachments: sent});
        expect(live.has(chatId)).toBe(false);
        live.set(chatId, []);
      } else {
        await ws.sendChatMessage(chatId, text, null, {attachments: sent});
      }
      const last = (await ws.getChatHistory(chatId)).messages.findLast(m => m.type === "message");
      if (last?.type !== "message") throw new Error(`Chat ${chatId} has no message`);
      expect(last.message).toBe(text);
      const attachments = last.attachments ?? [];
      expect(attachments.map(({ oid, mimeType, name, size }) => ({ oid, mimeType, name, size })))
          .toEqual(sent.map((handle, i) => ({ ...handle, size: files[picked[i]!]!.bytes.byteLength })));
      live.get(chatId)!.push({ text, attachments: attachments.map((a, i) => ({ id: a.id, file: picked[i]! })) });
    };

    for (const op of ops) {
      const chats = [...live.keys()];
      if (op.op === "new") {
        await send(undefined, op.text, op.attach);
      } else if (chats.length > 0) {
        const chatId = chats[op.chat % chats.length]!;
        if (op.op === "send") {
          await send(chatId, op.text, op.attach);
        } else {
          await ws.deleteChat(chatId);
          deleted.set(chatId, live.get(chatId)!.flatMap(m => m.attachments.map(a => a.id)));
          live.delete(chatId);
        }
      }
    }

    expect((await ws.listChats()).map(chat => chat.id).toSorted()).toEqual([...live.keys()].toSorted());
    const owner = new Map<string, number>();
    for (const [chatId, messages] of live) {
      const history = await loadAllChatHistory(before => ws.getChatHistory(chatId, before));
      expect(history.flatMap(m => m.type === "message" ? [m.message] : []))
          .toEqual(messages.map(m => m.text));
      for (const { id, file: f } of messages.flatMap(m => m.attachments)) {
        owner.set(id, chatId);
        // capnweb hands Node a Buffer; compare the bytes, not the class.
        expect(new Uint8Array(await ws.getChatAttachmentContent(chatId, id))).toEqual(files[f]!.bytes);
      }
    }
    // A chat the user starts now holds none of them: every id, live or deleted, must miss there.
    // Each live id is also tried in one other live chat, and each deleted chat's ids in that chat
    // and every live one.
    const chatIds = [...live.keys()];
    const fresh = await ws.newChat("Starting over", null, "auto");
    for (const [id, chatId] of owner) {
      await expect(ws.getChatAttachmentContent(fresh, id)).rejects.toThrow("Chat attachment not found.");
      const other = chatIds.find(c => c !== chatId);
      if (other !== undefined) {
        await expect(ws.getChatAttachmentContent(other, id)).rejects.toThrow("Chat attachment not found.");
      }
    }
    for (const [chatId, ids] of deleted) {
      expect((await ws.getChatHistory(chatId)).messages).toEqual([]);
      for (const id of ids) {
        for (const c of [chatId, fresh, ...chatIds]) {
          await expect(ws.getChatAttachmentContent(c, id)).rejects.toThrow("Chat attachment not found.");
        }
      }
    }
  }), { ...PROPERTY_RUN_OPTIONS, numRuns: 15 });
});

// ---------------------------------------------------------------------------------------------
// Code-change submission: two editors insert and delete lines in one chat's draft, each from
// whatever revision of the change stream it had seen (up to a few behind), and resend their last
// submission later, as a dropped connection does. However stale the base, the stream numbers its
// changes 1..n, every surviving line appears exactly once and the original lines keep their order,
// a resend is acknowledged where it first landed without being applied again, and accepting the
// draft commits exactly the text the change stream describes.

class ChangeRecorder extends RpcTarget implements AiChatSubscriber {
  readonly applied: { chatId: number; revision: number; change: CodeChange }[] = [];
  streamGeneration(_generation: number): void {}
  metadata(_chat: AiChatMetadata): void {}
  deleted(_chatId: number): void {}
  message(_message: AiChatMessage): void {}
  changeApplied(chatId: number, _generation: number, revision: number, _author: AiChatAuthorInfo,
                change: CodeChange): void {
    this.applied.push({ chatId, revision, change });
  }
  stream(_chatId: number, _event: AiChatStreamEvent): void {}
  bindings(): void {}
}

const PATH = "app.txt";
const SEED_LINES = ["alpha", "beta", "gamma", "delta"];
const linesOf = (text: string) => text.split("\n").slice(0, -1);
const textOf = (lines: string[]) => lines.map(line => `${line}\n`).join("");
const files = (gadgetId: number, text?: string): CodeContent =>
  new Map([[gadgetId, new Map(text === undefined ? [] : [[PATH, text]])]]);

const headOf = (workpieces: WorkpieceRecorder, gadgetId: WorkpieceId, after?: string) =>
  waitFor(`a new head for gadget ${gadgetId}`, async () => {
    const summary = workpieces.summaries.get(gadgetId);
    return summary?.type === "gadget" && summary.commitId !== undefined &&
        summary.commitId !== after ? summary.commitId : null;
  }, SETTLE_MS);

type Client = "left" | "right";
type EditorOp = { kind: "insert" | "delete" | "resend"; client: Client; lag: number; at: number };

const editorOp = (kind: fc.Arbitrary<EditorOp["kind"]>): fc.Arbitrary<EditorOp> =>
  fc.record({ kind, client: fc.constantFrom("left", "right"), lag: fc.nat({ max: 3 }), at: fc.nat() });

// A session opens with an edit, so every run has a draft to accept.
const editorSession = fc.tuple(
  editorOp(fc.constant("insert")),
  fc.array(editorOp(fc.constantFrom("insert", "delete", "resend")), { maxLength: 7 }),
).map(([first, rest]) => [first, ...rest]);

/** A resend arriving after the other editor's change landed: random cases reach it only sometimes. */
const resendAfterOther: [number, EditorOp[]] = [2, [
  { kind: "insert", client: "left", lag: 0, at: 0 },
  { kind: "insert", client: "right", lag: 0, at: 0 },
  { kind: "resend", client: "left", lag: 0, at: 0 },
]];

it.concurrent("stale and resent edits converge, and accepting commits the converged text", async () => {
  await fc.assert(fc.asyncProperty(
      fc.integer({ min: 1, max: SEED_LINES.length }),
      editorSession,
      async (seedCount, ops) => {
    using stack = new DisposableStack();
    const { ws } = await freshWorkspace(stack, "editors");
    const workpieces = new WorkpieceRecorder();
    const recorder = new ChangeRecorder();
    stack.use(await ws.subscribeToWorkpieces(stack.use(stubFor(workpieces))));
    stack.use(await ws.subscribeToChat(stack.use(stubFor(recorder))));
    await workpieces.loaded;

    const seedLines = SEED_LINES.slice(0, seedCount);
    const seed = textOf(seedLines);
    const gadget = stack.use(ws.createGadget("App", undefined, "APP"));
    const gadgetId = await gadget.getId();
    const empty = await headOf(workpieces, gadgetId);
    const seedChat = await ws.newChat("Seed", null, "auto");
    await ws.submitCodeChange(seedChat, {
      generation: 0, revision: 0, clientId: "seed", seq: 1,
      pins: [{ gadgetId, baseCommit: empty }], change: diffFiles(files(gadgetId), files(gadgetId, seed)),
    });
    expect(await ws.mergeChanges(seedChat)).toEqual({ outcome: "merged" });
    const head = await headOf(workpieces, gadgetId, empty);

    const chatId = await ws.newChat("Edit together", null, "auto");
    const pins = [{ gadgetId, baseCommit: head }];
    // The changes broadcast to this chat, in arrival order, which must number them 1..n.
    const stream = async (count: number) => {
      const changes = await waitFor(`${count} changes to chat ${chatId}`, async () => {
        const all = recorder.applied.filter(c => c.chatId === chatId);
        return all.length >= count ? all : null;
      }, SETTLE_MS);
      expect(changes.map(c => c.revision)).toEqual(changes.map((_, i) => i + 1));
      return changes;
    };
    const textAt = (changes: { change: CodeChange }[]) => {
      const text = changes.reduce((content, { change }) => applyCodeChange(content, change),
          files(gadgetId, seed)).get(gadgetId)?.get(PATH);
      if (typeof text !== "string") throw new Error(`${PATH} is not text`);
      return text;
    };

    const last = new Map<Client, { submission: CodeChangeSubmission; ack: object }>();
    const inserted: string[] = [];
    const deleted = new Set<string>();
    let revision = 0;
    for (const [i, { kind, client, lag, at }] of ops.entries()) {
      if (kind === "resend") {
        const prior = last.get(client);
        if (prior) expect(await ws.submitCodeChange(chatId, prior.submission)).toEqual(prior.ack);
        continue;
      }
      const base = Math.max(0, revision - lag);
      const before = textAt((await stream(revision)).slice(0, base));
      const lines = linesOf(before);
      // The editor submits its transaction's exact range (CodeEditor.tsx), so edits here are
      // spans too: a minimal diff could straddle lines and attribute a deletion to its neighbours.
      let span: { line: number; replaced: string; insert: string };
      if (kind === "insert") {
        inserted.push(`${client} ${i}`);
        span = { line: at % (lines.length + 1), replaced: "", insert: `${inserted.at(-1)}\n` };
      } else if (lines.length > 0) {
        const line = at % lines.length;
        deleted.add(lines[line]!);
        span = { line, replaced: `${lines[line]}\n`, insert: "" };
      } else {
        continue;
      }
      const edit = replaceSpanChange(
          before.length, textOf(lines.slice(0, span.line)).length, span.replaced, span.insert);
      const submission: CodeChangeSubmission = {
        generation: 0, revision: base, clientId: client, seq: (last.get(client)?.submission.seq ?? 0) + 1,
        pins, change: { [gadgetId]: [[PATH, { edit }]] },
      };
      const ack = await ws.submitCodeChange(chatId, submission);
      expect(ack).toEqual({ generation: 0, revision: ++revision });
      last.set(client, { submission, ack });
    }

    const converged = textAt(await stream(revision));
    const lines = linesOf(converged);
    const survivors = (all: string[]) => all.filter(line => !deleted.has(line));
    expect(lines.toSorted()).toEqual(survivors([...seedLines, ...inserted]).toSorted());
    expect(lines.filter(line => seedLines.includes(line))).toEqual(survivors(seedLines));

    expect(await ws.mergeChanges(chatId)).toEqual({ outcome: "merged" });
    // A draft that nets to no change (a line inserted, then deleted) leaves the head where it was.
    const merged = converged === seed ? head : await headOf(workpieces, gadgetId, head);
    expect(await ws.readFilesAtCommit(merged, [PATH])).toEqual([[PATH, { kind: "text", text: converged }]]);
    expect(recorder.applied.filter(c => c.chatId === chatId)).toHaveLength(revision);
  }), { ...PROPERTY_RUN_OPTIONS, numRuns: 15, examples: [resendAfterOther] });
});
