import { cn } from '@cloudflare/kumo/utils'

export type CodeBlockProps = {
  children: string
  /** Names the block for assistive technology, and is shown above it. */
  label?: string
  tone?: 'default' | 'danger'
  /** Show all of it instead of scrolling inside a capped box. */
  uncapped?: boolean
}

/**
 * Literal text (code, output, a value) exactly as it is, scrolling inside its box when long. It
 * takes the width there is, however narrow: a run with no space in it (a URL, a line of JSON)
 * breaks wherever it has to, and counts for nothing in how wide what it is in has to be, where
 * `break-words` would break it but still hold everything round it as wide as the run.
 */
export const CodeBlock = ({ children, label, tone = 'default', uncapped }: CodeBlockProps) => (
  <figure className="flex min-w-0 flex-col gap-1.5">
    {label && <figcaption className="text-xs/4 font-medium text-kumo-subtle">{label}</figcaption>}
    <pre
      // Focusable, so a keyboard user can scroll it.
      tabIndex={uncapped ? undefined : 0}
      aria-label={label}
      className={cn(
        'min-w-0 rounded-xl px-3 py-2.5 font-mono text-xs/5 [overflow-wrap:anywhere] whitespace-pre-wrap',
        tone === 'danger' ? 'bg-kumo-danger-tint text-kumo-danger' : 'bg-kumo-tint text-kumo-default',
        !uncapped && 'max-h-56 overflow-auto',
      )}
    >
      {children}
    </pre>
  </figure>
)
