import { FakeQueue } from "@gadgets/gatekeeper-http/testing";
import { describe, expect, test, vi } from "vitest";
import { upload as uploadRule } from "../../src/workers/upload";
import { API_WORKER, deploy, type Sent, stub, upload, world, type World, WORKERS } from "./gate-setup";

test.each([
  ["a dropped connection", async () => Promise.reject(new Error("reset")), "did not answer"],
  ["HTTP 500", async () => ({ status: 500 }), "HTTP 500"],
  ["HTTP 408", async () => ({ status: 408 }), "HTTP 408"],
  ["a redirect", async () => ({ status: 302 }), "HTTP 302"],
])("%s is reported as unknown and never sent again", async (_, send, message) => {
  const w = world(send);
  const { ask, approve } = w.start();
  await ask(deploy());
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await approve(1);
    expect(result).toMatchObject({
      applied: [],
      failed: { action: 1, retryable: false, outcomeUnknown: true },
    });
    expect(result.failed!.message).toContain(message);
  }
  expect(w.changes()).toBe(1);
});

test.each([
  ["no answer", async () => Promise.reject(new Error("reset")), 0],
  ["HTTP 500", async () => ({ status: 500 }), 0],
  ["HTTP 429, which can be approved again", async () => ({ status: 429 }), 1],
  ["success", async () => ({ status: 200 }), 0],
])("an upload's files after %s", async (_, send, kept) => {
  const w = world(send);
  const { ask, approve } = w.start();
  await ask(upload("index.js"));
  expect(w.files()).toBe(1);
  await approve(1);
  expect(w.files()).toBe(kept);
});

/** Changes what storage holds under every key with this prefix. */
function rewrite({ storage: { kv } }: World, prefix: string, to: (value: never) => unknown) {
  const held = [...kv.list({ prefix })];
  for (const [key, value] of held) {
    const next = to(value as never);
    if (next === undefined) kv.delete(key);
    else kv.put(key, next);
  }
  expect(held.length).toBeGreaterThan(0);
}

test("an upload approved after a restart sends the files that were asked for", async () => {
  const w = world();
  await w.start().ask(upload("a.js", "b.js"));
  expect(await w.start().approve(1)).toEqual({ applied: [1] });
  const sent = JSON.parse(w.asked.find(({ method }) => method === "POST")!.body) as object;
  const content_base64 = Buffer.from("x").toString("base64");
  expect(sent).toMatchObject({
    modules: ["a.js", "b.js"].map((name) => ({ name, content_base64 })),
  });
  expect(w.files()).toBe(0);
});

test.each([
  ["altered", (value: unknown) => (value instanceof Uint8Array ? new Uint8Array([89]) : value)],
  ["missing", () => undefined],
])("an upload whose stored files are %s is not sent, and can still be denied", async (_, to) => {
  const w = world();
  const { gate, ask, approve } = w.start();
  await ask(upload("index.js"));
  rewrite(w, "http-gate-file:", to);
  const { applied, failed } = await approve(1);
  expect(applied).toEqual([]);
  expect(failed!.message).toMatch(/^Request 1, .*was not sent: a file of it could not be read/);
  expect(failed).not.toHaveProperty("outcomeUnknown");
  expect(w.changes()).toBe(0);
  await gate.rejectAction(1);
  expect(w.files()).toBe(0);
  expect(await ask(upload("index.js"))).toContain("Queued for approval as action 2,");
});

test("an upload that has lost its files is not sent without them", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(upload("index.js"));
  rewrite(w, "", (value: { action?: { payload: { files?: unknown } } }) => {
    if (value?.action) delete value.action.payload.files;
    return value;
  });
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ action: 1, retryable: false });
  expect(failed!.message).toContain("was not sent");
  expect(w.changes()).toBe(0);
});

test("an upload that a release would now write differently is not sent", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(upload("index.js"));
  const { encode } = uploadRule;
  const changed = vi.spyOn(uploadRule, "encode").mockImplementation((body, files) => ({
    ...(encode!(body, files) as object),
    compatibility_date: "2026-01-01",
  }));
  const { failed } = await approve(1);
  changed.mockRestore();
  expect(failed).toMatchObject({ action: 1, retryable: false });
  expect(failed!.message).toContain("what it would send has changed");
  expect(w.changes()).toBe(0);
  expect(await ask(upload("index.js"))).toContain("Queued for approval as action 2");
});

