import {beforeEach, describe, expect, it} from "vitest";
import type {Step} from "@gadgets/gatekeeper-kit/testing";
import {DOC_MIME, DriveFiles, FOLDER_MIME, SHEET_MIME, SLIDES_MIME} from "../drive-files";
import {sheet, spreadsheetMetadata} from "../sheets-fixture";
import {presentation, shape, slide, text} from "../slides-fixture";
import {SlidesProvider, table} from "../slides-provider";
import {binding, fakes, routes, type Rows, writes} from "./stored-binding";

// What an earlier deployment left in storage still works: actions waiting for a decision, written
// here as the literal records it stored rather than through a session, are read, applied, rejected
// and undone over the gatekeeper's public methods. A key, a record's fields, an action's stored name
// or a binding's props may not change without a test here saying so.
//
// Directly bound Docs, and Gmail, seed their own records in google-doc-actions.test.ts ("stored
// layout") and gmail-actions.test.ts.

/** The rows whose key starts with one of `prefixes`. */
const under = (rows: Rows, ...prefixes: string[]) =>
  Object.fromEntries(Object.entries(rows).filter(([key]) => prefixes.some(prefix => key.startsWith(prefix))));

describe("Google Calendar", () => {
  const EVENTS = "www.googleapis.com/calendar/v3/calendars/cal-1/events";
  const PROPS = {calendarId: "cal-1", availabilityMode: "thisCalendar"};
  const START = new Date("2026-01-05T09:00:00Z");
  const END = new Date("2026-01-05T10:00:00Z");
  const CREATE = {
    type: "createEvent", calendarId: "cal-1", submittedAt: 1, sendUpdates: "none",
    event: {
      title: "Focus", start: {kind: "dateTime", dateTime: START}, end: {kind: "dateTime", dateTime: END},
    },
  };
  const UPDATE = {
    type: "updateEvent", calendarId: "cal-1", submittedAt: 2, sendUpdates: "all", eventId: "own",
    patch: {title: "Deep work", location: "Desk"},
  };
  const OWN = {
    id: "own", summary: "Reading", location: "Sofa", etag: "\"1\"", status: "confirmed",
    start: {dateTime: "2026-01-05T11:00:00Z"}, end: {dateTime: "2026-01-05T12:00:00Z"},
    organizer: {email: "cal-1", self: true},
  };

  beforeEach(() => Object.assign(routes, {
    [`GET ${EVENTS}`]: {accessRole: "owner", items: [OWN]},
    [`POST ${EVENTS}`]: {...OWN, id: "made"},
    [`GET ${EVENTS}/own`]: OWN, [`PATCH ${EVENTS}/own`]: OWN, [`DELETE ${EVENTS}/made`]: null,
  }));

  it("reads, applies, rejects and undoes actions stored before", async () => {
    const calendar = await binding("GoogleCalendarGatekeeperImpl", PROPS, {
      "pending:nextActionId": 5,
      "pending:action:1": CREATE,
      // As stored before verdicts were, and with one.
      "pending:action:2": UPDATE,
      "pending:action:3": {...UPDATE, patch: {title: "Shallow work"}, autoApprovable: true, invitation: false},
      "pending:action:4": CREATE,
      // The overseer had begun to apply it.
      "pending:applying:4": true,
    });
    const listed = await calendar.read(
      ["listEvents", {timeMin: new Date("2026-01-05T00:00:00Z"), timeMax: new Date("2026-01-06T00:00:00Z")}]);
    expect((listed as {title: string}[]).map(({title}) => title)).toEqual(["Focus", "Focus", "Shallow work"]);
    expect(await calendar.card(1)).toContain("Focus");
    expect(await calendar.card(2)).toContain("Deep work");

    expect(await calendar.reject(4)).toBeUndefined();
    expect(under(await calendar.rows(), "pending:")).not.toHaveProperty("pending:applying:4");
    for (const id of [1, 2, 3]) expect(await calendar.apply(id), `action ${id}`).toBeUndefined();
    expect(writes).toEqual([
      {request: expect.stringMatching(/^POST .*\/events\?.*sendUpdates=none/), body: expect.objectContaining({summary: "Focus"})},
      {request: expect.stringMatching(/^PATCH .*\/own\?.*sendUpdates=all/), body: {summary: "Deep work", location: "Desk"}},
      {request: expect.stringMatching(/^PATCH .*\/own\?.*sendUpdates=all/), body: {summary: "Shallow work"}},
    ]);
    expect(await calendar.rows()).toEqual({
      "pending:nextActionId": 5,
      "revert:info:1": {type: "createdEvent", calendarId: "cal-1", eventId: "made", sendUpdates: "none"},
      "revert:info:2": {
        type: "updatedEvent", calendarId: "cal-1", eventId: "own",
        previous: {title: "Reading", location: "Sofa"}, sendUpdates: "all",
      },
      "revert:info:3": {
        type: "updatedEvent", calendarId: "cal-1", eventId: "own", previous: {title: "Reading"}, sendUpdates: "all",
      },
    });
  });

  it("undoes a creation and a change, each once, from what an apply before recorded", async () => {
    const calendar = await binding("GoogleCalendarGatekeeperImpl", PROPS, {
      "revert:info:1": {type: "createdEvent", calendarId: "cal-1", eventId: "made", sendUpdates: "none"},
      "revert:info:2": {
        type: "updatedEvent", calendarId: "cal-1", eventId: "own",
        previous: {title: "Reading", description: null, start: {kind: "dateTime", dateTime: START}}, sendUpdates: "all",
      },
    });
    expect(await calendar.revert(1)).toBeUndefined();
    expect(await calendar.revert(2)).toBeUndefined();
    expect(writes).toEqual([
      {request: expect.stringMatching(/^DELETE .*\/made\?.*sendUpdates=none/)},
      {
        request: expect.stringMatching(/^PATCH .*\/own\?.*sendUpdates=all/),
        body: {summary: "Reading", description: null, start: expect.objectContaining({dateTime: START.toISOString()})},
      },
    ]);
    expect(await calendar.rows()).toEqual({});
    expect(await calendar.revert(1)).toMatch(/no longer be reverted automatically/);
    expect(writes).toHaveLength(2);
  });

  it("can undo again after Google refused an undo", async () => {
    const calendar = await binding("GoogleCalendarGatekeeperImpl", PROPS, {
      "revert:info:1": {type: "createdEvent", calendarId: "cal-1", eventId: "made", sendUpdates: "none"},
    });
    routes[`DELETE ${EVENTS}/made`] = {refuse: 403};
    expect(await calendar.revert(1)).toMatch(/403/);
    expect(await calendar.rows()).toHaveProperty(["revert:info:1"]);
    routes[`DELETE ${EVENTS}/made`] = null;
    expect(await calendar.revert(1)).toBeUndefined();
    expect(await calendar.rows()).toEqual({});
  });
});

