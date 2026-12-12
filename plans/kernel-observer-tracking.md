# Design record: kernel-owned observer tracking

How it works is in `docs/observers.md` §10 and `packages/workshop-backend/src/observer-ledger.ts`.
This file records only why it is shaped that way and what was deliberately left out.

## Scope

Kernel-only: `workshop-backend`, the shared contracts in `workshop-shared/src/gatekeeper.ts`, and the
integration test fixture. It shipped in two stages. The first kept the legacy
`addObserver`/`removeObserver`/`excludeObservers` protocol beside kernel-checked reads, with
`subresources` optional, so gatekeepers could convert one read path at a time. The cutover then
removed that protocol; its decisions are listed first.

## Decisions

- **`subresources` is required; there is no legacy branch.** While the field was optional, a
  forgotten one could not be told from an unconverted path, so it was treated as legacy rather than
  refused. The cutover requires the field (RPC validation refuses an observation without it) and
  deletes the unchecked branch, so every gatekeeper reports on every read.
- **The legacy protocol is removed, not deprecated.** `addObserver()`, `removeObserver()` and
  `excludeObservers` are gone from the interface; the kernel never calls or reads them. Admission
  is account choice, verifier minting (which refuses a disconnected or wrong-vendor account) and
  `verifyObserverAccess()` over recorded requirements. With nothing registered at a gatekeeper there
  is no rollback on denial, no per-(observer, gatekeeper) lock, no reverse index from observer ID to
  profile, and losing access only deletes the observer record, synchronously.
- **Binding-wide requirements are reported, not checked at admission.** Where access to the bound
  resource governs the data, the read reports that resource's ID. A connection that has recorded
  nothing admits anyone whose chosen account exists and is the right vendor: requirements come
  from observed data, not from a connection existing. (An earlier note here expected admission to
  check them before anything was recorded; it does not.) The one exception is the built-in admin
  connection, which always requires its `global` ID, since nothing but admission keeps non-admins
  from what reaches it.
- **Legacy history is imported once, through an optional `getHistoricalSubresources()`.** Storage
  version 13 marks every pre-existing vendor connection `observerHistoryPending`; connections
  created since are never marked. The import is single-flight per connection, starts in the
  background at wake, is awaited by any admission that reaches the connection, and commits its
  records together with clearing the mark, so "once" means one committed import, not one RPC. The
  export can't attribute reads to a chat or gadget, so it lands on the workspace context, which
  every grant reaches, split into records bounded like observations and never truncated. Reads
  never wait for it.
- **A missing or failed export fails closed.** It refuses admission through that connection and is
  retried; reading it as empty would admit collaborators to data nothing checked them against.
  The method is still optional in the interface because only connections that predate the cutover
  are ever asked: every gatekeeper that shipped under the legacy protocol must implement it, even
  to return `[]`, and a gatekeeper written since must not.
- **One method; requirements decided per observation.** There is no per-connection protocol,
  flag, or switch. RPC validation forwards undeclared properties, so an older Workshop would
  accept `subresources` and ignore them; a separate method would fail closed there instead. The
  deployment assumption makes that unnecessary: the kernel is always upgraded before any
  gatekeeper.
- **The kernel decides who is checked and when; the connection decides access.** One bulk
  `verifyObserverAccess(observers, subresources)` call covers a read's whole audience, so the
  gatekeeper may read an ACL once with its own credentials. It returns an allow-list so that an
  observer the answer omits is denied rather than silently admitted. IDs mean something only to the
  connection that reported them, since requirements are indexed per connection. The cost: the call
  can arrive while one of the gatekeeper's own `authorizeObservation()` calls is pending.
- **The audit log is the requirement store.** One representation, written in the same synchronous
  block as the audit/policy commit, so a refused read records nothing and no admission can be
  published between a check and its write; the derived index needs no separate projection. The
  costs: audit retention is part of enforcement, so the action log stays append-only; IDs become
  storage keys, so they must be well-formed Unicode; and changing the caller-to-context mapping
  needs a reindexing migration.
- **One read, one record.** A size cap on one observation's IDs (500,000 UTF-16 code units) keeps
  its audit record inside Durable Object storage's 2 MB value limit, rather than splitting a large
  read across several records that would each appear in the activity log. A gatekeeper whose read
  reveals more reports a coarser ID.
- **Execution fence on every observation.** An agent loopback whose executeCode call ended cannot
  authorize any read, one reporting `[]` included.
- **Disconnect drops checks**, as under the legacy protocol (`docs/observers.md` edge case 8).
- **Same verification scope as the legacy protocol.** The "never-bound producers" gap is kept
  rather than closed, so a connection only chats read asks "use" collaborators for no account.
- **Direct contexts only; no propagation.** Attribution follows the trusted binding authorizer that
  approved the read. Indirect disclosure between contexts is knowingly outside the guarantee.
- **Hook observations use the gadget the hook wakes**, as the hook's "use" scope already does,
  even though an agent-bound hook's `gadgetId` is inferred and can rarely disagree with its
  callback's restore target. The alternative, writing every hook's data into the workspace context,
  could never be narrowed by future per-gadget verification.
- **Races are closed by re-checking at the commit point, not by a shared lock.** Admission rescopes
  after verifying and re-runs if what it must verify grew; an observation re-checks whoever its
  audience gained. A lock would serialize reads behind account prompts.

## Deferred

- Message-level attribution and historical cutoffs (the log's ordered ids are a starting point).
- Deleting shipping gatekeepers' now-dead `addObserver()` / `removeObserver()` methods and legacy
  trackers. A tracker whose records the history export reads must stay for as long as the export
  does.
