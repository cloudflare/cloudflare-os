// Memory: a short private list of facts about an account's owner (plans/memory.md). The list is
// one guarded collection with a document per entry (context-collection.ts), which no library index
// lists; the account's library says whether Memory is on and which collection holds it
// (user-library.ts). This file holds what both an agent's save (memory-actions.ts) and the owner's
// own edit (context-api.ts) go through: the checks on a key and a text, and the read and the write.

import {
  AGENT_MEMORY_MAX_ENTRIES, AGENT_MEMORY_MAX_ENTRY_LENGTH, AGENT_MEMORY_MAX_KEY_LENGTH,
  AGENT_MEMORY_MAX_LENGTH,
} from "@gadgets/workshop-shared/gatekeeper";
import type { ContextCollectionDurableObject } from "./context-collection.js";
import type { UserLibraryDurableObject } from "./user-library.js";
import { domainName } from "./domain.js";

/** Whether an account's Memory is on and where it lives, as its library records it. */
export type MemoryState = {
  /** False once the owner turned Memory off, or the account was disconnected. */
  on: boolean;
  /**
   * Replaced whenever Memory is turned off or the account disconnects. A save queued under one
   * generation never applies under another, and while Memory has no collection it is also the
   * list's revision.
   */
  generation: string;
  /** The collection holding the entries. Null while Memory is off, and until the first save. */
  collectionId: string | null;
};

/** One stored entry. */
export type MemoryEntry = {
  key: string;
  text: string;
  updated: Date;
  /** Names this version of the entry: a new UUID with every write, so none names two. */
  revision: string;
  /** The action that wrote this version (its operation ID). Absent for the owner's own edit. */
  writtenBy?: string;
};

/** Memory as one read finds it. */
export type MemorySnapshot = {
  on: boolean;
  generation: string;
  /** Names the list's state: it changes with every change and never repeats. */
  revision: string;
  /** Oldest first. Empty while Memory is off. */
  entries: MemoryEntry[];
};

/**
 * The state of an entry a change was made against. The change applies only to that state, so it
 * never replaces or removes a text nobody was shown.
 */
export type MemoryExpectation = {
  /** The entry's revision, or null for a key that had no entry. */
  revision: string | null;
  /**
   * Saves of this key still waiting for approval in the same workspace when the change was made,
   * by operation ID. The change also applies to an entry one of them wrote since, because its own
   * approval card showed their texts.
   */
  orWrittenBy?: string[];
};

/** Saves and removals written together or not at all. */
export type MemoryChange = {
  /** Names an action's change, so applying it twice writes once. Absent for the owner's own edit. */
  operationId?: string;
  saves: { key: string; text: string; expected: MemoryExpectation }[];
  removes: { key: string; expected: MemoryExpectation }[];
};

/**
 * - `stale`: an entry is no longer as the change expected. Nothing was written.
 * - `full`: the list would exceed a limit. Nothing was written.
 * - `off`: Memory is turned off.
 * - `gone`: Memory was turned off, or its account disconnected, after the change was made.
 */
export type MemoryWriteResult = { outcome: "applied" | "stale" | "full" | "off" | "gone" };

/** Shown where a save or an edit finds Memory turned off. */
export const MEMORY_OFF =
  "Memory is turned off. Turn it on from the Memory page in Skills, then try again.";

/** Shown where a save or an edit would exceed a limit. It carries no entry. */
export const MEMORY_FULL =
  `Memory is full: it holds at most ${AGENT_MEMORY_MAX_ENTRIES} entries and ` +
  `${AGENT_MEMORY_MAX_LENGTH.toLocaleString("en-US")} characters in total. Remove or shorten ` +
  "entries on the Memory page in Skills, then try again.";

const MEMORY_KEY = /^[a-z0-9][a-z0-9-]*$/;

/** Why `key` cannot be an entry's key, if it cannot. The message never repeats the key. */
export function memoryKeyProblem(key: string): string | undefined {
  if (key.length <= AGENT_MEMORY_MAX_KEY_LENGTH && MEMORY_KEY.test(key)) return undefined;
  return `A Memory key is 1 to ${AGENT_MEMORY_MAX_KEY_LENGTH} characters: lower-case letters, ` +
    "digits and hyphens, starting with a letter or a digit.";
}

/** Throws unless `key` has the form of an entry's key. */
export function assertMemoryKey(key: string): void {
  let problem = memoryKeyProblem(key);
  if (problem !== undefined) throw new Error(problem);
}

// Shapes that are almost never anything but a credential: a private key block, and tokens whose
// vendors give them a fixed prefix. Deliberately few. A password in a sentence passes; the
// approval card, which shows the text, is the check for everything else.
const CREDENTIAL_SHAPES = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  // GitHub
  /\bgh[pousr]_[A-Za-z0-9]{36,}/,
  /\bgithub_pat_[A-Za-z0-9_]{22,}/,
  // AWS access key IDs
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  // Slack
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/,
  // OpenAI and Anthropic API keys
  /\bsk-[A-Za-z0-9_-]{20,}/,
  // Google API keys
  /\bAIza[0-9A-Za-z_-]{35}\b/,
];

