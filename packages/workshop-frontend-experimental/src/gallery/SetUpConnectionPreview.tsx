import { useRef, useState } from 'react'
import { AddConnectionDialog, type ConnectionChoice, type ExistingConnection } from '@/blocks/AddConnectionDialog'
import { AdminConnectionDialog } from '@/blocks/AdminConnectionDialog'
import { Composer, type ComposerHandle } from '@/blocks/Composer'
import type { ComposerConnection } from '@/blocks/ComposerConnectionLines'
import { composerOffers } from '@/chat/composerOffers'
import { ChatModelDialog } from '@/blocks/ChatModelDialog'
import { SetUpAgentDialog, type AgentAccessChoice } from '@/blocks/SetUpAgentDialog'
import { SetUpConnectionDialog, type SetUpConnectionAccount } from '@/blocks/SetUpConnectionDialog'
import { accessNameProblem } from '@/connections/agentAccess'
import { ADMIN_CHOICE, AGENT_SERVICE } from '@/connections/connectionChoices'
import { Button, Dialog } from '@gadgets/ui'
import { Section } from './Section'

const GITHUB = { name: 'GitHub', logoUrl: 'https://github.githubassets.com/favicons/favicon.svg' }
const REASON = 'I need read access to the docs repository to find where the onboarding guide lives.'
const MODELS = [{ id: 'opus', name: 'Claude Opus' }, { id: 'sonnet', name: 'Claude Sonnet' }]

// Each way the dialog can be met: no account yet, an account whose sign-in ran out, one that has
// not given access to repositories, and one that can choose which straight away.
type Case = 'none' | 'expired' | 'grant' | 'ready' | 'create'
const ACCOUNTS: Record<Case, SetUpConnectionAccount[]> = {
  none: [],
  expired: [{ id: 1, name: 'octocat', expired: true }],
  grant: [{ id: 1, name: 'octocat' }],
  ready: [{ id: 1, name: 'octocat' }, { id: 2, name: 'octocat-work' }],
  create: [{ id: 1, name: 'ada@example.com' }],
}

// Stands in for the service's own form, which a gatekeeper draws in a frame of its own.
const FakeForm = ({ onReady }: { onReady: (ready: boolean) => void }) => (
  <label className="flex flex-col gap-1.5 rounded-(--surface-radius) bg-kumo-tint p-4 text-base/5">
    <span className="text-sm text-kumo-subtle">The service’s own form, in a frame</span>
    <select className="rounded-lg bg-kumo-base px-2 py-1.5 ring-1 ring-kumo-line" defaultValue="" onChange={(event) => onReady(event.target.value !== '')}>
      <option value="" disabled>Choose a repository</option>
      <option value="docs">acme/docs</option>
      <option value="site">acme/site</option>
    </select>
  </label>
)

const later = <T,>(value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), 700))

// What an agent made for a gadget can be given: the gadget and what it is bound to, given unless
// switched off, then the rest of what the workspace has, left out unless switched on.
const ACCESS: AgentAccessChoice[] = [
  { id: 7, title: 'Tip jar', detail: 'This gadget', kind: 'app', name: 'GADGET', given: true },
  { id: 3, title: 'cloudflare/gadgets', detail: 'GitHub', service: GITHUB, name: 'GITHUB', given: true },
  { id: 5, title: 'Claude Haiku', detail: 'AI model', kind: 'model', name: 'LLM', given: true },
  { id: 9, title: 'Team calendar', detail: 'Google', service: { name: 'Google' }, name: 'GOOGLE' },
  { id: 10, title: 'Deployment admin', detail: 'This deployment’s admin settings, and writes it can ask for', kind: 'admin', name: 'ADMIN' },
  { id: 11, title: 'Inbox', detail: 'Agent · thinks with Claude Sonnet', kind: 'agent', name: 'AGENT' },
]

// The ways an agent is set up: asked for by a chat's agent, or added by the user, with what it can use.
type AgentCase = 'asked' | 'access' | 'names' | 'reading'

