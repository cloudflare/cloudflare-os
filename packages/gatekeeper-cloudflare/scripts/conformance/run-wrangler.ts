/// <reference types="node" />
// Takes the place of upstream's `runWrangler`. Runs a command in the published
// `cf` or in our shell, on the test's own fake API, and records what it did.
import { spawn } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Miniflare } from "miniflare";
import { parse } from "shell-quote";
import { expect, vi } from "vitest";
import type { ScriptResult } from "../../src/workers/isolate";
import { TOKEN } from "../fake-cloudflare";
import { startHost } from "../../__tests__/workers/start-host";
import { recorded, testName } from "./compare";
import { testVariables } from "./environment";

/** `body` is as `recorded` gives it. */
export type Sent = { method: string; url: string; body: string };
export type Run = ScriptResult & {
  test: string;
  script: string;
  requests: Sent[];
};

const { CONFORMANCE_SIDE, CONFORMANCE_OUT = "", CONFORMANCE_RUNS = "", CONFORMANCE_TESTS = "" } =
  process.env;
const API = "https://api.cloudflare.com";

let sent: Sent[] = [];

/** Sends a request to the test's fake API, which stands in for the global fetch. */
async function answer(
  method: string,
  url: string,
  body: Buffer<ArrayBuffer>,
  headers: Headers,
): Promise<Response> {
  sent.push({ method, url, body: recorded(body) });
  const reply = await fetch(url, { method, headers, body: body.length ? body : undefined }).catch(
    (error: unknown) => new Response(String(error), { status: 599 }),
  );
  return reply;
}

let proxy: Promise<string> | undefined;

/** An address for the `cf` program, which cannot share this process's fake API. */
const startProxy = () =>
  new Promise<string>((resolve) => {
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const name of ["authorization", "content-type"] as const) {
        if (request.headers[name]) headers.set(name, request.headers[name]);
      }
      const body = Buffer.concat(chunks);
      const [, path] = /^\/client\/v4\/(.*)$/.exec(request.url!) ?? [];
      if (path === undefined) return void response.writeHead(400).end();
      // Spelled out in one piece, so that no path can lead to another host.
      const url = `https://api.cloudflare.com/client/v4/${path}`;
      const reply = await answer(request.method!, url, body, headers);
      const type = reply.headers.get("content-type");
      response.writeHead(reply.status, type ? { "content-type": type } : {});
      response.end(Buffer.from(await reply.arrayBuffer()));
    });
    server.listen(0, "127.0.0.1", () => {
      server.unref();
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });

async function runReal(script: string): Promise<ScriptResult> {
  const base = await (proxy ??= startProxy());
  const bin = path.join(CONFORMANCE_TESTS, "node_modules/.bin");
  // Not this process's environment: `cf` prints more when an agent runs it.
  const env = {
    ...Object.fromEntries(testVariables(process.env)),
    PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    DO_NOT_TRACK: "1",
    CF_TELEMETRY_DISABLED: "1",
    CLOUDFLARE_API_BASE_URL: `${base}/client/v4`,
  };
  // Our shell has one home directory, and calls Cloudflare's own address.
  const placeless = (text: string) => text.replaceAll(base, API).replaceAll(process.cwd(), "/tmp/home");
  return new Promise((resolve, reject) => {
    const child = spawn("/bin/bash", ["-c", script], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({
        stdout: placeless(stdout),
        stderr: placeless(stderr),
        exitCode: code ?? -1,
      }),
    );
  });
}

let host: Miniflare | undefined;
let connections = 0;

const start = () => {
  const built = (file: string) => readFileSync(path.join(CONFORMANCE_OUT, file), "utf8");
  const modules = { "host.js": built("host.js"), "isolate-modules.txt": built("isolate-modules.txt") };
  return startHost(modules, TOKEN, async (request) => {
    const { method, url } = request;
    const headers = new Headers([...request.headers]);
    const reply = await answer(method, url, Buffer.from(await request.arrayBuffer()), headers);
    return new Response(await reply.arrayBuffer(), reply);
  });
};

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const HOME = "/tmp/home";
/** Before what the script left in its home directory, which our shell forgets and a terminal keeps. */
const LEFT = "\n-- left at home --\n";

