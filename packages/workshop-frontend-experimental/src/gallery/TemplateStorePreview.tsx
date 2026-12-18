import { useRef, useState } from 'react'
import type { TemplateConnection } from '@/blocks/connectionNotes'
import { CreateTemplateDialog, type CreateTemplateDialogProps } from '@/blocks/CreateTemplateDialog'
import { UseTemplateDialog, type UseTemplateNeed } from '@/blocks/UseTemplateDialog'
import { Button, useListView } from '@gadgets/ui'
import { exampleTemplates } from '@/library/exampleTemplates'
import { TemplateCard } from '@/blocks/TemplateCard'
import { templatable } from '@/library/libraryEdits'
import { outputTitle } from '@/library/libraryList'
import { withStar } from '@/library/libraryStars'
import { recentlyAdded, templateList } from '@/library/templateList'
import { TemplatePageView } from '@/library/TemplatePageView'
import { templateCreator, templateServices, templateType } from '@/library/templates'
import { DISCOVER_TAB, TemplateStoreView } from '@/library/TemplateStoreView'
import { previewOutputs } from './LibraryListPreview'
import { useReport } from './previewState'
import { Section } from './Section'

const MODELS = [{ id: 'sonnet', name: 'Claude Sonnet' }, { id: 'gpt', name: 'GPT-5' }]

/** What `UseTemplateDialog` is shown with: a connection to choose, one chosen, one not offered here, a model and an agent. */
const useNeeds = (say: (what: string) => void, modelsRead: boolean): UseTemplateNeed[] => {
  const [chosen, setChosen] = useState<Record<string, string | null>>({ MODEL: 'sonnet', TICKETS: 'acme.atlassian.net/browse/OPS' })
  const choose = (key: string, value: string | null) => setChosen((current) => ({ ...current, [key]: value }))
  return [
    { key: 'SHEET', title: 'Budget sheet', description: 'The sheet it reads the plan from', kind: 'connection', service: { name: 'Google' }, chosen: chosen.SHEET ?? undefined, onChoose: () => { say('chose the sheet in Google’s form'); choose('SHEET', 'docs.google.com/spreadsheets/d/1Bx') } },
    { key: 'TICKETS', title: 'Tickets', kind: 'connection', service: { name: 'Jira' }, chosen: chosen.TICKETS ?? undefined, onChoose: () => say('Jira’s form, to choose again') },
    { key: 'NOTES', title: 'Notes', description: 'Where it writes its summary', kind: 'connection', service: { name: 'Notion' }, unavailable: 'Not offered here', onChoose: () => {} },
    { key: 'MODEL', title: 'Model', description: 'Writes the summary', kind: 'model', models: modelsRead ? MODELS : undefined, chosen: chosen.MODEL, onChoose: (id) => choose('MODEL', id) },
    { key: 'AGENT', title: 'Helper', kind: 'agent', models: modelsRead ? MODELS : undefined, chosen: chosen.AGENT, onChoose: (id) => choose('AGENT', id) },
  ]
}

/** `UseTemplateDialog` in its states: what it needs, met and not, its models still being read, and making it, which fails the first time. */
const UseTemplatePreview = () => {
  const { report, say } = useReport()
  const [open, setOpen] = useState<'needs' | 'reading' | 'nothing'>()
  const [tries, setTries] = useState(0)
  const needs = useNeeds(say, open !== 'reading')
  return (
    <Section title="UseTemplateDialog (states): what a template needs, each met in place or in its service’s form, with a tick once it is, one not offered here, a model and an agent, which can run on none; the models still being read; one that needs nothing; and making it, held while it is made and open under why where it could not be (the first time)">
      <div className="flex flex-wrap gap-2">
        <Button onClick={() => setOpen('needs')}>What it needs</Button>
        <Button onClick={() => setOpen('reading')}>Models being read</Button>
        <Button onClick={() => setOpen('nothing')}>Needs nothing</Button>
      </div>
      <p role="status" className="text-sm text-kumo-subtle">{report}</p>
      <UseTemplateDialog
        open={open !== undefined}
        onOpenChange={(next) => { if (!next) setOpen(undefined) }}
        title="Budget tracker"
        creator="Katherine Johnson"
        needs={open === 'nothing' ? [] : needs}
        onUse={async () => {
          await new Promise((resolve) => setTimeout(resolve, 800))
          setTries(tries + 1)
          if (tries === 0) throw new Error('The sheet can’t be reached with this account.')
          say('made it in a new workspace')
          return true
        }}
      />
    </Section>
  )
}