describe("Google Tasks", () => {
  const LISTS = "tasks.googleapis.com/tasks/v1/users/@me/lists";
  const TASKS = "tasks.googleapis.com/tasks/v1/lists/list-1/tasks";
  const LIST = {id: "list-1", title: "Work", updated: "2026-01-01T00:00:00Z", etag: "\"l\""};
  const TASK = {
    id: "task-1", title: "Write", status: "needsAction", updated: "2026-01-01T00:00:00Z", position: "1", etag: "\"t\"",
  };
  const AT = "2026-01-02T00:00:00.000Z";
  const MOVE = {sourceListId: "list-1", destinationListId: "list-1", taskId: "task-1", parentId: null, submittedAt: AT};

  beforeEach(() => Object.assign(routes, {
    [`GET ${LISTS}`]: {items: [LIST]}, [`GET ${LISTS}/list-1`]: LIST,
    [`GET ${LISTS}/@default`]: {...LIST, id: "list-0"}, [`GET ${LISTS}/list-2`]: {...LIST, id: "list-2"},
    [`POST ${LISTS}`]: {...LIST, id: "list-9"},
    [`PATCH ${LISTS}/list-1`]: LIST, [`DELETE ${LISTS}/list-1`]: null,
    [`GET ${TASKS}`]: {items: [TASK]}, [`GET ${TASKS}/task-1`]: TASK, [`POST ${TASKS}`]: {...TASK, id: "task-9"},
    [`PATCH ${TASKS}/task-1`]: TASK, [`DELETE ${TASKS}/task-1`]: null, [`POST ${TASKS}/task-1/move`]: TASK,
    "POST tasks.googleapis.com/tasks/v1/lists/list-1/clear": null,
  }));

  /** Each action a record can hold, by the name it is stored under, and the write it makes. */
  const STORED: [kind: string, payload: object, write: {request: string; body?: unknown}][] = [
    ["createList", {provisionalListId: "pending:list:1", title: "Home", submittedAt: AT},
      {request: "POST /tasks/v1/users/@me/lists", body: {title: "Home"}}],
    ["renameList", {listId: "list-1", title: "Home", submittedAt: AT},
      {request: "PATCH /tasks/v1/users/@me/lists/list-1", body: {title: "Home"}}],
    ["deleteList", {listId: "list-1", submittedAt: AT}, {request: "DELETE /tasks/v1/users/@me/lists/list-1"}],
    ["createTask", {provisionalTaskId: "pending:task:1", listId: "list-1", title: "Read", submittedAt: AT},
      {request: "POST /tasks/v1/lists/list-1/tasks", body: expect.objectContaining({title: "Read"})}],
    ...["updateTask", "updateTaskManual"].map((kind): typeof STORED[number] => [
      kind, {listId: "list-1", taskId: "task-1", title: "Edit", submittedAt: AT},
      {request: "PATCH /tasks/v1/lists/list-1/tasks/task-1", body: {title: "Edit"}}]),
    ...["moveTask", "moveTaskManual"].map((kind): typeof STORED[number] => [
      kind, MOVE, {request: "POST /tasks/v1/lists/list-1/tasks/task-1/move"}]),
    ...["moveTaskCrossList", "moveTaskCrossListManual"].map((kind): typeof STORED[number] => [
      kind, {...MOVE, destinationListId: "list-2"},
      {request: "POST /tasks/v1/lists/list-1/tasks/task-1/move?destinationTasklist=list-2"}]),
    ["deleteTask", {listId: "list-1", taskId: "task-1", submittedAt: AT},
      {request: "DELETE /tasks/v1/lists/list-1/tasks/task-1"}],
    ["clearCompleted", {listId: "list-1", submittedAt: AT}, {request: "POST /tasks/v1/lists/list-1/clear"}],
  ];
  const record = (kind: string, payload: object) =>
    ({v: 2, state: "pending", action: {kind, payload}, fence: {generation: "credentials-1"}, view: {branch: null}});

  it.each(STORED)("applies a stored %s, and rejects another", async (kind, payload, write) => {
    const tasks = await binding("GoogleTasksGatekeeperImpl", {accountSubject: "1001"}, {
      "tasks:nextActionId": 3, "tasks:action:1": record(kind, payload), "tasks:action:2": record(kind, payload),
    });
    expect(await tasks.reject(2)).toBeUndefined();
    expect(await tasks.apply(1)).toBeUndefined();
    expect(writes).toEqual([write]);
    expect(under(await tasks.rows(), "tasks:action:", "applied:", "tasks:next"))
      .toEqual({"tasks:nextActionId": 3, "applied:tasks:action:": [1]});
  });

  it("queues each action under the kind its approver may trust", async () => {
    const CREATE = {tag: "createTaskLists", label: "Create task lists"};
    const RENAME = {tag: "renameTaskLists", label: "Rename task lists"};
    const MANAGE = {tag: "manageTasks", label: "Create, edit, and organize tasks"};
    const CLEAR = {tag: "clearCompletedTasks", label: "Clear completed tasks"};
    const DELETE_LIST = {tag: "deleteTaskLists", label: "Delete task lists"};
    const DELETE = {tag: "deleteTasks", label: "Delete tasks"};
    const account = await binding("GoogleTasksGatekeeperImpl", {accountSubject: "1001"});
    const list = await binding("GoogleTasksGatekeeperImpl", {accountSubject: "1001", listId: "list-1"});
    expect(await account.kinds()).toEqual([CREATE, RENAME, MANAGE, CLEAR]);
    expect(await list.kinds()).toEqual([RENAME, MANAGE, CLEAR]);
    const queued: [typeof list, Step[], stored: string, object, boolean][] = [
      [account, [["createList", "Home"]], "createList", CREATE, true],
      [account, [["deleteList", "list-1"]], "deleteList", DELETE_LIST, false],
      [list, [["rename", "Home"]], "renameList", RENAME, true],
      [list, [["createTask", {title: "Read"}]], "createTask", MANAGE, true],
      [list, [["getTask", "task-1"], ["update", {title: "Edit"}]], "updateTask", MANAGE, true],
      [list, [["getTask", "task-1"], ["move", {parentId: null}]], "moveTask", MANAGE, true],
      [list, [["getTask", "task-1"], ["delete"]], "deleteTask", DELETE, false],
      [list, [["clearCompleted"]], "clearCompleted", CLEAR, true],
    ];
    const last = new Map([[account, 0], [list, 0]]);
    for (const [on, steps, stored, kind, autoApprovable] of queued) {
      last.set(on, last.get(on)! + 1);
      expect(await on.queued(...steps), stored).toEqual([{...kind, autoApprovable}]);
      expect((await on.rows())[`tasks:action:${last.get(on)}`], stored).toMatchObject({action: {kind: stored}});
    }
  });

  it("shows stored actions in what a session reads, and numbers the next after them", async () => {
    const tasks = await binding("GoogleTasksGatekeeperImpl", {accountSubject: "1001", listId: "list-1"}, {
      "tasks:nextActionId": 2,
      "tasks:action:1": record("updateTask", {listId: "list-1", taskId: "task-1", title: "Edit", submittedAt: AT}),
    });
    expect(await tasks.read(["getTask", "task-1"], ["getMetadata"])).toMatchObject({id: "task-1", title: "Edit"});
    expect(await tasks.read(["createTask", {title: "Read"}], ["getMetadata"])).toMatchObject({title: "Read"});
    expect((await tasks.rows())["tasks:action:2"]).toEqual({
      v: 2, state: "pending", view: {branch: null}, fence: {generation: "credentials-1"},
      action: {kind: "createTask", payload: {
        listId: "list-1", provisionalTaskId: expect.stringMatching(/^pending:/), title: "Read",
        submittedAt: expect.any(String),
      }},
    });
  });
});

