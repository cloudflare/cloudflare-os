# Workshop backend

The Gadgets Workshop server on Cloudflare Workers: the **kernel**, held to the bar in the root
`AGENTS.md` (The kernel).

## Worktree replicas

See [`../../docs/worktree-replicas.md`](../../docs/worktree-replicas.md) before changing
worktree Git transport or replica synchronization. A replica's sync must keep step
transactionality (see `plans/tree-sync-replicas.md`): the kernel only knows snapshots and
submissions bound to an `executeCode` call. Guest paths, mount names, command approvals and
process lifetimes belong to the gatekeeper.

## Bundled blueprints

The backend installs the **bundled blueprints** from `@gadgets/bundled-blueprints` on a deployment's
first `/api` request, and offers them as the deployment's standard output formats.
`scripts/build-bundled-blueprints.ts` generates the gitignored `src/generated/bundled-blueprints.ts`
they are installed from, which holds each blueprint's manifest and built files
(`BUNDLED_BLUEPRINTS_DIR` overrides the source directory), so `build` and `test` both run the
generator first; `pnpm import:bundled-blueprint` updates or adds a blueprint from a Workshop export,
of either `.gadget` version.

Installing one (`src/bundled-blueprints.ts`) stores it as any published blueprint is stored: a git
commit of its files, as a packfile at `<blueprintId>/<commitId>` in R2, named by `metadata.commitId`
in KV (see `docs/blueprints.md`). The commit is a *snapshot release* (`buildSnapshotRelease` in
`src/blueprint-release.ts`): parentless, with a fixed author, date and message, so it depends on the
files alone. Every deployment therefore derives the same commit from the same files, and the
installer never reads what was installed before. The cost is that a bundled blueprint's versions are
not chained to one another as a published blueprint's releases are. A gadget made from one still
takes its updates, merged against the release the gadget last took.

## Agent tracing

Agent turns emit the Workers trace spans Cloudflare's Agents dashboard reads (`src/agent-tracing.ts`):
`invoke_agent` per turn, `chat` per model request, `execute_tool` per tool call, and `tool_approval`
when an agent's action waits for a manual decision and when it is approved or denied. They carry
token counts, including cache reads and writes, but never prompts, responses or tool data. A span
belongs to the invocation that opened it, and once a Durable Object invocation has returned, the next
event the object receives ends its trace. So a turn keeps all its spans only while the request that
started it (usually the browser session) stays open.

## Agents and their runs

A run is a chat an agent spawner started (`isAgentRun`). It records its spawner (`spawnerId`),
which is its agent, and the gadget whose code started it (`spawnedByGadgetId`); a gadget's hook
firing cannot be told from its UI, so no run names a hook. A legacy run may carry only its
spawner's name (`spawnerName`), and a run not started by a gadget has no gadget id.
`listChats()` pages by kind and by spawner off the chatMeta `byListing` index, and
`listAgentSpawners()` lists each spawner with every gadget bound to it, leaving out bindings
still provisional to any chat but the one asked about.

## Agent memory and capture

Design record: `plans/memory.md`. Everything here is under the `ownerPrivate` rule
(`OverseerImpl.ownerPrivateRefusal`): a chat a person started, on a turn the workspace's owner
started, in a workspace nobody else can open.

**Memory in a chat.** An always-available connection's catalog may carry `memoryRevision`.
`prepareChatBindings` takes it from the raw catalog into `SeedBindingInfo.memoryRevision`. It
never enters the normalized catalog, which the agent is shown. Where the agent writes `catalogChange`
(`runAgentPass` in `agent.ts`, after the `/compact` and skipped-turn returns), it compares that
revision with the newest `memory` message among the rows the request replays, and calls
`recordAgentMemory` when they differ. The Overseer checks the rule, calls `readAgentMemory()`,
bounds the result (`normalizeAgentMemory`), and in one synchronous step checks the rule again,
appends the `memory` message and, if it has entries, calls `markOwnerPrivate`. A refusal or a
failed read writes nothing, and the next pass asks again. A resource that reports no revision
(Memory turned off, the account disconnected) writes nothing: the chat keeps what it was given.

Replay shows the first `memory` message of a binding that a request replays whole, and a later
one as what changed (`formatAgentMemory`). So a request after a compaction holds the whole list:
from a kept message, or from a new one written because the kept rows hold none. A `memory`
message is the newest row when written, so each request is a prefix of the next.
`buildSummaryPrompt` skips them. Anthropic's native compaction summarizes the prefix as it was
sent, so a summary it writes can restate an entry.

