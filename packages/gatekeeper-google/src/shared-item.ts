// One item the connected account chose to share, and the people it was for: for now, one email.
//
// The owner picks the email in the connect dialog; the agent never searches the mailbox for it. The
// first time it is opened, who it was for is worked out and kept (gmail-message-audience.ts): the
// Google Groups it is the group's mail for, and the people it was sent to, when who it names can be
// trusted. It never changes after that.
//
// Every read reports one subresource for the item, `item/gmailMessage/<messageId>`, which this
// class checks against what it kept: an observer may read it when their own Google account is the
// owner's, has a verified address the email was sent to, or is a direct member of one of its
// groups. Only the email itself is shown: nothing else of its conversation, and none of the owner's
// own state on it (labels, whether it was read, their Bcc).

import {DurableObject, RpcStub} from "cloudflare:workers";
import {validateRpc} from "capnweb-validate";
import {formatSubresourceId, parseSubresourceId} from "@gadgets/gatekeeper-kit/subresource-ids";
import type {
  ActionKind, ApprovalQueue, BranchView, Gatekeeper, GatekeeperUserVerifier, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {AccessTokenCache} from "./auth-retry";
import {AccountPin} from "./account-pin";
import {CloudIdentityApi} from "./cloud-identity-api";
import {GMAIL_PDF, pdfConverter} from "./drive-pdf";
import {
  enumerateGmailAttachments, GmailApi, GmailApiError, headerValue, parseAddressHeader,
  parseGmailMessageMetadata, type GmailMessageFull,
} from "./google-api";
import type {GoogleVerifierApi} from "./google-verifier-types";
import {gmailAttachment} from "./gmail";
import {audienceHeaders, messageAudience, type MessageAudience} from "./gmail-message-audience";
import {
  gmailAddressSubresourceId, gmailGroupSubresourceId, gmailUserSubresourceId,
} from "./gmail-subresources";
import type {GmailAttachmentContext} from "./google-group";
import {mapWithConcurrency, DEFAULT_CONCURRENCY} from "./observers";
import type {PushHooksEnv} from "./pubsub-push";
import {gmailMessageResourceUrl} from "./resources";
import {ApprovalQueueRpcTarget, SharedApprovalQueue} from "./shared-approval-queue";
import type {
  EmailContent, GmailAttachmentEntry, GmailSharedMessage, GmailSharedMessageInfo,
} from "./types";
import TYPES_CODE from "./types.txt";

type Env = Cloudflare.Env & PushHooksEnv;

export type SharedItemGatekeeperImplProps = {
  userObjectId: string;
  /** The shared email's Gmail message ID. */
  messageId: string;
};

/** Where who the item was for is kept, once worked out. */
const AUDIENCE_KEY = "item:audience";

const READ_ONLY = "A shared email is read-only and queues no changes.";
const GONE = "The shared email is no longer in the mailbox.";

/** What the item was for, and the owner's Google account it was read from. */
type PinnedAudience = MessageAudience & {
  messageId: string;
  threadId: string;
  /** The owner's Google account subject, which may always read it. */
  subject: string;
};

/** The namespace of the subresource ID a shared item's reads report. */
export const ITEM_SUBRESOURCE_NAMESPACE = "item";

/** `item/gmailMessage/<messageId>`: one shared email, checked against who it was for (see the top of this file). */
export function gmailMessageItemSubresourceId(messageId: string): string {
  return formatSubresourceId({
    namespace: ITEM_SUBRESOURCE_NAMESPACE, fragments: [{name: "gmailMessage", id: messageId}],
  });
}

/** The message ID a {@link gmailMessageItemSubresourceId} names; throws for any other ID. */
function parseGmailMessageItem(id: string): string {
  const {namespace, fragments} = parseSubresourceId(id);
  if (namespace === ITEM_SUBRESOURCE_NAMESPACE && fragments.length === 1 && fragments[0].name === "gmailMessage") {
    return fragments[0].id;
  }
  throw new Error("Not a subresource this shared email reports.");
}

/** The shared email as its recipients see it. */
function sharedMessageInfo(message: GmailMessageFull): GmailSharedMessageInfo {
  const {id, from, to, cc, subject} = parseGmailMessageMetadata(message);
  const replyTo = parseAddressHeader(headerValue(message.payload?.headers, "Reply-To"));
  return {
    id, from, ...(replyTo.length > 0 ? {replyTo} : {}), to, cc, subject,
    // The message's own snippet; a thread's describes every message in it.
    snippet: message.snippet ?? "",
    timestamp: new Date(Number(message.internalDate)),
  };
}

type SharedMessageContext = {
  api: GmailApi;
  audience: PinnedAudience;
  /** Reports the item on every observation (see `SharedApprovalQueue`). */
  queue: SharedApprovalQueue;
  attachments: GmailAttachmentContext;
};

@validateRpc()
class GmailSharedMessageImpl extends ApprovalQueueRpcTarget implements GmailSharedMessage {
  #ctx: SharedMessageContext;

  constructor(ctx: SharedMessageContext) {
    super(ctx.queue);
    this.#ctx = ctx;
  }

  /** The email, read again: one the owner has since deleted, binned or marked as spam is gone. */
  async #message(full: boolean): Promise<GmailMessageFull> {
    const {messageId, threadId} = this.#ctx.audience;
    let message: GmailMessageFull;
    try {
      message = full ? await this.#ctx.api.getMessageFull(messageId) : await audienceHeaders(this.#ctx.api, messageId);
    } catch (error) {
      if (error instanceof GmailApiError && error.status === 404) throw new Error(GONE, {cause: error});
      throw error;
    }
    if (message.id !== messageId || message.threadId !== threadId) {
      throw new Error("Gmail message identity changed unexpectedly.");
    }
    if ((message.labelIds ?? []).some(label => label === "TRASH" || label === "SPAM")) throw new Error(GONE);
    return message;
  }

  async getMetadata(): Promise<GmailSharedMessageInfo> {
    const info = sharedMessageInfo(await this.#message(false));
    await this.#ctx.queue.authorizeObservation({
      title: "Read a shared email",
      description: "Read the sender, recipients, subject, opening words and time of the shared email.",
    });
    return info;
  }

  async getContent(): Promise<EmailContent> {
    const content = await this.#ctx.api.getMessageContent(await this.#message(true));
    await this.#ctx.queue.authorizeObservation({
      title: "Read a shared email's text", description: "Read the text of the shared email.",
    });
    return content;
  }

  async attachments(): Promise<GmailAttachmentEntry[]> {
    const message = await this.#message(true);
    const readmit = () => this.#message(false);
    const entries = enumerateGmailAttachments(message.id, message.payload).map(snapshot => ({
      info: snapshot.info,
      attachment: gmailAttachment(this.#ctx.attachments, snapshot,
        async () => {
          await readmit();
          return await this.#ctx.api.getAttachmentContent(snapshot);
        },
        async () => {
          await readmit();
          return await this.#ctx.api.openAttachmentContent(snapshot);
        }),
    }));
    try {
      await this.#ctx.queue.authorizeObservation({
        title: `List ${entries.length} attachments of a shared email`,
        description: "Read the name, type and size of each attachment.",
      });
    } catch (error) {
      for (const entry of entries) entry.attachment[Symbol.dispose]();
      throw error;
    }
    return entries;
  }
}

