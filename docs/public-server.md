# Running Gadgets as a public, multi-user service

By default the Workshop uses built-in username/password accounts (or Cloudflare Access) and gives
every user unlimited AI usage — ideal for self-hosting. It can optionally run as a public,
multi-user service instead: users sign in with Google, GitHub, or Cloudflare, every account gets a
free daily allowance of AI usage, and once that runs out they connect their own Cloudflare account
and top up credits in the Cloudflare dashboard (their account is then billed for further usage).

Sign-in is provided by **authentication gatekeepers**: each auth-capable gatekeeper (Google, GitHub,
Cloudflare) uses its single OAuth app both to authenticate the user (by verified email) and to
connect the account's capabilities. There's no single switch — the pieces turn on independently:

| Configure | Effect |
| --- | --- |
| `AUTH_GATEKEEPERS=cloudflare,google,github` | Allowlists which connected gatekeepers may be used to sign in. Each shows a "Continue with …" button alongside username/password. |
| Each gatekeeper's OAuth credentials (on the gatekeeper Worker) | Required for that gatekeeper to actually authenticate. In dev, seeded from `GOOGLE_*` / `GITHUB_*` / `CLOUDFLARE_OAUTH_*` shell vars (see `run-dev-server.ts`). |
| `ENABLE_CLOUDFLARE_LIMITS=true` | Enables the free daily limit + Cloudflare-credits top-up flow. Billing reads a token from the connected Cloudflare gatekeeper. |
| `DISABLE_PASSWORD_AUTH=true` | Hides username/password, leaving gatekeeper sign-in only (ignored unless `AUTH_GATEKEEPERS` is non-empty, to avoid lockout). |
| `ADMIN_WORKSPACE_ACCESS_MAX=off\|metadata` | Whether admins may inspect the metadata of a workspace and of a user's account (`AdminApi.inspectWorkspace()`, `AdminApi.inspectUser()`); `off` turns inspection off whatever admins choose in the admin panel. Default `metadata`; any other value counts as `off`. Set on the backend Worker (its vars, or `.dev.vars` locally); a deploy tool that rewrites the backend's variables must carry it, or it falls back to its default. See [admin-access.md](admin-access.md), which says where each kind of deployment sets it. |
| `ADMIN_AUDIT_RETENTION_MIN_DAYS=90` | The fewest days the admin audit log keeps a record; admins choose at least this in the admin panel. Default 90; at most 3650, and a larger value counts as 3650. Set on the backend Worker (its vars, or `.dev.vars` locally); a deploy tool that rewrites the backend's variables must carry it, or it falls back to its default. See [admin-access.md](admin-access.md), which says where each kind of deployment sets it. |
| `ADMIN_WORKSPACE_WRITES=on` | Lets admins change a workspace (stop an agent, restart the workspace) through `AdminApi.writeWorkspace()`. Default off; any other value counts as off. No write gives an admin access to a workspace's content. Set on the backend Worker (its vars, or `.dev.vars` locally); a deploy tool that rewrites the backend's variables must carry it, or writes go off. See [admin-access.md](admin-access.md#writes), which says where each kind of deployment sets it. |

The primary account key is always the user's **verified email**: signing in with any allowlisted
gatekeeper that yields the same verified email maps to the same account.

For local development, set the required variables in a root `.dev.vars` file (gitignored,
`KEY=VALUE` per line); `pnpm run dev-server` loads it automatically. A minimal example:

```
ENABLE_CLOUDFLARE_LIMITS=true
PUBLIC_BASE_URL=http://localhost:8787
AUTH_GATEKEEPERS=cloudflare,google,github

# Each gatekeeper's OAuth app (client id/secret). In dev these seed the gatekeeper Workers:
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
CLOUDFLARE_OAUTH_CLIENT_ID=...
CLOUDFLARE_OAUTH_CLIENT_SECRET=...

# Platform AI Gateway used for the free tier:
CF_AI_GATEWAY=your-gateway
# The providers that are always on. An admin can turn on others on the Models tab of /admin:
CF_AI_GATEWAY_PROVIDERS=anthropic,openai,google

# Required whenever CF_AI_GATEWAY is set:
CF_AI_GATEWAY_ACCOUNT_ID=...
# Required unless the WORKERS_AI binding carries gateway traffic (see below):
CF_AI_GATEWAY_API_TOKEN=...
```

Gateway mode always requires `CF_AI_GATEWAY_ACCOUNT_ID`, plus a transport for gateway requests.
When the `WORKERS_AI` binding is present, the binding is that transport by default: its requests
are pre-authenticated in-account, so inference and cost-log reads need no API token. This is only
valid when the Gateway lives in the Worker's **own** account — binding requests can't reach
another account's Gateway, and the Worker cannot verify where the Gateway lives at runtime — so
deployments whose Gateway is in a different account must set `CF_AI_GATEWAY_USE_BINDING=false` to
opt out and route over HTTPS instead. Keep `WORKERS_AI` bound when you do: it is also what the
webFetch tool's document-to-Markdown conversion runs on, so unbinding it opts out of far more than
the gateway transport. Without the binding transport, set
`CF_AI_GATEWAY_API_TOKEN` — a token with AI Gateway Run and Read permissions so Gadgets can
execute models and report their costs (over HTTPS the Gateway may live in the Worker's own
account or a different one). Every provider, Workers AI included, routes through the same Gateway.

Which models the Gateway offers is managed on the **Models** tab of `/admin`, not in the
environment. `CF_AI_GATEWAY_PROVIDERS` names the providers that are always on, and an admin can
turn on the others there. Each model is **Enabled**, **Hidden** (out of the model pickers, still
works where it is already in use) or **Disabled** (stops working everywhere, including existing
chats, gadget model bindings and scheduled tasks). The tab also sets reasoning levels and
compaction budgets, adds models the catalog doesn't list, and tests a provider or a model with
one real request. A decision model (Clef) has only a mode there: the settings and the test
apply to language models. The tab also orders the providers, and each provider's models, added
ones among them; the pickers list them in that order, and the first enabled model is the default
for a new user or chat. A provider or model left out of an order, such as one a later release adds,
follows the ordered ones in catalog order, the added models last.

A deployment can start with Models tab settings already in place: `ADMIN_CONFIG_SEED` is a JSON
object of the admin config's model fields (`modelModes`, `addedProviders`, `providerOrder`,
`addedModels`, `modelOrder`, `modelSettings`, `defaultReasoning`, `userModelsEnabled` and
`modelsDevSuggestions`), set as a secret or a JSON var. It decides those settings until an admin
changes one of them on the Models tab. Until then, a changed seed applies on the next deploy, and
other admin settings leave it in force. The first change stores the seeded values with it, and from
then on the tab alone decides. A deployment that had a stored config before the seed was supported
counts as changed already, so a seed never overrides its admins' choices. A seed that is not a JSON
object, or that names any other field, is ignored whole and logged. Previews take theirs from the
`PREVIEW_ADMIN_CONFIG_SEED` repository secret, and fail to deploy if it is not a JSON object.

