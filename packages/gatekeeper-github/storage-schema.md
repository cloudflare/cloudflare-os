# GitHub Gatekeeper Storage Schema

This gatekeeper uses Durable Object KV storage only. It does not use SQLite tables.

## Design choices

- Most resource and query caches use short-lived KV entries with stored ETags, while `since`-capable discussion streams use persistent prefix-plus-watermark sync caches.
- Simulation uses a read-time overlay for pending actions rather than mutating cached remote state in place.
- New issues and pull requests get provisional IDs like `~1`, `~2`, etc. Pending follow-up actions target those provisional IDs until the create action is applied.
- Replies to provisional diff comments are not supported: a reply needs a real GitHub comment ID.
  Applying a reply still records `diffAlias:` for its provisional ID, which nothing reads until
  that is lifted (see the plan's "Replies to provisional diff comments").

## UserAccount Durable Object

Keys:

- `callback` -> stored `GatekeeperConnectCallback` fetcher for the connected Workshop account.
- `nonce` -> `{ value: string, expiresAt: number, stage: "initiation" | "oauth" }`.
- `credentials` -> the live `GitHubOAuthGrant`, `{ accessToken, scopes, refreshToken?, expiresAt? }`, owned by the kit's `CredentialCoordinator` along with its `credentials:*` fence keys. `refreshToken` and `expiresAt` are present only for an expiring grant (GitHub's default for OAuth apps since August 2026): its access token lasts eight hours and is refreshed shortly before it expires, and each refresh rotates both tokens.
- `accessToken`, `scopes` -> the layout from before expiring grants were supported, migrated into `credentials` on first read and then deleted.
- `expiredNotified`, `expiredNotifiedArm` -> the kit's expiry latch, so `credentialsExpired()` is only sent once per dead grant. Every credential replacement re-arms it.
- `reconnecting` -> boolean flag indicating an in-progress reconnect flow.
- `cache:@access:*` -> the kit's `KvTtlCache` of this account's own answers about repository
  access, keyed by `repo/<repoId>` subresource and partitioned by the connection generation, which
  every connect and reconnect replaces: `GET /repositories/<id>` asked with this account's token
  when it observes another's binding. A grant is reused for 15 minutes and a denial for 15
  seconds, and only while the grant is live: the partition is read through it on every use, so a
  disconnected or confirmed-dead grant fails the check instead. A failure to answer is never stored.

No per-user SQL tables are used.

## GitHubGatekeeperImpl Durable Object

### Counters

- `counter:action` -> next numeric suffix for action IDs (`a1`, `a2`, ...).
- `counter:resource` -> next numeric suffix for provisional resource IDs (`~1`, `~2`, ...).
- `counter:comment` -> next numeric suffix for provisional issue/timeline comments.
- `counter:review` -> next numeric suffix for provisional reviews.
- `counter:diff` -> next numeric suffix for provisional diff comments created by pending reviews.
- `counter:reply` -> next numeric suffix for provisional diff replies.

### Repository identity

- `repoId` -> the bound repository's GitHub id, read once from `/repos/<owner>/<repo>`, whose
  redirect to `/repositories/<id>` (a renamed or transferred repo) is the only one followed. Every
  REST request beneath the repository is then sent beneath `/repositories/<repoId>` and follows no
  redirect, issue search and git fetches and pushes go to the name that id has now (see
  `cache:repo-name`), and every read reports `repo/<repoId>` as its subresource. Absent until
  first use, and nothing is read or written until it is stored. `addObserver` reads it as stored
  and never stores it: without it, the binding has read nothing by id, and admission checks the
  name alone. A binding that read before ids were pinned was pinned to whichever repository its
  name named at its first read since.
- `cachesByRepoId` -> `true` once the caches hold only what was read by the pinned id. A binding
  without it may hold reads a release that addressed the repository by name made, from whichever
  repository had the name then, so on start the `cache:*` families are invalidated by moving
  `cacheGeneration`, the `discussionComments:*` and `pullReviewComments:*` streams are deleted,
  and this is set. `ciLog:*` stays, since each log is revalidated by job id beneath the pinned
  repository before use.

