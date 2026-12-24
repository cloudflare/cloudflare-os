import { DurableObject, RpcTarget, RpcStub } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import {
  GatekeeperUserVerifier, Gatekeeper, ResourceDescription, ApprovalQueue, ObservationDescription,
  ActionKind, type ActionDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { cardExcerpt, html, type SafeHtml } from "@gadgets/gatekeeper-kit/action-card";
import { buildDescription, codeSpan } from "@gadgets/gatekeeper-kit/action-description";
import { mapLimit } from "@gadgets/gatekeeper-kit/observers";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import { verifyGoogleSubresourceAccess, type GoogleVerifierApi } from "./google-verifier-types";
import {
  calendarEventOverlaps, calendarEventSortKey, CONTACTS_CALENDAR_SUFFIX, eventPatchToGoogle,
  GoogleCalendarApi, GoogleCalendarApiError, hasCalendarWriteRole, validateCalendarTimeWindow,
  type EventSharing, type LiveCalendarEvent,
} from "./calendar-api";
import {
  CALENDAR_EVENTS_ACTION, CALENDAR_INVITATIONS_ACTION, createEventVerdict, updateEventVerdict,
} from "./calendar-verdict";
import type {
  CalendarAvailabilityMode, CalendarEvent, CalendarEventDraft, CalendarEventPatch,
  CalendarListEventsOptions, CalendarSendUpdates, CalendarTime, GoogleCalendarCapabilities,
  GoogleCalendarInfo, GoogleCalendarReader, GoogleCalendarSession, PersonAvailability,
} from "./calendar-types";
import CALENDAR_TYPES_CODE from "./calendar-types.txt";
import { obsContext } from "./observability.js";
import { accountTokens, userAccount, type AccessTokenProvider } from "./auth-retry";
import { PendingActionStore } from "./pending-actions";
import { DEFAULT_CONCURRENCY, forgetObserver, recordedUnits } from "./observers";

const logger = obsContext.createLogger({ component: "gatekeeper.google", vendorId: "google" });

type Env = Cloudflare.Env;

// =======================================================================================
// Google Calendar Gatekeeper
// =======================================================================================

type GoogleCalendarActionBase = {
  calendarId: string;
  submittedAt: number;
  sendUpdates: CalendarSendUpdates;
}

type GoogleCalendarCreateAction = GoogleCalendarActionBase & {
  type: "createEvent";
  event: CalendarEventDraft;
}

type GoogleCalendarUpdateAction = GoogleCalendarActionBase & {
  type: "updateEvent";
  eventId: string;
  patch: CalendarEventPatch;
  /**
   * The verdict it was submitted with. One judged auto-approvable is judged again against the
   * live event when it applies, since guests may have been added in Google meanwhile. Absent on
   * actions stored before verdicts were recorded, which were never auto-approvable.
   */
  autoApprovable?: boolean;
  /**
   * Whether it was submitted as an invitation (`calendar-invitations`) rather than a change to an
   * event nobody else is on. One judged auto-approvable must keep its kind when judged again, since
   * the user may trust one kind and not the other. Absent on actions stored before invitations
   * could be auto-approved, which were never invitations when auto-approvable.
   */
  invitation?: boolean;
}

type GoogleCalendarAction = GoogleCalendarCreateAction | GoogleCalendarUpdateAction;

type GoogleCalendarRevertInfo =
  | {
      type: "createdEvent";
      calendarId: string;
      eventId: string;
      sendUpdates: CalendarSendUpdates;
    }
  | {
      type: "updatedEvent";
      calendarId: string;
      eventId: string;
      // Prior values of exactly the fields that were changed, so the edit can be patched back.
      previous: CalendarEventPatch;
      sendUpdates: CalendarSendUpdates;
    };

export type GoogleCalendarGatekeeperImplProps = {
  userObjectId: string;
  calendarId: string;
  availabilityMode: CalendarAvailabilityMode;
  /**
   * Set when the user kept this connection to reading: it creates and changes no events, whatever
   * the account's role. Absent where it changes events the account can edit.
   */
  readOnly?: true;
  /**
   * Set on every binding made since each read reported what it showed, which addObserver() then
   * need not cover beyond describe(). Absent on older bindings, whose earlier reads may have shown
   * private event details unreported.
   */
  reportsSubresources?: true;
}

function pendingCalendarEventFromDraft(
  id: number,
  action: GoogleCalendarCreateAction,
  opts: CalendarListEventsOptions,
): CalendarEvent {
  return {
    id: `pending:create:${id}`,
    title: action.event.title,
    start: action.event.start,
    end: action.event.end,
    status: "confirmed",
    ...(action.event.location ? {location: action.event.location} : {}),
    ...(opts.includeDescriptions && action.event.description ? {description: action.event.description} : {}),
    ...(action.event.attendees ? {attendees: action.event.attendees} : {}),
    ...(action.event.transparency ? {transparency: action.event.transparency} : {}),
    ...(action.event.visibility ? {visibility: action.event.visibility} : {}),
    ...(action.event.colorId ? {colorId: action.event.colorId} : {}),
    pending: true,
  };
}

// Apply a pending updateEvent's patch onto a fetched event in place, so listEvents() reflects the
// edit before it's approved.
function applyCalendarPatchToEvent(
  event: CalendarEvent,
  patch: CalendarEventPatch,
  opts: Pick<CalendarListEventsOptions, "includeDescriptions">,
): void {
  if (patch.title !== undefined) event.title = patch.title;
  if (patch.start !== undefined) event.start = patch.start;
  if (patch.end !== undefined) event.end = patch.end;
  if (patch.location !== undefined) event.location = patch.location;
  if (patch.transparency !== undefined) event.transparency = patch.transparency;
  if (patch.visibility !== undefined) event.visibility = patch.visibility;
  if (patch.colorId !== undefined) event.colorId = patch.colorId ?? undefined;
  if (patch.description !== undefined && opts.includeDescriptions) {
    event.description = patch.description;
  }
  if (patch.attendees !== undefined) {
    event.attendees = patch.attendees;
  }
}

// Build the undo patch for an updateEvent.
function priorCalendarPatch(oldEvent: CalendarEvent, patch: CalendarEventPatch): CalendarEventPatch {
  let previous: CalendarEventPatch = {};
  if (patch.title !== undefined) previous.title = oldEvent.title;
  if (patch.start !== undefined) previous.start = oldEvent.start;
  if (patch.end !== undefined) previous.end = oldEvent.end;
  if (patch.location !== undefined) previous.location = oldEvent.location ?? "";
  if (patch.description !== undefined) previous.description = oldEvent.description ?? "";
  if (patch.transparency !== undefined) previous.transparency = oldEvent.transparency ?? "opaque";
  if (patch.visibility !== undefined) previous.visibility = oldEvent.visibility ?? "default";
  if (patch.colorId !== undefined) previous.colorId = oldEvent.colorId ?? null;
  if (patch.attendees !== undefined) {
    previous.attendees = (oldEvent.attendees ?? []).map(a => ({
      email: a.email,
      ...(a.displayName ? {displayName: a.displayName} : {}),
      ...(a.optional ? {optional: a.optional} : {}),
    }));
  }
  return previous;
}

function applyPendingCalendarActions(
  events: CalendarEvent[],
  pending: {id: number, action: GoogleCalendarAction}[],
  opts: CalendarListEventsOptions,
): CalendarEvent[] {
  let byId = new Map(events.map(event => [event.id, {...event}]));
  let added: CalendarEvent[] = [];

  for (let {id, action} of pending) {
    if (action.type === "createEvent") {
      let event = pendingCalendarEventFromDraft(id, action, opts);
      if (calendarEventOverlaps(event, opts.timeMin, opts.timeMax)) added.push(event);
    } else if (action.type === "updateEvent") {
      let existing = byId.get(action.eventId);
      if (existing) {
        applyCalendarPatchToEvent(existing, action.patch, opts);
        existing.pending = true;
        if (!calendarEventOverlaps(existing, opts.timeMin, opts.timeMax)) {
          byId.delete(action.eventId);
        }
      }
    } else {
      const _exhaustive: never = action;
      void _exhaustive;
    }
  }

  return [...byId.values(), ...added]
      .toSorted((a, b) => calendarEventSortKey(a) - calendarEventSortKey(b));
}

// The event as it will be once this binding's pending updates to it apply, so a change queued
// behind one that adds guests is judged as reaching them.
function simulatedCalendarEvent(
  event: LiveCalendarEvent,
  pending: {id: number, action: GoogleCalendarAction}[],
): LiveCalendarEvent {
  let simulated = {...event};
  for (let {action} of pending) {
    if (action.type === "updateEvent" && action.eventId === event.id) {
      applyCalendarPatchToEvent(simulated, action.patch, {includeDescriptions: true});
    }
  }
  return simulated;
}

function validateEventTimes(start: CalendarTime, end: CalendarTime): void {
  if (start.kind !== end.kind) {
    throw new Error("Event start and end must both be all-day (date) or both be timed (dateTime).");
  }
  let startMs = start.kind === "date" ? Date.parse(start.date) : start.dateTime.valueOf();
  let endMs = end.kind === "date" ? Date.parse(end.date) : end.dateTime.valueOf();
  if (!(endMs > startMs)) throw new Error("Event end must be after start.");
}

// A colour must be one of Google's event palette IDs, or null to reset it. An event with a custom
// label has no palette ID to read back, so a colour change to it could not be undone.
function validateColorId(colorId: unknown, current?: LiveCalendarEvent): void {
  if (current?.eventLabelId) {
    throw new Error("This event has a custom Google Calendar label, which colorId cannot change.");
  }
  if (colorId !== null && (typeof colorId !== "string" || !/^(?:[1-9]|1[01])$/.test(colorId))) {
    throw new Error('colorId must be "1" to "11", or null to reset it.');
  }
}

function summarizePeople(people: string[]): string {
  if (people.length <= 5) return people.join(", ");
  return `${people.slice(0, 5).join(", ")}, and ${people.length - 5} more`;
}

/**
 * What Calendar reports as subresources, each something a read returned from Google: a calendar's
 * metadata and events, and a calendar's free/busy information (`calendar/freeBusy/<calendarId>`),
 * which Google shares separately from, and more widely than, its events ("See only free/busy").
 * Metadata, which every reader is shown in each events listing too, reports
 * `calendar/events/<calendarId>`. Events report what every reader is sure to see of them (see
 * eventsReadSubresources), and the details of an event Gmail added `calendar/owner/<calendarId>`.
 */
export const CALENDAR_SUBRESOURCE_NAMESPACE = "calendar";
const CALENDAR_FRAGMENT = "calendar";
const EVENTS_FRAGMENT = "events";
const EVENT_FRAGMENT = "event";
const FREE_BUSY_FRAGMENT = "freeBusy";
const OWNER_FRAGMENT = "owner";

/** What a read may have shown of a calendar: what any reader sees, more, or what only its owner may. */
type CalendarDetail = "private" | "events" | "owner";

/** The subresource ID of a calendar's metadata and events, as shown at `detail`. */
function calendarSubresourceId(calendarId: string, detail: CalendarDetail): string {
  return formatSubresourceId({
    namespace: CALENDAR_SUBRESOURCE_NAMESPACE,
    fragments: [{
      name: detail === "private" ? CALENDAR_FRAGMENT
        : detail === "owner" ? OWNER_FRAGMENT : EVENTS_FRAGMENT,
      id: calendarId,
    }],
  });
}

// The most code units of subresource IDs the Workshop takes of one observation.
const MAX_SUBRESOURCES_LENGTH = 500_000;

/**
 * What a read showing events reports, each with what every reader is sure to see of it as it was
 * read. A private event's time, as Google showed it to a role without private access, needs only
 * a reader's role, as does an event Google shows every reader, which also reports
 * `calendar/events/<calendarId>/event/<eventId>`, since Google hides it again once it is made
 * private: verifyObserverAccess asks the connected account whether it still shows it (or,
 * deleted, shows it to nobody). Anything else needs what a private event's details do.
 */
function eventsReadSubresources(calendarId: string, shown: Iterable<[string, EventSharing]>): string[] {
  let shared: string[] = [];
  let hidden = false;
  for (let [eventId, sharing] of shown) {
    if (sharing === "owner") return [calendarSubresourceId(calendarId, "owner")];
    if (sharing === "private") hidden = true;
    if (sharing === "readers") {
      shared.push(formatSubresourceId({
        namespace: CALENDAR_SUBRESOURCE_NAMESPACE,
        fragments: [{name: EVENTS_FRAGMENT, id: calendarId}, {name: EVENT_FRAGMENT, id: eventId}],
      }));
    }
  }
  if (hidden) return [calendarSubresourceId(calendarId, "private")];
  let reported = [calendarSubresourceId(calendarId, "events"), ...shared];
  // More than the Workshop takes of one read (see ObservationDescription.subresources). Refused
  // rather than reported as the calendar, which would keep readers out for good.
  if (reported.reduce((length, id) => length + id.length, 0) > MAX_SUBRESOURCES_LENGTH) {
    throw new Error("Too many events in the requested window. Narrow timeMin/timeMax and try again.");
  }
  return reported;
}

/** The subresource ID of a calendar's free/busy information. */
export function freeBusySubresourceId(calendarId: string): string {
  return formatSubresourceId({
    namespace: CALENDAR_SUBRESOURCE_NAMESPACE,
    fragments: [{name: FREE_BUSY_FRAGMENT, id: calendarId}],
  });
}

/** What a Calendar subresource names, and which kind it is. Throws for any other ID. */
export function parseCalendarSubresource(subresource: string):
    | {kind: "calendar" | "events" | "owner" | "freeBusy", calendarId: string}
    | {kind: "event", calendarId: string, eventId: string} {
  let {namespace, fragments} = parseSubresourceId(subresource);
  if (namespace === CALENDAR_SUBRESOURCE_NAMESPACE && fragments.length === 1) {
    let [{name, id}] = fragments;
    if (name === CALENDAR_FRAGMENT) return {kind: "calendar", calendarId: id};
    if (name === EVENTS_FRAGMENT) return {kind: "events", calendarId: id};
    if (name === FREE_BUSY_FRAGMENT) return {kind: "freeBusy", calendarId: id};
    if (name === OWNER_FRAGMENT) return {kind: "owner", calendarId: id};
  }
  if (namespace === CALENDAR_SUBRESOURCE_NAMESPACE && fragments.length === 2) {
    let [calendar, event] = fragments;
    if (calendar.name === EVENTS_FRAGMENT && event.name === EVENT_FRAGMENT) {
      return {kind: "event", calendarId: calendar.id, eventId: event.id};
    }
  }
  throw new Error("Not a Google Calendar subresource.");
}

export class GoogleCalendarGatekeeperImpl
    extends DurableObject<Env, GoogleCalendarGatekeeperImplProps>
    implements Gatekeeper<GoogleCalendarReader | GoogleCalendarSession> {
  #getToken = accountTokens(this.ctx.exports, () => this.ctx.props.userObjectId);
  #pendingActions = new PendingActionStore<GoogleCalendarAction>(this.ctx.storage.kv);

  // Where an applied action's revert data is kept.
  #revertKey(actionId: number): string {
    return `revert:info:${actionId}`;
  }

  async describe(): Promise<ResourceDescription> {
    let api = new GoogleCalendarApi(this.#getToken);
    let calendar = await api.getCalendar(this.ctx.props.calendarId);
    let availability = this.ctx.props.availabilityMode === "allVisible"
        ? " Availability lookup covers all calendars visible to the account."
        : " Availability lookup is limited to this calendar.";
    let readOnly = this.ctx.props.readOnly ? " This connection can only read the calendar."
        : hasCalendarWriteRole(calendar) ? "" : " The account can only read this calendar.";
    return {
      url: `https://calendar.google.com/calendar/u/0/r?cid=${encodeURIComponent(this.ctx.props.calendarId)}`,
      title: `Calendar: ${calendar.summary}`,
      snippet: `Google Calendar: ${calendar.summary}.${readOnly}${availability}`,
      suggestedBindingName: "GOOGLE_CALENDAR",
      tsType: this.ctx.props.readOnly ? "GoogleCalendarReader" : "GoogleCalendarSession",
      ...(this.ctx.props.readOnly ? {} : { hasActionCard: true as const }),
    };
  }

  async renderActionCard(actionId: number, _description: ActionDescription): Promise<string | null> {
    if (this.ctx.props.readOnly) return null;
    const action = this.#pendingActions.get(actionId);
    if (!action) return null;
    switch (action.type) {
      case "createEvent":
        return renderCalendarCreateCard(action.event, action.sendUpdates).toHtml();
      case "updateEvent":
        return renderCalendarPatchCard(action.eventId, action.sendUpdates, action.patch).toHtml();
      default:
        return null;
    }
  }

  async getTypeScriptTypes(): Promise<string> {
    return CALENDAR_TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    // A read-only connection queues no action to approve.
    return this.ctx.props.readOnly ? [] : [CALENDAR_EVENTS_ACTION, CALENDAR_INVITATIONS_ACTION];
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>)
      : Promise<GoogleCalendarReader | GoogleCalendarSession> {
    let account = userAccount(this.ctx.exports, this.ctx.props.userObjectId);
    let session = new GoogleCalendarSessionImpl(
      this.#getToken,
      this.ctx.props.calendarId,
      this.ctx.props.availabilityMode,
      approvalQueue.dup(),
      this.#pendingActions,
      (subresources, token, startedAt) => account.recordSharedEvents(subresources, token, startedAt),
    );
    return this.ctx.props.readOnly ? new GoogleCalendarReaderImpl(session) : session;
  }

  async applyAction(actionId: number): Promise<void> {
    let action = this.#pendingActions.get(actionId);
    if (!action) {
      // The overseer records completion only after this returns, so an apply that already ran can
      // be delivered again after a lost reply or a restart; it has nothing left to do.
      if (this.ctx.storage.kv.get(this.#revertKey(actionId)) !== undefined) return;
      throw new Error(`Unknown pending Google Calendar action: ${actionId}`);
    }
    this.#pendingActions.markApplying(actionId);

    let api = new GoogleCalendarApi(this.#getToken);
    switch (action.type) {
      case "createEvent": {
        let created = await api.createEvent(action.calendarId, action.event, action.sendUpdates);
        this.#pendingActions.remove(actionId);
        this.ctx.storage.kv.put<GoogleCalendarRevertInfo>(this.#revertKey(actionId), {
          type: "createdEvent",
          calendarId: action.calendarId,
          eventId: created.id,
          sendUpdates: action.sendUpdates,
        });
        return;
      }
      case "updateEvent": {
        let oldEvent = await api.getEvent(action.calendarId, action.eventId);
        // A label added in Google since it was proposed would leave the undo nothing to restore.
        if (action.patch.colorId !== undefined) validateColorId(action.patch.colorId, oldEvent);
        // Whoever approved it, it was approved as reaching nobody, or as an invitation; with guests
        // added or removed or its visibility narrowed in Google since, applying it would now email
        // people under a kind the user may not trust, or expose the event.
        let changedError = new Error(
          "The event has changed in Google Calendar since this was proposed: who is on it has " +
          "changed, or this change would widen who can see it. This attempt changed nothing. " +
          "Reject this and ask the agent to read the event again.");
        // The write below is conditional on the etag when auto-approved, so guests added since this
        // read cannot receive it, and for any colour change, whose undo restores the colour read
        // here. An event Google sent without one cannot be changed that way.
        let conditional = action.autoApprovable || action.patch.colorId !== undefined;
        if (conditional && !oldEvent.etag) {
          throw new Error(
            "Google Calendar sent this event without the version tag this change needs to apply " +
            "only to the event as it was checked. This attempt changed nothing. Reject this and " +
            "ask the agent to make the change again.");
        }
        if (action.autoApprovable) {
          let verdict = updateEventVerdict(oldEvent, action.patch);
          let submittedKind = action.invitation ? CALENDAR_INVITATIONS_ACTION : CALENDAR_EVENTS_ACTION;
          if (!verdict.autoApprovable || verdict.actionKind !== submittedKind) throw changedError;
        }
        let previous = priorCalendarPatch(oldEvent, action.patch);
        try {
          // Conditional on the version just judged, so guests added between the read and the
          // write cannot receive it.
          await api.patchEvent(
            action.calendarId, action.eventId,
            eventPatchToGoogle(action.patch), action.sendUpdates,
            conditional ? oldEvent.etag : undefined);
        } catch (error) {
          if (error instanceof GoogleCalendarApiError && error.status === 412) throw changedError;
          throw error;
        }
        this.#pendingActions.remove(actionId);
        this.ctx.storage.kv.put<GoogleCalendarRevertInfo>(this.#revertKey(actionId), {
          type: "updatedEvent",
          calendarId: action.calendarId,
          eventId: action.eventId,
          previous,
          sendUpdates: action.sendUpdates,
        });
        return;
      }
      default: {
        const _exhaustive: never = action;
        throw new Error(`unknown action type: ${String(_exhaustive)}`);
      }
    }
  }

  async rejectAction(actionId: number): Promise<void | {restart?: boolean}> {
    this.#pendingActions.remove(actionId);
  }

  async revertAction(actionId: number)
      : Promise<void | {message?: string, canRetry?: boolean, restart?: boolean}> {
    let revertInfo =
        this.ctx.storage.kv.get<GoogleCalendarRevertInfo>(this.#revertKey(actionId));
    if (!revertInfo) {
      return {
        message: "This Google Calendar action can no longer be reverted automatically. " +
            "Undo it manually from Google Calendar.",
      };
    }

    let api = new GoogleCalendarApi(this.#getToken);
    switch (revertInfo.type) {
      case "createdEvent":
        await api.deleteEvent(revertInfo.calendarId, revertInfo.eventId, revertInfo.sendUpdates);
        break;
      case "updatedEvent":
        await api.patchEvent(
          revertInfo.calendarId, revertInfo.eventId,
          eventPatchToGoogle(revertInfo.previous), revertInfo.sendUpdates);
        break;
      default: {
        const _exhaustive: never = revertInfo;
        void _exhaustive;
      }
    }
    this.ctx.storage.kv.delete(this.#revertKey(actionId));
  }

  // Observers: every read reports what it returned from Google as subresources (see
  // CALENDAR_SUBRESOURCE_NAMESPACE and eventsReadSubresources), which the Workshop checks through
  // verifyObserverAccess().
  //
  // addObserver() covers what no read reports: describe() put the calendar's name and ID in the
  // connection's record, so every observer of a binding made since reads reported subresources
  // must be able to read the calendar, asked live. An older binding's observers still need the
  // writer or owner role, for the event reads it made before reads reported them, and the
  // free/busy of each other calendar its availability checks recorded then.

  async addObserver(_id: string, user: Fetcher<GatekeeperUserVerifier>): Promise<void> {
    let verifier = user as unknown as Fetcher<GoogleVerifierApi>;
    let {calendarId, reportsSubresources} = this.ctx.props;
    if (calendarId.endsWith(CONTACTS_CALENDAR_SUFFIX)) {
      throw new Error(
        "Google's Birthdays calendar shows each account its own contacts, so no collaborator can be " +
        "allowed to observe this one.");
    }
    if (reportsSubresources) {
      if (!(await verifier.hasCalendarReaderAccess(calendarId))) {
        throw new Error(
          "This collaborator cannot read the bound Google Calendar, so they cannot be allowed to " +
          "observe it.");
      }
    } else if (!(await verifier.hasCalendarWriterAccess(calendarId))) {
      throw new Error(
        "This collaborator does not have writer access to the bound Google Calendar, so they " +
        "cannot be allowed to observe its event details.");
    }
    let calendars = recordedUnits(
      this.ctx.storage.kv, "observedAvailabilityCalendar:", decodeURIComponent);
    let visible = await mapLimit(calendars, DEFAULT_CONCURRENCY,
      recorded => verifier.hasCalendarFreeBusyAccess(recorded));
    let denied = visible.indexOf(false);
    if (denied >= 0) {
      throw new Error(
        `This collaborator cannot see free/busy availability for ${calendars[denied]}, whose ` +
        "availability this workspace has read, so they cannot be allowed to observe it.");
    }
  }

  async removeObserver(id: string): Promise<void> {
    forgetObserver(this.ctx.storage.kv, id);
  }

  /**
   * Checks the subresources this binding's reads report, each with the observer's own account but
   * for events, whose requirement is the same for everyone: whether roles with private access now
   * see more of their details than readers, asked once of the connected account, and only for
   * observers who don't hold such a role. Where they don't, an observer needs a reader's role on
   * the calendar; where they do, the role that sees a private event's details. Any ID Calendar
   * doesn't report fails the whole call.
   */
  async verifyObserverAccess(
      observers: {id: string, verifier: Fetcher<GatekeeperUserVerifier>}[],
      subresources: string[]): Promise<{allowedObserverIds: string[]}> {
    // Refused here rather than by the account, which also checks other Google gatekeepers'
    // subresources.
    let parsed = subresources.map(parseCalendarSubresource);
    // Nobody else's Birthdays calendar is this account's, whatever their role on its ID.
    if (parsed.some(({calendarId}) => calendarId.endsWith(CONTACTS_CALENDAR_SUFFIX))) {
      return {allowedObserverIds: []};
    }
    let required = (shared: Set<string>) => [...new Set(subresources.map((subresource, index) => {
      let resource = parsed[index];
      return resource.kind !== "event" ? subresource
        : calendarSubresourceId(resource.calendarId, shared.has(subresource) ? "events" : "private");
    }))];
    // An event on a calendar already required in full needs nothing looked up of its own.
    let whole = new Set(parsed.filter(({kind}) => kind === "calendar" || kind === "owner")
      .map(({calendarId}) => calendarId));
    let events = subresources.filter((_, index) =>
      parsed[index].kind === "event" && !whole.has(parsed[index].calendarId));
    if (events.length === 0) return verifyGoogleSubresourceAccess(observers, required(new Set()));
    // Whoever passes as though no event were still shared needs none looked up. Only a shortcut:
    // an answer Google won't give here may not be one the check below needs.
    let shortcut = await verifyGoogleSubresourceAccess(observers, required(new Set())).catch(() => undefined);
    let allowed = shortcut?.allowedObserverIds ?? [];
    let rest = observers.filter(({id}) => !allowed.includes(id));
    if (rest.length === 0) return {allowedObserverIds: allowed};
    // Nor whoever fails even as though every event still were: no answer could let them in. Unless
    // the shortcut failed, as a writer it couldn't answer for may still pass once events are known.
    if (shortcut) {
      let {allowedObserverIds: possible} = await verifyGoogleSubresourceAccess(rest, required(new Set(events)));
      rest = rest.filter(({id}) => possible.includes(id));
      if (rest.length === 0) return {allowedObserverIds: allowed};
    }
    let answers = await userAccount(this.ctx.exports, this.ctx.props.userObjectId)
      .checkSubresourceAccess(events);
    let {allowedObserverIds: readers} = await verifyGoogleSubresourceAccess(
        rest, required(new Set(events.filter((_, index) => answers[index]))));
    return {allowedObserverIds: observers.map(({id}) => id)
        .filter(id => allowed.includes(id) || readers.includes(id))};
  }
}

class GoogleCalendarSessionImpl extends RpcTarget implements GoogleCalendarSession {
  #getToken: AccessTokenProvider;
  #api: GoogleCalendarApi;
  #calendarId: string;
  #availabilityMode: CalendarAvailabilityMode;
  #approvalQueue: RpcStub<ApprovalQueue>;
  #pendingActions: PendingActionStore<GoogleCalendarAction>;
  #recordSharedEvents: (subresources: string[], token: string, startedAt: number) => Promise<void>;

  constructor(
    getToken: AccessTokenProvider,
    calendarId: string,
    availabilityMode: CalendarAvailabilityMode,
    approvalQueue: RpcStub<ApprovalQueue>,
    pendingActions: PendingActionStore<GoogleCalendarAction>,
    recordSharedEvents: (subresources: string[], token: string, startedAt: number) => Promise<void>,
  ) {
    super();
    this.#getToken = getToken;
    this.#api = new GoogleCalendarApi(getToken);
    this.#calendarId = calendarId;
    this.#availabilityMode = availabilityMode;
    this.#approvalQueue = approvalQueue;
    this.#pendingActions = pendingActions;
    this.#recordSharedEvents = recordSharedEvents;
  }

  // The queue is a duplicate the gatekeeper was handed, and holding it keeps the session's holder
  // counted as present in the workspace.
  [Symbol.dispose](): void {
    this.#approvalQueue[Symbol.dispose]();
  }

  // Every read authorizes through here, which makes `subresources` required: each read must name
  // everything it returned from Google, since addObserver() covers only reads made before they did.
  #authorizeObservation(
      description: ObservationDescription & {subresources: string[]}): Promise<void> {
    return this.#approvalQueue.authorizeObservation(description);
  }

  async getCapabilities(): Promise<GoogleCalendarCapabilities> {
    return {availabilityMode: this.#availabilityMode, access: "write"};
  }

  async getCalendar(): Promise<GoogleCalendarInfo> {
    let calendar = await this.#api.getCalendar(this.#calendarId);
    await this.#authorizeObservation({
      title: "Read Google Calendar metadata",
      description: `Read metadata for Google Calendar ${calendar.summary} (${calendar.id}).`,
      subresources: [calendarSubresourceId(this.#calendarId, "events")],
    });
    return calendar;
  }

  async listEvents(opts: CalendarListEventsOptions): Promise<CalendarEvent[]> {
    validateCalendarTimeWindow(opts.timeMin, opts.timeMax, 366);
    // How many requests each bearer made that Google didn't refuse it for, so its answers are
    // recorded only for the credentials that gave them. A retry after a 401 names the bearer
    // refused, and one after a 403 follows the last bearer handed out, as pages are fetched one at
    // a time: either answered nothing for that request.
    let served = new Map<string, number>();
    let last: string | undefined;
    let api = new GoogleCalendarApi(async request => {
      let refused = request?.staleToken ?? (request?.reloadStored ? last : undefined);
      if (refused !== undefined) served.set(refused, (served.get(refused) ?? 1) - 1);
      last = await this.#getToken(request);
      served.set(last, (served.get(last) ?? 0) + 1);
      return last;
    });
    let startedAt = Date.now();
    let {events: listed, sharing} = await api.listEvents(this.#calendarId, opts);
    let events = applyPendingCalendarActions(listed, this.#pendingActions.list(), opts);
    // Even an empty window reveals something about the calendar, so every listing reports it. What
    // pending actions add or change is their callers' own input, which reports nothing.
    let subresources = eventsReadSubresources(this.#calendarId, sharing);
    // A listing leaves cancelled events out, so each event it shows shared is just what verifying it
    // would ask the connected account, and one bearer answered for them all. Only a warmup: a failure
    // to record them leaves verification to ask.
    let shared = subresources.filter(subresource => parseCalendarSubresource(subresource).kind === "event");
    let bearers = [...served].filter(([, requests]) => requests > 0);
    if (shared.length > 0 && bearers.length === 1) {
      try {
        await this.#recordSharedEvents(shared, bearers[0][0], startedAt);
      } catch (error) {
        logger.warn("could not record a Calendar listing's shared events", {
          event: "google.calendar.shared_events.record_failed",
          error,
        });
      }
    }

    await this.#authorizeObservation({
      title: "List Google Calendar events",
      description:
          `List ${events.length} event(s) on calendar ${this.#calendarId} from ` +
          `${opts.timeMin.toISOString()} to ${opts.timeMax.toISOString()}.` +
          (opts.includeDescriptions ? " Event descriptions are included." : ""),
      subresources,
    });

    return events;
  }

  async checkAvailability(opts: {
    people: string[];
    timeMin: Date;
    timeMax: Date;
    timeZone?: string;
  }): Promise<PersonAvailability[]> {
    validateCalendarTimeWindow(opts.timeMin, opts.timeMax, 90);
    let people = [...new Set(opts.people.map(person => person.trim()).filter(Boolean))];
    if (people.length === 0) throw new Error("At least one person or calendar is required.");
    if (people.includes("primary")) {
      throw new Error(
        "Availability checks must use a stable calendar ID or email address, not the " +
        "account-relative \"primary\" alias.");
    }

    if (this.#availabilityMode === "thisCalendar" && people.some(id => id !== this.#calendarId)) {
      throw new Error(
          "This connection only allows availability for the bound calendar. Reconnect with " +
          "\"All calendars visible to me\" to check other calendars' availability.");
    }

    let availability = await this.#api.freeBusy({...opts, people});
    // The calendars whose free/busy this reveals, bound or not, each once since `people` is
    // deduplicated: not a failed lookup, which returns none.
    let subresources = availability
        .filter(result => !result.error)
        .map(result => freeBusySubresourceId(result.email));

    await this.#authorizeObservation({
      title: "Check Google Calendar availability",
      description:
          `Check free/busy availability for ${summarizePeople(people)} from ` +
          `${opts.timeMin.toISOString()} to ${opts.timeMax.toISOString()}. ` +
          "Only busy time blocks are returned; event details are not read.",
      subresources,
    });

    return availability;
  }

  async createEvent(
    event: CalendarEventDraft,
    opts?: { sendUpdates?: CalendarSendUpdates },
  ): Promise<void> {
    if (!event.title.trim()) throw new Error("Event title is required.");
    validateEventTimes(event.start, event.end);
    if (event.colorId !== undefined) validateColorId(event.colorId);
    await this.#requireWriteRole();
    let sendUpdates = opts?.sendUpdates ?? "all";
    await this.#submit({
      type: "createEvent",
      calendarId: this.#calendarId,
      submittedAt: Date.now(),
      sendUpdates,
      event,
    }, {
      title: `Create calendar event: ${event.title}`,
      // The JSON is the event exactly as it will be created, so the title, times, description,
      // location, attendee names and reminders are all there to read. None of them sits in the
      // prose, where agent text could open Markdown or HTML structure.
      ...buildDescription(
        `Create an event on calendar ${codeSpan(this.#calendarId)}.`)
        .inline("Calendar ID", this.#calendarId)
        .inline("Send updates", sendUpdates)
        .json("Event", event)
        .finish(),
      implementsRevert: true,
      ...createEventVerdict(event),
    });
  }

  async updateEvent(
    eventId: string,
    patch: CalendarEventPatch,
    opts?: { sendUpdates?: CalendarSendUpdates },
  ): Promise<void> {
    if (!eventId.trim()) throw new Error("eventId is required.");
    if (Object.keys(patch).length === 0) throw new Error("patch must change at least one field.");
    let calendar = await this.#requireWriteRole();
    // Read for the verdict, which turns on who is on the event, and for the side of a start/end
    // pair the patch leaves alone. Both reach whoever sees the action or this call's error, so the
    // read is authorized as what it showed of the event; pending changes to it are caller input.
    let current = await this.#api.getEvent(this.#calendarId, eventId, calendar);
    let pending = this.#pendingActions.list();
    await this.#authorizeObservation({
      title: "Check Google Calendar event",
      description: `Check event ${eventId} on calendar ${this.#calendarId} before changing it.`,
      subresources: eventsReadSubresources(this.#calendarId, [[eventId, current.sharing]]),
    });
    if (patch.start !== undefined || patch.end !== undefined) {
      validateEventTimes(patch.start ?? current.start, patch.end ?? current.end);
    }
    if (patch.colorId !== undefined) validateColorId(patch.colorId, current);
    let verdict = updateEventVerdict(simulatedCalendarEvent(current, pending), patch);
    let sendUpdates = opts?.sendUpdates ?? "all";
    await this.#submit({
      type: "updateEvent",
      calendarId: this.#calendarId,
      submittedAt: Date.now(),
      sendUpdates,
      eventId,
      patch,
      autoApprovable: verdict.autoApprovable,
      invitation: verdict.actionKind === CALENDAR_INVITATIONS_ACTION,
    }, {
      title: `Update calendar event ${eventId}`,
      ...buildDescription(
        `Update an event on calendar ${codeSpan(this.#calendarId)}.`)
        .inline("Calendar ID", this.#calendarId)
        .inline("Event", eventId)
        .inline("Send updates", sendUpdates)
        .json("Changes", patch)
        .finish(),
      implementsRevert: true,
      ...verdict,
    });
  }

  // Read for the refusal, before anything is queued: Google would refuse the write anyway, but
  // only after someone approved it. Returns the calendar, with the connected account's role.
  async #requireWriteRole(): Promise<GoogleCalendarInfo> {
    let calendar = await this.#api.getCalendar(this.#calendarId);
    if (!hasCalendarWriteRole(calendar)) {
      throw new Error(
        "The connected Google account can only read this calendar, so it can't create or change " +
        "events on it.");
    }
    return calendar;
  }

  async #submit(action: GoogleCalendarAction, description: ActionDescription): Promise<void> {
    let actionId = this.#pendingActions.submit(action);
    try {
      await this.#approvalQueue.submitAction(actionId, description);
    } catch (error) {
      // An auto-approval can apply an action before its submit reply arrives. Its pending record
      // goes only once the overseer has applied or rejected it, and is marked while an apply is
      // under way or has failed, so a lost reply then is no failure: reporting one would invite a
      // repeated write, and dropping the record would take away the retry.
      if (!this.#pendingActions.get(actionId) || this.#pendingActions.isApplying(actionId)) return;
      this.#pendingActions.remove(actionId);
      throw error;
    }
  }
}

