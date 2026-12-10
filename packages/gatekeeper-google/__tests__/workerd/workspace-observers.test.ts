// Behavior tests for the Google Drive, Docs, Sheets and Slides gatekeepers' observer checks: the
// files each read reports as subresources, how verifyObserverAccess() answers for them, and what
// addObserver() still enforces. Google is faked at the fetch layer, answering each file lookup by
// the caller's token, and the observers' accounts are real UserAccounts.

import {env} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";
import {afterEach, describe, expect, it, vi} from "vitest";
import type {GoogleDriveSession} from "../../src/drive-types";
import {GatekeeperUserImpl} from "../../src/google";
import {
  DRIVE_WRITES_GRANT, GOOGLE_DRIVE_RESOURCE, resourceUrlPatternsToOAuthScopes,
} from "../../src/resources";
import {docsGetResponse} from "../docs-fields";
import {presentation, shape, slide, text} from "../slides-fixture";
import type {TestHooks, UserAccount, WorkspaceBinding} from "./worker";

const testEnv = env as unknown as {
  GoogleDocGatekeeperImpl: DurableObjectNamespace;
  UserAccount: DurableObjectNamespace<UserAccount>;
  TestHooks: DurableObjectNamespace<TestHooks>;
};

const OWNER_TOKEN = "owner-token";

const DOC_MIME = "application/vnd.google-apps.document";
const SHEET_MIME = "application/vnd.google-apps.spreadsheet";
const SLIDES_MIME = "application/vnd.google-apps.presentation";
const FORM_MIME = "application/vnd.google-apps.form";
const FOLDER_MIME = "application/vnd.google-apps.folder";

const DOC = "doc-1";
const SHEET = "sheet-1";
const DECK = "deck-1";
const FORM = "form-1";
/** A folder its viewers can see but not list. */
const LOCKED = "locked-folder";
/** A folder its viewers can list. */
const OPEN = "open-folder";
/** A file its viewers can see but not download. */
const RESTRICTED = "restricted-file";
/** A file its viewers can download. */
const REPORT = "report-file";

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {status, headers: {"Content-Type": "application/json"}});

type FileNode = {
  id: string;
  name: string;
  mimeType: string;
  trashed: boolean;
  parents?: string[];
  capabilities?: {
    canListChildren?: boolean; canDownload?: boolean; canComment?: boolean; canShare?: boolean;
    canAddChildren?: boolean; canCopy?: boolean;
  };
};

type Observation = {
  title: string;
  subresources?: string[];
  excludeObservers?: string[];
};

/** What the fake Google answers with, which tests set. */
type WorkspaceBackendState = {
  /** The files each observer token may open, in Drive and in Docs, Sheets or Slides. */
  access: Map<string, string[]>;
  /** Observer tokens that may open a file and not comment on it. */
  viewers: Set<string>;
  /** Observer tokens that may open a file and not change who it is shared with. */
  cannotShare: Set<string>;
  /** Observer tokens whose lookups fail as an outage would. */
  failing: Set<string>;
  /**
   * Observer tokens Docs, Sheets and Slides refuse with 403 and this `ErrorInfo` reason, as they
   * do one missing a scope.
   */
  refusals: Map<string, string>;
  /**
   * Observer tokens Docs, Sheets and Slides refuse with 403 and an error body that breaks off
   * partway, as one cut off by the read timeout would.
   */
  stalled: Set<string>;
  /** Observer tokens the Forms API lets open a form, but not list its responses. */
  noResponses: Set<string>;
  /** Every request made of the Forms API. */
  formRequests: URL[];
  /** How many reads of the form itself still fail with 500 before one is answered. */
  formReadFailures: number;
  /** What a read of one response answers instead of the response, when set. */
  responseOverride?: unknown;
  /** The page size whose first page of responses comes back larger than the gatekeeper reads. */
  oversizedPageSize?: string;
  /** Each file lookup an observer token made, as `<token> <host> <fileId>`. */
  lookups: string[];
};

type WorkspaceBackend = {
  state: WorkspaceBackendState;
  fetch(url: URL, init: RequestInit): Promise<Response>;
};

/** One document tab: the section break every body opens with, then one paragraph. */
const TAB = {
  tabProperties: {tabId: "t.0", title: "Tab 1"},
  documentTab: {
    body: {content: [
      {startIndex: 0, endIndex: 1, sectionBreak: {}},
      {
        startIndex: 1, endIndex: 7,
        paragraph: {
          elements: [{startIndex: 1, endIndex: 7, textRun: {content: "Hello\n", textStyle: {}}}],
          paragraphStyle: {namedStyleType: "NORMAL_TEXT"},
        },
      },
    ]},
    lists: {}, namedRanges: {},
  },
  childTabs: [],
};

const PRESENTATION = presentation([slide("s1", [shape("t1", text(["Intro"]), {placeholder: "TITLE"})])]);

/** The owner's Google account, as Drive identifies it and lists its access to a file it owns. */
const OWNER = {permissionId: "owner-permission", emailAddress: "owner@example.com"};
const OWNER_PERMISSION = {
  id: OWNER.permissionId, type: "user", role: "owner", emailAddress: OWNER.emailAddress,
  displayName: "Owner", deleted: false,
  permissionDetails: [{permissionType: "file", role: "owner", inherited: false}],
};

/** One multipart `files.get` batch answer: each requested file, or a 404 for one not visible. */
function batchResponse(ids: string[], visible: (id: string) => FileNode | undefined): Response {
  const boundary = "workspace_batch";
  const parts = ids.map((id, index) => {
    const node = visible(id);
    return [
      `--${boundary}`,
      "Content-Type: application/http",
      `Content-ID: <response-item-${index}>`,
      "",
      node ? "HTTP/1.1 200 OK" : "HTTP/1.1 404 Not Found",
      "Content-Type: application/json",
      "",
      node ? JSON.stringify(node) : JSON.stringify({error: {code: 404, message: "File not found"}}),
    ].join("\r\n");
  });
  return new Response(`${parts.join("\r\n")}\r\n--${boundary}--\r\n`, {
    headers: {"Content-Type": `multipart/mixed; boundary=${boundary}`},
  });
}

