import { describe, expect, it } from "vitest";
import { checkSlackConversationPreflight, type SlackPreflightApi } from "./slack";

function makeApi(overrides: Partial<SlackPreflightApi>): SlackPreflightApi {
  return {
    getConversationInfo: async () => ({
      id: "C1",
      kind: "public_channel",
      name: "general",
      isArchived: false,
    }),
    listConversationMembers: async () => ({ items: [] }),
    authedUserId: async () => "UOWNER",
    lookupUserIdByEmail: async () => "unknown",
    ...overrides,
  };
}

describe("checkSlackConversationPreflight", () => {
  it("allows valid emails on public channels and filters non-email prototype keys", async () => {
    const api = makeApi({});
    const res = await checkSlackConversationPreflight(api, "C1", [
      "__proto__",
      "constructor",
      "Alice@Cloudflare.com",
    ]);
    expect(Object.keys(res)).toEqual(["alice@cloudflare.com"]);
    expect(res["alice@cloudflare.com"]).toEqual({ status: "allowed" });
  });

  it("checks private channel membership, unknown scopes, and missing users", async () => {
    const api = makeApi({
      getConversationInfo: async () => ({
        id: "G1",
        kind: "private_channel",
        name: "secret",
        isArchived: false,
      }),
      listConversationMembers: async () => ({ items: ["UOWNER", "UALICE"] }),
      lookupUserIdByEmail: async (email) => {
        if (email === "alice@cloudflare.com") return { userId: "UALICE" };
        if (email === "bob@cloudflare.com") return { userId: "UBOB" };
        if (email === "ghost@cloudflare.com") return "not_found";
        return "unknown";
      },
    });

    const res = await checkSlackConversationPreflight(api, "G1", [
      "alice@cloudflare.com",
      "bob@cloudflare.com",
      "ghost@cloudflare.com",
      "noscope@cloudflare.com",
    ]);
    expect(res["alice@cloudflare.com"]).toEqual({ status: "allowed" });
    expect(res["bob@cloudflare.com"]?.status).toBe("denied");
    expect(res["ghost@cloudflare.com"]).toEqual({ status: "unknown" });
    expect(res["noscope@cloudflare.com"]).toEqual({ status: "unknown" });
  });

  it("checks 1:1 DM participants via authedUserId + peer without calling conversations.members", async () => {
    let membersCalled = false;
    const api = makeApi({
      getConversationInfo: async () => ({
        id: "D1",
        kind: "im",
        isArchived: false,
        peer: { id: "UPEER", username: "peer", displayName: "Peer", isBot: false },
      }),
      listConversationMembers: async () => {
        membersCalled = true;
        return { items: [] };
      },
      lookupUserIdByEmail: async (email) =>
        email === "peer@cloudflare.com" ? { userId: "UPEER" } : { userId: "UOTHER" },
    });

    const res = await checkSlackConversationPreflight(api, "D1", [
      "peer@cloudflare.com",
      "other@cloudflare.com",
    ]);
    expect(membersCalled).toBe(false);
    expect(res["peer@cloudflare.com"]).toEqual({ status: "allowed" });
    expect(res["other@cloudflare.com"]?.status).toBe("denied");
  });
});
