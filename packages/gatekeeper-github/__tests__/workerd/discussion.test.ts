// A pull request's discussion through a real session on the real `GitHubGatekeeperImpl` Durable
// Object, with GitHub faked at the `fetch` boundary: each review entry must carry the diff
// comments GitHub has for it now, however the review page and the review-comment store were
// cached, whether or not `readDiffThreads()` was ever called.

import { RpcStub, RpcTarget } from "cloudflare:workers";
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stageCredentials } from "@gadgets/gatekeeper-kit/credential-stage";
import type { GitHubDiscussionEntry, GitHubDiffThread } from "../../src/types";
import type { GatekeeperProps, Outcome, SessionCall } from "./worker";

const OWNER = "acme";
const REPO = "widgets";
const PULL = 7;
const HEAD = "a".repeat(40);
/** The repository's path by name, read only to pin its id, 1, or by that id, as every other read is. */
const REPO_PATH = new RegExp(`^/(repos/${OWNER}/${REPO}|repositories/1)(?=/|$)`);
/** Past every 30-second read cache (pull details, review pages, the comment stores' syncs). */
const STALE = 31_000;

/** GitHub's answer to a request over a secondary rate limit, which it shares between GraphQL and REST. */
function secondaryLimit(): Response {
  return new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit." }), {
    status: 403, headers: { "content-type": "application/json" },
  });
}

type Row = Record<string, unknown>;

const user = (login: string) => ({ login, html_url: `https://github.com/${login}`, avatar_url: null });

/** GitHub's REST API for pull request #7: its reviews and their diff comments. */
class FakeGitHub {
  readonly reviews: Row[] = [];
  readonly comments: Row[] = [];
  /** Thread resolution and outdated states by root comment id (both default to false). */
  readonly resolvedByThread = new Map<number, boolean>();
  readonly outdatedByThread = new Map<number, boolean>();
  /** Bumped whenever `reviews` changes, as the review listing's etag would be. */
  #reviewsVersion = 0;
  /** `GET /pulls/7/reviews` answered 304, unchanged since the etag sent. */
  reviewsNotModified = 0;
  /** Number of GraphQL `reviewThreads` requests served. */
  graphqlRequests = 0;
  /** Max review threads returned per GraphQL page (to test cursor pagination). */
  graphqlPageSize = 100;
  /** Current owner/name of repository id 1 (changes when testing a rename). */
  currentOwner = OWNER;
  currentRepo = REPO;
  /** Optional custom GraphQL response handler for edge-case tests. */
  graphqlOverride?: (variables: Record<string, unknown>) => unknown | Promise<unknown>;
  /** Optional custom response for the viewer lookup (`GET /user`). */
  userOverride?: () => Response;
  /** Optional custom response handler for repository-root metadata requests. */
  repoRootOverride?: (request: Request) => Response | Promise<Response>;
  /** Response from GitHub's OAuth token endpoint, which refreshes an expiring token. */
  tokenResponse = (): Response => Response.json({ error: "unexpected_token_request" }, { status: 500 });
  /** Number of `since`-parameterized `/pulls/7/comments` requests served. */
  sinceCommentRequests = 0;
  /** Optional gate held before answering `since`-parameterized `/pulls/7/comments` requests. */
  sinceCommentGate?: Promise<void>;
  constructor() {
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) =>
      this.#handle(new Request(input, init)));
  }

  addReview(id: number, login: string, state: "COMMENTED" | "APPROVED", body = ""): void {
    this.reviews.push({
      id, user: user(login), body, state, submitted_at: new Date().toISOString(),
      html_url: `https://github.com/${OWNER}/${REPO}/pull/${PULL}#pullrequestreview-${id}`,
      commit_id: HEAD,
    });
    this.#reviewsVersion++;
  }

  /** A diff comment submitted with review `reviewId`; `inReplyTo` makes it a reply in that thread. */
  addComment(id: number, reviewId: number, login: string, body: string, inReplyTo?: number): void {
    const now = new Date().toISOString();
    this.comments.push({
      id, pull_request_review_id: reviewId, in_reply_to_id: inReplyTo, user: user(login), body,
      path: "src/app.ts", line: 3, original_line: 3, side: "RIGHT", start_line: null,
      original_start_line: null, start_side: null, subject_type: "line", position: 1,
      original_position: 1, commit_id: HEAD, original_commit_id: HEAD,
      created_at: now, updated_at: now,
      html_url: `https://github.com/${OWNER}/${REPO}/pull/${PULL}#discussion_r${id}`,
    });
  }

  /** Edits a diff comment: the review listing doesn't change. */
  editComment(id: number, body: string): void {
    const comment = this.comments.find(candidate => candidate.id === id)!;
    comment.body = body;
    comment.updated_at = new Date().toISOString();
  }

  setThreadResolved(rootCommentId: number, resolved: boolean): void {
    this.resolvedByThread.set(rootCommentId, resolved);
  }

  setThreadOutdated(rootCommentId: number, outdated: boolean): void {
    this.outdatedByThread.set(rootCommentId, outdated);
  }

  async #handle(request: Request): Promise<Response> {
    if (request.url === "https://github.com/login/oauth/access_token") return this.tokenResponse();
    const url = new URL(request.url);
    if (url.pathname === "/graphql" && request.method === "POST") {
      this.graphqlRequests++;
      const { query, variables } = await request.json<{ query: string; variables: Record<string, unknown> }>();
      if (this.graphqlOverride) {
        const result = await this.graphqlOverride(variables);
        return result instanceof Response ? result : Response.json(result);
      }
      return Response.json(this.#graphqlReviewThreads(query, variables));
    }
    const path = url.pathname.replace(REPO_PATH, "");
    const firstPage = (url.searchParams.get("page") ?? "1") === "1";

    if (path === "") {
      if (this.repoRootOverride) return await this.repoRootOverride(request);
      return Response.json({
        id: 1, name: this.currentRepo, full_name: `${this.currentOwner}/${this.currentRepo}`,
        owner: { login: this.currentOwner }, html_url: `https://github.com/${this.currentOwner}/${this.currentRepo}`,
        description: null, visibility: "public", private: false, default_branch: "main",
      });
    }
    if (path === "/user") return this.userOverride?.() ?? Response.json(user("ada"));
    if (path === `/pulls/${PULL}` || path === `/issues/${PULL}`) {
      const repository = { owner: { login: OWNER }, name: REPO, full_name: `${OWNER}/${REPO}` };
      return Response.json({
        number: PULL, html_url: `https://github.com/${OWNER}/${REPO}/pull/${PULL}`, title: "Fix",
        state: "open", body: "", user: user("max"), labels: [], assignees: [], requested_reviewers: [],
        created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", closed_at: null,
        comments: 0, draft: false, merged_at: null, mergeable: true, mergeable_state: "clean",
        commits: 1, additions: 1, deletions: 0, changed_files: 1, pull_request: {},
        head: { ref: "fix", sha: HEAD, repo: repository },
        base: { ref: "main", sha: HEAD, repo: repository },
      });
    }
    if (path === `/issues/${PULL}/comments`) return Response.json([]);
    if (path === `/pulls/${PULL}/reviews`) {
      const etag = `"reviews-${this.#reviewsVersion}"`;
      if (request.headers.get("if-none-match") === etag) {
        this.reviewsNotModified++;
        return new Response(null, { status: 304, headers: { ETag: etag } });
      }
      return Response.json(firstPage ? this.reviews : [], { headers: { ETag: etag } });
    }
    if (path === `/pulls/${PULL}/comments`) {
      const since = url.searchParams.get("since");
      if (since !== null) {
        this.sinceCommentRequests++;
        if (this.sinceCommentGate) await this.sinceCommentGate;
      }
      const rows = this.comments.filter(comment =>
        since === null || Date.parse(comment.updated_at as string) >= Date.parse(since));
      return Response.json(firstPage ? rows : []);
    }
    throw new Error(`test: unexpected fetch ${request.method} ${request.url}`);
  }

  #graphqlReviewThreads(query: string, variables: Record<string, unknown>) {
    // Group comments by thread the same way GitHub does, keeping the first surviving comment.
    const firstByThread = new Map<number, number>();
    for (const comment of this.comments) {
      const rootId = (comment.in_reply_to_id as number | undefined) ?? (comment.id as number);
      if (!firstByThread.has(rootId)) {
        firstByThread.set(rootId, comment.id as number);
      }
    }
    const allNodes = [...firstByThread.entries()].map(([rootId, firstCommentId]) => ({
      ...(/\bisResolved\b/.test(query) ? { isResolved: this.resolvedByThread.get(rootId) ?? false } : {}),
      ...(/\bisOutdated\b/.test(query) ? { isOutdated: this.outdatedByThread.get(rootId) ?? false } : {}),
      comments: {
        nodes: [/\bfullDatabaseId\b/.test(query) ? { fullDatabaseId: String(firstCommentId) } : {}],
      },
    }));
    const start = typeof variables.after === "string" ? Number(variables.after) : 0;
    const slice = allNodes.slice(start, start + this.graphqlPageSize);
    const nextOffset = start + slice.length;
    const hasNextPage = nextOffset < allNodes.length;
    const matchesPinned = variables.owner === this.currentOwner && variables.name === this.currentRepo;
    return {
      data: {
        repository: matchesPinned
          ? {
              databaseId: 1,
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage, endCursor: hasNextPage ? String(nextOffset) : null },
                  nodes: slice,
                },
              },
            }
          : { databaseId: 99, pullRequest: null },
      },
    };
  }
}

