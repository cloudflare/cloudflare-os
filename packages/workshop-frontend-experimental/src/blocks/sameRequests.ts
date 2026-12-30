import type { KeepChangesRequest } from './KeepChangesCard'

/** A row of the actions keeping carries out: one request, how many alike it stands for, and which they are (`KeepChangesRequest.id`). */
export type RequestGroup = { request: KeepChangesRequest; count: number; ids: number[] }

/**
 * The actions keeping carries out, one row for each that does the same to the same thing: four
 * edits to one doc read as one row, counted, where the conversation keeps each as it came, and
 * the same edit to two files of one folder is two rows, each opening its own. In the order each
 * first came; a row asks for approval where any it stands for does.
 */
export function sameRequests(requests: KeepChangesRequest[]): RequestGroup[] {
  const groups = new Map<string, RequestGroup>()
  for (const request of requests) {
    const key = JSON.stringify([request.title, request.resource?.title, request.resource?.url, request.item, request.service?.name])
    const group = groups.get(key)
    const ids = request.id === undefined ? [] : [request.id]
    if (!group) groups.set(key, { request, count: 1, ids })
    else {
      group.count++
      group.ids.push(...ids)
      if (request.required && !group.request.required) group.request = { ...group.request, required: true }
    }
  }
  return [...groups.values()]
}