### Project observations and observers

- `projectObservation:<projectNodeId>` -> `"pending" | "observed"`. Written as pending before
  observer verification starts, promoted only after observation authorization succeeds. Failed
  reads remain pending and are rechecked on retry; both states constrain observer admission.
- `projectObserver:<observerId>` -> persistent `Fetcher<GitHubVerifierApi>` for the observer's
  own connected account. Stored after repository and tracked-project access checks; deleted by
  `removeObserver`. Admission loops over newly discovered projects before storing the verifier,
  closing races with reads that introduce projects while checks are in flight.

Project memberships and field values are not cached. Repository access alone does not imply
access to a private project containing one of its issues.

### Action log

- `action:<approvalId>` -> `{ action, state: "staged" | "pending" }`, the queued `GitHubAction`.
- `retiredAction:<approvalId>` -> the same record once `state` is `"approved"` (with `appliedAt`
  and any `revertInfo`) or `"rejected"` (with `rejectedAt`). Retired records are kept, so a
  repeated apply or discard is answered from them, and a refused push can name a discarded
  predecessor.

Stored action variants:

- `createIssue`
- `createPullRequest`
- `setTitle`
- `setBody`
- `setMilestone`, `setAssignees` (assignment actions)
- `setProjectField` (pins project ID, item ID, field definition/type, validated new value,
  and simulated previous value; always requires explicit approval). Before the first mutation,
  `revertInfo: { type: "projectFieldAssignment", before, after, reverted? }` stores the actual
  apply-time value durably. Retries and undo compare fresh provider values against these targets,
  verify membership/type/options again, and refuse to overwrite a different value. No new KV
  key families are needed. Project field listings overlay pending values, including unset fields.
