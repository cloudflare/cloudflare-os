// How a save or a removal an agent asks for reaches Memory (plans/memory.md): checked, planned
// against what Memory holds, and queued as one action its owner approves.
//
// Memory is private to its owner, and the Workshop alone knows whether a caller may learn of it:
// a gadget, a hook, a spawned agent and anyone in a shared workspace may not. So nothing here
// returns, throws or queues on the strength of what Memory holds until the Workshop has agreed to
// one of two things. A save of a new key that fits shows nothing, and goes straight to
// submitAction(), which refuses such a caller. Every other outcome authorizes an owner-private
// read first, which refuses them the same way.

import { buildDescription } from "@gadgets/gatekeeper-kit/action-description";
import {
  ActionApplyError, defineActions, type ActionJournal, type ActionSubmitter, type BoundActionSet,
  type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import type { ObservationGate } from "@gadgets/gatekeeper-kit/observers";
import {
  AGENT_MEMORY_MAX_ENTRIES, AGENT_MEMORY_MAX_LENGTH, type AgentMemoryProposal,
} from "@gadgets/workshop-shared/gatekeeper";
import { VENDOR_ID } from "./context-types.js";
import {
  assertMemoryKey, assertMemoryText, looksLikeCredential, MEMORY_FULL, MEMORY_OFF, memoryFits,
  memoryKeyProblem, memoryTextProblem, randomMemoryKeyFor, type AccountMemory, type MemoryChange,
  type MemoryEntry, type MemoryExpectation, type MemorySnapshot,
} from "./memory.js";

// One entry of a queued save. What the approval card shows of Memory is kept here, so the card
// and the write agree on what the save may replace.
type SaveEntry = {
  key: string;
  text: string;
  /** The owner's words a proposed save rests on. */
  quote?: string;
  expected: MemoryExpectation;
  /** The stored text this replaces. */
  replaces?: string;
  /** The texts of saves still waiting for approval that this replaces if they are applied first. */
  replacesQueued?: string[];
};

type RemovalEntry = {
  key: string;
  /** The stored text this removes (absent when removing only a save waiting for approval). */
  text?: string;
  expected: MemoryExpectation;
  /** As `SaveEntry.replacesQueued`. */
  removesQueued?: string[];
};

/**
 * `operationId` names the change wherever it is applied; an action ID only counts within one
 * workspace, and Memory is written from all of its owner's. `generation` is the Memory generation
 * the action was queued under.
 */
export type MemoryActions = {
  save: { operationId: string; generation: string; entries: SaveEntry[] };
  forget: { operationId: string; generation: string; entries: RemovalEntry[] };
};

const MEMORY_STALE =
  "An entry this would change was changed or removed after this was queued, so nothing was " +
  "written. Queue it again to change what Memory holds now.";

const MEMORY_ENDED =
  "Memory was turned off after this was queued, so nothing was written.";

// A failure that cannot pass is an ActionApplyError, which fails the action for good. Memory
// being off or full is an ordinary error: its owner can change either and apply again.
async function applyChange(
    memory: AccountMemory, generation: string, change: MemoryChange): Promise<void> {
  let { outcome } = await memory.write(change, generation);
  if (outcome === "stale") throw new ActionApplyError(MEMORY_STALE);
  if (outcome === "gone") throw new ActionApplyError(MEMORY_ENDED);
  if (outcome === "off") throw new Error(MEMORY_OFF);
  if (outcome === "full") throw new Error(MEMORY_FULL);
}

/**
 * The two Memory actions. Neither can be reverted: a revert runs for whoever may revert in the
 * workspace, which after a disclosure is not only the owner, and would rewrite the owner's Memory.
 * The owner changes an entry back on the Memory page. A description names the owner in the third
 * person: after a disclosure a member reads the card and the activity log too.
 */
export const MEMORY_ACTIONS = defineActions<AccountMemory, MemoryActions>({
  save: {
    kind: { tag: "memory.save", label: "Save to Memory" },
    autoApprovable: true,
    ownerPrivate: true,
    delivery: "continue-with-simulation",
    describe({ entries }) {
      let several = entries.length > 1;
      let description = buildDescription(
        (several ? `Saves ${entries.length} entries` : "Saves one entry") +
        " to the workspace owner's Memory, the list of facts loaded into the owner's own chats.");
      entries.forEach((entry, index) => {
        let label = (name: string) => several ? `${index + 1}. ${name}` : name;
        description.inline(label("Key"), entry.key).verbatim(label("Text"), entry.text);
        if (entry.replaces !== undefined) description.verbatim(label("Replaces"), entry.replaces);
        for (let text of entry.replacesQueued ?? []) {
          description.verbatim(label("Replaces, if saved first"), text);
        }
        if (entry.quote !== undefined) {
          description.verbatim(label("From the owner's message"), entry.quote);
        }
      });
      return {
        title: several ? `Save ${entries.length} entries to Memory` : "Save to Memory",
        ...description.finish(),
        implementsRevert: false,
      };
    },
    apply: ({ operationId, generation, entries }, memory) => applyChange(memory, generation, {
      operationId,
      saves: entries.map(({ key, text, expected }) => ({ key, text, expected })),
      removes: [],
    }),
  },
  forget: {
    kind: { tag: "memory.forget", label: "Remove from Memory" },
    // Rule 1: it removes content, and nothing restores it.
    autoApprovable: false,
    ownerPrivate: true,
    delivery: "continue-with-simulation",
    describe({ entries }) {
      let several = entries.length > 1;
      let description = buildDescription(
        (several ? `Removes ${entries.length} entries` : "Removes one entry") +
        " from the workspace owner's Memory. Chats that already loaded it keep what they loaded.");
      entries.forEach((entry, index) => {
        let label = (name: string) => several ? `${index + 1}. ${name}` : name;
        description.inline(label("Key"), entry.key);
        if (entry.text !== undefined) description.verbatim(label("Text"), entry.text);
        for (let text of entry.removesQueued ?? []) {
          description.verbatim(label("Removes, if saved first"), text);
        }
      });
      return {
        title: several ? `Remove ${entries.length} entries from Memory` : "Remove from Memory",
        ...description.finish(),
        implementsRevert: false,
      };
    },
    apply: ({ operationId, generation, entries }, memory) => applyChange(memory, generation, {
      operationId,
      saves: [],
      removes: entries.map(({ key, expected }) => ({ key, expected })),
    }),
  },
}, { fence: "none", vendorId: VENDOR_ID });

// A save of this workspace still waiting for a decision.
type QueuedSave = { operationId: string; key: string; text: string };

type SavePlan = {
  /** Why nothing can be saved, if so. */
  failure?: "off" | "full";
  /** The entries to queue. A request that would change nothing is left out. */
  saves: SaveEntry[];
  /**
   * Whether the plan rests on what Memory holds: anything but new keys that fit. The caller then
   * authorizes an owner-private read before it acts on the plan.
   */
  reads: boolean;
};

// Plans `requests` against the stored list. A save still waiting for approval is not part of
// Memory, so it counts toward no limit. But a later save of its key is planned against it too:
// asked for again it changes nothing, and asked to change it expects either the stored entry or
// the one the earlier save writes, whichever it finds. With `addsOnly`, a request for a key that
// is stored or waiting is left out whatever its text.
function planSaves(
    snapshot: MemorySnapshot, queued: QueuedSave[],
    requests: { key: string; text: string; quote?: string }[], addsOnly: boolean): SavePlan {
  if (!snapshot.on) return { failure: "off", saves: [], reads: true };
  let stored = new Map(snapshot.entries.map(entry => [entry.key, entry]));
  let texts = new Map(snapshot.entries.map(entry => [entry.key, entry.text]));
  let saves = new Map<string, SaveEntry>();
  let reads = false;
  for (let { key, text, quote } of requests) {
    let current = stored.get(key);
    let earlier = queued.filter(save => save.key === key);
    let latest = earlier.at(-1)?.text ?? current?.text;
    if (latest !== undefined) reads = true;
    if (latest === text || (addsOnly && latest !== undefined)) continue;
    let replacesQueued = [...new Set(earlier.map(save => save.text))].filter(other => other !== text);
    saves.set(key, {
      key,
      text,
      ...(quote === undefined ? {} : { quote }),
      expected: {
        revision: current?.revision ?? null,
        ...(earlier.length > 0 ? { orWrittenBy: earlier.map(save => save.operationId) } : {}),
      },
      ...(current && current.text !== text ? { replaces: current.text } : {}),
      ...(replacesQueued.length > 0 ? { replacesQueued } : {}),
    });
    texts.set(key, text);
  }
  let length = 0;
  for (let text of texts.values()) length += text.length;
  if (saves.size > 0 && !memoryFits(texts.size, length)) {
    return { failure: "full", saves: [], reads: true };
  }
  return { saves: [...saves.values()], reads };
}

// What an agent is told when its save does not fit. It names no entry: the Workshop copies an
// uncaught rejection into the tool's result, which stays in the chat and can be summarized, and
// the agent was given the list when the chat loaded Memory.
function memoryFullWith(entries: MemoryEntry[]): Error {
  let length = 0;
  for (let entry of entries) length += entry.text.length;
  return new Error(
    `Memory is full, so this was not saved: it holds ${entries.length} of ` +
    `${AGENT_MEMORY_MAX_ENTRIES} entries and ${length} of ${AGENT_MEMORY_MAX_LENGTH} characters. ` +
    "Merge entries that overlap or forget ones that no longer hold, then save again.");
}

const MEMORY_READ = {
  title: "Read Memory",
  description: "Compared a save or a removal with what Memory holds.",
};

/** Memory as one session reaches it: one caller's approval queue over the account's Memory. */
export class MemorySession implements Disposable {
  /**
   * @param queue Where actions are submitted. Owned by this session.
   * @param gate Authorizes the owner-private reads. Owned by this session.
   */
  constructor(
    private memory: AccountMemory,
    private journal: ActionJournal<TaggedAction<MemoryActions>>,
    private actions: BoundActionSet<MemoryActions>,
    private queue: ActionSubmitter & Disposable,
    private gate: ObservationGate,
  ) {}

  [Symbol.dispose](): void {
    this.gate[Symbol.dispose]();
    this.queue[Symbol.dispose]();
  }

  // This workspace's saves and removals still waiting for a decision under `generation`, oldest
  // first. One queued before Memory was last turned off can no longer be applied, so it counts
  // for nothing.
  #queued({ generation }: MemorySnapshot): {
    saves: QueuedSave[];
    removals: { key: string; revision: string | null; orWrittenBy: string[] }[];
  } {
    let saves: QueuedSave[] = [];
    let removals: { key: string; revision: string | null; orWrittenBy: string[] }[] = [];
    for (let { action } of this.journal.listPending()) {
      if (action.payload.generation !== generation) continue;
      if (action.kind === "save") {
        let { operationId, entries } = action.payload;
        for (let { key, text } of entries) saves.push({ operationId, key, text });
      } else {
        for (let { key, expected } of action.payload.entries) {
          removals.push({
            key, revision: expected.revision, orWrittenBy: expected.orWrittenBy ?? [],
          });
        }
      }
    }
    return { saves, removals };
  }

  async #save(snapshot: MemorySnapshot, entries: SaveEntry[]): Promise<void> {
    await this.actions.submit(this.queue, "save", {
      operationId: crypto.randomUUID(), generation: snapshot.generation, entries,
    });
  }

  // Plans the saves and, where the plan rests on what Memory holds, has the Workshop authorize
  // that read before the caller sees any of it.
  async #plan(requests: { key: string; text: string; quote?: string }[], addsOnly = false):
      Promise<{ snapshot: MemorySnapshot; plan: SavePlan }> {
    let snapshot = await this.memory.read();
    let plan = planSaves(snapshot, this.#queued(snapshot).saves, requests, addsOnly);
    if (plan.reads) await this.gate.authorize(MEMORY_READ, { kind: "ownerPrivate" });
    return { snapshot, plan };
  }

  /** `ContextLibrary.remember()`. */
  async remember(key: string, text: string): Promise<void> {
    assertMemoryKey(key);
    assertMemoryText(text);
    let { snapshot, plan } = await this.#plan([{ key, text }]);
    if (plan.failure === "off") throw new Error(MEMORY_OFF);
    if (plan.failure === "full") throw memoryFullWith(snapshot.entries);
    if (plan.saves.length > 0) await this.#save(snapshot, plan.saves);
  }

  /** `ContextLibrary.forget()`. */
  async forget(keys: string[]): Promise<void> {
    for (let key of keys) assertMemoryKey(key);
    if (keys.length === 0) return;
    // Whatever a removal does shows what Memory holds, so the read is authorized before it.
    await this.gate.authorize(MEMORY_READ, { kind: "ownerPrivate" });
    let snapshot = await this.memory.read();
    if (!snapshot.on) throw new Error(MEMORY_OFF);
    let queued = this.#queued(snapshot);
    let entries: RemovalEntry[] = [];
    for (let key of new Set(keys)) {
      let current = snapshot.entries.find(entry => entry.key === key);
      let earlier = queued.saves.filter(save => save.key === key);
      let revision = current?.revision ?? null;
      let orWrittenBy = earlier.map(save => save.operationId);
      // Nothing stored or queued to remove, or this workspace already has a removal covering it.
      if ((!current && earlier.length === 0) || queued.removals.some(removal =>
          removal.key === key && removal.revision === revision &&
          orWrittenBy.every(id => removal.orWrittenBy.includes(id)))) {
        continue;
      }
      let removesQueued = [...new Set(earlier.map(save => save.text))]
          .filter(text => text !== current?.text);
      entries.push({
        key,
        ...(current ? { text: current.text } : {}),
        expected: {
          revision,
          ...(orWrittenBy.length > 0 ? { orWrittenBy } : {}),
        },
        ...(removesQueued.length > 0 ? { removesQueued } : {}),
      });
    }
    if (entries.length === 0) return;
    await this.actions.submit(this.queue, "forget", {
      operationId: crypto.randomUUID(), generation: snapshot.generation, entries,
    });
  }

  /**
   * `Gatekeeper.proposeAgentMemory()`: one action for every proposal under a key that Memory
   * neither holds nor has a save waiting for. The Workshop draws proposals with a small model
   * that was told what the chat knows of Memory, so one under a taken key restates that entry or
   * would replace what the owner or their agent wrote with a guess. A proposal that fails the
   * checks a save gets is dropped by itself, since nobody could correct it. Throws if Memory is
   * off, or if the rest do not fit.
   */
  async propose(proposals: AgentMemoryProposal[]): Promise<void> {
    let requests = proposals.filter(({ key, text, quote }) =>
      memoryKeyProblem(key) === undefined &&
      memoryTextProblem(text) === undefined &&
      (quote === undefined || !looksLikeCredential(quote)));
    if (requests.length === 0) return;
    let { snapshot, plan } = await this.#plan(requests, true);
    if (plan.failure === "off") throw new Error(MEMORY_OFF);
    if (plan.failure === "full") throw new Error(MEMORY_FULL);
    if (plan.saves.length > 0) await this.#save(snapshot, plan.saves);
  }

  /**
   * The `/remember` command: saves `text` as typed under a new key made from its first words.
   *
   * It shows nothing Memory holds, so it authorizes no read and always goes to submitAction().
   * The key is on the approval card, so it is made without the keys Memory holds; `expected`
   * keeps a save whose key an entry has from replacing that entry.
   * Whether the save fits, and whether Memory is on, is settled when the action is applied, where
   * a failure reaches only the owner. Failing here instead would take an owner-private read, which
   * a command that starts a new chat cannot be given, or would tell someone the Workshop is about
   * to refuse how full Memory is.
   */
  async saveTyped(text: string): Promise<void> {
    assertMemoryText(text);
    await this.#save(await this.memory.read(), [{
      key: randomMemoryKeyFor(text), text, expected: { revision: null },
    }]);
  }
}
