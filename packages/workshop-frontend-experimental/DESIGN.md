# Workshop App — Design Decisions

Durable information-architecture and interaction decisions for `workshop-frontend-experimental`.
Implementation details live in `AGENTS.md`; this file records **why** the navigation and surfaces
are shaped the way they are, and what we deliberately avoid.

> **For agents and contributors:** Before changing navigation, sidebar behavior, pinning/starring,
> home or workspace landing pages, or adding a new top-level destination, check your proposal
> against the decisions below. If a requested change conflicts with one of these decisions, **surface
> the conflict and tradeoffs first** rather than silently overriding the model. Decisions here are
> not permanent — each lists what evidence would justify revisiting it.

---

## The navigation model

Every navigation mechanism in the app has one distinct job. Avoid adding surfaces that blur or
duplicate these roles:

| Surface | Job | Mental model |
|---|---|---|
| **Pinned tiles** (top of sidebar) | Muscle-memory access to a small daily working set | Customizable dock (workspaces & apps) |
| **Recents** (middle of sidebar) | Ambient awareness of *"what's happening right now"* | Live chronological stream of active chats across workspaces |
| **Start Page** (`/`) | Starting a new chat + Chrome-like shortcut grid (custom shortcuts + frecency auto-fill) | Home Screen / New-tab launchpad |
| **Bottom nav** (Workspaces, Library, Connections) | Global recognition, browsing, and filtering (Recents-first icon-tile drawers, no list-level starring; Library includes Apps, Outputs, and Automations) | Predictable App Library / Finder drawers |
| **⌘K Search** | Global recall and direct commands | Spotlight — jump anywhere or change settings directly |

---

## Decisions

### 1. Keep the sidebar global and non-modal
- **Decision:** The sidebar always shows the same global structure (pinned dock, cross-workspace
  Recents, fixed bottom directories) regardless of which workspace or page is open.
- **Why:**
  1. **No sidebar modes.** Switching the sidebar into a "workspace mode" forces users to track which
     mode the sidebar is in and causes mode errors (*"where did my other chats go?"*).
  2. **Cross-workspace peripheral vision.** Agent work is asynchronous and parallel across
     workspaces; users need to see activity and responses arriving in other workspaces while working
     inside one.
- **Don't:** Scope the sidebar to the active workspace, hide global Recents while inside a
  workspace, or add a workspace-mode toggle to the sidebar.
