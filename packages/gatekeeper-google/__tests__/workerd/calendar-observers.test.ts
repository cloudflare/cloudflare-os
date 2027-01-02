// Observer behavior of the Google Calendar gatekeeper Durable Object: what each read reports as
// subresources for the Workshop to check, how verifyObserverAccess() answers for them, and what
// addObserver() still enforces itself.

import {runInDurableObject} from "cloudflare:test";
import {afterEach, describe, expect, it, vi} from "vitest";
import {stageCredentials} from "@gadgets/gatekeeper-kit/credential-stage";
import type {GoogleCalendarGatekeeperImplProps, UserAccount} from "../../src/google";
import {expectSixAtOnce, holdGoogle, json, testEnv} from "./connected-account";
import type {TestFacet, TestHooks} from "./worker";

const BOUND = "team@group.calendar.google.com";
const ALICE = "alice@example.com";
const HOLIDAYS = "en.usa#holiday@group.v.calendar.google.com";
const BOB = "bob@example.com";
const BOUND_FREE_BUSY = "calendar/freeBusy/team%40group.calendar.google.com";
const ALICE_FREE_BUSY = "calendar/freeBusy/alice%40example.com";
const HOLIDAYS_FREE_BUSY = "calendar/freeBusy/en.usa%23holiday%40group.v.calendar.google.com";
const BIRTHDAYS = "addressbook#contacts@group.v.calendar.google.com";
const BOUND_CALENDAR = "calendar/calendar/team%40group.calendar.google.com";
const BOUND_EVENTS = "calendar/events/team%40group.calendar.google.com";
const BOUND_OWNER = "calendar/owner/team%40group.calendar.google.com";
const ALICE_CALENDAR = "calendar/calendar/alice%40example.com";
const STANDUP = `${BOUND_CALENDAR}/event/standup`;
const STANDUP_EVENT = `${BOUND_EVENTS}/event/standup`;
const RETRO_EVENT = `${BOUND_EVENTS}/event/retro`;

const timeMin = new Date("2026-11-03T00:00:00Z");
const timeMax = new Date("2026-11-04T00:00:00Z");

/**
 * Google Calendar as each access token sees it. A free/busy answer is `true` for busy times,
 * `false` for Google's `notFound`, or another per-calendar error reason.
 */
type CalendarBackend = {
  freeBusy: Record<string, (calendarId: string) => boolean | string>;
  /** HTTP status a token's free/busy queries fail with. */
  freeBusyStatus: Record<string, number>;
  /** Each token's role on every calendar on its list; absent when none is on it. */
  roles: Record<string, string>;
  /** Each token's role on every calendar shared with it but not on its list. */
  shared: Record<string, string>;
  /** HTTP status a token's calendar lookups fail with. */
  roleStatus: Record<string, number>;
  /** HTTP status a token's event lookups fail with, Google's prose quoting the event. */
  eventStatus: Record<string, number>;
  /** Tokens whose own primary calendar every calendar is. */
  primary?: string[];
  /** The events Google lists on the bound calendar, as a role with private access sees them. */
  events: Array<{
    id: string; summary: string; start: {dateTime: string}; end: {dateTime: string};
    visibility?: string; guestsCanSeeOtherGuests?: boolean; status?: string; recurringEventId?: string;
    eventType?: string;
  }>;
  /** The events each token looked up one at a time. */
  eventLookups: Array<{token: string; eventId: string}>;
  /** The calendars each free/busy query named. */
  queries: Array<{token: string; calendarIds: string[]}>;
  /** The calendars each token looked up its role on. */
  lookups: Array<{token: string; calendarId: string}>;
  /**
   * The status Google refuses each token with: 401 for one revoked before its recorded expiry, 403
   * for one missing a scope the account has since been granted.
   */
  refused?: Record<string, 401 | 403>;
  /** The most events a listing page holds; unset, a listing is one page. */
  pageSize?: number;
  /** Awaited as each listing page is served, which holds the events it was asked for by then. */
  onListPage?: () => void | Promise<void>;
  /** Awaited as each event lookup is served, before its answer. */
  onEventLookup?: () => Promise<void>;
};

/** Seeds an account holding `token`, once: later calls reuse whatever it holds by then. */
async function connectAccount(name: string, token: string): Promise<string> {
  const id = testEnv.UserAccount.idFromName(name);
  await runInDurableObject(testEnv.UserAccount.get(id), (_instance: unknown, state: DurableObjectState) => {
    if (state.storage.kv.get("refreshToken")) return;
    state.storage.kv.put("refreshToken", `${token}-refresh`);
    state.storage.kv.put("accessToken", {token, expires: new Date(Date.now() + 3_600_000)});
  });
  return id.toString();
}

