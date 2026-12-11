import { createFileRoute, redirect } from '@tanstack/react-router'
import GadgetEditor from '../GadgetEditor'

// A link id (GadgetSummary.urlId) is 32 lowercase hex digits, after the last dash.
const LINK_ID = /^(.+)-([0-9a-f]{32})$/

/**
 * A link to one gadget: `/gadget/<workspaceId>-<urlId>`, its workspace and its link id
 * (GadgetSummary.urlId). It opens the editor's use-only view of that gadget alone, whatever the
 * visitor's access to the rest of the workspace (see GadgetEditor's `linkedUrlId`). The gadget
 * share dialog hands these out; /workspace/$id?w= opens the whole workspace on a gadget.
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
  beforeLoad: ({ params }) => {
    if (params.urlId !== undefined) return
    throw redirect({
      to: '/workspace/$id',
      params: { id: params.id },
      search: true,
      hash: true,
      replace: true,
    })
  },
  component: GadgetEditor,
})