/** The templates' page and one template's own, over the example templates: opening one goes from the first to the second. */
export const TemplateStorePreview = () => (
  <>
    <TemplateStorePages />
    <UseTemplatePreview />
    <CreateTemplatePreview />
  </>
)

const EXISTING: Record<string, { label: string; existing: CreateTemplateDialogProps['existing'] }> = {
  first: { label: 'No template yet', existing: { status: 'ready', templates: [] } },
  before: {
    label: 'Has templates',
    existing: { status: 'ready', templates: [{ id: 'tpl-counter', title: 'Counter', description: 'Counts things.', version: 3, changes: { code: true } }, { id: 'tpl-tally', title: 'Tally for teams', description: '', version: 1, changes: { bindings: true } }] },
  },
  unfinished: {
    label: 'Stopped part-way',
    existing: { status: 'ready', templates: [{ id: 'tpl-counter', title: 'Counter', description: 'Counts things.', version: 3, changes: { code: true }, unfinished: true }] },
  },
  checking: { label: 'Still checking', existing: { status: 'loading' } },
  failed: { label: 'Couldn’t check', existing: { status: 'failed', message: 'The workspace could not be reached.' } },
}

// Creating is slow enough to see held, and one called “Taken” is refused.
const later = <T,>(value: () => T) => new Promise<T>((resolve, reject) => setTimeout(() => {
  try {
    resolve(value())
  } catch (error) {
    reject(error)
  }
}, 700))

// What a gadget is connected to, as a template made from it would ask for: a service's resource its creator has said something of, a model and an agent.
const CONNECTIONS: TemplateConnection[] = [
  { name: 'SHEET', kind: 'service', resource: 'Q3 budget (Katherine’s copy)', service: { name: 'Google Drive' }, note: { title: 'Budget sheet', description: 'The sheet it reads the plan from', suggest: false } },
  { name: 'LLM', kind: 'model', resource: 'Claude Sonnet', note: { title: 'Claude Sonnet', description: '', suggest: true } },
  { name: 'HELPER', kind: 'agent', resource: 'Forecaster', note: { title: 'Forecaster', description: '', suggest: false } },
]

// A picture is the image as it is, after a moment; anything that is not an image is refused.
const preparePicture = (file: File) => later<Blob>(() => {
  if (!file.type.startsWith('image/')) throw new Error('Choose an image file.')
  return file
})

/** `CreateTemplateDialog` in each way it opens: a first template, one with templates already, still checking, and couldn’t check, which has Try again and makes none until it could. */
const CreateTemplatePreview = () => {
  const { report, say } = useReport()
  const [open, setOpen] = useState<string>()
  // How many times the last change was sent again: the first is refused.
  const retries = useRef(0)
  return (
    <Section title="CreateTemplateDialog (a gadget’s More menu › Create template…: a first template is a title, its own to start with, what it is for, and a picture of it where one is wanted (`TemplateScreenshotField`: a sketch until an image is chosen, then the image, with Change and Remove; a file that is not an image is refused), and what it says of each of the gadget’s connections to whoever uses it (`TemplateConnectionFields`: a name, a note and whether its creator’s own is suggested, read as the dialog opens; where they can’t be, as under Couldn’t check, it says so with the way to try again); one with a template already starts at it, which releases the gadget’s changes as its next version where it has any, and has no way to make another; once made it says so, with the template as a card, and the way to its page; one called Taken is refused; one whose last change stopped part-way says so, with Try again in place of releasing, which fails the first time)">
      <div className="flex flex-wrap gap-2">
        {Object.entries(EXISTING).map(([key, { label }]) => <Button key={key} onClick={() => setOpen(key)}>{label}</Button>)}
      </div>
      <p role="status" className="text-sm text-kumo-subtle">{report}</p>
      {Object.entries(EXISTING).map(([key, { existing }]) => (
        <CreateTemplateDialog
          key={key}
          open={open === key}
          onOpenChange={(next) => setOpen(next ? key : undefined)}
          title="Counter"
          existing={existing}
          onCheckAgain={() => say('checked again')}
          prepareScreenshot={preparePicture}
          readConnections={() => later(() => {
            if (key === 'failed') throw new Error('The workspace could not be reached.')
            return CONNECTIONS
          })}
          onCreate={({ title, screenshot, notes = {} }) => later(() => {
            if (title === 'Taken') throw new Error('A template by that name is being made already.')
            const noted = Object.keys(notes)
            say(`created “${title}”${screenshot ? ' with a picture' : ''}${noted.length > 0 ? `, with notes for ${noted.join(', ')}` : ''}`)
            return 'tpl-new'
          })}
          onRelease={(id) => later(() => say(`released the update to ${id}`))}
          onRetry={(id) => later(() => {
            retries.current++
            if (retries.current === 1) throw new Error('The template store could not be reached.')
            say(`sent the last change of ${id} again`)
          })}
          onViewTemplate={(id) => {
            say(`went to ${id}`)
            setOpen(undefined)
          }}
          renderTemplate={() => {
            const example = exampleTemplates()[0]!
            return (
              <div className="mx-auto flex w-60 max-w-full flex-col">
                <TemplateCard
                  title={example.metadata.title}
                  description={example.metadata.description}
                  kind={templateType(example).noun}
                  icon={templateType(example).icon}
                  creator={templateCreator(example)}
                  connections={templateServices(example).map(({ name }) => name)}
                  starred={false}
                  onStarredChange={() => say('starred it')}
                  href="#"
                  onSelect={() => say('opened its page')}
                />
              </div>
            )
          }}
          templateHref={() => '#'}
        />
      ))}
    </Section>
  )
}