function calendarHarness(
    availabilityMode: GoogleCalendarGatekeeperImplProps["availabilityMode"] = "allVisible",
    marker: Partial<Pick<GoogleCalendarGatekeeperImplProps, "reportsSubresources" | "calendarId" | "readOnly">> = {}) {
  const backend: CalendarBackend = {
    freeBusy: {owner: id => [BOUND, ALICE, HOLIDAYS].includes(id)},
    freeBusyStatus: {},
    roles: {owner: "owner"},
    shared: {},
    roleStatus: {},
    eventStatus: {},
    events: [
      {id: "standup", summary: "Standup", start: {dateTime: "2026-11-03T09:00:00Z"}, end: {dateTime: "2026-11-03T09:15:00Z"}},
      {id: "retro", summary: "Retro", start: {dateTime: "2026-11-03T16:00:00Z"}, end: {dateTime: "2026-11-03T17:00:00Z"}},
    ],
    queries: [],
    lookups: [],
    eventLookups: [],
  };
  // Google shows a role without private access only a private event's time.
  const seen = (event: CalendarBackend["events"][number], role: string) =>
    event.visibility === "private" && !["owner", "writer"].includes(role)
      ? {id: event.id, start: event.start, end: event.end, visibility: event.visibility}
      : event;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const token = new Headers(init.headers).get("Authorization")?.replace(/^Bearer /, "") ?? "";
    // Google refuses every refresh, with prose an observer must never see.
    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
      return json({error: "temporarily_unavailable", error_description: "SECRET_OAUTH_BODY_TEXT"}, 503);
    }
    const refusal = backend.refused?.[token];
    if (refusal) return json({error: {code: refusal}}, refusal);
    if (url.pathname === "/calendar/v3/freeBusy" && init.method === "POST") {
      // Shaped by the gatekeeper's own freeBusy(), the only caller of this endpoint.
      const request: {items: {id: string}[]} = JSON.parse(String(init.body));
      const calendarIds = request.items.map(item => item.id);
      backend.queries.push({token, calendarIds});
      const status = backend.freeBusyStatus[token];
      if (status) return json({error: {code: status}}, status);
      const sees = backend.freeBusy[token] ?? (() => false);
      return json({calendars: Object.fromEntries(calendarIds.map(id => {
        const answer = sees(id);
        return [id, answer === true
          ? {busy: [{start: timeMin.toISOString(), end: timeMax.toISOString()}]}
          : {busy: [], errors: [{domain: "global", reason: answer === false ? "notFound" : answer}]}];
      }))});
    }
    const listed = url.pathname.match(/^\/calendar\/v3\/users\/me\/calendarList\/([^/]+)$/);
    if (listed) {
      const calendarId = decodeURIComponent(listed[1]);
      backend.lookups.push({token, calendarId});
      const status = backend.roleStatus[token];
      if (status) return json({error: {code: status}}, status);
      const role = backend.roles[token];
      return role
        ? json({id: calendarId, summary: "Team", accessRole: role, ...(backend.primary?.includes(token) ? {primary: true} : {})})
        : json({error: {code: 404}}, 404);
    }
    const listing = url.pathname.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events$/);
    const role = backend.roles[token] ?? backend.shared[token];
    if (listing && role) {
      const calendarId = decodeURIComponent(listing[1]);
      const [min, max] = ["timeMin", "timeMax"].map(name => Date.parse(url.searchParams.get(name) ?? ""));
      const items = calendarId === BOUND
        ? backend.events.filter(event => Date.parse(event.end.dateTime) > min && Date.parse(event.start.dateTime) < max)
        : [];
      const start = Number(url.searchParams.get("pageToken") ?? 0);
      const end = backend.pageSize === undefined ? items.length : start + backend.pageSize;
      await backend.onListPage?.();
      return json({
        summary: "Team", accessRole: role, items: items.slice(start, end).map(event => seen(event, role)),
        ...(end < items.length ? {nextPageToken: String(end)} : {}),
      });
    }
    const event = url.pathname.match(/^\/calendar\/v3\/calendars\/[^/]+\/events\/([^/]+)$/);
    if (event) {
      backend.eventLookups.push({token, eventId: decodeURIComponent(event[1])});
      await backend.onEventLookup?.();
    }
    const failure = event && backend.eventStatus[token];
    if (failure) {
      const message = `Event ${decodeURIComponent(event[1])} is unavailable`;
      return json({error: {code: failure, message, errors: [{reason: "backendError", message}]}}, failure);
    }
    const found = event && role && backend.events.find(item => item.id === decodeURIComponent(event[1]));
    if (found) {
      // Only what the request's (flat) partial-response mask asks for, as Google returns.
      const fields = url.searchParams.get("fields")?.split(",");
      const shown = seen(found, role);
      return json(fields ? Object.fromEntries(Object.entries(shown).filter(([key]) => fields.includes(key))) : shown);
    }
    return json({error: {code: 404}}, 404);
  });

  const name = `calendar-test-${crypto.randomUUID()}`;
  const hook = testEnv.TestHooks.get(testEnv.TestHooks.idFromName(name));
  const queueId = `queue-${crypto.randomUUID()}`;
  const facet = connectAccount(name, "owner").then((userObjectId): TestFacet => ({
    gatekeeper: "GoogleCalendarGatekeeperImpl", facetName: `calendar-${name}`,
    props: {userObjectId, calendarId: BOUND, availabilityMode, ...marker} satisfies GoogleCalendarGatekeeperImplProps,
  }));

  return {
    backend,
    session: async () => hook.openCalendarSession(await facet, queueId),
    observations: async () => {
      // Read in the object: what the queue recorded is `unknown` to the stub's types.
      const {observations} = await runInDurableObject(hook, (instance: TestHooks) => instance.readQueue(queueId));
      return observations as Array<Record<string, unknown>>;
    },
    submissions: async () => {
      const {submissions} = await runInDurableObject(hook, (instance: TestHooks) => instance.readQueue(queueId));
      return submissions;
    },
    /** How often every stub of the queue, the gatekeeper's copies included, has been let go. */
    letGo: async () => {
      return (await runInDurableObject(hook, (instance: TestHooks) => instance.readQueue(queueId))).disposals;
    },
    /** Holds the next observation titled `title` in authorization until released. */
    pauseObservation: async (title: string) => {
      await runInDurableObject(hook, (instance: TestHooks) => instance.pauseObservation(queueId, title));
    },
    waitForPausedObservation: () =>
      runInDurableObject(hook, (instance: TestHooks) => instance.waitForPausedObservation(queueId)),
    releasePausedObservation: () =>
      runInDurableObject(hook, (instance: TestHooks) => instance.releasePausedObservation(queueId)),
    /** Denies the next observation titled `title`, once. */
    failNextObservation: async (title: string) => {
      await runInDurableObject(hook, (instance: TestHooks) => instance.failNextObservation(queueId, title));
    },
    autoApprovable: async () => hook.getAutoApprovableActions(await facet),
    describe: async () => hook.describe(await facet),
    /** Admits an observer whose account holds `token`. */
    addObserver: async (observerId: string, token: string) =>
      hook.addObserver(await facet, observerId,
        await connectAccount(`${name}-${token}`, token)),
    /** verifyObserverAccess() for observers named by id, each holding the given token. */
    verify: async (observers: Record<string, string>, subresources: string[]) => {
      const withAccounts = await Promise.all(Object.entries(observers).map(
        async ([observerId, token]) => ({
          id: observerId, userObjectId: await connectAccount(`${name}-${token}`, token),
        })));
      return hook.verifyObserverAccess(await facet, withAccounts, subresources);
    },
    /** The name the binding's own account is connected under. */
    ownerAccount: name,
    /**
     * Reconnects the account holding `token`, the observer's of that name unless `account` names
     * another, to hold `newToken` instead.
     */
    reconnect: async (token: string, newToken: string, account = `${name}-${token}`) => {
      const accountId = testEnv.UserAccount.idFromString(await connectAccount(account, token));
      await runInDurableObject(testEnv.UserAccount.get(accountId),
        async (instance: UserAccount, state: DurableObjectState) => {
          const stageId = stageCredentials(state.storage.kv, {
            refreshToken: `${newToken}-refresh`,
            accessToken: {token: newToken, expires: new Date(Date.now() + 3_600_000)},
            grantedScopes: [], requestedResources: [],
          }, Date.now());
          await instance.commitReconnect(stageId);
        });
    },
    /** What a version that tracked availability itself recorded for a calendar it read. */
    recordLegacyCalendar: async (calendarId: string) =>
      hook.applyStorage(await facet, [{
        kind: "put", key: `observedAvailabilityCalendar:${encodeURIComponent(calendarId)}`, value: "observed",
      }]),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Google Calendar read-only connections", () => {
  it("gives a read-only connection a reader with no way to change events, and nothing to auto-approve", async () => {
    const calendar = calendarHarness("thisCalendar", {readOnly: true});
    using session = await calendar.session();
    const draft = {
      title: "Focus",
      start: {kind: "dateTime" as const, dateTime: new Date("2026-11-03T09:00:00Z")},
      end: {kind: "dateTime" as const, dateTime: new Date("2026-11-03T10:00:00Z")},
    };

    await expect(calendar.describe()).resolves.toMatchObject({
      tsType: "GoogleCalendarReader",
      snippet: expect.stringContaining("This connection can only read the calendar."),
    });
    await expect(Promise.resolve(session.createEvent(draft))).rejects.toThrow(/createEvent/);
    await expect(Promise.resolve(session.updateEvent("standup", {title: "Renamed"}))).rejects.toThrow(/updateEvent/);
    await expect(session.getCapabilities()).resolves.toEqual({availabilityMode: "thisCalendar", access: "read"});
    expect((await session.listEvents({timeMin, timeMax})).map(event => event.title)).toEqual(["Standup", "Retro"]);
    await expect(calendar.autoApprovable()).resolves.toEqual([]);
    await expect(calendar.submissions()).resolves.toEqual([]);
  });

  it("gives a connection that allows changes the session that makes them", async () => {
    const calendar = calendarHarness("thisCalendar");
    using session = await calendar.session();

    await expect(calendar.describe()).resolves.toMatchObject({tsType: "GoogleCalendarSession"});
    await expect(session.getCapabilities()).resolves.toEqual({availabilityMode: "thisCalendar", access: "write"});
    await session.updateEvent("standup", {title: "Renamed"});
    await expect(calendar.submissions()).resolves.toHaveLength(1);
  });

  // Holding the queue keeps the session's holder present in the workspace, and so in the audience
  // every read of the calendar must satisfy.
  it.each([["reader", {readOnly: true}], ["session", {}]] as const)(
    "lets go of the approval queue with the %s", async (_kind, marker) => {
    const calendar = calendarHarness("thisCalendar", marker);
    {
      using session = await calendar.session();
      await session.getCapabilities();
    }
    await vi.waitFor(async () => expect(await calendar.letGo()).toBe(1));
  });
});

