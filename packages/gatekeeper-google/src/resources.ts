import { findResourceType } from "@gadgets/workshop-shared/gatekeeper";
/**
 * The grantable resource types this gatekeeper offers, the OAuth scopes each needs, and the parser
 * that turns a bound resource URL into the parameters its gatekeeper Durable Object takes.
 *
 * A resource's vendor-scoped `id` is its permanent identity. URL patterns describe matching and
 * can change without renaming a type. Legacy grants resolve only by exact known patterns.
 */

import type { AvatarImage, SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import type { CalendarAvailabilityMode } from "./calendar-types";
import { validateChatSpaceId, validateChatThreadId } from "./chat-api";
import { parseChatBotAskers, validateChatBotName } from "./chat-names";
import { validateGroupMemberAddress } from "./cloud-identity-api";
import { validateGmailLabelName, validateGmailQueryForGrouping } from "./gmail-validate";
import { validateTaskListId } from "./tasks-api";

/** Host serving the synthetic BigQuery resource URLs. */
export const BIGQUERY_HOST = "bigquery.googleapis.com";

/**
 * Scopes requested on every connection, to identify the account (name, email, avatar). Tied to no
 * resource type.
 */
export const IDENTITY_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/userinfo.email",
];


/** Simple stand-in SVG icon (not Google's own mark), matching `fileIcon` below. */
const shapeIcon = (color: string, path: string): AvatarImage => ({
  url: `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="${color}" fill-rule="evenodd" d="${path}"/></svg>`)}`,
});

/** A whole Gmail mailbox, optionally narrowed to one search or label. */
export const GMAIL_RESOURCE: SupportedResource = {
  id: "gmail",
  urlPattern: "https://mail.google.com/*",
  title: "Gmail Mailbox",
  description: "Read email and, after approval, send or manage messages, drafts, and labels.",
  grantable: true,
  ownerOnly: true,
  icon: shapeIcon("#EA4335", "M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zm0 2v.4l8 5.2 8-5.2V7l-8 5-8-5z"),
};

/**
 * Mail addressed to one Google Group, read from the connected account's own mailbox and shareable
 * with the group's members (see `gmail-group.ts`).
 *
 * Its only scope is Cloud Identity's: the owner reads the mail with the Gmail grant they hold
 * already, and a member who opens a shared gadget needs nothing more than to show their own
 * membership. Its own type, not a Gmail view, so an admin can switch it off alone and a member is
 * never asked for Gmail access.
 */
export const GOOGLE_GROUP_RESOURCE: SupportedResource = {
  id: "group",
  hasAccessDescription: true,
  urlPattern: "https://groups.google.com/a/:domain/g/:name",
  title: "Google Group",
  description:
      "Read mail addressed to one Google Group you're in, from your own inbox. Can be shared with " +
      "the group's members, who see only that mail.",
  grantable: true,
};

/** The whole-Drive type's pattern, which names the card Docs, Sheets and Slides appear on too. */
const DRIVE_CARD = "https://drive.google.com/drive/my-drive";

/**
 * What the Drive types' creation configurator takes (see
 * SupportedResource.creationConfigurationDescription): the folder `configurator/
 * creation-location-configurator-ui.tsx` opens on and returns.
 */
const CREATION_FOLDER = "the URL of the Google Drive folder to create it in";

/**
 * A resource type's icon: a page in the product's colour with `mark` cut out of it. A stand-in
 * drawn here, not Google's own mark.
 */
const fileIcon = (color: string, mark: string): AvatarImage => ({
  url: `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="${color}" fill-rule="evenodd" ` +
    `d="M6 2h8l6 6v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z${mark}"/></svg>`)}`,
});

/**
 * A single Google Doc. On the Drive card, whose picker binds a native file as its editable type;
 * Workshop asks for the card's types together, though their scopes differ.
 */
export const GOOGLE_DOC_RESOURCE: SupportedResource = {
  id: "document",
  hasAccessDescription: true,
  urlPattern: "https://docs.google.com/document/d/:docId/*",
  title: "Google Doc",
  icon: fileIcon("#4285f4", "M8 11h8v1.5H8zm0 3h8v1.5H8zm0 3h5v1.5H8z"),
  description: "Read, edit and comment on documents you choose.",
  grantable: true,
  creatable: true,
  creationConfigurator: true,
  creationConfigurationDescription: CREATION_FOLDER,
  savableFrom: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  groupedWith: "drive",
};

/**
 * A single Google Sheet, read and edited with the read-write `spreadsheets` scope, which creating one
 * (see GatekeeperVendor.createResource()) needs too.
 */
export const GOOGLE_SHEETS_RESOURCE: SupportedResource = {
  id: "spreadsheet",
  hasAccessDescription: true,
  urlPattern: "https://docs.google.com/spreadsheets/d/:spreadsheetId/*",
  title: "Google Spreadsheet",
  icon: fileIcon("#0f9d58", "M8 11h3.25v2.5H8zm4.75 0H16v2.5h-3.25zM8 15h3.25v2.5H8zm4.75 0H16v2.5h-3.25z"),
  description:
    "Read the values and formatting of a spreadsheet you choose, and change its values, tabs, " +
    "rows, columns, and formatting, with your approval.",
  grantable: true,
  creatable: true,
  creationConfigurator: true,
  creationConfigurationDescription: CREATION_FOLDER,
  savableFrom: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  groupedWith: "drive",
};

