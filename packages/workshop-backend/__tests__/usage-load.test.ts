import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { UserDirectoryDurableObject } from "../src/user-directory.js";
import type { UsageDurableObject } from "../src/usage.js";
import { UsageStore, type DirectoryCounts, type DirectoryPerson } from "../src/usage-store.js";
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER_DIRECTORY: DurableObjectNamespace<UserDirectoryDurableObject>;
    TEST_USAGE: DurableObjectNamespace<UsageDurableObject>;
    USAGE_LOAD_TEST?: string;
  }
}

// The usage store at enterprise scale: 10,000 accounts over two years (DAYS, the longest window
// and the one before it, all kept by day), about half of them active on a weekday and a quarter as
// many on a weekend, 8 models, 30,000 workspaces with 60,000 gadgets, 300 blueprints and 9
// connection vendors, written straight into the rollups (by SQL, as the rollups would hold them).
// Reports the store's size and how long each AdminApi read takes, timed from this isolate across
// the call. Slow, so it runs only with USAGE_LOAD_TEST set:
//
//   USAGE_LOAD_TEST=1 pnpm exec vitest run __tests__/usage-load.test.ts --silent=false
//
// Measured on a busy M-series laptop (workerd, local SQLite), 2026-12-12, the quickest of three
// reads after a first: 1,213 MB two years in, nothing yet folded, about level from then on as
// months fold; reads at 7 / 30 / 90 / 365 days, in ms: overview 70 / 98 / 156 / 421 (163 / 199 /
// 280 / 640 for the first of a day, before the alarm has worked out what it compares with), people
// by spend 52 / 79 / 145 / 468, by gadgets used 64 / 95 / 163 / 515, by people reached
// 71 / 116 / 227 / 657, on one model 44 / 77 / 157 / 517, gadgets 194 / 200 / 229 / 294, run but
// not opened 114 / 117 / 141 / 262, blueprints 1 / 9 / 33 / 149, connections 7 / 16 / 38 / 140,
// one gadget 2 / 5 / 13 / 49, one connection 10 / 33 / 74 / 294, one blueprint 0 / 3 / 13 / 58.
// Runs vary by a fifth or so with what else the machine is doing.

const NOW = Date.UTC(2026, 11, 12, 12);
const DAY_MS = 24 * 60 * 60_000;
// Days of usage: the longest window and the one before it, all of which the store keeps by day.
const DAYS = 730;
const USERS = 10_000;
const MODELS = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "gpt-5.2",
  "gpt-5.2-mini", "gemini-3-pro", "@cf/meta/llama-4-scout-17b-16e-instruct",
  "@cf/openai/gpt-oss-120b"];
const VENDORS = ["google", "github", "microsoft", "slack", "websearch", "linear", "notion", "mcp",
  "x"];

// SQL for a pseudo-random number from 0 to 999 for a person (u), a day (d) and a salt: the same
// every run.
const h = (salt: number) => `((u * 2654435761 + d * 40503 + ${salt * 1013904223}) % 1000003 % 1000)`;

// Fill bitmap table `table` from `query`, which selects its `keys` and a day number `d` (days from
// the first of DAYS), ordered by key: a row per key, as usage-store.ts's withDay() lays it out.
function bitmaps(sql: SqlStorage, table: string, keys: string[], query: string): void {
  let base = Math.round((NOW - (DAYS - 1) * DAY_MS - Date.UTC(2020, 0, 1)) / DAY_MS);
  let flush = (key: unknown[], days: number[]) => {
    let first = Math.floor((base + days[0]) / 8) * 8;
    let bits = new Uint8Array(Math.floor((base + days.at(-1)! - first) / 8) + 1);
    for (let d of days) bits[(base + d - first) >> 3] |= 1 << ((base + d - first) & 7);
    sql.exec(`INSERT INTO ${table} (${keys.join(", ")}, first, last, bits)
      VALUES (${keys.map(() => "?").join(", ")}, ?, ?, ?)`, ...key as SqlStorageValue[], first,
      base + days.at(-1)!, bits.buffer);
  };
  let current: unknown[] | undefined;
  let days: number[] = [];
  for (let row of sql.exec<Record<string, SqlStorageValue>>(query)) {
    let key = keys.map(column => row[column]);
    if (current && key.some((value, i) => value !== current![i])) {
      flush(current, days.toSorted((a, b) => a - b));
      days = [];
    }
    current = key;
    days.push(row.d as number);
  }
  if (current) flush(current, days.toSorted((a, b) => a - b));
}

