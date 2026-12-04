import {emailRecipientToAddress, formatEmailAddress, parseAddressHeader, reachesMailbox} from "./google-api";

/** An address Gmail's compose menu offers to send from: the primary address or a verified alias. */
export type GmailSendAs = {
  address: string;
  /** The From display name Gmail's settings give the address, when they give one. */
  displayName?: string;
  /** The Reply-To Gmail adds to mail sent from the address, when its settings name one. */
  replyToAddress?: string;
  isPrimary: boolean;
  isDefault: boolean;
  /**
   * Whether the address is this mailbox's own (always, for the primary). Gmail's "Treat as an
   * alias" unchecked means it belongs to someone else, such as a manager whose mail is delegated.
   */
  treatAsAlias: boolean;
};

/** Who an outbound message is from, resolved against Gmail's Send mail as settings. */
export type GmailSender = {
  /** The From header, with the address's display name when it has one. */
  from: string;
  /** The Reply-To header Gmail's settings give the sending address, or empty. */
  replyTo: string[];
  /** This mailbox's own addresses, which a calculated reply leaves out of its recipients. */
  mailboxAddresses?: readonly string[];
};

function senderFor(entry: GmailSendAs, sendAs: readonly GmailSendAs[]): GmailSender {
  return {
    from: formatEmailAddress({address: entry.address, name: entry.displayName}),
    replyTo: entry.replyToAddress ? [entry.replyToAddress] : [],
    mailboxAddresses: sendAs.filter(candidate => candidate.treatAsAlias).map(candidate => candidate.address),
  };
}

/**
 * The sender of an outbound message. `requested` is the address the caller asked for, which must be
 * one of `sendAs`. Without one, `sentFrom` (the From of mail this mailbox sent) answers when it is a
 * Send mail as address; for received mail (no `sentFrom`), the first of `addressedTo` that is one of
 * the mailbox's own addresses
 * (Gmail's "Reply from the same address the message was sent to"; a delegated identity is never
 * inferred from where mail went), then Gmail's default address, then the primary.
 */
export function chooseSender(
    sendAs: readonly GmailSendAs[],
    options: {requested?: string; sentFrom?: string; addressedTo?: readonly string[]} = {}): GmailSender {
  const byAddress = new Map(sendAs.map(entry => [entry.address.toLowerCase(), entry]));
  if (options.requested !== undefined) {
    let address: string | undefined;
    try {
      const parsed = emailRecipientToAddress(options.requested);
      // A bare address only: the display name comes from Gmail's settings.
      if (!parsed.name && parsed.address.toLowerCase() === options.requested.trim().toLowerCase()) {
        address = parsed.address;
      }
    } catch {
      // Refused below.
    }
    if (address === undefined) {
      throw new Error(`"from" must be a bare email address. ${USABLE_ADDRESSES}`);
    }
    const entry = byAddress.get(address.toLowerCase());
    if (!entry) {
      throw new Error(
        `The requested from is not an address this Gmail mailbox can send mail as. ${USABLE_ADDRESSES} ` +
        "Gmail adds an address once it is verified under Settings > Accounts > Send mail as.");
    }
    return senderFor(entry, sendAs);
  }
  const sent = options.sentFrom !== undefined ? byAddress.get(options.sentFrom.toLowerCase()) : undefined;
  if (sent) return senderFor(sent, sendAs);
  const primary = sendAs.find(candidate => candidate.isPrimary);
  // Mail this mailbox sent went to its recipients: none of them is where it was received.
  for (const address of options.sentFrom !== undefined ? [] : options.addressedTo ?? []) {
    // The primary is also reached by its Gmail variants; any other alias only exactly.
    const entry = byAddress.get(address.toLowerCase()) ??
      (primary && reachesMailbox(address, primary.address) ? primary : undefined);
    if (entry?.treatAsAlias) return senderFor(entry, sendAs);
  }
  const entry = sendAs.find(candidate => candidate.isDefault) ??
    sendAs.find(candidate => candidate.isPrimary);
  if (!entry) throw new Error("Gmail reported no address this mailbox can send mail as.");
  return senderFor(entry, sendAs);
}

// The addresses themselves are disclosed only by listSendAsAddresses(), which records the read.
const USABLE_ADDRESSES = "Use one of the addresses listSendAsAddresses() returns.";

/**
 * The addresses in a message's `names` headers, in that order, every instance of each. A header that
 * does not parse is skipped. To, Cc, Delivered-To is the order Gmail picks a reply's sender by.
 */
export function headerAddresses(
    headers: readonly {name: string; value: string}[] | undefined,
    names: readonly string[] = ["to", "cc", "delivered-to"]): string[] {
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
