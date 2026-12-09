import type {
  CalendarAttendee,
  CalendarEvent,
  CalendarEventDraft,
  CalendarEventPatch,
  CalendarListEventsOptions,
  CalendarReminder,
  CalendarSendUpdates,
  CalendarTime,
  GoogleCalendarInfo,
  PersonAvailability,
} from "./calendar-types";
import { AccessTokenProvider, fetchWithAuthRetry } from "./auth-retry";
import { googleErrorReasonFromText } from "./drive-api";

const CALENDAR_API_BASE = "https://www.googleapis.com/calendar/v3";

const MAX_LIST_EVENTS = 2500;

/** Most calendars Google answers in one free/busy query. */
export const MAX_FREE_BUSY_CALENDARS = 50;

/**
 * How the ID of Google's Birthdays calendar ends. Every account has it under the same ID but fills it
 * with its own contacts, so nobody else's access to it says anything about this account's.
 */
export const CONTACTS_CALENDAR_SUFFIX = "#contacts@group.v.calendar.google.com";

export type GoogleCalendarListOptions = {
  maxResults?: number;
};

// Google's calendar roles split "can read the calendar", "can edit it" and "can see private event
// details": `reader` and `writerWithoutPrivateAccess` see private events only as busy blocks, and
// only the latter edits. The predicates below are the only places those distinctions are encoded,
// so keep them together.

type CalendarRole = Pick<GoogleCalendarInfo, "accessRole">;

/**
 * Whether the connected account can read the calendar's events. This is the bar for choosing a
 * calendar to connect, in the picker and when checking a suggested calendar, and for observing
 * what every reader sees: the calendar's metadata, events' times, and the details of events
 * Google shows every reader (see EventSharing).
 */
export function hasCalendarReadRole(calendar: CalendarRole): boolean {
  return calendar.accessRole === "reader" || hasCalendarWriteRole(calendar);
}

/** Whether the connected account can create and edit events on the calendar. */
export function hasCalendarWriteRole(calendar: CalendarRole): boolean {
  return calendar.accessRole === "writerWithoutPrivateAccess" || hasCalendarPrivateAccessRole(calendar);
}

/**
 * Whether the account also sees private event details. A collaborator observing any other detail
 * a read showed must hold one too.
 */
export function hasCalendarPrivateAccessRole(calendar: CalendarRole): boolean {
  return calendar.accessRole === "owner" || calendar.accessRole === "writer";
}

// The weakest role the picker offers. Must agree with `hasCalendarReadRole`.
const CALENDAR_PICKER_MIN_ACCESS_ROLE = "reader";

// Rank calendars so the ones the user is most likely to pick appear first
const CALENDAR_ACCESS_ROLE_RANK: Record<string, number> = {
  owner: 0,
  writer: 1,
  writerWithoutPrivateAccess: 2,
  reader: 3,
  freeBusyReader: 4,
  none: 5,
};

export function calendarPickerRank(calendar: GoogleCalendarInfo): number {
  if (calendar.primary) return -1;
  return CALENDAR_ACCESS_ROLE_RANK[calendar.accessRole ?? ""] ?? 6;
}

type GoogleCalendarTime = {
  date?: string;
  dateTime?: string;
  timeZone?: string;
};

type GoogleCalendarEvent = {
  id: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: GoogleCalendarTime;
  end?: GoogleCalendarTime;
  status?: "confirmed" | "tentative" | "cancelled";
  attendees?: CalendarAttendee[];
  reminders?: { useDefault: boolean; overrides?: CalendarReminder[] };
  htmlLink?: string;
  transparency?: "opaque" | "transparent";
  visibility?: "default" | "public" | "private" | "confidential";
  colorId?: string | null;
  eventLabelId?: string;
  recurringEventId?: string;
  eventType?: string;
  attendeesOmitted?: boolean;
  organizer?: { self?: boolean };
  guestsCanSeeOtherGuests?: boolean;
  etag?: string;
};

