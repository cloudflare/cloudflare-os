import { DurableObject } from "cloudflare:workers";

/** Nothing but real Durable Object storage, for suites that run inside it with `runInDurableObject`. */
export class StorageHost extends DurableObject {}

export default {
  fetch: () => new Response("Fixture", { status: 404 }),
};
