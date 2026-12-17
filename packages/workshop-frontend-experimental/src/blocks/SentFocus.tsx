import { ChipTooltip, type ChipAbout } from '@/components/ChipTooltip'
import { GadgetIcon } from '@/components/GadgetIcon'
import { focusLabel, type FocusName } from './composerDraft'

// Its card: the whole of what it names, and what its gadget's page said is at the spot, which is
// what the agent was told is there, once it has read the message: until then it was only in view.
const aboutOf = (focus: FocusName, unread: boolean | undefined): ChipAbout =>
  ({ icon: <GadgetIcon {...focus.look} />, title: focusLabel(focus), description: focus.spot?.context?.trim() || undefined, facts: [unread ? 'Was in view' : 'Agent saw'] })

/**
 * What a sent message told the agent the sender was looking at, as the composer's line said it
 * would: a quiet line over the words, drawn with the gadget's own icon, by the spot, or by the
 * gadget where its page named none. Its card says the whole of it and what the agent was told is
 * there, or only that it was in view, for a message the agent has not read yet or that is still
 * on its way (`unread`); with `onOpen`, choosing it shows the gadget there.
 */
export const SentFocus = ({ focus, unread, onOpen }: { focus: FocusName; unread?: boolean; onOpen?: () => void }) => {
  const face = (
    <>
      {/* In the words' colour: one chosen for a light tile is faint on the message's bubble. */}
      <GadgetIcon icon={focus.look?.icon} custom={focus.look?.custom} generating={focus.look?.generating} className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{focus.spot?.label ?? focus.title}</span>
    </>
  )
  const line = 'flex max-w-full items-center gap-1.5 text-[13px]/[18px] opacity-80'
  return (
    <ChipTooltip about={aboutOf(focus, unread)}>
      {onOpen
        ? (
            <button
              type="button"
              aria-label={`Show ${focusLabel(focus)}`}
              onClick={onOpen}
              className={`${line} cursor-pointer rounded-sm text-start outline-none hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-kumo-ring`}
            >
              {face}
            </button>
          )
        : <div className={line}>{face}</div>}
    </ChipTooltip>
  )
}