/** Setting up what an agent asked to be connected to, or to have created, and an agent it asked for. */
export const SetUpConnectionPreview = () => {
  const [open, setOpen] = useState<Case>()
  const [agentOpen, setAgentOpen] = useState(false)
  const [agentCase, setAgentCase] = useState<AgentCase>('asked')
  const openAgent = (shown: AgentCase) => {
    setAgentCase(shown)
    setAgentOpen(true)
  }
  // Which model the agent asked for: one of a kind the user has, a decision model, of which they
  // have none, or one whose kind could not be read.
  const [modelAsked, setModelAsked] = useState<'language' | 'decision' | 'unread'>()
  const [ready, setReady] = useState(false)
  const [selected, setSelected] = useState(1)
  const [said, setSaid] = useState('Choose one to open it.')
  const shown = open ?? 'ready'

  return (
    <Section title="SetUpConnectionDialog, SetUpAgentDialog (what an agent asked to be connected to, set up from its card’s Set up: with no account yet, the way on to the service to connect one; with an account whose sign-in ran out, Sign in again; with one that has not given access to this kind of resource, Give access; and once it can, the service’s own form for which one, in a frame, filled in with what the agent knew, Connect waiting for a choice. Each step that opens a window of the service’s waits for it, saying so, and can open it again. Titled and labelled so, it creates what the agent asked for instead. An agent the chat asked for is named and given a model, and a model it asked for is one of the user's of the kind its gadget calls. An agent is also given what its runs can use, each with a switch: made for an app, the app and what it is connected to are on to start with, and the rest of what the workspace has is off; in developer mode each has the name its runs’ code knows it by, renamed in place, and refused with why where two share one; and it says so while what it can use is read)">
      <Button onClick={() => setOpen('none')}>No account yet</Button>
      <Button onClick={() => setOpen('expired')}>Sign-in expired</Button>
      <Button onClick={() => setOpen('grant')}>Needs access</Button>
      <Button onClick={() => { setReady(false); setOpen('ready') }}>Choose which</Button>
      <Button onClick={() => setOpen('create')}>Create a document</Button>
      <Button onClick={() => openAgent('asked')}>Set up an agent</Button>
      <Button onClick={() => openAgent('access')}>Set up an agent, with what it can use</Button>
      <Button onClick={() => openAgent('names')}>…in developer mode</Button>
      <Button onClick={() => openAgent('reading')}>…while that is read</Button>
      <Button onClick={() => setModelAsked('language')}>Add a model</Button>
      <Button onClick={() => setModelAsked('decision')}>Add a decision model, with none</Button>
      <Button onClick={() => setModelAsked('unread')}>Add a model, unreadable</Button>
      <p role="status" className="w-full text-sm text-kumo-subtle">{said}</p>
      <SetUpConnectionDialog
        open={open !== undefined}
        onOpenChange={(next) => { if (!next) setOpen(undefined) }}
        {...(shown === 'create' ? { name: 'Google Docs', title: 'Create Document: Weekly notes', accept: { label: 'Create', pending: 'Creating…' } } : GITHUB)}
        resource={shown === 'create' ? undefined : 'GitHub repository'}
        reason={REASON}
        accounts={ACCOUNTS[shown]}
        selectedAccountId={ACCOUNTS[shown].some(({ id }) => id === selected) ? selected : ACCOUNTS[shown][0]?.id}
        onSelectAccount={setSelected}
        onConnectAccount={() => later(true).then((went) => { setSaid('Would open GitHub to connect an account.'); return went })}
        onReconnect={() => later(true).then((went) => { setSaid('Would open GitHub to sign in again.'); return went })}
        onGrant={shown === 'grant' ? () => later(true).then((went) => { setSaid('Would open GitHub to give access to repositories.'); return went }) : undefined}
        configurator={shown === 'create' ? undefined : <FakeForm onReady={setReady} />}
        ready={shown === 'create' || ready}
        onAccept={() => later(true).then((went) => { setSaid(shown === 'create' ? 'Created it, and approved the agent’s changes.' : 'Connected it, and handed it to the agent.'); setOpen(undefined); return went })}
      />
      <SetUpAgentDialog
        open={agentOpen}
        onOpenChange={setAgentOpen}
        reason={agentCase === 'asked' ? 'I need an agent that writes a short joke each time the gadget’s button is pressed.' : undefined}
        models={MODELS}
        initialModel="sonnet"
        access={agentCase === 'asked' ? undefined : { choices: agentCase === 'reading' ? undefined : ACCESS, nameProblem: accessNameProblem, showsNames: agentCase === 'names' }}
        onSetUp={(setup) => later(undefined).then(() => setSaid(`Set up ${setup.name}, thinking with ${setup.modelId}, ${setup.access.length > 0 ? `given ${setup.access.map(({ name }) => `env.${name}`).join(', ')}` : 'given nothing'}.`))}
      />
      <ChatModelDialog
        open={modelAsked !== undefined}
        onOpenChange={(next) => { if (!next) setModelAsked(undefined) }}
        reason={modelAsked === 'decision'
          ? 'I need a decision model so the inbox gadget can tell which messages are urgent.'
          : 'I need a language model so the notes gadget can summarize each note as it is saved.'}
        models={MODELS.map((model) => ({ ...model, kind: 'language' as const }))}
        only={modelAsked === 'decision' ? 'decision' : 'language'}
        unread={modelAsked === 'unread'}
        initialModel="sonnet"
        onAdd={(modelId) => later(undefined).then(() => setSaid(`Added ${modelId}, and handed it to the agent.`))}
      />
    </Section>
  )
}

