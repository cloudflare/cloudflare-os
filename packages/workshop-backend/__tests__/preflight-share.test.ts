// Advisory share preflight tests on OverseerImpl.preflightShare().

import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { PreflightResult, SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { GatekeeperRecord } from "../src/storage-schema/overseer-storage.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

type Impl = OverseerDurableObject["impl"];
const fakeGatekeeperClass = {} as unknown as GatekeeperRecord["class"];

function seedVendors(impl: Impl, supportedResources: SupportedResource[]): void {
  impl.ownerId = "owner-do-id";
  impl.ownerProfileId = "owner";
  impl.users = {
    idFromString: (id: string) => id,
    get: () => ({
      listGatekeeperVendors: async () => [{
        id: "testvendor",
        description: { displayName: "Test Vendor", summary: "" },
        supportedResources,
      }],
    }),
  } as unknown as Impl["users"];
}

describe("OverseerImpl.preflightShare", () => {
  it("short-circuits view-only grants and handles private, unverifiable, verifiable, and failing checks", async () => {
    let stub = env.TEST_OVERSEER.getByName("preflight-share-basic");
    await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      seedVendors(impl, [
        { id: "private-mail", urlPattern: "https://mail.example/*", title: "Mail", description: "", shareability: "private" },
        { id: "opaque-crm", urlPattern: "https://crm.example/*", title: "CRM", description: "" },
        { id: "shared-doc", urlPattern: "https://docs.example/*", title: "Doc", description: "", shareability: "verifiable" },
        { id: "flaky-doc", urlPattern: "https://flaky.example/*", title: "Flaky", description: "", shareability: "verifiable" },
      ]);

      const seedConn = (id: number, resourceTypeId: string, url: string, creatorUserId?: string) => {
        impl.storage.gatekeepers.put({
          id,
          resourceTitle: `Conn ${id}`,
          resourceUrl: url,
          class: fakeGatekeeperClass,
          ...(creatorUserId ? { creatorUserId } : {}),
          creationSpec: {
            type: "gatekeeper",
            vendorId: "testvendor",
            resourceTypeId,
            resourceUrl: url,
            typeUrlPattern: "https://*",
          },
        });
      };
      seedConn(1, "private-mail", "https://mail.example/inbox");
      seedConn(2, "opaque-crm", "https://crm.example/acct");
      seedConn(3, "shared-doc", "https://docs.example/d/1");
      seedConn(4, "flaky-doc", "https://flaky.example/d/2");

      let called: Array<{ id: number; emails: readonly string[]; subresources?: readonly string[] }> = [];
      let getFacet = vi.fn(async (id: number) => ({
        checkRecipientsAccess: async (
          emails: readonly string[], subresources?: readonly string[],
        ): Promise<Record<string, PreflightResult>> => {
          called.push({ id, emails, subresources });
          if (id === 4) throw new Error("upstream 503");
          return {
            "alice@cloudflare.com": { status: "allowed" },
            "pjones@cloudflare.com": {
              status: "denied",
              reason: "Not shared",
              shareUrl: "https://docs.example/d/1",
            },
          };
        },
      }));
      impl.getGatekeeperFacet = getFacet as unknown as Impl["getGatekeeperFacet"];

      // View-only snapshot grant needs no preflight.
      let viewRes = await impl.preflightShare(["pjones@cloudflare.com"], { gadgetId: 10, mode: "view" }, "owner-do-id");
      expect(viewRes.connections).toEqual([]);

      // Workspace grant checks all 4 in-scope connections for the connection owner.
      let res = await impl.preflightShare(["Alice@Cloudflare.com", "pjones@cloudflare.com"], "workspace", "owner-do-id");
      expect(res.connections.map(c => [c.gatekeeperId, c.shareability])).toEqual([
        [1, "private"],
        [2, "unverifiable"],
        [3, "verifiable"],
        [4, "verifiable"],
      ]);

      // Static private & unverifiable connections must not invoke gatekeeper RPCs.
      expect(called.map(c => c.id).toSorted()).toEqual([3, 4]);
      expect(called.find(c => c.id === 3)?.emails).toEqual(["alice@cloudflare.com", "pjones@cloudflare.com"]);

      // Non-creator caller must not run live probes (degrades verifiable connections to unknown).
      called.length = 0;
      let nonCreatorRes = await impl.preflightShare(["alice@cloudflare.com"], "workspace", "other-user-do-id");
      expect(called).toEqual([]);
      let nonCreatorById = new Map(nonCreatorRes.connections.map(c => [c.gatekeeperId, c]));
      expect(nonCreatorById.get(1)?.byRecipient["alice@cloudflare.com"]).toEqual({ status: "private" });
      expect(nonCreatorById.get(3)?.byRecipient["alice@cloudflare.com"]).toEqual({ status: "unknown" });

      // Workspace owner must also be refused on a connection created by a collaborator.
      seedConn(3, "shared-doc", "https://docs.example/d/1", "collab-do-id");
      called.length = 0;
      let ownerOnCollab = await impl.preflightShare(["alice@cloudflare.com"], "workspace", "owner-do-id");
      expect(called.map(c => c.id)).toEqual([4]);
      expect(ownerOnCollab.connections.find(c => c.gatekeeperId === 3)?.byRecipient["alice@cloudflare.com"])
          .toEqual({ status: "unknown" });

      let byId = new Map(res.connections.map(c => [c.gatekeeperId, c]));
      expect(byId.get(1)?.byRecipient["pjones@cloudflare.com"]).toEqual({ status: "private" });
      expect(byId.get(2)?.byRecipient["pjones@cloudflare.com"]).toEqual({ status: "unverifiable" });
      expect(byId.get(3)?.byRecipient["alice@cloudflare.com"]).toEqual({ status: "allowed" });
      expect(byId.get(3)?.byRecipient["pjones@cloudflare.com"]).toEqual({
        status: "denied",
        reason: "Not shared",
        shareUrl: "https://docs.example/d/1",
      });
      // Throwing gatekeeper falls back to unknown without failing preflightShare.
      expect(byId.get(4)?.byRecipient["pjones@cloudflare.com"]).toEqual({ status: "unknown" });
    });
  });
});
