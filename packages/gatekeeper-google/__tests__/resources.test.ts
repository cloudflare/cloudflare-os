import { describe, expect, it } from "vitest";
import {
  BIGQUERY_RESOURCE, CREATED_FILES_GRANT, DRIVE_WRITES_GRANT, GMAIL_RESOURCE, GOOGLE_CALENDAR_RESOURCE,
  GOOGLE_CHAT_APP_SPACE_RESOURCE, GOOGLE_CHAT_RESOURCE, GOOGLE_CHAT_SPACE_RESOURCE, GOOGLE_CHAT_THREAD_RESOURCE,
  GOOGLE_DOC_RESOURCE, GOOGLE_DRIVE_FILE_RESOURCE, GOOGLE_DRIVE_FOLDER_RESOURCE,
  GOOGLE_DRIVE_RESOURCE, GOOGLE_GROUP_RESOURCE, GOOGLE_SHEETS_RESOURCE, GOOGLE_SLIDES_RESOURCE,
  GOOGLE_TASK_LIST_RESOURCE, GOOGLE_TASKS_RESOURCE,
  GROUP_MAIL_GRANT, IDENTITY_SCOPES,
  LEGACY_GRANTED_RESOURCE_URL_PATTERNS, OFFICE_IMPORT_GRANT, RESOURCE_BY_KIND, RESOURCE_SCOPES,
  SCOPE_DERIVED_RESOURCE_URL_PATTERNS, SHARED_DRIVES_GRANT, SUPPORTED_RESOURCES, creatableKind,
  driveResourceUrl, grantedResourceUrlPatterns, groupResourceUrl, hasDriveResourceGrant, isPrivateGrant,
  nativeFileUrl, parseResourceUrl, supportedResources,
  recordedResourceUrlPatterns, resourceUrlPatternsToOAuthScopes, resourcesCoveredByScopes,
  validateResourceUrlPatterns, withDriveWrites,
} from "../src/resources";
import type { DriveResourceTarget } from "../src/resources";

/** The resources `grant` holds, leaving out the private grants its scopes also cover. */
const grantedResources = (grant: Parameters<typeof grantedResourceUrlPatterns>[0]) =>
  grantedResourceUrlPatterns(grant).filter(pattern => !isPrivateGrant(pattern));