/** A single Google Slides presentation. */
export const GOOGLE_SLIDES_RESOURCE: SupportedResource = {
  id: "presentation",
  hasAccessDescription: true,
  urlPattern: "https://docs.google.com/presentation/d/:presentationId/*",
  title: "Google Slides Presentation",
  icon: fileIcon("#f4b400", "M8 11.5h8V17H8z"),
  description:
    "Read a presentation you choose, its slides, layouts, masters, and formatting, and, with " +
    "your approval, edit its text and design, copy, move, or delete slides, and change its " +
    "backgrounds and theme colours.",
  grantable: true,
  creatable: true,
  creationConfigurator: true,
  creationConfigurationDescription: CREATION_FOLDER,
  savableFrom: ["application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  groupedWith: "drive",
};

/** A single Google Calendar. */
export const GOOGLE_CALENDAR_RESOURCE: SupportedResource = {
  id: "calendar",
  urlPattern: "https://calendar.google.com/calendar/:calendarId/*",
  title: "Google Calendar",
  description:
      "Read one selected calendar, a colleague's included, and manage it where your account can " +
      "edit it; add access=read to the URL's query for a connection that only reads. For a colleague's " +
      "calendar, request their URL-encoded email as calendarId, not primary, e.g. " +
      "https://calendar.google.com/calendar/alex%40example.com/?access=read. Ask for their " +
      "email if unclear. Omit access=read for delegated editing. To find times " +
      "across people, request one connection using " +
      "https://calendar.google.com/calendar/primary/?availability=allVisible&access=read (leave " +
      "out access=read if you will also create the event), then call checkAvailability once with " +
      "up to 50 attendee email addresses. Do not request each attendee's calendar.",
  grantable: true,
};

/**
 * Every Google Chat conversation the connected account can reach.
 *
 * Deliberately not shareable: the grant spans direct messages and every space the owner belongs
 * to, so no collaborator can be verified against it (see `GoogleChatGatekeeperImpl.addObserver`).
 * Users who want a Gadget others can open should connect a single conversation instead.
 */
export const GOOGLE_CHAT_RESOURCE: SupportedResource = {
  id: "chat-account",
  urlPattern: "https://chat.google.com/",
  title: "Google Chat Account",
  description:
      "Find conversations, read and search messages across them, and post, react, or edit as " +
      "you. Can also look people up in your organization's directory and start direct messages " +
      "or group chats with them. Covers direct messages as well as spaces, so it cannot be " +
      "shared with collaborators — connect a single conversation for that.",
  grantable: true,
  ownerOnly: true,
  icon: shapeIcon("#00AC47", "M4 4h16a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H8l-4 3V6a2 2 0 0 1 2-2zm3 6v2h10v-2H7zm0 4v2h7v-2H7z"),
};

/**
 * One selected Google Chat space, group chat, or direct message. Chat links to a direct message
 * under `/dm/` rather than `/room/`.
 */
export const GOOGLE_CHAT_SPACE_RESOURCE: SupportedResource = {
  id: "chat-space",
  urlPattern: "https://chat.google.com/:kind(room|dm)/:spaceId",
  title: "Google Chat Conversation",
  description:
      "Read and post in one selected conversation as you, including its members, reactions, " +
      "and attachments.",
  grantable: true,
};

/**
 * One thread in a Google Chat conversation: its first message, replies, and future replies. A
 * message's Copy link names its thread too, so a message id may follow the thread's.
 */
export const GOOGLE_CHAT_THREAD_RESOURCE: SupportedResource = {
  id: "chat-thread",
  urlPattern: "https://chat.google.com/:kind(room|dm)/:spaceId/:threadId{/:messageId}?",
  title: "Google Chat Thread",
  description:
      "Read and reply in one selected thread as you, including its reactions and attachments.",
  grantable: true,
};

/**
 * One conversation where the deployment's Chat app answers for the connecting person's gadget,
 * under a name chosen on the connect screen (the URL's last segment). Only on deployments that
 * configure the app (see {@link supportedResources}).
 */
export const GOOGLE_CHAT_APP_SPACE_RESOURCE: SupportedResource = {
  id: "chat-app-space",
  urlPattern: "https://chat.google.com/app/:kind(room|dm)/:spaceId/:name",
  title: "Google Chat Bot",
  description:
      "Use this (not chat-space) when building a Google Chat bot. People in one conversation " +
      "@mention the Cloudflare OS app, or message it directly, and your gadget replies as the " +
      "app under a name the user chooses on the connect screen (where they also pick the " +
      "conversation). There the user can instead choose Always listening, which gives your gadget " +
      "every message people write in the conversation, not just @mentions. Reads the conversation " +
      "as the connecting user.",
  grantable: true,
};

/**
 * One selected Google Tasks list. Listed before {@link GOOGLE_TASKS_RESOURCE} so pattern matching
 * checks the narrower list pattern first, and grouped under it so both share one connect card.
 */
export const GOOGLE_TASK_LIST_RESOURCE: SupportedResource = {
  id: "task-list",
  urlPattern: "https://tasks.google.com/#list/:listId",
  title: "Google Task List",
  description: "Read and manage tasks in one selected Google Tasks list.",
  grantable: true,
  groupedWith: "tasks-account",
};

/**
 * All Google Tasks lists owned by the connected Google account.
 *
 * Deliberately not shareable: Google Tasks lists are private to the connected account, so no other
 * collaborator can be verified against them.
 */
export const GOOGLE_TASKS_RESOURCE: SupportedResource = {
  id: "tasks-account",
  urlPattern: "https://tasks.google.com/#",
  title: "Google Tasks",
  description: "Read, create, and organize task lists and tasks in Google Tasks.",
  grantable: true,
};

/** A BigQuery project, optionally narrowed to a dataset or table. */
export const BIGQUERY_RESOURCE: SupportedResource = {
  id: "bigquery",
  urlPattern: `https://${BIGQUERY_HOST}/:projectId/*`,
  title: "BigQuery",
  description:
      "Choose a Google Cloud project, then optionally narrow access to a dataset or table.",
  grantable: true,
};

/**
 * Files, folders, native Google Docs, Sheets and Slides, PDF text, any other file's bytes, and
 * comments available to the connected account; with read and write access, edits of Docs, Sheets
 * and Slides, comment writes, sharing, moves and renames as well.
 *
 * Whole-account, not just My Drive: listings set `includeItemsFromAllDrives`, so a shared drive the
 * account belongs to is inside this grant.
 */
export const GOOGLE_DRIVE_RESOURCE: SupportedResource = {
  id: "drive",
  hasAccessDescription: true,
  urlPattern: DRIVE_CARD,
  title: "Google Drive",
  description:
      "Find files you can open anywhere in Drive, including shared drives, and read Docs, Sheets, " +
      "Slides, PDFs, other files and comments. Connect all of Drive, or just one shared drive, " +
      "folder or file, as read only or as read and write, which also lets agents edit Docs, " +
      "spreadsheets and presentations, comment on files, rename them, change who they are " +
      "shared with and, in all of Drive or a folder, move them, each with your approval; a Doc, " +
      "spreadsheet or presentation connected on its own can be edited, and a Doc commented on, " +
      "with your approval, but none of them moved or shared. A connection request asks for read " +
      "and write by adding ?access=write to the URL.",
  grantable: true,
};

/**
 * A selected Drive folder or shared-drive root, exposed through direct-child navigation, with its
 * direct children's comments; with read and write access, edits of Docs, Sheets and Slides,
 * comment writes, sharing, moves and renames within it, and renaming the folder itself unless it
 * is the top level of My Drive or a shared drive. Creating one (see
 * GatekeeperVendor.createResource()) makes an empty folder where its approver chooses.
 */
export const GOOGLE_DRIVE_FOLDER_RESOURCE: SupportedResource = {
  id: "drive-folder",
  hasAccessDescription: true,
  urlPattern: "https://drive.google.com/drive/folders/:folderId",
  title: "Google Drive Folder",
  description:
      "Browse a selected folder or shared drive, search its direct children, and read native " +
      "Google Docs, Sheets and Slides, PDFs as text, any other file's content as bytes, and " +
      "comments. A read and write connection also lets agents edit its Docs, spreadsheets and " +
      "presentations, comment on its files, move them within it, rename them or the selected " +
      "folder itself (except the top level of My Drive or a shared drive) and change who they " +
      "are shared with, each with your approval; a connection request asks for one by adding " +
      "?access=write to the URL.",
  grantable: true,
  creatable: true,
  creationConfigurator: true,
  creationConfigurationDescription: CREATION_FOLDER,
  groupedWith: "drive",
};

/**
 * Metadata, comments and content of one immutable Drive file; with read and write access, edits
 * of a Doc, spreadsheet or presentation, comment writes, sharing and renaming it.
 */
export const GOOGLE_DRIVE_FILE_RESOURCE: SupportedResource = {
  id: "drive-file",
  hasAccessDescription: true,
  urlPattern: "https://drive.google.com/file/d/:fileId/view",
  title: "Google Drive File",
  description:
      "Read metadata, comments and, for a native Google Doc, Sheet or Slides presentation, " +
      "content from one Drive file, its text when it is a PDF, or otherwise its content as " +
      "bytes. A read and write connection also lets agents edit the file when it is a Doc, " +
      "spreadsheet or presentation, comment on it, rename it and change who it is shared with, " +
      "each with your approval; a connection request asks for one by adding ?access=write to " +
      "the URL.",
  grantable: true,
  groupedWith: "drive",
};

/**
 * The resources an account connected before per-resource scope tracking implicitly received.
 *
 * Frozen. Adding an entry short-circuits `ensureResources`, so a legacy account would be reported
 * as already holding a grant it never made and would never be re-prompted for consent.
 */
export const LEGACY_GRANTED_RESOURCE_URL_PATTERNS = [
  GMAIL_RESOURCE.urlPattern,
  GOOGLE_DOC_RESOURCE.urlPattern,
  BIGQUERY_RESOURCE.urlPattern,
];

/**
 * The resources whose grant may still be *inferred* from the OAuth scopes an account holds.
 *
 * Frozen, and for a sharper reason than the list above. Inference cannot tell a resource the user
 * chose from one that merely shares a scope with it: `drive.metadata.readonly` is requested by the
 * Docs and Sheets *pickers*, so inferring from it reports a whole-account Drive grant that nobody
 * made — `ensureResources` then skips the consent screen and the account really does hold the
 * scope to back it. Accounts connected since grants became recorded say what they consented to;
 * this list is only the fallback for the ones that didn't, so every resource added after it must
 * stay out.
 */
export const SCOPE_DERIVED_RESOURCE_URL_PATTERNS = [
  GMAIL_RESOURCE.urlPattern,
  GOOGLE_DOC_RESOURCE.urlPattern,
  GOOGLE_SHEETS_RESOURCE.urlPattern,
  GOOGLE_CALENDAR_RESOURCE.urlPattern,
  BIGQUERY_RESOURCE.urlPattern,
];

/**
 * Scopes that still prove a scope-only account chose a resource whose requirements have since grown.
 *
 * Only scopes no other resource has ever requested belong here, so holding them cannot be a side
 * effect of some other grant. Calendar's are its scopes from before it needed free/busy.
 */
const SCOPE_DERIVED_INTENT_SCOPES: Partial<Record<string, readonly string[]>> = {
  [GOOGLE_CALENDAR_RESOURCE.urlPattern]: [
    "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
    "https://www.googleapis.com/auth/calendar.events",
  ],
};

/**
 * The user scopes the Chat resources need.
 *
 * `chat.messages` rather than the narrower `chat.messages.readonly` plus `chat.messages.create`
 * because the binding also edits messages and can undo its own sends, which need the combined
 * scope; it covers reactions too. Only the account resource adds `chat.users.readstate.readonly`,
 * for its `unreadOnly` search filter, and what starting a conversation needs: `chat.spaces.create`
 * (not `chat.spaces`, which could also rename and reconfigure conversations) and
 * `directory.readonly`, to find people and to confirm they belong to the organization.
 */
const CHAT_SCOPES = [
  "https://www.googleapis.com/auth/chat.spaces.readonly",
  "https://www.googleapis.com/auth/chat.messages",
  "https://www.googleapis.com/auth/chat.memberships.readonly",
];

/** The OAuth scopes each grantable resource needs. */
export const RESOURCE_SCOPES: {resource: SupportedResource, scopes: string[]}[] = [
  {
    resource: GMAIL_RESOURCE,
    scopes: [
      "https://www.googleapis.com/auth/gmail.labels",
      "https://www.googleapis.com/auth/gmail.modify",
    ],
  },
  {
    resource: GOOGLE_GROUP_RESOURCE,
    scopes: ["https://www.googleapis.com/auth/cloud-identity.groups.readonly"],
  },
  {
    resource: GOOGLE_DOC_RESOURCE,
    scopes: [
      "https://www.googleapis.com/auth/documents",
      // Read-only Drive file metadata, so the Drive picker can browse to the document.
      "https://www.googleapis.com/auth/drive.metadata.readonly",
    ],
  },
  {
    resource: GOOGLE_SHEETS_RESOURCE,
    scopes: [
      "https://www.googleapis.com/auth/spreadsheets",
      // Read-only Drive file metadata, so the Drive picker can browse to the spreadsheet.
      "https://www.googleapis.com/auth/drive.metadata.readonly",
    ],
  },
  {
    resource: GOOGLE_SLIDES_RESOURCE,
    scopes: [
      "https://www.googleapis.com/auth/presentations",
      // Read-only Drive file metadata, so the Drive picker can browse to the presentation.
      "https://www.googleapis.com/auth/drive.metadata.readonly",
    ],
  },
  {
    resource: GOOGLE_CALENDAR_RESOURCE,
    scopes: [
      // Read-only calendar list, used to power the calendar picker when connecting a calendar.
      "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
      "https://www.googleapis.com/auth/calendar.events",
      // Free/busy, which `calendar.events` does not cover: Google refuses `freeBusy.query` without
      // this, `calendar.freebusy` (the account's own calendars only), or a whole-calendar scope.
      "https://www.googleapis.com/auth/calendar.events.freebusy",
    ],
  },
  {
    resource: GOOGLE_DRIVE_RESOURCE,
    scopes: [
      // File content, not only metadata, so PDFs and other files can be downloaded.
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/documents.readonly",
      "https://www.googleapis.com/auth/spreadsheets.readonly",
      "https://www.googleapis.com/auth/presentations.readonly",
    ],
  },
  {
    resource: GOOGLE_DRIVE_FOLDER_RESOURCE,
    scopes: [
      // File content, not only metadata, so PDFs and other files can be downloaded.
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/documents.readonly",
      "https://www.googleapis.com/auth/spreadsheets.readonly",
      "https://www.googleapis.com/auth/presentations.readonly",
    ],
  },
  {
    resource: GOOGLE_DRIVE_FILE_RESOURCE,
    scopes: [
      // File content, not only metadata, so PDFs and other files can be downloaded.
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/documents.readonly",
      "https://www.googleapis.com/auth/spreadsheets.readonly",
      "https://www.googleapis.com/auth/presentations.readonly",
    ],
  },
  // Every Chat resource requests the same scopes: Google grants Chat authority per API, not per
  // space, so narrowing to one conversation or thread is enforced by the binding rather than by
  // consent.
  // Every scope here is a user scope; `chat.bot`, `chat.app.*`, `chat.admin.*`, `chat.import`
  // and `chat.delete` are all deliberately absent.
  {
    resource: GOOGLE_CHAT_RESOURCE,
    scopes: [
      ...CHAT_SCOPES,
      "https://www.googleapis.com/auth/chat.users.readstate.readonly",
      "https://www.googleapis.com/auth/chat.spaces.create",
      "https://www.googleapis.com/auth/directory.readonly",
    ],
  },
  {
    resource: GOOGLE_CHAT_SPACE_RESOURCE,
    scopes: CHAT_SCOPES,
  },
  {
    resource: GOOGLE_CHAT_THREAD_RESOURCE,
    scopes: CHAT_SCOPES,
  },
  {
    resource: GOOGLE_CHAT_APP_SPACE_RESOURCE,
    scopes: CHAT_SCOPES,
  },
  {
    resource: BIGQUERY_RESOURCE,
    scopes: [
      // `bigquery` (not `bigquery.readonly`): dry-runs go through `jobs.insert` for scope
      // enforcement, which `readonly` doesn't permit. Read-only is enforced at the API layer.
      "https://www.googleapis.com/auth/bigquery",
    ],
  },
  {
    resource: GOOGLE_TASK_LIST_RESOURCE,
    scopes: [
      "https://www.googleapis.com/auth/tasks",
    ],
  },
  {
    resource: GOOGLE_TASKS_RESOURCE,
    scopes: [
      "https://www.googleapis.com/auth/tasks",
    ],
  },
];

/**
 * Wider Drive grants. `drive.readonly` is requested by the Drive resources, by
 * {@link OFFICE_IMPORT_GRANT} and by {@link SHARED_DRIVES_GRANT}; full `drive` belongs only to
 * {@link DRIVE_WRITES_GRANT}, and in {@link SCOPE_COVERED_BY} it truthfully subsumes the narrow
 * requirements.
 */
const DRIVE_READONLY_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const DRIVE_READWRITE_SCOPE = "https://www.googleapis.com/auth/drive";
const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";

/**
 * The grant that lets a connect dialog copy a Drive Office file into a native Google file:
 * `drive.readonly` to see and read a source this OAuth client did not create, and `drive.file` to
 * create the copy.
 *
 * A private grant, not a resource: it is absent from {@link SUPPORTED_RESOURCES}, so nothing lists,
 * offers or binds it, and only the configurators' Convert button asks for it. Its scopes reach
 * Drive content beyond any bound resource, so binding scope is enforced by the gatekeepers' code.
 */
export const OFFICE_IMPORT_GRANT = "https://docs.google.com/import";

/**
 * The grant that lets the Drive picker list the shared drives this account belongs to:
 * `drives.list` accepts only `drive.readonly` or `drive`.
 *
 * Private, as {@link OFFICE_IMPORT_GRANT} is, and asked for only by the picker's Allow access
 * button, so an account that never opens Shared drives is never asked for it. The picker uses it
 * for nothing but that listing, and binding scope stays enforced by the gatekeepers' code.
 */
export const SHARED_DRIVES_GRANT = "https://drive.google.com/drive/shared-drives";

/**
 * The grant that lets the gatekeeper put what a creation makes where its approver chose:
 * `drive.file`, which reaches only files this OAuth client created or the user opened or shared
 * with it. A new Doc, Sheet or Presentation is made in My Drive and then moved into the chosen
 * folder; a new folder is made in place, My Drive included.
 *
 * Private, as {@link OFFICE_IMPORT_GRANT} is, and asked for only by the creation configurator, so
 * an approver who keeps a new Doc, Sheet or Presentation in My Drive is never asked for it. One
 * whose Drive consent allowed {@link DRIVE_WRITES_GRANT} holds it already.
 */
export const CREATED_FILES_GRANT = "https://drive.google.com/drive/created-files";

/**
 * The grant that lets a read and write Drive binding change files: full `drive`, because comment
 * writes, sharing, moves and renames need it and `drive.file` does not reach a file picked in
 * Drive.
 *
 * Private, as {@link OFFICE_IMPORT_GRANT} is. Every consent that asks for a Google Drive resource
 * asks for it too ({@link withDriveWrites}); the Drive connect dialog's Allow changes action asks
 * for it on an account whose consent left it out. Declining it leaves the Drive resources granted
 * and read-only. Once a consent asking for it has completed the grant is recorded, granted or not,
 * so every later consent for the account asks for full `drive` again. One grant covers every Drive
 * write.
 * The token it yields reaches every file the account can, so a binding's scope and access level
 * stay enforced by the gatekeeper's code. Its scope also covers, through {@link SCOPE_COVERED_BY},
 * the `spreadsheets`, `drive.file` and `drive.readonly` requirements of the resources the account
 * has recorded and of every private grant, which then count as held.
 */
export const DRIVE_WRITES_GRANT = "https://drive.google.com/drive/writes";

/**
 * The grant a Google Group connection reads the owner's mail with: `gmail.readonly`, since the
 * binding only reads. Private, as {@link OFFICE_IMPORT_GRANT} is, and asked for only by the Google
 * Group dialog's Allow access button, from an owner who holds no Gmail Mailbox grant; one who does
 * is never asked, since that grant's scopes read mail too.
 */
export const GROUP_MAIL_GRANT = "https://groups.google.com/mail";

/** Grants requested and recorded like resources, but never bindable or shown to the Workshop. */
const PRIVATE_GRANT_SCOPES: {urlPattern: string, scopes: string[]}[] = [
  { urlPattern: OFFICE_IMPORT_GRANT, scopes: [DRIVE_READONLY_SCOPE, DRIVE_FILE_SCOPE] },
  { urlPattern: SHARED_DRIVES_GRANT, scopes: [DRIVE_READONLY_SCOPE] },
  { urlPattern: CREATED_FILES_GRANT, scopes: [DRIVE_FILE_SCOPE] },
  { urlPattern: DRIVE_WRITES_GRANT, scopes: [DRIVE_READWRITE_SCOPE] },
  { urlPattern: GROUP_MAIL_GRANT, scopes: ["https://www.googleapis.com/auth/gmail.readonly"] },
];

/** Every grant's scopes, resources first: what consent asks for and what coverage is checked on. */
const GRANT_SCOPES = [
  ...RESOURCE_SCOPES.map(({resource, scopes}) => ({urlPattern: resource.urlPattern, scopes})),
  ...PRIVATE_GRANT_SCOPES,
];

const DRIVE_RESOURCE_PATTERNS = new Set([
  GOOGLE_DRIVE_RESOURCE.urlPattern,
  GOOGLE_DRIVE_FOLDER_RESOURCE.urlPattern,
  GOOGLE_DRIVE_FILE_RESOURCE.urlPattern,
]);

/** Every grantable resource, in declaration order. */
export const SUPPORTED_RESOURCES: SupportedResource[] = RESOURCE_SCOPES.map(entry => entry.resource);

/**
 * The grantable resources this deployment offers: every one but the Chat bot unless the deployment
 * has configured the Chat app.
 */
export function supportedResources(chatAppConfigured: boolean): SupportedResource[] {
  return chatAppConfigured
    ? SUPPORTED_RESOURCES
    : SUPPORTED_RESOURCES.filter(resource => resource !== GOOGLE_CHAT_APP_SPACE_RESOURCE);
}

const KNOWN_RESOURCE_PATTERNS = new Set(GRANT_SCOPES.map(entry => entry.urlPattern));
const PRIVATE_GRANT_PATTERNS = new Set(PRIVATE_GRANT_SCOPES.map(entry => entry.urlPattern));

/** Whether `pattern` is a private grant, which an account description leaves out. */
export function isPrivateGrant(pattern: string): boolean {
  return PRIVATE_GRANT_PATTERNS.has(pattern);
}

/**
 * Former `urlPattern`s of live resources, so a grant recorded under one is read under its new name.
 * Only this gatekeeper's own records are translated. The Workshop keeps a resource type's
 * `urlPattern` elsewhere too, compared exactly: an admin's opt-out saved under a former name no
 * longer disables the resource, and a blueprint binding saved under one finds no account for it.
 */
const RENAMED_RESOURCE_PATTERNS: Record<string, string> = {
  "https://chat.google.com/room/:spaceId": GOOGLE_CHAT_SPACE_RESOURCE.urlPattern,
  "https://chat.google.com/room/:spaceId/:threadId": GOOGLE_CHAT_THREAD_RESOURCE.urlPattern,
};

/** Whether an account's recorded grant includes any Google Drive resource. */
export function hasDriveResourceGrant(resourceUrlPatterns: readonly string[]): boolean {
  return resourceUrlPatterns.some(pattern => DRIVE_RESOURCE_PATTERNS.has(pattern));
}

/**
 * What a consent asks for: `resourceUrlPatterns`, and with any Google Drive resource among them
 * also {@link DRIVE_WRITES_GRANT}, so a Drive account can make read and write connections without a
 * second consent. A read and write binding's scope and access level stay enforced in code.
 */
export function withDriveWrites(resourceUrlPatterns: readonly string[]): string[] {
  return hasDriveResourceGrant(resourceUrlPatterns)
    ? [...new Set([...resourceUrlPatterns, DRIVE_WRITES_GRANT])]
    : [...resourceUrlPatterns];
}

/** Rejects any pattern that is not a known grantable resource or private grant. */
export function validateResourceUrlPatterns(resourceUrlPatterns: readonly string[]): void {
  let unknown = resourceUrlPatterns.filter(pattern => !KNOWN_RESOURCE_PATTERNS.has(pattern));
  if (unknown.length > 0) {
    throw new Error(`Unknown grantable resource URL pattern(s): ${unknown.join(", ")}`);
  }
}

/** The OAuth scopes required by the explicit grantable resource and private grant `urlPattern`s. */
export function resourceUrlPatternsToOAuthScopes(resourceUrlPatterns: readonly string[]): string[] {
  validateResourceUrlPatterns(resourceUrlPatterns);

  let scopes = new Set<string>(IDENTITY_SCOPES);
  for (let entry of GRANT_SCOPES) {
    if (resourceUrlPatterns.includes(entry.urlPattern)) {
      for (let scope of entry.scopes) scopes.add(scope);
    }
  }
  return [...scopes];
}

/**
 * Scopes that subsume each required scope, so a wider grant still covers a resource.
 *
 * Declared as data beside {@link RESOURCE_SCOPES} rather than as branches: a missing implication
 * reads as an ungranted resource and silently hides a configurator, so the next readonly/readwrite
 * pair should be a row here and nothing else.
 */
const SCOPE_COVERED_BY: Record<string, readonly string[]> = {
  "https://www.googleapis.com/auth/drive.metadata.readonly": [
    "https://www.googleapis.com/auth/drive.metadata", DRIVE_READONLY_SCOPE, DRIVE_READWRITE_SCOPE,
  ],
  "https://www.googleapis.com/auth/documents.readonly": [
    "https://www.googleapis.com/auth/documents", DRIVE_READONLY_SCOPE, DRIVE_READWRITE_SCOPE,
  ],
  "https://www.googleapis.com/auth/spreadsheets.readonly": [
    "https://www.googleapis.com/auth/spreadsheets", DRIVE_READONLY_SCOPE, DRIVE_READWRITE_SCOPE,
  ],
  "https://www.googleapis.com/auth/presentations.readonly": [
    "https://www.googleapis.com/auth/presentations", DRIVE_READONLY_SCOPE, DRIVE_READWRITE_SCOPE,
  ],
  "https://www.googleapis.com/auth/spreadsheets": [DRIVE_READWRITE_SCOPE],
  [DRIVE_READONLY_SCOPE]: [DRIVE_READWRITE_SCOPE],
  [DRIVE_FILE_SCOPE]: [DRIVE_READWRITE_SCOPE],
  "https://www.googleapis.com/auth/calendar.events.freebusy": [
    "https://www.googleapis.com/auth/calendar", "https://www.googleapis.com/auth/calendar.readonly",
  ],
  "https://www.googleapis.com/auth/chat.spaces.readonly": [
    "https://www.googleapis.com/auth/chat.spaces",
  ],
  "https://www.googleapis.com/auth/chat.spaces.create": [
    "https://www.googleapis.com/auth/chat.spaces",
  ],
  "https://www.googleapis.com/auth/chat.memberships.readonly": [
    "https://www.googleapis.com/auth/chat.memberships",
  ],
  "https://www.googleapis.com/auth/chat.users.readstate.readonly": [
    "https://www.googleapis.com/auth/chat.users.readstate",
  ],
  "https://www.googleapis.com/auth/cloud-identity.groups.readonly": [
    "https://www.googleapis.com/auth/cloud-identity.groups",
  ],
  "https://www.googleapis.com/auth/gmail.readonly": [
    "https://www.googleapis.com/auth/gmail.modify", "https://mail.google.com/",
  ],
};

function oauthScopeCovers(required: string, granted: ReadonlySet<string>): boolean {
  return granted.has(required) ||
    (SCOPE_COVERED_BY[required]?.some(scope => granted.has(scope)) ?? false);
}

/**
 * The subset of `resourceUrlPatterns` whose every OAuth scope is present in `grantedOAuthScopes`.
 *
 * Fails closed, so a scope the user declined at the consent screen, or dropped on a later
 * reconnect, retracts the grant that needed it.
 */
export function resourcesCoveredByScopes(
    resourceUrlPatterns: readonly string[],
    grantedOAuthScopes: readonly string[]): string[] {
  let granted = new Set(grantedOAuthScopes);
  let requested = new Set(resourceUrlPatterns);
  return GRANT_SCOPES
      .filter(entry => requested.has(entry.urlPattern) &&
                       entry.scopes.every(scope => oauthScopeCovers(scope, granted)))
      .map(entry => entry.urlPattern);
}

/**
 * One connected account's recorded consent, as stored on its Durable Object.
 *
 * Three generations of account, newest first. An account that consented since grants became
 * recorded states both fields. An account that recorded scopes but not resources states only
 * `oauthScopes`. An account from before scope tracking states neither.
 */
export type RecordedResourceGrant = {
  /** Stable type IDs (or a private grant selector), written by upgraded accounts. */
  resourceTypeIds?: readonly string[];
  /** The resource `urlPattern`s the user chose, when the account recorded them. */
  resourceUrlPatterns?: readonly string[];
  /** The OAuth scopes Google returned, when the account recorded them. */
  oauthScopes?: readonly string[];
};

/**
 * Every resource this account is known to have consented to, as a reconnect must re-request it.
 *
 * This is the set a reconnect or scope expansion must ask Google for. Filtering a *recorded* intent
 * through the current scopes would silently drop a resource whose scope requirements have grown
 * since it was granted, and the consent screen would then request only what the account already
 * holds, leaving that binding permanently unusable.
 *
 * The two fallbacks are the frozen lists above, for the account generations that recorded less. The
 * scope-only generation is filtered by its own scopes, because there the list is an *inference* and
 * not a statement of intent: unfiltered, a Gmail-only account reconnecting would be asked to grant
 * writable Docs, writable Calendar, Sheets and BigQuery, and would have them recorded once it
 * accepted. That generation can express an outgrown grant only through
 * {@link SCOPE_DERIVED_INTENT_SCOPES}; otherwise a resource whose scopes it no longer covers is
 * indistinguishable from one it never held, so there is nothing to keep.
 *
 * A `urlPattern` a later deploy renamed is read under its new name. One it retired is dropped: it
 * maps to no scopes, so requesting it would throw and take the reconnect that repairs the account
 * down with it.
 */
export function recordedResourceUrlPatterns(grant: RecordedResourceGrant): string[] {
  if (grant.resourceTypeIds !== undefined) {
    return grant.resourceTypeIds.flatMap(id => {
      if (isPrivateGrant(id)) return [id];
      const resource = findResourceType(SUPPORTED_RESOURCES, id);
      return resource ? [resource.urlPattern] : [];
    });
  }
  if (grant.resourceUrlPatterns !== undefined) {
    return grant.resourceUrlPatterns
        .map(pattern => RENAMED_RESOURCE_PATTERNS[pattern] ?? pattern)
        .filter(pattern => KNOWN_RESOURCE_PATTERNS.has(pattern));
  }
  if (grant.oauthScopes === undefined) return [...LEGACY_GRANTED_RESOURCE_URL_PATTERNS];
  let granted = new Set(grant.oauthScopes);
  let covered = new Set(
    resourcesCoveredByScopes(SCOPE_DERIVED_RESOURCE_URL_PATTERNS, grant.oauthScopes));
  return SCOPE_DERIVED_RESOURCE_URL_PATTERNS.filter(pattern => covered.has(pattern) ||
    (SCOPE_DERIVED_INTENT_SCOPES[pattern]?.every(scope => granted.has(scope)) ?? false));
}

/**
 * The subset of {@link recordedResourceUrlPatterns} whose every OAuth scope is currently held, and
 * every private grant whose scopes are held, recorded or not: a private grant asks for nothing but
 * scopes, so an account that allowed full `drive` is not asked again for the `drive.file` of
 * {@link CREATED_FILES_GRANT}.
 *
 * This is what `ensureResources` decides against, so it fails closed: a scope the user declined,
 * or one a resource gained after it was granted, retracts the grant that needed it and re-prompts.
 */
export function grantedResourceUrlPatterns(grant: RecordedResourceGrant): string[] {
  if (grant.oauthScopes === undefined) return [...LEGACY_GRANTED_RESOURCE_URL_PATTERNS];
  return resourcesCoveredByScopes(
    [...recordedResourceUrlPatterns(grant), ...PRIVATE_GRANT_PATTERNS], grant.oauthScopes);
}

/** The query parameter of a Drive resource URL that carries the connection's access level. */
export const DRIVE_ACCESS_PARAM = "access";

/**
 * The access level a Drive resource URL can ask for beyond the default: read and write. A URL
 * without it, or with any other value, is read-only.
 */
export type DriveAccessLevel = "write";

/** A resource URL resolved to the binding parameters its gatekeeper takes. */
export type ResourceTarget =
  | { kind: "gmail"; searchQuery?: string; labelName?: string }
  | { kind: "group"; groupAddress: string; outsideSenders?: true }
  | { kind: "doc"; documentId: string }
  | { kind: "sheets"; spreadsheetId: string }
  | { kind: "slides"; presentationId: string }
  | { kind: "calendar"; calendarId: string; availabilityMode: CalendarAvailabilityMode; readOnly: boolean }
  | {
      kind: "bigquery"; projectId: string; datasetId?: string; tableId?: string;
      /** Where query jobs run and are billed when not the data's own project (see parseBigQueryUrl). */
      queryProjectId?: string;
    }
  /** All of Drive, a folder or a file: read and write when `access` is set, read-only without it. */
  | { kind: "driveAccount"; access?: DriveAccessLevel }
  | { kind: "driveFolder"; folderId: string; access?: DriveAccessLevel }
  | { kind: "driveFile"; fileId: string; access?: DriveAccessLevel }
  | { kind: "chatAccount" }
  | { kind: "chatSpace"; spaceId: string }
  | { kind: "chatThread"; spaceId: string; threadId: string }
  /**
   * The Chat app answering in one conversation, signed `displayName`, prompted by anyone there, or,
   * with `allowedAskers` (`users/{id}` names), only by its owner and those people: by @mentioning
   * the app, or, with `listenAll`, by any message they write.
   */
  | { kind: "chatAppSpace"; spaceId: string; displayName: string; allowedAskers?: readonly string[]; listenAll?: true }
  | { kind: "tasksAccount" }
  | { kind: "taskList"; listId: string };

/** The grantable resource each {@link ResourceTarget} kind belongs to. */
export const RESOURCE_BY_KIND: Record<ResourceTarget["kind"], SupportedResource> = {
  gmail: GMAIL_RESOURCE,
  group: GOOGLE_GROUP_RESOURCE,
  doc: GOOGLE_DOC_RESOURCE,
  sheets: GOOGLE_SHEETS_RESOURCE,
  slides: GOOGLE_SLIDES_RESOURCE,
  calendar: GOOGLE_CALENDAR_RESOURCE,
  bigquery: BIGQUERY_RESOURCE,
  driveAccount: GOOGLE_DRIVE_RESOURCE,
  driveFolder: GOOGLE_DRIVE_FOLDER_RESOURCE,
  driveFile: GOOGLE_DRIVE_FILE_RESOURCE,
  chatAccount: GOOGLE_CHAT_RESOURCE,
  chatSpace: GOOGLE_CHAT_SPACE_RESOURCE,
  chatThread: GOOGLE_CHAT_THREAD_RESOURCE,
  chatAppSpace: GOOGLE_CHAT_APP_SPACE_RESOURCE,
  tasksAccount: GOOGLE_TASKS_RESOURCE,
  taskList: GOOGLE_TASK_LIST_RESOURCE,
};

/** A Drive binding's target: all of Drive, a folder or a file, with its access level. */
export type DriveResourceTarget =
    Extract<ResourceTarget, { kind: "driveAccount" | "driveFolder" | "driveFile" }>;

/**
 * The resource URL of a Drive target, which {@link parseResourceUrl} reads back into the same
 * target: the natural Drive URL, with `?access=write` for a read and write one.
 */
export function driveResourceUrl(target: DriveResourceTarget): string {
  let url: string;
  switch (target.kind) {
    case "driveAccount": url = GOOGLE_DRIVE_RESOURCE.urlPattern; break;
    case "driveFolder":
      url = `https://drive.google.com/drive/folders/${encodeURIComponent(target.folderId)}`;
      break;
    case "driveFile":
      url = `https://drive.google.com/file/d/${encodeURIComponent(target.fileId)}/view`;
      break;
  }
  return target.access === "write" ? `${url}?${DRIVE_ACCESS_PARAM}=write` : url;
}

/** The resource kinds createResource() can make: Google's native editor files, and Drive folders. */
export type CreatableKind = "doc" | "sheets" | "slides" | "driveFolder";
/** Each kind's home page, which also stands for one not yet created. */
const CREATABLE_HOMES: Record<CreatableKind, string> = {
  doc: "https://docs.google.com/document/",
  sheets: "https://docs.google.com/spreadsheets/",
  slides: "https://docs.google.com/presentation/",
  driveFolder: "https://drive.google.com/drive/",
};
const CREATABLE_KINDS = Object.keys(CREATABLE_HOMES) as CreatableKind[];

/** The kind of the creatable resource type `resourceUrlPattern`, or an agent-readable refusal. */
export function creatableKind(resourceUrlPattern: string): CreatableKind {
  let kind = CREATABLE_KINDS.find(candidate => {
    let resource = RESOURCE_BY_KIND[candidate];
    return resource.urlPattern === resourceUrlPattern && resource.creatable;
  });
  if (kind) return kind;
  let types = CREATABLE_KINDS.map(candidate =>
      `${RESOURCE_BY_KIND[candidate].title} (${RESOURCE_BY_KIND[candidate].urlPattern})`);
  throw new Error(`Google can create only these resource types: ${types.join(", ")}.`);
}

/** A native file's or folder's canonical URL; with no `id`, its product's home page (one not yet created). */
export function nativeFileUrl(kind: CreatableKind, id?: string): string {
  let home = CREATABLE_HOMES[kind];
  if (id === undefined) return home;
  return kind === "driveFolder" ? `${home}folders/${id}` : `${home}d/${id}/edit`;
}

/**
 * Parses a bound resource URL into the target its gatekeeper needs.
 *
 * Throws on any URL that does not name a supported resource. There is deliberately no fallback
 * kind: the caller derives the resource — and hence the admin disable check and the recorded
 * `typeUrlPattern` — from what this returns, so guessing would mint a capability the URL never
 * described.
 */
export function parseResourceUrl(url: string): ResourceTarget {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Nothing of an unparseable string is safe to quote back.
    throw new Error("Not a valid resource URL.");
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`Google resource URLs must use https, not ${parsed.protocol}`);
  }

  switch (parsed.hostname) {
    case "mail.google.com": return parseGmailUrl(parsed);
    case "groups.google.com": return parseGroupsUrl(parsed);
    case "docs.google.com": return parseDocsUrl(parsed);
    case "calendar.google.com": return parseCalendarUrl(parsed);
    case BIGQUERY_HOST: return parseBigQueryUrl(parsed);
    case "drive.google.com": return parseDriveUrl(parsed);
    case "chat.google.com": return parseChatUrl(parsed);
    case "tasks.google.com": return parseTasksUrl(parsed);
  }
  throw new Error(`Unsupported Google resource URL host: ${parsed.hostname}`);
}

