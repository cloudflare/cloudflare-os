import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { SharingMetricInput } from "@gadgets/observability/metrics";
import { OPEN_WORKSPACE_ERROR_CODES, getOpenWorkspaceErrorCode } from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { UserDurableObject } from "../src/user.js";
import { makeUserStorage } from "../src/storage-schema/user-storage.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

const recorded: SharingMetricInput[] = [];
vi.mock("@gadgets/observability/metrics", async (original) => ({
  ...await original<object>(),
  recordSharing: (input: SharingMetricInput) => recorded.push(input),
}));

async function openError(stub: DurableObjectStub<OverseerDurableObject>, userId: string,
                         shareKey?: string): Promise<unknown> {
  try {
    await stub.open(userId, `${userId}-profile`, () => {}, shareKey);
  } catch (error) {
    return error;
  }
  throw new Error("The open was admitted.");
}

// A fresh user, whose User DO lists nothing.
function newUserId(): string {
  return env.TEST_USER.newUniqueId().toString();
}

// An Overseer opened before it is set up asks the opener's User DO whether the workspace is theirs.
describe("opening a workspace its opener's account does not list", () => {
  it("refuses it as not found, records nothing, and leaves the object running", async () => {
    let stub = env.TEST_OVERSEER.getByName("open-missing-workspace");
    let userId = newUserId();
    recorded.length = 0;

    expect(getOpenWorkspaceErrorCode(await openError(stub, userId)))
        .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    // No listing and no share key: not an attempt to reach anything shared (most often a deleted
    // workspace's owner reopening it).
    expect(recorded).toEqual([]);
    // The same stub still reaches the object: a miss does not reset it.
    expect(getOpenWorkspaceErrorCode(await openError(stub, userId)))
        .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    expect(recorded).toEqual([]);
  });

  it("records a refusal when the opener came by a share key", async () => {
    let stub = env.TEST_OVERSEER.getByName("open-missing-workspace-share-key");
    let userId = newUserId();
    recorded.length = 0;

    expect(getOpenWorkspaceErrorCode(await openError(stub, userId, "some-share-key")))
        .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    expect(recorded).toMatchObject([{
      eventType: "open", actorId: userId, source: "share_key", outcome: "refused", stage: "lookup",
      reason: "not_found",
    }]);
  });
});

describe("opening a missing workspace its opener's account lists as shared", () => {
  it("refuses it as not found and records the refusal", async () => {
    let stub = env.TEST_OVERSEER.getByName("open-missing-shared-workspace");
    let workspaceId = await runInDurableObject(stub, (instance: OverseerDurableObject) =>
      instance["ctx"].id.toString());
    let userId = newUserId();
    await runInDurableObject(env.TEST_USER.get(env.TEST_USER.idFromString(userId)),
        (_instance, state) => {
          makeUserStorage(state.storage).gadgets.put({
            id: workspaceId, title: "Shared", created: new Date(),
            owner: {type: "user", id: "former-owner-profile", name: "Former Owner"},
          });
        });
    recorded.length = 0;

    expect(getOpenWorkspaceErrorCode(await openError(stub, userId)))
        .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    expect(recorded).toMatchObject([{
      eventType: "open", actorId: userId, source: "direct", outcome: "refused", stage: "lookup",
      reason: "not_found",
    }]);
  });
});
