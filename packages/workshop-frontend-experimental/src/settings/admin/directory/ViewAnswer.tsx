import type { ReactNode } from 'react'
import { Banner, Button } from '@gadgets/ui'
import type { ViewRead } from './useViewRead'

export type ViewAnswerProps<Answer> = {
  read: ViewRead<Answer>
  /** What is read, as its states say it: "the chats". */
  what: string
  /** Opens the view again, for a read the deployment refused. */
  onReopen: () => void
  children: (answer: Answer) => ReactNode
}

/**
 * What one read of a view shows: that it is on its way, what it answered, or why it failed, with
 * the way on. A read the deployment refused, as of a view that has run out, is not asked again
 * on that view, which would only be refused again: the view is opened again instead.
 */
export const ViewAnswer = <Answer,>({ read, what, onReopen, children }: ViewAnswerProps<Answer>) => {
  const { answer, failure, retry } = read
  if (failure?.refused) return <Banner tone="warning" title={failure.message} action={{ label: 'Open again', onSelect: onReopen }} />
  if (failure) {
    return (
      <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-danger">
        Couldn’t load {what}: {failure.message}
        <Button variant="ghost" onClick={retry}>Try again</Button>
      </p>
    )
  }
  if (answer === undefined) return <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading {what}…</p>
  return children(answer)
}