// What the workspace of an app already has, which the app is given as it is: the last is refused.
const EXISTING: ExistingConnection[] = [
  { key: '3', service: { name: 'GitHub', logoUrl: GITHUB.logoUrl }, title: 'cloudflare/gadgets', description: 'GitHub' },
  { key: '9', service: { name: 'Google' }, title: 'Team calendar', description: 'Google' },
  { key: '11', service: AGENT_SERVICE, title: 'Inbox', description: 'Agent · thinks with Claude Sonnet' },
  { key: 'refused', service: { name: 'Notion' }, title: 'Roadmap', description: 'Notion' },
]

const CHOICES: ConnectionChoice[] = [
  { key: 'repo', service: { name: 'GitHub', logoUrl: GITHUB.logoUrl }, title: 'Repository', description: 'Code, issues and pull requests', connected: true },
  { key: 'sheet', service: { name: 'Google' }, title: 'Spreadsheet', description: 'A Google Sheets file', connected: true },
  { key: 'doc', service: { name: 'Google' }, title: 'Document', description: 'A Google Docs file', connected: true },
  { key: 'page', service: { name: 'Notion' }, title: 'Page', description: 'A page and what is under it', connected: false },
  { key: 'team', service: { name: 'Linear' }, title: 'Team', description: 'A team’s issues and cycles', connected: false },
]

// The service a link pasted into the draft is of, told by its host, or none the preview knows.
type LinkService = 'GitHub' | 'Notion' | 'Google'
const linkService = (url: string): LinkService | undefined => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined
  }
  const { hostname, pathname } = parsed
  if (hostname === 'github.com') return 'GitHub'
  if (hostname === 'notion.so' || hostname.endsWith('.notion.so')) return 'Notion'
  if (hostname === 'docs.google.com' && pathname.startsWith('/document/')) return 'Google'
  return undefined
}
const LINK_KINDS: Record<LinkService, string> = { GitHub: 'Repository', Notion: 'Page', Google: 'Google Doc' }
const LINK_TITLES: Record<LinkService, string> = { GitHub: 'cloudflare/gadgets', Notion: 'Q3 plan', Google: 'Q3 plan' }
const linkConnection = (url: string, service: LinkService) => ({
  key: `link:${url}`,
  title: LINK_KINDS[service],
  kind: LINK_KINDS[service],
  service: { name: service, logoUrl: service === 'GitHub' ? GITHUB.logoUrl : undefined },
})

