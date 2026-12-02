import { useEffect, useRef, useState } from 'react'
import { useImageUrl } from '@/hooks/useImageUrl'
import type { MessageFiles } from './AssistantMessage'
import { scrollRoot } from './file-preview/scrollRoot'

type Read = { content: Uint8Array; type: string } | { failed: true }

/**
 * An image a reply shows of a file of the workspace (`worktree://`), as the reply had it: read once
 * it nears the screen, so a long chat's images are not all read for messages nobody scrolls to.
 * Until then, and where it cannot be shown, it is its description.
 */
export const MessageFileImage = ({ files, source, alt, title }: { files: MessageFiles; source: string; alt: string; title?: string }) => {
  const ref = useRef<HTMLSpanElement>(null)
  const [read, setRead] = useState<Read>()
  const available = files.has(source)
  const filesRef = useRef(files)
  useEffect(() => {
    filesRef.current = files
  })

  useEffect(() => {
    const element = ref.current
    if (!element || !available) return
    // An image gone before it is read stops the read.
    const abort = new AbortController()
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      filesRef.current.loadImage(source, abort.signal).then(
        (image) => !abort.signal.aborted && setRead(image ?? { failed: true }),
        () => !abort.signal.aborted && setRead({ failed: true }),
      )
    }, { root: scrollRoot(element), rootMargin: '200px' })
    observer.observe(element)
    return () => {
      abort.abort()
      observer.disconnect()
      setRead(undefined)
    }
  }, [source, available])

  const image = read && 'content' in read ? read : undefined
  const url = useImageUrl(image?.content, { name: '', type: image?.type ?? '' })
  const failed = !available || (read && 'failed' in read)
  return (
    <span ref={ref}>
      {url && !failed ? (
        <img src={url} alt={alt} title={title} onError={() => setRead({ failed: true })} />
      ) : (
        <span role="img" aria-label={alt || 'Image'} aria-busy={!failed || undefined} title={title} className="text-kumo-subtle">
          {failed ? `Image unavailable${alt ? `: ${alt}` : ''}` : alt || 'Loading image…'}
        </span>
      )}
    </span>
  )
}
