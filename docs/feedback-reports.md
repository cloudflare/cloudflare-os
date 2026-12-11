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
| The switch (`feedbackReportsEnabled`), the retention floor (`minFeedbackReportRetentionDays`), a user as a report names them (`namedUser`) | `packages/workshop-backend/src/admin-access.ts` |
| Report feedback, its dialog and the Feedback page | `packages/workshop-frontend/src/features/feedback-reports/` |
| The admin panel's Reports tab | `packages/workshop-frontend/src/features/admin-reports/` |

## Turning it on

Feedback reports are off unless the backend Worker's `FEEDBACK_REPORTS` is `on`, in any case and
trimmed (`feedbackReportsEnabled()`, which reads it as `adminWorkspaceWritesEnabled()` reads
`ADMIN_WORKSPACE_WRITES`). Unset, blank and `off` are off; any other value is off too, logged as
an error once per isolate and never with the value.

- **While it is off** every report method, the reporter's and the admins', is refused
  `FEEDBACK_REPORTS_OFF` before a report is read or stored, and so is a grant given with a
  `reportId`, before the grant is stored. The store asks the switch too, in its own
  environment, so a session whose Worker still runs the earlier one after a redeploy is refused
  there. A grant renewed or ended without one still tells the store, which updates the copy its
  reports show, so that they show the grant's true end once the switch is back on; it links and
  stores nothing new. `ServerConfig.feedbackReports` is absent and `getSettings()` leaves out
  `feedbackReportRetentionDays`. The admin connection's report reads reach the store through
  `AdminApiImpl` and are refused the same way; its four report writes are refused before a card
  is queued, and one queued while it was on fails for good once approved (`FEEDBACK_REPORTS_OFF` is
  among `TERMINAL_REFUSALS`). `watchFeedbackReports()` binds nothing, a watcher bound earlier is not
  enabled, one enabled earlier is delivered nothing, and a view opened `forFeedbackReport` is
  refused.
- **What keeps running** is the store, with its migration, and its daily run, which goes on
  deleting reports and their images as their retention runs out. Turning the switch off deletes
  nothing, and turning it on again shows the reports still kept.
- **The `feedback-reports` UI flag** (Flagship, per user, on by default) hides the same UI from a
  user it is off for: a rollout or a kill switch. It turns on nothing the switch has off, and the
  server never reads it. Both designs show Report feedback, Feedback and the admins' Reports only
  while `ServerConfig.feedbackReports` is present and the flag is on (`useFeedbackReportsShown()`),
  so nothing shows while the server config loads, and neither reads the count of new replies
  meanwhile; an address of Feedback goes home. The key needs creating in Flagship only to turn it
  off for someone.

Where it is set:

