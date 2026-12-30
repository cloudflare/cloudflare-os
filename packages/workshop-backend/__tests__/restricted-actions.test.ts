// submitAction refusals: a push under the restricted-data latch, and any action on a removed
// connection.
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding); records are seeded
// directly through the impl.

import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { ActionDescription } from "@gadgets/workshop-shared/gatekeeper";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const CALLER = { from: "user" } as const;

function getImpl(instance: OverseerDurableObject): any {
  return (instance as unknown as { impl: any }).impl;
}

function seedGatekeeper(impl: any, id: number): void {
  impl.storage.gatekeepers.put({
    id,
    resourceTitle: `Connection ${id}`,
    class: {} as any,
    creationSpec: {
      type: "gatekeeper",
      vendorId: "testvendor",
      resourceUrl: `https://example.com/${id}`,
      typeUrlPattern: "https://*",
    },
  });
}

// A restricted observation attributed to `gatekeeperId` plus the latch, as authorizeObservation
// writes them.
function seedRestrictedObservation(impl: any, gatekeeperId: number, actionId: number): void {
  impl.storage.actions.put({
    id: actionId,
    gatekeeperId,
    caller: CALLER,
    createdAt: new Date(),
    state: "approved",
    type: "observation",
    description: {
      title: "Read a thing",
      description: "The test read a thing.",
      containsRestrictedData: true,
    },
  });
  impl.storage.nextActionId.put(actionId + 1);
  impl.storage.containsRestrictedData.put(true);
}

const POKE: ActionDescription = {
  title: "Poke the thing",
  description: "The test poked the thing.",
  // What a real gatekeeper asserts when its text shows everything the action will send.
  descriptionIsComplete: true,
  implementsRevert: false,
  autoApprovable: false,
  actionKind: { tag: "poke", label: "Pokes" },
};

function actionStates(impl: any): Array<{ gatekeeperId: number; state: string }> {
  return [...impl.storage.actions.list()]
      .filter((rec: any) => rec.type === "action")
      .map((rec: any) => ({ gatekeeperId: rec.gatekeeperId, state: rec.state }));
}

describe("submitAction refusals", () => {
  it("refuses a push while restricted, even one claiming a complete description", async () => {
    let stub = env.TEST_OVERSEER.getByName("restricted-actions-push");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = getImpl(instance);
      seedGatekeeper(impl, 1);
      seedRestrictedObservation(impl, 1, 100);

      // Commits cannot be reviewed as text, so the claim does not count. Refused before push
      // ancestry is even checked, which is why an unproven head is fine here.
      await expect(impl.submitAction(1, 0, {
        ...POKE,
        pushedCommits: ["0123456789abcdef0123456789abcdef01234567"],
      }, CALLER)).rejects.toThrow(/git push cannot be reviewed as of yet/i);
      expect(actionStates(impl)).toEqual([]);
    });
  });

  it("refuses an action on a removed connection, writing no record", async () => {
    let stub = env.TEST_OVERSEER.getByName("restricted-actions-removed");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = getImpl(instance);
      seedGatekeeper(impl, 1);
      impl.storage.gatekeepers.delete(1);
      let nextActionId = impl.storage.nextActionId.get();

      await expect(impl.submitAction(1, 0, POKE, CALLER))
          .rejects.toThrow(/has been removed from this workspace/i);
      expect(actionStates(impl)).toEqual([]);
      expect(impl.storage.nextActionId.get()).toBe(nextActionId);
    });
  });

  it("returns null from renderActionCard when a gatekeeper lacks the optional method, but rethrows real errors", async () => {
    let stub = env.TEST_OVERSEER.getByName("render-action-card-missing-method");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = getImpl(instance);
      seedGatekeeper(impl, 1);
      impl.storage.actions.put({
        id: 1,
        gatekeeperId: 1,
        action: 10,
        caller: CALLER,
        createdAt: new Date(),
        state: "pending",
        type: "action",
        description: POKE,
      });

      impl.getGatekeeperFacet = async () => ({
        renderActionCard: async () => {
          throw new TypeError("The RPC receiver does not implement the method \"renderActionCard\".");
        },
      });
      expect(await impl.renderActionCard(1)).toBeNull();

      impl.getGatekeeperFacet = async () => ({
        renderActionCard: async () => {
          throw new Error("temporary renderer outage");
        },
      });
      await expect(impl.renderActionCard(1)).rejects.toThrow("temporary renderer outage");
    });
  });
});
