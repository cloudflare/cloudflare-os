# Access enrollment and per-user model limits

## Decision

Use Cloudflare Access as the identity and admission boundary. Access membership remains the approval step: a superadmin reviews an access request and adds the verified identity to the Access application. Keep the existing Router protected; do not add a public OS registration endpoint or automate Access policy writes.

The public website request form only notifies the team. It does not create an OS account or grant access. With OS signups enabled, an approved Access identity is provisioned on first sign-in by the existing Access authentication path.

## User-level limits

The Admin area's **Users** tab (`/admin?tab=users`) assigns each existing account a model entitlement:

- an allowlist of model IDs, chosen from the models that account can run: the deployment's enabled catalog plus the account's own added models where the deployment allows user-added models;
- a maximum number of model requests per UTC day, 0 to 1,000,000;
- a lifetime spending allowance in US dollars, which does not reset: an admin raises it when the account needs more.

Beside them it shows what the account has used: requests today against the cap, dollars against the allowance, and the lifetime token counts in, out and served from cache. The account reads the same figures on its own profile page (`AuthenticatedApi.getOwnModelUsage()`), so it can see why it stopped without asking.

Two things are true of the money and are said wherever it is shown. A request's cost is only known once it answers, so the request that crosses the allowance is paid for rather than refused — a guard rail with a margin, not a ceiling to the cent. And the figure is the deployment's own best-effort accounting, which an AI Gateway log can revise and a Durable Object restart can lose; it is not a billing record. Costs and tokens are attributed to the account that owns the workspace a request ran in, not to whoever sent the message.

Where the deployment runs outside AI Gateway mode it has no catalog of its own, and every model is one a user added. The editor therefore also takes a model ID directly, so an allowlist can name one; `assignModelEntitlement()` still refuses an ID the account cannot run.

A user entitlement cannot re-enable a model disabled for the deployment: every call re-resolves the model and re-checks its config, so a removed or reconfigured model stops working even when its ID stays allowed. Because the user owns what the ID of a model *they* added resolves to, a model named in their policy is no longer theirs to change: `addModel`, `updateModel` and `deleteModel` refuse an ID the account's own policy allows, so an allowed ID cannot be repointed at another provider or model.

The backend enforces the entitlement at the model-execution boundary, not merely in the model picker: `UserDurableObject.consumeModelRequest()` is the single checkpoint, an atomic read-check-increment inside the user's Durable Object that rejects over-limit and off-allowlist calls before the provider is invoked. BYOK-routed requests pass through the same checkpoint and do not bypass the allowlist or the cap.

A refusal is ordinary control flow, not a failure: the checkpoint throws a `ModelEntitlementError`, which an agent turn reports as its existing `usage_limit` outcome — the same shape the optional free-tier limit uses — so a user at their cap is neither logged as an error nor reported for triage.

What consumes one unit:

- one agent turn, however many provider round-trips, in-turn compactions, or image/sub-requests it takes;
- each call a gadget makes through a language- or decision-model binding.

What is checked against the allowlist but consumes nothing:

- the automatic helper requests the user did not ask for: thread titles, gadget titles, and binding-name generation. Charging these would make the admin's number unreadable, since one message would spend several units.
- deployment-admin actions (the Admin "test model" calls), reachable only by deployment admins, whom this feature does not cap.

## Core team and public registrants

Two populations reach this deployment, and they want different defaults:

