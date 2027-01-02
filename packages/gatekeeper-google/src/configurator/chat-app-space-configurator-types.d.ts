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
  /** `all` for a gadget prompted by every message in a room, rather than by @mentions alone. */
  mode?: string | null;
  /** Set where the deployment can't offer `all`. */
  listenUnavailable?: string | null;
  /** The room `askers` were chosen in (no `spaces/`), kept while a search re-picks it. */
  askersSpaceId?: string | null;
  /** The rooms whose member lists Google Chat refused to show, comma-separated, where `askers` are kept as they are. */
  rosterUnavailableSpaces?: string | null;
  /** The rooms whose member lists were too long to read whole, comma-separated, where search covers only the first part. */
  rosterTruncatedSpaces?: string | null;
  /** The rooms that allow people outside the organization, comma-separated, where no gadget can be connected. */
  externalSpaces?: string | null;
  /** The resource URL being edited, as it was, which saving returns while it means the same. */
  originalUrl?: string | null;
  /** What the values read from `originalUrl` mint, to tell when they still mean the same. */
  originalCanonicalUrl?: string | null;
};

/**
 * The people to choose from, or none with `rosterUnavailable` where Google Chat refuses to list them;
 * `rosterTruncated` where the conversation may have people not among them. None either with
 * `externalUsersAllowed`, where it allows people outside the organization, so can't be connected.
 */
export type ChatSpaceMembersResult = {
  members: ConfiguratorOption[]; rosterUnavailable?: boolean; rosterTruncated?: boolean; externalUsersAllowed?: boolean;
};

export interface ChatAppSpaceConfiguratorRpc {
  /**
   * Conversations this account has joined, filtered by `query`, each as `room:{id}`; or, for a
   * reference (`spaces/{id}`) to one that is no room, this account's direct message with the app, as
   * findAppDm() finds it, if that is what it names.
   */
  listChatSpaces(query: string): Promise<ConfiguratorOption[]>;
  /** This account's direct message with the Cloudflare OS app, as `dm:{id}`, if it has one. */
  findAppDm(): Promise<ConfiguratorOption[]>;
  /**
   * Up to 50 people besides this account who have joined the conversation `spaceId` (no `spaces/`)
   * and match `query`, valued by bare Chat user ID.
   */
  searchChatSpaceMembers(spaceId: string, query: string): Promise<ChatSpaceMembersResult>;
  /**
   * The people `userIds` (bare Chat user IDs) name, leaving out any not found among those who have
   * joined the conversation `spaceId`, then anyone there with the same name as one of them, to tell
   * them apart from.
   */
  resolveChatSpaceMembers(spaceId: string, userIds: string[]): Promise<ChatSpaceMembersResult>;
  /** Whether this deployment can offer a gadget every message in a room (Always listening). */
  listenAvailable(): Promise<boolean>;
  /** This account's bare Chat user ID, always allowed to prompt, so never counted among those chosen. */
  connectedUserId(): Promise<string>;
}
