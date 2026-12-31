# Building a gatekeeper on the HTTP gate

An agent calls typed methods, such as `session.issues.list({ project: "web" })`. Each becomes an HTTP request to the gate, which holds the only credential. The gate matches it to a route you listed, checks it against the provider's OpenAPI description, sends reads, queues changes for approval, hides credentials, and reports whose data was shown.

You write four things: a **policy**, a **connection** (OAuth), a **verifier** (`canRead`), and the **classes** the Workshop calls. The session, its types, and everything else are generated or shared. Do not write a client, session methods, request validation, an approval queue or a redactor.

## 1. Pick routes

```sh
node <kit>/bin/gate-routes.ts openapi.json --list issue     # METHOD /path  operationId  summary
```

## 2. Write `src/policy.ts`

```ts
import { addTo, definePolicy } from "@gadgets/gatekeeper-http/policy";
import type { Api } from "./generated/api.d.ts";

export const policy = definePolicy<Api>()({
  provider: "Tracker",
  baseUrl: "https://api.tracker.test/v1",
  bind: ["project"],                               // what a narrow binding is limited to
  everyRead: [{ account: "binding:account" }],     // reported by every read
  redact: ["webhook_secret"],                      // hidden wherever it is
  reads: {
    "GET /projects/{project}/issues": {
      title: "Issues of {project}",
      subresources: [{ project: "path:project", issue: "response:items[].id" }],
    },
    "GET /issues/{issue}": {
      title: "Issue {issue}",
      bind: { project: "response:project.id" },    // the path does not say which project
      subresources: [{ issue: "response:id" }],
    },
  },
  writes: {
    "POST /projects/{project}/issues": {
      kind: { tag: "create-issue", label: "Create issues" },
      autoApprovable: true,
      retryPolicy: "never",
      card: ({ path, body }) => ({
        title: `Create "${body.title}"`,
        fields: [{ label: "Project", text: path.project }],
      }),
      subresources: [{ project: "path:project" }],
      overlay: {
        "GET /projects/{project}/issues": (list, { id, input }, { query }) => ({
          ...list,
          items: addTo(list.items ?? [], { id, title: input.body.title }, { page: query.page }),
        }),
      },
    },
  },
});
```

`src/generated/` does not exist on the first run. That is fine: the compiler ignores types.

**Sources** say where a value is: `path:`, `query:`, `body:`, `binding:` or `response:`, then a dotted path. `[]` is every entry of a list, as in `response:items[].id`, or `response:[].id` when the answer is a list. End one with `?` if it may be absent; without it, an answer that lacks the value is withheld. In a `bind`, `binding:` compares the binding with itself, so that route needs a `check`, and cannot have `prepare` or `encode`, which run after it, and the tests need a request it refuses in `outside`.

