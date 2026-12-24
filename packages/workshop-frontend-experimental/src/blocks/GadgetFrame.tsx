import { useEffect, useState, type Ref } from 'react'
import { cn } from '@cloudflare/kumo/utils'

export type GadgetFrameProps = {
  /** The page the gadget's UI runs in: none while it is still being fetched. */
  page?: string
  /** Different for each load of the page, which starts it over (`GadgetUi`'s `load`). */
  load?: number
  /** What the gadget is, as the frame's accessible name. */
  title: string
  ref?: Ref<HTMLIFrameElement>
}

// No longer than this is a gadget's page kept unseen while it loads.
const SHOWN_AT_MOST_AFTER = 1_500

/**
 * A gadget's UI, in a frame with no origin that may run scripts and open links in a new tab, and
 * nothing else: what it needs from outside comes over the connection its page asks for.
 *
 * From when its page is asked for until that page has loaded (its scripts run, and what they draw
 * at once drawn), it says it is loading, held back a moment as a pane does, and its frame is
 * unseen: until then the frame is only an empty canvas, which would be faded in and then cut to
 * what the gadget draws. Then the frame is faded in, once, or after a moment at most: a page's
 * load waits on all it fetches, such as an image from a slow host, while what it draws may be
 * there long before. One instance covers both, so the note is not shown again as the page arrives.
 */
export const GadgetFrame = ({ page, load, title, ref }: GadgetFrameProps) => {
  // Which load has drawn, as an object so that a page with no `load` is not taken for one.
  const [drawn, setDrawn] = useState<{ load?: number }>()
  const loaded = page !== undefined && drawn !== undefined && drawn.load === load
  useEffect(() => {
    if (page === undefined) return
    const timer = setTimeout(() => setDrawn({ load }), SHOWN_AT_MOST_AFTER)
    return () => clearTimeout(timer)
  }, [page, load])
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {!loaded && (
        <p role="status" className="appears-late absolute inset-0 grid place-items-center p-6 text-base font-medium text-kumo-default">
          Loading…
        </p>
      )}
      {page !== undefined && (
        <iframe
          // A new load starts its page over.
          key={load}
          ref={ref}
          srcDoc={page}
          title={title}
          sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
          onLoad={() => setDrawn({ load })}
          // Unseen while loading, it is not to be focused or used either.
          inert={!loaded}
          className={cn('block min-h-0 w-full flex-1 border-0', loaded ? 'appears' : 'opacity-0')}
        />
      )}
    </div>
  )
}