const CALENDAR_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

const SEND_UPDATES_LABEL: Record<CalendarSendUpdates, string> = {
  all: "Notifies all guests",
  externalOnly: "Notifies non-Google Calendar guests only",
  none: "No guest notifications",
};

function inclusiveAllDayEnd(date: string): string {
  const ms = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(ms) ? new Date(ms - 86_400_000).toISOString().slice(0, 10) : date;
}

function calendarDateBadge(time: CalendarTime): { month: string; day: string } | undefined {
  if (time.kind === "date") {
    const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(time.date);
    if (!parts) return undefined;
    const month = CALENDAR_MONTHS[Number(parts[2]) - 1];
    return month ? { month, day: String(Number(parts[3])) } : undefined;
  }
  if (!(time.dateTime instanceof Date) || Number.isNaN(time.dateTime.getTime())) return undefined;
  const tz = time.timeZone || "UTC";
  try {
    const parts = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: tz }).formatToParts(time.dateTime);
    const month = parts.find(p => p.type === "month")?.value;
    const day = parts.find(p => p.type === "day")?.value;
    return month && day ? { month, day } : undefined;
  } catch {
    return { month: CALENDAR_MONTHS[time.dateTime.getUTCMonth()] ?? "", day: String(time.dateTime.getUTCDate()) };
  }
}

