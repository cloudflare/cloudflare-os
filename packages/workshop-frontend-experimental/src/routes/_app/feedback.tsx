import { useState } from 'react'
import { createFileRoute, useRouter } from '@tanstack/react-router'
import { MyFeedbackPane } from '@/feedbackReports/MyFeedbackPane'

/** The reports the user filed for the deployment's admins. `?report=` is the one that is open. */
export const Route = createFileRoute('/_app/feedback')({
  validateSearch: (search: Record<string, unknown>): { report?: string } => ({
    report: typeof search.report === 'string' && search.report !== '' ? search.report : undefined,
  }),
  component: Feedback,
})

function Feedback() {
  const { report } = Route.useSearch()
  const router = useRouter()
  // Taken as the page opens: opening a report moves the page to another history entry.
  const [reportFrom] = useState(() => router.state.location.state.reportFrom ?? {})
  return <MyFeedbackPane reportId={report} reportFrom={reportFrom} />
}
