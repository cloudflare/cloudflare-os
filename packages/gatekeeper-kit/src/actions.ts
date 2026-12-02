/** Approval-backed resource action declaration, submission, and resolution. */

import { createLogger } from "@gadgets/observability/logger";
import type { RpcStub } from "cloudflare:workers";
import {
  MAX_FOCUS_ANCHOR_LENGTH, MAX_FOCUS_LABEL_LENGTH, type GadgetFocus,
} from "@gadgets/workshop-shared/gadget-ui";
import type {
  ActionDescription,
  ActionKind,
  ApprovalQueue,
  GitCache,
} from "@gadgets/workshop-shared/gatekeeper";
import { ActionJournal, type ActionFence } from "./action-journal";
import { SerialTaskQueue } from "./serial-queue";

export {
  ActionJournal,
  type ActionFence,
  type ActionJournalKv,
  type ActionJournalOptions,
  type JournalEntry,
  type JournalKeys,
  type JournalRecord,
  type RetainedActionPage,
} from "./action-journal";

/** The queue surface staging needs; a session's own approval-queue stub satisfies it. */
export type ActionSubmitter = Pick<RpcStub<ApprovalQueue>, "submitAction">;

type ActionLogFields =
  { outcome: ResolveOutcome; vendorId: string; action: number; stranded: number };

const logger = createLogger<ActionLogFields>({ component: "gatekeeper.actions" });

// Serialize submissions per journal so pruning cannot remove an in-flight staged record.
const submissions = new WeakMap<object, SerialTaskQueue>();

/**
 * Stages and submits an action for approval.
 * @param journal Durable action journal.
 * @param queue Approval queue capability.
 * @param action Action payload to store.
 * @param description Approver-facing action description.
 * @param fence Connection generation the staging operation ran under, when the action is fenced.
 * @returns The allocated action ID.
 */
export function stageAction<A>(
  journal: ActionJournal<A>,
  queue: ActionSubmitter,
  action: A,
  description: ActionDescription,
  fence?: ActionFence,
): Promise<number> {
  return stage(journal, queue, action, description, fence);
}

// `unmet` names a provisional reference nothing can still resolve. Asked inside the lane, so it
// cannot race the provider's own staging, it refuses the action before allocating; asked again once
// submitted, it fails one whose provider was decided while it was staged, out of the cascade's sight.
// `staging` is told whether the staging has left a record: one is allocated before the overseer is
// asked, and rolled back when the overseer never received the action.
function stage<A>(
  journal: ActionJournal<A>,
  queue: ActionSubmitter,
  action: A,
  description: ActionDescription,
  fence?: ActionFence,
  unmet?: () => string | undefined,
  staging?: { recorded: boolean },
): Promise<number> {
  // Snapshotted before the lane yields, as `submit` does before `describe`.
  const staged = fence && { generation: fence.generation };
  let lane = submissions.get(journal);
  if (!lane) submissions.set(journal, lane = new SerialTaskQueue());
  return lane.run(async () => {
    const refused = unmet?.();
    if (refused !== undefined) {
      throw new Error(`This action depends on ${refused}, which no pending action will create: the `
        + "action that was to create it was rejected or failed. Target an existing ID instead.");
    }
    const id = journal.allocate(action, staged);
    if (staging) staging.recorded = true;
    try {
      await queue.submitAction(id, description);
    } catch (error) {
      // Rolled back only while still staged: an auto-approval can resolve the action mid-flight,
      // and a record that left "staged" proves the overseer received it -- only the reply was lost.
      if (journal.get(id)?.state === "staged") {
        journal.rollbackSubmission(id);
        if (staging) staging.recorded = false;
        throw error;
      }
    }
    journal.markSubmitted(id);
    const stranded = unmet?.();
    if (stranded !== undefined) {
      journal.markFailed(id, `This action needed ${stranded}, whose providing action did not `
        + "complete.", { undispatched: true });
    }
    return id;
  });
}

/**
 * Marks an apply failure as terminal, safe to show, and **known** to have left no usable provider
 * effect. Dependents whose references this action was to provide are retired with it. Ordinary
 * apply errors remain retryable; in a reject handler this class has no special meaning.
 *
 * Throw `ActionOutcomeUnknownError` instead whenever the provider may have committed the effect.
 */
export class ActionApplyError extends Error {}

