# Plan: Memory

## Summary

Memory is a short private list of facts about one person. The agent adds to it, the person
approves, and the Workshop loads the list into that person's own chats. The list crosses
workspaces because a conversation is almost always its own workspace: on the beta deployment, in
the 28 days to 24 Nov 2026, 40,851 of 44,912 new workspaces with a chat had exactly one chat, and
the median person chatted in 6 workspaces.

Memory lives in the Context gatekeeper as a collection outside both library indexes. The kernel
gains one rule and one mechanism:

- **The rule.** A read or an action a gatekeeper marks `ownerPrivate` is allowed only for a chat
  a person started, on a turn a person started, in a workspace nobody else can open. An allowed
  read marks the chat. After that, nobody gets `build` access until the owner discloses.
- **The mechanism.** An always-available gatekeeper may keep an agent memory. The Workshop reads
  it for an eligible chat and records what it gave the model as a chat message, so no earlier
  request byte changes.

One PR. The commits follow the sections under [Implementation](#implementation), so
`workshop-shared` and `workshop-backend` can be read apart from the gatekeeper and the UI.

## Background

Every `path:line` below is at `3d8a506ca`.

- **Observations.** `OverseerImpl.authorizeObservation` (overseer.ts:6986) runs
  `excludeObservers`, then the observer ledger, then one synchronous commit that latches
  `containsRestrictedData` and `ownerInvitesOnly` and writes the audit record in one transaction
  (:7014). Both latches are one-way singletons. A refused observation leaves no trace.
- **Callers.** `GatekeeperCaller` (overseer-storage.ts:460) is `agent` (with `chatId`), `gadget`,
  `user` (slash commands and a person's own session) or `hook`. An agent run has the same caller
  as a person's chat; the chat tells them apart (`isAgentRun(meta)`, api.ts:5993, and
  `chatContext.spawnerConfig`). A turn a gadget callback started has
  `ActiveAgentRecord.callbackInitiated` (overseer-storage.ts:896), which survives a reset.
- **Sharing.** `SharingManager` (sharing.ts:182) takes the `ownerInvitesOnly` flag as a hook and
  checks it after each grant's last await, right before the write (:187). A `"workspace"` grant
  is `build`; a gadget grant is `use`. `computeEffectiveAccess()` (:702) is the live set of
  collaborators, and `listShareLinkRecords()` (:615) the live links. A `use` collaborator gets no
  action history (overseer.ts:15638).
- **Removal drops checks.** `removeGatekeeper` (overseer.ts:6792) deletes the connection record,
  and admission then ignores what was read through it (docs/observers.md §10, edge case 8). A
  mark that must outlive the connection cannot be a recorded `subresources` requirement.
- **Approval.** `autoApprovalRule` (auto-approval.ts:30) is the one authority on applying an
  action with no person: the author's `autoApprovable`, a workspace rule for the action's kind,
  and no restricted latch. Any `build` member can set a rule (overseer.ts:14529) or approve
  (:14340). `applyPendingAction` (:6559) is the one place an action becomes approved.
- **Always-available resources.** An account singleton reaches every chat of its owner's
  workspaces as an ambient gatekeeper record (`ensureAmbientCapsules`, overseer.ts:9770).
  `prepareChatBindings` loads its catalog on every pass (:10246). The system prompt lists the
  catalog when the chat starts. A later change is a `catalogChange` chat message, written as the
  newest record and replayed as an `observeUserChanges` pair, "so every earlier request stays a
  prefix of this one" (agent.ts:4870). The row stores the resource as it is now; replay renders
  what changed since the row before it.
- **Compaction.** It triggers at 85% of the input budget and keeps a tail of at most 20,000
  tokens or 30% of the budget (agent-compaction.ts:18). Rows before `compactedTo` stay stored
  (overseer.ts:9215), but the model cannot read them.
- **Context gatekeeper.** A session resolves a collection only through the two indexes in
  `UserLibraryDurableObject` (library-read.ts:90), so a collection in neither is unreachable by
  `search`, `list` and `read`. The gatekeeper submits no action today
  (library-gatekeeper.ts:368). Documents carry no revision. `ContextAccount.revoke()` (:180)
  visits only the ids `beginDisconnect()` returns, and the kernel drops the account even when
  `revoke()` fails (user.ts:2984).
- **Admin access.** The metadata level keeps action and observation titles and withholds their
  descriptions and fields, and all chat content (docs/admin-access.md). Workspace and chat
  titles reach the deployment directory.

## Decisions

Each one names what it rejects.

1. **Memory is a guarded collection in the Context gatekeeper**, not a list in the kernel. It
   reuses the collection store, the account lifecycle and the management app.
2. **The boundary is a kernel flag, `ownerPrivate`**, not `containsRestrictedData` and not
   `subresources`. Restricted mode would put every workspace that loads Memory behind manual
   approval and a web-fetch allowlist. A `subresources` requirement stops being checked when the
   Context connection is removed, and it cannot express a disclosure.
3. **The mark is durable and belongs to the workspace.** One latch on the workspace gates
   sharing; a field on the chat says which chats hold the data. Nothing clears either. Deleting a
   chat does not lift the rule, because `deleteChat` (overseer.ts:15066) keeps the action log,
   and a save's record shows the text it replaced.
4. **`build` sharing has a disclosure route**, not a flat refusal. Almost every workspace of a
   person with Memory will hold a marked chat. The owner is told what a builder will be able to
   read (the marked chats, and the Memory actions in the activity log, including those of deleted
   chats), discloses, and the grant then passes. A new owner-private read after a disclosure
   sets the latch again.
5. **`use` sharing is allowed with a notice.** A `use` collaborator sees gadgets, not chats or
   the action history. The Share dialog says gadgets can hold text the agent copied.
6. **A chat keeps what it loaded.** While a workspace is shared, on a callback turn, and after
   Memory is turned off, a chat gets no new read and cannot save. The rows it already holds still
   replay, so a callback turn in a marked chat sees the list that chat loaded. Hiding those rows
   on some turns would rewrite request bytes and would not hide what the assistant already
   repeated. Spawned agents, gadgets and hooks never read or write Memory.
7. **The list is a chat message**, not system prompt text. The owner can see in the chat what the
   model was given, a disclosure shows a collaborator exactly that, and the system prompt stays
   the same for the whole chat.
8. **A rule for an always-available connection is its owner's, kept with the account**, not a
   workspace rule. An ambient gatekeeper is the same account in every workspace of its owner, so
   a rule the owner sets for one of its action kinds applies in all of them, and only the owner
   can set it. No ambient gatekeeper submits an action today, so no stored rule changes meaning.
   The deployment admin can suspend these rules. The Workshop resolves the rule when it applies
   the action, so a queued save follows the setting of that moment. Only the owner can approve an
   `ownerPrivate` action. The default is to ask.
9. **Saving has no dedicated tool.** `remember` and `forget` are session methods the agent calls
   from `executeCode`, like every other gatekeeper call.
10. **No search over Memory.** The whole list loads. The three limits (500 characters an entry,
    8,000 in total, 100 entries) are starting values and are unmeasured.
11. **Automatic capture reads only the person's own messages** and proposes through the same
    save path. It never removes. The quote it carries is provenance and authorizes nothing. It is
    billed and routed as the turn is.
12. **Earlier messages become files in a commit**, not a new tool and not a worktree. Compaction
    writes the rows it hides as a git commit and names it on the checkpoint. `grep` and
    `readFile` resolve one reserved binding name to that commit, so it is read-only by
    construction and has no record, pin or merge. This part does not depend on Memory.

## Design

### The `ownerPrivate` rule (`workshop-shared/src/gatekeeper.ts`, `overseer.ts`)

`ObservationDescription.ownerPrivate` and `ActionDescription.ownerPrivate`, both optional
booleans.

One predicate decides both. It passes only if all of these hold:

- the caller is `agent`, or `user` (a slash command the person typed);
- the caller's chat, when it has one, is not an agent run and has no `spawnerConfig`;
- for an `agent` caller, the chat's running turn is not `callbackInitiated`, and a session the
  agent's code opened acts only while that code runs;
- `SharingManager.isShared()` is false (no collaborator with effective access, no live share
  link) and no other person has a session open.

An observation also needs a chat to mark, so a `user` caller with no `chatId` is refused a read
and allowed an action.

`authorizeObservation` evaluates the predicate once before the ledger, to get the sharing manager,
and again inside the synchronous commit. The commit sets `chatMeta.holdsOwnerPrivateData` and the
workspace latch in the same transaction as the audit record. `submitAction` evaluates it before it
spends an action id. Submitting does not mark.

A refusal is one plain `Error`, the same text for a read and an action, and it writes nothing.

### Sharing (`sharing.ts`, `overseer.ts`, `api.ts`, `ShareModal.tsx`)

- Storage: `ownerPrivateData: singleton<"held" | "disclosed" | undefined>`.
- `held` is set by a marked chat. `Overseer.discloseOwnerPrivateData()` (owner only) moves `held`
  to `disclosed`. A later mark moves it back to `held`; that needs an unshared workspace, so no
  `build` collaborator exists then.
- `SharingManager` takes a second hook beside `ownerInvitesOnly`. `addCollaborator` and
  `createShareLink` check it right before their writes. Redeeming a link and copying one need no
  check: the state becomes `held` only while no link is live, and no link that gives `build` is
  created until the owner discloses.
- `WorkspaceMetadata.ownerPrivateData` carries the state, from both `getMetadata` and
  `subscribeToMetadata`. `AiChatMetadata.holdsOwnerPrivateData` reaches clients as stored.
- `ShareModal`: when the state is `held` and the grant is `build`, the dialog names the marked
  chats, says the activity log's Memory actions are included, and asks the owner to disclose.
  It then makes the grant. For a `use` grant it shows the notice of decision 5.

### Approval (`auto-approval.ts`, `overseer.ts`, `user.ts`, `admin-config.ts`)

- `autoApprovalRule` reads a workspace rule only for a connection that is not ambient.
- For an ambient connection the rule is on the owner's connected account
  (`ConnectedAccountRecord.autoApprovedActionKinds`), read from the owner's user DO. It applies
  only if the admin has not suspended account rules (`AdminConfig.accountAutoApproval`, read
  from the `AdminSettings` object as `committedAdminConfig()` does, not from the KV mirror) and
  the workspace holds no restricted data. `submitAction` and `AutoApprovalDrainer` both use this
  one resolver, and the drainer re-reads the action after the await as it does today. An applied
  action is attributed to the owner.
- `setAutoApprovedActionKind`, `removeAutoApprovedActionKind`, `listAutoApprovedActionKinds` and
  `listPreApprovableActions` keep their signatures. For an ambient connection they read and write
  the account's rules, and only the owner may write. The existing approval card and the Activity
  panel therefore work unchanged.
- `approveAction` refuses an `ownerPrivate` action unless the caller is the owner.

### Memory in the chat (`gatekeeper.ts`, `api.ts`, `agent.ts`, `overseer.ts`)

- `AgentCatalog.memoryRevision`: present when the gatekeeper keeps a memory that is on. It names
  the memory's state, changes with every change, and never repeats. It is not private and the
  agent never sees it.
- `Gatekeeper.readAgentMemory()` returns `{revision, entries, instructions}`. The Workshop calls
  it only for an ambient connection, only for a chat that passes the predicate, and only when the
  catalog's revision differs from the newest `memory` row the request replays (or there is none).
  The common pass costs no new RPC.
- One new chat message kind, `memory`: the binding name, the revision, the instructions and the
  whole list as it is now. With Memory off a chat gets no row: it keeps what it was given.
- The agent writes the row where it writes `catalogChange` (agent.ts:4870). The Overseer appends
  it in one synchronous span that runs the predicate again and, when the list is not empty, marks
  the chat and the workspace. A list that is empty marks nothing.
- Replay renders a `memory` row as an `observeUserChanges` pair. The first row a request replays
  renders the whole list: a header (the binding, how full the memory is, the instructions) and
  one line per entry with its key and date, sorted by date then key. A later row renders what
  changed since the row before it: entries added or changed, and keys removed.
- After compaction the first request holds the whole current list: either a row in the kept tail,
  rendered whole, or a new row.
- A failed read is logged and writes nothing; the next pass tries again.
- The summarizer's input leaves `memory` rows out. On the Anthropic native path the prefix must
  be sent as it is, so there the summary prompt asks for Memory entries to be left out, and a
  summary can still restate one.
- The chat timeline shows a `memory` row as one line that opens to the list.
- The Workshop bounds what `readAgentMemory()` returns with `AGENT_MEMORY_MAX_*`, which the
  Context gatekeeper uses as its limits.

### The guarded collection (`packages/gatekeeper-context`)

- `UserLibraryDurableObject` keeps Memory's state for the account: on or off, a generation, and
  one owner-only reference to the collection. The reference is published by compare-and-set
  after the collection is initialized, inside the library's connected-and-on check. A creation
  that loses is deleted through an owner-only Memory method.
- Turning Memory off clears the reference, bumps the generation and deletes the collection.
  Nothing recreates it until the owner turns Memory on. `beginDisconnect()` does the same. The
  library owns the deletion and retries it from its alarm until it completes, so it does not
  depend on `revoke()` finishing.
- The collection is marked guarded when it is created. `collection-access.ts` gives a guarded
  collection no permission through the library API, and `share`, `setMemberRole`,
  `setEveryoneCanView` and `createGitToken` refuse it. It is private, web-sourced and in neither
  index, so it cannot be public, mirrored or found.

### Entries and saving (`packages/gatekeeper-context`, `packages/gatekeeper-kit`)

- One document per entry. The key is the path. Each entry has a revision from a counter that
  never repeats in the collection.
- `remember(key, text)` and `forget(keys)` on `ContextLibrary`. Each is one action with
  `ownerPrivate`, `autoApprovable`, a kind, and `descriptionIsComplete`. The kit declares
  `ownerPrivate` on an action definition and emits it. The fields show the key, the new text, any
  replaced text, and the quote for a captured entry. Titles never carry a key or text.
- Order of checks. First the bytes the caller supplied: the key's form, 500 characters, and
  credential-shaped text. Then, before any branch that depends on stored state, a kernel check: a
  call that adds a new key under the caps goes straight to `submitAction`; every other outcome
  (a duplicate, a replacement, a removal, a cap, Memory off) authorizes an `ownerPrivate`
  observation first. An ineligible caller therefore gets the same refusal whatever Memory holds.
- At a cap the call fails and returns the list. An exact duplicate is ignored.
- `applyAction` runs in one collection transaction. It returns the recorded outcome if this
  operation id was already applied. Otherwise it checks the generation and the revision the
  action saw, enforces the caps, and writes the entry and the outcome together. A stale revision
  or an old generation fails for good and returns no Memory text.
- A person can also add, edit and remove entries, and turn Memory off and on, on the Memory page.
  Those are the person's own edits in the gatekeeper's app, not actions. The page says that a
  chat keeps what it loaded and that the workspace activity log keeps its Memory actions.

### Automatic capture (`overseer.ts`)

- It runs on a turn a person started in an eligible chat, after every
  `MEMORY_CAPTURE_EVERY_USER_MESSAGES` of the person's messages. It never runs on a `/compact`
  turn. It needs no trigger before compaction: it reads stored rows, which compaction keeps.
- It reads the person's own `message` rows since the last pass, never tool output, assistant
  text or slash-command expansions. It leaves out what the person wrote before the agent last
  saved: the agent had those messages in view and saved what it chose to. A pass that read them
  proposed the agent's saves a second time, in three runs of three (GLM 5.3 as the agent,
  2026-12-01). It sends the rest, with the entries of the chat's newest `memory` row, to the
  owner's quick model. The call is routed and counted as the turn is. With no quick model, or no
  message left, it sends nothing. With Memory off it marks the messages read.