/** Whether `text` matches a known credential shape (private key or prefixed access token). */
export function looksLikeCredential(text: string): boolean {
  return CREDENTIAL_SHAPES.some(shape => shape.test(text));
}

/** Why `text` cannot be an entry's text, if it cannot. The message never repeats the text. */
export function memoryTextProblem(text: string): string | undefined {
  if (text.trim() === "") return "A Memory entry needs some text.";
  if (text.length > AGENT_MEMORY_MAX_ENTRY_LENGTH) {
    return `A Memory entry is at most ${AGENT_MEMORY_MAX_ENTRY_LENGTH} characters; this one has ` +
      `${text.length}.`;
  }
  if (looksLikeCredential(text)) {
    return "This looks like a credential (a private key or an access token). Memory is loaded " +
      "into chats, so it does not keep secrets.";
  }
  return undefined;
}

/** Throws unless `text` may be an entry's text. */
export function assertMemoryText(text: string): void {
  let problem = memoryTextProblem(text);
  if (problem !== undefined) throw new Error(problem);
}

// The base of a key for a text saved without one: its first words.
function memoryKeyBase(text: string): string {
  // The longest base, leaving room for what makes the key distinct.
  const maxLength = 40;
  let words = text.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ");
  let base = "";
  for (let word of words.slice(0, 5)) {
    let longer = base ? `${base}-${word}` : word;
    if (longer.length > maxLength) break;
    base = longer;
  }
  // No letter or digit to draw on, or a first word too long to use.
  return base || words[0]?.slice(0, maxLength) || "note";
}

/** A key for a text saved without one: its first words, made distinct from every key in `taken`. */
export function memoryKeyFor(text: string, taken: ReadonlySet<string>): string {
  let base = memoryKeyBase(text);
  let key = base;
  for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
  return key;
}

/**
 * A key for a text saved without one, for a caller that was given no read of Memory: its first
 * words and a random token. Nothing Memory holds changes it, so the write must refuse a key
 * that an entry already has.
 */
export function randomMemoryKeyFor(text: string): string {
  return `${memoryKeyBase(text)}-${crypto.randomUUID().slice(0, 8)}`;
}

/** Whether a list of that many entries and that total text length is within Memory's limits. */
export function memoryFits(entries: number, length: number): boolean {
  return entries <= AGENT_MEMORY_MAX_ENTRIES && length <= AGENT_MEMORY_MAX_LENGTH;
}

/** One account's Memory, as its gatekeeper and its management API reach it. */
export class AccountMemory {
  constructor(
    private collections: DurableObjectNamespace<ContextCollectionDurableObject>,
    private userLibraries: DurableObjectNamespace<UserLibraryDurableObject>,
    private domain: string,
    private accountId: string,
  ) {}

  #library() {
    return this.userLibraries.get(
      this.userLibraries.idFromName(domainName(this.domain, this.accountId)));
  }

  #collection(id: string) {
    return this.collections.get(this.collections.idFromName(domainName(this.domain, id)));
  }

  /** Whether Memory is on, and what it holds. */
  async read(): Promise<MemorySnapshot> {
    let state = await this.#library().memoryState();
    let list = state.collectionId === null ? null
        : await this.#collection(state.collectionId).readMemory(this.accountId, state.generation);
    // A collection the library named can only be gone because Memory was turned off since.
    if (!state.on || (state.collectionId && !list)) {
      return { on: false, generation: state.generation, revision: state.generation, entries: [] };
    }
    return {
      on: true,
      generation: state.generation,
      revision: list?.revision ?? state.generation,
      entries: list?.entries ?? [],
    };
  }

  /**
   * Writes `change`, creating the collection if this is Memory's first save. With `generation`,
   * only if Memory is still in that generation: an action passes the one it was queued under.
   */
  async write(change: MemoryChange, generation: string | null = null): Promise<MemoryWriteResult> {
    let state = change.saves.length > 0
      ? await this.#library().ensureMemoryCollection(this.domain, this.accountId, generation)
      : await this.#library().memoryState();
    if (generation !== null && state.generation !== generation) return { outcome: "gone" };
    if (!state.on) return { outcome: "off" };
    if (!state.collectionId) {
      // Nothing was ever saved, so every entry a removal names is already gone. A save finds no
      // collection only if Memory was turned off and on again while its collection was created.
      return { outcome: change.saves.length > 0 ? "gone" : "applied" };
    }
    return this.#collection(state.collectionId)
        .writeMemory(this.accountId, state.generation, change);
  }
}
