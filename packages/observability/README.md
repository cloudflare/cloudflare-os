# Observability

`@gadgets/observability` is a shared library for code that runs in Cloudflare Workers. It is not a
standalone Worker and has no deployable entrypoint or Wrangler project configuration.

The package's Vitest configuration uses the Workers test pool to exercise runtime-specific APIs.
Consumers that import `@gadgets/observability/observability-context` must enable `nodejs_als` (or
`nodejs_compat`); the default `@gadgets/observability/logger` entry point has no such requirement.

An observability context exposes typed `.with()` and `.get()` methods, and creates loggers that
inherit its ambient fields.

The optional `@gadgets/observability/error-reporting` entry point dispatches bounded error events to
a private Reporter bound as `ERROR_REPORTER`; `reportIssue(failureSite, caught, options?)` accepts
ambient fields under `options.attributes`, so callers can spread the context's `.get()` result and
augment it inline. Reporting is a no-op when the binding is absent.

The optional `@gadgets/observability/metrics` entry point writes usage metrics to a Workers
Analytics Engine dataset bound as `METRICS`, and is likewise a no-op without the binding. Each event
is written once to its actor's index, the canonical copy to count, and once more per owner or
workspace it names, so per-entity queries read their own index. The column layout lives in the import-free `metrics-schema.ts` (also
exported as `@gadgets/observability/metrics-schema`), so dashboards can name columns rather than
`blobN`.

## Subservice calls

The same entry point writes a second family to that dataset, `subservice/v1`: the calls a
deployment makes to the services behind it, which today are Workers AI, the PDF renderer and
Google's APIs. `recordSubserviceCall()` writes one call as one point. A point holds closed words
and numbers and nothing else: no file name, id, URL, query, address, token, prompt, model output
or error message. Every string is a literal in the calling code or a value from a closed table
there. The family checks the shape all the same: a `source`, `service`, `operation`, `reason` or
`detail` that is not a letter or digit followed by at most 63 letters, digits, dots, underscores
or hyphens is written as `invalid`, and so is an event type or an outcome that its list does not
have. A number that is negative or not finite is written as 0.

A usage event is copied to its owner and workspace. A call is not: it is written once, under
`sys_unattributed` as its actor, because the code that makes it knows a vendor and no user or
workspace. Its index is `subservice|<service>|<operation>|<outcome>`.

| Column | Slot | Holds |
|---|---|---|
| `discriminator` | `blob1` | `subservice/v1` |
| `eventType` | `blob2` | `call`, or `release` for something a service held being let go |
| `scope` | `blob3` | `actor` |
| `actorId` | `blob4` | `sys_unattributed` |
| `ownerId`, `workspaceId` | `blob5`, `blob6` | empty |
| `outcome` | `blob7` | `success`, `refused` for a call the service declined, or `error` |
| `source` | `blob8` | the logger `component` of the code that made the call |
| `service` | `blob9` | the service called |
| `operation` | `blob10` | what was asked of it |
| `reason` | `blob11` | why it did not succeed, or empty |
| `detail` | `blob12` | the operation's own qualifier, or empty |
| `durationMs` | `double1` | milliseconds, summed over the point's calls; 0 where none is measured |
| `present` | `double2` | 0 |
| `httpStatus` | `double3` | the status answered, 0 when there is none |
| `providerCode` | `double4` | the service's numeric error code, 0 when there is none |
| `calls` | `double5` | how many calls the point stands for |
| `bytes` | `double6` | payload bytes sent, summed over the point's calls |

