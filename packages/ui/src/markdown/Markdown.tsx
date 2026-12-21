import { cloneElement, createContext, Fragment, isValidElement, useContext, useLayoutEffect, useMemo, useRef, type ReactElement, type ReactNode } from 'react'
import renderMarkdown, { type Components, type Options, type UrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { isMotionOff } from '../motion/motion'
import { isShownImage, markdownUrl } from './webUrl'

// All typography lives in this one string, so restyling rendered text is a single edit.
const PROSE = [
  '[&>*+*]:mt-4',
  '[&_h1]:text-lg [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold',
  '[&_ul]:list-disc [&_ol]:list-decimal [&_ul]:pl-5 [&_ol]:pl-5 [&_li+li]:mt-1.5 [&_li>ul]:mt-1.5 [&_li>ol]:mt-1.5',
  '[&_a]:underline [&_a]:underline-offset-2',
  '[&_blockquote]:border-l-2 [&_blockquote]:border-kumo-line [&_blockquote]:pl-3 [&_blockquote]:text-kumo-subtle',
  '[&_code]:rounded [&_code]:px-1 [&_code]:font-mono [&_code]:text-[0.9em]',
  '[&_pre]:overflow-x-auto [&_pre]:rounded-xl [&_pre]:p-3',
  '[&_pre_code]:bg-transparent [&_pre_code]:p-0',
  '[&_img]:max-w-full [&_img]:rounded-xl',
  '[&_table]:block [&_table]:overflow-x-auto [&_th]:px-2 [&_th]:text-left [&_td]:px-2',
].join(' ')

// What code is set off by: the colour of a surface, or, on a surface of that colour, a shade of it.
const CODE = '[&_code]:bg-kumo-tint [&_pre]:bg-kumo-tint'
const CODE_ON_TINT = '[&_code]:bg-kumo-contrast/5 [&_pre]:bg-kumo-contrast/5'

/** How a file of the Workshop's is referred to in what an agent writes, as a link or an image. */
const FILE_SCHEME = 'worktree://'

/**
 * How a text draws the files it refers to by `worktree://` (a link to download one, an image to
 * show), which only the app that has the text can read. `source` is the URL as the text has it.
 */
export type MarkdownFiles = {
  link: (file: { source: string; title?: string; children: ReactNode }) => ReactNode
  image: (file: { source: string; alt: string; title?: string }) => ReactNode
}

// Given by context, not to the components, so that one parse of a text serves whoever draws it.
const FilesContext = createContext<MarkdownFiles | undefined>(undefined)

const FileLink = ({ source, title, children }: { source: string; title?: string; children: ReactNode }) => {
  const files = useContext(FilesContext)
  return files ? files.link({ source, title, children }) : <span>{children}</span>
}

const FileImage = ({ source, alt, title }: { source: string; alt: string; title?: string }) => {
  const files = useContext(FilesContext)
  return files ? files.image({ source, alt, title }) : <span>{alt}</span>
}

const COMPONENTS: Components = {
  // A link whose address was dropped (see `markdownUrl`) is left as its text.
  a: ({ node: _node, href, children, ...props }) => {
    if (href?.startsWith(FILE_SCHEME)) return <FileLink source={href} title={props.title}>{children}</FileLink>
    return href ? <a {...props} href={href} target="_blank" rel="noreferrer noopener">{children}</a> : <span>{children}</span>
  },
  // An image from elsewhere is linked rather than fetched, as `[alt](src)`: loading it would tell
  // whoever is there that it was read, and what text can put in its address.
  img: ({ node: _node, src, alt, ...props }) => {
    if (typeof src === 'string' && src.startsWith(FILE_SCHEME)) return <FileImage source={src} alt={alt ?? ''} title={props.title} />
    if (typeof src === 'string' && isShownImage(src)) return <img {...props} src={src} alt={alt ?? ''} />
    const label = alt || (typeof src === 'string' ? src : '')
    return typeof src === 'string' && src
      ? <a href={src} target="_blank" rel="noreferrer noopener">{label}</a>
      : <span>{label}</span>
  },
}

// A file's URL is kept as the text has it, for `files` to look up; it is never given to the
// browser as an address.
const urlOf: UrlTransform = (url, key, node) =>
  ((key === 'href' && node.tagName === 'a') || (key === 'src' && node.tagName === 'img')) && url.startsWith(FILE_SCHEME)
    ? url
    : markdownUrl(url, key)

const OPTIONS: Readonly<Options> = { remarkPlugins: [remarkGfm], skipHtml: true, urlTransform: urlOf, components: COMPONENTS }

// What each text was drawn as, the most recently drawn last. Parsing is most of what drawing a
// message costs, and the same text is drawn again and again: each time a reply streams past the
// messages above it, and each time a long conversation's page scrolls back into view. React
// elements are only a description, so one can be drawn in any number of places.
const drawn = new Map<string, ReactElement>()
const DRAWN_KEPT = 400

const drawnOf = (text: string) => {
  let element = drawn.get(text)
  if (element) drawn.delete(text)
  // `Markdown` uses no hooks, so it is called as the function it is, outside any render's state.
  else element = renderMarkdown({ ...OPTIONS, children: text })
  drawn.set(text, element)
  if (drawn.size > DRAWN_KEPT) drawn.delete(drawn.keys().next().value!)
  return element
}

// Splits text into words (preserving trailing whitespace on each word, and treating individual
// CJK characters as fade units) while keeping pure-whitespace runs untouched so structural
// whitespace inside `<table>`/`<ul>`/`<ol>` is never wrapped in a `<span>`.
const WORD_TOKEN = /(?:[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[^\s\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)\s*|\s+/gu
const NON_WHITESPACE = /\S/

const WORD_FADE_MS = 200
const WORD_STAGGER_MS = 12
const WORD_MAX_STAGGER_MS = 60
const WORD_EASING = 'cubic-bezier(0.4, 0, 0.2, 1)'

const wrapWords = (node: ReactNode, counter: { count: number }): ReactNode => {
  if (typeof node === 'string') {
    const tokens = node.match(WORD_TOKEN)
    if (!tokens) return node
    return tokens.map((token, index) =>
      NON_WHITESPACE.test(token)
        ? <span key={index} data-w={counter.count++}>{token}</span>
        : token,
    )
  }
  if (Array.isArray(node)) {
    return node.map((child, index) => {
      const wrapped = wrapWords(child, counter)
      return wrapped === child ? child : Array.isArray(wrapped) ? <Fragment key={index}>{wrapped}</Fragment> : wrapped
    })
  }
  if (isValidElement<{ children?: ReactNode }>(node) && node.props.children !== undefined) {
    const wrapped = wrapWords(node.props.children, counter)
    return wrapped === node.props.children ? node : cloneElement(node, undefined, wrapped)
  }
  return node
}

/**
 * Streaming Markdown: skips the static LRU cache and softly fades in each newly arrived word on
 * commit. Words already seen stay at full opacity even if inline syntax (such as `**bold**` or a
 * link) closes around them and remounts their parent element.
 */
const StreamingMarkdown = ({ children, className, files }: { children: string; className: string; files?: MarkdownFiles }) => {
  const root = useRef<HTMLDivElement>(null)
  const seenCount = useRef(0)

  const content = useMemo(
    () => wrapWords(renderMarkdown({ ...OPTIONS, children }), { count: 0 }),
    [children],
  )

  useLayoutEffect(() => {
    const container = root.current
    if (!container) return
    const spans = container.querySelectorAll<HTMLSpanElement>('[data-w]')
    const prev = seenCount.current
    if (!isMotionOff() && spans.length > prev) {
      for (let i = prev; i < spans.length; i++) {
        const delay = Math.min((i - prev) * WORD_STAGGER_MS, WORD_MAX_STAGGER_MS)
        spans[i].animate?.(
          [{ opacity: 0 }, { opacity: 1 }],
          { duration: WORD_FADE_MS, delay, easing: WORD_EASING, fill: 'backwards' },
        )
      }
    }
    seenCount.current = spans.length
  }, [children])

  return (
    <div ref={root} className={className}>
      <FilesContext value={files}>{content}</FilesContext>
    </div>
  )
}

/**
 * Renders Markdown (GitHub flavour), e.g. an assistant's reply, which may say anything: raw HTML is
 * not rendered, links only go to web and mail addresses, and images from elsewhere are links.
 * `onTint`, it is on a surface of the colour code is otherwise set off by (`bg-kumo-tint`). A file
 * it refers to by `worktree://` is drawn by `files`, and without them is only its text.
 * `streaming`, each newly arriving word fades in softly without re-animating words already shown.
 */
export const Markdown = ({ children, onTint = false, files, streaming = false }: { children: string; onTint?: boolean; files?: MarkdownFiles; streaming?: boolean }) => {
  const className = `${PROSE} ${onTint ? CODE_ON_TINT : CODE}`
  if (streaming) return <StreamingMarkdown className={className} files={files}>{children}</StreamingMarkdown>
  return (
    <div className={className}>
      <FilesContext value={files}>{drawnOf(children)}</FilesContext>
    </div>
  )
}