| Field | On | Use |
|---|---|---|
| `name` | both | What an agent calls it: `"issues.list"`. By default its tag, then its operation ID without the tag's words: `listIssues` tagged `Issues`. The compiler prints every name. Name those that read badly, and do not rename one that is in use. |
| `bind` | both | Where a route holds each value of the policy's `bind`. A path parameter of the same name needs no entry. A change cannot use `response:`: use `{ read: "GET /issues/{issue}", from: "response:project.id" }`, which asks first. A binding without the value (an account-wide one) is not limited. |
| `unbound` | both | A `bind` name the route holds nowhere, and why it may be used all the same: `{ project: "Priorities are the whole account's" }`. Without it, a binding that `project` limits is refused the route. |
| `subresources` | both | Whose access rules cover what is shown. `"everyRead"` when the account's do. For a case no path can express: `(input, response) => ["..."]`, built with `formatSubresourceId`. Objects embedded in an answer are shown too: report every kind its schema can hold. On a change: what its overlay and preview show, and what `state` reads where the policy has no read for it. |
| `waive` | reads | A field that looks like a credential and is not, with the reason: `{ "*.key": "An issue key" }`. For a map whose names people choose, `"results[].properties.*"` shows every name in it; fields under those are still checked. |
| `check` | both | Refuse what the schema allows: `(input, read, binding) => ({ refuse: "why" })`, or `({ missing: true })` for an item of another binding, answered as one that is not there. After a read, the reason is shown only beside `subresources`: the IDs it was read from, or `[]` where the rule's own cover them. Nothing has been answered yet, so what a `response:` source or a function would name is not among those: list it here. For a change it runs again before sending. |
| `slashes` | both | Path parameters that can hold `/`, such as a file path. |
| `symbols` | both | Path parameters that can hold `#`, `%` and `?`, such as a branch name. Only for a provider that decodes a path once. `..`, `\`, control characters and a value like `%2F` are refused either way. In a hook, put such a value in a `read` path with `encodeURIComponent`. |
| `text` | reads | The answer is text, such as a log. |
| `redirectTo` | reads | With `text`: hosts a redirect may lead to, as `"*.blob.example.com"`. One redirect is followed, without the credentials. |
| `headers` | reads | Response headers to pass on, such as `link`. One whose name looks like a credential or is in `redact` is hidden unless `waive` names it. |
| `providerErrors` | reads | Pass on why the provider refused. `true`: a refusal is about the items the request names. `"everyRead"`: it says nothing beyond what `everyRead` covers, though a success can, such as a search whose hits are items. Only for a route whose path is filled by values that `everyRead` names. `{ subresources: [({ path }) => [...]] }`: it is about exactly these, beside `everyRead`, from the request and the binding only, such as the account log an issue is read from. A 404 is recorded under them too, so name what holds the item, not the item. If they name nothing or throw, the words stay hidden. Not allowed where `response:` decides whose data it is. |
| `card` | changes | What the approver reads, from the request only. The gate adds the exact URL, body and files itself. After `prepare`, `card(input, { asked, state })` also gets the request as it was asked, and what it was prepared from. |
| `autoApprovable` | changes | `true`, `false`, or `(input, state) => boolean`, where `state` is what the `state` hook found. Follow the [auto-approval policy](../../.agents/skills/write-gatekeeper/SKILL.md#action-kinds-and-auto-approval) when setting this flag. |
| `retryPolicy` | changes | `"idempotent"` sends once more after a lost answer. Only for a request that leaves the same result twice. |
| `state` | changes | What the change relies on: `(input, read, binding)`, read when queued and again before it is sent. Different means not sent, so leave out fields that another waiting change may set: approving the first of two edits would refuse the second. An edit that replaces a whole text overwrites what someone wrote meanwhile: show the old text with `compare`. |
| `overlay` | changes | How each read looks while this waits. Runs where path parameters of the same name agree. Return it unchanged where the change does not show, or its `subresources` are reported there too. Without one, the agent waits for the decision. |
| `awaitDecision` | changes | `true` stops the agent's turn until the change is decided, though an `overlay` shows it. For effects that no read shows while it waits. |
| `compare` | changes | Before and after, for the preview the card opens: `{ comparison: [{ label, before, after }], subresources }`. `subresources` holds the ID of everything it or `state` read that the rule's own `subresources` do not name, or `[]`; only people who may see all of them are shown it. Its `read` gives `[hidden]` for what a read would hide. It is given the change's files last. For a page of your own, add `details`, any plain JSON, and `previewChange` returns it. |
| `refusedBy` | changes | For an API that answers 200 with `ok: false`. |
| `query` | both | Query parameters a caller may set. A change offers none unless listed. A read offers all unless this is there, and has to have it where one carries a credential or shapes the answer, such as `key` or `fields`. |
| `fixedQuery` | both | Query parameters the gate always sends, such as `{ supportsAllDrives: "true" }`. The caller cannot set them, and the card shows them. |
| `prepare` | changes | Makes the request to send from the one asked for, such as an ID from a name: `(input, read, binding) => ({ input: { path }, state })`, or `{ refuse }`. Runs once, after `check`. What it returns is held to the policy, shown, approved and sent. Return what `state` finds for that request: it is read again before sending, so leave out a field that the read hides, or waive it there. It can use only the policy's reads. Each is sent, limited, checked and hidden as that read's own rule says, and reported under its `subresources`. `state` reads the same way here. The request as asked for has to fit the API's description too: where an ID is a number and a caller may give a name, describe both in an overlay. |
| `encode` | changes | Writes the JSON body from the one asked for and its files: `(body, files) => ({ ...body, modules })`. Ask with `session.request({ route, body, files })`. Has to give the same every time, so no date or random ID. The schema and the size limit apply to what it returns, and the card shows that, with a file's contents named where a field holds nothing else. A `body:` field in `bind` is looked for in what `encode` wrote, and `autoApprovable` is given that body. `subresources` cannot name one, and `check` gets the body as it was asked for. |
| `unsent` | changes | Text fields for `check` alone, such as `{ confirm: "The project's name" }`. The card says "Checked, not sent". |

**Tenants.** Tracker's IDs are unique across its accounts. Where a provider's are not, start each with the account, as in `{ account: "binding:account", issue: "path:issue" }`, or an observer cannot tell whose `issue/42` it is.

**Lists.** In a `bind`, `response:items[].project.id` holds every item of a page to the binding, and an empty page passes. Write `[*]` for a list one item belongs to: `response:items[].teams[*].id` needs one of the item's teams to be the binding's, so an item with no team is refused.

**Cards.** The gate adds the exact request. If a release changes the policy so that the same call would send something else, the waiting change is refused and has to be asked for again. The card still has to say in labelled fields who is paged, mailed or given access, since an ID deep in a body is easy to miss. When the request holds only an ID, `compare` can show whom it affects.

**Text that acts.** Some providers run what a text field says: a slash command, a closing keyword, a mention that notifies. If one can do what another route would ask approval for, refuse it in `check` or do not auto-approve it.

A pattern for the text as written is not enough. Providers clean text up before they read it: GitLab drops `\r`, so `/\rapprove` runs `/approve`, and others drop zero-width characters, decode `&commat;` to `@`, or fold look-alike letters. So have `autoApprovable` say yes only to text that holds none of the characters a command needs (`/`, `@`, `#`, `&`) and nothing in `/[\p{Cc}\p{Cf}]/u` but `\n` and `\t`, compared after `normalize("NFKC")`. The rest waits for a person. Test it with each of these.

