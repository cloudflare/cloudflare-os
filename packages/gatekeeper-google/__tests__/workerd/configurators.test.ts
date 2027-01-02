import { env, type RpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AccessTokenRequest } from "../../src/auth-retry";
import type { ChatAppEnv } from "../../src/chat-app";
import type { OfficeConversionResult, OfficeFileInspection } from "../../src/office-conversion";
import { GOOGLE_DOC_MIME_TYPE, GOOGLE_SHEET_MIME_TYPE, GOOGLE_SLIDES_MIME_TYPE } from "../../src/drive-session";
import { GatekeeperUserImpl, UserAccount } from "../../src/google";
import {
  calendarPickerRank, hasCalendarPrivateAccessRole, hasCalendarReadRole, hasCalendarWriteRole,
} from "../../src/calendar-api";
import {
  BigQueryConfiguratorUI, CalendarConfiguratorUI, ChatAppSpaceConfiguratorUI, ChatSpaceConfiguratorUI,
  CreationLocationConfiguratorUI, DriveConfiguratorUI, GoogleGroupConfiguratorUI,
} from "../../src/google-configurators";
import type { GoogleAccessToken } from "../../src/google-api";
import { FOLDER_MIME_TYPE as FOLDER, SHORTCUT_MIME_TYPE as SHORTCUT } from "../../src/drive-api";
import {
  CREATED_FILES_GRANT, DRIVE_WRITES_GRANT, GOOGLE_DOC_RESOURCE, GOOGLE_DRIVE_FILE_RESOURCE, GOOGLE_DRIVE_FOLDER_RESOURCE,
  GOOGLE_CHAT_APP_SPACE_RESOURCE, GOOGLE_DRIVE_RESOURCE, GOOGLE_SHEETS_RESOURCE, GOOGLE_SLIDES_RESOURCE,
  OFFICE_IMPORT_GRANT, SUPPORTED_RESOURCES,
  SHARED_DRIVES_GRANT, resourceUrlPatternsToOAuthScopes,
} from "../../src/resources";

const token = (value: string): GoogleAccessToken => ({
  token: value,
  expires: new Date(Date.now() + 3600_000),
});

/**
 * What a one-event listing of a colleague's calendar answers, as `role` sees it: only the fields its
 * (flat) partial-response mask asks for, as Google returns, so a mask leaving out `accessRole` fails.
 */
