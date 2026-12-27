import { describe, expect, it } from "vitest";
import {
  buildOperationRouteMatchers,
  buildRoutePathMatchers,
  matchOperationRoute,
  sanitizeOperationPath,
  validateResponseResult,
} from "../src/metadata/api-routes";

const ITEMS = "/accounts/{account_id}/items";
const ITEM = `${ITEMS}/{item_id}`;
const stripBasePathPrefix = /^\/client\/v4(?=\/|$)/;

describe("API routes", () => {
  it("names the most specific route without echoing the caller's values", () => {
    const matchers = buildRoutePathMatchers([ITEM, `${ITEMS}/featured`]);
    const name = (path: string) =>
      sanitizeOperationPath(matchers, path, { stripBasePathPrefix, fallbackPath: "/unrecognized-api-path" });
    expect(name("https://api.example.com/client/v4/accounts/secret-acct/items/featured?token=abc#frag")).toBe(
      `${ITEMS}/featured`,
    );
    expect(name("/client/v4/accounts/secret-acct/items/secret-item")).toBe(ITEM);
    expect(name("/accounts/secret-acct/unknown/secret")).toBe("/unrecognized-api-path");
  });

  it("matches declared operations and platform operations", () => {
    const matchers = buildOperationRouteMatchers({
      operations: {
        [`GET ${ITEMS}`]: { slice: "items", access: "read" },
        [`DELETE ${ITEM}`]: { slice: "items", access: "write" },
      },
      platformOperations: {
        "GET /accounts": { responseShape: { resultPresence: "optional", resultShape: { kind: "array" } } },
      },
    });
    const platform = matchOperationRoute(matchers, "GET", "/client/v4/accounts", { stripBasePathPrefix });
    expect(platform).toMatchObject({
      key: "GET /accounts",
      isPlatform: true,
      responseShape: { resultPresence: "optional" },
    });
    const deletion = matchOperationRoute(matchers, "DELETE", "/accounts/acct-1/items/item-9");
    expect(deletion?.key).toBe(`DELETE ${ITEM}`);
  });

  const collection = {
    resultPresence: "optional",
    resultShape: { kind: "array" },
  } as const;
  const item = {
    resultPresence: "required",
    resultShape: {
      kind: "object",
      requiredFields: ["id"],
      fieldTypes: { enabled: "boolean", count: "number" },
      fieldPatterns: { id: "^[a-z0-9-]{4,16}$" },
    },
  } as const;
  const valid = { id: "item-123", enabled: true, count: 2 };
  const absent = Symbol("absent");
  it.each<[string, Parameters<typeof validateResponseResult>[0], unknown, object]>([
    ["an absent optional result", collection, absent, { ok: true }],
    ["an absent required result", item, absent, { ok: false, reason: "missing_result" }],
    ["a null optional result", collection, null, { ok: false, reason: "missing_result" }],
    [
      "the wrong kind",
      collection,
      { not: "array" },
      {
        ok: false,
        reason: "invalid_result_shape",
      },
    ],
    ["a matching object", item, valid, { ok: true }],
    ["a field that breaks its pattern", item, { ...valid, id: "BAD!" }, { ok: false }],
    ["a field of the wrong type", item, { ...valid, enabled: "yes" }, { ok: false }],
  ])("validates %s", (_label, shape, result, expected) => {
    const present = result !== absent;
    expect(validateResponseResult(shape, present, present ? result : undefined)).toMatchObject(expected);
  });
});