/**
 * Marks an apply failure as terminal with an **unknown** provider outcome: the call may already
 * have taken effect. The record is not pruned and no dependent is retired on its account -- a
 * reference it was to provide may in fact exist at the provider -- so it stays until the user
 * rejects it and the reconciliation warning survives. Rejecting it retires the dependents whose
 * references it never bound, since nothing can bind them once it is withdrawn.
 *
 * Pair it with `claimBeforeApply`. Non-replay rests on the durable claim taken *before* dispatch:
 * without one the record is still `pending` when the handler throws, so an activation that dies
 * between the provider call and this mark leaves it replayable, which is the effect the class
 * exists to prevent. Thrown from an unclaimed definition it still records the outcome, and the kit
 * logs that the guarantee was unavailable.
 *
 * This is the honest classification for a timeout, an aborted request, or any failure after the
 * provider was reached. Use `ActionApplyError` only when the effect is known absent.
 */
export class ActionOutcomeUnknownError extends Error {}

/** Message stored when a dispatched action's outcome is unknown. */
export const APPLY_OUTCOME_UNKNOWN_MESSAGE = "This action was interrupted after it was dispatched, "
  + "so it may or may not have taken effect. Check the provider before submitting it again.";

type KitOwnedField = "awaitDecision" | "autoApprovable" | "actionKind";
type ProviderOwnedField =
  | "title" | "description" | "fields" | "location" | "descriptionIsComplete" | "pushedCommits"
  | "implementsRevert";
type Unclassified = Exclude<keyof ActionDescription, KitOwnedField | ProviderOwnedField>;

/**
 * The approver-facing description for one action; policy fields come from the declaration. A field
 * added to `ActionDescription` must join one of the two classifications above, or this resolves to
 * the error object and every `describe` implementation fails to compile.
 */
export type ActionPresentation = [Unclassified] extends [never]
  ? Pick<ActionDescription, ProviderOwnedField>
  : { CLASSIFY_NEW_ActionDescription_FIELD: Unclassified };

/**
 * `location` as a host takes one. It says where a change shows and no more, so it is fitted, not
 * refused: its label is cut to the longest a focus holds, at no half of a character, and there is
 * none where the anchor is empty, is longer than a focus holds, or has a space, which ends an
 * item's anchor in a focus reported within the item.
 */
function fitLocation({ anchor, label }: GadgetFocus): Pick<ActionDescription, "location"> {
  if (!anchor || anchor.length > MAX_FOCUS_ANCHOR_LENGTH || anchor.includes(" ")) return {};
  label = label.slice(0, MAX_FOCUS_LABEL_LENGTH).replace(/[\ud800-\udbff]$/, "");
  return { location: { anchor, label } };
}

/**
 * Durable action ID and apply-time context available to handlers. The ID is stable across retries
 * and can seed provider idempotency keys.
 */
export type ActionContext = {
  readonly id: number;
  /**
   * Action-scoped git cache the overseer handed `applyAction`; absent outside apply, and for
   * gatekeepers that pass none.
   */
  readonly gitCache?: RpcStub<GitCache>;
  /**
   * The connection fence captured at submit, when the submitter passed one. Apply already refuses
   * a record whose fence does not match the generation handed to `apply()`; a handler wanting
   * strict enforcement compares this against the `CredentialRead` its own operation runs under,
   * which also catches a reconnect landing after that entry check.
   */
  readonly fence?: ActionFence;
};

