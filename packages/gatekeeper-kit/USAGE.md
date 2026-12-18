# Using `@gadgets/gatekeeper-kit`

The kit exposes independent modules through package subpaths. Import only the pieces the gatekeeper
needs:

```ts
import {
  CredentialCoordinator,
  CredentialSource,
} from "@gadgets/gatekeeper-kit/credentials";
```

The exported symbols carry their exact contracts in JSDoc. This guide covers the choices and
sequencing that span more than one symbol.

## Connect flows

These sequences compose Layer-1 leaves; the kit ships no connect assembly. The conformance account
in [`__tests__/workerd/conformance/gatekeeper.ts`](__tests__/workerd/conformance/gatekeeper.ts) is
the executable reference. Production gatekeepers stage and commit reconnects; GitLab also fences
each connect and reconnect commit on its connection generation, as the variants below do, while
GitHub fences its first connect and not yet its reconnect commit.
`disposeMintIfSafe`, `revokeLiveGrantBestEffort`, and `toGrant`
are gatekeeper-owned placeholders, not kit exports; `client` is an `OAuthClient` (see
[OAuth token endpoint](#oauth-token-endpoint)).

Every browser connect flow must claim its OAuth nonce before exchanging the provider code. An
expired or replayed callback must not mint a grant. When the attempt advances to OAuth, store the
PKCE verifier and the exact redirect URI with it, and capture the account's connection generation
so a disconnect or newer connect cannot be overwritten during the exchange:

```ts
type ConnectAttempt = { codeVerifier: string; redirectUri: string; startedUnder: string };

const pkce = await createPkce();
// A factory, so a link that is no longer valid mints no generation in a wiped account.
const state = advanceToOAuth<ConnectAttempt>(kv, linkNonce, Date.now(), () => ({
  codeVerifier: pkce.codeVerifier,
  redirectUri,
  startedUnder: this.#creds.connectionGeneration(),
}));
if (state === null) throw new Error("This connect link has expired. Start again.");
const authorize = client.authorizationUrl({
  redirectUri, state, scopes, codeChallenge: pkce.codeChallenge,
});

const claim = claimOAuth<ConnectAttempt>(kv, oauthNonce, Date.now());
if (claim === null) throw new Error("This connect attempt has expired. Start again.");

const grant = toGrant(await client.exchangeCode({
  code, redirectUri: claim.redirectUri, codeVerifier: claim.codeVerifier,
}));
```

The handshake holds one OAuth nonce, so a second `advanceToOAuth` invalidates the first unclaimed
callback. A claimed attempt can still race with a connection change. Use `startedUnder` in the
matching initial or reconnect path below.

Decide which path an attempt takes when its link is minted, not when it is used: pass that intent to
`putInitiation` as metadata, which `advanceToOAuth` carries into the OAuth record (its own `extra`
wins a name clash) and `claimOAuth` returns. Inferring it at callback time from whether credentials
exist misroutes a reconnect whose account was disconnected meanwhile. Make the absent value the safe
one — record `firstConnect: true` from the connect entry point, so anything else, a link minted
before the field existed included, stages its grant as a reconnect.

### Initial connect

An initial connect may persist its complete grant in the new account before calling
`callback.complete(user, expiresAt)`. Fence that write, then return the handoff as the final browser
response:

```ts
try {
  this.#creds.connect(grant, { ifGeneration: claim.startedUnder });
} catch (error) {
  if (!isConnectionSuperseded(error)) throw error;
  await disposeMintIfSafe(grant);
  throw new Error("This account's connection changed. Start again.", { cause: error });
}

const handoff = await callback.complete(user, credentialsRefreshabilityExpiry);
return htmlResponse(connectHandoffPageHtml(handoff));
```

Without `ifGeneration`, `connect()` writes unconditionally. That remains appropriate for a pasted
token or form submission with no round trip to fence.

Call `complete()` at most once per account. Each call stages another Workshop ticket, and an
unredeemed ticket revokes the account, so a second call can destroy the connection the first made,
even one that threw or lost its reply. A flow that claimed a single-use nonce reaches `complete()`
once already. A flow whose link or form has no single-use nonce records the attempt: refuse when
`isConnectAttempted(kv)` (early, to skip provider work, and again where the live credential is
written), then mark it in that same synchronous section:

```ts
if (isConnectAttempted(kv)) return refuse();
this.#creds.connect(grant);
markConnectAttempted(kv);
const handoff = await callback.complete(user, credentialsRefreshabilityExpiry);
```

RPC rejection does not prove that `complete()` failed. Workshop may already hold a pending handoff,
or a sign-in may already have linked the account, so a blind rollback can delete credentials the
Workshop is about to activate. The kit has no mechanism for this. An account that keeps its grant
must decide locally when the flow is dead, clear it only if the credential identity it wrote is
still current, and apply provider cleanup only when that cannot invalidate an alias or successor.
Workshop revokes a staged connect whose ticket is never redeemed.

### A pasted key instead of OAuth

Where the provider has no OAuth flow, the connect link opens a form. Spend the link's nonce when
the form is shown and give the form a second one:

```ts
// GET /<account>/<linkNonce>
const formNonce = advanceToOAuth(kv, linkNonce, Date.now(),
  () => ({ startedUnder: this.#creds.connectionGeneration() }));
if (formNonce === null) throw new Error("This connect link has expired. Start again.");
return formPageResponse(connectFormHtml({
  title: "Connect Vendor",
  intro: "Create an API key in Vendor, under Settings, and paste it here.",
  action: `${baseUrl}/${accountId}/key`,
  nonce: formNonce,
  fields: [{ name: "key", label: "API key", secret: true }],
}));

// POST /<account>/key
const form = await readConnectForm(req, { origin: baseUrl });
if (form instanceof Response) return form;
const submittedNonce = form.get(CONNECT_FORM_NONCE_FIELD) ?? "";
const key = form.get("key") ?? "";

// In the account: check the submitted nonce, ask the provider, and only then claim.
if (peekOAuth(kv, submittedNonce, Date.now()) === null) return null;
if (!(await providerAccepts(key))) {
  // The attempt may have ended meanwhile, and a form shown for it could not be posted.
  return peekOAuth(kv, submittedNonce, Date.now()) === null ? null : { retry: "Vendor refused that key." };
}
const attempt = claimOAuth<ConnectAttempt>(kv, submittedNonce, Date.now());
if (attempt === null) return null;
```

- Serve the form with `formPageResponse()`, never `htmlResponse()`: a page that sends no referrer
  posts its forms with `Origin: null`, which `readConnectForm()` refuses.
- `action` is the handler that reads the key, on the deployment's own origin. Answer the POST with
  a page: a 307 or 308 to another origin carries the body, and not every browser stops it.
- A refused key spends nothing, so show the form again with the same nonce and an `error`, once a
  second check finds the attempt still open. Take the attempt's metadata from the claim, not from
  the check: a newer link, a disconnect or the
  attempt's expiry while the provider was asked makes the claim fail.

### Reconnect and `ensureResources`

A reconnect or resource expansion must not write the new grant live. Stage the complete canonical
grant together with the generation under which the flow started, report that exact stage, and wait
for Workshop to call `commitReconnect(stageId)`:

```ts
type ReconnectStage = { grant: Grant; startedUnder: string };

if (
  !isCurrentConnectAttempt(this.ctx.storage.kv, oauthNonce)
  || !this.#creds.isCurrentConnection(claim.startedUnder)
) {
  await disposeMintIfSafe(grant);
  throw new Error("This account's connection changed while reconnecting. Start again.");
}

const displaced = discardStagedCredentials<ReconnectStage>(this.ctx.storage.kv);
const stageId = stageCredentials(
  this.ctx.storage.kv,
  { grant, startedUnder: claim.startedUnder },
  Date.now(),
);
if (displaced !== null) await disposeMintIfSafe(displaced.grant);

const handoff = await callback.reconnectComplete(stageId, credentialsRefreshabilityExpiry);
return htmlResponse(connectHandoffPageHtml(handoff));
```

Workshop then calls the account's `commitReconnect(stageId)`:

```ts
const staged = commitStagedCredentials<ReconnectStage>(
  this.ctx.storage.kv,
  Date.now(),
  stageId,
);
if (staged === null) throw new Error("This reconnect stage is no longer available.");
const retired = this.#creds.stored();
try {
  this.#creds.connect(staged.grant, { ifGeneration: staged.startedUnder });
} catch (error) {
  if (!isConnectionSuperseded(error)) throw error;
  await disposeMintIfSafe(staged.grant);
  throw new Error("This account's connection changed. Start again.", { cause: error });
}
if (retired !== undefined) await disposeMintIfSafe(retired);
```

No account or resource read may use staged data. A mismatched stage id leaves the newer stage
intact; only an exact, live stage is consumed. Workshop owns the opaque completion ticket and passes
its recorded stage id to `commitReconnect`. The stage TTL controls how long the grant is committable.
The optional `expiresAt` passed to `complete()` or `reconnectComplete()` is a separate absolute
estimate of when the credentials stop being refreshable, not the access-token or stage expiry.

An RPC rejection from `reconnectComplete()` is ambiguous: Workshop may already hold the `stageId`, so
the stage must stay committable. Nothing expires it locally — `commitStagedCredentials` refuses it
once the TTL passes, but the record survives until the next stage replaces it.

`disposeMintIfSafe` belongs to the gatekeeper and must not throw. It revokes only when the provider
guarantees cleanup cannot invalidate live or successor credentials. For grant-wide revocation, it
is a no-op. Capture a live grant or stage before synchronous replacement, then dispose it only after
the successor is live.

Fence rejection reports too: carry the identity of the credentials used by an in-flight provider
call, and ignore its rejection after a successor is live.

Teardown captures first, clears locally, and only then awaits provider cleanup. A revoke or account
deletion clears everything the account owns:

```ts
const live = this.#creds.stored();
const staged = discardStagedCredentials<ReconnectStage>(this.ctx.storage.kv);
await this.ctx.storage.deleteAlarm();
await this.ctx.storage.deleteAll();
if (staged !== null) await disposeMintIfSafe(staged.grant);
if (live !== undefined) await revokeLiveGrantBestEffort(live);
```

`deleteAll` removes the stored Workshop callback, the expiry latch, and the provider keys a
selective sequence would miss, so both captures above must be synchronous and precede it. A provider
await placed before the local clear leaves `commitReconnect` a window to re-arm an account being
deleted.

A path that keeps the account clears selectively instead. Repointing a connection at a new endpoint
discards the stage, deletes the nonce, and calls `CredentialCoordinator.clear()`, leaving the
callback and the alarm in place.

`discardStagedCredentials` returns what it dropped and ignores the stage TTL, so an abandoned grant
is still reachable. A gatekeeper that will not keep an unconfirmed grant at rest can retain the
`stageId` under its own key, arm its own alarm, and pass that id back:
`discardStagedCredentials(kv, stageId)` drops only that stage, so a newer flow's stage survives the
cleanup its predecessor scheduled. No gatekeeper retains stage ids today, so that argument has no
consumer yet. The kit owns no cleanup protocol either. The marker, the alarm, and whether to call
the provider at all stay with the gatekeeper, and a dropped grant goes to `disposeMintIfSafe`, never
to the live keys.

`revokeLiveGrantBestEffort` is also gatekeeper-owned and must not throw. Use the provider's
connection-specific revocation when it has one. Omit remote revocation when the provider cannot
target this connection without invalidating a separate live connection; local teardown still
removes the Workshop's authority.

Neither helper may decide the RPC outcome. Not throwing is not the same as returning: bound the
provider call with `AbortSignal.timeout`, or hand it to `ctx.waitUntil` once the local write is
durable. Each disposal above sits on the path of a reply someone awaits, and `commitReconnect`'s
cannot be retried because Workshop spends the handoff ticket before calling it. A reply lost behind
a hung revocation leaves the new grant live while the account stays marked unrestored.

See [`docs/connect-handoff.md`](../../docs/connect-handoff.md) for Workshop's ticket, popup nonce,
and redemption protocol.

## Credentials

An OAuth-shaped provider needs both halves of the credential API:

- `CredentialCoordinator` owns storage, migration, refresh, and rejection adjudication in the
  account Durable Object.
- `CredentialSource` fetches those credentials over RPC and runs provider calls in a resource
  facet.

The `CredentialSource over a CredentialCoordinator` suite in
[`__tests__/credentials.test.ts`](__tests__/credentials.test.ts) is the executable reference.

### 1. Create the coordinator in the account Durable Object

Use the stable `ctx.storage.kv` object so refreshes coalesce across coordinator instances.
`discardMint` is deliberately absent: whether a fenced-out mint can be revoked without killing the
surviving connection is provider-specific — see "Revoke discarded token rotations" below.

```ts
#creds = new CredentialCoordinator<Grant>(this.ctx.storage.kv, {
  expiresAt: grant => grant.expiresAt,
  legacyKeys: ["accessToken", "refreshToken"],
  upgrade: kv => readLegacyGrant(kv),
  vendorId: VENDOR_ID,
});
```

`legacyKeys` is the deletion set, not only the migration input. List every key the old layout owned,
including expiry, scope, endpoint, and refresh-token keys. `clear()` deletes exactly this set, so an
omitted key leaves credential material behind after disconnect.

### 2. Expose the account RPC methods

Both methods stay thin because the coordinator owns the atomic credential, identity, and generation
triple, refresh fencing, and rejection verdicts:

```ts
#refresh = oauthRefresh<Grant>(this.#client, {
  refreshToken: grant => grant.refreshToken,
  merge: mergeOAuthTokens,
  expiredMessage: "Reconnect the Vendor account in the Workshop.",
});

async getCredentials(): Promise<CredentialsWithIdentity<PublicGrant>> {
  const { creds, identity, generation } = await this.#creds.snapshot(
    this.#refresh,
    { notify: () => this.#notify() },
  );
  return {
    creds: { token: creds.accessToken, expiresAt: creds.expiresAt },
    identity,
    generation,
  };
}

reportCredentialsRejected(identity: string) {
  return this.#creds.adjudicateRejection(identity, {
    refresh: this.#refresh,
    notify: () => this.#notify(),
  });
}

#notify() {
  const callback = this.ctx.storage.kv
    .get<Fetcher<GatekeeperConnectCallback>>("callback");
  return notifyCredentialsExpiredOnce(
    this.ctx.storage.kv,
    callback,
    VENDOR_ID,
  );
}
```

Project credentials before returning them. Refresh material must not cross the account RPC
boundary.

The refresh owns a classification the coordinator cannot make: throw `CredentialsExpiredError` only
when the provider proves the *grant* is dead. `oauthRefresh` carries that classification in its
`isGrantDeath` option, which defaults to `isInvalidGrant` — an RFC 6749 `invalid_grant` below HTTP
500, other than 429. A supplied predicate replaces that default, so widen it by composing,
`error => isInvalidGrant(error) || …`, and only for provider-specific evidence of the same, such as
a revoked refresh token reported another way. Key it on `oauthError`, not a bare status, which a
proxy or WAF page carries too. Let transport, malformed-response, and 5xx failures travel
unchanged, and never read a bare `invalid_token` as that proof: it is RFC 6750 for the presented
access token, which a refresh recovers. Treating either an outage or a recoverable token
rejection as grant death destroys healthy authority and prompts an unnecessary reconnect.

It also owes the *complete* canonical record, not the provider's response. Providers routinely omit
values that did not change — an unchanged rotating refresh token, granted scopes, provider metadata
— and the coordinator replaces the stored record wholesale, so anything absent is lost and the next
refresh fails after the first successful rotation. `mergeOAuthTokens` keeps those values but
replaces `expiresAt`, since a carried-forward past expiry would refresh on every read. A grant with
other provider-reported fields extends it, picking each field rather than spreading the response:

```ts
merge: (grant, tokens) => ({
  ...mergeOAuthTokens(grant, tokens),
  instanceUrl: typeof tokens.raw.instance_url === "string"
    ? tokens.raw.instance_url
    : grant.instanceUrl,
}),
```

Omit `adjudicateRejection`'s `refresh` callback when rejection of a current credential proves the
whole grant is dead. A heal cannot recover that provider model and would suppress the expiry
notification.

A provider-confirmed death is recorded against the grant's identity fence, so every later read —
in this facet or any other over the same storage — refuses it until a reconnect replaces it, even
while its access token is still inside its own expiry window. The grant itself stays stored, so
account-owned revoke keeps its material and a failed expiry notification can still be retried by
a later read.

Every credential replacement re-arms the expiry latch. This includes `connect()`, successful
refresh, and rejection healing. A legacy-layout migration does not re-arm it because it replaces no
credentials. `clearCredentialExpiryLatch` remains available for accounts that manage credentials
without `CredentialCoordinator`.

### 3. Run facet calls through `CredentialSource`

```ts
#creds = new CredentialSource<PublicGrant>({
  account: () => this.env.ACCOUNT.get(this.accountId),
  isAuthError: error =>
    error instanceof VendorApiError && error.status === 401,
  expiredMessage: "Reconnect the Vendor account in the Workshop.",
});

listProjects() {
  return this.#creds.run(
    grant => this.#api.listProjects(grant),
    { replayable: true },
  );
}
```

`isAuthError` classifies credential rejection only. Do not classify a per-resource 403 or 404 as an
authentication error; doing so can retire a healthy account.

Set `replayable: true` only when the operation may execute twice. Re-entry can repeat provider calls
that succeeded before a later call rejected the credential. Without that flag, stale rejection
surfaces as `CredentialsChangedError` instead.

### 4. Handle the credential errors

Handle two credential errors:

- `isCredentialsChanged(error)` means the operation used stale credentials. Re-enter a replay-safe
  operation or surface the error when replay is unsafe.
- `isCredentialsExpired(error)` means the provider proved the grant is dead. Tell the user to
  reconnect. Workshop notification was attempted separately and may have failed.

Let every other error travel unchanged, including account RPC failures. An unreachable account is
not an expired grant.

### 5. Revoke discarded token rotations

A provider that rotates refresh tokens should implement `discardMint`. A reconnect or revoke can win
while refresh is in flight, leaving the completed mint fenced out of storage. Revoke that grant at
the provider so no live credential chain remains without a stored handle.

Do this only where revoking the discarded mint cannot invalidate the grant the surviving connection
uses. RFC 7009 lets a provider treat revoking one refresh token as revoking the whole authorization
grant, so where a reconnect reuses one grant per (user, client) the disposal kills the connection
that just won. For such a provider omit `discardMint` and order refresh against connect and clear in
the account itself — the kit supplies no primitive for that.

Where it can, `discardMint` is `mint => client.revoke({ token: mint.refreshToken!, tokenTypeHint:
"refresh_token" })`. The coordinator awaits it inside the refresh single-flight, which the client's
`timeoutMs` bounds. The recipe assumes every refresh rotates. `mergeOAuthTokens` carries an
unrotated refresh token forward, so on a provider that may not rotate, the mint holds the token the
refresh started from: revoking it disposes of more than the mint, and kills a winner handed the same
token back. The mint added only a short-lived access token there, so such a provider omits
`discardMint`.

Errors from `discardMint` are logged and do not replace the winning operation. It cannot recover a
crash between provider rotation and storage; the user must reconnect in that case.

### 6. Declare each action's fence, and capture it from the operation's own read

`defineActions` requires a `fence` policy for the whole set, with `fenceOverrides` naming the kinds
that differ. It is required rather than defaulted because an omitted fence is invisible: the
gatekeeper works, its tests pass, and an action approved under one provider account later applies
under the next one.

```ts
defineActions(definitions, {
  fence: "authority",
  // Named one at a time, so opting out is always a decision someone made.
  fenceOverrides: { pingHealthEndpoint: "none" },
});
```

An `"authority"` kind must be staged with the authority the operation ran under. For the common
connection fence, that is the `CredentialRead` **the staging operation itself ran under**.
`CredentialSource.run()` passes it as the operation's second argument, and it is structurally an
`ActionFence`, so `{ fence: read }` works verbatim. `submit` refuses the call without one, and
refuses a fence on a kind declared `"none"`. The kit never interprets the value, so a provider that
wants an action to survive re-authorization of the same account stores its own stable account id
instead and passes that at apply.

The read has to be the operation's own. A second `read()` taken inside the submit path can land
after a reconnect and would pin old-connection data to the new connection — which is why the kit
cannot capture the fence for you.

Apply then compares whatever was staged, by opaque equality. For a connection fence pass
`apply(id, { generation })` from `CredentialSource.read()`; for a custom fence pass that same
stable value instead — a connection generation and an account id can never match, and an action
staged under one and applied under the other fails terminally on every attempt. That is an
entry check, so a reconnect may still land between it and the provider call. A handler that must
not run under a replaced connection compares `ctx.fence` with the `CredentialRead` passed to the
same `run` callback that issues the request.

## OAuth token endpoint

`OAuthClient` in `./oauth-client` makes the token-endpoint calls behind a connect flow and a
refresh: authorization URLs with PKCE, code exchange, refresh, and RFC 7009 revocation. Every
request refuses redirects, is bounded in time and size, and reports a rejection as
`OAuthResponseError`, whose message carries no provider text beyond a validated `error` code;
transport, abort, and oversize failures propagate unchanged. The `oauth-client with the connect
handshake and CredentialCoordinator` suite in
[`__tests__/workerd/oauth-client.test.ts`](__tests__/workerd/oauth-client.test.ts) is the
executable reference.

```ts
#client = new OAuthClient({
  label: "Vendor",
  client: { method: "basic", id: this.env.CLIENT_ID, secret: this.env.CLIENT_SECRET },
  authorizationEndpoint: "https://vendor.example/oauth/authorize",
  tokenEndpoint: "https://vendor.example/oauth/token",
});
```

- Pass `redirectUri` per call, from what the connect attempt stored. It is deliberately not client
  configuration: under `PreviewOAuth` it depends on the deployment, and the exchange must repeat the
  exact URI the authorization used.
- Pick fields explicitly. A `claimOAuth` claim also carries the nonce's own `value` and `expiresAt`,
  and `OAuthTokens.raw` is whatever the provider sent, so spreading either into a grant stores
  nonce or provider data as credentials. `OAuthTokens.expiresAt` is absolute epoch milliseconds,
  anchored at the request's start, and feeds `CredentialCoordinator`'s `expiresAt` unchanged.
- Only a refresh can prove grant death. `invalid_client`, `unauthorized_client`, `invalid_scope`,
  429, and 5xx are rethrown: with one static client they are operator or provider faults, and
  treating them as death would expire every user at once. A deleted dynamically registered client
  is the kind of evidence that justifies widening `isGrantDeath`. An `invalid_grant` answering
  `exchangeCode` is a failed connect.
- A response with no `expires_in` and a client with no `defaultExpiresIn` leave `expiresAt` absent,
  so the grant refreshes only when a rejection is adjudicated. A lifetime within the coordinator's
  `refreshSkewMs` refreshes on every read.

When a provider does not fit, step down one rung at a time:

1. `oauthRefresh` with `mergeOAuthTokens`.
2. The client's own methods, with `params`, `headers`, and `bodyEncoding`, plus
   `searchParams.append` on the returned authorization `URL` for a repeated parameter. They classify
   nothing, so the caller decides which failures prove grant death, composing `isInvalidGrant`.
3. `client.request()` with `parseTokenResponse`, for a request or response shaped outside RFC 6749
   (Slack nests user tokens under `authed_user`). `request()` reserves no parameters and does not
   require an `access_token`; the parser does.
4. A native `RefreshCredentials<Grant>`, keeping every other leaf. A non-RFC revocation, such as a
   JSON body or a `DELETE`, stays hand-written.

## Upstream calls

`defineUpstream` in `./upstream` is the one client a gatekeeper sends its provider calls through.
Each attempt has a timeout, 30 seconds by default. A request that is safe to send twice (a GET or
HEAD, or one marked `idempotent`) is sent again after a 429, 502, 503 or 504, a network failure or
a timeout (a connection lost once an answer has begun is not sent again). No redirect is followed
unless the upstream or a request says `redirect: "follow"`: a redirect followed to another origin carries the request's other headers there, a cookie or an
API key included, and for a 307 or 308 its method and body. `Authorization` is dropped, unless the
Worker has the `retain_authorization_on_cross_origin_redirect` compatibility flag or a
compatibility date from before the runtime dropped it. A gatekeeper that must keep its requests to
the origins it allows uses `"manual"` and checks each hop itself. Every attempt is written as one
point of the [subservice metrics](../observability/README.md#subservice-calls). `Upstream`'s JSDoc
holds the exact rules. The module keeps its running tally in `AsyncLocalStorage`, so a Worker that
imports it needs the `nodejs_als` (or `nodejs_compat`) compatibility flag.

```ts
const API = "https://api.vendor.example/v1";
// The paths this gatekeeper calls. Its requests are named `threads.list`, `threads.get` and
// `threads.modify`, whatever id a path holds.
const ROUTES: Routes = [[`${API}/`, { threads: { [ID]: { modify: "POST" } } }]];
const upstream = defineUpstream({ vendorId: "vendor", routes: ROUTES });

async function vendorJson<T>(token: string, path: string, init?: UpstreamRequestInit): Promise<T> {
  return upstream.read(`${API}${path}`, {
    ...init,
    authorize: () => ({ Authorization: `Bearer ${token}` }),
  }, async response => {
    if (!response.ok) throw new HttpError(response.status, "Vendor rejected the request.");
    return JSON.parse(await readTextCapped(response)) as T;
  });
}
```

- `request` returns the answer and counts it by its status. `read` parses the answer first and
  counts it afterwards, so its `answer` argument can count an error inside a 200, by convention as
  an `error` with the reason `api`. Counting by what a body says is `read`'s: a request's own
  `answer` hook is given the status and headers alone, and answers at once. `call` counts a call
  that is not an HTTP request, such as an RPC binding's method. Wrap an operation that makes many
  requests in `summed`: its calls are written as one point per kind when it ends, which keeps a
  long listing under the 250 points Analytics Engine takes from one invocation.
- Every string of a point is a closed word: a literal in the gatekeeper's code or a key of its
  route tree (`./route-operation`), never a URL, host, id, header or message. A request the tree
  does not name is counted under its HTTP method, or under `OTHER` where its method is not one of
  HTTP's own. Keep a table of the gatekeeper's requests and their names in a test, and assert
  there that `unreachedRouteEnds(ROUTES, rows)` is empty, so that the tree and the table cannot
  drift apart.
- The kit writes these words itself: an HTTP method or `OTHER` as the operation of a request
  that has no name, the reasons `rate` (a 429, counted as `refused`), `http`, `timeout`,
  `network`, `parse` and `exception`, and, from an `OAuthClient` given the `upstream`, the reason
  `api` and the operations `token.exchange`, `token.refresh`, `token.revoke`, `token.client` and
  `token.request`.

## Storage

### Name the narrowest surface

Each module accepts the structural KV surface it needs (`KvReadWrite`, `KvMutable`, or
`KvScannable`) instead of `DurableObjectStorage`. The signature records whether the module can read,
write, delete, or scan. It also keeps pure modules testable against a plain object.

### Pass stable storage objects

Pass the same `ctx.storage.kv` object on every access. Credential refreshes, expiry notifications,
and observer claim counts key process-local coordination by storage-object identity. Wrapping the
storage for every call defeats coalescing and can spend a single-use refresh token twice.

That identity requirement is also why the kit's stateful objects are Durable-Object-local. A
journal, gate, cache, coordinator, source, or tracker is built inside the object that owns its
storage and never crosses an RPC boundary — attempting it fails with `DataCloneError`. Expose RPC
methods instead, and return either plain data or a cursor: `ArrayCursor` and the provider-backed
cursors extend `RpcTarget` precisely because they are the one kit type meant to be handed out.

### Name every keyspace

`ActionJournal` takes a `namespace` and `KvTtlCache` a `name`; both derive every key from it. Two
journals sharing a keyspace share ids and capacity while each bound action set serializes apply and
reject on its own in-memory queue, so nothing orders their provider calls against each other. Two
caches sharing one serve each other's values for colliding keys, and either one's `invalidateAll()`
clears both.

### Treat storage layout as compatibility

Shipped key names and prefixes are compatibility surfaces. Renaming one silently orphans live
records. A port that must keep reading records it already wrote passes `legacyKeys` (journal) or
`legacyUnnamed` (cache) instead of a namespace — mutually exclusive with it, so the unsafe shared
layout is always an explicit choice. `ObserverTrackerOptions` has its own key options for the same
reason.

### Fake the surface, not the runtime

A Node test double can be a small object implementing the required KV methods. Transactional tests
can add the synchronous transaction surface:

```ts
const storage = {
  kv,
  transactionSync<T>(callback: () => T): T {
    return callback();
  },
};
```

Persisted RPC stubs, `RpcTarget` behavior, and `crypto.subtle.timingSafeEqual` need workerd tests.
Those suites live under [`__tests__/workerd/`](__tests__/workerd/) and load
`@gadgets/scripts/assert-workerd`, so a failed Workers pool cannot pass silently in Node.

### Test a gatekeeper through `./testing`

A gatekeeper's own workerd suite starts from a connected account and reaches its gatekeeper as the
overseer does. `./testing` holds what is the same in each (alongside `branchHarnessCases` and
`runBranchHarness` for checking branch isolation):

- `seedCredentials(kv, grant)` stores a grant as a finished connect flow does. The coordinator's
  records are its own layout: a test that writes them by key breaks when the layout moves.
- `GatekeeperTestHost` is the Durable Object a test worker subclasses, naming its gatekeeper's class.
  It instantiates the gatekeeper as a facet and runs a scenario there, since neither a facet's stub
  nor a session's can be handed to a test: `run()` for calls on a session (optionally on a
  `BranchView`), `queueLog()` for what the session's `RecordingQueue` was asked,
  `refuseObservations()` to have it refuse a read, as a user may, and `applyActions()`,
  `stageActions()`, and `rejectAction()` to decide what it staged. Its facet stubs are minted
  through the host's `ctx.restore()`, as the overseer's are, so the gatekeeper's own `ctx.restore()`
  works under test, e.g. for a hook's delivery stub, and what it mints restores the facet after an
  abort. The test worker needs the `allow_irrevocable_stub_storage` compatibility flag, without
  which `ctx.restore` is undefined (see the kit's [`vitest.worker.config.ts`](vitest.worker.config.ts)).
  A stored stub cannot be the first call into a new test Worker isolate: the host installs what
  lets the pool reach `[restore]` when it is constructed, so make an ordinary host call first.
  The host keeps each facet's first `props` in its storage, so they must be storable. A binding
  such as a fake vendor's `Fetcher` fails there with `DataCloneError`; resolve it from `this.env`
  in `gatekeeperClass()` instead.
- `run()`, `applyActions()`, `stageActions()`, and `rejectAction()` return an `Outcome`, read with
  `unwrap()` or `failure()`: a rejection that crosses RPC is reported as unhandled even where the
  test expects it. `queueLog()` returns the log itself, and `refuseObservations()` nothing.

No deployed Worker imports this module.

## Caching

Give each `KvTtlCache` a `name`, which gives it its own keys and generation.

`partitionedBy` asks the source for a live connection fence on every hit, so a reconnect
repartitions before the next hit rather than at the next provider call. That costs one account
credential read per hit — which may itself run a normal credential refresh — and still avoids the
provider request the entry exists to cache. A disconnected account propagates its own error; a
source that cannot vouch for the credentials bypasses the cache. Compose an authority on the raw
constructor only where it is genuinely local.

Use `cachedMany` when the provider answers many keys in one request. Fresh entries are served,
keys another caller is already loading are joined, and the rest reach the loader together; each key
is then stored and fenced as `cached` stores it, so a later batch of a different shape reuses them.
Pass the provider's per-request limit as `batchSize` rather than splitting keys inside the loader:
the cache cuts batches from the missing keys alone, loads them one at a time and stores each as it
returns, so a failing request keeps what the requests before it learned. A loader that throws
stores nothing. Use `cached` for a key answered by a request of its own.

Either method takes its TTL as a function of the cached value instead of a number when some answers
deserve trust for longer than others, such as an access check that keeps a grant longer than a
denial. It is asked each time an entry is consulted, so changing it applies to entries already
stored.

## Actions and files

Use `defineActions` and `stageAction` for externally visible side effects. They own the
submit, approve, apply, and retire lifecycle, including retryable versus terminal failure,
dependency stranding, and connection fences.

Every definition declares a `kind` and an `autoApprovable` verdict: `true` unless the
`write-gatekeeper` skill's opt-out policy applies
([Action kinds and auto-approval](../../.agents/skills/write-gatekeeper/SKILL.md#action-kinds-and-auto-approval)).

`retainApplied: true` opts out of retirement: applied records move to a retained tier the kit never
bounds. Enforce the binding's retention policy inside `runExclusive()`: walk storage-bounded pages
with `journal.listRetained({ limit, cursor })`, pass each `nextCursor` back until it is absent, and
call `journal.retire(id)` for each expired record.

An apply failure has three outcomes, and the handler picks by what it throws. An ordinary error is
retryable: the record returns to pending and the overseer may apply it again, so use it only when a
second attempt is safe. `ActionApplyError` is terminal and asserts the provider effect is **known
absent** — it retires the dependents waiting on references this action was to provide.
`ActionOutcomeUnknownError` is terminal and asserts nothing: use it for a timeout, an aborted
request, or any failure after the provider was reached. That record is never replayed and never
pruned, and holds a slot until the user rejects it, so the "check the provider" warning survives.
It strands no dependent until then; rejecting it retires those whose references it never bound.

`claimBeforeApply` produces that same unknown outcome when an activation dies mid-dispatch. Neither
substitutes for a provider idempotency key derived from the stable `ActionContext.id`, which is
what makes a retry safe in the first place.

Rejecting always withdraws the action, whatever its outcome at the provider: the gatekeeper stops
tracking it, and an effect that already landed stays. So a `reject` hook is cleanup only and must
not refuse because the outcome is uncertain; one that throws is logged and the record removed anyway.

`submit` refuses a payload whose `dependsOn` names a reference that is neither resolved nor
provided by a pending or claimed action: once its provider was rejected or failed, every apply
would fail retryably, and an auto-approvable one would stall the drain behind it. A provider
decided while the dependent was being delivered fails it instead, as the cascade would have.

### Describe with `buildDescription`

Write `describe` with `buildDescription` from `@gadgets/gatekeeper-kit/action-description`. The
approver vouches for the text they read, so every piece of content the action will send that came
from the workspace — a body, a field value, an identifier, serialized arguments — goes in a field
(`inline`, `verbatim`, `json`, `list`, or `file`). Fields travel as `ActionDescription.fields`,
which approval surfaces show as literal text, so nothing in a value renders as Markdown. A value a
field cannot show exactly, such as one with invisible characters, is shown as escaped JSON instead.
Prose is for the gatekeeper's own summary: never interpolate agent- or provider-supplied text into
it, since such text can open an HTML block the chat hides. Put the value in a field, or pass a mere
label through `codeSpan` or `plainInline`. Spread `finish()` into the presentation and never set
`descriptionIsComplete` by hand: the builder sets it only when every field was shown in full under
its 96 KiB budget, and leaves the key off after truncating or omitting one, or when prose alone
overflows it. An incomplete description is still submitted, and the approver is told part of the
action isn't shown.

```ts
describe: payload => ({
  title: `Comment on issue ${payload.issueId}`,
  ...buildDescription("Posts a comment on an issue.")
    .inline("Issue", payload.issueId)
    .verbatim("Comment", payload.body)
    .finish(),
  implementsRevert: false,
}),
```

Bytes the approver cannot read as text — an agent-supplied file, git objects — cannot be complete.
Name a file with `file(label, {name, mediaType, size, sha256, origin})`: `origin: "agent"` leaves
the flag off, while `origin: "provider"`, for bytes re-sent unchanged from the same provider such as
a forwarded attachment, keeps it on.

Store action file bytes with `ActionFileStore`. Put only the bounded `ActionFileReference` in the
action payload. Journal records must stay small, and approval text must describe the same bytes that
will be applied.

`capture()` and `read()` each hold about twice the file's size at once, so a file too large for
that goes through `captureStream()` and back out through `readStream()`, whatever `maxFileBytes`
allows; both need workerd's `crypto.DigestStream`. They store and give 1 MiB chunks, but a capture
also holds each piece its stream gives, as large as the stream makes it, and a copy of the rest of
one that spills into the next chunk, so the source's pieces bound its memory, not the store. A
streamed capture counts each chunk against `maxTotalBytes` as it is stored and writes the manifest
last. One that fails deletes what it stored; one cut off before it could, by an evicted isolate, a
source that stalls, or a cleanup that itself failed, is refused by reads and left for the sweep
below. `readStream()` gives the final chunk only once the whole file's digest has matched, so a
resumable upload fed from it never completes with corrupted bytes.

Release those bytes yourself — the kit never collects them, and every capture counts against
`maxTotalBytes` until it is deleted. Call `delete(reference)` when the action's record goes away:
on resolution normally, but only when `journal.retire(id)` removes an expired retained record under
`retainApplied: true`, since that record is what a revert reads back. Sweep orphans with
`pruneUnreferenced(referenced, createdBefore)`
before a new capture, passing every handle your pending **and retained** records name, plus a cutoff
old enough to spare a capture whose submission is still in flight; a streamed capture's allocation
is dated when it began, so the cutoff must also spare one still being streamed. A gatekeeper that
instead holds its own captures from the sweep until their records are stored takes a streamed
capture's hold in `captureStream(content, { onStored })`, called as its manifest is stored: by the
time the capture resolves, a sweep already queued may have run. An orphan outlives a
rejected action, a terminal failure, and a capture whose `submit` never landed; without a sweep they
accumulate until the cap refuses every new file-backed action.

A declaration using `delivery: "continue-with-simulation"` must project pending actions onto later
reads. Use `createSimulationView`, `replaySimulation`, and `ProvisionalIds` for that projection and
for mapping provisional IDs to provider IDs. A gatekeeper folds the entity it reads with
`createSimulationStore`, over `createSimulationView(...).forTarget(id)`: see
[Replaying pending actions](#replaying-pending-actions).

## Replaying pending actions

`createSimulationStore` (`@gadgets/gatekeeper-kit/simulation-store`) folds the pending records that
target one entity (a document's tab; the whole deck, for an editor whose state is one thing) over
what the provider holds of it, with the gatekeeper's own reducer, and holds nothing between two
calls: each read fetches its base, or takes it from wherever the gatekeeper keeps it, and folds.
What a gatekeeper wants kept between reads (a copy of the provider's state, a fold's result) it
keeps itself. A listing whose rows are the entities takes its cursor's hooks from the same module:
see [A listing over a simulation store](#a-listing-over-a-simulation-store).

What a read or a listing shows of pending records is a best-effort preview. A durable mark on a
record needs three things: the pending records read before the fetch; the read, the fetch, the fold
and the marks run together inside `runExclusive`; and proof from the provider of which writes it
already holds (a write marker), or no marking at all while an earlier write's outcome is unknown.

The store runs no callback but `initial`, on the base it is given, and the reducer. A reducer that
cannot replay a record on the entity returns `refused` with its reason and the fold goes on; the
result lists what that call refused, and
the gatekeeper marks those records after the fold and leaves marked records out of the lists it
folds. A mark outlives the read, so the fetch, the fold and the marks run against apply and reject
(`runExclusive`): a read then waits for an apply in flight. Inside a resource Durable Object that
reads a document one tab at a time, where `#journal` is the gatekeeper's own pending store:

```ts
// `invalidatedReason` is the mark, stored with the record under the same id.
type Change = { tabId: string; edit: Edit; invalidatedReason?: string };
type Queued = { id: number; action: Change };

// The entity is a tab, by the provider's tab id; a refusal is the reason shown for the record.
// The reducer never writes the tab it is given, so the fold's draft is the provider's tab itself.
#replay = createSimulationStore<string, Tab, Tab, Queued, string>({
  initial: tab => tab,
  // An edit is positional, so once one edit of the tab is refused, those after it are too.
  reduce: (tab, { action }, { refusals }) => {
    if (tab === undefined) return { kind: "refused", refusal: "The tab is not in the document." };
    if (refusals.length > 0) {
      return { kind: "refused", refusal: "An earlier edit of the tab was refused." };
    }
    const edited = applyEdit(tab, action.edit); // pure: a changed Tab, or why not
    return edited.ok
      ? { kind: "applied", value: edited.tab }
      : { kind: "refused", refusal: edited.reason };
  },
});

// The fetch, the fold and the marks run on the queue apply and reject run on (`#actions`, the
// bound action set): a record that applied, or was staged and applied, while the document was
// fetched would leave the fold a copy that holds it beside a journal that still lists it, or
// one that lacks it beside a record built on it, and a mark outlives the read.
// The pending records are read before the fetch: submission runs on its own lane, which the fence
// does not hold, so a record submitted while the document is fetched may be one the provider's
// answer does not reflect yet, and it is left to the next read rather than folded and marked.
read(tabId: string): Promise<string> {
  return this.#actions.runExclusive(async () => {
    const pending = this.#journal.listPending();
    const doc = await this.#api.get();
    const tab = doc.tabs.find(tab => tab.id === tabId);
    // Once the observation is authorized, as for any read.
    return render(this.#fold(tabId, tab, pending));
  });
}

// Folds the records of one tab over the provider's copy of it, or over nothing where the document
// has no such tab, then marks what the fold refused, with no `await` in between.
#fold(tabId: string, tab: Tab | undefined, pending: readonly Queued[]): Tab | undefined {
  const view = createSimulationView(pending, action => [action.tabId]);
  const { entity, refused } = this.#replay.fold(
    tabId, tab, view.forTarget(tabId).filter(record => !record.action.invalidatedReason));
  for (const { record, refusal } of refused) this.#journal.markInvalid(record.id, refusal);
  return entity;
}
```

What a mark asks of `apply` and `reject`, and what one queued record asks of those before it, is
the gatekeeper's, and the recipe leaves both out. Its `apply` reads the record on the queue the
reads mark it on and refuses a marked one before the provider is reached, since the provider may
take a positional edit whose text no longer matches; it refuses with a plain error, which leaves
the record pending, because the action set runs no `reject` for a terminal failure and the
gatekeeper's own store would keep it. Leaving marked records out has a limit: an edit staged while
a read marked the one before it folds alone on the next read, at an offset that counted the marked
one's text. Where a record was built on the records before it, as an
offset is counted past an earlier insert, the gatekeeper decides when it may apply: the Google
Docs gatekeeper applies a document's edits in the order they were queued, pins each write to the
revision it was built on, and marks a write so that a retry after a lost reply is not sent again.
A write that landed with no reply leaves its record pending over a document that already holds
it, and a read that folds it again shows it twice and marks the records built on it, so the Docs
read skips a record whose write marker the fetched document holds. A gatekeeper whose writes carry
no such proof marks nothing after a write whose outcome is unknown until that write is settled.

`targets`, the second argument of `createSimulationView`, names every entity a record changes.
Where a pending create will make the entity, resolve the id through `ProvisionalIds` there
(`action => [ids.resolve(action.tabId)]`), so that the records queued under the provisional id and
those queued under the provider's id fold as one entity.

An editor whose state is one thing folds it as its one entity. One that stops at the first record
it cannot replay returns `unsupported` from its reducer instead of `refused`: the result's
`stopped` then names that record and the reason, which become the conflict shown with the read,
over `entity` as it stood before the record.

```ts
#replay = createSimulationStore<"deck", Deck, Deck, Queued>({
  initial: deck => deck,
  reduce: (deck, { action }) => step(deck!, action), // `unsupported` for a change that conflicts
});

const { entity, stopped } = this.#replay.fold("deck", deck, this.#journal.listPending());
return stopped ? { deck: entity, conflict: stopped.reason } : { deck: entity };
```

An editor whose entity is large and whose queue is long works on the fold's draft instead of
copying the entity for each record. `initial` copies what `reduce` writes, and `reduce` checks
first, returns `refused` or `unsupported` without having written, then writes the draft and returns
it as `applied`:

```ts
type Grid = { readonly sheetId: number; readonly cells: Map<string, Cell> };
type Queued = { id: number; action: { cell: string; value: Cell } };

#replay = createSimulationStore<"grid", Grid, Grid, Queued, string>({
  // The fold's own draft: `cells` is copied because `reduce` writes it, and nothing deeper is.
  initial: grid => ({ ...grid, cells: new Map(grid.cells) }),
  reduce: (grid, { action }) => {
    if (grid === undefined) return { kind: "unsupported", reason: "The sheet is not there." };
    if (isProtected(grid, action.cell)) {
      return { kind: "refused", refusal: "The cell is protected." };
    }
    grid.cells.set(action.cell, action.value); // every check is made: the draft is written
    return { kind: "applied", value: grid };
  },
});
```

What a fold does:

- **Every call folds from the first record.** `fold` calls `initial(base)` where a base is given,
  then reduces its records in order, from the first up to and including the first `unsupported`
  one, and keeps nothing: the next call does the same again, on a draft of its own.
- **The store reads no mark.** It reduces a marked record as any other, so a marked record is one
  the caller leaves out of the list. A refused record presented again is reduced, and refused,
  again.
- **`context.refusals` holds the refusals of the call alone**, in order, so a reducer may read them
  only to refuse (a gate an earlier refusal closes): a step that applies, deletes or has no effect
  is the same whatever they hold.
- **The fold keeps no reference to the entity it returns**, and that entity shares with the base
  whatever `initial` and `reduce` left shared. It is the base itself, or a part of it, where
  `initial` returned that and no record replaced it (the first example's store); where `initial`
  copies, it is the draft (the last example's). So a caller changes only what its reducer copied.

A record that targets several entities is folded once for each, by the call that folds that
entity, and each of those folds stands alone: refused on one entity, the record still applies to
the others until the caller leaves it out or removes it. A gatekeeper whose record must take effect
on all of its entities or none, where only one of them can refuse it, folds that one first and leaves
what that fold refused out of the lists it folds next. That fold decides only the records it
reaches: where it stopped at an `unsupported` record before a shared one, the shared one is in
neither `refused` nor the entity, and the caller reports the conflict rather than serve the other
folds. Where more than one can, no order of folds decides it: fold an entity that holds them all,
or check every target before the record is folded.

A reducer on a draft:

- **What `initial` returns is the fold's.** `reduce` is given it and may change it in place. Where
  `reduce` writes its entity, `initial` returns a value of its own, copied as deep as `reduce`
  writes, and never `base` or a part of it: the caller keeps `base` and may fold it again. Where
  `reduce` never writes its entity, `initial` may return `base` itself or a part of it.
- **A value given as `applied` is the fold's too**: the draft itself, changed in place, or another
  value, which is the draft from then on. Where a later step may change it in place, a record that
  creates the entity builds it, and does not hand over an object the record or the caller keeps.
- **`refused`, `known-no-effect` and `unsupported` leave the draft exactly as it was given.** A
  reducer that works in place decides before it writes, or puts back what it wrote before it
  answers.
- **`deleted` ends the draft.** The next record is given `undefined`, and one that creates the
  entity again starts another draft, which holds nothing of the one deleted.
- **The fold checks none of it and copies nothing.** Whoever writes the reducer keeps these rules.
- **The same step every time.** `reduce` gives the same step for the same record, context and
  entity, however often it is called (every read folds again, and a cursor folds a row each time it
  serves it), and leaves `record`, `context.base` and `context.refusals` as they were.
- **Beyond the draft, only what is safe to repeat.** A reducer may count its work, and may keep a
  result under the content it was computed from, where a repeated call finds it or writes it again
  the same. No step may rest on anything else it left behind.

Sharp edges:

- **The store runs no callback but `initial` and the reducer, and writes nothing.** `unsupported`
  stops the fold and the result names the record; `refused` goes on past it, and the gatekeeper
  acts on the result's `refused` after the fold.
- **Transactions.** `fold` is synchronous, so it belongs inside `transactionSync` with the journal
  change it goes with. Nothing outside storage keeps a fold, so a rollback leaves nothing to undo.
- **A store whose reducer reads what only one call knows** (who is asking) is made for that call.
  Any other is made once, for a module or a Durable Object.
- **A base the gatekeeper keeps between reads is provider data.** A read served from it authorizes
  as any cached read does ([Observations](#observations)).

### Branches: one view per session

Each chat has its own branch of pending actions, and a session sees only its own view's
(`BranchView` in `workshop-shared/src/gatekeeper.ts`; the design is
[`plans/forking-reality.md`](../../plans/forking-reality.md)). The kit carries all of it: an author
never reads a `BranchView`, filters by branch, or handles a submission still waiting for its reply.
A gatekeeper adopts branches as a whole, by doing these things together:

```ts
// The facet: delegations. Pass `branch` straight through, without looking inside it.
async startSession(queue: RpcStub<ApprovalQueue>, branch?: BranchView) {
  const kept = queue.dup();
  return new TaskSession(kept, await this.#actions.session(kept, branch), /* … */);
}
applyActions(branch: BranchView, actions: number[], cache: RpcStub<GitCache>) {
  return this.#actions.applyList(branch, actions, { gitCache: cache, generation });
}
stageActions(branch: BranchView, actions: number[]) {
  return this.#actions.stageList(branch, actions);
}
rejectAction(id: number) {
  return this.#actions.rejectAction(id);
}

// The session: submit, and overlay what is pending, through the handle.
await this.actions.submit("createTask", task, { fence: read });
const tasks = replaySimulation(await api.listTasks(), this.actions.pending(), applyPending);
```

- **Implementing `applyActions()` is the declaration.** The Workshop then treats every action the
  gatekeeper submits as being on its queue's branch, so every submission goes through a session
  handle, hook firings included (`startHook()` returns the view beside the queue). Drop
  `applyAction()` in the same release.
- **Reads overlay `handle.pending()` on every read path**, afresh each time: staging changes under
  every chat. It returns, in replay order, the actions submitted before the gatekeeper adopted
  branches (which every session still sees), then staged actions, then the branch's own. That is
  not ID order, so pass `keepOrder: true` to `createSimulationView`.
- **Never cache simulated state across branches.** Cache what the provider said and overlay on every
  read; a cache with pending actions folded in is wrong for every other branch unless keyed by
  branch.
- **`session()` may wait.** After a restart, the first session asks the Workshop about each
  submission the previous activation never saw answered (`holdsAction()`), keeping those it holds
  and deleting the rest through the `reject` hook, and no session reads or submits until the answer
  is in. With none, it resolves at once.
- **`applyList()` applies the Workshop's list in order** through each record's own handler, stops at
  the first failure, and reports it retryable unless the record failed terminally, with
  `outcomeUnknown` for an unknown outcome, which the Workshop then leaves for a user. Once it has
  applied something it returns after about 30 seconds, and the Workshop calls again with the rest.
  An optional `batch` hook on the set takes runs of consecutive actions of the kinds it names in one
  provider call, all or nothing; a batch that throws anything but `ActionOutcomeUnknownError` is
  applied again one action at a time.
- **`stageList()` moves a branch's actions to staging** when the Workshop says they are staged
  (`Gatekeeper.stageActions()`): a user accepted them on a resource not created yet, which nothing
  can apply to until it is saved. It rewrites the records' stored view, so every session sees them
  as staged actions and a later `applyList()` takes them as such; a repeated call changes nothing.
  A gatekeeper that offers creation must delegate it, or accepted changes stay private to the chat.
- **`rejectAction()` reports what a denial did**: the pending and failed actions that needed a
  reference only the denied one provided are rejected with it, and `restart` asks for a restart when
  a session was shown the action and something was built on it. `reject()` keeps its old behavior
  for gatekeepers that have not adopted branches.
- **Dependencies follow visibility.** `dependsOn` may name a reference only a visible pending action
  provides: a staged action cannot build on a chat's, and a reference minted on one branch resolves
  on another only once it is bound.
- **Capacity is per branch** for submissions through a handle; one with no view still counts against
  every unresolved action.
- **Outside a session**, use `journal.pendingBefore(id)` for an apply-time guard over "the changes
  queued before it" and `journal.pendingAfter(id)` for what was built on an action.
  `listPendingAcrossBranches()` and `listUndecidedAcrossBranches()` read every branch and are for
  housekeeping such as pruning stored files; `listPending()` and `listUndecided()` are their
  deprecated names.

Records submitted before the switch carry no view and stay valid: every view simulates them first,
and they apply when a list names them.

Test the switch with the branch harness from `./testing` (Workers only): `branchHarnessCases()`
drives the facet through branch isolation, a refused submission, one awaiting its reply, and an
apply that outruns the reply, given a callback that submits a marker and one that reads it back.
Given `stageActions`, or `offersCreation: true` for a gatekeeper that offers creation, which then
fails without it, it also checks that staged actions are seen by every view.

## Observations

Every method that returns information to its caller must await `authorizeObservation()` before
returning it: fetch, authorize, return. That includes provider data (anything that came from the
provider's API, fetched now or cached earlier), values derived from it, and simulated state.
Report all access dependencies as explicit `subresources`, and keep observer authorization in
`verifyObserverAccess()`. [Simulated reads](#simulation-and-subresources) report the same IDs.
Do not build observer rosters, observed-set logs, `excludeObservers`, or legacy trackers for new code.

The shared `ObservationDescription.subresources` property is still optional for compatibility.
Require it locally with a typed helper:

```ts
import type { ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import { escapeObservationValue } from "@gadgets/gatekeeper-kit/observers";
import { formatSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";

type ExplicitObservation = ObservationDescription & { subresources: string[] };

// Session helper; this session owns its approval-queue stub.
async #authorizeObservation(description: ExplicitObservation): Promise<void> {
  await this.#queue.authorizeObservation(description);
}

async getPage(id: string) {
  const page = await this.#api.page(id);
  const title = escapeObservationValue(page.title);
  await this.#authorizeObservation({
    title: `Page: ${title}`,
    description: `Read page **${title}**.`,
    subresources: [
      formatSubresourceId({ fragments: [{ name: "workspace", id: page.workspaceId }] }),
      formatSubresourceId({ fragments: [{ name: "page", id: page.id }] }),
    ],
  });
  return project(page);
}
```

Here the workspace ID requires current workspace membership, and the page ID requires permission to
read that page's disclosed content. The verifier must check both; a binding or connection does not
implicitly establish either. Report any additional role, tenant, or parent-resource dependencies
the returned data requires, using real resource IDs whose verifier semantics enforce those requirements.

Run every provider-controlled string through `escapeObservationValue()` first. It collapses
newlines and escapes Markdown controls, so a title cannot forge structure in the observation text.
Nothing automatically intercepts a session's return value: skipping authorization leaks unaudited
data. Cached reads, nested resource capabilities, cursor pages, and hook deliveries have the same
obligation. Hooks authorize through the fresh queue from `startHook()` before invoking the callback;
derive requirements from current binding state, not fields absent from older persistent hook props.

### Simulation and subresources

Simulation doesn't change what a read reports:

- A simulated read reports every real resource its data came from, in the provider's current
  (unapplied) state, plus every container the simulated view places it in. A pending move from P
  to Q reports both until it applies.
- Content the gatekeeper itself fetched for an action (previous values or a server-side copy source)
  keeps its source's IDs when stored in pending-action state and replayed.
- Pending permission changes (sharing, visibility, membership) never relax what a read reports.
  `verifyObserverAccess()` checks live provider state only, never simulated state.
- Caller-supplied content and generated provisional IDs add no source IDs by themselves. The kernel
  does not propagate source requirements with text an agent quotes into an action argument. A read
  returning only such content still authorizes, reporting `[]` plus any container or account
  requirement.
- Do not invent IDs for pending actions or simulated resources.

While a Workshop `createExternalResource` creation is pending, the kernel records nothing its
simulated reads report (`docs/observers.md` §10), so that resource must hold no provider data.

Keep pending-action and cached state in the connection's facet storage, never in the account
Durable Object or anywhere else shared across connections: requirements are recorded per
connection. Within one connection, every chat and gadget reads that shared state. Authorize each
read through the reading session's own approval queue, never one captured when an action was
submitted or stored on the facet: that queue attributes the read to its chat or gadget. Never assume
the reader already received what it replays. Re-reporting adds no admission work, since admission
reads distinct requirement keys, though each read still checks its own audience.

Content one chat writes into a pending action reaches every other chat and gadget on the connection
before anyone approves it, with no requirement, and stays disclosed if the action is rejected,
unless the gatekeeper has adopted branches ([Branches](#branches-one-view-per-session)): then only
a staged action, or one submitted before the switch, reaches every session. A
chat's audience is its "build" collaborators while a gadget's includes "use" collaborators, so text
a chat quotes from a resource checked only against "build" collaborators can reach "use"
collaborators this way. The kernel accepts this as indirect disclosure (`docs/observers.md` §10):
approval gates what reaches the provider, not what other contexts in the workspace see.

### New-gatekeeper observer contract

New gatekeepers follow these rules, although the current interface and its JSDoc still describe the
legacy observer methods:

- Every read that returns information to its caller explicitly reports all its dependencies, even
  ones an earlier read already reported, simulated reads included. Workshop records requirements
  per chat or gadget, not per binding.
- `[]` adds **no requirement**; requirements already recorded stay in force. It never means a
  binding/admission baseline was already checked. Report membership requirements explicitly; when
  any account on a deployment-fixed service instance may read everything returned, use
  [`GLOBAL_SUBRESOURCE_ID`](#connection-only-access-global), not `[]`.
- Private-only reads report the actual mailbox, account, document, or other resource ID;
  `verifyObserverAccess()` denies observers who may not read it. Neither `[]` nor a synthetic
  `private` policy marker expresses that requirement.
- Implement `getHistoricalSubresources(): Promise<string[]>` returning `[]`, read-only and with no
  tracker. It is required even though the current interface does not declare it, so type-checking
  will not catch its absence.
- Implement `addObserver(id, verifier)` and `removeObserver(id)`, which the current interface
  requires, as compatibility-only no-ops. Keep `getVerifier()` so Workshop can obtain each
  observer's provider-side verifier.

Use `observerAccessVerifier` without creating a tracker:

```ts
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";

#verify = observerAccessVerifier<MyVerifierApi>({
  hasCollectionAccess: (verifier, ids) => verifier.canAccess(ids),
});

