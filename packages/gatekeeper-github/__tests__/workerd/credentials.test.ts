// The account's credential lifecycle against GitHub's token endpoint, faked at `fetch`: an
// expiring grant (GitHub's default for OAuth apps since August 2026) is refreshed before its
// eight hours run out, each refresh rotates both tokens, a dead refresh token reaches the Workshop
// as `credentialsExpired()` exactly once, and a non-expiring grant -- including one stored before
// refresh was supported -- is served as it always was.

import { env, runInDurableObject } from "cloudflare:test";
import { RpcStub, RpcTarget } from "cloudflare:workers";
import { isCredentialsExpired } from "@gadgets/gatekeeper-kit/credentials";
import type { GatekeeperConnectCallback } from "@gadgets/workshop-shared/gatekeeper";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectCallbackEvents, type MergePullRequestActionData, type PostReviewActionData,
} from "./worker";

const TOKEN_URL = "https://github.com/login/oauth/access_token";

/** Inside the 60s refresh skew, so the next read refreshes. */
const NEARLY_EXPIRED = 30;
const EIGHT_HOURS = 8 * 60 * 60;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { "content-type": "application/json" },
  });
}

function tokens(n: number, expiresIn = EIGHT_HOURS): Record<string, unknown> {
  return {
    access_token: `gho_${n}`,
    refresh_token: `ghr_${n}`,
    expires_in: expiresIn,
    refresh_token_expires_in: 15_897_600,
    scope: "repo,read:user,user:email",
    token_type: "bearer",
  };
}

/** GitHub's token endpoint and REST API, answered by the test's handlers. */
class FakeGitHub {
  /** Form parameters of every token-endpoint request, in order. */
  readonly tokenRequests: Record<string, string>[] = [];
  /** Bearer tokens presented to REST API reads, in order. */
  readonly apiTokens: string[] = [];
  /** REST API writes as `METHOD path`, in order. */
  readonly writes: string[] = [];
  /** The JSON body of each write in `writes`, or undefined for one without. */
  readonly writeBodies: unknown[] = [];
  /** Access tokens revoked through `DELETE /applications/{client_id}/token`, in order. */
  readonly revoked: string[] = [];
  onRevoke: (token: string) => void | Promise<void> = () => {};
  respondRevoke: () => Response = () => new Response(null, { status: 204 });
  respondToken: (params: Record<string, string>) => Response | Promise<Response> =
    () => json({ error: "unexpected_token_request" }, 500);
  respondApi: (token: string, path: string) => Response | Promise<Response> =
    () => json({ login: "octocat", name: "Octo Cat", avatar_url: "https://avatars.example/1" });
  respondWrite: (write: string, body: unknown) => Response | Promise<Response> =
    () => json({ message: "unexpected write" }, 500);

  constructor() {
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
      this.#handle(new Request(input, init)));
  }

  /** Token-endpoint requests that redeemed a refresh token. */
  refreshes(): string[] {
    return this.tokenRequests
      .filter(params => params.grant_type === "refresh_token")
      .map(params => params.refresh_token);
  }

  async #handle(request: Request): Promise<Response> {
    if (request.url === TOKEN_URL) {
      const form = await request.formData();
      const params = Object.fromEntries([...form].map(([key, value]) => [key, String(value)]));
      this.tokenRequests.push(params);
      return await this.respondToken(params);
    }
    const url = new URL(request.url);
    if (url.hostname === "api.github.com" && request.method === "GET") {
      const token = request.headers.get("Authorization")?.replace(/^Bearer /, "") ?? "";
      this.apiTokens.push(token);
      return await this.respondApi(token, url.pathname);
    }
    if (url.hostname === "api.github.com" && ["POST", "PUT", "DELETE"].includes(request.method) &&
        url.pathname !== "/applications/test-client/token") {
      const write = `${request.method} ${url.pathname}`;
      const text = await request.text();
      const body: unknown = text ? JSON.parse(text) : undefined;
      this.writes.push(write);
      this.writeBodies.push(body);
      return await this.respondWrite(write, body);
    }
    if (url.pathname === "/applications/test-client/token" && request.method === "DELETE") {
      const token = (await request.json<{ access_token: string }>()).access_token;
      this.revoked.push(token);
      await this.onRevoke(token);
      return this.respondRevoke();
    }
    throw new Error(`unexpected request: ${request.method} ${request.url}`);
  }
}

