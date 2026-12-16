# EmDash for Gadgets

This Worker connects a gadget to one [EmDash CMS](https://emdashcms.com) site. It exposes typed capabilities for editing, publishing, media, layout, schema, moderation, administration, transfers and selected plugin tools. See the [session types](src/types.d.ts) for the calls and the [operation map](../../plans/emdash-gatekeeper.md#operation-map) for the corresponding provider features.

## Connect a site

1. Choose **EmDash** in Workshop. Enter the HTTPS site origin, such as `https://news.example.com`. The dashboard and MCP endpoint URLs also work.
2. Leave the token blank to sign in on the site. Check **OAuth permissions** to request additional access at the same time. Alternatively, enter a personal access token from your EmDash profile. The site's user role and scopes still apply.
3. Choose the smallest resource that covers the task. A **Collection** allows translation, duplication and trash management across locales. An **Entry** binds one existing article or page by ID. A **Media folder** lets you upload, list and read current members. Moving a file out of the folder ends that access. Editing, replacing or deleting a file requires an **Asset** or **Media library** grant because EmDash cannot check folder membership atomically on those writes.

Use **Connect new account** to keep separate grants for one site. Workshop shows the site host and a stable identifier for each connection. Expanding or reconnecting one grant leaves the others unchanged. If EmDash grants none of the requested additions, Workshop keeps the existing connection.

Only a **Schema** binding can delete a collection. The account needs draft access to confirm that the collection and its Trash are both empty. EmDash cannot make these checks atomic with deletion. If deletion fails after dispatch, inspect the collection and its relations for partial changes before retrying. Approval lists the relations, link counts and fields the deletion can remove, including reference fields in other collections. The gatekeeper checks them again before deletion. If the account cannot list relations (which requires admin scope for bearer tokens on EmDash 1.7.1), delete the collection in the EmDash dashboard. Removing a byline requires the **Bylines** directory. Deleting the last locale variant removes its credits and clears primary bylines across the site, including published entries. A **Site** binding covers editorial work. Schema management, moderation, administration, transfers and plugins have separate bindings. Choose up to 50 plugin tools by their complete names. Use `list()` for summaries and `getTool(name)` to read one selected tool’s input schema before making a call. Tools without an input schema or with a schema over 96 KiB are unavailable. A changed or missing tool is marked as needing reselection. Other selected tools remain available.

EmDash 1.7.1 sends every enabled MCP tool and its schemas in one response, including built-in tools. The full response must fit within **2 MiB**. Search, paging and the 96 KiB input schema limit apply after the catalog loads. If it exceeds the response limit, ask the site administrator to disable unused tools or simplify their schemas.

| Example binding | Example resource URL |
| --- | --- |
| Editorial site | `https://news.example.com/_emdash/admin` |
| Collection | `https://news.example.com/_emdash/admin/content/posts` |
| Article | `https://news.example.com/_emdash/admin/content/posts/{entryId}` |
| Localized menu | `https://news.example.com/_emdash/admin/menus/main/en` |

Use the picker to generate binding URLs. They identify resources to Workshop and can differ from the site's dashboard routes. The 26 resource types appear on 20 cards. For example, the collection picker can select either one entry or its collection. Types share a picker only when they request the same scopes. Each binding still grants just the selected resource.

Open a collection to browse its entries. Search matches the titles and IDs on each page, including renamed drafts. Choose **Load more** to search additional pages. An author or contributor without schema access can enter the exact collection slug or paste a binding URL. **Collection and Collection Model grants follow the slug**, including a replacement collection using that slug. EmDash does not support a collection ID check on writes. Earlier ID-pinned grants remain read-only. Use an Entry link to bind a specific ID. An OAuth user with only content:read can review a published entry. Entry changes require content:write. Similarly, media:read allows browsing and reading the selected media resources. Editing them requires media:write. EmDash accepts an ID or a slug when it saves content. Its revision token cannot guarantee which entry receives a write, so open an entry through its collection to edit or publish it. Without schema access, only unscheduled drafts are editable. Field edits then require approval and a draft with no other translations, including in trash. EmDash checks the writer’s ownership and permissions.

Workshop requests the permissions for the selected card. If you connect all resource types, this includes administration. Workshop limits new bindings to the selected types and respects narrower scopes returned by OAuth. Use OAuth to expand an OAuth connection. Workshop cannot check that a personal token retains OAuth write access. To switch to a personal token, reconnect explicitly or connect a separate account. Workshop tests personal tokens with reads for existing and requested resources before expanding access. Use OAuth or a separate account to add plugin tools because EmDash has no read that verifies permission to call them. The site enforces its own token scopes on each call. Adding a card can open a new consent flow. If another grant is confirmed while that window is open, Workshop refuses an expansion that would remove access. Adding a card requests and preserves all existing OAuth permissions, including optional permissions and partial grants such as schema:read without schema:write. To remove permissions, reconnect explicitly. Reopen permissions to include the newly confirmed resources.

To add permissions while keeping existing bindings on a connection that cannot verify your identity, close the reconnect window and select **Connect new account** in Workshop. EmDash 1.7.1 generally requires admin scope to identify the user with a bearer token. The reconnect form explains whether existing bindings will need replacing.

After Workshop confirms an OAuth reconnect, it asks EmDash to revoke the previous grant. Disconnecting asks EmDash to revoke the OAuth access and refresh tokens before Workshop removes the account. If the site is unavailable, revoke the grant there. Manage personal access tokens in your EmDash profile.

On OAuth reconnect, the permissions selected last time are checked by default. You can change them before continuing. Workshop activates the new credentials only after it confirms the handoff. The site stays fixed. When EmDash can return a stable user ID from `auth/me`, the same user can continue using existing bindings. A different user, or a token without access to that ID, needs fresh bindings. Reconnect never transfers pending actions or cached results to the new credentials.

## Edit an article

With an entry named `article` opened through a collection, pass the revision you read back to EmDash when editing. Combine compatible changes in one update per revision. Wait for a decision and read the saved entry again before the next change. Re-read and reconcile on a revision conflict. Use Portable Text arrays for lossless edits, REST calls, and sites without schema discovery. Markdown input requires the MCP content tools. References, custom creation dates, byline changes and clearing a slug use REST.

```ts
const before = await article.read();
if (!before.revision) throw new Error("Draft access is required.");
await article.update(before.revision, { fields: { title: "An editor's guide" } });
const preview = await article.compare();
```

Open an entry through its collection to restore a revision, search the site’s mention directory, start, reply to or change editorial threads, reattach anchors, move it to trash, cancel a scheduled publication, acquire or release an edit lock, read or change term assignments, edit shared reference links, or change publication status. EmDash can resolve term requests by slug and omits the resolved entry ID from its response. Use the name and locale returned by listMenus() when opening a menu. Direct Menu, Section and Widget Area grants are read-only. EmDash writes by name or slug, so use Layout to edit or delete these resources. Rebind direct section links after a rename.

Acquiring an edit lock always requires approval. EmDash can replace a lock held by another chat or browser on the same account. Explicit takeover can also displace a different user. Only the chat that holds the current lease can release it through this binding.

Pass a field slug to `references(field)` to read only one selection. With schema access, references() follows the remaining pages up to EmDash’s 1,000-link limit per field. Replace only selections marked complete. Publishing or restoring a revision can replace shared references across translations. Wait for a decision before reading those fields again. While a restore is pending, the editing chat must also wait before reading or comparing the entry and submitting revision-based changes. Restoring requires schema read access. To cancel a publication, wait for the schedule to be saved. Workshop checks the time again before cancelling. EmDash can still cancel a simultaneous reschedule because it accepts no time precondition. An existing schedule can publish the restored draft without another approval. Workshop shows the scheduled time and requires a fresh decision if it changes. Workshop checks the collection’s revision settings and looks for intervening edits immediately before restoring. When a restore would replace live links, Workshop checks the full affected selections and refuses the restore if EmDash cannot supply them. EmDash cannot check the expected revision as part of the restore itself, so a simultaneous edit can still be overwritten. Replacing references requires approval because replacing the visible selection can also remove links to trashed entries. Replacing bylines requires approval because EmDash can remove credits that have no translation in the entry’s locale.

Rebuilding search requires approval. EmDash drops the existing search index before repopulating it. The collection can disappear from public results until the rebuild succeeds.

Each call to `advanceMediaIndex()` requires approval. EmDash can advance pending collection deletions and permanently drop their content tables before indexing media. Review `collectionDeletions(state)` for pending, leased and retry jobs first. Omitting the state lists failed jobs. Use the collection slug to identify a job and its ID to retry it.

Use Maintenance to call `usage(assetId)`. EmDash requires admin access because the results include references from across the site, including drafts and site settings.

A direct Taxonomy grant reads the definitions and terms in one family. Open the family through Taxonomies to change it. Pass the locale returned by read() to update(). Labels apply only to that locale. Hierarchy and collection assignments apply to every locale.

Search returns only published entries. Use `collection.listEntries({ status: "draft" })` for drafts.

Use `compare()` on collections that support revisions. After an edit is applied, read the saved entry again before publishing or scheduling. A revision beginning with `preview:` cannot identify the saved draft, since EmDash may reread a newer edit before returning the response. A review chat previews its own pending drafts, edits and list changes. Other chats see the stored content until the change is staged for the workspace or approved. Search indexing, generated values, plugin output and transfer progress require a response from the site. Rejection discards the pending change. EmDash has no universal undo operation.

Duplicates and new translations appear after EmDash copies the stored source row. Before yielding for approval, keep the provisional ID from `await entry.getId()`. In a later session on the same binding, use `collection.getEntry(id)` and read the saved entry to get its permanent ID. A duplicate has a generated title and slug. A translation inherits shared fields and, by default, the source credits. Creating a translation preserves the group’s terms and references. To change those selections, read them after creation and pass the expected IDs to `setTerms()` or `update()`.

## Actions that need a decision

- Creating a collection requires review. EmDash can finish a pending deletion at the same slug and remove the old table and shared records even if creation fails.
- Posting a visitor comment requires review and explicit OAuth content:write or admin access. Personal tokens do not expose their scopes, so use the site’s form with those connections. The author name, email, and text are supplied by the caller. A site can publish the comment immediately. If it requires a browser submission, use the site's own form.
- Publishing, replying to editorial threads (which may email participants), changing deployed redirects, replacing menus and executing imports require review. Replacing a taxonomy’s collection list also requires review because EmDash hides links to deleted collections. EmDash checks the revision when setting a schedule. Later edits can go live at the scheduled time. Restoring a trashed entry returns it to an unscheduled draft.
- A binding retains the latest 100 settled plugin calls. Successful calls with output over 128 KiB report omitted output. An expired result leaves the outcome unknown. Check EmDash before repeating a call.
- Run `analyze()` without choices until `status()` reports `planned`. Read `plan()` and compare the package and destination values in `settings.title` and `settings.tagline`. Submit any author mappings or settings in a separate `analyze({ planDigest, choices })` call using the digest from that read. Workshop verifies the complete plan against its digest before showing it. If they disagree, read the plan again. Replacing choices requires approval because EmDash resets omitted values to defaults. Include every choice you want to keep. Reread `plan()` for the new digest and request fresh approval before executing. Workshop checks the plan digest again before applying choices. EmDash has no atomic precondition for saving choices, so concurrent editors can still overwrite one another.
- A `planned` import at stage `reserve` has already entered execution. Continue with `advance()`. Workshop compares the frozen package and plan with the digests approved for execution before every step. If EmDash reserved a different plan, or the import started on another binding, reread `plan()` and review the mappings and settings. Submit `advance({ packageDigest, planDigest })` for fresh approval only if that plan is intended.
- A plugin call or transfer step needs a response before work can continue. For a plugin call, save `await call.getId()` before yielding. On the next turn, use `await tools.getCall(id).result()`. For a transfer, save its `getId()` result before yielding. On the next turn, reopen it with `getExport(id)` or `getImport(id)` and read `status()`. If `nextRequestInMs` is positive, wait that long before submitting another step. Workshop remembers the last step’s deadline across turns on the same binding and connection. Repeating the call would create another action.
- Duplicate entries have no history or terms to read until EmDash creates them. After replacing a menu, wait for EmDash to assign item IDs before addressing individual items.

## Provider behavior

For a block type, combine field and metadata edits in one update. Wait for a decision on field edits or activation and read the block again before making another change. Activation approval includes the target version’s fingerprint. The gatekeeper rechecks it before sending the request. EmDash only checks the active fingerprint atomically, so avoid concurrent edits during activation.

- The Worker uses [MCP](https://docs.emdashcms.com/reference/mcp-server/) with dynamic OAuth registration and PKCE. A REST-only site can connect with a personal token. Markdown reads, revision history, bylines, some translation and menu operations, and plugins require the corresponding MCP tools.
- The [REST API](https://docs.emdashcms.com/reference/rest-api/) supplies additional routes, conditional list edits and binary transfers. An ambiguous write is never replayed on a different transport. Check the site before resubmitting an interrupted write. Operations without an atomic precondition can race with edits made in EmDash.
- Creating an import, uploading its files and analyzing it require `transfer:analyze`. With only `transfer:execute`, use an existing staged import. An administrator can grant only `transfer:analyze` to stage imports. With MCP enabled, request one-time approval in EmDash to execute each plan. Without MCP, execution requires `transfer:execute`.
- Transfers require explicit source and destination access. When status is `awaitingReview`, an administrator reviews the request on the site. Resume the same operation after approval with the MCP connection that requested it. Workshop uses REST directly when the current OAuth grant covers that transfer step. Otherwise it looks for the MCP tool and falls back to REST only when the endpoint or tool is absent. If MCP discovery fails temporarily, retry the pending step. When plugin schemas exceed the catalog limit, Workshop can call the built-in transfer tool directly. Downloading a package still requires download access. Visitor challenges and decisions on transfer approval requests stay with EmDash.
- Import and export manifests are limited to 8 MiB. REST plan reads and analysis responses allow an 8 MiB plan plus 64 KiB for the operation and response envelope. If a successful analysis exceeds this allowance, Workshop checks the saved operation and reads the current plan within the same limit. When status() reports planResponseTooLarge, check plan() again before reducing the package. Another administrator can replace the plan. A verified plan above 8 MiB reports `plan_too_large` even if its response fits. Workshop rechecks the plan digest, size and blockers before starting or resuming an import. For one-time approvals without permission to read the plan, use a binding authorized to read the same import. Review `plan()` there and obtain the verified bytes from `canonicalPlan()`. Pass those bytes unchanged to `execute(packageDigest, planDigest, bytes)` on the execution binding. Approval alone does not grant plan access. Workshop checks the size and hash locally, keeps only the verified digest and lets EmDash check the stored blockers. The summary from `plan()` cannot replace this file. Other queued files are limited to 16 MiB, with 64 MiB total per binding. Uploads to a folder use multipart so EmDash saves the ready file and its folder together. The site's request limit must also accommodate the multipart headers. Uploads to signed storage targets carry no site credentials. If a submission loses its reply, the Worker asks Workshop whether it holds the action and keeps the file until the outcome is known. Before creating an import, check the limits returned by `transfers.capabilities()`. The value of `limits.maxBlobBytes` includes both the site and Workshop limits, even for streamed uploads.
- Collaborators must prove access to the observed resources on the same site. Sensitive information such as administration data, transfer packages and plugin responses remains private to the connection owner.

## Development

Workshop and the release manifest discover the Worker from its generated Wrangler configuration. Installation needs no static client credentials. From the repository root, run

```sh
pnpm exec vp run -F @gadgets/emdash-gatekeeper build
pnpm --filter @gadgets/emdash-gatekeeper test:run
pnpm --filter @gadgets/emdash-gatekeeper test:workerd
node --test scripts/release/manifest-lib.test.ts
```

The package's default test task and `test:run` both run unit tests and the Cloudflare Vitest workerd pool. Use `test:workerd` to run just the pool. It applies the RPC validators to the real Worker and supplies fake EmDash HTTP, OAuth and MCP responses. These tests require local sockets. No live site or deployment credentials are needed.

### End-to-end test with a local EmDash site

```sh
pnpm --filter @gadgets/integration-tests test:emdash
```

This opt-in test installs EmDash 1.7.1 and Astro in a temporary directory, starts a disposable SQLite site on loopback, and runs Workshop and the gatekeeper in workerd. It needs registry access and local sockets. The harness routes one test hostname to the local CMS and forwards its real REST and MCP responses. The runner removes the site and its test token on exit.

Workshop checks the permissions requested for Users, connects the Collection and Media cards separately on the same site with a personal access token and verifies that adding Users takes effect only after handoff. It then uses the collection picker and installs a gadget bound to the posts collection. The test opens two review chats and checks that only the editing chat sees its preview and that both see the approved title. It also checks rejection, publication, refusal of an anonymous comment with a personal token, and a competing edit. It reads the CMS independently and checks the MCP calls and Workshop action log. Browser OAuth and hosted routing are outside this test.
