# Plan: Power UI spike, a harness-style Workshop

## Premise

The classic and experimental UIs each invented their own layout. The Claude Code desktop app and
Codex (now a mode of the ChatGPT desktop app) converged on one, and most other harnesses cloned
it. The bet is that copying that layout wherever Cloudflare OS has an equivalent concept gives a
better UI than either of ours, and one that people arriving from those tools already know.

The result is called the **power UI** ("pui" for short), after its audience: see "Ground
rules".

This is a spike to find out what that feels like. It is built **inside `workshop-frontend`,
replacing the classic shell in place**, with no switch back and no backend or `workshop-shared`
changes. If it goes well, the result is extracted into its own package later. The branch is not
meant to merge as it stands.

## Ground rules

**The audience is power users.** Both existing UIs simplify by hiding: a "simple mode" that
drops the pane, a chat's branch state shown only when something is pending, gatekeepers
reachable only through one gadget's tab. The power UI assumes someone who wants to know what the
system is doing and shows it. That raises the design bar; it does not lower it. The job is to
put everything such a user wants within reach and still be calm to look at:

1. **Say what it is.** Use the API's nouns. Show the identifiers people type or compare (binding
   names, workpiece ids, 7-character commits) in monospace, copyable.
2. **State is on screen, not behind a mode.** A chat's mode and branch state are always on the
   details rail. Nothing disappears because the project is small or nothing is pending.
3. **The inventory is complete.** Every workpiece, action, hook and background agent of the
   project is listed on the rail, and anything opens in two clicks.
4. **Depth goes into panes**, not dialogs or separate pages, so the chat stays in view.
5. **Dense and keyboard-first.** 13px rows, one line each, the shortcuts harness users already
   have in their hands.

**Vocabulary comes from the API** (`workshop-shared/src/api.ts`), not from either existing UI.

| The UI says | API |
|---|---|
| Chat | `AiChatMetadata` |
| Project | A workspace (`WorkspaceMetadata`) that is more than a single chat; see "Chats and projects". The one word not from the API. |
| Workpiece | `WorkpieceSummary`: a gadget, gatekeeper or worktree |
| Gadget | `GadgetSummary` |
| Gatekeeper | `GatekeeperClient` (the API also says "connection") |
| Worktree | `WorktreeSummary` |
| Binding | `GadgetBindingInfo`: a name in a gadget's `env` and the workpiece it points at |
| Branch, mainline | A chat's branch (`ChatCodeBase`, `branchGadgets`) and the mainline it merges into |
| Proposed changes | `proposedChangeWorkpieces` |
| Merge, Revert, Update from mainline | `mergeChanges()`, `revertChanges()`, `updateChatFromMainline()` |
| Mode: Auto, Review, Fork | `ChatMode` |
| Action | `ActionLogEntry`: pending, staged, approved, rejected |
| Hook | `BoundHookInfo` |
| Background agent, run | An agent spawner (`AgentSpawnerInfo`) and a chat it started (`isAgentRun()`). "Agent" alone means the model working in a chat. |
| Blueprint | `BlueprintMetadata` |
| Collaborator: Build, Use, View | `CollaboratorRole`, `CollaboratorGrant` |
| Share, share link | `createShareLink()`, `addCollaborator()`, `ShareLinkInfo` |
| Connected account, vendor | `subscribeConnectedAccounts()`, `GatekeeperVendorInfo` |
| Model | `listModels()` |

Not used: Outputs (for gadgets), Templates, Library, Automations, Connections, Activity, Invite,
Providers, Explore.

**Style comes from the harnesses**, not from either existing UI. Kumo components and semantic
tokens stay, because the repository requires them, but none of classic's own look carries over.

## The layout being copied

From the two apps' documentation as of December 2026. Both share:

- **Left sidebar.** New chat at the top, then a couple of nav entries (scheduled work, plugins),
  then conversations grouped by project. Codex's sections are literally Pinned / Projects (chats
  nested under folder rows) / Chats (project-less). Rows show a title and a status mark at the
  far edge: working, needs you, unread. A hover `⋯` menu holds rename, pin and archive. Account
  and settings sit in the footer.
- **Centre.** A title bar (click-to-rename title, a few icons), the transcript with tool calls
  collapsed and approvals as inline cards, and the composer. Everything about *how the chat
  runs* is a row of small pickers under the composer: project, permission mode, model. A new
  chat is the same composer centred on an empty page.
