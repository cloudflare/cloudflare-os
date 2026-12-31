# Cloudflare gatekeeper

Cloudflare OAuth, serving three unrelated purposes from one connected account — sign-in
(`AUTH_GATEKEEPERS`), AI Gateway billing, and **Workers Observability** read-only telemetry
resources. Both observability resource types request `workers-observability.read` and
`workers-scripts.metadata_read`. The metadata scope includes `com.cloudflare.edge.worker.script.analytics.read`,
which Cloudflare uses for per-Worker IAM, without granting script source access. The binding still
sets the read boundary (a whole account or one Worker).

- Layering: `observability-api.ts` is the only place that talks HTTP; `observability-parse.ts`
  validates every response (no blind casts); `observability-session.ts` is the agent-facing session,
  where every read funnels through one `#observe` so no path returns data unaudited;
  `observability-discovery.ts` derives field names/values from a sampled events query.
- Scopes fail closed to `BILLING_SCOPES`, and an omitted `resourceUrlPatterns` (nothing picked yet, as
  in onboarding) is distinct from `[]` ("none"). Omitted asks for observability but never for
  `workers-scripts.edit`, which waits until someone picks a Workers resource. Billing-only
  connections request neither observability scope.
  Legacy `workers-observability.read`-only grants still cover account observability;
  `ensureResources` prompts for fresh consent for Worker observability.
- Three provider behaviours return wrong-but-plausible data with no error, so none is trusted (all
  verified against a live account):
  - `telemetry/keys`/`values` **ignore** the `filters` they accept, so a constrained discovery call is
    answered from a filtered `telemetry/query` sample or it would disclose the whole account;
  - an unknown filter key matches nothing, which bites because a log's own fields are returned nested
    under `source` but indexed under their *bare* name (`{event: "x"}` → `source.event`, queried as
    `event`, hence `observabilityFieldKey` accepting the `source.` alias wherever a caller names a
    field);
  - `/accounts` pages at 20 by default, so it must be walked to the end.
- Worker-scoped bindings prepend an immutable `$metadata.service` filter *and* re-filter the
  response, since a filter the provider silently ignored would leak another Worker's telemetry. A
  dropped event proves the filter was not applied, so the provider's own `count` is then withheld
  rather than reported (it would count the whole account) and the drop is logged at `error`;
  `statistics` is kept, since it describes what the query cost rather than how much matched.
  Pagination cursors come from the provider's raw events rather than the surviving ones, so a
  fully-foreign page can't stall pagination and hide the caller's own older data.
- Trace *summaries* are account-only (their shape describes the whole cross-service trace); a Worker
  binding can still fetch its own events for a known trace id.
- `calculate()` is the one read with no second line of defence — an aggregate can't be un-mixed — so
  it rests solely on the injected filter; that is accepted and documented on the method, with the
  group-by fix left as a follow-up.
- A provider error message can quote a caller-supplied filter value back, so only its numeric `codes`
  are logged — filter *values* stay out of the audit trail (`summarizeFilter`), and the message
  travels to the caller who caused it.
- Observers: every read, through either binding, reports one subresource, `account/<accountId>`.
  `verifyObserverAccess` requires the collaborator's own credentials to pass
  `GET /workers/observability/queries?perPage=5` (account-level observability permission) and then
  `POST /workers/observability/telemetry/keys` with `limit: 1` (live telemetry permission).
  `addObserver` uses the same checks without caching. `UserAccount` reads scopes after obtaining a
  token, since refresh can narrow the grant. It denies without probing if either the token or
  account observability grant is missing. It caches verification per account (allow: 15 minutes;
  deny: 15 seconds), clears the cache on credential install, and throws if a reconnect overtakes
  the check. Indeterminate results throw and are never cached.
- Worker-only collaborator sharing requires a public, read-only per-Worker telemetry authorization
  endpoint from wobs/vega. Telemetry endpoints can return `200` with data silently filtered by
  IAM, so a successful read does not prove the collaborator can see the binding's telemetry.
  `/workers/scripts/{name}/settings` checks `script.read`, whereas Worker telemetry requires
  `script.analytics.read`; the account-level queries check prevents a Worker-only collaborator
  from passing on the strength of a successful telemetry request alone.

