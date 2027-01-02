import { FakeQueue } from "./fakes";
import { describe, expect, test, vi } from "vitest";
import { upload as uploadRule } from "../../src/workers/upload";
import "./workerd-streams";
import { sentByCf, API_WORKER, deploy, type Sent, stub, upload, WORKERS, world, type World } from "./gate-setup";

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
  rewrite(w, "change-body:", to);
  const { applied, failed } = await approve(1);
  expect(applied).toEqual([]);
  expect(failed!.message).toMatch(/^Request 1, .*was not sent: a file of it could not be read/);
  expect(failed).not.toHaveProperty("outcomeUnknown");
  expect(w.changes()).toBe(0);
  await gate.rejectAction(1);
  expect(w.files()).toBe(0);
  expect(await ask(upload("index.js"))).toContain("Queued for approval as action 2,");
});

test("an upload that a release would now write differently is not sent", async () => {
  const w = world();
  const { gate, ask, approve } = w.start();
  await ask(upload("index.js"));
  const { plan } = uploadRule;
  const changed = vi.spyOn(uploadRule, "plan").mockImplementation(async (...given) => {
    const planned = await plan(...given);
    return "refuse" in planned ? planned : { ...planned, body: { ...planned.body, compatibility_date: "2026-01-01" } };
  });
  const { failed } = await approve(1);
  changed.mockRestore();
  expect(failed).toMatchObject({ action: 1, retryable: false });
  expect(failed!.message).toContain("what it would send has changed");
  expect(w.changes()).toBe(0);
  await gate.rejectAction(1);
  expect(await ask(upload("index.js"))).toContain("Queued for approval as action 2");
});

test("files that take several pieces to send arrive whole, and so does an empty one", async () => {
  const w = world();
  const { ask, approve } = w.start();
  // Around the store's 1 MiB pieces, none of which base64 can write without carrying bytes over.
  const files = [2 ** 20 - 1, 2 ** 20, 2 ** 20 + 1, 0].map((size) => "\u00e9x".repeat(size).slice(0, size));
  const form = new FormData();
  form.set("metadata", JSON.stringify({ main_module: "0.js" }));
  for (const [i, text] of files.entries())
    form.set(`${i}.js`, new File([text], `${i}.js`, { type: "application/javascript+module" }));
  expect(await ask(sentByCf(form))).toContain("Queued for approval as action 1");
  expect(await approve(1)).toEqual({ applied: [1] });
  const { modules } = JSON.parse(w.asked.find(({ method }) => method === "POST")!.body);
  expect(
    modules.map(({ content_base64 }: { content_base64: string }) => Buffer.from(content_base64, "base64").toString()),
  ).toEqual(files);
});

test("a file that goes bad while it is sent never makes a whole request", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(upload("a.js", "b.js"));
  const { get } = w.storage.kv;
  let reads = 0;
  // Checked once before it is sent, and read again as it is.
  w.storage.kv.get = <T>(key: string) => {
    const value = get<T>(key);
    if (!(value instanceof Uint8Array)) return value;
    return (++reads > 2 ? new Uint8Array(value.length) : value) as T;
  };
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ outcomeUnknown: true });
  expect(reads).toBe(3);
  // The fake Cloudflare counts a request once it has read all of it.
  expect(w.changes()).toBe(0);
});

