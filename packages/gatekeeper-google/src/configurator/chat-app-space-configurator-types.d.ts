import type { ConfiguratorOption } from "./configurator-option";

export type ChatAppSpaceConfiguratorValues = {
  /**
   * The conversation picked: `room:{id}` for a space or group chat, `dm:{id}` for the person's
   * direct message with the app (a bare id, as older values hold, is a room). The id has no
   * `spaces/` prefix.
   */
  spaceId?: string | null;
  /** The name the gadget's replies are signed with ("Show in Chat as"). */
  displayName?: string | null;
  /**
   * Who may prompt the gadget: `everyone` in the conversation, only the person (`owner`), or only
   * the person and `selected` people.
   */
  askerMode?: string | null;
  /** The people chosen besides the person, as comma-separated bare Chat user IDs. */
  askers?: string | null;
  /** The room `askers` were chosen in (no `spaces/`), kept while a search re-picks it. */
  askersSpaceId?: string | null;
  /** The rooms whose member lists Google Chat refused to show, comma-separated, where `askers` are kept as they are. */
  rosterUnavailableSpaces?: string | null;
  /** The rooms whose member lists were too long to read whole, comma-separated, where search covers only the first part. */
  rosterTruncatedSpaces?: string | null;
  /** The resource URL being edited, as it was, which saving returns while it means the same. */
  originalUrl?: string | null;
  /** What the values read from `originalUrl` mint, to tell when they still mean the same. */
  originalCanonicalUrl?: string | null;
};

/**
 * The people to choose from, or none with `rosterUnavailable` where Google Chat refuses to list them;
 * `rosterTruncated` where the conversation has more people than were read.
 */
export type ChatSpaceMembersResult = { members: ConfiguratorOption[]; rosterUnavailable?: boolean; rosterTruncated?: boolean };

export interface ChatAppSpaceConfiguratorRpc {
  /** Conversations this account has joined, filtered by `query`, each as `room:{id}`. */
  listChatSpaces(query: string): Promise<ConfiguratorOption[]>;
  /** This account's direct message with the Cloudflare OS app, as `dm:{id}`, if it has one. */
  findAppDm(): Promise<ConfiguratorOption[]>;
  /**
   * Up to 50 people besides this account who have joined the conversation `spaceId` (no `spaces/`)
   * and match `query`, valued by bare Chat user ID.
   */
  searchChatSpaceMembers(spaceId: string, query: string): Promise<ChatSpaceMembersResult>;
  /** The people `userIds` (bare Chat user IDs) name, as options, leaving out any that can't be found. */
  resolveChatSpaceMembers(spaceId: string, userIds: string[]): Promise<ConfiguratorOption[]>;
  /** This account's bare Chat user ID, always allowed to prompt, so never counted among those chosen. */
  connectedUserId(): Promise<string>;
}