type TestExports = {
  TestConnectCallback(options: { props: { name: string } }): Fetcher<GatekeeperConnectCallback>;
};

const exportsOf = (state: DurableObjectState) => state.exports as unknown as TestExports;

let connections = 0;

/** Connects a fresh account through the OAuth flow, with GitHub answering the code exchange. */
async function connect(github: FakeGitHub, exchange: Record<string, unknown>) {
  const name = `account-${++connections}`;
  const id = env.USER_ACCOUNT.newUniqueId();
  const account = env.USER_ACCOUNT.get(id);
  await runInDurableObject(account, async (instance, state) => {
    await instance.setCallback(
      exportsOf(state).TestConnectCallback({ props: { name } }), "initiation-nonce");
  });
  github.respondToken = () => json(exchange);
  const begun = await account.beginOAuthFlow("initiation-nonce");
  expect(await account.acceptAuthCode("code", begun!.oauthNonce)).not.toBeNull();
  github.tokenRequests.length = 0;
  return { account, id, events: () => connectCallbackEvents.get(name) ?? [] };
}

/** `GatekeeperUser.describe()`, the account's own GitHub call, as plain data. */
async function describeAccount(userObjectId: string) {
  return await env.TEST_HOOKS.get(env.TEST_HOOKS.idFromName("credentials"))
    .describeAccount(userObjectId);
}

/** `GitHubVerifier.hasRepoAccess()` as the account, as plain data. */
async function hasRepoAccess(userObjectId: string, repoId: number) {
  return await env.TEST_HOOKS.get(env.TEST_HOOKS.idFromName("credentials"))
    .hasRepoAccess(userObjectId, repoId);
}

/** Stands in for the overseer's approval queue, which a submit must reach. */
class TestApprovalQueue extends RpcTarget {
  async submitAction(): Promise<void> {}
}

/** The git cache an apply is handed; neither a review's nor a merge's apply calls it. */
class UnusedGitCache extends RpcTarget {}

/** A one-comment review of pull request #7. */
const REVIEW: PostReviewActionData = {
  type: "postReview", approvalId: 1, submittedAt: 0, owner: "octo", repo: "repo",
  pullId: "7", provisionalReviewId: "~r1",
  review: {
    revision: { baseSha: "a".repeat(40), headSha: "b".repeat(40) },
    decision: "comment",
    diffComments: [{
      provisionalCommentId: "~c1", bodyMarkdown: "nit", target: { path: "a.ts", line: 3, side: "new" },
    }],
  },
};

/** A review of pull request #7 with a summary, a line comment and a file-level comment. */
const FILE_REVIEW: PostReviewActionData = {
  ...REVIEW,
  review: {
    ...REVIEW.review,
    decision: "requestChanges",
    bodyMarkdown: "Summary",
    diffComments: [
      ...REVIEW.review.diffComments!,
      { provisionalCommentId: "~c2", bodyMarkdown: "whole file", target: { path: "b.ts", subjectType: "file" } },
    ],
  },
};

/** A merge of pull request #7, bound to head `b…`. */
const MERGE: MergePullRequestActionData = {
  type: "mergePullRequest", approvalId: 1, submittedAt: 0, owner: "octo", repo: "repo",
  pullId: "7", expectedHeadSha: "b".repeat(40), headBranch: "topic",
};

/**
 * Queues `action` as the account.
 * @returns Its apply, as plain data, with its discard as `reject`.
 */
