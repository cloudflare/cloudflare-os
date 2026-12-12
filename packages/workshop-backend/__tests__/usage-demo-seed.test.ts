import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { UserDirectoryDurableObject } from "../src/user-directory.js";
import { seedUsageDemo } from "../src/usage-demo-seed.js";
import { UsageStore } from "../src/usage-store.js";
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER_DIRECTORY: DurableObjectNamespace<UserDirectoryDurableObject>;
  }
}

// Dev only, with usage-demo-seed.ts.
// Seeds a fresh directory and reads back what the Usage pages show of it.
function seededReads(now: number) {
  const stub = env.TEST_USER_DIRECTORY.getByName(`seed-${crypto.randomUUID()}`);
  return runInDurableObject(stub, (instance, state) => {
    let store = new UsageStore(state.storage.sql);
    seedUsageDemo({
      syncUser: (record, rev, activity) => instance.syncUser(record, rev, activity),
      syncWorkspace: (entry, rev) => instance.syncWorkspace(entry, rev),
      store, sql: state.storage.sql,
    }, now);
    // `updatedAt` is when it was read, the one figure that should differ.
    let { updatedAt: _, ...overview } = store.overview(90, now);
    return JSON.stringify([overview,
      store.people({ days: 90, sort: "spend", query: "", offset: 0, limit: 200 }, now),
      store.blueprints(90, now)]);
  });
}

describe("seedUsageDemo", () => {
  it("writes the same history every time, whenever on the day it runs", async () => {
    const day = Date.UTC(2026, 11, 12);
    expect(await seededReads(day + 3_600_000)).toBe(await seededReads(day + 20 * 3_600_000));
  });

  it("writes a plausible quarter of usage", async () => {
    const stub = env.TEST_USER_DIRECTORY.getByName(`seed-${crypto.randomUUID()}`);
    const now = Date.UTC(2026, 11, 12, 12);
    let result = await runInDurableObject(stub, (instance, state) => {
      let store = new UsageStore(state.storage.sql);
      seedUsageDemo({
        syncUser: (record, rev, activity) => instance.syncUser(record, rev, activity),
        syncWorkspace: (entry, rev) => instance.syncWorkspace(entry, rev),
        store, sql: state.storage.sql,
      }, now);
      return {
        overview: store.overview(30, now),
        people: store.people({ days: 30, sort: "spend", query: "", offset: 0, limit: 50 }, now),
        blueprints: store.blueprints(30, now),
      };
    });
    let { overview, people } = result;
    expect(overview.people.total).toBe(40);
    expect(overview.trackingSince).toBe("2026-09-14");
    expect(overview.people.active.value).toBeLessThan(40);
    expect(overview.people.builders.value).toBeLessThan(overview.people.active.value);
    expect(overview.spend.total.value).toBeGreaterThan(overview.spend.total.previous);
    expect(overview.spend.byModel.length).toBe(8);
    expect(overview.blueprints.instantiations.value).toBeGreaterThan(0);
    // A few heavy spenders, and people who spent cents.
    expect(people.people[0].spend).toBeGreaterThan(50);
    expect(people.people.at(-1)!.spend).toBeLessThan(1);
    expect(result.blueprints.length).toBeGreaterThan(8);
    // Nobody spends noticeably without turns of their own, and spend always has a workspace.
    for (let person of people.people) {
      if (person.spend > 0) expect(person.workspaces, person.id).toBeGreaterThan(0);
      if (person.turns === 0) expect(person.spend, person.id).toBeLessThan(1);
    }
  });
});
