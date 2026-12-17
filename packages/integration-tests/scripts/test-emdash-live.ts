// Keep the CMS and its dependencies out of the workspace. Only the opt-in live test installs them.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { pnpmCommand } from "@gadgets/scripts/pnpm-command";

async function run(cwd: string, args: string[], env = process.env) {
  const [command, argv] = pnpmCommand(args);
  const child = spawn(command, argv, { cwd, env, stdio: "inherit" });
  const [status] = await once(child, "exit");
  if (status !== 0) throw new Error("pnpm " + args.join(" ") + " failed");
}

const tests = process.cwd();
const root = mkdtempSync(join(tmpdir(), "workshop-emdash-"));
const site = join(root, "site");
const instance = join(root, "instance.json");
try {
  mkdirSync(join(site, "src/pages"), { recursive: true });
  mkdirSync(join(site, ".emdash"));
  const manifest = join(site, "package.json");
  writeFileSync(manifest, JSON.stringify({
    private: true, type: "module",
    dependencies: {
      emdash: "1.7.1", astro: "7.5.0", "@astrojs/node": "11.2.0", "@astrojs/react": "7.1.10",
      react: "19.2.4", "react-dom": "19.2.4",
    },
  }));
  writeFileSync(join(site, ".emdash/seed.json"), JSON.stringify({
    version: "1", collections: [{
      slug: "posts", label: "Posts", labelSingular: "Post", supports: ["drafts", "revisions"],
      fields: [{ slug: "title", type: "string", label: "Title", required: true }],
    }],
  }));
  writeFileSync(join(site, "src/pages/index.astro"), "<p>Workshop test site</p>");
  writeFileSync(join(site, "astro.config.mjs"), `
    import node from "@astrojs/node";
    import react from "@astrojs/react";
    import emdash, { local } from "emdash/astro";
    import { sqlite } from "emdash/db";
    export default {
      output: "server", adapter: node({ mode: "standalone" }),
      integrations: [react(), emdash({
        database: sqlite({ url: "file:./test.db" }),
        storage: local({ directory: "./uploads", baseUrl: "/_emdash/api/media/file" }),
      })],
    };
  `);
  await run(site, ["install", "--ignore-scripts", "--reporter=append-only"]);
  process.chdir(site);
  const testEnv = { ...process.env, EMDASH_TEST_INSTANCE: instance };
  process.env.ASTRO_TELEMETRY_DISABLED = "1";
  const { dev } = await import(pathToFileURL(createRequire(manifest).resolve("astro")).href);
  const start = () => dev({ server: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
  let server = await start();
  // A Vite restart during startup can leave Astro with a null address.
  // Retry only that startup failure, before making the first site request.
  if (!server.address) {
    await server.stop();
    server = await start();
  }
  try {
    if (!server.address) throw new Error("Astro did not return a listening address after restart");
    const port = server.address.port;
    // EmDash's development fixture creates the first user and a PAT in this empty database.
    const setup = await fetch("http://127.0.0.1:" + port + "/_emdash/api/setup/dev-bypass?token=1", {
      redirect: "error", signal: AbortSignal.timeout(60_000),
    });
    if (!setup.ok) throw new Error("EmDash local setup returned " + setup.status);
    const { data } = await setup.json() as { data: { token?: string } };
    if (!data.token) throw new Error("EmDash local setup did not issue a test token");
    writeFileSync(instance, JSON.stringify({ port, token: data.token }), { mode: 0o600 });
    await run(tests, ["exec", "vitest", "run", "__tests__/emdash-live.test.ts"], testEnv);
  } finally {
    await server.stop();
  }
} finally {
  process.chdir(tests);
  rmSync(root, { recursive: true, force: true });
}

// After a Vite restart, a listener from the old server can outlive stop().
// Give it time to close normally. This standalone process owns the site and
// reaches this point only after Vitest, server shutdown and cleanup succeed.
setTimeout(() => process.exit(process.exitCode ?? 0), 2_000).unref();
