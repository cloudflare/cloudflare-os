// The shell's files. `cf` reads through `node:fs`, where a Worker can write only under `/tmp`, so
// the shell keeps its own files there too: what a script writes is what `cf` reads, byte for byte.
import type { Stats } from "node:fs";
import path from "node:path";
import { InMemoryFs, type IFileSystem } from "just-bash/browser";
import * as fs from "./limited-fs";
import { claim, outside, ROOT } from "./limited-fs";

const isShared = (file: string) => file === ROOT || file.startsWith(`${ROOT}/`);

type Encoding = Parameters<IFileSystem["readFile"]>[1];
type EncodingName = Extract<Encoding, string>;
type Content = Parameters<IFileSystem["writeFile"]>[1];

const nameOf = (options: Encoding): Exclude<EncodingName, "binary"> => {
  const name = (typeof options === "string" ? options : options?.encoding) ?? "utf8";
  // What the shell calls binary is a string with one character for each byte.
  return name === "binary" ? "latin1" : name;
};

const bytesOf = (content: Content, options: Encoding) =>
  typeof content === "string" ? Buffer.from(content, nameOf(options)) : content;

export class SharedFiles implements IFileSystem {
  /** Everything else the shell expects to find, such as `/bin` and `/dev`. */
  #rest = new InMemoryFs();
  /** A Worker's files have no permissions, and `chmod` followed by `test -x` has to agree. */
  #modes = new Map<string, number>();

  #stat(file: string, stats: Stats) {
    return {
      isFile: stats.isFile(),
      isDirectory: stats.isDirectory(),
      isSymbolicLink: stats.isSymbolicLink(),
      mode: this.#modes.get(file) ?? stats.mode & 0o7777,
      size: stats.size,
      mtime: stats.mtime,
      // Tells `cp` and `mv` that two files are not the same one. They refuse if they cannot know.
      identity: stats.isSymbolicLink() ? file : fs.realpathSync(file),
    };
  }

  resolvePath(base: string, file: string) {
    return path.resolve(base, file);
  }

  getAllPaths() {
    const shared = fs.readdirSync(ROOT, { recursive: true }) as string[];
    return [...this.#rest.getAllPaths(), ROOT, ...shared.map((file) => `${ROOT}/${file}`)];
  }

  async readFile(file: string, options?: Encoding) {
    if (!isShared(file)) return this.#rest.readFile(file, options);
    return fs.readFileSync(file).toString(nameOf(options));
  }

  async readFileBuffer(file: string) {
    return isShared(file) ? new Uint8Array(fs.readFileSync(file)) : this.#rest.readFileBuffer(file);
  }

  async writeFile(file: string, content: Content, options?: Encoding) {
    if (!isShared(file)) {
      const { byteLength } = bytesOf(content, options);
      claim(byteLength, () => outside.get(file) ?? 0);
      outside.set(file, byteLength);
      return this.#rest.writeFile(file, content, nameOf(options));
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytesOf(content, options));
  }

  async appendFile(file: string, content: Content, options?: Encoding) {
    if (!isShared(file)) {
      const { byteLength } = bytesOf(content, options);
      claim(byteLength);
      outside.set(file, (outside.get(file) ?? 0) + byteLength);
      return this.#rest.appendFile(file, content, nameOf(options));
    }
    fs.appendFileSync(file, bytesOf(content, options));
  }

  async exists(file: string) {
    return isShared(file) ? fs.existsSync(file) : this.#rest.exists(file);
  }

  async stat(file: string) {
    return isShared(file) ? this.#stat(file, fs.statSync(file)) : this.#rest.stat(file);
  }

  async lstat(file: string) {
    return isShared(file) ? this.#stat(file, fs.lstatSync(file)) : this.#rest.lstat(file);
  }

  async mkdir(file: string, options?: { recursive?: boolean }) {
    if (!isShared(file)) return this.#rest.mkdir(file, options);
    fs.mkdirSync(file, options);
  }

  async readdir(file: string) {
    if (isShared(file)) return fs.readdirSync(file).toSorted();
    const names = await this.#rest.readdir(file);
    return file === "/" ? [...new Set([...names, ROOT.slice(1)])].toSorted() : names;
  }

  async rm(file: string, options?: { recursive?: boolean; force?: boolean }) {
    if (!isShared(file)) {
      await this.#rest.rm(file, options);
      for (const name of outside.keys()) {
        if (!(await this.#rest.exists(name))) outside.delete(name);
      }
      return;
    }
    fs.rmSync(file, options);
    this.#modes.delete(file);
  }

  async cp(from: string, to: string, options?: { recursive?: boolean }) {
    if (!(await this.stat(from)).isDirectory) {
      return this.writeFile(to, await this.readFileBuffer(from));
    }
    if (!options?.recursive) throw new Error(`EISDIR: illegal operation on a directory, cp '${from}'`);
    await this.mkdir(to, { recursive: true });
    for (const name of await this.readdir(from)) {
      await this.cp(path.join(from, name), path.join(to, name), options);
    }
  }

  async mv(from: string, to: string) {
    if (isShared(from) && isShared(to)) return fs.renameSync(from, to);
    await this.cp(from, to, { recursive: true });
    await this.rm(from, { recursive: true });
  }

  async chmod(file: string, mode: number) {
    if (!isShared(file)) return this.#rest.chmod(file, mode);
    this.#modes.set(file, mode);
  }

  async symlink(target: string, file: string) {
    if (!isShared(file)) return this.#rest.symlink(target, file);
    // A Worker resolves a relative target from its own directory, not from the link's.
    fs.symlinkSync(path.resolve(path.dirname(file), target), file);
  }

  async link(from: string, to: string) {
    if (!isShared(from) || !isShared(to)) {
      await this.#rest.link(from, to);
      outside.set(to, outside.get(from) ?? 0);
      return;
    }
    fs.linkSync(from, to);
  }

  async readlink(file: string) {
    return isShared(file) ? fs.readlinkSync(file) : this.#rest.readlink(file);
  }

  async realpath(file: string) {
    return isShared(file) ? fs.realpathSync(file) : this.#rest.realpath(file);
  }

  async utimes(file: string, atime: Date, mtime: Date) {
    if (!isShared(file)) return this.#rest.utimes(file, atime, mtime);
    fs.utimesSync(file, atime, mtime);
  }
}
