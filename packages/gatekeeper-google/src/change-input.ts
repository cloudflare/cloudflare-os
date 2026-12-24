/** What checking a batch of changes an agent passes takes, whichever editor they are for. */

const MAX_CHANGES = 50;

class Refused extends Error {}

/** Refuses the change being checked, `message` being a clause without its full stop. */
export function refuse(message: string): never {
  throw new Refused(message);
}

/**
 * The fields of `value` named in `keys`, leaving out those it does not give. capnweb-validate
 * passes undeclared properties through unchecked, so they are dropped before anything reads them:
 * an approval describes only what is written.
 */
export function picked<T extends object>(value: T, keys: readonly string[]): Partial<T> {
  let fields = value as Record<string, unknown>;
  return Object.fromEntries(
    keys.flatMap(key => fields[key] === undefined ? [] : [[key, fields[key]]])) as Partial<T>;
}

/** What `check` makes of each of a batch's `changes`, its refusal naming the change it is about. */
export function checkEach<C extends { op: string }, T>(changes: readonly C[], check: (change: C) => T): T[] {
  if (changes.length === 0 || changes.length > MAX_CHANGES) {
    throw new Error(`Make between 1 and ${MAX_CHANGES} changes at a time.`);
  }
  return changes.map((change, i) => {
    try {
      return check(change);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      throw new Error(`Change ${i + 1} (${change.op}): ${error.message}.`, { cause: error });
    }
  });
}
