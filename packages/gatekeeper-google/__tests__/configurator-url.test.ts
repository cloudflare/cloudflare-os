// A configurator's `resourceUrl` mints the string that `parseResourceUrl` then turns into a
// capability, and its `initialValuesFromResourceUrl` reads a URL the user pasted back into form
// values. Neither can import `resources.ts`: `scripts/build-gatekeeper-configurator.ts` transpiles
// each configurator module on its own, stripping only `@gadgets/configurator-ui` and type-only
// imports, so a runtime import would not resolve inside the sandboxed frame. The duplication is
// deliberate; this test is what keeps the copies honest. Drift on either side -- a lost
// `encodeURIComponent`, a normalization one side does and the other does not -- shows up here
// rather than as a resource the backend rejects after the user has filled the form.

import { beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@gadgets/configurator-ui", () => ({
  h: (component: unknown, props: unknown, ...children: unknown[]) => ({
    component, props, children,
  }),
  Autocomplete: "Autocomplete",
  Button: "Button",
  MultiAutocomplete: "MultiAutocomplete",
  Field: "Field",
  Fragment: "Fragment",
  Notice: "Notice",
  RadioCards: "RadioCards",
  HierarchyPicker: "HierarchyPicker",
  Section: "Section",
  TextInput: "TextInput",
}));
import bigQueryConfigurator from "../src/configurator/bigquery-configurator-ui";
import driveConfigurator from "../src/configurator/drive-configurator-ui";
import calendarConfigurator from "../src/configurator/calendar-configurator-ui";
import type { CalendarConfiguratorRpc } from "../src/configurator/calendar-configurator-types";
import gmailConfigurator from "../src/configurator/gmail-configurator-ui";
import googleGroupConfigurator from "../src/configurator/google-group-configurator-ui";
import chatAccountConfigurator from "../src/configurator/chat-account-configurator-ui";
import chatSpaceConfigurator from "../src/configurator/chat-space-configurator-ui";
import chatThreadConfigurator from "../src/configurator/chat-thread-configurator-ui";
import tasksConfigurator from "../src/configurator/tasks-configurator-ui";
import type { TasksConfiguratorRpc } from "../src/configurator/tasks-configurator-types";
import chatAppSpaceConfigurator from "../src/configurator/chat-app-space-configurator-ui";
import {
  BIGQUERY_RESOURCE, GMAIL_RESOURCE, GOOGLE_CALENDAR_RESOURCE, GOOGLE_CHAT_RESOURCE, GOOGLE_CHAT_SPACE_RESOURCE,
  GOOGLE_CHAT_APP_SPACE_RESOURCE, GOOGLE_CHAT_THREAD_RESOURCE,
  GOOGLE_DRIVE_FILE_RESOURCE, GOOGLE_DRIVE_FOLDER_RESOURCE, GOOGLE_DRIVE_RESOURCE, GOOGLE_GROUP_RESOURCE,
  GOOGLE_TASK_LIST_RESOURCE, GOOGLE_TASKS_RESOURCE,
  groupResourceUrl, parseResourceUrl,
} from "../src/resources";
import { chatBotSlug, validateChatBotName } from "../src/chat-names";
import { nodes, text } from "./configurator-tree";

// The configurators never call `ui` from these two methods; it is present only to satisfy the
// context type, and touching it is a bug.
const noUi = new Proxy({}, {
  get() { throw new Error("must not call the ui capability"); },
}) as never;

const gmailUrl = (values: Record<string, unknown>) =>
  gmailConfigurator.resourceUrl!({ values, ui: noUi }) as string;

const gmailValues = (resourceUrl: string) =>
  gmailConfigurator.initialValuesFromResourceUrl!({
    resourceUrl, resourceUrlPattern: GMAIL_RESOURCE.urlPattern, ui: noUi,
  });

const configurableUrl = (
  configurator: { resourceUrl?: (context: { values: Record<string, unknown>; ui: never }) => string },
  values: Record<string, unknown>,
) => configurator.resourceUrl!({ values, ui: noUi });

const renderedCopy = (configurator: { render?: (context: never) => unknown }) =>
  JSON.stringify(configurator.render!({ values: {}, setValues() {}, ui: noUi } as never));
describe("Gmail configurator URLs", () => {
  it.for([
    ["the whole mailbox", { mode: "all" }, { kind: "gmail" }],
    ["a search", { mode: "search", query: "from:alerts@example.com" },
      { kind: "gmail", searchQuery: "from:alerts@example.com" }],
    ["a search with spaces", { mode: "search", query: "is:unread subject:invoice" },
      { kind: "gmail", searchQuery: "is:unread subject:invoice" }],
    // A literal `+` in an address must survive as a `+`, not become a space.
    ["a search naming a plus address", { mode: "search", query: "to:nathan+receipts@example.com" },
      { kind: "gmail", searchQuery: "to:nathan+receipts@example.com" }],
    ["a label", { mode: "label", label: "Receipts" }, { kind: "gmail", labelName: "Receipts" }],
    ["a label with a slash", { mode: "label", label: "Work/Invoices" },
      { kind: "gmail", labelName: "Work/Invoices" }],
  ] as const)("builds a URL the server parses back for %s", ([, values, target]) => {
    expect(parseResourceUrl(gmailUrl(values))).toEqual(target);
  });

  it.for([
    [{ mode: "search", query: "is:unread subject:invoice" }],
    [{ mode: "search", query: "to:nathan+receipts@example.com" }],
    [{ mode: "label", label: "Work/Invoices" }],
    [{ mode: "all" }],
  ] as const)("round-trips %o through the URL and back to the same values", ([values]) => {
    expect(gmailValues(gmailUrl(values))).toEqual(values);
  });

  // Gmail's own UI writes spaces as `+`, so this is the shape of a URL copied from the address bar
  // rather than one this configurator built. Both sides have to read it the same way, or the form
  // prefills a query that differs from the one the capability was granted for.
  it("reads a pasted Gmail URL the way the server does", () => {
    const pasted = "https://mail.google.com/mail/u/0/#search/is%3Aunread+subject%3Ainvoice";

    expect(gmailValues(pasted)).toEqual({ mode: "search", query: "is:unread subject:invoice" });
    expect(parseResourceUrl(pasted)).toEqual({
      kind: "gmail", searchQuery: "is:unread subject:invoice",
    });
  });

  it("keeps an escaped plus literal in a pasted URL", () => {
    const pasted = "https://mail.google.com/mail/u/0/#search/to%3Anathan%2Breceipts%40example.com";

    expect(gmailValues(pasted))
      .toEqual({ mode: "search", query: "to:nathan+receipts@example.com" });
    expect(parseResourceUrl(pasted)).toEqual({
      kind: "gmail", searchQuery: "to:nathan+receipts@example.com",
    });
  });

  it("treats the inbox hash Gmail lands on as the whole mailbox, as the server does", () => {
    const inbox = "https://mail.google.com/mail/u/0/#inbox";

    expect(gmailValues(inbox)).toEqual({ mode: "all" });
    expect(parseResourceUrl(inbox)).toEqual({ kind: "gmail" });
  });
});

describe("Google Group configurator URLs", () => {
  const groupUrl = (group: string) => configurableUrl(googleGroupConfigurator, { group });
  const groupValues = (resourceUrl: string) => googleGroupConfigurator.initialValuesFromResourceUrl!({
    resourceUrl, resourceUrlPattern: GOOGLE_GROUP_RESOURCE.urlPattern, ui: noUi,
  });

  it.for(["team@example.com", "team+launch@example.com", "o'brien-team@example.com", "a%b@example.com"])(
    "mints the server's own URL for %s, which reads back to the same group", group => {
      const url = groupUrl(group);
      expect(url).toBe(groupResourceUrl(group));
      expect(parseResourceUrl(url)).toEqual({ kind: "group", groupAddress: group });
      expect(groupValues(url)).toEqual({ group });
    });

  it("mints and reads back a group that takes outside mail as the server does", () => {
    const url = configurableUrl(googleGroupConfigurator, { group: "team@example.com", senders: "anyone" });
    expect(url).toBe(groupResourceUrl("team@example.com", true));
    expect(parseResourceUrl(url)).toEqual({ kind: "group", groupAddress: "team@example.com", outsideSenders: true });
    expect(groupValues(url)).toEqual({ group: "team@example.com", senders: "anyone" });
  });

  it("reads a pasted Google Groups page case-insensitively, as the server does", () => {
    const pasted = "https://groups.google.com/a/Example.com/g/Team/";

    expect(groupValues(pasted)).toEqual({ group: "team@example.com" });
    expect(parseResourceUrl(pasted)).toEqual({ kind: "group", groupAddress: "team@example.com" });
  });

  it("refuses a group address the server would refuse", () => {
    for (const group of ["", "team", "team@example.com, other@example.com", "Team <team@example.com>"]) {
      expect(() => groupUrl(group), group).toThrow("Choose a group.");
    }
  });

  it("prefills nothing from a Google Groups URL that isn't one group's page", () => {
    expect(groupValues("https://groups.google.com/g/team")).toEqual({});
  });
});

