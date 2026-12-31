// Compares an upload with what is live. The result holds live code, so it goes only to a preview,
// which checks who may see it each time, and is never stored.

import { diffTextLines, type GitDiffHunk } from "@gadgets/gatekeeper-kit/git-diff";
import type { UploadedFile } from "./form";

/** What an upload does to one file. */
export type FileChange = {
  name: string;
  status: "new" | "changed" | "unchanged" | "removed";
  /** How many lines it adds and removes, when they were counted. */
  lines?: { added: number; removed: number };
  /** Anything else to know, such as why there is no diff. */
  notes: string[];
  /** Unified. */
  diff?: string;
};

export type Comparison = {
  /** The live version, in words. Left out when none is live. */
  live?: string;
  files: FileChange[];
  /** What becomes of each setting that changes, and of each binding, in words. No live values. */
  settings: string[];
  bindings: string[];
};

export type ChangePreview =
  /** `stale` when something else went live since, so approving the change will not send it. */
  | ({ state: "waiting"; title: string; stale: boolean } & Comparison)
  /** Approved, denied or never there. */
  | { state: "settled" }
  | { state: "unavailable"; reason: string };

/**
 * What the preview's own code calls on the connection's session. Not in `workers-types.d.ts`, which
 * is what an agent is told.
 */
export interface ChangePreviewReads {
  /** Compares the waiting change that `ActionDescription.location` names with what is live now. */
  previewChange(anchor: string): Promise<ChangePreview>;
}

/** Undefined for bytes that are not text. */
export function decode(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

const MARKS = { context: " ", added: "+", removed: "-" } as const;

const unified = (hunks: GitDiffHunk[]) =>
  hunks
    .flatMap(({ header, lines }) => [
      header,
      // Only git's "no newline at end of file" marker has no line number.
      ...lines.map(({ kind, text, oldLineNumber, newLineNumber }) =>
        (oldLineNumber ?? newLineNumber) === undefined ? text : MARKS[kind] + text,
      ),
    ])
    .join("\n");

/**
 * The most to compare for one upload, counting old and new files. A diff takes several objects for
 * each line, so a small file of many lines can use up the memory that a large one would.
 */
const MAX_DIFF_BYTES = 4 * 1024 * 1024;
export const MAX_DIFF_LINES = 100_000;

function countLines(bytes: Uint8Array): number {
  let count = bytes.length && bytes.at(-1) !== 10 ? 1 : 0;
  for (const byte of bytes) if (byte === 10) count += 1;
  return count;
}

/** Says what an upload does to each file. Every uploaded file is text. */
export function compareFiles(files: readonly UploadedFile[], live: UploadedFile[]): FileChange[] {
  const before = new Map(live.map((file) => [file.name, file]));
  let bytesLeft = MAX_DIFF_BYTES;
  let linesLeft = MAX_DIFF_LINES;
  /** Whether these may be compared, counted before anything is allocated for them. */
  const fits = (sides: Uint8Array[]) => {
    const total = sides.reduce((sum, side) => sum + side.byteLength, 0);
    if (total > bytesLeft) return false;
    const count = sides.reduce((sum, side) => sum + countLines(side), 0);
    if (count > linesLeft) return false;
    bytesLeft -= total;
    linesLeft -= count;
    return true;
  };
  const changes = files.map(({ name, type, bytes }): FileChange => {
    const old = before.get(name);
    before.delete(name);
    const notes = old && old.type !== type ? [`type changed from ${old.type} to ${type}`] : [];
    if (old && Buffer.compare(old.bytes, bytes) === 0) {
      return { name, status: notes.length ? "changed" : "unchanged", notes };
    }
    const status = old ? "changed" : "new";
    if (!fits(old ? [old.bytes, bytes] : [bytes])) {
      return { name, status, notes: ["too large to compare", ...notes] };
    }
    const oldText = old && decode(old.bytes);
    if (old && oldText === undefined) notes.push("replaces a file that is not text");
    const { hunks, additions, deletions } = diffTextLines(oldText ?? "", decode(bytes)!);
    return {
      name,
      status,
      lines: { added: additions, removed: deletions },
      notes: hunks.length ? notes : ["empty", ...notes],
      ...(hunks.length && { diff: unified(hunks) }),
    };
  });
  // An upload replaces every file, so one it leaves out is gone from the new version.
  for (const { name, bytes } of before.values()) {
    changes.push({
      name,
      status: "removed",
      ...(decode(bytes) === undefined
        ? { notes: [`${bytes.byteLength} bytes, not text`] }
        : { lines: { added: 0, removed: countLines(bytes) }, notes: [] }),
    });
  }
  return changes;
}
