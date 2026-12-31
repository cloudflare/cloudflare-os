import { expect, test } from "vitest";
import {
  ACCOUNT,
  LOGS,
  asked,
  cloudflare,
  equals,
  logSearch,
  run,
} from "./shell-setup";

test("a script finds the version behind an error in the logs", async () => {
  const result = await run(`
    cat > query.json <<'JSON'
    {"queryId":"adhoc","dry":true,"timeframe":{"from":1798416195000,"to":1798419795000},"view":"events","parameters":{}}
JSON
    bad=$(cf o11y telemetry query --body:file query.json |
      jq -r '.events.events[0]["$workers"].scriptVersion.id')
    live=$(cf workers deployments list --worker api |
      jq -r '.deployments[0].versions[0].version_id')
    cf o11y telemetry query --body:file=query.json > /dev/null || exit 1
    if [[ $bad == "$live" ]]; then echo "live version $live is failing"; fi
  `);
  expect(result).toMatchObject({ stdout: "live version v2 is failing\n", exitCode: 0 });
  expect(asked().map((r) => r.method)).toEqual(["POST", "GET", "POST"]);
  expect(result.observations.map((o) => o.title)).toEqual([
    "Worker logs",
    'Live version of Worker "api"',
    "Worker logs",
  ]);
});

test("a telemetry query that would be saved is refused with the fix", async () => {
  const result = await run(
    `cf o11y telemetry query --body '{"queryId":"adhoc","timeframe":{"from":1,"to":2}}'`,
  );
  expect(result.exitCode).not.toBe(0);
  expect(result.stdout + result.stderr).toContain('\\"dry\\": true');
  expect(cloudflare.sent).toEqual([]);
});

test("a log search that finds nothing succeeds only when its fields exist", async () => {
  cloudflare.logs = { count: 0, events: [] };
  const nothing = await run(logSearch([equals("$metadata.level")]));
  expect(nothing).toMatchObject({ exitCode: 0 });

  const group = { kind: "group", filterCombination: "or", filters: [equals(".scriptName")] };
  for (const filter of [equals(".scriptName"), group]) {
    const broken = await run(logSearch([equals("$metadata.level"), filter]));
    expect(broken.exitCode).not.toBe(0);
    expect(broken.stdout + broken.stderr).toContain('has a field named \\".scriptName\\"');
    expect(broken.observations).toHaveLength(1);
  }
});

test("finding nothing in a time range Cloudflare cut short fails", async () => {
  cloudflare.searchedFrom = 1798416195000 + 3_600_000;
  expect((await run(logSearch())).exitCode).toBe(0);
  cloudflare.logs = { count: 0, events: [] };
  const cut = await run(logSearch());
  expect(cut.exitCode).not.toBe(0);
  expect(cut.stdout + cut.stderr).toContain(`keeps no logs from before ${cloudflare.searchedFrom}`);
  // The oldest kept log moves on while a search runs.
  cloudflare.searchedFrom = 1798416195000 + 2_000;
  expect((await run(logSearch())).exitCode).toBe(0);
});

test("a one-Worker connection gets only its own logs, or none", async () => {
  const own = await run(logSearch(), { worker: "api" });
  expect(own.exitCode).toBe(0);
  expect(own.observations[0].subresources).toEqual([`account/${ACCOUNT}/worker/w1`, `account/${ACCOUNT}/telemetry/workers`]);
  expect(JSON.parse(cloudflare.sent.find(({ url }) => url.endsWith("/query"))!.body).parameters.filters).toMatchObject([
    { key: "$metadata.service", value: "api" },
  ]);

  const other = { $metadata: { service: "web", message: "other-secret" } };
  for (const answer of [
    { count: 2, events: [...LOGS.events, other] },
    { count: 0 },
  ]) {
    cloudflare.logs = answer;
    const leaked = await run(logSearch(), { worker: "api" });
    expect(leaked.exitCode).not.toBe(0);
    expect(leaked.stdout + leaked.stderr).toContain("withheld");
    expect(leaked.stdout + leaked.stderr).not.toContain("other-secret");
  }
});