const TemplateStorePages = () => {
  const { report, say } = useReport()
  const [templates] = useState(exampleTemplates)
  const [apps] = useState(() => templatable(previewOutputs(Date.now())))
  const [tab, setTab] = useState(DISCOVER_TAB)
  const [stars, setStars] = useState(['budget-tracker'])
  const [openId, setOpenId] = useState<string>()
  // The templates as they are once read, or while they are, or where they could not be.
  const [read, setRead] = useState<'ready' | 'loading' | 'failed'>('ready')
  // As if Jira were the one service the user has connected.
  const [connected, setConnected] = useState<string[]>(['JIRA'])
  // An upload under way, or why the last was refused: one whose name starts "bad" is.
  const [upload, setUpload] = useState<{ uploading?: true; problem?: string }>({})
  const [downloading, setDownloading] = useState(false)
  // As a deployment admin sees a template's page, with which they feature. The Budget tracker cannot be featured.
  const [admin, setAdmin] = useState(false)
  const [featured, setFeatured] = useState<string[]>(['jira-dashboard'])
  const list = useListView('gallery-templates', templateList(templates, new Set(stars)))
  const open = templates.find(({ id }) => id === openId)

  return (
    <Section title="TemplateStoreView, TemplatePageView, TemplateListing, ConnectionNeeds, FactStrip, Shelf (the templates, as a store lists what it has. Discover is its front: the latest created two to a line, then some of each kind, each with the way to the rest. All lists every one in the order chosen, and a tab each those of a kind; a search or a filter lists what it leaves in place of the front. The templates while they are read, and where they could not be. A template’s own page has what it makes on a tile beside its title and the way to use it, what there is to know of it at a glance, a picture of what it makes, sketched until its creator gives one, what it is for, the services it has to be connected to, each with whether it is and the way to connect it, the facts at length, and others of its kind; one that is the viewer’s own, the Budget tracker here, names the workspace it was made in under its title, which goes there, and has an Edit button, for its title, what it is for, its picture and what it says of its connections, and a Delete button, which asks first, beside its star; one whose workspace is gone, Inbox triage here, says so and has only Delete. Upload, beside Create template, takes a template in from a .gadget file, saying so while it does and why where it is refused (a file named bad…); a template’s more menu, after its star, saves it as one, and for a deployment admin (As an admin) features it for everyone or stops, but for one that cannot be featured, the Budget tracker here; and for one of someone else’s that the viewer saved, takes it out of their library again)">
      <div className="flex w-full flex-col gap-3">
        {/* Wider than the gallery's column, as a page is. */}
        <div data-preview="templates" className="relative left-1/2 flex h-[64rem] w-[min(60rem,100vw-4rem)] shrink-0 -translate-x-1/2 rounded-3xl bg-kumo-base ring-1 ring-kumo-line">
          {openId === undefined
            ? (
                <TemplateStoreView
                  tab={tab}
                  onTabChange={setTab}
                  templates={read === 'ready' ? templates : []}
                  status={read === 'loading' ? { loading: true } : read === 'failed' ? { failed: 'The connection was lost.', onRetry: () => setRead('ready') } : undefined}
                  list={list}
                  onOpenTemplate={({ id }) => setOpenId(id)}
                  templateHref={({ id }) => `#${id}`}
                  onBack={() => say('back to the library')}
                  apps={apps}
                  onCreateTemplate={(app) => say(`create a template from ${outputTitle(app)}`)}
                  onUpload={(file) => {
                    setUpload({ uploading: true })
                    setTimeout(() => {
                      setUpload(file.name.startsWith('bad') ? { problem: `Couldn’t upload ${file.name}: It isn’t a template file.` } : {})
                      if (!file.name.startsWith('bad')) say(`uploaded ${file.name}`)
                    }, 800)
                  }}
                  uploading={upload.uploading}
                  problem={upload.problem}
                />
              )
            : (
                <TemplatePageView
                  // Keyed, so that what was read of one is not carried to the next.
                  key={openId}
                  template={open}
                  starred={stars.includes(openId)}
                  onStarredChange={(on) => setStars(withStar(stars, openId, on))}
                  onUse={() => say(`use ${open?.metadata.title}`)}
                  connected={new Set(connected)}
                  onConnect={({ key }) => setConnected([...connected, key])}
                  // As if the Budget tracker were the viewer's own, and Inbox triage one of theirs whose workspace is gone.
                  owner={open?.id === 'budget-tracker'
                    ? {
                        madeIn: { title: 'Finance demos', href: '#finance-demos', onOpen: () => say('went to Finance demos, with the Budget tracker open beside') },
                        onEdit: async ({ title, screenshot, notes = {} }) => say(`edited ${open.metadata.title}: ${title}${screenshot ? ', with a new picture' : screenshot === null ? ', without its picture' : ''}${Object.keys(notes).length > 0 ? `, with notes for ${Object.keys(notes).join(', ')}` : ''}`),
                        prepareScreenshot: preparePicture,
                        readConnections: () => later(() => CONNECTIONS),
                        onDelete: () => say(`deleted ${open.metadata.title}`),
                      }
                    : open?.id === 'inbox-triage'
                      ? { onDelete: () => say(`deleted ${open.metadata.title} from the account`), orphaned: true }
                      : undefined}
                  more={{
                    onDownload: () => {
                      setDownloading(true)
                      setTimeout(() => {
                        setDownloading(false)
                        say(`downloaded ${open?.metadata.title}`)
                      }, 800)
                    },
                    downloading,
                    featuring: admin && openId !== 'budget-tracker'
                      ? { featured: featured.includes(openId), onFeaturedChange: (on) => setFeatured(on ? [...featured, openId] : featured.filter((id) => id !== openId)) }
                      : undefined,
                    // As if every one that is neither the viewer's nor the organization's were one they saved.
                    onRemove: open && !open.organization && openId !== 'budget-tracker' && openId !== 'inbox-triage'
                      ? () => {
                          say(`removed ${open.metadata.title} from the library`)
                          setOpenId(undefined)
                        }
                      : undefined,
                  }}
                  related={open ? recentlyAdded(templates).filter((other) => other.id !== open.id && templateType(other).id === templateType(open).id).slice(0, 4) : []}
                  onOpenTemplate={({ id }) => setOpenId(id)}
                  templateHref={({ id }) => `#${id}`}
                  onBack={() => setOpenId(undefined)}
                />
              )}
        </div>
        <div className="flex flex-wrap gap-2">
          {(['ready', 'loading', 'failed'] as const).map((each) => (
            <Button key={each} aria-pressed={read === each} onClick={() => { setOpenId(undefined); setRead(each) }}>
              {each === 'ready' ? 'Read' : each === 'loading' ? 'Being read' : 'Couldn’t be read'}
            </Button>
          ))}
          <Button aria-pressed={admin} onClick={() => setAdmin(!admin)}>As an admin</Button>
        </div>
        <p role="status" className="text-sm text-kumo-subtle">{report}</p>
      </div>
    </Section>
  )
}