- **Right.** Tabbed panes (diff, files, terminal, browser) that open beside the chat and push it
  left. Claude also has a "session rail": a column of small cards beside the chat (Environment,
  Changes, Context) shown when the chat is wide enough, each opening the matching pane.
- **Style.** Almost none. White surface, hairline borders, one accent, dense 13–14px text.

## How Cloudflare OS maps onto it

| Harness | Cloudflare OS | Notes |
|---|---|---|
| Project (folder/repo) | Project | A workspace: one Overseer and everything in it. |
| Session | Chat | A chat is also a branch of its workspace. |
| Project-less chat | Chat whose workspace is not a project | See "Chats and projects". |
| Permission mode | Mode (Auto / Review / Fork) | Same place: under the composer. |
| Git branch, worktree toggle | The chat's branch | Always present, so always shown. |
| Changes card, diff pane | Proposed changes, Code tab | Merge, Revert, Update from mainline. |
| Files pane | Worktree | Chat-private, code only. |
| Browser / preview pane | Gadget UI | The part that matters far more here. |
| Terminal pane | Console | A gadget's console logs. |
| Connectors, MCP | Gatekeepers | Per workspace, bound per gadget. |
| Approval cards | Actions | Also a log and standing rules. |
| Scheduled | Hooks | |
| Subagent sessions | Background agents and their runs | Started by a gadget's code, a hook or a chat's agent; nobody attends them. |
| Share (read-only link) | Collaborators and share links | Live, with roles; see "Sharing". |

The one structural difference: in a harness the right panel belongs to the session. Here gadgets
and gatekeepers belong to the *project* and outlive every chat, while drafts, worktrees and
proposed changes belong to one chat. So the pane has two readings of the same project: mainline
(opened from the project) and the chat's branch (opened from a chat). That is what makes "open
a gadget without a chat" fall out naturally.

## Design

```
┌────────────────┬────────────────────────────────────────────────────────────────────┐
│ + New chat     │ Budget ▸ Fix totals ⋯                                       ◐◐  ▣  │
│ ⌕ Search       │────────────────────────────────────────────────┬────────────────────│
│ Gadgets        │                                                │ PROJECT            │
│ Blueprints     │  transcript                                    │ by Ana · 3 here    │
│────────────────│                                                │ BRANCH             │
│ Chats│Projects │                                                │ ● Budget app       │
│ ▾ Budget       │                                                │ 3 actions pending  │
│    ▢ Budget app│                                                │────────────────────│
│    ▢ Importer  │                                                │ GADGETS            │
│    Fix totals ◌│                                                │ ▢ Budget app  a1f3 │
│    Add chart  ●│                                                │ ▢ Importer    9c02 │
│    ▸ Runs 214 ●│  ┌──────────────────────────────────────────┐  │────────────────────│
│ ▸ Trip notes   │  │ composer                                 │  │ GATEKEEPERS        │
│────────────────│  └──────────────────────────────────────────┘  │ ⬡ Sheets   SHEETS  │
│ ◐ Kenton       │  Budget · Review · Model                       │ WORKTREES · …      │
└────────────────┴────────────────────────────────────────────────┴────────────────────┘

Title bar, over the chat and the rail: project ▸ chat, the chat's ⋯, presence, rail toggle (▣).

A gadget row in the sidebar:  sidebar │ [Budget app ⋯ ×]                       (no chat)
A gadget row on the rail:     sidebar │ title bar ─────────── │ [Budget app ⋯ ×][Budget app · Code ⋯ ×]
                                      │ chat (narrower) │ rail │ the gadget's UI
```

### Sidebar

- **Top:** New chat, Search (the ⌘K palette), Gadgets (every gadget across projects, from
  `subscribeToOutputs()`), Blueprints (own, library and featured in one place).
- **Chats | Projects toggle**, remembered per browser.
  - *Projects*: a Pinned group, then projects by last activity, the user's own and those
    shared with them together. A project's name expands and collapses it, as in a harness; a
    hover `+` starts a chat in it. Inside, in order: its **gadgets**, its chats, its Runs row.
  - *Chats*: a flat list of chats that are not in a project, by last activity.
- **Gadgets are rows**, beside the chats, because here people open a gadget as often as a
  chat. A gadget row opens that gadget on mainline with no chat, filling the page. Kept gadgets
  only (`subscribeToOutputs()`), so every project's are listed without opening it; a draft
  still pending in a chat is on that chat's rail, not here.
