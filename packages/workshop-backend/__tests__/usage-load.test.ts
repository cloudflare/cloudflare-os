import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { UserDirectoryDurableObject } from "../src/user-directory.js";
import type { UsageDurableObject } from "../src/usage.js";
import { USAGE_FLUSH_DELAY_MS } from "../src/usage-recorder.js";
import {
  UsageStore, usageDay, type DirectoryCounts, type DirectoryPerson, type UsageMessage,
} from "../src/usage-store.js";
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER_DIRECTORY: DurableObjectNamespace<UserDirectoryDurableObject>;
    TEST_USAGE: DurableObjectNamespace<UsageDurableObject>;
    USAGE_LOAD_TEST?: string;
  }
}

// The usage store at enterprise scale: 10,000 accounts over two years (DAYS), about half of them
// active on a weekday and a quarter as many on a weekend, 8 models, 30,000 workspaces with 60,000
// gadgets, 300 blueprints and 9 connection vendors, written straight into the rollups (by SQL, as
// the rollups would hold them) and folded as the daily alarm folds them. Reports the store's size
// and how long each AdminApi read takes, timed from this isolate across the call. Slow, so it runs
// only with USAGE_LOAD_TEST set:
//
//   USAGE_LOAD_TEST=1 pnpm exec vitest run __tests__/usage-load.test.ts --silent=false
//
// Measured on a busy M-series laptop (workerd, local SQLite), 2026-12-12, the quickest of three
// reads after a first: 880 MB before the first fold, 518 MB two years in once folded; reads at
// 7 / 30 / 90 days, in ms: overview 82 / 109 / 166 (146 / 202 / 287 at the median for the first
// of a day before the alarm has worked out what it compares with, which takes it 277), people
// by spend 62 / 86 / 149, by gadgets used 69 / 101 / 173, by people reached 77 / 124 / 221, on one
// model 136 / 169 / 237, gadgets 204 / 217 / 235, run but not opened 132 / 136 / 155, blueprints
// 1 / 10 / 32, connections 6 / 19 / 38, one gadget 21 / 25 / 34, one connection 166 / 188 / 229,
// one blueprint 0 / 4 / 14; on 2026-12-13, workspaces 101 / 117 / 176, dormant ones 98 / 111 /
// 163, one workspace 0 / 0 / 0. Runs vary by a fifth or so with what else the machine is doing.
//
// Then writes, each a workspace's 30-second message of two model facts, an open, a gadget open, a
// connection call and now and then a run: back to back over RPC, 355 a second (apply p50 2 ms,
// p99 12 ms); at 333 a second, one from each of 10,000 workspaces every 30 seconds, it keeps up
// (30.3 s for 30 s of them), each taken in 71 ms at p50 and 269 at p99 for the queue, while
// dashboard reads take overview 129 ms, people by spend 102 and gadgets 241 at p50 (30 days).
// Inside the object the same messages apply at about 920 a second, 956 with 50 in a transaction:
// the call, not SQL or the transaction, is most of each write, so a consumer that brings many
// messages a call (a durable log's, say) is what would add headroom.