const colleagueListing = (url: URL, role: string) => {
  let shown = { summary: "Colleague", accessRole: role };
  let fields = url.searchParams.get("fields")?.split(",");
  return Response.json(fields ? Object.fromEntries(Object.entries(shown).filter(([key]) => fields.includes(key))) : shown);
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Google resource configurators", () => {
  it("resolves the primary Calendar alias to its stable ID", async () => {
    let getToken = vi.fn(async () => token("access-token"));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      id: "person@example.com",
      summary: "Primary calendar",
      primary: true,
    })));

    await expect(new CalendarConfiguratorUI(getToken).getPrimaryCalendarId())
      .resolves.toBe("person@example.com");
  });

  describe("Drive picker", () => {
    const picker = (holdsSharedDrivesGrant = true) => new DriveConfiguratorUI(
      async () => token("access-token"), async grant => grant !== SHARED_DRIVES_GRANT || holdsSharedDrivesGrant,
      true);

    /**
     * Answers each Drive request from `routes` by path, recording every URL asked for. A batch is
     * answered part by part from the `/files/<id>` routes.
     */
    const stubDrive = (routes: Record<string, unknown>) => {
      const calls: URL[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        calls.push(url);
        if (url.pathname === "/batch/drive/v3") return batchResponse(String(init?.body), routes);
        const path = url.pathname.replace(/^\/drive\/v3/, "");
        return path in routes
          ? Response.json(routes[path])
          : Response.json({ error: { code: 404, message: "File not found" } }, { status: 404 });
      }));
      return calls;
    };

    const batchResponse = (body: string, routes: Record<string, unknown>) => {
      const parts = [...body.matchAll(/GET \/drive\/v3\/files\/([^?]+)\?/g)].map(([, id], index) => {
        const file = routes[`/files/${decodeURIComponent(id)}`];
        return [
          "--batch", "Content-Type: application/http", `Content-ID: <response-item-${index}>`, "",
          file ? "HTTP/1.1 200 OK" : "HTTP/1.1 404 Not Found", "Content-Type: application/json", "",
          JSON.stringify(file ?? {}),
        ].join("\r\n");
      });
      return new Response(`${parts.join("\r\n")}\r\n--batch--\r\n`,
        { headers: { "Content-Type": "multipart/mixed; boundary=batch" } });
    };

    // My Drive's root can be bound only by its real ID: the folder scope refuses the `root` alias.
    it("opens on the account's groupings, with My Drive by its real ID", async () => {
      stubDrive({ "/files/root": { id: "0AMyRoot", name: "My Drive" } });

      await expect(picker().listDriveNodes("drive", "", null)).resolves.toEqual({
        nodes: [
          { id: "folder:0AMyRoot", title: "My Drive", kind: "folder", listable: true },
          { id: "shared-drives", title: "Shared drives", kind: "group" },
          { id: "shared-with-me", title: "Shared with me", kind: "group" },
          { id: "recent", title: "Recent", kind: "group" },
        ],
      });
    });

    // A reconnect from the picker's Allow access can sign the account in as someone else.
    it("reads My Drive's root afresh for every listing", async () => {
      const browser = picker();
      stubDrive({ "/files/root": { id: "alice-root", name: "My Drive" } });
      await browser.listDriveNodes("drive", "", null);
      stubDrive({ "/files/root": { id: "bob-root", name: "My Drive" } });

      await expect(browser.listDriveNodes("drive", "", null)).resolves.toMatchObject({
        nodes: expect.arrayContaining([expect.objectContaining({ id: "folder:bob-root" })]),
      });
    });

    it("lists a folder's children folders first, a shortcut standing for its target", async () => {
      const calls = stubDrive({
        "/files": {
          nextPageToken: "page-3",
          files: [
            { id: "sub", name: "Plans", mimeType: FOLDER, capabilities: { canListChildren: true } },
            { id: "locked", name: "Archive", mimeType: FOLDER, capabilities: { canListChildren: false } },
            {
              id: "doc", name: "Notes", mimeType: "application/vnd.google-apps.document",
              modifiedTime: "2026-10-01T10:00:00Z", size: "1536",
            },
            {
              id: "link", name: "Team folder", mimeType: SHORTCUT,
              shortcutDetails: { targetId: "team", targetMimeType: FOLDER },
            },
            { id: "dangling", name: "Gone", mimeType: SHORTCUT, shortcutDetails: {} },
          ],
        },
        "/files/team": { id: "team", mimeType: FOLDER, trashed: false, capabilities: { canListChildren: true } },
      });

      await expect(picker().listDriveNodes("folder:F1", "", "page-2")).resolves.toEqual({
        nodes: [
          { id: "folder:sub", title: "Plans", kind: "folder", listable: true },
          { id: "folder:locked", title: "Archive", kind: "folder", listable: false },
          {
            id: "doc:doc", title: "Notes", kind: "file", mimeType: "application/vnd.google-apps.document",
            modifiedTime: "2026-10-01T10:00:00Z", size: 1536,
          },
          { id: "folder:team", title: "Team folder", kind: "folder", listable: true },
        ],
        nextCursor: "page-3",
      });
      expect(calls[0].searchParams.get("q")).toBe("trashed = false and 'F1' in parents");
      expect(calls[0].searchParams.get("corpora")).toBe("allDrives");
      expect(calls[0].searchParams.get("orderBy")).toBe("folder,name");
      expect(calls[0].searchParams.get("pageToken")).toBe("page-2");
    });

    it("lists only folders for a creation's location, and which ones take new files", async () => {
      const calls = stubDrive({
        "/files": {
          files: [
            { id: "open", name: "Plans", mimeType: FOLDER, capabilities: { canListChildren: true, canAddChildren: true } },
            { id: "viewer", name: "Archive", mimeType: FOLDER, capabilities: { canListChildren: true, canAddChildren: false } },
          ],
        },
      });
      const creating = new CreationLocationConfiguratorUI(async () => token("access-token"), async () => true, "create");

      await expect(creating.listFolders("folder:root", "", null)).resolves.toEqual({
        nodes: [
          { id: "folder:open", title: "Plans", kind: "folder", listable: true, addable: true },
          { id: "folder:viewer", title: "Archive", kind: "folder", listable: true },
        ],
      });
      expect(calls[0].searchParams.get("q")).toBe(`trashed = false and mimeType = '${FOLDER}' and 'root' in parents`);
    });

    // The creation picker's My Drive tab is Drive's `root` alias, so a folder's path, pasted or
    // looked up, must start there or at the Shared drives tab for the picker to open it in place.
    it("finds a creation's folder with its path under its tab", async () => {
      const folder = (id: string, name: string, parents?: string[], driveId?: string) => ({
        id, name, mimeType: FOLDER, trashed: false, ...parents && { parents }, ...driveId && { driveId },
        capabilities: { canListChildren: true, canAddChildren: true },
      });
      stubDrive({
        "/files/root": folder("0AMyRoot", "My Drive"),
        "/files/0AMyRoot": folder("0AMyRoot", "My Drive"),
        "/files/plans": folder("plans", "Plans", ["0AMyRoot"]),
        "/files/specs": folder("specs", "Specs", ["0ADrive"], "0ADrive"),
        "/files/0ADrive": folder("0ADrive", "Engineering", undefined, "0ADrive"),
        "/files/notes": { id: "notes", name: "Notes", mimeType: GOOGLE_DOC_MIME_TYPE, trashed: false },
        "/files/archive": { ...folder("archive", "Archive", ["0AMyRoot"]), capabilities: { canListChildren: true, canAddChildren: false } },
      });
      const creating = new CreationLocationConfiguratorUI(async () => token("access-token"), async () => true, "create");
      const pasted = async (id: string) =>
        (await creating.listFolders("folder:root", `https://drive.google.com/drive/folders/${id}`, null)).nodes;

      await expect(pasted("plans")).resolves.toEqual([{
        id: "folder:plans", title: "Plans", kind: "folder", listable: true, addable: true,
        path: [{ id: "folder:root", title: "My Drive", listable: true, addable: true }],
      }]);
      await expect(pasted("0AMyRoot"))
        .resolves.toMatchObject([{ id: "folder:root", title: "My Drive", addable: true, path: [] }]);
      await expect(pasted("specs")).resolves.toMatchObject([{
        id: "folder:specs", path: [{ id: "shared-drives" }, { id: "folder:0ADrive", title: "Engineering" }],
      }]);
      // A looked-up folder is the node a pasted link to it lists.
      for (let id of ["plans", "0AMyRoot", "specs"]) {
        await expect(creating.getFolder(`folder:${id}`), id).resolves.toEqual((await pasted(id))[0]);
      }
      await expect(creating.getFolder("folder:notes")).resolves.toBeNull();
      await expect(creating.getFolder("folder:gone")).resolves.toBeNull();

      // A suggested place to create something is a link, as a browser shows it or the picker mints
      // it, to a folder this account can add files to.
      for (let [url, id] of [
        ["https://drive.google.com/drive/u/1/folders/plans", "folder:plans"],
        ["https://drive.google.com/drive/folders/0AMyRoot", "folder:root"],
        ["https://drive.google.com/drive/folders/root", "folder:root"],
        ["https://drive.google.com/drive/my-drive", "folder:root"],
        ["https://drive.google.com/drive/folders/archive", null],
        ["https://drive.google.com/drive/folders/notes", null],
        ["https://drive.google.com/drive/folders/%E0%A4%A", null],
        ["https://docs.google.com/document/d/notes/edit", null],
        ["not a url", null],
      ] as const) await expect(creating.folderForUrl(url), url).resolves.toBe(id);
    });

    // A shortcut outlives its target being deleted, unshared or trashed, and a listing says nothing
    // of the target, so what the shortcut offers is decided by the target as read.
    it("offers a shortcut only for a target that could be connected", async () => {
      const shortcut = (id: string, targetId: string, targetMimeType: string) =>
        ({ id, name: id, mimeType: SHORTCUT, shortcutDetails: { targetId, targetMimeType } });
      stubDrive({
        "/files": {
          files: [
            shortcut("Report", "q3", "application/pdf"),
            shortcut("Restricted", "limited", FOLDER),
            shortcut("Deleted", "gone", "application/pdf"),
            shortcut("Unshared", "unshared", FOLDER),
            shortcut("Binned", "trashed", "application/pdf"),
          ],
        },
        "/files/q3": { id: "q3", mimeType: "application/pdf", trashed: false },
        "/files/limited": { id: "limited", mimeType: FOLDER, trashed: false, capabilities: { canListChildren: false } },
        "/files/trashed": { id: "trashed", mimeType: "application/pdf", trashed: true },
      });

      await expect(picker().listDriveNodes("folder:F1", "", null)).resolves.toEqual({
        nodes: [
          { id: "file:q3", title: "Report", kind: "file", mimeType: "application/pdf" },
          { id: "folder:limited", title: "Restricted", kind: "folder", listable: false },
        ],
      });
    });

    it("lists the shared drives and what is shared with this account", async () => {
      const calls = stubDrive({
        "/drives": { drives: [{ id: "0ADrive", name: "Engineering" }] },
        "/files": { files: [{ id: "s1", name: "Budget", mimeType: "application/pdf" }] },
      });
      const browser = picker();

      await expect(browser.listDriveNodes("shared-drives", "", null)).resolves.toEqual({
        nodes: [{ id: "folder:0ADrive", title: "Engineering", kind: "sharedDrive" }],
      });
      await expect(browser.listDriveNodes("shared-with-me", "", null)).resolves.toEqual({
        nodes: [{ id: "file:s1", title: "Budget", kind: "file", mimeType: "application/pdf" }],
      });
      expect(calls[1].searchParams.get("q")).toBe("trashed = false and sharedWithMe = true");
    });

    // A native file connects as its editable type, and an Office file as the one it converts into.
    it("names Docs, Sheets and Slides files, native or Office, by the kind they connect as", async () => {
      stubDrive({
        "/files": {
          files: [
            { id: "d1", name: "Notes", mimeType: "application/vnd.google-apps.document" },
            { id: "d2", name: "Notes.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
            { id: "s1", name: "Budget", mimeType: "application/vnd.google-apps.spreadsheet" },
            { id: "s2", name: "Budget.XLSM", mimeType: "application/vnd.ms-excel.sheet.macroEnabled.12" },
            { id: "p1", name: "Deck.pptx", mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation" },
            { id: "f1", name: "Data.csv", mimeType: "text/csv" },
          ],
        },
      });

      const { nodes } = await picker().listDriveNodes("folder:F1", "", null);

      expect(nodes.map(node => node.id)).toEqual(
        ["doc:d1", "doc:d2", "sheets:s1", "sheets:s2", "slides:p1", "file:f1"]);
    });

    it("lists recent files, newest first, leaving folders to be browsed", async () => {
      const calls = stubDrive({
        "/files": {
          files: [
            { id: "d1", name: "Notes", mimeType: "application/vnd.google-apps.document" },
            {
              id: "link", name: "Team folder", mimeType: SHORTCUT,
              shortcutDetails: { targetId: "team", targetMimeType: FOLDER },
            },
          ],
        },
        "/files/team": { id: "team", mimeType: FOLDER, trashed: false, capabilities: { canListChildren: true } },
      });

      await expect(picker().listDriveNodes("recent", "", null)).resolves.toEqual({
        nodes: [{ id: "doc:d1", title: "Notes", kind: "file", mimeType: "application/vnd.google-apps.document" }],
      });
      // Folders before paging, so they cannot empty a page; a shortcut to one only once resolved.
      expect(calls[0].searchParams.get("q")).toBe(`trashed = false and mimeType != '${FOLDER}'`);
      expect(calls[0].searchParams.get("corpora")).toBe("user");
      expect(calls[0].searchParams.get("orderBy")).toBe("modifiedTime desc");
    });

    // `drives.list` needs `drive.readonly`, which browsing does not, so the picker asks for it.
    it("names the grant listing shared drives needs, without asking Drive, until the account holds it", async () => {
      const calls = stubDrive({ "/drives": { drives: [] } });

      await expect(picker(false).listDriveNodes("shared-drives", "", null))
        .resolves.toEqual({ nodes: [], needsGrant: SHARED_DRIVES_GRANT });
      expect(calls).toEqual([]);
    });

    // Search spans every corpus wherever the picker is open, so each result says whose it is.
    it("searches every drive by name, saying where each result lives", async () => {
      const calls = stubDrive({
        "/files": {
          files: [
            { id: "mine", name: "Team plans", mimeType: FOLDER, capabilities: { canListChildren: true } },
            { id: "theirs", name: "Team budget", owners: [{ displayName: "Ada" }] },
            { id: "in-drive", name: "Team drive notes", driveId: "drive-1" },
          ],
        },
      });

      const { nodes } = await picker().listDriveNodes("folder:F1", "Team", null);

      expect(nodes.map(node => [node.id, node.detail])).toEqual([
        ["folder:mine", "My Drive"],
        ["file:theirs", "Ada"],
        ["file:in-drive", "In a shared drive"],
      ]);
      expect(calls[0].searchParams.get("corpora")).toBe("allDrives");
      expect(calls[0].searchParams.get("q")).toBe("trashed = false and name contains 'Team'");
    });

    // Duplicate names are ordinary, and a shared file can be named to look like one of the user's
    // own, so without a differentiator the user cannot see which capability they are granting. A
    // unique name needs none.
    it("tells apart nodes whose names look the same", async () => {
      const long = "x".repeat(240);
      const names = ["Budget", "Budget\u200e", "budget\u200b", "Budget plan", `${long}A`, `${long}B`];
      stubDrive({
        "/files": {
          files: [
            ...names.map((name, index) => ({ id: `id${index}`, name })),
            { id: "1AbCdEfGhIjKlMnOpQrStUv_platform", name: "Engineering", driveId: "d1" },
          ],
        },
      });

      const { nodes } = await picker().listDriveNodes("drive", "Budget", null);

      expect(nodes.map(node => node.detail)).toEqual([
        "My Drive · id0", "My Drive · id1", "My Drive · id2", "My Drive", "My Drive · id4",
        "My Drive · id5", "In a shared drive",
      ]);
    });

    // The links Drive's and Docs' Copy link give out, and a browser's address bar, which adds the
    // signed-in account's index when there are several. A link finds the node the picker would list.
    it.each([
      ["a folder's sharing link", "https://drive.google.com/drive/folders/D2?usp=sharing", "folder:D2"],
      ["a folder from the address bar", "https://drive.google.com/drive/u/1/folders/D2", "folder:D2"],
      ["a file's sharing link", " https://drive.google.com/file/d/F7/view?usp=drive_link ", "file:F7"],
      ["a Google Doc's file sharing link", "https://drive.google.com/file/d/F9/view", "doc:F9"],
      ["a Google Doc's link", "https://docs.google.com/document/d/F9/edit?usp=sharing", "doc:F9"],
      ["a Google Sheet from the address bar", "https://docs.google.com/spreadsheets/u/0/d/F8/edit#gid=0", "sheets:F8"],
    ])("finds the node %s names, instead of searching for it by name", async (_, link, id) => {
      const calls = stubDrive({
        "/files/D2": { id: "D2", name: "Specs", mimeType: FOLDER, capabilities: { canListChildren: true } },
        "/files/F7": { id: "F7", name: "Q3.pdf", mimeType: "application/pdf" },
        "/files/F8": { id: "F8", name: "Q3", mimeType: "application/vnd.google-apps.spreadsheet" },
        "/files/F9": { id: "F9", name: "Q3", mimeType: "application/vnd.google-apps.document" },
        "/files/root": { id: "0AMyRoot", name: "My Drive", mimeType: FOLDER },
      });

      const { nodes } = await picker().listDriveNodes("folder:F1", link, null);

      expect(nodes.map(node => node.id)).toEqual([id]);
      expect(calls.map(url => url.pathname)).not.toContain("/drive/v3/files");
    });

    it("finds nothing for a Docs link to a file of another kind", async () => {
      stubDrive({ "/files/F7": { id: "F7", name: "Q3.pdf", mimeType: "application/pdf" } });

      await expect(picker().listDriveNodes("drive", "https://docs.google.com/document/d/F7/edit", null))
        .resolves.toEqual({ nodes: [] });
    });

    // An agent asking for a Drive file connection of a native file asked for it as a Drive file.
    it("keeps a pre-filled Drive file id for a Google Doc, so it binds as a Drive file", async () => {
      stubDrive({
        "/files/F9": { id: "F9", name: "Q3", mimeType: "application/vnd.google-apps.document" },
        "/files/root": { id: "0AMyRoot", name: "My Drive", mimeType: FOLDER },
      });

      await expect(picker().getDriveNode("file:F9")).resolves.toMatchObject({ id: "file:F9", kind: "file" });
      await expect(picker().getDriveNode("doc:F9")).resolves.toMatchObject({ id: "doc:F9", kind: "file" });
      await expect(picker().getDriveNode("sheets:F9")).resolves.toBeNull();
    });

    it("finds nothing for a link to a node this account cannot see", async () => {
      const calls = stubDrive({});

      await expect(picker().listDriveNodes("drive", "https://drive.google.com/file/d/F0/view", null))
        .resolves.toEqual({ nodes: [] });
      expect(calls.map(url => url.pathname)).not.toContain("/drive/v3/files");
    });

    // A folder with limited access shows its name to a reader of a file inside it, but not its
    // children, so it can be shown on the path but not bound.
    it("finds a pre-filled file with the folders it lives in, and which of them it can list", async () => {
      const listable = { trashed: false, capabilities: { canListChildren: true } };
      stubDrive({
        "/files/F9": { id: "F9", name: "Q3.pdf", mimeType: "application/pdf", parents: ["A"] },
        "/files/A": {
          id: "A", name: "Archive", mimeType: FOLDER, parents: ["0AMyRoot"],
          trashed: false, capabilities: { canListChildren: false },
        },
        "/files/0AMyRoot": { id: "0AMyRoot", name: "My Drive", mimeType: FOLDER, ...listable },
        "/files/root": { id: "0AMyRoot", name: "My Drive", mimeType: FOLDER, ...listable },
      });

      await expect(picker().getDriveNode("file:F9")).resolves.toEqual({
        id: "file:F9", title: "Q3.pdf", kind: "file", mimeType: "application/pdf",
        path: [
          { id: "folder:0AMyRoot", title: "My Drive", listable: true },
          { id: "folder:A", title: "Archive", listable: false },
        ],
      });
    });

    it("places a pre-filled folder in its shared drive, without asking for My Drive", async () => {
      const calls = stubDrive({
        "/files/D2": {
          id: "D2", name: "Specs", mimeType: FOLDER, driveId: "0ADrive", parents: ["0ADrive"],
          capabilities: { canListChildren: true },
        },
        "/files/0ADrive": { id: "0ADrive", name: "Engineering", mimeType: FOLDER, driveId: "0ADrive" },
      });

      await expect(picker().getDriveNode("folder:D2")).resolves.toMatchObject({
        id: "folder:D2",
        path: [{ id: "shared-drives", title: "Shared drives" }, { id: "folder:0ADrive", title: "Engineering" }],
      });
      expect(calls.map(url => url.pathname)).not.toContain("/drive/v3/files/root");
    });

    // The walk costs a request per level, so it stops 20 folders up.
    it.each([
      ["shows the path of a node 20 folders down", 20, 20],
      ["leaves out the path of a node deeper than that", 21, undefined],
    ])("%s", async (_, depth, pathLength) => {
      const ids = Array.from({ length: depth }, (_, index) => `F${index}`);
      stubDrive({
        "/files/leaf": { id: "leaf", name: "Leaf.pdf", mimeType: "application/pdf", parents: [ids[0]] },
        ...Object.fromEntries(ids.map((id, index) => [`/files/${id}`, {
          id, name: id, mimeType: FOLDER, ...(index + 1 < depth ? { parents: [ids[index + 1]] } : {}),
        }])),
        "/files/root": { id: ids.at(-1), name: "My Drive", mimeType: FOLDER },
      });

      const node = await picker().getDriveNode("file:leaf");

      expect(node?.path?.length).toBe(pathLength);
    });

    // A partial path would show the node somewhere it is not.
    it("leaves out the path of a file shared from a folder this account cannot see", async () => {
      stubDrive({ "/files/S1": { id: "S1", name: "Shared", mimeType: "text/plain", parents: ["hidden"] } });

      const node = await picker().getDriveNode("file:S1");

      expect(node).toMatchObject({ id: "file:S1" });
      expect(node).not.toHaveProperty("path");
    });

    it("finds nothing for an id naming the wrong kind of node, or one this account cannot see", async () => {
      stubDrive({ "/files/D1": { id: "D1", name: "A folder", mimeType: FOLDER } });
      const browser = picker();

      await expect(browser.getDriveNode("file:D1")).resolves.toBeNull();
      await expect(browser.getDriveNode("folder:missing")).resolves.toBeNull();
      await expect(browser.getDriveNode("shared-drives")).resolves.toBeNull();
    });

    // Every Drive type opens the one picker, and each is where a connection is made read and write.
    it.each([GOOGLE_DRIVE_RESOURCE, GOOGLE_DRIVE_FOLDER_RESOURCE, GOOGLE_DRIVE_FILE_RESOURCE])(
      "names the writes grant and reads it live, without asking Drive ($urlPattern)", async resource => {
        const calls = stubDrive({});
        const granted: string[] = [SHARED_DRIVES_GRANT];
        const account = {
          getAccessToken: vi.fn(async () => token("access-token")),
          getGrantedResourceUrlPatterns: vi.fn(async () => granted),
        };
        const ctx = {
          props: { userObjectId: "account-id" },
          exports: { UserAccount: { idFromString: () => "account-id", get: () => account } },
        };
        const frame = await new GatekeeperUserImpl(ctx as never, {} as never)
          .startResourceConfigurator(resource.urlPattern);
        const ui = frame.ui as unknown as { getWriteAccess(): Promise<unknown> };

        await expect(ui.getWriteAccess()).resolves.toEqual({ grant: DRIVE_WRITES_GRANT, held: false });
        // The grant lands while the dialog is open, and the same configurator sees it.
        granted.push(DRIVE_WRITES_GRANT);
        await expect(ui.getWriteAccess()).resolves.toEqual({ grant: DRIVE_WRITES_GRANT, held: true });
        expect(account.getGrantedResourceUrlPatterns).toHaveBeenCalledTimes(2);
        expect(calls).toEqual([]);
      });

    it("says whether the deployment offers read and write", async () => {
      const calls = stubDrive({});
      const account = {
        getAccessToken: vi.fn(async () => token("access-token")),
        getGrantedResourceUrlPatterns: vi.fn(async () => [DRIVE_WRITES_GRANT]),
      };
      const ctx = {
        props: { userObjectId: "account-id" },
        exports: { UserAccount: { idFromString: () => "account-id", get: () => account } },
      };
      /** What the picker's frame is told on a deployment whose Worker has the environment `deployed`. */
      const offers = async (deployed: { GOOGLE_DRIVE_ACCESS?: string }) => {
        const frame = await new GatekeeperUserImpl(ctx as never, deployed as never)
          .startResourceConfigurator(GOOGLE_DRIVE_RESOURCE.urlPattern);
        // The Drive pattern's frame is the picker's, which the frame's own type does not say.
        const ui = frame.ui as RpcStub<DriveConfiguratorUI>;
        return await ui.offersWriteAccess();
      };

      await expect(offers({})).resolves.toBe(true);
      await expect(offers({ GOOGLE_DRIVE_ACCESS: "read" })).resolves.toBe(false);
      // A value the setting does not know is read as the safe side.
      await expect(offers({ GOOGLE_DRIVE_ACCESS: "READ-ONLY" })).resolves.toBe(false);
      // The account is not asked either: the answer is the deployment's alone.
      expect(account.getGrantedResourceUrlPatterns).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    });
  });

  it("offers every calendar the account can read, but not free/busy-only ones", async () => {
    let getToken = vi.fn(async () => token("access-token"));
    let requestUrl: URL | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      requestUrl = new URL(input instanceof Request ? input.url : input);
      return Response.json({ items: [] });
    }));

    await new CalendarConfiguratorUI(getToken).listCalendars("");

    expect(requestUrl?.searchParams.get("minAccessRole")).toBe("reader");
  });

  it("ranks editable calendars first and finds any calendar by search, past a full page of read-only ones", async () => {
    let getToken = vi.fn(async () => token("access-token"));
    let readers = Array.from({ length: 250 }, (_, index) =>
      ({ id: `reader${index}@example.com`, summary: `Reader ${index} (zebra@example.com)`, accessRole: "reader" }));
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      let url = new URL(input instanceof Request ? input.url : input);
      return url.searchParams.has("pageToken")
        ? Response.json({ items: [
          { id: "team@example.com", summary: "Team", accessRole: "writer" },
          { id: "zebra@example.com", summary: "Zebra Engineering", accessRole: "reader" },
        ] })
        : Response.json({ items: readers, nextPageToken: "page-2" });
    }));
    let ui = new CalendarConfiguratorUI(getToken);

    let options = await ui.listCalendars("");

    expect(options).toHaveLength(250);
    expect(options[0]).toMatchObject({ value: "team@example.com" });
    await expect(ui.listCalendars("Zebra Engineering")).resolves.toMatchObject([{ value: "zebra@example.com" }]);
    // Its full ID finds it first, though every calendar ranked ahead of it mentions that address.
    expect((await ui.listCalendars("zebra@example.com"))[0]).toMatchObject({ value: "zebra@example.com" });
  });

  it("opens a calendar typed in by its ID, even one not on the account's list", async () => {
    let getToken = vi.fn(async () => token("access-token"));
    let roles: Record<string, string> = { "reader@example.com": "reader", "busy@example.com": "freeBusyReader" };
    let requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      let url = new URL(input instanceof Request ? input.url : input);
      requests.push(url.pathname);
      if (url.pathname === "/calendar/v3/users/me/calendarList") {
        return Response.json({ items: [{ id: "team@example.com", summary: "Team", accessRole: "owner" }] });
      }
      let listed = url.pathname.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events$/);
      let calendarId = listed && decodeURIComponent(listed[1]);
      if (calendarId?.endsWith("@example.co")) return new Response("rate limit", { status: 403 });
      let role = calendarId && roles[calendarId];
      return role ? colleagueListing(url, role) : new Response("Not Found", { status: 404 });
    }));
    let ui = new CalendarConfiguratorUI(getToken);
    let team = { value: "team@example.com", title: "Team", subtitle: "team@example.com", meta: "owner" };

    await expect(ui.listCalendars(" reader@example.com ")).resolves.toEqual([{
      value: "reader@example.com", title: "Colleague", subtitle: "reader@example.com", meta: "reader",
    }]);
    await expect(ui.getCalendarAccess("reader@example.com")).resolves.toBe("read");
    // Free/busy alone, or no access at all, offers nothing to connect, though not over what the list
    // matched.
    await expect(ui.listCalendars("busy@example.com")).resolves.toEqual([]);
    await expect(ui.listCalendars("nobody@example.com")).resolves.toEqual([]);
    await expect(ui.listCalendars("eam@example.com")).resolves.toEqual([team]);
    // A failed lookup keeps what the list matched, and fails the search only when that is nothing.
    await expect(ui.listCalendars("team@example.co")).resolves.toEqual([team]);
    await expect(ui.listCalendars("someone@example.co")).rejects.toThrow();
    // A search naming no complete calendar ID asks Google nothing more.
    requests.length = 0;
    await expect(ui.listCalendars("team@")).resolves.toEqual([team]);
    await expect(ui.listCalendars("planning")).resolves.toEqual([]);
    expect(requests).toEqual([]);
  });

  it("fails on a malformed Google response without quoting it", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      let url = new URL(input instanceof Request ? input.url : input);
      return url.pathname.endsWith("/events")
        ? new Response('{"summary": "Secret offsite with', { status: 200 })
        : new Response("Not Found", { status: 404 });
    }));

    let lookup = new CalendarConfiguratorUI(vi.fn(async () => token("access-token")))
      .getCalendarAccess("colleague@example.com");

    await expect(lookup).rejects.toThrow(/^Google Calendar's response was not valid JSON\.$/);
  });

  it("reports only Google's code when the token for looking up a typed-in calendar can't be refreshed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ items: [] })));
    let getToken = vi.fn(async () => token("access-token"));
    let ui = new CalendarConfiguratorUI(getToken);
    await expect(ui.listCalendars("")).resolves.toEqual([]);
    getToken.mockRejectedValueOnce(
      new Error("Failed to refresh access token: temporarily_unavailable SECRET_OAUTH_BODY_TEXT"));

    let failed = await ui.listCalendars("colleague@example.com").catch((error: Error) => error);

    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toMatch(/temporarily_unavailable/);
    expect((failed as Error).message).not.toContain("SECRET_OAUTH_BODY_TEXT");
  });

  it("refuses a connection, as the picker does, to a calendar the account sees only as free/busy", async () => {
    let roles: Record<string, string> = { "reader@example.com": "reader", "busy@example.com": "freeBusyReader" };
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      let url = new URL(input instanceof Request ? input.url : input);
      let listed = url.pathname.match(/^\/calendar\/v3\/calendars\/([^/]+)\/events$/);
      let role = listed && roles[decodeURIComponent(listed[1])];
      return role ? colleagueListing(url, role) : new Response("Not Found", { status: 404 });
    }));
    const account = { getAccessToken: async () => token("access-token") };
    const ctx = {
      props: { userObjectId: "account-id" },
      exports: {
        UserAccount: { idFromString: () => "account-id", get: () => account },
        GoogleCalendarGatekeeperImpl: ({ props }: { props: unknown }) => props,
      },
    };
    const user = new GatekeeperUserImpl(ctx as never, {} as never);

    await expect(user.getGatekeeperClassFor("https://calendar.google.com/calendar/busy%40example.com/"))
      .rejects.toThrow("can't read that calendar's events");
    // Minted to report what its reads show, so readers are admitted rather than held to the writer check
    // of bindings made before reads did.
    await expect(user.getGatekeeperClassFor("https://calendar.google.com/calendar/reader%40example.com/"))
      .resolves.toMatchObject({ class: { calendarId: "reader@example.com", reportsSubresources: true } });
    // The binding, not just the URL, carries a connection kept to reading.
    await expect(user.getGatekeeperClassFor("https://calendar.google.com/calendar/reader%40example.com/?access=read"))
      .resolves.toMatchObject({ class: { readOnly: true } });
    await expect(user.getGatekeeperClassFor("https://calendar.google.com/calendar/reader%40example.com/"))
      .resolves.toMatchObject({ class: expect.not.objectContaining({ readOnly: expect.anything() }) });
  });

  // A limited writer can edit the calendar but sees private events only as busy blocks, as a reader
  // does: both may be chosen as a binding target, and share its reads only as a reader would.
  it.each([
    ["owner", { read: true, write: true, private: true }],
    ["writer", { read: true, write: true, private: true }],
    ["writerWithoutPrivateAccess", { read: true, write: true, private: false }],
    ["reader", { read: true, write: false, private: false }],
    ["freeBusyReader", { read: false, write: false, private: false }],
    ["none", { read: false, write: false, private: false }],
  ])("separates reading, writing and private-event access for %s", (accessRole, expected) => {
    const calendar = { id: "shared@example.com", summary: "Shared", accessRole } as
      Parameters<typeof hasCalendarWriteRole>[0];

    expect({
      read: hasCalendarReadRole(calendar),
      write: hasCalendarWriteRole(calendar),
      private: hasCalendarPrivateAccessRole(calendar),
    }).toEqual(expected);
  });

  it("ranks calendars the account can edit before ones it can only read", () => {
    const calendar = (accessRole: string) =>
      ({ id: "shared@example.com", summary: "Shared", accessRole }) as Parameters<typeof calendarPickerRank>[0];
    expect(calendarPickerRank(calendar("writerWithoutPrivateAccess")))
      .toBeLessThan(calendarPickerRank(calendar("reader")));
  });

  it.each([
    ["owner", "write"],
    ["writer", "write"],
    ["writerWithoutPrivateAccess", "write"],
    ["reader", "read"],
    ["freeBusyReader", "none"],
  ] as const)("reports %s access accurately for an exact calendar", async (accessRole, expected) => {
    let getToken = vi.fn(async () => token("access-token"));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      id: "shared@example.com",
      summary: "Shared calendar",
      accessRole,
    })));

    await expect(new CalendarConfiguratorUI(getToken).getCalendarAccess("shared@example.com"))
      .resolves.toBe(expected);
  });

  it("treats inaccessible exact calendars as unavailable", async () => {
    let getToken = vi.fn(async () => token("access-token"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("not found", { status: 404 })));

    await expect(new CalendarConfiguratorUI(getToken).getCalendarAccess("private@example.com"))
      .resolves.toBe("none");
  });

  it("surfaces transient exact-calendar failures", async () => {
    let getToken = vi.fn(async () => token("access-token"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("unavailable", { status: 500 })));

    await expect(new CalendarConfiguratorUI(getToken).getCalendarAccess("shared@example.com"))
      .rejects.toThrow("Google Calendar API request failed: 500");
  });

  it("does not mistake a quota 403 for missing Calendar access", async () => {
    let getToken = vi.fn(async () => token("access-token"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("rate limit", { status: 403 })));

    await expect(new CalendarConfiguratorUI(getToken).getCalendarAccess("shared@example.com"))
      .rejects.toThrow("Google Calendar API request failed: 403");
  });

  it("refreshes a rejected Calendar access token", async () => {
    let getToken = vi.fn(async (opts?: AccessTokenRequest) =>
      token(opts?.forceRefresh ? "fresh" : "stale"));
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      let authorization = new Headers(init?.headers).get("Authorization");
      if (authorization === "Bearer stale") {
        return Response.json({ error: { code: 401 } }, { status: 401 });
      }
      return Response.json({
        items: [{ id: "person@example.com", summary: "Primary calendar", primary: true }],
      });
    }));

    await expect(new CalendarConfiguratorUI(getToken).listCalendars(""))
      .resolves.toEqual([{
        value: "person@example.com",
        title: "Primary calendar",
        subtitle: "Primary calendar",
        meta: undefined,
      }]);
    expect(getToken.mock.calls).toEqual([
      [undefined],
      [{ forceRefresh: true, staleToken: "stale" }],
    ]);
  });

  it("reloads a widened BigQuery access token after a scope 403", async () => {
    let getToken = vi.fn(async (opts?: AccessTokenRequest) =>
      token(opts?.reloadStored ? "widened" : "narrow"));
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      let authorization = new Headers(init?.headers).get("Authorization");
      if (authorization === "Bearer narrow") {
        return Response.json({ error: { code: 403 } }, { status: 403 });
      }
      return Response.json({
        projects: [{
          id: "project-1",
          friendlyName: "Project One",
          projectReference: { projectId: "project-1" },
        }],
      });
    }));

    await expect(new BigQueryConfiguratorUI(getToken).listProjects(""))
      .resolves.toEqual([{
        value: "project-1",
        title: "project-1",
        subtitle: "Project One",
      }]);
    expect(getToken.mock.calls).toEqual([
      [undefined],
      [{ reloadStored: true }],
    ]);
  });
});

/** A membership of the conversation `ROOM1`, as Chat lists one. */
const member = (id: string, name?: string, extra = {}, user = {}) => ({
  name: `spaces/ROOM1/members/${id}`, state: "JOINED",
  member: { name: `users/${id}`, type: "HUMAN", ...(name ? { displayName: name } : {}), ...user }, ...extra,
});
/** Member `id` of `ROOM1`, named `Person {id}`, with an email. */
const named = (id: number) => member(String(id), `Person ${id}`, {}, { email: `p${id}@example.com` });
/** A People batchGet answer naming person `id` `name`. */
const profile = (id: string, name: string) =>
  Response.json({ responses: [{ requestedResourceName: `people/${id}`, person: { names: [{ displayName: name }] } }] });