- **the core team**, who already have access today, a few of them deployment admins;
- **people who ask for access from the public website**, whose request is reviewed and who are then added to the Cloudflare Access application (serspace-org/public-website#25 adds the request form; it notifies Slack and creates nothing).

Both arrive through the *same* door. Approval is an Access-policy change, so a public registrant signs in by exactly the path a teammate does (`authenticateFromCfAccess`). The sign-up path therefore cannot tell them apart, and `DENY_NEW_ACCOUNT_MODELS` on its own does not either: it keys off *when* an account was created, not *who* it belongs to.

That is enough for the population as it stands today — existing teammates predate the switch and keep deployment defaults, deployment admins are exempt — but it misplaces the next teammate to join, who is born denied like any registrant and has to be freed by hand. Worse, the only way to make an account unrestricted again is to remove its policy, which is a grant and is deliberately presented as one.

What does separate the two populations is the **verified email domain** Access hands over. The proposed rule, still environment-driven so that a compromised admin session cannot widen it:

- `DENY_NEW_ACCOUNT_MODELS=on` keeps its meaning: a new non-admin account is born with no model access;
- a companion `NEW_ACCOUNT_TRUSTED_DOMAINS` (say `serspace.com`) exempts accounts whose verified id is in one of those domains, which are then created on deployment defaults like a deployment admin's;
- an account created by any other path — a password sign-up, whose id is a username and has no domain at all — is never trusted, and is born denied.

Two things this inherits rather than establishes. The domain rule is only as good as the Access policy behind it: it holds while that policy admits `@serspace.com` addresses through an identity provider that owns the domain, and not through, say, a one-time PIN sent to any address a visitor types. And approval still spans two systems with nothing joining them — Slack notifies, a human edits the Access policy, the OS creates the account on first sign-in, and an admin then assigns a policy in the Users tab. Nothing yet tells that admin a new registrant is waiting; surfacing accounts that hold a born-denied policy in the Users tab would close the loop without building a request queue.

## Accounts and defaults

- Gated registration is opt-in per deployment, through the `DENY_NEW_ACCOUNT_MODELS` environment variable ("on" or "off", off while unset). It is an environment variable, beside `ADMINS`, so a compromised admin session cannot open registration.
- With it **on**, an account created by any sign-up path is born denied unless it is a deployment admin's: an empty allowlist and a cap of 0.
- With it **off**, which is the default, a new account is created exactly as it was before this feature: no policy, deployment defaults. This is deliberate. A deployment that does not manage per-user limits must keep creating usable accounts, so an unrecognised value for the variable also leaves registration open rather than denying every new sign-up a model they themselves added. The restriction that must fail closed is the policy, and an assigned policy does.
- Deployment admins are never capped by this feature; assigning them a policy is possible but pointless.
- Accounts that predate the feature carry no policy and stay unrestricted until an admin assigns one; nothing is migrated on deploy.
- An admin can also explicitly clear a policy back to null ("Restore legacy defaults"). Clearing leaves the account **unrestricted** — for a born-denied account there are no legacy defaults to restore, so this one confirmed, audited action grants full model access. Treat it as a grant, not as a neutral reset.
- A turn in a shared workspace is charged to the workspace owner's policy and quota, not the collaborating sender's: the workspace's model usage belongs to its owner. Binding calls are charged to the account that minted the binding.

## What the Users tab looks like

Captured from the running app with `DENY_NEW_ACCOUNT_MODELS=on` and four seeded accounts.

The tab is a roster of every account, under an opaque handle, with names and email addresses masked. The masking is a courtesy to whoever is standing behind the admin, not an access control: an admin who can list accounts can reveal them, and the names are in the response either way.

![The Users tab listing accounts by handle, names and emails masked](images/per-user-model-access-roster.png)

![The same list with names and emails revealed](images/per-user-model-access-roster-revealed.png)

Opening an account goes to a page of its own, at `/admin/users/<handle>` — addressed by the handle, so no email address reaches a browser history or a pasted link. It carries what the account has used and the three limits on it.

![An account's page, showing usage and limits](images/per-user-model-access-account.png)

Limits saved: one allowed model, twenty-five dollars, two hundred requests a day. Each limit is a meter rather than two numbers to compare, because the question this page is opened with is whether an account is about to stop working. Amber from four fifths, red once spent.

![The account page after saving an allowed model, an allowance and a daily cap](images/per-user-model-access-limits.png)

The account sees the same figures on its own profile, so someone who runs out can see why before asking for more.

![The Model usage section of a user's own profile page](images/per-user-model-access-profile.png)

## Authority and audit

Only deployment admins (the existing superadmin authority) can search users for entitlement management, read a policy, or change one; the server re-checks the actor inside the user's Durable Object, not only in the Admin facade. User IDs resolve to existing accounts only. Every policy change is written to the deployment admin audit log before it takes effect, and a change whose audit record cannot be written is refused. A policy reaches storage only through `assignModelEntitlement()`; there is deliberately no unaudited setter beside it.

`getUserModelEntitlement()` reports the admin's own policy and the counters it generates, and nothing the account itself authored — so, like `listUsers()`, it is not recorded. In particular it does **not** report the models a user added: those IDs and names are the user's text, and reporting them is the audited `AdminUserView.listModels()`'s job, under `inspectUser()`'s reason and access level. The policy editor therefore offers the deployment's own catalog, and shows any other already-allowed ID as text.

## Rollout

1. Merge and deploy the OS-side entitlement support while leaving website PR #25 unmerged. Set `DENY_NEW_ACCOUNT_MODELS=on` in the deployment that wants gated registration; leaving it unset changes nothing for an existing deployment.
2. In Cloudflare Zero Trust, keep the current application protected and add approved emails to its existing allow policy. Do not add an `Everyone`/bypass policy, and keep the policy's identity providers ones that own the domains `NEW_ACCOUNT_TRUSTED_DOMAINS` would trust (see "Core team and public registrants").
3. Enable signups in the OS Admin page so Access-approved users can provision on first sign-in.
4. Assign a model allowlist and daily-call cap in OS Admin before the user makes model calls.
5. Merge/deploy the website request-form PR and verify that a request reaches the review channel but does not itself grant OS access.

## Verification

Test an existing admin, an Access-approved user without an entitlement (denied by default), an entitled user, an unapproved identity, and a user at the daily cap. Verify that deployment-disabled models remain unavailable to an entitled user, that concurrent calls cannot exceed the cap, that helper requests and binding calls are each charged, and that backend workers remain private behind the Router.