test("a denied upload keeps no files", async () => {
  const w = world();
  const { gate, ask } = w.start();
  await ask(upload("a.js", "b.js"));
  expect(w.files()).toBe(2);
  await gate.rejectAction(1);
  expect(w.files()).toBe(0);
});

test("a change that was sent stays done when its files cannot be deleted", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(upload("index.js"));
  const { delete: remove } = w.storage.kv;
  w.storage.kv.delete = (key) => {
    if (key.startsWith("http-gate-file")) throw new Error("storage unavailable");
    return remove(key);
  };
  for (let attempt = 0; attempt < 2; attempt++) expect(await approve(1)).toEqual({ applied: [1] });
  expect(w.changes()).toBe(1);
});

test("a crash while sending is reported as unknown and never sent again", async () => {
  const w = world(() => new Promise(() => {}));
  const before = w.start();
  await before.ask(deploy());
  void before.approve(1);
  await expect.poll(w.changes).toBe(1);
  expect(await w.start().approve(1)).toMatchObject({
    applied: [],
    failed: { action: 1, retryable: false, outcomeUnknown: true },
  });
  expect(w.changes()).toBe(1);
});

test("Cloudflare's refusal is final, shown to the user, and known to change nothing", async () => {
  const body = { errors: [{ code: 10021, message: "No such version" }] };
  const { ask, approve } = world(async () => ({ status: 400, body })).start();
  await ask(deploy());
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ retryable: false });
  expect(failed).not.toHaveProperty("outcomeUnknown");
  expect(failed!.message).toContain(
    "so nothing changed: HTTP 400. Cloudflare said: No such version [10021].",
  );
});

test("a rate-limited change stays queued, and is sent again only when approved again", async () => {
  const statuses = [429, 200];
  const w = world(async () => ({ status: statuses.shift()! }));
  const { ask, approve } = w.start();
  await ask(deploy());
  expect((await approve(1)).failed).toMatchObject({ retryable: true });
  expect(w.changes()).toBe(1);
  expect(await approve(1)).toEqual({ applied: [1] });
});

test("a rejected change is never sent, and the same request can then be queued anew", async () => {
  const w = world();
  const { gate, ask, approve } = w.start();
  await ask(deploy());
  await gate.rejectAction(1);
  await approve(1);
  expect(w.changes()).toBe(0);
  expect(await ask(deploy())).toContain("Queued for approval as action 2,");
});

test("a change queued under an earlier connection is not sent, and says which one", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  w.signIn = "two";
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ action: 1, retryable: false });
  expect(failed!.message).toMatch(/^Request 1, .*, was not sent: .*connection that has since been replaced/);
  expect(w.changes()).toBe(0);
});

test.each([
  ["may have happened", 500, "may or may not have happened"],
  ["Cloudflare refused", 400, "was refused by Cloudflare"],
])("a change that %s still says so after a reconnect", async (_, status, message) => {
  const w = world(async () => ({ status }));
  const { ask, approve } = w.start();
  await ask(deploy());
  await approve(1);
  w.signIn = "two";
  const { failed } = await approve(1);
  expect(failed!.message).toContain(message);
  expect(failed!.message).not.toContain("was not sent");
  expect(w.changes()).toBe(1);
});

test.each([
  ["before the live state is read", 0],
  ["only when the change is sent", 2],
])("a reconnect noticed %s stops the change for good", async (_, reads) => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  w.asked = [];
  w.fetchAs = () => (w.asked.length >= reads ? "replaced" : undefined);
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ action: 1, retryable: true });
  expect(failed).not.toHaveProperty("outcomeUnknown");
  expect(failed!.message).toMatch(/Request 1, .*was not sent: .*reconnected/);
  // The account has its new sign-in by now, and the change belongs to the old one.
  w.fetchAs = undefined;
  w.signIn = "two";
  expect((await approve(1)).failed).toMatchObject({ retryable: false });
  expect(w.changes()).toBe(0);
});

