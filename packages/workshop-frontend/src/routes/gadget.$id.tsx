import { createFileRoute, redirect } from '@tanstack/react-router'
import { MAX_FOCUS_ANCHOR_LENGTH } from '@gadgets/workshop-shared/api'
import GadgetEditor from '../GadgetEditor'

// A workspace id, which holds no dash, then a link id (GadgetSummary.urlId): 16 lowercase hex
// digits. The experimental UI reads it alike (parseGadgetLinkId).
const LINK_ID = /^([^-]+)-([0-9a-f]{16})$/

/**
 * A link to one gadget: `/gadget/<workspaceId>-<urlId>`, its workspace and its link id
 * (GadgetSummary.urlId). It opens the editor's use-only view of that gadget alone, whatever the
 * visitor's access to the rest of the workspace (see GadgetEditor's `linkedUrlId`). The gadget
 * share dialog hands these out; /workspace/$id?w= opens the whole workspace on a gadget. Of the
 * search, a link reads only `at`, the spot in the gadget, validated as on /workspace/$id; the
 * editor ignores the workspace's own parameters there (?chat=, ?w=, ?showChat=).
 *
 * Any other `/gadget/<id>` is the legacy workspace URL, from when each workspace held exactly one
 * gadget: it redirects to /workspace/$id, preserving search params (?chat=, ?w=) and the hash
 * (#share=, #fullscreen).
 */
export const Route = createFileRoute('/gadget/$id')({
  params: {
    parse: ({ id }: { id: string }): { id: string; urlId?: string } => {
      const link = LINK_ID.exec(id)
      return link ? { id: link[1]!, urlId: link[2]! } : { id }
    },
    stringify: ({ id, urlId }: { id: string; urlId?: string }) => ({ id: urlId === undefined ? id : `${id}-${urlId}` }),
  },
  validateSearch: (search: Record<string, unknown>): { at?: string } => ({
    at: typeof search.at === 'string' && search.at.length <= MAX_FOCUS_ANCHOR_LENGTH ? search.at : undefined,
  }),
  beforeLoad: ({ params, location }) => {
    if (params.urlId !== undefined) return
    throw redirect({
      to: '/workspace/$id',
      params: { id: params.id },
      // The address's own search, not what validateSearch kept of it for a link.
      search: location.search,
      hash: true,
      replace: true,
    })
  },
  component: GadgetEditor,
})