- `addLabels`
- `removeLabels`
- `changeState`
- `postComment`
- `postReview`
- `replyToDiffComment`
- `mergePullRequest` (bound to `expectedHeadSha` at queue time; a record from before that
  binding applies at the agent's `options.expectedHeadSha`, and is refused without one)
- `push` (`gatedBranch` records whether the branch was the default or a protected branch at
  queue time; a record without it counts as gated. The submit-time verdict reads it, and apply
  checks a push it left ungated again)

Pending records are the source of truth for simulation.

### Provisional resource mapping

- `provisional:<provisionalId>` -> `{ kind: "issue" | "pull", realId?: string }`.

Before approval, `realId` is absent. After the create action is applied, `realId` is filled with the GitHub issue/PR number string.

### Diff comment alias mapping

- `diffAlias:<provisionalCommentId>` -> real GitHub review comment ID string.

Written when a diff reply is applied. Unread while replies to provisional comments are refused
(see Design choices).

### CI push records

- `ciPushApplied:<sha>` -> epoch ms when this gatekeeper applied a push leaving a branch at `sha`.
  The CI absence policy's first source for when a commit became a head: `getChecks()` reads a
  commit nothing has reported on as `notStarted` for 10 minutes from then while CI is expected.
  Written at push apply (a retried apply keeps the first record); each write deletes records
  older than 10 minutes and caps the family at 100, dropping the oldest.

### CI job logs

- `ciLog:*` -> finished GitHub Actions job logs, keyed by job id, as the kit's `CiLogCache` stores
  them: a metadata record, newline-joined line chunks of at most 512 KiB each, an age index, and
  a total-size counter. One hour TTL, 32 MiB in all (oldest evicted first). Every `readLog()`
  first asks GitHub's logs endpoint again: a 404 or 410 deletes the entry and reports the log
  deleted. Unfinished jobs' logs are never stored. Not invalidated by `cacheGeneration`: a
  finished log only changes by being deleted, which the revalidation catches.

CI status (check runs, commit statuses, workflow runs, jobs) is never cached: it moves on its own.

### Incremental discussion sync state

Two `since`-capable streams use persistent materialized prefixes plus sync metadata:

- `discussionComments:<realId>:state` ->
  `{ depth: number, freshness: number, exhausted: boolean, chunkSize?: number, ids: string[] }`
- `discussionComments:<realId>:entry:<commentId>` -> cached normalized issue comment entry
- `pullReviewComments:<realId>:state` ->
  `{ depth: number, freshness: number, exhausted: boolean, chunkSize?: number, ids: string[] }`
- `pullReviewComments:<realId>:entry:<commentId>` -> cached raw pull-request review comment response

The `discussionComments:*` family tracks top-level issue comments, used for both issue
discussions and the top-level comment half of pull-request discussions.

The `pullReviewComments:*` family tracks the pull-request diff-comment stream returned by
`GET /pulls/{pull_number}/comments`, which is reused for diff-thread views and, once fully
materialized, for attaching diff comments to review summaries. Both reads run the `since` walk
below before using it.

Meaning of the state fields:

- `depth`: how many oldest items from the stream are materialized locally
- `freshness`: wall-clock timestamp at which the cached prefix was last fully validated via a
  completed `since` walk
- `exhausted`: true when the materialized prefix reaches the end of the remote stream
- `chunkSize`: the pagination chunk size used when extending `depth`
- `ids`: stable GitHub comment IDs for the materialized prefix, in canonical oldest-first order

Lifecycle:

- The first time issue or pull metadata is loaded, the issue-comment state is initialized with
  `freshness = now` and `depth = 0`. If the metadata says there are zero top-level comments,
  `exhausted` is initialized to `true`.
- The first time a pull request is opened, the review-comment state is initialized with
  `freshness = now` and `depth = 0`.
- A later discussion or diff-thread read performs a `since` walk from `freshness` (with a small
  overlap window) to refresh any cached items inside the materialized prefix.
- If `freshness` is still within the normal entity cache TTL, the gatekeeper skips the `since`
  walk and serves the cached prefix directly.
- If the prefix had previously reached the end of the stream (`exhausted = true`), newly-seen
  items from the `since` walk are appended and the prefix stays complete.
- If the `since` walk returns too much changed data to process cheaply, or if cached depth is no
  longer compatible with known issue comment counts, the prefix is dropped by resetting `depth` to
  zero and `freshness` to `now`.
- When the caller paginates farther into a discussion, or when diff threads need the full diff
  comment stream, normal GitHub pagination extends the materialized prefix and advances `depth`.

### TTL cache entries

Short-lived caches still use `cache:*` keys and store:

- `{ fetchedAt: number, value: T, etag?: string, generation: number }`

Implemented TTL cache families:

- `cache:viewer` -> `{ actor: GitHubActor, fetchedAt: number }`
- `cache:repo-v2:<owner>:<repo>` -> `GitHubRepoMetadata` (v2: the shape gained `defaultBranch`,
  and etag revalidation can keep an old-shaped entry alive past the TTL)
- `cache:issue:<realId>` -> `GitHubIssueDetails`
- `cache:pull-v2:<realId>` -> `GitHubPullRequestDetails` (v2: the shape gained `mergeState`, and
  etag revalidation can keep an old-shaped entry alive past the TTL)
- `cache:list-issues-v2:<encodedQuery>:p<page>` -> `(GitHubIssueSummary | null)[]`, one entry per
  upstream row (`null` for pull requests), so a page keeps the length that ends the walk (v2: v1
  stored filtered, short pages)
- `cache:search-issues-scoped-v1:<owner>:<repo>:<encodedQuery>:p<page>` -> validated source URLs and
  `GitHubIssueSummary` values, under the owner and name the repository had, read by its id, when
  searched (GitHub's search takes only a name)
- `cache:repo-name:<repoId>` -> the repository's owner and name now, revalidated with its ETag on
  every use: before each issue search, review-thread GraphQL lookup, and git fetch or push, and
  again once GitHub answers a search or fetch, unless the search's answer is a 304 or a cached
  page, which the name it was cached under already scopes; a push, which GitHub has applied once it
  answers, is not checked again, and GraphQL queries verify `repository.databaseId` per page
- `cache:@repo-visibility:entry:<repoId>` (with `cache:@repo-visibility:generation`, a
  `KvTtlCache` named `repo-visibility`) -> whether the binding's owner found the pinned repository
  public (`visibility: "public"`, not `private`), reused by `verifyObserverAccess` for up to 15
  minutes from when its request started and then asked again; an answer that says nothing is not
  stored
- `cache:list-pulls-v2:<encodedQuery>:p<page>` -> `GitHubPullRequestSummary[]`, unfiltered (v2: v1
  dropped rows with pending actions)
- `cache:search-pulls-v2:<state>:p<page>` -> `GitHubPullRequestSummary & { bodyMarkdown }` rows of
  the `/pulls` listing (newest-updated first) that PR text search filters after the overlay
- `cache:discussion-reviews-v2:<realId>:p<page>` -> review-summary pages for pull discussions:
  `GitHubDiscussionEntry` reviews *without* `diffComments`, which every read attaches from the
  `pullReviewComments:*` stream after its `since` walk (v2: v1 cached the diff comments in the
  page, where they went stale -- the page's etag changes only with the reviews, so edits, and
  comments the stream hadn't seen yet when the page was built, stayed invisible until the next
  review)
- `cache:pull-thread-states:<realId>` -> `{ states, unmatchedThreadIds }` mapping each review
  thread's first comment id to its GraphQL `{ isResolved, isOutdated }` state plus thread ids
  already absent in that complete scan (e.g. deleted threads retained by the REST `since` cache),
  bypassed when a newly synced thread is absent from both
- `graphql:review-threads:retry-after` -> `{ [connectionGeneration]: { retryAt, strikes } }`:
  when review-thread enrichment may retry (epoch ms) after its GraphQL query or the REST
  repository-name lookup it starts with hit a rate limit or exhausted quota, per credential
  connection, so a cooldown survives token refresh but not a reconnect, which may sign in as
  another GitHub user. A valid `Retry-After` / `x-ratelimit-reset` is kept within `[1s, 24h]` (a
  malformed reset beyond GitHub's 1h primary window + 5m skew is ignored); with no deadline, the
  wait starts at 60s and doubles with each consecutive limit (`strikes`) up to 1h. A scan that
  reaches its last page clears a lapsed cooldown (a live one is kept), and a streak an hour past
  its deadline is dropped. Separate from `cache:*` so cache invalidation does not retry during an
  active GitHub rate limit
- `cache:resolve-ref:<encodedRef>` -> full commit id the ref resolved to
- `cache:diff-v2:<realId>:<baseSha>:<headSha>` -> `{ revision, files }` (v2: the revision gained
  `mergeBaseSha`)
- `cache:compare-provisional-v2:<provisionalPullId>` -> provisional diff snapshot from branch
  comparison (v2: same `mergeBaseSha` addition)
- `cache:merge-base:<baseSha>:<headSha>` -> merge base commit id of the two commits
- `cache:required-checks:<encodedBranch>` -> names of the status checks a base branch requires
  (its rulesets' `required_status_checks` rules plus classic protection), for `missingRequired`

### Cache TTLs

- Viewer cache: 5 minutes
- Entity caches (`repo-v2`, `issue`, `pull-v2`, `discussion-reviews-v2`, `pull-thread-states`,
  `resolve-ref`, `diff-v2`, `required-checks`): 30 seconds
- List/search caches: 15 seconds
- `merge-base` entries never expire (a merge base is a pure function of its two key commits);
  only the generation bump below evicts them

After a TTL expires, cached GET responses are conditionally revalidated with GitHub using the
stored `etag` where available. A `304 Not Modified` response refreshes `fetchedAt` without
rewriting the cached value.

Cache invalidation strategy:

- Any queued, applied, rejected, or reverted action invalidates every `cache:*` entry in the
  gatekeeper DO by bumping `cacheGeneration`; entries are overwritten by later reads, never
  deleted. A read stores its result only if the generation it captured before fetching is still
  current, so a read that straddled an apply never caches pre-apply data.
- The persistent `discussionComments:*` and `pullReviewComments:*` sync state is retained;
  subsequent reads revalidate it with `since` before use.
- Simulation is then rebuilt from the pending action log on subsequent reads.

## GitHubHookDriver Durable Object

One per connected account, named by its `UserAccount` id; see `src/github-hooks.ts`.

- `account` -> the `UserAccount` id, whose token adds and deletes the webhooks; kept, once the
  account is disconnected, until the last of them is gone.
- `viewer` -> the GitHub user id the account last read as, whose own comments and reviews no hook
  is handed: read when a hook is enabled, when the account reconnects, and at each hourly check.
- `secret` -> the HMAC key every webhook of this driver signs its deliveries with.
- `webhook:<repoId>` -> `{ id, repo: { owner, repo, id } }`, the webhook this driver added to the
  repository, from when its first hook is enabled until GitHub has deleted it, once its last is
  disabled or the account disconnected, or can't: the hourly check, and another disconnect, try
  again meanwhile. Reached by the repository's id, which survives a rename.
- `unrecorded:<repoId>:<url>` -> `{ repo, url }`, written as GitHub is asked to add or change the
  repository's webhook at `url` and deleted once its id is recorded: should GitHub's answer be
  lost, the webhook at `url` is found by it and deleted, as the account is disconnected or, while
  no hook needs it there, at the hourly check.
- `repaired:<repoId>` -> when that webhook's configuration was last restored, by the hourly check
  or by enabling or disabling a hook there: what GitHub failed to deliver before then is
  redelivered whatever the refusal, which may have been the misconfiguration's. Deleted with the
  webhook.
- `checkAt` -> when to next check the webhooks on GitHub, hourly while there are any.
- `redeliverFrom` -> the repository id the next check's share of redeliveries starts with: the one
  after the last the previous check served.
- `reg:<hookKey>` -> what one enabled hook watches: its repository, the issue or pull request it
  is narrowed to, and its event kinds.
- `caps:<hookKey>` -> `{ delivery, initiator }`: the facet's persistent delivery stub and the
  Workshop's `HookInitiator`.
- `msg:<hookKey>:<eventId>` -> the kit's `HookDeliveryQueue` rows, named by the digest of the
  event's payload: an event pending delivery to one hook, or a finished one kept for a day to
  collapse redeliveries.
- `queue:due:<time>:<hookKey>:<eventId>`, `queue:finished:<time>:<hookKey>:<eventId>` and
  `queue:indexed` -> the queue's indexes of those rows: by when each pending one is next due, and
  when each finished one finished, which the dedupe window counts from.
- `revoked` -> set, with every key but `account`, `webhook:` and `unrecorded:` deleted, once the
  account is disconnected.

## Simulation model

- Reads fetch cached or remote GitHub state.
- Pending actions from `action:*` are overlaid on that state at read time.
- Provisional creates synthesize issue/PR objects locally until GitHub assigns a real ID.
- Rejecting a provisional create retires its dependent pending actions as rejected and returns
  `restart: true`.
- Review-thread simulation supports pending review comments and pending replies to real GitHub diff comments.
- CI reads follow the simulated head: a commit only a queued push will deliver reads as
  `{ state: "none", phase: "notStarted", checks: [] }` without asking GitHub, and a pull request
  whose head is such a commit lists no workflow runs.

## Absent schema

- No SQLite schema.
- No background sync tables.
- No persisted full-text index.
