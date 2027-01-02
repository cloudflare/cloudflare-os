# Gatekeeper Google

This Worker connects Gadgets to Google. It does two jobs with one Google OAuth client:

- **Sign-in.** With `google` in the deployment's `AUTH_GATEKEEPERS`, the login page offers "Continue
  with Google". Sign-in asks only for the identity scopes and reads the account's verified email. Its
  token is deleted after about two minutes, but not revoked at Google.
- **Connections.** A user connects a Google account and binds one of its resources: Gmail, a Google
  Group's mail, Docs, Sheets, Slides, Drive, Calendar, Chat, Tasks or BigQuery. Agents and gadgets
  reach it through a session whose writes wait for approval.

This file is about setting the gatekeeper up and running it. What each method does is in the
declarations agents see, `src/types.d.ts` and `src/*-types.d.ts`. How the code works, and where to
change it, is in [AGENTS.md](AGENTS.md).
[`plans/google-gatekeeper.md`](../../plans/google-gatekeeper.md) is the design record.

## Setting up Google OAuth

### 1. Create a Google Cloud project

In the [Google Cloud Console](https://console.cloud.google.com/), open the project menu, select
**New Project**, name it, and select it. Give each deployment its own project: Google revokes a
grant for a whole project, so two deployments in one project disconnect each other's accounts.

### 2. Enable the APIs

In **APIs & Services** > [**Library**](https://console.cloud.google.com/apis/library), enable the
APIs of the resources you want to offer.

| API | Needed for |
|---|---|
| Gmail API | Gmail and Google Group mail |
| Google Drive API | the file picker, Drive, and the scope checks of Docs, Sheets and Slides |
| Google Docs API, Google Sheets API, Google Slides API | those files, also when opened through Drive |
| Google Calendar API, Google Tasks API, BigQuery API | the resource each is named after |
| Google Chat API, People API | Chat, with the setup below; People gives names, and directory search in a whole-account connection |
| Cloud Identity API | Google Group connections; without it only that card reports an error |
| Google Workspace Events API, Cloud Pub/Sub API | [new-message hooks](#new-message-hooks) |

For Chat, also open the Google Chat API's **Configuration** tab, set an app name, avatar URL and
description, turn off **Interactive features**, and select **Save**. Without this reads work, but
Google refuses every send, edit and reaction.

### 3. Configure the consent screen

1. Open **APIs & Services** > **OAuth consent screen**.
2. Choose **External**, or **Internal** to admit only your own Google Workspace organization.
3. Enter an app name and the contact addresses it asks for.
4. The Scopes page can stay empty while the app is in Testing: each OAuth request names its own
   scopes. A verified app must list every scope it can request (see [Scopes](#scopes)).
5. While the app is in Testing, add every Google account that will connect or sign in as a **test
   user**. Google refuses everyone else.

A Testing app's refresh tokens expire after 7 days, so its connections must be reconnected weekly.
Publishing the app to production ends that. An app for users outside your organization that requests
sensitive or restricted scopes needs Google's verification. Google classes these as restricted:
`drive`, `drive.readonly`, `drive.metadata.readonly`, `gmail.modify` and `gmail.readonly`.
`cloud-identity.groups.readonly` is sensitive.

### 4. Create the OAuth client

1. Open **APIs & Services** > **Credentials** and select **Create Credentials** > **OAuth client
   ID**.
2. Choose **Web application**.
3. Add the authorized redirect URI:
   - local development: `http://localhost:8787/gatekeeper/google/oauth`
   - a deployment: `https://<host>/gatekeeper/google/oauth`
4. Select **Create** and copy the client ID and secret.

### 5. Give the Worker its credentials

Locally, create `packages/gatekeeper-google/.env`, which is gitignored:

```bash
CLIENT_ID=your-client-id.apps.googleusercontent.com
CLIENT_SECRET=your-client-secret
```

Or set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in the shell or the root `.dev.vars`. On a
deployment, set `CLIENT_ID` and `CLIENT_SECRET` on this Worker. The deploy wizard asks for them.

### 6. Offer sign-in (optional)

Add `google` to the deployment's `AUTH_GATEKEEPERS`, for example
`AUTH_GATEKEEPERS=cloudflare,google,github` in the root `.dev.vars`. Sign-in needs no API and no
scope beyond identity. In Testing, a user who signs in must still be a test user.

### 7. Check it

Start the dev server (see the root README), open a gadget, and select **+ New Connection** on its
**Connections** tab. Choose a Google resource and connect an account. Google warns that a Testing
app is unverified: select **Advanced**, then **Go to [app name] (unsafe)**. Pick what to connect and
ask the agent to use it. Accounts are listed, and removed, in the settings under the account menu.

## Scopes

Each connect card asks for the scopes of the types on it and nothing else. The Google Drive card
holds Drive, Docs, Sheets and Slides together, so connecting any of them asks for all four. Identity
(`openid`, `userinfo.email`, `userinfo.profile`) is always included. Consents add up: each request
sets `include_granted_scopes`, so an account's token carries all it was ever granted.

| Resource | Scopes |
|---|---|
| Gmail | `gmail.modify`, `gmail.labels` |
| Google Group | `cloud-identity.groups.readonly`, for the owner and for each member who opens a shared gadget |
| Google Doc | `documents`, `drive.metadata.readonly` |
| Google Sheet | `spreadsheets`, `drive.metadata.readonly` |
| Google Slides | `presentations`, `drive.metadata.readonly` |
| Drive account, folder or file | `drive.readonly`, `documents.readonly`, `spreadsheets.readonly`, `presentations.readonly` |
| Calendar | `calendar.calendarlist.readonly`, `calendar.events`, `calendar.events.freebusy` |
| Chat | `chat.spaces.readonly`, `chat.messages`, `chat.memberships.readonly` |
| Whole-account Chat, in addition | `chat.users.readstate.readonly`, `chat.spaces.create`, `directory.readonly` |
| Tasks | `tasks` |
| BigQuery | `bigquery` |

Five more grants are private to the gatekeeper: the Workshop does not list them, and the admin page
cannot switch them off. A verified app must list their scopes too.

| Grant | Scopes | Asked for when |
|---|---|---|
| Drive writes | `drive` | with every Drive resource, or by **Allow changes** in the Drive dialog |
| Created files | `drive.file` | an approver creates a Drive folder, or puts another new file in one; or a user saves a file to Drive |
| Office import | `drive.readonly`, `drive.file` | **Convert** is selected for an Office file |
| Shared drives | `drive.readonly` | **Allow access** is selected under Shared drives in the picker |
| Group mail | `gmail.readonly` | **Allow access** is selected in the Google Group dialog |

- **`drive` reaches every file of the account.** `drive.file` does not reach a file a user picked,
  so Drive writes need `drive`. This Worker's code, not the token, limits a connection to its folder
  or file and to its read-only level. The same holds for `drive.readonly`.
- **A private grant counts as held when the account's scopes cover it.** `drive` covers
  `drive.readonly`, `drive.file` and `spreadsheets`, but not `documents` or `presentations`.
- **Declining `drive` keeps the Drive resources.** Their connections only read until **Allow
  changes** succeeds. The grant stays on record, so every later consent asks for it again.
- **When a release adds a scope to a resource,** accounts that lack it are asked for it again.
- **`bigquery` is broader than `bigquery.readonly`** because a dry run needs `jobs.insert`. The
  gatekeeper admits only read-only SQL inside the connection's scope.
- **Disconnecting revokes the grant.** Users can also remove the app on their Google Account's page.

## Configuration

Settings are variables, secrets and bindings of this Worker. None of them is on the admin page.
Drive access and the PDF settings are read with surrounding spaces trimmed. `pnpm dev-server` passes
those marked (dev) through from the shell or the root `.dev.vars`.

| Name | Meaning |
|---|---|
| `CLIENT_ID`, `CLIENT_SECRET` | The OAuth client. Without them the connect link shows "Google Gatekeeper Not Configured". |
| `BASE_URL` | This Worker's public address. Default `http://localhost:8787/gatekeeper/google`. The OAuth callback is `${BASE_URL}/oauth` and the push endpoint `${BASE_URL}/pubsub`. |
| `GOOGLE_DRIVE_ACCESS` (dev) | `write`, in any case, unset or empty lets Drive connections change files. Any other value keeps them read-only. See [below](#keeping-drive-read-only). |
| `PDF_OCR` (dev) | `false`, in any case, turns off reading PDF pages with a vision model. Anything else leaves it on. |
| `PDF_OCR_CALLS` (dev) | How many model calls one PDF may have in flight: a whole number of at least 1. Anything else means 8. |
| `CF_AI_GATEWAY` | An AI Gateway in the Worker's own account for PDF conversion and page reading. Unset, Workers AI is called directly. A gateway that stores logs stores the page images and their text. |
| `PUBSUB_CHAT_TOPIC`, `PUBSUB_GMAIL_TOPIC`, `PUBSUB_PUSH_SERVICE_ACCOUNT` | [New-message hooks](#new-message-hooks). |
| `OAUTH_ALLOW_PREVIEW_REDIRECTS`, `OAUTH_REDIRECT_URI`, `OAUTH_STATE_SIGNING_SECRET` | [Worker Preview callbacks](#worker-preview-oauth-callbacks). Leave them out of an ordinary deployment. |
| `SUBSERVICE_METRICS` and the `METRICS` binding | [Metrics](#metrics). |
| `AI` binding | Workers AI, for PDFs. Without it `readPdf()` says PDF reading is not available. |
| `PDF_RENDERER` binding | The `pdf-renderer` Worker. Without it a scan is read from its stored page images, and a PDF with text gives only that text. |

The `AI` binding is always remote. To read PDFs locally, log in to Cloudflare and start the server
with `pnpm dev-server -- --use-workers-ai-binding`. When you deploy by hand, deploy the renderer
first with `pnpm --filter @gadgets/pdf-renderer run deploy`.

### Keeping Drive read-only

Set `GOOGLE_DRIVE_ACCESS=read`. While it holds:

- No consent asks for `drive`. A scope Google already granted is not taken back. An account that
  recorded the grant is asked for it again once the setting is lifted.
- The connect dialog offers no **Access** choice, and a URL with `?access=write` is refused.
- A read and write connection behaves as a read-only one: `getScope()` says `read`, and its types,
  sessions and auto-approval list match. A change already queued stays pending until the setting is
  lifted and it is approved.

It covers Drive connections only. A Doc, spreadsheet or presentation connected as itself is another
resource type, switched off on the admin page. **Convert** and saving a file still work.

**The admin page does not stop existing connections.** After a resource is switched off there, the
connections already made to it keep working. Nor does the page stop edits made through Drive: with
the Google Doc, Sheets or Slides resource switched off, a Drive connection still reads those files,
and one with write access still changes them. Only `GOOGLE_DRIVE_ACCESS` stops the changes.

### Reading PDF pages with a vision model

`readPdf()` on Drive and Gmail converts a PDF to Markdown with Workers AI's `toMarkdown()`, which
makes no billed model call. Pages without text are then read by `@cf/google/gemma-4-26b-a4b-it`. A
page takes up to four billed calls, or eight if it is closely written, and a failed or cut-off
answer adds more. Up to 16 pages of a drawn scan are read ahead, and billed even if the reader
stops.

`PDF_OCR_CALLS` limits one PDF, not the deployment. Lower it if long PDFs use up the account's model
rate, and raise it to read them faster. With `PDF_OCR=false` no vision model is called, but the PDF
still goes to `toMarkdown()`. A scan then gives `hasText: false`, `transcribed: false` and an empty
text. No file name is sent to Workers AI.

### Worker Preview OAuth callbacks

Google accepts only registered redirect URIs, so previews share one callback on the stable Worker,
which relays the result to the preview that began the flow.

1. Give the stable Worker and its previews the same `OAUTH_STATE_SIGNING_SECRET` and
   `OAUTH_ALLOW_PREVIEW_REDIRECTS=true`. Wrangler stores baseline and Preview secrets separately.
2. Deploy the stable Worker before the previews use the redirect.
3. On previews only, set `OAUTH_REDIRECT_URI=https://gatekeeper-google.example.workers.dev/oauth`,
   and register that URI in the OAuth client.

The stable Worker relays only to hosts named after its own, `<preview>-<host>` and
`<preview>.<host>`, and only the OAuth result and the signed state, which lasts 10 minutes. A preview
whose own setup is wrong answers 503 with the reason. The stable Worker answers 500 when it has no
signing secret, and 400 "Error: malformed state", with no reason and no log, when the state is older
than that, its secret differs from the preview's, or it does not allow preview redirects.

### Metrics

With a `METRICS` Analytics Engine binding and `SUBSERVICE_METRICS=true` (trimmed, any case), the
Worker counts its calls to other services in the `subservice/v1` family. A deployment adds both
itself. Columns and queries are in the
[observability README](../observability/README.md#subservice-calls). No name, ID, URL, address,
prompt or output is recorded, and counting never fails or delays a call.

| Source | Service | Operation |
|---|---|---|
| `gatekeeper.google.api` | `google-gmail`, `google-drive`, `google-calendar`, `google-docs`, `google-sheets`, `google-slides`, `google-people`, `google-bigquery`, `google-events`, `google-oauth`, `google-other` (Cloud Identity too) | the HTTP method |
| `gatekeeper.google.api` | `google-chat`, `google-tasks` | the API method, such as `messages.create`, `media.upload` or `tasklists.list`; a Chat attachment's download is `GET` |
| `gatekeeper.google.drive.pdf`, `gatekeeper.google.gmail.pdf` | `workers-ai` | `to-markdown`, `vision.page` (a stored page image), `vision.band` (part of a drawn page) |
| the same two | `pdf-renderer` | `open`, `reopen` (after the open document was lost), `render-page` |

- **Google requests** are counted for each HTTP attempt. Below 400 is `success`, 429 is `refused`
  with reason `rate`, another status is `error` with reason `http`, and no answer is `error` with
  reason `timeout` or `network`.
- **A PDF's calls** are summed, with the Google requests it made, and written when its text ends. A
  conversion that broke off after giving text is `error` with reason `partway`. A model call is
  `success` (detail `truncated` or `given-up`), `refused` (reason `rate`, or `capacity` for Workers
  AI code 3040) or `error` (reason `http`, `network` or `stream`). Past 48 kinds of call the rest
  are summed as `other`.
- **The renderer's calls** are `error` with reason `call` when they threw, or `refused` with its
  word: `start`, `released`, `file-size`, `size-mismatch`, `room`, `encrypted`, `unreadable`,
  `page-count`, `empty-work`, `page-size`, `page-load`, `image-pixels`, `steps`, `work`, `memory`,
  `abort`, `trap` or `render`. A `reopen` gives `call` or `released` as its detail. Compare it with
  the renderer's own `cut-off` count ([its README](../pdf-renderer/README.md#metrics)) to judge its
  CPU time.
- **Not counted:** the OAuth code exchange, token refresh and revocation, the email read at sign-in,
  the chunks of a Drive upload, the download of images in a Doc or a presentation, and a call given
  up before its answer, unless it timed out.

## New-message hooks

Gadgets can wait for new Chat messages (`docs/google-chat-capabilities.md`) and new Gmail
(`subscribeNewMessages()`). Google delivers both through Pub/Sub, so this needs a public URL. In the
project of the OAuth client:

1. Enable the **Google Workspace Events API**, the **Cloud Pub/Sub API** and the **Gmail API**.
2. Create a topic for Chat and grant `chat-api-push@system.gserviceaccount.com` the **Pub/Sub
   Publisher** role on it. Create one for Gmail and grant
   `gmail-api-push@system.gserviceaccount.com` the same role. One topic with both grants also works.
3. Create a service account for push authentication. It needs no role. Whoever creates the push
   subscriptions needs `iam.serviceAccounts.actAs` on it, which **Service Account User** gives.
4. Create a **push** subscription on each topic with the endpoint `${BASE_URL}/pubsub`, for example
   `https://example.com/gatekeeper/google/pubsub`. Select **Enable authentication**, choose the
   service account, and set the audience to the same endpoint.
5. Set these on this Worker. Use one topic twice if it serves both.

   ```bash
   PUBSUB_CHAT_TOPIC=projects/your-project/topics/your-chat-topic
   PUBSUB_GMAIL_TOPIC=projects/your-project/topics/your-gmail-topic
   PUBSUB_PUSH_SERVICE_ACCOUNT=your-push-account@your-project.iam.gserviceaccount.com
   ```

Pub/Sub signs its tokens as `service-PROJECT_NUMBER@gcp-sa-pubsub.iam.gserviceaccount.com`, which
its default **Cloud Pub/Sub Service Agent** role allows. Only if the role was removed, grant that
agent **Service Account Token Creator** on the push account.

Behind Cloudflare Access, add a bypass for `/gatekeeper/google/pubsub`. The Worker accepts a push
only with a Google-signed token that names that endpoint and the push service account. It answers
404 when no kind of hook is configured, 401 to a bad token, and 204 to a push it takes. Without its
topic or the service account, a kind of hook is refused and everything else works.

**Trust the topic's principals with the messages.** The token proves a push came through a
subscription, not who published it. Whoever can subscribe to the Chat topic reads hooked messages,
and whoever can publish to either topic can inject messages into Chat hooks, since a push is told
apart by its shape and not its topic. Grant those roles to nobody else. A Gmail push carries only an
address and a history ID, so a forged one can only make the Worker read that mailbox's new mail.
Disconnecting an account drops its hooks, and its watch or subscription then lapses at Google.

## What each resource does

### Before you share a workspace or gadget

- **Some connections are private.** Nobody but the account's owner can open a workspace, or use a
  gadget live, that has read through Gmail, whole-account Chat or Tasks. The Workshop warns of this
  for Gmail and Chat, but not for Tasks. A team's gadget should use none of them: connect a Google
  Group or one Chat space instead.
- **Collaborators connect their own Google account.** Google asks them for the resource's
  [scopes](#scopes), even if they only want to look. For Drive that includes `drive`, which they can
  decline, and which nobody is asked for with `GOOGLE_DRIVE_ACCESS=read`. For a Google Group it is
  only their group memberships: opening a shared gadget gives no access to a member's own mail.
- **Can view checks nobody.** It shows what the gadget has stored, such as mail it read, to anyone it
  is given to, whatever Google would let them see.
- **A write uses the connected account's rights, not those of whoever asks for or approves it.** So a
  collaborator who can build can change, move or share what Google lets them only view. Only a
  read-only connection prevents that. Somebody who can use the gadget but not build cannot approve
  its changes, but those a rule covers still apply while they use it.
- **BigQuery restricts the workspace for good.** Once anything was read from it, Auto mode and rules
  stop, a gadget's changes wait for review too, and web fetches are limited. Removing the connection
  does not undo this. No other Google resource does it, so with a rule on, a hook can act on a
  stranger's mail with nobody watching.

### Mail, calendar, chat, tasks and queries

**Gmail** binds all mail, a label or a search. Only **All Gmail** can write new mail and manage labels.
A label or search connection can still send: it can reply to and forward the mail it reaches, and draft
both. Mail goes from Gmail's default address unless `from` names an address Gmail offers under "Send mail
as". A send whose alias has gone is refused, because Gmail would send it from the primary address.
Approvals show an attachment's name, type, size and SHA-256, not its content. Its bytes are kept
until the last action that names them is decided, or until an inline forward draft is sent or
deleted. `plans/gmail-simulation.md` describes how waiting changes are shown and applied.

**Google Group** binds the mail of one group, live from the owner's mailbox and read-only. If the
owner shares the gadget, only the group's members can use it live.
[`plans/gmail-group-sharing.md`](../../plans/gmail-group-sharing.md) is its design record.

- Only Workspace groups and direct members count. The group's **Who can view members** setting must
  include its members, or they are refused.
- A member sees all the group mail the owner has, also mail from before they joined. Somebody
  removed can still open the gadget for up to 15 minutes, and keeps a session that is already open.
- Mail is shown when the owner sent it to the group, also by Bcc; when Google's headers prove it came
  through the group, which takes a domain that signs with its own DKIM key (not `gappssmtp.com`); or
  when it names the group and Google authenticated a sender on the group's domain. Authenticated mail
  from elsewhere that only names the group is shown as a reply, never on its own.
- With **Who emails this group? Anyone, including people outside** (`?senders=anyone`), that mail is
  shown on its own too. Choose it for a support or feedback address, but not for an internal one:
  anybody could then put mail in front of the members.
- Mail the group rejected or held can be shown too, by the same rules.
- Searches whose matches would say something about the owner's own mailbox, such as `label:`, are
  refused.
- Mail the owner never got, binned, or gets only as a digest is missing, and so is a copy that
  another mailing list delivered. An owner who leaves the group keeps sharing what they have until
  the connection is removed. Members' reads use the owner's quota.
- Switching off the Gmail resource does not stop new Google Group connections. Switch off both.

**Calendar** connects as **Read only** (`access=read` in the URL) or **Read and change events**. A URL
without `access` can change events, unlike Drive's.
With `availability=allVisible` it checks the free time of every calendar the account can see. A
calendar that is not in the list opens by its ID or email address. Collaborators who can only read
the calendar still see each event's colour, which Google shows only to those who can edit it.

An update to an event that a rule could cover is checked again when it is approved. It fails if it now
falls under another kind or needs a person, as when the event got its first guest or lost its last, or
when the update would now show the event to more people. Somebody added meanwhile to a meeting that
already had guests still gets the update.

**Chat** binds the whole account, a space or a thread. Only a whole-account connection can search
unread messages and start conversations, with people in the account's own organization.
[`docs/google-chat-capabilities.md`](../../docs/google-chat-capabilities.md) lists what it covers.

**Tasks** binds one list or all of them. **BigQuery** binds a project, a dataset or a table and runs
read-only SQL within it. The account needs `bigquery.jobs.create` in that project. If it lacks it,
as with a dataset somebody shared, `?queryProject=<own-project>` runs and bills the jobs elsewhere.
A collaborator is let in when their account can read the dataset's metadata. That does not prove it
can read the data, so they can see query results Google would refuse them, also rows and columns
that BigQuery's own policies hide from them.

### Docs, Sheets and Slides

A file connects as itself, or opens from a Drive connection, with the same code. Reads show waiting
changes as if applied. A change that cannot be shown exactly is refused when it is called. Changes
to one file apply in order, and one that no longer fits fails and writes nothing. A file connected as
itself always accepts changes. For a read-only one, connect its folder, or its
`drive.google.com/file/d/<fileId>/view` link, through Drive.

**Docs** read as Markdown, with tables as HTML. An approval is pinned to the revision it was built
on, so after a collaborator's edit it is built again or fails. A queued table change applies only
while exactly one table of the tab reads as it did, so two equal tables must be made to differ
first. Google shows comments only to an account that can comment. On a Doc connected as itself a
comment needs a quote; one attached to no text goes through a read and write Drive connection.
Google emails comments as [under Drive](#drive).

**Sheets** take literal input, so nothing depends on the spreadsheet's locale. Text that starts with
`=` is always a formula. `IMPORTRANGE`, `IMPORTDATA`, `IMPORTHTML`, `IMPORTXML`, `IMPORTFEED` and
`IMAGE` are refused: they read other files or make Google fetch a URL. What Google would have to
compute from a waiting change reads `null` and is listed in `pendingCells`. A batch fails if the
cells it overwrites changed since it was queued, but Sheets has no revision to pin a write to, so an
edit between that check and the write is not caught, nor is a formatting change. Each batch leaves a
developer-metadata marker, visible only to this Cloud project, which a later write deletes.

**Slides** thumbnails show the presentation as saved. Google downloads an image URL when the change
is applied. A layout fits only where the slide before it uses the same master. A new slide's notes
and slide number exist only once it is approved.

**If an answer is lost,** the gatekeeper looks for the write before it sends again. A Slides change
is first sent again for the same revision, which Google applies at most once. If neither settles it,
a Sheets or Slides change ends with an unknown outcome and is not sent again. Check the file.

### Drive

A Drive connection is read-only unless its URL carries `?access=write`. The dialog opens on **Read and
write** where the deployment allows it, also when a blueprint recommends a URL without that, since a
recommendation is shown but not filled in. Choose **Read only** yourself. A link pasted into the chat
composer connects as it is written, with no dialog, so check a link from somebody else for
`access=write`. To change the level, connect again.

| URL | Reaches |
|---|---|
| `https://drive.google.com/drive/my-drive` | everything the account can read, also by ID in shared drives |
| `https://drive.google.com/drive/folders/<folderId>` | one folder or shared drive, opened a folder at a time |
| `https://drive.google.com/file/d/<fileId>/view` | one file |

- **Shortcuts.** A folder's reads follow a shortcut in it to its target, so whoever can add to the
  folder can widen what the connection reads. Writes never follow shortcuts.
- **Writes** need the Drive writes grant, when queued and when approved. Without it an approved
  change stays pending. A folder connection also proves the file is still in its folder.
- **Comments.** Google emails the text to anyone it mentions after `@` or `+`, even somebody who
  cannot open the file, and tells the file's owner about new comments. The gatekeeper does not look
  for mentions, so a comment that is approved without asking can send such mail too.
- **Sharing** gives a person, group, domain or anyone with the link the role of reader, commenter or
  writer. Access from a parent folder cannot be lowered on a child. Sharing a folder merges the
  access that grantee had inside it, for good. The approval warns first when access leaves the
  account's own domain, but a `gmail.com` account gets no such warning for a person or a group. The
  organization's rules are Google's, and a refusal shows its status and reason code.
- **Moves** stay within one drive and change who has access, since a file takes its new folder's
  sharing. Access given on the file itself that the new folder also gives is lost if it moves out
  again.
- **Not shown while waiting.** Moves, renames, a replaced file's content, copies of Docs, Sheets and
  Slides, and conversions show in listings and file content only once made.
- **Copies and uploads** made through a Drive connection give a new file only the sharing of its
  folder. An upload over an existing name needs `overwrite: true`. The file keeps its own sharing, so
  whoever could read it can read the new content, and Drive keeps the replaced version for good. The
  approval shows an upload's name, type, size and SHA-256, not its content.
- **Another account.** A sharing change, move, copy or upload fails if another Google account is
  connected when it is approved. A comment, a rename or an edit to a Doc, Sheet or presentation is
  made as whichever account is connected then.
- **Collaborators** are checked against each file, folder and download with their own account
  ([`docs/observers.md`](../../docs/observers.md#10-kernel-checked-subresources-per-observation)).
  An answer is reused for 15 minutes when it allows and 15 seconds when it denies.
- **What viewers see.** A collaborator who passes that check for a file also sees what the connection
  read of its comments, its sharing (names, addresses and roles) and a Doc's suggested edits. Google
  itself hides these from somebody who can only view the file. A Doc connected as itself shows its
  comments and suggested edits the same way.

### Creating, saving and converting files

A file made in one of these ways can get the organization's default visibility for new files, which
can be the whole organization. Only copies and uploads made through a Drive connection override it.

- **Creating.** A new Doc, spreadsheet, presentation or Drive folder an agent asks for works as an
  empty one at once, but a spreadsheet takes no change until it exists. The approver picks the
  account and the folder. A Doc, Sheet or Slides create whose answer is lost can leave an extra file
  in the approver's Drive. `google.creation.file.created` logs each file's ID once Google answers.
- **Saving.** A user can save a `.docx`, `.xlsx` or `.pptx` to Drive as a Google file, with no agent
  and no queue. Saving again replaces the content of the file the first save made, edits made in
  Google included, and of no other file.
- **Office files.** Google's APIs cannot edit one, so the picker offers **Convert** (`.xlsx`,
  `.xls`, `.xlsm`, `.ods`; `.docx`, `.doc`, `.odt`, `.rtf`; `.pptx`, `.ppt`, `.odp`). Drive makes a
  Google copy next to the original, or in My Drive if that folder takes no files. The original never
  changes. The copy loses what Google's import loses, such as macros. Choosing the file again offers
  a copy made before, if one is found. Another user of the deployment can have made it.

## Auto-approval

A user turns on a rule for one kind of action on one connection. A chat in **Auto** mode needs no
rule. In both cases each action must also be one that may apply without a person: replacing a file's
content waits, although "Drive uploads" is a kind a rule can cover. A chat's changes are accepted
together, at the end of a turn, so an email waiting to be sent holds back an archive too. `ChatMode`
in [`api.ts`](../workshop-shared/src/api.ts) has the Workshop's exact rules.

Code the workspace owner runs outside a chat, such as a gadget, normally applies its changes as it
makes them, with no prompt, also those in the last column. While a collaborator who can only use the
gadget has it open, its changes wait for review unless a rule covers them.

| Resource | Kinds a rule can cover | Always waits for a person |
|---|---|---|
| Gmail | archive, trash, mark read or unread, star, unstar, apply or remove a label; create, update and delete drafts; create, rename and delete labels | sending mail or a draft |
| Calendar | "Add and change calendar events", "Send event invitations and updates" | a new public event; making an event more visible; out-of-office, focus-time and other special events |
| Chat | "Send Chat messages", "Start Chat conversations", "Edit Chat messages", "Chat reactions" | |
| Tasks | "Create task lists", "Rename task lists", "Create, edit, and organize tasks", "Clear completed tasks" | deleting tasks or lists; clearing notes; editing or moving a task assigned from Docs or Chat |
| Docs | "Document edits", "New document tabs", "Table changes" (deletions too), "Google Doc comments" | |
| Sheets | "Sheet value edits", "Sheet formatting", and batches that keep every sheet, row and column, that change the layout, or that delete or merge | a batch with a formula the gatekeeper does not know to be harmless |
| Slides | "Slide text edits", "Slide formatting and arrangement", edits that keep every element, edits that delete elements, "Adding, copying and reordering slides", "Deleting slides", "Skipping slides" | edits that make Google download an image |
| Drive | "Drive comments", "Drive renames", "Drive copies", "Drive exported copies", "Drive uploads", and the Docs, Sheets and Slides kinds | sharing; moves; replacing a file's content; a copy or an upload converted into a Sheet |
| New files and folders | | creating them |

Deletions in Docs, Sheets and Slides can be covered because Google's version history restores them.
A Docs, Sheets or Slides rule on a Drive connection covers every such file the connection reaches.
The Slides rule for edits that keep every element also covers theme colors and the backgrounds of
masters and layouts, which can restyle the whole deck.
A Sheets rule trusts the formulas already in the file: a value written into a cell that an existing
`IMAGE` or `IMPORTXML` reads makes Google fetch the URL it builds. A connection's approved actions
run in order, so a comment that needs no approval waits behind a sharing change that does.

## What is stored

Everything is in Durable Object storage. Removing a connection deletes what it stored.

| What | Until |
|---|---|
| Tokens and recorded grants, in the account's object | the account is disconnected |
| Queued changes, waiting uploads and attachments | the last action that names them is decided |
| The copy of a bound Doc | a newer one replaces it |
| Copies of Docs read through Drive | 7 days without an allowed read, more than 200 documents or 512 MiB, or a refused read shows that the file left a connected folder |
| What an applied Calendar update or Chat edit replaced, such as an event's guests or a message's text | the connection is removed |

A Doc's copy is its content as Google sent it, less the fields the gatekeeper does not use. It is a
cache. Expired copies go when the connection is next used, so a connection nobody uses keeps its
copies until it is removed. Disconnecting the Google account does not delete them, but reads then
fail, except within the ten seconds a copy counts as fresh. The 512 MiB counts the documents. Their
rendered text and lists take almost as much again.

## Limits

These are the gatekeeper's own unless Google is named.

| Area | Limit |
|---|---|
| Gmail | attachment 10 MiB; whole outgoing message 25 MiB; 256 MiB of files held at once; 100 recipients; body 64 KiB; subject 998 bytes; search 4,096 bytes |
| Chat | message 32,000 bytes; 10 attachments, 10 MiB each and 20 MiB together; download 25 MiB; 50 MiB of waiting attachments; 49 people in a new conversation |
| Calendar | 2,500 events in a listing; 50 calendars in one free/busy query |
| Tasks | title 1,024 and notes 8,192 characters |
| BigQuery | 100 GiB billed and 1,000 rows for each query, unless the agent asks for more; 60 seconds |
| Doc, whole | 10 MiB answer from Google for all tabs; 8,000,000 bytes for one paragraph or table as stored |
| Doc, one change | text 1 MiB, 2,000 lines and 5,000 formatting marks; table change 1 MiB with its table; 1,000 new cells with text; 19,005 rows or columns deleted; tab title 50 characters |
| Doc, tables | 20 columns when created or widened; a new column only up to 500 rows; 5,000 cells in one tab; 4 MiB of table HTML in waiting changes |
| Sheets, one batch | 50 changes; 10,000 cells in one change and 20,000 in all; 100 KiB; 50,000 cells overwritten or deleted; 1,000 lines inserted; sheet title 100 characters |
| Sheets, waiting | 100,000 cells; 50 changes to sheets, rows and columns; 5,000,000 characters of formulas times those changes |
| Sheets, one read | 20 ranges, 50,000 cells, 5 MiB; formatting of 10,000 cells |
| Sheets, Google's | 50,000 characters in a cell; 18,278 columns; 10,000,000 cells; 60 writes a minute for each user |
| Slides | 50 changes and 100 KiB in a batch; 20 slides in a read; 100 slides in a change; 10 MiB for all summaries; 2 MiB for one slide; tables of 20 by 20 |
| Slides thumbnails, Google's | 60 a minute for each user, 300 for each project |
| Editing through Drive | 100 KiB for one change, so a Doc table past about 50,000 characters of HTML cannot be changed, nor one past 25,000 deleted |
| Drive comments | 4,096 bytes, or 2,048 with a quote; quote 500 characters; suggested text 1,000 |
| Drive files | names 256 characters; export 10 MB (Google's); upload 25 MiB whole or 100 MiB streamed; 1 GiB waiting; 50 child folders in one search |
| Converting and saving | the size Google imports: 10 MB for Docs, 100 MB for Sheets and Slides |
| PDF | a scan is drawn up to 32 MiB and 2,000 pages; a larger one is read from its stored page images, at most 2,000 of them and 12 MiB each; a transcription ends after a minute with nothing moving |

A long scan's calls all count against one invocation, so `cloudflare.config.ts` raises
`limits.subrequests` from the default 10,000 to 100,000.

## Known limitations

| Area | What to expect |
|---|---|
| Large Docs | A Doc is read whole. Past Google's 10 MiB answer it cannot be read, edited or approved until it is made smaller in Google Docs. Tables use far more of that than their text does. |
| Read-only tabs | A tab the gatekeeper cannot index as Google does takes no edits, for example one whose footnotes are not numbered in order. The Doc's other tabs still do. |
| Refused Doc edits, each with its reason | Text in a table inside a cell, or in a cell paragraph with an image, chip, footnote or rule; rows and columns across a merged cell; a table between two items of one list; deleting rows, columns or a table with a footnote; list items past nine levels; merges of some contents, such as headings and images outside the top-left cell. |
| New Doc tabs | An added tab whose answer was lost is refused on the retry, and the tab Google made stays in the Doc. A Doc opened through Drive takes no new tabs. |
| Docs through Drive | Rejecting a change to a table's structure or cell text fails the changes to existing tables queued behind it. |
| Slides | An account that can only view a presentation can read it, but every change fails. Until a new presentation exists it reads as an English one with five layouts, and an account in another language may name them differently. |
| Drive links with `?resourcekey=` | A folder people reach only by such a link does not connect. Give the account direct access. |
| Shared drives | A folder shared with somebody outside its drive connects, and then every listing fails with `teamDriveMembershipRequired`. An account-wide listing shows My Drive and files shared directly, not all of every shared drive. |
| Drive search | There is no recursive folder search. |
| Drive delays | After a folder's sharing changes, its content lists the old access for some seconds. A file moved out of a folder that was just put in the trash can stay in the trash. |
| Drive comments | One made without a quote shows in Docs under "Original content deleted". |
| Reading scans | The model errs most on codes, numbers and names in 6 to 8 point type. An encrypted scan is never read. |
| Scans over 32 MiB or without the renderer | Those stored as fax, JBIG2 or JPEG 2000, or with a palette or in CMYK, are refused. Pages are numbered in the order the file stores them. |
| Errors in the middle of a PDF's text | They reach a caller as a broken stream. Read the PDF again. |

## Troubleshooting

### Connecting

| What you see | Cause and fix |
|---|---|
| `redirect_uri_mismatch` | The client's redirect URI must match exactly: `http://localhost:8787/gatekeeper/google/oauth` locally, with `http` and no trailing slash. On a deployment check `BASE_URL`. |
| `access_denied` | The account is not a test user while the app is in Testing, or consent was declined. |
| "Google Gatekeeper Not Configured", `invalid_client` | `CLIENT_ID` or `CLIENT_SECRET` is missing, or wrong. |
| "Google hasn't verified this app" | Normal in Testing. Select **Advanced**, then **Go to [app name] (unsafe)**. |
| "This app is blocked", quota errors | Look for alerts on the project in the Cloud Console. A Workspace administrator can also block the app. |
| "Google authorization was not completed", or a page that says the link expired | Google refused, the user declined, or the link is old. Start again from the Workshop. |
| 503 from a preview | The page names the preview setting that is wrong. |
| "OAuth state signing secret is not configured." (500) from the stable Worker | Set `OAUTH_STATE_SIGNING_SECRET` there. |
| "Error: malformed state" (400) from the stable Worker, connecting from a preview | The stable Worker lacks `OAUTH_ALLOW_PREVIEW_REDIRECTS=true`, its `OAUTH_STATE_SIGNING_SECRET` differs from the preview's, or more than 10 minutes passed. |

### Connections that expire again and again

When Google refuses to refresh a token for good, the connection shows as expired and the Worker logs
`google.token.mint.refused` with `providerError` (`invalid_grant` or `admin_policy_enforced`) and
sometimes `providerSubtype`. Common causes:

- **The app is in Testing.** Tokens last 7 days. Publish the app.
- **Google's limits.** A password change ends tokens with Gmail scopes. A token unused for six
  months expires. Google keeps 100 tokens for one account and client and drops the oldest.
- **The same Google account is connected twice.** Disconnecting one connection, or dropping an
  unfinished or repeated one, revokes the grant for the whole Cloud project. Every other connection
  of that account expires, on any deployment that shares the project.
- **`invalid_rapt` or `rapt_required`.** The account's Workspace limits Google Cloud sessions, and a
  grant that includes BigQuery must sign in again each time. This reaches all of the account's
  Google connections. A Workspace administrator can lengthen the session or exempt the app.

### Failed requests

A failed Google request logs `google.api.request.failed` with `httpStatus`, `providerCode`,
`providerStatus` and `providerReasons`, as a warning, or as information for a 404 from Gmail or Cloud
Identity. Requests to the Chat, Drive, Calendar and BigQuery APIs do not log it, but Chat's search of
the organization's directory does. The event never holds Google's own message, which can repeat a
query or an address. BigQuery's errors do show it to the caller.

- `rateLimitExceeded`, `userRateLimitExceeded`, `dailyLimitExceeded`, or any 429: a quota. Try
  later. A daily limit, such as Gmail's on sending, can take hours.
- `insufficientPermissions`: the account lacks a scope. Reconnect it.
- `domainPolicy`: a Workspace administrator has blocked the app.
- A Gmail connection to a label or a search can send replies and forwards, but no new mail. To write
  new mail, connect **All Gmail**.

### Log events

The `component` starts with `gatekeeper.google`, and `vendorId` is `google`. The gatekeeper puts no
content, names, addresses or tokens in an event's fields. An event's `error` can repeat what Google
answered when a token refresh failed, so do not treat the logs as free of Google's text.

| Events | Meaning |
|---|---|
| `google.token.mint.expiry`, `.rejected` | a token was refreshed because it was old, or because Google rejected it |
| `google.token.mint.refused`, `.superseded` | Google refused for good; or the credentials changed during a refresh, which should not happen |
| `credentials.expiry.notify.failed`, `hooks.account.forget.failed` | the Workshop was not told of an expiry, or a disconnected account's hooks were not dropped |
| `gmail.hooks.watch.failed`, `.sync.failed`, `.track.failed`, `chat.hooks.renew.failed`, `.track.failed` | a watch, sync or subscription failed, or was not noted with its account; the driver tries again |
| `gmail.hooks.history.expired` | Gmail no longer had the history, so messages in the gap raised no hook |
| `gmail.hooks.mailbox.changed` | the mailbox behind some hooks changed its address, or the connection changed Google accounts |
| `gmail.hooks.delivery.dropped`, `chat.hooks.delivery.dropped` | a message was dropped after its delivery to a hook kept failing |
| `chat.send.taken_back`, `chat.send.take_back.failed` | Google posted a message outside the requested conversation or thread; it was deleted, or could not be |
| `chat.describe.failed`, `google.calendar.shared_events.record_failed`, `preflight.permissions.failed` | an extra step failed and the rest went on: naming a Chat conversation; remembering which listed events are shared; or reading who a file is shared with (debug level), so the sharing check warns of nothing |
| `google.creation.file.created`, `.moved`; `google.save.saved`, `.failed` | a creation made a file, or put it in its folder; a user's save to Drive |
| `google.office.converted`, `.reused`, `.failed` | an Office file's conversion |
| `google.office.import-size.unavailable`, `drive.copies.import-size.unavailable` | Drive did not say how large a file it imports, so a conversion went on without the check |
| `google.doc.read.fields-refused` | Google refused the field mask; the Doc was read without it. Run `check:docs-fields-mask` |
| `google.doc.tab.unindexed` | a tab is read-only here |
| `google.doc.*.unmodelled`, `google.doc.*.model-refused`, `google.doc.piece.overreach` | an edit was refused because it could not be shown, or because Google would refuse it; an overreach is a bug |
| `google.doc.action.apply.copy-refused` | Google refused a batch built from the copy, usually because the Doc moved on; it is built again |
| `google.doc.action.apply.unapplyable` | an approved edit no longer applies |
| `google.doc.write-marker.cleanup.failed`, `google.doc.simulation.refresh.failed`, `google.doc.metadata.drive.ungranted` | cleanup after a write failed, and the next use tries again; or Drive refused the date of a Doc that has no revision |
| `google.doc.copy.evicted`, `.expired`, `.unreachable`, `.reach.failed` | a stored copy was removed: over a cap (`count`, `bytes`), unread for 7 days, or out of reach (`invisible`, `trashed`, `moved-out`); or that check failed |
| `sheets.apply.lost`, `sheets.apply.marker.failed`, `slides.apply.confirm.failed` | a write got no answer, or the check for it failed |
| `google.slides.export.unused` | the side preview drew a presentation without its PowerPoint export |
| `drive.comments.posted`, `drive.sharing.applied`, `drive.moves.applied`, `drive.renames.applied`, `drive.copies.applied`, `drive.uploads.applied` | a Drive write was made |
| the same prefixes with `.reconciled`, `.send.failed` | an earlier send was found to have been made; or a send failed, with status and reason |
| `drive.copies.type.mismatch`, `drive.uploads.type.mismatch` | Google made a file of another type; the action failed and the file stays |
| `drive.comments.thread.unsaved` | Google made a suggestion without a thread, so its note was not posted |
| `drive.apply.account.changed` | a write that may have been sent met another Google account; it stays pending |

PDFs log `google.drive.pdf.*`, and `google.gmail.pdf.*` for attachments:

| Event | Meaning |
|---|---|
| `converted`, `failed`, `transcribing`, `rendering` | the PDF was converted to text, or was not; the vision model starts on the stored page images, or on drawn pages |
| `page_rendered`, `page_undrawn`, `render_failed` | a page was drawn, was too heavy to draw, or failed |
| `band_transcribed`, `page_transcribed` | a part of a page, or a page, was read; the line says how often it was refused |
| `renderer_fallback`, `untranscribable` | the renderer did not open the file, with its word, and stored images were used; or their format cannot be read without it |
| `transcription_failed`, `transcription_idle`, `pixels_abandoned` | the text failed; stopped after a minute with nothing moving; or memory held for drawn pages was taken back |

"The PDF's pages cannot be rendered to be read just now" means the renderer was full or did not
answer. Read it again in a minute. Many `refused` model calls mean the account's Workers AI rate is
used up: lower `PDF_OCR_CALLS`.

## Tests

`pnpm exec vp run -F @gadgets/google-gatekeeper test` runs four passes: Node, two in workerd, and
the previews in Chromium. `test:unit` is all but the browser, and `test:browser` only that.

`GOOGLE_DOCS_WIDER_TESTS=1` before the same command runs larger tables, more generated documents and
more seeds in the Docs tests. CI does this in `.github/workflows/google-wider-tests.yml`, with the
`test:wider` task, for pull requests that touch the package.

Three scripts talk to Google. Each takes the path of a file that holds an access token. Run them
with `pnpm --filter @gadgets/google-gatekeeper <script>`.

| Script | What it does | Scopes |
|---|---|---|
| `record:blank-presentation <token-file> [--check]` | records what a new presentation holds, which the simulation of one reads (`src/blank-presentation.json`); makes and deletes two presentations; `--check` only compares | `presentations`, `drive.file` |
| `record:docs-fixtures <token-file> [--only <name>] [--check] [--template <docId>]` | records what Google Docs does with each batch (`__tests__/fixtures/docs-live/`), which the model is tested against; some scenarios start from a template made by hand, described in `__tests__/docs-live-recorder.ts` | `drive` |
| `check:docs-fields-mask <token-file> <document-id>...` | asks whether Google takes the field mask, and whether a Doc's copy is the same without it; prints sizes, no content | `documents.readonly` |
