import type { RpcTarget } from "cloudflare:workers";

/**
 * A pagination cursor.
 *
 * Call `next()` repeatedly on the same RPC object and dispose it when finished. Drain it until
 * `next()` returns `null`; an empty array means only that this call made no visible progress.
 */
export interface Cursor<T> extends RpcTarget {
  /** The next batch, `[]` when more work remains, or `null` once exhausted. */
  next(): Promise<T[] | null>;
}

/** A member's role in a group. Owners and managers usually manage the group's members. */
export type GoogleGroupRole = "owner" | "manager" | "member";

/** Details of a Google Group. */
export type GoogleGroupInfo = {
  /** Stable ID, such as `groups/01abcd2e3fgh4ij`. Unlike the address, it never changes. */
  id: string;
  /** The group's address, such as `team@example.com`. */
  email: string;
  /**
   * Other addresses that also reach the group. Results of `listGroupsOf()` leave this out; call
   * the entry's `group.getInfo()` for it.
   */
  aliases?: string[];
  /** Display name, or the address when the group has none. */
  name: string;
  /** Description, when one is set. */
  description?: string;
  /** The group's page on groups.google.com. */
  url: string;
  /** Whether this is a security group, which can grant access to resources such as Cloud projects. */
  security: boolean;
  /** Whether membership follows a query rather than being managed directly. */
  dynamic: boolean;
  /** Whether only administrators can change the group's members. */
  locked: boolean;
  /** When the group was created, when Google returns it. */
  createdAt?: Date;
};

/** One direct member of a group. */
export type GoogleGroupMember = {
  /**
   * The member's address, lowercase. For an `other` member, such as a shared drive, Google's own
   * identifier for it instead.
   */
  email: string;
  /** What the member is. A nested `group` is listed as one member; its own members are not. */
  kind: "user" | "group" | "serviceAccount" | "other";
  /** The member's highest role in this group. */
  role: GoogleGroupRole;
  /** When the member was added, when Google returns it. */
  addedAt?: Date;
};
