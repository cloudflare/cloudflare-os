import { afterEach, expect, it, vi } from "vitest";
import { fetchIdentity, listAccounts, listAccountsResult } from "../src/cloudflare-api";
import { CloudflareTransportError } from "../src/cloudflare-client";

const TOKEN = "test-token";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** One `/accounts` page, shaped like Cloudflare's envelope. */
function page(names: string[], perPage: number, totalCount?: number): Response {
  return Response.json({
    success: true,
    errors: [],
    messages: [],
    result: names.map((name) => ({ id: `${name}-id`, name })),
    result_info: { page: 1, per_page: perPage, count: names.length, total_count: totalCount },
  });
}

function names(count: number, offset = 0): string[] {
  return Array.from({ length: count }, (_, index) => `account-${offset + index}`);
}

it("walks every page rather than stopping at the provider's default page size", async () => {
  // `/accounts` defaults to 20 per page, so an unpaginated GET silently hides the rest: the accounts
  // beyond the first page could not be selected, and searching for one found nothing.
  const urls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      urls.push(input instanceof Request ? input.url : String(input));
      return urls.length === 1 ? page(names(50), 50, 62) : page(names(12, 50), 50, 62);
    }),
  );

  const accounts = await listAccounts(TOKEN);

  expect(accounts).toHaveLength(62);
  expect(accounts.at(-1)).toEqual({ accountId: "account-61-id", accountName: "account-61" });
  expect(urls[0]).toContain("page=1");
  expect(urls[0]).toContain("per_page=50");
  expect(urls[1]).toContain("page=2");
});





it("caps the walk so a misbehaving provider cannot loop forever", async () => {
  // Every page is full and the total is never reached, which without a cap is an infinite walk.
  const fetchSpy = vi.fn(async () => page(names(50), 50, 100_000));
  vi.stubGlobal("fetch", fetchSpy);

  await listAccounts(TOKEN);

  expect(fetchSpy).toHaveBeenCalledTimes(10);
});



it("propagates non-JSON WAF/proxy 401/403 and rate-limited 403 on page 1 instead of returning empty", async () => {
  for (const status of [401, 403]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>WAF blocked</html>", { status })),
    );
    await expect(listAccounts(TOKEN)).rejects.toThrow();
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json(
        { success: false, errors: [{ code: 971, message: "Rate limit exceeded" }] },
        { status: 403 },
      ),
    ),
  );
  await expect(listAccounts(TOKEN)).rejects.toThrow();
});

it("surfaces routing failures (including nested 7003 under 10000) in listAccounts instead of returning empty (1398-P15-2)", async () => {
  for (const errors of [
    [
      {
        code: 10000,
        message: "Authentication error",
        error_chain: [{ code: 7003, message: "Could not route to /accounts" }],
      },
    ],
    [{ code: 7003, message: "Could not route to /accounts" }],
    [{ code: 7000, message: "No route for that URI" }],
  ]) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ success: false, errors }, { status: 403 })),
    );
    await expect(listAccounts(TOKEN)).rejects.toThrow();
  }
});
it("propagates indeterminate first-page failures instead of pretending the user has no accounts (#1398.3)", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new TypeError("network unreachable");
    }),
  );
  await expect(listAccounts(TOKEN)).rejects.toThrow(CloudflareTransportError);
  await expect(listAccounts(TOKEN)).rejects.toThrow(/transport failed \(network_error\)/);

  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("unavailable", { status: 503 })),
  );
  await expect(listAccounts(TOKEN)).rejects.toThrow(/503/);
});

it("fails closed on malformed /user response in strict mode and returns null in lenient mode", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        success: true,
        errors: [],
        messages: [],
        result: { id: "   ", email: "user@example.com" },
      }),
    ),
  );

  expect(await fetchIdentity(TOKEN)).toBeNull();
  await expect(fetchIdentity(TOKEN, { failClosedOnTransientError: true })).rejects.toThrow(
    /no usable identity/,
  );

  // Missing or blank email must also be rejected rather than manufacturing email: "" (1398-P19-3).
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        success: true,
        errors: [],
        messages: [],
        result: { id: "cf-user-only-id" },
      }),
    ),
  );
  expect(await fetchIdentity(TOKEN)).toBeNull();
  await expect(fetchIdentity(TOKEN, { failClosedOnTransientError: true })).rejects.toThrow(
    /no usable identity/,
  );

  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        success: true,
        errors: [],
        messages: [],
        result: { id: "cf-user-blank-email", email: "   " },
      }),
    ),
  );
  expect(await fetchIdentity(TOKEN)).toBeNull();
  await expect(fetchIdentity(TOKEN, { failClosedOnTransientError: true })).rejects.toThrow(
    /no usable identity/,
  );
});



it("surfaces mid-walk transport errors and preserves incompleteError for account search callers (1398-P22-1)", async () => {
  let call = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      call++;
      if (call === 1) return page(names(50), 50, 99);
      throw new TypeError("socket reset mid-pagination");
    }),
  );
  await expect(listAccounts(TOKEN)).rejects.toThrow(CloudflareTransportError);

  call = 0;
  const partial = await listAccountsResult(TOKEN);
  expect(partial.accounts).toHaveLength(50);
  expect(partial.incompleteError).toBeInstanceOf(CloudflareTransportError);
  expect((partial.incompleteError as CloudflareTransportError).message).not.toContain(
    "socket reset mid-pagination",
  );
});