test("one upload of a connection is taken in at a time, and one that stalls goes with its script", async () => {
  const w = world();
  const { session } = w.start();
  const stalled = await session();
  using other = await session();
  const pulled = Promise.withResolvers<void>();
  const body = new ReadableStream({ pull: () => pulled.resolve() }, { highWaterMark: 0 });
  const first = stalled.fetch(
    new Request(`${WORKERS}/scripts/api/versions`, {
      method: "POST", headers: { "content-type": "multipart/form-data; boundary=b" }, body, duplex: "half",
    } as RequestInit),
  );
  await pulled.promise;
  let isAnswered = false;
  const second = other.fetch(upload("index.js")).finally(() => (isAnswered = true));
  // Reads do not wait for it.
  expect((await other.fetch(new Request(`${WORKERS}/scripts/api/deployments`))).status).toBe(200);
  expect(isAnswered).toBe(false);

  stalled[Symbol.dispose]();
  expect(await (await second).text()).toContain("Queued for approval as action 1");
  expect((await first).ok).toBe(false);
  expect(w.queue.submitted).toHaveLength(1);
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
    if (key.startsWith("change-body")) throw new Error("storage unavailable");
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

/** Asks for another deployment from a chat that waits on nothing yet, and gives its number. */
async function askElsewhere(w: World, gate: ReturnType<World["start"]>["gate"], version: string) {
  using other = await gate.open(stub(w.queue), { branch: { branch: version }, canAsk: true });
  const text = await (await other.fetch(deploy(version))).text();
  return Number(/Queued for approval as action (\d+)/.exec(text)![1]);
}

test.each(["left alone", "denied", "asked about after a restart"])(
  "a deployment with an unknown outcome holds back the next one to its Worker when %s",
  async (how) => {
    let status = 500;
    const w = world(async () => ({ status }));
    let { gate, ask, approve } = w.start();
    await ask(deploy());
    const next = await askElsewhere(w, gate, "v2");
    const { failed } = await approve(1);
    expect(failed).toMatchObject({ retryable: false, outcomeUnknown: true });
    expect(failed!.message).toContain("Denying it does not stop it");
    status = 200;
    if (how === "denied") await gate.rejectAction(1);
    if (how === "asked about after a restart") ({ gate, ask, approve } = w.start());
    const held = (await gate.applyActions({ branch: "v2" }, [next])).failed;
    expect(held).toMatchObject({ action: next, retryable: true });
    expect(held!.message).toMatch(
      /was not sent: .* started 2026-12-31 10:03 UTC has no known outcome/,
    );
    expect(w.changes()).toBe(1);
    // It waits as before, and is sent once nothing holds it back.
    w.marks.clear();
    expect(await gate.applyActions({ branch: "v2" }, [next])).toEqual({ applied: [next] });
  },
);

test("what is live says nothing about a deployment whose outcome is unknown", async () => {
  let status = 500;
  const w = world(async () => ({ status }));
  const { gate, ask, approve } = w.start();
  await ask(deploy());
  await approve(1);
  status = 200;
  // The version it asked for is live now, but someone else can have deployed that.
  Object.assign(w, { deployment: "d2", live: "v1" });
  const next = await askElsewhere(w, gate, "v2");
  const { failed } = await gate.applyActions({ branch: "v2" }, [next]);
  expect(failed!.message).toContain("has no known outcome");
  expect(w.changes()).toBe(1);
});

test.each<[string, number, object]>([
  ["done", 200, { applied: [1] }],
  ["refused", 400, { failed: { retryable: false } }],
  ["turned away", 429, { failed: { retryable: true } }],
])("a deployment that was %s holds nothing back", async (_, status, expected) => {
  const w = world(async () => ({ status }));
  const { ask, approve } = w.start();
  await ask(deploy());
  expect(await approve(1)).toMatchObject(expected);
  expect(w.changes()).toBe(1);
  expect(w.marks.size).toBe(0);
});

/** A body that ends in an error once `text` was read, as when the connection drops. */
const cutShort = (text = '{"success":') => {
  let isSent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (isSent) return controller.error(new Error("The connection was lost."));
      isSent = true;
      controller.enqueue(new TextEncoder().encode(text));
    },
  });
};

test.each([
  ["a deployment", deploy],
  ["an upload", () => upload("index.js")],
])("%s that Cloudflare accepted is done, though the rest of its answer is lost", async (_, change) => {
  const w = world(async () => ({ status: 200, stream: cutShort() }));
  const { ask, approve } = w.start();
  await ask(change());
  expect(await approve(1)).toEqual({ applied: [1] });
  expect(w.marks.size).toBe(0);
  await ask(deploy("v2"));
  expect(await approve(2)).toEqual({ applied: [2] });
  expect(w.changes()).toBe(2);
});

