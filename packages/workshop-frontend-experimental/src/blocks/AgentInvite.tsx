import { DropdownMenu } from '@gadgets/ui'
import { Mascot } from '@/components/mascot/Mascot'
import { OutlinedCloud } from '@/components/mascot/OutlinedCloud'

export type AgentInviteProps = {
  /** Starts asking for one: a chat about the gadget, with the ask begun in its composer. */
  onAsk: () => void
}

/**
 * Where a gadget's agents would be in its header (`AgentCrew`), for one that starts none: an
 * outlined cloud, which says what an agent is and offers to ask for one. Asking is a chat, as
 * making anything is: nothing is made here.
 */
export const AgentInvite = ({ onAsk }: AgentInviteProps) => (
  // In a span, as a button sizes an icon of its own to its text; the cloud stays as it is over the menu, as the agents' do.
  <DropdownMenu aria-label="Add an agent" triggerVariant="ghost" triggerClassName="px-1.5" align="end" keepTrigger label={<span className="flex"><OutlinedCloud className="w-6" /></span>}>
    <DropdownMenu.Item
      illustration={<Mascot emotion="idle" reach={0.4} className="w-7" />}
      description="Works on this while you’re away, like answering each new email."
      onSelect={onAsk}
    >
      Add an agent
    </DropdownMenu.Item>
  </DropdownMenu>
)
