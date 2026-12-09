import { afterEach, describe, expect, it, vi } from "vitest";
import {
  celString, CloudIdentityApi, groupAddressFromLink, groupPageUrl, groupSearchQuery,
  isCloudIdentityDisabled, isGroupRefusal, normalizeEmail, validateSearchText,
} from "../src/cloud-identity-api";
import { parseResourceUrl } from "../src/resources";

const MAILBOX = { "cloudidentity.googleapis.com/groups.discussion_forum": "" };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CloudIdentityApi.listGroupsOf", () => {
  it("lists only groups with a mailbox, filtering on each result's labels", async () => {
    const queries: (string | null)[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      queries.push(url.searchParams.get("query"));
      return Response.json({
        memberships: [
          { group: "groups/0team", groupKey: { id: "Team@example.com" }, displayName: "Team", labels: MAILBOX },
          { group: "groups/0sec", groupKey: { id: "security@example.com" }, displayName: "Security",
            labels: { "cloudidentity.googleapis.com/groups.security": "" } },
          { group: "groups/0bare", groupKey: { id: "bare@example.com" } },
        ],
      });
    }));

    const groups = await new CloudIdentityApi(async () => "token").listGroupsOf("owner@example.com");

    expect(groups).toEqual([{ name: "groups/0team", address: "team@example.com", displayName: "Team" }]);
    // Google answers 400 to a query that also filters on labels.
    expect(queries).toEqual(['member_key_id == "owner@example.com"']);
  });
});

// -- the Google Groups connections' directory reads ----------------------------------------------

let requests: URL[] = [];

/** Answers each Cloud Identity request from `routes`, keyed by path; anything else is a 404. */
function stubGoogle(routes: Record<string, (url: URL) => Response>): void {
  requests = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    requests.push(url);
    const route = routes[url.pathname];
    return route ? route(url) : notFound();
  }));
}

function notFound(): Response {
  return Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });
}

function forbidden(reason?: string): Response {
  return Response.json({
    error: { code: 403, status: "PERMISSION_DENIED", ...(reason ? { details: [{ reason }] } : {}) },
  }, { status: 403 });
}

const api = () => new CloudIdentityApi(async () => "access-token");

