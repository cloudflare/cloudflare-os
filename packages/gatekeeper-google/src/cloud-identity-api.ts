// The Cloud Identity Groups API, for two things: who belongs to a Google Group, for a Gmail binding
// shared with one (gmail-group.ts), and the read-only directory the Google Groups connections show
// (groups.ts).
//
// Every call is made as an ordinary user, usually not a Workspace administrator, so this uses only
// what such a user may call, and Google applies each group's own settings to it: a group the
// caller can't see, or whose members it can't see, is refused or left out. The transitive
// membership methods are deliberately absent, since Google answers them only on premium editions,
// and nothing here writes. Group conversations have no API at all.
//
// A group is looked up and listed with its binding owner's token. A membership is looked up with
// the token of the account whose membership it is, and that account's address is the one Google's
// userinfo returned for the same token, so nothing here asserts anyone's identity.

import { type AccessTokenProvider, fetchWithAuthRetry } from "./auth-retry";
import type { CursorPage } from "./cursor";
import type { GoogleGroupInfo, GoogleGroupMember, GoogleGroupRole } from "./groups-types";

const BASE = "https://cloudidentity.googleapis.com/v1";
/** The label every Google Group with a mailbox carries. */
const DISCUSSION_FORUM = "cloudidentity.googleapis.com/groups.discussion_forum";
/** What every group's resource name starts with, before the id Google gave it. */
export const GROUP_NAME_PREFIX = "groups/";
const GROUP_NAME_RE = /^groups\/[A-Za-z0-9]{1,128}$/;
const MEMBERSHIP_NAME_RE = /^groups\/[A-Za-z0-9]{1,128}\/memberships\/[A-Za-z0-9]{1,128}$/;
// Strict enough to quote inside a double-quoted CEL string literal without escaping. Workspace
// allows an apostrophe in a username.
const ADDRESS_RE = /^[a-z0-9._%+'-]{1,64}@[a-z0-9.-]{1,253}$/;
const MAX_ERROR_BODY_BYTES = 4096;
const MAX_GROUP_PAGES = 10;

// What only the Google Groups connections' directory uses.
const SECURITY_LABEL = "cloudidentity.googleapis.com/groups.security";
const DYNAMIC_LABEL = "cloudidentity.googleapis.com/groups.dynamic";
const LOCKED_LABEL = "cloudidentity.googleapis.com/groups.locked";
const PAGE_SIZE = 200;
/** Pages of the account's own groups read to find which organization it belongs to. */
const MAX_CUSTOMER_DISCOVERY_PAGES = 5;
/** Groups in the account's own domain read for their owner before giving up. */
const MAX_CUSTOMER_CANDIDATES = 3;
const MAX_SEARCH_TEXT_LENGTH = 100;
const CUSTOMER_RE = /^customers\/C[A-Za-z0-9]{1,64}$/;
// Matched before lowercasing, and spelled out rather than case-insensitive, so no non-ASCII letter
// (such as the Kelvin sign, which lowercases to `k`) can fold into an address.
const EMAIL_LOCAL_RE = /^[A-Za-z0-9._%+'-]{1,64}$/;
const DOMAIN_RE =
  /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

/** A Google Group, every address lowercase. */
export type CloudIdentityGroup = {
  /** Its resource name, `groups/<id>`, which no other group ever takes. */
  name: string;
  address: string;
  aliases: string[];
  displayName: string;
  /** When it was created, in milliseconds since the epoch: nothing older can be its mail. */
  createdAt: number;
};

/** A group as a listing names it, without its aliases. */
export type CloudIdentityGroupSummary = Omit<CloudIdentityGroup, "aliases" | "createdAt">;

/** Cloud Identity refused, or the deployment has not enabled the API. Safe to show. */
export class CloudIdentityApiError extends Error {
  constructor(readonly status: number, operation: string, readonly reason?: string) {
    super(reason === "SERVICE_DISABLED"
      ? "Google Groups need the Cloud Identity API. Ask whoever set up this deployment to turn it " +
        "on in its Google Cloud project."
      : `Cloud Identity ${operation} failed [http=${status}${reason ? ` ${reason}` : ""}]`);
  }
}

/** Whether `address` is one plain lowercase address, as Cloud Identity looks one up. */
export function isGroupMemberAddress(address: string): boolean {
  return ADDRESS_RE.test(address);
}

/** `domain`, if it is one lowercase domain name, such as a group's address ends with; throws otherwise. */
export function validateDomain(domain: string): string {
  if (domain !== domain.toLowerCase() || !DOMAIN_RE.test(domain)) throw new Error("Expected one lowercase domain name.");
  return domain;
}

/** Throws unless `address` is one plain lowercase address. */
export function validateGroupMemberAddress(address: string): void {
  if (!isGroupMemberAddress(address)) throw new Error("Expected one lowercase email address.");
}

export class CloudIdentityApi {
  constructor(private getAccessToken: AccessTokenProvider) {}

  /** The group that receives mail at `address`. */
  async lookupGroup(address: string): Promise<CloudIdentityGroup> {
    return await this.getGroup(await this.lookupGroupName(address));
  }

  /** The resource name, `groups/<id>`, of the group whose address, or one of its aliases, is `address`. */
  async lookupGroupName(address: string): Promise<string> {
    validateGroupMemberAddress(address);
    const url = new URL(`${BASE}/groups:lookup`);
    url.searchParams.set("groupKey.id", address);
    const {name} = await this.#get(url, "groups.lookup") as {name?: unknown};
    return validateGroupName(name);
  }

  async getGroup(name: string): Promise<CloudIdentityGroup> {
    const group = await this.#get(new URL(`${BASE}/${validateGroupName(name)}`), "groups.get") as {
      name?: unknown; groupKey?: {id?: unknown}; additionalGroupKeys?: Array<{id?: unknown}>;
      displayName?: unknown; labels?: Record<string, unknown>; createTime?: unknown;
    };
    if (validateGroupName(group.name) !== name) throw new Error("Cloud Identity returned a different group.");
    if (!group.labels || !(DISCUSSION_FORUM in group.labels)) {
      throw new Error("This Google Group has no mailbox.");
    }
    const createdAt = typeof group.createTime === "string" ? Date.parse(group.createTime) : NaN;
    if (!Number.isFinite(createdAt)) throw new Error("Cloud Identity didn't say when this group was created.");
    const address = groupAddress(group.groupKey?.id);
    const aliases = (group.additionalGroupKeys ?? []).map(key => groupAddress(key.id));
    return {
      name,
      address,
      aliases,
      displayName: typeof group.displayName === "string" && group.displayName ? group.displayName : address,
      createdAt,
    };
  }

  /**
   * Whether `address` is a direct member of the group named `name`. Membership through a nested
   * group doesn't count. Throws a 403 when the group's "Who can view members" setting excludes
   * the token's account.
   */
  async isDirectMember(name: string, address: string): Promise<boolean> {
    validateGroupMemberAddress(address);
    const lookup = new URL(`${BASE}/${validateGroupName(name)}/memberships:lookup`);
    lookup.searchParams.set("memberKey.id", address);
    try {
      const {name: membership} = await this.#get(lookup, "memberships.lookup") as {name?: unknown};
      if (typeof membership !== "string" || !membership.startsWith(`${name}/memberships/`)) {
        throw new Error("Cloud Identity returned an unexpected membership.");
      }
      return true;
    } catch (error) {
      if (error instanceof CloudIdentityApiError && error.status === 404) return false;
      throw error;
    }
  }

  /**
   * The roles `address` holds in the group named `name` as a direct member (`MEMBER`, `MANAGER`,
   * `OWNER`), or nothing when it isn't one. Throws a 403 as {@link isDirectMember} does.
   */
  async directRoles(name: string, address: string): Promise<string[] | undefined> {
    validateGroupMemberAddress(address);
    const lookup = new URL(`${BASE}/${validateGroupName(name)}/memberships:lookup`);
    lookup.searchParams.set("memberKey.id", address);
    let membership: unknown;
    try {
      ({name: membership} = await this.#get(lookup, "memberships.lookup") as {name?: unknown});
    } catch (error) {
      if (error instanceof CloudIdentityApiError && error.status === 404) return undefined;
      throw error;
    }
    if (typeof membership !== "string" || !MEMBERSHIP_NAME_RE.test(membership) ||
        !membership.startsWith(`${name}/memberships/`)) {
      throw new Error("Cloud Identity returned an unexpected membership.");
    }
    const {roles} = await this.#get(new URL(`${BASE}/${membership}`), "memberships.get") as {
      roles?: Array<{name?: unknown}>;
    };
    return (roles ?? []).flatMap(role => typeof role.name === "string" ? [role.name] : []);
  }

  /**
   * The groups with a mailbox that `address` belongs to directly, in address order. Stops after
   * {@link MAX_GROUP_PAGES} pages, which is thousands of groups.
   */
  async listGroupsOf(address: string): Promise<CloudIdentityGroupSummary[]> {
    validateGroupMemberAddress(address);
    const groups: CloudIdentityGroupSummary[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < MAX_GROUP_PAGES; page++) {
      const result = await this.#directGroupsPage(address, pageToken);
      for (const relation of result.memberships) {
        if (!hasLabel(relation.labels, DISCUSSION_FORUM)) continue;
        const group = typeof relation.groupKey?.id === "string" ? relation.groupKey.id.toLowerCase() : "";
        if (!ADDRESS_RE.test(group)) continue;
        groups.push({
          name: validateGroupName(relation.group),
          address: group,
          displayName: typeof relation.displayName === "string" && relation.displayName
            ? relation.displayName : group,
        });
      }
      pageToken = result.nextPageToken;
      if (!pageToken) return groups;
    }
    return groups;
  }

  // -- the Google Groups connections' directory -------------------------------------------------

  /** The group named `name`, as the Groups connections show it, with the customer that owns it. */
  async readGroup(name: string): Promise<GroupRecord> {
    const raw = await this.#get(new URL(`${BASE}/${validateGroupName(name)}`), "groups.get") as GroupRaw;
    if (raw.name !== name) throw new Error("Cloud Identity returned a different group.");
    return { info: groupFromRaw(raw), ...(typeof raw.parent === "string" ? { parent: raw.parent } : {}) };
  }

  /** One page of the groups a {@link groupSearchQuery} matches. */
  async searchGroups(query: string, pageToken?: string): Promise<CursorPage<GoogleGroupInfo>> {
    const url = new URL(`${BASE}/groups:search`);
    url.searchParams.set("query", query);
    url.searchParams.set("view", "FULL");
    url.searchParams.set("pageSize", String(PAGE_SIZE));
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const raw = await this.#get(url, "groups.search") as { groups?: GroupRaw[]; nextPageToken?: unknown };
    return page((raw.groups ?? []).map(groupFromRaw), raw.nextPageToken);
  }

  /** One page of the direct members of the group named `name`. */
  async listMembers(
    name: string, pageToken?: string, pageSize = PAGE_SIZE,
  ): Promise<CursorPage<GoogleGroupMember>> {
    const url = new URL(`${BASE}/${validateGroupName(name)}/memberships`);
    url.searchParams.set("view", "FULL");
    url.searchParams.set("pageSize", String(pageSize));
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const raw = await this.#get(url, "memberships.list") as {
      memberships?: MembershipRaw[]; nextPageToken?: unknown;
    };
    return page((raw.memberships ?? []).flatMap(memberFromRaw), raw.nextPageToken);
  }

  /** `address`'s direct membership of the group named `name`, or null when it has none. */
  async findMember(name: string, address: string): Promise<GoogleGroupMember | null> {
    validateGroupMemberAddress(address);
    const lookup = new URL(`${BASE}/${validateGroupName(name)}/memberships:lookup`);
    lookup.searchParams.set("memberKey.id", address);
    let membership: unknown;
    try {
      ({name: membership} = await this.#get(lookup, "memberships.lookup") as {name?: unknown});
    } catch (error) {
      // Google answers a lookup for someone who isn't a direct member with "not found", but a group
      // that has gone, or hidden its members, might answer the same way. Only a member list that
      // can still be read makes the "not found" mean "not a member"; otherwise that throws.
      if (!(error instanceof CloudIdentityApiError) || error.status !== 404) throw error;
      await this.listMembers(name, undefined, 1);
      return null;
    }
    if (typeof membership !== "string" || !MEMBERSHIP_NAME_RE.test(membership) ||
        !membership.startsWith(`${name}/memberships/`)) {
      throw new Error("Cloud Identity returned an unexpected membership.");
    }
    const raw = await this.#get(new URL(`${BASE}/${membership}`), "memberships.get") as MembershipRaw;
    return memberFromRaw(raw)[0] ?? null;
  }

  /**
   * One page of the groups `address` directly belongs to, with its role in each. Google leaves
   * out groups whose members the caller can't see, and this leaves out groups synced from another
   * directory, which have no address.
   */
  async listDirectGroups(address: string, pageToken?: string): Promise<CursorPage<GroupMembershipRecord>> {
    const result = await this.#directGroupsPage(address, pageToken);
    const items = result.memberships.flatMap(relation => !hasLabel(relation.labels, DISCUSSION_FORUM) ? [] : [{
      info: groupInfo({
        name: relation.group, key: relation.groupKey, displayName: relation.displayName,
        description: relation.description, labels: relation.labels,
      }),
      role: highestRole(relation.roles),
    }]);
    return page(items, result.nextPageToken);
  }

  /**
   * The customer, `customers/<id>`, owning the organization `address` belongs to, or null when that
   * can't be told.
   *
   * Search is confined to one customer, and Google documents no way for someone who isn't an
   * administrator to name their own: it is only the owner of each group. So this reads the
   * account's own groups for one in its own domain, which therefore belongs to its own
   * organization, and takes that group's owner.
   */
  async findCustomer(address: string): Promise<string | null> {
    const domain = emailDomain(address);
    let candidates = 0;
    let pageToken: string | undefined;
    for (let pages = 0; pages < MAX_CUSTOMER_DISCOVERY_PAGES; pages++) {
      const { items, nextPageToken } = await this.listDirectGroups(address, pageToken);
      for (const { info } of items) {
        if (emailDomain(info.email) !== domain) continue;
        if (++candidates > MAX_CUSTOMER_CANDIDATES) return null;
        let parent: string | undefined;
        try {
          ({ parent } = await this.readGroup(info.id));
        } catch (error) {
          // A group can stop being visible between listing it and reading it; try the next one.
          if (isGroupRefusal(error)) continue;
          throw error;
        }
        if (parent !== undefined && CUSTOMER_RE.test(parent)) return parent;
      }
      if (!nextPageToken) break;
      pageToken = nextPageToken;
    }
    return null;
  }

  /** One page of the groups `address` belongs to directly, as Google returns it. */
  async #directGroupsPage(
    address: string, pageToken: string | undefined,
  ): Promise<{ memberships: MembershipRelationRaw[]; nextPageToken?: string }> {
    validateGroupMemberAddress(address);
    const url = new URL(`${BASE}/groups/-/memberships:searchDirectGroups`);
    // Google rejects an `in labels` clause here, so the mailbox label is checked on each result.
    url.searchParams.set("query", `member_key_id == "${address}"`);
    url.searchParams.set("orderBy", "group_key");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const result = await this.#get(url, "memberships.searchDirectGroups") as {
      memberships?: MembershipRelationRaw[]; nextPageToken?: unknown;
    };
    return {
      memberships: result.memberships ?? [],
      ...(typeof result.nextPageToken === "string" && result.nextPageToken
        ? { nextPageToken: result.nextPageToken } : {}),
    };
  }

  async #get(url: URL, operation: string): Promise<unknown> {
    const response = await fetchWithAuthRetry(url.toString(), {}, this.getAccessToken);
    if (!response.ok) throw new CloudIdentityApiError(response.status, operation, await errorReason(response));
    return await response.json();
  }
}

