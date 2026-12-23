import { createFileRoute } from '@tanstack/react-router'
import { RpcGate } from '@/rpc/RpcGate'
import { sharedConnection } from '@/rpc/sharedConnection'
import { SignedInPane } from '@/rpc/SignedInPane'

/**
 * Where the window to sign in again in ends (`ACCESS_SIGNED_IN_PATH`), on its own outside the
 * app's frame: reached only through Cloudflare Access's sign-in where the deployment is behind
 * it, and through the sign-in page anywhere else.
 */
export const Route = createFileRoute('/signed-in')({
  component: () => (
    <RpcGate connection={sharedConnection()}>
      <SignedInPane />
    </RpcGate>
  ),
})
