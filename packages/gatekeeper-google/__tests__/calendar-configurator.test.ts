// The Google Calendar configurator in a stand-in for the sandbox runtime: how selecting a calendar
// the account can only read locks Access to Read only with Read and change events disabled, and
// restores the prior choice when switching back to a writable calendar.

import { describe, expect, it, vi } from "vitest";
import type {
  CalendarConfiguratorRpc, CalendarConfiguratorValues, ConfiguratorOption,
} from "../src/configurator/calendar-configurator-types";
import { GOOGLE_CALENDAR_RESOURCE, parseResourceUrl } from "../src/resources";
import { nodes } from "./configurator-tree";

vi.mock("@gadgets/configurator-ui", () => ({
  h: (component: unknown, props: unknown, ...children: unknown[]) => ({
    component, props: props ?? {}, children,
  }),
  Autocomplete: "Autocomplete",
  Field: "Field",
  RadioCards: "RadioCards",
  Section: "Section",
}));

type Spec = {
  initial: CalendarConfiguratorValues;
  isReady(context: { values: CalendarConfiguratorValues }): boolean;
  resourceUrl(context: { values: CalendarConfiguratorValues; ui: CalendarConfiguratorRpc }): string;
  initialValuesFromResourceUrl(context: {
    resourceUrl: string; resourceUrlPattern: string; ui: CalendarConfiguratorRpc;
  }): Promise<Partial<CalendarConfiguratorValues>>;
  render(context: {
    values: CalendarConfiguratorValues;
    setValues(patch: Partial<CalendarConfiguratorValues>): void;
    ui: CalendarConfiguratorRpc;
  }): unknown;
};

const answered = async () => {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
};

const CALENDARS: ConfiguratorOption[] = [
  { value: "own@example.com", title: "My Calendar", subtitle: "Primary calendar", meta: "owner" },
  { value: "team@example.com", title: "Team Calendar", subtitle: "team@example.com", meta: "writer" },
  { value: "limited@example.com", title: "Limited Writer", subtitle: "limited@example.com", meta: "writerWithoutPrivateAccess" },
  { value: "events@group.calendar.google.com", title: "CF Internal Events Calendar", subtitle: "events@group.calendar.google.com", meta: "reader" },
];
type OpenOptions = {
  openOn?: string;
  calendars?: ConfiguratorOption[];
  listCalendars?: (query: string) => Promise<ConfiguratorOption[]>;
  canReadCalendar?: (calendarId: string) => Promise<boolean>;
  canWriteCalendar?: (calendarId: string) => Promise<boolean>;
};

async function open({
  openOn,
  calendars = CALENDARS,
  listCalendars = async () => calendars,
  canReadCalendar = async id => calendars.some(calendar => calendar.value === id),
  canWriteCalendar = async id => {
    const meta = calendars.find(calendar => calendar.value === id)?.meta;
    return meta === "owner" || meta === "writer" || meta === "writerWithoutPrivateAccess";
  },
}: OpenOptions = {}) {
  vi.resetModules();
  // Dynamic import after resetModules gives each test an isolated module-level writability cache.
  const spec = (await import("../src/configurator/calendar-configurator-ui")).default as unknown as Spec;
  const ui: CalendarConfiguratorRpc = {
    listCalendars: vi.fn(listCalendars),
    canReadCalendar: vi.fn(canReadCalendar),
    canWriteCalendar: vi.fn(canWriteCalendar),
    getPrimaryCalendarId: vi.fn(async () => "own@example.com"),
  };
  const prefilled = openOn === undefined ? undefined : await spec.initialValuesFromResourceUrl({
    resourceUrl: openOn, resourceUrlPattern: GOOGLE_CALENDAR_RESOURCE.urlPattern, ui,
  });
  let values: CalendarConfiguratorValues = { ...spec.initial, ...prefilled };
  const draw = () => ({
    tree: nodes(spec.render({ values, setValues, ui })),
    ready: spec.isReady({ values }),
  });
  const setValues = (patch: Partial<CalendarConfiguratorValues>) => {
    values = { ...values, ...patch };
    drawn = draw();
  };
  let drawn = draw();
  await answered();
  const find = (component: string) => drawn.tree.filter(node => node.component === component);
  const accessCards = () => find("RadioCards")[0].props as {
    value: string | null;
    options: Array<{ value: string; title: string; description: string; disabled?: boolean }>;
    onChange(value: string): void;
  };
  const writeOption = () => accessCards().options.find(option => option.value === "write")!;
  return {
    ui,
    loadCalendars: (query = "") =>
      (find("Autocomplete")[0].props.loadOptions as (q: string) => Promise<ConfiguratorOption[]>)(query),
    chooseCalendar: (calendarId: string | null) =>
      (find("Autocomplete")[0].props.onChange as (id: string | null) => void)(calendarId),
    accessCards,
    writeOption,
    chooseAccess: (access: string) => accessCards().onChange(access),
    ready: () => drawn.ready,
    url: () => parseResourceUrl(spec.resourceUrl({ values, ui })),
  };
}

