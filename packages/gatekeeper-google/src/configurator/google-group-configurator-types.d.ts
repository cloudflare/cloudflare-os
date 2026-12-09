import type { ConfiguratorOption } from "./configurator-option";
export type { ConfiguratorOption };

export type GoogleGroupConfiguratorValues = {
  /** The chosen group's address, lowercase. */
  group?: string | null;
  /**
   * What the connection includes beyond the group's details and members, comma-separated: `mail`
   * for the mail sent to it. Absent, as on a new connection, means mail.
   */
  include?: string | null;
  /** `anyone` when the group takes mail from outside the organization; otherwise it doesn't. */
  senders?: string | null;
}

/** What the connection checks of a group before it is connected. */
export type GoogleGroupConfiguratorCheckOptions = {
  /** Whether the connection includes the group's mail, which is checked only then. */
  mail: boolean;
  /** With `mail`: whether the connection takes the group to receive mail from outside the organization. */
  outsideSenders: boolean;
};

/** What a group's newest mail and its settings say about connecting it. */
export type GoogleGroupConfiguratorGroupCheck = {
  /**
   * `ready` when some of the newest mail can be shown, `empty` when none has reached the mailbox,
   * and `unverified` when it has but none can be shown, since none arrived in a way Google vouches
   * for. Absent when the connection leaves mail out.
   */
  mail?: "ready" | "empty" | "unverified";
  /**
   * Whether the account is in the group directly, as its own lookup answers: `hidden` when the
   * group won't show it its members. A member's own account makes the same lookup once the gadget
   * is shared, so a group that hides its members from them admits none of them. `manager` when
   * the account manages or owns the group: its lookup succeeds whatever the group shows ordinary
   * members, so it says nothing of theirs.
   */
  membership: "member" | "manager" | "none" | "hidden";
};

/** The address checked is another address of the group at `aliasOf`, which is the one to connect it by. */
export type GoogleGroupConfiguratorAlias = { aliasOf: string };

export interface GoogleGroupConfiguratorRpc {
  /** Whether the account lets this app read its mail, which the group's mail is read from. */
  canReadMail(): Promise<boolean>;
  /**
   * The groups with a mailbox that the account belongs to directly, matching the search query, by
   * address. Rejects, in words to show, when Google won't list them.
   */
  listGroups(query: string): Promise<ConfiguratorOption[]>;
  /**
   * Whether the group at `address` can be connected and shared with its members, and with mail,
   * whether mail sent to it can be shown on a connection that takes the group to receive mail from
   * outside the organization or not. An address that is only an alias of a group isn't checked:
   * the answer names the group's main address instead.
   */
  checkGroup(address: string, options: GoogleGroupConfiguratorCheckOptions):
    Promise<GoogleGroupConfiguratorGroupCheck | GoogleGroupConfiguratorAlias>;
}