/**
 * How much of a resource URL is safe to name in an error.
 *
 * A resource URL is caller-supplied and its tail is the sensitive part: a Gmail hash carries a
 * search query, and `href` retains any embedded credentials. These errors reach the Workshop UI and
 * are logged by their catchers, so only the host and path travel. The path still names a document
 * id, which is what makes the error worth reading at all -- but an id the caller just supplied and
 * the recorded binding will hold anyway, not a secret this adds to the trail.
 */
function describeUrl(parsed: URL): string {
  return `${parsed.hostname}${parsed.pathname}`;
}

/**
 * Gmail's own UI writes a hash of `#inbox`, `#search/<query>` or `#label/<name>`.
 *
 * The label is kept as an opaque name and resolved once to a persisted stable ID by the Gmail
 * gatekeeper, so label text can never be interpreted as search syntax or retarget after a rename.
 */
function parseGmailUrl(parsed: URL): ResourceTarget {
  let hash = parsed.hash;
  if (hash.startsWith("#search/")) {
    // Gmail encodes spaces in hash searches as `+`, which decodeURIComponent does not decode.
    let query = decodeURIComponent(hash.slice("#search/".length).replace(/\+/g, " "));
    validateGmailQueryForGrouping(query);
    return { kind: "gmail", searchQuery: query };
  }
  if (hash.startsWith("#label/")) {
    let labelName = decodeURIComponent(hash.slice("#label/".length));
    validateGmailLabelName(labelName);
    return { kind: "gmail", labelName };
  }
  if (hash && hash !== "#inbox") {
    throw new Error(
      "Unsupported Gmail view. Connect the inbox, an explicit search, or an explicit label.");
  }
  return { kind: "gmail" };
}

