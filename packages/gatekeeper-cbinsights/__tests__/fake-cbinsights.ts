/**
 * Fake CB Insights API v2 server for workerd tests. Intercepts `globalThis.fetch` for requests
 * aimed at `https://api.cbinsights.com` and simulates `/v2/authorize`, `/v2/credits`,
 * `/v2/organizations`, `/v2/firmographics`, all `/v2/organizations/{orgId}/*` endpoints,
 * `/v2/chatcbi`, and `/v2/cbirag`.
 */

import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { failure, unwrap } from "@gadgets/gatekeeper-kit/testing";
import type { TestHooks } from "./worker";

export { failure, unwrap };

export type FakeClient = {
  clientId: string;
  clientSecret: string;
  creditsRemaining?: number;
  quotaCredits?: number;
};

export const TEAM_A: FakeClient = {
  clientId: "team-alpha-client",
  clientSecret: "alpha-secret-001",
  creditsRemaining: 1420,
  quotaCredits: 5000,
};

export const TEAM_B: FakeClient = {
  clientId: "team-beta-client",
  clientSecret: "beta-secret-002",
  creditsRemaining: 300,
  quotaCredits: 1000,
};

function base64UrlJson(obj: unknown): string {
  return btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Encodes a fake JWT with a numeric `exp` claim (seconds since epoch). */
export function makeFakeJwt(clientId: string, expSeconds: number, seq = 1): string {
  return `${base64UrlJson({ alg: "HS256", typ: "JWT" })}.${base64UrlJson({ sub: clientId, exp: expSeconds, seq })}.sig`;
}

export type RecordedCall = {
  method: string;
  path: string;
  body: unknown;
  authorization: string | null;
};

export class FakeCbiApi {
  readonly calls: RecordedCall[] = [];
  readonly #clients = new Map<string, FakeClient>();
  readonly #tokens = new Map<string, { clientId: string; revoked?: boolean }>();
  #tokenSeq = 0;

  /** Optional per-path status override for fault injection (`"POST /v2/firmographics"` -> 424). */
  readonly failNext = new Map<string, { status: number; body?: unknown }>();
  /** Persistent failure for a given client's `/v2/authorize` or `/v2/credits`. */
  readonly revokedClients = new Set<string>();
  /** Force the next call with a given token to return 401 once (simulating early JWT expiry). */
  readonly expireNextTokenOnce = new Set<string>();

  constructor(clients: FakeClient[] = [TEAM_A, TEAM_B]) {
    for (const c of clients) {
      this.#clients.set(c.clientId, { ...c });
    }
  }

  addClient(client: FakeClient): void {
    this.#clients.set(client.clientId, { ...client });
  }

  /** Registers an already-minted token (used by `seedAccount`). */
  registerToken(token: string, clientId: string): void {
    this.#tokens.set(token, { clientId });
  }

  count(pattern: RegExp): number {
    return this.calls.filter(c => pattern.test(`${c.method} ${c.path}`)).length;
  }

  install(): this {
    const realFetch = globalThis.fetch.bind(globalThis);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      if (!url.startsWith("https://api.cbinsights.com/")) {
        return realFetch(input, init);
      }
      const parsed = new URL(url);
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      const authorization = headers.get("Authorization");
      let body: unknown = undefined;
      if (init?.body && typeof init.body === "string") {
        try {
          body = JSON.parse(init.body);
        } catch {
          body = init.body;
        }
      }
      this.calls.push({ method, path: parsed.pathname, body, authorization });
      return this.#handle(method, parsed.pathname, body, authorization);
    });
    return this;
  }

  #json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
    return new Response(JSON.stringify(data), {
      status,
      headers: { "Content-Type": "application/json", ...extraHeaders },
    });
  }

  #handle(method: string, path: string, body: unknown, authorization: string | null): Response {
    const key = `${method} ${path}`;
    const injected = this.failNext.get(key);
    if (injected) {
      this.failNext.delete(key);
      return this.#json(injected.body ?? { message: `Injected HTTP ${injected.status}` }, injected.status);
    }

    // POST /v2/authorize
    if (method === "POST" && path === "/v2/authorize") {
      const { clientId, clientSecret } = (body ?? {}) as { clientId?: string; clientSecret?: string };
      const client = clientId ? this.#clients.get(clientId) : undefined;
      if (!client || client.clientSecret !== clientSecret || this.revokedClients.has(client.clientId)) {
        return this.#json({ message: "Invalid clientId or clientSecret" }, 401);
      }
      const token = makeFakeJwt(client.clientId, Math.floor(Date.now() / 1000) + 3600, ++this.#tokenSeq);
      this.#tokens.set(token, { clientId: client.clientId });
      return this.#json({ token });
    }

    // All other endpoints require Bearer auth
    const token = authorization?.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : null;
    const tokenInfo = token ? this.#tokens.get(token) : undefined;
    if (!token || !tokenInfo || tokenInfo.revoked || this.revokedClients.has(tokenInfo.clientId)) {
      return this.#json({ message: "Unauthorized" }, 401);
    }
    if (this.expireNextTokenOnce.has(token)) {
      this.expireNextTokenOnce.delete(token);
      return this.#json({ message: "Token expired" }, 401);
    }

    const client = this.#clients.get(tokenInfo.clientId)!;

    // GET /v2/credits (free)
    if (method === "GET" && path === "/v2/credits") {
      return this.#json({
        asOf: "2026-04-20T00:00:00Z",
        contract: {
          contractActive: true,
          creditsRemaining: client.creditsRemaining ?? 1000,
          quotaCredits: client.quotaCredits ?? 5000,
          periodStart: "2026-01-01",
          periodEnd: "2026-12-31",
        },
      });
    }

    // POST /v2/organizations (free)
    if (method === "POST" && path === "/v2/organizations") {
      const criteria = (body ?? {}) as { names?: string[]; urls?: string[] };
      if (criteria.names?.includes("NoMatchCo")) {
        return this.#json({ orgs: [], totalHits: 0, totalHitsRelation: "eq" });
      }
      return this.#json({
        orgs: [
          {
            orgId: 42001,
            name: criteria.names?.[0] ?? "Acme Robotics",
            url: criteria.urls?.[0] ?? "https://acmerobotics.example",
            country: "United States",
            city: "San Francisco",
            status: "Active",
          },
        ],
        totalHits: 1,
        totalHitsRelation: "eq",
      });
    }

    // Helper to deduct credits and return credit headers
    const charge = (cost: number): Record<string, string> => {
      client.creditsRemaining = Math.max(0, (client.creditsRemaining ?? 1000) - cost);
      return {
        "x-cbinsights-credits-call-cost": String(cost),
        "x-cbinsights-credits-remaining": String(client.creditsRemaining),
      };
    };

    // POST /v2/firmographics
    if (method === "POST" && path === "/v2/firmographics") {
      const criteria = (body ?? {}) as { orgIds?: number[] };
      const ids = criteria.orgIds?.length ? criteria.orgIds : [42001];
      const orgs = ids.map(orgId => ({
        orgId,
        summary: { name: `Org ${orgId}`, totalFunding: 120.5, mosaicScore: 810 },
      }));
      return this.#json({ orgs, totalHits: orgs.length, totalHitsRelation: "eq" }, 200, charge(orgs.length));
    }

    // POST /v2/organizations/{orgId}/*
    const orgMatch = /^\/v2\/organizations\/(\d+)\/(.+)$/.exec(path);
    if (method === "POST" && orgMatch) {
      const orgId = Number(orgMatch[1]);
      const subpath = orgMatch[2];
      if (subpath === "scoutingreport") {
        return this.#json(
          {
            orgInfo: { orgId, name: `Org ${orgId}` },
            reportJson: { overview: `Scouting report for ${orgId}` },
            reportMarkdown: `# Org ${orgId}\nSummary report.`,
          },
          200,
          charge(5),
        );
      }
      return this.#json(
        { orgId, endpoint: subpath, items: [{ id: `${subpath}-${orgId}` }] },
        200,
        charge(1),
      );
    }

    // POST /v2/chatcbi
    if (method === "POST" && path === "/v2/chatcbi") {
      const input = (body ?? {}) as { message?: string; chatID?: string };
      return this.#json(
        {
          chatID: input.chatID ?? "chat-100",
          message: `ChatCBI answer to: ${input.message ?? ""}`,
          title: "Research Thread",
          sources: [{ title: "CB Insights Profile", url: "https://app.cbinsights.com/profiles/42001" }],
        },
        200,
        charge(1),
      );
    }

    // POST /v2/cbirag
    if (method === "POST" && path === "/v2/cbirag") {
      const input = (body ?? {}) as { message?: string };
      return this.#json(
        {
          data: [{ snippet: `RAG evidence for: ${input.message ?? ""}`, orgId: 42001 }],
          guidance: "Cite CB Insights sources.",
        },
        200,
        charge(1),
      );
    }

    return this.#json({ message: `Unmocked endpoint: ${key}` }, 404);
  }
}

/** Returns the singleton `TestHooks` Durable Object stub in the test worker. */
export function hooks(): DurableObjectStub<TestHooks> {
  const testEnv = env as unknown as { TEST_HOOKS: DurableObjectNamespace<TestHooks> };
  return testEnv.TEST_HOOKS.get(testEnv.TEST_HOOKS.idFromName("default"));
}

/** Seeds a connected `UserAccount` DO directly without running the HTML form. */
export async function seedAccount(
  fake: FakeCbiApi,
  client: FakeClient = TEAM_A,
  options?: { expiredToken?: boolean },
): Promise<{ userObjectId: string; accessToken: string }> {
  const exp = options?.expiredToken
    ? Math.floor(Date.now() / 1000) - 60
    : Math.floor(Date.now() / 1000) + 3600;
  const accessToken = makeFakeJwt(client.clientId, exp, 99);
  fake.registerToken(accessToken, client.clientId);
  const userObjectId = await hooks().seedAccount({
    clientId: client.clientId,
    clientSecret: client.clientSecret,
    accessToken,
    accessTokenExpiresAt: exp * 1000,
  });
  return { userObjectId, accessToken };
}