/** The message `parseResourceUrl` rejects `url` with. Fails the test if it accepts it. */
function messageFor(url: string): string {
  try {
    parseResourceUrl(url);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error(`expected ${url} to be rejected`);
}

describe("resource declarations", () => {
  // A urlPattern is permanent identity: it keys admin disable-sets, blueprint typeUrlPatterns and
  // recorded grants, so changing one after deploy orphans every binding that used it.
  it("pins every grantable resource's urlPattern", () => {
    expect(SUPPORTED_RESOURCES.map(r => r.urlPattern)).toEqual([
      "https://mail.google.com/*",
      "https://groups.google.com/a/:domain/g/:name",
      "https://docs.google.com/document/d/:docId/*",
      "https://docs.google.com/spreadsheets/d/:spreadsheetId/*",
      "https://docs.google.com/presentation/d/:presentationId/*",
      "https://calendar.google.com/calendar/:calendarId/*",
      "https://drive.google.com/drive/my-drive",
      "https://drive.google.com/drive/folders/:folderId",
      "https://drive.google.com/file/d/:fileId/view",
      "https://chat.google.com/",
      "https://chat.google.com/:kind(room|dm)/:spaceId",
      "https://chat.google.com/:kind(room|dm)/:spaceId/:threadId{/:messageId}?",
      "https://chat.google.com/app/:kind(room|dm)/:spaceId/:name",
      "https://bigquery.googleapis.com/:projectId/*",
      "https://tasks.google.com/#list/:listId",
      "https://tasks.google.com/#",
    ]);
  });

  it("advertises one batched, read-only Calendar connection for finding times", () => {
    expect(GOOGLE_CALENDAR_RESOURCE.description).toContain(
      "request one connection using " +
      "https://calendar.google.com/calendar/primary/?availability=allVisible&access=read (leave " +
      "out access=read if you will also create the event), then call checkAvailability once with " +
      "up to 50 attendee email addresses. Do not request each attendee's calendar.",
    );
  });

  it("advertises Sheets value, tab, row, column and formatting changes", () => {
    expect(GOOGLE_SHEETS_RESOURCE.description).toBe(
      "Read the values and formatting of a spreadsheet you choose, and change its values, tabs, " +
      "rows, columns, and formatting, with your approval.",
    );
  });

  // Workshop shows each description in full to people, who have no URL to add a parameter to, and
  // prints it to the agent, which learns the parameter nowhere else before it holds a Drive
  // binding. So each says the choice in a person's words first, and the parameter once, as what a
  // connection request adds.
  it("describes Drive's access levels to the user and the agent", () => {
    expect(GOOGLE_DRIVE_RESOURCE.description).toBe(
      "Find files you can open anywhere in Drive, including shared drives, and read Docs, Sheets, " +
      "Slides, PDFs, other files and comments. Connect all of Drive, or just one shared drive, " +
      "folder or file, as read only or as read and write, which also lets agents edit Docs, " +
      "spreadsheets and presentations, comment on files, rename them, change who they are " +
      "shared with and, in all of Drive or a folder, move them, each with your approval; a Doc, " +
      "spreadsheet or presentation connected on its own can be edited, and a Doc commented on, " +
      "with your approval, but none of them moved or shared. A connection request asks for read " +
      "and write by adding ?access=write to the URL.",
    );
    expect(GOOGLE_DOC_RESOURCE.description).toBe("Read, edit and comment on documents you choose.");
    expect(GOOGLE_DRIVE_FOLDER_RESOURCE.description).toBe(
      "Browse a selected folder or shared drive, search its direct children, and read native " +
      "Google Docs, Sheets and Slides, PDFs as text, any other file's content as bytes, and " +
      "comments. A read and write connection also lets agents edit its Docs, spreadsheets and " +
      "presentations, comment on its files, move them within it, rename them or the selected " +
      "folder itself (except the top level of My Drive or a shared drive) and change who they " +
      "are shared with, each with your approval; a connection request asks for one by adding " +
      "?access=write to the URL.",
    );
    expect(GOOGLE_DRIVE_FILE_RESOURCE.description).toBe(
      "Read metadata, comments and, for a native Google Doc, Sheet or Slides presentation, " +
      "content from one Drive file, its text when it is a PDF, or otherwise its content as " +
      "bytes. A read and write connection also lets agents edit the file when it is a Doc, " +
      "spreadsheet or presentation, comment on it, rename it and change who it is shared with, " +
      "each with your approval; a connection request asks for one by adding ?access=write to " +
      "the URL.",
    );

    for (let { description } of [
      GOOGLE_DRIVE_RESOURCE, GOOGLE_DRIVE_FOLDER_RESOURCE, GOOGLE_DRIVE_FILE_RESOURCE,
    ]) {
      expect(description.split("?access=write")).toHaveLength(2);
      let request = description.indexOf("connection request");
      expect(request).toBeGreaterThan(-1);
      expect(description.indexOf("?access=write")).toBeGreaterThan(request);
      let inAPersonsWords = description.slice(0, request);
      expect(inAPersonsWords).toContain("read and write");
      expect(inAPersonsWords).not.toContain("?");
    }
  });

  it("has a distinct pattern per resource", () => {
    let patterns = SUPPORTED_RESOURCES.map(r => r.urlPattern);
    expect(new Set(patterns).size).toBe(patterns.length);
  });

  // Adding an entry short-circuits ensureResources, so a legacy account would be treated as
  // already holding a grant it never made and would never be re-prompted for consent.
  it("keeps the legacy granted set frozen at Gmail, Doc and BigQuery", () => {
    expect(LEGACY_GRANTED_RESOURCE_URL_PATTERNS).toEqual([
      GMAIL_RESOURCE.urlPattern,
      GOOGLE_DOC_RESOURCE.urlPattern,
      BIGQUERY_RESOURCE.urlPattern,
    ]);
  });

  // Inference cannot tell a resource the user chose from one that merely shares a scope with it,
  // so it is confined to the resources that predate recorded grants. Adding an entry hands every
  // account holding that scope a grant it never made.
  it("keeps the scope-derived set frozen at the resources that predate recording", () => {
    expect(SCOPE_DERIVED_RESOURCE_URL_PATTERNS).toEqual([
      GMAIL_RESOURCE.urlPattern,
      GOOGLE_DOC_RESOURCE.urlPattern,
      GOOGLE_SHEETS_RESOURCE.urlPattern,
      GOOGLE_CALENDAR_RESOURCE.urlPattern,
      BIGQUERY_RESOURCE.urlPattern,
    ]);
  });

  it("maps every parse kind to a declared resource", () => {
    for (let resource of Object.values(RESOURCE_BY_KIND)) {
      expect(SUPPORTED_RESOURCES).toContain(resource);
    }
    expect(new Set(Object.values(RESOURCE_BY_KIND)).size).toBe(SUPPORTED_RESOURCES.length);
  });

  // Merging to main deploys the gatekeeper to production, which has no Chat app: there the Chat bot
  // must be offered nowhere, so nobody can connect one.
  it("offers the Chat bot only where the deployment has configured the Chat app", () => {
    expect(supportedResources(false)).toEqual(
      SUPPORTED_RESOURCES.filter(resource => resource.id !== "chat-app-space"));
    expect(supportedResources(false).map(resource => resource.id)).not.toContain("chat-app-space");
    expect(supportedResources(true)).toContain(GOOGLE_CHAT_APP_SPACE_RESOURCE);
    expect(supportedResources(true)).toEqual(SUPPORTED_RESOURCES);
  });

  // The gatekeeper is deliberately a user-authenticated Chat client: `chat.bot` and the
  // `chat.app.*` family would make it post as a configured Chat app instead of as the person,
  // `chat.admin.*` would reach conversations the connected user cannot open, and `chat.import`
  // and `chat.delete` are destructive surfaces the session never exposes. Memberships are
  // read-only because the session offers no way to change them, and the account may create
  // conversations but not reconfigure them, so it never holds the full `chat.spaces`.
  it("requests only user-authentication Chat scopes, with account-only extras", () => {
    const conversation = [
      "https://www.googleapis.com/auth/chat.spaces.readonly",
      "https://www.googleapis.com/auth/chat.messages",
      "https://www.googleapis.com/auth/chat.memberships.readonly",
    ];
    const accountOnly = [
      "https://www.googleapis.com/auth/chat.users.readstate.readonly",
      "https://www.googleapis.com/auth/chat.spaces.create",
      "https://www.googleapis.com/auth/directory.readonly",
    ];
    for (const [resource, expected] of [
      [GOOGLE_CHAT_RESOURCE, [...conversation, ...accountOnly]],
      [GOOGLE_CHAT_SPACE_RESOURCE, conversation],
      [GOOGLE_CHAT_THREAD_RESOURCE, conversation],
      // The Chat app's own credentials are the deployment's, never part of a person's grant.
      [GOOGLE_CHAT_APP_SPACE_RESOURCE, conversation],
    ] as const) {
      const scopes = RESOURCE_SCOPES.find(entry => entry.resource === resource)!.scopes;
      expect(scopes).toEqual(expected);
      for (const forbidden of ["chat.bot", "chat.app.", "chat.admin.", "chat.import", "chat.delete"]) {
        expect(scopes.some(scope => scope.includes(forbidden))).toBe(false);
      }
    }
    const chatPatterns = [GOOGLE_CHAT_RESOURCE, GOOGLE_CHAT_SPACE_RESOURCE, GOOGLE_CHAT_THREAD_RESOURCE]
      .map(resource => resource.urlPattern);
    expect(resourcesCoveredByScopes(chatPatterns, conversation))
      .toEqual([GOOGLE_CHAT_SPACE_RESOURCE.urlPattern, GOOGLE_CHAT_THREAD_RESOURCE.urlPattern]);
  });

  it("matches the natural folder URL only to the folder resource", () => {
    let folderUrl = "https://drive.google.com/drive/folders/FOLDER123";
    for (let resource of SUPPORTED_RESOURCES) {
      let matches = new URLPattern(resource.urlPattern).test(folderUrl);
      expect(matches).toBe(resource === GOOGLE_DRIVE_FOLDER_RESOURCE);
    }
  });
});

describe("resourceUrlPatternsToOAuthScopes", () => {
  it("always includes the identity scopes", () => {
    expect(resourceUrlPatternsToOAuthScopes([])).toEqual(IDENTITY_SCOPES);
  });

  it("requires callers to make the full resource set explicit", () => {
    let allPatterns = SUPPORTED_RESOURCES.map(resource => resource.urlPattern);
    expect(resourceUrlPatternsToOAuthScopes(allPatterns).length)
      .toBeGreaterThan(resourceUrlPatternsToOAuthScopes([]).length);
  });

  it("returns exactly the requested resource's scopes plus identity", () => {
    expect(resourceUrlPatternsToOAuthScopes([BIGQUERY_RESOURCE.urlPattern])).toEqual([
      ...IDENTITY_SCOPES,
      "https://www.googleapis.com/auth/bigquery",
    ]);
  });

  // Pins every permanent scope each Drive resource needs: drive.readonly, so a PDF's content can be
  // downloaded, and never full drive.
  it.each([
    [GOOGLE_DRIVE_RESOURCE, [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/documents.readonly",
      "https://www.googleapis.com/auth/spreadsheets.readonly",
      "https://www.googleapis.com/auth/presentations.readonly",
    ]],
    [GOOGLE_DRIVE_FOLDER_RESOURCE, [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/documents.readonly",
      "https://www.googleapis.com/auth/spreadsheets.readonly",
      "https://www.googleapis.com/auth/presentations.readonly",
    ]],
    [GOOGLE_DRIVE_FILE_RESOURCE, [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/documents.readonly",
      "https://www.googleapis.com/auth/spreadsheets.readonly",
      "https://www.googleapis.com/auth/presentations.readonly",
    ]],
  ] as const)("pins the permanent scopes for $urlPattern", (resource, scopes) => {
    expect(resourceUrlPatternsToOAuthScopes([resource.urlPattern])).toEqual([
      ...IDENTITY_SCOPES, ...scopes,
    ]);
  });

  it("asks a directly bound spreadsheet for the Sheets write scope", () => {
    expect(resourceUrlPatternsToOAuthScopes([GOOGLE_SHEETS_RESOURCE.urlPattern])).toEqual([
      ...IDENTITY_SCOPES,
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/drive.metadata.readonly",
    ]);
  });

  // A direct Sheets binding writes, so a connection holding only spreadsheets.readonly must read
  // as ungranted, and the Workshop prompts for the wider scope, while a reconnect still asks for
  // the resource it recorded.
  it("re-prompts a direct Sheets grant that holds only spreadsheets.readonly", () => {
    const grant = {
      resourceUrlPatterns: [GOOGLE_SHEETS_RESOURCE.urlPattern],
      oauthScopes: [
        ...IDENTITY_SCOPES,
        "https://www.googleapis.com/auth/spreadsheets.readonly",
        "https://www.googleapis.com/auth/drive.metadata.readonly",
      ],
    };
    expect(grantedResourceUrlPatterns(grant)).toEqual([]);
    expect(recordedResourceUrlPatterns(grant)).toEqual([GOOGLE_SHEETS_RESOURCE.urlPattern]);
  });

  // Drive resources only read spreadsheets, so the direct Sheets binding's wider scope covers them.
  it("covers a Drive resource's spreadsheets.readonly with a spreadsheets grant", () => {
    expect(resourcesCoveredByScopes([GOOGLE_DRIVE_FILE_RESOURCE.urlPattern], [
      ...IDENTITY_SCOPES,
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/documents.readonly",
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/presentations.readonly",
    ])).toEqual([GOOGLE_DRIVE_FILE_RESOURCE.urlPattern]);
  });

  it("requires account and file grants to expand beyond metadata-only consent", () => {
    const drivePatterns = [
      GOOGLE_DRIVE_RESOURCE.urlPattern,
      GOOGLE_DRIVE_FILE_RESOURCE.urlPattern,
    ];
    const granted = resourcesCoveredByScopes(drivePatterns, [
      ...IDENTITY_SCOPES,
      "https://www.googleapis.com/auth/drive.metadata.readonly",
    ]);
    expect(granted).toEqual([]);
  });

  // Drive-native Slides added presentations.readonly to every Drive resource. A connection made
  // before it must read as ungranted, so the Workshop prompts for it, while a reconnect still asks
  // for the resource it recorded.
  it("re-prompts a Drive grant made before Drive resources read Slides", () => {
    const grant = {
      resourceUrlPatterns: [GOOGLE_DRIVE_FOLDER_RESOURCE.urlPattern],
      oauthScopes: [
        ...IDENTITY_SCOPES,
        "https://www.googleapis.com/auth/drive.metadata.readonly",
        "https://www.googleapis.com/auth/documents.readonly",
        "https://www.googleapis.com/auth/spreadsheets.readonly",
      ],
    };
    expect(grantedResourceUrlPatterns(grant)).toEqual([]);
    expect(recordedResourceUrlPatterns(grant)).toEqual([GOOGLE_DRIVE_FOLDER_RESOURCE.urlPattern]);
  });

  // `freeBusy.query` accepts only `calendar`, `calendar.readonly`, `calendar.freebusy` and
  // `calendar.events.freebusy`. With `calendar.events` alone Google answers 403
  // ACCESS_TOKEN_SCOPE_INSUFFICIENT, which failed every checkAvailability and every all-visible
  // observer check.
  it("asks a Calendar connection for a scope free/busy accepts", () => {
    expect(resourceUrlPatternsToOAuthScopes([GOOGLE_CALENDAR_RESOURCE.urlPattern])).toEqual([
      ...IDENTITY_SCOPES,
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      "https://www.googleapis.com/auth/calendar.events",
      "https://www.googleapis.com/auth/calendar.events.freebusy",
    ]);
  });

  it("re-prompts a Calendar grant made before availability had its own scope", () => {
    const grant = {
      resourceUrlPatterns: [GOOGLE_CALENDAR_RESOURCE.urlPattern],
      oauthScopes: [
        ...IDENTITY_SCOPES,
        "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
        "https://www.googleapis.com/auth/calendar.events",
      ],
    };
    expect(grantedResourceUrlPatterns(grant)).toEqual([]);
    expect(recordedResourceUrlPatterns(grant)).toEqual([GOOGLE_CALENDAR_RESOURCE.urlPattern]);
  });

  // Free/busy already worked for an account holding a whole-calendar scope, so it keeps its grant.
  it("covers Calendar free/busy with a whole-calendar grant", () => {
    for (const wider of [
      "https://www.googleapis.com/auth/calendar",
      "https://www.googleapis.com/auth/calendar.readonly",
    ]) {
      expect(resourcesCoveredByScopes([GOOGLE_CALENDAR_RESOURCE.urlPattern], [
        "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
        "https://www.googleapis.com/auth/calendar.events",
        wider,
      ])).toEqual([GOOGLE_CALENDAR_RESOURCE.urlPattern]);
    }
  });

  it("deduplicates scopes shared between resources", () => {
    let scopes = resourceUrlPatternsToOAuthScopes(
      [GOOGLE_DOC_RESOURCE.urlPattern, GOOGLE_SHEETS_RESOURCE.urlPattern]);
    expect(scopes).toContain("https://www.googleapis.com/auth/drive.metadata.readonly");
    expect(new Set(scopes).size).toBe(scopes.length);
  });

  it("rejects an unknown pattern rather than silently ignoring it", () => {
    expect(() => resourceUrlPatternsToOAuthScopes(["https://drive.google.com/*"]))
      .toThrow(/Unknown grantable resource/);
  });
});

describe("resourcesCoveredByScopes", () => {
  let allPatterns = SUPPORTED_RESOURCES.map(r => r.urlPattern);

  it("round-trips every resource through its own scopes", () => {
    for (let { resource } of RESOURCE_SCOPES) {
      let scopes = resourceUrlPatternsToOAuthScopes([resource.urlPattern]);
      expect(resourcesCoveredByScopes(allPatterns, scopes)).toContain(resource.urlPattern);
    }
  });

  it("round-trips the full grant", () => {
    expect(resourcesCoveredByScopes(allPatterns, resourceUrlPatternsToOAuthScopes(allPatterns)))
      .toEqual(allPatterns);
  });

  it("reports nothing for identity scopes alone", () => {
    expect(resourcesCoveredByScopes(allPatterns, IDENTITY_SCOPES)).toEqual([]);
  });

  // Recording a wider grant than was actually made makes ensureResources short-circuit into a
  // binding that 403s, with no way to re-prompt.
  it("fails closed on a partial grant", () => {
    let calendar = RESOURCE_SCOPES.find(e => e.resource === GOOGLE_CALENDAR_RESOURCE)!;
    expect(calendar.scopes.length).toBeGreaterThan(1);
    expect(resourcesCoveredByScopes(allPatterns, calendar.scopes.slice(0, 1)))
      .not.toContain(GOOGLE_CALENDAR_RESOURCE.urlPattern);
  });

  it("ignores unrelated scopes", () => {
    expect(resourcesCoveredByScopes(allPatterns, ["https://www.googleapis.com/auth/youtube.readonly"]))
      .toEqual([]);
  });

  it("covers a Google Group with the read-write groups scope", () => {
    expect(resourcesCoveredByScopes([GOOGLE_GROUP_RESOURCE.urlPattern],
        ["https://www.googleapis.com/auth/cloud-identity.groups"]))
      .toEqual([GOOGLE_GROUP_RESOURCE.urlPattern]);
  });

  // The whole point of recording the consented set: a resource the user never chose stays out
  // even when the scopes they did consent to happen to cover it.
  it("reports only the resources that were actually consented to", () => {
    let docsOnly = resourceUrlPatternsToOAuthScopes([GOOGLE_DOC_RESOURCE.urlPattern]);
    expect(resourcesCoveredByScopes([GOOGLE_DOC_RESOURCE.urlPattern], docsOnly))
      .toEqual([GOOGLE_DOC_RESOURCE.urlPattern]);
  });

  // The Docs and Sheets pickers request drive.metadata.readonly, which is the entire scope set of
  // the whole-account and single-file Drive resources. Inferring from scopes therefore reported a
  // Drive grant for every Docs user, and ensureResources skipped the consent screen for a binding
  // that could enumerate the account's whole Drive.
  it("never infers a Drive grant from the Docs or Sheets picker scope", () => {
    for (let picker of [GOOGLE_DOC_RESOURCE, GOOGLE_SHEETS_RESOURCE]) {
      let scopes = resourceUrlPatternsToOAuthScopes([picker.urlPattern]);
      expect(scopes).toContain("https://www.googleapis.com/auth/drive.metadata.readonly");
      expect(resourcesCoveredByScopes(SCOPE_DERIVED_RESOURCE_URL_PATTERNS, scopes))
        .toEqual([picker.urlPattern]);
      expect(hasDriveResourceGrant(resourcesCoveredByScopes(
        SCOPE_DERIVED_RESOURCE_URL_PATTERNS, scopes))).toBe(false);
    }
  });

  it("uses wider Drive scopes only for explicitly requested resources", () => {
    const folderIntent = [GOOGLE_DRIVE_FOLDER_RESOURCE.urlPattern];
    for (const scope of [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive",
    ]) {
      expect(resourcesCoveredByScopes(folderIntent, [scope]))
        .toEqual(folderIntent);
      expect(resourcesCoveredByScopes([GOOGLE_DOC_RESOURCE.urlPattern], [scope]))
        .toEqual([]);
      expect(resourcesCoveredByScopes([GOOGLE_DOC_RESOURCE.urlPattern], [
        scope,
        "https://www.googleapis.com/auth/documents.readonly",
      ])).toEqual([]);
    }

    // Full metadata access plus the read-write editor scopes still cannot read a file's content.
    expect(resourcesCoveredByScopes(folderIntent, [
      "https://www.googleapis.com/auth/drive.metadata",
      "https://www.googleapis.com/auth/documents",
      "https://www.googleapis.com/auth/spreadsheets",
      "https://www.googleapis.com/auth/presentations",
    ])).toEqual([]);
    // Sheets needs the read-write `spreadsheets` scope, which only `drive` subsumes.
    expect(resourcesCoveredByScopes(
      [GOOGLE_DOC_RESOURCE.urlPattern, GOOGLE_SHEETS_RESOURCE.urlPattern],
      ["https://www.googleapis.com/auth/drive.readonly"],
    )).toEqual([]);
  });
});

describe("creatable resources", () => {
  it("creates exactly Docs, Sheets, Slides and Drive folders", () => {
    expect(creatableKind(GOOGLE_DOC_RESOURCE.urlPattern)).toBe("doc");
    expect(creatableKind(GOOGLE_SHEETS_RESOURCE.urlPattern)).toBe("sheets");
    expect(creatableKind(GOOGLE_SLIDES_RESOURCE.urlPattern)).toBe("slides");
    expect(creatableKind(GOOGLE_DRIVE_FOLDER_RESOURCE.urlPattern)).toBe("driveFolder");
    expect(SUPPORTED_RESOURCES.filter(resource => resource.creatable)).toEqual([
      GOOGLE_DOC_RESOURCE, GOOGLE_SHEETS_RESOURCE, GOOGLE_SLIDES_RESOURCE, GOOGLE_DRIVE_FOLDER_RESOURCE,
    ]);
    for (let pattern of [GMAIL_RESOURCE.urlPattern, GOOGLE_DRIVE_FILE_RESOURCE.urlPattern, "nonsense"]) {
      expect(() => creatableKind(pattern)).toThrow(
        "Google can create only these resource types: " +
        "Google Doc (https://docs.google.com/document/d/:docId/*), " +
        "Google Spreadsheet (https://docs.google.com/spreadsheets/d/:spreadsheetId/*), " +
        "Google Slides Presentation (https://docs.google.com/presentation/d/:presentationId/*), " +
        "Google Drive Folder (https://drive.google.com/drive/folders/:folderId).");
    }
  });

  // A created file's URL becomes its binding's resource URL, so it must parse back to the same
  // file; a file not yet created gets one that cannot be bound at all.
  it.each([
    ["doc", { kind: "doc", documentId: "abc" }],
    ["sheets", { kind: "sheets", spreadsheetId: "abc" }],
    ["slides", { kind: "slides", presentationId: "abc" }],
    ["driveFolder", { kind: "driveFolder", folderId: "abc" }],
  ] as const)("round-trips a created %s's URL", (kind, target) => {
    expect(parseResourceUrl(nativeFileUrl(kind, "abc"))).toEqual(target);
    expect(() => parseResourceUrl(nativeFileUrl(kind))).toThrow();
  });
});

describe("hasDriveResourceGrant", () => {
  it("accepts each explicit Drive resource and rejects historical non-Drive grants", () => {
    for (let resource of [
      GOOGLE_DRIVE_RESOURCE, GOOGLE_DRIVE_FOLDER_RESOURCE, GOOGLE_DRIVE_FILE_RESOURCE,
    ]) {
      expect(hasDriveResourceGrant([resource.urlPattern])).toBe(true);
    }
    expect(hasDriveResourceGrant([])).toBe(false);
    expect(hasDriveResourceGrant([GOOGLE_DOC_RESOURCE.urlPattern, GOOGLE_SHEETS_RESOURCE.urlPattern]))
      .toBe(false);
    expect(hasDriveResourceGrant(LEGACY_GRANTED_RESOURCE_URL_PATTERNS)).toBe(false);
  });
});

describe("validateResourceUrlPatterns", () => {
  it("accepts an empty or complete explicit set", () => {
    expect(() => validateResourceUrlPatterns([])).not.toThrow();
    expect(() => validateResourceUrlPatterns(SUPPORTED_RESOURCES.map(r => r.urlPattern)))
      .not.toThrow();
  });

  it("names each unknown pattern", () => {
    expect(() => validateResourceUrlPatterns(["https://a.example/", "https://b.example/"]))
      .toThrow(/https:\/\/a\.example\/, https:\/\/b\.example\//);
  });
});

describe("parseResourceUrl", () => {
  describe("Google Groups", () => {
    it("reads a Workspace group's page as the group's address, lowercase", () => {
      expect(parseResourceUrl("https://groups.google.com/a/Example.com/g/Team-Launch"))
        .toEqual({ kind: "group", groupAddress: "team-launch@example.com" });
      expect(parseResourceUrl("https://groups.google.com/a/example.com/g/o%27brien%2Bteam/"))
        .toEqual({ kind: "group", groupAddress: "o'brien+team@example.com" });
    });

    it("refuses a name that isn't one plain address", () => {
      expect(() => parseResourceUrl("https://groups.google.com/a/example.com/g/a%2Cb"))
        .toThrow("Expected one lowercase email address.");
    });

    it("reads ?senders=anyone as a group that takes outside mail, and nothing else in a query", () => {
      const url = "https://groups.google.com/a/example.com/g/team?senders=anyone";
      expect(parseResourceUrl(url)).toEqual({ kind: "group", groupAddress: "team@example.com", outsideSenders: true });
      expect(groupResourceUrl("team@example.com", true)).toBe(url);
      for (const query of ["?senders=", "?senders=everyone", "?senders=anyone&x=1", "?x=1&senders=anyone", "?Senders=anyone"]) {
        expect(() => parseResourceUrl(`https://groups.google.com/a/example.com/g/team${query}`), query)
          .toThrow("takes no query string but ?senders=anyone");
      }
    });

    it("refuses a second spelling of the same group", () => {
      expect(() => parseResourceUrl("https://groups.google.com/a/example.com/g/team?x=1"))
        .toThrow("takes no query string but ?senders=anyone, and no fragment");
      expect(() => parseResourceUrl("https://groups.google.com/a/example.com/g/team#members"))
        .toThrow("takes no query string but ?senders=anyone, and no fragment");
    });

    it("explains that a consumer group can't be connected", () => {
      expect(() => parseResourceUrl("https://groups.google.com/g/team"))
        .toThrow("Only Workspace groups");
    });

    it("writes the URL it reads", () => {
      expect(parseResourceUrl(groupResourceUrl("o'brien+team@example.com")))
        .toEqual({ kind: "group", groupAddress: "o'brien+team@example.com" });
    });
  });

  describe("unsupported URLs", () => {
    // Regression: Gmail used to be the fallback branch, so any unrecognised Google URL minted a
    // full mailbox binding. The caller derives the resource -- and hence the admin disable check
    // and the recorded typeUrlPattern -- from what this returns.
    it.each([
      "https://drive.google.com/drive/folders/",
      "https://drive.google.com/file/d/abc",
      "https://groups.google.com/",
      "https://groups.google.com/a/example.com/g/team/members",
      "https://mail.google.com.evil.example/",
      "https://example.com/",
    ])("rejects %s instead of falling back to Gmail", url => {
      expect(() => parseResourceUrl(url)).toThrow(/Unsupported Google/);
    });

    it("rejects a docs.google.com path that is not a doc, sheet or presentation", () => {
      expect(() => parseResourceUrl("https://docs.google.com/forms/d/abc/edit"))
        .toThrow(/Unsupported Google Docs resource URL/);
    });

    it("rejects a calendar.google.com path outside /calendar/", () => {
      expect(() => parseResourceUrl("https://calendar.google.com/other/abc"))
        .toThrow(/Unsupported Google Calendar resource URL/);
    });

    it("rejects a non-https URL", () => {
      expect(() => parseResourceUrl("http://mail.google.com/")).toThrow(/must use https/);
    });

    it("rejects a string that is not a URL", () => {
      expect(() => parseResourceUrl("mail.google.com")).toThrow(/Not a valid resource URL/);
    });

    // These errors reach the Workshop UI and are logged by their catchers, so the parts of a
    // caller-supplied URL that carry content or credentials must not ride along.
    describe("error messages", () => {

      it("omits the fragment, which for Gmail is a search query", () => {
        let message = messageFor(
          "https://docs.google.com/forms/d/abc/edit#search/acquisition+target");
        expect(message).not.toContain("acquisition");
        expect(message).toContain("docs.google.com/forms/d/abc/edit");
      });

      it("omits query parameters", () => {
        expect(messageFor("https://calendar.google.com/other?token=sekrit"))
          .not.toContain("sekrit");
      });

      it("omits credentials embedded in the authority", () => {
        let message = messageFor("https://user:hunter2@docs.google.com/forms/d/abc");
        expect(message).not.toContain("hunter2");
        expect(message).not.toContain("user");
      });

      it("quotes back nothing at all from an unparseable string", () => {
        expect(messageFor("not a url at all sekrit")).toBe("Not a valid resource URL.");
      });

      it("names only the host for an unsupported one", () => {
        expect(messageFor("https://keep.google.com/u/0/?invite=sekrit"))
          .toBe("Unsupported Google resource URL host: keep.google.com");
      });

      it("names only the scheme for a non-https URL", () => {
        expect(messageFor("http://mail.google.com/#search/sekrit"))
          .toBe("Google resource URLs must use https, not http:");
      });
    });
  });

  describe("gmail", () => {
    it("treats a bare mailbox and #inbox as unscoped", () => {
      expect(parseResourceUrl("https://mail.google.com/")).toEqual({ kind: "gmail" });
      expect(parseResourceUrl("https://mail.google.com/#inbox")).toEqual({ kind: "gmail" });
    });

    it("decodes a search scope, normalizing Gmail's + for space", () => {
      expect(parseResourceUrl("https://mail.google.com/#search/from%3Aa%40b.com+urgent"))
        .toEqual({ kind: "gmail", searchQuery: "from:a@b.com urgent" });
    });

    it("decodes a label scope and keeps it opaque", () => {
      expect(parseResourceUrl("https://mail.google.com/#label/Team%2FAlerts"))
        .toEqual({ kind: "gmail", labelName: "Team/Alerts" });
    });

    // A label is resolved to an ID at session start, so a name that looks like search syntax must
    // survive parsing intact rather than being validated as a query.
    it("does not apply query validation to a label name", () => {
      expect(parseResourceUrl("https://mail.google.com/#label/a(b"))
        .toEqual({ kind: "gmail", labelName: "a(b" });
    });

    it("rejects a search scope with unbalanced grouping", () => {
      expect(() => parseResourceUrl("https://mail.google.com/#search/%28a"))
        .toThrow(/unterminated grouping/);
    });

    it.each([
      "https://mail.google.com/#search/",
      "https://mail.google.com/#search/+++",
    ])("rejects an empty search scope: %s", url => {
      expect(() => parseResourceUrl(url)).toThrow(/must not be empty/);
    });

    it("rejects an empty label", () => {
      expect(() => parseResourceUrl("https://mail.google.com/#label/")).toThrow(/label name/);
    });

    it("rejects an unrecognised view", () => {
      expect(() => parseResourceUrl("https://mail.google.com/#sent"))
        .toThrow(/Unsupported Gmail view/);
    });
  });

  describe("docs, sheets and slides", () => {
    it("extracts a document ID, ignoring trailing path", () => {
      expect(parseResourceUrl("https://docs.google.com/document/d/DOC123/edit?usp=sharing"))
        .toEqual({ kind: "doc", documentId: "DOC123" });
    });

    it("extracts a spreadsheet ID", () => {
      expect(parseResourceUrl("https://docs.google.com/spreadsheets/d/SHEET123/edit#gid=0"))
        .toEqual({ kind: "sheets", spreadsheetId: "SHEET123" });
    });

    it("extracts a presentation ID", () => {
      expect(parseResourceUrl("https://docs.google.com/presentation/d/DECK123/edit#slide=id.p"))
        .toEqual({ kind: "slides", presentationId: "DECK123" });
    });

    it.each([
      ["document", "https://docs.google.com/document/d/"],
      ["spreadsheet", "https://docs.google.com/spreadsheets/d/"],
      ["presentation", "https://docs.google.com/presentation/d/"],
    ])("rejects a %s URL with no ID", (_name, url) => {
      expect(() => parseResourceUrl(url)).toThrow(/no .* ID found/);
    });
  });

  describe("calendar", () => {
    it("decodes the calendar ID and defaults to the narrow availability mode", () => {
      expect(parseResourceUrl("https://calendar.google.com/calendar/a%40b.com"))
        .toEqual({ kind: "calendar", calendarId: "a@b.com", availabilityMode: "thisCalendar", readOnly: false });
    });

    // Every Calendar URL made before connections could be read-only asks for changes.
    it("keeps a connection to reading only on access=read", () => {
      expect(parseResourceUrl("https://calendar.google.com/calendar/c1?access=read"))
        .toMatchObject({ readOnly: true });
      expect(parseResourceUrl("https://calendar.google.com/calendar/c1?access=write"))
        .toMatchObject({ readOnly: false });
    });

    // A guess either way could give a connection the wrong access.
    it.each(["?access=READ", "?access=readonly", "?access=", "?access=write&access=read", "?access=read&access=read"])(
      "refuses an access it can't read for certain (%s)", query => {
        expect(() => parseResourceUrl(`https://calendar.google.com/calendar/c1${query}`))
          .toThrow('A Google Calendar URL\'s access must be "read" or "write", given at most once.');
      });

    it("opts into allVisible only on the exact query value", () => {
      expect(parseResourceUrl("https://calendar.google.com/calendar/c1?availability=allVisible"))
        .toMatchObject({ availabilityMode: "allVisible" });
      expect(parseResourceUrl("https://calendar.google.com/calendar/c1?availability=yes"))
        .toMatchObject({ availabilityMode: "thisCalendar" });
    });

    // "primary" resolves per account, so a binding using it would not name a stable calendar.
    it("rejects the account-relative primary alias", () => {
      expect(() => parseResourceUrl("https://calendar.google.com/calendar/primary"))
        .toThrow(/stable calendar ID/);
    });

    it("rejects a missing calendar ID", () => {
      expect(() => parseResourceUrl("https://calendar.google.com/calendar/"))
        .toThrow(/no calendar ID found/);
    });
  });

  describe("Drive", () => {
    it.each([
      ["account", "https://drive.google.com/drive/my-drive", { kind: "driveAccount" }],
      ["folder", "https://drive.google.com/drive/folders/FOLDER123",
        { kind: "driveFolder", folderId: "FOLDER123" }],
      ["file", "https://drive.google.com/file/d/FILE123/view",
        { kind: "driveFile", fileId: "FILE123" }],
    ] as const)("scopes to one %s", (_name, url, expected) => {
      expect(parseResourceUrl(url)).toEqual(expected);
    });

    it("rejects a folder route with no ID", () => {
      expect(() => parseResourceUrl("https://drive.google.com/drive/folders/"))
        .toThrow(/Unsupported Google Drive resource URL/);
    });

    it("decodes a folder ID that needed escaping", () => {
      expect(parseResourceUrl("https://drive.google.com/drive/folders/a%20b"))
        .toEqual({ kind: "driveFolder", folderId: "a b" });
    });

    it("rejects paths outside the permanent Drive grammar", () => {
      expect(() => parseResourceUrl("https://drive.google.com/drive/u/0/my-drive"))
        .toThrow(/Unsupported Google Drive resource URL/);
    });
  });

  describe("Google Chat", () => {
    it.each([
      ["the whole account", "https://chat.google.com/", { kind: "chatAccount" }],
      ["the whole account with no trailing slash", "https://chat.google.com", { kind: "chatAccount" }],
      ["one conversation", "https://chat.google.com/room/AAAA1234",
        { kind: "chatSpace", spaceId: "AAAA1234" }],
      ["one conversation with a trailing slash", "https://chat.google.com/room/AAAA1234/",
        { kind: "chatSpace", spaceId: "AAAA1234" }],
      ["one thread", "https://chat.google.com/room/AAAA1234/TTT",
        { kind: "chatThread", spaceId: "AAAA1234", threadId: "TTT" }],
      ["one thread with a trailing slash", "https://chat.google.com/room/AAAA1234/TTT/",
        { kind: "chatThread", spaceId: "AAAA1234", threadId: "TTT" }],
      // Chat's own links add a `cls` view parameter, which names no resource.
      ["one conversation from a link Chat gave out", "https://chat.google.com/room/AAAA1234?cls=7",
        { kind: "chatSpace", spaceId: "AAAA1234" }],
      ["one thread from a link Chat gave out", "https://chat.google.com/room/AAAA1234/TTT?cls=10",
        { kind: "chatThread", spaceId: "AAAA1234", threadId: "TTT" }],
      ["one thread from a message's link", "https://chat.google.com/room/AAAA1234/TTT/MMM?cls=10",
        { kind: "chatThread", spaceId: "AAAA1234", threadId: "TTT" }],
      // Chat links to a direct message under /dm/ rather than /room/.
      ["one direct message", "https://chat.google.com/dm/AAAA1234?cls=7",
        { kind: "chatSpace", spaceId: "AAAA1234" }],
      ["one thread from a direct message's link", "https://chat.google.com/dm/AAAA1234/TTT/MMM?cls=10",
        { kind: "chatThread", spaceId: "AAAA1234", threadId: "TTT" }],
      ["the Chat app in one conversation", "https://chat.google.com/app/room/AAAA1234/Deploy%20Status",
        { kind: "chatAppSpace", spaceId: "AAAA1234", displayName: "Deploy Status" }],
      ["the Chat app in a direct message", "https://chat.google.com/app/dm/AAAA1234/Ping-Bot-2/",
        { kind: "chatAppSpace", spaceId: "AAAA1234", displayName: "Ping-Bot-2" }],
      ["the Chat app for its owner alone", "https://chat.google.com/app/room/AAAA1234/Bot?askers=",
        { kind: "chatAppSpace", spaceId: "AAAA1234", displayName: "Bot", allowedAskers: [] }],
      ["the Chat app for its owner and two people, sorted and once each",
        "https://chat.google.com/app/room/AAAA1234/Bot?askers=222,111,222&cls=1",
        { kind: "chatAppSpace", spaceId: "AAAA1234", displayName: "Bot", allowedAskers: ["users/111", "users/222"] }],
    ] as const)("scopes to %s", (_name, url, expected) => {
      expect(parseResourceUrl(url)).toEqual(expected);
    });

    const reserved = "\"help\", \"ask\", \"approve\", \"new\", \"update\", and \"platform\" are reserved. Choose another name.";
    it.each([
      ["help", reserved],
      ["Ask", reserved],
      ["approve-", reserved],
      ["new", reserved],
      ["Update", reserved],
      ["platform", reserved],
      ["a%2Ab", "Show in Chat as must be 1 to 40 letters, digits, spaces or hyphens."],
      ["Name%20", "Show in Chat as must be 1 to 40 letters, digits, spaces or hyphens."],
      ["-lead", "Show in Chat as must be 1 to 40 letters, digits, spaces or hyphens."],
      ["x".repeat(41), "Show in Chat as must be 1 to 40 letters, digits, spaces or hyphens."],
    ])("refuses the Chat bot name %s", (name, message) => {
      expect(messageFor(`https://chat.google.com/app/room/AAAA1234/${name}`)).toBe(message);
    });

    it("names the Chat bot with up to 40 characters", () => {
      expect(parseResourceUrl(`https://chat.google.com/app/room/AAAA1234/${"x".repeat(40)}`))
        .toEqual({ kind: "chatAppSpace", spaceId: "AAAA1234", displayName: "x".repeat(40) });
    });

    // The id is interpolated into every Chat request path, so anything outside Google's alphabet
    // has to be refused where the capability is minted rather than deeper in.
    it.each([
      "https://chat.google.com/room/",
      "https://chat.google.com/room/AAA%2F..%2FBBB",
      "https://chat.google.com/room/AAA/BBB/CCC/DDD",
      "https://chat.google.com/room/AAA/B%2FC",
      "https://chat.google.com/room/AAA/...",
      "https://chat.google.com/dm/",
      "https://chat.google.com/dm/AAA/BBB/CCC/DDD",
      "https://chat.google.com/u/0/",
      // Anything but Chat's own view parameter is refused rather than guessed at.
      "https://chat.google.com/room/AAAA1234?cls=7&tab=1",
      "https://chat.google.com/?tab=1",
      "https://chat.google.com/room/AAAA1234#frag",
      // The Chat bot needs a name, and its conversation's id is checked as any other's.
      "https://chat.google.com/app/room/AAAA1234",
      "https://chat.google.com/app/room/AAAA1234/",
      "https://chat.google.com/app/room/AAA%2F..%2FBBB/Bot",
      "https://chat.google.com/app/room/AAAA1234/Bot/extra",
    ])("rejects %s", url => {
      expect(() => parseResourceUrl(url)).toThrow(/Google Chat/);
    });

    it.each([
      ["repeated", "askers=111&askers=222", "A Google Chat bot URL must not repeat askers."],
      ["an email", "askers=alice%40example.com", "Allowed askers must be Google Chat user IDs."],
      ["a resource name", "askers=users%2F111", "Allowed askers must be Google Chat user IDs."],
      ["an empty entry", "askers=111,,222", "Allowed askers must be Google Chat user IDs."],
      ["a trailing comma", "askers=111,", "Allowed askers must be Google Chat user IDs."],
      ["51 people", `askers=${Array.from({ length: 51 }, (_, i) => 1000 + i).join(",")}`,
        "At most 50 people besides you can be allowed to prompt a Chat bot connection."],
      // Counted before repeats are dropped, so that a flood fails rather than shrinks.
      ["one person 51 times", `askers=${Array(51).fill("111").join(",")}`,
        "At most 50 people besides you can be allowed to prompt a Chat bot connection."],
      ["another parameter", "askers=111&tab=1",
        "Google Chat resource URLs must not include fragments or query parameters other than cls, askers, and mode."],
    ])("refuses a Chat bot URL whose askers are %s", (_name, query, message) => {
      expect(messageFor(`https://chat.google.com/app/room/AAAA1234/Bot?${query}`)).toBe(message);
    });

    it("allows askers only on a Chat bot URL", () => {
      for (const url of ["https://chat.google.com/?askers=111", "https://chat.google.com/room/AAAA1234?askers=",
        "https://chat.google.com/room/AAAA1234/TTT?askers=111"]) {
        expect(messageFor(url)).toBe("Google Chat resource URLs must not include fragments or query parameters other than cls.");
      }
      expect(parseResourceUrl("https://chat.google.com/app/room/AAAA1234/Bot?askers=111")).toMatchObject(
        { allowedAskers: ["users/111"] });
    });

    it("matches each Chat URL to exactly one resource pattern", () => {
      for (const [url, expected] of [
        ["https://chat.google.com/", GOOGLE_CHAT_RESOURCE],
        ["https://chat.google.com/room/AAAA1234", GOOGLE_CHAT_SPACE_RESOURCE],
        ["https://chat.google.com/room/AAAA1234/TTT", GOOGLE_CHAT_THREAD_RESOURCE],
        ["https://chat.google.com/room/AAAA1234/TTT/MMM", GOOGLE_CHAT_THREAD_RESOURCE],
        ["https://chat.google.com/dm/AAAA1234", GOOGLE_CHAT_SPACE_RESOURCE],
        ["https://chat.google.com/dm/AAAA1234/TTT/MMM", GOOGLE_CHAT_THREAD_RESOURCE],
        ["https://chat.google.com/app/room/AAAA1234/Ping%20Bot", GOOGLE_CHAT_APP_SPACE_RESOURCE],
        ["https://chat.google.com/app/dm/AAAA1234/Ping%20Bot", GOOGLE_CHAT_APP_SPACE_RESOURCE],
        ["https://chat.google.com/app/room/AAAA1234/Ping%20Bot?askers=", GOOGLE_CHAT_APP_SPACE_RESOURCE],
        ["https://chat.google.com/app/room/AAAA1234/Ping%20Bot?askers=111,222", GOOGLE_CHAT_APP_SPACE_RESOURCE],
      ] as const) {
        for (const resource of SUPPORTED_RESOURCES) {
          expect(new URLPattern(resource.urlPattern).test(url)).toBe(resource === expected);
        }
      }
    });
  });

  describe("bigquery", () => {
    it.each([
      ["project", "https://bigquery.googleapis.com/proj",
        { projectId: "proj", datasetId: undefined, tableId: undefined }],
      ["dataset", "https://bigquery.googleapis.com/proj/ds",
        { projectId: "proj", datasetId: "ds", tableId: undefined }],
      ["table", "https://bigquery.googleapis.com/proj/ds/tbl",
        { projectId: "proj", datasetId: "ds", tableId: "tbl" }],
    ])("scopes to a %s", (_name, url, expected) => {
      expect(parseResourceUrl(url)).toEqual({ kind: "bigquery", ...expected });
    });

    it("tolerates redundant slashes and decodes segments", () => {
      expect(parseResourceUrl("https://bigquery.googleapis.com//proj//my%20ds/"))
        .toEqual({ kind: "bigquery", projectId: "proj", datasetId: "my ds", tableId: undefined });
    });

    // A dataset shared from another project: the account can read it but not create jobs there,
    // so the URL names a project of the account's own to run queries in.
    it("names the project query jobs run in, at any scope, dropping the data project itself", () => {
      expect(parseResourceUrl("https://bigquery.googleapis.com/theirs/events?queryProject=mine"))
        .toMatchObject({ projectId: "theirs", datasetId: "events", queryProjectId: "mine" });
      expect(parseResourceUrl("https://bigquery.googleapis.com/theirs/?queryProject=example.com:mine"))
        .toMatchObject({ projectId: "theirs", datasetId: undefined, queryProjectId: "example.com:mine" });
      expect(parseResourceUrl("https://bigquery.googleapis.com/proj/ds/tbl?queryProject=proj"))
        .toEqual({ kind: "bigquery", projectId: "proj", datasetId: "ds", tableId: "tbl", queryProjectId: undefined });
      for (const resource of SUPPORTED_RESOURCES) {
        expect(new URLPattern(resource.urlPattern).test("https://bigquery.googleapis.com/theirs/events?queryProject=mine"))
          .toBe(resource.urlPattern === "https://bigquery.googleapis.com/:projectId/*");
      }
    });

    it.each([
      ["no project", "https://bigquery.googleapis.com/", /must include a project ID/],
      ["too many segments", "https://bigquery.googleapis.com/a/b/c/d", /must be/],
      ["a query string", "https://bigquery.googleapis.com/proj?x=1", /query parameters other than queryProject/],
      ["a fragment", "https://bigquery.googleapis.com/proj#x", /fragments or query parameters/],
      ["a query project that is not a project ID", "https://bigquery.googleapis.com/proj?queryProject=a%2Fb", /must be a Google Cloud project ID/],
      ["an empty query project", "https://bigquery.googleapis.com/proj?queryProject=", /must be a Google Cloud project ID/],
    ])("rejects %s", (_name, url, message) => {
      expect(() => parseResourceUrl(url)).toThrow(message);
    });
  });
});

describe("recorded account grants", () => {
  // An account that connected Drive before the resource required the native Docs and Sheets read
  // scopes. The grant no longer holds, but a reconnect must still request it: filtering it out
  // first would ask Google only for the scopes the account already has, and the binding could
  // never be repaired.
  const staleDriveGrant = {
    resourceUrlPatterns: [GOOGLE_DRIVE_RESOURCE.urlPattern],
    oauthScopes: [...IDENTITY_SCOPES, "https://www.googleapis.com/auth/drive.metadata.readonly"],
  };

  it("keeps a scope-outgrown grant requestable while reporting it as not granted", () => {
    expect(grantedResourceUrlPatterns(staleDriveGrant)).toEqual([]);
    expect(recordedResourceUrlPatterns(staleDriveGrant))
      .toEqual([GOOGLE_DRIVE_RESOURCE.urlPattern]);
  });

  it("requests the same resources it reports for a current grant", () => {
    const grant = {
      resourceUrlPatterns: [GOOGLE_DRIVE_RESOURCE.urlPattern],
      oauthScopes: resourceUrlPatternsToOAuthScopes([GOOGLE_DRIVE_RESOURCE.urlPattern]),
    };
    expect(grantedResources(grant)).toEqual([GOOGLE_DRIVE_RESOURCE.urlPattern]);
    expect(recordedResourceUrlPatterns(grant)).toEqual([GOOGLE_DRIVE_RESOURCE.urlPattern]);
  });

  it("falls back to the historical grant for a pre-recording account", () => {
    expect(recordedResourceUrlPatterns({})).toEqual(LEGACY_GRANTED_RESOURCE_URL_PATTERNS);
    expect(grantedResourceUrlPatterns({})).toEqual(LEGACY_GRANTED_RESOURCE_URL_PATTERNS);
  });

  it("infers every pre-recording resource a scope-only account's scopes cover", () => {
    const grant = {
      oauthScopes: resourceUrlPatternsToOAuthScopes(
        SUPPORTED_RESOURCES.map(resource => resource.urlPattern)),
    };
    expect(recordedResourceUrlPatterns(grant)).toEqual(SCOPE_DERIVED_RESOURCE_URL_PATTERNS);
    expect(grantedResources(grant)).toEqual(SCOPE_DERIVED_RESOURCE_URL_PATTERNS);
  });

  // The inference is the whole of what a scope-only account states, so a reconnect must not widen
  // it: requesting the frozen list unfiltered would put writable Docs and Calendar on a Gmail-only
  // account's consent screen, and record them once accepted.
  it("requests only what a scope-only account's scopes already cover", () => {
    const grant = { oauthScopes: resourceUrlPatternsToOAuthScopes([GMAIL_RESOURCE.urlPattern]) };
    expect(recordedResourceUrlPatterns(grant)).toEqual([GMAIL_RESOURCE.urlPattern]);
    expect(grantedResources(grant)).toEqual([GMAIL_RESOURCE.urlPattern]);
  });

  // Calendar gained calendar.events.freebusy after this generation was written. Its earlier scopes
  // were never requested by anything else, so a reconnect still asks for Calendar, and with it the
  // new scope, while the Workshop reports the grant as missing. Either scope alone proves nothing.
  it("keeps an outgrown Calendar grant requestable for a scope-only account", () => {
    const calendarList = "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
    const events = "https://www.googleapis.com/auth/calendar.events";
    const grant = { oauthScopes: [...IDENTITY_SCOPES, calendarList, events] };
    expect(recordedResourceUrlPatterns(grant)).toEqual([GOOGLE_CALENDAR_RESOURCE.urlPattern]);
    expect(grantedResourceUrlPatterns(grant)).toEqual([]);
    for (const scope of [calendarList, events]) {
      expect(recordedResourceUrlPatterns({ oauthScopes: [...IDENTITY_SCOPES, scope] })).toEqual([]);
    }
  });

  // A urlPattern retired by a later deploy. Keeping it would make every reconnect throw on an
  // unknown pattern; the account re-consents under the live pattern instead.
  it("drops a retired pattern from a recorded grant", () => {
    const grant = {
      resourceUrlPatterns: [
        "https://drive.google.com/drive/folders/:driveId",
        GMAIL_RESOURCE.urlPattern,
      ],
      oauthScopes: resourceUrlPatternsToOAuthScopes([GMAIL_RESOURCE.urlPattern]),
    };
    expect(recordedResourceUrlPatterns(grant)).toEqual([GMAIL_RESOURCE.urlPattern]);
    expect(grantedResources(grant)).toEqual([GMAIL_RESOURCE.urlPattern]);
  });

  it("carries a grant recorded under a pattern a later deploy renamed", () => {
    const renamed = [GOOGLE_CHAT_SPACE_RESOURCE.urlPattern, GOOGLE_CHAT_THREAD_RESOURCE.urlPattern];
    const grant = {
      resourceUrlPatterns: [
        "https://chat.google.com/room/:spaceId",
        "https://chat.google.com/room/:spaceId/:threadId",
      ],
      oauthScopes: resourceUrlPatternsToOAuthScopes(renamed),
    };
    expect(recordedResourceUrlPatterns(grant)).toEqual(renamed);
    expect(grantedResourceUrlPatterns(grant)).toEqual(renamed);
  });
});

describe("Office import grant", () => {
  const DRIVE_READONLY = "https://www.googleapis.com/auth/drive.readonly";
  const DRIVE_FILE = "https://www.googleapis.com/auth/drive.file";
  const DRIVE = "https://www.googleapis.com/auth/drive";
  const NATIVE = [GOOGLE_DOC_RESOURCE, GOOGLE_SHEETS_RESOURCE, GOOGLE_SLIDES_RESOURCE]
    .map(resource => resource.urlPattern);

  it("is a private grant, not a resource anything can list, offer or bind", () => {
    expect(OFFICE_IMPORT_GRANT).toBe("https://docs.google.com/import");
    expect(isPrivateGrant(OFFICE_IMPORT_GRANT)).toBe(true);
    expect(SUPPORTED_RESOURCES.map(resource => resource.urlPattern)).not.toContain(OFFICE_IMPORT_GRANT);
    expect(RESOURCE_SCOPES.map(entry => entry.resource.urlPattern)).not.toContain(OFFICE_IMPORT_GRANT);
    expect(Object.values(RESOURCE_BY_KIND).map(resource => resource.urlPattern))
      .not.toContain(OFFICE_IMPORT_GRANT);
    for (let resource of SUPPORTED_RESOURCES) expect(isPrivateGrant(resource.urlPattern)).toBe(false);
  });

  it("stays out of the frozen inference lists", () => {
    expect(SCOPE_DERIVED_RESOURCE_URL_PATTERNS).not.toContain(OFFICE_IMPORT_GRANT);
    expect(LEGACY_GRANTED_RESOURCE_URL_PATTERNS).not.toContain(OFFICE_IMPORT_GRANT);
  });

  // connectAccount requests every supported resource when the caller names none. The Drive
  // resources bring drive.readonly; the copy's drive.file comes only from this grant.
  it("is not part of a first connection's request-everything default", () => {
    let everything = resourceUrlPatternsToOAuthScopes(
      SUPPORTED_RESOURCES.map(resource => resource.urlPattern));
    expect(everything).toContain(DRIVE_READONLY);
    expect(everything).not.toContain(DRIVE_FILE);
  });

  it("can never be bound", () => {
    expect(() => parseResourceUrl(OFFICE_IMPORT_GRANT)).toThrow("Unsupported Google Docs resource URL");
  });

  it("validates as a known pattern and asks for drive.readonly and drive.file only", () => {
    expect(() => validateResourceUrlPatterns([OFFICE_IMPORT_GRANT])).not.toThrow();
    expect(resourceUrlPatternsToOAuthScopes([OFFICE_IMPORT_GRANT]))
      .toEqual([...IDENTITY_SCOPES, DRIVE_READONLY, DRIVE_FILE]);
  });

  it("is covered by its own scopes or by full drive, and by nothing narrower", () => {
    expect(resourcesCoveredByScopes([OFFICE_IMPORT_GRANT], [DRIVE_READONLY, DRIVE_FILE]))
      .toEqual([OFFICE_IMPORT_GRANT]);
    expect(resourcesCoveredByScopes([OFFICE_IMPORT_GRANT], [DRIVE])).toEqual([OFFICE_IMPORT_GRANT]);
    expect(resourcesCoveredByScopes([OFFICE_IMPORT_GRANT], [DRIVE_READONLY])).toEqual([]);
    expect(resourcesCoveredByScopes([OFFICE_IMPORT_GRANT], [DRIVE_FILE])).toEqual([]);
    expect(resourcesCoveredByScopes([OFFICE_IMPORT_GRANT],
      resourceUrlPatternsToOAuthScopes(NATIVE))).toEqual([]);
  });

  it("implies no Drive resource and no other resource, alone or beside Docs, Sheets and Slides", () => {
    for (let resourceUrlPatterns of [[OFFICE_IMPORT_GRANT], [...NATIVE, OFFICE_IMPORT_GRANT]]) {
      let grant = {
        resourceUrlPatterns,
        oauthScopes: resourceUrlPatternsToOAuthScopes(resourceUrlPatterns),
      };
      let granted = grantedResourceUrlPatterns(grant);
      expect(granted).toEqual(expect.arrayContaining(resourceUrlPatterns));
      expect(grantedResources(grant).toSorted())
        .toEqual(resourceUrlPatterns.filter(pattern => !isPrivateGrant(pattern)).toSorted());
      expect(hasDriveResourceGrant(granted)).toBe(false);
    }
    // An account recorded before it named its resources infers only what predates recording.
    let scopeOnly = { oauthScopes: resourceUrlPatternsToOAuthScopes([OFFICE_IMPORT_GRANT]) };
    expect(grantedResources(scopeOnly)).toEqual([]);
    expect(recordedResourceUrlPatterns(scopeOnly)).toEqual([]);
  });

  it("is reported held, and re-requested on reconnect, once recorded", () => {
    let grant = {
      resourceUrlPatterns: [GOOGLE_SHEETS_RESOURCE.urlPattern, OFFICE_IMPORT_GRANT],
      oauthScopes: resourceUrlPatternsToOAuthScopes(
        [GOOGLE_SHEETS_RESOURCE.urlPattern, OFFICE_IMPORT_GRANT]),
    };
    expect(grantedResourceUrlPatterns(grant)).toContain(OFFICE_IMPORT_GRANT);
    expect(recordedResourceUrlPatterns(grant)).toContain(OFFICE_IMPORT_GRANT);
    // A declined scope retracts it, but the reconnect still asks again.
    let declined = { ...grant, oauthScopes: resourceUrlPatternsToOAuthScopes([GOOGLE_SHEETS_RESOURCE.urlPattern]) };
    expect(grantedResourceUrlPatterns(declined)).toEqual([GOOGLE_SHEETS_RESOURCE.urlPattern]);
    expect(recordedResourceUrlPatterns(declined)).toContain(OFFICE_IMPORT_GRANT);
  });
});

describe("group mail grant", () => {
  const GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly";

  it("is a private grant, not a resource anything can list, offer or bind", () => {
    expect(isPrivateGrant(GROUP_MAIL_GRANT)).toBe(true);
    expect(SUPPORTED_RESOURCES.map(resource => resource.urlPattern)).not.toContain(GROUP_MAIL_GRANT);
    expect(messageFor(GROUP_MAIL_GRANT)).toBeTruthy();
  });

  it("asks for gmail.readonly only, which the Gmail Mailbox scopes also cover", () => {
    expect(resourceUrlPatternsToOAuthScopes([GROUP_MAIL_GRANT])).toEqual([...IDENTITY_SCOPES, GMAIL_READONLY]);
    expect(resourcesCoveredByScopes([GROUP_MAIL_GRANT], resourceUrlPatternsToOAuthScopes([GMAIL_RESOURCE.urlPattern])))
      .toEqual([GROUP_MAIL_GRANT]);
  });

  it("implies no Gmail Mailbox grant", () => {
    expect(resourcesCoveredByScopes([GMAIL_RESOURCE.urlPattern], [GMAIL_READONLY])).toEqual([]);
  });
});

describe("shared drives grant", () => {
  const DRIVE_READONLY = "https://www.googleapis.com/auth/drive.readonly";

  it("is a private grant, not a resource anything can list, offer or bind", () => {
    expect(isPrivateGrant(SHARED_DRIVES_GRANT)).toBe(true);
    expect(SUPPORTED_RESOURCES.map(resource => resource.urlPattern)).not.toContain(SHARED_DRIVES_GRANT);
    expect(messageFor(SHARED_DRIVES_GRANT)).toBeTruthy();
  });

  it("asks for drive.readonly only, which full drive also covers", () => {
    expect(resourceUrlPatternsToOAuthScopes([SHARED_DRIVES_GRANT])).toEqual([...IDENTITY_SCOPES, DRIVE_READONLY]);
    expect(resourcesCoveredByScopes([SHARED_DRIVES_GRANT], ["https://www.googleapis.com/auth/drive"]))
      .toEqual([SHARED_DRIVES_GRANT]);
  });

  // drive.readonly covers every Drive resource's scopes, but a resource is granted only when chosen.
  it("implies no Drive resource", () => {
    let grant = {
      resourceUrlPatterns: [SHARED_DRIVES_GRANT],
      oauthScopes: resourceUrlPatternsToOAuthScopes([SHARED_DRIVES_GRANT]),
    };
    expect(grantedResourceUrlPatterns(grant)).toEqual([SHARED_DRIVES_GRANT]);
    expect(hasDriveResourceGrant(grantedResourceUrlPatterns(grant))).toBe(false);
  });
});

describe("Drive resources' file content access", () => {
  const DRIVE_READONLY = "https://www.googleapis.com/auth/drive.readonly";
  const DRIVE_METADATA_READONLY = "https://www.googleapis.com/auth/drive.metadata.readonly";
  const DRIVE_RESOURCES = [GOOGLE_DRIVE_RESOURCE, GOOGLE_DRIVE_FOLDER_RESOURCE, GOOGLE_DRIVE_FILE_RESOURCE]
    .map(resource => resource.urlPattern);

  it("no longer counts an account that holds only drive.metadata.readonly as granted", () => {
    let scopes = resourceUrlPatternsToOAuthScopes(DRIVE_RESOURCES)
      .map(scope => scope === DRIVE_READONLY ? DRIVE_METADATA_READONLY : scope);
    let granted = grantedResourceUrlPatterns({ resourceUrlPatterns: DRIVE_RESOURCES, oauthScopes: scopes });
    expect(granted).toEqual([]);
    expect(hasDriveResourceGrant(granted)).toBe(false);
    // A reconnect asks for them again.
    expect(recordedResourceUrlPatterns({ resourceUrlPatterns: DRIVE_RESOURCES, oauthScopes: scopes }))
      .toEqual(DRIVE_RESOURCES);
  });
});

describe("Drive writes grant", () => {
  const DRIVE = "https://www.googleapis.com/auth/drive";
  const DRIVE_RESOURCES = [
    GOOGLE_DRIVE_RESOURCE, GOOGLE_DRIVE_FOLDER_RESOURCE, GOOGLE_DRIVE_FILE_RESOURCE,
  ].map(resource => resource.urlPattern);
  const FILE_AND_WRITES = [GOOGLE_DRIVE_FILE_RESOURCE.urlPattern, DRIVE_WRITES_GRANT];

  it("is a private grant, not a resource anything can list, offer or bind", () => {
    expect(DRIVE_WRITES_GRANT).toBe("https://drive.google.com/drive/writes");
    expect(isPrivateGrant(DRIVE_WRITES_GRANT)).toBe(true);
    expect(SUPPORTED_RESOURCES.map(resource => resource.urlPattern))
      .not.toContain(DRIVE_WRITES_GRANT);
    expect(RESOURCE_SCOPES.map(entry => entry.resource.urlPattern))
      .not.toContain(DRIVE_WRITES_GRANT);
    expect(Object.values(RESOURCE_BY_KIND).map(resource => resource.urlPattern))
      .not.toContain(DRIVE_WRITES_GRANT);
    expect(() => parseResourceUrl(DRIVE_WRITES_GRANT))
      .toThrow("Unsupported Google Drive resource URL: drive.google.com/drive/writes");
  });

  it("stays out of the frozen inference lists", () => {
    expect(SCOPE_DERIVED_RESOURCE_URL_PATTERNS).not.toContain(DRIVE_WRITES_GRANT);
    expect(LEGACY_GRANTED_RESOURCE_URL_PATTERNS).not.toContain(DRIVE_WRITES_GRANT);
  });

  it("asks for full drive and nothing else beyond identity", () => {
    expect(() => validateResourceUrlPatterns([DRIVE_WRITES_GRANT])).not.toThrow();
    expect(resourceUrlPatternsToOAuthScopes([DRIVE_WRITES_GRANT]))
      .toEqual([...IDENTITY_SCOPES, DRIVE]);
  });

  // Full drive belongs to this grant alone: no resource's own scopes ask for it, so declining it on
  // Google's consent screen leaves every resource granted.
  it("is in no resource's scopes", () => {
    let everything = resourceUrlPatternsToOAuthScopes(
      SUPPORTED_RESOURCES.map(resource => resource.urlPattern));
    expect(everything).not.toContain(DRIVE);
  });

  it("is added to a consent's request by any Google Drive resource, once", () => {
    for (let drive of DRIVE_RESOURCES) {
      expect(withDriveWrites([GMAIL_RESOURCE.urlPattern, drive]))
        .toEqual([GMAIL_RESOURCE.urlPattern, drive, DRIVE_WRITES_GRANT]);
      expect(withDriveWrites([DRIVE_WRITES_GRANT, drive])).toEqual([DRIVE_WRITES_GRANT, drive]);
    }
    let others = [[], [GMAIL_RESOURCE.urlPattern], [GOOGLE_DOC_RESOURCE.urlPattern], [OFFICE_IMPORT_GRANT]];
    for (let other of others) {
      expect(withDriveWrites(other)).toEqual(other);
    }
  });

  it("is covered only by full drive", () => {
    expect(resourcesCoveredByScopes([DRIVE_WRITES_GRANT], [DRIVE])).toEqual([DRIVE_WRITES_GRANT]);
    expect(resourcesCoveredByScopes(
      [DRIVE_WRITES_GRANT], resourceUrlPatternsToOAuthScopes(DRIVE_RESOURCES),
    )).toEqual([]);
    expect(resourcesCoveredByScopes([DRIVE_WRITES_GRANT], [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive.file",
    ])).toEqual([]);
  });

  // An account description lists grants that are not private; getGrantedResourceUrlPatterns keeps
  // every held grant, which is how the session and the configurator learn it is held.
  it("is reported held once recorded, and implies no Drive resource", () => {
    let grant = {
      resourceUrlPatterns: FILE_AND_WRITES,
      oauthScopes: resourceUrlPatternsToOAuthScopes(FILE_AND_WRITES),
    };
    let granted = grantedResourceUrlPatterns(grant);
    expect(granted).toEqual(expect.arrayContaining(FILE_AND_WRITES));
    expect(grantedResources(grant)).toEqual([GOOGLE_DRIVE_FILE_RESOURCE.urlPattern]);

    let alone = {
      resourceUrlPatterns: [DRIVE_WRITES_GRANT],
      oauthScopes: [...IDENTITY_SCOPES, DRIVE],
    };
    expect(grantedResourceUrlPatterns(alone)).toContain(DRIVE_WRITES_GRANT);
    expect(hasDriveResourceGrant(grantedResourceUrlPatterns(alone))).toBe(false);
  });

  // A Drive consent asks for this grant, not the creation grant, so creating in a folder must not
  // ask again for the `drive.file` that full drive covers.
  it("lets an account holding it create in a folder without recording the creation grant", () => {
    let patterns = withDriveWrites([GOOGLE_DRIVE_FOLDER_RESOURCE.urlPattern]);
    let grant = { resourceUrlPatterns: patterns, oauthScopes: resourceUrlPatternsToOAuthScopes(patterns) };
    expect(recordedResourceUrlPatterns(grant)).not.toContain(CREATED_FILES_GRANT);
    expect(grantedResourceUrlPatterns(grant)).toContain(CREATED_FILES_GRANT);

    let declined = { ...grant, oauthScopes: resourceUrlPatternsToOAuthScopes(DRIVE_RESOURCES) };
    expect(grantedResourceUrlPatterns(declined)).not.toContain(CREATED_FILES_GRANT);
  });

  it("is retracted when full drive is declined, but asked for again on reconnect", () => {
    let declined = {
      resourceUrlPatterns: FILE_AND_WRITES,
      oauthScopes: resourceUrlPatternsToOAuthScopes([GOOGLE_DRIVE_FILE_RESOURCE.urlPattern]),
    };
    expect(grantedResourceUrlPatterns(declined)).not.toContain(DRIVE_WRITES_GRANT);
    expect(grantedResources(declined)).toEqual([GOOGLE_DRIVE_FILE_RESOURCE.urlPattern]);
    expect(recordedResourceUrlPatterns(declined)).toContain(DRIVE_WRITES_GRANT);
  });

  // Existing Drive connections must not be re-prompted: their resources' scopes are unchanged and
  // never include full drive.
  it("leaves every Drive resource's scopes as they were", () => {
    for (let pattern of DRIVE_RESOURCES) {
      expect(resourceUrlPatternsToOAuthScopes([pattern])).toEqual([
        ...IDENTITY_SCOPES,
        "https://www.googleapis.com/auth/drive.readonly",
        "https://www.googleapis.com/auth/documents.readonly",
        "https://www.googleapis.com/auth/spreadsheets.readonly",
        "https://www.googleapis.com/auth/presentations.readonly",
      ]);
    }
    let existing = {
      resourceUrlPatterns: DRIVE_RESOURCES,
      oauthScopes: resourceUrlPatternsToOAuthScopes(DRIVE_RESOURCES),
    };
    expect(grantedResources(existing)).toEqual(DRIVE_RESOURCES);
  });

  // Only this grant requests `drive`, so only an account holding it exercises the rows that take
  // `drive` to cover another scope. A resource the account never recorded does not start to count.
  it("makes a recorded Sheets, Office import or shared-drives grant count, and not a Docs or " +
     "Slides one", () => {
    let resourceUrlPatterns = [
      GOOGLE_SHEETS_RESOURCE.urlPattern, GOOGLE_DOC_RESOURCE.urlPattern,
      GOOGLE_SLIDES_RESOURCE.urlPattern, OFFICE_IMPORT_GRANT, SHARED_DRIVES_GRANT,
      DRIVE_WRITES_GRANT,
    ];
    expect(grantedResourceUrlPatterns({
      resourceUrlPatterns, oauthScopes: [...IDENTITY_SCOPES, DRIVE],
    })).toEqual([
      GOOGLE_SHEETS_RESOURCE.urlPattern, OFFICE_IMPORT_GRANT, SHARED_DRIVES_GRANT,
      CREATED_FILES_GRANT, DRIVE_WRITES_GRANT,
    ]);
    expect(grantedResourceUrlPatterns({ resourceUrlPatterns, oauthScopes: IDENTITY_SCOPES }))
      .toEqual([]);
    expect(grantedResources({
      resourceUrlPatterns: [DRIVE_WRITES_GRANT], oauthScopes: [...IDENTITY_SCOPES, DRIVE],
    })).toEqual([]);
  });
});

describe("Drive access level", () => {
  const FORMS: [url: string, readOnly: DriveResourceTarget][] = [
    ["https://drive.google.com/drive/my-drive", { kind: "driveAccount" }],
    ["https://drive.google.com/drive/folders/F1", { kind: "driveFolder", folderId: "F1" }],
    ["https://drive.google.com/file/d/F1/view", { kind: "driveFile", fileId: "F1" }],
  ];

  // Strict equality tells an absent key from one holding `undefined`, which `toEqual` does not: a
  // read-only URL's target has no `access` key at all, so nothing copies one into binding props.
  it("reads exactly ?access=write as read and write, on every Drive form", () => {
    for (let [url, readOnly] of FORMS) {
      for (let query of [
        "", "?access=read", "?access=WRITE", "?access=", "?access=true", "?usp=sharing",
        "?access=read&access=write",
      ]) {
        expect(parseResourceUrl(url + query), url + query).toStrictEqual(readOnly);
      }
      for (let query of [
        "?access=write", "?usp=sharing&access=write", "?access=write&access=read",
      ]) {
        expect(parseResourceUrl(url + query), url + query)
          .toStrictEqual({ ...readOnly, access: "write" });
      }
    }
    expect(parseResourceUrl("https://drive.google.com/drive/folders/F1/?access=write"))
      .toStrictEqual({ kind: "driveFolder", folderId: "F1", access: "write" });
  });

  // The level is a property of a connection, not another resource type: admin disable-sets,
  // blueprint typeUrlPatterns and recorded grants keep their keys at either level.
  it("never changes which resource a URL names", () => {
    for (let [url, readOnly] of FORMS) {
      let resource = RESOURCE_BY_KIND[readOnly.kind];
      expect(RESOURCE_BY_KIND[parseResourceUrl(url).kind]).toBe(resource);
      expect(RESOURCE_BY_KIND[parseResourceUrl(`${url}?access=write`).kind]).toBe(resource);
    }
    expect(parseResourceUrl("https://docs.google.com/document/d/D1/edit?access=write"))
      .toEqual({ kind: "doc", documentId: "D1" });
  });

  it("mints each target's URL, which reads back as the same target", () => {
    let targets: DriveResourceTarget[] = [
      { kind: "driveAccount" },
      { kind: "driveAccount", access: "write" },
      { kind: "driveFolder", folderId: "a/b c" },
      { kind: "driveFolder", folderId: "a/b c", access: "write" },
      { kind: "driveFile", fileId: "a b" },
      { kind: "driveFile", fileId: "a b", access: "write" },
    ];
    for (let target of targets) {
      let url = driveResourceUrl(target);
      expect(parseResourceUrl(url), url).toStrictEqual(target);
      expect(new URLPattern(RESOURCE_BY_KIND[target.kind].urlPattern).test(url), url).toBe(true);
    }
    expect(driveResourceUrl({ kind: "driveAccount" }))
      .toBe("https://drive.google.com/drive/my-drive");
    expect(driveResourceUrl({ kind: "driveAccount", access: "write" }))
      .toBe("https://drive.google.com/drive/my-drive?access=write");
    expect(driveResourceUrl({ kind: "driveFolder", folderId: "a/b c", access: "write" }))
      .toBe("https://drive.google.com/drive/folders/a%2Fb%20c?access=write");
    expect(driveResourceUrl({ kind: "driveFile", fileId: "a b" }))
      .toBe("https://drive.google.com/file/d/a%20b/view");
  });
});

describe("stable resource grant identity", () => {
  it("uses an ID grant despite an obsolete pattern snapshot and does not fall back from an empty ID list", () => {
    expect(recordedResourceUrlPatterns({
      resourceTypeIds: [GOOGLE_SHEETS_RESOURCE.id!],
      resourceUrlPatterns: ["https://old.example/spreadsheets/*"],
    })).toEqual([GOOGLE_SHEETS_RESOURCE.urlPattern]);
    expect(recordedResourceUrlPatterns({
      resourceTypeIds: [], resourceUrlPatterns: [GOOGLE_SHEETS_RESOURCE.urlPattern],
    })).toEqual([]);
    expect(recordedResourceUrlPatterns({ resourceTypeIds: ["removed-type"] })).toEqual([]);
  });
});

describe("Google Tasks resources", () => {
  it("keeps tasks-account and task-list URLPatterns strictly disjoint and matches canonical URLs", () => {
    const accountPattern = new URLPattern(GOOGLE_TASKS_RESOURCE.urlPattern);
    const listPattern = new URLPattern(GOOGLE_TASK_LIST_RESOURCE.urlPattern);

    expect(accountPattern.test("https://tasks.google.com/#")).toBe(true);
    expect(accountPattern.test("https://tasks.google.com/")).toBe(true);
    expect(accountPattern.test("https://tasks.google.com/#list/abc123")).toBe(false);

    expect(listPattern.test("https://tasks.google.com/#list/abc123")).toBe(true);
    expect(listPattern.test("https://tasks.google.com/#")).toBe(false);
    expect(listPattern.test("https://tasks.google.com/")).toBe(false);
    expect(listPattern.test("https://tasks.google.com/#list/")).toBe(false);

    expect(GOOGLE_TASK_LIST_RESOURCE.groupedWith).toBe(GOOGLE_TASKS_RESOURCE.id);
    expect(SUPPORTED_RESOURCES.indexOf(GOOGLE_TASK_LIST_RESOURCE))
      .toBeLessThan(SUPPORTED_RESOURCES.indexOf(GOOGLE_TASKS_RESOURCE));
  });

  it("parses account and single-list Google Tasks URLs and rejects invalid forms", () => {
    expect(parseResourceUrl("https://tasks.google.com/#")).toEqual({ kind: "tasksAccount" });
    expect(parseResourceUrl("https://tasks.google.com/")).toEqual({ kind: "tasksAccount" });
    expect(parseResourceUrl("https://tasks.google.com/#list/MTIzNDU6MDow"))
      .toEqual({ kind: "taskList", listId: "MTIzNDU6MDow" });
    expect(parseResourceUrl("https://tasks.google.com/#list/list%3A1"))
      .toEqual({ kind: "taskList", listId: "list:1" });

    // Reject @default (must be resolved to concrete ID before binding), encoded slashes, paths, queries
    for (const bad of [
      "https://tasks.google.com/#list/@default",
      "https://tasks.google.com/#list/%40default",
      "https://tasks.google.com/#list/",
      "https://tasks.google.com/#list/a%2Fb",
      "https://tasks.google.com/#list/a/b",
      "https://tasks.google.com/#list/%E0%A4%A",
      "https://tasks.google.com/#other",
      "https://tasks.google.com/lists/abc",
      "https://tasks.google.com/?foo=bar#",
    ]) {
      expect(() => parseResourceUrl(bad), bad).toThrow();
    }
  });

  it("maps both Tasks resources to the tasks OAuth scope without polluting legacy grants", () => {
    expect(resourceUrlPatternsToOAuthScopes([GOOGLE_TASKS_RESOURCE.urlPattern]))
      .toContain("https://www.googleapis.com/auth/tasks");
    expect(resourceUrlPatternsToOAuthScopes([GOOGLE_TASK_LIST_RESOURCE.urlPattern]))
      .toContain("https://www.googleapis.com/auth/tasks");
    expect(LEGACY_GRANTED_RESOURCE_URL_PATTERNS).not.toContain(GOOGLE_TASKS_RESOURCE.urlPattern);
    expect(LEGACY_GRANTED_RESOURCE_URL_PATTERNS).not.toContain(GOOGLE_TASK_LIST_RESOURCE.urlPattern);
    expect(SCOPE_DERIVED_RESOURCE_URL_PATTERNS).not.toContain(GOOGLE_TASKS_RESOURCE.urlPattern);
    expect(SCOPE_DERIVED_RESOURCE_URL_PATTERNS).not.toContain(GOOGLE_TASK_LIST_RESOURCE.urlPattern);
  });
});
