# Sharing

Gadgets supports sharing gadgets with other users. There are two sharing mechanisms:

1. **Collaborators** -- granting other users direct access to a gadget, so they can work on it alongside the owner. (Covered in this file.)
2. **Blueprints** -- sharing a snapshot of a gadget's source code, so others can create independent gadgets from it. (Documented elsewhere.)

This document describes the collaborator system.

## Collaborators

A collaborator is a user who has direct access to a workspace they do not own. Each collaborator holds **access** made of grants:

- **`build`** -- full access to the workspace: edit code, use the AI chat, manage bindings, and interact with every gadget's UI -- the same as the owner, modulo the owner-only exceptions below.
- **`use` of one gadget** -- may only render and interact with that gadget's deployed UI: live, through observer verification, or, for a view grant, only as a static snapshot. A collaborator can hold any number of these, granted independently. Concretely, a `use` collaborator may call `getUiBundle()`, `connectToGadget()`, `getExportFormats()` and `export()` against the mainline code of a gadget they hold (`chatId` must be omitted), ask whether they may only view it via `isViewOnly()`, open a static snapshot of a gadget they may only view via `getGadgetSnapshot()` (see "Static snapshots"), read basic workspace metadata via `getMetadata()`/`subscribeToMetadata()` (restricted to `id`/`title`/`owner`/`role`), list the gadgets they hold via `subscribeToWorkpieces()`, and call `subscribeToPresence()` to see active viewers' names, profile IDs, and roles. Every other `Overseer` method throws `Unauthorized`, with two exceptions: `subscribeToConsoleLogs()` and `subscribeToActions()` return inert subscriptions that never deliver data (no console logs; an empty, immediately-`ready()` action log). The editor opens both speculatively from top-level hooks before switching to the use-only view, so resolving them quietly avoids spurious client-side errors while still revealing nothing else. What the gadget does through a connection while a `use` collaborator has it open, or within a minute after, is held for a `build` user's review instead of applying at once (see "Staging" in `plans/forking-reality.md`): the Workshop cannot yet tell whose request a gadget is serving.

New grants are `build` on the whole workspace or `use` of a single gadget (`CollaboratorGrant`: `"workspace"`, `{gadgetId}`, or `{gadgetId, mode: "view"}` to view only the gadget's snapshot). Before gadgets were shared individually, `use` was granted on the whole workspace; each such grant has since been frozen to the gadgets its workspace then held (see "Frozen workspace-wide `use`" below). A collaborator's effective access (`CollaboratorAccess`) is `{role: "build"}` or `{role: "use", gadgetIds, viewOnly?}`, where `viewOnly` lists the gadgets none of whose grants is a live one: a live grant of a gadget covers a view grant of it, so holding both is holding it live.

`build` collaborators differ from the owner in a few ways:

- **Cannot delete the gadget.** Only the owner can do this.
- **Use their own AI models.** When a collaborator engages AI chat, the model is resolved from their own account (BYOK billing goes to whoever prompted the AI, not the gadget owner).
- **Use their own connected accounts for bindings.** When a collaborator adds a gatekeeper binding, it connects through that collaborator's third-party accounts, not the owner's. This prevents collaborators from gaining access to the owner's accounts beyond what the gadget's existing bindings already expose.
- **Same removal authority.** Any `build` collaborator can remove anyone but the owner, or change what they hold of a gadget. Nothing is transitive, so removing someone takes nobody else's access (see "Removals and access changes" below).

Only the owner and `build` collaborators can share (sharing methods are not in the `use` allowlist, and `SharingManager` refuses anyone else). An invitation stays valid when its sharer loses access: grants are not chained to whoever gave them.

### Restricted capability

Authorization is capability-based: `open()` computes the caller's effective access from their grants and the link policies (see "Authorization model") and hands back a different object depending on the result. `build`/owner sessions get the full `OverseerClientInterface`; `use` sessions get a `UseOverseerInterface` that implements the entire `Overseer` interface but throws `Unauthorized` for everything outside the `use` allowlist (except the two inert telemetry subscriptions noted above). Presence is intentionally in the allowlist and exposes active viewers' names, profile IDs, and roles. Because that class `implements Overseer`, any newly-added interface method fails to compile until a developer consciously decides whether `use` callers may invoke it (default-deny).

The `UseOverseerInterface` is a workspace shell: opening it verifies nothing (see "Authorization model"), and it lists only the gadgets the collaborator's access includes. Each gadget is obtained separately through `getGadget(id, configureObservers)`, which re-reads the collaborator's access, refuses a gadget it does not include exactly as it refuses one that doesn't exist, verifies the collaborator as an observer of that one gadget, and only then returns a restricted, mainline-only `UseGadgetClientInterface`.

**Gadget links.** A link to one gadget is `/gadget/<id>-<urlId>`, its workspace's id and the gadget's link id joined by a dash, which opens it with `AuthenticatedApi.openGadget(id, urlId, shareKey?)`. A gadget's share dialog copies links of this form, and both UIs serve them at that same address, opening the gadget and nothing else of the workspace, at the spot `?at=` names. The `urlId` is the gadget's link id (`GadgetSummary.urlId`): 64 random bits as 16 hex digits, given to the gadget when it is made and fixed for its life, so a link says nothing of how many gadgets the workspace holds or in what order they were made. It holds no dash, so the frontend splits the path at its last one. It is not a credential: opening the gadget still takes a grant of it. That open hands every collaborator but the owner a `UseOverseerInterface` scoped to that gadget, `build` ones included: it lists the gadget only if their access includes it, and `getGadget()`, `isViewOnly()` and `getGadgetSnapshot()` refuse every other id as missing. A link id naming no gadget in the workspace opens such a session scoped to none, which lists and opens nothing, exactly as for a gadget the collaborator doesn't hold. So a gadget link keeps opening its gadget, live or as its snapshot (see "Static snapshots"), after its recipient is given the workspace, even when connections only the rest of the workspace reaches would keep them out of the editor. Reads are checked against such a session, whatever its holder's role, only as far as the gadget it holds, and against none before it gets one; a `use` collaborator's workspace shell is checked for every gadget their access includes (see docs/observers.md). The owner gets their full `OverseerClientInterface`, and the frontend sends them on to the editor (the experimental UI, to the gadget's own page), opened on the gadget the link names once the listing shows which that is, at the same spot. A visit by link leaves the editor's saved pane for the workspace as it was. `/workspace/<id>?w=<gadgetId>` opens the whole workspace on a gadget by its `WorkpieceId`. (`/gadget/<id>` without a link id is the legacy workspace URL, from when each workspace held one gadget: both UIs redirect it to `/workspace/<id>`, keeping its search and fragment.)

