import { describe, test } from "vitest";
import { createGateSecurityTests } from "../src/testing";
import { routes } from "./fixtures/generated/routes";
import { testing } from "./fixtures/generated/testing";
import { policy } from "./fixtures/policy";

describe("the self-test gatekeeper", () => {
  const cases = createGateSecurityTests({ policy, routes, testing, binding: { account: "acme", project: "web" } });
  for (const { name, run } of cases) test(name, run);
});