describe("CloudIdentityApi directory reads", () => {
  it("looks a group up by address and reads it as agent-facing details", async () => {
    stubGoogle({
      "/v1/groups:lookup": () => Response.json({ name: "groups/g1" }),
      "/v1/groups/g1": () => Response.json({
        name: "groups/g1",
        groupKey: { id: "Eng-Oncall@Example.com" },
        additionalGroupKeys: [{ id: "pager@example.com" }],
        parent: "customers/C01abc",
        displayName: "Eng on-call",
        description: "Who gets paged",
        createTime: "2024-05-01T12:00:00Z",
        labels: {
          ...MAILBOX, "cloudidentity.googleapis.com/groups.security": "",
          "cloudidentity.googleapis.com/groups.locked": "",
        },
      }),
    });

    const name = await api().lookupGroupName("eng-oncall@example.com");
    expect(requests[0].searchParams.get("groupKey.id")).toBe("eng-oncall@example.com");
    expect(await api().readGroup(name)).toEqual({
      parent: "customers/C01abc",
      info: {
        id: "groups/g1",
        email: "eng-oncall@example.com",
        aliases: ["pager@example.com"],
        name: "Eng on-call",
        description: "Who gets paged",
        url: "https://groups.google.com/a/example.com/g/eng-oncall",
        security: true,
        dynamic: false,
        locked: true,
        createdAt: new Date("2024-05-01T12:00:00Z"),
      },
    });
  });

  it("names a group with no display name by its address", async () => {
    stubGoogle({ "/v1/groups/g1": () => Response.json({ name: "groups/g1", groupKey: { id: "team@example.com" } }) });
    const { info } = await api().readGroup("groups/g1");
    expect(info.name).toBe("team@example.com");
    expect(info.aliases).toEqual([]);
    expect(info).not.toHaveProperty("createdAt");
  });

  // The name is interpolated into every request path, so anything but Google's own shape is
  // refused before a request is made.
  it.each(["groups/../customers", "groups/", "customers/C01", "groups/a/memberships/b"])(
    "refuses the group name %j without a request", async name => {
      stubGoogle({});
      await expect(api().readGroup(name)).rejects.toThrow("Not a Google Group resource name.");
      expect(requests).toEqual([]);
    });

  it("refuses a group Google returns under another name", async () => {
    stubGoogle({ "/v1/groups/g1": () => Response.json({ name: "groups/g2", groupKey: { id: "team@example.com" } }) });
    await expect(api().readGroup("groups/g1")).rejects.toThrow("returned a different group");
  });

  it("lists direct members a page at a time, reporting each one's highest role", async () => {
    stubGoogle({
      "/v1/groups/g1/memberships": url => url.searchParams.get("pageToken") === "p2"
        ? Response.json({ memberships: [{ preferredMemberKey: { id: "bots@example.com" }, type: "GROUP", roles: [{ name: "MEMBER" }] }] })
        : Response.json({
          memberships: [
            { preferredMemberKey: { id: "Ada@Example.com" }, type: "USER", createTime: "2025-01-02T00:00:00Z",
              roles: [{ name: "MEMBER" }, { name: "OWNER" }] },
            { preferredMemberKey: { id: "grace@example.com" }, type: "USER", roles: [{ name: "MANAGER" }, { name: "MEMBER" }] },
            { preferredMemberKey: { id: "ci@proj.iam.gserviceaccount.com" }, type: "SERVICE_ACCOUNT" },
            // Not an address, so not lowercased: Google's identifiers may be case-sensitive.
            { preferredMemberKey: { id: "Drive-1" }, type: "SHARED_DRIVE", roles: [{ name: "MEMBER" }] },
            // Identity-mapped members carry an external ID, not an address, and are left out.
            { preferredMemberKey: { id: "user-42", namespace: "identitysources/abc" }, type: "USER" },
          ],
          nextPageToken: "p2",
        }),
    });

    const first = await api().listMembers("groups/g1");
    expect(requests[0].searchParams.get("view")).toBe("FULL");
    expect(requests[0].searchParams.get("pageSize")).toBe("200");
    expect(first).toEqual({
      items: [
        { email: "ada@example.com", kind: "user", role: "owner", addedAt: new Date("2025-01-02T00:00:00Z") },
        { email: "grace@example.com", kind: "user", role: "manager" },
        { email: "ci@proj.iam.gserviceaccount.com", kind: "serviceAccount", role: "member" },
        { email: "Drive-1", kind: "other", role: "member" },
      ],
      nextPageToken: "p2",
    });
    expect(await api().listMembers("groups/g1", "p2")).toEqual({
      items: [{ email: "bots@example.com", kind: "group", role: "member" }],
    });
  });

  it("finds a direct member by address, and reports none for someone who isn't one", async () => {
    stubGoogle({
      "/v1/groups/g1/memberships:lookup": url => url.searchParams.get("memberKey.id") === "ada@example.com"
        ? Response.json({ name: "groups/g1/memberships/m1" }) : notFound(),
      "/v1/groups/g1/memberships/m1": () => Response.json({
        name: "groups/g1/memberships/m1", preferredMemberKey: { id: "ada@example.com" }, type: "USER",
        roles: [{ name: "MANAGER" }, { name: "MEMBER" }],
      }),
      "/v1/groups/g1/memberships": () => Response.json({ memberships: [] }),
    });
    expect(await api().findMember("groups/g1", "ada@example.com"))
      .toEqual({ email: "ada@example.com", kind: "user", role: "manager" });
    expect(await api().findMember("groups/g1", "bob@example.com")).toBeNull();
  });

  // "Not found" from the lookup is only an answer while the member list can still be read: a group
  // that has gone may answer the lookup the same way.
  it("throws, rather than reporting no member, when the group itself is gone", async () => {
    stubGoogle({});
    await expect(api().findMember("groups/g1", "bob@example.com")).rejects.toThrow("[http=404]");
  });

  // A refusal isn't an answer: a group whose members the caller can't see must not read as one
  // that has no such member.
  it("throws, rather than reporting no member, when the members can't be seen", async () => {
    stubGoogle({ "/v1/groups/g1/memberships:lookup": () => forbidden() });
    await expect(api().findMember("groups/g1", "ada@example.com")).rejects.toThrow("[http=403]");
  });

  it("refuses a membership Google says belongs to another group", async () => {
    stubGoogle({
      "/v1/groups/g1/memberships:lookup": () => Response.json({ name: "groups/g2/memberships/m1" }),
    });
    await expect(api().findMember("groups/g1", "ada@example.com")).rejects.toThrow("unexpected membership");
  });

  it("tells a refusal from a missing scope, a disabled API and a failure that isn't Google's", async () => {
    stubGoogle({
      "/v1/groups/g1": () => forbidden("SERVICE_DISABLED"),
      "/v1/groups/g2": () => forbidden(),
      "/v1/groups/g3": () => forbidden("ACCESS_TOKEN_SCOPE_INSUFFICIENT"),
    });
    const read = (name: string) => api().readGroup(name).catch((error: unknown) => error);
    const [disabled, refused, unscoped, gone] =
      await Promise.all(["groups/g1", "groups/g2", "groups/g3", "groups/g4"].map(read));
    expect([isCloudIdentityDisabled(disabled), isGroupRefusal(disabled)]).toEqual([true, false]);
    expect((disabled as Error).message).toContain("Google Groups need the Cloud Identity API");
    expect([isCloudIdentityDisabled(refused), isGroupRefusal(refused)]).toEqual([false, true]);
    expect(isGroupRefusal(unscoped)).toBe(false);
    expect(isGroupRefusal(gone)).toBe(true);
    expect(isGroupRefusal(new Error("Failed to refresh access token: 401 Unauthorized"))).toBe(false);
  });

  it("lists the groups someone directly belongs to, with their role in each", async () => {
    stubGoogle({
      "/v1/groups/-/memberships:searchDirectGroups": () => Response.json({
        memberships: [{
          group: "groups/g1", groupKey: { id: "team@example.com" }, displayName: "Team",
          description: "The team", labels: { ...MAILBOX, "cloudidentity.googleapis.com/groups.dynamic": "" },
          roles: [{ name: "MEMBER" }],
        }, {
          // Synced from another directory: no mailbox label, so not a group these connections show.
          group: "groups/g2", groupKey: { id: "synced@example.com" }, labels: {},
        }],
        nextPageToken: "next",
      }),
    });
    expect(await api().listDirectGroups("ada@example.com")).toEqual({
      items: [{
        role: "member",
        info: {
          id: "groups/g1", email: "team@example.com", name: "Team", description: "The team",
          url: "https://groups.google.com/a/example.com/g/team", security: false, dynamic: true,
          locked: false,
        },
      }],
      nextPageToken: "next",
    });
    // Google answers 400 to a query that also filters on labels.
    expect(requests[0].searchParams.get("query")).toBe('member_key_id == "ada@example.com"');
  });

  it("searches with the query it is given, a page at a time", async () => {
    stubGoogle({
      "/v1/groups:search": () => Response.json({
        groups: [{ name: "groups/g1", groupKey: { id: "eng@example.com" }, displayName: "Engineering" }],
      }),
    });
    const query = groupSearchQuery("customers/C01abc", "display_name", "eng");
    const page = await api().searchGroups(query, "token-2");
    expect(page.items.map(info => info.email)).toEqual(["eng@example.com"]);
    expect(page).not.toHaveProperty("nextPageToken");
    expect(requests[0].searchParams.get("query")).toBe(query);
    expect(requests[0].searchParams.get("pageToken")).toBe("token-2");
  });

  describe("findCustomer", () => {
    it("takes the owner of the account's first group in its own domain", async () => {
      stubGoogle({
        "/v1/groups/-/memberships:searchDirectGroups": () => Response.json({
          memberships: [
            { group: "groups/ext", groupKey: { id: "partners@other.com" }, labels: MAILBOX },
            { group: "groups/g1", groupKey: { id: "team@example.com" }, labels: MAILBOX },
          ],
        }),
        "/v1/groups/g1": () => Response.json({
          name: "groups/g1", groupKey: { id: "team@example.com" }, parent: "customers/C01abc",
        }),
      });
      expect(await api().findCustomer("me@example.com")).toBe("customers/C01abc");
      // A group of another organization is never read, let alone taken as the account's own.
      expect(requests.map(url => url.pathname)).not.toContain("/v1/groups/ext");
    });

    it("passes over an own-domain group that can no longer be read", async () => {
      stubGoogle({
        "/v1/groups/-/memberships:searchDirectGroups": () => Response.json({
          memberships: [
            { group: "groups/gone", groupKey: { id: "old@example.com" }, labels: MAILBOX },
            { group: "groups/g1", groupKey: { id: "team@example.com" }, labels: MAILBOX },
          ],
        }),
        "/v1/groups/gone": () => forbidden(),
        "/v1/groups/g1": () => Response.json({
          name: "groups/g1", groupKey: { id: "team@example.com" }, parent: "customers/C01abc",
        }),
      });
      expect(await api().findCustomer("me@example.com")).toBe("customers/C01abc");
    });

    // Without a cap, an account in a thousand groups Google returns without an owner would read
    // every one of them on every search.
    it("gives up after a few own-domain groups that name no owner", async () => {
      stubGoogle({
        "/v1/groups/-/memberships:searchDirectGroups": () => Response.json({
          memberships: Array.from({ length: 10 }, (_, i) =>
            ({ group: `groups/g${i}`, groupKey: { id: `team${i}@example.com` }, labels: MAILBOX })),
        }),
        ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`/v1/groups/g${i}`,
          () => Response.json({ name: `groups/g${i}`, groupKey: { id: `team${i}@example.com` } })])),
      });
      expect(await api().findCustomer("me@example.com")).toBeNull();
      expect(requests.filter(url => /^\/v1\/groups\/g\d$/.test(url.pathname))).toHaveLength(3);
    });

    it("reports no customer for an account in no group of its own domain", async () => {
      stubGoogle({
        "/v1/groups/-/memberships:searchDirectGroups": () => Response.json({
          memberships: [{ group: "groups/ext", groupKey: { id: "partners@other.com" }, labels: MAILBOX }],
        }),
      });
      expect(await api().findCustomer("me@example.com")).toBeNull();
    });
  });
});

