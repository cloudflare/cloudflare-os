import type {
  GmailAttachmentInfo, GmailCustomLabel, GmailDraftPatch, GmailMutableSystemLabel,
} from "./types";
import {
  ACTION_FILE_CHUNK_BYTES, ActionFileStore, type ActionFileReference,
} from "@gadgets/gatekeeper-kit/action-files";
import {emailRecipientToAddress, MAX_GMAIL_FORWARD_SOURCE_BYTES} from "./google-api";
import type {GmailLabelRaw, GmailNormalizedRecipients, GmailParsedDraft} from "./google-api";

/** Bytes per stored forward-source chunk, leaving ample headroom below the 2 MiB value limit. */
export const GMAIL_FORWARD_SNAPSHOT_CHUNK_BYTES = ACTION_FILE_CHUNK_BYTES;

/**
 * Maximum aggregate bytes (forward sources and uploaded attachments) retained by one Gmail binding.
 * A pending action holds its files until it is approved or rejected, so the limit bounds how much
 * mail can wait at once: ten sends at Gmail's 25 MiB message limit, or a mail merge of two hundred
 * drafts with a megabyte attached to each. It stays a small fraction of the 10 GB a Durable Object
 * can store.
 */
export const MAX_GMAIL_PENDING_FORWARD_SNAPSHOT_BYTES = 256 * 1024 * 1024;

/** Integrity metadata persisted in an action instead of the retained file bytes themselves. */
export type GmailForwardSnapshotReference = ActionFileReference;

type GmailSnapshotStorage = Pick<DurableObjectStorage, "kv" | "transactionSync">;

const FORWARD_SNAPSHOT_PREFIX = "gmail:forwardSnapshot:";
const FORWARD_SNAPSHOT_ALLOCATION_PREFIX = "gmail:forwardSnapshotAllocation:";

/** How long a file no pending action names is kept: longer than staging an action takes. */
const FORWARD_SNAPSHOT_ORPHAN_GRACE_MS = 60 * 60 * 1000;

/**
 * Stores and verifies exact retained bytes — forward sources and uploaded attachments — in
 * bounded private Durable Object chunks. Only a pending action may keep a file, so the store is
 * told which handles those name and lets go of the rest.
 */
export class GmailForwardSnapshotStore extends ActionFileStore {
  /**
   * @param storage The binding's storage.
   * @param liveHandles The handle of every file a pending action names.
   */
  constructor(storage: GmailSnapshotStorage, liveHandles: () => Iterable<string>) {
    super(storage, {
      filePrefix: FORWARD_SNAPSHOT_PREFIX,
      allocationPrefix: FORWARD_SNAPSHOT_ALLOCATION_PREFIX,
      maxFileBytes: MAX_GMAIL_FORWARD_SOURCE_BYTES,
      maxTotalBytes: MAX_GMAIL_PENDING_FORWARD_SNAPSHOT_BYTES,
      liveHandles,
      orphanGraceMs: FORWARD_SNAPSHOT_ORPHAN_GRACE_MS,
      vendorId: "google",
    });
  }
}

export type GmailDraftSource = {
  kind: "reply" | "forward";
  messageId: string;
  /** Present on forwards created with Gmail's inline web-style representation. */
  format?: "inline";
};

export type GmailDraftAttachmentState = {
  key: string;
  info: GmailAttachmentInfo;
  contentDigest?: string;
  /**
   * Exact uploaded bytes retained independently of the action payload. Present only in a pending
   * action's state: once its write applies, Gmail holds the bytes.
   */
  file?: GmailForwardSnapshotReference;
};

export type GmailDraftState = GmailNormalizedRecipients & {
  logicalId: string;
  from: string;
  replyTo: string[];
  date?: string;
  providerId?: string;
  messageId?: string;
  threadId?: string;
  subject: string;
  text: string;
  html?: string;
  rfcMessageId?: string;
  inReplyTo?: string;
  references?: string;
  timestamp: number;
  source?: GmailDraftSource;
  attachments: GmailDraftAttachmentState[];
  version: number;
};

