import type { PendingChange } from './pendingChangeGroups'

/** Which auto-approval rules the workspace holds, and whether any of them can apply at all. */
export interface AutoApprovalRules {
  /** Whether a rule covers `tag` on `gatekeeperId`. From `listPreApprovableActions`, not inferred. */
  isEnabled: (gatekeeperId: number, tag: string) => boolean
  /**
   * The workspace's restricted-data latch. While set, the kernel refuses every rule, so no
   * surface may claim that anything will apply on its own.
   */
  restricted: boolean
  /**
   * Whether the viewer owns the workspace. An always-available connection's rule is its owner's
   * and applies in all of their workspaces, so only they can change it; and only they can
   * approve a request that writes their private data. Absent counts as not the owner.
   */
  isOwner?: boolean
  /**
   * Whether the deployment has suspended the rules of always-available connections
   * (`ServerConfig.accountAutoApproval`). They stay listed and apply nothing.
   */
  accountRulesSuspended?: boolean
}

/** What the rules are evaluated against: any request, pending or not. */
type Candidate = Pick<PendingChange, 'gatekeeperId' | 'description' | 'alwaysAvailable'>

/**
 * Whether a rule could cover this request at all: the gatekeeper marked it auto-approvable, it
 * carries a kind to key a rule on, the workspace is not latched into restricted mode, and, for
 * an always-available connection, the deployment has not suspended such rules.
 *
 * Whether one actually does takes the rule list. This is what can still be said when that list
 * is missing — a list nobody could read is not a list that says no.
 */
export function couldBeAutoApproved(entry: Candidate, rules: AutoApprovalRules): boolean {
  return !rules.restricted && entry.description.autoApprovable === true &&
    entry.description.actionKind !== undefined &&
    !(entry.alwaysAvailable === true && rules.accountRulesSuspended === true)
}

/**
 * Whether a request would be applied without a human.
 *
 * A client-side mirror of the kernel's `autoApprovalRule()`, which is *the* authority; this copy
 * exists only to explain why a request is still waiting, and never decides anything. Keep its
 * conditions in step with that function: the gatekeeper's own `autoApprovable` verdict, an
 * action kind to key a rule on, a rule enabled for that kind on that connection, no
 * restricted-data latch — which disables every rule at once — and no suspension of an
 * always-available connection's rule.
 */
export function isAutoApproved(entry: Candidate, rules: AutoApprovalRules): boolean {
  return couldBeAutoApproved(entry, rules) &&
    rules.isEnabled(entry.gatekeeperId, entry.description.actionKind!.tag)
}

/**
 * Whether offering "Always approve" on this request would actually do anything.
 *
 * Enabling a rule only applies a request the gatekeeper already marked auto-approvable: anything
 * else stays a manual gate with the rule on, so the button would grant a standing permission and
 * leave the request sitting there. Offered only when no rule covers it yet, read from the rule
 * list itself: a request still being pending says nothing about that, since the drain stops at
 * the first manual gate and leaves covered requests queued behind it. And only to someone the
 * kernel lets set the rule: an always-available connection's is its owner's alone.
 */
export function canOfferAlwaysApprove(entry: Candidate, rules: AutoApprovalRules): boolean {
  const kind = entry.description.actionKind
  return couldBeAutoApproved(entry, rules) && kind !== undefined &&
    !rules.isEnabled(entry.gatekeeperId, kind.tag) &&
    (entry.alwaysAvailable !== true || rules.isOwner === true)
}

/**
 * Whether the viewer may approve this request. The kernel lets only the workspace's owner approve
 * one that writes their private data (`ActionDescription.ownerPrivate`).
 */
export function canApprove(
  entry: Pick<PendingChange, 'description'>, rules: Pick<AutoApprovalRules, 'isOwner'>,
): boolean {
  return rules.isOwner === true || entry.description.ownerPrivate !== true
}

/**
 * The request holding up an auto-approved one, if any.
 *
 * The drain applies a connection's requests in id order and stops at the first one a human must
 * answer, never skipping ahead (`AutoApprovalDrainer`). So a request a rule covers can still be
 * pending, and the reason is always the oldest pending request on the same connection that no
 * rule covers. Without this, a covered request reads as broken: its rule is on, and nothing
 * happens.
 *
 * `siblings` is the connection's own pending requests, oldest first — which is exactly a group's
 * entries, since the tray groups every pending request in the workspace by connection.
 */
export function blockedBy(
  entry: PendingChange,
  siblings: readonly PendingChange[],
  rules: AutoApprovalRules,
): PendingChange | undefined {
  if (!isAutoApproved(entry, rules)) return undefined
  return siblings.find(other => other.id < entry.id && !isAutoApproved(other, rules))
}