describe("Chat bot picker", () => {
  const account = { getAccessToken: async () => token("access-token"), getGrantedResourceUrlPatterns: async () => [] };
  const ctx = {
    props: { userObjectId: "account-id" },
    exports: { UserAccount: { idFromString: () => "account-id", get: () => account } },
  };

  it("is offered only on a deployment that has configured the Chat app", async () => {
    // Clearing the project number switches the app off though its key is still set.
    for (const partial of [{}, { CHAT_APP_SERVICE_ACCOUNT_JSON: "{}" }]) {
      const unconfigured = new GatekeeperUserImpl(ctx as never, partial as never);
      expect((await unconfigured.getSupportedResources()).map(resource => resource.id)).not.toContain("chat-app-space");
      await expect(unconfigured.startResourceConfigurator("chat-app-space")).rejects.toThrow();
    }

    const configured = new GatekeeperUserImpl(ctx as never,
      { CHAT_APP_SERVICE_ACCOUNT_JSON: "{}", CHAT_APP_PROJECT_NUMBER: "1234567890" } as never);
    expect((await configured.getSupportedResources()).map(resource => resource.id)).toContain("chat-app-space");
    const frame = await configured.startResourceConfigurator("chat-app-space");
    expect(frame.iframeHtml).toContain("<html");
    (frame.ui as unknown as Disposable)[Symbol.dispose]();
  });

  it.each([
    [{}, false],
    [{ PUBSUB_CHAT_TOPIC: "projects/test/topics/chat" }, false],
    [{ PUBSUB_CHAT_TOPIC: "projects/test/topics/chat", PUBSUB_PUSH_SERVICE_ACCOUNT: "push@test.iam.gserviceaccount.com" }, true],
  ])("offers Always listening only on a deployment pushed Chat events: with %j, %s", async (push, available) => {
    const user = new GatekeeperUserImpl(ctx as never,
      { CHAT_APP_SERVICE_ACCOUNT_JSON: "{}", CHAT_APP_PROJECT_NUMBER: "1234567890", ...push } as never);
    using ui = (await user.startResourceConfigurator("chat-app-space")).ui as unknown as ChatAppSpaceConfiguratorUI & Disposable;
    await expect(Promise.resolve(ui.listenAvailable())).resolves.toBe(available);
  });

  it("binds a Chat bot connection only for an account that grants it, limited to who its URL allows", async () => {
    const user = (grants: boolean) => new GatekeeperUserImpl({
      ...ctx,
      exports: {
        GoogleChatGatekeeperImpl: ({ props }: { props: unknown }) => props,
        UserAccount: { idFromString: () => "account-id", get: () => ({ ...account, getGrantedCredentialSnapshot: async () => {
          if (!grants) throw new Error("This Google account has not granted access to the requested resource.");
          return { token: token("access-token"), credentialsId: "credentials" };
        } }) },
      },
    } as never, { CHAT_APP_SERVICE_ACCOUNT_JSON: "{}", CHAT_APP_PROJECT_NUMBER: "1234567890" } as never);
    const url = "https://chat.google.com/app/room/AAAAAAAAAAA/Ping%20Bot";

    await expect(user(false).getGatekeeperClassFor(url)).rejects.toThrow("has not granted access");
    // What the hook goes by is the minted facet's props, so the policy must reach them.
    for (const [query, app] of [
      ["", { displayName: "Ping Bot" }],
      ["?askers=", { displayName: "Ping Bot", allowedAskers: [] }],
      ["?askers=222,111", { displayName: "Ping Bot", allowedAskers: ["users/111", "users/222"] }],
      ["?mode=all", { displayName: "Ping Bot", listenAll: true }],
    ] as const) {
      await expect(user(true).getGatekeeperClassFor(`${url}${query}`)).resolves.toEqual(expect.objectContaining({
        class: { userObjectId: "account-id", spaceId: "AAAAAAAAAAA", app },
      }));
    }
  });

  it("finds the person's direct message with the app with the app's credentials, only while Google still grants the person's", async () => {
    const requests: string[] = [];
    let dm: string | undefined = "spaces/DM1";
    let revoked = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      const bearer = new Headers(init.headers).get("Authorization");
      requests.push(`${bearer} ${url}`);
      if (url === "https://www.googleapis.com/oauth2/v3/userinfo" && bearer === "Bearer access-token") {
        return revoked ? Response.json({ error: "invalid_token" }, { status: 401 }) : Response.json({ sub: "123" });
      }
      if (url.startsWith("https://chat.googleapis.com/v1/spaces:findDirectMessage") && bearer === "Bearer app-token") {
        return dm ? Response.json({ name: dm, spaceType: "DIRECT_MESSAGE" })
          : Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token", async () => "credentials");

    await expect(ui.findAppDm()).resolves.toEqual([
      expect.objectContaining({ value: "dm:DM1", title: "Direct message with Cloudflare OS" }),
    ]);
    expect(requests).toContain("Bearer app-token https://chat.googleapis.com/v1/spaces:findDirectMessage?name=users%2F123");
    dm = undefined;
    await expect(ui.findAppDm()).resolves.toEqual([]);

    // Revoked at Google, which leaves the stored credentials as they were.
    revoked = true;
    requests.length = 0;
    await expect(ui.findAppDm()).rejects.toThrow();
    expect(requests.filter(request => request.includes("findDirectMessage"))).toEqual([]);
  });

  it("lists conversations and finds the app's direct message only for an account that grants a Chat bot connection, and not once it reconnects meanwhile", async () => {
    let credentialsId = "first";
    let reconnectDuringLookup = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "app-token", expires_in: 3600 });
      if (url === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "123" });
      if (reconnectDuringLookup) credentialsId = crypto.randomUUID();
      if (url.startsWith("https://chat.googleapis.com/v1/spaces:findDirectMessage")) {
        return Response.json({ name: "spaces/DM1", spaceType: "DIRECT_MESSAGE" });
      }
      if (url.startsWith("https://chat.googleapis.com/v1/spaces?")) {
        return Response.json({ spaces: [{ name: "spaces/ROOM", displayName: "Team", spaceType: "SPACE" }] });
      }
      // A pasted link to the app's DM, which the person's own lookup leaves out.
      if (url === "https://chat.googleapis.com/v1/spaces/DM1") return Response.json({ name: "spaces/DM1", spaceType: "DIRECT_MESSAGE" });
      throw new Error(`Unexpected request: ${url}`);
    }));
    const picker = async (grants: boolean) => (await new GatekeeperUserImpl({
      ...ctx,
      exports: { UserAccount: { idFromString: () => "account-id", get: () => ({
        ...account,
        getGrantedCredentialsId: async () => grants ? credentialsId : undefined,
        getGrantedCredentialSnapshot: async () => {
          if (!grants) throw new Error("This Google account has not granted access to the requested resource.");
          return { token: token("access-token"), credentialsId };
        },
      }) } },
    // The test worker's own Chat app configuration, whose key signs the app token the lookup uses.
    } as never, env as never).startResourceConfigurator("chat-app-space")).ui as unknown as ChatAppSpaceConfiguratorUI;

    await expect(Promise.resolve((await picker(false)).findAppDm())).rejects.toThrow("Reconnect it.");
    await expect(Promise.resolve((await picker(false)).listChatSpaces(""))).rejects.toThrow("Reconnect it.");
    const granted = await picker(true);
    await expect(Promise.resolve(granted.findAppDm())).resolves.toHaveLength(1);
    await expect(Promise.resolve(granted.listChatSpaces(""))).resolves.toHaveLength(1);
    await expect(Promise.resolve(granted.listChatSpaces("https://chat.google.com/dm/DM1"))).resolves.toHaveLength(1);
    reconnectDuringLookup = true;
    await expect(Promise.resolve(granted.findAppDm())).rejects.toThrow("Google account changed; please retry.");
    await expect(Promise.resolve(granted.listChatSpaces(""))).rejects.toThrow("Google account changed; please retry.");
    await expect(Promise.resolve(granted.listChatSpaces("https://chat.google.com/dm/DM1"))).rejects.toThrow("Google account changed; please retry.");
  });

  it("finds no direct message for whom the account was connected as before it reconnected", async () => {
    let credentials = "cred-a";
    const held = Promise.withResolvers<Response>();
    const asked = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "123" });
      if (url.startsWith("https://chat.googleapis.com/v1/spaces:findDirectMessage")) {
        asked.resolve();
        return held.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token", async () => credentials);

    const finding = ui.findAppDm();
    await asked.promise;
    credentials = "cred-b";
    held.resolve(Response.json({ name: "spaces/DM1", spaceType: "DIRECT_MESSAGE" }));
    await expect(finding).rejects.toThrow("Google account changed; please retry.");
  });

  it("gives up a second after the last read when the account can't be told", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // How many checks of the account from now the one that hangs is; none where 0.
      let stallIn = 0;
      let profiled = 0;
      let stalling = Promise.withResolvers<void>();
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
        if (url.pathname === "/v1/spaces:findDirectMessage") {
          stallIn = 1;
          return Response.json({ name: "spaces/DM1", spaceType: "DIRECT_MESSAGE" });
        }
        if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
        if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ memberships: [member("9")] });
        if (url.pathname === "/v1/people:batchGet") {
          // Not with the list, but when chosen.
          if (++profiled === 1) return Response.json({ responses: [] });
          // Past those of the answer's headers and its body.
          stallIn = 3;
          return profile("9", "Zed");
        }
        throw new Error(`Unexpected request: ${url}`);
      }));
      // The check after each lookup hangs.
      const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token", async () => {
        if (stallIn === 0 || --stallIn > 0) return "cred-a";
        stalling.resolve();
        return Promise.withResolvers<string>().promise;
      });

      for (const lookup of [() => ui.findAppDm(), () => ui.resolveChatSpaceMembers("ROOM1", ["9"])]) {
        stalling = Promise.withResolvers<void>();
        const failed = expect(lookup()).rejects.toMatchObject({ name: "TimeoutError" });
        await stalling.promise;
        await vi.advanceTimersByTimeAsync(1_000);
        await failed;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up the lookups that pre-fill Edit three seconds into a stalled Google, and asks again after", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let stalls: readonly ("userinfo" | "dm" | "room")[] = ["userinfo"];
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = String(input instanceof Request ? input.url : input);
        const stalled = url === "https://www.googleapis.com/oauth2/v3/userinfo" ? stalls.includes("userinfo")
          : url.startsWith("https://chat.googleapis.com/v1/spaces:findDirectMessage") ? stalls.includes("dm")
            : url === "https://chat.googleapis.com/v1/spaces/DM1" ? stalls.includes("room") : undefined;
        if (stalled === undefined) throw new Error(`Unexpected request: ${url}`);
        if (!stalled) {
          return url.includes("userinfo") ? Response.json({ sub: "1" }) : Response.json({ name: "spaces/DM1", spaceType: "DIRECT_MESSAGE" });
        }
        // Hangs until the request is aborted.
        const { promise, reject } = Promise.withResolvers<Response>();
        init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        return promise;
      }));
      const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");
      const givesUpAt3s = async (lookup: Promise<unknown>) => {
        let settled = false;
        const failed = expect(lookup.finally(() => { settled = true; })).rejects.toBeDefined();
        await vi.advanceTimersByTimeAsync(2_999);
        expect(settled).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        await failed;
      };

      await givesUpAt3s(ui.connectedUserId());
      await givesUpAt3s(ui.findAppDm());
      stalls = ["dm"];
      await givesUpAt3s(ui.findAppDm());
      // The room and then the DM a reference may name, in all.
      await givesUpAt3s(ui.listChatSpaces("spaces/DM1"));
      stalls = ["room", "dm"];
      await givesUpAt3s(ui.listChatSpaces("spaces/DM1"));
      // A stalled look for the room leaves time to find the DM.
      stalls = ["room"];
      const found = ui.listChatSpaces("spaces/DM1");
      await vi.advanceTimersByTimeAsync(1_500);
      await expect(found).resolves.toEqual([expect.objectContaining({ value: "dm:DM1" })]);
      // Nothing that gave up is kept.
      stalls = [];
      await expect(ui.connectedUserId()).resolves.toBe("1");
      await expect(ui.findAppDm()).resolves.toEqual([expect.objectContaining({ value: "dm:DM1" })]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks nothing of the account for a token that loads once the lookup it was for gave up", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const loading = Promise.withResolvers<GoogleAccessToken>();
      const getToken = vi.fn(() => loading.promise);
      // Unhandled, a second answer would fail the run.
      const getCredentialsId = vi.fn(async (): Promise<string> => { throw new Error("account unreachable"); })
        .mockResolvedValueOnce("cred-a");
      const ui = new ChatAppSpaceConfiguratorUI(getToken, () => async () => "app-token", getCredentialsId);

      const failed = expect(ui.findAppDm()).rejects.toMatchObject({ name: "TimeoutError" });
      await vi.advanceTimersByTimeAsync(3_000);
      await failed;
      expect(getToken).toHaveBeenCalledOnce();
      loading.resolve(token("access-token"));
      await vi.advanceTimersByTimeAsync(0);
      expect(getCredentialsId).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels the app's token exchange once finding the direct message with it gives up", async () => {
    const exchanging = Promise.withResolvers<AbortSignal | null | undefined>();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "123" });
      if (url !== "https://oauth2.googleapis.com/token") throw new Error(`Unexpected request: ${url}`);
      // Hangs until the request is aborted.
      const { promise, reject } = Promise.withResolvers<Response>();
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
      exchanging.resolve(init.signal);
      return promise;
    }));
    // A service account no other test has cached a token of.
    const key = JSON.parse((env as unknown as ChatAppEnv).CHAT_APP_SERVICE_ACCOUNT_JSON!) as object;
    const ui = (await new GatekeeperUserImpl({
      ...ctx,
      exports: { UserAccount: { idFromString: () => "account-id", get: () => ({
        ...account, getGrantedCredentialsId: async () => "credentials",
        getGrantedCredentialSnapshot: async () => ({ token: token("access-token"), credentialsId: "credentials" }),
      }) } },
    } as never, {
      CHAT_APP_SERVICE_ACCOUNT_JSON: JSON.stringify({ ...key, client_email: "cold@test.iam.gserviceaccount.com" }),
      CHAT_APP_PROJECT_NUMBER: "1234567890",
    } as never).startResourceConfigurator("chat-app-space")).ui as unknown as ChatAppSpaceConfiguratorUI;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const failed = expect(Promise.resolve(ui.findAppDm())).rejects.toThrow();
      const signal = await exchanging.promise;
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(3_000);
      await failed;
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  // The app can answer only in a conversation it was added to, never a DM between two people.
  it("does not find a direct message with a person by email, as the conversation picker does", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      requests.push(url);
      if (url.startsWith("https://chat.googleapis.com/v1/spaces:findDirectMessage")) {
        return Response.json({ name: "spaces/BOBDM", spaceType: "DIRECT_MESSAGE" });
      }
      if (url.startsWith("https://chat.googleapis.com/v1/spaces?")) return Response.json({ spaces: [] });
      throw new Error(`Unexpected request: ${url}`);
    }));
    const getToken = account.getAccessToken;

    await expect(new ChatSpaceConfiguratorUI(getToken).listChatSpaces("bob@example.com"))
      .resolves.toEqual([expect.objectContaining({ value: "BOBDM" })]);
    requests.length = 0;
    await expect(new ChatAppSpaceConfiguratorUI(getToken, () => async () => "app-token", async () => "credentials").listChatSpaces("bob@example.com"))
      .resolves.toEqual([]);
    expect(requests.filter(url => url.includes("findDirectMessage"))).toEqual([]);
  });

  it.for([
    ["a link", (id: string) => `https://chat.google.com/dm/${id}`],
    ["an id", (id: string) => `spaces/${id}`],
  ] as const)("finds by %s the person's direct message with the app, never one with a person", async ([, reference]) => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      const bearer = new Headers(init.headers).get("Authorization");
      if (url === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "123" });
      if (url.startsWith("https://chat.googleapis.com/v1/spaces:findDirectMessage") && bearer === "Bearer app-token") {
        return Response.json({ name: "spaces/APPDM", spaceType: "DIRECT_MESSAGE" });
      }
      const space = /^https:\/\/chat\.googleapis\.com\/v1\/spaces\/(BOBDM|APPDM)$/.exec(url)?.[1];
      if (space && bearer === "Bearer access-token") {
        return Response.json({ name: `spaces/${space}`, spaceType: "DIRECT_MESSAGE" });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const getToken = account.getAccessToken;
    const bot = new ChatAppSpaceConfiguratorUI(getToken, () => async () => "app-token", async () => "credentials");

    await expect(new ChatSpaceConfiguratorUI(getToken).listChatSpaces(reference("BOBDM")))
      .resolves.toEqual([expect.objectContaining({ value: "BOBDM" })]);
    await expect(bot.listChatSpaces(reference("BOBDM"))).resolves.toEqual([]);
    // Told apart from a room, so that the frame offers no one else to allow there.
    await expect(bot.listChatSpaces(reference("APPDM"))).resolves.toEqual([
      expect.objectContaining({ value: "dm:APPDM", title: "Direct message with Cloudflare OS" }),
    ]);
  });

  it("names each conversation it lists a room", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://chat.googleapis.com/v1/spaces?")) {
        return Response.json({ spaces: [{ name: "spaces/ROOM1", displayName: "Project", spaceType: "SPACE" }] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    await expect(new ChatAppSpaceConfiguratorUI(account.getAccessToken, () => async () => "app-token").listChatSpaces(""))
      .resolves.toEqual([expect.objectContaining({ value: "room:ROOM1", title: "Project" })]);
  });

  it("lists the conversation's other joined people by name, page after page, for choosing who may prompt", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      requests.push(`${new Headers(init.headers).get("Authorization")} ${url.pathname}${url.search}`);
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return url.searchParams.get("pageToken") === "next"
          ? Response.json({ memberships: [member("4"), member("5", "Eve", { state: "INVITED" })] })
          : Response.json({ nextPageToken: "next", memberships: [
            member("1", "Owner"), member("3", "Carol"),
            { name: "spaces/ROOM1/members/app", state: "JOINED", member: { name: "users/app", type: "BOT", displayName: "Bot" } },
            { name: "spaces/ROOM1/members/g", state: "JOINED", groupMember: { name: "groups/g" } },
          ] });
      }
      if (url.pathname === "/v1/people:batchGet") {
        expect(url.searchParams.get("personFields")).toBe("names,emailAddresses");
        // Only those Chat leaves unnamed.
        expect(url.searchParams.getAll("resourceNames")).toEqual(["people/4"]);
        return Response.json({ responses: [
          { requestedResourceName: "people/4", person: { names: [{ displayName: "Alice", metadata: { primary: true } }] } },
        ] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({ members: [
      { value: "4", title: "Alice" }, { value: "3", title: "Carol" },
    ] });
    const list = "/v1/spaces/ROOM1/members?pageSize=1000&showGroups=false&showInvited=false&filter=member.type+%3D+%22HUMAN%22";
    expect(requests.filter(request => request.includes("/members"))).toEqual([
      `Bearer access-token ${list}`, `Bearer access-token ${list}&pageToken=next`,
    ]);
    expect(new URL(`https://x${list}`).searchParams.get("filter")).toBe('member.type = "HUMAN"');
    await expect(ui.searchChatSpaceMembers("../x", "")).rejects.toThrow("Invalid Google Chat space ID.");
  });

  it("reads at most eight pages of members, telling the search it may miss people", async () => {
    let pages = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        pages++;
        return Response.json({ nextPageToken: `p${pages}`, memberships: [{
          name: `spaces/ROOM1/members/${pages + 10}`, state: "JOINED",
          member: { name: `users/${pages + 10}`, type: "HUMAN", displayName: `Person ${pages}`, email: `p${pages}@example.com` },
        }] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const result = await ui.searchChatSpaceMembers("ROOM1", "");
    expect(result.members).toHaveLength(8);
    expect(result.rosterTruncated).toBe(true);
    expect(pages).toBe(8);
    await expect(ui.searchChatSpaceMembers("ROOM1", "Person 3")).resolves.toEqual({
      members: [{ value: "13", title: "Person 3", subtitle: "p3@example.com" }], rosterTruncated: true,
    });
  });

  it.for([429, 503])("offers the people read so far when Chat answers %s after the first page, reading again 15 s on, and a whole list a minute on", async status => {
    let pages = 0;
    let quotaBack = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        pages++;
        if (!url.searchParams.has("pageToken")) {
          return Response.json({ nextPageToken: "next", memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] });
        }
        return quotaBack ? Response.json({ memberships: [member("3", "Cy", {}, { email: "cy@example.com" })] })
          : Response.json({ error: { code: status } }, { status, headers: { "Retry-After": "0" } });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");
    try {
      await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({
        members: [{ value: "2", title: "Bea", subtitle: "bea@example.com" }], rosterTruncated: true,
      });
      const start = Date.now();
      const read = pages;
      // Kept for 15 s: asked once.
      vi.setSystemTime(start + 14_000);
      await ui.searchChatSpaceMembers("ROOM1", "bea");
      expect(pages).toBe(read);

      quotaBack = true;
      vi.setSystemTime(start + 15_000);
      await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({ members: [
        { value: "2", title: "Bea", subtitle: "bea@example.com" }, { value: "3", title: "Cy", subtitle: "cy@example.com" },
      ] });
      // Whole, it is kept for a minute, then read again, as a space manager may have hidden it since.
      const whole = pages;
      vi.setSystemTime(start + 74_000);
      await ui.searchChatSpaceMembers("ROOM1", "");
      expect(pages).toBe(whole);
      vi.setSystemTime(start + 75_000);
      await ui.searchChatSpaceMembers("ROOM1", "");
      expect(pages).toBe(whole + 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.for([
    ["the network fails", "truncated"],
    ["the network fails partway through it", "truncated"],
    ["a timeout ends it", "truncated"],
    ["Chat refuses it", "unavailable"],
    ["it is not JSON", "Google Chat API members.list returned invalid JSON."],
    ["the account is disconnected", "Google account disconnected."],
    ["token refresh fails", "Failed to refresh Google access token."],
  ] as const)("answers a second page of members that can't be read because %s as %s", async ([cause, outcome]) => {
    // No backoff between the retries of a request that got no answer.
    vi.spyOn(Math, "random").mockReturnValue(0);
    let secondPage = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        if (!url.searchParams.has("pageToken")) {
          secondPage = true;
          return Response.json({ nextPageToken: "next", memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] });
        }
        // Workerd rejects fetch with a plain Error("Network connection lost."), not a TypeError.
        if (cause === "the network fails") throw new Error("Network connection lost.");
        if (cause === "the network fails partway through it") {
          return new Response(new ReadableStream({
            start(controller) { controller.enqueue(new TextEncoder().encode('{"memberships":[')); },
            pull(controller) { controller.error(new Error("Network connection lost.")); },
          }, { highWaterMark: 0 }));
        }
        if (cause === "it is not JSON") return new Response('{"memberships":[');
        if (cause === "a timeout ends it") throw new DOMException("The operation timed out.", "TimeoutError");
        if (cause === "token refresh fails") return Response.json({ error: { code: 401 } }, { status: 401 });
        return Response.json({ error: { code: 403 } }, { status: 403 });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async opts => {
      if (secondPage && cause === "the account is disconnected") throw new Error("Google account disconnected.");
      if (opts?.forceRefresh && cause === "token refresh fails") throw new TypeError("Failed to refresh Google access token.");
      return token("access-token");
    }, () => async () => "app-token");

    const listed = ui.searchChatSpaceMembers("ROOM1", "");
    if (outcome === "truncated") {
      await expect(listed).resolves.toEqual({ members: [{ value: "2", title: "Bea", subtitle: "bea@example.com" }], rosterTruncated: true });
    } else if (outcome === "unavailable") {
      await expect(listed).resolves.toEqual({ members: [], rosterUnavailable: true });
    } else {
      await expect(listed).rejects.toThrow(outcome);
    }
  });

  it.for([401, 403, 404])("tells a %s of a later page apart from running out of time, though it comes once time is up", async status => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const secondPage = Promise.withResolvers<void>();
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
        if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
        if (url.pathname === "/v1/spaces/ROOM1/members") {
          if (!url.searchParams.has("pageToken")) {
            return Response.json({ nextPageToken: "next", memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] });
          }
          // Refused before the deadline, whose abort comes while the refusal's body is read.
          const aborted = Promise.withResolvers<void>();
          init.signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
          const body = new ReadableStream({
            async pull(controller) {
              secondPage.resolve();
              await aborted.promise;
              controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: { code: status } })));
              controller.close();
            },
          }, { highWaterMark: 0 });
          return new Response(body, { status });
        }
        throw new Error(`Unexpected request: ${url}`);
      }));
      const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

      const listed = ui.searchChatSpaceMembers("ROOM1", "");
      const answered = status === 401 ? expect(listed).rejects.toMatchObject({ status })
        : expect(listed).resolves.toEqual({ members: [], rosterUnavailable: true });
      await secondPage.promise;
      await vi.advanceTimersByTimeAsync(4_000);
      await answered;
    } finally {
      vi.useRealTimers();
    }
  });

  it.for([
    ["search", "first"], ["search", "later"], ["lookup", "first"], ["lookup", "later"],
  ] as const)("fails a %s, keeping no members, when the %s page is refused with a 401 and no fresh token comes in time", async ([kind, refusedPage]) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let refusing = true;
      const pages: string[] = [];
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
        if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
        if (url.pathname === "/v1/spaces/ROOM1/members") {
          const page = url.searchParams.has("pageToken") ? "later" : "first";
          pages.push(page);
          if (refusing && page === refusedPage) return Response.json({ error: { code: 401 } }, { status: 401 });
          return Response.json(page === "first"
            ? { nextPageToken: "next", memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] }
            : { memberships: [member("3", "Cy", {}, { email: "cy@example.com" })] });
        }
        throw new Error(`Unexpected request: ${url}`);
      }));
      const refreshing = Promise.withResolvers<void>();
      const ui = new ChatAppSpaceConfiguratorUI(async opts => {
        if (!opts?.forceRefresh) return token("access-token");
        refreshing.resolve();
        return Promise.withResolvers<GoogleAccessToken>().promise;
      }, () => async () => "app-token");

      const failed = expect(kind === "search" ? ui.searchChatSpaceMembers("ROOM1", "")
        : ui.resolveChatSpaceMembers("ROOM1", ["2", "3"])).rejects.toMatchObject({ status: 401 });
      await refreshing.promise;
      await vi.advanceTimersByTimeAsync(4_000);
      await failed;

      // Asked again at once, Google is read afresh, from the first page.
      refusing = false;
      pages.length = 0;
      await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({ members: [
        { value: "2", title: "Bea", subtitle: "bea@example.com" }, { value: "3", title: "Cy", subtitle: "cy@example.com" },
      ] });
      expect(pages).toEqual(["first", "later"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a refusal of a later page at once, rather than wait for another token until time is up", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      requests.push(url.pathname);
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return url.searchParams.has("pageToken") ? Response.json({ error: { code: 403 } }, { status: 403 })
          : Response.json({ nextPageToken: "next", memberships: [member("2")] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(
      async opts => opts?.reloadStored ? Promise.withResolvers<GoogleAccessToken>().promise : token("access-token"),
      () => async () => "app-token");

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({ members: [], rosterUnavailable: true });
    expect(requests.filter(path => path.includes("people"))).toEqual([]);
  });

  it("asks for no later page of members as someone the account reconnects as meanwhile", async () => {
    let credentials = "cred-a";
    const listed: [string | null, string | null][] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        listed.push([new Headers(init.headers).get("Authorization"), url.searchParams.get("pageToken")]);
        credentials = "cred-b";
        return Response.json({ nextPageToken: "next", memberships: [member("2", "Bea")] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token(credentials), () => async () => "app-token", async () => credentials);

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).rejects.toThrow("Google account changed; please retry.");
    expect(listed).toEqual([["Bearer cred-a", null]]);
  });

  it.for([
    ["reconnects as someone else", "cred-b", "Google account changed; please retry."],
    ["loses its grant", undefined, "Google no longer accepts this account's connection. Reconnect it."],
  ] as const)("does not ask again for the members Chat answered 503 for once the account %s", async ([, after, refused]) => {
    let credentials: string | undefined = "cred-a";
    let listed = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        listed++;
        credentials = after;
        return Response.json({ error: { code: 503 } }, { status: 503, headers: { "Retry-After": "0" } });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token", async () => credentials);

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).rejects.toThrow(refused);
    expect(listed).toBe(1);
  });

  // Chat lists a group's people only as the group, which the picker can't offer.
  it("tells a search and a lookup they may miss people where a Google Group has joined, though every page is read", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") {
        return Response.json({ spaceType: "SPACE", membershipCount: { joinedDirectHumanUserCount: 2, joinedGroupCount: 1 } });
      }
      if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ memberships: [member("1", "Owner"), member("2", "Bea")] });
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");
    const bea = { members: [{ value: "2", title: "Bea" }], rosterTruncated: true };

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual(bea);
    await expect(ui.resolveChatSpaceMembers("ROOM1", ["2"])).resolves.toEqual(bea);
  });

  it("titles people nobody names by email, else by id, telling apart by id two of one email", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: [
          member("2", undefined, {}, { email: "zoe@example.com" }), member("3"),
          member("4", undefined, {}, { email: "team@example.com" }), member("5", undefined, {}, { email: "team@example.com" }),
        ] });
      }
      if (url.pathname === "/v1/people:batchGet") return Response.json({ responses: [] });
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");
    const zoe = { value: "2", title: "zoe@example.com" };
    const unknown = { value: "3", title: "3" };
    const teams = ["4", "5"].map(id => ({ value: id, title: "team@example.com", subtitle: id }));

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({ members: [unknown, ...teams, zoe], rosterTruncated: true });
    await expect(ui.searchChatSpaceMembers("ROOM1", "zoe@")).resolves.toEqual({ members: [zoe], rosterTruncated: true });
    await expect(ui.resolveChatSpaceMembers("ROOM1", ["2", "3", "4"])).resolves.toEqual({
      members: [zoe, unknown, ...teams], rosterTruncated: true,
    });
  });

  // The bot can't be connected there, so whom the person talks to is none of the picker's business.
  it.for(["search", "resolve"] as const)("lists no one, asking for no members or profiles, when a %s names a direct message", async lookup => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      requests.push(url.pathname);
      if (url.pathname === "/v1/spaces/BOBDM") return Response.json({ name: "spaces/BOBDM", spaceType: "DIRECT_MESSAGE" });
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await expect(lookup === "search" ? ui.searchChatSpaceMembers("BOBDM", "") : ui.resolveChatSpaceMembers("BOBDM", ["2"]))
      .resolves.toEqual({ members: [], rosterUnavailable: true });
    // Nor who the person is, which could fail or stall what is already known.
    expect(requests).toEqual(["/v1/spaces/BOBDM"]);
  });

  it.for(["search", "resolve"] as const)("lists no one, asking for no members or profiles, when a %s names a room that allows people outside the organization", async lookup => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      requests.push(url.pathname);
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE", externalUserAllowed: true });
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await expect(lookup === "search" ? ui.searchChatSpaceMembers("ROOM1", "") : ui.resolveChatSpaceMembers("ROOM1", ["2"]))
      .resolves.toEqual({ members: [], externalUsersAllowed: true });
    expect(requests).toEqual(["/v1/spaces/ROOM1"]);
  });

  it("names, after the people chosen, one other of each name, for the picker to tell them apart from", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: [
          member("2", "Alex Lee", {}, { email: "alex@example.com" }), member("3", "Alex Lee", {}, { email: "alex.lee@example.com" }),
          member("4", "Bea", {}, { email: "bea@example.com" }), member("5", "Carl", {}, { email: "carl@example.com" }),
        ] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");
    const alexes = [
      { value: "2", title: "Alex Lee", subtitle: "alex@example.com" }, { value: "3", title: "Alex Lee", subtitle: "alex.lee@example.com" },
    ];
    const bea = { value: "4", title: "Bea", subtitle: "bea@example.com" };

    await expect(ui.resolveChatSpaceMembers("ROOM1", ["3", "4"])).resolves.toEqual({ members: [alexes[1], bea, alexes[0]] });
    await expect(ui.resolveChatSpaceMembers("ROOM1", ["3", "2"])).resolves.toEqual({ members: [alexes[1], alexes[0]] });
  });

  it("names the other person whose name is spelled as the chosen one's is, before one only looking alike", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: ["Jos\u00e9", "Jos\u00e9", "Jose\u0301"].map((name, index) =>
          member(String(index + 2), name, {}, { email: `jose${index + 2}@example.com` })) });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const values = async (id: string) => (await ui.resolveChatSpaceMembers("ROOM1", [id])).members.map(option => option.value);
    expect(await values("2")).toEqual(["2", "3"]);
    // None is spelled as this one is.
    expect(await values("4")).toEqual(["4", expect.stringMatching(/^[23]$/)]);
  });

  it("keeps the member lists of the four rooms searched last", async () => {
    const listed: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (/^\/v1\/spaces\/ROOM\d$/.test(url.pathname)) return Response.json({ spaceType: "GROUP_CHAT" });
      const room = /^\/v1\/spaces\/(ROOM\d)\/members$/.exec(url.pathname)?.[1];
      if (room) {
        listed.push(room);
        return Response.json({ memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    for (const room of ["ROOM1", "ROOM2", "ROOM3", "ROOM4", "ROOM1", "ROOM5", "ROOM1", "ROOM2"]) {
      await ui.searchChatSpaceMembers(room, "");
    }
    // ROOM1, searched again, stays; ROOM2, the least recently searched, made room for ROOM5.
    expect(listed).toEqual(["ROOM1", "ROOM2", "ROOM3", "ROOM4", "ROOM5", "ROOM2"]);
  });

  it("asks no profiles for people Chat names, even without an email", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      requests.push(url.pathname);
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ memberships: [member("2", "Bea")] });
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({ members: [{ value: "2", title: "Bea" }] });
    expect(requests.filter(path => path.includes("people"))).toEqual([]);
  });

  it("asks the profiles of at most 200 people Chat leaves unnamed, once, telling the search others may show ids", async () => {
    const profiled: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: Array.from({ length: 201 }, (_, index) => member(String(index + 10))) });
      }
      if (url.pathname === "/v1/people:batchGet") {
        profiled.push(url.searchParams.getAll("resourceNames").length);
        return Response.json({ responses: [{ requestedResourceName: "people/10", person: { names: [{ displayName: "Ann" }] } }] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await expect(ui.searchChatSpaceMembers("ROOM1", "ann")).resolves.toEqual({ members: [{ value: "10", title: "Ann" }], rosterTruncated: true });
    expect(profiled).toEqual([200]);
  });

  it("gives up on profiles after a second, showing ids and telling the search", async () => {
    let aborted = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ memberships: [member("2", "Bea"), member("3")] });
      if (url.pathname === "/v1/people:batchGet") {
        // Hangs until the request is aborted.
        const { promise, reject } = Promise.withResolvers<Response>();
        init.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(init.signal!.reason);
        });
        return promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const started = Date.now();
    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({
      members: [{ value: "3", title: "3" }, { value: "2", title: "Bea" }], rosterTruncated: true,
    });
    expect(aborted).toBe(true);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("searches every member read, past the first page, at most 50 at a time, read once", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      requests.push(url.href);
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return url.searchParams.get("pageToken") === "next"
          ? Response.json({ memberships: Array.from({ length: 5 }, (_, index) => named(index + 1010)) })
          : Response.json({ nextPageToken: "next", memberships: Array.from({ length: 1000 }, (_, index) => named(index + 10)) });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const all = await ui.searchChatSpaceMembers("ROOM1", "");
    expect(all.members).toHaveLength(50);
    expect(all).not.toHaveProperty("rosterTruncated");
    const read = requests.length;
    // The 1,005th member, on the second page.
    await expect(ui.searchChatSpaceMembers("ROOM1", "person 1014")).resolves.toEqual({
      members: [{ value: "1014", title: "Person 1014", subtitle: "p1014@example.com" }],
    });
    await expect(ui.searchChatSpaceMembers("ROOM1", "p20@example")).resolves.toEqual({
      members: [{ value: "20", title: "Person 20", subtitle: "p20@example.com" }],
    });
    expect(requests).toHaveLength(read);
  });

  it("matches people by name, email or id, asking no profiles when Chat names them all", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      requests.push(url.pathname);
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: [
          member("2", "Bea", {}, { email: "bea@example.com" }), member("3", "Carl", {}, { email: "zed@example.com" }),
          member("4", "Dee", {}, { email: "dee@example.com" }),
        ] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const values = async (query: string) => (await ui.searchChatSpaceMembers("ROOM1", query)).members.map(option => option.value);
    expect(await values("bea")).toEqual(["2"]);
    expect(await values("ZED@")).toEqual(["3"]);
    expect(await values("4")).toEqual(["4"]);
    expect(await values("nobody")).toEqual([]);
    expect(requests.filter(path => path.includes("people"))).toEqual([]);
  });

  it.for([
    ["by the emails their profiles show", true],
    ["by id where their profiles show none", false],
  ] as const)("tells apart two people Chat names alike without emails %s, asking their profiles alone", async ([, emails]) => {
    let profiled: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: [member("2", "Alex Lee"), member("3", "Alex Lee"), member("4", "Carol")] });
      }
      if (url.pathname === "/v1/people:batchGet") {
        profiled = url.searchParams.getAll("resourceNames");
        return Response.json({ responses: emails ? profiled.map(resource => ({
          requestedResourceName: resource, person: { emailAddresses: [{ value: `${resource.slice("people/".length)}@example.com` }] },
        })) : [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const { members: options } = await ui.searchChatSpaceMembers("ROOM1", "");
    expect(profiled).toEqual(["people/2", "people/3"]);
    expect(options.filter(option => option.title === "Alex Lee").toSorted((a, b) => a.value.localeCompare(b.value))).toEqual(
      ["2", "3"].map(id => ({ value: id, title: "Alex Lee", subtitle: emails ? `${id}@example.com` : id })));
    expect(options.find(option => option.title === "Carol")).toEqual({ value: "4", title: "Carol" });
  });

  it("tells apart by id two people whose names differ only by an invisible mark", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ memberships: [member("2", "Alex Lee"), member("3", "Alex Lee\u200E")] });
      if (url.pathname === "/v1/people:batchGet") return Response.json({ responses: [] });
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const { members } = await ui.searchChatSpaceMembers("ROOM1", "");
    expect(members.map(option => [option.value, option.subtitle]).toSorted()).toEqual([["2", "2"], ["3", "3"]]);
  });

  it("shows by email two people of one name whose profiles Chat had to be asked for", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ memberships: [member("2"), member("3")] });
      if (url.pathname === "/v1/people:batchGet") {
        return Response.json({ responses: [
          { requestedResourceName: "people/2", person: { names: [{ displayName: "Alex Lee" }], emailAddresses: [{ value: "alex@example.com" }] } },
          { requestedResourceName: "people/3", person: { names: [{ displayName: "Alex Lee" }], emailAddresses: [
            { value: "other@example.com" }, { value: "alex.lee@example.com", metadata: { primary: true } },
          ] } },
        ] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({ members: [
      { value: "2", title: "Alex Lee", subtitle: "alex@example.com" }, { value: "3", title: "Alex Lee", subtitle: "alex.lee@example.com" },
    ] });
  });

  it.for([
    ["refuses", () => Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 })],
    ["can't be reached", () => {
      throw new TypeError("network down");
    }],
  ] as const)("still lists the people when the People API %s, by Chat's names or ids, telling the search", async ([, people]) => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ memberships: [member("2", "Bea"), member("3")] });
      if (url.pathname === "/v1/people:batchGet") return people();
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({
      members: [{ value: "3", title: "3" }, { value: "2", title: "Bea" }], rosterTruncated: true,
    });
  });

  it("offers exact matches, then prefixes, before the rest, however many come first by name", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: [
          ...Array.from({ length: 55 }, (_, index) =>
            member(String(index + 100), `Aaron Hann ${String(index).padStart(2, "0")}`, {}, { email: `a${index}@example.com` })),
          member("2", "Zed Annabel", {}, { email: "zed@example.com" }),
          member("3", "Ann", {}, { email: "ann@example.com" }),
        ] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const { members } = await ui.searchChatSpaceMembers("ROOM1", "Ann");
    expect(members).toHaveLength(50);
    expect(members.slice(0, 3).map(option => option.title)).toEqual(["Ann", "Zed Annabel", "Aaron Hann 00"]);
    // Otherwise by name.
    expect((await ui.searchChatSpaceMembers("ROOM1", "")).members[0].title).toBe("Aaron Hann 00");
  });

  it("gives up reading the member list after four seconds, asking who the person is among it, and reads it again later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let asked = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") {
          if (++asked > 1) return Response.json({ sub: "1" });
          // Hangs until the request is aborted.
          const { promise, reject } = Promise.withResolvers<Response>();
          init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
          return promise;
        }
        if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
        if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] });
        throw new Error(`Unexpected request: ${url}`);
      }));
      const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

      const failed = expect(ui.searchChatSpaceMembers("ROOM1", "")).rejects.toBeDefined();
      await vi.advanceTimersByTimeAsync(4_000);
      await failed;
      await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({
        members: [{ value: "2", title: "Bea", subtitle: "bea@example.com" }],
      });
      expect(asked).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // A pre-filled picker searches for its value, which names the conversation picked.
  it("finds the conversation a picked value names, and the person's DM with the app by `dm:`, never by a bare word", async () => {
    const requests: string[] = [];
    let roomTitle = "Other";
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      const bearer = new Headers(init.headers).get("Authorization");
      requests.push(url);
      if (url === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "123" });
      if (url.startsWith("https://chat.googleapis.com/v1/spaces:findDirectMessage") && bearer === "Bearer app-token") {
        return Response.json({ name: "spaces/APPDM", spaceType: "DIRECT_MESSAGE" });
      }
      if (url === "https://chat.googleapis.com/v1/spaces/ROOM1") {
        return Response.json({ name: "spaces/ROOM1", displayName: "Project", spaceType: "SPACE" });
      }
      if (url.startsWith("https://chat.googleapis.com/v1/spaces?")) {
        return Response.json({ spaces: [{ name: "spaces/OTHER", displayName: roomTitle, spaceType: "SPACE" }] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const bot = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");
    const appDm = [expect.objectContaining({ value: "dm:APPDM", title: "Direct message with Cloudflare OS" })];

    await expect(bot.listChatSpaces("room:ROOM1")).resolves.toEqual([expect.objectContaining({ value: "room:ROOM1", title: "Project" })]);
    expect(requests.some(url => url.includes("findDirectMessage"))).toBe(false);
    await expect(bot.listChatSpaces("dm:APPDM")).resolves.toEqual(appDm);
    await expect(bot.listChatSpaces("dm:ROOM1")).resolves.toEqual([]);
    // A bare word names rooms, even the DM's id, as a search by name: the app's DM is not looked up.
    requests.length = 0;
    roomTitle = "Project APPDM";
    const other = [expect.objectContaining({ value: "room:OTHER", title: "Project APPDM" })];
    await expect(bot.listChatSpaces("Project")).resolves.toEqual(other);
    await expect(bot.listChatSpaces("APPDM")).resolves.toEqual(other);
    expect(requests.filter(url => url.includes("findDirectMessage"))).toEqual([]);
  });

  it.for([
    [403, { members: [], rosterUnavailable: true }],
    [500, undefined],
  ] as const)("answers Google Chat's %s for the member list as %j", async ([status, result]) => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ error: { code: status } }, { status });
      throw new Error(`Unexpected request: ${url}`);
    }));
    const listed = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token")
      .searchChatSpaceMembers("ROOM1", "");
    // Only a refusal is told apart: a list that failed to load must not look like an empty one.
    if (result) await expect(listed).resolves.toEqual(result);
    else await expect(listed).rejects.toThrow();
  });

  it("keeps Google Chat's refusal of the member list for 15 s, then asks again, as a space manager may show it since", async () => {
    let listed = 0;
    let refusing = true;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        listed++;
        return refusing ? Response.json({ error: { code: 403 } }, { status: 403 })
          : Response.json({ memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");
    try {
      await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({ members: [], rosterUnavailable: true });
      const asked = listed;
      const start = Date.now();
      refusing = false;
      vi.setSystemTime(start + 14_000);
      await expect(ui.searchChatSpaceMembers("ROOM1", "a")).resolves.toEqual({ members: [], rosterUnavailable: true });
      expect(listed).toBe(asked);
      vi.setSystemTime(start + 15_000);
      await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({
        members: [{ value: "2", title: "Bea", subtitle: "bea@example.com" }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks for the member list again after it failed", async () => {
    let failing = true;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return failing ? Response.json({ error: { code: 500 } }, { status: 500, headers: { "Retry-After": "0" } })
          : Response.json({ memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).rejects.toThrow("members.list");
    failing = false;
    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({
      members: [{ value: "2", title: "Bea", subtitle: "bea@example.com" }],
    });
  });

  // At least 15 s, and no longer than a whole list is kept.
  it.for([
    ["the whole list", "5", 15], ["the whole list", "30", 30], ["the whole list", "600", 60], ["the whole list", "date", 30],
    ["a later page", "30", 30], ["the conversation", "30", 30],
  ] as const)("asks again for %s, rate-limited with a Retry-After of %s, %i s on, not before", async ([limited, retryAfter, seconds]) => {
    let failing = true;
    let refused = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      const asked = url.pathname === "/v1/spaces/ROOM1" ? "the conversation"
        : url.searchParams.has("pageToken") ? "a later page" : "the whole list";
      if (failing && asked === limited) {
        refused++;
        return Response.json({ error: { code: 429 } }, { status: 429, headers: {
          "Retry-After": retryAfter === "date" ? new Date(Date.now() + 30_000).toUTCString() : retryAfter,
        } });
      }
      if (asked === "the conversation") return Response.json({ spaceType: "SPACE" });
      return Response.json(asked === "the whole list"
        ? { memberships: [member("2", "Bea", {}, { email: "bea@example.com" })], ...limited === "a later page" && { nextPageToken: "next" } }
        : { memberships: [] });
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");
    const bea = [{ value: "2", title: "Bea", subtitle: "bea@example.com" }];
    const limitedSearch = async (query: string) => {
      const listed = ui.searchChatSpaceMembers("ROOM1", query);
      if (limited === "a later page") await expect(listed).resolves.toEqual({ members: bea, rosterTruncated: true });
      else await expect(listed).rejects.toMatchObject({ status: 429 });
      expect(refused).toBe(1);
    };
    try {
      // On a whole second, as an HTTP date is.
      vi.setSystemTime(Math.ceil(Date.now() / 1_000) * 1_000);
      await limitedSearch("");
      const start = Date.now();
      failing = false;
      // Another search term in the same picker ends as the first did, asking Google nothing.
      vi.setSystemTime(start + (seconds - 1) * 1_000);
      await limitedSearch("b");
      vi.setSystemTime(start + seconds * 1_000);
      await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({ members: bea });
    } finally {
      vi.useRealTimers();
    }
  });

  it("lists the members though Chat first answers 503", async () => {
    let listed = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return ++listed === 1 ? Response.json({ error: { code: 503 } }, { status: 503, headers: { "Retry-After": "0" } })
          : Response.json({ memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({
      members: [{ value: "2", title: "Bea", subtitle: "bea@example.com" }],
    });
    expect(listed).toBe(2);
  });

  it("names a chosen member the list left unnamed from their profile, for later searches too", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: Array.from({ length: 201 }, (_, index) => member(String(index + 10))) });
      }
      if (url.pathname === "/v1/people:batchGet") {
        // Only the 201st, past the 200 profiles read with the list, is found.
        return Response.json({ responses: url.searchParams.getAll("resourceNames").join() === "people/210"
          ? [{ requestedResourceName: "people/210", person: { names: [{ displayName: "Zoe" }], emailAddresses: [{ value: "zoe@example.com" }] } }]
          : [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");
    const zoe = { value: "210", title: "Zoe", subtitle: "zoe@example.com" };

    await expect(ui.resolveChatSpaceMembers("ROOM1", ["210"])).resolves.toEqual({ members: [zoe], rosterTruncated: true });
    await expect(ui.searchChatSpaceMembers("ROOM1", "210")).resolves.toEqual({ members: [zoe], rosterTruncated: true });
  });

  it("gives up on a chosen member's profile after a second, showing their id", async () => {
    let profiled = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: [member("2", "Bea", {}, { email: "bea@example.com" }), member("9")] });
      }
      if (url.pathname === "/v1/people:batchGet") {
        // Not with the list, nor, hanging, when chosen.
        if (++profiled === 1) return Response.json({ responses: [] });
        const { promise, reject } = Promise.withResolvers<Response>();
        init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        return promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const started = Date.now();
    await expect(ui.resolveChatSpaceMembers("ROOM1", ["2", "9"])).resolves.toEqual({
      members: [{ value: "2", title: "Bea", subtitle: "bea@example.com" }, { value: "9", title: "9" }], rosterTruncated: true,
    });
    expect(profiled).toBe(2);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("names each of two chosen members by id when their profiles arrive out of order", async () => {
    const held = new Map<string, PromiseWithResolvers<Response>>();
    const asked = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ memberships: [member("2", "Bea"), member("3"), member("4")] });
      if (url.pathname === "/v1/people:batchGet") {
        const resources = url.searchParams.getAll("resourceNames");
        // Read with the list: nothing found.
        if (resources.length > 1) return Response.json({ responses: [] });
        const wait = Promise.withResolvers<Response>();
        held.set(resources[0], wait);
        if (held.size === 2) asked.resolve();
        return wait.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await ui.searchChatSpaceMembers("ROOM1", "");
    const zed = ui.resolveChatSpaceMembers("ROOM1", ["3"]);
    const aaron = ui.resolveChatSpaceMembers("ROOM1", ["4"]);
    await asked.promise;
    // The later one first, sorting its name ahead of everyone.
    held.get("people/4")!.resolve(profile("4", "Aaron"));
    await expect(aaron).resolves.toEqual({ members: [{ value: "4", title: "Aaron" }], rosterTruncated: true });
    held.get("people/3")!.resolve(profile("3", "Zed"));
    await expect(zed).resolves.toEqual({ members: [{ value: "3", title: "Zed" }] });
    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({ members: [
      { value: "4", title: "Aaron" }, { value: "2", title: "Bea" }, { value: "3", title: "Zed" },
    ] });
  });

  it("tells apart by id a chosen member a profile names like another", async () => {
    let profiled = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ memberships: [member("2", "Alex Lee"), member("3")] });
      if (url.pathname === "/v1/people:batchGet") {
        // Not with the list, but when chosen.
        return Response.json({ responses: ++profiled === 1 ? []
          : [{ requestedResourceName: "people/3", person: { names: [{ displayName: "Alex Lee" }] } }] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");
    const alexes = [{ value: "2", title: "Alex Lee", subtitle: "2" }, { value: "3", title: "Alex Lee", subtitle: "3" }];

    await ui.searchChatSpaceMembers("ROOM1", "");
    await expect(ui.resolveChatSpaceMembers("ROOM1", ["3", "2"])).resolves.toEqual({ members: [alexes[1], alexes[0]] });
    expect((await ui.searchChatSpaceMembers("ROOM1", "alex")).members.toSorted((a, b) => a.value.localeCompare(b.value)))
      .toEqual(alexes);
  });

  it("names a chosen member Chat lists by email alone, keeping the email, and stops telling the search names are missing", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: [
          ...Array.from({ length: 200 }, (_, index) => member(String(index + 10))),
          member("210", undefined, {}, { email: "zoe@example.com" }),
        ] });
      }
      if (url.pathname === "/v1/people:batchGet") {
        return Response.json({ responses: url.searchParams.getAll("resourceNames").map(resource => {
          const id = resource.slice("people/".length);
          return { requestedResourceName: resource, person: id === "210"
            ? { names: [{ displayName: "Zoe" }], emailAddresses: [{ value: "other@example.com" }] }
            : { names: [{ displayName: `P${id}` }] } };
        }) });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");
    const zoe = { value: "210", title: "Zoe", subtitle: "zoe@example.com" };

    // The 201st unnamed, past the profiles read with the list.
    expect((await ui.searchChatSpaceMembers("ROOM1", "zoe@")).rosterTruncated).toBe(true);
    await expect(ui.resolveChatSpaceMembers("ROOM1", ["210"])).resolves.toEqual({ members: [zoe] });
    await expect(ui.searchChatSpaceMembers("ROOM1", "zoe")).resolves.toEqual({ members: [zoe] });
  });

  // Google may refuse to refresh credentials whose last access token has yet to run out.
  it.for(["invalid_grant", "admin_policy_enforced"])("serves no members, read before or still being read, once Google refuses the credentials with %s", async refusal => {
    let hold: Promise<void> | undefined;
    const asked = Promise.withResolvers<void>();
    let listed = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ error: refusal }, { status: 400 });
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces") return Response.json({ spaces: [{ name: "spaces/ROOM1", displayName: "Team", spaceType: "SPACE" }] });
      if (/^\/v1\/spaces\/ROOM\d$/.test(url.pathname)) return Response.json({ spaceType: "SPACE" });
      if (/^\/v1\/spaces\/ROOM\d\/members$/.test(url.pathname)) {
        listed++;
        if (hold) {
          asked.resolve();
          await hold;
        }
        return Response.json({ memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const { account: stored } = await storedAccount([GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern]);
    const ui = (await new GatekeeperUserImpl({
      props: { userObjectId: stored.id.toString() }, exports: { UserAccount: testEnv.UserAccount },
    } as never, env as never).startResourceConfigurator("chat-app-space")).ui as unknown as ChatAppSpaceConfiguratorUI;
    const bea = { members: [{ value: "2", title: "Bea", subtitle: "bea@example.com" }] };
    expect(await ui.searchChatSpaceMembers("ROOM1", "")).toEqual(bea);
    expect(await ui.resolveChatSpaceMembers("ROOM1", ["2"])).toEqual(bea);
    expect(listed).toBe(1);

    const release = Promise.withResolvers<void>();
    hold = release.promise;
    const reading = Promise.resolve(ui.searchChatSpaceMembers("ROOM2", ""));
    await asked.promise;
    const credentialsId = await stored.getCredentialsId();
    await runInDurableObject(stored, async (instance: UserAccount) => {
      await expect(instance.getAccessToken({ forceRefresh: true })).rejects.toThrow();
    });
    expect(await stored.getCredentialsId()).toBe(credentialsId);
    hold = undefined;
    release.resolve();

    const refused = "Google no longer accepts this account's connection. Reconnect it.";
    await expect(reading).rejects.toThrow(refused);
    // Twice, as nothing read since is kept either.
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(Promise.resolve(ui.searchChatSpaceMembers("ROOM1", ""))).rejects.toThrow(refused);
      await expect(Promise.resolve(ui.resolveChatSpaceMembers("ROOM1", ["2"]))).rejects.toThrow(refused);
    }
    for (const lookup of [() => ui.listChatSpaces("Team"), () => ui.findAppDm(), () => ui.connectedUserId()]) {
      await expect(Promise.resolve<unknown>(lookup())).rejects.toThrow(refused);
    }
    expect(listed).toBe(2);
  });

  it("asks for no token while Google refuses the credentials, and lists the members once it accepts the same ones again", async () => {
    let credentials: string | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") return Response.json({ memberships: [member("2", "Bea")] });
      throw new Error(`Unexpected request: ${url}`);
    }));
    // A refresh that Google answers restores the same credentials.
    const getToken = vi.fn(async () => {
      credentials = "cred-a";
      return token("access-token");
    });
    const ui = new ChatAppSpaceConfiguratorUI(getToken, () => async () => "app-token", async () => credentials);

    await expect(ui.searchChatSpaceMembers("ROOM1", "")).rejects.toThrow("Google no longer accepts this account's connection. Reconnect it.");
    expect(getToken).not.toHaveBeenCalled();
    credentials = "cred-a";
    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({ members: [{ value: "2", title: "Bea" }] });
  });

  it("forgets who the person is and the members read once the account reconnects as someone else", async () => {
    let credentials = "cred-a";
    let holding = true;
    const held = Promise.withResolvers<Response>();
    const asked = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: credentials === "cred-a" ? "1" : "2" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        if (holding) {
          holding = false;
          asked.resolve();
          return held.promise;
        }
        return Response.json({ memberships: [member("1", "Ann", {}, { email: "ann@example.com" }), member("2", "Owner B")] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token", async () => credentials);
    const ann = { members: [{ value: "1", title: "Ann", subtitle: "ann@example.com" }] };

    const stale = ui.searchChatSpaceMembers("ROOM1", "");
    await asked.promise;
    credentials = "cred-b";
    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual(ann);
    await expect(ui.connectedUserId()).resolves.toBe("2");
    // What the first account was still reading is not kept.
    held.resolve(Response.json({ memberships: [member("1", "Owner A"), member("2", "Bea", {}, { email: "bea@example.com" })] }));
    await expect(stale).rejects.toThrow("Google account changed; please retry.");
    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual(ann);
  });

  it.for(["search", "resolve"] as const)("asks no profile of a room's members as someone the account reconnects as before a %s reads them", async lookup => {
    let credentials = "cred-a";
    let reconnecting = false;
    const profiled: (string | null)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        reconnecting = lookup === "search";
        return Response.json({ memberships: [member("3")] });
      }
      if (url.pathname === "/v1/people:batchGet") {
        profiled.push(new Headers(init.headers).get("Authorization"));
        return Response.json({ responses: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => {
      // As late as it can be: while the profiles' token loads.
      if (reconnecting) credentials = "cred-b";
      return token(credentials);
    }, () => async () => "app-token", async () => credentials);

    if (lookup === "resolve") {
      // The member list is kept from this search.
      await ui.searchChatSpaceMembers("ROOM1", "");
      reconnecting = true;
    }
    await expect(lookup === "search" ? ui.searchChatSpaceMembers("ROOM1", "") : ui.resolveChatSpaceMembers("ROOM1", ["3"]))
      .rejects.toThrow("Google account changed; please retry.");
    expect(profiled).toEqual(lookup === "search" ? [] : ["Bearer cred-a"]);
  });

  it("names no chosen member from profiles read while the account reconnected as someone else", async () => {
    let credentials = "cred-a";
    let profiled = 0;
    let listed = 0;
    const held = Promise.withResolvers<Response>();
    const asked = Promise.withResolvers<void>();
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        listed++;
        return Response.json({ memberships: [member("2", "Bea"), member("3")] });
      }
      if (url.pathname === "/v1/people:batchGet") {
        // The chosen member's, held; none found with the list.
        if (++profiled !== 2) return Response.json({ responses: [] });
        asked.resolve();
        return held.promise;
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token", async () => credentials);

    await ui.searchChatSpaceMembers("ROOM1", "");
    const resolving = ui.resolveChatSpaceMembers("ROOM1", ["3"]);
    await asked.promise;
    credentials = "cred-b";
    held.resolve(profile("3", "Zed"));
    await expect(resolving).rejects.toThrow("Google account changed; please retry.");
    // Read again for the account now connected, with nothing the other's profiles said.
    await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({
      members: [{ value: "3", title: "3" }, { value: "2", title: "Bea" }], rosterTruncated: true,
    });
    expect(listed).toBe(2);
  });

  it("gives up after four seconds when the account can't be told, keeping no member list", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let calls = 0;
      let slowCall = 0;
      let listed = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
        if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
        if (url.pathname === "/v1/spaces/ROOM1/members") {
          listed++;
          return Response.json({ memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] });
        }
        throw new Error(`Unexpected request: ${url}`);
      }));
      const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token",
        async () => ++calls === slowCall ? Promise.withResolvers<string>().promise : "cred-a");

      await ui.connectedUserId();
      // The next search asks before reading, then within its deadline, where it hangs.
      slowCall = calls + 2;
      const failed = expect(ui.searchChatSpaceMembers("ROOM1", "")).rejects.toBeDefined();
      await vi.advanceTimersByTimeAsync(4_000);
      await failed;
      expect(listed).toBe(0);
      await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({
        members: [{ value: "2", title: "Bea", subtitle: "bea@example.com" }],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up a second after reading the members when the account can't be told, keeping no member list", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let listed = 0;
      let checked = 0;
      const stalling = Promise.withResolvers<void>();
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        const url = new URL(String(input instanceof Request ? input.url : input));
        if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
        if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
        if (url.pathname === "/v1/spaces/ROOM1/members") {
          listed++;
          return Response.json({ memberships: [member("2", "Bea", {}, { email: "bea@example.com" })] });
        }
        throw new Error(`Unexpected request: ${url}`);
      }));
      // The check once the members are read hangs, past those of their answer's headers and body.
      const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token", async () => {
        if (listed !== 1 || ++checked !== 3) return "cred-a";
        stalling.resolve();
        return Promise.withResolvers<string>().promise;
      });

      const failed = expect(ui.searchChatSpaceMembers("ROOM1", "")).rejects.toBeDefined();
      await stalling.promise;
      await vi.advanceTimersByTimeAsync(1_000);
      await failed;
      await expect(ui.searchChatSpaceMembers("ROOM1", "")).resolves.toEqual({
        members: [{ value: "2", title: "Bea", subtitle: "bea@example.com" }],
      });
      expect(listed).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds a name with an invisible mark inside by the name people see, first", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: [
          member("2", "Al\u200Eex Lee", {}, { email: "alex@example.com" }),
          member("3", "Aaron Alex Leeman", {}, { email: "aaron@example.com" }),
        ] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const { members } = await ui.searchChatSpaceMembers("ROOM1", "Alex Lee");
    expect(members.map(option => option.value)).toEqual(["2", "3"]);
  });

  it("offers people each of whose words a search's words start before those merely containing them", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: [
          ...Array.from({ length: 55 }, (_, index) =>
            member(String(index + 100), `Aaron Hann Smasher ${String(index).padStart(2, "0")}`, {}, { email: `a${index}@example.com` })),
          member("2", "Zed Annabel Smith", {}, { email: "zed@example.com" }),
        ] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const { members } = await ui.searchChatSpaceMembers("ROOM1", "ann sm");
    expect(members).toHaveLength(50);
    expect(members[0].title).toBe("Zed Annabel Smith");
  });

  it("names chosen people from the member list it already read, asking Chat once", async () => {
    let listed = 0;
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      requests.push(url.href);
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        listed++;
        return Response.json({ memberships: [
          member("2", "Bea", {}, { email: "bea@example.com" }), member("3", "Carl", {}, { email: "carl@example.com" }),
        ] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await expect(ui.resolveChatSpaceMembers("ROOM1", ["3", "2", "3"])).resolves.toEqual({ members: [
      { value: "3", title: "Carl", subtitle: "carl@example.com" }, { value: "2", title: "Bea", subtitle: "bea@example.com" },
    ] });
    const read = requests.length;
    await ui.searchChatSpaceMembers("ROOM1", "");
    await expect(ui.resolveChatSpaceMembers("ROOM1", ["2"])).resolves
      .toEqual({ members: [{ value: "2", title: "Bea", subtitle: "bea@example.com" }] });
    expect(listed).toBe(1);
    expect(requests).toHaveLength(read);
  });

  // The frame may ask for any id, so none but a member's reaches the People API.
  it.for([
    ["refuses the member list", () => Response.json({ error: { code: 403 } }, { status: 403 }), [], { members: [], rosterUnavailable: true }],
    ["finds no such conversation", () => Response.json({ error: { code: 404 } }, { status: 404 }), [],
      { members: [], rosterUnavailable: true }],
    // Not told as a refusal, which it is not.
    ["fails to list the members", () => Response.json({ error: { code: 500 } }, { status: 500, headers: { "Retry-After": "0" } }), [],
      undefined],
    // Asked with the list, then again when chosen.
    ["does not list them", () => Response.json({ memberships: [member("5")] }), ["people/5", "people/5"],
      { members: [{ value: "5", title: "5" }], rosterTruncated: true }],
  ] as const)("asks no profile of a chosen person where Chat %s", async ([, members, asked, result]) => {
    const profiled: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") return members();
      if (url.pathname === "/v1/people:batchGet") {
        profiled.push(...url.searchParams.getAll("resourceNames"));
        return Response.json({ responses: [] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    const resolved = ui.resolveChatSpaceMembers("ROOM1", ["5", "6", "7"]);
    if (result) await expect(resolved).resolves.toEqual(result);
    else await expect(resolved).rejects.toThrow("members.list");
    expect(profiled).toEqual(asked);
  });

  it("names no one it can't, without asking, for ids that are not Chat user ids", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    await expect(ui.resolveChatSpaceMembers("ROOM1", [])).resolves.toEqual({ members: [] });
    await expect(ui.resolveChatSpaceMembers("ROOM1", ["a@example.com", "", "x/y"])).resolves.toEqual({ members: [] });
    await expect(ui.resolveChatSpaceMembers("../x", ["2"])).rejects.toThrow("Invalid Google Chat space ID.");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.for([
    ["refuses", true], ["is not needed", false],
  ] as const)("tells apart people of one name by the emails Chat lists where the People API %s", async ([, refused]) => {
    let profiled = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: [
          member("2", "Alex Lee", {}, { email: "alex@example.com" }), member("3", "Alex Lee", {}, { email: "alex.lee@example.com" }),
          ...refused ? [member("4")] : [],
        ] });
      }
      if (url.pathname === "/v1/people:batchGet") {
        profiled++;
        return Response.json({ error: { code: 403 } }, { status: 403 });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    expect((await ui.searchChatSpaceMembers("ROOM1", "")).members.filter(option => option.title === "Alex Lee")).toEqual([
      { value: "2", title: "Alex Lee", subtitle: "alex@example.com" },
      { value: "3", title: "Alex Lee", subtitle: "alex.lee@example.com" },
    ]);
    expect(profiled).toBe(refused ? 1 : 0);
  });

  it("shows a member Chat names only with blanks or invisible marks by their id, asking People for a name, and finds them by it", async () => {
    const profiled: string[][] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(String(input instanceof Request ? input.url : input));
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "1" });
      if (url.pathname === "/v1/spaces/ROOM1") return Response.json({ spaceType: "SPACE" });
      if (url.pathname === "/v1/spaces/ROOM1/members") {
        return Response.json({ memberships: [member("2", "Alex Lee"), member("5", "   ", {}, { email: "  " }), member("6", "\u200f"),
          member("7", "\u200b"), member("9", "\ufe0f \u3164"), member("8", "B\u200bea")] });
      }
      if (url.pathname === "/v1/people:batchGet") {
        profiled.push(url.searchParams.getAll("resourceNames"));
        // A profile name the picker would strip to nothing names no one either.
        return Response.json({ responses: [{ requestedResourceName: "people/6", person: { names: [{ displayName: "\u202e" }] } }] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token");

    expect((await ui.searchChatSpaceMembers("ROOM1", "")).members)
      .toEqual([{ value: "5", title: "5" }, { value: "6", title: "6" }, { value: "7", title: "7" }, { value: "9", title: "9" }, { value: "2", title: "Alex Lee" },
        // As Chat has it, where a name is left to see.
        { value: "8", title: "B\u200bea" }]);
    expect(profiled).toEqual([["people/5", "people/6", "people/7", "people/9"]]);
    expect((await ui.searchChatSpaceMembers("ROOM1", "5")).members).toEqual([{ value: "5", title: "5" }]);
    await expect(ui.resolveChatSpaceMembers("ROOM1", ["5", "6"])).resolves
      .toEqual({ members: [{ value: "5", title: "5" }, { value: "6", title: "6" }], rosterTruncated: true });
  });

  it("finds a room by reference without looking up the app's DM", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      requests.push(String(input instanceof Request ? input.url : input));
      return Response.json({ name: "spaces/ROOM1", displayName: "Project", spaceType: "SPACE" });
    }));
    const appTokens = vi.fn(() => async () => "app-token");
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), appTokens);

    for (const reference of ["https://chat.google.com/room/ROOM1", "spaces/ROOM1"]) {
      await expect(ui.listChatSpaces(reference)).resolves.toEqual([expect.objectContaining({ value: "room:ROOM1" })]);
    }
    expect(requests).toEqual(Array(2).fill("https://chat.googleapis.com/v1/spaces/ROOM1"));
    expect(appTokens).not.toHaveBeenCalled();
  });

  it.for([404, 400])("does not look up the app's DM as someone the account reconnects as while a reference's room answers %s", async status => {
    let credentials = "cred-a";
    const requests: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      requests.push(String(input instanceof Request ? input.url : input));
      credentials = "cred-b";
      return Response.json({ error: { code: status } }, { status });
    }));
    const ui = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token", async () => credentials);

    await expect(ui.listChatSpaces("spaces/APPDM")).rejects.toThrow("Google account changed; please retry.");
    expect(requests).toEqual(["https://chat.googleapis.com/v1/spaces/APPDM"]);
  });

  // A reference that finds no room may be the app's DM.
  it.for([
    ["the app's DM by reference while the rooms can't be read", "spaces/APPDM", "rooms", ["dm:APPDM"]],
    ["nothing, failing, where the lookup that worked found nothing", "spaces/NOTHING", "dm", undefined],
  ] as const)("finds %s", async ([, query, broken, found]) => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "123" });
      if (url.startsWith("https://chat.googleapis.com/v1/spaces:findDirectMessage")) {
        return broken === "dm" ? Response.json({ error: { code: 403 } }, { status: 403 })
          : Response.json({ name: "spaces/APPDM", spaceType: "DIRECT_MESSAGE" });
      }
      const space = /^https:\/\/chat\.googleapis\.com\/v1\/spaces\/(APPDM|NOTHING)$/.exec(url)?.[1];
      if (space) {
        if (broken === "rooms") return Response.json({ error: { code: 400 } }, { status: 400 });
        return space === "NOTHING" ? Response.json({ error: { code: 404 } }, { status: 404 })
          : Response.json({ name: `spaces/${space}`, displayName: "Project", spaceType: "SPACE" });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const listed = new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token").listChatSpaces(query);
    if (found) await expect(listed.then(options => options.map(option => option.value))).resolves.toEqual(found);
    else await expect(listed).rejects.toThrow();
  });

  it("names the person by the Chat user ID the frame leaves out of who is chosen", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      if (String(input instanceof Request ? input.url : input) === "https://www.googleapis.com/oauth2/v3/userinfo") {
        return Response.json({ sub: "123" });
      }
      throw new Error("Unexpected request");
    }));
    await expect(new ChatAppSpaceConfiguratorUI(async () => token("access-token"), () => async () => "app-token").connectedUserId())
      .resolves.toBe("123");
  });
});