- **The sidebar picks what is in the centre; the rail opens things beside it.** A chat row puts
  a chat there, a gadget row a gadget. To see a gadget next to a chat, open it from the chat's
  rail.
- **Runs** are chats too, so they are in the sidebar, but apart from the chats people have:
  each project ends with one collapsed **Runs** row carrying a count and an attention mark
  when any run waits on someone or failed. It expands to the project's background agents, and
  each of those to its runs, newest first. A run opens in the centre like any chat. Filled
  for the open project only (`listChats({kind: "runs"})`); see "What the spike works around".
- **Rows:** title, relative age, then one status mark: spinner while the agent works, attention
  dot while the chat waits on someone, unread dot otherwise. A gadget row carries its count of
  waiting actions, and a collapsed project the sum of what is inside it. A project shared with
  the user shows its owner's avatar. Hover `⋯`, the project's one menu (a loose chat's row has
  the same, for its workspace): rename, pin, share, pending actions (the action log, opening the
  project if need be), notifications, a feedback report, delete (or leave, for a shared one).
- **Width:** its right edge drags (or takes arrow keys) to resize it, remembered per browser.
- **Footer:** the user menu: Account, Models, Connected accounts, Admin, Feedback reports.
- **Keys:** ⌘N new chat, ⌘B toggle sidebar, ⌘K search, and one for the next chat that needs
  attention.

All of this comes from the account, without opening a workspace: `subscribeToWorkspaces()`
(title, owner, role, pin, last active), `subscribeToUnreadState("recent")` (each tracked chat's
workspace, title, working / waiting, unread count), `subscribeToOutputs()` (kept gadgets per
workspace) and `subscribeToWorkspaceSummaries()` (actions waiting, by gadget).

### Chats and projects

Every chat lives in a workspace. The API has no notion of a project, so for now the sidebar
derives one from what the account's subscriptions already say, storing nothing. A workspace is
a **project** when any of these holds, and otherwise is shown as its **chat**:

- it has a kept gadget (it is in the outputs index; drafts do not count),
- its owner is someone else (it was shared with the user),
- it is pinned,
- the recent-chats feed lists more than one chat in it.

Pinning is therefore the way to make a project by hand. Nothing is sticky: a workspace can
drop back to a chat if, say, its only gadget is deleted. Making the upgrade explicit is a
likely later change, and would need the API to carry it.

A project still titled "Untitled Workspace" is shown under its latest chat's title.

### Centre

- **Title bar:** over the chat and its rail only, as in Claude: sidebar toggle; `Project ▸ Chat`
  (each click-to-rename; a chat outside a project shows only its title); the chat's `⋯`;
  presence avatars; a toggle for the details rail. The project's own menu is its sidebar row's.
  The chat's mode and branch are on the rail's Branch card and under the composer.
- **Transcript and composer:** the existing `ChatInterface`, minus its own chat list and back
  button, centred at a readable width when nothing is open beside it.
- **Composer:** one line at rest, as in a harness: `+` (files, gatekeepers, formats, skills)
  before the prompt; after it a small Enter glyph once there is something to send, Stop while
  the agent works, and the microphone. Both buttons are plain, not a filled brand-colored one.
  It floats over the end of the transcript, which scrolls behind it, with no rule above it.
  Proposed changes and pending actions dock at the top of its box as small text, with Merge and
  Revert at the end of that row.
- **Under the composer:** project, mode, model as small clickable text, and the chat's tokens and
  cost at the far end. Mode and model exist today; the model's menu also holds "Show thinking".
  The project picker is new and only editable on a new chat: "No project" (the default; a
  provisional workspace is made as now) or one of the user's projects.
- **New chat** (`/`): the same composer centred on an empty page, and nothing else.

### Details rail

Claude's session rail, as the project's full inventory. It is a column right of the chat, under
the title bar, and so between the chat and an open pane. Where the chat, the rail and the pane
don't all fit at their minimum widths it becomes an overlay over the chat's right edge, opened
from its title-bar toggle; on a gadget's page (no chat) an overlay at the pane's left edge. Cards
collapse, and a card with nothing in it is not drawn. Every row opens something in the pane.