test("a script does not go on with a sign-in made after it started", async () => {
  const w = world();
  using session = await w.start().session();
  const read = async () =>
    (await session.fetch(new Request("https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/workers/scripts/api/deployments"))).text();
  expect(await read()).toContain('"d1"');
  w.asked = [];
  w.signIn = "two";
  expect(await read()).toContain("disconnected or reconnected while this ran");
  expect(await (await session.fetch(deploy())).text()).toContain("disconnected or reconnected while this ran");
  expect(w.asked).toEqual([]);
  expect(w.queue.submitted).toEqual([]);
});

test("without a working sign-in a change stays queued, and is known not to be sent", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  w.signIn = null;
  w.lapsed = true;
  expect((await approve(1)).failed).toMatchObject({
    action: 1,
    retryable: true,
    message: expect.stringMatching(/^Request 1, .*Not sent. Cloudflare access has expired. Reconnect the account/),
  });
  w.signIn = "one";
  w.connectError = new Error("the-refresh-token");
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ retryable: true, message: expect.stringContaining("Try again") });
  expect(failed!.message).not.toContain("the-refresh-token");
  w.connectError = undefined;
  expect(w.changes()).toBe(0);
  expect(await approve(1)).toEqual({ applied: [1] });
});

test.each([
  ["while it is checked", 0],
  ["as it is sent", 2],
])("a sign-in that lapses %s is named, and never reported as unknown", async (_, reads) => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  w.asked = [];
  w.fetchAs = () => (w.asked.length >= reads ? "lapsed" : undefined);
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ action: 1, retryable: true });
  expect(failed).not.toHaveProperty("outcomeUnknown");
  expect(failed!.message).toMatch(/Request 1, .*Cloudflare access has expired. Reconnect the account\./);
  expect(w.changes()).toBe(0);
});

test("a different change gets its own approval", async () => {
  const { ask } = world().start();
  expect(await ask(deploy("v1"))).toContain("Queued for approval as action 1,");
  expect(await ask(deploy("v1"))).toContain("Already queued for approval as action 1,");
  expect(await ask(deploy("v2"))).toContain("Queued for approval as action 2,");
});

test("a change is not sent once what it was prepared against is different", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  w.deployment = "d2";
  // The waiting one can no longer be sent, so asking again queues a new one.
  expect(await ask(deploy())).toContain("Queued for approval as action 2,");
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ action: 1, retryable: false });
  expect(failed!.message).toContain("what it was prepared against has changed");
  expect(w.changes()).toBe(0);
  expect(await approve(2)).toEqual({ applied: [2] });
});

test("a change waits when what is live cannot be checked", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  w.down = true;
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ action: 1, retryable: true });
  expect(failed).not.toHaveProperty("outcomeUnknown");
  expect(w.changes()).toBe(0);
  w.down = false;
  expect(await approve(1)).toEqual({ applied: [1] });
});

test.each([
  ["a file cannot be stored", 0],
  ["the card cannot be built", 0],
  ["the Workshop did not get it", 0],
  ["the Workshop may have it", 2],
])("files of a change that was not queued: %s", async (what, kept) => {
  const w = world();
  const { get } = w.storage.kv;
  if (what.startsWith("a file")) {
    let full = false;
    const { transactionSync } = w.storage;
    w.storage.transactionSync = (run) => {
      if (!full && w.files() === 1) {
        full = true;
        throw new Error("storage is full");
      }
      return transactionSync(run);
    };
  }
  if (what.startsWith("the card")) {
    w.storage.kv.get = <T>(key: string) => {
      if (key.startsWith("http-gate-file:")) throw new Error("cannot be read");
      return get<T>(key);
    };
  }
  if (what.endsWith("may have it")) w.queue.losing = true;
  if (what.endsWith("did not get it")) {
    w.queue.submitAction = async () => Promise.reject(new Error("no answer"));
    w.queue.holdsAction = async () => false;
  }
  const { ask, approve } = w.start();
  expect(await ask(upload("a.js", "b.js"))).toMatch(/^Not sent/);
  expect(w.files()).toBe(kept);
  if (kept) {
    expect(await approve(1)).toMatchObject({ applied: [1] });
    expect(w.files()).toBe(0);
  }
});

test("a change from before a reconnect is not shown as waiting", async () => {
  const w = world();
  const { ask, session } = w.start();
  const deployments = async () => {
    using open = await session();
    return await (await open.fetch(new Request(`${WORKERS}/scripts/api/deployments`))).text();
  };
  await ask(deploy());
  expect(await deployments()).toContain("waiting-for-approval-1");
  w.signIn = "two";
  expect(await deployments()).not.toContain("waiting-for-approval-1");
});

