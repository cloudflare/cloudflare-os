import { useEffect, useState, type ReactNode } from 'react'
import { AudioWave01Icon, FileTextIcon, Image03Icon } from '@/components/icons'
import { ActionCard } from '@/blocks/ActionCard'
import { ConnectionRequestCard } from '@/blocks/ConnectionRequestCard'
import { WebFetchRequestCard } from '@/blocks/WebFetchRequestCard'
import { CapturedLogsChip } from '@/blocks/CapturedLogsChip'
import { HookCard } from '@/blocks/HookCard'
import { KeepChangesCard } from '@/blocks/KeepChangesCard'
import { OutputCard } from '@/blocks/OutputCard'
import { FileListItem } from '@/blocks/FileListItem'
import { FileView } from '@/blocks/FileView'
import { LibraryRow } from '@/blocks/LibraryRow'
import { ListGroup, formatActivity, groupByTime } from '@gadgets/ui'
import { WorkspaceRow } from '@/blocks/WorkspaceRow'
import { BUDGET_XLSX, Q2_REVIEW_PDF, Q3_PLAN_DOCX, ROADMAP_PPTX } from '@/chat/mock/officeFiles'
import { GroupedList, type GroupedListGroup } from '@/components/GroupedList'
import { useOpen, useReport } from './previewState'
import { Section } from './Section'
import { fields } from './ToolBlocksPreview'

const Column = ({ children }: { children: ReactNode }) => <div className="flex w-full flex-col gap-2">{children}</div>

// The pane's surface, as tall as a pane would be short.
const Surface = ({ children }: { children: ReactNode }) => (
  <div className="flex h-80 w-full flex-col overflow-hidden rounded-xl bg-kumo-tint ring-1 ring-kumo-line">{children}</div>
)

const OFFICE_SAMPLES = [
  { kind: 'document', name: 'Q3 plan.docx', build: Q3_PLAN_DOCX },
  { kind: 'slides', name: 'Roadmap.pptx', build: ROADMAP_PPTX },
  { kind: 'workbook', name: 'Budget.xlsx', build: BUDGET_XLSX },
] as const

/** An Office file drawn by `FileView`, once its sample package is built. */
const OfficeSample = ({ sample, onDownload }: { sample: (typeof OFFICE_SAMPLES)[number]; onDownload: () => void }) => {
  const [bytes, setBytes] = useState<Uint8Array>()
  useEffect(() => void sample.build().then(setBytes), [sample])
  return bytes ? <FileView kind={sample.kind} name={sample.name} mimeType="" bytes={bytes} onDownload={onDownload} /> : null
}

const TICKETS_CSV = new TextEncoder().encode('Week,Opened,Closed\n1,42,38\n2,51,47\n3,39,44\n')

const NOTES = `# Launch checklist

- [x] Error rates under **0.1%** for a week
- [ ] Docs reviewed by \`@grace\`

> Ship it on a Tuesday.`

const JIRA_MARK = {
  name: 'Jira',
  logoUrl: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M21 2H11a4.5 4.5 0 0 0 4.5 4.5h2V8.5A4.5 4.5 0 0 0 22 13V3a1 1 0 0 0-1-1z' fill='%232684FF'/%3E%3Cpath d='M16 7H6a4.5 4.5 0 0 0 4.5 4.5h2v2A4.5 4.5 0 0 0 17 18V8a1 1 0 0 0-1-1z' fill='%230052CC'/%3E%3Cpath d='M11 12H1a4.5 4.5 0 0 0 4.5 4.5h2v2A4.5 4.5 0 0 0 12 23V13a1 1 0 0 0-1-1z' fill='%232684FF'/%3E%3C/svg%3E",
}
const PAGERDUTY_MARK = {
  name: 'PagerDuty',
  logoUrl: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect x='2' y='2' width='20' height='20' rx='5' fill='%2306AC38'/%3E%3Cpath d='M9 7h3.6a3.2 3.2 0 0 1 0 6.4H9V7zm0 6.4V18' fill='none' stroke='%23fff' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E",
}
const GDOC_MARK = {
  name: 'Google Docs',
  logoUrl: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M6 2.5h8.5L19 7v13.5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-17a1 1 0 0 1 1-1z' fill='%234285F4'/%3E%3Cpath d='M14.5 2.5V7H19z' fill='%23A1C2FA'/%3E%3Cpath d='M8 11h8M8 14h8M8 17h5' stroke='%23fff' stroke-width='1.5' stroke-linecap='round'/%3E%3C/svg%3E",
}
const GMAIL_MARK = {
  name: 'Gmail',
  logoUrl: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect x='2' y='4' width='20' height='16' rx='3' fill='%23EA4335'/%3E%3Cpath d='M4 7l8 6 8-6' fill='none' stroke='%23fff' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E",
}
const GCAL_MARK = {
  name: 'Google Calendar',
  logoUrl: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Crect x='3' y='4' width='18' height='17' rx='3' fill='%234285F4'/%3E%3Crect x='3' y='9' width='18' height='12' rx='2' fill='%23fff' fill-opacity='.92'/%3E%3Ctext x='12' y='18' text-anchor='middle' font-size='9' font-weight='700' fill='%231967D2' font-family='sans-serif'%3E18%3C/text%3E%3C/svg%3E",
}
const STORY_GLYPH = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect width='16' height='16' rx='3' fill='%2363BA3C'/%3E%3Cpath d='M5 3.5h6v9L8 10.2 5 12.5z' fill='%23fff'/%3E%3C/svg%3E"

