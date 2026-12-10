import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { SharingMetricInput } from "@gadgets/observability/metrics";
import { OPEN_WORKSPACE_ERROR_CODES, getOpenWorkspaceErrorCode } from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const recorded: SharingMetricInput[] = [];
vi.mock("@gadgets/observability/metrics", async (original) => ({
  ...await original<object>(),
  recordSharing: (input: SharingMetricInput) => recorded.push(input),
}));

async function openError(stub: DurableObjectStub<OverseerDurableObject>, userId: string)
    : Promise<unknown> {
  try {
    await stub.open(userId, `${userId}-profile`, () => {});
  } catch (error) {
    return error;
  }
  throw new Error("The open was admitted.");
}

// An Overseer opened before it is set up asks the opener's User DO whether the workspace is theirs.
describe("opening a workspace its opener's account does not list", () => {
  it("refuses it as not found, records the open, and leaves the object running", async () => {
    let stub = env.TEST_OVERSEER.getByName("open-missing-workspace");
    let userId = await runInDurableObject(stub, (instance: OverseerDurableObject) =>
      instance["ctx"].exports.UserDurableObject.newUniqueId().toString());
    recorded.length = 0;

    expect(getOpenWorkspaceErrorCode(await openError(stub, userId)))
        .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    expect(recorded).toMatchObject([
      {eventType: "open", actorId: userId, outcome: "refused", stage: "lookup", reason: "not_found"},
    ]);
    // The same stub still reaches the object: a miss does not reset it.
    expect(getOpenWorkspaceErrorCode(await openError(stub, userId)))
        .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
  });
});
