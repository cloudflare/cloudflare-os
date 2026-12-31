import type { Input, PendingWrite, Read } from "@gadgets/gatekeeper-http/policy";

export type Json = Record<string, unknown>;

export type LiveVersion = { version_id: string; percentage: number };

/** What a change was prepared against. If any of it is different when the user approves, it is not sent. */
export type State = {
  /** The permanent ID, as a Worker created again under the same name has another one. */
  worker?: { id: string; name: string };
  deployment: string;
  live: LiveVersion[];
};

/** The `result` of a path of Cloudflare's API, unhidden. What it says is not for the caller. */
export type ReadCloudflare = (pathname: string) => Promise<unknown>;

/** The gate reads below its base URL and gives the whole answer. */
export const resultOf = async (read: Read, path: string): Promise<unknown> =>
  ((await read(path)) as { result?: unknown }).result;

/**
 * Shows a waiting change first in the list it will join, as the newest entry, with only the fields
 * of its body named in `copy`. Throws if the answer has no list: returned as it is, it would hide
 * the change.
 */
export const leads =
  (copy: readonly string[], listIn: (result: any) => unknown = (result) => result) =>
  (answer: unknown, { id, input, queuedAt }: PendingWrite, { query }: Input): void => {
    const created = Date.parse(queuedAt);
    // Both ends count as inside. A missing one is NaN, which compares as false.
    if (Date.parse(String(query.since)) > created || Date.parse(String(query.until)) < created)
      return;
    if (Number(query.page ?? 1) !== 1) return;
    const list = listIn((answer as Json).result);
    if (!Array.isArray(list)) throw new Error("The response has no list to add to.");
    const body = input.body as Json;
    const copied = copy
      .filter((field) => Object.hasOwn(body, field))
      .map((field) => [field, body[field]]);
    list.unshift({ ...Object.fromEntries(copied), source: "api", id, created_on: queuedAt });
  };
