// Reading logs. What limits a search to one Worker, and keeps it from telling what is
// hidden, is in the client a route gets, so that no route has to remember it.

import { defineMiddleware } from "hono/handler";
import { covers, dataOf, reads, type Ask, type Gate, type Reply } from "./access";
import { NotSent, type ReadCloudflare } from "./api";
import { notDone, refused, stop } from "./answers";
import { hide, isQueryField } from "./hide";
import type { Json } from "./json.ts";
import { listLogFields, searchLogs } from "./generated/operations";
import type { PinnedBinding } from "./resources";
import type { Operation } from "./routes";
import { inspectQuery, prepareNames, prepareQuery } from "./telemetry";

type Logs = {
  /**
   * Sends the one operation that the route is for. A search saves nothing, and finds only the
   * connected Worker's logs if there is one. Cloudflare cannot limit the others to a Worker,
   * so they need a connection to the whole account.
   */
  read(body?: object): Promise<Reply>;
};

const ready = (prepared: ReturnType<typeof prepareQuery>): Json =>
  "refuse" in prepared ? stop(refused(prepared.refuse)) : prepared.body;

export const readsLogs = (title: string) =>
  defineMiddleware<Gate & { Variables: { logs: Logs } }>((c, next) =>
    reads(c, next, {
      title,
      logs: true,
      give: (ask, _, check) => c.set("logs", logsFor(c.env.binding, c.var.operation, ask, check)),
    }),
  );

function logsFor(binding: PinnedBinding, own: Operation, ask: Ask, check: ReadCloudflare): Logs {
  // A log entry is whatever a Worker logged, so a field's name says nothing about it.
  const call = async (operation: Operation, json?: object) =>
    hide(dataOf(await ask(operation, json)), true) as Json;
  return {
    async read(given) {
      if (own !== searchLogs) {
        covers(binding);
        // Without a body it would be answered for more than the logs of Workers.
        const listed = await call(
          own,
          own.method === "GET" ? undefined : ready(prepareNames(given as Json)),
        );
        if (own !== listLogFields) return listed;
        const fields = listed.result as Json[];
        return { ...listed, result: fields.filter(({ key }) => !isQueryField(String(key))) };
      }
      const body = ready(prepareQuery(given as Json, binding.worker));
      const response = await call(searchLogs, body);
      // One that found nothing may be wrong, and one Worker's may hold another's logs.
      const verdict = await inspectQuery({
        body,
        response,
        binding,
        get: check,
        search: (json) => call(searchLogs, json),
        listNames: (json) => call(listLogFields, json),
      }).catch((error: unknown) => {
        if (error instanceof NotSent) throw error;
        return "Cloudflare's answer could not be checked, so it was withheld. Try again.";
      });
      return typeof verdict === "string" ? stop(notDone(400, verdict)) : (verdict ?? response);
    },
  };
}
