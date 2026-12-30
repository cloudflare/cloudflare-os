# Design record: the Google gatekeeper

Why `packages/gatekeeper-google` is built as it is: what Google was seen to do, the decisions that
follow from it, and what still rests on Google's documentation alone. Setup, operation and limits
are in [its README](../packages/gatekeeper-google/README.md), and how the code works today is in
[its AGENTS.md](../packages/gatekeeper-google/AGENTS.md). Most modules explain themselves in their
opening comment, and this file does not repeat them. Two parts have records of their own:
[waiting Gmail changes](gmail-simulation.md) and [Google Group mail](gmail-group-sharing.md). The
Docs, Drive and PDF figures were measured while each part was built. Measure again before you rest a
decision on one.

## Verified Google behavior

Each of these was seen against a live account, and the code depends on it.

### Docs

- **A read mask cannot select inside lists or named ranges.** Google refuses it, so those come
  whole. The mask saves about 7% of an answer for plain text, 16% for heavily formatted text and 52%
  for a document that is mostly tables. It is built from the same table as the pruning of the stored
  copy, so the two cannot differ. If Google refuses the mask, the read is made once more without it.
- **A revision ID can be used for 24 hours.** An approval therefore does not pin a batch to an older
  copy.
- **A tab ID exists only in the reply to `addDocumentTab`.** Google takes no ID from the caller, and
  does not put a named range sent in the same batch in the new tab. If the reply is lost, a tab with
  the right title could be a collaborator's.
- **Inserted text loses characters.** Google drops control and private-use characters, and does not
  insert inside a grapheme cluster. A kept letter next to a changed accent is written again.
- **Formatting a named style already gives is stored as inherited.** Italic written into a Heading 6
  reads back without its marker, so the preview shows it that way.
- **Leading tabs become the nesting level** when a paragraph becomes a list item. A new item is made
  without the tabs of its own text, which are written afterwards.
- **Merging joins the paragraphs of the cells, and sets each row's least height to the height it
  renders at.** Only Google knows that height, so a merge sends the old heights again.
- **Unmerged cells come back with the look they had while covered.** No read shows it, so an unmerge
  sets each to the merged cell's look.
- **A row added beside a pinned row is pinned too.** The change pins the old count again.
- **A row copies lone chips.** A dropdown alone in a cell is copied as a dropdown set to its first
  choice. A lone person, date, link or placeholder chip leaves a placeholder. Two or more person,
  date or link chips copy nothing. Other shapes have not been seen, and are refused.
- **A column added beside one that shares the page's width narrows the fixed columns, but only
  sometimes.** The change sets every fixed width back.

### Sheets

