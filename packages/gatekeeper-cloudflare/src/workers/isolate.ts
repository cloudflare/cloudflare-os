// Runs inside the script's own isolate, which has no network, only the gate it is handed.
// This is the one file that knows which shell is used.
import { WorkerEntrypoint } from "cloudflare:workers";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { runMain } from "cf";
import { Bash, defineCommand, type ResolvedCommandContext } from "just-bash/browser";
import { MAX_UPLOAD_BYTES } from "./policy";
import type { GateStub } from "./run-script";

export type ScriptRequest = { script: string; accountId: string; timeoutMs: number };
export type ScriptResult = { stdout: string; stderr: string; exitCode: number };

/** What each `cf` command that deletes something does, unless the policy offers it. */
declare const REFUSED_DELETES: Record<string, string>;

/** Programs agents reach for that cannot run here, and what to do instead. */
const UNAVAILABLE: Record<string, string> = {
  git: "There is no repository here. Use `cf workers versions list` to see what was deployed.",
  node: "Use shell commands and `jq` to process data.",
  python: "Use shell commands and `jq` to process data.",
  python3: "Use shell commands and `jq` to process data.",
  npm: "Packages cannot be installed here.",
  npx: "Packages cannot be installed here. `cf` is already available.",
  wrangler: "Use `cf` instead, and `upload-version` to upload Worker code.",
};

/** `cf` commands for a developer's machine. Their own errors say to install tools. */
const LOCAL_COMMANDS = ["build", "deploy", "dev", "init", "login", "migrate"];

const unavailable = Object.entries(UNAVAILABLE).map(([name, hint]) =>
  defineCommand(name, async () => ({
    stdout: "",
    stderr: `${name}: not available in this shell, so nothing ran. ${hint}\n`,
    exitCode: 127,
  })),
);

const SHARED_FILES = "/tmp/cf-args";

/**
 * `cf` reads the file in `--file FILE` and `--body:file FILE` through Node, which
 * cannot see the shell's files. Node's are held in the isolate's memory, outside
 * the shell's own limit, so too many bytes would kill the script with no error.
 */
async function shareFiles(args: string[], ctx: ResolvedCommandContext): Promise<string[]> {
  const shared = [...args];
  const copies: { source: string; copy: string }[] = [];
  let bytes = 0;
  for (const [i, arg] of args.entries()) {
    const [, flag = "", inline] = /^(--(?:[\w-]+:)?file=)(.+)$/s.exec(arg) ?? [];
    const path = inline ?? (/^--([\w-]+:)?file$/.test(args[i - 1] ?? "") ? arg : undefined);
    if (path === undefined) continue;
    const source = ctx.fs.resolvePath(ctx.cwd, path);
    if (!(await ctx.fs.exists(source))) continue;
    bytes += (await ctx.fs.stat(source)).size;
    const copy = `${SHARED_FILES}/${i}`;
    copies.push({ source, copy });
    shared[i] = `${flag}${copy}`;
  }
  if (bytes > MAX_UPLOAD_BYTES) {
    throw new Error(
      `Not sent: the files given to one command can hold at most ${MAX_UPLOAD_BYTES} bytes.`,
    );
  }
  mkdirSync(SHARED_FILES, { recursive: true });
  for (const { source, copy } of copies) writeFileSync(copy, await ctx.fs.readFileBuffer(source));
  return shared;
}

const UPLOAD_USAGE =
  "usage: upload-version --worker NAME [--message TEXT] [--compatibility-date DATE] " +
  "[--var NAME=VALUE]... MAIN.js [FILE]...\n";

type Send = (
  input: RequestInfo | URL,
  init?: RequestInit,
  limit?: AbortSignal,
  deadline?: number,
) => Promise<Response>;