/** The Drive picker's conversion calls, bound to one kind. */
type OfficeConfigurator = {
  inspectFile(fileId: string): Promise<OfficeFileInspection>;
  hasConversionAccess(): Promise<boolean>;
  convertFile(fileId: string, opts?: { reuse?: string }): Promise<OfficeConversionResult>;
};

type OfficeKindCase = {
  kind: "doc" | "sheets" | "slides";
  pattern: string;
  title: "Docs" | "Sheets" | "Slides";
  native: string;
  office: string;
  label: string;
  /** A second Office type of the kind, spelled as Drive spells it. */
  other: string;
};

const OFFICE_KIND_CASES: OfficeKindCase[] = [
  {
    kind: "sheets", pattern: GOOGLE_SHEETS_RESOURCE.urlPattern, title: "Sheets", native: GOOGLE_SHEET_MIME_TYPE,
    office: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", label: "xlsx",
    other: "application/vnd.ms-excel.sheet.macroEnabled.12",
  },
  {
    kind: "doc", pattern: GOOGLE_DOC_RESOURCE.urlPattern, title: "Docs", native: GOOGLE_DOC_MIME_TYPE,
    office: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    label: "docx", other: "application/msword",
  },
  {
    kind: "slides", pattern: GOOGLE_SLIDES_RESOURCE.urlPattern, title: "Slides", native: GOOGLE_SLIDES_MIME_TYPE,
    office: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    label: "pptx", other: "application/vnd.ms-powerpoint",
  },
];

