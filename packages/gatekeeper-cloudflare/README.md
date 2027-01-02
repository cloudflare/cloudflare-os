# Gatekeeper Cloudflare

This package provides Cloudflare OAuth integration for Gadgets. It serves four purposes:

- **Sign-in:** when `cloudflare` is in the deployment's `AUTH_GATEKEEPERS` allowlist, "Continue with
  Cloudflare" appears on the login page. The grant reads the account email (verified by Cloudflare,
  via the `/user` API), which becomes the user's identity. Cloudflare sign-in also establishes the
  persistent billing-only connection described below.
- **AI Gateway billing:** when a user connects Cloudflare or signs in with it, the billing scopes are
  requested and the connection persists. The Workshop then reads a usable access
  token from it (`getUsableAccessToken`) to power the [AI Gateway billing](../../docs/ai-gateway-billing.md)
  flow — reading the credit balance and routing BYOK inference through the account's default AI
  Gateway.
- **Workers Observability:** gadgets can receive read-only access to logs, events, invocations,
  aggregate metrics, and traces either across an account or restricted to one Worker. Every result
  is authorized as an observation, and Worker bindings inject an immutable service filter and
  defensively discard foreign-service events. Distributed trace summaries are account-only because
  their names, timing, services, and counts describe the whole cross-service trace; a Worker binding
  can still retrieve its own events for a known trace ID.
- **Worker code and deployments:** agents can run Cloudflare's `cf` command line on an account's
  Workers, or on one of them. They read code, settings, versions and logs. They can also ask to
  upload a version or deploy one, and each is sent only once a user approves it.

Observability connections request both `workers-observability.read` and
`workers-scripts.metadata_read`. The latter grants read-only metadata and analytics access needed
for per-Worker IAM roles. Connections to Worker code and deployments also request
`workers-scripts.edit`, even if they are only read from: no narrower scope can deploy. The Cloudflare
dashboard OAuth client allowlist must include all three scopes before deploying. Billing-only connections prompt for consent when the user first selects an
observability resource. Legacy `workers-observability.read`-only grants retain account observability
and prompt for fresh consent when the user selects a Worker observability binding.

Workers telemetry is retained by Cloudflare for at most seven days. Queries default to the last hour,
and the Worker picker searches the full retention window. Suggested bindings are
`CLOUDFLARE_OBSERVABILITY` for account access and `WORKER_OBSERVABILITY` for one Worker.

## Developer guide: Worker code and deployments

