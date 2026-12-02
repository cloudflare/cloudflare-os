# Sharing

Gadgets supports sharing gadgets with other users. There are two sharing mechanisms:

1. **Collaborators** -- granting other users direct access to a gadget, so they can work on it alongside the owner. (Covered in this file.)
2. **Blueprints** -- sharing a snapshot of a gadget's source code, so others can create independent gadgets from it. (Documented elsewhere.)

This document describes the collaborator system.

## Collaborators

A collaborator is a user who has direct access to a workspace they do not own. Each collaborator holds **access** made of grants:

- **`build`** -- full access to the workspace: edit code, use the AI chat, manage bindings, and interact with every gadget's UI -- the same as the owner, modulo the owner-only exceptions below.
- **`use` of one gadget** -- may only render and interact with that gadget's deployed UI: live, through observer verification, or, for a view grant, only as a static snapshot. A collaborator can hold any number of these, granted independently. Concretely, a `use` collaborator may call `getUiBundle()`, `connectToGadget()`, `getExportFormats()` and `export()` against the mainline code of a gadget they hold (`chatId` must be omitted), ask whether they may only view it via `isViewOnly()`, open a static snapshot of a gadget they may only view via `getGadgetSnapshot()` (see "Static snapshots"), read basic workspace metadata via `getMetadata()`/`subscribeToMetadata()` (restricted to `id`/`title`/`owner`/`role`), list the gadgets they hold via `subscribeToWorkpieces()`, and call `subscribeToPresence()` to see active viewers' names, profile IDs, and roles. Every other `Overseer` method throws `Unauthorized`, with two exceptions: `subscribeToConsoleLogs()` and `subscribeToActions()` return inert subscriptions that never deliver data (no console logs; an empty, immediately-`ready()` action log). The editor opens both speculatively from top-level hooks before switching to the use-only view, so resolving them quietly avoids spurious client-side errors while still revealing nothing else.

