import { createFileRoute } from '@tanstack/react-router'
import { MyFeedback } from '../features/feedback-reports/MyFeedback'
import { useDocumentTitle } from '../useDocumentTitle'

type FeedbackSearch = {
  /** The feedback report that is open. */
  report?: string
}

const MyFeedbackPage = () => {
  const { report } = Route.useSearch()
  useDocumentTitle('Feedback')
  return <MyFeedback reportId={report} />
}

export const Route = createFileRoute('/feedback')({
  component: MyFeedbackPage,
  // The router reads a search value as JSON where it can, so an id made of digits is a number.
  validateSearch: (search: Record<string, unknown>): FeedbackSearch => ({
    report: typeof search.report === 'string' && search.report !== ''
      ? search.report
      : typeof search.report === 'number' ? String(search.report) : undefined,
  }),
})