- The model returns `{key, text, quote}` items. The Workshop drops an item whose quote is not
  verbatim in those messages, then calls `Gatekeeper.proposeAgentMemory(queue, items)`, which
  applies the save checks and submits one action. Under "ask me" that is one card.
- The pass runs once the agent has answered and is awaited before the turn ends, so it knows what
  the agent saved and its `action` row lands in that turn. `chatContext` records the sequence
  the last pass read to.

### Earlier messages (`agent.ts`, `grep.ts`, `overseer.ts`)

- Before a compaction pass returns, the Overseer writes the rows the compaction hides as files in
  one commit whose parent is the previous checkpoint's commit, and stores the commit id on
  `CompactionCheckpoint`. `memory` rows are left out. File names carry a sequence number and a
  role, never content.
- `readFile` and `grep` resolve one reserved binding name to that commit through
  `openFileAtCommit` and `grepWorkpiece`. No other tool accepts the name.
- The `<prior_conversation>` message names the binding.

### `/remember` (`gatekeeper.ts`, `overseer.ts`, `library-gatekeeper.ts`)

- `SlashCommandProvider.invoke` receives an authorizer that can also `submitAction`. It cannot
  bind a hook.
- The Context provider offers `remember`. It saves the typed text byte for byte under a new
  generated key, so it shows no existing text. At a cap it fails without the list. It returns no
  message, so no agent turn starts.
