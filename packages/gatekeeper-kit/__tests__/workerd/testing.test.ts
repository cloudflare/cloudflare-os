import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { CredentialCoordinator, scopeAuthority } from "../../src/credentials";
import { failure, outcome, RecordingQueue, seedCredentials, unwrap } from "../../src/testing";
import { fakeKv } from "../fake-kv";

it("seeds credentials that a coordinator serves as a connect flow's", async () => {
  const kv = fakeKv();
  seedCredentials(kv, { accessToken: "token", scopes: ["read"] });

  const coordinator = new CredentialCoordinator<{ accessToken: string; scopes: string[] }>(kv);
  const { creds, identity, generation } = await coordinator.snapshot(async current => current);
  expect(creds).toEqual({ accessToken: "token", scopes: ["read"] });
  // The fences a connected account's reads are adjudicated against.
  expect(identity).toBe(coordinator.identity());
  expect(identity).not.toBe("");
  expect(generation).toBe(coordinator.connectionGeneration());

  // Also initializes a fresh partition for scoped coordinators, and reseeding rotates both.
  const scoped = new CredentialCoordinator<{ accessToken: string; scopes: string[] }>(kv, {
    authority: c => scopeAuthority(c.scopes),
  });
  const scopedBefore = await scoped.snapshot(async current => current);
  expect(scopedBefore.generation).not.toBe(generation);

  // A connect, not a write of the record: seeding again is a new connection.
  seedCredentials(kv, { accessToken: "second", scopes: ["read"] });
  expect(coordinator.connectionGeneration()).not.toBe(generation);
  const scopedAfter = await scoped.snapshot(async current => current);
  expect(scopedAfter.generation).not.toBe(scopedBefore.generation);
});

it("carries a call's result, or its failure's message, as plain data", async () => {
  const done = await outcome(async () => 1);
  const failed = await outcome(async () => { throw new Error("refused"); });
  expect([done, failed]).toEqual([{ ok: 1 }, { error: "refused" }]);
  expect([unwrap(done), failure(failed)]).toEqual([1, "refused"]);
  expect(() => unwrap(failed)).toThrow("refused");
  expect(() => failure(done)).toThrow("Expected a failure, got 1");
});

it("records each observation its queue authorizes, and none it is told to refuse", async () => {
  const queue = new RecordingQueue();
  const read = { title: "Read an item", description: "Read item 1.", subresources: [] };
  await queue.authorizeObservation(read);
  queue.refuseObservations = true;
  expect(failure(await outcome(() => queue.authorizeObservation(read)))).toMatch(/refused this observation/);
  expect(queue.observations).toEqual([read]);
  await queue.submitAction(1, {
    title: "Rename", description: "Rename item.", autoApprovable: true, implementsRevert: false,
  });
  expect(await queue.holdsAction(1)).toBe(true);
  expect(await queue.holdsAction(2)).toBe(false);
});

it("lets a facet mint stubs to itself with ctx.restore() that restore it after an abort, as first made", async () => {
  const host = env.TEST_HOST.getByName("restore");
  unwrap(await host.run("facet-1", { label: "first" }, [["holds", 1]]));
  // Looked up again with other props, the facet is still the one first made, live and restored.
  expect(await host.echoAfterAbort("facet-1", "a", { label: "second" })).toBe("echo:a:cold:first");
  // Two first uses at once: the first is still the one kept.
  expect(await host.echoAfterRacingFirstUse("facet-2")).toBe("echo:r:cold:a");
});