describe("Calendar configurator URLs", () => {
  it("resolves an account-relative primary prefill to a stable calendar ID", async () => {
    const ui = {
      getPrimaryCalendarId: vi.fn(async () => "person@example.com"),
      listCalendars: vi.fn(),
    } as unknown as CalendarConfiguratorRpc;

    const values = await calendarConfigurator.initialValuesFromResourceUrl!({
      resourceUrl: "https://calendar.google.com/calendar/primary/?availability=allVisible",
      resourceUrlPattern: GOOGLE_CALENDAR_RESOURCE.urlPattern,
      ui,
    });
    const resourceUrl = calendarConfigurator.resourceUrl!({
      values, ui,
    });

    expect(calendarConfigurator.isReady!({ values: { calendarId: "primary" } })).toBe(false);
    expect(calendarConfigurator.isReady!({ values })).toBe(true);
    expect(ui.getPrimaryCalendarId).toHaveBeenCalledOnce();
    expect(parseResourceUrl(resourceUrl)).toEqual({
      kind: "calendar",
      calendarId: "person@example.com",
      availabilityMode: "allVisible",
      readOnly: false,
    });
  });

  // A URL asked for before connections could be read-only lets the connection change events.
  it("keeps a requested connection's access through the form", async () => {
    const ui = {
      getPrimaryCalendarId: vi.fn(),
      getCalendarAccess: vi.fn(async () => "write" as const),
      listCalendars: vi.fn(),
    } as unknown as CalendarConfiguratorRpc;
    const roundTrip = async (resourceUrl: string) => parseResourceUrl(calendarConfigurator.resourceUrl!({
      values: await calendarConfigurator.initialValuesFromResourceUrl!({
        resourceUrl, resourceUrlPattern: GOOGLE_CALENDAR_RESOURCE.urlPattern, ui,
      }),
      ui,
    }));

    await expect(roundTrip("https://calendar.google.com/calendar/c1/?availability=thisCalendar"))
      .resolves.toMatchObject({ readOnly: false });
    await expect(roundTrip("https://calendar.google.com/calendar/c1/?availability=thisCalendar&access=read"))
      .resolves.toMatchObject({ readOnly: true });
  });

  it("leaves the access to the user when a request's can't be read for certain", async () => {
    const ui = {
      getCalendarAccess: vi.fn(async () => "write" as const),
    } as unknown as CalendarConfiguratorRpc;
    for (const query of ["access=readonly", "access=write&access=read"]) {
      const values = await calendarConfigurator.initialValuesFromResourceUrl!({
        resourceUrl: `https://calendar.google.com/calendar/c1/?${query}`,
        resourceUrlPattern: GOOGLE_CALENDAR_RESOURCE.urlPattern, ui,
      });
      expect(values).toEqual({ calendarId: "c1", availabilityMode: "thisCalendar" });
      expect(calendarConfigurator.isReady!({ values })).toBe(false);
    }
  });

  it("preselects the primary calendar but waits for the user to choose access", async () => {
    const ui = { getPrimaryCalendarId: async () => "person@example.com" } as CalendarConfiguratorRpc;
    const defaults = await calendarConfigurator.initialValuesWithoutResourceUrl({ ui });
    const values = { ...calendarConfigurator.initial, ...defaults };
    expect(calendarConfigurator.isReady!({ values })).toBe(false);
    for (const [access, readOnly] of [["read", true], ["write", false]] as const) {
      expect(calendarConfigurator.isReady!({ values: { ...values, access } })).toBe(true);
      expect(parseResourceUrl(calendarConfigurator.resourceUrl!({ values: { ...values, access }, ui })))
        .toMatchObject({ calendarId: "person@example.com", readOnly });
    }
  });

  it("leaves a suggested calendar unselected when the recipient cannot read it", async () => {
    const ui = {
      getPrimaryCalendarId: vi.fn(),
      getCalendarAccess: vi.fn(async () => "none" as const),
      listCalendars: vi.fn(),
    } as unknown as CalendarConfiguratorRpc;

    const values = await calendarConfigurator.initialValuesFromResourceUrl!({
      resourceUrl:
        "https://calendar.google.com/calendar/creator%40example.com/?availability=thisCalendar&access=read",
      resourceUrlPattern: GOOGLE_CALENDAR_RESOURCE.urlPattern,
      ui,
    });

    expect(values).toEqual({ availabilityMode: "thisCalendar", access: "read" });
    expect(calendarConfigurator.isReady!({ values })).toBe(false);
    expect(ui.getCalendarAccess).toHaveBeenCalledExactlyOnceWith("creator@example.com");
  });

  // Every change the connection was asked for would fail on it.
  it("leaves a suggested calendar unselected on a request for changes when the recipient can only read it", async () => {
    const ui = {
      getPrimaryCalendarId: vi.fn(),
      getCalendarAccess: vi.fn(async () => "read" as const),
      listCalendars: vi.fn(),
    } as unknown as CalendarConfiguratorRpc;

    const values = await calendarConfigurator.initialValuesFromResourceUrl!({
      resourceUrl:
        "https://calendar.google.com/calendar/creator%40example.com/?availability=thisCalendar",
      resourceUrlPattern: GOOGLE_CALENDAR_RESOURCE.urlPattern,
      ui,
    });

    expect(values).toEqual({ availabilityMode: "thisCalendar", access: "write" });
    expect(calendarConfigurator.isReady!({ values })).toBe(false);
    expect(ui.getCalendarAccess).toHaveBeenCalledExactlyOnceWith("creator@example.com");
  });

  // The runtime discards every seeded value when the initializer throws, which silently turned a
  // requested all-visible connection into a this-calendar one.
  it("keeps the requested availability mode when the calendar lookup fails", async () => {
    const ui = {
      getPrimaryCalendarId: vi.fn(),
      getCalendarAccess: vi.fn(async () => { throw new Error("[http=503]"); }),
      listCalendars: vi.fn(),
    } as unknown as CalendarConfiguratorRpc;

    const values = await calendarConfigurator.initialValuesFromResourceUrl!({
      resourceUrl:
        "https://calendar.google.com/calendar/shared%40example.com/?availability=allVisible",
      resourceUrlPattern: GOOGLE_CALENDAR_RESOURCE.urlPattern,
      ui,
    });

    expect(values).toEqual({ availabilityMode: "allVisible", access: "write" });
    expect(calendarConfigurator.isReady!({ values })).toBe(false);
  });

  it("keeps a suggested calendar when the recipient can change it", async () => {
    const ui = {
      getPrimaryCalendarId: vi.fn(),
      getCalendarAccess: vi.fn(async () => "write" as const),
      listCalendars: vi.fn(),
    } as unknown as CalendarConfiguratorRpc;

    const values = await calendarConfigurator.initialValuesFromResourceUrl!({
      resourceUrl:
        "https://calendar.google.com/calendar/shared%40example.com/?availability=allVisible",
      resourceUrlPattern: GOOGLE_CALENDAR_RESOURCE.urlPattern,
      ui,
    });

    expect(values).toEqual({
      calendarId: "shared@example.com",
      availabilityMode: "allVisible",
      access: "write",
    });
    expect(calendarConfigurator.isReady!({ values })).toBe(true);
    expect(ui.getCalendarAccess).toHaveBeenCalledExactlyOnceWith("shared@example.com");
  });
});

describe("Google Chat configurator URLs", () => {
  const chatValues = (resourceUrl: string) =>
    chatSpaceConfigurator.initialValuesFromResourceUrl!({
      resourceUrl, resourceUrlPattern: GOOGLE_CHAT_SPACE_RESOURCE.urlPattern, ui: noUi,
    });

  it("mints the whole-account resource", () => {
    const url = configurableUrl(chatAccountConfigurator, { scope: "account" });
    expect(url).toBe(GOOGLE_CHAT_RESOURCE.urlPattern);
    expect(parseResourceUrl(url)).toEqual({ kind: "chatAccount" });
  });

  it("mints a conversation URL the server parses back", () => {
    const url = configurableUrl(chatSpaceConfigurator, { spaceId: "AAAA1234" });
    expect(url).toBe("https://chat.google.com/room/AAAA1234");
    expect(parseResourceUrl(url)).toEqual({ kind: "chatSpace", spaceId: "AAAA1234" });
  });

  it("round-trips its own URL back to the same values", () => {
    const values = { spaceId: "AAAA1234" };
    expect(chatValues(configurableUrl(chatSpaceConfigurator, values))).toEqual(values);
  });

  it.for([
    "https://chat.google.com/room/AAAA1234?cls=7",
    "https://chat.google.com/dm/AAAA1234?cls=7",
  ])("prefills the conversation from a link Chat gave out, %s", link => {
    expect(parseResourceUrl(link)).toEqual({ kind: "chatSpace", spaceId: "AAAA1234" });
    expect(chatValues(link)).toEqual({ spaceId: "AAAA1234" });
  });

  it("prefills nothing from a URL that names no conversation", () => {
    expect(chatValues("https://chat.google.com/")).toEqual({});
    expect(chatValues("https://chat.google.com/room/%ZZ")).toEqual({});
    expect(chatValues("spaces/%E0%A4")).toEqual({});
  });

  it("explains that a conversation connection is shareable but an account one is not", () => {
    expect(renderedCopy(chatAccountConfigurator))
      .toContain("cannot be shared with collaborators");
    expect(renderedCopy(chatSpaceConfigurator))
      .toContain("only if their own Google account can open it too");
  });
});

