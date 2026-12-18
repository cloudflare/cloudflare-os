import { Navigate, createFileRoute } from '@tanstack/react-router'
import { Button } from '@cloudflare/kumo'
import { MyFeedback } from '../features/feedback-reports/MyFeedback'
import { useFeedbackReportsShown } from '../features/feedback-reports/useFeedbackReportsShown'
import { useRefreshServerConfig, useServerConfig, useServerConfigError } from '../ServerConfigContext'
import { useDocumentTitle } from '../useDocumentTitle'

type FeedbackSearch = {
  /** The feedback report that is open. */
  report?: string
}

const MyFeedbackPage = () => {
  const { report } = Route.useSearch()
  useDocumentTitle('Feedback reports')
  const loading = useServerConfig() === null
  const failed = useServerConfigError()
  const refresh = useRefreshServerConfig()
  const shown = useFeedbackReportsShown()
  // A config that could not be read is read again here, which keeps the report in the URL.
  if (loading && failed) {
    return (
      <div role="alert" className="mx-auto w-full max-w-5xl space-y-2 px-4 pt-6 text-sm text-kumo-danger sm:px-10 sm:pt-10">
        <p>Couldn’t load deployment settings.</p>
        <Button size="sm" variant="secondary" onClick={refresh}>Try again</Button>
      </div>
    )
  }
  // Where feedback reports are hidden the page goes home, once the config says so.
  if (!shown) return loading ? null : <Navigate to="/" replace />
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
