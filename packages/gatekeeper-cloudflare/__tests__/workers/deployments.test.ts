import { expect, test } from "vitest";
import { liveState } from "../../src/workers/deployments";

const WORKERS = "/accounts/a/workers";
const API_WORKER = { id: "w1", name: "api" };
const LIVE = { id: "d1", versions: [{ version_id: "v1", percentage: 100 }] };

/** The state of a deployment when Cloudflare answers with these. */
const read = (worker: unknown, deployments: unknown) =>
  liveState(
    async (path) => ({ result: path.endsWith("/workers/workers/api") ? worker : { deployments } }),
    { account_id: "a", script_name: "api" },
  );

test("a deployment depends on the Worker's permanent ID and what is live", async () => {
  expect(await read(API_WORKER, [LIVE, { id: "d0" }])).toEqual({
    worker: API_WORKER,
    deployment: "d1",
    live: LIVE.versions,
  });
  expect(await read(API_WORKER, [])).toEqual({ worker: API_WORKER, deployment: "none", live: [] });
});

test("a request that names the Worker by ID finds its deployments under its name", async () => {
  const asked: string[] = [];
  const state = await liveState(
    async (path) => {
      asked.push(path.replace(WORKERS, ""));
      return { result: asked.length === 1 ? { id: "w1", name: "my api" } : { deployments: [LIVE] } };
    },
    { account_id: "a", worker_id: "w1" },
  );
  expect(state).toMatchObject({ worker: { id: "w1", name: "my api" }, deployment: "d1" });
  expect(asked).toEqual(["/workers/w1", "/scripts/my%20api/deployments"]);
});

test.each([
  ["a Worker without an ID", { name: "api" }, [LIVE]],
  ["a Worker without a name", { id: "w1" }, [LIVE]],
  ["a deployment without an ID", API_WORKER, [{ versions: [] }]],
  ["no list", API_WORKER, undefined],
])("%s is an error, not a state", async (_, worker, deployments) => {
  await expect(read(worker, deployments)).rejects.toThrow();
});

test("a name that is another Worker's ID is no Worker of that name", async () => {
  expect(await read({ id: "api", name: "web" }, [LIVE])).toEqual({ deployment: "none", live: [] });
});