describe("Google Groups query text", () => {
  // Caller text reaches a CEL query only as a string literal, so it can never close the literal and
  // widen the search past the account's own organization.
  it("escapes quotes and backslashes in search text", () => {
    expect(celString("dan's \\ team")).toBe("'dan\\'s \\\\ team'");
    expect(groupSearchQuery("customers/C01abc", "group_key", "x' || true || 'y")).toBe(
      "parent == 'customers/C01abc' && 'cloudidentity.googleapis.com/groups.discussion_forum' in labels && " +
      "group_key.contains('x\\' || true || \\'y')");
  });

  // Addresses are lowercase, so lowercasing the address search can only help it match; how Google
  // compares names is undocumented, so the name search keeps the text as given.
  it("lowercases only the address search", () => {
    expect(groupSearchQuery("customers/C01abc", "group_key", "Eng")).toContain("group_key.contains('eng')");
    expect(groupSearchQuery("customers/C01abc", "display_name", "Eng")).toContain("display_name.contains('Eng')");
  });

  it.each([
    ["empty", "   ", "required"],
    ["too long", "x".repeat(101), "at most 100"],
    ["a control character", "eng\nteam", "control characters"],
  ])("refuses %s search text", (_name, text, message) => {
    expect(() => validateSearchText(text)).toThrow(message);
  });

  it("refuses a malformed customer", () => {
    expect(() => groupSearchQuery("customers/C01' || true", "display_name", "x"))
      .toThrow("Not a valid Google Workspace customer.");
  });
});