/** How one kind of action is described to the approver and carried out once approved. */
export type ActionDefinition<Payload, Host> = {
  /**
   * Sent as `ActionDescription.actionKind`. Users' auto-approval rules are stored under its tag, so
   * an existing tag is never renamed; definitions sharing a tag must share its label.
   */
  kind: ActionKind;
  /**
   * Sent as `ActionDescription.autoApprovable`: whether an action of this definition may be applied
   * without review once the user enables a rule for its `kind`. `true` is the norm; the
   * `write-gatekeeper` skill's "Action kinds and auto-approval" lists when it must be `false`. A
   * verdict that depends on the payload is sibling definitions, one `true` and one `false`, with
   * the session submitting through the one that matches.
   */
  autoApprovable: boolean;
  /** Whether pending effects are simulated or the agent must await the decision. */
  delivery: "continue-with-simulation" | "await-decision";
  /**
   * Durably claims an irreversible provider call so a crash becomes a terminal unknown outcome. A
   * plain handler error restores pending; `ActionApplyError` records a terminal failure.
   */
  claimBeforeApply?: boolean;
  /**
   * Builds approver-facing text. A `location` it returns is fitted to a focus: its label is cut
   * to the longest one holds, and it is left out where its anchor is too long or has a space.
   * @param payload Stored action payload.
   * @param host Bound provider host.
   * @returns The action presentation.
   */
  describe(payload: Payload, host: Host): ActionPresentation | Promise<ActionPresentation>;
  /**
   * Lists provisional references created by a payload.
   * @param payload Stored action payload.
   * @returns Created provisional references.
   */
  provides?(payload: Payload): readonly string[];
  /**
   * Lists provisional references consumed by a payload. `submit` refuses a payload naming one that
   * is neither resolved nor provided by a pending action.
   * @param payload Stored action payload.
   * @returns Consumed provisional references.
   */
  dependsOn?(payload: Payload): readonly string[];
  /**
   * Applies an approved action.
   * @param payload Stored action payload.
   * @param host Bound provider host.
   * @param ctx Durable action context.
   * @returns Optional payload updates to retain.
   */
  apply(payload: Payload, host: Host, ctx: ActionContext): Promise<void | { action?: Payload }>;
  /**
   * Releases what staging set up for an action that will never apply. Also runs when the user
   * rejects a terminal failure the apply refused *before* dispatch, whose artifacts are still
   * unreleased; a failure the handler itself raised is cleared without it, since the handler owns
   * whatever its partial effect left behind.
   *
   * Cleanup only: rejecting withdraws the action even when the provider may already hold its
   * effect, so the hook must not refuse. One that throws is logged and the action removed anyway.
   * @param payload Stored action payload.
   * @param host Bound provider host.
   * @param ctx Durable action context.
   */
  reject?(payload: Payload, host: Host, ctx: ActionContext): Promise<void>;
  /**
   * Releases what staging set up for a payload whose `submit` threw and left no record: one
   * refused before it was staged, whose description failed, or that the overseer never received.
   * No `apply` or `reject` will ever see that payload, so this is the only cleanup it gets, and
   * usually the same one `reject` does, such as deleting captured files.
   *
   * Cleanup only: one that throws is logged, and `submit` throws its own error regardless.
   * @param payload The payload `submit` was given.
   * @param host Bound provider host.
   * @returns Completion, optionally asynchronous.
   */
  release?(payload: Payload, host: Host): void | Promise<void>;
};

/** How a resolution ended, for cache invalidation. */
export type ResolveOutcome = "applied" | "rejected" | "failed" | "reverted";

/**
 * Whether an action's payload still means anything under a different authority.
 *
 * - `"authority"` — pin it. `submit` requires a fence, and apply refuses a record whose authority
 *   has since changed.
 * - `"none"` — the action is authority-independent, so no fence is captured or checked.
 *
 * The kit never interprets the fence, so *which* authority it names is the provider's to choose.
 * The common one is the connection generation from the `CredentialRead` the staging operation ran
 * under: `CredentialCoordinator` rotates it on `connect()` and `clear()` only, never on refresh,
 * so a same-account re-authorization trips the fence too. A provider that wants an action to
 * survive re-authorization of the same account stores its own stable account id instead and passes
 * that at apply — the comparison is opaque equality either way.
 */
export type FencePolicy = "authority" | "none";

/** Cross-cutting policy for a whole action set, as opposed to one kind's behavior. */
export type ActionSetOptions<Host, M> = {
  /**
   * The fence every kind takes unless `fenceOverrides` says otherwise. Required: a set that
   * silently defaulted to unfenced is how an action approved under one provider account comes to
   * be applied under the next one.
   */
  fence: FencePolicy;
  /** Kinds whose fence differs from the set's, named one by one so each is a decision. */
  fenceOverrides?: Partial<Record<keyof M, FencePolicy>>;
  /** Keeps applied records for revert or consumer-managed retention. */
  retainApplied?: boolean;
  /**
   * Handles a completed resolution. Failures are logged and do not change the action outcome.
   * @param host Bound provider host.
   * @param outcome Resolution outcome.
   * @returns Completion, optionally asynchronous.
   */
  afterResolve?(host: Host, outcome: ResolveOutcome): void | Promise<void>;
  /**
   * Reports whether a provisional reference from `dependsOn` has been bound to a real provider id
   * (e.g. `(host, ref) => host.provisionalIds.isResolved(ref)`). Required as soon as any
   * definition declares `dependsOn`: apply refuses to run a handler whose references are
   * unresolved instead of passing provisional strings to the provider.
   * The host is passed because the bindings are durable provider state, which lives per resource.
   * @param host Provider host this set is bound to.
   * @param ref Provisional reference the action depends on.
   * @returns Whether the reference names a real provider id.
   */
  isResolvedReference?(host: Host, ref: string): boolean;
  /** Vendor id for log attribution. */
  vendorId?: string;
};

