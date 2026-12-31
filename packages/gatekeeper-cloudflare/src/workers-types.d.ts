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
   * No rows from a search that exits 0 means nothing matched. A search that could not be trusted
   * exits 1 and says why: never report that as "no errors". `.run.timeframe` is the range really
   * searched, which can start later than you asked: report that one. On a connection to one Worker,
   * logs are limited to it and "view" must be "events". There, an empty list does not prove that
   * nothing matched: `.events.note` says why. Report that too, and never call it "no errors".
   *
   * To upload code, write each file with a heredoc and import it by the same path:
   * ```sh
   * upload-version --worker my-worker --message "Fix totals" main.js lib/util.js
   * ```
   * It needs approval, and does not go live: once approved, list the versions for its ID and
   * deploy that. It keeps the live version's bindings and settings. `--var NAME=VALUE` sets a
   * text variable and `--compatibility-date` the date. Files are plain JavaScript modules or
   * text: nothing is bundled or compiled, and packages from npm are not available. An upload
   * replaces all the code, so to patch a Worker, include every module of its live version.
   *
   * Read code with `cf workers versions get`, as above. The API's `content/v2` returns the newest
   * upload, which may not be live. Secrets and the values of variables show as "[hidden]".
   *
   * To find other commands, run `cf cli search '<task>'`, then `cf schema <command>`. A flag takes
   * its value from a file as `--body:file query.json`, never as `--body @query.json`.
   *
   * Only a chat can change anything. A gadget can only read.
   *
   * Deploying or rolling back needs the user's decision. The command then exits 1 and says it was
   * queued, which is not a failure: end your turn and do not run it again. Until the user decides,
   * the deployments list starts with it, under an `id` like `waiting-for-approval-1`. It is not
   * live: the first deployment with any other `id` is. Logs and other reads show what is live.
   *
   * The user reads your messages, not this script. Say what you found and what
   * would change for their Worker, not which command or request you used.
   *
   * `cf` reaches only Workers and their logs. Other changes, other products and other hosts are
   * refused, with the reason in `stderr`. There is no `git`, `node`, `npm`, `python` or `wrangler`.
   */
  run(script: string): Promise<ScriptOutput>;
}
