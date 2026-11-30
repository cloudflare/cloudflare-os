import { expect } from "vitest";
import type { ActionFileStoreOptions } from "../src/action-files";

/**
 * Asserts that an action-file store holds nothing: no record under either of its prefixes, and an
 * aggregate counter that is absent or 0. A gatekeeper's suite calls it wherever no record the user
 * can resolve is left, since only such a record may keep a file.
 * @param entries Every entry of the storage the store writes to, or at least those under its
 * prefixes.
 * @param prefixes The prefixes the store was given.
 */
export function expectActionFilesQuiescent(
  entries: Iterable<readonly [string, unknown]>,
  { filePrefix, allocationPrefix }: Pick<ActionFileStoreOptions, "filePrefix" | "allocationPrefix">,
): void {
  const totalKey = `${allocationPrefix}totalBytes`;
  const held: string[] = [];
  let total: unknown = 0;
  for (const [key, value] of entries) {
    if (key === totalKey) total = value;
    else if (key.startsWith(filePrefix) || key.startsWith(allocationPrefix)) held.push(key);
  }
  expect(held, "action-file records still stored").toEqual([]);
  expect(total, "aggregate action-file bytes").toBe(0);
}