/** A log that names the connected Worker, as one from an earlier Worker with its name does. */
const logOf = (message: string, version?: string) => ({
  $metadata: { service: "api", message },
  $workers: version === undefined ? {} : { scriptVersion: { id: version } },
});

/** The logs of a one-Worker answer, which always come with the same note. */
const only = (events: unknown[]) => ({
  events,
  note: expect.stringContaining("does not prove that nothing matched"),
});

test("a one-Worker search answers the same whatever an earlier Worker logged", async () => {
  const mine = logOf("mine", "v2");
  const old = [logOf("old-secret", "gone"), logOf("no-version-secret")];
  const totals = { series: [{ time: "series-secret" }], fields: [{ key: "field-secret" }] };
  const answerTo = async (search: string, logs: object) => {
    cloudflare.logs = logs;
    const { stdout, stderr, exitCode } = await run(search, { worker: "api" });
    return { stdout, stderr, exitCode };
  };
  const later = logSearch().replace('"dry":true', '"dry":true,"offset":"last"');
  for (const search of [logSearch(), logSearch([equals("$metadata.nonsense")]), later]) {
    for (const own of [[mine], []]) {
      const alone = await answerTo(search, { count: own.length, events: own });
      const mixed = { count: 9, events: [...own, ...old], ...totals };
      expect(await answerTo(search, mixed)).toEqual(alone);
      expect(await answerTo(search, { events: own, ...totals })).toEqual(alone);
      expect(alone.stdout).not.toMatch(/statistics|rows_read|"count"/);
      if (alone.exitCode === 0) expect(JSON.parse(alone.stdout).events).toEqual(only(own));
    }
  }
  for (const { url } of cloudflare.sent.filter((sent) => sent.url.includes("/versions"))) {
    expect(url).toContain("/workers/workers/w1/versions?");
  }
});

test("an empty one-Worker answer still says when a field name looks wrong", async () => {
  cloudflare.logs = { count: 0, events: [] };
  cloudflare.sample = {
    count: 1,
    events: [{ ...logOf("mine", "v2"), $metadata: { service: "api", level: "info" } }],
  };
  const right = await run(logSearch([equals("$metadata.level")]), { worker: "api" });
  expect(right.exitCode).toBe(0);
  expect(JSON.parse(right.stdout).events).toEqual(only([]));
  const wrong = await run(logSearch([equals("nonsense")]), { worker: "api" });
  expect(wrong.exitCode).not.toBe(0);
  expect(wrong.stdout + wrong.stderr).toMatch(/has a field named .*nonsense/);
});

test("a one-Worker search finds the version of an old log on a later page", async () => {
  cloudflare.olderVersions = Array.from({ length: 150 }, (_, i) => `older-${i}`);
  const old = logOf("mine", "older-149");
  cloudflare.logs = { count: 1, events: [old], series: [], fields: [] };
  const { stdout, exitCode } = await run(logSearch(), { worker: "api" });
  expect(exitCode).toBe(0);
  expect(JSON.parse(stdout).events).toEqual(only([old]));
});

test("a search for totals is not checked as if it listed logs", async () => {
  cloudflare.logs = undefined;
  // Later than asked, which makes an empty list of logs fail.
  cloudflare.searchedFrom = 1798416195000 + 3_600_000;
  for (const view of ['"view":"calculations"', '"limit":5']) {
    const totals = logSearch([equals("$metadata.typo")]).replace('"view":"events"', view);
    expect(await run(totals)).toMatchObject({ exitCode: 0 });
  }
  expect(cloudflare.sent.filter(({ url }) => url.endsWith("/keys"))).toEqual([]);
});