describe("Google Chat thread configurator URLs", () => {
  const threadReady = (link: string) =>
    chatThreadConfigurator.isReady!({ values: { link }, ui: noUi } as never);

  it.for([
    ["https://chat.google.com/dm/pBt6ayAAAAE/HrpoFQHIJRc/HrpoFQHIJRc?cls=10", "pBt6ayAAAAE", "HrpoFQHIJRc"],
    ["https://chat.google.com/room/AAAA1234/TTT?cls=10", "AAAA1234", "TTT"],
    ["spaces/AAAA1234/threads/TTT", "AAAA1234", "TTT"],
  ] as const)("mints a canonical thread URL from %s", ([link, spaceId, threadId]) => {
    expect(threadReady(link)).toBe(true);
    const url = configurableUrl(chatThreadConfigurator, { link });
    expect(url).toBe(`https://chat.google.com/room/${spaceId}/${threadId}`);
    expect(parseResourceUrl(url)).toEqual({ kind: "chatThread", spaceId, threadId });
  });

  it("round-trips a canonical thread URL", () => {
    const url = "https://chat.google.com/room/AAAA1234/TTT";
    const values = chatThreadConfigurator.initialValuesFromResourceUrl!({
      resourceUrl: url, resourceUrlPattern: GOOGLE_CHAT_THREAD_RESOURCE.urlPattern, ui: noUi,
    });
    expect(configurableUrl(chatThreadConfigurator, values)).toBe(url);
  });

  it.for([
    "https://chat.google.com/room/AAAA1234",
    "https://chat.google.com/room/AAAA1234/...",
    "spaces/AAAA1234",
    "https://example.com/room/AAAA1234/TTT",
  ])("is not ready for %s", link => {
    expect(threadReady(link)).toBe(false);
  });

  it("explains who can open a thread connection", () => {
    expect(renderedCopy(chatThreadConfigurator))
      .toContain("only if their own Google account can open its conversation");
  });
});

/**
 * The Chat bot picker's `ui`, finding `appDm` (a bare id) as the person's DM with the app when set,
 * the person as `owner`, and refusing to list the members where `rosterUnavailable`.
 */
const botUi = (appDm?: string, { owner = "999", rosterUnavailable = false, listenAvailable = true } = {}) => ({
  asked: [] as string[],
  async findAppDm() {
    this.asked.push("findAppDm");
    return appDm ? [{ value: `dm:${appDm}`, title: "Direct message with Cloudflare OS" }] : [];
  },
  async listChatSpaces(query: string) {
    this.asked.push(`listChatSpaces ${query}`);
    const id = query.replace("spaces/", "");
    return [id === appDm ? { value: `dm:${id}`, title: "Direct message with Cloudflare OS" } : { value: `room:${id}`, title: "Project" }];
  },
  async searchChatSpaceMembers(spaceId: string, query: string) {
    this.asked.push(`searchChatSpaceMembers ${spaceId} ${query}`);
    return rosterUnavailable ? { members: [], rosterUnavailable } : { members: [{ value: "111", title: "Alice" }] };
  },
  async resolveChatSpaceMembers(spaceId: string, userIds: string[]) {
    this.asked.push(`resolveChatSpaceMembers ${spaceId} ${userIds.join(",")}`);
    return rosterUnavailable ? { members: [], rosterUnavailable } : { members: [{ value: "111", title: "Alice" }] };
  },
  async connectedUserId() { this.asked.push("connectedUserId"); return owner; },
  async listenAvailable() { return listenAvailable; },
});
const botValues = (resourceUrl: string, ui: unknown = botUi()) => chatAppSpaceConfigurator.initialValuesFromResourceUrl!({
  resourceUrl, resourceUrlPattern: GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern, ui: ui as never,
});
/** What a URL prefills, less what is kept only for editing. */
const botPolicy = async (resourceUrl: string, ui?: unknown) => {
  const { originalUrl: _url, originalCanonicalUrl: _canonical, askersSpaceId: _askersSpace, ...values } =
    await botValues(resourceUrl, ui) as Record<string, unknown>;
  return values;
};
/**
 * `values` after picking each of `spaceIds` in the conversation picker in turn, with whether the
 * picker was ready after each.
 */
const botPicks = (values: Record<string, unknown>, ...spaceIds: (string | null)[]) => {
  let current = values;
  const ready: boolean[] = [];
  for (const spaceId of spaceIds) {
    const rendered = botRender(current);
    rendered.of("Autocomplete")[0].props.onChange(spaceId);
    current = { ...current, ...rendered.set[0] };
    ready.push(botReady(current));
  }
  return { values: current, ready };
};
const botReady = (values: Record<string, unknown>) =>
  chatAppSpaceConfigurator.isReady!({ values, ui: noUi } as never);
/** The bot picker rendered with `values`: its nodes, its text, and each setValues() it was given. */
const botRender = (values: Record<string, unknown>, ui: unknown = noUi) => {
  const set: Record<string, unknown>[] = [];
  const tree = chatAppSpaceConfigurator.render!({ values, setValues: (next: Record<string, unknown>) => set.push(next), ui } as never);
  const all = nodes(tree);
  return { set, copy: JSON.stringify(tree), of: (component: string) => all.filter(node => node.component === component) };
};
/** Search the allowed-people list shown for `values`, as the frame does: the values it set. */
const loadMembers = async (values: Record<string, unknown>, ui: unknown) => {
  const rendered = botRender(values, ui);
  await rendered.of("MultiAutocomplete")[0].props.loadOptions("");
  return Object.assign({}, ...rendered.set) as Record<string, unknown>;
};
/** The radio cards of the bot picker's field labelled `label`, as `rendered`. */
const cardsOf = (rendered: ReturnType<typeof botRender>, label: string) => {
  const field = rendered.of("Field").find(node => node.props.label === label);
  return nodes(field?.children).find(node => node.component === "RadioCards");
};
/** The allowed-people field's description for `values`. */
const allowedPeople = (values: Record<string, unknown>, ui: unknown) =>
  botRender(values, ui).of("Field").find(node => node.props.label === "Allowed people")?.props.description;
/**
 * What the bot picker tells of the room's member list for `values`, in the notice after the one it
 * always opens with, which the frame announces as it appears; empty for none.
 */
const rosterNotice = (values: Record<string, unknown>, ui: unknown) =>
  botRender(values, ui).of("Notice").slice(1).map(text).join("");
const REFUSED = "Google Chat did not allow reading this conversation's member list, so it can't be searched. " +
  "You can keep or remove the people already chosen, or change who can prompt above.";
const appPattern = new URLPattern(GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern);
/** `count` distinct bare Chat user IDs, comma-separated. */
const ids = (count: number) => Array.from({ length: count }, (_, index) => String(1000 + index)).join(",");

