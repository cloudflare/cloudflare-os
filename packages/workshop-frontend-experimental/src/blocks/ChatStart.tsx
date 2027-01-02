import type { ReactNode } from 'react'
import { motion } from 'motion/react'
import { useMotionTransition } from '@gadgets/ui'
import { Mascot } from '@/components/mascot/Mascot'
import { WorkspaceIcon } from '@/components/WorkspaceIcon'
import { useSharedHero } from '@/hooks/useSharedHero'
import type { WorkspaceLook } from '@/prefs/preferenceFields'
import { Composer, type ComposerProps } from './Composer'
import { StartShortcuts, type StartShortcutsProps } from './StartShortcuts'

/** A workspace shown in place of the mascot and greeting when starting a chat in it (`/?workspace=<id>`). */
export type ChatStartWorkspaceHero = {
  id: string
  title: string
  /** Two letters shown on the workspace icon. */
  label: string
  /** How the workspace icon is drawn, when not the default folder. */
  look?: WorkspaceLook
}

export type ChatStartProps = {
  /** What the page says to whoever is starting, e.g. "Hello Ada, what should we do today?" */
  greeting: string
  /** Shown in place of the mascot and greeting when starting a chat inside an existing workspace. */
  workspaceHero?: ChatStartWorkspaceHero
  onSend: ComposerProps['onSend']
  /** What the draft starts with, such as a first message that did not go. */
  initialDraft?: ComposerProps['initialDraft']
  /** Where the draft is kept on this device as it is written, for a reload to have it back. */
  draftKey?: ComposerProps['draftKey']
  /** The skills and commands the first message can be sent with. */
  commands?: ComposerProps['commands']
  /** The skills are still being read, which the + menu's list of them says. */
  commandsLoading?: ComposerProps['commandsLoading']
  /** A slash was typed or the + menu opened, for commands read only once they are looked for. */
  onCommandsWanted?: ComposerProps['onCommandsWanted']
  /** The format the first message asks for something as, such as a Document. */
  format?: ComposerProps['format']
  /** What the viewer is looking at beside the page, which the first message can say. */
  viewing?: ComposerProps['viewing']
  /** The first message's files on their way up, where they are uploaded as they are added. */
  uploads?: ComposerProps['uploads']
  /** Why the first message did not go. */
  problem?: ComposerProps['problem']
  /** Put the cursor in the composer once it is shown. */
  autoFocus?: boolean
  /** Starred workspaces and library items shown under the composer on the bare start page. */
  shortcuts?: StartShortcutsProps
  /** Optional custom launcher rendered under the composer in place of `shortcuts`. */
  belowComposer?: ReactNode
  /** Something to say over the composer, such as how full the workspace it starts in is. */
  notice?: ReactNode
  /** What the composer's + menu offers besides files, such as adding a connection. */
  addActions?: ComposerProps['addActions']
  /** What the first message's links are made, where someone can tell. */
  links?: ComposerProps['links']
  /** What the composer has before its send button. */
  endSlot?: ComposerProps['endSlot']
  ref?: ComposerProps['ref']
}

/**
 * Somewhere to start from nothing: the mascot and a greeting over the composer (or the workspace's
 * icon and title when starting a chat inside an existing workspace, gliding over from its page),
 * anchored in the upper-middle so the shortcuts grid below never pushes the chat input area up or
 * down as it fills and scrolls.
 */
export const ChatStart = ({ greeting, workspaceHero, onSend, initialDraft, draftKey, commands, commandsLoading, onCommandsWanted, format, viewing, uploads, problem,   autoFocus,
  shortcuts,
  belowComposer,
  notice, addActions, links, endSlot, ref }: ChatStartProps) => {
  const { ref: heroRef, carried } = useSharedHero(workspaceHero ? `workspace-hero:${workspaceHero.id}` : undefined)
  const composerEnter = useMotionTransition({ duration: 0.28, ease: [0.22, 1, 0.36, 1] })

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3">
      <div className="grid h-full w-full grid-cols-[minmax(0,1fr)] grid-rows-[minmax(3rem,0.55fr)_auto_minmax(0,1fr)] justify-items-center">
        <div aria-hidden="true" />
        <div className="flex w-full max-w-lg min-w-0 flex-col items-center">
          {workspaceHero
            ? (
                <div ref={heroRef} className="flex max-w-full min-w-0 flex-col items-center gap-2 text-center">
                  <WorkspaceIcon label={workspaceHero.label} {...workspaceHero.look} />
                  <span className="mt-3 -mb-2 text-sm text-kumo-subtle">Workspace</span>
                  <h1 className="flex max-w-full min-w-0 justify-center text-xl font-medium text-kumo-default">
                    <span className="max-w-full px-2.5 py-1 wrap-break-word">{workspaceHero.title}</span>
                  </h1>
                </div>
              )
            : (
                <>
                  {/* Small on a page that is mostly empty, so it notices a pointer from well away. */}
                  <Mascot emotion="idle" color="brand" interactive reach={4} className="w-12" />
                  <h1 className="mt-5 max-w-full text-center text-lg/6 font-medium wrap-break-word text-kumo-default">{greeting}</h1>
                </>
              )}
          <motion.div
            initial={carried ? { opacity: 0, y: 12 } : false}
            animate={{ opacity: 1, y: 0 }}
            transition={composerEnter}
            className="mt-7 w-full"
          >
            {notice}
            <Composer ref={ref} onSend={onSend} initialDraft={initialDraft} draftKey={draftKey} commands={commands} commandsLoading={commandsLoading} onCommandsWanted={onCommandsWanted} format={format} viewing={viewing} uploads={uploads} problem={problem} autoFocus={autoFocus} addActions={addActions} links={links} endSlot={endSlot} />
          </motion.div>
        </div>
        <div className="flex w-full justify-center self-start pt-8 pb-12">
          {belowComposer ?? (shortcuts && <StartShortcuts {...shortcuts} />)}
        </div>
      </div>
    </div>
  )
}