Nothing carries a `memory` message over a compaction's boundary. A message the compaction
keeps still replays. Once the boundary has passed the chat's `memory` messages, and the chat
may not read the memory then (it was turned off, the workspace was shared, the turn is a
callback's), the requests after hold no `memory` message, until a turn that may read it. A
summary Anthropic wrote can still restate an entry, as said above. That is meant: the rule
decides what a chat is given, and a list its owner emptied or may no longer load should not
stay in a prompt for the life of the chat.

**Capture.** `captureAgentMemory` follows the agent in each turn and the turn waits for it,
because the action it leads to is allowed only while the turn's `ActiveAgentRecord` exists. It
runs when the chat has a `memory` message, the rule allows the turn, the turn is not `/compact`,
and the person has written `MEMORY_CAPTURE_EVERY_USER_MESSAGES` messages since
`AiChatAgentContext.memoryCapture.through`.

- It reads every message of the batch. A pass that read them all proposed the agent's own
  saves again in three runs of three (GLM 5.3 as the agent, 2026-12-01), and a pass that left
  out what came before the agent's last save proposed nothing in ten runs of ten where the
  agent saved one fact of three (CI's `memory-save` eval, 2026-12-01). So the quick model is
  told what is known, to leave it out: the entries of the chat's newest `memory` message, each
  `ownerPrivate` action still waiting on the memory's connection, and each one the chat has
  had since `through`, whoever asked for it and whatever became of it. An action is given as
  its approver is shown it, folded to one line.
- It drops any item whose quote is not in the messages (`parseMemoryCapture`) and calls
  `proposeAgentMemory`, which only adds: the gatekeeper drops a proposal under a key the memory
  holds or has a save waiting for.
- What a pass proposes always asks the owner. `MemoryCaptureQueue` submits the gatekeeper's
  action as not `autoApprovable`, so no rule of the owner's applies it. A small model drew it
  from messages that can hold pasted text, and an entry is loaded into every later chat. Such
  a card is a manual gate: until the owner decides it, the drain applies nothing queued after
  it on the connection (`AutoApprovalDrainer`), so a save the owner's rule covers waits too.
- The prompt's wording is measured on Llama 3.3 70B (see `formatMemoryCapturePrompt` and
  `plans/memory.md`). Measure a change to it the same way before it lands: one wording that
  read well proposed a pasted instruction in 7 runs of 10.
- Unlike title generation, its request uses the turn's gateway routing and is added to the
  chat's prompt tokens and cost.
- `through` stays where it was, so a later pass reads the messages again, when the gatekeeper
  cannot be reached, when the model request fails, and when the turn is stopped or the
  workspace is shared as the pass proposes. It moves on when the gatekeeper refuses the
  proposal (a full memory, say), so the same messages are not billed again every turn.
- A turn that learns of no memory (`prepareChatBindings` gets no `memoryRevision`: it is off, or
  its catalog failed) moves `through` past everything written so far and marks the place `off`,
  so that turn makes no pass. The turn after moves `through` again, past what was sent into the
  off turn while it ran (and past its own prompt). Turning a memory off empties it, and this
  keeps what was said before from refilling it. It does so only if a turn of the chat began
  while the memory was off: the Workshop is told a revision, not a generation, so it does not
  see a memory turned off and on again between two turns, and then still reads the messages
  from before, fewer than a batch. The owner is asked about what they yield.
- A memory turned off while the turn ran is sent nothing: the pass asks the catalog again
  before its request, and the turn after passes those messages over.
- A failed model request logs its HTTP status and no error text: a provider can quote the
  request, which holds the person's words and the memory.
- The pass writes the records of what the gatekeeper read and submitted into the chat.
  `memoryCapture` is set when the chat's first `memory` message is written, so a chat with none
  is never scanned.

**Slash commands.** A provider's `invoke` gets a `SlashCommandAuthorizer`, which can submit
actions and cannot bind a hook. `#commitPreparedChatMessage` writes the actions after the
`slashCommand` row. `newChat` generates no title when the command submitted an `ownerPrivate`
action: the title is the only place a command's arguments leave the chat.

## Auto-provisioned gatekeepers

A gatekeeper may declare `VendorDescription.autoProvisionsAccount`: it can mint a connected account
with no OAuth flow (via `GatekeeperVendor.createAccount()`, which takes no user identity). For such
gatekeepers the deployment admin picks a per-vendor mode in the admin Gatekeepers panel —
**disabled** / **optional** / **enabled** (default **optional**) — resolved in
`provisioning-policy.ts`: `enabled` auto-provisions the account for every user (forced, and hidden
from the Connectors list), `optional` lets each user opt in from the Connectors page or during
onboarding (where each starts switched on and is provisioned when the user finishes), and `disabled`
offers it to no one (existing accounts go dormant). The Workshop persists the account in the user DO
like any connected account (the account capability — not an asserted identity — is the authority
thereafter).

The **account** (a `GatekeeperUser`) declares in its `AccountDescription` whether it provides an
agent **singleton** (`singleton: { tsType }`) and/or a **management UI** (`providesUi`). The two are
orthogonal — an account can declare either, both, or neither.

- The Workshop auto-provides the singleton to the owner's workspaces as an
  **ambient gatekeeper record**, folded into each chat's env as a **named chat binding** (named by
  the gatekeeper's `suggestedBindingName`; see `prepareChatBindings` in overseer.ts) that the agent reads in
  `executeCode` (`getSession`/`getAgentCatalog`), each read recorded as an observation. It is not
  bound to any gadget by default — most gadgets never call it programmatically — but the agent may
  wire it into a gadget's binding list with `setGadgetBinding` when the gadget's persistent code
  needs it.
- The UI is hosted at `/gatekeepers/$appId` (the gatekeeper's vendor id, e.g.
  `/gatekeepers/context`) via `startAppUi({ isAdmin })`. Anything after that prefix is the app's
  own path, so apps can be deep-linked: the Workshop owns the URL and syncs it with the iframe over
  `GatekeeperAppNavigation` (`@gadgets/workshop-shared/gatekeeper-app`); the Context Library uses
  `/collections/<id>` and `/collections/<id>/files/<path>`.

## Admin settings

Deployment admin settings (the `/admin` panel) follow a few conventions worth knowing when extending
them:

- `src/storage-schema/admin-settings-storage.ts` defines `AdminConfig` (its helpers live in
  `src/admin-config.ts`) — the deployment's "soft" customizations: agent instructions,
  banners/theme, and which gatekeeper connectors/resources are offered (plus the three-state mode for
  auto-provisioning gatekeepers above). Connectors/resources default to enabled and the admin UI
  opts them *out*; auto-provisioning gatekeepers default to *optional*.
- **Authentication/authorization config (sign-in providers via `AUTH_GATEKEEPERS`, password login
  via `DISABLE_PASSWORD_AUTH`) is deliberately NOT in `AdminConfig`** — it stays env-var driven
  (`auth/config.ts`) so it can't be changed by a compromised admin session.
- The `AdminSettings` durable object owns the authoritative `AdminConfig` and mirrors it to a single
  reserved KV key (`.adminConfig`, see `isReservedBlueprintKey()`), so hot-path code (connect/agent)
  reads it with one cheap KV get via `readAdminConfig(env)`. The DO is the only writer
  (`updateAdminConfig(patch, actor)` and the other mutators, all through `#mutateAdminConfig()`).
- Admin operations are exposed as an `AdminApi` capability obtained via
  `AuthenticatedApi.getAdminApi()` (returns null for non-admins). The admin check
  (`isDeploymentAdmin()` in `src/auth/config.ts`) runs once when the capability is minted, so the
  individual methods don't re-check, except for inspection: `inspectWorkspace()`, `inspectUser()`,
  the `openForAdmin()` of the Overseer and of the user object, and every `AdminWorkspaceView` and
  `AdminUserView` call re-check `isDeploymentAdmin()` and the view's expiry, and record each call
  before anything it read leaves the server (`src/admin-view.ts`).
- Every `AdminApi` setter is recorded in the deployment-wide audit log before it takes effect: each
  `AdminSettings` mutator takes a trailing `AdminSettingActor` and writes through
  `#mutateAdminConfig()`, which records the diff before storing it (the site logo and featured
  blueprints, which live outside `AdminConfig`, record explicitly first). A change whose record
  cannot be written is refused.
- The admin access bounds, `ADMIN_WORKSPACE_ACCESS_MAX` and `ADMIN_AUDIT_RETENTION_MIN_DAYS`, are
  env vars beside `ADMINS`, parsed in `src/admin-access.ts`, so that a compromised admin session
  cannot widen them. The cap fails closed (any value that is not a level is `off`), and an invalid
  floor falls back to 90 days. Admins choose a level and a retention within them;
  `adminAccessPolicy()` holds the choice inside them wherever it is enforced.
- Admin investigation rests on the `AdminAuditDurableObject` (`src/admin-audit.ts`, the
  deployment-wide audit log) and the `UserDirectoryDurableObject` (`src/user-directory.ts`), which
  lists users and workspaces for admins as well as serving user search, fed lazily by user DOs and
  Overseers. See [docs/admin-access.md](../../docs/admin-access.md).
- `user.ts:#assertResourceEnabled()` is the single core chokepoint where disabled
  gatekeepers/resources are enforced before a capability is minted. Both mints call it:
  `getGatekeeperClassFor()` (gadget/agent code can't reach it directly) and
  `createResourceGatekeeper()` (reached only through the agent's `createExternalResource` tool).
  `saveFile()` mints nothing but writes to the vendor directly, so it calls it too.
- In AI Gateway mode the deployment's models are admin settings too (`AdminConfig.modelModes`,
  `addedModels`, `modelSettings`, `addedProviders`, `providerOrder`, `modelOrder`,
  `userModelsEnabled`). `GatewayModels` in
  `ai-gateway.ts` is the only place that merges them with `SUGGESTED_MODELS`, and *disabled* is
  enforced where a model is about to run: `user.ts:getChatContext()` and
  `LanguageModelGatekeeper.startSession()`. The Auto Router model's pool (`modelSettings[id]
  .allowedModels`, or else the enabled providers) is built there too; a model binding takes the
  current pool at each session start, not the one it was minted with.

For private read horizons, source-to-user fanout and notification recovery, read
[the unread-state design](../../docs/user-unread-state.md). All unread-related data flows from
Workspace DO to User DO: individual read commands use an authorized open workspace session;
bulk read actions and unread queries use only local User DO state. Never add a User DO callback
to the workspace for unread state or metadata. The workspace checks observer admission locally
before fanout, without re-enrolling observers or calling verifiers per message; a collaborator
behind on what fanout publishes is caught up first (see "Background reads" in
`docs/observers.md` §10).