describe("Google Chat", () => {
  const SPACE = "spaces/AAA";
  const CHAT = "chat.googleapis.com/v1";
  const TARGET = `${SPACE}/messages/m1`;
  const AT = Date.UTC(2026, 0, 2);
  const message = (id: string, text: string) => ({
    name: `${SPACE}/messages/${id}`, text, formattedText: text, createTime: "2026-01-01T00:00:00Z",
    sender: {name: "users/1001", type: "HUMAN"}, space: {name: SPACE}, thread: {name: `${SPACE}/threads/${id}`},
  });
  const SEND = {type: "sendMessage", spaceName: SPACE, text: "Hello", startsThread: true, requestId: "request-1", submittedAt: AT};
  const EDIT = {type: "updateMessage", messageName: TARGET, spaceName: SPACE, previousText: "Hi", text: "Hi all", submittedAt: AT};
  const REACT = {messageName: TARGET, emoji: "👍", submittedAt: AT};
  const REACTION = {name: `${TARGET}/reactions/r1`, emoji: {unicode: "👍"}, user: {name: "users/1001", type: "HUMAN"}};

  beforeEach(() => Object.assign(routes, {
    [`GET ${CHAT}/${SPACE}`]: {name: SPACE, displayName: "Project", spaceType: "SPACE", spaceThreadingState: "THREADED_MESSAGES"},
    [`GET ${CHAT}/${SPACE}/messages`]: {messages: [message("m1", "Hi")]},
    [`GET ${CHAT}/${TARGET}`]: message("m1", "Hi"),
    [`GET ${CHAT}/${SPACE}/messages/m2`]: message("m2", "Hello"),
    [`GET ${CHAT}/${TARGET}/reactions`]: {reactions: []},
    [`POST ${CHAT}/${SPACE}/messages`]: message("m2", "Hello"),
    [`PATCH ${CHAT}/${TARGET}`]: message("m1", "Hi all"),
    [`DELETE ${CHAT}/${SPACE}/messages/m2`]: {},
    [`POST ${CHAT}/${TARGET}/reactions`]: REACTION,
    [`DELETE ${CHAT}/${TARGET}/reactions/r1`]: {},
  }));

  it("reads, applies and undoes a send, an edit and reactions stored before", async () => {
    const chat = await binding("GoogleChatGatekeeperImpl", {spaceId: "AAA"}, {
      "chat:nextActionId": 5, "chat:accountSubject": "1001",
      "chat:action:1": SEND, "chat:action:2": EDIT,
      "chat:action:3": {type: "addReaction", ...REACT},
      "chat:action:4": SEND,
      "chat:unsubmitted:4": AT, "chat:attempted:4": true,
    });
    const listed = await chat.read(["listMessages"], ["next"]) as {id: string; text: string}[];
    expect(listed.map(({text}) => text).toSorted()).toEqual(["Hello", "Hello", "Hi all"]);
    expect(listed.map(({id}) => id)).toContain("pending:send:1");

    // Denied after an attempt whose outcome is unknown, which the message's readers are told of.
    expect(await chat.reject(4)).toBeUndefined();
    expect(await chat.rows()).toHaveProperty(["chat:withdrawnAttempt:4"], true);
    for (const id of [1, 2, 3]) expect(await chat.apply(id), `action ${id}`).toBeUndefined();
    expect(writes).toEqual([
      {request: expect.stringMatching(/^POST \/v1\/spaces\/AAA\/messages\?requestId=request-1/), body: {text: "Hello"}},
      {request: `PATCH /v1/${TARGET}?updateMask=text`, body: {text: "Hi all"}},
      {request: `POST /v1/${TARGET}/reactions`, body: {emoji: {unicode: "👍"}}},
    ]);
    expect(await chat.rows()).toEqual({
      "chat:nextActionId": 5, "chat:accountSubject": "1001", "chat:withdrawnAttempt:4": true,
      "chat:sent:1": `${SPACE}/messages/m2`, "chat:thread:1": `${SPACE}/threads/m2`,
      "chat:revert:1": {type: "sentMessage", messageName: `${SPACE}/messages/m2`},
      "chat:revert:2": {type: "updatedMessage", messageName: TARGET, previousText: "Hi", text: "Hi all"},
      "chat:revert:3": {type: "addedReaction", reactionName: REACTION.name},
    });
  });

  it("queues each action under the kind its approver may trust", async () => {
    const SENDS = {tag: "chatSendMessage", label: "Send Chat messages"};
    const EDITS = {tag: "chatEditMessage", label: "Edit Chat messages"};
    const REACTIONS = {tag: "chatReaction", label: "Chat reactions"};
    const chat = await binding("GoogleChatGatekeeperImpl", {spaceId: "AAA"});
    expect(await chat.kinds()).toEqual(
      [SENDS, {tag: "chatStartConversation", label: "Start Chat conversations"}, EDITS, REACTIONS]);
    const id = `${SPACE}/messages/m1`;
    expect(await chat.queued(["post", "Hello"])).toEqual([{...SENDS, autoApprovable: true}]);
    expect(await chat.queued(["getMessage", id], ["message"], ["edit", "Hi all"])).toEqual([{...EDITS, autoApprovable: true}]);
    expect(await chat.queued(["getMessage", id], ["message"], ["addReaction", "👍"])).toEqual([{...REACTIONS, autoApprovable: true}]);
    routes[`GET ${CHAT}/${TARGET}/reactions`] = {reactions: [REACTION]};
    const other = await binding("GoogleChatGatekeeperImpl", {spaceId: "AAA"});
    expect(await other.queued(["getMessage", id], ["message"], ["removeReaction", "👍"])).toEqual([{...REACTIONS, autoApprovable: true}]);
  });

  it("removes a reaction as a stored action asks", async () => {
    routes[`GET ${CHAT}/${TARGET}/reactions`] = {reactions: [REACTION]};
    const chat = await binding("GoogleChatGatekeeperImpl", {spaceId: "AAA"},
      {"chat:nextActionId": 2, "chat:action:1": {type: "removeReaction", ...REACT}});
    expect(await chat.apply(1)).toBeUndefined();
    expect(writes).toEqual([{request: `DELETE /v1/${REACTION.name}`}]);
    expect(await chat.rows()).toMatchObject(
      {"chat:revert:1": {type: "removedReaction", messageName: TARGET, emoji: "👍"}});
  });

  it("undoes what an apply before recorded", async () => {
    routes[`GET ${CHAT}/${TARGET}`] = message("m1", "Hi all");
    const chat = await binding("GoogleChatGatekeeperImpl", {spaceId: "AAA"}, {
      "chat:revert:1": {type: "sentMessage", messageName: `${SPACE}/messages/m2`},
      "chat:revert:2": {type: "updatedMessage", messageName: TARGET, previousText: "Hi", text: "Hi all"},
      "chat:revert:3": {type: "addedReaction", reactionName: REACTION.name},
      "chat:revert:4": {type: "removedReaction", messageName: TARGET, emoji: "👍"},
      "chat:revert:5": {type: "none"},
    });
    for (const id of [1, 2, 3, 4, 5]) expect(await chat.revert(id), `action ${id}`).toBeUndefined();
    expect(writes.map(({request}) => request)).toEqual([
      expect.stringContaining(`DELETE /v1/${SPACE}/messages/m2`), `PATCH /v1/${TARGET}?updateMask=text`,
      `DELETE /v1/${REACTION.name}`, `POST /v1/${TARGET}/reactions`,
    ]);
    expect(under(await chat.rows(), "chat:revert:")).toEqual({});
  });
});

