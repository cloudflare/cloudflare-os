// The settings as this page shows them: the server's, with edits on top that are saved shortly
// after the last one. An edit is never lost to a failed save or to another tab's change. Only team
// notes are dropped, when a conversation is connected or disconnected: they were not written for what is now.
// Instructions put in by a click, from a template or by Undo, give way to newer ones instead.

import { normalizeConfigPatch } from "./bot.ts";
import type { BotConfig, BotConfigPatch } from "./protocol.ts";

const SAVE_DELAY_MS = 600;

export type SaveStatus = "saved" | "saving" | "failed";

function merge(first: BotConfigPatch, then: BotConfigPatch): BotConfigPatch {
  const merged = { ...first, ...then };
  if (first.listening && then.listening) merged.listening = { ...first.listening, ...then.listening };
  return merged;
}

/** What a patch changes besides the team notes, if anything. */
function withoutNotes({ knowledge: _knowledge, ...rest }: BotConfigPatch): BotConfigPatch | undefined {
  return Object.keys(rest).length > 0 ? rest : undefined;
}

/** Stores `patch`, unless `expectedInstructions` are given and are not those stored. Returns what is stored then. */
type Save = (patch: BotConfigPatch, spaceId: string | null | undefined, expectedInstructions: string | undefined) => Promise<BotConfig>;

export class ConfigDraft {
  config: BotConfig;
  readonly #save: Save;
  readonly #onStatus: (status: SaveStatus) => void;
  /** The settings as the server last sent them. */
  #received: BotConfig;
  /** The conversation edits are made for: null while none is connected, undefined while it is not known which is. */
  #spaceId: string | null | undefined;
  /** Grows each time that changes, so that the answer to a save begun before does not replace the notes shown. */
  #spaceEpoch = 0;
  /** The edits on their way to the server, and those made since. */
  #sending: BotConfigPatch | undefined;
  #unsaved: BotConfigPatch | undefined;
  /** Instructions put in after those edits, as a distinct entry per click until the server has answered. */
  #replacement: { instructions: string } | undefined;
  /** The stored instructions changes here are based on, and those an in-flight instruction write expects to leave. */
  #base: string;
  #sent: string | undefined;
  #saving: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(config: BotConfig, save: Save, onStatus: (status: SaveStatus) => void) {
    this.config = this.#received = config;
    this.#base = config.instructions;
    this.#save = save;
    this.#onStatus = onStatus;
  }

  edit(patch: BotConfigPatch): void {
    // As the server will apply it, so that the page shows what is about to be stored.
    this.config = normalizeConfigPatch(this.config, patch);
    this.#unsaved = merge(this.#unsaved ?? {}, patch);
    if (patch.instructions !== undefined) this.#replacement = undefined;
    this.#onStatus("saving");
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.flush().catch(() => {}), SAVE_DELAY_MS);
  }

  /** Puts `instructions` in place of the current ones and saves them, unless someone else has stored newer ones. */
  replaceInstructions(instructions: string): void {
    this.#replacement = { instructions };
    this.#show();
    void this.flush().catch(() => {});
  }

  /** Takes the server's settings for `spaceId`, null if none is connected, under the edits made here that it does not have yet. */
  receive(config: BotConfig, spaceId: string | null | undefined): void {
    const changed = spaceId !== this.#spaceId;
    const moved = this.#spaceId !== undefined && changed;
    const unsaved = this.#unsaved;
    this.#spaceId = spaceId;
    if (changed) this.#spaceEpoch++;
    if (moved) {
      this.#sending = this.#sending && withoutNotes(this.#sending);
      this.#unsaved = unsaved && withoutNotes(unsaved);
    }
    this.#take(config);
    // Saves what is left, or only says that all is saved.
    if (moved && unsaved) void this.flush().catch(() => {});
  }

  /** Saves every edit now. Throws if that fails, keeping them for the next try. */
  flush(): Promise<void> {
    clearTimeout(this.#timer);
    return (this.#saving ??= this.#drain().finally(() => (this.#saving = undefined)));
  }

  /** Shows the server's `config`, whose instructions, if they are someone else's, outrank a replacement. */
  #take(config: BotConfig): void {
    this.#received = config;
    if (this.#sent !== undefined && config.instructions === this.#sent) {
      this.#base = this.#sent;
      this.#sent = undefined;
    } else if (config.instructions !== this.#base) {
      this.#replacement = undefined;
    }
    this.#show();
  }

  /** Shows the server's settings with the changes it does not have yet on top. */
  #show(): void {
    let config = this.#received;
    if (this.#sending) config = normalizeConfigPatch(config, this.#sending);
    if (this.#unsaved) config = normalizeConfigPatch(config, this.#unsaved);
    if (this.#replacement !== undefined) config = normalizeConfigPatch(config, this.#replacement);
    this.config = config;
    const changed = this.#replacement?.instructions ?? this.#unsaved?.instructions ?? this.#sending?.instructions;
    if (changed === undefined) this.#base = this.#received.instructions;
  }

  async #drain(): Promise<void> {
    while (this.#unsaved || this.#replacement !== undefined) {
      // Edits go first: a replacement still here was put in after any to the instructions.
      const edits = this.#unsaved;
      const replacement = edits ? undefined : this.#replacement;
      const patch = edits ?? replacement!;
      const epoch = this.#spaceEpoch;
      this.#sending = edits;
      this.#unsaved = undefined;
      this.#sent = patch.instructions !== undefined ? normalizeConfigPatch(this.#received, patch).instructions : undefined;
      this.#onStatus("saving");
      try {
        const saved = await this.#save(patch, this.#spaceId, replacement === undefined ? undefined : this.#base);
        this.#sending = undefined;
        // Unless another click replaced it meanwhile.
        if (this.#replacement === replacement) this.#replacement = undefined;
        this.#take(epoch === this.#spaceEpoch ? saved : { ...saved, knowledge: this.#received.knowledge });
        this.#sent = undefined;
      } catch (error) {
        this.#sending = undefined;
        this.#sent = undefined;
        // A conversation was connected or disconnected meanwhile: the rest is saved without the notes.
        const moved = epoch !== this.#spaceEpoch;
        const kept = edits && moved ? withoutNotes(edits) : edits;
        if (kept) this.#unsaved = merge(kept, this.#unsaved ?? {});
        this.#show();
        if (moved) continue;
        this.#onStatus("failed");
        throw error;
      }
    }
    this.#onStatus("saved");
  }
}