/** Every file Drive holds; the owner can open each. */
const FILES: Record<string, FileNode> = {
  [DOC]: {id: DOC, name: "Plan", mimeType: DOC_MIME, trashed: false},
  [SHEET]: {id: SHEET, name: "Forecast", mimeType: SHEET_MIME, trashed: false},
  [DECK]: {id: DECK, name: "Review", mimeType: SLIDES_MIME, trashed: false},
  [FORM]: {id: FORM, name: "Survey", mimeType: FORM_MIME, trashed: false},
  [LOCKED]: {
    id: LOCKED, name: "Locked", mimeType: FOLDER_MIME, trashed: false, parents: ["owner-root"],
    capabilities: {canListChildren: false, canAddChildren: true},
  },
  [OPEN]: {
    id: OPEN, name: "Open", mimeType: FOLDER_MIME, trashed: false, capabilities: {canListChildren: true},
  },
  [RESTRICTED]: {
    id: RESTRICTED, name: "Restricted", mimeType: "text/csv", trashed: false, capabilities: {canDownload: false},
  },
  [REPORT]: {
    id: REPORT, name: "Report", mimeType: "text/csv", trashed: false,
    capabilities: {canDownload: true, canCopy: true},
  },
};

/**
 * Drive, Docs, Sheets and Slides as far as these reads and checks use them. Every lookup answers
 * the owner, and answers an observer only for the files `access` grants its token (Drive with
 * 404, the others with 403), failing with 500 for a token in `failing` and, in Docs, Sheets and
 * Slides, with a reasoned 403 for a token in `refusals` and a 403 whose body breaks off for one in
 * `stalled`. Drive says of each file it shows whether
 * the account may comment on it, which is not a token in `viewers` and anyone else, and whether
 * it may share it, which is not a token in `cannotShare` and anyone else. No file has comments,
 * every file is shared with its owner alone, and `about` answers the owner's identity. A token's
 * revocation, which disconnecting an account asks for, succeeds.
 */
function workspaceBackend(): WorkspaceBackend {
  const state: WorkspaceBackendState = {
    access: new Map(), viewers: new Set(), cannotShare: new Set(), failing: new Set(),
    refusals: new Map(), stalled: new Set(), noResponses: new Set(), formRequests: [], formReadFailures: 0,
    lookups: [],
  };
  const visible = (token: string, id: string): FileNode | undefined => {
    const node = token === OWNER_TOKEN || state.access.get(token)?.includes(id) ? FILES[id] : undefined;
    return node && {
      ...node,
      capabilities: {
        ...node.capabilities, canComment: !state.viewers.has(token),
        canShare: !state.cannotShare.has(token),
      },
    };
  };
  const fetchImpl = async (url: URL, init: RequestInit): Promise<Response> => {
    const token = new Headers(init.headers).get("Authorization")?.replace(/^Bearer /, "") ?? "";
    const observer = token !== OWNER_TOKEN;
    if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/revoke") return json({});
    if (url.pathname === "/batch/drive/v3") {
      const ids = [...String(init.body).matchAll(/GET \/drive\/v3\/files\/([^?]+)\?/g)]
        .map(match => decodeURIComponent(match[1]));
      if (observer) state.lookups.push(...ids.map(id => `${token} drive ${id}`));
      if (state.failing.has(token)) return json({error: {code: 500, message: "Backend error"}}, 500);
      return batchResponse(ids, id => visible(token, id));
    }
    if (/^\/drive\/v3\/files\/[^/]+\/comments$/.test(url.pathname)) return json({comments: []});
    if (/^\/drive\/v3\/files\/[^/]+\/permissions$/.test(url.pathname)) {
      return json({permissions: [OWNER_PERMISSION]});
    }
    if (url.pathname === "/drive/v3/about") return json({user: OWNER});
    if (url.pathname === "/drive/v3/files/generateIds") return json({ids: ["copy-1"]});
    if (url.hostname === "forms.googleapis.com") return formsResponse(state, visible, token, url);
    const id = decodeURIComponent(url.pathname.split("/").at(-1)!);
    if (observer) state.lookups.push(`${token} ${url.hostname} ${id}`);
    if (state.failing.has(token)) return json({error: {code: 500, message: "Backend error"}}, 500);
    const reason = state.refusals.get(token);
    if (reason && url.hostname !== "www.googleapis.com") {
      return json({error: {code: 403, status: "PERMISSION_DENIED", message: "Refused", details: [
        {"@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, domain: "googleapis.com"},
      ]}}, 403);
    }
    if (state.stalled.has(token) && url.hostname !== "www.googleapis.com") {
      return new Response(new ReadableStream({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode('{"error": {"code": 403'));
          controller.error(new Error("connection reset"));
        },
      }), {status: 403, headers: {"Content-Type": "application/json"}});
    }
    const node = visible(token, id);
    if (url.hostname === "www.googleapis.com" && url.pathname.startsWith("/drive/v3/files/")) {
      return node
        ? json({...node, modifiedTime: "2026-10-01T10:00:00Z"})
        : json({error: {code: 404, message: "File not found"}}, 404);
    }
    if (!node) return json({error: {code: 403, message: "The caller does not have permission"}}, 403);
    switch (url.hostname) {
      case "docs.googleapis.com":
        return docsGetResponse(url, new Headers(init.headers), {
          documentId: id, title: node.name, revisionId: "revision-1", tabs: [TAB],
        });
      case "sheets.googleapis.com":
        return json({
          spreadsheetId: id, properties: {title: node.name},
          sheets: [{properties: {sheetId: 0, title: "Sheet1", index: 0}}],
        });
      case "slides.googleapis.com":
        return json({...PRESENTATION, presentationId: id, title: node.name});
    }
    return json({error: {code: 404, message: "Not found"}}, 404);
  };
  return {state, fetch: fetchImpl};
}

/** A form's two responses, which the Forms API lists one to a page. */
const FORM_RESPONSES = [
  {responseId: "r1", createTime: "2026-12-01T10:00:00Z", answers: {q1: {questionId: "q1", textAnswers: {answers: [{value: "Sam"}]}}}},
  {responseId: "r2", createTime: "2026-12-02T10:00:00Z", answers: {q1: {questionId: "q1", textAnswers: {answers: [{value: "Ana"}]}}}},
];

/**
 * The Forms API: a form, its responses one to a page, and one response, for the tokens `visible`
 * lets open the file, refusing a token in `noResponses` its responses with 403, and every other
 * token everything with 403.
 */
