# Cloudflare gatekeeper

Cloudflare OAuth, serving four unrelated purposes from one connected account: sign-in
(`AUTH_GATEKEEPERS`), AI Gateway billing, **Workers Observability** read-only telemetry resources, and
Worker code and deployments through the `cf` command line. Both observability resource types request `workers-observability.read` and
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
- A chat has at most one undecided Workers change per connection (`openIn` in
  `src/workers/changes.ts`). Do not relax it to one per Worker or per kind: the Workshop applies a
  chat's earlier changes along with the one approved, so a second card would not say all it sends.
- Approved changes to one Worker take turns across every sign-in (`inTurn` in
  `src/workers/gatekeeper.ts`), and the live check belongs inside the turn with the send. This does
  not cover changes made outside this deployment.
- A deployment marks its Worker before the live check (`deploying` in `src/workers/changes.ts`), and
  only a known outcome removes the mark. Do not remove it for a denial, a timeout or a matching live
  version: none of them shows that a request without an answer cannot still land. Any mark blocks, and
  an attempt removes only its own, by a random ID. Do not make that ID from `ctx.id` or the action
  number: all connections in a workspace share the first, and each counts its actions from 1.
- A one-Worker `cf` log search leaves out logs of an earlier Worker with the same name, and nothing in
  its answer may tell that it did (`inspectQuery` in `src/workers/telemetry.ts`). Do not say that it
  stopped at `MAX_LOG_PAGES`, or why a page is short: the note is the same for every such search.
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

## Updating `cf`

First run `pnpm generate:operations`, which rebuilds `src/workers/generated` from the OpenAPI document
that this `cf` was built from. Nothing else runs it: builds and tests use the committed files.

- `--check` compares without writing.
- `--document <absolute path>` reads a copy instead of downloading 33 MB. A clone of
  `cloudflare/api-schemas` can write one: `git show <cf.config.openApiVersion>:openapi.json`.
- `source.ts` keeps the document's SHA-256, and any other file for that version is refused. A new
  version has none yet, so after using `--document` for one, run `--check` without it.

It stops if an operation is gone, if the document uses a keyword that
`forge-hono` does not check, or if Cloudflare marks a field of an answer as sensitive that `hide.ts`
would show. It also stops if the text behind one of its three corrections to the document changed;
each says when to delete it. Read its diff for new query fields and, in the two changes, new body fields.

One correction lets a Worker's name in a path hold capitals: Cloudflare's pattern is for new names and
allows only lowercase letters, digits, `_` and `-`, but older Workers have capitals. Nothing else is let
through, so a name with a dot or a space, or one that starts with `-`, is refused before anything is sent.

To offer another operation, follow [Add an operation](README.md#add-an-operation).

The shell has to run the published `cf` unchanged, so do not add commands or flags of our own, rewrite
arguments or filter its help. What a Worker lacks is supplied below `cf`: its files
(`shared-files.ts`), undici's connections (`undici-transport.ts`), and the current folder and home
(`bundle-isolate.ts`). Limits belong in the gate.

Then run the conformance check.
`pnpm conformance` runs `cf`'s own command tests (`packages/wrangler-tests` in `cloudflare/cf`, from
the tag of the version in `package.json`) twice, with the published `cf` and with our shell, and
compares every command's output, exit code and requests. It uses fake APIs only. Our side runs with
the gate's rules off, since those refuse and hold things on purpose. What the gate does to a request is
tested in `__tests__/workers`, with the real `cf` in front of it.

- It is not part of `pnpm test` or CI, because it downloads those tests and their packages. **Run
  it whenever you change the `cf` version, the shell or its adapters.**
- No command may differ. `OUT_OF_SCOPE` in `scripts/conformance/suites.ts` names the one upstream test
  that may end differently, for a feature that a connection does not offer, and how. Any other
  difference in it still fails, and so does the entry once the test passes.
- A test that fails with the published `cf` too has to fail the same way in our shell.
- `scripts/conformance/failures-reporter.ts` tells of failures outside a test, such as in a hook. Any of
  those fails the run, on either side.
- `scripts/conformance/cases.test.ts` holds commands no upstream test covers.
- To cover another product, add its test files to `SUITES`. The runner has no product code.
- `.conformance/last-run/*.jsonl` has every command each side ran, with its output and requests.
