import { createFileRoute } from '@tanstack/react-router'
import { workspaceAddressOf, workspaceIdOf } from '@/workspaces/workspaceUrlIds'

/**
 * Every page of a workspace, which are all under this and have nothing else of it: their address
 * names the workspace by its url id wherever this browser knows it (`workspaceUrlIds`), and by
 * its id otherwise. Either is read as the workspace's id, which is what everything on them is
 * given, and its id is written as its url id. A url id this browser is yet to learn is left as
 * it is, for the frame to ask the server which workspace it is before any of them is shown
 * (`WorkspaceUrlIdPage`).
 */
export const Route = createFileRoute('/_app/workspace/$workspaceId')({
  params: {
    parse: ({ workspaceId }) => ({ workspaceId: workspaceIdOf(workspaceId) ?? workspaceId }),
    stringify: ({ workspaceId }) => ({ workspaceId: workspaceAddressOf(workspaceId) }),
  },
})