@validateRpc()
export class SharedItemGatekeeperImpl extends DurableObject<Env, SharedItemGatekeeperImplProps>
    implements Gatekeeper<GmailSharedMessage> {
  #tokens = new AccessTokenCache(opts => {
    const account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    return account.getAccessToken(opts);
  });
  #account = new AccountPin(this.ctx.storage, opts => this.#tokens.get(opts));
  #token = (opts?: Parameters<AccountPin["getAccessToken"]>[0]) => this.#account.getAccessToken(opts);

  /** The mailbox the email is read from, as the pinned account. */
  async #api(): Promise<GmailApi> {
    return new GmailApi((await this.#account.getAccount()).email, this.#token);
  }

  /** Who the email was for: worked out the first time it is opened, and kept from then on. */
  async #audience(): Promise<PinnedAudience> {
    const pinned = this.ctx.storage.kv.get<PinnedAudience>(AUDIENCE_KEY);
    if (pinned?.messageId === this.ctx.props.messageId) return pinned;
    const {subject} = await this.#account.getAccount();
    const message = await audienceHeaders(await this.#api(), this.ctx.props.messageId).catch((error: unknown) => {
      if (error instanceof GmailApiError && error.status === 404) throw new Error(GONE, {cause: error});
      throw error;
    });
    const audience: PinnedAudience = {
      ...await messageAudience(new CloudIdentityApi(this.#token), message),
      messageId: message.id, threadId: message.threadId, subject,
    };
    this.ctx.storage.kv.put(AUDIENCE_KEY, audience);
    return audience;
  }

  async describe(): Promise<ResourceDescription> {
    const {groups, recipients} = await this.#audience();
    // Counted, not named: a group can be one the owner Bcc'd, which the other readers never saw.
    const readers = [
      ...(groups.length === 1 ? ["the members of a Google Group"] : []),
      ...(groups.length > 1 ? [`the members of ${groups.length} Google Groups`] : []),
      ...(recipients.length === 1 ? ["the person it was sent to"] : []),
      ...(recipients.length > 1 ? [`the ${recipients.length} people it was sent to`] : []),
    ];
    return {
      url: gmailMessageResourceUrl(this.ctx.props.messageId),
      // Shown to every collaborator, whoever the email was for, so it names nothing of the email.
      title: "Shared email",
      snippet: readers.length > 0 ? `One email, readable by ${readers.join(" and ")}` : "One email, readable by you alone",
      suggestedBindingName: "SHARED_EMAIL",
      tsType: "GmailSharedMessage",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return [];
  }

  /** Read-only, so the branch view, which decides only what pending actions a session sees, is unused. */
  async startSession(approvalQueue: RpcStub<ApprovalQueue>, _branch?: BranchView): Promise<GmailSharedMessageImpl> {
    const audience = await this.#audience();
    // Everything that can fail comes before the queue is duplicated, so a failure leaks no stub.
    const api = await this.#api();
    const queue = new SharedApprovalQueue(approvalQueue.dup(), [gmailMessageItemSubresourceId(audience.messageId)]);
    return new GmailSharedMessageImpl({
      api, audience, queue,
      attachments: {approvalQueue: queue, convertPdf: pdfConverter(this.env, GMAIL_PDF)},
    });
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
   * Checks the one subresource this connection's reads report, refusing any other ID. An observer
   * may read it when their own Google account is the owner's, has a verified address the email was
   * sent to, or is a direct member of one of its groups, as their UserAccount answers (see
   * UserAccount.checkSubresourceAccess). The account and the recipients are asked first: neither
   * needs Cloud Identity, which a recipient outside the organization may not have let this app see.
   */
  async verifyObserverAccess(
      observers: {id: string; verifier: Fetcher<GatekeeperUserVerifier>}[],
      subresources: string[]): Promise<{allowedObserverIds: string[]}> {
    const audience = await this.#audience();
    for (const id of subresources) {
      if (parseGmailMessageItem(id) !== audience.messageId) throw new Error("Not a subresource this shared email reports.");
    }
    if (subresources.length === 0) return {allowedObserverIds: observers.map(observer => observer.id)};
    const people = [gmailUserSubresourceId(audience.subject), ...audience.recipients.map(gmailAddressSubresourceId)];
    const groups = audience.groups.map(group => gmailGroupSubresourceId(group.name));
    const allowed = await mapWithConcurrency(observers, DEFAULT_CONCURRENCY, async ({verifier}) => {
      const oracle = verifier as unknown as Fetcher<GoogleVerifierApi>;
      if ((await oracle.checkSubresourceAccess(people)).some(Boolean)) return true;
      return groups.length > 0 && (await oracle.checkSubresourceAccess(groups)).some(Boolean);
    });
    return {allowedObserverIds: observers.filter((_, index) => allowed[index]).map(observer => observer.id)};
  }
}