const GALLERY_ITEM_CSS = '.c{display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.top{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:13px;line-height:16px;color:var(--text-color-kumo-subtle,#666)}.ico{width:16px;height:16px;flex:none;border-radius:3px}.key{font-weight:500}.sp{flex:1 1 auto}.loz{display:inline-flex;align-items:center;min-height:18px;padding:2px 6px;border-radius:4px;font-size:11px;font-weight:600;text-transform:uppercase}.t-n{background:var(--color-kumo-fill,rgba(0,0,0,.05));color:var(--text-color-kumo-subtle,#666);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08))}.t-i{background:color-mix(in srgb,var(--color-kumo-info,#2563eb) 14%,transparent);color:var(--color-kumo-info,#2563eb)}.muted{background:transparent;color:var(--text-color-kumo-subtle,#666);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.1))}.ttl{margin:0;font-size:15px;line-height:20px;font-weight:600}.body{margin:0;font-size:14px;line-height:20px}.sep{height:1px;margin:2px 0;background:var(--color-kumo-line,rgba(0,0,0,.08))}.attrs{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:6px 16px;margin:0;font-size:13px;line-height:18px}.attrs dt{color:var(--text-color-kumo-subtle,#666)}.attrs dd{margin:0;display:flex;flex-wrap:wrap;align-items:center;gap:6px}.tag{display:inline-flex;align-items:center;height:20px;padding:0 6px;border-radius:4px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08))}'

const jiraStoryHtml = `<style>${GALLERY_ITEM_CSS}</style><div class="c"><div class="top"><img class="ico" src="${STORY_GLYPH}" alt=""><span class="key">GADGETS &middot; new</span><span class="sp"></span><span class="loz t-n">To do</span></div><p class="ttl">Let people add gatekeepers to an existing Cloudflare OS install</p><p class="body">Customers can&#39;t add a gatekeeper without a new release. Draft fix in GitLab !776.</p><div class="sep"></div><dl class="attrs"><dt>For</dt><dd>External users (public catalog)</dd><dt>Effort</dt><dd>Medium</dd><dt>Labels</dt><dd><span class="tag">gk-request</span><span class="tag">gk-external</span></dd></dl></div>`

const jiraEditHtml = `<style>${GALLERY_ITEM_CSS}</style><div class="c"><div class="top"><img class="ico" src="${STORY_GLYPH}" alt=""><span class="key">GADGETS-104</span><span class="sp"></span><span class="loz t-i">In progress</span></div><p class="ttl">Export a board as PDF from the gadget menu</p><div class="sep"></div><dl class="attrs"><dt>State</dt><dd><span class="loz muted">To do</span><span>&rarr;</span><span class="loz t-i">In progress</span></dd><dt>Labels</dt><dd><span class="tag">gk-request</span></dd></dl></div>`

