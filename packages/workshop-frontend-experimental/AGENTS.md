# Workshop App

The reworked Workshop frontend, built beside `workshop-frontend` (which stays the shipped app until
cutover). Scope is deliberately small: chat, chat settings, the Library (apps, outputs, and
automations), Workspaces and Connections pages, the Settings page, and the pages of the user's gatekeepers' management apps.
Follow `../../AGENTS.md` and the `frontend-conventions` skill in addition to this file. Before
changing navigation, sidebar behavior, pinning/starring, home or workspace landing pages, or adding
a new top-level destination, read `DESIGN.md` and surface any conflict with its decisions before
implementing.

Dev server: `pnpm --filter @gadgets/workshop-frontend-experimental dev` (port 3001; the old frontend uses 3000).
`src/routeTree.gen.ts` is generated and committed, like the old app's; do not edit it.

The gallery (`/gallery`, and its whole pages at `/gallery/*`) and the scripted chats (`/mock/*`) are for development only, and a build
leaves them out: `vite.config.ts` has the router plugin skip their route files for the tree a build
uses, which it generates outside `src/` so the committed one stays whole. Nothing they import is
bundled, so keep anything only they need (fakes, previews) out of what ships. The dev auto-login is
likewise behind an inline `import.meta.env.DEV` check around its dynamic import. After touching
either, build (`pnpm --filter @gadgets/workshop-frontend-experimental exec vite build`) and grep `dist/` for
`devpassword`, `MockOverseer` and `gallery`: none should be there.

## Layers

```text
src/
  components/   Kumo wrappers and primitives; no product knowledge, no data
  hooks/        Hooks any UI layer may use, at the level of components (the tab's title, an
                object URL); no product knowledge, no data
  blocks/       Compositions of components for one purpose (a message, a composer, a list row)
  layouts/      Page structure: shell, sidebar, aside, toolbar pages. Arrange slots, know no content
  routes/       Route declarations; they connect the data folders below to the UI layers above

  rpc/          The backend connection and sign-in; `useApi()` beneath `RpcGate`
  workspaces/   The user's workspace list, and one workspace's page (`WorkspacePane`)
  chat/         One chat: `ChatSession` (plain class, no React), the mapping from server
                messages to what is rendered, and `ChatPane`, which wires them to the UI blocks
  chat/code/    A chat's code, live: its stream of changes and the edits made here (`ChatCode`)
  chat/mock/    A scripted fake backend for chats, played at `/mock/<scenario>`. Development only
  aside/        What is open beside the page (a file, an output), the ways to open it, and where
                the user is in a gadget shown there (`PaneFocus`)
  library/      Everything the user's workspaces have made (`useLibrary`), and the Library page
  connections/  The services the user has connected and could connect (`useConnections`), the
                Connections page, and the window a service is signed in to in
  settings/     The Settings page (`SettingsPane`), a file for each of its parts, and what they
                read and write of the user's account
  gatekeeperApps/ The management apps of the user's gatekeepers (`useGatekeeperApps()`), the page
                one is shown on (`GatekeeperAppPane`) and what it may ask of the Workshop
  automations/  What runs by itself in a workspace (`useAutomations`), the tab that lists it
                (`AutomationsTab`), the cross-workspace feed for Library's Automations tab
                (`WorkspaceHooksFeed`), a workspace's agents (`WorkspaceAgents`), their tab
                (`AgentsTab`) and one agent's page (`AgentPane`)
  gadgets/      One gadget's settings page (`GadgetSettingsPane`): what it is bound to, its code,
                and what can be done to it
  notifications/ What is unread (`UnreadSummary`), the notices of the viewer's tasks
                (`TaskNotices`), and this browser's notifications (`browserPush.ts`)
  feedbackReports/ Reports a user files for the deployment's admins: the one Report feedback dialog
                (`FeedbackReportsProvider`, `useReportFeedback`), what filing one sends, the
                count of those with an unseen reply, and Feedback (`MyFeedbackPane`)

  files/        What a file is, from its name and type; plain functions any layer may use
  prefs/        What is kept between visits: on this device (layout), and what follows the user
                from their account (`UserPreferences`); plain, any layer may use
  gallery/      The component gallery's previews, at `/gallery`. Development only
```

UI imports point down only: components and hooks, then blocks, then layouts, then routes. The data
folders (`rpc/`, `workspaces/`, `chat/`, `aside/`, `library/`, `connections/`, `settings/`, `gatekeeperApps/`, `automations/`, `gadgets/`, `notifications/`) are the only code that talks to the
backend: UI layers cannot import them, and they cannot import routes. `files/` and `prefs/` are
beneath everything and import neither UI nor data, and nothing that ships imports `gallery/`. Lint
enforces all of it (`vite.config.ts` at the repo root), by alias and by relative path alike. Blocks
and layouts take plain typed props and callbacks.

