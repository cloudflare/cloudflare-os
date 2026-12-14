// Both verifyObserverAccess() and addObserver() require account-wide access for either binding:
// /queries?perPage=5 followed by /telemetry/keys. Only verification uses the observer's cache.
// These tests cover denials and errors whose outcome cannot be determined.

import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BILLING_SCOPES } from "../../src/oauth";
import { ACCOUNT_OBSERVABILITY_RESOURCE, WORKER_OBSERVABILITY_RESOURCE } from "../../src/resources";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const WORKER_PROPS = { userObjectId: "user-1", accountId: ACCOUNT_ID, workerName: "api-worker" };
const ACCOUNT_PROPS = { userObjectId: "user-1", accountId: ACCOUNT_ID };
const ACCOUNT_SUBRESOURCE = `account/${ACCOUNT_ID}`;

// Each case gets its own facet name: a facet is cached per name, so reusing one would silently reuse
// the first case's props.
const hooks = env.TEST_HOOKS.getByName("hooks");

afterEach(() => vi.unstubAllGlobals());

describe("observer checks with connected credentials", () => {
  const upgradedScopes = ["workers-observability.read", "workers-scripts.metadata_read"];

  it.each([
    { name: "account binding, account-wide observer", props: ACCOUNT_PROPS, queries: 200, scopes: ["workers-observability.read"] },
    { name: "Worker binding, account-wide observer", props: WORKER_PROPS, queries: 200, scopes: upgradedScopes },
    { name: "account binding, Worker-only observer", props: ACCOUNT_PROPS, queries: 403, scopes: upgradedScopes },
    { name: "Worker binding, Worker-only observer", props: WORKER_PROPS, queries: 403, scopes: upgradedScopes },
    { name: "Worker binding, billing-only observer", props: WORKER_PROPS, queries: undefined, scopes: [] },
    { name: "Worker binding, metadata-only observer", props: WORKER_PROPS, queries: undefined, scopes: ["workers-scripts.metadata_read"] },
  ])("$name", async ({ name, props, queries, scopes }) => {
    const observer = env.USER_ACCOUNT.getByName(name);
    await runInDurableObject(observer, async (_account, { storage }) => {
      storage.kv.put("refreshToken", "refresh");
      storage.kv.put("accessToken", { token: "observer-token", expires: Date.now() + 3_600_000 });
      storage.kv.put("grantedScopes", [...BILLING_SCOPES, ...scopes]);
    });
    const paths: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname.split("/").at(-1)!;
      paths.push(path);
      return path === "queries" && queries === 403
        ? Response.json({ success: false, errors: [{ code: 10000 }] }, { status: 403 })
        : Response.json({ success: true, result: [] });
    });

    const allowed = queries === 200;
    expect(await hooks.checkConnectedObserver(name, props, observer.id.toString(), [ACCOUNT_SUBRESOURCE]))
      .toEqual({ allowedObserverIds: allowed ? ["observer"] : [], admitted: allowed });
    expect(paths).toEqual(allowed ? ["queries", "keys", "queries", "keys"]
      : queries === 403 ? ["queries", "queries"] : []);
  });
});

it("requests fresh Worker consent without interrupting a legacy account binding", async () => {
  const account = env.USER_ACCOUNT.getByName("legacy-consent");
  await runInDurableObject(account, async (_account, { storage }) => {
    storage.kv.put("refreshToken", "refresh");
    storage.kv.put("grantedScopes", [...BILLING_SCOPES, "workers-observability.read"]);
  });
  const id = account.id.toString();

  expect(await hooks.ensureResources(id, [ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern])).toEqual({});
  const { url } = await hooks.ensureResources(id, [WORKER_OBSERVABILITY_RESOURCE.urlPattern]);
  expect(url).toBeDefined();
  const nonce = new URL(url!).pathname.split("/").at(-1)!;
  expect(await account.beginOAuthFlow(nonce)).toMatchObject({
    scopes: [...BILLING_SCOPES, "workers-observability.read", "workers-scripts.metadata_read"],
  });
});

describe("addObserver", () => {
  it("admits a collaborator whose own credentials can read the binding", async () => {
    expect(await hooks.addObserver("admit", WORKER_PROPS, true)).toBeNull();
  });

  it("refuses a collaborator whose own credentials cannot", async () => {
    expect(await hooks.addObserver("deny", WORKER_PROPS, false))
      .toMatch(/does not have access to the bound Workers telemetry/);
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
    const { result, asked } = await hooks.verifyObserverAccess("verify",
      WORKER_PROPS, { allowed: true, denied: false }, [ACCOUNT_SUBRESOURCE]);

    expect(result).toEqual(["allowed"]);
    // The account itself is asked about, not the binding's Worker.
    expect(asked).toEqual({ allowed: [ACCOUNT_ID], denied: [ACCOUNT_ID] });
  });

  it("fails the whole call when an observer's access cannot be determined", async () => {
    const { result } = await hooks.verifyObserverAccess("verify-explode",
      ACCOUNT_PROPS, { allowed: true, broken: "verifier exploded" }, [ACCOUNT_SUBRESOURCE]);

    expect(result).toContain("verifier exploded");
  });

  it("refuses an ID it never reports without asking anyone", async () => {
    const { result, asked } = await hooks.verifyObserverAccess("verify-unknown", ACCOUNT_PROPS,
      { observer: true }, [ACCOUNT_SUBRESOURCE, `${ACCOUNT_SUBRESOURCE}/worker/${"a".repeat(32)}`]);

    expect(result).toContain("Not a Cloudflare Workers Observability subresource");
    expect(asked).toEqual({ observer: [] });
  });
});

describe("resource description", () => {
  it("describes a Worker binding with its Worker-scoped dashboard URL", async () => {
    const described = await hooks.describeResource("describe-worker", WORKER_PROPS);

    expect(described.url).toBe(
      `https://dash.cloudflare.com/${ACCOUNT_ID}/workers/services/view/api-worker/production/observability`);
    expect(described.title).toBe("api-worker observability");
    expect(described.suggestedBindingName).toBe("WORKER_OBSERVABILITY");
  });

  it("describes an account binding with the account-wide URL", async () => {
    const described = await hooks.describeResource("describe-account", ACCOUNT_PROPS);

    expect(described.url)
      .toBe(`https://dash.cloudflare.com/${ACCOUNT_ID}/workers-and-pages/observability`);
    expect(described.title).toBe("Workers Observability");
    expect(described.suggestedBindingName).toBe("CLOUDFLARE_OBSERVABILITY");
  });
});

describe("read-only enforcement", () => {
  it("refuses to apply an action", async () => {
    expect(await hooks.applyActionMessage("apply", WORKER_PROPS)).toContain("read-only");
  });
});