describe("Google Chat bot configurator URLs", () => {
  it("mints a URL the server parses back, with the name as typed less its edges", () => {
    const url = configurableUrl(chatAppSpaceConfigurator, { spaceId: "room:AAAA1234", displayName: " Deploy Status " });
    expect(url).toBe("https://chat.google.com/app/room/AAAA1234/Deploy%20Status");
    expect(parseResourceUrl(url)).toEqual({ kind: "chatAppSpace", spaceId: "AAAA1234", displayName: "Deploy Status" });
    // A bare id, as values from before the kind was named hold, is a room.
    expect(configurableUrl(chatAppSpaceConfigurator, { spaceId: "AAAA1234", displayName: "Deploy Status" })).toBe(url);
  });

  it("round-trips its own URL back to the same values, keeping the URL to tell an unchanged edit", async () => {
    const values = { spaceId: "room:AAAA1234", displayName: "Ping-Bot 2", askerMode: "everyone", askers: null };
    const url = configurableUrl(chatAppSpaceConfigurator, values);
    await expect(botValues(url)).resolves.toEqual(
      { ...values, askersSpaceId: "AAAA1234", originalUrl: url, originalCanonicalUrl: url });
    await expect(botPolicy("https://chat.google.com/app/dm/AAAA1234/Ping%20Bot", botUi("AAAA1234"))).resolves
      .toEqual({ spaceId: "dm:AAAA1234", displayName: "Ping Bot", askerMode: "everyone", askers: null });
  });

  it.for([
    ["only the owner", "owner", null, "?askers=", []],
    ["two people", "selected", "222,111,222", "?askers=111,222", ["users/111", "users/222"]],
  ] as const)("mints and reads back a URL letting %s prompt", async ([, askerMode, askers, query, allowed]) => {
    const values = { spaceId: "room:AAAA1234", displayName: "Ping Bot", askerMode, askers };
    const url = configurableUrl(chatAppSpaceConfigurator, values);
    expect(url).toBe(`https://chat.google.com/app/room/AAAA1234/Ping%20Bot${query}`);
    expect(appPattern.test(url)).toBe(true);
    expect(parseResourceUrl(url)).toEqual(
      { kind: "chatAppSpace", spaceId: "AAAA1234", displayName: "Ping Bot", allowedAskers: allowed });
    await expect(botPolicy(url)).resolves.toEqual({ ...values, askers: askers && "111,222" });
  });

  it("never limits who may prompt in the person's DM with the app", () => {
    const url = configurableUrl(chatAppSpaceConfigurator,
      { spaceId: "dm:AAAA1234", displayName: "Ping Bot", askerMode: "selected", askers: "111" });
    expect(url).toBe("https://chat.google.com/app/dm/AAAA1234/Ping%20Bot");
    expect(appPattern.test(url)).toBe(true);
    expect(parseResourceUrl(url)).toEqual({ kind: "chatAppSpace", spaceId: "AAAA1234", displayName: "Ping Bot" });
  });

  it.for([
    "https://chat.google.com/room/AAAA1234",
    "https://chat.google.com/app/room/AAAA1234",
    "https://chat.google.com/app/room/AAAA1234/%E0%A4",
    "https://chat.google.com/app/room/AAAA1234/Bot?askers=111&askers=222",
    "https://chat.google.com/app/room/AAAA1234/Bot?askers=alice@example.com",
    "https://chat.google.com/app/room/AAAA1234/Bot?askers=111,,222",
    `https://chat.google.com/app/room/AAAA1234/Bot?askers=${Array.from({ length: 51 }, () => "111").join(",")}`,
    "https://chat.google.com/app/room/AAAA1234/Bot?other=1",
    "https://chat.google.com/app/room/AAAA1234/Bot#frag",
  ])("prefills nothing from %s, which the server takes for no Chat bot", async url => {
    await expect(botValues(url)).resolves.toEqual({});
    let kind: string | undefined;
    try {
      kind = parseResourceUrl(url).kind;
    } catch {
      kind = undefined;
    }
    expect(kind).not.toBe("chatAppSpace");
  });

  it("prefills nothing from a URL carrying credentials, nor keeps it", async () => {
    await expect(botValues("https://user:pass@chat.google.com/app/room/AAAA1234/Ping%20Bot")).resolves.toEqual({});
  });

  it("reads a room id the URL percent-encodes, as the server does, and nothing from a malformed escape", async () => {
    await expect(botPolicy("https://chat.google.com/app/room/AAAA%31234/Ping%20Bot?askers=111")).resolves.toEqual(
      { spaceId: "room:AAAA1234", displayName: "Ping Bot", askerMode: "selected", askers: "111" });
    expect(parseResourceUrl("https://chat.google.com/app/room/AAAA%31234/Ping%20Bot")).toMatchObject({ spaceId: "AAAA1234" });
    await expect(botValues("https://chat.google.com/app/room/AAAA%ZZ1234/Ping%20Bot")).resolves.toEqual({});
  });

  it("reads a room URL naming the person's DM with the app as that DM, which allows no one", async () => {
    const ui = botUi("DM1");
    const values = await botPolicy("https://chat.google.com/app/room/DM1/Ping%20Bot?askers=111", ui);
    expect(values).toEqual({ spaceId: "dm:DM1", displayName: "Ping Bot", askerMode: "everyone", askers: null });
    expect(ui.asked).toEqual(["listChatSpaces spaces/DM1"]);
    const rendered = botRender(values);
    expect(rendered.of("RadioCards")).toEqual([]);
    expect(rendered.of("MultiAutocomplete")).toEqual([]);
    expect(configurableUrl(chatAppSpaceConfigurator, values)).toBe("https://chat.google.com/app/dm/DM1/Ping%20Bot");
    // Not when that can't be told.
    await expect(botPolicy("https://chat.google.com/app/room/DM1/Ping%20Bot", noUi)).resolves
      .toEqual({ spaceId: "room:DM1", displayName: "Ping Bot", askerMode: "everyone", askers: null });
  });

  it("reads a room URL without looking up the person's DM with the app, which is slow", async () => {
    const ui = botUi("DM1");
    await expect(botPolicy("https://chat.google.com/app/room/ROOM1/Bot?askers=", ui)).resolves
      .toEqual({ spaceId: "room:ROOM1", displayName: "Bot", askerMode: "owner", askers: null });
    expect(ui.asked).toEqual(["listChatSpaces spaces/ROOM1"]);
  });

  // The server limits who may prompt wherever Google says the conversation is a room.
  it("keeps who may prompt from a /dm/ URL naming a room, whatever its spelling", async () => {
    await expect(botPolicy("https://chat.google.com/app/dm/ROOM1/Bot?askers=111", botUi("DM1"))).resolves
      .toEqual({ spaceId: "room:ROOM1", displayName: "Bot", askerMode: "selected", askers: "111" });
    // Unknown, a /dm/ URL is taken for the DM only when it lets anyone prompt.
    await expect(botPolicy("https://chat.google.com/app/dm/ROOM1/Bot?askers=", noUi)).resolves
      .toEqual({ spaceId: "room:ROOM1", displayName: "Bot", askerMode: "owner", askers: null });
    await expect(botPolicy("https://chat.google.com/app/dm/DM1/Bot", noUi)).resolves
      .toEqual({ spaceId: "dm:DM1", displayName: "Bot", askerMode: "everyone", askers: null });
  });

  it.for([
    ["an unchanged legacy DM", "https://chat.google.com/app/room/DM1/Bot", {}, null],
    ["a renamed legacy DM", "https://chat.google.com/app/room/DM1/Bot", { displayName: "Other" },
      "https://chat.google.com/app/dm/DM1/Other"],
    ["unchanged unsorted askers", "https://chat.google.com/app/room/ROOM1/Bot?askers=222,111&cls=1", {}, null],
    ["askers changed and changed back", "https://chat.google.com/app/room/ROOM1/Bot?askers=222,111",
      { askers: "111,222" }, null],
    ["another person chosen", "https://chat.google.com/app/room/ROOM1/Bot?askers=222,111",
      { askers: "111,222,333" }, "https://chat.google.com/app/room/ROOM1/Bot?askers=111,222,333"],
    ["the owner alone chosen instead", "https://chat.google.com/app/room/ROOM1/Bot?askers=222,111",
      { askerMode: "owner" }, "https://chat.google.com/app/room/ROOM1/Bot?askers="],
  ] as const)("saves %s as %s", async ([, url, change, saved]) => {
    const values = { ...await botValues(url, botUi("DM1")), ...change };
    // An unchanged edit saves the URL as it was, so that it rebinds nothing.
    expect(configurableUrl(chatAppSpaceConfigurator, values)).toBe(saved ?? url);
  });

  it.for([
    ["through a search", ["room:ROOM2", null, "room:ROOM1"], "room:ROOM1"],
    ["in a search that moves on", ["room:ROOM2", null, "room:ROOM2"], "room:ROOM2"],
  ] as const)("never keeps a name the server refuses, saving it trimmed, %s", async ([, picks, spaceId]) => {
    const values = await botValues("https://chat.google.com/app/room/ROOM1/Bot%20?askers=");
    expect(values).not.toHaveProperty("originalUrl");
    expect(configurableUrl(chatAppSpaceConfigurator, values)).toBe("https://chat.google.com/app/room/ROOM1/Bot?askers=");
    const picked = botPicks(values, ...picks).values;
    expect(configurableUrl(chatAppSpaceConfigurator, picked))
      .toBe(`https://chat.google.com/app/room/${spaceId.slice("room:".length)}/Bot?askers=`);
  });

  // The person may prompt in any case, so naming them too must not count against the 50.
  it.for([
    ["alone", "?askers=OWNER", { askerMode: "owner", askers: null }],
    ["beside someone", "?askers=OWNER,111", { askerMode: "selected", askers: "111" }],
  ] as const)("prefills an allowlist naming the person %s as without them", async ([, query, expected]) => {
    const url = `https://chat.google.com/app/room/ROOM1/Bot${query}`;
    const values = await botValues(url, botUi(undefined, { owner: "OWNER" }));
    expect(values).toMatchObject(expected);
    expect(configurableUrl(chatAppSpaceConfigurator, values)).toBe(url);
    if (expected.askers) {
      expect(configurableUrl(chatAppSpaceConfigurator, { ...values, askers: "111,222" }))
        .toBe("https://chat.google.com/app/room/ROOM1/Bot?askers=111,222");
    }
  });

  it("keeps who was chosen when a search picks their room again, and forgets them on another", async () => {
    const values = await botValues("https://chat.google.com/app/room/ROOM1/Bot?askers=111");
    const again = botPicks(values, null, "room:ROOM1");
    // Not ready while searching.
    expect(again.ready).toEqual([false, true]);
    expect(again.values).toMatchObject({ spaceId: "room:ROOM1", askerMode: "selected", askers: "111" });
    expect(configurableUrl(chatAppSpaceConfigurator, again.values)).toBe("https://chat.google.com/app/room/ROOM1/Bot?askers=111");

    const moved = botPicks(values, null, "room:ROOM2");
    expect(moved.ready).toEqual([false, false]);
    expect(moved.values).toMatchObject({ spaceId: "room:ROOM2", askerMode: "selected", askers: null, askersSpaceId: "ROOM2" });
  });

  it.for([
    ["the owner alone", "?askers=", "owner", null],
    ["the owner and selected people", "?askers=111,222", "selected", "111,222"],
  ] as const)("keeps a room limited to %s after picking the DM and back, and the limit in another room", async ([, query, askerMode, askers]) => {
    const url = `https://chat.google.com/app/room/AAAA1234/Ping%20Bot${query}`;
    const dm = botPicks(await botValues(url), "dm:DM1");
    expect(dm.ready).toEqual([true]);
    expect(configurableUrl(chatAppSpaceConfigurator, dm.values)).toBe("https://chat.google.com/app/dm/DM1/Ping%20Bot");

    const back = botPicks(dm.values, "room:AAAA1234");
    expect(back.ready).toEqual([true]);
    expect(back.values).toMatchObject({ spaceId: "room:AAAA1234", askerMode, askers });
    expect(configurableUrl(chatAppSpaceConfigurator, back.values)).toBe(url);

    const other = botPicks(back.values, "room:BBBB5678");
    expect(other.values).toMatchObject({ spaceId: "room:BBBB5678", askerMode, askers: null, askersSpaceId: "BBBB5678" });
  });

  it("lets a saved allowlist be kept or cut where Google Chat refuses to list the members", async () => {
    const ui = botUi(undefined, { rosterUnavailable: true });
    const values = await botValues("https://chat.google.com/app/room/ROOM1/Bot?askers=111,222", ui);
    // Told as soon as the names of those chosen are looked up, before anyone searches.
    const opening = botRender(values, botUi(undefined, { rosterUnavailable: true }));
    await expect(opening.of("MultiAutocomplete")[0].props.resolveOptions(["111", "222"])).resolves.toEqual([]);
    expect(opening.set).toEqual([{ rosterUnavailableSpaces: "ROOM1", rosterTruncatedSpaces: null, externalSpaces: null }]);
    expect(rosterNotice({ ...values, ...opening.set[0] }, ui)).toBe(REFUSED);

    const loading = botRender(values, ui);
    // Told in an announced notice, not as a failed search, while the chips stay.
    await expect(loading.of("MultiAutocomplete")[0].props.loadOptions("al")).resolves.toEqual([]);
    expect(loading.set).toEqual([{ rosterUnavailableSpaces: "ROOM1", rosterTruncatedSpaces: null, externalSpaces: null }]);

    const refused = { ...values, rosterUnavailableSpaces: "ROOM1" };
    expect(allowedPeople(refused, ui)).toBe("2 chosen. They and you can prompt this gadget.");
    expect(rosterNotice(refused, ui)).toBe(REFUSED);
    const cut = botRender(refused, ui);
    cut.of("MultiAutocomplete")[0].props.onChange("111");
    expect(cut.set).toEqual([{ askers: "111", askersSpaceId: "ROOM1" }]);
    expect(botReady({ ...refused, askers: "111" })).toBe(true);
    expect(configurableUrl(chatAppSpaceConfigurator, { ...refused, askers: "111" }))
      .toBe("https://chat.google.com/app/room/ROOM1/Bot?askers=111");

    const none = { ...refused, askers: null };
    expect(botReady(none)).toBe(false);
    expect(allowedPeople(none, ui)).toBe("Choose at least one person, or choose Only you.");
    expect(rosterNotice(none, ui)).toBe(REFUSED);
    // Not once another way of choosing who can prompt needs no list.
    expect(rosterNotice({ ...none, askerMode: "owner" }, ui)).toBe("");
  });

  it("keeps telling a room whose member list Chat refused, after another room and back", async () => {
    const ui = { ...botUi(), async searchChatSpaceMembers(spaceId: string) {
      return spaceId === "ROOMA" ? { members: [], rosterUnavailable: true } : { members: [] };
    } };
    let values: Record<string, unknown> = { spaceId: "room:ROOMA", displayName: "Bot", askerMode: "selected", askersSpaceId: "ROOMA" };
    values = { ...values, ...await loadMembers(values, ui) };
    values = botPicks(values, "room:ROOMB").values;
    expect(await loadMembers(values, ui)).toEqual({});
    expect(rosterNotice(values, ui)).toBe("");
    values = botPicks(values, "room:ROOMA").values;
    expect(rosterNotice(values, ui)).toBe(REFUSED);
  });

  it("marks only the room whose member list Chat refused, however late it says so", async () => {
    const refusingA = Promise.withResolvers<{ members: never[]; rosterUnavailable: boolean }>();
    const ui = { ...botUi(), searchChatSpaceMembers(spaceId: string) {
      return spaceId === "ROOMA" ? refusingA.promise : Promise.resolve({ members: [] });
    } };
    let values: Record<string, unknown> = { spaceId: "room:ROOMA", displayName: "Bot", askerMode: "selected", askersSpaceId: "ROOMA" };
    const lateA = loadMembers(values, ui);
    values = botPicks(values, "room:ROOMB").values;
    values = { ...values, ...await loadMembers(values, ui) };
    refusingA.resolve({ members: [], rosterUnavailable: true });
    values = { ...values, ...await lateA };

    expect(rosterNotice(values, ui)).toBe("");
    expect(rosterNotice(botPicks(values, "room:ROOMA").values, ui)).toBe(REFUSED);
  });

  it("keeps what a later search said of the member list when an earlier lookup of those chosen answers after it", async () => {
    const lookup = Promise.withResolvers<{ members: never[] }>();
    const ui = { ...botUi(undefined, { rosterUnavailable: true }), resolveChatSpaceMembers: () => lookup.promise };
    const values = { spaceId: "room:ROOMA", displayName: "Bot", askerMode: "selected", askers: "111", askersSpaceId: "ROOMA" };
    const opening = botRender(values, ui);
    const [list] = opening.of("MultiAutocomplete");
    const resolved = list.props.resolveOptions(["111"]);
    await list.props.loadOptions("");
    lookup.resolve({ members: [] });
    await resolved;
    expect(opening.set).toEqual([{ rosterUnavailableSpaces: "ROOMA", rosterTruncatedSpaces: null, externalSpaces: null }]);
  });

  it("is not ready with a room found to allow people outside the organization, whoever may prompt, and says to pick another", async () => {
    const ui = { ...botUi(), async searchChatSpaceMembers(spaceId: string) {
      return spaceId === "ROOMA" ? { members: [], externalUsersAllowed: true } : { members: [] };
    } };
    let values: Record<string, unknown> = {
      spaceId: "room:ROOMA", displayName: "Bot", askerMode: "selected", askers: "111", askersSpaceId: "ROOMA",
    };
    expect(botReady(values)).toBe(true);
    values = { ...values, ...await loadMembers(values, ui) };
    for (const askerMode of ["selected", "owner", "everyone"]) {
      expect(botReady({ ...values, askerMode })).toBe(false);
      expect(rosterNotice({ ...values, askerMode }, ui)).toBe(
        "This conversation allows people outside your organization, so a gadget can't answer in it. Pick another conversation.");
    }
    const other = botPicks({ ...values, askerMode: "owner" }, "room:ROOMB");
    expect(other.ready).toEqual([true]);
    expect(rosterNotice(other.values, ui)).toBe("");
  });

  it("says search may miss people only in a room with more members than were read", async () => {
    const ui = { ...botUi(), async searchChatSpaceMembers(spaceId: string) {
      return spaceId === "ROOMA" ? { members: [], rosterTruncated: true } : { members: [] };
    } };
    const note = "Search may not include everyone in this conversation.";
    let values: Record<string, unknown> = { spaceId: "room:ROOMA", displayName: "Bot", askerMode: "selected", askersSpaceId: "ROOMA" };
    expect(rosterNotice(values, ui)).toBe("");
    values = { ...values, ...await loadMembers(values, ui) };
    expect(values.rosterTruncatedSpaces).toBe("ROOMA");
    expect(rosterNotice(values, ui)).toBe(note);
    expect(allowedPeople({ ...values, askers: "111" }, ui)).toBe("1 chosen. They and you can prompt this gadget.");
    values = botPicks(values, "room:ROOMB").values;
    expect(await loadMembers(values, ui)).toEqual({});
    expect(rosterNotice(values, ui)).toBe("");
  });

  // Ready exactly when the server would accept the URL it mints, so a name it refuses is caught
  // in the form rather than after the user has added the connection; the form says why in the
  // server's words, or else shows the prefix that addresses the gadget.
  it.for([
    "Deploy Status", "Ping-Bot 2", "x".repeat(40), "Name ", "help", "Ask", "APPROVE", "Help-", "new", "Update",
    "platform", "a*b", "",
    "  ", "-lead", "x".repeat(41), "Ünicode", "Release status (staging)",
  ])("is ready for the name %j exactly when the server accepts it, and says why not", displayName => {
    const values = { spaceId: "room:AAAA1234", displayName };
    let accepted = true;
    try {
      parseResourceUrl(configurableUrl(chatAppSpaceConfigurator, values));
    } catch {
      accepted = false;
    }
    expect(botReady(values)).toBe(accepted);
    let hint = `People address this gadget as \`${chatBotSlug(displayName.trim())}:\``;
    try {
      validateChatBotName(displayName.trim());
    } catch (error) {
      hint = (error as Error).message;
    }
    const rendered = JSON.stringify(chatAppSpaceConfigurator.render!({ values, setValues() {}, ui: noUi } as never));
    expect(rendered).toContain(JSON.stringify(hint).slice(1, -1));
  });

  it.for([
    ["only the owner", "room:AAAA1234", "owner", null, true],
    ["nobody chosen", "room:AAAA1234", "selected", null, false],
    ["50 chosen", "room:AAAA1234", "selected", ids(50), true],
    ["51 chosen", "room:AAAA1234", "selected", ids(51), false],
    ["an email chosen", "room:AAAA1234", "selected", "alice@example.com", false],
    ["51 chosen in the DM, where none count", "dm:AAAA1234", "selected", ids(51), true],
  ] as const)("is ready with %s exactly when it means what was asked", ([, spaceId, askerMode, askers, ready]) => {
    const values = { spaceId, displayName: "Ping Bot", askerMode, askers };
    expect(botReady(values)).toBe(ready);
    if (ready) expect(() => parseResourceUrl(configurableUrl(chatAppSpaceConfigurator, values))).not.toThrow();
  });

  it("is not ready without a conversation", () => {
    expect(botReady({ displayName: "Ping Bot" })).toBe(false);
  });

  it("warns that anyone in the conversation can prompt the gadget and see replies that may skip review", () => {
    const copy = renderedCopy(chatAppSpaceConfigurator);
    expect(copy).toContain(
      "Anyone in this conversation can @mention Cloudflare OS to prompt this gadget, and everyone there sees its replies.");
    expect(copy).toContain("They follow your Workshop's approval settings, so they may post without your review");
  });

  it("says who can prompt, and the name, stay as they were for a hook already on, without promising an edit changes them", () => {
    const copy = renderedCopy(chatAppSpaceConfigurator);
    expect(copy).toContain("editing this connection leaves that hook as it was, and turning it on again brings back what it had.");
    expect(copy).toContain("To change them, turn off its hook and remove this connection, then connect again");
    expect(copy).not.toContain("turn on its new hook");
    const [who] = botRender({ spaceId: "room:AAAA1234" }).of("Field").filter(field => field.props.label === "Who can prompt this gadget");
    expect(who.props.description).toBe(
      "You are always allowed. Fixed once the gadget's hook is on: to change it, turn off the hook and connect again.");
  });

  it("offers to limit who can prompt in a room, listing its members only to choose from", async () => {
    expect(botRender({}).of("RadioCards")).toEqual([]);
    const everyone = botRender({ spaceId: "room:AAAA1234" });
    const cards = cardsOf(everyone, "Who can prompt this gadget")!;
    expect(cards.props.value).toBe("everyone");
    expect(cards.props.options.map((option: { value: string; title: string }) => [option.value, option.title])).toEqual([
      ["everyone", "Anyone in this conversation"], ["owner", "Only you"], ["selected", "Only you and selected people"],
    ]);
    expect(cards.props.options[2].description).toBe(
      "Only you and up to 50 people you pick below can prompt this gadget. Replies remain visible to the whole conversation.");
    expect(everyone.of("MultiAutocomplete")).toEqual([]);
    cards.props.onChange("selected");
    expect(everyone.set).toEqual([{ askerMode: "selected" }]);

    // The owner alone needs no one listed, so it works where the members can't be.
    const owner = botRender({ spaceId: "room:AAAA1234", askerMode: "owner" });
    expect(owner.of("MultiAutocomplete")).toEqual([]);
    expect(owner.copy).toContain("Only you can @mention Cloudflare OS to prompt this gadget");

    const ui = botUi();
    const selected = botRender({ spaceId: "room:AAAA1234", askerMode: "selected" }, ui);
    expect(selected.copy).toContain("everyone in this conversation sees its replies and status messages");
    expect(selected.copy).toContain("Choose at least one person, or choose Only you.");
    const [list] = selected.of("MultiAutocomplete");
    expect(list.props).toMatchObject({ name: "members:AAAA1234", placeholder: "Search people in this conversation..." });
    await expect(list.props.loadOptions("ali")).resolves.toEqual([{ value: "111", title: "Alice" }]);
    await expect(list.props.resolveOptions(["111", "222"])).resolves.toEqual([{ value: "111", title: "Alice" }]);
    expect(ui.asked).toEqual(["searchChatSpaceMembers AAAA1234 ali", "resolveChatSpaceMembers AAAA1234 111,222"]);
    expect(selected.set).toEqual([]);
    expect(botRender({ spaceId: "room:AAAA1234", askerMode: "selected", askers: ids(51) }).copy)
      .toContain("51 chosen. Choose at most 50.");
  });

  it.for([
    ["everyone", { askerMode: "everyone", askers: null }, "?mode=all", {}],
    ["two people", { askerMode: "selected", askers: "222,111" }, "?askers=111,222&mode=all",
      { allowedAskers: ["users/111", "users/222"] }],
  ] as const)("mints and reads back an Always-listening URL for %s, its parameters always in one order", async ([, who, query, allowed]) => {
    const url = configurableUrl(chatAppSpaceConfigurator, { spaceId: "room:AAAA1234", displayName: "Bot", mode: "all", ...who });
    expect(url).toBe(`https://chat.google.com/app/room/AAAA1234/Bot${query}`);
    expect(appPattern.test(url)).toBe(true);
    expect(parseResourceUrl(url)).toEqual(
      { kind: "chatAppSpace", spaceId: "AAAA1234", displayName: "Bot", listenAll: true, ...allowed });
    const values = await botValues(url);
    expect(values).toMatchObject({ mode: "all", askerMode: who.askerMode });
    expect(botReady(values)).toBe(true);
    expect(configurableUrl(chatAppSpaceConfigurator, values)).toBe(url);
    // Changing the mode drops only that.
    expect(configurableUrl(chatAppSpaceConfigurator, { ...values, mode: null })).toBe(url.replace(/[?&]mode=all/, ""));
  });

  it.for([
    "https://chat.google.com/app/room/AAAA1234/Bot?mode=mention",
    "https://chat.google.com/app/room/AAAA1234/Bot?mode=",
    "https://chat.google.com/app/room/AAAA1234/Bot?mode=all&mode=all",
    "https://chat.google.com/app/dm/AAAA1234/Bot?mode=all",
  ])("prefills nothing from %s, whose mode the server refuses", async url => {
    await expect(botValues(url)).resolves.toEqual({});
    expect(() => parseResourceUrl(url)).toThrow(/^A Google Chat bot URL's mode /);
  });

  it("offers Always listening in a room, off to begin with, and warns of what it costs once chosen", () => {
    const mention = botRender({ spaceId: "room:AAAA1234" });
    const cards = cardsOf(mention, "When this gadget answers")!;
    expect(cards.props.value).toBe("mention");
    expect(cards.props.options.map((option: { title: string; disabled?: boolean }) => [option.title, !!option.disabled]))
      .toEqual([["When @mentioned", false], ["Always listening", false]]);
    expect(mention.of("Notice")).toHaveLength(1);
    cards.props.onChange("all");
    expect(mention.set).toEqual([{ mode: "all" }]);

    const listening = botRender({ spaceId: "room:AAAA1234", mode: "all" });
    expect(cardsOf(listening, "When this gadget answers")!.props.value).toBe("all");
    // Everyone may still prompt it unless the person says otherwise.
    expect(cardsOf(listening, "Who can prompt this gadget")!.props.value).toBe("everyone");
    // A caution, not a failure.
    const [, warning] = listening.of("Notice");
    expect(warning.props.tone).toBe("info");
    for (const part of ["every message", "costs more", "false positives", "post automatically without your review",
      "When @mentioned suits most gadgets", "can't be edited once connected"]) expect(text(warning)).toContain(part);
    expect(listening.copy).not.toContain("can @mention Cloudflare OS to prompt this gadget");
  });

  it("offers no Always listening in the person's DM with the app, nor mints it there", async () => {
    const values = { spaceId: "dm:DM1", displayName: "Bot", mode: "all" };
    const dm = botRender(values);
    expect(dm.of("RadioCards")).toEqual([]);
    expect(dm.of("Notice")).toHaveLength(1);
    expect(configurableUrl(chatAppSpaceConfigurator, values)).toBe("https://chat.google.com/app/dm/DM1/Bot");
    // Nor keeps a room's URL asking for it that turns out to name the DM.
    const saved = await botValues("https://chat.google.com/app/room/DM1/Bot?mode=all", botUi("DM1"));
    expect(configurableUrl(chatAppSpaceConfigurator, saved)).toBe("https://chat.google.com/app/dm/DM1/Bot");
  });

  it("disables Always listening on a new connection where the deployment can't offer it", async () => {
    const ui = botUi(undefined, { listenAvailable: false });
    const offer = await chatAppSpaceConfigurator.initialValuesWithoutResourceUrl!({ ui: ui as never });
    const values = { ...offer, spaceId: "room:AAAA1234", displayName: "Bot" };
    const cards = cardsOf(botRender(values), "When this gadget answers")!;
    expect(cards.props.value).toBe("mention");
    expect(cards.props.options[1]).toMatchObject({ title: "Always listening", disabled: true });
    expect(botReady(values)).toBe(true);
    await expect(chatAppSpaceConfigurator.initialValuesWithoutResourceUrl!({ ui: botUi() as never })).resolves.toEqual({});
  });

  it("keeps a saved connection Always listening where the deployment no longer offers it, saying so, until its owner chooses", async () => {
    const url = "https://chat.google.com/app/room/AAAA1234/Bot?askers=&mode=all";
    const values = await botValues(url, botUi(undefined, { listenAvailable: false }));
    expect(configurableUrl(chatAppSpaceConfigurator, values)).toBe(url);
    expect(botReady(values)).toBe(false);
    const rendered = botRender(values);
    expect(rendered.of("Notice").filter(notice => notice.props.tone === "error").map(text))
      .toEqual([expect.stringContaining("Always listening is not available")]);
    // Nothing is shown as chosen in its place.
    const cards = cardsOf(rendered, "When this gadget answers")!;
    expect(cards.props.value).toBeNull();
    cards.props.onChange("mention");
    const changed = { ...values, ...rendered.set[0] };
    expect(botReady(changed)).toBe(true);
    expect(configurableUrl(chatAppSpaceConfigurator, changed)).toBe("https://chat.google.com/app/room/AAAA1234/Bot?askers=");
  });

  it("offers no limit in the person's DM with the app", () => {
    const dm = botRender({ spaceId: "dm:AAAA1234", askerMode: "selected", askers: "111" });
    expect(dm.of("RadioCards")).toEqual([]);
    expect(dm.of("MultiAutocomplete")).toEqual([]);
    expect(dm.copy).toContain("Anyone in this conversation can @mention Cloudflare OS");
  });

  it("forgets who was chosen on picking another room, but not on picking the DM, which allows anyone", () => {
    const rendered = botRender({ spaceId: "room:AAAA1234", askerMode: "selected", askers: "111", askersSpaceId: "AAAA1234" });
    const [picker] = rendered.of("Autocomplete");
    picker.props.onChange("room:AAAA1234");
    picker.props.onChange("room:BBBB5678");
    picker.props.onChange("dm:DM1");
    expect(rendered.set).toEqual([
      {},
      { spaceId: "room:BBBB5678", askers: null, askersSpaceId: "BBBB5678" },
      { spaceId: "dm:DM1" },
    ]);
  });

  it("lists the person's DM with the app once, when a search finds it too", async () => {
    const dm = { value: "dm:DM1", title: "Direct message with Cloudflare OS" };
    const space = { value: "room:SPACE1", title: "Project" };
    const ui = { async findAppDm() { return [dm]; }, async listChatSpaces() { return [dm, space]; } };
    await expect(botRender({}, ui).of("Autocomplete")[0].props.loadOptions("")).resolves.toEqual([dm, space]);
  });

  it("still lists the rooms when the person's DM with the app can't be looked up", async () => {
    const space = { value: "room:SPACE1", title: "Project" };
    const ui = { async findAppDm() { throw new Error("no app token"); }, async listChatSpaces() { return [space]; } };
    await expect(botRender({}, ui).of("Autocomplete")[0].props.loadOptions("")).resolves.toEqual([space]);
  });

  // The app answers only in conversations it was added to, and in the person's own DM with it.
  it.for([
    ["", true],
    ["  direct  ", true],
    ["Cloudflare", true],
    ["bob@example.com", false],
    ["Project", false],
  ] as const)("offers the person's DM with the app for the search %j: %s", async ([query, offered]) => {
    const asked: string[] = [];
    const dm = { value: "dm:DM1", title: "Direct message with Cloudflare OS" };
    const space = { value: "room:SPACE1", title: "Project" };
    const ui = {
      async findAppDm() { asked.push("findAppDm"); return [dm]; },
      async listChatSpaces(search: string) { asked.push(`listChatSpaces ${search}`); return [space]; },
    };
    const [picker] = botRender({}, ui).of("Autocomplete");

    expect(picker.props.placeholder).toBe("Search by name, or paste a Chat URL or spaces/ID...");
    await expect(picker.props.loadOptions(query)).resolves.toEqual(offered ? [dm, space] : [space]);
    expect(asked).toEqual([...(offered ? ["findAppDm"] : []), `listChatSpaces ${query}`]);
  });
});

describe("Drive configurator URLs", () => {
  const driveValues = (resourceUrl: string) => driveConfigurator.initialValuesFromResourceUrl({
    resourceUrl, resourceUrlPattern: GOOGLE_DRIVE_RESOURCE.urlPattern, ui: noUi,
  });

  // Reading a read and write URL back asks whether the deployment offers that level and whether
  // the account allows changes, which `noUi` refuses.
  const allowed = {
    offersWriteAccess: async () => true,
    getWriteAccess: async () => ({ grant: "g", held: true }),
  } as never;
  const writeValues = (resourceUrl: string) => driveConfigurator.initialValuesFromResourceUrl({
    resourceUrl, resourceUrlPattern: GOOGLE_DRIVE_RESOURCE.urlPattern, ui: allowed,
  });

  // The module mints the parameter only once it has heard that the deployment offers read and
  // write, and a mint cannot ask: its `ui` refuses every call. Reading a URL back asks, and the
  // module keeps the answer for every case below.
  beforeAll(async () => {
    await expect(writeValues("https://drive.google.com/drive/my-drive?access=write"))
      .resolves.toEqual({ target: "drive", access: "write" });
  });

  it.for([
    ["the whole account", "drive", { kind: "driveAccount" }],
    ["a folder", "folder:folder/id with spaces", { kind: "driveFolder", folderId: "folder/id with spaces" }],
    ["a file", "file:file/id with spaces", { kind: "driveFile", fileId: "file/id with spaces" }],
  ] as const)("mints %s, and reads the URL back into the same choice", async ([, target, parsed]) => {
    let url = configurableUrl(driveConfigurator, { target });
    expect(parseResourceUrl(url)).toEqual(parsed);
    // A URL that does not ask for Read and write reads back as Read only, over the dialog's default.
    await expect(driveValues(url)).resolves.toEqual({ target, access: null });
  });

  it("mints the natural Drive folder URL", () => {
    expect(configurableUrl(driveConfigurator, { target: "folder:FOLDER123" }))
      .toBe("https://drive.google.com/drive/folders/FOLDER123");
  });

  it("reads a pasted sharing link", async () => {
    await expect(driveValues("https://drive.google.com/file/d/F1/view?usp=sharing")).resolves.toEqual({ target: "file:F1", access: null });
    await expect(driveValues("https://drive.google.com/drive/folders/D1/")).resolves.toEqual({ target: "folder:D1", access: null });
  });

  it("refuses to mint without a choice, or for a grouping, which is not a resource", () => {
    expect(() => configurableUrl(driveConfigurator, { target: null })).toThrow("Choose what to connect.");
    expect(() => configurableUrl(driveConfigurator, { target: "shared-with-me" })).toThrow();
  });

  it.for([
    ["the whole account", "drive", { kind: "driveAccount" }, GOOGLE_DRIVE_RESOURCE],
    [
      "a folder", "folder:folder/id with spaces", { kind: "driveFolder", folderId: "folder/id with spaces" },
      GOOGLE_DRIVE_FOLDER_RESOURCE,
    ],
    [
      "a file", "file:file/id with spaces", { kind: "driveFile", fileId: "file/id with spaces" },
      GOOGLE_DRIVE_FILE_RESOURCE,
    ],
  ] as const)("mints Read and write as ?access=write for %s, and reads the URL back into the same choice", async ([, target, parsed, resource]) => {
    let url = configurableUrl(driveConfigurator, { target, access: "write" });
    expect(url).toMatch(/\?access=write$/);
    expect(parseResourceUrl(url)).toEqual({ ...parsed, access: "write" });
    expect(new URLPattern(resource.urlPattern).test(url), url).toBe(true);
    await expect(writeValues(url)).resolves.toEqual({ target, access: "write" });
  });

  it("mints no parameter for Read only", () => {
    for (let access of [undefined, null, "read", "WRITE"]) {
      let url = configurableUrl(driveConfigurator, { target: "folder:F1", ...(access === undefined ? {} : { access }) });
      expect(url, String(access)).toBe("https://drive.google.com/drive/folders/F1");
      expect("access" in parseResourceUrl(url), String(access)).toBe(false);
    }
  });

  it("reads the parameter exactly as the server does", async () => {
    for (let query of [
      "?access=write", "?access=WRITE", "?access=", "?access=read&access=write", "?access=write&access=read",
      "?usp=sharing&access=write",
    ]) {
      let url = `https://drive.google.com/drive/folders/F1${query}`;
      let parsed = parseResourceUrl(url);
      expect((await writeValues(url) as { access?: unknown }).access === "write", query).toBe("access" in parsed && parsed.access === "write");
    }
  });

  it("never puts the parameter on an editable type's URL", () => {
    expect(configurableUrl(driveConfigurator, { target: "doc:D1", checked: "doc:D1", access: "write" }))
      .toBe("https://docs.google.com/document/d/D1/edit");
  });

  // The picker offers the whole account, folders and files, but the Workshop may ask for only one of
  // them, as a blueprint's folder binding does. The configurator copies each pattern, so each is
  // checked against its resource.
  it("is ready only for a type the Workshop accepts, or any type when it does not say", () => {
    let ready = (target: string, accepted?: string[]) =>
      driveConfigurator.isReady({ values: { target }, acceptedResourceUrlPatterns: accepted });
    let folderOnly = [GOOGLE_DRIVE_FOLDER_RESOURCE.urlPattern];
    expect(ready("folder:D1", folderOnly)).toBe(true);
    expect(ready("file:F1", folderOnly)).toBe(false);
    expect(ready("drive", folderOnly)).toBe(false);
    expect(ready("drive", [GOOGLE_DRIVE_RESOURCE.urlPattern])).toBe(true);
    expect(ready("file:F1", [GOOGLE_DRIVE_FILE_RESOURCE.urlPattern])).toBe(true);
    expect(ready("file:F1")).toBe(true);
    expect(ready("shared-drives")).toBe(false);
  });
});

describe("BigQuery configurator URLs", () => {
  const url = (values: Record<string, unknown>) => bigQueryConfigurator.resourceUrl({ values, ui: noUi });
  const values = (resourceUrl: string) => bigQueryConfigurator.initialValuesFromResourceUrl({
    resourceUrl, resourceUrlPattern: BIGQUERY_RESOURCE.urlPattern, ui: noUi,
  });

  type Target = { projectId: string; datasetId?: string; tableId?: string; queryProjectId?: string };
  it.each<[{ target: string; queryProject?: string }, Target]>([
    [{ target: "project:example.com:warehouse" }, { projectId: "example.com:warehouse" }],
    [{ target: "dataset:mine/sales" }, { projectId: "mine", datasetId: "sales" }],
    [{ target: "table:mine/sales/orders", queryProject: "mine" }, { projectId: "mine", datasetId: "sales", tableId: "orders" }],
    [{ target: "dataset:theirs/events", queryProject: "mine" }, { projectId: "theirs", datasetId: "events", queryProjectId: "mine" }],
  ])("mints %o as the capability the backend reads, and reads it back", (chosen, target) => {
    const minted = url(chosen);
    expect(parseResourceUrl(minted)).toEqual({ kind: "bigquery", datasetId: undefined, tableId: undefined, queryProjectId: undefined, ...target });
    // The data project itself is the default, so naming it as the query project leaves no mark.
    expect(values(minted)).toEqual({ target: chosen.target, queryProject: target.queryProjectId ?? null });
    expect(new URLPattern(BIGQUERY_RESOURCE.urlPattern).test(minted)).toBe(true);
  });
});

describe("Google Tasks configurator URLs", () => {
  const both = [GOOGLE_TASKS_RESOURCE.urlPattern, GOOGLE_TASK_LIST_RESOURCE.urlPattern];
  const listOnly = [GOOGLE_TASK_LIST_RESOURCE.urlPattern];
  const accountOnly = [GOOGLE_TASKS_RESOURCE.urlPattern];

  const makeUi = (defaultId = "real-default-id", existing = new Set(["real-default-id", "list-1", "list:colon"])): TasksConfiguratorRpc => ({
    listTaskLists: async () => [],
    getDefaultTaskListId: async () => defaultId,
    hasTaskList: async id => existing.has(id),
  });

  it("round-trips account and concrete task list URLs", async () => {
    const ui = makeUi();
    const accountMinted = tasksConfigurator.resourceUrl!({
      values: { mode: "account", listId: null },
      acceptedResourceUrlPatterns: both,
      ui: noUi,
    });
    expect(accountMinted).toBe("https://tasks.google.com/#");
    expect(parseResourceUrl(accountMinted)).toEqual({ kind: "tasksAccount" });
    expect(new URLPattern(GOOGLE_TASKS_RESOURCE.urlPattern).test(accountMinted)).toBe(true);
    expect(await tasksConfigurator.initialValuesFromResourceUrl!({
      resourceUrl: accountMinted,
      resourceUrlPattern: GOOGLE_TASKS_RESOURCE.urlPattern,
      acceptedResourceUrlPatterns: both,
      ui,
    })).toEqual({ mode: "account", listId: null });

    const listMinted = tasksConfigurator.resourceUrl!({
      values: { mode: "list", listId: "list:colon" },
      acceptedResourceUrlPatterns: both,
      ui: noUi,
    });
    expect(listMinted).toBe("https://tasks.google.com/#list/list%3Acolon");
    expect(parseResourceUrl(listMinted)).toEqual({ kind: "taskList", listId: "list:colon" });
    expect(new URLPattern(GOOGLE_TASK_LIST_RESOURCE.urlPattern).test(listMinted)).toBe(true);
    expect(await tasksConfigurator.initialValuesFromResourceUrl!({
      resourceUrl: listMinted,
      resourceUrlPattern: GOOGLE_TASK_LIST_RESOURCE.urlPattern,
      acceptedResourceUrlPatterns: both,
      ui,
    })).toEqual({ mode: "list", listId: "list:colon" });
  });

  it("resolves #list/@default to a concrete ID and keeps list mode when lookup fails", async () => {
    const ui = makeUi("concrete-default-42");
    expect(await tasksConfigurator.initialValuesFromResourceUrl!({
      resourceUrl: "https://tasks.google.com/#list/@default",
      resourceUrlPattern: GOOGLE_TASK_LIST_RESOURCE.urlPattern,
      acceptedResourceUrlPatterns: both,
      ui,
    })).toEqual({ mode: "list", listId: "concrete-default-42" });

    const failingUi: TasksConfiguratorRpc = {
      listTaskLists: async () => [],
      getDefaultTaskListId: async () => { throw new Error("network"); },
      hasTaskList: async () => false,
    };
    // Must stay in list mode with null listId (never silently widen to account mode).
    expect(await tasksConfigurator.initialValuesFromResourceUrl!({
      resourceUrl: "https://tasks.google.com/#list/@default",
      resourceUrlPattern: GOOGLE_TASK_LIST_RESOURCE.urlPattern,
      acceptedResourceUrlPatterns: both,
      ui: failingUi,
    })).toEqual({ mode: "list", listId: null });
    expect(await tasksConfigurator.initialValuesFromResourceUrl!({
      resourceUrl: "https://tasks.google.com/#list/missing-id",
      resourceUrlPattern: GOOGLE_TASK_LIST_RESOURCE.urlPattern,
      acceptedResourceUrlPatterns: both,
      ui: failingUi,
    })).toEqual({ mode: "list", listId: null });
  });

  it("enforces acceptedResourceUrlPatterns and rejects @default in isReady/resourceUrl", () => {
    expect(tasksConfigurator.isReady!({
      values: { mode: "account", listId: null }, acceptedResourceUrlPatterns: listOnly,
    })).toBe(false);
    expect(tasksConfigurator.isReady!({
      values: { mode: "list", listId: "@default" }, acceptedResourceUrlPatterns: listOnly,
    })).toBe(false);
    expect(tasksConfigurator.isReady!({
      values: { mode: "list", listId: "list-1" }, acceptedResourceUrlPatterns: listOnly,
    })).toBe(true);
    // A seeded or explicit list mode must stay blocked when only tasks-account is accepted (never widen).
    expect(tasksConfigurator.isReady!({
      values: { mode: "list", listId: "list-1" }, acceptedResourceUrlPatterns: accountOnly,
    })).toBe(false);
    expect(() => tasksConfigurator.resourceUrl!({
      values: { mode: "list", listId: "list-1" }, acceptedResourceUrlPatterns: accountOnly, ui: noUi,
    })).toThrow(/Google Task List/);

    // Unset mode never auto-readies account-wide access: with both scopes it defaults to list
    // mode (requires a concrete listId), and with accountOnly (e.g. a type-only task-list request
    // on an account holding only tasks-account) it stays not-ready until the user explicitly
    // chooses mode: "account".
    expect(tasksConfigurator.isReady!({
      values: { mode: null, listId: null }, acceptedResourceUrlPatterns: both,
    })).toBe(false);
    expect(tasksConfigurator.isReady!({
      values: { mode: null, listId: "list-1" }, acceptedResourceUrlPatterns: both,
    })).toBe(true);
    expect(tasksConfigurator.resourceUrl!({
      values: { mode: null, listId: "list-1" }, acceptedResourceUrlPatterns: both, ui: noUi,
    })).toBe("https://tasks.google.com/#list/list-1");
    expect(tasksConfigurator.isReady!({
      values: { mode: null, listId: null }, acceptedResourceUrlPatterns: accountOnly,
    })).toBe(false);
    expect(() => tasksConfigurator.resourceUrl!({
      values: { mode: null, listId: null }, acceptedResourceUrlPatterns: accountOnly, ui: noUi,
    })).toThrow(/access scope/);
    expect(tasksConfigurator.isReady!({
      values: { mode: "account", listId: null }, acceptedResourceUrlPatterns: accountOnly,
    })).toBe(true);
    expect(tasksConfigurator.resourceUrl!({
      values: { mode: "account", listId: null }, acceptedResourceUrlPatterns: accountOnly, ui: noUi,
    })).toBe("https://tasks.google.com/#");
    expect(tasksConfigurator.isReady!({
      values: { mode: null, listId: "list-1" }, acceptedResourceUrlPatterns: listOnly,
    })).toBe(true);
    expect(tasksConfigurator.resourceUrl!({
      values: { mode: null, listId: "list-1" }, acceptedResourceUrlPatterns: listOnly, ui: noUi,
    })).toBe("https://tasks.google.com/#list/list-1");
  });
});
