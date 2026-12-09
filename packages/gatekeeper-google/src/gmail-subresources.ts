// The subresource IDs Gmail and Google Group mail reads report, and their parser.

import {formatSubresourceId, parseSubresourceId} from "@gadgets/gatekeeper-kit/subresource-ids";
import {GROUP_NAME_PREFIX, validateGroupMemberAddress, validateGroupName} from "./cloud-identity-api";

/** The namespace of the subresource IDs Gmail reads report. */
export const GMAIL_SUBRESOURCE_NAMESPACE = "gmail";

/**
 * The subresource ID every read through a Gmail binding reports: `gmail/user/<sub>`, naming the
 * mailbox by its owner as Gmail's REST API does (`users/{userId}`), but by the Google account's
 * stable subject rather than an address, which can change. A mailbox is private to its owner, so
 * only an observer whose account is that same Google account can read it.
 */
export function gmailUserSubresourceId(subject: string): string {
  return formatSubresourceId({
    namespace: GMAIL_SUBRESOURCE_NAMESPACE, fragments: [{name: "user", id: subject}],
  });
}

/**
 * The subresource ID every mail read through a Google Group binding reports instead:
 * `gmail/group/<groupId>`, naming the group by its Cloud Identity resource name (`groups/<groupId>`),
 * which no other group ever takes. The group's mail is its members', so an observer whose own
 * account is a direct member can read it.
 */
export function gmailGroupSubresourceId(groupName: string): string {
  return formatSubresourceId({
    namespace: GMAIL_SUBRESOURCE_NAMESPACE,
    fragments: [{name: "group", id: validateGroupName(groupName).slice(GROUP_NAME_PREFIX.length)}],
  });
}

/**
 * What a Gmail read can depend on: the mailbox's owner (see gmailUserSubresourceId), on a Google
 * Group binding the group (see gmailGroupSubresourceId), or the person a message was sent to (see
 * gmailAddressSubresourceId).
 */
export type GmailSubresource =
  | {kind: "gmailUser"; subject: string}
  | {kind: "gmailGroup"; groupName: string}
  | {kind: "gmailAddress"; address: string};

/**
 * `gmail/address/<address>`: the person at one email address, whom an observer is when Google has
 * verified that address as their own account's. A message's recipients are checked by it.
 */
export function gmailAddressSubresourceId(address: string): string {
  validateGroupMemberAddress(address);
  return formatSubresourceId({
    namespace: GMAIL_SUBRESOURCE_NAMESPACE, fragments: [{name: "address", id: address}],
  });
}

/** What a Gmail subresource ID names; throws for any other ID. */
export function parseGmailSubresource(id: string): GmailSubresource {
  const {namespace, fragments} = parseSubresourceId(id);
  if (namespace === GMAIL_SUBRESOURCE_NAMESPACE && fragments.length === 1) {
    const [{name, id: value}] = fragments;
    if (name === "user") return {kind: "gmailUser", subject: value};
    if (name === "group") return {kind: "gmailGroup", groupName: validateGroupName(GROUP_NAME_PREFIX + value)};
    if (name === "address") {
      validateGroupMemberAddress(value);
      return {kind: "gmailAddress", address: value};
    }
  }
  throw new Error("Not a Gmail subresource ID.");
}
