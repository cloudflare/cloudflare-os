# X gatekeeper storage schema

Durable Object storage layout for `UserAccount` and `XGatekeeperImpl`. Both use synchronous KV only.

## UserAccount

One per connected account.

| Key | Value | Notes |
|---|---|---|
| `callback` | `Fetcher<GatekeeperConnectCallback>` | Stored at connect; used for `complete`, `reconnectComplete` and `credentialsExpired`. |
| `requestedScopes` | `string[]` | The scopes the current connect or reconnect flow asks for. |
| `nonce`, `connectAttempted` | kit `connect-handshake` record, plus at the `oauth` stage `{ codeVerifier, redirectUri, startedUnder, reconnect, scopes }` | The two-stage connect nonce. `codeVerifier` is the PKCE verifier; `redirectUri` is repeated verbatim in the code exchange; `startedUnder` is the connection generation the attempt began under; `reconnect` decides whether the grant is staged; `scopes` are recorded on the grant when X's token response names none. |
| `credentials` | `{ accessToken, refreshToken?, expiresAt?, scopes }` | The live grant, owned by the kit's `CredentialCoordinator` with its `credentials:*` keys (identity fence, connection generation, recorded death). The refresh token is treated as single-use: one redemption, the rotated pair stored before either is served. It never leaves this object. |
| `identity` | `StoredIdentity`: `{ id, username, name, profileImageUrl?, protected, verified, subscriptionType?, fetchedAt }` | The X user the connection is pinned to. Read from `GET /2/users/me` at connect, and again once it is a day old; a re-read naming another user is ignored, and a reconnect as another user is refused. Its `id` is what the observer verifier reports for this account, without that re-read. |
| `reads` | `{ day, used }` | Billable reads this UTC day, across every binding of the connection, against `X_DAILY_READ_LIMIT`. Reserved before a read, settled with what X returned. |
| `expiredNotified`, `expiredNotifiedArm` | kit `credential-expiry` latch | `credentialsExpired()` sent once per dead grant. |
| `stagedCredentials` | kit `credential-stage` record of `{ grant, identity, startedUnder }` | A reconnect's grant until `commitReconnect(stageId)`. |

## XGatekeeperImpl

One per binding.

New bindings are minted with immutable `redactsActionPreviews: true` props. Its absence is legacy
state, never inferred from current contents or added to an existing binding. A legacy Post or List
binding's Workshop-held description and action previews may hold what X returned about a private
post or List, so it admits only observers connected as the pinned X user, and exports
`user/<pinnedUserId>`; a missing pin fails closed. This is independent of the legacy read tracker
below.

| Key | Value | Notes |
|---|---|---|
| `pinnedUserId` | `string` | The X user the binding was first used as. A connection that comes to name anyone else is refused. Also the action fence, and the `user/<id>` subresource reads private to the account report. |
| `profileUserId` | `string` | A Profile binding's user, pinned by ID at its first lookup by handle, so a rename cannot redirect the binding. |
| `description` | `ResourceDescription` | A Profile binding's public description, fetched once because it costs a read. Legacy Post/List descriptions are discarded by `describe()`; their cards show only the bound ID and link, with no X request. |
| `x:nextActionId`, `x:action:<id>`, `retained:x:action:<id>`, `applied:x:action:` | kit `ActionJournal` records of `XAction` | Pending, failed and retained (applied) actions. Applied actions are kept 30 days for revert, pruned at most every six hours. Every record is fenced on `pinnedUserId`. Observer checks and the history export never read the journal: an action proves nothing was read from X. |
| `refs:seq:provisional`, `refs:prov:<~N>`, `refs:kind:<~N>` | kit `ProvisionalIds` | Temporary IDs of posts and Lists not yet created, and the IDs X assigned them. |
| `progress:<actionId>` | `string[]` | The posts a thread has published so far, so a retry resumes rather than reposting. |
| `attempt:<actionId>:<index>` | `{ at, mediaIds?, existing? }` | A send whose outcome X never reported: a post's, by its index in the thread, with the media it attached, or a List creation's, at index 0, with the matching Lists that were there before its first send. Before sending again the next apply binds the one post or owned List from around `at` that matches what was sent (never one in `existing`); a rejection deletes it (and the thread's `progress:<actionId>`), leaving whatever X already published. Leftovers are swept with housekeeping. |
| `previous:<actionId>` | `{ name, description, private }`, `boolean` or `"unknown"` | A List's details read just before an update first went to X, or whether a follow or mute was already on (`"unknown"` when X's answer left it out), so a retry after X applied the change but lost the answer still records what a revert restores. Deleted once applied; leftovers are swept with housekeeping. |
| `images:<handle>:*`, `imageAllocations:<handle>`, `imageAllocations:totalBytes` | kit `ActionFileStore` | Images captured for posts awaiting a decision: 5 MiB each, 64 MiB together, identical bytes stored once. Only an unsettled action holds one: its images are deleted when it is published, rejected or fails for good, and when its submission fails. Each capture first sweeps any image no unsettled action names once it is an hour old. |
| `cache:@x:*` | kit `KvTtlCache` | Reads, partitioned by connection generation and invalidated after every action decision. |
| `verdict:<xUserId>` | `number` | Legacy: when an observer's X account last proved it could see the bound post or List. No longer written or read, since observers are not asked about the bound post or List. |
| `housekeptAt` | `number` | When housekeeping last ran. |
| `observer:*`, `observed:*` | kit observer tracker | Admitted observers, and `observed:owner` (`"pending"`, `"observed"`, or the legacy `true`) once a read private to the account was recorded before reads reported subresources. Reads no longer add to it; `addObserver()` still guards it and `getHistoricalSubresources()` exports it as `user/<pinnedUserId>`. |
