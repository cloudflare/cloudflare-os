import { describe, it, expect, vi, afterEach } from "vitest";
import { checkDriveFilesPreflight } from "../src/preflight";

function mockFetch(handler: (url: string) => Response) {
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => handler(String(input))));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("checkDriveFilesPreflight", () => {
  it("resolves direct users, domains, anyone, and denials with shareUrl", async () => {
    mockFetch(() =>
      new Response(JSON.stringify({
        permissions: [
          { id: "p1", type: "user", role: "reader", emailAddress: "Alice@Cloudflare.com" },
          { id: "p2", type: "domain", role: "reader", domain: "partner.dev" },
        ],
      }), { status: 200 }),
    );

    const res = await checkDriveFilesPreflight(
      "tok",
      ["file-1"],
      ["alice@cloudflare.com", "bob@partner.dev", "pjones@cloudflare.com"],
      "https://docs.google.com/document/d/file-1/edit",
    );

    expect(res["alice@cloudflare.com"]).toEqual({ status: "allowed" });
    expect(res["bob@partner.dev"]).toEqual({ status: "allowed" });
    expect(res["pjones@cloudflare.com"]).toEqual({
      status: "denied",
      reason: "Not shared with this person in Google Drive.",
      shareUrl: "https://docs.google.com/document/d/file-1/edit",
    });
  });

  it("returns unknown on Viewer 403 so it never falsely blocks sharing", async () => {
    mockFetch(() => new Response("Forbidden", { status: 403 }));

    const res = await checkDriveFilesPreflight("tok", ["file-1"], ["pjones@cloudflare.com"]);
    expect(res["pjones@cloudflare.com"]).toEqual({ status: "unknown" });
  });

  it("returns unknown (not denied) when an unexpanded group permission is present", async () => {
    mockFetch(() =>
      new Response(JSON.stringify({
        permissions: [{ id: "g1", type: "group", role: "reader", emailAddress: "eng@cloudflare.com" }],
      }), { status: 200 }),
    );

    const res = await checkDriveFilesPreflight("tok", ["file-1"], ["pjones@cloudflare.com"]);
    expect(res["pjones@cloudflare.com"]).toEqual({ status: "unknown" });
  });

  it("combines multiple subresource files using worst-case (denied > unknown > allowed)", async () => {
    mockFetch((url) => {
      if (url.includes("/file-1/")) {
        return new Response(JSON.stringify({
          permissions: [{ id: "a1", type: "anyone", role: "reader" }],
        }), { status: 200 });
      }
      return new Response(JSON.stringify({
        permissions: [{ id: "u1", type: "user", role: "owner", emailAddress: "owner@cloudflare.com" }],
      }), { status: 200 });
    });

    const res = await checkDriveFilesPreflight(
      "tok",
      ["file-1", "file-2"],
      ["pjones@cloudflare.com", "owner@cloudflare.com"],
    );
    expect(res["owner@cloudflare.com"]).toEqual({ status: "allowed" });
    expect(res["pjones@cloudflare.com"]?.status).toBe("denied");
  });

  it("ignores non-email prototype keys and validates fileId via DriveApi", async () => {
    mockFetch(() =>
      new Response(JSON.stringify({
        permissions: [{ id: "a1", type: "anyone", role: "reader" }],
      }), { status: 200 }),
    );

    const res = await checkDriveFilesPreflight(
      "tok",
      ["file-1"],
      ["__proto__", "constructor", "alice@cloudflare.com"],
    );
    expect(Object.keys(res)).toEqual(["alice@cloudflare.com"]);
    expect(res["alice@cloudflare.com"]).toEqual({ status: "allowed" });

    await expect(
      checkDriveFilesPreflight("tok", ["../evil"], ["alice@cloudflare.com"]),
    ).rejects.toThrow();
  });
});