- The Overseer writes the submitted actions as `action` rows after the `slashCommand` row, in the
  same transaction. For a new chat it stamps the chat on the action's caller.
- A command that submitted an `ownerPrivate` action gets no title generated from its arguments.

## Implementation

1. **Kernel: the `ownerPrivate` rule and the mark.**
2. **Kernel: account rules for always-available connections, and owner-only approval.**
3. **Kernel and UI: sharing rules and disclosure.**
4. **Kernel and UI: agent memory in the chat.**
5. **Kernel: earlier messages as a commit.**
6. **Kernel: automatic capture.**
7. **Kernel: slash commands may submit actions.**
8. **Kit and Context: the guarded collection, entries, saving, `/remember`.**
9. **Context app: the Memory page.**
10. **Evals and integration tests.**
11. **Docs:** `docs/sharing.md`, `docs/observers.md`, `docs/admin-access.md`, the Context
    `AGENTS.md`, the root `AGENTS.md`, the `write-gatekeeper` skill.

## Tests

Each proves one invariant through a public interface.

- A private read is refused in a shared workspace, in a spawned chat, on a callback turn and for a
  gadget caller, and leaves no record. An allowed read marks the chat, and the mark survives
  `removeGatekeeper`.
- `addCollaborator` and `createShareLink` are each refused for `build` while the latch is `held`,
  and pass after a disclosure. A `use` grant passes.