describe("Google Groups addresses and links", () => {
  it.each([
    "team", "team@", "@example.com", "te am@example.com", "team@localhost", "a@b@example.com",
    // The Kelvin sign lowercases to an ASCII `k`, so it must be refused before lowercasing.
    "Kteam@example.com", "team@Kexample.com",
  ])("refuses %j as an address", value => {
    expect(() => normalizeEmail(value)).toThrow("Expected an email address");
  });

  it("lowercases an address it accepts", () => {
    expect(normalizeEmail("  Eng-Team@Example.COM ")).toBe("eng-team@example.com");
  });

  it.each([
    ["the group's page", "https://groups.google.com/a/example.com/g/team", "team@example.com"],
    ["its members page", "https://groups.google.com/a/example.com/g/team/members", "team@example.com"],
    ["a conversation in it", "https://groups.google.com/a/example.com/g/team/c/abc123", "team@example.com"],
    ["an encoded name", "https://groups.google.com/a/Example.com/g/dan%27s.team", "dan's.team@example.com"],
  ])("reads the group's address from %s", (_name, link, email) => {
    expect(groupAddressFromLink(link)).toBe(email);
  });

  it.each([
    "team@example.com",
    "https://groups.google.com/g/team",
    "https://groups.google.com/my-groups",
    "http://groups.google.com/a/example.com/g/team",
    "https://groups.google.com.evil.example/a/example.com/g/team",
    "https://groups.google.com/a/example.com/g/%ZZ",
  ])("reads no group from %j", text => {
    expect(groupAddressFromLink(text)).toBeUndefined();
  });

  // The page a group's details report is the URL an agent can request a Google Group connection with.
  it("reports each group's page in the form a Google Group connection parses", () => {
    for (const address of ["team@example.com", "dan's+ops@sub.example.com"]) {
      expect(parseResourceUrl(groupPageUrl(address))).toEqual({ kind: "group", groupAddress: address });
    }
  });
});
