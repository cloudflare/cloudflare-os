// The collaborator ACL: both verifyObserverAccess() and addObserver() require account-wide access for
// either binding: GET /workers/domains followed by POST /telemetry/keys. Only verification uses the
// observer's cache. These tests cover denials, errors whose outcome cannot be determined, and live
// connected-credential checks (account-wide vs Worker-only observers and legacy scope upgrades).

import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BILLING_SCOPES } from "../../src/oauth";
import {
  ACCOUNT_OBSERVABILITY_RESOURCE,
  WORKER_ADMIN_GRANT,
  WORKER_EDITOR_GRANT,
  WORKER_OBSERVABILITY_RESOURCE,
  WORKER_SCRIPT_RESOURCE,
} from "../../src/resources";
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const WORKER_PROPS = { userObjectId: "user-1", accountId: ACCOUNT_ID, workerName: "api-worker" };
const ACCOUNT_PROPS = { userObjectId: "user-1", accountId: ACCOUNT_ID };
const ACCOUNT_SUBRESOURCE = `account/${ACCOUNT_ID}`;

// Each case gets its own facet name: a facet is cached per name, so reusing one would silently reuse
// the first case's props.
const hooks = env.TEST_HOOKS.getByName("hooks");

afterEach(() => vi.unstubAllGlobals());

describe("addObserver", () => {
  it("admits a collaborator whose own credentials can read the binding", async () => {
    expect(await hooks.addObserver("admit", WORKER_PROPS, true)).toBeNull();
  });


  it("refuses rather than admits when the verification itself fails", async () => {
    // The dangerous direction: a 5xx or transport failure must not become "allowed". It surfaces as
    // an error, so sharing fails loudly instead of silently granting access.
    const message = await hooks.addObserver("explode", WORKER_PROPS, "verifier exploded");

    expect(message).not.toBeNull();
    expect(message).toContain("verifier exploded");
  });
});

describe("verifyObserverAccess", () => {

  it("fails the whole call when an observer's access cannot be determined", async () => {
    const { result } = await hooks.verifyObserverAccess(
      "verify-explode",
      ACCOUNT_PROPS,
      { allowed: true, broken: "verifier exploded" },
      [ACCOUNT_SUBRESOURCE],
    );

    expect(result).toContain("verifier exploded");
  });

});

describe("resource description", () => {
  it("describes a Worker binding with its Worker-scoped dashboard URL", async () => {
    const described = await hooks.describeResource("describe-worker", WORKER_PROPS);

    expect(described.url).toBe(
      `https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/api-worker/production/observability`,
    );
    expect(described.title).toBe("api-worker observability");
    expect(described.suggestedBindingName).toBe("WORKER_OBSERVABILITY");
  });

});

describe("read-only enforcement", () => {
  it("refuses to apply an action", async () => {
    expect(await hooks.applyActionMessage("apply", WORKER_PROPS)).toContain("read-only");
  });
});

