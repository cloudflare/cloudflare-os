import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { AccessDescription, Gatekeeper, ResourceAccess, SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { UserDurableObject } from "../src/user.js";
import type { GatekeeperRecord } from "../src/storage-schema/overseer-storage.js";
import { preflightMatcher } from "../src/share-preflight.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

const alice = "alice@example.com";
const bob = "bob@example.org";
const file = "https://docs.example/d/1";
const aliceOnly: ResourceAccess = { kind: "principals", principals: [{ kind: "email", email: "Alice@Example.com" }] };
const everyone: ResourceAccess = { kind: "principals", principals: [{ kind: "everyone" }] };
const doc: AccessDescription = {
  bindingAccess: aliceOnly,
  url: file,
};

describe("preflightMatcher", () => {
  it("matches everyone even when other grants are unresolved", () => {
    const bindingAccess: ResourceAccess = { kind: "principals", incomplete: true,
      principals: [{ kind: "group", email: "staff@example.org" }, { kind: "everyone" }] };
    expect(preflightMatcher({ bindingAccess }, [])(bob)).toEqual({ status: "allowed" });
  });

  it("matches alternative grants and never treats an unexpanded group as an individual", () => {
    const evaluate = preflightMatcher({ bindingAccess: { kind: "principals", principals: [
      { kind: "group", email: alice }, { kind: "domain", domain: "EXAMPLE.org" },
    ] } }, []);
    expect(evaluate(alice).status).toBe("unknown");
    expect(evaluate(bob).status).toBe("allowed");
    expect(evaluate("bob@other.example.org").status).toBe("unknown");
  });

  it("keeps known grants but does not infer denial from incomplete or missing information", () => {
    const evaluate = preflightMatcher({ bindingAccess: { kind: "principals", incomplete: true,
      principals: [{ kind: "email", email: alice }] } }, []);
    expect(evaluate(alice).status).toBe("allowed");
    expect(evaluate(bob).status).toBe("unknown");
    expect(preflightMatcher({}, [])(alice).status).toBe("unknown");
    expect(preflightMatcher(doc, ["missing"])(alice).status).toBe("unknown");
  });

  it("preserves a Drive file denial without assuming a reader can download its content", () => {
    const evaluate = preflightMatcher({ subresources: [{
      subresourceId: "drive/file/123", url: file,
      access: { kind: "principals", principals: [{ kind: "email", email: alice }] },
    }] }, ["drive/file/123", "drive/content/123"]);
    expect(evaluate(alice)).toEqual({ status: "unknown" });
    expect(evaluate(bob)).toEqual({ status: "denied", resources: [{ url: file }] });
  });

  it("omits invalid and non-HTTPS links without losing the denial", () => {
    const evaluate = preflightMatcher({ bindingAccess: aliceOnly, url: "not a URL",
      subresources: [{ subresourceId: "a", access: aliceOnly, url: "http://example.com" }],
    }, ["a"]);
    expect(evaluate(bob)).toEqual({ status: "denied" });
  });

  it("requires every read, returning distinct denied URLs only, even alongside unknowns", () => {
    const evaluate = preflightMatcher({ ...doc, subresources: [
      { subresourceId: "a", access: aliceOnly, url: file },
      { subresourceId: "b", access: everyone, url: file + "2" },
      { subresourceId: "c", access: aliceOnly, url: file + "3" },
      { subresourceId: "other", access: aliceOnly, url: file + "4" },
    ] }, ["a", "b", "c", "missing"]);
    expect(evaluate(bob)).toEqual({ status: "denied", resources: [{ url: file }, { url: file + "3" }] });
    expect(preflightMatcher({ bindingAccess: everyone, subresources: [
      { subresourceId: "a", access: aliceOnly },
    ] }, ["a"])(bob)).toEqual({ status: "denied" });
  });
});

it("checks each supported connection once for its creator, including a legacy binding before its first read", async () => {
  await runInDurableObject(env.TEST_OVERSEER.getByName("preflight"), async (instance: OverseerDurableObject) => {
    const impl = instance.impl;
    impl.ownerId = "owner";
    impl.ownerProfileId = "owner";
    const supportedResources: SupportedResource[] = [
      { id: "mail", urlPattern: "https://mail.example/*", title: "Mail", description: "", ownerOnly: true },
      { id: "other", urlPattern: "https://crm.example/*", title: "CRM", description: "" },
      { id: "doc", urlPattern: "https://docs.example/*", title: "Doc", description: "", hasAccessDescription: true },
    ];
    const listGatekeeperVendors = vi.fn(async (filter?: { vendorIds?: string[] }) =>
      (filter?.vendorIds ?? []).map(id => ({ id, supportedResources: id === "test" ? supportedResources : [] })));
    impl.users = {
      idFromString: (id: string) => id,
      get: () => ({ listGatekeeperVendors }),
    } as unknown as typeof impl.users;
    function seed(id: number, resourceTypeId?: string, creatorUserId: string | null = "owner", vendorId = "test") {
      impl.storage.gatekeepers.put({
        id, creatorUserId: creatorUserId ?? undefined, class: {} as GatekeeperRecord["class"], resourceTitle: "Test",
        creationSpec: { type: "gatekeeper", vendorId, resourceTypeId,
          resourceUrl: file, typeUrlPattern: "https://docs.example/*" },
      });
    }
    seed(1, "mail");
    seed(2, "other");
    seed(3);
    seed(4, "doc", "collaborator");
    seed(5, "doc");
    seed(6, "doc", null); // The creator of this older binding was not recorded.
    seed(7, "doc", "owner", "offline");
    const describeAccess = vi.fn<NonNullable<Gatekeeper<unknown>["describeAccess"]>>(async () => doc);
    const getFacet = vi.fn(async (id: number) => {
      if (id === 5) throw new Error("unavailable");
      return { describeAccess };
    });
    impl.getGatekeeperFacet = getFacet as unknown as typeof impl.getGatekeeperFacet;
    const view = { gadgetId: 10, mode: "view" } as const;
    expect(await impl.preflightShare([alice], view, "owner")).toEqual({ connections: [] });
    await impl.preflightShare(["username"], "workspace", "owner");
    expect(getFacet).not.toHaveBeenCalled();
    const batch = Array.from({ length: 96 }, (_, i) => "user" + i + "@example.com");
    batch.push(alice.toUpperCase(), alice, bob, "username");
    for (const grant of ["workspace", view] as const) {
      await expect(impl.preflightShare(["a".repeat(255)], grant, "owner")).rejects.toThrow("254");
      await expect(impl.preflightShare([...batch, alice], grant, "owner")).rejects.toThrow("at most 100");
    }
    listGatekeeperVendors.mockClear();
    const report = await impl.preflightShare(batch, "workspace", "owner");
    expect(listGatekeeperVendors.mock.calls).toEqual([[{ vendorIds: ["test", "offline"] }]]);
    expect(getFacet.mock.calls).toEqual([[3], [5]]);
    expect(describeAccess).toHaveBeenCalledExactlyOnceWith([]);
    const byId = new Map(report.connections.map(c => [c.gatekeeperId, c.recipients]));
    expect(byId.get(1)).toContainEqual({ recipient: alice, result: { status: "denied" } });
    for (const id of [2, 4, 5, 6, 7]) {
      expect(byId.get(id)).toContainEqual({ recipient: alice, result: { status: "unknown" } });
    }
    expect(byId.get(3)).toHaveLength(99);
    expect(byId.get(3)?.slice(-3)).toEqual([
      { recipient: alice, result: { status: "allowed" } },
      { recipient: bob, result: { status: "denied", resources: [{ url: file }] } },
      { recipient: "username", result: { status: "unknown" } },
    ]);
    getFacet.mockClear();
    await impl.preflightShare([alice], "workspace", "collaborator");
    expect(getFacet).toHaveBeenCalledExactlyOnceWith(4);

    describeAccess.mockClear();
    using usable = vi.spyOn(impl, "gatekeeperUsable");
    usable.mockReturnValueOnce(false);
    const blocked = await impl.preflightShare([alice], "workspace", "collaborator");
    expect(blocked.connections.find(c => c.gatekeeperId === 4)?.recipients[0]?.result.status).toBe("unknown");
    expect(describeAccess).not.toHaveBeenCalled();

    // Acquiring the facet can consume the remaining budget. Do not start a late provider call.
    using clock = vi.spyOn(Date, "now");
    getFacet.mockImplementationOnce(async () => {
      clock.mockReturnValue(Date.now() + 5_000);
      return { describeAccess };
    });
    const late = await impl.preflightShare([alice], "workspace", "collaborator");
    expect(late.connections.find(c => c.gatekeeperId === 4)?.recipients).toEqual([
      { recipient: alice, result: { status: "unknown" } },
    ]);
    expect(describeAccess).not.toHaveBeenCalled();
  });
});

it("preflightConnect scopes collaborators (including transitive gadgets) and evaluates static + live access", async () => {
  await runInDurableObject(env.TEST_OVERSEER.getByName("preflight-connect"), async (instance: OverseerDurableObject) => {
    const impl = instance.impl;
    impl.ownerId = "owner";
    impl.ownerProfileId = "owner";

    const mailResource: SupportedResource = {
      id: "mail", urlPattern: "https://mail.example/*", title: "Mail", description: "", ownerOnly: true,
    };
    const docResource: SupportedResource = {
      id: "doc", urlPattern: "https://docs.example/*", title: "Doc", description: "", hasAccessDescription: true,
    };

    const aliceProfile = { id: alice, name: "Alice" };
    const bobProfile = { id: bob, name: "Bob" };
    const carolProfile = { id: "carol@example.org", name: "Carol" };
    const localProfile = { id: "localuser", name: "Local" };

    let collaborators = [
      { profile: bobProfile, access: { role: "use" as const, gadgetIds: [7] } },
      { profile: carolProfile, access: { role: "use" as const, gadgetIds: [7], viewOnly: [7] } },
    ];
    impl.getSharingManager = (async () => ({
      listCollaborators: () => collaborators,
    })) as unknown as typeof impl.getSharingManager;
    // Gadget 7 is reached by gadget 7 itself and by parent gadget 12.
    impl.gadgetsReaching = ((id: number) => (id === 7 ? [7, 12] : [id])) as typeof impl.gadgetsReaching;

    const describeResourceAccessFor = vi.fn(async (_accountId: number, url: string) =>
      url.startsWith("https://mail.example/")
        ? { resource: mailResource }
        : { resource: docResource, access: doc },
    );
    const clientUser = { describeResourceAccessFor } as unknown as Parameters<typeof impl.preflightConnect>[1];

    // Private workspace with only a shared gadget: static ownerOnly scoping is a pure local read
    // (no provider calls), and concrete URLs skip live ACL calls when no collaborators are in scope.
    expect(await impl.preflightConnect({ assumeOwnerOnly: true }, clientUser))
      .toEqual({ ownerOnly: true, blocked: [], unknown: [] });
    expect(describeResourceAccessFor).not.toHaveBeenCalled();
    expect(await impl.preflightConnect({ resource: { accountId: 1, resourceUrl: file } }, clientUser))
      .toEqual({ ownerOnly: false, blocked: [], unknown: [] });
    expect(describeResourceAccessFor).toHaveBeenCalledWith(1, file, { skipLiveAccess: true });

    // Connecting an ownerOnly resource to gadget 7 warns Bob (live use), not Carol (viewOnly).
    expect(await impl.preflightConnect({ gadgetId: 7, assumeOwnerOnly: true }, clientUser))
      .toEqual({ ownerOnly: true, blocked: [bobProfile], unknown: [] });

    // Transitive reach: parent gadget 12 user is also in scope when connecting to gadget 7.
    collaborators = [
      { profile: aliceProfile, access: { role: "build" as const } },
      { profile: bobProfile, access: { role: "use" as const, gadgetIds: [12] } },
      { profile: localProfile, access: { role: "build" as const } },
    ];
    expect(await impl.preflightConnect({ gadgetId: 7, resource: { accountId: 1, resourceUrl: file } }, clientUser))
      .toEqual({ ownerOnly: false, blocked: [bobProfile], unknown: [localProfile], shareUrl: file });

    // Concrete ownerOnly URL returns ownerOnly: true even when passed as a resource candidate.
    expect(await impl.preflightConnect({ gadgetId: 7, resource: { accountId: 1, resourceUrl: "https://mail.example/inbox" } }, clientUser))
      .toEqual({ ownerOnly: true, blocked: [aliceProfile, bobProfile, localProfile], unknown: [] });

    // Provider failure fails open as unknown rather than blocking.
    describeResourceAccessFor.mockRejectedValueOnce(new Error("provider down"));
    expect(await impl.preflightConnect({ resource: { accountId: 1, resourceUrl: file } }, clientUser))
      .toEqual({ ownerOnly: false, blocked: [], unknown: [aliceProfile, localProfile] });
  });
});

it("UserDurableObject.describeResourceAccessFor resolves concrete URLs, checks admin policy, and handles missing methods", async () => {
  await runInDurableObject(env.TEST_USER.getByName("preflight-user"), async (user: UserDurableObject) => {
    const catchAll: SupportedResource = {
      id: "any", urlPattern: "https://*", title: "Any", description: "",
    };
    const docResource: SupportedResource = {
      id: "doc", urlPattern: "https://docs.example/d/*", title: "Doc", description: "", hasAccessDescription: true,
    };
    const mailResource: SupportedResource = {
      id: "mail", urlPattern: "https://mail.example/*", title: "Mail", description: "", ownerOnly: true,
    };
    const describeResourceAccess = vi.fn(async () => doc);
    const accountStub = {
      getSupportedResources: async () => [catchAll, docResource, mailResource],
      describeResourceAccess,
    };
    let adminConfigRaw: string | null = null;
    (user as unknown as { env: { BLUEPRINTS: { get: () => Promise<string | null> } } }).env = {
      ...(user as unknown as { env: Record<string, unknown> }).env,
      BLUEPRINTS: { get: async () => adminConfigRaw },
    };
    const storage = (user as unknown as {
      storage: { connectedAccounts: { get: (id: number) => unknown } };
    }).storage;
    storage.connectedAccounts.get = (id: number) => (id === 1 ? { id: 1, vendorId: "test", account: accountStub } : undefined);

    // Concrete URL matches specific resource over catch-all and invokes describeResourceAccess().
    expect(await user.describeResourceAccessFor(1, file)).toEqual({ resource: docResource, access: doc });
    expect(describeResourceAccess).toHaveBeenCalledExactlyOnceWith(file);

    // skipLiveAccess returns static metadata without calling describeResourceAccess().
    describeResourceAccess.mockClear();
    expect(await user.describeResourceAccessFor(1, file, { skipLiveAccess: true })).toEqual({ resource: docResource });
    expect(describeResourceAccess).not.toHaveBeenCalled();

    // ownerOnly resource returns static metadata without calling describeResourceAccess().
    describeResourceAccess.mockClear();
    expect(await user.describeResourceAccessFor(1, "https://mail.example/inbox")).toEqual({ resource: mailResource });
    expect(describeResourceAccess).not.toHaveBeenCalled();

    // Missing remote method falls back cleanly to static metadata instead of throwing.
    describeResourceAccess.mockRejectedValueOnce(
      new TypeError('The RPC receiver does not implement the method "describeResourceAccess".'),
    );
    expect(await user.describeResourceAccessFor(1, file)).toEqual({ resource: docResource });

    // Admin-disabled gatekeeper is refused before calling describeResourceAccess().
    describeResourceAccess.mockClear();
    adminConfigRaw = JSON.stringify({ disabledGatekeepers: ["test"] });
    await expect(user.describeResourceAccessFor(1, file)).rejects.toThrow(/disabled/i);
    expect(describeResourceAccess).not.toHaveBeenCalled();
  });
});
