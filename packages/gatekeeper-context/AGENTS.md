# Context Library

The Context Library — a gatekeeper whose account provides a singleton session + a management
UI, for authoring collections of context documents that agents read as observations.
`plans/context-collection-sharing.md` is the design record. The account also keeps its owner's
Memory, the one thing the session writes: see [Memory](#memory).

## State

- Collections have one of two visibilities: **private** (created by one account and shareable with
  others) and **public** (created/edited only by deployment admins, readable by everyone and
  auto-enabled for all users; not shareable).
- It owns its state in three Durable Objects (`ContextCollectionDurableObject` for content and a
  private collection's grants, `UserLibraryDurableObject` for each account's index of collections it
  created or was given, `LibraryRegistryDurableObject` for the domain's public set) plus a KV
  namespace.
- All data is namespaced by a `sharingDomain` (from the binding's props, see `domain.ts`) so multiple
  workshops sharing one gatekeeper instance stay isolated.

## Sharing

Sharing is whole-collection.

- A private collection's own grants (`viewer` / `editor` / `owner`, keyed by Context account) and its
  `everyoneCanView` flag are the sole authority, interpreted only by `collection-access.ts`; every
  listing, agent read, and observer verification re-checks them live, so a library index entry is
  discovery and never access.
- A collection always keeps an owner except when its last owner's account is disconnected while
  others still hold access; its editors then keep editor permissions only (nobody can delete it or
  grant ownership), and it is deleted once its last grant goes, even if everyone can view it.
- Everyone-viewable only grants read access (so sharing a workspace that used the collection is not
  blocked); it never adds the collection to anyone's library.
- Shares arrive through the Workshop user picker: the management API redeems the ticket and takes the
  recipient's account IDs from their Context verifiers (`getAccountId`), never from the browser, and
  grants all of that person's accounts together.
- Losing write access revokes the git mirror tokens that account minted, and tokens from before
  sharing count as the creator's; the collection serializes grant changes, token minting, and
  deletion so none can race another, and retries a failed revocation from an alarm.
- Disconnecting marks the account's library first, so a share racing it is refused rather than left
  behind.

## Account and app

Its `GatekeeperVendor` entrypoint (bound as `GATEKEEPER_CONTEXT`) declares `autoProvisionsAccount` and
mints a `ContextAccount` via `createAccount()` (no user identity is passed in; the account keys its
private data by its own generated `accountId`). The account exposes the agent read session
(`getSession()`), collection discovery metadata (`getAgentCatalog()`), and a management UI
(`startAppUi({ isAdmin })`). The UI is a single-file React SPA in `app/` (Vite + Tailwind + Kumo)
bundled by `build-app.ts` into `src/generated/app.txt`.

The Workshop shows the app in a frame sandboxed with `allow-scripts allow-modals` and no
`allow-forms` (`SandboxedGatekeeperApp` in `workshop-frontend`). In it a browser submits no
form and fires no `submit` event, so a `<form onSubmit>` does nothing (seen in Chromium 150,
2026-12-02). Save from a button's click, and from Enter in a one-line field. A component test
in jsdom and a Vite preview of `app/` have no sandbox: `MemoryPage.test.tsx` takes the
`submit` event away to stand in for it, and only the running Workshop shows the real frame.

## Memory

Memory is a short private list of facts about an account's owner, which the Workshop loads into
that person's own chats (`plans/memory.md`). Its code is `src/memory.ts` (the checks, the read and
the write every caller shares) and `src/memory-actions.ts` (how an agent's save is planned and
queued).

### Where it lives

- One **guarded collection** per account, a document per entry, the key as the path. Each write
  of an entry gives it a new revision (a UUID), which names that one version of that entry. A
  change names the version it was made against by key and revision, and applies to no other,
  also after Memory was turned off and on. The collection has a revision of its own (a new UUID
  with every change) that names the list's state.
- `UserLibraryDurableObject` holds whether Memory is on (it is by default), a **generation**, and
  the only reference to the collection, which is in neither library index.
- The Memory actions an agent queued are kept per workspace, in the `ContextGatekeeper` facet's
  journal. Deleting Memory does not delete them, nor the workspace's activity log.

### The guards

- `ContextCollectionDurableObject.getAccess()` reports a guarded collection with no role for
  anyone, and `collection-access.ts` gives it no permission. Every `ContextApiImpl` method that
  names a collection therefore answers as for a collection that does not exist, and
  `ContextVerifier.hasCollectionsAccess()` answers false.
- Inside the collection, sharing, role changes, everyone-can-view, git tokens, metadata and
  document writes all refuse it, and `search`, `listContextDocuments`, `getContextDocument` and
  `listAgentSkills` return nothing. A new collection method must do the same: check `#guarded()`,
  or go through `getAccess()`.
- Entries leave only through `readMemory`, `writeMemory` and `deleteMemory`, each of which checks
  the owner's account ID and the generation the collection was created under.

### Lifecycle

- The collection is created on the first save: initialized first, then its reference published in
  one step that checks again that Memory is on, in the same generation and without a collection
  (`ensureMemoryCollection`). A creation that loses is deleted.
- Turning Memory off, and `beginDisconnect()`, drop the reference, start a new generation and queue
  the collection for deletion. The library deletes it and retries from its alarm, so the deletion
  does not depend on `ContextAccount.revoke()` finishing. `finishDisconnect()` keeps the queue
  across its `deleteAll()`.
- A save queued under an earlier generation fails for good. Only the owner turning Memory on lets
  a save create a collection again.

### The order of checks, and why

Memory is private to its owner, and only the Workshop knows whether a caller may learn of it
(`ownerPrivate`): a gadget, a hook, a spawned agent and anyone in a shared workspace may not. So
`remember`, `forget` and `proposeAgentMemory`:

1. check what the caller supplied: the key's form, the length, and credential-shaped text;
2. read Memory, with the same calls whatever it holds;
3. before any outcome that depends on what they read, get the Workshop's decision. A new key that
   fits goes straight to `submitAction()`. Every other outcome (a duplicate, a replacement, a
   removal, a limit, Memory off) authorizes an `ownerPrivate` observation first.

A refused caller gets the Workshop's refusal and nothing else. Do not add a return, a throw or
extra work that depends on Memory before step 3. `/remember` authorizes no read: it always
submits, and a limit or Memory being off fails the action when it is applied. Its approval card
stays in the activity log of a workspace that may never take an owner-private read, where a
later `build` member reads it with no disclosure. So the key on the card is made from the typed
text and a random token (`randomMemoryKeyFor`), never from the keys Memory holds, and a key
that an entry already has fails the action when it is applied.

Applying is one transaction in the collection. It records the action's operation ID with the
write, so an apply the Workshop repeats writes once; it checks the generation and the revision
the action saw, and enforces the limits again. A stale revision or an old generation fails for
good (`ActionApplyError`); a full or turned-off Memory is an ordinary error the owner can clear
and retry. Neither action implements revert: a revert runs for whoever may revert in the
workspace, which after a disclosure is not only the owner. So a removal is not `autoApprovable`:
no standing rule applies it, and the owner approves each one. A save is `autoApprovable`, also
when it replaces an entry: that is an edit, and the save's description (`Replaces`) keeps the
replaced text in the workspace's activity log. The Workshop applies a connection's actions in
order and never past one that waits for a person, so while a removal waits (or a save the
Workshop proposed itself, which always asks), the saves queued after it in that workspace wait
too, rule or no rule.

The owner's own edits on the Memory page (`app/memory/`, `ContextApi.getMemory()` and the methods
after it) are not actions. They apply the same limits and checks and write at once. An edit or a
removal sends the revision of the entry as the page showed it when the owner began
(`MemoryEntryRow`), not the newest one the page holds: another row's save refreshes the list,
and the owner has not seen what that brought. Turning Memory off names no revision. It deletes
the list whatever it holds.