test("an accepted change does not wait for an answer that never ends, and lets go of it", async () => {
  const cancel = vi.fn();
  const w = world(async () => ({ status: 200, stream: new ReadableStream({ cancel }) }));
  const { ask, approve } = w.start();
  await ask(deploy());
  expect(await approve(1)).toEqual({ applied: [1] });
  expect(cancel).toHaveBeenCalledOnce();
});

test.each([
  ["a refusal", 400, { retryable: false }, 0],
  ["a timeout", 408, { retryable: false, outcomeUnknown: true }, 1],
  ["an error", 500, { retryable: false, outcomeUnknown: true }, 1],
  ["a redirect", 302, { retryable: false, outcomeUnknown: true }, 1],
])("%s whose explanation is lost is judged by its status", async (_, status, failed, marks) => {
  const w = world(async () => ({ status, stream: cutShort() }));
  const { ask, approve } = w.start();
  await ask(deploy());
  const outcome = await approve(1);
  expect(outcome).toMatchObject({ applied: [], failed });
  if (status === 400) expect(outcome.failed).not.toHaveProperty("outcomeUnknown");
  expect(w.marks.size).toBe(marks);
});

test("a deployment is marked before it looks at what is live, and not once it is stopped", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  const marked: boolean[] = [];
  w.respond = () => void marked.push(w.marks.has("w1"));
  w.deployment = "d2";
  expect((await approve(1)).failed!.message).toContain("has changed since");
  expect(marked.length).toBeGreaterThan(0);
  expect(marked).not.toContain(false);
  expect(w.changes()).toBe(0);
  expect(w.marks.size).toBe(0);
});

test("a deployment cut short while it is sent stays marked", async () => {
  const w = world(() => new Promise(() => {}));
  const { ask, approve } = w.start();
  await ask(deploy());
  void approve(1);
  await expect.poll(w.changes).toBe(1);
  await w.start().approve(1);
  expect([...w.marks.keys()]).toEqual(["w1"]);
});

test("an upload neither leaves a mark nor waits for one, as it changes nothing for visitors", async () => {
  let status = 500;
  const w = world(async () => ({ status }));
  const { gate, ask, approve } = w.start();
  await ask(upload("a.js"));
  expect((await approve(1)).failed).toMatchObject({ outcomeUnknown: true });
  expect(w.marks.size).toBe(0);
  await gate.rejectAction(1);
  status = 200;
  w.marks.set("w1", "another attempt");
  await ask(upload("b.js"));
  expect(await approve(2)).toEqual({ applied: [2] });
});

test("a deployment that was sent stays done when its mark cannot be removed", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  w.settleErrors = Array.from({ length: 2 }, () => new Error("storage unavailable"));
  expect(await approve(1)).toEqual({ applied: [1] });
  expect(w.changes()).toBe(1);
  expect(w.marks.size).toBe(1);
});

test.each<[string, (w: World) => void]>([
  ["whose mark was set but not confirmed", (w) => void (w.startError = new Error("no answer"))],
  [
    "whose mark is not removed at first",
    (w) => {
      w.respond = () => Response.json({}, { status: 503 });
      w.settleErrors = [new Error("no answer")];
    },
  ],
])("a deployment that was never sent, %s, can be approved again", async (_, fail) => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  fail(w);
  expect((await approve(1)).failed).toMatchObject({ retryable: true });
  expect(w.changes()).toBe(0);
  expect(w.marks.size).toBe(0);
  Object.assign(w, { startError: undefined, respond: undefined });
  expect(await approve(1)).toEqual({ applied: [1] });
});

