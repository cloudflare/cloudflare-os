// What a script may do with the Workers API. A path that is not here is refused.
//
// `accepts` checks a request against Cloudflare's schema. The middleware after it says
// what a route shows or asks for, and gives it the only client that can: a route without
// one can neither read nor change anything. A read's client sends the route's own operation
// and no other. No route holds the token, or sends a change.

import { Hono } from "hono";
import {
  accepts,
  acceptsForm,
  forward,
  forwardFile,
  listsWorkers,
  needsApproval,
  answer,
  readsCode,
  readsWorker,
  refuses,
  type Gate,
} from "./access";
import { isJson, type Json } from "./json.ts";
import { readsLogs } from "./logs";
import {
  createDeployment,
  downloadScript,
  getContent,
  getDeployment,
  getIssue,
  getLatestVersion,
  getSchedules,
  getScriptSettings,
  getScriptVersion,
  getService,
  getSettings,
  getSubdomain,
  getVersion,
  getWorker,
  listDeployments,
  listIssues,
  listLogFields,
  listLogValues,
  listScripts,
  listSecrets,
  listVersions,
  listWorkers,
  searchLogs,
  searchScripts,
  summarizeIssues,
  uploadVersion,
} from "./generated/operations";

/** What `cf` reads before an upload, to warn about a change made somewhere else. */
function changedBy(service: unknown): Json {
  const part = (value: unknown) => (isJson(value) ? value : {});
  const { environment, script } = part(part(service).default_environment);
  const fields = ["tag", "tags", "migration_tag", "last_deployed_from"];
  const shown = Object.entries(part(script)).filter(([name]) => fields.includes(name));
  return { default_environment: { environment, script: Object.fromEntries(shown) } };
}

export const workers = new Hono<Gate>()
  // Workers
  .get(listScripts.path, accepts(listScripts), listsWorkers("Your Workers", "tag"), forward)
  .get(searchScripts.path, accepts(searchScripts), listsWorkers("Your Workers", "id"), forward)
  .get(listWorkers.path, accepts(listWorkers), listsWorkers("Your Workers", "id"), forward)
  .get(getWorker.path, accepts(getWorker), readsWorker("Settings"), forward)
  .get(getSettings.path, accepts(getSettings), readsWorker("Settings"), forward)
  .get(getScriptSettings.path, accepts(getScriptSettings), readsWorker("Settings"), forward)
  .get(listSecrets.path, accepts(listSecrets), readsWorker("Names of secrets"), forward)
  // Only the fields it was asked for. Cloudflare does not say what else it holds.
  .get(getService.path, accepts(getService), readsWorker("Last change"), async (c) => {
    const { result } = await c.var.cloudflare.read();
    return answer(c, { result: changedBy(result) });
  })
  .get(getSchedules.path, accepts(getSchedules), readsWorker("Schedule"), forward)
  .get(getSubdomain.path, accepts(getSubdomain), readsWorker("Public address"), forward)
  .get(downloadScript.path, accepts(downloadScript), readsCode("Source code"), forwardFile)
  .get(getContent.path, accepts(getContent), readsCode("Source code"), forwardFile)

  // Deployments
  .get(listDeployments.path, accepts(listDeployments), readsWorker("Live version"), forward)
  .get(
    getDeployment.path,
    accepts(getDeployment),
    readsWorker("A deployment"),
    forward,
  )
  .post(createDeployment.path, accepts(createDeployment), needsApproval, (c) =>
    c.var.propose("deployment", c.req.param("script_name"), c.req.valid("json")),
  )

  // Versions. The latest one comes first, or its path would be read as a version's ID.
  .get(listVersions.path, accepts(listVersions), readsWorker("Versions"), forward)
  .get(getLatestVersion.path, accepts(getLatestVersion), readsWorker("A version"), forward)
  .get(
    getVersion.path,
    accepts(getVersion),
    readsCode("A version"),
    forward,
  )
  .get(getScriptVersion.path, accepts(getScriptVersion), readsCode("A version"), forward)
  .post(uploadVersion.path, acceptsForm(uploadVersion, "metadata"), needsApproval, (c) => {
    const { json, files } = c.req.valid("form");
    return c.var.propose("upload", c.req.param("script_name"), json, files);
  })

  // Logs
  .post(searchLogs.path, accepts(searchLogs), readsLogs("Worker logs"), async (c) =>
    answer(c, await c.var.logs.read(c.req.valid("json"))),
  )
  .post(listLogFields.path, accepts(listLogFields), readsLogs("Searchable log fields"), async (c) =>
    answer(c, await c.var.logs.read(c.req.valid("json"))),
  )
  .post(listLogValues.path, accepts(listLogValues), readsLogs("Values of a log field"), async (c) =>
    answer(c, await c.var.logs.read(c.req.valid("json"))),
  )
  .get(listIssues.path, accepts(listIssues), readsLogs("Worker errors"), async (c) =>
    answer(c, await c.var.logs.read()),
  )
  .get(
    summarizeIssues.path,
    accepts(summarizeIssues),
    readsLogs("Summary of Worker errors"),
    async (c) => answer(c, await c.var.logs.read()),
  )
  .get(getIssue.path, accepts(getIssue), readsLogs("A Worker error"), async (c) =>
    answer(c, await c.var.logs.read()),
  )
  .all(
    "/accounts/:account_id/workers/scripts/:script_name/tails",
    refuses(
      "The response holds a live log URL that works without a token, so logs read through it " +
        "would skip the gate. Use `cf o11y telemetry query` instead.",
    ),
  );
