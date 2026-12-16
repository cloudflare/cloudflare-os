// Per-user visit frecency: exponential half-life decay, cooldown coalescing, bounded eviction,
// and live filtering on UserDurableObject.recordVisit() / listFrequentVisits().

import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { MAX_FREQUENT_VISITS, type VisitTarget } from "@gadgets/workshop-shared/api";
import {
  FRECENCY_HALF_LIFE_MS, VISIT_COOLDOWN_MS, decayedVisitScore, parseVisitTargetKey,
  rankVisitScores, recordVisitScore, visitTargetKey,
} from "../src/frecency.js";
import { UserDurableObject } from "../src/user.js";
import { makeUserStorage, type VisitScoreEntry } from "../src/storage-schema/user-storage.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

const newUser = async () => {
  const id = crypto.randomUUID();
  const user = env.TEST_USER.getByName(id);
  await runInDurableObject(user, (_instance, ctx) =>
    makeUserStorage(ctx.storage).profile.put({ type: "user", id, name: "User" }));
  return user;
};

describe("frecency math", () => {
  it("round-trips workspace and output keys and rejects malformed ones", () => {
    const ws: VisitTarget = { kind: "workspace", workspaceId: "ws:1" };
    const out: VisitTarget = { kind: "output", workspaceId: "ws:1", workpieceId: 42 };
    expect(parseVisitTargetKey(visitTargetKey(ws))).toEqual(ws);
    expect(parseVisitTargetKey(visitTargetKey(out))).toEqual(out);
    expect(parseVisitTargetKey("__proto__")).toBeUndefined();
    expect(parseVisitTargetKey("w:")).toBeUndefined();
    expect(parseVisitTargetKey("o:ws:abc")).toBeUndefined();
    expect(parseVisitTargetKey("o:ws:-1")).toBeUndefined();
  });

  it("halves score after one half-life and coalesces visits within the cooldown", () => {
    const t0 = 1_000_000;
    const target: VisitTarget = { kind: "workspace", workspaceId: "ws-1" };
    const first = recordVisitScore({}, target, t0)!;
    expect(first[visitTargetKey(target)]).toEqual({ score: 1, updatedAt: t0 });

    // Inside cooldown: returns null so storage is not rewritten.
    expect(recordVisitScore(first, target, t0 + VISIT_COOLDOWN_MS - 1)).toBeNull();

    // After one half-life: prior score decayed to 0.5, new visit brings it to 1.5.
    const later = t0 + FRECENCY_HALF_LIFE_MS;
    const second = recordVisitScore(first, target, later)!;
    expect(second[visitTargetKey(target)].score).toBeCloseTo(1.5, 6);
    expect(decayedVisitScore(second[visitTargetKey(target)], later + FRECENCY_HALF_LIFE_MS)).toBeCloseTo(0.75, 6);
  });

  it("evicts the lowest decayed entry when exceeding maxEntries", () => {
    let entries: Record<string, VisitScoreEntry> = {};
    const t0 = 1_000_000;
    // ws-1 visited once early; ws-2 visited twice; ws-3 visited once later.
    entries = recordVisitScore(entries, { kind: "workspace", workspaceId: "ws-1" }, t0)!;
    entries = recordVisitScore(entries, { kind: "workspace", workspaceId: "ws-2" }, t0 + 10_000)!;
    entries = recordVisitScore(entries, { kind: "workspace", workspaceId: "ws-2" }, t0 + 20_000)!;
    entries = recordVisitScore(entries, { kind: "workspace", workspaceId: "ws-3" }, t0 + 30_000)!;
    // Adding ws-4 with maxEntries=3 should evict ws-1 (lowest decayed score).
    entries = recordVisitScore(entries, { kind: "workspace", workspaceId: "ws-4" }, t0 + 40_000, 3)!;

    expect(Object.keys(entries)).toHaveLength(3);
    expect(entries[visitTargetKey({ kind: "workspace", workspaceId: "ws-1" })]).toBeUndefined();
    const ranked = rankVisitScores(entries, t0 + 40_000, () => true);
    expect(ranked.map(v => v.workspaceId)).toEqual(["ws-2", "ws-4", "ws-3"]);
  });

  it("prunes dead entries before evicting any live entry at maxEntries", () => {
    const t0 = 1_000_000;
    const live = new Set(["ws-live", "ws-new"]);
    const entries: Record<string, VisitScoreEntry> = {
      [visitTargetKey({ kind: "workspace", workspaceId: "ws-dead-1" })]: { score: 50, updatedAt: t0 },
      [visitTargetKey({ kind: "workspace", workspaceId: "ws-dead-2" })]: { score: 40, updatedAt: t0 },
      [visitTargetKey({ kind: "workspace", workspaceId: "ws-live" })]: { score: 1, updatedAt: t0 },
    };

    const next = recordVisitScore(
      entries,
      { kind: "workspace", workspaceId: "ws-new" },
      t0 + 10_000,
      3,
      target => target.kind === "workspace" && live.has(target.workspaceId),
    )!;

    expect(Object.keys(next).toSorted()).toEqual(["w:ws-live", "w:ws-new"]);
  });
});

