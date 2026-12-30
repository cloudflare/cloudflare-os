# Google gatekeeper

One Worker for sign-in and ten kinds of resource. `README.md` covers setup, limits and log events, and `plans/google-gatekeeper.md` is the design record: what Google was seen to do, and why the code is built this way. Read its section on a product before changing how that product writes.

## Source map

`src/google.ts` holds the HTTP entry point, `GatekeeperVendor`, the `UserAccount` Durable Object (credentials, grants, collaborator checks) and `GatekeeperUserImpl`, whose `getGatekeeperClassFor()` turns a resource URL into the class that serves it.

| Product | Durable Object, sessions | Google client | The rest |
|---|---|---|---|
| Gmail, Google Group | `gmail.ts`, `gmail-group.ts` | `google-api.ts`, `cloud-identity-api.ts` | `gmail-state.ts`, `gmail-overlay.ts` (pending changes), `gmail-mime.ts`, `gmail-hooks.ts` |
| Calendar | `calendar.ts` | `calendar-api.ts` | `calendar-verdict.ts` (auto-approval) |
| Chat | `chat.ts` | `chat-api.ts` | `chat-state.ts`, `chat-hooks.ts` |
| Tasks | `tasks.ts` | `tasks-api.ts` | `tasks-simulation.ts` |
| BigQuery | `bigquery.ts` | `bigquery-api.ts` | |
| Sheets | `sheets.ts` | `sheets-api.ts` | `sheets-actions.ts`, `sheets-plan.ts`, `sheets-simulation.ts`, `sheets-formula.ts` |
| Slides | `slides.ts` | `slides-api.ts` | `slides-actions.ts`, `slides-design.ts`, `slides-simulation.ts` |
| Drive | `drive.ts`, `drive-session.ts` | `drive-api.ts` | `drive-writes.ts`, `drive-actions.ts`, one file for each kind of write (`drive-comments.ts`, `drive-sharing.ts`, …), `drive-editors.ts` (Docs, Sheets and Slides through Drive) |
| Docs | `docs.ts` | `docs-api.ts` | `docs-replica.ts` prunes, `docs-runs.ts` cuts, `docs-store.ts` stores, `docs-copy.ts` keeps fresh, `markdown-converter.ts` and `docs-tables.ts` build requests, `docs-model.ts` applies them as Google does, `docs-replay.ts` runs that, `doc-actions.ts` and `docs-table-actions.ts` describe and apply |

Shared: `resources.ts` (URLs, scopes, grants), `google-configurators.ts` with `configurator/*.tsx` (connect dialogs), `creation.ts`, `save-file.ts`, `office-conversion.ts`, `previews/`, `drive-pdf.ts` with `pdf-*.ts` and `workers-ai-*.ts` (`readPdf()`), `pubsub-push.ts`.

## How a write works

- **Queue.** The session method checks its input, reads what it needs, reports that read as an observation, stores the change and submits a description for approval.
- **Simulate.** Every later read lays the pending changes over Google's answer. What cannot be shown exactly is refused when it is called, or its value reads `null`. The exceptions are Drive moves, renames and replaced files, copies of Docs, Sheets and Slides, and conversions: listings and file content show them only once made.
- **Apply.** The change is checked again and sent. Google takes almost no idempotency keys, and an error does not prove that nothing was written. So a write that a retry could repeat leaves a marker, or has a reserved ID, and the next apply looks for it before it sends. If the look cannot tell, the outcome is unknown and nothing is resent.
- Sheets, Slides, Tasks, Drive and Doc comments use the kit's `defineActions()` and `ActionJournal`. Doc edits and Calendar use the older `PendingActionStore`, and Gmail and Chat have stores of their own. New work uses the kit.

## Use these, do not write another

