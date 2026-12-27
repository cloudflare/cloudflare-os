// Where a link may be, up to the space or the quote that ends it for certain.
const CANDIDATE = /https:\/\/[^\s<>[\]"']+/g
// What ends a sentence or a clause rather than the link it follows.
const PROSE = /[.,;:!?(]+$/

// The link at the start of `candidate`: up to a closing parenthesis it did not open, as one that
// wraps it in prose does, and without what ends the sentence after it. Those it opens itself stay,
// as in `https://en.wikipedia.org/wiki/Mercury_(planet)`. Nothing where only the scheme is left.
const linkOf = (candidate: string) => {
  let open = 0
  let end = candidate.length
  for (let at = 0; at < candidate.length; at += 1) {
    if (candidate[at] === '(') open += 1
    else if (candidate[at] === ')' && (open -= 1) < 0) {
      end = at
      break
    }
  }
  const url = candidate.slice(0, end).replace(PROSE, '')
  return url.length > 'https://'.length ? url : undefined
}

// Each link in `text` with where it starts. After one cut short, what follows it is looked at
// again, as another may start there.
const spans = (text: string) => {
  const found: { url: string; index: number }[] = []
  const pattern = new RegExp(CANDIDATE)
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const url = linkOf(match[0])
    if (url) {
      found.push({ url, index: match.index })
      pattern.lastIndex = match.index + url.length
    }
  }
  return found
}

/** `text` as its words and the links among them, in the order they come: what a sent message draws each link as a pill for. */
export const splitLinks = (text: string): ({ text: string } | { url: string })[] => {
  const pieces: ({ text: string } | { url: string })[] = []
  let at = 0
  for (const { url, index } of spans(text)) {
    if (index > at) pieces.push({ text: text.slice(at, index) })
    pieces.push({ url })
    at = index + url.length
  }
  if (at < text.length) pieces.push({ text: text.slice(at) })
  return pieces
}

/** The links in `text`, each once, in the order they come: those pasted into a draft together. */
export const linksIn = (text: string): string[] => [...new Set(spans(text).map(({ url }) => url))]

/**
 * The link just finished in a draft: the one that ends where the space or new line before `caret`
 * was typed, which is when a link written out by hand is done. Nothing while it is still being
 * typed, or where what ends there is not a link.
 */
export const linkEndedAt = (text: string, caret: number): string | undefined => {
  if (caret < 1 || !/\s/.test(text[caret - 1])) return undefined
  const before = text.slice(0, caret - 1)
  const start = before.search(/https:\/\/\S*$/)
  return start < 0 ? undefined : linksIn(before.slice(start))[0]
}