A script runs the real `cf` command line in a Worker of its own, with no network and no token. Each
request it makes goes to an ordinary [Hono](https://hono.dev) app, which decides whether it is sent to
Cloudflare. A request that no route names is refused.

### Start here

|To see|Open|
|---|---|
|Every Cloudflare request a script can make|[`src/workers/workers.ts`](src/workers/workers.ts)|
|What needs approval|the routes there with `needsApproval`: deploying a version, and uploading one|
|What an agent is given: `run(script)`, and how to use it|[`src/workers-types.d.ts`](src/workers-types.d.ts)|
|What the Workshop calls: sessions, approvals, sharing checks|[`src/workers/gatekeeper.ts`](src/workers/gatekeeper.ts)|

The preview linked from an upload's card calls `previewChange`, also in `gatekeeper.ts`. Workers
Observability bindings don't use this app. Their methods are in
[`src/observability-session.ts`](src/observability-session.ts).

### Files

All are in `src/workers/`.

|File|Decides|
|---|---|
|[`app.ts`](src/workers/app.ts)|That a request is for Cloudflare's API and the connected account|
|[`access.ts`](src/workers/access.ts)|The middleware routes are made of: what a read may reach, hides and reports, and how a change is asked for|
|[`logs.ts`](src/workers/logs.ts), [`telemetry.ts`](src/workers/telemetry.ts)|The same for log searches, and keeping them to one Worker|
|[`changes.ts`](src/workers/changes.ts)|What happens to a change: saved, shown, checked again, sent once|
|[`deployments.ts`](src/workers/deployments.ts), [`upload.ts`](src/workers/upload.ts)|What each kind of change sends, when it is refused, and what its card says|
|[`hide.ts`](src/workers/hide.ts)|Which values in an answer are never shown|
|[`api.ts`](src/workers/api.ts)|The one place a request leaves with the token|
|[`gate.ts`](src/workers/gate.ts)|A script's session: its request limit, its sign-in and what it reports|
|[`isolate.ts`](src/workers/isolate.ts)|The shell, which runs inside the script's Worker|
|[`shared-files.ts`](src/workers/shared-files.ts), [`undici-transport.ts`](src/workers/undici-transport.ts)|What `cf` needs and a Worker lacks: files it shares with the shell, and a way out for its uploads|
|[`limited-fs.ts`](src/workers/limited-fs.ts)|The `node:fs` that `cf` is bundled with, which limits how much a script's files may hold|

`cf` runs as published: no function of it is replaced. [`bundle-isolate.ts`](scripts/bundle-isolate.ts)
bundles it into modules, because a Worker has no `node_modules`, and chooses what its imports find.
`node:path` and `node:os` follow the shell's folder and home, `node:fs` is the one above, and the tools
that run Workers locally say that they cannot start in a Worker. `import.meta.url`, which a Worker
lacks, is set to a path.

### A read: `cf workers versions list`

```ts
.get(listVersions.path, accepts(listVersions), readsWorker("Versions"), forward)
```

1. `app.ts` refuses another host or account.
2. `accepts` checks the path and query against Cloudflare's schema. An unknown query field is refused.
3. `readsWorker` refuses another Worker on a one-Worker connection, and finds the permanent ID behind
   the name. It gives the handler `c.var.cloudflare`, which can send this operation and no other.
4. `forward` calls `cloudflare.read()`, which sends the request and hides secret values, and returns the
   answer. A change that waits is not in it: a list holds only what Cloudflare has.
5. Back in `readsWorker`, the name is looked up again, in case it has passed to another Worker. Then
   `observe` reports the read and the Workers it showed, so the Workshop can check that collaborators
   may see them. If the Workshop refuses, the script gets an error and not the answer.

### A change: `cf workers deployments create`

```ts
.post(createDeployment.path, accepts(createDeployment), needsApproval, (c) =>
  c.var.propose("deployment", c.req.param("script_name"), c.req.valid("json")),
)
```

1. **Propose.** `propose` runs `plan` in `deployments.ts`, which reads what is live and returns the
   body to send and the state it rests on, or a reason to refuse. `changes.ts` saves both and queues a
   card. Nothing is sent, and the script's command fails with "Queued for approval".
2. **Approve.** The Workshop calls `applyActions`, which reaches `apply` in `changes.ts`. It requires
   the same sign-in, plans the change again and compares:

   ```ts
   if (now.worker.id !== saved.workerId || now.state !== saved.state)
     throw stopped("what it was prepared against has changed since");
   if (now.path !== saved.path || now.body !== text)
     throw stopped("what it would send has changed since it was asked for");
   ```

3. **Send.** Only then does it send the saved text. If Cloudflare refuses it, or may have acted on it
   without a clear answer, it is never sent again and the user has to deny it. If it was certainly not
   handled, such as at a rate limit, the user can approve it again.

### Add an operation

For a read:

1. Add its `operationId` to `OPERATIONS` in
   [`scripts/generate-operations.ts`](scripts/generate-operations.ts) and run
   `pnpm generate:operations`.
2. Give it a route in `workers.ts`, with `listsWorkers` for a list of Workers, `readsCode` if the
   answer can hold code, and `readsWorker` for anything else about one Worker. A test fails for an
   operation without a route.

For a change, do step 1, then:

1. Write a `ChangeKind` in a file of its own, as `deployments.ts` does: `plan` says what to send and
   what live state that rests on, and `card` says it to the user.
2. Add it to `KINDS` and to the `defineActions` call, both in `changes.ts`.
3. Give it a route with `needsApproval` that calls `propose`.
4. Name it beside `createDeployment` in
   [`contract.test.ts`](__tests__/workers/contract.test.ts), which tests every other operation as a read.
5. Tell agents about it in `src/workers-types.d.ts`.

`apply` sends only a `POST` about one existing Worker. A change of another shape needs work there first.

Then run `pnpm test:run` and `pnpm conformance`, which compares the shell with the published `cf`.

### An upload: `cf workers versions create --prebuilt`

`--prebuilt` takes a [Build Output](src/workers-types.d.ts) folder, whose files an agent writes itself.
Without it, `cf` starts the project's own build tool as a program, and a Worker cannot start one: it
fails as it does in a terminal with no such tool installed.

`cf` sends a form to the Worker's name. The gate sends the same version as JSON to the Worker's
permanent ID, because a name can pass to another Worker while the user decides. It changes only this:

|In the form|In what is sent|
|---|---|
|Each file is a part|Each is in `modules`, as base64|
|`keep_bindings: ["secret_text", "secret_key"]`|An `inherit` binding for each live secret, which names the live version|
|A resource, by its ID or as `inherit`|`inherit` from the live version, once it is found to be the same one. Any other is refused|
|`bindings_inherit=strict` in the query|Nothing: the gate has found each binding in the version it names|
|No `usage_model`|The live one|

A binding that the form leaves out is dropped, as `cf` intends. The card lists it under "Bindings
removed", above what changed. A test in
[`shell-upload-checks.test.ts`](__tests__/workers/shell-upload-checks.test.ts) compares `cf`'s own form with
what is sent.

An upload can hold 25 MB, where Cloudflare takes 64 MiB. Two things stand in the way of more. The gate's
form check holds the whole form twice. And `cf` reads each file as a string and copies it
several times, at two bytes a character if any character in it is above U+00FF.

Only `cf` may upload: the shell's `curl` changes bytes that are not UTF-8. The sandbox says which of
the two sent a request, so a script that gives `curl` the name of `cf` is refused as well. This guards
the user's files and is no boundary, since code that broke out of the shell could claim either. Whatever
sent it, a form meets the same checks and the same card. An approved change that `cf` asked for carries
its `User-Agent`, because Cloudflare notes what changed a Worker last, and `cf` will not upload over a change that
something else made.

### Generated files

Don't edit these by hand.

|File|Written by|
|---|---|
|`src/workers/generated/`: each operation's path, types and validators|`pnpm generate:operations`, from the OpenAPI document `cf` was built from. Committed, so builds and tests need no download. `--check` compares without writing. [`forge-hono`](../forge-hono/README.md) explains what it generates.|
|`src/generated/`: the script's Worker and the resource pickers|the build. Not committed.|

If Cloudflare's document is wrong, correct it in `scripts/generate-operations.ts`, which explains the
corrections there are. Updating `cf` is described in [`AGENTS.md`](AGENTS.md#updating-cf).

## Access, sharing and logs

### Scopes

|Connected for|Scopes|
|---|---|
|Sign-in only|`offline_access`, `user-details.read`|
|Every lasting connection|the two above, `account-settings.read`, `aig.read`, `aig.run`|
|Observability|adds `workers-observability.read`, `workers-scripts.metadata_read`|
|Worker code and deployments|adds those two and `workers-scripts.edit`|

Connecting without naming a resource, as onboarding does, asks for the Observability scopes and not for
`workers-scripts.edit`. That one is asked for when someone picks a Workers resource.

`workers-scripts.edit` covers more than agents may do. The rest is refused by `src/workers/workers.ts`,
not by Cloudflare. The dashboard OAuth client's allowlist must include every scope in the table.

### What `cf` hides in logs

Request headers, fields named like a credential and the query of every URL are hidden in a log, a
listed value and a group. Cloudflare redacts a query value only if its name is like `token` or `key`,
which misses the `sig` of a signed link. A query that was taken apart is hidden too, as in
`$workers.event.search` and the `url.query` that Cloudflare documents for traces. The names of its
parameters are left out of the list of fields.

Whether a filter matches would tell a hidden value bit by bit, so
[`log-fields.ts`](src/workers/log-fields.ts) says what can be searched:

|Field|Can be searched with|
|---|---|
|Filled in by Cloudflare, never with text from a request, such as `$metadata.level`|Anything|
|The Worker's own|Whole values, and numbers by size|
|Any that may hold a message or a URL, such as `$metadata.message`|Only whether it is there|
|Hidden|Nothing|

To look for text, an agent reads the logs and uses `grep`. What a Worker writes to its own logs is
otherwise shown as it is, and comparing one of its own fields with a whole value confirms a guess
of all of it.

### One undecided change at a time

A chat can have one undecided change on a Workers connection, even if the next one is for another
Worker. A second is refused, and the error names the change the user has to approve or deny first.
One that failed or went stale counts until it is denied. Asking again for the change that already
waits returns that one.

The Workshop applies a chat's earlier changes on a connection before the one a user approves. Were
two to wait, approving an upload, whose card says visitors keep the live version, could first send an
earlier rollback.

### Two changes to one Worker

Approved changes to one Worker are sent one at a time, whichever user, workspace or sign-in they come
through. Checking what is live and sending are one turn, so the second sees what the first changed
and is refused. Changes to different Workers do not wait for each other. The turns are taken on a
`UserAccount` named after the account and the Worker's permanent ID. It holds no sign-in, and each
change is still sent with the sign-in it was asked under.

That object also stores a mark while a deployment is under way: a random ID for that one attempt, and
when it started. The mark is set before the live check and removed once Cloudflare's answer says the
deployment was made or refused, or once it is known that it was never sent. A timeout, a 5xx answer
or a restart leaves it, and then no other deployment to that Worker is sent, through any sign-in: the
first could still land, and would undo it. Uploads change nothing for visitors, so they go on.

Denying the first deployment does not remove its mark, since that does not stop it. Nor does what is
live. Cloudflare's list does not say which request made a deployment, so one of the same version can
be someone else's. Nothing else removes a mark yet, so that Worker has to be deployed to from outside
the Workshop.

This is not a lock on the Worker, and Cloudflare offers no conditional deployment to build one on:

- A change made elsewhere, such as in the dashboard, with Wrangler or from another deployment of the
  Workshop, is seen only if it lands before the check. One that lands between the check and the send
  is overwritten.
- The turns are kept in memory. If that object restarts while a change is being sent, the next one
  can start. The mark still stops a second deployment. An upload can then be sent beside either.

### Sharing a gadget that reads telemetry

A binding is not transferable. Every read, through an account or a Worker binding alike, reports the
account it queried as the subresource `account/<accountId>`. Both `verifyObserverAccess` and
`addObserver` use the collaborator's own Cloudflare credentials to require account-wide access for
either binding. They first call `GET /workers/observability/queries?perPage=5` to check account-level
permission, then `POST /workers/observability/telemetry/keys` to confirm live telemetry access. A
denial stops the check; indeterminate failures such as transport errors throw and never admit a
collaborator. Sharing with per-Worker-only collaborators remains deferred until Cloudflare exposes
a public, read-only per-Worker telemetry authorization endpoint.

`addObserver` checks live without caching. For `verifyObserverAccess`, `UserAccount` caches each
account's verdict across workspaces: up to 15 minutes for an allow and 15 seconds for a denial.
Installing credentials invalidates the cache, and a reconnect that overtakes a check makes it
throw. A connection without a usable token or an account observability grant is refused without
consulting the cache. Indeterminate failures are never cached.

### What a Worker binding trusts, and what it re-checks

The scope filter is prepended to every query, but a filter the provider *accepted* is not evidence it
*applied* it — three separate behaviours here return wrong-but-plausible data with no error. So events
are re-filtered on the way out, and a single foreign event is treated as proof the filter was dropped:
the provider's `count` is withheld (it would be a count of the whole account's matching telemetry) and
the event is logged at `error`. `statistics` is kept, because it describes what our query cost rather
than how much matched, and callers are told to read it for cost.

The re-check is deliberately not a hard failure. The events returned are filtered and therefore safe,
and this provider has surprised us often enough that turning a hypothetical disclosure into a
guaranteed outage would be the worse trade.

`calculate()` is the exception, and knowingly so: an aggregate cannot be un-mixed, so there is no
second line of defence to add. It rests entirely on the injected filter. The fix that would work —
grouping by `$metadata.service` and keeping this binding's own group, whose value *is* the correctly
scoped answer even for a median — changes `limit` and `orderBy` semantics for every caller, so it is a
follow-up rather than a footnote.

### Why discovery sometimes costs a query

Cloudflare's `telemetry/keys` and `telemetry/values` endpoints ignore the `filters` array they accept:
verified against a live account, they answer for the whole account no matter what is passed. A
Worker-scoped binding therefore cannot use them — they would disclose every field name and value in
the account. Whenever a discovery call has to be constrained (a Worker binding, or any caller-supplied
filter), the answer is derived instead from a filtered `telemetry/query` events sample, which the
provider does filter correctly. Unconstrained account-wide discovery still uses the cheap endpoints.

> Unresolved: whether the `workers-observability.read` scope alone is accepted, or whether Cloudflare
> requires the Workers Observability **Write** permission to read telemetry. This has not been
> verified against a live token; if reads 403 on a correctly-scoped grant, that is the first thing to
> check.

### Two names for one field

A log's own structured fields are returned nested under `source` but are **indexed under their bare
name**: `logger.warn(msg, {event: "x"})` comes back as `source.event` and is queried as `event`.
Confirmed both ways — `telemetry/keys` on a live account reports `event`/`component`/`level` and no
`source.*` key at all, and the [Workers Logs
docs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) show
`console.log({user_id: 123})` being filtered as `user_id`.

This matters because the provider accepts an unknown filter key, matches nothing, and returns an empty
page with no error. So discovery reports indexed names (`observability-discovery.ts`), and
`observabilityFieldKey` additionally accepts a `source.`-prefixed key as an alias wherever a caller
names a field — filters, `calculations`, `groupBys`, `listValues` — because copying a path out of a
`listEvents` result is the obvious thing to do and used to fail silently.

`openid` is intentionally **not** requested — the Cloudflare dashboard OAuth client isn't permitted
that scope; identity comes from the `/user` API (`user-details.read`).

### Why an error's text never reaches the log

`summarizeFilter` deliberately keeps filter *values* out of the audit trail — they are caller text.
But a provider error message can quote that same value straight back, so logging the message would
readmit through the error path exactly what the audit path excludes. `CloudflareObservabilityApiError`
therefore carries Cloudflare's numeric `codes` alongside the message: the request log names the
codes, and the message travels only to the caller who caused it.

The codes are not the discriminator, though — Cloudflare can return a message with no numeric code
at all, so the error records separately whether the message is *its* or *ours*, and only ours is
logged. A provider failure carrying no codes is therefore logged as a bare status, which is the
fail-closed answer: the status still says what happened without quoting anyone's filter back.

### Listing accounts is a walk, not a request

`/accounts` is paginated and defaults to **20** per page, so a single GET silently returns a truncated
list — an account past the first page simply cannot be picked, with nothing to indicate why. The
account picker's substring match also stays client-side: `name` is the only documented server-side
filter and whether it matches exactly or by substring is not specified, so pushing it down would trade
a visible truncation for an invisible one.

## Setting Up Cloudflare OAuth Credentials

You need a Cloudflare dashboard OAuth client (client id + secret). The dashboard OAuth endpoints and
scopes are set by `src/oauth.ts` and `src/resources.ts`. Configure the client id/secret and register
the redirect URI. The client's scope allowlist must include every scope in the table above before you
deploy: `workers-observability.read` and `workers-scripts.metadata_read` for Workers Observability, and
`workers-scripts.edit` as well for Worker code and deployments.

### Step 1: Register the redirect URI

The gatekeeper's OAuth redirect URI is:

```
${BASE_URL}/oauth
```

where `BASE_URL` defaults to `http://localhost:8787/gatekeeper/cloudflare` in dev — i.e. the full
redirect URI is:

```
http://localhost:8787/gatekeeper/cloudflare/oauth
```

Register **exactly** this (replace the host with your `PUBLIC_BASE_URL` when not running locally) as
an allowed/pre-registered redirect URL on the Cloudflare OAuth client. If it isn't registered you'll
get an `invalid_request` error: _"the 'redirect_uri' parameter does not match any of the OAuth 2.0
Client's pre-registered redirect urls."_

### Step 2: Configure Your Local Environment

Create a `.env` file in this package's directory (`packages/gatekeeper-cloudflare/.env`):

```bash
CLIENT_ID=your-client-id-here
CLIENT_SECRET=your-client-secret-here
```

In local dev, `run-dev-server.ts` will also seed these from `CLOUDFLARE_OAUTH_CLIENT_ID` /
`CLOUDFLARE_OAUTH_CLIENT_SECRET` if you'd rather set them in the root `.dev.vars`. A per-package
`.env` takes precedence and keeps the credential with the gatekeeper that uses it.

> **Note**: The `.env` file is gitignored and should never be committed.

### Step 3: (Optional) Enable Cloudflare sign-in / billing

To offer "Continue with Cloudflare" on the login page, add `cloudflare` to the deployment's
`AUTH_GATEKEEPERS` allowlist (e.g. in the root `.dev.vars`):

```
AUTH_GATEKEEPERS=cloudflare,google,github
```

The order controls the order of the login buttons. For the AI Gateway billing / top-up flow, also
set `ENABLE_CLOUDFLARE_LIMITS=true` (see [AI Gateway billing](../../docs/ai-gateway-billing.md)); a
user enables billing by connecting Cloudflare, which requests the billing scopes
(`offline_access aig.read aig.run user-details.read account-settings.read`). Connecting resources adds
the scopes in the table above.

### Step 4: Verify Setup

1. Start the application in dev mode (see the root README.md).
2. On the login page, click **Continue with Cloudflare**.
3. A pop-up opens to the Cloudflare authorization page; approve it.
4. The pop-up closes and you're signed in, identified by your Cloudflare account email.
5. To use AI Gateway credits, open **Usage & billing** in settings and **Connect Cloudflare** (this
   requests billing scopes only).

## Troubleshooting

### "redirect_uri ... does not match any of the ... pre-registered redirect urls"

The redirect URI isn't registered on the OAuth client. Register exactly
`http://localhost:8787/gatekeeper/cloudflare/oauth` (or your `PUBLIC_BASE_URL` equivalent) — no
trailing slash, `http` not `https` for localhost.

### "Not configured" page during authorization

`CLIENT_ID` / `CLIENT_SECRET` are missing. Ensure they're set (per-package `.env` or seeded from the
root `.dev.vars`), then restart the dev server.