async function queueAction(userObjectId: string, action: PostReviewActionData | MergePullRequestActionData) {
  const facet = `apply-${++connections}`;
  const props = { userObjectId, resourceKind: "repo", owner: "octo", repo: "repo" } as const;
  const hooks = env.TEST_HOOKS.get(env.TEST_HOOKS.idFromName("credentials"));
  const description = { title: action.type, description: "test", implementsRevert: false };
  // The caller keeps ownership of a stub it passes as a param (see capnweb's README).
  using queue = new RpcStub(new TestApprovalQueue());
  const submitted = action.type === "postReview"
    ? await hooks.submitReview(facet, props, queue, action, description)
    : await hooks.submitMerge(facet, props, queue, action, description);
  expect(submitted).not.toHaveProperty("error");
  return Object.assign(async () => {
    using cache = new RpcStub(new UnusedGitCache());
    return await hooks.applyAction(facet, props, action.approvalId, cache as never);
  }, {
    reject: async () => await hooks.rejectAction(facet, props, action.approvalId),
  });
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("UserAccount with an expiring grant", () => {
  it("refreshes before expiry, redeeming each rotated refresh token once", async () => {
    const github = new FakeGitHub();
    const { account, events } = await connect(github, tokens(1, NEARLY_EXPIRED));
    const issued = [tokens(2, NEARLY_EXPIRED), tokens(3)];
    github.respondToken = () => json(issued.shift());

    expect(await account.getAccessToken()).toBe("gho_2");
    expect(await account.getAccessToken()).toBe("gho_3");
    expect(await account.getAccessToken()).toBe("gho_3");

    expect(github.refreshes()).toEqual(["ghr_1", "ghr_2"]);
    expect(github.tokenRequests[0]).toMatchObject({
      grant_type: "refresh_token", client_id: "test-client", client_secret: "test-secret",
    });
    expect(await account.getScopes()).toEqual(["repo", "read:user", "user:email"]);
    expect(events()).toEqual(["complete"]);
  });

  it("serves concurrent reads from a single refresh", async () => {
    const github = new FakeGitHub();
    const { account } = await connect(github, tokens(1, NEARLY_EXPIRED));
    const release = Promise.withResolvers<void>();
    github.respondToken = async () => {
      await release.promise;
      return json(tokens(2));
    };

    const reads = Array.from({ length: 5 }, () => account.getAccessToken());
    await vi.waitUntil(() => github.tokenRequests.length > 0);
    release.resolve();

    expect(await Promise.all(reads)).toEqual(Array(5).fill("gho_2"));
    expect(github.refreshes()).toEqual(["ghr_1"]);
  });

  it("reports a dead refresh token to the Workshop once and stops serving the grant", async () => {
    const github = new FakeGitHub();
    const { account, events } = await connect(github, tokens(1, NEARLY_EXPIRED));
    // GitHub's answer for an expired, revoked, or already-used refresh token.
    github.respondToken = () => json({
      error: "bad_refresh_token",
      error_description: "The refresh token passed is incorrect or expired.",
    });

    expect(isCredentialsExpired(await rejection(account.getAccessToken()))).toBe(true);
    expect(isCredentialsExpired(await rejection(account.getAccessToken()))).toBe(true);

    expect(github.refreshes()).toEqual(["ghr_1"]);
    expect(events()).toEqual(["complete", "credentialsExpired"]);
  });

  it("does not treat a token-endpoint outage as expiry", async () => {
    const github = new FakeGitHub();
    const { account, events } = await connect(github, tokens(1, NEARLY_EXPIRED));
    github.respondToken = () => new Response("unavailable", { status: 503 });

    expect(isCredentialsExpired(await rejection(account.getAccessToken()))).toBe(false);

    github.respondToken = () => json(tokens(2));
    expect(await account.getAccessToken()).toBe("gho_2");
    expect(github.refreshes()).toEqual(["ghr_1", "ghr_1"]);
    expect(events()).toEqual(["complete"]);
  });

  it("fails a request whose token a refresh replaced in flight as retryable, not expired",
    async () => {
      const github = new FakeGitHub();
      const { account, id, events } = await connect(github, tokens(1, NEARLY_EXPIRED));
      const issued = [tokens(2, NEARLY_EXPIRED), tokens(3)];
      github.respondToken = () => json(issued.shift());
      const release = Promise.withResolvers<void>();
      github.respondApi = async () => {
        await release.promise;
        return json({ message: "Bad credentials" }, 401);
      };

      const described = describeAccount(id.toString());
      await vi.waitUntil(() => github.apiTokens.length > 0);
      // A concurrent read refreshes while the request is in flight, which makes GitHub reject the
      // token the request presented.
      expect(await account.getAccessToken()).toBe("gho_3");
      release.resolve();

      expect(await described)
        .toEqual({ error: "GitHub credentials were renewed during this request. Please retry it." });
      expect(github.apiTokens).toEqual(["gho_2"]);
      expect(github.refreshes()).toEqual(["ghr_1", "ghr_2"]);
      expect(events()).toEqual(["complete"]);

      github.respondApi = () => json({ login: "octocat", avatar_url: "https://avatars.example/1" });
      expect(await describeAccount(id.toString())).toMatchObject({ ok: { uniqueName: "octocat" } });
    });

  it("replays an observer check whose token a refresh replaced in flight", async () => {
    const github = new FakeGitHub();
    const { account, id, events } = await connect(github, tokens(1, NEARLY_EXPIRED));
    const issued = [tokens(2, NEARLY_EXPIRED), tokens(3)];
    github.respondToken = () => json(issued.shift());
    const release = Promise.withResolvers<void>();
    github.respondApi = async token => {
      if (token === "gho_3") return json({ id: 42, full_name: "octo/repo" });
      await release.promise;
      return json({ message: "Bad credentials" }, 401);
    };

    const checked = hasRepoAccess(id.toString(), 42);
    await vi.waitUntil(() => github.apiTokens.length > 0);
    expect(await account.getAccessToken()).toBe("gho_3");
    release.resolve();

    expect(await checked).toEqual({ ok: true });
    expect(github.apiTokens).toEqual(["gho_2", "gho_3"]);
    expect(events()).toEqual(["complete"]);
  });

  it.each([403, 404])("still reads an observer check's %i as no access", async status => {
    const github = new FakeGitHub();
    const { id, events } = await connect(github, tokens(1));
    github.respondApi = () => json({ message: "Not Found" }, status);

    expect(await hasRepoAccess(id.toString(), 42)).toEqual({ ok: false });
    expect(events()).toEqual(["complete"]);
  });

  it("applies a review with no follow-up reads, and re-applying it posts nothing", async () => {
    const github = new FakeGitHub();
    const { id } = await connect(github, tokens(1));
    github.respondWrite = () => json({ id: 99 });
    const reads: string[] = [];
    github.respondApi = (_token, path) => {
      reads.push(path);
      return json({ id: 1 });
    };
    const apply = await queueAction(id.toString(), REVIEW);

    expect(await apply()).not.toHaveProperty("error");
    // Recorded as applied, so a re-delivered apply succeeds without posting a second review.
    expect(await apply()).not.toHaveProperty("error");
    expect(github.writes).toEqual(["POST /repositories/1/pulls/7/reviews"]);
    // At most the bound repository's one-time identity read; nothing about the review.
    expect(reads.filter(path => path !== "/repos/octo/repo")).toEqual([]);
  });

  it("applies a review with a file-level comment as a pending review it then submits", async () => {
    const github = new FakeGitHub();
    const { id } = await connect(github, tokens(1));
    github.respondApi = () => json({ id: 1 });
    github.respondWrite = write => write === "POST /graphql"
      ? json({ data: { addPullRequestReviewThread: { thread: { id: "T_1" } } } })
      : json({ id: 99, node_id: "PRR_99" });
    const apply = await queueAction(id.toString(), FILE_REVIEW);

    expect(await apply()).not.toHaveProperty("error");
    expect(github.writes).toEqual([
      "POST /repositories/1/pulls/7/reviews",
      "POST /graphql",
      "POST /repositories/1/pulls/7/reviews/99/events",
    ]);
    const [created, thread, submitted] = github.writeBodies as Record<string, unknown>[];
    // Left pending, with no event and only the line comments, which create-review can take.
    expect(created).toEqual({
      commit_id: "b".repeat(40),
      comments: [{ path: "a.ts", body: "nit", line: 3, side: "RIGHT" }],
    });
    expect(thread).toMatchObject({
      variables: { review: "PRR_99", path: "b.ts", body: "whole file" },
    });
    // A file-level thread, added to this pending review.
    const query = (thread as { query: string }).query.replace(/\s+/g, " ");
    expect(query).toContain("addPullRequestReviewThread(input: {");
    expect(query).toContain("pullRequestReviewId: $review");
    expect(query).toContain("subjectType: FILE");
    expect(submitted).toEqual({ event: "REQUEST_CHANGES", body: "Summary" });
  });

  it("deletes the pending review when a file-level comment fails, so the apply can be retried", async () => {
    const github = new FakeGitHub();
    const { id } = await connect(github, tokens(1));
    github.respondApi = () => json({ id: 1 });
    github.respondWrite = write => write === "POST /graphql"
      ? json({ data: { addPullRequestReviewThread: null }, errors: [{ message: "Path is invalid" }] })
      : write.startsWith("DELETE ") ? new Response(null, { status: 204 }) : json({ id: 99, node_id: "PRR_99" });
    const apply = await queueAction(id.toString(), FILE_REVIEW);

    expect(JSON.stringify(await apply())).toContain("Path is invalid");
    expect(github.writes).toEqual([
      "POST /repositories/1/pulls/7/reviews",
      "POST /graphql",
      "DELETE /repositories/1/pulls/7/reviews/99",
    ]);
  });

  it("clears a pending review an earlier attempt could not delete, then applies the review", async () => {
    const github = new FakeGitHub();
    const { id } = await connect(github, tokens(1));
    let attempt = 1;
    const reviewReads: string[] = [];
    github.respondApi = (_token, path) => {
      if (path.includes("/reviews/")) reviewReads.push(path);
      if (path === "/repositories/1/pulls/7/reviews/99") return json({ id: 99, state: "PENDING" });
      return json({ id: 1 });
    };
    github.respondWrite = write => {
      if (write === "POST /graphql") {
        return attempt === 1
          ? json({ data: { addPullRequestReviewThread: null }, errors: [{ message: "Something went wrong" }] })
          : json({ data: { addPullRequestReviewThread: { thread: { id: "T_1" } } } });
      }
      if (write.startsWith("DELETE ")) {
        return attempt === 1 ? json({ message: "Server Error" }, 500) : new Response(null, { status: 204 });
      }
      return attempt === 1 ? json({ id: 99, node_id: "PRR_99" }) : json({ id: 100, node_id: "PRR_100" });
    };
    const apply = await queueAction(id.toString(), FILE_REVIEW);

    expect(await apply()).toHaveProperty("error");
    attempt = 2;
    github.writes.length = 0;
    expect(await apply()).not.toHaveProperty("error");
    expect(reviewReads[0]).toBe("/repositories/1/pulls/7/reviews/99");
    expect(github.writes).toEqual([
      "DELETE /repositories/1/pulls/7/reviews/99",
      "POST /repositories/1/pulls/7/reviews",
      "POST /graphql",
      "POST /repositories/1/pulls/7/reviews/100/events",
    ]);
  });

  it("records a review whose submit landed but whose reply was lost as applied, posting nothing more", async () => {
    const github = new FakeGitHub();
    const { id } = await connect(github, tokens(1));
    let submitted = false;
    github.respondApi = (_token, path) => {
      if (path === "/repositories/1/pulls/7/reviews/99") {
        return json({ id: 99, state: submitted ? "CHANGES_REQUESTED" : "PENDING" });
      }
      return json({ id: 1 });
    };
    github.respondWrite = write => {
      if (write === "POST /graphql") {
        return json({ data: { addPullRequestReviewThread: { thread: { id: "T_1" } } } });
      }
      if (write.endsWith("/events")) {
        submitted = true;
        return json({ message: "Server Error" }, 500);
      }
      // Submitted, the review is no longer pending, so GitHub refuses to delete it.
      if (write.startsWith("DELETE ")) return json({ message: "Unprocessable Entity" }, 422);
      return json({ id: 99, node_id: "PRR_99" });
    };
    const apply = await queueAction(id.toString(), FILE_REVIEW);

    expect(await apply()).toHaveProperty("error");
    github.writes.length = 0;
    expect(await apply()).not.toHaveProperty("error");
    expect(github.writes).toEqual([]);
  });

  it("refuses to record a draft someone submitted on GitHub as this review applied", async () => {
    const github = new FakeGitHub();
    const { id } = await connect(github, tokens(1));
    github.respondApi = (_token, path) => path === "/repositories/1/pulls/7/reviews/99"
      // Submitted by hand with a verdict of its own, before this action's submit was attempted.
      ? json({ id: 99, state: "COMMENTED" })
      : json({ id: 1 });
    github.respondWrite = write => {
      if (write === "POST /graphql") {
        return json({ data: { addPullRequestReviewThread: null }, errors: [{ message: "Something went wrong" }] });
      }
      if (write.startsWith("DELETE ")) return json({ message: "Server Error" }, 500);
      return json({ id: 99, node_id: "PRR_99" });
    };
    const apply = await queueAction(id.toString(), FILE_REVIEW);

    expect(await apply()).toHaveProperty("error");
    github.writes.length = 0;
    expect(JSON.stringify(await apply())).toContain("can't confirm what was published");
    expect(github.writes).toEqual([]);
  });

  it("deletes the pending review a failed apply left when the review is discarded", async () => {
    const github = new FakeGitHub();
    const { id } = await connect(github, tokens(1));
    github.respondApi = () => json({ id: 1 });
    let deleteStatus = 500;
    github.respondWrite = write => {
      if (write === "POST /graphql") {
        return json({ data: { addPullRequestReviewThread: null }, errors: [{ message: "Something went wrong" }] });
      }
      if (write.startsWith("DELETE ")) {
        return deleteStatus === 204 ? new Response(null, { status: 204 }) : json({ message: "Server Error" }, deleteStatus);
      }
      return json({ id: 99, node_id: "PRR_99" });
    };
    const apply = await queueAction(id.toString(), FILE_REVIEW);

    expect(await apply()).toHaveProperty("error");
    deleteStatus = 204;
    github.writes.length = 0;
    expect(await apply.reject()).not.toHaveProperty("error");
    expect(github.writes).toEqual(["DELETE /repositories/1/pulls/7/reviews/99"]);
  });

  it("discards a review whose pending review GitHub will not delete", async () => {
    const github = new FakeGitHub();
    const { id } = await connect(github, tokens(1));
    github.respondApi = () => json({ id: 1 });
    github.respondWrite = write => {
      if (write === "POST /graphql") {
        return json({ data: { addPullRequestReviewThread: null }, errors: [{ message: "Something went wrong" }] });
      }
      if (write.startsWith("DELETE ")) return json({ message: "Server Error" }, 500);
      return json({ id: 99, node_id: "PRR_99" });
    };
    const apply = await queueAction(id.toString(), FILE_REVIEW);

    expect(await apply()).toHaveProperty("error");
    expect(await apply.reject()).not.toHaveProperty("error");
  });

  it("names what a 422 found invalid", async () => {
    const github = new FakeGitHub();
    const { id } = await connect(github, tokens(1));
    github.respondApi = () => json({ id: 1 });
    github.respondWrite = () => json({
      message: "Unprocessable Entity", errors: ["Line could not be resolved"], status: "422",
    }, 422);
    const apply = await queueAction(id.toString(), REVIEW);

    expect(JSON.stringify(await apply())).toContain("Unprocessable Entity: Line could not be resolved");
  });

  it("finishes applying a merge whose lost-reply check lost its token to a refresh", async () => {
    const github = new FakeGitHub();
    const { account, id, events } = await connect(github, tokens(1));
    github.respondToken = () => json(tokens(2));
    // Already merged: the apply re-reads the pull request to tell its own lost reply apart.
    github.respondWrite = () => json({ message: "Pull Request is not mergeable" }, 405);
    const release = Promise.withResolvers<void>();
    const pullReads: string[] = [];
    github.respondApi = async (token, path) => {
      if (path !== "/repositories/1/pulls/7") return json({ id: 1 });
      pullReads.push(token);
      if (token === "gho_2") {
        return json({ merged_at: "2026-01-02T00:00:00Z", head: { sha: MERGE.expectedHeadSha } });
      }
      await release.promise;
      return json({ message: "Bad credentials" }, 401);
    };
    const apply = await queueAction(id.toString(), MERGE);

    const applied = apply();
    await vi.waitUntil(() => pullReads.length > 0);
    // Another request saw the token rejected and refreshed past it while this read was in flight.
    expect(await account.reportTokenRejected("gho_1")).toBe("superseded");
    release.resolve();

    expect(await applied).not.toHaveProperty("error");
    expect(github.writes).toEqual(["PUT /repositories/1/pulls/7/merge"]);
    expect(pullReads).toEqual(["gho_1", "gho_2"]);
    expect(events()).toEqual(["complete"]);
  });

  it("heals a rejection of the current token by refreshing past it", async () => {
    const github = new FakeGitHub();
    const { account, events } = await connect(github, tokens(1));
    github.respondToken = () => json(tokens(2));

    expect(await account.reportTokenRejected("gho_1")).toBe("superseded");
    expect(await account.getAccessToken()).toBe("gho_2");
    expect(events()).toEqual(["complete"]);
  });

  it("revokes a refresh that lands while a disconnect is revoking", async () => {
    const github = new FakeGitHub();
    const { account } = await connect(github, tokens(1, NEARLY_EXPIRED));
    const release = Promise.withResolvers<void>();
    github.respondToken = async () => {
      await release.promise;
      return json(tokens(2));
    };
    const read = rejection(account.getAccessToken());
    // The refresh lands while the disconnect waits on GitHub to revoke the old token.
    github.onRevoke = async token => {
      if (token !== "gho_1") return;
      release.resolve();
      await read.catch(() => undefined);
    };
    await vi.waitUntil(() => github.tokenRequests.length > 0);
    await account.revoke();

    expect(isCredentialsExpired(await read)).toBe(true);
    expect(github.revoked).toEqual(["gho_1", "gho_2"]);
    expect(isCredentialsExpired(await rejection(account.getAccessToken()))).toBe(true);
  });

  it("logs a refused revocation by its status alone, never GitHub's answer", async () => {
    const github = new FakeGitHub();
    const { account } = await connect(github, tokens(1));
    github.respondRevoke = () => json({ message: "SECRET_REVOCATION_BODY" }, 422);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await account.revoke();

      expect(github.revoked).toEqual(["gho_1"]);
      expect(logged).toHaveBeenCalledWith(
        expect.objectContaining({ event: "oauth.token.revoke.failed", status: 422 }));
      expect(JSON.stringify(logged.mock.calls)).not.toContain("SECRET_REVOCATION_BODY");
    } finally {
      logged.mockRestore();
    }
  });
});