- **`pnpm dev-server` and `pnpm run-local`**: on, unless `FEEDBACK_REPORTS=off pnpm dev-server`.
- **The tests** (the backend's vitest pool and the integration harness): on, unless a suite sets
  it off.
- **Pull request previews** (`scripts/preview/staging-config.ts`): on.
- **Your own `wrangler deploy` or workerd config**: the backend Worker's `vars`.
- **Deploy tools that write the backend's variables themselves** (the online deploy flow and the
  deployment starter's `cf-os deploy`): off until the tool passes `FEEDBACK_REPORTS=on` for the
  instance, since a value set in the Cloudflare dashboard lasts only until the next deploy.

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
reached the deployment (`via`, as on an audit record). An entry with no text is a bare change:
of the report's status (see [Statuses](#statuses)) or of its assignee (see
[The assignee](#the-assignee)).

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
  replies count against them. A change of status or of assignee is in none of the three, so a
  person can always close a report.
- **A reporter reads an admin by name alone.** An admin's public entries and public status
  lines reach the reporter with the admin's display name and no id: an admin's id is their
  account name, which can be an email address, and a thread only has to say who answered. The
  id is returned to admins only. The rule is how the entry was written (through the admins'
  methods), not a comparison of ids, so it holds for an admin who files a report too.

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
| `fixSuggested` | It needs a change to the code, which nobody has started. |
| `fixInProgress` | A change to the code is being made. |
| `fixProposed` | A change was proposed, and waits for review. |
| `closed` | Done. The reporter can no longer reply or add an image. |

Admins set any status (`setFeedbackReportStatus()`): whoever may set a status may set every one of
them, the three fix statuses included. A reporter sets none, with one exception: their reply to a report that is `answered` or `waitingOnReporter` moves it to
`withAdmin`, which is what puts it back in front of the admins. A reply to a report in any other
open status, the three fix statuses among them, leaves the status alone, and a closed report
takes no reply (`closed`). An admin's written entry changes no status: the admin sets it
separately. No status needs an assignee, and setting one changes none (see
[The assignee](#the-assignee)).

In the admins' list a report whose fix is suggested is shown as waiting on an admin, as a `new`
one and one that is `withAdmin` are.

**A status change is a line in the thread that names the admin who made it.** It has no text.
It is public when it changes the status the reporter reads, and for admins alone when it does
not (see [What the reporter reads](#what-the-reporter-reads)). A public one tells the reporter
where the report stands without counting as an answer. Either way:

- it does not raise the reporter's count of unseen reports;
- it is outside the thread's bound for a person, so a full thread can still be closed;
- setting the status a report already has adds nothing.

The reporter's reopening reply carries the status it set (`withAdmin`) the same way.

### What the reporter reads

`fixSuggested` and `fixInProgress` are the admins' own. The reporter reads both as `withAdmin`,
and reads `fixProposed` under the name "Fix in review".

- **One function says so**: `feedbackReportStatusForReporter()`, in
  `packages/workshop-shared/src/api.ts`. The report store builds everything a reporter reads
  with it (the report `submitFeedbackReport()` returns, the reporter's list, `getFeedbackReport()`
  and each entry of the thread), so the Workshop, the CLI and the API agree.
- **A change between statuses the reporter reads as the same one is a line only admins read**:
  `withAdmin` to `fixSuggested`, `fixSuggested` to `fixInProgress`, and each of those back.
  The reporter's thread holds no line for it.
- **Any other change is a public line**, which carries the status as the reporter reads it:
  a report moved from `answered` to `fixSuggested` shows its reporter a change to "With the
  admins".
- **Admins read the true status everywhere**: in their list, its filter, the report and its
  thread. The Reports tab's status control says what the reporter reads wherever that is not
  what the admins read.

The two statuses are kept out of the reporter's view of the report: the reporter's API, their
lists and the thread they read. They are not kept out of what an admin may write to the
reporter.

## The assignee

A report has at most one assignee (`FeedbackReportAssignee`): the deployment admin who holds it,
having said they are dealing with it. It is an admin's own call that makes them one. Nobody
assigns another person.

- **It is for admins alone.** `AdminFeedbackReport.assignee` names the holder (their id and
  display name), since when they hold the report, and how their claim reached the deployment
  (`via`), as an entry's author is recorded. It is in the admins' list and the report they
  read, and in nothing a reporter reads.
- **Assignment and status are independent.** Claiming or releasing a report changes no status.

`AdminApi.claimFeedbackReport(reportId, options?)` makes the caller the assignee:

| The report | What a claim does |
| --- | --- |
| Nobody holds it | The caller holds it, whatever `options.takeOverFrom` names. |
| The caller holds it | Nothing: no line. |
| Another admin holds it | Refused `assigned` (`FEEDBACK_REPORT_ASSIGNED`), a code no other refusal carries. |
| Another admin holds it, and `options.takeOverFrom` is that admin's id | The caller holds it instead. |
| Another admin holds it, and `options.takeOverFrom` names anyone else | Refused `assigned`, as a claim without it. |

- **Two admins' claims that race have one winner.** The store reads the holder and writes the
  new one in one step, so the second claim finds the report held and is refused `assigned`.
- **A take-over takes a report only from the holder the caller confirmed.** `takeOverFrom` is
  that admin's id, as the report shows it (`FeedbackReportAssignee.id`), and the store compares
  it with the holder in the step that writes the new one. A report that changed hands after
  the caller read it is therefore not taken from an admin the caller never named: the call is
  refused `assigned`, and the caller reads the report again and asks about the admin who holds
  it then. Two take-overs from one holder that race have one winner for the same reason. A
  report its holder released meanwhile has nobody to take it from, and is claimed.
- **The Workshop sets `takeOverFrom` after asking**, naming the holder.
- **A holder who is no longer a deployment admin stays shown as the assignee.** The store never
  asks who is an admin, and any admin can take the report over.

`AdminApi.releaseFeedbackReport(reportId)` leaves a report the caller holds with no assignee. A
report nobody holds is left as it is, and one another admin holds is refused `assigned`: its
holder alone releases it, and an admin who is to hold it instead takes it over.

**Each claim, take-over and release is a line in the thread that only admins read.** It has no
text, names the admin and says how the call arrived, as a status line does, and is outside the
thread's bounds.

**The admins' list is filtered by assignee**: `AdminFeedbackReportQuery.assignee` keeps the
reports one admin holds, by the id a report shows for its assignee, and `unassigned` keeps the
reports nobody holds. They combine as every filter does, so the two together match nothing.

**`AdminApi.whoami()` names the calling admin** as reports name them (`NamedUser`): the `id` an
entry they wrote carries as its author's and a report they hold as its assignee's, with their
display name as it is now. Code compares a report's `assignee.id`, or an entry's `author.id`,
with it to tell its own admin's reports from another's.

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
| The report: text, context, images | Their own reports | Every report |
| The status | As a reporter reads it: never `fixSuggested` or `fixInProgress` | The true status |
| Public entries and public status lines | Yes, an admin named without their id | Yes |
| Admins-only entries, status lines for admins alone, changes of assignee | Never | Yes |
| The assignee | Never | Yes |
| The priority | Never | Yes |
| Links, and when the thread last grew | Never | Yes |
| The grant given with the report | Yes | Yes, with its time left |
| Images | Their own reports' | Every report's |

The admins' methods are `whoami()`, `listFeedbackReports(options)` (newest first; filtered by
status, priority or none, reporter, workspace and assignee, which combine; paged with a cursor),
`getFeedbackReport()`, `addFeedbackReportEntry()`, `setFeedbackReportStatus()`,
`claimFeedbackReport()`, `releaseFeedbackReport()`, `setFeedbackReportLinks()`,
`setFeedbackReportPriority()` and `readFeedbackReportImage()`. Each checks again, on every call,
that the caller is still a deployment admin (`notAdmin`).

### The count

Feedback shows how many of the reporter's reports hold a public entry an admin wrote that they
have not marked seen (`getUnseenFeedbackReportCount()`, and `OwnFeedbackReport.unseen` on each
report). Only a written public entry by an admin raises it: an admins-only entry and a bare change
of status or of assignee do not.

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
what: each entry, each status line and each change of assignee keeps its author, its time and,
for an admin's, how the call reached the deployment. So `addFeedbackReportEntry()`,
`setFeedbackReportStatus()`, `claimFeedbackReport()`, `releaseFeedbackReport()`,
`setFeedbackReportLinks()` and `setFeedbackReportPriority()` are the six `AdminApi` methods that
write without an audit record. The links and the priority are the exceptions to that record:
setting either adds no line to the thread and keeps no author and no time, so a report shows
the links and the priority it has, not who set them or when.

What is recorded there:

- **a change of the retention**, as a setting record;
- **a content read of the reporter's workspace**, as every admin call into a workspace is, with
  the id of the grant it ran under (see [admin-access.md](admin-access.md#the-audit)). A report
  gives admins no access by itself: content is read only under a live grant, through a view
  opened for content.

A grant from the workspace's side, given with a report or not, is that side's own record and is
not in the audit log either; the report's copy of it is where admins see it.

## Through the admin connection

A workspace's agents and gadgets reach the reports through the admin connection, as its owner, a
deployment admin (see [admin access](admin-access.md#through-an-agent)): the same reads as the
Admin API, and four writes queued as actions, which are made only once approved.

- **A reply to the reporter waits for a person**: no rule approves it. A note and a claim or
  release can be approved by a rule, since they stay among the admins, and so can a change of
  status, which reaches the reporter: they read a change of the status they see, and a rule that
  closes a report leaves its reporter unable to reply or add an image. A chat in Auto mode applies
  any of these three at once, with no rule. Any of them is approved without a person only in a
  workspace that holds no restricted data: once it has read a report or received
  a watcher's event through the connection, nothing there is approved without a person, so
  unattended triage waits for one too.
- **What it writes says so.** An entry, a change of status and a claim made through the
  connection carry `via: "gatekeeper"`, which the reporter reads too, and the workspace that holds
  the connection (`agent`), which only admins read.
- **It is bounded apart from people.** Its public entries, its admins-only ones, its changes of
  status and its changes of assignee are four more kinds, each bounded by
  `MAX_FEEDBACK_REPORT_THREAD_ENTRIES`, so an agent fills no part of a thread people write in, and a
  person can still close a report it filled.
- **It takes no report over.** A claim, or a release, approved while another admin holds the
  report changes nothing and still finishes, so that it holds back no later action; compare
  `getFeedbackReport()`'s assignee with `whoami()` to learn whether a claim took.

**Watching.** `AdminBinding.watchFeedbackReports(watcher)` asks for an event with each report filed
(`"reported"`) and each write to one after (`"changed"`, with what it was, a priority set or
cleared included, and the status it set, if any): ids and labels only, never a report's text, its
images, its priority or who wrote.
The store keeps each enabled watcher in the kit's `HookRegistry` on its own storage, queues the
event in the same step as the write, so nothing of the delivery can refuse or delay a write, and
delivers from its alarm, which runs the retention sweep too, on the sweep's own schedule: an alarm
brought forward for a delivery sweeps nothing. A delivery that fails is retried, so
an event can arrive twice, under the same `eventId`, and events arrive in no set order. Each
delivery is recorded in the watching workspace and marks it as holding restricted data. What the
reporter attaches after filing (an image, a grant linked to the report) is told too, as `"image"`
and `"grant"`, so a watcher learns of the evidence that follows a filing. A grant is told only when
the report did not show it already, and once a day per report at most. An event that comes due
while the watcher's owner is no deployment admin, the connection is off or feedback reports are is
finished with no firing.

## The Workshop

- **Report feedback** is one component (`features/feedback-reports/`), offered in the user's own
  menu (Feedback, which carries the count and marks the avatar), on the Feedback page, in the
  editor's phone menu and in a workspace's row menu. Each opens the dialog at once. Opened from
  a workspace, it carries the workspace, the open chat and the open gadget as the report's context;
  the use-only view of a gadget carries the workspace and that gadget. The Feedback page's Report
  feedback is a general report, about no workspace. A chat or gadget that is gone by the time the
  report is sent (refused `contextNotFound`) does not hold the report back: the dialog files it
  again for the workspace alone.
- **The dialog** names what the report is about (the workspace's title, then its open chat or
  gadget) and links to Feedback, with the count of reports holding a new reply, as plain text on
  that page. It asks for the feedback and images. It asks for no priority: that is the admins'.
- **What the dialog gives admins** depends on where it was opened, and only where the deployment
  allows content (`ServerConfig.adminContentGrants`); elsewhere it offers and gives nothing:
  - **outside a workspace**: one checkbox, off, for the content of all the reporter's
    workspaces (the account-wide grant, linked to the report);
  - **in a workspace the reporter owns**: a choice of two under "Give admins access to", the
    content of this workspace, which is chosen as the dialog opens, or the content of all their
    workspaces, given in its place as the one account-wide grant, which covers this one. Either
    lasts 72 hours, and there is no choice that gives neither;
  - **in a workspace the reporter can edit**: the same "Give admins access to" with the content
    of this workspace as its one choice, chosen, since their own workspaces are not what the
    report is about;
  - **in a workspace the reporter can only use, or can edit where only its owner adds
    people**: nothing is given, and the dialog says that only the owner or someone who can edit
    it can.

  A reporter who does not want admins to read a workspace files from outside it. The report is
  filed first, and a grant that then fails is named beside the confirmation. The dialog says
  that everything an admin reads under a grant is recorded, and that it can be ended sooner in
  Feedback.
- **The reporter's feedback about the workspace** is a row of pills above the form, inside a
  workspace only: each opens its report on the Feedback page and shows its first line, its
  status and a mark for a new reply, closed ones included, so that one already sent is seen
  before another is. The dialog reads the newest page of the reporter's reports (50) once as it
  opens and filters them on the client (`feedbackAbout`), so a report older than that is not
  among them; a read that fails says so in a line and does not hold the report back. With text
  or an image not yet sent, a pill and the link to Feedback open in another tab, so the draft
  stays.
- **Images in the dialog**: an opt-in Capture this tab button, which uses the browser's own
  screen-capture prompt (`getDisplayMedia`, preferring the current tab), takes one frame, stops
  the capture at once and shows the frame as a preview the user can remove; and images the user
  picks, drops or pastes. Five in all. A capture that cannot take its frame within three seconds
  of the prompt's answer (the page went to the background, or the capture delivers nothing) is
  stopped with no picture, and a press whose prompt is still unanswered is withdrawn when the
  dialog closes or goes away. Where the browser has no screen capture the button is
  absent, and nothing is captured without the press and the browser's prompt.
- **Feedback** (`/feedback`): the reporter's reports with their statuses as a reporter reads
  them ("With the admins" for a fix that is suggested or in progress, "Fix in review" for one
  that is proposed), the public thread where they reply, the images they sent, and the grants
  they gave, each with Renew and End access. A workspace's
  grant is the same on every report that shows it, so End access on one ends it on all of them,
  and the page says so: the account-wide grant stays until it is ended too. Renew and End read
  the workspace's grant first and change nothing unless it is the one the report shows; Renew of
  one that has ended sends its end again.
- **The Reports tab** of the admin panel: the list with its filters, a report with its whole
  thread, a reply, an admins-only note, the links, the status, the priority, the assignee, the
  images, the grant that came with it and its time left, the retention setting, and a link to
  the workspace's records in the Audit log.
  - **The priority** control sets Low, Medium or High, or No priority, and reads the report
    again. A row of the list shows a priority only once one is set, and the list is filtered by
    one, or by No priority.
  - **The status** control lists the nine statuses under the admins' names ("Fix suggested",
    "Fix in progress", "Fix proposed") and says what the reporter reads wherever that differs.
    In the thread, a status line the reporter does not receive says so.
  - **The assignee** is on each row of the list ("Held by" and the holder's name, or
    "Unassigned") and in the report, with since when. The report offers the one thing its
    reader can do: "Assign to me" for a report nobody holds, "Release" for their own, and "Take
    over…" for another admin's, which asks first in a dialog that names the holder. A claim
    refused because another admin took the report first reads the report again and shows that
    holder. A take-over is from the holder the dialog named: refused because another admin
    holds the report by then, it leaves the dialog open, which asks again, names that admin and
    says that the one it named before no longer holds the report. Each change is a line of the
    thread.
  - **The assignee filter** is anyone, the admin reading the list ("Me") or nobody; a holder's
    name on a row filters the list by that admin, shown as a chip that removes the filter.
  - **The list stays behind an open report**, and each read of that report replaces its row.
    A read that shows the report has left the list's filters, or come back under them (its
    status, its priority, or who holds it: a claim under "Nobody", a release under "Me"), loads
    the list again, so that the admin returns to the list the server gives for those filters.

The reworked frontend (`packages/workshop-frontend-experimental`, see its `AGENTS.md`) has Report
feedback too, with the same dialog, in the user's own menu, on the Feedback page, a workspace's
more menu on the Workspaces page and a workspace's Settings tab, Feedback at the same address, and
the Reports tab as the Reports part of an admin's settings (`/settings?section=admin-reports`).

## Error codes

Expected refusals carry a code from `FEEDBACK_REPORT_ERROR_CODES` (read with
`getFeedbackReportErrorCode()`):

| Code | When |
| --- | --- |
| `FEEDBACK_REPORTS_OFF` | The deployment's `FEEDBACK_REPORTS` is not `on` (see [Turning it on](#turning-it-on)). |
| `FEEDBACK_REPORT_NOT_FOUND` | No such report, or one that is not the caller's; an image that is not stored in it; an upload to a report past its retention; a report that cannot be linked to the grant being given. |
| `FEEDBACK_REPORT_CONTEXT_NOT_FOUND` | The report names a workspace, chat or gadget its reporter cannot open. |
| `FEEDBACK_REPORT_CLOSED` | A reply or an image for a closed report. |
| `FEEDBACK_REPORT_TOO_MANY` | The reporter filed `MAX_FEEDBACK_REPORTS_PER_DAY` reports today. |
| `FEEDBACK_REPORT_TOO_MANY_REPLIES` | The reporter wrote `MAX_FEEDBACK_REPORT_REPLIES_PER_DAY` replies today. |
| `FEEDBACK_REPORT_THREAD_FULL` | The thread holds `MAX_FEEDBACK_REPORT_THREAD_ENTRIES` entries of the kind being written. |
| `FEEDBACK_REPORT_ASSIGNED` | Another admin holds the report (a claim that does not take it over from that admin, or a release by someone who does not hold it). |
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
  a priority set and cleared, in nothing its reporter reads; the grant copy, linked (to a
  collaborator's report too), replaced and deleted with its last report; and the daily run with
  the committed retention.
- `feedback-reports.test.ts` also covers the three fix statuses: each set; what each reader gets for each status and each move between two (the
  reporter's report, list and thread never hold `fixSuggested`, `fixInProgress` or a line for a
  move between statuses that read the same, and the admins' hold the truth); a reply that moves
  none of the three; and an admins-only status line counted as a change of status, never as a
  note.
- `feedback-reports.test.ts` also covers the assignee: a claim, the holder's own, another admin's
  refused with its code, two that race, a person's take-over from the holder they name, one
  refused from anyone else, two from one holder that race, a release by the holder alone, a
  holder who is no longer an admin, the list's two filters, each change as one admins-only
  line, and nothing of it in what the reporter reads.
- `feedback-report-images.test.ts`: images. The formats recognised from bytes; each bound, racing
  uploads included; a declared length the stream must match; an upload cut off, and one swept;
  what a failed upload leaves in the bucket; the reads, with the row checked first; and deletion
  with a report, while the bucket answers and while it does not.
- `feedback-report-context.test.ts`: `feedbackReportContext()` for an owner, a `build` and a `use`
  collaborator, a stranger and a workspace that does not exist, writing nothing.
- `chat-attachment-validation.test.ts` also covers `imageMimeTypeOf()`.
- `admin-owner-grants.test.ts` and `admin-account-grant.test.ts` cover the grant given with a
  report from the grant's side (see [admin-access.md](admin-access.md#tests)).
- `admin-api-impl.test.ts` covers `whoami()`, and a claim and a release passed to the store
  with the caller and the holder a take-over names.
- The switch: `admin-access.test.ts` reads `FEEDBACK_REPORTS` and `ServerConfig.feedbackReports`;
  `admin-api-impl.test.ts` and `admin-settings-audit.test.ts` refuse the admins' methods and the
  retention while it is off, before anything is read, and leave the retention out of
  `getSettings()`; the two grant suites refuse a `reportId` and renew and end a grant without
  the store.

The integration suite, `packages/integration-tests/__tests__/workshop-feedback-reports.test.ts`,
follows a report from filing to closing with images, through both APIs, and refuses every
method of both, keeping the report, after a redeploy that turns `FEEDBACK_REPORTS` off.

Frontend suites, in `packages/workshop-frontend/src/`:

- `features/feedback-reports/`: the dialog (`ReportFeedbackDialog.test.tsx`, and its browser test,
  which drives the capture with a faked `getDisplayMedia`), the capture and the re-encoding
  (`captureTab.test.ts`, `reportImage.test.ts`), the images shown (`FeedbackImages.test.tsx`),
  Feedback and what it calls each status (`MyFeedback.test.tsx`, `MyFeedback.browser.test.tsx`), what
  the dialog gives admins in each of its five cases and the pills of the reporter's feedback
  about the workspace, read only inside one (the dialog's two suites, `feedbackAbout.test.ts`,
  `reportWorkspaceAccess.test.ts`), and the one dialog every Report feedback item opens
  (`ReportFeedbackHost.test.tsx`).
- `components/UserMenu.test.tsx`: the user menu's Feedback item, which opens the dialog from
  where the menu is, the count the menu carries and the mark on the avatar, and when the count
  is read; none of it, and no read, while feedback reports are hidden, as
  `ReportFeedbackHost.test.tsx` has no Report feedback item then. The new design's
  `FeedbackReportsProvider.test.tsx` and `settingsSections.test.ts` hold the same for its count,
  its pills and its Reports part; `reportContext.test.ts` and `fileFeedbackReport.test.ts` hold
  what its dialog gives and asks for, and `FeedbackReportPills.browser.test.tsx` the row.
- `features/admin-reports/`: the Reports tab (`AdminReportsPanel.test.tsx` and its browser
  test), the priority set and cleared, the assignee's controls, the take-over dialog, which asks
  again once the holder changed, the list loaded again once the open report crosses its
  filters, and what the status control says the reporter reads included; its filters and its
  retention setting (`reportFilter.test.ts`, `reportSettings.test.ts`).
