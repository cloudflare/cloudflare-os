import {DurableObject, RpcStub, RpcTarget, restore} from "cloudflare:workers";
import {skipRpcValidation, validateRpc} from "capnweb-validate";
import type {
  AccessDescription, ActionDescription, ActionField, ActionKind, ApprovalQueue, Cursor, Gatekeeper,
  GatekeeperUserVerifier, GitCache, ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  base64UrlDecodedByteLength, decodeBase64UrlToBytes, enumerateGmailAttachments,
  emailRecipientToAddress, getGoogleAccountDescription, getGoogleAccountSubject, GmailApi,
  GmailApiError, GmailAttachmentSnapshot,
  GmailDraftFull, GmailDraftRaw, GmailDraftRef, GmailLabelRaw, GmailMessageFull, GmailMessageInfoRaw,
  GmailMessageRaw,
  GmailMessageRef,
  GmailNormalizedRecipients, GmailOutboundAttachment, GmailOutboundMessage, GmailOutboundSpec, GmailParsedDraft,
  GmailParsedDraftSnapshot, GMAIL_BATCH_MODIFY_MAX_IDS, MAX_GMAIL_ATTACHMENT_BYTES,
  MAX_GMAIL_FORWARD_SOURCE_BYTES,
  gmailMessageIdQueryValue, newGmailMessageId,
  gmailAttachmentInputToOutbound, normalizeGmailAttachmentInput,
  normalizeContentId, normalizeEmailRecipients, normalizeMessageIdHeader, normalizeReferencesHeader,
  normalizeTextBody, parseGmailDraft, parseGmailDraftAttachments, parseLegacyGmailDraft,
  parseGmailMessageMetadata, parseMimeMessage, GmailThreadMetadataRaw,
  shouldIncludeSpamTrash, summarizeGmailThread,
} from "./google-api";
import type {
  EmailAddress, EmailContent, GmailAttachment, GmailAttachmentEntry, GmailAttachmentInfo, GmailAttachmentInput,
  GmailComposeOptions, GmailCustomLabel,
  GmailDraft, GmailDraftAttachment, GmailDraftAttachmentEntry, GmailDraftEntry, GmailDraftInfo, GmailDraftInput, GmailDraftPatch, GmailHeader,
  GmailGroupSession, GmailLabel, GmailMessage, GmailMessageEntry, GmailMessageInfo, GmailMutableLabel, GmailPdfText,
  GmailReplyOptions, GmailScopedSession, GmailSendAsAddress, GmailSession, GmailSystemLabel, GmailThread,
  GmailThreadEntry, GmailThreadInfo,
} from "./types";
import {chooseSender, type GmailSendAs, type GmailSender} from "./gmail-send-as";
import {
  combineGmailQueries, MAX_GMAIL_VISIBLE_THREAD_MESSAGES, validateGmailAddress, validateGmailBody,
  validateGmailBodyAlternatives, validateGmailLabelName, validateGmailQueryForGrouping,
  validateGmailRecipientCount, validateGmailRecipientMaximum, validateGmailSubject,
  validateOutboundFields,
} from "./gmail-validate";
import {
  GMAIL_MAILBOX_SCOPE, GmailCapabilityScope, GmailMessagesTarget, GmailMutationTarget,
  gmailRestrictedScope, gmailScopeAllowsMessage, GmailSentBoundary, gmailThreadMutationTarget,
  groupGmailMessagesByThread,
} from "./gmail-scope";
import {
  applyGmailDraftPatch, canonicalizeGmailMutableLabel, CanonicalMutableLabel, GmailDecision,
  GmailDraftAttachmentState, GmailDraftOverlayAction, GmailDraftResource, GmailDraftSource,
  GmailDraftState, GmailForwardSnapshotReference, GmailForwardSnapshotStore,
  GmailLabelOverlayAction, GmailLabelResource, gmailDependencyError, gmailDraftFingerprint,
  gmailDraftStateFingerprint, isVersionedGmailFingerprint, newGmailLogicalId, overlayGmailDraft,
  overlayGmailLabels, unversionedGmailFingerprint,
  PendingOverlayAction,
} from "./gmail-state";
import {
  compileListFilter, GmailLabelChangeAction, GmailMutationOperation, GmailOutboundOverlayAction,
  GmailOverlay, LabelPredicate, messageMayMatch, mutationLabelChanges, overlayMessageInfo,
  overlayThreadMessages, pendingLabelChanges, pendingOutbound, PendingSentMessage,
  pendingThreadMessages, threadMayMatch,
} from "./gmail-overlay";
import { cardExcerpt, html, type SafeHtml } from "@gadgets/gatekeeper-kit/action-card";
import {
  ActionDescriptionBuilder, buildDescription, plainInline, RenderedDescription, sanitizeTitle,
} from "@gadgets/gatekeeper-kit/action-description";
import {formatSubresourceId, parseSubresourceId} from "@gadgets/gatekeeper-kit/subresource-ids";
import {AccessTokenCache, AccessTokenRequest} from "./auth-retry";
import {CursorPager} from "./cursor";
import {ApprovalQueueRpcTarget, RpcCursor, SharedApprovalQueue} from "./shared-approval-queue";
import {verifyGoogleSubresourceAccess} from "./google-verifier-types";
import {
  UNDELIVERED_GMAIL_LABELS, type GmailHookDelivery, type GmailHookParams, type GmailMessageHookTarget,
} from "./gmail-hooks";
import {gmailHooksConfigured, type PushHooksEnv} from "./pubsub-push";
import {
  GMAIL_PDF, pdfConverter, pdfUpload, releasedAtEnd, TranscriptionRefusal, type PdfConverter,
  type PdfRangeReader, type PdfRead,
} from "./drive-pdf";
import {forwardRangeReader, type PdfOpener} from "./pdf-forward-reader";
import {
  GmailGroupGone, GmailGroupHookDelivery, GmailGroupSessionImpl, GmailGroupState, type GmailGroupContext,
  type GmailGroupReadContext,
} from "./gmail-group";
import {
  CloudIdentityApi, CloudIdentityApiError, GROUP_NAME_PREFIX, validateGroupName, type CloudIdentityGroup,
} from "./cloud-identity-api";
import {groupResourceUrl} from "./resources";
import TYPES_CODE from "./types.txt";

type Env = Cloudflare.Env & PushHooksEnv;

const GMAIL_RESTRICTED_THREAD_PROVIDER_PAGE_SIZE = 500;
const GMAIL_RESTRICTED_THREAD_RESULT_PAGE_SIZE = 20;
const MAX_GMAIL_RESTRICTED_THREAD_MESSAGES = 1000;
const MAX_GMAIL_RESTRICTED_THREAD_PROVIDER_PAGES = 20;
const GMAIL_FORWARD_SNAPSHOT_ORPHAN_GRACE_MS = 60 * 60 * 1000;
/** Set once a binding's applied drafts have given up the upload files they no longer need. */
const APPLIED_UPLOADS_RELEASED_KEY = "gmail:appliedUploadsReleased";
/** Starts the key of every attachment this binding uploaded, and of no other part. */
const UPLOADED_ATTACHMENT_KEY_PREFIX = "upload-";
/** Sends denied while their outcome was unknown that are remembered; the oldest go first. */
const GMAIL_WITHDRAWN_SEND_MAX = 100;
// Keep draft inspection aligned with the maximum inline-forward message size.
const MAX_GMAIL_DRAFT_MIME_BYTES = MAX_GMAIL_FORWARD_SOURCE_BYTES;
const GMAIL_LOGICAL_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;
const GMAIL_PROVIDER_ID_RE = /^[a-f0-9]{1,256}$/i;

// Whether an ID is a `GmailMessageId`, the RFC Message-ID an outbound method returned, rather
// than an ID of Gmail's own. Until its send is delivered it is the only ID the message has.
function isGmailMessageId(id: string): boolean {
  return id.startsWith("<");
}

export type GmailGatekeeperImplProps = {
  userObjectId: string;
  searchQuery?: string;
  labelName?: string;
  /** Shares the mail addressed to this Google Group with the group's members; see gmail-group.ts. */
  groupAddress?: string;
  /** With `groupAddress`: the group takes mail from outside its domain (see gmail-group-admission.ts). */
  groupOutsideSenders?: true;
};

/** How long a group binding's session reads on before asking again whether the group's addresses still stand. */
const GROUP_REVALIDATE_MS = 5_000;

/** The namespace of the subresource IDs Gmail reads report. */
export const GMAIL_SUBRESOURCE_NAMESPACE = "gmail";

/**
 * The subresource ID every read through a Gmail binding reports: `gmail/user/<sub>`, naming the
 * mailbox by its owner as Gmail's REST API does (`users/{userId}`), but by the Google account's
 * stable subject rather than an address, which can change. A mailbox is private to its owner, so
 * only an observer whose account is that same Google account can read it.
 */
function gmailUserSubresourceId(subject: string): string {
  return formatSubresourceId({
    namespace: GMAIL_SUBRESOURCE_NAMESPACE, fragments: [{name: "user", id: subject}],
  });
}

/**
 * The subresource ID every read through a Google Group binding reports instead:
 * `gmail/group/<groupId>`, naming the group by its Cloud Identity resource name (`groups/<groupId>`),
 * which no other group ever takes. The group's mail is its members', so an observer whose own
 * account is a direct member can read it.
 */
function gmailGroupSubresourceId(group: CloudIdentityGroup): string {
  return formatSubresourceId({
    namespace: GMAIL_SUBRESOURCE_NAMESPACE,
    fragments: [{name: "group", id: group.name.slice(GROUP_NAME_PREFIX.length)}],
  });
}

/**
 * What a Gmail read can depend on: the mailbox's owner (see gmailUserSubresourceId), or on a Google
 * Group binding the group (see gmailGroupSubresourceId).
 */
export type GmailSubresource =
  | {kind: "gmailUser"; subject: string}
  | {kind: "gmailGroup"; groupName: string};

/** What a Gmail subresource ID names; throws for any other ID. */
export function parseGmailSubresource(id: string): GmailSubresource {
  const {namespace, fragments} = parseSubresourceId(id);
  if (namespace === GMAIL_SUBRESOURCE_NAMESPACE && fragments.length === 1) {
    const [{name, id: value}] = fragments;
    if (name === "user") return {kind: "gmailUser", subject: value};
    if (name === "group") return {kind: "gmailGroup", groupName: validateGroupName(GROUP_NAME_PREFIX + value)};
  }
  throw new Error("Not a Gmail subresource ID.");
}

type GmailSourceAttachment = GmailForwardSnapshotReference & {
  messageId: string;
  description: string;
  contentType?: "application/octet-stream";
};

type GmailMessageMutationAction = {
  type: "messageMutation";
  operation: GmailMutationOperation;
  target: GmailMutationTarget;
  labelId?: string;
  dependsOn?: number[];
};

type GmailSendAction = {
  type: "send";
  mode: "new" | "reply" | "forward";
  spec: GmailOutboundSpec;
  uploadedAttachments?: GmailUploadedAttachment[];
  threadId?: string;
  sourceMessageId?: string;
  sourceAttachment?: GmailSourceAttachment;
  forwardFormat?: "inline";
  /** When the send was submitted, which is when reads date it until it is delivered. */
  submittedAt?: number;
};

/** An attachment the agent uploaded, whose exact bytes this binding retains. */
type GmailUploadedAttachment = GmailDraftAttachmentState & {file: GmailForwardSnapshotReference};

type GmailDraftCreateAction = {
  type: "draftCreate";
  draft: GmailDraftState;
  sourceAttachment?: GmailSourceAttachment;
  dependsOn?: number[];
  /** Staged with byte-exact output; an older create may have been written by the old MIME builder. */
  exactOutput?: true;
};

type GmailDraftUpdateAction = {
  type: "draftUpdate";
  draftId: string;
  after: GmailDraftState;
  expectedBefore: string;
  expectedProviderMessageId?: string;
  sourceAttachment?: GmailSourceAttachment;
  dependsOn?: number[];
  /** Set when a pre-upgrade action is rebased, since its new precondition no longer dates it. */
  historicalAttachments?: true;
  /**
   * `after` re-keyed to the provider's exact parts, recorded before a historical update writes
   * them: the written revision re-encodes parts the legacy parse then reads differently.
   */
  exactAfter?: GmailDraftState;
};

type GmailDraftDeleteAction = {
  type: "draftDelete";
  draftId: string;
  expectedSnapshot: string;
  expectedProviderMessageId?: string;
  sourceAttachment?: GmailSourceAttachment;
  dependsOn?: number[];
};

type GmailDraftSendAction = {
  type: "draftSend";
  draftId: string;
  approved: GmailDraftState;
  expectedSnapshot: string;
  expectedProviderMessageId?: string;
  messageId?: string;
  sourceAttachment?: GmailSourceAttachment;
  dependsOn?: number[];
  /** As on `GmailDraftUpdateAction`. */
  historicalAttachments?: true;
  /** `approved` re-keyed when a historical predecessor wrote its parts; see `exactAfter`. */
  exactApproved?: GmailDraftState;
  /** As on `GmailSendAction`. */
  submittedAt?: number;
};

/**
 * Whether an update's or send's attachment state was captured before attachment digests were
 * byte-exact, so its provider parts can only be matched through the legacy parse.
 */
function hasHistoricalAttachments(action: GmailDraftUpdateAction | GmailDraftSendAction): boolean {
  return action.historicalAttachments === true || !isVersionedGmailFingerprint(
    action.type === "draftUpdate" ? action.expectedBefore : action.expectedSnapshot);
}

/**
 * Re-key `state`'s attachments that match `before` (by key and digest) to their counterparts in
 * `exact`, the byte-exact state a historical predecessor wrote. Undefined when nothing changes.
 */
function migrateAttachmentState(
    state: GmailDraftState, before: GmailDraftState, exact: GmailDraftState): GmailDraftState | undefined {
  let changed = false;
  const attachments = state.attachments.map(attachment => {
    const index = before.attachments.findIndex(part =>
      part.key === attachment.key && part.contentDigest === attachment.contentDigest);
    const migrated = exact.attachments[index];
    if (index < 0 || !migrated || migrated.contentDigest === attachment.contentDigest) return attachment;
    changed = true;
    return {...attachment, contentDigest: migrated.contentDigest, info: {
      ...attachment.info, mimeType: migrated.info.mimeType, disposition: migrated.info.disposition,
      size: migrated.info.size,
    }};
  });
  return changed ? {...state, attachments} : undefined;
}

type GmailDraftWriteReceipt = {
  draftId: string;
  messageId: string;
  threadId?: string;
  missing?: true;
  unverified?: true;
};

type GmailSentMessageReceipt = {
  rfcMessageId: string;
  providerId: string;
  threadId: string;
  /** Copied from the send, for a thread mutation that names this message as its last. */
  submittedAt?: number;
};

type GmailSendFingerprint = {
  rfcMessageId: string;
  fingerprint: string;
};

type GmailDraftProviderBaseline = GmailDraftWriteReceipt & {
  fingerprint: string;
  appliedAttachments: NonNullable<GmailDraftResource["appliedAttachments"]>;
  outputFingerprint: string;
  /** Present only when a historical write or pre-upgrade successor needs it. */
  legacyOutputFingerprint?: string;
};

type GmailLabelCreateAction = {
  type: "labelCreate";
  label: GmailLabelResource;
  dependsOn?: number[];
};

type GmailLabelRenameAction = {
  type: "labelRename";
  labelId: string;
  name: string;
  expectedName: string;
  dependsOn?: number[];
};

type GmailLabelDeleteAction = {
  type: "labelDelete";
  labelId: string;
  dependsOn?: number[];
};

type GmailAction =
  | GmailMessageMutationAction | GmailSendAction | GmailDraftCreateAction
  | GmailDraftUpdateAction | GmailDraftDeleteAction | GmailDraftSendAction
  | GmailLabelCreateAction | GmailLabelRenameAction | GmailLabelDeleteAction;

const MESSAGE_MUTATION_LABELS = {
  archive: "Archive messages",
  trash: "Trash messages",
  markRead: "Mark messages as read",
  markUnread: "Mark messages as unread",
  star: "Star messages",
  unstar: "Unstar messages",
  applyLabel: "Apply labels to messages",
  removeLabel: "Remove labels from messages",
} satisfies Record<GmailMutationOperation, string>;

type GmailResourceActionType = Exclude<GmailAction["type"], "messageMutation" | "send" | "draftSend">;

const RESOURCE_ACTION_LABELS = {
  draftCreate: "Create drafts",
  draftUpdate: "Update drafts",
  draftDelete: "Delete drafts",
  labelCreate: "Create labels",
  labelRename: "Rename labels",
  labelDelete: "Delete labels",
} satisfies Record<GmailResourceActionType, string>;

function actionKinds(labels: Record<string, string>): ActionKind[] {
  return Object.entries(labels).map(([tag, label]) => ({tag, label}));
}

function gmailAutoApprovalMetadata(
    action: GmailAction,
): Pick<ActionDescription, "actionKind" | "autoApprovable"> {
  switch (action.type) {
  case "send":
  case "draftSend":
    // Rule 2: sends mail as the user to people outside the bound mailbox.
    return {autoApprovable: false};
  case "messageMutation":
    return {
      actionKind: {tag: action.operation, label: MESSAGE_MUTATION_LABELS[action.operation]},
      autoApprovable: true,
    };
  case "draftCreate":
  case "draftUpdate":
  case "draftDelete":
  case "labelCreate":
  case "labelRename":
  case "labelDelete":
    return {
      actionKind: {tag: action.type, label: RESOURCE_ACTION_LABELS[action.type]},
      autoApprovable: true,
    };
  default:
    action satisfies never;
    throw new Error(`Unknown Gmail action type: ${(action as GmailAction).type}`);
  }
}

// Legacy non-delivery actions remain applyable. Outbound records fail closed because this state
// cannot prove whether a previous implementation already attempted delivery.
type LegacyGmailAction =
  | {type: "archive" | "trash" | "markRead" | "markUnread"; threadId: string}
  | {type: "send"; to: string[]; subject: string; body: string}
  | {
      type: "reply";
      sourceMessageId: string;
      threadId: string;
      body: string;
      replyAll: boolean;
      sourceWasSent?: boolean;
    }
  | {type: "forward"; sourceMessageId: string; to: string[]; body?: string};

type StoredGmailAction = GmailAction | LegacyGmailAction;

class GmailStore {
  #storage: DurableObjectStorage;
  #kv: DurableObjectStorage["kv"];
  #files: GmailForwardSnapshotStore;

  constructor(storage: DurableObjectStorage) {
    this.#storage = storage;
    this.#kv = storage.kv;
    this.#files = new GmailForwardSnapshotStore(storage);
    this.#releaseAppliedUploads();
    const referencedHandles = new Set<string>();
    for (const {action} of this.listActions()) {
      for (const file of actionFileReferences(action)) referencedHandles.add(file.handle);
    }
    for (const resource of this.listDrafts()) {
      for (const file of draftFileReferences(resource)) referencedHandles.add(file.handle);
    }
    this.#files.pruneUnreferenced(
      referencedHandles, Date.now() - GMAIL_FORWARD_SNAPSHOT_ORPHAN_GRACE_MS);
  }

  /**
   * Once per binding, frees the upload files that drafts written before uploads were released on
   * apply still hold. The version advances so an edit prepared from the old record is retried.
   */
  #releaseAppliedUploads(): void {
    if (this.#kv.get<boolean>(APPLIED_UPLOADS_RELEASED_KEY)) return;
    this.#storage.transactionSync(() => {
      // One pass: what is still named is collected once, not looked up again for every file.
      const named = new Set(this.listActions().flatMap(({action}) =>
        actionFileReferences(action).map(file => file.handle)));
      const dropped: GmailForwardSnapshotReference[] = [];
      for (const resource of this.listDrafts()) {
        const files = draftFileReferences(resource);
        if (resource.forwardSnapshot || files.length === 0) {
          for (const file of files) named.add(file.handle);
          continue;
        }
        dropped.push(...files);
        resource.appliedAttachments = withoutFiles(resource.appliedAttachments ?? []);
        resource.version++;
        this.#kv.put(this.#draftKey(resource.logicalId), resource);
      }
      for (const file of dropped) {
        if (!named.has(file.handle)) this.#files.delete(file);
      }
      this.#kv.put(APPLIED_UPLOADS_RELEASED_KEY, true);
    });
  }

  #actionKey(id: number) { return `pending:action:${id}`; }
  #draftKey(id: string) { return `gmail:draft:${id}`; }
  #draftAliasKey(id: string) { return `gmail:draftAlias:${id}`; }
  #labelKey(id: string) { return `gmail:label:${id}`; }
  #decisionKey(id: number) { return `gmail:decision:${id}`; }
  #applyingKey(id: number) { return `gmail:applying:${id}`; }
  #draftWriteReceiptKey(id: number) { return `gmail:draftWriteReceipt:${id}`; }
  #sendFingerprintKey(id: number) { return `gmail:sendFingerprint:${id}`; }
  #admittedLabelKey(id: string) { return `gmail:admittedLabel:${id}`; }
  #sentAliasKey(rfcMessageId: string) {
    return `gmail:sentAlias:${gmailMessageIdQueryValue(rfcMessageId)}`;
  }
  #sentProviderKey(providerId: string) { return `gmail:sentProvider:${providerId}`; }
  #withdrawnSendKey(rfcMessageId: string) {
    return `gmail:withdrawnSend:${gmailMessageIdQueryValue(rfcMessageId)}`;
  }

  #bumpActionGeneration(): void {
    this.#kv.put("pending:actionGeneration", this.actionGeneration() + 1);
  }

  actionGeneration(): number {
    return this.#kv.get<number>("pending:actionGeneration") ?? 0;
  }

  submit(action: StoredGmailAction): number {
    const id = this.#kv.get<number>("pending:nextActionId") ?? 1;
    this.#kv.put("pending:nextActionId", id + 1);
    this.#kv.put(this.#actionKey(id), action);
    this.#bumpActionGeneration();
    return id;
  }

  getAction(id: number): StoredGmailAction | undefined {
    return this.#kv.get<StoredGmailAction>(this.#actionKey(id));
  }

  /** Record the byte-exact state a historical update is about to write; see `exactAfter`. */
  recordExactDraftUpdate(id: number, exactAfter: GmailDraftState): void {
    const action = this.getAction(id);
    if (action?.type !== "draftUpdate") {
      throw new Error("The pending Gmail draft update changed before its write.");
    }
    this.#kv.put(this.#actionKey(id), {...action, exactAfter});
  }

  listActions(): Array<{id: number; action: StoredGmailAction}> {
    return [...this.#kv.list<StoredGmailAction>({prefix: "pending:action:"})]
      .map(([key, action]) => ({id: Number(key.slice("pending:action:".length)), action}))
      .filter(item => Number.isSafeInteger(item.id))
      .toSorted((a, b) => a.id - b.id);
  }

  removeAction(id: number): void {
    const action = this.getAction(id);
    const existed = action !== undefined;
    this.#kv.delete(this.#actionKey(id));
    this.#kv.delete(this.#draftWriteReceiptKey(id));
    this.#kv.delete(this.#sendFingerprintKey(id));
    if (existed) this.#bumpActionGeneration();
    if (action) {
      for (const file of actionFileReferences(action)) this.releaseFile(file);
    }
  }

  /** Remembers a send denied while its outcome was unknown, which Gmail may still have delivered. */
  markSendWithdrawn(rfcMessageId: string): void {
    this.#kv.put(this.#withdrawnSendKey(rfcMessageId), Date.now());
    const marks = [...this.#kv.list<number>({prefix: "gmail:withdrawnSend:"})]
      .toSorted(([, a], [, b]) => a - b);
    for (const [key] of marks.slice(0, Math.max(0, marks.length - GMAIL_WITHDRAWN_SEND_MAX))) {
      this.#kv.delete(key);
    }
  }

  wasSendWithdrawn(rfcMessageId: string): boolean {
    return this.#kv.get<number>(this.#withdrawnSendKey(rfcMessageId)) !== undefined;
  }

  markApplying(id: number): void { this.#kv.put(this.#applyingKey(id), Date.now()); }
  isApplying(id: number): boolean { return this.#kv.get<number>(this.#applyingKey(id)) !== undefined; }
  clearApplying(id: number): void { this.#kv.delete(this.#applyingKey(id)); }

  setDraftWriteReceipt(id: number, receipt: GmailDraftWriteReceipt): void {
    this.#kv.put(this.#draftWriteReceiptKey(id), receipt);
  }

  getDraftWriteReceipt(id: number): GmailDraftWriteReceipt | undefined {
    return this.#kv.get<GmailDraftWriteReceipt>(this.#draftWriteReceiptKey(id));
  }

  setSendFingerprint(id: number, rfcMessageId: string, fingerprint: string): void {
    this.#storage.transactionSync(() => {
      const action = this.getAction(id);
      const expectedMessageId = action?.type === "send"
        ? ("spec" in action ? action.spec.messageId : undefined)
        : action?.type === "draftSend" ? action.messageId : undefined;
      const current = this.#kv.get<GmailSendFingerprint>(this.#sendFingerprintKey(id));
      // A pre-upgrade fingerprint left by a definitively rejected attempt is replaced on the
      // retry; while an attempt's outcome is uncertain, its fingerprint stays as it was sent.
      const migrating = current !== undefined && !isVersionedGmailFingerprint(current.fingerprint) &&
        !this.isApplying(id);
      if (!action || expectedMessageId !== rfcMessageId ||
          (current && (current.rfcMessageId !== rfcMessageId ||
            (current.fingerprint !== fingerprint && !migrating)))) {
        throw new Error("The approved Gmail send fingerprint changed unexpectedly.");
      }
      this.#kv.put(this.#sendFingerprintKey(id), {rfcMessageId, fingerprint});
    });
  }

  getSendFingerprint(id: number, rfcMessageId: string): string | undefined {
    const stored = this.#kv.get<GmailSendFingerprint>(this.#sendFingerprintKey(id));
    if (!stored) return undefined;
    if (stored.rfcMessageId !== rfcMessageId) {
      throw new Error("The stored Gmail send fingerprint belongs to another message.");
    }
    return stored.fingerprint;
  }

  #recordSentMessage(
      rfcMessageId: string, message: {id: string; threadId: string},
      submittedAt: number | undefined): GmailSentMessageReceipt {
    const normalizedId = `<${gmailMessageIdQueryValue(rfcMessageId)}>`;
    const receipt: GmailSentMessageReceipt = {
      rfcMessageId: normalizedId, providerId: message.id, threadId: message.threadId,
      ...(submittedAt !== undefined ? {submittedAt} : {}),
    };
    const byAlias = this.#kv.get<GmailSentMessageReceipt>(this.#sentAliasKey(normalizedId));
    const byProvider = this.#kv.get<GmailSentMessageReceipt>(this.#sentProviderKey(message.id));
    for (const existing of [byAlias, byProvider]) {
      if (existing && (existing.rfcMessageId !== receipt.rfcMessageId ||
          existing.providerId !== receipt.providerId || existing.threadId !== receipt.threadId)) {
        throw new Error("The sent Gmail message receipt conflicts with an existing mapping.");
      }
    }
    this.#kv.put(this.#sentAliasKey(normalizedId), receipt);
    this.#kv.put(this.#sentProviderKey(message.id), receipt);
    return receipt;
  }

  completeSentAction(
      actionId: number, rfcMessageId: string,
      message: {id: string; threadId: string}): void {
    this.#storage.transactionSync(() => {
      const action = this.getAction(actionId);
      const expectedMessageId = action?.type === "send"
        ? ("spec" in action ? action.spec.messageId : undefined)
        : action?.type === "draftSend" ? action.messageId : undefined;
      if (!action || !this.isApplying(actionId) || expectedMessageId !== rfcMessageId) {
        throw new Error("The pending Gmail send changed before completion.");
      }
      this.#recordSentMessage(
        rfcMessageId, message, "submittedAt" in action ? action.submittedAt : undefined);
      if (action.type === "draftSend") {
        const resource = this.getDraft(action.draftId);
        if (!resource || resource.status !== "active") {
          throw new Error("The Gmail draft resource changed before send completion.");
        }
        resource.status = "sent";
        resource.version++;
        delete resource.forwardSnapshot;
        delete resource.forwardBody;
        delete resource.forwardHtml;
        this.putDraft(resource);
      }
      this.setDecision(actionId, "applied");
      this.removeAction(actionId);
      this.clearApplying(actionId);
      this.pruneDecisions();
    });
  }

  sentMessageByRfcMessageId(rfcMessageId: string): GmailSentMessageReceipt | undefined {
    return this.#kv.get<GmailSentMessageReceipt>(this.#sentAliasKey(rfcMessageId));
  }

  sentMessageByProviderId(providerId: string): GmailSentMessageReceipt | undefined {
    return this.#kv.get<GmailSentMessageReceipt>(this.#sentProviderKey(providerId));
  }

  isSentMessage(providerId: string): boolean {
    return this.sentMessageByProviderId(providerId) !== undefined;
  }

  hasApplyingDraftSend(logicalId: string): boolean {
    return this.listActions().some(({id, action}) => action.type === "draftSend" &&
      this.isApplying(id) && this.resolveDraftId(action.draftId) === logicalId);
  }

  markDraftWriteMissing(id: number, expected: GmailDraftWriteReceipt): void {
    this.#storage.transactionSync(() => {
      const current = this.getDraftWriteReceipt(id);
      if (current?.draftId === expected.draftId && current.messageId === expected.messageId &&
          current.threadId === expected.threadId) {
        this.setDraftWriteReceipt(id, {...current, missing: true});
      }
    });
  }

  completeMissingDraftUpdate(actionId: number): void {
    this.#storage.transactionSync(() => {
      const action = this.getAction(actionId);
      const receipt = this.getDraftWriteReceipt(actionId);
      if (action?.type !== "draftUpdate" || !this.isApplying(actionId) || !receipt?.missing) {
        throw new Error("The missing Gmail draft update changed before completion.");
      }
      const logicalId = this.resolveDraftId(action.draftId);
      const resource = this.getDraft(logicalId);
      if (!resource || (resource.status !== "active" && resource.status !== "deleted") ||
          resource.providerId !== receipt.draftId) {
        throw new Error("The Gmail draft resource changed before missing update completion.");
      }
      if (resource.status === "active") {
        resource.status = "deleted";
        resource.version++;
      }
      delete resource.forwardSnapshot;
      delete resource.forwardBody;
      delete resource.forwardHtml;
      this.putDraft(resource);
      this.setDecision(actionId, "applied");
      this.removeAction(actionId);
      this.clearApplying(actionId);
      this.pruneDecisions();
    });
  }

  setDecision(id: number, decision: GmailDecision): void {
    this.#kv.put(this.#decisionKey(id), decision);
  }

  decisions(): Map<number, GmailDecision> {
    return new Map([...this.#kv.list<GmailDecision>({prefix: "gmail:decision:"})]
      .map(([key, decision]) => [Number(key.slice("gmail:decision:".length)), decision]));
  }

  pruneDecisions(): void {
    const needed = new Set<number>();
    for (const {action} of this.listActions()) {
      if ("dependsOn" in action) {
        for (const dependency of action.dependsOn ?? []) needed.add(dependency);
      }
    }
    for (const id of this.decisions().keys()) {
      if (!needed.has(id)) this.#kv.delete(this.#decisionKey(id));
    }
  }

  resolveDraftId(id: string): string {
    const seen = new Set<string>();
    let current = id;
    while (true) {
      if (seen.has(current) || seen.size >= 16) {
        throw new Error("Stored Gmail draft aliases are invalid.");
      }
      seen.add(current);
      const next = this.#kv.get<unknown>(this.#draftAliasKey(current));
      if (next === undefined) return current;
      if (typeof next !== "string" || next.length === 0) {
        throw new Error("Stored Gmail draft alias is invalid.");
      }
      current = next;
    }
  }

  getDraft(id: string): GmailDraftResource | undefined {
    return this.#kv.get<GmailDraftResource>(this.#draftKey(this.resolveDraftId(id)));
  }

  putDraft(resource: GmailDraftResource): void {
    const previous = this.getDraft(resource.logicalId);
    this.#kv.put(this.#draftKey(resource.logicalId), resource);
    if (!previous) return;
    const kept = new Set(draftFileReferences(resource).map(file => file.handle));
    for (const file of draftFileReferences(previous)) {
      if (!kept.has(file.handle)) this.releaseFile(file);
    }
  }

  deleteDraft(id: string): void {
    const resolved = this.resolveDraftId(id);
    const resource = this.getDraft(resolved);
    this.#kv.delete(this.#draftKey(resolved));
    for (const [key, target] of this.#kv.list<unknown>({prefix: "gmail:draftAlias:"})) {
      if (target === resolved || key === this.#draftAliasKey(id)) this.#kv.delete(key);
    }
    if (resource) {
      for (const file of draftFileReferences(resource)) this.releaseFile(file);
    }
  }

  listDrafts(): GmailDraftResource[] {
    return [...this.#kv.list<GmailDraftResource>({prefix: "gmail:draft:"})].map(([, value]) => value);
  }

  draftForProvider(providerId: string): GmailDraftResource | undefined {
    return this.listDrafts().find(resource => resource.providerId === providerId);
  }

  mapDraftToProvider(
      logicalId: string, providerId: string,
      expectedApplyingCreateId?: number,
      afterMap?: (resource: GmailDraftResource) => void): GmailDraftResource {
    return this.#storage.transactionSync(() => {
      const resolved = this.resolveDraftId(logicalId);
      const resource = this.#kv.get<GmailDraftResource>(this.#draftKey(resolved));
      if (!resource) throw new Error("Unknown Gmail draft resource.");
      if (resource.status !== "active") {
        throw new Error("The Gmail draft resource is no longer active.");
      }
      if (resource.providerId && resource.providerId !== providerId) {
        throw new Error("The Gmail draft resource is already mapped to another provider draft.");
      }
      if (expectedApplyingCreateId !== undefined) {
        const create = this.getAction(expectedApplyingCreateId);
        if (create?.type !== "draftCreate" || !this.isApplying(expectedApplyingCreateId) ||
            this.resolveDraftId(create.draft.logicalId) !== resource.logicalId) {
          throw new Error("The uncertain Gmail draft create changed while it was being reconciled.");
        }
      }
      const duplicate = this.listDrafts().find(candidate =>
        candidate.providerId === providerId && candidate.logicalId !== resource.logicalId);
      if (duplicate) {
        if (this.listActions().some(({action}) => action.type === "draftCreate" &&
            this.resolveDraftId(action.draft.logicalId) === duplicate.logicalId)) {
          throw new Error("Gmail returned a provider draft ID already owned by another pending create.");
        }
        this.#kv.delete(this.#draftKey(duplicate.logicalId));
        this.#kv.put(this.#draftAliasKey(duplicate.logicalId), resource.logicalId);
      }
      const mergedIds = new Set([resource.logicalId, ...(duplicate ? [duplicate.logicalId] : [])]);
      const mergedActions = this.listActions().filter(({action}) => isDraftAction(action) &&
        mergedIds.has(this.resolveDraftId(actionResourceId(action)!)));
      const predecessors: number[] = [];
      for (const {id, action} of mergedActions) {
        if (!isDraftAction(action)) continue;
        let retargeted: GmailDraftCreateAction | GmailDraftUpdateAction |
          GmailDraftDeleteAction | GmailDraftSendAction;
        switch (action.type) {
        case "draftCreate":
          retargeted = {
            ...action,
            draft: {...action.draft, logicalId: resource.logicalId},
          };
          break;
        case "draftUpdate":
          retargeted = {
            ...action,
            draftId: resource.logicalId,
            after: {...action.after, logicalId: resource.logicalId},
          };
          break;
        case "draftDelete":
          retargeted = {...action, draftId: resource.logicalId};
          break;
        case "draftSend":
          retargeted = {
            ...action,
            draftId: resource.logicalId,
            approved: {...action.approved, logicalId: resource.logicalId},
          };
          break;
        }
        retargeted = {
          ...retargeted,
          dependsOn: [...new Set([...(retargeted.dependsOn ?? []), ...predecessors])]
            .filter(dependency => dependency !== id),
        };
        this.#kv.put(this.#actionKey(id), retargeted);
        predecessors.push(id);
      }
      resource.providerId = providerId;
      this.putDraft(resource);
      afterMap?.(resource);
      return resource;
    });
  }

  completeDraftWrite(
      actionId: number, baseline: GmailDraftProviderBaseline,
      approvedOutputFingerprint: string,
      expectedReceipt: GmailDraftWriteReceipt = baseline): void {
    const action = this.getAction(actionId);
    if (action?.type !== "draftCreate" && action?.type !== "draftUpdate") {
      throw new Error("The pending Gmail draft write changed before completion.");
    }
    if (action.type === "draftUpdate") {
      this.#storage.transactionSync(() => this.#completeDraftWrite(
        actionId, this.resolveDraftId(action.draftId), baseline, approvedOutputFingerprint,
        expectedReceipt));
      return;
    }
    let completed = false;
    this.mapDraftToProvider(action.draft.logicalId, baseline.draftId, actionId, resource => {
      this.#completeDraftWrite(
        actionId, resource.logicalId, baseline, approvedOutputFingerprint, expectedReceipt);
      completed = true;
    });
    if (!completed) throw new Error("The Gmail draft write was not completed.");
  }

  completeMatchingDraftUpdate(
      actionId: number, baseline: GmailDraftProviderBaseline,
      approvedOutputFingerprint: string): void {
    const action = this.getAction(actionId);
    if (action?.type !== "draftUpdate") {
      throw new Error("The matching Gmail draft update changed before completion.");
    }
    this.#storage.transactionSync(() => this.#completeDraftWrite(
      actionId, this.resolveDraftId(action.draftId), baseline, approvedOutputFingerprint));
  }

  #completeDraftWrite(
      actionId: number, logicalId: string, baseline: GmailDraftProviderBaseline,
      approvedOutputFingerprint: string,
      expectedReceipt?: GmailDraftWriteReceipt): void {
    const action = this.getAction(actionId);
    if (action?.type !== "draftCreate" && action?.type !== "draftUpdate") {
      throw new Error("The pending Gmail draft write changed before completion.");
    }
    const receipt = this.getDraftWriteReceipt(actionId);
    if (expectedReceipt && (!this.isApplying(actionId) || !receipt ||
        receipt.draftId !== expectedReceipt.draftId ||
        receipt.messageId !== expectedReceipt.messageId ||
        receipt.threadId !== expectedReceipt.threadId)) {
      throw new Error("The Gmail draft write receipt changed before completion.");
    }
    const resource = this.getDraft(logicalId);
    if (!resource || resource.providerId !== baseline.draftId || resource.status !== "active") {
      throw new Error("The Gmail draft resource changed before write completion.");
    }

    const pending = this.listActions();
    const pendingIds = new Set(pending.map(({id}) => id));
    const decisions = this.decisions();
    const successor = pending.find(({id, action: candidate}) =>
      id > actionId && isDraftAction(candidate) &&
      this.resolveDraftId(actionResourceId(candidate)!) === logicalId &&
      !(candidate.dependsOn ?? []).some(dependency => dependency !== actionId &&
        !pendingIds.has(dependency) && decisions.get(dependency) !== "applied"));
    if (successor && isDraftAction(successor.action)) {
      if (!successor.action.dependsOn?.includes(actionId)) {
        throw new Error("The dependent Gmail draft action lost its write prerequisite.");
      }
      let expected: string;
      let rebased: GmailDraftUpdateAction | GmailDraftDeleteAction | GmailDraftSendAction;
      switch (successor.action.type) {
      case "draftUpdate":
        expected = successor.action.expectedBefore;
        rebased = {
          ...successor.action,
          expectedBefore: baseline.fingerprint,
          expectedProviderMessageId: baseline.messageId,
          ...(hasHistoricalAttachments(successor.action) ? {historicalAttachments: true} : {}),
        };
        break;
      case "draftDelete":
        expected = successor.action.expectedSnapshot;
        rebased = {
          ...successor.action,
          expectedSnapshot: baseline.fingerprint,
          expectedProviderMessageId: baseline.messageId,
        };
        break;
      case "draftSend":
        expected = successor.action.expectedSnapshot;
        rebased = {
          ...successor.action,
          expectedSnapshot: baseline.fingerprint,
          expectedProviderMessageId: baseline.messageId,
          ...(hasHistoricalAttachments(successor.action) ? {historicalAttachments: true} : {}),
        };
        break;
      case "draftCreate":
        throw new Error("A Gmail draft cannot have another create action as its successor.");
      }
      // Only the legacy fingerprint is unversioned, so an old precondition cannot match the others.
      if (expected !== approvedOutputFingerprint && expected !== baseline.outputFingerprint &&
          expected !== baseline.legacyOutputFingerprint) {
        throw new Error("The dependent Gmail draft action no longer matches the approved write output.");
      }
      this.#kv.put(this.#actionKey(successor.id), rebased);
    }
    // A historical write re-keyed its attachments before writing them. Every later action's copy of
    // those parts can no longer be matched through the legacy parse of what it wrote, so each
    // takes the exact mapping; only the immediate successor's preconditions were rebased above.
    if (action.type === "draftUpdate" && action.exactAfter) {
      for (const {id, action: candidate} of this.listActions()) {
        if (id <= actionId || (candidate.type !== "draftUpdate" && candidate.type !== "draftSend") ||
            this.resolveDraftId(candidate.draftId) !== logicalId) {
          continue;
        }
        const migrated = candidate.type === "draftUpdate"
          ? migrateAttachmentState(candidate.exactAfter ?? candidate.after, action.after, action.exactAfter)
          : migrateAttachmentState(candidate.exactApproved ?? candidate.approved, action.after, action.exactAfter);
        if (migrated) {
          this.#kv.put(this.#actionKey(id), candidate.type === "draftUpdate"
            ? {...candidate, exactAfter: migrated} : {...candidate, exactApproved: migrated});
        }
      }
    }

    // Gmail now holds every part. Only an inline forward keeps its uploads' files, which rebuild
    // it from its retained source; any other draft's parts are read back from Gmail.
    resource.appliedAttachments = resource.forwardSnapshot ? baseline.appliedAttachments
      : withoutFiles(baseline.appliedAttachments);
    resource.attachmentMessageId = baseline.messageId;
    // A queued successor already advanced the resource generation and was rebased above. Without
    // one, completion must advance it so an update currently awaiting authorization detects that
    // its provider baseline changed before it can store stale preconditions.
    if (!successor) resource.version++;
    this.putDraft(resource);

    this.setDecision(actionId, "applied");
    this.removeAction(actionId);
    this.clearApplying(actionId);
    this.pruneDecisions();
  }

  captureFile(bytes: Uint8Array): Promise<GmailForwardSnapshotReference> {
    return this.#files.capture(bytes);
  }

  readFile(file: GmailForwardSnapshotReference): Promise<Uint8Array> {
    return this.#files.read(file);
  }

  /** Delete a retained file unless a pending action or an active draft still references it. */
  releaseFile(file: GmailForwardSnapshotReference | undefined): void {
    if (!file) return;
    if (this.listActions().some(({action}) =>
        actionFileReferences(action).some(other => other.handle === file.handle))) return;
    if (this.listDrafts().some(resource =>
        draftFileReferences(resource).some(other => other.handle === file.handle))) return;
    this.#files.delete(file);
  }

  clearDraftForwardSnapshot(id: string): void {
    const resource = this.getDraft(id);
    if (!resource) return;
    delete resource.forwardSnapshot;
    delete resource.forwardBody;
    delete resource.forwardHtml;
    // Without its source the draft is no longer rebuilt, so its uploads are read back from Gmail.
    if (resource.appliedAttachments) {
      resource.appliedAttachments = withoutFiles(resource.appliedAttachments);
    }
    this.putDraft(resource);
  }

  restoreDraftVersion(
      id: string, submittedVersion: number, previousVersion: number,
      dependencies: readonly number[]): void {
    this.#storage.transactionSync(() => {
      const resource = this.getDraft(id);
      if (resource?.status !== "active" || resource.version !== submittedVersion) return;
      if (dependencies.some(dependency =>
        this.#kv.get<GmailDecision>(this.#decisionKey(dependency)) === "applied")) return;
      resource.version = previousVersion;
      this.putDraft(resource);
    });
  }

  updateDraftForwardContent(id: string, state: GmailDraftState): void {
    const resource = this.getDraft(id);
    if (!resource?.forwardSnapshot) return;
    resource.forwardBody = state.text;
    if (state.html === undefined) delete resource.forwardHtml;
    else resource.forwardHtml = state.html;
    this.putDraft(resource);
  }

  getLabel(id: string): GmailLabelResource | undefined {
    return this.#kv.get<GmailLabelResource>(this.#labelKey(id));
  }

  putLabel(resource: GmailLabelResource): void {
    this.#kv.put(this.#labelKey(resource.logicalId), resource);
  }

  deleteLabel(id: string): void { this.#kv.delete(this.#labelKey(id)); }

  listLabels(): GmailLabelResource[] {
    return [...this.#kv.list<GmailLabelResource>({prefix: "gmail:label:"})].map(([, value]) => value);
  }

  labelForProvider(providerId: string): GmailLabelResource | undefined {
    return this.listLabels().find(resource => resource.providerId === providerId);
  }

  mapLabelToProvider(
      actionId: number, provider: GmailLabelRaw): GmailLabelResource {
    return this.#storage.transactionSync(() => {
      const action = this.getAction(actionId);
      if (action?.type !== "labelCreate" || !this.isApplying(actionId) ||
          action.label.name !== provider.name || provider.type !== "user") {
        throw new Error("The uncertain Gmail label creation changed while it was being reconciled.");
      }
      const resource = this.getLabel(action.label.logicalId);
      if (!resource || resource.status !== "active" || resource.name !== action.label.name) {
        throw new Error("The provisional Gmail label is no longer active.");
      }
      if (resource.providerId && resource.providerId !== provider.id) {
        throw new Error("The Gmail label resource is already mapped to another provider label.");
      }
      const duplicate = this.labelForProvider(provider.id);
      if (duplicate && duplicate.logicalId !== resource.logicalId) {
        throw new Error("The Gmail provider label is already mapped to another local resource.");
      }
      resource.providerId = provider.id;
      resource.name = provider.name;
      this.putLabel(resource);
      return resource;
    });
  }

  admitLabel(id: string): void { this.#kv.put(this.#admittedLabelKey(id), true); }

  isLabelAdmitted(id: string): boolean {
    return this.#kv.get<boolean>(this.#admittedLabelKey(id)) === true;
  }
}