/** Adding a connection to a draft from the + menu, and one made from a link pasted into it. */
export const AddConnectionPreview = () => {
  const composer = useRef<ComposerHandle>(null)
  const [choosing, setChoosing] = useState(false)
  const [chosen, setChosen] = useState<ConnectionChoice>()
  const [ready, setReady] = useState(false)
  const [loading, setLoading] = useState(false)
  // Added to an app from its settings, rather than to the draft: what its workspace has comes
  // first, and a deployment admin is offered the admin connection.
  const [forApp, setForApp] = useState(false)
  const [said, setSaid] = useState('Open + and choose a service, or paste or type a Google Doc’s, GitHub’s or Notion’s link.')
  // The services as the + menu offers them, each opening the dialog at its kinds, or at the form of its one.
  const [within, setWithin] = useState<string>()
  const [addActions] = useState(() => ({
    offers: composerOffers({
      formats: [],
      templates: [],
      stars: [],
      services: [...new Set(CHOICES.map(({ service }) => service.name))].map((name) => {
        const kinds = CHOICES.filter(({ service }) => service.name === name)
        return { key: name, service: kinds[0]!.service, connected: kinds[0]!.connected, kinds }
      }),
      onStartWith: () => {},
      onConnect: ({ service, kinds }) => {
        setWithin(kinds.length > 1 ? service.name : undefined)
        setChosen(kinds.length > 1 ? undefined : kinds[0])
        setChoosing(true)
      },
    }),
  }))
  // The links found in the draft, each as far as it has come: a Google Doc's connects by itself,
  // a GitHub one waits for the service to be connected, and a Notion one for an account to be chosen.
  const [links, setLinks] = useState<{ url: string; service: LinkService; step: 'asked' | 'connecting' | 'made' | 'failed' }[]>([])
  const step = (url: string, next: 'connecting' | 'made' | 'failed') => setLinks((current) => current.map((link) => (link.url === url ? { ...link, step: next } : link)))
  const make = (url: string, service: LinkService) => {
    step(url, 'connecting')
    setTimeout(() => {
      step(url, url.includes('missing') ? 'failed' : 'made')
      if (!url.includes('missing')) composer.current?.addConnection({ ...linkConnection(url, service), title: LINK_TITLES[service] }, url)
    }, 900)
  }
  const found = (urls: string[]) => {
    const known = urls.flatMap((url) => {
      const service = linkService(url)
      return service && !links.some((link) => link.url === url) ? [{ url, service, step: 'asked' as const }] : []
    })
    setLinks((current) => [...current, ...known])
    for (const { url, service } of known) if (service === 'Google') make(url, service)
  }
  const lines = links.map(({ url, service, step: at }): ComposerConnection => {
    const line = linkConnection(url, service)
    if (at === 'made') return { ...line, title: LINK_TITLES[service] }
    if (at === 'connecting') return { ...line, pending: true }
    if (at === 'failed') return { ...line, problem: 'Couldn’t connect it: Requested entity was not found.', ask: { label: 'Choose…', onAct: () => close(true) } }
    if (service === 'GitHub') return { ...line, note: 'Connect GitHub to add it', ask: { label: 'Connect', onAct: () => make(url, service) } }
    return { ...line, note: 'Which account?', ask: { label: 'Choose account', choices: [{ id: '1', label: 'ada@example.com' }, { id: '2', label: 'ada@work.example' }], onChoose: () => make(url, service) } }
  })
  // Each opening starts at the choice; closing leaves the page shown as it is, to close.
  const close = (next: boolean) => {
    setChoosing(next)
    if (!next) return
    setChosen(undefined)
    setWithin(undefined)
  }

  return (
    <Section title="AddConnectionDialog, then SetUpConnectionDialog with Back, AdminConnectionDialog, and ComposerConnectionLines (the + menu’s services, found by typing, yours first, each opening at which of its kinds, or at the form of its one, with Back to the list, which the button opens at with every service’s, the one dialog going from page to page, its surface taking each one’s size; then it is a pill at the start of the draft, to go with the message, and is refused beside a skill; added to an app from its settings, what its workspace already has is listed first, each given as it is at once, saying so while it is and why where it could not be, as Roadmap; a deployment admin is offered Deployment admin, whose page says what it lets be read and who can open the workspace while it has it; a link pasted, or typed and ended with a space, is a line over the draft while it waits on something: a Google Doc’s connects by itself, connecting, then a pill at the start of the draft, the link gone from the words, or says why not, with “missing” in it, offering the form; GitHub’s waits for Connect; Notion’s for which account; taking a line off leaves the link as it was written)">
      <Button onClick={() => { setLoading(false); setForApp(false); close(true) }}>Add a connection</Button>
      <Button onClick={() => { setLoading(true); setForApp(false); close(true) }}>While services are read</Button>
      <Button onClick={() => { setLoading(false); setForApp(true); close(true) }}>Add to an app, as a deployment admin</Button>
      <div className="w-full">
        <Composer
          ref={composer}
          onSend={(text, _files, command, connections) => {
            setSaid(`Sent “${text}”${connections?.length ? ` with ${connections.map(({ title }) => title).join(' and ')}` : ''}${command ? ` using ${command.title}` : ''}.`)
            return true
          }}
          addActions={addActions}
          links={{ lines, onFound: found, onRemove: (key) => setLinks((current) => current.filter((link) => `link:${link.url}` !== key)), onPresent: () => {}, onSent: () => setLinks([]) }}
          commands={[{ key: 'brief', name: 'meeting-brief', title: 'Meeting Brief', description: 'Before a meeting, gather who is coming.', kind: 'skill' }]}
        />
      </div>
      <p role="status" className="w-full text-sm text-kumo-subtle">{said}</p>
      <Dialog open={choosing} onOpenChange={close} wide={chosen !== undefined && chosen.key !== ADMIN_CHOICE.key} page={chosen ? { key: chosen.key, depth: 1 } : { key: '', depth: 0 }}>
        {!chosen ? (
          <AddConnectionDialog
            open={choosing}
            onOpenChange={close}
            to={forApp ? '“Tip jar”' : 'this chat'}
            service={within}
            choices={loading ? undefined : [...(forApp ? [ADMIN_CHOICE] : []), ...CHOICES.filter(({ service }) => within === undefined || service.name === within)]}
            onChoose={setChosen}
            existing={forApp ? {
              connections: EXISTING,
              onUse: async ({ key, title }) => {
                await later(true)
                if (key === 'refused') throw new Error('This connection is no longer available.')
                setSaid(`Gave ${title} to “Tip jar” as it is.`)
                close(false)
              },
            } : undefined}
          />
        ) : chosen.key === ADMIN_CHOICE.key ? (
          <AdminConnectionDialog
            open={choosing}
            onOpenChange={close}
            onBack={() => setChosen(undefined)}
            feedbackReports
            onAdd={async () => {
              await later(true)
              setSaid('Added the deployment admin connection to “Tip jar”.')
            }}
          />
        ) : (
          <SetUpConnectionDialog
            open={choosing}
            onOpenChange={close}
            name={chosen.service.name}
            logoUrl={chosen.service.logoUrl}
            resource={chosen.title}
            onBack={() => setChosen(undefined)}
            accounts={chosen.connected ? [{ id: 1, name: chosen.service.name === 'GitHub' ? 'octocat' : 'ada@example.com' }] : []}
            selectedAccountId={1}
            onSelectAccount={() => {}}
            onConnectAccount={() => later(true)}
            onReconnect={() => later(true)}
            configurator={<FakeForm onReady={setReady} />}
            ready={ready}
            onAccept={async () => {
              await later(true)
              composer.current?.addConnection({ key: `${chosen.key}-${Date.now()}`, title: chosen.key === 'repo' ? 'cloudflare/gadgets' : 'Q3 forecast', kind: chosen.title, service: chosen.service })
              close(false)
              return true
            }}
          />
        )}
      </Dialog>
    </Section>
  )
}
