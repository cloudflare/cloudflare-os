// Auto-approval drain core: applies the gatekeeper's eligible pending actions (read off the sparse
// pendingByGatekeeper index) in id order, with a per-gatekeeper single-flight guard so two
// concurrent drains (the DO's input gate is open across the apply await) can't double-apply the
// same action. The apply is injected, keeping this constructible over a mock storage in tests.

import type { Collection, NonUniqueIndex, Singleton } from "@gadgets/typed-storage";
import type { AiChatAuthorInfo } from "@gadgets/workshop-shared/api";
import { createWorkshopLogger } from "./observability";
import type {
  ActionRecord, AutoApproveTagRecord, GatekeeperRecord, StoredActionDescription,
} from "./storage-schema/overseer-storage.js";

const logger = createWorkshopLogger("workshop.auto.approval");

export interface AutoApprovalStorage {
  actions: Collection<ActionRecord, number>
      & { pendingByGatekeeper: NonUniqueIndex<ActionRecord, number> };
  autoApproveTags: Collection<AutoApproveTagRecord>;
  gatekeepers: Collection<GatekeeperRecord, number>;

  /** The restricted-data latch (see makeOverseerStorage). While set, nothing auto-approves. */
  containsRestrictedData: Singleton<boolean>;
}

/**
 * The connected account behind an always-available (ambient) connection, in its owner's user
 * object, or undefined for any other connection. Rules for such a connection are its owner's and
 * are kept with that account (ConnectedAccountRecord.autoApprovedActionKinds), because it is the
 * same account in every workspace the owner has: a rule holds in all of them, and only the owner
 * sets it.
 */
export function autoApprovalAccountId(
    storage: Pick<AutoApprovalStorage, "gatekeepers">, gatekeeperId: number): number | undefined {
  let spec = storage.gatekeepers.get(gatekeeperId)?.creationSpec;
  return spec?.type === "ambient" ? spec.accountId : undefined;
}

/**
 * The single authority on whether an action may be applied without a human: the enabling rule if
 * the author marked the action `autoApprovable`, the user enabled a rule for its `actionKind` on
 * this gatekeeper, and the workspace has not latched restricted mode; else undefined. A stored
 * description may lack the verdict, which counts as no.
 *
 * For an always-available connection the rule is its owner's (see autoApprovalAccountId()), and
 * `accountOwner` says whether it applies: the owner, as UserDurableObject.accountAutoApproval()
 * answered for this kind, or nothing. A caller that has not asked gets no rule, and a workspace
 * rule stored for such a connection is never read. Nor does a workspace rule, which any builder
 * can set, apply an `ownerPrivate` action: only the owner approves one.
 */
export function autoApprovalRule(
    storage: AutoApprovalStorage, gatekeeperId: number, description: StoredActionDescription,
    accountOwner?: AiChatAuthorInfo | null): Pick<AutoApproveTagRecord, "enabledBy"> | undefined {
  if (description.autoApprovable !== true) return undefined;
  let tag = description.actionKind?.tag;
  if (tag === undefined) return undefined;
  if (storage.containsRestrictedData.get()) return undefined;
  if (autoApprovalAccountId(storage, gatekeeperId) !== undefined) {
    return accountOwner ? {enabledBy: accountOwner} : undefined;
  }
  return description.ownerPrivate ? undefined : storage.autoApproveTags.get(`${gatekeeperId}:${tag}`);
}

/**
 * Applies a single eligible pending action: invoke the gatekeeper, mark it approved, persist.
 * Refuses an action that is no longer pending or whose decision is in flight; the drain checks
 * both first, so neither reaches it as a failure.
 */
export type ApplyPendingActionFn = (
    record: ActionRecord & {type: "action"},
    resolvedBy: AiChatAuthorInfo,
    autoApproved: boolean) => Promise<void>;

export class AutoApprovalDrainer {
  // Per-gatekeeper single-flight state: the running drain, and whether another was requested while
  // it ran, so work submitted during a drain isn't lost. Coalesced callers share the running
  // drain's promise, so it settles only after the rerun they requested.
  #draining = new Map<number, Promise<void>>();
  #rerun = new Set<number>();

