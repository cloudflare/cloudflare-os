import type { RefObject } from 'react'
import { DropdownMenu } from '@cloudflare/kumo'
import { Megaphone } from '@phosphor-icons/react'
import { MENU_ITEM } from '../../components/menuStyles'
import { useReportFeedback, type ReportFeedbackContext } from './ReportFeedbackHost'
import { useFeedbackReportsShown } from './useFeedbackReportsShown'

const HOME: ReportFeedbackContext = {}

/**
 * A menu's "Report feedback" item. It asks the app's one dialog to open (see ReportFeedbackProvider)
 * with the context it was given, unchanged, and renders no dialog itself. Nothing while feedback
 * reports are not shown (see useFeedbackReportsShown()).
 */
export const ReportFeedbackItem = ({ context = HOME, opener }: {
  /** Where the menu is. Absent on the home page, which names no workspace. */
  context?: ReportFeedbackContext
  /** The trigger of the menu this item sits in, which takes focus when the dialog closes. */
  opener: RefObject<HTMLElement | null>
}) => {
  const reportFeedback = useReportFeedback()
  if (!useFeedbackReportsShown()) return null
  return (
    <DropdownMenu.Item onClick={() => reportFeedback(context, opener.current)} className={MENU_ITEM}>
      <Megaphone size={14} />
      Report feedback
    </DropdownMenu.Item>
  )
}
