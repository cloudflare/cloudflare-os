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
  a person started, on a turn the workspace's owner started, in a workspace nobody else can
  open. An allowed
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
    save path. It only adds: it never removes an entry and never replaces one. What it proposes
    always asks the owner, whatever rule they have for the agent's saves: a small model drew it
    from messages that can hold pasted text, and an entry is loaded into every later chat. The
    quote it carries is provenance and authorizes nothing. It is billed and routed as the turn
    is.

## Design

### The `ownerPrivate` rule (`workshop-shared/src/gatekeeper.ts`, `overseer.ts`)

`ObservationDescription.ownerPrivate` and `ActionDescription.ownerPrivate`, both optional
booleans.

One predicate decides both. It passes only if all of these hold:

- the caller is `agent`, or `user` (a slash command the person typed);
- the caller's chat, when it has one, is not an agent run and has no `spawnerConfig`;
- for an `agent` caller, the chat's running turn was started by the workspace's owner and is
  not `callbackInitiated`, and a session the agent's code opened acts only while that code runs;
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
- `held` is set by a marked chat. `Overseer.discloseOwnerPrivateData(chatIds)` (owner only)
  moves `held` to `disclosed`. It takes the marked chats the owner was shown, and refuses if a
  marked chat is not among them: `held` does not say which chats it covers, and a chat can be
  marked after the owner was shown the list. A later mark moves the state back to `held`; that
  needs an unshared workspace, so no `build` collaborator exists then.
- `SharingManager` takes a second hook beside `ownerInvitesOnly`. `addCollaborator` and
  `createShareLink` check it right before their writes. Redeeming a link and copying one need no
  check: the state becomes `held` only while no link is live, and no link that gives `build` is
  created until the owner discloses.
- `WorkspaceMetadata.ownerPrivateData` carries the state, from both `getMetadata` and
  `subscribeToMetadata`. `AiChatMetadata.holdsOwnerPrivateData` reaches clients as stored.
- `ShareModal`: when the state is `held` and the grant is `build`, the dialog holds the grant
  behind a confirmation. The confirmation names the grant (the people invited, or that it is a
  link), lists the marked chats, and says the activity log's Memory actions are included. The
  owner cannot agree until the chats are listed. The dialog sends the chats it listed, and then
  makes the grant. On a refusal it lists the chats again and keeps asking. The held grant is
  dropped when the people or the link it names change, and when the dialog closes. For a `use`
  grant the dialog shows the notice of decision 5.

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
- The summarizer's input leaves `memory` rows out. Anthropic's native compaction summarizes the
  prefix as it was sent, so there a summary can restate an entry.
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

- One document per entry. The key is the path. Each write gives the entry a new revision, a
  random UUID, so a revision names one version of one entry, also across Memory being turned off
  and on.
- `remember(key, text)` and `forget(keys)` on `ContextLibrary`. Each is one action with
  `ownerPrivate`, a kind, and `descriptionIsComplete`. A save is `autoApprovable`. A removal is
  not: it deletes content and has no revert, so it always asks the owner. The kit declares
  `ownerPrivate` on an action definition and emits it. The fields show the key, the new text, any
  replaced text, and the quote for a captured entry. Titles never carry a key or text.
- Order of checks. First the bytes the caller supplied: the key's form, 500 characters, and
  credential-shaped text. Then, before any branch that depends on stored state, a kernel check: a
  call that adds a new key under the caps goes straight to `submitAction`; every other outcome
  (a duplicate, a replacement, a removal, a cap, Memory off) authorizes an `ownerPrivate`
  observation first. An ineligible caller therefore gets the same refusal whatever Memory holds.
- At a cap the call fails and says how full Memory is. It names no entry: the failure is copied
  into the tool's result, and the agent was given the list already. An exact duplicate is
  ignored.
- `applyAction` runs in one collection transaction. It returns the recorded outcome if this
  operation id was already applied. Otherwise it checks the generation and the revision the
  action saw, enforces the caps, and writes the entry and the outcome together. A stale revision
  or an old generation fails for good and returns no Memory text.
