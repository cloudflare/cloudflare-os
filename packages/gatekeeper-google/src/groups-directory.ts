// What both Groups connections share: the subresource IDs their reads report, and the capability
// for one group's details and direct members.
//
// The whole-account Google Groups connection (groups.ts) hands one out for each group it finds,
// and a Google Group connection (google-group.ts) for its own group.

import { codeSpan, plainInline } from "@gadgets/gatekeeper-kit/action-description";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import { validateRpc } from "capnweb-validate";
import {
  GROUP_NAME_PREFIX, isCloudIdentityDisabled, isGroupRefusal, normalizeEmail, validateDomain, validateGroupName,
  type CloudIdentityApi,
} from "./cloud-identity-api";
import { CursorPager, type CursorPagerOptions } from "./cursor";
import type { Cursor, GoogleGroup, GoogleGroupInfo, GoogleGroupMember } from "./groups-types";
import { ApprovalQueueRpcTarget, RpcCursor, type SharedApprovalQueue } from "./shared-approval-queue";

/** The namespace of the subresource IDs Groups reads report. */
export const GROUPS_SUBRESOURCE_NAMESPACE = "groups";

/**
 * What a Groups read can depend on (see groupsSubresourceId): a group's details, which Google shows
 * whoever can see the group; its member list, which a group can show its members or managers
 * alone; membership of it, which is what the group's events and files are shared on; the domain of
 * a group's address, whose people alone Drive is taken to share the group's files with; or the
 * connected account, which only that same Google account can read.
 */
export type GroupsSubresource =
  | { kind: "groupsGroup"; groupName: string }
  | { kind: "groupsMembers"; groupName: string }
  | { kind: "groupsMember"; groupName: string }
  | { kind: "groupsDomain"; domain: string }
  | { kind: "groupsUser"; subject: string };

/** The fragment each group kind of {@link GroupsSubresource} is written with. */
const GROUP_FRAGMENTS = { groupsGroup: "group", groupsMembers: "members", groupsMember: "member" } as const;

/**
 * The subresource ID a read reports for what it depends on: `groups/group/<groupId>` for a group's
 * details, `groups/members/<groupId>` for its member list and `groups/member/<groupId>` for what
 * its direct members are shared, naming the group by its Cloud Identity resource name
 * (`groups/<groupId>`), which no other group ever takes; `groups/domain/<domain>` for an email
 * domain, which an account is in when Google verified an address of it there; and
 * `groups/user/<sub>` for the connected account, named by its Google account's stable subject.
 */
export function groupsSubresourceId(resource: GroupsSubresource): string {
  const fragment = resource.kind === "groupsUser"
    ? { name: "user", id: resource.subject }
    : resource.kind === "groupsDomain"
      ? { name: "domain", id: validateDomain(resource.domain) }
      : {
        name: GROUP_FRAGMENTS[resource.kind],
        id: validateGroupName(resource.groupName).slice(GROUP_NAME_PREFIX.length),
      };
  return formatSubresourceId({ namespace: GROUPS_SUBRESOURCE_NAMESPACE, fragments: [fragment] });
}

/** What a {@link groupsSubresourceId} ID names; throws for any other ID. */
export function parseGroupsSubresource(id: string): GroupsSubresource {
  const { namespace, fragments } = parseSubresourceId(id);
  if (namespace === GROUPS_SUBRESOURCE_NAMESPACE && fragments.length === 1) {
    const [{ name, id: value }] = fragments;
    if (name === "user") return { kind: "groupsUser", subject: value };
    if (name === "domain") return { kind: "groupsDomain", domain: validateDomain(value) };
    for (const [kind, fragment] of Object.entries(GROUP_FRAGMENTS)) {
      if (name === fragment) {
        return {
          kind: kind as keyof typeof GROUP_FRAGMENTS,
          groupName: validateGroupName(GROUP_NAME_PREFIX + value),
        };
      }
    }
  }
  throw new Error("Not a Google Groups subresource ID.");
}

/** What a group capability reads with: Cloud Identity as the connected account, and its queue. */
export type GroupReadContext = {
  api: CloudIdentityApi;
  queue: SharedApprovalQueue;
};

/** A group as reads address it, by resource name, and as observations name it, by address. */
export type GroupRef = { id: string; email: string };

/**
 * Authorize a read, reporting as subresources what it depends on (see groupsSubresourceId). Every
 * Groups read authorizes through here, so none can leave them out.
 */
