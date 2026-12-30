import { useEffect, useSyncExternalStore } from 'react'
import type { ServerConfig } from '@gadgets/workshop-shared/api'
import { sharedConnection } from './sharedConnection'

// Read once for the page: it says how the deployment is set up, which a session does not change.
let config: Promise<ServerConfig> | undefined
let known: ServerConfig | undefined
// Whoever shows it, told as it is read and as a setting changed here is laid over it.
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
const tell = () => {
  for (const listener of listeners) listener()
}

/**
 * How the deployment is set up (`PublicApi.getServerConfig`), read the first time it is asked for,
 * and undefined while there is no connection to read it over. One that could not be read is read
 * again when it is next asked for.
 */
export const readServerConfig = (): Promise<ServerConfig> | undefined => {
  if (config) return config
  const { publicApi } = sharedConnection().getSnapshot()
  if (!publicApi) return undefined
  config = publicApi.getServerConfig().then(
    (value) => {
      known = value
      tell()
      return value
    },
    (error: unknown) => {
      // Asked again by whoever needs it next.
      config = undefined
      throw error
    },
  )
  return config
}

/**
 * How the deployment is set up (`PublicApi.getServerConfig`): what it calls itself, whether its
 * people can be searched. Unknown until it has been read, which it is the first time it is asked
 * for, once there is a connection to read it over.
 */
export const useServerConfig = (): ServerConfig | undefined => {
  const connection = sharedConnection()
  const { publicApi } = useSyncExternalStore(connection.subscribe, connection.getSnapshot)
  const value = useSyncExternalStore(subscribe, () => known)
  useEffect(() => {
    if (!value && publicApi) readServerConfig()?.catch(() => {})
  }, [value, publicApi])
  return value
}

/**
 * Lays what a deployment admin just changed over what was read (`change`, as the server now has
 * it), so that everything reading it on this page shows the setting as it now is without a
 * reload: a share dialog opened next offers what the deployment now allows. Nothing where it has
 * not been read yet, as the read then brings it.
 */
export const setServerConfig = (change: Partial<ServerConfig>) => {
  if (!known) return
  known = { ...known, ...change }
  config = Promise.resolve(known)
  tell()
}