export type GmailDraftResource = {
  logicalId: string;
  providerId?: string;
  /**
   * Identities of the parts in the last provider revision this gatekeeper wrote, in MIME order.
   * Uploaded parts keep their digest. Their bytes are Gmail's to give back: a draft holds no file.
   */
  appliedAttachments?: Pick<GmailDraftAttachmentState, "key" | "contentDigest">[];
  /** Provider message revision that owns appliedAttachments. */
  attachmentMessageId?: string;
  source?: GmailDraftSource;
  /**
   * An inline forward's user-authored preface, kept apart from the quoted source so an edit can
   * rebuild the forward around it. Absent once the draft can no longer be edited as a forward.
   */
  forwardBody?: string;
  forwardHtml?: string;
  /**
   * Size and SHA-256 of the source message an inline forward was built from. A diagnostic: an
   * edit fetches the source again and is admitted by the output it rebuilds, not by this digest.
   */
  forwardSource?: Pick<GmailForwardSnapshotReference, "digest" | "size">;
  createdAt: number;
  status: "active" | "rejected" | "deleted" | "sent";
  version: number;
};

export type GmailLabelResource = {
  logicalId: string;
  providerId?: string;
  name: string;
  status: "active" | "rejected" | "deleted";
};

export type GmailDecision = "applied" | "rejected";

type WithDependencies = {dependsOn?: number[]};

export type GmailDraftOverlayAction = WithDependencies & (
  | {type: "draftCreate"; draft: GmailDraftState}
  | {type: "draftUpdate"; draftId: string; after: GmailDraftState}
  | {type: "draftDelete" | "draftSend"; draftId: string}
);

export type GmailLabelOverlayAction = WithDependencies & (
  | {type: "labelCreate"; label: GmailLabelResource}
  | {type: "labelRename"; labelId: string; name: string}
  | {type: "labelDelete"; labelId: string}
);

export type PendingOverlayAction<Action> = {id: number; action: Action};

/** A dependency is usable only after application; rejection permanently invalidates the child. */
export function gmailDependencyError(
    action: WithDependencies, pendingIds: ReadonlySet<number>,
    decisions: ReadonlyMap<number, GmailDecision>): string | undefined {
  for (const dependency of action.dependsOn ?? []) {
    if (pendingIds.has(dependency)) return "Approve this action's pending prerequisite first.";
    const decision = decisions.get(dependency);
    if (decision === "rejected") {
      return "A prerequisite was rejected; this dependent action is invalid and should be rejected.";
    }
    if (decision !== "applied") {
      return "A prerequisite has no recorded successful outcome; reject this dependent action.";
    }
  }
  return undefined;
}

export function applyGmailDraftPatch(
    draft: GmailDraftState, patch: GmailDraftPatch & Partial<GmailNormalizedRecipients>): GmailDraftState {
  if (draft.source?.kind === "reply" && patch.subject !== undefined && patch.subject !== draft.subject) {
    throw new Error("A reply draft's subject is immutable.");
  }
  const html = patch.html === null ? undefined : patch.html ?? draft.html;
  return {
    ...draft,
    ...(patch.to !== undefined ? {to: patch.to} : {}),
    ...(patch.cc !== undefined ? {cc: patch.cc} : {}),
    ...(patch.bcc !== undefined ? {bcc: patch.bcc} : {}),
    ...(patch.subject !== undefined ? {subject: patch.subject} : {}),
    ...(patch.text !== undefined ? {text: patch.text} : {}),
    ...(html !== undefined ? {html} : {}),
    ...((patch.html === null || (patch.html !== undefined && html === undefined)) ? {html: undefined} : {}),
    timestamp: Date.now(),
    version: draft.version + 1,
  };
}

/** Overlay valid pending actions in submission order; null means deleted/sent/not yet creatable. */
export function overlayGmailDraft(
    logicalId: string, base: GmailDraftState | undefined,
    pending: readonly PendingOverlayAction<GmailDraftOverlayAction>[],
    decisions: ReadonlyMap<number, GmailDecision> = new Map()): GmailDraftState | null {
  let current = base;
  for (const {action} of pending) {
    if ((action.dependsOn ?? []).some(id => decisions.get(id) === "rejected")) continue;
    if (action.type === "draftCreate" && action.draft.logicalId === logicalId) {
      current = {
        ...action.draft,
        ...(current?.providerId !== undefined ? {providerId: current.providerId} : {}),
        ...(current?.messageId !== undefined ? {messageId: current.messageId} : {}),
        ...(current?.threadId !== undefined ? {threadId: current.threadId} : {}),
      };
    } else if (action.type === "draftUpdate" && action.draftId === logicalId && current) {
      current = {
        ...action.after,
        ...(current.providerId !== undefined ? {providerId: current.providerId} : {}),
        ...(current.messageId !== undefined ? {messageId: current.messageId} : {}),
        ...(current.threadId !== undefined ? {threadId: current.threadId} : {}),
      };
    } else if ((action.type === "draftDelete" || action.type === "draftSend") &&
        action.draftId === logicalId) {
      current = undefined;
    }
  }
  return current ?? null;
}

