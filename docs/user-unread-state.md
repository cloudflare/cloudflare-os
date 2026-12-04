# User-owned unread state

The workspace owns the timeline and message ordering. Each User DO owns its user's private read
horizons, unread counts and outbound alert queue. No read receipts are exposed to other users. See [the UI consumers](user-unread-ui.md)
for inbox, viewport and native bridge behavior.

For newly created chats, notifications default to off until each user sends their first message
or slash command, whether the chat was created normally or by an agent. Existing chats stay
subscribed by default; there is no history scan or backfill migration. Each user can change this
with the thread menu's **Enable notifications**, **Mute notifications**, or **Unmute notifications**
controls. The User DO stores the explicit
override on its private read cursor; participation never overrides that choice. Human messages
carry a durable participation signal through the source's existing dirty journal, including when a
batch coalesces a user's message with a later agent response or retries after eviction. The User DO
latches participation independently of the workspace's fanout enrollment list.

For new chats, the workspace's existing `notificationParticipants` list is permanent fanout
enrollment: first opening, participating in, or explicitly setting a chat preference adds the user.
A normal chat's creator is enrolled by their first message; agent-spawned chats start with nobody
enrolled. Opening the workspace or receiving an approval does not enroll the user. Ordinary updates only
reach enrolled users; muting never removes them. First enrollment queues a snapshot through the
existing dirty journal, retaining numbered unread history without replaying earlier alerts.
Opening alone leaves notifications off. Only new chats initialize this list; an absent list keeps
legacy workspace-wide fanout and the subscribed default, without a migration.

Approval requests bypass the default-off state so an unattended agent can ask for help, without
enrolling or subscribing the user or adding the chat to the unread inbox or badge totals. The
workspace allows the targeted approval packet through even for an untouched chat. An explicit chat mute
suppresses approval alerts too. Before participation, the thread menu offers **Enable notifications**
and **Mute notifications**, so silencing approvals takes one action. An explicitly muted chat offers
**Unmute notifications**. The private read state reports the explicit override separately from the
effective preference. Approval alerts use the ordinary durable outbox and local retries;
read commands and collaborator reopens leave their delivery state alone.

Muting clears queued alerts and excludes the chat from badge rollups and the unread inbox,
without advancing its read horizon or clearing its unread count. Muted chats keep their catch-up
divider, ordinary reading receipts and explicit read/unread actions. Unmuting restores the inbox
entry and badges for still-unread activity. Changing the preference consumes known alert positions,
so enabling only alerts about future activity while preserving unread history.

```mermaid
flowchart LR
  Message[New timeline record] --> Workspace[Workspace DO]
  Workspace --> Timeline[(Timeline + visible position)]
  Workspace --> Dirty[(dirtyChats + first pending positions)]
  Dirty -->|authorized fanout: visible head + eligible alerts| User[User DO]
  User -->|one synchronous transaction before ACK| Counts[(Read cursor + absolute count)]
  User -->|same transaction| Outbox[(notificationOutbox)]
  Counts --> Badges[Subscribers + native badge replacement]
  Outbox -->|thread mutex; existing alarm retries| Delivery[Browser / push delivery]
  Delivery -->|success or policy skip| Delete[Delete queued alert + save delivery receipt]
```

## Visible positions, not timeline scans

Raw `sequence` still identifies every timeline record, including tools and reasoning. Every newly
written record also stores `visibleThroughSequence`: the number of visible messages through that
record. Only nonempty text or attachments count; generated slash-command expansions do not.
Non-visible records carry the current prefix without incrementing it. Existing record updates
preserve their prefix. Visible messages are append-only; deletion removes the whole thread and
its counts rather than renumbering history. The one exception is a rollback of the chat (see
"Removal" in [observers](observers.md)), which removes an agent step and everything after it:
the workspace sets the visible counter and the latest-visible pointer back to the last record
that remains, so later messages number on from there, and raises the chat's `historyRevision`.
Every fanout packet and read command carries that revision. A User DO ignores a packet from an
earlier revision than its cursor holds, and on the first one from a later revision it takes
the packet's head and visible total in place of its own, lowers the visible read position to
that total, and drops queued alerts for the removed messages. Without the revision, the lowered
total would lose to the monotonic one and later messages would count as already read.