- The admin suspends account rules while a save is queued behind a manual gate; the save does not
  apply. A workspace rule does not apply an action of an ambient connection. A `build`
  collaborator cannot approve an `ownerPrivate` action.
- After a `memory` row is written, every earlier request byte is unchanged. After compaction the
  first request holds the whole current list.
- After compaction, `grep` finds text from before it, and no write tool accepts the binding.
- `search`, `list` and `read` by the Memory collection's id return nothing. Disconnecting the
  account deletes it. After Memory is turned off, a queued save fails and nothing is recreated.
- An ineligible caller gets the same refusal for a duplicate, a replacement and a new key.
- A stale revision fails and returns no text. A repeated apply of one action succeeds once. The
  cap holds under two saves at once.
- `/remember` stores the typed text byte for byte, and a chat it starts has no generated title.
- Integration, on the real backend and the real Context gatekeeper: a fact saved in one workspace
  loads in a chat of another.
- Eval A: on chats where the person states a lasting fact, how often a save is submitted, with
  capture and without. Eval B: tasks that pass only with a fact from the loaded list.

## Rollout

No migration. The new storage fields are optional. A browser client updates on refresh. The
kernel deploys before the Context gatekeeper, as for every `ObservationDescription` field.

## Limits

- A callback turn in a chat that loaded Memory still sees that list (decision 6).
- The workspace activity log keeps every Memory action, with the text it showed, after an entry
  is removed, Memory is turned off, or the chat is deleted.
- Git objects are never collected, so the files of earlier messages outlive their chat.
- On the Anthropic native compaction path a summary can restate a Memory entry.
- Work the agent produced with a fact (a gadget's code, a gadget's title) can reflect it.
- A capture pass keeps its turn open after the agent's reply, while the quick model answers (it
  is given 10 seconds) and the gatekeeper queues the save.
- Capture backs up an agent that saves nothing. A fact the agent passed over, in a stretch of
  the chat where it saved another, is not captured.

## Open questions

- The three limits and `MEMORY_CAPTURE_EVERY_USER_MESSAGES` are starting values until the evals
  give a number.
- Whether models save often enough, and whether they use the loaded facts, is what the evals
  measure.
