import { useState, type ReactNode } from 'react'
import { ReportFeedbackDialog } from '@/blocks/ReportFeedbackDialog'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useServerConfig } from '@/rpc/serverConfig'
import { fileFeedbackReport } from './fileFeedbackReport'
import { ReportFeedbackContextValue } from './FeedbackReportsContext'
import { reportAppVersion, reportOffers, type ReportFeedbackContext } from './reportContext'

/**
 * Holds the app's one Report feedback dialog, above every menu and page: a menu's content goes as the
 * menu closes, so what offers Report feedback only asks for it (`useReportFeedback`). Each request
 * starts from an empty draft. The report is filed over the connection open when it is sent.
 */
export const FeedbackReportsProvider = ({ children }: { children: ReactNode }) => {
  const { api } = useApi()
  const config = useServerConfig()
  const connection = useConnectionNotice()
  // `request` numbers the requests, so that each starts from an empty draft.
  const [shown, setShown] = useState<{ context: ReportFeedbackContext; request: number; open: boolean }>()

  const report = (context: ReportFeedbackContext, onLeave?: () => void) =>
    setShown((current) => ({ context, request: (current?.request ?? 0) + 1, open: true, onLeave, ...(context.workspace && { recent: { state: 'loading' } }) }))

  return (
    <ReportFeedbackContextValue value={report}>
      {children}
      {shown && (
        <ReportFeedbackDialog
          key={shown.request}
          open={shown.open}
          onOpenChange={(open) => setShown((current) => current && { ...current, open })}
          offers={reportOffers(shown.context, config?.adminContentGrants === true)}
          onSubmit={async (draft) => {
            if (connection?.blocked()) return undefined
            const { failures } = await fileFeedbackReport(api, shown.context, draft, reportAppVersion(config?.backendVersion))
            return { failures }
          }}
        />
      )}
    </ReportFeedbackContextValue>
  )
}
