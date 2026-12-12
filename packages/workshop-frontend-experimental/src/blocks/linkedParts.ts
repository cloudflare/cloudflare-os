import { splitLinks } from './draftLinks'
import type { UserMessagePart } from './UserMessage'

/** A stretch of a message as it is drawn: a link written in its words is one of its own. */
export type ShownPart = UserMessagePart | { type: 'link'; url: string }

type Capsule = Extract<UserMessagePart, { type: 'capsule' }>

// A space between the words and what is after them.
const isGap = (part: ShownPart | undefined) => part?.type === 'text' && !part.text.trim()

const placeOf = (url: string) => {
  try {
    const { hostname, pathname } = new URL(url)
    return { host: hostname.replace(/^www\./, ''), path: pathname.split('/').filter(Boolean) }
  } catch {
    return undefined
  }
}

// A step of an address that names one thing wherever it is kept, as a file's id does.
const ID = /^[\w-]{20,}$/
const siteOf = (host: string) => host.split('.').slice(-2).join('.')

/**
 * Whether two addresses are of one thing: the same place, whatever is asked of it there (`?tab=…`,
 * `#slide=…`), or places on one site named by the same id, as a file is in Google Slides and in
 * Drive.
 */
export const sameThing = (one: string, other: string) => {
  const [a, b] = [placeOf(one), placeOf(other)]
  if (!a || !b) return false
  if (a.host === b.host && a.path.join('/') === b.path.join('/')) return true
  return siteOf(a.host) === siteOf(b.host) && a.path.some((step) => ID.test(step) && b.path.includes(step))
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
