import { matchesGlob } from "node:path";
import { expect, test } from "vitest";
import config from "../vite.config";

type Task = { dependsOn?: string[]; command: string | string[]; cache: { output: string[] } };
const tasks = config.run.tasks as unknown as Record<string, Task>;

// A cache hit restores everything its task's `output` names, so a file two tasks both name can go
// back to an older version when only the other one's inputs changed.
test.each([
  ["src/generated/cloudflare-account-configurator-ui.txt", "build:configurator"],
  ["src/generated/isolate.txt", "build:isolate"],
])("%s is restored only by %s", (file, owner) => {
  const owners = Object.entries(tasks).filter(([name, { cache }]) => {
    if (!name.startsWith("build:")) return false;
    const [excluded, included] = [true, false].map((not) =>
      cache.output.filter((glob) => glob.startsWith("!") === not).map((glob) => glob.replace(/^!/, "")));
    return included!.some((glob) => matchesGlob(file, glob)) && !excluded!.some((glob) => matchesGlob(file, glob));
  });
  expect(owners.map(([name]) => name)).toEqual([owner]);
});

test("building the pickers builds the shell too, as one command per cached task", () => {
  expect(tasks["build:configurator"]!.dependsOn).toContain("build:isolate");
  expect(tasks["build:configurator"]!.command).toBeTypeOf("string");
  expect(tasks["build:isolate"]!.command).toBeTypeOf("string");
});
