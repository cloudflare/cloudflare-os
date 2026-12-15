import type { OutputSummary } from '@gadgets/workshop-shared/api'
import type { SearchEntry } from '@/blocks/SearchDialog'
import { GadgetIcon } from '@/components/GadgetIcon'
import { gadgetLookOf } from '@/components/gadgetLook'
import type { GadgetLook } from '@/prefs/preferenceFields'
import { APP } from './libraryList'

/**
 * Search's way to what the user has made: an entry for each output the library lists, most recently
 * active first as it is given, titled as the library titles it, with the workspace it is in at its
 * end, as titles repeat, or what kind it is where the workspace is named as it is, and found by
 * what kind it is ("app", "document"). Choosing one hands it to
 * `onOpen`, which is to go to its own page. Found by typing only: none is offered before that.
 * Each is drawn as its own icon, as `lookOf` has it (`useGadgetLooks`), or else as it was guessed.
 */
export const libraryEntries = (
  outputs: readonly OutputSummary[],
  onOpen: (output: OutputSummary) => void,
  lookOf: (output: OutputSummary) => GadgetLook | undefined = ({ look }) => look,
): SearchEntry[] =>
  outputs.map((output) => ({
    key: `library:${output.workspaceId}:${output.workpieceId}`,
    group: 'Library',
    title: output.title || 'Untitled',
    // What a listed output with no format is: an app.
    keywords: [output.output?.noun ?? 'app'],
    // A workspace named after the one thing made in it would only say the title again.
    detail: output.workspaceTitle === output.title && output.title ? (output.output?.noun ?? APP.noun) : output.workspaceTitle || 'Untitled workspace',
    icon: <GadgetIcon {...gadgetLookOf(lookOf(output), output.output?.icon)} small />,
    onSelect: () => onOpen(output),
  }))
