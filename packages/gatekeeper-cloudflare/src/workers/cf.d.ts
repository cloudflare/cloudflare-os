// The published package has no types for its main entry.
declare module "cf" {
  /** Runs `cf` with the given arguments. To exit, it throws a `CliExit` with a numeric `code`. */
  export function runMain(argv: string[]): Promise<void>;
}