The workspace extends its existing `nextChatSequences` row with the visible counter, first
tracked raw position and latest visible message's raw position. That last pointer lets fanout read
the latest preview/time by key without scanning past internal activity. The counter, stamped record and dirty marker commit synchronously through
the typed-storage write transaction. Raw sequence allocation preserves the visible counter.
Fanout carries an absolute visible head, so duplicate/older deliveries never increment counts.

There is **no unread-history backfill**, workspace enumeration or rollout-time recipient RPC. Old
records remain unnumbered and are treated as already read. If the first delivered visible message
is 4, the User DO initializes its read-visible horizon to 3. For a coalesced first batch 4..6,
the source's durable dirty row retains 4 and the resulting unread count is 3. Metadata-only updates
do not initialize missing cursors. Chat metadata separately reports whether the source requires
participation for notifications, so an empty chat can offer **Enable notifications** before its
first result without creating a read horizon. Legacy chats omit that flag and retain their
subscribed default. An explicit “mark unread” in unnumbered history counts only
newly numbered messages, not that history.

## User storage and local reads

Each `chatReadCursors` row contains:

- `workspaceId`, `chatId`
- `readThroughSequence`: inclusive raw UI horizon, -1 means before the timeline
- `readThroughVisibleSequence`: corresponding dense visible horizon, initialized immediately before the first delivered visible position
- `latestVisibleSequence`: latest accepted visible head, monotonic
- `unreadCount`: `latestVisibleSequence - readThroughVisibleSequence`
- `notificationsEnabled`: optional explicit per-user override
- `hasParticipated`: participation default for new chats; absent on existing chats, which stay subscribed
- `notifiedThroughSequence`: completed-alert deduplication receipt, in raw coordinates
- `notifiedEventIds`: completed alert UUIDs at that position; absent when admission skips the whole position
- `head`: copied thread title, latest visible raw position, bounded one-line preview and activity time,
  whether its agent is working, and what it waits on (an approval of its own action, or, with the
  agent stopped, a connection or web-fetch request), for the `"recent"` scope
- `headUpdatedAt`: the later of the workspace metadata's monotonic `lastActive` and the chat's
  `headStateAt` (stamped on its sequence counter, always past `lastActive`, whenever its working
  or waiting state changes), ordering heads at the same message position. What the chat waits on
  is recorded on that counter when its state changes, so sending a head reads no history
- `historyRevision`: the workspace's count of rollbacks of the chat as of the latest update applied; absent for none
- `deleted`, only on a deleted thread's tombstone

`notificationOutbox` contains the accepted alerts themselves: stable UUID, kind, bounded chat
title, workspace/thread IDs and raw sequence. It is keyed by workspace, chat, raw sequence and UUID,
so two independent alerts at the same timeline position remain separate work items.
The queue is the work record: there is no User DO notification dirty bit, history-fetch cursor,
denial flag, new timer or notification backfill process.

Counts and queue headers hydrate from local storage once per User DO lifetime. Snapshot reads
and subscriptions use that memory, never list threads on other DOs, and never write read rows.
The existing source fanout carries inbox metadata with the count; title changes already dirty the
same thread and use the same retry path, as do an agent starting or stopping, an action of the
chat's becoming pending or no longer pending, a request's pending state changing, a decision
boundary, and a decision that leaves the agent stopped. Metadata-only updates don't initialize a missing cursor or
change read horizons, including on preference-only rows whose read tracking has not started.
A user once asked for a decision in a chat (recorded on its sequence counter as the
`permissionRequested` event is written) keeps receiving the head when its working or waiting state
changes, though not enrolled, without its messages, so a head that stops waiting on them reaches them.
Such an update (`statusOnly`) carries only that state and the title, which the User DO puts on the
latest message it holds of the chat: its head and both read positions stay those of one message.
Preference changes accept only the source default and alert receipt, leaving the read positions,
count and paired inbox head to ordinary fanout. Queries and updates label preference-only and
approval-only rows `readStatePending`; the timeline waits for enrollment catch-up before
acknowledging the viewport. The cursor persists whether it has received enrolled fanout, so a
one-off approval followed by Mark all read cannot make stale state ready for automatic receipts.
An enrolled snapshot or an explicit read command clears this flag, even if no counts changed;
later one-off retries cannot restore it. Legacy cursors remain ready without a migration.
The existing admission callback can repair metadata
skipped during denied admission, using `headUpdatedAt` to reject older captured heads without a source read.
Every live tracked cursor stores a head and both visible positions, supplied by message fanout,
first admission or an open-session read command. Tombstones and preference-only rows may omit a
head. Bulk actions rely on this invariant; there is no metadata lookup fallback.

