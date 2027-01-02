/**
 * How many scripts of one connection run at once. Cloudflare fails the eleventh isolate that a
 * Durable Object has busy, and every script of a connection, whichever chat it is from, runs from
 * the same object. They share its 128 MB too, which is why this is well below that.
 */
export const MAX_SCRIPTS = 4;

/** Runs at most `limit` at once. The others wait, and start in the order they came. */
export function takeTurns(limit: number): <T>(run: () => Promise<T>) => Promise<T> {
  let free = limit;
  const waiting: (() => void)[] = [];
  return async (run) => {
    if (free > 0) free -= 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await run();
    } finally {
      // Handed on rather than freed, so that one who comes now cannot go first.
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    }
  };
}
