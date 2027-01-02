import type { ObserverKv } from "@gadgets/gatekeeper-kit/observers";

/**
 * What earlier releases recorded for admitting observers. Reads now report what they disclose as
 * subresources, which the Workshop checks through verifyObserverAccess(), so nothing writes these
 * keys any more; but nothing else checks what was read before that, so addObserver() still does.
 * It asks live every time, as the overseer admits an observer again on each open: that is what
 * makes losing access to the data lock a collaborator out.
 */

/** Observers and their admissions in flight, each `<prefix><observer ID>`. */
const OBSERVER_PREFIXES = ["observer:", "observer-attempt:", "observer-nonce:"];
/**
 * Latched after an owner-relative Drive read, which recorded no unit any observer could be checked
 * against.
 */
const OBSERVER_WITHHELD_KEY = "observer-withheld";
/** One of those reads still in flight when its activation died: it also fails closed. */
const OBSERVER_WITHHOLD_PREFIX = "observer-withhold:";

/** Verifier round trips kept in flight, bounded to stay inside the Workers limits. */
export const DEFAULT_CONCURRENCY = 6;

/**
 * Runs `fn` over `items` with at most `limit` in flight, preserving input order in the result.
 *
 * It rejects as soon as one call does, and the calls running or waiting go on. The kit's mapLimit
 * waits for the running ones first, so a request Google never answers would keep a failed access
 * check from ever being reported.
 */
export async function mapWithConcurrency<In, Out>(
  items: readonly In[],
  limit: number,
  fn: (item: In) => Promise<Out>,
): Promise<Out[]> {
  let results: Out[] = Array.from({ length: items.length });
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      let index = next++;
      results[index] = await fn(items[index]);
    }
  }));
  return results;
}

/**
 * The units earlier reads recorded under `prefix`, whether or not the read that recorded one was
 * authorized. Throws when one of them read something no observer can be verified against.
 */
export function recordedUnits<T>(
    kv: ObserverKv, prefix: string, decode: (encoded: string) => T): T[] {
  if (kv.get(OBSERVER_WITHHELD_KEY) || [...kv.list({ prefix: OBSERVER_WITHHOLD_PREFIX })].length > 0) {
    throw new Error(
      "This binding has made an observation no collaborator can be verified against, so it can no " +
      "longer be observed.");
  }
  return [...kv.list({ prefix })].map(([key]) => decode(key.slice(prefix.length)));
}

/** Lets go of the verifier stubs an earlier release stored for observer `id`. */
export function forgetObserver(kv: ObserverKv, id: string): void {
  for (let prefix of OBSERVER_PREFIXES) kv.delete(prefix + id);
}
