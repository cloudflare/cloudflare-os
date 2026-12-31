// The published package has no types for its main entry.
declare module "cf" {
  /** Runs `cf` with the given arguments. Throws an error with a numeric `code` to exit. */
  export function runMain(argv: string[]): Promise<void>;
}