**Several sources.** A name can take a list, and all have to agree. A change that can move an item needs both where it is and where it goes: `{ project: [{ read: "GET /issues/{issue}", from: "response:project.id" }, "body:project?"] }`. When the body names the item, `with` fills the path: `{ read: "GET /services/{id}", from: "response:team.id", with: { id: "body:service.id" } }`. The source in `with` has to name one item: a list of several is refused. A read that needs a query parameter has to fix it in `fixedQuery`.

**Several kinds of binding.** One policy serves the kinds that narrow each other, such as a project and its issues. Services with nothing in common, such as mail and files, need a policy and a compile each: `undefined` limits nothing, so a mailbox binding would reach every file. Put every name in `bind`, and give each class only its own, with `undefined` for the rest. A binding is refused every route that does not hold its names, and the compiler lists them. Read that list.

**Searches.** `bind` checks the entries of an answer, not its count. If the query can name another project, refuse that in `check`. A count beside the entries tells of other projects too: parse the query strictly, or do not offer it.

A hook's `read(path)` takes a path under `baseUrl`. Put values in with `encodeURIComponent`. A 403, 404 or 410 there refuses the request as "no such item", so nobody learns whether it exists. Any other failure is an error. To go on after one that is not there, such as to try a second kind of item, catch it where `error.name === "NoSuchItem"` and throw the rest again.

Where a rule binds by `response:`, only the answer says whose the item is. One too large, moved, or not JSON is then refused as "no such item" too, since anything else would say that it exists. A 400, 401, 422, rate limit or outage keeps its status, without the provider's words.

Bind to permanent IDs. If the paths use a name that can move to another resource, hold the ID too and add `pin: { repoId: { read: "GET /repos/{owner}/{repo}", from: "response:id" } }`.

## 3. Compile

```sh
node <kit>/bin/gate-routes.ts openapi.json --policy src/policy.ts --out src/generated --session TrackerSession
```