type FakeFile = {
  id: string;
  name: string;
  mimeType: string;
  trashed?: boolean;
  parents?: string[];
  canCopy?: boolean;
  createdTime?: string;
  modifiedTime?: string;
  /** Whether the account may edit it; another user's copy reads as not. Defaults to true. */
  canEdit?: boolean;
  appProperties?: Record<string, string>;
};

const notFound = () =>
  Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 });

/** Drive as the configurators reach it: file reads, listings, about, and copies, each recorded. */
class FakeDrive {
  files = new Map<string, FakeFile>();
  writableFolders = new Set<string>(["folder-1"]);
  readonly requests: { method: string; url: URL; body?: any }[] = [];

  constructor(...files: FakeFile[]) {
    for (let file of files) this.files.set(file.id, file);
  }

  get copies() {
    return this.requests.filter(request => request.method === "POST");
  }

  install(): this {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      let url = new URL(input instanceof Request ? input.url : input.toString());
      let method = init?.method ?? "GET";
      let body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
      this.requests.push({ method, url, ...(body === undefined ? {} : { body }) });
      return this.#answer(method, url, body);
    }));
    return this;
  }

  #answer(method: string, url: URL, body: any): Response {
    if (url.hostname !== "www.googleapis.com") throw new Error(`Unexpected request: ${url}`);
    let path = url.pathname.replace("/drive/v3", "");
    if (path === "/about") return Response.json({ maxImportSizes: {} });
    if (path === "/files") {
      let q = url.searchParams.get("q") ?? "";
      let sourceId = /appProperties has \{ key='gadgetsConvertedFrom' and value='([^']+)' \}/.exec(q)?.[1];
      let files = [...this.files.values()].filter(file => sourceId === undefined
        ? q.includes(`mimeType = '${file.mimeType}'`)
        : file.appProperties?.gadgetsConvertedFrom === sourceId && !file.trashed);
      return Response.json({ files: files.map(file => this.#fields(file)) });
    }
    let copy = /^\/files\/([^/]+)\/copy$/.exec(path);
    if (copy && method === "POST") {
      let made: FakeFile = {
        id: `copy-of-${copy[1]}`, name: body.name, mimeType: body.mimeType, trashed: false,
        parents: body.parents, createdTime: "2026-10-15T10:00:00.000Z",
        appProperties: body.appProperties,
      };
      this.files.set(made.id, made);
      return Response.json(this.#fields(made));
    }
    let id = /^\/files\/([^/]+)$/.exec(path)?.[1];
    if (url.searchParams.get("fields") === "capabilities(canAddChildren)") {
      return Response.json({ capabilities: { canAddChildren: this.writableFolders.has(id!) } });
    }
    let file = id === undefined ? undefined : this.files.get(id);
    return file ? Response.json(this.#fields(file)) : notFound();
  }

  #fields(file: FakeFile) {
    return {
      id: file.id, name: file.name, mimeType: file.mimeType, trashed: file.trashed ?? false,
      parents: file.parents, createdTime: file.createdTime, modifiedTime: file.modifiedTime,
      appProperties: file.appProperties,
      capabilities: { canCopy: file.canCopy ?? true, canEdit: file.canEdit ?? true },
    };
  }
}

/**
 * A connected account whose recorded grant is `granted`, and the configurator its gatekeeper starts
 * for the kind's type, reached through the RPC stub the iframe holds.
 */
async function startOfficeConfigurator(testCase: OfficeKindCase, granted: string[] = []) {
  let account = {
    getAccessToken: vi.fn(async () => token("access-token")),
    getGrantedResourceUrlPatterns: vi.fn(async () => granted),
  };
  let ctx = {
    props: { userObjectId: "account-id" },
    exports: { UserAccount: { idFromString: () => "account-id", get: () => account } },
  };
  let user = new GatekeeperUserImpl(ctx as never, {} as never);
  let frame = await user.startResourceConfigurator(testCase.pattern);
  let stub = frame.ui as unknown as Record<string, (...args: unknown[]) => Promise<any>>;
  // Each result is awaited into a plain promise: an RpcPromise is callable, and `expect().rejects`
  // would call it.
  let ui: OfficeConfigurator = {
    inspectFile: async fileId => await stub.inspectFile(testCase.kind, fileId),
    hasConversionAccess: async () => await stub.hasConversionAccess(),
    convertFile: async (fileId, opts) => opts === undefined
      ? await stub.convertFile(testCase.kind, fileId) : await stub.convertFile(testCase.kind, fileId, opts),
  };
  return { ui, account, user, frame };
}

/**
 * The same configurator built directly rather than through the gatekeeper, for calls that reject:
 * workerd reports a rejection through a local RPC stub as uncaught even once it is handled.
 */
function directOfficeConfigurator(testCase: OfficeKindCase): OfficeConfigurator {
  let target = new DriveConfiguratorUI(async () => token("access-token"), async () => true, true);
  return {
    inspectFile: fileId => target.inspectFile(testCase.kind, fileId),
    hasConversionAccess: () => target.hasConversionAccess(),
    convertFile: (fileId, opts) => target.convertFile(testCase.kind, fileId, opts),
  };
}

const officeSource = (testCase: OfficeKindCase, overrides: Partial<FakeFile> = {}): FakeFile => ({
  id: "source-1", name: `Report.${testCase.label}`, mimeType: testCase.office,
  parents: ["folder-1"], modifiedTime: "2026-10-01T00:00:00.000Z", ...overrides,
});

describe.each(OFFICE_KIND_CASES)("the $title type's Office files", testCase => {
  it("are chosen in the Drive picker, which the type shares a card with", async () => {
    let { frame, user } = await startOfficeConfigurator(testCase);
    let drive = await user.startResourceConfigurator(GOOGLE_DRIVE_RESOURCE.urlPattern);
    let resource = SUPPORTED_RESOURCES.find(resource => resource.urlPattern === testCase.pattern)!;
    let byId = await user.startResourceConfigurator(resource.id!);

    expect(frame.iframeHtml).toBe(drive.iframeHtml);
    expect(byId.iframeHtml).toBe(drive.iframeHtml);
  });

  it("tells native, Office and unsupported files apart, with whether the owner allows copying", async () => {
    new FakeDrive(
      { id: "native-1", name: "Report", mimeType: testCase.native },
      officeSource(testCase),
      officeSource(testCase, { id: "locked-1", canCopy: false }),
      { id: "csv-1", name: "Report.csv", mimeType: "text/csv" },
    ).install();
    let { ui } = await startOfficeConfigurator(testCase);

    await expect(ui.inspectFile("native-1")).resolves.toEqual({ type: "native" });
    await expect(ui.inspectFile("source-1")).resolves.toEqual({ type: "office", canCopy: true });
    await expect(ui.inspectFile("locked-1")).resolves
      .toEqual(expect.objectContaining({ type: "office", canCopy: false }));
    await expect(ui.inspectFile("csv-1")).resolves.toEqual({ type: "unsupported" });
  });

  it("refuses a trashed Office file as an answer the configurator can show", async () => {
    new FakeDrive(officeSource(testCase, { trashed: true })).install();
    let { ui } = await startOfficeConfigurator(testCase);

    await expect(ui.inspectFile("source-1")).resolves.toEqual({
      type: "refused", message: "This file is in the Drive trash. Restore it before converting it.",
    });
  });

  it("offers the copy made before, with the date it was made, and only one the account can edit", async () => {
    new FakeDrive(officeSource(testCase), {
      id: "theirs", name: "Report", mimeType: testCase.native, parents: ["shared-folder"],
      canEdit: false, createdTime: "2026-10-05T00:00:00.000Z",
      appProperties: { gadgetsConvertedFrom: "source-1" },
    }, {
      id: "copy-a", name: "Report", mimeType: testCase.native, parents: ["folder-1"],
      createdTime: "2026-10-04T00:00:00.000Z", appProperties: { gadgetsConvertedFrom: "source-1" },
    }).install();
    let { ui } = await startOfficeConfigurator(testCase);

    let inspection = await ui.inspectFile("source-1");

    expect(inspection).toEqual(expect.objectContaining({
      existingCopy: { fileId: "copy-a", title: "Report", convertedAt: new Date("2026-10-04T00:00:00.000Z") },
    }));
  });

  it("asks for access, without calling Drive, until the account holds the grant", async () => {
    let drive = new FakeDrive(officeSource(testCase)).install();
    let granted: string[] = [];
    let { ui, account } = await startOfficeConfigurator(testCase, granted);

    await expect(ui.hasConversionAccess()).resolves.toBe(false);
    await expect(ui.convertFile("source-1")).resolves.toEqual({ type: "needsAccess" });
    expect(drive.requests).toEqual([]);

    // The grant lands while the dialog is open, and the same configurator sees it.
    granted.push(OFFICE_IMPORT_GRANT);
    await expect(ui.hasConversionAccess()).resolves.toBe(true);
    expect(account.getGrantedResourceUrlPatterns).toHaveBeenCalledTimes(3);
  });

  it("copies an Office file beside the original once the grant is held", async () => {
    let info = vi.spyOn(console, "info").mockImplementation(() => {});
    let drive = new FakeDrive(officeSource(testCase)).install();
    let { ui } = await startOfficeConfigurator(testCase, [OFFICE_IMPORT_GRANT]);

    await expect(ui.convertFile("source-1")).resolves.toEqual({
      type: "converted", fileId: "copy-of-source-1", title: "Report", location: "besideOriginal",
      reused: false,
    });
    expect(drive.copies.map(copy => copy.body)).toEqual([{
      name: "Report", mimeType: testCase.native, parents: ["folder-1"],
      appProperties: { gadgetsConvertedFrom: "source-1", gadgetsSourceModified: "2026-10-01T00:00:00.000Z" },
    }]);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({
      event: "google.office.converted", conversionKind: testCase.kind, fileId: "source-1",
      copyFileId: "copy-of-source-1",
    }));
  });

  it("copies into My Drive's root when the original's folder cannot take it", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    let drive = new FakeDrive(officeSource(testCase, { parents: ["read-only-folder"] })).install();
    let { ui } = await startOfficeConfigurator(testCase, [OFFICE_IMPORT_GRANT]);

    await expect(ui.convertFile("source-1")).resolves.toEqual(expect.objectContaining({
      type: "converted", location: "myDrive",
    }));
    expect(drive.copies.map(copy => copy.body.parents)).toEqual([["root"]]);
  });

  it("reuses a copy made before without the grant", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    let drive = new FakeDrive(officeSource(testCase), {
      id: "copy-a", name: "Report", mimeType: testCase.native, parents: ["folder-1"],
      appProperties: { gadgetsConvertedFrom: "source-1" },
    }).install();
    let { ui, account } = await startOfficeConfigurator(testCase);

    await expect(ui.convertFile("source-1", { reuse: "copy-a" })).resolves.toEqual({
      type: "converted", fileId: "copy-a", title: "Report", location: "besideOriginal", reused: true,
    });
    expect(account.getGrantedResourceUrlPatterns).not.toHaveBeenCalled();
    expect(drive.copies).toEqual([]);
  });

  it("still reuses a copy made before once the owner has turned off copying", async () => {
    vi.spyOn(console, "info").mockImplementation(() => {});
    let drive = new FakeDrive(officeSource(testCase, { canCopy: false }), {
      id: "copy-a", name: "Report", mimeType: testCase.native, parents: ["folder-1"],
      appProperties: { gadgetsConvertedFrom: "source-1" },
    }).install();
    let ui = directOfficeConfigurator(testCase);

    await expect(ui.convertFile("source-1", { reuse: "copy-a" })).resolves.toEqual(
      expect.objectContaining({ type: "converted", fileId: "copy-a", reused: true }));
    expect(drive.copies).toEqual([]);
  });

  it.each([
    ["a type this kind does not convert", { mimeType: "text/csv" }, "not an Office file"],
    ["a file whose owner turned off copying", { canCopy: false }, "turned off copying"],
    ["a trashed file", { trashed: true }, "Drive trash"],
  ])("refuses %s without asking Drive to copy it", async (_name, overrides, message) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let drive = new FakeDrive(officeSource(testCase, overrides)).install();
    let ui = directOfficeConfigurator(testCase);

    await expect(ui.convertFile("source-1")).rejects.toThrow(message);
    expect(drive.copies).toEqual([]);
  });

  it("refuses a malformed file ID before reaching Drive", async () => {
    let drive = new FakeDrive(officeSource(testCase)).install();
    let ui = directOfficeConfigurator(testCase);

    await expect(ui.convertFile("../source-1")).rejects.toThrow("Not a Google Drive file ID.");
    await expect(ui.convertFile("source-1", { reuse: "copy/1" }))
      .rejects.toThrow("Not a Google Drive file ID.");
    expect(drive.requests).toEqual([]);
  });

  it("reuses only a live copy that names this source", async () => {
    let info = vi.spyOn(console, "info").mockImplementation(() => {});
    let warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let drive = new FakeDrive(
      officeSource(testCase),
      { id: "copy-a", name: "Report", mimeType: testCase.native, parents: ["folder-1"],
        appProperties: { gadgetsConvertedFrom: "source-1" } },
      { id: "copy-b", name: "Other", mimeType: testCase.native,
        appProperties: { gadgetsConvertedFrom: "source-2" } },
      { id: "copy-c", name: "Report", mimeType: testCase.native, trashed: true,
        appProperties: { gadgetsConvertedFrom: "source-1" } },
      { id: "copy-d", name: "Report", mimeType: testCase.native, canEdit: false,
        appProperties: { gadgetsConvertedFrom: "source-1" } },
    ).install();
    let ui = directOfficeConfigurator(testCase);

    await expect(ui.convertFile("source-1", { reuse: "copy-a" })).resolves.toEqual({
      type: "converted", fileId: "copy-a", title: "Report", location: "besideOriginal", reused: true,
    });
    await expect(ui.convertFile("source-1", { reuse: "copy-b" })).rejects.toThrow("no longer available");
    await expect(ui.convertFile("source-1", { reuse: "copy-c" })).rejects.toThrow("no longer available");
    await expect(ui.convertFile("source-1", { reuse: "copy-d" })).rejects.toThrow("no longer available");
    expect(drive.copies).toEqual([]);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({
      event: "google.office.reused", conversionKind: testCase.kind, fileId: "source-1",
      copyFileId: "copy-a",
    }));
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      event: "google.office.failed", conversionKind: testCase.kind, fileId: "source-1",
      method: "reuse",
    }));
    expect(JSON.stringify([...info.mock.calls, ...warn.mock.calls])).not.toContain("Other");
  });
});