The use-only UI keeps the workspace shell and gadget picker available while admission waits for connected-account choices. It starts a new gadget's UI bundle load only after admission succeeds, so time spent choosing accounts does not consume the bundle timeout. Cancelling or denying admission leaves that gadget retryable without preventing selection of another one; a late response from an abandoned admission cannot replace the current gadget. Re-admitting the gadget on screen after a reconnect keeps its UI mounted while the replacement capability is obtained; a gadget the collaborator switches back to mounts only once it is admitted again.

### Static snapshots

`Overseer.getGadgetSnapshot(id)` opens a `GadgetSnapshotClient`: a private copy of the gadget's facet storage (`ctx.facets.clone()`), served by the gadget's mainline code as of the copy. It is offered to the owner and `build` collaborators (the share dialog previews it), and to a `use` collaborator only for a gadget they may only view; one who holds the gadget live is refused it exactly as for a gadget that doesn't exist, and must open the live gadget through verification. There is no fallback between the two: the use-only view asks `isViewOnly(id)` and opens a view-only gadget as a snapshot, with no account prompt and no way to verify, and any other gadget live through `getGadget()`, whose failed or cancelled verification offers only a retry. The view marks a snapshot as one, shows when it was taken, and offers a refresh. A refresh re-reads access, so a view grant widened to a live one stops refreshing.

Connections whose resource creation is still pending require no account until that creation is approved.

A snapshot reaches nothing the gadget can, which is why opening one verifies nobody as an observer and counts as no session holding the gadget (so widening the gadget's scope doesn't restart the workspace for it):

- **No bindings or network.** Its worker has an empty `env` (not even `GADGET`), `globalOutbound: null`, and no tail.
- **No stored capabilities.** Its worker lacks `allow_irrevocable_stub_storage`, so a binding or persistent stub the gadget stored fails to load from the copy rather than reaching what the gadget can. No stub to it is minted by `ctx.restore()`, so it can't mint persistent stubs either.
- **Writes stay in the copy.** Neither side sees the other's later writes. `refresh()` re-checks access, then replaces the copy (and its code) with a new one, discarding what the viewer wrote; stubs from earlier `connectToGadget()` calls stop working.
- **Mainline only.** `getUiBundle()`, `connectToGadget()`, `getExportFormats()` and `export()` run the snapshot's own code and copy, and throw unless `chatId` is omitted. `GadgetSnapshotClient` has none of `GadgetClient`'s other methods.
- **Told it is a snapshot.** client.js reads `globalThis.gadgetRenderMode === "snapshot"`, set before any of its modules evaluate, in the Workshop and in a browser-mode export of the snapshot; for the live gadget it is not defined. It is a hint for presenting a read-only UI, not a boundary: the copy's isolation is what the server enforces.