describe("Calendar configurator UI", () => {
  it("auto-selects Read only and disables Read and change events for a reader-only calendar", async () => {
    const frame = await open();
    await frame.loadCalendars();

    frame.chooseCalendar("events@group.calendar.google.com");

    expect(frame.accessCards().value).toBe("read");
    expect(frame.writeOption()).toMatchObject({
      disabled: true,
      description: "Your account can only read this calendar.",
    });
    expect(frame.ready()).toBe(true);
    expect(frame.url()).toMatchObject({
      calendarId: "events@group.calendar.google.com",
      readOnly: true,
    });
    // Attempting to choose write while a reader-only calendar is selected does nothing.
    frame.chooseAccess("write");
    expect(frame.accessCards().value).toBe("read");
    expect(frame.url()).toMatchObject({ readOnly: true });
    // Role came from listCalendars meta without an extra canWriteCalendar RPC.
    expect(frame.ui.canWriteCalendar).not.toHaveBeenCalled();
  });

  it.each(["own@example.com", "team@example.com", "limited@example.com"])(
    "restores unset access when switching from a reader calendar to writable calendar %s",
    async writableId => {
      const frame = await open();
      await frame.loadCalendars();

      frame.chooseCalendar("events@group.calendar.google.com");
      expect(frame.accessCards().value).toBe("read");
      expect(frame.ready()).toBe(true);

      frame.chooseCalendar(writableId);
      expect(frame.accessCards().value).toBeNull();
      expect(frame.writeOption().disabled).toBe(false);
      expect(frame.ready()).toBe(false);
    },
  );

  it("restores a prior Read and change events choice when switching back from a reader calendar", async () => {
    const frame = await open();
    await frame.loadCalendars();

    frame.chooseAccess("write");
    frame.chooseCalendar("events@group.calendar.google.com");
    expect(frame.accessCards().value).toBe("read");
    expect(frame.writeOption().disabled).toBe(true);
    expect(frame.url()).toMatchObject({
      calendarId: "events@group.calendar.google.com",
      readOnly: true,
    });

    frame.chooseCalendar("team@example.com");
    expect(frame.accessCards().value).toBe("write");
    expect(frame.writeOption().disabled).toBe(false);
    expect(frame.ready()).toBe(true);
    expect(frame.url()).toMatchObject({
      calendarId: "team@example.com",
      readOnly: false,
    });
  });

  it("re-enables Read and change events and restores access when the reader calendar is cleared", async () => {
    const frame = await open();
    await frame.loadCalendars();

    frame.chooseAccess("write");
    frame.chooseCalendar("events@group.calendar.google.com");
    expect(frame.writeOption().disabled).toBe(true);

    frame.chooseCalendar(null);
    expect(frame.accessCards().value).toBe("write");
    expect(frame.writeOption().disabled).toBe(false);
    expect(frame.ready()).toBe(false);
  });

  it("disables Read and change events immediately when pre-filled with a read-only URL on a reader calendar", async () => {
    const frame = await open({
      openOn: "https://calendar.google.com/calendar/events%40group.calendar.google.com/?availability=thisCalendar&access=read",
    });

    expect(frame.accessCards().value).toBe("read");
    expect(frame.writeOption().disabled).toBe(true);
    expect(frame.ready()).toBe(true);
    expect(frame.url()).toMatchObject({
      calendarId: "events@group.calendar.google.com",
      readOnly: true,
    });
  });

  it("keeps Read and change events enabled when pre-filled with a read-only URL on a writable calendar", async () => {
    const frame = await open({
      openOn: "https://calendar.google.com/calendar/team%40example.com/?availability=thisCalendar&access=read",
    });

    expect(frame.accessCards().value).toBe("read");
    expect(frame.writeOption().disabled).toBe(false);
    expect(frame.ready()).toBe(true);

    frame.chooseAccess("write");
    expect(frame.accessCards().value).toBe("write");
    expect(frame.url()).toMatchObject({
      calendarId: "team@example.com",
      readOnly: false,
    });
  });

  it("opens a read-only prefill immediately while canWriteCalendar is still pending", async () => {
    const probe = Promise.withResolvers<boolean>();
    const frame = await open({
      openOn: "https://calendar.google.com/calendar/events%40group.calendar.google.com/?availability=thisCalendar&access=read",
      canWriteCalendar: () => probe.promise,
    });

    // Form mounted without waiting for canWriteCalendar; Read only is ready and Write is disabled.
    expect(frame.ui.canWriteCalendar).toHaveBeenCalledOnce();
    expect(frame.accessCards().value).toBe("read");
    expect(frame.writeOption()).toMatchObject({
      disabled: true,
      description: "Checking whether your account can edit this calendar...",
    });
    expect(frame.ready()).toBe(true);
    frame.chooseAccess("write");
    expect(frame.accessCards().value).toBe("read");
    expect(frame.url()).toMatchObject({ readOnly: true });

    probe.resolve(false);
    await answered();

    expect(frame.accessCards().value).toBe("read");
    expect(frame.writeOption()).toMatchObject({
      disabled: true,
      description: "Your account can only read this calendar.",
    });
    expect(frame.ready()).toBe(true);
  });

  it("re-enables Read and change events once a pending writability check confirms write access", async () => {
    const probe = Promise.withResolvers<boolean>();
    const frame = await open({
      openOn: "https://calendar.google.com/calendar/team%40example.com/?availability=thisCalendar&access=read",
      canWriteCalendar: () => probe.promise,
    });

    expect(frame.writeOption().disabled).toBe(true);
    probe.resolve(true);
    await answered();

    expect(frame.writeOption()).toMatchObject({
      disabled: false,
      description: "Also create and change events where your account can edit the calendar.",
    });
    frame.chooseAccess("write");
    expect(frame.accessCards().value).toBe("write");
    expect(frame.url()).toMatchObject({ calendarId: "team@example.com", readOnly: false });
  });

  it("keeps Read and change events disabled when the writability probe fails", async () => {
    const probe = Promise.withResolvers<boolean>();
    const frame = await open({
      openOn: "https://calendar.google.com/calendar/events%40group.calendar.google.com/?availability=thisCalendar&access=read",
      canWriteCalendar: () => probe.promise,
    });

    expect(frame.writeOption().disabled).toBe(true);
    probe.reject(new Error("[http=503]"));
    await answered();

    expect(frame.accessCards().value).toBe("read");
    expect(frame.writeOption()).toMatchObject({
      disabled: true,
      description: "Couldn't confirm whether your account can edit this calendar.",
    });
    frame.chooseAccess("write");
    expect(frame.url()).toMatchObject({ readOnly: true });
  });

  it("applies a downgraded reader role learned from search to the already-selected writable calendar", async () => {
    const frame = await open({
      openOn: "https://calendar.google.com/calendar/team%40example.com/?availability=thisCalendar",
      listCalendars: async () => [
        { value: "team@example.com", title: "Team Calendar", meta: "reader" },
      ],
    });

    expect(frame.accessCards().value).toBe("write");
    expect(frame.writeOption().disabled).toBe(false);

    // Opening the picker without reselecting refreshes the selected calendar's role.
    await frame.loadCalendars();

    expect(frame.accessCards().value).toBe("read");
    expect(frame.writeOption()).toMatchObject({
      disabled: true,
      description: "Your account can only read this calendar.",
    });
    expect(frame.url()).toMatchObject({ calendarId: "team@example.com", readOnly: true });
  });

  it("recovers from a failed or pending writability probe when search confirms the role, ignoring the late probe", async () => {
    const probe = Promise.withResolvers<boolean>();
    const frame = await open({
      openOn: "https://calendar.google.com/calendar/team%40example.com/?availability=thisCalendar&access=read",
      canWriteCalendar: () => probe.promise,
      listCalendars: async () => [
        { value: "team@example.com", title: "Team Calendar", meta: "writer" },
      ],
    });

    expect(frame.writeOption().disabled).toBe(true);
    await frame.loadCalendars();

    expect(frame.writeOption().disabled).toBe(false);
    // The superseded probe resolving later cannot overwrite the role search learned.
    probe.resolve(false);
    await answered();

    expect(frame.writeOption().disabled).toBe(false);
    frame.chooseAccess("write");
    expect(frame.url()).toMatchObject({ calendarId: "team@example.com", readOnly: false });
  });

  it("withholds write readiness when selecting a calendar with unknown writability until confirmed", async () => {
    const check = Promise.withResolvers<boolean>();
    const frame = await open({
      calendars: [{ value: "unknown@example.com", title: "Unknown Role Calendar" }],
      canWriteCalendar: () => check.promise,
    });

    frame.chooseAccess("write");
    await frame.loadCalendars();
    frame.chooseCalendar("unknown@example.com");

    expect(frame.accessCards().value).toBeNull();
    expect(frame.writeOption().disabled).toBe(true);
    expect(frame.ready()).toBe(false);

    check.resolve(true);
    await answered();

    expect(frame.accessCards().value).toBe("write");
    expect(frame.writeOption().disabled).toBe(false);
    expect(frame.ready()).toBe(true);
    expect(frame.url()).toMatchObject({ calendarId: "unknown@example.com", readOnly: false });
  });

  it("keeps a selected reader calendar read-only when an earlier search reply settles late", async () => {
    const stale = Promise.withResolvers<ConfiguratorOption[]>();
    const frame = await open({
      listCalendars: query => query === "stale" ? stale.promise : Promise.resolve([
        { value: "events@group.calendar.google.com", title: "CF Internal Events Calendar", meta: "reader" },
      ]),
    });

    frame.chooseAccess("write");
    const first = frame.loadCalendars("stale");
    await frame.loadCalendars("fresh");
    frame.chooseCalendar("events@group.calendar.google.com");

    expect(frame.accessCards().value).toBe("read");
    expect(frame.writeOption().disabled).toBe(true);

    // The earlier search reply arrives late with a stale writable role (Autocomplete discards it).
    stale.resolve([
      { value: "events@group.calendar.google.com", title: "CF Internal Events Calendar", meta: "writer" },
    ]);
    await first;

    expect(frame.accessCards().value).toBe("read");
    expect(frame.writeOption().disabled).toBe(true);
    expect(frame.url()).toMatchObject({
      calendarId: "events@group.calendar.google.com",
      readOnly: true,
    });
  });

  it("ignores an earlier search reply that arrives after a newer search before the user picks", async () => {
    const stale = Promise.withResolvers<ConfiguratorOption[]>();
    const frame = await open({
      listCalendars: query => query === "stale" ? stale.promise : Promise.resolve([
        { value: "events@group.calendar.google.com", title: "CF Internal Events Calendar", meta: "reader" },
      ]),
    });

    frame.chooseAccess("write");
    const first = frame.loadCalendars("stale");
    await frame.loadCalendars("fresh");
    stale.resolve([
      { value: "events@group.calendar.google.com", title: "CF Internal Events Calendar", meta: "writer" },
    ]);
    await first;

    frame.chooseCalendar("events@group.calendar.google.com");
    expect(frame.accessCards().value).toBe("read");
    expect(frame.writeOption().disabled).toBe(true);
    expect(frame.url()).toMatchObject({
      calendarId: "events@group.calendar.google.com",
      readOnly: true,
    });
  });
});