  constructor(
      private storage: AutoApprovalStorage,
      private applyPendingAction: ApplyPendingActionFn,
      // Whether an action has a decision in flight (see OverseerImpl.claimDecision). The apply
      // would refuse one anyway, and the catch below would stop there just the same; asking
      // first keeps that ordinary race out of the failure log.
      private isDeciding: (id: number) => boolean,
      // UserDurableObject.accountAutoApproval() of the workspace's owner.
      private accountAutoApproval:
          (accountId: number, tag: string) => Promise<AiChatAuthorInfo | null>) {}

  drain(gatekeeperId: number): Promise<void> {
    let running = this.#draining.get(gatekeeperId);
    if (running) {
      this.#rerun.add(gatekeeperId);
      return running;
    }
    running = this.#drainWhileRequested(gatekeeperId);
    this.#draining.set(gatekeeperId, running);
    return running;
  }

  async #drainWhileRequested(gatekeeperId: number): Promise<void> {
    try {
      do {
        this.#rerun.delete(gatekeeperId);
        await this.#drainOnce(gatekeeperId);
      } while (this.#rerun.has(gatekeeperId));
    } finally {
      this.#draining.delete(gatekeeperId);
    }
  }

  // Apply all currently-eligible pending actions of the gatekeeper, in ascending id order. Stops
  // at the first pending action that is NOT auto-eligible (a manual gate) or that throws while
  // applying -- it is never skipped ahead of. This preserves in-order application and the
  // invariant that nothing is silently applied past a human gate.
  //
  // Eligibility is `autoApprovalRule()`: the author's `autoApprovable` verdict, a user-enabled
  // rule for the action's kind, and no restricted-data latch.
  async #drainOnce(gatekeeperId: number): Promise<void> {
    // Materialize before applying: the index yields lazily in ascending id order, and applying
    // mutates it mid-iteration. Actions created after this snapshot trigger their own drain(),
    // which drain()'s rerun flag folds into this run if it's still in flight.
    let pending = [...this.storage.actions.pendingByGatekeeper.get(gatekeeperId)];

    for (let record of pending) {
      if (record.type !== "action") continue;

      // An always-available connection's rule is read from its owner's account, at each apply, so
      // that a queued action follows the rule and the admin's setting of that moment. The read
      // comes first: autoApprovalRule() then decides with nothing awaited before the apply.
      let accountId = autoApprovalAccountId(this.storage, gatekeeperId);
      let tag = record.description.actionKind?.tag;
      let accountOwner: AiChatAuthorInfo | null = null;
      if (accountId !== undefined && tag !== undefined) {
        try {
          accountOwner = await this.accountAutoApproval(accountId, tag);
        } catch (err) {
          // No answer is no rule: the action waits for a person.
          logger.error("could not read an account's auto-approval rule", {
            event: "auto.approval.account.rule.failed", actionId: record.id, error: err,
          });
        }
      }

      let rule = autoApprovalRule(this.storage, gatekeeperId, record.description, accountOwner);
      if (rule === undefined) {
        // A manual gate. Stop rather than skipping ahead to any later auto-eligible action.
        return;
      }

      // Re-check immediately before applying, to guard against a concurrent drain having already
      // taken this one.
      let fresh = this.storage.actions.get(record.id);
      if (!fresh || fresh.type !== "action" || fresh.state !== "pending") {
        continue;
      }
      // Someone is already deciding this one by hand. Stop rather than skip ahead, as at a manual
      // gate. A decision that lands drains again; one that fails does not, and leaves the action
      // for a person, as a failed apply here does -- draining after a failed rejection would
      // apply what someone just tried to reject.
      if (this.isDeciding(fresh.id)) return;

      try {
        // Attribute the auto-approval to the user who enabled the rule -- it runs under their
        // authority.
        await this.applyPendingAction(fresh, rule.enabledBy, true);
      } catch (err) {
        // Leave the action pending for manual handling and stop the drain (never skip ahead).
        logger.error("auto-approval failed", {
          event: "auto.approval.failed", actionId: fresh.id, error: err,
        });
        return;
      }
    }
  }
}