Three targeted local queries avoid transferring the full thread state for every consumer:

- `getUnreadThreads()` returns unread rows with notifications enabled, including display metadata, newest first.
- `getWorkspaceUnreadState(workspaceId)` returns local thread horizons/counts and notification
  preferences for that workspace, including read rows, to merge into its ordinary thread list.
  Missing rows contribute zero; preference-only and approval-only rows report `readStatePending` until catch-up.
- `getUnreadSummary()` returns badge totals and nonzero per-workspace rollups, excluding muted chats
  and without thread rows. Per-chat queries still return actual unread counts for muted chats.

All three use hydrated local rows, write nothing, and query no other DO.
`subscribeToUnreadState(scope, subscriber)` requires an explicit scope: `"summary"` sends no
thread rows, `"unread"` sends only unread rows with notifications enabled, and `{workspaceId}` sends read/unread statuses only
for that workspace. Every scope includes global and per-workspace badge rollups. In-scope changes
send one thread delta (null removes a read or muted inbox row); out-of-scope changes send only rollups.
Each delta carries just the changed workspace's rollup and global totals, not every workspace.
Bulk replacements and reconnects retain the same scope, never the full historical thread list.
The web app uses one subscription, switching its scope with the active view. The inbox refreshes
its targeted local query on those updates, including title-only updates. Ordinary workspace thread lists retain their existing open-session query path.
Native badge replacement uses the existing
versioned `notificationBadge` scalar outbox; its version is not a read-state/source version.

## Handoff, retries and eviction

1. The workspace commits the new record, visible counter and `dirtyChats` marker. Its existing
   shared alarm is armed before async dispatch. The marker retains the earliest pending raw event
   and first visible position, including through coalescing and resets.
2. The workspace reads inbox metadata and pending eligibility records once per batch and checks current build
   membership plus observer admission locally: a collaborator behind on what the batch may reflect
   is verified first, in one catch-up check, never once per message (see "Background reads" in
   docs/observers.md §10). A failed check makes them a failed recipient, retried. It
   sends authorized packets to enrolled owners and collaborators (plus targeted approval recipients)
   in parallel; legacy chats retain workspace-wide fanout. Independent threads also fan out in
   parallel. Each User DO handoff has a two-second limit. It does not enroll observers.
3. A listed User DO synchronously commits the absolute head/count and any new queued alerts in
   one transaction. Queue insertion is deduplicated by event UUID and the completed-delivery
   receipt. It arms the existing alarm before ACK. Slow browser/provider delivery does not hold
   up that ACK or later count updates.
4. If everyone ACKs or is intentionally skipped, the workspace clears the marker without writing
   recipient bookkeeping. Otherwise it writes only `failedRecipients` on that same row, also used
   for initial enrollment snapshots. Each entry
   keeps its earliest pending raw/visible positions; `retryOnly` means no new broadcast remains.
   Subsequent attempts target only those failures, rechecking current admission. An unchanged
   repeated failure needs no row rewrite. New mutations still broadcast to enrolled users, retaining
   older work only for failed recipients. Mutations during an await become the next broadcast,
   without being erased by the older pass's checkpoint or delayed by its retry backoff.
5. The User DO drains each chat's local queue under its existing per-thread mutex. A failed
   attempt stores only its failed subscription IDs on that queue item; later events still run.
   Arrivals attempt fresh events, while alarm/restart recovery retries failed destinations without
   re-offering them to browsers or successful devices. Completion, intentional skip or expiry
   atomically deletes the item and advances `notifiedThroughSequence` plus the UUIDs completed at
   that position. Older failed items remain queued even when a later event advances the receipt.

