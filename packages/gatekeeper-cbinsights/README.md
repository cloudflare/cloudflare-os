# CB Insights Gatekeeper (`@gadgets/cbinsights-gatekeeper`)

Whole-account Cloudflare OS gatekeeper for the **CB Insights API v2** (`https://api.cbinsights.com`).

## Authentication

CB Insights API v2 uses API client credentials (`clientId` + `clientSecret`) exchanged at `POST /v2/authorize` for a short-lived Bearer JWT. There is no browser OAuth flow, so connecting an account presents a hardened connect form (`connectFormHtml`) served by this Worker and validates the pasted credentials live against `/v2/authorize` and `/v2/credits` before completing the handoff.

No Worker deployment secrets are required; each user connects their own (or team's) CB Insights API credentials. Set `BASE_URL` to the deployed gatekeeper URL (and optionally `CBINSIGHTS_API_BASE_URL` in tests/staging).

## Credit-Gated Design

- **Free calls (0 credits)** execute immediately:
  - `getCredits()` (`GET /v2/credits`)
  - `lookupOrganizations(criteria)` (`POST /v2/organizations`)
  - `getRequestResult(ticket)` & `listRequests()`
  - Fresh cached deterministic dataset hits (24h TTL, partitioned by connection generation)
- **All credit-consuming endpoints** (`requestFirmographics`, `requestFundings`, `requestInvestments`, `requestPortfolioExits`, `requestBusinessRelationships`, `requestManagementAndBoard`, `requestOutlook`, `requestMosaicHistory`, `requestCommercialMaturityHistory`, `requestExitProbabilityHistory`, `requestFundingWindow`, `requestRevenueByYear`, `requestStrategyMap`, `requestScoutingReport`, `askChatCbi`, `queryRag`) require explicit user approval (`autoApprovable: false`, `delivery: "await-decision"`, `claimBeforeApply: true`). Each approval card displays the target endpoint, estimated credit cost, live remaining credit balance from `GET /v2/credits`, and exact parameters.

## Collaborator Access (Observer Verification)

Every read reports `client/<clientId>` as its explicit subresource ID. In `verifyObserverAccess()`, a collaborator is admitted if and only if they have a live CB Insights connection pinned to the **same `clientId`** (matching contract and dataset entitlements). Connections with a different `clientId` are denied (`false`), and disconnected, expired, or unreachable verifications throw so the Workshop fails closed.