test("each attempt to send a deployment has an ID of its own, even of the same change", async () => {
  const w = world(async () => ({ status: 429 }));
  const { ask, approve } = w.start();
  await ask(deploy());
  const attempts = new Set<string | undefined>();
  w.respond = () => void attempts.add(w.marks.get("w1"));
  await approve(1);
  await approve(1);
  expect(attempts.size).toBe(2);
  expect(attempts).not.toContain(undefined);
});

test("Cloudflare's refusal is final, shown to the user, and known to change nothing", async () => {
  const body = { errors: [{ code: 10021, message: "No such version" }] };
  const { ask, approve } = world(async () => ({ status: 400, body })).start();
  await ask(deploy());
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ retryable: false });
  expect(failed).not.toHaveProperty("outcomeUnknown");
  expect(failed!.message).toContain(
    "so nothing changed: HTTP 400, Cloudflare error 10021.",
  );
});

test.each([
  ["what it quoted", [{ code: 10021, message: 'Binding "KEY" has text "s3cret"' }], ", Cloudflare error 10021"],
  ["a repeated code", [1, 2, 1].map((code) => ({ code, message: "s3cret" })), ", Cloudflare error 1, 2"],
  ["codes past the fifth", [1, 2, 3, 4, 5, 6].map((code) => ({ code, message: "" })), ", Cloudflare error 1, 2, 3, 4, 5"],
  ["a code that is not a number", [{ code: "s3cret", message: "s3cret" }], ""],
  ["an answer with no errors", undefined, ""],
])("Cloudflare's refusal is kept without %s", async (_, errors, reason) => {
  const w = world(async () => ({ status: 403, body: { errors } }));
  const { gate, ask, approve } = w.start();
  await ask(upload("index.js"));
  const { failed } = await approve(1);
  expect(failed!.message).toContain(`so nothing changed: HTTP 403${reason}. Deny this request`);
  const { anchor } = w.queue.submitted[0]!.description.location!;
  const shown = await gate.preview(stub(w.queue), anchor);
  expect(shown).toMatchObject({ state: "failed", reason: failed!.message });
  expect(JSON.stringify([...w.storage.kv.list({ prefix: "" })])).not.toContain("s3cret");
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
    message: expect.stringMatching(/^Request 1, .*was not sent: Cloudflare access has expired. Reconnect the account/),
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

test("a second change waits for the first to be decided, as approving it would send both", async () => {
  const w = world();
  const { gate, ask, approve } = w.start();
  expect(await ask(deploy("v1"))).toContain("Queued for approval as action 1,");
  expect(await ask(deploy("v1"))).toContain("Already queued for approval as action 1,");
  for (const other of [deploy("v2"), upload("index.js")]) {
    expect(await ask(other)).toMatch(/^Not sent: action 1, .* to v1", still waits for the user, .* approve or deny it, then run this again/);
  }
  expect(w.queue.submitted).toHaveLength(1);
  await gate.rejectAction(1);
  expect(await ask(deploy("v2"))).toContain("Queued for approval as action 2,");
  expect(await approve(2)).toEqual({ applied: [2] });
  expect(await ask(deploy("v1"))).toContain("Queued for approval as action 3,");
});

test("a change waits for none that only another chat can see", async () => {
  const w = world();
  const { gate, ask } = w.start();
  await ask(deploy("v1"));
  using other = await gate.open(stub(w.queue), { branch: { branch: "another chat" }, canAsk: true });
  expect(await (await other.fetch(upload("index.js"), undefined, "cf")).text()).toContain("Queued for approval as action 2");
});

test.each([
  ["was refused", async () => ({ status: 400 }), "was not done, and has to be denied first"],
  ["may have happened", async () => Promise.reject(new Error("reset")), "may have happened. Check what is live"],
])("a second change waits for one that %s to be denied", async (_, send, why) => {
  const w = world(send);
  const { gate, ask, approve } = w.start();
  await ask(deploy("v1"));
  await approve(1);
  expect(await ask(upload("index.js"))).toContain(why);
  expect(w.queue.submitted).toHaveLength(1);
  await gate.rejectAction(1);
  expect(await ask(upload("index.js"))).toContain("Queued for approval as action 2");
});

test("a second change is not queued while the Workshop may hold one it never confirmed", async () => {
  const w = world();
  const { ask } = w.start();
  const submitting = Promise.withResolvers<void>();
  const lost = Promise.withResolvers<void>();
  const losing = new FakeQueue();
  losing.submitAction = async () => {
    submitting.resolve();
    await lost.promise;
  };
  losing.holdsAction = () => lost.promise.then(() => false);
  const first = ask(deploy("v1"), losing);
  await submitting.promise;
  // Opened before the answer is lost, so it is too early to ask what became of the first.
  const second = ask(upload("index.js"));
  await vi.waitFor(() => expect(w.queue.observations).toHaveLength(1));
  lost.reject(new Error("The connection was lost."));
  await first;
  expect(await second).toContain("Not sent: action 1, ");
  expect(w.queue.submitted).toEqual([]);
});

test("a change is not sent once what it was prepared against is different", async () => {
  const w = world();
  const { gate, ask, approve } = w.start();
  await ask(deploy());
  w.deployment = "d2";
  expect(await ask(deploy())).toContain("Ask the user to approve or deny it");
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ action: 1, retryable: false });
  expect(failed!.message).toContain("what it was prepared against has changed");
  expect(w.changes()).toBe(0);
  await gate.rejectAction(1);
  expect(await ask(deploy())).toContain("Queued for approval as action 2,");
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
      if (!full && w.files() === 0) {
        full = true;
        throw new Error("storage is full");
      }
      return transactionSync(run);
    };
  }
  if (what.startsWith("the card")) {
    w.storage.kv.get = <T>(key: string) => {
      if (key.startsWith("change-body:")) throw new Error("cannot be read");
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
  ["deployment", () => deploy(), 5],
  ["upload", () => upload("index.js"), 4],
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
  const submitting = Promise.withResolvers<void>();
  failing.submitAction = async () => {
    submitting.resolve();
    throw new Error("no answer");
  };
  const first = ask(deploy("v1"), failing);
  await submitting.promise;
  const second = ask(deploy("v2"));
  expect(await first).toMatch(/^Not sent: what is live now/);
  expect(await second).toContain("Queued for approval as action");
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
      // As bytes, since Node 24.19 throws when a form is given up on while it is read.
      const sent = upload("index.js");
      const body = await sent.arrayBuffer();
      await open.fetch(new Request(sent, { method: "POST", body, signal: command.signal }));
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
    expect(await (await open.fetch(upload("a.js"))).text()).toContain("could not be checked, sent or shown");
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
      'What is live in Worker "api", to check a change',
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

/** An upload of two files, described by `metadata` with its keys in the order given. */
function described(metadata: object, content = "x", type = "application/javascript+module", name = "b.js") {
  const form = new FormData();
  form.set("metadata", JSON.stringify(metadata));
  form.set("a.js", new File(["x"], "a.js", { type: "application/javascript+module" }));
  form.set(name, new File([content], name, { type }));
  return sentByCf(form);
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
  ["another file name", () => described(METADATA, "x", undefined, "c.js")],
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

test.each(OTHERS)("an upload with %s is not taken for the one that waits", async (_, other) => {
  const w = world();
  const { ask } = w.start();
  await ask(described(METADATA));
  expect(await ask(other())).toContain("Not sent: action 1, ");
  expect(w.queue.submitted).toHaveLength(1);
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
    expect(await (await open.fetch(described(REORDERED))).text()).toContain("could not be checked, sent or shown");
    expect(w.queue.submitted).toHaveLength(1);
    w.queue.losing = false;
    expect(await ask(described(REORDERED))).toContain("Not sent: action 1, ");
    expect((await approve(1)).failed?.message).toContain("what it was prepared against has changed");
    expect(w.changes()).toBe(0);
  });

  test("is queued once the first, which can no longer be sent, is denied", async () => {
    const { w, deployed } = bound();
    const { gate, ask, approve } = w.start();
    await ask(described(METADATA));
    deployed();
    expect(await ask(described(METADATA))).toContain("Not sent: action 1, ");
    expect((await approve(1)).failed?.message).toContain("what it was prepared against has changed");
    await gate.rejectAction(1);
    expect(await ask(described(METADATA))).toContain("Queued for approval as action 2");
    expect(await approve(2)).toEqual({ applied: [2] });
    expect(w.changes()).toBe(1);
  });

  test("is queued from a chat that cannot see the first", async () => {
    const { w, deployed } = bound(unanswered);
    const { ask, approve } = w.start();
    await ask(described(METADATA));
    await approve(1);
    deployed();
    using other = await w.start().gate.open(stub(w.queue), { branch: { branch: "another chat" }, canAsk: true });
    expect(await (await other.fetch(described(METADATA), undefined, "cf")).text()).toContain("Queued for approval as action 2");
  });
});

test("a preview opened while an upload is being sent compares nothing", async () => {
  let shown: unknown;
  const w = world(async () => {
    shown = await gate.preview(stub(w.queue), w.queue.submitted[0]!.description.location!.anchor);
    return { status: 200 };
  });
  const { gate, ask, approve } = w.start();
  await ask(upload("index.js"));
  expect(await approve(1)).toEqual({ applied: [1] });
  expect(shown).toMatchObject({ state: "unavailable", reason: expect.stringContaining("being sent now") });
});

describe.each(["Cloudflare answers", "the workspace allows it"])(
  "a change decided while its preview waits until %s",
  (moment) => {
    /** Previews an upload, and runs `decide` while the preview waits. */
    async function previewDuring(
      decide: (at: Pick<ReturnType<World["start"]>, "gate" | "approve">) => Promise<unknown>,
      send?: () => Promise<Sent>,
    ) {
      const w = world(send);
      const { gate, ask, approve } = w.start();
      await ask(upload("index.js"));
      const { anchor } = w.queue.submitted[0]!.description.location!;
      let decided = 0;
      const once = async () => {
        if (!decided++) await decide({ gate, approve });
      };
      if (moment === "Cloudflare answers") w.respond = async () => void (await once());
      else {
        const observe = w.queue.authorizeObservation.bind(w.queue);
        w.queue.authorizeObservation = async (description) => {
          await once();
          return observe(description);
        };
      }
      const shown = await gate.preview(stub(w.queue), anchor);
      expect(decided).toBeGreaterThan(0);
      return shown;
    }

    test("is not shown as waiting after it was sent", async () => {
      expect(await previewDuring(({ approve }) => approve(1))).toEqual({ state: "settled" });
    });

    test("is not shown as waiting after it was denied", async () => {
      expect(await previewDuring(({ gate }) => gate.rejectAction(1))).toEqual({ state: "settled" });
    });

    test.each([
      [400, "was refused by Cloudflare", false],
      [502, "may or may not have happened", true],
    ])("is shown as failed after HTTP %i", async (status, reason, isUnknown) => {
      const shown = await previewDuring(({ approve }) => approve(1), async () => ({ status }));
      expect(shown).toMatchObject({
        state: "failed",
        reason: expect.stringContaining(reason),
        isUnknown,
      });
    });

    test("is shown as being sent while it is", async () => {
      let sending = () => {};
      const sent = new Promise<void>((resolve) => (sending = resolve));
      const shown = await previewDuring(
        ({ approve }) => {
          void approve(1);
          return sent;
        },
        () => {
          sending();
          return new Promise(() => {});
        },
      );
      expect(shown).toMatchObject({
        state: "unavailable",
        reason: expect.stringContaining("being sent now"),
      });
    });

    test("still waits if it can be approved again", async () => {
      const shown = await previewDuring(({ approve }) => approve(1), async () => ({ status: 429 }));
      expect(shown).toMatchObject({ state: "waiting" });
    });
  },
);

test("a preview that fails after its change was decided says so", async () => {
  const w = world();
  const { gate, ask } = w.start();
  await ask(upload("index.js"));
  w.respond = async () => {
    await gate.rejectAction(1);
    return new Response("{}", { status: 500 });
  };
  const { anchor } = w.queue.submitted[0]!.description.location!;
  expect(await gate.preview(stub(w.queue), anchor)).toEqual({ state: "settled" });
});

test("two chats' identical uploads each open their own comparison, even if queued at once", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const w = world();
    const { gate, ask } = w.start();
    await ask(upload("index.js"));
    using other = await gate.open(stub(w.queue), { branch: { branch: "other" }, canAsk: true });
    await (await other.fetch(upload("index.js"), undefined, "cf")).text();
    const [first, second] = w.queue.submitted.map(({ description }) => description.location!.anchor);
    expect(second).not.toBe(first);
    await gate.rejectAction(1);
    expect(await gate.preview(stub(w.queue), first!)).toEqual({ state: "settled" });
    expect(await gate.preview(stub(w.queue), second!)).toMatchObject({ state: "waiting" });
  } finally {
    vi.useRealTimers();
  }
});

