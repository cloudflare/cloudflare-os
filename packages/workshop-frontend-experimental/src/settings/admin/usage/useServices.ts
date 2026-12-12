import { useContext, useEffect, useState } from 'react'
import type { AdminUsageVendor, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import { ApiContext } from '@/rpc/ApiContext'
import { nameOfId } from './usageFigures'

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

/**
 * How a vendor is shown, from the services listed to the viewer: its display name (the one the
 * usage read gave, the listed one, or its id made readable), logo and colour.
 */
export const vendorFace = (services: GatekeeperVendorInfo[], { vendorId, name }: AdminUsageVendor) => {
  const service = services.find(({ id }) => id === vendorId)
  return { name: name ?? service?.description.displayName ?? nameOfId(vendorId), logoUrl: service?.description.logo?.url, color: service?.description.color }
}
