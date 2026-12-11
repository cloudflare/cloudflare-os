import { createFileRoute, notFound } from '@tanstack/react-router'
import GadgetEditor from '../GadgetEditor'

/**
 * A link to one gadget: `/gadget/<workspaceId>-<urlId>`, its workspace and its link id
 * (GadgetSummary.urlId). It opens the editor's use-only view of that gadget alone, whatever the
 * visitor's access to the rest of the workspace (see GadgetEditor's `linkedUrlId`). The gadget
 * share dialog hands these out; /workspace/$id?w= opens the whole workspace on a gadget.
 */
export const Route = createFileRoute('/gadget/$id')({
  params: {
    // A link id is hex, so the last dash is the one before it.
    parse: ({ id }: { id: string }) => {
      const dash = id.lastIndexOf('-')
      if (dash <= 0 || dash === id.length - 1) throw notFound()
      return { id: id.slice(0, dash), urlId: id.slice(dash + 1) }
    },
    stringify: ({ id, urlId }: { id: string; urlId: string }) => ({ id: `${id}-${urlId}` }),
  },
  component: GadgetEditor,
})
