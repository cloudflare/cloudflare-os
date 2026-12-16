import type { ConfiguratorOption } from "./configurator-option";
export type { ConfiguratorOption };

export type { CalendarAvailabilityMode } from "../calendar-types";

export type CalendarConfiguratorValues = {
  calendarId?: string | null;
  /**
   * Whether write access is withheld for the selected calendar: `"readOnly"` when confirmed
   * reader-only, `"unknown"` while writability is pending or unconfirmed, absent/null when writable.
   */
  writeRestriction?: "readOnly" | "unknown" | null;
  availabilityMode?: CalendarAvailabilityMode | null;
  /** `read` keeps the connection to reading; `write` lets it change events the account can edit. */
  access?: "read" | "write" | null;
}

export interface CalendarConfiguratorRpc {
  /** List readable calendars matching the search query. */
  listCalendars(query: string): Promise<ConfiguratorOption[]>;

  /** Return the connected account's access level on the exact calendar. */
  getCalendarAccess(calendarId: string): Promise<"none" | "read" | "write">;

  /** Resolve the connected account's primary calendar to its stable calendar ID. */
  getPrimaryCalendarId(): Promise<string>;
}