function formatCalendarPoint(time: CalendarTime): string {
  if (time.kind === "date") return time.date;
  if (!(time.dateTime instanceof Date) || Number.isNaN(time.dateTime.getTime())) return "(invalid date)";
  const tz = time.timeZone || "UTC";
  try {
    // Include year, numeric UTC offset (`shortOffset`), and non-zero seconds so events in
    // different years, during a DST fall-back hour, or with sub-minute bounds stay unambiguous.
    const formatted = new Intl.DateTimeFormat("en-US", {
      weekday: "short", month: "short", day: "numeric", year: "numeric",
      hour: "numeric", minute: "2-digit",
      ...(time.dateTime.getUTCSeconds() !== 0 ? { second: "2-digit" as const } : {}),
      timeZoneName: "shortOffset", timeZone: tz,
    }).format(time.dateTime);
    return `${formatted} (${tz})`;
  } catch {
    return time.dateTime.toISOString();
  }
}

function formatCalendarRange(start: CalendarTime, end: CalendarTime): string {
  if (start.kind === "date" && end.kind === "date") {
    // Google Calendar all-day end dates are exclusive, so subtract one day to display inclusive range.
    const startMs = Date.parse(`${start.date}T00:00:00Z`);
    const endMs = Date.parse(`${end.date}T00:00:00Z`);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs - startMs === 86_400_000) {
      return `All day on ${start.date}`;
    }
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      return `All day ${start.date} to ${inclusiveAllDayEnd(end.date)}`;
    }
    return `All day ${start.date} to ${end.date}`;
  }
  return `${formatCalendarPoint(start)} to ${formatCalendarPoint(end)}`;
}

