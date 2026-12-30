import { useState, type ReactNode } from 'react'
import type { MessageFiles } from './AssistantMessage'

/**
 * A file of the workspace a reply links to (`worktree://`), as the reply had it: downloaded when
 * clicked, never opened, as what it is could run as the app. One the reply could not pin is only
 * named, as no longer there.
 */
export const MessageFileLink = ({ files, source, title, children }: { files: MessageFiles; source: string; title?: string; children: ReactNode }) => {
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  if (!files.has(source)) return <span title="This file isn’t available.">{children} (unavailable)</span>

  const download = () => {
    if (saving) return
    setSaving(true)
    setError(undefined)
    files.onDownload(source)
      .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => setSaving(false))
  }
  return (
    <>
      <button
        type="button"
        title={title}
        aria-busy={saving || undefined}
        onClick={download}
        className="cursor-pointer text-left text-kumo-default underline underline-offset-2 aria-busy:cursor-wait"
      >
        {children}
      </button>
      {error && <span role="alert" className="text-kumo-danger"> Couldn’t download it: {error}</span>}
    </>
  )
}
