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
- **Workers:** gadgets can read one Worker's settings, workers.dev status, versions, deployments and
  source code. A separate "read and deploy" connection can also upload and deploy versions. See [Reading a Worker](#reading-a-worker) and [Changing a Worker](#changing-a-worker).

Observability connections request both `workers-observability.read` and
`workers-scripts.metadata_read`. The latter grants read-only metadata and analytics access needed
for per-Worker IAM roles. The Cloudflare dashboard OAuth client allowlist must include both scopes
before deploying. Billing-only connections prompt for consent when the user first selects an
observability resource. Legacy `workers-observability.read`-only grants retain account observability
and prompt for fresh consent when the user selects a Worker observability binding.

Workers telemetry is retained by Cloudflare for at most seven days. Queries default to the last hour,
and the Worker picker searches the full retention window. Suggested bindings are
`CLOUDFLARE_OBSERVABILITY` for account access and `WORKER_OBSERVABILITY` for one Worker.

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

### Reading a Worker

A Worker connection requests `workers-scripts.metadata_read` and `workers-scripts.content_read`, and
no write scope. It keeps the Worker's permanent ID rather than its name, so deleting a Worker and
creating another under the same name doesn't point the connection at the new one. Cloudflare only
lists deployments by name, so that read refuses if the Worker was renamed, or changed during it.

- Binding values are never returned, only names and types: a plain-text binding can hold a secret.
- Settings and source default to the most recently *uploaded* version, which may not be the one
  serving traffic. `listDeployments()` says which is.
- Everything is read through Cloudflare's newer `/workers/workers` API, a beta. A Worker missing from
  it can't be connected.

A read reports `account/<accountId>/worker/<workerId>`, with `worker-version` in place of `worker` for
a version's configuration, and `account/<accountId>/worker-source/<workerId>/version/<versionId>` for
source code, since Cloudflare grants the three separately. The Workshop admits a collaborator only if
their own connection can read each one reported, and reuses the answer as described above. Once
Cloudflare has deleted a version, reading the latest one's source answers for it.

A collaborator needs `workers-scripts.content_read` only when source was read. Source isn't marked
`containsRestrictedData`, matching GitHub and GitLab: that would block web fetches and automatic
approval for the rest of the workspace, which is most of what an agent does after reading code. So a
credential that a build inlined into the bundle is visible to the agent.

### Changing a Worker

"Read and deploy" is a connection type of its own, because it also requests `workers-scripts.edit`,
which covers every Worker in the account. It is asked for only when someone picks
this type, not when they connect Cloudflare without choosing one. The scope can't delete a Worker. It could change secrets, but the binding offers no way to.

- `uploadVersion()` replaces the text of modules an existing version has. The Worker's traffic stays
  where it is, but if the Worker has preview URLs, they run the new code with its real bindings.
  Source maps are kept, except those of the modules replaced.
  Cloudflare drops every setting an upload leaves out, so the rest is copied from that version.
  Bindings and secrets are copied by name inside Cloudflare, and their values are never read.
- A version with anything the upload can't copy is refused: static assets, Durable Object classes,
  containers, or a setting this package doesn't know.
- `deployVersion()` sends all traffic to one version. Rolling back is deploying an earlier one. It
  changes nothing if it finds that another deployment happened after it was requested. Cloudflare
  has no conditional deploy, so one made between that check and the write is still replaced.
- A version uploaded elsewhere can carry Durable Object migrations, which run when it's deployed and
  can delete stored data. `deployVersion()` refuses one unless it has been live before.
- An agent's upload or deploy always waits for approval, even in a chat set to accept changes
  automatically. As with every connection, one made by a gadget whose code was accepted, or by the
  user's own session, applies at once unless the Workshop holds it for review, as it does when the
  workspace has read restricted data. When the new code is too long to show in full, the approval
  says so.
- A change waiting for approval survives a reconnect, and runs as whoever is connected when it's
  approved.
- When Cloudflare doesn't confirm a change, it isn't sent again.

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
the redirect URI. The client's scope allowlist must include `workers-observability.read`,
`workers-scripts.metadata_read`, `workers-scripts.content_read` and `workers-scripts.edit`. Allow a newly required scope
before deploying the version that requests it, or connections that ask for it will fail.
`workers-scripts.content_read` is requested only when someone picks a Worker, and
`workers-scripts.edit` only for "read and deploy".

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
(`offline_access aig.read aig.run user-details.read account-settings.read`). Connecting all
Cloudflare gadget resources also requests `workers-observability.read`,
`workers-scripts.metadata_read`, `workers-scripts.content_read` and `workers-scripts.edit`.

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
