import { useState } from 'react'
import { Navigate, createFileRoute, useRouter } from '@tanstack/react-router'
import { MyFeedback } from '../features/feedback-reports/MyFeedback'
import { useFeedbackReportsShown } from '../features/feedback-reports/useFeedbackReportsShown'
import { useServerConfig } from '../ServerConfigContext'
import { useDocumentTitle } from '../useDocumentTitle'

type FeedbackSearch = {
  /** The feedback report that is open. */
  report?: string
}

const MyFeedbackPage = () => {
  const { report } = Route.useSearch()
  const router = useRouter()
  // Taken as the page opens: opening a report moves the page to another history entry.
  const [reportFrom] = useState(() => router.state.location.state.reportFrom ?? {})
  useDocumentTitle('Feedback')
  const loading = useServerConfig() === null
  // Where feedback reports are hidden the page goes home, once the config says so.
  if (!useFeedbackReportsShown()) return loading ? null : <Navigate to="/" replace />
  return <MyFeedback reportId={report} reportFrom={reportFrom} />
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