const gmailEnvelopeHtml = '<style>.m{display:flex;flex-direction:column;gap:8px;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.hdr{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 12px;margin:0;font-size:12.5px;line-height:18px}.hdr dt{color:var(--text-color-kumo-subtle,#666)}.hdr dd{margin:0;display:flex;flex-wrap:wrap;gap:4px}.pill{display:inline-flex;align-items:center;padding:0 7px;min-height:20px;border-radius:999px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08))}.sep{height:1px;background:var(--color-kumo-line,rgba(0,0,0,.08))}.subj{margin:0;font-size:15px;line-height:20px;font-weight:600}.body{margin:0;font-size:13.5px;line-height:20px}.chip{display:inline-flex;align-items:center;gap:6px;padding:3px 8px;border-radius:8px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.1))}</style><div class="m"><dl class="hdr"><dt>To</dt><dd><span class="pill">design-review@cloudflare.com</span></dd><dt>Cc</dt><dd><span class="pill">kenton@cloudflare.com</span></dd></dl><div class="sep"></div><p class="subj">Q1 gatekeeper resource cards rollout</p><p class="body">Hi team, here is the rollout brief covering Linear, GitHub, Gmail, and Calendar approval cards.</p><div><span class="chip">rollout-brief.pdf (142 KB)</span></div></div>'

const calendarInviteHtml = '<style>.ev{display:flex;gap:12px;align-items:flex-start;padding:12px 14px;border-radius:14px;background:var(--color-kumo-tint,#f5f5f5);color:var(--text-color-kumo-default,#111)}.cal{flex:none;width:44px;border-radius:10px;overflow:hidden;text-align:center;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.1))}.mo{padding:2px 0;font-size:10px;font-weight:700;text-transform:uppercase;background:color-mix(in srgb,var(--color-kumo-info,#2563eb) 16%,transparent);color:var(--color-kumo-info,#2563eb)}.dy{padding:4px 0 5px;font-size:18px;line-height:20px;font-weight:700}.info{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}.ttl{margin:0;font-size:15px;line-height:20px;font-weight:600}.meta{margin:0;font-size:13px;line-height:18px;color:var(--text-color-kumo-subtle,#666)}.guests{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px}.g{display:inline-flex;align-items:center;padding:0 7px;min-height:20px;border-radius:999px;font-size:12px;background:var(--color-kumo-base,#fff);box-shadow:inset 0 0 0 1px var(--color-kumo-line,rgba(0,0,0,.08))}</style><div class="ev"><div class="cal"><div class="mo">Dec</div><div class="dy">18</div></div><div class="info"><p class="ttl">Gatekeeper cards design sync</p><p class="meta">Thu, Dec 18 &middot; 10:00 AM - 10:45 AM (America/New_York)</p><p class="meta">Google Meet &middot; Sends invitations to all guests</p><div class="guests"><span class="g">ada@cloudflare.com</span><span class="g">grace@cloudflare.com</span></div></div></div>'

const request = {
  title: 'Create issue in PLAT',
  description: 'Creates a new **Bug** in the Platform project.',
  resource: { title: 'Jira · Platform board', url: 'https://jira.example.com/projects/PLAT' },
  fields: fields.slice(0, 5),
}

// Hours before now that each was last active: today's, yesterday's, and older ones, so that starring
// one can fold a day too quiet to stand alone into the one before it.
const previewWorkspaces = [
  { id: 'engineering', title: 'Engineering', label: 'EN', hoursAgo: 1 },
  { id: 'design', title: 'Design', label: 'DE', hoursAgo: 26 },
  { id: 'one', title: 'Workspace 1', label: 'W1', hoursAgo: 2 },
  { id: 'two', title: 'Workspace 2 with a title long enough that it has to be cut off somewhere in the row', label: 'W2', hoursAgo: 3 },
  { id: 'three', title: 'Workspace 3', label: 'W3', hoursAgo: 30 },
  { id: 'four', title: 'Workspace 4', label: 'W4', hoursAgo: 50 },
  { id: 'five', title: 'Workspace 5', label: 'W5', hoursAgo: 75 },
]