function calendarCardShell(badge: { month: string; day: string } | undefined, content: SafeHtml): SafeHtml {
  return html`<style>.ev{display:flex;gap:12px;align-items:flex-start;min-width:0;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.cal{flex:none;width:44px;border-radius:10px;overflow:hidden;text-align:center;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.1))}.mo{padding:2px 0;font-size:10px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;background:color-mix(in srgb,var(--color-kumo-info,#2563eb) 16%,transparent);color:var(--color-kumo-info,#2563eb)}.dy{padding:4px 0 5px;font-size:18px;line-height:20px;font-weight:700;font-variant-numeric:tabular-nums}.info{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}.ttl{margin:0;font-size:15px;line-height:20px;font-weight:600;overflow-wrap:anywhere}.meta{margin:0;font-size:13px;line-height:18px;color:var(--text-color-kumo-subtle,#666);overflow-wrap:anywhere}.body{margin:2px 0 0;font-size:13.5px;line-height:19px;white-space:pre-wrap;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}.guests{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}.g{display:inline-flex;align-items:center;max-width:100%;padding:0 7px;min-height:20px;border-radius:999px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08));overflow-wrap:anywhere}</style><div class="ev">${badge ? html`<div class="cal"><div class="mo">${badge.month}</div><div class="dy">${badge.day}</div></div>` : false}<div class="info">${content}</div></div>`;
}

