# AlphaSense Gatekeeper (`@gadgets/alphasense-gatekeeper`)

Whole-account Cloudflare OS gatekeeper for the **AlphaSense GraphQL API** (`https://api.alpha-sense.com/gql`) and **SuperAnalyst Beta REST API** (`https://api.research.alpha-sense.com/superanalyst/v1`).

## Authentication

No Worker deployment secrets are required; set `BASE_URL` to the deployed gatekeeper URL (and optionally `ALPHASENSE_AUTH_BASE_URL`, `ALPHASENSE_API_BASE_URL`, and `ALPHASENSE_SUPERANALYST_BASE_URL` in tests/staging).

Connecting an account presents a hardened connect form (`connectFormHtml`) served by this Worker:

- **Refresh Token (Recommended, works with SSO and SuperAnalyst):** Enter your **Client ID**, **Client Secret**, **API Key**, and a long-lived **Refresh Token** generated on AlphaSense **Preferences → API Keys**. Exchanges tokens via `POST https://auth.research.alpha-sense.com/oauth/token` (`grant_type=refresh_token`).
- **Legacy Password-Grant Fallback:** If your account does not yet have Refresh Tokens enabled, leave Refresh Token blank and enter your AlphaSense **Email** and **Password**. The Worker exchanges them once via `POST https://api.alpha-sense.com/auth` (`grant_type=password`), immediately discards the password, and stores only the rotating refresh token (refreshed single-flight via `CredentialCoordinator`).

## Free Reads vs. Credit-Gated AI Research

- **Free reads (0 credits)** execute immediately:
  - `searchDocuments(input)` — GraphQL document search with filters, pagination, and snippets
  - `lookupCompanies(keyword)` — company & ticker lookup
  - `listWatchlists()` — saved user watchlists
  - `listSourceTypes()` — document source type taxonomy (`filingTypesV3`)
  - `listWorkflowAgents(options)` — saved `SYSTEM` and `USER_CUSTOM` Workflow Agents
  - `getAiUsage(options)` — organization AI credit usage log (`aiUsage`)
  - `getGenSearchConversation(conversationId)` & `getGenSearchThread(threadId)` — read/poll GenSearch results
  - `listSuperAnalystSessions()`, `getSuperAnalystSession()`, `listSuperAnalystMessages()`, `listSuperAnalystArtifacts()`, `getSuperAnalystArtifact()`, `downloadSuperAnalystArtifact()`, `listSuperAnalystFiles()`, `getSuperAnalystFile()`, `downloadSuperAnalystFile()`
  - `getRequestResult(ticket)` & `listRequests()`
- **All credit-spending AI research & mutations** require explicit user approval (`autoApprovable: false`, `delivery: "await-decision"`, `claimBeforeApply: true`):
  - `requestGenSearch(input)` (`fast`: 10 credits, `auto`: 10 credits, `thinkLonger`: 25 credits, `deepResearch`: 100 credits)
  - `requestWorkflowAgent(input)` (`AUTO`: 10, `THINK_LONGER`: 25, `DEEP_RESEARCH`: 100 credits)
  - `requestSuperAnalystSession(input)` & `requestSuperAnalystFollowUp(input)` (variable AI credits; creates persistent SuperAnalyst sessions)
  - `cancelSuperAnalystTurn(input)` (cancels a running SuperAnalyst turn)

Every approval card displays the estimated credit cost, live recent organization AI credit spend from `aiUsage` (noting that remaining contract balance is displayed in the AlphaSense Admin Credit Usage Dashboard because the API does not expose a remaining-quota field), and exact request parameters.

## Collaborator Access (Observer Verification)

AlphaSense entitlements, watchlists, GenSearch threads, and SuperAnalyst sessions are scoped to the authenticated user. Every read reports `user/<userId>` as its explicit subresource ID. `verifyObserverAccess()` admits collaborators only when they hold a live AlphaSense connection pinned to the same `userId`, denies different users (`false`), and fails closed on expired, disconnected, or unreachable credentials or malformed subresource IDs.