async verifyObserverAccess(
  observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
  subresources: string[],
) {
  return this.#verify(observers, subresources);
}

async getHistoricalSubresources(): Promise<string[]> { return []; }
async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {}
async removeObserver(_id: string): Promise<void> {}
```

`hasCollectionAccess` is the helper's existing option name; its IDs are subresource requirements,
not a tracked collection set. The provider's `canAccess` must validate IDs, reject unknown kinds,
and check every requirement with the observer's own account, including membership and private-only
restrictions. Throw when access is indeterminate (expired credentials or a provider outage).
The helper stores no verifier or observer-ID verdict: each call uses the supplied verifier,
since an observer may reconnect with another account.

Size the oracle for up to **10,000 subresource IDs per verifier call**, not the legacy tracker's
`maxTrackedCollections`. Split IDs to fit the provider's per-request caps while staying within the
Worker's subrequest limit. A shared tracker oracle must also handle all persisted history: lowering
`maxTrackedCollections` does not shrink previously recorded sets.

An existing `ObservationGate` converts a read with
`gate.authorize(description, { kind: "subresources", ids })`. This scope only reports the IDs:
it prepares no legacy state, exclusions, or fences. New code needs no gate: its constructor demands
one of the legacy strategies below, and the typed helper above does the same job.

### Choosing reporting and verification strategies

There is one new-authoring protocol, but several **strategies for choosing requirements and checks**.
Keep the [`write-gatekeeper` skill's](../../.agents/skills/write-gatekeeper/SKILL.md#choosing-a-strategy-per-resource-type--binding)
A–D framing; choose per disclosure, not once for an entire provider or even a session. These letters
are not the legacy admission strategies of the same letters in
[`docs/observers.md` §9.1](../../docs/observers.md#91-strategies) (where C is data-set tracking and D
is a no-op), which existing code comments may still cite.

| Strategy | Report | Verify |
| --- | --- | --- |
| **A — Private-only / account identity** | The actual mailbox/account or other private resource. | Deny collaborators, or require the same provider identity if that is the intended policy. |
| **B — One access-controlled unit** | The resource whose information is actually disclosed. For empty answers, apply the disclosure-based guidance below. | Access sufficient for all disclosed fields, not merely existence or public metadata. |
| **C — Multiple access-controlled units** | Every independently required resource: returned items, query sources, and required containers or memberships. | All requirements, not any one of them; a parent ID does not imply child access. |
| **D — Unrestricted disclosure** | `[]`. | No provider-side access requirement applies to this answer. |

Keep **grant scope**, **disclosure dependencies**, and **oracle strength** separate. Labels, search
filters, and table/folder bindings limit what a caller may request; they do not necessarily define
sharing ACLs. A narrow binding can report a coarser resource when its oracle genuinely covers the
disclosure. A broad binding can mix private discovery (A), shareable resource reads (B/C), and local
configuration echoes or source-free computations (D). Observer verification does not replace the
session's own scope enforcement.

Design these variants explicitly:

- **Different information classes on one object.** Metadata, content, private fields, and availability
  can have different audiences. Use real resource kinds with distinct verifier semantics where
  necessary, rather than collapsing everything to "can open object" or adding synthetic policy IDs.
- **Account-wide discovery versus item access.** Knowing each returned item is readable need not
  authorize the owner's personal list, membership, or caller-specific metadata. Report an account
  requirement too when those are private. Distinguish the operator's configurator API from data
  returned to a Gadget session; a picker method is not automatically a session observation pattern.
- **Derived results.** Report access requirements for information actually disclosed, including
  counts, aggregates, and metadata, not just objects named in output rows. Preserve those
  requirements on cache hits. A source-free result is D only if it has no other restricted input
  or context.
- **Hierarchy and compound requirements.** A folder/list may control enumeration while individual
  children have independent ACLs. Report both where needed. Coarsen to one parent only with a
  provider guarantee that the observer can see everything disclosed; neither URL nesting nor
  common ownership proves that.
- **Empty and failed results.** There is no blanket requirement to retain every consulted source
  for an empty result. Choose requirements from information actually disclosed, including errors
  and auxiliary metadata. An empty or failed lookup that discloses no protected information need
  not report that item.
- **Stable identity.** Resolve or reject `me`, `primary`, personal `root`, mutable names, and similar
  account-relative selectors before reporting them. Canonical escaping is not identity resolution.
  Re-check the same real resource with the observer's account; never resolve an owner's alias to
  the observer's unrelated resource.

Choose the access oracle to match the information class. Metadata access does not establish content,
table-row, or private-field visibility, and a mutation role is not inherently the right read check.
An account-identity comparison can implement a private policy; it is not a delegated-resource ACL
probe. If no adequate oracle exists, choose A, not D. See the worked patterns below for real examples
and limits of the existing implementations.

### Connection-only access (`global`)

Use `GLOBAL_SUBRESOURCE_ID` only when the deployed Worker's configuration fixes the one service
instance every account of this vendor connects to, and any account connected to it may read
everything disclosed. This is strategy B, not unrestricted D (`[]`). Per-resource ACLs, role or scope
differences that change read visibility, and private account data in the answer disqualify it.

`"global"` names no instance; the deployment supplies its meaning. When accounts choose their
instance (a self-hosted URL, a cloud or site ID, an Access team domain, a directory tenant), report
a structured instance ID instead, such as `instance/<stable instance id>`, and have the oracle
compare it with the observer's own instance. The [tenant identity](#subresource-ids-name-resources)
rules apply: repointing a deployment that has recorded `"global"` requires an explicit migration.

For example, a catalog whose origin is fixed in the Worker's `env`, behind one Access policy that
grants instance-wide read access, can offer project/item bindings without separate sharing ACLs.
Each read reports the same requirement:

```ts
import { GLOBAL_SUBRESOURCE_ID } from "@gadgets/gatekeeper-kit/subresource-ids";