describe("the Office import grant", () => {
  it("is held by the account but left out of what the Workshop is told it was granted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      sub: "1234", name: "Ada", email: "ada@example.com", picture: "https://example.com/ada.png",
    })));
    let { user } = await startOfficeConfigurator(
      OFFICE_KIND_CASES[0], [GOOGLE_SHEETS_RESOURCE.urlPattern, OFFICE_IMPORT_GRANT]);

    let description = await user.describe();

    expect(description.grantedResourceUrlPatterns).toEqual([GOOGLE_SHEETS_RESOURCE.urlPattern]);
  });
});

const testEnv = env as unknown as { UserAccount: DurableObjectNamespace<UserAccount> };
/** The storage key oauth-flow.ts keeps a prepared consent flow under. */
const OAUTH_FLOW_KEY = "oauthFlow";

/**
 * A stored account whose recorded grant is `resourceUrlPatterns`, and the user entrypoint over it.
 * `oauthScopes` is what Google returned at its last consent: all the grant asks for, unless given.
 */
async function storedAccount(
  resourceUrlPatterns: string[],
  oauthScopes: string[] = resourceUrlPatternsToOAuthScopes(resourceUrlPatterns),
  userEnv: unknown = {},
) {
  let account = testEnv.UserAccount.get(testEnv.UserAccount.newUniqueId());
  await runInDurableObject(account, (_instance: unknown, state: DurableObjectState) => {
    state.storage.kv.put("refreshToken", "refresh-token");
    state.storage.kv.put("accessToken", token("access-token"));
    state.storage.kv.put("grantedResources", resourceUrlPatterns);
    state.storage.kv.put("grantedScopes", oauthScopes);
  });
  let ctx = {
    props: { userObjectId: account.id.toString() },
    exports: { UserAccount: testEnv.UserAccount },
  };
  return { account, user: new GatekeeperUserImpl(ctx as never, userEnv as never) };
}

