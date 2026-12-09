import type { ConfiguratorOption } from "./configurator-option";
export type { ConfiguratorOption };

export type GmailMessageConfiguratorValues = {
  /** The chosen email's Gmail message ID. */
  message?: string | null;
}

/** Who a shared email would be readable by, besides the account itself. */
export type GmailMessageConfiguratorAudience = {
  /** The addresses of the Google Groups whose members could read it. */
  groups: string[];
  /** How many people it was sent to could read it. */
  recipients: number;
};

export interface GmailMessageConfiguratorRpc {
  /** Whether the account lets this app read its mail, which the email is read from. */
  canReadMail(): Promise<boolean>;
  /**
   * The account's mail matching a Gmail search, or its newest mail for an empty one, as one option
   * per message: its subject, sender and date. Rejects, in words to show, when Gmail won't search.
   */
  findMessages(query: string): Promise<ConfiguratorOption[]>;
  /** Who the email `messageId` would be readable by, worked out as the connection will. */
  checkMessage(messageId: string): Promise<GmailMessageConfiguratorAudience>;
}