class TestGitCache extends RpcTarget {
  async advertiseCommit(): Promise<void> {}
}

class TestApprovalQueue extends RpcTarget {
  async authorizeObservation(): Promise<void> {}
  async submitAction(): Promise<void> {}
  async getGitCache(): Promise<TestGitCache> {
    return new TestGitCache();
  }
}

async function unwrap<T>(pending: Promise<Outcome<unknown>>): Promise<T> {
  const result = await pending;
  if ("error" in result) throw new Error(result.error);
  return result.ok as T;
}

let nextScenario = 0;

async function gatekeeper() {
  const scenario = `discussion-${nextScenario++}`;
  const accountId = env.USER_ACCOUNT.newUniqueId();
  await runInDurableObject(env.USER_ACCOUNT.get(accountId), async (_instance, state) => {
    state.storage.kv.put("accessToken", "test-token");
  });
  const props: GatekeeperProps = {
    userObjectId: accountId.toString(), resourceKind: "repo", owner: OWNER, repo: REPO,
  };
  const hooks = env.TEST_HOOKS.getByName(scenario);
  const drained = <T>(method: string) => {
    const calls: SessionCall[] = [{ method: "getPullRequest", args: [String(PULL)] }, { method }];
    return unwrap<T[]>(hooks.sessionRead(scenario, props, new RpcStub(new TestApprovalQueue()) as never, calls, true));
  };
  return {
    /** Each review in the discussion, by id, with its diff comments' ids and bodies. */
    reviews: async () => Object.fromEntries((await drained<GitHubDiscussionEntry>("readDiscussion"))
      .flatMap(entry => entry.kind === "review"
        ? [[entry.id, entry.diffComments.map(comment => [comment.id, comment.bodyMarkdown])]]
        : [])),
    threads: () => drained<GitHubDiffThread>("readDiffThreads"),
    /** Queues a reply to diff comment `commentId`, left pending approval. */
    reply: (commentId: string, bodyMarkdown: string) => unwrap(hooks.sessionRead(scenario, props,
      new RpcStub(new TestApprovalQueue()) as never,
      [{ method: "getPullRequest", args: [String(PULL)] }, { method: "replyToDiffComment", args: [commentId, bodyMarkdown] }])),
    rotateToken: (token: string) => runInDurableObject(env.USER_ACCOUNT.get(accountId), async (_instance, state) => {
      state.storage.kv.put("credentials", { accessToken: token, scopes: [] });
    }),
    /** Stores a refreshable token inside its refresh window, so the next token use refreshes it. */
    expireSoon: () => runInDurableObject(env.USER_ACCOUNT.get(accountId), async (_instance, state) => {
      state.storage.kv.put("credentials", {
        accessToken: "test-token", refreshToken: "ghr_1", expiresAt: Date.now() + 30_000, scopes: [],
      });
    }),
    /** A token read outside any review-thread scan, such as another tool's. */
    accessToken: () => runInDurableObject(env.USER_ACCOUNT.get(accountId), instance => instance.getAccessToken()),
    /** A token read for a review-thread scan, which skips a refresh GitHub can't serve right now. */
    optionalAccessToken: () => runInDurableObject(env.USER_ACCOUNT.get(accountId),
      instance => instance.getAccessToken(instance.getConnectionGeneration())),
    reconnect: (token: string) => runInDurableObject(env.USER_ACCOUNT.get(accountId), async (instance, state) => {
      const stageId = stageCredentials(state.storage.kv, { accessToken: token, scopes: ["repo"] }, Date.now());
      await instance.commitReconnect(stageId);
    }),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("readDiscussion", () => {
  it("lists diff comments posted after the discussion was first read, without readDiffThreads()", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ask-bonk[bot]", "COMMENTED", "LGTM!");
    const gk = await gatekeeper();

    expect(await gk.reviews()).toEqual({ "10": [] });

    // A review bot opens a thread, and the author replies in it: GitHub records the reply as a
    // review of its own, with no body.
    vi.setSystemTime(start + STALE);
    github.addReview(11, "ask-bonk[bot]", "COMMENTED");
    github.addComment(501, 11, "ask-bonk[bot]", "[P2] Make this reachable by keyboard");
    github.addReview(12, "max", "COMMENTED");
    github.addComment(502, 12, "max", "Not going to fix here", 501);

    expect(await gk.reviews()).toEqual({
      "10": [],
      "11": [["501", "[P2] Make this reachable by keyboard"]],
      "12": [["502", "Not going to fix here"]],
    });
    // The same comments the thread listing shows.
    expect((await gk.threads()).map(thread => [thread.id, thread.comments.map(comment => comment.reviewId)]))
      .toEqual([["501", ["11", "12"]]]);
  });

  it("shows a diff comment's edit while the review listing is unchanged", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(11, "ask-bonk[bot]", "COMMENTED");
    github.addComment(501, 11, "ask-bonk[bot]", "Old finding");
    const gk = await gatekeeper();

    expect(await gk.reviews()).toEqual({ "11": [["501", "Old finding"]] });

    vi.setSystemTime(start + STALE);
    github.editComment(501, "Edited finding");

    expect(await gk.reviews()).toEqual({ "11": [["501", "Edited finding"]] });
    // The review page itself was served from its cache, revalidated by etag.
    expect(github.reviewsNotModified).toBe(1);
  });
});