const WorkspaceRowsPreview = () => {
  const { say } = useReport()
  const [now] = useState(() => Date.now())
  const [starred, setStarred] = useState(['engineering', 'design'])
  const rowOf = (workspace: (typeof previewWorkspaces)[number], time?: string) => ({
    key: workspace.id,
    content: (
      <WorkspaceRow
        workspaceLabel={workspace.label}
        title={workspace.title}
        time={time}
        starred={starred.includes(workspace.id)}
        onStarredChange={(on) => setStarred((current) => (on ? [workspace.id, ...current] : current.filter((other) => other !== workspace.id)))}
        href={`#${workspace.id}`}
        onSelect={() => say(`open ${workspace.title}`)}
      />
    ),
  })
  const at = (workspace: (typeof previewWorkspaces)[number]) => new Date(now - workspace.hoursAgo * 60 * 60 * 1000)
  const rest = groupByTime(previewWorkspaces.filter(({ id }) => !starred.includes(id)).map((workspace) => ({ value: workspace, at: at(workspace) })))
  const groups: GroupedListGroup[] = [
    ...(starred.length > 0
      ? [{
          key: 'starred',
          label: 'Starred',
          rows: starred.map((id) => {
            const workspace = previewWorkspaces.find((candidate) => candidate.id === id)!
            return rowOf(workspace, formatActivity(at(workspace)))
          }),
          onReorder: setStarred,
        }]
      : []),
    ...rest.map(({ key, label, entries }) => ({ key: `time:${key}`, label, rows: entries.map(({ value, time }) => rowOf(value, time)) })),
  ]

  return <GroupedList groups={groups} />
}

