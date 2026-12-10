// The Durable Object class for both Groups connections, distinguished by `props.groupAddress`:
//
//   - One Google Group (`GoogleGroupSession`), served by GoogleGroupBinding (google-group.ts),
//     which the Gmail class also runs for the Google Group connections made before this class.
//   - Every group the connected account can see (`GoogleGroupsSession`). Searches the
//     organization's groups, lists the groups someone directly belongs to, and opens any group the
//     account can see. Google decides who can see a group, and who can see its members, per group
//     and per person: a hidden group shows up only for its members, and a member list can be
//     limited to a group's members or managers. So every read through it, the groups it hands out
//     included, reports the connected account (`groups/user/<sub>`), which only that same Google
//     account can read, and it is never shared.
//
// Nothing here writes, so neither queues actions. Every read authorizes an observation before
// returning anything; the reads made for the connection itself (finding the account's
// organization) return nothing to the caller and are not observations.

import { DurableObject, RpcStub, restore } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import type {
  ActionKind, ApprovalQueue, BranchView, Gatekeeper, GatekeeperUserVerifier, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { AccessTokenCache, type AccessTokenProvider } from "./auth-retry";
import { AccountPin } from "./account-pin";
import {
  CloudIdentityApi, GROUP_NAME_PREFIX, groupAddressFromLink, groupSearchQuery, normalizeEmail,
  validateGroupName, validateSearchText, type GroupMembershipRecord, type GroupSearchField,
} from "./cloud-identity-api";
import { getGoogleAccountProfile, type GoogleAccountProfile } from "./google-api";
import { verifyGoogleSubresourceAccess } from "./google-verifier-types";
import { gmailAttachment } from "./gmail";
import type { GmailHookDelivery, GmailHookParams } from "./gmail-hooks";
import { GoogleGroupBinding, type GoogleGroupSessionImpl } from "./google-group";
import {
  cannotSeeGroup, explained, GoogleGroupImpl, groupLabel, groupsCursor, groupsSubresourceId, observe,
  parseGroupsSubresource, type GroupReadContext,
} from "./groups-directory";
import type {
  Cursor, GoogleGroup, GoogleGroupEntry, GoogleGroupInfo, GoogleGroupMembershipEntry,
  GoogleGroupsSession,
} from "./groups-types";
import type { GoogleGroupSession } from "./google-group-types";
import type { PushHooksEnv } from "./pubsub-push";
import type { GroupConnectionParts } from "./resources";
import { ApprovalQueueRpcTarget, SharedApprovalQueue } from "./shared-approval-queue";
import { GROUPS_TYPES_MODULE_PREFIX, stripTypeModulePrefix } from "./type-bundle";
import GROUPS_TYPES_CODE from "./groups-types.txt";

type Env = Cloudflare.Env & PushHooksEnv;

export type GoogleGroupGatekeeperImplProps = {
  userObjectId: string;
  /** The group's main address, lowercase, for one Google Group; absent for every group the account can see. */
  groupAddress?: string;
} & GroupConnectionParts;

/** Where the account's organization is kept once found, with the account it was found for. */
const CUSTOMER_KEY = "groups:customer";

/** The fields a search matches, in the order their results are returned. */
const SEARCH_FIELDS: readonly GroupSearchField[] = ["display_name", "group_key"];

const READ_ONLY = "Google Groups connections are read-only and queue no changes.";

/** What every capability of a whole-account session shares. */
type GroupsContext = GroupReadContext & {
  /** The connected account's own address. */
  selfEmail(): Promise<string>;
  /** The customer whose groups a search covers: the connected account's organization. */
  customer(): Promise<string>;
};

function disposeGroups(entries: { group: GoogleGroup }[]): void {
  for (let entry of entries) (entry.group as GoogleGroupImpl)[Symbol.dispose]();
}

/**
 * Access tokens from `tokens` for the Google account `subject` alone. Each new one is checked
 * against it before anything uses it, a refresh on a live session included, and one a reconnect
 * issued for another account is refused, as the Chat binding refuses one.
 */
function tokensOf(subject: string, tokens: AccessTokenProvider): AccessTokenProvider {
  let verified: string | undefined;
  return async opts => {
    let token = await tokens(opts);
    if (token === verified) return token;
    let profile = await getGoogleAccountProfile(async retry => {
      if (retry) token = await tokens(retry);
      return token;
    });
    if (profile.sub !== subject) {
      throw new Error("The connected Google account changed since this Google Groups session opened. Open it again.");
    }
    verified = token;
    return token;
  };
}

/**
 * Where a search cursor is: which search it is running and that search's own page token. The
 * token never leaves the gatekeeper.
 */
function parseSearchToken(token: string | undefined): { index: number; providerToken?: string } {
  if (token === undefined) return { index: 0 };
  let colon = token.indexOf(":");
  let index = Number(token.slice(0, colon));
  if (colon < 0 || !Number.isInteger(index) || index < 0 || index >= SEARCH_FIELDS.length) {
    throw new Error("Google Groups search lost its place.");
  }
  let providerToken = token.slice(colon + 1);
  return { index, ...(providerToken ? { providerToken } : {}) };
}

/** Every group the connected account can see. */
@validateRpc()
export class GoogleGroupsSessionImpl extends ApprovalQueueRpcTarget implements GoogleGroupsSession {
  #ctx: GroupsContext;
  /** The connected account's subresource ID, which every read through this session reports. */
  #account: string;

  constructor(ctx: GroupsContext, account: string) {
    super(ctx.queue);
    this.#ctx = ctx;
    this.#account = account;
  }

  #capability(info: GoogleGroupInfo): GoogleGroupImpl {
    return new GoogleGroupImpl(this.#ctx, { id: info.id, email: info.email });
  }

  async searchGroups(query: string): Promise<Cursor<GoogleGroupEntry>> {
    let text = validateSearchText(query);
    let customer = await this.#ctx.customer();
    // Google documents no way to match either field in one query, so the name search runs to the
    // end and then the address search does, skipping the groups the name search already returned.
    let returned = new Set<string>();
    return groupsCursor<GoogleGroupInfo, GoogleGroupEntry>(this.#ctx, {
      fetchPage: async token => {
        let { index, providerToken } = parseSearchToken(token);
        let page = await this.#ctx.api.searchGroups(
          groupSearchQuery(customer, SEARCH_FIELDS[index], text), providerToken,
        ).catch((error: unknown) => {
          throw explained(error);
        });
        let following = page.nextPageToken !== undefined ? `${index}:${page.nextPageToken}`
          : index + 1 < SEARCH_FIELDS.length ? `${index + 1}:` : undefined;
        return { items: page.items, ...(following !== undefined ? { nextPageToken: following } : {}) };
      },
      buildEntries: async groups => groups
        .filter(info => !returned.has(info.id))
        .map(info => ({ info, group: this.#capability(info) })),
      authorize: async entries => {
        await observe(this.#ctx, "Search Google Groups",
          `Read the names, addresses, descriptions and types of ${entries.length} group(s) ` +
          "matching a search of the organization's groups.", [this.#account]);
        // Only once disclosed: a refused page is offered again, and must not be skipped as seen.
        for (let entry of entries) returned.add(entry.info.id);
      },
      disposeEntries: disposeGroups,
    });
  }

  async listGroupsOf(email?: string): Promise<Cursor<GoogleGroupMembershipEntry>> {
    let member = email === undefined ? await this.#ctx.selfEmail() : normalizeEmail(email);
    return groupsCursor<GroupMembershipRecord, GoogleGroupMembershipEntry>(this.#ctx, {
      fetchPage: pageToken => this.#ctx.api.listDirectGroups(member, pageToken).catch((error: unknown) => {
        throw explained(error);
      }),
      buildEntries: async records => records.map(({ info, role }) => ({
        info, role, group: this.#capability(info),
      })),
      // As for a member lookup, the log never says whose groups they were (see GoogleGroupImpl.findMember).
      authorize: entries => observe(this.#ctx, "List the Google Groups someone belongs to",
        `Read ${entries.length} group(s) someone directly belongs to, with their role in each.`, [this.#account]),
      disposeEntries: disposeGroups,
    });
  }

  async getGroup(emailOrId: string): Promise<GoogleGroupEntry> {
    let reference = emailOrId.trim();
    let id: string;
    let shown = reference;
    if (reference.startsWith(GROUP_NAME_PREFIX)) {
      id = validateGroupName(reference);
    } else {
      try {
        shown = groupAddressFromLink(reference) ?? normalizeEmail(reference);
      } catch {
        throw new Error(
          "Expected a group's email address, its ID (groups/...), or a link into it of the form " +
          "https://groups.google.com/a/<domain>/g/<name>.");
      }
      let email = shown;
      id = await this.#ctx.api.lookupGroupName(email).catch((error: unknown) => {
        throw cannotSeeGroup(error, email);
      });
    }
    let { info } = await this.#ctx.api.readGroup(id).catch((error: unknown) => {
      throw cannotSeeGroup(error, shown);
    });
    await observe(this.#ctx, "Open a Google Group",
      `Read the name, addresses, description and type of ${groupLabel(info)}.`, [this.#account]);
    return { info, group: this.#capability(info) };
  }
}

@validateRpc()
export class GoogleGroupGatekeeperImpl
    extends DurableObject<Env, GoogleGroupGatekeeperImplProps>
    implements Gatekeeper<GoogleGroupsSession | GoogleGroupSession> {
  #tokens = new AccessTokenCache(opts => {
    let account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    return account.getAccessToken(opts);
  });
  #groupBinding?: GoogleGroupBinding;

  /** The one Google Group this connection is, or undefined for every group the account can see. */
  #group(): GoogleGroupBinding | undefined {
    let { groupAddress, userObjectId, outsideSenders, mail, calendar, drive } = this.ctx.props;
    if (groupAddress === undefined) return undefined;
    return this.#groupBinding ??= new GoogleGroupBinding({
      ctx: this.ctx, env: this.env, userObjectId, groupAddress,
      account: new AccountPin(this.ctx.storage, opts => this.#tokens.get(opts)),
      attachment: gmailAttachment,
      parts: {
        mail: mail !== false, outsideSenders: outsideSenders === true, calendar: calendar === true,
        drive: drive === true,
      },
      suggestedBindingName: "GOOGLE_GROUP",
    });
  }

  /**
   * The connected account's organization, found once per Google account. A reconnect to a different
   * account finds it again, rather than searching the first account's organization.
   */
  async #customer(api: CloudIdentityApi, profile: () => Promise<GoogleAccountProfile>): Promise<string> {
    let { sub, email } = await profile();
    let cached = this.ctx.storage.kv.get<{ sub: string; customer: string }>(CUSTOMER_KEY);
    if (cached?.sub === sub) return cached.customer;
    if (!email) throw new Error("The connected Google account did not report an email address.");
    let customer = await api.findCustomer(normalizeEmail(email)).catch((error: unknown) => {
      throw explained(error);
    });
    if (customer === null) {
      throw new Error(
        "Could not tell which organization the connected account belongs to, which searching " +
        "needs: the account must belong to a group under its own email domain. listGroupsOf() " +
        "and getGroup() work without that.");
    }
    this.ctx.storage.kv.put(CUSTOMER_KEY, { sub, customer });
    return customer;
  }

  async describe(): Promise<ResourceDescription> {
    let group = this.#group();
    if (group) return group.describe();
    return {
      url: "https://groups.google.com/",
      title: "Google Groups",
      snippet: "Find groups and read their members as the connected account. Read-only.",
      suggestedBindingName: "GOOGLE_GROUPS",
      tsType: "GoogleGroupsSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return this.#group()?.getTypeScriptTypes() ??
      stripTypeModulePrefix(GROUPS_TYPES_CODE, GROUPS_TYPES_MODULE_PREFIX);
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return [];
  }

  /**
   * Read-only, so the branch view, which decides only what pending actions a session sees, is
   * unused. A whole-account session reads only as the Google account it opened as, which is what
   * every read reports: a reconnect to another account fails its reads rather than lending them
   * that account's groups.
   */
  async startSession(
    approvalQueue: RpcStub<ApprovalQueue>, _branch?: BranchView,
  ): Promise<GoogleGroupsSessionImpl | GoogleGroupSessionImpl> {
    let group = this.#group();
    if (group) return await group.startSession(approvalQueue);
    let shared: AccessTokenProvider = opts => this.#tokens.get(opts);
    let { sub } = await getGoogleAccountProfile(shared);
    let tokens = tokensOf(sub, shared);
    let api = new CloudIdentityApi(tokens);
    let profile = () => getGoogleAccountProfile(tokens);
    let account = groupsSubresourceId({ kind: "groupsUser", subject: sub });
    let ctx: GroupsContext = {
      api,
      // Every read reports only the account, the groups it hands out included.
      queue: new SharedApprovalQueue(approvalQueue.dup(), [account]),
      selfEmail: async () => {
        let { email } = await profile();
        if (!email) throw new Error("The connected Google account did not report an email address.");
        return normalizeEmail(email);
      },
      customer: () => this.#customer(api, profile),
    };
    return new GoogleGroupsSessionImpl(ctx, account);
  }

  [restore](params: GmailHookParams): GmailHookDelivery {
    let group = this.#group();
    if (!group) throw new TypeError("A Google Groups account connection has no hooks.");
    return group.restore(params);
  }

  async rejectAction(_actionId: number): Promise<void> {
    throw new Error(READ_ONLY);
  }

  async revertAction(_actionId: number): Promise<void> {
    throw new Error(READ_ONLY);
  }

  /** Every read reports what it depends on, so there is no observer history to export. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /** Observers are checked through verifyObserverAccess() alone, so admission keeps no state. */
  async addObserver(_id: string, _user: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  async removeObserver(_id: string): Promise<void> {}

  /**
   * Checks the subresources this connection's reads report, failing the whole call for any other
   * ID: on one Google Group, what GoogleGroupBinding reports; on every group, only the connected
   * account (`groups/user/<sub>`). Each observer's UserAccount answers, reusing recent answers (see
   * UserAccount.checkSubresourceAccess).
   */
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    let group = this.#group();
    if (group) return await group.verifyObserverAccess(observers, subresources);
    for (let id of subresources) {
      if (parseGroupsSubresource(id).kind !== "groupsUser") {
        throw new Error("Not a subresource this Google Groups connection reports.");
      }
    }
    return verifyGoogleSubresourceAccess(observers, subresources);
  }
}