/** An editor's or Drive's action waiting for a decision, as its journal stores it. */
const waiting = (kind: string, payload: object, generation?: string) =>
  ({v: 2, state: "pending", action: {kind, payload}, ...(generation ? {fence: {generation}} : {})});

/** Every change a presentation's record can hold, by the name it is stored under, and the first request it makes. */
const SLIDES_STORED: [kind: string, change: object, request: string][] = [
  ["editText", {
    changes: [{op: "editText", slideId: "s1", elementId: "t1", find: "Q3", replace: "Q4"}],
    elements: {t1: "Q3 review"}, slides: {s1: {number: 1, title: "Q3 review"}},
  }, "insertText"],
  ["formatSlides", {changes: [{op: "setBackground", slideId: "s2", background: null}], slides: {s2: {number: 2, title: "Revenue"}}}, "updatePageProperties"],
  ["editSlides", {
    changes: [{op: "insertTableRows", slideId: "s2", elementId: "tb2", at: 2}], slides: {s2: {number: 2, title: "Revenue"}},
  }, "insertTableRows"],
  ["deleteSlideContent", {
    changes: [{op: "deleteTableRows", slideId: "s2", elementId: "tb2", at: 0}], slides: {s2: {number: 2, title: "Revenue"}},
  }, "deleteTableRow"],
  ["updateSlides", {
    changes: [{op: "editText", slideId: "s1", elementId: "t1", replace: "Q4 review"}], slides: {s1: {number: 1, title: "Q3 review"}},
  }, "insertText"],
  ["createSlide", {newSlideId: "gknew", layoutId: "layout-title", layout: "Title slide", placeholders: []}, "createSlide"],
  ["duplicateSlide", {slideId: "s3", newSlideId: "gkcopy", objectIds: {t3: "gktext"}, slide: {number: 3, title: "Thanks"}}, "duplicateObject"],
  ["moveSlides", {slideIds: ["s3"], after: null, slides: [{number: 3, title: "Thanks"}]}, "updateSlidesPosition"],
  ["skipSlides", {slideIds: ["s1"], skipped: true, slides: [{number: 1, title: "Q3 review"}]}, "updateSlideProperties"],
  ["deleteSlide", {slideId: "s3", slide: {number: 3, title: "Thanks"}}, "deleteObject"],
];