test("a change from before a reconnect has to be denied before it is asked for anew", async () => {
  const w = world();
  const { gate, ask, approve } = w.start();
  await ask(deploy());
  w.signIn = "two";
  expect(await ask(deploy())).toContain("Ask the user to deny it, then run this again");
  expect((await approve(1)).failed).toMatchObject({ retryable: false });
  await gate.rejectAction(1);
  expect(await ask(deploy())).toContain("Queued for approval as action 2");
  expect(await approve(2)).toEqual({ applied: [2] });
  expect(w.changes()).toBe(1);
});

test.each([
  ["a script that ends while its approval card is prepared", "this session has ended"],
  ["a script that ends during the last check", "this session has ended"],
  ["a turn the user stops while its approval card is prepared", "the user stopped this turn"],
])("%s queues nothing and keeps no files", async (what, message) => {
  const w = world();
  const { session } = w.start();
  const open = await session();
  if (what.includes("last check")) w.queue.requireLive = async () => open[Symbol.dispose]();
  if (what.includes("stops")) w.queue.stopped = true;
  if (what.includes("ends while")) w.queue.authorizeObservation = async () => open[Symbol.dispose]();
  // As when the script's own queue is gone with it.
  w.queue.holdsAction = async () => Promise.reject(new Error("disposed"));
  expect(await (await open.fetch(upload("index.js"))).text()).toContain(message);
  expect(w.queue.submitted).toEqual([]);
  expect(w.files()).toBe(0);
  w.queue = new FakeQueue();
  expect(await w.start().ask(upload("index.js"))).toContain("Queued for approval");
});

test.each([
  ["deployment", () => deploy(), 6],
  ["upload", () => upload("index.js"), 5],
])("one Worker's connection sends no %s once another Worker has its name", async (_, change, reads) => {
  // From request number `after` on, the connected Worker is renamed and "api" is another one.
  const moved = (after: number) => {
    const w = world(undefined, API_WORKER);
    const at = { after };
    w.respond = () => {
      const { path } = w.asked.at(-1)!;
      if (w.asked.length <= at.after || !/^\/workers\/(api|w1)$/.test(path)) return undefined;
      const result = path.endsWith("w1") ? { id: "w1", name: "old-api" } : { id: "w2", name: "api" };
      return Response.json({ success: true, errors: [], messages: [], result });
    };
    return { w, at, ...w.start() };
  };
  for (let after = 0; after < reads; after++) {
    const { w, ask } = moved(after);
    await ask(change());
    expect([after, w.queue.submitted.length]).toEqual([after, 0]);
  }
  const { w, at, ask, approve } = moved(Infinity);
  expect(await ask(change())).toContain("Queued for approval");
  expect(w.asked).toHaveLength(reads);
  at.after = reads;
  expect((await approve(1)).applied).toEqual([]);
  expect(w.changes()).toBe(0);
});

test.each([
  ["the account", undefined, 4],
  ["one Worker", API_WORKER, 5],
])("an upload denied while %s's connection reads it is never shown without files", async (_, binding, last) => {
  // Up to the last request after which it can no longer be shown.
  for (let nth = 1; nth <= last; nth++) {
    const w = world(undefined, binding);
    const { gate, ask, session } = w.start();
    await ask(upload("index.js"));
    const before = w.asked.length;
    w.respond = () => {
      if (w.asked.length === before + nth) void gate.rejectAction(1);
      return undefined;
    };
    using open = await session();
    const url = `${WORKERS}/workers/api/versions/waiting-for-approval-1?include=modules`;
    expect(await (await open.fetch(new Request(url))).text()).toContain("no longer waiting");
    expect(w.asked.length).toBeGreaterThanOrEqual(before + nth);
  }
});

test("the same change asked for by two scripts at once is queued once", async () => {
  const w = world();
  const { ask, approve } = w.start();
  const answers = await Promise.all([ask(upload("index.js")), ask(upload("index.js"))]);
  expect(answers.map((answer) => /^(Already q|Q)ueued for approval as action 1,/.test(answer!))).toEqual([true, true]);
  expect(answers.filter((answer) => answer!.startsWith("Already"))).toHaveLength(1);
  expect(w.queue.submitted).toHaveLength(1);
  // The other's copy is gone, and the one that is waiting still has its own.
  expect(w.files()).toBe(1);
  expect(await approve(1)).toEqual({ applied: [1] });
  expect(w.changes()).toBe(1);
});

