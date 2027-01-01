// What is left from before: changes an earlier build saved.

import { describe, expect, test } from "vitest";
import "./workerd-streams";
import { deploy, upload, world, WORKERS } from "./gate-setup";

describe.each([
  ["upload", upload("index.js"), "workers/w1/versions"],
  ["deploy", deploy(), "scripts/api/deployments"],
])("a waiting %s saved by an earlier build", (kind, request, path) => {
  const saved = () => {
    const w = world();
    const payload = {
      title: "Old",
      url: `${WORKERS}/${path}`,
      body: "{}",
      asked: "{}",
      queuedAt: "2026-12-27T12:00:00.000Z",
      state: { facts: { Worker: "w1" }, live: [{ version_id: "v0", percentage: 100 }] },
    };
    w.storage.kv.put("http-gate:action:1", {
      state: "pending",
      action: { kind, payload },
      fence: { generation: "one", origin: WORKERS, autoApprovable: false },
      view: { branch: "chat" },
      v: 2,
    });
    w.storage.kv.put("http-gate:nextActionId", 2);
    return w;
  };

  test("is never sent, and can be denied", async () => {
    const w = saved();
    const { gate, approve } = w.start();
    expect(await approve(1)).toEqual({ applied: [] });
    await gate.rejectAction(1);
    expect(w.changes()).toBe(0);
  });

  test("never lends its approval to a new one", async () => {
    const w = saved();
    const { ask, approve } = w.start();
    expect(await ask(request)).toContain("as action 2");
    expect(await approve(1)).toEqual({ applied: [] });
    expect(w.changes()).toBe(0);
    expect(await approve(2)).toEqual({ applied: [2] });
    expect(w.changes()).toBe(1);
  });
});

test.each([
  ["a Worker without an ID", { name: "api" }, undefined],
  ["a deployment without an ID", { id: "w1", name: "api" }, [{ versions: [] }]],
  ["no list of deployments", { id: "w1", name: "api" }, null],
])("nothing is queued when Cloudflare answers with %s", async (_, worker, deployments) => {
  const w = world();
  w.respond = () => {
    const { path } = w.asked.at(-1)!;
    if (/^\/workers\/(api|w1)$/.test(path)) return Response.json({ success: true, result: worker });
    return deployments !== undefined && path.endsWith("/deployments")
      ? Response.json({ success: true, result: { deployments } })
      : undefined;
  };
  expect(await w.start().ask(deploy())).toContain("Not sent");
  expect(w.queue.submitted).toHaveLength(0);
});

test("an upload is not queued with a live setting that Cloudflare would not take back", async () => {
  const w = world();
  w.respond = () => {
    const { path } = w.asked.at(-1)!;
    const result = { id: "v0", number: 1, bindings: [], usage_model: "retired" };
    return path.includes("/versions/v0") ? Response.json({ success: true, result }) : undefined;
  };
  expect(await w.start().ask(upload("index.js"))).toContain("/usage_model");
  expect(w.queue.submitted).toEqual([]);
});