/**
 * What every reader of a calendar is sure to see of an event as the connected account was shown it:
 * `busy` for a private event's time, as Google showed it to a role without private access;
 * `readers` for an event Google shows every reader for as long as it stays shared with them (see
 * sharedWithReaders), even an untitled one, which Google hides from readers once it is private
 * and marked free; `owner` for the details of an event Gmail added, which Google by default ("Only
 * me") shows only the calendar's owner, and the API doesn't say when; `private` for anything else,
 * a private event's details or a guest list its organizer hid.
 */
export type EventSharing = "busy" | "readers" | "owner" | "private";

/**
 * Whether Google shows every reader of the calendar the event's details, its guests included:
 * those of a private event (or, in Google's older word, a confidential one) only to roles with
 * private access and its guests, a guest list its organizer hid only to them, and an event Gmail
 * added (a reservation, say) to no reader beyond its name and time, and often to nobody but the
 * calendar's owner.
 */
function sharedWithReaders(
    event: Pick<GoogleCalendarEvent, "visibility" | "guestsCanSeeOtherGuests" | "eventType">): boolean {
  return event.visibility !== "private" && event.visibility !== "confidential" &&
    event.guestsCanSeeOtherGuests !== false && event.eventType !== "fromGmail";
}

/** What the event shows every reader, as `role` was shown it. */
function eventSharing(event: GoogleCalendarEvent, role: CalendarRole, includeDescriptions?: boolean): EventSharing {
  if (sharedWithReaders(event)) return "readers";
  let details = event.summary || event.location || event.attendees?.length ||
    (includeDescriptions && event.description);
  if (details && event.eventType === "fromGmail") return "owner";
  return !details && hasCalendarReadRole(role) && !hasCalendarPrivateAccessRole(role) ? "busy" : "private";
}

/**
 * An event as one read reports it, with the fields that decide whether changing it reaches anyone
 * but the bound calendar: who organizes it, whether Google left attendees out of the list, and its
 * type (an out-of-office event can decline invitations on the user's behalf). The agent-facing
 * `CalendarEvent` omits them. `etag` identifies this version of the event, so a write can be made
 * conditional on nothing having changed since.
 */
export type LiveCalendarEvent = CalendarEvent & {
  eventType?: string;
  eventLabelId?: string;
  attendeesOmitted?: boolean;
  organizer?: { self?: boolean };
  etag?: string;
};

export function encodeCalendarId(calendarId: string): string {
  return encodeURIComponent(calendarId);
}

function calendarTimeFromGoogle(value: GoogleCalendarTime | undefined): CalendarTime {
  if (!value) return { kind: "dateTime", dateTime: new Date(0) };
  if (value.date) return { kind: "date", date: value.date };
  if (value.dateTime) {
    return {
      kind: "dateTime",
      dateTime: new Date(value.dateTime),
      timeZone: value.timeZone,
    };
  }
  return { kind: "dateTime", dateTime: new Date(0) };
}

function calendarTimeToGoogle(value: CalendarTime): GoogleCalendarTime {
  if (value.kind === "date") return { date: value.date };
  return {
    dateTime: value.dateTime.toISOString(),
    ...(value.timeZone ? { timeZone: value.timeZone } : {}),
  };
}

export function calendarEventFromGoogle(
  event: GoogleCalendarEvent,
  opts?: { includeDescriptions?: boolean; pending?: boolean },
): CalendarEvent {
  return {
    id: event.id,
    title: event.summary ?? "(no title)",
    start: calendarTimeFromGoogle(event.start),
    end: calendarTimeFromGoogle(event.end),
    status: event.status ?? "confirmed",
    ...(event.location ? { location: event.location } : {}),
    ...(opts?.includeDescriptions && event.description ? { description: event.description } : {}),
    ...(event.attendees ? { attendees: event.attendees } : {}),
    ...(event.htmlLink ? { htmlLink: event.htmlLink } : {}),
    ...(event.transparency ? { transparency: event.transparency } : {}),
    ...(event.visibility ? { visibility: event.visibility } : {}),
    ...(event.colorId ? { colorId: event.colorId } : {}),
    ...(event.recurringEventId ? { recurringEventId: event.recurringEventId } : {}),
    ...(opts?.pending ? { pending: true } : {}),
  };
}

