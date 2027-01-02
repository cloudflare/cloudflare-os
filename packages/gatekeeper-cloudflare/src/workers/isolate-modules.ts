// How the modules of a script's isolate are kept in the one text file that the gatekeeper imports:
// a line that gives the name and length of each, and then all of them, one after the other.

export const pack = (modules: Record<string, string>): string => {
  const sizes = Object.entries(modules).map(([name, text]) => [name, text.length]);
  return [JSON.stringify(sizes), "\n", ...Object.values(modules)].join("");
};

/** Slices share the memory of `packed`. Parsed from JSON, they would take as much again. */
export function unpack(packed: string): Record<string, string> {
  let at = packed.indexOf("\n") + 1;
  const sizes = JSON.parse(packed.slice(0, at)) as [name: string, length: number][];
  return Object.fromEntries(
    sizes.map(([name, length]) => [name, packed.slice(at, (at += length))]),
  );
}
