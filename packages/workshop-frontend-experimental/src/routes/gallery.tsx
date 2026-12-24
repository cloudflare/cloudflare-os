import { useRef, useState } from 'react'
import { createFileRoute, Link } from '@tanstack/react-router'
import { Checkbox, Input, Tabs } from '@cloudflare/kumo'
import {
  ArrowLeft01Icon, DashboardCircleIcon, FileTextIcon, Logout05Icon, PlusSignIcon, Presentation01Icon,
  Search01Icon, TableIcon,
} from '@/components/icons'
import { GADGET_ICONS, ICON_COLORS, WORKSPACE_ICON_SHAPES, type GadgetLook, type WorkspaceLook } from '@/prefs/preferenceFields'
import { Composer, type ComposerHandle } from '@/blocks/Composer'
import type { DraftFormat } from '@/blocks/composerDraft'
import type { ComposerCommand } from '@/blocks/composerCommand'
import type { ComposerConnection } from '@/blocks/ComposerConnectionLines'
import { ComposerAttachmentTray } from '@/blocks/ComposerAttachmentTray'
import { ChatListItem } from '@/blocks/ChatListItem'
import { ChatStart } from '@/blocks/ChatStart'
import { shortcutKey, type StartShortcut, type StartShortcutChoice } from '@/blocks/StartShortcuts'
import type { ComposerAttachment } from '@/blocks/useComposerAttachments'
import { Avatar, Banner, Button, ConfirmMenu, DropdownMenu, type DropdownMenuProps, MemberListItem, Switch, Tabs as PageTabs, Tag } from '@gadgets/ui'
import { OUTPUT_ICONS } from '@gadgets/workshop-shared/api'
import { AppPinIcon } from '@/blocks/AppPinIcon'
import { GadgetIconPicker } from '@/blocks/GadgetIconPicker'
import { WorkspaceIconPicker } from '@/blocks/WorkspaceIconPicker'
import { GadgetIcon } from '@/components/GadgetIcon'
import { GADGET_ICON_NAMES, gadgetLookOf } from '@/components/gadgetLook'
import { WorkspaceListItem } from '@/blocks/WorkspaceListItem'
import { MessageBubble } from '@/blocks/MessageBubble'
import { Sidebar, type SidebarActions, type SidebarChat, type SidebarPin, type SidebarWorkspace } from '@/blocks/Sidebar'
import { LibraryRow } from '@/blocks/LibraryRow'
import { appPinSource, PinDragProvider } from '@/blocks/pinDrag'
import { appPinKey, workspacePinKey } from '@/prefs/pinKeys'
import { withPinAt } from '@/workspaces/pinOrder'
import { ShimmerText } from '@/components/ShimmerText'
import { ConnectButton } from '@/components/ConnectButton'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import { AdminAuditPreview } from '@/gallery/AdminAuditPreview'
import { AdminDirectoryPreview } from '@/gallery/AdminDirectoryPreview'
import { AdminFormatsPreview } from '@/gallery/AdminFormatsPreview'
import { AdminModelsPreview } from '@/gallery/AdminModelsPreview'
import { AdminReportsPreview } from '@/gallery/AdminReportsPreview'
import { AdminSettingsPreview } from '@/gallery/AdminSettingsPreview'
import { AdminUpdatesPreview } from '@/gallery/AdminUpdatesPreview'
import { AssistantPresencePreview } from '@/gallery/AssistantPresencePreview'
import { AgentsPreview } from '@/gallery/AgentsPreview'
import { HistoryPreview, WorkspaceChatsPreview } from '@/gallery/WorkspaceChatsPreview'
import { AutomationsPreview } from '@/gallery/AutomationsPreview'
import { CardBlocksPreview } from '@/gallery/CardBlocksPreview'
import { ChatMenuPreview } from '@/gallery/ChatMenuPreview'
import { CodePreview } from '@/gallery/CodePreview'
import { ComposerDraftPreview } from '@/gallery/ComposerDraftPreview'
import { DeveloperPreview } from '@/gallery/DeveloperPreview'
import { EmptyStatePreview } from '@/gallery/EmptyStatePreview'
import { ExportPreview } from '@/gallery/ExportPreview'
import { GadgetAskPreview } from '@/gallery/GadgetAskPreview'
import { GadgetPagePreview } from '@/gallery/GadgetPagePreview'
import { GadgetSettingsPreview } from '@/gallery/GadgetSettingsPreview'
import { ConnectionsPreview } from '@/gallery/ConnectionsPreview'
import { HeaderPreview } from '@/gallery/HeaderPreview'
import { MyFeedbackPreview, ReportFeedbackPreview } from '@/gallery/FeedbackReportsPreview'
import { LibraryListPreview } from '@/gallery/LibraryListPreview'
import { LibraryMenuPreview } from '@/gallery/LibraryMenuPreview'
import { LibraryPagePreview } from '@/gallery/LibraryPagePreview'
import { TemplateStorePreview } from '@/gallery/TemplateStorePreview'
import { ListViewPreview } from '@/gallery/ListViewPreview'
import { MascotPreview } from '@/gallery/MascotPreview'
import { UiUnderwayPreview } from '@/gallery/UiUnderwayPreview'
import { MessageBlocksPreview } from '@/gallery/MessageBlocksPreview'
import { MessageListPreview } from '@/gallery/MessageListPreview'
import { OnboardingPreview } from '@/gallery/OnboardingPreview'
import { GalleryShell, type GalleryPage } from '@/gallery/GalleryShell'
import { Section } from '@/gallery/Section'
import { AddConnectionPreview, SetUpConnectionPreview } from '@/gallery/SetUpConnectionPreview'
import { SearchPreview } from '@/gallery/SearchPreview'
import { SettingsPreview } from '@/gallery/SettingsPreview'
import { SharingPreview } from '@/gallery/SharingPreview'
import { UserPickerPreview } from '@/gallery/UserPickerPreview'
import { previewComposerOffers } from '@/gallery/composerOffersPreview'
import { SignInPreview } from '@/gallery/SignInPreview'
import { ShellPreview } from '@/gallery/ShellPreview'
import { SystemBlocksPreview } from '@/gallery/SystemBlocksPreview'
import { OutOfCreditsPreview } from '@/gallery/OutOfCreditsPreview'
import { ToolBlocksPreview } from '@/gallery/ToolBlocksPreview'
import { WorkspaceRemovalPreview } from '@/gallery/WorkspaceRemovalPreview'

export const Route = createFileRoute('/gallery')({
  validateSearch: (search: Record<string, unknown>): { page?: string } => (typeof search.page === 'string' ? { page: search.page } : {}),
  component: () => <Gallery />,
})