test("request headers in logs are hidden", async () => {
  const headers = { authorization: "Bearer value-7", "x-api-key": "value-7" };
  const event = { ...LOGS.events[0], $workers: { ...LOGS.events[0].$workers, event: { request: { method: "GET", headers } } } };
  cloudflare.logs = { count: 1, events: [event] };
  for (const options of [{}, { worker: "api" }]) {
    const { stdout, exitCode } = await run(logSearch(), options);
    expect(exitCode).toBe(0);
    expect(stdout).not.toContain("value-7");
    expect(JSON.parse(stdout).events.events[0].$workers.event.request).toEqual({
      method: "GET",
      headers: "[hidden]",
    });
  }
});

test.each([
  "$workers.event.request.headers.authorization",
  // Each is hidden in a log entry too: by how it is named, or because the policy lists it.
  "session_token", "user.apiKey", "db.password.old", "auth.jwt", "json",
])("logs cannot be searched, grouped or listed by %s, which is hidden in them", async (key) => {
  const body = (parameters: object) =>
    `'${JSON.stringify({ queryId: "q", dry: true, view: "calculations", timeframe: { from: 1798416195000, to: 1798419795000 }, parameters })}'`;
  const type = "string";
  for (const script of [
    logSearch([equals(key)]),
    logSearch([{ kind: "group", filterCombination: "or", filters: [equals(key)] }]),
    `cf o11y telemetry query --body ${body({ calculations: [{ operator: "uniq", key, keyType: type }] })}`,
    `cf o11y telemetry query --body ${body({ calculations: [{ operator: "count" }], groupBys: [{ type, value: key }] })}`,
    `cf o11y telemetry values --body '${JSON.stringify({ key, type, datasets: [], timeframe: { from: 1798416195000, to: 1798419795000 } })}'`,
  ]) {
    const refused = await run(script);
    expect(refused.exitCode, script).not.toBe(0);
    expect(refused.stderr, script).toContain("logs cannot be searched by them");
  }
  expect(cloudflare.sent).toEqual([]);
  // What a filter compares with is not the name of a field.
  const text = logSearch([{ ...equals("$metadata.level"), value: "bad headers, session_token" }]);
  expect((await run(text)).exitCode).toBe(0);
  const near = await run(logSearch([equals("context.jsonLines")]));
  expect(near.stderr).not.toContain("logs cannot be searched by them");
});

test("logs cannot be searched for text in every field, which would match hidden headers", async () => {
  const needle = { value: "value-7" };
  const at = { from: 1798416195000, to: 1798419795000 };
  const search = { queryId: "q", dry: true, view: "events", timeframe: at, parameters: { needle } };
  const listings = {
    keys: { ...at, datasets: [], needle },
    values: { timeframe: at, datasets: [], key: "$metadata.message", type: "string", needle },
  };
  for (const options of [{}, { worker: "api" }]) {
    const refused = await run(`cf o11y telemetry query --body '${JSON.stringify(search)}'`, options);
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("also searches request headers");
  }
  for (const [path, body] of Object.entries(listings)) {
    const refused = await run(`cf o11y telemetry ${path} --body '${JSON.stringify(body)}'`);
    expect(refused.stderr).toContain("also searches request headers");
  }
  expect(cloudflare.sent).toEqual([]);
});

test("every log search, and every check of one, reads only Workers logs", async () => {
  cloudflare.logs = { count: 0, events: [] };
  const names = JSON.stringify({ datasets: [], filters: [] });
  for (const [script, options] of [
    [logSearch([equals("$metadata.typo")]), {}],
    [logSearch([equals("$metadata.typo")]), { worker: "api" }],
    [`cf o11y telemetry keys --body '${names}'`, {}],
  ] as const) {
    cloudflare.sent = [];
    await run(script, options);
    const searches = cloudflare.sent.filter(({ url }) => url.includes("/telemetry/"));
    expect(searches.length).toBeGreaterThan(0);
    for (const { body } of searches) {
      const search = JSON.parse(body);
      expect((search.parameters ?? search).datasets).toEqual(["cloudflare-workers"]);
    }
  }
});

