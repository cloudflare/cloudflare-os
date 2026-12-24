import { splitLinks } from './draftLinks'
import type { UserMessagePart } from './UserMessage'

/** A stretch of a message as it is drawn: a link written in its words is one of its own. */
export type ShownPart = UserMessagePart | { type: 'link'; url: string }

type Capsule = Extract<UserMessagePart, { type: 'capsule' }>

// A space between the words and what is after them.
const isGap = (part: ShownPart | undefined) => part?.type === 'text' && !part.text.trim()

const placeOf = (url: string) => {
  try {
    const { hostname, pathname, searchParams } = new URL(url)
    return { host: hostname.replace(/^www\./, ''), path: pathname.split('/').filter(Boolean), asked: searchParams }
  } catch {
    return undefined
  }
}

// Whether two addresses of one place ask for different things there: something both name, differently.
const differ = (one: URLSearchParams, other: URLSearchParams) => [...one.keys()].some((name) => other.has(name) && other.get(name) !== one.get(name))

// The id Google names a file or folder by wherever it is kept: the step after `d` in its editor's
// address and in Drive's, or after `folders`. No other site is known to keep one thing at two
// addresses, and a long step two addresses share may be anything, such as the name of the
// organization two repositories are in.
const googleId = ({ host, path }: { host: string; path: string[] }) => {
  if (host !== 'google.com' && !host.endsWith('.google.com')) return undefined
  const at = path.findIndex((step) => step === 'd' || step === 'folders')
  return at < 0 ? undefined : path[at + 1]
}

// The conversation a Google Chat address names, and the thread in it where it names one: a link
// copied from a message says `dm` or `room` and ends with the message, where the connection made
// of it always says `room` and stops at the thread.
const chatId = ({ host, path }: { host: string; path: string[] }) =>
  host === 'chat.google.com' && (path[0] === 'room' || path[0] === 'dm') && path[1] ? `${path[1]}/${path[2] ?? ''}` : undefined

/**
 * Whether two addresses are of one thing: the same place, whatever more one asks of it there
 * (`?tab=…`, `#slide=…`) but not where they name different things there, as two calendars are
 * (`?cid=…`); the same Google file, which its editor and Drive each have an address for; or the
 * same Google Chat conversation or thread, however its link was copied.
 */
export const sameThing = (one: string, other: string) => {
  const [a, b] = [placeOf(one), placeOf(other)]
  if (!a || !b) return false
  if (a.host === b.host && a.path.join('/') === b.path.join('/') && !differ(a.asked, b.asked)) return true
  const id = googleId(a) ?? chatId(a)
  return id !== undefined && id === (googleId(b) ?? chatId(b))
}

/**
 * A message as it is drawn: each link in its words a part of its own, which is a pill. A link
 * that was made a connection is sent as both, the link where it was written and the connection
 * after the words; drawn, the two are one pill, the connection by its name where the link was
 * written, which goes where the link went.
 */
export const linkedParts = (parts: readonly UserMessagePart[]): ShownPart[] => {
  const split = parts.flatMap((part): ShownPart[] =>
    part.type === 'text' ? splitLinks(part.text).map((piece) => ('url' in piece ? { type: 'link', url: piece.url } : { type: 'text', text: piece.text })) : [part])
  const connections = split.filter((part): part is Capsule => part.type === 'capsule')
  // Those drawn where their link is, which are not drawn again where they were sent.
  const placed = new Set<ShownPart>()
  const named = split.map((part) => {
    if (part.type !== 'link') return part
    const { url } = part
    const connection = connections.find((each) => each.url !== undefined && sameThing(each.url, url))
    if (!connection) return part
    placed.add(connection)
    return { ...connection, url }
  })
  const shown: ShownPart[] = []
  for (const part of named) {
    if (!placed.has(part)) shown.push(part)
    // Nor is the space that set it apart from the words.
    else if (isGap(shown.at(-1))) shown.pop()
  }
  return shown
}