test("a change that could not be queued does not hold up the next one", async () => {
  const w = world();
  const { ask } = w.start();
  const failing = new FakeQueue();
  failing.submitAction = async () => Promise.reject(new Error("no answer"));
  const answers = await Promise.all([ask(deploy("v1"), failing), ask(deploy("v2"))]);
  expect(answers[0]).toMatch(/^Not sent: what is live now/);
  expect(answers[1]).toContain("Queued for approval as action");
});

test.each(["Cloudflare answers", "the sign-in is read", "the Workshop is asked if the turn goes on"])(
  "a change is not submitted once its command gives up while %s",
  async (when) => {
    // The first gives up before anything is asked.
    let gaveUpAt = -1;
    for (let last = false; !last; ) {
      gaveUpAt += 1;
      const w = world();
      const { session } = w.start();
      using open = await session();
      const command = new AbortController();
      if (gaveUpAt === 0) command.abort();
      let waits = 0;
      const wait = () => {
        waits += 1;
        if (waits === gaveUpAt) command.abort();
        return undefined;
      };
      if (when.includes("answers")) w.fetchAs = wait;
      else if (when.includes("sign-in")) Object.defineProperty(w, "connectError", { get: wait });
      else w.queue.requireLive = async () => wait();
      await open.fetch(new Request(upload("index.js"), { signal: command.signal }));
      last = waits < gaveUpAt;
      if (!last && when.includes("answers")) expect(waits, "nothing more is asked").toBe(gaveUpAt);
      expect(w.queue.submitted.length, `gave up at wait ${gaveUpAt}`).toBe(last ? 1 : 0);
      expect(w.files()).toBe(last ? 1 : 0);
      // Another command of the same script can still ask.
      const again = await open.fetch(upload("index.js"));
      expect(await again.text()).toContain(last ? "Already queued" : "Queued for approval");
    }
    expect(gaveUpAt).toBeGreaterThan(1);
  },
);

test.each(["the same script", "a later script"])(
  "a change whose submission was not confirmed is not queued again by %s",
  async (by) => {
    const w = world();
    const { session, ask, approve } = w.start();
    using open = await session();
    w.queue.losing = true;
    await open.fetch(upload("a.js"));
    // Nor while the Workshop still cannot say if it has the first.
    await expect(open.fetch(upload("a.js"))).rejects.toThrow("The connection was lost.");
    expect(w.queue.submitted).toHaveLength(1);
    w.queue.losing = false;
    if (by === "the same script") await open.fetch(upload("a.js"));
    else await ask(upload("a.js"));
    expect(w.queue.submitted).toHaveLength(1);
    expect(await approve(1)).toEqual({ applied: [1] });
    expect(w.changes()).toBe(1);
  },
);

test.each([
  ["just before", -1, 1],
  ["at", 0, 0],
])("a change whose last check ends %s its command's deadline, with no word from the command", async (_, late, submitted) => {
  const w = world();
  const { session } = w.start();
  using open = await session();
  const deadline = Date.now() + 60_000;
  using clock = vi.spyOn(Date, "now");
  w.queue.requireLive = async () => void clock.mockReturnValue(deadline + late);
  const answer = await open.fetch(upload("index.js"), deadline);
  expect(await answer.text()).toContain(submitted ? "Queued for approval" : "this session has ended");
  expect(w.queue.submitted).toHaveLength(submitted);
  expect(w.files()).toBe(submitted);
});

test("a change that was submitted in time stays when the deadline then passes", async () => {
  const w = world();
  const { session, approve } = w.start();
  using open = await session();
  const deadline = Date.now() + 60_000;
  using clock = vi.spyOn(Date, "now");
  const submit = w.queue.submitAction.bind(w.queue);
  w.queue.submitAction = async (id, description) => {
    clock.mockReturnValue(deadline + 1);
    await submit(id, description);
  };
  await open.fetch(upload("index.js"), deadline);
  expect(w.queue.submitted).toHaveLength(1);
  expect(await approve(1)).toEqual({ applied: [1] });
});