`blob8` and `blob9` mean something else in `activity/v1`, so a query always names the family in
`blob1`. The words each writer uses are listed where it writes them: the
[Google gatekeeper's README](../gatekeeper-google/README.md) and the
[PDF renderer's](../pdf-renderer/README.md#metrics).

The family is off unless a deployment turns it on. A point is written only by a Worker that has
the `METRICS` binding and whose `SUBSERVICE_METRICS` variable is `true`, read with surrounding
spaces trimmed and in any case, each time a point would be written (a JSON `true` in the Worker's
vars counts as `true`). Otherwise nothing is written, nothing is logged and nothing else changes.
No Worker config in this repository declares the binding or the variable: a deployment adds both
itself, to each Worker whose calls it wants counted. A write that throws never fails the call it
counts. It is logged as `metrics.write.failed` with `family: "subservice/v1"`, at most once a
minute in an isolate.

Analytics Engine takes at most 250 data points from one invocation, and reading one PDF can make
thousands of calls. Work like that sums its calls in a tally (`subserviceTally()`) and writes the
sums once, when it ends. Calls that agree in every string column, the status and the provider
code are one sum, written as one point with their `calls`, `durationMs` and `bytes` added up,
which is why a count is `SUM(_sample_interval * double5)` and never a count of rows. Such a count
is an estimate. Analytics Engine samples the rows of one index: it keeps some rows, each standing
for `_sample_interval` of them. It was measured doing so at small volumes, when one isolate wrote
a few points under one index within seconds (four in one invocation were stored as two rows),
and not when the same points came from several machines. The weights of the rows kept came to
the points written every time, so points that stand for different numbers of calls are what add
up to more or less than was written, by more the more their `calls` differ: 9% over for PDF reads
of 7 to 34 model calls each, read side by side in one isolate. That is why each kind of call has
an index of its own. The rare kinds (a PDF opened again, a document cut off) are written a call
or two to a point, so their counts are close to exact at any volume, while the calls of one PDF
read, which may be four or two thousand to a point, are right over many reads and not for one.
A tally
begins at most 48 sums. A call that would begin another is summed by source, service, event type
and outcome alone, under the operation `other` with no reason, detail, status or code, so what a
service answers cannot take a flush past the limit: a flush writes at most those 48 points and
one `other` point for each combination of source, service, event type and outcome its callers
name. A call added to a tally after its last flush is never written.

Four queries, in Analytics Engine SQL, against `gadgets_metrics_v1`. PDF conversions a day, by how
they ended:

```sql
SELECT
  toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day,
  blob7 AS outcome,
  blob11 AS reason,
  SUM(_sample_interval * double5) AS conversions
FROM gadgets_metrics_v1
WHERE blob1 = 'subservice/v1' AND blob9 = 'workers-ai' AND blob10 = 'to-markdown'
  AND timestamp > NOW() - INTERVAL '30' DAY
GROUP BY day, outcome, reason
ORDER BY day
```

Workers AI calls, with the share of them that was refused and the share that failed, by operation:

```sql
SELECT
  blob10 AS operation,
  SUM(_sample_interval * double5) AS calls,
  SUM(IF(blob7 = 'refused', _sample_interval * double5, 0.0))
    / SUM(_sample_interval * double5) AS refused_rate,
  SUM(IF(blob7 = 'error', _sample_interval * double5, 0.0))
    / SUM(_sample_interval * double5) AS error_rate
FROM gadgets_metrics_v1
WHERE blob1 = 'subservice/v1' AND blob9 = 'workers-ai'
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY operation
```

How often a PDF was opened again in the renderer, by why the document before it was lost
(`blob12`) and how the reopen itself ended (`blob7`, `blob11`), and how often the renderer let a
document go because a call for it was cut off, which is the row whose `event` is `release`:

```sql
SELECT
  blob2 AS event,
  blob10 AS operation,
  blob12 AS cause,
  blob7 AS outcome,
  blob11 AS reason,
  SUM(_sample_interval * double5) AS times
FROM gadgets_metrics_v1
WHERE blob1 = 'subservice/v1' AND blob9 = 'pdf-renderer'
  AND (blob10 = 'reopen' OR (blob2 = 'release' AND blob11 = 'cut-off'))
  AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY event, operation, cause, outcome, reason
```

Google API requests and the share of them that failed, by service and operation:

```sql
SELECT
  blob9 AS service,
  blob10 AS operation,
  SUM(_sample_interval * double5) AS requests,
  SUM(IF(blob7 = 'error', _sample_interval * double5, 0.0))
    / SUM(_sample_interval * double5) AS error_rate
FROM gadgets_metrics_v1
WHERE blob1 = 'subservice/v1' AND blob8 = 'gatekeeper.google.api'
  AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY service, operation
ORDER BY requests DESC
```

## Sharing

A third family, `sharing/v1`, records how collaborators fare opening what is shared with them.
The Workshop backend writes it through `recordSharing()` whenever `METRICS` is bound, as it does
activity. A point holds closed words, counts and the actor, owner and workspace ids, never a
title, URL, account or error message; a value outside its list, or a vendor or resource type that
is not a word, is written as `invalid`. Each point is written once, to its actor, under the index
`sharing|<eventType>|usr_<actor>`. An open's points are written when it ends, its `open` point
first and then at most 32 `connection.failed` points, those that refused it first, so they stay
within Analytics Engine's 250 points per invocation.

| Event type | One point for |
|---|---|
| `open` | each attempt by someone other than its owner to open a workspace, and each "use" collaborator's attempt to open one of its gadgets, live or as a snapshot, admitted or refused, or check refused by `isViewOnly()`. Only attempts on a workspace that exists count. Nothing is written for an id that is not a workspace id of this deployment, or for a workspace never set up, deleted or being deleted: its workspace opens are refused as `WORKSPACE_NOT_FOUND`, and gadget opens on sessions opened before its deletion began are not recorded either. (Points written by earlier versions of the Workshop may still hold the retired reason `not_found` for such attempts, owners reopening their deleted workspaces among them; the current version never writes it) |
| `connection.failed` | each connection that failed a verification pass of an open, once, with the cause of its latest failure. A pass counts only if what it verified, and the account choices it verified with, were still current when it ended; one overtaken by a change is run again and its results dropped |

| Column | Slot | Holds |
|---|---|---|
| `discriminator` | `blob1` | `sharing/v1` |
| `eventType` | `blob2` | the event type |
| `scope` | `blob3` | `actor` |
| `actorId` | `blob4` | the collaborator |
| `ownerId`, `workspaceId` | `blob5`, `blob6` | the workspace and its owner |
| `outcome` | `blob7` | `open`: `admitted` or `refused`; empty otherwise |
| `grant` | `blob8` | what an open was for: `workspace` (a "build" collaborator, or anyone refused before their access was known), `shell` (a "use" collaborator's workspace, which verifies nothing), `gadget`, or `snapshot` |
| `source` | `blob9` | a workspace open's `share_key` or `direct` |
| `stage` | `blob10` | how far an open got: `lookup`, `redeem`, `access` or `verify` |
| `reason` | `blob11` | why an open was refused, below |
| `gadgetRef` | `blob12` | `ws_<workspace>/<gadget>` for a gadget's or snapshot's open and its connections; empty when the id asked for is not a workpiece id |
| `vendorId` | `blob13` | the connection's vendor |
| `resourceType` | `blob14` | the connection's resource type id (`drive`, `drive-folder`, `drive-file`, …), `ambient` for an auto-provided singleton, or `legacy` for a connection created before resource types had stable ids |
| `cause` | `blob15` | the step a connection failed at: `account_gone`, `account_invalid` (the account lookup threw), `add_observer_threw` (a refusal and an outage alike), `requirements_denied` or `requirements_check_failed` |
| `disposition` | `blob16` | what became of a `connection.failed`: `refused` if it still failed when the open was refused, `repaired` if it passed a later pass (or left the open's scope). One still failing when an open ended in `error` is stale and not written |
| `durationMs` | `double1` | an open's milliseconds, including the time its collaborator spent choosing accounts |
| `present` | `double2` | 0 |
| `connectionsInScope` | `double3` | the connections the open verified the collaborator against, not ambient ones |

An open stopped before `verify` has 0 in `connectionsInScope`, so read it from points whose
`stage` is `verify`. There, 0 means no connections other than ambient ones, not nothing to
verify: an open whose only connections are ambient still verifies them, and can be refused over
them. The reasons, by the stage they stop an open at:

| Stage | Reason | Why |
|---|---|---|
| `redeem` | `share_links_disabled` | the workspace takes only collaborators its owner adds |
| `access` | `key_unknown`, `link_revoked`, `grant_gone` | the share key opened with matches no link, its link is revoked, or none of the gadgets its link grants can still be shared; and the opener has no other access. Revoking a link keeps its original key but deletes the copies made of it, so a revoked copy counts as `key_unknown`: `link_revoked` is not every opening of a revoked link |
| `access` | `access_denied` | the opener has no access, and no share key explains why. A redeemed link grants nothing once its creator no longer has "build" access, and an opener with no other access is then counted here, with `source` `share_key` |
| `access` | `no_gadget_access`, `view_only` | a gadget's open, or a "use" collaborator's check of whether they may only view it (`isViewOnly()`, which clients ask before opening), that the opener's access does not include; or a live open of a gadget it includes only as a snapshot |
| `access` | `snapshots_disabled` | a snapshot's open while the deployment forbids snapshots |
| `verify` | `not_asked`, `cancelled`, `disconnected` | the open could not ask the collaborator to choose accounts or the client chose not to (including the user leaving), the user declined, or the connection was lost while asking |
| `verify` | `verify_failed` | connections still failed after the open asked again, or could not ask |
| any | `error` | anything else, such as a client answering for the wrong connections or what had to be verified changing while it was |

Shared opens a day by how far they got and why they were refused, by grant:

```sql
SELECT
  blob8 AS grant, blob10 AS stage, blob7 AS outcome, blob11 AS reason,
  SUM(_sample_interval) AS opens
FROM gadgets_metrics_v1
WHERE blob1 = 'sharing/v1' AND blob2 = 'open' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY grant, stage, outcome, reason
```

The share of verified opens admitted, by how many connections other than ambient ones they had to
verify:

```sql
SELECT
  blob8 AS grant, double3 AS non_ambient_connections,
  SUM(IF(blob7 = 'admitted', _sample_interval, 0)) / SUM(_sample_interval) AS admitted_rate
FROM gadgets_metrics_v1
WHERE blob1 = 'sharing/v1' AND blob2 = 'open' AND blob10 = 'verify'
  AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY grant, non_ambient_connections
ORDER BY grant, non_ambient_connections
```

The connections that refused opens, by vendor and resource type:

```sql
SELECT
  blob13 AS vendor, blob14 AS resource_type, blob15 AS cause, SUM(_sample_interval) AS refusals
FROM gadgets_metrics_v1
WHERE blob1 = 'sharing/v1' AND blob2 = 'connection.failed' AND blob16 = 'refused'
  AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY vendor, resource_type, cause
ORDER BY refusals DESC
```

Of the `connection.failed` points written, the share marked `repaired`, by vendor, resource type
and cause. This is a share of points written, not of every failure: an open with more than 32
failed connections writes those that refused it first, and drops the rest, so a capped open counts
none of its repairs past the cap. `_sample_interval` corrects for Analytics Engine's sampling only.

```sql
SELECT
  blob13 AS vendor, blob14 AS resource_type, blob15 AS cause,
  SUM(IF(blob16 = 'repaired', _sample_interval, 0)) / SUM(_sample_interval) AS repaired_rate
FROM gadgets_metrics_v1
WHERE blob1 = 'sharing/v1' AND blob2 = 'connection.failed'
  AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY vendor, resource_type, cause
```

## Usage

A fourth family, `usage/v1`, records what a deployment's people do, for the admin usage views
(`AdminApi.getUsage*`). The Workshop backend's usage store writes it through `recordUsage()` as it
applies each workspace's batch of usage, already summed by day, person and everything else a
point holds. Each point is written once, to its actor, under the index `usage|usr_<actor>`: one
index per person, so Analytics Engine samples each person's events apart and a light user's opens
are kept as surely as a heavy user's, which counts of distinct people rest on. A point holds
closed words, counts and ids, never a name, title, URL, argument or anything a user wrote; a value
of the wrong shape is written as `invalid`. `recordUsage()` writes at most 200 points a call, so
that a call stays within the 250 points an invocation may write; it says how many it wrote, and
its caller writes the rest in a later invocation.

Money is not read from here: the usage store keeps spend, tokens and the headline counts exactly,
and reads back from this family only connection calls by source, resource type and action kind:
sums, which Analytics Engine estimates well, never counts of distinct people or gadgets, which its
sampling at write makes fall short. Analytics Engine keeps three months, so those sums cover at
most the last 90 days.

| Event type | One point for |
|---|---|
| `model` | a person's model requests in a workspace on a day, for one model and purpose, summed |
| `turn` | the agent turns a person started, or that ran for them, on one model and purpose |
| `gadget.open` | a person opening a gadget, once a day, with the workspace's owner |
| `gadget.run` | hook firings that woke a gadget on a day, charged to the workspace's owner |
| `connection.call` | the reads or actions made for a person through one vendor's connection on a day, by source, resource type, action kind and the gadget that made them, summed |
| `blueprint.copy` | a gadget a person made from a blueprint |

| Column | Slot | Holds |
|---|---|---|
| `discriminator` | `blob1` | `usage/v1` |
| `eventType` | `blob2` | the event type |
| `scope` | `blob3` | `actor` |
| `actorId` | `blob4` | the person (`usr_<id>`), or `unattributed` |
| `ownerId` | `blob5` | a `gadget.open`'s workspace owner |
| `workspaceId` | `blob6` | the workspace (`ws_<id>`) |
| `outcome` | `blob7` | empty |
| `day` | `blob8` | the UTC day it happened, `YYYY-MM-DD`, which a batch written after midnight keeps |
| `source` | `blob9` | a model request's purpose (`chat`, `agent`, `automation`, `gadget`, `housekeeping`) or a connection call's source |
| `model` | `blob10` | the model id |
| `gadgetRef` | `blob11` | `ws_<workspace>/<gadget>` for the gadget opened, woken or calling |
| `vendorId` | `blob12` | a connection call's vendor |
| `resourceType` | `blob13` | a connection call's resource type id |
| `actionKind` | `blob14` | an action's kind, as its vendor labels it; empty for a read |
| `callKind` | `blob15` | `read` or `action` |
| `durationMs`, `present` | `double1`, `double2` | 0 |
| `count` | `double3` | how many it stands for: requests, turns, opens, runs, calls or copies |
| `cost` | `double4` | a `model` point's cost in US dollars |
| `inputTokens` | `double5` | a `model` point's input tokens, cache reads and writes included |
| `outputTokens` | `double6` | a `model` point's output tokens |

Opens and people per gadget over a window of days, as the Workshop reads them through the
Analytics SQL binding, whose dialect differs from the SQL API's above: it weights `count()` and
`sum()` by the sample interval itself (its column is `sampleInterval`, not `_sample_interval`),
insists on a `timestamp` bound, names the dataset `events.analyticsEngine."<dataset>"`, takes
`:name` parameters, and refuses subqueries, JOIN, UNION, `NULL` literals and ORDER BY on an
aliased column:

```sql
SELECT blob11 AS gadget, sum(double3) AS opens, count(DISTINCT blob4) AS users
FROM events.analyticsEngine."gadgets_metrics_v1"
WHERE blob1 = 'usage/v1' AND blob2 = 'gadget.open' AND blob8 >= :from AND blob8 <= :to
  AND timestamp >= NOW() - INTERVAL '32' DAY
GROUP BY gadget
```

Counts of distinct values are not weighted, and fall short wherever points were sampled at write.
