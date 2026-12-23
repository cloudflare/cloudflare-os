import { describe, expect, it } from "vitest";
import type { SliceLifecycleSpec } from "../src/policy";
import { assertLifecycleTransition } from "../src/resource-lifecycle";

const SAMPLE_LIFECYCLE: SliceLifecycleSpec = {
  urlOrigin: "https://dash.example.com",
  urlTemplate: "/{account_id}/widgets/{widget_name}",
  urlParams: [
    { name: "account_id", pattern: "^[0-9a-f]{32}$", flags: "i", normalize: "lowercase" },
    { name: "widget_name", pattern: "^[a-z0-9-]+$", flags: "", maxLength: 63 },
  ],
  baselineOAuthScopes: ["widgets:read"],
  creatable: true,
  creation: {
    operationKey: "POST /accounts/{account_id}/widgets",
    parentUrlTemplate: "/{account_id}/widgets",
    fencePrefix: "pending-widget:",
    fenceStorageKey: "widgetCreationFence",
    receiptStorageKey: "widgetCreationReceipt",
    conflictHttpStatus: 409,
    forbiddenHttpStatus: 403,
    transitions: [
      { from: "pending-creation", to: "bound", via: "applyCreation" },
      { from: "bound", to: "deleted", via: "deleteWidget" },
    ],
  },
};

describe("resource-lifecycle transitions", () => {
  it("validates configured lifecycle transitions", () => {
    expect(() =>
      assertLifecycleTransition(SAMPLE_LIFECYCLE, "pending-creation", "bound", "applyCreation"),
    ).not.toThrow();
    expect(() =>
      assertLifecycleTransition(SAMPLE_LIFECYCLE, "pending-creation", "deleted", "deleteWidget"),
    ).toThrow(/Invalid lifecycle transition/);
  });
});