const previewCommands: ComposerCommand[] = [
  { key: 'review', name: 'review-writing', title: 'Review Writing', description: 'Polish a draft and make it clearer.', kind: 'skill', source: 'Writing tools' },
  { key: 'summarize', name: 'summarize', title: 'Summarize', description: 'Turn a long document into the key takeaways.', kind: 'skill', source: 'Documents' },
  { key: 'compact', name: 'compact', title: 'Compact', description: 'Sum up the chat so far, to make room for more', kind: 'builtin' },
]

// Enough skills that the + menu has to be searched: about 150, from a few dozen subjects.
const SKILL_SUBJECTS = ['Meeting', 'Invoice', 'Release', 'Incident', 'Hiring', 'Budget', 'Roadmap', 'Design', 'Support', 'Contract', 'Travel', 'Research', 'Launch', 'Onboarding', 'Expense', 'Security', 'Sales', 'Survey', 'Newsletter', 'Interview', 'Quarterly', 'Vendor', 'Customer', 'Training', 'Podcast']
const SKILL_KINDS = [
  ['Brief', 'Prepare a one-page brief before it starts'],
  ['Notes', 'Write up what was said and who does what next'],
  ['Review', 'Read it through and say what should change'],
  ['Report', 'Gather the numbers into a report to share'],
  ['Checklist', 'Make a checklist of everything that has to happen'],
  ['Email', 'Draft the email that goes out about it'],
] as const
const manyCommands: ComposerCommand[] = [
  ...SKILL_SUBJECTS.flatMap((subject, s) =>
    SKILL_KINDS.map(([kind, description], k) => {
      const title = `${subject} ${kind}`
      const name = title.toLowerCase().replace(/\s+/g, '-')
      return { key: name, name, title, description: `${description}.`, kind: 'skill' as const, source: ['My skills', 'Engineering', 'Finance', 'People'][(s + k) % 4] }
    }),
  ),
  { key: 'compact', name: 'compact', title: 'Compact', description: 'Sum up the chat so far, to make room for more', kind: 'builtin' },
]

const previewWorkspaces: SidebarWorkspace[] = [
  { id: 'greeting', workspaceLabel: 'CG', title: 'Casual Greeting', subtitle: '4 hours ago' },
  { id: 'assistant', workspaceLabel: 'AA', title: 'Assistant Availability Check', subtitle: 'Oct 28' },
  { id: 'untitled', workspaceLabel: 'UW', title: 'Untitled Workspace' },
  { id: 'dashboard', workspaceLabel: 'JD', title: 'Jira dashboard', subtitle: 'Oct 27', unread: true },
  { id: 'slides', workspaceLabel: 'PS', title: 'Presentation slides', subtitle: 'Oct 26' },
]

const chatIn = (workspace: SidebarWorkspace, chat: Omit<SidebarChat, 'workspaceId' | 'workspaceTitle' | 'workspaceLabel' | 'workspaceLook'>): SidebarChat => ({
  ...chat,
  // Somewhere to open in another tab.
  href: `#${chat.id}`,
  workspaceId: workspace.id,
  workspaceTitle: workspace.title,
  workspaceLabel: workspace.workspaceLabel,
  workspaceLook: workspace.workspaceLook,
})
const [greeting, assistant, , dashboard, slides] = previewWorkspaces
const previewChats: SidebarChat[] = [
  chatIn(dashboard, { id: 'dashboard:4', title: 'Sprint burndown', preview: 'Share “Q3 plan” with finance' }),
  chatIn(greeting, { id: 'greeting:7', title: 'Plan the offsite', speaker: 'Maya', preview: 'Sounds good, let’s book the venue for Thursday', unread: true }),
  chatIn(slides, { id: 'slides:2', title: 'Investor update deck', speaker: 'You', preview: 'Can you add a slide on churn?', working: true }),
  chatIn(dashboard, { id: 'dashboard:3', title: 'Bug triage', preview: 'I grouped the open bugs by component and flagged three as regressions.' }),
  chatIn(assistant, { id: 'assistant:1', title: 'Availability next week', speaker: 'You', preview: 'Can you check Tuesday instead?', muted: true }),
  chatIn(greeting, { id: 'greeting:6', title: 'Welcome email draft', preview: 'Here’s a shorter version with the dates up front.' }),
  // Its latest message is still being read.
  chatIn(assistant, { id: 'assistant:2', title: 'Meeting notes', previewLoading: true }),
]
// An old chat, not among the recent ones, as it is listed while it is open.
const unlistedChat = chatIn(slides, { id: 'slides:1', title: 'First outline', preview: 'Here’s a first pass at the outline.' })

// More than fit in the menu, one with a look of its own and one with a title too long for the button.
const pickerWorkspaces: Array<{ id: string; label: string; title: string; look?: WorkspaceLook }> = [
  ...previewWorkspaces.map(({ id, workspaceLabel, title }) => ({ id, label: workspaceLabel, title })),
  { id: 'paris', label: 'CA', title: 'Create a new slideshow about the history of Paris and its many bridges', look: { shape: 'rocket', color: 'blue' } },
  { id: 'roadmap', label: 'QR', title: 'Quarterly roadmap' },
  { id: 'onboarding', label: 'OC', title: 'Onboarding checklist' },
  { id: 'budget', label: 'BT', title: 'Budget tracker' },
]

const ShimmerTextPreview = () => {
  const [active, setActive] = useState(true)
  return (
    <div className="flex flex-wrap items-center gap-6">
      <ShimmerText active={active} className="text-base text-kumo-default">Reconnecting…</ShimmerText>
      <ShimmerText active={active} className="text-sm text-kumo-subtle">Running code…</ShimmerText>
      <span className="rounded-full bg-kumo-contrast px-4 py-2 text-kumo-inverse">
        <ShimmerText active={active}>Reconnecting…</ShimmerText>
      </span>
      <Switch label="Active" checked={active} onCheckedChange={setActive} />
    </div>
  )
}

const GadgetIconPickerPreview = () => {
  const [look, setLook] = useState<GadgetLook>({ icon: 'calculator', color: 'orange' })
  return (
    <div className="flex w-full justify-center py-4">
      <GadgetIconPicker look={gadgetLookOf(look)} onLookChange={setLook} />
    </div>
  )
}

const WorkspaceIconPickerPreview = () => {
  const [look, setLook] = useState<WorkspaceLook>()
  return (
    <div className="flex w-full justify-center py-4">
      <WorkspaceIconPicker label="EN" look={look} onLookChange={setLook} />
    </div>
  )
}

const PAGE_TABS = [
  { value: 'chats', label: 'Chats' },
  { value: 'library', label: 'Library' },
  { value: 'members', label: 'Members' },
] as const

const TabsPreview = () => {
  const [tab, setTab] = useState<(typeof PAGE_TABS)[number]['value']>('chats')
  return (
    <Section title="Tabs (a workspace's page: the chosen one on a pill; arrow keys move between them)">
      <PageTabs value={tab} onValueChange={setTab} tabs={[...PAGE_TABS]} aria-label="Workspace" className="w-full gap-4">
        {PAGE_TABS.map(({ value, label }) => (
          <PageTabs.Panel key={value} value={value} className="text-center text-base text-kumo-subtle">{label} go here.</PageTabs.Panel>
        ))}
      </PageTabs>
    </Section>
  )
}

