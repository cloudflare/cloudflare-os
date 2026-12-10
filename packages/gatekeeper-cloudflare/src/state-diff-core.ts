/**
 * Runtime state-diff model, placeholder (provisional) ID resolution,
 * read-after-write simulation folding, approval-card diff formatting, and
 * pre-apply optimistic lock checks (SHA-256 snapshot hashing).
 *
 * Kept 100% deterministic with zero Node-only or `cloudflare:workers` runtime
 * imports so deployed Gatekeeper Durable Objects and offline verification
 * suites execute identical diff and drift math.
 */

import { MAX_INLINE_TEXT, type ActionDescriptionBuilder } from "@gadgets/gatekeeper-kit/action-description";
import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import { createSimulationView, replaySimulation } from "@gadgets/gatekeeper-kit/simulation";
import type {
  CompiledFullReplaceFieldRule,
  CompiledFullReplaceProjection,
} from "./metadata/overlay-policy.js";

// ============================================================================
// 1. Provisional Handles & Durable Resolution Store
// ============================================================================

/** Default prefix for provisional version handles minted at staging time. */
export const PROVISIONAL_VERSION_PREFIX = "prov:ver:" as const;

/**
 * Checks whether an identifier is a provisional handle minted by a staged
 * `continue-with-simulation` action rather than a real provider resource ID.
 */
export function isProvisionalVersionId(
  value: string,
  prefix: string = PROVISIONAL_VERSION_PREFIX,
): boolean {
  return value.startsWith(prefix);
}

/**
 * Mints a unique provisional identifier (`prov:ver:<uuid>`) for a staged action
 * so downstream chained actions can reference it inside the same turn.
 */
export function createProvisionalVersionId(
  prefix: string = PROVISIONAL_VERSION_PREFIX,
): string {
  return `${prefix}${crypto.randomUUID()}`;
}

/**
 * Formats a version or revision reference for human-readable state diffs:
 * preserves `prov:ver:<uuid>` handles verbatim so reviewers see staged lineage,
 * while shortening real UUIDs to 8 hex characters.
 */
export function formatVersionRefForDiff(
  versionId: string,
  prefix: string = PROVISIONAL_VERSION_PREFIX,
): string {
  return isProvisionalVersionId(versionId, prefix) ? versionId : versionId.slice(0, 8);
}

/** Lifecycle status of a staged provisional handle. */
export type ProvisionalResolutionStatus = "pending" | "resolved" | "failed" | "rejected";

/** Base record persisted for a staged provisional handle in Durable Object KV. */
export interface ProvisionalResolutionBaseRecord {
  readonly status: ProvisionalResolutionStatus;
  readonly realVersionId?: string;
  readonly reason?: string;
}

/** Minimal synchronous KV surface backing `ProvisionalResolutionStore`. */
export interface ProvisionalResolutionKv {
  get<T = unknown>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
  delete?(key: string): void;
  list<T = unknown>(options: { prefix: string }): Iterable<[string, T]>;
}

/**
 * Durable KV-backed store mapping staged provisional handles (`prov:ver:<uuid>`)
 * to their lifecycle status and resolved upstream IDs across action approvals.
 */
export class ProvisionalResolutionStore<
  TRecord extends ProvisionalResolutionBaseRecord = ProvisionalResolutionBaseRecord,