export function googleEventFromDraft(event: CalendarEventDraft): Partial<GoogleCalendarEvent> & {
  start: GoogleCalendarTime;
  end: GoogleCalendarTime;
} {
  return {
    summary: event.title,
    start: calendarTimeToGoogle(event.start),
    end: calendarTimeToGoogle(event.end),
    ...(event.description ? { description: event.description } : {}),
    ...(event.location ? { location: event.location } : {}),
    ...(event.attendees ? { attendees: event.attendees } : {}),
    ...(event.transparency ? { transparency: event.transparency } : {}),
    ...(event.visibility ? { visibility: event.visibility } : {}),
    ...(event.colorId ? { colorId: event.colorId } : {}),
    ...(event.reminders ? {
      reminders: { useDefault: false, overrides: event.reminders },
    } : {}),
  };
}

/**
 * Build a Google Calendar PATCH body from a partial patch. Only fields present in the patch are
 * included, so omitted fields are left unchanged by the API.
 */
export function eventPatchToGoogle(patch: CalendarEventPatch): Partial<GoogleCalendarEvent> {
  let body: Partial<GoogleCalendarEvent> = {};
  if (patch.title !== undefined) body.summary = patch.title;
  if (patch.start !== undefined) body.start = calendarTimeToGoogle(patch.start);
  if (patch.end !== undefined) body.end = calendarTimeToGoogle(patch.end);
  if (patch.description !== undefined) body.description = patch.description;
  if (patch.location !== undefined) body.location = patch.location;
  if (patch.attendees !== undefined) body.attendees = patch.attendees;
  if (patch.transparency !== undefined) body.transparency = patch.transparency;
  if (patch.visibility !== undefined) body.visibility = patch.visibility;
  if (patch.colorId !== undefined) body.colorId = patch.colorId;
  return body;
}

function eventTimeMillis(value: CalendarTime): number {
  if (value.kind === "date") return Date.parse(value.date + "T00:00:00Z");
  return value.dateTime.valueOf();
}

export function calendarEventOverlaps(event: CalendarEvent, timeMin: Date, timeMax: Date): boolean {
  return eventTimeMillis(event.end) > timeMin.valueOf() && eventTimeMillis(event.start) < timeMax.valueOf();
}

export function calendarEventSortKey(event: CalendarEvent): number {
  return eventTimeMillis(event.start);
}

export function validateCalendarTimeWindow(timeMin: Date, timeMax: Date, maxDays: number) {
  if (!(timeMin instanceof Date) || Number.isNaN(timeMin.valueOf())) {
    throw new Error("timeMin must be a valid Date.");
  }
  if (!(timeMax instanceof Date) || Number.isNaN(timeMax.valueOf())) {
    throw new Error("timeMax must be a valid Date.");
  }
  if (timeMax.valueOf() <= timeMin.valueOf()) {
    throw new Error("timeMax must be after timeMin.");
  }
  let days = (timeMax.valueOf() - timeMin.valueOf()) / (24 * 60 * 60 * 1000);
  if (days > maxDays) {
    throw new Error(`Time window is too large; maximum is ${maxDays} days.`);
  }
}

/** An HTTP failure from the Google Calendar API, carrying only its status and Google's reason. */
export class GoogleCalendarApiError extends Error {
  constructor(readonly status: number, readonly reason?: string) {
    super(`Google Calendar API request failed: ${status}${reason ? ` (${reason})` : ""}`);
  }
}

export class GoogleCalendarApi {
  constructor(private getAccessToken: AccessTokenProvider) {}

