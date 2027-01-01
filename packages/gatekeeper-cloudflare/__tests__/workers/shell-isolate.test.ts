/// <reference types="node" />
import { gzipSync } from "node:zlib";
import { expect, test } from "vitest";
import { bundleIsolate } from "../../scripts/bundle-isolate.ts";
import {
  ACCOUNT,
  API,
  cloudflare,
  mf,
  ROLLBACK, UPLOAD,
  run,
} from "./shell-setup";

test("requests made side by side reach the gate one at a time", async () => {
  const urls = [1, 2, 3, 4].map((page) => `'${API}/workers/scripts/api/deployments?page=${page}'`);
  const reads = `printf '%s\\n' ${urls.join(" ")} | xargs -P 4 -n 1 curl -s`;
  const { gateCalls, atOnce, exitCode } = await run(reads);
  expect({ gateCalls, atOnce, exitCode }).toEqual({ gateCalls: 4, atOnce: 1, exitCode: 0 });
});

test("the bundle stays below the size limit, and every command finds what it imports", async () => {
  const modules = await bundleIsolate();
  // A Worker may be 10 MB compressed, and the gatekeeper around it needs room too.
  expect(gzipSync(JSON.stringify(modules)).length).toBeLessThan(4_000_000);
  const { commands } = JSON.parse(modules["_meta/commands.json"]!) as {
    commands: { fullPath: string[] }[];
  };
  const products = [...new Set(commands.map(({ fullPath }) => fullPath[0]))];
  expect(products.length).toBeGreaterThan(100);
  const loads = products.map((name) => `cf ${name} --help >/dev/null || echo "${name}"`);
  expect(await run(loads.join("\n"))).toMatchObject({ stdout: "", stderr: "" });
}, 120_000);

test("code in the isolate has no network, and the gate checks what it is handed", async () => {
  const code = `
    import { connect } from "cloudflare:sockets";
    import { WorkerEntrypoint } from "cloudflare:workers";
    const outcome = (attempt) => attempt().then(() => "open", () => "blocked");
    export default class extends WorkerEntrypoint {
      async run(_, gate) {
        const socket = await outcome(async () => connect("example.com:80").opened);
        const direct = await outcome(() => fetch("https://example.com/"));
        const { status } = await gate.send(new Request("https://example.com/"));
        return { stdout: [socket, direct, status].join(" "), stderr: "", exitCode: 0 };
      }
    }`;
  expect((await run("", { code })).stdout).toBe("blocked blocked 422");
  expect(cloudflare.sent).toEqual([]);
});

/** Code that runs in place of the shell, as if a script had broken out of it. */
const hostile = (body: string) => `
  import { WorkerEntrypoint } from "cloudflare:workers";
  export default class extends WorkerEntrypoint {
    async run(_, gate) {
      const send = async (path, init) => {
        const response = await gate.send(new Request("${API}" + path, init), "cf");
        return response.status + " " + (await response.text());
      };
      const stdout = await (async () => { ${body} })().catch((error) => error.message);
      return { stdout: String(stdout), stderr: "", exitCode: 0 };
    }
  }`;

test("a job left behind can no longer read or queue anything", async () => {
  const change = JSON.stringify({
    strategy: "percentage",
    versions: [{ version_id: "v1", percentage: 100 }],
  });
  const late = await run("", {
    lingerMs: 1_000,
    code: hostile(`
      // The gate it was handed is closed when it returns, so it keeps a copy.
      gate = gate.dup();
      this.ctx.waitUntil(new Promise((done) => setTimeout(done, 300)).then(() =>
        send("/workers/scripts/api/deployments", { method: "POST", body: ${JSON.stringify(change)} })));
      return "left";`),
  });
  expect(late).toMatchObject({ stdout: "left", gateCalls: 0, submitted: [] });
  await new Promise((done) => setTimeout(done, 800));
  expect(cloudflare.sent).toEqual([]);
});

test("a read that outlasts its script is not recorded", async () => {
  const listed = (wait: string) => run("", { code: hostile(`
    const list = send("/workers/scripts").catch(() => {});
    await ${wait};
    return "ended";`) });
  expect((await listed("list")).observations).toHaveLength(1);
  cloudflare.answerMs = 1_000;
  const late = await listed("new Promise((done) => setTimeout(done, 200))");
  expect(late).toMatchObject({ stdout: "ended", gateCalls: 1, observations: [] });
  expect(cloudflare.sent).toHaveLength(2);
});

