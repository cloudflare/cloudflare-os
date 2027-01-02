/**
 * Fake AlphaSense API server for workerd tests. Intercepts `globalThis.fetch` for requests aimed at:
 * - `https://auth.research.alpha-sense.com/oauth/token` (SSO Refresh Token OAuth)
 * - `https://api.alpha-sense.com/auth` (Legacy Password Grant + single-use Rotating Refresh Token)
 * - `https://api.alpha-sense.com/gql` (GraphQL Document Search, Companies, Watchlists, Source Types,
 *   Workflow Agents, AI Credit Usage, GenSearch)
 * - `https://api.research.alpha-sense.com/superanalyst/v1/superanalysts/default/...` (SuperAnalyst Beta)
 */

import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { failure, unwrap } from "@gadgets/gatekeeper-kit/testing";
import type { TestHooks } from "./worker";

export { failure, unwrap };

export type FakeAlphaSenseUser = {
  userId: string;
  email: string;
  clientId: string;
  clientSecret: string;
  apiKey: string;
  ssoRefreshToken: string;
  password: string;
};

export const USER_ALICE: FakeAlphaSenseUser = {
  userId: "usr-alice-101",
  email: "alice@cloudflare.com",
  clientId: "as-client-alice",
  clientSecret: "as-secret-alice",
  apiKey: "as-apikey-alice",
  ssoRefreshToken: "sso-rt-alice-001",
  password: "alice-password-secret",
};

export const USER_BOB: FakeAlphaSenseUser = {
  userId: "usr-bob-202",
  email: "bob@cloudflare.com",
  clientId: "as-client-bob",
  clientSecret: "as-secret-bob",
  apiKey: "as-apikey-bob",
  ssoRefreshToken: "sso-rt-bob-001",
  password: "bob-password-secret",
};