/** A journal entry tagged with the kind that knows how to resolve it. */
export type TaggedAction<M> = { [K in keyof M]: { kind: K; payload: M[K] } }[keyof M];

/** Approval-time context the overseer hands `Gatekeeper.applyAction`. */
export type ActionApplyContext = {
  /** The action-scoped git cache stub, for handlers that touch git. */
  gitCache?: RpcStub<GitCache>;
  /**
   * The current value of whatever authority the fence carries, compared by opaque equality. For
   * the common connection fence that is `CredentialSource.read()`'s `generation`; for a provider
   * fencing on a stable account id, it is that id. Required to apply an authority-fenced record.
   */
  generation?: string;
};

/** The action set bound to one resource's journal and host. */
export type BoundActionSet<M extends Record<string, unknown>> = {
  /**
   * Submits an action for approval.
   * The payload is cloned before presentation so approval text and apply use the same value.
   * @param queue Approval queue capability.
   * @param kind Declared action kind.
   * @param payload Action payload.
   * @param options `fence` is **required** for a kind the set declares `"authority"`, and refused
   * for one declared `"none"`. For the common connection fence, pass the `CredentialRead` the
   * staging operation itself ran under — structurally an `ActionFence`, so `{ fence: read }` works
   * verbatim. Never a second read taken here, and never a shared accessor: either can move between
   * the payload's read and this call, pinning old-connection data to the new connection.
   * @returns The allocated action ID.
   * @throws When the action is refused or the overseer does not receive it. If that leaves no
   * record, the definition's `release` hook has run for the payload.
   */
  submit<K extends keyof M>(
    queue: ActionSubmitter,
    kind: K,
    payload: M[K],
    options?: { fence?: ActionFence },
  ): Promise<number>;
  /**
   * Applies an action, at-least-once across activations unless its definition sets
   * `claimBeforeApply`; re-applying an applied ID is a no-op. Resolution is serialized with
   * rejection to prevent a duplicate provider call. A missing definition records a terminal
   * failure so the action can still be rejected.
   * @param id Action ID to apply.
   * @param context Apply-time context from the overseer: `gitCache` is the `cache` stub
   * `applyAction(action, cache)` received (git-free gatekeepers omit it), and `generation` is the
   * account's current connection generation, required for an action submitted with a fence.
   */
  apply(id: number, context?: ActionApplyContext): Promise<void>;
  /**
   * Rejects an action, including one whose definition was removed after submission.
   * @param id Action ID to reject.
   */
  reject(id: number): Promise<void>;
  /** @returns Action kinds eligible for automatic approval. */
  autoApprovableKinds(): ActionKind[];
  /** The retention flag in force, which the facet base's revert-hook assert reads. */
  readonly retainsApplied: boolean;
  /**
   * Reports a resolution completed outside this action set.
   * @param outcome Resolution outcome.
   */
  resolved(outcome: ResolveOutcome): Promise<void>;
  /**
   * Runs work exclusively against apply and reject. Calling either from `hook` would deadlock on the
   * same queue.
   * @param hook Work to serialize.
   * @returns The hook result.
   */
  runExclusive<T>(hook: () => T | Promise<T>): Promise<T>;
};

/** Action declarations that can be bound to a resource journal and host. */
export type ActionSet<Host, M extends Record<string, unknown>> = {
  /**
   * Binds this set once per journal. Rebinding returns the original set; changing the host throws.
   * @param journal Resource action journal.
   * @param host Provider host.
   * @returns The bound action set.
   */
  bind(journal: ActionJournal<TaggedAction<M>>, host: Host): BoundActionSet<M>;
};

// Pending action references used to find stranded dependents.
type ActionRefs = { id: number; provides: readonly string[]; dependsOn: readonly string[] };

// Find actions transitively stranded by unresolved provisional references. `isDead` prunes the
// walk: a reference it clears still resolves for dependents, however its provider ended.
function strandedBy(
  dead: readonly string[],
  pending: readonly ActionRefs[],
  isDead: (ref: string) => boolean = () => true,
): number[] {
  const dependents = new Map<string, number[]>();
  const provides = new Map<number, readonly string[]>();
  for (const entry of pending) {
    provides.set(entry.id, entry.provides);
    for (const ref of entry.dependsOn) {
      const waiting = dependents.get(ref);
      if (waiting) waiting.push(entry.id);
      else dependents.set(ref, [entry.id]);
    }
  }

  const stranded = new Set<number>();
  // Appended to while it is walked, which is how the cascade reaches dependents of dependents.
  const unresolved = [...dead];
  for (const ref of unresolved) {
    for (const id of dependents.get(ref) ?? []) {
      if (stranded.has(id)) continue;
      stranded.add(id);
      unresolved.push(...(provides.get(id) ?? []).filter(isDead));
    }
  }
  return [...stranded];
}