describe("readDiffThreads", () => {
  it("reports whether each thread is resolved and outdated, and refreshes after the cache TTL", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Fix this");
    github.addComment(502, 10, "ada", "And this too");
    github.setThreadResolved(501, true);
    github.setThreadOutdated(501, true);
    const gk = await gatekeeper();

    const first = await gk.threads();
    expect(first.map(thread => [thread.id, thread.isResolved, thread.isOutdated])).toEqual([
      ["501", true, true],
      ["502", false, false],
    ]);
    expect(github.graphqlRequests).toBe(1);

    // Within the TTL, thread states are served from cache without another GraphQL call.
    github.setThreadResolved(502, true);
    github.setThreadOutdated(502, true);
    expect((await gk.threads()).map(thread => [thread.id, thread.isResolved, thread.isOutdated])).toEqual([
      ["501", true, true],
      ["502", false, false],
    ]);
    expect(github.graphqlRequests).toBe(1);

    // Once the cache expires, updated resolved and outdated states are picked up even though no
    // REST comment changed (REST still holds position: 1 for 502).
    vi.setSystemTime(start + STALE);
    expect((await gk.threads()).map(thread => [thread.id, thread.isResolved, thread.isOutdated])).toEqual([
      ["501", true, true],
      ["502", true, true],
    ]);
    expect(github.graphqlRequests).toBe(2);
  });

  it("skips GraphQL when the pull request has no diff comments", async () => {
    const github = new FakeGitHub();
    const gk = await gatekeeper();

    expect(await gk.threads()).toEqual([]);
    expect(github.graphqlRequests).toBe(0);
  });

  it("paginates reviewThreads and matches 64-bit comment ids and deleted root comments", async () => {
    const github = new FakeGitHub();
    github.graphqlPageSize = 1;
    github.addReview(10, "ada", "COMMENTED");
    // Comment id above 32-bit signed int max (2_147_483_647)
    const bigId = 2_500_000_001;
    github.addComment(bigId, 10, "ada", "64-bit id thread");
    github.setThreadResolved(bigId, true);
    // Surviving reply whose original root comment (600) was deleted on GitHub
    github.addComment(601, 10, "max", "Surviving reply", 600);
    github.setThreadResolved(600, true);
    const gk = await gatekeeper();

    const threads = await gk.threads();
    expect(threads.map(thread => [thread.id, thread.isResolved])).toEqual([
      [String(bigId), true],
      ["600", true],
    ]);
    expect(github.graphqlRequests).toBe(2);
  });

  it("refetches resolution states when a newly synced thread is missing from the cached map", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "First thread");
    const gk = await gatekeeper();

    // Prime pullReviewComments via readDiscussion at t=0, then pull-thread-states at t=10s.
    await gk.reviews();
    vi.setSystemTime(start + 10_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", false]]);
    expect(github.graphqlRequests).toBe(1);

    // At t=31s readDiscussion syncs a new thread (pullReviewComments refreshes), while
    // pull-thread-states (cached at t=10s) is still within its 30s TTL.
    vi.setSystemTime(start + STALE);
    github.addReview(11, "ada", "COMMENTED");
    github.addComment(502, 11, "ada", "Second thread");
    github.setThreadResolved(502, true);
    await gk.reviews();

    // readDiffThreads at t=35s notices 502 is absent from the cached map and refetches GraphQL.
    vi.setSystemTime(start + 35_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([
      ["501", false],
      ["502", true],
    ]);
    expect(github.graphqlRequests).toBe(2);
  });

  it("omits isResolved and avoids caching when GraphQL returns partial thread data", async () => {
    const github = new FakeGitHub();
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.addComment(502, 10, "ada", "Thread two");
    github.graphqlOverride = () => ({
      data: {
        repository: {
          databaseId: 1,
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { isResolved: true, isOutdated: true, comments: { nodes: [{ fullDatabaseId: "501" }] } },
                null,
              ],
            },
          },
        },
      },
      errors: [{ message: "could not load thread", path: ["repository", "pullRequest", "reviewThreads", "nodes", 1] }],
    });
    const gk = await gatekeeper();

    const first = await gk.threads();
    // Thread 501 uses GraphQL isResolved/isOutdated; unreadable 502 omits isResolved and falls
    // back to its REST-derived isOutdated value (false).
    expect(first.map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", true, true],
      ["502", undefined, false],
    ]);

    // Partial result was not cached, so once GraphQL recovers the next read sees both states.
    github.graphqlOverride = undefined;
    github.setThreadResolved(501, true);
    github.setThreadResolved(502, false);
    const second = await gk.threads();
    expect(second.map(t => [t.id, t.isResolved])).toEqual([
      ["501", true],
      ["502", false],
    ]);
    expect(github.graphqlRequests).toBe(2);
  });

  it("caches known misses for stale REST-only threads until TTL expiry while still refreshing new ones", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Live thread");
    github.addComment(502, 10, "ada", "Deleted on GitHub");
    github.setThreadResolved(501, true);
    // GraphQL complete scan reports only 501; 502 was deleted but remains in REST's since cache.
    github.graphqlOverride = () => ({
      data: {
        repository: {
          databaseId: 1,
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ isResolved: true, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } }],
            },
          },
        },
      },
    });
    const gk = await gatekeeper();

    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([
      ["501", true],
      ["502", undefined],
    ]);
    expect(github.graphqlRequests).toBe(1);

    // A second read within the TTL reuses the cached complete scan without re-querying for 502.
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([
      ["501", true],
      ["502", undefined],
    ]);
    expect(github.graphqlRequests).toBe(1);

    // After the TTL expires, GraphQL is queried again.
    vi.setSystemTime(start + STALE);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([
      ["501", true],
      ["502", undefined],
    ]);
    expect(github.graphqlRequests).toBe(2);
  });

  it("falls back to REST threads without caching when GraphQL is transiently unavailable", async () => {
    const github = new FakeGitHub();
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.comments[0].position = null;
    github.comments[0].original_position = 3;
    github.setThreadResolved(501, true);
    const gk = await gatekeeper();

    // Timeout from AbortSignal.timeout / network error.
    github.graphqlOverride = () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    };
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);

    // Plain Error("Network connection lost.") from workerd fetch() before response headers.
    github.graphqlOverride = () => {
      throw new Error("Network connection lost.");
    };
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);

    // Plain Error("Network connection lost.") from workerd during response.json() body streaming.
    github.graphqlOverride = () => new Response(new ReadableStream({
      start(controller) {
        controller.error(new Error("Network connection lost."));
      },
    }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);

    // GraphQL partial/null reviewThreads error.
    github.graphqlOverride = () => ({
      data: { repository: { databaseId: 1, pullRequest: { reviewThreads: null } } },
      errors: [{ message: "Something went wrong", path: ["repository", "pullRequest", "reviewThreads"] }],
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);

    // GraphQL 200 with repository: null and an explicit INTERNAL resolver error.
    github.graphqlOverride = () => ({
      data: { repository: null },
      errors: [{ type: "INTERNAL", message: "Something went wrong", path: ["repository"] }],
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);

    // GraphQL 200 with repository.databaseId: null and an explicit INTERNAL error degrades without trusting data.
    github.graphqlOverride = () => ({
      data: {
        repository: {
          databaseId: null,
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ isResolved: true, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } }],
            },
          },
        },
      },
      errors: [{ type: "INTERNAL", message: "Something went wrong", path: ["repository", "databaseId"] }],
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);

    // Malformed JSON on a 502 error response keeps HTTP status 502 and degrades cleanly.
    github.graphqlOverride = () => new Response("<html>Bad Gateway</html>", {
      status: 502,
      headers: { "content-type": "application/json" },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);

    // Malformed JSON on an HTTP 200 GraphQL response degrades cleanly too.
    github.graphqlOverride = () => new Response("{truncated", {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);

    // Transient 503 on the repository-name lookup before GraphQL degrades cleanly too.
    github.graphqlOverride = undefined;
    github.repoRootOverride = () => new Response("Service Unavailable", { status: 503 });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);

    // None of those failures were cached, so the next read recovers once GraphQL responds.
    github.repoRootOverride = undefined;
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", true, false],
    ]);
    expect(github.graphqlRequests).toBe(9);
  });

  it("respects GraphQL rate-limit retry deadlines across HTTP 403, HTTP 429, and HTTP 200 RATE_LIMITED", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.comments[0].position = null;
    github.comments[0].original_position = 3;
    github.setThreadResolved(501, true);
    const gk = await gatekeeper();

    // Primary GraphQL rate limit with short Retry-After (10s) and later x-ratelimit-reset (120s):
    // the later applicable deadline must win.
    const resetAtSec = Math.floor(start / 1000) + 120;
    github.graphqlOverride = () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "retry-after": "10",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetAtSec),
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(1);

    // Still cooled down at +60s (past the 10s Retry-After, before the 120s x-ratelimit-reset).
    vi.setSystemTime(start + 60_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(1);

    // HTTP 429 with malformed Retry-After (-1) falls back to x-ratelimit-reset rather than 1s minimum.
    const t2 = resetAtSec * 1000 + 1_000;
    vi.setSystemTime(t2);
    const reset2Sec = Math.floor(t2 / 1000) + 90;
    github.graphqlOverride = () => new Response(JSON.stringify({ message: "Too Many Requests" }), {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": "-1",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(reset2Sec),
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(2);

    vi.setSystemTime(t2 + 30_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(2);

    // HTTP 429 with HTTP-date Retry-After 180s in the future.
    const t3 = reset2Sec * 1000 + 1_000;
    vi.setSystemTime(t3);
    const retryDate = new Date(t3 + 180_000).toUTCString();
    github.graphqlOverride = () => new Response(JSON.stringify({ message: "Too Many Requests" }), {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": retryDate,
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(3);

    vi.setSystemTime(t3 + 120_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(3);

    // Valid long server deadline (e.g. 45-minute hourly GraphQL primary reset) is preserved verbatim.
    const t4 = t3 + 181_000;
    vi.setSystemTime(t4);
    const reset45mSec = Math.floor(t4 / 1000) + 45 * 60;
    github.graphqlOverride = () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(reset45mSec),
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(4);

    // Still cooled down at +44m (must not retry early before the server's reset deadline).
    vi.setSystemTime(t4 + 44 * 60_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(4);

    // Malformed millisecond-unit x-ratelimit-reset is ignored so a valid Retry-After (120s) wins.
    const t4b = reset45mSec * 1000 + 1_000;
    vi.setSystemTime(t4b);
    github.graphqlOverride = () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "retry-after": "120",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(t4b + 120_000),
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(5);

    vi.setSystemTime(t4b + 60_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(5);

    // Oversized Retry-After (48h) is capped at the 24-hour persisted sanity ceiling.
    const t4c = t4b + 121_000;
    vi.setSystemTime(t4c);
    github.graphqlOverride = () => new Response(JSON.stringify({ message: "Too Many Requests" }), {
      status: 429,
      headers: {
        "content-type": "application/json",
        "retry-after": String(48 * 3600),
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(6);

    vi.setSystemTime(t4c + 24 * 60 * 60_000 - 60_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(6);

    // Once the 24h cap expires: HTTP 200 RATE_LIMITED (no headers -> 60s default).
    const t5 = t4c + 24 * 60 * 60_000;
    vi.setSystemTime(t5);
    github.graphqlOverride = () => ({
      data: null,
      errors: [{ type: "RATE_LIMITED", message: "API rate limit already exceeded for user ID 1." }],
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(7);

    vi.setSystemTime(t5 + 30_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(7);

    // HTTP 403 with structured GraphQL secondary rate-limit error (no Retry-After, nonzero remaining)
    // degrades; as the second limit in a row with no deadline, it waits 120s.
    const t6 = t5 + 60_000;
    vi.setSystemTime(t6);
    github.graphqlOverride = () => new Response(JSON.stringify({
      errors: [{ type: "FORBIDDEN", message: "You have exceeded a secondary rate limit." }],
    }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "20",
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(8);

    vi.setSystemTime(t6 + 30_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", undefined, true],
    ]);
    expect(github.graphqlRequests).toBe(8);

    // Recovers once the doubled cooldown elapses.
    vi.setSystemTime(t6 + 120_000);
    github.graphqlOverride = undefined;
    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.isOutdated])).toEqual([
      ["501", true, false],
    ]);
    expect(github.graphqlRequests).toBe(9);
  });

  it("preserves GraphQL rate-limit cooldown across token refresh but clears it after reconnect", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.setThreadResolved(501, true);
    const gk = await gatekeeper();

    const reset45mSec = Math.floor(start / 1000) + 45 * 60;
    github.graphqlOverride = () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(reset45mSec),
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect(github.graphqlRequests).toBe(1);

    // A token refresh for the same GitHub user must keep the cooldown active.
    github.graphqlOverride = undefined;
    await gk.rotateToken("refreshed-token-user-a");
    vi.setSystemTime(start + 5 * 60_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect(github.graphqlRequests).toBe(1);

    // Reconnecting (potentially as a different GitHub user) clears the old user's cooldown immediately.
    await gk.reconnect("fresh-token-user-b");
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    expect(github.graphqlRequests).toBe(2);
  });

  it.each([
    ["rejects the old token", () => new Response(JSON.stringify({ message: "Bad credentials" }), {
      status: 401, headers: { "content-type": "application/json" },
    })],
    ["rate-limits the old connection", () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 45 * 60),
      },
    })],
  ])("keeps a scan to the connection it started on when GitHub %s after a reconnect", async (_case, oldAnswer) => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.setThreadResolved(501, true);
    const gk = await gatekeeper();

    // Resolved with how to answer, so the answer's body is built in the request that reads it.
    const held = Promise.withResolvers<() => Response>();
    github.graphqlOverride = async () => (await held.promise)();
    const before = gk.threads();
    await vi.waitUntil(() => github.graphqlRequests === 1);

    // A reader after the reconnect runs its own scan instead of joining the old connection's.
    await gk.reconnect("token-of-another-user");
    github.graphqlOverride = undefined;
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    expect(github.graphqlRequests).toBe(2);

    // The old scan falls back to REST data: its 401 is not replayed with the new token, and its
    // rate limit does not cool down the new connection.
    held.resolve(oldAnswer);
    expect((await before).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect(github.graphqlRequests).toBe(2);

    vi.setSystemTime(start + STALE);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    expect(github.graphqlRequests).toBe(3);
  });

  it("returns REST threads under a shared secondary limit without looking up an unneeded viewer", async () => {
    const github = new FakeGitHub();
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    // GitHub shares secondary limits between GraphQL and REST, so the viewer lookup is limited too.
    github.graphqlOverride = github.userOverride = secondaryLimit;
    const gk = await gatekeeper();

    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
  });

  it("shows a pending reply when the review-thread scan trips a secondary limit shared with REST", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    const gk = await gatekeeper();
    await gk.reply("501", "On it");
    vi.setSystemTime(start + STALE);
    // From the GraphQL call on, GitHub limits the REST repository and viewer reads too.
    github.graphqlOverride = () => {
      github.repoRootOverride = github.userOverride = secondaryLimit;
      return secondaryLimit();
    };

    expect((await gk.threads()).map(t => [t.id, t.isResolved, t.comments.map(c => c.bodyMarkdown)]))
      .toEqual([["501", undefined, ["Thread one", "On it"]]]);
    expect(github.graphqlRequests).toBe(1);
  });

  it("skips the viewer lookup for a pending reply whose thread isn't on the pull request", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    const gk = await gatekeeper();
    await gk.reply("999", "Lost reply");
    vi.setSystemTime(start + STALE);
    github.userOverride = () => new Response("unavailable", { status: 503 });

    expect((await gk.threads()).map(t => t.comments.map(c => c.bodyMarkdown))).toEqual([["Thread one"]]);
  });

  it("leaves a reply queued during the scan for the next read rather than look up its context after it", async () => {
    const github = new FakeGitHub();
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    const gk = await gatekeeper();
    const held = Promise.withResolvers<void>();
    // From the GraphQL call on, GitHub limits the REST repository and viewer reads too.
    github.graphqlOverride = async () => {
      await held.promise;
      github.repoRootOverride = github.userOverride = secondaryLimit;
      return secondaryLimit();
    };
    const read = gk.threads();
    await vi.waitUntil(() => github.graphqlRequests === 1);
    await gk.reply("501", "On it");
    held.resolve();
    expect((await read).map(t => t.comments.map(c => c.bodyMarkdown))).toEqual([["Thread one"]]);

    github.repoRootOverride = github.userOverride = undefined;
    expect((await gk.threads()).map(t => t.comments.map(c => c.bodyMarkdown))).toEqual([["Thread one", "On it"]]);
  });

  it("doubles the cooldown for consecutive limits without a deadline, and resets it once GitHub answers", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.setThreadResolved(501, true);
    const limited = { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] };
    github.graphqlOverride = () => limited;
    const gk = await gatekeeper();
    const read = async (at: number) => {
      vi.setSystemTime(start + at);
      return (await gk.threads()).map(t => [t.id, t.isResolved]);
    };

    expect(await read(0)).toEqual([["501", undefined]]);
    expect(await read(60_000)).toEqual([["501", undefined]]);
    expect(github.graphqlRequests).toBe(2);
    // The second limit in a row waits two minutes.
    expect(await read(60_000 + 119_000)).toEqual([["501", undefined]]);
    expect(github.graphqlRequests).toBe(2);

    github.graphqlOverride = undefined;
    expect(await read(60_000 + 120_000)).toEqual([["501", true]]);
    expect(github.graphqlRequests).toBe(3);

    // GitHub answered, so the next limit starts the backoff over at a minute.
    github.graphqlOverride = () => limited;
    expect(await read(180_000 + STALE)).toEqual([["501", undefined]]);
    github.graphqlOverride = undefined;
    expect(await read(180_000 + STALE + 60_000)).toEqual([["501", true]]);
    expect(github.graphqlRequests).toBe(5);
  });

  it("keeps doubling the cooldown when a later page of a multi-page scan keeps being limited", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.addComment(502, 10, "ada", "Thread two");
    github.setThreadResolved(501, true);
    const firstPage = {
      data: { repository: { databaseId: 1, pullRequest: { reviewThreads: {
        pageInfo: { hasNextPage: true, endCursor: "1" },
        nodes: [{ isResolved: true, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } }],
      } } } },
    };
    const limited = { data: null, errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] };
    github.graphqlOverride = variables => variables.after ? limited : firstPage;
    const gk = await gatekeeper();
    const read = async (at: number) => {
      vi.setSystemTime(start + at);
      return (await gk.threads()).map(t => [t.id, t.isResolved]);
    };

    // Each scan answers page 1 and is limited on page 2: waits of 60s, 120s, then 240s.
    expect(await read(0)).toEqual([["501", true], ["502", undefined]]);
    for (const [retry, wait] of [[60_000, 60_000], [180_000, 120_000], [420_000, 240_000]]) {
      const before = github.graphqlRequests;
      await read(retry - 1_000);
      expect(github.graphqlRequests, `still cooling down ${wait / 1000}s`).toBe(before);
      await read(retry);
      expect(github.graphqlRequests, `retried after ${wait / 1000}s`).toBe(before + 2);
    }
  });

  it("preserves valid GraphQL thread states on the last quota-consuming page without paging further", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.addComment(502, 10, "ada", "Thread two");
    github.setThreadResolved(501, true);
    github.setThreadResolved(502, false);
    const gk = await gatekeeper();

    const resetAtSec = Math.floor(start / 1000) + 120;
    github.graphqlOverride = () => new Response(JSON.stringify({
      data: {
        repository: {
          databaseId: 1,
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: true, endCursor: "1" },
              nodes: [
                { isResolved: true, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } },
                null,
              ],
            },
          },
        },
      },
      errors: [{ type: "INTERNAL", message: "transient node error" }],
    }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetAtSec),
      },
    });

    // Valid state for 501 is preserved, page 2 is not fetched because remaining quota is 0.
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([
      ["501", true],
      ["502", undefined],
    ]);
    expect(github.graphqlRequests).toBe(1);

    // Cooldown prevents hitting /graphql again until resetAtSec.
    vi.setSystemTime(start + 30_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([
      ["501", undefined],
      ["502", undefined],
    ]);
    expect(github.graphqlRequests).toBe(1);
  });

  it("records exhausted quota on a complete final page while caching its validated states", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.setThreadResolved(501, true);
    const gk = await gatekeeper();

    const resetAtSec = Math.floor(start / 1000) + 120;
    github.graphqlOverride = () => new Response(JSON.stringify({
      data: {
        repository: {
          databaseId: 1,
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { isResolved: true, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } },
              ],
            },
          },
        },
      },
    }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetAtSec),
      },
    });

    // Final page returns and caches complete data even though remaining quota reached 0.
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    expect(github.graphqlRequests).toBe(1);

    // After the entity cache expires (still before resetAtSec), cooldown avoids hitting /graphql.
    vi.setSystemTime(start + STALE);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect(github.graphqlRequests).toBe(1);

    // After resetAtSec, GraphQL is queried again.
    vi.setSystemTime(resetAtSec * 1000 + 1_000);
    github.graphqlOverride = undefined;
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    expect(github.graphqlRequests).toBe(2);

    // Null reviewThreads with an INTERNAL error and remaining=0 also records the reset cooldown.
    const tNull = resetAtSec * 1000 + 1_000 + STALE;
    vi.setSystemTime(tNull);
    const resetNullSec = Math.floor(tNull / 1000) + 120;
    github.graphqlOverride = () => new Response(JSON.stringify({
      data: { repository: { databaseId: 1, pullRequest: { reviewThreads: null } } },
      errors: [{ type: "INTERNAL", message: "transient" }],
    }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetNullSec),
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect(github.graphqlRequests).toBe(3);

    vi.setSystemTime(tNull + 30_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect(github.graphqlRequests).toBe(3);

    // Transient repository: null with remaining=0 also preserves the reset cooldown.
    const tRepoNull = resetNullSec * 1000 + 1_000;
    vi.setSystemTime(tRepoNull);
    const resetRepoNullSec = Math.floor(tRepoNull / 1000) + 120;
    github.graphqlOverride = () => new Response(JSON.stringify({
      data: { repository: null },
      errors: [{ type: "INTERNAL", message: "transient", path: ["repository"] }],
    }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetRepoNullSec),
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect(github.graphqlRequests).toBe(4);

    vi.setSystemTime(tRepoNull + 30_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect(github.graphqlRequests).toBe(4);
  });

  it.each([
    ["a 503", () => new Response("unavailable", { status: 503 })],
    ["a dropped connection", (): Response => { throw new Error("Network connection lost."); }],
  ])("returns the loaded REST threads, and pauses optional refreshes, when GitHub's token endpoint fails with %s", async (_case, fail) => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.setThreadResolved(501, true);
    const gk = await gatekeeper();
    // Loads the REST comments (and viewer) without enriching them.
    await gk.reviews();
    await gk.expireSoon();
    let refreshes = 0;
    github.tokenResponse = () => (refreshes++, fail());

    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect([refreshes, github.graphqlRequests]).toEqual([1, 0]);

    // The pause lapses after a minute, even with no other read to refresh the token.
    vi.setSystemTime(start + 59_000);
    expect(await gk.optionalAccessToken()).toBeNull();
    expect(refreshes).toBe(1);
    vi.setSystemTime(start + 60_000);
    expect(await gk.optionalAccessToken()).toBeNull();
    expect(refreshes).toBe(2);

    // Once the endpoint is back, the next refresh (here the REST sync's) brings enrichment back.
    github.tokenResponse = () => (refreshes++, Response.json({
      access_token: "gho_2", refresh_token: "ghr_2", expires_in: 8 * 3600, scope: "repo", token_type: "bearer",
    }));
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    expect([refreshes, github.graphqlRequests]).toEqual([3, 1]);
  });

  it("asks to reconnect when GitHub refuses an expiring token's refresh during enrichment", async () => {
    const github = new FakeGitHub();
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    const gk = await gatekeeper();
    await gk.reviews();
    await gk.expireSoon();
    github.tokenResponse = () => Response.json({ error: "bad_refresh_token" });

    await expect(gk.threads()).rejects.toThrow(/reconnect the account/);
  });

  it("asks to reconnect once another read finds the grant dead while optional refreshes are paused", async () => {
    const github = new FakeGitHub();
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    const gk = await gatekeeper();
    await gk.reviews();
    await gk.expireSoon();
    github.tokenResponse = () => new Response("unavailable", { status: 503 });
    expect((await gk.threads()).map(t => t.id)).toEqual(["501"]);

    github.tokenResponse = () => Response.json({ error: "bad_refresh_token" });
    await expect(gk.accessToken()).rejects.toThrow(/reconnect the account/);
    await expect(gk.threads()).rejects.toThrow(/reconnect the account/);
  });

  it("waits out a REST rate limit on the repository-name lookup before looking again", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.setThreadResolved(501, true);
    const gk = await gatekeeper();

    // Pin repo id 1 first, then advance past entity TTL so #currentRepoName() hits /repositories/1.
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    vi.setSystemTime(start + STALE);

    const resetAtSec = Math.floor((start + STALE) / 1000) + 120;
    let lookups = 0;
    github.repoRootOverride = () => (lookups++, new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "retry-after": "10",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetAtSec),
      },
    }));
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect([lookups, github.graphqlRequests]).toEqual([1, 1]);

    // Still throttled: the REST threads come back without asking GitHub again.
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", undefined]]);
    expect([lookups, github.graphqlRequests]).toEqual([1, 1]);

    // REST quota is back at its reset, and with it the enrichment.
    vi.setSystemTime(resetAtSec * 1000);
    github.repoRootOverride = undefined;
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    expect(github.graphqlRequests).toBe(2);
  });

  it("replays the repository-name lookup when a concurrent token refresh replaces the token", async () => {
    const github = new FakeGitHub();
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.setThreadResolved(501, true);
    const gk = await gatekeeper();

    const start = Date.now();
    vi.setSystemTime(start);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    vi.setSystemTime(start + STALE);

    let repoNameAttempts = 0;
    github.repoRootOverride = async (request) => {
      repoNameAttempts++;
      if (request.headers.get("authorization") === "Bearer test-token") {
        await gk.rotateToken("fresh-token");
        return new Response(JSON.stringify({ message: "Bad credentials" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json({
        id: 1, name: github.currentRepo, full_name: `${github.currentOwner}/${github.currentRepo}`,
        owner: { login: github.currentOwner }, html_url: `https://github.com/${github.currentOwner}/${github.currentRepo}`,
        description: null, visibility: "public", private: false, default_branch: "main",
      });
    };

    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    expect(repoNameAttempts).toBe(2);
  });

  it("still throws on credential, permission, and pinned-repository identity failures during GraphQL lookup", async () => {
    const github = new FakeGitHub();
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    const gk = await gatekeeper();

    // Pinned-repository identity mismatch must fail closed.
    github.graphqlOverride = () => ({
      data: { repository: { databaseId: 99, pullRequest: null } },
    });
    await expect(gk.threads()).rejects.toThrow(/out of the bound repository/i);

    // Null repository.databaseId with an unrelated reviewThreads error (not repository.databaseId) must fail closed.
    github.graphqlOverride = () => ({
      data: { repository: { databaseId: null, pullRequest: { reviewThreads: null } } },
      errors: [{ type: "INTERNAL", message: "Secret upstream detail", path: ["repository", "pullRequest", "reviewThreads"] }],
    });
    await expect(gk.threads()).rejects.toThrow(/out of the bound repository/i);

    // Missing repository with no transient GraphQL error must fail closed.
    github.graphqlOverride = () => ({
      data: { repository: null },
    });
    await expect(gk.threads()).rejects.toThrow(/was not found/i);

    // Partial reviewThreads: null with a FORBIDDEN GraphQL error must fail closed without leaking upstream text.
    github.graphqlOverride = () => ({
      data: { repository: { databaseId: 1, pullRequest: { reviewThreads: null } } },
      errors: [{ type: "FORBIDDEN", message: "Secret upstream policy detail", path: ["repository", "pullRequest", "reviewThreads"] }],
    });
    const partialDenied = await gk.threads().catch(err => err as Error);
    expect(partialDenied).toBeInstanceOf(Error);
    expect((partialDenied as Error).message).toMatch(/denied access/i);
    expect((partialDenied as Error).message).not.toContain("Secret upstream");

    // Partial reviewThreads.nodes: null with a FORBIDDEN GraphQL error must also fail closed.
    github.graphqlOverride = () => ({
      data: {
        repository: {
          databaseId: 1,
          pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: null } },
        },
      },
      errors: [{ type: "FORBIDDEN", message: "Resource not accessible", path: ["repository", "pullRequest", "reviewThreads", "nodes"] }],
    });
    await expect(gk.threads()).rejects.toThrow(/denied access/i);

    // No-data GraphQL response with FORBIDDEN listed after INTERNAL must fail closed with fixed message.
    github.graphqlOverride = () => ({
      data: null,
      errors: [
        { type: "INTERNAL", message: "Transient issue" },
        { type: "FORBIDDEN", message: "Secret upstream org policy" },
      ],
    });
    const noDataDenied = await gk.threads().catch(err => err as Error);
    expect(noDataDenied).toBeInstanceOf(Error);
    expect((noDataDenied as Error).message).toMatch(/denied access/i);
    expect((noDataDenied as Error).message).not.toContain("Secret upstream");

    // No-data GraphQL response with FORBIDDEN AND secondary rate limit text must still fail closed.
    github.graphqlOverride = () => ({
      data: null,
      errors: [
        { type: "FORBIDDEN", message: "Resource not accessible" },
        { type: "FORBIDDEN", message: "You have exceeded a secondary rate limit." },
      ],
    });
    await expect(gk.threads()).rejects.toThrow(/denied access/i);

    // Explicit HTTP 403 SAML SSO denial with quota headers must still fail closed.
    github.graphqlOverride = () => new Response(JSON.stringify({ message: "Resource protected by organization SAML enforcement" }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "x-github-sso": "required; url=https://github.com/orgs/acme/sso",
        "x-ratelimit-remaining": "0",
      },
    });
    const ssoDenied = await gk.threads().catch(err => err as Error);
    expect(ssoDenied).toBeInstanceOf(Error);
    expect((ssoDenied as Error).message).toMatch(/denied access/i);
    expect((ssoDenied as Error).message).not.toContain("SAML enforcement");

    // Explicit HTTP 403 permission denial with quota headers must still fail closed.
    github.graphqlOverride = () => new Response(JSON.stringify({ message: "Resource not accessible by integration" }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
      },
    });
    await expect(gk.threads()).rejects.toThrow(/denied access/i);

    // HTTP 403 carrying a structured GraphQL FORBIDDEN error with quota headers must fail closed.
    github.graphqlOverride = () => new Response(JSON.stringify({
      errors: [{ type: "FORBIDDEN", message: "Secret structured denial" }],
    }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
      },
    });
    const structured403 = await gk.threads().catch(err => err as Error);
    expect(structured403).toBeInstanceOf(Error);
    expect((structured403 as Error).message).toMatch(/denied access/i);
    expect((structured403 as Error).message).not.toContain("Secret structured");

    // Upstream 404 spoofing "out of the bound repository" must not forward upstream text.
    github.graphqlOverride = () => new Response(JSON.stringify({
      message: "Secret moved out of the bound repository leak",
    }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
    const spoofed404 = await gk.threads().catch(err => err as Error);
    expect(spoofed404).toBeInstanceOf(Error);
    expect((spoofed404 as Error).message).toMatch(/was not found/i);
    expect((spoofed404 as Error).message).not.toContain("Secret moved");

    // HTTP 403 with invalid Retry-After header must not be treated as rate-limited.
    github.graphqlOverride = () => new Response(JSON.stringify({ message: "Forbidden" }), {
      status: 403,
      headers: {
        "content-type": "application/json",
        "retry-after": "-1",
      },
    });
    await expect(gk.threads()).rejects.toThrow(/denied access/i);

    // HTTP 403 with non-string JSON `message` field must still fail closed (never throw TypeError into fallback).
    github.graphqlOverride = () => new Response(JSON.stringify({ message: { nested: true } }), {
      status: 403,
      headers: { "content-type": "application/json" },
    });
    await expect(gk.threads()).rejects.toThrow(/denied access/i);

    // Non-rate-limited 403 (even with malformed JSON error body) must fail closed.
    github.graphqlOverride = () => new Response("{not-json", {
      status: 403,
      headers: { "content-type": "application/json" },
    });
    await expect(gk.threads()).rejects.toThrow(/denied access/i);

    // Unreadable 403 body with x-ratelimit-remaining: 0 is ambiguous (could be a permission denial)
    // so it must fail closed without persisting a cooldown.
    const resetSec = Math.floor(Date.now() / 1000) + 120;
    github.graphqlOverride = () => new Response("{not-json", {
      status: 403,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetSec),
      },
    });
    await expect(gk.threads()).rejects.toThrow(/denied access/i);

    // Plain-text/HTML 403 with x-ratelimit-remaining: 0 and no rate-limit message must also fail
    // closed without persisting a cooldown.
    github.graphqlOverride = () => new Response("Forbidden", {
      status: 403,
      headers: {
        "content-type": "text/plain",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetSec),
      },
    });
    await expect(gk.threads()).rejects.toThrow(/denied access/i);

    // Credential expiry (401, even with unreadable/malformed body) must still fail closed and
    // must still reach /graphql (proving the ambiguous 403 above did not persist a cooldown).
    const callsBefore401 = github.graphqlRequests;
    github.graphqlOverride = () => new Response("{not-json", {
      status: 401,
      headers: { "content-type": "application/json" },
    });
    await expect(gk.threads()).rejects.toThrow(/credentials have expired/i);
    expect(github.graphqlRequests).toBe(callsBefore401 + 1);
  });

  it("still throws on truncated 401, 403, and 404 responses during repository-name lookup", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.setThreadResolved(501, true);
    const gk = await gatekeeper();

    // Pin repo id 1 and populate caches, then advance past TTL so #currentRepoName() hits /repositories/1.
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    vi.setSystemTime(start + STALE);

    github.repoRootOverride = () => new Response("{not-json", {
      status: 403,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-remaining": "0",
      },
    });
    await expect(gk.threads()).rejects.toThrow(/denied access/i);

    github.repoRootOverride = () => new Response("Forbidden", {
      status: 403,
      headers: {
        "content-type": "text/plain",
        "x-ratelimit-remaining": "0",
      },
    });
    await expect(gk.threads()).rejects.toThrow(/denied access/i);

    github.repoRootOverride = () => new Response("{not-json", {
      status: 404,
      headers: { "content-type": "application/json" },
    });
    await expect(gk.threads()).rejects.toThrow(/was not found/i);

    github.repoRootOverride = () => new Response("{not-json", {
      status: 401,
      headers: { "content-type": "application/json" },
    });
    await expect(gk.threads()).rejects.toThrow(/credentials have expired/i);
  });

  it("keeps reading thread resolution after the repository is renamed and its old name is reused", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Before rename");
    github.setThreadResolved(501, true);
    const gk = await gatekeeper();

    // First read pins repository id 1 under acme/widgets.
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);

    // Repo id 1 is renamed to acme/widgets-renamed, while another repo (id 99) takes acme/widgets.
    github.currentRepo = "widgets-renamed";
    github.setThreadResolved(501, false);
    vi.setSystemTime(start + STALE);

    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", false]]);
  });

  it("does not cache a scan that stops before the last page or has unreadable comment lists", async () => {
    const github = new FakeGitHub();
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    github.addComment(502, 10, "ada", "Thread two");
    github.setThreadResolved(501, true);
    github.setThreadResolved(502, true);

    // Page 1 reports hasNextPage: true with a null cursor and no errors array.
    github.graphqlOverride = () => ({
      data: {
        repository: {
          databaseId: 1,
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: true, endCursor: null },
              nodes: [{ isResolved: true, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } }],
            },
          },
        },
      },
    });
    const gk = await gatekeeper();

    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([
      ["501", true],
      ["502", undefined],
    ]);

    // Repeated cursor stops early and must also stay uncached.
    github.graphqlOverride = () => ({
      data: {
        repository: {
          databaseId: 1,
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: true, endCursor: "stuck" },
              nodes: [{ isResolved: true, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } }],
            },
          },
        },
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([
      ["501", true],
      ["502", undefined],
    ]);

    // Unreadable comment list (comments.nodes: null) must not cache 502 as a known miss either.
    github.graphqlOverride = () => ({
      data: {
        repository: {
          databaseId: 1,
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { isResolved: true, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } },
                { isResolved: true, isOutdated: false, comments: { nodes: null } },
              ],
            },
          },
        },
      },
    });
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([
      ["501", true],
      ["502", undefined],
    ]);

    // Once GraphQL recovers, the next read within TTL fetches cleanly and populates both.
    github.graphqlOverride = undefined;
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([
      ["501", true],
      ["502", true],
    ]);
  });

  it("prevents an older slow scan from overwriting a newer scan and expires TTL from scan start", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "Thread one");
    const gk = await gatekeeper();

    // Hold scan A (started at t=0, returning isResolved: true) in flight.
    const scanAResponse = Promise.withResolvers<unknown>();
    let calls = 0;
    github.graphqlOverride = () => {
      calls++;
      if (calls === 1) {
        return scanAResponse.promise;
      }
      return {
        data: {
          repository: {
            databaseId: 1,
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ isResolved: false, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } }],
              },
            },
          },
        },
      };
    };

    const scanA = gk.threads();
    await vi.waitUntil(() => github.graphqlRequests === 1);

    // Past TTL, scan B starts at t=31s and finishes with the reopened state (false).
    vi.setSystemTime(start + STALE);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", false]]);

    // Scan A finishes later with the old state (true), but must not overwrite scan B's cache.
    scanAResponse.resolve({
      data: {
        repository: {
          databaseId: 1,
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ isResolved: true, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } }],
            },
          },
        },
      },
    });
    expect((await scanA).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);

    vi.setSystemTime(start + STALE + 1_000);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", false]]);
    expect(github.graphqlRequests).toBe(2);
    // A slow scan that starts at t=100s and finishes at t=120s must expire by t=131s (from start, not completion).
    const slowStart = start + 100_000;
    vi.setSystemTime(slowStart);
    github.graphqlOverride = async () => {
      vi.setSystemTime(slowStart + 20_000);
      return {
        data: {
          repository: {
            databaseId: 1,
            pullRequest: {
              reviewThreads: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ isResolved: false, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } }],
              },
            },
          },
        },
      };
    };
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", false]]);
    expect(github.graphqlRequests).toBe(3);

    // At slowStart + 31s (only 11s after completion), TTL from scan start has expired.
    vi.setSystemTime(slowStart + STALE);
    github.graphqlOverride = undefined;
    github.setThreadResolved(501, true);
    expect((await gk.threads()).map(t => [t.id, t.isResolved])).toEqual([["501", true]]);
    expect(github.graphqlRequests).toBe(4);
  });

  it("coalesces multiple readers onto a single replacement scan after joining an uncovered in-flight scan", async () => {
    const github = new FakeGitHub();
    const start = Date.now();
    vi.setSystemTime(start);
    github.addReview(10, "ada", "COMMENTED");
    github.addComment(501, 10, "ada", "First thread");
    const gk = await gatekeeper();

    // Prime pullReviewComments at t=0 with only 501.
    await gk.reviews();

    // At t=25s, pullReviewComments is still fresh; start scan A (only knows 501) and hold it.
    vi.setSystemTime(start + 25_000);
    const scanAResponse = Promise.withResolvers<unknown>();
    const scanBResponse = Promise.withResolvers<unknown>();
    let graphqlCalls = 0;
    github.graphqlOverride = () => {
      graphqlCalls++;
      if (graphqlCalls === 1) return scanAResponse.promise;
      if (graphqlCalls === 2) return scanBResponse.promise;
      throw new Error(`unexpected extra GraphQL scan #${graphqlCalls}`);
    };

    const scanA = gk.threads();
    await vi.waitUntil(() => github.graphqlRequests === 1);

    // At t=31s, pullReviewComments TTL expired so REST syncs new thread 502, while scan A
    // (started at t=25s) is still within its 30s TTL. Hold REST sync until both B and C enter it,
    // then release so both join scan A with [501, 502].
    vi.setSystemTime(start + STALE);
    github.addReview(11, "ada", "COMMENTED");
    github.addComment(502, 11, "ada", "Second thread");
    const syncGate = Promise.withResolvers<void>();
    github.sinceCommentGate = syncGate.promise;
    const readerB = gk.threads();
    const readerC = gk.threads();
    await vi.waitUntil(() => github.sinceCommentRequests === 2);
    github.sinceCommentGate = undefined;
    syncGate.resolve();
    // Flush microtasks so both B and C finish REST sync and park on scan A's promise.
    for (let i = 0; i < 10; i++) {
      await Promise.resolve();
    }

    // Release scan A with only 501: B and C both wake up uncovered and must coalesce onto ONE
    // replacement scan (call #2), never issuing a third GraphQL request.
    scanAResponse.resolve({
      data: {
        repository: {
          databaseId: 1,
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ isResolved: false, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } }],
            },
          },
        },
      },
    });
    await vi.waitUntil(() => github.graphqlRequests === 2);
    scanBResponse.resolve({
      data: {
        repository: {
          databaseId: 1,
          pullRequest: {
            reviewThreads: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                { isResolved: false, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "501" }] } },
                { isResolved: true, isOutdated: false, comments: { nodes: [{ fullDatabaseId: "502" }] } },
              ],
            },
          },
        },
      },
    });

    expect((await scanA).map(t => [t.id, t.isResolved])).toEqual([["501", false]]);
    expect((await readerB).map(t => [t.id, t.isResolved])).toEqual([["501", false], ["502", true]]);
    expect((await readerC).map(t => [t.id, t.isResolved])).toEqual([["501", false], ["502", true]]);
    expect(github.graphqlRequests).toBe(2);
  });
});