/** What a Google Group URL ends in when the group takes mail from outside its own domain. */
const GROUP_OUTSIDE_SENDERS = "?senders=anyone";

/**
 * A Workspace group's page in Google Groups, `/a/<domain>/g/<name>`, which is its address.
 * `?senders=anyone` says the group takes mail from outside its own domain, so such mail that
 * names the group is shown at once rather than only as a reply (see `gmail-group-admission.ts`);
 * without it the binding is the stricter one. The URL is the binding, so any other query string
 * and any fragment, which would make two spellings of one binding, is refused rather than ignored.
 */
function parseGroupsUrl(parsed: URL): ResourceTarget {
  if ((parsed.search && parsed.search !== GROUP_OUTSIDE_SENDERS) || parsed.hash) {
    throw new Error(
      `A Google Groups resource URL takes no query string but ${GROUP_OUTSIDE_SENDERS}, and no fragment.`);
  }
  if (parsed.pathname.startsWith("/g/")) {
    throw new Error(
      "Only Workspace groups, at groups.google.com/a/<domain>/g/<name>, can be connected.");
  }
  let match = /^\/a\/([^/]+)\/g\/([^/]+)\/?$/.exec(parsed.pathname);
  if (!match) throw new Error(`Unsupported Google Groups resource URL: ${describeUrl(parsed)}`);
  let groupAddress = `${decodeURIComponent(match[2])}@${decodeURIComponent(match[1])}`.toLowerCase();
  validateGroupMemberAddress(groupAddress);
  return { kind: "group", groupAddress, ...(parsed.search ? { outsideSenders: true as const } : {}) };
}