function formsResponse(
    state: WorkspaceBackendState, visible: (token: string, id: string) => FileNode | undefined,
    token: string, url: URL,
): Response {
  state.formRequests.push(url);
  const [, , , id, responses, responseId] = url.pathname.split("/").map(decodeURIComponent);
  if (token !== OWNER_TOKEN) state.lookups.push(`${token} forms ${[id, responses].filter(Boolean).join(" ")}`);
  if (state.failing.has(token)) return json({error: {code: 500, message: "Backend error"}}, 500);
  const node = visible(token, id);
  const denied = json({error: {code: 403, message: "The caller does not have permission"}}, 403);
  if (!node) return denied;
  if (!responses) {
    if (state.formReadFailures > 0) {
      state.formReadFailures--;
      return json({error: {code: 500, message: "Backend error"}}, 500);
    }
    return json({
      formId: id, info: {title: node.name},
      items: [{itemId: "i1", title: "Name", questionItem: {question: {questionId: "q1", textQuestion: {}}}}],
    });
  }
  if (state.noResponses.has(token)) return denied;
  if (responseId) {
    if (state.responseOverride !== undefined) return json(state.responseOverride);
    const response = FORM_RESPONSES.find(candidate => candidate.responseId === responseId);
    return response ? json(response) : json({error: {code: 404, message: "Not found"}}, 404);
  }
  if (url.searchParams.get("fields") === "nextPageToken") return json({nextPageToken: "p2"});
  const second = url.searchParams.get("pageToken") === "p2";
  if (!second && url.searchParams.get("pageSize") === state.oversizedPageSize) {
    return json({responses: [FORM_RESPONSES[0]], nextPageToken: "p2", padding: "x".repeat(17 * 1024 * 1024)});
  }
  return json(second ? {responses: [FORM_RESPONSES[1]]} : {responses: [FORM_RESPONSES[0]], nextPageToken: "p2"});
}

type Ownerless<P> = P extends {userObjectId: string} ? Omit<P, "userObjectId"> : P;
/** What a binding of `K` is made with, less the owner's account, which the harness supplies. */
type Scope<K extends WorkspaceBinding["kind"]> = Ownerless<Extract<WorkspaceBinding, {kind: K}>["props"]>;
type PropsOf<K extends WorkspaceBinding["kind"]> = Extract<WorkspaceBinding, {kind: K}>["props"];