// Fill `sql` with DAYS of usage ending on NOW's day.
function synthesize(sql: SqlStorage): void {
  let start = new Date(NOW - (DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
  let list = (values: string[]) => values.map((value, i) => `(${i}, '${value}')`).join(", ");
  sql.exec(`CREATE TABLE load_models (i INTEGER PRIMARY KEY, name TEXT)`);
  sql.exec(`INSERT INTO load_models VALUES ${list(MODELS)}`);
  sql.exec(`CREATE TABLE load_vendors (i INTEGER PRIMARY KEY, name TEXT)`);
  sql.exec(`INSERT INTO load_vendors VALUES ${list(VENDORS)}`);
  sql.exec(`CREATE TABLE load_days AS WITH RECURSIVE n(d) AS (SELECT 0 UNION ALL
    SELECT d + 1 FROM n WHERE d < ${DAYS - 1})
    SELECT d, date('${start}', '+' || d || ' days') AS day,
      strftime('%w', date('${start}', '+' || d || ' days')) IN ('0', '6') AS weekend FROM n`);
  sql.exec(`CREATE TABLE load_people AS WITH RECURSIVE n(u) AS (SELECT 1 UNION ALL
    SELECT u + 1 FROM n WHERE u < ${USERS})
    SELECT u, CASE WHEN u % 10 = 0 THEN 950 WHEN u % 10 <= 6 THEN 600 ELSE 150 END AS presence
    FROM n`);
  sql.exec(`INSERT INTO user_refs (ref, user_id) SELECT u, 'person-' || u || '@example.com'
    FROM load_people`);
  // Three workspaces a person, two gadgets each.
  sql.exec(`INSERT INTO workspace_refs (ref, workspace, title, owner)
    SELECT u + k * ${USERS}, printf('%064x', u + k * ${USERS}), 'Workspace ' || (u + k * ${USERS}),
      u FROM load_people, (SELECT 0 AS k UNION ALL SELECT 1 UNION ALL SELECT 2)`);
  sql.exec(`INSERT INTO gadget_refs (ref, ws, gadget, title, created)
    SELECT ref * 2 - g, ref, g, 'Gadget ' || (ref * 2 - g), '${start}' FROM workspace_refs,
      (SELECT 0 AS g UNION ALL SELECT 1)`);
  sql.exec("INSERT INTO workspace_gadgets (ws, count) SELECT ref, 2 FROM workspace_refs");

  // Who was active when: each person's day, with which of their workspaces, whether they built.
  sql.exec(`CREATE TABLE load_act AS SELECT day, d, u,
      u + (${h(3)} % 3) * ${USERS} AS ws, ${h(2)} < 600 AS builds, ${h(4)} AS r
    FROM load_days, load_people WHERE ${h(1)} < presence * (CASE WHEN weekend THEN 0.25 ELSE 1 END)`);
  sql.exec(`INSERT INTO user_daily (day, user, active, turns, calls, spend, gadgets_built,
      gadget_opens)
    SELECT day, u, 1, builds * (1 + r % 12), builds * (3 + r % 40), builds * (r % 500) / 100.0,
      builds * (r % 7 = 0), (r % 10 < 6) + (r % 10 < 3) FROM load_act`);
  sql.exec(`INSERT INTO user_model_daily (user, day, model, spend, calls)
    SELECT u, day, (SELECT name FROM load_models WHERE i = r % 8), (r % 500) / 100.0, 3 + r % 40
    FROM load_act WHERE builds`);
  sql.exec(`INSERT OR IGNORE INTO user_model_daily (user, day, model, spend, calls)
    SELECT u, day, (SELECT name FROM load_models WHERE i = (r / 8) % 8), 0.2, 2 FROM load_act
    WHERE builds AND r % 5 < 2`);
  bitmaps(sql, "user_workspace_days", ["user", "ws"],
      "SELECT u AS user, ws, d FROM load_act WHERE builds ORDER BY u, ws");
  for (let [kind, where] of [["active", "1"], ["sessions", "1"], ["chats", "builds"],
      ["builds", "builds AND r % 3 = 0"], ["gadgets", "r % 10 < 6"]]) {
    bitmaps(sql, "person_days", ["user", "kind"],
        `SELECT u AS user, '${kind}' AS kind, d FROM load_act WHERE ${where} ORDER BY u`);
  }
  bitmaps(sql, "workspace_days", ["ws"], "SELECT ws, d FROM load_act ORDER BY ws");
  sql.exec(`INSERT INTO workspace_daily (day, ws, opened, spend)
    SELECT day, ws, 1, sum(builds * (r % 500) / 100.0) FROM load_act GROUP BY day, ws`);
  sql.exec(`INSERT INTO model_daily (day, model, purpose, calls, input_tokens, output_tokens,
      cache_read_tokens, cache_write_tokens, cost, confirmed_cost)
    SELECT day, model, purpose, CAST(sum(calls) * share AS INTEGER),
      CAST(sum(calls) * share * 9000 AS INTEGER), CAST(sum(calls) * share * 800 AS INTEGER),
      CAST(sum(calls) * share * 20000 AS INTEGER), CAST(sum(calls) * share * 1500 AS INTEGER),
      sum(spend) * share, sum(spend) * share * 0.9
    FROM user_model_daily,
      (SELECT 'chat' AS purpose, 0.7 AS share UNION ALL SELECT 'automation', 0.15
       UNION ALL SELECT 'gadget', 0.1 UNION ALL SELECT 'housekeeping', 0.05)
    GROUP BY day, model, purpose`);
  // Gadgets: their own, and a few hundred shared tools others open.
  sql.exec(`CREATE TABLE load_opens AS
    SELECT ws * 2 - (r % 2) AS gadget, u AS user, 0 AS other, d, day FROM load_act
    WHERE r % 10 < 6
    UNION ALL SELECT (1 + (r * r) % 400) * 2, u, 1, d, day FROM load_act
      WHERE r % 10 < 3 AND u != 1 + (r * r) % 400`);
  // A person opens a gadget once a day, and a third of the gadgets run on a schedule.
  sql.exec(`INSERT INTO gadget_stats_daily (day, gadget, opens, runs)
    SELECT day, gadget, count(DISTINCT user), CASE WHEN gadget % 3 = 0 THEN 4 ELSE 0 END
    FROM load_opens GROUP BY day, gadget`);
  bitmaps(sql, "gadget_use_days", ["user", "gadget"],
      "SELECT DISTINCT user, gadget, d FROM load_opens ORDER BY user, gadget");
  bitmaps(sql, "gadget_days", ["gadget", "kind"],
      "SELECT DISTINCT gadget, 'used' AS kind, d FROM load_opens ORDER BY gadget");
  bitmaps(sql, "gadget_days", ["gadget", "kind"],
      "SELECT DISTINCT gadget, 'others' AS kind, d FROM load_opens WHERE other ORDER BY gadget");
  sql.exec(`INSERT INTO day_totals (day, active, chatters, builders, gadget_users, spend,
      spend_chat, spend_automation)
    SELECT day, count(*), sum(builds), sum(builds AND r % 3 = 0), sum(r % 10 < 6),
      sum(builds * (r % 500) / 100.0), sum(builds * (r % 500) / 100.0) * 0.8,
      sum(builds * (r % 500) / 100.0) * 0.2
    FROM load_act GROUP BY day`);
  sql.exec(`UPDATE day_totals SET runs = coalesce((SELECT sum(runs) FROM gadget_stats_daily
    WHERE gadget_stats_daily.day = day_totals.day), 0)`);
  // Connections: each vendor's calls by source, resource type and action, and who called them.
  sql.exec(`CREATE TABLE load_calls AS
    SELECT day, d, (SELECT name FROM load_vendors WHERE i = r % 9) AS vendor, u, ws FROM load_act
    WHERE r % 10 < 4
    UNION SELECT day, d, (SELECT name FROM load_vendors WHERE i = (r / 9) % 9), u, ws
    FROM load_act WHERE r % 10 < 2`);
  bitmaps(sql, "connection_people_days", ["vendor", "user"],
      "SELECT DISTINCT vendor, u AS user, d FROM load_calls ORDER BY vendor, u");
  bitmaps(sql, "connection_workspace_days", ["vendor", "ws"],
      "SELECT DISTINCT vendor, ws, d FROM load_calls ORDER BY vendor, ws");
  sql.exec(`INSERT INTO connection_daily (day, vendor, source, resource, action, calls)
    SELECT day, vendors.name, source, 'type-' || t, CASE WHEN a = 0 THEN '' ELSE 'Action ' || a END,
      count(*) * (1 + t) * (CASE WHEN a = 0 THEN 4 ELSE 1 END)
    FROM load_calls JOIN load_vendors AS vendors ON vendors.name = load_calls.vendor,
      (SELECT 'chat' AS source UNION ALL SELECT 'agent' UNION ALL SELECT 'automation'
       UNION ALL SELECT 'gadget'),
      (SELECT 0 AS t UNION ALL SELECT 1 UNION ALL SELECT 2),
      (SELECT 0 AS a UNION ALL SELECT 1 UNION ALL SELECT 2)
    GROUP BY day, vendors.name, source, t, a`);
  sql.exec(`INSERT INTO connection_vendor_daily (day, vendor, calls, actions)
    SELECT day, vendor, sum(calls), sum(CASE WHEN action = '' THEN 0 ELSE calls END)
    FROM connection_daily GROUP BY day, vendor`);
  sql.exec(`INSERT INTO user_vendor_daily (user, day, vendor, calls, actions)
    SELECT u, day, vendor, count(*) * 12, count(*) * 2 FROM load_calls GROUP BY u, day, vendor`);
  // Each workspace's first gadget calls its vendors itself.
  sql.exec(`INSERT INTO gadget_services (gadget, vendor, last)
    SELECT ws * 2, vendor, ${Math.round((NOW - (DAYS - 1) * DAY_MS - Date.UTC(2020, 0, 1)) / DAY_MS)}
      + max(d) FROM load_calls GROUP BY ws, vendor`);
  sql.exec(`INSERT INTO gadget_calls_daily (gadget, day, vendor, source, calls, actions)
    SELECT ws * 2, day, vendor, source, count(*) * 3, count(*) FROM load_calls,
      (SELECT 'gadget' AS source UNION ALL SELECT 'automation') GROUP BY ws, day, vendor, source`);
  // Blueprints: 300, a few dozen of them popular; a use for one active day in 25.
  sql.exec(`INSERT INTO blueprint_refs (ref, blueprint_id, title, author_id, author_name, bundled,
      build_cost)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
    SELECT i, 'blueprint-' || i, 'Blueprint ' || i, 'person-' || i || '@example.com',
      'Person ' || i, i <= 3, CASE WHEN i <= 3 THEN NULL ELSE i % 90 END FROM n`);
  sql.exec(`INSERT OR IGNORE INTO blueprint_uses (ref, day, user, ws, kind, count, adapt)
    SELECT 1 + (r * r) % 300, day, u, ws,
      CASE WHEN r % 3 = 0 THEN 'workspace' WHEN r % 3 = 1 THEN 'added' ELSE 'applied' END, 1,
      (SELECT sum(spend) FROM workspace_daily WHERE workspace_daily.ws = load_act.ws
         AND workspace_daily.day >= load_act.day)
    FROM load_act WHERE (r * 7) % 25 = 0`);
  sql.exec(`INSERT INTO usage_meta (key, value) VALUES ('tracking_since', '${start}')`);
  for (let table of ["models", "vendors", "days", "people", "act", "calls", "opens"]) {
    sql.exec(`DROP TABLE load_${table}`);
  }
}

describe.skipIf(!env.USAGE_LOAD_TEST)("usage at 10,000 accounts over two years", () => {
  it("stays small and answers within the targets", { timeout: 15 * 60_000 }, async () => {
    let usage = env.TEST_USAGE.getByName("load");
    let at = Date.now();
    let { rows, beforeFold } = await runInDurableObject(usage, (_instance, state) => {
      let sql = state.storage.sql;
      // Opening the store makes its tables.
      void new UsageStore(sql);
      state.storage.transactionSync(() => synthesize(sql));
      let rows = Object.fromEntries(["user_daily", "user_model_daily", "workspace_daily",
        "connection_daily", "person_days", "workspace_days", "gadget_days", "gadget_use_days",
        "user_workspace_days", "connection_people_days", "connection_workspace_days",
        "gadget_stats_daily", "gadget_services", "user_vendor_daily", "gadget_calls_daily",
        "blueprint_uses"].map(table =>
        [table, sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n]));
      return { rows, beforeFold: sql.databaseSize };
    });
    let synthesized = Date.now() - at;

    at = Date.now();
    let folded = await runInDurableObject(usage, (_instance, state) => {
      let store = new UsageStore(state.storage.sql);
      let months = 0;
      while (state.storage.transactionSync(() => store.fold(NOW))) months++;
      return months;
    });
    let foldMs = Date.now() - at;
    let afterFold = await runInDurableObject(usage, (_instance, state) => {
      // Pages a fold frees stay in the file, for the next days' rows to reuse: this is the size
      // two years in, which stays about level from then on.
      return state.storage.sql.databaseSize;
    });

    // The directory's people, as UsageDurableObject is given them.
    let people: DirectoryPerson[] = Array.from({ length: USERS }, (_, i) => ({
      id: `person-${i + 1}@example.com`, name: `Person ${i + 1}`, created: NOW - (i % 400) * 86_400_000,
    }));
    let counts: DirectoryCounts = {
      users: USERS, workspaces: 3 * USERS,
      workspacesCreated: { value: 0, previous: 0 },
    };
    // Timed from here across the call into the object (whose own clock stands still while it
    // computes), less what an empty call takes.
    let time = async (read: (store: UsageStore) => unknown) => {
      let start = Date.now();
      await runInDurableObject(usage, (_instance, state) => {
        read(new UsageStore(state.storage.sql));
      });
      return Date.now() - start;
    };
    let empty = Math.min(...await Promise.all([0, 1, 2].map(() => time(() => {}))));
    let latency: Record<string, Record<number, number>> = {};
    for (let days of [7, 30, 90, 365]) {
      let reads: Record<string, (store: UsageStore) => unknown> = {
        overview: store => store.overview(days, NOW, counts, people),
        peopleBySpend: store => store.people(
            { days, sort: "spend", direction: "desc", offset: 0, limit: 50 }, NOW, people),
        peopleByGadgetsUsed: store => store.people(
            { days, sort: "gadgetsUsed", direction: "desc", offset: 0, limit: 50 }, NOW, people),
        peopleByPeopleReached: store => store.people(
            { days, sort: "peopleReached", direction: "desc", offset: 0, limit: 50 }, NOW, people),
        gadgets: store => store.gadgets({ days, sort: "usersBesidesOwner", direction: "desc",
          query: "", offset: 0, limit: 50 }, NOW),
        gadgetsRunsNotOpened: store => store.gadgets({ days, sort: "runs", direction: "desc",
          query: "", offset: 0, limit: 50, filter: "runsNotOpened" }, NOW),
        peopleOnModel: store => store.people({ days, sort: "spend", direction: "desc", offset: 0,
          limit: 50, model: "claude-sonnet-5-5" }, NOW, people),
        blueprints: store => store.blueprints(days, NOW),
        connections: store => store.connections(days, NOW),
        gadget: store => store.gadget(2, days, NOW),
        connection: store => store.connection("github", days, NOW),
        blueprint: store => store.blueprint(1, days, NOW),
      };
      for (let [name, read] of Object.entries(reads)) {
        // The first read of the day, then the quickest of three more, so that what else the
        // machine is doing counts less.
        let first = await time(read);
        let runs = [await time(read), await time(read), await time(read)];
        (latency[name] ??= {})[days] = Math.max(0, Math.min(...runs) - empty);
        if (name === "overview") (latency.overviewFirst ??= {})[days] = Math.max(0, first - empty);
      }
    }

    // What the directory adds: its people and counts, over 10,000 accounts.
    let directory = env.TEST_USER_DIRECTORY.getByName("load");
    await runInDurableObject(directory, (_instance, state) => {
      state.storage.sql.exec(`INSERT INTO users (id, name, search_text, rev)
        WITH RECURSIVE n(u) AS (SELECT 1 UNION ALL SELECT u + 1 FROM n WHERE u < ${USERS})
        SELECT 'person-' || u || '@example.com', 'Person ' || u,
          'person-' || u || '@example.com' || char(10) || 'person ' || u, 0 FROM n`);
      state.storage.sql.exec(`INSERT INTO user_activity (id, created, last_login)
        SELECT id, ${NOW - 400 * DAY_MS}, ${NOW} FROM users`);
    });
    at = Date.now();
    let listed = await directory.usagePeople("");
    let directoryPeopleMs = Date.now() - at;
    at = Date.now();
    await directory.usageCounts({ fromMs: NOW - 90 * DAY_MS, endMs: NOW, previousFromMs: NOW - 180 * DAY_MS });
    let directoryCountsMs = Date.now() - at;

    let mb = (bytes: number) => Math.round(bytes / 1e5) / 10;
    console.log(JSON.stringify({
      rowsBeforeFold: rows, synthesizedMs: synthesized, monthsFolded: folded, foldMs,
      databaseMb: { beforeFold: mb(beforeFold), afterFold: mb(afterFold) }, latencyMs: latency,
      directory: { people: listed.length, peopleMs: directoryPeopleMs, countsMs: directoryCountsMs },
    }, null, 2));

    expect(listed).toHaveLength(USERS);
    expect(afterFold).toBeLessThan(2e9);
    for (let read of Object.values(latency)) expect(read[90]).toBeLessThan(300);
  });
});
