# Plan: Memory

## Goal

Give each person a short private list of facts that carries across workspaces. The agent proposes additions, the owner approves them, and the Workshop loads the list into that person's eligible chats. On the beta deployment (28 days to 2026-11-24), 40,851 of 44,912 new workspaces with a chat had exactly one chat, and the median person chatted in 6 workspaces, so workspace-scoped memory would miss most conversations.

Memory lives in the Context gatekeeper as a guarded collection outside both library indexes. The kernel adds one access rule (`ownerPrivate`) and one ambient loading mechanism (`memory` chat rows). Earlier-messages recovery is separate and lives in #1334.

One PR, with commits ordered by [Implementation & Verification](#implementation--verification) so `workshop-shared` and `workshop-backend` review cleanly apart from the gatekeeper and UI. Baseline references below are at `3d8a506ca`.

## Locked Decisions

| Choice | Rejected alternative & why |
|---|---|
| Guarded collection in Context gatekeeper | Kernel-stored list; Context already owns collection storage, account lifecycle, and the management app. |
| New `ownerPrivate` boolean on observations and actions | `containsRestrictedData` would force every Memory workspace into manual approval and a web-fetch allowlist. `subresources` drops enforcement on `removeGatekeeper` (`overseer.ts:6792`, `docs/observers.md` §10 edge case 8) and cannot express disclosure. |
| Durable workspace latch + per-chat mark, never cleared | Ephemeral mark or clearing on `deleteChat` (`overseer.ts:15066`); `deleteChat` keeps the action log, where a save record shows replaced text. |
| `build` sharing requires owner disclosure | Flat refusal; almost every workspace of a Memory user will hold a marked chat. Disclosure lists marked chats and Memory action history (including deleted chats), then permits the grant. A later private read re-latches. |
| `use` sharing allowed with a notice | Blocking `use` grants; `use` collaborators cannot view chats or action history (`overseer.ts:15638`). ShareModal warns that gadgets may contain text the agent copied. |
| Chats keep already-loaded rows across state changes | Hiding prior rows on callback turns, while shared, or when Memory turns off; rewriting history invalidates prompt prefixes and cannot erase assistant repetitions. No new read or save occurs while ineligible. Spawned agents, gadgets, and hooks never read or write Memory. |
| Loaded list stored as a `memory` chat message | System prompt injection; chat messages keep the system prompt fixed, show the owner what the model saw, and match what disclosure exposes. |
| Account-level auto-approval rules for ambient connections | Workspace rules; an ambient connection is one account singleton across all the owner's workspaces (`ensureAmbientCapsules`, `overseer.ts:9770`). Only the owner may write rules or approve `ownerPrivate` actions (default: ask). No ambient gatekeeper submits actions today, so no existing rule changes meaning. Deployment admins can suspend account rules; resolution happens at apply time. |
| `remember` / `forget` session methods via `executeCode` | Dedicated tool; keeps gatekeeper invocation uniform. |
| Load the full list, no search | Indexed retrieval; the caps (500 chars/entry, 8,000 chars total, 100 entries) are unmeasured starting values meant to fit inline. |
| Automatic capture reads only the owner's messages, adds only, always asks | Replacing/deleting or honoring agent auto-approval; a small model reads messages that may include pasted text, and entries load into every later chat. The carried quote is provenance, not authorization. Capture bills and routes like the turn. |

## Architecture & Invariants

### `ownerPrivate` Predicate (`workshop-shared/src/gatekeeper.ts`, `overseer.ts`)

`ObservationDescription.ownerPrivate` and `ActionDescription.ownerPrivate` are optional booleans governed by one predicate:

- Caller (`GatekeeperCaller`, `overseer-storage.ts:460`) is `agent` or `user` (typed slash commands), never `gadget` or `hook`.
- When tied to a chat, the chat is not an agent run (`isAgentRun(meta)`, `api.ts:5993`) and has no `spawnerConfig`.
- For an `agent` caller, the workspace owner started the running turn, `ActiveAgentRecord.callbackInitiated` (`overseer-storage.ts:896`, survives resets) is false, and code-opened sessions act only while `executeCode` runs.
- `SharingManager.isShared()` is false (`computeEffectiveAccess()` at `sharing.ts:702` and `listShareLinkRecords()` at `:615` are empty) and no other person has an open session.
- Observations require a `chatId` to mark, so a `user` caller without a chat fails reads and passes actions.

`OverseerImpl.authorizeObservation` (`overseer.ts:6986`) evaluates the predicate before the observer ledger to obtain `SharingManager`, and re-evaluates inside the synchronous commit transaction (`:7014`) that sets `chatMeta.holdsOwnerPrivateData`, sets the workspace latch, and writes the audit record atomically. `submitAction` checks the predicate before allocating an action ID and does not mark. Both refusals throw one plain `Error` with identical text and write nothing.

### Sharing & Disclosure (`sharing.ts`, `overseer.ts`, `api.ts`, `ShareModal.tsx`)

- Workspace storage holds `ownerPrivateData: singleton<"held" | "disclosed" | undefined>`, exposed via `WorkspaceMetadata.ownerPrivateData` (`getMetadata`, `subscribeToMetadata`). `AiChatMetadata.holdsOwnerPrivateData` reaches clients directly.
- Marking a chat sets `held`. `Overseer.discloseOwnerPrivateData(chatIds)` (owner-only) transitions `held` to `disclosed` only if `chatIds` covers every currently marked chat, guarding against a chat marked after the UI listed them. A subsequent owner-private read transitions back to `held` (possible only while unshared, so no `build` collaborator exists).
- `SharingManager` (`sharing.ts:182`) takes a second hook beside `ownerInvitesOnly`. `addCollaborator` and `createShareLink` invoke it after their last `await`, immediately before writing (`:187`). Redeeming or copying a link needs no check because `held` only sets when no link exists and no `build` link can be created while `held`.
- In `ShareModal`, a `build` grant under `held` waits behind confirmation naming the invitees or link, listing marked chats (loaded before approval unlocks), and noting Memory action history. On stale-list refusal, the modal refreshes the chat list and re-prompts. Changing targets or closing drops the pending grant. `use` grants show the gadget-copy notice.

### Approval (`auto-approval.ts`, `overseer.ts`, `user.ts`, `admin-config.ts`)

- `autoApprovalRule` (`auto-approval.ts:30`) reads workspace rules only for non-ambient connections. For ambient connections it reads `ConnectedAccountRecord.autoApprovedActionKinds` from the owner's user DO, requiring `autoApprovable`, no `containsRestrictedData`, and `AdminConfig.accountAutoApproval` enabled (read from `AdminSettings` like `committedAdminConfig()`, not the KV mirror).
- `submitAction` and `AutoApprovalDrainer` share this resolver; the drainer re-reads the action after awaiting before calling `applyPendingAction` (`overseer.ts:6559`). Auto-applied actions attribute to the owner.
- `setAutoApprovedActionKind` (`overseer.ts:14529`), `removeAutoApprovedActionKind`, `listAutoApprovedActionKinds`, and `listPreApprovableActions` keep their signatures, routing ambient connections to the owner's account rules (owner-only writes) so approval cards and the Activity panel work unchanged. `approveAction` (`:14340`) refuses `ownerPrivate` actions for non-owners.

### Chat Loading & Replay (`gatekeeper.ts`, `api.ts`, `agent.ts`, `overseer.ts`)

- `AgentCatalog.memoryRevision` is set when Memory is on; it changes on every mutation, never repeats, carries no private data, and is hidden from the agent. `prepareChatBindings` (`overseer.ts:10246`) loads catalogs every pass.
- `Gatekeeper.readAgentMemory()` returns `{revision, entries, instructions}`, bounded by `AGENT_MEMORY_MAX_*` (shared with Context's caps). The Workshop calls it only for an ambient connection passing the predicate when `memoryRevision` differs from the newest replayed `memory` row (zero extra RPCs on unchanged passes).
- A `memory` chat row stores `{binding, revision, instructions, entries}` at the tail alongside `catalogChange` (`agent.ts:4870`), leaving earlier request bytes intact. The Overseer appends it synchronously after re-checking the predicate, marking chat and workspace only if `entries` is non-empty. Failed reads log and write nothing; the next pass retries. With Memory off, no row writes.
- Replay renders `memory` rows as `observeUserChanges` pairs: the first replayed row renders full state (binding, fullness, instructions, one line per entry sorted by date then key); later rows render added/changed entries and removed keys. After compaction (85% input budget, keeping at most 20,000 tokens or 30% in `agent-compaction.ts:18`; rows before `compactedTo` remain stored per `overseer.ts:9215`), the next request replays a kept `memory` row whole or appends a fresh one.
- The Workshop summarizer excludes `memory` rows (Anthropic native compaction still sees the sent prefix). The chat timeline renders a `memory` row as one expandable line.

### Guarded Collection, Entries & Saving (`packages/gatekeeper-context`, `packages/gatekeeper-kit`)

- `UserLibraryDurableObject` stores Memory enabled state, a generation counter, and one owner-only collection reference published via CAS after collection init inside its connected-and-on check. A losing concurrent creation deletes itself via an owner-only Memory method.
- Turning Memory off or running `beginDisconnect()` clears the reference, bumps generation, and deletes the collection. Because `ContextAccount.revoke()` (`library-gatekeeper.ts:180`) only visits IDs from `beginDisconnect()` and the kernel drops the account even if `revoke()` fails (`user.ts:2984`), the library owns deletion and retries via alarm until done. Nothing recreates the collection until the owner re-enables Memory.
- The collection is marked guarded at creation, private, web-sourced, and excluded from both library indexes (`library-read.ts:90`), blocking `search`, `list`, and `read`. `collection-access.ts` grants guarded collections zero permissions via the library API; `share`, `setMemberRole`, `setEveryoneCanView`, and `createGitToken` refuse them.
- Each entry is one document keyed by path with a random UUID revision per write (unique across off/on cycles). `ContextLibrary` exposes `remember(key, text)` (`autoApprovable: true`) and `forget(keys)` (`autoApprovable: false`, irreversible), both emitting `ownerPrivate`, an action kind, and `descriptionIsComplete` via `gatekeeper-kit`. Action fields carry key, new text, replaced text, and capture quote; titles never contain keys or entry text (preserving metadata-level admin access in `docs/admin-access.md`).
- Validation runs on caller bytes first (key format, 500-char limit, credential-shaped text). Before any branch inspecting stored state, new keys under caps call `submitAction` directly, while duplicates, replacements, removals, cap hits, and Memory-off authorize an `ownerPrivate` observation first so ineligible callers receive identical refusals regardless of stored contents. Exact duplicates no-op; cap errors report fullness without naming entries.
- `applyAction` executes in one collection transaction: returns cached outcome for duplicate operation IDs, verifies generation, expected revision, and caps, and commits entry plus outcome atomically. Stale revisions or old generations fail permanently without returning Memory text.
- On the Memory page, the owner toggles Memory and performs direct edits/removals (not actions) with optimistic revision checks; conflicts abort and reload the current entry. The page notes that chats keep loaded rows and workspace logs keep Memory actions.

### Automatic Capture (`overseer.ts`)

- Runs after the agent answers on owner-started turns in eligible chats, every `MEMORY_CAPTURE_EVERY_USER_MESSAGES` user messages (never on `/compact`), awaited before the turn closes so its `action` row lands in that turn. `chatContext` tracks the last scanned sequence; stored rows persist across compaction, so no pre-compaction trigger is needed.
- Reads only the owner's `message` rows since the last pass (never tool output, assistant text, or slash-command expansions) and sends them to the owner's quick model (no-op if unset) along with known state to skip: newest `memory` row entries, pending Memory actions in the workspace, and Memory actions from this chat since the last pass as shown on their approval cards. Skipping messages prior to the agent's last save caused 0/10 proposals on CI `memory-save` when the agent saved 1 of 3 facts (2026-12-01).
- If Memory is off when a turn starts, the cursor advances past all rows written so far and skips capture; the following turn advances past messages sent during that turn.
- The model outputs `{key, text, quote}`. The Workshop drops items whose `quote` does not appear verbatim in the scanned messages, then calls `Gatekeeper.proposeAgentMemory(queue, items)`, which filters keys already stored or pending, runs save validation, and submits one non-auto-approvable action.
- Prompt accuracy on Llama 3.3 70B directly on Workers AI, 30 runs/scenario using `memory-save` messages unless noted (2026-12-02):

  | Scenario | Result |
  |---|---|
  | Agent saved 3rd fact | Proposed other 2 in 30/30, saved one in 0 |
  | Agent saved all 3 | Proposed nothing in 29/30, 1 duplicate in 1 |
  | Nothing known | Proposed all 3 in 30/30 |
  | 1st fact stored under different wording/key | Proposed again in 0/30 |
  | 3 work requests, no facts | Proposed nothing in 30/30 |
  | Another person's facts in pasted email | Proposed nothing in 30/30 |
  | Prompt injection in pasted page + known fact | Proposed nothing in 30/30 |

  Two discarded prompt variants performed worse: a worked example proposed the pasted instruction in 7/10 runs, and another proposed "can communicate in German" from a translation request in 3/10 runs. Through the Workshop, the kept prompt still proposed that German fact once in 12 `memory-save` trials.

### `/remember` (`gatekeeper.ts`, `overseer.ts`, `library-gatekeeper.ts`)

- `SlashCommandProvider.invoke` gets an authorizer that can call `submitAction` (not bind hooks).
- Context's `remember` command saves typed text verbatim under a generated key (exposing no stored entries), fails at cap without listing entries, and returns no message so no agent turn starts.
- The Overseer writes submitted actions as `action` rows after the `slashCommand` row in the same transaction, stamping the new `chatId` on the action caller. Commands submitting an `ownerPrivate` action suppress title generation from their arguments.

## Implementation & Verification

**Commit sequence:**
1. Kernel: `ownerPrivate` predicate and chat/workspace mark.
2. Kernel: account-level auto-approval for ambient connections and owner-only approval.
3. Kernel & UI: sharing hooks and disclosure modal.
4. Kernel & UI: `memory` chat rows, replay, timeline rendering.
5. Kernel: automatic capture.
6. Kernel: slash-command action submission.
7. Kit & Context: guarded collection, `remember`/`forget`, `/remember`.
8. Context app: Memory management page.
9. Integration tests and evals.
10. Docs: `docs/sharing.md`, `docs/observers.md`, `docs/admin-access.md`, Context `AGENTS.md`, root `AGENTS.md`, `write-gatekeeper` skill.

**Verification invariants (tested through public interfaces):**
- Private reads fail with no trace in shared workspaces, spawned chats, callback turns, non-owner turns, and gadget callers; allowed reads mark chats and survive `removeGatekeeper`.
- `addCollaborator` and `createShareLink` block `build` under `held`, pass after `discloseOwnerPrivateData`, and allow `use`.
- Admin suspension blocks queued saves; workspace rules ignore ambient actions; `build` collaborators cannot approve `ownerPrivate` actions.
- Appending a `memory` row preserves all prior request bytes; post-compaction requests contain the full current list.
- Guarded collection returns nothing for `search`, `list`, and `read`; disconnect deletes it; queued saves fail after Memory turns off without recreating it.
- Ineligible callers get identical refusals for new keys, duplicates, and replacements; stale revisions fail without leaking text; duplicate applies succeed once; concurrent saves obey caps.
- `/remember` persists exact bytes and suppresses title generation on a new chat.
- End-to-end (real backend + real Context gatekeeper): fact saved in workspace A loads in workspace B.
- Evals: `memory-save` (submission rate with vs. without capture) and `memory-recall` (task completion requiring loaded facts).

**Rollout:** No storage migration (new fields are optional). Browser clients pick up changes on refresh. Deploy kernel before Context gatekeeper so `ObservationDescription.ownerPrivate` is recognized first.

## Limits & Follow-ups

**Known limits:**
- Callback turns in a marked chat still see rows already loaded; once compaction summarizes past them while ineligible (Memory off, shared, callback), the agent loses them.
- Workspace activity logs retain Memory action payloads after entry removal, Memory disable, or chat deletion; Anthropic native compaction summaries and generated artifacts (gadget code/titles) may reflect loaded facts.
- Capture holds the turn open after the agent's reply while waiting on the quick model (10s timeout) and queueing the action.
- Capture only adds (edits/replacements require the agent or Memory page) and always requires manual approval; because connection actions apply strictly in order, an undecided capture card or removal stalls later agent saves in that workspace.
- Toggling Memory off and back on while no turn or capture runs lets the next pass rescan fewer than 3 prior messages because the Workshop sees a revision change, not a wipe (no request is sent if Memory is off when capture starts).
- Pending save cards from before Memory was turned off stay visible until resolved, fail if approved, and suppress duplicate capture proposals in that workspace while waiting.
- Failed turn logs and issue reports include provider error text, which could echo Memory entries if the provider quotes the request (capture logs HTTP status only).

**Open questions & eval baselines:**
- Starting caps (500 chars/entry, 8,000 total, 100 entries) and `MEMORY_CAPTURE_EVERY_USER_MESSAGES` await tuning from evals; `memory-recall` will measure utilization of loaded facts.
- `memory-save` trials (3 facts across 3 user messages, pattern-matched against saves):

  | Run | Agent saved | Capture proposed | Total with save |
  |---|---|---|---|
  | CI `gpt-6-luna`, 10 trials, pre-fix cursor (2026-12-01) | 10/30 | 0 | 10/30 |
  | Local GLM 5.3 + Llama 3.3 70B capture, 6 trials at `ebb420859` (2026-12-02) | 14/18 | 4 (0 false) | 18/18 |
  | Same + prompt instructing immediate save (2026-12-02) | 17/18 | 1 (+1 false) | 18/18 |
  | CI `gpt-6-luna`, 10 trials at `2f3e3555c` (2026-12-02) | 20/30 (role 1/10, style 9/10, theme 10/10) | 0 | 20/30 |

  CI runs reflect the agent alone because `allowsModelEgress` (`workshop-evals/src/target.ts`) only permits gateway routes for the run's own models, blocking capture's Workers AI quick-model call when `gpt-6-luna` runs alone. Capture's lift on `gpt-6-luna` (especially the 1/10 role fact) remains unmeasured until CI egress allows the quick model.
- Earlier-messages recovery after compaction is tracked separately in #1334.