test("a change that was already submitted stays when its command gives up", async () => {
  const w = world();
  const { ask, approve } = w.start();
  const command = new AbortController();
  const submit = w.queue.submitAction.bind(w.queue);
  w.queue.submitAction = async (id, description) => {
    command.abort();
    await submit(id, description);
  };
  await ask(new Request(upload("index.js"), { signal: command.signal }));
  expect(await ask(upload("index.js"))).toContain("Already queued for approval as action 1");
  expect(w.queue.submitted).toHaveLength(1);
  expect(await approve(1)).toEqual({ applied: [1] });
});

test("asking for a change records only what its card shows", async () => {
  for (const binding of [undefined, API_WORKER]) {
    const w = world(undefined, binding);
    await w.start().ask(deploy());
    expect(w.queue.observations.map(({ title }) => title)).toEqual([
      "What is live, to prepare POST /accounts/{account_id}/workers/scripts/{script_name}/deployments",
    ]);
    expect(w.queue.observations[0]!.subresources).toContain(`account/${API_WORKER.accountId}/worker/w1`);
  }
});

test("no script's request goes through the gate's own routes for changes", async () => {
  const w = world();
  const { ask } = w.start();
  const url = `https://api.cloudflare.com/client/v4/accounts/${API_WORKER.accountId}/workers/workers/w1/versions`;
  expect(await ask(new Request(url, { method: "POST", body: "{}" }))).toContain("is not a change this connection offers");
  await ask(deploy());
  // The gate's own card for it would have a space in its kind, and say nothing of what is live.
  expect(w.queue.submitted.map(({ description }) => description.fields![0]!.label)).toEqual(["Live now"]);
  expect(w.changes()).toBe(0);
});

/** An upload of one file, described by `metadata` with its keys in the order given. */
function described(metadata: object, content = "x", type = "application/javascript+module") {
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  form.set("a.js", new File([content], "a.js", { type }));
  return new Request(`${WORKERS}/scripts/api/versions`, { method: "POST", body: form });
}
const FLAGS = ["nodejs_compat", "global_navigator"];
const NOTES = { "workers/message": "m", "workers/tag": "t" };
const METADATA = { main_module: "a.js", compatibility_flags: FLAGS, annotations: NOTES };
const REORDERED = {
  annotations: { "workers/tag": "t", "workers/message": "m" },
  compatibility_flags: FLAGS,
  main_module: "a.js",
};
const OTHERS: [string, () => Request][] = [
  ["an array in another order", () => described({ ...METADATA, compatibility_flags: FLAGS.toReversed() })],
  ["another value", () => described({ ...METADATA, annotations: { ...NOTES, "workers/tag": "u" } })],
  ["a field left out", () => described({ main_module: "a.js", compatibility_flags: FLAGS })],
  ["other file contents", () => described(METADATA, "y")],
  ["another file type", () => described(METADATA, "x", "text/plain")],
];

test("an upload already waiting is not queued again with its JSON keys in another order", async () => {
  const w = world();
  const { ask } = w.start();
  await ask(described(METADATA));
  expect(await ask(described(REORDERED))).toContain("Already queued for approval as action 1");
  expect(w.queue.submitted).toHaveLength(1);
});

test("an upload with an unknown outcome is not queued again with its JSON keys in another order", async () => {
  const w = world(async () => Promise.reject(new Error("reset")));
  const { ask, approve } = w.start();
  await ask(described(METADATA));
  await approve(1);
  expect(await ask(described(REORDERED))).toContain("may have happened");
  expect(w.queue.submitted).toHaveLength(1);
});

test.each(OTHERS)("an upload with %s is a change of its own", async (_, other) => {
  const w = world(async () => Promise.reject(new Error("reset")));
  const { ask, approve } = w.start();
  await ask(described(METADATA));
  // Beside the first while it waits, and again once nobody knows if that one happened.
  expect(await ask(other())).toContain("Queued for approval as action 2");
  await approve(1);
  await w.start().gate.rejectAction(2);
  expect(await ask(other())).toContain("Queued for approval as action 3");
});

