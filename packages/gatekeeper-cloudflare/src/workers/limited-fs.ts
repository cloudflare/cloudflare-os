// `node:fs` for everything in a script's isolate, which holds all of its files in memory. Workers
// has no limit on them, so without one a script that writes too much dies with no useful error.
// `scripts/bundle-isolate.ts` gives this to `cf` as well, in place of the real one.

import fs from "node:fs";
import nodePromises from "node:fs/promises";
import path from "node:path";
import { callbackify } from "node:util";

/** The only folder of a Worker that can be written to. */
export const ROOT = "/tmp";

/** The most that a script's files may hold together. */
export const MAX_FILE_BYTES = 64 * 1024 * 1024;

/** The sizes of files that the shell holds elsewhere. */
export const outside = new Map<string, number>();

const sizeAt = (file: string) => {
  const stats = fs.lstatSync(file, { throwIfNoEntry: false });
  return stats?.isFile() ? stats.size : 0;
};

/** What a file or folder holds. */
const sizeOf = (file: string): number =>
  fs.statSync(file).isDirectory()
    ? (fs.readdirSync(file, { recursive: true }) as string[])
        .map((name) => sizeAt(path.join(file, name)))
        .reduce((sum, size) => sum + size, 0)
    : fs.statSync(file).size;

/** At least this much is free. Counted again only once it runs out, as files may have been removed. */
let room = 0;

/** Takes room for a write, or refuses it. `freed` is what the write replaces. */
export function claim(bytes: number, freed: () => number = () => 0): void {
  if (!(bytes <= room)) {
    const elsewhere = [...outside.values()].reduce((sum, size) => sum + size, 0);
    room = MAX_FILE_BYTES - sizeOf(ROOT) - elsewhere + freed();
  }
  if (!(bytes <= room)) {
    const limit = `a script's files can hold at most ${MAX_FILE_BYTES / 1024 / 1024} MB in total`;
    throw Object.assign(new Error(`ENOSPC: ${limit}`), { code: "ENOSPC" });
  }
  room -= bytes;
}

/** `NaN` for data of a kind whose size is not known, which `claim` refuses. */
const bytesOf = (data: unknown): number =>
  typeof data === "string"
    ? Buffer.byteLength(data)
    : ArrayBuffer.isView(data)
      ? data.byteLength
      : Number.NaN;

const claimFile = (file: unknown, data: unknown, options?: unknown) => {
  const flag = (options as { flag?: string } | undefined)?.flag ?? "w";
  claim(bytesOf(data), () => (flag.startsWith("w") ? sizeAt(path.resolve(String(file))) : 0));
};

// -- Everything `cf` and the shell use, and nothing else. A new version of `cf` that writes in
// another way fails to build or to run, rather than write what is not counted.

export const { accessSync, chmodSync, closeSync, constants, createReadStream, existsSync } = fs;
export const { fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync } = fs;
export const { readdir, readdirSync, readFileSync, readlinkSync, readSync, realpath } = fs;
export const { realpathSync, renameSync, rmSync, stat, statSync, symlinkSync } = fs;
export const { unlinkSync, utimesSync } = fs;

export const writeFileSync: typeof fs.writeFileSync = (file, data, options) => {
  claimFile(file, data, options);
  fs.writeFileSync(file, data, options);
};

export const appendFileSync: typeof fs.appendFileSync = (file, data, options) => {
  claim(bytesOf(data));
  fs.appendFileSync(file, data, options);
};

export const createWriteStream = (file: string, options?: object) => {
  const write = (...args: unknown[]) => {
    try {
      // The file, the piece, where it starts, its length, its place in the file, and a callback.
      claim(args[3] as number);
    } catch (error) {
      return (args.at(-1) as (error: unknown) => void)(error);
    }
    (fs.write as (...given: unknown[]) => void)(...args);
  };
  // Without `writev`, every piece goes through `write`.
  const limited = { ...fs, write, writev: undefined };
  return fs.createWriteStream(file, { ...options, fs: limited } as never);
};

const { access, lstat, mkdir, mkdtemp, readFile, rename, rm, unlink } = nodePromises;
export const promises = {
  access, constants, lstat, mkdir, mkdtemp, readFile, rename, rm, unlink,
  readdir: nodePromises.readdir,
  realpath: nodePromises.realpath,
  stat: nodePromises.stat,

  async writeFile(file: string, data: string | Uint8Array, options?: BufferEncoding) {
    claimFile(file, data, options);
    await nodePromises.writeFile(file, data, options);
  },

  async cp(from: string, to: string, options?: { recursive?: boolean }) {
    claim(sizeOf(from));
    await nodePromises.cp(from, to, options);
  },

  async open(file: string, flags?: string) {
    const handle = await nodePromises.open(file, flags);
    return {
      async writeFile(data: string | Uint8Array) {
        claim(bytesOf(data));
        await handle.writeFile(data);
      },
      close: () => handle.close(),
    };
  },
};

export const writeFile = callbackify(promises.writeFile);

export default {
  accessSync, appendFileSync, chmodSync, closeSync, constants, createReadStream,
  createWriteStream, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, promises, readdir, readdirSync, readFileSync, readlinkSync, readSync, realpath,
  realpathSync, renameSync, rmSync, stat, statSync, symlinkSync, unlinkSync, utimesSync,
  writeFile, writeFileSync,
};