it.each(["invalid_grant", "admin_policy_enforced"])(
  "refuses the Chat bot picker once Google refuses the account's credentials with %s, though its access token has not run out",
  async error => {
    const { account, user } = await storedAccount([GOOGLE_CHAT_APP_SPACE_RESOURCE.urlPattern], undefined, env);
    let requests = 0;
    let duringLookup: (() => Promise<void>) | undefined;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === "https://oauth2.googleapis.com/token") {
        return new URLSearchParams(String(init.body)).get("grant_type") === "refresh_token"
          ? Response.json({ error }, { status: 400 })
          : Response.json({ access_token: "app-token", expires_in: 3600 });
      }
      requests++;
      if (url === "https://www.googleapis.com/oauth2/v3/userinfo") return Response.json({ sub: "123" });
      if (url.startsWith("https://chat.googleapis.com/v1/spaces:findDirectMessage")) {
        return Response.json({ name: "spaces/DM1", spaceType: "DIRECT_MESSAGE" });
      }
      if (url.startsWith("https://chat.googleapis.com/v1/spaces?")) {
        await duringLookup?.();
        return Response.json({ spaces: [{ name: "spaces/ROOM", displayName: "Team", spaceType: "SPACE" }] });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
    const ui = (await user.startResourceConfigurator("chat-app-space")).ui as unknown as
      ChatAppSpaceConfiguratorUI & Disposable;
    try {
      await expect(Promise.resolve(ui.listChatSpaces(""))).resolves.toHaveLength(1);
      await expect(Promise.resolve(ui.findAppDm())).resolves.toHaveLength(1);

      const refused = "Google no longer accepts this account's connection. Reconnect it.";
      duringLookup = () => runInDurableObject(account, async (instance: UserAccount) => {
        await expect(instance.getAccessToken({ forceRefresh: true })).rejects.toThrow();
      });
      await expect(Promise.resolve(ui.listChatSpaces(""))).rejects.toThrow(refused);

      requests = 0;
      await expect(Promise.resolve(ui.listChatSpaces(""))).rejects.toThrow(refused);
      await expect(Promise.resolve(ui.findAppDm())).rejects.toThrow(refused);
      expect(requests).toBe(0);
      // The token those would have used is still held.
      await expect(runInDurableObject(account, async (instance: UserAccount) => (await instance.getAccessToken()).token))
        .resolves.toBe("access-token");
    } finally {
      ui[Symbol.dispose]();
    }
  },
);

it.each(SUPPORTED_RESOURCES.filter(resource => resource.creatable))(
  "opens $title's creation configurator by stable ID or legacy pattern", async resource => {
    let { user } = await storedAccount([]);
    let byPattern = await user.startCreationConfigurator(resource.urlPattern);
    try {
      let byId = await user.startCreationConfigurator(resource.id!, "save");
      try {
        expect(byId.iframeHtml).toBe(byPattern.iframeHtml);
        let purposes = [byPattern, byId].map(frame => (frame.ui as unknown as CreationLocationConfiguratorUI).purpose());
        await expect(Promise.all(purposes)).resolves.toEqual(["create", "save"]);
      } finally { byId.ui[Symbol.dispose](); }
    } finally { byPattern.ui[Symbol.dispose](); }
  },
);

it("saves a file to a stored account's Drive with the created-files grant alone", async () => {
  const DOCX = GOOGLE_DOC_RESOURCE.savableFrom![0];
  let file = () => new Blob(["PK"]).stream();
  let uploads: Request[] = [];
  let session = "https://www.googleapis.com/upload/drive/v3/files?upload_id=session-1";
  vi.stubGlobal("fetch", vi.fn(async (input: string, init?: RequestInit) => {
    if (new URL(input).pathname === "/drive/v3/about") return Response.json({});
    uploads.push(new Request(input, init));
    return input === session
      ? Response.json({ id: "new-1", mimeType: GOOGLE_DOC_MIME_TYPE })
      : new Response(null, { headers: { Location: session } });
  }));
  let folder = "https://drive.google.com/drive/folders/root";

  let { user } = await storedAccount([CREATED_FILES_GRANT]);
  await expect(user.saveFile(GOOGLE_DOC_RESOURCE.id!, folder, "Plan", DOCX, file()))
    .resolves.toEqual({ url: "https://docs.google.com/document/d/new-1/edit" });
  expect(uploads.map(({ method, url, headers }) => [method, new URL(url).pathname, headers.get("Authorization")]))
    .toEqual([["POST", "/upload/drive/v3/files", "Bearer access-token"], ["PUT", "/upload/drive/v3/files", null]]);

  let without = await storedAccount([GOOGLE_DOC_RESOURCE.urlPattern]);
  await expect(without.user.saveFile(GOOGLE_DOC_RESOURCE.id!, folder, "Plan", DOCX, file()))
    .rejects.toThrow(/hasn't let this app save files to its Drive/);
  expect(uploads).toHaveLength(2);
});

describe("the Office import grant on a stored account", () => {
  it("is kept by the account, so asking for it again needs no consent, but is never described", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({
      sub: "1234", name: "Ada", email: "ada@example.com", picture: "https://example.com/ada.png",
    })));
    let { account, user } = await storedAccount([GOOGLE_SHEETS_RESOURCE.urlPattern, OFFICE_IMPORT_GRANT]);

    expect(await account.getGrantedResourceUrlPatterns()).toEqual(
      expect.arrayContaining([GOOGLE_SHEETS_RESOURCE.urlPattern, OFFICE_IMPORT_GRANT]));
    await expect(user.ensureResources([OFFICE_IMPORT_GRANT])).resolves.toEqual({});
    expect((await user.describe()).grantedResourceUrlPatterns)
      .toEqual([GOOGLE_SHEETS_RESOURCE.urlPattern]);
  });

  it("is asked for, with everything already recorded, when the account does not hold it", async () => {
    let { account, user } = await storedAccount([GOOGLE_SHEETS_RESOURCE.urlPattern]);

    let { url } = await user.ensureResources([OFFICE_IMPORT_GRANT]);

    expect(url).toMatch(new RegExp(`/${account.id.toString()}/[^/]+$`));
    expect(await account.getGrantedResourceUrlPatterns()).not.toContain(OFFICE_IMPORT_GRANT);
    let flow = await runInDurableObject(account, (_instance: unknown, state: DurableObjectState) =>
      state.storage.kv.get<{ requestedResources: string[] }>(OAUTH_FLOW_KEY));
    expect(flow?.requestedResources.toSorted())
      .toEqual([GOOGLE_SHEETS_RESOURCE.urlPattern, OFFICE_IMPORT_GRANT].toSorted());
  });
});

/** The grants the consent flow `account` last prepared will ask Google for. */
const requested = (account: DurableObjectStub<UserAccount>) =>
  runInDurableObject(account, (_instance: unknown, state: DurableObjectState) =>
    state.storage.kv.get<{ requestedResources: string[] }>(OAUTH_FLOW_KEY)?.requestedResources);

// A consent records what it asked for when it completes, whatever Google returned, and every later
// consent asks for all of it again.
describe("the Drive writes grant on a stored account", () => {
  const FILE = GOOGLE_DRIVE_FILE_RESOURCE.urlPattern;
  const SHEETS = GOOGLE_SHEETS_RESOURCE.urlPattern;

  it("is asked for again by every later consent once it was asked for, granted or not", async () => {
    // What a completed consent leaves when Drive's line was left unchecked.
    let declined = await storedAccount([FILE, DRIVE_WRITES_GRANT], resourceUrlPatternsToOAuthScopes([FILE]));
    expect(await declined.account.getGrantedResourceUrlPatterns()).not.toContain(DRIVE_WRITES_GRANT);

    // A widening for another resource asks for it too.
    let { url } = await declined.user.ensureResources([SHEETS]);
    expect(url).toMatch(new RegExp(`/${declined.account.id.toString()}/[^/]+$`));
    expect((await requested(declined.account))?.toSorted()).toEqual([FILE, SHEETS, DRIVE_WRITES_GRANT].toSorted());

    await declined.user.reconnect();
    expect((await requested(declined.account))?.toSorted()).toEqual([FILE, DRIVE_WRITES_GRANT].toSorted());

    let granted = await storedAccount([FILE, DRIVE_WRITES_GRANT]);
    expect(await granted.account.getGrantedResourceUrlPatterns()).toContain(DRIVE_WRITES_GRANT);
    await granted.user.ensureResources([SHEETS]);
    expect(await requested(granted.account)).toContain(DRIVE_WRITES_GRANT);
  });

  it("lets the account create in a folder with no further consent", async () => {
    let { user } = await storedAccount([GOOGLE_DRIVE_FOLDER_RESOURCE.urlPattern, DRIVE_WRITES_GRANT]);
    expect(await user.ensureResources([CREATED_FILES_GRANT])).toEqual({});

    let readOnly = await storedAccount([GOOGLE_DRIVE_FOLDER_RESOURCE.urlPattern]);
    expect((await readOnly.user.ensureResources([CREATED_FILES_GRANT])).url).toBeDefined();
  });

  it("is asked for by the next consent of a Drive account that never asked for it", async () => {
    let { account, user } = await storedAccount([FILE]);

    await user.ensureResources([SHEETS]);
    expect((await requested(account))?.toSorted()).toEqual([FILE, SHEETS, DRIVE_WRITES_GRANT].toSorted());

    await user.reconnect();
    expect(await requested(account)).toEqual([FILE, DRIVE_WRITES_GRANT]);
  });

  it("is asked for by no consent of an account without a Drive resource", async () => {
    let { account, user } = await storedAccount([SHEETS]);

    await user.ensureResources([OFFICE_IMPORT_GRANT]);
    expect(await requested(account)).not.toContain(DRIVE_WRITES_GRANT);

    await user.reconnect();
    expect(await requested(account)).toEqual([SHEETS]);
  });

  it("is asked for by no consent where the deployment keeps Drive read-only, and stays recorded", async () => {
    const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
    const REDIRECT_URI = "https://gatekeeper-google.example.workers.dev/oauth";
    let { account, user } = await storedAccount([FILE, DRIVE_WRITES_GRANT]);
    /** A reconnect's initiation nonce, which its URL ends with. */
    let reconnect = async () => (await user.reconnect()).url.split("/").at(-1) ?? "";

    // The account as a deployment that sets the variable runs it: its own class over its own state.
    let nonce = await reconnect();
    let capped = await runInDurableObject(account, (_instance: unknown, state: DurableObjectState) =>
      new UserAccount(state, { ...env, GOOGLE_DRIVE_ACCESS: "read" } as never)
        .beginOAuthFlow(nonce, REDIRECT_URI));
    expect(capped?.scopes).toEqual(resourceUrlPatternsToOAuthScopes([FILE]));
    expect(capped?.scopes).not.toContain(DRIVE_SCOPE);
    // The grant is still what completing that consent records, so the next one asks again.
    expect(await requested(account)).toContain(DRIVE_WRITES_GRANT);

    let lifted = await account.beginOAuthFlow(await reconnect(), REDIRECT_URI);
    expect(lifted?.scopes).toContain(DRIVE_SCOPE);
  });
});

