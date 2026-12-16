import { memo, useState } from 'react'
import { StorageNotice } from '@/blocks/StorageNotice'
import { storageNotice } from './workspaceStorage'

/**
 * How full a workspace is, once it says (`WorkspaceMetadata.storageBytes`, which it reports only
 * as it fills up, to whoever has it open): nothing until then. Folded to its line each time it is
 * shown, and opened by hand.
 */
export const WorkspaceStorageNotice = memo(function WorkspaceStorageNotice({ storageBytes, className }: {
  storageBytes: number | undefined
  /** Its room among what it is set with, such as the gap to a composer under it. */
  className?: string
}) {
  const [open, setOpen] = useState(false)
  if (storageBytes === undefined) return null
  return (
    <div className={className}>
      <StorageNotice {...storageNotice(storageBytes)} open={open} onToggle={() => setOpen(!open)} />
    </div>
  )
})
