import { withVitestTask } from "@gadgets/scripts/vitest-task";

export default withVitestTask({
  run: {
    tasks: {
      // A pure typecheck: the root tsconfig sets `noEmit`, so automatic tracking sees only sources.
      build: { command: "tsc" },
      // Uncached: a cache hit restores archived outputs but never deletes files.
      clean: { command: "rm -rf dist", cache: false },
    },
  },
}, "vitest run");
