// The Google Group connection: one group, shared with its direct members.
//
// Both Durable Object classes that serve a Google Group connection run this, over the same facet
// storage: `GmailGatekeeperImpl`, which served every Google Group connection made before the group
// had a class of its own, and `GoogleGroupGatekeeperImpl`. A connection keeps the class it was
// created with, so the older ones are still served by the Gmail class, which hands them here.
//
// The group's mail is read live from the owner's mailbox (see gmail-group.ts and
// `plans/gmail-group-sharing.md`).

import {RpcStub} from "cloudflare:workers";
import type {
  ApprovalQueue, GatekeeperUserVerifier, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type {AccountPin} from "./account-pin";
import {CloudIdentityApi, CloudIdentityApiError, type CloudIdentityGroup} from "./cloud-identity-api";
import {GMAIL_PDF, pdfConverter, type PdfConverter} from "./drive-pdf";
import {GmailApi, type GmailAttachmentSnapshot} from "./google-api";
import {verifyGoogleSubresourceAccess} from "./google-verifier-types";
import {
  GmailGroupGone, GmailGroupHookDelivery, GmailGroupSessionImpl, GmailGroupState, type GmailGroupContext,
  type GmailGroupReadContext,
} from "./gmail-group";
import type {GmailHookDelivery, GmailHookParams, GmailMessageHookTarget} from "./gmail-hooks";
import {gmailGroupSubresourceId, parseGmailSubresource} from "./gmail-subresources";
import {gmailHooksConfigured, type PushHooksEnv} from "./pubsub-push";
import {groupResourceUrl} from "./resources";
import {SharedApprovalQueue} from "./shared-approval-queue";
import type {GmailAttachment} from "./types";
import TYPES_CODE from "./types.txt";

type Env = Cloudflare.Env & PushHooksEnv;

/** How long a group binding's session reads on before asking again whether the group's addresses still stand. */
const GROUP_REVALIDATE_MS = 5_000;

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
  /** Whether the connection takes the group to receive mail from outside its domain. */
  outsideSenders: boolean;
};

/** One Google Group connection, run inside the Durable Object that serves it. */
export class GoogleGroupBinding {
  #host: GoogleGroupHost;

  constructor(host: GoogleGroupHost) {
    this.#host = host;
  }

  describe(): ResourceDescription {
    const {groupAddress: address, outsideSenders: outside} = this.#host;
    return {
      url: groupResourceUrl(address, outside),
      title: `Google Group: ${address}`,
      snippet: `Mail addressed to ${address}${outside ? ", from outside the organization included" : ""}, ` +
        "readable by the group's members",
      suggestedBindingName: "GMAIL_GROUP",
      tsType: "GmailGroupSession",
      hookTsType: "GmailGroupMessageHook",
    };
  }

  getTypeScriptTypes(): string {
    return TYPES_CODE;
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<GmailGroupSessionImpl> {
    return new GmailGroupSessionImpl(this.#groupContext(await this.#groupReadContext(), approvalQueue));
  }

  restore(params: GmailHookParams): GmailHookDelivery {
    if (params.threadId !== undefined) throw new TypeError("A group binding has no thread hooks.");
    return new GmailGroupHookDelivery(
      () => this.#groupReadContext(), () => this.#pinnedGroupReadContext(),
      (read, approvalQueue) => this.#groupContext(read, approvalQueue));
  }

  /**
   * Checks the subresource every read reports, `gmail/group/<groupId>`, failing the whole call for
   * any other ID. An observer is allowed only when their own account is a direct member of that
   * group, as their UserAccount answers (see UserAccount.checkSubresourceAccess).
   */
  async verifyObserverAccess(
      observers: {id: string; verifier: Fetcher<GatekeeperUserVerifier>}[],
      subresources: string[]): Promise<{allowedObserverIds: string[]}> {
    for (const id of subresources) {
      if (parseGmailSubresource(id).kind !== "gmailGroup") {
        throw new Error("Not a subresource this Gmail binding reports.");
      }
    }
    return verifyGoogleSubresourceAccess(observers, subresources);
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
    return {...group, outsideSenders: this.#host.outsideSenders};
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
