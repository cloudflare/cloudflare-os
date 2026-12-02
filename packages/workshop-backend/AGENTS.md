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

## Earlier messages

Each compaction writes the `message` and `agentCallback` rows it summarizes as files
(`earlierMessageFiles`) in a git commit on top of the previous checkpoint's, and names it in
`CompactionCheckpoint.earlierMessagesCommit`. `readFile` and `grep` read that commit when
`workpiece` is `EARLIER_MESSAGES`. No other tool resolves the name, and it is reserved wherever
`GIT` is (`RESERVED_BINDING_NAMES`): no new gadget, spawner or chat binding can take it. A chat
in which a binding, or a connection request still pending, took it earlier keeps that and keeps
no files.

**What the files hold.** One file per row, named by sequence and speaker. No text that `writeFile`
or `editFile` wrote. Of a search of the files themselves, only that it was made: its query and
its result would be found by the next search for the same words. They do hold the code
`executeCode` ran and each tool call's stored result, so a result from before a revert stays in
them. They show no revert, merge or edit a person made: they record what was said at the time,
and the summary and the workspace say what still stands. A revert's refold leaves the commit
alone. A read of the files replays from its stamped blob and a search from its recorded output,
and a revert elides neither.

**Who is told.** The `<prior_conversation>` note names the files. A model Anthropic can compact
for (`supportsAnthropicCompaction`) is never sent the note, so every request to it is the one sent
before the files existed. A compaction request Anthropic answers without a summary costs the chat
its compaction, and no changed request has run against Anthropic. Such a model reads the files
only when a person names `EARLIER_MESSAGES`.

**A failed write.** The write is best effort and follows the summary. A compaction whose write
fails logs `agent.compaction.earlier.messages.failed` and still records its checkpoint, which
names the previous checkpoint's commit. The agent is told nothing of it: a search finds the
earlier spans and nothing of this one, and the summary is all it has of that span.

**Retention.** Nothing deletes the files. `deleteChat` removes the checkpoints, which alone name
the commit, and the tool calls that stamped a file's blob id. It leaves the commit, its trees and
its blobs in the git store, as attachment originals are left. The objects are content-addressed
and can be shared, and the store has no GC (see `git-cache.ts`). A compaction that writes as its
chat is deleted leaves its objects too: the write comes before the checkpoint, which is then
dropped. What can still be fetched after a deletion:

- Nothing lists or searches the files. No record holds the commit's id, and no client was ever
  sent it, or a tree's.
- One file at a time, by a build client that kept the file's blob id. A `readFile` of the files
  stamps that id on its tool call (`observedOid`), `getChatHistory()` returns the call to build
  clients, and `readBlob(oid)` gives a build session any blob of the workspace by id. The client
  was not sent the file's text with the id. It could read the same message in the chat until the
  deletion. A file the agent never read has no id outside the store. A committed file an agent
  read, and an attachment, outlive their chat on `main` in the same way.
- Whether an object with a given 40-hex id exists. `env.GIT` says so to code that passes it one
  (`resolveCommitId`), so code can confirm a guess at a short message's exact text, as it can
  for an attachment.

**Growth.** A chat's files sit in one flat tree, so each compaction writes a root tree that names
every file so far, in about 25 stored bytes a file (measured). After 30 compactions of 200 rows
the root tree is 152 KB and the 30 of them 2.4 MB together. A tree is one row, and at 80,000
files it is 2 MB, the documented limit of a Durable Object's SQLite row. Local workerd does not
enforce that limit; where it is enforced the write fails from there on and compactions go on
without files. The tree stays flat because every search result repeats its file's path. A later
commit can add directories with no migration, since the tools take paths from the tree.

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
  individual methods don't re-check, except for the feedback report methods, which re-check
  `isDeploymentAdmin()` on every call, and for inspection: `inspectWorkspace()`, `inspectUser()`,
  the `openForAdmin()` of the Overseer and of the user object, and every `AdminWorkspaceView` and
  `AdminUserView` call re-check `isDeploymentAdmin()` and the view's expiry, and record each call
  before anything it read leaves the server (`src/admin-view.ts`).
- The admin connection (`src/admin-gatekeeper.ts`) wraps each read of `AdminBinding` and the two
  views by hand, so a method added to them needs its wrapper and observation there; its write and
  feedback report writes are actions (`src/admin-gatekeeper-actions.ts`), and its watcher of
  feedback reports is the store's hook, delivered by `AdminReportHookController`. It is turned off
  under `ADMIN_CONNECTION_ID` in `disabledGatekeepers` (`adminConnectionEnabled()`).
- Every `AdminApi` setter, except those that write to a feedback report, is recorded in the
  deployment-wide audit log before it takes effect: each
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
