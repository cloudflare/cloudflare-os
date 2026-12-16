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
import { nodes } from "./configurator-tree";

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

const botValues = (resourceUrl: string) => chatAppSpaceConfigurator.initialValuesFromResourceUrl!({
  resourceUrl, resourceUrlPattern: GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern, ui: noUi,
});
const botReady = (values: Record<string, unknown>) =>
  chatAppSpaceConfigurator.isReady!({ values, ui: noUi } as never);

describe("Google Chat bot configurator URLs", () => {
  it("mints a URL the server parses back, with the name as typed less its edges", () => {
    const url = configurableUrl(chatAppSpaceConfigurator, { spaceId: "AAAA1234", displayName: " Deploy Status " });
    expect(url).toBe("https://chat.google.com/app/room/AAAA1234/Deploy%20Status");
    expect(parseResourceUrl(url)).toEqual({ kind: "chatAppSpace", spaceId: "AAAA1234", displayName: "Deploy Status" });
  });

  it("round-trips its own URL back to the same values", () => {
    const values = { spaceId: "AAAA1234", displayName: "Ping-Bot 2" };
    expect(botValues(configurableUrl(chatAppSpaceConfigurator, values))).toEqual(values);
    expect(botValues("https://chat.google.com/app/dm/AAAA1234/Ping%20Bot")).toEqual({ spaceId: "AAAA1234", displayName: "Ping Bot" });
  });

  it.for([
    "https://chat.google.com/room/AAAA1234",
    "https://chat.google.com/app/room/AAAA1234",
    "https://chat.google.com/app/room/AAAA1234/%E0%A4",
  ])("prefills nothing from %s", url => {
    expect(botValues(url)).toEqual({});
  });

  // Ready exactly when the server would accept the URL it mints, so a name it refuses is caught
  // in the form rather than after the user has added the connection; the form says why in the
  // server's words, or else shows the prefix that addresses the gadget.
  it.for([
    "Deploy Status", "Ping-Bot 2", "x".repeat(40), "Name ", "help", "Ask", "APPROVE", "Help-", "new", "Update",
    "platform", "a*b", "",
    "  ", "-lead", "x".repeat(41), "Ünicode", "Release status (staging)",
  ])("is ready for the name %j exactly when the server accepts it, and says why not", displayName => {
    const values = { spaceId: "AAAA1234", displayName };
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

  it("is not ready without a conversation", () => {
    expect(botReady({ displayName: "Ping Bot" })).toBe(false);
  });

  it("warns that anyone in the conversation can prompt the gadget and see replies that may skip review", () => {
    const copy = renderedCopy(chatAppSpaceConfigurator);
    expect(copy).toContain(
      "Anyone in this conversation can @mention Cloudflare OS to prompt this gadget, and everyone there sees its replies.");
    expect(copy).toContain("They follow your Workshop's approval settings, so they may post without your review");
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
    const dm = { value: "DM1", title: "Direct message with Cloudflare OS" };
    const space = { value: "SPACE1", title: "Project" };
    const ui = {
      async findAppDm() { asked.push("findAppDm"); return [dm]; },
      async listChatSpaces(search: string) { asked.push(`listChatSpaces ${search}`); return [space]; },
    };
    const tree = chatAppSpaceConfigurator.render!({ values: {}, setValues() {}, ui } as never);
    const picker = nodes(tree).find(node => node.component === "Autocomplete")!;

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