function base64UrlJson(obj: unknown): string {
  return btoa(JSON.stringify(obj)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function makeFakeJwt(user: FakeAlphaSenseUser, seq = 1): string {
  return `${base64UrlJson({ alg: "RS256", typ: "JWT" })}.${base64UrlJson({
    userId: user.userId,
    sub: user.userId,
    email: user.email,
    seq,
  })}.sig`;
}

export type RecordedCall = {
  host: string;
  method: string;
  path: string;
  query: string;
  body: unknown;
  headers: Record<string, string>;
};

export class FakeAlphaSenseServer {
  readonly calls: RecordedCall[] = [];
  readonly #usersByClient = new Map<string, FakeAlphaSenseUser>();
  readonly #tokens = new Map<string, { user: FakeAlphaSenseUser; revoked: boolean }>();
  readonly #rotatingRefreshTokens = new Map<string, { user: FakeAlphaSenseUser; used: boolean }>();

  #seq = 0;
  #convSeq = 0;
  #sessionSeq = 0;

  /** User IDs whose SSO refresh tokens should be rejected. */
  revokeSsoRefreshFor = new Set<string>();
  nextGql401Count = 0;
  nextGql500Count = 0;
  nextSuperAnalyst500Count = 0;
  nextSuperAnalyst409Count = 0;
  creditLimitExhausted = false;
  disableAiUsageBeta = false;
  returnHttp200AuthError = false;
  unavailable503 = false;

  readonly #sessions = new Map<string, Record<string, unknown>>();
  readonly #spy: ReturnType<typeof vi.spyOn>;

  constructor(users: FakeAlphaSenseUser[] = [USER_ALICE, USER_BOB]) {
    for (const u of users) {
      this.#usersByClient.set(u.clientId, u);
    }

    // Seed one existing SuperAnalyst session with a colon-containing opaque ID.
    this.#sessions.set("session:alpha:1", {
      id: "session:alpha:1",
      status: "completed",
      title: "Cloudflare Q4 Earnings Analysis",
      model: "superanalyst-v1",
      created_at: "2026-04-01T12:00:00Z",
      updated_at: "2026-04-01T12:05:00Z",
    });

    const originalFetch = globalThis.fetch.bind(globalThis);
    this.#spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      if (
        url.origin === "https://auth.research.alpha-sense.com"
        || url.origin === "https://api.alpha-sense.com"
        || url.origin === "https://api.research.alpha-sense.com"
      ) {
        return this.#handle(req, url);
      }
      return originalFetch(input, init);
    });
  }

  restore(): void {
    this.#spy.mockRestore();
  }

  /** Marks all currently issued access tokens for `userId` as expired/revoked (next API call returns 401). */
  invalidateTokensFor(userId: string): void {
    for (const entry of this.#tokens.values()) {
      if (entry.user.userId === userId) entry.revoked = true;
    }
  }

  /** Counts paid mutation calls recorded so far (GenSearch, Workflow Agent, SuperAnalyst POSTs). */
  paidMutationCalls(): RecordedCall[] {
    return this.calls.filter(c => {
      if (c.path === "/gql" && c.body && typeof c.body === "object") {
        const q = String((c.body as { query?: string }).query ?? "");
        return q.includes("mutation StartGenSearch") || q.includes("mutation StartWorkflowAgent");
      }
      if (c.method === "POST" && c.path.startsWith("/superanalyst/v1/superanalysts/default/sessions")) {
        return true;
      }
      return false;
    });
  }

  #issueToken(user: FakeAlphaSenseUser): string {
    this.#seq += 1;
    const token = makeFakeJwt(user, this.#seq);
    this.#tokens.set(token, { user, revoked: false });
    return token;
  }

  #issueRotatingRefresh(user: FakeAlphaSenseUser): string {
    this.#seq += 1;
    const rt = `rot-rt-${user.userId}-${this.#seq}`;
    this.#rotatingRefreshTokens.set(rt, { user, used: false });
    return rt;
  }

  #authenticateBearer(req: Request): FakeAlphaSenseUser | null {
    const auth = req.headers.get("authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return null;
    const token = auth.slice("Bearer ".length).trim();
    const record = this.#tokens.get(token);
    if (!record || record.revoked) return null;
    return record.user;
  }

  async #handle(req: Request, url: URL): Promise<Response> {
    const rawBody = req.method === "POST" ? await req.text() : "";
    let parsedBody: unknown = rawBody;
    const contentType = req.headers.get("content-type") ?? "";
    if (contentType.includes("application/json") && rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        // leave as string
      }
    } else if (contentType.includes("application/x-www-form-urlencoded") && rawBody) {
      parsedBody = Object.fromEntries(new URLSearchParams(rawBody).entries());
    }

    const headers: Record<string, string> = {};
    req.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });

    this.calls.push({
      host: url.host,
      method: req.method,
      path: url.pathname,
      query: url.search,
      body: parsedBody,
      headers,
    });

    if (this.unavailable503) {
      return new Response("Service Unavailable", { status: 503 });
    }

    // 1. SSO Refresh Token endpoint
    if (url.origin === "https://auth.research.alpha-sense.com" && url.pathname === "/oauth/token") {
      const form = parsedBody as Record<string, string>;
      if (form.grant_type !== "refresh_token") {
        return jsonResponse({ error: "unsupported_grant_type" }, 400);
      }
      const user = this.#usersByClient.get(form.client_id ?? "");
      if (
        !user
        || user.clientSecret !== form.client_secret
        || user.ssoRefreshToken !== form.refresh_token
        || this.revokeSsoRefreshFor.has(user.userId)
      ) {
        return jsonResponse({ error: "access_denied", error_description: "Invalid refresh token" }, 403);
      }
      return jsonResponse({
        access_token: this.#issueToken(user),
        token_type: "Bearer",
        expires_in: 1800,
      });
    }

    // 2. Legacy /auth endpoint (password grant + single-use rotating refresh token)
    if (url.origin === "https://api.alpha-sense.com" && url.pathname === "/auth") {
      const form = parsedBody as Record<string, string>;
      const apiKey = headers["x-api-key"];
      const user = this.#usersByClient.get(form.client_id ?? "");
      if (this.returnHttp200AuthError) {
        // Documented AlphaSense quirk: HTTP 200 with JSON error and no access_token.
        return jsonResponse({ error: "Forbidden", error_description: "Legacy auth rejected" }, 200);
      }
      if (!user || user.clientSecret !== form.client_secret || user.apiKey !== apiKey) {
        return jsonResponse({ error: "invalid_client" }, 401);
      }
      if (form.grant_type === "password") {
        if (form.username !== user.email || form.password !== user.password) {
          return jsonResponse({ error: "invalid_grant", error_description: "Bad email or password" }, 200);
        }
        return jsonResponse({
          access_token: this.#issueToken(user),
          refresh_token: this.#issueRotatingRefresh(user),
          token_type: "Bearer",
          expires_in: 1800,
        });
      }
      if (form.grant_type === "refresh_token") {
        const entry = this.#rotatingRefreshTokens.get(form.refresh_token ?? "");
        if (!entry || entry.user.userId !== user.userId || entry.used) {
          // Reuse revokes the chain.
          return jsonResponse({ error: "invalid_grant", error_description: "Refresh token already used" }, 200);
        }
        entry.used = true;
        return jsonResponse({
          access_token: this.#issueToken(user),
          refresh_token: this.#issueRotatingRefresh(user),
          token_type: "Bearer",
          expires_in: 1800,
        });
      }
      return jsonResponse({ error: "unsupported_grant_type" }, 400);
    }

    // 3. GraphQL endpoint
    if (url.origin === "https://api.alpha-sense.com" && url.pathname === "/gql") {
      if (this.nextGql401Count > 0) {
        this.nextGql401Count -= 1;
        return jsonResponse({ message: "Unauthorized" }, 401);
      }
      const user = this.#authenticateBearer(req);
      if (!user || headers["x-api-key"] !== user.apiKey || headers.clientid !== user.clientId) {
        return jsonResponse({ message: "Unauthorized" }, 401);
      }
      if (this.nextGql500Count > 0) {
        this.nextGql500Count -= 1;
        return new Response("Internal Server Error", { status: 500 });
      }
      const gql = parsedBody as { query?: string; variables?: Record<string, unknown> };
      return this.#handleGraphQl(gql.query ?? "", gql.variables ?? {}, user);
    }

    // 4. SuperAnalyst Beta REST API
    if (url.origin === "https://api.research.alpha-sense.com" && url.pathname.startsWith("/superanalyst/v1/")) {
      const user = this.#authenticateBearer(req);
      if (!user) {
        return jsonResponse({ error: { code: "UNAUTHENTICATED", message: "Invalid bearer token" } }, 401);
      }
      if (this.nextSuperAnalyst500Count > 0) {
        this.nextSuperAnalyst500Count -= 1;
        return jsonResponse({ error: { code: "INTERNAL_ERROR", message: "Upstream SuperAnalyst failure" } }, 500);
      }
      return this.#handleSuperAnalyst(req.method, url.pathname.slice("/superanalyst/v1".length), parsedBody);
    }

    return new Response("Not Found", { status: 404 });
  }

  #handleGraphQl(query: string, variables: Record<string, unknown>, user: FakeAlphaSenseUser): Response {
    if (query.includes("VerifyAlphaSenseAccess") || query.includes("ListWatchlists")) {
      return jsonResponse({
        data: {
          user: {
            watchlists: [
              { id: "wl-100", name: "Cloud & Security Peers" },
              { id: "wl-200", name: "AI Infrastructure" },
            ],
          },
        },
      });
    }

    if (query.includes("SearchDocuments")) {
      const filter = (variables.filter ?? {}) as { keyword?: { q?: string } };
      if (filter.keyword?.q === "__EMPTY__") {
        return jsonResponse({
          data: { search: { totalCount: 0, cursor: null, documents: [] } },
        });
      }
      return jsonResponse({
        data: {
          search: {
            totalCount: 2,
            cursor: "cur-page-2",
            documents: [
              {
                id: "doc-9001",
                title: "Cloudflare Q4 2025 Earnings Call Transcript",
                type: "Earnings Transcript",
                releasedAt: "2026-02-12T22:00:00Z",
                companies: [{ id: "100043", name: "Cloudflare, Inc.", ticker: "NET" }],
                snippet: {
                  statements: [{ content: "Workers AI inference volume grew sharply.", page: 4 }],
                },
              },
            ],
          },
        },
      });
    }

    if (query.includes("LookupCompanies")) {
      return jsonResponse({
        data: {
          companies: [
            { id: "100043", name: "Cloudflare, Inc.", ticker: "NET" },
          ],
        },
      });
    }

    if (query.includes("ListSourceTypes")) {
      return jsonResponse({
        data: {
          filingTypesV3: JSON.stringify([
            { id: "10-K", name: "Annual Report (10-K)", category: "SEC Filings" },
            { id: "TRANSCRIPT", name: "Earnings Transcripts", category: "Event Transcripts" },
          ]),
        },
      });
    }

    if (query.includes("ListWorkflowAgents")) {
      return jsonResponse({
        data: {
          aiWorkflows: {
            workflows: {
              hasMore: false,
              data: [
                {
                  id: "wf-comp-01",
                  name: "Competitive Earnings Tear-Sheet",
                  workflowType: "USER_CUSTOM",
                  executionMode: "THINK_LONGER",
                },
                {
                  id: "wf-deep-02",
                  name: "Deep Sector Primer",
                  workflowType: "SYSTEM",
                  executionMode: "DEEP_RESEARCH",
                },
              ],
            },
          },
        },
      });
    }

    if (query.includes("GetAiUsage")) {
      if (this.disableAiUsageBeta) {
        return jsonResponse({
          errors: [{ message: "aiUsage beta is not enabled for this organization", extensions: { code: "FORBIDDEN", httpStatus: 403 } }],
          data: { aiUsage: null },
        });
      }
      return jsonResponse({
        data: {
          aiUsage: {
            totalCount: 3,
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              { id: "u-1", mode: "AUTO", credits: 10, triggeredAt: "2026-04-01T10:00:00Z", contactEmail: user.email },
              { id: "u-2", mode: "THINK_LONGER", credits: 25, triggeredAt: "2026-04-02T11:00:00Z", contactEmail: user.email },
              { id: "u-3", mode: "DEEP_RESEARCH", credits: 100, triggeredAt: "2026-04-03T12:00:00Z", contactEmail: user.email },
            ],
          },
        },
      });
    }

    if (query.includes("GetGenSearchConversation")) {
      const id = String(variables.id ?? "");
      return jsonResponse({
        data: {
          genSearch: {
            conversation: {
              id,
              markdown: "# Summary\nCloudflare reported strong enterprise expansion.",
              progress: 1.0,
              error: null,
            },
          },
        },
      });
    }

    if (query.includes("GetGenSearchThread")) {
      const id = String(variables.id ?? "");
      return jsonResponse({
        data: {
          genSearch: {
            thread: {
              id,
              messages: [
                {
                  id: "msg-1",
                  request: { prompt: "Summarize Cloudflare Q4 guidance" },
                  response: { markdown: "Revenue guidance increased.", progress: 1.0, error: null },
                },
              ],
            },
          },
        },
      });
    }

    if (query.includes("mutation StartGenSearch")) {
      const modeMatch = /genSearch\s*\{\s*(fast|auto|thinkLonger|deepResearch)\(/.exec(query);
      const mode = modeMatch?.[1] ?? "auto";
      if (this.creditLimitExhausted) {
        return jsonResponse({
          errors: [
            {
              message: "Per-minute GenSearch credit limit exceeded. Please try again in 42 seconds.",
              extensions: {
                code: "CREDIT_LIMIT_EXHAUSTED",
                operation: mode,
                creditsRequested: 100,
                creditLimitPerMinute: 50,
                retryAfterSeconds: 42,
                httpStatus: 429,
              },
            },
          ],
          data: { genSearch: { [mode]: null } },
        });
      }
      this.#convSeq += 1;
      return jsonResponse({
        data: { genSearch: { [mode]: { id: `conv-${mode}-${this.#convSeq}` } } },
      });
    }

    if (query.includes("mutation StartWorkflowAgent")) {
      if (this.creditLimitExhausted) {
        return jsonResponse({
          errors: [
            {
              message: "Per-minute GenSearch credit limit exceeded.",
              extensions: { code: "CREDIT_LIMIT_EXHAUSTED", httpStatus: 429 },
            },
          ],
          data: { genSearch: { agentExecution: null } },
        });
      }
      this.#convSeq += 1;
      return jsonResponse({
        data: { genSearch: { agentExecution: { id: `wf-conv-${this.#convSeq}` } } },
      });
    }

    return jsonResponse({ errors: [{ message: `Unhandled GraphQL query: ${query.slice(0, 80)}` }] }, 400);
  }

  #handleSuperAnalyst(method: string, relPath: string, body: unknown): Response {
    if (method === "GET" && relPath === "/superanalysts/default/sessions") {
      return jsonResponse({
        sessions: [...this.#sessions.values()],
        next_cursor: null,
      });
    }

    if (method === "POST" && relPath === "/superanalysts/default/sessions") {
      this.#sessionSeq += 1;
      const id = `session:new:${this.#sessionSeq}`;
      const payload = body as { input?: { text?: string }; model?: string; metadata?: Record<string, string> };
      const session = {
        id,
        status: "queued",
        title: (payload.input?.text ?? "Research").slice(0, 40),
        model: payload.model ?? "superanalyst-v1",
        metadata: payload.metadata,
        created_at: "2026-04-06T12:00:00Z",
      };
      this.#sessions.set(id, session);
      return jsonResponse(session, 200);
    }

    const sessionMsgMatch = /^\/superanalysts\/default\/sessions\/([^/]+)\/messages$/.exec(relPath);
    if (sessionMsgMatch) {
      const sessionId = decodeURIComponent(sessionMsgMatch[1]!);
      if (!this.#sessions.has(sessionId)) {
        return jsonResponse({ error: { code: "NOT_FOUND", message: "Session not found" } }, 404);
      }
      if (method === "GET") {
        return jsonResponse({
          messages: [
            {
              id: "msg:1",
              role: "assistant",
              created_at: "2026-04-01T12:02:00Z",
              parts: [{ type: "text", text: "Analysis complete." }],
            },
          ],
          next_cursor: null,
        });
      }
      if (method === "POST") {
        if (this.nextSuperAnalyst409Count > 0) {
          this.nextSuperAnalyst409Count -= 1;
          return jsonResponse({ error: { code: "SESSION_BUSY", message: "Turn already in progress" } }, 409);
        }
        const updated = { ...this.#sessions.get(sessionId)!, status: "queued" };
        this.#sessions.set(sessionId, updated);
        return jsonResponse(updated, 200);
      }
    }

    const sessionCancelMatch = /^\/superanalysts\/default\/sessions\/([^/]+)\/cancel$/.exec(relPath);
    if (sessionCancelMatch && method === "POST") {
      const sessionId = decodeURIComponent(sessionCancelMatch[1]!);
      if (!this.#sessions.has(sessionId)) {
        return jsonResponse({ error: { code: "NOT_FOUND", message: "Session not found" } }, 404);
      }
      const updated = { ...this.#sessions.get(sessionId)!, status: "cancelled" };
      this.#sessions.set(sessionId, updated);
      return jsonResponse({ id: sessionId, status: "cancelled" }, 200);
    }

    const sessionArtifactsMatch = /^\/superanalysts\/default\/sessions\/([^/]+)\/artifacts$/.exec(relPath);
    if (sessionArtifactsMatch && method === "GET") {
      const sessionId = decodeURIComponent(sessionArtifactsMatch[1]!);
      return jsonResponse({
        artifacts: [
          {
            id: "artifact:doc:1",
            session_id: sessionId,
            name: "Q4 Financial Model",
            filename: "q4-model.xlsx",
            mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            size_bytes: 12,
          },
        ],
        next_cursor: null,
      });
    }

    const sessionGetMatch = /^\/superanalysts\/default\/sessions\/([^/]+)$/.exec(relPath);
    if (sessionGetMatch && method === "GET") {
      const sessionId = decodeURIComponent(sessionGetMatch[1]!);
      const found = this.#sessions.get(sessionId);
      if (!found) return jsonResponse({ error: { code: "NOT_FOUND", message: "Session not found" } }, 404);
      return jsonResponse(found);
    }

    const artifactContentMatch = /^\/superanalysts\/default\/artifacts\/([^/]+)\/content$/.exec(relPath);
    if (artifactContentMatch && method === "GET") {
      return new Response("EXCEL-BINARY", {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          "content-disposition": 'attachment; filename="q4-model.xlsx"',
        },
      });
    }

    const artifactGetMatch = /^\/superanalysts\/default\/artifacts\/([^/]+)$/.exec(relPath);
    if (artifactGetMatch && method === "GET") {
      const artifactId = decodeURIComponent(artifactGetMatch[1]!);
      return jsonResponse({
        id: artifactId,
        session_id: "session:alpha:1",
        name: "Q4 Financial Model",
        filename: "q4-model.xlsx",
        mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        size_bytes: 12,
      });
    }

    if (method === "GET" && relPath === "/superanalysts/default/files") {
      return jsonResponse({
        files: [
          { id: "file:pdf:9", filename: "memo.pdf", mime_type: "application/pdf", size_bytes: 9 },
        ],
        next_cursor: null,
      });
    }

    const fileContentMatch = /^\/superanalysts\/default\/files\/([^/]+)\/content$/.exec(relPath);
    if (fileContentMatch && method === "GET") {
      return new Response("PDF-BYTES", {
        status: 200,
        headers: {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="memo.pdf"',
        },
      });
    }

    const fileGetMatch = /^\/superanalysts\/default\/files\/([^/]+)$/.exec(relPath);
    if (fileGetMatch && method === "GET") {
      const fileId = decodeURIComponent(fileGetMatch[1]!);
      return jsonResponse({
        id: fileId,
        filename: "memo.pdf",
        mime_type: "application/pdf",
        size_bytes: 9,
      });
    }

    return jsonResponse({ error: { code: "NOT_FOUND", message: `Unknown path ${relPath}` } }, 404);
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function testHooks() {
  const ns = (env as unknown as { TEST_HOOKS: DurableObjectNamespace<TestHooks> }).TEST_HOOKS;
  return ns.get(ns.idFromName("singleton"));
}
