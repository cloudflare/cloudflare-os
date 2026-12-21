import type { ToolStepEntry } from './ToolStep'

type ClauseKind =
  | 'thought'
  | 'read'
  | 'wrote'
  | 'edited'
  | 'code'
  | 'searched'
  | 'fetched'
  | 'created'
  | 'observation'
  | 'inspected'
  | 'connected'
  | 'wired'
  | 'gadget'
  | 'observed'
  | 'listed'
  | 'requestedConnection'
  | 'received'
  | 'other'

// `target` is what the summary names; `full` is what it stands for, so that two files that shorten to the
// same name (`src/index.ts`, `test/index.ts`) are still counted as two.
type Token = { kind: ClauseKind; target?: string; full?: string }
type Target = { short: string; full: string }

const MAX_TARGET = 28

const trimTarget = (value: string) => {
  const clean = value.trim()
  return clean.length > MAX_TARGET ? `${clean.slice(0, MAX_TARGET - 1)}…` : clean
}

const shortFile = (value: string) => {
  const clean = value.trim().replace(/\/+$/, '')
  const base = clean.includes('/') ? clean.slice(clean.lastIndexOf('/') + 1) : clean
  return trimTarget(base || clean)
}

const shortHost = (value: string) => trimTarget(value.trim().replace(/^www\./, ''))

// Keep acronyms ("API", "Q3", "SQL") uppercase when lowercasing a fallback verb phrase.
const lowerStart = (value: string) => {
  const clean = value.trim().replace(/…$/, '')
  if (!clean) return clean
  if (/^[A-Z]{2,}\b/.test(clean) || /^[A-Z]\d/.test(clean)) return clean
  return clean[0]!.toLowerCase() + clean.slice(1)
}

const capitalize = (value: string) => (value ? value[0]!.toUpperCase() + value.slice(1) : value)

const classify = (step: ToolStepEntry): Token | undefined => {
  if (step.type === 'writing') return undefined
  if (step.type === 'thinking') return { kind: 'thought' }
  if (step.type === 'observation') {
    const label = step.label.trim()
    const match = /^Read (.+)$/.exec(label)
    return { kind: 'observation', target: trimTarget(match ? match[1]! : label) }
  }

  const label = step.label.trim().replace(/…$/, '')
  let match: RegExpExecArray | null
  if ((match = /^Read (.+)$/.exec(label))) return { kind: 'read', target: shortFile(match[1]!), full: match[1]!.trim() }
  if ((match = /^Wrote (.+)$/.exec(label))) return { kind: 'wrote', target: shortFile(match[1]!), full: match[1]!.trim() }
  if ((match = /^Edited (.+)$/.exec(label))) return { kind: 'edited', target: shortFile(match[1]!), full: match[1]!.trim() }
  if (/^Ran code$/i.test(label)) return { kind: 'code' }
  if ((match = /^Searched(?: (.+))?$/.exec(label))) return { kind: 'searched', target: match[1] ? trimTarget(match[1]) : undefined }
  if ((match = /^Fetched (.+)$/.exec(label))) {
    // The label names only the site: pages are told apart by the URL the step shows.
    const url = step.type === 'call' ? step.sections.find((section) => section.label === 'URL')?.text.trim() : undefined
    return { kind: 'fetched', target: shortHost(match[1]!), full: url || match[1]!.trim() }
  }
  if ((match = /^Created (?:gadget|worktree) (.+)$/.exec(label))) return { kind: 'created', target: trimTarget(match[1]!) }
  if ((match = /^Created (.+)$/.exec(label))) return { kind: 'created', target: trimTarget(match[1]!) }
  if ((match = /^Inspected (.+)$/.exec(label))) return { kind: 'inspected', target: trimTarget(match[1]!) }
  if ((match = /^Connected (.+)$/.exec(label))) return { kind: 'connected', target: trimTarget(match[1]!) }
  if ((match = /^Wired up (.+)$/.exec(label))) return { kind: 'wired', target: trimTarget(match[1]!) }
  if (/^Used the gadget$/i.test(label)) return { kind: 'gadget' }
  if (/^Observed your changes$/i.test(label)) return { kind: 'observed' }
  if ((match = /^Listed (.+)$/.exec(label))) return { kind: 'listed', target: trimTarget(match[1]!) }
  if ((match = /^Requested connection(?: (.+))?$/.exec(label))) return { kind: 'requestedConnection', target: match[1] ? trimTarget(match[1]) : undefined }
  if ((match = /^Received (.+)$/.exec(label))) return { kind: 'received', target: trimTarget(match[1]!) }
  return { kind: 'other', target: lowerStart(label) }
}

const singleLabel = (step: ToolStepEntry): string => {
  if (step.type === 'thinking') return step.running ? 'Thinking…' : 'Thought'
  if (step.type === 'writing') return 'Writing'
  const clean = step.label.trim().replace(/…$/, '')
  const fetched = /^Fetched (.+)$/.exec(clean)
  const label = fetched ? `Fetched ${shortHost(fetched[1]!)}` : clean
  // What a call was asked to do is its label, whether or not it was done.
  return failed(step) ? `${label} · failed` : label
}

const failed = (step: ToolStepEntry) => step.type === 'call' && Boolean(step.error)

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