describe("Google Calendar subresources", () => {
  it("reports the free/busy of each calendar an availability check read, and nothing for addObserver to track", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.writer = "writer";
    // Admitted before the read and unable to see Alice's free/busy: tracking availability itself,
    // the binding would have excluded this observer from the read.
    await calendar.addObserver("early", "writer");
    using session = await calendar.session();

    const availability = await session.checkAvailability({
      people: [BOUND, ALICE, HOLIDAYS, BOB, ` ${ALICE} `], timeMin, timeMax,
    });

    expect(availability.map(person => [person.email, person.error])).toEqual([
      [BOUND, undefined], [ALICE, undefined], [HOLIDAYS, undefined], [BOB, "notFound"],
    ]);
    const [observation] = await calendar.observations();
    expect(observation.subresources).toEqual([BOUND_FREE_BUSY, ALICE_FREE_BUSY, HOLIDAYS_FREE_BUSY]);
    expect(observation).not.toHaveProperty("excludeObservers");
    // The Workshop checks those calendars now, so admission no longer does.
    await calendar.addObserver("late", "writer");
  });

  it("reports the calendar its metadata came from as every reader sees it, and each shared event", async () => {
    const calendar = calendarHarness();
    using session = await calendar.session();

    // Every events listing shows readers the calendar's name and time zone too.
    await session.getCalendar();
    await session.listEvents({timeMin, timeMax});

    expect((await calendar.observations()).map(observation => observation.subresources))
      .toEqual([[BOUND_EVENTS], [BOUND_EVENTS, STANDUP_EVENT, RETRO_EVENT]]);
  });

  it("refuses a listing whose events the Workshop couldn't take one by one, recording nothing", async () => {
    const calendar = calendarHarness();
    // Google allows event IDs up to 1,024 characters.
    calendar.backend.events = Array.from({length: 500}, (_, index) => ({
      ...calendar.backend.events[0], id: `${index}`.padStart(1024, "a"),
    }));
    using session = await calendar.session();

    await expect(Promise.resolve(session.listEvents({timeMin, timeMax}))).rejects.toThrow(/Narrow timeMin/);
    expect(await calendar.observations()).toEqual([]);
  });

  it("reports each shared event by itself, an untitled one too", async () => {
    const calendar = calendarHarness();
    // Google hides it from readers entirely once it is made private and marked free.
    calendar.backend.events[1].summary = "";
    using session = await calendar.session();

    await session.listEvents({timeMin, timeMax});

    expect((await calendar.observations()).map(observation => observation.subresources))
      .toEqual([[BOUND_EVENTS, STANDUP_EVENT, RETRO_EVENT]]);
  });

  it.each([
    ["a private event", {visibility: "private"}],
    ["an event whose guest list its organizer hid", {guestsCanSeeOtherGuests: false}],
    // Google hides some private events from readers entirely, one marked free among them.
    ["an untitled private event", {visibility: "private", summary: ""}],
  ])("reports the calendar for %s shown in full", async (_, hidden) => {
    const calendar = calendarHarness();
    Object.assign(calendar.backend.events[0], hidden);
    using session = await calendar.session();

    await session.listEvents({timeMin, timeMax});

    expect((await calendar.observations()).map(observation => observation.subresources))
      .toEqual([[BOUND_CALENDAR]]);
  });

  it("reports what Gmail added as its owner's alone, which no collaborator passes", async () => {
    const calendar = calendarHarness();
    calendar.backend.events[0].eventType = "fromGmail";
    calendar.backend.roles.assistant = "owner";
    calendar.backend.roles.self = "owner";
    calendar.backend.primary = ["self"];
    using session = await calendar.session();

    await session.listEvents({timeMin, timeMax});

    expect((await calendar.observations()).map(observation => observation.subresources)).toEqual([[BOUND_OWNER]]);
    // Google shows "Only me" events, its default for Gmail's, to no one but the calendar's own account,
    // and no observer can be shown to be it: a primary calendar's ID, an address, can pass to a new
    // account once the old one is deleted.
    await expect(calendar.verify({assistant: "assistant", self: "self"}, [BOUND_OWNER]))
      .resolves.toEqual({allowedObserverIds: []});
    expect(calendar.backend.eventLookups).toEqual([]);
  });

  it.each(["reader", "writerWithoutPrivateAccess"])(
    "reports what a %s sees as any reader would: metadata, a private event's time, and shared events", async role => {
      const calendar = calendarHarness();
      calendar.backend.roles.owner = role;
      calendar.backend.events[0].visibility = "private";
      using session = await calendar.session();

      await session.getCalendar();
      await session.listEvents({timeMin, timeMax});

      expect((await calendar.observations()).map(observation => observation.subresources))
        .toEqual([[BOUND_EVENTS], [BOUND_EVENTS, RETRO_EVENT]]);
    });

  it("reports a listing showing no event as every reader sees it, drafts included", async () => {
    const calendar = calendarHarness();
    const at = (hour: number) => ({kind: "dateTime" as const, dateTime: new Date(Date.UTC(2026, 10, 4, hour))});
    using session = await calendar.session();
    await session.createEvent({title: "Planning", start: at(12), end: at(13)});

    const drafted = await session.listEvents({timeMin: timeMax, timeMax: new Date("2026-11-05T00:00:00Z")});
    await session.listEvents({timeMin: new Date("2026-11-05T00:00:00Z"), timeMax: new Date("2026-11-06T00:00:00Z")});
    await session.checkAvailability({people: [BOB], timeMin, timeMax});

    expect(drafted.map(event => [event.title, event.pending === true])).toEqual([["Planning", true]]);
    // A failed availability lookup reports nothing.
    expect((await calendar.observations()).map(observation => observation.subresources))
      .toEqual([[BOUND_EVENTS], [BOUND_EVENTS], []]);
  });

  it("reports what Google showed of the events a pending change moves out, and nothing of the draft in their place", async () => {
    const calendar = calendarHarness();
    using session = await calendar.session();
    await session.updateEvent("standup", {
      start: {kind: "dateTime", dateTime: new Date("2026-11-04T09:00:00Z")},
      end: {kind: "dateTime", dateTime: new Date("2026-11-04T09:15:00Z")},
    });
    await session.createEvent({
      title: "Planning",
      start: {kind: "dateTime", dateTime: new Date("2026-11-03T12:00:00Z")},
      end: {kind: "dateTime", dateTime: new Date("2026-11-03T13:00:00Z")},
    });

    const listed = await session.listEvents({timeMin, timeMax});

    expect(listed.map(event => [event.title, event.pending === true])).toEqual([["Planning", true], ["Retro", false]]);
    expect((await calendar.observations()).map(observation => observation.subresources))
      .toEqual([[BOUND_EVENTS, STANDUP_EVENT], [BOUND_EVENTS, STANDUP_EVENT, RETRO_EVENT]]);
  });

  it("reports the event a change is judged by, before any validation reveals it", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.owner = "writerWithoutPrivateAccess";
    calendar.backend.events[1].visibility = "private";
    using session = await calendar.session();

    // The end it keeps from the event is what makes this start invalid.
    const start = {kind: "dateTime" as const, dateTime: new Date("2026-11-03T10:00:00Z")};
    await expect(Promise.resolve(session.updateEvent("standup", {start}))).rejects.toThrow(/end must be after start/);
    await session.updateEvent("standup", {title: "Daily standup"});
    // The private retro shows only its time; the standup's pending change is the caller's own.
    await session.updateEvent("retro", {title: "Retrospective"});
    await session.updateEvent("standup", {location: "Room 4"});

    expect((await calendar.observations()).map(observation => observation.subresources))
      .toEqual([[BOUND_EVENTS, STANDUP_EVENT], [BOUND_EVENTS, STANDUP_EVENT], [BOUND_EVENTS], [BOUND_EVENTS, STANDUP_EVENT]]);
  });

  it("queues no change when the observation of the event it is judged by is denied", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.owner = "writer";
    calendar.backend.events[1].visibility = "private";
    using session = await calendar.session();

    await calendar.failNextObservation("Check Google Calendar event");
    await expect(Promise.resolve(session.updateEvent("retro", {title: "Retrospective"})))
      .rejects.toThrow(/denied by the test/);
    await expect(calendar.submissions()).resolves.toEqual([]);
  });

  it("reports the bound calendar's free/busy on a binding limited to it", async () => {
    const calendar = calendarHarness("thisCalendar");
    using session = await calendar.session();

    await session.checkAvailability({people: [BOUND], timeMin, timeMax});

    expect((await calendar.observations()).map(observation => observation.subresources))
      .toEqual([[BOUND_FREE_BUSY]]);
  });

  it("refuses another calendar's availability on a binding limited to its own, asking Google nothing", async () => {
    const calendar = calendarHarness("thisCalendar");
    using session = await calendar.session();

    await expect(Promise.resolve(session.checkAvailability({people: [BOUND, ALICE], timeMin, timeMax})))
      .rejects.toThrow(/only allows availability for the bound calendar/);
    expect(calendar.backend.queries).toEqual([]);
    expect(await calendar.observations()).toEqual([]);
  });
});

