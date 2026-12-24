# Admin access: operating and investigating a deployment

A deployment's admins (the canonical user ids its backend Worker's `ADMINS` variable lists) need to
operate, debug and investigate the instance: find a user or a workspace, look inside a workspace
that misbehaves or at what a user's account holds, and know afterwards who looked at what and who
changed which setting. What they see of a workspace or of an account is its metadata. A
workspace's content (chats, files, attachments) is read only where the deployment's environment
allows it and only under a grant: a record, lasting 72 hours, given by the workspace's owner or by
a super admin's approval (see [Grants](#grants)). Where the environment allows it, they can also
change a workspace (see [Writes](#writes)). Users reach the admins through feedback reports, which have a document of their
own ([feedback-reports.md](feedback-reports.md)). This document is the design record for that
surface. The API itself is documented on `AdminApi`, `AdminWorkspaceView` and `AdminUserView` in
`packages/workshop-shared/src/api.ts`; the pieces are:

| Concern | Location |
| --- | --- |
| Admin status | `packages/workshop-backend/src/auth/config.ts` |
| The environment's bounds, validation, the audit's text bounds | `packages/workshop-backend/src/admin-access.ts` |
| The `AdminApi` capability (`AdminApiImpl`) and the settings audit (`AdminSettings`) | `packages/workshop-backend/src/admin-settings.ts` |
| Diffing a settings change (`diffAdminConfig`) | `packages/workshop-backend/src/admin-config.ts` |
| The deployment-wide audit log (`AdminAuditDurableObject`) | `packages/workshop-backend/src/admin-audit.ts` |
| The user and workspace directory (`UserDirectoryDurableObject`) | `packages/workshop-backend/src/user-directory.ts` |
| What both views share: the call discipline (`adminViewCall`), the audit append included | `packages/workshop-backend/src/admin-view.ts` |
| Workspace inspection (`openForAdmin`, `AdminWorkspaceViewImpl`) and the workspace's directory feed | `packages/workshop-backend/src/overseer.ts` |
| User inspection: the account's `openForAdmin` | `packages/workshop-backend/src/user.ts` |
| User inspection: `openAdminUserView` and the view it mints (`AdminUserViewImpl`) | `packages/workshop-backend/src/admin-user-view.ts` |
| Reads that never pull (`readLocalCommitTree`, `readLocalFileAtCommitIfExists`, `localPathEntryAtCommit`, `changedLocalFilePathsBetween`, `readCommitLog` with `stopAtMissing`) | `packages/workshop-backend/src/git-cache.ts` |
| The admin panel's Audit tab | `packages/workshop-frontend/src/features/admin-audit/` |
| The writes switch (`adminWorkspaceWritesEnabled`) | `packages/workshop-backend/src/admin-access.ts` |
| What a write is computed from alone: the arguments each action takes (`adminWriteArgs`) | `packages/workshop-backend/src/admin-writes.ts` |
| Calling a write (`AdminApiImpl.writeWorkspace`) | `packages/workshop-backend/src/admin-settings.ts` |
| Running a write (`applyAdminWrite`, `runAdminWrite`), a rollback among them (`scheduleRollback`) | `packages/workshop-backend/src/overseer.ts` |
| What a grant is computed from alone: whether it is live, whether it can be deleted, when it was given or last renewed, a fresh one (`isAdminGrantLive`, `isLiveAccountGrant`, `isAdminGrantPrunable`, `adminGrantRenewedAt`, `newAdminGrant`) | `packages/workshop-backend/src/admin-grants.ts` |
| What each view method's answer can hold (`ADMIN_METHOD_ANSWERS`), why a call may return no content (`adminContentRefusal`), a user as a grant names them (`namedUser`) | `packages/workshop-backend/src/admin-access.ts` |
| The owner's grant methods, the grant a content call runs under (`contentGrant`), ending an approval's grant (`endAdminGrant`) | `packages/workshop-backend/src/overseer.ts` |
| The account-wide grant | `packages/workshop-backend/src/user.ts` |
| Who is a super admin, able to approve a content access request (`isSuperAdmin`) | `packages/workshop-backend/src/auth/config.ts` |
| Requests to read a workspace's content without its owner (`AdminSettings`, `AdminApiImpl`) | `packages/workshop-backend/src/admin-settings.ts` |
| The grant an approval gives (`grantAdminContent`) | `packages/workshop-backend/src/overseer.ts` |
| The Audit tab's Pending filter, and Approve and Deny on a pending request's record | `packages/workshop-frontend/src/features/admin-audit/` |

## Entry points

Everything goes through `AuthenticatedApi.getAdminApi()`, which returns null unless the
caller is an admin. The admin check runs once, when the capability is minted, for every `AdminApi`
method except inspection, which checks again, of a workspace (see [Inspection](#inspection)) and of
a user's account (see [User inspection](#user-inspection)) alike, and `writeWorkspace()` and the
content access, grant and feedback report methods, which check on every call (see
[Writes](#writes)).

- **Settings**: the setters (signups, user search, view-only gadget sharing, site name and logo,
  instructions, resource and gatekeeper availability, models, update checks, ...), plus
  `setAdminWorkspaceAccess()`, `setAdminAuditRetentionDays()` and
  `setFeedbackReportRetentionDays()`. Every setter is audited.
- **The directory**: `listUsers()` and `listWorkspaces()`.
- **Inspection**: `inspectWorkspace(workspaceId, reason, { lifetimeSeconds, access })`, which
  returns an `AdminWorkspaceView` of the workspace's metadata, or, when `access` asks for
  `"content"`, a view that also reads its content while a grant is live.
- **User inspection**: `inspectUser(userId, reason, { lifetimeSeconds })`, which returns an
  `AdminUserView` of the metadata of the user's account, on the same terms: the same reason and
  lifetime, under the deployment's one level.
- **Grants**: `endWorkspaceGrant(workspaceId, grantId, reason)` ends a grant a super admin
  approved (see [Grants](#grants)). It answers whatever the level and while writes are off.
- **The audit log**: `listAdminAudit()` and `getAdminAuditStats()`.
- **Feedback reports**: the listing, a report with its thread, an entry, the status, a claim and a
  release of a report (`claimFeedbackReport()`, `releaseFeedbackReport()`), the links and an image's
  bytes, with `whoami()`, which names the caller as a report names its assignee. None of these
  is audited: see [feedback-reports.md](feedback-reports.md).
- **Writes**, while the deployment's `ADMIN_WORKSPACE_WRITES` is `on`:
  `writeWorkspace(workspaceId, action, args, reason)`.

A session's `via` (`AdminVia`) comes from its User-Agent: `"cli"` when the `/api`
upgrade names `cf-os api` (`cf-os-api/<version>`), `"api"` for any other client, the Workshop's
admin panel included. A client can send any User-Agent, so it labels records and grants nothing.
The third value, `"gatekeeper"`, is no client's claim: the Workshop sets it on the capability the
admin connection opens (see [Through an agent](#through-an-agent)).
Each capability mints a random `sessionId`, so every record made through one `getAdminApi()` call,
settings and inspections alike, shares its `via` and `sessionId` and can be read as one session.

## The directory

### One directory, for search and for admins

`listUsers()` and `listWorkspaces()` read `UserDirectoryDurableObject`, the directory behind user
search (`AuthenticatedApi.searchUsers()`). The admin listings keep what search does not need in
tables of their own, `user_activity` and `workspaces`, beside search's `users` table, rather than in
a second store, because this directory is everything an admin directory needs: the deployment-wide
singleton (always `getByName("")`), fed by every user DO through a revision protocol that backfills
lazily, migrated, and bound in the unit test pool. A parallel store would duplicate the users
table, the sync protocol and the per-session writes.

User search keeps its own matching and its `userSearchEnabled` gate; the admin listings ignore that
setting. Directory listings are unrecorded reads, visible whatever the access level, workspace
titles included: they are what an admin uses to find a workspace before inspecting it.

### Feeds

Durable Objects cannot be enumerated, so the directory learns of accounts and workspaces from the
objects themselves:

- **The user DO** reports its profile, by revision, when a session starts (a session token
  is authenticated, or a Cloudflare Access sign-in), and when the user renames themselves. A session
  start also reports the session's time as `lastLogin`, at most once per
  `DIRECTORY_ACTIVITY_INTERVAL_MS` (an hour, the precision `lastLogin` promises), and every report
  carries the account's creation time once it is recorded. An account records it when it is
  created, so it is listed with it from its first session.
- **The Overseer** reports its workspace's title, owner and creation time:
  - on every `open()`, a no-op once the directory has acknowledged the title's revision;
  - when the title changes, whoever changes it (a rename, an agent-chosen title, initialisation
    from a blueprint): the `title` singleton is the one chokepoint, and its
    subscriber bumps the revision inside the write's transaction and defers the sync;
  - with `lastActive` when the workspace is active, at most hourly, alongside its
    last-active report to the owner's user DO.

  Syncs run one at a time, are best-effort, and never restart the workspace. A workspace
  initialised before it recorded its creation time reads it once from its owner's record of it
  (`GadgetRecord.created`) and stores it.
- **The revision is time-based.** `#initializeNewWorkspace()` sets it to at least the current time.
  A workspace initialised again under the same id then outranks whatever its earlier life left in
  the directory.

### Deletion

`deleteSelf()` takes the workspace out of the directory (`removeFromDirectory()`) once
`beginDeletion()` has committed the deletion tombstone, which clears the owner and so stops any new
sync. `removeFromDirectory()` marks the instance removed (so no queued sync sends or acknowledges
anything), waits for the syncs in flight, and removes the entry. A failed removal is logged and
leaves the entry listed.

### What the lazy backfill misses

- An account is listed once it has started a session since the directory began recording
  accounts for user search, whatever `userSearchEnabled` says. Most accounts are therefore listed
  as soon as the admin listings ship, but without `lastLogin` until their next session. Only an account with no session since then waits for its next one, and is never listed
  if it never starts another.
- A workspace never opened again is never listed.
- An account created before the deployment recorded creation times is listed without `created`.
- A workspace's `lastActive` is absent until it is next active.
- A workspace whose removal from the directory failed stays listed until an admin inspects it:
  inspection finds it gone (`workspaceNotFound`) and removes the entry. There is no tombstone.

### Text bounds

Nothing upstream bounds a display name or a workspace title, so the directory keeps the first
`MAX_DIRECTORY_TEXT_LENGTH` (1000) characters of each, both where it stores them and where it reads
them (a row stored before it clamped may hold more). The clamp has no marker: the directory is a
finding aid, not a record, and clamps as `boundAgentCatalog()` clamps a catalog. Search text is built
from the clamped name or title and the first 1000 characters of each id.

Ids are identities and filter keys, so they are kept whole, and a username has no length limit
either. A page therefore stops at a million characters of text as well as at its `limit` (and is
never empty while rows remain), and cursors and owner filters take any length.

## Inspection

`AdminApi.inspectWorkspace()` validates the reason, the lifetime and what the view is asked for,
re-checks that the caller is an admin, reads the access policy from the authoritative
`AdminSettings` config (not the KV mirror: a mirror still saying `"metadata"` after an admin turned
access off, or `"content"` after an admin lowered the level, must not mint a view above the level
in force), and then calls `OverseerDurableObject.openForAdmin(adminId, reason, sessionId, terms)`.
The terms carry the session's `via`, what the view was opened for (`access`: `"metadata"`, or
`"content"` when the open asked for it, see [Opening for content](#opening-for-content)) and the
view's expiry (`expiresAt`).

`AdminApiImpl` checks an open of either kind, `inspectWorkspace()` or `inspectUser()`, with
`#openTerms()`, in the order the API documents: the reason and the lifetime, that the caller is
still an admin, the method's own check of the id it was given, and only then the deployment's
level, against the committed config. While that level is `"off"`, each method records its own
refused open and refuses, and so does `inspectWorkspace()` for an open that asks for content
while the level is below `"content"` (see
[Which refusals are recorded](#which-refusals-are-recorded)).

`openForAdmin()`:

- **is reachable only over the Workshop's Durable Object binding**, never through a capability a
  user holds;
- **refuses a workspace never initialised or since deleted** (`workspaceNotFound`) before anything
  else, writing nothing. Unlike `open()`'s first-open path it never asks a user DO whether the
  workspace is theirs, so it never claims ownership;
- **skips `authorizeCollaborator()` and observer verification by explicit policy**: the admin is not
  a collaborator and is never registered with the workspace's gatekeepers. This is a deliberate
  exception to the observer invariant, compensated by the audit (see
  [observers.md](observers.md#admin-access-a-deliberate-exception));
- reads its environment only through the `OverseerImpl` (`impl.env`), never through the Durable
  Object's own `env`;
- refuses an expiry already past when the workspace answers as any call on an expired view is
  (`viewExpired`, unrecorded).

The view (`AdminWorkspaceViewImpl`) is not an `Overseer`. It joins no presence, session count or
outputs fan-out, and starts no agent, ambient capsule or gatekeeper facet; waking the Durable Object
still resumes turns a previous instance left running, as any wake does. It offers these reads,
shaped as the matching `Overseer` reads are where there is one:

- **The workspace**: `describe()` and `getDiagnostics()`, whose counts come with the size of the
  workspace's storage and who has it open. Its `sessions` count what collaborators hold on the
  workspace, by role: holds, not people, and never the owner's sessions or an admin view.
  `describe()` also says what the view was opened for (`access`) and lists the live grants the
  workspace stores (`grants`, see [Grants](#grants)): the admins' first, then the owner's one.
  The account-wide grant is not among them, since the workspace asks for it only when a call
  needs content.
- **Chats**: `listChats()`, `getChatState()` and `listChatAttachments()`. `getChatState()` is the
  state behind a chat that looks stuck: the agent turn recorded for it, running or paused, when its
  newest entry was written, the calls queued for its agent, and the actions it submitted that still
  wait for approval. `listChatAttachments()` lists each attachment from its message's reference to
  it, and returns none of its bytes.
- **Actions**: `listActions()`.
- **Code**: `listFiles()` lists the files at a gadget's committed head. `getCommitLog()`,
  `listFilesAtCommit()` and `listChangedPaths()` list a gadget's history, the files of any version
  of its code and the paths that differ between two versions. `listPendingChanges()` lists the
  paths a chat changed on top of each pin's base and has not had accepted.
- **Content**, each refused unless a grant is live when it is called (see
  [The five content reads](#the-five-content-reads)): `getChat()`, `readChatAttachment()`,
  `readFile()`, `readFileAtCommit()` and `readPendingFile()`.
- **Connections and sharing**: `listGatekeepers()`, `listObservers()`,
  `listObserverRequirements()`, `listShareLinks()`, `listAutoApprovals()` and `listBlueprints()`.
  `listObservers()` lists which collaborators hold an observer record, and the account each chose
  for each connection. `listObserverRequirements()` lists what a recipient of a share would have
  to verify: the connections that sharing the workspace, or one gadget, asks them to pass.

Three of these give less than their names promise:

- **`listObservers()` lists who holds a record, not who was admitted.** An observer record is
  reserved at a collaborator's first admission, before anything is verified, and outlives a failed
  one. A record with no account choice has nothing verified yet.
- **`listPendingChanges()` is not always all that accepting would change.** It compares a chat's
  content with each pin's `baseCommit`, while accepting compares it with the pin's `mergedCommit`.
  Where the two differ (a pin rooted at a merge commit, after an update from mainline or for a
  proposed blueprint merge, or a worktree's pin that an agent step re-rooted),
  `listChangedPaths(mergedCommit, baseCommit)` is the rest of what accepting would change, and the
  listed paths can be empty while there is a change to accept. The one entry it lists with no base
  is a gadget the chat created that is not accepted yet (a worktree is pinned at its first
  modification, so it always has one).
- **`listAutoApprovals()` lists the rules stored now, not why a past action applied or waited.**
  Each covers one kind of action on one connection and applies, for whoever turned it on, an action
  of that kind its author marked `autoApprovable`: in a chat in Review (see `ChatMode` and
  `setAutoApprovedActionKind()` for when), and from a gadget that a `use` collaborator's use would
  otherwise hold for review, where it decides when the action is submitted (a write held before the
  rule was turned on stays held). A chat's actions also apply without its user when the chat is in
  Auto mode and its author marked every pending one `autoApprovable`. Nothing applies without a user
  once the workspace has read restricted data. Any other action made outside any chat applies at
  once unless it is held for review. A view shows why an action still waited: `describe()` reports
  `containsRestrictedData`, and `listActions()` keeps each action's `autoApprovable` verdict and
  kind, with `autoApproved` on one applied automatically.

An admin read never reaches a connection, and reads only what the workspace stores:

- **Commits.** `listFiles()` and `readFile()` read a permanent gadget's committed head.
  `listFilesAtCommit()`, `readFileAtCommit()`, `getCommitLog()` and `listChangedPaths()` take any
  commit the workspace stores (a gadget's history, a worktree's commits, a chat pin's base) and
  refuse anything else. All of them read only stored objects, through the local readers of
  `git-cache.ts`: `readLocalCommitTree`, `readLocalFileAtCommit` and
  `changedLocalFilePathsBetween`, which read only the objects the store holds, and `readCommitLog`,
  which reads only the commits the store holds. The ordinary reads pull a missing object through the workspace's
  connections; these never do. A missing object is an error, not a fetch. `getCommitLog()` stops
  at a parent that is not stored (`stopAtMissing`), which is how a worktree checked out without
  its history lists.
- **Commits a connection supplied.** A stored commit can be one a connection supplied. A worktree
  checked out through a connection holds that repository's commits (the workspace records, for
  each object, the connections that are its sources, in `gitObjectMetadata`; a commit that no
  connection is recorded as a source of, such as one in a gadget's history that was never pushed,
  has none), and the workspace stores what it pulled. The commit reads treat those commits as
  any other: they show the repository's file names, commit ids, authors and times, and the paths
  that differ between two of its commits; under a live grant, on a view opened for content, they
  also return its files and its commit messages, as far as the workspace stores them. The
  connection is never asked, so the admin is not verified against the repository, and reads no
  more of it than the workspace already holds. This is the part of the
  [admin exception](observers.md#admin-access-a-deliberate-exception) that these reads widen.
- **A chat's pending content.** `listPendingChanges()` and `readPendingFile()` use the fold the
  members' sessions use (`getCurrentChatContent()`), given a base reader that reads stored objects
  only (`readLocalFileAtCommitIfExists`), where the sessions' reader pulls. The fold's cache stays
  valid whichever reader filled it, because a commit is immutable: a reader that succeeds returns
  the same text, and one that cannot read a base throws. A base that cannot be read fails the call
  with the read's error, and that reader's errors name a path or an object id and never quote a
  file: it names a symlink without its target, which the members' reader includes.
  `listPendingChanges()` tells a worktree's paths apart by what its base holds at each
  (`localPathEntryAtCommit`), reading no blob.
- **Attachments.** `readChatAttachment()` reads an attachment from what its record stores
  (`openChatAttachment()`): the record's own bytes, else its stored blob, else, for a record that
  holds only a commit and a path, the file there. A member's read of that last kind can pull the
  object through a connection; this one fails when the object is not stored.
- **What a connection could answer** is read from the workspace's records instead: observer
  requirements from the connections' records and the action log's index, auto-approvals from the
  stored rules (never `listPreApprovableActions()`, which asks each connection), and connections
  from their records.

Beyond the workspace's own storage, a view asks only its owner's account, for two things. One is
the owner's profile: in `describe()`, and in `listShareLinks()`, which uses the same lookup and
only when the owner created a link. The other is the owner's account-wide grant, asked for only
when a call that would return content finds no live grant in the workspace's own storage (see
[The account-wide grant](#the-account-wide-grant)). That question is the one outward call content
reads add.

### Who created a connection

A connection records its creator (`GatekeeperRecord.createdBy`): the member whose session made it
(`newGatekeeper()`, `newAiModelGatekeeper()`, `newAgentSpawnerGatekeeper()`), or the initiator of
the agent turn whose `createExternalResource` call created its resource. `listGatekeepers()` shows
the creator.

Two kinds of connection have none:

- **An ambient capsule**, because no person created it. A workspace installs one on open for each
  singleton account its owner holds (the Context Library's, for one), so it comes from the owner's
  own account of that vendor, and a workspace whose owner has none has no such connection.
- **A connection whose creator was not recorded**: one written before creators were recorded, or a
  resource created in a turn that has no record.

### Opening for content

An inspection opens a view for `"metadata"` unless it asks for `"content"`
(`AdminWorkspaceInspectOptions.access`). Content must be asked for, so that a view opened to look at
metadata never reads a chat because a grant happened to be live: on a metadata view the five
content reads are refused (`contentNotRequested`) and every other method answers as the
`"metadata"` level does, whatever grants the workspace holds.

- **Opening for content needs the level in force to be `"content"`**, by the authoritative config.
  Below it the open is recorded and refused (`contentOff`) before any workspace is reached, as an
  open is while the level is `"off"` (`accessOff`).
- **It needs no grant yet.** The open looks for none and asks no account: its record says
  `requested: "content"` and `exposed: "metadata"`, with no `grantId`. Each call of the view then
  looks for a grant itself (see [Each call](#each-call)), so a view opened before a grant is given
  reads content once one is, and stops when it ends.
- **A value that is neither is rejected** with a `TypeError` before the open runs, by
  `AdminApiImpl`'s RPC validation.

**A view can be opened for a feedback report** (`AdminWorkspaceInspectOptions.forFeedbackReport`):
it then reads content only under a grant given from the workspace's side, the workspace's or its
owner's account-wide one, never under one the admins approved, and its description lists none of
theirs. It opens for any report about the workspace, whoever filed it: the report need not carry
the grant, and a read does not show that its reporter chose to share content with it. The
workspace asks the report store first whether the report is about it
(`FeedbackReportsDurableObject.checkReportWorkspace()`), and refuses any other id as `notFound`,
before the open is recorded: a refused open read only the report store.

What a view was opened for is fixed for its life and is on every record it makes (`requested`).
An investigation therefore starts on a metadata view and moves to content deliberately, in a
second `inspectWorkspace()` call with a reason of its own, and the log shows when it did.

The Workshop never opens a view for content, and has no page for one workspace: content is read,
a workspace's live grants listed (`describe().grants`), content access requested and a grant ended
through the API and `cf-os api`:

```sh
pnpm cf-os api get-admin-api inspect-workspace <workspaceId> "<reason>" \
  --options '{"access": "content"}' get-chat <chatId>
pnpm cf-os api get-admin-api inspect-workspace <workspaceId> "<reason>" \
  --options '{"access": "content"}' read-file <gadgetId> <path> --out <file>
```

`--out <file>` saves the bytes of a file the answer streams (see
[The five content reads](#the-five-content-reads)); the JSON around them is printed as without it.

### Each call

Every view method, the open included, runs through `adminViewCall()` (`admin-view.ts`), which each
view's `#call()` hands its call to. Both views run it, a workspace's and a user account's, and it
also appends the record each view builds. Steps 5 and 8 are a workspace view's alone: its `#call()`
runs them inside the read it hands over, which is told the level in force. A user account's view
answers with metadata alone, so it has neither:

1. The view's checks: it has not expired (`viewExpired`), its admin is still an admin (`notAdmin`),
   and the workspace or the account still exists (`workspaceNotFound`, `userNotFound`). A call
   that one of these checks stops is not recorded.
2. The deployment's setting is read (`readAdminConfig`, the KV mirror).
3. The checks again, since that read may have spanned the expiry, a demotion or the workspace's
   deletion.
4. The level in force is the admins' choice held to the environment's cap
   (`adminAccessPolicy()`). While it is `"off"`, the call is recorded with `refused` set, and then
   refused (`accessOff`) without reading anything. Its record is sent with nothing awaited after
   step 3's check. Turning the setting off reaches live views within about a minute (the KV
   mirror's propagation), and a view still within its lifetime answers again once the level is
   back at `"metadata"` or `"content"`.
5. Whether the call may return content. `ADMIN_METHOD_ANSWERS` says what the method's answer can
   hold: `"metadata"` (metadata alone), `"mixed"` (content under a grant, metadata without one) or
   `"content"` (content alone). A `"metadata"` method, the open among them, skips this step: it
   never looks for a grant. For the others, three things are checked, in this order:
   1. the view was opened for content (`contentNotRequested` otherwise);
   2. the level in force is `"content"` (`contentOff` otherwise). The level is read on every
      call, before any grant, so a grant never widens it: lowering the admin setting below
      `"content"` reaches open views within about a minute (the KV mirror's propagation), and a
      lowered cap takes effect when the deployment that carries it is live;
   3. a grant is live for the workspace (`grantRequired` otherwise): in its own storage, or, as
      its owner's account said within the last `ADMIN_GRANT_ACCOUNT_CACHE_SECONDS` (60),
      account-wide (`contentGrant()`, see [Grants](#grants)). The view's checks run again after
      it, since the question to the account may have awaited.

   A `"content"` method lacking one of the three is recorded with `refused` set, exposing
   `"metadata"`, and then refused with that code, having read nothing. A `"mixed"` method is not
   refused: it goes on and answers as the `"metadata"` level does.
6. The read, on the server and never through a connection. It is told whether the call may return
   content, which is the one thing a withholding helper hangs on. A read that throws is recorded
   as an attempt exposing `"metadata"` (with the grant's id when the call ran under one), once the
   checks pass again, and the call fails with the read's error: a missing object, a gadget whose
   code is pending, an invalid path, a commit that is not stored, a chat that does not exist. A
   malformed string argument (a commit id, a path, an attachment id) is checked inside the read,
   so it is recorded this way. A number out of range is not: `getCommitLog()`'s `depth` outside 1
   to `MAX_ADMIN_COMMIT_LOG_DEPTH`, like `listActions()`'s invalid `beforeId`, is rejected before
   the call starts, and is not recorded.
7. The checks again, with nothing awaited before the record is sent, since the read may have
   awaited. If the view expired, its admin was demoted or the workspace was deleted while the
   call was reading, the call writes nothing, appends nothing for the workspace and returns
   nothing.
8. What the call exposed (`exposed`), from the answer it read: `"content"` only when the call ran
   under a grant and its answer held something the `"metadata"` level withholds, `"metadata"`
   otherwise (see [What a call exposed](#what-a-call-exposed)).
9. The record, in the deployment-wide log, with the grant's id (`grantId`) when the call ran
   under one, whether or not its answer held content.
10. The answer.

The record follows the read because it says what the call returned, which only the answer can
tell, and so that a call the view stops while it reads (expiry, a demotion, the workspace's
deletion) writes nothing. The point a record must precede is the answer leaving the server, since
that is what an admin sees. Holding the answer until its record exists means that nothing reaches
an admin unrecorded and that a call whose record cannot be written returns nothing, and a call
refused by the level or for want of a grant is still recorded without reading anything. No check
follows the append: the answer was read while the view was live, and its record exists.

**A grant that ends while a view is open ends content on the view's next call.** Step 5 runs on
every call, so nothing a view learnt earlier carries over: an owner ending their workspace's own
grant, and an admin ending an approval's (`endWorkspaceGrant()`), are seen by the very next call,
since both change the workspace's own storage; the end of an account-wide grant is seen within
`ADMIN_GRANT_ACCOUNT_CACHE_SECONDS`. A grant given while a content view is open is found the same
way, by the view's next call.

**When the owner's account cannot answer**, the call is one with no grant: `contentGrant()` never
throws, so a content method is recorded and refused `grantRequired`, and a mixed method answers
withheld and is recorded as exposing `"metadata"`. A call never fails unrecorded because an
account could not be reached.

### The five content reads

Each returns only content, so each is refused, and the refusal recorded, unless all three checks
of step 5 pass. Each reads only what the workspace stores:

| Call | Returns |
| --- | --- |
| `getChat(chatId, beforeSequence?)` | One page of a chat's messages, paged as a member's `getChatHistory()` pages it, with the compaction summary when the page starts at one. |
| `readChatAttachment(chatId, id)` | The bytes of one attachment `listChatAttachments()` lists, as a stream. |
| `readFile(gadgetId, path)` | One file at a permanent gadget's committed head. |
| `readFileAtCommit(commitId, path)` | One file at any commit the workspace stores. |
| `readPendingFile(chatId, gadgetId, path)` | One file of a chat's current content for a workpiece it holds changes to (`listPendingChanges()` names the paths). |

**An admin's chat page carries no inline image.** A member's page inlines the bytes of its image
attachments. An admin's returns every attachment as its reference alone, an image included, so
that a page never holds an image whole on the server: its bytes are read with
`readChatAttachment()`, which streams them.

**A file is an `AdminFileContent`**: `text` for a text file of at most `MAX_BUFFERED_BLOB_SIZE`
(1 MiB); `stream`, with its length, for a larger file or one that is not text; `absent` for a path
that names nothing or a directory; `unreadable` for a symlink or a submodule, with a message that
can quote the link's target. From `readPendingFile()` a file the chat holds as bytes is a `stream`
whatever its size, and a pending text is one when its UTF-8 encoding is over the same bound.

**Large files and attachments are streamed, never held whole.** A `stream` is read from the stored
blob as the caller pulls it, and an attachment the same way. What is in memory is only what a
stored record already holds whole: a pending text, which the chat's folded content holds as a
string, and an attachment whose record keeps its own bytes. The stream is returned at step 10,
after the record, and an answer in flight is not another use of the view, so:

- **The stream is part of the recorded answer.** Its record, exposing `"content"`, exists before
  the first byte leaves, and counts the file whole, whether or not the caller reads it to the end.
- **Nothing checks the view again while the bytes flow.** A stream that has started runs to its
  end after the view expires, its admin is demoted, the level is lowered or the grant ends: those
  stop the next call, not an answer already recorded. A workspace restart ends it, as it ends
  every session's streams.

This matters most for `readFileAtCommit()`, which reads any stored commit, a repository a worktree
checked out included, where a file can be far larger than a gadget's.

A view lasts `DEFAULT_ADMIN_VIEW_LIFETIME_SECONDS` (15 minutes) unless the open asks for up to
`MAX_ADMIN_VIEW_LIFETIME_SECONDS` (an hour). A workspace restart (a revocation, a deletion, a
redeploy) ends every view along with every other session on it; inspect again.

## User inspection

`AdminApi.inspectUser(userId, reason, { lifetimeSeconds })` opens an `AdminUserView` of one user's
account as `inspectWorkspace()` opens a view of a workspace: the reason and the lifetime follow the
same rules, the deployment's one level governs both, and every call runs as a workspace view's
does (see [Each call](#each-call)), without its grant step: an account's view has no level to
ask for (the options of `inspectUser()` declare no `access`), and at the `"content"` level it
shows what it shows at `"metadata"`. `userId` is the user's canonical id, exactly as `listUsers()`
lists it. The method's own check refuses an empty id (`userNotFound`); any other names the
account's Durable Object, on which it calls
`UserDurableObject.openForAdmin(adminId, reason, sessionId, terms)`.

`openForAdmin()`:

- **is reachable only over the Workshop's Durable Object binding**, never through a capability a
  user holds;
- **refuses an account never created** (`userNotFound`) before anything else, writing nothing:
  reaching the object by a name no one signed up with creates no account;
- refuses an expiry already past as any call on an expired view is (`viewExpired`, unrecorded);
- mints the view with `openAdminUserView()`, the one way to make one: the view's class
  (`AdminUserViewImpl`) is not exported, and the open is recorded as the view's first call, so no
  view exists whose open was not recorded.

The view never holds the Durable Object. It holds an `AdminUserViewHost`: the object's environment,
the audit log's namespace, when the alarm next fires, the connected-account records, and the
account's store as `UserStoreReads`, which is the `get` and `list` of each collection and singleton
and nothing that writes, subscribes or opens a transaction. So the view holds only the store's
reads, and the rule that it never touches a gatekeeper is a type: the two collections whose records
hold gatekeeper stubs are not in `UserStoreReads`, connected accounts reach the view without their
stubs (`openForAdmin()` drops each record's `account` before the view sees it), and pending
handoffs (grants staged and not yet confirmed) are not read at all.

The view writes nothing to the account, starts no session, syncs no directory (the user's last
login and their listing stay as they were) and sets no alarm, and no method of it connects,
disconnects, renames or deletes anything. Its records go to the deployment-wide log alone, so
nothing the user can read shows an inspection, unless they are a deployment admin themselves, who
can read that log.

Opening a view wakes the account's Durable Object if it was asleep, and any wake runs the
constructor's recovery, which delivers the notifications already queued for the user and re-arms a
missing alarm. The view causes the wake, not the delivery. The recovery writes only notification
delivery's own records (the queue, the read cursor of a chat it delivered for, a push registration
its service reports gone) and the alarm, and nothing else of the account. An account with nothing
queued is left byte for byte as it was.

The view offers seven reads:

| Call | Returns | Withholds |
| --- | --- | --- |
| `describe()` | The user's profile, when the account was created, the last login it told the directory of (to within an hour), whether the user is a deployment admin, whether the account has a password and has finished onboarding, and how many of each thing it holds, with the view's expiry | Nothing |
| `listWorkspaces()` | The workspaces the account lists, in id order: those the user owns, provisional ones included, and those of other users that they have opened as a collaborator, each with its title, cost, notification mute and times, and a shared one with its owner and the user's role in it | Nothing |
| `listConnectedAccounts()` | Each connected account, in id order: its id, its vendor, whether it was auto-provisioned, when its credentials are expected to expire, and whether its gatekeeper has reported them expired | What its gatekeeper says of each account (its description): its names, avatar, granted resource types and what it provides |
| `listModels()` | The models the user added (id, display name, provider, model name, and whether it overrides the provider's API URL), and the ids of the models they chose as preferred and for quick tasks | Nothing |
| `listSessions()` | How many sign-in sessions the account holds, and the latest `ADMIN_LIST_MAX_LIMIT` (200) of them, latest first: when each was created and when it expires, and for a device session staged for a handoff, when that handoff lapses | Nothing |
| `listBlueprints()` | The blueprints the account holds, the user's own (published from a workspace, or imported) and then those in their library (uploaded, or added by id): each one's title, version and release time, the workspace a published one came from, and whether one of the user's own is featured | Each blueprint's id, which is a share link to its code |
| `getDiagnostics()` | When the alarm next fires, the connect flows and device sign-ins still pending, the push devices by kind, the notifications queued, the day's model-call count, and the billing account's id and credit balance | Nothing |

The open (`inspectUser`) returns the view and nothing of the account.

The two withheld parts are not fields of the view's types (`AdminUserConnectedAccount` has no
description, `AdminUserBlueprint` no id), so no setting and no option returns one. A connected
account's description is its gatekeeper's own text, and a name in it can carry a token (a
gatekeeper that names an account by an address holding one). A blueprint's id is withheld as a
workspace view withholds one (see [The levels](#the-levels)).

No call returns what the account stores as a credential either: session tokens and their hashes,
the password's hash, model API tokens and extra headers, push subscriptions, and pending connect
and sign-in tickets. Each answer names its fields one by one, since the stored records hold more
than an answer may. The three stored values returned whole are API values that hold no credential:
`describe()`'s profile, a shared workspace's owner and a workspace's notification mute. A model's
API URL is free text, not a credential, but a URL can carry one, and an investigation needs
nothing else of it, so only whether one is set is returned (`AdminUserModel.customApiUrl`).

`getDiagnostics()` reports the billing account's id, the credit balance and the day's model-call
count: they are metadata.

`listWorkspaces()` lists more than the user's home page shows. A workspace is provisional until it
has some activity, such as a chat message or a code edit: the home page creates one ahead of the
user's first message, and nothing deletes one left unused. The user's own
`AuthenticatedApi.listWorkspaces()` leaves the provisional ones out. The view lists them, each
with no `lastActive`, and `describe()` counts them among the workspaces the user owns.

A connected account whose gatekeeper is no longer bound is left out, of the listing and of
`describe()`'s count, as the user's own listing leaves it out. A restart of the account's Durable
Object ends the view; inspect again.

## Grants

A grant is one record that makes a workspace's content readable by the deployment's admins for 72
hours (`ADMIN_GRANT_LIFETIME_SECONDS`). It comes from the workspace's owner, for that workspace or
for all of their workspaces, or from a super admin who approves an admin's request (see
[Asking for content without the owner](#asking-for-content-without-the-owner)). No level shows
content without one.

### The record

An `AdminAccessGrant` holds:

| Field | What it is |
| --- | --- |
| `id` | Random and opaque. It is on the audit record of every call made under the grant. |
| `level` | What it lets admins read: `"content"`. A field, so that another level needs no migration. |
| `source` | `"owner"`, or `"admins"` for a super admin's approval. |
| `scope` | `"workspace"`: the one workspace it is stored in. `"account"` (an owner's only): every workspace its giver owns. |
| `grantedBy` | For `"owner"`: who gave or last renewed it, the owner or a collaborator who can edit the workspace. For `"admins"`: the approving admin. |
| `requestedBy`, `requestId`, `reason` | For `"admins"`: the admin who asked, the content access request it was approved through, and why, as the requester gave it. |
| `reportId` | For `"owner"`: the feedback report it was given with, when it was given with one. |
| `grantedAt`, `expiresAt` | When it was given, and when it stops being live unless ended sooner: 72 hours after it was given or last renewed. |
| `revokedAt`, `revokedBy` | When it was ended early and by whom. Set once, never cleared. |

A workspace keeps its owner's grant as one value of its own storage (`ownerAdminGrant`), and the
grants approvals gave as a collection beside it (`adminGrants`, by id). The account-wide grant is
one value in its owner's account. A content call needs any one live grant.

**One rule says whether a grant is live** (`isAdminGrantLive()`): its level is `"content"`, it is
not revoked, and the time is before its end. It fails closed: a record whose end is not a valid
time, or whose level is not one this server reads content under, is not live. The per-call check,
the owner's methods, the admins' and the account's answer all decide through it.

**A grant never widens the level.** While the level in force is below `"content"` a live grant
reads nothing, new grants are refused (`contentOff`), and a grant still live when the level
returns to `"content"` reads again (see [Access levels and their bounds](#access-levels-and-their-bounds)).

**Who gave and who ended a grant is kept as an id and a display name** (`NamedUser`, made by
`namedUser()`), each at most 256 characters, never a profile: a longer name is cut and marked, and
a longer id is kept as the audit log keeps an owner's, as its start and a digest of the whole.

**An ended grant is kept at least as long as the audit log keeps its records**
(`isAdminGrantPrunable()`). An approval's ended grants are deleted when an approval next gives a
grant on the workspace after that. Ending one with `endWorkspaceGrant()` reads no retention and
deletes nothing, so that nothing it depends on can stop it, and nothing else prunes them: a
workspace no approval gives a grant on again keeps its ended ones until it is deleted. An owner's
grant, on a workspace or account-wide, is one record: an ended one is deleted when its owner next
reads it after that, and it is the one exception to "at least", since the owner's next grant
replaces it whatever its age. Every grant of a workspace is deleted with it.

### The owner's grant

The workspace's owner grants, and so does a collaborator who can edit it, unless only the owner
adds people to the workspace (`ownerInvitesOnly`): who lets people in lets admins in. It is
called the owner's grant after its source, `"owner"`, whoever gave it, and `grantedBy` names who
gave or last renewed it. Three methods on `Overseer`, refused for anyone else and denied in a
`use` session:

- `grantAdminAccess({ reportId? })` gives the grant for 72 hours and returns it, or moves the live
  one's end to 72 hours from now, any number of times;
- `revokeAdminAccess()` ends it, and works whatever the deployment's level. It changes nothing
  when there is no live one;
- `getAdminGrant()` returns it: the live one, or the last one while it is still kept, else null.

A workspace keeps one owner's grant, as the account does (see
[The account-wide grant](#the-account-wide-grant)): a renewal keeps its id, and a grant given
after it ended is a new one that replaces the ended record. Whoever may give it may renew, end
and read it, whoever gave it; the owner is not told that a collaborator did. Giving and renewing
are refused `contentOff` while the level in force is below `"content"`. `reportId` names a
feedback report the caller filed about the workspace, which then shows the grant (see
[feedback-reports.md](feedback-reports.md#the-grant-given-with-a-report)).

**The three methods read and write only that one record.** They take no id, and a grant whose
source is `"admins"` is stored apart from it: none of them reads, writes, deletes or returns
one, and each answers the same whether or not one exists, so nobody in the workspace can learn
by probing that one does (see
[Who sees a write in the workspace](#who-sees-a-write-in-the-workspace)).

### The account-wide grant

"All my workspaces" is one record in the owner's account, given, renewed and ended through the
owner's own `AuthenticatedApi`: `grantAccountAdminAccess({ reportId? })` gives it, in place of an
ended one, or moves the live one's end to 72 hours from now, `revokeAccountAdminAccess()` ends it,
and `getAccountAdminGrant()` returns it. It is never copied into a workspace, and it covers
workspaces made after it was given.

A workspace asks its owner's account for it (`liveAccountAdminGrant()`) only when an admin's call
needs content and the workspace's own storage holds no live grant (`contentGrant()`). No
member-facing path, no listing and no metadata call ever asks.

- **A live answer is kept for 60 seconds** (`ADMIN_GRANT_ACCOUNT_CACHE_SECONDS`), in memory,
  counted from when the question was sent and for the owner it was asked of. An answer that
  takes that long to arrive is neither used nor kept, so the call that waited for it is one with
  no grant. A revocation of the account-wide grant is therefore seen by content calls within a
  minute, where the end of a workspace's own grant is seen by the very next call.
- **"No grant" is not kept**, so a grant given a moment later is found by the next content call.
- **The workspace checks the answer itself** (`isLiveAccountGrant()`), each time it uses it: the
  account's word is not taken for the grant's liveness, scope or source.
- **An account that cannot answer counts as no grant.** The failure is logged, never kept, and
  the call is still recorded (see [Each call](#each-call)).

### Asking for content without the owner

Any admin can ask to read a workspace's content without its owner's grant. A super admin (one the
backend's `SUPER_ADMINS` variable names, see below) approves the request,
and any admin may deny it. A super admin's own request is approved at once. It is not a write: `ADMIN_WORKSPACE_WRITES`
does not bound it. The level does: below `"content"` a request, an approval and the grant it gives
are refused `contentOff`.

- **The request.** `requestContentAccess(workspaceId, reason)`
  (`cf-os api get-admin-api request-content-access <workspaceId> <reason>`) checks that the
  caller is still an admin (`notAdmin`), the reason, as an inspection's is checked, the workspace
  id's form (`workspaceNotFound`), the level in force by the authoritative config (`contentOff`:
  a request is never made at a level the KV mirror alone still shows), and that the directory
  lists the workspace (`workspaceUnlisted`): whoever approves must see whose workspace it opens.
  Making the request never reaches the workspace: the title and the owner it carries are the
  directory's, as for an open refused before it reaches a workspace. `AdminSettings` then refuses a second
  request while one for the workspace is pending, or approved without the workspace's answer yet,
  so that no second approval runs beside it (`requestPending`), and one more than
  `MAX_PENDING_CONTENT_REQUESTS` (1000) pending across the deployment (`tooManyRequests`), records
  the request, and only once its record exists stores it. A super admin's request then goes
  through the approval below at once, which reaches the workspace and records the approval before
  any grant is given; the call resolves as the approval does (`"failed"` where the workspace
  refuses), or with the request as stored when the claim is refused (still
  pending if the level fell in between, say). Anyone else's stays pending for a day
  (`ADMIN_CONTENT_REQUEST_LIFETIME_SECONDS`), and ends sooner when its requester stops being an
  admin.
- **The list.** `listContentAccessRequests()` returns every admin's requests, the pending ones
  first, or only those its query asks for (`pending`, and up to `ADMIN_LIST_MAX_LIMIT` `ids`), and
  `listAdminAudit({ pending: true })` the records of the pending ones. The Audit tab asks for the
  pending requests among those its page holds, and nothing when it holds none. In the Audit tab,
  **Pending requests only**, offered while the level in force is Content, lists those records, and
  checking it clears the Exposed filter and a Kind or Action no request record has, as choosing
  one of those clears it; a
  pending request's record carries a Pending badge, and its details offer Approve to a super
  admin, on any request, their own included, beside Deny on another admin's request or Withdraw on
  their own. An admin who is not a super admin is told the request waits for one (the panel reads
  `getSettings().superAdmin`). Below Content, where an approval is refused, Approve is not offered, so a request left from before the level was lowered
  can be cleared. If the requests cannot be listed while the page holds some, the tab says so and
  offers Retry. Each decision loads the log again, so its record shows and the request loses its
  badge. The Workshop does not make requests: an admin makes one through the
  API or `cf-os api`.
- **The approval.** `approveContentAccess(requestId)`. `AdminSettings` claims the pending request
  for the caller, refusing a caller who is not a super admin (`superAdminRequired`, which leaves it
  pending), a request that is no longer pending (`requestNotPending`) and a level below
  `"content"`. The claim is the request's one way out of `"pending"`. `AdminApiImpl` then asks the
  workspace for the grant (`grantAdminContent()`), which checks again, in its own environment, that
  the requester is an admin and the approver a super admin, that the request gave it no grant already (`requestNotPending`), the
  level (by the KV mirror, or by `AdminSettings` where the mirror has not caught up with a level
  just raised to Content), and that it still has the owner the request named (`workspaceChanged`: a deleted
  workspace's id can be initialised again for someone else). It appends the approval's record,
  naming the grant, and only then stores the grant: source `"admins"`, on that workspace, for 72
  hours, never renewed. The workspace's answer is stored with the request: the grant's id, or the
  refusal (`"failed"`). The claim and the call go on under `waitUntil()` if the client hangs up;
  an approval whose answer never arrives is failed after fifteen minutes, and never asked again.
- **The denial.** `denyContentAccess(requestId)`, by any admin, its requester included, who so
  withdraws it, at any level. It is recorded before it is stored.
- **The end of a request.** One that runs out records nothing: no admin did anything. There is
  no alarm: every method sweeps the requests before it reads one, ending those that have run out,
  failing approvals whose answer never arrived and forgetting a request a day after it was
  resolved.

**Who is a super admin.** `SUPER_ADMINS` is a backend variable beside `ADMINS`, in the same form (a JSON array of user ids,
or a string that parses as one) and matched the same way, regardless of the case of ASCII
letters. A super admin must also be in `ADMINS`: `isSuperAdmin()` asks both, and it is the only
code that reads the variable. It is an environment variable, not an admin setting, so that a
compromised admin session cannot promote itself. Unset or empty, it names no one. A value that is
not a list names no one either, and is logged as an error, once per isolate and never the value:
unlike a malformed `ADMINS`, it does not stop the deployment's admins from working.

**What it proves, and what it does not.** An approval proves that a super admin approved the
request, or asked for it. It is not a second person's check: a super admin's own request is
approved at once. Against that stands the record: the request's and the approval's records name
the accounts and their sessions, and the reason. A record carries no role, and one written before
super admins existed is of an approval by any admin other than the requester, so the approver's
standing is read from `SUPER_ADMINS` as it was then, not from the record.

**A deployment without super admins cannot approve requests**: new access comes only from owners'
grants, which is what a deployment gets unless it sets `SUPER_ADMINS`. Removing an admin from
`ADMINS` or `SUPER_ADMINS` does not end a grant an approval already gave, whether the removed admin asked for it or approved it: the
grant is checked by its level, expiry and revocation, not by who took part, so it stays live until
it expires or an admin ends it.

**The grant is given once per request.** The workspace draws the grant's id before it appends the
approval's record, which names it (`grantId`): every read made under the grant carries the same
id, so it leads back to the approval. A request handed to the workspace a second time is refused
(`requestNotPending`): the workspace finds the grant that names it.

**One at a time.** An approval ends the workspace's live grant with source `"admins"`, if there is
one, as ended by the approver, in the step that stores its own, and its record names the grant it
ends (`replacedGrantId`). A workspace holds one, unless two approvals ran at once, each of which
ends only the grant its record names.

**Only admins end it.** `endWorkspaceGrant(workspaceId, grantId, reason)` ends a live grant with
source `"admins"`, and nothing else: an owner's grant is the owner's to end (`notFound`, as for an
id that names no grant). It asks only for an admin, whatever the level, since it only takes access
away. The workspace (`endAdminGrant()`) appends the ending's record, with the grant's id, the
admin who ended it and why (`endReason`), before it ends the grant: an ending whose record cannot
be written does not happen. A grant another admin ended while the record was appended is refused
`notFound`, and the record stands for the attempt.

**A grant that runs out is recorded by nothing.** The grant says when it ends.

**What does not end an approval's grant.** Removing its requester or its approver from `ADMINS`
does not, nor does turning `ADMIN_WORKSPACE_WRITES` off. The grant stays live until it runs out
or an admin ends it with `endWorkspaceGrant()`.

What stops content for every grant, an approval's included, is the level: below `"content"` a
live grant reads nothing, and it reads again if the level returns to `"content"` before the
grant's end. To stop content reads, in this order:

1. **Lower the level**: the admin setting, which reaches open views within about a minute (the
   KV mirror's propagation), or `ADMIN_WORKSPACE_ACCESS_MAX`, which takes effect when the
   deployment that carries it is live.
2. **End the grant** with `endWorkspaceGrant()`, or let it run out, before raising the level
   again.

Ending a grant in the workspace's own storage is seen by the very next call: an owner ending
their workspace's grant, and an admin's `endWorkspaceGrant()`. The end of an account-wide grant
is seen within `ADMIN_GRANT_ACCOUNT_CACHE_SECONDS`.

**The owner is not told.** The deployment's admins are trusted with the deployment, a read
changes nothing in the workspace, and every read is recorded in the admin audit log with the
admin, the reason and the grant it ran under. So the workspace keeps no second record: it shows
nobody a request, its approval or the grant it gives:

- nothing is entered in the action log, and no event is raised to the workspace's sessions, no
  notification and no unread count, by the approval or by an admin's ending of its grant;
- the grant is absent from every member-facing method. The owner's grant methods never write,
  delete or return an approval's grant and append nothing because one exists: `getAdminGrant()`
  answers with the owner's own grant or null, `grantAdminAccess()` gives or renews the owner's
  own, and `revokeAdminAccess()` ends the owner's own or nothing, so nobody in the workspace can
  learn by probing that it exists;
- nothing a member can call, see or subscribe to changes because such a grant exists or because
  content was read, under any grant. An owner's grant is its givers' to read and to end, and the
  reads made under it are in the admins' audit log, not in the workspace;
- one thing is not hidden: an admin's call starts an idle workspace's Durable Object as any
  call does, and a chat subscriber is sent the time that instance started
  (`streamGeneration`). A member can therefore see that something woke the workspace, and
  when. It does not say what: a scheduled task, a hook, a collaborator and an admin's metadata
  inspection wake it the same way.

What stands in for the owner's knowledge is a super admin's approval, the reason, and the audit
records of the request, the approval and every read made under the grant.

### An owner's grant is the owner's own record

Giving, renewing and ending an owner's grant, and its expiry, on one workspace or account-wide,
write no record to the admin audit log. The log records what admins do. So nothing bounds how
often an owner, or on one workspace a collaborator who can edit it, grants or renews. Admins
learn of an owner's grant where they work:

- among the workspace's live grants on the admin view (`describe().grants`);
- on the feedback report it was given with;
- by its id (`grantId`) on the record of every content call made under it, which is all the audit
  log says of it.

What admins do about a grant is recorded, as grant records: a request to read content without
the owner, its denial, its approval and an admin's ending of its grant; and every call made under
any grant is an access record that names it.

## Writes

An admin can also change a workspace, in four ways: stop an agent, restart the workspace, roll
it back to an earlier time, or undo its last rollback. A stop and a restart give the admin
access to nothing in the workspace. A rollback can, and so can undoing one, so only a super
admin may make either (see [Rolling back](#rolling-back)). Writes are off unless the
deployment's `ADMIN_WORKSPACE_WRITES` is `on` (see
[The environment's bounds](#the-environments-bounds)). A write runs when an admin calls for it, with
no second admin and no second factor. What bounds it is the switch and the record the workspace
appends before anything changes. That record, in the deployment-wide audit log, is the write's only
trace: the workspace keeps none.

### Calling a write

`AdminApi.writeWorkspace(workspaceId, action, args, reason)` is open to any admin session, the
CLI's and an agent's included
(`cf-os api get-admin-api write-workspace <workspaceId> <action> <args> <reason>`).
`AdminApiImpl` checks that the caller is still an admin (`notAdmin`), that writes are on
(`writesOff`), for a rollback that the caller is a super admin and is not the admin connection
(`superAdminRequired`), and the
workspace id's form (`workspaceNotFound` for a malformed one), and then calls
`OverseerDurableObject.applyAdminWrite(call)`, which nothing else calls. The call carries the
action, its arguments and the reason, and the admin, `sessionId` and `via` of the capability. A
refusal from the workspace is the caller's error; `workspaceNotFound` also drops the workspace
from the directory, as a refused inspection does.

**The reason stays in the admins' log**, as an inspection's does. It is read by admins in the
Audit tab, never by the workspace's members.

### Run

`applyAdminWrite()`:

- **is reachable only over the Workshop's Durable Object binding**, never through a capability a
  user holds;
- **refuses a workspace never initialised or since deleted** (`workspaceNotFound`) before anything
  else, writing nothing, as `openForAdmin()` does;
- rejects with a `TypeError` a reason that is blank or longer than
  `MAX_ADMIN_ACCESS_REASON_LENGTH` (500) characters, a `via` that is not an `AdminVia`, and
  arguments that are not the action's (`adminWriteArgs()`: each action takes only its own,
  `AdminWriteArgs` lists them, and only what the action takes is kept);
- **re-checks the admin and the switch** through the workspace's own environment (`impl.env`): the
  caller must still be an admin (`notAdmin`), writes still on (`writesOff`) and, for a rollback,
  the caller a super admin and not the admin connection (`superAdminRequired`), whatever the
  Worker that called believed;
- **appends the write record before anything changes.** A write whose record cannot be written
  does not happen. Nor does one whose workspace is deleted while the record is appended: the
  record is kept, and nothing follows it;
- **then runs the operation** (`runAdminWrite()`). If it throws, the error is rethrown to the
  caller, and the record stays.

As for an inspection, by explicit policy the admin is not checked by `authorizeCollaborator()` or
observer verification, and joins no session, presence or outputs fan-out. Unlike an inspection,
which starts nothing, a write that changes a workspace does what its operation does for a member.

Each action runs an `OverseerImpl` operation of its own. A stop and a restart run the one a
member's session runs for it, or close to it; a rollback runs one no member can:

| Action | Arguments | Operation |
| --- | --- | --- |
| `stopAgent` | `chatId` | `takeSteers(chatId)`, then `cancelAgent(chatId)`: a member's stop, keeping the chat's queued messages |
| `restartWorkspace` | none | Ends every session on the workspace, as a revoked collaborator does |
| `rollbackWorkspace` | `to` | `scheduleRollback(to)`: puts back everything the workspace stored at that instant, then restarts it (see [Rolling back](#rolling-back)) |
| `undoRollback` | none | `scheduleRollback()`: puts back exactly what the workspace's last rollback replaced, then restarts it (see [Undoing one](#undoing-one)) |

**`stopAgent` keeps the messages queued for the turn.** A member's stop drops the messages sent
while the agent worked that it had not read yet, and the client that stops puts them back in its
draft. An admin's stop has no such client, so those messages go into the chat as their senders'
own, as when a turn fails, and the agent reads them when it next runs. The chat and the agent are
told the turn was stopped as for any stop (code `stopped`), with nothing naming an admin.

### Rolling back

`rollbackWorkspace` exists for the report no other tool answers: something in a workspace was
deleted or broken, and its owner wants it as it was. It takes `to`, an ISO 8601 date and time
that names its zone (`2026-01-31T12:00:00Z`), which `adminWriteArgs()` keeps, and the record
shows, as `Date.toISOString()` writes it. A date the calendar does not hold is refused rather
than carried into the next month.

**Who may.** A rollback is the one write that can give its caller something, so only a super
admin may make it (`adminWriteNeedsSuperAdmin()`, checked where the switch is: by `AdminApiImpl`
and again by the workspace). Any other admin is refused `superAdminRequired`, with nothing
recorded. So is a rollback through the admin connection, whoever owns it: an action there is
applied as the connection's owner by whoever approves it, an ordinary admin or any collaborator
who can edit that workspace, so the connection refuses to queue one and the Admin API to make
one. What it can give:

- **What was deleted since `to` is back for everyone who can read the workspace**: its members,
  and admins under a grant given after the rollback, the owner's account-wide one, or one a
  super admin approves afterwards. For the 30 days the platform keeps, deleting something from
  a workspace does not put it out of a super admin's reach.
- **Whoever had access at `to` has it again**: a collaborator removed since, a share link revoked
  since, under the owner-invites-only rule as it stood then. An admin who had access then is
  among them, as a member, with no grant. Every session ends with the restart and is admitted
  again against the restored records, observer verification included. What those records say
  was already verified counts for nothing, though: a choice of account comes back with the
  mark of its last verification, where a check since may have refused the account, and the
  restore erased that. The first instance after the restore takes each choice back to
  unverified (`#unverifyRestoredObservers()`), so chat state reaches a collaborator in the
  background only after their next open has verified them again, and none is handed over
  while the instance does not yet know whether there was a restore. A collaborator added
  since has no access, and keeps the workspace in their list until they remove it.

**What goes back.** The platform restores a Durable Object's storage to any instant in the last
30 days (`ctx.storage.getBookmarkForTime()`, `onNextSessionRestoreBookmark()`), and it restores
the whole object: the workspace's own storage and every facet's. So chats and their attachments,
gadgets with their code and the data they keep, connections with their pending actions, hooks
and auto-approval rules, collaborators, share links and observer records all return to that
instant together, and agree with one another as they did then. What was deleted since returns,
what was made or changed since is lost, and a hook or a rule that was turned off since is on
again. The instant is the platform's. It finds the state to restore for a time from the times
of the batches its log was written in, which is a guess, good to minutes rather than seconds:
what comes back may be from several minutes either side of `to`, so each check below allows ten
minutes either side of it (`ROLLBACK_MARGIN_MS`). Only a bookmark names a state exactly, which
is what [undoing a rollback](#undoing-one) restores by.

**What it settles first.** Nothing in the restored storage can say that it was restored, so
`scheduleRollback()` does what a rollback owes anyone outside the workspace before it asks for the
restore:

- **It stays able to be undone.** An instant less than ten minutes after the workspace was made
  (`createdAt`), an earlier life of its id included, is refused `rollbackOutOfRange`: the
  restored workspace would be one `applyAdminWrite()` no longer finds, and no write could bring
  it back. So is an instant less than ten minutes old, at which there is nothing to restore. A
  workspace that does not record when it was made is refused until it does: the directory feed
  records it when the workspace is next opened or used (see [Feeds](#feeds)). When the platform
  takes the restore it returns a bookmark of the state the restore replaces, which the owner's
  account keeps on its record of the rollback
  (`UserDurableObject.keepWorkspaceRollbackUndo()`). By then the restore cannot be called off,
  so a bookmark the account does not take is logged and leaves only that undo unavailable.
- **It brings back a gadget's address with the gadget.** Deleting a gadget takes its url id's
  entry out of `URL_IDS`, by which an address finds the workspace, and what is restored holds
  the gadget again without listing its url id as one to write: its link would open nothing,
  and nothing would write the entry again. So the workspace remembers the url ids deletions
  took out (`retiredUrlIds`, for the 30 days the platform keeps), and a rollback writes again,
  first of all, each one taken out later than ten minutes before `to`. It is refused, with
  nothing else changed, while one cannot be written. It writes those of gadgets deleted
  meanwhile, while the hooks were being turned off, inside the critical section. An entry
  being taken out could land after it was written again, and undo that: so the rollback
  first waits for every taking-out under way, and a gadget deleted while it runs has its
  entry left in, which the rollback takes out if it is refused. An entry written for a gadget
  that does not come back opens nothing, as any entry left behind does. A deletion from
  before the workspace remembered them is on no list, so the first instance after a restore
  also writes every gadget's entry again: it queues them as any new address is queued
  (`queueUrlId()`, with the alarm that covers a stop before they are written) in the write
  that keeps when it started (`restoredSince()`), and while the owner's account cannot be
  asked, the alarm asks again. The question is given two seconds, as a handoff to an account
  is: every caller waits on the one answer. An address with no entry never reaches the workspace
  to start it, so
  the Admin API starts it once the rollback is taken (`OverseerDurableObject.wake()`), again
  if the call reaches the instance being restarted. That call sets the alarm before it
  returns (`armRestoreCheck()`), so that a workspace that stops before the owner's account
  has answered is started again to ask, and the alarm that starts it waits for that answer.
- **It leaves no hook firing that it turns off.** A hook turned on since `to` is off, or gone, in
  what is restored, while its service would go on firing it and counting it against its quotas
  (a recurring task keeps its schedule), with nothing left in the workspace to turn it off by.
  Whether a hook was on at `to` is not what it is now: one turned off and on again since was,
  and is on in what is restored. So a hook keeps the times it was turned on and off
  (`BoundHookRecord.toggledAt`, for the 30 days the platform keeps, a time only when what the
  hook is changes; one from before they were kept has only when it last changed). Each hook
  that is on now, and that those times do not
  show to have been on throughout the ten minutes either side of `to`, is turned off first, as
  a member would turn it off (`disableHook()`), and the rollback is refused while one cannot
  be. The others are left on: what is restored holds them on, as their services do. Those
  times go back with everything else, though: after a rollback they are those of what it
  restored, and say nothing of the stretch it erased, in which a hook may have been turned off
  or deleted. So for an instant before the workspace was last rolled back, or while the
  owner's account cannot say when that was, no hook is known to be held on, and every hook
  that is on is turned off. From the
  moment it begins, no hook is recorded as on (`enableHookRecord()`, which
  turns it off again at its service): one turned on meanwhile would be missed. That lasts until
  the restart, or until the rollback is refused. One rollback runs at a time: a second, made
  while the first is under way, is refused once recorded, so that only the rollback that
  holds hooks off can let them be recorded as on again.
- **It brings back no grant.** A rollback puts each grant the workspace stores back as it stood
  at the instant restored: one revoked since comes back unrevoked, and nothing the workspace
  stores can say so, after one rollback or after several (a second, into a stretch the first
  erased, restores a record the workspace no longer has at all). So the answer is kept where no
  rollback reaches: the owner's account records when the workspace is rolled back
  (`UserDurableObject.recordWorkspaceRollback()`), and no grant given or last renewed before
  that lets content be read (`usableAdminGrants()`, which `contentGrant()` and a view's
  `describe()` read). Reading what a rollback brought back takes a grant given or renewed after
  it, or the owner's account-wide one, which lives in their account and is untouched. A grant
  from before still shows as given to its owner, who can end it or renew it; renewed, it counts
  again. The account is asked once per workspace instance, since a rollback starts a new one,
  and only while a stored grant is live; while it cannot be asked, none counts. The rollback is
  recorded after every account has dropped what it holds (below), so that nothing else can fail
  once it is, and it is refused while the owner's account does not record it. The record
  replaces the last rollback's, with the bookmark that undoes it, so its call carries the time
  the rollback waits until and the generation of the attempt: the account refuses one that
  arrives later, or after a later attempt's record. The record is pending until the platform
  has taken the restore: it counts from the moment it is made, since the restore may follow at
  once, and takes the last rollback's place when the bookmark that undoes it is kept
  (`keepWorkspaceRollbackUndo()`).
- **Accounts drop what they hold of the workspace's chats**
  (`UserDurableObject.forgetWorkspaceUnread()`), for everyone the workspace hands anything
  to or still owes a change: the owner, every collaborator, and anyone a removal or a
  narrowing has yet to reach (`pendingUserUpdates`), whom what is restored may list again
  while the restore erases what they were owed. A collaborator who only uses a gadget tracks
  no chats, but an open sent before the rollback may still be on its way to their account,
  and would put back the role it names over a newer one. An account follows each chat by its id and by sequence
  numbers that are about to go back, and it fences a deleted chat for good, so a chat the
  rollback brings back would never be tracked again. What is dropped is each chat's read
  positions, its place among the account's recent chats, the user's mute of it and the fence of
  a deleted one, with the notifications queued for them: what was unread before the rollback
  reads as read, and a muted chat is unmuted. The workspace's own list of updates still to
  send (`dirtyChats`) comes back with it, as it stood at `to`: an update there is of messages
  from before the rollback, which an account that has dropped everything would count unread
  and alert for a second time. The first instance after the restore cuts the messages each
  names down to those appended to the chat since the restore, by their sequence (a card's
  time moves when it is decided), and counts from the first of them that is a message
  (`#retireRestoredFanout()`). Each update says from which sequence, since an instance first
  found it waiting without knowing whether a restore brought it back (`appendedFrom`), so
  that this survives a restart before the owner's account has answered. It says which
  instance said so too: one from before the rollback came back with the update, and what
  it said does not count. An instance that finds the same sequence as the last entry takes
  that entry's place, so that the first instance after a restore is always on the list. What else an update says is kept,
  since it may have been said since: that the chat is gone, or renamed. An update that
  waited as an instance started is not sent
  until the owner's account has said whether the workspace was rolled back. A notification
  still being delivered is of a
  message about to be discarded, so the account also ends what it began under the listing, as
  it does when a listing is removed: a delivery that returns later checks nothing into a chat
  tracked afresh. Each call is bounded as fan-out's are, and the rollback is refused while an
  account does not take it. A call it stops waiting for is still on its way, and would drop
  what its account holds of a workspace that went on: so each carries the time the rollback
  waits until, which the account checks before it drops anything, and the rollback waits for
  every account before it is refused. Chat state the workspace sent before the reset is on
  its way too, and calls on separate stubs arrive in no set order: a deletion sent first and
  arriving last would fence a chat the rollback brings back. So the workspace's instance
  stamps the chat state it hands an account with a generation (`chatGeneration`: when it
  started, and one more for each rollback it begins), the reset tells the account the
  generation it has moved to, and the account takes nothing stamped earlier
  (`UserDurableObject.messageArrived()`, `applyReadHorizon()`, `setChatNotificationsEnabled()`,
  and a collaborator's open, `recordSharedWorkspaceOpen()`, whole: neither its role nor its
  starting points). A change of a collaborator's role and a removal carry it as well
  (`updateSharedWorkspaceRole()`, `forgetSharedWorkspace()`): one from what the rollback
  discarded would narrow or drop a listing the restored workspace shares again. An account
  keeps the generation for a workspace it does not list yet too, for ten minutes: a
  collaborator's first open may be what is on its way, and would list a workspace the rollback
  may no longer share with them. It keeps it as long after it drops a listing, which a
  collaborator the restored workspace no longer has does on their next open. The instance
  that follows a restore started later, so what it sends is taken.

The platform resolves the instant before anything is changed, so that one it cannot restore
changes nothing, and the restore is asked for last. From the accounts through the restart it is
one critical section (`blockConcurrencyWhile()`): no other event is delivered to the workspace's
object between them, so nothing a member does through it meanwhile is answered and then undone.
The hooks are turned off before it, since a hook's service is reached through a stub that
restores through the workspace's object, which a critical section would hold off for good. A
gadget's or a connection's facet takes its own events, and what it writes meanwhile is lost with
everything else since `to`.

**What does not go back.** Only the workspace's own object is restored:

- **What an action did at a service stays done**, and its record goes back: an action that was
  pending at `to` and applied since is pending again, and approving it again applies it again.
- **A turn an agent was in the middle of at `to` is stopped, not resumed.** What is restored
  holds it as under way, and a workspace resumes such a turn when it starts, as after any
  restart. Going on would do again what the turn did after `to`, at services no rollback
  reaches, under the mode and the auto-approval rules in force then. So a turn records when
  it began (`ActiveAgentRecord.startedAt`), and before one is resumed the workspace asks when
  it was last rolled back (`restoredUpTo()`, beside the model lookup the resume makes anyway):
  a turn that began before then is ended instead, with an error its chat shows (code
  `workspace_restored`), and a member's retry runs it again. The calls to the agent it was
  handling are held as below (`holdAgentCalls()`), whether they started it or a Retry handed
  them to it, so that no turn a later call starts is given them, and that retry hands them
  back. A turn that waited on a decision
  at `to` ends the same way when the decision is made: making it does not make the turn newer.
  A call made since ends its wait sooner, as a refusal or a stop does, and starts a turn that
  reads the whole chat. So the calls are not left for the turn's own end to hold: the first
  instance after the restore holds, in every chat, the calls that had no answer at `to`
  (`#holdRestoredCalls()`, in the write that keeps the restore). Until the instance knows
  whether there was one (`restoreSettled()`), no call is delivered, no turn runs, whatever
  starts it, and no Retry hands calls over. A checkpoint made over a call that is
  held is dropped with it, and one made past it while it was held is dropped when it is
  handed over, since a checkpoint's summary and bindings are of the log as it read then.
  A turn that began since the instance started came back with no rollback, and the account is
  not asked. A turn found paused or finished, with its record still in place, tells its
  initiator of that as its own end would have, unless it came back with a rollback: they
  were told before it, and their account would alert again. While the owner's account
  cannot say which, the outcome stays to be told and the alarm asks again. While it
  cannot say, no older turn is resumed either, and the calls
  of one that then ends are held as if it had come back. The account is asked apart from the
  model lookup, so a turn whose model is gone is still told from one that came back.
- **A call to an agent that waited at `to` is held.** A gadget's or a hook's call to a
  callable agent is recorded before it is handled (`pendingAgentCalls`), and what is restored
  holds the calls that waited then, though they were handled since. Each records when it was
  made, and those made before the workspace was last rolled back are put in their chat marked
  as held (an `agentCallback` message's `held`): the chat shows them, and the agent is given
  neither a held call nor its arguments. An error under them says why no agent was started
  (code `workspace_restored`), and a member's Retry there hands them to the agent
  (`releaseHeldAgentCalls()`). A held call starts no turn and ends none: a turn that waits on
  a decision when one is put in its chat still waits, and goes on when the decision is made
  (`isDecisionBoundary()`). A call made since starts the agent as ever, for itself alone:
  where both wait, those made since are delivered first, under the model of whoever made
  them, and the others are held once that turn ends. A Retry hands over every held call at
  the end of the log, back to a prompt, a final answer or a delivered call; once one of
  those follows them, they stay held.
- **What the owner's account lists of the workspace** (its title, outputs, hooks, what needs
  attention, unpublished changes and last activity) keeps its newer value until that part next
  changes: the owner is sent the whole listing once, the first time they open the workspace, and
  a part only when it changes after that. A collaborator's catches up when they next open it
  (`resyncListingTo()`). The deployment directory's title catches up at the next rename.
- **Ids are given out again.** The ids of chats, gadgets, connections, actions and hooks made
  since `to` are the next ones the restored workspace assigns. A record kept elsewhere that
  names one (a feedback report's context, an earlier audit record's `chatId`) may come to name
  another. A write waiting for approval in an admin's own workspace is one that would act on
  it: a stop names its chat by an id, which a rollback may give to another chat and the
  undoing of one give back to the chat that had it before. So a queued write says when it was
  asked for (`AdminWriteCall.askedAt`), and the workspace refuses one asked for before it was
  last restored (`rolledBackSince`, with nothing recorded): its action fails for good, and
  is asked for again. While its owner's account cannot say when that was, the write is
  refused for now (`rollbackUnknown`, with nothing recorded either), and its action stays
  to be approved again. The account says when the rollback was recorded, which is before
  its restore, and the platform takes as long over that as it takes. So the time a write is
  held to is when the first instance after the restore started (`restoredSince()`), which the
  workspace keeps in its own storage: a restore puts back an older one or none, by which the
  next instance knows to keep its own. Each instance asks the owner's account as it starts,
  so that a write asked of the first one is not taken by a later one for a write from before
  the restore. A handle that
  reaches into the workspace is another matter: it is kept outside, by a service or by another
  object, and outlives whatever the workspace stores. So every workpiece and chat is given a
  random identity with its id (`identityOf()`), every persistent handle carries its target's (a
  stub to a gadget or to a connection, a worktree's replica handle, a spawned agent and its
  callback stub), and a handle is refused when its target's id has been given to something else
  (`madeFor()`). A hook has one of its own (`BoundHookRecord.binding`), which the initiator its
  service fires it through carries and `startHook()` checks. A gadget's stub minted on a chat's
  branch carries that chat's identity too, and runs main once the id is another chat's, as it
  does once the chat is deleted. A gadget's bindings are handles as well: its worker holds
  them, and its code can hand one on or store it. Each carries the identity of its target and
  of its caller's chat and gadget (`bindingIdentities()`), checked each time it opens a session
  (`startGatekeeperSession()`). A handle that carries no identity was made before handles
  carried one, for a target that has none, and reaches only such a target: what was allocated
  before ids had an identity, and nothing allocated since. So a rollback to an instant before
  this was released discards what was made since without leaving its handles anything to
  reach. The cost is a handle made by an older build, after a deployment is rolled back, for
  something allocated under this one: it stops restoring once this build runs again. A
  gadget's worker is loaded under a key that names the workspace's instance, which a rollback
  replaces, so no worker loaded for a revision that is gone answers for one that takes its
  number. Its logs name that instance too (`GadgetTailLoopbackProps.instance`), and no other
  instance takes them: they arrive after the worker has run, and name their chat by an id.
- **A fetcher made before it is refused.** A gatekeeper may keep the fetcher it is given for
  its requests (`ApprovalQueue.getFetcher()`), and the workspace decides each request by its
  fetch policy as it stands. A rollback puts that back too: a workspace restored to before it
  observed restricted data no longer knows that it did, while whatever holds a fetcher from
  before may still hold that data, and would be let reach any public host. So a fetcher says
  when it was minted (`FetchLoopbackProps.mintedAt`), and one minted before the workspace was
  last rolled back is refused, as is one the workspace cannot tell of
  (`OverseerDurableObject.authorizeFetch()`): its holder asks for a new one. One minted since
  the instance started is not asked about. A gatekeeper's request to one of the admin's
  trusted hosts is sent without asking the workspace, before a rollback or after: those hosts
  are cleared for the workspace's data whatever its fetch policy says.
- **An address given since.** The entry of a gadget made since `to` stays in `URL_IDS` and
  opens nothing, as one left behind does; undoing the rollback brings its gadget back to it.
  A workspace restored to before it and its gadgets were given url ids is given new ones when
  it starts, as it was the first time, and the addresses it went by since open nothing.
- **A hook's registration at its service.** Turning a hook off or removing it tells its service,
  which no rollback reaches. A hook that was on at `to` and turned off since is on again in the
  workspace's records while its service no longer fires it, and turning it on is a no-op for a
  hook already on: it fires again once it is turned off and then on. The other way round is
  settled before the restore (see above).
- **A blueprint published since stays published**, with no record in the workspace to unpublish
  it from; one unpublished since is published in the workspace's records only.
- **Records of a grant given since.** The request a super admin approved and the feedback report
  a grant came with still name a grant the workspace no longer holds.

### Undoing one

`undoRollback` puts back what the workspace's last rollback replaced. A rollback to a time
cannot do that: the platform would have to guess, from within minutes of the moment of the
rollback, which side of it to restore. So an undo restores by the bookmark the platform returned
for that rollback, which names the state exactly and which the owner's account kept
(`UserDurableObject.workspaceRollbackUndo()`). It takes no argument, and no instant is held
against when the workspace was made or against now, so a rollback can be undone at once.

It is a rollback in every other way, to the instant the last one was recorded at. Only a super
admin may make it, and never through the admin connection. Whatever was made since the
rollback is lost. Members' accounts drop what they hold of its chats, and no grant it restores
counts. Which hooks the state it restores holds on is known exactly: they were the ones on as
that rollback asked for its restore, and are kept with the bookmark, each by its id and the
identity it was bound with (`keepWorkspaceRollbackUndo()`). An undo leaves those on and turns
every other hook off first. The hooks the rollback itself had turned off come back off, as
the rollback left them and as their services have them: turning one on starts it afresh at
its service (a task scheduled for so many runs counts them from none again), which is a
member's to choose, so nothing turns one on for them. An undo leaves a bookmark of its own,
so undoing it brings the rolled-back workspace back.

Only the last rollback can be undone, for the 30 days the platform keeps
(`ROLLBACK_RETENTION_MS`). The platform is not shown the bookmark until the restore is asked
for, after the hooks are off and the accounts have dropped what they hold, so an undo checks
the bookmark's age first: one recorded within ten minutes of 30 days ago, or earlier, is
refused before anything is changed. A workspace whose
owner's account holds no bookmark is refused the same way, once recorded: one never rolled back, one rolled
back before bookmarks were kept, or one whose bookmark the account did not take. A rollback
that began and was then refused leaves the last one's bookmark in place, once its own record
is withdrawn. What is left without a bookmark is a rollback to a time before the one to undo,
more than ten minutes before it, which restores what the workspace held about then.

### When one is refused

A rollback can be refused after it has begun: a hook that cannot be turned off, an account
that does not answer in two seconds, the platform refusing the restore. Nothing was restored,
so it puts back what it changed on the way, as far as that can be put back. Once the platform
has taken the restore there is no refusal: whatever fails after that, the workspace restarts,
since one left running would answer its members and lose what they did at its next restart.

- **The addresses it wrote again are taken out again**, as when their gadgets were deleted.
- **The hooks it turned off stay off**, as the workspace shows. Turning one on starts it afresh
  at its service: a task scheduled for so many runs would make them all again. So that is left
  to a member.
- **The owner's account's record of it is withdrawn** (`withdrawWorkspaceRollback()`), so the
  grants it would have set aside count as they did, and the last rollback can still be undone.
  If the account does not take that either, the record stays pending: no grant from before it
  counts, and no rollback is offered to be undone, until another rollback is recorded.
- **What an account dropped of the workspace's chats stays dropped.** An account that took the
  reset before another refused it has lost its read positions and mutes for the workspace:
  what was unread reads as read, and each chat is tracked afresh from its next message.

**Where it cannot run.** A local runtime (`pnpm dev-server`, the tests) keeps no history, so the
platform call is refused there, once recorded, and nothing changes. A deleted workspace cannot be
rolled back: no write reaches one (`workspaceNotFound`).

Nothing in what is restored says that it was restored: the workspace learns it only by asking
its owner's account, which it does where it must (before a stored grant lets content be read,
before a queued write is made, before a turn is resumed) and not at every start. The runtime's
`onNextSessionRestore()` takes key-value pairs to write after a restore, before the object
starts, which would let the workspace send each account the whole listing again and register
again the hooks it holds as on; it is experimental.

### Who sees a write in the workspace

**Nobody in the workspace is told that an admin acted.** A write enters nothing in the workspace's
action log or its activity, and raises no event or notice for its sessions. Its members see only
what the operation did: a turn stopped as any stop is, their sessions ended and reconnected as
after any restart, or the workspace as it was at an earlier time. The record in the
deployment-wide audit log, with the admin and the reason, is read by admins in the Audit tab.

### When a write fails

The record says that a write was made, not what came of it. A write that fails once recorded, such
as a `stopAgent` of a chat that does not exist, shows as the caller's error and as an
`admin.write.failed` log line for operators. A write whose workspace is deleted while its record is
appended keeps its record and runs nothing (see [Run](#run)). A write cut short (the object lost
midway) leaves its record and may have changed the workspace in part: a restart aborts the
workspace about 100 ms after it answers, and an operation can throw partway. A rollback refused
by its bounds (`rollbackOutOfRange`), or by the platform for an instant it cannot restore, has
changed nothing. One refused later has asked for no restore, and may have turned off hooks that
were turned on since `to`, which then show as off; if it was refused because an account did not
take a call, or because the platform refused the restore itself, it may also have cleared what
the accounts it reached held of the workspace's chats and recorded the rollback in the owner's,
after which the grants the workspace stores no longer count. Once the restore is asked for it happens at the
workspace's next start, whatever becomes of the restart.

## Through an agent

A workspace owner who is a deployment admin can give its agents and gadgets this API's reads, a
write that waits for a person, writes to feedback reports and a watcher of them, through the admin
connection, a gatekeeper built into the Workshop
(`admin-gatekeeper.ts`, connection "Deployment admin"). They add it from the connection picker or
the composer, and an agent spawner may bind it, so the agents it spawns hold it as any other
connection in their env. `Overseer.newAdminGatekeeper()` is the one place it is added, and refuses
anyone but such an owner: a collaborator cannot add it, an admin or not, since it reads as the
owner.

**What it serves.** A session is an `AdminBinding` (in `api.ts`, an interface extending a `Pick` of
`AdminApi`): the thirteen reads `getSettings()`, `listUsers()`, `listWorkspaces()`,
`inspectWorkspace()`, `inspectUser()`, `listAdminAudit()`, `getAdminAuditStats()`,
`listContentAccessRequests()`, `getContentAccessRequest()`, `whoami()`, `listFeedbackReports()`,
`getFeedbackReport()` and `readFeedbackReportImage()`, every method of the two views the inspections
open, the five queued calls below and `watchFeedbackReports()`. The agent's declarations are
generated from that type (`packages/api-schema`). Each read is wrapped by hand: it requires the
owner to be a deployment admin now, makes the call on an `AdminApiImpl` acting as the owner and
labelled `via: "gatekeeper"`, records an observation with its own title and description, its
arguments as fields, and asks again before it answers. No setter, no other write, no content
request and no decision on one is wrapped, so none is reachable. The view's
[content reads](#the-five-content-reads) are among them, and answer only under a live grant, as
for any admin.

**What it queues.** `writeWorkspace()` takes `AdminApi`'s parameters and resolves to nothing: it
queues an action on the connection's facet (`admin-gatekeeper-actions.ts`, the kit's
`defineActions` over an `ActionJournal` in the facet's storage) and reads nothing, so it marks
nothing restricted. Before anything is queued the session checks the workspace id's form and the
arguments as the Admin API would (`adminWriteArgs()`, `validateAdminAccessReason()`), refuses a
rollback (see [Rolling back](#rolling-back)) and a write to the connection's own workspace, and
requires the owner to be an admin and the connection on. The write may not be approved by a rule (`autoApprovable: false`: write-gatekeeper rule 4);
it awaits its decision, so the agent's turn pauses on its card, and is claimed before it applies,
so it never runs twice. Applying opens an `AdminApiImpl` as the owner, through the connection
(`AdminCaller` `{via: "gatekeeper", workspaceId}`), once the owner is still an admin and the
connection still on, else the action stays pending, and makes the one call. A refusal the Admin
API makes before it writes anything (`TERMINAL_REFUSALS`) fails the action for good; a demoted
owner leaves it pending; anything else is an outcome nobody knows, never run again. The facet
applies through `applyActions()` (the kit's `applyList`), which reports a failure for good and an
unknown outcome as not retryable, so that the approver can only reject them.
**Feedback reports.** `addFeedbackReportEntry()`, `setFeedbackReportStatus()`,
`claimFeedbackReport()` and `releaseFeedbackReport()` are queued the same way, checked first as the
Admin API checks them, as four kinds: a reply to the reporter (`feedback-report-reply`) is never
approved by a rule, since it reaches someone who is no admin; a note and a claim or release, which
stay among the admins, may be, and so may a status, though the reporter reads a change of the status
they see and a closed report takes no reply or image from them. A chat in Auto mode applies those
three at once, with no rule, in a workspace that holds no restricted data. While the deployment
takes no feedback reports each is refused `FEEDBACK_REPORTS_OFF` before anything is queued. The
claim takes no report over. What they write carries `via: "gatekeeper"` and the agent's workspace
(`agent`, for admins alone) and is bounded apart from what people write (see
[feedback reports](feedback-reports.md#through-the-admin-connection)).

**Watching.** `watchFeedbackReports(watcher)` binds a persistent stub as a hook, disabled until a
person enables it, with an `AdminReportHookController` of its own. The feedback report store then
queues an event for it (ids and labels only) with each report filed and each write to one, and
delivers it from its alarm through the controller, which calls nothing while the owner is no
admin, the connection is off or feedback reports are, and otherwise once the firing has observed the event as
restricted data. An event whose report retention has deleted since is finished undelivered. The Workshop fires the connection's hooks under `ADMIN_CONNECTION_ID`
(`connectionOrAdminVendorId()`), so turning the connection off stops them.

The write's record carries `via: "gatekeeper"`, the agent's workspace (`agent`) and the agent's
reason, which the person who approved the card read.

**Who sees what it read.** Its reads set the restricted-data latch and report one subresource,
`global`, so the workspace's actions wait for a person and its web fetches are restricted. A
collaborator is verified as themselves rather than through an account: the ledger hands the
connection a `KernelObserverVerifier` with their profile id, and it allows them while they are a
deployment admin (see [observers](observers.md)). Its `addObserver()` refuses anyone else at every
admission, before the connection has read anything too, so no one else is admitted to what reaches
it, and nothing that relies on that admission (unread previews, a spawned agent's call back into a
gadget) reaches them. They choose no account for it, and a refusal is final. The Share dialog
lists it among what a recipient must pass, saying only deployment admins can open what is shared:
`listObserverRequirements()` names it with `vendorId: ADMIN_CONNECTION_ID`, which asks no account.
A gadget bound to a spawner that binds it reaches it through the spawner's env (`#gadgetReach`), so
only deployment admins are admitted to that gadget too. A blueprint leaves it out, a spawner's reference to it included: an installed workspace has
no such connection until its owner adds one.

**Turning it off.** A deployment admin turns the connection off for the whole deployment from the
admin Gatekeepers panel, which lists it last: `setGatekeeperMode(ADMIN_CONNECTION_ID, "disabled")`
puts its id in `AdminConfig.disabledGatekeepers`, as for a vendor, and the change is recorded in
the audit log like any setting. While it is off (`adminConnectionEnabled()`), `newAdminGatekeeper()`
adds none, the connections workspaces hold open no session and answer no read, an open
session's or view's included, and the picker leaves it out (`ServerConfig.adminConnectionEnabled`, which the picker reads again as it
opens and the Admin page after the switch is saved). The workspaces that hold one stay
open to deployment admins only until it is removed.

**What the audit log holds.** View opens and view calls, of a workspace and of a user's account,
carry `via: "gatekeeper"`, the owner as the admin, and a reason the Workshop writes, naming the
workspace that holds the connection (`auditReason()`). Since the log is every admin's to read,
and what an agent writes could carry what its workspace has read, they keep no value it chose
beyond the target it resolved: no call's arguments, and for an inspection refused before it
resolved its target, `UNRESOLVED_GATEKEEPER_TARGET` in place of the id the agent gave. The agent's reason, held to the
Admin API's rules (`validateAdminAccessReason()`), and the arguments stay in that workspace's
observations. The records do not say which chat the call came from.

**Limits.** While a workspace holds the connection, only deployment admins can open it, so the
picker says so. Deleting its binding from a gadget's Connections tab unbinds it, as for any
connection; the connection itself is removed only through the API (`GatekeeperClient.remove()`),
and until then only deployment admins can open the workspace. An admin demoted while admitted keeps that admission until
their next open, as a collaborator whose account lapses does: their live sessions block its reads
meanwhile, and the workspace sends them no chat state in the background from then on. A view-only collaborator's static snapshots can show what a gadget stored, as for any connection.

## Access levels and their bounds

### The levels

`adminWorkspaceAccess` is `"off"`, `"metadata"` (the default) or `"content"`, in increasing order
(`ADMIN_WORKSPACE_ACCESS_LEVELS`). One setting and one cap govern both inspections, of a workspace
and of a user's account:

- **off**: `inspectWorkspace()` and `inspectUser()` are refused.
- **metadata**: the workspace's structure. Withheld: chat messages and queued steers, chat
  attachments, file contents (at any commit, and pending in a chat), commit messages, the
  arguments of calls queued for an agent, the configuration an agent suggested for a connection
  (`creationSpec.configuration`), which blueprint a gadget follows (`upstream`, a share
  link to code the view withholds), the ids of the blueprints the workspace publishes (an id is a
  share link to the blueprint's code, as `upstream` is), and the descriptions and fields of
  actions, observations and hooks. Kept: titles (of the workspace, chats, gadgets, actions and
  resources), collaborators with the notes on their grants, observer records and their account
  ids, connections with their resource URLs and who created each, file names and changed paths,
  commit ids, authors and times, attachment names, types and sizes and each attachment's `oid`,
  share links' notes, blueprint titles and descriptions, and diagnostics. Titles, names, notes and
  a blueprint's description are written by members and agents and can echo content, restricted
  data included. A blueprint's description is kept, where the description of an action, an
  observation or a hook is withheld.
  - An attachment's `oid` is a hash of its bytes, which `listChatAttachments()` returns: it does
    not give the bytes, and it does tell whether two attachments are the same file, or the file a
    reader already has.
  - Commit messages are content: `getCommitLog()` empties them, where commit ids, authors and
    times show.
  - The level covers every commit the workspace stores, the ones a connection supplied included
    (a worktree's checkout): that repository's file names, commit ids, authors, times and changed
    paths, read from the workspace's copy and never by asking the connection (see
    [Inspection](#inspection)).
  - Of a user's account, the level shows what the account itself records: its profile,
    workspaces, connected accounts, models, sign-in sessions, blueprints and diagnostics.
    Withheld: connected accounts' descriptions (what each gatekeeper says of its account: its
    names, avatar, granted resource types and what it provides) and blueprints' ids (an id is a
    share link to the blueprint's code, as a workspace's is). What an account stores as a
    credential is never returned (see [User inspection](#user-inspection)).
- **content**: what `"metadata"` shows, and what it withholds of a workspace too, but only under a
  live grant on that workspace (see [Grants](#grants)) and only through a view opened for content.
  Without a grant, `"content"` shows what `"metadata"` shows, and of a user's account it never
  shows more. No level shows content without a grant.

[What the metadata level withholds](#what-the-metadata-level-withholds) lists per method what
`"metadata"` withholds, which is what a grant adds at `"content"`.

**Content is off by default.** A deployment whose admins never chose a level is at `"metadata"`,
and with `ADMIN_WORKSPACE_ACCESS_MAX` unset the cap is `"metadata"` too. Content can be granted
and read only where the level in force (the admins' choice held to the cap, as
`adminAccessPolicy()` computes it) is `"content"`, which takes two decisions: the operator raises
the cap, and an admin chooses Content in the admin panel. Raising the cap alone changes nothing an
admin can read; choosing Content alone is refused while the cap is below it.

Below `"content"`:

- the Report feedback dialog offers no content grant;
- `grantAdminAccess()` and `grantAccountAdminAccess()` are refused (`contentOff`), to give a
  grant and to renew one;
- no content access can be requested or approved (`contentOff`);
- a view cannot be opened for content (`contentOff`);
- a grant that is already live reads nothing until the level is `"content"` again: the level is
  checked on every call, before the grant.

A value that is not a level, wherever it is stored or configured, reads as `"off"`: a stored one
until an admin chooses a level (`getSettings()` reports it as `chosen: "off"`), a configured one
until the variable is corrected.

**What a member's client learns.** A member's client must know whether content can be granted, to
show or hide the option, and nothing else about the admin configuration. It reads one fact from
the channel the Workshop already reads deployment-wide facts from: `ServerConfig.adminContentGrants`,
present while the level in force is `"content"`. The server decides all the same: a grant asked
for while it is absent is refused.

### The environment's bounds

Three backend variables bound what admins may choose. They are environment variables for the
reason authentication config is (`auth/config.ts`): a compromised admin session must not be able
to widen them. A fourth, `ADMIN_WORKSPACE_WRITES`, is a switch with no admin setting under it, and
an environment variable for the same reason, as is `SUPER_ADMINS`, beside `ADMINS`, which names who
may approve a content access request.

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `ADMIN_WORKSPACE_ACCESS_MAX` | `off`, `metadata`, `content` (any case, trimmed) | `metadata` (unset or blank) | The highest level admins may choose. `off` turns inspection off whatever admins choose. `content` is needed before any grant can be given or used: it lets admins choose Content, at which a workspace's content is read only under a live grant. A value that is not a level is `off`, logged as an error: it bounds a security setting, so `none`, `false` or a typo of `off` must fail closed, never grant the default. |
| `ADMIN_AUDIT_RETENTION_MIN_DAYS` | a positive whole number of days, at most 3650 (`MAX_ADMIN_AUDIT_RETENTION_DAYS`); a larger value counts as 3650 | 90 (unset, blank or invalid; an invalid value is logged) | The fewest days the audit log keeps a record, whatever admins choose. |
| `FEEDBACK_REPORT_RETENTION_MIN_DAYS` | a positive whole number of days, at most 3650 (`MAX_FEEDBACK_REPORT_RETENTION_DAYS`); a larger value counts as 3650 | 90 (unset, blank or invalid; an invalid value is logged) | The fewest days a [feedback report](feedback-reports.md#retention) is kept, whatever admins choose. |
| `ADMIN_WORKSPACE_WRITES` | `on`, `off` (any case, trimmed) | `off` (unset or blank) | Whether admins may make [writes](#writes) to workspaces. Any other value is off, logged as an error, so `true`, `1` or a typo of `on` never enables them. |
| `SUPER_ADMINS` | a JSON array of user ids, as `ADMINS` takes, or a string that parses as one | none (unset or empty) | The [super admins](#asking-for-content-without-the-owner), who approve a request to read a workspace's content without its owner. A name not also in `ADMINS` counts for nothing. A value that is not a list names no one, logged as an error. |

The admins' choice is kept in `AdminConfig` as they set it, and `adminAccessPolicy()` holds it within
the bounds wherever it is enforced: `inspectWorkspace()`, `inspectUser()`, every view call, the
grant methods, a content access request, its approval and its grant, the settings audit, the audit
log's own floor and the feedback reports' deletion. `getSettings()` reports `chosen`, the bound
(`max` or `min`), and `effective`, which is what is enforced. The setters refuse a value outside the
bounds, naming the variable; a choice stored before a bound tightened is kept but not enforced.
`setAdminWorkspaceAccess()` refuses a value that is not a level, storing and recording nothing.

`ADMIN_WORKSPACE_WRITES` has no choice under it, and no setter changes it.
`adminWorkspaceWritesEnabled()` is the only code that reads the variable: `AdminApiImpl` asks it
before a write reaches the workspace, and the workspace asks it again before the write runs. Each
asks its own environment, and each checks that the caller is still in `ADMINS` the same way, so a
session whose Worker started with an older config is held to the current one. The access level
does not bound writes: where it is `off`, no inspection can show what a chat id names, and a write
still runs. Nor does the switch bound a request to read a workspace's content, which is not a
write: the level does (see [Asking for content without the owner](#asking-for-content-without-the-owner)).

### Setting the bounds

All five are variables of the backend Worker (`workshop-backend`):

- **Locally** (`pnpm run-local`, `pnpm dev-server`): set them in the shell or in the root
  `.dev.vars`; `scripts/run-dev-server.ts` passes all four through to the backend. The cap is
  `content` there unless the shell or `.dev.vars` sets it (the shell wins when both do), as in a
  preview, and writes stay off unless the shell or `.dev.vars` sets `ADMIN_WORKSPACE_WRITES` to
  `on`. A local instance has one admin, `admin`, who is also its super admin: `ADMINS` and
  `SUPER_ADMINS` in the shell (comma-separated usernames) replace those lists, so
  `ADMINS=admin,grace pnpm dev-server` gives an admin who is not a super admin, whose content
  access request waits for `admin` to approve it, and `SUPER_ADMINS=` (set, naming nobody) leaves
  none, so that every approval is refused. That is for local development only; no
  deployment path reads the shell's `ADMINS` or `SUPER_ADMINS`.
- **Your own `wrangler deploy` or workerd config**: the backend Worker's `vars`.
- **Deploy tools that write the backend's variables themselves** (the online deploy flow and the
  deployment starter's `cf-os deploy`, both linked from the [README](../README.md#get-started)):
  they replace the Worker's variables on every deploy, so a value set in the Cloudflare dashboard
  lasts only until the next deploy, and until such a tool carries these variables its
  deployments run with the defaults. Any redeploy that writes its own variables must carry all
  five.
- **Pull request previews** (`scripts/preview/staging-config.ts`): `ADMIN_WORKSPACE_WRITES` is `on`
  and `ADMIN_WORKSPACE_ACCESS_MAX` is `content` in each preview, so that writes, grants and content
  reads can be tried there, and both keep their defaults in the shared baseline the previews branch
  from. The two retention floors keep their defaults, and `SUPER_ADMINS` is unset, so an approval
  there is refused, and so is a rollback.

**The feedback reports' floor** works as the audit log's does. `FEEDBACK_REPORT_RETENTION_MIN_DAYS`
is the fewest days a report is kept from its filing, whatever admins choose;
`setFeedbackReportRetentionDays()` refuses fewer, naming the variable, and `getSettings()` reports
`feedbackReportRetentionDays` as `chosen`, `min` and `effective`. A retention an admin chose below a
floor that is then raised is kept as chosen and held up to the floor wherever it is enforced.

### When a variable is dropped

- The cap falls back to `metadata`. A deploy that drops `ADMIN_WORKSPACE_ACCESS_MAX=off` therefore
  turns inspection back on, at the level the admins chose: `metadata`, unless they chose Off. A
  deploy that drops `ADMIN_WORKSPACE_ACCESS_MAX=content` puts the level in force back at
  `metadata` once it is live: no grant can be given or used, and a grant still live reads nothing
  unless the cap returns before the grant's end.
- The audit floor falls back to 90 days, and with it the retention actually kept wherever the
  admins chose less, which prunes the older records.
- The feedback reports' floor falls back to 90 days the same way, and the reports older than the
  retention then in force are deleted by the store's next daily run.
- Writes go off.

So set what you want in the admin panel too: the admins' choices persist in the deployment's
settings across deploys, while a variable only bounds what an admin session can choose.

- **To keep inspection off**, also choose Off as the Audit tab's access setting: the variable only
  stops an admin session from turning inspection on.
- **To keep a retention**, set it in the Audit tab: the floor only stops an admin session from
  choosing less. The tab says when the floor is what holds retention up; it saves only a value
  that is typed, so type the number of days you want kept, even the minimum.
- **To keep a retention for feedback reports**, set it in the Reports tab, for the same reason.

## The audit

### Five kinds of record

- **`AdminAccessRecord`** (`kind: "workspace"`): one admin call into a workspace, the open or a view
  method. It holds `at` (when the record was written), `admin`, `sessionId`, `via`, `workspaceId`,
  the workspace's owner (`workspaceOwner`, resolved when the view opens; from the directory for an
  open refused before it reaches the workspace; a username is unbounded, so a long one keeps its
  start and a digest of the whole id, which keeps long ids apart), the workspace's title at the
  time, `method`, the call's arguments by name, the `reason` given at the open, what the view was
  opened for (`requested`), the deployment's `access` level when the call ran (`"off"` for a call
  refused for that), what the call's answer exposed (`exposed`, see
  [What a call exposed](#what-a-call-exposed)), the grant the call was made under (`grantId`,
  whatever the grant's source: present when the call was allowed content, whether or not its
  answer held any), and `refused`, the code a refused call was refused with: `accessOff`,
  `contentOff`, `contentNotRequested` or `grantRequired`.
- **`AdminUserAccessRecord`** (`kind: "user"`): one admin call into a user's account, the open or a
  view method. It holds `at`, `admin`, `sessionId`, `via`, the user whose account it is (`userId`,
  by canonical user id, kept as `workspaceOwner` is: a long one keeps its start and a digest of the
  whole id; for an open refused before it reaches the account, the id the admin gave), `method`,
  the `reason` given at the open, its own `access` (`"metadata"`, or `"off"` for a call refused
  for that: a view of an account answers with metadata alone, whatever level is in force) and
  `refused` (`accessOff` alone), and its own `args`: only the open records one (`expiresAt`),
  since no user view method takes an argument. It carries no `requested`, `exposed` or `grantId`.
- **`AdminSettingRecord`** (`kind: "setting"`): one `AdminApi` setter's change. It holds `at`,
  `admin`, `sessionId`, `via`, `method`, and `changes`, each naming a setting, an entry `key` for a
  map or list setting, and its value `before` and `after`.
- **`AdminWriteRecord`** (`kind: "write"`): one admin write to a workspace, appended by the
  workspace before it changes anything. It holds `at`, `admin`, `sessionId`, `via`, `workspaceId`,
  the workspace's owner and title as the workspace gives them (kept as an `AdminAccessRecord` keeps
  them), `method` (the action, named as on the other records so that one filter covers every
  kind), the write's `args` by name and its `reason`. It says what was asked for, not what came of
  it (see [When a write fails](#when-a-write-fails)).
- **`AdminGrantRecord`** (`kind: "grant"`): one step of admins' access to a workspace's content
  without its owner. It holds `at`, `admin` (whose step it is), `sessionId`, `via`, `workspaceId`,
  the workspace's owner and title, the request's `reason`, `method` (the step), the `requestId` its
  steps share, `requestedBy`, and, where the step has one, the `grantId` or the `endReason`. The
  four steps:

  | Method | Step | Whose (`admin`) | Recorded |
  | --- | --- | --- | --- |
  | `requestContentAccess` | An admin asked to read the workspace's content. | The requester | By `AdminSettings`, before the request is stored, with the directory's owner and title. |
  | `denyContentAccess` | An admin denied it, or its requester withdrew it. | The denier | By `AdminSettings`, before the denial is stored. |
  | `approveContentAccess` | A super admin approved it (`grantId`: the grant it gives); before super admins, any admin but the requester. | The approver | By the workspace, with its own owner and title, before the grant is stored. |
  | `endWorkspaceGrant` | An admin ended the grant before its time (`grantId`, `endReason`; `reason` stays the requester's). | The admin who ended it | By the workspace, before the grant is ended. |

  A request that runs out, and a grant that runs out, record nothing: no admin did anything.

**An owner's grant has no record.** The log records what admins do, and an owner's grant is the
owner's own record (see
[An owner's grant is the owner's own record](#an-owners-grant-is-the-owners-own-record)): giving,
renewing and ending one, and its expiry, append nothing. Every call made under a grant, of either
source, is an access record with the grant's id.

`listAdminAudit()` filters by kind, admin, method, workspace, the user a call's or a write's target
belongs to (`owner`), what a call exposed (`exposed`), the requests still pending (`pending`) and
time; `getAdminAuditStats()` by kind. `pending: true` lists the `requestContentAccess` records of
the requests `listContentAccessRequests({ pending: true })` gives, the ones an admin can approve
or deny: `AdminApiImpl` reads their ids (at most `MAX_PENDING_CONTENT_REQUESTS`) and passes them to
the store as one JSON parameter, matched through `json_each()`, so no count of ids meets the limit
on bound parameters; with none pending the page is empty and the store is not asked.
`exposed: "content"` lists the content reads, which only calls into a workspace can be;
`exposed: "metadata"` lists every other call into a workspace and every call into a user's
account, which answers with metadata alone; no setting or write record matches either. The method
and that user stay in a record's JSON, each read through an index on its `json_extract()`. The
owner filter covers a
workspace's owner and an inspected user through one index, on the record's `userId` or else its
`workspaceOwner` (`admin_audit_target`), so it lists the calls into a user's account together with
the calls into, and the writes to, the workspaces they own. The two views share three method names
(`describe`, `listBlueprints` and `getDiagnostics`), whose records `kind` tells apart. A write
action shares its name with no other record's method, so a method filter by one lists every write
of it and nothing else. A method no record type names is refused
(capnweb-validate checks it against the method union); one that no logged record has gives an
empty page.

The store's table admits exactly these kinds, by a CHECK on its `kind` column, and its `exposed`
column holds what an access record's answer exposed (`'metadata'` for every call into a user's
account) and nothing for a setting or a write record. SQLite cannot alter a CHECK, so
a table whose stored definition differs from the current one is rebuilt once, when the log's
Durable Object next starts: its rows are copied into a table of the current definition, each
keeping its `seq`, and the table goes on numbering from the highest `seq` it ever issued, a pruned
record's included, so a list cursor held across the rebuild stays valid. A rebuild that fails, as
it does on a table of a later definition holding rows of a kind this CHECK refuses, rolls back
whole: it leaves the stored table with its rows, is logged (`admin.audit.table.rebuild.failed`),
and the log goes on appending the kinds that table admits.

### What the metadata level withholds

Without a grant, every answer is what the `"metadata"` level shows (see
[The levels](#the-levels)). The methods that read a record holding content return it with that
content left out or emptied, and the others read nothing the level withholds. What the last
column lists is what a live grant adds, on a view opened for content while the level in force is
`"content"`: the seven mixed methods (`describe()`, `listChats()`, `getChatState()`,
`listActions()`, `getCommitLog()`, `listGatekeepers()`, `listBlueprints()`) then return it in
place, and the rest (messages, an attachment's bytes, files) comes from
[the five content reads](#the-five-content-reads):

| Call | Returns | Withholds |
| --- | --- | --- |
| `describe()` | The workspace's id, title, cost, restricted-data flag, sharing policy and default gadget, its owner's profile, its workpieces and its collaborators, with what the view was opened for (`access`), the live grants the workspace stores (`grants`) and the view's expiry | Each gadget's `upstream`, which names the blueprint it follows |
| `listChats()` | The chats as a member's `listChats()` lists them, titles included | `queuedSteers`, which hold message text |
| `getChatState()` | The recorded agent turn, the time of the chat's newest entry, the ids of its pending actions, and each queued call's id, method and model | Each queued call's arguments |
| `listChatAttachments()` | Each attachment's id, name, type, size and `oid`, with its message's sequence | The bytes, which a stored reference can hold |
| `listActions()` | The action log's entries with their titles, states, resources, times and `autoApprovable` verdicts | Each entry's `description.description`, the `description.fields` of an action or an observation, and the `description.location` of an action, which names the item its fields change |
| `listFiles()` | The names in the tree at a gadget's committed head | Nothing: it reads trees, never a file |
| `getCommitLog()` | Each commit's id, parents, author and time | Each `message` |
| `listFilesAtCommit()` | The names in the tree at a stored commit | Nothing: it reads trees, never a file |
| `listChangedPaths()` | The paths that differ between two stored commits | Nothing: it compares trees, never a file |
| `listPendingChanges()` | Per workpiece, the pin's commits and the paths the chat added, modified and removed | The files: it folds the chat's content to compare it, and returns paths alone |
| `listGatekeepers()` | Each connection's resource title and URL, vendor, creation spec, creator, bindings and hooks | Each hook's `description.description`, and a creation spec's `configuration`, which an agent wrote |
| `listObservers()` | The collaborators holding an observer record, with their account choices | Nothing |
| `listObserverRequirements()` | The connections a grant's recipient would have to pass | Nothing |
| `listShareLinks()` | Each link's id, note, creator, role, gadget or gadgets, and whether it is its creator's default link | Nothing: the listing holds no key that redeems a link |
| `listAutoApprovals()` | Each stored rule's connection, kind of action and who turned it on | Nothing |
| `listBlueprints()` | Each published blueprint's title, description, version and code date | Each `id`, and `screenshotUrl`, which holds the id |
| `getDiagnostics()` | Counts, the chats with an agent turn recorded, the storage's version and size, times and who is present | Nothing |

The open (`inspectWorkspace`) returns the view and nothing of the workspace.

The withholding helpers (`withholdChatContent()` and its siblings in `admin-access.ts`) are
applied to every answer unless `#call()` told the read that the call may return content. That
flag is the one condition a helper hangs on: no setting, no option and no test of the read's own
skips one. What is kept can still echo content, as [The levels](#the-levels) says of titles,
names, notes and blueprint descriptions.

[User inspection](#user-inspection) lists the same for each call into a user's account.

### What a call exposed

`ADMIN_METHOD_ANSWERS` (`admin-access.ts`) classifies every view method by what its answer can
hold: `"metadata"`, `"mixed"` or `"content"`. It is one table over every method of
`ADMIN_WORKSPACE_METHODS`, the open included, and `#call()` reads a method's kind from it and
from nowhere else, so a method added to the view does not compile until it is classified, and no
second list can disagree with it.

Each access record says what its call exposed:

| Call | `exposed` | `grantId` |
| --- | --- | --- |
| A `"metadata"` method, on any view | `"metadata"` | Absent: it never looks for a grant. |
| A `"mixed"` method without a grant (a metadata view, a level below `"content"`, or no live grant) | `"metadata"`: it answered withheld | Absent |
| A `"mixed"` method under a grant | `"content"` when the answer held something the `"metadata"` level withholds (a queued steer, a commit message, an action's description), `"metadata"` when it held none | Present |
| A `"content"` method under a grant | `"content"`, or `"metadata"` for an answer that holds none (an `absent` file) | Present |
| A `"content"` method without a grant | `"metadata"`, with `refused`: it read nothing | Absent |
| A call whose read failed | `"metadata"` | Present when it ran under a grant |

`exposed` is computed from the answer (the `...HoldsContent` predicates beside the withholding
helpers), not from the method's name, so a mixed call that returned no content under a grant is
not counted as a content read, and its `grantId` still shows that it was allowed one. A stream
counts as content whole, whether or not it is read to its end.

The store keeps `exposed` in a column of its table, for the filter and the statistics, and
returns it on every access record. `requested` is kept in the record's JSON; a record stored
without it reads `"metadata"`, which is what a view is opened for unless content is asked for. So
every access record the API returns carries both. A record of a call into a user's account
carries neither: its row holds `'metadata'` in the column, which is what the `exposed` filter
matches.

### Recorded before anything leaves

An access record is written to the deployment-wide `AdminAuditDurableObject`, and only then is the
answer returned. Nothing is written to the workspace, so `listActions()`, `subscribeToActions()`
and everything else a member reads can never show an inspection, a content read included. Nor is
anything written to an inspected account. If the write fails, the call fails and returns nothing.
A call refused for want of a grant, or because content was not asked for or is off, is recorded
the same way before it is refused.

A setting record is written to the deployment-wide log before the change is stored: a change whose
record cannot be written is refused.

A write record is written by the workspace before it changes anything, so a write whose record
cannot be written does not happen. The workspace keeps no note of the write (see
[Who sees a write in the workspace](#who-sees-a-write-in-the-workspace)). A grant record precedes
its step the same way: a request, a denial, an approval or an ending whose record cannot be
written is not taken. A grant step writes nothing to the workspace a member can see.

An owner's grant calls append nothing to the log, and neither do the feedback report methods (see
[feedback-reports.md](feedback-reports.md#what-is-recorded-where)).

### Which refusals are recorded

| Refusal | Recorded | Why |
| --- | --- | --- |
| A live view's call refused while the level is `"off"` (`accessOff`) | Yes, with `refused` | The admin reached the workspace or the account and asked for something. |
| A content read refused on a view opened for metadata (`contentNotRequested`), while the level in force is below `"content"` (`contentOff`), or without a live grant (`grantRequired`) | Yes, with `refused`, exposing `"metadata"` | The admin asked a workspace for its content. That includes a call refused because the owner's account could not be asked for its grant. |
| An open asking for content while the authoritative level is below `"content"` (`contentOff`) | Yes, titled from the directory (cut) or `""` | As for an open refused while the level is `"off"`: no workspace is reached. |
| A live view's call whose read throws (a missing object, a pending gadget, a malformed commit id, a commit that is not stored, a chat that does not exist) | Yes | The admin reached the workspace or the account and asked for something; the call returned only its error. A commit id is checked inside the read, so a malformed one is a failed read. |
| An open refused because the authoritative setting or the cap is `"off"` | Yes, titled from the directory (cut) or `""` | No workspace is reached, so its title comes from the directory. |
| An open refused because only the workspace's KV mirror still says `"off"` | Yes | The workspace's own check refused it. |
| An `inspectUser()` open refused because the authoritative setting or the cap is `"off"` | Yes, naming the id the admin gave | No account is reached, so the record keeps the id as given, whether or not it names an account. |
| An `inspectUser()` open refused because only the KV mirror still says `"off"` | Yes | The open is the view's first call, and the account's own check refused it. |
| A dead capability (no longer an admin), an expired view, a deleted workspace, a malformed or unknown workspace id, including a call that expiry, a demotion or a deletion overtakes while it reads | No | Nothing was reachable, or nothing the call read left the server, and recording a gone workspace would write into storage that must stay empty. |
| An `inspectUser()` open of an empty id, or, while the level is not `"off"`, of an id that names no account (`userNotFound`) | No | Nothing was reachable: no account is created, and there is none to record a call into. |
| A call whose arguments are rejected before it starts: a mistyped argument, `listActions()`'s invalid `beforeId`, `getCommitLog()`'s `depth` outside 1 to `MAX_ADMIN_COMMIT_LOG_DEPTH` | No | Validation refuses the call before the view's own checks run, as it refuses a mistyped argument: nothing was read, and the call asked for nothing a record could name (a depth of 0, a `beforeId` of -1). Only an argument rejected before the call starts goes unrecorded; a malformed commit id is checked inside the read, and is the failed read above. |
| A write refused `notAdmin`, `writesOff` or `workspaceNotFound` before its record is appended, or whose reason, `via` or arguments are rejected | No | `AdminApiImpl` or the workspace refuses it before its record is appended: nothing changed. |
| A write whose workspace is deleted while its record is appended (`workspaceNotFound`) | Already recorded | The record stands for the attempt, and the workspace runs nothing. |
| A write that fails once recorded (its operation throws) | Already recorded | The record precedes the write; the failure is the caller's error. |
| A content access request refused before it is stored (`notAdmin`, a rejected reason, `contentOff`, `workspaceNotFound`, `workspaceUnlisted`, `requestPending`, `tooManyRequests`) | No | Nothing was stored, and no workspace was reached. |
| An approval refused when it is claimed (`notAdmin`, `superAdminRequired`, `requestNotFound`, `requestNotPending`, `contentOff`), and a denial of a request that is no longer pending | No | Nothing was claimed or granted. An approval by an admin who is not a super admin leaves the request pending for one. |
| An approval the workspace refuses before its record is appended (`notAdmin`, `superAdminRequired`, `requestNotPending`, `contentOff`, `workspaceChanged`, `workspaceNotFound`) | No | No grant was given; the request is stored as `"failed"` with the refusal. |
| An approval whose workspace is deleted while its record is appended (`workspaceNotFound`) | Already recorded | The record stands for the attempt and names a grant that was never stored; the request is stored as `"failed"`. |
| An `endWorkspaceGrant()` refused `notAdmin`, `workspaceNotFound` or `notFound` (an id naming no live grant with source `"admins"`) | No. One refused `notFound` only after its record was appended, because another admin ended the grant meanwhile, leaves that record | No grant changed. A record left behind is of the attempt. |
| An owner's grant call, refused or not (`grantAdminAccess()` and its siblings, the account-wide grant) | No | An owner's grant is the owner's own record: the log records what admins do. |
| A feedback report method, refused or not | No | A report's thread is its own record (see [feedback-reports.md](feedback-reports.md#what-is-recorded-where)). |

### Setting records

Every setter of a setting, `setFeedbackReportRetentionDays()` among them, is recorded before its
change takes effect. `AdminSettings.#mutateAdminConfig()`, which
serializes every `AdminConfig` write, is the chokepoint: each admin-facing mutator takes a
trailing `AdminSettingActor` (who, which session, `via`, and the `AdminApi` method), and the
chokepoint records `diffAdminConfig(current, next)` before `storage.adminConfig.put(next)`.

- Strings are recorded as themselves, and other values as JSON with object keys sorted. Own
  properties only: model maps legitimately hold `__proto__` and `constructor` keys.
- Maps (`banner`, `disabledResources`, `ambientGatekeeperModes`, `modelModes`, `modelSettings`,
  `modelOrder`) are recorded per key. Formats (by blueprint id) and added models (by model id) are
  recorded per entry, and a change to their order as one more change, without `key`, holding both
  lists of ids. `providerOrder` is recorded as one change, holding both lists.
- A value is kept whole up to `MAX_ADMIN_AUDIT_VALUE_LENGTH` (10,000) characters, more than any
  bounded setting holds (the agent instructions are at most 8000). Only unbounded inputs pass it;
  then both values become excerpts starting a little before their first difference, with the offset
  and both whole lengths, so a change hidden behind a long prefix still shows. A cut from the end
  would hide exactly the edits an audit exists to show.
- Two writes the diff cannot see are recorded explicitly before they happen: the site logo, as
  `"default"` or a logo's size and SHA-256 (never its bytes), which R2 keeps beside the logo, so
  uploading the logo already stored records nothing; a logo stored without its digest, before
  logos were recorded, is `"custom"`; and featuring a blueprint, whose bit lives in its owner's
  user DO.
- A call that changes nothing records nothing (it is still written, since it may be a retry
  repairing the KV mirror). A record is kept if the change then fails, for example when the KV
  mirror write fails and the config is rolled back: it records the attempt.

Not recorded: reads (`getSettings`, `isBlueprintFeatured`, `getUpdateStatus`,
`listContentAccessRequests`, `getContentAccessRequest`, the listings and the audit log itself), the
gateway tests, `checkForUpdates`, the deployment's own promotion of its bundled formats, which
no admin made, and the feedback report methods, the five that write to a report included
(`addFeedbackReportEntry`, `setFeedbackReportStatus`, `claimFeedbackReport`,
`releaseFeedbackReport`, `setFeedbackReportLinks`): a report's thread is its own record, of its
entries, its status changes and its changes of assignee; replacing a report's links keeps no author
and no time. The content access requests and `endWorkspaceGrant` are recorded, as grant records and
not setting records.

### Text bounds

Arguments, workspace titles and setting keys are cut to `MAX_ADMIN_AUDIT_ARG_LENGTH` (256)
characters by `cutAdminAuditText()`, the last character replaced with `…` and never splitting a
surrogate pair: a record marks its cuts, never passing a fragment off as the whole. Reasons are
capped at `MAX_ADMIN_ACCESS_REASON_LENGTH` (500), values at 10,000 with excerpts, and a setter's diff
has a bounded number of changes, so every record, and every page of them, is bounded. A write
record's arguments are cut as arguments are, and its reason is capped as an inspection's is.

The deployment-wide store keeps each field once (kind, time, admin, and an access record's
workspace id and title in columns, the rest as JSON) and cuts the title itself, whatever its caller
sent. The title is the one field of a record that a workspace member writes, and it has no length
limit of its own: kept whole, an over-long title would overflow the row (the platform caps one at
8 MiB), failing every audit write and so refusing every investigation of that workspace, or push a
listing past the RPC size limit.

The store's table keeps `exposed` in a column with an index (`admin_audit_exposed`): `append()`
writes an access record's `exposed` there, leaving it out of the JSON so that the field is stored
once, `metadata` for a record of a call into a user's account, and nothing for a setting, a write
or a grant record. The column is what the `exposed` filter and
`contentReads` read, and it is returned on every access record. An access record handed to
`append()` without `exposed` is stored as `metadata`: the log is one deployment-wide object, and a
workspace whose isolate still runs code that sends no such field, during a rollout, must have its
record kept; such a caller returns metadata only, so `metadata` is what its answer held. A value
that is neither is a `TypeError`, as for any malformed record.

A grant's `grantedBy` and `revokedBy`, and every user a feedback report keeps, are bounded the same
way before they are stored (`namedUser()`): the id as a long owner id is, the name cut to 256
characters.

### Retention and pruning

The log keeps a record for the effective retention (`adminAuditRetentionDays`, default 90 days,
never below the floor). It deletes up to 1000 expired rows at the start of each call that passes the
committed retention, and never lists or counts one, and it holds the floor itself whatever retention
a caller passes. A view call's record passes none, since a view reads the KV mirror, whose retention
may be one an admin has since raised; the next listing, statistics read or settings change prunes.
The write, approval and ending records a workspace appends pass none either; a content access
request's and a denial's pass the committed retention.

Grants lean on the same retention: an ended grant is kept at least that long before it is deleted
(see [The record](#the-record), with its one exception), by the retention its workspace or account
last read, which can trail a change an admin has just made. Nothing checks access against an ended
grant, so that is enough.

### Statistics

`getAdminAuditStats({ days, kind })` counts the last `days` UTC days, today included (7 by default,
at most 366): the total, one count per day (empty days included), and the ten admins with the most
records. An admin outside the top ten is not ranked there, but `listAdminAudit({ admin })` lists
every record of theirs, as `listAdminAudit({ workspace })` lists every call into a workspace. A
window reaching past the retention counts nothing there.

The statistics also count the writes in the window (`writes`: its write records). Only write
records are writes, so `writes` is 0 for the other kinds.

They count the content reads in the window too (`contentReads`: the access records whose `exposed`
is `"content"`), which is 0 for the other kinds for the same reason.

The Audit tab shows the week's total, its count per day, its most active admins, its writes and
its content reads, each record's kind (Workspace access, User access, Workspace write, Content
grant, Setting change), and each call's or write's target user (a workspace's owner, or the user whose
account was inspected) in a column of its own. A workspace access record carries a badge for what
it exposed, colored only for a content read, and, opened, what its view was opened for, the grant
it ran under and the refusal it carries. The tab filters its log by admin, action, kind,
workspace, target user, what a call exposed and the requests still pending; the count of content
reads opens the log filtered to them. A write record, opened, shows its workspace, reason,
arguments and `via`; a grant record its workspace, request, reason, who requested it, and the
grant or end reason it carries, and a pending request's record Approve and Deny (see
[Asking for content without the owner](#asking-for-content-without-the-owner)).
Its access setting offers Off, Metadata and Content, says what Metadata withholds of a workspace and
of a user's account and that Content is read only under a live grant, and, where the deployment's
cap is below it, that only `ADMIN_WORKSPACE_ACCESS_MAX` can allow Content.

## Error codes

Expected refusals carry a code from `ADMIN_ACCESS_ERROR_CODES` (read with
`getAdminAccessErrorCode()`), which survives Durable Object RPC and Cap'n Web:

| Code | When |
| --- | --- |
| `ADMIN_NOT_ADMIN` | The caller, or a view's admin, is no longer named in `ADMINS`. |
| `ADMIN_WORKSPACE_NOT_FOUND` | A malformed id, or one naming no workspace (never initialised or since deleted). |
| `ADMIN_USER_NOT_FOUND` | An empty user id, or one naming no account; a user view's call once its account is gone. |
| `ADMIN_WORKSPACE_ACCESS_OFF` | The level is `"off"`: by the setting, by the cap, or because either holds a value that is not a level. |
| `ADMIN_VIEW_EXPIRED` | The view's lifetime has run out. |
| `ADMIN_WORKSPACE_CONTENT_OFF` | The level in force is below `"content"`: an open asking for content, a content read on a view opened for it, an owner's grant or renewal, the account-wide grant, and a content access request, its approval or its grant. |
| `ADMIN_WORKSPACE_WRITES_OFF` | `ADMIN_WORKSPACE_WRITES` is not `on`: a write, refused by `AdminApiImpl` or by its workspace. |
| `ADMIN_CONTENT_NOT_REQUESTED` | A content read on a view opened for metadata. Inspect again, asking for content. |
| `ADMIN_GRANT_REQUIRED` | A content read with no live grant for the workspace: its owner can give one, or a super admin can approve a request for one. |

The admins' grant methods refuse with a code from `ADMIN_GRANT_ERROR_CODES` (read with
`getAdminGrantErrorCode()`):

| Code | When |
| --- | --- |
| `ADMIN_GRANT_NOT_FOUND` | `endWorkspaceGrant()` for an id that names no live grant with source `"admins"` on the workspace. An owner's grant is not an admin's to end. |
| `ADMIN_GRANT_REQUEST_NOT_FOUND` | No content access request has that id. A request is forgotten a day after it is resolved. |
| `ADMIN_GRANT_REQUEST_NOT_PENDING` | The request was approved, denied or has expired, or the workspace already gave its grant. |
| `ADMIN_GRANT_REQUEST_PENDING` | A request for the same workspace is pending. |
| `ADMIN_GRANT_TOO_MANY_REQUESTS` | `MAX_PENDING_CONTENT_REQUESTS` (1000) requests are pending across the deployment. |
| `ADMIN_GRANT_WORKSPACE_UNLISTED` | A request for a workspace the directory does not list: whoever approves must see its owner. |
| `ADMIN_GRANT_WORKSPACE_CHANGED` | An approval reached a workspace whose owner is not the one the request named, so no grant was given. |
| `ADMIN_GRANT_SUPER_ADMIN_REQUIRED` | An admin who is not a super admin tried to approve a request, or the workspace was handed such an approval: a super admin must approve it. |

The feedback report methods refuse with a code from `FEEDBACK_REPORT_ERROR_CODES`, listed in
[feedback-reports.md](feedback-reports.md#error-codes); the admins' also refuse with
`ADMIN_NOT_ADMIN`.

## Tests

Unit suites, in `packages/workshop-backend/__tests__/`:

- `admin-access.test.ts`: admin status, the bounds' parsing (failing closed), the policy, validation
  (the commit log's depth included), the cuts, setting values and excerpts, and each withholding
  helper on a copy.
- `admin-config.test.ts` (`diffAdminConfig`) and `admin-settings-audit.test.ts`: what each setter
  records, before which write, and the setters' bounds: a value that is not a level refused,
  nothing stored or recorded, and a stored one reported as `"off"` until an admin chooses.
- `admin-audit.test.ts`: the deployment-wide log's listing, filters, cursors, schema (the CHECKs
  tying the workspace columns to records of access to a workspace, and `exposed` stored in its
  column for every access record, `metadata` for one handed over without it and for every call
  into a user's account, and null for the other kinds), retention, stats (per day, the top
  admins, by kind, the content reads), the method and target indexes (a workspace's owner and an
  inspected user through one), the `exposed` filter, multi-MiB titles, and `requested` reading
  `"metadata"` for a row stored without it. Records of access to users' accounts are listed by
  kind and by a method name both views share, keep a long user id as a long owner is kept, and
  are counted. The table's rebuild: a table that knows no user records, one that indexes the
  workspace owner alone, a current one left alone, the log of a build without content reads or
  grant records rebuilt row for row and given a content read, and a later one kept, logged and
  still appended to; across it, the numbering goes on from the highest sequence number issued,
  whatever was pruned.
- `admin-api-impl.test.ts`: `AdminApiImpl`'s inspection path, opens refused while access is off (by
  the setting or by a cap), the setter's validator refusing a value that is not a level with a
  `TypeError`, listings and forwarding. For `inspectUser()`: the order of its checks, an empty
  id, an open at `"off"` recorded with the id as the admin gave it, the terms the account is
  handed, and the session id it shares with `inspectWorkspace()`.
- `cli-admins-only.test.ts`: the `via` a session's User-Agent gives its records.
- `admin-gatekeeper.test.ts`: the admin connection's sessions over a recording Admin API, each read
  made, observed and only then answered, its observation pinned, a refused one answering nothing
  and letting go of a view it opened, a demotion stopping the session and its views, malformed
  arguments and unwrapped methods refused; and its facet, made by a real Overseer, verifying
  observers by the Workshop's verifiers and reading the real Admin API as its owner.
- `admin-gatekeeper-actions.test.ts`: the connection's actions over a journal and a recording
  Admin API, their cards and which a rule may approve, the claim before the one call, which refusals
  fail an action for good and which leave it pending; and through its facet, the checks made
  before anything is queued, its own workspace refused, and an approved action made as the owner
  through the connection, or left pending while the owner is no admin or the connection is off.
- `admin-view.test.ts`: `adminViewCall()`, the call discipline both views share: the order of its
  checks, its read of the setting, the read and the record before the answer; each call recorded
  with no retention, its read handed the level in force; a call refused and recorded while the
  setting or the cap is off or not a level, and answered again once the level is back at
  `"metadata"`; a refused call and a failed
  read recorded with nothing awaited since the last check; nothing recorded for a view no longer
  live; a record that cannot be written failing the call, with the method alone logged; and the
  environment read at each use.
- `admin-workspace-view.test.ts`: the view, from an uninitialised id that stays uninitialised to the
  per-call checks; every method recorded, each record stored with what it exposed in the table;
  what every answer withholds on a metadata view, beside the structure it keeps; a call
  refused and recorded while the setting is off, answered again once it is back at `"metadata"`,
  and refused while the cap or a stored level is not a level; the reads that fail recorded, and a
  depth out of range refused unrecorded; a failed record returning nothing; the races with
  deletion and expiry, at the setting read and while a call reads its answer, writing nothing; a
  2,000,000-character title; the live-session counts, one for each hold a collaborator has, by
  role; the reads that never pull (a gadget's head, history, changed paths, files at a commit,
  and a chat's pending changes with a worktree, a pending edit of a symlink failing without
  naming its target); the sharing reads never reaching a connection, a link to several gadgets
  among them; an inspection calling every method leaving the workspace's storage, presence and
  alarm as they were; and the view's surface being exactly what the audit names: every method in
  `ADMIN_WORKSPACE_METHODS` is recorded and classified in `ADMIN_METHOD_ANSWERS`, and the view
  class exposes no other member over RPC (a helper must be `#private`: the class's public
  members, not its interface, are its RPC surface). It also covers the grant step: the five
  content reads refused and recorded on a metadata view, below `"content"` and without a live
  grant, in that order; each mixed method answering withheld without a grant and with content
  under one, its record carrying the grant's id; a grant that ends while a view is open ending
  content on the next call; the account-wide grant asked for only by a call that would return
  content, its answer kept for a minute and checked by the workspace, and an account that cannot
  answer counting as no grant; files and attachments streamed; and a chat page with no inline
  image.
- `admin-user-view.test.ts`: the user view, from an id that names no account and creates none to
  the per-call checks; every method recorded and none refused, each record stored with `exposed`
  `metadata` in the table; what the answers withhold, shown first in what the user is served
  from; each answer whole, and no credential in any; a call refused and recorded while the
  setting is off, answered again once it is back at `"metadata"`, and refused while the cap or a
  stored level is not a level; a failed record returning nothing; and the case that holds the
  view to its seven reads, with the walk both views' suites share (`rpc-surface.ts`). Two steps
  show the wake:
  1. The read-only case opens views and calls every method, recorded and refused, on an account
     with both kinds of directory sync due, two gatekeeper accounts stored and an alarm set: its
     write count, stored values, alarm and directory entry stay as they were, no subscriber to
     its store is told anything, and neither gatekeeper account is called. It ends by evicting
     the account's object with nothing queued and inspecting it as it wakes, a view opened and
     every method called: nothing has been written since the wake, and its stored values, alarm
     and directory entry are what they were before it.
  2. The wake case evicts an account that has a notification queued and no alarm, and on the
     wake, with no view opened, sees the notification delivered and the alarm armed, and every
     stored record outside notification delivery's own unchanged (the sessions, workspaces,
     connected accounts, profile and directory state among them).
- `connection-creator.test.ts`: the creator stamped at each creation path, and absent on an ambient
  capsule and on a resource whose turn has no record; and which member sessions the live-session
  counts include: none of the owner's, a collaborator's by its role.
- `worktree-reroot.test.ts`: `listPendingChanges()` over a worktree whose pin an agent step
  re-rooted: listed against the commit it was re-rooted at, an edit made since folded onto that
  commit's text, agreeing with what an accept would apply, read from stored objects alone, and a
  reverted re-root listed against the earlier pin.
- `git-cache.test.ts` and `git-cache-history.test.ts`: the local readers against the pulling ones
  (a symlink named without its target, which the pulling read names), and a history whose parent
  is not stored.
- `worktrees.test.ts`: a chat's content folded from stored objects alone, failing rather than
  pulling when a base is not stored.
- `user-directory.test.ts`, `user-directory-feed.test.ts` and `workspace-directory-feed.test.ts`: the
  directory and both feeds. The last includes a deletion that parks a sync on a real call to another
  Durable Object and checks that the deletion still completes.

Writes add these, in the same directory:

- `admin-access.test.ts` also covers the writes switch: off while unset, blank or `off`, on for
  `on` alone, and off for anything else, reported once and never with the value.
- `admin-writes.test.ts`: the arguments each action takes and refuses, the instant a rollback
  keeps, and that a rollback and the undoing of one alone need a super admin.
- `admin-write-apply.test.ts`: `applyAdminWrite()` on a real workspace. The refusals that write
  nothing, each action running its one operation, a stop that keeps the queued messages and reads
  as any stop, the record before the effect, a workspace deleted while its write runs, and an
  action log that gains no entry and tells its sessions of none. A rollback's order (the instant
  resolved, the hooks turned on since turned off, the owner's account recording it and each
  account told to forget, the restore asked for, the bookmark that undoes it kept, the
  restart), its bounds with the ten minutes' margin, one rollback at a time, every account
  waited for before a refusal, the generation its reset and its record carry, an undo by the
  kept bookmark and none by one the platform no longer keeps, the addresses of gadgets
  deleted since the instant written again, after any taking-out under way, every hook
  turned off for an instant before the
  last rollback, the hooks an undo's bookmark holds on left on, a restart whatever fails
  once the restore is taken, a hook left on when its times
  show it on at the instant, the hooks left off and the record withdrawn when it is
  refused, a queued write refused when it
  was asked for before the workspace was last restored, a super admin's alone and never the
  admin connection's, and a call sent mid-rollback that is delivered only after the restart,
  with the platform's calls replaced: a local runtime keeps no history, so no test restores a
  workspace. The grants a content read may run under: none from before the last rollback, one
  renewed since, none ended while the owner's account was asked, and none while it cannot say.
- `admin-grants.test.ts` also covers `adminGrantRenewedAt()`; `unread-state.test.ts`, an account
  that tracks a deleted chat afresh once it has forgotten the workspace's chats, forgets nothing
  past the rollback's deadline, commits nothing from a delivery in flight, takes no chat
  state sent before the reset and takes no open sent before it once it has dropped the
  listing, a workspace that sends no update a restore brought back and cuts one down to
  what was put in its chat since, and one that records a rollback of a workspace it owns alone,
  refuses a record that is late or of an earlier attempt, holds the record as pending until
  its restore is taken, and drops it when the rollback is refused, and a workspace's first
  instance after a rollback keeping when it started and writing its gadgets' addresses again;
  `durable-decision-resume.test.ts`, a turn stopped rather than resumed when it began before
  the workspace was rolled back, whenever its decision is made, a Retry that hands the agent
  the held calls nearest the end of the log, which no turn is given before, a turn that goes
  on when its decision is made after held calls were put under it, and the calls that started
  a stopped turn held with it; `agent-calls.test.ts`, a call
  to an agent made before a rollback that is held and starts no turn, alone or beside one
  made since, which runs under its own initiator's model; `fetch-authorization.test.ts`, an
  approved fetch that a held call does not end, and a fetcher minted before a rollback that is
  refused, through `FetchLoopback.fetch()` too, but for a trusted host;
  `overseer-hooks.test.ts`, an initiator
  refused a hook that has taken its hook's id; `handle-identity.test.ts`, a gadget's logs
  dropped by any instance but the one that loaded its worker, the identity an id is
  given, the handles to a gadget, a connection and an agent that are refused once the id is
  given out again, a handle with no identity that reaches only what has none, and a binding
  that opens only on what it was made for; and `worktree-replica.test.ts` the same of a replica
  handle.
- `admin-api-impl.test.ts` also covers `AdminApiImpl.writeWorkspace()`: the checks before anything
  is touched, what the workspace is handed, a missing workspace dropped from the directory, and
  the workspace started once a rollback is taken.
- `admin-audit.test.ts` also covers write records in the log's listing, filters and statistics,
  and the rebuild of a table that knows no write records, which keeps every row, kind and
  sequence number.

Grants and content reads add these, in the same directory:

- `admin-grants.test.ts`: the pure parts. The one liveness rule (live until its end and not at
  it, not once revoked, not with an end that is not a valid time, not at another level), what
  counts as a live account-wide answer, a fresh grant keeping an id and a bounded name of its
  giver and nothing else of a profile, and when an ended grant can be deleted.
- `admin-owner-grants.test.ts`: the three grant methods on a real workspace. Who may call them
  (the owner, a collaborator who can edit, neither one who only uses a gadget nor any where only
  the owner adds people), and who a grant then names;
  giving, renewing under the same id any number of times and ending; a grant given after an end
  taking a new id and the ended record's place; giving refused below `"content"` while ending and
  reading still work; an ended grant deleted after the retention; no admin audit record and
  nothing else of the workspace written; an approval's grant never read, changed or revealed; a
  workspace deleted meanwhile; and a grant given with a feedback report, the owner's or a
  collaborator's own, through its renewal, its end and its replacement.
- `admin-account-grant.test.ts`: the account-wide grant. One record, renewed under its id without
  a bound, replaced once ended; refused below `"content"` while ending still works; what a
  workspace is answered; no admin audit record; and its link to feedback reports, a failed link
  included.
- `admin-access.test.ts` also covers the cap's third level and what is not a level, the content
  refusal (`adminContentRefusal()`), `namedUser()`, the `...HoldsContent` predicates, and the
  feedback reports' floor.
- `admin-content-requests.test.ts`: the store of content access requests. A request and a denial
  recorded before they are stored; one pending request per workspace and the deployment-wide cap;
  the claim of an approval, once, by a super admin, their own request included, refused to any
  other admin, the requester included, while there are no super admins, and below `"content"`; the settling of the workspace's answer; and the sweep that expires,
  fails and forgets requests, recording nothing.
- `admin-write-apply.test.ts` also covers `grantAdminContent()`: the grant stored after its
  record, with no action log entry, event or notification, for a super admin approving their own
  request too, and a super admin's name matched whatever its case; an approver who is not a super
  admin, an admin no longer one,
  another owner, a request given twice and a level below `"content"` refused before any record;
  and `endAdminGrant()`, its record before the effect, and an owner's grant refused.
- `admin-api-impl.test.ts` also covers an open for content, refused and recorded below
  `"content"`; the content access methods: a request refused below `"content"` or for a workspace
  the directory does not list, nothing stored, the directory's title and owner stored, an
  approval that claims, has the workspace give the grant and settles it, a super admin's own
  request approved at once through that path and anyone else's left pending; `endWorkspaceGrant()`;
  and `listAdminAudit({ pending })` forwarding only the pending requests' ids, and asking the log
  nothing when none is pending.
- `admin-audit.test.ts` also covers grant records in the listing, and `requestIds` finding only
  those requests' `requestContentAccess` records, with the other filters and a cursor.
- `deployment-admins.test.ts`: how a name matches the `ADMINS` list, and `isSuperAdmin()`: a name
  `SUPER_ADMINS` lists only if `ADMINS` lists it too, regardless of case, and no one while the
  variable is unset, empty or not a list, which is logged.
- `git-cache.test.ts` also covers `readLocalFileAtCommit()`: text, a stream for a large file or
  one that is not text, a symlink and a submodule, and never a pull.

The feedback report suites are listed in [feedback-reports.md](feedback-reports.md#code-and-tests).

Integration suites, in `packages/integration-tests/__tests__/`:

- `workshop-admin-inspection.test.ts`: every admin method this surface adds refused to a non-admin;
  the directory; an inspection recorded apart from the workspace and absent from the owner's
  `listActions()` and `subscribeToActions()`; what the view withholds of what the owner reads, and
  inspection turned off; attachments, commits and a draft's paths listed without their content; a
  view being a metadata view unless content is asked for, an option or a level that is not one
  rejected, and the five content reads refused and recorded on a metadata view; every call
  recorded end to end; the creator of a connection made through `newGatekeeper()`, and none on an
  ambient one; who holds an observer record, with what was verified for each; a deleted id refused
  without being written; an audit write failure, where a call returns nothing; expiry; and long
  text end to end.
- `workshop-admin-user-view.test.ts`: `inspectUser()` reachable by a deployment admin alone, and
  the account's `openForAdmin()` by no capability a user holds; a user that does not exist refused
  with no account created, no directory entry and no record; every call into an account recorded
  with kind `"user"`, and what the view withholds of what the user reads; no level above
  `"metadata"` to ask for or to set; a live view turned off and on with the deployment's level,
  with what that refuses recorded; an audit write failure, where a call returns nothing and
  writes nothing; and an inspection that writes nothing to the account: the open, every method
  and the refusals each sit between two reads of the account's `total_changes()`, which must be
  equal, and the user then sees what they saw before.
- `workshop-admin-audit.test.ts`: every setting change recorded before it takes effect, sessions,
  filters, stats across two admins, and a refused change when its record cannot be written.
- `workshop-admin-bounds.test.ts`: the bounds' defaults, and a redeploy that tightens them (an
  invalid cap failing closed) and demotes an admin. The redeploy ends every session, the demoted
  admin's view among them, so the per-call re-check that stops a live view once its admin is demoted
  is covered by `admin-workspace-view.test.ts`. It also covers writes refused, recording nothing,
  while `ADMIN_WORKSPACE_WRITES` is unset and after a redeploy that sets it to `true`, and
  Content chosen only once a redeploy raises the cap to it.
- `workshop-admin-grants.test.ts`: grants and content reads end to end. Only a workspace's owner
  giving, renewing, reading and ending its grant, none of it in the audit log; one grant, with a
  bounded name, kept for an owner with a very long name who gives it often; content read only
  through a view opened for it, under a live grant, each read recorded with the grant's id; a
  mixed method answering as metadata without a grant and with content under one; the
  account-wide grant, never copied into a workspace, and reads under it stopping within a
  minute of its revocation; a chat
  page with no inline image and the image's bytes as a stream; a grant given by a super admin's
  approval of another admin's request, which only an admin ends; a request denied, withdrawn and
  refused below level content; an approved and a denied request listed by `pending` only while
  they wait; an owner shown nothing of an approval's grant; and, after a
  redeploy removes an admin, the grants approvals gave still read under, whichever part the
  removed admin took, and no new request approved, which leaves the owner's grant.
- `workshop-admin-super-admins.test.ts`: super admins end to end. A super admin's own request
  approved at once, read under, and recorded as a request and an approval; another admin's
  request left pending, refused to every admin who is not a super admin and approved by one; and
  every request refused below level content.
- `workshop-admin-writes.test.ts`: writes end to end. A write refused to a non-admin, whose
  capabilities run none; a write recorded once, before the effect, with nothing entered in the
  workspace's action log; a stopped turn that reads as any stop; a failed write's record kept;
  nothing changing when the record cannot be written; every action as its operation,
  and anything else refused; a workspace that is gone; and every write refused once a redeploy
  leaves `ADMIN_WORKSPACE_WRITES` unset.
- `admin-gatekeeper.test.ts` and `admin-gatekeeper-actions.test.ts`: the admin connection end to
  end, its reads and its write, as [Through an agent](#through-an-agent) describes it
  ([integration-testing.md](integration-testing.md#the-admin-connection)).

The integration suite reaches Durable Object storage directly (see
[integration-testing.md](integration-testing.md#reaching-a-durable-objects-storage-from-a-test)): it
faults the deployment-wide log with a trigger on `admin_audit`, shows that an inspected deleted
id stays unwritten by listing its `sqlite_master`, and shows that a call into an account wrote
nothing by reading the account's `total_changes()` before and after it.

Frontend suites, in `packages/workshop-frontend/src/`:

- The suites beside the Audit tab cover the write and grant kinds, their filters and their records'
  details, and, for content, the badge for what a call exposed, its filter, the count of content
  reads, the grant and the refusal a record carries, and the access setting's Content option under
  each cap.
- `features/admin-audit/AdminAuditPanel.test.tsx` and `auditFilter.test.ts`: the Pending filter in
  the URL and the query, offered only at Content or while set, the badge on pending requests'
  records alone, Approve for a super admin alone, on any request, Deny on another admin's
  request, Withdraw on one's own, Deny alone below Content, a refusal's and a failed approval's message, the log loading again with the
  decided row kept and focused, an open request's row kept by its request, the log shown before the
  requests are listed, which waits for the page, a failed listing said with Retry when the page
  holds requests and not otherwise, Retry keeping focus while it lists them again, and the count of
  content reads leaving the Pending filter.

The CLI's suites, in `packages/api-cli/`, pin the `cf-os api` commands for grants, content reads
and feedback reports, and `--out <file>` saving the byte stream a result holds inside it.