/** What an answer produces or asks for: the cards kept under it. */
export const CardBlocksPreview = () => {
  const { of } = useOpen()
  const keep = useOpen(['connection', 'mixed', 'actions'])
  const { report, say, after, later } = useReport()
  const [hookEnabled, setHookEnabled] = useState(true)
  const [documentStarred, setDocumentStarred] = useState(true)

  return (
    <>
      <Section title="OutputCard (draft document, accepted document that links to its page so it opens in another tab with a modifier, app with no format, worktree)">
        <Column>
          <OutputCard title="Q3 platform review" kind="gadget" draft format={{ noun: 'Document', icon: 'fileText' }} onOpen={() => say('open the draft document')} />
          <OutputCard title="Q3 platform review" kind="gadget" format={{ noun: 'Document', icon: 'fileText' }} href="#q3-platform-review" onOpen={() => say('open the document')} />
          <OutputCard title="Jira dashboard with a title long enough that it has to be cut off" kind="gadget" draft onOpen={() => say('open the app')} />
          <OutputCard title="Fix export timeout" kind="worktree" onOpen={() => say('open the worktree')} />
        </Column>
      </Section>
      <Section title="LibraryRow (on the Library page: a starred document, which keeps its star out; an app with no format and a long title, both linking to their page; and one that says only what it is called. The star slides out when a row is pointed at)">
        <Column>
          <ListGroup label="Today">
            <LibraryRow title="Q3 platform review" detail="Document · Engineering Notes" icon="fileText" time="4 hours ago" starred={documentStarred} onStarredChange={setDocumentStarred} href="#q3-platform-review" onSelect={() => say('open the document')} />
            <LibraryRow title="Jira dashboard with a title long enough that it has to be cut off somewhere in the row" detail="App · Platform · Shared by Grace Hopper" time="Oct 27" starred={false} onStarredChange={() => say('star the app')} href="#jira-dashboard" onSelect={() => say('open the app')} />
            <LibraryRow title="Budget 2026" icon="table" starred={false} onStarredChange={() => say('star the spreadsheet')} onSelect={() => say('open the spreadsheet')} />
          </ListGroup>
        </Column>
      </Section>
      <Section title="ListGroup, FileListItem (a chat's files and outputs on its settings page, an output with a more menu for whoever may change it, in a surface for each stretch of time: a busy day on its own, quieter days folded together; a name long enough that it has to be cut off)">
        <Column>
          <ListGroup label="Today">
            <FileListItem
              title="Q3 platform review"
              icon={<FileTextIcon aria-hidden="true" />}
              time="1 hour ago"
              href="#q3-platform-review"
              onSelect={() => say('open the document')}
              more={{ onRename: (title) => say(`rename it “${title}”`), onInvite: () => say('invite people to it'), onOpenSettings: () => say('open its settings'), onDelete: () => say('delete it') }}
            />
            <FileListItem title="my-favourite-image.jpg" icon={<Image03Icon aria-hidden="true" />} time="4 hours ago" onSelect={() => say('open the image')} />
          </ListGroup>
          <ListGroup label="Since Monday">
            <FileListItem title="my-song-with-a-name-long-enough-that-it-has-to-be-cut-off-somewhere-in-the-row.wav" icon={<AudioWave01Icon aria-hidden="true" />} time="Tuesday" onSelect={() => say('open the song')} />
            <FileListItem title="Launch checklist" icon={<FileTextIcon aria-hidden="true" />} time="Monday" waiting={2} onSelect={() => say('open the checklist')} />
          </ListGroup>
        </Column>
      </Section>
      <Section title="GroupedList, WorkspaceRow (the Workspaces page: the starred group, dragged or moved with Alt and an arrow key to reorder, then stretches of time; star or unstar one to see it shrink out of its group and grow into the other, and the groups fold again around it, splitting and merging; the star and more slide out when pointed at, and a starred one keeps its star)">
        <Column>
          <WorkspaceRowsPreview />
        </Column>
      </Section>
      <Section title="FileView (a file in the aside or on its own page: an image, Markdown, text or code as it was written, a PDF page by page, its text selectable and its link followed, with the page in view at the bottom, a Word document, PowerPoint deck and Excel workbook in their own layout, a CSV as a grid, and one that cannot be shown here, which offers the download)">
        <Column>
          <Surface><FileView kind="image" name="favicon.svg" url="/favicon.svg" onDownload={() => say('download the image')} /></Surface>
          <Surface><FileView kind="markdown" name="checklist.md" text={NOTES} onDownload={() => say('download the notes')} /></Surface>
          <Surface><FileView kind="text" name="export.ts" text={'export const timeout = 30_000\n\nexport async function exportAll(ids: string[]) {\n  for (const id of ids) await exportOne(id, { timeout })\n}'} onDownload={() => say('download the code')} /></Surface>
          <Surface><FileView kind="pdf" name="Q2 platform review.pdf" mimeType="application/pdf" bytes={Q2_REVIEW_PDF} onDownload={() => say('download the PDF')} /></Surface>
          {OFFICE_SAMPLES.map((sample) => <Surface key={sample.kind}><OfficeSample sample={sample} onDownload={() => say(`download ${sample.name}`)} /></Surface>)}
          <Surface><FileView kind="delimited" name="tickets.csv" mimeType="text/csv" bytes={TICKETS_CSV} onDownload={() => say('download the CSV')} /></Surface>
          <Surface><FileView kind="none" name="Q3 forecast.xlsx" details="application/vnd.ms-excel · 48KB" onDownload={() => say('download the spreadsheet')} /></Surface>
        </Column>
      </Section>
      <Section title="ActionCard (gatekeeper-authored cardHtml for Jira, Gmail, and Calendar, pending inline approval, restricted verbatim bypass, service-logo fallback, and sidebar preview tile)">
        <Column>
          <ActionCard
            title="Create Story: Let people add gatekeepers to an existing install"
            description="Create a new **Story** in project **GADGETS**."
            resource={{ title: 'Jira · Gadgets board', url: 'https://jira.example.com/projects/GADGETS' }}
            service={JIRA_MARK}
            fields={fields}
            cardHtml={jiraStoryHtml}
            cardOpen={!of('card-expanded').open}
            onCardToggle={of('card-expanded').onToggle}
            state="pending"
            onApprove={after('approved')}
            onDeny={after('denied')}
            onAlwaysApprove={after('always approved')}
            {...of('card-expanded-req')}
          />
          <ActionCard
            title="Move GADGETS-104 to In progress"
            description="Change the state of **GADGETS-104**."
            resource={{ title: 'Jira · Gadgets board', url: 'https://jira.example.com/browse/GADGETS-104' }}
            service={JIRA_MARK}
            fields={fields}
            cardHtml={jiraEditHtml}
            cardOpen={of('card-compact').open}
            onCardToggle={of('card-compact').onToggle}
            state="queued"
            {...of('card-compact-req')}
          />
          <ActionCard
            title="Send email: Q1 gatekeeper resource cards rollout"
            description="Send an email from `ada@cloudflare.com`."
            resource={{ title: 'Gmail · ada@cloudflare.com', url: 'https://mail.google.com/mail/u/0/' }}
            service={GMAIL_MARK}
            fields={fields}
            cardHtml={gmailEnvelopeHtml}
            cardOpen={!of('card-gmail').open}
            onCardToggle={of('card-gmail').onToggle}
            state="pending"
            onApprove={after('approved')}
            onDeny={after('denied')}
            {...of('card-gmail-req')}
          />
          <ActionCard
            title="Create calendar event: Gatekeeper cards design sync"
            description="Create an event on calendar `primary`."
            resource={{ title: 'Google Calendar · Primary', url: 'https://calendar.google.com/calendar/u/0/' }}
            service={GCAL_MARK}
            fields={fields}
            cardHtml={calendarInviteHtml}
            cardOpen={!of('card-cal').open}
            onCardToggle={of('card-cal').onToggle}
            state="queued"
            {...of('card-cal-req')}
          />
          <ActionCard
            title="Create Story in GADGETS"
            description="Create a new **Story** in project **GADGETS**."
            resource={{ title: 'Jira · Gadgets board', url: 'https://jira.example.com/projects/GADGETS' }}
            service={JIRA_MARK}
            fields={fields}
            cardHtml={jiraStoryHtml}
            cardOpen={true}
            onCardToggle={() => {}}
            state="pending"
            restricted
            onApprove={after('approved')}
            onDeny={after('denied')}
            {...of('card-restricted')}
          />
          <ActionCard
            title="Acknowledge incident #4821"
            description="Acknowledge the incident so it stops escalating. It stays open and assigned to you."
            resource={{ title: 'PagerDuty · Platform on-call', url: 'https://pagerduty.example.com/incidents/4821' }}
            service={PAGERDUTY_MARK}
            fields={[
              { label: 'Incident', kind: 'inline', value: '#4821 · Workers KV p99 latency over 400 ms in WNAM' },
              { label: 'Acknowledge as', kind: 'inline', value: 'Phillip Jones' },
            ]}
            state="queued"
            {...of('pagerduty-fallback')}
          />
          <ActionCard
            title="Edit Google Doc"
            description="Replace text in tab **Goals**."
            resource={{ title: 'Gadgets Q1 plan', onOpen: () => say('open Google Doc sidebar') }}
            service={GDOC_MARK}
            fields={[{ label: 'Text', kind: 'text', value: 'Bring resource cards to the chat for Jira first, then GitHub and Linear.' }]}
            sidebarPreview={{ headline: 'Replace text in tab Goals', detail: 'Gadgets Q1 plan', onOpen: () => say('open Google Doc sidebar') }}
            state="queued"
            {...of('gdoc-sidebar')}
          />
          <ActionCard {...request} state="pending" onApprove={after('approved')} onDeny={after('denied')} {...of('pending')} />
          <ActionCard
            title="Add label “dashboard” to PLAT-212"
            description=""
            fields={[{ label: 'Label', kind: 'inline', value: 'dashboard' }]}
            state="pending"
            onApprove={after('approved')}
            onDeny={after('denied')}
            onAlwaysApprove={after('always approve')}
            {...of('standing')}
          />
          <ActionCard {...request} state="pending" incomplete onApprove={after('approved')} onDeny={after('denied')} {...of('incomplete')} />
          <ActionCard {...request} fields={fields} state="pending" restricted incomplete onApprove={after('approved')} onDeny={after('denied')} onAlwaysApprove={after('always approve')} {...of('restricted')} />
          <ActionCard {...request} state="queued" {...of('queued')} />
          <ActionCard {...request} state="queued" required {...of('required')} />
          <ActionCard {...request} state="pending" failure="Couldn’t apply this: The request timed out. It may have gone through anyway, so check before you deny it or try again." onApprove={after('approved')} onDeny={after('denied')} {...of('failed')} />
          <ActionCard {...request} state="pending" failure="Couldn’t apply this: The cells changed since it was written. It can only be denied." onDeny={after('denied')} {...of('final')} />
          <ActionCard {...request} state="approved" resolution="Approved by Ada Lovelace" {...of('approved')} />
          <ActionCard {...request} state="denied" resolution="Denied by Ada Lovelace" {...of('denied')} />
        </Column>
      </Section>
      <Section title="KeepChangesCard (a chat's changes, waiting at the end of the conversation as nothing is kept until someone keeps it: a line that asks, with Discard, which asks again, and Keep, for everything at once, and opens to what to know first, where there is something, each app it changes with its icon and how many files, opened beside the chat, and what else they do; a gadget given a connection, a blueprint's update with conflicts, code alone with edits still on their way, which Keep waits for, two apps' code, an app made with an action, a worktree's actions alone (Deny and Approve), one of them a push, whose description never shows all it sends, which the card says, and, in Auto, an email the organization requires approval for, with a gadget kept with it; one that waits for an action that failed for good to be denied; and actions in a workspace that has read sensitive data, which it warns of beside its answers; the first open)">
        <Column>
          <KeepChangesCard
            changes={['Creates “Standup notes”', 'Connects “Standup notes” to “Jira · Platform board”']}
            reason="Connecting a gadget to something needs your OK."
            apps={[{ gadgetId: 9, title: 'Standup notes', icon: 'notebook', files: 3 }]}
            onOpen={() => {}}
            onKeep={after('kept')}
            onDiscard={() => void after('discarded')()}
            {...keep.of('connection')}
          />
          <KeepChangesCard
            changes={['Updates “Tip Jar” to its template’s latest version', 'Leaves 2 files with conflicts to fix']}
            reason="Some files have conflicts to look over first."
            apps={[{ gadgetId: 3, title: 'Tip Jar', files: 4 }]}
            onOpen={() => {}}
            onKeep={after('kept')}
            onDiscard={() => void after('discarded')()}
            {...keep.of('update')}
          />
          <KeepChangesCard changes={[]} apps={[{ gadgetId: 3, title: 'Personal App', files: 1 }]} onOpen={() => {}} sending onKeep={after('kept')} onDiscard={() => void after('discarded')()} {...keep.of('code')} />
          <KeepChangesCard
            changes={[]}
            apps={[{ gadgetId: 3, title: 'Personal Site', files: 2 }, { gadgetId: 4, title: 'Design Learnings from IanSilber.com', icon: 'fileText', files: 1 }]}
            onOpen={() => {}}
            onKeep={after('kept')}
            onDiscard={() => void after('discarded')()}
            {...keep.of('two')}
          />
          <KeepChangesCard
            changes={[]}
            apps={[{ gadgetId: 5, title: 'Hello World', files: 2, created: true }, { gadgetId: 7, title: 'White Screen', files: 2, created: true }]}
            requests={[
              { id: 1, title: 'Edit Google Doc', resource: { title: 'another test doc', url: 'https://docs.google.com/' }, service: { name: 'Google Docs' } },
              { id: 2, title: 'Edit Google Doc', resource: { title: 'another test doc', url: 'https://docs.google.com/' }, service: { name: 'Google Docs' } },
              { id: 3, title: 'Send email: Launch notes', resource: { title: 'Gmail Inbox' }, service: { name: 'Gmail' } },
            ]}
            onOpen={() => {}}
            onKeep={after('kept')}
            onDiscard={() => void after('discarded')()}
            onKeepAlways={after('kept, and switched to Auto')}
            onDenyRequest={(ids) => after(`denied ${ids.join(' and ')}`)()}
            {...keep.of('mixed')}
          />
          <KeepChangesCard
            changes={[]}
            apps={[{ gadgetId: 6, title: 'Stratus (staging)', files: 3, worktree: true }]}
            requests={[
              { id: 4, title: 'Push e3a71e8f4d9b to remove-account-home-site-insights-banner', resource: { title: 'cloudflare/fe/stratus', url: 'https://gitlab.com/' }, incomplete: true },
              { id: 5, title: 'Create merge request Remove Site Insights Sharing banner from Account Home', resource: { title: 'cloudflare/fe/stratus', url: 'https://gitlab.com/' } },
            ]}
            onOpen={() => {}}
            onKeep={after('approved')}
            onDiscard={() => void after('discarded')()}
            onDenyRequests={after('denied')}
            onDenyRequest={(ids) => after(`denied ${ids.join(' and ')}`)()}
            onKeepAlways={after('approved, and switched to Auto')}
            {...keep.of('actions')}
          />
          <KeepChangesCard
            changes={[]}
            apps={[{ gadgetId: 8, title: 'Blue Screen', files: 2, created: true }]}
            requests={[{ title: 'Send email: blue', resource: { title: 'Gmail Inbox' }, service: { name: 'Gmail' }, required: true }]}
            onOpen={() => {}}
            onKeep={after('approved')}
            onDiscard={() => void after('discarded')()}
            onDenyRequests={after('denied')}
            automatic
            {...keep.of('auto')}
          />
          <KeepChangesCard
            changes={[]}
            apps={[{ gadgetId: 8, title: 'Blue Screen', files: 2 }]}
            requests={[{ title: 'Rename the sheet', resource: { title: 'Budget' }, service: { name: 'Google Sheets' } }]}
            onOpen={() => {}}
            onKeep={after('kept')}
            onDiscard={() => void after('discarded')()}
            onDenyRequests={after('denied')}
            stuck="Deny the action that failed first"
            {...keep.of('stuck')}
          />
          <KeepChangesCard
            changes={[]}
            requests={[
              { id: 4, title: 'Edit Google Doc', resource: { title: 'Launch plan' }, service: { name: 'Google Docs' } },
              { id: 6, title: 'Send email: Launch notes', resource: { title: 'Gmail Inbox' }, service: { name: 'Gmail' } },
            ]}
            onKeep={after('approved')}
            onDiscard={() => void after('discarded')()}
            onDenyRequests={after('denied')}
            onDenyRequest={(ids) => after(`denied ${ids.join(' and ')}`)()}
            restricted
            {...keep.of('restricted')}
          />
        </Column>
      </Section>
      <Section title="HookCard (switchable, off, deleted)">
        <Column>
          <HookCard
            title="New issue in PLAT"
            description="Runs `OnNewIssue` when a ticket is created on the board."
            resource={{ title: 'Jira · Platform board', url: 'https://jira.example.com/projects/PLAT' }}
            enabled={hookEnabled}
            onEnabledChange={async (enabled) => {
              await later()
              setHookEnabled(enabled)
            }}
          />
          <HookCard title="Daily digest" enabled={false} onEnabledChange={after('hook switched')} />
          <HookCard title="Old webhook" description="Removed from the gadget." enabled={false} />
        </Column>
      </Section>
      <Section title="ConnectionRequestCard (pending, connected, denied, no logo, an agent, a model, a model added)">
        <Column>
          <ConnectionRequestCard vendorName="Cloudflare" logoUrl="/favicon.svg" scope="Workers account" reason="To read last week’s error rates." state="pending" onSetUp={after('set up')} onDeny={after('connection denied')} />
          <ConnectionRequestCard vendorName="Cloudflare" logoUrl="/favicon.svg" scope="Workers account" reason="To read last week’s error rates." state="connected" />
          <ConnectionRequestCard vendorName="Grafana" logoUrl="/missing.svg" scope="Grafana dashboard" reason="To overlay deploy markers on the error-rate chart." state="denied" />
          <ConnectionRequestCard vendorName="Agent spawner" own="agent" reason="To triage each new ticket on its own." state="pending" onSetUp={after('set up')} onDeny={after('agent denied')} />
          <ConnectionRequestCard vendorName="AI model" own="model" scope="Language model" reason="To summarize each note as it is saved." state="pending" onSetUp={after('set up')} onDeny={after('model denied')} />
          <ConnectionRequestCard vendorName="AI model" own="model" scope="Language model" reason="To summarize each note as it is saved." state="connected" />
        </Column>
      </Section>
      <Section title="WebFetchRequestCard (pending, restricted with approve all, approved, denied)">
        <Column>
          <WebFetchRequestCard url="https://status.example.com/history?since=2026-11-01" state="pending" onApprove={after('fetch approved')} onDeny={after('fetch denied')} />
          <WebFetchRequestCard
            url="https://prices.example.com/compare?sku=A-1042&region=eu"
            state="pending"
            restricted
            onApprove={after('fetch approved')}
            onDeny={after('fetch denied')}
            approveAll={{ count: 3, onApprove: after('3 fetches approved') }}
          />
          <WebFetchRequestCard url="https://docs.example.com/api/v2" state="approved" />
          <WebFetchRequestCard url="https://tracker.example.net/pixel" state="denied" />
        </Column>
      </Section>
      <Section title="CapturedLogsChip (errors, one warning, logs)">
        <Column>
          <CapturedLogsChip count={3} severity="error" preview={'Console logs:\n[page error] TypeError: x is undefined'} onAdd={after('logs added')} onDiscard={after('logs put away')} />
          <CapturedLogsChip count={1} severity="warning" onAdd={after('logs added')} onDiscard={after('logs put away')} />
          <CapturedLogsChip count={12} severity="log" onAdd={after('logs added')} onDiscard={after('logs put away')} />
        </Column>
      </Section>
      <p role="status" className="text-sm text-kumo-subtle">{report}</p>
    </>
  )
}
