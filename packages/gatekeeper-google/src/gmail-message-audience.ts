// Which Google Groups one email the owner shares was for: those it is the group's mail for. Worked
// out in the connect dialog, which shows the owner the groups before they connect it, and again
// the first time the email is opened, which keeps only groups the owner approved (see
// shared-item.ts). Nobody else counts: a message's `To` and `Cc` say whom its sender addressed,
// not who received this copy, and an address can pass to someone else after the mail was sent.

import {
  CloudIdentityApi, CloudIdentityApiError, isGroupMemberAddress, isGroupRefusal, type CloudIdentityGroup,
} from "./cloud-identity-api";
import type {GmailApi, GmailMessageFull} from "./google-api";
import {
  candidateGroupAddresses, deliveredByGroup, GMAIL_GROUP_ADMISSION_HEADERS, groupStanding, type GmailGroupIdentity,
} from "./gmail-group-admission";
import {DEFAULT_CONCURRENCY, mapWithConcurrency} from "./observers";

/** The most addresses a message is looked up by: each a Cloud Identity request, a few at a time. */
const MAX_CANDIDATES = 100;

/** The Google Groups an email was for, by resource name (`groups/<id>`) and address. */
export type MessageGroups = {name: string; address: string}[];

/** What Cloud Identity said of one address the message names. */
type Lookup = {address: string; group?: CloudIdentityGroup};

/**
 * Why `message` can't be shared, or undefined when it can: a draft gets a new ID whenever it
 * changes or is sent, and mail in spam or the bin is no longer the owner's to hand on.
 */
export function unshareableReason(message: Pick<GmailMessageFull, "labelIds">): string | undefined {
  const labels = message.labelIds ?? [];
  if (labels.includes("DRAFT")) return "A draft can't be shared: Gmail gives it a new ID whenever it changes.";
  if (labels.includes("SPAM")) return "An email in spam can't be shared.";
  if (labels.includes("TRASH")) return "An email in the bin can't be shared.";
  return undefined;
}

/**
 * The groups `message` was for, asked of Cloud Identity with the owner's account. A group counts
 * when the admission rule makes the message its own (`groupStanding` is `own`): delivered through
 * it, sent to it by the owner, or naming it and authenticated as from its own domain, never merely
 * naming it. Of groups the message was delivered through and groups it only names, it is the
 * delivering group's alone. Only an address Cloud Identity can take (not `sales&ops@`, nor a domain
 * outside ASCII) is asked about, and only the first {@link MAX_CANDIDATES} of those.
 */
export async function messageGroups(identity: CloudIdentityApi, message: GmailMessageFull): Promise<MessageGroups> {
  const candidates = candidateGroupAddresses(message).filter(isGroupMemberAddress).slice(0, MAX_CANDIDATES);
  const lookups = await mapWithConcurrency(candidates, DEFAULT_CONCURRENCY, async (address): Promise<Lookup> => {
    try {
      return {address, group: await identity.lookupGroup(address)};
    } catch (error) {
      // A person's address, or a group the owner can't see: not a group this message can be for.
      if (isGroupRefusal(error)) return {address};
      // A group that takes no mail, such as one synced from another directory.
      if (!(error instanceof CloudIdentityApiError) && error instanceof Error && /no mailbox/.test(error.message)) {
        return {address};
      }
      throw error;
    }
  });
  const groups: {name: string; address: string; delivered: boolean}[] = [];
  for (const {group} of lookups) {
    if (!group) continue;
    const identityOf: GmailGroupIdentity = {address: group.address, aliases: group.aliases, createdAt: group.createdAt};
    if (groupStanding(identityOf, message) !== "own" || groups.some(known => known.name === group.name)) continue;
    groups.push({name: group.name, address: group.address, delivered: deliveredByGroup(identityOf, message)});
  }
  const delivering = groups.filter(group => group.delivered);
  return (delivering.length > 0 ? delivering : groups).map(({name, address}) => ({name, address}));
}

/** The owner's message `messageId` as {@link messageGroups} reads it: its headers, labels and arrival. */
export async function audienceHeaders(api: GmailApi, messageId: string): Promise<GmailMessageFull> {
  const message = await api.getMessageHeaders(messageId, GMAIL_GROUP_ADMISSION_HEADERS);
  if (message.id !== messageId) throw new Error("Gmail message identity changed unexpectedly.");
  return message;
}