test("only a real request reaches the gate", async () => {
  const code = hostile(`
    const answer = await gate.send({ method: "GET", url: "${API}/workers/scripts", headers: new Headers(),
      body: null, arrayBuffer: () => new ArrayBuffer(0) });
    return answer.status;`);
  expect(await run("", { code })).toMatchObject({
    stdout: "Not sent: this is not a request.",
    gateCalls: 0,
  });
});

test("a request that fails does not hold up the ones behind it", async () => {
  const code = hostile(`
    const failed = gate.send({ url: "nonsense" }).catch(() => {});
    const answer = await gate.send(new Request("${API}/workers/scripts/api/deployments"));
    await failed;
    return String(answer.status);`);
  expect(await run("", { code })).toMatchObject({ stdout: "200", gateCalls: 1 });
});

test.each([
  ["curl --max-time", (send: string) => send.replace("curl", "curl --max-time 0.3")],
  ["timeout", (send: string) => `timeout 0.3 ${send}`],
])("a change its command gave up on is not queued, with %s", async (_, limited) => {
  const body = JSON.stringify({ strategy: "percentage", versions: [{ version_id: "v1", percentage: 100 }] });
  const send = `curl -s ${API}/workers/scripts/api/deployments -d '${body}'`;
  cloudflare.answerMs = 600;
  // Goes on for long enough that the change would be queued.
  const gaveUp = await run(`${limited(send)}; echo "exit $?"; sleep 3`);
  expect(gaveUp.stdout).toMatch(/^exit (28|124)\n$/);
  expect(gaveUp.submitted).toEqual([]);
  // The next command has its own time.
  const next = await run(`${limited(send)}; ${send}`);
  expect(next.submitted).toHaveLength(1);
}, 20_000);

test.each([
  ["a deployment", ROLLBACK],
  ["an upload", UPLOAD.replace("cf workers versions", "timeout 0.3 cf workers versions")],
])("%s that its command gave up on is not queued", async (_, script) => {
  cloudflare.answerMs = 600;
  const gaveUp = await run(`${script.replace(/^cf/, "timeout 0.3 cf")}; echo "exit $?"; sleep 3`);
  expect(gaveUp.stdout).toContain("exit 124");
  expect(gaveUp.submitted).toEqual([]);
}, 20_000);

test("each request says when its command runs out of time", async () => {
  const start = Date.now();
  const list = `${API}/workers/scripts/api/deployments`;
  const { deadlines } = await run(`curl -s ${list}; curl -s --max-time 5 ${list}; cf workers list`, { timeoutMs: 30_000 });
  const left = deadlines.map((deadline) => Math.round((deadline! - start) / 10_000));
  expect(left.slice(0, 2)).toEqual([3, 1]);
  expect(new Set(left.slice(2))).toEqual(new Set([3]));
}, 20_000);

test("a change is not queued after its deadline, when the gate is never told", async () => {
  cloudflare.answerMs = 600;
  const body = JSON.stringify({ strategy: "percentage", versions: [{ version_id: "v1", percentage: 100 }] });
  const code = hostile(`
    const answer = await gate.send(new Request("${API}/workers/scripts/api/deployments", {
      method: "POST", headers: { "content-type": "application/json" }, body: ${JSON.stringify(body)},
    }), "cf", 1, Date.now() + 300);
    return await answer.text();`);
  const late = await run("", { code });
  expect(late.stdout).toContain("this session has ended");
  expect(late.submitted).toEqual([]);
}, 20_000);

test("a script that never ends is stopped", async () => {
  const slept = await run("echo before; sleep 100000; echo after", { timeoutMs: 500 });
  expect(slept.stdout).not.toContain("after");
  expect(slept.exitCode).not.toBe(0);
  // Code that ignores the shell's own limit is cut off from outside.
  const code = hostile("await new Promise((done) => setTimeout(done, 60_000));");
  const response = await mf.dispatchFetch("http://host/", {
    method: "POST",
    body: JSON.stringify({ script: "", binding: { accountId: ACCOUNT }, code, timeoutMs: 100 }),
  });
  expect(response.status).toBe(500);
  expect(await response.text()).toContain("stopped after 0.1 seconds");
}, 20_000);

