// The README read, run in workerd rather than Node: `request` asks for `redirect: "manual"`, an
// option workerd validates itself, and bounded reading pulls the body through a real
// `ReadableStream` reader. The sibling Node suite covers the rest of readReadme's behaviour.

import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubApi } from "../../src/github-api";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Fakes GitHub's README endpoint, refusing anything unauthenticated or off the API host. */
function fakeGitHub(readme: () => Response) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input instanceof Request ? input : String(input), init);
    const url = new URL(request.url);
    if (url.hostname !== "api.github.com" || request.headers.get("Authorization") !== "Bearer test-token") {
      return new Response(null, { status: 403 });
    }
    return url.pathname === "/repos/owner/repo/readme" ? readme() : new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  return { api: new GitHubApi(async () => "test-token"), fetch };
}

describe("README fetch in workerd", () => {
  it("accepts the redirect mode and returns authenticated README text", async () => {
    const { api, fetch } = fakeGitHub(() => new Response("# Runtime README\n"));
    expect(await api.readReadme("owner", "repo")).toBe("# Runtime README\n");
    expect(fetch.mock.calls[0]?.[1]?.redirect).toBe("manual");
  });

  it("does not follow a redirect to another host", async () => {
    const { api, fetch } = fakeGitHub(() => new Response(null, {
      status: 302, headers: { Location: "https://other.example/private-content" },
    }));
    await expect(api.readReadme("owner", "repo")).rejects.toMatchObject({ status: 302 });
    expect(fetch).toHaveBeenCalledOnce();
  });
});