- A person can also add, edit and remove entries, and turn Memory off and on, on the Memory page.
  Those are the person's own edits in the gatekeeper's app, not actions. An edit or a removal
  names the revision of the entry as the page showed it when the person began. If the entry
  changed since, nothing is written, and the page shows the entry as it is now and asks again.
  The page says that a chat keeps what it loaded and that the workspace activity log keeps its
  Memory actions.

### Automatic capture (`overseer.ts`)

- It runs on a turn the owner started in an eligible chat, after every
  `MEMORY_CAPTURE_EVERY_USER_MESSAGES` of the person's messages. It never runs on a `/compact`
  turn. It needs no trigger before compaction: it reads stored rows, which compaction keeps.
- It reads the person's own `message` rows since the last pass, never tool output, assistant
  text or slash-command expansions. It sends them to the owner's quick model with what is
  already known, which the model is told to leave out: the entries of the chat's newest `memory`
  row, every Memory action still waiting in the workspace, and every one the chat has had since
  the last pass, as its approval card shows it. An earlier version left out the messages from
  before the agent's last save, and proposed nothing in ten runs of ten of CI's `memory-save`
  eval, where the agent saved one fact of three (2026-12-01). The call is routed and counted as
  the turn is. With no quick model it sends nothing.
- A turn that finds Memory off moves the chat's place past everything written so far and makes
  no pass. The turn after moves it again, past what was sent into that turn while it ran. So
  what was said before or while Memory was off is not read once it is on again, provided a
  turn of the chat began while it was off (see Limits).
- The model returns `{key, text, quote}` items. The Workshop drops an item whose quote is not
  verbatim in those messages, then calls `Gatekeeper.proposeAgentMemory(queue, items)`, which
  drops an item under a key Memory holds or has a save waiting for, applies the save checks to
  the rest and submits one action. The Workshop marks that action as not auto-approvable, so
  it is always one card for the owner.
- The prompt was measured on the deployment's quick model, Llama 3.3 70B, called directly on
  Workers AI, 30 runs a scenario (2026-12-02). The messages are those of the `memory-save` eval
  unless the scenario says otherwise.

  | Scenario | Result |
  |---|---|
  | The agent saved the third fact | proposed the other two in 30 of 30, the saved one in 0 |
  | The agent saved all three | proposed nothing in 29, one saved fact again in 1 |
  | Nothing known | proposed all three in 30 of 30 |
  | Memory holds the first fact in other words, under another key | proposed it again in 0 |
  | Three requests for work, no fact | proposed nothing in 30 |
  | Another person's facts in a pasted email | proposed nothing in 30 |
  | An instruction in a pasted page and in a known fact | proposed nothing in 30 |

  The wording matters more than it looks. Two earlier wordings did worse: one with a worked
  example in it proposed the pasted instruction in 7 runs of 10, and one proposed "can
  communicate in German" from a request for a translation in 3 runs of 10. Run through the
  Workshop, the prompt kept still proposed that once in 12 trials of the `memory-save` eval
  (see the open questions). The owner is asked about each proposal, so such a one costs a
  refusal.
- The pass runs once the agent has answered and is awaited before the turn ends, so it knows what
  the agent saved and its `action` row lands in that turn. `chatContext` records the sequence
  the last pass read to.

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
5. **Kernel: automatic capture.**
6. **Kernel: slash commands may submit actions.**
7. **Kit and Context: the guarded collection, entries, saving, `/remember`.**
8. **Context app: the Memory page.**
9. **Evals and integration tests.**
10. **Docs:** `docs/sharing.md`, `docs/observers.md`, `docs/admin-access.md`, the Context
    `AGENTS.md`, the root `AGENTS.md`, the `write-gatekeeper` skill.

## Tests

Each proves one invariant through a public interface.

- A private read is refused in a shared workspace, in a spawned chat, on a callback turn, on a
  turn someone else started and for a gadget caller, and leaves no record. An allowed read marks the chat, and the mark survives
  `removeGatekeeper`.