| Card | Rows | From |
|---|---|---|
| **Project** | Owner and the user's role; who is here now; collaborators and share links (opens sharing); restricted-data and owner-invites-only marks; storage and total cost. Pin, which for a chat outside a project makes it one. | `WorkspaceMetadata`, `subscribeToPresence()`, `listCollaborators()` |
| **Branch** | Mode; each workpiece with proposed changes (opens its Code tab); pending action count; which gadgets run on the branch; whether mainline has moved past a pin; whether the last turn failed or waits on a decision. | `AiChatMetadata`, `ChatCodeBase` against each gadget's head |
| **Gadgets** | Title, head commit, a draft mark for one still pending in this chat, a mark when its blueprint has a newer release, its count of waiting actions. Opens the UI; a second action opens the code. | `subscribeToWorkpieces()`, `WorkspaceSummary` |
| **Gatekeepers** | Vendor, resource title, kind (vendor resource, model, ambient), and the binding names it has in each gadget. Opens the gatekeeper's own UI. One with changes waiting in the chat is marked and opens the view they show in; a change to one item of it (a file of a folder) adds a row for that item under it; these stay shown while the card is collapsed, and are the way back to a view closed while they wait. Background agents are gatekeepers too, but are listed on their own card, not here. | `GadgetClient.listBindings(chatId)`, the actions waiting |
| **Worktrees** | This chat's: title and head commit. Opens its code. | `subscribeToWorkpieces()` |
| **Actions** | Waiting on the user, staged, and a link to the log and the auto-approval rules. | `subscribeToActions()`, `stagedActions` |
| **Hooks** | Each bound hook with its gadget and an enable switch. | `subscribeToWorkspaceHooks()` |
| **Background agents** | Name, model, the bindings its runs are given, the gadgets that bind it and under what names, and its run count. Opens its configuration and runs. | `listAgentSpawners()` |
| **Context** | Tokens against budget, cache reads and writes, cost. | `AiChatMetadata` |

Merge, Revert and Update from mainline belong on the Branch card. In the spike they stay in the
transcript, where their handlers (and the conflict check before a merge) live today.

### Workpiece pane

Opens on the right and pushes the chat left, with a draggable divider. A full-height column
whose top row is its tabs, as tall as the chat's title bar beside it, with nothing under them.
One tab per opened workpiece (or view of one), closable; each has a `⋯` menu, which is also its
right-click menu. Hiding the chat gives the pane the whole page.

- **Gadget:** its tab shows the UI. Its menu opens Code, Bindings, Console (its console logs,
  which the page already buffers: the harness terminal's slot) and Commits (`getCommitLog()`),
  each in a tab of its own (`Budget app · Code`), and holds share, export, full screen, rename,
  publish, update from blueprint and delete.
- **Gatekeeper:** its own UI and its description.
- **Worktree:** Code.
- **Actions:** the log, what waits, and the rules.
- **Background agent:** its model, the bindings its runs are given, and its runs. A run opens
  in the centre.

### A gadget without a chat

A gadget's sidebar row opens `/workspace/$id?w=N` with no chat: the gadget on mainline fills
the page, its pane's tabs the top row. A "Chat" button at their end opens a new chat beside it, offering the gadget on screen as the message's focus (`MessageFocus`); the project's
existing chats are one click away in the sidebar.

This is also all a Use collaborator has, since they have no chat: a gadget shared with them is
a project whose rows are its gadgets.

### Sharing and multiplayer

Neither harness has much here (Claude shares a read-only link; Codex copies a deep link), so
this is ours to fit in, kept in the places a harness user would look:

- **Share is in the project's menu** (its sidebar row's `⋯`, or a loose chat's row's), for now,
  and opens the existing share dialog for the project (Build). A gadget's tab menu has its own
  Share (Use, or View for a snapshot). Sharing
  is per workspace or per gadget, never per chat, so sharing a chat that is not in a project
  shares its whole workspace, and the dialog says so.
- **Who is here:** presence avatars in the top row and on the Project card
  (`subscribeToPresence()`, which is per workspace).
- **Who has access and how:** the Project card lists collaborators with their role and the
  share links, not just a count.
- **In the sidebar:** a project shared with the user sits among the user's own and shows its
  owner's avatar; a chat whose
  latest message is someone else's shows theirs (`ChatTimelineHead.latestAuthor`). Unread marks
  already count other people's messages.
- **In the transcript:** authors are already named.
- **Joining:** a builder who must pick accounts before opening a shared project gets the
  existing observer-account dialog, unchanged.

### Everything else

Account, Models, Connected accounts, Admin, Feedback reports, Gadgets, Blueprints and gatekeeper
apps keep their existing pages, drawn in the new shell's main area and retitled. The page
listing workspaces goes: the sidebar is that list.

### Style

