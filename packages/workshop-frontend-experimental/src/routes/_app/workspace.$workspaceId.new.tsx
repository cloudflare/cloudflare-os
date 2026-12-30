import { createFileRoute, redirect } from '@tanstack/react-router'
import { isUrlId } from '@gadgets/workshop-shared/api'
import { validateAsideParam } from '@/aside/asideItems'

/**
 * Where a new chat in a workspace used to be started. It is home's now, with the workspace chosen
 * (`/?workspace=`), so a link made before then goes there, with what it showed beside it. Not
 * while its address names the workspace by a url id this browser is yet to learn, which home
 * would take for no workspace of the user's and start a new one: the frame finds which it is
 * first (`WorkspaceUrlIdPage`) and comes back here by its id.
 */
export const Route = createFileRoute('/_app/workspace/$workspaceId/new')({
  validateSearch: (search: Record<string, unknown>): { open?: string } => ({ open: validateAsideParam(search.open) }),
  beforeLoad: ({ params, search }) => {
    if (isUrlId(params.workspaceId)) return
    throw redirect({ to: '/', search: { workspace: params.workspaceId, open: search.open }, replace: true })
  },
})
