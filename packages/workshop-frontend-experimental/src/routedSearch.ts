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
 * (`?at=`), which only the gadget reads and which is a string whatever it looks like: it is
 * written so that it comes back as one (`asRouted`), or a spot called `42` would be dropped on
 * the way back and a reload or a link would miss it.
 */
export const stringifyRoutedSearch = (search: Record<string, unknown>) =>
  bare(typeof search.at === 'string' ? { ...search, at: asRouted(search.at) } : search)