/**
 * The resource URL of the Google Group at `address`, taking mail from outside its domain or not,
 * as {@link parseResourceUrl} reads it back.
 */
export function groupResourceUrl(address: string, outsideSenders = false): string {
  validateGroupMemberAddress(address);
  let at = address.lastIndexOf("@");
  return `https://groups.google.com/a/${encodeURIComponent(address.slice(at + 1))}/g/` +
    encodeURIComponent(address.slice(0, at)) + (outsideSenders ? GROUP_OUTSIDE_SENDERS : "");
}

function parseDocsUrl(parsed: URL): ResourceTarget {
  // Every form is /<type>/d/<id>/..., so the id is always the third segment.
  let id = parsed.pathname.split("/")[3];
  if (parsed.pathname.startsWith("/document/d/")) {
    if (!id) throw new Error("Invalid Google Docs URL: no document ID found");
    return { kind: "doc", documentId: id };
  }
  if (parsed.pathname.startsWith("/spreadsheets/d/")) {
    if (!id) throw new Error("Invalid Google Sheets URL: no spreadsheet ID found");
    return { kind: "sheets", spreadsheetId: id };
  }
  if (parsed.pathname.startsWith("/presentation/d/")) {
    if (!id) throw new Error("Invalid Google Slides URL: no presentation ID found");
    return { kind: "slides", presentationId: id };
  }
  throw new Error(`Unsupported Google Docs resource URL: ${describeUrl(parsed)}`);
}

