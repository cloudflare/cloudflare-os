import { useContext, useEffect, useState } from 'react'
import type { GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import { ApiContext } from '@/rpc/ApiContext'

/**
 * The services the deployment offers, as listed to the viewer, for their names, logos and resource
 * types; none where there is no signed-in API, or it could not be read, and the ids stand in.
 */
export const useServices = () => {
  const session = useContext(ApiContext)
  const api = session?.api
  const [services, setServices] = useState<GatekeeperVendorInfo[]>([])
  useEffect(() => {
    if (!api || session.reconnecting) return
    let cancelled = false
    api.listGatekeeperVendors().then((list) => {
      if (!cancelled) setServices(list)
    }, () => {})
    return () => {
      cancelled = true
    }
  }, [api, session?.reconnecting])
  return services
}
