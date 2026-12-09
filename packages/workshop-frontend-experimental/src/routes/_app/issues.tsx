import { useState } from 'react'
import { Navigate, createFileRoute, useRouter } from '@tanstack/react-router'
import { useIssueReportsShown } from '@/issueReports/IssueReportsContext'
import { MyIssuesPane } from '@/issueReports/MyIssuesPane'
import { useServerConfig } from '@/rpc/serverConfig'

/** The reports the user filed for the deployment's admins. `?report=` is the one that is open. */
export const Route = createFileRoute('/_app/issues')({
  validateSearch: (search: Record<string, unknown>): { report?: string } => ({
    report: typeof search.report === 'string' && search.report !== '' ? search.report : undefined,
  }),
  component: Issues,
})

function Issues() {
  const { report } = Route.useSearch()
  const router = useRouter()
  // Taken as the page opens: opening a report moves the page to another history entry.
  const [reportFrom] = useState(() => router.state.location.state.reportFrom ?? {})
  const loading = useServerConfig() === undefined
  // Where issue reports are hidden the page goes home, once the config says so.
  if (!useIssueReportsShown()) return loading ? null : <Navigate to="/" replace />
  return <MyIssuesPane reportId={report} reportFrom={reportFrom} />
}