One base surface, white in the light theme, with the sidebar a shade off it (#fafafa), hairline
dividers between the three regions and between rail cards, no gradients, translucent bars or
filled headers, and no shadows but the composer's faint one. Text is black, and grey only where
it is deliberately secondary; code in the transcript is black on grey, and the code view is
white, edge to edge. No brand color: primary buttons are black, and the one accent is link blue.
One line per row. Monospace for identifiers. Desktop widths only.

## Implementation

Destructive edits in `packages/workshop-frontend/src`. URLs do not change (`/`,
`/workspace/$id?chat=&agent=&w=&at=`), so notifications, share links and gatekeeper apps keep
working. Each step leaves the app usable.

1. **Shell.** `routes/__root.tsx` stops rendering the workspace route full screen; every
   signed-in route goes inside the shell. `components/AppShell/AppShell.tsx` becomes a sidebar
   plus the routed page, with no top bar; the reconnecting chip and notices move to the sidebar.
2. **Sidebar data.** Four small subscription hooks beside the sidebar: workspaces, recent
   chats, outputs, workspace summaries; and the open project's runs, which the workspace page
   reports up. The
   recent-chats subscription is a second one next to `UnreadStateBridge`, whose workspace scope
   the transcript's read receipts depend on. The chat-or-project rule is a pure function with
   unit tests, the only new tests in the spike.
3. **Sidebar UI.** Rewrite `Sidebar.tsx` and `SidebarWorkspaces.tsx`: nav, toggle, Pinned,
   project rows holding gadget rows, chat rows and the Runs row, status marks, the `⋯` menu
   (reusing today's pin / rename / share / delete handlers), the user menu, the keys.
4. **New chat.** Strip `routes/index.tsx` to the centred composer; add the project picker
   (opening the chosen workspace instead of making a provisional one).
5. **ChatInterface.** One additive prop that drops its list panel and back header. With no chat
   selected it then shows only the new-chat composer. The unused `sidebarMode` variant goes.
6. **Workspace page.** In `GadgetEditor.tsx`, keep the ~2,000 lines of state and replace the
   layout (from l.2045): the top bar becomes the title bar with the branch chip; the
   `WorkpiecePicker` rail becomes the details rail; the chat column centres when the pane is
   closed; no `chat` in the URL means no chat column rather than the chat list (the gadget
   named by `w` fills the page); a chat outside a project, opened without `chat`, selects its
   latest chat. "Simple mode" and the effects that
   align the URL with it go. Pane tabs become UI / Code / Bindings, plus Console and Commits.
7. **Details rail.** New `features/details-rail/`, one file per card, in the table's order.
   Gatekeepers is the union of `listBindings(chatId)` over the visible gadgets; a gatekeeper
   opens through the existing `ConnectionPreviewPane`. Background agents mounts the existing
   `AgentRunsPane` in the pane instead of inside the chat list.
8. **Sharing.** Share and presence in the title bar, collaborators on the Project card, owner
   and author avatars on sidebar rows, `GadgetUseView` inside the shell
   without its own top bar.
9. **Wording.** A pass over the strings still visible in reused components against the table
   under "Ground rules": "Pending changes", "Accept", "Connections", "Activity", "Invite",
   "Outputs" and the like.
10. **Walkthrough.** Run it against `pnpm dev-server` with a second account, and capture
    screenshots of the scenarios under "Judging it".
11. **Layout feedback.** The title bar spans only the chat and its rail; the rail moves between
    the chat and the pane; the pane's tabs become its top row, a gadget's showing only its UI,
    with the other views and the gadget's actions in the tab's `⋯` and right-click menu; the
    branch chip goes; the project's menu, Share and pending actions move to the sidebar row; the
    sidebar becomes resizable; the progress line under the title bar goes.
12. **Composer and color feedback.** The one-line composer and the quiet line under it (see
    "Centre"); the `⋯` menu goes, its thinking toggle to the model's menu and its formats to `+`.
    The light theme's surfaces become white and its text black, by the app's Kumo token
    overrides in `styles.css`; inline code loses its brand color.
13. **Second round of feedback.** The sidebar on #fafafa; the composer floating over the
    transcript; the proposed-changes bar restyled to belong to it; the code view white and edge to
    edge; the brand orange gone, by the same token overrides: black for what Kumo fills with its
    brand, link blue for links and brand text.

Tests of the surfaces being replaced (the shell, sidebar, root route, home prompt flow, parts of
the workspace page) are deleted on this branch rather than ported.

If time runs short, cut from the end of step 7's table (Context, Background agents, Hooks) and
the Commits tab first.

### Testing where the spike is built

This describes the machine and worktree where this plan is being implemented, not the
repository: on any other checkout it does not hold.

There, `packages/workshop-backend/.dev.vars` (untracked) holds working AI Gateway credentials,
so `pnpm dev-server` can run real agent turns. Use them to exercise the UI end to end, but
**prefer Workers AI models** (the `@cf/*` ones, through the `cloudflare` provider) for test
chats: they cost us much less than the other providers' models. Reach for a larger model only
when a check needs one, such as an agent that must write a working gadget. Never print, log,
copy or commit the credentials. `docs/testing.md` ("Local instances") covers running a second
instance.

## What the spike does not redesign

The spike reuses classic's *code* for the transcript, the composer, the code view, the bindings
editor, the action log and the share dialog. Step 9 fixes their wording, but their insides keep
classic's look and its choices about what to show. The transcript is the largest of these and
the one a power user would most want reworked (how much of a tool call is visible, where merges
and conflicts are handled). That is a follow-up, not part of finding out whether the layout
works.

Also left out:

- Mobile and narrow layouts.
- Archive. Harnesses archive rather than delete; we only have delete.
- Split view, pop-out windows, side chats, drag-to-rearrange panes.
- Pinning a gadget to the sidebar.
- Moving a chat into another project.

## What the spike works around

None of these needs fixing to try the idea. Each would need a kernel change to ship it.

- **No project flag.** What is a project is derived, so it can change under the user, it is not
  the same for two collaborators, and the only way to make one by hand is to pin it. The
  "more than one chat" signal comes from the recent-chats feed, which holds the newest 100
  tracked chats, so an old workspace can lose it.
- **No workspace-level list of gatekeepers.** `subscribeToWorkpieces()` delivers gadgets and
  worktrees only, so the Gatekeepers card is assembled per gadget and misses one that no visible
  gadget binds, unless changes to it are waiting.
- **A gadget's or worktree's own binding name** (what an agent calls it) is not on
  `WorkpieceSummary`, only on the messages that created it, so the rail cannot show it.
- **Chats per project come from the recent-chats snapshot**: only chats the user has opened or
  taken part in, newest 100 across all workspaces. The open project lists all of its chats;
  collapsed ones may list fewer, and a teammate's chat the user never opened is not shown until
  they open the project.
- **Whether the user's own workspace is shared** is not known without opening it, so sharing a
  chat does not by itself make it a project for the sharer (it does for the recipient).
- **Presence is per workspace**, not per chat.
- **The account's chat feed does not say which chats are runs** (`UnreadThread` has no
  `spawnerId`). So the Runs row is filled only for the open project, a run the user once opened
  shows among another project's chats until that project is opened (after which the browser
  remembers which of its chats are runs), and such a run counts toward the "more than one chat"
  that makes a project.