function formatCalendarGuest(attendee: { email: string; displayName?: string; optional?: boolean }): string {
  const base = attendee.displayName ? `${attendee.displayName} (${attendee.email})` : attendee.email;
  return attendee.optional ? `${base} (optional)` : base;
}

function formatCalendarReminders(reminders: ReadonlyArray<{ method: "email" | "popup"; minutes: number }>): string {
  if (reminders.length === 0) return "No reminders";
  return `Reminders: ${reminders.map(r => `${r.method} ${r.minutes}m before`).join(", ")}`;
}

function renderCalendarCreateCard(event: CalendarEventDraft, sendUpdates: CalendarSendUpdates): SafeHtml {
  const badge = calendarDateBadge(event.start);
  const range = formatCalendarRange(event.start, event.end);
  const details: string[] = [];
  if (event.location) details.push(event.location);
  if (event.visibility !== undefined && event.visibility !== "default") {
    details.push(`Visibility: ${event.visibility}`);
  }
  if (event.transparency === "transparent") details.push("Show as: free");
  if (event.reminders !== undefined) details.push(formatCalendarReminders(event.reminders));
  details.push(SEND_UPDATES_LABEL[sendUpdates]);
  const excerpt = event.description ? cardExcerpt(event.description, 320) : "";
  const attendees = event.attendees ?? [];
  return calendarCardShell(badge, html`<p class="ttl">${event.title}</p><p class="meta">${range}</p><p class="meta">${details.join(" - ")}</p>${excerpt ? html`<p class="body">${excerpt}</p>` : false}${attendees.length ? html`<div class="guests">${attendees.map(a => html`<span class="g">${formatCalendarGuest(a)}</span>`)}</div>` : false}`);
}

