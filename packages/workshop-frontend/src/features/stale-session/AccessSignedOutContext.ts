import { createContext, useContext } from 'react'

/**
 * Whether the connection is lost because the Cloudflare Access session expired, so that it only
 * comes back once the user signs in again (see useAccessSignedOut).
 */
export const AccessSignedOutContext = createContext(false)

/** Returns whether the connection is lost to an expired Cloudflare Access session. */
export const useIsAccessSignedOut = (): boolean => useContext(AccessSignedOutContext)
