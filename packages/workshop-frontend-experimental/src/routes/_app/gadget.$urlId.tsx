import { createFileRoute, notFound } from '@tanstack/react-router'
import { isUrlId } from '@gadgets/workshop-shared/api'
import { validateSpotParam } from '@/aside/asideItems'

/**
 * A link to one gadget alone, `/gadget/<urlId>`, its url id (`GadgetSummary.urlId`,
 * `isUrlId`) and nothing of its workspace, the same address in this app and the old one, which
 * both hand it out (`sharedPage`): the gadget, opened by its link and nothing else of its
 * workspace, at the spot `?at=` names. The frame lays it out as an app's own page (`_app`,
 * `GadgetLinkPane`); the page itself has nothing else. Any other `/gadget/` address is the old
 * one's workspace, which `legacyTarget` takes there before this.
 */
export const Route = createFileRoute('/_app/gadget/$urlId')({
  params: {
    parse: ({ urlId }) => {
      if (!isUrlId(urlId)) throw notFound()
      return { urlId }
    },
  },
  validateSearch: (search: Record<string, unknown>): { at?: string } => ({ at: validateSpotParam(search.at) }),
  component: () => null,
})