/** Every name a spreadsheet's record is stored under; what each may hold is one type. */
const SHEETS_STORED = [
  "editSheetValues", "formatSheets", "editSpreadsheet", "layoutSpreadsheet", "deleteSpreadsheetContent", "updateSpreadsheet",
];

/** Drive's files, each of which its account may also rename, download and replace. */
class Files extends DriveFiles {
  override async handle(request: Request): Promise<Response | undefined> {
    const answer = await super.handle(request);
    return answer && new Response(new TextDecoder().decode(await answer.arrayBuffer()).replaceAll('"capabilities":{',
      '"headRevisionId":"rev-1","sha256Checksum":"checksum","size":"3",' +
      '"capabilities":{"canRename":true,"canDownload":true,"canModifyContent":true,'), answer);
  }
}

describe("Google Drive, Slides and Sheets", () => {
  const AT = "2026-01-02T00:00:00.000Z";
  const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const DRIVE = "www.googleapis.com/drive/v3/files";
  const UPLOAD = "www.googleapis.com/upload/drive/v3/files";
  const ANYONE = {id: "anyoneWithLink", type: "anyone", role: "reader"};
  const COMMENT = {
    id: "c1", content: "First", author: {displayName: "Ada", me: false}, createdTime: AT, modifiedTime: AT, replies: [],
  };
  let deck: SlidesProvider;

  beforeEach(() => {
    deck = new SlidesProvider({
      ...presentation([
        slide("s1", [shape("t1", text(["Q3 review"]), {placeholder: "TITLE"})]),
        slide("s2", [shape("t2", text(["Revenue"]), {placeholder: "TITLE"}), table("tb2", [["Region", "Sales"], ["EMEA", "4"]])]),
        slide("s3", [shape("t3", text(["Thanks"]), {placeholder: "TITLE"})]),
      ]),
      layouts: [{objectId: "layout-title", layoutProperties: {displayName: "Title slide", masterObjectId: "master-1"}, pageElements: []}],
    });
    fakes.push(deck, new Files({
      "my-root": {name: "My Drive", mimeType: FOLDER_MIME, parents: []},
      other: {name: "Other", mimeType: FOLDER_MIME, parents: ["my-root"]},
      "doc-1": {name: "Plan", mimeType: DOC_MIME, parents: ["my-root"]},
      report: {name: "report.txt", mimeType: "text/plain", parents: ["other"]},
      book: {name: "book.xlsx", mimeType: XLSX, parents: ["my-root"]},
      "sheet-1": {name: "Budget", mimeType: SHEET_MIME, parents: ["my-root"]},
      "deck-1": {name: "Deck", mimeType: SLIDES_MIME, parents: ["my-root"]},
    }));
    const session = () => new Response(null, {headers: {Location: `https://${UPLOAD}?upload_id=1`}});
    Object.assign(routes, {
      "GET sheets.googleapis.com/v4/spreadsheets/sheet-1": spreadsheetMetadata("sheet-1", "Budget", [sheet(0, "Sales")]),
      "POST sheets.googleapis.com/v4/spreadsheets/sheet-1:getByDataFilter": {sheets: [{properties: {sheetId: 0}}]},
      "POST sheets.googleapis.com/v4/spreadsheets/sheet-1:batchUpdate": {replies: []},
      [`GET ${DRIVE}`]: ({url}: Request) => Response.json(
        {files: url.includes("report.txt") ? [{id: "report", name: "report.txt", mimeType: "text/plain", parents: ["other"]}] : []}),
      [`PATCH ${DRIVE}/doc-1`]: {id: "doc-1", name: "Plan 2027", parents: ["other"]},
      [`GET ${DRIVE}/doc-1/comments`]: {comments: [COMMENT]},
      [`GET ${DRIVE}/doc-1/comments/c1`]: COMMENT,
      [`POST ${DRIVE}/doc-1/comments`]: {...COMMENT, id: "c2", content: "Hi"},
      [`POST ${DRIVE}/doc-1/comments/c1/replies`]: {id: "r1", content: "Hi", author: {displayName: "Ada", me: true}, createdTime: AT, modifiedTime: AT},
      [`GET ${DRIVE}/doc-1/permissions`]: {permissions: [ANYONE]}, [`GET ${DRIVE}/report/permissions`]: {permissions: []},
      [`POST ${DRIVE}/report/permissions`]: ANYONE,
      [`PATCH ${DRIVE}/doc-1/permissions/anyoneWithLink`]: {...ANYONE, role: "writer"},
      [`DELETE ${DRIVE}/doc-1/permissions/anyoneWithLink`]: null,
      [`POST ${DRIVE}/report/copy`]: {id: "copy-1", mimeType: "text/plain"},
      [`POST ${DRIVE}/book/copy`]: {id: "copy-2", mimeType: SHEET_MIME},
      [`POST ${DRIVE}/doc-1/copy`]: {id: "copy-2", mimeType: DOC_MIME},
      [`GET ${DRIVE}/doc-1/export`]: () => new Response("pdf"),
      [`PATCH ${DRIVE}/report/revisions/rev-1`]: {id: "rev-1", keepForever: true},
      [`POST ${UPLOAD}`]: session, [`PATCH ${UPLOAD}/report`]: session,
      [`PUT ${UPLOAD}`]: () => {
        const opened = writes.at(-2)!;
        return Response.json({id: opened.request.startsWith("PATCH") ? "report" : "made", mimeType: "text/plain", ...opened.body as object});
      },
    });
  });

  /** What a spreadsheet's record holds, whichever its name. */
  const FREEZE = {
    changes: [{op: "freeze", sheetId: 0, rows: 5}], sheets: {0: "Sales"},
    guard: {sha256: "8caa0cc9f8bd1d8b064b30ee46d6f6f0be9e6c1525e9a3415a29538b3aad4af9", after: [], cells: []},
    marker: {id: 7, token: "token-7"},
  };
  /** Each editor bound to its file, then opened from a binding to the account's Drive, holding two of one action. */
  const THROUGH = [
    ["bound directly", (editor: "Slides" | "Sheets", kind: string, change: object) => {
      const ns = editor.toLowerCase();
      return binding(`Google${editor}GatekeeperImpl`, {presentationId: "deck-1", spreadsheetId: "sheet-1"},
        {[`${ns}:nextActionId`]: 3, [`${ns}:action:1`]: waiting(kind, change), [`${ns}:action:2`]: waiting(kind, change)});
    }],
    ["opened from Drive", (editor: "Slides" | "Sheets", kind: string, change: object) => {
      const target = editor === "Slides" ? {fileId: "deck-1", fileName: "Deck"} : {fileId: "sheet-1", fileName: "Budget"};
      const edit = waiting(kind, {target, change});
      return binding("GoogleDriveGatekeeperImpl", {scope: {kind: "account"}, access: "write"},
        {"drive:nextActionId": 3, "drive:action:1": edit, "drive:action:2": edit});
    }],
  ] as const;

  describe.each(THROUGH)("an editor %s", (name, open) => {
    const ns = name === "opened from Drive" ? "drive" : undefined;
    it.each(SLIDES_STORED)("applies a stored %s to its presentation, and rejects another", async (kind, change, request) => {
      const slides = await open("Slides", kind, change);
      expect(await slides.reject(2)).toBeUndefined();
      expect(await slides.apply(1)).toBeUndefined();
      expect(deck.batches.map(({requests}) => Object.keys(requests[0]!))).toEqual([[request]]);
      expect(await slides.rows()).toEqual({[`${ns ?? "slides"}:nextActionId`]: 3, [`applied:${ns ?? "slides"}:action:`]: [1]});
    });

    it.each(SHEETS_STORED)("applies a stored %s to its spreadsheet, and rejects another", async kind => {
      const sheets = await open("Sheets", kind, FREEZE);
      expect(await sheets.reject(2)).toBeUndefined();
      expect(await sheets.apply(1)).toBeUndefined();
      expect(writes.at(-1)).toMatchObject({request: "POST /v4/spreadsheets/sheet-1:batchUpdate", body: {requests: [
        {createDeveloperMetadata: {developerMetadata: {metadataId: 7, metadataKey: "gadgets.write", metadataValue: "token-7"}}},
        {updateSheetProperties: {properties: {gridProperties: {frozenRowCount: 5}}}},
      ]}});
      const markers = [{id: 7, sentAt: expect.any(Number)}];
      expect(await sheets.rows()).toEqual(ns === "drive" ? {
        "drive:nextActionId": 3, "applied:drive:action:": [1],
        "driveSheets:file:sheet-1": {markers, applied: [1], queued: [], at: expect.any(Number)},
      } : {"sheets:nextActionId": 3, "applied:sheets:action:": [1], "sheets:staleMarkers": markers});
    });
  });

  const DOC = {fileId: "doc-1", fileName: "Plan"};
  const REPORT = {fileId: "report", fileName: "report.txt"};
  const INTO = {toFolderId: "other", toName: "Other", queuedAt: AT};
  const PARENT = {author: "Ada", excerpt: "First", sha256: "a151ceb1711aad529a7704248f03333990022ebbfa07a7f04c004d70c167919f"};
  const FILE = {
    handle: "cf95d853-4a53-4228-b2e2-dc9242365940", size: 5,
    digest: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  };
  const NEW = {name: "late.txt", contentType: "text/plain", file: FILE, ...INTO};
  const TOKEN = "899403d7c72281166312a7ac669dc37d";
  /** The body of a write that makes a file of Google's own type, found again by its token. */
  const TOKENED = (property: string) =>
    expect.objectContaining({parents: ["other"], appProperties: expect.objectContaining({[property]: TOKEN})});
  /** Drive's own actions, by the name each is stored under, whether it is fenced on its account, and what it writes. */
  const DRIVE_STORED: [kind: string, payload: object, fenced: boolean, writes: [request: string, body?: unknown][]][] = [
    ["createComment", {...DOC, queuedAt: AT, content: "Hi"}, false, [["POST /drive/v3/files/doc-1/comments", {content: "Hi"}]]],
    ["createReply", {...DOC, queuedAt: AT, commentId: "c1", content: "Hi", parent: PARENT}, false, [["POST /drive/v3/files/doc-1/comments/c1/replies", {content: "Hi"}]]],
    ["resolveComment", {...DOC, queuedAt: AT, commentId: "c1", parent: PARENT}, false, [["POST /drive/v3/files/doc-1/comments/c1/replies", {action: "resolve"}]]],
    ["createPermission", {...REPORT, grantee: {type: "anyone"}, role: "reader"}, true, [
      ["POST /drive/v3/files/report/permissions", {type: "anyone", role: "reader", allowFileDiscovery: false}],
    ]],
    ["updatePermission", {...DOC, permissionId: "anyoneWithLink", grantee: {type: "anyone"}, fromRole: "reader", toRole: "writer"}, true, [
      ["PATCH /drive/v3/files/doc-1/permissions/anyoneWithLink", {role: "writer"}],
    ]],
    ["deletePermission", {...DOC, permissionId: "anyoneWithLink", grantee: {type: "anyone"}, role: "reader"}, true, [
      ["DELETE /drive/v3/files/doc-1/permissions/anyoneWithLink"],
    ]],
    ["moveFile", {...DOC, fromFolderId: "my-root", toFolderId: "other", toName: "Other"}, true, [["PATCH /drive/v3/files/doc-1", {}]]],
    ["renameFile", {fileId: "doc-1", fromName: "Plan", toName: "Plan 2027"}, false, [["PATCH /drive/v3/files/doc-1", {name: "Plan 2027"}]]],
    ["copyFile", {...REPORT, name: "copy", mimeType: "text/plain", ...INTO, copyId: "copy-1", size: 3}, true, [
      ["POST /drive/v3/files/report/copy", {id: "copy-1", name: "copy", parents: ["other"]}],
    ]],
    ["copyNative", {...DOC, name: "Copy", mimeType: DOC_MIME, ...INTO, token: TOKEN}, true, [
      ["POST /drive/v3/files/doc-1/copy", TOKENED("gadgetsCopyToken")],
    ]],
    ["copyNativeSheet", {fileId: "book", fileName: "book.xlsx", name: "Copy", mimeType: SHEET_MIME, ...INTO, token: TOKEN, convertTo: "spreadsheet"}, true, [
      ["POST /drive/v3/files/book/copy", TOKENED("gadgetsCopyToken")],
    ]],
    ["exportCopy", {...DOC, name: "Plan.pdf", mimeType: "application/pdf", ...INTO, copyId: "copy-1", format: "pdf"}, true, [
      ["POST /upload/drive/v3/files", {id: "copy-1", name: "Plan.pdf", parents: ["other"]}], ["PUT /upload/drive/v3/files", "pdf"],
    ]],
    ["uploadFile", {...NEW, fileId: "made"}, true, [
      ["POST /upload/drive/v3/files", {id: "made", name: "late.txt", parents: ["other"]}], ["PUT /upload/drive/v3/files", "hello"],
    ]],
    ["uploadConverted", {...NEW, convertTo: "document", token: TOKEN}, true, [
      ["POST /upload/drive/v3/files", TOKENED("gadgetsUploadToken")], ["PUT /upload/drive/v3/files", "hello"],
    ]],
    ["uploadConvertedSheet", {...NEW, contentType: "text/csv", convertTo: "spreadsheet", token: TOKEN}, true, [
      ["POST /upload/drive/v3/files", TOKENED("gadgetsUploadToken")], ["PUT /upload/drive/v3/files", "hello"],
    ]],
    ["replaceFile", {
      ...NEW, name: "report.txt", fileId: "report",
      replaced: {headRevisionId: "rev-1", sha256Checksum: "checksum", size: 3, modifiedTime: "2026-10-20T09:00:00Z"},
    }, true, [
      ["PATCH /drive/v3/files/report/revisions/rev-1", {keepForever: true}],
      ["PATCH /upload/drive/v3/files/report", {}], ["PUT /upload/drive/v3/files", "hello"],
    ]],
  ];
  /** The bytes of {@link FILE}, as an upload waiting holds them. */
  const HELD = {
    "driveUploads:allocation:totalBytes": 5,
    [`driveUploads:allocation:${FILE.handle}`]: {version: 1, size: 5, chunks: 1, createdAt: 1},
    [`driveUploads:file:${FILE.handle}:manifest`]: {...FILE, version: 1, chunks: 1},
    [`driveUploads:file:${FILE.handle}:chunk:0000`]: new TextEncoder().encode("hello"),
  };
  const drive = (rows: Rows) =>
    binding("GoogleDriveGatekeeperImpl", {scope: {kind: "account"}, access: "write"}, rows);

  it.each(DRIVE_STORED)("applies a stored %s, and rejects another", async (kind, payload, fenced, expected) => {
    const seeded = {
      "drive:nextActionId": 2, "drive:action:1": waiting(kind, payload, fenced ? "perm-A" : undefined),
      ...("file" in payload ? HELD : {}),
    };
    const rejected = await drive(seeded);
    expect(await rejected.reject(1)).toBeUndefined();
    const left = {"drive:nextActionId": 2, ...("file" in payload ? {"driveUploads:allocation:totalBytes": 0} : {})};
    expect(await rejected.rows()).toEqual(left);
    expect(writes).toEqual([]);

    const applied = await drive(seeded);
    expect(await applied.apply(1)).toBeUndefined();
    expect(writes.map(({request, body}) => [request.split("?")[0], ...(body === undefined ? [] : [body])])).toEqual(expected);
    // A file Drive gave an ID of its own is remembered by the action that made it.
    const made = "token" in payload ? {"driveCopies:made:1": expect.stringMatching(/^(copy-2|made)$/)} : {};
    expect(await applied.rows()).toEqual({...left, "applied:drive:action:": [1], ...made});
  });

  it("shows stored actions in what a session reads", async () => {
    const [, copy] = DRIVE_STORED.find(([kind]) => kind === "copyFile")!;
    const copied = await drive({"drive:nextActionId": 2, "drive:action:1": waiting("copyFile", copy, "perm-A")});
    expect(await copied.read(["getEntry", "copy-1"])).toMatchObject({name: "copy", parentId: "other"});
    for (const [, open] of THROUGH) {
      const [kind, change] = SLIDES_STORED.find(([kind]) => kind === "skipSlides")!;
      const slides = await open("Slides", kind, change);
      const sheets = await open("Sheets", "layoutSpreadsheet", FREEZE);
      const [toSlides, toSheet]: Step[][] = open === THROUGH[0][1] ? [[], []]
        : [[["openGoogleSlides", "deck-1"]], [["openGoogleSheet", "sheet-1"]]];
      expect(await slides.read(...toSlides!, ["getPresentation"])).toMatchObject({slides: [{id: "s1", skipped: true}, {id: "s2"}, {id: "s3"}]});
      expect(await sheets.read(...toSheet!, ["getSpreadsheet"])).toMatchObject({sheets: [{title: "Sales", frozenRowCount: 5}]});
    }
  });

  it("checks an observer against the files and folders recorded before reads reported them", async () => {
    const recorded = {"observedDriveFile:doc-1": "observed", "observedDriveFile:folder:other": "observed"};
    const seen = await drive(recorded);
    expect(await seen.observe("viewer")).toBeUndefined();
    expect(await seen.rows()).toEqual(recorded);
    for (const key of ["gone", "folder:gone"]) {
      const unseen = await drive({[`observedDriveFile:${key}`]: "observed"});
      expect(await unseen.observe("viewer"), key).toMatch(/cannot access Drive data this workspace has read/);
    }
  });
});