/**
 * Declares a resource's action handlers. Apply is at-least-once by default; irreversible calls use
 * `claimBeforeApply`, a failure known to have left no effect uses `ActionApplyError`, and one the
 * provider may have committed uses `ActionOutcomeUnknownError`.
 * @param definitions Action handlers keyed by kind.
 * @param options Set-wide fence, retention, and resolution policy.
 * @returns An action set ready to bind.
 *
 * @example
 * ```ts
 * const declared = defineActions<VendorApi, { createTask: CreateTask }>({
 *   createTask: {
 *     kind: { tag: "create-task", label: "Create a task" },
 *     autoApprovable: true,
 *     delivery: "continue-with-simulation",
 *     claimBeforeApply: true,
 *     describe: task => ({
 *       title: `Create task "${task.title}"`,
 *       description: `Creates the task in project ${task.projectId}.`,
 *       implementsRevert: false,
 *     }),
 *     apply: (task, api) => api.createTask(task),
 *   },
 * }, { fence: "authority" });
 *
 * // Staged inside the operation that produced the payload, so the fence is that operation's own
 * // read. A second `read()` taken here could land after a reconnect and pin the old connection's
 * // data to the new one, which is why the kit cannot capture the fence for you.
 * await this.#creds.run(async (creds, read) => {
 *   const task = await api.draftTask(creds, input);
 *   return declared.bind(journal, api)
 *     .submit(queue, "createTask", task, { fence: read });
 * });
 * ```
 */