describe("an upload that keeps live bindings, asked for again after another version went live", () => {
  /** What the upload is filled in from then differs, though the script asks for the same. */
  const bound = (send?: () => Promise<Sent>) => {
    const w = world(send);
    w.bindings = [{ type: "kv_namespace", name: "KV", namespace_id: "n" }];
    return { w, deployed: () => Object.assign(w, { deployment: "d2", live: "v9" }) };
  };
  const unanswered = async () => Promise.reject(new Error("reset"));

  test("is not queued while the first may have happened", async () => {
    const { w, deployed } = bound(unanswered);
    const { ask, approve } = w.start();
    await ask(described(METADATA));
    await approve(1);
    deployed();
    expect(await ask(described(REORDERED))).toContain("may have happened");
    expect(w.queue.submitted).toHaveLength(1);
    await w.start().gate.rejectAction(1);
    expect(await ask(described(METADATA))).toContain("Queued for approval as action 2");
  });

  test("is not queued while the Workshop has not confirmed the first, and only one can be sent", async () => {
    const { w, deployed } = bound();
    const { session, ask, approve } = w.start();
    using open = await session();
    w.queue.losing = true;
    await open.fetch(described(METADATA));
    deployed();
    await expect(open.fetch(described(REORDERED))).rejects.toThrow("The connection was lost.");
    expect(w.queue.submitted).toHaveLength(1);
    w.queue.losing = false;
    expect(await ask(described(REORDERED))).toContain("Queued for approval as action 2");
    expect((await approve(1)).failed?.message).toContain("what it was prepared against has changed");
    expect(await approve(2)).toEqual({ applied: [2] });
    expect(w.changes()).toBe(1);
  });

  test("replaces the first while that waits, which can then no longer be sent", async () => {
    const { w, deployed } = bound();
    const { ask, approve } = w.start();
    await ask(described(METADATA));
    deployed();
    expect(await ask(described(METADATA))).toContain("Queued for approval as action 2");
    expect((await approve(1)).failed?.message).toContain("what it was prepared against has changed");
    expect(await approve(2)).toEqual({ applied: [2] });
    expect(w.changes()).toBe(1);
  });

  test.each(OTHERS)("is a change of its own with %s", async (_, other) => {
    const { w, deployed } = bound(unanswered);
    const { ask, approve } = w.start();
    await ask(described(METADATA));
    await approve(1);
    deployed();
    expect(await ask(other())).toContain("Queued for approval as action 2");
  });

  test("is queued from a chat that cannot see the first", async () => {
    const { w, deployed } = bound(unanswered);
    const { ask, approve } = w.start();
    await ask(described(METADATA));
    await approve(1);
    deployed();
    using other = await w.start().gate.open(stub(w.queue), { branch: { branch: "another chat" }, canAsk: true });
    expect(await (await other.fetch(described(METADATA))).text()).toContain("Queued for approval as action 2");
  });
});

test("an upload with an unknown outcome is not queued again", async () => {
  const w = world(async () => {
    throw new Error("reset");
  });
  const { ask, approve } = w.start();
  await ask(upload("a.js"));
  await approve(1);
  expect(w.changes()).toBe(1);
  await ask(upload("a.js"));
  expect(w.queue.submitted).toHaveLength(1);
});

test.each([
  ["upload", upload("index.js"), "workers/w1/versions"],
  ["deploy", deploy(), "scripts/api/deployments"],
])("a waiting %s that was saved as an action of its own is never sent", async (kind, request, path) => {
  const w = world();
  // As it was stored before changes became ordinary requests.
  const payload = {
    title: "Old", url: `${WORKERS}/${path}`, body: "{}", asked: "{}", queuedAt: "2026-12-27T12:00:00.000Z",
    state: { facts: { Worker: "w1", "live deployment": "d1" }, live: [{ version_id: "v0", percentage: 100 }] },
  };
  const fence = { generation: "one", origin: "https://api.cloudflare.com/client/v4", autoApprovable: false };
  w.storage.kv.put("http-gate:action:1", {
    state: "pending", action: { kind, payload }, fence, view: { branch: "chat" }, v: 2,
  });
  w.storage.kv.put("http-gate:nextActionId", 2);
  const { gate, ask, approve } = w.start();
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ action: 1, retryable: false, message: expect.stringContaining("Reject it") });
  await gate.rejectAction(1);
  expect(w.changes()).toBe(0);
  // The same request can be made again, and takes an approval of its own.
  expect(await ask(request)).toContain("as action 2");
  expect(await approve(2)).toEqual({ applied: [2] });
  expect(w.changes()).toBe(1);
});
