// TypeScript's compiler API (`typescript/sync`), as the build and the tests use it. Each `API`
// spawns a tsgo child to serve it, so code that only parses or transpiles shares one per process
// and starts tsgo once. The child is unref'd and killed when the process exits, so holding one
// keeps nothing alive.

import { serverFS } from "typescript/fs";
import { API } from "typescript/sync";

const shared = new Map<string, API>();

/**
 * The process's shared TypeScript API for `cwd` (the process's own by default), started on first
 * use. A program reads some options from its current directory (the `types` it names, the `@types`
 * it includes when it names none), so one built from a tsconfig's options runs in the config's.
 */
export function typescriptApi(cwd = process.cwd()): API {
  let api = shared.get(cwd);
  if (!api) shared.set(cwd, api = new API({ cwd }));
  return api;
}

/**
 * A TypeScript API of its own whose file system is the operating system's with `files` (by
 * absolute path) laid over it, for programs over sources that exist only in memory; a directory
 * holding one of them exists too. `files` is read on every lookup, so a caller may change it
 * between programs.
 */
export function typescriptApiOver(files: ReadonlyMap<string, string>): API {
  const holdsFile = (directory: string): boolean => {
    const prefix = directory.endsWith("/") ? directory : `${directory}/`;
    return [...files.keys()].some((name) => name.startsWith(prefix));
  };
  return new API({
    fs: {
      readFile: (name) => files.get(name) ?? serverFS.useOS,
      fileExists: (name) => files.has(name) || serverFS.useOS,
      directoryExists: (directory) => holdsFile(directory) || serverFS.useOS,
      realpath: (path) => files.has(path) || holdsFile(path) ? serverFS.identity : serverFS.useOS,
      stat: serverFS.fakeStat,
      getAccessibleEntries: serverFS.useOS,
      writeFile: serverFS.noop,
      removeFile: serverFS.noop,
    },
  });
}