/** A binding of `kind` over `scope`, whose owner's account holds `ownerGrants`: none unless given. */
function workspaceHarness<K extends WorkspaceBinding["kind"]>(
    backend: WorkspaceBackend, kind: K, scope: Scope<K>, ownerGrants?: string[],
) {
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) =>
    backend.fetch(new URL(typeof input === "string" || input instanceof URL ? input : input.url), init));
  const name = `workspace-test-${crypto.randomUUID()}`;
  const hook = testEnv.TestHooks.get(testEnv.TestHooks.idFromName(name));
  // A facet's ID only names its storage, so one namespace serves every kind.
  const id = testEnv.GoogleDocGatekeeperImpl.idFromName(name).toString();
  const facetName = `${kind}-${name}`;
  const queueId = `queue-${name}`;
  /** A connected Google account whose stored access token is `token`, with any `resources` granted. */
  const account = async (token: string, resources?: string[]): Promise<string> => {
    const accountId = testEnv.UserAccount.idFromName(`${name}-${token}`);
    await runInDurableObject(testEnv.UserAccount.get(accountId), (_instance: unknown, state: DurableObjectState) => {
      state.storage.kv.put("refreshToken", `${token}-refresh`);
      state.storage.kv.put("accessToken", {token, expires: new Date(Date.now() + 3_600_000)});
      if (resources) {
        state.storage.kv.put("grantedResources", resources);
        state.storage.kv.put("grantedScopes", resourceUrlPatternsToOAuthScopes(resources));
      }
    });
    return accountId.toString();
  };
  const unowned = scope as object;
  const binding = account(OWNER_TOKEN, ownerGrants).then(userObjectId =>
    ({kind, props: "creation" in unowned ? unowned : {userObjectId, ...unowned}}) as WorkspaceBinding);
  const propsOf = async <B extends WorkspaceBinding["kind"]>(expected: B): Promise<PropsOf<B>> => {
    const bound = await binding;
    if (bound.kind !== expected) throw new Error(`This harness binds ${bound.kind}, not ${expected}.`);
    return bound.props as PropsOf<B>;
  };
  return {
    docSession: async () => hook.openDocSession(facetName, id, await propsOf("doc"), queueId),
    sheetsSession: async () => hook.openSheetsSession(facetName, id, await propsOf("sheets"), queueId),
    slidesSession: async () => hook.openSlidesSession(facetName, id, await propsOf("slides"), queueId),
    formSession: async () => hook.openFormSession(facetName, id, await propsOf("form"), queueId),
    formHistory: async () => hook.formHistoricalSubresources(facetName, id, await propsOf("form")),
    formDescribe: async () => hook.formDescribe(facetName, id, await propsOf("form")),
    driveSession: async () => hook.openDriveSession(facetName, id, await propsOf("drive"), queueId),
    /**
     * An observer's account, which Google lets open `files`, holding a Drive grant only with
     * `drive`, and able to comment on those files unless `canComment` is false, and to share them
     * unless `canShare` is.
     */
    observer: (
        token: string, files: string[], {drive = false, canComment = true, canShare = true} = {},
    ): Promise<string> => {
      backend.state.access.set(token, files);
      if (!canComment) backend.state.viewers.add(token);
      if (!canShare) backend.state.cannotShare.add(token);
      return account(token, drive ? [GOOGLE_DRIVE_RESOURCE.urlPattern] : undefined);
    },
    /** Disconnects the owner's Google account, as the Workshop does through `GatekeeperUser.revoke()`. */
    disconnectOwner: () => runInDurableObject(
      testEnv.UserAccount.get(testEnv.UserAccount.idFromName(`${name}-${OWNER_TOKEN}`)),
      (instance: UserAccount) => instance.revoke()),
    addObserver: async (observerId: string, userObjectId: string) =>
      hook.workspaceAddObserver(facetName, id, await binding, queueId, observerId, userObjectId),
    verify: async (observers: Array<{id: string; userObjectId: string}>, subresources: string[]) =>
      hook.workspaceVerifyObserverAccess(facetName, id, await binding, observers, subresources),
    observations: async (): Promise<Observation[]> => {
      const {observations} = await runInDurableObject(hook, (instance: TestHooks) => instance.readQueue(queueId));
      return observations as Observation[];
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Drive, Docs, Sheets and Slides observations", () => {
  it("report the bound file on every read of a Doc, Sheets or Slides binding, excluding nobody", async () => {
    const backend = workspaceBackend();
    const doc = workspaceHarness(backend, "doc", {documentId: DOC});
    await doc.addObserver("reader", await doc.observer("reader-token", [DOC]));
    using docSession = await doc.docSession();
    expect(await docSession.getMetadata()).toMatchObject({title: "Plan"});
    expect(await docSession.listTabs()).toMatchObject([{id: "t.0", title: "Tab 1"}]);

    const sheets = workspaceHarness(backend, "sheets", {spreadsheetId: SHEET});
    using sheetsSession = await sheets.sheetsSession();
    expect(await sheetsSession.getSpreadsheet()).toMatchObject({title: "Forecast"});

    const slides = workspaceHarness(backend, "slides", {presentationId: DECK});
    using slidesSession = await slides.slidesSession();
    expect(await slidesSession.getPresentation()).toMatchObject({title: "Review"});

    const docObservations = await doc.observations();
    expect(docObservations.map(observation => observation.subresources))
      .toEqual([[`docs/document/${DOC}`], [`docs/document/${DOC}`]]);
    expect((await sheets.observations()).map(observation => observation.subresources))
      .toEqual([[`sheets/spreadsheet/${SHEET}`]]);
    expect((await slides.observations()).map(observation => observation.subresources))
      .toEqual([[`slides/presentation/${DECK}`]]);
    for (const observation of docObservations) expect(observation.excludeObservers).toBeUndefined();
  });

  it("report nothing for a document not created yet", async () => {
    const doc = workspaceHarness(workspaceBackend(), "doc", {creation: {title: "Draft"}});
    using session = await doc.docSession();
    expect(await session.getMetadata()).toMatchObject({title: "Draft"});
    expect((await doc.observations()).map(observation => observation.subresources)).toEqual([[]]);
  });

  it("report each Drive file a read returns, then the document read through it, excluding nobody", async () => {
    const backend = workspaceBackend();
    const drive = workspaceHarness(backend, "drive", {scope: {kind: "account"}});
    // A viewer with a Drive grant who can see none of these files. The legacy tracker would
    // exclude them, and the queue refuses an observation that excludes an active observer.
    await drive.addObserver("viewer", await drive.observer("viewer-token", [], {drive: true}));
    using session = await drive.driveSession();
    expect(await session.getEntry(DOC)).toMatchObject({id: DOC, name: "Plan"});
    using doc = await session.openGoogleDoc(DOC);
    expect(await doc.getMetadata()).toMatchObject({title: "Plan"});
    expect(await doc.listTabs()).toMatchObject([{id: "t.0", title: "Tab 1"}]);

    const observations = await drive.observations();
    expect(observations.map(observation => observation.subresources)).toEqual([
      [`drive/file/${DOC}`], [`drive/file/${DOC}`], [`docs/document/${DOC}`], [`docs/document/${DOC}`],
    ]);
    for (const observation of observations) expect(observation.excludeObservers).toBeUndefined();
  });

  it("report the file, and nothing about comments, on a comment listing, the empty page included", async () => {
    const drive = workspaceHarness(workspaceBackend(), "drive", {scope: {kind: "account"}});
    using session = await drive.driveSession();
    using cursor = await session.listComments(DOC);
    expect(await cursor.next()).toBeNull();

    const observations = await drive.observations();
    expect(observations.map(observation => observation.title))
      .toEqual(["Open Google Drive comments", "Read Google Drive comments"]);
    for (const observation of observations) {
      expect(observation.subresources).toEqual([`drive/file/${DOC}`]);
      expect(observation.excludeObservers).toBeUndefined();
    }
  });

  it("report the file, and nothing about sharing, on a sharing listing", async () => {
    const {entries, observations} = await sharingListing();

    expect(entries).toEqual([{
      id: OWNER.permissionId, type: "user", role: "owner", emailAddress: OWNER.emailAddress,
      displayName: "Owner", me: true,
    }]);
    expect(observations.map(observation => observation.title))
      .toEqual(["Open Google Drive sharing", "Read Google Drive sharing"]);
    for (const observation of observations) {
      expect(observation.subresources).toEqual([`drive/file/${DOC}`]);
      expect(observation.excludeObservers).toBeUndefined();
    }
  });
});

/**
 * Lists who a file is shared with through a read and write Drive account binding whose owner
 * holds the Drive writes grant, which a sharing listing takes.
 */
async function sharingListing() {
  const backend = workspaceBackend();
  const drive = workspaceHarness(
    backend, "drive", {scope: {kind: "account"}, access: "write"},
    [GOOGLE_DRIVE_RESOURCE.urlPattern, DRIVE_WRITES_GRANT]);
  using session = await drive.driveSession();
  const entries = await session.listAccess(DOC);
  return {backend, drive, entries, observations: await drive.observations()};
}

/**
 * Lists a file's comments through a Drive account binding of `access`, and asks which of four
 * observers may see what the listing's last observation reported: one who can open the file and
 * comment on it, one who can only view it, one who holds no Drive grant, and one who cannot open
 * it.
 */
async function commentObservers(access?: "write") {
  const backend = workspaceBackend();
  const drive = workspaceHarness(
    backend, "drive", {scope: {kind: "account"}, ...(access ? {access} : {})});
  using session = await drive.driveSession();
  using cursor = await session.listComments(DOC);
  expect(await cursor.next()).toBeNull();
  const reported = (await drive.observations()).at(-1)?.subresources ?? [];
  const observers = [
    {id: "commenter", userObjectId: await drive.observer("commenter-token", [DOC], {drive: true})},
    {
      id: "viewer",
      userObjectId: await drive.observer("viewer-token", [DOC], {drive: true, canComment: false}),
    },
    {id: "ungranted", userObjectId: await drive.observer("ungranted-token", [DOC])},
    {id: "outsider", userObjectId: await drive.observer("outsider-token", [], {drive: true})},
  ];
  return {reported, allowed: await drive.verify(observers, reported), lookups: backend.state.lookups};
}