test("a change keeps the anchor it was stored with, whichever version made it", async () => {
  const w = world();
  const { ask } = w.start();
  await ask(upload("index.js"));
  const isAction = (value: unknown): value is { action: { payload: { anchor: string } } } =>
    typeof (value as { action?: { payload?: { anchor?: unknown } } })?.action?.payload?.anchor === "string";
  const [key, record] = [...w.storage.kv.list({ prefix: "" })].find(([, value]) => isAction(value))!;
  const older = `change-${"ab".repeat(32)}`;
  (record as { action: { payload: { anchor: string } } }).action.payload.anchor = older;
  w.storage.kv.put(key, record);
  expect(await w.start().gate.preview(stub(w.queue), older)).toMatchObject({ state: "waiting" });
});

test("asking again for a waiting upload keeps the comparison its card links to", async () => {
  const w = world();
  const { gate, ask } = w.start();
  await ask(upload("index.js"));
  await ask(upload("index.js"));
  expect(w.queue.submitted).toHaveLength(1);
  const { anchor } = w.queue.submitted[0]!.description.location!;
  expect(await gate.preview(stub(w.queue), anchor)).toMatchObject({ state: "waiting" });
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

test("a reconnect between two looks at the sign-in stops a change", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  let looks = 0;
  Object.defineProperty(w, "signIn", { get: () => (++looks > 2 ? "two" : "one") });
  const { failed } = await approve(1);
  expect(failed).toMatchObject({ action: 1, retryable: true });
  expect(failed!.message).toMatch(/was not sent: .*reconnected/);
  expect(w.changes()).toBe(0);
});

test("one call applies the changes to one Worker, in that Worker's turn", async () => {
  const w = world();
  const { gate, ask, approve } = w.start();
  const turns: string[] = [];
  w.inTurn = async (workerId, run) => {
    turns.push(workerId);
    await run();
  };
  await ask(deploy());
  const [first, second] = [w.worker, { id: "w2", name: "api" }];
  w.worker = second;
  using other = await gate.open(stub(w.queue), { branch: { branch: "another chat" }, canAsk: true });
  expect(await (await other.fetch(deploy())).text()).toContain("Queued for approval as action 2");

  w.worker = first;
  expect(await approve(1, 2)).toEqual({ applied: [1] });
  w.worker = second;
  expect(await approve(1, 2)).toEqual({ applied: [1, 2] });
  expect(turns).toEqual(["w1", "w2"]);
  // None of these is held any more, so there is nothing to wait for.
  expect(await approve(1, 2)).toEqual({ applied: [1, 2] });
  expect(turns).toHaveLength(2);
  expect(w.changes()).toBe(2);
});

test("approved changes are not sent once the Workshop was told that they were not", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  let late = async () => {};
  w.inTurn = async (_workerId, run) => {
    late = run;
    throw new Error("The account went away.");
  };
  expect((await approve(1)).failed).toMatchObject({ action: 1, retryable: true });
  await late();
  expect(w.changes()).toBe(0);
});