await queue.authorizeObservation({
  title: "Read project catalog",
  description: "List projects from the connected catalog.",
  subresources: [GLOBAL_SUBRESOURCE_ID],
});
```

Report it on every read that returns information, including empty results, cache hits, cursor
pages, simulated reads, and hooks. Bindings still enforce their project/item scope; observer access
does not expand the caller's grant.

The observer's verifier delegates to its own account. Check a fixed, deployment-defined catalog-read
entitlement, not whether the observer's grant matches the owner's. That entitlement must cover every
read reporting `global`; if different reads need different entitlements, use distinct resource kinds
instead. Because every account here connects to the `env`-fixed origin, the account's oracle checks
its own grant, using `getCredentials()` from the
[credential sequence](#2-expose-the-account-rpc-methods):

```ts
async checkSubresourceAccess(ids: string[]): Promise<boolean[]> {
  if (ids.some(id => id !== GLOBAL_SUBRESOURCE_ID)) {
    throw new Error("Unknown subresource ID.");
  }
  // Throws when the grant is expired, dead on refresh, or disconnected.
  const { creds } = await this.getCredentials();
  // Check the fixed catalog-read entitlement, independently of the owner's role or scopes.
  return ids.map(() => grantCoversCatalogReads(creds));
}
```

`getCredentials()` refreshes only when the access token expires, so this oracle notices an
observer's removal from the instance no sooner than that: within one token lifetime if refresh
re-evaluates access, and never for a credential that does not expire. If that window is too long,
add one identity call with the observer's credentials, not a probe per object. Credential failures
must throw. Document the window you accept.

Compare the sentinel directly before `parseSubresourceId()`, which rejects it. The kernel treats
it as an ordinary requirement, not a wildcard or automatic grant. It cannot replace independent
membership or resource checks. Existing gatekeepers must still follow the
[historical-enforcement migration rules](#existing-code-migration-only-preserve-historical-enforcement).

### Worked patterns from the Google migrations

These examples were audited against the merged migration PRs, including their implementations and
review discussions. They highlight design lessons; the per-binding decision table in
[`docs/observers.md` §9.2](../../docs/observers.md#92-decision-table) is authoritative for each
binding's current IDs and checks. IDs below are schematic: use `formatSubresourceId()` to escape
provider IDs, not string interpolation.

| Resource / disclosure | Strategy and requirements | Observer oracle / important boundary |
| --- | --- | --- |
| **Calendar metadata and events** ([#980](https://github.com/cloudflare/cloudflare-os/pull/980), `GoogleCalendarSessionImpl`) | B: metadata reports `calendar/events/<calendarId>`, as every events listing shows readers the same name, description and time zone. Event reads report `calendar/events/<calendarId>` (a private event's time, as shown to a role without private access; such a busy block isn't checked again) plus `calendar/events/<calendarId>/event/<eventId>` for each event Google shows every reader (not private/confidential, guest list not hidden, not added by Gmail), untitled ones included; any other detail shown reports `calendar/calendar/<calendarId>`, and a Gmail-added event's details `calendar/owner/<calendarId>` (Google's "Only me" default hides them even from editors, and the API doesn't expose it). Pending actions' drafts and patches are caller input and add nothing; Google's events keep their requirements, moved out of the window or not. A listing whose IDs exceed the observation's 500,000 code units is refused, not coarsened, which would keep readers out. A calendar role alone is no oracle for an event's details, which Google hides again once the event is made private. | Per observer: `owner`/`writer` for `calendar`, `reader` or better for `events`, from their calendar list or, for a calendar not on it, its events listing; `owner` admits nobody, as a primary calendar's ID is an address Google can reassign once its account is deleted, so it can't stand for the original account. **Known limitation:** `calendar` and `events` still follow that address, since nothing more stable names a colleague's calendar (CalendarList repeats the ID, `dataOwner` is an address, ACL IDs name rules), so a reassigned address admits the new calendar's readers or writers to the old one's history. Per event, once for everyone, and skipped when every observer passes with each event counted as `calendar` or fails with each counted as `events`, when the same check already requires `calendar` or `owner` for its calendar, or once another event on that calendar isn't shared: the connected account must still see it shared with readers (not private/confidential, guest list not hidden; a cancelled one, and a cancelled occurrence's series, judged the same; a 404 passes as purged only while the account holds `writer`/`owner`, since it also means a calendar it lost or a private free event hidden from its role), else the observer needs `calendar`. `describe()` names the calendar unreported, so `addObserver()` asks live for a reader's role on the bound calendar (on bindings without `reportsSubresources`, a writer's from their calendar list alone, the legacy check unchanged). Google's Birthdays calendar (`…#contacts@group.v.calendar.google.com`) admits nobody: every account has that ID, filled with its own contacts. |
| **Calendar availability** (same PR) | A separate information class: `calendar/freeBusy/<calendarId>` for each successful result, even one with no busy blocks. `allVisible` can span foreign calendars (C) without granting their event details. | Query free/busy with the observer's credentials, not the event-detail role. Failed per-calendar lookups contribute no successful availability requirement; assess their error information separately. Account-relative `primary` is refused. |
| **BigQuery project/dataset/table grants** ([#983](https://github.com/cloudflare/cloudflare-os/pull/983), `BigQuerySessionImpl`) | C: `bigquery/project/<projectId>/dataset/<datasetId>` for every dataset in provider dry-run `referencedTables`, deduplicated across joins. The same dataset unit is used under narrower table grants; table listings keep it even when empty. | Scope validation and read-only SQL checks are separate from observer access. **Existing limitation:** `datasets.get` proves metadata access, not table-row or row/column-policy equivalence. Copy dependency derivation, not this probe as proof of query-result access. |
| **Gmail mailbox, label, or search grants** ([#984](https://github.com/cloudflare/cloudflare-os/pull/984), `gmail.ts`) | A: every read, cursor page, nested message/attachment capability, and hook reports `gmail/user/<Google-sub>`. A label or search narrows authority, not the mailbox's sharing ACL. | Compare the observer's stable provider subject to the mailbox owner. This is a private-identity policy, not delegated-mailbox ACL verification or a probe of current Gmail content scopes. |
| **Chat account versus conversation/thread** ([#985](https://github.com/cloudflare/cloudflare-os/pull/985), `chat.ts`) | Account binding: A, `chat/user/<Google-sub>` on **all** reads, including discovery, nested capabilities, and hooks. Conversation/thread content: B, `chat/space/<spaceId>`, including empty pages. Member reads instead use `chat/spaceMembers/<spaceId>`. | Identity for account reads; `getSpace` for space visibility; `listMembers` for the independently protected member list. Space-level reporting relies on filtering out app-private messages with narrower audiences. |
| **Direct Docs / Sheets / Slides** ([#986](https://github.com/cloudflare/cloudflare-os/pull/986), `google.ts`, `sheets.ts`, `slides.ts`; IDs from `file-subresources.ts`) | B: `docs/document/<id>`, `sheets/spreadsheet/<id>`, or `slides/presentation/<id>`. Tabs, ranges, slides, notes, thumbnails, and cached or simulated reads report the whole file. | Open the corresponding native file with the observer's credentials. Read visibility, not edit permission, is the intended check. Do not invent range/tab ACLs when the provider shares the whole file. |
| **Drive account discovery and exact file** (same PR, `drive-session.ts`) | Account list/search: C, `drive/file/<id>` per returned metadata row, including folder rows. Exact-file reads/listings: B, the bound file ID even if a trashed item is omitted. | File visibility uses the observer's Drive grant and a batched `files.get` metadata lookup. This implementation deliberately treats an empty account-wide list/search as `[]`; that is a disclosure policy, not a general rule for absence. |
| **Drive positioned folder / descendant native reads** (same PR) | C: current `drive/folder/<id>` plus each returned child `drive/file/<id>`; opening a child folder reports both folder IDs. Searching selected child folders retains all searched folder IDs even with no hits. Folder-derived native reads carry folder + file + native-product requirements on every read. | Folder enumeration requires a live Drive folder with `capabilities.canListChildren`, not merely metadata visibility. The caller's live ancestry checks separately prevent moves, shortcuts, or foreign IDs from escaping the grant. A selected shared-drive root is a concrete folder, not a new shared-drive observer kind. |

Several details prevent overly broad recipes:

- **The origin binding matters.** Whole-account Chat replaces child-space requirements with the
  owner requirement, so opening a child capability does not turn a private account binding into a
  shareable conversation grant. Drive account/file native reads first authorize Drive metadata, then
  report the native file on content reads; folder-derived reads retain the additional folder/file
  guard requirements. Preserve the originating authorizer and scope in child capabilities.
- **Derived versus source-free answers.** BigQuery queries keep all referenced datasets for zero-row
  or cached results. A project-ID echo and an accepted tableless query report `[]`; a narrow
  dataset/table binding rejects tableless SQL when it cannot prove scope. Empty project-level dataset
  discovery also currently reports `[]`, unlike an empty table list within a dataset. Explain the
  policy before copying any of those empty cases.
  A Docs/Sheets/Slides resource not created yet, built only from caller-written content, also
  reports `[]`. Simulation over an existing file still reports that file; see
  [simulation and subresources](#simulation-and-subresources).
- **Private versus shareable discovery.** Chat account discovery is private even when its returned
  spaces have individual ACLs; Drive discovery reports each returned file instead.
  Inspect the entire response, including personal read state and membership, rather than deciding
  that every list is private or that every list is covered by returned-item IDs.
- **Permission strength still needs review.** A metadata oracle does not prove content access.
  Drive's `drive/file/<id>` establishes metadata visibility, not download permission, so reads
  that return a file's bytes or PDF text report `drive/content/<id>` instead, which an observer
  passes only if their own account may download the file; PDF text read before that unit existed
  keeps the metadata-only check. BigQuery's metadata-only probe still has the analogous
  table-data limitation
  ([review discussion](https://github.com/cloudflare/cloudflare-os/pull/983#issuecomment-6619477652)).
  Do not treat a metadata oracle as a permission-complete content-access template.
- **Authorization machinery is reusable; migration quirks are not.** Calendar uses a typed read
  helper, Gmail decorates a shared queue with its mailbox requirement, and the Chat account queue
  enforces its account policy across child reads and hooks. Reuse those ways to avoid omissions.
  Do not copy Drive's one-time `directParentId` parent check when a cursor is created (`#assertParent`)
  as a substitute for complete dependencies on each page, or eagerly seed requirements merely because
  a binding exists.

The Google migrations retain legacy admission/history checks but do **not** implement the
required `getHistoricalSubresources()` export. They illustrate reporting and oracle design, not a
complete history migration or permission to use empty history in an existing gatekeeper. Follow the
new-authoring contract or the existing-code migration rules below, as appropriate.

### Existing-code migration only: preserve historical enforcement

Do not apply the new-gatekeeper empty-history/no-op admission recipe to an existing binding.
Preserve old binding-wide checks, private restrictions, observed sets, stored verifiers, and
admission enforcement until every affected read is converted **and a shipped kernel importer has
committed all actual historical access requirements to the observer ledger**. Export those real
requirements through `getHistoricalSubresources(): Promise<string[]>` as a complete, conservative
array. The current kernel does not
call this export; the importer is still deferred in
[`plans/kernel-observer-tracking.md`](../../plans/kernel-observer-tracking.md#deferred). Implementing
a complete exporter alone does not protect past disclosures or justify retiring legacy checks.

The exporter must return a valid subresource array for every supported legacy state. Missing granular
history is not an intentional error path: return broader real resource IDs whose verifier checks
preserve all historical access restrictions. A parent/container ID works only if its check covers
every possible historical child disclosure; otherwise fall back to an account-private resource whose
verifier denies collaborators. If no existing resource kind safely expresses that fallback, define
one and its verifier as part of the migration. Keep the export deduplicated, read-only, and repeatable;
never truncate history. Return `[]` only when no historical access requirement applies, not because
history is unknown. Unexpected storage or runtime failures must propagate rather than be converted
to an empty or incomplete export.

Legacy `privateObservers`, `aclObservers`, `trackedCollectionObservers`, and `openObservers`, and
the `baseline`, `collections`, and `withholdFromObservers` scopes, exist for maintaining and
migrating existing code, **not as alternate strategies for a new gatekeeper**. A converted read uses
`subresources` with all requirements, including any baseline previously enforced at admission.
Unconverted paths must retain their legacy protections.

Useful legacy operational constraints:

- `verifyBaseline` and `aclObservers.hasAccess` run at admission, not on every read. A legacy
  `baseline` scope does not recheck provider revocation. Never translate it into `subresources: []`
  when the read actually depends on membership or another ACL.
- Only `trackedCollectionObservers` supports per-read collection ACL checks. `collections` is refused
  with `aclObservers` or `openObservers`; `privateObservers` accepts it because it admits nobody.
  An empty `collections` list is refused. Do not weaken a read to `baseline` to evade these checks.
- Persisted verifier stubs require `allow_irrevocable_stub_storage`; without it, a legacy tracker's
  first `addObserver()` fails with `DataCloneError`. Preserve existing keys and verifier lifetimes
  while historical enforcement still needs them; do not introduce that storage for new gatekeepers.
- An existing gate owns its duplicated authorizer stub and must be disposed. A session holding an
  action queue and a gate over `queue.dup()` releases both; a gate lease owns an independent dup.

### A cursor authorizes everything it hands out

A provider-backed cursor returns provider data from `next()`, so it carries the same obligation. The
session cannot discharge it up front: the pages do not exist yet, and one `next()` may be served
from the buffer with no provider fetch at all. Pass `authorizePage`, which the cursor calls with the
exact page it is about to return:

```ts
// The walk owns a duplicate so it can outlive the session's approval-queue stub.
const walk = this.#queue.dup();
const authorizePage = (description: ExplicitObservation) => walk.authorizeObservation(description);
const workspaceResource = formatSubresourceId({
  fragments: [{ name: "workspace", id: this.#workspaceId }],
});
return new TokenCursor<Project>({
  pageSize: 50,
  dispose: () => walk[Symbol.dispose](),
  fetchPage: (token, perPage) => this.#api.listProjects({ cursor: token, limit: perPage }),
  authorizePage: (projects, { terminal }) => authorizePage({
    title: "Projects",
    description: projects.length > 0
      ? `Read ${projects.length} projects.`
      : terminal
        ? "Listed the projects; there were none."
        : "Scanned a window of projects; none were visible.",
    subresources: [
      workspaceResource,
      ...projects.map(project => formatSubresourceId({
        fragments: [{ name: "project", id: project.id }],
      })),
    ],
  }),
});
```

`dup()` needs a real `RpcStub`: the overseer hands one over, but a stub reached through a service
binding cannot be duplicated, since `dup` is reserved over RPC.

This listing requires workspace membership even to learn that there are no projects, so every
page retains the workspace resource. The oracle checks membership for that ID and each project's
read ACL. If a tenant or restricted parent controls absence or listing visibility, report that
resource too, including on empty pages. Use `[]` only if the answer has no observer-access
restriction at all. The same requirements accompany cached and buffered pages, not only fresh fetches.

Every page is authorized, including an empty one from a spent fetch window. So is the end of a walk
that disclosed nothing: `searchUsers(email) → no matches` answers a question about provider data,
and letting that reach the gadget unaudited turns the cursor into an existence oracle. A walk that
already returned a page does not re-authorize its `null`, and exhaustion is authorized at most once.

`terminal` changes the empty-page description, not whether access dependencies are reported.
Every outgoing page names all requirements for that disclosure, even if earlier pages named them.
Do not drop a membership or parent-resource requirement just because `projects.length === 0`.

A refusal holds the outgoing page, so the retry re-offers its rows with no further provider
fetch. A page the provider capped short takes in none of its later rows before the retry, since
they would hand the approver more than what they refused. An empty page from a spent window is
the exception — nothing was disclosed, so the retry opens a fresh window rather than pinning the
walk on a failure that may have been transient. A refused zero-result answer is likewise re-offered.
`ArrayCursor` takes no callback: the session that assembled its items authorized them as one read.

That hold is also why a walk pinned to a connection must re-check its authority in
`authorizePage`, not only in `fetchPage`. The retry never re-enters the fetch, so a reconnect
landing between the refusal and the retry would otherwise disclose the previous connection's rows
under the new one. Compare against a read taken now — a value captured earlier names the
connection the walk opened under, not the current one:

```ts
const opened = await this.#creds.read();
return new TokenCursor<Project>({
  authorizePage: async (projects, { terminal }) => {
    if ((await this.#creds.read()).generation !== opened.generation) {
      throw new Error("This walk was started under a connection that has since been replaced.");
    }
    await authorizePage({ /* the explicit-subresource description above */ });
  },
  // …
});
```

### Merge simulated rows with `inject`, and change provider rows with `overlay`

Rows the gatekeeper's own simulation adds to a listing — a branch a queued push will create, a
commit queued for push — go in `inject: { items, compare, revalidate?, identity? }` rather than a
wrapper cursor, so they share the walk's serialization, fetch bound and refusal hold. Each injected
row is served before the first provider row `compare` places it at-or-before, and the rest after
the last page. They are not provider rows: they never reach `authorizePage`'s `items`, and a page
made only of them is not authorized. Set `authorize` when they do carry provider data, such as a
row re-read because a pending change moves it into the listing: each then reaches `authorizePage`
with its page's provider rows, and a page made only of them is authorized like any other. Their
position still says a little — an injected row served first means no fetched provider row sorts
ahead of it — so a listing whose order is itself sensitive authorizes its observation up front.
`revalidate` re-reads a row when it is served (`null` drops it), since a page may be drained long
after the cursor was built. `identity` drops a later row of either source whose identity was
already served, such as the provider's copy of a create that landed mid-walk; an injected row's
identity is re-read at each check, so a temporary id that became the provider's still matches.

The cursor's own `overlay` does for provider rows what `revalidate` does for injected ones. They
sit in the buffer as fetched until served, so apply the simulation's changes to them there rather
than in the fetch callback, and a change staged or discarded mid-walk shows in rows served later.
It returns the rows to serve in a row's place, so it can drop a row or split it, as a pending
override splits the on-call shift it covers. A row's pieces share a page, which can leave one
short or, for a row that splits into more than `pageSize`, long.
Both run synchronously, so state they read that needs a provider call or storage, such as whether a
row's container is still within the binding, is re-read in `refresh`, which every `next()`
awaits before building its page; refreshing it in the fetch callback would leave buffered rows
judged by whatever the last fetch saw.

A refused page's retry re-reads its rows, so `overlay` may make more or fewer of them, and offers
no provider row the refusal did not cover; one a dropped injected row had hidden, one `overlay`
had dropped, or one the page no longer has room for leads the next page instead, with the rows
after it.

#### A listing over a simulation store

A listing marks nothing, and its rows are the preview described under
[Replaying pending actions](#replaying-pending-actions); the races below are examples of how far
that preview can be from the provider and the journal.

Where the rows of a listing are entities pending actions create, change or delete, `simulatedList`
(`./simulation-store`) makes the three values from a simulation store: `overlay` folds a provider
row's pending records into it and serves none for a row a record deleted; `inject` carries the
stand-in of each pending create, folded from nothing, with a `revalidate` that drops one whose
create is no longer pending; `refresh` reads the pending creates again and folds their stand-ins
again. A listing of incidents, where `me` is who is asking, `ids` a `ProvisionalIds` and `journal`
the gatekeeper's pending store:

```ts
// Built with the listing: the reducer assigns an acknowledged incident to whoever is asking.
const store = createSimulationStore<string, Incident, Incident, Queued>({
  initial: row => row,
  reduce: (incident, { action }) => step(incident, action, me),
});
// A pending create targets its temporary id until the provider's id takes its place.
const targets = (action: IncidentAction): string[] => action.kind === "createIncident"
  ? ids.isResolved(action.ref) ? [] : [action.ref]
  : [ids.resolve(action.incident.id)];
let pending = journal.listPending();
const list = simulatedList({
  store,
  // Built on the call, so a record on a temporary id follows the id once it is bound.
  view: () => createSimulationView(pending, targets),
  id: row => row.id,
  compare: newestFirst,
  keeps: row => matchesFilter(row, filter),
  // The journal as it is now, not as at the last refresh: a create rejected or applied before
  // its stand-in is admitted to a page drops it.
  created: () => journal.listPending().flatMap(({ action }) =>
    action.kind === "createIncident" && !ids.isResolved(action.ref) ? [action.ref] : []),
});
return new OffsetCursor<Incident>({
  pageSize,
  fetchPage: (offset, limit) => api.listIncidents(filter, offset, limit),
  authorizePage,
  overlay: list.overlay,
  inject: { ...list.inject, authorize: true, identity: row => ids.resolve(row.id) },
  refresh: async () => {
    pending = journal.listPending();
    list.refresh();
  },
});
```

The reducer creates the stand-in: given no entity and the create's record, it returns the row the
listing shows until the provider has one, as `applied`. A record that deletes a row returns
`deleted`. A refused record leaves the row as it was, and the hooks mark nothing. A fold that stops
at `unsupported` would show the row with only the records before the stop, so that row is not shown;
nothing is thrown, since the hooks run before the page is authorized. `overlay` folds a row when it
is served and the stand-ins are folded at each `refresh()`, which `revalidate` then looks up,
dropping one whose create `created` no longer lists, so a create bound before its stand-in is served
leaves the provider's row to be served, where a later fetch of the walk returns it; one bound after
(between two fetches of one `next()` included) leaves the stand-in, and the cursor's `identity` keeps
the provider's row out of the walk. A create rejected after its stand-in is admitted to a page,
during a later fetch of the same `next()` included, leaves the stand-in on that page: nothing
checks it again. A walk that resumes where it stopped can miss that row: a
create that lands ahead of that point, an offset or the sort key a provider's cursor resumes
after, is in neither the pages served nor those to come, so the walk serves neither the stand-in,
now dropped, nor the row. A listing that must serve every row starts the walk again when an apply
lands among the rows it has passed.
So above, where `refresh` reads the pending records before each page, a record staged between two
pages shows on every row served after it, a buffered one included, and an id bound while a page is
being fetched shows on the provider's rows of that page, since the view is built on the call. No
fold is remembered from one call to the next: a row read again (a refused page's retry) is folded
again, and so is every stand-in at each `refresh()`, each fold reducing its records again from the
first. What is kept is the stand-in rows the last `refresh()` made, which `revalidate` looks up.
A page's rows and the pending records folded over them are not read together, and nothing in the
hooks reads either against apply: `refresh` reads the journal, the cursor fetches the provider's
rows, and a record may apply between the two. So a page can show what neither the provider nor the
pending records say: a row buffered before a record applied, shown without it; a row fetched after
a record applied that `refresh` still read, shown with it folded again (an increment twice, or an
earlier rename put back over a later one that applied); and, while a create has landed but its
apply has not yet bound its id (`isResolved`), both its stand-in and the provider's row, which
`identity` cannot match. For the rows a page fetches, a listing that must not show these runs the
fetch, its journal read and the stand-ins it serves together against apply (`runExclusive`), or
tells from a row what it already holds (a version or a marker the provider keeps on it) and matches
a created row to its create before the id binds. The fence orders applies; it does not settle a
write whose outcome is unknown: one an earlier activation dispatched and never settled (left
`claimed`), or one this activation sent whose reply was lost and whose handler failed it
retryably, which stays pending to be retried. Either is still listed, and whether the provider took
it is known only from the provider, so an exact listing needs that evidence for it, as the document
recipe's write marker gives, or shows its row as not yet known. One failed with
`ActionOutcomeUnknownError` is no longer pending and is not folded, so a row it reached shows as
the provider answers it. Neither makes a row the cursor buffered before a
record applied current: a listing that must show settled changes reads the rows such a change
touches again, or starts the walk again.

What stays the gatekeeper's, because two listings rarely agree on it:

- **The filter and the order.** `keeps` is asked of every folded row as it is served, stand-ins
  included (a `refresh()` folds a stand-in whatever the filter then answers), and `compare` sorts
  the stand-ins and is handed back as `inject.compare`. The kit calls both and implements neither;
  state `keeps` reads that needs a provider call is re-read in the cursor's `refresh`, before
  `list.refresh()`. The cursor places a row before it is folded, so a fold must not change where
  `compare` puts it: a listing whose pending changes reorder its rows (a rename in a listing sorted
  by title) sorts by a key they do not change.
- **Which provider rows to read again, and where they go.** A provider that filters before pending
  changes apply leaves out a row they move into the listing. The gatekeeper reads those rows
  itself and passes each through `list.overlay`, merges them into `inject.items` at their sort
  position and answers for them in `revalidate`, falling back to the list's own for the
  stand-ins:

  ```ts
  inject: {
    ...list.inject,
    items: [...list.inject.items, ...reread.flatMap(list.overlay)].toSorted(newestFirst),
    revalidate: row => {
      const read = rereadById.get(row.id);
      return read ? list.overlay(read)[0] ?? null : list.inject.revalidate(row);
    },
    authorize: true,
    identity: row => ids.resolve(row.id),
  },
  ```

  A listing that lists them first on purpose may instead return them ahead of its first provider
  page under `TokenCursor`, as the provider has them, since the cursor folds every row `fetchPage`
  returns. It knows that page by its initial token, not by a flag it clears, since a first fetch
  that fails is made again with that token, and it makes that lead part of `compare`: the cursor merges the stand-ins against those
  rows before it sees the provider's own, by `compare`. Under `OffsetCursor` it may not, since
  each row returned there skips a provider row.
- **`authorize` and `identity`.** `authorize: true` for every page a session is served, one of
  stand-ins alone included: a stand-in may hold only the caller's own fields and still sit in a
  container whose access the page's authorizer reports (see
  [Simulation and subresources](#simulation-and-subresources)). `identity` is what makes a
  stand-in and the provider's row of a create that landed mid-walk the same thing.
- **When pending records are read again, and when ids resolve.** `view` is called at every fold
  and never kept. A gatekeeper whose targets resolve temporary ids builds the view on the call, as
  above, so an action on a temporary id reaches the provider's row on the page that serves it,
  even when the create applied while that page was being fetched. One whose targets cannot change
  between two refreshes keeps a view and rebuilds it in its `refresh`.
- **Where the store is built.** With the listing, when the reducer reads what only that call
  knows: who is asking, the folder listed, names read ahead of the walk (the reducer is
  synchronous, so anything it needs from the provider is read before the walk and in `refresh`).
- **A reducer that works in place.** A provider row is folded each time the cursor reads it for a
  page (the page it is served on, a refused page's retry, and a page that reads it and leaves it for
  the next, as a retry does with a row the refusal did not cover), and a row the gatekeeper reads
  itself each time it is passed to `overlay`. The store's `initial` returns a copy of the row where
  its reducer writes its entity, so the row is folded the same every time.
- **What the hooks hold.** The stand-in rows of the last `refresh()`, which `inject.revalidate`
  answers from, for as long as the hooks are kept. That is the listing's own, and the one thing
  this module holds between calls: the store under the hooks holds nothing, so a walk reduces a
  stand-in's records again at every `next()` (the cursor refreshes at each) and a provider row's
  each time the cursor reads the row for a page.

`inject.items` is fixed when `simulatedList` is called, since a cursor reads it once: a create
staged after that is not in the walk. `revalidate` answers a stand-in as the last `refresh()`
left it, and `null` for any row that is not a stand-in.

### Existing-code migration only: refusal and failure

`ObservationGate.authorize()` reclaims prepared state only when an error carries
`OBSERVATION_REFUSED_CODE`. That mark proves the overseer refused the observation before recording
anything.

Every other failure has an unknown outcome. The gate releases in-memory bookkeeping but retains
durable fences because a lost reply may have left an observation record. A tracked-collection marker is
reclaimed only after every read that disclosed the collection was refused. One unknown result retains it.

The Workshop overseer does not yet add this code: both pre-recording refusal paths — owner-only
observations in shared workspaces, and collaborator exclusions — still throw plain errors. Until a
kernel change marks them, every failure takes the fail-closed unknown-outcome path above, and
`discard()` never runs. For a `withholdFromObservers` read that is not merely a retained marker:
`abandon` latches the binding unshareable for good, so a refused owner-only read costs the
workspace its sharing until the kernel distinguishes the two.

### Subresource IDs name resources

Use `GLOBAL_SUBRESOURCE_ID` directly for [connection-only access](#connection-only-access-global)
on a deployment-fixed instance.
Build every **structured resource** ID with `formatSubresourceId()` from `./subresource-ids`, and
read it back in `verifyObserverAccess()` with `parseSubresourceId()`:

```ts
formatSubresourceId({ namespace: "drive", fragments: [{ name: "file", id: fileId }] });
// "drive/file/<escaped fileId>"
```

Each fragment names a resource: a kind and the provider's id for it. It never names a predicate or
a policy. A mailbox only its owner may see is still `gmail/user/<sub>`, naming the owner's Google
account, not a `private` marker; the verifier knows what access each kind of resource requires,
including that one is shared with nobody else. Set `namespace` only when the gatekeeper exposes
distinct product families with their own resources, as Google does with Gmail, Drive and BigQuery.
A single-product gatekeeper omits it instead of repeating its own name.

Cloud IDs, workspace URLs, organization IDs, and similar provider-instance identifiers are **tenant
identities**. Qualify a resource with its tenant, using real resource kinds such as Slack's
`workspace/<teamId>/conversation/<conversationId>`, unless the deployed Worker's configuration
permanently fixes that tenant. A tenant chosen through a connected account, resource binding, or
URL is not fixed, and one OAuth app can serve many tenants. A fixed tenant left implicit, as in
`GLOBAL_SUBRESOURCE_ID`, must stay fixed while recorded requirements exist: repointing the
deployment needs an explicit migration, never a silent reinterpretation of old IDs.

Prefer stable provider IDs; escaping does not make a mutable URL or account-relative alias stable.
Recorded IDs must retain their meaning across renames and reconnects. Report independently required
tenant membership and child-resource permissions separately, even when the tenant is implicit;
nesting does not imply access inheritance.

`parseSubresourceId()` accepts only the exact spelling `formatSubresourceId()` produces, so one
resource always reports one string. That string is what the Workshop deduplicates and indexes.
The current shared contract requires well-formed Unicode IDs of **1–2048 UTF-16 code units**,
with at most **10,000 IDs** and **500,000 total code units** per observation, before deduplication.
Escaping can lengthen a component up to ninefold (a three-byte UTF-8 character becomes nine).
Use a suitable coarser real resource when needed, with a verifier check covering the entire
disclosure; do not truncate IDs or omit requirements to fit a bound.

## Bounds

Every cap must be a positive safe integer. Constructors reject zero, fractional, and unsafe values
instead of allowing a bound to disable itself.

The kit supplies defaults where they apply across consumers:

| Option | Default |
| --- | ---: |
| `maxPending` | 50 |
| `maxTrackedCollections` | 1000 |
| `remotePageSize` | 100 |
| cursor `maxProviderPagesPerCall` | 10 |
| `OAuthClient` `timeoutMs` | 30 000 ms |
| `OAuthClient` `maxResponseBytes` | 64 KiB |
| `readCiLog` `retainBytes` / `maxBytes` | 8 MiB / 128 MiB |
| `CiLogCache` `ttlMs` / `maxTotalBytes` | 1 hour / 32 MiB |

The kit requires values where no general default is safe:

- Every cursor's `pageSize`.
- `ActionFileStore`'s `maxFileBytes` and `maxTotalBytes`.

Size limits from the provider and the disclosure shape. `maxTrackedCollections` is a cumulative budget: it
bounds the distinct collections this binding has *ever* disclosed, including markers a fail-closed read
left behind, so size it from the whole resource rather than one page — a per-page value starts
refusing valid reads once later pages reveal new collections. Observers are not capped: each costs a verifier call on a
`collections` read, throttled by `concurrency`. The fan-out adds no call depth. A check that opens a
request to another Worker or Durable Object spends one of the calling invocation's subrequests,
whose limit depends on the plan and the Worker's `limits.subrequests`; what the verifier does to
answer runs under its own invocation's budget. A check that fails for that reason excludes its
observer, as any failed check does. `remotePageSize`
cannot exceed the provider's page cap. Lower `maxProviderPagesPerCall` for a provider that bills
each row it returns: a filter that drops whole pages otherwise pays for up to ten per `next()`, and
`1` with a `pageSize` no provider page exceeds makes each `next()` one provider request.

## Git

`git-transport`, `git-objects`, and `git-diff` implement the worktree contract in
`plans/worktrees.md` §3 for any smart-HTTP host. The gatekeeper supplies a fetch callback that adds
the URL, credentials, and timeouts; the kit owns the framing. Two rules of DO cache-pull framing are easy to
break from the outside and fail late when broken:

- **Never send a `have`.** A `have` asserts full reachability of that commit, but the workspace
  cache can hold commits from filtered or shallow pulls whose blobs or ancestors it lacks.
  Sending one makes upload-pack withhold objects a later fault will `want`. `buildGitFetchRequest`
  sends an empty have list and `done`; do not build a fetch request another way to "save bytes".
- **At most one `filter` line.** upload-pack accepts a single filter-spec — a second `filter` line
  is not merged, and GitHub rejects the request outright. Combining hints is spelled in the
  filter-spec grammar or not at all; `filterSpecForHints` is the one place that chooses, and its
  limits are documented on it (`blob:limit` and `tree:0` are known to work on GitHub; `combine:`
  is not).

Every ref update goes through `pushGitRefUpdate` with the *queue-time* old sha, so receive-pack's
compare-and-swap protects a branch that moved between approval and apply; a rejected update is a
`GitRefUpdateRejectedError` whose `reason` is the server's own line, which the gatekeeper passes
through rather than matching on. Advertise every commit id a read hands out — `advertiseCommits`
for a single read, and for a listing a `PageHookCursor` whose hook is `advertisePages` — except
those served from the cache while queued for push, which both take as `withhold`: advertising one
of those would record a pull-routing hint for an object the remote does not have. A session's
`SessionGitCache` (`./cursors`) does both over its own lazily fetched cache stub, with `withhold`
given once at construction.

A simulated read of a branch with queued pushes takes its head from `simulateBranchHead(realHead,
pushes)`, the gatekeeper filtering the pushes to that branch; the same call gives the next push its
`expectedOldSha`, so the simulated head and the compare-and-swap agree. Provider patches go through
`parseUnifiedPatch`, one file's patch at a time, which shares `diffTextLines`'s hunk shape, so a
simulated diff and a provider diff read alike.

Lazy DO reads use `Gatekeeper.gitPull(oids, options)`. This is a kernel-facing method, not part
of a gadget's session API. The kernel routes pulls through recorded object provenance
(advertised commits, their referents, or objects previously populated by that gatekeeper).
The shared composer checks oid syntax and composes typed options; it does not check
advertisement history.
The provider composes a typed fetch with `git-pull-transfer.startGitPull()` and returns a transfer
capability. Claim its backpressured raw PACK stream once with `stream()`, without buffering or
base64 encoding. The DO feeds it to its bounded cache decoder. Workers RPC can replace a stream
exception with a generic disconnect. If consuming the stream fails, query `status()` to recover
the producer's error; if the status has not failed, preserve the consumer's own error. After
draining the stream, require `complete` before accepting the transfer. Cancel an unfinished stream
and dispose the capability when done.

The same capability serves native Git in a container that has mounted a worktree (see
[`docs/worktree-replicas.md`](../../docs/worktree-replicas.md)). The container gatekeeper's
`serveGitUploadPack()` parses the container's fetch into a structured pull, and the kernel asks
the provider for what the workspace doesn't store, passing the container's `haves`, its
`shallow` boundary and any deepen (`commitHistory`, including `relative`) as hints. Packs stay self-contained (no thin-pack dependencies); the transfer's
`shallowInfo()` reports the provider's `shallow-info` lines, which the raw pack doesn't carry.
Cache fills never send `have`s.

A container gatekeeper that mounts a worktree calls the Worktree stub's `getReplicator()` while
the agent's call that passed the stub is running (the stub itself stops working when that code
execution ends), and stores the persistent `WorktreeReplicator` it returns. It clones the
worktree with native Git from a guest-local URL it invents, answering Git's requests with
`serveGitUploadPack(request, replicator)` (`gatekeeper-kit/git-upload-pack`), and syncs around
each command with `replicator.snapshot(queue)` and `replicator.submit(queue, base, tree, pack)`,
passing the ApprovalQueue of the session through which the agent's code asked for the command.
The API is
`workshop-shared/src/worktree-replica.ts`, and the Git command sequence is in
[`docs/worktree-replicas.md`](../../docs/worktree-replicas.md#a-command-from-the-containers-side).

## Other module boundaries

- Use `withAuthRetry` only for token flows without `CredentialSource`. Otherwise,
  `CredentialSource.run()` owns refresh, replay, and expiry reporting.
- Use `isNoAccessError` or `probeAccess` for observer ACL checks. Do not use `isNoAccessError` as
  `CredentialSource.isAuthError`; it accepts 403 and 404.
- Use `readTextCapped` for every textual, JSON, or error body — a provider can return more bytes
  than the Worker can hold — and for a connect form read before its nonce is checked. It decodes
  UTF-8 and buffers, so binary downloads and streaming protocols (SSE, Git) need their own
  byte-preserving limit instead. The exception is an excerpt decorating an error already being
  raised: `readTextPrefix(response, n)` truncates instead of refusing and never throws on the body,
  so an oversized HTML error page still yields its first bytes. Never redact its result: the cut can
  split an echoed secret. Read a body that may echo a credential whole with `readTextCapped` and
  redact before cutting. Use `readTextCapped` whenever the whole body must be read, JSON included.
- Read CI job logs with `readCiLog`, not `readTextCapped`: a long log is legitimately larger than
  any whole-body cap, and `readCiLog` streams it, keeps only the tail, and still counts every
  line, so `pageCiLog` numbers lines over the whole log. Pass agent-supplied page options to
  `pageCiLog` untouched; it validates them. Put only finished logs in `CiLogCache`, and revalidate
  a hit against the provider (log erased, job deleted, access lost) before serving it — the cache
  holds bytes, not authority.
- Use `normalizeVendorEndpoint` for user-supplied provider base URLs. It validates that one URL and
  is not a fetch policy: fetch with `redirect: "manual"`, or re-validate each `Location` and drop
  origin-scoped headers when the origin changes, or a redirect carries `Authorization` off the
  allowlisted host.
- Put agent-supplied ids into request paths with `pathSegment`, or `pathSegments` for a
  `/`-separated name, not bare `encodeURIComponent`: it leaves `.` and `..` literal, and URL
  parsing resolves them out of the route prefix. The provider's id grammar is still the
  gatekeeper's to check.
- Use `PreviewOAuth` when previews must share one stable callback registered with the OAuth
  provider.
- Use `OAuthClient` for OAuth 2.0 token-endpoint calls rather than a hand-written `fetch`. It is
  stateless and classifies nothing as grant death on its own, so a refresh still goes through
  `CredentialCoordinator` via `oauthRefresh`, and the two modules share no state with
  `PreviewOAuth`.
- A hook driver keeps its enabled hooks in a `HookRegistry` over its own `ctx.storage.kv`, which
  reserves `reg:`, `caps:`, `msg:` and `queue:` there. Every method but `run()` is synchronous, so
  `set()` can share a turn with the driver's own records, where neither a disconnect nor the alarm
  comes between them. A throw does not undo a Durable Object's earlier writes, and `set()` makes
  two: call it inside `ctx.storage.transactionSync()`, along with any records that belong with it,
  so a registration that can't be stored leaves the hook as it was. The driver owns the alarm:
  bring it forward after `enqueue()`, call `run()` from it, then set it for the earliest of
  `nextDue()` and its own deadlines. `remove()` only forgets the hook, so provider teardown stays
  in the driver's `unregister`. Delete a hook's records directly only when clearing all of the
  driver's storage: on their own, its queued messages outlive them and are delivered if the hook
  is enabled again. Where the provider can't narrow what it pushes to what a hook watches for, pass
  `screen`, which is asked before each firing is started, so that an event no hook wants wakes no
  workspace; the binding's `deliver` still decides.
- Every callback the kit invokes must throw display-safe errors. `discardMint`, the rejection heal,
  and the expiry notification all log what they catch, so a thrown token, header, or response body
  lands in the deployment's logs.
