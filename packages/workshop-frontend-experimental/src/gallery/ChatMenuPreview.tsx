import { useCallback, useState } from 'react'
import { ChatListItem } from '@/blocks/ChatListItem'
import { DeleteChatDialog, type ChatDeletionLosses } from '@/blocks/DeleteChatDialog'
import { Button } from '@gadgets/ui'
import { useReport } from './previewState'
import { Section } from './Section'

const NOTHING: ChatDeletionLosses = { newGadgets: [], unkept: [], workingCopies: [], pendingActions: 0, agentWorking: false }

const DELETIONS: Record<string, { label: string; losses?: ChatDeletionLosses; unknown?: boolean; failing?: boolean }> = {
  nothing: { label: 'Nothing else in it', losses: NOTHING },
  unkept: { label: 'Changes not kept', losses: { ...NOTHING, unkept: ['Paris slideshow', 'Trip budget', 'Packing list'], pendingActions: 2 } },
  everything: {
    label: 'Everything at once',
    losses: { newGadgets: ['Trip budget'], unkept: ['Paris slideshow'], workingCopies: ['cloudflare/cloudflare-os'], pendingActions: 1, agentWorking: true },
  },
  copy: { label: 'Only a working copy', losses: { ...NOTHING, workingCopies: ['cloudflare/cloudflare-os'] } },
  unknown: { label: 'Couldn’t check', unknown: true },
  failing: { label: 'Deleting fails', losses: NOTHING, failing: true },
}

/** Asks whether to delete a chat, saying what goes with it, which either goes, or fails and says why. */
const DeleteDemo = ({ which, report }: { which: string; report: ReturnType<typeof useReport> }) => {
  const { say, later } = report
  const [open, setOpen] = useState(false)
  const { label, losses, unknown, failing } = DELETIONS[which]
  const loadLosses = useCallback(async () => {
    await later()
    if (unknown || !losses) throw new Error('The workspace couldn’t be reached.')
    return losses
  }, [later, losses, unknown])
  return (
    <>
      <Button onClick={() => setOpen(true)}>{label}</Button>
      <DeleteChatDialog
        open={open}
        onOpenChange={setOpen}
        title="Create a new slideshow about the history of Paris"
        loadLosses={loadLosses}
        onOpenChat={() => {
          say('opened the chat')
          setOpen(false)
        }}
        onConfirm={async () => {
          await later()
          if (failing) throw new Error('The workspace couldn’t be reached.')
          say('deleted the chat')
          setOpen(false)
        }}
      />
    </>
  )
}

/** A chat's row in a workspace's list, and the question asked before deleting a chat. */
export const ChatMenuPreview = () => {
  const reporting = useReport()
  return (
    <>
      <Section title="ChatListItem (a dot while anything in it is unread, and Waiting on you while it needs a decision)">
        <div className="flex w-96 max-w-full flex-col rounded-3xl bg-kumo-tint p-1.5">
          <ChatListItem title="Jira dashboard" time="4 hours ago" unread={3} onSelect={() => {}} />
          <ChatListItem title="Create a new slideshow about the history of Paris" time="Oct 27" onSelect={() => {}} />
          <ChatListItem title="Morning brief" time="Oct 26" waiting unread={1} onSelect={() => {}} />
          <ChatListItem title="Only used here" time="Oct 25" onSelect={() => {}} />
        </div>
      </Section>
      <Section title="DeleteChatDialog (what deleting takes with it besides the conversation, read as it opens: changes not kept, actions waiting, working copies and the agent at work, new gadgets, with Open chat to keep them first; a failure stays in it, under why)">
        {Object.keys(DELETIONS).map((which) => <DeleteDemo key={which} which={which} report={reporting} />)}
        <p role="status" className="w-full text-sm text-kumo-subtle">{reporting.report}</p>
      </Section>
    </>
  )
}