const filesIn = (directory: string) =>
  (readdirSync(directory, { recursive: true }) as string[]).filter((name) =>
    statSync(path.join(directory, name)).isFile(),
  );

/** Our shell starts empty, so it is given the variables and files the test has. */
function setUp(script: string): string {
  const copy = (from: string, names: string[]) =>
    names.map((name) => {
      const content = readFileSync(path.join(from, name)).toString("base64");
      const to = quote(path.join(HOME, name));
      return `mkdir -p ${quote(path.dirname(path.join(HOME, name)))}; echo ${content} | base64 -d > ${to}`;
    });
  // A test with no directory of its own is in upstream's, where only what it names is its.
  const own = process.cwd() !== realpathSync(CONFORMANCE_TESTS);
  const files = own ? filesIn(".") : readdirSync(".").filter((name) => script.includes(`'${name}'`));
  return [
    "unset CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID",
    `export XDG_CONFIG_HOME=${HOME}/.config`,
    ...testVariables(process.env).map(([name, value]) => `export ${name}=${quote(value)}`),
    ...copy(process.env.HOME!, filesIn(process.env.HOME!)),
    ...copy(".", files),
    "",
  ].join("\n");
}

const tearDown = `status=$?; printf '${LEFT.replaceAll("\n", "\\n")}'
mkdir -p ${HOME}/.config ${HOME}/.cf; find ${HOME}/.config ${HOME}/.cf -type f | while read -r f; do echo "\${f#${HOME}/} $(base64 -w 0 "$f")"; done
exit $status`;

/** With the gate's rules off, so that what differs is the shell. They have their own tests. */
async function runOurs(script: string): Promise<ScriptResult> {
  host ??= start();
  const connection = String((connections += 1));
  const binding = { accountId: process.env.CLOUDFLARE_ACCOUNT_ID ?? "some-account-id" };
  const reply = await host.dispatchFetch("http://host/", {
    method: "POST",
    body: JSON.stringify({ script: `${setUp(script)}${script}\n${tearDown}`, binding, connection, ungated: true }),
  });
  const { stdout: all, stderr, exitCode } = (await reply.json()) as ScriptResult;
  const [stdout = "", left = ""] = all.split(LEFT);
  for (const line of left.split("\n").filter(Boolean)) {
    const [name, content] = line.split(" ");
    const file = path.join(process.env.HOME!, name!);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, Buffer.from(content ?? "", "base64"));
  }
  return { stdout, stderr, exitCode };
}

/** Runs one script on the side under test, and records it for compare.ts. */
export async function runScript(script: string): Promise<ScriptResult> {
  sent = [];
  const result = await (CONFORMANCE_SIDE === "ours" ? runOurs : runReal)(script);
  const { testPath, currentTestName } = expect.getState();
  const run: Run = {
    test: testName(testPath!, currentTestName!.replaceAll(" > ", " ")),
    script,
    ...result,
    requests: sent,
  };
  appendFileSync(CONFORMANCE_RUNS, `${JSON.stringify(run)}\n`);
  return result;
}

/** The JSON error that `cf` prints last, or all it printed. */
function messageOf(stderr: string): string {
  try {
    return JSON.parse(stderr.trim().split("\n").at(-1)!).error.message;
  } catch {
    return stderr;
  }
}

/** Upstream's signature. Throws when the command fails, as `runMain` does. */
export async function runWrangler(
  command = "",
  env: Record<string, string | undefined> = {},
): Promise<void> {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const args = parse(command).filter((arg) => typeof arg === "string");
  const { stdout, stderr, exitCode } = await runScript(["cf", ...args.map(quote)].join(" "));
  if (stdout) console.log(stdout.replace(/\n$/, ""));
  if (exitCode !== 0) throw new Error(messageOf(stderr));
  if (stderr) console.error(stderr.replace(/\n$/, ""));
}
