// Runs inside the script's own isolate, which has no network, only the gate it is handed.
// This is the one file that knows which shell is used.
import { WorkerEntrypoint } from "cloudflare:workers";
import { mkdirSync } from "node:fs";
import { Readable } from "node:stream";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { runMain } from "cf";
import { Bash, defineCommand, type ResolvedCommandContext } from "just-bash/browser";
import type { Sender } from "./access";
import type { GateStub } from "./run-script";
import { SharedFiles } from "./shared-files";
import { sendUndiciThroughFetch } from "./undici-transport";

export type ScriptRequest = { script: string; accountId: string; timeoutMs: number };
export type ScriptResult = { stdout: string; stderr: string; exitCode: number };

const HOME = "/tmp/home";

/** How `cf` ends early, which its own entry point would turn into an exit. */
type CliExit = Error & { code: number };

type Send = (
  sender: Sender,
  input: RequestInfo | URL,
  init?: RequestInit,
  limit?: AbortSignal,
  deadline?: number,
) => Promise<Response>;

async function runCf(args: string[], ctx: ResolvedCommandContext) {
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
  Object.assign(process.env, ctx.exportedEnv);
  process.stdout.write = (chunk: unknown) => ((stdout += text(chunk)), true);
  process.stderr.write = (chunk: unknown) => ((stderr += text(chunk)), true);
  console.log = (...parts: unknown[]) => void (stdout += `${parts.join(" ")}\n`);
  console.error = (...parts: unknown[]) => void (stderr += `${parts.join(" ")}\n`);
  let exitCode = 0;
  try {
    process.chdir(ctx.cwd);
    await runMain(args);
  } catch (error) {
    const { name, code, message } = error as Partial<CliExit>;
    // An API error has a code too, which is Cloudflare's: a 404 is not an exit code.
    exitCode = name === "CliExit" && code !== undefined ? code : 1;
    // `cf` prints most errors itself before throwing.
    if (exitCode !== 0 && stderr === "") stderr = `cf: ${message ?? String(error)}\n`;
  } finally {
    process.chdir("/bundle");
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
    const send: Send = async (sender, input, init, limit, deadline = scriptEnds) => {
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
        const sent = new Request(request, { signal: null });
        return await Promise.race([gate.send(sent, sender, id, deadline), gaveUp]);
      } finally {
        signal.removeEventListener("abort", stop);
      }
    };
    // `cf` calls the global fetch, and knows nothing of the time its command has.
    let limit: AbortSignal | undefined;
    globalThis.fetch = (input, init) => send("cf", input, init, limit);
    // It also writes to the global process, so background jobs must take turns.
    const turns = new SerialTaskQueue();
    const cf = defineCommand("cf", async (args, ctx) => {
      return turns.run(() => {
        limit = ctx.signal;
        return runCf(args, ctx);
      });
    });
    sendUndiciThroughFetch();
    mkdirSync(HOME, { recursive: true });
    const bash = new Bash({
      fs: new SharedFiles(),
      cwd: HOME,
      env: {
        HOME,
        CLOUDFLARE_ACCOUNT_ID: accountId,
        // `cf` needs a token to start. The gate replaces it.
        CLOUDFLARE_API_TOKEN: "held-by-the-gate",
        CF_TELEMETRY_DISABLED: "1",
        DO_NOT_TRACK: "1",
      },
      executionLimits: { ...SHELL_LIMITS, maxExecutionTimeMs: timeoutMs },
      customCommands: [cf],
      // For `curl`, whose own time limit is not part of the signal.
      fetch: async (url, { timeoutMs, signal, method, headers, body } = {}) => {
        const response = await send(
          "curl",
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