What a snapshot does expose is the gadget's stored state, which may hold data the gadget read through its connections: sharing a view of a gadget shares its stored state, unverified. Verification guards use of the live gadget's bindings, and every open through a live grant; it does not guard disclosure of stored data through a view grant. While that grant remains valid, its holder may repeatedly refresh to obtain subsequently stored data, including data they could not read directly. Snapshots prevent live capability use; they do not prevent ongoing disclosure through refreshed copies.

Each snapshot's facet is recorded in `gadgetSnapshots` before it is cloned, and deleted when its capability is disposed or its gadget is deleted; the next Overseer instance deletes any left behind, so a revocation restart (see "Terminating live sessions") ends every snapshot along with the sessions holding them.

A deployment admin can forbid snapshot sharing (**Allow view-only gadget sharing** on the admin Access tab; `AdminConfig.snapshotSharingEnabled`, default on, exposed as `ServerConfig.snapshotSharingEnabled`). While it is off, the Overseer refuses every new view grant (`addCollaborator()` with `mode: "view"`, `changeCollaboratorAccess(..., "view")`, and `setLinkPolicy(..., "view")`), and every `getGadgetSnapshot()` and `refresh()`, the owner's preview included. Each refusal carries `SNAPSHOT_SHARING_ERROR_CODES.disabled`, which the Workshop shows as the switch being off; since the server decides, a view-only collaborator's Try again opens the snapshot once the switch is back on, whatever `ServerConfig` the client loaded. View grants already made are kept, so a view-only collaborator still lists the gadget but cannot open it, and they open again once the switch is back on; since view-only collaborators are not observers, a dormant view grant affects nothing else. A snapshot already open keeps its copy until it is disposed or the workspace restarts. A "view" link policy already on stays on but admits nobody new, since opening the snapshot is what records its link grant.

The share dialog follows the switch only as far as it knows it: it reads `ServerConfig` when the Workshop connects or reconnects. Once it has the setting, it offers only "Can use", for invitations and the link, and hides the snapshot card; a "Can view" picked before then is kept and sends nothing until "Can use" is picked.

With snapshot sharing off, dormant viewers don't count as recipients for the plain gadget URL. If a snapshot is already open, a refused refresh explains that an administrator turned sharing off and leaves the existing copy on screen.

#### Security decision: unverified viewers see stored state

Static snapshots relax the observer invariant ([Observer verification](./observers.md)) for view grants. That invariant says a user who can't read restricted data the gadget read may not interact with the gadget. For a view grant, it guards nothing: the holder never interacts with the live gadget. A live grant keeps the invariant whole. This is an intentional security-model change, not a missing check.

- **Change.** A collaborator given a gadget's snapshot can see its stored state without verifying as an observer. Before snapshots, verification also guarded stored data, because a gadget can store what it observed and show it later.
- **Reason.** A sharer can show what a gadget shows to people who lack a matching connected account, or whose account can't read everything the gadget read. The reason this disclosure is acceptable is a policy position, not a technical one: sharing a gadget's snapshot shares what it has stored, which the sharer chose per grant ("Can view"). Having no live capabilities limits what a snapshot can *reach*; it does not make the stored data safe to *disclose*.
- **Status.** Shipped and in production.
- **Accepted risk.** A snapshot holder may see data the owner read through the owner's accounts, such as mail or files, that they couldn't read directly, including subsequently stored data obtained through repeated refreshes. Gadgets shared live, including every one shared before snapshots existed, disclose nothing this way.
- **Limits.** Each copy discloses the gadget's stored state as of the copy; it has no bindings, network access, or usable stored or persistent capabilities, and cannot read subsequent changes to the live gadget. Refreshing replaces it with a new copy under the same restrictions, without observer verification. The copy is deleted when its snapshot capability is disposed, its gadget is deleted, or the workspace restarts. A change that lets a snapshot reach more than its copied storage needs its own security decision.
- **Alternatives rejected.**
  - *Verify before creating or refreshing a snapshot.* This keeps the invariant, but a viewer who can't verify gets nothing, which removes the reason for snapshots.
  - *Fall back to a snapshot when a live grant's holder can't verify.* Every live share would then disclose stored state to anyone it reaches, verified or not, without the sharer choosing it.
  - *Stop verifying a live grant's historical requirements*, the connections a gadget it reaches once read item IDs through but no longer binds (`ObserverLedger.gadgetProducers`). This would extend the stored-state exception to live grants, but it is kept for two reasons. While **Allow view-only gadget sharing** is off, these requirements are the only check on that stored data. And until a per-call edge check lands, a live gadget may keep reaching an unbound connection through a retained binding loopback ([Observer verification](./observers.md), "Known gap"), which a snapshot cannot.

