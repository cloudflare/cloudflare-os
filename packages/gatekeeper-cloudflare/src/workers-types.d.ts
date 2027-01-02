/** What a script printed, and how it ended. */
export interface ScriptOutput {
  stdout: string;
  stderr: string;
  /** 0 when the script succeeded. */
  exitCode: number;
}

/**
 * A bash shell with Cloudflare's `cf` command line, connected to one Cloudflare account's Workers,
 * or to a single Worker. `cf` is already signed in: never look for or set a token.
 */
export interface CloudflareWorkersSession {
  /**
   * Runs one bash script and returns its output. Pipes, variables, loops, functions, heredocs,
   * `jq`, `grep`, `sed`, `awk` and `curl` work. Files last only until the script ends.
   *
   * ```sh
   * cf workers deployments list --worker my-worker   # newest first
   * cf workers versions list --worker my-worker
   * # Logs. "parameters" and "dry" are required, and times are Unix milliseconds. Keep the JSON in
   * # single quotes: inside double quotes, bash turns "$workers" into nothing.
   * now=$(date +%s)000; from=$((now - 3600000))
   * cf o11y telemetry query --body '{"queryId":"q","dry":true,"view":"events","limit":20,
   *   "timeframe":{"from":'$from',"to":'$now'},"parameters":{"filters":[
   *     {"key":"$metadata.service","operation":"eq","type":"string","value":"my-worker"},
   *     {"key":"$metadata.level","operation":"eq","type":"string","value":"error"}]}}'
   * # Read one version's source code. Take the ID from the deployments list for the live code.
   * cf workers versions get <id> --worker my-worker --include modules > version.json
   * jq -r '.modules[].name' version.json
   * jq -r '.modules[] | select(.name == "main.js") | .content_base64' version.json | base64 -d
   * # Roll back to an earlier version.
   * cf workers deployments create --worker my-worker --strategy percentage \
   *   --versions '[{"version_id":"<id>","percentage":100}]'
   * ```
   *
   * To look for text in logs, search by level or time and use `jq` or `grep` on the answer. Messages,
   * errors and URLs can only be searched with "exists", since they can hold the query of a request's
   * URL, which is hidden. So can any other field. A field that the Worker itself logs can also be
   * compared whole ("eq", "neq", "in", "not_in"), and as a number.
   *
   * No rows from a search that exits 0 means nothing matched. If there is an `.events.note`, read
   * it: a field that no log has can be a wrong name. A search that could not be trusted
   * exits 1 and says why: never report that as "no errors". `.run.timeframe` is the range really
   * searched, which can start later than you asked: report that one. On a connection to one Worker,
   * logs are limited to it and "view" must be "events". There, an empty list does not prove that
   * nothing matched: `.events.note` says why. Report that too, and never call it "no errors".
   *
   * To upload code, write a Build Output folder and upload it with `--prebuilt`. Without that flag
   * `cf` starts the project's own build tool, and there is none here: nothing is bundled or compiled,
   * so write JavaScript and not TypeScript, and packages from npm are not available. This starts from
   * the live version, so that only what you edit changes:
   * ```sh
   * cf workers versions get <live-id> --worker my-worker --include modules > live.json
   * out=.cloudflare/output/v1/workers/default; mkdir -p $out/bundle
   * echo '{"buildContext":{"isPreview":false}}' > .cloudflare/output/v1/config.json
   * jq -r '.modules[].name' live.json | while read -r file; do
   *   mkdir -p "$out/bundle/$(dirname "$file")"
   *   jq -r --arg file "$file" '.modules[] | select(.name == $file) | .content_base64' live.json |
   *     base64 -d > "$out/bundle/$file"
   * done
   * jq '{name: "my-worker", compatibilityDate: .compatibility_date,
   *   compatibilityFlags: (.compatibility_flags // []), env: {},
   *   manifest: {type: "partial", mainModule: .main_module, modules: ([.modules[]
   *     | select(.content_type == "text/plain") | {(.name): {type: "text"}}] | add // {})}}' \
   *   live.json > $out/worker.config.json
   * # Edit the files in $out/bundle, and list the bindings in `env` of worker.config.json.
   * cf workers versions create --prebuilt --message "Fix totals"
   * ```
   * These steps leave out source maps, which would not fit the code you edit. If the live version has
   * any, the upload drops them and errors then show positions in the code as it runs: tell the user.
   *
   * An upload replaces the whole version. A file that is not in `bundle` is gone, and so is a binding
   * that is not in `env`. Only `secret_text` and `secret_key` bindings are kept without being listed.
   * `env` takes a variable as `"MODE": {"type": "text", "value": "dark"}` or
   * `{"type": "json", "value": [1]}`. A resource without its ID, such as `"CACHE": {"type": "kv"}`,
   * stays the live one. A Secrets Store binding has to be listed with the `store_id` and `secret_name`
   * of the live version: `{"type": "secrets-store-secret", "storeId": "...", "secretName": "..."}`.
   * You cannot read the value of a live variable, so ask the user for each one before you upload, or
   * say that it will be dropped.
   *
   * An upload cannot add a resource or a secret, replace either with a variable, or hold a file that
   * is not text, such as WebAssembly, or that has a space in its name. It is also refused while the live version has a setting that
   * cannot be sent from here, such as static assets, migrations, limits or placement. The error says
   * which. It needs approval and does not go live: once approved, list the versions for its ID, and
   * deploy that with `cf workers deployments create`. `cf deploy` makes several changes at once, so
   * it is refused.
   *
   * Read code with `cf workers versions get`, as above. The API's `content/v2` returns the newest
   * upload, which may not be live. Secrets and the values of variables show as "[hidden]".
   *
   * To find other commands, run `cf cli search '<task>'`, then `cf schema <command>`. They cover all of
   * Cloudflare, and this connection only Workers and their logs. A flag takes its value from a file as
   * `--body:file query.json`, never as `--body @query.json`.
   *
   * A script can take 5 minutes, send 300 requests and print 15 MB. One answer from Cloudflare can
   * hold 10 MB, and one upload 25 MB in 200 files. Ask for less at a time rather than more.
   *
   * Only a chat can change anything. A gadget can only read.
   *
   * Uploading, deploying and rolling back need the user's decision. The command then exits 1 and says
   * it was queued, which is not a failure: end your turn and do not run it again. Nothing in
   * Cloudflare shows a change that waits, so what you read is what is there now.
   *
   * Ask for one change at a time. Another is refused until the user has approved or denied the one
   * that waits, so decide which one they need first, and ask for the next in a later turn.
   *
   * The user reads your messages, not this script. Say what you found and what
   * would change for their Worker, not which command or request you used.
   *
   * `cf` reaches only Workers and their logs. Other changes, other products and other hosts are
   * refused, with the reason in `stderr`. There is no `git`, `node`, `npm`, `python` or `wrangler`.
   */
  run(script: string): Promise<ScriptOutput>;
}
