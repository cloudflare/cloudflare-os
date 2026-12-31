import gatekeeperConfiguratorConfig from "@gadgets/scripts/gatekeeper-configurator";
import { withVitestTask } from "@gadgets/scripts/vitest-task";

/**
 * Vite+ per-package settings: the shared gatekeeper-configurator tasks plus a two-pass `test` task.
 * `withTests` from the configurator config hardcodes a single `vitest run`, and this package needs
 * two projects -- pure logic in Node, and the RpcTarget/DurableObject suite in workerd -- so it
 * composes `withVitestTask` directly. The passes stay separate commands so one can replay from the
 * task cache when only the other's inputs moved.
 */
const configurator = gatekeeperConfiguratorConfig.run.tasks["build:configurator"];
const config = withVitestTask({
  run: {
    tasks: {
      ...gatekeeperConfiguratorConfig.run.tasks,
      // The bundle that `cf` scripts run in. A cache hit restores every file the task's `output`
      // names, so if these two shared one, a hit here would put back an older picker.
      "build:isolate": {
        command: "node scripts/bundle-isolate.ts",
        cache: { input: configurator.cache.input, output: ["src/generated/isolate.txt"] },
      },
      // `pnpm dev-server` and `deploy` run only this task, so it brings the bundle with it.
      "build:configurator": {
        ...configurator,
        dependsOn: [...configurator.dependsOn, "build:isolate"],
        cache: {
          ...configurator.cache,
          output: [...configurator.cache.output, "!src/generated/isolate.txt"],
        },
      },
    },
  },
}, [
  "vitest run",
  "vitest run -c vitest.worker.config.ts",
]);
// The Worker suite imports what that task generates.
config.run.tasks.test = {
  ...(config.run.tasks.test as object),
  dependsOn: ["build:configurator"],
};

export default config;