function parseCalendarUrl(parsed: URL): ResourceTarget {
  if (!parsed.pathname.startsWith("/calendar/")) {
    throw new Error(`Unsupported Google Calendar resource URL: ${describeUrl(parsed)}`);
  }
  let calendarId = decodeURIComponent(parsed.pathname.split("/")[2] ?? "");
  if (!calendarId) {
    throw new Error("Invalid Google Calendar URL: no calendar ID found");
  }
  if (calendarId === "primary") {
    throw new Error(
      "Google Calendar bindings must use a stable calendar ID, not the account-relative " +
      "\"primary\" alias.");
  }
  // Least privilege unless the URL explicitly opts into all calendars.
  let availabilityMode: CalendarAvailabilityMode =
      parsed.searchParams.get("availability") === "allVisible" ? "allVisible" : "thisCalendar";
  // A connection changes events where the account can edit them unless the URL keeps it to reading,
  // as every Calendar URL did before connections could be read-only. Any other access is refused,
  // as either guess could give the wrong one.
  let access = parsed.searchParams.getAll("access");
  if (access.length > 1 || access.length === 1 && access[0] !== "read" && access[0] !== "write") {
    throw new Error('A Google Calendar URL\'s access must be "read" or "write", given at most once.');
  }
  let readOnly = access[0] === "read";
  return { kind: "calendar", calendarId, availabilityMode, readOnly };
}