function renderCalendarPatchCard(
  eventId: string, sendUpdates: CalendarSendUpdates, patch: CalendarEventPatch,
): SafeHtml {
  const badge = patch.start ? calendarDateBadge(patch.start) : undefined;
  const timeLine = patch.start && patch.end
    ? formatCalendarRange(patch.start, patch.end)
    : patch.start
      ? `Starts ${formatCalendarPoint(patch.start)}`
      : patch.end
        ? (patch.end.kind === "date"
          ? `Ends ${inclusiveAllDayEnd(patch.end.date)} (all day)`
          : `Ends ${formatCalendarPoint(patch.end)}`)
        : undefined;
  const details: string[] = [];
  if (patch.location !== undefined) details.push(patch.location ? `Location: ${patch.location}` : "Location cleared");
  if (patch.description === "") details.push("Description cleared");
  if (patch.colorId !== undefined) details.push(patch.colorId === null ? "Color reset to calendar default" : `Color: ${patch.colorId}`);
  if (patch.visibility !== undefined) details.push(`Visibility: ${patch.visibility}`);
  if (patch.transparency !== undefined) details.push(`Show as: ${patch.transparency === "transparent" ? "free" : "busy"}`);
  details.push(SEND_UPDATES_LABEL[sendUpdates]);
  const excerpt = patch.description !== undefined && patch.description !== "" ? cardExcerpt(patch.description, 320) : "";
  return calendarCardShell(badge, html`<p class="ttl">${patch.title ?? `Event ${eventId}`}</p>${timeLine ? html`<p class="meta">${timeLine}</p>` : false}<p class="meta">${details.join(" - ")}</p>${excerpt ? html`<p class="body">${excerpt}</p>` : false}${patch.attendees !== undefined ? (patch.attendees.length ? html`<p class="meta">Replace guest list with</p><div class="guests">${patch.attendees.map(a => html`<span class="g">${formatCalendarGuest(a)}</span>`)}</div>` : html`<p class="meta">Attendees cleared</p>`) : false}`);
}

/**
 * A read-only connection's session: the reads of the session it wraps and nothing else, so what the
 * agent holds has no way to create or change events.
 */
@validateRpc()
class GoogleCalendarReaderImpl extends RpcTarget implements GoogleCalendarReader {
  #session: GoogleCalendarSessionImpl;

  constructor(session: GoogleCalendarSessionImpl) {
    super();
    this.#session = session;
  }

  [Symbol.dispose](): void {
    this.#session[Symbol.dispose]();
  }

  async getCapabilities(): Promise<GoogleCalendarCapabilities> {
    return {...await this.#session.getCapabilities(), access: "read"};
  }

  getCalendar(): Promise<GoogleCalendarInfo> {
    return this.#session.getCalendar();
  }

  listEvents(opts: CalendarListEventsOptions): Promise<CalendarEvent[]> {
    return this.#session.listEvents(opts);
  }

  checkAvailability(opts: Parameters<GoogleCalendarReader["checkAvailability"]>[0]): Promise<PersonAvailability[]> {
    return this.#session.checkAvailability(opts);
  }
}