describe("Google Calendar verifyObserverAccess", () => {
  it("allows only observers whose own account sees the free/busy of every calendar", async () => {
    const calendar = calendarHarness();
    calendar.backend.freeBusy.both = id => id === ALICE || id === HOLIDAYS;
    calendar.backend.freeBusy.alice = id => id === ALICE;
    const observers = {both: "both", alice: "alice", nobody: "nobody"};

    await expect(calendar.verify(observers, [ALICE_FREE_BUSY, HOLIDAYS_FREE_BUSY]))
      .resolves.toEqual({allowedObserverIds: ["both"]});
    await expect(calendar.verify(observers, [ALICE_FREE_BUSY]))
      .resolves.toEqual({allowedObserverIds: ["both", "alice"]});
  });

  it("checks every calendar of a large requirement, at most 50 to a Google query", async () => {
    const calendar = calendarHarness();
    const people = Array.from({length: 120}, (_, index) => `person${index}@example.com`);
    calendar.backend.freeBusy.all = () => true;
    calendar.backend.freeBusy.most = id => id !== people.at(-1);

    await expect(calendar.verify(
      {all: "all", most: "most"}, people.map(id => `calendar/freeBusy/${encodeURIComponent(id)}`),
    )).resolves.toEqual({allowedObserverIds: ["all"]});
    const asked = calendar.backend.queries.filter(query => query.token === "most");
    expect(asked.every(query => query.calendarIds.length <= 50)).toBe(true);
    expect(asked.flatMap(query => query.calendarIds).toSorted()).toEqual(people.toSorted());
  });

  it("checks each calendar by the observer's role on it, which must see private event details", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.writer = "writer";
    calendar.backend.roles.limited = "writerWithoutPrivateAccess";
    calendar.backend.roles.reader = "reader";
    const observers = {writer: "writer", limited: "limited", reader: "reader", absent: "absent"};

    await expect(calendar.verify(observers, [BOUND_CALENDAR, ALICE_CALENDAR]))
      .resolves.toEqual({allowedObserverIds: ["writer"]});
    expect(calendar.backend.lookups.filter(lookup => lookup.token === "writer")
      .map(lookup => lookup.calendarId)).toEqual([BOUND, ALICE]);
    expect(calendar.backend.queries).toEqual([]);
  });

  it("checks the observer's role on a calendar shared with them that isn't on their list", async () => {
    const calendar = calendarHarness();
    calendar.backend.shared.writer = "writer";
    calendar.backend.shared.reader = "reader";

    await expect(calendar.verify({writer: "writer", reader: "reader"}, [BOUND_CALENDAR]))
      .resolves.toEqual({allowedObserverIds: ["writer"]});
  });

  it("checks a listing without private details by a reader's role or better", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.limited = "writerWithoutPrivateAccess";
    calendar.backend.roles.reader = "reader";
    calendar.backend.roles.busy = "freeBusyReader";
    calendar.backend.shared.colleague = "reader";
    const observers = {owner: "owner", limited: "limited", reader: "reader", busy: "busy", colleague: "colleague", absent: "absent"};

    await expect(calendar.verify(observers, [BOUND_EVENTS]))
      .resolves.toEqual({allowedObserverIds: ["owner", "limited", "reader", "colleague"]});
    // Answered apart from the same calendar shown with private details.
    await expect(calendar.verify({reader: "reader"}, [BOUND_CALENDAR]))
      .resolves.toEqual({allowedObserverIds: []});
  });

  it("checks a shared event once, with the connected account, and each observer only for reading the calendar", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    calendar.backend.roles.writer = "writer";
    calendar.backend.roles.busy = "freeBusyReader";
    const observers = {reader: "reader", writer: "writer", busy: "busy", absent: "absent"};

    await expect(calendar.verify(observers, [BOUND_EVENTS, RETRO_EVENT]))
      .resolves.toEqual({allowedObserverIds: ["reader", "writer"]});
    await expect(calendar.verify({reader: "reader"}, [RETRO_EVENT]))
      .resolves.toEqual({allowedObserverIds: ["reader"]});
    // Asked of the connected account, once for everyone and both checks.
    expect(calendar.backend.eventLookups).toEqual([{token: "owner", eventId: "retro"}]);
  });

  it("looks up no event a listing just showed shared, verifying that listing while it is authorized", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    using session = await calendar.session();
    await calendar.pauseObservation("List Google Calendar events");

    const listed = session.listEvents({timeMin, timeMax});
    await calendar.waitForPausedObservation();
    try {
      const [listing] = await calendar.observations();
      await expect(calendar.verify({reader: "reader"}, listing.subresources as string[]))
        .resolves.toEqual({allowedObserverIds: ["reader"]});
      expect(calendar.backend.eventLookups).toEqual([]);
    } finally {
      await calendar.releasePausedObservation();
    }
    await listed;
  });

  it("keeps the answers a listing relies on when it fills the account's memory of events", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    const day = 86_400_000;
    const at = (ms: number) => new Date(Date.UTC(2026, 10, 3) + ms);
    const event = (id: string, ms: number) =>
      ({id, summary: id, start: {dateTime: at(ms).toISOString()}, end: {dateTime: at(ms + 1_000).toISOString()}});
    // Four days of 2,500 events fill the 10,000 answers an account keeps.
    calendar.backend.events =
      Array.from({length: 4 * 2500}, (_, i) => event(`e${i}`, Math.floor(i / 2500) * day + (i % 2500) * 30_000));
    using session = await calendar.session();
    for (let d = 0; d < 4; d++) await session.listEvents({timeMin: at(d * day), timeMax: at((d + 1) * day)});
    // Then a listing of the oldest day's first 1,250 events and 1,250 new ones among them.
    calendar.backend.events.push(...Array.from({length: 1250}, (_, i) => event(`n${i}`, i * 30_000 + 15_000)));

    await session.listEvents({timeMin: at(0), timeMax: at(1250 * 30_000)});
    const listing = (await calendar.observations()).at(-1)!;

    await expect(calendar.verify({reader: "reader"}, listing.subresources as string[]))
      .resolves.toEqual({allowedObserverIds: ["reader"]});
    expect(calendar.backend.eventLookups).toEqual([]);
  });

  it("renews an allowed answer from a listing that shows the event still shared", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    using session = await calendar.session();
    vi.useFakeTimers({toFake: ["Date"]});
    const start = Date.now();
    await session.listEvents({timeMin, timeMax});
    vi.setSystemTime(start + 15 * 60_000 - 1);
    await session.listEvents({timeMin, timeMax});
    const [, listing] = await calendar.observations();

    vi.setSystemTime(start + 15 * 60_000);
    await expect(calendar.verify({reader: "reader"}, listing.subresources as string[]))
      .resolves.toEqual({allowedObserverIds: ["reader"]});
    expect(calendar.backend.eventLookups).toEqual([]);
  });

  it("counts a listing's answers from when it began, however long it took", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    using session = await calendar.session();
    // Fake time reaches the account, but the gatekeeper's facet may keep real time: the listing
    // begins at `start` by either clock, and the account records it ten minutes later.
    vi.useFakeTimers({toFake: ["Date"]});
    const start = Date.now();
    calendar.backend.onListPage = () => {
      calendar.backend.onListPage = undefined;
      vi.setSystemTime(start + 10 * 60_000);
    };
    await session.listEvents({timeMin, timeMax});
    const [listing] = await calendar.observations();

    // Made private since, and asked about again once fifteen minutes have passed since it began,
    // though not since it was recorded.
    calendar.backend.events[0] = {...calendar.backend.events[0], visibility: "private"};
    vi.setSystemTime(start + 20 * 60_000);
    await expect(calendar.verify({reader: "reader"}, listing.subresources as string[]))
      .resolves.toEqual({allowedObserverIds: []});
    expect(calendar.backend.eventLookups.map(({eventId}) => eventId)).toContain("standup");
  });

  it("keeps a denial learned while a listing ran over what it showed, though the denial is stale by then", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    using session = await calendar.session();
    const standup = calendar.backend.events[0];
    // Fake time reaches the account, but the gatekeeper's facet may keep real time, so each answer is
    // learned well apart from when the listing begins by either clock.
    vi.useFakeTimers({toFake: ["Date"]});
    const start = Date.now();
    // The listing waits once it has its page, which shows the event shared. Both sides poll, as the
    // gatekeeper serves the page in another object's context.
    const page = {fetched: false, released: false};
    calendar.backend.onListPage = async () => {
      calendar.backend.onListPage = undefined;
      page.fetched = true;
      while (!page.released) await new Promise(resolve => setTimeout(resolve, 1));
    };
    const listed = session.listEvents({timeMin, timeMax});
    await vi.waitFor(() => expect(page.fetched).toBe(true));

    // Made private and checked while it waits, then held longer than a denial is reused for.
    calendar.backend.events[0] = {...standup, visibility: "private"};
    vi.setSystemTime(start + 1_000);
    await expect(calendar.verify({reader: "reader"}, [BOUND_EVENTS, STANDUP_EVENT]))
      .resolves.toEqual({allowedObserverIds: []});
    vi.setSystemTime(start + 1_000 + 15_000);
    page.released = true;
    await listed;
    const [listing] = await calendar.observations();
    expect(listing.subresources).toContain(STANDUP_EVENT);

    await expect(calendar.verify({reader: "reader"}, [BOUND_EVENTS, STANDUP_EVENT]))
      .resolves.toEqual({allowedObserverIds: []});
  });

  it("keeps a fresh denial over a listing, whatever the gatekeeper's clock says of when it began", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    using session = await calendar.session();
    const standup = calendar.backend.events[0];
    // As above, the denial is recorded well before the listing begins by either clock, as it would
    // seem to be by a gatekeeper's clock running ahead of the account's.
    vi.useFakeTimers({toFake: ["Date"]});
    const start = Date.now();
    vi.setSystemTime(start - 1_000);
    calendar.backend.events[0] = {...standup, visibility: "private"};
    await expect(calendar.verify({reader: "reader"}, [BOUND_EVENTS, STANDUP_EVENT]))
      .resolves.toEqual({allowedObserverIds: []});
    // Shown shared again, as by a listing fetched before the event was made private.
    calendar.backend.events[0] = standup;
    vi.setSystemTime(start);

    await session.listEvents({timeMin, timeMax});

    await expect(calendar.verify({reader: "reader"}, [BOUND_EVENTS, STANDUP_EVENT]))
      .resolves.toEqual({allowedObserverIds: []});
  });

  it("reuses no listing answer fetched with a bearer from credentials since replaced", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    calendar.backend.roles.other = "owner";
    using session = await calendar.session();
    // The gatekeeper keeps this bearer through the reconnect, so the listing is still fetched with it.
    await session.getCalendar();
    await calendar.reconnect("owner", "other", calendar.ownerAccount);

    await session.listEvents({timeMin, timeMax});
    const [, listing] = await calendar.observations();

    await expect(calendar.verify({reader: "reader"}, listing.subresources as string[]))
      .resolves.toEqual({allowedObserverIds: ["reader"]});
    expect(calendar.backend.eventLookups.map(({token}) => token)).toEqual(["other", "other"]);
  });

  it("reuses no listing answer once the account is reconnected", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    calendar.backend.roles.other = "owner";
    using session = await calendar.session();

    await session.listEvents({timeMin, timeMax});
    const [listing] = await calendar.observations();
    await calendar.reconnect("owner", "other", calendar.ownerAccount);

    await expect(calendar.verify({reader: "reader"}, listing.subresources as string[]))
      .resolves.toEqual({allowedObserverIds: ["reader"]});
    expect(calendar.backend.eventLookups.map(({token}) => token)).toEqual(["other", "other"]);
  });

  it.each([401, 403] as const)("reuses a listing's answers when a bearer refused with a %i was retried with the account's current one", async status => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    calendar.backend.roles.rotated = "owner";
    using session = await calendar.session();
    // The gatekeeper keeps this bearer, which Google then refuses once the account holds another.
    await session.getCalendar();
    calendar.backend.refused = {owner: status};
    await runInDurableObject(testEnv.UserAccount.get(testEnv.UserAccount.idFromName(calendar.ownerAccount)),
      (_instance: unknown, state: DurableObjectState) => {
        state.storage.kv.put("accessToken", {token: "rotated", expires: new Date(Date.now() + 3_600_000)});
      });

    await session.listEvents({timeMin, timeMax});
    const [, listing] = await calendar.observations();

    await expect(calendar.verify({reader: "reader"}, listing.subresources as string[]))
      .resolves.toEqual({allowedObserverIds: ["reader"]});
    expect(calendar.backend.eventLookups).toEqual([]);
  });

  it.each([401, 403] as const)("reuses no listing answer when a bearer that served a page is then refused with a %i", async status => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    calendar.backend.roles.rotated = "owner";
    using session = await calendar.session();
    await session.getCalendar();
    await runInDurableObject(testEnv.UserAccount.get(testEnv.UserAccount.idFromName(calendar.ownerAccount)),
      (_instance: unknown, state: DurableObjectState) => {
        state.storage.kv.put("accessToken", {token: "rotated", expires: new Date(Date.now() + 3_600_000)});
      });
    // The gatekeeper's kept bearer serves the first page, then Google refuses it.
    calendar.backend.pageSize = 1;
    calendar.backend.onListPage = () => {
      calendar.backend.refused = {owner: status};
    };

    await session.listEvents({timeMin, timeMax});
    const [, listing] = await calendar.observations();

    await expect(calendar.verify({reader: "reader"}, listing.subresources as string[]))
      .resolves.toEqual({allowedObserverIds: ["reader"]});
    expect(calendar.backend.eventLookups.map(({token}) => token)).toEqual(["rotated", "rotated"]);
  });

  it("looks up no event for observers who see private details anyway", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.writer = "writer";

    await expect(calendar.verify({owner: "owner", writer: "writer"}, [BOUND_EVENTS, RETRO_EVENT]))
      .resolves.toEqual({allowedObserverIds: ["owner", "writer"]});
    expect(calendar.backend.eventLookups).toEqual([]);
  });

  it("looks up no event on a calendar some other read already requires in full", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";

    await expect(calendar.verify({reader: "reader"}, [BOUND_CALENDAR, BOUND_EVENTS, RETRO_EVENT]))
      .resolves.toEqual({allowedObserverIds: []});
    expect(calendar.backend.eventLookups).toEqual([]);
  });

  it("looks up no event for observers who can't read the calendar, whatever the events answer", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.busy = "freeBusyReader";

    await expect(calendar.verify({busy: "busy", absent: "absent"}, [BOUND_EVENTS, STANDUP_EVENT, RETRO_EVENT]))
      .resolves.toEqual({allowedObserverIds: []});
    expect(calendar.backend.eventLookups).toEqual([]);
  });

  it("stops looking up a calendar's events once one of them is no longer shared with readers", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    calendar.backend.events[1].visibility = "private";
    const others = Array.from({length: 10}, (_, index) => `e${index}`);
    for (const id of others) calendar.backend.events.push({...calendar.backend.events[0], id});
    // The retro's answer is already known when the rest are asked about.
    await calendar.verify({reader: "reader"}, [BOUND_EVENTS, RETRO_EVENT]);
    calendar.backend.eventLookups.length = 0;

    await expect(calendar.verify({reader: "reader"},
      [BOUND_EVENTS, RETRO_EVENT, ...others.map(id => `${BOUND_EVENTS}/event/${id}`)]))
      .resolves.toEqual({allowedObserverIds: []});
    expect(calendar.backend.eventLookups.length).toBeLessThan(others.length);
  });

  it("lets no collaborator observe the Birthdays calendar, which shows each account its own contacts", async () => {
    const calendar = calendarHarness("thisCalendar", {calendarId: BIRTHDAYS, reportsSubresources: true});
    calendar.backend.roles.reader = "reader";

    await expect(calendar.verify({reader: "reader"}, ["calendar/events/addressbook%23contacts%40group.v.calendar.google.com"]))
      .resolves.toEqual({allowedObserverIds: []});
    await expect(calendar.addObserver("reader", "reader")).rejects.toThrow(/Birthdays/);
  });

  it("lets a reader in on the answers it needs when Google refuses the one it doesn't", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    vi.useFakeTimers({toFake: ["Date"]});
    await expect(calendar.verify({reader: "reader"}, [BOUND_EVENTS, RETRO_EVENT]))
      .resolves.toEqual({allowedObserverIds: ["reader"]});

    // Whether the reader sees private details is asked again first, but only its role as a
    // reader, still recent, decides.
    vi.setSystemTime(Date.now() + 15_000);
    calendar.backend.roleStatus.reader = 403;
    await expect(calendar.verify({reader: "reader"}, [BOUND_EVENTS, RETRO_EVENT]))
      .resolves.toEqual({allowedObserverIds: ["reader"]});
  });

  it.each([
    ["made private", (backend: CalendarBackend) => { backend.events[1].visibility = "private"; }],
    ["had its guest list hidden", (backend: CalendarBackend) => { backend.events[1].guestsCanSeeOtherGuests = false; }],
    // A cancelled event keeps its details where Google can restore it.
    ["been cancelled as a private event", (backend: CalendarBackend) => {
      Object.assign(backend.events[1], {status: "cancelled", visibility: "private"});
    }],
    ["been cancelled as an occurrence of a private series", (backend: CalendarBackend) => {
      Object.assign(backend.events[1], {status: "cancelled", recurringEventId: "series"});
      backend.events.push({...backend.events[1], id: "series", status: undefined, recurringEventId: undefined, visibility: "private"});
    }],
    // Google answers 404 for every event on a calendar the account can no longer read, and for a
    // private event marked free to a role without private access.
    ["dropped out of the connected account's sight", (backend: CalendarBackend) => { delete backend.roles.owner; }],
    ["vanished for a connected account without private access", (backend: CalendarBackend) => {
      backend.roles.owner = "writerWithoutPrivateAccess";
      backend.events.splice(1, 1);
    }],
  ])("lets only those who see private details observe an event that has since %s", async (_, change) => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    calendar.backend.roles.writer = "writer";
    using _session = await calendar.session(); // Bound before the account loses the calendar.
    change(calendar.backend);

    await expect(calendar.verify({reader: "reader", writer: "writer"}, [BOUND_EVENTS, RETRO_EVENT]))
      .resolves.toEqual({allowedObserverIds: ["writer"]});
  });

  it.each([
    ["deleted", (backend: CalendarBackend) => { backend.events.splice(1, 1); }],
    ["been cancelled", (backend: CalendarBackend) => { backend.events[1].status = "cancelled"; }],
  ])("keeps letting readers observe a shared event that has since %s", async (_, change) => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    change(calendar.backend);

    await expect(calendar.verify({reader: "reader"}, [BOUND_EVENTS, RETRO_EVENT]))
      .resolves.toEqual({allowedObserverIds: ["reader"]});
  });

  it("caches each answer of a mixed verification under its own subresource", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.alice = "reader";
    calendar.backend.freeBusy.alice = id => id === ALICE;

    // Alice sees Alice's free/busy, but not the event details on the bound calendar.
    await expect(calendar.verify({alice: "alice"}, [BOUND_CALENDAR, ALICE_FREE_BUSY]))
      .resolves.toEqual({allowedObserverIds: []});
    // Both answers are reused, each for the subresource it answered.
    await expect(calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY]))
      .resolves.toEqual({allowedObserverIds: ["alice"]});
    await expect(calendar.verify({alice: "alice"}, [BOUND_CALENDAR]))
      .resolves.toEqual({allowedObserverIds: []});
    expect(calendar.backend.queries).toHaveLength(1);
    expect(calendar.backend.lookups).toHaveLength(1);
  });

  it("throws when Google refuses an observer's calendar lookup, and asks again next time", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.writer = "writer";
    // A refused lookup (a rate limit, a missing scope) is no answer about the writer's role.
    calendar.backend.roleStatus.writer = 403;

    await expect(calendar.verify({writer: "writer"}, [BOUND_CALENDAR])).rejects.toThrow(/403/);
    delete calendar.backend.roleStatus.writer;
    await expect(calendar.verify({writer: "writer"}, [BOUND_CALENDAR]))
      .resolves.toEqual({allowedObserverIds: ["writer"]});
  });

  it("throws when Google refuses to look up an event, with Google's reason but none of its prose", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    calendar.backend.eventStatus.owner = 500;

    const error = await Promise.resolve(calendar.verify({reader: "reader"}, [BOUND_EVENTS, RETRO_EVENT]))
      .catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/500 \(backendError\)/);
    expect((error as Error).message).not.toContain("retro");
  });

  it("throws only Google's code when the connected account's token can't be refreshed for an event check", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    await calendar.autoApprovable();
    await runInDurableObject(testEnv.UserAccount.get(testEnv.UserAccount.idFromName(calendar.ownerAccount)),
      (_instance: unknown, state: DurableObjectState) => {
        state.storage.kv.put("accessToken", {token: "owner", expires: new Date(Date.now() - 1)});
      });

    const error = await Promise.resolve(calendar.verify({reader: "reader"}, [BOUND_EVENTS, RETRO_EVENT]))
      .catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/temporarily_unavailable/);
    expect((error as Error).message).not.toContain("SECRET_OAUTH_BODY_TEXT");
  });

  it("throws only Google's code when a collaborator's own token can't be refreshed to admit them", async () => {
    const calendar = calendarHarness("thisCalendar", {reportsSubresources: true});
    calendar.backend.roles.reader = "reader";
    await runInDurableObject(testEnv.UserAccount.get(testEnv.UserAccount.idFromName(`${calendar.ownerAccount}-reader`)),
      (_instance: unknown, state: DurableObjectState) => {
        state.storage.kv.put("refreshToken", "reader-refresh");
        state.storage.kv.put("accessToken", {token: "reader", expires: new Date(Date.now() - 1)});
      });

    const error = await Promise.resolve(calendar.addObserver("reader", "reader")).catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/temporarily_unavailable/);
    expect((error as Error).message).not.toContain("SECRET_OAUTH_BODY_TEXT");
  });

  it("throws when the account is reconnected while an event is looked up", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.reader = "reader";
    calendar.backend.roles.owner = "reader";
    calendar.backend.roles.other = "owner";
    // The old account can't see the event; the new one could edit the calendar. Together they would
    // read as an event deleted for good.
    calendar.backend.eventStatus.owner = 404;
    calendar.backend.onEventLookup = async () => {
      calendar.backend.onEventLookup = undefined;
      await calendar.reconnect("owner", "other", calendar.ownerAccount);
    };

    await expect(Promise.resolve(calendar.verify({reader: "reader"}, [BOUND_EVENTS, RETRO_EVENT])))
      .rejects.toThrow(/credentials changed/);
  });

  it.each([
    ["a non-canonical spelling", "calendar/freeBusy/alice@example.com"],
    ["another product's namespace", "gmail/freeBusy/alice%40example.com"],
    ["another Google gatekeeper's subresource", "bigquery/project/proj/dataset/sales"],
    ["no namespace", "freeBusy/alice%40example.com"],
    ["more than one resource", "calendar/freeBusy/alice%40example.com/freeBusy/bob%40example.com"],
    ["an event of the calendar shown with private details", STANDUP],
    ["an event outside a calendar", "calendar/event/standup"],
    ["an unknown kind of calendar resource", "calendar/acl/alice%40example.com"],
  ])("denies everyone for an ID with %s", async (_, subresource) => {
    const calendar = calendarHarness();
    calendar.backend.freeBusy.both = () => true;

    await expect(calendar.verify({both: "both"}, [ALICE_FREE_BUSY, subresource]))
      .rejects.toThrow(/subresource/);
  });

  it("throws rather than denying when an observer's access can't be determined", async () => {
    const calendar = calendarHarness();
    calendar.backend.freeBusy.both = () => true;
    calendar.backend.freeBusy.backend = () => "backendError";

    await expect(calendar.verify({both: "both", backend: "backend"}, [ALICE_FREE_BUSY]))
      .rejects.toThrow(/backendError/);
  });

  it("throws when Google refuses an observer's query, and asks again next time", async () => {
    const calendar = calendarHarness();
    calendar.backend.freeBusy.alice = id => id === ALICE;
    calendar.backend.freeBusyStatus.alice = 403;

    // A refused query (a missing scope, a rate limit) is no answer about Alice's access.
    await expect(calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY])).rejects.toThrow(/403/);
    delete calendar.backend.freeBusyStatus.alice;
    await expect(calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY]))
      .resolves.toEqual({allowedObserverIds: ["alice"]});
  });

  it("keeps what Google answered before a later request failed", async () => {
    const calendar = calendarHarness();
    calendar.backend.freeBusy.alice = id => id === ALICE;
    calendar.backend.roles.alice = "writer";
    // Neither a refusal of access nor a status the client retries.
    calendar.backend.roleStatus.alice = 400;

    await expect(calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY, BOUND_CALENDAR]))
      .rejects.toThrow(/400/);
    delete calendar.backend.roleStatus.alice;
    await expect(calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY, BOUND_CALENDAR]))
      .resolves.toEqual({allowedObserverIds: ["alice"]});
    // The free/busy answer outlived the failed lookup, so only the lookup reached Google again.
    expect(calendar.backend.queries).toHaveLength(1);
    expect(calendar.backend.lookups).toHaveLength(2);
  });

  it("checks six events at a time", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.alice = "reader";
    const [event] = calendar.backend.events;
    calendar.backend.events = Array.from({length: 8}, (_, i) => ({...event, id: `event-${i}`}));

    await expectSixAtOnce(url => url.pathname.includes("/events/"), () =>
      calendar.verify({alice: "alice"}, calendar.backend.events.map(({id}) => `${BOUND_EVENTS}/event/${id}`)));
  });

  it("reuses an account's recent answers, asking Google only about calendars it hasn't", async () => {
    const calendar = calendarHarness();
    calendar.backend.freeBusy.alice = id => id === ALICE;
    await expect(calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY]))
      .resolves.toEqual({allowedObserverIds: ["alice"]});

    // Alice's answer is still recent, so only the calendar not yet asked about reaches Google.
    await expect(calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY, HOLIDAYS_FREE_BUSY]))
      .resolves.toEqual({allowedObserverIds: []});
    expect(calendar.backend.queries.map(query => query.calendarIds)).toEqual([[ALICE], [HOLIDAYS]]);
  });

  it("asks Google again about a denial after 15 seconds, and about an allowed answer after 15 minutes", async () => {
    const calendar = calendarHarness();
    calendar.backend.freeBusy.alice = id => id === ALICE;
    vi.useFakeTimers({toFake: ["Date"]});
    const start = Date.now();
    await expect(calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY, HOLIDAYS_FREE_BUSY]))
      .resolves.toEqual({allowedObserverIds: []});

    vi.setSystemTime(start + 14_999);
    await calendar.verify({alice: "alice"}, [HOLIDAYS_FREE_BUSY]);
    vi.setSystemTime(start + 15_000);
    await calendar.verify({alice: "alice"}, [HOLIDAYS_FREE_BUSY]);
    vi.setSystemTime(start + 15 * 60_000 - 1);
    await calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY]);
    vi.setSystemTime(start + 15 * 60_000);
    await calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY]);
    expect(calendar.backend.queries.map(query => query.calendarIds))
      .toEqual([[ALICE, HOLIDAYS], [HOLIDAYS], [ALICE]]);
  });

  it("asks Google again after a reconnect, which may sign in as someone else", async () => {
    const calendar = calendarHarness();
    calendar.backend.freeBusy.alice = id => id === ALICE;
    await expect(calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY]))
      .resolves.toEqual({allowedObserverIds: ["alice"]});

    await calendar.reconnect("alice", "bob");
    await expect(calendar.verify({alice: "alice"}, [ALICE_FREE_BUSY]))
      .resolves.toEqual({allowedObserverIds: []});
    expect(calendar.backend.queries.map(query => query.token)).toEqual(["alice", "bob"]);
  });
});