New grants are `build` on the whole workspace or `use` of a single gadget (`CollaboratorGrant`: `"workspace"`, `{gadgetId}`, or `{gadgetId, mode: "view"}` to view only the gadget's snapshot). Before gadgets were shared individually, `use` was granted on the whole workspace; each such grant has since been frozen to the gadgets its workspace then held (see "Frozen workspace-wide `use`" below). A collaborator's effective access (`CollaboratorAccess`) is `{role: "build"}` or `{role: "use", gadgetIds, viewOnly?}`, where `viewOnly` lists the gadgets none of whose grants is a live one: a live grant of a gadget covers a view grant of it, so holding both is holding it live.

`build` collaborators differ from the owner in a few ways:

- **Cannot delete the gadget.** Only the owner can do this.
- **Use their own AI models.** When a collaborator engages AI chat, the model is resolved from their own account (BYOK billing goes to whoever prompted the AI, not the gadget owner).
- **Use their own connected accounts for bindings.** When a collaborator adds a gatekeeper binding, it connects through that collaborator's third-party accounts, not the owner's. This prevents collaborators from gaining access to the owner's accounts beyond what the gadget's existing bindings already expose.
- **Limited revocation authority.** A collaborator can only remove users that they themselves added (see "Permission graph" below).

Only the owner and `build` collaborators can share (sharing methods are not in the `use` allowlist, and the permission graph refuses anyone else). A stored invitation or share link remains active only while its sharer retains `build` access.

### Restricted capability

Authorization is capability-based: `open()` computes the caller's effective access from the permission graph and hands back a different object depending on the result. `build`/owner sessions get the full `OverseerClientInterface`; `use` sessions get a `UseOverseerInterface` that implements the entire `Overseer` interface but throws `Unauthorized` for everything outside the `use` allowlist (except the two inert telemetry subscriptions noted above). Presence is intentionally in the allowlist and exposes active viewers' names, profile IDs, and roles. Because that class `implements Overseer`, any newly-added interface method fails to compile until a developer consciously decides whether `use` callers may invoke it (default-deny).

The `UseOverseerInterface` is a workspace shell: opening it verifies nothing (see "Authorization model"), and it lists only the gadgets the collaborator's access includes. Each gadget is obtained separately through `getGadget(id, configureObservers)`, which re-reads the collaborator's access, refuses a gadget it does not include exactly as it refuses one that doesn't exist, verifies the collaborator as an observer of that one gadget, and only then returns a restricted, mainline-only `UseGadgetClientInterface`.

The use-only UI keeps the workspace shell and gadget picker available while admission waits for connected-account choices. It starts a new gadget's UI bundle load only after admission succeeds, so time spent choosing accounts does not consume the bundle timeout. Cancelling or denying admission leaves that gadget retryable without preventing selection of another one; a late response from an abandoned admission cannot replace the current gadget. Re-admitting the gadget on screen after a reconnect keeps its UI mounted while the replacement capability is obtained; a gadget the collaborator switches back to mounts only once it is admitted again.

### Static snapshots

`Overseer.getGadgetSnapshot(id)` opens a `GadgetSnapshotClient`: a private copy of the gadget's facet storage (`ctx.facets.clone()`), served by the gadget's mainline code as of the copy. It is offered to the owner and `build` collaborators (the share dialog previews it), and to a `use` collaborator only for a gadget they may only view; one who holds the gadget live is refused it exactly as for a gadget that doesn't exist, and must open the live gadget through verification. There is no fallback between the two: the use-only view asks `isViewOnly(id)` and opens a view-only gadget as a snapshot, with no account prompt and no way to verify, and any other gadget live through `getGadget()`, whose failed or cancelled verification offers only a retry. The view marks a snapshot as one, shows when it was taken, and offers a refresh. A refresh re-reads access, so a view grant widened to a live one stops refreshing.

An in-scope legacy connection without `creationSpec`, whether the gadget still reaches it or its stored state retains observations from it, cannot verify collaborators, so live admission fails closed for it; a view grant of such a gadget still opens its snapshot. Connections whose resource creation is still pending require no account until that creation is approved.

A snapshot reaches nothing the gadget can, which is why opening one verifies nobody as an observer and counts as no session holding the gadget (so widening the gadget's scope doesn't restart the workspace for it):

- **No bindings or network.** Its worker has an empty `env` (not even `GADGET`), `globalOutbound: null`, and no tail.
- **No stored capabilities.** Its worker lacks `allow_irrevocable_stub_storage`, so a binding or persistent stub the gadget stored fails to load from the copy rather than reaching what the gadget can. No stub to it is minted by `ctx.restore()`, so it can't mint persistent stubs either.
- **Writes stay in the copy.** Neither side sees the other's later writes. `refresh()` re-checks access, then replaces the copy (and its code) with a new one, discarding what the viewer wrote; stubs from earlier `connectToGadget()` calls stop working.
- **Mainline only.** `getUiBundle()`, `connectToGadget()`, `getExportFormats()` and `export()` run the snapshot's own code and copy, and throw unless `chatId` is omitted. `GadgetSnapshotClient` has none of `GadgetClient`'s other methods.
- **Told it is a snapshot.** client.js reads `globalThis.gadgetRenderMode === "snapshot"`, set before any of its modules evaluate, in the Workshop and in a browser-mode export of the snapshot; for the live gadget it is not defined. It is a hint for presenting a read-only UI, not a boundary: the copy's isolation is what the server enforces.

What a snapshot does expose is the gadget's stored state, which may hold data the gadget read through its connections: sharing a view of a gadget shares its stored state, unverified. Verification guards use of the live gadget's bindings, and every open through a live grant; it does not guard disclosure of stored data through a view grant. While that grant remains valid, its holder may repeatedly refresh to obtain subsequently stored data, including data they could not read directly. Snapshots prevent live capability use; they do not prevent ongoing disclosure through refreshed copies.

Each snapshot's facet is recorded in `gadgetSnapshots` before it is cloned, and deleted when its capability is disposed or its gadget is deleted; the next Overseer instance deletes any left behind, so a revocation restart (see "Terminating live sessions") ends every snapshot along with the sessions holding them.

A deployment admin can forbid snapshot sharing (**Allow view-only gadget sharing** on the admin Access tab; `AdminConfig.snapshotSharingEnabled`, default on, exposed as `ServerConfig.snapshotSharingEnabled`). While it is off, the Overseer refuses every view grant (`addCollaborator()` and `createShareLink()` with `mode: "view"`, and `removeCollaborator(..., keepView)`, refused before anything is severed), every fresh key for a view link (`newShareLinkKey()`), and every `getGadgetSnapshot()` and `refresh()`, the owner's preview included. Each refusal carries `SNAPSHOT_SHARING_ERROR_CODES.disabled`, which the Workshop shows as the switch being off; since the server decides, a view-only collaborator's Try again opens the snapshot once the switch is back on, whatever `ServerConfig` the client loaded. View grants already made are kept, so a view-only collaborator still lists the gadget but cannot open it, and they open again once the switch is back on; since view-only collaborators are not observers, a dormant view grant affects nothing else. A snapshot already open keeps its copy until it is disposed or the workspace restarts. A view link's existing keys still redeem, each adding a dormant view grant.

The share dialog follows the switch only as far as it knows it: it reads `ServerConfig` when the Workshop connects or reconnects, so a dialog opened before the switch was turned off can still re-copy a view link URL it minted earlier in the session, whose key still redeems; only the server's refusal to mint is immediate. Once the dialog has the setting, it offers only "Can use", copies no view link, and hides the snapshot card; a "Can view" picked before then is kept and sends nothing until "Can use" is picked.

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

**Direct add.** The owner or an existing collaborator enters a username (an email address on OAuth/CF Access deployments; a normalized alphanumeric handle on password deployments) in one of the two sharing dialogs, which fixes what it grants: **Invite to workspace** grants the workspace (`build`), and **Share gadget**, in the gadget pane, grants that one gadget, live ("Can use") or as a snapshot only ("Can view"), as the sharer picks in the menu beside **Invite**. The system looks up the corresponding user account; if it exists, a collaborator record is created, or the grant is added to their existing one. The target user does not receive an in-product notification -- the sharer is expected to send them a link or tell them out of band. Each dialog lists who holds what it grants: the workspace's members, or the people given the gadget, each labeled with whether they can use it or only view its snapshot, beneath a reminder that every workspace member can edit it. In a gadget's dialog that label is a menu: "Can use" upgrades a viewer by sharing the full gadget, and "Can view" narrows someone by removing the sharer's grants of the gadget while sharing a view of it, in one `removeCollaborator(..., gadgetId, keepView)` call so the restart that narrowing schedules cannot land between the two, so it is offered only to a sharer who may remove them, and leaves them the full gadget if someone else granted it. Removing someone from a gadget's dialog removes only their grants of that gadget. Once someone or some link can only view a gadget, its dialog shows a **Viewers can see a snapshot** card below the people list, which opens a page previewing the snapshot (see "Static snapshots") with a button that asks the agent to make the gadget work without its connections. Each dialog likewise lists, on its **Advanced** page (opened from the footer’s **Advanced settings** button), the links granting what it grants that the viewer manages (every link for the owner, otherwise only those the viewer created) other than their own default link (see "Default link" below), except that a link to several gadgets (see "Frozen workspace-wide `use`") belongs to no one gadget's dialog, so the workspace dialog lists it, labeled with how many of its gadgets can still be shared. Hovering or focusing the count button shows their titles (`ShareLinkInfo.gadgets`) in a tooltip; clicking or tapping toggles it, and Escape or clicking elsewhere dismisses it. The list stays within the viewport and scrolls for larger gadget sets. Each listed link can be copied and revoked, and a named link can also be renamed (a default link has no name to change); while share links are disabled (see "`ownerInvitesOnly`"), none can be copied. The footer's **Protected resources** pill likewise opens a page listing the connections a recipient of the full gadget must verify with their own account (`listObserverRequirements`).

In **Share gadget**, **Protected resources** stays available when composing a view-only invite or link. The tree explains what live recipients must verify: direct bindings, resources reached through agent spawners and their bound gadgets, enabled hooks, and connections still in scope because of historical requirements. A resource can appear on more than one branch but counts once. The routes are representative, not exhaustive (`ObserverBindingNeed.paths`): a route through a spawner or gadget the same branch already passes through is not shown, so removing a shown route may leave a resource in scope. Snapshot viewers are not verified against these connections. **Invite to workspace** keeps a flat list.

**Share link.** Any collaborator (or the owner) can create a share link from either dialog, granting what that dialog does (from a gadget's dialog, its full gadget or its snapshot, one mode per link: `ShareLinkInfo.mode`), which encodes a secret key in the URL as a `#share=<key>` fragment (a link to one gadget also names it with `?w=<gadgetId>`, so it opens on that gadget). Anyone who opens this link is automatically added as a collaborator with that grant. A link is a durable handle that owns one or more keys: creating it mints its first key, and "copying" the link later mints another key for the same link. A link's grant is fixed when it is created. The raw key is shown to the creator only once at mint time and is never stored server-side, so re-copying can't reproduce an old key -- it mints a new one. Any of a link's keys can be redeemed by multiple people, or the same person multiple times, until the link is revoked, which invalidates every key minted for it.

**Default link.** Each sharer has at most one live *default* link per target, a gadget or the workspace (`ShareLinkRecord.default`), which each dialog presents as **Anyone with your link**: "Can join" for the workspace, "Can use" or "Can view" for a gadget, or "Requires invite", the initial state. Choosing access calls `createShareLink(grant, undefined, {default: true})`, which creates the link, or, if the caller already has a live default for that grant, mints another key for it; if their default for that target gives different access, it refuses. The check runs synchronously with the write, so concurrent calls cannot create two. Choosing "Requires invite" revokes the link through the usual preview and keep-list flow, and choosing access again creates a new link rather than restoring the old one, so the people the sharer chose not to keep stay out. Switching a gadget's link between "Can use" and "Can view" previews the old link's revocation through the same flow, which asks first only if someone joined through it, then calls `changeDefaultShareLink(linkId, grant, keepUsers)`, which creates the new default and revokes the old one in one transaction, so no failure can leave the sharer with two defaults or none. A sharer still holding a second default from before the limit gets a key to it instead, if it gives the new access, so the change leaves them one. A default link otherwise behaves exactly like any other link: the owner sees and can revoke collaborators' default links on the Advanced page, labeled with their creator’s name, but only a link's creator can change it. Once share links are disabled (see "`ownerInvitesOnly`"), no link grants anything, so the dialog replaces **Anyone with your link** with a same-sized "Share links are off" card; a default link the sharer still holds is listed on the Advanced page as "Your link", where it can be revoked but not copied. Named links are created on the Advanced page, each with its own "Can use" or "Can view" choice in a gadget's dialog.

Share key security: the server generates a random 128-bit key and stores only its HMAC-SHA-256 hash (using a fixed domain-separation constant, `SHARE_KEY_HMAC_KEY`). When a user redeems a share link, the client sends the raw key to the server, which computes the hash and looks it up. This means the server cannot reconstruct share links from its stored data, and a database leak does not expose valid share keys.

Storage shape: a link is its first key. The `shareKeys` table holds one row per key: the row for the first key carries the link's metadata and is keyed by that key's hash, which serves as the link id. Each later copy stores only an `alias` pointing back at that id.

Share key redemption and workspace opening happen atomically in a single RPC call (`openWorkspace(id, shareKey)`), which allows subsequent calls to be pipelined on the returned `Overseer` stub without waiting for a separate redemption step.

Redemption is **one-step**: redeeming a key writes the recipient's `shareKey` edge immediately, making them a collaborator like any other before the redeeming open()'s observer verification runs. A recipient whose verification then fails keeps the edge -- see Known limitations.

### Home page behavior

A shared workspace does not appear on a collaborator's home page until they first open it. At that point, a record is created in the collaborator's user account (via `UserDurableObject.recordSharedWorkspaceOpen()`), storing a cached copy of the workspace's title and the owner's profile. The `lastActive` timestamp is updated each time they open the workspace.

Shared workspaces appear in the same list as owned workspaces on the home page, distinguished by showing the owner's name in the "Owner" column. Collaborators can dismiss a shared workspace from their home page (removing the record from their user account), but this does not revoke their access -- if they open the workspace again via its URL, it reappears.

When a collaborator's access is revoked, the stale record remains on their home page (we don't proactively reach into their account to remove it). The next time they try to open it, `open()` returns a workspace access-denied error and the client tells them they no longer have access without showing the workspace name or other metadata. They can dismiss the dead entry manually.

## Permission graph

The sharing system tracks *how* each collaborator gained access, forming a directed graph of permission edges. This graph is the foundation for transitive revocation.

### Edges

Each collaborator has one or more **permission edges** explaining how they got access. There are two edge types:

- **User edge**: records that a specific sharer (identified by `profile.id`) directly added this collaborator. Includes a timestamp, the grant (`role`, plus `gadgetId` for a `use` grant of one gadget), and an optional note. A sharer's edges to one person never repeat each other: `build` covers every gadget, so the only way one sharer holds several edges to one person is several individual gadgets. Granting something one of the sharer's edges already covers only updates that edge's note (granting less never narrows anyone); granting more replaces the sharer's narrower edges with one.
- **Share-link edge**: records that this collaborator redeemed a key for a specific share link (identified by `keyId`, the id of the link's first key). Includes a timestamp; the grant is taken from the link, narrowed to the one gadget the edge names, if any (the edge carries a copy for display). Redeeming a link to several gadgets writes one edge per gadget, as direct grants are made, so removing the recipient from one gadget leaves them the others; redeeming it again adds back only the edges they lack.

A collaborator can accumulate multiple edges -- for example, if they were added directly by Alice and also redeemed a share link created by Bob. The collaborator retains access as long as they have at least one valid edge.

(Edges and share links created before roles were introduced have no `role` field; they are treated as `build` for backwards compatibility. Every `use` edge names one gadget, and every `use` link one gadget or several; see below.)

### Effective access

A collaborator's **effective access** is the union of their valid grants reachable from the owner. Each edge confers its grant only while its sharer has `build` access: the owner is the implicit root with `build`, a user edge's sharer is the owner or another collaborator, and a share-link edge's "sharer" is the link's creator. Gadget-only access supports no downstream invitations or share links, even if they were created while the sharer held `build`. Those records stay stored but inactive. The union treats `build` as covering every gadget and each gadget as independent. A grant of a gadget that no longer exists (or is still provisional to a chat) confers nothing. Effective access is computed live (it is never denormalized into storage), so it is always consistent with the current graph -- which also means a session's access is recomputed from scratch at each `open()`, and a gadget's at each `getGadget()`.

### Frozen workspace-wide `use`

Before gadgets were shared individually, edges and links granted `use` without naming a gadget: `use` of every gadget in the workspace, including gadgets created afterwards. Storage schema version 7 (`migrateToFrozenGadgetGrants` in `storage-schema/overseer-migrations.ts`) froze each one to the gadgets its workspace held when it migrated -- its permanent gadgets, not those still provisional to a chat -- so that a gadget created since is shared only on purpose. Like every Overseer migration it runs atomically in the constructor, before anything can read the sharing graph, so nobody is ever listed or authorized with a grant of every gadget.

- An edge becomes one edge per gadget, keeping its sharer (or link), timestamp and note, so it is supported, severed and kept exactly as before. Grants that conferred nothing at the time are frozen too, since they would confer again if their sharer regained `build`.
- A link keeps its id, keys, creator and note. Frozen to one gadget, it becomes an ordinary gadget link (`gadgetId`), listed in that gadget's dialog. Frozen to several, it names them in `gadgetIds`: it grants those that can still be shared, and can be copied (`newShareLinkKey`) and revoked like any link. Frozen to none, it could never grant anything again, so it is revoked.

No new grant of every gadget, or of several at once, can be made: the sharing RPCs take only `"workspace"`, `{gadgetId}` or `{gadgetId, mode: "view"}`.

### Share links in the graph

Share links are first-class nodes in the permission graph, connected to their creator. A share link is "supported" only while its creator holds `build` access: if the creator loses that access, the link becomes inactive, which in turn removes anyone who gained access solely through it.

Concretely, revoking a share link, removing its creator, or narrowing its creator to gadget-only access triggers the same transitive revocation algorithm described below, treating all edges referencing that link as invalid. A link may have several keys, but they all resolve to the same link node, so redeeming any of them yields the same edges. Because a link's grant is fixed and stored on the link, every key of it grants the same thing.

### The owner as root

The owner is the implicit root of the permission graph. The owner is never stored in the collaborators table and cannot be removed. All permission chains must ultimately trace back to the owner (or to someone the owner added, or someone *they* added, etc.) for access to be valid.

## Lazy revocation

Access is determined by **reachability from the owner through sharers with `build` access**, recomputed live at every `open()` (see "Authorization model" below). Revocation exploits this: rather than eagerly cascading and deleting records, the system only **severs the edges that grant the removed party access** and lets reachability do the rest.

- **Removing a collaborator** deletes the edges that grant *them* access -- or, given a `gadgetId`, only the edges granting that gadget (access the target holds through `build`, or to other gadgets of the same link, is unaffected). The owner severs *all* such incoming edges to the target; a non-owner severs only their own `user` edges. The target's record is retained even if it becomes empty, and crucially the edges where the target is the *sharer* of access to others are left untouched.
- **Revoking a share link** sets the link's `revoked` flag instead of deleting it. A revoked link contributes nothing to the permission graph and none of its keys can be redeemed, but the link record and all edges referencing it stay intact (no dangling references). The link's copies are deleted outright, since no edge ever references an alias.

Nothing cascades. A dependent who loses their only path to the owner (e.g. Carol, reachable only via the removed Bob) simply becomes unreachable -- they are denied at `open()` time, not pruned from storage. This is the example from the introduction: removing Bob makes Carol unreachable automatically, with no separate cleanup step.

### Restoring access (undo)

Because the graph is never destructively pruned, revocation is reversible. If you accidentally remove someone who had in turn shared with five other people, you can **undo** by re-adding them with `build` access: their record and their five outgoing grants were never deleted, so restoring their `build` access reactivates those grants. Re-adding them for one gadget restores only their own access, not their downstream invitations or share links. (Share-link revocation is likewise non-destructive via the `revoked` flag, though there is no UI to un-revoke a link yet -- see Future work.) The undo applies only while `ownerInvitesOnly` is unset: once it is set, only direct grants from the owner count, so re-adding someone restores nobody else (see "`ownerInvitesOnly`").

This does mean removed collaborators and revoked links accumulate in storage. Listing RPCs (`listCollaborators`, `listShareLinks`) return only currently-active entries, so removed users disappear from the UI; a future GC could reclaim long-dead records.

### Effective-access algorithm

The core is a **fixed-point access-propagation computation** implemented in `SharingManager.computeEffectiveAccess()`. It computes the effective access of every collaborator (given an optional hypothetical change), returning a map from profile ID to `CollaboratorAccess` (absence from the map means no access). It is the single source of truth: `open()`, `getGadget()`, the listing RPCs, and the preview methods all derive from it.

Inputs (all optional; used to model a hypothetical change):
- `severed` -- a predicate over `(target, edge)` naming edges to treat as removed. Previews of a removal pass the same predicate the removal itself uses.
- `revokedLinkId` -- a share link ID to treat as revoked.

Once `ownerInvitesOnly` is set, the computation follows only `user` edges whose sharer is the owner (see "`ownerInvitesOnly`").

The algorithm:

1. **Collect share-link metadata.** Build a map from link ID to `{creator, grant}`, skipping links that are `revoked` (or the hypothetical `revokedLinkId`), and `use` links none of whose gadgets can be shared.
2. **Iterate to fixed point.** Repeatedly scan all collaborators. For each edge whose sharer (or share link creator) is the owner or currently holds `build`, add its grant to the collaborator's access. Edges from all other sharers confer nothing. Widening one collaborator to `build` may activate their downstream grants on the next pass.
3. **Converge.** Access only ever widens, so the loop terminates when a full pass changes nothing.
4. **Return the access map.** Collaborators absent from the map have no access; collaborators present with less than before have been narrowed.

This is a least fixed point, so it handles arbitrary graph shapes: diamonds (a user reachable via two independent paths), cycles (mutual adds; a cycle nobody outside it supports grants nothing), and deep chains.

### Removals and narrowing

Because edges carry grants, severing an upstream edge or revoking a link may either remove a user (they lose all access) or merely **narrow** their access (they keep some via another path: `build` reduced to some gadgets, or one gadget of several lost). `removeCollaborator`/`revokeShareLink` return the affected set by diffing the effective-access map captured before the change against the map recomputed after: each entry is an `AffectedCollaborator` carrying `oldAccess` and `newAccess` (with `newAccess === null` meaning full removal). Losing gadget A while keeping gadget B is a narrowing like any other.

### Preview and confirm

Revocation is a two-phase process in the UI:

1. **Preview.** Before changing anything, the frontend calls `previewRemoveCollaborator()` or `previewRevokeShareLink()`, which runs the effective-access computation with the corresponding hypothetical input and returns the `AffectedCollaborator`s whose access would narrow. If non-empty, the UI can warn the user (e.g. "removing Bob will also cut off Carol").
2. **Confirm.** The frontend calls `removeCollaborator(profileId, keepUsers, gadgetId?)` or `revokeShareLink(linkId, keepUsers)`. Both perform the lazy edge-severance described above and return the actually-affected set. `revokeShareLink(linkId, "everyone")` keeps everyone whose access narrows, as computed in the revocation's own synchronous step, so that no preview is needed and someone who joins between a preview and the revocation is kept too.

### keepUsers (optional re-rooting)

`keepUsers` lets the caller spare specific dependents from a removal/revocation. After the edge is severed, `#reRootKeptUsers` recomputes effective access and, for each listed user whose access would otherwise narrow, gives them fresh `user` edges from the caller restoring exactly what they lost: `build`, or the gadgets lost. A caller who no longer holds `build` keeps nobody, since their edges would confer nothing. This is pure convenience layered on top of the lazy model -- the same effect is achievable by re-adding the intermediary, or by granting the dependent access directly.

### Non-owner removal

A non-owner can only sever their own `user` edges to the target (and only if such an edge exists -- otherwise the call is rejected). If the target still has edges from other sources, they retain the access those grant; if the caller's edges were their only support, the target becomes unreachable like any other lazily-removed user.

## Resource isolation between collaborators

Collaborators share the gadget's code, storage, and AI chat history, but certain resources are scoped to individual users:

- **AI model bindings** resolve from the account of whoever created the binding. This is baked in at binding creation time for AI model gatekeepers (the full `AiModelConfig` including API key is stored in the binding props). For agent spawners, the creating user's DO ID is stored in `AgentSpawnerBindingProps.creatorUserId` so the model can be resolved at trigger time from the correct account.
- **Gatekeeper bindings** connect through the third-party accounts of whoever created them (`OverseerClientInterface.newGatekeeper()` calls `clientUser.getGatekeeperClassFor()` rather than `owner.getGatekeeperClassFor()`, and a resource the agent creates with `createExternalResource` is created in the account its approver chooses).

This means no collaborator implicitly gains access to another user's connected third-party accounts.

## Authorization model

Authorization is enforced at `open()`: the method computes the caller's effective access from the permission graph (`getEffectiveAccess()`), treating the owner as the implicit `build` root. A caller with no effective access receives `WORKSPACE_ACCESS_DENIED`, while an uninitialized or deleted gadget receives `WORKSPACE_NOT_FOUND`. This distinction acknowledges that an initialized workspace exists, but the denial exposes no workspace name, owner, or content. Otherwise the access selects which capability is returned (full `OverseerClientInterface` for `build`/owner, restricted `UseOverseerInterface` for `use`). (Note: `UseOverseerInterface` still throws `Unauthorized` when a *valid* `use` collaborator calls a `build`-only method -- that's a different case, where existence is already known and only the operation is denied.)

A `build` collaborator is verified as an observer of everything the workspace has read inside `open()`. A `use` collaborator is not: the shell `open()` hands them shows nothing any gadget has read. Instead, `UseOverseerInterface.getGadget(id, configureObservers)` (`OverseerImpl.authorizeGadget`) checks their live access includes that gadget and that it can be opened, and verifies them as an observer of what *that gadget* reaches (see docs/observers.md, "Grant-based breadth of verification"). Each gadget is verified on its own: someone given gadgets A and B who can't verify B still opens A, and failing B leaves an A they already hold alone. Requirements reported as `ObservationDescription.subresources` record which gadget read what and are checked only for the contexts that gadget reaches. This is additive: every in-scope connection still runs `addObserver()`, and its `excludeObservers` still applies connection-wide, so two gadgets sharing a connection may still constrain each other's collaborators through the gatekeeper's own checks, including reads that omit `subresources` and history from before it began reporting them.

Because access is recomputed from the graph on every `open()` and `getGadget()`, the live computation is the *sole* source of truth for access -- there is no eager cleanup whose bugs could grant access to an unreachable user. This is what makes lazy revocation safe: severing an edge is enough to deny access, even though the unreachable records linger in storage.

A share-key redemption goes through the same gate. The redeeming open() then verifies a `build` recipient as an observer like any other collaborator, and a gadget recipient when they get the gadget live (a recipient who may only view it is never verified: see "Static snapshots"); a recipient whose verification fails persists as an unverified collaborator until removed (see Known limitations).

Deployment admins can inspect a workspace outside the sharing graph: `AdminApi.inspectWorkspace()` mints a read-only `AdminWorkspaceView` through `openForAdmin()`, which never consults the permission graph, adds no collaborator and joins no session. It is a deliberate exception, bounded by an environment-set access cap and an audit recorded before anything an admin reads leaves the server; see [admin-access.md](admin-access.md).

### `ownerInvitesOnly`

A gatekeeper whose data source requires each recipient to be granted access individually can mark an observation `ownerInvitesOnly` (`ObservationDescription` in `packages/workshop-shared/src/gatekeeper.ts`, typically alongside `containsRestrictedData`). Once any such observation is authorized, the Overseer permanently sets the `ownerInvitesOnly` storage flag (in `authorizeObservation`, after the exclusion gate, so a refused observation sets nothing). From then on, **only direct grants from the owner count**: `computeEffectiveAccess` skips every share-link edge (even for a link the owner created) and every `user` edge from anyone but the owner. Because every access decision derives from that computation, `open()`, `getGadget()`, `listCollaborators`, and the removal previews agree without further checks. The flag covers the whole workspace: an owner grant of gadget A still grants only A.

- **Link joiners and transitively added people lose access.** Anyone who reached the workspace through a link or through another collaborator is denied at their next `open()` and disappears from `listCollaborators`. A collaborator whose owner edges grant less than they had reached transitively is narrowed to what those grant. People the owner kept during a removal (`keepUsers`) hold owner edges, so they count as direct.
- **The workspace restarts if anyone lost access.** `authorizeObservation` snapshots effective access before setting the flag, diffs it afterwards, and if anyone's access narrowed schedules the same restart as a revocation (see below), then tears down their observer records and cached listings best-effort without making the observation wait.
- **The owner can re-add them directly.** Adding someone by username creates an owner edge, and they open after passing verification like anyone else.
- **Re-adding an intermediary restores nobody else.** If Alice added Bob, Bob added Carol, and Alice removed Bob, re-adding Bob after the flag is set brings back only Bob; Carol needs her own grant from Alice. The lazy undo (see Restoring access) applies only while the flag is unset.
- **No new links.** `createShareLink` and `newShareLinkKey` throw "Share links are disabled…".
- **No redemption for people without owner grants.** Redeeming a still-active link throws the same message, coded `OPEN_WORKSPACE_ERROR_CODES.shareLinksDisabled`, for anyone the owner has not added directly, including people who joined through a link before the flag was set. The error page lets them retry once the owner adds them. A direct collaborator reopening an old link is let through, but no edge is added.
- **Owner-only direct adds.** `addCollaborator` throws for non-owners, whose grants would count for nothing.

The owner can still list, rename, and revoke links (which no longer grant anything) and remove collaborators. `WorkspaceMetadata.ownerInvitesOnly` reports the flag, and the Share modal hides link controls (and, for non-owners, the invite box).

The policy lives in the Overseer, which passes it into `SharingManager` as a hook. Each grant checks it after its last await, right before the storage write, so an observation that sets the flag mid-call cannot slip a grant through.

**Residual:** the observation that sets the flag is delivered to the gatekeeper's caller before the restart lands (~100ms later), so a session held by someone who is about to lose access stays live for that window.

### Owner-private data

A gatekeeper marks a read or an action `ownerPrivate` when it concerns data private to the workspace's owner (`ObservationDescription.ownerPrivate`, `ActionDescription.ownerPrivate`; Memory is the first user). The Overseer allows either only when all of these hold (`OverseerImpl.ownerPrivateRefusal`):

- the caller is a chat's agent or a person's slash command, never a gadget or a hook;
- the chat is one a person started, not an agent's run;
- for an agent, the chat's turn is running and the workspace's owner started it with a message, not a gadget's callback and not another person, whose turn can outlive their access. A session the agent's code opened acts only while that code runs, so one a gadget kept does nothing in a later turn;
- nobody else can open the workspace: no collaborator has effective access, whatever their role, and no share link is live. A collaborator record with no live path from the owner does not count. A link counts until it is revoked, except under `ownerInvitesOnly`, when no link can be redeemed;
- nobody else has the workspace open: a person just removed keeps their session until the restart that ends it.

A read also needs a chat to mark, so a person's session outside any chat may submit such an action and may not make such a read. A refusal is one sentence, the same for a read and an action, and writes nothing: no audit record, no action id.

An allowed read marks its chat (`AiChatMetadata.holdsOwnerPrivateData`) and sets the workspace's `ownerPrivateData` to `"held"`, in the transaction that writes the audit record. So does loading an agent memory that has entries into a chat. Submitting an action marks nothing. Neither mark is ever cleared: removing the connection or deleting the chat leaves the workspace `"held"`, because the action log keeps what the chat's actions showed.

While `ownerPrivateData` is `"held"`, nobody is given `build`. `SharingManager` takes the state as a second hook beside `ownerInvitesOnly` and checks it right before the write in `addCollaborator` and `createShareLink`. Redeeming a link and copying one need no check: the state becomes `"held"` only while no link is live, and no link that gives `build` is created until the owner discloses. A `use` grant of a gadget still passes: its holder opens neither the chats nor the action log, though a gadget can hold text the agent copied into it.

The owner lifts the hold with `Overseer.discloseOwnerPrivateData(chatIds)`, which moves `"held"` to `"disclosed"`. `chatIds` names the marked chats the owner was shown. The call is refused, and changes nothing, if a marked chat is not among them: `"held"` does not say which chats it covers, and a turn in another chat can be given the data after the owner was shown the list. The id of a chat since deleted is ignored. A `build` member then reads every marked chat, and every Memory action in the activity log, including those of chats since deleted and of entries since removed. A chat given such data after a disclosure sets `"held"` again; that needs an unshared workspace, so no `build` member exists at that moment.

**Invite to workspace** asks the owner first. A build invite or link made while the state is `"held"` waits behind a confirmation (`OwnerPrivateDisclosure` in `ShareModal.tsx`). The confirmation names the grant (the people invited, or that it is a link), lists the marked chats by title and names the activity log's Memory actions. The owner cannot agree until the chats are listed. On agreement the dialog calls `discloseOwnerPrivateData()` with the chats it listed and then makes the grant. If the call is refused, the dialog shows the reason, lists the chats again and keeps asking. The held grant is dropped when the people or the link it names change, or when the dialog closes. A disclosure that is on its way at that moment still takes effect, but no grant follows it. **Share gadget** grants as before and shows a notice once the workspace is marked.

Only the owner can approve an `ownerPrivate` action (`Overseer.approveAction`).

### Terminating live sessions on revocation or scope growth

Authorization is only checked at `open()` and `getGadget()`, so a session that is *already* open is not re-checked per message. Without intervention, a collaborator who was just removed or narrowed could keep using their live session until something else disconnected them. To close this gap, `removeCollaborator`/`revokeShareLink` (and `authorizeObservation`, when setting `ownerInvitesOnly` revokes access) proactively restart the gadget's Overseer DO via `ctx.abort()` whenever the change actually narrowed someone's access (i.e. the returned `AffectedCollaborator[]` is non-empty; pure no-op removals don't restart). Aborting forcibly disconnects every client; each reconnects and re-runs `open()`, which re-evaluates the now-changed permission graph -- sending removed users to the terminal access-denied page and handing narrowed users their reduced capability (the editor swaps to the `use` view automatically based on `metadata.role`, and a `use` shell lists only the gadgets still held). Since removals are rare (and DOs restart unpredictably anyway, so reconnects are already cheap), the disruption is acceptable. A narrowed collaborator's cached Outputs index is narrowed to the gadgets they still hold through the same journal as their role and the rest of the workspace listing (`pendingUserUpdates`), even when the role stays the same, and retried from the alarm until their User DO has taken it. Their outputs are read when sent, under their access as it stands then, and every send carries the workspace's listing revision, which each delivery pass advances; their User DO takes outputs only from a revision newer than any it has taken, so outputs read under their wider access before the narrowing cannot land after it, even from a push that timed out but was still in flight. A collaborator re-admitted after removal starts their listing at the revision current when `open()` re-checked their access, so nothing read before that lands either.

Two precautions surround the abort (`OverseerImpl.scheduleAccessRestart`): the severed edge is flushed with `ctx.storage.sync()` first (because `ctx.abort()` does not respect the output gate, a restart could otherwise come back with the change lost), and the abort is delayed ~100ms so the triggering RPC's response reaches the caller -- typically the owner, who is also connected -- before their own connection drops. The disconnect reaches the browser through the existing `notifyClosed` plumbing: when the Overseer DO aborts, the per-session `notifyClosed` stub is disposed without being called, which `AuthenticatedApiImpl` treats as a lost connection and reacts to by killing the browser WebSocket, forcing a reconnect. The client discards its retained share key on the first successful open, so this forced reconnect after a removal is keyless and lands the removed collaborator on the access-denied page rather than silently re-redeeming the still-active link (which would undo the removal and break the assumption stated above). The residual is unchanged: the *link* itself survives a collaborator removal under the lazy model, so a recipient who kept the URL can still re-redeem it manually until the owner revokes it -- the discard removes only the client's automatic re-grant.

The abort also lands later than the ~100ms delay alone suggests: the revocation handlers first await the observer teardown (`tearDownLostObservers`, a per-collaborator `removeObserver` fan-out) and the listing refresh (`refreshAffectedCollaboratorListings`, chunked cross-DO round trips), so the removed users' sessions stay live and watching for a window that scales with collaborator and gatekeeper count.

Granting or widening access never strands anyone: a live session's capability is fixed at open, so a `use` collaborator promoted to `build` in the graph still holds `UseOverseerInterface` until they re-open, and one given another gadget sees it listed after they re-open (`getGadget` re-reads access, so they can get it sooner by id). Nobody is newly excluded from anything.

The same abort serves a second purpose, though, and there the trigger is a *grant*: per-connection observer verification (see docs/observers.md) also runs only at `open()` and `getGadget()` (only reads that report `subresources` are also checked as they happen), so widening what a collaborator must be verified against leaves their live session holding access they were never verified for. `OverseerImpl.#restartIfSessionsAffected` restarts the workspace whenever that happens -- a connection is added, one is bound into a gadget, an agent spawner bound into a gadget exposes another gadget (whose recorded history the first gadget's holders were never verified against), or a merge promotes such a binding -- so every client re-opens and re-runs `ensureObserver` at the new scope. It is a no-op unless a collaborator session holding what widened is live -- a `build` session for a new connection, a session holding the gadget for a gadget's widening -- since severing sessions is all a restart does, so a solo workspace, or one whose collaborators are all disconnected or hold only other gadgets, is never disturbed. See docs/observers.md, "Restarting when verification scope widens", for the full trigger list and the reasoning about what deliberately does *not* trigger it.

The abort has a third use, unrelated to access. A workspace can get stuck with every call it makes to a User DO failing on "Subrequest depth limit exceeded. This request looped back into the Workers runtime too many times." until its Overseer DO is replaced. When one of the workspace's own User DO calls is rejected with that error, `OverseerImpl.restartIfLoopLimited` schedules the same restart, at most once per instance and never in an instance's first 60 seconds. The rejected call still fails. Errors thrown by gadgets, agents or gatekeeper facets are not checked, so they cannot restart a shared workspace.

## Future work

- **More permission levels.** Beyond `build` and `use` of a gadget, planned levels include: chat-only (can create chats but not merge to mainline) and read-only.
- **Resharing of gadget access.** Allow `use` collaborators to grant the gadgets they hold to others. This would require both exposing sharing methods to `use` sessions and changing the permission graph's requirement that sharers hold `build`.
- **Binding-aware access control.** Prohibit adding collaborators when the gadget holds binding permissions that the collaborator lacks, and conversely prohibit adding sensitive bindings when existing collaborators lack the required permissions.
- **Share link expiration and usage limits.** Including single-use links.
- **Un-revoking share links.** Revocation is non-destructive (the `revoked` flag), but there is no UI or RPC to list revoked links or clear the flag, so link revocation is currently one-way in practice.
- **Garbage-collecting dead records.** Removed collaborators and revoked links accumulate in storage under the lazy model; a background sweep could reclaim entries that have been unreachable for a long time.
- **Notifications.** Currently there are no in-product notifications for access grants or revocations.

## Known limitations

Revocations and role changes take effect within seconds -- the revocation restart lands in
~100ms -- and read-side races inside that envelope are accepted by design; only guards against
*persistent* wrong state remain. Each item below is marked at its site in the code by a matching
`TODO` comment.

- **An unverified redeemer persists as a collaborator.** Redemption writes a real edge before the
  redeeming open's observer verification runs, so from the moment a recipient clicks the link they
  appear in `listCollaborators` whether or not they ever complete the open. They cannot reach the
  workspace -- verification denies them at open. Remedies: they verify (complete the open), the
  owner removes them, or the link is revoked. Two-phase redemption (a pending edge granting
  nothing until verification confirms it) is the planned fix.
- **A refused recipient persists.** A recipient whose verification is refused keeps their edge:
  they appear in `listCollaborators` until the owner removes them (or revokes the link), with the
  same consequences as the previous item, and covered by the same planned fix.
