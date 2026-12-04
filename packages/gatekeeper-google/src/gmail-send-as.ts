import {emailRecipientToAddress, formatEmailAddress, parseAddressHeader} from "./google-api";

/** An address Gmail's compose menu offers to send from: the primary address or a verified alias. */
export type GmailSendAs = {
  address: string;
  /** The From display name Gmail's settings give the address, when they give one. */
  displayName?: string;
  /** The Reply-To Gmail adds to mail sent from the address, when its settings name one. */
  replyToAddress?: string;
  isPrimary: boolean;
  isDefault: boolean;
};

/** Who an outbound message is from, resolved against Gmail's Send mail as settings. */
export type GmailSender = {
  /** The From header, with the address's display name when it has one. */
  from: string;
  /** The Reply-To header Gmail's settings give the sending address, or empty. */
  replyTo: string[];
  /** Every Send mail as address, which a calculated reply leaves out of its recipients. */
  mailboxAddresses?: readonly string[];
};

function senderFor(entry: GmailSendAs, sendAs: readonly GmailSendAs[]): GmailSender {
  return {
    from: formatEmailAddress({address: entry.address, name: entry.displayName}),
    replyTo: entry.replyToAddress ? [entry.replyToAddress] : [],
    mailboxAddresses: sendAs.map(candidate => candidate.address),
  };
}

/**
 * The sender of an outbound message. `requested` is the address the caller asked for, which must be
 * one of `sendAs`. Without one, the first of `addressedTo` that is a Send mail as address answers
 * (Gmail's "Reply from the same address the message was sent to"), then Gmail's default address,
 * then the primary.
 */
export function chooseSender(
    sendAs: readonly GmailSendAs[],
    options: {requested?: string; addressedTo?: readonly string[]} = {}): GmailSender {
  const byAddress = new Map(sendAs.map(entry => [entry.address.toLowerCase(), entry]));
  if (options.requested !== undefined) {
    let address: string;
    try {
      address = emailRecipientToAddress(options.requested).address;
    } catch {
      throw new Error(`"from" must be an email address. ${usableAddresses(sendAs)}`);
    }
    const entry = byAddress.get(address.toLowerCase());
    if (!entry) {
      throw new Error(
        `${address} is not an address this Gmail mailbox can send mail as. ${usableAddresses(sendAs)} ` +
        "Gmail adds an address once it is verified under Settings > Accounts > Send mail as.");
    }
    return senderFor(entry, sendAs);
  }
  for (const address of options.addressedTo ?? []) {
    const entry = byAddress.get(address.toLowerCase());
    if (entry) return senderFor(entry, sendAs);
  }
  const entry = sendAs.find(candidate => candidate.isDefault) ??
    sendAs.find(candidate => candidate.isPrimary);
  if (!entry) throw new Error("Gmail reported no address this mailbox can send mail as.");
  return senderFor(entry, sendAs);
}

function usableAddresses(sendAs: readonly GmailSendAs[]): string {
  return `Use one of the addresses listSendAsAddresses() returns: ${
    sendAs.map(entry => entry.address).join(", ")}.`;
}

/**
 * The addresses a message reached this mailbox at, in the order Gmail picks a reply's sender by:
 * To, then Cc, then each Delivered-To. For mail this mailbox sent, its From comes first, since
 * Gmail answers that from the address it went out from. A header that does not parse is skipped.
 */
export function addressedTo(
    headers: readonly {name: string; value: string}[] | undefined, sentBySelf = false): string[] {
  const names = [...(sentBySelf ? ["from"] : []), "to", "cc", "delivered-to"];
  return names.flatMap(name => (headers ?? [])
    .filter(header => header.name.toLowerCase() === name)
    .flatMap(header => {
      try {
        return parseAddressHeader(header.value).map(address => address.address);
      } catch {
        return [];
      }
    }));
}
