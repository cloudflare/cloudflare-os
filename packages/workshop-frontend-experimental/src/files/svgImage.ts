// An SVG is a document that can run script and load from elsewhere, but given to the browser as an
// image (`<img>`) it does neither. What is left is it being opened in a tab of its own, where it
// is a page: from a `blob:` URL, which is of the app's origin, it would run as the app. From a
// `data:` URL it has no origin, so it can do no more there than any page on the web.

/** What an SVG is typed as, wherever it is given to the browser. */
export const SVG_TYPE = 'image/svg+xml'

/** Whether a file is an SVG, by what it says it is or else by its name. */
export const isSvgImage = ({ name, type }: { name: string; type: string }) => {
  const essence = type.split(';')[0].trim().toLowerCase()
  return essence === SVG_TYPE || (!essence.startsWith('image/') && /\.svg$/i.test(name))
}

/** Whether `text` is drawn as an SVG, as far as can be told without parsing it. */
export const looksLikeSvg = (text: string) => /<svg[\s>]/i.test(text)

/**
 * Whether a file starts as an SVG does, from its first bytes or their text: an `svg` element,
 * after whatever XML may put before it (processing instructions, comments, a DOCTYPE), walked
 * through one after another rather than searched for, so that `<svg` inside one of them, or in a
 * page of some other kind, does not count. Ported from workshop-frontend's `inlineImages`.
 *
 * It uses nothing from outside itself: the frame of a live view runs it from its own text
 * (`blocks/inlineViewFrame.ts`), where nothing else of the app is.
 */
export const startsAsSvg = (head: string | Uint8Array): boolean => {
  if (typeof head !== 'string') {
    const encoding = head[0] === 0xff && head[1] === 0xfe ? 'utf-16le'
      : head[0] === 0xfe && head[1] === 0xff ? 'utf-16be' : 'utf-8'
    head = new TextDecoder(encoding).decode(head)
  }
  let text = head.trimStart()
  for (;;) {
    if (text.startsWith('<?')) {
      const end = text.indexOf('?>')
      if (end === -1) return false
      text = text.slice(end + 2).trimStart()
      continue
    }
    if (text.startsWith('<!--')) {
      const end = text.indexOf('-->')
      if (end === -1) return false
      text = text.slice(end + 3).trimStart()
      continue
    }
    if (!/^<!DOCTYPE\s+(?:[\w.-]+:)?svg[\s>]/i.test(text)) break
    // A '>' inside a quoted identifier or an internal subset does not end the DOCTYPE.
    let quote = ''
    let subset = 0
    let end = -1
    for (let i = 9; i < text.length; i++) {
      const char = text[i]
      if (quote) {
        if (char === quote) quote = ''
      } else if (text.startsWith('<!--', i)) {
        const commentEnd = text.indexOf('-->', i + 4)
        if (commentEnd === -1) return false
        i = commentEnd + 2
      } else if (char === '"' || char === "'") quote = char
      else if (char === '[') subset++
      else if (char === ']') subset--
      else if (char === '>' && subset === 0) {
        end = i
        break
      }
    }
    if (end === -1) return false
    text = text.slice(end + 1).trimStart()
  }
  return /^<(?:[\w.-]+:)?svg[\s/>]/i.test(text)
}

// Through `btoa` a piece at a time, as spreading all of a large file into one call overflows the stack.
const CHUNK = 0x8000

/** An address an SVG's bytes are shown from as an image, of no origin. Only ever for an `<img>`. */
export const svgDataUrl = (bytes: Uint8Array) => {
  let binary = ''
  for (let at = 0; at < bytes.length; at += CHUNK) binary += String.fromCharCode(...bytes.subarray(at, at + CHUNK))
  return `data:${SVG_TYPE};base64,${btoa(binary)}`
}