### Adding collaborators

There are two ways to grant someone collaborator access:

**Invitation.** The owner or a `build` collaborator enters a username (an email address on OAuth/CF Access deployments; a normalized alphanumeric handle on password deployments) in one of the two sharing dialogs, which fixes what it grants: **Invite to workspace** grants the workspace (`build`), and **Share gadget**, in the gadget pane, grants that one gadget, live ("Can use") or as a snapshot only ("Can view"), as the sharer picks in the menu beside **Invite**. The system looks up the corresponding user account; if it exists, `addCollaborator(username, grant)` gives them an *invitation* from the caller, creating their collaborator record if needed. The target user does not receive an in-product notification -- the sharer is expected to send them the target's URL or tell them out of band. Each dialog lists who holds what it grants: the workspace's members, or the people given the gadget, each labeled with whether they can use it or only view its snapshot and with how they got it (invited by whom, or through the link: `CollaboratorInfo.grants`), beneath a reminder that every workspace member can edit it. In a gadget's dialog that label is a menu: "Can use" and "Can view" call `changeCollaboratorAccess(profileId, gadgetId, mode)`, which sets what they hold of the gadget to exactly that, as an invitation from the caller. Removing someone from a gadget's dialog removes only their grants of that gadget. Once someone, or the link, can only view a gadget, its dialog shows a **Viewers can see a snapshot** card below the people list, which opens a page previewing the snapshot (see "Static snapshots") with a button that asks the agent to make the gadget work without its connections. The footer's **Protected resources** pill opens a page listing the connections a recipient of the full gadget must verify with their own account (`listObserverRequirements`).

In **Share gadget**, **Protected resources** stays available when composing a view-only invitation or link policy. The tree explains what live recipients must verify: direct bindings, resources reached through agent spawners and their bound gadgets, enabled hooks, and connections still in scope because of historical requirements. A resource can appear on more than one branch but counts once. The routes are representative, not exhaustive (`ObserverBindingNeed.paths`): a route through a spawner or gadget the same branch already passes through is not shown, so removing a shown route may leave a resource in scope. Snapshot viewers are not verified against these connections. **Invite to workspace** keeps a flat list.

**Link.** Each target -- the workspace, or one gadget -- has exactly one link: its own URL (`/workspace/<id>`, or for a gadget its gadget link, `/gadget/<id>-<urlId>`; see "Gadget links" above). There is no secret in it. What opening it gives is the target's *link policy* (`LinkPolicyRecord` in `storage-schema/overseer-storage.ts`, keyed by `linkPolicyKey(target)`): off (the default: the URL admits nobody who isn't already a collaborator), or on with a `LinkAccess`: `"join"` for the workspace (`build`), `"use"` or `"view"` for a gadget. While a policy is on it admits anyone signed in who has the URL; the server cannot tell who that is, so it admits whoever has ever seen it. `setLinkPolicy(target, access, keepUsers)` sets it (owner or `build` collaborators; one policy per target, recording no setter), and `listLinkPolicies()` lists those that are on. The classic dialog presents it as an **Anyone with link** row ("Signed in to Cloudflare OS"; "Requires invite" when off), the experimental one as **General access** ("Restricted" when off), and both copy the URL as is.

**Share links.** Before link policies, each sharer made share links: the target's URL with a secret key in a `#share=<key>` fragment, giving whoever redeems the key a fixed grant of the workspace or of some gadgets (`ShareLinkRecord`; only the key's hash is stored). None can be made anymore. Those already shared keep working: redeeming one (`openWorkspace(id, shareKey)` or `openGadget(id, urlId, shareKey)`) gives a `shareLink` grant naming the link (`CollaboratorGrantInfo`), kept until the link is deleted. `listShareLinks()` lists them, `newShareLinkKey(linkId)` mints another key so the link can be copied again, and `revokeShareLink(linkId, keepUsers)` deletes it with its keys and grants. A link admits nobody while its creator is neither the owner nor a `build` collaborator, or while `ownerInvitesOnly` is set.

Opening a workspace is `openWorkspace(id, shareKey?, configureObservers?)`, whether the caller is the owner, a collaborator, or someone a policy admits; `shareKey` is given only for a legacy share link.

### Link grants

