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

test("a log search that finds nothing names the fields that no log has", async () => {
  cloudflare.logs = { count: 0, events: [] };
  const nothing = await run(logSearch([equals("$metadata.level")]));
  expect(nothing).toMatchObject({ exitCode: 0 });
  expect(JSON.parse(nothing.stdout).events).toEqual({ count: 0, events: [] });

  const group = { kind: "group", filterCombination: "or", filters: [equals("typo")] };
  for (const filter of [equals("typo"), group]) {
    const doubtful = await run(logSearch([equals("$metadata.level"), filter]));
    expect(doubtful.exitCode).toBe(0);
    expect(JSON.parse(doubtful.stdout).events).toEqual({
      count: 0,
      events: [],
      note: expect.stringContaining('has a field named "typo". '),
    });
    expect(doubtful.observations).toHaveLength(1);
  }
});

test.each([{}, { worker: "api" }])("finding nothing in a time range Cloudflare cut short fails (%o)", async (options) => {
  cloudflare.searchedFrom = 1798416195000 + 3_600_000;
  expect((await run(logSearch(), options)).exitCode).toBe(0);
  cloudflare.logs = { count: 0, events: [] };
  const cut = await run(logSearch(), options);
  expect(cut.exitCode).not.toBe(0);
  expect(cut.stdout + cut.stderr).toContain(`keeps no logs from before ${cloudflare.searchedFrom}`);
  // The oldest kept log moves on while a search runs.
  cloudflare.searchedFrom = 1798416195000 + 2_000;
  expect((await run(logSearch(), options)).exitCode).toBe(0);
});

test.each([{}, { worker: "api" }])("a search Cloudflare had not finished never reads as no results (%o)", async (options) => {
  cloudflare.searchStatus = "STARTED";
  // What it did find is still there to see.
  expect((await run(logSearch(), options)).exitCode).toBe(0);
  for (const status of ["STARTED", undefined]) {
    cloudflare.searchStatus = status;
    cloudflare.logs = { count: 0, events: [] };
    const cut = await run(logSearch(), options);
    expect(cut.exitCode).not.toBe(0);
    expect(cut.stdout + cut.stderr).toContain("did not say that it finished");
  }
});

