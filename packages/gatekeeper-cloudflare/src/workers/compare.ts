// Compares an upload with what is live. The result holds live code, so it goes only to a preview,
// which checks who may see it each time, and is never stored.

import { escapeDisplayableText } from "@gadgets/gatekeeper-kit/action-card";
import { diffTextLines, type GitDiffHunk } from "@gadgets/gatekeeper-kit/git-diff";
import type { MeasuredFile } from "./version-files";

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
  /** Approved, and not done: it still has to be denied. `isUnknown` when it may have happened. */
  | { state: "failed"; title: string; reason: string; isUnknown: boolean }
  /** Approved, denied or never there. */
  | { state: "settled" }
  | { state: "unavailable"; reason: string };

/**
 * Ends a line of JavaScript but not of the page, so code after it would read as part of a comment.
 * A carriage return right before git's "no newline at end of file" marker had no line feed either.
 */
const HIDDEN_BREAK = /\r(?!\n(?!\\ No newline))|[\u2028\u2029]/g;

const writtenOut = (text: string) =>
  escapeDisplayableText(text).replace(
    HIDDEN_BREAK,
    (found) => `\\u${found.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

/**
 * The preview with invisible and bidirectional characters and hidden line breaks written out: code
 * could otherwise read as something it is not. Only for showing, so after files are compared.
 */
export const displayable = (preview: ChangePreview): ChangePreview =>
  JSON.parse(JSON.stringify(preview), (key, value) => {
    if (typeof value !== "string") return value;
    // A diff leaves out the line feed of its last line, which would make a CRLF look broken.
    return key === "diff" ? writtenOut(`${value}\n`).slice(0, -1) : writtenOut(value);
  });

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

/** Why a file's code is not shown, so that nobody takes what is shown for all of it. */
const TOO_LARGE = "too large to compare";
const NO_ROOM = "not compared, as the other files used up what one preview can show";

/** The part of what one preview can show that comparing these takes, counted before it is done. */
const shareOf = (sides: MeasuredFile[]) =>
  Math.max(
    sides.reduce((sum, side) => sum + side.size, 0) / MAX_DIFF_BYTES,
    sides.reduce((sum, side) => sum + side.lines, 0) / MAX_DIFF_LINES,
  );

/**
 * Picks the files to compare. Small ones go first, since one large file could use up what all of
 * them need. The file a Worker starts in goes before those, but only if it leaves them half.
 */
function withRoom(shares: Map<string, number>, main: unknown): Set<string> {
  const isFirst = (name: string, share: number) => name === main && share <= 0.5;
  const order = [...shares].toSorted(
    ([a, x], [b, y]) => Number(isFirst(b, y)) - Number(isFirst(a, x)) || x - y,
  );
  let left = 1;
  const picked = new Set<string>();
  for (const [name, share] of order) {
    if (share > left) continue;
    left -= share;
    picked.add(name);
  }
  return picked;
}

/** The files before or after an upload. Each is measured, so only those that are shown are held. */
export type Files = {
  measured: readonly MeasuredFile[];
  /** The contents of the files by these names. */
  read(names: ReadonlySet<string>): Promise<Map<string, Uint8Array>>;
};

/**
 * Says what an upload does to each file. Every uploaded file is text, and `main` is the one that the
 * Worker starts in.
 */
export async function compareFiles(
  uploaded: Files,
  live: Files,
  main?: unknown,
): Promise<FileChange[]> {
  const files = uploaded.measured;
  const before = new Map(live.measured.map((file) => [file.name, file]));
  const isSame = ({ name, digest }: MeasuredFile) => before.get(name)?.digest === digest;
  const shares = new Map(
    files
      .filter((file) => !isSame(file))
      .map((file) => {
        const old = before.get(file.name);
        return [file.name, shareOf(old ? [old, file] : [file])];
      }),
  );
  const picked = withRoom(shares, main);
  const newCode = await uploaded.read(picked);
  const replaced = new Set([...picked].filter((name) => before.get(name)?.isText));
  const oldCode = replaced.size ? await live.read(replaced) : new Map<string, Uint8Array>();
  const changes = files.map((file): FileChange => {
    const { name, type } = file;
    const old = before.get(name);
    const notes = old && old.type !== type ? [`type changed from ${old.type} to ${type}`] : [];
    if (isSame(file)) return { name, status: notes.length ? "changed" : "unchanged", notes };
    const status = old ? "changed" : "new";
    if (!picked.has(name)) {
      return { name, status, notes: [shares.get(name)! > 1 ? TOO_LARGE : NO_ROOM, ...notes] };
    }
    if (old && !old.isText) notes.push("replaces a file that is not text");
    const oldText = old?.isText ? decode(oldCode.get(name)!)! : "";
    const { hunks, additions, deletions } = diffTextLines(oldText, decode(newCode.get(name)!)!);
    return {
      name,
      status,
      lines: { added: additions, removed: deletions },
      notes: hunks.length ? notes : ["empty", ...notes],
      ...(hunks.length && { diff: unified(hunks) }),
    };
  });
  for (const { name } of files) before.delete(name);
  // An upload replaces every file, so one it leaves out is gone from the new version.
  for (const { name, size, lines, isText } of before.values()) {
    changes.push({
      name,
      status: "removed",
      ...(isText
        ? { lines: { added: 0, removed: lines }, notes: [] }
        : { notes: [`${size} bytes, not text`] }),
    });
  }
  return changes;
}