describe("UserDurableObject visit frecency", () => {
  it("records visits for live workspaces and outputs, ignoring unknown, provisional, and use-only targets", async () => {
    const user = await newUser();
    const now = new Date();
    await runInDurableObject(user, (_instance, ctx) => {
      const storage = makeUserStorage(ctx.storage);
      storage.gadgets.put({ id: "ws-owned", title: "Owned", created: now, lastActive: now });
      storage.gadgets.put({ id: "ws-provisional", title: "Draft", created: now });
      storage.gadgets.put({ id: "ws-use-only", title: "Shared App Host", role: "use", created: now, lastActive: now });
      storage.outputs.put({ workspaceId: "ws-owned", workpieceId: 7, title: "Budget", created: now });
      storage.outputs.put({ workspaceId: "ws-use-only", workpieceId: 9, title: "Shared App", created: now });
    });

    await user.recordVisit({ kind: "workspace", workspaceId: "ws-owned" });
    await user.recordVisit({ kind: "workspace", workspaceId: "ws-provisional" });
    await user.recordVisit({ kind: "workspace", workspaceId: "ws-use-only" });
    await user.recordVisit({ kind: "workspace", workspaceId: "ws-missing" });
    await user.recordVisit({ kind: "output", workspaceId: "ws-owned", workpieceId: 7 });
    await user.recordVisit({ kind: "output", workspaceId: "ws-use-only", workpieceId: 9 });
    await user.recordVisit({ kind: "output", workspaceId: "ws-owned", workpieceId: 999 });

    const visits = await user.listFrequentVisits();
    expect(visits.map(v => (v.kind === "workspace" ? `w:${v.workspaceId}` : `o:${v.workspaceId}:${v.workpieceId}`)).toSorted()).toEqual([
      "o:ws-owned:7",
      "o:ws-use-only:9",
      "w:ws-owned",
    ]);
  });

  it("omits deleted workspaces and outputs on read and clamps limit", async () => {
    const user = await newUser();
    const now = new Date();
    await runInDurableObject(user, (_instance, ctx) => {
      const storage = makeUserStorage(ctx.storage);
      storage.gadgets.put({ id: "ws-a", title: "A", created: now, lastActive: now });
      storage.gadgets.put({ id: "ws-b", title: "B", created: now, lastActive: now });
      storage.outputs.put({ workspaceId: "ws-a", workpieceId: 1, title: "App A", created: now });
    });

    await user.recordVisit({ kind: "workspace", workspaceId: "ws-a" });
    await user.recordVisit({ kind: "workspace", workspaceId: "ws-b" });
    await user.recordVisit({ kind: "output", workspaceId: "ws-a", workpieceId: 1 });

    // Remove ws-b and output ws-a:1; only ws-a should remain.
    await runInDurableObject(user, (_instance, ctx) => {
      const storage = makeUserStorage(ctx.storage);
      storage.gadgets.delete("ws-b");
      storage.outputs.delete("ws-a:1");
    });

    expect((await user.listFrequentVisits()).map(v => v.workspaceId)).toEqual(["ws-a"]);
    expect(await user.listFrequentVisits(0)).toEqual([]);
    expect((await user.listFrequentVisits(MAX_FREQUENT_VISITS + 50)).length).toBe(1);
  });

  it("prunes deleted targets before they can evict live scores at the 64-entry cap", async () => {
    const user = await newUser();
    const now = new Date();
    const nowMs = now.getTime();
    await runInDurableObject(user, (_instance, ctx) => {
      const storage = makeUserStorage(ctx.storage);
      storage.gadgets.put({ id: "ws-live", title: "Live", created: now, lastActive: now });
      storage.gadgets.put({ id: "ws-new", title: "New", created: now, lastActive: now });
      const scores: Record<string, VisitScoreEntry> = {
        "w:ws-live": { score: 1, updatedAt: nowMs - 1000 },
      };
      for (let i = 0; i < MAX_FREQUENT_VISITS - 1; i++) {
        scores[`w:ws-deleted-${i}`] = { score: 100, updatedAt: nowMs };
      }
      storage.visitScores.put(scores);
    });

    await user.recordVisit({ kind: "workspace", workspaceId: "ws-new" });

    const visits = await user.listFrequentVisits();
    expect(visits.map(v => v.workspaceId).toSorted()).toEqual(["ws-live", "ws-new"]);
  });
});
