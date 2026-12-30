import { describe, test } from "vitest";
import { createGateSecurityTests } from "../src/http-gate/testing";
import { routes } from "./fixtures/http-gate/generated/routes";
import { testing } from "./fixtures/http-gate/generated/testing";
import { policy } from "./fixtures/http-gate/policy";

describe("the self-test gatekeeper", () => {
  const cases = createGateSecurityTests({ policy, routes, testing, binding: { account: "acme", project: "web" } });
  for (const { name, run } of cases) test(name, run);
});