describe("Google Calendar addObserver", () => {
  it("requires private-event access to the bound calendar of a binding made before reads reported it", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.limited = "writerWithoutPrivateAccess";
    calendar.backend.roles.writer = "writer";
    calendar.backend.shared.colleague = "owner";

    await expect(calendar.addObserver("limited", "limited")).rejects.toThrow(/writer access/);
    await expect(calendar.addObserver("absent", "absent")).rejects.toThrow(/writer access/);
    await calendar.addObserver("writer", "writer");
    // Theirs to open in full, but not on their list, as these bindings' checks always required.
    await expect(calendar.addObserver("colleague", "colleague")).rejects.toThrow(/writer access/);
  });

  it("requires only reading the bound calendar, which describe() named, once every read reports what it showed", async () => {
    const calendar = calendarHarness("allVisible", {reportsSubresources: true});
    calendar.backend.roles.reader = "reader";
    calendar.backend.roles.busy = "freeBusyReader";
    calendar.backend.shared.colleague = "reader";

    await calendar.addObserver("reader", "reader");
    await calendar.addObserver("colleague", "colleague");
    await expect(calendar.addObserver("busy", "busy")).rejects.toThrow(/cannot read the bound/);
    await expect(calendar.addObserver("absent", "absent")).rejects.toThrow(/cannot read the bound/);
  });

  it("still checks the free/busy of calendars recorded before reads reported them", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.writer = "writer";
    calendar.backend.roles.alice = "writer";
    calendar.backend.freeBusy.alice = id => id === ALICE;
    await calendar.recordLegacyCalendar(ALICE);

    await expect(calendar.addObserver("writer", "writer"))
      .rejects.toThrow(/cannot see free\/busy availability for alice@example\.com/);
    await calendar.addObserver("alice", "alice");
  });

  it("names the calendar refused, not another it checked", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.alice = "writer";
    calendar.backend.freeBusy.alice = id => id === ALICE;
    await calendar.recordLegacyCalendar(ALICE);
    await calendar.recordLegacyCalendar(HOLIDAYS);

    await expect(calendar.addObserver("alice", "alice")).rejects.toThrow(`free/busy availability for ${HOLIDAYS},`);
  });

  it("checks six recorded calendars at a time", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.alice = "writer";
    calendar.backend.freeBusy.alice = () => true;
    for (let i = 0; i < 8; i++) await calendar.recordLegacyCalendar(`room-${i}@example.com`);

    await expectSixAtOnce(url => url.pathname === "/calendar/v3/freeBusy", () => calendar.addObserver("alice", "alice"));
  });

  it("reports a failed free/busy check while another is unanswered", async () => {
    const calendar = calendarHarness();
    calendar.backend.roles.alice = "writer";
    calendar.backend.freeBusy.alice = () => "backendError";
    await calendar.recordLegacyCalendar(ALICE);
    await calendar.recordLegacyCalendar(HOLIDAYS);
    const held = holdGoogle((url, init) =>
      url.pathname === "/calendar/v3/freeBusy" && String(init.body).includes(ALICE));

    await expect(calendar.addObserver("alice", "alice")).rejects.toThrow(/backendError/);
    expect(held).toHaveLength(1);
  });
});