describe("UserAccount with a non-expiring grant", () => {
  it("serves the token without refreshing", async () => {
    const github = new FakeGitHub();
    const { account } = await connect(github, {
      access_token: "gho_1", scope: "repo, read:user", token_type: "bearer",
    });

    expect(await account.getAccessToken()).toBe("gho_1");
    expect(await account.getScopes()).toEqual(["repo", "read:user"]);
    expect(github.tokenRequests).toEqual([]);
  });

  it("keeps serving a grant stored before refresh was supported", async () => {
    const github = new FakeGitHub();
    const account = env.USER_ACCOUNT.get(env.USER_ACCOUNT.newUniqueId());
    await runInDurableObject(account, async (_instance, state) => {
      state.storage.kv.put("accessToken", "gho_legacy");
      state.storage.kv.put("scopes", ["repo"]);
    });

    const gen = await account.getConnectionGeneration();
    expect(await account.getAccessToken(gen)).toBe("gho_legacy");
    expect(await account.getAccessToken()).toBe("gho_legacy");
    expect(await account.getScopes()).toEqual(["repo"]);
    expect(github.tokenRequests).toEqual([]);
  });

  it("tells the Workshop of a death that a grant stored before refresh latched", async () => {
    // That layout set its expiry latch before delivering the notice, so a failed delivery left
    // the account showing as connected.
    const github = new FakeGitHub();
    const id = env.USER_ACCOUNT.newUniqueId();
    await runInDurableObject(env.USER_ACCOUNT.get(id), async (_instance, state) => {
      state.storage.kv.put("callback",
        exportsOf(state).TestConnectCallback({ props: { name: "latched-legacy" } }));
      state.storage.kv.put("accessToken", "gho_legacy");
      state.storage.kv.put("scopes", ["repo"]);
      state.storage.kv.put("expiredNotified", true);
    });
    github.respondApi = () => json({ message: "Bad credentials" }, 401);

    expect(await describeAccount(id.toString())).toEqual(
      { error: "GitHub credentials have expired or been revoked. Please reconnect the account." });
    expect(connectCallbackEvents.get("latched-legacy")).toEqual(["credentialsExpired"]);
  });

  it("reports a rejected token to the Workshop as expired, once", async () => {
    const github = new FakeGitHub();
    const { id, events } = await connect(github, {
      access_token: "gho_1", scope: "repo", token_type: "bearer",
    });
    github.respondApi = () => json({ message: "Bad credentials" }, 401);

    const expired =
      { error: "GitHub credentials have expired or been revoked. Please reconnect the account." };
    expect(await describeAccount(id.toString())).toEqual(expired);
    expect(await describeAccount(id.toString())).toEqual(expired);

    expect(github.apiTokens).toEqual(["gho_1"]);
    expect(github.tokenRequests).toEqual([]);
    expect(events()).toEqual(["complete", "credentialsExpired"]);
  });

  it("fences a pre-upgrade reconnect callback without startedUnder if another reconnect commits during its exchange", async () => {
    const github = new FakeGitHub();
    const { account } = await connect(github, tokens(1));
    const oauthNonce = "a".repeat(64);
    let stageId!: string;
    await runInDurableObject(account, async (_instance, state) => {
      // Seed a pre-upgrade OAuth attempt (no startedUnder) plus a previously staged reconnect.
      state.storage.kv.put("nonce", {
        value: oauthNonce,
        expiresAt: Date.now() + 600_000,
        stage: "oauth",
        reconnect: true,
      });
      state.storage.kv.put("stagedCredentials", {
        creds: { accessToken: "gho_staged", scopes: ["repo"] },
        stageId: "stage-winner",
        expiresAt: Date.now() + 600_000,
      });
      stageId = "stage-winner";
    });

    // While the pre-upgrade callback is exchanging its code, the previously staged ticket commits.
    const release = Promise.withResolvers<void>();
    github.respondToken = async () => {
      await release.promise;
      return json(tokens(2));
    };

    const failed = rejection(account.acceptAuthCode("legacy-code", oauthNonce));
    await vi.waitUntil(() => github.tokenRequests.length > 0);
    await account.commitReconnect(stageId);
    release.resolve();

    expect(String(await failed)).toMatch(/reconnected again/);
    expect(github.revoked).toEqual(["gho_2"]);
    expect(await account.getAccessToken()).toBe("gho_staged");
  });
});