What the user last chose that should follow them (recent commands, what was last beside each page,
the file each export save made, their start-page shortcuts (`workspaceStars`, `starredOutputs`,
`starOrder`, and `dismissedAutoShortcuts`), the apps pinned to the sidebar and the order of its
tiles, and each workspace's icon) is kept in their User DO, whose `UserPreferences` is
a map of strings the app owns: each field JSON under its own key, with the app's own bounds, read
defensively (`prefs/preferenceFields.ts`). It is live through
`rpc/UserPreferencesProvider.tsx` (the store is `prefs/UserPreferences.ts`, tested; the provider
talks to the backend, so it is in `rpc/`): `usePreferences()` to change it or read it in handlers,
`usePreferencesSnapshot()` for render. One store lasts across connections: what the account last
said stays shown until a new connection's subscription says again, a change still on its way over
the old one is dropped, and none is made while there is no connection. A field that names
workspaces or outputs keeps no more than its bound and passes over what is no longer listed when
read; the whole map stays well under the account's `MAX_PREFERENCES_SIZE`. Layout, list views,
theme and dismissed notices stay in `localStorage` as this device's.

Put protocol logic in plain classes and functions with no React (like `ChatSession`), so it can be
tested without rendering. `pnpm --filter @gadgets/workshop-frontend-experimental test:run` runs the tests. What only a
real browser runs (a frame's page and the port it hands over, for one) is in `*.browser.test.tsx`,
run in headless Chromium by `test:run:browser` (`vitest.browser.config.ts`) and left out of
`test:run`; the package's `test` task runs both.

Signing in is `RpcGate`'s. A signed-out user is shown the sign-in page (`SignInPane`, drawn by
`SignInForm`) in place of the page, at the address they were going to, so that signing in shows
them what they were going to. It offers what the deployment allows (`rpc/signInMethods.ts`, plain
and tested, from `getServerConfig()`), and nothing until that has been read: a password, a new
account where it takes them (in place, or at `/signup`, where the old app had it, which goes home
once signed in), and a button for each service that can be signed in with. A service is signed in
with in a window of its own (`GatekeeperSignIn`, plain and tested, ported from the old app's
`OAuthButtons`), which ends on `/connect/handoff` as a connect does, but confirms its ticket over
the public API, as it has no session (`SignInHandoffPane`); the page meanwhile asks its attempt for
the token. The token is kept under the old app's key (`token.ts`), so the two share a sign-in on one
origin. Where the server says the deployment is behind Cloudflare Access (`ServerConfig.authMode`),
it signs in as whoever Access says, never shows the page, and signs out of Access (`rpc/signOut.ts`).
The gallery has the page in each of its states
(`SignInPreview`).

A lost connection leaves the app as it is. Only the first connection has the page to itself;
after that `RpcGate` keeps rendering what it did, with `ApiSession.reconnecting` set, and signs in
again on the new connection, whose `api` replaces the old. Whatever holds stubs starts over on the
new `api` without dropping what it shows: the chats (`ChatSessions.reconnect`) and the gadget
beside the page read again over what is shown, and the lists load again with the old ones up
meanwhile. Nothing loads over the lost connection, which could only fail: what opens meanwhile
says it is loading until the new `api` is there.

`OutputsFeedProvider` and `WorkspaceSummariesProvider` keep one store across connections. They
stop the old subscription and start it on the new API, showing the last account snapshot until the
new snapshot arrives. `UserPreferencesProvider` does the same (see above).

What the user is told is `RpcGate`'s `ConnectionNotice` (plain, tested), shown by
`ConnectionIsland` at the top of the window, centred over the content beside the
sidebar, the page and the aside together (`SplitLayout`'s `status`): only once a drop has lasted a moment, opening out of
the window's top edge the way a menu opens (its CSS keeps to `DropdownMenu.css`'s formulas), with
the mascot thinking from the start while it reconnects, or sad once it is offline or cannot reach
the server, shaken (and the island with it) by each thing that could not be done, and happy once it is back. A swipe up puts it away. What the user asks for
meanwhile (send, stop, approve, rename, start a chat) is not tried and fails nothing: ask the
notice first (`useConnectionNotice().blocked()`), which brings the island back with a shake, and
leave everything as it was, a draft included. Do the same for anything new the user can ask for.
The `connection-lost` scenario plays a drop (a script's `disconnect` step).

A workspace can also restart under a connection that stays up, which breaks only the stubs made from it: `ChatSession` and
`GadgetConnection` hear of it through `onRpcBroken` and connect again the same way, trying again
with growing waits until the history (or the UI) is in. Register `onRpcBroken` on every stub held
for longer than a call, or what it feeds goes silently still. The `workspace-restart` scenario
plays one (a script's `restart` step).

Motion has three levels (`@gadgets/ui`'s `motion`): `full` (springs with some bounce), `calm` (the
same springs without the overshoot) and `off` (nothing moves). The person's choice in Settings wins
(`prefs/motion.ts`' `chosenMotionLevel`, given to `provideMotionLevel` in `main.tsx`); until they
choose, the system's reduce-motion setting gives `off`, else `full`, or `calm` on a touch device
(a coarse pointer with nothing to hover with, not a narrow screen). Never ask the
browser for `prefers-reduced-motion` or use `motion/react`'s `useReducedMotion`, which hear only of
the system: use `useReducedMotion()` (true when `off`), `isMotionOff()` outside React, and CSS under
`:root[data-motion='off']`. Springs go through `useMotionTransition(t)` or `motionTransition(t)` (a
`calm` spring has its bounce taken out, an `off` one takes no time); a curve by `motionCurve`; and a
bouncy flourish with no calm form (a shake, a recoil) is skipped unless `readMotionLevel() === 'full'`.
`MotionProvider` (in `main.tsx`) has `motion` elements without a transition of their own follow it too.
Tailwind's `motion-reduce:` and `motion-safe:` follow the level too (`styles.css`): `off` and not `off`.
Below `full` a `DropdownMenu` does not morph out of its trigger at all: the trigger stays as it is
and the menu fades in with a nudge of a few pixels (`DropdownMenu.css`), instantly at `off`.

Build UI by looking at the component gallery (`/gallery`) first: add each new component or block
there so its states can be reviewed in isolation. The gallery is a page at a time (`?page=`), listed
down its side by group (`PAGES` in `routes/gallery.tsx`, drawn by `gallery/GalleryShell`): put a new
`Section` on the page it belongs with, or give a new preview a page of its own there.

## First run, and what the deployment says

A new user is set up before anything else is read for them (`settings/OnboardingGate`, beneath
`RpcGate`, asked `isOnboardingCompleted()` once a user, and saying so with Try again where it cannot
ask, asking again on a new connection): in place of the app, laid out as the sign-in page is
(`OnboardingFrame`: one centred column, the way on in the middle of its foot on the first step,
then at its end with Back at its start; its top and foot stay put and only what is asked between
them scrolls, fading under each; a dot for each step, which goes to it, swelling on a spring when
pointed at; the mascot happy as a step opens, then idle, and happy again for as long as it cheers
each time it is clicked), who they are (as the profile settings start: the picture, kept as it is
chosen, over their name, renamed where it is), then what the app can use on their behalf
(`OnboardingServices`: each service to sign in to in a window of its own, a row as the Connections
page has, the ones most people use first, in the order `onboardingChoicesOf` gives, which a
connection does not change, in a surface that scrolls; and the tools the deployment adds as they
are, such as Web Search and Scheduled Tasks, each on unless switched off). Finishing keeps the name
if it changed (`setOwnDisplayName`), turns each tool on (`provisionAmbientAccount`) and then marks
it finished (`completeOnboarding`), and can be done again after a failure
(`settings/onboardingSteps.ts`, plain and tested); a tool that could not be turned on is said and
keeps nobody from going on. The connections step is left out once there is
nothing to offer. There is no model step, as the old wizard had: the model is chosen in the
settings, and until then the first of the user's models answers (`useDefaultModel`).

What the deployment puts around the app, signed in or not, is `rpc/SiteFrame`'s, outside
`RpcGate` on `_app` and `/signup`: its accent colour (`applyAccentColor`, shared with the old app)
and its logo in the tab (`rpc/siteLook.ts`), its banner across the top of the window
(`SiteBanner`, put away on this device until it says something else, `prefs/dismissedBanner.ts`),
and, over the foot of the window, that a newer version of the app is there (`UpdateNotice`),
which only the user reloads for: the build id the page was built with
(`import.meta.env.ASSETS_BUILD_ID`, `scripts/assets-build-id.ts`) against the one `VERSION_PATH`
answers as `assets`, or, where it answers none (the backend serving the pages itself), the page's
entry script against that of a fresh load of `/` (`fetchAppBuilds`, `usePageUpdate`). The announcement is said under the sidebar's logo, which is
the deployment's own where it has one. A socket that outlived a deploy is made again
(`useStaleBackendReconnect`, `Connection.reconnect`): each socket is asked its backend's version
(`ServerConfig.backendVersion`), compared on each session check (shown again, back online, every
five minutes) with what `VERSION_PATH` answers, and a version is left behind once at most
(`rpc/staleSession.ts`, plain and tested), so that a rollout cannot loop it.

The app is installed to a home screen or a dock by the manifest and the touch icon its page links
(`index.html`), at the old app's addresses (`/manifest.webmanifest`, `/icons/`): the two are one
app at one origin, whichever page the cookie draws, so there is one manifest between them. A
deployment that serves both serves the old app's files there (`scripts/workshop-assets.ts` leaves
this build's behind), and this app's own dev server and build serve the copies in `public/`,
which that script fails the build over if they differ from the old app's. Change both together.

What goes wrong is reported as the old app reports it (`rpc/errorReporting.ts`, ported, with its
throttle tested), only in a build with `VITE_FRONTEND_ERROR_REPORTING=true`, which also gives the
build hidden source maps: installed in `main.tsx` before the connection opens, with the root's
uncaught errors and `ErrorBoundary` (`CrashNotice`), and the signed-in user as an unchecked label
(`setReportedUserId` in `RpcGate`). Follow `packages/error-reporting/AGENTS.md`: nothing secret in
an error, and nothing from a gadget's own code.

UI feature flags are `FeatureFlagsProvider`'s (`getUiFeatureFlags()`, read again on a new
connection): gate a part of the UI with `useUiFeatureFlag(name)`, which says `loading` and gives
the defaults until they are read.

## The chat feed

`chat/chatItems.ts` maps a chat's messages to rows, and `chat/ChatItemView.tsx` gives each row kind
its block. The mapping is pure and returns the same objects for messages that did not change, so
only changed rows render.

The conversation is what was said, so it reads like chatting with someone. How a reply came about
(the tools the agent called, what it read, what it thought) is never a row. While the agent works, the
mascot shows at the end of the conversation with what it is doing ("Floating ideas", "Running code":
words with no files or tools in them but for the code it runs, from `chat/statusWords.ts`, and no closing
"…"). The words are settled on rather than followed (`hooks/settler.ts`: shown once they have held still
for 600ms, and never held at one thing for longer than 1.8s while they keep changing). They shimmer, and
when they change the old fade out and, a moment after, the new fade in, with nothing moving
(`ShimmerSwitchText`). The mascot turns to typing dots while the reply is being written
(`AssistantPresence`'s `writing`, from `chat.activity === WRITING`). It is played with: a click spins its
sparkle, which does not swell brighter than white on an HDR screen here (`Mascot`'s `hdr`, on by default
elsewhere, off for this one, which is clicked to open the steps), and opens what is behind the status as the
status does, and puts it away.

What is behind the status is the steps taken since the last message (`WorkLog`), each a row (`ToolStep`) in
13px with no outline and no fill, run the width of the column, 40px tall and padded 6px. A row is one element
from its first moment to its last, so nothing in it is made again as it goes on. Its mark is in a 28px column
(the middle of it 20px in): Kumo's spinner while it is under way, the icon of what it did once it is done
(Hugeicons, from `components/HugeIcon.tsx`), which grows out where the spinner was (`mark-grows`, a little
overshoot). The words are in the full colour while it is under way and go to the quiet one when it is
done, as an animation (`row-quiets`) rather than a transition, so that what a row takes when it is pointed at
is at once: its icon, words and caret go to the full colour, the same for all of them. A failed step has an
"Error" badge. When the words change the old fade out and the new in (`ShimmerSwitchText`), even after the
step is done, as the server words it afresh then. A new row (not one there when the log was shown) opens to
its height as it fades in (`row-enter`, which clears `min-height` too), its words there at once. A row that opens gains its caret by fading it in, and what it did
shows in the words' column, with nothing in the marks' column beside it; what streams in has its
room ease to it (`SmoothHeight`). The reply as it is drafted (the "Writing…" step) is not drawn as the message
will be: quiet grey 13px text behind a rule at its side, with no bubble. Whether a step with
something to show starts open, as it happens and in the trace above a reply alike, is the Thinking setting's
(below): each open where it is Expanded, and one line each, opened by hand, where it is Collapsed (`WorkLog`'s
`startOpen`; a step's key in the `DisclosureStore` is toggled from how it starts, `toggledSteps`). The trace
of a reply that arrived into the steps (below) keeps what was opened or put away there. A new row opens to
what it did only once it is there, as it does when clicked: after `row-enter` (a frame after it is drawn, with
no motion), so that it never comes in as tall as all of it at once.

The mascot is the last row of the steps while they are open, a row of its own after them all (`WorkLog` finds
the place through `PresenceSlotContext`). Until there is a step it says "Waiting for the agent…", its words
waiting for the mascot to be there as the steps open (`MascotSlot`'s `holdUntilArrived`), so that what opens is
never the mascot alone; once there are steps, which say what it is doing, it is alone on its row. It is not carried from one step to the next, which it would always be
behind: the steps come in above its row, and it goes down with them, in the same frame. Over the steps is a
Thinking details heading with a chevron, starting where their icons do, which puts them away, so that it is
plain what is open. The mascot is one element, carried out to its row and home again by `useFlight` on a
critically damped spring, eased into so that a long way is not a kick. What the spring settles is how far the
mascot is from the row, so that what moves the row while it is there, such as a step above it opening, moves it
too, in the same frame. The mascot is 32px, shrinks to 80% among the steps (the `scale` property), and is
carried with `translate`, not `transform`, so that the scale is not multiplied into how far it is moved. It is
on the quicker of `useFlight`'s springs (`brisk`), as the steps open and close in 420ms (`.presence-panel`, the status line's room shutting and opening as they do), so
it is where it is going as they have. The words beside it, on the line it is on while the steps are closed, are
gone the moment they open and, as they close, wait for the mascot to be there before they fade in
(`.presence-label`, told by `useFlight`'s `onArrive`); they are 10px from it. The steps are put away by the
heading or the mascot, and focus that was on the words goes to the heading.

A chat's first message is shown by three pages in turn: the page it was sent from, the chat while its
history is read, and the chat. Each draws its own presence, and a mascot grows in from nothing where
it starts, so the cloud would grow in three times in a third of a second. The presence's mascot says
what it stands for (`Mascot`'s `continues`), and one that takes another's place within a moment goes
on from where that one was (`startMascotMotion`'s `presence`).

The mascot rests while it is off screen, told by an `IntersectionObserver`. A browser hands such an
observer everything that happened since it was last told in one go, oldest first, so something that
left and came back within a moment (the end of a long conversation, as a message arrives and the view
follows) is told `[out, in]` at once: what holds is the last, never the first, or the mascot stays
at rest, a dot where it had begun to grow, until it is scrolled away and back. The same goes for
every such observer here (`MessagePage`, the lists that load more).

A reply becomes a message only once it is written. Its steps then go with it (`AssistantItem.trace`), out of the
conversation but there for whoever asks. How it came about is shown above the message, as the history that led
up to it, the steps as the indicator draws them (`thinkingOf`, `MessageBubble`'s `trace`, as wide as the
conversation), shown by a brain button among the message's actions (`thinking`; it opens as set by Always show
thinking, below). What there is to know about the message (`messageInfo`: the model, the time, in developer
mode how long it took) is a bubble of its own under it, shown by Show details among the message's actions, or
by a tap on a person's message on a touch screen (a mouse's click is not: it is as often the start of choosing
a word; a link, a button, a view or a selection is not a tap for that either), and a click anywhere else puts
it away. The two are independent, each with its own open state
(`DisclosureStore` keys `item.key` and `item.key:thinking`), and neither opens by itself when a reply arrives,
but for the one case below.

A reply that arrives while its steps are showing arrives into them: its trace is open, for that reply alone
(`ChatPane`'s `handedTraces`, given to the row as `tracedWhileShown`), and is there already rather than
arriving (`trace.shownAlready`). The steps it took are gone from the indicator at once, which keeps only the
room of what is left (its heading and the draft) and closes that, invisible (`details.handedOver`,
`.presence-panel[data-handed-over]`); the reply's row opens from the steps' height rather than from nothing
(`MessageList` reads `[data-shown-already]`), so that the conversation is as tall as it was in the frame it
comes in, and grows only by the message; and the steps glide up into their place as it does, by the heading
and paddings that are no longer above them (`message-trace-settles`). The mascot sets off from where it was
seen, not carried down with its stage by the row that came in above it (`useFlight`).
The panel is `text-sm/5` lines with `size-4` icons, only the time for the viewer's own messages; every chevron,
here and on anything else that opens, is `size-3` and bold. It arrives whole, the way a message does, and
putting it away takes two steps (`useDetailsStage`): it folds to its first line the way a step closes, and the
line then leaves. Its heights are grid rows, never measured, so closing cannot make the scroll position jump. It
joins the message's bubble run with the same 2px spacing and meeting corners, and the message does not tuck into
the one above while its trace is between them. The trace opens and closes on the same stages, with its padding
inside what is clipped, so that nothing is there that goes at the end, and keeps the reader's place as it does
(`MessageScroll.keepPlace`): where it starts above what the reader can see, the view goes with what it moves,
so that stays where it was looked at; where it starts in view, it opens downwards under the summary that was
clicked, which stays put.
The mascot's room is always kept, so its coming and going moves nothing.

A turn is everything from one prompt to the next. What a turn produced (an output, a hook) or is
waiting on the user for (a pending approval or connection request) is shown at the end of the turn,
never where it happened, so it cannot be left behind by what the agent wrote afterwards. The last
turn's are kept apart (`pinned`) and rendered under the conversation. Once the user has answered a
request it is history and stays where it was answered: below what had been written by then, above
what came after, never moved back up among earlier messages. An action a standing rule approved
was decided as it was made, and is shown there the same way. What a person then did to the chat's
changes (kept, discarded, brought in) follows the artefacts, as a divider; edits alone are not
marked, as the server writes them into a message whenever it needs to, and what waits to be kept
says them. Keep these rules
when adding a kind.

Nothing a chat changes is kept until someone keeps it. Until then its changes are only beside
that chat (see Beside the page): a gadget's own page, the library and everyone else have it as it
was kept. A gadget a chat made and nobody has kept (`GadgetSnapshot.pendingChatId`) is that
chat's alone: shown anywhere else, as beside its workspace's page, the pane says it isn't kept yet
and opens the chat, with it beside, rather than waiting for a UI it has only in the chat. Once its turn ends, or when it is opened with changes waiting, the end of the
conversation asks (`KeepChangesCard`, from `ChatSession`'s `keep`, a moment after the turn so that
what it last changed is in), folded to its question ("Keep changes to Tip Jar?", or how many gadgets)
with Discard and Keep, which are for everything at once, as a chat's changes are only kept or
discarded whole (`mergeChanges`, `revertChanges`), under all it opens to and halving its width
where they have no room beside the question; whoever asked knows what they asked for. The question,
or a click anywhere on the card but its buttons, opens it, as a row does (`DisclosureStore`, each
ask afresh, folded), to what to know first, which describes Keep folded too, where there is something (conflicts, a connection given, an update brought in;
nothing for code alone), each app they change with its format's icon and how many of its files
(`chat/proposedChanges.ts`, read back to the last keep however far that is, and again as more is
written, plain and tested), opened beside the chat from its row, and what else they make, give and
bring in (`chat/keepChanges.ts`, plain and tested), each gadget named and drawn as the workspace
has it (`useGadgetTitles`) where the conversation does not. Keep waits while edits typed beside the
chat are on their way (`KeepAsk.sending`), as it would leave them out (as do Deny and "Keep and
switch to Auto", which keep too), and brings in what was kept
elsewhere first where that has moved on, unless that leaves conflicts. Each keep is marked in the
conversation, as a discard is, naming what it kept where the conversation made it ("You kept
changes to “Tip Jar”", or how many apps).

A gadget a chat made says Waiting beside its title until it is kept, as such an action does, and
"New gadget" under it where its blueprint names no format of its own ("New document" where it
does). A pending action keeping applies (`ActionItem.waitsForKeep`: not one the agent waits on, which
`approveAction` decides on its own, nor a creation) asks nothing on its own card, which says Waiting
where how it was decided will go (`ActionCard`'s `queued`): keeping asks about it, once, for all of
them. Where actions are all it asks about (a worktree, private to the chat, does not count), the
question is theirs, one by its title ("Post to #platform?"), more by how many with each listed, with
Deny and Approve: Deny refuses them and keeps the worktree's code (`ChatSession.denyActions`), as
Review would have; the shield of an action card stands in for the branch. With apps too, it asks
about how many changes ("Keep 3 changes?") and says them in short under it ("2 gadgets and 1 action"),
so no part of what Keep does goes unsaid. What it opens to has a row for each, an action's as an
app's is (its service's logo, else the shield, for the format's icon, where it goes for the files, its link to open), and an
app it makes says New on its row rather than in a line.

Carrying out what Keep applies can take a moment: the answer pressed keeps its look and size, its
word giving way to a spinner (`Busy`), takes no second press, and holds the other answers, while a
status says what is under way to whoever cannot see it. The question stays as it was asked until it
goes: its answer lands in parts (the actions, then the code), and the session holds the question
meanwhile rather than dropping it and asking about what is left (`ChatSession`'s `#answer`), and the
card draws what was answered, as it closes too. An action decided after its turn had nothing more to
say stays among the turn's cards where it waited (`toChatFeed`), rather than moving up out of them,
and what its answer takes off its card (the buttons, the notes) folds shut.

In Review, the question has "Keep and switch to Auto" under it ("Approve and…" where it asks about
actions), quieter than the answers, which does both at once, with no second question
(`ChatSession.keepAlways`, which switches only once they are kept, and not over a mode chosen meanwhile): the prompt to go
to Auto comes where the user is keeping changes, not before. A chat in Auto keeps its changes itself
at the end of each turn, so where it asks, it is for a reason. Most often an action the organization
requires approval for (`ActionItem.needsApproval`: not `autoApprovable`): the card asks about that
alone, by its title, with Deny and Approve, saying "Required by your organization", while what is
kept with it is in what it opens to; Deny keeps the rest, as Auto would have; its own card
says Needs approval, in the colour of what waits on someone, where the others say Waiting. Otherwise,
as for conflicts, the question says "Held back from Auto". Deny refuses what the question asked
about (`askedActions`). Actions that do the same to the same thing are one row, counted
(`sameRequests`); the same to two files of one folder are two, each by its file's name
(`ActionDescription.location`) and opening its own. Each such row has a Deny of its own at its
end, quiet beside the answers, wherever there is more than one row, so that one action can be
refused and the rest kept: it denies what the row stands for ("Deny all" where that is several)
and keeps nothing (`onDenyRequest`, `ChatSession.rejectActions`, the latest first, so that none
is denied from under one made on top of it). The cards in the conversation ask nothing still.
What the question lists is every action keeping applies (`keptActions`), one the agent waited on
among them once it no longer does, left unanswered while the user wrote on instead, so that Deny
refuses it too rather than keeping apply it unasked. In a workspace that has read sensitive data,
where each action's own card shows its request in full under a warning, the question carries the
same warning beside its answers, open or folded, wherever keeping carries out an action
(`restricted`, `CardNote`): one answer there approves them all. So too where an action's
description leaves out part of what it sends (`ActionDescription.descriptionIsComplete`, as a push
or an attachment's bytes): the question says so, naming the action where it is one of several.
In a narrow card a row says where it goes under what it does. An action kept while what it changes was still
to be created (`ActionLogEntry.accepted`, `ActionItem.kept`) has left the chat's changes: its card
still says Waiting, and no later question lists it or denies it; the creation itself, accepted
with them, goes on asking on its card, where it is saved or denied. One that could not be applied
says why on its card while it waits (`ActionItem.failure`), and that it may have gone through
anyway where nobody can tell, and is answered there on its own (Deny, and Approve to try again
unless that cannot work), so its row in the Keep card has no Deny, nor has a row it is counted
in: keeping would only fail on it again, and denying it leaves the rest to
be kept; while one that cannot be tried again waits, Keep is off and says to deny it first
(`KeepChangesCard`'s `stuck`). The question waits until every action that waits is listed (`#actionsListed`), as one
from before the loaded messages shows only then.

A card asking about an action comes in once and stays where it is, in every mode. One that waits
for Keep (it does not hold the agent up, `awaitDecision`, and is no creation) is in the conversation
where it was made (`ActionItem.inline`), since the Keep question lists it: under the turn, every
step the turn took afterwards would have to hop over it to reach the reply, moving it. Under the
turn are only those that ask there and then, with Approve and Deny on the card: one the agent waits
on, and a creation. Once such a one is decided and the turn goes on, it is a row of the conversation
at the place it waited; the two change places in one frame, with nothing leaving and nothing arriving
(`LiveRows.Row`'s `id`, which `MessageList` looks for). A card still under the turn when the reply
lands, such as a new gadget's, slides down past the reply's steps on the row's own clock. The card is
the conversation's width whatever its badge says (`ActionCard`), so "Waiting" becoming "Approved by
…" does not resize it, and what a new gadget or a new change opens beside the chat opens once the
card has arrived (`useOpenNewOutputs`' `AFTER_ARRIVAL`), not across its arrival; new changes are
looked for through the whole conversation (`NewChanges`). Whoever answers one, or the Keep question, goes on
in the draft: what they answered with goes away, and the focus would go with it, so the cursor is
put in the message (`ChatPane`'s `answering`), except on a touch screen, where that would bring up the
keyboard over the conversation.

What Auto does by itself never moves. The server applies an Auto turn's actions as the turn ends,
while the agent still counts as working, so an action the chat will apply (`ActionItem.goesAhead`:
pending while the agent is at work, as one still waiting once the turn is over says Waiting,
auto-approvable, not a creation, not tried and failed, and not one the agent waits on that
Auto left to a person, `FeedContext.awaited`, which keeps its Approve and Deny as nothing else would
ask) is in the conversation where it was
made from the start, saying Auto, and that word becomes "Auto-approved" on the same card once it is
applied; it is not pinned below as one that waits, to be drawn again above once decided. Once
there it stays there (`ActionItem.inline`), though a person then applies it with one that needed
them, or applying it fails. The label
is "Auto-approved" and no more, in any mode: the record does not tell a rule's doing from Auto's
(`ActionLogEntry.autoApproved` is set for both), so it does not change when the chat's mode does.
A new gadget says no Waiting. The badges on a card's
title row are one height (`-my-px` on the outlined ones), and Auto is written in the room
"Auto-approved" takes, the one word giving way to the other where it is (`ActionCard`), so the card
is the same size before and after. Applying them can take the services a while, after the reply is
written, with the agent still counted as working: the status then says "Saving changes" (`SAVING`,
`ChatSession`'s `#saving`) rather than going back to thinking. The server posts what a call queued
together, once the call returns, and the mock does the same, then applies them a moment apart:
`/mock/auto-edits`.

A reply is written many times a second, and each word is a new snapshot of its chat
(`ChatSession.getSnapshot`). Only the conversation's own pane reads that. Whatever else shows
something of a chat reads its outline (`useChatOutline`: its rows, title, mode and whether its
agent works, the same object until one of those changes), above all the app's frame
(`useChatLibrary`, `useGhostChats`), which would otherwise draw the sidebar, every row in it and
all beside the page again for every word, and the mascot, which is drawn by frames on the same
thread, would stutter. In the pane, a step of the work is drawn again only when it changes
(`WorkLog`'s memoized step; what was thought is one entry while it says the same), not for each
word of the step after it.

A message sent while the agent works ends the conversation, dimmed, until the agent reads it. It
is the same row before and after, so being read only brings it to full strength. Its key is its
place among its turn's steers rather than its sequence, which it has only once read, and
`ChatSession` keeps it between leaving the queue and arriving as a message.

What a person sent that runs long (past 600 characters) is cut short with "more" right after it,
as what is said at length in a connection's dialog is (`ClampedText`): where a word ends, by how
many characters it has, what it mentions kept whole before the cut or left out after it
(`blocks/clampParts.ts`, plain and tested). Copying it gives all of it.

What its sender was looking at as they sent it (`AiChatMessageBody.focus`, `UserItem.focus`: a
gadget by the title it had then, and the spot in it its page had said) is a pill ahead of its
words, as it was in the draft (below, and Beside the page), with what was at the spot in its card.
It is not among the words, and copying the message leaves it out. A message that waits for the
agent says it too (`queuedSteers`). Choosing it shows that gadget beside the chat at that spot
(`ChatPane`'s `onOpenFocus`, `aside.show` with the spot), which the composer then offers again as
the message has it; what cannot be shown says so under the conversation (`canShowFocus`): a
gadget since deleted, or a connection, which the old app shows in a gadget's place and this one
does not.

What the agent writes can say anything, so `Markdown` renders no HTML, links only web and mail
addresses, and links an image from elsewhere instead of loading it, which would tell whoever is
there what was read (one carried in the text, `data:` or `blob:`, is shown). Every link the app
draws passes `components/webUrl.ts`, so none can be `javascript:`.

A reply can refer to files of its workspace as `worktree://` links and images, which the workspace
pins as the reply is written (`AiChatMessage.embeds`, each URL to the blob it was then). The reply's
`Markdown` is given them (`files`, drawn by `MessageFileLink` and `MessageFileImage`), read only as
pinned (`chat/messageFiles.ts`, through `ChatSession.messageFiles`): a link downloads its file,
never opens it; an image is read once it nears the screen, up to 16 MB, and shown as its bytes say
it is (`previewOf`); one the reply could not pin is named as unavailable. Without them, as while a
reply is drafted, such a link or image is only its text.

What the agent writes between `<inline-html>` tags is a live view (`plans/live-views.md`), taken
out of its prose by the shared parser (`chat/answerParts.ts`, plain and tested) and drawn in place
as a bubble of its own in the message's run (`MessageBubble`'s `view`, `InlineView`): run in a
frame sandboxed with no origin, under the gadget UI's CSP (`components/sandboxPage.ts`), with the
theme's tokens, as tall as it draws, its module scripts run once written in full
(`blocks/inlineViewFrame.ts`, ported from main's `uiBlockFrame`). What it asks to send
(`agent.send()`) waits under it, and goes through the chat's own send only on Send. While the
reply is drafted its views are only named (`InlineViewDraft`); a block the agent never closed is
shown as code. The `live-view` scenario plays one.

A view reads the files its reply pinned, and no others, through its host
(`InlineViewHost.readFile`, which `MessageFiles.read` answers from `AiChatMessage.embeds` alone):
a data file whole, with `embeds.json(url)` or `embeds.text(url)`, and an `<img>` whose `src` is a
`worktree://` URL, which the frame's bootstrap reads and shows from an object URL of its own, typed
as an SVG where its first bytes say it is one (`files/svgImage.ts`' `startsAsSvg`, which the
bootstrap carries as text, so it stands on its own). A read that is refused rejects in the view's
code; an image that could not be read is said under the view, and read again once the reply's
files are given anew, as after a reconnect (`retryImages`). What a view's code sees (`agent`,
`embeds`, those images) is the agent's contract, told to it in workshop-backend's `agent.ts`
("Live views in your answers") and kept as workshop-frontend's `uiBlockFrame` has it, as a view is
written once for both apps: change it in neither alone. Its frame's own policy only stops it
fetching; what keeps it from carrying a file off by going to another address is the page's
(`index.html`'s `frame-src srcdoc:`, as the old app's page has, which `framePolicy.test.ts`
holds there). `InlineView.browser.test.tsx` runs it in a
real frame, and the `data-view` scenario plays a view drawn from a data file.

Points in the conversation that nobody said are lines across it (`FeedDivider`): what people did
to the changes, and a compaction. A compaction asked for with `/compact` is announced under the
command; one that ran on its own, at the cut. Another model taking over is not one: each message's
details say which model wrote it.

A compaction's line opens to the summary the agent now works from (`FeedDivider`'s `details`,
`CompactionSummary`; what is open is the row's key in `DisclosureStore`), under what it stands in
for and how much of what is above it the agent still has in full (`DividerItem.kept`,
`blocks/compactionNote.ts`). It is read as the line opens and kept for the visit
(`ChatSession.compactionSummary`): the workspace says a summary only with a page of history read
as compactions bound it (`getChatHistory` with no `limit`), so the page asked for is the one
before the message after the cut, which holds that one message. One that could not be read says
why, with Try again; opened while the connection is down, the line stays shut
(`ChatItemHandlers.blocked`). Only the chat's latest compaction is marked, as that is the one its
metadata names (`compactedTo`). The `steer-slash` scenario ends on one.

Nothing in the conversation jumps. A row that arrives while the chat is open opens to its height
as the bubble or card in it grows in (`Arrival.css`; the message list marks the row), a row of the
live output included, which closes as it leaves (`LiveRows`), so one taking another's place, as
"You kept changes" takes the question's, moves nothing. One thing opens a row, the message list: a
row that also opened itself was measured shut by the list and held there for as long as an arrival
takes, then sprang open in one frame, taking the scroll with it (the Keep question did, for a
while). Give a new block that can arrive the `arrives` class, and put what can come and go in the
live output in a `LiveRows.Row`.

The view follows the end of the conversation only for a reader who is at it; one reading further
up is left where they are, with a button to the latest. Sending a message is the exception: it
takes whoever sent it to the end, and follows from there. Where the reader is, the view keeps by the
row they were reading, as far down the conversation as it is, never as where it is on screen:
WebKit moves the view before the scroll event that says so, so a correction made in between from
a position on screen undoes the reader's own scrolling, and on iOS stops its momentum dead
(`useMessageScroll`). Set the scroll position only for a change to the conversation, never while
the reader moves it.

What is under way at the end of the conversation (the live output: the thinking indicator's rows coming
in and opening, cards arriving) is followed in step with it: a resize observer on the live output puts
the view at the end in the same frame (`followNow`, for a reader who is at the end), where the
library's eased catching-up would trail the change and the end would sway. So everything that changes
its height has to ease, never jump (a row opening from nothing, `row-enter`, which has to clear `min-height` too,
and the bare row the mascot has between steps opening as the others do), and a row that takes the place
of another is not opened from nothing again, or the conversation's height would dip and the view with it.

A draft is only let go of once its message has gone: `Composer`'s `onSend` resolves to whether it
did, and until then the draft and its files stay, dimmed and unsendable. One
that did not go stays as it was, under why.

A draft is kept on this device as it is written, so that a reload has it back (`Composer`'s
`draftKey`; `prefs/keptDrafts.ts`, plain and tested): each chat's under its own key
(`chatDraftKey`), and one for the chat still to start, wherever it starts (`newChatDraftKey`), all
by whose they are. What is kept is what says all there is to it (`keptDraftOf` and `draftFromKept`
in `blocks/composerDraft.ts`, read as anything may be there): the words, the links among them
where they were written, the skill or command, which is still sent only as the workspace offers
it, and the format, which whoever has the composer is told of as if it were chosen. Files are not
kept, nor connections, which were made for the page that had the draft: a link one was made from
is a link again. Nor is what the viewer was looking at (below): it is of the gadget beside the
draft as it was then, what was at the spot included, and the page that shows the gadget again,
where it was left, offers it afresh, as it is by then. A draft given something to start with (`initialDraft`) is kept as that in place
of what was there. Each is under a key of its own in `localStorage`, twenty at most, the ones kept
longest ago going first, and none longer than 50,000 characters as it is kept; signing out forgets
them all, from the classic design too, which shares the sign-in (its `forgetNextUiDrafts`, by the
same prefix). The page is still up for a moment after that, and what a composer on it keeps
meanwhile would outlast the sign-out: a message that did not go, given back to a new composer,
or a draft changed by what was only read now, as the format it starts with. So a page that is
sure to go keeps nothing more at all (`endKeptDrafts`). One that may yet stay, as the browser
asks before leaving over a gadget's unsaved code and may be told to stay (`codeDrafts.any`, asked
as signing out begins and again as the page starts to go, since code may be changed in between),
keeps what is written in it as ever, and only what is put back with no one writing it is not
kept again (`keptDraftIsOwn`); signing in on it again puts it back as any other
(`resumeKeptDrafts`). A kept draft is still unsent work (`unsentWork`): the classic design does not read it.
A change that leaves what is kept as it was keeps nothing again (`Composer`'s `lastKept`): what
the viewer is looking at comes and goes in the draft without a word being written, and writing
the same out again would be in place of what another tab has kept of the chat since.
A composer that went while its message was on its way forgets the draft once the message has gone
only if what is kept is still its own keeping, the one it opened with or last made
(`keptDraftRevision`, `forgetKeptDraftIf`): one kept under the same key since, as in another tab,
stays. Which keeping it is, not what the draft says, is what is compared, as a draft read back
and written out again need not come out the same. A message that did not go is put back in the
draft (`initialDraft.unsent`) and kept again only in place of this page's own keeping
(`keptDraftIsOwn`): what another tab kept under the key meanwhile is that tab's to have back.

A draft's files go up as they are added to it, not as its message is sent, as a file can be
100 MB (`chat/DraftUploads.ts`, plain and tested, held for the draft's page by `useDraftUploads`
and given to `Composer` as `uploads`): each is streamed into the workspace the message goes to
(`Overseer.uploadBlob`), a piece at a time and counted as the connection takes it, which is how
far its tile says it has got (`ComposerAttachmentCard`: a bar along its foot, with no part said
before it starts or once all of it is handed over and the workspace has yet to say it has it).
Taking a file off calls its upload off, so the workspace stores no blob. One that did not get
there says so on its tile, with why when pointed at and in the line over the draft
(`ComposerNote`), and can be tried again, unless a message could not carry it (too large, or one
more than five, which goes up once another is taken off). The draft cannot go while a file is on
its way or did not get there. The message then carries each as the blob it is there
(`Attachable`: a file still to upload, or its `ChatAttachmentHandle`), so nothing is uploaded
twice; a composer without `uploads` leaves its files to whoever sends the message, as before. A
blob is only in the workspace it was uploaded into: on the home page the workspace is made for
the first file where there is none (`ensureWorkspace`), as for the first connection, and choosing
another starts every file over there. Nothing is sent over a lost connection: the files wait, and
start again once it is back. The composer under a first message that is still going from the
greeting's is another one and is not given the draft's uploads, as it is not given its links: a
file given to it is not the draft's, which comes back without it if the message does not go.

A draft can be dictated where the browser recognises speech on the device, and only there, as
what is said is not to leave it (`localRecognition`: a recognizer that knows `processLocally`):
elsewhere there is no microphone. It is in Send's place (`ComposerDictationButton`) until
anything is written in the draft or given to it to send, as Send has nothing to send until then,
and once there is, the writer has chosen to type; the two take each other's place with a quick
grow (`.composer-swap-in`). While the agent works it is before Stop, and steps back as Send does. While
it is under way it stays, so that it can be stopped. What is heard is written in the draft as it is
heard, after its words, a space apart (`dictatedText`), the browser's latest guess and all, and the
draft is read only meanwhile, scrolled to keep the latest in view, a waveform along its foot saying
it listens: none of that is anything to undo.
Pressing the microphone again, or Escape, lets the browser finish, and what it heard is then kept
as one change, made from the draft as it was, with the cursor after it; sending takes it with the
draft, in which it then stays if the message does not go. Recognition that stops by itself keeps
only the settled words, and says why in a line over the draft (`ComposerDictationNotice`) where
there is a reason, until the draft is written in; a language pack that has to be fetched first
leaves the microphone off until it is pressed again. All of it is `blocks/dictation.ts`
(`Dictation`, plain and tested, ported from the old app's `useComposerDictation`), held for a
composer by `useComposerDictation`. The gallery's composer dictates with a made-up recognizer.
While it listens, its foot has a waveform across all of its width (`ComposerWaveform`): round
pixels a little apart, dithered, rising as loud as each band of pitch is, the lowest in the middle,
fainter towards its top and its ends, each wavering, and stronger in light mode, where faint marks
read fainter. It is the microphone's own sound only where the page may use the microphone already
(`micSignal.ts`), which drawing it never asks for, and otherwise the browser hearing more; in
silence each column plays at a height of its own, picked at random, so that it plainly listens. The
draft says nothing meanwhile, and says it is starting, fetching a language pack or finishing only
once that has taken a while (`useLastingValue`), so that nothing flashes up. How it is drawn is
`WAVEFORM_TUNING`, which the gallery has a slider for each part of (`ComposerWaveformPreview`).
Not drawn where motion is off.

A turn the free requests ran out for (an error with the code `usage_limit`) ends on a row that
offers Continue rather than Retry, and the way on opens by itself, once for each time they ran
out, as the old app's did (`OutOfCredits`, drawn by `OutOfCreditsDialog`, which Continue opens
again): connect a Cloudflare account to bill, then choose which of its accounts where it has
several, then add credits to it, in the old app's words, with when the free requests are back
counting down (`settings/credits.ts`, plain and tested). It is mounted only while open, and reads
the usage as it opens and each time the window is come back to (`useUsage`), as each step is
taken in another window. It does not run the turn again: the next message does. The
`out-of-credits` scenario plays every step, its connection made at once.

A workspace says how much it stores only once it is filling up (`WorkspaceMetadata.storageBytes`),
and only to whoever has it open, so that comes with what the open workspace says of itself
(`LiveWorkspace`), laid over its row in the list. What to say of it is
`workspaces/workspaceStorage.ts`' (plain and tested): how full it is and what it refuses from
there (`storageNotice`), on one line wherever its workspace is what is on the page: over a
chat's composer, over the home page's once a workspace is chosen there, under the title of the
workspace's page, under an agent's name on its page, and over a gadget on its own page, which
has no chat beside it to say so (`WorkspaceStorageNotice`, drawn by `StorageNotice`): a meter, what it has come
to and how much is used, opening to what no longer works there and the way on, which is another
workspace, as nothing frees storage yet. A file there is no room for is not uploaded only to be
refused: a chat's uploads (`useDraftUploads`, given what the workspace last said it stores) ask
`storageRefusal` as each file is added, which keeps the workspace's own rule (a new file over
1 MiB that would take it past `WORKSPACE_FILE_QUOTA_BYTES`), and the file's tile and the line
under the draft say so, with nothing to try again; one the workspace refuses all the same fails
in the workspace's words. It is asked then and not as the message is sent, as by then the file is
in the workspace and counted in what it stores. A turn
refused because the workspace is full (an error with the code `storage_full`) is never offered
Retry, which could only be refused again: the last one says the way on under it
(`ErrorItem.recovery` `elsewhere`, `ErrorMessage`'s `storageFull`). The `storage-full` scenario
plays it.

What can be done with a message (how it came about, copy, details) shows beside it while it is pointed at, or
reached by keyboard. A touch screen has nothing to point with, so there a tap on the message shows
it, until the message or anything else is tapped again; a tap that is for something in the
message, such as a link, is left to that. Until shown it cannot be tapped either.

Consecutive messages from one sender are drawn as a run (closer together, with smaller corners
where they meet). `MessageBubble` does that itself between sibling bubbles; the message list wraps
each row, so `ChatPane` tells the rows about their neighbours (`continuesRun`). A message that
arrives into a run settles into it as it grows in.

What is open in a row lives in `DisclosureStore`, not in the block: the list unmounts rows far off
screen.

To add or change a kind: map it in `chatItems.ts` with a test for its rule, give it a block with a
gallery entry for every state, and add it to a scenario in `chat/mock/scenarios.ts` so it can be
seen in a conversation without a backend. Scenario scripts deliver messages in the order the server
commits a step (see `chat/mock/scenario.ts`). `scripts/record-chat-fixture.ts` saves a real chat as
a test fixture.

## Page headers

A page's header is made of bubbles (`HeaderBubble`), and belongs to its page: each pane mounts its
own. A bubble pops in when it appears and out when it goes, on a copy left behind once React has
removed it. A bubble that takes the place of one of the same `name` carries on from it instead.
That is how the workspace's crumb (`WorkspaceCrumb`) stays between a workspace and its chats,
growing its title out of the icon or drawing it back in, while going to another workspace swaps
it. Render a pane's header in the commit that mounts the pane, or what it follows is gone by then.

Every new chat starts on the home page (`/`, which the sidebar's logo goes to, `NewChatPane`):
until its first message is sent it greets the user over the composer anchored at optical center
(`ChatStart`, `grid-rows-[minmax(3rem,0.55fr)_auto_minmax(0,1fr)]` inside `StartLayout`, so
shortcuts below never shift the greeting or composer vertically), and is then drawn as the
conversation it becomes, which is created by that first message.

On the bare home page (with no workspace chosen yet), below the composer in the lower track,
`StartShortcuts` shows a Chrome-like 5-column shortcut grid (`max-w-lg`, `w-1/5 max-sm:w-1/4`) in
one shared order (`starOrder` in `UserPreferences`, ordered by `orderShortcuts` and
`fillHybridShortcuts` in `workspaces/shortcutOrder.ts`). It fills up to `AUTO_SHORTCUT_SLOTS` (4
items, so 4 tiles + `+` fill one desktop row) with frecency-ranked suggestions from the User DO
(`recordVisit` / `listFrequentVisits` via `workspaces/useFrequentVisits.ts`, with `lastActive`
cold-start fallback and synced `dismissedAutoShortcuts`); suggestions step aside once 4+ custom
shortcuts are added, and dragging/reordering a suggested tile promotes it into a custom shortcut.
Tiles use borderless `bg-kumo-fill` medallions, drag to reorder, cross-zone copy to the sidebar
dock, or drag out to remove (`PinDragProvider`'s `'start'` zone), reorder by keyboard with Alt and
the arrow keys (`CardGridMotion`), have a right-click `ContextMenu` (`Open in new tab`, `Copy
link`, `Keep as shortcut` on suggestions, `Pin/Unpin to sidebar`, `Remove shortcut` / `Hide
suggestion`), and end in a subtle `+` tile (`inPlace` `DropdownMenu` + `OptionPicker` with `"Search"`
placeholder and `All`/`Workspaces`/`Apps`/`Other` filter pills) that stays in place and fades during
drag so the row never shifts.

The workspace chosen is the address's (`/?workspace=<id>`), so a new chat in a workspace is home
with it chosen: a workspace's page has a New chat button at the end of the Chats tab's controls
that goes there, as do a gadget's Chat menu and search. With a workspace chosen, `ChatStart` hides
the shortcut grid and replaces the mascot + greeting with the workspace's icon, `"Workspace"`
subtitle, and title, using `hooks/useSharedHero.ts` to FLIP-glide the workspace hero smoothly
between `/workspace/<id>` and `/?workspace=<id>` (respecting motion levels). The page also has what
one of its chats has: the workspace's crumb in its header, what is shown beside it (`?open=`), and
the workspace marked in the sidebar; the chat then takes the empty one's place in the history. The
old `/workspace/<id>/new` redirects there, for links made before.

What the composer starts with written in it, unsent, is said by the page that goes there (the
history state's `draft`) or by a link (`/?prompt=<text>`, as the old Workshop's home page took it;
`chat/promptLink.ts`, plain and tested). It is the draft from then on, kept as any is, so home
takes it out of the address and that step of the history once it is written
(`routes/-useOpeningDraft.ts`): a reload has the draft as it was left, not as it started.

The composer's + menu (`ComposerAddMenu`) has everything a draft can be given or started with, a
line each: what it is, and at its end what choosing it does ("Make a document") or, where names
clash, what tells it from another (a skill's collection, whose a template is). It opens on a short
list that stays as it is (`composerAddEntries.ts`, plain and tested): Upload, the first formats,
Automation and Agent, a handful of the services connected most, the user's own first, and then
See all skills… and See all connections…, each ending in a caret, which go on to all of that
kind in the list's place (Back at the start of the field, Escape, or Backspace in an empty
field). Under it, on the edge nearest the composer, a field finds anything by typing: all of
those, every skill, the ones chosen last first (`recentCommands` in the user's preferences, by
their keys, `prefs/recentCommands.ts`), and the templates, as search
finds things (`searchMatches`). It is as tall as what it lists, up to five rows and a half, so
a few results are a short menu. What it offers besides uploading and the skills is the chat's to say (`chat/composerOffers.tsx`,
plain and tested, read by `useComposerOffers` once the composer is pointed at or written in). A
format or a template is what the next message starts with, in any chat: a pill at the start of
the draft (below), sent as its name where the message says it is (`chat/startWithFormat.ts`), which
the agent makes from the deployment's blueprint, or for a template from the one of that title
among those it can list, in the chat it is asked in. Automation and Agent write the start of the
request in the draft (`automations/startDrafts.ts`). A service is listed once, whatever it has to
connect (`connections/connectionChoices.tsx`), and goes on to `AddConnection` at which of its
kinds, or at the form of its one. Put away, the focus is the draft's rather than the +'s
(`DropdownMenu`'s `finalFocus`): once something is chosen, unless that opened something with the
focus of its own, such as that dialog, and when it is closed from the keyboard; a pointer that
closes it without choosing stays where it clicked. A workspace's commands are kept for the visit (`useChatCommands`). On the home page, with no workspace chosen, the first
opening of the + menu, or the first connection added before the chat exists, makes the workspace the
chat will start in (`ensureWorkspace` in `routes/_app/index.tsx`, as main's
`ensureProvisionalGadget`), whose commands are then listed and which is then where it starts unless
another is chosen. Opening the page alone makes none. A connection added keeps how it was made (an
account and resource, or a model: `ConnectionSource`), and one made in another workspace than the
one the chat starts in is made again there as it is sent (`startConversation`), so the chat is given
its own.

What a draft holds besides its words is a pill each (`components/Chip`, the same bubble a sent
message draws it as) at the start of the draft, ahead of the words, in the order they were added:
the skill or command it goes with, the format or template it starts with, one of each, the one
chosen taking the place of the one it had, its connections, by their service's logo, and what the
viewer is looking at in a gadget beside it (next). They are
not among the words, as a message is sent with what it holds named apart from what it says, not
where it was written: once a message says where each was, they can be (`draftAllowed` in
`blocks/composerDraft.ts` is what keeps them at the start, and `Composer`'s `keepInWords` the
cursor after them). The cursor is in the words, never ahead of a pill or between two, and a pill
is only taken off: by Backspace at the start of the words, the last one first, or selected with
the words. The draft is written in an editor rather than a text field
(billow, `src/billow/`), in which a pill is one character, deleted, cut and undone as one. `blocks/composerDraft.ts` (plain and tested) has what a draft is and how it
is changed, `blocks/ComposerPill.tsx` its pills (`composerDraftRegistry.tsx` tells the editor of
them), and `Composer` keeps the editor, with what only a browser shows of it (where the focus and
the cursor are as it is written in, given things and sent) in `Composer.browser.test.tsx`: what changes a
draft from outside it (the + menu, a link made a connection, the format its keeper says it starts
with) goes through `change`, as a browser gives an editor the focus whenever its cursor is placed,
so the focus is handed back unless the draft is where to carry on. A link in the draft is still a
line over it while it waits on something (`ComposerConnectionLines`), as a pill has nothing to
press in it, and is a pill with the others once it is made, the link staying where it was
written, so that the message says each link where it said it, as "compare this with that" needs
to say which is which (`withPillForWords`). A link written in the draft (pasted, or typed and
ended with a space or a new line), made a connection or not, is a pill of its site where it was written: an item among the
words (`link` in the registry), which `composerDraft.ts` reads as one character wherever it counts
places in the words and as the link wherever it says what is sent, so the message is the link as
written, with a space after it where what follows would otherwise run on into it, as the pill is
drawn apart from it. A sent message draws each link in its words as the same pill (`splitLinks`). Why a draft cannot go as it is
(files or connections with a skill, which goes alone) is a line over it (`ComposerNote`). A pill
is 21px, in the middle of its line, and a person's message is drawn on 23px lines, with pills or
without, which leave room between pills on lines that follow. Pointed at, a pill has a card over it of what it names (`components/ChipTooltip`:
its name, what it is for, and what it is): in a message the chip is the card's own trigger, and in
the draft, where nothing in a pill can be pointed at, the field is asked which pill the pointer is
over (`ComposerPillTooltip`). A card says only what is known of the thing and is not on its pill,
never a sentence about pills: what a skill is for and where it is kept (in a message, from the
workspace's commands while it still offers the skill, `ChatItemHandlers.describeMention`), what
a format or a template is for (as its offer in the + menu says; a sent message does not carry
that), and what a connection holds (its service's snippet) with what kind it is or, in a message,
the site its link goes to. Where there is nothing of that, there is no card, unless the pill cut
its name short, which the card then says whole. The card of what is on the web (a link's pill, a
connection's chip with a link) is a link there itself, opening in a new tab, which stays open
while the pointer goes onto it: in the draft it waits a moment after the pointer leaves the pill
for that. What a draft holds is also said to a screen
reader as it changes, with how to take it off, as the cursor does not come across its pills. A `/` or an `@` typed at the start of a word opens the + menu too (`menuOpenerAt`; by the key
pressed, or by the one character the draft grew by where a keyboard does not say which key it
was, as a phone's does not), which has
the focus then, so what is typed next finds something in it, and once something is chosen the one
typed goes from the draft. One may be meant as what it is, though, so a menu opened that way
(`ComposerAddMenu`'s `tentative`) never takes what was being written: it gives way to the draft
at a space typed straight away, at words that find nothing in it (`composerAddGivesWay`), at a
key that only moves about what is written, and at Escape, and whatever was typed in it meanwhile
is then written in the draft after the one that opened it, as if the menu had not been there;
Backspace with nothing typed in it takes that one back. The draft has the focus again at once,
not when the menu has finished going, so nothing typed straight through is lost: "3 / 4",
"/usr/bin" and "@zoe" are written as they are. Opened by its button, the menu does none of
that. A command typed out in full after such a slash is still sent as one.

What the viewer is looking at in a gadget beside the composer (Beside the page) is offered to the
next message, so that "this" means something to the agent (`ChatMessageOptions.focus`): a line
over the draft (`ComposerFocusLine`, from `Composer`'s `viewing`, a `DraftFocus`) that says "Agent
sees" and the spot's label where the gadget's page said one, `Q3 › cell B7`, or the gadget's
title, which the pane beside the chat says already, drawn with the gadget's own icon as the pane
draws it. Its × takes it off, as a plain Backspace in an empty draft does, and it then stays off:
there is no way to have it back but another offer. It is beside the draft, not in it: nothing of
it is written, undone or kept. It is said to a screen reader with what the draft holds, as it
comes and changes, and as it is taken off, and the draft says how Backspace takes it off. Whoever has the composer offers it (`useViewing`, from
`aside/PaneFocus`, only what a message there may say: a gadget of the workspace the message goes
to, and one still to be kept only to the chat that made it), and what the line says is what is
sent (`onSend`'s `focus`). The rules are the old app's. Each offer goes once, so one taken off
stays off until the next: the gadget shown, even again, another spot, the viewer going into the
gadget's page, a sent message's focus opened. A first message that could not be sent is given back
to a new composer, which is told the offer it had turned down (`initialDraft.declinedOffer`), so
that it does not take it up again. What the spot's page said is there (`spot.context`) is sent
with it and not said on the line: it is what is on screen at the spot. A sent message says its
focus the same way, a line over its words (`SentFocus`), whose card has what the agent was told
was there, and with its gadget's icon (`focusLooksOf`). The same gadget
through another connection, as in another chat, is another version of it: what the last one's
page said of the spot is dropped (`useGadgetFocus`), and its link is copied with the spot it is
shown at (`?at=`). The same spot said again, or the gadget's page starting over where it was, is
the same offer, whose line only says what it says now. An offer goes with one message at most: a
message sent, with it or without, turns down every offer made by then (`offersUpToNow`), in
whichever composer, as a new chat's first message is sent from another; the next is likely about
the same thing, and need not say so again. The line is no reason to send by itself; it goes with
words that steer the agent; and it steps aside while the draft goes with a skill, which the
workspace refuses with one, and comes back with the skill gone. It is not kept with the draft
(above). On a narrow screen, where the gadget is over the chat, putting the gadget away keeps what
it showed on offer. The gallery's composer page has it beside a made-up gadget, and the `output`
scenario beside a real one.

A chat's notifications, read state and deletion are in its settings (`ChatOptionsTab`), for whoever
may build in the workspace: someone who can only use it has no chats of it. Its row in the
workspace's Chats tab has no menu of its own, only a dot while it has anything unread. A chat's
notifications are turned on or muted for the viewer as the old app's menu did
(`chat/ChatNotifications.ts`, plain and tested): what the workspace says of each chat comes from the
viewer's read state scoped to it (`subscribeToUnreadState()`), and a chat it says nothing of goes by
the default, which is off only in one that waits for the viewer to take part
(`notificationsRequireParticipation`). A change shows at once and is put back if refused. Deleting a
chat is asked first. One that is open says so when it is deleted (`ChatSession`'s `deleted`, whoever deleted it), and the page
goes to its workspace in its place in the history. The Chats tab's list is live (`useWorkspaceChats`
over `workspaces/WorkspaceChats.ts`, plain and tested): people's chats are read once
(`listChats({ kind: 'chats' })`, after subscribing) and kept up from `subscribeToChat()`, so a new
chat shows, a title or cost changes as it does and one someone else deletes goes; agents' runs
never come in (`isAgentRun()`). When the workspace restarts it is opened and read again a moment
later, as `AgentRunList` does, what was shown staying up meanwhile; stopping, as on a lost
connection, cancels that. The workspace page reads it once for the tab and for what it counts
as waiting there: a chat stopped on a decision, or with an action waiting (`WorkspaceAgents`'
`actionsWaiting`).

## Unread, and being told

What is unread is the account's (`notifications/UnreadSummary.ts`, plain and tested, over
`subscribeToUnreadState('summary')`): a workspace with anything unread has a dot (`UnreadDot`) in
the sidebar and on the Workspaces page, which can be narrowed to them (Unread) and has Mark all
read beside New, and each workspace's more menu marks it read. A chat's own count comes with its
notifications row (`ChatNotifications`), as a dot on its row, and its ⋯ marks it read or unread.
Only for whoever may build in the workspace: `markChatRead()` and `viewChat()` are refused to
someone who can only use it. While a chat is on screen `ChatSession.view()` holds `viewChat()`,
and each message that arrives while the tab is in view is marked read (`markRead()`); coming back
to the chat reads it, even if it was marked unread meanwhile.

The account tells an open tab in view of the viewer's tasks (`notifications/TaskNotices.ts`, plain
and tested): the island at the top says a task is done or needs their approval, with Open to its
chat, unless that chat is on screen, and is put away after a while. A tab out of view is not
subscribed, so the account pushes it to the user's devices instead: this browser's, once turned on
in the Notification settings (`notifications/browserPush.ts`, the old app's, sharing its service
worker `public/sw.js` and its subscription). Its links are the old app's
(`/workspace/<id>?chat=<n>`), which the workspace's route sends on to the chat. The workspace's
mute and each chat's setting are the backend's to apply. A workspace is muted for a while or
until it is turned back on (`blocks/muteDurations.ts` has the lengths a menu offers, the old
app's; `muteFor` in `workspaces/workspaceMute.ts`, plain and tested, counts each from now, the
end of the day being the viewer's next midnight): `useSetWorkspaceMuted()` takes one, or `false`
to unmute. A mute that ends by itself is no longer one from then (`isWorkspaceMuted`), which the
account does not say, so `WorkspacesProvider` draws what is beneath it again as the first of them
ends (`nextMuteEnd`). The settings and search mute until turned back on, and the settings say
when a mute ends by itself.

The user's workspaces come from their account as they change (`WorkspacesProvider`, over
`subscribeToWorkspaces()`, kept by `workspaces/WorkspacesFeed.ts`, plain and tested): renamed,
starred, muted, removed, or their role changed, by them or by whoever owns a workspace shared with
them. What the list does is shown at once and undone if the account refuses. Each workspace's icon
and which are starred, in their order, are the user's own, kept in their preferences and seen by no one
else. A workspace's sharing rules follow `subscribeToMetadata()` while it or one of its chats is
open (`workspaces/LiveWorkspace.ts`, plain and tested), and the open workspace tells the list only
what it doesn't keep: its data restrictions, who may invite, and its cost (`useLiveWorkspace`,
through `useUpdateWorkspace()`).

A workspace shared with the viewer may have its chats paused for them
(`WorkspaceMetadata.chatAccessRequired`, on listings only; `chatsPaused` in `workspaceList.ts`):
what the account shows of them (previews, what works or waits, unread counts, notifications)
stays as it was last sent until they open the workspace and confirm an account of their own for
each connection it names. Wherever the workspace is listed, a small pause says so
(`blocks/ChatsPausedMark`, with the words as its name and title): on its row in the sidebar, on
its pinned tile and its rail icon (in their names, `workspaceName`, and the rail's tooltip), and
on its row and card on the Workspaces page. Opening the workspace is what there is to do, which
asks for the confirmation as any open does. The service is not named: the listing gives its
vendor's id, and nothing the lists already read names vendors.

## The Workspaces page

A workspace is listed only to whoever is in it (`joinedWorkspaces`, in `workspaceList.ts`): the
server lists one an app of was shared with the viewer to use (`role === 'use'`) from the time they
open it, but they were not let into it, so the sidebar, this page and search leave it out, and the
app is in their Library. Its address shows, in the page's place beside the sidebar, that it is not
theirs (`SharedAppPane`), with the way to the app, or a menu of them, else the Library, reading
nothing of the workspace.

`/workspaces` (the sidebar's folder button) lists every workspace in the order chosen — by when they
were last active by default, grouped by when (`groupByTime`), starting in the tile grid view
(`startsAs: 'cards'`, `CardGrid`'s `tiles` mode with `rounded-3xl bg-kumo-tint` group backdrops and
regular-weight inner labels), with no forced top Starred group and no Starred filter or inline star
buttons. Adding a workspace to the start page (`workspaceStars` + `starOrder` in `UserPreferences`)
is apart from pinning it to the sidebar (the server's `pinned`), and both are toggled from the
workspace's menu or by dragging.

Tiles (`WorkspaceCard`, `LibraryCard`) and workspace Library rows (`FileListItem`) open their more
menu on right-click or touch long-press (`ContextMenu` with `WorkspaceMoreItems` /
`LibraryMoreItems`), while list rows (`WorkspaceRow`, `LibraryRow`) also reveal a subtle hover/focus
`⋯` button (`RowAction` + `LIST_ACTION`), and none opens while its title is being renamed. Neither
rows nor tiles show a sidebar pin badge. Both menus are laid out alike: for a workspace `New chat`,
`Open in new tab`, `Copy link`; `Pin to sidebar` (or `Unpin`) and `Add to start page` (or `Remove
from start page`); then for whoever may `Rename`, `Invite user…`, `Mark as read`, and `Mute`; and
after a line `Delete workspace…` (or `Remove from my list…`). Pinned from a menu, it comes first
among the tiles (`leavePinOrder`, `useSidebarPinning` for an output).

Over the list on desktop are two rows of controls: Row 1 pairs a full-width `SearchField` with the
segmented `ViewModeToggle` (Grid/List) and primary `+ New` button (plus `Mark all read` while
unread); Row 2 pairs borderless `Tabs` (`All`, `Unread`, `Mine`, `Shared with me`) with the labeled
`ListToolbar` Sort control (`inline`, `labeled`). Date-related tile groups (`Last active`, `Date
created`) keep their group labels screen-reader-only (`labelHidden`). On narrow screens the controls
move to the compact bottom `ListToolbar`.
`workspaces/workspaceList.ts` says how it can be ordered (last active, date created, name),
narrowed (unread, whose it is) and searched. A workspace shared with the viewer whose chats are
paused for them has a small pause on its row and its tile (`ChatsPausedMark`, see Unread, and being
told).

The groups are drawn by `GroupedList`: one flat list of rows, so a row that changes group is the
same row and keeps its focus, with each group's padding and the gap before it as margins. Its
motion (`groupedListMotion.ts`) lays the rows out again as they move and draws the surface under
them, both from pure, tested functions. `groupedPlan.ts` says what a change does: rows that keep
their order stay where they are, and the room between two opens or closes as the groups fold
differently, so groups split and merge around them with their corners rounding and squaring. A
row that moves past others into another group (starred, unstarred) does not travel: it shrinks
out of its old group, as a copy left there, and grows into its new one. A row reordered within its
group slides over a surface that stays still. `groupedLayout.ts` draws the surface: rows whose
padding meets share one rounded run, so groups never notch where they meet.

## The Library page

`/library` (the sidebar's Library button) lists everything the user's workspaces, and those shared
with them, have made (`useLibrary`), in the order chosen, starting in grid view
(`startsAs: 'cards'`: compact `AppPinIcon` tiles via `CardGrid`'s `tiles` mode for custom `Apps`,
and larger 16:10 `TemplatePreview` cards via `CardGrid`'s `large` mode for formatted `Outputs`) or
as rows (`LibraryRow`, with type, workspace, owner, and activity). `library/libraryList.ts` (plain, tested) says how it can be ordered (last active,
which is its workspace's; date created; name; type, each type a group of its own however few it
has), narrowed (whose it is, and its type and its workspace, each a menu of its own) and searched.

On desktop it shares the Workspaces page's two-row directory layout: Row 1 pairs a full-width
`SearchField` (shared across tabs) with the segmented `ViewModeToggle`
(Grid/List, shown on populated Apps and Outputs tabs; fades out while `SearchField` grows over it on Automations or empty tabs) and the `New` menu (which offers
App, formats, Automation, and From a blueprint); Row 2 pairs three fixed borderless `Tabs`
(`?tab=`, kept in place in the history, with no `All` tab: `Apps` for custom gadgets with
`output === undefined`, `Outputs` for declared formats like Documents/Spreadsheets/Presentations
with `output !== undefined`, and `Automations`) with the active tab's labeled `ListToolbar` Filter
and Sort controls (`inline`, `labeled`). Date-related tile and list groups (`Last active`, `Date
created`) keep their labels screen-reader-only (`labelHidden`), while preview-card date groups on
`Outputs`, status (`Needs you`), `Name`, and `Type` headings stay visible. On `Outputs`, Filter and Sort expose `Type`
whenever 2+ formats exist; `Apps` omits `Type`. Typing into the top `SearchField` narrows the
active tab alongside its Filter, Sort, and View controls (with `CardGrid` motion paused while
searching), displays live match count badges on all three tabs (`Tabs`' `badge`), preserves the query across tab switches, and offers one-click jumps to other
matching tabs when the current tab has zero matches. On a narrow screen the controls move to the
compact bottom `ListToolbar` and `New` stays in the header beside `Explore`. `Automations` reads
the account's live cross-workspace feed (`useAllAutomations` over `subscribeToWorkspaceHooks()`)
without opening any workspace. Old `/automations` (and `/automations?q=`) links redirect to
`/library?tab=automations`. On artifact tabs what waits on the user (the "N waiting" on rows and
the corner dot on tiles) comes first under
Needs you, most waiting first (`library/libraryRecent.ts`'s `needingYou`), then everything else in
the order chosen, the latest active first until another is. `LibraryPane` reads what the page shows
and `LibraryView` draws it from plain props, which is what the gallery renders over fake data.

Each row and tile has a more menu (`LibraryMoreItems`), opened by right-clicking or long-pressing
(and via the hover/focus `⋯` button on rows): `Open in new tab`, `Copy link`; `Pin to sidebar` and
`Add to start page`; then for whoever builds in its workspace (`library/libraryEdits.ts`'s
`mayChange`, plain and tested: the workspace list's role where it is listed, else the role the
library kept, which a shared one must say) `Rename`, typed where the title is (`EditableTitle`'s
`autoFocus`), `Invite user…` (`ShareWorkspaceDialog` for the gadget, as the pane's), `Gadget
settings`, `Create blueprint…`, and `Delete…`, asked first (`DeleteGadgetDialog`). Docs and sheets
are gadgets too, and have the same.
A rename and a deletion go through the gadget (`gadgets/gadgetChanges.ts`: `getGadget()` pipelined
on `openWorkspace()`, both let go of after) and show at once, over the library as it was read
(`libraryEdits`): a renamed one under its new title while it still reads as the old, put back if it
was refused, and a deleted one gone, with its star. The gadget pane renames and deletes from its
settings page (see A gadget's settings), only for whoever may. The scripted chats' fake workspace
renames and deletes its gadget, for trying the pane without a backend.

The header ends in Explore blueprints (Explore, on a narrow screen) and New, whose menu ends in the templates too. The templates
(`/library/templates`, `TemplateStoreView`) are what the backend calls blueprints, and the UI says
blueprint wherever it names one while the code keeps saying template, the way a store
lists apps, with Create blueprint at the header's end (`CreateTemplateMenu`: whatever the user may
change, `templatable`, under a field to find one by; choosing one goes on as Create blueprint…
does), and before it Upload, which takes a `.gadget` file in as a template of the user's own
(`importBlueprint()`, `TemplateStore.upload()`) and goes to its page by the id it was given,
whether or not the list has it yet, unless the Templates page was left meanwhile, which whoever
went on to something else is not taken from; on a narrow screen it is its
icon alone and Create blueprint says Create. A template is made from any gadget but a worktree, as the old app's Publish as blueprint…
was, and making one is publishing it: `GadgetClient.createBlueprint()` stores and propagates it in
one step, so there is no draft, and "publish" is not said anywhere. A gadget has one from its
Share menu (Create blueprint, under Invite user), its settings, and its row's More menu, Create
template… (`CreateTemplate` over `CreateTemplateDialog`): a title and what it is for. There is one
template to an app: a gadget that has made one opens the dialog at it instead (account feed for
the owner, `Overseer.listBlueprints()` on demand for other builders), with Release update, which
releases what the gadget has kept since as its next version (`updateBlueprint` with `updateCode`),
or Update connections where only its bindings changed (`updateBindings`, the same version),
and no way to make another. Only the gadget's own templates count (each names its `gadgetId`; an
owner's not yet backfilled one counts once the workspace is next opened). The form also takes a picture
(`TemplateScreenshotField`; `library/templateScreenshot.ts` crops the image chosen to 16 by 9 and
compresses it, as the old app did) and what the template says of each connection it carries
(`TemplateConnectionFields`: a name, a note for whoever uses it, and whether its creator's own is
suggested to start with). The connections are read once the form shows (`TemplateStore.connections()`:
`listBindings()` less what a template leaves out, `inTemplates`, each with its
`getBlueprintAnnotation()`), and only what was changed is kept (`changedNotes`,
`setBlueprintAnnotation()`), before the template is made. A note is kept under its connection's
name, which may be bound to something else by then, so each goes with the connection the form
showed (`target`) and the bindings are read again just before: one that has changed keeps nothing
and says to open the form again (`staleNote`), as suggesting it would offer what its writer never
chose to. A template whose last change stopped
part-way is `unfinished` (the workspace's `dirty`, which the owner's account does not say, so
`useMadeTemplates` reads `listBlueprints()` for the owner too, `withUnfinished`): the dialog and
the gadget's settings say so, with Publish again (`retryBlueprintPublish()`, `unfinishedWords`) in
place of releasing. The workspace sends the change again without its picture, which it does not
keep, so the store holds the picture of a template's last change that stopped and sends it after
(`TemplateStore.retry`), for as long as the page is open; one that cannot be sent then says to add
it again from Edit details. It is that change's alone: any later change to the template takes its
place or does away with it, and the picture of a creation that stopped waits for the one template
of its gadget that the workspace then lists as stopped, or for none where nothing was made. The workspace marks a delete that stopped part-way the same way, and sending
that again would publish what was being deleted, so the button says what it does, and a delete
that stopped here is `unfinished: 'delete'` (`useTemplateOwner`), finished by deleting it again.
A creation that stops part-way goes to it, under why, rather than offering a second. Only the
workspace knows of one that stopped before it reached the account, so that a gadget has none is
only said once its workspace has answered the last asking (`madeStateOf`; `useMadeTemplates` asks
afresh at each look and after each change): until then the dialog is still checking, and where
the check failed it has Try again and makes none. And a banner of the organization's
own over everything else (`PromoCarousel`, in the workspace colours, moving on by itself while it
is not pointed at or focused, and not with reduced motion): a tab each (`?tab=`) for its front (Discover: the latest created two
to a line, then some of each kind they make, each a `Shelf` with the way to the rest), for all of
them, and for each kind, then a search and the filters (`library/templateList.ts`, plain and
tested: starred, needing nothing connected, and the services they work with). A search or a
filter lists what it leaves in place of the front. Its entries are `TemplateListing`s, which have
no button of their own: a template is used from its page. Each ends in who it is by (their
picture, or the organization's mark) and the services it needs connected as a stack of their
logos (`TemplateByline`, `ServiceStack`).

A template's own page (`/library/templates/<id>`, `TemplatePageView`), its header a back arrow to the
templates (the one the templates' page has back to the Library, staying put) and its title, is laid out as a store's
page for an app: what it makes on a tile beside its title, Use blueprint and its star, what there
is to know at a glance (`FactStrip`), a picture of what it makes (`TemplatePreview`, sketched by
kind from Kumo's tokens until its creator gives a screenshot), what it is for, the services it
needs connected in place of an app's privacy (`ConnectionNeeds`), the facts at length, and others
of its kind. A template the user made, from a workspace that is still there (`Template.source`), ends
in Your template, the same rows as its gadget's settings have, and goes back to the templates once
deleted. A section's title is a group of settings' (`text-lg`). After its star is a more menu
(`TemplateMoreMenu`): Download, which saves it as a `.gadget` file another Workshop can upload
(`PublicApi.downloadBlueprint()`, `useTemplateDownload`; the signed-out page has it too), and, for a
deployment admin and nobody else, Feature for everyone or Stop featuring (`useTemplateFeaturing`
over `TemplateFeaturing`, plain and tested, with an admin capability of its own for the visit),
offered only where `isBlueprintFeatured()` says it can be; the templates are read again once it is
changed, as the featured are the organization's own. A template of the user's with no workspace
to change it from (`templateHold`: one whose workspace is gone, which the page says, or one they
uploaded) has Delete alone, which takes it out of their account (`deleteOrphanedBlueprint()`).
Starring someone else's saves it to the user's library (`setBlueprintPinned()` does), where it
stays once unstarred, so the more menu of one they saved (`Template.saved`, and not one the
organization features, which is listed either way) ends in Remove from library
(`TemplateStore.unsave` over `removeBlueprintFromLibrary()`), which asks nothing, as it deletes
nothing and its link stars it again, and goes back to the templates.

The templates are the deployment's featured blueprints (`listFeaturedBlueprints()`), which are the
organization's own, then the user's saved and uploaded ones (`listLibraryBlueprints()`), then those
they created (`subscribeToOwnBlueprints()`, whole and live from their account, which says as each is created, released, edited or deleted and as its gadget keeps changes), once each
(`templatesOf`, plain and tested), held by `TemplateStore` so that the store and a template's page
show the same; it is the signed-in user's, and starts over when another account signs in on the
same page, keeping what was read only across a reconnect as the same user. A template's services
are named as the deployment's vendors name them, and are the connections setup asks for
(`templateNeeds` from `setupNeedsOf`), those only its agents are given too. Its stars are
the backend's `pinned` (`setBlueprintPinned()`, which saves one to the library first), shown at once
and put back if refused. Every ranking of them is the latest created first: the banner's, the
organization's own first; the front's and each kind's; and a template's page's others of its kind.
A template whose link was shared, which is not listed, is read on its own (`getBlueprint()`). Use
template (`UseTemplate`, `UseTemplateDialog`) sets up each binding with the user's own (a
connection in its service's form, `ConnectResource`; a model, starting as its creator suggested,
`library/templateSetup.ts`), then makes it in a new workspace named after it
(`newWorkspaceFromBlueprint()`) and shows what it made.
Making one in a workspace the user has is for the backend to offer. Keep `/blueprint/<id>` public
for share links: it is a route of its own outside `_app` (`routes/blueprint.$templateId.tsx`), which
shows whoever is signed out the template's page, read through the public `getBlueprint()`, and
sends Use blueprint, its star and the way back to the template's page in the app, which signs them
in first; whoever is signed in (a kept token, or Cloudflare Access) goes there straight away. Do
not call starring one "Add to library", which lists outputs.

The types are what the old Outputs page had: apps (an output made as no format), then the formats
the deployment offers (`listOutputFormats()`, `useOutputFormats`), in its order and whether or not
anything has been made as one, then whatever else is in the library, such as a format no longer
offered.

The library (everything the user's workspaces have made) comes from one live subscription,
`OutputsFeedProvider` (`subscribeToOutputs()`, kept by `library/OutputsFeed.ts`, plain and tested);
read it with `useLibrary()`, and never call `listOutputs()` from the app. Stars and their order
are the user's own, kept in their preferences (`starredOutputs`), with the rules in
`library/libraryStars.ts` (`keepStars`): shown at once, and given way to if refused, as any
preference is. A star for an output that is not listed is kept: it may only not
have been read yet, as while the index catches up; past the bound the last star goes.

Its New button is a menu of the formats that can be started by asking for one (not those whose
blueprint has something to set up first), and a plain button until there are any. Choosing one goes
to the home page with `?format=<id>`, whose composer then starts with the format
(a pill at the start of the draft), and can be sent with no words. The
first message names the format ahead of what was written and says where the name is
(`chat/startWithFormat.ts`), which is what the old composer's Start with menu sent: the agent
reads the name and makes one from the deployment's blueprint, and the feed draws it as a chip.

## The Connections page

`/connections` (the sidebar's Connections button) lists the services the app can use on the
user's behalf, the way a store lists apps (`useConnections`): one entry for each account
connected, and one for each service on offer that could be connected, which is every one but those
added as they are that have their one account: a service that is signed in to takes another
account, so it is offered beside the accounts it has. It is the old app's Gatekeepers page,
without a service's own page.

`connections/connectionList.ts` (plain, tested) says what is listed and how. It has the one order,
so no control to choose it by: what needs attention first (an account whose sign-in ran out), then
the accounts connected, then what could be connected (Available), each a group of its own however
few it has. Services have no categories: a service says nothing of any itself, and the Workshop
names none, so they would have to be the gatekeeper's to say (`VendorDescription`) before they
could be listed by. The filters are where a connection stands. The search finds one by its
service's name, what that says of itself, what it gives access to, and whose account it is.

It starts as cards (`startsAs`), two to a line (`CardGrid`'s `wide`), each laid out along its line
(`ConnectionCard`): the logo, the name over what the service is for, and at the end a mark of
what the card does, with the logo and that staying at the top as what is said grows down. A
connected account has a dot on its logo (`ConnectionStatus`): green (`--color-live`) while it can
be used, red once it has to be signed in to again. Under its name is whose account it is instead
of what the service is for, which whoever connected it knows, unless that is only the service's
name again, as it is for one added as it is.

All of the card or the row is a button. That of a service that could be connected has a plus at
its end, and opens `ConnectDialog` (a `Dialog`): what the service is for
and what it gives access to, with a switch for each kind that is given on its own, all on to start
with, and the way on to the service to sign in, or to add it where there is nothing to sign in to.
What it gives access to is one surface, no taller than a few of its lines and scrolled within,
by a scrollbar that is always there to say so (`.scrollbar-shown` in `styles.css`, which only
WebKit and Chromium can draw). Anything said at length, of the service or of one of those, is cut
short with "more" right after it (`ClampedText`): by how many characters it has
(`clampText.ts`, plain and tested), not by how many lines it takes, so that nothing is measured.
The dialog stays until the service's window is open, with why under it when it could not be, and
`ConnectionsPane` puts it away then.

That of a connected account has a chevron at its end, and opens `ManageConnectionDialog`, which
is laid out as the other is (`ServiceDialogHeader`, `ServiceDialogBody`): whose account it is, in
an outline, over what it has access to, where a kind it does not have is switched on and given by
going on to the service; what it has is only taken back by disconnecting, which its switch, which
cannot be changed, says when pointed at. At its foot are Disconnect, which is
asked for twice (as is the sign-out button at the end of the account's outline, which asks the
same) by a `ConfirmMenu`: the question grows out of the button in place, as a menu does
(`DropdownMenu`'s `raised`, with a faint shadow, as it covers a surface like its own), with
Cancel beside the button that does it, and Tab going between the two, which in a menu would close it. Ask that way for anything else that cannot be taken back. Then come the way to add another account, and Done. An account that has to be signed in to
again says so first, in a `Banner` with Reconnect in it, which is the one place it is signed in to
again from: its card or row only has a badge before the chevron. What was asked for
in either dialog and could not be done is said in a `Banner` over its buttons. A dialog is given
the connection as it is listed now, so that what an account is given shows while it is up.

Which one of a service's resources is chosen in the service's own form, a gatekeeper's resource
configurator, in `SetUpConnectionDialog` (a `Dialog` that is `wide`): `ResourceConfiguratorFrame`,
a frame sandboxed with no origin. It is fixed to the window over the room kept for it and cut to
what scrolls it (`connections/framePlacement.ts`, plain and tested), so that a menu in the form
draws past the dialog as a select's would rather than being cut off, or scrolled to. So nothing it
is in may be transformed while it shows: `Dialog` is centred by its margins, not translated. It
never scrolls within itself, says it is opening until its form is drawn, which is kept out of sight
until then in about the room a form takes, and its room then takes the form's height at once, as
the dialog glides to it. The form's fields line up with the dialog's own.

A dialog's height glides to what it holds as that changes (`components/surfaceGlide.ts`, its step
plain and tested): a burst of changes is one glide to the latest, taken over from where the last
had got to, on the clock its pages keep, and at once with reduced motion. While it glides the
surface is given its height, so the part that scrolls is shorter until it is tall enough and the
foot stays at the surface's: give that part `grow` too, so that it is the part that gives up or
takes up room. What is still coming keeps about the room it will take (`SetUpConnectionDialog`'s
accounts, a configurator's form), so that the dialog does not shrink to a line on its way to it.

A dialog that goes on to another, such as adding a connection (`AddConnection`: what kind, then
the service's form, and Back), is one `Dialog` with pages (`page`, a key and how deep it is) rather
than one put away for another, which would flicker the backdrop and fade one surface over the
other. The surface stays and takes the new page's width about its middle, and glides to its
height, while the leaving page fades as it slides a little toward where it goes, the new
one comes from the other side a moment behind it, on one clock that eases out with no overshoot
(`components/dialogPageMotion.ts`, plain and tested), and only fades with reduced motion. Nothing is
transformed, so a configurator's frame goes along, cut to the surface. A `Dialog` within a page is
that page (`AddConnectionDialog`, `SetUpConnectionDialog` unchanged), and its `onOpenChange` puts
the whole away. Focus goes into the new page. Use pages for the next dialog that goes on to another.

Added to a gadget from its settings (see A gadget's settings), `AddConnection` lists what the
gadget's workspace already has first (In this workspace), each given as it is:
`connections/workspaceConnections.ts` (plain and tested, read by `useWorkspaceConnections` each
time it opens) takes every service's resource and the admin connection from
`listObserverRequirements('workspace')` and the agents from `listAgentSpawners()`. It leaves out
what the deployment provides to every chat, and models, which nothing lists: a model's connection
is made anew for whatever is given it.

Besides the services' kinds, a model and an agent (see Agents), `AddConnection` offers the
deployment's built-in admin connection (`AdminConnectionDialog`, `newAdminGatekeeper()`), which
says before it is added that only deployment admins can open the workspace while it has it. A new
chat that starts in another workspace than the one its connections were added in makes each again
there, but not this one, nor an agent that was given connections (`startConversation`'s
`cannotFollow`): the message stops, before anything is made there, and says to add it again in
that workspace, where what adding it does is said. It
is offered as the old app offered it (`useOffersAdminConnection`, over `mayOfferAdminConnection`,
plain and tested): to a deployment admin (`amIAdmin()`), in a workspace of their own (the
workspace list's `owner`), while the deployment has it on (`ServerConfig.adminConnectionEnabled`,
read again each time it is wanted); the + menu lists it among the services too
(`addableServices`' `admin`), and the server checks again. A gadget whose workspace has one
already is offered that one, not another.

`Banner` is the app's own, drawn from Kumo's colours: a rounded surface in the colour of what went
wrong, with its icon and its action on the title's line, the action a button of the app's shape
a shade deeper than the banner. A surface in a dialog, the banner or a list, is a step less round than
the dialog (`--surface-radius`, which `Dialog` sets). `Button`'s `danger`
is `secondary` in that colour, for what cannot be taken back. Switches are the app's own
`Switch`, fully round as the buttons are, in Kumo's blue with a thumb that is white in either
theme: Kumo's is a squircle whose thumb cannot be reshaped from outside. Use it for any new one.

Search has an entry for each connection as this page lists them
(`connections/connectionEntries.tsx`, plain and tested), from the list the sidebar has already
read: "Connections › Google", the accounts first, then the services not yet connected, each saying
at its end Connected, Needs sign-in or Not connected, and doing the one thing in one step. A
service with an account is listed as that account (the accounts of one service are told apart by
whose they are), since its dialog is also where another is added. Each is found by the service's
name, what it is for, whose the account is and the word for what choosing it does ("manage" on an
account, "add" on a service), so "manage" lists what is connected and "add google" finds Google
only while it is not. Choosing one goes to `/connections?open=<connection key>`, which shows that
connection's dialog (Manage for an account, Connect for a service) once the list is complete
(`useConnections`' `complete`, as what is added as it is comes in a request of its own) and forgets
the address, in place. Nothing is connected or changed from search itself, as what is given access
to is chosen in the dialog.

A service is signed in to in a window of its own (`connections/connectHandoff.ts`, plain and
tested, ported from the old app without the native app's path; see `docs/connect-handoff.md`). The
window is opened empty, disowned and given the flow's nonce before it is sent to the service, and
ends on `/connect/handoff` (`ConnectHandoffPane`, outside the app's frame), which redeems its
ticket with the nonce over its own session. Redeeming is what connects the account, which then
shows on the page through `subscribeConnectedAccounts()`. The flow ends on the deployment's public
address, so in development it only finishes when that is this app's.

## The Settings page

`/settings` (Settings in the menu the user's own button in the sidebar opens, which also has Sign
out, done at once) is one route, with `?section=` naming the part
that is showing (`settings/settingsSections.ts` has them, in order, with their names and icons).
The user's own parts are one list with no heading over it (`SETTINGS_GROUP`: Profile, Preferences,
Notifications, Models, Usage & billing, then the apps of the user's tools, see Gatekeeper apps).
The deployment's own settings are not among them: they are its admin area (see The admin area).
Main's AI models page, `/providers`, is the Models part (`/settings?section=models`), both ways
(`routes/-legacy.ts`, `rpc/classicRoute.ts`).
Where there is room for a sidebar, the parts are listed there in place of the app's own
(`SettingsSidebar`, which `_app.tsx` swaps in for as long as the page is a settings one), and
choosing one replaces the address, so that going back leaves the settings rather than going
through their parts. On a narrow screen the list of the parts is the page (`SettingsMenu`), and a
part is gone into from it. The settings' own sidebar leaves them again: back to where they were
opened from (`settingsOpenedHere`), past any report or narrowed Audit log opened in them
(`settingsSteps`), or home. A report's way back to its list, and a part's way back to the list
of the parts, likewise go back, and a part chosen in place first goes back to where the settings
started (`-settingsSteps.ts`).

A part is a file in `settings/` (`ProfileSettings`, `ModelSettings`, …) made of the same blocks:

- `SettingsGroup` is settings that belong together under a title, on one surface (`SettingsCard`)
  or, `plain`, on the few it gives itself. A group's title is said once in all of the settings:
  do not give two groups the same one. A description under the title is for a group whose rows
  are not settings, such as a list.
- `SettingRow` is one setting: what it is, and what it is set by, in a column of one width down
  the group. `SettingField` and `SettingPresets` are rows that are a line of text, kept on Enter or
  on leaving the field (`useEditedField`).
- Only what works is shown. A setting the backend cannot keep yet has no row, placeholder or
  "Coming soon": add it once it is there, to the part it belongs to.
- A `ghost` button does not show being pointed at on a `SettingsCard`, which is the colour it
  turns: give a text one `ON_SETTINGS_CARD` and an icon alone `LIST_ACTION`. A row's buttons that
  show only while it is pointed at are in `CardAction`, which keeps their room, so that nothing
  beside them moves.

### Settings from search

⌘K (`routes/-AppSearch.tsx`, over the `SearchDialog` block) is a control panel as well as a way to
go to places: the settings that are there can be changed from it. A setting that is a switch, a
choice or a line of text is defined once (`settings/settingDefinition.ts`: its title, description,
part of the page, current value and `set`), by a hook or a plain function in `settings/`
(`usePreferenceSettings`, `useProfileSettings`, `modelChoiceSettings`). The page draws its own row
for it (`SettingDefinitionRow`, or `SettingField` for text) and search its own entry
(`settings/search/settingEntry.tsx`), so the two cannot differ. Anything that is not one of those three kinds (a form, a dialog, a list, an
action) is an entry of its own in `settings/search/`, or a way into its part of the page
(`sectionEntries`). Search changes nothing of the deployment's, which is everyone's and audited;
for an admin it has a way to each part of the admin area (`adminSectionEntries`). One that is refused says why under the field. An on/off setting shows as a
switch at the end of its row (`SearchEntry.on`, drawn by `components/SwitchIndicator`, which shares
its look with `Switch` through `switchStyle.ts`), which choosing the row flips; the switch has
nothing to press of its own, as a listbox option holds no control, and the state is said in words to
whatever reads it.

Nothing is read from the server for search until it is opened (`useModelSettings(enabled)`,
`useUsage(enabled)`, and the library below), and what was read is kept while it is shut. A choice
whose options are still being read (`ChoiceSetting.unavailable`: the models) is listed all the
same, so the default model is there from the first frame with its value filled in a moment later,
and says so if it is chosen before then. What is typed carries on into a page it still narrows
(`carriedInto`: found by "dark", the theme goes on to Dark alone), and starts over where it would
leave nothing.

Before anything is typed it offers, in this order, with no heading over the first: a new chat, and
what else is done where the user is (`routes/-appSearchSuggestions.ts`, plain and tested); three
recent workspaces; Workspaces and Library, which the sidebar also has (Automations is found by
typing and jumps to its Library tab); and a few
settings reached for under one Settings heading: the default model, the theme, the animations, and
the way to Settings itself. The first is a new chat of its own, which starts a workspace, and is not
offered on the page that starts one (home, in a workspace or not). In a workspace's chat it is a
new chat in that workspace with the default model, and on the workspace's page a new chat in it and
inviting people (`workspaces/workspaceActionEntries.tsx`, plain and tested, each saying the
workspace at its end): the model leaves the settings for the chat, and each only where the viewer
may (`shareStanding`). Inviting asks the page for its own dialog (`?invite`, which
`WorkspacePane` answers once the workspace is listed and the address then forgets), as the
Connections page is asked for a dialog (`?open`). The settings come from
`useSettingsSearchEntries`' `suggested`, built from the same definitions, and are listed under that
one heading in place of their part of the settings, the Settings page with them though it is found
under Go to. The other pages are found by typing. The results scroll within a height of their own
(`SearchDialog`: 30rem, or 60% of the window if less), the marked row kept in sight by the arrow
keys.

Everything the user has made is found by typing, under Library (`library/libraryEntries.tsx`, plain
and tested): one entry for each output of every workspace, with its workspace at its end, found by
its title and its kind, opening its own page. None is offered before anything is typed. It is the
app's one library feed (`useLibrary()`), so a search before it has first been read that finds
nothing says "Looking…" (`SearchDialog`'s `reading`).

Something new is started as one of the deployment's formats, and a template found by its name, by
typing too (`library/templateSearchEntries.tsx`, plain and tested), as the old app's palette did.
Each format is an entry under New ("New document", found by its name or "new";
`useOutputFormats(open)`), which starts a new chat with the format chosen (`/?format=<id>`, as the
Library's New menu does; on the page that starts a chat, in place, so the draft and the workspace
chosen stay), or, where its blueprint has something to set up first, goes to its template's page,
saying so. Each template the Templates page lists (`useTemplates(open)`, the one store) is an
entry under Templates, with who it is by at its end, found by its name and what it makes, going
to its own page. None is offered before anything is typed.

Where the user is only adds to what is found everywhere and never takes anything away: what a chat
or a workspace's page adds is found by typing too, and comes first among equals, so that what is
searched for is there on any page. The default model answers each message sent, in a new chat and in
one already open (`sendChatMessage` takes it with every message), so choosing another from search
tells the open page (`chat/preferredModelChanges.ts`, which `useDefaultModel` listens to) rather than
leaving it to the next page.

The `add-workshop-setting` skill is the checklist for adding one.

There is no Approvals part: nothing the user sets for every workspace is kept yet. What a
workspace approves without asking is listed in its own Settings tab, for whoever builds in it
(`workspaces/WorkspaceStandingApprovals`, over `useStandingApprovals`, drawn by
`blocks/StandingApprovals`), each with Stop, which makes it ask again: the one lasting way to take
back an Always approve given from a chat or a gadget. A rule is used only for what a chat in
Review mode does, where the action may go without a person (`Overseer.setAutoApprovedActionKind()`).
A chat in Auto mode goes by what is auto-approvable, and what a gadget does outside a chat goes
by the backend's rules for staged actions, which apply most as they are submitted and hold some
for a person, as those of a gadget used by someone it was only shared with to use: a rule
changes neither. The list and
the question say what a rule covers and that it changes nothing for those, without saying what
they do, so that Stop is not read as making them ask. Across from its title is the way to approve
a kind ahead of any request: a menu of what the workspace's connections offer and it does not
approve yet (`approvalOffers`, plain and tested), under the connection each is on, which asks
before the rule is set, as it lets a whole kind of action through from then on. A workspace that
has read restricted data applies no rule, so it offers none and says why; what was approved
before can still be stopped. The gallery has it on its Settings page, and a scripted chat's
workspace page over the mock's rules (`gadget-asks` has a kind to approve).

Which Cloudflare account to bill is asked wherever the user is (`settings/BillingAccountPrompt`,
mounted once in `_app`, drawn by `BillingAccountDialog`), as the old app's `AccountSelectionModal`
does: on a deployment that limits usage (`ServerConfig.cloudflareLimitsEnabled`), for as long as
their connection has several accounts and none is chosen (`accountsToChoose`, in
`settings/billingPrompt.ts`, plain and tested). Choosing one is the only way past it: Escape and
a click beside it do nothing, and only with no account to choose from can it be put away, until
the usage is read again, or the accounts read again. It comes up by itself, over whatever was
being typed, so an account is picked and then said to be the one (Bill this account), none
picked to begin with, rather than billed by one press. The out-of-credits dialog asks the same as a
step of its own, so the prompt waits while that is open (`holdBillingPrompt`). Each thing that
shows the usage reads its own (`useUsage`), and `refresh` tells them all (`usageChanged`), so an
account chosen in one is chosen in the settings, search and the prompt alike.

The user's own models are added, edited and duplicated in `settings/ModelDialog` (Edit and
Duplicate from a row's more menu, Remove beside it), its rules plain and tested in
`settings/modelForm.ts`: what is asked for follows the provider, and nothing of keys with AI
Gateway. A saved key or header is never had by the client: it reads as Saved, is sent as `null`
to keep it only while the provider and address are unchanged, and a duplicate copies the
original's (`copySecretsFrom`). Where the admin turned the user's models off, a line says so in
place of Add model. A decision model, which judges rather than chats (`decides`, by the shared
`modelKind`), is added there too: offered after the provider's models that chat, saying
"· decides", or typed in, with a line under it saying what it is. Those the user has
(`listModels('decision')`, read with the rest by `useModelSettings`) are listed after the ones
that chat, each with Decides, and are edited, duplicated and removed the same way; none is
offered as the default or the quick model, which only a model that chats can be.

### Thinking

Preferences' Thinking, under Chat (`prefs/thinkingDisplay.ts`, kept on this device and read by
`useThinkingDisplay`; defined once in `usePreferenceSettings`, so ⌘K sets it too, and set as well from
the composer's model menu, below), is how a chat shows what the assistant is doing: Hidden, Collapsed or
Expanded. What was kept as on or off before is read as Expanded or Collapsed. Collapsed or Expanded,
the steps are shown while the assistant works, and how a reply came about is shown above each reply:
Collapsed, each step ("Thought", a tool it ran) is one line to open, and Expanded, each is open. Putting
them away in a chat (the status, the mascot or the heading while it works, a reply's brain button after)
is that chat's or that reply's alone (`ChatPane`, `ChatItemView`), and never changes the setting; the
setting changed since wins for what is happening. Hidden, there is only the status while it works, and a
reply's words, until the status or the reply's brain button is clicked, which open them as Collapsed has
them.
Developer mode sets it to Expanded once, when it is switched on (`writeDevMode`).

### The composer's menu

Every composer, a new chat's and a chat's, has before its send button the chat's settings
(`ComposerMenu`): a sliders button, named only where the chat is not in Review ("Auto"), as that is
what the agent may then do without asking. It opens a menu of three submenus, each saying what it is
set to, and none with icons: Changes, how the chat keeps its changes (`ChatMode`); Model, the models
to choose from (a field narrows them once there are nine or more), once the user's models are read;
and Thinking, its three options. Changes is Review (the agent asks before changing gadgets or acting
for you) or Auto (it goes ahead, asking only where the organization requires it, which `autoApprovable` says), for
this chat alone (`setChatMode`, shown at once and put back with why where it is refused); Fork,
which also holds what the user does in a gadget opened in the chat, is offered in developer mode
alone, and listed for a chat already in it. A new chat starts in Review unless Auto is picked before
it is sent (`startConversation`'s `mode`), and the menu holds the one sent with while the first
message is on its way (`ComposerMode.onChange`, left out). A workspace that has read sensitive data permits no
Auto: the server delivers such a chat as Review, the menu has Auto off with why, and a new chat
asked for in Auto starts in Review there. Choosing a model is choosing it in the settings
(`setPreferred`, which tells `useDefaultModel`), so it is the model for every chat from the next
message, and this is the one place it is chosen; choosing how thinking is shown is the Thinking
setting.

### Developer mode

Preferences' Developer mode, under Advanced (`prefs/devMode.ts`, kept on this device and read by `useDevMode`; defined
once in `usePreferenceSettings`, so ⌘K flips it too) shows what is for those who build on the app,
and nothing else changes while it is off. A chat has, under its composer, `ChatStatusLine`
(`ComposerStatusLine` block), without the model, which is chosen in the composer's menu: what the context holds with its share of the budget in brackets (`83.3K (42%)`), and what the chat has cost, in short figures with
the exact ones in a tooltip. The usage is the chat's metadata (`ChatSnapshot.usage`: `totalTokens`
and `contextBudget`, `totalCost`, the cache counts). The share is the server's: `totalTokens` is the
last step's tokens, and `contextBudget` the prompt budget the agent compacts against on the model
that step ran on, and that model, named in the tooltip with the share it compacts at
(`COMPACTION_TRIGGER_RATIO`); both are absent, and nothing is shown, before a step has measured
them and after a compaction. A model of the user's own
can be held to a smaller window there as in the settings (`useModelConfig`, `contextWindow.ts`,
plain and tested), which applies to every chat on the model from its next step; a deployment's
model has no window to change. A workspace's page shows its total cost in
the header (`LiveWorkspaceFields.totalCost` keeps it live), the chat list has each chat's cost and
a Cost order, and a message's details say how long a reply took (`AssistantItem.workedFor`, from
the message before it), its more menu copies the message's ID and raw JSON, and the chat's, the
workspace's and the gadget's settings pages list their IDs (`DeveloperIds`), each copied by pressing it. Per-message tokens and cost are not on the
wire (the server keeps the step's usage only in the chat's totals), so they are not shown. Turning it
on also sets Thinking to Expanded (`prefs/thinkingDisplay.ts`), which a chat's own click puts away for that
chat alone, as it is for anyone.

## The admin area

`/admin` (Admin in the user's own menu, for one of the deployment's admins: `useIsAdmin`,
`amIAdmin()` asked once a connection, what the last one said standing until the next has
answered) is the deployment's own page, apart from the settings: what
it holds is everyone's, and some of it is work that waits rather than settings. It is one route,
with `?section=` naming the part that is showing (`settings/admin/adminSections.ts` has them, by
what an admin comes to do). The Overview is first, with no heading; then Support (Reports, People
and workspaces), Setup (Branding and notices, Sign-up and sharing, Services, Agents, Models) and
Oversight (Audit log, Admin access, Updates). A part the deployment has nothing for is not
listed, once that is known: Reports where it takes none, Models outside AI Gateway mode, Updates
where the deploy flow did not install it. Anyone else is told that only admins can open the page.

Where there is room for a sidebar the parts are listed there in the app's own sidebar's place
(`AdminSidebar`, over the `SettingsSidebar` block with its own title, which `_app.tsx` swaps in as
it does the settings'), each saying what waits in it: how many open reports nobody holds, how many
content requests wait for a decision, and a mark for a newer release. On a narrow screen `/admin`
is the list of the parts (`SettingsMenu`, with no user over it). It is opened, left and stepped
through as the settings are, and counts its steps in the same history state (`-settingsSteps`),
as only one of the two is ever open. Main's `/admin?tab=<tab>` is the part nearest it here, and
what was `/settings?section=admin-*` here goes to its part too (`routes/-legacy.ts`); the other
way, a part goes to the tab nearest it (`rpc/classicRoute.ts`).

`AdminArea`, round the frame while an admin has the area open (`AdminAreaGate` in `_app.tsx`),
holds two things for the page and the sidebar both. `AdminProvider` holds the admin capability
for the visit, so what an admin does there is one session in the audit log: the promise of
`getAdminApi()`, never awaited, which calls are pipelined on (`AdminCapability`), disposed as the
area is left or the connection is made again. `AdminSummaryProvider` reads over it what the area
knows before any part is opened (`useAdminSummary`: the settings, the update status, the open
reports nobody holds, the pending content requests), each in a call of its own so that one the
deployment refuses leaves the rest, and again on `refresh()`, which a part calls after a change
that what waits depends on (a report taken, a request decided). It reads nothing over a lost
connection, though asked to: the next connection's capability reads it all again. What could not be read is told
from what is still on its way (`unread`), so that the Overview says what it could not check,
with the way to check again, rather than go on checking; a later read that answers, a part's
included, is what it goes by from then on. The reports nobody holds are
counted a status at a time, each open status asked for apart, as the listing narrows to one
status and a page of closed reports would otherwise hide an open one. A part reads the settings
as it opens (`useAdminSettings`, `AdminSettingsStatus` for while they load or could not be read):
a change is shown at once and made (`change`), and on a refusal they are read again, why being
said over the part (`useAttempt`). What a part reads or changes of the settings, and what the
Updates part reads of the update status, it tells the summary (`reading`), which the Overview,
the sidebar and a workspace opened next go by: the summary's is a copy, not the part's own. Each
read says when it starts, here and in the parts, and what it answers is taken only where nothing
that started later has been told, so a read that answers late, as one made by a part since left
can, puts nothing older back. A change a part shows as it makes it is told by the fields it
changed alone (`changed`), as the rest of what that part shows may be older than the summary's,
and it is those fields alone that a read which started before the change does not put back:
what it answers of the others is taken, as another part may have saved them meanwhile. What is written at length is saved or discarded by hand
(`SettingText`), as Enter is a new line there. A change that breaks what is in use is asked
first (`ConfirmChangeDialog`): a model disabled or removed, view-only sharing turned off.

The parts are in `settings/admin/`, one file each, with their pieces in a folder of the part's
(`models/`, `formats/`, `audit/`, `reports/`, `updates/`, `directory/`):

- Overview (`AdminOverview`): what waits for an admin, each a line that goes to where it is dealt
  with (`overviewText.ts`' `attentionOf`, plain and tested: a deployment changed outside the
  deploy flow, content requests, reports nobody holds, a newer release); what admins did in the
  last week (the admins active are at least as many as the audit log ranks, which is ten); and
  how the deployment is set up where its settings cannot change it (the release, who its admins
  and super admins are, how people sign in, the most admins may see, whether admins may change
  a workspace, where models come from). A backend older than `AdminSettingsView.admins` says
  less, and one older than the audit log says nothing of how far admins may look
  (`auditSettingsOf`), so that line is left out.
- Reports: the feedback reports users filed (`AdminReportSettings`), narrowed by status, priority
  and who holds them, or from a row by its reporter, workspace or holder, a page at a time; the
  filters last for the visit, kept by the page as the part is left by a report's ways out (it
  opens on the reports nobody holds when come to from the Overview's line for them), and the
  report open is `?report=`, which takes the list's place. A
  report (`reports/ReportDetail`) has its status, under the admins' names and saying what the
  reporter reads where that differs, its priority, which only admins set and see and a report has
  none of until one does (the list names it only then, and the filter has No priority), its
  assignee (`ReportAssignee`: take, release, or take over after asking), its whole thread with the composer, which starts as a note for the admins alone and
  is one again after each entry (`ReportComposer`), the grant given with it, where its reporter was,
  with the ways to their account and to the workspace among the people and workspaces (Open
  account, Inspect workspace) and to the Audit log narrowed to the workspace (`?workspace=`), and
  its links. A report keeps an id too long for it as its start and a digest (`NamedUser`),
  which is no account's: such a reporter is looked for among the people instead (Find account),
  with why. Those ways leave the part, which takes the composer with it, so what is written and
  not sent is kept by the page for each report (`reports/reportDrafts.ts`, plain and tested, held
  as unsent work) and is there on the way back. An entry still on its way then is shown being
  sent, not to send again, and says so if it fails; one that fails with no composer there is the
  draft again, with why. What was written while an entry was sent is a note for the admins
  again once it is, whether or not a composer is there to make it one. Leaving the admin area
  drops them all, and a send that ends after that restores nothing. A read that moves the open report across the filters loads the list again. A backend
  without the feedback report store says so (`reportRetentionOf`).
- People and workspaces (`AdminDirectory`): the deployment's accounts and workspaces, found by
  typing (`listUsers`, `listWorkspaces`, a page at a time, which are not audited), and the one
  open, `?user=` or `?workspace=`, looked into (`directory/`: `inspectUser`, `inspectWorkspace`).
  An account's id is written in the address so that it comes back as the string it is
  (`asRouted`), as one may be named `true` or be all digits, and is taken whole.
  Opening one asks why first, once a visit for each, and again for one opened from a feedback
  report (`reasonKey`: the page keeps the reasons, and starts one from the id of the report it
  was opened from, never the reporter's words, as a reason is kept in the audit log for as long
  as its records are), as the reason is recorded with every call made on the view. A report's ways to its reporter's account and its workspace keep the report
  in the address (`?report=` beside the target), so that another tab or a reload opens it for
  the report too: `useOpenedFromReport` reads the report where the page has not got it, and it
  counts only for what it is about. One the deployment says is gone is none; one that could not
  be read says why, with the way to read it again or to go on without it, which is chosen before
  the reason is asked for, as nothing behind that question can be reached, and takes the report
  out of the address: the reason then given is for looking into it without the report, and no
  grant the report is later found to hold is read under it. It is read again on
  the Chats tab's Refresh though it is in hand, for a grant renewed since; a read again that
  fails leaves the report as it was last read, beside why, and one the deployment has said is
  gone as none. Each call on a view is a record in the audit log, so a tab
  reads only what it shows, as it is shown. A workspace is opened for its metadata alone; where
  the deployment allows content, an admin asks for it from the workspace's chats
  (`requestContentAccess`), which is said as asking for a grant of the admins' own, as only
  grants for the workspace are listed and one its owner gave for all their workspaces is not,
  and which for a super admin is approved as it is made and is said so. A
  grant is said to let admins read only while the level in force is Content: below it a grant on
  record lets nobody, and no chat is offered to read. While a grant lets admins read it (one the
  workspace lists, which is read under as any content view reads, or, with none listed, the
  account-wide one given with the feedback report it was opened from, which the workspace cannot
  list and is read under with `forFeedbackReport`; the report's copy of a grant for the
  workspace alone is not gone by, as the workspace lists its own, and its copy of an
  account-wide one only until a read under it is refused for want of a grant), a chat is read
  from its line, on a view of its own opened for
  content (`WorkspaceContent`), as a plain transcript (`chatTranscriptText.ts`, plain and
  tested: what was written, with what else a message held counted and not shown), paged back
  from where its context was compacted (`compacted.to`, which is how
  `AdminWorkspaceView.getChat()` pages, never `nextBeforeSequence`); an earlier page belongs to
  the read and the view it was asked after, so one that answers or fails after another chat is
  being read changes nothing, and one that fails is asked for again from where it failed, with
  what was read left up. The reader is under the list its chat was chosen from, so its heading
  takes focus as a chat is read, and its Close gives focus back to that chat's Read. A content
  view that ended is opened again, whatever ended it, and the chat being read is put away once
  no grant lets admins read it, or once a read is refused because the deployment no longer lets
  admins read content, when the settings are read again too. The transcript says an entry
  of the action log by what its record says it was and whose (a read as made, an action as
  asked for until it was applied), a turn someone stopped as stopped, and a command as its
  sender typed it, leaving out what it was made into for the agent and the row the move to git
  wrote into every chat (`conversionBoundary`), which is nobody's change; words a gadget wrote, as
  the prompt that starts a run, are marked as a gadget's and not as the agent's. The chats are listed again
  when asked (Refresh, which reads the description again too, for a grant given since, goes
  by the report's grant again, and reads the deployment's settings again, for a level put back
  to Content since: two more records in the audit log), which is how a turn that
  started since shows, to be stopped. A grant the admins
  approved is ended from the summary, whether or not one from the workspace's side outlasts it:
  it is said as ending theirs, never as stopping every read, with how long another grant goes on
  letting admins read where one is known and the deployment is at Content; what came of asking
  for it is forgotten then, so that it can be asked for again. A request approved as it is made
  has the description read again for the grant it gave. Who a
  workspace is shared with says how each stands with its connections (`sharingStanding.ts`,
  plain and tested, from `listObservers()`): refused when they last tried to open it, or a
  gadget of it, which is named by its title (by its id once it is no longer listed), by which
  connection and why, or admitted before, which is all that what was verified says: an open
  given up on before anything was checked leaves no record either way. A connection is said to be since removed only once the
  connections are read: until then it is named by its service and id. A read of the sharing
  that the deployment refuses, as of a view that has run out, opens the view again, as
  `ViewAnswer` does, and Sharing is read again when asked, for how someone stands once they
  have tried again. Where the deployment lets
  admins change a workspace (`AdminSettingsView.adminWorkspaceWrites`), an agent's turn is
  stopped from its chat, one that waits on a decision as one that is at work, and the workspace
  restarted from its summary (`ReasonedAction`, which asks why first, as each is recorded with a
  reason), or from under what says the view ended where it cannot be looked into: a change
  takes no view, and how far admins may look does not bound it. A restart ends the view a
  moment after it is answered, with nothing to say so, so the view is said to have ended at
  once (`useInspection`'s `end`), and another is opened when the admin asks. Across a reconnect the part keeps what was
  searched for, what was found and the tab that is open (`useHeldAdmin`: the last capability
  stays in hand, and nothing is asked of it until the next connection's takes its place), and
  reads what shows again over the new connection.
- Branding and notices: the site name, the logo (`SiteLogoPicker`, made a PNG by `siteLogo.ts`,
  ported and tested), the accent (`AccentColorMenu`; it is not applied to this app yet, which has
  its own theme), the banner and its colour, and the top-bar notice. This app shows none of the
  notices or the branding yet, but for the site name on the sign-in page.
- Sign-up and sharing: sign-ups, finding people by name, and whether a gadget may be shared to
  view only (`setSnapshotSharingEnabled`), which the share dialog follows from the server's
  config, and which is asked first before it is turned off, as the shares already made stop opening.
- Services: a surface to a service, its kinds switched on and off under it; one made for each
  person without connecting it is Off, Optional or On for everyone. Then, in groups of their own,
  the admin connection, which is no service (`ADMIN_CONNECTION_ID`), and what an agent may fetch
  once it has read restricted data (`RestrictedWebFetch`).
- Agents (`AdminAgentSettings`): what every agent is told, then the standard formats
  (`AdminFormatSettings`): the blueprints promoted to be started by name (`FormatCard`), in
  order, each opening to how it is presented; a field left empty or saying what the blueprint
  does follows it (`formats/formatChanges.ts`, plain and tested).
- Models: the models the deployment provides through AI Gateway. Each change is made and the
  settings read again, one at a time; what else is done to a provider or a model (Test,
  Settings…, moving it, Remove…) is in its more menu, so a row stays one line on a phone.
- Audit log: what admins did this week, and the log a page at a time under a filter menu
  (`ListToolbar`'s kind). A record says what happened in words (`audit/auditText.ts`, plain and
  tested), with the API method among its details. A record is made before its change, and kept
  where the change then fails, so a write to a workspace is said as what was asked for, and
  the log's heading says that a change that failed is listed too. What the log is narrowed to is in the address
  beside the part, under main's names (`?section=audit&kind=grant&pending=true`, read by
  `auditFilterOf`, plain and tested), so a narrowed log can be linked and lasts a reload; a
  filter replaces the address, as choosing a part does, and no other part's address keeps one.
  The page reads them with `auditFilterOf` again rather than from what the route leaves, as
  whatever else an address says reaches `useSearch()` too. Main's `/admin?tab=audit&…` arrives
  narrowed the same way, and goes back so. A backend older than the log says so
  (`auditSettingsOf`). A pending content access request can be decided in its record's details
  too (`RequestDecision`), and what came of it is said above the log, as there are no toasts.
- Admin access (`AdminInspectionSettings`): the content access requests as a queue of their own
  (`ContentRequests`: those that wait, each with who asked, of whose workspace and why, and its
  `RequestDecision`, then those decided in the last day, `contentRequestText.ts`; an approval
  the workspace has not confirmed with a grant is said as being confirmed, and read again, often
  at first and then seldom, until the deployment settles it, which only its own clock decides,
  but never over a lost connection; each read tells the summary those that wait, by
  `reading('pending')`, so that the ways to the part count what the queue shows); how far an
  admin may look, a line to the setting and what each level shows opened from under it; and how
  long audit records and feedback reports are kept.
- Updates: the release, Check now and the way to the deploy flow, after the backend is told the
  router's tag (`updates/probeRouterTag.ts`). `UpdateNotice` tells an admin of a newer release in
  the home page's header, with a capability of its own, until it is closed, which hides it in
  that browser for the deployment's snooze, under the old app's key (`updateNoticeDismissal.ts`).

The gallery draws every part over a fake capability (`gallery/adminPreview.ts`), and the area
whole, in the app's frame with its own sidebar, at `/gallery/admin` (`gallery/AdminAreaPages`, one
fake deployment made of the parts' own, at the addresses the area has in the app).

## Skills

Skills are not the Workshop's. They are the Context Library's (`gatekeeper-context`, see its
`AGENTS.md` and `app/skills/README.md`), kept and shared in its own app, which is opened as any
gatekeeper app is (below), among the settings: there is no Skills part of the
Workshop's own and no skill page here.

A new chat's composer offers the commands of the workspace it will start in (`listSlashCommands`,
through `useChatCommands`): the one chosen, or the provisional one made as they are first looked
for. The first message finds the command in that same workspace (`startConversation`), and says so
where it no longer offers it.

## Gatekeeper apps

`gatekeeperApps/` holds the management apps of the user's gatekeepers. The list
(`GatekeeperAppsProvider`, `useGatekeeperApps()`) is read on each connection and again whenever
the user's accounts change, so turning a tool on or off shows without a refresh. Scheduled Tasks'
app is left out of it, as Automations does what it does here. Each app is one
of the settings, not a row of the app's sidebar: listed after the user's own parts, in their list
(`settingsNavGroups`' `apps`, each by `appNavId`) with its own icon (`MaskIcon`, or a window where
it has none or it cannot be drawn, as a mask from another site that does not allow it is not), with
a page at `/apps/$appId` (`GatekeeperAppPane`) that the settings' sidebar stays beside as for a
part, and found by typing in ⌘K, under Go to. It is chosen in place as a part is, gone into from
the list on a narrow screen, with Back to Settings over it, and a step the app takes within itself
is one further into the settings (`furtherIntoSettings`), which their way out goes back past.
Old `/gatekeepers/<id>` links redirect there, and `/gatekeepers/<id>/<path>` to
`/apps/<id>/<path>`, the place in the app (`routes/-legacy.ts`).

The app runs in a frame sandboxed with no origin (`allow-scripts allow-modals`, as the old app had
it). Its handshake and the frame's error reports are handled by `GatekeeperAppSession`; what the
app may ask of the Workshop is `GatekeeperAppHost`. That covers its gatekeeper's `ui`, relayed
through rate limits and never called by the Workshop, plus the theme and its changes, its own path
(what follows `/apps/<id>` in the address, `routes/_app/apps.$appId.$.tsx`) and each change to it,
going to another path of its own (checked, `parseAppPath`, and kept under its address), growing over
the window for its own dialogs, going to a workspace, starting a chat with a prompt in the
composer, looking up workspace titles, and the Workshop's person picker. The picker
(`UserPickerDialog`, logic in `UserPicker.ts`, plain and tested) gets a ticket for one person at a
time and gives it to the app's frame, never to the gatekeeper. Done waits for whoever is being
added. No gatekeeper is named anywhere in this code.

## Automations

Automations are the kernel's hooks (`BoundHookInfo`) and nothing more: the workspace tab and agent
page read `Overseer.listHooks()`, and Library's Automations tab reads the account's feed of them.
They are listed on a tab of the workspace's page and of a chat's settings page
(`?tab=automations`), which the chat header's clock opens with how many the chat has
(`AutomationsTab`, `AutomationRow`), grouped On / Paused. A row is two lines, as the Library's and
the Connections page's are: its name over what it does or watches and, in Library,
its workspace; at its end its switch (`enableHook`/`disableHook`) and more (`AutomationMoreMenu`),
which is always there rather than slid out when pointed at, as it is the way to delete. All of the
row opens the rest (`AutomationDialog`): what it does, what it watches, the app it runs and its
workspace, each going there, its switch, and Delete at its foot, asked first by a `ConfirmMenu`,
as Disconnect is. More deletes it too, asking in `DeleteAutomationDialog`. Deleting is
`deleteHook()`, which removes a schedule for good: the row goes once the workspace has done it, and
a refusal is said where it was asked. The switch and Delete are for whoever may build there. No
gatekeeper's private API is read for timing or status, so nothing says when one runs next or why
it stopped.

Every workspace's automations live in Library's `Automations` tab (`/library?tab=automations`, with
`/automations` redirecting there): under the list's controls
(`automationList.ts`, plain and tested), by status (On, then Paused), by workspace or by name,
narrowed to on or paused and a workspace, each row saying which workspace it is in
(`AutomationRow`'s `workspace`). `useAllAutomations` takes every workspace's hooks from the
account (`AuthenticatedApi.subscribeToWorkspaceHooks()`; `automations/WorkspaceHooksFeed.ts`,
plain and tested, as `WorkspaceSummaries` is: a snapshot, then a hook at a time, and a workspace
dropped), followed while Library is open and opening no workspace; a switch turned in another tab or on a
workspace's own tab is heard of there. A switch turned or a deletion made there shows at
once and stands until the account says that hook changed or went. In a workspace shared with the
user whose chats are paused (see Unread, and being told), its hooks stay as they were last sent. With none at
all it says what an automation is and offers a few things to ask for (`AutomationsEmpty`), each
going home with it written in the composer (the history state's `draft`).

A hook says which chat set it up (`chatId`): a chat's automations are the hooks bound from it
(`setUpIn`).

On the workspace's page the tab lists first, under "Waiting on you", what was asked outside any
chat (`attentionOf`'s 'elsewhere' group), which it counts: an action says only the connection it
went through, not the hook or gadget that made it, so it is put down to the automation whose
gadget is bound to that connection (`useGadgetConnections`, read only while something waits;
`asksOfAutomations`, plain and tested), where exactly one is. That automation is listed there,
what it asks its second line and a pill at its end (`AutomationRow`'s
`waiting`), decided in its gadget. What none, or several, could have asked is one row
of its own (`OutsideAsksRow`), which goes to the Library tab.

## A workspace's chats and history

A workspace's Chats tab, which its page opens on, is where whoever comes back to it, after being
in other chats or away, finds what to do, as several people each with many chats depend on one
another to decide what an agent asks. It lists people's chats and agents' runs alike
(`ChatListView`, fed by `WorkspaceChatList`), in cards. The menu by the search groups them and
orders each group (`ListToolbar`'s `order.groups`, `useListView`'s `groupings`, kept on this device
as the order is): grouped by Status (the default), Date, Owner or None (`groupChats`,
`workspaces/chatGroups.ts`, plain and tested), and in each group by Last active (the default),
Date started or Name (`chatList.ts`). The filters only say what is listed; "action needed" means
one thing throughout: waiting on an approval or an answer, failed, or ready for review, as the
pill, the status groups and the filter have it.

- Favorites: the chats the viewer starred, on this device (`prefs/chatFavorites.ts`), each still
  saying how it stands, first whatever the grouping, in its order (`favoritesFirst`).
- By Status, most urgent first, in cards with no headings, as each row's pill says what its card
  is (`chatStatesOf`): Needs approval, however many, then Needs action, as for a connection
  to make (`attentionOf`, plain and tested),
  Failed, Ready for review (`reviewsOf`), Unread, and everything else. What is at work is not a
  group: it would move in and out each time its agent starts and stops, so it stays where it is,
  its row saying it works. A row opens its
  chat, where what waits is decided as its cards there have it. The tab has a dot while anything
  waits in a chat or failed (`attentionCount`, read out as how many; `Tabs`' `count.dot`), as the
  Agents and Automations tabs do; what was asked outside any chat is the Automations tab's (see
  Automations).
- By Date, under headings, in stretches of time as the Library's are (`groupByTime`), by when each
  started where that is the order, and otherwise when it was last active.
- By Owner, under headings: the viewer (You), then each person and then each agent by name
  (`ownerOf`), then those whose starter is not read yet (Someone).

The filters show only the viewer's
own (Yours), what needs them, the unread, or their favorites (`chatList.ts`); and which agent runs
(`ListToolbar`'s `choices`): Action needed, the default, lists a run while it needs someone or is
starred (one at work does not), and a search looks through them all; All; or None. Yours is by the starter, so a chat whose first
messages were not read (past the latest 40) is not counted among the viewer's.

Each row (`ChatListItem`) has who it is by: the agent a run is of, in the Workshop's static cloud,
or the person who started the chat, in their picture (`chatByOf`, the first message a person
wrote, `WorkspaceActivity`'s `starters`, as a chat names nobody who started it); its picture is
marked at the corner with what waits, failed or is unread, or with hopping dots while at work.
Under the title, its latest message after who said it: the agent a run is of ("Inbox helper:
…"), or a person, but not a chat's own assistant (`speakerOf`), its Markdown as plain words
(`plainLine`). While it waits, what it last asked, where nothing was said after it
(`WorkspaceActivity`'s `asks`), without saying again that it asks, which the pill does: "Connect
Jira · To read the sprint's tickets", "Share “Q3 plan” with finance", as the text it asked after
may be a person's. Or
"Working…" shimmering. How it stands is a pill before the time, its words in its colour over a
see-through wash of the same (a banner's tint is muddy on the card's grey): Needs approval, Needs
an answer, Run failed, Ready for review. Mark all read is over the list.

The activity log (`HistoryView`, `WorkspaceHistory`) is the record of everything asked for, read
and set up (`listActions()`, a page at a time with Load older, newest first, what changes live
laid over it), there to look something up in rather than to be checked, and so at the bottom of the Settings tab
rather than a tab of its own, its heading on the line of its search and filters (`heading`), its
entries one card that keeps its place, its lines scrolling inside it and older pages read as its
end comes near (`scrolls`), rather than with Load older: a line each as a log has
it (`ActivityRow`, opening in place to what it did or read, when, and the way to its chat), under
a search and the filters (`activityList`, plain and tested): kind, how an approval went, who
decided (Decided by) and the chat, each a menu of those the pages read name, which narrow only
what has been read. The gallery renders both over `gallery/exampleActivity.ts`
(`WorkspaceChatsPreview`, `HistoryPreview`), and the `team` scenario is a busy shared workspace
with all of it.

`WorkspaceActivity` (plain, tested, like `WorkspaceAgents`) holds it, opened by the workspace's
page for the tab's count whichever tab is shown: the chats, every page of what waits, and the
history. What waits on a decision is anyone's who builds in the workspace to decide, since nothing
says whom an action is for, and it is decided in its chat; the backend saying who asked (and whom
it waits on) would replace reading each chat's last messages.

## Agents

An agent is what the backend calls an agent spawner, which is never said to anyone: something a
gadget starts with a task, such as answering each email that arrives, each time in a run of its
own, a chat with no person in it. Runs are not chats people have (`isAgentRun()` from the shared API, by `spawnerId` or `spawnerName`), so they are not
offered to carry on in from a gadget's page. They are listed on the Chats tab while they need someone, or
when looked for, and under their agent, on the workspace's Agents tab, after Chats
(`AgentsTab`), and on the agent's own page (`/workspace/<id>/agent/<key>`, `AgentPane`, drawn by
`AgentView`), each opening its conversation, which is where what it did is seen and where what it
asks for is answered. The design record is `plans/agents.md`.

What matters of a run is how it stands (`automations/agents.ts`, plain and tested): at work,
waiting on a person, failed, done with changes to keep, or done. Waiting on a person is a run
stopped on a decision (`awaitingDecision`) or with an action of its own waiting to be approved,
and failed is a run whose last turn ended on an error other than being stopped (`lastTurnFailed`). What wants a person
(a run waiting on them, or an agent's latest run that failed) is said where it is seen without
looking for it: first on the workspace's Chats tab (in progress), counted on it and on the Agents tab (`Tabs`' `count`),
on the agent's page, on the agent's row on the Agents tab, first and in the colour of it, and
in the sidebar, in place of the workspace's subtitle (`WorkspaceListItem`'s `attention`). A run's
header has its agent's crumb (`AgentCrumb`) after the workspace's, which goes to the agent's page.
An agent is drawn as the mascot (`AgentMark`): thinking while a run works, sad once its latest
failed, greeting whoever points at its row. An agent is the kernel's: it is an agent spawner, its
key is the spawner's id, a run is its agent's by its `spawnerId`, and a run with none (from before
runs recorded their spawner) is no agent's. Nothing is matched by name.
Its page lists its runs under a tab for each way they stand (`RunFilter`, `runsMatching`,
`runFilterCounts`: all, needs you, failed, with changes, counting those read), with what needs
the user first under All, and a row of done runs of one title in a row folded into one that
opens to them (`foldRuns`), so that an agent with hundreds of runs reads at a glance. Its runs are
its own, read a page at a time (`AgentRunList`, plain and tested, over `listChats({ spawnerId,
limit, beforeId })`: twenty-five at first and fifty more on Show more), and kept up from
`subscribeToChat()`, subscribed to first, whose metadata brings its runs that start or change and
says which are deleted. How many runs it has is said only once the last page is read; until then
it is "at least" those read. Nothing says when it runs or which of a gadget's hooks started a run,
so its page says neither.

`WorkspaceAgents` (plain, tested, like `GadgetSettings`) keeps a workspace's agents live: what
each is from `listAgentSpawners()`, one agent each (`setupsOf`: named and given its model as it
was made, with every gadget bound to it, so one bound by two gadgets says both), read again as
the workpieces change; its latest runs from the first page of
`listChats({ kind: 'runs', limit: RUNS_READ })` and `subscribeToChat()`, whose metadata says
whether each one's last turn failed; and the actions waiting from `listActions({ filter:
'pending' })` and `subscribeToActions()`, each run's by the chat the action names, or else by the
run's message that names it (`actionsWaiting`, of people's chats as much as runs). An agent
known only by runs older than that first page is not listed on the tab (its page still finds
it by its id), and what the tab says of an agent's runs is of those read (`allRuns`).

An agent is made with what its runs can use (`AgentSpawnerConfig.env`; `MakeAgent`,
`SetUpAgentDialog`'s `access`, and `connections/agentAccess.ts`, plain and tested): each of its
workspace's connections (`useWorkspaceConnections`) with a switch, off until switched on, and,
made from a gadget's settings, the gadget itself (as `GADGET`) and what the gadget is bound to,
by the names its own code has them, on unless switched off, as the old app's were. The name its
runs' code knows each by is shown, and typed over, only in developer mode: two given things
cannot share one, nor take `GIT`, which every run has for its files (`accessNameProblem`). With
nothing to give it says it starts with access to nothing. An agent added to a new chat that then
starts in another workspace is made again there with access to nothing, as what it was given was
the first workspace's (`startConversation`).

What waits on the user in each workspace they build in comes from the account, opening no
workspace, as two kinds. The gadgets that ask something, and how much, are in the workspace's
summary, which every workspace keeps up to date (`AuthenticatedApi.subscribeToWorkspaceSummaries()`;
`WorkspaceSummaries`, plain and tested, held by `WorkspaceSummariesProvider` in `_app`, read
through `useWorkspaceSummaries`): `WorkspaceSummary.waiting`, an entry a gadget. The chats that
wait are the viewer's tracked chats there whose heads say `waiting` (`chatsWaitingOf`, over the
recent chats' store, see The sidebar). A workspace shared with the user is in the summaries once
they have opened it and confirmed access; one with no summary yet shows no gadgets waiting. A
workspace's line says both at once (`waitingWords`: "2 gadgets need you", "A chat needs you", or
"3 things need you" where both do), and its page counts each on the tab that lists it (Chats,
Agents, Library), what waits on a decision all of it on Chats, its runs and chats
from its own live reading. The `agents` scenario has a workspace whose gadgets start four agents,
and the gallery has each block in each state (`AgentsPreview`, over `exampleAgents.ts`).

## The sidebar

The sidebar is flat: the pinned workspaces and apps, as tiles in an area of their own over the rest
(`PinnedWorkspaces`: each its icon over its title, up to three to a line, four where it is 20rem wide (a container query), 2px between lines, with
the list's hover and selection gliding and joining along a line, `useWorkspaceUnderlay`'s `x`;
as many as are pinned, and once they are taller than half the list they scroll with it rather
than staying over it, so that none is out of reach),
then the viewer's recent chats
across workspaces (`SidebarChatItem`: the workspace's icon, and beside it the workspace's name over
the chat's title; no time, no latest message). A row marks its activity at the icon's corner: dots
hopping while its agent works (`TypingDots`, which a workspace's chat list has on its pictures
too), or else the unread dot, which a muted chat leaves out; and its title is medium while it is
unread, easing to regular along the variable font's weight as it is read. A chat is pinned to the
top of the list by swiping its row leftward, as a notification is on a phone, or from its menu
(Pin chat, apart from Pin workspace), and unpinned the same way: the row follows the pointer, mouse
or finger, uncovering a pill whose pin fades in once it fits and is filled, on a darker pill, past
the point where letting go does it (`useSwipeAction`, its rules in `swipeGesture.ts`, plain and
tested), and springs back either way. A press that moves any other way is the pin drag's (below).
The pinned are the user's preferences' `pinnedChats` (`workspaces/pinnedChats.ts`), each its key
and its title as pinned, the latest pinned first, listed first whatever is held and however long
ago they were active (`recentChatsOf`), each with a pin at its end; one the account's snapshot
leaves out, as one long left, is drawn from its pin. A ghost (below) is pinned and its workspace
pinned as any row is, and once pinned it is listed with the pinned rather than as a ghost. Pinning
puts back a chat taken out of the sidebar, and hiding one unpins it. In the rail's card, which has no
icons, a working chat's second line is "Typing…", shimmering, and the unread dot ends the row.
A ghost (below) whose conversation is still being read says "Loading…" on its second line,
shimmering; a listed chat's line comes with it. What waits on the
viewer is not said on it. With nothing pinned
and no recent chats, it lists the latest workspaces as rows, as it did before.

What is pinned or added to the start page is dragged with a mouse from wherever it is in the app,
one multi-zone drag for all of it (`PinDragProvider`, in `_app` around the sidebar and the pages,
with named drop zones `'sidebar'` and `'start'` plus `usePinHover` on the sidebar Home button to
spring-load `/` during a drag): a workspace by a row of it or of one of its chats in the sidebar,
its row or tile on the Workspaces page, or its crumb in a page's header; an app, or anything else
the library has, by its row or tile in the Library, its row in a workspace's Library tab, its card
in a chat, or the title's bubble of the side pane or of its own page. Each is a `PinTrigger` given
`workspacePinSource` or `appPinSource`, with its icon marked `data-pin-icon`; give the next one the
same. A row or card that is dragged to reorder its group (`data-reorderable`) is left to that. A
tile is dragged within its zone to move it, dragged to the other drop zone to copy it there (with a
translucent ghost kept in its source slot to show it stays put), or dragged outside any drop zone to
remove it (with a subtle trash icon above the floating copy). A copy of the icon lifts off and
floats to the pointer, jiggling as an app being moved on a phone does (`.jiggle`), then flies into
its tile when let go of over a zone (`usePinZone`), back to where it came from on Escape or when
already in that zone, or fades once removed. Meanwhile the area is tinted, its height springs to
what it holds (from nothing while none is pinned, when it says Pin workspace or Pin gadget), and
the tiles make way for the place it would take (`CardGridMotion`, which also moves them with Alt
and an arrow key, and drags nothing itself here). A finger does not drag: a long press is the menu. Workspaces and apps
are one order, by their keys (`prefs/pinKeys.ts`), the preferences' `pinOrder`
(`workspaces/pinOrder.ts`), what it does not have coming first, as what is pinned from a more
menu does. Whether a workspace is pinned is the account's; an app is pinned in the preferences (`pinnedApps`, `library/pinnedApps.ts`), with its
title and icon to draw its tile by until the library has it, and one the library no longer has is
not shown. An app's tile opens its own page, and its menu has Open in new tab, Change icon (its
settings, for one whose settings the user can change) and Unpin from sidebar. On the rail it is its icon among the pinned workspaces', in their order (`AppRailItem`).

Which chats are recent is `workspaces/recentChats.ts` (plain and tested): what waits on
the viewer and the chats people had that they take part in, all by when they were last active, the
latest first, so a new message puts its chat at the top, from the past week, thirty at most. All
of it comes from the account, opening no workspace: its tracked chats, each with its head
(`UnreadThread`: its latest message and who wrote it, `working` while its agent works, and
`waiting` while it waits on someone, with what it asks), over `subscribeToUnreadState("recent")`,
followed by `RecentChatsProvider` into `RecentChatsStore`, which `useRecentChats` lists. The
viewer takes part in a chat they wrote in (`participated`), have a read cursor in, or asked to
hear of. A chat that waits is listed whether or not they do, though only among those the account
tracks for them, so an agent's run nobody opened is not. A head does not say which agent a run is
of, so a row names only a person who spoke.

A chat open that is not among them (older than a week, hidden, or not the viewer's) is listed
first while it is open, faintly until something is said in it (`useGhostChats`, its line from the
open chat's own session, `ghostChat.ts`; `SidebarChat.ghost`). Left with nothing said in it,
it goes; left with something said, it stays first, as it is drawn then, until the recent chats,
which follow the account live, have it. Gone to again from there, it is still drawn whole. Its menu has nothing to mute it by or hide, but
pins it as any chat's does.

The rows keep their order while the list is pointed at, focused from the keyboard or has a menu
open, what is new coming at the end (`heldOrder`), and take the real order once left, sliding to
their new places with the highlight under them, new ones fading in (`useRowSlide`; the underlay
measures rows where they are laid out, not where a slide has them). A row's menu
opens by right-clicking it, or pressing and holding it on a touch screen (`ContextMenu`, one for the
whole list, `SidebarMenus`): a chat's has Open in new tab, Go to workspace, pinning its workspace,
muting the chat (until unmuted) or the workspace (for a while, or until it is turned back on: Mute's menu has This chat, then the lengths under This workspace), and Hide from sidebar; a pinned workspace's has Open in new
tab, New chat here, Mark all as read, Unpin and Mute workspace, a menu of the same lengths, which is Unmute workspace while it is muted. A hidden chat is kept out on this device
(`prefs/sidebarHidden.ts`) until it waits on the viewer again after more happened in it, or something is said in it while it is open (`useGhostChats`), and goes at once, with nothing left
in its place. A row keeps its hover while its menu is open (`data-menu-open`). On the rail each workspace is its icon, the pinned first and
apart, among the pinned apps in the tiles' order, then those the chats are in (`railWorkspacesOf`). Clicking one goes to it; pointing at one with
chats opens a small card of them beside it (`HoverCard`), each going to its chat, and one with none
has a tooltip at once. A card opens as soon as its icon is pointed at, only one at a time,
and with one open, the next takes its place with no animation. While one is open the dividers' pills (`ResizeHandle`) do not come out, as the card is over the gap.

## A gadget's own page

A gadget's page (`/app/<id>`, the side pane as the page) shows it as it is kept, which is what
everyone sees: a chat's changes are only beside that chat (`keptVersion`). A link to it alone
(`/gadget/<urlId>`, in both UIs) is laid out the same, as an app to use and nothing
more (see the sharing paragraphs under Lists, `GadgetLinkPane`). It leads to a chat
with it, as using it with the agent (a slides gadget whose agent builds the deck with you) and
carrying on building it both happen in a chat. For whoever builds in its workspace (not
`role === 'use'`), its header ends with Chat (`GadgetChatMenu`), its one primary button, an icon
alone, at its far end, however the page was come to. It opens
to the chat the page was opened from, first, as the way back (`?chat=`, which More's Open gadget
beside a chat names: back in the history when it was the step before, else to that chat with it
beside it), then New chat (`/?workspace=<id>&open=`, greeted "what should we do with Slides?"
through the `gadgetTitle` history state), then up to four of the workspace's other chats to carry
on in (`aside/itemChats.ts`, tested, over `useWorkspaceChats`), those that last had it beside them
(`lastShown`, kept in the user's preferences so it follows them to another browser) first and
saying so, agents' runs left out. Opening one remembers it
there. With no chats and none to go back to, Chat starts a new one at once. It is left out in full
screen; on a phone the back arrow starts the header, and the crumb gives way to that.
Beside a page whose room it took (see Beside the page), the header has no Chat, and starts with a
button back to that page instead. The backend does not record
which chat made a gadget, so nothing claims to know it. The design record is
`plans/gadget-to-chat.md`; the gallery has it as "SidePane as a gadget's page".

Where the user is in it is in the page's address too (`?at=`, Beside the page), so a link to the
page opens the gadget there and a reload leaves it where it was. A spot is a string whatever it
looks like, so it is written to read back as one (`routedSearch.ts`: `?at=%2242%22` for a spot
called `42`), where the address's other strings are written bare (`?open=12`) and read as what
they look like. The page has no composer, but
what its gadget says is kept: New chat finds the gadget still running beside it, at that spot,
and its composer offers it to the first message (`NewChatPane`'s `useViewing`, for the workspace
the chat starts in), which `newChat()` then carries.

What a gadget asks to do through its connections is answered where the gadget is: beside a chat,
as its page and in full screen, by `aside/GadgetAskDock.tsx` (UI `blocks/GadgetAsk.tsx`) over its
foot, shown once something is asked. An ask is the gadget's when its code or one of its hooks made
it outside any chat (`ActionLogEntry.gadgetId`), or one of the agents it started did
(`AiChatMetadata.spawnedByGadgetId`); shown from a chat out of sight, also what that chat sent
through its connections (`gadgets/askGroups.ts`, tested).
Asks from the chat beside it are left to that chat's feed while it is in sight. The asks are
grouped by kind and resource, named by the resource's title, with Don't allow, Only this time and
Always allow (Undo for eight seconds). Always allow only sets the rule: the workspace's own drain
applies what waits of the kind, in order, each leaving the dock as it lands, and none behind
another waiting on the connection until that is decided. Once the workspace has read restricted
data, or until it says whether it has, every ask is its own group, and more than one is never approved at once, the latch read again
before each approval. `gadgets/GadgetAsks.ts` (tested) keeps them live, holding
arrivals back a second, as a rule may let them through, and reads the gadget's bindings again
when something from outside any chat, or from the chat it is shown from, comes through a
connection not among them. Asks waiting elsewhere are counted from the
workspace summaries (`WorkspaceSummary.waiting`, through `gadgetAsks`, `totalGadgetAsks`), each once. The count shows on the sidebar's Library row and as `WaitingBadge` on Library rows and
cards. The mock scenario `gadget-asks` has three waiting, and ticking a task off asks again; the
gallery has it as "GadgetAsk". The design record, with what the backend can't say, is
`plans/gadget-approvals.md`.

## A gadget's settings

For whoever may build in a gadget's workspace, the way between what it looks like and its code is
in more, first in it, wherever the gadget is shown: Show the code, or Show the gadget once its code is
shown. It is never a control of the header's own, which starts with Chat where no chat is in sight.
Switching to the code shows it in the gadget's place in the pane (`GadgetCodeView`), at once and
with nothing of the gadget showing, which is hidden rather than gone, so that it keeps running. The
title says nothing of it: more's first item is the one place that says which is on. The code opened again
is at the file it was left at. The pull tab only has the header to do with. After that the menu is, beside the
page, the way to its own page (Open gadget, Open in Library for what else was made, Open on its
own for a file), then Reload and Export (a submenu of `ExportItems`, for whoever can use it, as in
the settings), then after a separator, at its foot, Gadget settings for whoever may build there (a
file has Download in place of Export and the settings). That goes to its settings page
(`/app/<id>/settings`, `GadgetSettingsPane`), as does the title's bubble, a button ending in a
chevron as a chat's title is, beside a chat as much as on the gadget's own page. Everything else done to a gadget, such as renaming, exporting (which more has too), making a template of it,
updating and deleting it, is on that page, and copying its link is in Share.
The page is laid out as a header with
what it is drawn as, its title, renamed where it is, and what its template says it is for,
which is the template's and only read here. The way back to the gadget goes back where it was
opened from it (`fromItem`). Under them, a tab each (`?tab=`, kept in place in the history):

- Settings, which is the first (`DEFAULT_GADGET_SETTINGS_TAB`, which an address leaves out):
  updating it from its template, creating a template from it, exporting it, and deleting
  it, as rows on one card with no titles of their own (no row says which workspace or template it is
  from). The template row is Create blueprint until the gadget has made one. Then it is gone, and
  a group of its own after the card, Template (`MadeTemplateSettings`, one for each of the gadget's
  own, by `gadgetId`; older ones may be several). `useMadeTemplates` uses
  `subscribeToOwnBlueprints()` for the owner, so Release update shows once its gadget keeps changes
  in any chat. Other builders read `Overseer.listBlueprints()` on demand. Across from its title is
  View blueprint, which goes to its page; its rows are Edit details (`EditTemplateDialog`: its title
  and what it is for, its picture, changed or taken away, and what it says of the gadget's
  connections, as Create blueprint asks; `updateBlueprint`, with `updateBindings` where a note was
  changed, so that it reaches the template with the rest),
  Release update where its gadget has code to release (`unpublishedChanges.code`, sent with
  `updateCode`, which takes the bindings too), Update connections where only its bindings changed
  (`unpublishedChanges.bindings`: a binding renamed, rebound or given a new note, sent with
  `updateBindings`, no new version; `releaseWords` names both), else Updates with Up to date, and Delete blueprint,
  which asks "Delete blueprint?" without the name, as the name would read as the gadget. One whose
  last change stopped part-way has a row before them that says so, with Publish again, or Finish
  deleting where deleting it is what stopped (see The Library page).
  `useTemplateOwner` does them, one at a time. Export is the More menu's
  (`ExportItems`) in a menu of its own.
- Connections and Agents: what it is bound to (`GadgetSettings`, plain and tested,
  `listBindings()`), by the name its code knows each by, the agents it can start on a tab of their
  own, with an empty state where it starts none, as most do. A
  binding says what it reaches (`kind`): an agent, with the model its spawner thinks with
  (`listAgentSpawners()`), a model, which its connection is asked to name (`getCreationSpec()`,
  for a model alone), or a service's resource. One is taken away from the gadget, asked for
  twice, and stays in the workspace. Its name is renamed where it is, as a title is
  (`BindingRow`'s `onRename`, `renameBinding()`): one the code could not reach it by, or that the
  gadget has another by, is refused with why before anything is asked (`bindingNameProblem`, by the
  API's own `validateBindingName()`), and stays in the field under why until it is put right or
  Escape puts it back. One waiting in a chat is that chat's, and is not renamed here. Each tab
  adds to it (Add connection, Add agent, under its list or from its empty state), through the
  chat's own flow (`AddConnection`, given the `gadget`; see The Connections page): a service's
  resource, a model or an agent, made in the workspace and bound to the gadget under the name the
  connection suggests (`GadgetSettings.bind`, `bindWithSuggestedName()`), on the gadget itself
  and at once, as everything else here is, rather than as a draft of the chat beside it. What the
  workspace already has and the gadget is not bound to is listed first, and bound as it is.
  Making a service's connection restarts a workspace a collaborator has open, which refuses the
  bind until it has (`GATEKEEPER_PENDING_RESTART`) or loses it with the workspace: it is then
  bound once the workspace is back, as the old app did, and the dialog waits for that. A model is
  also added to a chat (`ChatModelDialog`, from Add a connection, or from the card of an agent
  that asked for a model of a kind, which offers only that kind) for the agent to give to a
  gadget, as an agent is (`MakeAgent`; see Agents for what it is given). A model's row is titled by its model's name and changes model in place (`changeModel`,
  `ModelBindingDialog`): a connection to the new model, then the binding pointed at it in one step
  (`GadgetClient.rebind`), which keeps its blueprint annotation and is refused if the binding
  changed since it was read. A chat proposing a model says so in plain words when its changes wait to be
  kept ("Lets “Tip jar” use Claude Haiku", `useBindingTitles`).

There is one settings page. As the page itself it is the route; beside the page the same page
(`GadgetSettingsPane`, never a second layout) takes the whole pane's place, header and all, from the
title's bubble or the More menu, with Back to gadget as its header. The pane stays mounted and
hidden behind it, so that the gadget keeps running.

A gadget that follows a template is updated from it (`UpdateFromTemplate`, over
`UpdateFromTemplateDialog`). Its Settings tab has the way, or says it is up to date, where that can
be told (`templateUpdateStatus`: a template or a gadget that names no release says nothing, and
keeps the way). The update is proposed in a new chat (`applyBlueprint()`, through `proposeTemplateUpdate`, plain and
tested), which is then gone to with the gadget beside it: it is tried and accepted there, and
nothing changes until it is. It is reviewed by the model the user's messages are answered by,
unless another, or No agent, is chosen. Where nothing was proposed the dialog says why: it was up
to date, the two cannot be merged, or it could not be asked, with Try again. A gadget that shares
no history with its template is warned of first, in the dialog's place, and merged over a guess
only on Update anyway. Only a gadget with code of its own takes one: one still waiting in a chat
has none. It is updated from another template too, as the old app's Switch blueprints was (Switch
template; Update from a blueprint for one that follows none, or whose template is gone;
`UpdateFromTemplate`'s `other`): the template's link or ID is typed in the dialog
(`parseTemplateReference`: an ID, or a link to `/library/templates/<id>` or `/blueprint/<id>`),
looked up in the published record as it is typed (`TemplateReference`, plain and tested, which
keeps only the answer for what is typed now) and proposed the same way, and the gadget follows
that template once the update is accepted. Each opening of the dialog is one of its own (keyed),
so that nothing typed carries over. Settings reads the published record via KV-backed `PublicApi.getBlueprint()` and refreshes
it on reconnect, entering Settings, checking or taking an update, and a relevant local template
change. While mounted, `useBlueprintInfo` also reads it again as the window is focused and every
minute the tab is not hidden, never while a read is still under way, so Update available shows
without a reload: a re-check, not a feed, as nothing says when a template is released. The
`output` scenario serves that read from its scripted public API: its document follows a
template a version behind, whose update is proposed in the scenario's own chat.

Someone it was shared with to use is told its settings are not theirs. What the old app also had
here (who has access, its automations, and changing what it is drawn as) is not here yet.

The settings also have Export, as does the header's more, as the backend lets whoever can use a gadget export it
(`useGadgetExports`, over `GadgetExports`, plain and tested): it opens to what the gadget can be
exported as (`ExportItems`), read each time it opens, with the chat's changes where
it is shown from one, each saved to the device when chosen, one at a time (`files/saveStream.ts`:
into the browser's save window where it has one, or else downloaded as plain bytes). Then, for
whoever may build in its workspace, as in the old app, the kinds of file a connected service makes
from one of those formats (`saveTargetsOf`: a kind with a creation form whose `savableFrom` names
the format). Save to one asks in `ConnectResource`'s `save`: the account, the file's name, then
where, in the service's creation form opened for saving; the export is handed to `saveFile()`
unawaited, so that it goes straight to the service. The file the last save made is kept in the
user's account (`savedExports`, through `prefs/savedExports.ts`), so Update works
from any browser, and Update saves over it after asking (`UpdateFileDialog`). What became of an export floats over the foot of the pane
(`PaneStatus`): under way, saved with the way to open it, or why it failed. The `output`
scenario's gadget exports as Markdown and CSV, and fails as a PDF; the scripted chats offer no
service to save to.

## Lists

A list that is more than a few rows has the same controls over it (`ListToolbar`), on one line: a
search at the start, a round button that opens out over the room when clicked or tabbed to
(`SearchField`); then rows or cards, the order, the filters, and what the list offers to do, such
as New. Each is drawn only if given, so a list has the ones it has a use for. The Workspaces,
Library and Connections pages have them; use the same pieces for the next rather than building beside them, down
to a row's and a card's buttons (`RowAction`, `CardAction`, `StarButton`):

- A list that leaves something out until it is asked for says which filters are on to start
  with (`startsNarrowedTo`), and may keep the filters on this device as the order is kept
  (`keepsFilters`); otherwise filters are for the visit. A short bar with room to spare has its
  search open all along (`ListToolbar`'s `searchExpanded`).
- `components/listView.ts` (plain, tested) has what a list says of itself: its orders
  (`ListOrder`), its filters (`ListFilter`) and how a search and the filters narrow it. An order is
  also how the list is grouped: `arrange` gives the items in groups, by when (`groupByTime`), by
  name under letters (`groupByName`), or by anything else. It is told how few make a group in the
  view shown, as cards need fuller groups than rows. Filters of one `facet` are alternatives, and
  an item has to pass in every facet. A facet named in `facetMenus` has a menu of its own
  (`DropdownMenu.Submenu`) with a field to find one by (`OptionPicker`): for alternatives that are
  many, or that come and go, such as people. A choice the list keeps itself, one of a few, is given
  to the menu as `choices`, under its name; one off its default counts as a filter, and clearing
  sets it back.
- `hooks/useListView.ts` keeps how one list is looked at. Rows or cards and the order are kept on
  this device (`prefs/listView.ts`), under the list's name. A list is rows until the user chooses,
  unless it says it starts as cards (`startsAs`). The search and the filters last for the
  visit: a list that came back narrowed would seem to have lost things. It gives the controls
  `ListToolbar` draws, ready to spread.
- `GroupedList` draws the groups as rows, `CardGrid` as cards, each group under its label. Both
  take `onReorder` for a group whose order is the user's. The pane gives each a row or a card of
  its own block. Cards laid out along a line, as a row is, are `wide`: two to a line, and one
  where two would be too narrow.

A page, tab, group or pane with nothing in it says so with `EmptyState`, as Linear does: an icon on
a tile, a title for what is missing ("No chats yet"), a sentence on what would be here and how it
comes to be, and what to do about it, one action `primary` at most (start the first one, go where
there is some), which may be a menu. It names what is added ("Add automation"), not how: where
the agent makes it, it starts a chat in the workspace with the start of the request written in the
composer for the user to finish (`automations/startDrafts.ts`), the cursor after it. With nothing in it there is nothing to look through, so its
tabs and list controls (`ListToolbar`, a group's action) are left out, and the empty state has
what they offered to do; a page's header keeps its own. `page` stands in for a page's list,
centred in the room under the header (`PageLayout`'s `fill`, the column `flex-1`). `section`
stands in for a tab or a settings group, `tinted` on the surface its list would be on, so that it
reads as that list's place, or for a pane (`PaneNotice`, which centres it on the pane's own). A
list whose search and filters left nothing keeps its controls and has `NoMatches`, with Show all.
The sidebar is quieter than any of them: with no workspaces it has one row where the first would
be (`NewWorkspaceRow`), which starts a chat. None of them is for loading or failing, which say so
in a line where the list would be.
The gallery has each form (`EmptyStatePreview`).

On a narrow screen the controls are under the list, in reach of a thumb: the pane gives them to
`PageLayout` as its `footer`, which floats over the end of the content as a chat's composer does
(and, while it has one, keeps the window from being pulled along by a drag with nothing left to
scroll, which would take the footer with it; a chat is left its rubber band), and tells the toolbar (`at`), which gathers them in the middle, draws them `large` (44px, for a
thumb) and opens its menus upwards.

Another order or view is another list, faded to (`key` it by both) rather than moved to row by
row. The menus open in place, over their buttons. A primary button that opens a menu, such as a
New with several things to make, takes `caret`, and its surface starts in the button's colour.

`CardGrid`'s motion (`cardGridMotion.ts`, with its places from the pure, tested
`cardGridLayout.ts`) slides a card that has another place after a change, and fades one in that
arrives. A card of a group that can be reordered is dragged to any of the group's places, the
others making way, or moved with Alt and an arrow key: along its line, or to the line above or
below.

A page that is a step in from another and has a Back button in its header (a chat's settings, a
gadget's settings, Blueprints and a blueprint) goes back on Escape as on that button
(`hooks/useEscapeBack.ts`, called by its route with what the button does, and by `AsidePane` for
a gadget's settings shown beside a chat). Escape is first for
whatever else would take it: a dialog, menu or list open over the page, a field being written in,
and anything that prevented the key's default, as a pin being dragged does (`pinDrag`), which
Escape puts back. A key held down goes back once.

A workspace's page (`/workspace/<id>`) is laid out as a chat's settings page is: its icon and its
title, renamed where it is (`EditableTitle`) by whoever may build in it, then tabs (`?tab=`, kept
in place in the history): its chats, which it opens on (see A workspace's chats and history), what it has made (the library's, as beside a chat, opening
beside the page, with New at the end of its controls: the Library page's menu of formats, `NewOutputMenu`,
starting the chat in this workspace, `/?workspace=<id>&format=<id>`, with no templates, which make a workspace of their own), its agents (see Agents), what runs by itself, its members, the owner first until ordered by name, under a search and the Invite button, and its Settings, its activity log among them. The
chats and the library load what they list once chosen; who has access is read with the page, for
its header, and its agents too, for what of theirs waits on the viewer.

A workspace is shared to join it, and a gadget to use, alone (`ShareWorkspaceDialog`, whose
target is a `ShareTarget`). The words are for people who have never shared software: a workspace's
people are Members and its link lets anyone with it join; a gadget's people and link Can use it,
and the line for the workspace's members Can edit it, as changing a gadget is editing it. Whoever
only uses some of its gadgets is not a member, as the old app had it: the workspace's dialog, its
Members tab, its header and the Workspaces page's rows, filters and search leave them out
(`membersOnly`), and they are listed, and taken away, in each gadget's own dialog. Deleting the
workspace still counts them among those it is taken from. A
gadget's Share (a menu in its pane's header, where Copy link is otherwise) has Invite user, which
shares that gadget: its people are those who use it, under one line for everyone who can edit the
workspace, and a template item that says where the app stands: Create blueprint, which lets others
copy the app instead, Release update while the workspace's template has changes, and Copy
template link, to its page, once it is up to date (each says so under its name); the workspace itself is invited to from its own page. Its page's header has who has access,
which goes to the members, and Invite, for whoever may
(`workspaces/sharingRules.ts`, plain and tested): the owner, and whoever can edit until its data
says only the owner may let anyone in (`ownerInvitesOnly`). Someone who can only use it is not
told who else can. `SharingSession` (plain, tested, like `ChatSession`) holds the workspace while
the dialog is open: people are invited one at a time, a name that would change nothing says why
without asking, and access is taken away from a person's row, the server first saying what that
does to whom (`RemovalDialog`); from a gadget, they lose that gadget alone. The viewer's own link
(each sharer has one default link for what they share) lets anyone in the deployment get it from
the page it was copied on (from a gadget, its gadget link, `/gadget/<urlId>`, whose url id
`SharingSession` reads from the listing of the workspace it already holds, and which only Copy
link waits for: people and the link's access are shown and changed without it, and a read that
fails says so, with Try again (`retryUrlId`); a workspace's is its own page, by its url id once
its metadata has said it, `sharedPage`), its key in the fragment, which `ShareLinkGate` sends
with the one call that opens what the address names (`openedByPath`: the workspace,
`openWorkspace(id, key)`, by its id or its url id, or on a link page the gadget alone,
`openGadget(urlId, key)`), before anything is shown, forgetting it from
the address once the server has said what it did, so that a dead link (the workspace takes no
links, `shareLinksDisabled`, or refuses the viewer even with the key, as an unknown or turned-off
one comes to), a confirmation declined, which is asked only of someone the key has let in, and a
dropped connection, which keeps the key to try again, are each said as what they are. An address
that finds nothing where it names by a url id keeps the key too, with Try again and the way on
without it, as the server may be a moment finding one only just made. It is
found among `listShareLinks()` (the viewer's `default` link for what is shared), and Copy link mints its key only when chosen
(`SharingSession.linkToCopy`). Turned off, whoever came in by it keeps what it gave them, decided
by the server as it turns it off (`revokeShareLink(linkId, "everyone")`).

What a url id is, what a link to one gadget lets whom in to, and how each open fails are in
`docs/sharing.md` ("Url ids", "Gadget links"); here is only this app's part. The link page is
`routes/_app/gadget.$urlId.tsx`, which takes only a url id (`isUrlId`, `gadgetLinkOfPath`);
`/app/` and `/library/` take item ids only. Any other `/gadget/<id>` is the old UI's workspace,
which the root's `beforeLoad` takes to where the old address meant (`routes/-legacy.ts`): the
workspace's page, or `/workspace/<id>/chat/<n>` for its `?chat=` or `?agent=`, with `?w=` as
`?open=` and its `?at=`, the fragment kept. The frame shows a link in an app's place
(`aside/GadgetLinkPane`, keyed by the url id): it opens the link once (`openGadget(urlId)`,
`useGadgetLink` over `aside/gadgetLink.ts`, plain and tested) to find which workspace it is of,
as the session says (`getMetadata().id`), and the gadget among what the session lists, then
shows it through a `GadgetConnection` of its own whose output carries the `urlId`, so that it, and
its exports, open the link again (`overseerFor`), never the workspace. The session is to use
that gadget alone, the owner's too (`isViewOnly` asked of every one), so
the page is an app to use: no settings, code, asks, chats, sharing, templates, pin or storage
notice (`AsidePane`, for an output with a `urlId`), nothing that would open the rest; the frame
leaves its workspace unopened (`useLiveWorkspace`). `ObserverAccessProvider` wraps `openGadget`
too, and knows what is asked through a link, and the link page on screen, by the gadget's url id
(`gadgetPlace`, `openedByPath`), as neither says the workspace: so the link page hosts only its
gadget's admission questions, in its pane, and declines any workspace-level prompt. A
whole-workspace open made there, such as muting one of its chats from the sidebar, still goes
through where it asks nothing, and is refused as not asked where it would ask. Its Copy link is
its own address, with `?at=` where the user is in it. A link that can't be opened says why, with
Try again, which opens it afresh, as access may be given meanwhile: `useGadgetLink` gives the one
failure with its description, for a session that lists no gadget, a link that finds nothing
(`workspaceNotFound`), or else the error's own message. Switching to the classic design from it
stays on the same page, `?at=` and all (`classicRoute`).

A workspace's pages name it in their address by its url id (`/workspace/<urlId>/…`,
`WorkspaceMetadata.urlId`, which it tells only whoever builds in it), not its
id, which is what everything in the app is kept by: lists, what is kept on the device, every
call. `workspaces/workspaceUrlIds.ts` (plain and tested) is which is which, as far as this
browser has learned, kept between visits in one record the classic UI keeps too, and forgotten
on signing out of either (`rpc/signOut`); the routes under `/workspace/$workspaceId` read either
as the workspace's id (`params.parse`) and write its id as its url id once that is known
(`params.stringify`), so that every link and `navigate` to one is written by it with nothing
else changed. It is learned as the open workspace says it (`useLiveWorkspace`), when the address
is written again in place, the page as it was (`useWorkspaceAddress`), and as a workspace is
opened by it. An address by a url id this browser is yet to learn, as a link followed for the
first time has, is no workspace the frame knows: in the page's place `WorkspaceUrlIdPage` opens
the workspace by it (`openWorkspace` takes either), once, to hear which it is
(`useWorkspaceUrlId`), saying where it finds nothing, with Try again, as one only just made may
not be found for a moment, or is not let in. The router reads a path's params once for as long
as the path stays, so the page is then gone to by the workspace's id and from there back to its
address (`workspaceAddress.ts`), each in place. A shared link's key is sent only by
`ShareLinkGate`, which remembers what its open said, so that nothing is opened after it to ask.
Item pages (`/app/`, `/library/`) and a new chat's `?workspace=` still name the workspace by
its id.

What it reads at other services is said at the dialog's foot (Protected resources, and how many),
which goes on to a page of its own listing each once under its service's logo, however many of its
connections read it (`protectedResources`, by its address, else its title): what whoever it is
shared with will be asked about. A gadget's page says why each is, as a tree (`resourceTree`,
plain and tested, drawn by `blocks/ProtectedResourceList`): what the gadget reads itself first,
then, under each agent it can start, gadget it uses and automation that runs it, what that puts
in scope, and last what it only read in the past (`ObserverBindingNeed.paths`, which the server
gives only for a gadget shared to use). One reached more than one way is under each and still
counted once; the routes are representative, so taking one away may leave a resource asked about.
A workspace's have no routes and stay a flat list, and so does the question itself, whose needs
carry none. They are asked as they open it (`connections/ObserverAccessProvider`,
beneath `RpcGate`, which hands every `openWorkspace()` and `getGadget()` the overseer's
`ObserverConfigCallback`), by `ConfirmAccessForm`, never in a dialog: as the page, in the pane of
the gadget being opened, which shows it while it loads (`useAccessQuestion`), or, for a workspace
where no pane is showing one of its gadgets, in the page's place beside the sidebar
(`usePageAccessQuestion`, which `_app` puts where the page or an item's own page would be), with
what it covers kept out of sight under it, the sidebar there to go elsewhere by, and Cancel. Only
before the app's frame is there (a shared link being let in by) is it the whole window. A gadget's
question is asked only in its own pane (`connections/accessQuestions.ts`, plain and tested): what
reads a gadget in the background, such as its agents' bindings, waits unasked until it is shown or
its workspace is left, and what can be asked meanwhile is. Each service once (`accessServices`, in
`blocks/confirmAccess.ts`, plain and tested), with the account everything read there is shown
with: chosen once for them all (`chooseForService`), a choice of theirs, or the way to connect
one, and what would make the one chosen do, which is asked for once, for everything the account is
chosen for (`requiredAccessFor`). Under it is what it reads, each resource once, which can be
shown with another of their accounts from the chevron at its line's end. Once they differ, the
service says Multiple accounts and each line says which, and choosing for the service again shows
them all with the one. Asked again, a resource the account was refused for says so on its own
line, with the way to switch it, and a service starts on the account that was refused for any of
its resources (`defaultChoices`). The overseer is still answered with an account for each
connection. On a phone, a card for each service instead, its account under its name and what is
to be done about it at its end, the resources chips under it, or lines where there is more than
one account to show each with. Only what is on screen asks (`openedByPath`; a link page hosts
only its gadget's admission questions, and declines any workspace-level prompt): those the sidebar and the
sweeps open in the background are refused as not asked, as is what the user cancelled, until they ask again, and
going to another workspace leaves what it asked unanswered, which is asked again on coming back; a
cancelled question is refused as cancelled (`ACCESS_CONFIRMATION_ERROR_CODES`, which the overseer
refuses the open with, naming the workspace and gadget). A gadget's loading waits on the answer as
long as it takes (`GadgetConnection`'s `waitsOnViewer`). A gadget whose open was refused with one
of those codes is `unconfirmed` (`GadgetConnection`) and says so in its pane, with Confirm access,
which asks again (`useAskAccessAgain`).

Where a gadget can't be opened, as its workspace does not let the viewer in or is gone
(`GadgetUi`'s `reason`, from the open's error code), or they are yet to confirm their access, and a
template was made from it, the top of its pane offers that (`TemplateOffer`), going to its page.
The backend tells only whoever builds in a workspace of its templates (`listBlueprints()`), so
today that is never someone who can't open the app: it is offered wherever it can be read.

What a link to an app shows someone who can't simply open it is at `/gallery/no-access`
(`?case=`, `&template=off`, development only): the real page in the app's frame, over a fake
backend that refuses or asks as the real one does (`gallery/noAccessApi.ts`): not invited, a share
link it no longer takes (`BrokenShareLink`), deleted, and shared to use with a dozen resources to
confirm, first and again after an account was refused, with the real `ObserverAccessProvider`
(given the workspace on screen as `viewing`, which the address does not say there), through to the
app, and the template offered as it would be were the backend to say so.

A workspace goes from the user's list from its page's Settings tab (`WorkspaceOptionsTab`), which
also marks everything in it read, or from the more menu (`WorkspaceMoreItems`) of its row or card
on the Workspaces page; the sidebar's menus (see The sidebar) do not remove one. Its owner deletes it (`deleteSelf`), with everything in it
and for everyone; someone it was shared with only removes it from their own list
(`dismissSharedWorkspace`), keeping their access, so that opening it again brings it back. Which
is offered is whose it is (`workspaces/workspaceRemoval.ts`, plain and tested: a workspace that
names no `owner` is the viewer's). Either asks first, in place under its button (`ConfirmMenu`, with the words of `RemoveWorkspaceDialog`, which the Workspaces page's menu opens), deleting saying
what goes and for how many besides the viewer, as far as its members are known, and that it
cannot be undone. Once done, the account drops it from the list (`WorkspacesProvider`'s feed), and
its page goes home. The `shared-workspace` scenario's page offers the removal, and
any other's the deletion: its Settings tab opens it there.

A workspace's icon is a folder with its initials until it has a look: one of the shapes
and colours of the shared API (`WorkspaceLook`), named and filled by
`components/workspaceLook.ts`. The look is the workspace's (`WorkspaceMetadata.look`), the same
for everyone who sees it, as its title is. Nothing guesses one: every workspace starts as the
folder in the page's opposite, so that a list of them is not a mix of shapes and colours nobody
chose. On its page the icon is a button, as its title is a field
(`WorkspaceIconPicker`): it opens a menu of the shapes and, under them, the colours
(`DropdownMenu.SwatchGroup`), which stays open beside the icon so that each choice is seen on it.
A choice is sent to the workspace (`useSetWorkspaceLook`, `Overseer.setLook()`), shown at once and
put back if it is refused. A shape or colour the app does not have is drawn as the first.
Whatever draws a
workspace's icon is given its look with its initials (`useWorkspaceLooks`), so that it is the same
in the sidebar, the lists, a header and a filter.

`WorkspaceIcon` draws a shape as layers, each rounded, with the letters on what looks like the
middle of the layer they are on: say where that is for a new shape (`label`), and size it to weigh
what the others do. The letters are on its lightest layer and what is behind that is darker, in
both themes and in every colour. `workspace-icons/` has each as an SVG, beside the folder's
`workspace.svg`.

A gadget has an icon of its own, of another kind, so that the two are told apart where they are
pinned side by side: a workspace's is a solid shape with letters on it, a gadget's is a glyph in
line (`GadgetIcon`), on a tile of its own where it is pinned (`AppPinIcon`). It is one of fifty
pictures (`GADGET_ICONS`), each of them one of the Hugeicons the rest of the app is drawn with
(`components/GadgetIcon.tsx` says which, and draws the two the set has none good enough for, in
its manner), in the colour of the text it is in or, once one is chosen, in one of a workspace's
colours as a line (`--color-gadget-*`, each deeper than the fill on light and lighter on dark, as
a thin line of the fill's own colour is faint on a tile). The
look is the gadget's (`GadgetSummary.look`), the same for everyone who sees it: the agent that
creates a gadget says which picture, and no colour (`createGadget`'s `icon`), whoever may rename
it may change either (`GadgetClient.setLook()`), and one with none is drawn as its format, or as
an app (`gadgetLookOf`). Whatever draws a gadget from something other than its own summary takes
its look from `useGadgetLooks`, which has it as the library does now: a pinned tile, a card in a
chat, search, the tab beside a page. It is changed where a workspace's is, on the icon at the top
of the gadget's settings (`GadgetIconPicker`), which Change icon
goes to with the picker already open (`pickingIcon` in the route's state), from a pinned
gadget's menu and from an output's more menu in the Library. A new picture is a glyph of that set
that is still itself at the size of the rail's tile (14px) and weighs what the others do, and a
format's own glyph where it pictures one; check it beside the rest in the gallery (Workspace icons).

Pages other than a chat (`PageLayout`) float their header over the content, unfilled, with the
content fading under it as a conversation's does (`.chat-fade`).

## Beside the page

Files and outputs open in a second card beside the page (`SplitLayout`, which `AppShell` lays the
page out with). Several can be open, one of them shown; the rules for that are plain functions
(`aside/asideTabs.ts`). A chat does not open anything itself: it says what was asked for
(`ChatPane`'s `onOpenAttachment` and `onOpenOutput`), and whoever lays the page out keeps what is
open (`useAsideState`) and hands the ways to open it down (`useAside`). It stays open from one
page to the next.

The pane can be put away with things still open in it: by Hide in the size menu at the end of its header, or by
dragging the gap far past the pane's narrowest, where the pane dims to say that letting go closes
it. It goes at the width it has then, with what is in it keeping that width and sliding out under
the edge, and opens again as wide as before it was dragged. It is only ever opened on something:
there is no empty pane to pick from. Opening something shows it (the library's picker, an app
card, a row, a link, or the edge, below), and closing the last thing open puts the pane away with
it.

Dragged the other way, until the page is all but gone, the page dims to say that letting go expands
the pane (`SplitLayout`'s `onExpandAside`, given where something is open beside a chat or a
workspace's page), and so do a step wider than its widest from the keyboard and Expanded in the size menu. It is a
size, not a place, so the address stays the page's and the pane has the page's
version still, a chat's changes and all, with the page kept under it (`asideAlone`). Left behind
with the page, as full screen is. Side by side, in the size menu, puts the page back. With the page gone, the header
starts with an icon button that puts it back (`ArrowRightFromLineIcon`), the same over a chat as
over a workspace's page, labelled for the one it is over (`SidePane`'s `besideChat`: "Show the
chat" or "Show the workspace"). It is not a Chat menu, as the page it took the room of may not be a
chat. It is as wide when it comes back beside the page as before it was dragged over.

With the pane away, what the page's workspace has made is offered along the page's far edge, as a
Mac's dock offers apps (`SplitLayout`'s `asideChoices`, drawn by `LibraryRail`), beside a chat, a
new chat or a workspace's page alike: an icon each, all of them, latest first, as close together as
the window's height needs, keeping some room spare for those that grow when there are many. A
pointer near the edge (the last few pixels of the page, below the header and clear of the window's
foot) moves the page in a little to show them in room of their own, as if they were under it. The
icons magnify about their middles towards the pointer, pushing the others apart, the one under it
staying under it, and no further than the room's ends (`layOut`); each has its name beside it over
the page, as a tooltip, smaller and cut shorter in its middle with distance, as Finder cuts a name
(`fitMiddle`, measured, and written into the bubble rather than rendered as the pointer moves),
going, fading and tucking in towards its icon, before it would keep fewer than two characters
either side of its ellipsis. Clicking one shows it. Once out it stays for a pointer anywhere by
it, over the end of the page too, so that what moved in with the page, such as its scrollbar, is
reached there. Tabbing to it brings it out too, the focused one magnified as if pointed at, with
Up, Down, Home and End along it. As the pane is put away the page stops a little short of the edge
and the icons are out for a moment, with no names, to show where it went. Each time, the page
comes back over them, which cut them off at its edge as it does (`covered`). It is not pulled out,
and the gap there is not a divider. A narrow screen has nothing at its edge: the chat header's
picker is the way there.

A workspace's page (`/workspace/<id>`) has the aside as a chat does (`?open=`): what its Library
tab lists opens beside it, as the workspace has it, with no chat's changes, and what it has made
is offered along the edge the same way. What the workspace has made stays beside the page from one of its pages to
another (`carryAside`): from its own page to a chat or a new one, and back by the workspace's
crumb or the sidebar, so that the same output is in sight from one chat to the next. A file is its
chat's, and is left there.

What is listed beside a chat is everything its workspace has made
(`useChatLibrary`): the library (`useLibrary()`, the app's one outputs feed), and what the chat has
made or worked on that the library does not have yet (a gadget still to be accepted, a worktree),
as far as the conversation is loaded (`chatAsideItems`, from its rows). A file shown beside the
chat is named from its message where that is loaded; one opened from a link alone is looked up
first (`Overseer.getChatAttachment()`), for its name and type and where its bytes are. The actions the chat waits on are the
workspace's pending ones (`Overseer.listActions({ filter: 'pending' })`, every page, kept up by the
actions subscription) that name the chat (`ActionLogEntry.chatId`); those whose messages are not
loaded are shown first under the conversation. A connection or web fetch request it waits on is in
its history: where the metadata says it waits (`AiChatMetadata.awaitingDecision`) and neither a
pending action nor a loaded request explains it, `ChatSession` fetches the history back until one
is loaded or there is no more, in as few reads as the workspace allows, once a load. Its own
metadata, on opening, reconnecting and before keeping changes, comes from
`Overseer.getChatMetadata()`: no chat reads every chat in its workspace to find itself.

The card (`SidePane`) is a header, then what is shown on a tinted surface that fills the rest of the
card out to its sides and bottom, with rounded top corners and a line along its top only. The header
starts with the name of the one shown (`SidePaneTitle`). Beside the page, where it has anything to show,
that name comes after the library's button (`choices`, `LibraryPicker`): its icon, how many there are and a
caret, which opens to all of them under a field to find one by (`OptionPicker`),
the one shown ticked, to show another. The picker is with the library, so there is only ever one: in the
pane's header while the pane is open, beside a chat as much as anywhere, and at the end of a chat's header
(`ChatLayout`'s `headerEnd`) while it is not, as the sign that the library is there. It slides from the one to
the other as the pane opens and is put away (`LIBRARY_PICKER`, a `HeaderBubble` name, which carries on from
one still on its way out with its pane too). With nothing in the library, once it is read, the button is drawn disabled
but stays focusable, and pointing at it, focusing it or clicking it says so in a tooltip, opening no menu. The way to its code is always in more ("Show the code", or "Show the gadget" back), never in the
header. At its far end: who else has the workspace
open, more (its own page, reload, its settings), the Share menu where the one shown can be shared, or else a link
to copy, and its size. Beside the page that is one menu, last of all, of the sizes it can have, each with the
icon of how it lays the window out, which the menu’s button shows of the one it has, before a caret, ticked in the
menu: Side by side, Expanded (all of the page's room) and Full screen, and under a line Hide, which
puts it away. As the page it has the one other size, so a Full screen button. Going to its own page goes somewhere, so it is in more. Where the header is crammed (narrower than `CRAMPED_BELOW`,
measured, as the menu is drawn outside it) Share is in more instead, first in it as a submenu of Invite user and Create blueprint, and the name is
left the room. The bar at the top of the surface, in the middle, pushes the
header up out of the way and pulls it back down (`Grabber`); clicking it does the same. People
pull down on it whatever it does, so with the header all the way out a tug down stretches the
header a little and rolls it up when let go, however short the tug, or at once at the most it can be
pulled (`TUG_AT`), as a cord is pulled, while pulling up still follows the finger. Its bar is
the divider's pill, always out and staying put: it grows, darkens and springs as the pill does when
taken hold of (`pill.ts` holds what the two share).

A gadget runs live in the pane (`GadgetConnection`, plain and tested like `ChatSession`): its UI
code is loaded into a page for a sandboxed frame with no origin (`gadgetSandbox.ts`, ported from
`workshop-frontend`'s `GadgetUI`; the shared `prepareUiPage` turns its bundle into modules), and
the page is connected once it asks, with a port it posts, to a `GadgetFrameRoot`: the gadget's
server side and the app as its host (`GadgetHost`), and what the page's runtime reports, its
console and Escape. A UI of modules is started by `main(gadget, host)`, and a legacy one gets
`gadget` as a global. Only messages from the pane's own frame are listened to. Beside a chat, a
gadget shows that chat's proposed changes; anywhere else, as it is kept, so that its own page loads
it again. It is loaded again when its code changes: a
change to its files in that chat, the chat's changes being accepted or thrown away, or its head
moving. A burst of edits loads it once, and the page shown stays until the new one replaces it. Only
the one shown is connected: going to another tab and back starts it over. Gone to another chat, or
a page with none, with the same gadget beside it, the page stays as it is, still connected, where
neither chat has it on its branch (`AiChatMetadata.branchGadgets`), as it is the same gadget there
(`GadgetConnection.showWith`); otherwise it is loaded again, the page shown staying until the new
one replaces it. What a page kept that way logs goes to the chat it is beside now. Its page's
`host.openAgentChat(token)` goes to that run's chat (`aside/agentChat.ts`, looked up among the
workspace's runs), with the gadget kept beside it but on a narrow screen, for whoever builds in its
workspace and only while the gadget is in sight, not behind its code or settings, when asked and
once the run is found.

A gadget's page says where the user is in it, and is sent back there (`GadgetHost.reportFocus`
and `onNavigate`, whose contract with a gadget's code is `plans/focus-tracking.md`'s; the old app's
`GadgetUI`, `useFocusUrl` and `usePaneFocus`, ported as plain classes, each tested). The host
checks what the page sends by hand and says what it dropped in the page's console, which the
gadget's agent reads. `FocusRelay`, one for each `GadgetConnection`, passes each report on to
whoever keeps the spot (`keepFocus`) and sends each page there as it registers, which is the whole
of how a gadget is where it was left once its code changes or the app is loaded again: a page's
sends never overlap, one replaced while it waited is skipped, and one that fails or that the page
says no longer resolves clears the spot, unless anything has happened since. `useGadgetFocus`
(in `AsidePane`) keeps the spot in two places. In the address, as `?at=` beside `?open=` and on a
gadget's own page (`AsidePane`'s `spot`, `useSpotAddress`; `validateSpotParam` and `spotFor`, so it
goes with what it is a spot of): `FocusAddress` writes a report at once after a quiet spell and
a burst at most every 300ms, in place, never as a step of the history, and tells its own writes
coming back from the address being set any other way (a link, a sent message's focus, Back),
which is when the page is sent there (`sendTo`). The old app's addresses carry it both ways
(`legacyTarget`, `classicRoute`). And for the composer (`aside/PaneFocus.ts`, the app's one
`paneFocus`, as there is one pane): the gadget shown, once its workspace has said it is one
(`GadgetSnapshot.title`) and until it says the gadget is gone, as when someone else deletes it,
since a message that names what the workspace does not have is refused whole, with the spot its
page last reported or the one a sent message's focus sent it to, as an offer the next message may
take (the composer's part is under Page headers).
Putting the pane away withdraws it, but on a narrow screen. The address names no spot on a page
come to with nothing said, such as another chat with the same gadget beside it, so where each
gadget was left is also kept for the visit (`leftAt`): its page starts there, and says so, which
writes the address. Where the gadget is still running, as from its own page to a new chat beside
it, the address is told again where it is. `useGadgetFocus.browser.test.tsx` runs it in a real
frame. The scripted chats' gadget says which task the viewer is at (`MockGadget`'s `UI_CODE`).

Someone a gadget was shared with to view only (`CollaboratorGrant`'s `mode: "view"`) is shown a
static snapshot of it in the same pane (docs/sharing.md, "Static snapshots"): unless the
workspace is listed as one they build in, each open first asks `isViewOnly()`, and opens a gadget
they may only view with `getGadgetSnapshot()`, mainline only and told it is a snapshot, and any
other live through `getGadget()`. There is no fallback between the two: a live open whose
verification fails or is cancelled stays live, offering only to try again. A snapshot is said in
the pane's header (`SidePane`'s `snapshot`: a Snapshot badge, with when it was taken), and taken
again from more in place of Reload (`refreshSnapshot`), its page starting over on the new copy; it
offers no exports, which are the live gadget's.

Code, a gadget's or a worktree's, is shown in CodeMirror (`components/CodeEditor`): found
with the app's own find bar and go to line (`codePanels`), folded, its indentation guided, lines
picked from the gutter for a link to them, and its scroll kept per file. Its colours are the
`--color-code-*` tokens of `theme.css` (`codeEditorTheme`), so it follows the theme with no
script, and a language's parser loads the first time a file in it is shown (`codeLanguages`).
Every `@codemirror/*` package must resolve to the one `@codemirror/view` that `workshop-frontend`
uses too, or the editor's extensions fail its `instanceof` checks: check the lockfile after adding
one. `CodeBrowser` lays it out by its own width (container queries, not the window's): the files
as a tree beside the code (`CodeFileTree`, arrow keys and all) from 56rem wide, and under that a row
of tabs along its top (`CodeFileStrip`, with Go to file before them, New file after and the shown
file's menu inside its tab, which `CodeFileMenu` shares with the tree; a new file is a tab at once,
after the others, with its name typed in it until Enter, and a file is renamed in its own tab; the
tree does the same in a row at the end of its folder, both by `useCodeNaming` and `CodeNameField`).
The code is not a card on the surface it is on: a line (`kumo-contrast` at 12%, stronger than the
hairline, so that the files read as apart from it) sets it off from the files: under the tabs where
they are along its top, and beside it where they are the tree, never both. Its controls are the
app's size (`--control-size`, `--control-text`), and nothing in it is under `text-sm` but a key
cap or a change's letter. Cmd or Ctrl with P to go to a file (`CodeQuickOpen`), and a status line. Its
history (`useCodeHistory`, `getCommitLog()`) lists each time the code was kept; picking one shows
only what changed then, each file as a diff from the commit before (`@codemirror/merge`, unified
first, or side by side for as long as the file is shown), with what was compared over it and the way back. Reads are
kept by commit, which never changes (`gadgets/codeReads`). A gadget's first commit, which it was
made with and is empty, is not listed.

A gadget's code is edited in one of two ways, by where it is shown (`GadgetCodeView`), both with
the same file actions: what is typed, and its files made (a `/` in the name makes folders),
renamed or moved, duplicated, deleted and put back from the tree's ⋯ menus and +. Renaming or
deleting the file the gadget is built from (`client.*`, `server.*`) asks first, in a dialog
(`CodeFileCautionDialog`, held by `CodeFileMenu`, so that the tree and the tabs have it alike) that
says what stops working, and the menu says nothing of it. Undo is per file and outlives switching
files (`historyKey`). Nothing can be edited while a past version is compared, and a worktree's
code stays read only.

Beside a chat it is the chat's code, and there is no Save: what is typed goes straight into the
chat, and keeping the chat's changes is the only step, as in the old app. `chat/code/` holds it,
plain and tested, with no React: `ChatSession.holdCode()` makes a `ChatCode` (`useChatCode`), fed
the history back to the last keep, however far back that is, in pages as large as may be
(`epochCode`), and each row of the chat's change stream as the
server took it (`changeStream`, which waits out gaps and finishes a keep's last rows before the
next generation), with what is edited here on top (`localEdits`): one change sent at a time, as it
was should it fail, and moved past everyone else's with the shared `transformCodeChange`. Its first edit to a gadget declares the commit it is shown over as its pin.
The client never holds the chat's files: the changes compose without them, and a file's text is
read at its commit only as it is shown (`useChatGadgetCode`, `gadgets/chatCodeFiles.ts`), with the
changes on top. What the chat changed, compared with what it last brought in (the pin's
`mergedCommit`), is listed over the tree as Changes, and a file that changed shows as its change,
in one column, as soon as it does, typed in there too: the editor takes the diff on in place
(`CodeEditor`), so typing in a file that this makes a diff keeps the caret, focus and undo, and,
unlike a file opened as its diff, folds nothing away; the status line says it is only in the chat until kept
(`gadgets/useLiveCodeEditing`). The editor reports each edit as CodeMirror's ChangeSet, which is
the wire's `TextChange`, and takes text from outside in as the span that differs, so that the
agent's or someone else's edits never move the caret. An edit is over what was drawn
(`ChatCode.shown`), so what arrived before it was drawn is moved past it; one that cannot be taken,
as when the agent began meanwhile, is undone in the editor. It can't be edited while the chat's agent
works. One not sent while the conversation reconnects is tried again as long as that takes, without
saying so; one refused is tried three more times, waiting longer each time, and then what was
edited is undone and that is said, and the chat read again, as edits lost with the chat's changes are: discarded, or not
matched, where the stream started over from the history, as after waiting too long for the last
rows of a keep. Only what the server cannot have is said to be lost: what was not sent yet, or was
refused and waits to be sent again, and what was on its way only once the server says it did not
take it. A page of the history that could not be had is read again a while later.

On the gadget's own page it is as kept, and is edited as `plans/code-editing.md` designs it: a
draft per gadget and account (`gadgets/codeDrafts`, tested, kept for the tab's life, so another
account signed in in the same tab finds none of the last one's, a `beforeunload` warning
while any is left) that is saved or discarded by hand, never on its own. Each file of it is dotted
in the tree and quick open, and the status line counts it beside Discard (which asks) and Save.
Saving (`gadgets/saveCode`, tested) reads the head first and stops, naming the files, where someone
changed one the draft changed since it was read, offering to discard the draft's or save it
anyway; otherwise it is one `submitCodeChange` of whole files (`toChange`), pinned at the head,
then `mergeChanges`, through the last chat this device made for it (`prefs/editChats`) while it
can take it, else a chat made with the agent off, saying what was edited, titled "Edits to …". A
stale keep is taken back out of the chat (`revertChanges`) and checked again, once
(`gadgets/useCodeEditing`). The scripted chats' server keeps a chat's code as the real one does
(`chat/mock/MockChatCode`), so the `output` scenario's gadget can be edited beside its chat and on
its page, and its scenario menu has someone else change its client.js, for a conflict; the gallery
has each state.

A worktree (a repository an agent checked out, `WorktreeSummary`) is shown as its code
(`WorktreeView` over `CodeBrowser`, read by `aside/useWorktree`): as kept (`pinBase`), opening on
everything its agent changed since it was made (`baseCommit` to `pinBase`) where there is any,
which leads its history, then its agent's commits (`getCommitLog` from `headCommit`, back to
`baseCommit`). The `worktree` scenario plays one, and the `output` scenario's gadget has a history
of its code to view.

A file is shown as what it is (`aside/filePreview.ts`, tested; `FileView` draws each kind): an
image, audio, video, Markdown, and text or code as written. A PDF is drawn page by page with
pdf.js (`PdfPreview`), white sheets on the pane as a Word document's are, each drawn only while near
the screen and given up again far from it, with its text laid over it to select and find
(`pdfTextLayer.css`, pdf.js's own rules) and its web links followed. A Word document, PowerPoint
deck or Excel workbook (the Open XML formats only) is drawn in its own layout from its bytes, and a
CSV or TSV as a grid (`blocks/file-preview/`, `DrawnPreview`): read
in a worker (`officeReader.ts`) by `@gadgets/office-content`, so a crafted file stalls only the
worker, and each previewer loaded on first use. A file's tile in a message or the composer shows a
glimpse of its first page, slide or sheet, or of a PDF (pdf.js) or text, made once the tile nears
the screen (`useFileThumbnail`); a message's tiles fetch through `ChatSession.attachmentContent`,
which reads no file over 16 MB for that (its tile keeps its icon) and keeps the last few within a
budget of 64 MB. Opening a file reads it on its own, whatever its size. A Google file sent as a file
is not drawn: it opens in Google (a connection to one is, below). Anything else offers its download, which the pane's more menu has for every file. The bytes come
inline with the message or are read through the chat it was sent in (`chat/readAttachment.ts`: as
a stream of its blob, `Overseer.readBlob(oid)`, which has no limit on its size, and only for a file
from before files had blobs whole, by `getChatAttachmentContent()`, which refuses a large one), so a file's own page
needs `?chat=`. What the browser is given to show is never typed by the file's word alone: only
the kinds a browser displays without running anything are, a PDF must start like one, a page is
shown as its text, and a file that says nothing is told by its first bytes. Images, here, in a
message and in the composer, are raster images (`files/rasterImage.ts`) from object URLs, and SVGs
(`files/svgImage.ts`), only ever in an `<img>`, which runs no script and loads nothing from
elsewhere. An SVG is still a page, which from a `blob:` URL of the app's origin opened in a tab of
its own would run as the app, so it is given from a `data:` URL, which has no origin
(`hooks/useImageUrl.ts`). Downloads are typed as plain bytes, so they are saved rather than opened.

Full screen has the pane fill the window to its very edges, with no frame or corners, over the
sidebar and the page, which are made inert: beside the page, expanded or not, as much as as the
page, from the size menu beside the page and a button of its own as the page, and left behind with the page. The card leaves its place (which is
kept, to go back to) and grows to the window's edges by animating the edges themselves, not a scale,
so the gadget is laid out at each size rather than stretched, and its frame is never moved in the
document, which would reload it. Escape leaves full screen, also from inside the gadget, whose page
passes the key on.

The header then has what it has out of full screen but for Chat: the way out is the size menu,
or the button, that full screen was gone into by. The header is put away and had back by the bar as beside the page; doing so squares off the surface's top corners
as it goes, so they are square at the window's top. Gone into full screen, it goes away by itself
after a second, the once: brought back, it stays, and leaving full screen brings it back if it went
by itself and nobody has taken hold of the bar since. Taking hold of the bar in that second is
choosing for it. While the header is away the bar fades out, and comes back as the pointer nears
the window's top (100px, `usePointerNearTop`) or the keyboard comes to it. A gadget's frame keeps
its pointer from the app, so its page's runtime says where the pointer is over it, at most once a
frame (`pointerAt`), which only shows the bar.

The sidebar is expanded, collapsed to a rail one button wide, or hidden, and `AppShell` owns
which (it hands `collapsed` to whatever draws the sidebar). Its gap dragged well past the
sidebar's narrowest collapses it to the rail, and dragged back out expands it. Between the two,
the width springs across the jump, and what was in the sidebar fades out, keeping its width,
before the other fades in and comes into focus; never both at once. Dragged narrower than itself,
the rail does not resist or squeeze: it keeps its width and follows the pointer out under the
edge. Well past, it dims and is hidden when let go, the way the aside is put away, and is had back from the
window's near edge by a handle there: clicking it shows it as it was,
and pulling it out brings the rail out first, then the sidebar past the rail. The arrow keys on
the handle step through the same: narrower than its narrowest collapses, and the rail hides.

The gaps after the sidebar and between the two cards are dragged to resize (`ResizeHandle`). The
handle only reports what is asked of it; whoever places it owns the size and its limits, as a
motion value so that dragging renders nothing again. Past a limit a size resists and springs back
when let go (`resizing.ts`).

Scrollbars have no track (`styles.css`): left to the system, pointing at one widens it into a
rail down the side of what is scrolled. And they are kept out of sight while the panes move, and
while the pointer is in a gap between them (`useScrollbarsAway`): as a pane is resized or slides
away, what is in it scrolls to keep its place, and the system would show the scrollbar for that,
as it does for a pointer that is only beside one.

### A connection beside the chat

What a chat's actions change through a connection whose gatekeeper draws what it reaches
(`describe().hasGadgetUi`, asked once per connection, and a few times more, further apart, where it
refuses, as its service may only be slow, `useConnectionPreviews`; an action that names
the item it changes, `ActionDescription.location`, is itself the offer of that item) opens beside
the chat as a connection item (`connection-<id>`, or `connection-<id>:<anchor>` for one file of a
folder): a Google Doc, Sheet or Slides deck drawn by its gatekeeper's own code in the gadget
sandbox (`ConnectionPreview`, `getUiBundle()`), read-only, through a session to the connection
(`connectToGadget()`, on the chat's branch only in Fork) that shows the changes waiting on it
marked, and told to read again (`{ type: 'refresh' }`) as the actions on what it draws change.
Saving what a connection was to create (`ActionLogEntry.creation`, approved) restarts the
connection, which ends its sessions without them saying so: the preview is loaded again then,
once for the one approval, the page staying until the new one takes its place, through the wait
where the connection is held back until its workspace restarts (`pendingRestart`). So
whoever reviews a change sees it in the document rather than imagining it from a diff, and whoever
works on a document sees what it says without another tab. It is not edited here: the pane's menu
opens it at its service (a file made in the chat at the address its saving gave it, which the
changes made to it before have none of: the action that made it says it, and so does the
workspace's connection, `drawnWith`), and the frame has no way out of its own. Ways in: an action card's resource, a request's row in the Keep card, the
library's picker beside the chat, and by itself, the first time a chat changes a thing while it
is open, as the change is queued. That is on the terms a new gadget opens on, which is shown when
it is made and not when it is changed again: once, so not for a later change to the thing, nor to
one the chat had changed before it was opened, nor to one that gave way to something made after
it; in Auto as in Review; the later of the two where both come together; and one that Auto applied
before its connection said it draws it as any other (`useOpenNewOutputs`, `NewToShow`). A file and
a gadget are to open alike: a change to when one opens is a change to both. Answers stay
in the chat: the Keep card is the one place a change is approved or denied. What an applied change
did cannot be drawn, as a read shows what is saved; its action card's fields stay the record of it.
The `doc-edit` scenario has one.

The library beside a chat lists such a connection only while a change of the chat's waits on it
(`listedBesideChat` over `chatAsideItems`, in `useChatLibrary`), with what the workspace made.
The workspace says every action that waits, however far back, so the list is the same however
much of the conversation is loaded; what the chat changed and kept, or was sent and has not
changed, is not listed, as nothing says which chat can reach which connection but the messages
themselves, which are not all loaded. Those are opened from where they are in the conversation:
an action's card and the keep card beside the chat, the pill of the message one was sent with at
its service. Whatever is shown is
described all the same (`ChatLibrary.known`): by the chat's own rows, or by the workspace's
connections (`connectionItems`), which say how each is drawn and where it is, read beside a chat
alone (`useWorkspaceConnections`) and again when the chat has seen another made
(`connectionsSeen`: sent with a message, or asked for and set up), as nothing says when one is.

## On a narrow screen

Narrower than `md` (`hooks/useNarrowScreen.ts`), such as a phone, there is room for one thing at
a time, and `_app` lays the frame out with `NarrowShell` instead of `AppShell`: edge to edge, with
no cards, clear of the system's safe areas. The pages are the same, home included. The sidebar is
beneath the page, on the backdrop. On the pages it goes to (home, a workspace, Library,
Workspaces and Connections), a button at the start of the header (which leaves it the room, `--header-lead`)
moves the page aside to the far edge, where what stays in sight of it is tapped to put the sidebar
away again, as is Escape. It is not swiped. Going anywhere puts it away: like full screen, it is
left behind with the page. A page further in goes up to one of those by its header: a chat, one
about to be and a chat's settings by the workspace's crumb, and an item's own page by its own way
up, to the chat it was shown from, the Library page it was opened from (`fromLibrary`), or else
its workspace's library. The workspace page's New chat is its icon alone. A field's text is 16px
at least there (`max-md:text-[16px]`, Kumo's `text-base` being 14px), or iOS zooms the page in
when it is focused: the composer and its measuring copies, and the sign-in form. Keep to it for
a new field.
Everything fully rounded is 44px there rather than 36px, for a thumb, from the `--control-*` sizes
in `styles.css`, and what a menu opened from one holds grows with it from the `--menu-*` sizes
(`DropdownMenu`, `OptionPicker`): 48px lines of 16px text, their icons, labels and the room at
their ends. Size anything new in a menu by them, not by Kumo's text sizes.
The composer's return key is labelled for sending (`enterkeyhint`), as Enter sends; the ✓ iOS
puts over its keyboard only puts the keyboard away, and nothing a page does makes it send. An
on-screen keyboard makes the page shorter on Android (`interactive-widget` in `index.html`), and
the app's frame is held to the page's height (`max-h-full` in `routes/__root.tsx`), which viewport
units alone take no account of, so
the composer sits above it. A phone reaching the dev server by its address has a page that is not
served securely, which has no `crypto.randomUUID()` and no clipboard: make ids some other way.
A named header bubble that carries on from one elsewhere along the header slides over from there.

What is beside a chat on a wider screen comes over all of it from the far edge, as the page moves
a little aside beneath it, from the chat header's library picker, as there is nothing at the edge
to tap. It goes by a back button at the start of its header. Neither is swiped: the system's own gestures at the
window's edges, such as Android's back, would take the swipe. Everything here that moves on its
own after a tap (the sidebar, the page, the aside) is the browser's own animation of `translate`
(`NarrowShell`'s `useSlide`), never a value moved from script each frame, which Chrome on Android
plays at 60 Hz once the finger has lifted, whatever the display's rate. Going to a chat does not bring
back what was last shown beside it, which would cover the chat. `SidePane` (`narrow`) is then as
big as it gets: it does not expand or go full screen, and the step down is that back button. It
fills the window, so the bar squares off its surface's corners as in full screen. The scripted
chats (`/mock/*`) are laid out the same way on a narrow screen.

## Feedback reports

Report feedback is what Feedback in the user's own menu, after the settings, opens, filed from
where the menu is (the workspace open, its chat, and the gadget beside it or on its own page); it
is also on the Feedback page, as a general report, in a workspace's more menu on the Workspaces
page, and in a workspace's Settings tab. Each asks `FeedbackReportsProvider` for the one dialog
(`ReportFeedbackDialog`, `useReportFeedback`), as a menu's content goes when it closes. The report
is filed first and stays filed; its images and the grant follow (`fileFeedbackReport`, plain and
tested), and what failed is said beside the confirmation. Images are captured from the tab
(`captureTab`), picked, pasted or dropped, and one over the bound is re-encoded (`reportImage`).

The dialog says what admins may read of content with the report (`reportOffers`), from what each
entry point says the viewer is to the workspace (`reportAccessOf`: its owner; an editor, unless
only its owner adds people to it; or neither, as of one that is not read yet). Where the
deployment lets no content be read it says nothing. In a workspace its owner or an editor gives
that workspace's content with the report, for the grant's lifetime, and anyone else is told it is
not theirs to give. All of the reporter's workspaces are a checkbox, unticked, outside a
workspace. Whoever gives a workspace's content is shown what goes ("Give admins access to"): an
editor its content, the one choice, and its owner that, chosen as the dialog opens, or all of
theirs, which gives the account-wide grant alone, as it covers the workspace and a report shows
one grant.

Filed from a workspace, the dialog shows the user's reports about it, closed ones too, as a row of
pills (`FeedbackReportPills`) from the newest page of their reports (`feedbackAbout`, plain and
tested), so that one already filed is seen before another: the provider reads it once as the
dialog opens (again over a new connection only where the read failed), the row's place is held
meanwhile, and a read that fails is said in a line and holds up nothing. A pill opens its report on the Feedback page (`/feedback`, as the old app has it,
`?report=` the one open), and the dialog's Feedback, which says how many reports hold a reply not
yet seen, opens the page. With text or images drafted both open in another tab, so that the draft
stays; while the report is sent neither is a link.

All of it, the admins' Reports part included, shows only while `useFeedbackReportsShown()` says the
deployment and the user's `feedback-reports` flag allow it (see docs/feedback-reports.md).

The menu says how many reports hold a reply not yet seen, as a dot on its button does; the provider
reads that count on each connection, each minute the page is in sight, on coming back to the window,
and after filing or opening a report (`useFeedbackReportCount`). On a narrow screen the sidebar
stays behind the dialog, so that focus goes back to the menu, and is put away as the dialog goes
to the Feedback page (`report`'s `onLeave`). The page (`useMyFeedback`, ported) lists the reports a
page at a time beside the open one, one at a time on a narrow screen: its public thread
(`FeedbackThread`, which the admins' part shares), where they reply, and the grant given with it
(`FeedbackGrant`), which `changeGrant` (plain and tested) renews, ends or gives again. A
workspace's grant is one for every report that shows it, so ending it from one ends it on all;
Renew and End read the workspace's grant first and change nothing unless it is the one shown, and
Renew of one that has ended sends its end again.

## Icons

Icons are Hugeicons, the free set (`@hugeicons/core-free-icons`), never Phosphor. Each one the app
draws is a component in `components/icons.ts`, named as in Hugeicons and made by `@gadgets/ui`'s
`hugeIcon`: import it from there, and add a line there for a new one. It is drawn as Phosphor's were,
1em unless a class sizes it, in the text's colour, with a `weight`: `regular`, `bold` (small marks
such as carets and closes), `fill` and `duotone`, which the free set lacks and `hugeIcon` draws from
its lines. Kumo's own components still draw a few Phosphor icons inside them. The one icon of the
app's own is `components/AgentIcon`, the Workshop's cloud in the icons' line with its sparkle solid
in it, drawn from the mascot's shapes: an agent among other icons, as in the + menu, where
`AgentMark`'s solid cloud would sit heavy.

## Theming

This app restyles Kumo at the token level, in `src/theme.css` only. That is a deliberate departure
from `workshop-frontend`'s ban on token theming, which predates this rework. Components and blocks
use Kumo semantic tokens (`bg-kumo-canvas`, `bg-kumo-base`, `ring-kumo-line`) and never colour
literals. Wrap a Kumo component only for what tokens cannot change, such as sizes and hit targets.

- Page backdrop: `kumo-canvas`. Content card: `kumo-base`. The composer: `kumo-elevated`.
- Dark follows the system: `index.html` sets `data-mode` on the root before anything is drawn, and
  keeps it in step. The shared tokens are `@gadgets/ui/styles.css`'s, and this app's own are in
  `theme.css` over them; each is a `light-dark()` pair, and the rules that derive dark from light
  are written at the top of the shared file. Keep to them, so that what matches in light matches
  in dark.

## Shared components: `@gadgets/ui`

The components this app shares with the Context Library's app (buttons, lists and their view,
menus, dialogs, the page layout, settings rows, motion) live in `@gadgets/ui`: a change to one goes
there, as `packages/ui/AGENTS.md` describes, and a new one starts here until a second frontend
needs it. Shell and layout code is expected to stay here. The app gives the package what it keeps
for the user, in `main.tsx`: the motion level (`provideMotionLevel(chosenMotionLevel)`, from
`prefs/motion.ts`) and where each list's view is kept (`ListViewPrefsContext` with
`keepListViewOnDevice`, from `prefs/listView.ts`). `styles.css` imports `@gadgets/ui/styles.css`
after Tailwind, with `packages/ui/src` as an `@source`.