  async #fetch<T>(path: string, init?: RequestInit): Promise<T> {
    // Built from the caller's headers so anything they set wins; these are only defaults. Note a
    // plain `{...init?.headers}` would silently drop everything if a caller passed a Headers.
    let headers = new Headers(init?.headers);
    if (!headers.has("Accept")) headers.set("Accept", "application/json");
    if (init?.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    let response = await fetchWithAuthRetry(`${CALENDAR_API_BASE}${path}`, {
      ...init,
      headers,
    }, this.getAccessToken);

    if (!response.ok) {
      throw new GoogleCalendarApiError(response.status, googleErrorReasonFromText(await response.text()));
    }

    if (response.status === 204) return undefined as T;
    return await response.json<T>();
  }

  async listCalendars(opts: GoogleCalendarListOptions = {}): Promise<GoogleCalendarInfo[]> {
    let cap = opts.maxResults ?? 250;
    let calendars: GoogleCalendarInfo[] = [];
    let pageToken: string | undefined;

    do {
      let params = new URLSearchParams({
        maxResults: "250",
        // Only surface calendars the user can read. Google filters on its role ordering, so a
        // free/busy-only calendar is left out.
        minAccessRole: CALENDAR_PICKER_MIN_ACCESS_ROLE,
        fields: "items(id,summary,description,timeZone,accessRole,primary),nextPageToken",
      });
      if (pageToken) params.set("pageToken", pageToken);

      let body = await this.#fetch<{items?: GoogleCalendarInfo[]; nextPageToken?: string}>(
        `/users/me/calendarList?${params}`);
      calendars.push(...(body.items ?? []));
      pageToken = body.nextPageToken;
      // Every page, as an editable calendar listed after the cap's worth of read-only ones should
      // still rank ahead of them before the cap cuts.
    } while (pageToken);

