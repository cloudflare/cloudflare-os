import type { ConfiguratorOption } from "./configurator-option";
export type { ConfiguratorOption };

export type { CalendarAvailabilityMode } from "../calendar-types";

export type CalendarConfiguratorValues = {
  calendarId?: string | null;
  availabilityMode?: CalendarAvailabilityMode | null;
  /**
   * A prefilled calendar the form could not keep. While set, the user must choose a calendar,
   * even for all-visible, rather than get the primary one in its place.
   */
  unavailableCalendarId?: string | null;
  /**
   * The calendar the user typed over without choosing another. Until they choose one or clear the
   * field, a blank does not mean the primary calendar.
   */
  abandonedCalendarId?: string | null;
}

export interface CalendarConfiguratorRpc {
  /** List writable calendars matching the search query. */
  listCalendars(query: string): Promise<ConfiguratorOption[]>;

  /** Return whether the connected account can write the exact calendar. */
  canWriteCalendar(calendarId: string): Promise<boolean>;

  /** Resolve the connected account's primary calendar to its stable calendar ID. */
  getPrimaryCalendarId(): Promise<string>;
}
