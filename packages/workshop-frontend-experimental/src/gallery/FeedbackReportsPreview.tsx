import { useState } from 'react'
import { ReportFeedbackDialog, type ReportDraft, type ReportFeedbackDialogProps } from '@/blocks/ReportFeedbackDialog'
import { WorkspaceMoreMenu } from '@/blocks/WorkspaceMoreMenu'
import { Button } from '@gadgets/ui'
import { useReport } from './previewState'
import { Section } from './Section'

const later = <T,>(value: () => T) => new Promise<T>((resolve, reject) => setTimeout(() => {
  try {
    resolve(value())
  } catch (error) {
    reject(error)
  }
}, 900))

type ReportCase = { label: string; offers: ReportFeedbackDialogProps['offers']; answer: (draft: ReportDraft) => { failures: string[] } }

const REPORT_CASES: Record<string, ReportCase> = {
  owner: { label: 'In a workspace of one’s own', offers: { workspace: true, account: true }, answer: () => ({ failures: [] }) },
  shared: { label: 'In one shared with the viewer', offers: { workspace: false, account: false }, answer: () => ({ failures: [] }) },
  home: { label: 'Outside a workspace', offers: { workspace: false, account: true }, answer: () => ({ failures: [] }) },
  partly: {
    label: 'An image and the grant fail',
    access: { workspace: 'given', account: true },
    about: 'Q3 platform review',
    answer: (draft) => ({ failures: [...draft.images.slice(0, 1).map(({ name }) => `${name}: The image was not recognised.`), 'Access to this workspace’s content: Content access is off on this deployment.'] }),
  },
  refused: {
    label: 'The report is refused',
    access: { workspace: 'none', account: false },
    answer: () => { throw new Error('You’ve filed as many reports as a day takes. Try again tomorrow.') },
  },
}

/** Filing a feedback report: the dialog, from a workspace's more menu or the user's own. */
export const ReportFeedbackPreview = () => {
  const { report, say } = useReport()
  const [shown, setShown] = useState<{ key: string; request: number; open: boolean }>()
  const ask = (key: string) => setShown((current) => ({ key, request: (current?.request ?? 0) + 1, open: true }))
  const chosen = shown && REPORT_CASES[shown.key]
  return (
    <>
      <Section title="WorkspaceMoreMenu (Report feedback, after its mute and before taking it out of the list)">
        <WorkspaceMoreMenu title="Q3 platform review" href="#q3" removal={{ kind: 'delete', onSelect: () => {} }} onReportFeedback={() => ask('owner')} />
      </Section>
      <Section title="ReportFeedbackDialog (the feedback, up to five images captured, picked, pasted or dropped, what admins may read of content with it, and the reporter’s earlier reports about the workspace as pills, which open in another tab while there is a draft; held while it is sent, then filed, with what did not go with it)">
        {Object.entries(REPORT_CASES).map(([key, { label }]) => <Button key={key} onClick={() => ask(key)}>{label}</Button>)}
        <p role="status" className="w-full text-sm text-kumo-subtle">{report}</p>
        {shown && chosen && (
          <ReportFeedbackDialog
            key={shown.request}
            open={shown.open}
            onOpenChange={(open) => setShown((current) => current && { ...current, open })}
            offers={chosen.offers}
            onSubmit={(draft) => later(() => {
              const answer = chosen.answer(draft)
              say(`filed “${draft.text}” with ${draft.images.length} images${draft.allWorkspaces ? ' and all workspaces' : ''}`)
              return answer
            })}
            onOpenFeedback={() => say('opened Feedback')}
            feedbackHref="#my-feedback"
          />
        )}
      </Section>
    </>
  )
}
