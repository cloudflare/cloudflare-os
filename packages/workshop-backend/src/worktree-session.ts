// The programmatic Worktree binding: the RpcTarget behind a worktree's env entry in the agent's
// executeCode sandbox (worktree-binding.d.ts defines the agent-facing contract).
//
// A session is minted per executeCode run by the overseer's binding-loopback dispatch
// (startGatekeeperSession, target type "worktree") and lives exactly as long as the execution:
// every operation resolves against the running turn's state through WorktreeTurnAccess
// (agent.ts), so binding operations and file-tool operations see one consistent worktree, and
// writes and commits buffer into the same step and become durable at the same barrier. The git
// side -- base-tree walks, blob reads, commit writes -- goes through the host's WorkspaceGitCache,
// the same plumbing the file tools' lazy reads use. Only getReplicator() hands out access that
// outlives the execution: the worktree's WorktreeReplicator (worktree-replica.ts), for a gatekeeper
// keeping a replica of it.
//
// The env.GIT binding (git-binding.ts) serves this same class for its in-memory worktrees,
// substituting a single object holding the worktree's state for both the turn and the host.
//
// Content rules match the file tools': regular files of either mode are operable (an edited
// executable keeps its bit), symlink/gitlink/directory paths throw their descriptive errors,
// and unreadable *content* (binary) is distinguished from path-shape errors by
// UnreadableContentError -- writeFile falls back to a whole-file `set` on it, while grep
// reports it as a structured error entry (a "(skipped: ...)" note in the freeform format) and
// diff likewise (a "(cannot diff ...)" note).
//
// Gitlinks are set and deleted by the submodule operations instead, as pointers only: a child's
// commit is never looked up. A gitlink in the overlay obeys the same file-operation rules as
// one in the base, and `.gitmodules` is an ordinary file.

import { RpcTarget } from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import { structuredPatch } from "diff";
import type {
  DiffFile, DiffFileKind, DiffHunk, DiffLine, DiffSubmodule, StructuredDiffResult,
  StructuredGrepResult, Worktree, WorktreeFileEntry, WorktreeSubmoduleEntry,
} from "./worktree-binding";
import type { AiChatAuthorInfo, WorkpieceId } from "@gadgets/workshop-shared/api";
import type { ReplicableWorktree, WorktreeReplicator } from "@gadgets/workshop-shared/worktree-replica";
import {
  diffFiles, isGitlinkRef, validateCodeChangeSchema, type BytesRef, type FileChange,
  type FileContent,
} from "@gadgets/workshop-shared/code-change";

import {
  UnreadableContentError, assertNotGitlink, assertOverlayRoomAt, commitIdentityForAuthor,
  type WorkspaceGitCache,
} from "./git-cache";
import { blobOid, blobOnlyGitFileNamed } from "./git-codec";
import { formatUnifiedDiff, type WorktreeTurnAccess } from "./agent";
import { formatGrep, scanWorkpieceForGrep } from "./grep";
import { blobByteStream } from "./git-chunked-blob";

// The most a binding's grep() or structuredGrep() returns, in the characters of its `grep -n`
// lines: a broad search of a large upload would otherwise hold every match in the Overseer.
const MAX_BINDING_GREP_CHARS = 1024 * 1024;

/**
 * How much one diff() or structuredDiff() reads before it stops reading file contents. The diff
 * holds both sides' text of every file it reads until it returns, and pulls each missing blob
 * as it goes, so without a total a diff between distant commits (a branch rebased onto a much
 * newer base, say: thousands of changed paths) holds far more than the Overseer's 128 MB and
 * resets it, mid-turn, again on every resume. Once either limit is reached, the remaining paths
 * are resolved only to their tree entries, never their blobs: a gitlink change is still reported
 * in full, a file whose blob and mode match on both sides is dropped as unchanged, and any other
 * changed file is listed as a note (`errors` in structuredDiff()) without being read.
 *
 * `maxTextChars` counts the UTF-16 length of both sides of every file read, a symlink's target
 * included. It is checked before each file, so one file pair can still take the total past it, up
 * to the per-file whole-text limit (MAX_WHOLE_TEXT_BYTES) on each side. Mutable only so tests can
 * lower it.
 */
export const DIFF_BUDGET = {
  maxFiles: 500,
  maxTextChars: 8 * 1024 * 1024,
};

function diffBudgetNote(): string {
  return `not diffed: the diff reached its limit of ${DIFF_BUDGET.maxFiles} files or ` +
      `${DIFF_BUDGET.maxTextChars / (1024 * 1024)} Mi characters of text before this path. Diff a ` +
      `narrower range (e.g. a merge base against the head) or read this file directly`;
}

