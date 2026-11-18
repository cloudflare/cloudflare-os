# Feedback reports: how a user reaches the admins

A user files a feedback report from the Workshop: what went wrong or could be better, where they
were, and up to five images. The deployment's admins read it in the admin panel's Reports tab,
give it a priority among themselves, and the two sides follow it in a thread on the report. A
reporter who owns the workspace, or can edit it, can give the admins a grant to read its content
with the report (see [admin-access.md](admin-access.md#grants)); filing alone gives admins
nothing but the report.

The names say "feedback report" throughout (`submitFeedbackReport`, `FeedbackReport`), and the
Workshop calls the feature Feedback. It is not exception telemetry, which `reportIssue` names
(see [the observability guide](../packages/observability/AGENTS.md)).

The API is documented on `AuthenticatedApi` and `AdminApi` in
`packages/workshop-shared/src/api.ts`; the pieces are:

| Concern | Location |
| --- | --- |
| The deployment-wide store: reports, threads, links, images, the grant copies, retention (`FeedbackReportsDurableObject`) | `packages/workshop-backend/src/feedback-reports.ts` |
| The reporter's methods (`AuthenticatedApiImpl`) | `packages/workshop-backend/src/server.ts` |
| The admins' methods (`AdminApiImpl`) and the retention setting | `packages/workshop-backend/src/admin-settings.ts` |
| Whether a reporter can open what a report names (`feedbackReportContext`) | `packages/workshop-backend/src/overseer.ts` |
| Recognising an image from its first bytes (`imageMimeTypeOf`) | `packages/workshop-backend/src/chat-attachment-validation.ts` |
| The retention floor (`minFeedbackReportRetentionDays`), a user as a report names them (`namedUser`) | `packages/workshop-backend/src/admin-access.ts` |
| Report feedback, its dialog and the Feedback page | `packages/workshop-frontend/src/features/feedback-reports/` |
| The admin panel's Reports tab | `packages/workshop-frontend/src/features/admin-reports/` |

## What a report holds

A `FeedbackReport` holds:

- **who filed it and when**, both stamped by the server: the reporter is the session's user, never
  an argument;
- **what went wrong**, in the reporter's words: non-blank, at most
  `MAX_FEEDBACK_REPORT_TEXT_LENGTH` (2,000) characters;
- **a priority**, once an admin gives it one, which only admins read (see [Priority](#priority));
- **where the reporter was**, as ids only (`FeedbackReportContext`): the workspace, the open chat,
  the open gadget, each optional, and the app version their client ran. A report from the home
  page names no workspace. The version is a label, cut to 100 characters, and never read to make
  a decision. The Workshop sends the frontend build the page runs (its entry script) and then
  the version of the backend it is connected to: a tab that outlived a deployment runs an older
  build than the backend it reconnected to;
- **up to five images** (see [Images](#images));
- **its status** (see [Statuses](#statuses));
- **the links admins attached**, which only admins read (see [Links](#links));
- **the grant given with it**, if any (see [The grant given with a report](#the-grant-given-with-a-report)).

Text bounds count UTF-16 code units (a string's `length`) of the text once trimmed, for a report
and for each entry of its thread.

### Who is kept, and how much

A report and an entry keep only their author's id and display name (`NamedUser`), each bounded at
256 characters: a longer name is cut and marked, and a longer id is kept as its start and a digest
of the whole, as the admin audit log keeps a workspace owner's, so two long ids stay apart.
Nothing else of a profile is stored. The reason is that a display name has no bound of its own
and the store is deployment-wide: one report returns hundreds of entries, and each must be small.
Every user the store is handed goes through `namedUser()` before it is compared or stored.

### What a report may name

A workspace a report names must be one the reporter owns or is a collaborator on, and a chat or a
gadget one they can open there: any chat and gadget for the owner and a `build` collaborator; no
chat, and only a gadget shared with them, for a `use` collaborator. Anything else is refused
`contextNotFound`, a workspace that does not exist included, so a report cannot point admins at
somebody else's workspace and cannot tell which workspaces exist. The workspace answers the
question itself (`feedbackReportContext()`), from its sharing records, for the caller's own user id:
it opens no session, joins no presence and writes nothing.

## Filing

`AuthenticatedApi.submitFeedbackReport(report)` files a report, whose status is `"new"`. A user may
file `MAX_FEEDBACK_REPORTS_PER_DAY` (20) in a UTC day (`tooManyReports` past it). Images are added
afterwards, one call each (`addFeedbackReportImage()`), and a grant, if the reporter gives one, with
a grant call naming the report. So a report is filed even when an image or the grant is then
refused, and the dialog says which part did not go through.

The reporter then has:

- `listFeedbackReports(cursor?)`: their own reports that are still kept, newest first. The list is
  paged, `FEEDBACK_REPORT_PAGE_SIZE` (50) a page with a cursor, since a user can keep more reports
  than one answer holds. The cursor is the id of one of the reporter's own reports and no other
  value is taken: the admins' list is paged by a report's number, which counts every report the
  deployment was sent, so a reporter is never handed one and cannot page by one;
- `getFeedbackReport(reportId)`: one report with its public thread, oldest entry first;
- `readFeedbackReportImage(reportId, imageId)`: one image's bytes, as a stream;
- `replyToFeedbackReport(reportId, text)`;
- `getUnseenFeedbackReportCount()` and `markFeedbackReportSeen(reportId)` (see
  [The count](#the-count)).

Every one of them answers `notFound` for a report that is not the caller's, exactly as for one
that does not exist.

## The thread

Each report has a thread of entries (`FeedbackReportEntry`). An entry has an author, a time, a
visibility, and a text bounded as the report's is; an admin's entry also says how their call
reached the deployment (`via`, as on an audit record).

- **`"public"`** entries are read by the reporter and the admins.
- **`"admins"`** entries are read by the admins alone.

The reporter writes public entries only and reads public entries only. Admins write both kinds
(`addFeedbackReportEntry(reportId, text, visibility)`) and read both. An admins-only entry never
reaches the reporter: not through a method, a count, a time or an id.

- **Entry ids are random and opaque.** A numbered id would tell a reporter how many entries the
  thread holds, and so how many notes the admins wrote between two of theirs.
- **The reporter's report carries nothing an admins-only entry moves.** It is built without the
  links and without the time the thread last grew (`updatedAt`), which an admins-only entry
  changes.
- **The bounds are counted apart.** A thread holds up to `MAX_FEEDBACK_REPORT_THREAD_ENTRIES` (200)
  entries of each of three kinds: the reporter's replies, the admins' public entries, and the
  admins-only ones. A reporter who fills their side cannot stop the admins answering, and a full
  thread (`threadFull`) tells a reporter nothing of the admins' notes, since only their own
  replies count against them.
- **A reporter reads an admin by name alone.** An admin's entries and status lines reach the
  reporter with the admin's display name and no id: an admin's id is their account name, which
  can be an email address, and a thread only has to say who answered. The id is returned to
  admins only. The rule is how the entry was written (through the admins' methods), not a
  comparison of ids, so it holds for an admin who files a report too.

A reporter may write `MAX_FEEDBACK_REPORT_REPLIES_PER_DAY` (100) replies in a UTC day, over all
their reports (`tooManyReplies`).

## Statuses

| Status | Meaning |
| --- | --- |
| `new` | Filed, and no admin has set a status. |
| `investigating` | An admin is looking into it. |
| `answered` | An admin answered, and expects nothing more. |
| `waitingOnReporter` | An admin asked the reporter something. |
| `withAdmin` | Back in front of the admins: the reporter replied to a report that was `answered` or `waitingOnReporter`. |
| `closed` | Done. The reporter can no longer reply or add an image. |

Admins set any status (`setFeedbackReportStatus()`). A reporter sets none, with one exception: their
reply to a report that is `answered` or `waitingOnReporter` moves it to `withAdmin`, which is what
puts it back in front of the admins. A reply to a report in any other open status leaves the
status alone, and a closed report takes no reply (`closed`). An admin's written entry changes no
status: the admin sets it separately.

**A status change is a public line in the thread that names the admin who made it.** It has no
text, and it tells the reporter where the report stands without counting as an answer:

- it does not raise the reporter's count of unseen reports;
- it is outside the thread's bound, so a full thread can still be closed;
- setting the status a report already has adds nothing.

The reporter's reopening reply carries the status it set (`withAdmin`) the same way.

## Links

Admins attach a short list of links to a report (a ticket, a pull request) with
`setFeedbackReportLinks()`: at most `MAX_FEEDBACK_REPORT_LINKS` (10), each an `http` or `https` URL
of at most `MAX_FEEDBACK_REPORT_LINK_LENGTH` (2,000) characters. A link is kept as the URL the
server parsed (its normalised form), never as the text sent, so what a report returns is what was
checked. Links are shown to admins only.

## Priority

A report has no priority when it is filed. An admin gives it one with
`setFeedbackReportPriority()`: low, medium or high, or `null` to take it back. It is the admins'
own triage: the reporter neither sets it nor reads it, and nothing a reporter's method returns
holds it. Setting it adds no line to the thread and does not move when the thread last grew, so
a report shows the priority it has, not who set it or when, as for its links. The admins' list
filters by a priority, or by the reports that have none (`unprioritized`).

## Who reads what

| | The reporter | Admins |
| --- | --- | --- |
| The report: text, priority, context, status, images | Their own reports | Every report |
| Public entries and status lines | Yes, an admin named without their id | Yes |
| Admins-only entries | Never | Yes |
| Links, and when the thread last grew | Never | Yes |
| The grant given with the report | Yes | Yes, with its time left |
| Images | Their own reports' | Every report's |

The admins' methods are `listFeedbackReports(options)` (newest first; filtered by status, priority,
reporter and workspace, which combine; paged with a cursor), `getFeedbackReport()`,
`addFeedbackReportEntry()`, `setFeedbackReportStatus()`, `setFeedbackReportLinks()` and
`readFeedbackReportImage()`. Each checks again, on every call, that the caller is still a deployment
admin (`notAdmin`).

### The count

Feedback shows how many of the reporter's reports hold a public entry an admin wrote that they
have not marked seen (`getUnseenFeedbackReportCount()`, and `OwnFeedbackReport.unseen` on each
report). Only a written public entry by an admin raises it: an admins-only entry and a bare status
change do not.

- **The count is read, not pushed.** The Workshop asks again to refresh it; no event is raised to
  the reporter's sessions.
- **Marking a report seen marks what it holds when the call arrives**
  (`markFeedbackReportSeen()`), which can be more than the caller last read. A client therefore
  reads the report again after marking, as Feedback does.

## The grant given with a report

A reporter can give admins a grant to read content with the report: for the workspace the report
names (`Overseer.grantAdminAccess({ reportId })`), when they own it or are a collaborator who can
edit it, or for all the workspaces they own
(`AuthenticatedApi.grantAccountAdminAccess({ reportId })`). The report then shows which grant came
with it, and admins see how long it has left. A collaborator who can only use a gadget can file a
report but cannot grant, and neither can one who can edit a workspace only its owner adds people
to (`ownerInvitesOnly`).

- **The link is made by the server, from the reporter's own grant call**, never on a client's
  word: the workspace or the account that stores the grant tells the report store.
- **It is checked before the grant is given** (`checkGrantLink()`): the report is the caller's,
  it names that workspace (or, for the account-wide grant, no workspace or one its reporter owns),
  and it shows no live grant but the one the call renews. A report that cannot show the grant
  refuses the call (`notFound`), and no grant is given or renewed.
- **It is made after the grant is stored** (`noteGrant()`). If the link then fails, a grant that
  call gave is ended, so the caller is never told the call failed while a grant it gave stays
  live. An account-wide grant the call only renewed stays renewed, with its later end, since
  ending it would take away access given before; the call fails all the same.
- **A report shows one grant.** Once it has ended, the reporter can give another with the same
  report, which replaces it.
- **A workspace keeps one grant, as the account does.** Giving it again, with another report or
  with none, renews it in place: every report that shows it goes on showing it, with its later
  end, and the grant names the last report it was given with. Ending it ends it on all of them.
  An ended grant tells its reports of its end once more before a fresh grant replaces it, since
  nothing could send that end afterwards.
- **An account-wide grant is linked only to a report that names no workspace or one its reporter
  owns**, so a report never shows a grant that does not cover its workspace. One account-wide
  grant can be linked to several reports.
- **A collaborator's grant is the workspace's one grant.** The workspace keeps a single record,
  whoever gave it: `grantedBy` names who gave or last renewed it, and its owner and every
  collaborator who may give it may renew or end it. The store keeps its copy under the
  workspace's owner and links it to the report of whoever gave it. The owner is not told, and
  reads it with `getAdminGrant()`.

**What a report shows is a display copy.** The workspace's or the account's record is the
authority, and the copy is the last that record's holder reported:

- a renewal or an end is passed on after it is stored, best effort. A revocation that could not
  be passed on shows as live until the grant's end;
- ending the grant again sends the end again, so pressing End access a second time, which
  Feedback still offers while the copy says live, repairs the copy;
- an admin's content call is decided by the workspace when it is made, never by the copy.

**The store keeps a copy of a grant only while a report names it.** A replaced link's copy and a
deleted report's copy are deleted in the same step, and a grant no report names is never stored.
Grants are given and ended without limit, and they cannot grow the store.

## Images

A report takes up to `MAX_FEEDBACK_REPORT_IMAGES` (5) images, each added with
`addFeedbackReportImage(reportId, image, byteLength)`: a stream of the image's bytes and their
number.

- **The format is recognised from the bytes**, the first 12, never from a name or a type the
  client sent: PNG, JPEG or WebP (`FEEDBACK_REPORT_IMAGE_TYPES`), and anything else is refused
  (`imageNotRecognised`) before a byte is sent to storage.
- **An image is at most 5 MiB** (`MAX_FEEDBACK_REPORT_IMAGE_BYTES`, `imageTooLarge`): the size a PNG
  capture of a browser tab on a high-density display fits in. The Workshop re-encodes a larger
  capture or file before sending it.
- **A reporter's reports hold at most 50 MiB of images together**
  (`MAX_FEEDBACK_REPORT_IMAGE_BYTES_PER_USER`, `imageQuotaReached`): ten images of the largest size,
  over all the reports of theirs that are still kept. The images have no bound as a whole, so
  this is what bounds how much they grow: by 50 MiB a reporter, for as long as the retention keeps
  their reports. A report whose image is refused for the quota is still filed, without that image.
- **An upload declares its length.** `byteLength` is checked before a byte is read (a whole
  number, at most the bound, and at least the 12 bytes a signature takes), and the stream must
  then hold exactly that many bytes: one that holds more or fewer fails, and nothing of it stays
  stored.
- **An upload in progress holds its declared length** of the reporter's 50 MiB, and its place
  among the report's five, from the moment it is accepted until it ends. Uploads racing each
  other therefore count each other's, and cannot pass a bound together.
- **A reporter has at most two uploads in progress at a time**
  (`MAX_FEEDBACK_REPORT_IMAGE_UPLOADS_PER_USER`, `tooManyUploads`), over all their reports. Each is
  a stream and an open put held in the one deployment-wide store, so a reporter may not hold one
  for every slot of every open report. An upload that was interrupted counts until the store has
  cleared it away, some minutes later.
- **A report already past its retention takes no image** (`notFound`), and neither does a closed
  one (`closed`). An upload must not put off a deletion that is due.
- **Images are streamed in and out.** An upload goes to storage as it arrives, a piece at a time,
  and a read returns the stored object's own byte stream: nothing is held whole, in the store or
  in the session Worker, which reads no byte of an image either way.
- **An image is rendered only as an image of the recognised type.** A report lists each image
  with the format the server recognised (`FeedbackReportImage.type`), and the Workshop shows the
  bytes through an object URL in an `<img>`, typed as that format and nothing else. No HTTP
  route serves an image, so no response can be sniffed, navigated to or rendered as a document:
  inline HTML and SVG have no way in.

### Where images are kept

An image's bytes are one object in an R2 bucket that holds nothing else, bound to the backend as
`FEEDBACK_IMAGES` (`gadgets-feedback-images` in the committed config). The blueprint bucket holds no
report image. The image's row in the report store holds everything else (its format, its length,
its reporter, whether its upload finished) and is what decides who reads it, how many a report
has and how many bytes a reporter holds. Nothing but the bytes is stored on the object.

**The key is not the access control.** An object is named `<report id>/<image id>`, two random
ids, built from rows alone and returned by no method. What protects an image is this:

- the bucket is private: it is never made public or served from a domain;
- no HTTP route and no URL serves an image;
- one source file (`feedback-reports.ts`) uses the binding;
- both reads (`readFeedbackReportImage()` on either API) check the row before the object is opened:
  that the image is stored in that report, and, for the reporter's read, that the report is
  theirs.

**A row before its object, an object deleted before its row.** A row is inserted before its
object is put, and deleted only after the delete of its object has resolved. So what a failure
leaves is a row, which is retried, and never an object nothing names.

**The upload runs in the report store**, not in the session Worker that received the stream. One
class then writes the row before its object and deletes it after, no path reaches an object
without the row's check, and an upload whose session dropped is cleared away by the code that
began it. The cost is that an image's bytes pass through the deployment-wide object: they pass as
a stream, an image is 5 MiB at most, and the object serves other calls while it waits.

**An upload that never finishes leaves nothing.**

- An upload is cut off after 5 minutes: its stream is cancelled and the call fails.
- The byte that completes an image is sent to the bucket only once its stream has ended. The
  bucket stores an object as soon as its body is complete, so until then it holds nothing of the
  upload, and a stream that runs long, runs short or fails stores no object.
- An upload deletes its object only after its put has settled: a delete sent while the put is in
  flight can be answered before the put lands.
- An unfinished upload's row and object are swept after 10 minutes, before the next upload is
  accepted and at the start of every daily run. Ten minutes is twice what an upload is given, so
  an upload that is still being received is never swept.

**Deletion.** An image is deleted with its report, by the retention's daily run (see
[Retention](#retention)), objects first and rows second. Nothing a reporter does puts a due
deletion off: an upload to a report already past its retention is refused. While the bucket
cannot be reached, the run deletes the due reports that have no image, keeps the others whole,
and comes back in an hour, so a report with images can outlive its retention until the bucket
answers.

**For an operator:**

- the bucket is never made public or served from a domain;
- an object deleted by hand shows as an image that cannot be read; the report and its other
  images are unaffected;
- no lifecycle rule is needed: the daily run deletes;
- no lock rule may be put on it. The binding's batch delete reports only a failure of the whole
  call, not of one key, so an object a lock kept would lose its row and never be retried;
- the bucket has no bound as a whole. Its growth is bounded by the 50 MiB a reporter may keep,
  for as long as the retention keeps their reports.

**What a deployment needs.** The bucket has to exist before a deployment runs a release that has
the binding:

- the release manifest names it `$R2_FEEDBACK_IMAGES_NAME`, as it names the blueprint bucket
  `$R2_BLUEPRINT_CONTENT_NAME`: a bucket provisioned at deploy time
  (`scripts/release/manifest-lib.ts`);
- a deployment made with its own `wrangler deploy` creates the bucket its config names: the
  Wrangler this repository pins (4.154.0) provisions a bucket that does not exist by default;
- every pull request preview gets one of its own;
- `pnpm dev-server`, `pnpm run-local` and the tests use a local one, with nothing to set up.

## Retention

A report is kept for 90 days from its filing (`DEFAULT_FEEDBACK_REPORT_RETENTION_DAYS`) unless an
admin sets another retention, and is then deleted with its thread, its images and its copy of a
grant.

- **The setting** is `AdminApi.setFeedbackReportRetentionDays(days)`, in the Reports tab: a whole
  number of days from the deployment's minimum to `MAX_FEEDBACK_REPORT_RETENTION_DAYS` (3650). It is
  an admin setting like any other, recorded in the admin audit log before it takes effect.
- **The floor** is the backend's `FEEDBACK_REPORT_RETENTION_MIN_DAYS`: the fewest days a report is
  kept, whatever admins choose. It is 90 when unset, blank or invalid, and works exactly as the
  audit log's `ADMIN_AUDIT_RETENTION_MIN_DAYS` does (see
  [admin-access.md](admin-access.md#the-environments-bounds)). `getSettings()` reports the
  retention as `feedbackReportRetentionDays`: `chosen`, `min` and `effective`.
- **The daily run is the one place reports are deleted** (the store's `alarm()`). It asks
  `AdminSettings` for the committed retention each time, never a mirror and never a value it
  kept, and deletes the reports filed before it, 100 a run, a minute apart while more are due.
  If the retention cannot be asked, it deletes nothing and comes back in an hour. The reports
  with no image go in the step that read it, before the bucket is called for anything, the sweep
  of uploads that never finished included; one with images goes only if the retention, asked
  again once the bucket has deleted its images, still has it due, so a retention lengthened
  meanwhile keeps the report and its thread, without the images already deleted.
- **A report therefore outlives its retention by about a day**, and by longer only while its
  images cannot be deleted from their bucket. No read filters by age: until the run deletes it, a
  report past its retention is still listed and read.

## What is recorded where

Reading and writing reports is not recorded in the admin audit log. A report is written to the
admins, so an admin reading it is what it is for, and its thread is its own record of who did
what: each entry and each status line keeps its author, its time and, for an admin's, how the
call reached the deployment. So `addFeedbackReportEntry()`, `setFeedbackReportStatus()` and
`setFeedbackReportLinks()` are the three `AdminApi` methods that write without an audit record.
The links are the exception to that record: replacing them adds no line to the thread and keeps
no author and no time, so a report shows the links it has, not who set them or when.

What is recorded there:

- **a change of the retention**, as a setting record;
- **a content read of the reporter's workspace**, as every admin call into a workspace is, with
  the id of the grant it ran under (see [admin-access.md](admin-access.md#the-audit)). A report
  gives admins no access by itself: content is read only under a live grant, through a view
  opened for content.

A grant from the workspace's side, given with a report or not, is that side's own record and is
not in the audit log either; the report's copy of it is where admins see it.

## The Workshop

- **Report feedback** is one component (`features/feedback-reports/`), offered on the Feedback page,
  in the editor's phone menu and in a workspace's row menu. Opened from a workspace, it carries the
  workspace, the open chat and the open gadget as the report's context; the use-only view of a
  gadget carries the workspace and that gadget. The Feedback page's Report feedback files from where
  the user menu that opened the page was (the editor's top bar included), and from the home page
  when the page was reached another way. A chat or gadget that is gone by the time the report is
  sent (refused `contextNotFound`) does not hold the report back: the dialog files it again for the
  workspace alone.
- **The dialog** names what the report is about (the workspace's title, then its open chat or
  gadget) and links to Feedback, as plain text on that page. It asks what went wrong, a priority,
  images, and what to give admins access to:
  Metadata only (the default, and no grant), or Content, for this workspace or for all my
  workspaces, for 72 hours, which the reporter can end sooner. The content options appear only
  for the workspace's owner and only where the deployment allows content
  (`ServerConfig.adminContentGrants`); from the home page only "all my workspaces" is offered. It
  says that everything an admin reads under a grant is recorded.
- **Images in the dialog**: an opt-in Capture this tab button, which uses the browser's own
  screen-capture prompt (`getDisplayMedia`, preferring the current tab), takes one frame, stops
  the capture at once and shows the frame as a preview the user can remove; and images the user
  picks, drops or pastes. Five in all. A capture that cannot take its frame within three seconds
  of the prompt's answer (the page went to the background, or the capture delivers nothing) is
  stopped with no picture, and a press whose prompt is still unanswered is withdrawn when the
  dialog closes or goes away. Where the browser has no screen capture the button is
  absent, and nothing is captured without the press and the browser's prompt.
- **Feedback** (`/feedback`, in the user's own menu, which carries the count and marks the avatar):
  the reporter's reports with their statuses, the public thread where they reply, the images they
  sent, and the grants they gave, each with Renew and End access. End access ends that one grant,
  and the page says so: any other grant the owner gave stays until it is ended too.
- **The Reports tab** of the admin panel: the list with its filters, a report with its whole
  thread, a reply, an admins-only note, the links, the status, the images, the grant that came
  with it and its time left, the retention setting, and the way into the workspace's admin page.

## Error codes

Expected refusals carry a code from `FEEDBACK_REPORT_ERROR_CODES` (read with
`getFeedbackReportErrorCode()`):

| Code | When |
| --- | --- |
| `FEEDBACK_REPORT_NOT_FOUND` | No such report, or one that is not the caller's; an image that is not stored in it; an upload to a report past its retention; a report that cannot be linked to the grant being given. |
| `FEEDBACK_REPORT_CONTEXT_NOT_FOUND` | The report names a workspace, chat or gadget its reporter cannot open. |
| `FEEDBACK_REPORT_CLOSED` | A reply or an image for a closed report. |
| `FEEDBACK_REPORT_TOO_MANY` | The reporter filed `MAX_FEEDBACK_REPORTS_PER_DAY` reports today. |
| `FEEDBACK_REPORT_TOO_MANY_REPLIES` | The reporter wrote `MAX_FEEDBACK_REPORT_REPLIES_PER_DAY` replies today. |
| `FEEDBACK_REPORT_THREAD_FULL` | The thread holds `MAX_FEEDBACK_REPORT_THREAD_ENTRIES` entries of the kind being written. |
| `FEEDBACK_REPORT_TOO_MANY_IMAGES` | The report already has five images, uploads in progress included. |
| `FEEDBACK_REPORT_IMAGE_TOO_LARGE` | The declared length is over 5 MiB. |
| `FEEDBACK_REPORT_IMAGE_NOT_RECOGNISED` | The bytes are not a PNG's, a JPEG's or a WebP's. |
| `FEEDBACK_REPORT_IMAGE_QUOTA_REACHED` | The reporter's reports would hold more than 50 MiB of images. |
| `FEEDBACK_REPORT_TOO_MANY_UPLOADS` | The reporter already has two uploads in progress. |

The admins' methods also refuse with `ADMIN_NOT_ADMIN`.

## Code and tests

Unit suites, in `packages/workshop-backend/__tests__/`:

- `feedback-reports.test.ts`: the store. Filing and its daily bound; who is kept and how much; the
  reporter's paged list; the thread, with an admins-only entry reaching the reporter through no
  method, count or time and an admin named without their id; the three bounds counted apart; the
  statuses, the reporter's one move and a status line that does not count; links kept as parsed;
  the grant copy, linked, replaced and deleted with its last report; and the daily run with the
  committed retention.
- `feedback-report-images.test.ts`: images. The formats recognised from bytes; each bound, racing
  uploads included; a declared length the stream must match; an upload cut off, and one swept;
  what a failed upload leaves in the bucket; the reads, with the row checked first; and deletion
  with a report, while the bucket answers and while it does not.
- `feedback-report-context.test.ts`: `feedbackReportContext()` for an owner, a `build` and a `use`
  collaborator, a stranger and a workspace that does not exist, writing nothing.
- `chat-attachment-validation.test.ts` also covers `imageMimeTypeOf()`.
- `admin-owner-grants.test.ts` and `admin-account-grant.test.ts` cover the grant given with a
  report from the grant's side (see [admin-access.md](admin-access.md#tests)).

The integration suite, `packages/integration-tests/__tests__/workshop-feedback-reports.test.ts`,
follows a report from filing to closing with images, through both APIs.

Frontend suites, in `packages/workshop-frontend/src/`:

- `features/feedback-reports/`: the dialog (`ReportFeedbackDialog.test.tsx`, and its browser test,
  which drives the capture with a faked `getDisplayMedia`), the capture and the re-encoding
  (`captureTab.test.ts`, `reportImage.test.ts`), the images shown (`FeedbackImages.test.tsx`),
  Feedback (`MyFeedback.test.tsx`, `MyFeedback.browser.test.tsx`), and the one dialog every Report
  feedback item opens (`ReportFeedbackHost.test.tsx`).
- `components/UserMenu.test.tsx`: the user menu's Feedback item and where it carries, the count
  the menu carries and the mark on the avatar, and when the count is read.
- `features/admin-reports/`: the Reports tab (`AdminReportsPanel.test.tsx` and its browser
  test), its filters and its retention setting (`reportFilter.test.ts`, `reportSettings.test.ts`).