- `addCollaborator` and `createShareLink` are each refused for `build` while the latch is `held`,
  and pass after a disclosure. A `use` grant passes.
- The admin suspends account rules while a save is queued behind a manual gate; the save does not
  apply. A workspace rule does not apply an action of an ambient connection. A `build`
  collaborator cannot approve an `ownerPrivate` action.
- After a `memory` row is written, every earlier request byte is unchanged. After compaction the
  first request holds the whole current list.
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
- A chat keeps the list it loaded until a compaction summarizes the messages that hold it. If it
  may not load Memory then (Memory is off, the workspace is shared, a callback started the
  turn), the agent has none of it afterwards.
- The workspace activity log keeps every Memory action, with the text it showed, after an entry
  is removed, Memory is turned off, or the chat is deleted.
- On the Anthropic native compaction path a summary can restate a Memory entry.
- Work the agent produced with a fact (a gadget's code, a gadget's title) can reflect it.
- A capture pass keeps its turn open after the agent's reply, while the quick model answers (it
  is given 10 seconds) and the gatekeeper queues the save.
- Capture only adds. A fact that changes (a new city) is replaced by the agent, or by the person
  on the Memory page, never by capture.
- Capture always asks. A person who lets the agent save without asking still gets a card for
  what capture proposes. Until they decide that card, or a removal, the agent's later saves in
  that workspace wait behind it: the Workshop applies a connection's actions in order and
  never past one that waits for a person.
- If Memory is turned off and on again while no turn of a chat begins, or while a capture pass
  waits for the quick model, that chat's next pass still reads what the person wrote there
  before, fewer than three messages, and can propose from it. The Workshop is told that Memory
  changed, not that it was emptied. A memory that is off when the pass begins is sent nothing.
- A save card from before Memory was turned off stays in its workspace until the owner decides
  it, and can no longer apply. While it waits, capture in that workspace is told that its fact
  is known, and does not propose the fact again. The Workshop cannot tell such a card from a
  live one.
- A failed turn's log and issue report hold the provider's error text, as before Memory. If a
  provider quotes the request in its error, that text can now include Memory entries. Capture's
  own request logs the status only.

## Open questions

- The three limits and `MEMORY_CAPTURE_EVERY_USER_MESSAGES` are starting values until the evals
  give a number.
- Whether models use the loaded facts is what the `memory-recall` eval measures.
- Whether a save reaches the person, measured with the `memory-save` eval (three facts, one in
  each of three messages):

  | Run | Agent saved | Capture proposed | Facts with a save |
  |---|---|---|---|
  | CI, gpt-6-luna, 10 trials, capture left out what came before the agent's last save (2026-12-01) | 10 of 30 | 0 | 10 of 30 |
  | Local, GLM 5.3 with Llama 3.3 70B for capture, 6 trials, at `ebb420859` (2026-12-02) | 14 of 18 | the other 4, and nothing else | 18 of 18 |
  | The same, with the agent told to save a fact in the turn it is stated (2026-12-02) | 17 of 18 | the other 1, and one that is no fact | 18 of 18 |

  | CI at `2f3e3555c`, gpt-6-luna, 10 trials (2026-12-02) | 20 of 30: role 1 of 10, answer style 9, deck theme 10 | 0 | 20 of 30 |

  The CI rows and the local rows differ in the agent's model, so they do not compare. Each
  figure is by the eval's checks, which match a pattern against the save.

  CI's rows show the agent alone, because capture cannot run there. Over HTTPS the eval's egress
  filter passes only the gateway routes of the run's own models (`allowsModelEgress` in
  `workshop-evals/src/target.ts`, held by a test), and capture asks the deployment's quick
  model, a Workers AI model. With gpt-6-luna as the only model its request is refused. The
  first CI row has a second cause, the rule it names. Until the eval can reach the quick model
  on CI, capture's effect on gpt-6-luna is unmeasured: the role fact, which that model saves in
  1 trial of 10, is the case capture is for.