## Tests and configurators

- Tests are two vitest projects: `vitest.config.ts` (Node, pure logic) and `vitest.worker.config.ts`
  (workerd, for `RpcTarget`/`RpcStub`/Durable Objects). The workerd suite reaches the gatekeeper
  through a `TestHooks` Durable Object because a `DurableObjectClass` carrying `ctx.props` is only
  reachable via `ctx.facets` — the way the overseer instantiates it.
- `src/configurator/*.tsx` duplicate the resource-URL grammar from `resources.ts` and **must**:
  `build-gatekeeper-configurator.ts` transpiles each per-file, stripping only
  `@gadgets/configurator-ui` and type-only imports, so they cannot import runtime helpers.
  `__tests__/configurator-url.test.ts` keeps the copies in step, and `configurator-fields.test.ts`
  drives `render` against a mocked runtime — the runtime's `clearFields` only drops an
  autocomplete's typed query, so a dependent field must *also* be nulled through `setValues` or the
  stale value silently survives into the resource URL.

- `pnpm dev-server` bundles the shell once, at startup: restart it after editing `src/workers/isolate.ts` or what it imports.

## What the `cf` shell promises

- **Commands that time out.** A change that was submitted stays, for the user to approve or reject,
  and asking again answers "Already queued". Before that, it depends on how the time is set:
  - `curl --max-time` and the script's own limit are known in advance. They go to the gate with each
    request, and it submits nothing once they have passed.
  - `timeout N` and a canceled command are not: the shell gives only an abort signal, which cannot
    cross RPC. The isolate sends a message instead, and a change submitted before that message
    arrives also stays.
- **Another Worker is shown only when Cloudflare gives its ID**, because access is checked by ID.
  `references` has IDs: an account connection shows it, in lists too, and records each Worker in it.
  A one-Worker connection covers no other Worker, so it shows none.
  - `exports_reconciliation` and `tail_consumers` give only names, and are always taken out.
  - A binding gives only its target's name. It keeps its own name and type, and the target reads
    `[hidden]`. So does the other Worker in a Durable Object transfer.
  - Logs are left as they were logged.

## Changes saved by drafts of the `cf` shell

Before release, uploads and deployments were saved as actions of their own. Nothing migrates those,
since only connections used with a draft have them:

- One still waiting is never sent. Approving it says to reject it and ask again.
- One whose outcome is unknown does not stop the same request from being queued again. Check what is
  live before approving the new one. A change saved since does stop it.
- Files of an upload stay in the connection's storage, under `change-file:`. Nothing deletes them.

## Updating `cf`

First run `pnpm generate:routes`, which compiles `src/workers/policy.ts` against the OpenAPI schema
that this `cf` was built from (a test fails until you do, and so does the compiler if a route is gone
or shows a new field that looks like a credential). Read the diff of `src/workers/routes/routes.json`
before committing: check every new route, `query` and `body`.

Then run the conformance check.
`pnpm conformance` runs `cf`'s own command tests (`packages/wrangler-tests` in `cloudflare/cf`, from
the tag of the version in `package.json`) twice, with the published `cf` and with our shell and
gate, and compares every command's output, exit code and requests. It uses fake APIs only.

- It is not part of `pnpm test` or CI, because it downloads those tests and their packages. **Run
  it whenever you change the `cf` version, the shell, the gate or the policy.**
- `scripts/conformance/expected.ts` lists the differences we intend. An unlisted difference fails,
  and so does a row no command needs any more. Do not add a row to hide a bug: mark it `gap`.
- `scripts/conformance/cases.test.ts` holds commands no upstream test covers.
- To cover another product, add its test files to `SUITES`. The runner has no product code.
- `.conformance/last-run/*.jsonl` has every command each side ran, with its output and requests.
