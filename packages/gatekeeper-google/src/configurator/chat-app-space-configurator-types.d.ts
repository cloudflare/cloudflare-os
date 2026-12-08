import type { ConfiguratorOption } from "./configurator-option";

export type ChatAppSpaceConfiguratorValues = {
  /** The Chat space id, without its `spaces/` prefix. */
  spaceId?: string | null;
  /** The name the gadget's replies are signed with ("Show in Chat as"). */
  displayName?: string | null;
};

export interface ChatAppSpaceConfiguratorRpc {
  /** Conversations this account has joined, filtered by `query`. */
  listChatSpaces(query: string): Promise<ConfiguratorOption[]>;
  /** This account's direct message with the Cloudflare OS app, if it has one. */
  findAppDm(): Promise<ConfiguratorOption[]>;
}
