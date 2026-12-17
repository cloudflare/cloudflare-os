import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CalendarEventDraft } from "../../src/calendar-types";
import { TEST_CALENDAR_ID } from "../calendar-hooks";

type GoogleEvent = {
  id: string;
  summary: string;
  start: { dateTime: string };
  end: { dateTime: string };
  attendees?: { email: string; self?: boolean }[];
  visibility?: string;
  eventType?: string;
  organizer?: { email: string; self?: boolean };
  etag?: string;
};

/**
 * A Google Calendar API fake holding the bound calendar's events. Each read reports the event's
 * version as its etag, and a PATCH carrying a stale If-Match fails with 412 as Google's does.
 */
class CalendarModel {
  readonly events = new Map<string, GoogleEvent>();
  readonly patches: { eventId: string; body: unknown }[] = [];
  readonly created: unknown[] = [];
  readonly versions = new Map<string, number>();
  /** Runs after each GET, to change an event between the gatekeeper's read and its write. */
  afterRead?: (event: GoogleEvent) => void;
  /** Refuses every creation, as Google does a request it rejects. */
  failCreates = false;
  /** Serves events without an etag, which Google's API does not promise to send. */
  omitEtags = false;
  /** The connected account's role on the calendar. */
  role = "owner";

  /** Changes an event the way a collaborator editing it in Google would, giving it a new etag. */
  edit(id: string, change: Partial<GoogleEvent>): void {
    Object.assign(this.events.get(id)!, change);
    this.versions.set(id, (this.versions.get(id) ?? 0) + 1);
  }

  add(id: string, extra: Partial<GoogleEvent> = {}): void {
    this.events.set(id, {
      id,
      summary: "Focus",
      start: { dateTime: "2026-01-05T09:00:00Z" },
      end: { dateTime: "2026-01-05T10:00:00Z" },
      organizer: { email: TEST_CALENDAR_ID, self: true },
      ...extra,
    });
  }

  install(): void {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      let request = new Request(input, init);
      let url = new URL(request.url);
      if (url.pathname === `/calendar/v3/users/me/calendarList/${encodeURIComponent(TEST_CALENDAR_ID)}`) {
        return Response.json({ id: TEST_CALENDAR_ID, summary: "Team", accessRole: this.role });
      }
      let prefix = `/calendar/v3/calendars/${encodeURIComponent(TEST_CALENDAR_ID)}/events/`;
      if (request.method === "POST" && `${url.pathname}/` === prefix) {
        if (this.failCreates) return new Response("Bad Request", { status: 400 });
        let body = await request.json();
        this.created.push(body);
        return Response.json({ ...body as object, id: `created-${this.created.length}` });
      }
      if (!url.pathname.startsWith(prefix)) throw new Error(`Unexpected request: ${request.url}`);
      let eventId = decodeURIComponent(url.pathname.slice(prefix.length));
      let event = this.events.get(eventId);
      if (!event) return new Response("Not Found", { status: 404 });
      let etag = () => `"${this.versions.get(eventId) ?? 0}"`;
      if (request.method === "PATCH") {
        let ifMatch = request.headers.get("If-Match");
        if (ifMatch !== null && ifMatch !== etag()) {
          return new Response("Precondition Failed", { status: 412 });
        }
        let body = await request.json<Partial<GoogleEvent>>();
        this.patches.push({ eventId, body });
        this.edit(eventId, body);
        return Response.json({ ...event, etag: etag() });
      }
      let read = this.omitEtags ? { ...event } : { ...event, etag: etag() };
      this.afterRead?.(event);
      return Response.json(read);
    }));
  }
}

const draft: CalendarEventDraft = {
  title: "Focus",
  start: { kind: "dateTime", dateTime: new Date("2026-01-05T09:00:00Z") },
  end: { kind: "dateTime", dateTime: new Date("2026-01-05T10:00:00Z") },
};

const OWN_EVENT = { tag: "calendar-events", label: "Add and change calendar events" };
const INVITATION = { tag: "calendar-invitations", label: "Send event invitations and updates" };

function hooks() {
  return env.CALENDAR_TEST_HOOKS.getByName("hooks");
}