describe("BigQuery picker", () => {
  const dataset = (projectId: string, datasetId: string, extra = {}) =>
    ({ datasetReference: { projectId, datasetId }, location: "US", ...extra });
  const table = (projectId: string, datasetId: string, tableId: string, type = "TABLE", friendlyName?: string) =>
    ({ tableReference: { projectId, datasetId, tableId }, type, friendlyName });

  /**
   * An account BigQuery lists a role in `mine` for, which was shared `theirs.events`, and which may
   * create query jobs in `granted` though BigQuery does not list it. A dry run in `flaky` fails.
   */
  function bigQuery() {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      const path = decodeURIComponent(url.pathname.replace("/bigquery/v2", ""));
      calls.push(path);
      switch (path) {
        case "/projects":
          return Response.json({ projects: [
            { id: "mine", friendlyName: "My project", projectReference: { projectId: "mine" } },
            { id: "theirs-app", projectReference: { projectId: "theirs-app" } },
          ] });
        case "/projects/mine/datasets":
          return Response.json({ datasets: [dataset("mine", "web", { friendlyName: "Web v2.0" }), dataset("mine", "sales", { friendlyName: "Sales" })] });
        case "/projects/mine/datasets/sales/tables":
          return Response.json({ tables: [table("mine", "sales", "orders", "TABLE", "Customer purchases"), table("mine", "sales", "daily", "VIEW")] });
        case "/projects/mine/datasets/web/tables":
          // Date-sharded, as a GA4 export is: one table a day.
          return Response.json({ tables: Array.from({ length: 250 }, (_, i) => table("mine", "web", `events_${20240000 + i}`)) });
        case "/projects/theirs/datasets":
          return Response.json({ datasets: [dataset("theirs", "events")] });
        case "/projects/theirs/datasets/events":
          return Response.json(dataset("theirs", "events", { description: "Shared events" }));
        case "/projects/theirs/datasets/events/tables/clicks":
          return Response.json(table("theirs", "events", "clicks"));
        case "/projects/example.com:legacy/datasets/events/tables/clicks":
          return Response.json(table("example.com:legacy", "events", "clicks", "SNAPSHOT"));
        case "/projects/granted/datasets":
          return Response.json({ datasets: [dataset("granted", "reports")] });
        case "/projects/granted/jobs":
          // Accepts only a dry run: a probe that ran a real job, billed to the project, fails here.
          return init?.method === "POST" && JSON.parse(String(init.body)).configuration?.dryRun === true
            ? Response.json({ status: { state: "DONE" } })
            : Response.json({ error: { code: 400, message: "Not a dry run", errors: [{ reason: "invalid" }] } }, { status: 400 });
        case "/projects/flaky/datasets":
          return Response.json({ datasets: [dataset("flaky", "logs")] });
        case "/projects/flaky/jobs":
          return Response.json({ error: { code: 503, message: "Backend Error", errors: [{ reason: "backendError" }] } }, { status: 503 });
      }
      return Response.json({ error: { code: 403, message: "Access Denied", errors: [{ reason: "accessDenied" }] } }, { status: 403 });
    }));
    return { ui: new BigQueryConfiguratorUI(async () => token("t")), calls };
  }

  it("lists the projects the account holds a role in, and inside one its datasets and tables, by name", async () => {
    const { ui } = bigQuery();
    expect(await ui.listNodes("bigquery", "", null)).toEqual({ nodes: [
      { id: "project:mine", kind: "project", title: "mine", subtitle: "My project", runsQueries: true },
      { id: "project:theirs-app", kind: "project", title: "theirs-app", subtitle: undefined, runsQueries: true },
    ] });
    expect(await ui.listNodes("project:mine", "", null)).toMatchObject({ nodes: [
      { id: "dataset:mine/sales", title: "sales", subtitle: "Sales", runsQueries: true, path: [{ id: "project:mine", title: "mine" }] },
      { id: "dataset:mine/web", title: "web" },
    ] });
    expect(await ui.listNodes("dataset:mine/sales", "dai", null)).toMatchObject({ nodes: [
      { id: "table:mine/sales/daily", kind: "table", subtitle: "View", view: true, path: [{ id: "project:mine" }, { id: "dataset:mine/sales" }] },
    ] });
    // A table's friendly name is shown and searched, as before the picker.
    expect(await ui.listNodes("dataset:mine/sales", "customer", null)).toMatchObject({ nodes: [
      { id: "table:mine/sales/orders", subtitle: "Customer purchases", view: undefined },
    ] });
    expect(await ui.listProjects("proj")).toEqual([{ value: "mine", title: "mine", subtitle: "My project" }]);
  });

  it("pages a long listing within the picker's limit", async () => {
    const { ui } = bigQuery();
    const first = await ui.listNodes("dataset:mine/web", "", null);
    expect(first.nodes).toHaveLength(100);
    expect(first.nodes[0]).toMatchObject({ id: "table:mine/web/events_20240000" });
    const second = await ui.listNodes("dataset:mine/web", "", first.nextCursor!);
    expect(second.nodes[0]).toMatchObject({ id: "table:mine/web/events_20240100" });
    const last = await ui.listNodes("dataset:mine/web", "", second.nextCursor!);
    expect(last).toEqual({ nodes: expect.any(Array) });
    expect(last.nodes).toHaveLength(50);
    expect((await ui.listNodes("dataset:mine/web", "events_202400", null)).nextCursor).toBeUndefined();
    await expect(ui.listNodes("dataset:mine/web", "", "later")).rejects.toThrow("Unknown page");
  });

  it("reaches a project the account holds no role in by its ID, a Console link or a reference", async () => {
    const { ui, calls } = bigQuery();
    // Ahead of a listed project whose name merely contains the ID typed.
    expect(await ui.listNodes("bigquery", "theirs", null)).toEqual({ nodes: [
      { id: "project:theirs", kind: "project", title: "theirs", subtitle: undefined, runsQueries: false },
      { id: "project:theirs-app", kind: "project", title: "theirs-app", subtitle: undefined, runsQueries: true },
    ] });
    expect(calls).toContain("/projects/theirs/datasets");
    expect(await ui.listNodes("project:theirs", "", null)).toMatchObject({ nodes: [{ id: "dataset:theirs/events", runsQueries: false }] });
    const console = "https://console.cloud.google.com/bigquery?project=mine&p=theirs&d=events&page=dataset";
    expect(await ui.listNodes("bigquery", console, null)).toMatchObject({ nodes: [
      { id: "dataset:theirs/events", subtitle: "Shared events", runsQueries: false, path: [{ id: "project:theirs" }] },
    ] });
    expect(await ui.listNodes("dataset:mine/sales", "`theirs.events.clicks`", null)).toMatchObject({ nodes: [
      { id: "table:theirs/events/clicks", kind: "table", runsQueries: false },
    ] });
    // A legacy domain-scoped project ID parses as a URL, but is a reference all the same.
    expect(await ui.listNodes("bigquery", "example.com:legacy.events.clicks", null)).toMatchObject({ nodes: [
      { id: "table:example.com:legacy/events/clicks", subtitle: "Snapshot", view: undefined, runsQueries: false },
    ] });
    expect(await ui.listNodes("bigquery", "https://console.cloud.google.com/bigquery?project=theirs", null)).toMatchObject({ nodes: [
      { id: "project:theirs", runsQueries: false },
    ] });
    expect(await ui.getNode("dataset:theirs/events")).toMatchObject({ title: "events", runsQueries: false });
  });

  it("runs queries in a project BigQuery does not list when it lets the account create jobs there", async () => {
    const { ui, calls } = bigQuery();
    expect(await ui.getNode("project:granted")).toMatchObject({ id: "project:granted", runsQueries: true });
    expect(await ui.listNodes("project:granted", "", null)).toMatchObject({ nodes: [{ id: "dataset:granted/reports", runsQueries: true }] });
    expect(await ui.getNode("dataset:theirs/events")).toMatchObject({ runsQueries: false });
    // Each project BigQuery does not list is asked once; one it lists, never.
    expect(calls.filter(path => path.endsWith("/jobs"))).toEqual(["/projects/granted/jobs", "/projects/theirs/jobs"]);
  });

  it("asks for a query project, without failing the lookup, when a dry run fails for another reason than a refusal", async () => {
    const { ui } = bigQuery();
    expect(await ui.getNode("project:flaky")).toMatchObject({ id: "project:flaky", runsQueries: false });
    expect(await ui.listNodes("project:flaky", "", null)).toMatchObject({ nodes: [{ id: "dataset:flaky/logs", runsQueries: false }] });
  });

  it("asks for a query project once the dry run's deadline passes, even while a token is being refreshed", async () => {
    // The probe's 10-second deadline is taken in hand; every other timeout runs as usual.
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 10_000 ? deadline.signal : timeout(ms));
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const path = decodeURIComponent(new URL(String(input)).pathname.replace("/bigquery/v2", ""));
      if (path === "/projects") return Response.json({ projects: [] });
      if (path === "/projects/expired/datasets") return Response.json({ datasets: [] });
      return Response.json({ error: { code: 401, message: "Expired" } }, { status: 401 });
    }));
    // The dry run's 401 asks for a fresh token, which doesn't come until the test is done.
    const refresh = Promise.withResolvers<GoogleAccessToken>();
    let refreshing = false;
    const ui = new BigQueryConfiguratorUI((opts?: AccessTokenRequest) => {
      if (!opts?.forceRefresh) return Promise.resolve(token("t"));
      refreshing = true;
      return refresh.promise;
    });
    const node = ui.getNode("project:expired");
    await vi.waitFor(() => expect(refreshing).toBe(true));
    deadline.abort(new DOMException("Timed out", "TimeoutError"));
    expect(await node).toMatchObject({ id: "project:expired", runsQueries: false });
    refresh.resolve(token("fresh"));
  });

  it("asks for a query project once the dry run's deadline passes, even while its answer is being read", async () => {
    const deadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => ms === 10_000 ? deadline.signal : timeout(ms));
    let answering = false;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = decodeURIComponent(new URL(String(input)).pathname.replace("/bigquery/v2", ""));
      if (path === "/projects") return Response.json({ projects: [] });
      if (path === "/projects/slow/datasets") return Response.json({ datasets: [] });
      // The dry run's answer begins and then stalls. As a fetch's does, its body fails once the
      // request's signal aborts.
      const signal = init?.signal;
      if (!signal) throw new Error("The dry run was sent with no signal.");
      answering = true;
      const body = new ReadableStream<Uint8Array>({
        start: controller => signal.addEventListener("abort", () => controller.error(signal.reason), { once: true }),
      });
      return new Response(body, { headers: { "Content-Type": "application/json" } });
    }));
    const ui = new BigQueryConfiguratorUI(async () => token("t"));
    const node = ui.getNode("project:slow");
    await vi.waitFor(() => expect(answering).toBe(true));
    deadline.abort(new DOMException("Timed out", "TimeoutError"));
    expect(await node).toMatchObject({ id: "project:slow", runsQueries: false });
  });

  it("fails a lookup when the project list fails, rather than calling what it names unseen, so it can be asked again", async () => {
    let lists = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const path = decodeURIComponent(new URL(String(input)).pathname.replace("/bigquery/v2", ""));
      if (path === "/projects" && ++lists === 1) {
        return Response.json({ error: { code: 400, message: "Invalid page token", errors: [{ reason: "invalid" }] } }, { status: 400 });
      }
      if (path === "/projects") return Response.json({ projects: [] });
      if (path === "/projects/theirs/datasets/events") return Response.json(dataset("theirs", "events"));
      return Response.json({ error: { code: 403, message: "Access Denied", errors: [{ reason: "accessDenied" }] } }, { status: 403 });
    }));
    const ui = new BigQueryConfiguratorUI(async () => token("t"));
    await expect(ui.getNode("dataset:theirs/events")).rejects.toThrow("http=400");
    expect(await ui.getNode("dataset:theirs/events")).toMatchObject({ id: "dataset:theirs/events", runsQueries: false });
  });

  it("answers nothing for what the account cannot see, saying so only for an explicit link", async () => {
    const { ui, calls } = bigQuery();
    expect(await ui.getNode("project:nowhere")).toBeNull();
    expect(await ui.getNode("not an id")).toBeNull();
    expect(await ui.listNodes("bigquery", "nowhere", null)).toEqual({ nodes: [] });
    expect(await ui.listNodes("bigquery", "https://console.cloud.google.com/bigquery?p=nowhere", null))
      .toEqual({ nodes: [], notice: expect.stringContaining("can't see") });
    // A listing's own words, not a project ID, never trigger a lookup.
    expect(await ui.listNodes("project:mine", "nowhere", null)).toEqual({ nodes: [] });
    // A dotted term is tried as a reference, then searched for like any other word.
    expect(await ui.listNodes("project:mine", "sales.v2", null)).toEqual({ nodes: [] });
    expect(await ui.listNodes("project:mine", "v2.0", null)).toMatchObject({ nodes: [{ id: "dataset:mine/web" }] });
    expect(calls.filter(path => path.startsWith("/projects/nowhere"))).toHaveLength(1);
  });

  it("looks up a word typed at the root only once it is long enough to be a project ID", async () => {
    const { ui, calls } = bigQuery();
    for (const prefix of ["th", "thei", "their"]) await ui.listNodes("bigquery", prefix, null);
    expect(calls.filter(path => path !== "/projects")).toEqual([]);
    expect((await ui.listNodes("bigquery", "theirs", null)).nodes[0]).toMatchObject({ id: "project:theirs" });
  });
});

describe("Google Group check", () => {
  const GROUP = "team@example.com";
  const OWNER = "owner@example.com";

  /** Cloud Identity and Gmail for one group whose newest mail is `mail`. */
  function mockGroup(
      { mail, membership, primary = GROUP }: {
        mail: Array<Array<[string, string]>>; membership: "member" | "manager" | "none" | "hidden"; primary?: string;
      }) {
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      let url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") {
        return Response.json({ sub: "owner-subject", email: OWNER, email_verified: true });
      }
      if (url.pathname === "/v1/groups:lookup") return Response.json({ name: "groups/0team" });
      if (url.pathname === "/v1/groups/0team") {
        return Response.json({
          name: "groups/0team", groupKey: { id: primary },
          labels: { "cloudidentity.googleapis.com/groups.discussion_forum": "" },
          createTime: "2020-01-01T00:00:00Z",
        });
      }
      if (url.pathname === "/v1/groups/0team/memberships:lookup") {
        if (membership === "member" || membership === "manager") {
          return Response.json({ name: "groups/0team/memberships/owner" });
        }
        let code = membership === "hidden" ? 403 : 404;
        return Response.json({ error: { code, details: [{ reason: "PERMISSION_DENIED" }] } }, { status: code });
      }
      if (url.pathname === "/v1/groups/0team/memberships/owner") {
        return Response.json({
          name: "groups/0team/memberships/owner",
          roles: [{ name: "MEMBER" }, ...(membership === "manager" ? [{ name: "MANAGER" }] : [])],
        });
      }
      if (url.pathname === "/gmail/v1/users/me/messages") {
        return Response.json({ messages: mail.map((_, n) => ({ id: `a${n}`, threadId: `f${n}` })) });
      }
      let message = /^\/gmail\/v1\/users\/me\/messages\/a(\d+)$/.exec(url.pathname);
      if (message) {
        return Response.json({
          id: `a${message[1]}`, threadId: `f${message[1]}`, labelIds: ["INBOX"], internalDate: "1767225600000",
          payload: { headers: mail[Number(message[1])].map(([name, value]) => ({ name, value })) },
        });
      }
      throw new Error(`Unexpected request: ${url}`);
    }));
  }

  const ui = () => new GoogleGroupConfiguratorUI(async () => token("access-token"), async () => true);
  const check = (outsideSenders = false) => ui().checkGroup(GROUP, outsideSenders);
  const authenticated: Array<[string, string]> = [
    ["Authentication-Results", "mx.google.com; dmarc=pass (p=REJECT) header.from=example.com"],
    ["From", "Bea <bea@example.com>"], ["To", GROUP], ["Subject", "Venue"],
  ];
  /** Authenticated, but from outside the group's domain and never delivered by the group. */
  const outside: Array<[string, string]> = [
    ["Authentication-Results", "mx.google.com; dmarc=pass (p=REJECT) header.from=example.org"],
    ["From", "Dan <dan@example.org>"], ["To", GROUP], ["Subject", "Read this"],
  ];
  const forged: Array<[string, string]> = [["From", "Mallory <mallory@example.org>"], ["To", GROUP]];

  it.for([
    ["mail it can show", [authenticated], "ready"],
    ["no mail yet", [], "empty"],
    ["only mail Google doesn't vouch for", [forged], "unverified"],
    ["only outside mail the group didn't deliver", [outside], "unverified"],
  ] as const)("reports %s", async ([, mail, finding]) => {
    mockGroup({ mail: mail.map(headers => [...headers]), membership: "member" });
    await expect(check()).resolves.toEqual({ mail: finding, membership: "member" });
  });

  it("counts outside mail that names the group for a connection that takes any", async () => {
    mockGroup({ mail: [outside], membership: "member" });
    await expect(check(true)).resolves.toEqual({ mail: "ready", membership: "member" });
    mockGroup({ mail: [forged], membership: "member" });
    await expect(check(true)).resolves.toEqual({ mail: "unverified", membership: "member" });
  });

  it("says so when the group hides its members from the account, whatever its mail", async () => {
    mockGroup({ mail: [authenticated], membership: "hidden" });
    await expect(check()).resolves.toEqual({ mail: "ready", membership: "hidden" });
  });

  describe("listing", () => {
    const FORUM = { "cloudidentity.googleapis.com/groups.discussion_forum": "" };

    function mockGroups(groups: () => Response) {
      let searches = 0;
      vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
        let url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
        if (url.href === "https://www.googleapis.com/oauth2/v3/userinfo") {
          return Response.json({ sub: "owner-subject", email: OWNER, email_verified: true });
        }
        if (url.pathname === "/v1/groups/-/memberships:searchDirectGroups") {
          searches++;
          return groups();
        }
        throw new Error(`Unexpected request: ${url}`);
      }));
      return () => searches;
    }

    it("offers the account's groups by address, searched by name or address, from one lookup", async () => {
      let searches = mockGroups(() => Response.json({ memberships: [
        { group: "groups/0team", groupKey: { id: GROUP }, displayName: "Team", labels: FORUM },
        { group: "groups/0ops", groupKey: { id: "ops@example.com" }, labels: FORUM },
        { group: "groups/0acl", groupKey: { id: "acl@example.com" }, displayName: "Access only", labels: {} },
      ] }));
      let groups = ui();
      await expect(groups.listGroups("")).resolves.toEqual([
        { value: GROUP, title: "Team", subtitle: GROUP },
        { value: "ops@example.com", title: "ops@example.com" },
      ]);
      await expect(groups.listGroups("OPS")).resolves.toEqual([{ value: "ops@example.com", title: "ops@example.com" }]);
      expect(searches()).toBe(1);
    });

    it("says why when Google won't list them, and asks again next time", async () => {
      let searches = mockGroups(() =>
        Response.json({ error: { code: 403, details: [{ reason: "PERMISSION_DENIED" }] } }, { status: 403 }));
      let groups = ui();
      await expect(groups.listGroups("")).rejects.toThrow("Google won't let this account look up its groups.");
      await expect(groups.listGroups("")).rejects.toThrow("Google won't let this account look up its groups.");
      expect(searches()).toBe(2);
    });
  });

  it("says a manager's own lookup can't speak for the group's other members", async () => {
    mockGroup({ mail: [authenticated], membership: "manager" });
    await expect(check()).resolves.toEqual({ mail: "ready", membership: "manager" });
  });

  it("answers an address that is another group's alias with the group's own", async () => {
    mockGroup({ mail: [authenticated], membership: "member", primary: "crew@example.com" });
    await expect(check()).resolves.toEqual({ aliasOf: "crew@example.com" });
  });

  it("says so when the account isn't in the group directly", async () => {
    mockGroup({ mail: [authenticated], membership: "none" });
    await expect(check()).resolves.toEqual({ mail: "ready", membership: "none" });
  });
});