const AttachmentPreview = () => {
  const [attachments, setAttachments] = useState<ComposerAttachment[]>(() => [
    { id: 'image', file: new File([PIXELS], 'Pixels.png', { type: 'image/png' }) },
    { id: 'pdf', file: new File([], 'Project brief.pdf', { type: 'application/pdf' }) },
    { id: 'csv', file: new File([], 'Quarterly results.csv', { type: 'text/csv' }) },
    { id: 'code', file: new File([], 'dashboard.tsx') },
    { id: 'long', file: new File([], 'Notes with a longer filename to check wrapping.md') },
  ])

  return (
    <div className="w-full overflow-hidden rounded-[21px] bg-kumo-elevated ring-1 ring-kumo-line">
      <ComposerAttachmentTray attachments={attachments} onRemove={(id) => setAttachments((items) => items.filter((item) => item.id !== id))} />
    </div>
  )
}

// A 2×2 PNG, so the gallery has a picture to preview.
const PIXELS = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAE0lEQVR4nGP4H6P3rUmeAYiBLAAvHgZBFoNqxwAAAABJRU5ErkJggg=='), (char) => char.charCodeAt(0))

/** Takes a moment over each send, as one over the network does, then has it fail or go. */
const slowly = (went: boolean, then: () => void) => () =>
  new Promise<boolean>((resolve) => setTimeout(() => {
    then()
    resolve(went)
  }, 1200))

const NewItems = ({ onSelect }: { onSelect: (item: string) => void }) => (
  <>
    <DropdownMenu.Item icon={FileTextIcon} onSelect={() => onSelect('Document')}>Document</DropdownMenu.Item>
    <DropdownMenu.Item icon={TableIcon} onSelect={() => onSelect('Spreadsheet')}>Spreadsheet</DropdownMenu.Item>
    <DropdownMenu.Item icon={Presentation01Icon} onSelect={() => onSelect('Presentation')}>Presentation</DropdownMenu.Item>
  </>
)

type Side = NonNullable<DropdownMenuProps['side']>
type Align = NonNullable<DropdownMenuProps['align']>
type TriggerKind = 'icon' | 'icon-text' | 'text'

const SIDES: Side[] = ['top', 'right', 'bottom', 'left']
const ALIGNS: Align[] = ['start', 'center', 'end']
const TRIGGERS: { value: TriggerKind; label: string }[] = [
  { value: 'icon', label: 'Icon' },
  { value: 'icon-text', label: 'Icon + text' },
  { value: 'text', label: 'Text' },
]

// The default, plus faster and slow-motion presets for reviewing the morph frame by frame.
const DURATIONS = [280, 360, 420, 840, 1680]

const triggerContent = (kind: TriggerKind) =>
  kind === 'icon'
    ? ({ icon: PlusSignIcon, 'aria-label': 'New' } as const)
    : kind === 'icon-text'
      ? ({ icon: PlusSignIcon, label: 'New' } as const)
      : ({ label: 'Create' } as const)

/** One trigger with toggles for every placement, so each opening direction can be reviewed. */
const DropdownMenuPlayground = () => {
  const [side, setSide] = useState<Side>('bottom')
  const [align, setAlign] = useState<Align>('start')
  const [trigger, setTrigger] = useState<TriggerKind>('icon-text')
  const [inPlace, setInPlace] = useState(false)
  const [keepTrigger, setKeepTrigger] = useState(false)
  const [duration, setDuration] = useState(360)
  const [action, setAction] = useState('Open the menu to preview the morph.')

  return (
    <div className="flex w-full flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <Tabs size="sm" value={side} onValueChange={(value) => setSide(value as Side)} tabs={SIDES.map((value) => ({ value, label: value }))} />
        <Tabs size="sm" value={align} onValueChange={(value) => setAlign(value as Align)} tabs={ALIGNS.map((value) => ({ value, label: value }))} />
        <Tabs size="sm" value={trigger} onValueChange={(value) => setTrigger(value as TriggerKind)} tabs={TRIGGERS} />
        <Tabs
          size="sm"
          value={String(duration)}
          onValueChange={(value) => setDuration(Number(value))}
          tabs={DURATIONS.map((value) => ({ value: String(value), label: `${value}ms` }))}
        />
        <Switch label="In place" checked={inPlace} onCheckedChange={setInPlace} />
        <Switch label="Keep trigger" checked={keepTrigger} disabled={inPlace} onCheckedChange={setKeepTrigger} />
      </div>
      {/* Room on every side, so the chosen placement is not flipped by collision handling. */}
      <div className="grid h-[28rem] place-items-center rounded-3xl ring-1 ring-kumo-line">
        <DropdownMenu
          // Remount on change so an open menu never straddles two placements.
          key={`${side}-${align}-${trigger}-${inPlace}-${keepTrigger}`}
          {...triggerContent(trigger)}
          side={side}
          align={align}
          inPlace={inPlace}
          keepTrigger={keepTrigger}
          duration={duration}
        >
          <NewItems onSelect={(item) => setAction(`Preview: new ${item.toLowerCase()} selected.`)} />
        </DropdownMenu>
      </div>
      <p role="status" className="text-sm text-kumo-subtle">{action}</p>
    </div>
  )
}

// The app's own controls, on their own.
const BasicsPage = () => (
  <>
    <Section title="Button">
      <Button>Refactor conditional rendering logic</Button>
      <Button icon={ArrowLeft01Icon}>Back to chat</Button>
      <Button icon={DashboardCircleIcon} aria-label="Apps" />
      <Button disabled>Disabled</Button>
      <Button icon={Search01Icon} aria-label="Search" />
      <Button variant="ghost">Ghost</Button>
      <Button variant="primary">Primary</Button>
      <Button variant="danger">Danger</Button>
    </Section>
    <Section title="ConfirmMenu (what cannot be taken back, asked in place: growing up from the end, and down from an icon)">
      <ConfirmMenu label="Delete chat" title="Delete this chat?" description="What was said in it goes for everyone in the workspace. What it made stays in the library." confirmLabel="Delete chat" onConfirm={() => {}} />
      <ConfirmMenu icon={Logout05Icon} aria-label="Sign out" triggerVariant="ghost" triggerClassName="text-kumo-danger" side="bottom" title="Sign out?" description="You will have to sign in again on this device." confirmLabel="Sign out" onConfirm={() => {}} />
    </Section>
    <Section title="Banner (something wrong: said alone, and with what to do about it and the way to)">
      <div className="flex w-full max-w-lg flex-col gap-3">
        <Banner title="Couldn’t connect Slack: the service did not answer." />
        <Banner title="Sign-in expired" description="Sign in to Jira again to keep using this account." action={{ label: 'Reconnect', onSelect: () => {} }} />
      </div>
    </Section>
    <Section title="ShimmerText (something under way, in the colour of what it is in; still with reduced motion, or not active)">
      <ShimmerTextPreview />
    </Section>
    <Section title="DropdownMenu (side, align, trigger, in-place and keep-trigger toggles)">
      <DropdownMenuPlayground />
    </Section>
    <Section title="Avatar">
      <Avatar name="Balint" />
      <Avatar name="Ada Lovelace" />
      <Avatar name="Broken image" src="/missing.png" />
    </Section>
    <Section title="Tag (an outline only, the same on the page and on a tinted surface)">
      <Tag>Meetings</Tag>
      <span className="flex rounded-2xl bg-kumo-tint p-3">
        <Tag>Meetings</Tag>
      </span>
    </Section>
    <Section title="ConnectButton">
      <ConnectButton>
        <span className="size-5 rounded-full bg-kumo-fill" />
        <span className="size-5 rounded-full bg-kumo-fill" />
      </ConnectButton>
      <ConnectButton />
    </Section>
    <Section title="Borders: line (input) and hairline (checkbox)">
      <Input aria-label="Text input" placeholder="Input" />
      <Checkbox label="Checkbox" />
    </Section>
  </>
)