- **There is no revision to pin a write to.** See
  [Guarding a write](#guarding-a-write-to-a-spreadsheet).
- **A developer-metadata ID is stored at most once.** A batch that creates one cannot commit twice.
- **A merge clears every covered cell** and gives it the top-left cell's formatting. An unmerge
  restores neither. A value written into a covered cell is accepted and dropped.
- **Moved lines and merges.** Lines inserted inside a merge or among frozen lines join it, and lines
  at its edges do not. A merge left with one cell disappears.
- **A protected range** refuses a resize of its rows and columns but allows a freeze through it.
- **Sizes, font sizes and number patterns are not checked.** Google takes negative sizes, so the
  gatekeeper's own checks are the only ones.
- **The merges of chosen sheets** come only from an endpoint that needs a grant that may edit. If
  that is refused for the grant, all merges are read with `spreadsheets.get`.

### Slides

- **A new presentation always has the same object IDs:** master `simple-light-2`, title slide `p`,
  layouts `p2` to `p12`. This was seen on a personal account through the API and on a Workspace
  account in the editor. The simulation of a presentation that does not exist yet therefore reads a
  recording, and queued changes apply to the created one unchanged. If Google changes it, such a
  change fails and writes nothing.
- **Layout names are translated.** A Spanish account's editor gave `Título y cuerpo` with the same
  IDs. `createSlide()` takes IDs for that reason.
- **A new slide takes its layout from the master of the slide before it.** Deleting the last slide
  on a master also deletes that master and its layouts, unless it is the first.
- **Speaker notes and slide numbers** get their IDs only when Google creates the slide.
- **Theme colours are set all 12 at once.** Colours not given are merged in from a fresh read.
- **A revision is returned only to an account that can edit.** An account that can only view cannot
  change anything, since every write is pinned.
- **A table's `size` is always 3,000,000 EMU square.** The box is the sum of its rows and columns,
  and the height a row is drawn at is reported nowhere.

### Drive

- **A write can take effect and still answer with an error.** Drive applies it before it checks the
  response mask. An error alone never settles a write.
- **IDs from `files.generateIds` work for ordinary files and folders, not for Google's own types.**
  A second create under a used ID answers 409 and makes nothing.
- **`files.copy` copies app properties.** A copy must clear every marker the gatekeeper sets
  (`gadgetsConvertedFrom`, `gadgetsSourceModified`, `gadgetsUploadToken`, `gadgetsSaved`), or a
  later lookup would take it for the original.
- **An account that can only view a file is given an empty comment list, with no error.** The right
  to comment is checked before a listing. An empty look after a lost send proves nothing once that
  right is gone.
- **Drive cannot attach a comment to text,** with or without an anchor. A quote goes through Docs. A
  comment on a folder always answers with a server error, although Drive says it can be commented
  on.
- **Sharing a folder merges** what the grantee had inside it, at the same role or a lower one, into
  the folder's grant. Removing the folder's access then leaves nothing.
- **Inherited access cannot be lowered on a child.** Setting the role to exactly the inherited one
  drops the part given on the file.
- **`permissions.create` only raises a role,** and does not say when it changed nothing.
- **A link's permission has two IDs,** `anyoneWithLink` and `anyone`, and changes between them.
- **`addParents` alone and `removeParents` alone both misplace a file,** so a move sends both.
- **Lag.** A folder's content showed old access for up to 5 seconds after a sharing change, and
  about 2 seconds after a move. A file in a folder just trashed can read as live for some seconds.
- **`canRename` is true on the root of My Drive,** and the rename is then refused.

### Gmail attachments

Checked over HTTP/1.1 from a workstation, on four PDFs of 0.4 to 21 MB.

- `attachments.get?fields=data` answers with one object whose `data` is base64url with padding and
  no whitespace. `size` in the message's listing is the count of decoded bytes.
- There is no ranged read. An answer left unread was good after 45 seconds and reset after 60.
- Each listing gives an attachment a new ID. An ID still worked after 25 minutes.

### Workers and Workers AI

- **The 10,001st subrequest made while a Durable Object produces a stream it returned fails.** Model
  calls, Google requests and new service-binding calls share the count. A call on a stub it already
  holds does not count.
- **A cancel sent over RPC arrives only after the read it waits on.** Every stream therefore has an
  idle limit of a minute, or a stalled one would be held forever.
- **Durable Objects of one class share an isolate** only sometimes: 400 asked for from one place
  landed on 305 machines.
- **The model gave the same answer to the same image** with every seed that was tried. A band whose
  answer was cut off is split, not asked again.

## Decisions

### Grants and scope

- **Scope is enforced in code, not by the token.** `drive.file` does not reach a file a user picked,
  so Drive writes need `drive`, and that token reaches every file. Each write is checked when it is
  queued and again when it is approved: the binding's level, the grant, and that the file is still
  in scope.
- **Private grants are not resources.** Drive writes, created files, Office import, shared drives
  and group mail name nothing a user could bind. The button that needs one asks for it, so an
  account that never uses the feature is never asked.
- **The Drive writes grant goes with every Drive consent.** One consent serves read and write.
  Read-only is a choice of each connection. A deployment has `GOOGLE_DRIVE_ACCESS`.
- **`GOOGLE_DRIVE_ACCESS` refuses a write URL instead of narrowing it.** A narrowed binding would
  stay read-only after the setting is lifted. An existing read and write binding is narrowed only
  while the setting holds. An unknown value means read-only, so a typing error cannot open Drive.
- **A missing grant leaves a write pending; anything else about the file fails it.** A user can
  repair the first by consenting.

### Sending a write once

- **Look before a resend.** Google's APIs take almost no idempotency keys, and a lost answer proves
  nothing. A send leaves a marker, and the next approval looks for what the send made. Three ways to
  look, best first:
  1. An ID reserved when the change is queued: folders, ordinary copies, uploads. It can be resent
     safely, and the result can be simulated under its real ID.
  2. A marker inside the write: a named range in a Doc, developer metadata in a spreadsheet.
  3. A random token or the state itself: a converted copy, a comment's text, a file's name or
     folder.
- **A write that can only be searched for is sent once.** Drive's search lags, so "not found" proves
  nothing. The action stays pending, and rejecting it leaves whatever was made.
- **A lost Slides write is resent only at the revision it was first sent at.** If that is refused, a
  read counts only what the batch would have changed. If that cannot tell, as for a batch that only
  formats, the outcome is unknown and the write is never retried.
- **The fence is the account that queued the change.** Sharing, moves, copies and uploads are tied to
  the Drive permission ID of that account. After the identity read, everything runs on the token
  that answered it, so a reconnect in the middle of an approval changes nothing. A rename also runs
  on one such token, but is made as whichever account is connected. Comments are not tied, so a
  reconnect as somebody else between a send and its retry can post one twice.
- **Drive reads of a waiting copy or upload ask Drive first once a send was made.** The file may
  exist although the action still waits.
- **An upload leaves its marker only before the last chunk.** Drive makes nothing until all bytes
  are there, so a failure before that is safely repeated. The folder is proved again just before
  that chunk.
- **A replacement first pins the current revision** (`keepForever`), then is recognized by checksum.

### What reads show

- **A waiting change shows in reads if its result can be known exactly. If not, it is refused when
  it is called, or its values read `null`.** A guess would make later changes build on something
  false.
- **Moves and renames are not simulated.** To show a file in another folder, the code that keeps a
  folder binding inside its folder would have to accept a file that is not there. These actions
  pause the agent's turn instead.
- **On a folder binding, a write is refused while a move waits on its path.** The write names the
  path, which the move would change.
- **Exports and copies are refused while the file has waiting edits.** Drive would leave out what
  the agent's own reads show. An edit queued before a copy holds that copy back.

### Approval and auto-approval

- **Sharing and moves always wait.** Both change who has access, and a move does it without naming
  anyone. A rename and a copy change nobody's access.
- **A warning goes at the start of the title and the text.** Two approval surfaces offer Approve on
  a row that shows only a title and two lines.
- **"Outside" compares mail domains and nothing else.** It is not said for `gmail.com` accounts. If
  Drive gives no address, the approval says that first.
- **Anything another user wrote is shown as a field, never as Markdown.**
- **A formula is safe only if every function in it is a known built-in** that works from the
  spreadsheet alone. `HYPERLINK`, `LET`, `LAMBDA` and named functions are not: they can carry data
  to a site or hide a call. The same reason holds back a copy or an upload converted into a Sheet.
- **An image URL is never auto-approved in Slides.** Google fetches it, and the URL can carry
  whatever the agent encoded.
- **Deletions can be auto-approved where version history restores them.**

### Creating files

- **Docs, Sheets and Slides are made in My Drive and then moved.** Their own create calls cannot
  name a folder. Drive's `files.create` can, but it loses the default `Sheet1` and the fixed Slides
  IDs the simulations rely on. The folder is checked first, so a bad choice makes no file.
- **Uploads and copies ignore the domain's default visibility.** An agent's file should have only
  the sharing its approval named. A user's own save follows the domain's default, as Drive does.

### Guarding a write to a spreadsheet

A batch stores a digest of what it overwrites or deletes, the title and size of the sheets it names,
and the order of all sheets when it adds or copies one. It is compared with a fresh read at
approval. Cells that earlier waiting changes write are expected to hold what those enter, so a batch
built on a rejected one fails. Two gaps are accepted: an edit between the read and the write, and a
collaborator's formatting, which a waiting format change overwrites.

The marker is deleted by the first write at least ten minutes after the last send, since a send
given up on can commit until then. While a write with an unknown outcome could still land, later
changes wait.

### The Docs engine

- **A model of `documents.batchUpdate` instead of a second renderer.** Previews are made by applying
  the requests an approval would send to a copy of the document. So a preview and a write cannot
  disagree, and what the model does not know is refused. It is held to recordings of what Google did
  (`record:docs-fixtures`).
- **A queued table change names its table by how it read.** A position would follow a collaborator's
  new table. Where two tables read the same, the change is refused. The look, list numbers and
  footnote numbers are left out, since an edit elsewhere changes them.
- **A tab is stored as runs named by their content,** about 32 KiB each, with a table or a very long
  paragraph as a run of its own. A queued edit shares every run it did not touch, a fetch writes
  only what changed, and each run's Markdown is kept with it. Cuts are placed by content, so an edit
  moves only the cuts near it.
- **Nothing of a document is kept in memory between requests.** Many objects share one isolate. The
  copy is a cache, and removing it costs one fetch.
- **A row is at most 8,000,000 bytes,** under the platform's limit. One paragraph or table is never
  split over rows. The limit of 10 MiB on Google's answer bounds memory at the end of the parse,
  when the text and its tree are both held. A larger one would need a streaming parser.
- **5,000 table cells in a tab** keeps the table methods from growing a Doc past that answer. A
  table cell takes far more of the answer than of the Markdown.
- **An edit's requests are built from a piece of the tab, and the model changes only a slice of its
  runs.** The search for an edit's text reads the stored Markdown a run at a time. A text that
  repeats too much for that is searched with a prefix table, so the time stays linear. A card
  compares the lists of runs before and after the edit and reads the Markdown of those that differ.
- **Rejected: comparing and searching the tab's Markdown whole.** It would remove about 900 lines,
  but a queued replacement then holds both versions at once: 2.9 MiB for prose at Google's limit and
  41 MiB for a tab of 16,000 links with emoji, against under 0.1 MiB now. A read of those tabs peaks
  at 1.9 and 27 MiB. Isolates share 128 MB.
- **Rejected: building from the whole tab.** It gives the same batches, cards and Markdown, writes
  as many rows, and would remove about 1,300 lines more. It was kept out for its memory and CPU, and
  a tab of 9,800 one-cell tables peaks at 31 MiB with it:

  | One queued replacement | Peak heap now | From the whole tab | CPU now | From the whole tab |
  |---|---|---|---|---|
  | 500 paragraphs | 121 KiB | 543 KiB | 6.0 ms | 4.5 ms |
  | 6,300 paragraphs, about Google's limit | 78 KiB | 6.3 MiB | 5.6 ms | 40 ms |
  | the same, formatted | 102 KiB | 17 MiB | 9.0 ms | 126 ms |
  | 20,000 paragraphs, about three times the limit | 149 KiB | 20 MiB | 11 ms | 154 ms |

  An approval that has to fetch peaks at 98, 269, 326 and 342 KiB in the same order.
  These were measured in Node with a stand-in for the storage. Treat the times as ratios.
- **N edits in one tab cost N(N+1)/2 replays** when they are approved in order, since each approval
  fetches a new state. Edits in other tabs are not replayed.
- **Through Drive, nothing is stored until the read's scope check has passed.** A first read
  therefore stores and renders the document twice. This is why a refused read leaves nothing behind.
- **Through Drive, a rejection replays nothing.** Table changes behind the rejected one fail instead
  of being weighed again, so none is approved over a table that change never reached.
- **Limits on Drive copies are for content at rest.** Nothing depends on them. A connection has no
  alarm, so expiry runs when it is used. One request removes at most 64 MiB, because a Durable
  Object commits all of a request's writes together, and a request that is cut short loses them all.

### PDFs

- **Two ways to read a scan.** Drawing pages in PDFium handles fax, JBIG2, JPEG 2000, palettes,
  CMYK, layers and rotation, and follows the page order, but it needs the whole file in the renderer
  (32 MiB). Sending stored images needs no memory and works at any size, but takes only JPEG and
  simple lossless images. The two number pages differently, so the choice is made before the first
  page.
- **Bands.** The model reads an image at a fixed resolution, so a page is cut into up to four. A
  band with more than 14 lines is cut again. On a page of 1,236 small words four bands gave 5 to 8
  wrong words and twice lost a clause. Six gave 2 to 4 and lost none, for two more calls. 14 is the
  largest number that cuts that page, and of seven other test pages it cut only one, once. Telling
  the model that it sees a band made it stop early.
- **32 MiB of drawn pixels for an isolate,** a quarter of its memory, shared by all texts. One text
  reads as fast as without the limit: a 100-page scan took 455 seconds either way, with 11 MB held
  on average and 15.6 MB at most. Four texts in one isolate read slower, by a tenth at 8 calls each
  and by four fifths at 32. With 48 MiB those were a hundredth and a quarter.
- **A refusal for rate or capacity is not a failure.** It halves the calls in flight, and the call
  waits 1, 2, 4, 8 and 16 seconds, with some jitter. The sixth refusal in a row fails the page. Any
  other failure is tried once more.
- **`limits.subrequests` is 100,000.** 2,000 closely written pages make 16,000 model calls, and each
  may be made three times.
- **The renderer has five minutes of CPU.** A fax scan of 557 pages at 300 dpi used 88 to 135
  seconds. With the default 30 it ran out three times. A lost document is opened again, and the text
  goes on.
- **The model's thinking is off.** It tripled the time and the tokens, and read no better.
- **Text from an image always says so,** since the model misreads codes, numbers and names in small
  print.
- **A Gmail attachment is read in one forward pass.** There is no ranged read, so page images come
  from one open answer in file order. It is opened again if it breaks, which a slow page can cause.

## What rests on documentation only

These have not been checked live. Look here first when Google behaves differently.

- **Shared drives:** the `organizer` and `fileOrganizer` roles, access inherited from membership,
  their move rules, and a rename of a drive's top level through `files.update`.
- **Refusal codes** of an administrator, and `abusiveContentRestriction`, `sharingRateLimitExceeded`
  and `storageQuotaExceeded`.
- **What a person sees of a file's sharing** when they can edit or comment but not share, and
  whether Drive hides other people's addresses from an account outside the organization.
- **Moves** of files or folders the account does not own, and whether a trashed folder reads as
  trashed at once.
- **Groups:** sharing with one, and what Google does with a group's address given as a person's.
- **Email:** what Google's sharing email holds, and what happens to an address without a Google
  account.
- **Permissions:** whether a role change keeps an expiry date, whether a domain's permission keeps
  its ID when it becomes searchable, and how permissions of a view or a deleted account are listed.
- **Tokens:** what a token without any Drive scope is answered, and whether a token issued before a
  later consent still answers for its account. The stored token is loaded before each identity read,
  so nothing depends on it.
- **Slides:** the locale and layout names of a presentation created through the API by an account in
  another language.
- **Gmail:** the attachment behavior above from a Worker's `fetch`. A pass over an attachment also
  stops at the last page image, so a change of size after it is not noticed.

## Not built

- A Doc larger than 10 MiB, which needs the answer parsed as it arrives.
- A read of a part of a tab. `getContent()` returns a tab whole.
- An alarm that expires Drive copies on a connection nobody uses.
- A limit on model calls across a deployment. `PDF_OCR_CALLS` holds only one text.
- Notes, headings and other contents a table merge refuses until Google's result has been seen.
- The kit's `ActionJournal` for Doc edits and Calendar changes, which use the older
  `PendingActionStore`.