describe("observer checks with connected credentials", () => {
  it.each([
    {
      name: "account binding, account-wide observer",
      props: ACCOUNT_PROPS,
      domains: 200,
      scopes: ["workers-observability.read", "workers-scripts.metadata_read"],
      allowed: true,
      expectedPaths: ["domains", "keys", "domains", "keys"],
    },
    {
      name: "Worker binding, account-wide observer",
      props: WORKER_PROPS,
      domains: 200,
      scopes: ["workers-observability.read", "workers-scripts.metadata_read"],
      allowed: true,
      expectedPaths: ["domains", "keys", "domains", "keys"],
    },
    {
      name: "account binding, Worker-only observer",
      props: ACCOUNT_PROPS,
      domains: 403,
      scopes: ["workers-observability.read", "workers-scripts.metadata_read"],
      allowed: false,
      expectedPaths: ["domains", "domains"],
    },
    {
      name: "Worker binding, Worker-only observer",
      props: WORKER_PROPS,
      domains: 403,
      scopes: ["workers-observability.read", "workers-scripts.metadata_read"],
      allowed: false,
      expectedPaths: ["domains", "domains"],
    },
  ])("$name", async ({ name, props, domains, scopes, allowed, expectedPaths }) => {
    const observer = env.USER_ACCOUNT.getByName(`observer-${name}`);
    await runInDurableObject(observer, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh");
      storage.kv.put("accessToken", { token: "observer-token", expires: Date.now() + 3_600_000 });
      storage.kv.put("grantedScopes", [...BILLING_SCOPES, ...scopes]);
    });

    const paths: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname.split("/").at(-1)!;
      paths.push(path);
      return path === "domains" && domains === 403
        ? Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 })
        : Response.json({ success: true, result: [] });
    });

    const { allowedObserverIds, admitted } = await hooks.checkConnectedObserver(
      `connected-${name}`,
      props,
      observer.id.toString(),
      [ACCOUNT_SUBRESOURCE],
    );
    expect({ allowedObserverIds, admitted }).toEqual({
      allowedObserverIds: allowed ? ["observer"] : [],
      admitted: allowed,
    });
    expect(paths).toEqual(expectedPaths);
  });

  it("legacy workers-observability.read-only observer is denied by verifyObserverAccess and surfaces Workers Metadata Read re-auth guidance in addObserver", async () => {
    const observer = env.USER_ACCOUNT.getByName("observer-legacy-metadata-stepup");
    await runInDurableObject(observer, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh");
      storage.kv.put("accessToken", { token: "observer-token", expires: Date.now() + 3_600_000 });
      storage.kv.put("grantedScopes", [...BILLING_SCOPES, "workers-observability.read"]);
    });

    const paths: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      paths.push(new URL(url).pathname.split("/").at(-1)!);
      return Response.json({ success: true, result: [] });
    });

    const errorMessage = await hooks.checkConnectedObserverError(
      "connected-legacy-metadata-stepup",
      ACCOUNT_PROPS,
      observer.id.toString(),
      [ACCOUNT_SUBRESOURCE],
    );
    expect(errorMessage).toMatch(/workers-scripts\.metadata_read/);
    expect(errorMessage).toMatch(/Re-authenticate/i);
    expect(paths).toEqual([]);

    const [cachedAllowed] = await observer.checkTelemetryAccess([ACCOUNT_ID]);
    expect(cachedAllowed).toBe(false);
    expect(paths).toEqual([]);
  });


  it("legacy workers-observability.read grant requests fresh Worker consent without interrupting a legacy account binding", async () => {
    const account = env.USER_ACCOUNT.getByName("legacy-consent");
    await runInDurableObject(account, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh");
      storage.kv.put("accessToken", {
        token: "cached-legacy-token",
        expires: Date.now() + 3_600_000,
      });
      storage.kv.put("grantedScopes", [...BILLING_SCOPES, "workers-observability.read"]);
    });
    const fetchSpy = vi.fn(async () => {
      throw new Error("Unexpected live OAuth refresh during cached-token ensureResources test");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const id = account.id.toString();
    expect(await hooks.ensureResources(id, [ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern])).toEqual({});
    const { url } = await hooks.ensureResources(id, [WORKER_OBSERVABILITY_RESOURCE.urlPattern]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(url).toBeDefined();
    const nonce = new URL(url!).pathname.split("/").at(-1)!;
    expect(await account.beginOAuthFlow(nonce)).toMatchObject({
      scopes: [...BILLING_SCOPES, "workers-observability.read", "workers-scripts.metadata_read"],
    });
  });


  it("accepts WORKER_ADMIN_GRANT in ensureResources and requests full Worker creation scopes", async () => {
    const account = env.USER_ACCOUNT.getByName("accept-worker-admin-grant");
    const { url } = await hooks.ensureResources(account.id.toString(), [WORKER_ADMIN_GRANT]);
    expect(url).toBeDefined();
    const nonce = new URL(url!).pathname.split("/").at(-1)!;
    expect(await account.beginOAuthFlow(nonce)).toMatchObject({
      scopes: [
        ...BILLING_SCOPES,
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
        "workers-scripts.admin",
      ],
    });
  });


  it("re-checks scopes after refreshing an expired token in ensureResources (1398-P17-2)", async () => {
    const account = env.USER_ACCOUNT.getByName("ensure-resources-narrowed-refresh");
    await runInDurableObject(account, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh-narrow");
      storage.kv.put("accessToken", { token: "expired-tok", expires: Date.now() - 60_000 });
      storage.kv.put("grantedScopes", [
        ...BILLING_SCOPES,
        "workers-observability.read",
        "workers-scripts.metadata_read",
      ]);
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) {
          return Response.json({
            access_token: "fresh-narrow-tok",
            refresh_token: "refresh-narrow-2",
            expires_in: 3600,
            scope: [...BILLING_SCOPES, "workers-observability.read"].join(" "),
          });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }),
    );

    const { url } = await hooks.ensureResources(account.id.toString(), [
      WORKER_OBSERVABILITY_RESOURCE.urlPattern,
    ]);
    expect(url).toBeDefined();
    const nonce = new URL(url!).pathname.split("/").at(-1)!;
    expect(await account.beginOAuthFlow(nonce)).toMatchObject({
      scopes: [...BILLING_SCOPES, "workers-observability.read", "workers-scripts.metadata_read"],
    });
  });

  it("keeps Worker script consent read-only by default and upgrades to Workers Editor via WORKER_EDITOR_GRANT without requesting Admin (Pass 7 Finding 2)", async () => {
    const freshAccount = env.USER_ACCOUNT.getByName("ensure-resources-fresh-worker-ro");
    const freshRes = await hooks.ensureResources(freshAccount.id.toString(), [
      WORKER_SCRIPT_RESOURCE.urlPattern,
    ]);
    expect(freshRes.url).toBeDefined();
    const freshFlow = await freshAccount.beginOAuthFlow(
      new URL(freshRes.url!).pathname.split("/").at(-1)!,
    );
    expect(freshFlow).not.toBeNull();
    expect(freshFlow!.scopes).toContain("workers-scripts.metadata_read");
    expect(freshFlow!.scopes).toContain("workers-scripts.content_read");
    expect(freshFlow!.scopes).not.toContain("workers-scripts.edit");
    expect(freshFlow!.scopes).not.toContain("workers-scripts.admin");

    const account = env.USER_ACCOUNT.getByName("ensure-resources-legacy-ro-to-editor");
    await runInDurableObject(account, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh-ro");
      storage.kv.put("accessToken", { token: "tok-ro", expires: Date.now() + 600_000 });
      storage.kv.put("grantedScopes", [
        ...BILLING_SCOPES,
        "workers-scripts.metadata_read",
        "workers-scripts.content_read",
      ]);
    });

    // Existing read-only connection already satisfies WORKER_SCRIPT_RESOURCE without re-prompting.
    expect(
      await hooks.ensureResources(account.id.toString(), [WORKER_SCRIPT_RESOURCE.urlPattern]),
    ).toEqual({});

    // Explicit step-up via WORKER_EDITOR_GRANT upgrades to Workers Editor without requesting Admin.
    const { url } = await hooks.ensureResources(account.id.toString(), [WORKER_EDITOR_GRANT]);
    expect(url).toBeDefined();
    const nonce = new URL(url!).pathname.split("/").at(-1)!;
    const flow = await account.beginOAuthFlow(nonce);
    expect(flow).not.toBeNull();
    expect(flow!.scopes).toContain("workers-scripts.edit");
    expect(flow!.scopes).toContain("workers-scripts.metadata_read");
    expect(flow!.scopes).toContain("workers-scripts.content_read");
    expect(flow!.scopes).not.toContain("workers-scripts.admin");
  });

  it("preserves existing OAuth scopes during ensureResources and reconnect without broadening Editor-only grants to content_read (Pass 39 Finding 2)", async () => {
    const account = env.USER_ACCOUNT.getByName("ensure-resources-editor-no-content-read");
    await runInDurableObject(account, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh-editor");
      storage.kv.put("accessToken", { token: "tok-editor", expires: Date.now() + 600_000 });
      storage.kv.put("grantedScopes", [
        ...BILLING_SCOPES,
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
      ]);
    });

    const hooks = env.TEST_HOOKS.getByName("observer-test");

    // Step-up from Editor-only to Admin must add workers-scripts.admin without adding content_read
    const adminStepUp = await hooks.ensureResources(account.id.toString(), [WORKER_ADMIN_GRANT]);
    expect(adminStepUp.url).toBeDefined();
    const adminNonce = new URL(adminStepUp.url!).pathname.split("/").at(-1)!;
    const adminFlow = await account.beginOAuthFlow(adminNonce);
    expect(adminFlow).not.toBeNull();
    expect(adminFlow!.scopes).toContain("workers-scripts.metadata_read");
    expect(adminFlow!.scopes).toContain("workers-scripts.edit");
    expect(adminFlow!.scopes).toContain("workers-scripts.admin");
    expect(adminFlow!.scopes).not.toContain("workers-scripts.content_read");

    // Reconnect on an Editor-only account must also preserve existing scopes without adding content_read
    const reconnectRes = await hooks.reconnectUser(account.id.toString());
    const reconnectNonce = new URL(reconnectRes.url).pathname.split("/").at(-1)!;
    const reconnectFlow = await account.beginOAuthFlow(reconnectNonce);
    expect(reconnectFlow).not.toBeNull();
    expect(reconnectFlow!.scopes).toContain("workers-scripts.metadata_read");
    expect(reconnectFlow!.scopes).toContain("workers-scripts.edit");
    expect(reconnectFlow!.scopes).not.toContain("workers-scripts.content_read");
    expect(reconnectFlow!.scopes).not.toContain("workers-scripts.admin");
  });
});