it("tracks pending action transitions through GatekeeperTestHost and a facet while keeping submission history", async () => {
  const host = env.TEST_HOST.getByName("transitions");
  const facet = "facet-1";
  const holds = async (ids: number[]) => Promise.all(
    ids.map(async id => unwrap(await host.run(facet, {}, [["holds", id]]))),
  );
  const takeCalls = async () => unwrap(await host.run(facet, {}, [["takeCalls"]]));

  // Submit 1..6 and verify all are held.
  for (const id of [1, 2, 3, 4, 5, 6]) {
    unwrap(await host.run(facet, {}, [["submit", id]]));
  }
  expect(await holds([1, 2, 3, 4, 5, 6])).toEqual([true, true, true, true, true, true]);

  // Staging leaves actions held.
  unwrap(await host.stageActions(facet, {}, [1, 2], { branch: "b1" }));
  expect(await holds([1, 2])).toEqual([true, true]);
  expect(await takeCalls()).toEqual([["stage", { branch: "b1" }, [1, 2]]]);

  // Throwing applyActions leaves held state unchanged.
  unwrap(await host.run(facet, {}, [["scriptApply", { kind: "throw", message: "rpc lost" }]]));
  expect(failure(await host.applyActions(facet, {}, [1, 2]))).toBe("rpc lost");
  expect(await holds([1, 2])).toEqual([true, true]);

  // Partial apply with a reached-but-omitted action (2), failure at 3, and unvisited tail (4):
  // 1 (applied) and 2 (omitted before failed.action) stop being held; 3 (failed) and 4 (tail) stay held.
  unwrap(await host.run(facet, {}, [["scriptApply", {
    kind: "result",
    result: { applied: [1], failed: { action: 3, message: "timeout", retryable: false, outcomeUnknown: true } },
  }]]));
  unwrap(await host.applyActions(facet, {}, [1, 2, 3, 4]));
  expect(await holds([1, 2, 3, 4, 5, 6])).toEqual([false, false, true, true, true, true]);

  // No-failure partial apply: 3 omitted before 4 (applied) clears 3 & 4, while omitted tail 5 stays held.
  unwrap(await host.run(facet, {}, [["scriptApply", { kind: "result", result: { applied: [4] } }]]));
  unwrap(await host.applyActions(facet, {}, [3, 4, 5]));
  expect(await holds([1, 2, 3, 4, 5, 6])).toEqual([false, false, false, false, true, true]);

  // Unrequested IDs in `applied` are ignored, and duplicate requested IDs failing keep the ID held.
  unwrap(await host.run(facet, {}, [["scriptApply", {
    kind: "result",
    result: { applied: [6], failed: { action: 5, message: "still failed", retryable: true } },
  }]]));
  unwrap(await host.applyActions(facet, {}, [5, 5]));
  expect(await holds([5, 6])).toEqual([true, true]);
  // The facet receives each requested ID once, on the default branch-less view.
  expect(await takeCalls()).toEqual([
    ["apply", { branch: null }, [1, 2]],
    ["apply", { branch: null }, [1, 2, 3, 4]],
    ["apply", { branch: null }, [3, 4, 5]],
    ["apply", { branch: null }, [5]],
  ]);

  // Unknown failed.action with no applied IDs leaves requested actions held.
  unwrap(await host.run(facet, {}, [["scriptApply", {
    kind: "result",
    result: { applied: [], failed: { action: 999, message: "unknown", retryable: false } },
  }]]));
  unwrap(await host.applyActions(facet, {}, [5]));
  expect(await holds([5, 6])).toEqual([true, true]);

  // Empty no-failure apply reaches the end of the requested list: clears 5, leaves unrequested 6 held.
  unwrap(await host.run(facet, {}, [["scriptApply", { kind: "result", result: { applied: [] } }]]));
  unwrap(await host.applyActions(facet, {}, [5]));
  expect(await holds([5, 6])).toEqual([false, true]);

  // Submit 7, 8, 9 to exercise rejectAction transitions.
  for (const id of [7, 8, 9]) unwrap(await host.run(facet, {}, [["submit", id]]));

  // Throwing rejectAction leaves held state unchanged.
  unwrap(await host.run(facet, {}, [["scriptReject", { kind: "throw", message: "reject failed" }]]));
  expect(failure(await host.rejectAction(facet, {}, 6))).toBe("reject failed");
  expect(await holds([6, 7, 8, 9])).toEqual([true, true, true, true]);

  // Reject returning void clears the requested action only.
  unwrap(await host.run(facet, {}, [["scriptReject", { kind: "result", result: undefined }]]));
  unwrap(await host.rejectAction(facet, {}, 6));
  expect(await holds([6, 7, 8, 9])).toEqual([false, true, true, true]);

  // Reject returning dependents clears the requested action and every reported dependent, leaving 9 held.
  unwrap(await host.run(facet, {}, [["scriptReject", { kind: "result", result: { rejected: [8] } }]]));
  expect(unwrap(await host.rejectAction(facet, {}, 7))).toEqual({ rejected: [8] });
  expect(await holds([7, 8, 9])).toEqual([false, false, true]);

  // Reject returning restart-only clears only the requested action and returns { restart: true }.
  unwrap(await host.run(facet, {}, [["scriptReject", { kind: "result", result: { restart: true } }]]));
  expect(unwrap(await host.rejectAction(facet, {}, 9))).toEqual({ restart: true });
  expect(await holds([9])).toEqual([false]);

  // Append-only submission log retains every submitted action.
  const log = await host.queueLog(facet);
  expect(log.submitted.map(entry => entry.actionId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

it("refuses and disposes capability-bearing final results in GatekeeperTestHost.run()", async () => {
  const host = env.TEST_HOST.getByName("plain-data-only");
  const facet = "facet-plain";
  const openCursors = async () => unwrap(await host.run(facet, {}, [["openCursors"]]));

  // Walking through a cursor stub to a plain-data step succeeds and disposes the cursor.
  expect(unwrap(await host.run(facet, {}, [["list"], ["nextPage"]]))).toEqual({ items: ["a", "b"] });
  await expect.poll(openCursors).toBe(0);

  // Ending on a bare capability fails and disposes it rather than leaking it in Outcome.ok.
  expect(failure(await host.run(facet, {}, [["list"]]))).toMatch(/plain data/i);
  await expect.poll(openCursors).toBe(0);

  // Ending on a plain object containing a capability also fails and disposes the nested stub.
  expect(failure(await host.run(facet, {}, [["listWrapped"]]))).toMatch(/plain data/i);
  await expect.poll(openCursors).toBe(0);
});