describe("Drive, Docs, Sheets and Slides verifyObserverAccess", () => {
  it("admits to a file's comments whoever can open the file, whether or not they can comment on it", async () => {
    const {reported, allowed, lookups} = await commentObservers();

    expect(reported).toEqual([`drive/file/${DOC}`]);
    expect(allowed).toEqual({allowedObserverIds: ["commenter", "viewer"]});
    expect(lookups).toEqual(expect.arrayContaining([
      `commenter-token drive ${DOC}`, `viewer-token drive ${DOC}`, `outsider-token drive ${DOC}`,
    ]));
    // Denied for the missing Drive grant, without Drive being asked.
    expect(lookups.filter(lookup => lookup.startsWith("ungranted-token"))).toEqual([]);
  });

  it("admits to a file's sharing whoever can open the file, whether or not they can share it", async () => {
    const {backend, drive, observations} = await sharingListing();
    const reported = observations.at(-1)?.subresources ?? [];
    const observers = [
      {id: "sharer", userObjectId: await drive.observer("sharer-token", [DOC], {drive: true})},
      {
        id: "viewer",
        userObjectId: await drive.observer("viewer-token", [DOC], {drive: true, canShare: false}),
      },
      {id: "ungranted", userObjectId: await drive.observer("ungranted-token", [DOC])},
      {id: "outsider", userObjectId: await drive.observer("outsider-token", [], {drive: true})},
    ];

    expect(reported).toEqual([`drive/file/${DOC}`]);
    // An observer's own right to share is never asked: who can open a file sees its sharing.
    expect(await drive.verify(observers, reported))
      .toEqual({allowedObserverIds: ["sharer", "viewer"]});
    // Denied for the missing Drive grant, without Drive being asked.
    expect(backend.state.lookups.filter(lookup => lookup.startsWith("ungranted-token"))).toEqual([]);
  });

  it("checks a read and write binding's observers as a read-only one's", async () => {
    const {reported, allowed} = await commentObservers("write");

    expect(reported).toEqual([`drive/file/${DOC}`]);
    expect(allowed).toEqual({allowedObserverIds: ["commenter", "viewer"]});
  });

  it.each([
    {kind: "doc", scope: {documentId: DOC}, file: DOC, subresource: `docs/document/${DOC}`},
    {kind: "sheets", scope: {spreadsheetId: SHEET}, file: SHEET, subresource: `sheets/spreadsheet/${SHEET}`},
    {kind: "slides", scope: {presentationId: DECK}, file: DECK, subresource: `slides/presentation/${DECK}`},
  ] as const)("allows only the observers whose account can open the bound $kind file", async ({
    kind, scope, file, subresource,
  }) => {
    const binding = workspaceHarness(workspaceBackend(), kind, scope as Scope<typeof kind>);
    const observers = [
      {id: "reader", userObjectId: await binding.observer("reader-token", [file])},
      {id: "outsider", userObjectId: await binding.observer("outsider-token", [])},
    ];
    expect(await binding.verify(observers, [subresource])).toEqual({allowedObserverIds: ["reader"]});
  });

  it("allows a Drive file only to an account with a Drive grant, but a native file to any that opens it", async () => {
    const drive = workspaceHarness(workspaceBackend(), "drive", {scope: {kind: "account"}});
    const observers = [
      {id: "granted", userObjectId: await drive.observer("granted-token", [DOC], {drive: true})},
      {id: "ungranted", userObjectId: await drive.observer("ungranted-token", [DOC])},
      {id: "outsider", userObjectId: await drive.observer("outsider-token", [], {drive: true})},
    ];
    expect(await drive.verify(observers, [`drive/file/${DOC}`])).toEqual({allowedObserverIds: ["granted"]});
    expect(await drive.verify(observers, [`docs/document/${DOC}`]))
      .toEqual({allowedObserverIds: ["granted", "ungranted"]});
  });

  it("allows a Drive folder only to an account that can list it, though it can see it", async () => {
    const drive = workspaceHarness(workspaceBackend(), "drive", {scope: {kind: "account"}});
    const observers = [
      {id: "viewer", userObjectId: await drive.observer("viewer-token", [LOCKED, OPEN], {drive: true})},
    ];
    expect(await drive.verify(observers, [`drive/folder/${LOCKED}`])).toEqual({allowedObserverIds: []});
    expect(await drive.verify(observers, [`drive/file/${LOCKED}`])).toEqual({allowedObserverIds: ["viewer"]});
    expect(await drive.verify(observers, [`drive/folder/${OPEN}`, `drive/file/${LOCKED}`]))
      .toEqual({allowedObserverIds: ["viewer"]});
  });

  it("allows a copy's result only to an account that can list the folder it goes into, though it can open the file", async () => {
    const drive = workspaceHarness(
      workspaceBackend(), "drive", {scope: {kind: "account"}, access: "write"},
      [GOOGLE_DRIVE_RESOURCE.urlPattern, DRIVE_WRITES_GRANT]);
    using session = await drive.driveSession();
    expect(await session.copyFile(REPORT, {folderId: LOCKED}))
      .toMatchObject({id: "copy-1", parentId: LOCKED, pending: true});
    const copied = (await drive.observations())
      .filter(observation => observation.title === "Check Google Drive copy");
    expect(copied).toHaveLength(1);

    const observers = [
      {id: "viewer", userObjectId: await drive.observer("viewer-token", [REPORT, LOCKED], {drive: true})},
    ];
    expect(await drive.verify(observers, copied[0].subresources ?? [])).toEqual({allowedObserverIds: []});
  });

  it("allows a Drive file's content only to an account that may download it, though it can see it", async () => {
    const drive = workspaceHarness(workspaceBackend(), "drive", {scope: {kind: "account"}});
    const observers = [
      {id: "viewer", userObjectId: await drive.observer("viewer-token", [RESTRICTED, REPORT], {drive: true})},
    ];
    expect(await drive.verify(observers, [`drive/content/${RESTRICTED}`])).toEqual({allowedObserverIds: []});
    expect(await drive.verify(observers, [`drive/file/${RESTRICTED}`])).toEqual({allowedObserverIds: ["viewer"]});
    expect(await drive.verify(observers, [`drive/content/${REPORT}`, `drive/file/${RESTRICTED}`]))
      .toEqual({allowedObserverIds: ["viewer"]});
  });

  it.each([
    {
      kind: "doc", scope: {documentId: DOC}, valid: `docs/document/${DOC}`,
      refused: [
        "sheets/spreadsheet/x", `drive/file/${DOC}`, "slides/presentation/x", "docs/document/d%6Fc",
        `drive/comments/${DOC}`, `drive/access/${DOC}`,
      ],
    },
    {
      kind: "sheets", scope: {spreadsheetId: SHEET}, valid: `sheets/spreadsheet/${SHEET}`,
      refused: [
        "docs/document/x", `drive/file/${SHEET}`, "sheets/spreadsheet/x/sheet/0",
        `drive/comments/${DOC}`, `drive/access/${DOC}`,
      ],
    },
    {
      kind: "slides", scope: {presentationId: DECK}, valid: `slides/presentation/${DECK}`,
      refused: [
        "sheets/spreadsheet/x", `drive/folder/${DECK}`, `drive/comments/${DOC}`,
        `drive/access/${DOC}`,
      ],
    },
    {
      kind: "drive", scope: {scope: {kind: "account"}}, valid: `drive/file/${DOC}`,
      refused: [
        // Another Google gatekeeper's ID, which the observer's account could check.
        "calendar/freeBusy/alice%40example.com",
        "docs/document/d%6Fc",
        "drive/drive/x",
        "drive/file/x/folder/y",
        "drive/file",
        // No binding reports a file's comments, or its sharing, under an ID of their own.
        `drive/comments/${DOC}`,
        `drive/access/${DOC}`,
      ],
    },
  ] as const)("refuses the whole $kind call for an ID that binding never reports", async ({
    kind, scope, valid, refused,
  }) => {
    const backend = workspaceBackend();
    const binding = workspaceHarness(backend, kind, scope as Scope<typeof kind>);
    const observers = [
      {id: "viewer", userObjectId: await binding.observer("viewer-token", [DOC, SHEET, DECK], {drive: true})},
    ];
    for (const id of refused) {
      await expect(binding.verify(observers, [valid, id]), id).rejects.toThrow(/subresource ID/);
    }
    expect(backend.state.lookups).toEqual([]);
  });

  it("fails the whole call when Docs cannot tell", async () => {
    const backend = workspaceBackend();
    const doc = workspaceHarness(backend, "doc", {documentId: DOC});
    const observers = [
      {id: "reader", userObjectId: await doc.observer("reader-token", [DOC])},
      {id: "flaky", userObjectId: await doc.observer("flaky-token", [DOC])},
    ];
    backend.state.failing.add("flaky-token");
    await expect(doc.verify(observers, [`docs/document/${DOC}`])).rejects.toThrow(/500/);
  });

  it("throws when Docs refuses for a reason, which says nothing about access, and asks again next time", async () => {
    const backend = workspaceBackend();
    const doc = workspaceHarness(backend, "doc", {documentId: DOC});
    const observers = [{id: "reader", userObjectId: await doc.observer("reader-token", [DOC])}];
    backend.state.refusals.set("reader-token", "ACCESS_TOKEN_SCOPE_INSUFFICIENT");
    await expect(doc.verify(observers, [`docs/document/${DOC}`])).rejects.toThrow(/http=403/);

    backend.state.refusals.clear();
    expect(await doc.verify(observers, [`docs/document/${DOC}`])).toEqual({allowedObserverIds: ["reader"]});
  });

  it("throws when Docs refuses with an error it could not finish reading, and asks again next time", async () => {
    const backend = workspaceBackend();
    const doc = workspaceHarness(backend, "doc", {documentId: DOC});
    const observers = [{id: "reader", userObjectId: await doc.observer("reader-token", [DOC])}];
    backend.state.stalled.add("reader-token");
    await expect(doc.verify(observers, [`docs/document/${DOC}`])).rejects.toThrow(/http=403/);

    backend.state.stalled.clear();
    expect(await doc.verify(observers, [`docs/document/${DOC}`])).toEqual({allowedObserverIds: ["reader"]});
  });

  it("fails the whole call when Drive cannot tell", async () => {
    const backend = workspaceBackend();
    const drive = workspaceHarness(backend, "drive", {scope: {kind: "account"}});
    const observers = [
      {id: "viewer", userObjectId: await drive.observer("viewer-token", [DOC], {drive: true})},
      {id: "flaky", userObjectId: await drive.observer("flaky-token", [DOC], {drive: true})},
    ];
    backend.state.failing.add("flaky-token");
    await expect(drive.verify(observers, [`drive/file/${DOC}`])).rejects.toThrow(/500/);
  });
});

