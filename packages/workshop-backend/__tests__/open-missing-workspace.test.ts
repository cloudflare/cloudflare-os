import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { SharingMetricInput } from "@gadgets/observability/metrics";
import { OPEN_WORKSPACE_ERROR_CODES, getOpenWorkspaceErrorCode } from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { UserDurableObject } from "../src/user.js";
import { makeUserStorage } from "../src/storage-schema/user-storage.js";
import { SharingOpen } from "../src/sharing-metrics.js";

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

// A workspace that does not exist shares nothing, so no open of it is a `sharing/v1` point,
// whoever opens it and however: an Overseer opened before it is set up (never, or no longer once a
// deleted workspace's storage is gone) asks the opener's User DO whether the workspace is theirs,
// and one being deleted refuses every open, and records no gadget open on a session it still has.
describe("opening a workspace that does not exist", () => {
  it("refuses an opener its account does not list, and leaves the object running", async () => {
    let stub = env.TEST_OVERSEER.getByName("open-missing-workspace");
    let userId = env.TEST_USER.newUniqueId().toString();
    recorded.length = 0;

    expect(getOpenWorkspaceErrorCode(await openError(stub, userId)))
        .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    // The same stub still reaches the object: a miss does not reset it.
    expect(getOpenWorkspaceErrorCode(await openError(stub, userId)))
        .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    expect(recorded).toEqual([]);
  });

  it("refuses an opener with a share key", async () => {
    let stub = env.TEST_OVERSEER.getByName("open-missing-workspace-share-key");
    recorded.length = 0;

    expect(getOpenWorkspaceErrorCode(
        await openError(stub, env.TEST_USER.newUniqueId().toString(), "some-share-key")))
        .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    expect(recorded).toEqual([]);
  });

  it("refuses an opener whose account lists it as shared", async () => {
    let stub = env.TEST_OVERSEER.getByName("open-missing-shared-workspace");
    let workspaceId = await runInDurableObject(stub, (instance: OverseerDurableObject) =>
      instance["ctx"].id.toString());
    let userId = env.TEST_USER.newUniqueId().toString();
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
    expect(recorded).toEqual([]);
  });

  it("refuses any opener of a workspace being deleted", async () => {
    let stub = env.TEST_OVERSEER.getByName("open-deleting-workspace");
    // As beginDeletion() leaves it: the stored owner, someone other than the opener, stays until
    // the storage is deleted, so an owner check falling back to it would let the refusal through.
    await runInDurableObject(stub, (instance: OverseerDurableObject) => {
      instance["impl"].storage.ownerId.put(env.TEST_USER.newUniqueId().toString());
      instance["impl"].storage.deleting.put(true);
    });
    recorded.length = 0;

    expect(getOpenWorkspaceErrorCode(
        await openError(stub, env.TEST_USER.newUniqueId().toString(), "some-share-key")))
        .toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    expect(recorded).toEqual([]);
  });

  it("records no gadget refused on a session opened before deletion began", async () => {
    let stub = env.TEST_OVERSEER.getByName("gadget-open-deleting-workspace");
    let collaboratorId = env.TEST_USER.newUniqueId().toString();
    let points = await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      let ownerId = env.TEST_USER.newUniqueId().toString();
      impl.ownerId = ownerId;
      impl.storage.ownerId.put(ownerId);
      // As UseOverseerInterface.isViewOnly() refuses a gadget.
      let refusedGadgetOpen = async () => {
        recorded.length = 0;
        let open = new SharingOpen(impl, collaboratorId, "gadget", {gadgetId: 1});
        await open.track(async () => {
          open.refuse("no_gadget_access");
          throw new Error("No such gadget: 1");
        }).catch(() => {});
        return [...recorded];
      };
      let before = await refusedGadgetOpen();
      impl.beginDeletion(new Set());
      return {before, during: await refusedGadgetOpen()};
    });

    expect(points.before).toMatchObject([
      {eventType: "open", actorId: collaboratorId, grant: "gadget", reason: "no_gadget_access"},
    ]);
    expect(points.during).toEqual([]);
  });
});