It fails until every route exists, every credential-like field is redacted or waived, every source exists in the description, and every change has its decisions. Fix the policy, not the output. Where the **description** is wrong, correct it in an [OpenAPI Overlay](https://spec.openapis.org/overlay/latest) and pass `--overlay overlay.json`:

```json
{ "overlay": "1.0.0", "info": { "title": "Corrections", "version": "1" }, "actions": [
  { "target": "$.components.schemas.Issue.properties", "description": "Sent, not described", "update": { "project": { "type": "object", "properties": { "id": { "type": "string" } } } } }
] }
```

What you write in a `summary` or `description` there reaches the agent whole, while the API's own is cut to a sentence or so. Use it for what the API leaves out: the shape `check` insists on, or a value that is refused.

A field marked `readOnly` is refused in a request even where the schema requires it: clear the mark on one that callers send, such as the `id` of a reference.

Generated. The session's files come from `forge/plugin/index.ts`, a standard `definePlugin` Forge plugin.
The command runs it in its own process on what `parse()` from `@cloudflare/forge` returns, so there is
no plugin to build:

- `caller.ts`: the session class, with a group for each tag. Return it from `startSession()`.
- `session-types.ts`: its types as text. Return it from `getTypeScriptTypes()`. `session.d.ts` is the same, to read: check it as an agent would.
- `api.d.ts` types the policy, `routes.ts` goes to the gate, and `testing.ts` is for tests only.

A method takes path, query and body fields as one object, by the API's own names. One that `bind` compares with the binding may be left out where the binding fixes it, and is filled in; another value is refused. This does not cover a source with `?`, one inside a body's field, or one a check reads. A read answers `{ data }`, with `headers` if the policy passes some on. A change answers `{ queued: true, actionId, repeated }`. A refusal throws.

## 4. Test

```ts
import { test } from "vitest";
import { createGateSecurityTests } from "@gadgets/gatekeeper-http/testing";
import { policy } from "../src/policy";
import { routes } from "../src/generated/routes";
import { testing } from "../src/generated/testing";

const cases = createGateSecurityTests({
  policy, routes, testing,
  binding: { account: "acme", project: "web" },              // every value set
  samples: { "POST /x": { body: { kind: "a" } } },           // where the schema is not enough
  respond: path => path.startsWith("/issues/") ? { ... } : undefined,  // answers any GET, hooks' and reads' alike
  reports: { "GET /pages/{id}": [{ answer: { ... }, ids: ["page/1", "user/2"] }] },  // for a function in subresources
});
for (const { name, run } of cases) test(name, run);
```

They cover refusals, credentials, reported IDs, bounds, comparisons, queueing, duplicates, stopped turns, reconnects, crashes and lost answers. They cannot tell whether your policy is *right*. A read with a function in `subresources` fails until `reports` holds answers that make each function find something, and every ID each answer shows beside `everyRead`. Work those out from the answer, not from what the function returns, and give one answer for each kind of object it can hold.

They open the gate without a branch, so run `branchHarnessCases` from `@gadgets/gatekeeper-kit/testing` on your own facet: it shows whether `startSession` passes the branch on.

Test by hand: `canRead`, each `check`, and what an overlay shows.

If a case fails, the policy is wrong or the test lacks a sample. Do not remove cases.

## 5. The classes

```ts
import { TrackerSession } from "./generated/caller";
import types from "./generated/session-types";

@validateRpc()   // from capnweb-validate, on every class the Workshop calls
export class TrackerGatekeeper extends DurableObject<Env, Props> implements Gatekeeper<TrackerSession> {
  readonly #gate = createHttpGate({
    policy, routes, storage: this.ctx.storage, vendorId: "tracker",
    binding: { account: this.ctx.props.account, project: this.ctx.props.project },
    connect: () => this.#account().getConnection(),
  });
  async startSession(queue: RpcStub<ApprovalQueue>, branch?: BranchView) {
    return new TrackerSession(await this.#gate.open(queue.dup(), branch));
  }
  applyActions(branch: BranchView, actions: number[]) { return this.#gate.applyActions(branch, actions); }  // and the git cache, for a push
  stageActions(branch: BranchView, actions: number[]) { return this.#gate.stageActions(branch, actions); }
  rejectAction(action: number) { return this.#gate.rejectAction(action); }
  async getAutoApprovableActions() { return this.#gate.autoApprovableKinds(); }
  async getGadgetUi() { return PREVIEW_UI; }      // only with a `compare`
  readonly #verify = observerAccessVerifier<VerifierApi>({ hasCollectionAccess: (verifier, ids) => verifier.canRead([...ids]) });
  verifyObserverAccess(observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[], subresources: string[]) { return this.#verify(observers, subresources); }
  async getHistoricalSubresources(): Promise<string[]> { return []; }
  revertAction(action: number) { return this.#gate.revertAction(action); }
  async addObserver() {}
  async removeObserver() {}
  async getTypeScriptTypes() { return types; }
  // describe() is yours, with `tsType: "TrackerSession"`: see `Gatekeeper` in @gadgets/workshop-shared/gatekeeper.
}
```

Create the gate once per Durable Object, never per session. `binding` needs every name in `bind`, `pin` and `everyRead`; `undefined` says this binding is not limited by it. A missing name throws.

Callers get fixed text when a hook or the sign-in fails. `explain(response)` is the exception: it returns the provider's own words for why a change failed, which the gate adds to its message for routes and custom actions. It is not asked about a change that was queued as needing no approval: the Workshop logs why that one failed, and a log must not hold what a provider answered. It cannot change whether the change happened or may be sent again. Everyone who can see the action reads them. Use `onError` to log a fixed event with sanitized metadata only. Inspect errors only in tests with fake data.

A session ends when it is disposed. `open(queue, branch, { deadline, signal, generation })` ends one sooner, for a script with a time limit: past `deadline` (milliseconds since 1970) or once `signal` aborts, it starts, shows and queues nothing, which is checked again right before a change is submitted. `generation` keeps it to the sign-in it was started under.

**`connect()`** runs in the account's Durable Object and returns one reading of the stored credentials. `baseUrl` has to be `https`:

```ts
{ generation, headers: { authorization: `Bearer ${accessToken}` }, secrets: [accessToken], baseUrl? }
```

`generation` changes on each connect and disconnect, never on a token refresh. `CredentialCoordinator` in `@gadgets/gatekeeper-kit/credentials` keeps it (give it `discardMint`, or a refresh that a disconnect overtakes leaves a live token; leave it out where revoking one token ends every sign-in of that person, as at Google), and `oauth-client` and `connect-completion` do the OAuth flow. Return `null` when there is no sign-in. `headers` also holds whatever the API requires on every request, such as a version. Revoke a grant that a failed connect leaves behind.

To say why there is no sign-in, throw `NotSent` with the reason: `session.request()` throws it on, and throws `Refused` for anything wrong with the request. Any other error is replaced by a fixed message. A `fetch` of your own gets the reading that each request is sent under as its second argument, so it need not mark requests with a header. For a redirect to another host that has no headers or secrets.

**`canRead(ids)`** is the observer's own account answering for each reported ID, in order. Parse it with `parseSubresourceId`. Refuse an ID of another account. Return `false` only for a definite no (404, or a 403 that is not a rate limit), and throw on anything else. Ask the narrowest item in the ID: access to a project does not show access to a confidential issue in it. If the provider shows an item to anyone, answer for it without needing the observer's sign-in to work, or one expired account blocks the read for all. Refresh the token on a 401 before you decide, and keep answers for a few minutes (`KvTtlCache` in `@gadgets/gatekeeper-kit/cache`): every read asks again, once per ID.

## 6. Changes one route cannot express

A git push, a page read and then written back, a change to something not created yet, or one to undo. Give `createHttpGate` an `actions` map. They wait in the same queue as the routes, with one order, one approval and one cascade.

```ts
actions: {
  append: {
    kind: { tag: "edit-page", label: "Edit pages" }, autoApprovable: true, delivery: "await-decision",
    describe: ({ id, text }) => ({ title: `Append to ${id}`, implementsRevert: true, ...buildDescription("Adds text.").verbatim("Text", text).finish() }),
    async apply({ id, text }, gate) {
      const { body, version } = await gate.read(`/pages/${id}`) as Page;
      await new WikiSession(gate).pages.update({ id, body: body + text, version: version + 1 });
      return { action: { id, text, before: body } };  // kept for revert
    },
    async revert({ id, before }, gate) { ... },
  },
}
```

- `session.submit(read => ({ kind: "append", payload }))` queues one. `session.pending()` lists those waiting, to lay over what a read shows: gate reads leave them out. Skip one whose `generation` is not that of the connection you read with: it can no longer be approved.
- `gate.request` in a handler sends one of the policy's change routes now, with its bounds and `check`. A generated class takes `gate` as its session.
- It throws `SendFailed`: `refused`, `not-sent` or `unknown`. Left alone, that settles the change. After one step has worked, any failure settles it as unknown. The gate waits up to 30 seconds for requests that a handler left running. One that fails then fails the change, and one with no answer makes it unknown. Throw `Retry` only when the handler put everything back or can find it again.
- `recover(payload, gate, ctx)` is asked what became of a change cut short: at once when `apply` throws an unknown outcome, or on the next approval after a crash. It only looks, and answers `{ outcome }`:
  - `applied`: all of it happened. Add `action`, as `apply` returns it, so undo works.
  - `not-applied`: none of it happened and none still can. It waits again, and the next approval sends it.
  - `unknown`: final. Someone has to check and deny it.
  - Throw if the provider cannot be asked now. The next approval asks again.
  - Without `recover`, or after a reconnect, such a change is `unknown`.
- `identity(payload)` says what makes two the same change, such as `{ id, text }`. `submit` then refuses one while an earlier same one may have happened: it is being sent, has no known outcome, or was never confirmed by the Workshop. Denying that one clears it. Leave out what is live, since the change itself may have altered it. One that is only waiting is yours to find in `pending()`.
- `submit(read => ({ kind, payload, files }))` takes files as `{ name, type, bytes }`. The gate stores them, and deletes them once the change cannot be sent again: applied, refused for good, denied, or left unknown. `describe` and `apply` get them from `gate.files()`, each with its SHA-256 as `digest`. Show them in `describe`: the gate adds nothing to a custom card. `session.pending()` lists them without their bytes, and `session.files(actionId)` reads those of one it lists, for a preview. `limits.maxActionBytes` allows more than a request can hold.
- `request` and `SendFailed` carry the provider's `response`: its status, the headers a rule passes on, and the bytes of a text or a refusal, always without credentials. Keep a refusal's text out of what you throw: a message stays on the action. That of a change that needs no approval is replaced, since the Workshop logs it: only what the gate says itself is kept, a `NotSent` reason of `connect` or `fetch` included, so never quote the provider there.
- `reject` can read but not send, since nobody approved what it would send.
- A raw `fetch` in a handler is outside every bound. The sign-in says which account it is sent to, not which item: `binding` limits only `gate.request`. Before each such request, look up what the item belongs to and refuse one outside `binding`. It also has to use `ctx.fence.generation`'s credentials, and throw `ActionOutcomeUnknownError` when an answer is lost.
- `session.observe({ title, description, subresources })`, with `[]` where the policy's `everyRead` covers all it read (a read of one project still needs its ID if `everyRead` names only the account), reports a read made beside the gate, such as of a log or a git pack. Call it before showing any of it.
- `session.readTogether(async gate => ({ report, answer }))` makes several reads one report, for a wrapper that reworks an answer, such as storage markup into Markdown. Pass `gate` to the generated class inside it.
- `revert` runs under the sign-in that made the change; after a reconnect it is refused. One cut short, or that throws an unknown outcome, is not run again. Throw `Retry` when nothing happened.
- An action no read shows needs `delivery: "await-decision"`.

## Waiting files and upgrades

The gate keeps the files of a waiting change in its Durable Object, apart from the change's record.

- A route change holds up to `limits.maxBodyBytes` (5 MiB unless set), a custom action's files up to `limits.maxActionBytes` (the same unless set), and either up to `limits.maxFiles` files (20 unless set).
- All waiting changes together hold ten times `maxBodyBytes`, or twice `maxActionBytes` where that is more. A change over that is not queued. Its caller gets a general message, and has to wait until others are decided.
- Files are deleted once the change is applied, refused for good, denied, or left unknown with no `recover` to ask. What a submission cut short leaves behind, or a kind the release removed, goes when a change is asked for more than an hour later.
- A waiting change whose files are gone, or no longer match what was approved, is never sent.

A release can meet changes that an earlier one queued. None is dropped without a word, and none is sent as something else:

- A route change is sent only if the release would still send the same request. Otherwise it is refused, and says to ask for it again. So is one from before the gate kept a digest.
- A kind the release removed is refused by name, and denying the action clears it.
- The gate does not read files a gatekeeper stored itself. For an action queued with those, `gate.files()` gives `[]`: have `apply` send nothing and throw `new SendFailed("refused", "Its file is from an earlier version. Upload it again.")`. Any other error would let the approval be tried again. Delete the old store's keys in the release that stops reading them.
- A gatekeeper that had a journal of its own must set the gate's counter past that journal's last ID before the first change is asked for: `if (kv.get("http-gate:nextActionId") === undefined) kv.put("http-gate:nextActionId", nextOldId)`. **Without this, approving an old card sends whichever new change took its ID.** With it, the Workshop closes an old card as no longer held when it is approved. Say so in the release notes, since those changes have to be asked for again.

## Markers in what an agent sends

A read shows `[hidden]` for a withheld value, and `waiting-for-approval-N` for the ID of something not created yet. A change is refused when a path segment, query value or body value is exactly one of these, since it would overwrite or name the wrong thing. Text that contains one is fine, and reads are never refused for it.

## Known limits

- The compiler looks for credentials in what a schema reaches through `$ref` and the usual keywords. One reached only through `discriminator.mapping` or `$dynamicRef` is not searched: name its fields in `redact`. Fields whose name looks like a credential are hidden either way.
- A change that may have happened blocks the same change only in chats that can see it. Another chat can ask for it again. That is a new change under the usual approval rules, so one that needs no approval can repeat an effect that already landed.
- A provider has 60 seconds to answer. A handler's own `fetch` has no such limit, and later approvals wait for it.
- The gate sees a request that a handler left without `await`, but not one inside a helper, or a `Promise.all`, that nobody awaits. Await each of them. One left behind with `then(done, failed)` looks awaited, so its late failure counts: use `catch`.
- `Retry` is taken at its word about answers the handler could have seen. After requests sent together, wait with `Promise.allSettled` and undo what landed before throwing it.
- A comparison hides fields by the read they came from. What `compare` writes out in its own words is not searched.
- A change is `repeated` when the latest one waiting for its exact path is the same. `POST /items/1/close`, then `/open`, then `/close` again gives two cards, and the item ends open: nothing says the two paths are of one item. Approve or deny the first two before asking again.
- A read leaves out a waiting change whose `state` no longer holds or cannot be read, since approving it would send nothing. Checking them adds at most 10 requests to a read, shared by its changes, and none where `state` reads the same path as the caller. Changes past that are left out too. The read reports whose items `state` read either way, by the policy's own rules for them. If a change is sent while a read is under way, the provider is asked again. A change whose request a new release or a new header would alter, or that now needs a person's approval and was queued without one, is left out as well.
- A change is sent only if the request is still the one that was queued: method, URL, headers, body and files. Headers that hold a value from `secrets` are left out of this, so list every credential there. A header that `connect` makes new each time would refuse every change.
- The generated method of a route with `encode` describes the body `encode` writes, not the one it takes.
- That covers a route's change. A custom action can send several requests, or build one from what is live, so what its `apply` sends is not compared with what was approved.
- A change too large for Durable Object storage is refused before it is submitted, with a general message.
- A generated method sends no body when every field of an optional one is left out. Where the API tells `{}` from no body, ask with `request({ route, body: {} })`.

## What this does not do

Write these as ordinary TypeScript beside the gate, reported with `observe`, with the kit's modules: webhooks (`hook-registry`), Git (`git-transport`), binary or streamed answers, GraphQL, answers over 10 MiB, and one method that makes several calls.