describe("Drive, Docs, Sheets and Slides addObserver", () => {
  it("still refuses a Doc observer who cannot open the document", async () => {
    const doc = workspaceHarness(workspaceBackend(), "doc", {documentId: DOC});
    await expect(doc.addObserver("outsider", await doc.observer("outsider-token", [])))
      .rejects.toThrow("does not have access to the bound Google Doc");
    await doc.addObserver("reader", await doc.observer("reader-token", [DOC]));
  });

  it("still refuses a Drive observer without a Drive grant, even one who can open the files", async () => {
    const drive = workspaceHarness(workspaceBackend(), "drive", {scope: {kind: "account"}});
    await expect(drive.addObserver("ungranted", await drive.observer("ungranted-token", [DOC])))
      .rejects.toThrow("has not granted Google Drive access");
    await drive.addObserver("granted", await drive.observer("granted-token", [], {drive: true}));
  });

  it("still refuses a Drive file binding's observer who cannot see the bound file", async () => {
    const drive = workspaceHarness(workspaceBackend(), "drive", {scope: {kind: "file", fileId: DOC}});
    await expect(drive.addObserver("outsider", await drive.observer("outsider-token", [], {drive: true})))
      .rejects.toThrow("cannot access Drive data this workspace has read");
    await drive.addObserver("viewer", await drive.observer("viewer-token", [DOC], {drive: true}));
  });

  it("does not ask about sharing when a collaborator joins", async () => {
    const drive = workspaceHarness(
      workspaceBackend(), "drive", {scope: {kind: "file", fileId: DOC}, access: "write"});
    await drive.addObserver(
      "viewer", await drive.observer("viewer-token", [DOC], {drive: true, canShare: false}));
  });
});

/**
 * The four comment writes on `session`, each as a native promise: an RPC promise is callable, and
 * `rejects` calls what it can.
 */
