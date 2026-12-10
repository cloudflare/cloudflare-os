// The events a Google Group is invited to, for a Google Group connection that includes its calendar.
//
// They are read from the connection owner's own calendar, which holds every event the owner is
// invited to, and kept only where the group itself is a guest: its address, or one of its aliases,
// on the guest list. Whoever writes an invitation writes its guest list, so, as with the group's
// mail, an event counts only when the owner organized it, its organizer is on one of the group's
// own domains, or the connection takes the group's mail from anyone (`senders=anyone`): anyone
// else could send the owner alone an invitation naming the group. Each is shown as one of the
// group's members sees it on their own calendar, so what is Google's to the owner alone is left
// out: their own response, reminders and colour, and the guest list where its guests may not see
// each other. An event whose guest list Google cut short can't be told to be the group's, and is
// left out.
//
// Every read reports the group's membership (`groups/member/<id>`): a direct member is invited
// with the group, and sees these events on their own calendar.

import { codeSpan } from "@gadgets/gatekeeper-kit/action-description";
import type { GoogleCalendarApi, GoogleCalendarEventRaw, GoogleCalendarTimeRaw } from "./calendar-api";
import { emailDomain } from "./cloud-identity-api";
import type {
  GroupCalendarEvent, GroupCalendarGuest, GroupCalendarListOptions, GroupCalendarTime,
} from "./google-group-types";
import { observe } from "./groups-directory";
import type { SharedApprovalQueue } from "./shared-approval-queue";

/** The longest window one read covers, which keeps an agent's read within one calendar listing. */
const MAX_WINDOW_MS = 366 * 24 * 60 * 60 * 1000;

/** What a Google Group connection's calendar reads with. */
export type GroupCalendarContext = {
  /** The owner's calendars. */
  calendar: GoogleCalendarApi;
  queue: SharedApprovalQueue;
  /**
   * The group, as last resolved: its main address and aliases, lowercase, and whether the
   * connection takes its mail from outside the organization.
   */
  group: { address: string; aliases: string[]; outsideSenders?: boolean };
  /** Throws unless the group still answers at those addresses (see GmailGroupReadContext). */
  revalidate(force?: boolean): Promise<void>;
  /** What every read reports: the group's membership. */
  subresource: string;
};

function timeFromGoogle(value: GoogleCalendarTimeRaw | undefined): GroupCalendarTime {
  if (value?.date) return { kind: "date", date: value.date };
  return {
    kind: "dateTime",
    dateTime: new Date(value?.dateTime ?? 0),
    ...(value?.timeZone ? { timeZone: value.timeZone } : {}),
  };
}

/** `event` as a member of the group sees it. */
function groupEvent(event: GoogleCalendarEventRaw, includeDescription: boolean): GroupCalendarEvent {
  const organizer = event.organizer?.email
    ? { email: event.organizer.email.toLowerCase(), ...(event.organizer.displayName ? { name: event.organizer.displayName } : {}) }
    : undefined;
  const guests: GroupCalendarGuest[] | undefined = event.guestsCanSeeOtherGuests === false
    ? undefined
    : (event.attendees ?? []).flatMap(attendee => attendee.email ? [{
      email: attendee.email.toLowerCase(),
      ...(attendee.displayName ? { name: attendee.displayName } : {}),
      ...(attendee.optional ? { optional: true } : {}),
      ...(attendee.responseStatus ? { responseStatus: attendee.responseStatus } : {}),
    }] : []);
  return {
    id: event.id,
    title: event.summary ?? "(no title)",
    start: timeFromGoogle(event.start),
    end: timeFromGoogle(event.end),
    status: event.status ?? "confirmed",
    ...(event.location ? { location: event.location } : {}),
    ...(includeDescription && event.description ? { description: event.description } : {}),
    ...(organizer ? { organizer } : {}),
    ...(guests ? { guests } : {}),
    ...(event.hangoutLink ? { meetLink: event.hangoutLink } : {}),
    ...(event.recurringEventId ? { recurringEventId: event.recurringEventId } : {}),
  };
}

/** The events the group is invited to between `options.timeMin` and `options.timeMax`, start order. */
export async function listGroupEvents(
  ctx: GroupCalendarContext, options: GroupCalendarListOptions,
): Promise<GroupCalendarEvent[]> {
  const { timeMin, timeMax } = options;
  if (!(timeMin instanceof Date) || !(timeMax instanceof Date) ||
      Number.isNaN(timeMin.getTime()) || Number.isNaN(timeMax.getTime())) {
    throw new Error("timeMin and timeMax must be dates.");
  }
  if (timeMax <= timeMin) throw new Error("timeMax must be after timeMin.");
  if (timeMax.getTime() - timeMin.getTime() > MAX_WINDOW_MS) {
    throw new Error("A group's events are read at most a year at a time. Narrow timeMin/timeMax.");
  }
  // The group is matched by its addresses, which may since be another group's.
  await ctx.revalidate(true);
  const addresses = new Set([ctx.group.address, ...ctx.group.aliases]);
  const domains = new Set([...addresses].map(emailDomain));
  const trusted = (event: GoogleCalendarEventRaw) => ctx.group.outsideSenders === true ||
    event.organizer?.self === true || domains.has(emailDomain(event.organizer?.email?.toLowerCase() ?? ""));
  const events = (await ctx.calendar.listRawEvents("primary", { timeMin, timeMax }))
    .filter(event => event.status !== "cancelled" && event.attendeesOmitted !== true && trusted(event) &&
      (event.attendees ?? []).some(attendee => addresses.has(attendee.email?.toLowerCase() ?? "")))
    .map(event => groupEvent(event, options.includeDescriptions === true));
  await observe(ctx, "List a Google Group's events",
    `Read ${events.length} event(s) ${codeSpan(ctx.group.address)} is invited to, between ` +
    `${timeMin.toISOString()} and ${timeMax.toISOString()}.`, [ctx.subresource]);
  return events;
}
