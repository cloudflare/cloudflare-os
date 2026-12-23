import { stringifySearchWith } from '@tanstack/react-router'

/**
 * A string as a router writes it in an address so that it is read back as the string it was:
 * quoted where it would otherwise be read back as something else, such as one that is all digits.
 */
export const asRouted = (value: string) => {
  try {
    JSON.parse(value)
  } catch {
    return value
  }
  return JSON.stringify(value)
}

// A string is written as it is, not quoted to keep it a string.
const bare = stringifySearchWith(JSON.stringify)

/**
 * The address's search as this app writes it. Values are read back as JSON where they look like
 * it (`?chat=4` is a number), and a string that does is still written bare (`?open=12`, not
 * `?open=%2212%22`): each route's `validateSearch` takes either. All but the spot within a gadget
 * (`?at=`), Library's search query (`?q=`) and an account's id in the admin area (`?user=`),
 * which are free-form strings whatever they look like: they are written so that they come back
 * as strings (`asRouted`), or `42` / `2026` would be parsed as numbers, and an account named
 * `true` or `null` as that, and dropped on the way back.
 */
export const stringifyRoutedSearch = (search: Record<string, unknown>) => {
  const next = { ...search }
  if (typeof next.at === 'string') next.at = asRouted(next.at)
  if (typeof next.q === 'string') next.q = asRouted(next.q)
  if (typeof next.user === 'string') next.user = asRouted(next.user)
  return bare(next)
}