const commentWrites = (
    session: Pick<GoogleDriveSession, "comment" | "suggestEdit" | "reply" | "resolve">,
) => [
  async () => await session.comment(DOC, "Hi"),
  async () => await session.suggestEdit(DOC, "Hello", "Hi"),
  async () => await session.reply(DOC, "doco.c1", "Yes."),
  async () => await session.resolve(DOC, "doco.c1"),
];

describe("a read and write Drive binding's comment writes, by its account", () => {
  it("name the step that allows changes while the account is connected and lacks the grant", async () => {
    const drive = workspaceHarness(
      workspaceBackend(), "drive", {scope: {kind: "account"}, access: "write"});
    using session = await drive.driveSession();
    for (const write of commentWrites(session)) {
      await expect(write()).rejects.toThrow("select \"Allow changes\"");
    }
    expect(await drive.observations()).toEqual([]);
  });

  // A disconnected account records no grant either, but allowing changes cannot restore its
  // connection: the binding names an account that is gone, and connecting again makes another.
  it("fail as its reads do once the account is disconnected, naming no step that cannot help", async () => {
    const drive = workspaceHarness(
      workspaceBackend(), "drive", {scope: {kind: "account"}, access: "write"});
    using session = await drive.driveSession();
    await drive.disconnectOwner();
    const disconnected = "The Google account this connection was made with has been disconnected";
    for (const write of commentWrites(session)) {
      await expect(write()).rejects.toThrow(disconnected);
    }
    await expect(Promise.resolve(session.getEntry(DOC))).rejects.toThrow(disconnected);
    expect(await drive.observations()).toEqual([]);
  });
});

/**
 * The props the account's entrypoint mints a Drive binding with for `url`, on a deployment whose
 * Worker has the environment `deployed`.
 */
async function mintedProps(url: string, deployed: {GOOGLE_DRIVE_ACCESS?: string} = {}) {
  const ctx = {
    props: {userObjectId: "account-id"},
    exports: {GoogleDriveGatekeeperImpl: ({props}: {props: unknown}) => props},
  };
  const minted = await new GatekeeperUserImpl(ctx as never, deployed as never)
    .getGatekeeperClassFor(url);
  return minted.class as unknown;
}

describe("a Drive resource URL's access level", () => {
  it.each([
    ["https://drive.google.com/drive/my-drive", {kind: "account"}],
    ["https://drive.google.com/drive/folders/F1", {kind: "folder", folderId: "F1"}],
    ["https://drive.google.com/file/d/D1/view", {kind: "file", fileId: "D1"}],
  ])("reaches the binding's props only as ?access=write (%s)", async (url, scope) => {
    for (const query of ["", "?access=read", "?access=WRITE", "?usp=sharing"]) {
      // Strict, so that a props object holding an `access` key fails, one holding `undefined` too.
      expect(await mintedProps(url + query), query)
        .toStrictEqual({userObjectId: "account-id", scope});
    }
    expect(await mintedProps(`${url}?access=write`))
      .toStrictEqual({userObjectId: "account-id", scope, access: "write"});
  });

  it.each([
    ["https://drive.google.com/drive/my-drive", {kind: "account"}],
    ["https://drive.google.com/drive/folders/F1", {kind: "folder", folderId: "F1"}],
    ["https://drive.google.com/file/d/D1/view", {kind: "file", fileId: "D1"}],
  ])("refuses a read and write URL where the deployment keeps Drive read-only (%s)", async (url, scope) => {
    const readOnly = {GOOGLE_DRIVE_ACCESS: "read"};
    // Refused and not narrowed: nothing is minted, so nothing stays read-only once the setting lifts.
    await expect(mintedProps(`${url}?access=write`, readOnly)).rejects.toThrow(new Error(
      "This deployment keeps Google Drive read-only, so this connection cannot be made with read " +
      "and write access. Connect it read-only, by leaving access=write out of the URL."));
    for (const query of ["", "?access=read"]) {
      expect(await mintedProps(url + query, readOnly), query)
        .toStrictEqual({userObjectId: "account-id", scope});
    }
    expect(await mintedProps(`${url}?access=write`, {GOOGLE_DRIVE_ACCESS: " Write "}))
      .toStrictEqual({userObjectId: "account-id", scope, access: "write"});
  });
});

