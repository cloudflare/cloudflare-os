// The Google Group connection: one group, shared with its direct members.
//
// Both Durable Object classes that serve a Google Group connection run this, over the same facet
// storage: `GmailGatekeeperImpl`, which served every Google Group connection made before the group
// had a class of its own, and `GoogleGroupGatekeeperImpl`. A connection keeps the class it was
// created with, so the older ones are still served by the Gmail class, which hands them here.
//
// What a connection reads, and what each read reports for observers to be checked against:
//   - The group's details and direct members (groups-directory.ts): `groups/group/<id>` and
//     `groups/members/<id>`, which an observer may read when their own account can see the group,
//     and list its members.
//   - The mail sent to it, unless the connection's URL leaves mail out, read live from the
//     owner's mailbox (gmail-group.ts, `plans/gmail-group-sharing.md`): `gmail/group/<id>`, which
//     an observer may read when their own account is a direct member.
//   - The events it is invited to, when the URL includes them, read from the owner's calendar
//     (google-group-calendar.ts), only those the owner organized: `groups/member/<id>` and each
//     event's `calendar/event/<iCalUID>`, so a direct member may read one only when their own
//     calendar holds it.
//   - The Drive files shared with it, when the URL includes those, read from the owner's Drive
//     (google-group-drive.ts): `groups/member/<id>` and each file's `drive/file/<fileId>`, with
//     `drive/content/<fileId>` for its content, so a direct member may read one only when Drive lets
//     their own account see it, or download it.