// Every proposal reads the account's role, so even a test that never applies needs Google.
beforeEach(() => new CalendarModel().install());

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Google Calendar auto-approval", () => {
  it("reports both kinds, which a user enables separately", async () => {
    expect(await hooks().autoApprovable("kinds")).toEqual([OWN_EVENT, INVITATION]);
  });

  it("lets creating an event with nobody on it be auto-approved", async () => {
    let call = await hooks().createEvent("create-own", draft);
    expect(call.action).toMatchObject({ actionKind: OWN_EVENT, autoApprovable: true });
  });

  it("holds creating a public event", async () => {
    let call = await hooks().createEvent("create-public", { ...draft, visibility: "public" });
    expect(call.action).toMatchObject({ actionKind: OWN_EVENT, autoApprovable: false });
  });

  it("lets creating a meeting be auto-approved as an invitation, whatever sendUpdates is", async () => {
    let call = await hooks().createEvent(
      "create-meeting", { ...draft, attendees: [{ email: "guest@example.com" }] });
    expect(call.action).toMatchObject({ actionKind: INVITATION, autoApprovable: true });
    let quiet = await hooks().createEvent(
      "create-meeting-quiet", { ...draft, attendees: [{ email: "guest@example.com" }] }, { sendUpdates: "none" });
    expect(quiet.action).toMatchObject({ actionKind: INVITATION, autoApprovable: true });
  });

  it("holds creating a public meeting", async () => {
    let call = await hooks().createEvent(
      "create-public-meeting", { ...draft, attendees: [{ email: "guest@example.com" }], visibility: "public" });
    expect(call.action).toMatchObject({ actionKind: INVITATION, autoApprovable: false });
  });

  it("reports a create applied before its submit reply was lost as submitted", async () => {
    let calendar = new CalendarModel();
    calendar.install();
    let call = await hooks().createEventLosingReply("create-lost-reply", draft);
    expect(call.error).toBeUndefined();
    expect(calendar.created).toHaveLength(1);
  });

  it("reports a create whose apply failed before its submit reply was lost as submitted", async () => {
    let calendar = new CalendarModel();
    calendar.failCreates = true;
    calendar.install();
    let call = await hooks().createEventLosingReply("create-failed-lost-reply", draft);
    expect(call.error).toBeUndefined();
    expect(calendar.created).toHaveLength(0);
  });

  it("reports an update applied before its submit reply was lost as submitted", async () => {
    let calendar = new CalendarModel();
    calendar.add("own");
    calendar.install();
    let call = await hooks().updateEventLosingReply("update-lost-reply", "own", { title: "Deep work" });
    expect(call.error).toBeUndefined();
    expect(calendar.patches).toHaveLength(1);
  });

  it("judges an update by who is on the event in Google", async () => {
    let calendar = new CalendarModel();
    calendar.add("own");
    calendar.add("meeting", {
      attendees: [{ email: TEST_CALENDAR_ID, self: true }, { email: "guest@example.com" }],
    });
    calendar.add("away", { eventType: "outOfOffice" });
    calendar.add("private", { visibility: "private" });
    calendar.install();

    expect((await hooks().updateEvent("update", "own", { title: "Deep work" })).action)
      .toMatchObject({ actionKind: OWN_EVENT, autoApprovable: true });
    expect((await hooks().updateEvent("update", "meeting", { title: "Moved" })).action)
      .toMatchObject({ actionKind: INVITATION, autoApprovable: true });
    expect((await hooks().updateEvent(
      "update", "own", { attendees: [{ email: "guest@example.com" }] })).action)
      .toMatchObject({ actionKind: INVITATION, autoApprovable: true });
    expect((await hooks().updateEvent("update", "meeting", { visibility: "public" })).action)
      .toMatchObject({ actionKind: INVITATION, autoApprovable: false });
    expect((await hooks().updateEvent("update", "away", { title: "Away" })).action)
      .toMatchObject({ actionKind: OWN_EVENT, autoApprovable: false });
    expect((await hooks().updateEvent("update", "private", { visibility: "default" })).action)
      .toMatchObject({ actionKind: OWN_EVENT, autoApprovable: false });
  });

  it("judges an update queued behind one that adds guests as reaching them", async () => {
    let calendar = new CalendarModel();
    calendar.add("own");
    calendar.install();

    let invite = await hooks().updateEvent(
      "queued", "own", { attendees: [{ email: "guest@example.com" }] });
    expect(invite.action).toMatchObject({ actionKind: INVITATION });
    let move = await hooks().updateEvent("queued", "own", { title: "Moved" });
    expect(move.action).toMatchObject({ actionKind: INVITATION });
  });

  it("refuses an auto-approvable update once the event has gained guests", async () => {
    let calendar = new CalendarModel();
    calendar.add("own");
    calendar.install();

    let call = await hooks().updateEvent("recheck", "own", { title: "Deep work" });
    expect(call.action).toMatchObject({ autoApprovable: true });
    calendar.events.get("own")!.attendees = [{ email: "guest@example.com" }];

    expect(await hooks().applyAction("recheck", call.actionId!))
      .toMatch(/who is on it has changed.*This attempt changed nothing/);
    expect(calendar.patches).toEqual([]);
  });

  it("refuses an auto-approvable update of an event Google sends without an etag", async () => {
    let calendar = new CalendarModel();
    calendar.add("own");
    calendar.install();

    let call = await hooks().updateEvent("no-etag", "own", { title: "Deep work" });
    expect(call.action).toMatchObject({ autoApprovable: true });
    calendar.omitEtags = true;

    expect(await hooks().applyAction("no-etag", call.actionId!))
      .toMatch(/without the version tag.*This attempt changed nothing/);
    expect(calendar.patches).toEqual([]);
  });

  it("refuses an auto-approvable update that would now widen visibility", async () => {
    let calendar = new CalendarModel();
    calendar.add("own");
    calendar.install();

    let call = await hooks().updateEvent("recheck-visibility", "own", { visibility: "default" });
    expect(call.action).toMatchObject({ autoApprovable: true });
    calendar.events.get("own")!.visibility = "private";

    expect(await hooks().applyAction("recheck-visibility", call.actionId!))
      .toMatch(/widen who can see it/);
    expect(calendar.patches).toEqual([]);
  });

  it("refuses an auto-approvable update when guests are added between its read and its write", async () => {
    let calendar = new CalendarModel();
    calendar.add("own");
    calendar.install();

    let call = await hooks().updateEvent("race", "own", { title: "Deep work" });
    expect(call.action).toMatchObject({ autoApprovable: true });
    calendar.afterRead = () => calendar.edit("own", { attendees: [{ email: "guest@example.com" }] });

    expect(await hooks().applyAction("race", call.actionId!))
      .toMatch(/who is on it has changed.*This attempt changed nothing/);
    expect(calendar.patches).toEqual([]);
  });

  it("refuses an auto-approvable invitation once the event has no other guests", async () => {
    let calendar = new CalendarModel();
    calendar.add("meeting", { attendees: [{ email: "guest@example.com" }] });
    calendar.install();

    let call = await hooks().updateEvent("recheck-invitation", "meeting", { title: "Moved" });
    expect(call.action).toMatchObject({ actionKind: INVITATION, autoApprovable: true });
    calendar.edit("meeting", { attendees: [] });

    expect(await hooks().applyAction("recheck-invitation", call.actionId!))
      .toMatch(/who is on it has changed.*This attempt changed nothing/);
    expect(calendar.patches).toEqual([]);
  });

  it("applies an auto-approvable invitation while the event still has guests", async () => {
    let calendar = new CalendarModel();
    calendar.add("meeting", { attendees: [{ email: "guest@example.com" }] });
    calendar.install();

    let call = await hooks().updateEvent("apply-invitation", "meeting", { title: "Moved" });
    expect(call.action).toMatchObject({ actionKind: INVITATION, autoApprovable: true });
    calendar.edit("meeting", { attendees: [{ email: "guest@example.com" }, { email: "other@example.com" }] });
    expect(await hooks().applyAction("apply-invitation", call.actionId!)).toBeNull();
    expect(calendar.patches).toEqual([{ eventId: "meeting", body: { summary: "Moved" } }]);
  });

  it("applies an auto-approvable update while the event is still the calendar's own", async () => {
    let calendar = new CalendarModel();
    calendar.add("own");
    calendar.install();

    let call = await hooks().updateEvent("apply-own", "own", { title: "Deep work" });
    expect(await hooks().applyAction("apply-own", call.actionId!)).toBeNull();
    expect(calendar.patches).toEqual([{ eventId: "own", body: { summary: "Deep work" } }]);
  });

  it("reports success, without writing again, when an apply that ran is delivered again", async () => {
    let calendar = new CalendarModel();
    calendar.add("own");
    calendar.install();

    let call = await hooks().updateEvent("redeliver", "own", { title: "Deep work" });
    expect(await hooks().applyAction("redeliver", call.actionId!)).toBeNull();
    expect(await hooks().applyAction("redeliver", call.actionId!)).toBeNull();
    expect(calendar.patches).toHaveLength(1);
  });

  it("applies an update held for a person without judging it again", async () => {
    let calendar = new CalendarModel();
    calendar.add("meeting", { attendees: [{ email: "guest@example.com" }] });
    calendar.install();

    let call = await hooks().updateEvent("apply-meeting", "meeting", { visibility: "public" });
    expect(call.action).toMatchObject({ autoApprovable: false });
    calendar.edit("meeting", { attendees: [] });
    expect(await hooks().applyAction("apply-meeting", call.actionId!)).toBeNull();
    expect(calendar.patches).toEqual([{ eventId: "meeting", body: { visibility: "public" } }]);
  });
});

