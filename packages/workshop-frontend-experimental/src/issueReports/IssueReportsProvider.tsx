import { useState, type ReactNode } from 'react'
import { ReportIssueDialog } from '@/blocks/ReportIssueDialog'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useServerConfig } from '@/rpc/serverConfig'
import { fileIssueReport } from './fileIssueReport'
import { ReportIssueContextValue } from './IssueReportsContext'
import { reportAppVersion, reportOffers, type ReportIssueContext } from './reportContext'

/**
 * Holds the app's one Report issue dialog, above every menu and page: a menu's content goes as the
 * menu closes, so what offers Report issue only asks for it (`useReportIssue`). Each request
 * starts from an empty draft. The report is filed over the connection open when it is sent.
 */
export const IssueReportsProvider = ({ children }: { children: ReactNode }) => {
  const { api } = useApi()
  const config = useServerConfig()
  const connection = useConnectionNotice()
  // `request` numbers the requests, so that each starts from an empty draft.
  const [shown, setShown] = useState<{ context: ReportIssueContext; request: number; open: boolean }>()

  const report = (context: ReportIssueContext) =>
    setShown((current) => ({ context, request: (current?.request ?? 0) + 1, open: true }))

  return (
    <ReportIssueContextValue value={report}>
      {children}
      {shown && (
        <ReportIssueDialog
          key={shown.request}
          open={shown.open}
          onOpenChange={(open) => setShown((current) => current && { ...current, open })}
          offers={reportOffers(shown.context, config?.adminContentGrants === true)}
          onSubmit={async (draft) => {
            if (connection?.blocked()) return undefined
            const { failures } = await fileIssueReport(api, shown.context, draft, reportAppVersion(config?.backendVersion))
            return { failures }
          }}
        />
      )}
    </ReportIssueContextValue>
  )
}