const MUTABLE_SYSTEM_LABELS = new Set<GmailMutableSystemLabel>([
  "INBOX", "TRASH", "SPAM", "UNREAD", "STARRED", "IMPORTANT",
  "CATEGORY_PERSONAL", "CATEGORY_SOCIAL", "CATEGORY_PROMOTIONS",
  "CATEGORY_UPDATES", "CATEGORY_FORUMS",
]);

export type CanonicalMutableLabel = GmailCustomLabel | {
  id: GmailMutableSystemLabel;
  name: GmailMutableSystemLabel;
  type: "system";
};

/** Resolve an untrusted RPC label object solely through account/binding-owned records. */
export function canonicalizeGmailMutableLabel(
    candidate: unknown, providerLabels: readonly GmailLabelRaw[],
    localLabels: readonly GmailLabelResource[]): CanonicalMutableLabel {
  if (!candidate || typeof candidate !== "object") throw new Error("Invalid Gmail label object.");
  const value = candidate as Record<string, unknown>;
  if (typeof value.id !== "string" || typeof value.name !== "string" ||
      (value.type !== "system" && value.type !== "custom")) {
    throw new Error("Invalid Gmail label object.");
  }

  if (value.type === "system") {
    if (value.id !== value.name || !MUTABLE_SYSTEM_LABELS.has(value.id as GmailMutableSystemLabel)) {
      throw new Error("This Gmail system label is not mutable or has inconsistent identity.");
    }
    const provider = providerLabels.find(label => label.id === value.id && label.type === "system");
    if (!provider || provider.name !== value.name) throw new Error("Gmail system label was not found.");
    return {id: value.id as GmailMutableSystemLabel, name: value.id as GmailMutableSystemLabel, type: "system"};
  }

  const local = localLabels.find(label => label.logicalId === value.id);
  if (local) {
    if (local.status !== "active") throw new Error("This provisional Gmail label is no longer valid.");
    if (local.providerId) {
      const provider = providerLabels.find(
        label => label.id === local.providerId && label.type === "user");
      if (!provider) throw new Error("Custom Gmail label was not found in this account.");
      return {id: local.logicalId, name: provider.name, type: "custom"};
    }
    return {id: local.logicalId, name: local.name, type: "custom"};
  }
  const provider = providerLabels.find(label => label.id === value.id && label.type === "user");
  if (!provider) throw new Error("Custom Gmail label was not found in this account.");
  return {id: provider.id, name: provider.name, type: "custom"};
}

/** Merge provider labels with pending creates/renames/deletes and stable logical IDs. */
export function overlayGmailLabels(
    providerLabels: readonly GmailLabelRaw[], resources: readonly GmailLabelResource[],
    pending: readonly PendingOverlayAction<GmailLabelOverlayAction>[],
    decisions: ReadonlyMap<number, GmailDecision> = new Map()): GmailLabelRaw[] {
  const byId = new Map<string, GmailLabelRaw>();
  const providerToResource = new Map(
    resources.filter(item => item.providerId).map(item => [item.providerId!, item]));
  for (const label of providerLabels) {
    const resource = providerToResource.get(label.id);
    if (resource?.status === "deleted" || resource?.status === "rejected") continue;
    byId.set(resource?.logicalId ?? label.id, {
      ...label,
      id: resource?.logicalId ?? label.id,
      name: label.name,
    });
  }
  // Keep a still-provisional logical label visible before Gmail has assigned its provider ID.
  for (const resource of resources) {
    if (resource.status === "active" && !resource.providerId && !byId.has(resource.logicalId)) {
      byId.set(resource.logicalId, {
        id: resource.logicalId,
        name: resource.name,
        type: "user",
      });
    }
  }
  for (const {action} of pending) {
    if ((action.dependsOn ?? []).some(id => decisions.get(id) === "rejected")) continue;
    if (action.type === "labelCreate") {
      byId.set(action.label.logicalId, {
        id: action.label.logicalId, name: action.label.name, type: "user",
      });
    } else if (action.type === "labelRename") {
      const label = byId.get(action.labelId);
      if (label) byId.set(action.labelId, {...label, name: action.name});
    } else if (action.type === "labelDelete") {
      byId.delete(action.labelId);
    }
  }
  return [...byId.values()];
}