/**
 * What the session needs from the overseer: the git plumbing, the worktree's registry record
 * (whose headCommit the step barrier owns), and its replicator. Structurally satisfied by
 * OverseerImpl.
 */
export interface WorktreeSessionHost {
  gitCache: WorkspaceGitCache;
  getWorktreeRecord(id: WorkpieceId): WorktreeRecordView;
  /** ReplicableWorktree.getReplicator(); absent where the worktree can't be replicated. */
  getWorktreeReplicator?(id: WorkpieceId): Promise<WorktreeReplicator>;
}

/** The slice of the worktree registry record the session reads. */
export interface WorktreeRecordView {
  /** The last explicit commit -- what the API reports as HEAD and what commit() parents on. */
  headCommit: string;
}

/**
 * The Worktree binding served to executeCode. One instance per (execution, worktree); see the
 * module doc for how state splits between the turn (`turn`) and the workspace (`host`).
 */
@validateRpc()
export class WorktreeSessionImpl extends RpcTarget implements Worktree, ReplicableWorktree {
  /**
   * `author` resolves who commits are attributed to. It is called only by commit(), so a session
   * that never commits never pays for resolving it (env.GIT's may need an RPC to the owner's DO).
   */
  constructor(private host: WorktreeSessionHost, private worktreeId: WorkpieceId,
              private turn: WorktreeTurnAccess, private author: () => Promise<AiChatAuthorInfo>) {
    super();
  }

