import { withWorkerdTests } from "@gadgets/scripts/gatekeeper-configurator";

/**
 * Vite+ per-package settings: the shared gatekeeper-configurator + workerd test tasks, with
 * `build` checking both Worker runtime code (`tsconfig.json`) and Node tests/compiler scripts
 * (`tsconfig.test.json`).
 */
export default {
  ...withWorkerdTests,
  run: {
    ...withWorkerdTests.run,
    tasks: {
      ...withWorkerdTests.run.tasks,
      build: {
        ...withWorkerdTests.run.tasks.build,
        command: "tsc && tsc -p tsconfig.test.json",
      },
    },
  },
};
