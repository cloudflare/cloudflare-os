// What a script sees of a log entry. `value-7` stands for a credential in the query of a URL.

import { expect, test } from "vitest";
import { HIDDEN, hide } from "../../src/workers/hide";

const logged = (source: unknown, rest: object = {}) =>
  hide({ result: { events: { events: [{ source, ...rest }] } } }, true) as {
    result: { events: { events: Record<string, any>[] } };
  };
const textOf = (text: string): string => logged(text).result.events.events[0]!.source;

test.each([
  ["an apostrophe in its path", "https://shop.example/o'brien/items?sig=value-7"],
  ["an apostrophe in its query", "https://shop.example/items?q=it's&sig=value-7"],
  ["a backtick", "https://shop.example/a`b?sig=value-7"],
  ["a method and no host", "GET /o'brien?sig=value-7"],
  ["no method and no host", "/o'brien?sig=value-7"],
  ["a query that is only a value", "see /items?value-7"],
  ["only its query", "?sig=value-7"],
  ["a capital scheme", "HTTPS://shop.example/items?value-7"],
  ["another scheme", "redis://shop.example/0?auth=value-7"],
  ["quotes around it", "fetch('https://shop.example/items?sig=value-7') failed"],
  ["an escaped ampersand", String.raw`{"url":"https://shop.example/items?a=1\u0026sig=value-7"}`],
  ["escaped slashes", String.raw`{"url":"https:\/\/shop.example\/items?value-7"}`],
])("a URL with %s loses its query", (_, text) => {
  expect(textOf(text)).not.toContain("value-7");
  expect(textOf(text)).toContain(`?${HIDDEN}`);
});

test.each([
  "Is this https://shop.example/items OK? yes",
  "a?.b is not a function",
  "https://shop.example/o'brien",
  "what?",
])("text without a query stays: %s", (text) => {
  expect(textOf(text)).toBe(text);
});

test("JSON in a text is still JSON afterwards, however deep", () => {
  const inner = JSON.stringify({ url: "https://shop.example/items?sig=value-7", left: 3 });
  const outer = JSON.parse(textOf(JSON.stringify({ inner, left: 4 })));
  expect(outer.left).toBe(4);
  expect(JSON.parse(outer.inner)).toEqual({ url: `https://shop.example/items?${HIDDEN}`, left: 3 });
});

test("a long text is read once, whatever it holds", () => {
  const started = performance.now();
  for (const part of ["/", "\\", "?", "a"]) textOf(part.repeat(4_000_000));
  expect(performance.now() - started).toBeLessThan(5_000);
});

test("the query of a URL that was taken apart is hidden, by any of its names", () => {
  const apart = {
    "url.query": "sig=value-7",
    "url.path": "/items",
    url: { query: "sig=value-7", path: "/items" },
    span: { url: { query: { sig: "value-7" } } },
  };
  const shown = logged(apart, {
    $workers: { event: { request: { query: { sig: "value-7" }, path: "/items" } } },
    $metadata: { url: "https://shop.example/items?sig=value-7" },
  });
  expect(JSON.stringify(shown)).not.toContain("value-7");
  const [{ source, $workers }] = shown.result.events.events as [Record<string, any>];
  expect(source["url.path"]).toBe("/items");
  expect(source.url.path).toBe("/items");
  expect($workers.event.request.path).toBe("/items");
});

test("a Worker's own field called query is not the query of a URL", () => {
  const source = { query: "shoes", search: "boots", db: { query: "select 1" } };
  expect(logged(source).result.events.events[0]!.source).toEqual(source);
});

test("a field named after a URL loses the query in its name", () => {
  const source = { "https://shop.example/items?sig=value-7": 200 };
  expect(logged(source).result.events.events[0]!.source).toEqual({
    [`https://shop.example/items?${HIDDEN}`]: 200,
  });
});