test("a change whose sending was cut short keeps no files once it is denied", async () => {
  const w = world(() => new Promise(() => {}));
  const before = w.start();
  await before.ask(upload("index.js"));
  void before.approve(1);
  await expect.poll(w.changes).toBe(1);
  await w.start().gate.rejectAction(1);
  expect(w.files()).toBe(0);
});

test("a change the Workshop has but never confirmed waits for a sign-in like any other", async () => {
  const w = world();
  const { ask, approve } = w.start();
  w.queue.losing = true;
  await ask(deploy());
  w.queue.losing = false;
  w.signIn = null;
  w.lapsed = true;
  expect((await approve(1)).failed).toMatchObject({ action: 1, retryable: true });
  w.signIn = "one";
  expect(await approve(1)).toEqual({ applied: [1] });
});

test("files that could not be deleted go with a later upload", async () => {
  const w = world();
  const { ask, gate } = w.start();
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await ask(upload("a.js"));
    const remove = w.storage.kv.delete;
    w.storage.kv.delete = (key) => {
      if (key.startsWith("change-body")) throw new Error("storage unavailable");
      return remove(key);
    };
    await gate.rejectAction(1);
    w.storage.kv.delete = remove;
    expect(w.files()).toBe(1);
    vi.advanceTimersByTime(2 * 60 * 60 * 1000);
    await ask(upload("b.js"));
    expect(w.files()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  [{ "retry-after": "9" }, "Forbidden"],
  [{}, "You hit a rate limit"],
])("a 403 that only asks to wait leaves the change queued: %j %s", async (headers, message) => {
  const { ask, approve } = world(async () => ({
    status: 403,
    headers,
    body: { errors: [{ code: 10000, message }] },
  })).start();
  await ask(deploy());
  expect((await approve(1)).failed).toMatchObject({ retryable: true });
});

test.each([429, 500, 503])(
  "a deployment whose version cannot be read at approval (HTTP %s) can be approved again",
  async (status) => {
    const w = world();
    const { ask, approve } = w.start();
    await ask(deploy());
    let left = 1;
    w.respond = async () => {
      const isVersion = w.asked.at(-1)!.path.includes("/versions/");
      return isVersion && left-- > 0 ? Response.json({ success: false }, { status }) : undefined;
    };
    expect((await approve(1)).failed).toMatchObject({ action: 1, retryable: true });
    expect(w.changes()).toBe(0);
    expect(await approve(1)).toEqual({ applied: [1] });
    expect(w.changes()).toBe(1);
  },
);

test("a deployment of a version that is gone at approval is refused for good", async () => {
  const w = world();
  const { ask, approve } = w.start();
  await ask(deploy());
  w.respond = async () =>
    w.asked.at(-1)!.path.endsWith("/versions/v1")
      ? Response.json({ success: false }, { status: 404 })
      : undefined;
  expect((await approve(1)).failed).toMatchObject({ action: 1, retryable: false });
  expect(w.changes()).toBe(0);
});

test("asking to deploy while versions cannot be read does not say the version is missing", async () => {
  const w = world();
  w.respond = async () =>
    w.asked.at(-1)!.path.includes("/versions/") ? Response.json({}, { status: 429 }) : undefined;
  const problem = await w.start().ask(deploy());
  expect(problem).toContain("could not be read");
  expect(problem).not.toContain("no version");
});
