// The whole gate as one app: the shell's only route to the network.

import { describe } from "@gadgets/forge-hono";
import { Hono, type ErrorHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Gate } from "./access";
import { NotSent } from "./api";
import { refused, stop, unclear } from "./answers";
import { API_BASE_PATH, API_ORIGIN } from "./policy";
import { decodePath } from "./routes";
import { workers } from "./workers";

/** Hono's own handler would log the error, which can quote what was read. */
export const onError: ErrorHandler<Gate> = (error) => {
  if (error instanceof HTTPException) {
    // A list of what does not fit Cloudflare's schema. It names fields, never what they hold.
    return Array.isArray(error.cause)
      ? refused(
          `This request does not fit Cloudflare's API: ${error.cause.map(describe).join("; ")}.`,
        )
      : error.getResponse();
  }
  return error instanceof NotSent ? refused(`${error.message}.`) : unclear();
};

export const app = new Hono<Gate>()
  .use(async (c, next) => {
    const { origin, pathname } = new URL(c.req.url);
    if (origin !== API_ORIGIN || !pathname.startsWith(`${API_BASE_PATH}/`)) {
      stop(refused(`Only ${API_ORIGIN}${API_BASE_PATH} can be reached from here.`));
    }
    // One that could be read as another path by the server it is sent to.
    if (!decodePath(pathname.slice(API_BASE_PATH.length))) return c.notFound();
    await next();
  })
  .use(`${API_BASE_PATH}/accounts/:account_id/*`, async (c, next) => {
    if (c.req.param("account_id") !== c.env.binding.accountId) {
      stop(refused("That account is not the one connected here."));
    }
    await next();
  })
  .route(API_BASE_PATH, workers)
  .notFound(({ req }) =>
    refused(
      `${req.method} ${new URL(req.url).pathname} is not a ` +
        `${["GET", "HEAD"].includes(req.method) ? "read" : "change"} this connection offers. ` +
        "It covers Workers scripts, versions, deployments and Workers Observability.",
    ),
  )
  .onError(onError);