// What a workspace is drawn as, and the way to choose it.
const WorkspaceIconsPage = () => (
  <>
    <Section title="WorkspaceIcon (and small, as in a button)">
      <WorkspaceIcon label="EN" />
      <WorkspaceIcon label="DE" />
      <WorkspaceIcon label="FR" />
      <WorkspaceIcon label="EN" small />
      <WorkspaceIcon label="MW" small />
    </Section>
    <Section title="WorkspaceIcon (every shape, and small; every colour)">
      <div className="flex w-full flex-col gap-4">
        <div className="flex flex-wrap items-center gap-4">
          {WORKSPACE_ICON_SHAPES.map((shape) => <WorkspaceIcon key={shape} label="EN" shape={shape} />)}
        </div>
        <div className="flex flex-wrap items-center gap-4">
          {WORKSPACE_ICON_SHAPES.map((shape) => <WorkspaceIcon key={shape} label="MW" shape={shape} small />)}
        </div>
        <div className="flex flex-wrap items-center gap-4">
          {ICON_COLORS.map((color, index) => <WorkspaceIcon key={color} label="EN" shape={WORKSPACE_ICON_SHAPES[index % WORKSPACE_ICON_SHAPES.length]} color={color} />)}
        </div>
      </div>
    </Section>
    <Section title="WorkspaceIconPicker (a workspace’s icon on its page: click it to choose its shape and its colour, which it takes on as each is chosen)">
      <WorkspaceIconPickerPreview />
    </Section>
    <Section title="GadgetIcon (every picture as a pinned tile, beside a workspace’s; in each colour in turn; small, as on the rail; bare, as in a line; as each format is pictured)">
      <div className="flex w-full flex-col gap-4">
        <div className="grid grid-cols-10 justify-items-center gap-4 self-start">
          <WorkspaceIcon label="Ws" large />
          {GADGET_ICONS.map((icon) => (
            <span key={icon} title={GADGET_ICON_NAMES[icon]} className="flex"><AppPinIcon look={{ icon }} /></span>
          ))}
        </div>
        <div className="grid grid-cols-10 justify-items-center gap-4 self-start">
          {GADGET_ICONS.map((icon, index) => (
            <span key={icon} title={GADGET_ICON_NAMES[icon]} className="flex"><AppPinIcon look={{ icon, color: ICON_COLORS[1 + ((index * 3 + Math.floor(index / 10)) % 7)] }} /></span>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {GADGET_ICONS.map((icon) => <AppPinIcon key={icon} look={{ icon }} small />)}
        </div>
        <div className="flex flex-wrap items-center gap-3 text-kumo-subtle">
          {GADGET_ICONS.map((icon) => <GadgetIcon key={icon} icon={icon} className="size-4" />)}
        </div>
        <div className="flex flex-wrap items-center gap-4">
          {OUTPUT_ICONS.map((format) => <AppPinIcon key={format} icon={format} />)}
        </div>
      </div>
    </Section>
    <Section title="GadgetIconPicker (a gadget’s icon on its settings page: click it to choose its picture and its colour)">
      <GadgetIconPickerPreview />
    </Section>
  </>
)

// A row of each list in the sidebar and on a workspace's page.
const ListRowsPage = () => (
  <>
    <Section title="WorkspaceListItem (selected + unread, plain, long text)">
      <div className="flex w-80 flex-col">
        <WorkspaceListItem
          workspaceLabel="EN"
          title="Refactor conditional rendering logic"
          subtitle="I see what you’re aiming for…"
          unread
          selected
          onSelect={() => {}}
        />
        <WorkspaceListItem
          workspaceLabel="DE"
          title="Short title"
          subtitle="Yesterday"
          onSelect={() => {}}
        />
        <WorkspaceListItem
          workspaceLabel="FR"
          title="Create a new slideshow about the history of Paris"
          subtitle="Here’s your new slideshow with twelve slides…"
          onSelect={() => {}}
        />
        <WorkspaceListItem workspaceLabel="UW" title="Title only, no subtitle" onSelect={() => {}} />
      </div>
    </Section>
    <Section title="ChatListItem (with activity, long title, title only)">
      <div className="flex w-96 flex-col rounded-3xl bg-kumo-tint p-1.5">
        <ChatListItem title="Jira dashboard" time="4 hours ago" onSelect={() => {}} />
        <ChatListItem title="Create a new slideshow about the history of Paris" time="Oct 27" onSelect={() => {}} />
        <ChatListItem title="Title only, no time" onSelect={() => {}} />
      </div>
    </Section>
    <Section title="MemberListItem (the owner, the viewer, a collaborator who can only use it, one with no picture)">
      <div className="flex w-96 flex-col rounded-3xl bg-kumo-tint p-1.5">
        <MemberListItem name="Ada Lovelace" role="Owner" />
        <MemberListItem name="Grace Hopper" you role="Member" />
        <MemberListItem name="Alan Turing" role="Can use" />
        <MemberListItem name="A collaborator with a much longer name than fits" role="Member" />
      </div>
    </Section>
  </>
)

// Made up: what the preview workspaces made, which is pinned and dragged in to be.
const previewLibraryApps = [
  { workspaceId: 'dashboard', workpieceId: 1, title: 'Jira dashboard' },
  { workspaceId: 'greeting', workpieceId: 2, title: 'Meeting notes', icon: 'fileText' as const },
  { workspaceId: 'assistant', workpieceId: 3, title: 'Team roster', icon: 'table' as const },
]

// The app's sidebar, as it was and as it is, expanded and on the rail.
const SidebarPage = () => {
  const [selectedWorkspace, setSelectedWorkspace] = useState<string | undefined>('greeting')
  const [selectedChat, setSelectedChat] = useState<string>()
  const [sidebarPage, setSidebarPage] = useState<string>()
  const [chats, setChats] = useState(previewChats)
  const [hidden, setHidden] = useState<string[]>([])
  // Everything pinned, by its key, workspaces and apps among each other.
  const [pinned, setPinned] = useState(['workspace:greeting', appPinKey(previewLibraryApps[0]), 'workspace:dashboard'])
  // The chats pinned, the latest first, as the account keeps them.
  const [pinnedChats, setPinnedChats] = useState(['dashboard:4'])
  const [said, setSaid] = useState('Right-click a row, or press and hold it on a touch screen, for its menu.')
  // Whether something was said in the unlisted chat since it was opened.
  const [unlistedSaid, setUnlistedSaid] = useState(false)
  const unlistedOpen = selectedChat === unlistedChat.id
  const listedChats = chats.filter(({ id }) => !hidden.includes(id))
  // Pinned, the unlisted chat is listed with the pinned rather than as a ghost, open or not.
  const shownChats = [
    ...(unlistedOpen && !pinnedChats.includes(unlistedChat.id) ? [{ ...unlistedChat, ghost: unlistedSaid ? 'active' as const : 'quiet' as const, ...(unlistedSaid ? { speaker: 'You', preview: 'Add a slide on pricing' } : {}) }] : []),
    ...pinnedChats.flatMap((id) => [...listedChats, unlistedChat].filter((chat) => chat.id === id)).map((chat) => ({ ...chat, pinned: true })),
    ...listedChats.filter(({ id }) => !pinnedChats.includes(id)),
  ].map((chat) => ({ ...chat, workspacePinned: pinned.includes(workspacePinKey(chat.workspaceId)) }))
  const byId = new Map(previewWorkspaces.map((workspace) => [workspacePinKey(workspace.id), workspace]))
  const pins = pinned.flatMap((key): SidebarPin[] => {
    const workspace = byId.get(key)
    if (workspace) return [{ kind: 'workspace', workspace: { ...workspace, pinned: true } }]
    const app = previewLibraryApps.find((each) => appPinKey(each) === key)
    return app ? [{ kind: 'app', app: { id: key, title: app.title, icon: app.icon } }] : []
  })
  const change = (id: string, to: Partial<SidebarChat>) => setChats((current) => current.map((chat) => (chat.id === id ? { ...chat, ...to } : chat)))
  const actions: SidebarActions = {
    onOpenWorkspace: (id) => setSaid(`Go to the workspace ${id}.`),
    onPinWorkspace: (id, on, at) => setPinned((current) => withPinAt(current, workspacePinKey(id), on, at)),
    onPinApp: (app, on, at) => setPinned((current) => withPinAt(current, app.id, on, at)),
    onMuteWorkspace: (id, mute) => {
      setChats((current) => current.map((chat) => (chat.workspaceId === id ? { ...chat, workspaceMuted: mute !== false } : chat)))
      setSaid(mute === false ? `Unmuted ${id}.` : `Muted ${id} (${mute}).`)
    },
    onMarkWorkspaceRead: (id) => setChats((current) => current.map((chat) => (chat.workspaceId === id ? { ...chat, unread: false } : chat))),
    onNewChat: (id) => setSaid(`A new chat in ${id}.`),
    onPinChat: (chat, on) => setPinnedChats((current) => (on ? [chat.id, ...current.filter((id) => id !== chat.id)] : current.filter((id) => id !== chat.id))),
    onMuteChat: (chat, muted) => change(chat.id, { muted }),
    onHideChat: (chat) => {
      setPinnedChats((current) => current.filter((id) => id !== chat.id))
      setHidden((current) => [...current, chat.id])
    },
  }
  // A message arrives in the last chat: it moves up once the sidebar is no longer pointed at.
  const arrive = () => setChats((current) => {
    const last = current.at(-1)!
    return [{ ...last, unread: true, speaker: 'Grace', preview: 'Just pushed the fix, can you take a look?' }, ...current.slice(0, -1)]
  })
  return (
    <>
      <Section title="Sidebar, expanded and collapsed to a rail: the pinned workspaces as tiles, then the viewer’s recent chats, each its workspace’s name over its title, the pinned first, then the latest. Swipe a chat left, past where its pin darkens, to pin it or unpin it, as a notification is swiped on a phone. Drag a chat onto the tiles to pin its workspace (one already pinned only goes back), and drag the tiles to reorder them. Right-click a row (or press and hold it) for its menu; a chat hidden goes at once. A chat opened that is not listed is first, faintly, while it is open, and goes once another is, unless it is pinned, which lists it with the pinned instead. The chats keep their order while the list is pointed at: send a message to the last one and it slides up once the pointer leaves. On the rail, each workspace is its icon, the pinned first and apart, and pointing at one opens a card of its chats, and clicking it goes to it. As it was, with the pages as icons beside the logo, kept to compare, then as it is, with them as rows under the list">
        <div className="flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <Button onClick={arrive}>A message arrives in the last chat</Button>
            <Button onClick={() => setHidden([])} disabled={hidden.length === 0}>Put back hidden chats</Button>
            {/* Tiles taller than half the list, which then scroll with it. */}
            <Button onClick={() => setPinned([...previewWorkspaces.map(({ id }) => workspacePinKey(id)), ...previewLibraryApps.map(appPinKey)])}>Pin everything</Button>
            <Button
              onClick={() => {
                setSelectedChat(unlistedChat.id)
                setUnlistedSaid(false)
                setSidebarPage(undefined)
              }}
              disabled={unlistedOpen}
            >
              Open a chat that is not listed
            </Button>
            <Button onClick={() => setUnlistedSaid(true)} disabled={!unlistedOpen || unlistedSaid}>Say something in it</Button>
            <p role="status" className="text-sm text-kumo-subtle">{said}</p>
          </div>
          <PinDragProvider>
            <div className="flex gap-4">
              {/* What is pinned from elsewhere in the app, as the Library lists it. */}
              <div className="flex w-80 shrink-0 flex-col gap-1 self-start rounded-3xl bg-kumo-base p-2 ring-1 ring-kumo-line">
                {previewLibraryApps.map((app) => (
                  <LibraryRow
                    key={appPinKey(app)}
                    title={app.title}
                    icon={app.icon}
                    detail="Drag onto the tiles to pin"
                    starred={false}
                    onStarredChange={() => {}}
                    onSelect={() => setSaid(`Open ${app.title}.`)}
                    pin={appPinSource(app)}
                  />
                ))}
              </div>
              {(['icons', 'rows'] as const).flatMap((layout) => [false, true].map((collapsed) => (
                <div key={`${layout}-${collapsed}`} className={`flex h-[40rem] shrink-0 flex-col rounded-3xl bg-kumo-canvas p-2 ring-1 ring-kumo-line ${collapsed ? 'w-14' : 'w-72'}`}>
                  <Sidebar
                    user={{ name: 'Ada Lovelace' }}
                    pinned={pins}
                    onReorderPinned={setPinned}
                    onSelectApp={(id) => setSaid(`Open ${pins.flatMap((pin) => (pin.kind === 'app' && pin.app.id === id ? [pin.app.title] : []))[0]}.`)}
                    workspaces={[]}
                    selectedWorkspaceId={sidebarPage || (selectedChat && !collapsed) ? undefined : selectedWorkspace}
                    onSelectWorkspace={(id) => {
                      setSelectedWorkspace(id)
                      setSelectedChat(undefined)
                      setSidebarPage(undefined)
                    }}
                    chats={shownChats}
                    selectedChatId={sidebarPage ? undefined : selectedChat}
                    onSelectChat={(chat) => {
                      setSelectedChat(chat.id)
                      setSelectedWorkspace(chat.workspaceId)
                      setSidebarPage(undefined)
                      change(chat.id, { unread: false })
                    }}
                    actions={actions}
                    connections={[{ name: 'Google' }, { name: 'Linear' }, { name: 'Cloudflare' }]}
                    library={{ current: sidebarPage === 'library', onOpen: () => setSidebarPage('library'), waiting: 3 }}
                    workspacesPage={{ current: sidebarPage === 'workspaces', onOpen: () => setSidebarPage('workspaces') }}
                    connectionsPage={{ current: sidebarPage === 'connections', onOpen: () => setSidebarPage('connections') }}
                    // The user's own menu has the settings, reporting feedback and signing out.
                    settingsPage={{ current: sidebarPage === 'settings', onOpen: () => setSidebarPage('settings') }}
                    feedbackPage={{ current: sidebarPage === 'feedback', onOpen: () => setSidebarPage('feedback'), unseen: 2 }}
                    onSignOut={() => {}}
                    collapsed={collapsed}
                    layout={layout}
                  />
                </div>
              )))}
            </div>
          </PinDragProvider>
        </div>
      </Section>
    </>
  )
}

// Messages: user bubbles in runs, inline assistant prose, and errors.
const BubblesPage = () => (
  <>
    <Section title="MessageBubble, MessageActions (user bubbles tuck together in runs; assistant replies render inline with footer actions)">
      <div className="flex w-full flex-col gap-2">
        <MessageBubble role="user">Create a dashboard showcasing my jira stats</MessageBubble>
        <MessageBubble role="user">Make it dark</MessageBubble>
        <MessageBubble role="user">And add a chart of open tickets per week, with the team split out</MessageBubble>
        <MessageBubble role="assistant" copyText="I’ll build a personal Jira dashboard.">I’ll build a personal Jira dashboard.</MessageBubble>
        <MessageBubble role="error">Something went wrong</MessageBubble>
      </div>
    </Section>
  </>
)

// What a connection of each made-up service is called, for the pill it is in a draft.
const CONNECTED: Record<string, string> = {
  Google: 'Q3 forecast',
  GitHub: 'cloudflare/gadgets',
  Email: 'Support inbox',
  Jira: 'Platform board',
  Slack: '#launch-week',
  Notion: 'Product roadmap',
  Salesforce: 'Pipeline report',
}

// The composer in each of the ways it is written in, and the home page around it.
const ComposerPage = () => {
  const [menuAction, setMenuAction] = useState('Open + to preview files, formats, connections, skills and templates.')
  // The first composer does what its + menu offers: a format or a template starts the draft, and
  // a service gives it a connection at once, with no dialog to choose one in.
  const first = useRef<ComposerHandle>(null)
  const [firstStartsWith, setFirstStartsWith] = useState<DraftFormat>()
  const connected = useRef(0)
  const [firstActions] = useState(() => ({
    offers: previewComposerOffers(setMenuAction, {
      onStartWith: setFirstStartsWith,
      onConnect: ({ service, kinds }) => first.current?.addConnection({
        key: `preview:${(connected.current += 1)}`,
        title: CONNECTED[service.name] ?? service.name,
        kind: kinds[0]?.title,
        service,
      }),
      onDraft: (text) => first.current?.appendToDraft(text),
    }),
  }))
  const [addActions] = useState(() => ({ offers: previewComposerOffers(setMenuAction) }))
  const previewSend = (text: string, files: File[], command?: ComposerCommand, connections?: ComposerConnection[]) => {
    const given = connections?.length ? `, given ${connections.map(({ title }) => title).join(' and ')}` : ''
    setMenuAction(command
      ? `Preview: sent /${command.name}${text ? ` with “${text}”` : ''}.`
      : `Preview: sent ${files.length} ${files.length === 1 ? 'attachment' : 'attachments'}${text ? ` with “${text}”` : ''}${given}.`)
    return true
  }
  const [shortcutCatalog] = useState<Array<{ shortcut: StartShortcut; choice: StartShortcutChoice }>>(() => [
    ...pickerWorkspaces.slice(0, 4).map((workspace, index) => ({
      shortcut: {
        kind: 'workspace' as const,
        workspace: {
          id: workspace.id,
          title: workspace.title,
          workspaceLabel: workspace.label,
          workspaceLook: workspace.look,
          unread: index === 0,
          attention: index === 1 ? '1 chat needs you' : undefined,
          href: `#workspace-${workspace.id}`,
        },
      },
      choice: { kind: 'workspace' as const, key: workspacePinKey(workspace.id), label: workspace.title, workspaceLabel: workspace.label, workspaceLook: workspace.look },
    })),
    {
      shortcut: { kind: 'app' as const, app: { id: appPinKey({ workspaceId: 'notes', workpieceId: 1 }), title: 'Q3 platform review', icon: 'fileText', href: '#app-1' } },
      choice: { kind: 'app' as const, key: appPinKey({ workspaceId: 'notes', workpieceId: 1 }), label: 'Q3 platform review', icon: 'fileText' },
    },
    {
      shortcut: { kind: 'app' as const, app: { id: appPinKey({ workspaceId: 'budget', workpieceId: 2 }), title: 'Budget 2026', icon: 'table', waiting: 1, href: '#app-2' } },
      choice: { kind: 'app' as const, key: appPinKey({ workspaceId: 'budget', workpieceId: 2 }), label: 'Budget 2026', icon: 'table' },
    },
    {
      shortcut: { kind: 'app' as const, app: { id: appPinKey({ workspaceId: 'paris', workpieceId: 3 }), title: 'Launch deck', icon: 'presentation', href: '#app-3' } },
      choice: { kind: 'app' as const, key: appPinKey({ workspaceId: 'paris', workpieceId: 3 }), label: 'Launch deck', icon: 'presentation' },
    },
  ])
  const [shortcutKeys, setShortcutKeys] = useState<string[]>(() => shortcutCatalog.slice(0, 4).map(({ shortcut }) => shortcutKey(shortcut)))
  const [startsWithFormat, setStartsWithFormat] = useState(true)
  const [sendFailed, setSendFailed] = useState(true)
  const [working, setWorking] = useState(true)

  return (
    <>
      <Section title="Composer">
        <div className="flex w-full flex-col gap-3">
          <p className="text-sm text-kumo-subtle">
            Starts inline, lifts above the action buttons when text wraps, and scrolls once it reaches its maximum height.
            Enter sends; Shift+Enter adds a line. The + menu morphs from its button; Escape closes it.
            Pick, paste, or drop files to preview local attachments. Dragging over the composer uses its focus highlight.
            What the + menu gives the draft is a pill at its start, ahead of the words, in the order they are added: a skill or command takes the place of any the draft had, and so does a format or a template; connections are as many as are added. The cursor stays in the words, never ahead of a pill or between two, and a pill is only taken off: by Backspace at the start of the words, the last one first, or selected with the words. A slash or an at sign typed at the start of a word opens the + menu as its button does, with the focus in its field: choosing something takes the one typed out of the draft. It never takes what is being written, though: a space straight away, words that find nothing, an arrow key or Escape put it away with what was typed written in the draft, and Backspace takes the slash back, so “3 / 4”, “/usr/bin” and “@zoe” can be typed straight through. A command typed out in full after such a slash is sent as that command too.
            The + menu has everything the draft can be given or started with, a line each with what choosing it does, or what tells it apart, at its end: uploading, the formats, Automation and Agent, a handful of services, then See all skills… and See all connections…, which go on to all of them, over a field that finds any of them, and the templates, by typing.
          </p>
          <Composer
            ref={first}
            onSend={previewSend}
            addActions={firstActions}
            commands={previewCommands}
            format={{ value: firstStartsWith, onChange: setFirstStartsWith }}
          />
          <p role="status" className="text-sm text-kumo-subtle">{menuAction}</p>
          <div className="w-80 max-w-full">
            <Composer onSend={previewSend} />
          </div>
        </div>
      </Section>
      <Section title="Composer (150 skills: the + menu is as tall as what it lists, up to five rows and a half, its list then scrolling, with the field nearest the composer and the focus in it; typing lists what fits of everything, best first, the arrow keys move, Enter or Tab chooses and Escape closes; See all skills… lists them all, with Back, Escape or Backspace in the empty field going back. The second is still reading its skills, and says so)">
        <div className="flex w-full flex-col gap-3">
          <Composer onSend={previewSend} addActions={addActions} commands={manyCommands} />
          <Composer onSend={previewSend} addActions={addActions} commandsLoading />
        </div>
      </Section>
      <Section title="ChatStart (the home page, before the first message; under the composer, the user’s starred workspaces and library items as a drag/keyboard-reorderable shortcut grid ending in a subtle + picker)">
        <div className="flex h-[36rem] w-full rounded-3xl bg-kumo-base">
          <ChatStart
            greeting="Hello Ada, what should we do today?"
            onSend={previewSend}
            commands={previewCommands.filter(({ kind }) => kind === 'skill')}
            shortcuts={{
              shortcuts: shortcutKeys.flatMap((key) => shortcutCatalog.find(({ shortcut }) => shortcutKey(shortcut) === key)?.shortcut ?? []),
              addable: shortcutCatalog.filter(({ shortcut }) => !shortcutKeys.includes(shortcutKey(shortcut))).map(({ choice }) => choice),
              onSelect: (shortcut) => setMenuAction(`Preview: opened shortcut “${shortcut.kind === 'workspace' ? shortcut.workspace.title : shortcut.app.title}”.`),
              onAdd: (key, at) => setShortcutKeys((current) => {
                const rest = current.filter((other) => other !== key)
                return at === undefined ? [...rest, key] : [...rest.slice(0, at), key, ...rest.slice(at)]
              }),
              onRemove: (shortcut) => setShortcutKeys((current) => current.filter((key) => key !== shortcutKey(shortcut))),
              onReorder: setShortcutKeys,
            }}
          />
        </div>
      </Section>
      <Section title="Composer (starting with a format, as from the library’s New menu: what the message asks for something as is a pill at the start of the draft, which can then be sent with no words; deleting it makes it an ordinary message again, and undoing that has it back)">
        <div className="flex w-full flex-col gap-3">
          <Composer
            onSend={(text, files) => {
              setMenuAction(`Preview: sent “${startsWithFormat ? ['Document', text].filter(Boolean).join(' ') : text}”, with ${files.length} ${files.length === 1 ? 'attachment' : 'attachments'}.`)
              return true
            }}
            format={{ value: startsWithFormat ? { noun: 'Document', icon: 'fileText' } : undefined, onChange: (next) => setStartsWithFormat(next !== undefined) }}
          />
          <div><Button disabled={startsWithFormat} onClick={() => setStartsWithFormat(true)}>Start with a document</Button></div>
        </div>
      </Section>
      <Section title="Composer (the agent working: Stop, with Send beside it for words that steer; stopping puts what was waiting in the draft)">
        <div className="flex w-full flex-col gap-3">
          <Composer
            onSend={previewSend}
            stop={working ? { waiting: ['Make it shorter'], onStop: async () => setWorking(false) } : undefined}
          />
          <div><Button disabled={working} onClick={() => setWorking(true)}>Start working</Button></div>
        </div>
      </Section>
      <Section title="Composer (a message that did not go: why, in a bar over the composer, until it is dismissed or the next send; a long one wraps. While a message is going its draft stays, dimmed and unsendable, and is kept if it does not go: the first composer fails every other send, the second takes a moment over a message that fails, keeping the files)">
        <div className="flex w-full flex-col gap-3">
          <Composer
            onSend={(text, files) => {
              if (!sendFailed) {
                setSendFailed(true)
                return false
              }
              setSendFailed(false)
              return previewSend(text, files)
            }}
            problem={sendFailed ? { message: 'Files can be sent once the agent has finished.', onDismiss: () => setSendFailed(false) } : undefined}
          />
          <Composer onSend={slowly(false, () => setMenuAction('Preview: the message did not go, and its draft is kept.'))} />
          <div><Button disabled={sendFailed} onClick={() => setSendFailed(true)}>Fail a send</Button></div>
          <div className="w-80 max-w-full">
            <Composer
              onSend={previewSend}
              problem={{
                message: 'The files come to more than 5 MB, the most a message can carry. Remove some of them, or send them over more than one message.',
                onDismiss: () => {},
              }}
            />
          </div>
        </div>
      </Section>
      <Section title="Attachments (image, PDF, spreadsheet, code, and long filename)">
        <AttachmentPreview />
      </Section>
      <ComposerDraftPreview />
      <Section title="Composer (in-place add menu)">
        <div className="flex w-full flex-col gap-3">
          <p className="text-sm text-kumo-subtle">
            The + expands in place, keeping its anchored corner at the button while following the same curved path.
          </p>
          <Composer onSend={previewSend} addActions={addActions} commands={previewCommands} addMenuInPlace />
        </div>
      </Section>
    </>
  )
}

// A whole conversation, as it scrolls.
const MessageListPage = () => (
  <>
    <Section title="ChatLayout + MessageList + LiveRows (virtual pages, streaming, slow history, expandable cards; send a message or add a card to see a row arrive, remove the card to see it leave; go to the oldest loaded message from near it to scroll there, or from pages away to fade over to it)">
      <MessageListPreview />
    </Section>
  </>
)

// Each page of the gallery, in the order its index lists them, a group at a time.
// Pages drawn whole, at an address of their own, over a fake backend.
const WholePagesPage = () => (
  <p className="text-base text-kumo-subtle">
    Whole pages, over a fake backend:{' '}
    <Link to="/gallery/no-access" className="underline underline-offset-2">opening a link to a gadget without access</Link>
    {', and '}
    <Link to="/gallery/admin" className="underline underline-offset-2">the admin area</Link>
  </p>
)

const PAGES: GalleryPage[] = [
  { id: 'basics', group: 'Foundations', name: 'Basics', Page: BasicsPage },
  { id: 'workspace-icons', group: 'Foundations', name: 'Workspace icons', Page: WorkspaceIconsPage },
  { id: 'list-rows', group: 'Foundations', name: 'List rows', Page: ListRowsPage },
  { id: 'tabs', group: 'Foundations', name: 'Tabs', Page: TabsPreview },
  { id: 'empty-states', group: 'Foundations', name: 'Empty states', Page: EmptyStatePreview },
  { id: 'list-controls', group: 'Foundations', name: 'List controls', Page: ListViewPreview },
  { id: 'headers', group: 'Foundations', name: 'Headers', Page: HeaderPreview },
  { id: 'mascot', group: 'Foundations', name: 'Mascot', Page: MascotPreview },
  { id: 'assistant-presence', group: 'Foundations', name: 'Assistant presence', Page: AssistantPresencePreview },
  { id: 'under-way', group: 'Foundations', name: 'Under way', Page: UiUnderwayPreview },

  { id: 'composer', group: 'Chat', name: 'Composer', Page: ComposerPage },
  { id: 'bubbles', group: 'Chat', name: 'Message bubbles', Page: BubblesPage },
  { id: 'messages', group: 'Chat', name: 'Messages', Page: MessageBlocksPreview },
  { id: 'message-list', group: 'Chat', name: 'Message list', Page: MessageListPage },
  { id: 'cards', group: 'Chat', name: 'Cards', Page: CardBlocksPreview },
  { id: 'tools', group: 'Chat', name: 'Work log', Page: ToolBlocksPreview },
  { id: 'system', group: 'Chat', name: 'System rows', Page: SystemBlocksPreview },
  { id: 'code', group: 'Chat', name: 'Code', Page: CodePreview },
  { id: 'chat-menu', group: 'Chat', name: 'Chat menu', Page: ChatMenuPreview },
  { id: 'out-of-credits', group: 'Chat', name: 'Out of credits', Page: OutOfCreditsPreview },
  { id: 'developer', group: 'Chat', name: 'Developer mode', Page: DeveloperPreview },

  { id: 'workspace-chats', group: 'Workspace', name: 'Chats', Page: WorkspaceChatsPreview },
  { id: 'history', group: 'Workspace', name: 'Activity log', Page: HistoryPreview },
  { id: 'agents', group: 'Workspace', name: 'Agents', Page: AgentsPreview },
  { id: 'automations', group: 'Workspace', name: 'Automations', Page: AutomationsPreview },
  { id: 'sharing', group: 'Workspace', name: 'Sharing', Page: SharingPreview },
  { id: 'user-picker', group: 'Workspace', name: 'User picker', Page: UserPickerPreview },
  { id: 'workspace-removal', group: 'Workspace', name: 'Removing a workspace', Page: WorkspaceRemovalPreview },

  { id: 'library', group: 'Library', name: 'Library page', Page: LibraryPagePreview },
  { id: 'library-rows', group: 'Library', name: 'Library rows', Page: LibraryListPreview },
  { id: 'library-menu', group: 'Library', name: 'Library menu', Page: LibraryMenuPreview },
  { id: 'templates', group: 'Library', name: 'Templates', Page: TemplateStorePreview },
  { id: 'export', group: 'Library', name: 'Export', Page: ExportPreview },

  { id: 'gadget-page', group: 'Gadgets', name: 'Gadget page', Page: GadgetPagePreview },
  { id: 'gadget-settings', group: 'Gadgets', name: 'Gadget settings', Page: GadgetSettingsPreview },
  { id: 'gadget-asks', group: 'Gadgets', name: 'Gadget asks', Page: GadgetAskPreview },

  { id: 'connections', group: 'Connections', name: 'Connections', Page: ConnectionsPreview },
  { id: 'set-up-connection', group: 'Connections', name: 'Set up a connection', Page: SetUpConnectionPreview },
  { id: 'add-connection', group: 'Connections', name: 'Add a connection', Page: AddConnectionPreview },

  { id: 'settings', group: 'Settings', name: 'Settings', Page: SettingsPreview },
  { id: 'admin', group: 'Settings', name: 'Admin', Page: AdminSettingsPreview },
  { id: 'admin-formats', group: 'Settings', name: 'Admin formats', Page: AdminFormatsPreview },
  { id: 'admin-models', group: 'Settings', name: 'Admin models', Page: AdminModelsPreview },
  { id: 'admin-audit', group: 'Settings', name: 'Admin audit', Page: AdminAuditPreview },
  { id: 'admin-reports', group: 'Settings', name: 'Admin reports', Page: AdminReportsPreview },
  { id: 'admin-updates', group: 'Settings', name: 'Admin updates', Page: AdminUpdatesPreview },
  { id: 'admin-directory', group: 'Settings', name: 'Admin people and workspaces', Page: AdminDirectoryPreview },

  { id: 'shell', group: 'App', name: 'Shell', Page: ShellPreview },
  { id: 'sidebar', group: 'App', name: 'Sidebar', Page: SidebarPage },
  { id: 'search', group: 'App', name: 'Search', Page: SearchPreview },
  { id: 'sign-in', group: 'App', name: 'Sign in', Page: SignInPreview },
  { id: 'onboarding', group: 'App', name: 'Onboarding', Page: OnboardingPreview },
  { id: 'report-feedback', group: 'App', name: 'Report feedback', Page: ReportFeedbackPreview },
  { id: 'my-feedback', group: 'App', name: 'Feedback', Page: MyFeedbackPreview },
  { id: 'whole-pages', group: 'App', name: 'Whole pages', Page: WholePagesPage },
]

function Gallery() {
  const { page } = Route.useSearch()
  const navigate = Route.useNavigate()
  return (
    <GalleryShell
      pages={PAGES}
      current={page}
      href={(id) => `/gallery?page=${id}`}
      onSelect={(id) => void navigate({ search: { page: id } })}
    />
  )
}