/**
 * A Drive URL names all of Drive, a folder or a file by its path. `?access=write` asks for a read
 * and write connection; without it, or with any other value, the connection is read-only, the
 * least privilege. Every other query parameter is ignored.
 */
function parseDriveUrl(parsed: URL): ResourceTarget {
  let access: { access?: DriveAccessLevel } =
      parsed.searchParams.get(DRIVE_ACCESS_PARAM) === "write" ? { access: "write" } : {};
  if (/^\/drive\/my-drive\/?$/.test(parsed.pathname)) return { kind: "driveAccount", ...access };

  let folder = /^\/drive\/folders\/([^/]+)\/?$/.exec(parsed.pathname);
  if (folder) return { kind: "driveFolder", folderId: decodeURIComponent(folder[1]), ...access };

  let file = /^\/file\/d\/([^/]+)\/view\/?$/.exec(parsed.pathname);
  if (file) return { kind: "driveFile", fileId: decodeURIComponent(file[1]), ...access };

  throw new Error(`Unsupported Google Drive resource URL: ${describeUrl(parsed)}`);
}

/**
 * Chat's own URLs carry a view path and a fragment, so the grant is keyed on the canonical form
 * the configurator mints: the bare host for the whole account, `/room/{space}` for one
 * conversation, `/room/{space}/{thread}` for one thread. A link Chat gives out to one of those
 * spells a direct message's `/room/` as `/dm/` and adds a `cls` view parameter, which names no
 * resource and is ignored, as is the message id that follows the thread's in a message's link; any
 * other query, or a fragment, is refused rather than guessed at. The ids are Chat's without their
 * `spaces/` and `threads/` prefixes, validated here because every downstream request interpolates
 * them into a path. A Chat bot URL (`/app/room/` or `/app/dm/`) may also carry one `askers`
 * parameter: the people besides the connection's owner who may prompt its gadget, as bare Chat user
 * IDs separated by commas, none (`?askers=`) for its owner alone. One naming a room may also carry
 * `mode=all`, for a gadget prompted by every message there rather than by @mentions alone.
 */