/** `value`, when it is a group's resource name, `groups/<id>`; throws otherwise. */
export function validateGroupName(value: unknown): string {
  if (typeof value !== "string" || !GROUP_NAME_RE.test(value)) {
    throw new Error("Not a Google Group resource name.");
  }
  return value;
}

/**
 * Whether Cloud Identity refused a group, or its members, to the caller: a 404, or a 403 that is
 * neither a missing scope nor a disabled API. Google answers a group that doesn't exist and one the
 * caller can't see alike.
 */
export function isGroupRefusal(error: unknown): boolean {
  if (!(error instanceof CloudIdentityApiError)) return false;
  return error.status === 404 || (error.status === 403 &&
    error.reason !== "ACCESS_TOKEN_SCOPE_INSUFFICIENT" && error.reason !== "SERVICE_DISABLED");
}

/** Whether a request failed because the deployment's Google Cloud project hasn't enabled the API. */
export function isCloudIdentityDisabled(error: unknown): boolean {
  return error instanceof CloudIdentityApiError && error.reason === "SERVICE_DISABLED";
}

/** `email` trimmed and lowercased, refusing anything that isn't an email address. */
export function normalizeEmail(email: string): string {
  const address = email.trim();
  const at = address.lastIndexOf("@");
  if (at <= 0 || !EMAIL_LOCAL_RE.test(address.slice(0, at)) || !DOMAIN_RE.test(address.slice(at + 1))) {
    throw new Error("Expected an email address, such as team@example.com.");
  }
  return address.toLowerCase();
}

