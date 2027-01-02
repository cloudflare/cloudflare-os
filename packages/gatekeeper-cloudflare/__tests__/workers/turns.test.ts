import { expect, test } from "vitest";
import { takeTurns } from "../../src/workers/turns";

test("scripts past the limit wait, start in order, and go on after one that fails", async () => {
  const inTurn = takeTurns(2);
  const started: number[] = [];
  const running = Array.from({ length: 5 }, () => Promise.withResolvers<number>());
  const results = running.map((one, i) =>
    inTurn(() => {
      started.push(i);
      return one.promise;
    }),
  );
  const settled = Promise.allSettled(results);
  expect(started).toEqual([0, 1]);

  running[1]!.reject(new Error("failed"));
  await expect(results[1]).rejects.toThrow("failed");
  await expect.poll(() => started).toEqual([0, 1, 2]);

  running[0]!.resolve(0);
  running[2]!.resolve(2);
  await expect.poll(() => started).toEqual([0, 1, 2, 3, 4]);

  running[3]!.resolve(3);
  running[4]!.resolve(4);
  expect((await settled).map(({ status }) => status)).toEqual([
    "fulfilled", "rejected", "fulfilled", "fulfilled", "fulfilled",
  ]);
  // Everyone's turn was given back.
  await Promise.all([inTurn(async () => started.push(5)), inTurn(async () => started.push(6))]);
  expect(started).toEqual([0, 1, 2, 3, 4, 5, 6]);
});