function parseChatUrl(parsed: URL): ResourceTarget {
  let app = /^\/app\/(room|dm)\/([^/]+)\/([^/]+)\/?$/.exec(parsed.pathname);
  let allowed = app ? ["cls", "askers", "mode"] : ["cls"];
  if (parsed.hash || [...parsed.searchParams.keys()].some(key => !allowed.includes(key))) {
    throw new Error("Google Chat resource URLs must not include fragments or query parameters other than " +
      `${new Intl.ListFormat("en").format(allowed)}.`);
  }
  if (/^\/?$/.test(parsed.pathname)) return { kind: "chatAccount" };

  if (app) {
    let askers = parsed.searchParams.getAll("askers");
    if (askers.length > 1) throw new Error("A Google Chat bot URL must not repeat askers.");
    let mode = parsed.searchParams.getAll("mode");
    if (mode.length > 1 || (mode.length === 1 && mode[0] !== "all")) {
      throw new Error('A Google Chat bot URL\'s mode must be "all", given at most once.');
    }
    if (mode.length === 1 && app[1] === "dm") {
      throw new Error("A Google Chat bot URL's mode applies only to rooms, not to a direct message with the app.");
    }
    return {
      kind: "chatAppSpace",
      spaceId: validateChatSpaceId(decodeURIComponent(app[2])),
      displayName: validateChatBotName(decodeURIComponent(app[3])),
      ...(askers.length === 1 ? { allowedAskers: parseChatBotAskers(askers[0]) } : {}),
      ...(mode.length === 1 ? { listenAll: true } : {}),
    };
  }

  let room = /^\/(?:room|dm)\/([^/]+)\/?$/.exec(parsed.pathname);
  if (room) {
    return { kind: "chatSpace", spaceId: validateChatSpaceId(decodeURIComponent(room[1])) };
  }

  let thread = /^\/(?:room|dm)\/([^/]+)\/([^/]+)(?:\/[^/]+)?\/?$/.exec(parsed.pathname);
  if (thread) {
    return {
      kind: "chatThread",
      spaceId: validateChatSpaceId(decodeURIComponent(thread[1])),
      threadId: validateChatThreadId(decodeURIComponent(thread[2])),
    };
  }

  throw new Error(`Unsupported Google Chat resource URL: ${describeUrl(parsed)}`);
}

/** The one query parameter a BigQuery resource URL may carry. */
export const BIGQUERY_QUERY_PROJECT_PARAM = "queryProject";

/**
 * A Google Cloud project ID as BigQuery accepts one in a job or table reference: the modern form
 * (`my-project`) or a legacy domain-scoped one (`example.com:my-project`). Every downstream request
 * interpolates it into a path, so anything else is refused here.
 */
const BIGQUERY_PROJECT_ID_RE = /^[a-z0-9][a-z0-9.-]{0,62}(?::[a-z0-9][a-z0-9-]{0,62})?$/;

/**
 * Synthetic URL: `/<projectId>[/<datasetId>[/<tableId>]]`, naming the data the connection reaches.
 * `?queryProject=<id>` names the project query jobs run in and are billed to when the account cannot
 * create jobs in the data's project, which BigQuery requires of every query but which a dataset
 * shared from another project never grants. The query project widens nothing: scope checks and
 * observer reporting stay on the data project. Naming the data project itself is the default, and
 * is dropped so the URL has one spelling.
 */
function parseBigQueryUrl(parsed: URL): ResourceTarget {
  if (parsed.hash || [...parsed.searchParams.keys()].some(key => key !== BIGQUERY_QUERY_PROJECT_PARAM)) {
    throw new Error(
        `BigQuery resource URLs must not include fragments or query parameters other than ` +
        `${BIGQUERY_QUERY_PROJECT_PARAM}.`);
  }

  let segments = parsed.pathname.split("/").filter(Boolean).map(s => decodeURIComponent(s));
  if (segments.length > 3) {
    throw new Error(
        "BigQuery resource URLs must be /<projectId>, /<projectId>/<datasetId>, " +
        "or /<projectId>/<datasetId>/<tableId>.");
  }
  let [projectId, datasetId, tableId] = segments;
  if (!projectId) {
    throw new Error("BigQuery resource URLs must include a project ID.");
  }
  if (tableId && !datasetId) {
    throw new Error("Cannot scope to a table without specifying a dataset.");
  }
  let queryProjectId = parsed.searchParams.get(BIGQUERY_QUERY_PROJECT_PARAM) ?? undefined;
  if (queryProjectId !== undefined && !BIGQUERY_PROJECT_ID_RE.test(queryProjectId)) {
    throw new Error(`"${BIGQUERY_QUERY_PROJECT_PARAM}" must be a Google Cloud project ID.`);
  }
  if (queryProjectId === projectId) queryProjectId = undefined;
  return { kind: "bigquery", projectId, datasetId, tableId, queryProjectId };
}

/**
 * Parses a Google Tasks resource URL:
 * - `https://tasks.google.com/` or `https://tasks.google.com/#` → whole account
 * - `https://tasks.google.com/#list/<listId>` → one concrete task list (`@default` is rejected so
 *   bindings always pin a concrete list ID resolved in the configurator).
 */
function parseTasksUrl(parsed: URL): ResourceTarget {
  if (parsed.pathname !== "/" || parsed.search !== "") {
    throw new Error(
      "Google Tasks resource URLs must be https://tasks.google.com/# or " +
      "https://tasks.google.com/#list/<listId>.",
    );
  }
  if (parsed.hash === "" || parsed.hash === "#") {
    return { kind: "tasksAccount" };
  }
  if (parsed.hash.startsWith("#list/")) {
    let rawId: string;
    try {
      rawId = decodeURIComponent(parsed.hash.slice("#list/".length));
    } catch {
      throw new Error("Invalid percent-encoding in Google Tasks list URL.");
    }
    if (rawId === "@default") {
      throw new Error(
        "Google Tasks list URL must use a concrete list ID, not \"@default\".",
      );
    }
    const listId = validateTaskListId(rawId);
    return { kind: "taskList", listId };
  }
  throw new Error(
    "Google Tasks resource URLs must be https://tasks.google.com/# or " +
    "https://tasks.google.com/#list/<listId>.",
  );
}