Someone a policy admits becomes a collaborator holding a *link grant* (`LinkGrant`; `via: "link"` in `CollaboratorGrantInfo`) of what it gave them, recorded only once their admission succeeded (`SharingManager.recordLinkAdmission`, which re-checks in the same synchronous step as the write that the policy still gives it):

- **The workspace's link** is recorded inside `open()` (`OverseerImpl.authorizeCollaborator` with `viaLinkFor`), after they are verified as an observer of the workspace. A failed or cancelled verification records nothing.
- **A gadget's link** is recorded on their first `getGadget()` (after observer verification of that gadget) or, for a "view" policy, their first `getGadgetSnapshot()`. Opening the workspace shell alone records nothing.

Nothing is recorded if their stored access already covers what the policy gives. A link grant lasts only while its policy stays on:

- **Off** deletes every link grant of that target; people who came in only by the link lose it, and can't get back in until the policy is turned on again or they are invited.
- **Narrowed** (a gadget's `use` to `view`) narrows those grants to match.
- **Widened** (`view` to `use`) widens nobody until they reopen the link, which re-records their grant at the new level.

While a policy is on, removing someone it admits means little: they get back in by opening the URL again. To keep someone out, turn the policy off (keeping whoever should stay).

### keepUsers on policy changes

`previewSetLinkPolicy(target, access)` returns the collaborators whose access the change would narrow, so a dialog can ask which to keep. `setLinkPolicy(target, access, keepUsers)` gives each kept person invitations from the caller restoring exactly what they lost; `"everyone"` keeps all of them, computed in the same synchronous step as the change, so that someone the link admitted a moment before is kept too. The Workshop dialogs pass `"everyone"`: turning a link off or narrowing it stops new people, and converts those already in to invitations.

### Home page behavior

A shared workspace does not appear on a collaborator's home page until they first open it. At that point, a record is created in the collaborator's user account (via `UserDurableObject.recordSharedWorkspaceOpen()`), storing a cached copy of the workspace's title and the owner's profile. The `lastActive` timestamp is updated each time they open the workspace.

Shared workspaces appear in the same list as owned workspaces on the home page, distinguished by showing the owner's name in the "Owner" column. Collaborators can dismiss a shared workspace from their home page (removing the record from their user account), but this does not revoke their access -- if they open the workspace again via its URL, it reappears.

When a collaborator's access is revoked, the stale record remains on their home page (we don't proactively reach into their account to remove it). The next time they try to open it, `open()` returns a workspace access-denied error and the client tells them they no longer have access without showing the workspace name or other metadata. They can dismiss the dead entry manually.

## Grants

Each collaborator record (`CollaboratorRecord`) holds two lists:

- **Invitations** (`InvitedGrant`): a grant plus who last set it (`by`) and when; at most one per target. `addCollaborator` never narrows: a grant their invitations already cover changes nothing, and otherwise it replaces their invitation to that target, as the caller's. `changeCollaboratorAccess` sets one gadget's invitation to exactly `use` or `view`, and drops their link grant of it.
- **Link grants** (`LinkGrant`): see "Link grants" above; at most one per target.

`listCollaborators()` reports both as `CollaboratorInfo.grants`. A record left with neither is deleted.

### Effective access

A collaborator's **effective access** (`SharingManager.computeEffectiveAccess`) is the union of the grants that count (`#countedGrants`): every invitation and every link grant, except that once `ownerInvitesOnly` is set only the owner's invitations count. The union treats `build` as covering every gadget and each gadget as independent; a live grant of a gadget covers a view grant of it. A grant of a gadget that no longer exists (or is still provisional to a chat) confers nothing. Effective access is computed live, never denormalized into storage. The owner is never stored in the collaborators table and always has `build`.

Nothing is transitive: an invitation counts whatever has happened to its sharer since. Removing Bob leaves Carol, whom Bob invited, exactly as she was.

At open time, access is widened further by what every policy that is on gives anyone (`getAdmissibleAccess`); see "Authorization model".

### Frozen workspace-wide `use`

Before gadgets were shared individually, grants of `use` named no gadget: `use` of every gadget in the workspace, including gadgets created afterwards. Storage schema version 7 (`migrateToFrozenGadgetGrants` in `storage-schema/overseer-migrations.ts`) froze each one to the gadgets its workspace held when it migrated -- its permanent gadgets, not those still provisional to a chat -- so that a gadget created since is shared only on purpose. Version 12 (below) turned those into one invitation per gadget. No grant of every gadget, or of several at once, can be made: the sharing RPCs take only `"workspace"`, `{gadgetId}` or `{gadgetId, mode: "view"}`.

### Migration from the permission graph (v11 → v12)