| For | Use |
|---|---|
| A request to Google | `fetchWithAuthRetry()` in `auth-retry.ts`: token, one refresh after a 401, one reload after a 403, retries of safe requests, metrics |
| Tokens in a Durable Object | `accountTokens()` in `auth-retry.ts`, one for each object |
| An answer or a failure | `readGoogleJson()` and `reportGoogleRequestFailure()` in `google-response.ts`: a size cap, and errors that hold Google's codes and never its text |
| A Sheets or Slides `batchUpdate` | `sendBatchUpdate()` in `batch-update.ts` |
| One file's pending changes | `QueuedChanges` in `queued-changes.ts`: order, size, and reads that wait for an apply |
| A Drive write | `sendOnce()` in `drive-writes.ts` |
| A listing | `CursorPager` in `cursor.ts`, wrapped in `RpcCursor` from `shared-approval-queue.ts` |
| Collaborator checks | `verifyGoogleSubresourceAccess()` in `google-verifier-types.ts`, with IDs from `file-subresources.ts` for files |
| Work that must not interleave | the kit's `serial-queue` and `single-flight` |
| Approval text, bodies, stored bytes, hooks | the kit's `action-description`, `response-body`, `action-files` and `hook-registry` |

## Where to change things

- **A method.** Declare it in the product's `*-types.d.ts` (Gmail's is `types.d.ts`), which agents read. Add the request to the `*-api.ts` and the method to the session class. A read reports what it depends on before it returns anything. A write also needs an action definition with an `autoApprovable` verdict.
- **A Drive write.** Start from `drive-renames.ts`, the smallest, and list its definition in `drive-actions.ts`.
- **A resource type.** In `resources.ts` add the resource, its scopes, its target and its URL. Export the Durable Object from `google.ts` and add it to the exported `migrations` in `cloudflare.config.ts`. In `google.ts` add it to `getGatekeeperClassFor()`, `startResourceConfigurator()` and `getTypeScriptTypes()`, and its subresources to `UserAccount`. Add its dialog, its Durable Object to the workerd test configs, and its API, scopes and limits to the README.
- **A scope.** Adding one to `RESOURCE_SCOPES` asks every account that lacks it to consent again.

## Easy to break

- **Stored names are compatibility.** Storage keys, action kinds and their payloads, action-kind tags (auto-approval rules name them) and exported Durable Object class names are in live storage. Add a new name rather than change what an old one means. `__tests__/workerd/stored-actions.test.ts` holds records of earlier releases.
- **`addObserver()` is not dead code.** Reads now report subresources, but `addObserver()` still checks what earlier releases recorded (`observers.ts`). A new resource type has no such records: give it a no-op `addObserver()` and `removeObserver()`, and a `getHistoricalSubresources()` that returns `[]`.
- **`DOC_DERIVED` in `docs-derived.ts`** is a digest of the modules listed in `__tests__/docs-derived.test.ts`. The test fails with the new value when their emitted code changes. Comments and types do not count. After such a deploy each stored tab is rendered again and each Doc's pending edits are made again, at its next use, without a request to Google.
- **`DOC_COPY_FORMAT_VERSION` in `docs-replica.ts`** changes with what is pruned, the stored rows, or the form of a run. A bump empties the copies, so every Doc is fetched again. Bump `MARKDOWN_RENDERING_VERSION` when a tab's Markdown changes.
- **Docs slices and pieces are deliberate.** An edit builds from a piece of its tab and the model changes a slice of its runs, to save memory and CPU. A search for an edit's text and an edit's card read the stored Markdown a run at a time. Doing any of this on the whole tab was measured and rejected (see the design record). Hold nothing of a document in memory between requests.
- **Scope is this code's job, not the token's.** A Drive token reaches every file. Check the binding's scope when a write is queued and again when it is applied.
- **`.txt` files beside types and previews are symlinks** to the `.d.ts` or `.js` file, so the Worker can import its text. Edit the target, and give a new declaration file its own link.
- **A file in `__tests__/workerd/` runs only if** `vitest.worker.config.ts` or `vitest.docs-worker.config.ts` lists it under `include`.
- **`docs-live` fixtures are recordings of Google.** Record them again (`record:docs-fixtures`), never edit them to fit the model.