function isDraftAction(action: StoredGmailAction): action is GmailDraftCreateAction |
    GmailDraftUpdateAction | GmailDraftDeleteAction | GmailDraftSendAction {
  return ["draftCreate", "draftUpdate", "draftDelete", "draftSend"].includes(action.type);
}

function isLabelAction(action: StoredGmailAction): action is GmailLabelCreateAction |
    GmailLabelRenameAction | GmailLabelDeleteAction {
  return ["labelCreate", "labelRename", "labelDelete"].includes(action.type);
}

function isLegacyGmailAction(action: StoredGmailAction): action is LegacyGmailAction {
  return action.type === "archive" || action.type === "trash" || action.type === "markRead" ||
    action.type === "markUnread" || action.type === "reply" || action.type === "forward" ||
    (action.type === "send" && !("spec" in action));
}

function actionSourceAttachment(action: StoredGmailAction): GmailSourceAttachment | undefined {
  if (action.type === "draftCreate") return action.sourceAttachment;
  if (action.type === "draftUpdate" || action.type === "draftDelete" ||
      action.type === "draftSend") return action.sourceAttachment;
  if (action.type === "send" && "spec" in action) return action.sourceAttachment;
  return undefined;
}

function actionFileReferences(action: StoredGmailAction): GmailForwardSnapshotReference[] {
  const source = actionSourceAttachment(action);
  const attachments = action.type === "draftCreate" ? action.draft.attachments
    : action.type === "draftUpdate" ? action.after.attachments
    : action.type === "draftSend" ? action.approved.attachments
    : action.type === "send" && "spec" in action ? action.uploadedAttachments ?? [] : [];
  return [...(source ? [source] : []), ...attachments.flatMap(attachment =>
    attachment.file ? [attachment.file] : [])];
}

/** Applied part identities with no retained file, for a draft whose parts are read from Gmail. */
function withoutFiles(
    attachments: NonNullable<GmailDraftResource["appliedAttachments"]>):
    NonNullable<GmailDraftResource["appliedAttachments"]> {
  return attachments.map(({file: _, ...identity}) => identity);
}

function draftFileReferences(resource: GmailDraftResource): GmailForwardSnapshotReference[] {
  if (resource.status !== "active") return [];
  return [...(resource.forwardSnapshot ? [resource.forwardSnapshot] : []),
    ...(resource.appliedAttachments ?? []).flatMap(attachment => attachment.file ? [attachment.file] : [])];
}

function requireCurrentSourceSnapshot(
    snapshot: GmailSourceAttachment | undefined, sourceMessageId: string | undefined):
    GmailSourceAttachment {
  if (!snapshot || typeof (snapshot as Partial<GmailSourceAttachment>).handle !== "string" ||
      !sourceMessageId || snapshot.messageId !== sourceMessageId) {
    throw new Error(
      "This pending forward uses an obsolete source snapshot. Reject and resubmit it.");
  }
  return snapshot;
}

function sendSourceSnapshot(action: GmailSendAction): GmailSourceAttachment | undefined {
  if (action.mode === "forward") {
    return requireCurrentSourceSnapshot(action.sourceAttachment, action.sourceMessageId);
  }
  if (action.sourceAttachment) {
    throw new Error("This pending Gmail send has inconsistent source snapshot metadata.");
  }
  return undefined;
}

function draftSourceSnapshot(action: GmailDraftCreateAction): GmailSourceAttachment | undefined {
  if (action.draft.source?.kind === "forward") {
    const snapshot = requireCurrentSourceSnapshot(
      action.sourceAttachment, action.draft.source.messageId);
    if (action.draft.source.format === "inline") return snapshot;
    const attachment = action.draft.attachments[0];
    if (action.draft.attachments.length !== 1 || !attachment ||
        attachment.contentDigest !== snapshot.digest || attachment.info.size !== snapshot.size ||
        attachment.info.filename !== "forwarded-message.eml" ||
        attachment.info.mimeType !== "message/rfc822" ||
        attachment.info.disposition !== "attachment" || attachment.info.contentId !== undefined) {
      throw new Error(
        "This pending forward draft has inconsistent source snapshot metadata. " +
        "Reject and resubmit it.");
    }
    return snapshot;
  }
  if (action.sourceAttachment) {
    throw new Error("This pending Gmail draft has inconsistent source snapshot metadata.");
  }
  return undefined;
}

function actionResourceId(action: StoredGmailAction): string | undefined {
  if (action.type === "draftCreate") return action.draft.logicalId;
  if (action.type === "draftUpdate" || action.type === "draftDelete" || action.type === "draftSend") {
    return action.draftId;
  }
  if (action.type === "labelCreate") return action.label.logicalId;
  if (action.type === "labelRename" || action.type === "labelDelete") return action.labelId;
  return undefined;
}

function dependenciesFor(store: GmailStore, resourceId: string, kind: "draft" | "label"): number[] {
  const decisions = store.decisions();
  const pending = store.listActions();
  const pendingIds = new Set(pending.map(item => item.id));
  const canonicalId = kind === "draft" ? store.resolveDraftId(resourceId) : resourceId;
  const actions = pending.filter(({action}) => {
    if (kind === "draft") {
      return isDraftAction(action) &&
        store.resolveDraftId(actionResourceId(action)!) === canonicalId;
    }
    return isLabelAction(action) && actionResourceId(action) === canonicalId;
  });
  const terminal = actions.find(item =>
    item.action.type === "draftDelete" || item.action.type === "draftSend" ||
    item.action.type === "labelDelete");
  if (terminal) {
    const operation = terminal.action.type === "draftSend" ? "send" : "deletion";
    throw new Error(
      `This ${kind} already has a pending ${operation}. Resolve that action before ` +
      "submitting another one.");
  }
  const invalid = actions.find(item =>
    "dependsOn" in item.action &&
    item.action.dependsOn?.some(dependency =>
      !pendingIds.has(dependency) && decisions.get(dependency) !== "applied"));
  if (invalid) {
    throw new Error(
      `This ${kind} has a pending action with an invalid prerequisite. Reject that action before ` +
      "submitting another one.");
  }
  return actions.map(item => item.id);
}

function draftPending(store: GmailStore): PendingOverlayAction<GmailDraftOverlayAction>[] {
  const pending: PendingOverlayAction<GmailDraftOverlayAction>[] = [];
  for (const {id, action} of store.listActions()) {
    if (!isDraftAction(action)) continue;
    const logicalId = store.resolveDraftId(actionResourceId(action)!);
    switch (action.type) {
    case "draftCreate":
      pending.push({id, action: {
        type: action.type,
        draft: {...action.draft, logicalId},
        dependsOn: action.dependsOn,
      }});
      break;
    case "draftUpdate":
      pending.push({id, action: {
        type: action.type,
        draftId: logicalId,
        after: {...action.exactAfter ?? action.after, logicalId},
        dependsOn: action.dependsOn,
      }});
      break;
    case "draftDelete":
      pending.push({id, action: {
        type: action.type, draftId: logicalId, dependsOn: action.dependsOn,
      }});
      break;
    case "draftSend":
      pending.push({id, action: {
        type: action.type, draftId: logicalId, dependsOn: action.dependsOn,
      }});
      break;
    }
  }
  return pending;
}

function labelPending(store: GmailStore): PendingOverlayAction<GmailLabelOverlayAction>[] {
  return store.listActions().filter(item => isLabelAction(item.action)) as
    PendingOverlayAction<GmailLabelOverlayAction>[];
}

type PendingGmailActions = ReturnType<GmailStore["listActions"]>;

function labelChangePending(
    actions: PendingGmailActions): PendingOverlayAction<GmailLabelChangeAction>[] {
  return actions.flatMap(({id, action}) =>
    action.type === "messageMutation" || action.type === "archive" || action.type === "trash" ||
        action.type === "markRead" || action.type === "markUnread"
      ? [{id, action}]
      : []);
}

// Outbound actions queued by earlier versions are left out: they fail closed when applied, so
// nothing they describe will be sent.
function outboundPending(
    actions: PendingGmailActions): PendingOverlayAction<GmailOutboundOverlayAction>[] {
  return actions.flatMap(({id, action}) =>
    (action.type === "send" && "spec" in action) || action.type === "draftSend" ||
        action.type === "draftDelete"
      ? [{id, action}]
      : []);
}

/**
 * The pending actions message and thread reads must reflect. An action being applied stays in.
 * For a label change that is harmless: Gmail has made the change or is about to, and patching a
 * label Gmail already changed does nothing. For a send it can show the message twice in its
 * thread, as Gmail's copy and as the pending one, from when Gmail accepts the send until the
 * store records it. That is accepted.
 *
 * Load this before fetching what it will patch. Loaded afterwards, it would miss an action that
 * finished applying during the fetch, and show the fetched state without it.
 */
function loadGmailOverlay(store: GmailStore): GmailOverlay {
  const pending = store.listActions();
  const decisions = store.decisions();
  return {
    generation: store.actionGeneration(),
    labelChanges: pendingLabelChanges(
      labelChangePending(pending), decisions, id => store.getLabel(id)),
    ...pendingOutbound(outboundPending(pending), decisions, Date.now()),
  };
}

// Every header and body the approver reads, as the fields `buildEncodedEmail` writes them from.
type DescribedMessage = {
  from: string;
  replyTo: string[];
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  messageId?: string;
  date?: string;
  inReplyTo?: string;
  references?: string;
  threadId?: string;
  text: string;
  html?: string;
};

// The value `buildEncodedEmail` writes for `value`, or `value` itself when the builder refuses it;
// such an action fails when applied, before anything is sent.
function asSent(value: string, normalize: (value: string) => string): string {
  try {
    return normalize(value);
  } catch {
    return value;
  }
}

function referencesAsSent(references: string): string[] {
  try {
    return normalizeReferencesHeader(references);
  } catch {
    return [references];
  }
}

// The address in a From value, or undefined when it does not parse (the send then fails).
function senderAddress(from: string): string | undefined {
  try {
    return emailRecipientToAddress(from).address;
  } catch {
    return undefined;
  }
}

// A draft's From, which Gmail's own editor may have written in a form the MIME builder would not.
function draftSender(from: string): EmailAddress {
  try {
    return emailRecipientToAddress(from);
  } catch {
    return {address: from};
  }
}

// The sender Gmail's Send mail as settings give outbound mail, read from Gmail afresh.
async function resolveSender(ctx: GmailContext, requested: string | undefined): Promise<GmailSender> {
  return chooseSender(await ctx.api.listSendAs(), {requested});
}

// The Send mail as entry a From names, read from Gmail afresh, or undefined when Gmail does not list
// it. The primary needs no read.
async function sendAsEntry(
    api: GmailApi, from: string, mailbox: string): Promise<Pick<GmailSendAs, "treatAsAlias"> | undefined> {
  const address = senderAddress(from)?.toLowerCase();
  if (address === undefined) return undefined;
  if (address === mailbox.toLowerCase()) return {treatAsAlias: true};
  return (await api.listSendAs()).find(entry => entry.address.toLowerCase() === address);
}

// Gmail sends mail whose From it no longer offers from the primary address instead, quietly. That
// is not what was approved, so a send refuses it first. Answers whether the From is delegated.
async function assertSenderUsable(
    api: GmailApi, from: string, mailbox: string, remedy = ""): Promise<{delegated: boolean}> {
  const entry = await sendAsEntry(api, from, mailbox);
  if (entry) return {delegated: !entry.treatAsAlias};
  throw new Error(
    "Gmail no longer lists this message's From as an address this mailbox can send mail as, so it " +
    `was not sent. Check Gmail's Settings > Accounts > Send mail as.${remedy}`);
}

// Who the approval says a message is from: `mailbox` is the connected primary address, and
// `delegated` marks a From that belongs to someone else (Gmail's "Treat as an alias" is off).
type DescribedSender = {mailbox: string; delegated: boolean};

// Every header the message is written with, its thread placement, and both bodies, exactly as
// they will be sent. The identifiers are shown too: a reply's In-Reply-To and References name the
// message it answers, and every recipient receives them.
// Mail from any address but the connected mailbox says whose it is, naming the mailbox as a field,
// since prose is the gatekeeper's own words.
const DELEGATED_SENDER_PROSE =
  "Sent as another person's address that the connected mailbox may send mail for " +
  "(Gmail's \"Treat as an alias\" is off).";

function describeMessage(
    sender: DescribedSender, intro: string, message: DescribedMessage): ActionDescriptionBuilder {
  const builder = buildDescription(intro).inline("From", message.from);
  const address = senderAddress(message.from);
  if (sender.delegated) {
    builder.prose(DELEGATED_SENDER_PROSE)
      .inline("Connected mailbox", sender.mailbox);
  } else if (address !== undefined && address.toLowerCase() !== sender.mailbox.toLowerCase()) {
    builder.prose("Sent from one of the connected mailbox's Send mail as addresses.")
      .inline("Connected mailbox", sender.mailbox);
  }
  if (message.replyTo.length) builder.list("Reply-To", message.replyTo);
  if (message.to.length) builder.list("To", message.to);
  if (message.cc.length) builder.list("Cc", message.cc);
  if (message.bcc.length) builder.list("Bcc", message.bcc);
  builder.inline("Subject", message.subject);
  if (message.messageId !== undefined) {
    builder.inline("Message-ID", asSent(message.messageId, normalizeMessageIdHeader));
  } else {
    builder.prose("A new Message-ID is generated when this action is applied.");
  }
  if (message.date !== undefined) {
    builder.inline("Date", message.date);
  } else {
    builder.prose("The Date header is set to the time this action is applied.");
  }
  if (message.inReplyTo) {
    builder.inline("In-Reply-To", asSent(message.inReplyTo, normalizeMessageIdHeader));
  }
  if (message.references) builder.list("References", referencesAsSent(message.references));
  if (message.threadId !== undefined) builder.inline("Thread ID", message.threadId);
  builder.verbatim("Plain text", asSent(message.text, normalizeTextBody));
  if (message.html !== undefined) {
    builder.verbatim("HTML", asSent(message.html, normalizeTextBody), "html");
  }
  return builder;
}

// Attachments are described by exact metadata and digest. Workspace-supplied bytes leave the
// description incomplete; files copied unchanged from this provider count as shown.
function describeAttachment(
    builder: ActionDescriptionBuilder, label: string, attachment: {
      filename: string | null; contentType: string; size: number; digest: string | undefined;
      disposition: string | null | undefined; contentId: string | undefined;
      origin?: "provider" | "agent";
    }): void {
  builder.file(label, {
    name: attachment.filename || "(unnamed)",
    mediaType: attachment.contentType,
    size: attachment.size,
    ...(attachment.digest ? {sha256: attachment.digest} : {}),
    origin: attachment.origin ?? "provider",
  });
  builder.inline(`${label} disposition`,
    attachment.disposition === "inline" ? "inline" : "attachment");
  if (attachment.contentId) {
    builder.inline(`${label} Content-ID`, asSent(attachment.contentId, normalizeContentId));
  }
}

async function describeOutboundAttachments(
    builder: ActionDescriptionBuilder,
    attachments: GmailOutboundAttachment[],
): Promise<void> {
  for (const [index, attachment] of attachments.entries()) {
    describeAttachment(builder, `Attachment ${index + 1}`, {
      filename: attachment.filename,
      contentType: attachment.contentType,
      size: atob(attachment.data.replace(/\s/g, "")).length,
      digest: await attachmentDigest(attachment),
      disposition: attachment.disposition,
      contentId: attachment.contentId,
      ...(attachment.origin ? {origin: attachment.origin} : {}),
    });
  }
}

function formatAttachmentBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.round(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

// Native email envelope preview rendered on demand from the submitted `ActionDescription.fields`
// snapshot, preserving delegated/alias `From`, inline-forward bodies, uploaded vs provider
// attachment metadata, and truncated-field honesty with zero provider API calls.
function renderGmailCardFromDescription(description: ActionDescription): SafeHtml | null {
  const fields = description.fields ?? [];
  // Bail out to the verbatim literal request if any envelope header was truncated or cannot be
  // decoded cleanly (including `json`-rerouted headers carrying invisible characters or emoji).
  let incompleteHeader = false;
  const headerText = (label: string): string | undefined => {
    const f = fields.find(item => item.label === label);
    if (!f) return undefined;
    if (f.truncated !== undefined) {
      incompleteHeader = true;
      return undefined;
    }
    if (f.kind === "inline" || f.kind === "text") return f.value;
    if (f.kind === "json") {
      try {
        const parsed: unknown = JSON.parse(f.value);
        if (typeof parsed === "string") return parsed;
      } catch {
        // Fall through to mark incomplete.
      }
      incompleteHeader = true;
    }
    return undefined;
  };
  const headerList = (label: string): string[] => {
    const f = fields.find(item => item.label === label);
    if (!f) return [];
    if (f.truncated !== undefined) {
      incompleteHeader = true;
      return [];
    }
    if (f.kind === "list") return f.items;
    if (f.kind === "inline") return [f.value];
    if (f.kind === "json") {
      try {
        const parsed: unknown = JSON.parse(f.value);
        if (Array.isArray(parsed) && parsed.every((entry): entry is string => typeof entry === "string")) {
          return parsed;
        }
      } catch {
        // Fall through to mark incomplete.
      }
      incompleteHeader = true;
    }
    return [];
  };
  const from = headerText("From");
  const connectedMailbox = headerText("Connected mailbox");
  const to = headerList("To");
  const cc = headerList("Cc");
  const bcc = headerList("Bcc");
  const replyTo = headerList("Reply-To");
  const subject = headerText("Subject");
  if (incompleteHeader) return null;

  const plainField = fields.find(item => item.label === "Plain text");
  let plainText = "";
  if (plainField && plainField.truncated?.shownBytes !== 0) {
    if (plainField.kind === "text" || plainField.kind === "inline") {
      plainText = plainField.value;
    } else if (plainField.kind === "json" && plainField.truncated === undefined) {
      try {
        const parsed: unknown = JSON.parse(plainField.value);
        if (typeof parsed === "string") plainText = parsed;
      } catch {
        plainText = "";
      }
    }
  }
  const htmlField = fields.find(item => item.label === "HTML");
  const htmlBodyNote = htmlField === undefined
    ? undefined
    : htmlField.truncated !== undefined
      ? "HTML body included; not fully shown below."
      : "HTML body included; see Exact request below.";
  const attachments = fields
    .filter((f): f is Extract<ActionField, { kind: "file" }> => f.kind === "file")
    .map(f => ({
      filename: f.name || "(unnamed)",
      size: f.size,
      uploaded: f.origin === "agent",
    }));

  if (from === undefined && subject === undefined && to.length === 0 && plainText === "" && attachments.length === 0) {
    return null;
  }
  // Always show `From` when present so reviewers with multiple Gmail connections (e.g. personal
  // and work) see which mailbox sends the message without opening Exact request.
  const showFrom = from !== undefined;
  const showMailbox = connectedMailbox !== undefined;
  // `describeMessage()` records delegated Send-mail-as (`treatAsAlias: false`) with the shared prose constant.
  const isDelegated = description.description.includes(DELEGATED_SENDER_PROSE);
  const excerpt = cardExcerpt(plainText, 420);
  const hasHeaders = showFrom || showMailbox || to.length > 0 || cc.length > 0 || bcc.length > 0 || replyTo.length > 0;

  return html`<style>.m{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.hdr{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 12px;margin:0;font-size:12.5px;line-height:18px}.hdr dt{color:var(--text-color-kumo-subtle,#666)}.hdr dd{margin:0;display:flex;flex-wrap:wrap;gap:4px;min-width:0;overflow-wrap:anywhere}.pill{display:inline-flex;align-items:center;max-width:100%;min-height:20px;padding:0 7px;border-radius:999px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08));overflow-wrap:anywhere}.sep{height:1px;background:var(--color-kumo-line,rgba(0,0,0,.08))}.subj{margin:0;font-size:15px;line-height:20px;font-weight:600;overflow-wrap:anywhere}.body{margin:0;font-size:13.5px;line-height:20px;white-space:pre-wrap;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}.note{margin:0;font-size:12px;line-height:16px;color:var(--color-kumo-warning,#d97706)}.att{display:flex;flex-wrap:wrap;gap:6px}.chip{display:inline-flex;align-items:center;gap:6px;max-width:100%;padding:3px 8px;border-radius:8px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.1));overflow-wrap:anywhere}.sz{color:var(--text-color-kumo-subtle,#666)}</style><div class="m">${hasHeaders ? html`<dl class="hdr">${showFrom ? html`<dt>From</dt><dd><span class="pill">${from}</span></dd>` : false}${showMailbox ? html`<dt>Mailbox</dt><dd><span class="pill">${connectedMailbox}</span></dd>` : false}${to.length ? html`<dt>To</dt><dd>${to.map(addr => html`<span class="pill">${addr}</span>`)}</dd>` : false}${cc.length ? html`<dt>Cc</dt><dd>${cc.map(addr => html`<span class="pill">${addr}</span>`)}</dd>` : false}${bcc.length ? html`<dt>Bcc</dt><dd>${bcc.map(addr => html`<span class="pill">${addr}</span>`)}</dd>` : false}${replyTo.length ? html`<dt>Reply-To</dt><dd>${replyTo.map(addr => html`<span class="pill">${addr}</span>`)}</dd>` : false}</dl><div class="sep"></div>` : false}${isDelegated ? html`<p class="note">Sending as another person&#39;s address${connectedMailbox ? ` via ${connectedMailbox}` : ""}.</p>` : false}<p class="subj">${subject || "(no subject)"}</p>${excerpt ? html`<p class="body">${excerpt}</p>` : false}${htmlBodyNote ? html`<p class="note">${htmlBodyNote}</p>` : false}${attachments.length ? html`<div class="att">${attachments.map(att => html`<span class="chip">${att.filename} <span class="sz">${formatAttachmentBytes(att.size)}${att.uploaded ? " (uploaded)" : ""}</span></span>`)}</div>` : false}</div>`;
}

// Every field the message carries, exactly as it will be sent. `threadId` is the Gmail thread the
// send is placed in, when it has one.
async function describeOutboundMessage(
    sender: DescribedSender, intro: string, message: GmailOutboundMessage,
    threadId?: string): Promise<ActionDescriptionBuilder> {
  const builder = describeMessage(sender, intro, {
    from: message.from,
    replyTo: message.replyTo,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    messageId: message.messageId,
    ...(message.inReplyTo ? {inReplyTo: message.inReplyTo} : {}),
    ...(message.references ? {references: message.references} : {}),
    ...(threadId !== undefined ? {threadId} : {}),
    text: message.body,
    ...(message.html !== undefined ? {html: message.html} : {}),
  });
  await describeOutboundAttachments(builder, message.attachments);
  return builder;
}

function outboundSpec(message: GmailOutboundMessage, attachments = message.attachments): GmailOutboundSpec {
  return {
    from: message.from,
    replyTo: message.replyTo,
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    text: message.body,
    ...(message.html !== undefined ? {html: message.html} : {}),
    messageId: message.messageId,
    ...(message.inReplyTo ? {inReplyTo: message.inReplyTo} : {}),
    ...(message.references ? {references: message.references} : {}),
    attachments,
  };
}

function inlineForwardSpec(
    message: GmailOutboundMessage, body: string | undefined,
    options: GmailComposeOptions): GmailOutboundSpec {
  return {
    ...outboundSpec(message, []),
    text: body ?? "",
    ...(options.html !== undefined ? {html: options.html} : {}),
  };
}

function validateForwardFields(
    message: GmailOutboundMessage, body: string | undefined,
    options: GmailComposeOptions): void {
  validateOutboundFields(message, message.subject, body ?? "", options.html);
}

function hexDigest(digest: ArrayBuffer): string {
  return [...new Uint8Array(digest)].map(value => value.toString(16).padStart(2, "0")).join("");
}

async function digestBytes(bytes: Uint8Array): Promise<string> {
  return hexDigest(await crypto.subtle.digest("SHA-256", bytes));
}

function assertSafeDraftSize(message: GmailMessageRaw): void {
  if (base64UrlDecodedByteLength(message.raw) > MAX_GMAIL_DRAFT_MIME_BYTES) {
    throw new Error(
      `This Gmail draft exceeds the ${MAX_GMAIL_DRAFT_MIME_BYTES}-byte safe modification limit.`);
  }
}

async function parseSafeGmailDraft(message: GmailMessageRaw): Promise<GmailParsedDraft> {
  assertSafeDraftSize(message);
  return parseGmailDraft(message);
}

// Unprefixed persisted hashes used the old parser's calendar and encoded-part canonicalization.
// Never try that weaker representation for a versioned, byte-exact precondition.
async function matchesGmailFingerprint(
    message: GmailMessageRaw, expected: string, parsed: GmailParsedDraft): Promise<boolean> {
  if (isVersionedGmailFingerprint(expected)) {
    return await gmailDraftFingerprint(parsed, message.threadId) === expected;
  }
  if (!/^[a-f0-9]{64}$/.test(expected)) return false;
  const legacy = await parseLegacyGmailDraft(message);
  return unversionedGmailFingerprint(await gmailDraftFingerprint(legacy, message.threadId)) === expected;
}

async function readDraftProviderBaseline(
    api: GmailApi, store: GmailStore, actionId: number,
    receipt: GmailDraftWriteReceipt, approved: ApprovedDraftOutput): Promise<GmailDraftProviderBaseline> {
  let current: GmailDraftRaw;
  try {
    current = await api.getDraft(receipt.draftId);
  } catch (error) {
    if (error instanceof GmailApiError && error.status === 404) {
      store.markDraftWriteMissing(actionId, receipt);
    }
    throw error;
  }
  if (current.id !== receipt.draftId) {
    throw new Error(
      "The Gmail draft revision changed before its provider-normalized state could be recorded.");
  }
  const parsed = await parseSafeGmailDraft(current.message);
  const fingerprint = await gmailDraftFingerprint(parsed, current.message.threadId);
  const provider = {message: current.message, parsed};
  const {exactState, ...output} = await exactDraftOutput(api, store, approved, provider);
  const revised = current.message.id !== receipt.messageId;
  const expectedThreadId = receipt.threadId ?? approved.state.threadId;
  if (revised && (!expectedThreadId || current.message.threadId !== expectedThreadId)) {
    throw new Error(
      "The Gmail draft revision changed before its provider-normalized state could be recorded.");
  }
  // Only an unverified receipt or a later revision needs proof that Gmail holds this write.
  if ((receipt.unverified || revised) &&
      !await holdsDraftOutput(api, store, approved, provider, fingerprint, {exactState, ...output})) {
    throw new Error(
      "The Gmail draft revision changed before its provider-normalized state could be recorded.");
  }
  return {
    draftId: current.id,
    messageId: current.message.id,
    threadId: current.message.threadId,
    fingerprint,
    ...output,
    appliedAttachments: await captureDraftAttachmentIdentities(
      exactState.attachments, parsed, current.message.id),
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).match(/.{1,76}/g)?.join("\r\n") ?? "";
}

/** Capture each upload's exact bytes. On failure, releases whatever this call captured. */
async function captureUploadedAttachments(
    store: GmailStore, inputs: readonly GmailAttachmentInput[] = []):
    Promise<GmailUploadedAttachment[]> {
  const captured: GmailUploadedAttachment[] = [];
  try {
    for (const input of inputs) {
      const {filename, mimeType, content} = normalizeGmailAttachmentInput(input);
      const file = await store.captureFile(new Uint8Array(content));
      captured.push({
        key: `${UPLOADED_ATTACHMENT_KEY_PREFIX}${file.handle}`,
        info: {filename, mimeType, size: file.size, disposition: "attachment", readable: true},
        contentDigest: file.digest,
        file,
      });
    }
    return captured;
  } catch (error) {
    for (const attachment of captured) store.releaseFile(attachment.file);
    throw error;
  }
}

/** Whether this binding uploaded the part, whether it or Gmail now holds the bytes. */
function isUploadedAttachment(attachment: Pick<GmailDraftAttachmentState, "key">): boolean {
  return attachment.key.startsWith(UPLOADED_ATTACHMENT_KEY_PREFIX);
}

/** Read an uploaded file back as the input it was captured from. */
async function uploadedInput(
    store: GmailStore, info: GmailAttachmentInfo,
    file: GmailForwardSnapshotReference): Promise<GmailAttachmentInput> {
  const bytes = await store.readFile(file);
  return {filename: info.filename ?? "", mimeType: info.mimeType, content: bytes.buffer as ArrayBuffer};
}

/** The uploaded files among `attachments`, in order, read back as inputs. */
function uploadedInputs(
    store: GmailStore, attachments: readonly GmailDraftAttachmentState[]):
    Promise<GmailAttachmentInput[]> {
  return Promise.all(attachments.flatMap(({info, file}) =>
    file ? [uploadedInput(store, info, file)] : []));
}

/** A provider draft revision and its byte-exact parse. */
type GmailProviderDraft = {message: GmailMessageRaw; parsed: GmailParsedDraft};

// A draft's non-upload attachments in state order, each matched exactly, once, against the parts
// the provider draft currently holds. With `legacy`, historical digests may also match through
// the legacy parse of the same parts.
async function correlateDraftAttachments(
    attachments: readonly GmailDraftAttachmentState[], provider: GmailProviderDraft | undefined,
    legacy: boolean): Promise<Array<{part: GmailOutboundAttachment; digest: string} | undefined>> {
  const parts = provider?.parsed.attachments ?? [];
  const digests = await Promise.all(parts.map(attachmentDigest));
  let legacyParts: GmailOutboundAttachment[] | undefined;
  let legacyDigests: string[] | undefined;
  const used = new Set<number>();
  const matches: Array<{part: GmailOutboundAttachment; digest: string} | undefined> = [];
  for (const attachment of attachments) {
    if (attachment.file) {
      matches.push(undefined);
      continue;
    }
    let index = parts.findIndex((part, candidate) => !used.has(candidate) &&
      matchesDraftAttachment(attachment, part, digests[candidate]));
    if (index < 0 && provider && legacy) {
      legacyParts ??= (await parseLegacyGmailDraft(provider.message)).attachments;
      legacyDigests ??= await Promise.all(legacyParts.map(attachmentDigest));
      index = legacyParts.findIndex((part, candidate) => !used.has(candidate) &&
        matchesDraftAttachment(attachment, part, legacyDigests![candidate]));
    }
    if (index < 0 || !parts[index]) {
      throw new Error("This draft's attachment no longer matches its approved snapshot.");
    }
    used.add(index);
    matches.push({part: parts[index], digest: digests[index]});
  }
  return matches;
}

// Re-key historical attachment state, which matches only through the legacy parse, to the
// provider's exact parts. Never call it for byte-exact state: it would adopt whatever bytes the
// provider now holds that the legacy parse cannot tell apart.
async function refreshLegacyDraftAttachments(
    state: GmailDraftState, provider: GmailProviderDraft): Promise<GmailDraftState> {
  const matches = await correlateDraftAttachments(state.attachments, provider, true);
  let changed = false;
  const attachments = state.attachments.map((attachment, index) => {
    const match = matches[index];
    if (!match || (matchesDraftAttachment(attachment, match.part, match.digest) &&
        attachment.info.disposition === (match.part.disposition ?? null))) return attachment;
    changed = true;
    return {
      ...attachment,
      contentDigest: match.digest,
      info: {
        ...attachment.info,
        mimeType: match.part.contentType,
        disposition: match.part.disposition ?? null,
        size: atob(match.part.data.replace(/\s/g, "")).length,
      },
    };
  });
  return changed ? {...state, attachments} : state;
}

// A draft's attachments in state order: uploads from their retained bytes, every other part from
// the provider draft, matched through the legacy parse only for historical attachment state.
async function materializeDraftAttachments(
    store: GmailStore, state: GmailDraftState,
    provider?: GmailProviderDraft, legacy = false): Promise<GmailOutboundAttachment[]> {
  const matches = await correlateDraftAttachments(state.attachments, provider, legacy);
  return Promise.all(state.attachments.map(async (attachment, index) => attachment.file
    ? gmailAttachmentInputToOutbound(await uploadedInput(store, attachment.info, attachment.file))
    // A file the agent uploaded is still one when Gmail holds it: an approval shows none of it.
    : {...matches[index]!.part, ...(isUploadedAttachment(attachment) ? {origin: "agent" as const} : {})}));
}

/** A draft write's approved state, its inline-forward snapshot, and their output fingerprint. */
type ApprovedDraftOutput = {
  state: GmailDraftState;
  snapshot: GmailSourceAttachment | undefined;
  fingerprint: string;
  /** Staged before fingerprints were versioned, so its write may have come from the old MIME builder. */
  historical: boolean;
  /** Its attachment digests predate byte-exact parsing; see `hasHistoricalAttachments`. */
  historicalAttachments: boolean;
  /** The state already re-keyed to the provider's exact parts, when recorded before the write. */
  exactState?: GmailDraftState;
};

/**
 * The approved output as the provider draft holds it: `exactState` re-keys historical attachment
 * digests to the provider's exact parts, and `legacyOutputFingerprint` is the precondition a
 * pre-upgrade successor recorded. Byte-exact attachment state is never re-keyed, and the
 * historical output is rebuilt only for a historical write or a pre-upgrade successor.
 */
async function exactDraftOutput(
    api: GmailApi, store: GmailStore, approved: ApprovedDraftOutput, provider?: GmailProviderDraft) {
  // A forward's source parts are written from its retained snapshot, not matched to the provider.
  const exactState = approved.exactState ??
    (provider && approved.historicalAttachments && !approved.snapshot
      ? await refreshLegacyDraftAttachments(approved.state, provider) : approved.state);
  const historical = approved.historical ||
    hasUnversionedDraftAction(store, store.resolveDraftId(approved.state.logicalId));
  return {
    exactState,
    outputFingerprint: exactState === approved.state ? approved.fingerprint
      : await draftOutputFingerprint(api, store, exactState, approved.snapshot),
    ...(historical ? {legacyOutputFingerprint: await draftOutputFingerprint(
      api, store, approved.state, approved.snapshot, true)} : {}),
  };
}

/** Whether a pending action on this draft was staged under an unprefixed precondition. */
function hasUnversionedDraftAction(store: GmailStore, canonicalId: string): boolean {
  return store.listActions().some(({action}) =>
    (action.type === "draftUpdate" || action.type === "draftDelete" || action.type === "draftSend") &&
    store.resolveDraftId(action.draftId) === canonicalId && !isVersionedGmailFingerprint(
      action.type === "draftUpdate" ? action.expectedBefore : action.expectedSnapshot));
}

/**
 * Whether the provider revision, whose byte-exact fingerprint is `fingerprint`, holds the approved
 * write's output. A state fingerprint keeps the state's attachment order, but the writer emits
 * inline parts first, so a mismatch is checked against the MIME the write emits. The old MIME
 * builder rewrote calendar and encoded parts, so a historical write is recognized by its
 * historical fingerprint.
 */
async function holdsDraftOutput(
    api: GmailApi, store: GmailStore, approved: ApprovedDraftOutput, provider: GmailProviderDraft,
    fingerprint: string,
    output: {exactState: GmailDraftState; outputFingerprint: string; legacyOutputFingerprint?: string}):
    Promise<boolean> {
  if (fingerprint === output.outputFingerprint) return true;
  const emitted = await draftWriteMessage(api, store, output.exactState, approved.snapshot, provider);
  const parsed = await parseGmailDraft({
    id: "draft-write", threadId: output.exactState.threadId ?? "draft-write", internalDate: "0",
    raw: emitted.raw,
  });
  return fingerprint === await gmailDraftFingerprint(parsed, output.exactState.threadId) ||
    (approved.historical && output.legacyOutputFingerprint !== undefined &&
      await matchesGmailFingerprint(provider.message, output.legacyOutputFingerprint, provider.parsed));
}

/** The MIME a draft create or update writes for `state`. */
async function draftWriteMessage(
    api: GmailApi, store: GmailStore, state: GmailDraftState,
    snapshot: GmailSourceAttachment | undefined, provider?: GmailProviderDraft):
    Promise<GmailOutboundMessage> {
  return api.buildOutbound(snapshot
    ? await exactSpecWithSource(api, store, draftSpec(state), snapshot,
      state.source?.format === "inline", await uploadedInputs(store, state.attachments))
    : draftSpec(state, await materializeDraftAttachments(store, state, provider)));
}

async function captureSourceAttachment(
    store: GmailStore, source: GmailMessageRaw,
    message: GmailOutboundMessage): Promise<GmailSourceAttachment> {
  const bytes = decodeBase64UrlToBytes(source.raw);
  const snapshot = await store.captureFile(bytes);
  const originals = message.attachments.filter(attachment => !attachment.origin).length;
  return {
    ...snapshot,
    messageId: source.id,
    description: originals > 0
      ? `Inline forward includes ${originals} original attachment(s).`
      : "Inline forward includes the original message body.",
  };
}

function materializeSourceAttachment(
    bytes: Uint8Array, snapshot: GmailSourceAttachment): GmailOutboundAttachment {
  if (bytes.byteLength !== snapshot.size || bytes.byteLength > MAX_GMAIL_FORWARD_SOURCE_BYTES) {
    throw new Error("The stored forward source no longer matches its approved attachment snapshot.");
  }
  return {
    filename: "forwarded-message.eml",
    contentType: snapshot.contentType ?? "message/rfc822",
    data: bytesToBase64(bytes),
    disposition: "attachment",
    description: snapshot.description,
  };
}

function validateDraftState(draft: GmailDraftState): void {
  const recipients = [...draft.to, ...draft.cc, ...draft.bcc];
  validateGmailRecipientMaximum(recipients);
  for (const recipient of recipients) validateGmailAddress(recipient);
  validateGmailSubject(draft.subject);
  validateGmailBodyAlternatives(draft.text, draft.html);
  if (new TextEncoder().encode(JSON.stringify(draft)).byteLength > 96 * 1024) {
    throw new Error("This Gmail draft is too large to stage safely for approval.");
  }
}

function validateDraftPatch(patch: GmailDraftPatch): void {
  if (patch.text !== undefined) validateGmailBody(patch.text);
  if (patch.html !== undefined && patch.html !== null) validateGmailBody(patch.html);
  if (patch.text !== undefined && patch.html !== undefined && patch.html !== null) {
    validateGmailBodyAlternatives(patch.text, patch.html);
  }
}

function validateDraftRecipientPatch(
    draft: GmailDraftState, patch: Partial<GmailNormalizedRecipients>): void {
  const fields = ["to", "cc", "bcc"] as const;
  const effective = {
    to: patch.to ?? draft.to,
    cc: patch.cc ?? draft.cc,
    bcc: patch.bcc ?? draft.bcc,
  };
  for (const field of fields) {
    if (patch[field] === undefined) continue;
    const otherAddresses = new Set(fields.filter(other => other !== field)
      .flatMap(other => effective[other])
      .map(recipient => emailRecipientToAddress(recipient).address.toLowerCase()));
    if (effective[field].some(recipient =>
      otherAddresses.has(emailRecipientToAddress(recipient).address.toLowerCase()))) {
      throw new Error("A Gmail draft recipient cannot appear in more than one of To, Cc, or Bcc.");
    }
  }
}

async function attachmentDigest(attachment: GmailOutboundAttachment): Promise<string> {
  const encoded = attachment.data.replace(/\s/g, "");
  return digestBytes(Uint8Array.from(atob(encoded), char => char.charCodeAt(0)));
}

function matchesDraftAttachment(
    attachment: GmailDraftAttachmentState, part: GmailOutboundAttachment, digest: string): boolean {
  // MIMEText emits a regular attachment disposition when the imported part omitted it.
  return digest === attachment.contentDigest &&
    (part.filename || null) === attachment.info.filename &&
    part.contentType === attachment.info.mimeType &&
    (part.disposition ?? "attachment") === (attachment.info.disposition ?? "attachment") &&
    sameContentId(part.contentId, attachment.info.contentId);
}

// An imported part may carry a bare Content-ID; the writer always emits it bracketed, and Gmail's
// part listing strips the brackets, so the bracket-free value identifies a part.
function sameContentId(left: string | undefined, right: string | undefined): boolean {
  return left?.trim().replace(/^<(.*)>$/, "$1") === right?.trim().replace(/^<(.*)>$/, "$1");
}

// Correlate once against Gmail's actual MIME order, including on write-receipt reconciliation.
// Equal metadata is not enough: another attachment can have the same name and size.
async function captureDraftAttachmentIdentities(
    attachments: readonly GmailDraftAttachmentState[], parsed: GmailParsedDraft,
    messageId: string): Promise<NonNullable<GmailDraftResource["appliedAttachments"]>> {
  const digests = await Promise.all(parsed.attachments.map(attachmentDigest));
  const used = new Set<number>();
  return parsed.attachments.map((part, index) => {
    const match = attachments.findIndex((attachment, candidate) => !used.has(candidate) &&
      matchesDraftAttachment(attachment, part, digests[index]));
    if (match < 0) return {key: `provider-${messageId}-${index}`};
    used.add(match);
    const attachment = attachments[match];
    const {key, contentDigest, file} = attachment;
    return {key, ...(file ? {contentDigest, file}
      : isUploadedAttachment(attachment) ? {contentDigest} : {})};
  });
}

// The identity of part `index` of provider revision `messageId`. Parts of the revision this
// gatekeeper last wrote keep the keys, and retained upload files, they were written with.
function providerAttachmentIdentity(
    resource: GmailDraftResource, messageId: string,
    index: number): NonNullable<GmailDraftResource["appliedAttachments"]>[number] {
  return (resource.attachmentMessageId === messageId
    ? resource.appliedAttachments?.[index] : undefined) ?? {key: `provider-${messageId}-${index}`};
}

async function parsedDraftToState(
    logicalId: string, resource: GmailDraftResource, draft: GmailDraftRaw,
    parsed: GmailParsedDraft, fallbackFrom: string): Promise<GmailDraftState> {
  const attachments: GmailDraftAttachmentState[] = await Promise.all(parsed.attachments.map(
    async (attachment, index) => {
      const encoded = attachment.data.replace(/\s/g, "");
      const size = atob(encoded).length;
      const contentDigest = await attachmentDigest(attachment);
      const applied = providerAttachmentIdentity(resource, draft.message.id, index);
      return {
        key: applied.key,
        info: {
          filename: attachment.filename || null,
          mimeType: attachment.contentType,
          size,
          disposition: attachment.disposition ?? null,
          ...(attachment.contentId ? {contentId: attachment.contentId} : {}),
          readable: size <= MAX_GMAIL_ATTACHMENT_BYTES,
        },
        contentDigest,
        ...(applied.file && applied.contentDigest === contentDigest ? {file: applied.file} : {}),
      };
    }));
  const inlineForward = resource.source?.kind === "forward" && resource.source.format === "inline" &&
    resource.forwardSnapshot;
  return {
    logicalId,
    providerId: draft.id,
    from: parsed.from ?? fallbackFrom,
    replyTo: parsed.replyTo,
    messageId: draft.message.id,
    threadId: draft.message.threadId,
    to: parsed.to,
    cc: parsed.cc,
    bcc: parsed.bcc,
    ...(parsed.date !== undefined ? {date: parsed.date} : {}),
    subject: parsed.subject,
    text: inlineForward && resource.forwardBody !== undefined ? resource.forwardBody : parsed.text,
    ...(inlineForward && resource.forwardHtml !== undefined
      ? {html: resource.forwardHtml}
      : !inlineForward && parsed.html !== undefined ? {html: parsed.html} : {}),
    ...(parsed.messageId ? {rfcMessageId: parsed.messageId} : {}),
    ...(parsed.inReplyTo ? {inReplyTo: parsed.inReplyTo} : {}),
    ...(parsed.references ? {references: parsed.references} : {}),
    timestamp: Number(draft.message.internalDate) || resource.createdAt,
    ...(resource.source ? {source: resource.source} : {}),
    attachments,
    version: resource.version,
  };
}

function parsedDraftSnapshotToState(
    logicalId: string, resource: GmailDraftResource, draft: GmailDraftFull,
    parsed: GmailParsedDraftSnapshot, fallbackFrom: string): GmailDraftState {
  const inlineForward = resource.source?.kind === "forward" && resource.source.format === "inline" &&
    resource.forwardSnapshot;
  return {
    logicalId,
    providerId: draft.id,
    from: parsed.from ?? fallbackFrom,
    replyTo: parsed.replyTo,
    messageId: draft.message.id,
    threadId: draft.message.threadId,
    to: parsed.to,
    cc: parsed.cc,
    bcc: parsed.bcc,
    ...(parsed.date !== undefined ? {date: parsed.date} : {}),
    subject: parsed.subject,
    text: inlineForward && resource.forwardBody !== undefined ? resource.forwardBody : parsed.text,
    ...(inlineForward && resource.forwardHtml !== undefined
      ? {html: resource.forwardHtml}
      : !inlineForward && parsed.html !== undefined ? {html: parsed.html} : {}),
    ...(parsed.messageId ? {rfcMessageId: parsed.messageId} : {}),
    ...(parsed.inReplyTo ? {inReplyTo: parsed.inReplyTo} : {}),
    ...(parsed.references ? {references: parsed.references} : {}),
    timestamp: Number(draft.message.internalDate) || resource.createdAt,
    ...(resource.source ? {source: resource.source} : {}),
    attachments: parsed.attachments.map((snapshot, index) => {
      const {key, contentDigest, file} = providerAttachmentIdentity(resource, draft.message.id, index);
      return {key, info: snapshot.info, ...(contentDigest ? {contentDigest} : {}), ...(file ? {file} : {})};
    }),
    version: resource.version,
  };
}

function draftInfo(state: GmailDraftState): GmailDraftInfo {
  return {
    id: state.logicalId,
    ...(state.messageId ? {messageId: state.messageId} : {}),
    ...(state.threadId ? {threadId: state.threadId} : {}),
    from: draftSender(state.from),
    to: state.to.map(emailRecipientToAddress),
    cc: state.cc.map(emailRecipientToAddress),
    bcc: state.bcc.map(emailRecipientToAddress),
    subject: state.subject,
    timestamp: new Date(state.timestamp),
    ...(state.source ? {
      source: {kind: state.source.kind, messageId: state.source.messageId},
    } : {}),
  };
}

function draftSpec(
    state: GmailDraftState, attachments: GmailOutboundAttachment[] = []): GmailOutboundSpec {
  return {
    from: state.from,
    replyTo: state.replyTo,
    to: state.to,
    cc: state.cc,
    bcc: state.bcc,
    ...(state.date !== undefined ? {date: state.date} : {}),
    subject: state.subject,
    text: state.text,
    ...(state.html !== undefined ? {html: state.html} : {}),
    messageId: state.rfcMessageId ?? newGmailMessageId(),
    ...(state.inReplyTo ? {inReplyTo: state.inReplyTo} : {}),
    ...(state.references ? {references: state.references} : {}),
    attachments,
  };
}

function pendingForwardSnapshot(
    store: GmailStore, logicalId: string): GmailSourceAttachment | undefined {
  const resource = store.getDraft(logicalId);
  if (resource?.source?.kind === "forward" && resource.forwardSnapshot) {
    return {
      ...resource.forwardSnapshot,
      messageId: resource.source.messageId,
      description: "Inline forward source snapshot.",
    };
  }
  // Skipped like the overlay skips them: an action built on a rejected one never applies, and
  // its snapshot would rebuild the forward on top of a body Gmail may already have.
  const decisions = store.decisions();
  const actions = store.listActions()
    .filter(({action}) => isDraftAction(action) &&
      store.resolveDraftId(actionResourceId(action)!) === logicalId &&
      !(action.dependsOn ?? []).some(id => decisions.get(id) === "rejected"))
    .toReversed();
  for (const {action} of actions) {
    const snapshot = actionSourceAttachment(action);
    if (snapshot) return snapshot;
  }
  return undefined;
}

// The draft's attachment list as this binding last wrote or queued it, read without Gmail: the
// revision recorded at the last write, replaced by each valid pending create or update, in the
// same order `overlayGmailDraft` applies them. Undefined once the draft is inactive or pending
// deletion or send.
function localDraftAttachments(
    store: GmailStore, logicalId: string):
    readonly Pick<GmailDraftAttachmentState, "key" | "file">[] | undefined {
  const resource = store.getDraft(logicalId);
  if (resource?.status !== "active") return undefined;
  const decisions = store.decisions();
  let attachments: readonly Pick<GmailDraftAttachmentState, "key" | "file">[] =
    resource.appliedAttachments ?? [];
  for (const {action} of draftPending(store)) {
    if ((action.dependsOn ?? []).some(id => decisions.get(id) === "rejected")) continue;
    if (action.type === "draftCreate") {
      if (action.draft.logicalId === logicalId) attachments = action.draft.attachments;
    } else if (action.draftId === logicalId) {
      if (action.type !== "draftUpdate") return undefined;
      attachments = action.after.attachments;
    }
  }
  return attachments;
}

async function inlineForwardMessage(
    api: GmailApi, store: GmailStore, state: GmailDraftState,
    snapshot: GmailSourceAttachment, historical = false): Promise<GmailOutboundMessage> {
  return api.buildForwardFromBytes(
      {from: state.from, replyTo: state.replyTo}, await store.readFile(snapshot), state.to, state.text, {
    cc: state.cc,
    bcc: state.bcc,
    ...(state.html !== undefined ? {html: state.html} : {}),
    attachments: await uploadedInputs(store, state.attachments),
  }, state.rfcMessageId, state.subject, state.date, historical);
}

/**
 * An inline forward's attachment state, each part paired with the part its rebuilt output emits:
 * source parts by their exact bytes, else (for bytes the old builder normalized) in order by
 * metadata, then uploads in order. State captured from the old builder's output can hold parts
 * it duplicated, so metadata comes from the rebuilt part, and a source part the rebuild does not
 * emit is dropped.
 */
async function rebuiltForwardAttachments(
    attachments: readonly GmailDraftAttachmentState[], rebuilt: GmailOutboundMessage):
    Promise<Array<{attachment: GmailDraftAttachmentState; part: GmailOutboundAttachment}>> {
  const sourceParts = rebuilt.attachments.length - attachments.filter(attachment => attachment.file).length;
  const digests = await Promise.all(rebuilt.attachments.slice(0, sourceParts).map(attachmentDigest));
  const used = new Set<number>();
  const claim = (attachment: GmailDraftAttachmentState, exact: boolean) => {
    const index = rebuilt.attachments.findIndex((part, candidate) =>
      candidate < sourceParts && !used.has(candidate) &&
      (!exact || digests[candidate] === attachment.contentDigest) &&
      matchesForwardPartMetadata(part, attachment));
    if (index >= 0) used.add(index);
    return index;
  };
  // Metadata alone cannot tell same-named parts apart, so exact bytes claim their parts first.
  const exact = attachments.map(attachment => attachment.file ? -1 : claim(attachment, true));
  let upload = sourceParts;
  return attachments.flatMap((attachment, position) => {
    const index = attachment.file ? upload++ : exact[position] >= 0 ? exact[position] : claim(attachment, false);
    const part = rebuilt.attachments[index];
    if (index < 0 || !part) return [];
    const size = atob(part.data.replace(/\s/g, "")).length;
    return [{attachment: {...attachment, info: {
      ...attachment.info, mimeType: part.contentType, size, readable: size <= MAX_GMAIL_ATTACHMENT_BYTES,
    }}, part}];
  });
}

function matchesForwardPartMetadata(
    part: GmailOutboundAttachment, attachment: GmailDraftAttachmentState): boolean {
  return (part.filename || null) === attachment.info.filename &&
    (part.disposition ?? "attachment") === (attachment.info.disposition ?? "attachment") &&
    sameContentId(part.contentId, attachment.info.contentId) &&
    part.contentType.split(";")[0].trim().toLowerCase() ===
      attachment.info.mimeType.split(";")[0].trim().toLowerCase();
}

async function draftOutputFingerprint(
    api: GmailApi, store: GmailStore, state: GmailDraftState,
    snapshot?: GmailSourceAttachment, legacy = false): Promise<string> {
  let fingerprint: string;
  if (state.source?.kind === "forward" && state.source.format === "inline" && snapshot) {
    // A historical fingerprint describes what the old builder wrote, not the current builder.
    const message = await inlineForwardMessage(api, store, state, snapshot, legacy);
    const parsed = await (legacy ? parseLegacyGmailDraft : parseGmailDraft)({
      id: "forward-snapshot", threadId: state.threadId ?? "forward-snapshot",
      internalDate: "0", raw: message.raw,
    });
    fingerprint = await gmailDraftFingerprint(parsed, state.threadId);
  } else {
    fingerprint = await gmailDraftStateFingerprint(state);
  }
  return legacy ? unversionedGmailFingerprint(fingerprint) : fingerprint;
}

/**
 * The fingerprint a fresh action expects the draft to have in Gmail. An inline forward's output is
 * rebuilt from its retained source, but one created before fingerprints were versioned is held in
 * Gmail as the old MIME builder wrote it. When nothing is queued ahead of the action and Gmail's
 * revision matches the rebuilt output's historical fingerprint, the action expects that exact
 * revision instead.
 */
async function freshDraftPrecondition(
    ctx: GmailContext, loaded: LoadedGmailDraftBase & {resource: GmailDraftResource},
    snapshot: GmailSourceAttachment | undefined): Promise<string> {
  const fingerprint = await draftOutputFingerprint(ctx.api, ctx.store, loaded.state, snapshot);
  const provider = loaded.provider;
  if (!snapshot || !provider ||
      dependenciesFor(ctx.store, loaded.resource.logicalId, "draft").length > 0) {
    return fingerprint;
  }
  const current = await gmailDraftFingerprint(provider.parsed, provider.message.threadId);
  if (current === fingerprint) return fingerprint;
  const historical = await draftOutputFingerprint(ctx.api, ctx.store, loaded.state, snapshot, true);
  return await matchesGmailFingerprint(provider.message, historical, provider.parsed)
    ? current : fingerprint;
}

const SYSTEM_LABEL_IDS: GmailSystemLabel[] = [
  "INBOX", "TRASH", "SPAM", "UNREAD", "STARRED", "IMPORTANT", "SENT", "DRAFT", "CHAT",
  "CATEGORY_PRIMARY", "CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS",
  "CATEGORY_UPDATES", "CATEGORY_FORUMS",
];
const SYSTEM_LABELS = new Set<string>(SYSTEM_LABEL_IDS);

function publicLabels(ids: string[], labels: GmailLabelRaw[], resources: GmailLabelResource[]): GmailLabel[] {
  const byProvider = new Map(resources.filter(item => item.providerId)
    .map(item => [item.providerId!, item]));
  const byId = new Map(labels.map(label => [label.id, label]));
  const result: GmailLabel[] = [];
  for (const id of ids) {
    if (SYSTEM_LABELS.has(id)) {
      result.push({id, name: id as GmailSystemLabel, type: "system"});
      continue;
    }
    const resource = byProvider.get(id);
    const label = byId.get(resource?.logicalId ?? id) ?? byId.get(id);
    if (!label || label.type !== "user") continue;
    result.push({
      id: resource?.logicalId ?? id,
      name: label?.name ?? resource?.name ?? id,
      type: "custom",
    });
  }
  return result;
}

/** What reading a binding's mail needs. */
type GmailReadContext = {
  api: GmailApi;
  store: GmailStore;
  selfEmail: string;
  /**
   * The mailbox owner's Google account subject, which every read reports (see
   * gmailUserSubresourceId).
   */
  accountSubject: string;
  searchQuery?: string;
  labelId?: string;
  labelName?: string;
  restricted: boolean;
  providerLabels(): Promise<GmailLabelRaw[]>;
  /** Converts a PDF attachment to its text, or `undefined` where the deployment cannot. */
  convertPdf: PdfConverter | undefined;
};

/** What every capability of this binding shares, over one approval queue. */
type GmailContext = GmailReadContext & {
  approvalQueue: SharedApprovalQueue;
  /** Bind `hook` to new mail in `threadId`, or to what the binding lists when undefined. */
  subscribe(threadId: string | undefined, hook: RpcStub<GmailMessageHookTarget>): Promise<void>;
};

async function submitAction(
    ctx: GmailContext, action: GmailAction,
    description: {title: string} & RenderedDescription,
    onFailure?: () => void): Promise<number> {
  const id = ctx.store.submit(action);
  try {
    await ctx.approvalQueue.submitAction(id, {
      ...description,
      implementsRevert: false,
      ...gmailAutoApprovalMetadata(action),
    });
    return id;
  } catch (error) {
    // A concurrent child may already reference this ID. Preserve an explicit rejection until all
    // such children are resolved rather than letting a missing prerequisite look applied.
    ctx.store.setDecision(id, "rejected");
    ctx.store.removeAction(id);
    onFailure?.();
    ctx.store.pruneDecisions();
    throw error;
  }
}

// Retains the uploads for the queued send. A failed submission releases them: `submitAction`
// removes the action it stored, and anything captured before that is released here.
async function submitSendAction(
    ctx: GmailContext, action: GmailSendAction, description: {title: string} & RenderedDescription,
    inputs: readonly GmailAttachmentInput[] = []): Promise<void> {
  const uploadedAttachments = await captureUploadedAttachments(ctx.store, inputs);
  try {
    await submitAction(ctx, {...action, uploadedAttachments}, description);
  } catch (error) {
    for (const attachment of uploadedAttachments) ctx.store.releaseFile(attachment.file);
    throw error;
  }
}

type GmailLabelSnapshot = {labels: GmailLabelRaw[]; resources: GmailLabelResource[]};

async function currentLabels(ctx: GmailReadContext): Promise<GmailLabelSnapshot> {
  const provider = await ctx.providerLabels();
  const resources = ctx.store.listLabels();
  return {
    labels: overlayGmailLabels(provider, resources, labelPending(ctx.store), ctx.store.decisions()),
    resources,
  };
}

// Every message's metadata is returned through here, so no read can skip the pending changes.
// They are applied with the same label resources the result is rendered from, so a label names
// one thing in both even when its creation was applied while this read was fetching.
//
// A message waiting to be sent comes through too, as `PendingSentMessage.info`. It has no thread
// when Gmail will only assign one on sending it.
async function messageInfo(
    ctx: GmailContext, provider: Omit<GmailMessageInfoRaw, "threadId"> & {threadId?: string},
    overlay: GmailOverlay, snapshot?: GmailLabelSnapshot): Promise<GmailMessageInfo> {
  const current = snapshot ?? await currentLabels(ctx);
  const raw = overlayMessageInfo(overlay, provider, current.resources);
  return {
    id: raw.id,
    ...(raw.threadId !== undefined ? {threadId: raw.threadId} : {}),
    from: raw.from,
    to: raw.to,
    cc: raw.cc,
    ...(raw.bcc.length ? {bcc: raw.bcc} : {}),
    subject: raw.subject,
    timestamp: raw.timestamp,
    labels: publicLabels(raw.labelIds, current.labels, current.resources),
  };
}

// Mail waiting to be sent into a thread shows wherever the delivered message would: always to a
// whole-mailbox capability, and to a restricted one only when its scope admits that very message.
function admitsPending(scope: GmailCapabilityScope): (sent: PendingSentMessage) => boolean {
  return sent => gmailScopeAllowsMessage(scope, sent.rfcMessageId);
}

// Every thread summary is built here. A thread has no labels of its own, so its `labels` and
// `unread` are recomputed from its messages once the pending changes are applied to them. Its
// count, latest message, participants and timestamp take in the mail waiting to be sent into it
// that `scope` admits.
async function threadInfo(
    ctx: GmailContext, provider: GmailThreadMetadataRaw, overlay: GmailOverlay,
    scope: GmailCapabilityScope, snapshot?: GmailLabelSnapshot): Promise<GmailThreadInfo> {
  const current = snapshot ?? await currentLabels(ctx);
  const {labelIds, ...info} = summarizeGmailThread(
    provider.id, provider.snippet,
    overlayThreadMessages(
      overlay, provider.id, provider.messages, current.resources, admitsPending(scope)));
  return {...info, labels: publicLabels(labelIds, current.labels, current.resources)};
}

/** A thread summary, and the `GmailOverlay.generation` it was computed against. */
type GmailThreadSummary = {info: GmailThreadInfo; generation: number};

function admitReturnedLabels(ctx: GmailContext, labels: readonly GmailLabel[]): void {
  if (!ctx.restricted) return;
  for (const label of labels) ctx.store.admitLabel(label.id);
}

function applyingDraftCreates(store: GmailStore): Array<{
  id: number;
  action: GmailDraftCreateAction;
}> {
  return store.listActions().flatMap(({id, action}) =>
    action.type === "draftCreate" && store.isApplying(id) ? [{id, action}] : []);
}

function applyingDraftCreateForMessageId(
    store: GmailStore, rfcMessageId: string | undefined): {
      id: number;
      action: GmailDraftCreateAction;
    } | undefined {
  if (!rfcMessageId) return undefined;
  const matches = applyingDraftCreates(store).filter(
    ({action}) => action.draft.rfcMessageId === rfcMessageId);
  if (matches.length > 1) {
    throw new Error("Multiple uncertain Gmail draft creates have the same Message-ID.");
  }
  return matches[0];
}

async function mapMatchingApplyingDraftCreate(
    api: GmailApi, store: GmailStore, provider: GmailDraftRaw,
    parsed?: GmailParsedDraft): Promise<GmailDraftResource | undefined> {
  const current = parsed ?? await parseSafeGmailDraft(provider.message);
  const matched = applyingDraftCreateForMessageId(store, current.messageId);
  if (!matched) return undefined;
  const create = matched.action;
  const resource = store.getDraft(create.draft.logicalId);
  if (!resource || resource.status !== "active") {
    throw new Error("The uncertain Gmail draft create no longer has an active local resource.");
  }
  if (resource.providerId && resource.providerId !== provider.id) {
    throw new Error("The uncertain Gmail draft create is already mapped to another provider draft.");
  }
  const approved = await approvedCreateOutput(api, store, create);
  const providerDraft = {message: provider.message, parsed: current};
  if (!await holdsDraftOutput(api, store, approved, providerDraft,
      await gmailDraftFingerprint(current, provider.message.threadId),
      await exactDraftOutput(api, store, approved, providerDraft))) {
    throw new Error("A discovered Gmail draft has the approved Message-ID but different content.");
  }
  const mapped = store.mapDraftToProvider(resource.logicalId, provider.id, matched.id);
  // Listing has verified both identity and content. Persist the provider receipt so a later retry
  // can finish reconciliation without creating another draft.
  store.setDraftWriteReceipt(matched.id, {
    draftId: provider.id,
    messageId: provider.message.id,
    threadId: provider.message.threadId,
  });
  return mapped;
}

/** A create's approved output; a create staged before `exactOutput` is verified historically too. */
async function approvedCreateOutput(
    api: GmailApi, store: GmailStore, action: GmailDraftCreateAction): Promise<ApprovedDraftOutput> {
  const snapshot = draftSourceSnapshot(action);
  return {
    state: action.draft, snapshot, historical: !action.exactOutput, historicalAttachments: false,
    fingerprint: await draftOutputFingerprint(api, store, action.draft, snapshot),
  };
}

async function ensureProviderDraft(
    ctx: GmailContext, draft: GmailDraftRef): Promise<GmailDraftResource> {
  let mapped = ctx.store.draftForProvider(draft.id);
  if (applyingDraftCreates(ctx.store).length > 0) {
    let provider: GmailDraftRaw | undefined;
    let rfcMessageId: string | undefined;
    if (draft.message?.id) {
      const metadata = await ctx.api.getMessageMetadata(draft.message.id);
      rfcMessageId = metadata.payload?.headers?.find(
        header => header.name.toLowerCase() === "message-id")?.value.trim();
    } else {
      provider = await ctx.api.getDraft(draft.id);
      rfcMessageId = (await parseSafeGmailDraft(provider.message)).messageId;
    }
    if (applyingDraftCreateForMessageId(ctx.store, rfcMessageId)) {
      provider ??= await ctx.api.getDraft(draft.id);
      const reconciled = await mapMatchingApplyingDraftCreate(ctx.api, ctx.store, provider);
      if (reconciled) return reconciled;
    }
    mapped = ctx.store.draftForProvider(draft.id);
  }
  if (mapped) return mapped;
  const resource: GmailDraftResource = {
    logicalId: draft.id,
    providerId: draft.id,
    createdAt: Date.now(),
    status: "active",
    version: 0,
  };
  ctx.store.putDraft(resource);
  return resource;
}

/** `provider` holds the draft's exact revision when its parts were captured; `full` is the part listing otherwise. */
type LoadedGmailDraftBase = {
  state: GmailDraftState;
  provider?: GmailProviderDraft;
  full?: GmailDraftFull;
};

async function loadDraftBase(
    ctx: GmailContext, resource: GmailDraftResource, captureAttachments: boolean):
    Promise<LoadedGmailDraftBase | undefined> {
  if (resource.status === "rejected") throw new Error("This provisional Gmail draft was rejected.");
  if (resource.status === "deleted") throw new Error("This Gmail draft has been deleted.");
  if (resource.status === "sent") throw new Error("This Gmail draft has already been sent.");
  if (!resource.providerId) return undefined;
  if (captureAttachments) {
    const snapshot = await ctx.api.getDraftFull(resource.providerId);
    if ((snapshot.message.sizeEstimate ?? 0) > MAX_GMAIL_DRAFT_MIME_BYTES) {
      throw new Error(
        `This Gmail draft exceeds the ${MAX_GMAIL_DRAFT_MIME_BYTES}-byte safe modification limit.`);
    }
    const draft = await ctx.api.getDraft(resource.providerId);
    const parsed = await parseSafeGmailDraft(draft.message);
    return {state: await parsedDraftToState(resource.logicalId, resource, draft, parsed, ctx.selfEmail),
      provider: {message: draft.message, parsed}};
  }
  const full = await ctx.api.getDraftFull(resource.providerId);
  return {state: parsedDraftSnapshotToState(
    resource.logicalId, resource, full, await ctx.api.parseDraftSnapshot(full.message),
    ctx.selfEmail), full};
}

async function loadSimulatedDraft(
    ctx: GmailContext, logicalId: string,
    captureAttachments = false): Promise<LoadedGmailDraftBase & {resource: GmailDraftResource}> {
  const canonicalId = ctx.store.resolveDraftId(logicalId);
  const resource = ctx.store.getDraft(canonicalId);
  if (!resource) throw new Error("Unknown Gmail draft capability.");
  const providerId = resource.providerId;
  const version = resource.version;
  let loaded: LoadedGmailDraftBase | undefined;
  try {
    loaded = await loadDraftBase(ctx, resource, captureAttachments);
  } catch (error) {
    if (!(error instanceof GmailApiError && error.status === 404 && providerId)) throw error;
    const current = ctx.store.getDraft(canonicalId);
    if (!current || current.logicalId !== canonicalId || current.providerId !== providerId ||
        current.version !== version || current.status !== "active") {
      throw new Error(
        "The Gmail draft changed identity while it was being read. Retry it.", {cause: error});
    }
    if (ctx.store.hasApplyingDraftSend(canonicalId)) {
      throw new Error("This Gmail draft has an uncertain send outcome.", {cause: error});
    }
    current.status = "deleted";
    current.version++;
    ctx.store.putDraft(current);
    ctx.store.clearDraftForwardSnapshot(canonicalId);
    throw new Error("This Gmail draft has been deleted.", {cause: error});
  }
  const resolvedAfterRead = ctx.store.resolveDraftId(logicalId);
  const current = ctx.store.getDraft(resolvedAfterRead);
  if (resolvedAfterRead !== canonicalId || !current || current.logicalId !== canonicalId ||
      current.providerId !== providerId || current.version !== version ||
      current.status !== resource.status) {
    throw new Error("The Gmail draft changed identity while it was being read. Retry it.");
  }
  let state = overlayGmailDraft(
    canonicalId, loaded?.state, draftPending(ctx.store), ctx.store.decisions());
  if (!state) throw new Error("This Gmail draft is pending deletion or send.");
  // Only a pending pre-upgrade update contributes attachment digests that need re-keying. An inline
  // forward's source parts are rebuilt from its retained snapshot instead.
  if (loaded?.provider && !current.forwardSnapshot && hasHistoricalDraftUpdate(ctx.store, canonicalId)) {
    state = await refreshLegacyDraftAttachments(state, loaded.provider);
  }
  return {...loaded, state, resource: current};
}

/** Whether a pending update on this draft carries pre-upgrade attachment state. */
function hasHistoricalDraftUpdate(store: GmailStore, canonicalId: string): boolean {
  return store.listActions().some(({action}) => action.type === "draftUpdate" &&
    store.resolveDraftId(action.draftId) === canonicalId && hasHistoricalAttachments(action));
}

async function walkRestrictedMessages(
    ctx: GmailContext, visit: (messages: readonly GmailMessageRef[]) => boolean,
    allowPartial = false): Promise<void> {
  if (!ctx.restricted) throw new Error("Expected a restricted Gmail binding.");
  const labelIds = ctx.labelId ? [ctx.labelId] : undefined;
  if (!ctx.searchQuery && !labelIds) throw new Error("Restricted Gmail binding has no restriction.");
  const seenTokens = new Set<string>();
  let pages = 0;
  let pageToken: string | undefined;
  do {
    const result = await ctx.api.listMessages(
      GMAIL_RESTRICTED_THREAD_PROVIDER_PAGE_SIZE, ctx.searchQuery, pageToken, labelIds);
    if (visit(result.messages)) return;
    pages++;
    pageToken = result.nextPageToken;
    if (pageToken) {
      if (seenTokens.has(pageToken)) throw new Error("Gmail returned a repeated page token.");
      seenTokens.add(pageToken);
      if (pages === MAX_GMAIL_RESTRICTED_THREAD_PROVIDER_PAGES) {
        if (allowPartial) return;
        throw new Error("The Gmail restriction contains too many messages to verify this capability.");
      }
    }
  } while (pageToken);
}

async function messagesAvailableThroughRestriction(
    ctx: GmailContext, soughtMessageIds: ReadonlySet<string>): Promise<Set<string>> {
  const remaining = new Set(soughtMessageIds);
  const matched = new Set<string>();
  await walkRestrictedMessages(ctx, messages => {
    for (const message of messages) {
      if (remaining.delete(message.id)) matched.add(message.id);
    }
    return remaining.size === 0;
  });
  return matched;
}

async function messageStillAvailable(ctx: GmailContext, messageId: string): Promise<boolean> {
  if (!ctx.restricted) return true;
  const matched = await messagesAvailableThroughRestriction(ctx, new Set([messageId]));
  return matched.has(messageId);
}

async function sourceStillAvailable(ctx: GmailContext, source: GmailDraftSource): Promise<boolean> {
  return messageStillAvailable(ctx, source.messageId);
}

async function restrictedThreadMessageIds(ctx: GmailContext, threadId: string): Promise<string[]> {
  const matched = new Set<string>();
  await walkRestrictedMessages(ctx, messages => {
    for (const message of messages) {
      if (message.threadId === threadId) matched.add(message.id);
    }
    if (matched.size > MAX_GMAIL_RESTRICTED_THREAD_MESSAGES) {
      throw new Error(
        `This restricted Gmail thread contains more than ` +
        `${MAX_GMAIL_RESTRICTED_THREAD_MESSAGES} messages.`);
    }
    return false;
  }, true);
  return [...matched];
}

async function restrictedThreadScope(
    ctx: GmailContext, threadId: string,
    sentMessageIds: readonly string[] = [],
    knownRestrictedMessageIds?: readonly string[]): Promise<GmailCapabilityScope> {
  const restrictedMessageIds = knownRestrictedMessageIds ??
    await restrictedThreadMessageIds(ctx, threadId);
  if (!restrictedMessageIds.length && !sentMessageIds.length) {
    throw new Error("This Gmail thread is not available through this restricted binding.");
  }
  const thread = await ctx.api.getThread(threadId);
  if (thread.id !== threadId) throw new Error("Gmail thread identity changed unexpectedly.");
  if (thread.messages.length > MAX_GMAIL_RESTRICTED_THREAD_MESSAGES) {
    throw new Error(
      `This restricted Gmail thread contains more than ` +
      `${MAX_GMAIL_RESTRICTED_THREAD_MESSAGES} messages.`);
  }
  const messageIds = [...new Set(thread.messages.map(message => message.id))];
  const admitted = messageIds.filter(messageId => restrictedMessageIds.includes(messageId));
  for (const messageId of sentMessageIds) {
    if (messageIds.includes(messageId) && ctx.store.isSentMessage(messageId) &&
        !admitted.includes(messageId)) {
      admitted.push(messageId);
    }
  }
  if (!admitted.length) {
    throw new Error("This Gmail thread is not available through this restricted binding.");
  }
  for (let i = 0; i < admitted.length; i += 5) {
    await Promise.all(admitted.slice(i, i + 5).map(async messageId => {
      const metadata = await ctx.api.getMessageMetadata(messageId);
      if (metadata.threadId !== threadId) {
        throw new Error("Gmail message thread identity changed unexpectedly.");
      }
      return undefined;
    }));
  }
  return gmailRestrictedScope(admitted);
}

function effectiveListQuery(ctx: GmailReadContext, caller?: string): string | undefined {
  return combineGmailQueries(ctx.searchQuery, caller);
}

function listLabelIds(ctx: GmailReadContext, defaultInbox: boolean): string[] | undefined {
  if (ctx.labelId) return [ctx.labelId];
  if (defaultInbox && !ctx.searchQuery) return ["INBOX"];
  return undefined;
}

/** What a list asks Gmail for, and the label conditions its results must hold to stay listed. */
type GmailListRequest = {
  query: string | undefined;
  labelIds: string[] | undefined;
  /**
   * Checked against every entry once pending changes are applied, so a list drops what the caller
   * moved out of it. That also drops a stale entry from Gmail's search index, which lags behind
   * label changes. Entries are only ever dropped: one moved into the list appears once Gmail
   * returns it.
   */
  predicates: LabelPredicate[];
};

function listRequest(
    ctx: GmailReadContext, defaultInbox: boolean, callerQuery?: string): GmailListRequest {
  const query = effectiveListQuery(ctx, callerQuery);
  const labelIds = listLabelIds(ctx, defaultInbox);
  return {
    query,
    labelIds,
    predicates: compileListFilter({
      labelIds,
      // Kept apart, not as the combined query, so each is checked as its own list of terms.
      queries: [ctx.searchQuery, callerQuery].filter(part => part !== undefined),
      includeSpamTrash: shouldIncludeSpamTrash(query, labelIds),
    }),
  };
}

function disposeEntryTargets<Entry>(
    entries: readonly Entry[], target: (entry: Entry) => ApprovalQueueRpcTarget): void {
  for (const entry of entries) {
    try {
      target(entry)[Symbol.dispose]();
    } catch {
      // Continue releasing the rest of the unreturned page.
    }
  }
}

// A cursor page's Gmail reads, five at a time.
async function fetchInBatches<Item, Result>(
    items: readonly Item[], fetch: (item: Item) => Promise<Result>): Promise<Result[]> {
  const results: Result[] = [];
  for (let i = 0; i < items.length; i += 5) {
    results.push(...await Promise.all(items.slice(i, i + 5).map(fetch)));
  }
  return results;
}

type OwnedGmailMessageEntry = Omit<GmailMessageEntry, "message"> & {message: GmailMessageStub};
type OwnedGmailThreadEntry = Omit<GmailThreadEntry, "thread"> & {thread: GmailThreadStub};
type OwnedGmailDraftEntry = Omit<GmailDraftEntry, "draft"> & {draft: GmailDraftStub};

function gmailMessageCursor(
    ctx: GmailContext, request: GmailListRequest,
    capabilityScope: GmailCapabilityScope): Cursor<GmailMessageEntry> {
  return new RpcCursor(new CursorPager<{
    id: string;
    threadId: string;
    snippet?: string;
    }, OwnedGmailMessageEntry>({
    provider: "Gmail",
    async fetchPage(pageToken) {
      const page = await ctx.api.listMessages(20, request.query, pageToken, request.labelIds);
      return {items: page.messages, nextPageToken: page.nextPageToken};
    },
    async buildEntries(messages) {
      const entries: OwnedGmailMessageEntry[] = [];
      try {
        if (messages.length === 0) return entries;
        const overlay = loadGmailOverlay(ctx.store);
        // A draft's message can turn up in search results. One that is being sent or deleted is
        // gone as far as reads go, and may be gone from Gmail by the time it is fetched.
        const shown = messages.filter(ref => !overlay.hiddenMessageIds.has(ref.id));
        const fetched = await fetchInBatches(shown, async ref => ({
          ref,
          provider: parseGmailMessageMetadata(await ctx.api.getMessageMetadata(ref.id)),
        }));
        // One label snapshot filters and renders the whole page. It is taken once the page's
        // metadata is in, as overlayMessageInfo() requires; the overlay was loaded before it.
        const labels = await currentLabels(ctx);
        for (const {ref, provider} of fetched) {
          if (!messageMayMatch(
              overlayMessageInfo(overlay, provider, labels.resources).labelIds,
              request.predicates)) {
            continue;
          }
          const info = await messageInfo(ctx, provider, overlay, labels);
          const scope = capabilityScope.kind === "mailbox"
            ? capabilityScope
            : gmailRestrictedScope([ref.id]);
          entries.push({info, message: new GmailMessageStub(ctx, ref.id, ref.threadId, scope)});
        }
        return entries;
      } catch (error) {
        disposeEntryTargets(entries, entry => entry.message);
        throw error;
      }
    },
    authorize: async entries => {
      await ctx.approvalQueue.authorizeObservation({
        title: `Read ${entries.length} Gmail messages`,
        description: "Fetch the next page of Gmail message results.",
      });
      for (const entry of entries) admitReturnedLabels(ctx, entry.info.labels);
    },
    disposeEntries: entries =>
      disposeEntryTargets(entries, entry => entry.message),
  }), ctx.approvalQueue);
}

function gmailFullThreadCursor(
    ctx: GmailContext, request: GmailListRequest): Cursor<GmailThreadEntry> {
  return new RpcCursor(new CursorPager<{id: string; snippet?: string}, OwnedGmailThreadEntry>({
    provider: "Gmail",
    async fetchPage(pageToken) {
      const page = await ctx.api.listThreads(20, request.query, pageToken, request.labelIds);
      return {items: page.threads, nextPageToken: page.nextPageToken};
    },
    async buildEntries(threads) {
      const entries: OwnedGmailThreadEntry[] = [];
      try {
        if (threads.length === 0) return entries;
        const overlay = loadGmailOverlay(ctx.store);
        const fetched = await fetchInBatches(threads, async thread => ({
          thread,
          provider: await ctx.api.getThreadMetadata(thread.id),
        }));
        // After the page's metadata, as in gmailMessageCursor().
        const labels = await currentLabels(ctx);
        for (const {thread, provider} of fetched) {
          // Judged by the messages of Gmail's that the thread still shows. A draft message
          // that is being sent or deleted must not keep the thread listed. Nor must mail
          // waiting to be sent: Gmail did not match it, and it could only keep a thread listed
          // that the caller moved out. So a thread whose only message was such a draft is gone,
          // even when the summary would show the message the draft is being sent as.
          const matched = overlayThreadMessages(
            overlay, provider.id, provider.messages, labels.resources, () => false);
          if (matched.length === 0 || !threadMayMatch(matched, request.predicates)) continue;
          const info = {
            ...await threadInfo(ctx, provider, overlay, GMAIL_MAILBOX_SCOPE, labels),
            ...(thread.snippet !== undefined ? {snippet: thread.snippet} : {}),
          };
          entries.push({
            info,
            thread: new GmailThreadStub(
              ctx, thread.id, GMAIL_MAILBOX_SCOPE, {info, generation: overlay.generation}),
          });
        }
        return entries;
      } catch (error) {
        disposeEntryTargets(entries, entry => entry.thread);
        throw error;
      }
    },
    authorize: async entries => {
      await ctx.approvalQueue.authorizeObservation({
        title: `Read ${entries.length} Gmail threads`,
        description: "Fetch the next page of Gmail thread results.",
      });
      for (const entry of entries) admitReturnedLabels(ctx, entry.info.labels);
    },
    disposeEntries: entries =>
      disposeEntryTargets(entries, entry => entry.thread),
  }), ctx.approvalQueue);
}

async function collectRestrictedThreadGroups(
    ctx: GmailContext, query: string | undefined,
    labelIds: string[] | undefined): Promise<Array<{threadId: string; messages: GmailMessageRef[]}>> {
  const messages: GmailMessageRef[] = [];
  const seenTokens = new Set<string>();
  let pages = 0;
  let pageToken: string | undefined;
  do {
    pages++;
    const page = await ctx.api.listMessages(
      GMAIL_RESTRICTED_THREAD_PROVIDER_PAGE_SIZE, query, pageToken, labelIds);
    const total = messages.length + page.messages.length;
    if (total > MAX_GMAIL_RESTRICTED_THREAD_MESSAGES ||
        (total >= MAX_GMAIL_RESTRICTED_THREAD_MESSAGES && page.nextPageToken)) {
      throw new Error(
        `This restricted Gmail thread search matches more than ` +
        `${MAX_GMAIL_RESTRICTED_THREAD_MESSAGES} messages. Narrow the query or use searchMessages().`);
    }
    messages.push(...page.messages);
    pageToken = page.nextPageToken;
    if (pageToken) {
      if (pages >= MAX_GMAIL_RESTRICTED_THREAD_PROVIDER_PAGES) {
        throw new Error(
          `Gmail returned more than ${MAX_GMAIL_RESTRICTED_THREAD_PROVIDER_PAGES} pages while ` +
          "collecting restricted thread results. Narrow the query or use searchMessages().");
      }
      if (seenTokens.has(pageToken)) throw new Error("Gmail returned a repeated page token.");
      seenTokens.add(pageToken);
    }
  } while (pageToken);
  return groupGmailMessagesByThread(messages);
}

function gmailRestrictedThreadCursor(
    ctx: GmailContext, request: GmailListRequest): Cursor<GmailThreadEntry> {
  let pendingGroups: Promise<Array<{threadId: string; messages: GmailMessageRef[]}>> | undefined;
  const getGroups = async () => {
    if (!pendingGroups) {
      pendingGroups = collectRestrictedThreadGroups(ctx, request.query, request.labelIds);
    }
    const current = pendingGroups;
    try {
      return await current;
    } catch (error) {
      if (pendingGroups === current) pendingGroups = undefined;
      throw error;
    }
  };
  return new RpcCursor(new CursorPager<{
    threadId: string;
    messages: GmailMessageRef[];
  }, OwnedGmailThreadEntry>({
    provider: "Gmail",
    async fetchPage(pageToken) {
      const groups = await getGroups();
      const offset = pageToken === undefined ? 0 : Number(pageToken);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > groups.length) {
        throw new Error("Invalid internal Gmail thread cursor position.");
      }
      const items = groups.slice(offset, offset + GMAIL_RESTRICTED_THREAD_RESULT_PAGE_SIZE);
      const nextOffset = offset + items.length;
      return {
        items,
        ...(nextOffset < groups.length ? {nextPageToken: String(nextOffset)} : {}),
      };
    },
    async buildEntries(groups) {
      const entries: OwnedGmailThreadEntry[] = [];
      try {
        if (groups.length === 0) return entries;
        const overlay = loadGmailOverlay(ctx.store);
        const fetched: Array<{
          group: typeof groups[number];
          metadata: Array<{ref: GmailMessageRef; info: GmailMessageInfoRaw}>;
        }> = [];
        for (const group of groups) {
          // Leaving out a draft message that is being sent or deleted, as gmailMessageCursor().
          const shown = group.messages.filter(ref => !overlay.hiddenMessageIds.has(ref.id));
          fetched.push({group, metadata: await fetchInBatches(shown, async ref => ({
            ref,
            info: parseGmailMessageMetadata(await ctx.api.getMessageMetadata(ref.id)),
          }))});
        }
        // After the page's metadata, as in gmailMessageCursor().
        const labels = await currentLabels(ctx);
        for (const {group, metadata} of fetched) {
          // The group is the messages Gmail matched, so each is checked on its own. Narrowing the
          // thread's scope to the ones still listed is always safe.
          const listed = metadata.filter(item => messageMayMatch(
            overlayMessageInfo(overlay, item.info, labels.resources).labelIds,
            request.predicates));
          const first = listed[0];
          if (!first) continue;
          // The scope names only messages Gmail matched, so the summary leaves out mail waiting
          // to be sent into the thread. A delivered reply counts here only if it matches the
          // binding's restriction, which is not evaluated locally.
          const scope = gmailRestrictedScope(listed.map(item => item.info.id));
          const info = await threadInfo(ctx, {
            id: group.threadId,
            snippet: first.ref.snippet,
            messages: listed.map(item => item.info),
          }, overlay, scope, labels);
          entries.push({
            info,
            thread: new GmailThreadStub(
              ctx, group.threadId, scope, {info, generation: overlay.generation}),
          });
        }
        return entries;
      } catch (error) {
        disposeEntryTargets(entries, entry => entry.thread);
        throw error;
      }
    },
    authorize: async entries => {
      await ctx.approvalQueue.authorizeObservation({
        title: `Read ${entries.length} restricted Gmail threads`,
        description: "Fetch matching messages grouped into scope-preserving thread capabilities.",
      });
      for (const entry of entries) admitReturnedLabels(ctx, entry.info.labels);
    },
    disposeEntries: entries =>
      disposeEntryTargets(entries, entry => entry.thread),
  }), ctx.approvalQueue);
}

