# Implementation Plan: Observer Tracking & Read-Through Sharing Permissions (Workshop side)

This is a historical implementation plan written about the observer enforcement mechanism. This
mechanism enforces that when you share a Gadget with someone, you are not giving them access to any
sensitive information that they did not have access to already.

Specifically:
- When Bob opens a Gadget that has been shared by Alice, Bob must specify a connected account of
  his own associated with each of the Gadget's Gatekeepers.
- Each Gatekeeper verifies that Bob's connected account has sufficient privileges to directly read
  all information that the Gadget has historically read through the Gatekeeper. If not, Bob is
  denied access to the Gadget.
- If the checks pass, Bob is registered as an "observer" of the Gadget, recording his connected
  accounts.
- Going forward, if the Gadget makes any new observation through a Gatekeeper which at least one
  registered observer lacks privileges to make directly, then that observation is blocked, throwing
  an exception. Alice can optionally resolve the problem by revoking Bob's access.
- Bob's access is also re-checked every time he opens the gadget.

**Exception: static snapshots.** These checks guard use of the gadget's live capabilities, not
disclosure of its stored data through snapshots. A collaborator given a gadget to view only (a
view grant) can open a static snapshot of it without verifying: a copy of its stored state, which
may include data read through the owner's connections, served with no bindings, network or usable
stored capabilities. While that grant remains valid, the collaborator may repeatedly refresh to
obtain subsequently stored data, including data they could not read directly. A live grant opens
only the live gadget, through verification, never its snapshot. This is a deliberate relaxation
of the invariant below, not a missing check; the decision and its limits are recorded in
[Sharing › Static snapshots](./sharing.md#static-snapshots).

This document contains the original implementation plan for this mechanism, which was used to guide
AI in implementing it. This doc may become outdated over time.

(The above is human-written. The remainder of this document is largely AI-written.)

## 1. Introduction & high-level intent

Gadgets enforce a core security invariant:

> If a Gadget can read information that has restricted access, then any user who is not
> able to read that information will also be prohibited from interacting with the Gadget's live
> capabilities, to prevent data leaks. Data the Gadget has already stored is the exception: it is
> disclosed through static snapshots to everyone given the Gadget to view only (see
> [Sharing › Static snapshots](./sharing.md#static-snapshots)).

For verified live access, the mechanism is a per-user, gatekeeper-mediated check — "this data may
be shared through live capabilities, but only with people who *also* have access to it". Static
snapshots are exempt from this check. (Maximally sensitive data gets an extra layer: an
observation marked **`containsRestrictedData`**
(`ObservationDescription.containsRestrictedData` in `packages/workshop-shared/src/gatekeeper.ts`)
puts the workspace into a restricted mode — web fetches reach only the hosts an admin trusts with
that data (`AdminConfig.restrictedWebFetchHosts`, none by default) or, where the admin allows it
(`AdminConfig.restrictedWebFetchApprovals`, off by default), a URL a user approves for the turn, and
every action requires manual approval (a chat in Auto is treated as in Review), the approver checking
the action text for restricted
data. An action whose description is not complete (`ActionDescription.descriptionIsComplete`)
is accepted and flagged to the approver; only git pushes are refused. Its coverage rests on admission: nobody can open the workspace without being verified
against the producing gatekeeper, and anything that widens what they must be verified against
restarts every live session. An observation that also carries **`ownerInvitesOnly`** sets that
flag on the workspace: from then on only direct grants from the owner count, so share links admit
nobody, people who joined through a link or another collaborator lose access, and only the owner
can add collaborators; see `sharing.md`, "`ownerInvitesOnly`".)

The check works as follows:

- **Observers.** Non-owners admitted to verified live access are registered as *observers*;
  view-only collaborators are not. When a user becomes an observer, each relevant gatekeeper is
  asked — via `Gatekeeper.addObserver()` — to
  verify that this specific person is allowed to directly observe everything the Gadget has
  already read through that gatekeeper. The gatekeeper is the authority on its own resource's
  ACL, so the check runs inside the gatekeeper's trust domain.

- **Verifiers.** The overseer cannot itself reason about a vendor's identity/ACL model. Instead,
  the prospective observer's *own connected account* mints an opaque `GatekeeperUserVerifier`
  (via `GatekeeperUser.getVerifier()`), which the overseer hands back to the gatekeeper. The
  gatekeeper "unwraps" it (today, by calling semi-private methods it defined on its own verifier
  object) to learn the observer's vendor-level identity and check access.

- **Forward exclusion.** For observations made *after* a user becomes an observer, the gatekeeper
  can name observers who must not see a given observation via
  `ObservationDescription.excludeObservers`. The overseer must then guarantee those observers
  never see it, or block the observation.

**The API is already committed.** The relevant interfaces are
`GatekeeperUser.getVerifier()`, `GatekeeperUserVerifier`, `Gatekeeper.addObserver()` /
`removeObserver()`, and `ObservationDescription.excludeObservers`, all in
`packages/workshop-shared/src/gatekeeper.ts`.

### v1 scope decisions (agreed)

- **No per-thread enforcement.** v1 is all-or-nothing per observer. We do not (yet) hide
  individual chat threads or observations from individual collaborators.
- **Grant-based breadth of verification:**
  - **`build`** collaborators (full access — chat + code + all bindings) must be verified
    against **every** gatekeeper the Gadget has, when they open the workspace.
  - **`use`** collaborators (UI only, no chat access — see `UseOverseerInterface` in
    `overseer.ts`) hold individual gadgets and are verified **one gadget at a time**, when they
    get it (`UseOverseerInterface.getGadget` → `authorizeGadget`), only against gatekeepers a
    session holding that gadget can actually reach: those **the gadget binds** (its UI can invoke
    them), those with **an enabled hook waking it** (a hook is a live write channel into the
    gadget it wakes, delivering the connection's data regardless of binding edges; that gadget is
    the one `bindHook` recorded, trusted as it is for the firing's attribution (§10), and a hook
    recording none counts as waking every gadget), plus — transitively —
    every **binding target of an agent spawner it binds**, including another gadget the spawner
    binds (spawning is reachable from the gadget UI, and the spawned agent reads the env's
    connections with the spawner creator's authority), plus every connection through which any
    of those gadgets recorded requirements (§10). See `#gadgetReach`. Opening the workspace shell
    verifies nothing, since it shows nothing a gadget read. Failing to verify
    for one gadget never affects another the collaborator holds. A `build` collaborator who opens
    one gadget with `openGadget()` (a gadget link; docs/sharing.md, "Gadget links") gets a `use`
    session, verified the same way, for that gadget alone.
- **Account selection.** A collaborator must have their own connected account for each vendor the
  Gadget depends on. For ordinary bindings, they choose which account to use (e.g. work or personal
  Google). If an account cannot be selected automatically, the configuration modal prompts them to
  choose or connect one, once per vendor: the vendor's account choice applies to all of that
  vendor's connections in this prompt, and its collapsible resource list lets the collaborator pick
  a different account for any one connection (the list opens by itself on a re-prompt when the
  vendor has more than one account, so a refused connection can move to another account within
  the overseer's single retry). Choices are stored per connection. Declining denies the open.
  Ambient bindings are the exception to account
  *selection*, not verification: when the collaborator already has the matching provided singleton
  account, the overseer uses it automatically and still runs the gatekeeper's normal `addObserver`
  check.
- **Authorization is keyed on the sharing table, not on live sessions.** Because a Gadget may
  *store* observed data and re-display it later (even to a `use` observer who opens much later),
  every exclusion/enforcement decision keys off whether a user is still *authorized* in the
  sharing graph (`computeEffectiveAccess`), and for a gadget, whether their access includes a
  gadget that reaches it -- never off whether they currently have it open. The one exception is
  §10's read-time check of reported subresources, which asks only collaborators holding a live
  session; the others meet those requirements at their next admission. (Static snapshots are
  another exception: they show stored data to collaborators who were never verified. See
  [Sharing › Static snapshots](./sharing.md#static-snapshots).)

### Admin access: a deliberate exception

A deployment admin (a user the backend's `ADMINS` variable lists) can inspect a workspace through
`AdminApi.inspectWorkspace()` without being verified against its gatekeepers and without being
seen by its members: `OverseerDurableObject.openForAdmin()` skips `authorizeCollaborator()` and
observer verification by explicit policy, and the admin is never registered as an observer. So
`excludeObservers` never names an admin, and no observation is blocked on an admin's account.

Without a grant the exception stays within metadata. The view withholds chat messages and
attachments, file contents, commit messages, the arguments of queued agent calls, the descriptions
and fields of actions, observations and hooks, and blueprint ids (see
[What the metadata level withholds](admin-access.md#what-the-metadata-level-withholds) for each
call). Titles, names, notes and blueprint descriptions stay visible, and can echo content.

Under a live grant the view returns that content. A grant lasts 72 hours and comes from the
workspace's owner or from a super admin's approval of an admin's request (see
[Grants](admin-access.md#grants)). It is used only through a view opened for content, while the
deployment's level in force is `content`, and each call made under it is recorded with the
grant's id.

`ADMIN_WORKSPACE_ACCESS_MAX` has three values. `off` turns inspection off whatever admins choose.
`content` is needed before any grant can be given or used, and admins must then choose that level
too. Unset, it is `metadata`. A value that is not a level counts as `off`.

What a connection supplied is read only as the workspace stores it, and the connection is never
asked. That includes a repository: a worktree can be a checkout through a connection, and the view
reads any commit the workspace stores. So an admin never verified against that connection sees the
repository's file names, commit ids, authors and times, and the paths that differ between two of
its commits, as far as the workspace pulled them, from the workspace's copy. The view also shows
each attachment's name, type, size and `oid` (a hash of its bytes, which `listChatAttachments()`
returns), and which collaborators hold an observer record, with the id of the account each chose
for each connection; the account itself is in the collaborator's own user account and is not read.

A grant widens this to content. Content that reached the workspace through a connection (a
repository's files and commit messages that the workspace pulled, an attachment a gatekeeper
supplied, a queued call's arguments) is readable under a grant by an admin who was never verified
against that connection, as far as the workspace stores it. The connection is still never asked,
and nothing is pulled for an admin. A grant is the decision of the workspace's owner, or of two
admins, and not the connection's: an observer's access check is exactly what it bypasses.

The compensating controls are:

- the admin list and the access cap are environment variables, out of reach of an admin session,
  and the operator must raise the cap to `content` before any content can be read;
- content is read only under a grant: it lasts 72 hours, the workspace's owner can end the one
  they gave (a workspace's own at once, the one for all their workspaces within a minute), and
  where the owner did not give it, a super admin approved a request for it;
- a view reads content only when it was opened for content, so looking at metadata never reads a
  chat because a grant happened to be live;
- every inspection takes a reason, recorded with every call made through the view;
- a view expires (15 minutes by default, an hour at most);
- every call re-checks that the view is live and its admin still an admin;
- every call is recorded, before anything it read leaves the server, in the deployment-wide audit
  log (nothing is written to the workspace); a call whose record cannot be written fails,
  returning nothing;
- `ADMIN_AUDIT_RETENTION_MIN_DAYS` sets a floor on how long those records are kept. They include
  every content read, with its grant's id. An owner's grant itself is the owner's record and is
  not among them. Feedback reports have a floor of their own, `FEEDBACK_REPORT_RETENTION_MIN_DAYS`
  (see [feedback-reports.md](feedback-reports.md#retention)).

An admin write (`AdminApi.writeWorkspace()`, run by
`OverseerDurableObject.applyAdminWrite()`) also runs without the admin being verified as an
observer or registered with the workspace's gatekeepers. The two writes (stop an agent, restart
the workspace) each do what their operation does for a member, and the workspace's members see
only that effect, with nothing naming an admin. They give the admin access to nothing in the
workspace. Their compensating controls are their own:

- `ADMIN_WORKSPACE_WRITES`, off by default and out of an admin session's reach;
- the record written before the effect, in the deployment-wide audit log.

A grant a super admin approves (`AdminApi.requestContentAccess()` and `approveContentAccess()`,
given by `OverseerDurableObject.grantAdminContent()`) changes nothing in the workspace and gives
admins access to its content for 72 hours, without its owner. It is silent in the workspace: no
activity entry, no event, no notification, and nothing a member can call shows that the grant
exists. What stands in for the owner's knowledge there:

- the cap at `content`, out of an admin session's reach;
- a super admin's approval: only an admin the deployment's `SUPER_ADMINS` names, out of an admin
  session's reach, approves a request;
- the reason the request carries;
- the audit records of the request, the approval and every read made under the grant, and of an
  admin ending it.

[admin-access.md](admin-access.md) is the design record.

---

## 2. Background: relevant existing code

| Concern | Location |
|---|---|
| Gatekeeper RPC API (the committed surface) | `packages/workshop-shared/src/gatekeeper.ts` |
| Overseer DO, `open()` auth entry point | `packages/workshop-backend/src/overseer.ts` |
| Authorization gate shared by `open()` and resumed agent turns | `overseer.ts` `authorizeCollaborator()` |
| Session restart when verification scope widens | `overseer.ts` (`#restartIfSessionsAffected`, `joinSession`, `scheduleAccessRestart`) |
| Server `openWorkspace` path | `packages/workshop-backend/src/server.ts` |
| Access resolution / permission graph | `packages/workshop-backend/src/sharing.ts` (`getEffectiveAccess`, `computeEffectiveAccess`) |
| `containsRestrictedData` enforcement | `overseer.ts` (`authorizeObservation` sets `containsRestrictedData`; `authorizeFetch`, `submitAction`) |
| `ownerInvitesOnly` enforcement | `overseer.ts` (`authorizeObservation` sets `ownerInvitesOnly` and restarts the workspace if anyone lost access); `sharing.ts` (`computeEffectiveAccess` counts only direct owner grants; the `ownerInvitesOnly` hook in `redeemShareKey`, `addCollaborator`, `createShareLink`, `newShareLinkKey`) |
| Observation recording | `overseer.ts` `authorizeObservation()`; `ApprovalQueueImpl` |
| Gatekeeper storage record | `overseer-storage.ts` `GatekeeperRecord` (has `creationSpec.vendorId`) |
| `GatekeeperCreationSpec` | `packages/workshop-shared/src/api.ts` |
| Gatekeeper facet access | `overseer.ts` `getGatekeeperFacet()` |
| Overseer storage collections | `overseer-storage.ts` (`gatekeepers`, with `byBindingName` index — template for a new collection) |
| Connected accounts (User DO) | `packages/workshop-backend/src/storage-schema/user-storage.ts` `ConnectedAccountRecord` (`account: Fetcher<GatekeeperUser>`, `vendorId`) |
| List connected accounts | `user.ts` `subscribeConnectedAccounts()`; subscriber type in `api.ts` |
| Account → gatekeeper class | `user.ts` `getGatekeeperClassFor()` |

---

## 3. Concepts & terminology

- **Observer:** a non-owner collaborator (any role) who can see data the Gadget has read.
- **Sharing table:** the existing `collaborators` / `shareKeys` storage + permission graph
  (`sharing.ts`). Records the owner's **intent** that a user have access.
- **Observer record (new):** overseer storage holding a user's observer ID and the gatekeeper
  accounts they chose. A first admission reserves it with no choices before registering anywhere;
  each admission then publishes the choices it verified, so a published choice — not the record's
  existence — marks someone configured and verified for that connection. This is distinct from
  the sharing table: intent vs. configured-and-verified. Opening requires **both** (reachable in
  the sharing graph AND passing verification for what is opened).
- **Observer ID:** a **random, opaque** string the overseer generates when it first creates an
  observer record, and stores in that record. It is passed to gatekeepers as the stable handle
  for this observer. We deliberately do **not** use `profile.id` (usually an email), to avoid
  tempting gatekeeper authors to parse identity out of it — identity is conveyed only via the
  verifier. The ID need not survive removal/re-add: a user who loses and regains access gets a
  fresh record and a fresh ID.
- **Verifier:** `Fetcher<GatekeeperUserVerifier>` minted by the *observer's own*
  `GatekeeperUser` (a specific connected account they chose). A persistent service stub — no
  disposal required.
- **Invariant maintained:** at workspace admission for `build`, or gadget admission for `use`,
  every in-scope gatekeeper has confirmed that the user may observe the data that session reaches.
  No later observation reachable by that session is allowed if the user may not see it.

---

## 4. Data model changes

### New overseer storage collection: `observers`

Add an `observers` collection to `OverseerStorage` (mirror the `gatekeepers` collection in
`overseer-storage.ts`, including a secondary index for reverse lookup):

```ts
type ObserverRecord = {
  // The sharing-table key for this user. Primary key of the collection.
  profileId: string;

  // Random, opaque, stable-for-this-record handle passed to gatekeepers.
  observerId: string;

  // The account the user chose to satisfy each in-scope gatekeeper binding.
  // Keyed by gatekeeper id (GatekeeperRecord.id). The accountId refers to a
  // ConnectedAccountRecord in THIS user's own User DO.
  accountChoices: { [gatekeeperId: number]: number };
};
```

- Primary index: `profileId` (open path looks up by the connecting user's profile).
- Secondary index: `byObserverId` (the `excludeObservers` path maps an opaque id back to a
  profile — see Step 5).

No change is required to `GatekeeperRecord`; vendor matching uses the existing
`creationSpec.vendorId`. Gatekeeper-internal observer bookkeeping (e.g. BigQuery's accessed-table
log) lives inside each gatekeeper's own DO and is out of scope here.

---

## 5. Work breakdown

### Step 1 — User DO: mint a verifier for a chosen account

Add a method to the User DO (`packages/workshop-backend/src/user.ts`), near
`getGatekeeperClassFor`:

```ts
// Mint a verifier from one of THIS user's connected accounts, identified by accountId.
// Returns null if the account is missing. Throws if it belongs to a different vendor.
async getVerifier(
  accountId: number,
  expectedVendorId: string,
): Promise<Fetcher<GatekeeperUserVerifier> | null>
```

Implementation: look up `this.storage.connectedAccounts.get(accountId)` and compare its stored
vendor with `expectedVendorId` (exact match) before returning `account.account.getVerifier()`.
Account selection is done by the frontend, but this server-side check must not trust that filtering
(see Step 3). A missing account returns null (re-prompt); a vendor mismatch throws (not a
legitimate UI state).

> Promise pipelining: callers can pass the returned promise straight into `addObserver()` without
> awaiting it (see the Cap'n Web note in `AGENTS.md`). The observer-open path awaits it because a
> null result means the account must be re-selected before calling `addObserver()`.

### Step 2 — Client-server API: a configuration callback on `open` / `openWorkspace`

We must avoid structured/typed errors for control flow (prohibited in this codebase) and must not
break promise pipelining in the common case. So `open()` gains an **optional callback** that is
invoked **only** when the opening user needs to configure gatekeeper accounts. In the common case
(owner, or an already-configured observer) the callback is never called, and `open()` resolves
without an extra round trip.

Add to the RPC API (`packages/workshop-shared/src/api.ts`) and thread through
`server.ts` `openWorkspace` → `overseer.open()`:

```ts
// Provided by the client when opening a workspace with openWorkspace(). Invoked by the overseer
// only if the opening user must choose connected accounts for one or more gatekeeper bindings
// before they can observe the workspace. The overseer does not resolve openWorkspace() until
// this returns.
interface ObserverConfigCallback extends RpcTarget {
  configure(needs: ObserverBindingNeed[]): Promise<ObserverAccountChoice[]>;
}

type ObserverBindingNeed = {
  gatekeeperId: number;
  vendorId: string;
  resourceTitle: string;
  resourceUrl?: string;
};

type ObserverAccountChoice = {
  gatekeeperId: number;
  accountId: number;   // an account in the opening user's own User DO
};
```

`open()` signature gains `configureObservers?: RpcStub<ObserverConfigCallback>`.

(Same goes for `openWorkspace()`, which is the public-facing API method on `AuthenticatedApi`.)

### Step 3 — Overseer: observer configuration & re-verification at `open()`

Hook into `open()` in the non-owner branch, after `effectiveRole` is confirmed and before
constructing the client interface. (Observer verification *is* the open()-time enforcement for
sensitive data; no `containsRestrictedData` check precedes it.)
The `NeedsConnections` signal is produced only *after* a valid role is
confirmed, so it never reveals a workspace's gatekeeper or resource metadata to an unauthorized
user.

Role resolution plus verification is one shared gate, `OverseerImpl.authorizeCollaborator`, and
every non-owner entry point that can surface workspace data runs it — `open()` interactively, and
the resume of a non-owner's agent turn (`#resumeAgent`) non-interactively: it passes `requireBuild`
and no configuration channel, so an unconfigured binding denies the initiator and ends the turn
with an error rather than prompting. A resumed turn acts on everything the workspace already read,
so it must not run with less verification than `open()` would demand.

Add a private helper on `OverseerImpl`, roughly:

```ts
// Bring `profileId` (a non-owner) into compliance as an observer for their `role`.
// May invoke `configureCb` to ask the user to choose accounts for not-yet-configured bindings.
// Re-verifies (re-runs addObserver) for already-configured bindings on every open.
// Returns when the user is fully verified; throws to deny access.
async ensureObserver(
    profileId: string,
    clientUser: Fetcher<User>,
    role: CollaboratorRole,
    configureCb?: RpcStub<ObserverConfigCallback>): Promise<void>
```

Logic:

1. **Select in-scope gatekeepers** from `this.storage.gatekeepers.list()`:
   - `build`: all gatekeepers.
   - one gadget (a `use` collaborator's `getGadget`): only those the gadget reaches —
     its bindings, the connection of every enabled hook waking it (or naming no gadget), and
     transitively its agent spawners' bindings — and
     connections a reached gadget recorded requirements through (`#gadgetReach`,
     `#enabledHookConnections`, `ObserverLedger.gadgetProducers` — a hook recorded for a
     still-provisional gadget reaches nothing until promotion; the merge diff reports that
     widening).
   - A `creationSpec` with a `vendorId` requires an account. The admin connection (`{type:
     "admin"}`, built in) verifies who the collaborator is with a `KernelObserverVerifier` the
     Workshop mints for them, and asks no account. Other specs need no verifier or account choice.

2. **Load the observer record** for `profileId`, reserving it if absent: a fresh random
   `observerId` and no `accountChoices`, written before anything awaits. Concurrent admissions by
   the profile (other tabs or devices) therefore share one id, and Step 5 can resolve it before any
   gatekeeper can name it. A reserved record admits nothing, since an observation checks only
   observers with a choice for its connection (§10). Build a working copy of its
   `accountChoices`. An out-of-scope entry is simply not consulted: nothing is verified against a
   gatekeeper outside what is being opened, so the choice sits there unread until the connection
   is back in scope (or another gadget reaches it) and the entry saves the collaborator from being
   asked again. A choice is never proof of verification: every open re-checks.

3. **Determine uncovered bindings**: in-scope account-requiring gatekeepers with no
   `accountChoices` entry in the record. Before prompting, cover a kernel-verified connection with
   `null` and automatically fill ambient bindings from the collaborator's matching provided
   singleton accounts. Ordinary bindings, missing ambient accounts, and bindings being re-prompted
   after a failed verification remain uncovered.

4. **If there are uncovered bindings**, invoke `configureCb.configure(needs)` with one
   `ObserverBindingNeed` per uncovered binding. If `configureCb` is absent (e.g. a non-interactive
   open), deny with `ACCESS_CONFIRMATION_ERROR_CODES.notAsked`; if `configure()` rejects, deny with
   the rejection's access-confirmation code (`cancelled`, `notAsked`), or `disconnected` for one
   without. Each denial names the workspace and, for a gadget grant, the gadget
   (`createAccessConfirmationError`). Merge the returned `ObserverAccountChoice[]` into a working
   copy of the record's `accountChoices`.

5. **Re-verify all in-scope bindings** (covered + newly chosen). For each, resolve the chosen
   account's verifier via `clientUser.getVerifier(accountId, bindingVendorId)` and call
   `this.getGatekeeperFacet(gk.id).addObserver(record.observerId, verifier)`. Run these with
   `Promise.all` + pipelining where possible.
   - The User DO compares `bindingVendorId` with the chosen connected account's stored vendor and
     **throws** on a mismatch. This server-side check is what guarantees a gatekeeper only receives
     a verifier minted by its own vendor; filtering account choices in the client is only a
     user-interface convenience.
   - If any `addObserver` **throws** (or `getVerifier` throws on vendor mismatch, or returns null
     for a disconnected account), the user is not (or no longer) allowed. Every such failure goes
     through one `fail()` path, and the user is offered a bounded number of re-prompts to repair
     (e.g. re-authenticate an expired account). On terminal failure the open is denied with a
     message naming each refused binding, and none of its choices is published. The persisted
     `accountChoices` are left as they are: an entry records the choice the user made so they are
     not asked again, and asserts nothing about whether the gatekeeper still admits them.
   - A failure rolls nothing back: every registration is kept, including ones this call added,
     since the `observerId` is shared with concurrent admissions and removing one could delete a
     registration another admission just made and published. De-registering is the fail-open
     direction (the gatekeeper stops naming them in `excludeObservers`). A registration left by a
     failed admission therefore keeps blocking the reads its connection excludes them from for as
     long as they hold access reaching it, even if no admission ever succeeds: exclusion drops it
     only once they lose access or no longer reach the connection, and the next successful
     `addObserver` overwrites its verifier. An admission whose record was deleted or replaced
     meanwhile is the exception: it de-registers its id as Step 6 describes.
   - A denial ends only this open. Sessions the collaborator already holds are untouched, and keep
     the access their own opens verified until they next re-open — the lazy-revocation residual
     described under "Known gaps" below.
   - A kernel-verified connection is handed the Workshop's verifier instead. Its refusal has no
     account to repair, so it denies the open at once, with no re-prompt, and `configure()` is
     never asked about it. `listObserverRequirements()` still lists it, under
     `ADMIN_CONNECTION_ID`, so the Share dialog can say who can open what is shared.

6. **Publish the verified choices** only after every in-scope binding verified: they are merged
   into the record as it stands then, so concurrent admissions keep each other's choices. A record
   deleted or replaced meanwhile, because the profile lost access, refuses the admission rather
   than reviving it. An admission that outlives its record this way, whether it verified or
   failed, de-registers its id from every connection as the teardown does.
   Publishing a choice is the moment the user becomes a configured observer of that connection;
   deleting the record is what triggers `removeObserver` (Steps 5 and 6).

Then in `open()`:

```ts
await this.impl.ensureObserver(profileId, clientUser, role, configureObservers);
```

Notes:
- **Re-verification every open is intentional.** It catches revocation of the user's underlying
  resource access promptly (caught at their next open). Gatekeepers for which re-running
  `addObserver` on every open is expensive should implement their own caching strategy — it is up
  to each gatekeeper to choose the right tradeoff between performance and immediacy of revocation.
- Re-verification of already-covered bindings does **not** pop the modal; it silently reuses the
  stored account choices. The modal is only for genuinely uncovered bindings (first open, a binding
  the owner added after this user last configured, or an ambient binding without a matching provided
  account).

#### Restarting when verification scope widens

Per-connection verification runs only at `open()` and `getGadget()` (only reads that report
`subresources` are also checked as they happen, see §10), so a live session is only ever as verified
as the scope that existed when it opened. When that scope **widens**, the overseer restarts the
workspace rather than trying to re-verify sessions in place: `#restartIfSessionsAffected` delegates
to `scheduleAccessRestart(reason)` — the same DO abort used to revoke a
collaborator (see `docs/sharing.md`) — so every client's browser reconnects and re-runs
`authorizeCollaborator`/`ensureObserver` against the new scope.

What it gates on is a **live session** holding the affected scope, not an entry in the sharing
table: severing sessions is all a restart achieves, so a collaborator who isn't connected has
nothing to cut, and a solo workspace is never disturbed. `OverseerImpl.joinSession` counts them
by role and, for `use`, by gadget, called synchronously in each client interface's constructor
and released in its `[Symbol.dispose]`; the owner is counted apart because the owner is never an observer.
Being synchronous is the point: the check can neither be skipped by a failed lookup nor land some
unbounded time after the change. The count is deliberately not derived from `#presence`, which a
session joins only once its `fetchProfile()` resolves — fine for a roster, fail-open for an access
decision.

The count covers everything the *overseer* mints into a collaborator session, not just the
top-level interfaces — anything that escaped it would let a widening find no session to sever.
Capabilities a *gadget* mints (an `RpcTarget` returned by a gadget method through the facet
proxy's method wrapper, re-exported to the client as an independently owned stub the overseer
never sees disposed) are structurally outside the count and are covered only by the facet abort
`bumpVersion` performs, which destroys the facet actor and every stub into it — root and
gadget-minted children alike:

- **Capabilities minted into a session** (`GadgetClientImpl`, `UseGadgetClientInterface`,
  `GatekeeperClientImpl`) each count for their own lifetime, since a client can dispose the parent
  interface while retaining a child stub. They join when minted for a collaborator (the
  constructor's `joinedAs` / `addGatekeeper`'s `joinAs`) and skip it for the owner's mints and
  internal construction. A `UseGadgetClientInterface` counts as a session holding its gadget. The
  raw gadget facet stub `connectToGadget()` returns counts the same way (`getGadgetFacet`'s
  `joinAs`, released when the stub is disposed, and for a `use` session counted for that gadget):
  it is the very stub an
  enabled hook's data flows through, and unlike a bind — which aborts gadget facets via
  `bumpVersion` — enabling a hook leaves existing facets running, so an uncounted retained facet
  would let that widening find no session to sever.
- **Known gap — `enableHook` neither counts nor aborts gadget-minted children.** The facet-stub
  lease above covers only the stub the overseer minted; a gadget-minted child is independently
  owned (see the preamble) and reachable only by the facet abort — which every binding mutation
  performs and hook enable, alone among the widenings, does not. A client that disposes its
  counted wrappers but retains a gadget-minted child therefore leaves that gadget's count 0 when a hook
  is enabled: no restart, no quarantine mark, and the retained child keeps reading the gadget
  state the now-live hook writes into, under stale verification. Reachable only when the gadget's
  own code returns such a stub to its caller and the client deliberately drops its wrappers; the
  required fix is an unconditional `bumpVersion([gadgetId])` in `enableHookRecord` — not gated on
  whether a restart fired, since the uncounted-child case is exactly the one where none does. (A
  retained `env.GADGET` loopback is the same shape via a route the abort cannot reach — it
  re-resolves the facet per call — and would additionally need a per-gadget generation stamp or
  per-call role authorization of facet access; the global `codeVersion` cannot serve, since
  bumping it for one gadget invalidates every gadget's loopbacks.)
- **Subscriptions** (`subscribeToMetadata`/`Presence`/`Workpieces`/`Actions`/`Chat`/`ConsoleLogs`,
  on both client interfaces, including the `use` interface's inert ones) are exports minted into
  the session like any other: a client can dispose the interface while a retained chat or action
  subscription keeps streaming gatekeeper-derived data. Each is wrapped in a handle that holds a
  lease for its own lifetime (`#subscriptionLease`); the owner's subscriptions pass through
  uncounted.
- **In-flight authorization** counts as a session-to-be: `authorizeCollaborator` holds a `build`
  lease across `ensureObserver`, and `authorizeGadget` a lease holding the gadget being verified;
  either can park indefinitely on collaborator-controlled awaits (the configuration modal,
  verifier RPCs). A widening then schedules the restart, the DO reset takes the parked open with
  it, and the client retries against the new scope. Between the lease's release and `open()` (or
  `getGadget()`) constructing the counted interface there are only microtask continuations, in
  which no incoming event can be delivered, so nothing can observe the count dip to zero across
  the handoff.
- **Resumed person-initiated turns** re-run `authorizeCollaborator` with `requireBuild`
  for the original non-owner initiator before inference, and hold a `build` lease through the
  resumed turn. This applies after a DO reset and after a decision pause. Denial ends the turn
  with an error; a later approver cannot lend it their authority.
- **Known gap — a spawn started while a restart is pending.** A `use` collaborator holding a
  bound spawner's loopback can start a spawn during the window between a connection widening's
  restart being scheduled and the reset landing (the widening blocks the newly reached
  connection, not the vendorless spawner, which nobody is verified against). The spawn persists
  an `ActiveAgentRecord` that the reset's storage sync commits. Its initiator is a gadget, so the
  person-initiated resume check above does not apply: it can complete with its creator's
  authority against the pre-widening scope. (A widening that exposes a *gadget* through a
  spawner does block that spawner, and its queue refuses to spawn while blocked, so this gap is
  limited to newly reached connections.) It is bounded: the resumed turn has no external egress,
  its output lands in workspace state, and every `use`-role reader of that state re-verifies at
  their next open against the now-widened scope — so the only unverified consumption is inside
  the restart's own delivery window, which the design already tolerates for sessions the reset
  is about to sever. Closing this gap still needs lifecycle authorization for gadget-authored
  turns; re-checking person-initiated resumes alone does not cover it.

Five events trigger it:

| Event | What grows |
|---|---|
| `addGatekeeper()` with a vendor-backed `creationSpec` | **build** scope — a live `build` session can `getGatekeeperById()`/`openSession()` on it with no observer check |
| `bindWorkpiece()` for a permanent (non-`chatId`) edge onto a vendor-backed connection — or onto an agent spawner that binds a gadget the binding gadget did not reach | that gadget's scope, and the scope of every gadget whose agent spawners reach it — the gadget UI a session holding it drives can now invoke the connection, or drive the newly reached gadget, whose recorded history its holders were never verified against |
| A merge that promotes a pending binding edge, or a pending gadget's bindings, into a permanent gadget's reach — or promotes the gadget an enabled hook was recorded for | those gadgets' scopes, same reason (a newly promoted gadget's own scope widens too, but nobody can have opened it yet, so it severs nobody); a promoted hook gadget makes the hook live, widening the scopes that reach that gadget, as `enableHook` does |
| `enableHook` on a vendor-backed connection the hook's gadget does not already reach | that gadget's scope (and its spawner readers') — the hook delivers the connection's data into the gadget it wakes, which is `BoundHookRecord.gadgetId` (or `defaultGadgetId`), trusted as it is for the firing's attribution (§10); a hook naming no gadget counts as waking every gadget, and one recorded for a still-provisional gadget reaches nothing until promotion (the merge diff reports that widening) |
| Approving a creation queued by the agent's `createExternalResource` | every role's scope — the connection was published without a restart because until now it only simulated its resource, so nobody was verified against the real one. The restart is unconditional on role, since the connection may already be bound |

Scopes widen independently, so each trigger passes what it grew and the restart
is skipped when no live collaborator session holds it: a new connection is in every `build`
collaborator's scope at once but in no gadget's until one binds it, and binding one to gadget A
enters A's scope (having been in `build` scope since it was created) but not gadget B's. Sessions
are counted per gadget (`joinSession("use", gadgetId)`, held by each `UseGadgetClientInterface`,
its facet stubs, and in-flight `authorizeGadget` calls), so a session holding only B is not severed
when A widens, and a `use` workspace shell, which holds no gadget, is never severed by a gadget's
widening.

The three gadget-scope triggers share one helper (`#restartIfGadgetScopesWidened`) that compares
what each gadget reaches before and after rather than firing on any mutation: most merges promote
something, and a promoted gadget with no bindings, an edge onto a vendorless connection nobody is
verified against, a second name onto a connection the gadget already reaches, or a hook on an
already-bound connection all widen nothing and must not sever a shared workspace for nothing.
Because the comparison is per gadget, binding to A a connection B already reaches still widens A.
Two things widen a gadget: an account-requiring connection it newly reaches, and a gadget it newly
reaches through an agent spawner. The second widens it even when no connection is new, because
admission to A also checks the recorded history of every gadget A reaches, and the
connections that history was read through (`#observerScope`): with A and B both reporting
subresources through connection C, a spawner exposing B to A adds no connection, but adds B's
subresources on C, and on any connection B read through before and has since unbound.

Shrinking scope needs no restart (`unbindWorkpiece`, `removeGatekeeper`, `disableHook`,
`deleteHook`): a narrower scope can never under-verify a session admitted at the wider one. That
rule is about *sessions* — the capabilities a hook firing was already issued (`startHook`'s
callback and approval queue) are held outside the DO, in other DOs and across resets, and would
otherwise outlive a shrink un-revoked. So `startHook` returns a per-firing wrapper over the stored
persistent callback and a queue that both re-check the hook record on every call
(`requireLiveHook`), implementing the session contract documented on `Gatekeeper.bindHook`: the
record flip is an authoritative kill even for firings already handed out, and a delivery racing a
disable throws.
(`removeGatekeeper` also synchronously deletes the connection's hook records — the authoritative
kill, since `startHook` re-checks the record before every delivery — and fires the gatekeeper-side
disables best-effort rather than awaiting them, so a hung gatekeeper can't keep an orphaned hook
delivering. The hook state flips guard that kill against their own gatekeeper round trips, whose
awaits leave the input gate open: `enableHookRecord` re-reads the hook and its connection after
`controller.enable()` resolves — refusing, with a best-effort compensating disable, when either
was deleted meanwhile, since re-putting the captured record would resurrect an enabled hook the
widening detector can't even see — and `disableHook` likewise re-reads rather than re-putting a
deleted record back as a zombie.) Role *rises* (`addCollaborator`, share-key redemption) are
deliberately not triggers
either — a live session's capability set is fixed at open, so raising someone's graph role does
not widen the session they already hold.

The restart is what makes `addGatekeeper()`'s publication order load-bearing. The DO's input gate
is open across the gatekeeper's `describe()` and ids are allocated sequentially, so publishing the
record before that await would let a live `build` session guess the id and `openSession()` on the
owner's brand-new connection — which gates on nothing but record existence — for as long as
`describe()` took, all of it before the restart severed it. The record is therefore published
exactly once, after `describe()` resolves; `getGatekeeperFacet(id, cls?)` takes the class directly
so nothing needs the early put.

The reset itself lands only after a ~100 ms response-delivery delay, and the widening write must
be durable before it (or the change is lost with the restart) — so when a restart was actually
scheduled, every trigger additionally marks the widened connection ids in the in-memory
`#gatekeepersPendingRestart` set: `addGatekeeper` marks the just-published id, and the three
gadget-scope triggers mark each connection their diff widened, plus every spawner on the route to
a newly reached gadget (a spawner's queue checks the mark before it starts an agent, so a spawner
session opened before the mark spawns nothing while it stands). Marking gatekeeper ids suffices as
quarantine because a binding loopback is not a session but a per-call route: its props name the
target and every call re-resolves a session through `openGatekeeperSession`, where the mark is checked —
so the quarantine holds even for a loopback retained across a facet abort or the reset itself,
which is *not* merely "re-minted on facet reload"). Every route to a marked connection refuses with a retryable error
(coded `GATEKEEPER_ERROR_CODES.pendingRestart`, so a client can wait for the reconnect instead) until
the reset destroys the mark along with the sessions: `getGatekeeperById` (the mint clients
pipeline on), `openGatekeeperSession` (which client opens and binding loopbacks both pass through), the
slash-command invoke in `#prepareChatMessage`, `GadgetClientImpl.bindWithSuggestedName`, and
`startHook` — the inbound gatekeeper→gadget delivery route, whose arming enable may itself be the
widening that scheduled the restart — while the enumerating routes (`listSlashCommands`, the
ambient catalog load and seed materialization in `prepareChatBindings`) silently omit it until
clients reconnect. Publish,
restart-check, and mark share one synchronous block, so no request can interleave between the
change appearing and the block taking effect; marks are only ever set when a restart is
scheduled, since nothing else would clear them.

Enforcement is therefore at admission, within the ~100 ms abort delay of the moment the change is
determined — the change itself, for every trigger — and held to what the collaborator opened
(edge case 4 below).

### Step 4 — Frontend: the configuration modal

Implement the `ObserverConfigCallback` on the client. When the overseer calls `configure(needs)`:

1. Group the `ObserverBindingNeed`s by `need.vendorId`, and find the user's candidate accounts for
   each vendor by filtering the existing `subscribeConnectedAccounts()` results by vendor.
2. If one or more accounts match, pre-select one arbitrarily as the default; let the user change
   it via a dropdown that sets every connection of the vendor. (Most users have one account per
   vendor and will just click "OK".) An expandable list of the vendor's connections lets the user
   override the account for individual connections. Each account must hold every grantable
   resource type the connections it was chosen for need.
3. Include forced auto-provisioned accounts in the subscription. If **no** account matches, use
   `listAddableGatekeepers()` to identify optional auto-provisioning vendors and provision those
   directly; otherwise use the existing `connectAccount` flow. Then include the new account as the
   choice.
4. Resolve `configure()` with one `ObserverAccountChoice` per binding, each carrying the account
   chosen for it. If the user cancels / can't provide an account, reject with
   `createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.cancelled)` (or `notAsked` when
   the client chooses not to ask); the overseer denies the open with that code and the UI shows an
   access-denied state.

Messaging: "To open this Gadget, choose which of your «Vendor» accounts to use, so we can confirm
you're allowed to see the data it uses."

### Step 5 — Overseer: forward exclusion in `authorizeObservation()`

Extend `authorizeObservation()` (in `overseer.ts`) to honor `description.excludeObservers`.
Because v1 has no per-thread hiding, an excluded-but-named observation can only proceed when the
named observer cannot reach it at all: either they have *already lost access* in the sharing graph,
or the connection that produced it is outside their access's forward reach.

For each id in `description.excludeObservers`:

1. Map the opaque `observerId` → `profileId` via the `observers.byObserverId` index. If there is
   no record, the id is not an active observer → ignore it. Admission reserves the record before
   registering its id with any gatekeeper (Step 3), so a named id resolves until the record is
   torn down.
2. Check sharing-graph reachability for that `profileId`
   (`SharingManager.getEffectiveAccess` / `computeEffectiveAccess`).
   - **Still authorized, and the producing gatekeeper is in that access's forward reach → throw**,
     blocking the observation (degrade to per-observation lockdown). Use a clear message, e.g.:
     `"This observation was blocked because it contains data that a current collaborator is not permitted to see."`
   - **Still authorized, but the gatekeeper is outside that access's forward reach → allow** for
     this observer, and drop their registration on *that gatekeeper only*
     (`removeObserver(observerId)`), keeping the record. The forward-reach check in
     `#enforceExcludeObservers` is deliberately narrow and
     fail-closed: the only way out is "access is `use`, the connection requires an account, and
     no gadget their access includes reaches it" (`#gadgetReach` — an enabled hook keeps writing
     the connection's data into a gadget the collaborator can open, and a bound spawner's env
     keeps handing it to agents the collaborator can spawn, so both block exactly as a binding
     does). The test spans every gadget their access includes, opened or not, because
     registrations and exclusions cover the connection rather than one gadget: an exclusion it
     names while gadget B reads still blocks if the collaborator holds gadget A and A reaches the
     connection too. Reported subresources (§10) are checked per gadget, but do not narrow an exclusion.
     This deliberately differs from admission: `#inScopeGatekeepers` also includes historical
     producers with requirements recorded by a reached gadget, to protect data its state may
     retain. Those requirements do not create a route for new observations. Such a producer's
     registration is removed here and re-added at the next gadget open, which must still pass
     verification for the retained data. Without recorded requirements, an unbound connection
     stays outside admission scope until a rebind makes it reachable again.
     **Known gap: "outside forward reach" does not yet imply "cannot reach".** This classification
     derives reachability purely from stored graph state, but a binding loopback's props name the
     gatekeeper id — never the (gadget, binding) edge — and every call re-resolves a session
     without revalidating any edge, so a loopback retained across the unbind (returned by a
     gadget method to a browser client, persisted in the gadget's own facet storage, or parked in
     `agentCallbackArgs` and re-injected later) keeps opening sessions until `removeGatekeeper`.
     Unreachability is currently assumed rather than enforced; the required fix is a per-call
     edge check (`#assertBindingEdgeLive`, matching on binding *target* for gadget callers) in
     `startGatekeeperSession`'s gatekeeper branch, beside `openGatekeeperSession`'s quarantine check. Until
     it lands, this arm is fail-open twice over: the observation is admitted, and the
     de-registration stops the gatekeeper naming that observer in `excludeObservers` at all, so
     every later observation is admitted too — until a rebind plus a fresh open re-registers
     them.
   - **No longer authorized → allow** for this observer, and **delete their observer record**
     (and best-effort `removeObserver(observerId)` on all gatekeepers). They are no longer set up
     to observe; if they ever regain access they reconfigure from scratch (Step 3).
3. If, after evaluating all excluded ids, none can reach the observation, allow it. Every id is
   classified before anything is torn down, so a blocked observation leaves no teardown behind it;
   the removals are then all issued together and awaited with a single `Promise.all`. A fresh
   open's `addObserver` racing one of those `removeObserver` RPCs on the same (observer,
   gatekeeper) pair is ordered behind it (`#withObserverGatekeeperLock`; the overseer is the only
   caller of either, so ordering its own calls is sufficient), so a fresh registration is never
   silently undone. An observer put back in reach while the teardown is in flight — a bind plus a
   fresh open landing inside a removal's window — is admitted for this one observation; that is
   the same tolerance as the restart window (see "Restarting when verification scope widens").

This is the runtime counterpart of `addObserver`: `addObserver` covers observers configured
*after* data was read; `excludeObservers` covers data read *after* observers were configured.
Persisting the observation record itself is unchanged; we only gate it.

> Why not also worry about authorized-but-not-yet-configured users here? A user not yet registered
> with a gatekeeper cannot be named in its `excludeObservers` because it does not know their id
> yet. When that user later opens and configures, `addObserver` re-checks them against *all* past
> observations (including restricted ones) and denies the open if they cannot observe that data.
> Forward exclusion handles already-configured observers, users *mid*-registration, and users
> whose failed admissions kept their registrations. Their record is reserved before any
> `addObserver` call, so item 1 resolves them while that record remains current, even if no
> admission ever succeeded.

### Step 6 — Overseer: remove observers on sharing changes

When sharing changes, configured observers who lose access must be torn down. In the overseer
methods wrapping `SharingManager` mutations (`removeCollaborator`, `revokeShareLink`, and role
downgrades — see the matching methods on `OverseerClientInterface` and `SharingManager`):

- The **session-severing restart is scheduled first**, in the same synchronous step as the sharing
  mutation, and only then does the best-effort teardown below run: the teardown crosses gatekeeper
  and User-DO round trips that can stall or hang, and a revoked collaborator's live sessions must
  not outlive it. The reset's ~100 ms delay gives the cleanup a head start; whatever it cuts off
  self-heals (a leftover registration is lazily cleaned at exclusion time or by a later open, a
  stale cached workspace listing just yields a denied open).

- After a mutation, use the returned `AffectedCollaborator[]` to find users who **lost access**.
  For each who is now unreachable, if they have an observer record: delete the observer record,
  then best-effort `removeObserver(record.observerId)` on **all** gatekeeper facets.
- For access that **narrowed without being lost** (`build` → some gadgets, or one gadget of
  several), optionally `removeObserver` (and drop the corresponding `accountChoices` entries) for
  connections no gadget they still hold reaches. Safe to defer — an over-broad observer set only
  ever errs toward stricter future checks — but it keeps gatekeeper state tidy.
- All these calls are best-effort: log and continue on error. An orphaned observer entry only
  causes superfluous future checks, never a data leak: a registration is what *admits* an open,
  and every open re-runs `addObserver`, so a stale one grants nothing on its own — while
  `authorizeObservation`'s exclusion gate re-checks the live sharing graph for any id a gatekeeper
  still names. Account choices are only ever published for a party who passed verification of
  them; a reserved record carries none.

> Multi-gatekeeper sequencing/atomicity is an overseer implementation detail, not part of the
> shared interface. Because `addObserver` is re-run every open and `removeObserver` is idempotent,
> a failure mid-teardown self-heals: the next open re-verifies, and `authorizeObservation`'s
> sharing-graph check is always authoritative regardless of stale gatekeeper memory.

### Step 7 — Gatekeeper interface contract (hand-off note)

The per-gatekeeper implementations are out of scope (separate plans), but to keep the Workshop
and gatekeeper teams aligned, document the contract the Workshop relies on. Most of this is
already in the JSDoc in `gatekeeper.ts`; add anything missing there rather than duplicating:

- `getVerifier()` returns a persistent service stub representing the calling user's account; the
  Workshop only ever passes it back to the *same vendor* that minted it.
- `addObserver(observerId, verifier)` MUST throw if the user represented by `verifier` is not
  allowed to observe everything read through this gatekeeper so far. The Workshop calls it on
  every open of every authorized observer (re-verification); gatekeepers should cache as needed.
- `removeObserver(observerId)` MUST be idempotent.
- A gatekeeper that wants to restrict a future observation to a subset of observers sets
  `excludeObservers` (the opaque ids it was given) on the `ObservationDescription`; the Workshop
  will block the observation unless every named observer has already lost access.

---

## 6. Edge cases

1. **Owner is never an observer** — the owner always has `build` and is excluded from the
   collaborators table; `ensureObserver` runs for non-owners only.
2. **Collaborator disconnects a chosen account later** — next open,
   `getVerifier(accountId, bindingVendorId)` returns null; treat the affected binding as uncovered
   and re-prompt via the modal. A mismatched-vendor account (only reachable by bypassing the UI)
   throws and denies the open.
3. **Underlying resource access revoked** — caught at the next open because `addObserver`
   re-runs the live check and throws; the open is denied. Consistent with the lazy-revocation
   model in `sharing.ts`, and the residual under that model is the same one: only the open being
   attempted is denied, so a collaborator who never opens again is never asked, nothing detects
   their revocation, and the sessions they already hold keep the access their own opens verified.
   The persisted `accountChoices` are left alone — an entry records the account the user picked so
   they are not asked again, and never asserted that the gatekeeper still admits them. An
   operational failure (vendor outage, expired credential) is treated the same way — the overseer
   cannot tell it from a settled denial — and the collaborator gets back in as soon as a repaired
   open re-verifies them.
4. **`containsRestrictedData` interaction** — coverage is enforced at *admission*, not per
   observation: `ensureObserver` re-verifies `build` collaborators at workspace `open()`, and `use`
   collaborators at each gadget's `getGadget()`, against the connections and requirements in scope
   for that admission. Scope widening restarts live sessions (see "Restarting when verification
   scope widens"). Setting `containsRestrictedData` also
   puts the workspace into a restricted mode: web fetches reach only the hosts an admin trusts with
   that data or, where the admin allows it, a URL a user approves, and every action requires manual
   approval (a chat in Auto is treated as in Review), the
   approver checking the action text for restricted data. An action whose description is not complete
   (`ActionDescription.descriptionIsComplete`) is accepted and flagged to the approver; only git
   pushes are refused.
   Verification is held to what each collaborator opened, because `ensureObserver` can never
   verify beyond it: a `use` collaborator can't be covered for a gatekeeper their gadget doesn't
   reach (one it doesn't bind, no enabled hook feeds, and none of its agent spawners
   bind — see `#gadgetReach`). Unbinding shrinks a gadget's scope silently, so a formerly-bound
   producer's later restricted reads that omit `subresources` are not covered for `use`
   collaborators added after the unbind. Accepted because `use` sessions cannot read chat history
   or the action log, and a rebind restores coverage at the next open. (A producer stays in the
   gadget's scope through the subresource requirements the gadget recorded through it.)
   The *never*-bound flavor of the same skip is broader: a producer reachable only through
   chat bindings (an ambient singleton the agent reads in chat) was never in any gadget's scope
   — the agent can persist its restricted data into gadget code or storage without any `use`
   collaborator ever having been verified against it, and there is no prior binding for
   "re-bind" to restore.
   Accepted on the same grounds: coverage there is unverifiable by construction (the
   liveness argument above), `use` sessions still cannot read chat history or the action
   log, so the exposure is limited to what the agent chose to persist, and the forward
   remedy is binding the producer to a gadget — that puts it in the gadget's scope, so every
   collaborator holding it is verified against it at their next open.
5. **Owner adds a new binding after sharing** — existing observers see an incremental modal for
   just the new binding on their next open, and may be denied if they lack access to the new
   resource (inherent to the security model). Because that next open is what verifies them, the
   addition restarts a shared workspace (see "Restarting when verification scope widens"): every
   client reconnects within ~100 ms and re-opens at the new scope, so no session keeps watching a
   connection its holder was never verified against. A connection added *while a collaborator's
   verification is parked* on an await (the modal, verifier RPCs) is covered by the same restart:
   the parked open holds an authorization lease that counts as a session of its role, so the
   widening schedules the reset, which takes the parked open with it, and the client retries
   against the new scope. The residual is the ~100 ms window itself — during which the new
   connection is unreachable anyway (`#gatekeepersPendingRestart`) — and it is inside the
   revocation window the sharing model already accepts.
6. **Performance** — `ensureObserver` does one `getVerifier` + one `addObserver` per in-scope
   gatekeeper per open. Parallelize with `Promise.all` and pipe the verifier promise straight into
   `addObserver`. Expensive gatekeepers cache on their side.
7. **`use`-role observers and `excludeObservers`** — `use` observers are only configured against
   connections a gadget they opened reaches, so they never appear in `excludeObservers` from a
   connection that was never in such a scope (the gatekeeper doesn't know their id). The Step 5
   logic handles this naturally (unknown id → ignored). A connection that *was* in scope and has
   since left every gadget their access includes (unbound, with no enabled hook keeping it
   reachable) is the different case Step 5's scope test handles: the gatekeeper still knows the
   id, but the observer can no longer reach what it produces, so they are de-registered from it
   instead of blocking.
8. **Removing a connection that read restricted data** — by design, `GatekeeperClient.remove()`
   lets any `build` member delete a connection without owner approval, even when the workspace
   has read restricted data from it. Deleting the connection removes its observer check, including
   for data it supplied that remains in gadget storage or in chats that recorded no requirement
   (`remove()` is refused while a chat that did exists; see "Removal" in §10). The
   workspace share dialog offers it to whoever may invite, which is every `build` member unless
   `ownerInvitesOnly` is set and then only the owner, on its Protected resources page for each
   non-ambient connection listed there, behind a confirmation that says recipients will no longer
   be verified against it, that gadgets and agents can no longer read from it, and which chats
   that read through it (`GatekeeperClient.listChatsUsing()`) are deleted with it. The
   confirmation does not mention the data that stays in the workspace.
   The page lists what `listObserverRequirements()` returns, which is connections to a vendor:
   never an AI-model connection or an agent spawner.
   When a user removes a connection, Workshop records its queued actions as rejected by that
   user without asking the gatekeeper to reject them. They stay in action history but cannot be
   approved. A removal is refused while a decision on one of them is in flight.

---

## 7. Testing

- **Observer record / sharing accessors:** unit-test any new `SharingManager` accessor and the
  `observers` collection indexes (lookup by `profileId` and by `observerId`).
- **`ensureObserver`:** with a mock gatekeeper facet that records `addObserver`/`removeObserver`
  calls and can be configured to throw, and a mock `clientUser.getVerifier`:
  - build = all gatekeepers in scope; use = named bindings only.
  - first open invokes the `configure` callback with all account-requiring bindings; subsequent
    opens do not (record covers them) but still re-run `addObserver`.
  - a thrown `addObserver` denies the open without publishing its choices, and keeps every
    registration, a first open's included.
  - concurrent admissions by one profile share its `observerId` and keep each other's choices.
  - missing account → binding reported as a need to the callback; callback rejection denies open
    with its access-confirmation code (`disconnected` if it carried none).
- **`authorizeObservation` exclusion:** observation naming a still-authorized observer throws;
  observation naming an observer who lost access proceeds and deletes that observer record (+
  `removeObserver`); unknown id is ignored.
- **Sharing-change teardown:** removing a collaborator / revoking a key deletes their observer
  record and calls `removeObserver` on all gatekeepers.
- **Frontend:** the config modal lists accounts from `subscribeConnectedAccounts()` filtered by
  vendor, defaults to one, supports changing it, and routes to the connect flow when none match.
- Per-gatekeeper integration tests of real `addObserver`/`getVerifier` belong to the separate
  per-gatekeeper plans.

---

## 8. Suggested sequencing

1. **Data model + User DO** — add the `observers` collection (Step in §4) and `User.getVerifier`
   (Step 1).
2. **API plumbing** — `ObserverConfigCallback` + `open()`/`openWorkspace()` signature (Step 2).
3. **Overseer enforcement** — `ensureObserver` and the `open()` hook (Step 3). Land with a
   temporary "deny if `configureCb` absent / any uncovered binding" path so server logic can be
   tested before the UI exists.
4. **Frontend modal** — implement `ObserverConfigCallback` (Step 4), turning denials into a usable
   configuration flow.
5. **Forward exclusion + teardown** — `excludeObservers` handling (Step 5) and observer removal on
   sharing changes (Step 6).
6. **Per-gatekeeper plans (separate docs)** — implement real `addObserver` / `getVerifier` /
   `removeObserver` for each gatekeeper, and document the verifier pattern in the
   `write-gatekeeper` skill. **Must be completed before deploying the feature to prod.** The
   per-gatekeeper strategy decisions that feed those plans are recorded in §9.

---

## 9. Per-gatekeeper observer-tracking strategy

This section records the **strategy decision** for each existing gatekeeper — i.e. *how* each one
should satisfy the `addObserver` / `removeObserver` / `getVerifier` contract from §7. The actual
implementation of each is still a separate follow-up plan (sequencing step 6 above); this section
fixes the approach so those plans can proceed consistently.

### 9.1 Strategies

Strategy is chosen **per resource type** (per `Gatekeeper` DO class / binding), **not** per
gatekeeper package — a single package (e.g. `gatekeeper-google`) may use several strategies across
its resource types.

- **A — Private-only.** Non-owner observers are refused: `addObserver()` unconditionally throws,
  or admits only an observer whose verifier stands for the very account the binding reads with,
  whose holder sees nothing new (MCP Server Portals).
  For data that must additionally never leak back out, the `containsRestrictedData` restricted
  mode (web fetches reach only admin-trusted hosts or user-approved URLs, and every action requires
  manual approval —
  a chat in Auto is treated as in Review — the approver checking the action text for restricted data) is
  available separately; combined with strategy A it makes the workspace effectively private once
  sensitive data is observed.
  `getVerifier()` must still exist (the overseer mints one on every open) but is never consulted,
  except to name the account in that variant.

- **B — ACL check (single unit).** The resource is treated as one atomic unit.
  `getVerifier()` mints a verifier exposing the observer's vendor identity (via the
  "non-standard method on the verifier" pattern; see `GatekeeperUserVerifier` in `gatekeeper.ts`).
  `addObserver()` resolves that identity and checks it against the bound resource's ACL, throwing
  on failure. Gatekeepers should cache per-open to bound cost (see the note on `addObserver()`).
  No `excludeObservers` is needed:
  the whole unit is covered up front, so nothing read later could be invisible to a verified
  observer.

- **C — Data-set tracking.** The `Gatekeeper` DO maintains its own log of the **data sets** it has
  actually observed (e.g. BigQuery dataset, Linear team, Notion page/database, Supabase project),
  plus the set of current observers. `addObserver()` verifies the observer against **every** logged
  set so far. When a later observation first touches a **new** set, the gatekeeper re-verifies all
  current observers and sets `excludeObservers` for any who fail (the overseer then blocks the
  observation per the `excludeObservers` contract). `removeObserver()` drops the observer from
  the tracked set. Each per-set check reuses the same ACL primitive the corresponding narrow (B)
  binding uses.

- **D — Low-stakes.** No information-flow tracking. `addObserver()` / `removeObserver()` are
  no-ops; any collaborator may observe. `getVerifier()` returns a trivial verifier (the overseer
  still calls it, so it must exist and not throw).

- **N — N/A.** The gatekeeper exposes no resources, so it is never an in-scope binding; nothing to
  implement.

### 9.2 Decision table

| Gatekeeper | Resource type / binding | Strategy | `addObserver` behavior |
|---|---|---|---|
| **cloudflare** | Workers Observability (account / one Worker) | **B**, kernel-checked (§10) | Every read, through either binding, reports the account it queried as `account/<accountId>`; no Worker is a subresource. `verifyObserverAccess` allows an observer only if an account-wide telemetry read through their own connection succeeds in that account: 400/401/403/404 deny, anything else fails the call. The observer's `UserAccount` reuses an allowed answer for up to 15 minutes and a denial for up to 15 seconds, counted from when it asked Cloudflare and only until its credentials are next installed; a connection with no usable credentials, or whose grant lacks `workers-observability.read`, is denied without asking, and a check a reconnect overtakes fails. `addObserver` still checks live, for reads made before reads reported a subresource, the same read for an account binding and one filtered to the Worker's name for a Worker binding. |
| **email** | Email Mailbox | **D**, kernel-checked (§10) | Every hook delivery reports explicit `subresources: []`: the mailbox is a synthetic per-gadget inbound address, so the gadget's collaborators are the intended audience. `verifyObserverAccess` allows every observer; `addObserver` stays a no-op. `getHistoricalSubresources` returns `[]`, since `addObserver` never restricted anyone. |
| **spotify** | Account / Playlist | **D**, kernel-checked (§10) | Every account and playlist read reports explicit `subresources: []`: personal, low-stakes, no corp-security concern. `verifyObserverAccess` allows every observer; `addObserver` stays a no-op. `getHistoricalSubresources` returns `[]`, since `addObserver` never restricted anyone. |
| **homeassistant** | Instance / Area / Label / Device / Entity | **D**, kernel-checked (§10) | Every read reports explicit `subresources: []`: self-hosted personal, and the pasted long-lived token is all-or-nothing with no per-user/per-entity ACL oracle to check against. `verifyObserverAccess` allows every observer; `addObserver` stays a no-op. `getHistoricalSubresources` returns `[]`, since `addObserver` never restricted anyone. |
| **github** | Repo / Issue / PR | **B**, kernel-checked (§10) | Issues/PRs inherit the repo ACL, so the repo is the atomic unit, and the policy is repository readability: no narrower permission some reads need (CI logs, Actions, checks) is checked, and passing doesn't mean GitHub shows every reader everything the binding's account read. Every read — each listing page, an empty result, a cache hit or a simulated one, CI, and every hook delivery — reports the repository by GitHub's numeric id as `repo/<repoId>`, the id the binding pinned on first use. Nothing is read until it is pinned, and requests are bound to it — REST addressed as `/repositories/<id>/...`, GraphQL checked against its `databaseId`, issue search and git fetches and pushes sent to the name the id has now, a search or fetch failed if it changed before GitHub answered — so a rename or transfer keeps the identity and a repository later created under an old name is never read in its place (a push, which GitHub has applied once it answers, is not checked again, so one racing both the rename and the reuse could land elsewhere). Caches filled while reads were addressed by name are discarded on upgrade. `verifyObserverAccess` allows every observer when the binding's owner finds the pinned repository public at `GET /repositories/<id>`: visibility is the repository's own, and every read uses the owner's token, so it has just worked; the answer is reused for up to 15 minutes, and an owner answer that says nothing (expired credentials, a rate limit, an outage) counts as not public. Otherwise it allows an observer whose own account GitHub answers for at `GET /repositories/<id>`, denying on 404 or a 403 that isn't a rate limit and failing on anything else; the observer's `UserAccount` reuses a grant for up to 15 minutes and a denial for up to 15 seconds, partitioned by its connection, so a reconnect asks afresh, and only while its credentials are live: a disconnected or confirmed-dead grant fails the check. `addObserver` still asks, on every open, uncached and with the observer's token alone, for reads made before they reported the repository: whether the observer can read the repository the binding's name names now, as releases that read by name asked, since what those read may have come from a repository that took the name, and the same check of the stored id once the binding has pinned one (it never pins, and without an id it has read nothing by it). |
| **gitlab** | Project / Issue / MR | **B**, kernel-checked (§10) | Issues/MRs inherit the project ACL, so the project is the atomic unit, and the policy is that the observer's own account can see the project (`GET /projects/<id>` 2xx, member or not, so a non-member of an internal or public project qualifies; 403/404 denies) and read each GitLab project feature (`*_access_level`) the workspace's reads drew data from: reads report `project/<projectId>/feature/<repository|issues|mergeRequests|builds>`, allowed on a 2xx from one row of `…/repository/branches`, `/merge_requests` or `/pipelines` with their token, or for issues on GraphQL's `issuesEnabled`, since the issue listing answers `200 []` to a user they are closed to. A disabled feature returns no data, so no read names it and it never blocks. Every read — each listing page, an empty result, a cache hit or a simulated one — reports the project by GitLab's numeric id (an empty listing page names no feature, since it discloses none of its data, so a feature turned off never blocks) as `project/<projectId>`, the id the binding pinned on first use, and beside it what GitLab guards item by item that the read returned, since no project-wide answer covers it: `project/<projectId>/issue/<iid>` for each confidential issue (an issue's discussion, on every page, when the issue is confidential), `project/<projectId>/issue/<iid>/note/<noteId>` or `.../mergeRequest/<iid>/note/<noteId>` for each internal note, a job log `project/<projectId>/jobTrace/<jobId>` (a debug trace fills it with CI/CD variables only Developers see), and a test report `project/<projectId>/jobArtifacts/<jobId>` for each job its summary, as GitLab shows the binding's account, names (`build_ids`; from 19.1.4 GitLab filters test reports by `artifacts:access`); failed tests are read per failing suite through GraphQL's `testSuite(buildIds:)` by exactly the jobs they name, so what was read and what is named cannot drift apart; a retried attempt an earlier release named is checked by the latest attempt of its name. `project/<projectId>/role/<developer\|maintainer>` IDs earlier releases reported read as `project/<projectId>`; `project/<projectId>` itself meant Reporter membership, then a check of all four feature listings, and now the project's visibility alone, which is also what legacy records of it (written when it covered all data) are checked as — an accepted loosening. Nothing is read until the id is pinned, and requests are bound to it — REST addressed as `/projects/<id>/...`, git fetches and pushes sent to the path the id has (a push's read afresh, a fetch's from the project read cached for up to 30 seconds), a fetch failed if the path read afresh once GitLab answered differs from the one it was sent to — so a move keeps the identity and a project later created at an old path is never served in its place unless the path moves away and back between the path sent and that check. Caches filled while reads were addressed by path, or before issues and notes carried their `confidential`/`internal` flags, are discarded on upgrade. `verifyObserverAccess` allows an observer who can see the project, by id, failing on any answer but 2xx, 403 or 404; a feature ID needs that and its listing; an item ID needs its project and its feature (job → builds, issue → issues, note → issues or mergeRequests), then its own probe with their token: a confidential issue or internal note must read 2xx (`GET …/issues/<iid>`, `…/notes/<noteId>`; GitLab answers 404 to a reader it hides it from, to one that is gone, and to every non-administrator for a banned user's hidden issue, so a 404 denies whatever the observer's role), a job's `/trace` must not be refused (403), a job's test reports need the observer's own `test_report_summary` of its pipeline to list the job, and an erased or deleted job, or its gone log or test report, allows: nothing is left to withhold. Accepted over-denial: a feature turned off after a read named it denies everyone, and a confidential issue or internal note deleted or hidden since it was read denies everyone. The observer's `UserAccount` reuses a grant for up to 15 minutes and a denial for up to 15 seconds, per ID, partitioned by its connection, and only while its credentials are live. Bindings minted since every read reported its project carry `reportsSubresources: true` props, and their `addObserver` and `removeObserver` are no-ops. On older bindings `addObserver` still asks, on every open, uncached and with the observer's token alone, for reads made before they reported the project: visibility of the project the binding's path names, which those reads followed (resolved at the project's root, following a moved project's redirect, as GitHub's name check does), and of the stored id once the binding has pinned one (it never pins, and without an id it has read nothing by it); the CI data they marked needs nothing more, and confidential issues or internal notes they returned are no longer checked beyond the project. Their history is not exported (`getHistoricalSubresources` is not implemented), so these checks remain. |
| **google** | Google Doc | **B**, kernel-checked (§10) | Every read reports the bound document as `docs/document/<documentId>`, one ID for every tab, since Google shares a document as a whole (a document whose creation is pending reports nothing). `verifyObserverAccess` allows an observer only if the Docs API opens the document for their own account, answered by their `UserAccount` under the same reuse rules as Calendar's availability checks below. Only the API refusing without giving a reason (403) or not holding the document for the account (404) counts as no access; any other refusal, such as a missing scope, a disabled API or rejected credentials, fails the check, as it does for `addObserver`. `addObserver` still checks the observer's access to the bound document, for reads made before they reported it. |
| **google** | Google Spreadsheet | **B**, kernel-checked (§10) | As the Google Doc row, reporting `sheets/spreadsheet/<spreadsheetId>` and asking the Sheets API. Spreadsheet sharing applies to the whole file: protected ranges restrict edits and hidden sheets restrict nothing, so every worksheet shares the one ID. |
| **google** | Google Slides Presentation | **B**, kernel-checked (§10) | As the Google Doc row, reporting `slides/presentation/<presentationId>` and asking the Slides API. Presentation sharing applies to the whole file, so every slide shares the one ID. |
| **google** | Google Drive (account / folder / file) | **C**, kernel-checked (§10) | Every read reports the Drive units it depends on: `drive/file/<fileId>` for each file whose metadata it returns, `drive/content/<fileId>` for each file whose bytes or PDF text it returns, and `drive/folder/<folderId>` for each folder it lists or opens. A file's comments are reported as the file: a comment listing reports the file (and, on a folder binding, the folder) on every page, an empty one included, with the document as well when a page shows a comment still awaiting approval that quotes it, so whoever can open the file sees its comments, a collaborator who can only view it included, to whom Google itself shows none. A comment write reports the same file before it is queued, with the document when it quotes one, and nothing of its own. A file's sharing is reported as the file as well: a sharing call (`listAccess()`, `share()`, `updateAccess()`, `unshare()`) reports the file (and, on a folder binding, the folder) and no other ID, so whoever can open the file sees who it is shared with, addresses and roles included, which Google itself withholds from an account that cannot share the file. A move reports the file and the folder it goes into, as files (and, on a folder binding, the positioned folder), but never the connected account's own My Drive root as the folder it goes into, nor, on an account binding, the folder it leaves, so that a file at the top level of My Drive, or moved to it, leaves no requirement nobody else can pass. A Doc, Sheet or Slides presentation read through Drive also reports its native ID as the rows above do, and on a folder binding the folder and the file it was found in. A folder is a Drive file with the same ID, but `drive/folder/` asks more: `verifyObserverAccess` allows an observer a file only if their account holds a Drive grant and Drive shows them the file, and a folder only if it is also live and they can list its children. `drive/content/` asks more of a file too: Drive must also let the observer download it (`capabilities.canDownload`), since an owner or administrator can stop viewers downloading a file they can still see; PDF text read before content units existed was reported as `drive/file/` and keeps that weaker check. Native IDs are checked as above, all under the same reuse rules. Account-relative answers such as an account binding's empty search, a folder the account cannot list, a file it cannot see, a file it cannot comment on, when a comment listing or a comment write is refused for that, a file it cannot share, the top level of its own My Drive named as a sharing target, or a move it is not allowed to make, report `[]`, a comment or sharing call refused for a file the account cannot comment on or share having already reported the file (and, on a folder binding, the folder) when it checked that the file is in scope; a folder binding's search reports its folder, and any child folders it names, even when empty. Invisible-file 403 and 404 probes on an account binding return the same generic unavailable-file error without Google's per-file reason, so neither leaves an unsatisfiable sharing requirement. Account-wide failures propagate unchanged. `addObserver` keeps the tracker, which reads no longer feed: it checks the Drive grant, the bound folder or file, and the units reads recorded before they reported them, asking Drive every time, and still refuses everyone on a binding an earlier release latched closed after an owner-relative read it recorded nothing else about. |
| **google** | Google Calendar (selected calendar) | **B**, kernel-checked (§10) | Every read reports what it returned from Google: metadata, every event listing (an empty one included) and the event an `updateEvent` is judged by. Metadata reports `calendar/events/<calendarId>`, since every events listing shows readers the calendar's name, description and time zone too. An event read reports what every reader is sure to see of what it showed: `calendar/events/<calendarId>`, which covers a private event's time as Google showed it to a role without private access (a busy block not checked again, should it later be marked free and hidden), plus `calendar/events/<calendarId>/event/<eventId>` for each event Google shows every reader (neither private nor confidential, its guest list not hidden by its organizer, and not added by Gmail), an untitled one included, and `calendar/calendar/<calendarId>` instead if it showed any other event's details. The details of an event Gmail added report `calendar/owner/<calendarId>` instead, since Google's default for those ("Only me") hides them even from people who can edit the calendar, and the API doesn't say which are so set. What pending actions add to a listing or change in it is their callers' own input and reports nothing; the events Google returned are reported as it showed them, those a pending change moves out of the window included. (An `updateEvent` colour change refused for the event's custom label tells observers that it has one, though not which.) A listing whose IDs would total more than the 500,000 code units an observation may report is refused, asking for a narrower window. `verifyObserverAccess` first checks every observer as though no event were still shared, as a shortcut whose errors it ignores; only if someone fails that, yet passes as though every event still were, does it ask the connected account, once for all of them, whether Google still shows each such event to every reader, skipping events on a calendar the same check already requires as `calendar/calendar/<calendarId>` or `calendar/owner/<calendarId>`, and stopping for a calendar once one of its events isn't: a cancelled event keeps its details and is judged by its visibility (a cancelled occurrence of a recurring event by its series' as well), and one Google no longer finds counts as shown, since Google shows it to nobody, only while the connected account still has `writer` or `owner` access to the calendar, as Google also answers 404 for a calendar the account can't read and for a private event marked free to a role without private access. Where it does an observer needs `reader` or better, where it doesn't `writer` or `owner`. A listing, which leaves cancelled events out, records each event it reports as the connected account's answer before it is authorized, if it was fetched with nothing but the account's current bearer, so verifying it can reuse those answers rather than look each event up. For `calendar` an observer needs `writer` or `owner`, for `events` `reader` or better, from their calendar list or, for a calendar not on it, its events listing; `owner` admits no observer, since none can be shown to be the account Gmail added the event for: a primary calendar's ID is an address, which Google can give a new account once the old one is deleted. The other requirements still follow that address, as the Calendar API names a colleague's calendar by nothing more stable: once Google gives a deleted owner's address to a new account, whoever can read or edit the new calendar passes for what was recorded of the old one (a known limitation; legacy bindings had it for writers). Answers are reused (15 minutes allowed, 15 seconds denied), per account; a lookup Google refuses for any reason but absence fails the check. `addObserver` asks live, every time, for a reader's role on the bound calendar, which `describe()` names; on a binding without `reportsSubresources` it requires `writer` or `owner` from the observer's calendar list alone, as it always did, for event reads made before reads reported subresources. Both refuse every collaborator for Google's Birthdays calendar (`…#contacts@group.v.calendar.google.com`), which has the same ID on every account but shows each its own contacts. |
| **google** | Google Calendar (availability) | **C**, kernel-checked (§10) | An availability check reports each calendar whose free/busy it read successfully, the bound one included, as a `calendar/freeBusy/<calendarId>` subresource (a failed lookup reports nothing); only an `allVisible` binding may check calendars other than its own. `verifyObserverAccess` allows an observer only if their own account can query every one's free/busy. Only Google's answer for a calendar is a verdict: any error, including Google refusing the query itself, fails the check. The observer's `UserAccount` reuses an allowed answer for up to 15 minutes and a denial for up to 15 seconds, counted from when it asked Google and only until its credentials are next installed, so a share revoked in Google can still admit the observer for up to 15 minutes and a new share is noticed within 15 seconds. `addObserver` still checks the calendars recorded before reads reported them. |
| **google** | Gmail Mailbox | **A**, kernel-checked (§10) | Every read, hook firings included, reports the mailbox owner's account as a `gmail/user/<sub>` subresource: the stable Google account ID (`sub`) the binding pins on first use, not an address, which can change. `verifyObserverAccess` allows an observer only if their own account is that same Google account, answered by their `UserAccount` under the same reuse rules as Calendar's availability checks above. `addObserver` still always throws, for reads made before they reported it. (Future: allow observers who independently have access, e.g. mailing-list members — explicitly out of scope now.) |
| **google** | Google Group | **B**, kernel-checked (§10) | Every read, hook firings included, reports the group as a `gmail/group/<groupId>` subresource: the group's Cloud Identity resource name (`groups/<groupId>`), which the binding pins on first use and no other group ever takes, not its address. `verifyObserverAccess` refuses any other ID and allows an observer only if their own Google account is a direct member of that group (`memberships:lookup` with the observer's token, for the address Google's userinfo verified for that token), answered by their `UserAccount` under the same reuse rules as Calendar's availability checks above, so a member who leaves can still be admitted for up to 15 minutes. Not being a member (404) or being refused the member list (403) counts as no access; a missing Google Groups grant, a disabled API, an unverified address or any other failure fails the check. New binding kind with no earlier reads: `addObserver` is a no-op for it. Accepted over-permissiveness: a member who joined after a message can read it through the gadget even when the group hides its history from newer members in Google Groups, as a Chat space binding shows a new member its history; the group's history setting is readable by admins alone. |
| **google** | Google Chat Conversation / Thread | **B**, kernel-checked (§10) | Every read, hook firings included, reports the conversation it read as a `chat/space/<spaceId>` subresource, a thread, message, reaction or attachment included, since Google's access control stops at the space; a member listing or lookup reports the conversation's member list as `chat/spaceMembers/<spaceId>` instead, since a space can restrict its member list to managers. `verifyObserverAccess` allows an observer for a conversation only if their own account can open it (`spaces.get`), and for its member list only if their account can list it (`members.list`), answered by their `UserAccount` under the same reuse rules as Calendar's availability checks above. Only Chat refusing without giving a reason (403) or not holding the conversation for the account (404) counts as no access; any other refusal, such as a missing scope or a disabled API, fails the check, as it does for `addObserver`. Everything else the binding reads — including the other participant's name on a direct message — comes from Chat's own space-scoped responses. `addObserver` still checks that the observer can open the bound space and, for a conversation binding, list its members, for reads made before they reported subresources. |
| **google** | Google Chat Account | **A**, kernel-checked (§10) | Every read, hook firings and nested capabilities included, reports only the connected account as `chat/user/<sub>`, its stable Google account ID. Conversation and member-list subresources are omitted because the owner restriction already prevents sharing with other Google accounts. `verifyObserverAccess` allows the account only to an observer whose own account is that same Google account. `addObserver` still always throws: the binding spans the owner's direct messages and every conversation they belong to, so there is no one a collaborator could be verified against. Bind a single conversation to share. |
| **google** | BigQuery | **C**, kernel-checked (§10) | Every read reports each dataset whose data it revealed as a `subresources` ID, `bigquery/project/<projectId>/dataset/<datasetId>`: a query or dry run the datasets of its referenced tables, a dataset listing every dataset it lists (only the bound one on a dataset binding), a table listing or description its dataset; `getProject` reports `[]`. `verifyObserverAccess` allows an observer only if their own token can fetch every dataset's metadata with `datasets.get`, answered by their `UserAccount` under the same reuse rules as Calendar's availability checks above, so a revoked metadata grant can still admit the observer for up to 15 minutes. This metadata check does not establish permission to read table data; metadata-only roles can pass it. Dataset lookups run one at a time within each account's request. Only BigQuery's denial (403 `accessDenied`) or a missing dataset (404) counts as no access; any other refusal, such as a rate limit, a quota or a missing scope, fails the check, as it does for `addObserver`. Dataset granularity on every binding, table-scoped ones included (tables/columns later). `addObserver` keeps the tracker, which reads no longer feed, so it enforces only the datasets reads revealed before they reported them, asking BigQuery about each on every admission. |
| **linear** | Team / Issue | **B**, kernel-checked (§10) | Every read — each listing page, an empty one included, simulated reads of pending actions, and the reads behind each action's description, on the bound resource and on issues reached through it — reports only the bound resource, as its URL named it: `workspace/<urlKey>/team/<teamKeyOrId>` or `workspace/<urlKey>/issue/<issueRef>` (the workspace is the resource's identity, not a further requirement). `verifyObserverAccess` refuses any other ID (another workspace, team, issue, or kind), then allows an observer only if their own `UserAccount` finds their token's organization `urlKey` equal to the binding's and Linear shows that token the team (`findTeam`, which hides private teams they aren't in) or the issue (`getIssue`). Uncached answers are asked up to four at a time and cached per subresource, partitioned by a `credentialsId` renewed on every credential install (not on refresh): allowed for 15 minutes, denied for 15 seconds; rejected credentials, rate limits and outages throw and are never cached, and a check a reconnect lands in fails rather than combining two grants' answers. `addObserver` still runs the same team/issue check live (`hasTeamAccess` / `hasIssueAccess`) for reads made before conversion; `getHistoricalSubresources()` exports that requirement as the bound team or issue ID. |
| **linear** | Workspace | **C**, kernel-checked (§10) | Every read reports `workspace/<urlKey>`, plus `workspace/<urlKey>/team/<teamId>` (Linear's team UUID) for each team whose data it revealed: listed teams, projects' teams, issues' teams, the team behind each team, issue, comment or label read and action description; workspace metadata, the member directory and an empty page report the workspace alone. An issue's details also report its parent's team, whose title they show: the parent Linear returns (set in Linear or by an applied action) or one a pending `setParent` or sub-issue create put there. No per-issue IDs are reported. `verifyObserverAccess` refuses another workspace's IDs and any issue ID, then checks every ID through the observer's `UserAccount` as in the Team / Issue row (workspace = same organization `urlKey`; team = also visible to their token), with the same cache. Reads no longer track teams or set `excludeObservers`; `addObserver` still requires workspace membership plus access to every team tracked before conversion (or by an older Worker version during rollout), and still stores verifiers for such older reads. `getHistoricalSubresources()` exports `workspace/<urlKey>` plus each tracked team, pending or observed, as `workspace/<urlKey>/team/<teamId>`. |
| **notion** | Page / Database | **B**, kernel-checked (§10) | Every read, child sessions (sub-pages, rows, provisional pages) and every cursor chunk included, reports the bound item as `workspace/<ownerWorkspaceId>/item/<normalizedItemId>`; nothing narrower, since subtrees and rows inherit its sharing. A connection with no stored workspace id asks Notion's `GET /v1/users/me` (`bot.workspace_id`) with its own token and stores the answer, fenced by `credentialsId` so a reconnect or revoke meanwhile is never overwritten; if Notion names none, reads fail closed until reconnected. `verifyObserverAccess` refuses any other ID (a bare workspace, another item), whichever workspace it was recorded under, so a reconnect into another workspace doesn't invalidate recorded IDs, and asks each observer's `UserAccount`, which retrieves the item with the observer's own token, one item at a time (Notion's ~3 requests/second limit); answers are cached (allowed 15 minutes, denied 15 seconds), partitioned by a `credentialsId` renewed on every credential install (not on refresh); only 404, 403, `restricted_resource` and a 400 `validation_error` deny, anything else throws uncached, and a check a reconnect lands in fails. `addObserver` still checks the bound item via `hasItemAccess` for reads made before conversion; `getHistoricalSubresources()` exports that bound item under the owner's stored workspace id without provider calls, and exports nothing while none is stored. Not covered by the migration, which deliberately loosens its sharing controls: once the Workshop imports history in place of legacy admission, nothing such a binding disclosed before reads reported subresources stays protected. |
| **notion** | Workspace | **C**, kernel-checked (§10) | Every read reports `workspace/<ownerWorkspaceId>` (membership) plus each page/database it reveals as `workspace/<ownerWorkspaceId>/item/<normalizedItemId>`: search results per page, child listings (the parent plus only the children of each served chunk), page/database session reads, `createPage`'s parent; workspace info, the user directory and opens report only the workspace. Provisional ids are never reported, but a pending row's properties report its database, whose columns they show; a missing stored workspace id is backfilled from `GET /v1/users/me` as for item bindings, and reads fail closed if Notion names none. `verifyObserverAccess` refuses IDs of any other kind, accepting whichever workspace each was recorded under; the observer's `UserAccount` compares its own workspace id (stored, or backfilled the same way) and checks items with its own token, serially and cached as for item bindings. Reads no longer feed the tracker or set `excludeObservers`; `addObserver` still requires workspace membership plus access to every item recorded under `observedItem:` before conversion, and still stores verifiers under `observer:<id>`. `getHistoricalSubresources()` exports `workspace/<ownerWorkspaceId>` plus every `observedItem:` record (pending or observed) as an item ID, read-only and without provider calls; it exports nothing while the owner has no stored workspace id. Not covered by the migration, which deliberately loosens its sharing controls: once the Workshop imports history in place of legacy admission, nothing such a binding disclosed before reads reported subresources stays protected. |
| **supabase** | Project | **B**, kernel-checked (§10) | Arbitrary read-only SQL spans the whole database, so the project is the atomic unit (no per-table or schema IDs). Every read — metadata, health, edge functions and their source, storage buckets, schema introspection, SQL, empty results and cache hits included — reports `organization/<orgSlug>/project/<ref>`, the organization taken from the project's cached metadata (a read fails if Supabase names none). The organization is the project's identity only: `verifyObserverAccess` accepts the bound ref under any organization, since projects can be transferred, refuses every other ID (a bare organization, another ref), and allows an observer only if the ref is in their own `/v1/projects`, answered by their `UserAccount` from one list request per check, reusing an allowed answer for up to 15 minutes and a denial for up to 15 seconds within the credentials that learned it (a new `credentialsId` on every connect or reconnect, not on token refresh). Rejected credentials, rate limits and outages fail the check and are never cached, and so does a reconnect landing in it, rather than combining two accounts' answers. `addObserver` still requires the observer's access to the bound project, for reads made before they reported subresources. `getHistoricalSubresources` exports `organization/<orgSlug>/project/<ref>`, from storage only, with the slug from the binding's stored project metadata at any age (the verifier checks the ref under any organization); it exports nothing if no metadata was ever stored. Not covered by the migration, which deliberately loosens its sharing controls: once the Workshop imports history in place of legacy admission, nothing such a binding disclosed before reads reported subresources stays protected. |
| **supabase** | Organization | **C**, kernel-checked (§10) | Every read reports `organization/<slug>`: organization metadata and the project listing, an empty one included, report only that. Opening a project and every read of its data through the org session (metadata, health, edge functions, buckets, schema, SQL) also report `organization/<slug>/project/<ref>`. `verifyObserverAccess` refuses any ID under another organization, allows an organization only to a member (slug in the observer's own `/v1/organizations`), and a project only if its ref is in their `/v1/projects`, without asking about organization membership. Both are answered by the observer's `UserAccount` with one list request per kind and the same reuse and failure rules as the Project row. Reads no longer record projects or set `excludeObservers`; `addObserver` still requires organization membership plus access to every project recorded under the legacy tracker (`observedProject:`, pending included), and still stores verified observers' verifiers for Worker versions that exclude by them. `getHistoricalSubresources` exports `organization/<slug>` plus `organization/<slug>/project/<ref>` for every project the legacy tracker recorded, pending included, from storage only. |
| **confluence** | Site | **C**, kernel-checked (§10) | Confluence access is not hierarchical, so every read, each listing page (an empty or simulated one too), reports the bound site as `site/<cloudId>` plus every narrower resource it reveals: `site/<cloudId>/space/<spaceId>` for each space a listing or `getSpace()` returns, and `site/<cloudId>/content/<contentId>` for each search hit and each page or blog post a content session reads (staged `~` content is never reported, but its reads report what its creation read: the parent page whose space it names and, through a site binding, the space it was created in, from whichever session, listing or search reaches it). A space or content session opened through the binding keeps reporting the site; a space session opened by `getSpace()` also reports that space, `site/<cloudId>/space/<spaceId>`, on every read (metadata, every listing or search page, even an empty one) and in the content sessions opened through it. `verifyObserverAccess` refuses any other ID or another site's, then allows an observer only if their own account lists the site in a live `accessible-resources` call and can retrieve every space and content item, at most four requests at a time; only a 403/404, or a 401 for a site the live listing leaves out, is a denial, and credentials that can't be obtained or refreshed, rate limits, outages or a reconnect landing in the check fail it. The observer's `UserAccount` reuses an allowed answer for up to 15 minutes and a denial for up to 15 seconds, only until its credentials are next installed (connect or reconnect, not a token refresh). `addObserver` still requires site access and access to every space and content item the legacy tracker recorded, for reads made before they reported subresources; reads no longer feed it or exclude observers. `getHistoricalSubresources` exports `site/<cloudId>` plus each recorded space as `site/<cloudId>/space/<spaceId>` and content as `site/<cloudId>/content/<contentId>`, from storage only. |
| **confluence** | Space | **C**, kernel-checked (§10) | Every read reports the bound space as `site/<cloudId>/space/<spaceKey>` plus `site/<cloudId>/content/<contentId>` for each page or blog post a listing or search page returns and each content item a content session reads (staged `~` content is never reported, but its reads, and listings or searches showing it, report the parent page its creation read); an empty page reports the space alone. `verifyObserverAccess` refuses any other site, any other space, and site IDs, then checks the space and content as the Site row does, with the same reuse. `addObserver` still requires access to the bound space and to every content item the legacy tracker recorded. `getHistoricalSubresources` exports `site/<cloudId>/space/<spaceKey>` plus each recorded content item as `site/<cloudId>/content/<contentId>`. |
| **confluence** | Page / Blog Post | **C**, kernel-checked (§10) | Every read reports the bound content as `site/<cloudId>/content/<contentId>`, plus `site/<cloudId>/content/<childId>` for each child page a listing page returns, since a child can be more restricted than its parent; no attachment or comment IDs. `verifyObserverAccess` accepts only content IDs on the bound site and checks them as the Site row does, with the same reuse. `addObserver` still requires access to the bound content and to every child page the legacy tracker recorded. `getHistoricalSubresources` exports `site/<cloudId>/content/<contentId>` plus each recorded child as `site/<cloudId>/content/<childId>`. |
| **zoominfo** | Account | **A**, kernel-checked (§10) | Every read reports a ZoomInfo user as `user/<userId>`, the `sub` of the ID token ZoomInfo returns with every grant, kept apart from the display name and email, except a read of an enrichment outcome stored before outcomes kept their user, which reports no subresources, as reads did then. A read reports the user whose token returned its data, cache hits and ready or failed enrichment outcomes included; a pending or rejected enrichment, which holds nothing ZoomInfo returned, reports the user the connection acts for now. A stored result keeps the user who retrieved it across reconnects, and a cached lookup is served only to the user it was fetched as. `verifyObserverAccess` refuses any other ID and allows no observer, not even one connected as the same ZoomInfo user. `addObserver` still always throws: the whole-account binding exposes licensed, entitlement-dependent and account-specific intelligence, ZoomInfo provides no ACL oracle proving another account can read every historical result, and reads made before they reported their user, like the older outcomes still read without one, recorded nothing to check. |
| **context** | Context Library singleton | **C**, kernel-checked (§10) | Every read reports the collections whose contents it revealed (search results, a collection's listing, a document) as `subresources`, one collection ID each; `verifyObserverAccess` (the kit's `observerAccessVerifier`) allows an observer only if their Context account can read every one now, in the binding's sharing domain: public, everyone-viewable, or granted to it as viewer, editor, or owner. The top-level collection listing reports `[]`: its titles, descriptions and counts are discovery metadata the agent catalog already advertises unobserved. `addObserver` keeps the kit tracker, which reads no longer feed, so it enforces only the collections reads revealed before they reported them, with the same oracle. Neither denial names the collection, which the refused collaborator cannot read. |
| **x** | Account | **D** for public reads, **A** for private ones, kernel-checked (§10) | Public reads -- public posts, profiles, public Lists and an unprotected account's follow graph -- report `[]`: no provider-access restriction is added, but the Workshop still requires an X account/verifier choice for an in-scope binding. Private sources (bookmarks, likes, mutes, private Lists, a protected account's follow graph/relationships/home timeline) and pages with protected or unknown-author-privacy posts report `user/<id>`, the pinned numeric X identity. Privacy is judged per page from X, never from pending changes. Verification compares the observer's stored identity, with no billed resource probe (expired credentials may refresh); unusable or indeterminate connections fail the check. Requirements follow data read from X, never actions or drafts the workspace wrote. Legacy `owner` records remain enforced/exported as `user/<id>`; `addObserver` checks them against the collaborator's stored X identity, which fails on an expired connection, and otherwise makes no credential check. Nothing else restricts an older Account binding. Immutable `redactsActionPreviews: true` props distinguish newly minted bindings. |
| **x** | Post / List | As Account, kernel-checked (§10) | Public reads report `[]`; private Lists and protected or unknown-author-privacy posts report `user/<id>`. No billed observer visibility probes are made. Descriptions show only IDs/canonical links and discard the gatekeeper's legacy cache; the kernel's copy of an older binding's description is not refreshed. Action previews redact private/unknown-author post text and author metadata/URLs, including reply targets and protected quoted/reposted authors, and provider-private List names; what the workspace wrote remains. A binding minted before redaction admits only observers connected as its pinned X user and exports `user/<id>`, since the kernel's copy of its description and its action previews may hold private post/List details, until the kernel sanitizes them; this replaces the old bound-post/List probe. |
| **microsoft** | SharePoint (all, site, library, folder, file, list, page) | **C**, kernel-checked (§10) | Every read, each listing page included, reports every object it revealed (`subresources.ts`), since SharePoint breaks inheritance at any level and one container's ACL never vouches for its contents: `sharepoint/site/<siteId>`, `sharepoint/drive/<driveId>`, `sharepoint/drive/<driveId>/item/<itemId>`, `sharepoint/site/<siteId>/list/<listId>` and its `/item/<itemId>`, `sharepoint/site/<siteId>/page/<pageId>`; a file's content (`…/content/<itemId>`) and version history (`…/versions/<itemId>`), since someone may see a file they can't open; and a draft the owner read as its item followed by `/version/<version>`. A read that names nothing narrower reports the owner's tenant, `tenant/<tenantId>`. Unless `MICROSOFT_TENANT_ID` fixes the tenant by ID (`fixedTenant`), every other ID names its tenant right after the namespace (`sharepoint/tenant/<tenantId>/drive/…`): `organizations` admits several, and a domain can move to another tenant. `verifyObserverAccess` allows an observer only in that tenant, checked per ID, and only if their own account opens every object, probed by ID twenty to a `$batch` (403 and 404 deny; anything else fails the check; a draft passes only if the observer is shown that same version). The observer's `UserAccount` reuses an allowed answer for up to 15 minutes and a denial for up to 15 seconds, keyed by the ID, across workspaces, until it is reconnected. `addObserver` still checks the tenant and the units recorded before reads reported subresources, which `getHistoricalSubresources` exports. |
| **microsoft** | Outlook Mailbox / Folder / Conversation / Sender | **C**, kernel-checked (§10) | Every read, hook deliveries included, reports the mailbox (`outlook/user/<userId>`), folder (`…/folder/<folderId>`) or messages (`…/message/<messageId>`) it revealed, by the mailbox owner's object ID and immutable IDs, naming the tenant as for SharePoint (`outlook/tenant/<tenantId>/user/…`). `verifyObserverAccess` allows an observer only in that tenant and only if a probe `GET` as them opens each: the whole mailbox needs access to all of it (someone shared one folder gets 404), a folder or message needs that folder or message. Answers are reused as for SharePoint. `addObserver` still checks the units recorded before reads reported subresources. |
| **microsoft** | Outlook Calendar / Availability | **C**, kernel-checked (§10) | A calendar binding's reads report its calendar at the projection they showed, `calendar/user/<ownerId>/<freeBusy\|limitedCalendar\|calendar\|privateCalendar>/<calendarId>`; an every-calendar binding's reads report `calendar/user/<userId>`; free/busy reads report `calendar/availability/<address>`; each names the tenant as for SharePoint. `verifyObserverAccess` allows an observer only in that tenant: to a calendar projection only when the owner's `calendarPermissions` give them a role that sees it (`calendar-acl.ts`, where a group entry can only lower the organization default), which only the owner can read, so someone else's calendar admits that owner alone (the owner's `UserAccount` reuses a sharing list for 2 minutes); to someone's free/busy only when `getSchedule` as the observer answers (reused as for SharePoint); to a user's whole calendars nobody but that user. `addObserver` still checks the units recorded before reads reported subresources. |
| **x** | Profile | As Account, kernel-checked (§10) | As Account: a public profile reports `[]`, and a protected user's posts report `user/<id>`. Accepted over-permissiveness for every X binding: an author who has blocked the observer is still readable through the gadget, since checking each author per observer per read would cost a read each and what leaks is public. |
| **pagerduty** | Account / Team / Service / Incident / Schedule | **C**, kernel-checked (§10) | Every read, each page, an empty one or a cache hit included, reports IDs qualified by region and account (`region/<us\|eu>/account/<accountId>[/<kind>/<id>]`): the account; the bound team, service, incident or schedule; each service, schedule or escalation policy a filter named; and what the answer depends on: each distinct service on an incident page, each service, team or schedule a listing returns (a team's own service and schedule listings included, since PagerDuty opening a team needn't mean it shows what the team owns), an incident's service (and, in a Team binding, the team), and on-call listings' escalation policies and schedules, the service's or team's included even when empty. A team's member listing is covered by the team. A hook's event reports the subscribing capability's scope plus the incident and its service, after the incident is re-read as the hook's owner (the account-wide webhook carries incidents they may not see, which are dropped). `verifyObserverAccess` allows the account only to an observer whose own connection is to the same account in the same region, with a base role that sees the account's objects (not Limited Stakeholder or Restricted Access, read afresh); each object only if PagerDuty opens it for them (`GET` on it, 403/404 deny, anything else fails the check; a token PagerDuty refuses is refreshed, or the observer asked to reconnect, and the check fails). The observer's `UserAccount` reuses an allowed answer for up to 15 minutes and a denial for up to 15 seconds, partitioned by its credentials. New gatekeeper: `addObserver`/`removeObserver` are no-ops and `getHistoricalSubresources` returns `[]`. |
| **mcp-portal** | Upstream server behind the MCP Server Portal (whole server or selected tools) | **A**, kernel-checked (§10) | Admit only an observer whose verifier stands for the binding's own `McpAccount` (`props.accountObjectId`): every read through the binding was made with that account's credentials, so its holder, such as a collaborator who added the connection, sees nothing new. Refuse everyone else, another account of the same person or portal user included; no portal user identity exists to compare (`none`/`token` auth share one credential, OAuth access tokens are opaque). Every read — catalog, lookup, search, read-only call, approved-call result — reports `server/<upstreamServerId>`, the grant's `scope.serverId` (not the portal's own `serverId`), with no endpoint, account or tool in it: requirements are recorded per connection, and each connection's facet is pinned to one endpoint and account. `verifyObserverAccess` applies the same account rule to it and fails the whole call for any other ID. |
| **slack** | Workspace | **C**, kernel-checked (§10) | Every read reports what it disclosed: `workspace/<teamId>` for workspace metadata, the member directory, and a listing or search page naming no conversation; `workspace/<teamId>/conversation/<conversationId>` for each conversation a listing or search page named, and for everything read in a conversation, its threads, messages and members included, since Slack's access control stops at the conversation. `verifyObserverAccess` allows a workspace only to an observer whose own account belongs to it, and a conversation only to one whose account also opens it there (`conversations.info`), answered by their `UserAccount`, which reuses an allowed answer for up to 15 minutes and a denial for up to 15 seconds, until its credentials are next installed. Only Slack answering that the workspace or conversation is out of the observer's reach counts as no access; any other refusal, such as an expired token, a missing scope or a rate limit, fails the check. `addObserver` keeps requiring workspace membership and every conversation reads recorded before they reported subresources, pending or observed. `getHistoricalSubresources` exports those recorded requirements only with a stored workspace and a nonempty legacy tracker; it throws when history is unprovable, without consulting the current account or changing storage. |
| **slack** | Conversation / Thread | **B**, kernel-checked (§10) | Every read, including a thread binding's, reports the bound conversation as `workspace/<teamId>/conversation/<conversationId>`, checked as for a workspace binding. `addObserver` keeps checking the observer can open it, for reads made before they reported it. `getHistoricalSubresources` throws for legacy bindings because they did not record whether data was observed; bindings created since reporting began export `[]`. |
| **mcp** | Pasted MCP endpoint (whole endpoint or selected tools) | **A**, kernel-checked (§10) | Every read — catalog, lookup, search, read-only call, approved-call result — reports `server/<serverId>`, the binding's `props.serverId` display slug. The slug can collide across hosts, which is harmless because `verifyObserverAccess` admits no observer (it fails the whole call for any ID but this binding's own); endpoint equality and action-approval keys keep using the full endpoint. `addObserver` still refuses everyone, for reads made before they reported it. `getHistoricalSubresources` exports `server/<serverId>`: nothing recorded proves a binding never read, and the ID admits nobody. |
| **unifi** | Network Site / Device / WiFi Network / Guest Hotspot; Protect / Camera / Sensor / Floodlight | **B** / **C**, kernel-checked (§10) | Every read, an empty or simulated one included, reports the data it disclosed, named by the UniFi endpoint it came from, under `console/<consoleId>/app/<network\|protect>` (the console ID from the binding's resource URL), which alone names the application's own information, such as its version: in Network `…/site/<siteId>` (the site's details), `…/devices\|clients\|networks\|wifiNetworks\|vouchers/<siteId>` (with `…/site/<siteId>/voucherCode/<id>` for each working code returned, passed only when the observer finds that voucher with its code) `…/site/<siteId>/wifi\|wifiPassword/<wifiNetworkId>` (one WiFi network's settings, and its password, passed only when the observer's settings include it), and `…/site/<siteId>/device\|deviceStatistics\|client/<id>` (one device's details or statistics, one client's details); in Protect `…/nvr/<id>` (the alarm, passed only for the same NVR), `…/list/<cameras\|sensors\|lights>` for every listing, `…/camera\|sensor\|light/<id>` for each device shown, and `…/snapshot\|packageSnapshot/<id>` for a camera's images, which can be allowed apart from its details. UniFi roles can be limited to some sites or cameras, and not all may read passwords, so `verifyObserverAccess` refuses any ID the binding wouldn't report and asks whether the observer's own key can read each at that endpoint (and, for a site's details, whether its site list, read to the end, includes the site). A direct connection is asked only for a binding made through the same console URL, with the same hardware pinned for the application (and, for a site's data, the same gateway for that site), since what it knows about its console came from whatever answered at a URL the observer chose. All of one check's answers come from one key: a reconnect during it, or a key UniFi refuses, fails the check rather than counting as no access. A cloud connection must find the console in Site Manager (by host ID, or by MAC address when the owner connected directly, and then for a site's data find the owner's gateway on that site) and is asked through the Cloud Connector, which reaches only consoles the observer owns, so a console's administrator passes nothing. A read returning a working WiFi password or voucher code also sets `containsRestrictedData`. Binding titles and action previews name their resource as UniFi does, which sharing a workspace is taken to share; previews never show a WiFi password or voucher code that still works. `addObserver`/`removeObserver` are no-ops and `getHistoricalSubresources()` returns `[]`. |

### 9.3 The "broad binding" lens

Several packages expose both a broad binding and narrower ones. A broad binding should use **C**
(track the sub-resources actually touched, verifying each with the narrow binding's ACL primitive)
only when **both** of these hold:

1. The broad binding spans sub-resources that have **distinct ACLs** (otherwise one ACL already
   covers everything — use B).
2. There is a **per-observer access oracle** to check each sub-resource against (otherwise you can
   log what was touched but cannot verify anyone against it).

This is why the broad bindings split the way they do:

- **Satisfy both → C:** Supabase Org (projects + `listProjects()` oracle), Linear Workspace
  (teams + membership), Notion Workspace (pages + page access), BigQuery (datasets + IAM), Context
  Library (per-collection access checks scoped to the observer's account and sharing domain: public,
  everyone-viewable, or an explicit viewer/editor/owner grant).
- **Fail criterion 1 → B:** GitHub Repository — issues/PRs/discussions/code all inherit the single
  repo permission, and there is no binding broader than one repo, so the repo is the atomic ACL
  unit. Its reads report it (`repo/<repoId>`, §10), so each read is checked as well as admission.
- **Fail criterion 2 → D (or A):** Home Assistant Instance — areas/devices/entities exist but the
  long-lived token is all-or-nothing and HA has no per-user ACL oracle, so there is nothing to
  verify an observer against. (Spotify is moot: ACL enforcement is off entirely under D.)
- **Decomposition deliberately deferred → A:** Gmail Mailbox — stays fully private. The one
  decomposition that exists is its own resource type, Google Group (B), bound by the owner to one
  group's mail.
- **Satisfies both but still A:** Google Chat Account — spaces have distinct ACLs and `spaces.get`
  is a serviceable oracle, so C is technically available. It stays A because the binding also
  reaches the owner's direct messages, where "can this collaborator open it too" has no useful
  answer, and one stray DM read under C would lock the workspace for everyone anyway. Sharing is
  done by binding a single conversation, which is the B row above.

---

## 10. Kernel-checked subresources (per observation)

An observation may report the IDs it depends on as `ObservationDescription.subresources`, and the
Workshop then checks and records them itself (`src/observer-ledger.ts`). There is no
per-connection protocol, flag, or switch: each call to `authorizeObservation()` decides.

- **Absent:** the Workshop checks nothing for that read and records no requirement; the
  gatekeeper's own `addObserver()` / `excludeObservers` must cover it, exactly as above.
- **Present:** the read is attributed to its caller's context, every collaborator who can see
  that context and holds a live session is checked through the connection's
  `verifyObserverAccess()`, and the IDs are recorded as requirements on the audit record; the
  others are checked against them at their next admission. A denial or failed check refuses the
  read and records nothing.
- **`[]`:** an explicit "nothing restricts this read": no check, and no requirement recorded.
- **`[GLOBAL_SUBRESOURCE_ID]` (`["global"]`):** the gatekeeper verifies that the observer's chosen
  account for the vendor can read everything disclosed on the one service instance the deployed
  Worker's configuration fixes. The kernel treats it as an ordinary requirement. See the kit's
  [connection-only recipe](../packages/gatekeeper-kit/USAGE.md#connection-only-access-global).

`excludeObservers` and `subresources` may appear together; both are enforced (the exclusion check
runs first).

MCP Server Portals bindings report `server/<upstreamServerId>` on every read, which their
`verifyObserverAccess()` grants only to the account the binding reads with; bare MCP bindings
report `server/<serverId>`, which theirs grants to nobody. Slack bindings report
`workspace/<teamId>` and `workspace/<teamId>/conversation/<conversationId>` (§9.2).
The gatekeeper's side of the contract (ID rules and limits, `verifyObserverAccess()` answers, what
`addObserver()` must still enforce) is documented on those members in
`workshop-shared/src/gatekeeper.ts`, and
`plans/kernel-observer-tracking.md` records why it is shaped this way.

- **Validation.** At most 10,000 IDs per observation, totalling at most 500,000 UTF-16 code
  units, each a string of 1–2048 characters of well-formed Unicode; duplicates are dropped. The
  total keeps a read's audit record well inside Durable Object storage's 2 MB value limit, so
  every read is exactly one record.
- **The audit log is the requirement store.** An observation's audit record keeps the
  `subresources` it reported, so keeping them is what marks a requirement. The record's `caller`
  attributes it (`observerContextOf`): the agent's chat, the calling gadget, the chat a slash
  command runs in, the gadget a firing hook wakes, or the workspace context for a hook naming no
  gadget or a user acting outside any chat (a session opened from the connection itself, a new
  chat's first slash command). A gadget caller persisted without a `gadgetId` is refused. A
  connection drawn as a gadget (`GatekeeperClient.connectToGadget()`) reads as a gadget whose ID
  is the connection's own: no gadget has that ID, and `gadgetsReaching()` walks gadget records
  only, so its reads are checked against "build" collaborators only. The
  sparse multi-key `actions.byObserverRequirement` index holds one key per subresource,
  `<connection>:<context><id>:<subresource>` (context `w` for workspace, `c` for chats, `g` for
  gadgets). Per connection, admission lists only the distinct keys of the contexts reached by what
  is opened, never the records under them, so repeated reads of the same data add no admission
  work. Nothing else stores requirements, so the action log is append-only: deleting an entry would
  drop its checks.
  Client action-log entries omit `subresources`. The record, its action ID and the read's
  workspace policy flags commit in one transaction, so a failed write latches nothing.
- **Admission is additive.** For every in-scope connection the overseer mints the chosen
  account's verifier once and calls `addObserver()`, as above. Then, only if requirements were
  recorded through that connection that the role reaches, it asks `verifyObserverAccess()` about
  them. A collaborator must pass both; a connection with no recorded requirements is never asked
  `verifyObserverAccess()` at admission. `addObserver()` therefore keeps enforcing whatever the
  gatekeeper tracks itself: any binding-wide requirement its reads rely on, reads that omit
  `subresources`, and everything it recorded before it began reporting them.
- **Checks.** Account choices stay in `observers.accountChoices`, keyed by connection id.
  Connections enter "build" scope at creation, and a gadget's scope while it reaches them through
  bindings, enabled hooks waking it, or spawners — and also while a reached gadget has recorded
  requirements through them, since its state may hold what it read. Within that scope, admission
  checks every requirement reached by what is opened: "build" reaches every context; a gadget, the
  workspace context and the contexts of the gadgets it reaches
  (`ObserverLedger.observerScope`), never an unrelated gadget's. Two gadgets
  reporting different subresources through one connection have those requirements checked
  independently, but must still pass the connection-wide `addObserver()` check above.
  Each observation checks its IDs for every configured observer the data reaches who holds a live
  session (a client interface, a capability minted into one, or an admission in flight):
  "build" collaborators whose sessions can open everything, for any read; anyone else, for a
  workspace read if they can open a live gadget, and for a gadget's read if they can open a
  gadget that reaches it (`gadgetsReaching`). A "build" session or a "use" collaborator's
  workspace shell can open every gadget their access includes, opened or not; any other "use"
  session, as a link to one gadget opens for "build" collaborators too
  (`AuthenticatedApi.openGadget()`), only the gadget it holds, and nothing before it gets one
  (`LiveSessionScope`). A collaborator who lost access is skipped. One who holds no session never
  blocks the read, so an offline collaborator's expired or lapsed account cannot refuse it; the
  read still records its requirements, which their next admission checks, and which are checked
  before a background read reaches them (below). For each observer in the audience, the Workshop looks up
  their verifier for their chosen account (`getVerifier()` refuses a disconnected or wrong-vendor
  account even when there is nothing to check) and asks `verifyObserverAccess()`: one call at a
  time, each for at most 10 observers and 10,000 IDs, and any denial among them refuses the
  read. A denial, missing method, failed call, or malformed answer fails closed for every
  observer in the call, with no permission cached between operations.
- **Background reads.** One rule decides every handoff of chat state from the workspace to a
  collaborator's User DO: chat state read through action R (chat heads, previews, notification
  baselines and notifications) reaches them only if `mayReadChatState()` passes for R, with the
  readers (`chatStateReaders()`) built in the same synchronous block as what they cover. The owner
  receives everything. Two paths hand chat state over:
  - *Initial seeding.* A shared open reads the notification baselines, which carry chat heads,
    with its readers once the owner's profile is fetched, then checks the collaborator through
    them. Not admitted, or if the check throws (logged), the listing is still recorded, without
    them and owed to a later open, which seeds them without resetting the read horizons or
    notification receipts of chats tracked meanwhile. Access is checked again right before the
    handoff: none left, or the workspace deleted, sends nothing; "use" sends the listing without
    them; the title, role and revisions are read then, but the baselines never again.
  - *Unread fanout.* Each chat fanout batch, for heads, previews and notifications.

  Hooks are handed over the same way: a hook's title and description are free text an agent may
  have written from a protected read (see below). Other handoffs are ungated. Per-gadget
  attention counts carry no agent-written text, so they go to "build" collaborators on their role
  alone. A deletion notice carries no chat state, and a session command (marking a chat read or
  unread, setting its notifications) is authorized by the caller's live session, which every read
  checks. Title, role, outputs and removals need only current effective access, and outputs stay
  outside observer admission.

  `mayReadChatState()` admits a "build" collaborator only once every in-scope connection's chosen
  account is verified against every requirement recorded through R, by its watermark:
  `verifiedThroughActionId` on the choice itself (`ObserverAccountChoice`), the highest action id
  checked against its account. A workspace admission stamps the latest action for every
  connection in scope; any other admission keeps a choice's watermark only while its account is
  unchanged. A missing watermark means no workspace admission has verified the choice, as for a
  new account a gadget admission switches to or every choice the version-8 migration converted:
  it is withheld like a denied one until a workspace open stamps it, and nothing is checked in
  the background. A collaborator behind is
  verified right before the handoff against what was recorded since: the subresources of later
  observations through the connection, less any key whose earliest record is at or below the
  watermark, read in pages of 500 actions until 10,000 keys, four pages, or the target
  (`ObserverLedger.requirementsSince`); a call stopped short returns how far it read, and the
  check persists that progress and calls again, up to 20 pages in all: past that it throws,
  keeping its progress, and the handoff's retry resumes it, since batches with nothing to check
  never await. One check per collaborator runs at a time,
  through the latest action when it starts, and every handoff waiting on them shares it. Each
  batch looks up the verifier (two-second limit; an account gone is a denial) and asks
  `verifyObserverAccess()` (two-second limit), then, if the record still has the same observer
  id, account and watermark, the choice was not denied meanwhile, and they are still "build",
  advances the watermark to the batch's end; a record changed meanwhile ends the check
  unrecorded, and the handoff judges the record as it now stands.
  The admin connection's hook deliveries (a watcher of feedback reports) report `global` and the
  restricted-data flag, as its reads do, and the Workshop fires them under `ADMIN_CONNECTION_ID`.
  A connection whose verifier the Workshop mints (the admin connection) is also checked locally at
  every handoff, watermark current or not: it admits deployment admins only, so one no longer an
  admin is sent nothing, with nothing marked.

  A denial, whichever handoff finds it, keeps the watermark and marks the choice `denied`. The
  collaborator's User DO keeps the chat state it was handed, which was verified when sent, and
  is told an open is required: the workspace listing's `chatAccess` part, read for each "build"
  collaborator as it stands when sent, names each in-scope connection whose choice is denied,
  missing (one added since they chose accounts) or without a watermark, and the User DO shows it as
  `WorkspaceMetadata.chatAccessRequired` and marks the listing to seed, on the next admitted open,
  the chats begun meanwhile. Every later handoff withholds, calling nothing, until a workspace
  admission re-verifies the choice and clears the mark, or an admission replaces the account;
  either write sends the part again, now empty. An admission refused by
  a definitive denial (the account gone, or `addObserver()` or `verifyObserverAccess()` refusing
  it; any `addObserver()` throw counts, since gatekeepers don't tell a refusal from an outage,
  except one the runtime raised for the call itself: a reset or lost connection that its one retry
  did not recover, or load shedding, which answers nothing)
  marks a choice with a watermark `denied` the same way, unless another admission published the
  choice while the refused pass verified (the pass then runs again; see Races); a success that
  landed earlier, as while the call waited on an account prompt, does not shield the refusal,
  and a background check's progress does not stop it, since it verified only what was
  recorded since, not what the admission was refused. An observation whose `excludeObservers`
  names a collaborator it cannot reach de-registers them from that connection and marks their
  choice for it `denied` the same way: the read records nothing for them to check, so a stale
  registration grants nothing. Any other operational failure marks nothing. A hook's title and
  description are free text an agent may have written from a protected read, so the hooks a
  workspace lists for a collaborator (`subscribeToWorkspaceHooks()`) are handed over under the
  same rule; one refused keeps the hooks they hold until their next admitted open, whose resync
  replaces the whole set. A failure or timeout
  of a background check records nothing and throws: the open owes the seeding to a later one, and
  fanout keeps them as a failed recipient. Requirements at or below a watermark are not checked
  again, so a vendor-side revocation of a resource already checked waits for the next open.
- **Races.** After verifying, admission recomputes what it must verify and runs the pass again
  (at most three times) if a connection in its scope appeared or disappeared, or its requirements
  changed: one recorded meanwhile, one a gadget it newly reaches had recorded, or one dropped
  because a gadget is no longer reached (a failure may have been about it, so it is not reported
  against the narrower scope), or if the collaborator's account choices changed meanwhile other
  than by a background check's progress (a background check denied one, or another admission of
  theirs published one), which also drops every check made so far, so nothing is published or
  denied over the change; reads through connections outside its scope don't count. A re-run
  calls every connection's `addObserver()` again, since what the gatekeeper tracks itself may
  have grown, but asks `verifyObserverAccess()` only about requirements no earlier pass checked;
  after a configuration prompt it checks them all again. Requirements that keep landing faster
  than a pass completes can still exhaust the budget. An observation recomputes who it reaches
  after its checks and, if it gained anyone, checks that whole audience again (at most three
  times). Both decisions are confirmed in the same synchronous block that publishes them (the
  observer record; the audit record), so neither can miss the other.
- **Pending creations.** While a `createExternalResource` creation is pending, its simulated
  reads are audited and enforce workspace policy but record no requirements, even if they report
  subresources.
- **Removal.** A disconnected connection's audit records stay, but admission ignores them: its
  checks go with it, even when data it read survives (edge case 8).
  `GatekeeperClient.remove()` throws, keeping the connection, while a chat that recorded
  requirements through it exists (`listChatsUsing()`), so no removal leaves such a chat behind.
  A caller deletes those chats first (`Overseer.deleteChat()`), while admission still checks the
  connection; `remove()` checks and removes in one step, so a chat that records a requirement
  meanwhile keeps the connection. Chats already deleted stay deleted. Reads that reported no
  subresources, gadget-attributed reads, copies in gadgets, gadget storage, committed code and
  the action audit log are not deleted.
- **Direct contexts only.** A chat binding read records requirements only on that chat, checked
  against "build" collaborators; a gadget binding read only on that gadget, checked against
  "build" collaborators and those holding a gadget that reaches it. Gadget session access, root
  RPC calls, forged restore stubs, callbacks, spawned chats, code edits, merges, arguments,
  persistent writes, and a gatekeeper's simulation of pending actions transfer nothing between
  contexts. This deliberately permits indirect disclosure, such as chat-derived data reaching a
  gadget without checking its "use" collaborators against the chat's requirements, including
  content a chat queued in an action that is not yet approved, or is later rejected.
  Attribution follows the original authorizer, not wherever its capability is passed.
- **Execution fence.** Agent gatekeeper loopbacks carry their `executionId`; a session that
  outlives its executeCode call cannot authorize an observation that reports subresources. Reads
  that omit them are unaffected, as before.
- **Hooks.** A firing's observations are attributed to the gadget the hook wakes, recorded as
  `{from: "hook", gadgetId}` from the hook record's `gadgetId` (or `defaultGadgetId`), and to the
  workspace when neither names one.
  That `gadgetId` is trusted even though an agent-bound hook's is inferred and its callback
  carries its own restore target: while the hook is enabled, its connection is in the scope of
  that gadget and every gadget reaching it, or of every gadget when the hook names none. Before
  delivery, verification covers only collaborators holding a live session: "build" collaborators,
  and "use" collaborators with an account chosen for the connection whose access includes a gadget
  reaching the hook's gadget (anyone with access, for a workspace-attributed firing). Later admission
  to such a gadget checks the recorded subresources. Firings revalidate that the hook exists, is enabled, and its
  connection is usable on each call and synchronously before the observation's audit/policy
  commit, after asynchronous verification. A racing disable/delete prevents delivery. Disabling
  or deleting a hook stops future events and leaves delivered data's requirements in the action
  log, including across workspace restarts; "build" collaborators stay verified against them, and
  "use" collaborators for gadgets that still reach the connection or recorded requirements
  through it, which includes the hook's own gadget.

The integration fixture's "reports subresources" mode exercises this end to end in
`packages/integration-tests/__tests__/observer-tracking.test.ts`.

---

## Known limitations

Revocations and role changes take effect within seconds -- the revocation restart lands in
~100ms -- and read-side races inside that envelope are accepted by design: a guard earns its
place here only if its failure mode is *persistent* wrong state that outlives the window.

Concurrent admissions by one collaborator that choose different accounts for the same connection
keep the choice of whichever finishes last, while the connection keeps the verifier of whichever
registered last, which may come from an admission whose requirement check then failed. Until the
next admission re-registers the remembered account, the connection's `excludeObservers` answers
for a different account than the kernel's checks. Each check uses an account of the
collaborator's that the connection accepted in `addObserver`, so the mismatch can deny reads the
remembered account could see but admits none against an account the connection refused.

A reported subresource is checked at read time only against collaborators holding a live session
(§10), and only the overseer's own leases count as one; background reads check it before they
publish it. Data a read derives can therefore reach a collaborator it skipped before their next
admission checks it:

- **Escaped capabilities.** A capability a gadget method returns, or a client callback a gadget
  retains with `dup()`, keeps working after the collaborator disposes every counted stub. Reads
  made after that skip them, while the capability keeps carrying what those reads return. Closing
  this needs membranes.
- **Their own agent turn.** A fresh turn holds no lease for its initiator, so once they close the
  workspace, its later reads skip them while it keeps acting on their prompt. A resumed turn does
  hold one (see "Restarting when verification scope widens").

The remaining observer-side deferrals are ledgered in `plans/restricted-data-sharing.md`.
