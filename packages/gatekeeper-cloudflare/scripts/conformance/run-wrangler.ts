/// <reference types="node" />
// Takes the place of upstream's `runWrangler`. Runs a command in the published
// `cf` or in our shell, on the test's own fake API, and records what it did.
import { spawn } from "node:child_process";
import { appendFileSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Miniflare } from "miniflare";
import { parse } from "shell-quote";
import { expect, vi } from "vitest";
import type { ApplyActionsResult } from "@gadgets/workshop-shared/gatekeeper";
import type { ScriptResult } from "../../src/workers/isolate";
import type { HostState } from "../../__tests__/workers/host";
import { TOKEN } from "../fake-cloudflare";
import { startHost } from "../../__tests__/workers/start-host";
import { errorOf, LIVE_READ, testName } from "./compare";
import { testVariables } from "./environment";

export type Sent = { method: string; url: string; body: string };
export type Run = ScriptResult & {
  test: string;
  script: string;
  requests: Sent[];
  /** Only from our shell: what the user was asked to approve, and what that sent. */
  approval?: ApplyActionsResult & { sent: Sent[] };
};

const { CONFORMANCE_SIDE, CONFORMANCE_OUT = "", CONFORMANCE_RUNS = "", CONFORMANCE_TESTS = "" } =
  process.env;
const API = "https://api.cloudflare.com";

let sent: Sent[] = [];

/** Sends a request to the test's fake API, which stands in for the global fetch. */
async function answer({ method, url, body }: Sent, headers: Headers): Promise<Response> {
  sent.push({ method, url, body });
  const reply = await fetch(url, { method, headers, body: body || undefined }).catch(
    (error: unknown) => new Response(String(error), { status: 599 }),
  );
  // Before a change is queued, the gate reads what is live. Upstream's tests do
  // not know that, so they have no answer for it.
  const live = LIVE_READ.exec(new URL(url).pathname);
  if (method === "GET" && live && (await reply.clone().text()).includes("No mock found for")) {
    const [, worker, version] = live;
    const versions = [{ version_id: "live", percentage: 100 }];
    const result = version
      ? { id: version, number: 1 }
      : worker
        ? { id: "live-id", name: worker }
        : { deployments: [{ id: "live", versions }] };
    return Response.json({ success: true, errors: [], messages: [], result });
  }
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
      const body = Buffer.concat(chunks).toString();
      const [, path] = /^\/client\/v4\/(.*)$/.exec(request.url!) ?? [];
      if (path === undefined) return void response.writeHead(400).end();
      // Spelled out in one piece, so that no path can lead to another host.
      const url = `https://api.cloudflare.com/client/v4/${path}`;
      const reply = await answer({ method: request.method!, url, body }, headers);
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
    CI: "1",
    NO_COLOR: "1",
    DO_NOT_TRACK: "1",
    CF_TELEMETRY_DISABLED: "1",
    CLOUDFLARE_API_BASE_URL: `${base}/client/v4`,
  };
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
        stdout: stdout.replaceAll(base, API),
        stderr: stderr.replaceAll(base, API),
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
    const reply = await answer({ method, url, body: await request.text() }, headers);
    return new Response(await reply.arrayBuffer(), reply);
  });
};

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** Our shell starts empty, so it is given the variables and files the test made. */
function setUp(): string {
  const lines = testVariables(process.env)
    .filter(([name]) => name !== "CLOUDFLARE_API_TOKEN")
    .map(([name, value]) => `export ${name}=${quote(value)}`);
  // A test that makes no files stays in upstream's own directory.
  const own = process.cwd() !== realpathSync(CONFORMANCE_TESTS);
  const files = own ? (readdirSync(".", { recursive: true }) as string[]) : [];
  for (const file of files.filter((name) => statSync(name).isFile())) {
    const content = readFileSync(file).toString("base64");
    lines.push(`mkdir -p ${quote(path.dirname(file))}; echo ${content} | base64 -d > ${quote(file)}`);
  }
  return lines.map((line) => `${line}\n`).join("");
}

async function runOurs(script: string): Promise<Pick<Run, "approval"> & ScriptResult> {
  host ??= start();
  const post = async (url: string, body: object) => {
    const reply = await host!.dispatchFetch(url, { method: "POST", body: JSON.stringify(body) });
    return reply.json();
  };
  const connection = String((connections += 1));
  const binding = { accountId: process.env.CLOUDFLARE_ACCOUNT_ID ?? "some-account-id" };
  const result = await post("http://host/", { script: setUp() + script, binding, connection });
  const { stdout, stderr, exitCode, submitted } = result as ScriptResult & HostState;
  if (submitted.length === 0) return { stdout, stderr, exitCode };
  const before = sent;
  sent = [];
  const actions = submitted.map(({ id }) => id);
  const applied = await post("http://host/approve", { connection, actions });
  const approval = { ...(applied as ApplyActionsResult), sent };
  sent = before;
  return { stdout, stderr, exitCode, approval };
}

/** Runs one script on the side under test, and records it for compare.ts. */
export async function runScript(script: string): Promise<Pick<Run, "approval"> & ScriptResult> {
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

/** Upstream's signature. Throws when the command fails, as `runMain` does. */
export async function runWrangler(
  command = "",
  env: Record<string, string | undefined> = {},
): Promise<void> {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const args = parse(command).filter((arg) => typeof arg === "string");
  const { stdout, stderr, exitCode, approval } = await runScript(["cf", ...args.map(quote)].join(" "));
  // An upstream test expects its change to be made by the time this returns.
  if (approval) {
    if (approval.failed) throw new Error(approval.failed.message);
    return;
  }
  if (stdout) console.log(stdout.replace(/\n$/, ""));
  if (exitCode !== 0) throw new Error(errorOf(stderr).message);
  if (stderr) console.error(stderr.replace(/\n$/, ""));
}