test("neither does a total, or an answer with no list of logs", async () => {
  const totals = logSearch().replace('"events"', '"calculations"');
  cloudflare.logs = undefined;
  expect((await run(totals)).exitCode).toBe(0);
  const listless = await run(logSearch());
  expect(listless.exitCode).not.toBe(0);
  cloudflare.searchStatus = "STARTED";
  const cut = await run(totals);
  expect(cut.exitCode).not.toBe(0);
  expect(cut.stdout + cut.stderr).toContain("a total of zero");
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
  for (const search of [logSearch(), logSearch([equals("nonsense")]), later]) {
    for (const own of [[mine], []]) {
      const alone = await answerTo(search, { count: own.length, events: own });
      const mixed = { count: 9, events: [...own, ...old], ...totals };
      expect(await answerTo(search, mixed)).toEqual(alone);
      expect(await answerTo(search, { events: own, ...totals })).toEqual(alone);
      expect(alone.stdout).not.toMatch(/statistics|rows_read|"count"/);
      expect(alone.exitCode).toBe(0);
      const { events, note } = JSON.parse(alone.stdout).events;
      expect(events).toEqual(own);
      expect(note).toEqual(only([]).note);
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
  expect(wrong.exitCode).toBe(0);
  expect(JSON.parse(wrong.stdout).events.note).toContain('has a field named "nonsense"');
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
    const totals = logSearch([equals("typo")]).replace('"view":"events"', view);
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
  "$workers.event.request.url",
  "$workers.event.search.page",
  "$metadata.url",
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

test("the query of a logged request's URL is hidden, and the rest of the log is not", async () => {
  // Cloudflare hides a value whose name is like `token`. That of a signed link often is not.
  const url = "https://shop.example/items?sig=value-7&page=2";
  const event = {
    ...LOGS.events[0],
    $metadata: { service: "api", message: `GET ${url}`, url, trigger: "GET /items?sig=value-7" },
    $workers: {
      ...LOGS.events[0].$workers,
      event: { request: { url, method: "GET", path: "/items" }, search: { sig: "value-7" } },
    },
    source: {
      note: JSON.stringify({ from: url, next: `wss://shop.example/?code=value-7`, left: 3 }),
      // The Worker's own field, and a question that is in no URL.
      search: "shoes",
      text2: "Is this https://shop.example/items OK? yes",
    },
  };
  cloudflare.logs = { count: 1, events: [event] };
  for (const options of [{}, { worker: "api" }]) {
    const { stdout, exitCode } = await run(logSearch(), options);
    expect(exitCode).toBe(0);
    expect(stdout).not.toMatch(/value-7|page=2/);
    const shown = JSON.parse(stdout).events.events[0];
    const cut = "https://shop.example/items?[hidden]";
    expect(shown.$metadata).toEqual({
      service: "api",
      message: `GET ${cut}`,
      url: cut,
      trigger: "GET /items?[hidden]",
    });
    expect(shown.$workers.event).toEqual({
      request: { url: cut, method: "GET", path: "/items" },
      search: "[hidden]",
    });
    expect(JSON.parse(shown.source.note)).toEqual({
      from: cut,
      next: "wss://shop.example/?[hidden]",
      left: 3,
    });
    expect(shown.source).toMatchObject({ search: "shoes", text2: event.source.text2 });
  }
});

test("a listed value or a group of logs shows no query of a URL either", async () => {
  const value = "GET https://shop.example/items?sig=value-7";
  cloudflare.logs = {
    count: 0,
    events: [],
    calculations: [{ aggregates: [{ count: 1, groups: [{ key: "$metadata.message", value }] }] }],
  };
  const grouped = await run(logSearch());
  expect(grouped.stdout).toContain("https://shop.example/items?[hidden]");
  cloudflare.values = [{ dataset: "cloudflare-workers", key: "$metadata.message", type: "string", value }];
  const at = { from: 1798416195000, to: 1798419795000 };
  const body = JSON.stringify({ key: "$metadata.message", type: "string", datasets: [], timeframe: at });
  const listed = await run(`cf o11y telemetry values --body '${body}'`);
  expect(listed.stdout).toContain("https://shop.example/items?[hidden]");
  expect(grouped.stdout + listed.stdout).not.toContain("value-7");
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
    [logSearch([equals("typo")]), {}],
    [logSearch([equals("typo")]), { worker: "api" }],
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
  // `nowhere` is in no log, `elsewhere` only in another Worker's.
  cloudflare.fields = [{ key: "elsewhere" }];
  const answers = [];
  for (const key of ["nowhere", "elsewhere"]) {
    const { stdout, stderr, exitCode } = await run(logSearch([equals(key)]), { worker: "api" });
    expect(exitCode).toBe(0);
    expect(stdout).toContain("None of this Worker's logs checked");
    answers.push((stdout + stderr).replaceAll(key, "KEY"));
  }
  expect(answers[0]).toBe(answers[1]);
  const known = logSearch([equals("$workers.scriptVersion.id")]);
  expect(await run(known, { worker: "api" })).toMatchObject({ exitCode: 0 });
  cloudflare.sample = cloudflare.logs;
  expect(await run(logSearch([equals("nowhere")]), { worker: "api" })).toMatchObject({ exitCode: 0 });
  expect(cloudflare.sent.filter(({ url }) => url.endsWith("/telemetry/keys"))).toEqual([]);
  for (const { url, body } of cloudflare.sent.filter(({ method }) => method === "POST")) {
    expect(url).toContain("/telemetry/query");
    expect(JSON.parse(body).parameters.filters[0]).toMatchObject({ value: "api" });
  }

  cloudflare.sample = { count: 1, events: [{ $metadata: { service: "web", level: "error" } }] };
  const leaked = await run(logSearch([equals("elsewhere")]), { worker: "api" });
  expect(leaked.stdout + leaked.stderr).toContain("could not be checked");
});

test("field names from an earlier Worker with the same name are never confirmed", async () => {
  cloudflare.logs = { count: 0, events: [] };
  const old = { $metadata: { service: "api" }, source: { oldField: 1 }, $workers: { scriptVersion: { id: "gone" } } };
  cloudflare.sample = { count: 2, events: [...LOGS.events, old] };
  const { stdout, exitCode } = await run(logSearch([equals("oldField")]), { worker: "api" });
  expect(exitCode).toBe(0);
  expect(stdout).toContain("None of this Worker's logs checked");
});

test("log fields that share a name with a Worker's settings are left as they were logged", async () => {
  const source = { bindings: [{ service: "checkout" }], tail_consumers: ["mine"], from_script: "import" };
  cloudflare.logs = { count: 1, events: [{ ...logOf("mine", "v2"), source }] };
  const { stdout } = await run(logSearch());
  expect(JSON.parse(stdout).events.events[0].source).toEqual(source);
});

test.each([{}, { worker: "api" }])("a search for errors in a healthy Worker finds none (%o)", async (options) => {
  cloudflare.logs = { count: 0, events: [] };
  cloudflare.sample = { count: 1, events: [{ ...logOf("Mine", "v2"), $metadata: { service: "api", level: "info" } }] };
  const filter = { key: "$metadata.error", operation: "exists", type: "string" };
  const healthy = await run(logSearch([filter]), options);
  expect(healthy).toMatchObject({ exitCode: 0 });
  expect(JSON.parse(healthy.stdout).events.events).toEqual([]);
  expect(healthy.stdout).not.toContain("$metadata.error");

  // One that no log has may be a mistake, or may only be logged when something goes wrong.
  const rare = await run(logSearch([equals("failure_code")]), options);
  expect(rare).toMatchObject({ exitCode: 0 });
  expect(JSON.parse(rare.stdout).events.note).toContain('"failure_code"');
});

test("a field name that lost its first part to the shell is refused before anything is sent", async () => {
  for (const options of [{}, { worker: "api" }]) {
    const broken = await run(logSearch([equals(".scriptName")]), options);
    expect(broken.exitCode).not.toBe(0);
    expect(broken.stdout + broken.stderr).toContain("single quotes");
  }
  expect(cloudflare.sent).toEqual([]);
});

test("listed fields leave out the names of a query's parameters, which can be values", async () => {
  cloudflare.fields = [{ key: "$metadata.level" }, { key: "$workers.event.search.value-7" }, { key: "url.query" }];
  const listed = await run(`cf o11y telemetry keys --body '{"datasets":[]}'`);
  expect(listed).toMatchObject({ exitCode: 0 });
  expect(listed.stdout).toContain("$metadata.level");
  expect(listed.stdout).not.toContain("value-7");
});