If a caught-up user receives exactly their own next visible message, the User DO advances both
read horizons with the head and keeps the count zero. When already behind, or when a batch spans
multiple new messages, ordinary subtraction applies: there is no provenance scan across a gap.

Each queued alert has a fixed ten-minute expiry recorded at first acceptance. Replays and DO
resets preserve that deadline. Failed delivery uses the existing 30-second alarm retry; each
attempt is bounded to 15 seconds or the remaining lifetime, including browser acknowledgement
and push. Expiry intentionally drops the alert, logs `notification.delivery.expired` without
notification contents, and advances the same delivery receipt so the source cannot replay it.
Later queued alerts proceed independently of earlier failures. Counts and read horizons are
unaffected by delivery expiry.

Count arithmetic needs no source RPC. Notification delivery/recovery also performs **no workspace
read**. The sole queued payload is sufficient to retry after eviction. A new DO lifetime reloads
queue headers, preserves an existing alarm and resumes pending delivery; unrelated activity must
not postpone an outstanding retry deadline. In-memory promises/locks only serialize live work.

The completed-delivery receipt is retained solely for source retry deduplication: once a delivered
item is deleted, the queue alone cannot distinguish a lost source ACK from a brand-new alert.
It is not used to fetch notification history. Source eligibility records keep the original UUID
so recovery of the same agent outcome does not manufacture another notification.

This is not exactly-once OS alert delivery. A reset/lost provider ACK can retry the same stable
UUID after the provider effect but before local checkpoint. The central service's existing
reservation/deduplication policy governs that ambiguity.

Source fanout also remains at least once: a crash before recording failures/clearing the marker
can replay that batch to recipients that already ACKed (or were denied). This is the accepted
optimization boundary: there are no pre-dispatch/per-success recipient writes. Recipient counts,
queue keys and completed-delivery receipts deduplicate repeated accepted updates. Once a pass
checkpoints, ACKed/denied recipients are absent from its retry list, including across eviction.

## Explicit read commands

The UI retains raw timeline coordinates. Individual read/unread commands are methods on the
already-authorized `Overseer` session. The Workspace DO translates the boundary with one local
reverse indexed seek (`end`, `reverse: true`, `limit: 1`), then sends the paired raw/visible
horizon, latest visible position and head to `UserDurableObject.applyReadHorizon`. A future raw
position is rejected; a non-visible record or gap maps to its preceding visible prefix. Omitting
the boundary uses the latest visible message, so thread menus need no metadata fetch.
Use-only sessions deny these commands. No separate caller-supplied identity authorization path exists.

The User DO applies this packet synchronously using only local rows, without waiting for
notification delivery. It preserves newer heads and own-message read advances received before the packet is processed,
unless the command explicitly rewinds. It commits changed horizons/counts and publishes updates;
identical state causes no write. Read commands never deliver queued alerts, so a delivery failure
cannot reject a successfully committed read. They leave existing notification receipts and queued alerts
unchanged. Alert delivery retains its own mutexed processing.

`AuthenticatedApi.markWorkspaceRead(workspaceId)` and `markAllRead()` operate entirely in the
User DO. They advance each tracked unread row to its locally received head and visible position,
without waking a workspace or fetching its newer tail. Messages arriving afterward remain unread.
These bulk commands leave notification receipts and queued alerts unchanged.

There are no read receipt tokens or versions. In-workspace commands use the ordinary session
failure/reopen behavior; local bulk commands retain the API's existing one-time reset retry.
Processing order, including retries, determines the result of conflicting actions. There is no
new operation journal, lifecycle or retry protocol.

**Acceptance criterion:** no unread-related User DO operation accesses a Workspace DO. Message
processing, notification recovery, queries, subscriptions and bulk commands are local; individual
read commands enter through an open workspace and push their translated result to the User DO.
The removed `getChatHeads`, `getChatHeadsForUser`, `getChatReadPositionForUser` and authenticated
raw-receipt command APIs must not be reintroduced as fallback paths.

