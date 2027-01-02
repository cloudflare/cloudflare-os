import type { ReactNode } from 'react'
import { openedFor } from './directoryText'

export type InspectionHeaderProps = {
  /** What is open, by name: an account's or a workspace's. */
  title: string
  /** Its id, which is what the audit log names it by. */
  id: string
  /** Why it was opened, as given for it. */
  reason: string
  /** Drawn before its name, such as a person's picture. */
  icon?: ReactNode
}

/**
 * What heads an account or a workspace that is open: its name over its id, and why it was
 * opened, so that whoever reads what follows knows it is all recorded under that reason.
 */
export const InspectionHeader = ({ title, id, reason, icon }: InspectionHeaderProps) => (
  <header className="flex flex-col gap-2 px-5">
    <div className="flex items-center gap-3">
      {icon}
      <div className="flex min-w-0 flex-col leading-snug">
        <h2 className="text-lg font-medium wrap-anywhere text-kumo-default">{title}</h2>
        {/* Not said twice where it is known by nothing else. */}
        {id !== title && <p className="font-mono text-sm break-all text-kumo-subtle select-all">{id}</p>}
      </div>
    </div>
    <p className="text-sm wrap-anywhere text-kumo-subtle">{openedFor(reason)}</p>
  </header>
)