const VALUES = { key: "$metadata.level", type: "string", timeframe: { from: 1798416195000, to: 1798419795000 } };

test("logs of other products cannot be searched", async () => {
  for (const datasets of [["r2"], ["cloudflare-workers", "r2"]]) {
    const query = {
      queryId: "q",
      dry: true,
      view: "events",
      timeframe: VALUES.timeframe,
      parameters: { datasets },
    };
    for (const [route, body] of [
      ["query", query],
      ["keys", { datasets }],
      ["values", { ...VALUES, datasets }],
    ] as const) {
      const { exitCode, stderr } = await run(`cf o11y telemetry ${route} --body '${JSON.stringify(body)}'`);
      expect(exitCode, route).not.toBe(0);
      expect(stderr, route).toContain("Only Workers logs can be read");
    }
  }
  expect(cloudflare.sent).toEqual([]);
});

test("listing log fields or values refuses filters, which Cloudflare would ignore", async () => {
  const filters = [equals("$metadata.service")];
  for (const [route, body] of [["keys", {}], ["values", { ...VALUES, datasets: [] }]] as const) {
    const refused = await run(`cf o11y telemetry ${route} --body '${JSON.stringify({ ...body, filters })}'`);
    expect(refused.exitCode, route).not.toBe(0);
    expect(refused.stderr, route).toContain("cf o11y telemetry query");
  }
  expect(cloudflare.sent).toEqual([]);
});

test("a one-Worker log search never says what the account's other logs hold", async () => {
  cloudflare.logs = { count: 0, events: [] };
  // `.scriptName` is nowhere, `$metadata.level` only in another Worker's logs.
  const answers = [];
  for (const key of [".scriptName", "$metadata.level"]) {
    const { stdout, stderr, exitCode } = await run(logSearch([equals(key)]), { worker: "api" });
    expect(exitCode).not.toBe(0);
    expect(stdout + stderr).toContain("none of its logs checked");
    answers.push((stdout + stderr).replaceAll(key, "KEY"));
  }
  expect(answers[0]).toBe(answers[1]);
  const known = logSearch([equals("$workers.scriptVersion.id")]);
  expect(await run(known, { worker: "api" })).toMatchObject({ exitCode: 0 });
  cloudflare.sample = cloudflare.logs;
  expect(await run(logSearch([equals(".scriptName")]), { worker: "api" })).toMatchObject({ exitCode: 0 });
  expect(cloudflare.sent.filter(({ url }) => url.endsWith("/telemetry/keys"))).toEqual([]);
  for (const { url, body } of cloudflare.sent.filter(({ method }) => method === "POST")) {
    expect(url).toContain("/telemetry/query");
    expect(JSON.parse(body).parameters.filters[0]).toMatchObject({ value: "api" });
  }

  cloudflare.sample = { count: 1, events: [{ $metadata: { service: "web", level: "error" } }] };
  const leaked = await run(logSearch([equals("$metadata.level")]), { worker: "api" });
  expect(leaked.stdout + leaked.stderr).toContain("could not be checked");
});

test("field names from an earlier Worker with the same name are never confirmed", async () => {
  cloudflare.logs = { count: 0, events: [] };
  const old = { $metadata: { service: "api", oldField: 1 }, $workers: { scriptVersion: { id: "gone" } } };
  cloudflare.sample = { count: 2, events: [...LOGS.events, old] };
  const { stdout, stderr, exitCode } = await run(logSearch([equals("$metadata.oldField")]), { worker: "api" });
  expect(exitCode).not.toBe(0);
  expect(stdout + stderr).toContain("none of its logs checked");
});

test("log fields that share a name with a Worker's settings are left as they were logged", async () => {
  const source = { bindings: [{ service: "checkout" }], tail_consumers: ["mine"], from_script: "import" };
  cloudflare.logs = { count: 1, events: [{ ...logOf("mine", "v2"), source }] };
  const { stdout } = await run(logSearch());
  expect(JSON.parse(stdout).events.events[0].source).toEqual(source);
});