    return calendars
      .toSorted((a, b) =>
        calendarPickerRank(a) - calendarPickerRank(b) ||
        (a.summary ?? a.id).localeCompare(b.summary ?? b.id))
      .slice(0, cap);
  }

  /**
   * The calendar as the connected account sees it: its entry on the account's list or, for one
   * shared with the account but not on its list (a colleague's, say) and unless `listedOnly`, what
   * listing its events says of it, which never marks it `primary`. Throws a 404 when the account
   * can't open it.
   */
  async getCalendar(calendarId: string, {listedOnly = false} = {}): Promise<GoogleCalendarInfo> {
    let id = encodeCalendarId(calendarId);
    let cal = await this.#fetch<GoogleCalendarInfo>(`/users/me/calendarList/${id}`).catch(async error => {
      if (listedOnly || !(error instanceof GoogleCalendarApiError && error.status === 404)) throw error;
      return {
        id: calendarId,
        ...await this.#fetch<Omit<GoogleCalendarInfo, "id">>(
          `/calendars/${id}/events?maxResults=1&fields=summary,description,timeZone,accessRole`),
      };
    });
    return {
      id: cal.id,
      summary: cal.summary ?? cal.id,
      ...(cal.description ? { description: cal.description } : {}),
      ...(cal.timeZone ? { timeZone: cal.timeZone } : {}),
      ...(cal.accessRole ? { accessRole: cal.accessRole } : {}),
      ...(cal.primary ? { primary: cal.primary } : {}),
    };
  }

  /**
   * The calendar as getCalendar() reads it, or undefined when the account can't open it (404). Any
   * other failure is rethrown, so a transient error is not mistaken for missing access.
   */
  async findCalendar(calendarId: string, opts?: {listedOnly?: boolean}): Promise<GoogleCalendarInfo | undefined> {
    return this.getCalendar(calendarId, opts).catch(error => {
      if (error instanceof GoogleCalendarApiError && error.status === 404) return undefined;
      throw error;
    });
  }

  /** Whether the connected account's role on the calendar `allows`: false when it can't open it. */
  async hasCalendarRole(
      calendarId: string, allows: (calendar: GoogleCalendarInfo) => boolean,
      opts?: {listedOnly?: boolean}): Promise<boolean> {
    let calendar = await this.findCalendar(calendarId, opts);
    return calendar !== undefined && allows(calendar);
  }

  /** Lists all events in the window, paginating fully, with what every reader sees of each. */
  async listEvents(calendarId: string, opts: CalendarListEventsOptions)
      : Promise<{events: CalendarEvent[], sharing: Map<string, EventSharing>}> {
    let events: CalendarEvent[] = [];
    let sharing = new Map<string, EventSharing>();
    let pageToken: string | undefined;

    do {
      let params = new URLSearchParams({
        timeMin: opts.timeMin.toISOString(),
        timeMax: opts.timeMax.toISOString(),
        singleEvents: "true",
        orderBy: "startTime",
        maxResults: "2500",
      });
      if (pageToken) params.set("pageToken", pageToken);

      let body = await this.#fetch<{items?: GoogleCalendarEvent[]; nextPageToken?: string} & CalendarRole>(
        `/calendars/${encodeCalendarId(calendarId)}/events?${params}`);
      let items = body.items ?? [];
      if (events.length + items.length > MAX_LIST_EVENTS) {
        throw new Error(
          "Too many events in the requested window. Narrow timeMin/timeMax and try again.");
      }
      for (let event of items) {
        events.push(calendarEventFromGoogle(event, {
          includeDescriptions: opts.includeDescriptions,
        }));
        sharing.set(event.id, eventSharing(event, body, opts.includeDescriptions));
      }
      pageToken = body.nextPageToken;
    } while (pageToken);

    return {events, sharing};
  }

  async freeBusy(opts: {
    people: string[];
    timeMin: Date;
    timeMax: Date;
    timeZone?: string;
  }): Promise<PersonAvailability[]> {
    if (opts.people.length > MAX_FREE_BUSY_CALENDARS) {
      throw new Error(`At most ${MAX_FREE_BUSY_CALENDARS} people/calendars can be checked at once.`);
    }
    let body = await this.#fetch<{
      calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: {reason?: string; domain?: string}[] }>;
    }>("/freeBusy", {
      method: "POST",
      body: JSON.stringify({
        timeMin: opts.timeMin.toISOString(),
        timeMax: opts.timeMax.toISOString(),
        ...(opts.timeZone ? { timeZone: opts.timeZone } : {}),
        items: opts.people.map(id => ({ id })),
      }),
    });

    let calendars = body.calendars ?? {};
    return opts.people.map(email => {
      let entry = calendars[email];
      let error = entry
          ? entry.errors?.map(item => item.reason ?? item.domain ?? "unknown").join(", ")
          : "notFound";
      return {
        email,
        busy: (entry?.busy ?? []).map(block => ({
          start: new Date(block.start),
          end: new Date(block.end),
        })),
        ...(error ? { error } : {}),
      };
    });
  }

  /**
   * Whether the connected account can see each calendar's free/busy information, in order: false
   * where Google reports the calendar `notFound`, and a throw for any other error it reports for
   * one. Takes at most MAX_FREE_BUSY_CALENDARS calendars, as every free/busy query does.
   */
  async hasFreeBusyAccess(calendarIds: readonly string[]): Promise<boolean[]> {
    let timeMin = new Date();
    let availability = await this.freeBusy({
      people: [...calendarIds],
      timeMin,
      timeMax: new Date(timeMin.valueOf() + 60_000),
    });
    return availability.map(({email, error}) => {
      if (error === "notFound") return false;
      if (error) {
        throw new Error(`Google Calendar free/busy access check failed for ${email}: ${error}`);
      }
      return true;
    });
  }

  async createEvent(
    calendarId: string,
    event: CalendarEventDraft,
    sendUpdates: CalendarSendUpdates = "all",
  ): Promise<CalendarEvent> {
    let created = await this.#fetch<GoogleCalendarEvent>(
      `/calendars/${encodeCalendarId(calendarId)}/events?sendUpdates=${encodeURIComponent(sendUpdates)}`,
      { method: "POST", body: JSON.stringify(googleEventFromDraft(event)) },
    );
    return calendarEventFromGoogle(created, { includeDescriptions: true });
  }

  /**
   * Applies `patch` to the event. With `ifMatch`, Google applies it only while the event is still
   * at that etag and answers 412 otherwise.
   */
  async patchEvent(
    calendarId: string,
    eventId: string,
    patch: Partial<GoogleCalendarEvent>,
    sendUpdates: CalendarSendUpdates = "all",
    ifMatch?: string,
  ): Promise<CalendarEvent> {
    let updated = await this.#fetch<GoogleCalendarEvent>(
      `/calendars/${encodeCalendarId(calendarId)}/events/${encodeURIComponent(eventId)}?sendUpdates=${encodeURIComponent(sendUpdates)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
        ...(ifMatch ? { headers: { "If-Match": ifMatch } } : {}),
      },
    );
    return calendarEventFromGoogle(updated, { includeDescriptions: true });
  }

  /**
   * The event, with what every reader of the calendar sees of it as `role` was shown it, judged as
   * strictly as can be without one.
   */
  async getEvent(calendarId: string, eventId: string, role: CalendarRole = {})
      : Promise<LiveCalendarEvent & {sharing: EventSharing}> {
    let event = await this.#fetch<GoogleCalendarEvent>(
      `/calendars/${encodeCalendarId(calendarId)}/events/${encodeURIComponent(eventId)}`,
    );
    return {
      ...calendarEventFromGoogle(event, { includeDescriptions: true }),
      ...(event.eventType ? { eventType: event.eventType } : {}),
      ...(event.eventLabelId ? { eventLabelId: event.eventLabelId } : {}),
      ...(event.attendeesOmitted ? { attendeesOmitted: true } : {}),
      ...(event.organizer ? { organizer: { self: event.organizer.self === true } } : {}),
      ...(event.etag ? { etag: event.etag } : {}),
      sharing: eventSharing(event, role, true),
    };
  }

  /**
   * Whether roles with private access now see no more of the event's details than every reader
   * does (see sharedWithReaders), as the connected account sees it. So once Google has purged it,
   * which it shows nobody; but a cancelled event keeps its details, and its visibility.
   */
  async readersSeeAsMuch(calendarId: string, eventId: string): Promise<boolean> {
    let event = await this.#fetch<GoogleCalendarEvent>(
      `/calendars/${encodeCalendarId(calendarId)}/events/${encodeURIComponent(eventId)}` +
      "?fields=status,visibility,guestsCanSeeOtherGuests,recurringEventId",
    ).catch(error => {
      if (error instanceof GoogleCalendarApiError && (error.status === 404 || error.status === 410)) return undefined;
      throw error;
    });
    // Google also answers 404 for a calendar the account can no longer read, and for a private
    // event it hides from a role without private access (one marked free).
    if (event === undefined) return this.hasCalendarRole(calendarId, hasCalendarPrivateAccessRole);
    // A cancelled occurrence of a recurring event may carry no visibility of its own.
    return sharedWithReaders(event) && (event.status !== "cancelled" || !event.recurringEventId ||
      this.readersSeeAsMuch(calendarId, event.recurringEventId));
  }

  async deleteEvent(
    calendarId: string,
    eventId: string,
    sendUpdates: CalendarSendUpdates = "all",
  ): Promise<void> {
    await this.#fetch<void>(
      `/calendars/${encodeCalendarId(calendarId)}/events/${encodeURIComponent(eventId)}?sendUpdates=${encodeURIComponent(sendUpdates)}`,
      { method: "DELETE" },
    );
  }
}