- **Instead:** Keep workspace-local navigation inside the content area or page header (as
  `LibraryPicker` and `LibraryRail` do for a workspace's apps, or via the `WorkspaceCrumb`).
- **Revisit if:** Users routinely juggle many concurrent chats inside a single workspace and
  header/workspace-page switching proves too slow in practice.

### 2. Keep pinned tiles labeled and self-regulating
- **Decision:** Pinned workspaces and apps in the sidebar dock stay as tiles with both an icon and a
  visible title, rather than shrinking to an icon-only grid.
- **Why:**
  1. **Icons aren't uniquely recognizable.** Unlike bespoke macOS Dock logos, workspace icons are
     colored shapes with initials and app icons are shared format icons. Removing labels turns the
     dock into visually similar icons that require hover-hunting.
  2. **Self-regulating density.** Larger labeled tiles naturally discourage stuffing 15–20 items
     into the dock before it crowds Recents. That friction keeps the dock curated for true daily
     drivers; larger collections of favorites belong in Workspaces and Library (one click away) or
     ⌘K.
- **Don't:** Strip titles from pinned tiles or shrink them into a dense icon-only bar just to fit
  more pins.
- **Instead:** If vertical space is tight on smaller screens, tune vertical padding or line clamping
  while keeping labels legible.
- **Revisit if:** Workspaces and apps gain genuinely distinct visual identities (custom imagery/icons)
  and users still need rapid spatial access to >8 daily items.

### 3. Two curation scopes, OS-style (Dock + Home Screen; pure directories)
- **Decision:** Keep `/` (`NewChatPane`) focused on starting work, with a hybrid Start Page shortcut
  grid anchored below the composer on bare `/` only: explicitly added shortcuts plus
  frecency-populated suggestions up to one desktop row (4 items + `+`), stepping aside as the user
  curates their own. Do not surface a separate "Starred" concept or inline pin/star chrome on
  Workspaces or Library lists.
- **Why:** The app maps cleanly to two familiar OS curation scopes plus pure browsing directories:
  1. **Pin to sidebar** = persistent **Dock** (3–6 daily drivers, always visible everywhere).
  2. **Add to start page** = **Home Screen** (spatial shortcut grid on `/`, curated via `+`,
     drag-and-drop, or context menus — backed by `workspaceStars`/`starredOutputs` + `starOrder`
     for preference compatibility, with frecency auto-fill from `listFrequentVisits()`).
  3. **Workspaces & Library** = **App Library / Finder** (Recents-first icon-tile drawers with
     prominent Search, explicit filter tabs, and no list-level starring or pin badges).
  Mixing a list-level "Star" metaphor with a spatial launcher creates mental-model leaks (*"why
  didn't starring move this row to the top?"* / *"why did removing a shortcut unstar my workspace?"*).
- **Don't:** Add a third curation list, re-introduce inline star buttons or a `Starred` filter on
  Workspaces/Library (Blueprints stays an App Store where starring = bookmarking), put the shortcut
  grid on `/?workspace=<id>` pages, or let shortcuts shift the greeting/composer vertically.
- **Revisit if:** Users with 50+ workspaces/outputs routinely need a flat bookmarked subset inside
  Workspaces/Library that neither `/` nor ⌘K covers, or need richer non-shortcut widgets on `/`.

### 4. Keep Recents distinct from an Inbox (activity stream vs. actionable decisions)
- **Decision:** Sidebar Recents is the ambient switcher for active chats — not a notification
  center, and not something to duplicate as a full-page "all unread chats" inbox.
- **Why:**
  1. **Chats need conversation context.** Triaging a chat belongs inside the chat itself, which
     Recents already jumps to in one click.
  2. **Framework notifications are a different category.** Invites, access requests, and account
     notices shouldn't be mixed indiscriminately with ordinary chat turns.
- **Don't:** Build an Inbox page that mirrors Recents by listing every unread chat, or dump
  framework notifications into the Recents chat list.
- **Instead:** If an Inbox / Notifications surface is introduced, scope it strictly to **zeroable
  items waiting on a user decision** — framework notices (invites, access requests) and genuinely
  blocked approvals/agent asks that aren't well-served by Recents — where resolving an item clears
  it, and chat-bound items still jump into full chat context.
- **Revisit if:** Background agent runs and multi-user workflows generate enough cross-workspace
  approvals that users need a dedicated triage queue with richer previews than the sidebar can hold.

### 5. The admin area is its own place, reached from the user's menu
- **Decision:** What a deployment's admins do (`/admin`) is a page apart from Settings, opened from
  the user's own menu beside Settings, with its own parts in the sidebar's place while it shows, as
  Settings has. It opens on an Overview of what waits for an admin.
- **Why:**
  1. **Settings are the user's own.** A switch that changes the deployment for everyone reads as a
     preference when it is listed under the user's own, and it is not one.
  2. **Some of it is work, not settings.** Feedback reports and requests to read a workspace's
     content wait for someone, and looking into an account or a workspace is a task. None of them
     is found by someone who opens Settings, and a queue needs to say that something is in it.
- **Don't:** Add Admin to the bottom nav or the pinned dock (it is for a few people, and the
  sidebar stays the same for everyone), or put admin sections back among the user's settings.
- **Instead:** Keep the one way in from the user's menu, and say what waits on the Overview and
  beside the parts it waits in.
- **Revisit if:** What waits for admins becomes frequent enough that they need to be told outside
  the admin area, which belongs with the framework notifications of Decision 4.

---

## Open tensions

Areas we know aren't fully settled yet — worth keeping in mind when related changes come up:

- **Framework notifications home:** Invites, access requests, and similar account-level prompts still
  need a clear home (see Decision 4).
- **Subagent chats in Recents:** Recents currently excludes subagent chats; how agent runs surface
  globally vs. per-workspace is still evolving.
- **Intra-workspace chat hopping:** While deep in a multi-chat workspace, switching between sibling
  chats without leaving context via `/workspace/<id>` may warrant a lightweight header-level
  affordance (without making the sidebar modal).