/** The domain of an address already lowercased and checked. */
export function emailDomain(address: string): string {
  return address.slice(address.lastIndexOf("@") + 1);
}

/** The page of the Workspace group at `address` on groups.google.com, `/a/<domain>/g/<name>`. */
export function groupPageUrl(address: string): string {
  validateGroupMemberAddress(address);
  const at = address.lastIndexOf("@");
  return `https://groups.google.com/a/${encodeURIComponent(address.slice(at + 1))}/g/` +
    encodeURIComponent(address.slice(0, at));
}

/**
 * The address of the Workspace group a groups.google.com link points into, or undefined for any
 * other text. Any page within the group counts, such as its members or a conversation in it.
 */
export function groupAddressFromLink(text: string): string | undefined {
  let url: URL;
  try {
    url = new URL(text.trim());
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.hostname !== "groups.google.com") return undefined;
  const match = /^\/a\/([^/]+)\/g\/([^/]+)(?:\/|$)/.exec(url.pathname);
  if (!match) return undefined;
  try {
    return normalizeEmail(`${decodeURIComponent(match[2])}@${decodeURIComponent(match[1])}`);
  } catch {
    return undefined;
  }
}

/** A CEL string literal holding `value`. Caller text reaches a query only through this. */
export function celString(value: string): string {
  // oxlint-disable-next-line no-control-regex -- caller text is interpolated into a query string
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error("Text must not contain control characters.");
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

/** Search text, trimmed and checked. */
export function validateSearchText(query: string): string {
  const text = query.trim();
  if (!text) throw new Error("Text to search for is required.");
  if (text.length > MAX_SEARCH_TEXT_LENGTH) {
    throw new Error(`Search text must be at most ${MAX_SEARCH_TEXT_LENGTH} characters.`);
  }
  celString(text);
  return text;
}

/** Which field a group search matches. */
export type GroupSearchField = "display_name" | "group_key";

/**
 * The query matching `customer`'s Google Groups whose `field` contains `text`. Addresses are
 * lowercase, so the address search is too; Google documents nothing about how names compare.
 */
export function groupSearchQuery(customer: string, field: GroupSearchField, text: string): string {
  if (!CUSTOMER_RE.test(customer)) throw new Error("Not a valid Google Workspace customer.");
  const match = field === "group_key" ? text.toLowerCase() : text;
  return `parent == ${celString(customer)} && '${DISCUSSION_FORUM}' in labels && ` +
    `${field}.contains(${celString(match)})`;
}

type EntityKeyRaw = { id?: unknown; namespace?: unknown };
type MembershipRoleRaw = { name?: unknown };
type Labels = Record<string, unknown>;

type GroupRaw = {
  name?: unknown;
  groupKey?: EntityKeyRaw;
  additionalGroupKeys?: EntityKeyRaw[];
  parent?: unknown;
  displayName?: unknown;
  description?: unknown;
  createTime?: unknown;
  labels?: Labels;
};

type MembershipRaw = {
  preferredMemberKey?: EntityKeyRaw;
  roles?: MembershipRoleRaw[];
  type?: unknown;
  createTime?: unknown;
};

/** One result of `searchDirectGroups`: a group and the member's direct membership of it. */
type MembershipRelationRaw = {
  group?: unknown;
  groupKey?: EntityKeyRaw;
  displayName?: unknown;
  description?: unknown;
  labels?: Labels;
  roles?: MembershipRoleRaw[];
};

/** A group as the Groups connections show it, with the customer that owns it, used only internally. */
export type GroupRecord = { info: GoogleGroupInfo; parent?: string };

/** A group someone directly belongs to, and their role in it. */
export type GroupMembershipRecord = { info: GoogleGroupInfo; role: GoogleGroupRole };

function hasLabel(labels: Labels | undefined, label: string): boolean {
  return labels !== undefined && Object.hasOwn(labels, label);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function timestamp(value: unknown): Date | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** The highest of a membership's roles. Every membership holds at least `MEMBER`. */
function highestRole(roles: MembershipRoleRaw[] | undefined): GoogleGroupRole {
  const names = new Set((roles ?? []).map(role => role.name));
  if (names.has("OWNER")) return "owner";
  if (names.has("MANAGER")) return "manager";
  return "member";
}

const MEMBER_KINDS: Record<string, GoogleGroupMember["kind"]> = {
  USER: "user", GROUP: "group", SERVICE_ACCOUNT: "serviceAccount",
};

function groupInfo(fields: {
  name?: unknown; key?: EntityKeyRaw; aliases?: EntityKeyRaw[]; displayName?: unknown;
  description?: unknown; createTime?: unknown; labels?: Labels;
}): GoogleGroupInfo {
  const id = validateGroupName(fields.name);
  const key = text(fields.key?.id);
  if (key === undefined) throw new Error("Cloud Identity returned a group with no address.");
  const email = normalizeEmail(key);
  const description = text(fields.description);
  const createdAt = timestamp(fields.createTime);
  return {
    id,
    email,
    ...(fields.aliases !== undefined ? {
      aliases: fields.aliases.flatMap(alias => typeof alias.id === "string" ? [alias.id.toLowerCase()] : []),
    } : {}),
    name: text(fields.displayName) ?? email,
    ...(description ? { description } : {}),
    url: groupPageUrl(email),
    security: hasLabel(fields.labels, SECURITY_LABEL),
    dynamic: hasLabel(fields.labels, DYNAMIC_LABEL),
    locked: hasLabel(fields.labels, LOCKED_LABEL),
    ...(createdAt ? { createdAt } : {}),
  };
}

function groupFromRaw(raw: GroupRaw): GoogleGroupInfo {
  return groupInfo({
    name: raw.name, key: raw.groupKey, aliases: raw.additionalGroupKeys ?? [],
    displayName: raw.displayName, description: raw.description, createTime: raw.createTime,
    labels: raw.labels,
  });
}

/**
 * A membership as the agent sees it. One keyed by a namespace rather than an address belongs to a
 * group synced from another directory, and has no address to report. Only addresses are
 * lowercased: an `other` member, such as a shared drive, is keyed by Google's own ID.
 */
function memberFromRaw(raw: MembershipRaw): GoogleGroupMember[] {
  const key = raw.preferredMemberKey;
  const id = text(key?.id);
  if (id === undefined || key?.namespace) return [];
  const kind = MEMBER_KINDS[typeof raw.type === "string" ? raw.type : ""] ?? "other";
  const addedAt = timestamp(raw.createTime);
  return [{
    email: kind === "other" ? id : id.toLowerCase(),
    kind,
    role: highestRole(raw.roles),
    ...(addedAt ? { addedAt } : {}),
  }];
}

function page<T>(items: T[], nextPageToken: unknown): CursorPage<T> {
  return { items, ...(typeof nextPageToken === "string" && nextPageToken ? { nextPageToken } : {}) };
}

function groupAddress(value: unknown): string {
  const address = typeof value === "string" ? value.toLowerCase() : "";
  validateGroupMemberAddress(address);
  return address;
}

// Google's v1 errors carry the reason in `details`. The message may quote the request, so only the
// reason is kept.
async function errorReason(response: Response): Promise<string | undefined> {
  try {
    const text = await response.text();
    if (text.length > MAX_ERROR_BODY_BYTES) return undefined;
    const body = JSON.parse(text) as {error?: {details?: Array<{reason?: unknown}>}};
    const reason = body.error?.details?.find(detail => typeof detail.reason === "string")?.reason;
    return typeof reason === "string" && /^[A-Z_]{1,64}$/.test(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
}