Until schema version 12, access was a graph of permission edges (direct adds and share-link redemptions) reachable from the owner through `build` sharers, with secret-key share links. `migrateToLinkPolicies` in `storage-schema/overseer-migrations.ts` replaces it in one transaction:

- Each collaborator keeps exactly the access the graph gave them, frozen as invitations, one per target. An invitation is the owner's when an owner edge gave it (so `ownerInvitesOnly` keeps it), otherwise that of the sharer, or link creator, who gave it.
- Grants the graph no longer counted -- a removed or unreachable collaborator's, a revoked link's, those of a sharer without `build`, those of gadgets that can't be shared -- are dropped, along with collaborators left with none.
- Every share link and key is deleted. An old `#share=` URL now acts as the plain URL.
- No link policy is created: every target's link starts off, and admits nobody new until someone turns it on.

It is asynchronous only to learn the owner's `profile.id` (the graph's root) from the owner's account, and asks only for a workspace that has a graph.

## Removals and access changes

`removeCollaborator(profileId, gadgetId?)` deletes every grant the collaborator holds, or with `gadgetId` only their grants of that gadget (grants of the workspace are unaffected). Their link grants go too, so a policy still on admits them again if they reopen its URL. Any `build` collaborator may remove anyone but the owner; nobody else is affected. `changeCollaboratorAccess` narrows or widens one gadget.

Each mutation returns the `AffectedCollaborator`s whose access narrowed (`affectedSince`, diffing effective access captured before the change against after), each with `oldAccess` and `newAccess` (`null` meaning full removal). Removals and access changes affect only their target, so they have no preview; policy changes can narrow many people, which is what `previewSetLinkPolicy` is for.

## Resource isolation between collaborators

Collaborators share the gadget's code, storage, and AI chat history, but certain resources are scoped to individual users:

- **AI model bindings** resolve from the account of whoever created the binding. This is baked in at binding creation time for AI model gatekeepers (the full `AiModelConfig` including API key is stored in the binding props). For agent spawners, the creating user's DO ID is stored in `AgentSpawnerBindingProps.creatorUserId` so the model can be resolved at trigger time from the correct account.
- **Gatekeeper bindings** connect through the third-party accounts of whoever created them (`OverseerClientInterface.newGatekeeper()` calls `clientUser.getGatekeeperClassFor()` rather than `owner.getGatekeeperClassFor()`, and a resource the agent creates with `createExternalResource` is created in the account its approver chooses).

This means no collaborator implicitly gains access to another user's connected third-party accounts.

## Authorization model

Authorization is enforced at `open()`: the method computes the caller's admissible access (`SharingManager.getAdmissibleAccess()`): their effective access, widened by what every link policy that is on gives anyone, the owner always `build`. Only an open uses admissible access; anything acting for a collaborator without them opening a link, such as a resumed agent turn, uses stored access alone (`getEffectiveAccess()`). A caller with no access receives `WORKSPACE_ACCESS_DENIED`, while an uninitialized or deleted gadget receives `WORKSPACE_NOT_FOUND`. This distinction acknowledges that an initialized workspace exists, but the denial exposes no workspace name, owner, or content. Otherwise the access selects which capability is returned (full `OverseerClientInterface` for `build`/owner, restricted `UseOverseerInterface` for `use`). (Note: `UseOverseerInterface` still throws `Unauthorized` when a *valid* `use` collaborator calls a `build`-only method -- that's a different case, where existence is already known and only the operation is denied.)

A `build` collaborator is verified as an observer of everything the workspace has read inside `open()`. A `use` collaborator is not: the shell `open()` hands them shows nothing any gadget has read. Instead, `UseOverseerInterface.getGadget(id, configureObservers)` (`OverseerImpl.authorizeGadget`) checks their admissible access includes that gadget and that it can be opened, and verifies them as an observer of what *that gadget* reaches (see docs/observers.md, "Grant-based breadth of verification"). Each gadget is verified on its own: someone given gadgets A and B who can't verify B still opens A, and failing B leaves an A they already hold alone. Requirements reported as `ObservationDescription.subresources` record which gadget read what and are checked only for the contexts that gadget reaches. This is additive: every in-scope connection still runs `addObserver()`, and its `excludeObservers` still applies connection-wide, so two gadgets sharing a connection may still constrain each other's collaborators through the gatekeeper's own checks, including reads that omit `subresources` and history from before it began reporting them.

Verification learns what verifies a collaborator for a connection, an account of its vendor or a verifier the Workshop mints, from the connection's `creationSpec`. Every connection records one: the Workshop has recorded it since 2026-03-03, during early alpha testing of Cloudflare OS, and supports no connection created before then.