import {RpcStub} from "cloudflare:workers";
import {validateRpc} from "capnweb-validate";
import {parseSubresourceId} from "@gadgets/gatekeeper-kit/subresource-ids";
import type {
  ApprovalQueue, GatekeeperUserVerifier, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type {AccountPin} from "./account-pin";
import {GoogleCalendarApi} from "./calendar-api";
import {CloudIdentityApi, CloudIdentityApiError, type CloudIdentityGroup} from "./cloud-identity-api";
import type {RpcCursor} from "./shared-approval-queue";
import {GMAIL_PDF, pdfConverter, type PdfConverter} from "./drive-pdf";
import {DRIVE_SUBRESOURCE_NAMESPACE, parseFileSubresource} from "./file-subresources";
import {GmailApi, type GmailAttachmentSnapshot} from "./google-api";
import {verifyGoogleSubresourceAccess} from "./google-verifier-types";
import {listGroupEvents, parseCalendarEventSubresource, type GroupCalendarContext} from "./google-group-calendar";
import {
  exportGroupFile, getGroupFile, listGroupFiles, readGroupFile, type GroupDriveContext,
} from "./google-group-drive";
import type {
  GoogleGroupSession, GroupCalendarEvent, GroupCalendarListOptions, GroupDriveContent,
  GroupDriveExportFormat, GroupDriveFile, GroupDriveListOptions,
} from "./google-group-types";
import {DriveApi} from "./drive-api";
import {
  GmailGroupGone, GmailGroupHookDelivery, GmailGroupSessionImpl, GmailGroupState, type GmailGroupContext,
  type GmailGroupReadContext,
} from "./gmail-group";
import type {GmailHookDelivery, GmailHookParams, GmailMessageHookTarget} from "./gmail-hooks";
import {
  GMAIL_SUBRESOURCE_NAMESPACE, gmailGroupSubresourceId, parseGmailSubresource,
} from "./gmail-subresources";
import {
  GoogleGroupImpl, GROUPS_SUBRESOURCE_NAMESPACE, groupsSubresourceId, parseGroupsSubresource,
} from "./groups-directory";
import type {Cursor, GoogleGroupInfo, GoogleGroupMember} from "./groups-types";
import {gmailHooksConfigured, type PushHooksEnv} from "./pubsub-push";
import {groupResourceUrl} from "./resources";
import {ApprovalQueueRpcTarget, SharedApprovalQueue} from "./shared-approval-queue";
import {
  GMAIL_TYPES_MODULE_PREFIX, GOOGLE_GROUP_TYPES_MODULE_PREFIX, GROUPS_TYPES_MODULE_PREFIX, reachedDeclarations,
  stripTypeModulePrefix,
} from "./type-bundle";
import type {
  EmailAddress, GmailAttachment, GmailGroupThreadEntry,
} from "./types";
import GOOGLE_GROUP_TYPES_CODE from "./google-group-types.txt";
import GROUPS_TYPES_CODE from "./groups-types.txt";
import TYPES_CODE from "./types.txt";

type Env = Cloudflare.Env & PushHooksEnv;

/** How long a group binding's session reads on before asking again whether the group's addresses still stand. */
const GROUP_REVALIDATE_MS = 5_000;

const NO_MAIL =
  "This Google Group connection leaves out the group's mail. Connect the group again with its mail to read it.";
const NO_CALENDAR =
  "This Google Group connection leaves out the group's events. Connect the group again with its calendar to read them.";
const NO_DRIVE =
  "This Google Group connection leaves out the group's Drive files. Connect the group again with its Drive to read them.";

let googleGroupTypesCode: string | undefined;

/** A Google Group connection's declarations: Gmail's, for the group's mail, then the group's own. */
function getGoogleGroupTypesCode(): string {
  // Only what this binding's session and hook reach: not the mailbox API the Gmail declarations
  // also hold, nor the whole-account Groups session.
  return googleGroupTypesCode ??= 'import type { RpcStub, RpcTarget } from "cloudflare:workers";\n\n' +
    reachedDeclarations([
      stripTypeModulePrefix(TYPES_CODE, GMAIL_TYPES_MODULE_PREFIX),
      stripTypeModulePrefix(GROUPS_TYPES_CODE, GROUPS_TYPES_MODULE_PREFIX),
      stripTypeModulePrefix(GOOGLE_GROUP_TYPES_CODE, GOOGLE_GROUP_TYPES_MODULE_PREFIX),
    ], ["GoogleGroupSession", "GmailGroupMessageHook"]);
}

/** What an attachment capability needs of the binding: the queue its reads report through, and PDF conversion. */
export type GmailAttachmentContext = {approvalQueue: SharedApprovalQueue; convertPdf: PdfConverter | undefined};

/**
 * Makes the capability for one attachment of a message the group's members may see, reading its
 * bytes with `read` or as a stream with `open`. Supplied by the Gmail class, whose attachments
 * these are.
 */
export type GmailAttachmentFactory = (
  ctx: GmailAttachmentContext, snapshot: GmailAttachmentSnapshot, read: () => Promise<ArrayBuffer>,
  open: () => Promise<ReadableStream<Uint8Array>>,
) => GmailAttachment & Disposable;

/** What a Google Group connection includes beyond the group's details and members, as its URL says. */
export type GoogleGroupParts = {
  /** The group's mail. */
  mail: boolean;
  /** With `mail`: the group takes mail from outside its domain (see gmail-group-admission.ts). */
  outsideSenders: boolean;
  /** The events the group is invited to. */
  calendar: boolean;
  /** The Drive files shared with the group. */
  drive: boolean;
};

/** What the Durable Object serving a Google Group connection gives it. */
export type GoogleGroupHost = {
  ctx: DurableObjectState;
  env: Env;
  userObjectId: string;
  /** The connected account, pinned under the keys a Gmail binding uses. */
  account: AccountPin;
  attachment: GmailAttachmentFactory;
  /** The group's main address, lowercase, as the connection's URL names it. */
  groupAddress: string;
  parts: GoogleGroupParts;
  /** What the binding is called by default: the Gmail class keeps the name its connections had. */
  suggestedBindingName: string;
};

/** What a Google Group session reads beyond the group's details and members, for the parts it includes. */
type GoogleGroupSessionParts = {
  mail?: GmailGroupSessionImpl;
  calendar?: GroupCalendarContext;
  drive?: GroupDriveContext;
};

/**
 * A Google Group connection's session: the group's details and members, and what else the
 * connection includes. Holds the session's own queue, which the group's details, its events and
 * its files are read through, each reporting what it depends on.
 */
@validateRpc()
export class GoogleGroupSessionImpl extends ApprovalQueueRpcTarget implements GoogleGroupSession {
  #group: GoogleGroupImpl;
  #parts: GoogleGroupSessionParts;

  constructor(queue: SharedApprovalQueue, group: GoogleGroupImpl, parts: GoogleGroupSessionParts) {
    super(queue);
    this.#group = group;
    this.#parts = parts;
  }

  #requireMail(): GmailGroupSessionImpl {
    if (!this.#parts.mail) throw new Error(NO_MAIL);
    return this.#parts.mail;
  }

  getInfo(): Promise<GoogleGroupInfo> {
    return this.#group.getInfo();
  }

  listMembers(): Promise<Cursor<GoogleGroupMember>> {
    return this.#group.listMembers();
  }

  findMember(email: string): Promise<GoogleGroupMember | null> {
    return this.#group.findMember(email);
  }

  async getGroupAddress(): Promise<EmailAddress> {
    return await this.#requireMail().getGroupAddress();
  }

  async listThreads(): Promise<RpcCursor<GmailGroupThreadEntry>> {
    return await this.#requireMail().listThreads();
  }

  async searchThreads(query: string): Promise<RpcCursor<GmailGroupThreadEntry>> {
    return await this.#requireMail().searchThreads(query);
  }

  async getThread(id: string): ReturnType<GmailGroupSessionImpl["getThread"]> {
    return await this.#requireMail().getThread(id);
  }

  async getMessage(id: string): ReturnType<GmailGroupSessionImpl["getMessage"]> {
    return await this.#requireMail().getMessage(id);
  }

  async subscribeNewMessages(hook: RpcStub<GmailMessageHookTarget>): Promise<void> {
    await this.#requireMail().subscribeNewMessages(hook);
  }

  async listEvents(options: GroupCalendarListOptions): Promise<GroupCalendarEvent[]> {
    if (!this.#parts.calendar) throw new Error(NO_CALENDAR);
    return await listGroupEvents(this.#parts.calendar, options);
  }

  #requireDrive(): GroupDriveContext {
    if (!this.#parts.drive) throw new Error(NO_DRIVE);
    return this.#parts.drive;
  }

  async listFiles(options?: GroupDriveListOptions): Promise<Cursor<GroupDriveFile>> {
    return listGroupFiles(this.#requireDrive(), options);
  }

  async getFile(id: string): Promise<GroupDriveFile> {
    return await getGroupFile(this.#requireDrive(), id);
  }

  async readFile(id: string): Promise<GroupDriveContent> {
    return await readGroupFile(this.#requireDrive(), id);
  }

  async exportFile(id: string, format: GroupDriveExportFormat): Promise<GroupDriveContent> {
    return await exportGroupFile(this.#requireDrive(), id, format);
  }

  [Symbol.dispose](): void {
    this.#group[Symbol.dispose]();
    this.#parts.mail?.[Symbol.dispose]();
    super[Symbol.dispose]();
  }
}

/** One Google Group connection, run inside the Durable Object that serves it. */
export class GoogleGroupBinding {
  #host: GoogleGroupHost;

  constructor(host: GoogleGroupHost) {
    this.#host = host;
  }

  describe(): ResourceDescription {
    const {groupAddress: address, parts} = this.#host;
    const url = groupResourceUrl(address, {
      ...(parts.mail ? {} : {mail: false as const}),
      ...(parts.mail && parts.outsideSenders ? {outsideSenders: true as const} : {}),
      ...(parts.calendar ? {calendar: true as const} : {}),
      ...(parts.drive ? {drive: true as const} : {}),
    });
    const included = [
      ...(parts.mail ? [`the mail sent to it${parts.outsideSenders ? ", from outside the organization included" : ""}`] : []),
      ...(parts.calendar ? ["the events it's invited to"] : []),
      ...(parts.drive ? ["the Drive files shared with it"] : []),
    ];
    return {
      url,
      title: `Google Group: ${address}`,
      snippet: `The details and members of ${address}${included.map(part => `, ${part}`).join("")}, ` +
        "readable by the group's members",
      suggestedBindingName: this.#host.suggestedBindingName,
      tsType: "GoogleGroupSession",
      ...(parts.mail ? {hookTsType: "GmailGroupMessageHook"} : {}),
    };
  }

  getTypeScriptTypes(): string {
    return getGoogleGroupTypesCode();
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<GoogleGroupSessionImpl> {
    const read = await this.#groupReadContext();
    const {parts} = this.#host;
    // Every read but the mail's goes through this queue, each reporting what it depends on.
    const queue = new SharedApprovalQueue(approvalQueue.dup());
    const group = new GoogleGroupImpl(
      {api: new CloudIdentityApi(this.#token), queue}, {id: read.group.name, email: read.group.address});
    const membership = groupsSubresourceId({kind: "groupsMember", groupName: read.group.name});
    return new GoogleGroupSessionImpl(queue, group, {
      ...(parts.mail ? {mail: new GmailGroupSessionImpl(this.#groupContext(read, approvalQueue))} : {}),
      ...(parts.calendar ? {calendar: {
        calendar: new GoogleCalendarApi(this.#token), queue, group: read.group, revalidate: read.revalidate, membership,
      }} : {}),
      ...(parts.drive ? {drive: {
        drive: new DriveApi(this.#token), queue, group: read.group, revalidate: read.revalidate, membership,
      }} : {}),
    });
  }

  restore(params: GmailHookParams): GmailHookDelivery {
    if (!this.#host.parts.mail) throw new TypeError(NO_MAIL);
    if (params.threadId !== undefined) throw new TypeError("A group binding has no thread hooks.");
    return new GmailGroupHookDelivery(
      () => this.#groupReadContext(), () => this.#pinnedGroupReadContext(),
      (read, approvalQueue) => this.#groupContext(read, approvalQueue));
  }

  /**
   * Checks the subresources a Google Group connection's reads report (see the top of this file),
   * failing the whole call for any other ID: one of another group, or of a part the connection
   * doesn't include. Each observer's UserAccount answers whether their own account is a direct
   * member of the group, can see it or list its members, holds one of its events on their own
   * calendar, or can see or download one of its files in Drive (see
   * UserAccount.checkSubresourceAccess).
   */
  async verifyObserverAccess(
      observers: {id: string; verifier: Fetcher<GatekeeperUserVerifier>}[],
      subresources: string[]): Promise<{allowedObserverIds: string[]}> {
    if (subresources.length > 0) {
      const group = await this.#pinnedGroupName();
      for (const id of subresources) {
        if (!this.#reports(id, group)) throw new Error("Not a subresource this Google Group connection reports.");
      }
    }
    return verifyGoogleSubresourceAccess(observers, subresources);
  }

  /** Whether this connection's reads report `id` for its group, named `group`, with the parts it includes. */
  #reports(id: string, group: string): boolean {
    const {mail, calendar, drive} = this.#host.parts;
    const {namespace} = parseSubresourceId(id);
    if (namespace === GMAIL_SUBRESOURCE_NAMESPACE) {
      const parsed = parseGmailSubresource(id);
      return mail && parsed.kind === "gmailGroup" && parsed.groupName === group;
    }
    // Each event a Calendar read returns, and each file a Drive read returns.
    if (namespace === "calendar") return calendar && parseCalendarEventSubresource(id) !== undefined;
    if (namespace === DRIVE_SUBRESOURCE_NAMESPACE) {
      const {kind} = parseFileSubresource(id);
      return drive && (kind === "file" || kind === "content");
    }
    if (namespace !== GROUPS_SUBRESOURCE_NAMESPACE) return false;
    const parsed = parseGroupsSubresource(id);
    switch (parsed.kind) {
      case "groupsGroup":
      case "groupsMembers":
        return parsed.groupName === group;
      // What the group's Calendar and Drive reads report beside their events and files.
      case "groupsMember":
        return (calendar || drive) && parsed.groupName === group;
      case "groupsUser":
        return false;
    }
  }

  /** The connected group's resource name: as pinned, or resolved (and pinned) when no read has yet. */
  async #pinnedGroupName(): Promise<string> {
    return new GmailGroupState(this.#host.ctx.storage).pinnedGroup?.name ?? (await this.#groupReadContext()).group.name;
  }

  #token = (opts?: Parameters<AccountPin["getAccessToken"]>[0]) => this.#host.account.getAccessToken(opts);

  /**
   * The group, as Cloud Identity names it now. Pinned by its resource name on first use, so a group
   * deleted and recreated at the same address is refused rather than taken for the original.
   */
  async #groupReadContext(): Promise<GmailGroupReadContext> {
    const address = this.#host.groupAddress;
    const {email: selfEmail} = await this.#host.account.getAccount();
    const identity = new CloudIdentityApi(this.#token);
    const state = new GmailGroupState(this.#host.ctx.storage);
    const pinned = state.pinnedGroup;
    let group: CloudIdentityGroup;
    try {
      group = pinned ? await identity.getGroup(pinned.name) : await identity.lookupGroup(address);
    } catch (error) {
      // A connection whose account has since withdrawn the Google Group grant.
      if (error instanceof CloudIdentityApiError && error.reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT") {
        throw new Error("This account no longer lets this app see its groups. Connect the group again.", {cause: error});
      }
      // The pinned group's own name answers 404 only once the group is deleted. Remembered, so
      // hook screening stops taking the owner's mail for its.
      if (pinned && error instanceof CloudIdentityApiError && error.status === 404) {
        state.markGone();
        throw new GmailGroupGone();
      }
      throw error;
    }
    if (group.address !== address) {
      throw new Error("The connected Google Group now answers at another address. Connect it again.");
    }
    // Kept current for hook screening, which reads the group from here.
    state.pinGroup(group);
    let checked = Date.now();
    const revalidate = async (force = false) => {
      if (!force && Date.now() - checked < GROUP_REVALIDATE_MS) return;
      const now = await identity.getGroup(group.name);
      if (now.address !== group.address || now.aliases.toSorted().join() !== group.aliases.toSorted().join()) {
        throw new Error("The connected Google Group's addresses have changed. Start again.");
      }
      checked = Date.now();
    };
    return {api: new GmailApi(selfEmail, this.#token), group: this.#bound(group), revalidate};
  }

  /**
   * The group as {@link #groupReadContext} last resolved it and the mailbox as
   * `AccountPin.getAccount()` last verified it, with no Google request. For screening, which
   * `deliver` re-checks in full.
   */
  async #pinnedGroupReadContext(): Promise<GmailGroupReadContext> {
    const state = new GmailGroupState(this.#host.ctx.storage);
    if (state.gone) throw new GmailGroupGone();
    const group = state.pinnedGroup;
    const selfEmail = this.#host.account.lastEmail;
    if (!group || !selfEmail) return await this.#groupReadContext();
    return {
      api: new GmailApi(selfEmail, this.#token), group: this.#bound(group),
      // Screening decides only whether to start a firing; the delivery resolves the group again.
      revalidate: async () => {},
    };
  }

  /** `group` with what this binding's own URL says of it. */
  #bound(group: CloudIdentityGroup): GmailGroupReadContext["group"] {
    return {...group, outsideSenders: this.#host.parts.outsideSenders};
  }

  #groupContext(read: GmailGroupReadContext, approvalQueue: RpcStub<ApprovalQueue>): GmailGroupContext {
    const attachments: GmailAttachmentContext = {
      approvalQueue: new SharedApprovalQueue(approvalQueue.dup(), [gmailGroupSubresourceId(read.group.name)]),
      convertPdf: pdfConverter(this.#host.env, GMAIL_PDF),
    };
    const ctx: GmailGroupContext = {
      ...read,
      approvalQueue: attachments.approvalQueue,
      subscribe: hook => this.#groupSubscribe(ctx, hook),
      attachment: (snapshot, readmit) => this.#host.attachment(
        attachments, snapshot,
        async () => {
          await readmit();
          return await read.api.getAttachmentContent(snapshot);
        },
        async () => {
          await readmit();
          return await read.api.openAttachmentContent(snapshot);
        }),
    };
    return ctx;
  }

  async #groupSubscribe(ctx: GmailGroupContext, hook: RpcStub<GmailMessageHookTarget>): Promise<void> {
    if (!gmailHooksConfigured(this.#host.env)) throw new Error("Gmail hooks are not configured on this deployment.");
    const {emailAddress} = await ctx.api.getProfile();
    using delivery: RpcStub<GmailHookDelivery> = await this.#host.ctx.restore({});
    const controller = this.#host.ctx.exports.GmailHookController({props: {
      key: crypto.randomUUID(),
      mailbox: emailAddress.toLowerCase(),
      userObjectId: this.#host.userObjectId,
      screened: true,
      delivery,
    }});
    await ctx.approvalQueue.bindHook(controller, hook, {
      title: `Watch for new ${ctx.group.address} mail`,
      description: `Call this hook with each new message sent to ${ctx.group.address}, letting it ` +
        "read that message.",
    });
  }
}