export function defineActions<Host, M extends Record<string, unknown>>(
  definitions: { [K in keyof M]: ActionDefinition<M[K], Host> },
  options: ActionSetOptions<Host, M>,
): ActionSet<Host, M> {
  const labelByTag = new Map<string, string>();
  // One entry per tag: siblings sharing one are governed as a group, and the loop below rejects a
  // tag whose siblings disagree about the label.
  const autoApprovableByTag = new Map<string, ActionKind>();
  const declared = Object.entries(definitions) as [string, ActionDefinition<unknown, Host>][];
  // The cast above is the one place the payload type is erased: TypeScript cannot correlate a
  // tagged union's payload with its definition.
  const byName = new Map(declared);
  // Mapped like `byName`, and for the same reason: a kind named after an `Object.prototype` member
  // would otherwise resolve an inherited one, reading as a policy that is neither "authority" nor
  // "none" and silently skipping the fence. `Object.entries` yields own properties only.
  const fenceByKind = new Map(Object.entries(options.fenceOverrides ?? {}));
  const fencePolicyFor = (kind: keyof M): FencePolicy =>
    fenceByKind.get(String(kind)) ?? options.fence;
  for (const [name, definition] of declared) {
    // Without it apply passes provisional strings to the provider, and the cascade's `unbound`
    // predicate reads every reference as dead. One omission, wrong in both directions.
    if (definition.dependsOn && options.isResolvedReference === undefined) {
      throw new Error(
        `Action "${name}" declares dependsOn, so the set needs isResolvedReference.`);
    }
    // The catalog advertises one label per tag, so a second spelling would put a name in the
    // approval UI that does not cover everything enabling that tag authorizes.
    const { tag, label } = definition.kind;
    const declaredLabel = labelByTag.get(tag);
    if (declaredLabel === undefined) labelByTag.set(tag, label);
    else if (declaredLabel !== label) {
      throw new Error(
        `Action tag "${tag}" is declared with two labels, "${declaredLabel}" and "${label}".`);
    }
    if (definition.autoApprovable) autoApprovableByTag.set(tag, definition.kind);
  }

  const attributed = options.vendorId ? logger.with({ vendorId: options.vendorId }) : logger;

  // See `ActionSet.bind`: rebinds return the first bound set. Only a journal rebuilt per call
  // alongside the binding escapes this, which no memoization here could see.
  const bound = new WeakMap<object, { host: Host; set: BoundActionSet<M> }>();

  return {
    /**
     * Binds this set to a journal and host.
     * @param journal Resource action journal.
     * @param host Provider host.
     * @returns The bound action set.
     */
    bind(journal, host) {
      const prior = bound.get(journal);
      if (prior) {
        if (prior.host !== host) {
          throw new Error("This journal is already bound to a different host.");
        }
        return prior.set;
      }

      // Use a Map so stale stored kinds cannot resolve inherited object members.
      const definitionFor = (entry: TaggedAction<M>) => byName.get(String(entry.kind));
      const requireGeneration = (id: number, at?: { generation?: string }): string => {
        if (at?.generation === undefined) {
          throw new Error(`Action ${id} is fenced to a connection generation; pass the current `
            + "generation to apply().");
        }
        return at.generation;
      };

      // Claims missing here were orphaned by an earlier activation and have unknown outcomes.
      const claimedHere = new Set<number>();

      // Serialize every resolution and facet operation. Submission has its own per-journal lane.
      const resolutionQueue = new SerialTaskQueue();

      // Invalidation is advisory: log failures without changing the action's outcome.
      const resolved = async (outcome: ResolveOutcome) => {
        try {
          await options.afterResolve?.(host, outcome);
        } catch (error) {
          attributed.error("afterResolve hook failed", {
            event: "actions.afterResolve.failed",
            outcome,
            error,
          });
        }
      };

      // Retire dependents whose provisional references can no longer resolve.
      const strandDependents = (id: number, action: TaggedAction<M>): void => {
        try {
          // A reference the provider already bound is not dead, however this action ended: apply
          // consults the same oracle before dispatching a handler, and a cascade that ignored it
          // would retire dependents whose reference demonstrably exists.
          const unbound = (ref: string) => options.isResolvedReference?.(host, ref) !== true;
          const dead = (definitionFor(action)?.provides?.(action.payload) ?? []).filter(unbound);
          if (dead.length === 0) return;

          // The walk itself prunes through `unbound`, so a stranded action's bound references stop
          // the cascade. A staged dependent can race this scan; `stage` fails it once submitted.
          const stranded = strandedBy(dead, journal.listUndecided().map(record => {
            const definition = definitionFor(record.action);
            return {
              id: record.id,
              provides: definition?.provides?.(record.action.payload) ?? [],
              dependsOn: definition?.dependsOn?.(record.action.payload) ?? [],
            };
          }), unbound);
          // Undispatched: a stranded dependent never reached its handler, so its rejection still
          // owes the cleanup. The reason states only what this scan established -- the reference
          // was never bound -- rather than asserting anything about the provider call.
          for (const strandedId of stranded) {
            journal.markFailed(
              strandedId, `This action needed action ${id}, which did not complete.`,
              { undispatched: true });
          }
          if (stranded.length > 0) {
            attributed.debug("retired actions left unresolvable by a decision", {
              event: "actions.dependents.stranded",
              action: id,
              stranded: stranded.length,
            });
          }
        } catch (error) {
          attributed.error("failed to retire stranded dependents", {
            event: "actions.dependents.stranded.failed",
            action: id,
            error,
          });
        }
      };

      // Preserve orphaned claims because the provider outcome is unknown.
      const failOrphanedClaim = async (id: number): Promise<never> => {
        journal.markFailed(id, APPLY_OUTCOME_UNKNOWN_MESSAGE, { outcome: "unknown" });
        await resolved("failed");
        throw new ActionOutcomeUnknownError(APPLY_OUTCOME_UNKNOWN_MESSAGE);
      };

      const applyRecord = async (id: number, context?: ActionApplyContext): Promise<void> => {
        const record = journal.get(id);
        // Idempotent for a retry of an applied id ("applied" exists only in the retained tier;
        // retired ids are remembered durably): erroring here reports an action that succeeded as
        // failed. A record still here alongside the memory is an interrupted retire, finished now
        // so no later reject can report the executed action as rejected -- and a cleanup that
        // fails again is logged, not raised: the effect landed, the id is tombstoned, and the
        // leftover record already falls out of every scan.
        if (journal.wasApplied(id)) {
          if (record !== undefined) {
            try {
              journal.retire(id);
            } catch (error) {
              attributed.warn("failed to clear an applied action's leftover record", {
                event: "actions.retire.heal.failed",
                action: id,
                error,
              });
            }
          }
          return;
        }
        if (record?.state === "applied") return;

        if (record === undefined) throw new Error(`Unknown pending action: ${id}`);
        // A callback naming the id proves the overseer holds it: promote a record stranded
        // "staged" by a lost reply, so it projects into reads and no rollback can take it.
        journal.markSubmitted(id);
        // A terminal failure answers every later attempt with the same message, no provider call.
        if (record.state === "failed") throw new Error(record.error);
        if (record.state === "claimed" && !claimedHere.has(id)) {
          return failOrphanedClaim(id);
        }

        const action = record.action;
        const definition = definitionFor(action);
        // A kind this deploy dropped. Failing terminally stops it projecting into reads and opens
        // the reject-a-failure path below, which needs no definition. No cascade: `provides` lives
        // on the definition that went with it, so the refs are unknowable (§4.8 obligations).
        if (definition === undefined) {
          const message =
            `Action ${id} has kind "${String(action.kind)}", which this gatekeeper no longer ` +
            "supports. Reject it to clear it.";
          journal.markFailed(id, message);
          await resolved("failed");
          throw new Error(message);
        }
        // `submit` refuses an unfenced authority kind, so an unfenced record under that policy is
        // a port's: `upgradeRecord` cannot know what staged one, and applying it would pin nothing.
        const unpinned = record.fence === undefined
          ? fencePolicyFor(action.kind) === "authority"
            && "This action was submitted before this gatekeeper pinned actions to an account."
          // The early gate against the common case. A reconnect landing after it is caught only by
          // a handler comparing `ctx.fence` against its own operation's read.
          : record.fence.generation !== requireGeneration(id, context)
            && "This action was approved under a connection that has since been replaced.";
        if (unpinned) {
          const message = `${unpinned} Reject it and submit it again.`;
          journal.markFailed(id, message, { undispatched: true });
          strandDependents(id, action);
          await resolved("failed");
          throw new Error(message);
        }
        // Retryable, never terminal, and no cascade: the providing action may still apply later,
        // and the cascade owns terminal marking when it cannot. A set declaring `dependsOn` is
        // refused without a resolver, so an absent one here can only mean an empty loop.
        for (const ref of definition.dependsOn?.(action.payload) ?? []) {
          if (options.isResolvedReference?.(host, ref) === true) continue;
          throw new Error(`Action ${id} depends on ${ref}, which is not applied yet. Apply its `
            + "providing action first, or reject this action.");
        }
        try {
          let result: void | { action?: unknown };
          try {
            if (definition.claimBeforeApply) {
              journal.markClaimed(id);
              claimedHere.add(id);
            }
            result = await definition.apply(action.payload, host, {
              id,
              ...(context?.gitCache ? { gitCache: context.gitCache } : {}),
              ...(record.fence ? { fence: record.fence } : {}),
            });
          } catch (error) {
            // Three outcomes, not two. A known-empty failure is terminal and cascades; an unknown
            // one is terminal and does not, since the reference it owed may exist at the provider;
            // anything else is retryable and restores the pending claim.
            if (error instanceof ActionApplyError) {
              journal.markFailed(id, error.message);
              strandDependents(id, action);
            } else if (error instanceof ActionOutcomeUnknownError) {
              journal.markFailed(id, error.message, { outcome: "unknown" });
              if (!definition.claimBeforeApply) {
                attributed.error("unknown outcome recorded without a pre-dispatch claim", {
                  event: "actions.outcome.unclaimed",
                  action: id,
                });
              }
            } else journal.restorePending(id);
            await resolved("failed");
            throw error;
          }

          // Persist apply artifacts outside the handler catch so a failed write cannot replay the effect.
          const applied = result?.action === undefined
            ? undefined
            : { kind: action.kind, payload: result.action } as TaggedAction<M>;
          if (options.retainApplied) journal.retain(id, applied);
          else journal.retire(id);
          await resolved("applied");
        } finally {
          claimedHere.delete(id);
        }
      };

      const rejectRecord = async (id: number): Promise<void> => {
        const record = journal.get(id);
        // A stray reject must not take the retained record a revert hook reads back ("applied"
        // exists only in that tier), nor report success for an applied id it cannot undo: unlike
        // apply, no idempotent reading exists.
        if (record?.state === "applied" || journal.wasApplied(id)) {
          throw new Error(`Action ${id} is no longer pending.`);
        }

        if (record === undefined) return;
        // The same proof of receipt apply takes.
        journal.markSubmitted(id);

        const action = record.action;
        // Rejecting a terminal failure is the user clearing the record: its handler already ran
        // and owns whatever it left behind. One that never reached the handler is the exception —
        // its staging artifacts are still the rejection's to release. A claim orphaned by an
        // earlier activation reached its handler with an unknown outcome, so it is cleared alike.
        const failed = record.state === "failed"
          || (record.state === "claimed" && !claimedHere.has(id));
        try {
          if (!failed || record.undispatched) {
            await definitionFor(action)?.reject?.(action.payload, host, {
              id,
              ...(record.fence ? { fence: record.fence } : {}),
            });
          }
        } catch (error) {
          // Rejecting withdraws the action whatever the provider holds, so a refusal here would
          // leave it with no way out.
          attributed.warn("reject hook failed; removing the action anyway", {
            event: "actions.reject.hook.failed",
            action: id,
            error,
          });
        }
        journal.remove(id);
        // A known failure stranded its dependents when it was recorded. An unknown outcome left
        // them waiting on a reference it might still bind, which nothing can once it is withdrawn.
        if (record.state !== "failed" || record.outcome === "unknown") strandDependents(id, action);
        await resolved("rejected");
      };

      // A submission that throws without having left a record is owed its definition's `release`:
      // every apply and reject starts from a record, so nothing else would ever see the payload,
      // which is read once the submission has failed and so as the submission snapshotted it. A
      // record that a decision removed meanwhile is not that case: its apply or reject ran.
      const releasing = async <K extends keyof M>(
        kind: K,
        payload: () => M[K],
        submission: (staging: { recorded: boolean }) => Promise<number>,
      ): Promise<number> => {
        const staging = { recorded: false };
        try {
          return await submission(staging);
        } catch (error) {
          if (!staging.recorded) {
            try {
              await byName.get(String(kind))?.release?.(payload(), host);
            } catch (failure) {
              attributed.warn("release hook failed; throwing the submission's own error", {
                event: "actions.submit.release.failed",
                error: failure,
              });
            }
          }
          throw error;
        }
      };

      const set: BoundActionSet<M> = {
        submit: (queue, kind, payload, { fence } = {}) => releasing(kind, () => payload, async staging => {
          // Snapshotted before anything can refuse the call, and so before its caller has the
          // chance to change it: the payload must be the one describe rendered, and the one a
          // refusal releases.
          payload = structuredClone(payload);
          const definition = byName.get(String(kind));
          if (definition === undefined) throw new Error(`Unknown action kind "${String(kind)}".`);
          const policy = fencePolicyFor(kind);
          // Declared, not inferred from what the call site happened to pass: an omitted fence on a
          // connection-scoped kind is the silent failure this policy exists to prevent, and a
          // fence on an authority-independent one would pin an action nothing needed pinned.
          if (policy === "authority" && fence === undefined) {
            throw new Error(`Action kind "${String(kind)}" is authority-fenced; stage it with the `
              + "authority this operation ran under -- usually its `CredentialRead` -- as `fence`.");
          }
          if (policy === "none" && fence !== undefined) {
            throw new Error(`Action kind "${String(kind)}" is declared authority-independent; `
              + "remove the `fence`, or declare the kind \"authority\".");
          }
          // Snapshotted before the first await: the fence must be the connection this call staged
          // under.
          const staged = fence && { generation: fence.generation };
          // Cloned for the same reason as the payload: staging serializes behind the journal's
          // lane, and `describe` may still own what it returned.
          const {
            title, description, fields, location, descriptionIsComplete, pushedCommits,
            implementsRevert,
          } = structuredClone(await definition.describe(payload, host));
          const action = { kind, payload } as TaggedAction<M>;
          return stage(journal, queue, action, {
            // Destructured, not spread: a port returning a full `ActionDescription` here would
            // otherwise carry its own `awaitDecision` past the delivery the definition declares.
            title,
            description,
            implementsRevert,
            // Spread, so an action with no fields, no git, no awaited decision, or no claim of
            // completeness puts no key on the wire at all. A push is never complete, whatever the
            // hook claims: the approver sees commit ids, not the bytes they carry.
            ...(fields?.length ? { fields } : {}),
            ...(location ? fitLocation(location) : {}),
            ...(pushedCommits ? { pushedCommits } : {}),
            ...(descriptionIsComplete === true && !pushedCommits?.length
              ? { descriptionIsComplete: true }
              : {}),
            autoApprovable: definition.autoApprovable,
            actionKind: definition.kind,
            ...(definition.delivery === "await-decision" ? { awaitDecision: true } : {}),
          }, staged, () => {
            const unbound = (definition.dependsOn?.(payload) ?? [])
              .filter(ref => options.isResolvedReference?.(host, ref) !== true);
            if (unbound.length === 0) return undefined;
            const live = new Set(journal.listPending().flatMap(({ action: pending }) =>
              definitionFor(pending)?.provides?.(pending.payload) ?? []));
            return unbound.find(ref => !live.has(ref));
          }, staging);
        }),

        apply: (id, context) => resolutionQueue.run(() => applyRecord(id, context)),

        reject: id => resolutionQueue.run(() => rejectRecord(id)),

        autoApprovableKinds: () => [...autoApprovableByTag.values()],

        retainsApplied: options.retainApplied === true,

        resolved,

        runExclusive: hook => resolutionQueue.run(hook),
      };
      bound.set(journal, { host, set });
      return set;
    },
  };
}