> {
  readonly #kv: ProvisionalResolutionKv;
  readonly #storagePrefix: string;

  constructor(kv: ProvisionalResolutionKv, storagePrefix = "ProvisionalVersion:") {
    this.#kv = kv;
    this.#storagePrefix = storagePrefix;
  }
  /**
   * Persists or updates the lifecycle record for `provisionalId`.
   * Never downgrades an already-terminal record (`resolved`/`failed`/`rejected`) back to `pending`.
   */
  record(provisionalId: string, record: TRecord): void {
    const key = `${this.#storagePrefix}${provisionalId}`;
    if (record.status === "pending") {
      const existing = this.#kv.get<TRecord>(key);
      if (existing && existing.status !== "pending") {
        return;
      }
    }
    this.#kv.put(key, record);
  }

  /** Removes a provisional record only if it is still `pending` (e.g. rolling back a failed submit). */
  deletePending(provisionalId: string): void {
    const key = `${this.#storagePrefix}${provisionalId}`;
    const existing = this.#kv.get<TRecord>(key);
    if (existing && existing.status === "pending") {
      this.#kv.delete?.(key);
    }
  }

  /** Reads the current lifecycle record for `provisionalId`, if any. */
  get(provisionalId: string): TRecord | undefined {
    return this.#kv.get<TRecord>(`${this.#storagePrefix}${provisionalId}`);
  }
  listResolved(): ReadonlyMap<string, string> {
    const resolved = new Map<string, string>();
    for (const [key, value] of this.#kv.list<TRecord>({ prefix: this.#storagePrefix })) {
      if (value && value.status === "resolved" && typeof value.realVersionId === "string") {
        resolved.set(key.slice(this.#storagePrefix.length), value.realVersionId);
      }
    }
    return resolved;
  }
}

/** Options for resolving a potentially-provisional handle at `apply()` time. */
export interface ResolveProvisionalHandleOptions<
  TRecord extends ProvisionalResolutionBaseRecord = ProvisionalResolutionBaseRecord,
> {
  readonly id: string;
  readonly resourceLabel: string;
  readonly stageActionLabel?: string;
  readonly prefix?: string;
  readonly getRecord: (provisionalId: string) => TRecord | undefined;
}

/**
 * Resolves an identifier that may be a provisional handle (`prov:ver:<uuid>`)
 * to its real upstream ID at `apply()` time, throwing a deterministic
 * `ActionApplyError` if the staged handle was missing, rejected, failed, or unresolved.
 */
export function resolveProvisionalVersionId<
  TRecord extends ProvisionalResolutionBaseRecord = ProvisionalResolutionBaseRecord,
>(options: ResolveProvisionalHandleOptions<TRecord>): string {
  const prefix = options.prefix ?? PROVISIONAL_VERSION_PREFIX;
  if (!isProvisionalVersionId(options.id, prefix)) {
    return options.id;
  }
  const stageAction = options.stageActionLabel ?? "uploadVersion";
  const record = options.getRecord(options.id);
  if (!record) {
    throw new ActionApplyError(
      `Provisional version "${options.id}" was not found in staged uploads for ${options.resourceLabel}. Re-stage the version and propose a new deployment.`,
    );
  }
  if (record.status === "rejected") {
    throw new ActionApplyError(
      `Provisional version "${options.id}" cannot be deployed because its staged ${stageAction} was rejected${record.reason ? ` (${record.reason})` : ""}.`,
    );
  }
  if (record.status === "failed") {
    throw new ActionApplyError(
      `Provisional version "${options.id}" cannot be deployed because its staged ${stageAction} failed${record.reason ? ` (${record.reason})` : ""}.`,
    );
  }
  if (record.status !== "resolved" || !record.realVersionId) {
    throw new ActionApplyError(
      `Provisional version "${options.id}" has not produced a real version ID yet. Apply the staged ${stageAction} first or re-propose against an existing version ID.`,
    );
  }
  return record.realVersionId;
}

// ============================================================================
// 2. Structured Before -> After State Diff Model
// ============================================================================

/** Structural mutation operation on an individual state entry. */
export type StateDiffOp = "add" | "remove" | "modify";

/** Single fine-grained entry in a before -> after state diff. */
export interface StateDiffEntry<TKind extends string = string> {
  readonly op: StateDiffOp;
  readonly kind: TKind;
  readonly key: string;
  readonly label: string;
  readonly destructive: boolean;
  readonly before?: unknown;
  readonly after?: unknown;
}

/** Complete computed before -> after state diff over a live resource snapshot. */
export interface TraceStateDiff<TKind extends string = string> {
  readonly summary: readonly string[];
  readonly changes: readonly StateDiffEntry<TKind>[];
  readonly addedKeys: readonly string[];
  readonly removedKeys: readonly string[];
  readonly modifiedKeys: readonly string[];
  readonly hasDestructiveChange: boolean;
  readonly omitsInheritedBindings: boolean;
}
/** Compact serializable diff snapshot stored in `ActionJournal` payloads and approval cards. */
export interface StagedActionStateDiff {
  readonly summary: readonly string[];
  readonly removedKeys: readonly string[];
  readonly modifiedKeys: readonly string[];
  readonly addedKeys: readonly string[];
  readonly hasDestructiveChange: boolean;
  readonly omitsInheritedBindings: boolean;
  readonly beforeSnapshotDigest?: string;
  /**
   * Additional pre-flight SHA-256 digests of equivalent baseline snapshots
   * (for example when prior orthogonal pending actions in the journal have not
   * been applied yet or were rejected without altering this action's diff).
   */
  readonly equivalentBeforeDigests?: readonly string[];
  /**
   * True when staged before Worker creation (`isPendingCreation`). Apply-time
   * drift verification normalizes away the newly minted `workerId` / `resourceId`
   * while checking every other live field against the expected post-creation baseline.
   */
  readonly pendingCreationBaseline?: boolean;
}

/** Aggregates an ordered list of `StateDiffEntry` items into a `TraceStateDiff`. */
export function summarizeStateDiffEntries<TKind extends string = string>(
  changes: readonly StateDiffEntry<TKind>[],
  options?: { readonly omitsInheritedBindings?: boolean },
): TraceStateDiff<TKind> {
  const addedKeys = changes.filter((c) => c.op === "add").map((c) => c.key);
  const removedKeys = changes.filter((c) => c.op === "remove").map((c) => c.key);
  const modifiedKeys = changes.filter((c) => c.op === "modify").map((c) => c.key);
  const hasDestructiveChange = changes.some((c) => c.destructive);
  return {
    summary: changes.map((c) => c.label),
    changes,
    addedKeys,
    removedKeys,
    modifiedKeys,
    hasDestructiveChange,
    omitsInheritedBindings: options?.omitsInheritedBindings ?? false,
  };
}

/** Projects a `TraceStateDiff` + optional pre-flight SHA-256 digest into a `StagedActionStateDiff`. */
export function toStagedActionStateDiff(
  diff: TraceStateDiff<string>,
  beforeSnapshotDigest?: string,
  equivalentBeforeDigests?: readonly string[],
  pendingCreationBaseline?: boolean,
): StagedActionStateDiff {
  const dedupedEquivalents = equivalentBeforeDigests
    ? [...new Set(equivalentBeforeDigests)].filter((d) => d.length > 0 && d !== beforeSnapshotDigest)
    : [];
  return {
    summary: [...diff.summary],
    removedKeys: [...diff.removedKeys],
    modifiedKeys: [...diff.modifiedKeys],
    addedKeys: [...diff.addedKeys],
    hasDestructiveChange: diff.hasDestructiveChange,
    omitsInheritedBindings: diff.omitsInheritedBindings,
    ...(beforeSnapshotDigest ? { beforeSnapshotDigest } : {}),
    ...(dedupedEquivalents.length > 0 ? { equivalentBeforeDigests: dedupedEquivalents } : {}),
    ...(pendingCreationBaseline ? { pendingCreationBaseline: true } : {}),
  };
}

// ============================================================================
// 3. Read-After-Write Snapshot Folding Bridge (@gadgets/gatekeeper-kit/simulation)
// ============================================================================

/**
 * Folds an ordered sequence of pending `ActionJournal` entries over a fetched
 * live snapshot using `@gadgets/gatekeeper-kit/simulation` (`createSimulationView`
 * + `replaySimulation`), so every read RPC reflects staged mutations immediately.
 */
export function foldPendingSimulationPatches<TState, TEntry, TPatch>(
  baseSnapshot: TState,
  pendingEntries: readonly TEntry[],
  toPatch: (entry: TEntry) => TPatch | null,
  applyPatch: (snapshot: TState, patch: TPatch) => TState,
): TState {
  if (pendingEntries.length === 0) return baseSnapshot;
  const patches: TPatch[] = [];
  for (const entry of pendingEntries) {
    const patch = toPatch(entry);
    if (patch !== null) patches.push(patch);
  }
  if (patches.length === 0) return baseSnapshot;
  const view = createSimulationView(
    patches.map((patch, idx) => ({ id: idx + 1, action: patch })),
    () => [],
  );
  const result = replaySimulation(baseSnapshot, view.all(), (current, record) => ({
    kind: "applied",
    value: applyPatch(current, record.action),
  }));
  return result.kind === "complete" ? result.value : result.partial;
}

// ============================================================================
// 4. Headless CLI & Workshop UI Approval-Diff Formatter
// ============================================================================

/** Options controlling `appendStateDiffApprovalFields`. */
export interface ApprovalDiffFieldOptions {
  /** Whether this action requires manual human approval (`!autoApprovable`). */
  readonly requiresManualApproval?: boolean;
  /** Concise reason why policy escalated or gated this action (from `DynamicRiskEvaluator` or overlay). */
  readonly escalationReason?: string;
  /** Optional formatted `prov:ver:<uuid> -> resolved` lineage entries referenced by this action. */
  readonly chainedProvisionalRefs?: readonly string[];
  /** Custom risk banner when there are no destructive removals (e.g. `"Live traffic shift"`). */
  readonly safeOrManualPosture?: string;
}

/** `text.slice(0, end)`, minus a trailing high surrogate the cut would orphan. */
function sliceWholeCodePoints(text: string, end: number): string {
  const cut = text.slice(0, Math.max(0, end));
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function clampInlineBanner(text: string, maxLen?: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (maxLen === undefined || normalized.length <= maxLen) return normalized;
  return `${sliceWholeCodePoints(normalized, maxLen - 3)}...`;
}

/**
 * Computes a concise, scannable one-line risk banner for both headless CLI
 * (`pnpm cf-os api ... list-actions`) and Workshop `PendingApprovalCard` review.
 */
export function formatApprovalRiskPosture(
  stateDiff: StagedActionStateDiff | undefined,
  options?: ApprovalDiffFieldOptions,
): string {
  const removedCount = stateDiff?.removedKeys.length ?? 0;
  if (stateDiff?.omitsInheritedBindings && removedCount > 0) {
    return clampInlineBanner(
      `DESTRUCTIVE - drops ${removedCount} inherited entr${removedCount === 1 ? "y" : "ies"} (keepBindings: false); manual approval required`,
    );
  }
  if (stateDiff?.hasDestructiveChange) {
    if (removedCount > 0) {
      return clampInlineBanner(
        `DESTRUCTIVE - removes ${removedCount} live entr${removedCount === 1 ? "y" : "ies"}; manual approval required`,
      );
    }
    if (options?.safeOrManualPosture?.startsWith("DESTRUCTIVE")) {
      return clampInlineBanner(options.safeOrManualPosture);
    }
    return "DESTRUCTIVE - modifies or disables live state; manual approval required";
  }
  if (options?.escalationReason) {
    return clampInlineBanner(`ESCALATED - ${options.escalationReason}`);
  }
  if (options?.safeOrManualPosture) {
    return clampInlineBanner(options.safeOrManualPosture);
  }
  if (options?.requiresManualApproval) {
    return "MANUAL REVIEW - mutates live resource state";
  }
  return "AUTO-APPROVABLE - additive/staged change preserving existing bindings & runtime";
}

/**
 * Appends structured, machine- and human-scannable risk, provisional-chain,
 * `State diff`, destructive-removal, and SHA-256 drift-fence fields onto an
 * `ActionDescriptionBuilder`.
 *
 * Uses only `inline` and `list` fields (never `verbatim`/`text`) so source-code
 * preview counts and `PendingApprovalCard` scroll budgets stay unaffected.
 */
export function appendStateDiffApprovalFields(
  builder: ActionDescriptionBuilder,
  stateDiff: StagedActionStateDiff | undefined,
  options?: ApprovalDiffFieldOptions,
): ActionDescriptionBuilder {
  builder.inline("Risk posture", formatApprovalRiskPosture(stateDiff, options));

  if (options?.chainedProvisionalRefs && options.chainedProvisionalRefs.length > 0) {
    if (
      options.chainedProvisionalRefs.length === 1 &&
      options.chainedProvisionalRefs[0]!.replace(/\s+/g, " ").trim().length <= MAX_INLINE_TEXT
    ) {
      builder.inline("Chained staged refs", options.chainedProvisionalRefs[0]!.replace(/\s+/g, " ").trim());
    } else {
      builder.list("Chained staged refs", options.chainedProvisionalRefs);
    }
  }

  if (stateDiff && stateDiff.summary.length > 0) {
    builder.list("State diff", stateDiff.summary);
  }

  if (stateDiff && stateDiff.removedKeys.length > 0) {
    const tag = stateDiff.omitsInheritedBindings ? " [implicit drop: keepBindings=false]" : "";
    builder.list(
      "Destructive removals",
      stateDiff.removedKeys.map((key) => `${key}${tag}`),
    );
  }

  if (stateDiff?.beforeSnapshotDigest) {
    builder.inline(
      "Snapshot drift fence",
      `${stateDiff.beforeSnapshotDigest.slice(0, 23)} (abort-on-drift)`,
    );
  }

  return builder;
}

// ============================================================================
// 5. Pure SHA-256 & Pre-Apply Optimistic Lock Check
// ============================================================================

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Synchronous, zero-dependency SHA-256 hex digest over a UTF-8 string.
 */
export function sha256HexSync(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, "0"))
    .join("");
}

/** Computes a deterministic `"sha256:<64-hex>"` digest over a canonicalized snapshot. */
export function computeCanonicalSnapshotDigest<TSnapshot>(
  snapshot: TSnapshot,
  canonicalize: (snapshot: TSnapshot) => string,
): string {
  return `sha256:${sha256HexSync(canonicalize(snapshot))}`;
}

/** Options for `assertSnapshotDigestNotStale`. */
export interface AssertSnapshotDigestNotStaleOptions<TSnapshot> {
  /** Human-readable resource identifier used in drift error messages (e.g. `Worker "my-api"`). */
  readonly resourceLabel: string;
  /** Expected `"sha256:<64-hex>"` digest recorded when the approval card was staged. */
  readonly expectedDigest: string;
  /** Optional additional expected `"sha256:<64-hex>"` digests for equivalent unapplied/orthogonal baselines. */
  readonly equivalentExpectedDigests?: readonly string[];
  /** Freshly-fetched live snapshot right before applying the mutation. */
  readonly liveSnapshot: TSnapshot;
  /** Computes a `"sha256:<64-hex>"` digest for any snapshot or candidate. */
  readonly computeDigest: (snapshot: TSnapshot) => string;
  /**
   * Optional equivalent pre-apply snapshot candidates (for example normalizing
   * Optional equivalent pre-apply snapshot candidates (for example normalizing placeholder (provisional) IDs resolved earlier in the same chained approval batch, or 0-version initial defaults).
   * reconciling provider-populated defaults after a 0-version initial upload).
   */
  readonly buildEquivalentCandidates?: (liveSnapshot: TSnapshot) => Iterable<TSnapshot>;
}

/**
 * Client-side pre-apply optimistic lock check: compares a freshly fetched live
 * snapshot against the digest recorded at staging time, throwing a terminal
 * `ActionApplyError` if live state changed after approval. Narrows the window
 * before writing for provider APIs that lack server-enforced `If-Match` CAS.
 */
export function assertSnapshotDigestNotStale<TSnapshot>(
  options: AssertSnapshotDigestNotStaleOptions<TSnapshot>,
): void {
  const accepted = new Set<string>([
    options.expectedDigest,
    ...(options.equivalentExpectedDigests ?? []),
  ]);
  const currentDigest = options.computeDigest(options.liveSnapshot);
  if (accepted.has(currentDigest)) {
    return;
  }
  if (options.buildEquivalentCandidates) {
    for (const candidate of options.buildEquivalentCandidates(options.liveSnapshot)) {
      if (accepted.has(options.computeDigest(candidate))) {
        return;
      }
    }
  }
  throw new ActionApplyError(
    `Live state for ${options.resourceLabel} drifted since the approval card was generated (expected ${options.expectedDigest.slice(0, 19)}, found ${currentDigest.slice(0, 19)}). Re-inspect the resource and re-propose this action against fresh state.`,
  );
}

// ============================================================================
// 6. Full-Replace Resource Settings Projection & Generic Terraform-Plan Diff
// ============================================================================

/** Alias for the compiled full-replace field normalization rule in `overlay-policy.ts`. */
export type FullReplaceFieldRule = CompiledFullReplaceFieldRule;

/** Alias for the compiled full-replace projection spec in `overlay-policy.ts`. */
export type FullReplaceProjectionSpec = CompiledFullReplaceProjection;

/** Normalized live settings partitioned from a raw `GET` resource payload. */
export interface ExtractedLiveFullReplaceSettings {
  /** Normalized `autoCarryFields` values eligible for automatic inheritance. */
  readonly liveSettings: Record<string, unknown>;
  /**
   * Non-empty live fields outside `autoCarryFields union managedFields union ignoredReadFields`
   * (either `unreadableWriteFields` or newly added upstream fields not yet in OpenAPI).
   */
  readonly unmodeledLiveFields: Record<string, unknown>;
}

/** Options for `projectAndDiffFullReplaceSettings`. */
export interface ProjectFullReplaceSettingsOptions<TKind extends string = string> {
  /** Normalized live `autoCarryFields` map from `extractLiveFullReplaceSettings` or a snapshot. */
  readonly liveSettings: Readonly<Record<string, unknown>> | null | undefined;
  /** Optional non-copyable / unmodeled live fields observed on `GET`. */
  readonly unmodeledLiveFields?: Readonly<Record<string, unknown>> | null | undefined;
  /**
   * Caller overrides: `undefined` preserves the live setting, `null` explicitly
   * clears it on the full-replace payload, and any other value sets/replaces it.
   */
  readonly callerOverrides?: Readonly<Record<string, unknown>> | null | undefined;
  /** Compiled or declarative full-replace field projection spec. */
  readonly spec: FullReplaceProjectionSpec;
  /** Domain diff entry `kind` tag attached to emitted `StateDiffEntry` items. */
  readonly kind: TKind;
}

/** Effective outgoing settings and computed `terraform plan`-style diff entries. */
export interface ProjectedFullReplaceSettings<TKind extends string = string> {
  /** Effective writable settings ready to merge into the outgoing full-replace payload. */
  readonly outgoingSettings: Record<string, unknown>;
  /** Fine-grained `+` / `-` / `->` diff entries across all changed or dropped settings. */
  readonly changes: StateDiffEntry<TKind>[];
}

function isPlainJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEffectivelyEmptyJsonValue(value: unknown): boolean {
  if (value === undefined || value === null || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainJsonRecord(value)) {
    return Object.values(value).every((v) => v === undefined);
  }
  return false;
}

/**
 * Recursively canonicalizes a JSON-compatible value by sorting object keys
 * lexicographically and omitting `undefined` object properties.
 */
export function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record).toSorted()) {
    const entry = record[key];
    if (entry !== undefined) {
      // Assigning to `__proto__` sets the prototype instead of a key, which
      // would drop the entry and make two different values compare equal.
      Object.defineProperty(out, key, {
        value: canonicalizeJsonValue(entry),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

/** Deep structural equality check over JSON-compatible values (key-order independent). */
export function areJsonValuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (left === undefined || right === undefined) return left === right;
  return (
    JSON.stringify(canonicalizeJsonValue(left)) === JSON.stringify(canonicalizeJsonValue(right))
  );
}

/**
 * Formats a JSON-compatible setting value into a single-line human-scannable
 * representation for `terraform plan`-style approval diff lines.
 */
export function formatJsonDiffValue(value: unknown, maxLen: number = 96): string {
  if (value === undefined) return "<unset>";
  if (typeof value === "string") {
    return value.length === 0 ? '""' : clampInlineBanner(value, maxLen);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return String(value);
  }
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return clampInlineBanner(`[${value.join(",")}]`, maxLen);
  }
  const serialized = JSON.stringify(canonicalizeJsonValue(value)) ?? String(value);
  return serialized.length <= maxLen
    ? serialized
    : `${sliceWholeCodePoints(serialized, maxLen - 3)}...`;
}

/**
 * Normalizes a single field value according to its OpenAPI-derived `FullReplaceFieldRule`,
 * returning `undefined` when the value represents an inactive/empty default.
 */
export function normalizeFullReplaceFieldValue(
  value: unknown,
  rule?: FullReplaceFieldRule,
): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") {
    if (rule?.omitEmptyString && value.trim().length === 0) return undefined;
    return value;
  }
  if (Array.isArray(value)) {
    if (rule?.isSetArray && value.every((item) => typeof item === "string")) {
      return [...new Set(value as string[])].toSorted();
    }
    return canonicalizeJsonValue(value);
  }
  if (isPlainJsonRecord(value)) {
    const allowed = rule?.allowedSubkeys ? new Set(rule.allowedSubkeys) : null;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).toSorted()) {
      if (allowed && !allowed.has(key)) continue;
      const sub = value[key];
      if (sub !== undefined) {
        out[key] = canonicalizeJsonValue(sub);
      }
    }
    if (rule?.omitEmptyObject && Object.keys(out).length === 0) return undefined;
    if (rule?.requiredSubkeys?.some((reqKey) => out[reqKey] === undefined)) {
      return undefined;
    }
    return out;
  }
  return canonicalizeJsonValue(value);
}