- **A run does not name the chat it was started from**, when a chat's agent started it, so it
  cannot nest under that chat as a spawned session does in Claude. Runs are grouped by
  background agent instead.

## Judging it

Walk these and ask whether each is obvious to someone who knows Claude Code or Codex, and
whether a power user ever has to hunt:

1. Ask a one-off question, come back later, find it under Chats.
2. Keep a gadget from that chat and watch it become a project.
3. Open a gadget from its sidebar row, with no chat, then start a chat about what is on screen.
4. Run two chats in one project, one of them in Fork, and tell at a glance which gadget runs on
   whose branch and which chat is behind mainline.
5. Review a chat's proposed changes from the rail and merge them.
6. Find which gatekeeper a gadget is bound to and under what name; open it.
7. Approve a waiting action, then find it in the log; turn a hook off; see from the sidebar
   that a run waits on you, and open it.
8. Share a project with a second account, see how they got access, and work in one chat
   together.
9. Open a gadget shared with you as Use.

## Decided

- **Spike in the classic package**, replacing code in place, with no way to switch back. Extract
  to its own package if it goes well.
- **Vocabulary from the API**, for power users. "Project" is the one word of our own.
- **Gatekeeper** and **Merge**, where the API also says "connection" and "accept".
- **Background agent** for an agent spawner; **run** for a chat it starts.
- **Gadgets are sidebar rows** beside a project's chats, so a project's name only expands it.
- **What makes a project** is whatever the existing API makes easy (see "Chats and projects").
  An explicit upgrade may replace it later.
- **Projects shared with the user are mixed in** with their own.