  // The base commit the overlay is expressed against: the chat pin's base while the worktree is
  // pinned, else its accepted commit (see WorktreeTurnAccess.getBaseCommit).
  #pinBase(): string {
    let base = this.turn.getBaseCommit(this.worktreeId);
    if (base === undefined) {
      throw new Error("This worktree is not part of the current session.");
    }
    return base;
  }

  // The worktree's HEAD -- the last explicit commit: one buffered earlier in this turn, else
  // the registry record's (advanced at each step's barrier).
  #head(): string {
    return this.turn.getBufferedHead(this.worktreeId)
        ?? this.host.getWorktreeRecord(this.worktreeId).headCommit;
  }

  async listFiles(path?: string, options?: { recursive?: boolean })
      : Promise<WorktreeFileEntry[]> {
    let base = this.#pinBase();
    let scope = path ?? "";
    let recursive = options?.recursive ?? false;
    let overlay = this.turn.getOverlayFiles(this.worktreeId);
    let removed = this.turn.getRemovedPaths(this.worktreeId);

    if (overlay.has(scope)) throw new Error(`${scope} is not a directory`);
    let baseScope = scope === "" || !removed.has(scope)
        ? await this.host.gitCache.pathEntryAtCommit(base, scope) : undefined;
    if (baseScope !== undefined && baseScope.kind !== "dir") {
      throw new Error(`${scope} is not a directory`);
    }

    // Base entries first (removed files drop out, and directories those removals hollowed out
    // prune with them -- git has no empty directories, so a directory whose files are all
    // tombstoned no longer exists, matching the tree commit() would write), then overlay paths:
    // a touched regular file keeps its executable bit, while replacement/overlay-only paths
    // take their overlay kind, plus the directories their paths imply.
    let prefix = scope === "" ? "" : `${scope}/`;
    // Any deletion under the scope can hollow out a directory, and judging that takes the full
    // subtree, so it forces the recursive walk even for a non-recursive listing.
    let removedInScope = [...removed].some(removedPath => removedPath.startsWith(prefix));
    let entries = new Map<string, WorktreeFileEntry["kind"]>();
    if (baseScope !== undefined) {
      let listing = await this.host.gitCache.listCommitTreePaths(
          base, scope === "" ? undefined : scope, { recursive: recursive || removedInScope });
      for (let entry of listing) {
        if (!recursive && entry.path.slice(prefix.length).includes("/")) continue;
        if (entry.kind !== "dir" && removed.has(entry.path)) continue;
        entries.set(entry.path, entry.kind);
      }
      if (removedInScope) {
        // A directory survives only if some non-directory entry under it does (symlinks always
        // do -- they can't be deleted). Overlay additions under a pruned directory re-add it
        // below.
        let survivors = listing.filter(
            entry => entry.kind !== "dir" && !removed.has(entry.path));
        for (let [entryPath, kind] of entries) {
          if (kind === "dir" &&
              !survivors.some(survivor => survivor.path.startsWith(`${entryPath}/`))) {
            entries.delete(entryPath);
          }
        }
      }
    }
    for (let [overlayPath, value] of overlay) {
      if (prefix !== "" && !overlayPath.startsWith(prefix)) continue;
      let segments = overlayPath.slice(prefix.length).split("/");
      let depth = recursive ? segments.length : Math.min(segments.length, 2);
      for (let i = 1; i < depth; i++) {
        let dir = prefix + segments.slice(0, i).join("/");
        if (!entries.has(dir)) entries.set(dir, "dir");
      }
      if (recursive || segments.length === 1) {
        if (isGitlinkRef(value)) {
          entries.set(overlayPath, "submodule");
        } else if (entries.get(overlayPath) !== "executable") {
          entries.set(overlayPath, "file");
        }
      }
    }
    // Nothing at all under the scope: absent from the base (or hollowed out entirely) and no
    // overlay path either. The root always exists, even over an emptied worktree.
    if (scope !== "" && entries.size === 0) {
      throw new Error(`${scope}: no such directory`);
    }
    return [...entries]
        .map(([entryPath, kind]) => ({ path: entryPath, kind }))
        .toSorted((a, b) => a.path < b.path ? -1 : 1);
  }

  async readFile(path: string): Promise<string> {
    this.#pinBase();
    let text = await this.turn.readFile(this.worktreeId, path);
    if (text === undefined) throw new Error(`${path}: no such file`);
    return text;
  }

  async #byteValue(path: string): Promise<string | BytesRef> {
    const value = this.turn.getOverlayFiles(this.worktreeId).get(path);
    assertNotGitlink(path, value);
    if (value !== undefined) return value;
    if (this.turn.getRemovedPaths(this.worktreeId).has(path)) throw new Error(`${path}: no such file`);
    const base = await this.host.gitCache.fileBytesAtCommit(this.#pinBase(), path);
    // The session may have closed while the base faulted in; do not serve it after revocation.
    this.#pinBase();
    if (!base) throw new Error(`${path}: no such file`);
    const current = this.turn.getOverlayFiles(this.worktreeId).get(path);
    if (this.turn.getRemovedPaths(this.worktreeId).has(path)) throw new Error(`${path}: no such file`);
    assertNotGitlink(path, current);
    return current ?? base;
  }
  async readBytes(path: string, range?: {offset: number; length: number}): Promise<ReadableStream<Uint8Array>> {
    this.#pinBase();
    const value = await this.#byteValue(path);
    if (typeof value === "string") {
      const bytes = new TextEncoder().encode(value);
      const {offset, length} = checkByteRange(range, bytes.length);
      return new ReadableStream({pull: c => {
        this.#pinBase();
        c.enqueue(bytes.slice(offset, offset + length)); c.close();
      }}, {highWaterMark: 0});
    }
    // A blob streams a piece at a time, never read whole, and each piece checks first that the
    // session is still live, so revocation stops the stream.
    const reader = this.host.gitCache.openBlobRef(value.oid, value.byteLength);
    return blobByteStream(reader, checkByteRange(range, reader.size), () => this.#pinBase());
  }
  async writeBytes(path: string, content: Uint8Array | ReadableStream<Uint8Array>): Promise<void> {
    let base = this.#pinBase();
    try {
      // Same base-entry rule as writeFile: only a still-live base entry is checked.
      let overlay = this.turn.getOverlayFiles(this.worktreeId);
      if (!overlay.has(path) && !this.turn.getRemovedPaths(this.worktreeId).has(path)) {
        await this.host.gitCache.assertWorktreePathWritable(base, path, overlay);
      } else {
        assertOverlayRoomAt(path, overlay);
      }
      this.#pinBase();
    } catch (err) {
      if (!(content instanceof Uint8Array)) await content.cancel(err).catch(() => {});
      throw err;
    }
    // A stream's length isn't known up front, so its blob is hashed in a second pass.
    const value: BytesRef = content instanceof Uint8Array ? this.host.gitCache.writeBlob(content)
        : await this.host.gitCache.writeBlobStream(content);
    const change = {setBytes: value};
    validateCodeChangeSchema({[this.worktreeId]: [[path, change]]});
    // A command's submission may have re-rooted the worktree meanwhile (WorktreeTurnAccess.reRoot),
    // perhaps making the path a directory: check it again against the new base.
    for (let now = this.#pinBase(); now !== base; now = this.#pinBase()) {
      base = now;
      await this.host.gitCache.assertWorktreePathWritable(
          base, path, this.turn.getOverlayFiles(this.worktreeId));
    }
    // A concurrent call may have put something in the way meanwhile.
    assertOverlayRoomAt(path, this.turn.getOverlayFiles(this.worktreeId));
    this.turn.appendChange(this.worktreeId, path, change);
  }
  async writeFile(path: string, text: string): Promise<void> {
    let base = this.#pinBase();
    let overlay = this.turn.getOverlayFiles(this.worktreeId);
    let before: string | undefined;
    if (overlay.has(path)) {
      const value = overlay.get(path);
      before = typeof value === "string" ? value : undefined;
    } else if (!this.turn.getRemovedPaths(this.worktreeId).has(path)) {
      // The base entry is still live: reject symlink/gitlink/directory targets with the
      // descriptive read errors (the same rule as the writeFile tool), then read the base text
      // -- faulting it into the session content, so the diffed edit below applies against it.
      // Unreadable *content* is fine: a whole-file set is coherent against any base.
      await this.host.gitCache.assertWorktreePathWritable(base, path, overlay);
      try {
        before = await this.turn.readFile(this.worktreeId, path);
      } catch (err) {
        if (!(err instanceof UnreadableContentError)) throw err;
      }
    }
    // A command's submission may have re-rooted the worktree meanwhile (WorktreeTurnAccess.reRoot),
    // so that neither the checks nor `before` hold: start again against the new base.
    if (this.#pinBase() !== base) return this.writeFile(path, text);
    if (before === text) return;  // no-op: nothing to record

    // A readable existing file gets a minimal diffed edit (fast-diff via diffFiles), keeping
    // rows and composed changes bounded by changed regions; a new file -- and an unreadable
    // base -- gets a whole-file `set`.
    let change: FileChange = { set: text };
    if (before !== undefined) {
      let one = (value: string) => new Map([[this.worktreeId, new Map([[path, value]])]]);
      change = diffFiles(one(before), one(text))[this.worktreeId][0][1];
    }
    // A concurrent call may have put something in the way while the base text was read.
    assertOverlayRoomAt(path, this.turn.getOverlayFiles(this.worktreeId));
    this.turn.appendChange(this.worktreeId, path, change);
  }

  async deleteFile(path: string): Promise<void> {
    let base = this.#pinBase();
    let overlay = this.turn.getOverlayFiles(this.worktreeId);
    assertNotGitlink(path, overlay.get(path));
    if (!overlay.has(path)) {
      if (this.turn.getRemovedPaths(this.worktreeId).has(path)) {
        throw new Error(`${path}: no such file`);
      }
      // Same base-entry rules as writes: symlink/gitlink/directory paths throw their
      // descriptive errors (deleting a directory's last *file* prunes the directory at commit
      // instead). Unreadable content is deletable -- only the entry's shape matters.
      if (await this.host.gitCache.pathEntryAtCommit(base, path) === undefined) {
        throw new Error(`${path}: no such file`);
      }
      await this.host.gitCache.assertWorktreePathWritable(base, path);
      // As in writeFile: a re-root meanwhile invalidates the checks.
      if (this.#pinBase() !== base) return this.deleteFile(path);
      // A concurrent call may have set a submodule at the path meanwhile.
      assertNotGitlink(path, this.turn.getOverlayFiles(this.worktreeId).get(path));
    }
    this.turn.appendChange(this.worktreeId, path, { remove: true });
  }

  async grep(pattern: RegExp, path?: string | string[]): Promise<string> {
    let scan = await scanWorkpieceForGrep(this.host.gitCache, this.turn, this.worktreeId,
        this.#pinBase(), path, pattern, MAX_BINDING_GREP_CHARS);
    return formatGrep(scan, Infinity);
  }

  async structuredGrep(pattern: RegExp, path?: string | string[])
      : Promise<StructuredGrepResult> {
    let { matches, errors, omitted } = await scanWorkpieceForGrep(this.host.gitCache, this.turn,
        this.worktreeId, this.#pinBase(), path, pattern, MAX_BINDING_GREP_CHARS);
    // All matches are promised, so a search with more than fit fails rather than returning some.
    if (omitted) {
      throw new Error(`structuredGrep() matched ${matches.length + omitted} lines, more than ` +
          `fit in one result (${MAX_BINDING_GREP_CHARS} characters). Narrow the pattern or the path.`);
    }
    return { matches, errors };
  }

  async listSubmodules(): Promise<WorktreeSubmoduleEntry[]> {
    let base = this.#pinBase();
    let listing = await this.host.gitCache.listCommitTreePaths(base, undefined, { recursive: true });
    // As in writeFile: a re-root meanwhile leaves the listing describing another base.
    if (this.#pinBase() !== base) return this.listSubmodules();
    let overlay = this.turn.getOverlayFiles(this.worktreeId);
    let removed = this.turn.getRemovedPaths(this.worktreeId);
    let commits = new Map<string, string>();
    for (let entry of listing) {
      if (entry.kind === "submodule" && !removed.has(entry.path) && !overlay.has(entry.path)) {
        commits.set(entry.path, entry.oid);
      }
    }
    for (let [path, value] of overlay) {
      if (isGitlinkRef(value)) commits.set(path, value.commitId);
    }
    return [...commits].toSorted(([a], [b]) => a < b ? -1 : 1)
        .map(([path, commitId]) => ({ path, commitId }));
  }

  async setSubmodule(path: string, commitId: string): Promise<void> {
    // A child's commit belongs to another repository, so unlike a commit this workspace diffs or
    // builds on, it is checked for its shape alone and never looked up.
    validateCodeChangeSchema({ [this.worktreeId]: [[path, { setGitlink: { commitId } }]] });
    // Git requires every `.gitmodules` and `.gitattributes` entry to be a blob: `fsck`, and with
    // it a host's push checks, refuses a tree with a gitlink of either name, at any depth.
    let name = path.slice(path.lastIndexOf("/") + 1);
    let file = blobOnlyGitFileNamed(name);
    if (file !== undefined) {
      throw new Error(`${path}: git keeps the name ${JSON.stringify(name)} for the ${file} ` +
          "file, so it can't be a submodule");
    }
    await this.#atGitlink(path, current => {
      if (current === null) throw new Error(`${path} already exists and is not a submodule`);
      if (current !== commitId) {
        this.turn.appendChange(this.worktreeId, path, { setGitlink: { commitId } });
      }
    });
  }

  async deleteSubmodule(path: string): Promise<void> {
    await this.#atGitlink(path, current => {
      if (typeof current !== "string") throw new Error(`${path}: no such submodule`);
      this.turn.appendChange(this.worktreeId, path, { remove: true });
    });
  }

  // Calls `act` with what the worktree holds at `path`: the commit a gitlink there pins, null
  // for anything else (a file, a symlink, a directory), or undefined for nothing; throws if the
  // path has no place in the worktree (see assertWorktreeHasPlaceFor). `act` runs in the same
  // synchronous step as the last check, so what it appends can't race another call's: a write
  // or a command's re-root (WorktreeTurnAccess.reRoot) while the base was read starts the read
  // again, and nothing else can land between the answer and `act`.
  async #atGitlink(path: string, act: (current: string | null | undefined) => void)
      : Promise<void> {
    for (;;) {
      let base = this.#pinBase();
      let revision = this.turn.getRevision(this.worktreeId);
      let overlay = this.turn.getOverlayFiles(this.worktreeId);
      let held = overlay.get(path);
      if (held !== undefined) return act(isGitlinkRef(held) ? held.commitId : null);
      // Files the session wrote beneath the path make it a directory.
      if ([...overlay.keys()].some(overlayPath => overlayPath.startsWith(`${path}/`))) {
        return act(null);
      }
      assertOverlayRoomAt(path, overlay);
      if (this.turn.getRemovedPaths(this.worktreeId).has(path)) return act(undefined);
      await this.host.gitCache.assertWorktreeHasPlaceFor(base, path);
      let entry = await this.host.gitCache.pathEntryAtCommit(base, path);
      if (this.#pinBase() !== base || this.turn.getRevision(this.worktreeId) !== revision) continue;
      return act(entry === undefined ? undefined : entry.kind === "submodule" ? entry.oid : null);
    }
  }

  async commit(message: string): Promise<string> {
    // Resolved first: it may be an RPC, and the worktree state read below shouldn't go stale
    // across it.
    let author = commitIdentityForAuthor(await this.author());
    let base = this.#pinBase();
    let previousHead = this.#head();

    // The current content is by definition pinBase's tree with the epoch's overlay applied, so
    // the tree builds from (treeBase: pinBase, overlay) directly -- no diff computation -- while
    // the *parent* is the last explicit commit: if accepts have advanced the pin through
    // auto-commits since, they simply never appear in this commit's ancestry (squash semantics;
    // see WorktreeRecord). The overlay may include lazily-read untouched files; content
    // addressing makes rewriting them a no-op that reuses their blob oids and modes.
    let changes = worktreeChanges(this.turn, this.worktreeId);
    let commit = await this.host.gitCache.writeChangedFilesAsCommit(changes, {
      treeBase: base,
      parents: [previousHead],
      author,
      message,
      timestamp: new Date(),
    });

    // The record's pinBase and the epoch's rows are deliberately untouched: the rows remain the
    // single durable record of the overlay, so replaying them on top of the unchanged base
    // cannot double-apply. Only the head advances -- in memory now, durably at the step's
    // barrier (see WorktreeTurnAccess.appendCommit) -- and a worktree not yet pinned in the
    // chat pins at its (unchanged) base, so the advancement is a revertable proposed change.
    this.turn.appendCommit(this.worktreeId, commit, previousHead);
    return commit;
  }

  async diff(commitId?: string): Promise<string> {
    let parts: string[] = [];
    for (let change of await this.#changes(commitId)) {
      if ("submodule" in change) {
        let { path, oldCommitId, newCommitId } = change.submodule;
        // As git renders a gitlink: its mode on addition or removal, then its commit as a
        // one-line file.
        if (oldCommitId === undefined || newCommitId === undefined) {
          parts.push([`diff --git a/${path} b/${path}`,
                      `${oldCommitId === undefined ? "new" : "deleted"} file mode 160000`]
              .join("\n"));
        }
        parts.push(formatUnifiedDiff(
            path,
            oldCommitId === undefined ? "" : `Subproject commit ${oldCommitId}\n`,
            newCommitId === undefined ? "" : `Subproject commit ${newCommitId}\n`,
            oldCommitId !== undefined, newCommitId !== undefined)!);
        continue;
      }
      let file = change.file;
      if (file.note !== undefined) {
        parts.push(`(cannot diff ${file.path}: ${file.note})`);
        continue;
      }
      // An executable's mode is spelled as git spells it, ahead of the content diff (if any): a
      // mode change, or an added/removed executable. (Git also spells out the default 100644 of
      // an added/removed regular file; that is left implied here, to keep the common case terse.)
      let modeLines = gitModeLines(file);
      if (modeLines.length > 0) {
        parts.push([`diff --git a/${file.path} b/${file.path}`, ...modeLines].join("\n"));
        if (file.oldText === file.newText) continue;  // only the mode changed
      }
      let diff = formatUnifiedDiff(file.path, file.oldText ?? "", file.newText ?? "",
                                   file.oldText !== undefined, file.newText !== undefined);
      if (diff !== undefined) parts.push(diff);
    }
    return parts.join("\n");
  }

  async structuredDiff(commitId?: string): Promise<StructuredDiffResult> {
    let result: StructuredDiffResult = { files: [], submodules: [], errors: [] };
    for (let change of await this.#changes(commitId)) {
      if ("submodule" in change) {
        result.submodules.push(change.submodule);
        continue;
      }
      let file = change.file;
      if (file.note !== undefined) {
        result.errors.push({ file: file.path, error: file.note });
        continue;
      }
      let status: DiffFile["status"] = file.oldText === undefined ? "added"
          : file.newText === undefined ? "removed" : "modified";
      let entry: DiffFile = { path: file.path, status,
                              hunks: structuredHunks(file.oldText ?? "", file.newText ?? "") };
      if (file.oldKind !== undefined) entry.oldKind = file.oldKind;
      if (file.newKind !== undefined) entry.newKind = file.newKind;
      result.files.push(entry);
    }
    return result;
  }

  // What differs between the worktree and `commitId` (default HEAD), in path order: each changed
  // file with its text on both sides (undefined where absent) or a note explaining why it cannot
  // be diffed as text, and each changed gitlink with its commits. A path whose type changed to
  // or from a gitlink contributes both, the removal first, as git orders them.
  async #changes(commitId?: string)
      : Promise<({ file: ChangedFile } | { submodule: DiffSubmodule })[]> {
    let base = this.#pinBase();
    let target = commitId !== undefined
        ? this.host.gitCache.resolveCommitId(commitId) : this.#head();
    let overlay = this.turn.getOverlayFiles(this.worktreeId);
    let removed = this.turn.getRemovedPaths(this.worktreeId);

    // Candidate paths: the oid-level tree diff between the target and the pin base, plus the
    // overlay's touches -- bounded by activity on both sides, never the tree's size.
    let paths = await this.host.gitCache.changedFilePathsBetween(target, base);
    for (let path of overlay.keys()) paths.add(path);
    for (let path of removed) paths.add(path);

    // A side that cannot be rendered as text -- a symlink entry, or unreadable (binary)
    // content -- contributes a note carrying its descriptive error instead
    // of a diff. Only those expected shapes degrade to notes: the entry's kind is resolved
    // first and the text read catches exactly UnreadableContentError, so an operational
    // failure (a pull outage, a corrupt object) still fails the diff rather than silently
    // rendering an incomplete one. A gitlink side carries its commit, never read.
    // Past DIFF_BUDGET (`readText` false), a file or symlink side is resolved only to its entry:
    // its blob's oid and mode, carrying the budget's note.
    let readSide = async (commit: string, path: string, readText: boolean): Promise<DiffSide> => {
      let entry = await this.host.gitCache.pathEntryAtCommit(commit, path);
      if (entry === undefined || entry.kind === "dir") return {};
      if (entry.kind === "submodule") return { gitlink: entry.oid };
      if (!readText) {
        return { unreadOid: entry.oid, kind: entry.kind === "symlink" ? undefined : entry.kind,
                 note: diffBudgetNote() };
      }
      try {
        let text = await this.host.gitCache.readTextBlob(entry.oid, entry.referencedBy, path);
        // A symlink's blob is its target, so the note names it (the shape readFile throws).
        return entry.kind === "symlink" ? { note: `${path} is a symlink to ${text}` }
            : { text, kind: entry.kind };
      } catch (err) {
        if (err instanceof UnreadableContentError) return { note: err.message };
        throw err;
      }
    };

    // Bounded by DIFF_BUDGET: past it, no blob is read (or pulled), so the diff's memory and its
    // pulls stop growing with the number of paths.
    let filesRead = 0;
    let charsRead = 0;
    let changes: ({ file: ChangedFile } | { submodule: DiffSubmodule })[] = [];
    for (let path of [...paths].toSorted()) {
      let readText = filesRead < DIFF_BUDGET.maxFiles && charsRead < DIFF_BUDGET.maxTextChars;
      if (readText) filesRead++;
      let oldSide = await readSide(target, path, readText);
      let newSide: DiffSide;
      const value = overlay.get(path);
      if (isGitlinkRef(value)) {
        newSide = { gitlink: value.commitId };
      } else if (value !== undefined) {
        // An overlay file keeps its base entry's mode (the one a commit would write, see
        // WorkspaceGitCache.writeChangedFilesAsCommit); a new one is a regular file.
        let baseEntry = await this.host.gitCache.pathEntryAtCommit(base, path);
        let kind: DiffFileKind = baseEntry?.kind === "executable" ? "executable" : "file";
        newSide = readText
            ? typeof value === "string" ? { text: value, kind } : { note: "binary content changed" }
            : { unreadOid: typeof value === "string" ? blobOid(value) : value.oid, kind,
                note: diffBudgetNote() };
      } else if (removed.has(path)) {
        newSide = {};  // removed: no current text
      } else {
        newSide = await readSide(base, path, readText);
      }
      // A symlink's target is held in its note, and a tree can name a large blob as one.
      charsRead += (oldSide.text ?? oldSide.note ?? "").length
          + (newSide.text ?? newSide.note ?? "").length;

      let submodule: DiffSubmodule | undefined;
      if (oldSide.gitlink !== newSide.gitlink) {
        submodule = { path };
        if (oldSide.gitlink !== undefined) submodule.oldCommitId = oldSide.gitlink;
        if (newSide.gitlink !== undefined) submodule.newCommitId = newSide.gitlink;
      }
      // A gitlink side holds no file, so the other side's file (if any) was added or removed.
      let oldFile = oldSide.gitlink === undefined ? oldSide : {};
      let newFile = newSide.gitlink === undefined ? newSide : {};
      let file: ChangedFile | undefined;
      let sameUnreadBlob = oldFile.unreadOid !== undefined
          && oldFile.unreadOid === newFile.unreadOid && oldFile.kind === newFile.kind;
      if ((oldFile.note !== undefined || newFile.note !== undefined) && !sameUnreadBlob) {
        file = { path, note: oldFile.note ?? newFile.note };
      } else if (oldFile.text !== newFile.text || oldFile.kind !== newFile.kind) {
        file = { path, oldText: oldFile.text, newText: newFile.text,
                 oldKind: oldFile.kind, newKind: newFile.kind };
      }
      let fileChange = file === undefined ? [] : [{ file }];
      let submoduleChange = submodule === undefined ? [] : [{ submodule }];
      changes.push(...(oldSide.gitlink !== undefined
          ? [...submoduleChange, ...fileChange] : [...fileChange, ...submoduleChange]));
    }
    return changes;
  }

  /**
   * Unvalidated: validation would wrap the returned stub in a Proxy, which the runtime exports as
   * a new capability of its own, one that isn't persistent (so the gatekeeper couldn't store it)
   * and whose methods it can't find. It takes no arguments, and WorktreeReplicatorImpl validates
   * its own.
   */
  @skipRpcValidation()
  async getReplicator(): Promise<WorktreeReplicator> {
    if (!this.host.getWorktreeReplicator) throw new Error("This worktree can't be replicated.");
    return this.host.getWorktreeReplicator(this.worktreeId);
  }
}

/**
 * The worktree's current content as changes to its base commit (WorktreeTurnAccess.getBaseCommit):
 * the overlay's files, and null for each removed path. A tree of its current files is the base's
 * tree with these applied (WorkspaceGitCache.writeChangedTree).
 */
export function worktreeChanges(turn: WorktreeTurnAccess, worktreeId: WorkpieceId)
    : Map<string, FileContent | null> {
  let changes = new Map<string, FileContent | null>(turn.getOverlayFiles(worktreeId));
  for (let path of turn.getRemovedPaths(worktreeId)) changes.set(path, null);
  return changes;
}

/** Validates a readBytes range against a file of `size` bytes; no range means the whole file. */
function checkByteRange(range: {offset: number; length: number} | undefined, size: number)
    : {offset: number; length: number} {
  const offset = range?.offset ?? 0, length = range?.length ?? size;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 ||
      offset > size || length > size - offset) throw new Error("Invalid byte range.");
  return {offset, length};
}

/**
 * One side of a path being diffed: its text and kind (absent where it doesn't exist), a
 * gitlink's commit, or a note.
 */
type DiffSide = {
  text?: string, kind?: DiffFileKind, gitlink?: string, note?: string,
  /** A file or symlink side left unread past DIFF_BUDGET: its blob's oid, for comparison. */
  unreadOid?: string,
};

/** One path found to differ by WorktreeSessionImpl's diff operations. */
type ChangedFile = {
  path: string,
  oldText?: string,
  newText?: string,
  oldKind?: DiffFileKind,
  newKind?: DiffFileKind,
  note?: string,
};

/** The git tree modes of the diffable kinds, as a diff's mode lines spell them. */
const GIT_FILE_MODES: Record<DiffFileKind, string> = { file: "100644", executable: "100755" };

/**
 * The git-style mode lines diff() renders for a file: for a mode change, or for an added or
 * removed executable. None otherwise.
 */
function gitModeLines({ oldKind, newKind }: ChangedFile): string[] {
  if (oldKind !== undefined && newKind !== undefined) {
    return oldKind === newKind ? []
        : [`old mode ${GIT_FILE_MODES[oldKind]}`, `new mode ${GIT_FILE_MODES[newKind]}`];
  }
  if (newKind === "executable") return [`new file mode ${GIT_FILE_MODES[newKind]}`];
  if (oldKind === "executable") return [`deleted file mode ${GIT_FILE_MODES[oldKind]}`];
  return [];
}

/**
 * One file's before/after as structured hunks: the same jsdiff hunks (and options)
 * formatUnifiedDiff renders, numbered line by line, with headers spelled exactly as the rendered
 * diff spells them -- including git's convention that a zero-count side names the line it
 * attaches after, where jsdiff's structured starts point one past it.
 */
function structuredHunks(oldText: string, newText: string): DiffHunk[] {
  let patch = structuredPatch("", "", oldText, newText, undefined, undefined, { context: 3 });
  return patch.hunks.map(hunk => {
    let oldStart = hunk.oldLines === 0 ? hunk.oldStart - 1 : hunk.oldStart;
    let newStart = hunk.newLines === 0 ? hunk.newStart - 1 : hunk.newStart;
    let oldLine = oldStart;
    let newLine = newStart;
    let lines = hunk.lines.map((raw): DiffLine => {
      let text = raw.slice(1);
      switch (raw[0]) {
        case "+": return { kind: "added", text, newLineNumber: newLine++ };
        case "-": return { kind: "removed", text, oldLineNumber: oldLine++ };
        // The `\ No newline at end of file` marker: kept whole, and numbered on neither side.
        case "\\": return { kind: "context", text: raw };
        default:
          return { kind: "context", text, oldLineNumber: oldLine++, newLineNumber: newLine++ };
      }
    });
    return { header: `@@ -${oldStart},${hunk.oldLines} +${newStart},${hunk.newLines} @@`, lines };
  });
}