/**
 * What a search- or label-scoped binding answers a whole-mailbox method with: which connection
 * has the method, and how the user makes one. `instead` names what this binding offers in its
 * place, when it offers anything.
 */
function wholeMailboxOnlyError(method: string, instead = ""): Error {
  return new Error(
    `${method}() needs a whole-mailbox Gmail connection, and this one is limited to a search or a ` +
    `label.${instead} To use ${method}(), connect Gmail again with "All Gmail" as its mailbox ` +
    "scope (https://mail.google.com/mail/).");
}

const REPLY_INSTEAD_OF_SEND =
  " To answer a message this connection can read, use that message's reply() or replyAll().";
const REPLY_DRAFT_INSTEAD_OF_DRAFT =
  " To draft an answer to a message this connection can read, use that message's createReplyDraft().";

@validateRpc()
class GmailSessionImpl extends ApprovalQueueRpcTarget implements GmailSession {
  #ctx: GmailContext;

  constructor(ctx: GmailContext) {
    super(ctx.approvalQueue);
    this.#ctx = ctx;
  }

  async getMailboxAddress(): Promise<EmailAddress> {
    await this.#ctx.approvalQueue.authorizeObservation({
      title: "Read Gmail mailbox address",
      description: "Read the email address of the connected Gmail mailbox.",
    });
    return {address: this.#ctx.selfEmail};
  }

  async listSendAsAddresses(): Promise<GmailSendAsAddress[]> {
    const sendAs = await this.#ctx.api.listSendAs();
    await this.#ctx.approvalQueue.authorizeObservation({
      title: "List Gmail Send mail as addresses",
      description: `Read the ${sendAs.length} addresses the connected Gmail mailbox can send mail as.`,
    });
    return sendAs.map(({address, displayName, isPrimary, isDefault}) =>
      ({address, ...(displayName ? {displayName} : {}), isPrimary, isDefault}));
  }

  // Cursor creation discloses nothing; each page authorizes its own observation when fetched.
  async listThreads(): Promise<Cursor<GmailThreadEntry>> {
    const request = listRequest(this.#ctx, true);
    return this.#ctx.restricted
      ? gmailRestrictedThreadCursor(this.#ctx, request)
      : gmailFullThreadCursor(this.#ctx, request);
  }

  async searchThreads(query: string): Promise<Cursor<GmailThreadEntry>> {
    const request = listRequest(this.#ctx, false, query);
    return this.#ctx.restricted
      ? gmailRestrictedThreadCursor(this.#ctx, request)
      : gmailFullThreadCursor(this.#ctx, request);
  }

  async search(query: string): Promise<Cursor<GmailThreadEntry>> {
    return this.searchThreads(query);
  }

  async listMessages(): Promise<Cursor<GmailMessageEntry>> {
    return gmailMessageCursor(
      this.#ctx, listRequest(this.#ctx, true),
      this.#ctx.restricted ? gmailRestrictedScope([]) : GMAIL_MAILBOX_SCOPE);
  }

  async searchMessages(query: string): Promise<Cursor<GmailMessageEntry>> {
    return gmailMessageCursor(
      this.#ctx, listRequest(this.#ctx, false, query),
      this.#ctx.restricted ? gmailRestrictedScope([]) : GMAIL_MAILBOX_SCOPE);
  }

  // getMessage/getThread/getDraft record no observation: the caller already holds an opaque,
  // high-entropy ID, so confirming it exists tells them nothing. The stub's reads log themselves.
  async getMessage(id: string): Promise<GmailMessage> {
    let providerId = id;
    let sentThroughBinding = false;
    if (GMAIL_PROVIDER_ID_RE.test(providerId)) {
      sentThroughBinding = this.#ctx.store.isSentMessage(providerId);
    } else {
      let normalizedId: string;
      try {
        normalizedId = `<${gmailMessageIdQueryValue(id)}>`;
      } catch {
        throw new Error("Invalid Gmail message ID.");
      }
      const receipt = this.#ctx.store.sentMessageByRfcMessageId(normalizedId);
      if (!receipt) {
        // Mail this binding is still waiting to send: Gmail has no ID for it to be opened by.
        if (loadGmailOverlay(this.#ctx.store).sent.some(
            sent => sent.rfcMessageId === normalizedId)) {
          return new GmailPendingMessageStub(this.#ctx, normalizedId);
        }
        throw new Error("Unknown Gmail message ID.");
      }
      providerId = receipt.providerId;
      sentThroughBinding = true;
    }
    if (!sentThroughBinding && !await messageStillAvailable(this.#ctx, providerId)) {
      throw new Error("This Gmail message is not available through this restricted binding.");
    }
    let metadata: GmailMessageFull;
    try {
      metadata = await this.#ctx.api.getMessageMetadata(providerId);
    } catch (error) {
      if (this.#ctx.restricted && error instanceof GmailApiError && error.status === 404) {
        throw new Error(
          "This Gmail message is not available through this restricted binding.", {cause: error});
      }
      throw error;
    }
    if (metadata.id !== providerId) throw new Error("Gmail message identity changed unexpectedly.");
    const info = parseGmailMessageMetadata(metadata);
    const scope = this.#ctx.restricted ? gmailRestrictedScope([providerId]) : GMAIL_MAILBOX_SCOPE;
    return new GmailMessageStub(this.#ctx, providerId, info.threadId, scope, undefined, info);
  }

  async getThread(id: string): Promise<GmailThread> {
    if (!GMAIL_PROVIDER_ID_RE.test(id)) throw new Error("Invalid Gmail thread ID.");
    if (!this.#ctx.restricted) {
      const overlay = loadGmailOverlay(this.#ctx.store);
      const info = await threadInfo(
        this.#ctx, await this.#ctx.api.getThreadMetadata(id), overlay, GMAIL_MAILBOX_SCOPE);
      return new GmailThreadStub(
        this.#ctx, id, GMAIL_MAILBOX_SCOPE, {info, generation: overlay.generation});
    }
    const admitted = await restrictedThreadMessageIds(this.#ctx, id);
    if (!admitted.length) {
      throw new Error("This Gmail thread is not available through this restricted binding.");
    }
    let scope: GmailCapabilityScope;
    try {
      scope = await restrictedThreadScope(this.#ctx, id, [], admitted);
    } catch (error) {
      if (error instanceof GmailApiError && error.status === 404) {
        throw new Error(
          "This Gmail thread is not available through this restricted binding.", {cause: error});
      }
      throw error;
    }
    return new GmailThreadStub(this.#ctx, id, scope);
  }

  async send(
      to: string[], subject: string, body: string, options: GmailComposeOptions = {}): Promise<string> {
    if (this.#ctx.restricted) {
      throw wholeMailboxOnlyError("send", REPLY_INSTEAD_OF_SEND);
    }
    const sender = await resolveSender(this.#ctx, options.from);
    const message = this.#ctx.api.buildSendRaw(sender, to, subject, body, options);
    validateOutboundFields(message, message.subject, message.body, message.html);
    await submitSendAction(this.#ctx, {
      type: "send",
      mode: "new",
      spec: outboundSpec(message, []),
      submittedAt: Date.now(),
    }, {
      title: sanitizeTitle(`Send email: ${message.subject}`),
      ...(await describeOutboundMessage(
        {mailbox: this.#ctx.selfEmail, delegated: sender.delegated}, "Send a new email.", message)).finish(),
    }, options.attachments);
    return message.messageId;
  }

  async listDrafts(): Promise<Cursor<GmailDraftEntry>> {
    return gmailDraftCursor(this.#ctx);
  }

  async getDraft(id: string): Promise<GmailDraft> {
    if (!GMAIL_LOGICAL_ID_RE.test(id)) throw new Error("Invalid Gmail draft ID.");
    const resource = this.#ctx.store.getDraft(id);
    if (!resource) throw new Error("Unknown Gmail draft ID for this binding.");
    if (this.#ctx.restricted &&
        (!resource.source || !await sourceStillAvailable(this.#ctx, resource.source))) {
      throw new Error("This Gmail draft is not available through this restricted binding.");
    }
    const {state} = await loadSimulatedDraft(this.#ctx, resource.logicalId);
    return new GmailDraftStub(this.#ctx, state.logicalId);
  }

  async subscribeNewMessages(hook: RpcStub<GmailMessageHookTarget>): Promise<void> {
    await this.#ctx.subscribe(undefined, hook);
  }

  async createDraft(input: GmailDraftInput): Promise<GmailDraft> {
    if (this.#ctx.restricted) {
      throw wholeMailboxOnlyError("createDraft", REPLY_DRAFT_INSTEAD_OF_DRAFT);
    }
    const sender = await resolveSender(this.#ctx, input.from);
    const message = this.#ctx.api.buildSendRaw(
      sender, input.to ?? [], input.subject ?? "", input.text ?? "", input);
    return createDraftFromMessage(this.#ctx, sender, message, {uploads: input.attachments});
  }

  async listLabels(): Promise<GmailLabel[]> {
    if (this.#ctx.restricted) {
      throw wholeMailboxOnlyError("listLabels");
    }
    const labels = await currentLabels(this.#ctx);
    await this.#ctx.approvalQueue.authorizeObservation({
      title: "List Gmail labels",
      description: `Read ${labels.labels.length} system and custom Gmail labels.`,
    });
    return labels.labels.filter(label => label.type === "user" || SYSTEM_LABELS.has(label.id))
      .map(label => label.type === "system"
      ? {id: label.id, name: label.name as GmailSystemLabel, type: "system" as const}
      : {id: label.id, name: label.name, type: "custom" as const});
  }

  async createLabel(name: string): Promise<GmailCustomLabel> {
    if (this.#ctx.restricted) {
      throw wholeMailboxOnlyError("createLabel");
    }
    validateGmailLabelName(name);
    const existing = (await currentLabels(this.#ctx)).labels.some(
      label => label.type === "user" && label.name === name);
    if (existing) throw new Error("A Gmail label with this name already exists.");
    const logicalId = newGmailLogicalId("label");
    const resource: GmailLabelResource = {logicalId, name, status: "active"};
    this.#ctx.store.putLabel(resource);
    await submitAction(this.#ctx, {type: "labelCreate", label: resource}, {
      title: sanitizeTitle(`Create Gmail label: ${name}`),
      ...buildDescription("Create a Gmail label.").inline("New label", name).finish(),
    }, () => this.#ctx.store.deleteLabel(logicalId));
    return {id: logicalId, name, type: "custom"};
  }

  async renameLabel(label: GmailCustomLabel, name: string): Promise<GmailCustomLabel> {
    if (this.#ctx.restricted) {
      throw wholeMailboxOnlyError("renameLabel");
    }
    validateGmailLabelName(name);
    let generation: number;
    let canonical: CanonicalMutableLabel;
    do {
      generation = this.#ctx.store.actionGeneration();
      canonical = await resolveMutableLabel(this.#ctx, label);
    } while (generation !== this.#ctx.store.actionGeneration());
    if (canonical.type !== "custom") throw new Error("System Gmail labels cannot be renamed.");
    const resource = ensureLabelResource(this.#ctx, canonical);
    const dependencies = dependenciesFor(this.#ctx.store, resource.logicalId, "label");
    await submitAction(this.#ctx, {
      type: "labelRename", labelId: resource.logicalId, name,
      expectedName: canonical.name, dependsOn: dependencies,
    }, {
      title: sanitizeTitle(`Rename Gmail label: ${canonical.name}`),
      ...buildDescription("Rename a Gmail label.")
        .inline("Current name", canonical.name).inline("New name", name).finish(),
    });
    return {id: resource.logicalId, name, type: "custom"};
  }

  async deleteLabel(label: GmailCustomLabel): Promise<void> {
    if (this.#ctx.restricted) {
      throw wholeMailboxOnlyError("deleteLabel");
    }
    const canonical = await resolveMutableLabel(this.#ctx, label);
    if (canonical.type !== "custom") throw new Error("System Gmail labels cannot be deleted.");
    const resource = ensureLabelResource(this.#ctx, canonical);
    const pendingUses = this.#ctx.store.listActions().filter(item =>
      item.action.type === "messageMutation" && item.action.labelId === resource.logicalId);
    if (pendingUses.length) {
      throw new Error(
        "Resolve pending message actions that use this Gmail label before deleting it.");
    }
    await submitAction(this.#ctx, {
      type: "labelDelete",
      labelId: resource.logicalId,
      dependsOn: dependenciesFor(this.#ctx.store, resource.logicalId, "label"),
    }, {
      title: sanitizeTitle(`Delete Gmail label: ${canonical.name}`),
      ...buildDescription("Delete a Gmail label.").inline("Label", canonical.name).finish(),
    });
  }
}

@validateRpc()
class GmailScopedSessionImpl extends ApprovalQueueRpcTarget implements GmailScopedSession {
  #mailbox: GmailSessionImpl;

  constructor(ctx: GmailContext) {
    super(ctx.approvalQueue);
    this.#mailbox = new GmailSessionImpl(ctx);
  }

  getMailboxAddress(): Promise<EmailAddress> { return this.#mailbox.getMailboxAddress(); }
  listSendAsAddresses(): Promise<GmailSendAsAddress[]> { return this.#mailbox.listSendAsAddresses(); }
  listThreads(): Promise<Cursor<GmailThreadEntry>> { return this.#mailbox.listThreads(); }
  searchThreads(query: string): Promise<Cursor<GmailThreadEntry>> {
    return this.#mailbox.searchThreads(query);
  }
  search(query: string): Promise<Cursor<GmailThreadEntry>> { return this.#mailbox.search(query); }
  listMessages(): Promise<Cursor<GmailMessageEntry>> { return this.#mailbox.listMessages(); }
  searchMessages(query: string): Promise<Cursor<GmailMessageEntry>> {
    return this.#mailbox.searchMessages(query);
  }
  getMessage(id: string): Promise<GmailMessage> { return this.#mailbox.getMessage(id); }
  getThread(id: string): Promise<GmailThread> { return this.#mailbox.getThread(id); }
  listDrafts(): Promise<Cursor<GmailDraftEntry>> { return this.#mailbox.listDrafts(); }
  getDraft(id: string): Promise<GmailDraft> { return this.#mailbox.getDraft(id); }
  subscribeNewMessages(hook: RpcStub<GmailMessageHookTarget>): Promise<void> {
    return this.#mailbox.subscribeNewMessages(hook);
  }

  // The whole-mailbox methods, which GmailScopedSession does not declare. A caller used to a
  // whole-mailbox binding calls them all the same, and "no such method" tells it nothing, so each
  // refuses here, whatever it is passed, and says which connection has it. None reaches #mailbox.
  async send(..._args: unknown[]): Promise<void> {
    throw wholeMailboxOnlyError("send", REPLY_INSTEAD_OF_SEND);
  }
  async createDraft(..._args: unknown[]): Promise<void> {
    throw wholeMailboxOnlyError("createDraft", REPLY_DRAFT_INSTEAD_OF_DRAFT);
  }
  async listLabels(..._args: unknown[]): Promise<void> { throw wholeMailboxOnlyError("listLabels"); }
  async createLabel(..._args: unknown[]): Promise<void> { throw wholeMailboxOnlyError("createLabel"); }
  async renameLabel(..._args: unknown[]): Promise<void> { throw wholeMailboxOnlyError("renameLabel"); }
  async deleteLabel(..._args: unknown[]): Promise<void> { throw wholeMailboxOnlyError("deleteLabel"); }

  [Symbol.dispose](): void {
    this.#mailbox[Symbol.dispose]();
    super[Symbol.dispose]();
  }
}

async function resolveMutableLabel(
    ctx: GmailContext, candidate: unknown): Promise<CanonicalMutableLabel> {
  if (ctx.restricted) {
    const id = candidate && typeof candidate === "object"
      ? (candidate as Record<string, unknown>).id
      : undefined;
    if (typeof id !== "string" || !ctx.store.isLabelAdmitted(id)) {
      throw new Error("This Gmail label is unavailable through this restricted binding.");
    }
  }
  const provider = await ctx.providerLabels();
  const resources = ctx.store.listLabels();
  const canonical = canonicalizeGmailMutableLabel(candidate, provider, resources);
  if (ctx.restricted && !ctx.store.isLabelAdmitted(canonical.id)) {
    throw new Error("This Gmail label has not been returned by this restricted binding.");
  }
  const current = canonical.type === "custom"
    ? overlayGmailLabels(provider, resources, labelPending(ctx.store), ctx.store.decisions())
      .find(label => label.id === canonical.id)
    : undefined;
  if (canonical.type === "custom" && !current) {
    throw new Error("This Gmail label is pending deletion.");
  }
  return current
    ? {id: canonical.id, name: current.name, type: "custom"}
    : canonical;
}

function ensureLabelResource(ctx: GmailContext, label: GmailCustomLabel): GmailLabelResource {
  const existing = ctx.store.getLabel(label.id) ?? ctx.store.labelForProvider(label.id);
  if (existing) return existing;
  const resource: GmailLabelResource = {
    logicalId: label.id,
    providerId: label.id,
    name: label.name,
    status: "active",
  };
  ctx.store.putLabel(resource);
  return resource;
}

function labelActionId(ctx: GmailContext, label: CanonicalMutableLabel): {
  id: string;
  dependencies: number[];
} {
  if (label.type === "system") return {id: label.id, dependencies: []};
  const resource = ensureLabelResource(ctx, label);
  return {
    id: resource.logicalId,
    dependencies: dependenciesFor(ctx.store, resource.logicalId, "label"),
  };
}

function mutationAliasMethod(
    operation: GmailMutationOperation, label: CanonicalMutableLabel | undefined): string | undefined {
  if (label?.type !== "system") return undefined;
  if (operation === "applyLabel") {
    switch (label.id) {
    case "TRASH": return "trash";
    case "UNREAD": return "markUnread";
    case "STARRED": return "star";
    }
  }
  if (operation === "removeLabel") {
    switch (label.id) {
    case "INBOX": return "archive";
    case "UNREAD": return "markRead";
    case "STARRED": return "unstar";
    }
  }
  return undefined;
}

async function submitMutation(
    ctx: GmailContext, operation: GmailMutationOperation,
    target: GmailMessagesTarget, title: string,
    description: ActionDescriptionBuilder, label?: CanonicalMutableLabel): Promise<void> {
  const alias = mutationAliasMethod(operation, label);
  if (alias && label) {
    throw new Error(`Use ${alias}() instead of ${operation}() with the ${label.id} system label.`);
  }
  const resolved = label ? labelActionId(ctx, label) : undefined;
  await submitAction(ctx, {
    type: "messageMutation",
    operation,
    target,
    ...(resolved ? {labelId: resolved.id, dependsOn: resolved.dependencies} : {}),
  }, {
    title: sanitizeTitle(title),
    ...describeMutationTarget(description, target, resolved?.id).finish(),
  });
}

@validateRpc()
class GmailThreadStub extends ApprovalQueueRpcTarget implements GmailThread {
  #ctx: GmailContext;
  #threadId: string;
  // A restricted scope may admit, by its `GmailMessageId`, a message this binding sent. This is
  // then the thread that message opened before Gmail had the message, and it is how the thread
  // shows that message. Everything that turns the scope into Gmail requests or message
  // capabilities reads it through #providerScope() instead.
  #scope: GmailCapabilityScope;
  #cachedSummary?: GmailThreadSummary;

  constructor(
      ctx: GmailContext, threadId: string, scope: GmailCapabilityScope,
      cachedSummary?: GmailThreadSummary) {
    super(ctx.approvalQueue);
    this.#ctx = ctx;
    this.#threadId = threadId;
    this.#scope = scope;
    this.#cachedSummary = cachedSummary;
  }

  // The scope in Gmail's own IDs. A message admitted by its `GmailMessageId` becomes the ID
  // Gmail gave it once its send is delivered, and until then admits nothing Gmail has.
  #providerScope(): GmailCapabilityScope {
    if (this.#scope.kind === "mailbox") return this.#scope;
    return gmailRestrictedScope(this.#scope.admittedMessageIds.flatMap(id => {
      if (!isGmailMessageId(id)) return [id];
      const receipt = this.#ctx.store.sentMessageByRfcMessageId(id);
      return receipt?.threadId === this.#threadId ? [receipt.providerId] : [];
    }));
  }

  async #loadInfo(): Promise<GmailThreadInfo> {
    const cached = this.#cachedSummary;
    this.#cachedSummary = undefined;
    // The summary computed when this capability was created serves its first read, unless an
    // action has been submitted, applied or rejected since: it would not reflect that.
    if (cached?.generation === this.#ctx.store.actionGeneration()) return cached.info;
    const overlay = loadGmailOverlay(this.#ctx.store);
    const scope = this.#providerScope();
    if (scope.kind === "mailbox") {
      return threadInfo(
        this.#ctx, await this.#ctx.api.getThreadMetadata(this.#threadId), overlay, this.#scope);
    }
    // A draft message that is being sent or deleted may be gone from Gmail already.
    const admitted = scope.admittedMessageIds.filter(id => !overlay.hiddenMessageIds.has(id));
    const metadata: GmailMessageFull[] = [];
    for (let i = 0; i < admitted.length; i += 5) {
      metadata.push(...await Promise.all(
        admitted.slice(i, i + 5).map(id => this.#ctx.api.getMessageMetadata(id))));
    }
    const info = await threadInfo(this.#ctx, {
      id: this.#threadId,
      snippet: metadata[0]?.snippet,
      messages: metadata.map(parseGmailMessageMetadata),
    }, overlay, this.#scope);
    if (info.messageCount === 0) {
      throw new Error("This restricted Gmail thread admits no messages.");
    }
    return info;
  }

  // The messages this capability shows: Gmail's in thread order, without a draft message that is
  // being sent or deleted, then the mail waiting to be sent into the thread.
  async #members(): Promise<{
    scope: GmailCapabilityScope; providerIds: string[]; pending: PendingSentMessage[];
  }> {
    const overlay = loadGmailOverlay(this.#ctx.store);
    const scope = this.#providerScope();
    const ids = scope.kind === "restricted"
      ? scope.admittedMessageIds
      : (await this.#ctx.api.getThread(this.#threadId)).messages.map(message => message.id);
    return {
      scope,
      providerIds: ids.filter(id => !overlay.hiddenMessageIds.has(id)),
      pending: pendingThreadMessages(overlay, this.#threadId, admitsPending(this.#scope)),
    };
  }

  async getMetadata(): Promise<GmailThreadInfo> {
    const info = await this.#loadInfo();
    await this.#ctx.approvalQueue.authorizeObservation({
      title: sanitizeTitle(`Gmail thread: ${info.subject}`),
      description: "Read metadata for the messages admitted by this thread capability.",
    });
    admitReturnedLabels(this.#ctx, info.labels);
    return info;
  }

  async messages(): Promise<GmailMessage[]> {
    const {scope, providerIds, pending} = await this.#members();
    await this.#ctx.approvalQueue.authorizeObservation({
      title: `Read ${providerIds.length + pending.length} Gmail thread messages`,
      description: "Create message capabilities for the admitted portion of this thread.",
    });
    return [
      ...providerIds.map(id => new GmailMessageStub(this.#ctx, id, this.#threadId, scope)),
      ...pending.map(sent => new GmailPendingMessageStub(this.#ctx, sent.rfcMessageId)),
    ];
  }

  async messagesVisibleTo(address: string): Promise<GmailMessage[]> {
    validateGmailAddress(address);
    const [normalized] = normalizeEmailRecipients([address]);
    const {scope, providerIds: ids, pending} = await this.#members();
    if (ids.length + pending.length > MAX_GMAIL_VISIBLE_THREAD_MESSAGES) {
      throw new Error(
        `This thread capability has ${ids.length + pending.length} messages; at most ` +
        `${MAX_GMAIL_VISIBLE_THREAD_MESSAGES} can be filtered by participant.`);
    }
    const target = emailRecipientToAddress(normalized).address.toLowerCase();
    const visible: string[] = [];
    for (let i = 0; i < ids.length; i += 5) {
      const batch = ids.slice(i, i + 5);
      const participants = await Promise.all(
        batch.map(id => this.#ctx.api.getMessageParticipants(id)));
      for (let j = 0; j < batch.length; j++) {
        if (participants[j].has(target)) visible.push(batch[j]);
      }
    }
    // Mail waiting to be sent is matched on the sender and recipients it will be sent with.
    const visiblePending = pending.filter(({info}) =>
      [info.from, ...info.to, ...info.cc, ...info.bcc].some(
        participant => participant.address.toLowerCase() === target));
    await this.#ctx.approvalQueue.authorizeObservation({
      title: `Read ${visible.length + visiblePending.length} participant-visible Gmail messages`,
      description: "Filter the admitted thread messages by an exact participant address.",
    });
    return [
      ...visible.map(id => new GmailMessageStub(this.#ctx, id, this.#threadId, scope)),
      ...visiblePending.map(sent => new GmailPendingMessageStub(this.#ctx, sent.rfcMessageId)),
    ];
  }

  // What a `lastMessageId` that is a `GmailMessageId` stands for. A thread summary reports a
  // message this binding sent as `latestMessageId` while that message is the newest, by the ID
  // its send returned. A caller may hold on to that ID until after the send is delivered, so it
  // resolves the same way then; see GmailSentBoundary.
  #sentBoundary(
      overlay: GmailOverlay,
      lastMessageId: string): Pick<GmailSentBoundary, "submittedAt"> | string {
    let rfcMessageId: string | undefined;
    try {
      rfcMessageId = `<${gmailMessageIdQueryValue(lastMessageId)}>`;
    } catch {
      // Malformed, so it names no message of this thread.
    }
    const pending = overlay.sent.find(
      sent => sent.rfcMessageId === rfcMessageId && sent.threadId === this.#threadId);
    if (pending) return {submittedAt: pending.info.timestamp.getTime()};
    const receipt = rfcMessageId === undefined
      ? undefined
      : this.#ctx.store.sentMessageByRfcMessageId(rfcMessageId);
    if (receipt?.threadId !== this.#threadId) {
      throw new Error("lastMessageId is not a message of this thread available to this capability.");
    }
    // A send completed before sends recorded when they were submitted: stop at Gmail's copy.
    if (receipt.submittedAt === undefined) return receipt.providerId;
    return {submittedAt: receipt.submittedAt};
  }

  async #mutate(
      operation: GmailMutationOperation, lastMessageId: string | undefined,
      label?: GmailMutableLabel): Promise<void> {
    // Only the subject is needed, for the approval title, and no pending action changes it. So
    // the summary from when this capability was created still serves, without a fetch for every
    // thread of a list the caller is working through.
    const info = this.#cachedSummary?.info ?? await this.#loadInfo();
    const canonical = label ? await resolveMutableLabel(this.#ctx, label) : undefined;
    const overlay = loadGmailOverlay(this.#ctx.store);
    const scope = this.#providerScope();
    const last = lastMessageId !== undefined && isGmailMessageId(lastMessageId)
      ? this.#sentBoundary(overlay, lastMessageId)
      : lastMessageId;
    // Fix the exact messages now, so mail arriving before approval is never reached. A draft
    // message that is being sent or deleted is not among them: it is gone as far as reads go,
    // and Gmail no longer has it once that action is applied.
    let target: GmailMessagesTarget;
    if (typeof last === "object") {
      const thread = await this.#ctx.api.getThreadMetadata(this.#threadId);
      const messages = thread.messages.filter(
        message => !overlay.hiddenMessageIds.has(message.id));
      // Mail this binding sent has been in the thread, as its reads show it, since it was
      // submitted. That includes the delivered copy of the message `lastMessageId` names.
      target = gmailThreadMutationTarget(scope, messages.map(message => message.id), {
        ...last,
        appearedAt: new Map(messages.map(message => [
          message.id,
          this.#ctx.store.sentMessageByProviderId(message.id)?.submittedAt ??
            message.timestamp.getTime(),
        ])),
      });
    } else {
      const thread = await this.#ctx.api.getThread(this.#threadId);
      if (thread.id !== this.#threadId) {
        throw new Error("Gmail thread identity changed unexpectedly.");
      }
      target = gmailThreadMutationTarget(
        scope,
        thread.messages.map(message => message.id)
          .filter(id => !overlay.hiddenMessageIds.has(id)),
        last);
    }
    await submitMutation(
      this.#ctx,
      operation,
      target,
      `${mutationTitle(operation)}: ${info.subject || "(no subject)"}`,
      mutationDescription(operation, canonical),
      canonical);
  }

  async archive(lastMessageId?: string): Promise<void> {
    await this.#mutate("archive", lastMessageId);
  }
  async trash(lastMessageId?: string): Promise<void> { await this.#mutate("trash", lastMessageId); }
  async markRead(lastMessageId?: string): Promise<void> {
    await this.#mutate("markRead", lastMessageId);
  }
  async markUnread(lastMessageId?: string): Promise<void> {
    await this.#mutate("markUnread", lastMessageId);
  }
  async star(lastMessageId?: string): Promise<void> { await this.#mutate("star", lastMessageId); }
  async unstar(lastMessageId?: string): Promise<void> {
    await this.#mutate("unstar", lastMessageId);
  }
  @skipRpcValidation()
  async applyLabel(label: GmailMutableLabel, lastMessageId?: string): Promise<void> {
    await this.#mutate("applyLabel", lastMessageId, label);
  }
  @skipRpcValidation()
  async removeLabel(label: GmailMutableLabel, lastMessageId?: string): Promise<void> {
    await this.#mutate("removeLabel", lastMessageId, label);
  }
  async subscribeNewMessages(hook: RpcStub<GmailMessageHookTarget>): Promise<void> {
    await this.#ctx.subscribe(this.#threadId, hook);
  }
}

function mutationTitle(operation: GmailMutationOperation): string {
  switch (operation) {
    case "archive": return "Archive";
    case "trash": return "Trash";
    case "markRead": return "Mark read";
    case "markUnread": return "Mark unread";
    case "star": return "Star";
    case "unstar": return "Unstar";
    case "applyLabel": return "Apply label";
    case "removeLabel": return "Remove label";
  }
}

function mutationDescription(
    operation: GmailMutationOperation, label?: CanonicalMutableLabel): ActionDescriptionBuilder {
  if (operation === "applyLabel" || operation === "removeLabel") {
    return buildDescription(
      `${operation === "applyLabel" ? "Apply" : "Remove"} the resolved Gmail label.`)
      .inline("Label", label?.name ?? "(unknown)");
  }
  return buildDescription(
    `${mutationTitle(operation)} exactly the listed messages; later messages are unaffected.`);
}

function describeMutationTarget(
    builder: ActionDescriptionBuilder, target: GmailMessagesTarget,
    labelId?: string): ActionDescriptionBuilder {
  builder.inline("Mutation scope", `${target.messageIds.length} message(s)`);
  builder.list("Message IDs", target.messageIds);
  if (labelId !== undefined) builder.inline("Label ID", labelId);
  return builder;
}

@validateRpc()
class GmailMessageStub extends ApprovalQueueRpcTarget implements GmailMessage {
  #ctx: GmailContext;
  #messageId: string;
  #threadId: string;
  #scope: GmailCapabilityScope;
  #cachedRaw?: GmailMessageRaw;
  #cachedInfo?: GmailMessageInfoRaw;

  constructor(
      ctx: GmailContext, messageId: string, threadId: string, scope: GmailCapabilityScope,
      cachedRaw?: GmailMessageRaw, cachedInfo?: GmailMessageInfoRaw) {
    if (!gmailScopeAllowsMessage(scope, messageId)) {
      throw new Error("Message is outside this Gmail capability's admitted scope.");
    }
    super(ctx.approvalQueue);
    this.#ctx = ctx;
    this.#messageId = messageId;
    this.#threadId = threadId;
    this.#scope = scope;
    this.#cachedRaw = cachedRaw;
    this.#cachedInfo = cachedInfo;
  }

  async #raw(): Promise<GmailMessageRaw> {
    this.#cachedRaw ??= await this.#ctx.api.getMessage(this.#messageId);
    if (this.#cachedRaw.threadId !== this.#threadId) {
      throw new Error("Gmail message thread identity changed unexpectedly.");
    }
    return this.#cachedRaw;
  }

  async #forwardSource(): Promise<GmailMessageRaw> {
    const metadata = await this.#ctx.api.getMessageMetadata(this.#messageId);
    if ((metadata.sizeEstimate ?? 0) > MAX_GMAIL_FORWARD_SOURCE_BYTES) {
      throw new Error(
        `Cannot forward this message: it exceeds the ${MAX_GMAIL_FORWARD_SOURCE_BYTES}-byte safe limit.`);
    }
    return this.#raw();
  }

  async #info(): Promise<GmailMessageInfoRaw> {
    const metadata = await this.#ctx.api.getMessageMetadata(this.#messageId);
    if (metadata.threadId !== this.#threadId) {
      throw new Error("Gmail message thread identity changed unexpectedly.");
    }
    this.#cachedInfo = parseGmailMessageMetadata(metadata);
    return this.#cachedInfo;
  }

  async getMetadata(): Promise<GmailMessageInfo> {
    const overlay = loadGmailOverlay(this.#ctx.store);
    const info = await messageInfo(this.#ctx, await this.#info(), overlay);
    await this.#ctx.approvalQueue.authorizeObservation({
      title: sanitizeTitle(`Gmail message: ${info.subject}`),
      description: "Read sender, recipients, timestamp, subject, and labels for this message.",
    });
    admitReturnedLabels(this.#ctx, info.labels);
    return info;
  }

  async getHeaders(): Promise<GmailHeader[]> {
    let headers: GmailHeader[];
    if (this.#cachedRaw) {
      headers = await this.#ctx.api.parseMessageHeaders(this.#cachedRaw);
    } else {
      const full = await this.#ctx.api.getMessageFull(this.#messageId);
      if (full.threadId !== this.#threadId) throw new Error("Gmail message identity changed.");
      headers = this.#ctx.api.collectMessageHeaders(full.payload?.headers ?? []);
    }
    await this.#ctx.approvalQueue.authorizeObservation({
      title: "Read Gmail message headers",
      description: `Read ${headers.length} ordered headers from this message.`,
    });
    return headers;
  }

  async thread(): Promise<GmailThread> {
    const scope = this.#scope.kind === "mailbox"
      ? this.#scope
      : await restrictedThreadScope(
        this.#ctx,
        this.#threadId,
        this.#scope.admittedMessageIds.filter(messageId => this.#ctx.store.isSentMessage(messageId)),
      );
    return new GmailThreadStub(this.#ctx, this.#threadId, scope);
  }

  async getContent(): Promise<EmailContent> {
    let rawInfo: GmailMessageInfoRaw;
    let content: EmailContent;
    if (this.#cachedRaw) {
      const parsed = await this.#ctx.api.parseMessage(this.#cachedRaw);
      rawInfo = parsed.info;
      content = parsed.content;
    } else {
      const full = await this.#ctx.api.getMessageFull(this.#messageId);
      if (full.threadId !== this.#threadId) throw new Error("Gmail message identity changed.");
      rawInfo = parseGmailMessageMetadata(full);
      content = await this.#ctx.api.getMessageContent(full);
    }
    this.#cachedInfo = rawInfo;
    await this.#ctx.approvalQueue.authorizeObservation({
      title: sanitizeTitle(`Read Gmail message: ${rawInfo.subject}`),
      description: "Read the plain-text and HTML representations of this message.",
    });
    return content;
  }

  async attachments(): Promise<GmailAttachmentEntry[]> {
    const full = await this.#ctx.api.getMessageFull(this.#messageId);
    if (full.threadId !== this.#threadId) throw new Error("Gmail message identity changed.");
    const snapshots = enumerateGmailAttachments(this.#messageId, full.payload);
    await this.#ctx.approvalQueue.authorizeObservation({
      title: `List ${snapshots.length} Gmail attachments`,
      description: "Read attachment and inline MIME-part metadata for this message.",
    });
    return snapshots.map(snapshot => ({
      info: snapshot.info,
      attachment: new GmailAttachmentStub(
        this.#ctx, snapshot.info, () => this.#ctx.api.getAttachmentContent(snapshot),
        () => this.#ctx.api.openAttachmentContent(snapshot)),
    }));
  }

  async #reply(body: string, replyAll: boolean, options: GmailReplyOptions = {}): Promise<string> {
    validateGmailBody(body);
    if (options.html !== undefined) validateGmailBody(options.html);
    const source = await this.#ctx.api.getMessageMetadata(this.#messageId);
    const sender = await resolveSender(this.#ctx, options.from);
    const message = await this.#ctx.api.buildReplyFromMetadata(sender, source, body, replyAll, options);
    validateOutboundFields(message, message.subject, message.body, message.html);
    await submitSendAction(this.#ctx, {
      type: "send",
      mode: "reply",
      spec: outboundSpec(message, []),
      threadId: this.#threadId,
      sourceMessageId: this.#messageId,
      submittedAt: Date.now(),
    }, {
      title: sanitizeTitle(`${replyAll ? "Reply all" : "Reply"}: ${message.subject}`),
      ...(await describeOutboundMessage({mailbox: this.#ctx.selfEmail, delegated: sender.delegated},
        replyAll ? "Send a reply to all calculated recipients." : "Send a reply.", message,
        this.#threadId))
        .inline("Source message", this.#messageId)
        .inline("Threading mode", "reply in source thread")
        .finish(),
    }, options.attachments);
    return message.messageId;
  }

  async reply(body: string, options?: GmailReplyOptions): Promise<string> {
    return this.#reply(body, false, options);
  }

  async replyAll(body: string, options?: GmailReplyOptions): Promise<string> {
    return this.#reply(body, true, options);
  }

  async forward(
      to: string[], body?: string, options: GmailComposeOptions = {}): Promise<string> {
    const source = await this.#forwardSource();
    const sender = await resolveSender(this.#ctx, options.from);
    const message = await this.#ctx.api.buildForwardRaw(sender, source, to, body, options);
    validateForwardFields(message, body, options);
    const snapshot = await captureSourceAttachment(this.#ctx.store, source, message);
    try {
      await submitSendAction(this.#ctx, {
        type: "send",
        mode: "forward",
        spec: inlineForwardSpec(message, body, options),
        sourceMessageId: this.#messageId,
        sourceAttachment: snapshot,
        forwardFormat: "inline",
        submittedAt: Date.now(),
      }, {
        title: sanitizeTitle(`Forward: ${message.subject}`),
        ...(await describeOutboundMessage({mailbox: this.#ctx.selfEmail, delegated: sender.delegated},
          "Forward this message inline with its original body and attachments.", message))
          .inline("Source message", this.#messageId)
          .inline("Threading mode", "new forward message")
          .finish(),
      }, options.attachments);
      return message.messageId;
    } catch (error) {
      this.#ctx.store.releaseFile(snapshot);
      throw error;
    }
  }

  async #createReplyDraft(
      body: string, replyAll: boolean, options: GmailReplyOptions = {}): Promise<GmailDraft> {
    validateGmailBody(body);
    const source = await this.#ctx.api.getMessageMetadata(this.#messageId);
    const sender = await resolveSender(this.#ctx, options.from);
    const message = await this.#ctx.api.buildReplyFromMetadata(sender, source, body, replyAll, options);
    validateOutboundFields(message, message.subject, message.body, message.html);
    return createDraftFromMessage(this.#ctx, sender, message, {
      source: {kind: "reply", messageId: this.#messageId},
      threadId: this.#threadId,
      uploads: options.attachments,
    });
  }

  async createReplyDraft(body: string, options?: GmailReplyOptions): Promise<GmailDraft> {
    return this.#createReplyDraft(body, false, options);
  }

  async createReplyAllDraft(body: string, options?: GmailReplyOptions): Promise<GmailDraft> {
    return this.#createReplyDraft(body, true, options);
  }

  async createForwardDraft(
      to: string[], body?: string, options: GmailComposeOptions = {}): Promise<GmailDraft> {
    const source = await this.#forwardSource();
    const sender = await resolveSender(this.#ctx, options.from);
    const message = await this.#ctx.api.buildForwardRaw(sender, source, to, body, options);
    validateForwardFields(message, body, options);
    const snapshot = await captureSourceAttachment(this.#ctx.store, source, message);
    return createDraftFromMessage(this.#ctx, sender, message, {
      source: {kind: "forward", messageId: this.#messageId, format: "inline"},
      sourceSnapshot: snapshot,
      forwardInput: {body, options},
      uploads: options.attachments,
    });
  }

  async #mutate(operation: GmailMutationOperation, label?: GmailMutableLabel): Promise<void> {
    const rawInfo = await this.#info();
    const canonical = label ? await resolveMutableLabel(this.#ctx, label) : undefined;
    await submitMutation(
      this.#ctx,
      operation,
      {kind: "messages", messageIds: [this.#messageId]},
      `${mutationTitle(operation)}: ${rawInfo.subject || "(no subject)"}`,
      mutationDescription(operation, canonical),
      canonical);
  }

  async archive(): Promise<void> { await this.#mutate("archive"); }
  async trash(): Promise<void> { await this.#mutate("trash"); }
  async markRead(): Promise<void> { await this.#mutate("markRead"); }
  async markUnread(): Promise<void> { await this.#mutate("markUnread"); }
  async star(): Promise<void> { await this.#mutate("star"); }
  async unstar(): Promise<void> { await this.#mutate("unstar"); }
  @skipRpcValidation()
  async applyLabel(label: GmailMutableLabel): Promise<void> { await this.#mutate("applyLabel", label); }
  @skipRpcValidation()
  async removeLabel(label: GmailMutableLabel): Promise<void> { await this.#mutate("removeLabel", label); }
}

/**
 * A message this binding sent, opened by the `GmailMessageId` its send returned.
 *
 * Gmail has no such message until the send is approved, so until then this serves the message
 * from the pending action, as the email that will be sent. Once the send is delivered the same
 * capability is Gmail's copy, with nothing for its holder to do; if the send is rejected instead,
 * it reports that the message was not sent, or, when the rejected send's outcome was unknown, that
 * it may already have been. Each call works out afresh where the message stands.
 *
 * The simulated message is read-only. Changing, answering or forwarding it would queue an action
 * on a message that has no Gmail ID yet, and new mail has no thread until Gmail assigns one.
 */
@validateRpc()
class GmailPendingMessageStub extends ApprovalQueueRpcTarget implements GmailMessage {
  #ctx: GmailContext;
  #rfcMessageId: string;
  #delivered?: GmailMessageStub;
  #email?: Promise<GmailMessageRaw>;

  constructor(ctx: GmailContext, rfcMessageId: string) {
    super(ctx.approvalQueue);
    this.#ctx = ctx;
    this.#rfcMessageId = rfcMessageId;
  }

  #current(): {delivered: GmailMessageStub} | {sent: PendingSentMessage; overlay: GmailOverlay} {
    const receipt = this.#ctx.store.sentMessageByRfcMessageId(this.#rfcMessageId);
    if (receipt) {
      // Scoped as getMessage() scopes mail sent through the binding.
      this.#delivered ??= new GmailMessageStub(
        this.#ctx, receipt.providerId, receipt.threadId,
        this.#ctx.restricted ? gmailRestrictedScope([receipt.providerId]) : GMAIL_MAILBOX_SCOPE);
      return {delivered: this.#delivered};
    }
    const overlay = loadGmailOverlay(this.#ctx.store);
    const sent = overlay.sent.find(candidate => candidate.rfcMessageId === this.#rfcMessageId);
    if (!sent) {
      throw new Error(this.#ctx.store.wasSendWithdrawn(this.#rfcMessageId)
        ? "This send was denied while its outcome was unknown, so it may already have been sent. " +
          "Check Sent mail before sending it again."
        : "This message was not sent.");
    }
    return {sent, overlay};
  }

  // The email as it will be sent, built once for this capability. Its `Date` is the submission
  // time unless the message already carries one; the email actually sent is dated at the send.
  // This fails while a draft's attachments cannot be read from Gmail, as after a draft send
  // whose outcome is unknown, where Gmail may have consumed the draft.
  async #pendingEmail(sent: PendingSentMessage): Promise<GmailMessageRaw> {
    const build = async (): Promise<GmailMessageRaw> => {
      const action = this.#ctx.store.getAction(sent.actionId);
      if (action?.type !== "draftSend" && !(action?.type === "send" && "spec" in action)) {
        throw new Error("This message was not sent.");
      }
      const {raw} = await buildPendingOutbound(
        this.#ctx.api, this.#ctx.store, action, {date: sent.info.timestamp.toUTCString()});
      // Only `raw` is read: the parsers take a stored message, and this one is not stored yet.
      return {id: "pending-send", threadId: "pending-send", internalDate: "0", raw};
    };
    const email = this.#email ??= build();
    try {
      return await email;
    } catch (error) {
      if (this.#email === email) this.#email = undefined;
      throw error;
    }
  }

  // Gmail's copy, which alone can be changed, answered or forwarded.
  #deliveredFor(method: string): GmailMessageStub {
    const current = this.#current();
    if ("delivered" in current) return current.delivered;
    throw new Error(`${method}() is available once this message has been delivered.`);
  }

  async getMetadata(): Promise<GmailMessageInfo> {
    const current = this.#current();
    if ("delivered" in current) return current.delivered.getMetadata();
    const {sent, overlay} = current;
    const info = await messageInfo(this.#ctx, {...sent.info, threadId: sent.threadId}, overlay);
    await this.#ctx.approvalQueue.authorizeObservation({
      title: sanitizeTitle(`Gmail message: ${info.subject}`),
      description: "Read sender, recipients, timestamp, subject, and labels for this message.",
    });
    admitReturnedLabels(this.#ctx, info.labels);
    return info;
  }

  async getHeaders(): Promise<GmailHeader[]> {
    const current = this.#current();
    if ("delivered" in current) return current.delivered.getHeaders();
    const headers = await this.#ctx.api.parseMessageHeaders(
      await this.#pendingEmail(current.sent));
    await this.#ctx.approvalQueue.authorizeObservation({
      title: "Read Gmail message headers",
      description: `Read ${headers.length} ordered headers from this message.`,
    });
    return headers;
  }

  async thread(): Promise<GmailThread> {
    const current = this.#current();
    if ("delivered" in current) return current.delivered.thread();
    const threadId = current.sent.threadId;
    if (threadId === undefined) {
      throw new Error("thread() is available once this message has been delivered.");
    }
    if (!this.#ctx.restricted) return new GmailThreadStub(this.#ctx, threadId, GMAIL_MAILBOX_SCOPE);
    // A restricted binding sees its own reply in the thread only through the capability opened
    // from that reply, as it does once the reply is delivered. The scope admits the reply by the
    // only ID it has, next to whatever the restriction admits of the thread. That may be
    // nothing, if the message replied to no longer matches.
    const matching = await restrictedThreadMessageIds(this.#ctx, threadId);
    const scope = matching.length
      ? await restrictedThreadScope(this.#ctx, threadId, [], matching)
      : gmailRestrictedScope([]);
    return new GmailThreadStub(this.#ctx, threadId, gmailRestrictedScope([
      ...(scope.kind === "restricted" ? scope.admittedMessageIds : []), this.#rfcMessageId,
    ]));
  }

  async getContent(): Promise<EmailContent> {
    const current = this.#current();
    if ("delivered" in current) return current.delivered.getContent();
    const {content} = await this.#ctx.api.parseMessage(await this.#pendingEmail(current.sent));
    await this.#ctx.approvalQueue.authorizeObservation({
      title: sanitizeTitle(`Read Gmail message: ${current.sent.info.subject}`),
      description: "Read the plain-text and HTML representations of this message.",
    });
    return content;
  }

  async attachments(): Promise<GmailAttachmentEntry[]> {
    const current = this.#current();
    if ("delivered" in current) return current.delivered.attachments();
    const parsed = await parseSafeGmailDraft(await this.#pendingEmail(current.sent));
    const attachments = parsed.attachments.map(attachment => {
      const data = attachment.data.replace(/\s/g, "");
      const size = atob(data).length;
      const contentId = attachment.contentId?.replace(/^<|>$/g, "");
      const info: GmailAttachmentInfo = {
        filename: attachment.filename || null,
        mimeType: attachment.contentType,
        size,
        disposition: attachment.disposition ?? null,
        ...(contentId ? {contentId} : {}),
        readable: size <= MAX_GMAIL_ATTACHMENT_BYTES,
      };
      return {info, data};
    });
    await this.#ctx.approvalQueue.authorizeObservation({
      title: `List ${attachments.length} Gmail attachments`,
      description: "Read attachment and inline MIME-part metadata for this message.",
    });
    return attachments.map(({info, data}) => {
      const read = async () => {
        const bytes = Uint8Array.from(atob(data), char => char.charCodeAt(0));
        return bytes.buffer as ArrayBuffer;
      };
      return {
        info, attachment: new GmailAttachmentStub(this.#ctx, info, read, storedAttachmentOpener(read, info.size)),
      };
    });
  }

  async reply(body: string, options?: GmailReplyOptions): Promise<string> {
    return this.#deliveredFor("reply").reply(body, options);
  }

  async replyAll(body: string, options?: GmailReplyOptions): Promise<string> {
    return this.#deliveredFor("replyAll").replyAll(body, options);
  }

  async forward(to: string[], body?: string, options?: GmailComposeOptions): Promise<string> {
    return this.#deliveredFor("forward").forward(to, body, options);
  }

  async createReplyDraft(body: string, options?: GmailReplyOptions): Promise<GmailDraft> {
    return this.#deliveredFor("createReplyDraft").createReplyDraft(body, options);
  }

  async createReplyAllDraft(body: string, options?: GmailReplyOptions): Promise<GmailDraft> {
    return this.#deliveredFor("createReplyAllDraft").createReplyAllDraft(body, options);
  }

  async createForwardDraft(
      to: string[], body?: string, options?: GmailComposeOptions): Promise<GmailDraft> {
    return this.#deliveredFor("createForwardDraft").createForwardDraft(to, body, options);
  }

  async archive(): Promise<void> { await this.#deliveredFor("archive").archive(); }
  async trash(): Promise<void> { await this.#deliveredFor("trash").trash(); }
  async markRead(): Promise<void> { await this.#deliveredFor("markRead").markRead(); }
  async markUnread(): Promise<void> { await this.#deliveredFor("markUnread").markUnread(); }
  async star(): Promise<void> { await this.#deliveredFor("star").star(); }
  async unstar(): Promise<void> { await this.#deliveredFor("unstar").unstar(); }
  @skipRpcValidation()
  async applyLabel(label: GmailMutableLabel): Promise<void> {
    await this.#deliveredFor("applyLabel").applyLabel(label);
  }
  @skipRpcValidation()
  async removeLabel(label: GmailMutableLabel): Promise<void> {
    await this.#deliveredFor("removeLabel").removeLabel(label);
  }

  [Symbol.dispose](): void {
    this.#delivered?.[Symbol.dispose]();
    super[Symbol.dispose]();
  }
}

/** What an attachment's capability needs of its binding, a Google Group's included. */
type GmailAttachmentContext = Pick<GmailContext, "approvalQueue" | "convertPdf">;

/** Opens an attachment's bytes from their start, as a stream that is read only as it is read. */
type AttachmentOpener = () => Promise<ReadableStream<Uint8Array>>;

/** Bytes of a stored attachment that {@link storedAttachmentOpener}'s stream gives at a time. */
const STORED_ATTACHMENT_STEP_BYTES = 64 * 1024;

/**
 * How long a read of an attachment's bytes may be outstanding with none arriving while
 * `readPdf()` converts them, before it gives the attachment up. Nothing else times Gmail's body
 * then: the open is timed only until the answer begins, and the text's own idle minute starts
 * once there is a text. It is an object so that a test can shorten it.
 */
export const PDF_FIRST_READ = {idleMs: 60_000};
/** What `readPdf()` fails with when the attachment stopped arriving. */
const ATTACHMENT_STALLED = "The attachment stopped arriving while it was being read; read it again.";

/** A read of an attachment's bytes, given up when none arrive within {@link PDF_FIRST_READ}. */
function readOrStall(
    reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ReadableStreamReadResult<Uint8Array>> {
  let clock!: ReturnType<typeof setTimeout>;
  const stalled = new Promise<never>((_, reject) => {
    clock = setTimeout(() => reject(new Error(ATTACHMENT_STALLED)), PDF_FIRST_READ.idleMs);
  });
  return Promise.race([reader.read(), stalled]).finally(() => clearTimeout(clock));
}

/**
 * What Gmail answers whole to `ask`, given up as bytes that stop arriving are when the answer has
 * not ended within {@link PDF_FIRST_READ}: such an answer is small, or a draft of bounded size.
 */
async function wholeOrStall<T>(ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const signal = AbortSignal.timeout(PDF_FIRST_READ.idleMs);
  try {
    return await ask(signal);
  } catch (error) {
    throw signal.aborted ? new Error(ATTACHMENT_STALLED, {cause: error}) : error;
  }
}

/**
 * An attachment Gmail stores, whole, of the size it is listed with. It is read as it arrives, so
 * that it is given up, with Gmail's answer let go, once its bytes stop arriving.
 */
async function downloadAttachment(api: GmailApi, snapshot: GmailAttachmentSnapshot): Promise<ArrayBuffer> {
  const reader = (await api.openAttachmentContent(snapshot)).getReader();
  const bytes = new Uint8Array(snapshot.info.size);
  let length = 0;
  try {
    for (let read = await readOrStall(reader); !read.done; read = await readOrStall(reader)) {
      // More than the listed size throws here, as the stream itself does for any other count.
      bytes.set(read.value, length);
      length += read.value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
  return bytes.buffer;
}

/**
 * The opener of an attachment whose bytes this binding stores, which `read` gives whole: a
 * pending message's part, or a draft's uploaded file, inline part or forward source. Each open
 * reads them all, one whole copy, and gives them in steps, so it is held to this binding's
 * upload limit. A forward is limited only as a whole message, and a part it copies from its
 * source can be larger: one of `size` over the limit is refused before anything of it is read,
 * as `getContent()` refuses it. An attachment that Gmail stores is opened with
 * `GmailApi.openAttachmentContent()` instead, which holds nothing of it.
 */
function storedAttachmentOpener(read: () => Promise<ArrayBuffer>, size: number): AttachmentOpener {
  return async () => {
    if (size > MAX_GMAIL_ATTACHMENT_BYTES) {
      throw new Error(
        `This attachment exceeds the ${MAX_GMAIL_ATTACHMENT_BYTES}-byte safe limit for a PDF read ` +
        "from a pending message or a draft.");
    }
    const bytes = new Uint8Array(await read());
    let offset = 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset < bytes.byteLength) {
          controller.enqueue(bytes.subarray(offset, offset += STORED_ATTACHMENT_STEP_BYTES));
        }
        if (offset >= bytes.byteLength) controller.close();
      },
    }, {highWaterMark: 0});
  };
}

@validateRpc()
class GmailAttachmentStub extends ApprovalQueueRpcTarget implements GmailAttachment {
  #ctx: GmailAttachmentContext;
  #info: GmailAttachmentInfo;
  #read: () => Promise<ArrayBuffer>;
  #open: AttachmentOpener;
  #validate?: () => void;

  constructor(
      ctx: GmailAttachmentContext, info: GmailAttachmentInfo, read: () => Promise<ArrayBuffer>,
      open: AttachmentOpener, validate?: () => void) {
    super(ctx.approvalQueue);
    this.#ctx = ctx;
    this.#info = info;
    this.#read = read;
    this.#open = open;
    this.#validate = validate;
  }

  async getMetadata(): Promise<GmailAttachmentInfo> {
    this.#validate?.();
    await this.#ctx.approvalQueue.authorizeObservation({
      title: "Read Gmail attachment metadata",
      description: "Read filename, MIME type, size, disposition, and availability.",
    });
    this.#validate?.();
    return this.#info;
  }

  async getContent(): Promise<ArrayBuffer> {
    this.#validate?.();
    if (!this.#info.readable || this.#info.size > MAX_GMAIL_ATTACHMENT_BYTES) {
      throw new Error(
        `Attachment is unavailable or exceeds the ${MAX_GMAIL_ATTACHMENT_BYTES}-byte safe limit.`);
    }
    const content = await this.#read();
    this.#validate?.();
    if (content.byteLength !== this.#info.size || content.byteLength > MAX_GMAIL_ATTACHMENT_BYTES) {
      throw new Error("Attachment no longer matches the authorized snapshot.");
    }
    await this.#ctx.approvalQueue.authorizeObservation({
      title: "Read Gmail attachment content",
      description: `Read ${content.byteLength} bytes from this snapshot-bound MIME part.`,
    });
    this.#validate?.();
    return content;
  }

  async readPdf(): Promise<GmailPdfText> {
    this.#validate?.();
    // A text that reads the attachment again has those reads authorized as it is read, which may
    // be after this capability is disposed, so the text holds the queue, and the pass over the
    // attachment its page images are read from, until it ends. Any other text needs neither,
    // and both are let go before it is returned.
    const releaseQueue = this.#ctx.approvalQueue.retain();
    const pages = forwardRangeReader(purpose => this.#openPdfAgain(purpose), GMAIL_PDF);
    const release = () => {
      pages.release();
      releaseQueue();
    };
    try {
      const {text, hasText, transcribed, rereads} = await this.#readPdf(pages.readRange);
      if (rereads) return {text: releasedAtEnd(text, release), hasText, transcribed};
      release();
      return {text, hasText, transcribed};
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * This attachment's text as its conversion gives it, once the read has been reported. Whatever
   * this throws, it has let go of what it opened: the attachment's bytes and the conversion.
   */
  async #readPdf(readRange: PdfRangeReader): Promise<PdfRead> {
    if (!/^\s*application\/pdf\s*(;|$)/i.test(this.#info.mimeType) &&
        !/\.pdf$/i.test(this.#info.filename ?? "")) {
      throw new Error("This attachment is not a PDF.");
    }
    const convert = this.#ctx.convertPdf;
    if (!convert) throw new Error("PDF reading is not available on this deployment.");
    const download = (await this.#open()).getReader();
    // The checks after the conversion must cover everything the text is converted from, and
    // Gmail's bytes are known to be the snapshot's only at their end, so a conversion that
    // answers before they have ended is refused.
    // Only a read that is outstanding is timed: the conversion takes the bytes at the pace of
    // its own upload.
    const upload = pdfUpload(download, () => readOrStall(download));
    let converted: PdfRead | undefined;
    try {
      // A refusal to transcribe says what the attachment's content is like, so it discloses
      // something too and has to be authorized: it rides back as a value, and is thrown only
      // once the read has been reported.
      const outcome = await convert(upload.pdf, readRange).catch((error: unknown) => {
        if (error instanceof TranscriptionRefusal) return {refusal: error};
        throw error;
      });
      if (!("refusal" in outcome)) converted = outcome;
      if (!upload.whole()) throw new Error(GMAIL_PDF.conversionFailed);
      this.#validate?.();
      await this.#ctx.approvalQueue.authorizeObservation({
        title: "Read Gmail attachment text",
        description: "Read the text of this PDF attachment.",
      });
      this.#validate?.();
      if ("refusal" in outcome) throw outcome.refusal;
      return outcome;
    } catch (error) {
      // A text refused after its conversion still holds the response open, and an idle timer.
      await converted?.text.cancel().catch(() => undefined);
      await download.cancel().catch(() => undefined);
      throw error;
    }
  }

  /**
   * Opens the attachment's bytes for a text that is being read, which may be long after
   * `readPdf()` returned and this capability was disposed. Each such open is a read of its own:
   * checked for staleness, opened with nothing of it read, reported, and checked again, and it is
   * let go when it is refused.
   */
  async #openPdfAgain({page, again}: Parameters<PdfOpener>[0]): Promise<ReadableStream<Uint8Array>> {
    this.#validate?.();
    const opened = await this.#open();
    try {
      await this.#ctx.approvalQueue.authorizeObservation({
        title: "Read Gmail attachment text",
        description: page === undefined
          ? "Read this PDF attachment whole, to render its pages and transcribe them."
          : `Read this PDF attachment's stored page images${again ? " again" : ""}, from page image ${
            page} on, to transcribe them.`,
      });
      this.#validate?.();
    } catch (error) {
      await opened.cancel().catch(() => undefined);
      throw error;
    }
    return opened;
  }
}

@validateRpc()
class GmailDraftAttachmentStub extends GmailAttachmentStub implements GmailDraftAttachment {
  #remove: () => Promise<void>;

  constructor(
      ctx: GmailContext, info: GmailAttachmentInfo, read: () => Promise<ArrayBuffer>,
      open: AttachmentOpener, validate: () => void, remove: () => Promise<void>) {
    super(ctx, info, read, open, validate);
    this.#remove = remove;
  }

  async remove(): Promise<void> {
    await this.#remove();
  }
}

// ── Hook delivery ───────────────────────────────────────────────────

/**
 * What a hook's delivery stub restores to: one firing at a time, of a message only if it is new
 * mail the binding would list (in the hook's thread, for a thread hook).
 */
@validateRpc()
class GmailHookDeliveryImpl extends RpcTarget implements GmailHookDelivery {
  constructor(
    private readonly params: GmailHookParams,
    private readonly readContext: () => Promise<GmailReadContext>,
    private readonly context: (read: GmailReadContext, approvalQueue: RpcStub<ApprovalQueue>) => GmailContext,
  ) {
    super();
  }

  async deliver(callback: RpcStub<GmailMessageHookTarget>, approvalQueue: RpcStub<ApprovalQueue>,
                messageId: string): Promise<void> {
    if (!GMAIL_PROVIDER_ID_RE.test(messageId)) throw new TypeError("Invalid Gmail message ID.");
    const {threadId} = this.params;
    // Re-checks the pinned account and the bound label, as opening a session does.
    const read = await this.readContext();
    let metadata: GmailMessageFull;
    try {
      metadata = await read.api.getMessageMetadata(messageId);
    } catch (error) {
      // Deleted since it arrived.
      if (error instanceof GmailApiError && error.status === 404) return;
      throw error;
    }
    if (metadata.id !== messageId) throw new Error("Gmail message identity changed unexpectedly.");
    const provider = parseGmailMessageMetadata(metadata);
    if (provider.labelIds.some(label => UNDELIVERED_GMAIL_LABELS.includes(label))) return;
    if (threadId !== undefined && provider.threadId !== threadId) return;
    const overlay = loadGmailOverlay(read.store);
    if (overlay.hiddenMessageIds.has(messageId)) return;
    // The same admission as listMessages(): the inbox, or the bound label.
    const labels = await currentLabels(read);
    if (!messageMayMatch(overlayMessageInfo(overlay, provider, labels.resources).labelIds,
        listRequest(read, threadId === undefined).predicates)) {
      return;
    }

    // Only now, so a skipped message takes no reference to the approval queue.
    const ctx = this.context(read, approvalQueue);
    const scope = ctx.restricted ? gmailRestrictedScope([messageId]) : GMAIL_MAILBOX_SCOPE;
    const message = new GmailMessageStub(ctx, messageId, provider.threadId, scope, undefined, provider);
    let info: GmailMessageInfo;
    try {
      info = await messageInfo(ctx, provider, overlay, labels);
      await ctx.approvalQueue.authorizeObservation({
        title: sanitizeTitle(`New Gmail message: ${info.subject}`),
        description: "Read the sender, recipients, timestamp, subject, and labels of a new message this hook watches for.",
      });
    } catch (error) {
      message[Symbol.dispose]();
      throw error;
    }
    admitReturnedLabels(ctx, info.labels);
    await callback.receiveMessage({info, message});
  }
}

// Every field the draft will hold, exactly as it will be written. `message` is the inline
// forward rebuilt from its source snapshot, whose headers and bodies replace the state's own.
async function describeDraftAction(
    sender: DescribedSender, intro: string, state: GmailDraftState,
    message?: GmailOutboundMessage): Promise<ActionDescriptionBuilder> {
  const threading = message ?? state;
  const described: DescribedMessage = {
    from: message?.from ?? state.from,
    replyTo: message?.replyTo ?? state.replyTo,
    to: message?.to ?? state.to,
    cc: message?.cc ?? state.cc,
    bcc: message?.bcc ?? state.bcc,
    subject: message?.subject ?? state.subject,
    ...(state.rfcMessageId !== undefined ? {messageId: state.rfcMessageId} : {}),
    ...(state.date !== undefined ? {date: state.date} : {}),
    ...(threading.inReplyTo ? {inReplyTo: threading.inReplyTo} : {}),
    ...(threading.references ? {references: threading.references} : {}),
    ...(state.threadId !== undefined ? {threadId: state.threadId} : {}),
    text: message?.body ?? state.text,
    ...((message?.html ?? state.html) !== undefined ? {html: message?.html ?? state.html} : {}),
  };
  const builder = describeMessage(sender, intro, described);
  if (message) {
    await describeOutboundAttachments(builder, message.attachments);
  } else {
    for (const [index, attachment] of state.attachments.entries()) {
      describeAttachment(builder, `Attachment ${index + 1}`, {
        filename: attachment.info.filename,
        contentType: attachment.info.mimeType,
        size: attachment.info.size,
        digest: attachment.contentDigest,
        disposition: attachment.info.disposition,
        contentId: attachment.info.contentId,
        origin: isUploadedAttachment(attachment) ? "agent" : "provider",
      });
    }
  }
  if (state.source) {
    builder.inline("Source", `${state.source.kind} from message ${state.source.messageId}`);
  }
  if (state.inReplyTo) builder.inline("Threading mode", "reply in source thread");
  return builder;
}

function describeDraftDeletion(state: GmailDraftState): RenderedDescription {
  return buildDescription("Delete this draft without sending it.")
    .inline("Draft ID", state.logicalId)
    .inline("Subject", state.subject)
    .finish();
}

async function createDraftFromMessage(
    ctx: GmailContext, sender: GmailSender, message: GmailOutboundMessage, options: {
      source?: GmailDraftSource;
      threadId?: string;
      sourceSnapshot?: GmailSourceAttachment;
      forwardInput?: {body?: string; options: GmailComposeOptions};
      uploads?: readonly GmailAttachmentInput[];
    } = {}): Promise<GmailDraft> {
  const {source, threadId, sourceSnapshot, forwardInput} = options;
  const logicalId = newGmailLogicalId("draft");
  let submitted = false;
  let uploaded: GmailUploadedAttachment[] = [];
  try {
    uploaded = await captureUploadedAttachments(ctx.store, options.uploads);
    const now = Date.now();
    const attachments: GmailDraftAttachmentState[] = await Promise.all(
      message.attachments.filter(attachment => !attachment.origin).map(async (attachment, index) => {
        const bytes = atob(attachment.data.replace(/\s/g, "")).length;
        return {
          key: String(index),
          info: {
            filename: attachment.filename || null,
            mimeType: attachment.contentType,
            size: bytes,
            disposition: attachment.disposition ?? null,
            ...(attachment.contentId ? {contentId: attachment.contentId} : {}),
            readable: bytes <= MAX_GMAIL_ATTACHMENT_BYTES,
          },
          contentDigest: await attachmentDigest(attachment),
        };
      }));
    attachments.push(...uploaded);
    const state: GmailDraftState = {
      logicalId,
      from: message.from,
      replyTo: message.replyTo,
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      date: new Date(now).toUTCString(),
      subject: message.subject,
      text: source?.format === "inline" ? forwardInput?.body ?? "" : message.body,
      ...(source?.format === "inline"
        ? (forwardInput?.options.html !== undefined ? {html: forwardInput.options.html} : {})
        : (message.html !== undefined ? {html: message.html} : {})),
      rfcMessageId: message.messageId,
      ...(message.inReplyTo ? {inReplyTo: message.inReplyTo} : {}),
      ...(message.references ? {references: message.references} : {}),
      ...(threadId ? {threadId} : {}),
      timestamp: now,
      ...(source ? {source} : {}),
      attachments,
      version: 0,
    };
    validateDraftState(state);
    const described = (await describeDraftAction({mailbox: ctx.selfEmail, delegated: sender.delegated},
      source?.kind === "reply" ? "Create a threaded reply draft."
        : source?.kind === "forward" ? "Create an inline forward draft." : "Create a draft.",
      state, message)).finish();
    const resource: GmailDraftResource = {
      logicalId, ...(source ? {source} : {}), createdAt: now, status: "active", version: 0,
      ...(source?.format === "inline" && sourceSnapshot ? {
        forwardSnapshot: sourceSnapshot,
        forwardBody: forwardInput?.body ?? "",
        ...(forwardInput?.options.html !== undefined
          ? {forwardHtml: forwardInput.options.html} : {}),
      } : {}),
    };
    ctx.store.putDraft(resource);
    await submitAction(ctx, {
      type: "draftCreate",
      draft: state,
      ...(sourceSnapshot ? {sourceAttachment: sourceSnapshot} : {}),
      exactOutput: true,
    }, {
      title: sanitizeTitle(`Create Gmail draft: ${state.subject || "(no subject)"}`),
      ...described,
    });
    submitted = true;
    return new GmailDraftStub(ctx, logicalId);
  } finally {
    if (!submitted) {
      ctx.store.deleteDraft(logicalId);
      ctx.store.releaseFile(sourceSnapshot);
      for (const attachment of uploaded) ctx.store.releaseFile(attachment.file);
    }
  }
}

type DraftCursorRef = {logicalId: string; providerId?: string};

function gmailDraftCursor(ctx: GmailContext): Cursor<GmailDraftEntry> {
  if (ctx.restricted) return restrictedDraftCursor(ctx);
  const emittedLogicalIds = new Set<string>();
  return new RpcCursor(new CursorPager<DraftCursorRef, OwnedGmailDraftEntry>({
    provider: "Gmail",
    async fetchPage(pageToken) {
      const page = await ctx.api.listDrafts(20, pageToken);
      const items: DraftCursorRef[] = [];
      for (const draft of page.drafts) {
        const resource = await ensureProviderDraft(ctx, draft);
        if (emittedLogicalIds.has(resource.logicalId) ||
            items.some(item => item.logicalId === resource.logicalId)) continue;
        items.push({logicalId: resource.logicalId, providerId: draft.id});
      }
      if (!pageToken) {
        for (const resource of ctx.store.listDrafts()) {
          if (!resource.providerId && resource.status === "active" &&
              !emittedLogicalIds.has(resource.logicalId) &&
              !items.some(item => item.logicalId === resource.logicalId)) {
            items.unshift({logicalId: resource.logicalId});
          }
        }
      }
      return {items, nextPageToken: page.nextPageToken};
    },
    async buildEntries(items) {
      const entries: OwnedGmailDraftEntry[] = [];
      try {
        for (const item of items) {
          try {
            const {state} = await loadSimulatedDraft(ctx, item.logicalId);
            entries.push({info: draftInfo(state), draft: new GmailDraftStub(ctx, item.logicalId)});
          } catch (error) {
            if (!(error instanceof Error) ||
                !/pending deletion|already been sent|has been deleted|was rejected|uncertain send outcome/
                  .test(error.message)) {
              throw error;
            }
          }
        }
        return entries;
      } catch (error) {
        disposeEntryTargets(entries, entry => entry.draft);
        throw error;
      }
    },
    authorize: async entries => {
      await ctx.approvalQueue.authorizeObservation({
        title: `Read ${entries.length} Gmail drafts`,
        description: "Fetch the next page with pending draft changes overlaid.",
      });
      for (const entry of entries) emittedLogicalIds.add(entry.info.id);
    },
    disposeEntries: entries =>
      disposeEntryTargets(entries, entry => entry.draft),
  }), ctx.approvalQueue);
}

function restrictedDraftCursor(ctx: GmailContext): Cursor<GmailDraftEntry> {
  const resources = ctx.store.listDrafts().filter(resource => resource.source &&
    resource.status === "active");
  return new RpcCursor(new CursorPager<GmailDraftResource, OwnedGmailDraftEntry>({
    provider: "Gmail",
    async fetchPage(pageToken) {
      const offset = pageToken ? Number(pageToken) : 0;
      const items = resources.slice(offset, offset + 20);
      const next = offset + items.length;
      return {items, ...(next < resources.length ? {nextPageToken: String(next)} : {})};
    },
    async buildEntries(items) {
      const entries: OwnedGmailDraftEntry[] = [];
      try {
        const sourceIds = new Set(items.flatMap(resource =>
          resource.source ? [resource.source.messageId] : []));
        const available = await messagesAvailableThroughRestriction(ctx, sourceIds);
        for (const resource of items) {
          if (!resource.source || !available.has(resource.source.messageId)) continue;
          try {
            const {state} = await loadSimulatedDraft(ctx, resource.logicalId);
            entries.push({
              info: draftInfo(state),
              draft: new GmailDraftStub(ctx, resource.logicalId),
            });
          } catch (error) {
            if (!(error instanceof Error) ||
                !/pending deletion|already been sent|has been deleted|was rejected|uncertain send outcome/
                  .test(error.message)) {
              throw error;
            }
          }
        }
        return entries;
      } catch (error) {
        disposeEntryTargets(entries, entry => entry.draft);
        throw error;
      }
    },
    authorize: entries => ctx.approvalQueue.authorizeObservation({
      title: `Read ${entries.length} restricted Gmail drafts`,
      description: "Read only same-binding drafts whose immutable source message remains admitted.",
    }),
    disposeEntries: entries =>
      disposeEntryTargets(entries, entry => entry.draft),
  }), ctx.approvalQueue);
}

@validateRpc()
class GmailDraftStub extends ApprovalQueueRpcTarget implements GmailDraft {
  #ctx: GmailContext;
  #logicalId: string;

  constructor(ctx: GmailContext, logicalId: string) {
    super(ctx.approvalQueue);
    this.#ctx = ctx;
    this.#logicalId = logicalId;
  }

  async getMetadata(): Promise<GmailDraftInfo> {
    const {state} = await loadSimulatedDraft(this.#ctx, this.#logicalId);
    const info = draftInfo(state);
    await this.#ctx.approvalQueue.authorizeObservation({
      title: sanitizeTitle(`Read Gmail draft: ${state.subject || "(no subject)"}`),
      description: "Read the draft's simulated identifiers, recipients, subject, and timestamp.",
    });
    return info;
  }

  async getContent(): Promise<EmailContent> {
    const {state} = await loadSimulatedDraft(this.#ctx, this.#logicalId);
    const sourceSnapshot = state.source?.kind === "forward" && state.source.format === "inline"
      ? pendingForwardSnapshot(this.#ctx.store, state.logicalId)
      : undefined;
    const message = sourceSnapshot
      ? await inlineForwardMessage(this.#ctx.api, this.#ctx.store, state, sourceSnapshot)
      : undefined;
    await this.#ctx.approvalQueue.authorizeObservation({
      title: "Read Gmail draft content",
      description: "Read the draft's simulated plain-text and HTML bodies.",
    });
    return {
      text: message?.body ?? state.text,
      ...((message?.html ?? state.html) !== undefined
        ? {html: message?.html ?? state.html} : {}),
    };
  }

  async attachments(): Promise<GmailDraftAttachmentEntry[]> {
    const {state, resource, full} = await loadSimulatedDraft(this.#ctx, this.#logicalId);
    const logicalId = resource.logicalId;
    const validateVersion = this.#versionValidator(logicalId);
    // A pre-upgrade update recorded the old parser's normalized sizes and types; the provider
    // part's own metadata describes the bytes a read returns.
    const historical = hasHistoricalDraftUpdate(this.#ctx.store, logicalId);
    // Bare indices name the revision an overlay was captured from, which a later write replaces.
    const identified = full !== undefined && resource.attachmentMessageId === full.message.id;
    const source = state.source?.kind === "forward"
      ? pendingForwardSnapshot(this.#ctx.store, logicalId) : undefined;
    if (!full && state.source?.kind === "forward" && state.attachments.length > 0 && !source) {
      throw new Error(
        "This pending forward draft uses an obsolete source snapshot. Reject and resubmit it.");
    }
    const providerSnapshots = full
      ? enumerateGmailAttachments(full.message.id, full.message.payload) : [];
    const providerParts = new Map(full ? providerSnapshots.map((snapshot, index) =>
      [providerAttachmentIdentity(resource, full.message.id, index).key, snapshot] as const) : []);
    const listed = source && state.source?.format === "inline"
      ? await rebuiltForwardAttachments(state.attachments,
        await inlineForwardMessage(this.#ctx.api, this.#ctx.store, state, source))
      : state.attachments.map(attachment => ({attachment, part: undefined}));
    const entries = listed.map(({attachment, part}) => {
      // Overlays queued before provider-qualified keys name parts by bare index. Only reads take
      // this path: removing one edits the overlay, and applying it re-checks the provider snapshot.
      const snapshot = part ? undefined : providerParts.get(attachment.key) ??
        (!identified && /^\d+$/.test(attachment.key) ? providerSnapshots[Number(attachment.key)] : undefined);
      const read = async (): Promise<ArrayBuffer> => {
        if (part) {
          return Uint8Array.from(atob(part.data.replace(/\s/g, "")), char => char.charCodeAt(0))
            .buffer as ArrayBuffer;
        }
        if (snapshot) return this.#ctx.api.getAttachmentContent(snapshot);
        if (source) return (await this.#ctx.store.readFile(source)).buffer as ArrayBuffer;
        throw new Error("This draft attachment is no longer available.");
      };
      const current = historical && snapshot ? {...attachment, info: {
        ...attachment.info,
        mimeType: snapshot.info.mimeType, size: snapshot.info.size, readable: snapshot.info.readable,
      }} : attachment;
      // Only a provider snapshot's bytes are Gmail's to stream. They are held to the size this
      // capability is listed with, as getContent() holds them.
      const open = snapshot &&
        (() => this.#ctx.api.openAttachmentContent({...snapshot, info: current.info}));
      return {
        info: current.info,
        attachment: this.#attachmentCapability(logicalId, current, read, open),
      };
    });
    try {
      await this.#ctx.approvalQueue.authorizeObservation({
        title: `List ${entries.length} Gmail draft attachments`,
        description: "Read attachment metadata from this exact simulated draft revision.",
      });
      validateVersion();
      return entries;
    } catch (error) {
      disposeEntryTargets(entries, entry => entry.attachment);
      throw error;
    }
  }

  #versionValidator(logicalId: string): () => void {
    const capturedVersion = this.#ctx.store.getDraft(logicalId)?.version;
    return () => {
      const resolved = this.#ctx.store.resolveDraftId(logicalId);
      const current = this.#ctx.store.getDraft(resolved);
      if (resolved !== logicalId || current?.status !== "active" ||
          current.version !== capturedVersion) {
        throw new Error("This draft attachment capability became stale after the draft changed.");
      }
    };
  }

  // A provider or forward-source part is bound to the draft revision it was listed from. An
  // upload stays bound to its key across edits, until it leaves the draft's local attachment
  // list. Its bytes are this binding's retained file while a pending action or an inline forward
  // holds one, and the part of Gmail's draft with its digest once the write that carried it applied.
  #attachmentCapability(
      logicalId: string, attachment: GmailDraftAttachmentState,
      readPart: () => Promise<ArrayBuffer> = () =>
        Promise.reject(new Error("This draft attachment is no longer available.")),
      openPart?: AttachmentOpener):
      GmailDraftAttachmentStub {
    const uploaded = isUploadedAttachment(attachment);
    const local = () => localDraftAttachments(this.#ctx.store, logicalId)
      ?.find(part => part.key === attachment.key);
    const upload = (timed: boolean) => async () => {
      const file = local()?.file;
      return file ? (await this.#ctx.store.readFile(file)).buffer as ArrayBuffer
        : this.#appliedUpload(logicalId, attachment, timed);
    };
    const read = uploaded ? upload(false) : readPart;
    // An upload is at most this binding's upload limit, so a PDF read takes it whole as well, and
    // gives up bytes of it that stop arriving from Gmail as it gives up any other attachment's.
    const open = uploaded
      ? storedAttachmentOpener(upload(true), attachment.info.size)
      : openPart ?? storedAttachmentOpener(read, attachment.info.size);
    const validate = uploaded ? () => {
      if (!local()) {
        throw new Error("This draft attachment capability became stale after the attachment changed.");
      }
    } : this.#versionValidator(logicalId);
    return new GmailDraftAttachmentStub(this.#ctx, attachment.info, read, open, validate, async () => {
      validate();
      await this.#update({}, state => {
        const target = state.attachments.find(part => part.key === attachment.key);
        if (!target) throw new Error("This draft attachment is no longer available.");
        if (state.source?.kind === "forward" && !isUploadedAttachment(target)) {
          throw new Error("A forward draft's source attachments cannot be removed.");
        }
        return state.attachments.filter(part => part.key !== attachment.key);
      });
    });
  }

  /**
   * The parts of Gmail's listing of the draft's current revision that may be an applied upload:
   * the one under its key first, then the others of its size, those with its filename and type
   * ahead, and whether the revision is too large to be read whole. None is proof that it is the
   * upload: the listing's order can differ from the MIME order that keys follow, and a write
   * whose outcome is not yet recorded, or another mail client's, leaves the keys naming an
   * earlier revision. A part's bytes are the upload's only once they have the upload's digest.
   */
  async #listedUpload(
      logicalId: string, attachment: GmailDraftAttachmentState, signal?: AbortSignal):
      Promise<{providerId: string; candidates: GmailAttachmentSnapshot[]; oversized: boolean}> {
    const gone = (cause?: unknown) => new Error("This draft attachment is no longer available.", {cause});
    const providerId = this.#ctx.store.getDraft(logicalId)?.providerId;
    if (!providerId || !attachment.contentDigest) throw gone();
    // The MIME tree alone: the draft's bodies, which a load of the draft fetches, are no part of this.
    const full = await this.#ctx.api.getDraftFull(providerId, signal).catch((error: unknown) => {
      throw error instanceof GmailApiError && error.status === 404 ? gone(error) : error;
    });
    const resource = this.#ctx.store.getDraft(logicalId);
    if (resource?.status !== "active" || resource.providerId !== providerId) throw gone();
    const rank = (part: GmailAttachmentSnapshot, index: number) =>
      providerAttachmentIdentity(resource, full.message.id, index).key === attachment.key ? 0
        : part.info.filename === attachment.info.filename &&
          part.info.mimeType === attachment.info.mimeType ? 1 : 2;
    const candidates = enumerateGmailAttachments(full.message.id, full.message.payload)
      .map((part, index) => ({part, rank: rank(part, index)}))
      .filter(({part}) => part.info.size === attachment.info.size)
      .toSorted((a, b) => a.rank - b.rank).map(({part}) => part);
    return {providerId, candidates,
      oversized: (full.message.sizeEstimate ?? 0) > MAX_GMAIL_DRAFT_MIME_BYTES};
  }

  /**
   * The bytes Gmail holds for an upload whose write applied, all of them checked against the
   * upload's digest before any is given. Each listed candidate is fetched alone, in turn; only
   * when none is the upload is it looked for, by that digest, in the draft's MIME, which is not
   * fetched once FULL reports it too large. For a PDF read, `timed`, each of Gmail's answers is
   * given up once it stops arriving.
   */
  async #appliedUpload(
      logicalId: string, attachment: GmailDraftAttachmentState, timed = false): Promise<ArrayBuffer> {
    const {api} = this.#ctx;
    const answered = <T>(ask: (signal?: AbortSignal) => Promise<T>) => timed ? wholeOrStall(ask) : ask();
    const {providerId, candidates, oversized} =
      await answered(signal => this.#listedUpload(logicalId, attachment, signal));
    for (const listed of candidates) {
      // Gmail destroys a draft's message when the draft is written, so a part listed just before
      // a write is gone: the upload is then looked for in the draft as it now is.
      const content = await (timed ? downloadAttachment(api, listed) : api.getAttachmentContent(listed))
        .catch((error: unknown) => {
          if (error instanceof GmailApiError && error.status === 404) return undefined;
          throw error;
        });
      if (content && await digestBytes(new Uint8Array(content)) === attachment.contentDigest) {
        return content;
      }
    }
    if (oversized) {
      throw new Error(
        `This Gmail draft exceeds the ${MAX_GMAIL_DRAFT_MIME_BYTES}-byte safe modification limit.`);
    }
    const {message} = await answered(signal => api.getDraft(providerId, signal));
    assertSafeDraftSize(message);
    // Parsed for its parts alone: a header another mail client added keeps the draft from being
    // rewritten, not from being read. A part is the upload only with the upload's digest, so where
    // the exact parse cannot take the draft's parts apart, a lenient one's parts are tried.
    const parts = await parseGmailDraftAttachments(message).then(
      exact => exact.map(part =>
        Uint8Array.from(atob(part.data.replace(/\s/g, "")), char => char.charCodeAt(0))),
      async () => (await parseMimeMessage(message.raw)).attachments.map(({content}) =>
        typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content)));
    for (const bytes of parts) {
      if (await digestBytes(bytes) === attachment.contentDigest) return bytes.buffer as ArrayBuffer;
    }
    throw new Error("This draft attachment is no longer available.");
  }

  async addAttachment(input: GmailAttachmentInput): Promise<GmailDraftAttachment> {
    const [attachment] = await captureUploadedAttachments(this.#ctx.store, [input]);
    try {
      await this.#update({}, state => [...state.attachments, attachment]);
    } catch (error) {
      this.#ctx.store.releaseFile(attachment.file);
      throw error;
    }
    return this.#attachmentCapability(this.#ctx.store.resolveDraftId(this.#logicalId), attachment);
  }

  async update(patch: GmailDraftPatch): Promise<void> {
    await this.#update(patch);
  }

  async #update(
      patch: GmailDraftPatch,
      replaceAttachments?: (state: GmailDraftState) => GmailDraftAttachmentState[]): Promise<void> {
    validateDraftPatch(patch);
    const loaded = await loadSimulatedDraft(this.#ctx, this.#logicalId, true);
    const {state, resource} = loaded;
    const logicalId = resource.logicalId;
    const recipientPatch = {
      ...(patch.to !== undefined ? {to: normalizeEmailRecipients(patch.to)} : {}),
      ...(patch.cc !== undefined ? {cc: normalizeEmailRecipients(patch.cc)} : {}),
      ...(patch.bcc !== undefined ? {bcc: normalizeEmailRecipients(patch.bcc)} : {}),
    };
    validateDraftRecipientPatch(state, recipientPatch);
    // Only the declared fields: validation leaves undeclared properties on `patch`. A new sender's
    // Reply-To comes from its Gmail settings, as Gmail's compose window, which has no Reply-To, does.
    const sender = patch.from !== undefined ? await resolveSender(this.#ctx, patch.from) : undefined;
    const patched = applyGmailDraftPatch(state, {
      ...(patch.subject !== undefined ? {subject: patch.subject} : {}),
      ...(patch.text !== undefined ? {text: patch.text} : {}),
      ...(patch.html !== undefined ? {html: patch.html} : {}),
      ...recipientPatch,
    }, sender && {from: sender.from, replyTo: sender.replyTo});
    if (replaceAttachments) patched.attachments = replaceAttachments(state);
    const revision = Math.max(patched.version, resource.version + 1);
    // Updating raw MIME necessarily writes Date and Message-ID headers. Persist them in the
    // approved state so retries and later dependent actions never generate different values.
    const after = {
      ...patched,
      date: patched.date ?? new Date().toUTCString(),
      version: revision,
      ...(!/^<[^<>\s@]+@[^<>\s@]+>$/.test(patched.rfcMessageId ?? "")
        ? {rfcMessageId: newGmailMessageId()} : {}),
    };
    validateDraftState(after);
    const sourceSnapshot = state.source?.kind === "forward" && state.source.format === "inline"
      ? pendingForwardSnapshot(this.#ctx.store, logicalId)
      : undefined;
    const expectedBefore = await freshDraftPrecondition(this.#ctx, loaded, sourceSnapshot);
    const descriptionMessage = sourceSnapshot
      ? await inlineForwardMessage(this.#ctx.api, this.#ctx.store, after, sourceSnapshot)
      : replaceAttachments ? this.#ctx.api.buildOutbound(draftSpec(after,
        await materializeDraftAttachments(this.#ctx.store, after, loaded.provider)))
      : undefined;
    const delegated = sender?.delegated ??
      (await sendAsEntry(this.#ctx.api, after.from, this.#ctx.selfEmail))?.treatAsAlias === false;
    const described = (await describeDraftAction({mailbox: this.#ctx.selfEmail, delegated},
      "Replace this draft with the message below.", after, descriptionMessage))
      .inline("Draft ID", logicalId)
      .finish();
    const previousVersion = resource.version;
    const resolved = this.#ctx.store.resolveDraftId(logicalId);
    const current = this.#ctx.store.getDraft(logicalId);
    if (resolved !== logicalId || !current || current.logicalId !== logicalId ||
        current.status !== "active" || current.version !== previousVersion) {
      throw new Error("The Gmail draft changed while this update was being prepared. Retry it.");
    }
    const dependencies = dependenciesFor(this.#ctx.store, logicalId, "draft");
    current.version = after.version;
    this.#ctx.store.putDraft(current);
    await submitAction(this.#ctx, {
      type: "draftUpdate",
      draftId: logicalId,
      after,
      expectedBefore,
      ...(dependencies.length === 0 && state.messageId
        ? {expectedProviderMessageId: state.messageId}
        : {}),
      ...(sourceSnapshot ? {sourceAttachment: sourceSnapshot} : {}),
      dependsOn: dependencies,
    }, {
      title: sanitizeTitle(`Update Gmail draft: ${after.subject || "(no subject)"}`),
      ...described,
    }, () => this.#ctx.store.restoreDraftVersion(
      logicalId, after.version, previousVersion, dependencies));
  }

  async delete(): Promise<void> {
    const loaded = await loadSimulatedDraft(this.#ctx, this.#logicalId, true);
    const {state, resource} = loaded;
    const logicalId = resource.logicalId;
    const version = resource.version;
    const sourceSnapshot = state.source?.kind === "forward" && state.source.format === "inline"
      ? pendingForwardSnapshot(this.#ctx.store, logicalId)
      : undefined;
    const expectedSnapshot = await freshDraftPrecondition(this.#ctx, loaded, sourceSnapshot);
    const resolved = this.#ctx.store.resolveDraftId(logicalId);
    const current = this.#ctx.store.getDraft(logicalId);
    if (resolved !== logicalId || !current || current.logicalId !== logicalId ||
        current.status !== "active" || current.version !== version) {
      throw new Error("The Gmail draft changed while deletion was being prepared. Retry it.");
    }
    const dependencies = dependenciesFor(this.#ctx.store, logicalId, "draft");
    current.version++;
    const submittedVersion = current.version;
    this.#ctx.store.putDraft(current);
    await submitAction(this.#ctx, {
      type: "draftDelete",
      draftId: logicalId,
      expectedSnapshot,
      ...(dependencies.length === 0 && state.messageId
        ? {expectedProviderMessageId: state.messageId}
        : {}),
      ...(sourceSnapshot ? {sourceAttachment: sourceSnapshot} : {}),
      dependsOn: dependencies,
    }, {
      title: sanitizeTitle(`Delete Gmail draft: ${state.subject || "(no subject)"}`),
      ...describeDraftDeletion(state),
    }, () => this.#ctx.store.restoreDraftVersion(
      logicalId, submittedVersion, version, dependencies));
  }

  async send(): Promise<string> {
    const loaded = await loadSimulatedDraft(this.#ctx, this.#logicalId, true);
    const {state, resource} = loaded;
    const logicalId = resource.logicalId;
    const version = resource.version;
    const recipients = [...state.to, ...state.cc, ...state.bcc];
    validateGmailRecipientCount(recipients);
    const importedWithNonTextContent = resource.providerId === resource.logicalId &&
      (state.html !== undefined || state.attachments.length > 0);
    if (state.text.length === 0 && !importedWithNonTextContent && state.source?.kind !== "reply" &&
        !(state.source?.kind === "forward" && state.source.format === "inline")) {
      throw new Error("A Gmail draft must contain a plain-text body before it can be sent.");
    }
    validateDraftState(state);
    const sourceSnapshot = state.source?.kind === "forward" && state.source.format === "inline"
      ? pendingForwardSnapshot(this.#ctx.store, logicalId)
      : undefined;
    const expectedSnapshot = await freshDraftPrecondition(this.#ctx, loaded, sourceSnapshot);
    // A send action always owns a fresh identity. Imported drafts can reuse a Message-ID from an
    // already-delivered message, which would make ambiguous-send reconciliation unsafe.
    // A draft's From may name an alias Gmail has stopped offering since it was saved.
    const {delegated} = await assertSenderUsable(this.#ctx.api, state.from, this.#ctx.selfEmail,
      " To send the draft from another address, update its from first.");
    const messageId = newGmailMessageId();
    const approved = {...state, rfcMessageId: messageId};
    const approvedMessage = sourceSnapshot
      ? await inlineForwardMessage(this.#ctx.api, this.#ctx.store, approved, sourceSnapshot)
      : undefined;
    const described = (await describeDraftAction({mailbox: this.#ctx.selfEmail, delegated},
      "Send this exact draft snapshot.", approved, approvedMessage))
      .inline("Draft ID", logicalId)
      .finish();
    const resolved = this.#ctx.store.resolveDraftId(logicalId);
    const current = this.#ctx.store.getDraft(logicalId);
    if (resolved !== logicalId || !current || current.logicalId !== logicalId ||
        current.status !== "active" || current.version !== version) {
      throw new Error("The Gmail draft changed while send was being prepared. Retry it.");
    }
    const dependencies = dependenciesFor(this.#ctx.store, logicalId, "draft");
    current.version++;
    const submittedVersion = current.version;
    this.#ctx.store.putDraft(current);
    await submitAction(this.#ctx, {
      type: "draftSend",
      draftId: logicalId,
      approved,
      expectedSnapshot,
      ...(dependencies.length === 0 && state.messageId
        ? {expectedProviderMessageId: state.messageId}
        : {}),
      messageId,
      ...(sourceSnapshot ? {sourceAttachment: sourceSnapshot} : {}),
      dependsOn: dependencies,
      submittedAt: Date.now(),
    }, {
      title: sanitizeTitle(`Send Gmail draft: ${state.subject || "(no subject)"}`),
      ...described,
    }, () => this.#ctx.store.restoreDraftVersion(
      logicalId, submittedVersion, version, dependencies));
    return messageId;
  }
}

function assertDependencies(store: GmailStore, action: {dependsOn?: number[]}): void {
  const pendingIds = new Set(store.listActions().map(item => item.id));
  const error = gmailDependencyError(action, pendingIds, store.decisions());
  if (error) throw new Error(error);
}

function providerDraftId(store: GmailStore, logicalId: string): string {
  const resource = store.getDraft(logicalId);
  if (!resource) throw new Error("Unknown Gmail draft resource.");
  if (resource.status === "rejected") throw new Error("The draft creation prerequisite was rejected.");
  if (resource.status === "deleted") throw new Error("This Gmail draft has been deleted.");
  if (resource.status === "sent") throw new Error("This Gmail draft has already been sent.");
  if (!resource.providerId) {
    throw new Error("The draft does not exist in Gmail yet. Approve its create action first.");
  }
  return resource.providerId;
}

async function reconcileDraftActionAlias(
    api: GmailApi, store: GmailStore, action: StoredGmailAction): Promise<void> {
  if (action.type !== "draftUpdate" && action.type !== "draftDelete" &&
      action.type !== "draftSend") return;
  if (applyingDraftCreates(store).length === 0) return;
  const resource = store.getDraft(action.draftId);
  if (!resource?.providerId) return;
  const provider = await api.getDraft(resource.providerId);
  const parsed = await parseSafeGmailDraft(provider.message);
  await mapMatchingApplyingDraftCreate(api, store, provider, parsed);
}

function providerLabelId(store: GmailStore, logicalId: string): string {
  const resource = store.getLabel(logicalId);
  if (!resource) return logicalId;
  if (resource.status === "rejected") throw new Error("The label creation prerequisite was rejected.");
  if (!resource.providerId) {
    throw new Error("The label does not exist in Gmail yet. Approve its create action first.");
  }
  return resource.providerId;
}

function isDefinitiveWriteRejection(error: unknown): boolean {
  return error instanceof GmailApiError && error.status >= 400 && error.status < 500 &&
    error.status !== 408 && error.status !== 429;
}

async function applyUncertainWrite<T>(
    store: GmailStore, actionId: number, write: () => Promise<T>): Promise<T> {
  store.markApplying(actionId);
  try {
    return await write();
  } catch (error) {
    // A definitive rejection proves this invocation did not mutate Gmail. Read/reconciliation
    // failures must never reach this path or erase an earlier invocation's uncertain outcome.
    if (isDefinitiveWriteRejection(error)) store.clearApplying(actionId);
    throw error;
  }
}

// `spec` completed from retained bytes: the forward source first (rebuilt inline, or attached as
// the original message), then the uploaded files.
async function exactSpecWithSource(
    api: GmailApi, store: GmailStore, spec: GmailOutboundSpec,
    snapshot: GmailSourceAttachment | undefined, inline = false,
    uploads: GmailAttachmentInput[] = []): Promise<GmailOutboundSpec> {
  if (!snapshot) {
    return uploads.length === 0 ? spec
      : {...spec, attachments: [...spec.attachments, ...uploads.map(gmailAttachmentInputToOutbound)]};
  }
  const bytes = await store.readFile(snapshot);
  if (inline) {
    if (spec.attachments.length > 0) {
      throw new Error("This inline forward has inconsistent attachment metadata.");
    }
    const message = await api.buildForwardFromBytes(
        {from: spec.from, replyTo: spec.replyTo ?? []}, bytes, spec.to, spec.text, {
      cc: spec.cc,
      bcc: spec.bcc,
      ...(spec.html !== undefined ? {html: spec.html} : {}),
      attachments: uploads,
    }, spec.messageId, spec.subject, spec.date);
    if (message.from !== spec.from || message.subject !== spec.subject ||
        message.to.join("\n") !== spec.to.join("\n") ||
        message.cc.join("\n") !== spec.cc.join("\n") ||
        message.bcc.join("\n") !== spec.bcc.join("\n")) {
      throw new Error("The stored forward source no longer matches its approved message.");
    }
    return {
      ...outboundSpec(message),
      ...(spec.date !== undefined ? {date: spec.date} : {}),
    };
  }
  return {
    ...spec,
    attachments: [
      materializeSourceAttachment(bytes, snapshot), ...uploads.map(gmailAttachmentInputToOutbound),
    ],
  };
}

/**
 * The email a stored send becomes. applyAction() sends exactly this, and a message waiting to be
 * sent is read back from it, so what a caller reads is what the approver is asked to send.
 *
 * `date` stands in for a `Date` header the stored message lacks. Left out, the MIME builder
 * stamps the time of the build. That is right for the email actually sent; a read-back passes
 * the submission time, so repeated reads agree with each other and with the message's timestamp.
 *
 * A draft send that carries no source snapshot takes its attachments from the Gmail draft.
 * `draft` is that draft when the caller has read it already, as applyAction() has in order to
 * check it against what was approved. Otherwise it is read here, unchecked: a read-back shows an
 * edit made in Gmail since the send was submitted, and applying the send then refuses it.
 */
async function buildPendingOutbound(
    api: GmailApi, store: GmailStore, action: GmailSendAction | GmailDraftSendAction,
    options: {date?: string; draft?: GmailProviderDraft} = {}): Promise<GmailOutboundMessage> {
  const dated = (spec: GmailOutboundSpec): GmailOutboundSpec =>
    spec.date === undefined && options.date !== undefined ? {...spec, date: options.date} : spec;
  if (action.type === "send") {
    return api.buildOutbound(await exactSpecWithSource(
      api, store, dated(action.spec), sendSourceSnapshot(action), action.forwardFormat === "inline",
      await uploadedInputs(store, action.uploadedAttachments ?? [])));
  }
  if (action.sourceAttachment) {
    return api.buildOutbound(await exactSpecWithSource(
      api, store, dated(draftSpec(action.approved)), action.sourceAttachment,
      action.approved.source?.format === "inline",
      await uploadedInputs(store, action.approved.attachments)));
  }
  let draft = options.draft;
  if (!draft) {
    const providerId = store.getDraft(action.draftId)?.providerId;
    if (providerId) {
      const {message} = await api.getDraft(providerId);
      draft = {message, parsed: await parseSafeGmailDraft(message)};
    } else if (!action.approved.attachments.every(attachment => attachment.file)) {
      throw new Error("This draft's attachments cannot be read until the draft exists in Gmail.");
    }
  }
  // A send whose historical predecessor wrote its parts carries their exact mapping instead.
  return api.buildOutbound(dated(draftSpec(action.approved, await materializeDraftAttachments(
    store, action.exactApproved ?? action.approved, draft,
    !action.exactApproved && hasHistoricalAttachments(action)))));
}

async function verifyReconciledSend(
    api: GmailApi, action: GmailSendAction, sent: {id: string; threadId: string},
    approvedFingerprint: string): Promise<void> {
  const provider = await api.getMessage(sent.id);
  if (provider.id !== sent.id || provider.threadId !== sent.threadId ||
      (action.threadId !== undefined && provider.threadId !== action.threadId)) {
    throw new Error(
      "A delivered Gmail message matched the approved Message-ID but not the approved thread.");
  }
  const deliveredParsed = await parseSafeGmailDraft(provider);
  if (!await matchesGmailFingerprint(provider, approvedFingerprint, deliveredParsed)) {
    throw new Error(
      "A delivered Gmail message matched the approved Message-ID but had different content.");
  }
}

async function sentMessageFingerprint(
    raw: string, threadId: string | undefined): Promise<string> {
  const parsed = await parseSafeGmailDraft({
    id: "approved-send",
    threadId: threadId ?? "approved-send",
    internalDate: "0",
    raw,
  });
  return gmailDraftFingerprint(parsed, threadId);
}

/** Actions queued before mutations named exact messages still apply to the whole thread. */
async function applyLegacyThreadMutation(
    api: GmailApi, threadId: string, operation: GmailMutationOperation,
    labelId: string | undefined): Promise<void> {
  const {add, remove} = mutationLabelChanges(operation, labelId);
  if (add.includes("TRASH")) await api.trashThread(threadId);
  else if (remove.includes("TRASH")) await api.untrashThread(threadId);
  else await api.modifyThread(threadId, add, remove);
}

async function applyMessageMutation(
    api: GmailApi, store: GmailStore, actionId: number,
    action: GmailMessageMutationAction): Promise<void> {
  const labelId = action.labelId ? providerLabelId(store, action.labelId) : undefined;
  const {add, remove} = mutationLabelChanges(action.operation, labelId);
  const reconciling = store.isApplying(actionId);
  let mayHaveWritten = reconciling;
  store.markApplying(actionId);
  try {
    if (action.target.kind === "thread") {
      await applyLegacyThreadMutation(api, action.target.threadId, action.operation, labelId);
      return;
    }
    const ids = action.target.messageIds;
    for (let i = 0; i < ids.length; i += GMAIL_BATCH_MODIFY_MAX_IDS) {
      const chunk = ids.slice(i, i + GMAIL_BATCH_MODIFY_MAX_IDS);
      try {
        await api.batchModifyMessages(chunk, add, remove);
      } catch (error) {
        if (!(reconciling && error instanceof GmailApiError && error.status === 404)) throw error;
        // A retry must not wedge on a message deleted since the first attempt, so modify the rest.
        const remaining = await existingMessageIds(api, chunk);
        if (remaining.length) await api.batchModifyMessages(remaining, add, remove);
      }
      mayHaveWritten = true;
    }
  } catch (error) {
    if (!mayHaveWritten && isDefinitiveWriteRejection(error)) store.clearApplying(actionId);
    throw error;
  }
}

async function existingMessageIds(api: GmailApi, ids: readonly string[]): Promise<string[]> {
  const existing: string[] = [];
  for (let i = 0; i < ids.length; i += 5) {
    const batch = ids.slice(i, i + 5);
    const found = await Promise.all(batch.map(async id => {
      try {
        await api.getMessageMetadata(id);
        return true;
      } catch (error) {
        if (error instanceof GmailApiError && error.status === 404) return false;
        throw error;
      }
    }));
    existing.push(...batch.filter((_, j) => found[j]));
  }
  return existing;
}

@validateRpc()
export class GmailGatekeeperImpl extends DurableObject<Env, GmailGatekeeperImplProps>
    implements Gatekeeper<GmailScopedSession | GmailSession | GmailGroupSession> {
  #applying = new Set<number>();
  #verifiedToken?: string;
  #subjectToken?: string;
  #tokenSubject?: string;
  #tokens = new AccessTokenCache(opts => {
    const account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(this.ctx.props.userObjectId));
    return account.getAccessToken(opts);
  });

  async #getTokenSubject(token: string): Promise<string> {
    if (token !== this.#subjectToken) {
      this.#tokenSubject = await getGoogleAccountSubject(token);
      this.#subjectToken = token;
    }
    return this.#tokenSubject!;
  }

  async #getAccessToken(opts?: AccessTokenRequest): Promise<string> {
    const token = await this.#tokens.get(opts);
    if (token !== this.#verifiedToken) {
      const pinned = this.ctx.storage.kv.get<string>("gmail:accountSubject");
      if (pinned && pinned !== await this.#getTokenSubject(token)) {
        throw new Error(
          "This Gmail binding belongs to a different Google account. Reconnect the original account.");
      }
      this.#verifiedToken = token;
    }
    return token;
  }

  /** The mailbox's address and its owner's Google account subject, which the binding pins. */
  async #getAccount(): Promise<{email: string; subject: string}> {
    const cached = this.ctx.storage.kv.get<string>("selfEmail");
    const token = await this.#getAccessToken();
    const [subject, description] = await Promise.all([
      this.#getTokenSubject(token), getGoogleAccountDescription(token),
    ]);
    if (!description.uniqueName) throw new Error("Google account has no email address.");
    const pinned = this.ctx.storage.kv.get<string>("gmail:accountSubject");
    if (pinned && pinned !== subject) {
      throw new Error(
        "This Gmail binding belongs to a different Google account. Reconnect the original account.");
    }
    // Legacy bindings predate subject pinning. Verify their last known email once before adopting
    // a stable subject; after that, Workspace primary-email renames are safe to accept.
    if (!pinned && cached && cached.toLowerCase() !== description.uniqueName.toLowerCase()) {
      throw new Error(
        "This Gmail binding belongs to a different Google account. Reconnect the original account.");
    }
    if (!pinned) this.ctx.storage.kv.put("gmail:accountSubject", subject);
    this.ctx.storage.kv.put("selfEmail", description.uniqueName);
    return {email: description.uniqueName, subject};
  }

  async #resolveBindingLabel(api: GmailApi): Promise<{id?: string; name?: string}> {
    if (this.ctx.props.labelName === undefined) return {};
    validateGmailLabelName(this.ctx.props.labelName);
    const labels = await api.listLabelRecords();
    const storedId = this.ctx.storage.kv.get<string>("gmail:bindingLabelId");
    if (storedId) {
      const label = labels.find(item => item.id === storedId);
      if (!label) {
        throw new Error(
          "The Gmail label bound to this connection no longer exists. Reconnect a label explicitly.");
      }
      return {id: storedId, name: label.name};
    }
    const label = labels.find(item => item.name === this.ctx.props.labelName);
    if (!label) throw new Error(`Gmail label not found: ${this.ctx.props.labelName}`);
    // Once recorded, a rename/delete/recreate by name can never retarget this binding.
    this.ctx.storage.kv.put("gmail:bindingLabelId", label.id);
    return {id: label.id, name: label.name};
  }

  async describe(): Promise<ResourceDescription> {
    if (this.ctx.props.groupAddress !== undefined) {
      const address = this.ctx.props.groupAddress;
      const outside = this.ctx.props.groupOutsideSenders === true;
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
    if (this.ctx.props.labelName !== undefined) {
      validateGmailLabelName(this.ctx.props.labelName);
      return {
        url: `https://mail.google.com/mail/#label/${encodeURIComponent(this.ctx.props.labelName)}`,
        title: `Gmail label: ${this.ctx.props.labelName}`,
        snippet: `Gmail messages with label: ${this.ctx.props.labelName}`,
        suggestedBindingName: "GMAIL_LABEL",
        tsType: "GmailScopedSession",
        hookTsType: "GmailMessageHook",
        hasActionCard: true,
      };
    }
    if (this.ctx.props.searchQuery !== undefined) {
      validateGmailQueryForGrouping(this.ctx.props.searchQuery);
      return {
        url: `https://mail.google.com/mail/#search/${encodeURIComponent(this.ctx.props.searchQuery)}`,
        title: `Gmail: ${this.ctx.props.searchQuery}`,
        snippet: "Gmail messages matching the connected search",
        suggestedBindingName: "GMAIL_SEARCH",
        tsType: "GmailScopedSession",
        hasActionCard: true,
      };
    }
    return {
      url: "https://mail.google.com/mail/",
      title: "Gmail Inbox",
      snippet: "Your personal Gmail inbox",
      suggestedBindingName: "GMAIL_INBOX",
      tsType: "GmailSession",
      hookTsType: "GmailMessageHook",
      hasActionCard: true,
    };
  }

  async renderActionCard(actionId: number, description: ActionDescription): Promise<string | null> {
    if (this.ctx.props.groupAddress !== undefined) return null;
    // Direct read-only point lookup: avoids `GmailStore` constructor scans and pruning side effects.
    const action = this.ctx.storage.kv.get<StoredGmailAction>(`pending:action:${actionId}`);
    if (!action) return null;
    if (action.type !== "send" && action.type !== "draftCreate" &&
        action.type !== "draftUpdate" && action.type !== "draftSend") {
      return null;
    }
    return renderGmailCardFromDescription(description)?.toHtml() ?? null;
  }

  async getTypeScriptTypes(): Promise<string> { return TYPES_CODE; }
  async getAutoApprovableActions(): Promise<ActionKind[]> {
    if (this.ctx.props.groupAddress !== undefined) return [];
    return [...actionKinds(MESSAGE_MUTATION_LABELS), ...actionKinds(RESOURCE_ACTION_LABELS)];
  }

  async startSession(
      approvalQueue: RpcStub<ApprovalQueue>,
  ): Promise<GmailScopedSession | GmailSession | GmailGroupSession> {
    if (this.ctx.props.groupAddress !== undefined) {
      return new GmailGroupSessionImpl(this.#groupContext(await this.#groupReadContext(), approvalQueue));
    }
    const ctx = this.#context(await this.#readContext(), approvalQueue);
    return ctx.restricted ? new GmailScopedSessionImpl(ctx) : new GmailSessionImpl(ctx);
  }

  [restore](params: GmailHookParams): GmailHookDelivery {
    if (this.ctx.props.groupAddress !== undefined) {
      if (params.threadId !== undefined) throw new TypeError("A group binding has no thread hooks.");
      return new GmailGroupHookDelivery(
        () => this.#groupReadContext(), () => this.#pinnedGroupReadContext(),
        (read, approvalQueue) => this.#groupContext(read, approvalQueue));
    }
    // The binding's own props decide admission; `params` can only narrow it to a thread.
    if (params.threadId !== undefined && !GMAIL_PROVIDER_ID_RE.test(params.threadId)) {
      throw new TypeError("Invalid Gmail thread ID.");
    }
    return new GmailHookDeliveryImpl(
      params, () => this.#readContext(), (read, approvalQueue) => this.#context(read, approvalQueue));
  }

  async #readContext(): Promise<GmailReadContext> {
    if (this.ctx.props.searchQuery !== undefined) {
      validateGmailQueryForGrouping(this.ctx.props.searchQuery);
    }
    const account = await this.#getAccount();
    const api = new GmailApi(account.email, opts => this.#getAccessToken(opts));
    const bindingLabel = await this.#resolveBindingLabel(api);
    return {
      api,
      store: new GmailStore(this.ctx.storage),
      selfEmail: account.email,
      accountSubject: account.subject,
      searchQuery: this.ctx.props.searchQuery,
      labelId: bindingLabel.id,
      labelName: bindingLabel.name,
      restricted: this.ctx.props.searchQuery !== undefined || bindingLabel.id !== undefined,
      providerLabels: () => api.listLabelRecords(),
      convertPdf: pdfConverter(this.env, GMAIL_PDF),
    };
  }

  #context(read: GmailReadContext, approvalQueue: RpcStub<ApprovalQueue>): GmailContext {
    const ctx: GmailContext = {
      ...read,
      approvalQueue: new SharedApprovalQueue(
        approvalQueue.dup(), [gmailUserSubresourceId(read.accountSubject)]),
      subscribe: (threadId, hook) => this.#subscribe(ctx, threadId, hook),
    };
    return ctx;
  }

  async #subscribe(
      ctx: GmailContext, threadId: string | undefined, hook: RpcStub<GmailMessageHookTarget>): Promise<void> {
    if (!gmailHooksConfigured(this.env)) throw new Error("Gmail hooks are not configured on this deployment.");
    if (ctx.searchQuery !== undefined) {
      throw new Error(
        "A Gmail search binding can't be watched for new mail. Connect the inbox or a label instead.");
    }
    const {emailAddress} = await ctx.api.getProfile();
    const params: GmailHookParams = threadId === undefined ? {} : {threadId};
    using delivery: RpcStub<GmailHookDelivery> = await this.ctx.restore(params);
    const controller = this.ctx.exports.GmailHookController({props: {
      ...params,
      key: crypto.randomUUID(),
      mailbox: emailAddress.toLowerCase(),
      userObjectId: this.ctx.props.userObjectId,
      // Only the driver's prefilter: the inbox for a mailbox hook, the bound label on a label
      // binding, and nothing for a thread hook on a whole mailbox.
      labelId: threadId === undefined ? ctx.labelId ?? "INBOX" : ctx.labelId,
      delivery,
    }});
    const label = ctx.labelName === undefined ? undefined : `"${plainInline(ctx.labelName)}"`;
    const watched = threadId === undefined
      ? `received ${label ? `with the Gmail label ${label}` : "in the Gmail inbox"}`
      : `received in Gmail thread ${threadId}${label ? ` with the label ${label}` : ""}`;
    await ctx.approvalQueue.bindHook(controller, hook, {
      title: "Watch for new Gmail messages",
      description: `Call this hook with each new message ${watched}, letting it read that message ` +
        "and queue replies and changes for approval.",
    });
  }

  /**
   * The group, as Cloud Identity names it now. Pinned by its resource name on first use, so a group
   * deleted and recreated at the same address is refused rather than taken for the original.
   */
  async #groupReadContext(): Promise<GmailGroupReadContext> {
    const address = this.ctx.props.groupAddress!;
    const {email: selfEmail} = await this.#getAccount();
    const identity = new CloudIdentityApi(opts => this.#getAccessToken(opts));
    const state = new GmailGroupState(this.ctx.storage);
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
    return {
      api: new GmailApi(selfEmail, opts => this.#getAccessToken(opts)), group: this.#bound(group), revalidate,
    };
  }

  /**
   * The group as {@link #groupReadContext} last resolved it and the mailbox as {@link #getAccount}
   * last verified it, with no Google request. For screening, which `deliver` re-checks in full.
   */
  async #pinnedGroupReadContext(): Promise<GmailGroupReadContext> {
    const state = new GmailGroupState(this.ctx.storage);
    if (state.gone) throw new GmailGroupGone();
    const group = state.pinnedGroup;
    const selfEmail = this.ctx.storage.kv.get<string>("selfEmail");
    if (!group || !selfEmail) return await this.#groupReadContext();
    return {
      api: new GmailApi(selfEmail, opts => this.#getAccessToken(opts)), group: this.#bound(group),
      // Screening decides only whether to start a firing; the delivery resolves the group again.
      revalidate: async () => {},
    };
  }

  /** `group` with what this binding's own URL says of it. */
  #bound(group: CloudIdentityGroup): GmailGroupReadContext["group"] {
    return {...group, outsideSenders: this.ctx.props.groupOutsideSenders === true};
  }

  #groupContext(read: GmailGroupReadContext, approvalQueue: RpcStub<ApprovalQueue>): GmailGroupContext {
    const attachments: GmailAttachmentContext = {
      approvalQueue: new SharedApprovalQueue(approvalQueue.dup(), [gmailGroupSubresourceId(read.group)]),
      convertPdf: pdfConverter(this.env, GMAIL_PDF),
    };
    const ctx: GmailGroupContext = {
      ...read,
      approvalQueue: attachments.approvalQueue,
      subscribe: hook => this.#groupSubscribe(ctx, hook),
      attachment: (snapshot, readmit) => new GmailAttachmentStub(
        attachments, snapshot.info,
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
    if (!gmailHooksConfigured(this.env)) throw new Error("Gmail hooks are not configured on this deployment.");
    const {emailAddress} = await ctx.api.getProfile();
    using delivery: RpcStub<GmailHookDelivery> = await this.ctx.restore({});
    const controller = this.ctx.exports.GmailHookController({props: {
      key: crypto.randomUUID(),
      mailbox: emailAddress.toLowerCase(),
      userObjectId: this.ctx.props.userObjectId,
      screened: true,
      delivery,
    }});
    await ctx.approvalQueue.bindHook(controller, hook, {
      title: `Watch for new ${ctx.group.address} mail`,
      description: `Call this hook with each new message sent to ${ctx.group.address}, letting it ` +
        "read that message.",
    });
  }

  async applyAction(actionId: number, _cache: RpcStub<GitCache>): Promise<void> {
    if (this.ctx.props.groupAddress !== undefined) throw new Error("A Google Group binding has no actions.");
    const store = new GmailStore(this.ctx.storage);
    const initialAction = store.getAction(actionId);
    if (!initialAction) throw new Error(`Unknown pending Gmail action: ${actionId}`);
    if (this.#applying.has(actionId)) throw new Error(`Gmail action ${actionId} is already applying.`);
    this.#applying.add(actionId);
    try {
      const selfEmail = (await this.#getAccount()).email;
      const api = new GmailApi(selfEmail, opts => this.#getAccessToken(opts));

      await reconcileDraftActionAlias(api, store, initialAction);
      const action = store.getAction(actionId);
      if (!action) throw new Error(`Unknown pending Gmail action: ${actionId}`);
      if ("dependsOn" in action) assertDependencies(store, action);
      if (isLegacyGmailAction(action) &&
          (action.type === "send" || action.type === "reply" || action.type === "forward")) {
        throw new Error(
          "This legacy outbound Gmail action cannot be retried safely. Inspect Sent mail to " +
          "determine whether it was delivered before rejecting or resubmitting it.");
      }
      if ((this.ctx.props.searchQuery !== undefined || this.ctx.props.labelName !== undefined) &&
          isLegacyGmailAction(action)) {
        throw new Error(
          "This legacy Gmail action cannot be applied through a restricted binding safely.");
      }

      switch (action.type) {
      case "messageMutation":
        await applyMessageMutation(api, store, actionId, action);
        break;
      case "send": {
        // Refuse inconsistent snapshot metadata on every path, including those that only
        // reconcile a send Gmail already has.
        sendSourceSnapshot(action);
        const receipt = store.sentMessageByRfcMessageId(action.spec.messageId);
        if (receipt) {
          store.completeSentAction(actionId, action.spec.messageId, {
            id: receipt.providerId,
            threadId: receipt.threadId,
          });
          return;
        }
        if (store.isApplying(actionId)) {
          const existing = await api.findMessageByRfcMessageId(action.spec.messageId, "delivered");
          if (!existing) {
            throw new Error(
              "The previous Gmail send outcome is still unknown, so it may already have been sent; " +
              "refusing to risk duplicate delivery. Check your Sent mail, then deny this request to " +
              "clear it.");
          }
          let approvedFingerprint = store.getSendFingerprint(actionId, action.spec.messageId);
          if (!approvedFingerprint) {
            approvedFingerprint = await sentMessageFingerprint(
              (await buildPendingOutbound(api, store, action)).raw, action.threadId);
            store.setSendFingerprint(actionId, action.spec.messageId, approvedFingerprint);
          }
          await verifyReconciledSend(api, action, existing, approvedFingerprint);
          store.completeSentAction(actionId, action.spec.messageId, existing);
          return;
        }
        const message = await buildPendingOutbound(api, store, action);
        await assertSenderUsable(api, message.from, selfEmail);
        store.setSendFingerprint(
          actionId, action.spec.messageId,
          await sentMessageFingerprint(message.raw, action.threadId));
        const sent = await applyUncertainWrite(
          store, actionId, () => api.sendRawMessage(message.raw, action.threadId));
        store.completeSentAction(actionId, action.spec.messageId, sent);
        return;
      }
      case "draftCreate": {
        const resource = store.getDraft(action.draft.logicalId);
        if (!resource || resource.status !== "active") {
          throw new Error("The provisional Gmail draft is no longer active.");
        }
        const approved = await approvedCreateOutput(api, store, action);
        const storedReceipt = store.getDraftWriteReceipt(actionId);
        if (storedReceipt) {
          const baseline = await readDraftProviderBaseline(api, store, actionId, storedReceipt, approved);
          store.completeDraftWrite(actionId, baseline, approved.fingerprint, storedReceipt);
          return;
        }
        if (resource.providerId) {
          const current = await api.getDraft(resource.providerId);
          const parsed = await parseSafeGmailDraft(current.message);
          const provider = {message: current.message, parsed};
          const fingerprint = await gmailDraftFingerprint(parsed, current.message.threadId);
          const {exactState, ...output} = await exactDraftOutput(api, store, approved, provider);
          if (!await holdsDraftOutput(api, store, approved, provider, fingerprint, {exactState, ...output})) {
            throw new Error(
              "The mapped Gmail draft no longer matches the approved create action.");
          }
          const receipt = {
            draftId: resource.providerId,
            messageId: current.message.id,
            threadId: current.message.threadId,
          };
          store.setDraftWriteReceipt(actionId, receipt);
          store.completeDraftWrite(actionId, {
            ...receipt,
            ...output,
            fingerprint,
            appliedAttachments: await captureDraftAttachmentIdentities(
              exactState.attachments, parsed, current.message.id),
          }, approved.fingerprint);
          return;
        }
        if (store.isApplying(actionId)) {
          if (!action.draft.rfcMessageId) {
            throw new Error("The staged Gmail draft has no stable Message-ID for reconciliation.");
          }
          const existing = await api.findDraftByRfcMessageId(action.draft.rfcMessageId);
          if (!existing) {
            draftSourceSnapshot(action);
            throw new Error(
              "The previous Gmail draft creation outcome is still unknown, so the draft may already " +
              "exist; refusing to create a duplicate. Check your Drafts, then deny this request to " +
              "clear it.");
          }
          const current = await api.getDraft(existing.id);
          const receipt = {
            draftId: existing.id,
            messageId: current.message.id,
            threadId: current.message.threadId,
            unverified: true as const,
          };
          store.setDraftWriteReceipt(actionId, receipt);
          const parsed = await parseSafeGmailDraft(current.message);
          const provider = {message: current.message, parsed};
          const fingerprint = await gmailDraftFingerprint(parsed, current.message.threadId);
          const {exactState, ...output} = await exactDraftOutput(api, store, approved, provider);
          if (!await holdsDraftOutput(api, store, approved, provider, fingerprint, {exactState, ...output})) {
            throw new Error(
              "The reconciled Gmail draft no longer matches the approved create action.");
          }
          store.completeDraftWrite(actionId, {
            ...receipt,
            ...output,
            fingerprint,
            appliedAttachments: await captureDraftAttachmentIdentities(
              exactState.attachments, parsed, current.message.id),
          }, approved.fingerprint);
          return;
        }
        const message = await draftWriteMessage(api, store, action.draft, approved.snapshot);
        const created = await applyUncertainWrite(
          store, actionId, () => api.createDraft(message.raw, action.draft.threadId));
        const receipt = {
          draftId: created.id,
          messageId: created.message.id,
          ...(created.message.threadId ? {threadId: created.message.threadId} : {}),
        };
        store.setDraftWriteReceipt(actionId, receipt);
        const baseline = await readDraftProviderBaseline(api, store, actionId, receipt, approved);
        store.completeDraftWrite(actionId, baseline, approved.fingerprint, receipt);
        return;
      }
      case "draftUpdate": {
        const storedReceipt = store.getDraftWriteReceipt(actionId);
        if (storedReceipt?.missing) {
          store.completeMissingDraftUpdate(actionId);
          return;
        }
        const id = providerDraftId(store, action.draftId);
        const approved = {state: action.after, snapshot: action.sourceAttachment,
          historical: !isVersionedGmailFingerprint(action.expectedBefore),
          historicalAttachments: hasHistoricalAttachments(action),
          ...(action.exactAfter ? {exactState: action.exactAfter} : {}),
          fingerprint: await draftOutputFingerprint(api, store, action.after, action.sourceAttachment)};
        if (storedReceipt) {
          const baseline = await readDraftProviderBaseline(api, store, actionId, storedReceipt, approved);
          store.completeDraftWrite(actionId, baseline, approved.fingerprint, storedReceipt);
          store.updateDraftForwardContent(action.draftId, action.after);
          return;
        }
        const current = await api.getDraft(id);
        const reconciling = store.isApplying(actionId);
        if (!reconciling && action.expectedProviderMessageId &&
            current.message.id !== action.expectedProviderMessageId) {
          throw new Error(
            "The Gmail draft revision changed outside this approval sequence; refusing to update it.");
        }
        const parsed = await parseSafeGmailDraft(current.message);
        const provider = {message: current.message, parsed};
        const currentFingerprint = await gmailDraftFingerprint(parsed, current.message.threadId);
        // Re-keying fails on a drifted draft, so a fresh write must reach the fences below first.
        const reconciled = reconciling ? await exactDraftOutput(api, store, approved, provider) : undefined;
        if (reconciled ? await holdsDraftOutput(api, store, approved, provider, currentFingerprint, reconciled)
            : currentFingerprint === approved.fingerprint) {
          const {exactState, ...output} = reconciled ?? await exactDraftOutput(api, store, approved);
          store.completeMatchingDraftUpdate(actionId, {
            draftId: id,
            messageId: current.message.id,
            fingerprint: currentFingerprint,
            ...output,
            appliedAttachments: await captureDraftAttachmentIdentities(
              exactState.attachments, parsed, current.message.id),
          }, approved.fingerprint);
          store.updateDraftForwardContent(action.draftId, action.after);
          return;
        }
        // Gmail replaces a draft's message ID on every edit but offers no conditional write.
        // Checking both identity and content catches every stale revision visible to this preflight.
        if (action.expectedProviderMessageId &&
            current.message.id !== action.expectedProviderMessageId) {
          throw new Error(
            "The Gmail draft revision changed outside this approval sequence; refusing to update it.");
        }
        if (!await matchesGmailFingerprint(current.message, action.expectedBefore, parsed)) {
          throw new Error(
            "The Gmail draft changed outside this approval sequence; refusing to apply a different update.");
        }
        // A forward's source parts come from its retained snapshot, so only other drafts re-key.
        // The write re-encodes what it re-keys, so the mapping is recorded before it can land.
        const writeState = action.exactAfter ?? (approved.historicalAttachments && !action.sourceAttachment
          ? await refreshLegacyDraftAttachments(action.after, provider) : action.after);
        if (writeState !== action.after && !action.exactAfter) {
          store.recordExactDraftUpdate(actionId, writeState);
        }
        const message = await draftWriteMessage(api, store, writeState, action.sourceAttachment, provider);
        const updated = await applyUncertainWrite(
          store, actionId, () => api.updateDraft(id, message.raw, action.after.threadId));
        if (updated.id !== id) {
          throw new Error("Gmail returned a different draft after updating it.");
        }
        const receipt = {
          draftId: updated.id,
          messageId: updated.message.id,
          threadId: updated.message.threadId ?? current.message.threadId,
        };
        store.setDraftWriteReceipt(actionId, receipt);
        const baseline = await readDraftProviderBaseline(
          api, store, actionId, receipt, {...approved, exactState: writeState});
        store.completeDraftWrite(actionId, baseline, approved.fingerprint, receipt);
        store.updateDraftForwardContent(action.draftId, action.after);
        return;
      }
      case "draftDelete": {
        const existing = store.getDraft(action.draftId);
        if (store.isApplying(actionId) && existing?.status === "deleted") break;
        const reconciling = store.isApplying(actionId);
        const id = providerDraftId(store, action.draftId);
        let current: GmailDraftRaw;
        try {
          current = await api.getDraft(id);
        } catch (error) {
          if (!(error instanceof GmailApiError && error.status === 404)) {
            throw error;
          }
          const resource = store.getDraft(action.draftId);
          if (!resource) {
            throw new Error(
              "The Gmail draft resource disappeared while being deleted.", {cause: error});
          }
          resource.status = "deleted";
          resource.version++;
          store.putDraft(resource);
          store.clearDraftForwardSnapshot(action.draftId);
          store.clearApplying(actionId);
          break;
        }
        if (current.id !== id) throw new Error("Gmail returned a different draft during deletion.");
        // A successful GET of this exact draft proves the earlier DELETE did not complete.
        if (reconciling) store.clearApplying(actionId);
        if (action.expectedProviderMessageId &&
            current.message.id !== action.expectedProviderMessageId) {
          throw new Error(
            "The Gmail draft revision changed outside this approval sequence; refusing to delete it.");
        }
        const parsed = await parseSafeGmailDraft(current.message);
        if (!await matchesGmailFingerprint(current.message, action.expectedSnapshot, parsed)) {
          throw new Error(
            "The Gmail draft changed outside this approval sequence; refusing to delete a different revision.");
        }
        try {
          await applyUncertainWrite(store, actionId, () => api.deleteDraft(id));
        } catch (error) {
          if (!(error instanceof GmailApiError && error.status === 404)) throw error;
        }
        const resource = store.getDraft(action.draftId)!;
        resource.status = "deleted";
        resource.version++;
        store.putDraft(resource);
        store.clearDraftForwardSnapshot(action.draftId);
        break;
      }
      case "draftSend": {
        const resource = store.getDraft(action.draftId)!;
        const receipt = action.messageId
          ? store.sentMessageByRfcMessageId(action.messageId)
          : undefined;
        if (receipt) {
          store.completeSentAction(actionId, action.messageId!, {
            id: receipt.providerId,
            threadId: receipt.threadId,
          });
          return;
        }
        if (store.isApplying(actionId)) {
          const sent = action.messageId
            ? await api.findMessageByRfcMessageId(action.messageId, "delivered")
            : undefined;
          if (!sent) {
            throw new Error(
              "The previous Gmail draft send outcome is still unknown, so it may already have been " +
              "sent; refusing to risk duplicate delivery. Check your Sent mail, then deny this " +
              "request to clear it.");
          }
          const sentMessage = await api.getMessage(sent.id);
          if (sentMessage.id !== sent.id ||
              (action.approved.threadId !== undefined &&
               sentMessage.threadId !== action.approved.threadId)) {
            throw new Error(
              "A delivered Gmail message matched the approved Message-ID but not the approved draft.");
          }
          const sentParsed = await parseSafeGmailDraft(sentMessage);
          let approvedOutputFingerprint = store.getSendFingerprint(actionId, action.messageId!);
          if (!approvedOutputFingerprint) {
            approvedOutputFingerprint = await draftOutputFingerprint(
              api, store, action.exactApproved ?? action.approved, action.sourceAttachment);
            store.setSendFingerprint(actionId, action.messageId!, approvedOutputFingerprint);
          }
          if (!await matchesGmailFingerprint(sentMessage, approvedOutputFingerprint, sentParsed)) {
            throw new Error(
              "A delivered Gmail message matched the approved Message-ID but had different content.");
          }
          store.completeSentAction(actionId, action.messageId!, sent);
          return;
        }
        // Before the draft's last read: nothing may come between that revision check and the send.
        await assertSenderUsable(api, action.approved.from, selfEmail);
        const id = providerDraftId(store, action.draftId);
        const current = await api.getDraft(id);
        if (action.expectedProviderMessageId &&
            current.message.id !== action.expectedProviderMessageId) {
          throw new Error(
            "The Gmail draft revision changed outside this approval sequence; refusing to send it.");
        }
        const parsed = await parseSafeGmailDraft(current.message);
        if (!await matchesGmailFingerprint(current.message, action.expectedSnapshot, parsed)) {
          throw new Error(
            "The Gmail draft changed outside this approval sequence; refusing to send different content.");
        }
        const approved = await buildPendingOutbound(
          api, store, action, {draft: {message: current.message, parsed}});
        if (action.messageId) {
          store.setSendFingerprint(
            actionId, action.messageId,
            await sentMessageFingerprint(approved.raw, action.approved.threadId));
        }
        const sent = await applyUncertainWrite(
          store, actionId, () => api.sendDraft(id, approved.raw, action.approved.threadId));
        if (action.messageId) {
          store.completeSentAction(actionId, action.messageId, sent);
          return;
        }
        resource.status = "sent";
        resource.version++;
        store.putDraft(resource);
        store.clearDraftForwardSnapshot(action.draftId);
        break;
      }
      case "labelCreate": {
        const resource = store.getLabel(action.label.logicalId);
        if (!resource || resource.status !== "active") {
          throw new Error("The provisional Gmail label is no longer active.");
        }
        if (resource.providerId) {
          const existing = (await api.listLabelRecords()).find(
            label => label.id === resource.providerId && label.type === "user");
          if (!existing || existing.name !== resource.name) {
            throw new Error("The mapped Gmail label no longer matches its approved creation.");
          }
          break;
        }
        if (store.isApplying(actionId)) {
          const matches = (await api.listLabelRecords()).filter(
            label => label.type === "user" && label.name === action.label.name);
          if (matches.length !== 1) {
            throw new Error(
              "The previous Gmail label creation outcome is unknown, so the label may already " +
              "exist; refusing to map or create a label. Check your labels, then deny this request " +
              "to clear it.");
          }
          store.mapLabelToProvider(actionId, matches[0]);
          break;
        }
        const created = await applyUncertainWrite(
          store, actionId, () => api.createLabel(action.label.name));
        store.mapLabelToProvider(actionId, created);
        break;
      }
      case "labelRename": {
        const id = providerLabelId(store, action.labelId);
        const current = await api.getLabel(id);
        if (current.type !== "user") throw new Error("Only custom Gmail labels can be renamed.");
        if (current.name !== action.name) {
          if (current.name !== action.expectedName) {
            throw new Error(
              "The Gmail label changed outside this approval sequence; refusing to rename it.");
          }
          const renamed = await applyUncertainWrite(
            store, actionId, () => api.renameLabel(id, action.name));
          if (renamed.name !== action.name) {
            throw new Error("Gmail returned a different label name after renaming it.");
          }
        }
        const resource = store.getLabel(action.labelId);
        if (resource) {
          resource.name = action.name;
          store.putLabel(resource);
        }
        break;
      }
      case "labelDelete": {
        const id = providerLabelId(store, action.labelId);
        try {
          await applyUncertainWrite(store, actionId, () => api.deleteLabel(id));
        } catch (error) {
          if (!(error instanceof GmailApiError && error.status === 404)) throw error;
        }
        const resource = store.getLabel(action.labelId);
        if (resource) {
          resource.status = "deleted";
          store.putLabel(resource);
        }
        break;
      }
      case "archive": await api.modifyThread(action.threadId, [], ["INBOX"]); break;
      case "trash": await api.trashThread(action.threadId); break;
      case "markRead": await api.modifyThread(action.threadId, [], ["UNREAD"]); break;
      case "markUnread": await api.modifyThread(action.threadId, ["UNREAD"], []); break;
      default:
        action satisfies never;
        throw new Error(`Unknown Gmail action type: ${(action as {type: string}).type}`);
      }

      store.setDecision(actionId, "applied");
      store.removeAction(actionId);
      store.clearApplying(actionId);
      store.pruneDecisions();
    } finally {
      this.#applying.delete(actionId);
    }
  }

  async rejectAction(actionId: number): Promise<void | {restart?: boolean}> {
    const store = new GmailStore(this.ctx.storage);
    const action = store.getAction(actionId);
    if (!action) throw new Error(`Unknown pending Gmail action: ${actionId}`);
    if (this.#applying.has(actionId)) throw new Error(`Gmail action ${actionId} is already applying.`);
    // An earlier apply's uncertain outcome does not block the rejection: it withdraws the action,
    // and whatever Gmail already did stays.
    const receipt = store.getDraftWriteReceipt(actionId);
    const uncertain = store.isApplying(actionId);
    if (receipt && !receipt.missing && action.type === "draftCreate") {
      // The stable Message-ID proves the remote write is real even if its content changed before
      // reconciliation. Preserve that provider draft while rejecting the local pending action.
      store.mapDraftToProvider(action.draft.logicalId, receipt.draftId, actionId);
    }
    const sentMessageId = action.type === "send" ? ("spec" in action ? action.spec.messageId : undefined)
      : action.type === "draftSend" ? action.messageId : undefined;
    if (uncertain && sentMessageId) store.markSendWithdrawn(sentMessageId);
    store.setDecision(actionId, "rejected");
    store.removeAction(actionId);
    store.clearApplying(actionId);
    if (action.type === "draftCreate") {
      const resource = store.getDraft(action.draft.logicalId);
      if (resource) {
        // Rejecting reconciliation cannot undo an identified provider write, so keep it visible.
        // A draft an unidentified write may have created is left in Gmail, untracked.
        if (receipt?.missing) resource.status = "deleted";
        else if (!resource.providerId) resource.status = "rejected";
        resource.version++;
        store.putDraft(resource);
        if (resource.status === "rejected" || receipt?.missing) {
          store.clearDraftForwardSnapshot(action.draft.logicalId);
        }
      }
    } else if (action.type === "draftUpdate" || action.type === "draftDelete" ||
        action.type === "draftSend") {
      const resource = store.getDraft(action.draftId);
      if (resource) {
        if (receipt?.missing) resource.status = "deleted";
        resource.version++;
        store.putDraft(resource);
      }
      // Gmail may hold the update, so the retained forward body may no longer be the draft's;
      // reads fall back to Gmail's own.
      if (action.type === "draftUpdate" && uncertain) store.clearDraftForwardSnapshot(action.draftId);
    } else if (action.type === "labelCreate") {
      const resource = store.getLabel(action.label.logicalId);
      if (resource) {
        resource.status = "rejected";
        store.putLabel(resource);
      }
    }
    const hasDependents = store.listActions().some(item =>
      "dependsOn" in item.action && item.action.dependsOn?.includes(actionId));
    store.pruneDecisions();
    return hasDependents ? {restart: true} : undefined;
  }

  revertAction(_action: number): Promise<void> {
    throw new Error("Gmail actions are not revertible.");
  }

  /**
   * Refuses every observer of a mailbox, label or search binding: reads made before reads reported
   * their owner's account recorded nothing to check an observer against. A Google Group binding has
   * no such reads, every one of its having reported the group, so it leaves the check to
   * verifyObserverAccess.
   */
  async addObserver(_id: string, _user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    if (this.ctx.props.groupAddress !== undefined) return;
    throw new Error(
      "Gmail data is private to the connected account owner and cannot be shared with observers.");
  }

  async removeObserver(_id: string): Promise<void> {}

  /**
   * Checks the subresource every read reports, `gmail/group/<groupId>` on a Google Group binding
   * and `gmail/user/<sub>` on any other, failing the whole call for any other ID. An observer is
   * allowed only when their own account is a direct member of that group, or is that same Google
   * account, as their UserAccount answers (see UserAccount.checkSubresourceAccess).
   */
  async verifyObserverAccess(
      observers: {id: string; verifier: Fetcher<GatekeeperUserVerifier>}[],
      subresources: string[]): Promise<{allowedObserverIds: string[]}> {
    const reported = this.ctx.props.groupAddress !== undefined ? "gmailGroup" : "gmailUser";
    for (const id of subresources) {
      if (parseGmailSubresource(id).kind !== reported) throw new Error("Not a subresource this Gmail binding reports.");
    }
    return verifyGoogleSubresourceAccess(observers, subresources);
  }

  async describeAccess(subresources: string[]): Promise<AccessDescription> {
    if (!this.ctx.props.groupAddress) return {}; // Mailbox admission is ownerOnly, not a provider ACL.
    // Use the pinned group, not a new directory lookup or a list of its members.
    let state = new GmailGroupState(this.ctx.storage);
    let group = state.pinnedGroup;
    if (!group || state.gone) return {};
    let subresourceId = gmailGroupSubresourceId(group);
    if (!subresources.includes(subresourceId)) return {};
    return { subresources: [{
      subresourceId,
      access: { kind: "principals", principals: [{ kind: "group", email: group.address }] },
    }] };
  }
}