/**
 * Partitions a raw `GET` resource object into auto-carriable `liveSettings` and
 * any non-empty `unmodeledLiveFields` (either `unreadableWriteFields` or newly
 * introduced upstream fields not yet classified in `spec`).
 */
export function extractLiveFullReplaceSettings(
  rawRecord: Readonly<Record<string, unknown>> | null | undefined,
  spec: FullReplaceProjectionSpec,
): ExtractedLiveFullReplaceSettings {
  if (!isPlainJsonRecord(rawRecord)) {
    return { liveSettings: {}, unmodeledLiveFields: {} };
  }
  const autoCarrySet = new Set(spec.autoCarryFields);
  const managedSet = new Set(spec.managedFields);
  const ignoredSet = new Set(spec.ignoredReadFields);
  const liveSettings: Record<string, unknown> = {};
  const unmodeledLiveFields: Record<string, unknown> = {};

  for (const key of Object.keys(rawRecord).toSorted()) {
    if (managedSet.has(key) || ignoredSet.has(key)) continue;
    const rawVal = rawRecord[key];
    if (autoCarrySet.has(key)) {
      const rule = spec.fieldRules?.[key];
      const norm = normalizeFullReplaceFieldValue(rawVal, rule);
      if (norm === undefined) continue;
      if (rule?.isSetArray && Array.isArray(norm) && norm.length === 0) continue;
      liveSettings[key] = norm;
    } else if (!isEffectivelyEmptyJsonValue(rawVal)) {
      unmodeledLiveFields[key] = canonicalizeJsonValue(rawVal);
    }
  }

  return { liveSettings, unmodeledLiveFields };
}