const NOW = Date.UTC(2026, 11, 12, 12);
const DAY_MS = 24 * 60 * 60_000;
// Days of usage: two years, of which the store keeps the last DAILY_DAYS by day.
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
  // Three workspaces a person, two gadgets each; one in five shared with the next two people, one
  // in fifteen by a link too.
  sql.exec(`INSERT INTO workspace_refs (ref, workspace, title, owner, created, sharing)
    SELECT u + k * ${USERS}, printf('%064x', u + k * ${USERS}), 'Workspace ' || (u + k * ${USERS}),
      u, date('${start}', '+' || ((u * 7 + k * 101) % ${DAYS}) || ' days'),
      CASE WHEN u % 15 = 0 THEN 'link' WHEN u % 5 = 0 THEN 'shared' ELSE 'private' END
    FROM load_people, (SELECT 0 AS k UNION ALL SELECT 1 UNION ALL SELECT 2)`);
  sql.exec(`INSERT INTO workspace_members (ws, user)
    SELECT ref, (owner + m) % ${USERS} + 1 FROM workspace_refs, (SELECT 0 AS m UNION ALL SELECT 1)
    WHERE sharing != 'private'`);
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
  sql.exec(`INSERT INTO workspace_daily (day, ws, opened, spend, turns)
    SELECT day, ws, 1, sum(builds * (r % 500) / 100.0), sum(builds * (1 + r % 12))
    FROM load_act GROUP BY day, ws`);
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
  // Each published on a day of the last 600, apart from the 3 bundled.
  sql.exec(`INSERT INTO blueprint_refs (ref, blueprint_id, title, author_id, author_name, bundled,
      build_cost, published)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
    SELECT i, 'blueprint-' || i, 'Blueprint ' || i, 'person-' || i || '@example.com',
      'Person ' || i, i <= 3, CASE WHEN i <= 3 THEN NULL ELSE i % 90 END,
      CASE WHEN i <= 3 THEN NULL ELSE date('2026-12-12', '-' || (i * 2) || ' days') END FROM n`);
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
  it("stays small and answers within the targets", { timeout: 25 * 60_000 }, async () => {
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
      // Pages the fold freed stay in the file, for the next days' rows to reuse: this is the size
      // two years in, which grows from then on by the folded months and the bitmaps alone.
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
    for (let days of [7, 30, 90]) {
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
        workspaces: store => store.workspaces({ days, sort: "spend", direction: "desc",
          query: "", offset: 0, limit: 50 }, NOW),
        workspacesDormant: store => store.workspaces({ days, sort: "lastActive",
          direction: "desc", query: "", offset: 0, limit: 50, filter: "dormant" }, NOW),
        gadget: store => store.gadget(2, days, NOW),
        workspace: store => store.workspace(5, days, NOW),
        connection: store => store.connection("github", days, NOW),
        blueprint: store => store.blueprint(1, days, NOW),
      };
      for (let [name, read] of Object.entries(reads)) {
        // A first read, then the quickest of three more, so that what else the machine is doing
        // counts less.
        await time(read);
        let runs = [await time(read), await time(read), await time(read)];
        (latency[name] ??= {})[days] = Math.max(0, Math.min(...runs) - empty);
      }
    }
    // The day's first overview before the alarm has worked out what the windows before count
    // (UsageStore.prepareDay()), and that work as the alarm does it: each the median of five,
    // what was worked out forgotten before each.
    let median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1]!;
    for (let days of [7, 30, 90]) {
      let runs: number[] = [];
      for (let i = 0; i < 5; i++) {
        await runInDurableObject(usage, (_instance, state) => {
          state.storage.sql.exec("UPDATE window_memo SET through = -1");
        });
        runs.push(await time(store => store.overview(days, NOW, counts, people)));
      }
      (latency.overviewCold ??= {})[days] = Math.max(0, median(runs) - empty);
    }
    let prepareRuns: number[] = [];
    for (let i = 0; i < 5; i++) {
      await runInDurableObject(usage, (_instance, state) => {
        state.storage.sql.exec("UPDATE window_memo SET through = -1");
      });
      prepareRuns.push(await time(store => store.prepareDay(NOW)));
    }
    let prepareDayMs = Math.max(0, median(prepareRuns) - empty);

    // Write load: a message from each of USERS workspaces every USAGE_FLUSH_DELAY_MS, about 333
    // a second, applied as UsageDurableObject.record() applies them: first back to back, for what
    // one object sustains, then at that rate while an admin reads the dashboard every second.
    let today = usageDay(NOW);
    let message = (i: number, sequence: number): UsageMessage => {
      let u = i % USERS + 1;
      let userId = `person-${u}@example.com`;
      let gadgetId = String(i % 2 + 1);
      return {
        workspaceId: (u + (i % 3) * USERS).toString(16).padStart(64, "0"), sequence,
        type: "events", events: [
          { type: "model", day: today, userId, model: MODELS[i % MODELS.length], purpose: "chat",
            calls: 6, turns: 2, input: 60_000, output: 4_000, cacheRead: 200_000,
            cacheWrite: 10_000, cost: 0.4, confirmedCost: 0 },
          { type: "model", day: today, userId, model: "claude-haiku-5-5",
            purpose: "housekeeping", calls: 1, turns: 0, input: 1_500, output: 20, cacheRead: 0,
            cacheWrite: 0, cost: 0.002, confirmedCost: 0 },
          { type: "opened", day: today },
          { type: "gadgetOpened", day: today, gadgetId, userId, other: false },
          { type: "connectionCall", day: today, vendor: VENDORS[i % VENDORS.length],
            source: "chat", userId, kind: "read", resource: "issue", gadgetId, calls: 3 },
          ...i % 5 === 0 ? [{ type: "gadgetRun" as const, day: today, gadgetId, runs: 2 }] : [],
        ],
      };
    };
    let percentile = (values: number[], p: number) =>
      values.toSorted((a, b) => a - b)[Math.min(values.length - 1, Math.floor(values.length * p))];
    let applies: number[] = [];
    at = Date.now();
    for (let i = 0; i < USERS; i++) {
      let start = Date.now();
      await usage.record(message(i, 1));
      applies.push(Date.now() - start);
    }
    let backToBackMs = Date.now() - at;
    let dashboard: Record<string, (store: UsageStore) => unknown> = {
      overview: store => store.overview(30, NOW, counts, people),
      peopleBySpend: store => store.people(
          { days: 30, sort: "spend", direction: "desc", offset: 0, limit: 50 }, NOW, people),
      gadgets: store => store.gadgets({ days: 30, sort: "usersBesidesOwner", direction: "desc",
        query: "", offset: 0, limit: 50 }, NOW),
    };
    let underLoad: Record<string, number[]> = {};
    let paced: number[] = [];
    let sending = { done: false };
    let reader = (async () => {
      while (!sending.done) {
        for (let [name, read] of Object.entries(dashboard)) {
          (underLoad[name] ??= []).push(await time(read));
        }
        await scheduler.wait(1000);
      }
    })();
    let sends: Promise<void>[] = [];
    at = Date.now();
    for (let i = 0; i < USERS; i++) {
      let due = at + i * USAGE_FLUSH_DELAY_MS / USERS;
      if (due > Date.now()) await scheduler.wait(due - Date.now());
      let start = Date.now();
      sends.push(usage.record(message(i, 2)).then(() => void paced.push(Date.now() - start)));
    }
    await Promise.all(sends);
    let pacedMs = Date.now() - at;
    sending.done = true;
    await reader;
    let writes = {
      backToBack: { messages: USERS, ms: backToBackMs,
        perSecond: Math.round(USERS / backToBackMs * 1000),
        applyMs: { p50: percentile(applies, 0.5), p99: percentile(applies, 0.99) } },
      paced: { messages: USERS, targetPerSecond: Math.round(USERS / USAGE_FLUSH_DELAY_MS * 1000),
        ms: pacedMs, applyMs: { p50: percentile(paced, 0.5), p99: percentile(paced, 0.99) },
        readMs: Object.fromEntries(Object.entries(underLoad).map(([name, runs]) =>
          [name, { reads: runs.length, p50: percentile(runs, 0.5), max: Math.max(...runs) }])) },
    };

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
      prepareDayMs,
      directory: { people: listed.length, peopleMs: directoryPeopleMs, countsMs: directoryCountsMs },
      writes,
    }, null, 2));

    expect(listed).toHaveLength(USERS);
    expect(afterFold).toBeLessThan(1e9);
    // Each read, the alarm having prepared the day, within 300 ms at 90 days; the day's first
    // overview before it has, and the alarm's own work, within ceilings with room for a busy
    // machine.
    for (let [name, read] of Object.entries(latency)) {
      if (name !== "overviewCold") expect(read[90], name).toBeLessThan(300);
    }
    expect(latency.overviewCold![90]).toBeLessThan(500);
    expect(prepareDayMs).toBeLessThan(1000);
  });
});
