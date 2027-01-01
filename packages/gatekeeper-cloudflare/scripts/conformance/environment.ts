// What the conformance run lets through from the shell it was started in.

import path from "node:path";

type Environment = Record<string, string | undefined>;

/** The variables upstream's tests set for the commands they run. */
const TEST_VARIABLES = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"];

export const testVariables = (env: Environment): [name: string, value: string][] =>
  TEST_VARIABLES.flatMap((name) => {
    const value = env[name];
    return value === undefined ? [] : [[name, value]];
  });

/**
 * What the tests start with. They use a fake API, so a developer's own credentials, in variables or
 * in `cf`'s files under the home directory, must not reach them.
 */
export const cleanEnvironment = (env: Environment, home: string): Environment => ({
  PATH: env.PATH,
  TMPDIR: env.TMPDIR,
  HOME: home,
  XDG_CONFIG_HOME: path.join(home, ".config"),
});