Because access is recomputed on every `open()` and `getGadget()`, the live computation is the *sole* source of truth for access: deleting a grant is enough to deny it.

Someone admitted by a policy goes through the same gate, and their link grant is written only once it has passed (see "Link grants"), so a person whose verification fails or is refused is never listed as a collaborator.

Deployment admins can inspect a workspace outside sharing: `AdminApi.inspectWorkspace()` mints a read-only `AdminWorkspaceView` through `openForAdmin()`, which never consults grants or link policies, adds no collaborator and joins no session. It is a deliberate exception, bounded by an environment-set access cap and an audit recorded before anything an admin reads leaves the server; see [admin-access.md](admin-access.md). The view returns metadata; a workspace's content is returned only under a live grant, given by the workspace's owner or by a second admin's approval, where the operator has raised the cap to `content`, and a grant adds no collaborator either.

### `ownerInvitesOnly`

A gatekeeper whose data source requires each recipient to be granted access individually can mark an observation `ownerInvitesOnly` (`ObservationDescription` in `packages/workshop-shared/src/gatekeeper.ts`, typically alongside `containsRestrictedData`). Once any such observation is authorized, the Overseer permanently sets the `ownerInvitesOnly` storage flag (in `authorizeObservation`, after the exclusion gate, so a refused observation sets nothing). From then on, **only the owner's invitations count**: `#countedGrants` skips every link grant and every invitation from anyone but the owner, and `listLinkPolicies()` (and so `getAdmissibleAccess`) returns nothing. Because every access decision derives from that, `open()`, `getGadget()`, `listCollaborators`, and the previews agree without further checks. The flag covers the whole workspace: an owner invitation to gadget A still grants only A.

- **Storage follows.** In the same synchronous step as setting the flag, `SharingManager.applyOwnerInvitesOnly` deletes every link policy, every link grant, and every invitation but the owner's, then collaborators left with none.
- **The workspace restarts if anyone lost access.** `authorizeObservation` snapshots effective access before setting the flag, diffs it afterwards, and if anyone's access narrowed schedules the same restart as a revocation (see below), then tears down their observer records and cached listings best-effort without making the observation wait.
- **The owner can re-add them.** An owner invitation counts, and they open after passing verification like anyone else.
- **Links stay off.** `setLinkPolicy` refuses anything but `null`, so every target's URL admits only collaborators.
- **Owner-only invitations.** `addCollaborator` and `changeCollaboratorAccess` throw for non-owners, whose grants would count for nothing. Removal is still open to `build` collaborators.

`WorkspaceMetadata.ownerInvitesOnly` reports the flag, and the share dialogs show the link as off and unchangeable (and, for non-owners, hide the invite box).

The policy lives in the Overseer, which passes it into `SharingManager` as a hook. Each grant and each link admission checks it in the same synchronous step as its storage write, so an observation that sets the flag mid-call cannot slip a grant through.

**Residual:** the observation that sets the flag is delivered to the gatekeeper's caller before the restart lands (~100ms later), so a session held by someone who is about to lose access stays live for that window.

### Terminating live sessions on revocation or scope growth

