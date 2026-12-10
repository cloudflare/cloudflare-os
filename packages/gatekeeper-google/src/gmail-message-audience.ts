// Who one email the owner shares was for: the Google Groups it is the group's mail for, and the
// people it was sent to, when who it names can be trusted. Worked out once, when the email is first
// opened, and kept (see shared-item.ts); the connect dialog works it out the same way to say so.

import {
  CloudIdentityApi, CloudIdentityApiError, isGroupMemberAddress, isGroupRefusal, type CloudIdentityGroup,
} from "./cloud-identity-api";
import type {GmailApi, GmailMessageFull} from "./google-api";
import {
  authenticatedRecipients, candidateGroupAddresses, deliveredByGroup, GMAIL_GROUP_ADMISSION_HEADERS,
  groupStanding, type GmailGroupIdentity,
} from "./gmail-group-admission";
import {DEFAULT_CONCURRENCY, mapWithConcurrency} from "./observers";

/** The most addresses a message is looked up by: each a Cloud Identity request, a few at a time. */
const MAX_CANDIDATES = 100;

/** Who an email was for. */
export type MessageAudience = {
  /** The Google Groups it is the group's mail for, by resource name (`groups/<id>`) and address. */
  groups: {name: string; address: string}[];
  /** The people it names as recipients, lowercase, when who it names can be trusted. */
  recipients: string[];
};

/** What Cloud Identity said of one address the message names. */
type Lookup = {address: string; group?: CloudIdentityGroup; mailless?: true};

/**
 * Who `message` was for, asked of Cloud Identity with the owner's account. A group counts when the
 * admission rule makes the message its own (`groupStanding` is `own`): delivered through it, sent
 * to it by the owner, or naming it and authenticated as from its own domain, never merely naming
 * it. Of groups the message was delivered through and groups it only names, it is the delivering
 * group's alone. Recipients count only when the owner sent the message or Google authenticated its
 * sender, and a group is never one.
 *
 * Only an address Cloud Identity was asked about counts, as a group or as a person: one it can't
 * take (such as `sales&ops@`, or a domain outside ASCII) is no one an observer can be checked as,
 * and one past the first {@link MAX_CANDIDATES} isn't asked about.
 */
export async function messageAudience(identity: CloudIdentityApi, message: GmailMessageFull): Promise<MessageAudience> {
  const candidates = candidateGroupAddresses(message).filter(isGroupMemberAddress).slice(0, MAX_CANDIDATES);
  const lookups = await mapWithConcurrency(candidates, DEFAULT_CONCURRENCY, async (address): Promise<Lookup> => {
    try {
      return {address, group: await identity.lookupGroup(address)};
    } catch (error) {
      // A person's address, or a group the owner can't see: not a group this message can be for.
      if (isGroupRefusal(error)) return {address};
      // A group that takes no mail, such as one synced from another directory.
      if (!(error instanceof CloudIdentityApiError) && error instanceof Error && /no mailbox/.test(error.message)) {
        return {address, mailless: true};
      }
      throw error;
    }
  });
  const groups: {name: string; address: string; delivered: boolean}[] = [];
  const groupAddresses = new Set<string>();
  for (const {address, group, mailless} of lookups) {
    if (mailless) groupAddresses.add(address);
    if (!group) continue;
    groupAddresses.add(address);
    for (const alias of [group.address, ...group.aliases]) groupAddresses.add(alias);
    const identityOf: GmailGroupIdentity = {address: group.address, aliases: group.aliases, createdAt: group.createdAt};
    if (groupStanding(identityOf, message) !== "own" || groups.some(known => known.name === group.name)) continue;
    groups.push({name: group.name, address: group.address, delivered: deliveredByGroup(identityOf, message)});
  }
  const delivering = groups.filter(group => group.delivered);
  const asked = new Set(candidates);
  return {
    groups: (delivering.length > 0 ? delivering : groups).map(({name, address}) => ({name, address})),
    recipients: authenticatedRecipients(message).filter(address => asked.has(address) && !groupAddresses.has(address)),
  };
}

/** The owner's message `messageId` as {@link messageAudience} reads it: its headers, labels and arrival. */
export async function audienceHeaders(api: GmailApi, messageId: string): Promise<GmailMessageFull> {
  const message = await api.getMessageHeaders(messageId, GMAIL_GROUP_ADMISSION_HEADERS);
  if (message.id !== messageId) throw new Error("Gmail message identity changed unexpectedly.");
  return message;
}