const phraseFor = (
  kind: ClauseKind,
  targets: Target[],
  count: number,
  { soleGroup, hasFileRead }: { soleGroup: boolean; hasFileRead: boolean },
): string => {
  const distinct = [...new Map(targets.map((target) => [target.full, target.short])).values()]
  // Two of them that would be named alike are counted rather than named, as one name would stand for both.
  const named = new Set(distinct).size === distinct.length
  const unique = distinct
  const first = named ? unique[0] : undefined
  switch (kind) {
    case 'thought':
      return 'thought'
    case 'read':
      if (unique.length === 1 && first) return `read ${first}`
      if (named && soleGroup && unique.length === 2 && unique[0]!.length <= 16 && unique[1]!.length <= 16) {
        return `read ${unique[0]} and ${unique[1]}`
      }
      return `read ${plural(unique.length || count, 'file', 'files')}`
    case 'wrote':
      if (unique.length === 1 && first) return `wrote ${first}`
      return `wrote ${plural(unique.length || count, 'file', 'files')}`
    case 'edited':
      if (unique.length === 1 && first) return `edited ${first}`
      return `edited ${plural(unique.length || count, 'file', 'files')}`
    case 'code':
      return 'ran code'
    case 'searched':
      if (count === 1 && first) return `searched ${first}`
      return 'searched code'
    case 'fetched':
      if (unique.length === 1 && first) return `fetched ${first}`
      return `fetched ${plural(unique.length || count, 'page', 'pages')}`
    case 'created':
      if (unique.length === 1 && first) return `created ${first}`
      return `created ${plural(unique.length || count, 'item', 'items')}`
    case 'observation': {
      const verb = hasFileRead ? 'checked' : 'read'
      if (unique.length === 1 && first) return `${verb} ${first}`
      return `${verb} ${plural(unique.length || count, 'resource', 'resources')}`
    }
    case 'inspected':
      if (unique.length === 1 && first) return `inspected ${first}`
      return `inspected ${plural(unique.length || count, 'binding', 'bindings')}`
    case 'connected':
      if (unique.length === 1 && first) return `connected ${first}`
      return `connected ${plural(unique.length || count, 'binding', 'bindings')}`
    case 'wired':
      if (unique.length === 1 && first) return `wired up ${first}`
      return `wired up ${plural(unique.length || count, 'binding', 'bindings')}`
    case 'gadget':
      return 'used the gadget'
    case 'observed':
      return 'checked your changes'
    case 'listed':
      if (unique.length === 1 && first) return `listed ${first}`
      return 'listed resources'
    case 'requestedConnection':
      if (unique.length === 1 && first) return `requested ${first}`
      return 'requested a connection'
    case 'received':
      if (unique.length === 1 && first) return `received ${first}`
      return `received ${plural(unique.length || count, 'update', 'updates')}`
    case 'other':
      return first || 'ran a step'
  }
}

/**
 * Turns a reply's trace steps into a concise, human-sounding one-line summary (e.g.
 * "Read layout.tsx and wrote content.md", "Read 3 files, edited worker.ts, and ran code", or
 * "Ran code" for a single step) without calling a model.
 */
export const traceSummary = (steps: readonly ToolStepEntry[]): string => {
  const relevant = steps.filter((step) => step.type !== 'writing')
  if (relevant.length === 0) return ''
  if (relevant.length === 1) return singleLabel(relevant[0]!)

  // A call that failed did not do what its label says: it is not counted among what was done, and the
  // summary says that some failed, however many other things it names.
  const failures = relevant.filter(failed).length
  const fails = plural(failures, 'step failed', 'steps failed')
  const tokens = relevant.filter((step) => !failed(step)).map(classify).filter((token): token is Token => token !== undefined)
  if (tokens.length === 0) return failures > 0 ? capitalize(fails) : ''
  const done = summarize(tokens)
  return failures > 0 ? `${done} · ${fails}` : done
}

const summarize = (tokens: Token[]): string => {

  // Filler thinking steps between tool calls add noise; keep thinking only if that's all it did.
  const concrete = tokens.filter(({ kind }) => kind !== 'thought')
  const kept = concrete.length > 0 ? concrete : tokens

  const order: Array<{ key: string; kind: ClauseKind; targets: Target[]; count: number }> = []
  const byKey = new Map<string, (typeof order)[number]>()
  for (const token of kept) {
    const key = token.kind === 'other' ? `other:${token.target ?? ''}` : token.kind
    let bucket = byKey.get(key)
    if (!bucket) {
      bucket = { key, kind: token.kind, targets: [], count: 0 }
      byKey.set(key, bucket)
      order.push(bucket)
    }
    bucket.count += 1
    if (token.target) bucket.targets.push({ short: token.target, full: token.full ?? token.target })
  }

  const hasFileRead = byKey.has('read')
  const soleGroup = order.length === 1
  const clauses = order.map(({ kind, targets, count }) => phraseFor(kind, targets, count, { soleGroup, hasFileRead }))

  if (clauses.length === 1) return capitalize(clauses[0]!)
  if (clauses.length === 2) return `${capitalize(clauses[0]!)} and ${clauses[1]}`
  if (clauses.length === 3) return `${capitalize(clauses[0]!)}, ${clauses[1]}, and ${clauses[2]}`
  return `${capitalize(clauses[0]!)}, ${clauses[1]}, and ${clauses.length - 2} more`
}