/** Only builds the form and sends it. The gate checks it, as it does one from `curl`. */
const uploadVersion = (accountId: string, send: Send) =>
  defineCommand("upload-version", async (args, ctx) => {
    const fail = (stderr: string) => ({ stdout: "", stderr, exitCode: 1 });
    const options: Record<string, string[]> = {};
    const files: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const option = /^--(worker|message|compatibility-date|var)(?:=([^]*))?$/.exec(args[i]!);
      if (!option && args[i]!.startsWith("-")) return fail(UPLOAD_USAGE);
      if (!option) files.push(args[i]!.replace(/^\.\//, ""));
      else (options[option[1]!] ??= []).push(option[2] ?? args[(i += 1)] ?? "");
    }
    const worker = options.worker?.[0];
    if (!worker || !files.length) return fail(UPLOAD_USAGE);
    const message = options.message?.[0];
    const date = options["compatibility-date"]?.[0];
    const metadata = {
      main_module: files[0],
      ...(message && { annotations: { "workers/message": message } }),
      ...(date && { compatibility_date: date }),
      bindings: (options.var ?? []).map((pair) => {
        const [name, ...text] = pair.split("=");
        return { type: "plain_text", name, text: text.join("=") };
      }),
    };
    const settings = JSON.stringify(metadata);
    // Added up before any file is read: the shell can hold more than fits in memory as a form too,
    // and running out would kill the script with no error.
    let bytes = new TextEncoder().encode(settings).byteLength;
    const paths = files.map((name) => ({ name, path: ctx.fs.resolvePath(ctx.cwd, name) }));
    for (const { name, path } of paths) {
      if (!(await ctx.fs.exists(path))) return fail(`upload-version: ${name}: No such file\n`);
      bytes += (await ctx.fs.stat(path)).size;
    }
    if (bytes > MAX_UPLOAD_BYTES) {
      return fail(`Not sent: an upload can hold at most ${MAX_UPLOAD_BYTES} bytes.\n`);
    }
    const form = new FormData();
    form.set("metadata", settings);
    for (const { name, path } of paths) {
      const type = /\.m?js$/.test(name)
        ? "application/javascript+module"
        : name.endsWith(".map")
          ? "application/source-map"
          : "text/plain";
      form.set(name, new File([await ctx.fs.readFileBuffer(path)], name, { type }), name);
    }
    const response = await send(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/scripts/` +
        `${encodeURIComponent(worker)}/versions`,
      { method: "POST", body: form },
      ctx.signal,
    );
    const answer = (await response.json()) as { errors?: { message: string }[] };
    return fail(`${answer.errors?.map((error) => error.message).join("\n") ?? "No answer."}\n`);
  });

async function runCf(args: string[], ctx: ResolvedCommandContext, accountId: string) {
  let stdout = "";
  let stderr = "";
  const decoder = new TextDecoder();
  const text = (chunk: unknown) =>
    typeof chunk === "string" ? chunk : decoder.decode(chunk as Uint8Array);
  const saved = {
    env: { ...process.env },
    out: process.stdout.write,
    err: process.stderr.write,
    log: console.log,
    error: console.error,
  };
  // The shell keeps piped input as a string with one character for each byte.
  const stdin = Readable.from([Buffer.from(String(ctx.stdin), "latin1")]);
  Object.defineProperty(process, "stdin", { configurable: true, value: stdin });
  Object.assign(process.env, { CLOUDFLARE_ACCOUNT_ID: accountId }, ctx.exportedEnv, {
    // `cf` refuses to start without a token. The gate replaces it.
    CLOUDFLARE_API_TOKEN: "held-by-the-gate",
    CF_TELEMETRY_DISABLED: "1",
    DO_NOT_TRACK: "1",
    CI: "1",
    NO_COLOR: "1",
  });
  process.stdout.write = (chunk: unknown) => ((stdout += text(chunk)), true);
  process.stderr.write = (chunk: unknown) => ((stderr += text(chunk)), true);
  console.log = (...parts: unknown[]) => void (stdout += `${parts.join(" ")}\n`);
  console.error = (...parts: unknown[]) => void (stderr += `${parts.join(" ")}\n`);
  let exitCode = 0;
  try {
    await runMain(await shareFiles(args, ctx));
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: string };
    exitCode = typeof code === "number" ? code : 1;
    // `cf` prints most errors itself before throwing.
    if (exitCode !== 0 && stderr === "") stderr = `cf: ${message ?? String(error)}\n`;
  } finally {
    rmSync(SHARED_FILES, { recursive: true, force: true });
    process.stdout.write = saved.out;
    process.stderr.write = saved.err;
    console.log = saved.log;
    console.error = saved.error;
    for (const key of Object.keys(process.env)) if (!(key in saved.env)) delete process.env[key];
    Object.assign(process.env, saved.env);
  }
  return { stdout, stderr, exitCode };
}

/**
 * `curl -F` sends a file it cannot read as an empty one, so a mistyped name would
 * ask the user to approve an empty module. By now the two look the same, so both
 * are refused. A form that cannot be read is left for the gate to refuse.
 */
async function emptyFile(headers?: HeadersInit, body?: BodyInit): Promise<string | undefined> {
  const type = new Headers(headers).get("content-type") ?? "";
  if (!body || !type.toLowerCase().startsWith("multipart/form-data")) return undefined;
  const form = await new Response(body, { headers: { "content-type": type } })
    .formData()
    .catch(() => new FormData());
  for (const part of form.values()) {
    if (typeof part !== "string" && part.size === 0) return part.name;
  }
  return undefined;
}

/**
 * The shell's own defaults allow far more than an isolate's 128 MB of memory
 * or the 32 MiB an RPC can return, where a script dies with no useful error.
 */
const SHELL_LIMITS = {
  maxOutputSize: 15 * 1024 * 1024,
  maxStringLength: 15 * 1024 * 1024,
  maxFileSystemBytes: 64 * 1024 * 1024,
  maxLiveBytes: 64 * 1024 * 1024,
};

export default class Isolate extends WorkerEntrypoint {
  async run(
    { script, accountId, timeoutMs }: ScriptRequest,
    gate: Pick<GateStub, "send" | "giveUp">,
  ): Promise<ScriptResult> {
    let requests = 0;
    const scriptEnds = Date.now() + timeoutMs;
    // The only way out. Once the command gives up, the gate is told, so that it does not go on to
    // ask the user for a change that the script takes to have failed. A time that is known in advance
    // goes with the request, since word of giving up can arrive too late.
    const send: Send = async (input, init, limit, deadline = scriptEnds) => {
      const request = new Request(input as RequestInfo, init);
      const signal = AbortSignal.any([request.signal, ...(limit ? [limit] : [])]);
      signal.throwIfAborted();
      const id = ++requests;
      let stop = () => {};
      const gaveUp = new Promise<never>((_, reject) => {
        stop = () => {
          void Promise.resolve(gate.giveUp(id)).catch(() => {});
          reject(signal.reason);
        };
      });
      signal.addEventListener("abort", stop);
      try {
        return await Promise.race([gate.send(new Request(request, { signal: null }), id, deadline), gaveUp]);
      } finally {
        signal.removeEventListener("abort", stop);
      }
    };
    // `cf` calls the global fetch, and knows nothing of the time its command has.
    let limit: AbortSignal | undefined;
    globalThis.fetch = (input, init) => send(input, init, limit);
    // It also writes to the global process, so background jobs must take turns.
    const turns = new SerialTaskQueue();
    const cf = defineCommand("cf", async (args, ctx) => {
      if (LOCAL_COMMANDS.includes(args[0]) && !args.includes("--help")) {
        const stderr =
          `cf ${args[0]}: needs a local machine, so it is not available in this shell and ` +
          "nothing was sent. To upload Worker code, run `upload-version`. For the rest, " +
          "`cf --help` lists the API commands.\n";
        return { stdout: "", stderr, exitCode: 1 };
      }
      // `cf` would first ask for --force, or warn about what the delete leaves
      // behind. The gate refuses these too, but only after that.
      const deletes = Object.entries(REFUSED_DELETES).find(([name]) =>
        name.split(" ").every((word, i) => word === args[i]),
      );
      if (deletes && !args.includes("--help") && !args.includes("--dry-run")) {
        const stderr = `Not sent: "${deletes[1]}" is not a change this connection offers.\n`;
        return { stdout: "", stderr, exitCode: 1 };
      }
      return turns.run(() => {
        limit = ctx.signal;
        return runCf(args, ctx, accountId);
      });
    });
    const bash = new Bash({
      executionLimits: { ...SHELL_LIMITS, maxExecutionTimeMs: timeoutMs },
      customCommands: [cf, uploadVersion(accountId, send), ...unavailable],
      // For `curl`, whose own time limit is not part of the signal.
      fetch: async (url, { timeoutMs, signal, method, headers, body } = {}) => {
        const empty = await emptyFile(headers, body);
        if (empty !== undefined) {
          throw new Error(
            `Not sent: "${empty}" is missing or empty. To upload an empty file, use upload-version.`,
          );
        }
        const response = await send(
          url,
          { method, headers, body, redirect: "manual", signal },
          timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs),
          Math.min(scriptEnds, Date.now() + (timeoutMs ?? Infinity)),
        );
        return {
          status: response.status,
          statusText: response.statusText,
          headers: Object.fromEntries(response.headers),
          body: new Uint8Array(await response.arrayBuffer()),
          url,
        };
      },
    });
    const { stdout, stderr, exitCode } = await bash.exec(script);
    return { stdout, stderr, exitCode };
  }
}
