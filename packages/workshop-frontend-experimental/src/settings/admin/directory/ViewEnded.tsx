import { Banner } from '@gadgets/ui'
import type { ViewFailure } from './directoryText'

export type ViewEndedProps = {
  /** What the view was of, as it is said to have ended: "account", "workspace". */
  of: string
  failure: ViewFailure
  /** Opens another view in its place. */
  onReopen: () => void
}

/**
 * What is said in the tabs' place once a view no longer answers, with the way to open another:
 * what the deployment refused it with, as an open it turns down is, or else that a view that
 * was open has ended, as when what it was of restarted, and why.
 */
export const ViewEnded = ({ of, failure, onReopen }: ViewEndedProps) =>
  failure.refused
    ? <Banner tone="warning" title={failure.message} action={{ label: 'Open again', onSelect: onReopen }} />
    : <Banner title={`This view of the ${of} has ended`} description={failure.message} action={{ label: 'Open again', onSelect: onReopen }} />
