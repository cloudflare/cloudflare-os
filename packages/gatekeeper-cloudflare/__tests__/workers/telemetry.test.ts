import { expect, test } from "vitest";
import { prepareNames, prepareQuery } from "../../src/workers/telemetry";

const TIMEFRAME = { from: 1798416195000, to: 1798419795000 };
/** A log search Cloudflare accepts, with `extra` on top. */
const search = (extra: object = {}) => ({
  queryId: "q", dry: true, view: "events", timeframe: TIMEFRAME, parameters: {}, ...extra,
});

const refusal = (body: object, worker?: string) => {
  const prepared = prepareQuery(body as Record<string, unknown>, worker);
  return "refuse" in prepared ? prepared.refuse : undefined;
};

test.each([
  ["no parameters", { parameters: undefined }, '"parameters": {}'],
  ["seconds", { timeframe: { from: 1798416195, to: 1798419795 } }, "milliseconds"],
])("a log search with %s is refused with the fix", (_, extra, reason) => {
  expect(refusal(search(extra))).toContain(reason);
});

test("a log search with too many fields is refused, since each one can cost a request", () => {
  const own = { kind: "filter", operation: "eq", type: "string", value: "x" };
  const filters = (count: number) => ({
    parameters: { filters: Array.from({ length: count }, (_, i) => ({ ...own, key: `k${i}` })) },
  });
  expect(refusal(search(filters(20)))).toBeUndefined();
  expect(refusal(search(filters(21)))).toContain("at most 20");
});

test("a one-Worker log search is limited to that Worker, whatever its own filters say", () => {
  const own = { kind: "filter", key: "$metadata.service", operation: "eq", type: "string", value: "api" };
  const other = { ...own, value: "web" };
  const sent = (parameters: object) => {
    const prepared = prepareQuery(search({ parameters }), "api");
    if ("refuse" in prepared) throw new Error(prepared.refuse);
    return prepared.body.parameters;
  };
  expect(sent({ filterCombination: "or", filters: [other] })).toEqual({
    datasets: ["cloudflare-workers"],
    filterCombination: "and",
    filters: [own, { kind: "group", filterCombination: "or", filters: [other] }],
  });
  expect(sent({ filterCombination: "or" })).toEqual({
    datasets: ["cloudflare-workers"],
    filterCombination: "and",
    filters: [own],
  });
});

/** Whether a log entry matches, as Cloudflare documents it. */
function matches(log: Record<string, string>, filters: any[], how: string): boolean {
  const one = (filter: any) =>
    filter.kind === "group"
      ? matches(log, filter.filters, filter.filterCombination)
      : log[filter.key] === filter.value;
  return how.toLowerCase() === "and" ? filters.every(one) : filters.some(one);
}

const is = (key: string, value: string) => ({ kind: "filter", key, operation: "eq", type: "string", value });
const grouped = (filterCombination: string, ...filters: object[]) => ({ kind: "group", filterCombination, filters });
/** Filters inside this many groups. */
const within = (levels: number): object =>
  levels ? grouped("and", within(levels - 1)) : is("event", "start");

test.each(["and", "AND", "or", "OR", undefined])(
  "no one-Worker log search finds another Worker's logs (combination: %s)",
  (filterCombination) => {
    const service = "$metadata.service";
    const logs = ["api", "web"].map((name) => ({ [service]: name, event: "start" }));
    for (const filters of [
      [is("event", "start")],
      [is(service, "web")],
      [is(service, "web"), is("event", "start")],
      [grouped("or", is(service, "web"), is("event", "start"))],
      [grouped("OR", is(service, "web"), grouped("or", is("event", "start")))],
    ]) {
      const asked = filterCombination ?? "and";
      const prepared = prepareQuery(search({ parameters: { filters, filterCombination } }), "api");
      const sent = (prepared as { body: any }).body.parameters;
      expect(matches(logs[1]!, sent.filters, sent.filterCombination)).toBe(false);
      expect(matches(logs[0]!, sent.filters, sent.filterCombination)).toBe(matches(logs[0]!, filters, asked));
    }
  },
);

test("a one-Worker log search takes as many levels of groups as Cloudflare does", () => {
  const asked = (levels: number, filterCombination: string) =>
    prepareQuery(search({ parameters: { filterCombination, filters: [within(levels)] } }), "api");
  for (const how of ["and", "AND"]) {
    expect(asked(4, how)).toMatchObject({
      body: { parameters: { filterCombination: "and", filters: [is("$metadata.service", "api"), within(4)] } },
    });
    expect(asked(5, how)).toHaveProperty("refuse", expect.stringContaining("4 levels deep"));
  }
  for (const how of ["or", "OR"]) {
    expect(asked(3, how)).toMatchObject({ body: { parameters: { filterCombination: "and" } } });
    expect(asked(4, how)).toHaveProperty("refuse", expect.stringContaining("adds a level"));
  }
});

test.each([
  ["totals", { view: "calculations" }],
  ["a comparison", { compare: true }],
  ["groups", { parameters: { groupBys: [] } }],
])("a one-Worker log search refuses %s", (_, extra) => {
  expect(refusal(search(extra), "api")).toBeTruthy();
});

