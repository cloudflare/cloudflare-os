export type ChatAccountConfiguratorValues = {
  scope?: string | null;
};

/** The whole-account Chat resource needs nothing chosen; the iframe only checks the account's grant. */
export interface ChatAccountConfiguratorRpc {
  /**
   * Whether the account's Google consent covers starting a conversation by email address:
   * `chat.spaces.create` and `directory.readonly`. An account granted before the resource gained
   * them, or that declined one, doesn't, though the Workshop may still list the resource as
   * granted. The unread search's scope doesn't count.
   */
  canStartConversations(): Promise<boolean>;
}
