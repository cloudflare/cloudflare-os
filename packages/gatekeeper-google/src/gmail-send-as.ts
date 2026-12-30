import {emailRecipientToAddress, formatEmailAddress} from "./google-api";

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
  /**
   * Whether the address belongs to someone else (Gmail's "Treat as an alias" is off), such as a
   * manager whose mail is delegated, so the approval says so.
   */
  delegated: boolean;
};

function senderFor(entry: GmailSendAs): GmailSender {
  return {
    from: formatEmailAddress({address: entry.address, name: entry.displayName}),
    replyTo: entry.replyToAddress ? [entry.replyToAddress] : [],
    delegated: !entry.treatAsAlias,
  };
}

/**
 * The sender of an outbound message: `requested`, which must be one of `sendAs`, else Gmail's
 * default Send mail as address, else the primary.
 */
export function chooseSender(sendAs: readonly GmailSendAs[], options: {requested?: string} = {}): GmailSender {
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
    const requested = address.toLowerCase();
    const entry = sendAs.find(candidate => candidate.address.toLowerCase() === requested);
    if (!entry) {
      throw new Error(
        `The requested from is not an address this Gmail mailbox can send mail as. ${USABLE_ADDRESSES} ` +
        "Gmail adds an address once it is verified under Settings > Accounts > Send mail as.");
    }
    return senderFor(entry);
  }
  const entry = sendAs.find(candidate => candidate.isDefault) ??
    sendAs.find(candidate => candidate.isPrimary);
  if (!entry) throw new Error("Gmail reported no address this mailbox can send mail as.");
  return senderFor(entry);
}

// The addresses themselves are disclosed only by listSendAsAddresses(), which records the read.
const USABLE_ADDRESSES = "Use one of the addresses listSendAsAddresses() returns.";