Authorization is only checked at `open()` and `getGadget()`, so a session that is *already* open is not re-checked per message. Without intervention, a collaborator who was just removed or narrowed could keep using their live session until something else disconnected them. To close this gap, `removeCollaborator`, `changeCollaboratorAccess` and `setLinkPolicy` (and `authorizeObservation`, when setting `ownerInvitesOnly` revokes access) proactively restart the gadget's Overseer DO via `ctx.abort()` whenever the change actually narrowed someone's access (i.e. the returned `AffectedCollaborator[]` is non-empty; no-op changes and kept users don't restart). Aborting forcibly disconnects every client; each reconnects and re-runs `open()`, which re-evaluates the changed grants and policies -- sending removed users to the terminal access-denied page and handing narrowed users their reduced capability (the editor swaps to the `use` view automatically based on `metadata.role`, and a `use` shell lists only the gadgets still held). A removed user whom a policy that is still on admits is let back in by that reconnect, as reopening the URL would. Since removals are rare (and DOs restart unpredictably anyway, so reconnects are already cheap), the disruption is acceptable. A narrowed collaborator's cached Outputs index is narrowed to the gadgets they still hold through the same journal as their role and the rest of the workspace listing (`pendingUserUpdates`), even when the role stays the same, and retried from the alarm until their User DO has taken it. Their outputs are read when sent, under their access as it stands then, and every send carries the workspace's listing revision, which each delivery pass advances; their User DO takes outputs only from a revision newer than any it has taken, so outputs read under their wider access before the narrowing cannot land after it, even from a push that timed out but was still in flight. A collaborator re-admitted after removal starts their listing at the revision current when `open()` re-checked their access, so nothing read before that lands either.

Two precautions surround the abort (`OverseerImpl.scheduleAccessRestart`): the change is flushed with `ctx.storage.sync()` first (because `ctx.abort()` does not respect the output gate, a restart could otherwise come back with the change lost), and the abort is delayed ~100ms so the triggering RPC's response reaches the caller -- typically the owner, who is also connected -- before their own connection drops. The disconnect reaches the browser through the existing `notifyClosed` plumbing: when the Overseer DO aborts, the per-session `notifyClosed` stub is disposed without being called, which `AuthenticatedApiImpl` treats as a lost connection and reacts to by killing the browser WebSocket, forcing a reconnect.

The abort also lands later than the ~100ms delay alone suggests: the revocation handlers first await the observer teardown (`tearDownLostObservers`, a per-collaborator `removeObserver` fan-out) and the listing refresh (`refreshAffectedCollaboratorListings`, chunked cross-DO round trips), so the removed users' sessions stay live and watching for a window that scales with collaborator and gatekeeper count.

Granting or widening access never strands anyone: a live session's capability is fixed at open, so a `use` collaborator promoted to `build` still holds `UseOverseerInterface` until they re-open, and one given another gadget sees it listed after they re-open (`getGadget` re-reads access, so they can get it sooner by id). Nobody is newly excluded from anything.

The same abort serves a second purpose, though, and there the trigger is a *grant*: per-connection observer verification (see docs/observers.md) also runs only at `open()` and `getGadget()` (only reads that report `subresources` are also checked as they happen), so widening what a collaborator must be verified against leaves their live session holding access they were never verified for. `OverseerImpl.#restartIfSessionsAffected` restarts the workspace whenever that happens -- a connection is added, one is bound into a gadget, an agent spawner bound into a gadget exposes another gadget (whose recorded history the first gadget's holders were never verified against), or a merge promotes such a binding -- so every client re-opens and re-runs `ensureObserver` at the new scope. It is a no-op unless a collaborator session holding what widened is live -- a `build` session for a new connection, a session holding the gadget for a gadget's widening -- since severing sessions is all a restart does, so a solo workspace, or one whose collaborators are all disconnected or hold only other gadgets, is never disturbed. See docs/observers.md, "Restarting when verification scope widens", for the full trigger list and the reasoning about what deliberately does *not* trigger it.

The abort has a third use, unrelated to access. A workspace can get stuck with every call it makes to a User DO failing on "Subrequest depth limit exceeded. This request looped back into the Workers runtime too many times." until its Overseer DO is replaced. When one of the workspace's own User DO calls is rejected with that error, `OverseerImpl.restartIfLoopLimited` schedules the same restart, at most once per instance and never in an instance's first 60 seconds. The rejected call still fails. Errors thrown by gadgets, agents or gatekeeper facets are not checked, so they cannot restart a shared workspace.

## Future work

- **More permission levels.** Beyond `build` and `use` of a gadget, planned levels include: chat-only (can create chats but not merge to mainline) and read-only.
- **Resharing of gadget access.** Allow `use` collaborators to grant the gadgets they hold to others. This would require both exposing sharing methods to `use` sessions and relaxing `SharingManager`'s requirement that sharers hold `build`.
- **Binding-aware access control.** Prohibit adding collaborators when the gadget holds binding permissions that the collaborator lacks, and conversely prohibit adding sensitive bindings when existing collaborators lack the required permissions.
- **Link expiration and usage limits.** A policy is on until someone turns it off.
- **Rotating a link.** The URL is the target's id, so a link that leaked can't be replaced with a fresh one: the only remedy is turning its policy off, which also stops everyone who still needs it (unless kept as invitations).
- **Notifications.** Currently there are no in-product notifications for access grants or revocations.

## Known limitations

Revocations and role changes take effect within seconds -- the revocation restart lands in
~100ms -- and read-side races inside that envelope are accepted by design.

- **A gadget's link reveals its workspace's id.** A gadget's URL is `/workspace/<id>?w=<gadgetId>`,
  and gadget ids are small integers, so anyone holding one gadget's link holds the workspace's
  link too and can guess its other gadgets'. That gives nothing by itself -- each target admits
  only what its own policy gives -- but a workspace or gadget policy turned on later admits
  everyone who ever held any of the workspace's links.
- **A policy admits anyone with the URL.** It can't tell a forwarded URL from one sent on purpose,
  and someone removed while a policy that admits them is on is let back in on their next open.