const filtered = (key: string, operation: string, value: unknown = "x", type = "string") =>
  refusal(search({ parameters: { filters: [{ key, operation, type, value }] } }));
const PARTS = [
  "includes", "not_includes", "starts_with", "ends_with", "regex", "INCLUDES", "DOES_NOT_INCLUDE",
  "MATCH_REGEX", "STARTS_WITH", "ENDS_WITH", "gt", "gte", "lt", "lte", ">", ">=", "<", "<=",
];
const WHOLE = ["eq", "neq", "=", "!=", "in", "not_in", "IN", "NOT_IN"];

// Cloudflare puts a request's URL in these, so a match would tell what its query holds.
test.each([
  "$metadata.message", "$metadata.messageTemplate", "$metadata.error", "$metadata.errorTemplate",
  "$metadata.trigger", "$metadata.transactionName", "$metadata.spanName", "$metadata.fingerprint",
  "$metadata.spanStatusMessage", "$metadata.unheardOf", "$workers.diagnosticsChannelEvents.message",
  "$workers.event.request.unheardOf", "message", "error", "error.message", "url.full", "cache.request.url",
])("logs cannot be searched by what %s holds, only by whether it is there", (key) => {
  for (const operation of [...PARTS, ...WHOLE]) {
    expect(filtered(key, operation), operation).toContain("cannot be searched");
  }
  expect(filtered(key, "regex", 7, "number")).toContain("cannot be searched");
  for (const operation of ["exists", "is_null", "EXISTS", "DOES_NOT_EXIST"]) {
    expect(filtered(key, operation), operation).toBeUndefined();
  }
});

test("a Worker's own field can be searched for a whole value or a number, not for a part", () => {
  for (const operation of WHOLE) expect(filtered("event", operation), operation).toBeUndefined();
  for (const operation of PARTS) {
    expect(filtered("event", operation), operation).toContain("cannot be searched");
  }
  expect(filtered("items.count", "gt", 3, "number")).toBeUndefined();
  expect(filtered("items.count", "gt", "3", "number")).toContain("cannot be searched");
  expect(filtered("items.count", "includes", 3, "number")).toContain("cannot be searched");
});

test("fields that never hold a request's text can be searched in every way", () => {
  for (const key of ["$metadata.level", "$workers.event.request.path", "$workers.scriptVersion.id"]) {
    for (const operation of [...PARTS, ...WHOLE]) expect(filtered(key, operation)).toBeUndefined();
  }
});

test("a filter is checked in any group, and the query of a URL by every name", () => {
  const filter = { key: "$metadata.message", operation: "includes", type: "string", value: "x" };
  const group = { kind: "group", filterCombination: "or", filters: [filter] };
  const nested = { kind: "group", filterCombination: "and", filters: [group] };
  expect(refusal(search({ parameters: { filters: [nested] } }))).toContain("cannot be searched");
  for (const key of ["url.query", "span.url.query", "$workers.event.request.query.sig"]) {
    expect(filtered(key, "exists"), key).toContain("hidden");
  }
});

test("listing field names takes no search text, which could find one name that is left out", () => {
  const prepared = prepareNames({ keyNeedle: { value: "sig" } });
  expect(prepared).toHaveProperty("refuse", expect.stringContaining('"keyNeedle"'));
});

test("a field copied out of a log entry is searched by the name it is stored under", () => {
  const filter = (key: string, value = "x") => ({ key, operation: "eq", type: "string", value });
  const group = (...filters: object[]) => ({ kind: "group", filterCombination: "or", filters });
  const copied = {
    filters: [filter("source.code", "source.kept"), group(group(filter("source.source.code")))],
    calculations: [{ operator: "max", key: "source.ms" }],
    groupBys: [{ type: "string", value: "source.region" }],
  };
  expect(prepareQuery(search({ parameters: copied }), undefined)).toMatchObject({
    body: {
      parameters: {
        filters: [filter("code", "source.kept"), group(group(filter("source.code")))],
        calculations: [{ operator: "max", key: "ms" }],
        groupBys: [{ type: "string", value: "region" }],
      },
    },
  });
  expect(prepareNames({ key: "source.code", type: "string" })).toMatchObject({ body: { key: "code" } });
});

test("no name is hidden or limited under one spelling and open under the other", () => {
  const names = ["cookie", "authorization", "url.query", "query", "$workers.event.request.headers.cookie", "$metadata.message", ".event"];
  for (const name of names) {
    for (const key of [name, `source.${name}`]) {
      expect.soft(filtered(key, "includes"), key).toBeTruthy();
      expect.soft(filtered(key, "eq") === undefined, key).toBe(filtered(name, "eq") === undefined);
      const grouped = (value: string) => refusal(search({ parameters: { groupBys: [{ type: "string", value }] } }));
      expect.soft(grouped(key) === undefined, `a group by ${key}`).toBe(grouped(name) === undefined);
      const listed = (key: string) => "refuse" in prepareNames({ key, type: "string" });
      expect.soft(listed(key), `values of ${key}`).toBe(listed(name));
    }
  }
});
