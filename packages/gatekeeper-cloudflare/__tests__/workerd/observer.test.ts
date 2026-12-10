// The collaborator ACL: both verifyObserverAccess() and addObserver() require account-wide access for
// either binding: /queries?perPage=5 followed by /telemetry/keys. Only verification uses the
// observer's cache. These tests cover denials, errors whose outcome cannot be determined, and live
// connected-credential checks (account-wide vs Worker-only observers and legacy scope upgrades).

import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BILLING_SCOPES } from "../../src/oauth";
import {
  WORKER_ADMIN_GRANT,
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

  it("refuses a collaborator whose own credentials cannot", async () => {
    expect(await hooks.addObserver("deny", WORKER_PROPS, false)).toMatch(
      /does not have access to the bound Workers telemetry/,
    );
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
  it("allows only observers whose own credentials can read the account, even on a Worker binding", async () => {
    const { result, asked } = await hooks.verifyObserverAccess(
      "verify",
      WORKER_PROPS,
      { allowed: true, denied: false },
      [ACCOUNT_SUBRESOURCE],
    );

    expect(result).toEqual(["allowed"]);
    // The account itself is asked about, not the binding's Worker.
    expect(asked).toEqual({ allowed: [ACCOUNT_ID], denied: [ACCOUNT_ID] });
  });

  it("fails the whole call when an observer's access cannot be determined", async () => {
    const { result } = await hooks.verifyObserverAccess(
      "verify-explode",
      ACCOUNT_PROPS,
      { allowed: true, broken: "verifier exploded" },
      [ACCOUNT_SUBRESOURCE],
    );

    expect(result).toContain("verifier exploded");
  });

  it("refuses an ID it never reports without asking anyone", async () => {
    const { result, asked } = await hooks.verifyObserverAccess(
      "verify-unknown",
      ACCOUNT_PROPS,
      { observer: true },
      [ACCOUNT_SUBRESOURCE, `${ACCOUNT_SUBRESOURCE}/worker/${"a".repeat(32)}`],
    );

    expect(result).toContain("Not a Cloudflare Workers Observability subresource");
    expect(asked).toEqual({ observer: [] });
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

  it("describes an account binding with the account-wide URL", async () => {
    const described = await hooks.describeResource("describe-account", ACCOUNT_PROPS);

    expect(described.url).toBe(
      `https://dash.cloudflare.com/${ACCOUNT_ID}/workers-and-pages/observability`,
    );
    expect(described.title).toBe("Workers Observability");
    expect(described.suggestedBindingName).toBe("CLOUDFLARE_OBSERVABILITY");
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
      queries: 200,
      scopes: ["workers-observability.read"],
      allowed: true,
    },
    {
      name: "Worker binding, account-wide observer",
      props: WORKER_PROPS,
      queries: 200,
      scopes: ["workers-scripts.metadata_read"],
      allowed: true,
    },
    {
      name: "account binding, Worker-only observer",
      props: ACCOUNT_PROPS,
      queries: 403,
      scopes: ["workers-scripts.metadata_read"],
      allowed: false,
    },
    {
      name: "Worker binding, Worker-only observer",
      props: WORKER_PROPS,
      queries: 403,
      scopes: ["workers-scripts.metadata_read"],
      allowed: false,
    },
  ])("$name", async ({ name, props, queries, scopes, allowed }) => {
    const observer = env.USER_ACCOUNT.getByName(`observer-${name}`);
    await runInDurableObject(observer, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh");
      storage.kv.put("accessToken", { token: "observer-token", expires: Date.now() + 3_600_000 });
      storage.kv.put("grantedScopes", [...BILLING_SCOPES, "workers-observability.read", ...scopes]);
    });

    const paths: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname.split("/").at(-1)!;
      paths.push(path);
      return path === "queries" && queries === 403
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
    expect(paths).toEqual(
      allowed ? ["queries", "keys", "queries", "keys"] : ["queries", "queries"],
    );
  });

  it("does not cache HTTP 403 rate-limit (code 971) on telemetry probe as an observer denial (#1398.2)", async () => {
    const observer = env.USER_ACCOUNT.getByName("observer-403-971");
    await runInDurableObject(observer, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh");
      storage.kv.put("accessToken", { token: "observer-token", expires: Date.now() + 3_600_000 });
      storage.kv.put("grantedScopes", [
        ...BILLING_SCOPES,
        "workers-observability.read",
        "workers-scripts.metadata_read",
      ]);
    });

    let rateLimited = true;
    vi.stubGlobal("fetch", async () =>
      rateLimited
        ? Response.json({ success: false, errors: [{ code: 971, message: "Rate limited" }] }, { status: 403 })
        : Response.json({ success: true, result: [] }, { status: 200 }),
    );

    const error = await hooks.checkConnectedObserverError(
      "connected-403-971",
      ACCOUNT_PROPS,
      observer.id.toString(),
      [ACCOUNT_SUBRESOURCE],
    );
    expect(error).toMatch(/403/);

    // Because HTTP 403/971 is indeterminate rather than a cached denial, recovery succeeds immediately.
    rateLimited = false;
    await expect(
      hooks.checkConnectedObserver(
        "connected-403-971",
        ACCOUNT_PROPS,
        observer.id.toString(),
        [ACCOUNT_SUBRESOURCE],
      ),
    ).resolves.toEqual({ allowedObserverIds: ["observer"], admitted: true });
  });

  it("legacy workers-observability.read grant requests fresh Worker consent without interrupting a legacy account binding", async () => {
    const account = env.USER_ACCOUNT.getByName("legacy-consent");
    await runInDurableObject(account, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh");
      storage.kv.put("grantedScopes", [...BILLING_SCOPES, "workers-observability.read"]);
    });
    const id = account.id.toString();
    expect(await hooks.ensureResources(id, [WORKER_OBSERVABILITY_RESOURCE.urlPattern])).toEqual({
      url: expect.any(String),
    });
    const { url } = await hooks.ensureResources(id, [WORKER_OBSERVABILITY_RESOURCE.urlPattern]);
    expect(url).toBeDefined();
    const nonce = new URL(url!).pathname.split("/").at(-1)!;
    expect(await account.beginOAuthFlow(nonce)).toMatchObject({
      scopes: [...BILLING_SCOPES, "workers-observability.read", "workers-scripts.metadata_read"],
    });
  });

  it("reconnect() upgrades a legacy workers-observability.read grant without widening billing-only connections", async () => {
    const legacyAccount = env.USER_ACCOUNT.getByName("legacy-reconnect-upgrade");
    await runInDurableObject(legacyAccount, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh-legacy");
      storage.kv.put("grantedScopes", [...BILLING_SCOPES, "workers-observability.read"]);
    });
    const legacyReconnect = await hooks.reconnectUser(legacyAccount.id.toString());
    const legacyNonce = new URL(legacyReconnect.url).pathname.split("/").at(-1)!;
    expect(await legacyAccount.beginOAuthFlow(legacyNonce)).toMatchObject({
      scopes: [...BILLING_SCOPES, "workers-observability.read", "workers-scripts.metadata_read"],
    });

    const billingAccount = env.USER_ACCOUNT.getByName("billing-only-reconnect");
    await runInDurableObject(billingAccount, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh-billing");
      storage.kv.put("grantedScopes", [...BILLING_SCOPES]);
    });
    const billingReconnect = await hooks.reconnectUser(billingAccount.id.toString());
    const billingNonce = new URL(billingReconnect.url).pathname.split("/").at(-1)!;
    expect(await billingAccount.beginOAuthFlow(billingNonce)).toMatchObject({
      scopes: [...BILLING_SCOPES],
    });
  });

  it("rejects unknown resource types in ensureResources", async () => {
    const account = env.USER_ACCOUNT.getByName("reject-unknown-resource-grant");
    await runInDurableObject(account, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh-obs");
      storage.kv.put("grantedScopes", [
        ...BILLING_SCOPES,
        "workers-observability.read",
        "workers-scripts.metadata_read",
      ]);
    });
    const message = await hooks.ensureResourcesError(account.id.toString(), [
      "unsupported-cloudflare-resource",
    ]);
    expect(message).toMatch(/Unknown resource type/);
  });

  it("rejects unsupported/private resourceUrlPatterns in connectAccount while allowing supported Cloudflare patterns", async () => {
    const unknownErr = await hooks.connectAccountError("reject-unknown-resource", {
      resourceUrlPatterns: ["unsupported-cloudflare-resource"],
    });
    expect(unknownErr).toMatch(/Unknown resource type/);

    const adminErr = await hooks.connectAccountError("reject-private-admin", {
      resourceUrlPatterns: [WORKER_ADMIN_GRANT],
    });
    expect(adminErr).toMatch(/Unknown resource type/);

    const scriptErr = await hooks.connectAccountError("allow-worker-script", {
      resourceUrlPatterns: [WORKER_SCRIPT_RESOURCE.urlPattern],
    });
    expect(scriptErr).toBeNull();

    const obsErr = await hooks.connectAccountError("allow-legacy-obs", {
      resourceUrlPatterns: [WORKER_OBSERVABILITY_RESOURCE.urlPattern],
    });
    expect(obsErr).toBeNull();

    const omittedErr = await hooks.connectAccountError("allow-omitted");
    expect(omittedErr).toBeNull();
  });
});
