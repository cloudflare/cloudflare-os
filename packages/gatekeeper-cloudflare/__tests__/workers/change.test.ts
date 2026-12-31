import { expect, test } from "vitest";
import { leads } from "../../src/workers/change";

const show = leads(["strategy", "versions"], (result) => result?.deployments);
const waiting = (id: number, version: string) => ({
  id: `waiting-for-approval-${id}`,
  queuedAt: "2026-12-27T12:00:00.000Z",
  input: { path: {}, query: {}, files: [], body: { strategy: "percentage", versions: [version], extra: 1 } },
});
/** The IDs a list shows with two changes waiting, laid over it oldest first as the gate does. */
function idsWith(query: Record<string, string>): string[] {
  const answer = { result: { deployments: [{ id: "d1" }] } };
  for (const change of [waiting(1, "v1"), waiting(2, "v2")]) {
    show(answer, change, { path: {}, query, files: [], body: undefined });
  }
  return answer.result.deployments.map(({ id }) => id);
}
const BOTH = ["waiting-for-approval-2", "waiting-for-approval-1", "d1"];

test.each([
  ["no range", {}, BOTH],
  ["the first page", { page: "1", per_page: "5" }, BOTH],
  ["a later page", { page: "2" }, ["d1"]],
  ["a range that ends before the change", { until: "2026-12-26T00:00:00Z" }, ["d1"]],
  ["a range that reaches the change", { until: "2026-12-28T00:00:00Z" }, BOTH],
  ["a range that starts after the change", { since: "2026-12-28T00:00:00Z" }, ["d1"]],
  ["a range that starts before the change", { since: "2026-12-26T00:00:00Z" }, BOTH],
  ["a range of only that moment", { since: "2026-12-27T12:00:00Z", until: "2026-12-27T12:00:00Z" }, BOTH],
])("a list asked for with %s shows the changes that belong in it", (_, query, ids) => {
  expect(idsWith(query)).toEqual(ids);
});

test("a change shows only the fields that the list has", () => {
  const answer = { result: { deployments: [] } };
  show(answer, waiting(1, "v1"), { path: {}, query: {}, files: [], body: undefined });
  expect(answer.result.deployments).toEqual([
    {
      id: "waiting-for-approval-1",
      created_on: "2026-12-27T12:00:00.000Z",
      source: "api",
      strategy: "percentage",
      versions: ["v1"],
    },
  ]);
});

test("a list that cannot show the change is an error, not a silent omission", () => {
  for (const body of [{}, { result: null }, { result: { deployments: {} } }]) {
    expect(() => show(body, waiting(1, "v1"), { path: {}, query: {}, files: [], body: undefined })).toThrow("no list");
  }
});
