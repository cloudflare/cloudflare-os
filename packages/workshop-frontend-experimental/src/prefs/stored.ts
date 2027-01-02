/**
 * A value kept in this browser's `localStorage` under `key`, as JSON: `read` gives `fallback` for
 * one that is missing, unreadable, or not what `parse` accepts. Where storage is unavailable (a
 * private window, a sandboxed frame), or full, it is kept for this page only.
 */
export const stored = <T>(key: string, parse: (value: unknown) => T | undefined, fallback: T) => {
  // What could not be written, which is read back in its place until it can be.
  let unstored: { value: T } | undefined
  return {
    read: (): T => {
      if (unstored) return unstored.value
      try {
        const raw = localStorage.getItem(key)
        return (raw === null ? undefined : parse(JSON.parse(raw))) ?? fallback
      } catch {
        return fallback
      }
    },
    write: (value: T) => {
      try {
        localStorage.setItem(key, JSON.stringify(value))
        unstored = undefined
      } catch {
        unstored = { value }
      }
    },
  }
}

/** A `parse` for a list of strings, such as keys or names. */
export const stringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : undefined

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