async function sha256(value: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", value));
  return [...digest].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function decodeBase64(value: string): Uint8Array {
  const normalized = value.replace(/\s/g, "");
  const binary = atob(normalized);
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

function normalizeDraftBody(value: string): string {
  return value.replace(/\r\n|\r|\n/g, "\r\n");
}

function canonicalMailbox(value: string): {address: string; name: string | null} {
  const mailbox = emailRecipientToAddress(value);
  const name = mailbox.name?.normalize("NFC").replace(/\s+/g, " ").trim();
  return {
    address: mailbox.address.toLowerCase(),
    name: name || null,
  };
}

function canonicalMailboxes(values: readonly string[]): Array<ReturnType<typeof canonicalMailbox>> {
  return values.map(canonicalMailbox);
}

const GMAIL_FINGERPRINT_VERSION = "v2:";

/** Versioned, byte-exact fingerprint of send-relevant semantics for detecting unsafe drift. */
export async function gmailDraftFingerprint(
    draft: GmailParsedDraft, threadId?: string): Promise<string> {
  const attachmentDigests = await Promise.all(draft.attachments.map(async attachment => ({
    filename: attachment.filename || null,
    contentType: attachment.contentType,
    disposition: attachment.disposition ?? null,
    contentId: attachment.contentId ?? null,
    digest: await sha256(decodeBase64(attachment.data)),
  })));
  const stable = JSON.stringify({
    from: draft.from === undefined ? null : canonicalMailbox(draft.from),
    replyTo: canonicalMailboxes(draft.replyTo),
    to: canonicalMailboxes(draft.to),
    cc: canonicalMailboxes(draft.cc),
    bcc: canonicalMailboxes(draft.bcc),
    date: draft.date ?? null,
    subject: draft.subject,
    text: normalizeDraftBody(draft.text),
    html: draft.html === undefined ? null : normalizeDraftBody(draft.html),
    messageId: draft.messageId ?? null,
    inReplyTo: draft.inReplyTo ?? null,
    references: draft.references ?? null,
    threadId: draft.inReplyTo ? threadId ?? null : null,
    attachments: attachmentDigests,
  });
  return `${GMAIL_FINGERPRINT_VERSION}${await sha256(new TextEncoder().encode(stable))}`;
}

/** Versioned fingerprint using the attachment digests captured from a simulated base snapshot. */
export async function gmailDraftStateFingerprint(draft: GmailDraftState): Promise<string> {
  if (draft.attachments.some(attachment => !attachment.contentDigest)) {
    throw new Error("Draft attachment bytes must be captured before fingerprinting.");
  }
  const stable = JSON.stringify({
    from: canonicalMailbox(draft.from),
    replyTo: canonicalMailboxes(draft.replyTo),
    to: canonicalMailboxes(draft.to),
    cc: canonicalMailboxes(draft.cc),
    bcc: canonicalMailboxes(draft.bcc),
    date: draft.date ?? null,
    subject: draft.subject,
    text: normalizeDraftBody(draft.text),
    html: draft.html === undefined ? null : normalizeDraftBody(draft.html),
    messageId: draft.rfcMessageId ?? null,
    inReplyTo: draft.inReplyTo ?? null,
    references: draft.references ?? null,
    threadId: draft.inReplyTo ? draft.threadId ?? null : null,
    attachments: draft.attachments.map(attachment => ({
      filename: attachment.info.filename || null,
      contentType: attachment.info.mimeType,
      disposition: attachment.info.disposition,
      contentId: attachment.info.contentId ?? null,
      digest: attachment.contentDigest,
    })),
  });
  return `${GMAIL_FINGERPRINT_VERSION}${await sha256(new TextEncoder().encode(stable))}`;
}

/** Whether a persisted fingerprint is byte-exact, rather than one recorded before versioning. */
export function isVersionedGmailFingerprint(fingerprint: string): boolean {
  return fingerprint.startsWith(GMAIL_FINGERPRINT_VERSION);
}

/** The unversioned form a pre-upgrade worker persisted for a fingerprint of legacy-parsed content. */
export function unversionedGmailFingerprint(fingerprint: string): string {
  return fingerprint.slice(GMAIL_FINGERPRINT_VERSION.length);
}

export function newGmailLogicalId(kind: "draft" | "label"): string {
  return `provisional-${kind}-${crypto.randomUUID()}`;
}