## Authorization and lifecycle

The **Workspace DO** decides whether it may fan out to a user. Confirmed admission denial skips
those alerts; it is not work parked on the User DO and does not create polling. A later authorized
sequence (or the existing authorized-open callback) catches established unread counts up. A new
batch does not fetch skipped alerts. Badge reads use last-known local access, not renewed admission checks.

After a pass checkpoints, denied recipients are not retained for retry; another user's failure
cannot revisit them after re-authorization. The exception is the accepted source-reset window
before that checkpoint described above. No separate skip receipt or per-user denial flag is stored.

A denial found by a background check (see "Background reads" in docs/observers.md §10) clears
nothing that was handed over before it, which was verified when sent. The workspace listing's
`chatAccess` part tells the User DO an open is required, naming each connection whose account
choice is denied, missing, or not yet verified by a workspace open (as every choice is right after
the version-8 upgrade); the User DO shows it as `WorkspaceMetadata.chatAccessRequired` and
marks the listing `chatSeedPending`. Cursors, unread counts and queued alerts stay as they were,
and nothing new reaches them until the next open that admits them, which merges current heads
into the chats they track and seeds the chats begun meanwhile as a first admission would; the
admission's write of the choice sends the part again, empty, which clears the flag. Alerts
withheld meanwhile are not sent later.

Once accepted, a queued alert is authorized durable delivery intent and retries locally. Existing
revocation, downgrade, dismissal and workspace-removal callbacks clear the listing's cursors and
queued alerts. Revocation updates are journaled on the source before restarting live sessions;
the existing alarm retries failed callbacks in parallel with the same two-second handoff limit.
Each retry checks current membership, so restored build access supersedes an obsolete removal.
Listing lifetime identity fences in-flight read/delivery responses after removal and readmission.
Removal aborts in-flight push requests and prevents browser-to-push fallback. Already dispatched
browser/provider effects cannot be recalled.

Thread deletion clears its count and queued alerts but retains a small `deleted` marker in its
cursor row. Thread IDs are never reused, so even after eviction a delayed pre-deletion packet
cannot recreate work. Workspace deletion immediately marks the source inaccessible, journals all
removal callbacks and sends them in parallel. Failed recipients remain on that same retry list;
storage is retained until every callback ACKs, then physically wiped. A reset after the last ACK
still resumes that wipe. No recipient fetches the source during removal.

Successful first workspace admission seeds captured legacy or already-enrolled chat tails as read;
it does not create private state for untouched new chats. Ordinary reopen does not
initialize missing or preference-only cursors or consume pending new-thread arrivals. Initial join
remains the existing best-effort flow: events racing the registration callback need not be covered. Once
registration completes, enrolled events follow the durable handoff above. First chat opening uses
the existing `viewChat` call and dirty journal for catch-up, without a new RPC or background admission lifecycle.

## Consumers and verification

Notification policy remains task completion and permission requests, not an alert for every
visible message. Workspace mutes still suppress completion alerts only; explicit chat mutes suppress
all alerts and badges. Before first participation, permission requests still alert without enabling
completion alerts, inbox entries or badges. Browser acknowledgement and native fallback are unchanged; see
[notifications](notifications.md). Native/push badge consumers are added by the
[stacked consumer PR](https://github.com/cloudflare/cloudflare-os/pull/842).
Legacy spawned chats retain their existing suppression of callback completion alerts; new spawned
chats record those outcomes so participants can opt in. Permission requests still alert in both.

`packages/workshop-backend/__tests__/unread-state.test.ts` covers dense positions, no historical
backfill, local hydration/no-op reads, read/arrival races, deltas, real source and User DO resets,
lost ACKs on both handoffs, stalled delivery, ordered outbox checkpointing, denied admission,
failure-only retries across eviction, common-path write counts, concurrent broadcasts,
revocation and durable deletion tombstones. `notifications.test.ts` covers service signing,
notification policy and device subscription replacement. The real WebSocket API, devices, collaborators,
partial reads and deletion are covered by
`packages/integration-tests/__tests__/workshop-unread.test.ts`.