describe("a Google Form binding's observations and observers", () => {
  const SUBRESOURCE = `forms/form/${FORM}`;

  it("reports the form on every read: the form, each page of responses, and one response", async () => {
    const form = workspaceHarness(workspaceBackend(), "form", {formId: FORM});
    using session = await form.formSession();
    expect(await session.getForm()).toMatchObject({formId: FORM, title: "Survey", items: [{itemId: "i1"}]});
    using cursor = await session.listResponses();
    const pages = [];
    for (let page = await cursor.next(); page !== null; page = await cursor.next()) {
      pages.push(page.map(response => response.responseId));
    }
    expect(pages).toEqual([["r1"], ["r2"]]);
    expect(await session.getResponse("r2")).toMatchObject({
      responseId: "r2", answers: [{questionId: "q1", question: "Name", values: ["Ana"]}],
    });
    const observations = await form.observations();
    expect(observations.map(({title, subresources}) => [title, subresources])).toEqual([
      ["Read Google Form", [SUBRESOURCE]],
      ["Read Google Form responses", [SUBRESOURCE]],
      ["Read Google Form responses", [SUBRESOURCE]],
      ["Read a Google Form response", [SUBRESOURCE]],
    ]);
    // The workspace keeps these after the connection goes, when nothing checks the form's title.
    expect(JSON.stringify(observations)).not.toContain("Survey");
  });

  // A run of long answers must not stop a listing at one page for good.
  it("asks again with fewer responses for a page too large to read", async () => {
    const backend = workspaceBackend();
    const form = workspaceHarness(backend, "form", {formId: FORM});
    backend.state.oversizedPageSize = "100";
    using session = await form.formSession();
    using cursor = await session.listResponses();
    const ids = [];
    for (let page = await cursor.next(); page !== null; page = await cursor.next()) {
      ids.push(...page.map(response => response.responseId));
    }
    expect(ids).toEqual(["r1", "r2"]);
    expect(backend.state.formRequests.filter(url => url.pathname.endsWith("/responses"))
      .map(url => [url.searchParams.get("pageSize"), url.searchParams.get("pageToken")]))
      .toEqual([["100", null], ["20", null], ["100", "p2"]]);
  });

  // A response's own lastSubmittedAt, passed back as the cutoff, keeps all nine of Google's
  // fractional digits: rounded down to milliseconds, every poll would return that response again.
  it("asks for responses submitted after a moment in RFC 3339 UTC, and refuses one it can't read", async () => {
    const backend = workspaceBackend();
    const form = workspaceHarness(backend, "form", {formId: FORM});
    using session = await form.formSession();
    for (const submittedAfter of [
      "2026-12-01T12:00:00+02:00", "2026-12-02T10:00:00.045123456Z", "2026-12-01T12:00:00.5+02:00",
      "2026-12-01",
    ]) {
      using cursor = await session.listResponses({submittedAfter});
      await cursor.next();
    }
    let listed = backend.state.formRequests.filter(url => url.pathname.endsWith("/responses"));
    expect([...new Set(listed.map(url => url.searchParams.get("filter")))]).toEqual([
      "timestamp > 2026-12-01T10:00:00Z", "timestamp > 2026-12-02T10:00:00.045123456Z",
      "timestamp > 2026-12-01T10:00:00.5Z", "timestamp > 2026-12-01T00:00:00Z",
    ]);
    // A day the calendar lacks is refused, not read as the day it would roll over to.
    for (const submittedAfter of [
      "last week", "2026-02-30T00:00:00Z", "2026-02-30", "2026-12-01T24:00:00Z", "2026-12-01T10:00:00+24:00",
    ]) {
      await expect(Promise.resolve(session.listResponses({submittedAfter})), submittedAfter).rejects.toThrow(
        '"submittedAfter" must be an ISO 8601 timestamp, such as "2026-12-01T00:00:00Z".');
    }
  });

  it("refuses a malformed response ID unasked, and says an unknown one has no response", async () => {
    const backend = workspaceBackend();
    const form = workspaceHarness(backend, "form", {formId: FORM});
    using session = await form.formSession();
    await expect(Promise.resolve(session.getResponse("../r1"))).rejects.toThrow('No response with ID "../r1" to this form.');
    expect(backend.state.formRequests).toEqual([]);
    await expect(Promise.resolve(session.getResponse("missing"))).rejects.toThrow('No response with ID "missing" to this form.');
    expect(await form.observations()).toEqual([]);
  });

  // A cursor reads the form once, to label every page; a failed read must not fail the pages after.
  it("reads the form again for the next page when the read for the first failed", async () => {
    const backend = workspaceBackend();
    const form = workspaceHarness(backend, "form", {formId: FORM});
    using session = await form.formSession();
    using cursor = await session.listResponses();
    // More than the request's own retries, so the page fails.
    backend.state.formReadFailures = 3;
    await expect(Promise.resolve(cursor.next())).rejects.toThrow(/http=500/);
    expect((await cursor.next())?.map(response => response.answers[0]?.question)).toEqual(["Name"]);
  });

  it("refuses an answer that is not the response it asked for", async () => {
    const backend = workspaceBackend();
    const form = workspaceHarness(backend, "form", {formId: FORM});
    backend.state.responseOverride = {responseId: "r1"};
    using session = await form.formSession();
    await expect(Promise.resolve(session.getResponse("r2")))
      .rejects.toThrow("Google Forms returned a different response");
    expect(await form.observations()).toEqual([]);
  });

  it("allows only the observers whose own account can open the form and list its responses", async () => {
    const backend = workspaceBackend();
    const form = workspaceHarness(backend, "form", {formId: FORM});
    backend.state.noResponses.add("respondent-token");
    const observers = [
      {id: "editor", userObjectId: await form.observer("editor-token", [FORM])},
      {id: "respondent", userObjectId: await form.observer("respondent-token", [FORM])},
      {id: "outsider", userObjectId: await form.observer("outsider-token", [])},
    ];
    expect(await form.verify(observers, [SUBRESOURCE])).toEqual({allowedObserverIds: ["editor"]});
    expect(backend.state.lookups).toEqual(expect.arrayContaining([
      `editor-token forms ${FORM}`, `editor-token forms ${FORM} responses`,
      `respondent-token forms ${FORM} responses`,
    ]));
    // The responses check reads no response.
    expect(backend.state.formRequests.filter(url => url.pathname.endsWith("/responses"))
      .map(url => url.searchParams.get("fields"))).toEqual(["nextPageToken", "nextPageToken"]);
  });

  it("throws for an observer whose check Google fails, rather than denying them", async () => {
    const backend = workspaceBackend();
    const form = workspaceHarness(backend, "form", {formId: FORM});
    const userObjectId = await form.observer("failing-token", [FORM]);
    backend.state.failing.add("failing-token");
    await expect(form.verify([{id: "failing", userObjectId}], [SUBRESOURCE])).rejects.toThrow();
  });

  it.each(["docs/document/x", `drive/file/${FORM}`, `slides/presentation/${FORM}`, `forms/form/${FORM}/item/i1`])(
    "refuses the ID %s, which its reads never report", async subresource => {
      const form = workspaceHarness(workspaceBackend(), "form", {formId: FORM});
      const userObjectId = await form.observer("editor-token", [FORM]);
      await expect(form.verify([{id: "editor", userObjectId}], [subresource])).rejects.toThrow();
    });

  // The Workshop shows a description to collaborators no read has been checked for.
  it("describes the form without its title, which only a checked read discloses", async () => {
    const backend = workspaceBackend();
    const form = workspaceHarness(backend, "form", {formId: FORM});
    const description = await form.formDescribe();
    expect(description).toMatchObject({
      url: `https://docs.google.com/forms/d/${FORM}/edit`, title: "Google Form", tsType: "GoogleFormSession",
    });
    expect(JSON.stringify(description)).not.toContain("Survey");
    // It still opens the form, so a connection its account cannot read fails at once.
    expect(backend.state.formRequests.map(url => url.pathname)).toEqual([`/v1/forms/${FORM}`]);
  });

  it("admits at addObserver without asking Google, and has no history to export", async () => {
    const backend = workspaceBackend();
    const form = workspaceHarness(backend, "form", {formId: FORM});
    await form.addObserver("outsider", await form.observer("outsider-token", []));
    expect(backend.state.lookups).toEqual([]);
    expect(await form.formHistory()).toEqual([]);
  });
});