export async function observe(
  ctx: { queue: SharedApprovalQueue }, title: string, description: string, subresources: string[],
): Promise<void> {
  await ctx.queue.authorizeObservation({ title, description, subresources });
}

export function groupLabel(info: GoogleGroupInfo): string {
  return info.name === info.email
    ? codeSpan(info.email) : `"${plainInline(info.name)}" (${codeSpan(info.email)})`;
}

/**
 * How a member read names its group. The ID is what was read: a connection's address is the one
 * it was connected with, which may since have moved to another group.
 */
function refLabel(group: GroupRef): string {
  return `${codeSpan(group.email)} (${codeSpan(group.id)})`;
}

/**
 * A failed read, explained where the cause is known. Google refuses a group that does not exist and
 * one this account cannot see alike, so `refused` names both.
 */
export function explained(error: unknown, refused?: string): unknown {
  if (isCloudIdentityDisabled(error)) {
    return new Error(
      "The Cloud Identity API, which Google Groups needs, is not enabled in this deployment's " +
      "Google Cloud project.", { cause: error });
  }
  if (refused === undefined || !isGroupRefusal(error)) return error;
  return new Error(refused, { cause: error });
}

export function cannotSeeGroup(error: unknown, group: string): unknown {
  return explained(error, `No Google Group ${group} exists that this account can see.`);
}

function cannotSeeMembers(error: unknown, group: string): unknown {
  return explained(error, `This account cannot see the members of the Google Group ${group}.`);
}

export function groupsCursor<Item, Entry>(
  ctx: { queue: SharedApprovalQueue }, options: Omit<CursorPagerOptions<Item, Entry>, "provider">,
): Cursor<Entry> {
  return new RpcCursor(new CursorPager({ provider: "Google Groups", ...options }), ctx.queue);
}

/**
 * One group's details and direct members. Its reads report the group (`groups/group/<id>`) and its
 * member list (`groups/members/<id>`): who may see either is up to the group, per person.
 */
@validateRpc()
export class GoogleGroupImpl extends ApprovalQueueRpcTarget implements GoogleGroup {
  #ctx: GroupReadContext;
  #group: GroupRef;

  constructor(ctx: GroupReadContext, group: GroupRef) {
    super(ctx.queue);
    this.#ctx = ctx;
    this.#group = group;
  }

  /** What a read of the group's details depends on. */
  #details(): string[] {
    return [groupsSubresourceId({ kind: "groupsGroup", groupName: this.#group.id })];
  }

  /** What a read of the group's members depends on. */
  #members(): string[] {
    return [groupsSubresourceId({ kind: "groupsMembers", groupName: this.#group.id })];
  }

  async getInfo(): Promise<GoogleGroupInfo> {
    const { id, email } = this.#group;
    const { info } = await this.#ctx.api.readGroup(id).catch((error: unknown) => {
      throw cannotSeeGroup(error, email);
    });
    await observe(this.#ctx, "Read a Google Group",
      `Read the name, addresses, description and type of ${groupLabel(info)}.`, this.#details());
    return info;
  }

  async listMembers(): Promise<Cursor<GoogleGroupMember>> {
    const { id, email } = this.#group;
    return groupsCursor<GoogleGroupMember, GoogleGroupMember>(this.#ctx, {
      fetchPage: pageToken => this.#ctx.api.listMembers(id, pageToken).catch((error: unknown) => {
        throw cannotSeeMembers(error, email);
      }),
      buildEntries: async members => members,
      authorize: members => observe(this.#ctx, "List Google Group members",
        `Read the addresses and roles of ${members.length} direct member(s) of ` +
        `${refLabel(this.#group)}.`, this.#members()),
    });
  }

  async findMember(email: string): Promise<GoogleGroupMember | null> {
    const address = normalizeEmail(email);
    const { id, email: group } = this.#group;
    const member = await this.#ctx.api.findMember(id, address).catch((error: unknown) => {
      throw cannotSeeMembers(error, group);
    });
    const label = refLabel(this.#group);
    await observe(this.#ctx, "Look up a Google Group member", member
      ? `Found that ${codeSpan(address)} is a direct ${member.role} of ${label}.`
      : `Found that ${codeSpan(address)} is not a direct member of ${label}.`, this.#members());
    return member;
  }
}