function hasDroppedObjectSubkeys(beforeVal: unknown, afterVal: unknown): boolean {
  if (!isPlainJsonRecord(beforeVal) || !isPlainJsonRecord(afterVal)) return false;
  return Object.keys(beforeVal).some(
    (key) =>
      beforeVal[key] !== undefined &&
      (afterVal[key] === undefined || hasDroppedObjectSubkeys(beforeVal[key], afterVal[key])),
  );
}

/**
 * Projects auto-carried settings + caller overrides into an outgoing full-replace
 * settings payload and computes a generic `terraform plan`-style structural diff,
 * flagging any dropped or non-round-trippable live fields as destructive removals.
 */
export function projectAndDiffFullReplaceSettings<TKind extends string = string>(
  options: ProjectFullReplaceSettingsOptions<TKind>,
): ProjectedFullReplaceSettings<TKind> {
  const { spec, kind } = options;
  const beforeMap: Record<string, unknown> = {};
  if (isPlainJsonRecord(options.liveSettings)) {
    for (const key of Object.keys(options.liveSettings).toSorted()) {
      const rule = spec.fieldRules?.[key];
      const norm = normalizeFullReplaceFieldValue(options.liveSettings[key], rule);
      if (norm === undefined) continue;
      if (rule?.isSetArray && Array.isArray(norm) && norm.length === 0) continue;
      beforeMap[key] = norm;
    }
  }

  const outgoingSettings: Record<string, unknown> = { ...beforeMap };
  if (isPlainJsonRecord(options.callerOverrides)) {
    for (const key of Object.keys(options.callerOverrides).toSorted()) {
      const overrideVal = options.callerOverrides[key];
      if (overrideVal === undefined) continue;
      if (overrideVal === null) {
        delete outgoingSettings[key];
        continue;
      }
      const rule = spec.fieldRules?.[key];
      const norm = normalizeFullReplaceFieldValue(overrideVal, rule);
      if (norm === undefined) {
        delete outgoingSettings[key];
      } else {
        outgoingSettings[key] = norm;
      }
    }
  }

  const changes: StateDiffEntry<TKind>[] = [];
  const allKeys = [...new Set([...Object.keys(beforeMap), ...Object.keys(outgoingSettings)])].toSorted();

  for (const key of allKeys) {
    const rule = spec.fieldRules?.[key];
    if (rule?.isSetArray) {
      const prevArr = Array.isArray(beforeMap[key]) ? (beforeMap[key] as string[]) : [];
      const nextArr = Array.isArray(outgoingSettings[key])
        ? (outgoingSettings[key] as string[])
        : [];
      if (!areJsonValuesEqual(prevArr, nextArr)) {
        const removed = prevArr.filter((item) => !nextArr.includes(item));
        changes.push({
          op: "modify",
          kind,
          key,
          label: `${key}: ${formatJsonDiffValue(prevArr)} -> ${formatJsonDiffValue(nextArr)}`,
          destructive: removed.length > 0,
          before: prevArr,
          after: nextArr,
        });
      }
      continue;
    }

    const bVal = beforeMap[key];
    const aVal = outgoingSettings[key];
    if (bVal === undefined && aVal !== undefined) {
      changes.push({
        op: "add",
        kind,
        key,
        label: `+ ${key}: ${formatJsonDiffValue(aVal)}`,
        destructive: false,
        after: aVal,
      });
    } else if (bVal !== undefined && aVal === undefined) {
      changes.push({
        op: "remove",
        kind,
        key,
        label: `- ${key}: ${formatJsonDiffValue(bVal)}`,
        destructive: true,
        before: bVal,
      });
    } else if (bVal !== undefined && aVal !== undefined && !areJsonValuesEqual(bVal, aVal)) {
      changes.push({
        op: "modify",
        kind,
        key,
        label: `${key}: ${formatJsonDiffValue(bVal)} -> ${formatJsonDiffValue(aVal)}`,
        destructive: hasDroppedObjectSubkeys(bVal, aVal),
        before: bVal,
        after: aVal,
      });
    }
  }

  if (isPlainJsonRecord(options.unmodeledLiveFields)) {
    for (const uKey of Object.keys(options.unmodeledLiveFields).toSorted()) {
      const uVal = options.unmodeledLiveFields[uKey];
      if (isEffectivelyEmptyJsonValue(uVal)) continue;
      if (outgoingSettings[uKey] !== undefined) continue;
      changes.push({
        op: "remove",
        kind,
        key: uKey,
        label: `- ${uKey}: ${formatJsonDiffValue(uVal)} (live setting not round-trippable on version upload)`,
        destructive: true,
        before: uVal,
      });
    }
  }

  return { outgoingSettings, changes };
}