describe("Google Calendar on a calendar the account can only read", () => {
  it("refuses creating or changing an event before anything is queued", async () => {
    let calendar = new CalendarModel();
    calendar.role = "reader";
    calendar.add("own");
    calendar.install();

    for (let call of [
      await hooks().createEvent("read-only", draft),
      await hooks().updateEvent("read-only", "own", { title: "Moved" }),
      // Known before Google is asked for an event it might not have.
      await hooks().updateEvent("read-only", "missing", { title: "Moved" }),
    ]) {
      expect(call).toEqual({ error: expect.stringMatching(/can only read this calendar/) });
    }
  });

  it("renders native calendar cards on demand via renderActionCard without storing HTML on ActionDescription", async () => {
    let calendar = new CalendarModel();
    calendar.add("secret-meeting", {
      summary: "Confidential M&A Review",
      attendees: [{ email: "ceo@example.com" }],
    });
    calendar.install();

    let created = await hooks().createEvent("card-create", {
      ...draft,
      title: "Design <sync>",
      location: "Google Meet",
      visibility: "public",
      reminders: [],
      start: { kind: "dateTime", dateTime: new Date("2026-11-01T05:30:15Z"), timeZone: "America/New_York" },
      end: { kind: "dateTime", dateTime: new Date("2026-11-01T06:30:45Z"), timeZone: "America/New_York" },
      attendees: [
        { email: "ada@example.com", displayName: "Ada" },
        { email: "lin@example.com", optional: true },
      ],
    });
    expect("cardHtml" in (created.action ?? {})).toBe(false);
    let createdCard = await hooks().renderActionCard("card-create", created.actionId!, created.action!);
    expect(createdCard).toContain("Design &lt;sync&gt;");
    expect(createdCard).toContain("Google Meet");
    expect(createdCard).toContain("Visibility: public");
    expect(createdCard).toContain("2026");
    expect(createdCard).toContain(":15");
    expect(createdCard).toContain(":45");
    expect(createdCard).toContain("GMT-4");
    expect(createdCard).toContain("GMT-5");
    expect(createdCard).toContain("No reminders");
    expect(createdCard).toContain("Ada (ada@example.com)");
    expect(createdCard).toContain("lin@example.com (optional)");

    // Patch card must never copy observed unpatched fields from `current`, and a non-empty
    // attendee patch explicitly labels that Google PATCH replaces the full guest list.
    let updated = await hooks().updateEvent("card-update", "secret-meeting", {
      location: "Room 4B",
      attendees: [{ email: "grace@example.com", optional: true }],
    });
    let updatedCard = await hooks().renderActionCard("card-update", updated.actionId!, updated.action!);
    expect(updatedCard).toContain("Location: Room 4B");
    expect(updatedCard).toContain("Replace guest list with");
    expect(updatedCard).toContain("grace@example.com (optional)");
    expect(updatedCard).not.toContain("Confidential");
    expect(updatedCard).not.toContain("ceo@example.com");

    // Explicit clears are described, and rejecting clears the pending card.
    let cleared = await hooks().updateEvent("card-clear", "secret-meeting", {
      description: "",
      colorId: null,
    });
    let clearedCard = await hooks().renderActionCard("card-clear", cleared.actionId!, cleared.action!);
    expect(clearedCard).toContain("Description cleared");
    expect(clearedCard).toContain("Color reset to calendar default");

    await hooks().rejectAction("card-clear", cleared.actionId!);
    expect(await hooks().renderActionCard("card-clear", cleared.actionId!, cleared.action!)).toBeNull();
  });
});