The **AI Gateway Auto Router** provider (`cloudflare-auto-router`) adds one model, **Auto**,
which has the Gateway's [Auto Router](https://developers.cloudflare.com/ai-gateway/features/auto-router/)
pick the model behind each request by its difficulty and each candidate's cost. While the
provider is on and the model enabled, Auto leads the model pickers and is the default for a new
user or chat, unless an admin moves another provider above it. It picks among the models of the
other providers that are on, from
[the Gateway's pool](https://developers.cloudflare.com/ai-gateway/features/auto-router/#models),
which can include models this catalog doesn't list. The model's settings can instead list the
models it may pick, as the Gateway names them (`anthropic/claude-sonnet-5.5`, `anthropic/*`,
`openai/gpt-6-luna`, `@cf/*/*` for Workers AI); only models of providers that are on are
accepted, and a listed model drops out of the pool if its provider is turned off. Disabling one
model doesn't take it out of Auto's pool; list the models Auto may pick to leave it out. A name the
Gateway doesn't know fails every request, so press Test after saving a list; a pass names the
model that answered. Within a chat turn Auto keeps the model its first request got, so the
prompt cache holds. It takes no reasoning level, and each chat is priced by the Gateway's log of
the model that answered. A provider that is on but has no key in the Gateway runs on the
account's Cloudflare credits (Unified Billing) unless the Gateway requires provider credentials.
Auto Router routes to Anthropic, OpenAI and Workers AI models; while none of those providers is
on, Auto is not offered.

Disabling a model or turning a provider off is not a spend control while **Users may add their
own models** is on: a user can still add a model under any provider that is on, and it runs
through the deployment's Gateway. Turn that switch off to make the listed models the only ones.
An admin session can turn on any provider the Gateway serves.

The **Web Search** gatekeeper (`packages/gatekeeper-websearch`) spends money outside these
controls. Each search spends the deployment account's AI Gateway credits, or bills the operator's
account with Ceramic, Linkup or Exa when the gateway holds that provider's key. That gateway is the one its
Worker's `CF_AI_GATEWAY` names: the instance's gateway when the deploy service installs it,
`default` otherwise, unless you set it on that Worker. The free daily allowance and top-up flow do
not apply to it. Every new deploy
installs it, and under the default mode, **Optional**, onboarding offers it switched on to every
new user. On a public server, set it to **Disabled** in the admin Gatekeepers panel unless you
accept that spend. That also stops searches in a model (below). A change applies to each
workspace when it next opens; uninstalling the Worker stops searches at once.

An admin chooses where searches run under Admin → Gatekeepers → Web Search → **Search provider**:
Ceramic (the default, $0.25 per 1,000 searches), Linkup ($5), Exa ($7), or **The model's
provider**. With the last, the agent's turns on every Anthropic and OpenAI model of the
deployment use the provider's own search tool, in the workspaces that have Web Search:

- **Cost.** The provider bills each search, $10 per 1,000 on 2026-11-24, and bills its results as
  input tokens: about 13,000 for one search on Claude (measured on `claude-haiku-5-5`,
  2026-11-24). A GPT request carries about 4,500 more input tokens whether it searches or not. The
  free daily allowance counts turns, not spend, so a free user's searches cost the platform
  whatever the model charges, five searches a request at most.
- **Who does not get it.** A workspace whose owner pays through their own Cloudflare account, a
  chat on Auto, Gemini, Workers AI or a user's own model, a gadget, and a workspace that holds
  restricted data. Their searches go to the **Fallback search provider**, billed as the first
  paragraph says. With None, which is the default, those searches fail.
- **All or nothing.** A provider account that has web search off refuses every request that
  carries the tool. Each chat that carries it then fails on every message, also when it does not
  search. A model's Test in the Models tab sends the tool for that model alone, and reads the
  saved choice at once. So test your Anthropic and OpenAI models right after you choose it, and
  choose Ceramic, Linkup or Exa if a Test fails.
- **When it applies.** A change reaches new turns within about a minute, on hidden models too. A
  chat reads the choice from the KV copy of the admin settings. A turn that is running keeps what
  it started with. So does the turn that follows it for a message sent while it ran: that turn
  runs on the model as the earlier turn resolved it, as it does for every model setting.
- **Credits.** A gateway that holds no key for the provider runs the model on the account's
  Cloudflare credits, unless the Gateway requires provider credentials. Whether a request on
  credits may carry the tool is not measured; the Test shows that too.

[`plans/built-in-web-search.md`](../plans/built-in-web-search.md) is the design record.

When using `CF_AI_GATEWAY*` in local development, start the server with
`pnpm run dev-server -- --use-workers-ai-binding` so the server has a `WORKERS_AI` binding for
the webFetch tool's document-to-Markdown conversion and for the gateway transport above (without
it, gateway traffic falls back to HTTPS with `CF_AI_GATEWAY_API_TOKEN`). If your dev Gateway
lives in a different account than the binding, also set `CF_AI_GATEWAY_USE_BINDING=false` — keep
`--use-workers-ai-binding` on, since the Markdown conversion still needs the binding.
The same flag gives the Web Search gatekeeper its own `AI` binding, which it needs for every search.

Each gatekeeper's OAuth app must be registered with that gatekeeper's redirect URI (replace the host
with `PUBLIC_BASE_URL`):

- GitHub: `${PUBLIC_BASE_URL}/gatekeeper/github/oauth`
- Google: `${PUBLIC_BASE_URL}/gatekeeper/google/oauth`
- Cloudflare: `${PUBLIC_BASE_URL}/gatekeeper/cloudflare/oauth`

See [docs/oauth-signin.md](oauth-signin.md) and [docs/ai-gateway-billing.md](ai-gateway-billing.md)
for the full list of options, the free-tier / top-up behavior, and the storage bindings involved.
