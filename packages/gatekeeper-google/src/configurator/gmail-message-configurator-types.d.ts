import type { ConfiguratorOption } from "./configurator-option";
export type { ConfiguratorOption };

export type GmailMessageConfiguratorValues = {
  /** The chosen email's Gmail message ID. */
  message?: string | null;
}

/**
 * Who a shared email would be readable by, besides the account itself: the Google Groups it is the
 * group's mail for, which connecting it approves. Or, for an email that can't be shared at all (a
 * draft, or one in spam or the bin), why, in words to show.
 */
export type GmailMessageConfiguratorAudience =
  | {
    /** Each group, by its Cloud Identity ID (`groups/<id>` without the prefix) and its address. */
    groups: { id: string; address: string }[];
  }
  | { refusal: string };

export interface GmailMessageConfiguratorRpc {
  /** Whether the account lets this app read its mail, which the email is read from. */
  canReadMail(): Promise<boolean>;
  /**
   * The account's mail matching a Gmail search, or its newest mail for an empty one, as one option
   * per message that can be shared: its subject, sender and date. Rejects, in words to show, when
   * Gmail won't search.
   */
  findMessages(query: string): Promise<ConfiguratorOption[]>;
  /** Who the email `messageId` would be readable by, worked out as the connection will. */
  checkMessage(messageId: string): Promise<GmailMessageConfiguratorAudience>;
}