test("a script that prints too much fails with a reason", async () => {
  const result = await run("for i in 1 2 3 4; do printf '%010000000d' 1; done");
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("output size exceeded");
});

const FULL = "ENOSPC: a script's files can hold at most 64 MB in total";
// A script can print 15 MB in all, also into files, so the rest is copied.
const SIXTY_MB = "cd /tmp; printf '%10000000s' > big; for i in 1 2 3 4 5; do cp big $i; done";

test.each([
  ["in /tmp", "cp big 6"],
  ["outside it", "mkdir /else; rm 1 2 3 4 5; for i in 1 2 3 4 5 6; do cp big /else/$i; done"],
  ["that cf writes", "printf '%3554000s' > a; cp a b; cf complete bash --install"],
])("files %s count towards the 64 MB limit", async (_, last) => {
  const { exitCode, stdout, stderr } = await run(`${SIXTY_MB}; ${last}`);
  expect(stdout + stderr).toContain(FULL);
  expect(exitCode).not.toBe(0);
});

test("a redirection past the limit ends the script, and says why", async () => {
  const last = "printf '%2500000s' > a; cp a b; printf '%2200000s' >> a";
  await expect(run(`${SIXTY_MB}; ${last}`)).rejects.toThrow(FULL);
});

test("files that were removed or replaced do not count", async () => {
  const script = `${SIXTY_MB}; mkdir /else; rm 1 2
    for i in 1 2 3 4; do cp big same && cp big /else/same; done; rm same /else/same
    for i in a b c; do cp big $i && rm $i; done
    for i in a b c; do cp big /else/$i && rm /else/$i; done; echo done`;
  expect(await run(script)).toMatchObject({ exitCode: 0, stdout: "done\n", stderr: "" });
});

test("a file can be copied or moved over another, but not itself", async () => {
  const script = "cd /tmp; echo a > a; echo b > b; ln -s a link; mkdir /else; cp a /else/a; cp a b";
  const { stdout, stderr } = await run(`${script}; cat b; mv b a; cat a; cp /else/a a; cp a link`);
  expect({ stdout, stderr }).toEqual({
    stdout: "a\na\n",
    stderr: "cp: 'a' and '/tmp/link' are the same file\n",
  });
});

test("a script can make only so many requests", async () => {
  const code = hostile(`
    const get = () => send("/workers/scripts/api/deployments");
    for (let i = 0; i < 300; i++) await get();
    return get();`);
  expect(await run("", { code })).toMatchObject({
    stdout: "Not sent: a script can make at most 300 requests.",
    gateCalls: 300,
  });
});

test("a body is read only up to the limit", async () => {
  const code = hostile(`
    let pulled = 0;
    const body = new ReadableStream({
      pull(c) { pulled++ < 100 ? c.enqueue(new Uint8Array(1e6)) : c.close(); },
    });
    const headers = { "content-type": "multipart/form-data; boundary=b" };
    const answer = await send("/workers/scripts/api/versions", { method: "POST", headers, body });
    return answer.slice(0, 3) + (pulled < 50 ? " stopped early" : " read " + pulled);`);
  expect((await run("", { code })).stdout).toBe("413 stopped early");
});

test("a body nested too deeply to check is refused", async () => {
  const code = hostile(`
    let filter = { kind: "filter", key: "a", operation: "eq", type: "string", value: "x" };
    for (let i = 0; i < 20000; i++) filter = { kind: "group", filterCombination: "or", filters: [filter] };
    return send("/workers/observability/telemetry/query", { method: "POST", body: JSON.stringify({
      queryId: "q", dry: true, view: "events", timeframe: { from: 1798416195000, to: 1798419795000 },
      parameters: { filters: [filter] } }) });`);
  expect((await run("", { code, worker: "api" })).stdout).toMatch(/^422.*nested more than 32 levels deep/);
  expect(cloudflare.sent).toEqual([]);
});

test("scripts and background jobs running together keep their own output", async () => {
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, n) =>
      run(`cf workers deployments list --worker api > a & cf --version > b & wait
        echo ${n} $(jq -r '.deployments[0].id' a) $(cat b)`),
    ),
  );
  results.forEach((r, n) => expect(r.stdout).toMatch(new RegExp(`^${n} d2 .*\\d+\\.\\d+\\.\\d+`)));
});
