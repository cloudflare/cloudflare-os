import {
  ADMIN_USAGE_CONNECTION_SOURCES, ADMIN_USAGE_PURPOSES, MAX_DIRECTORY_TEXT_LENGTH,
  type AdminUsageConnection, type AdminUsageNamedCount, type AdminUsageBlueprint, type AdminUsageCount,
  type AdminUsageModelSpend, type AdminUsageOverview, type AdminUsagePeoplePage,
  type AdminUsagePeopleSort, type AdminUsagePerson, type AdminUsagePurpose, type NamedUser,
  type AdminUsageConnectionSource, type AdminUsageSortDirection, type AdminUsageGadget,
  type AdminUsageGadgetPage, type AdminUsageGadgetSort,
} from "@gadgets/workshop-shared/api";
import type { UsageMetricInput } from "@gadgets/observability/metrics";
import type { ConnectionDetail, GadgetDetail } from "./usage-analytics.js";

// The deployment's usage, as UsageDurableObject keeps it: compact rollups written on arrival,
// never raw, each answering one view:
//
//   - user_daily (day, person: active, chat turns, calls, spend, gadgets made, gadgets opened):
//     People, and the overview's people and days;
//   - user_model_daily, by person first: a People page's top model, read for its people alone;
//   - model_daily (day, model, purpose): spend by model and by purpose;
//   - workspace_daily (day, workspace: opened, spend): what a workspace spent;
//   - connection_daily (day, vendor, source, resource type, action kind): connection calls;
//   - the *_days tables: for each person (active, building, opening gadgets), workspace opened,
//     gadget (opened, opened by others), person and gadget they opened, person and workspace they
//     spent in, and vendor and the person or workspace that called it, a bitmap of the days it
//     happened on. Distinct counts over any
//     window (people active, gadgets used, a person's workspaces) are one pass over these, never
//     over a window's daily rows, and they are exact however far back the window reaches;
//   - gadget_daily, day_totals and connection_vendor_daily, a few rows a day, kept for good and
//     kept up to date as usage arrives (a day's active people are counted as each first shows);
//     workspace_gadgets, one row a workspace;
//   - blueprint_refs and blueprint_uses, kept whole (blueprint uses are few), each use with what
//     its workspace spent after.
//
// People, workspaces and gadgets are stored as surrogate integers (user_refs, workspace_refs,
// gadget_refs), which keeps the rows that name them small.
//
// The daily rows of a month that ended more than DAILY_DAYS ago are folded into monthly rows of
// the same shape (see fold()), so that the store grows by months, not days. A window that reaches past the daily rows counts each folded month whose 15th
// it covers, whole; every window up to 90 days, and the one before it, is exact. Measured at
// 10,000 accounts over a year: see __tests__/usage-load.test.ts.
//
// Where the deployment records usage to Analytics Engine too, the detail tables (connection_daily,
// gadget_stats, gadget_services, gadget_use_days and connection's people and workspaces) are left
// empty, and that detail is read from there instead (see UsageDetail); the rest, money and every
// headline count among it, is kept here all the same.
//
// People are known by canonical id, workspaces by Overseer id and gadgets by workspace and
// WorkpieceId. A blueprint is known by a surrogate integer `ref`, which stands for its id: the id
// never leaves here (a blueprint id is a share link to its code).

const DAY_MS = 24 * 60 * 60_000;

/** How many days back daily rows are kept at least: a 90-day window and the one before it, and a
 * few to spare. A month is folded once all of it is older than this. */
export const DAILY_DAYS = 184;

// Models in AdminUsageOverview.spend.byModel before the rest are summed as "other".
const TOP_MODELS = 8;

// Model ids, resource types and action kinds are open strings (an admin, a user or a vendor names
// them), so the store bounds them.
const MAX_NAME_LENGTH = 200;

// Resource types and action kinds AdminUsageConnection lists at most.
const TOP_NAMES = 5;

// People whose share of spend the overview reports, and workspaces it lists, at most.
const TOP_SPENDERS = 3;
const TOP_WORKSPACES = 5;

/** How a gadget came to be made from a blueprint: as a new workspace, added to a workspace by an
 * agent (a gadget created in the merge that accepted it), or applied to an existing gadget. */
export type BlueprintUseKind = "workspace" | "added" | "applied";

/** One day's model use by one person in one workspace, for one model and purpose: deltas, which
 * the store adds to what it holds. `cost` is in US dollars, of which `confirmedCost` is what AI
 * Gateway priced. `input` excludes the cache reads and writes. */
export type UsageRow = {
  /** YYYY-MM-DD, UTC. */
  day: string;
  /** The canonical id of the person the use is charged to. */
  userId: string;
  model: string;
  purpose: AdminUsagePurpose;
  calls: number;
  turns: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  confirmedCost: number;
};

/** A gadget made from a blueprint (see BlueprintUseKind). `title` and `author` are what the caller
 * knows of the blueprint, for a blueprint the store has not seen. */
export type BlueprintUse = {
  blueprintId: string;
  title: string;
  author?: NamedUser;
  day: string;
  userId: string;
  kind: BlueprintUseKind;
};

/** What one workspace reports of its usage at once (see UsageDurableObject.record): all deltas,
 * applied in one transaction. */
export type UsageBatch = {
  /** The workspace (Overseer) id every entry belongs to. */
  workspaceId: string;
  usage?: UsageRow[];
  /** Days (YYYY-MM-DD) the workspace was active. */
  opened?: string[];
  /** Gadgets made permanent, by day and person: each also a build (see `built`). */
  gadgetsCreated?: { day: string; userId: string; count: number }[];
  /** Days people built otherwise: merged a chat's changes to a gadget or automation (see
   * AdminUsageOverview.people.builders). */
  built?: { day: string; userId: string }[];
  blueprintUses?: BlueprintUse[];
  /** Gadgets opened, by day and person, once each: `gadgetId` is the workspace's own (a
   * WorkpieceId), `other` whether the person is not the workspace's owner. */
  gadgetOpens?: { day: string; gadgetId: string; userId: string; other: boolean }[];
  /** Reads and actions mediated for connections, by day, vendor, source and person, under the
   * connection's resource type and the action's kind (closed names: never what was read or done). */
  /** `gadgetId` names the gadget whose code, UI or hook made the call, if one did. */
  connectionCalls?: {
    day: string; vendor: string; source: AdminUsageConnectionSource; userId: string;
    resource?: string; action?: string; gadgetId?: string; calls: number;
  }[];
  /** Hook firings that woke a gadget, by day. */
  gadgetRuns?: { day: string; gadgetId: string; runs: number }[];
  /** What the workspace is now: its title, its owner's canonical id, and the gadgets it holds,
   * provisional ones left out (`created` YYYY-MM-DD, `output` a BlueprintOutput id). Replaces
   * what it said before: a gadget it no longer lists was deleted. */
  about?: {
    title: string; owner?: string;
    gadgets: { gadgetId: string; title: string; output?: string; created: string }[];
  };
  /** Blueprints first published from this workspace, whose build cost is its spend so far.
   * `workspaceCreated` (YYYY-MM-DD) says whether the store can have seen all of that spend. */
  published?: { blueprintId: string; title: string; author: NamedUser; workspaceCreated?: string }[];
};

/**
 * The detail of a window that Analytics Engine answers where the deployment records usage there
 * (see usage-analytics.ts), and the store then keeps none of (see UsageStore.record()'s `detail`):
 * people by canonical id, gadgets by `<workspace>/<gadget>` (a workspace's Overseer id and its
 * WorkpieceId).
 */
export type UsageDetail = {
  people?: { gadgetsUsed: ReadonlyMap<string, number>; peopleReached: ReadonlyMap<string, number> };
  gadgets?: ReadonlyMap<string, GadgetDetail>;
  connections?: ConnectionDetail;
};

/** A blueprint as the store names it, from what a caller reported or what its metadata says. */
export type BlueprintRefInfo = { title: string; author?: NamedUser; bundled: boolean };

/** What the directory holds that the overview reports beside usage: accounts and workspaces, in
 * all and created in the window and the one before it (see UserDirectoryDurableObject). */
export type DirectoryCounts = {
  users: number;
  usersCreated: AdminUsageCount;
  workspaces: number;
  workspacesCreated: AdminUsageCount;
};

/** A person as the directory lists them for People: canonical id, display name, last session. */
export type DirectoryPerson = { id: string; name: string; lastLogin?: number };

/** The days a usage query covers: `from` to `to` (YYYY-MM-DD, inclusive), the same number of days
 * just before (`previousFrom` to `previousTo`), and the epoch ms bounds of each. */
export type UsageWindow = {
  days: number;
  from: string;
  to: string;
  previousFrom: string;
  previousTo: string;
  fromMs: number;
  endMs: number;
  previousFromMs: number;
};

/** The YYYY-MM-DD UTC day of `ms`. */
export function usageDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The window of the last `days` UTC days up to and including `now`'s. */
export function usageWindow(days: number, now: number): UsageWindow {
  let todayMs = Math.floor(now / DAY_MS) * DAY_MS;
  let fromMs = todayMs - (days - 1) * DAY_MS;
  let previousFromMs = fromMs - days * DAY_MS;
  return {
    days, from: usageDay(fromMs), to: usageDay(todayMs),
    previousFrom: usageDay(previousFromMs), previousTo: usageDay(fromMs - DAY_MS),
    fromMs, endMs: todayMs + DAY_MS, previousFromMs,
  };
}

// The figure the caller gets for a sum of dollars: to a hundredth of a cent, so that adding
// floating-point deltas leaves no long tails.
function dollars(value: number | null): number {
  return Math.round((value ?? 0) * 10_000) / 10_000;
}

function count(value: number, previous: number): AdminUsageCount {
  return { value, previous };
}

function clampText(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max);
}

// The first day of the month after `month` (YYYY-MM).
function nextMonth(month: string): string {
  let [year, number] = month.split("-").map(Number);
  return usageDay(Date.UTC(year, number, 1));
}

// Days as the *_days bitmaps number them: from 1 January 2020.
const EPOCH_MS = Date.UTC(2020, 0, 1);

function dayNumber(day: string): number {
  return Math.round((Date.parse(day) - EPOCH_MS) / DAY_MS);
}

// The days something happened on: day `first + i` is bit i % 8 of byte i / 8, `first` a multiple
// of 8. `added` says whether `day` was new.
function withDay(first: number | null, bits: ArrayBuffer | null, day: number)
    : { first: number; bits: Uint8Array; added: boolean } {
  let start = Math.floor(day / 8) * 8;
  let old = bits ? new Uint8Array(bits) : new Uint8Array(0);
  let from = first === null ? start : Math.min(first, start);
  let end = Math.max(first === null ? 0 : first + old.length * 8, start + 8);
  let out = new Uint8Array((end - from) / 8);
  if (first !== null) out.set(old, (first - from) / 8);
  let at = day - from;
  let added = (out[at >> 3] & (1 << (at & 7))) === 0;
  out[at >> 3] |= 1 << (at & 7);
  return { first: from, bits: out, added };
}

// Whether any day from `from` to `to` (day numbers, inclusive) is in a bitmap.
function anyDay(first: number, bits: ArrayBuffer, from: number, to: number): boolean {
  let bytes = new Uint8Array(bits);
  let low = Math.max(from - first, 0);
  let high = Math.min(to - first, bytes.length * 8 - 1);
  for (let i = low; i <= high; i++) {
    if ((i & 7) === 0 && i + 7 <= high && bytes[i >> 3] === 0) {
      i += 7;
      continue;
    }
    if (bytes[i >> 3] & (1 << (i & 7))) return true;
  }
  return false;
}

// How many days from `from` to `to` (day numbers, inclusive) are in a bitmap.
function daysIn(first: number, bits: ArrayBuffer, from: number, to: number): number {
  let bytes = new Uint8Array(bits);
  let n = 0;
  for (let i = Math.max(from - first, 0); i <= Math.min(to - first, bytes.length * 8 - 1); i++) {
    if (bytes[i >> 3] & (1 << (i & 7))) n++;
  }
  return n;
}

// The most called of `rows` (name, calls), at most TOP_NAMES.
function top(rows: Iterable<AdminUsageNamedCount>): AdminUsageNamedCount[] {
  return [...rows].toSorted((a, b) => b.calls - a.calls || (a.name < b.name ? -1 : 1))
      .slice(0, TOP_NAMES);
}

// Each daily table, the monthly table it folds into, its key columns besides the day, and the
// monthly columns each summed from a daily expression (a 0/1 flag sums to a count of days).
const FOLDS: { daily: string; monthly: string; keys: string[]; sums: [string, string][] }[] = [
  { daily: "user_daily", monthly: "user_monthly", keys: ["user"], sums: [
    ["active_days", "active"], ["turns", "turns"], ["calls", "calls"], ["spend", "spend"],
    ["gadgets_built", "gadgets_built"], ["gadget_days", "gadget_opens > 0"]] },
  { daily: "user_model_daily", monthly: "user_model_monthly", keys: ["user", "model"],
    sums: [["spend", "spend"], ["calls", "calls"]] },
  { daily: "model_daily", monthly: "model_monthly", keys: ["model", "purpose"],
    sums: ["calls", "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens",
      "cost", "confirmed_cost"].map(column => [column, column]) },
  { daily: "workspace_daily", monthly: "workspace_monthly", keys: ["ws"],
    sums: [["opened_days", "opened"], ["spend", "spend"]] },
  { daily: "connection_daily", monthly: "connection_monthly",
    keys: ["vendor", "source", "resource", "action"], sums: [["calls", "calls"]] },
  { daily: "gadget_stats_daily", monthly: "gadget_stats_monthly", keys: ["gadget"],
    sums: [["opens", "opens"], ["runs", "runs"]] },
];

// day_totals' column for spend on each purpose.
const SPEND_COLUMNS = ADMIN_USAGE_PURPOSES.map(purpose => `spend_${purpose}`);

const MODEL_COLUMNS = `calls INTEGER NOT NULL, input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL, cost REAL NOT NULL, confirmed_cost REAL NOT NULL`;

// The tables' version, kept in usage_meta as `schema`. A store at an earlier one is brought up to
// date by MIGRATIONS, MIGRATIONS[n - 1] taking version n to n + 1, when it is next opened; a
// change to a table adds one and creates the table anew in #create() as it now is.
const SCHEMA_VERSION = 2;
const MIGRATIONS: ((sql: SqlStorage) => void)[] = [
  // 2: builders are people who built, no longer anyone who started a turn, who are now chatters;
  // spend by purpose and actions are kept by day; workspaces and gadgets are described.
  sql => {
    sql.exec("UPDATE person_days SET kind = 'chats' WHERE kind = 'builds'");
    sql.exec("ALTER TABLE day_totals RENAME COLUMN builders TO chatters");
    for (let column of ["builders INTEGER", ...SPEND_COLUMNS.map(name => `${name} REAL`)]) {
      sql.exec(`ALTER TABLE day_totals ADD COLUMN ${column} NOT NULL DEFAULT 0`);
    }
    for (let purpose of ADMIN_USAGE_PURPOSES) {
      sql.exec(`UPDATE day_totals SET spend_${purpose} = coalesce((SELECT sum(cost)
        FROM model_daily WHERE model_daily.day = day_totals.day AND purpose = ?), 0)`, purpose);
    }
    sql.exec("ALTER TABLE connection_vendor_daily ADD COLUMN actions INTEGER NOT NULL DEFAULT 0");
    sql.exec(`UPDATE connection_vendor_daily SET actions = coalesce((SELECT sum(calls)
      FROM connection_daily WHERE connection_daily.day = connection_vendor_daily.day
        AND connection_daily.vendor = connection_vendor_daily.vendor AND action != ''), 0)`);
    for (let column of ["title TEXT", "owner INTEGER"]) {
      sql.exec(`ALTER TABLE workspace_refs ADD COLUMN ${column}`);
    }
    for (let column of ["title TEXT", "output TEXT", "created TEXT",
        "live INTEGER NOT NULL DEFAULT 1"]) {
      sql.exec(`ALTER TABLE gadget_refs ADD COLUMN ${column}`);
    }
  },
];

/**
 * The usage tables and their queries, over UsageDurableObject's SQL storage. Creating one creates
 * the tables, or brings them up to date (see SCHEMA_VERSION); a caller runs it in a transaction.
 */
export class UsageStore {
  constructor(private sql: SqlStorage) {
    let tables = sql.exec<{ name: string }>(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT GLOB '_cf_*' AND name NOT GLOB 'sqlite_*'`)
        .toArray().map(row => row.name);
    let schema = tables.includes("usage_meta") ? this.#meta("schema") : undefined;
    if (schema === undefined) {
      // New, or from before the tables had a version, which only a development build wrote.
      for (let name of tables) sql.exec(`DROP TABLE "${name}"`);
      this.#create();
    } else {
      for (let version = Number(schema); version < SCHEMA_VERSION; version++) {
        MIGRATIONS[version - 1](sql);
      }
      // And any table added since.
      this.#create();
    }
    this.#setMeta("schema", String(SCHEMA_VERSION));
  }

  #create(): void {
    let sql = this.sql;
    let table = (definition: string) =>
      sql.exec(`CREATE TABLE IF NOT EXISTS ${definition} STRICT, WITHOUT ROWID`);
    let index = (definition: string) => sql.exec(`CREATE INDEX IF NOT EXISTS ${definition}`);
    // For each period, `day` (YYYY-MM-DD) for the daily tables, `month` (YYYY-MM) for the monthly.
    let both = (name: string, columns: string, key: string, by?: string) => {
      for (let [suffix, period] of [["daily", "day"], ["monthly", "month"]]) {
        table(`${name}_${suffix} (${period} TEXT NOT NULL, ${columns},
          PRIMARY KEY (${key.replace("$", period)}))`);
        if (by) index(`${name}_${suffix}_by ON ${name}_${suffix} (${by.replace("$", period)})`);
      }
    };
    table("usage_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    sql.exec(`CREATE TABLE IF NOT EXISTS user_refs (ref INTEGER PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE) STRICT`);
    // A workspace's title and owner (a user ref) and a gadget's title, output and day made are
    // what the workspace last said (UsageBatch.about); `live` is 0 for a gadget it no longer has.
    sql.exec(`CREATE TABLE IF NOT EXISTS workspace_refs (ref INTEGER PRIMARY KEY,
      workspace TEXT NOT NULL UNIQUE, title TEXT, owner INTEGER) STRICT`);
    sql.exec(`CREATE TABLE IF NOT EXISTS gadget_refs (ref INTEGER PRIMARY KEY,
      ws INTEGER NOT NULL, gadget TEXT NOT NULL, title TEXT, output TEXT, created TEXT,
      live INTEGER NOT NULL DEFAULT 1, UNIQUE (ws, gadget)) STRICT`);

    // `active` is 1 when the person started a session that day, `turns` counts chat turns alone,
    // and `gadget_opens` the gadgets they opened; monthly, `active_days` and `gadget_days` count
    // the days with any.
    table(`user_daily (day TEXT NOT NULL, user INTEGER NOT NULL, active INTEGER NOT NULL,
      turns INTEGER NOT NULL, calls INTEGER NOT NULL, spend REAL NOT NULL,
      gadgets_built INTEGER NOT NULL, gadget_opens INTEGER NOT NULL, PRIMARY KEY (day, user))`);
    table(`user_monthly (month TEXT NOT NULL, user INTEGER NOT NULL, active_days INTEGER NOT NULL,
      turns INTEGER NOT NULL, calls INTEGER NOT NULL, spend REAL NOT NULL,
      gadgets_built INTEGER NOT NULL, gadget_days INTEGER NOT NULL, PRIMARY KEY (month, user))`);
    both("user_model", "user INTEGER NOT NULL, model TEXT NOT NULL, spend REAL NOT NULL, " +
        "calls INTEGER NOT NULL", "user, $, model");
    both("model", `model TEXT NOT NULL, purpose TEXT NOT NULL, ${MODEL_COLUMNS}`,
        "$, model, purpose");
    // `opened` is 1 when the workspace was active that day; monthly, `opened_days` counts them.
    table(`workspace_daily (day TEXT NOT NULL, ws INTEGER NOT NULL, opened INTEGER NOT NULL,
      spend REAL NOT NULL, PRIMARY KEY (day, ws))`);
    index("workspace_daily_by ON workspace_daily (ws, day)");
    // What was spent, by day, for the sums by person and by workspace that most days' rows,
    // spending nothing, have no part in.
    index("workspace_daily_spent ON workspace_daily (day, ws, spend) WHERE spend != 0");
    index("user_daily_spent ON user_daily (day, user, spend) WHERE spend != 0");
    table(`workspace_monthly (month TEXT NOT NULL, ws INTEGER NOT NULL,
      opened_days INTEGER NOT NULL, spend REAL NOT NULL, PRIMARY KEY (month, ws))`);
    index("workspace_monthly_by ON workspace_monthly (ws, month)");
    // `resource` and `action` are '' for none.
    both("connection", "vendor TEXT NOT NULL, source TEXT NOT NULL, resource TEXT NOT NULL, " +
        "action TEXT NOT NULL, calls INTEGER NOT NULL", "$, vendor, source, resource, action");
    // `opens` counts the people who opened the gadget that day, `runs` the hook firings that
    // woke it.
    both("gadget_stats", "gadget INTEGER NOT NULL, opens INTEGER NOT NULL, runs INTEGER NOT NULL",
        "$, gadget");
    // The last day (a day number, see dayNumber()) a gadget's own calls reached a vendor.
    table(`gadget_services (gadget INTEGER NOT NULL, vendor TEXT NOT NULL, last INTEGER NOT NULL,
      PRIMARY KEY (gadget, vendor))`);
    // Bitmaps of days (see withDay()), kept for good, each with the `last` day it holds so that a
    // window's pass skips what went quiet before it. A person's `kind` is "active" (a session),
    // "chats" (an agent turn started), "builds" (see UsageBatch.built) or "gadgets" (a gadget
    // opened); a gadget's is "used" (by anyone) or "others" (by someone not its workspace's
    // owner).
    let bitmap = (name: string, key: string) => {
      table(`${name} (${key}, first INTEGER NOT NULL, last INTEGER NOT NULL, bits BLOB NOT NULL,
        PRIMARY KEY (${key.replace(/ [A-Z]+ NOT NULL/g, "")}))`);
      index(`${name}_by_last ON ${name} (last)`);
    };
    bitmap("person_days", "user INTEGER NOT NULL, kind TEXT NOT NULL");
    bitmap("workspace_days", "ws INTEGER NOT NULL");
    bitmap("gadget_days", "gadget INTEGER NOT NULL, kind TEXT NOT NULL");
    bitmap("gadget_use_days", "user INTEGER NOT NULL, gadget INTEGER NOT NULL");
    index("gadget_use_days_by_gadget ON gadget_use_days (gadget, last)");
    index("workspace_refs_by_owner ON workspace_refs (owner)");
    bitmap("user_workspace_days", "user INTEGER NOT NULL, ws INTEGER NOT NULL");
    bitmap("connection_people_days", "vendor TEXT NOT NULL, user INTEGER NOT NULL");
    bitmap("connection_workspace_days", "vendor TEXT NOT NULL, ws INTEGER NOT NULL");

    // Kept by day for good: a few rows a day.
    table("gadget_daily (day TEXT PRIMARY KEY, created INTEGER NOT NULL)");
    table(`day_totals (day TEXT PRIMARY KEY, active INTEGER NOT NULL, chatters INTEGER NOT NULL,
      gadget_users INTEGER NOT NULL, spend REAL NOT NULL, builders INTEGER NOT NULL DEFAULT 0,
      ${SPEND_COLUMNS.map(name => `${name} REAL NOT NULL DEFAULT 0`).join(", ")})`);
    // `actions` is how many of `calls` were actions.
    table(`connection_vendor_daily (day TEXT NOT NULL, vendor TEXT NOT NULL,
      calls INTEGER NOT NULL, actions INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, vendor))`);
    table("workspace_gadgets (ws INTEGER PRIMARY KEY, count INTEGER NOT NULL)");
    // `build_cost` is the spend on the workspace it was first published from, up to then; NULL
    // when unknown (bundled, published before usage was recorded, or not published here).
    sql.exec(`CREATE TABLE IF NOT EXISTS blueprint_refs (
      ref INTEGER PRIMARY KEY,
      blueprint_id TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      author_id TEXT,
      author_name TEXT,
      bundled INTEGER NOT NULL,
      build_cost REAL
    ) STRICT`);
    // `adapt` is what the workspace spent from the use's day on, kept up to date as it spends.
    table(`blueprint_uses (ref INTEGER NOT NULL, day TEXT NOT NULL, user INTEGER NOT NULL,
      ws INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('workspace', 'added', 'applied')),
      count INTEGER NOT NULL, adapt REAL NOT NULL, PRIMARY KEY (ref, day, user, ws, kind))`);
    index("blueprint_uses_by_day ON blueprint_uses (day)");
    index("blueprint_uses_by_ws ON blueprint_uses (ws, day)");
    // Analytics Engine points not yet written, past what one invocation may write (see
    // queuePoints()), as JSON.
    sql.exec(`CREATE TABLE IF NOT EXISTS queued_points (id INTEGER PRIMARY KEY,
      point TEXT NOT NULL) STRICT`);
  }

  #meta(key: string): string | undefined {
    return this.sql.exec<{ value: string }>(
      "SELECT value FROM usage_meta WHERE key = ?", key).toArray()[0]?.value;
  }

  #setMeta(key: string, value: string): void {
    this.sql.exec(
      `INSERT INTO usage_meta (key, value) VALUES (?, ?)
       ON CONFLICT DO UPDATE SET value = excluded.value`, key, value);
  }

  // Kept on every write, so that the first day anything was recorded is one row away.
  #track(day: string): void {
    let since = this.trackingSince();
    if (since === undefined || day < since) this.#setMeta("tracking_since", day);
  }

  /** The first day anything was recorded, as YYYY-MM-DD, if anything was. */
  trackingSince(): string | undefined {
    return this.#meta("tracking_since");
  }

  // The month (YYYY-MM) that the daily rows start at: every month before it is folded.
  #foldedBefore(): string {
    return this.#meta("folded_before") ?? "0000-00";
  }

  // The surrogate for `value` in `table` (user_refs or workspace_refs), minted if it has none.
  #ref(table: "user_refs" | "workspace_refs", value: string): number {
    let column = table === "user_refs" ? "user_id" : "workspace";
    return this.sql.exec<{ ref: number }>(
      `INSERT INTO ${table} (${column}) VALUES (?)
       ON CONFLICT DO UPDATE SET ${column} = excluded.${column} RETURNING ref`, value).one().ref;
  }

  #user(userId: string): number {
    return this.#ref("user_refs", userId);
  }

  #gadget(ws: number, gadget: string): number {
    return this.sql.exec<{ ref: number }>(
      `INSERT INTO gadget_refs (ws, gadget) VALUES (?, ?)
       ON CONFLICT DO UPDATE SET gadget = excluded.gadget RETURNING ref`, ws, gadget).one().ref;
  }

  // Add to `user`'s row for `day`: each column given is added to.
  #addToUserDay(day: string, user: number, add: Partial<Record<
      "active" | "turns" | "calls" | "spend" | "gadgets_built" | "gadget_opens", number>>): void {
    let columns = Object.keys(add) as (keyof typeof add)[];
    let values = { active: 0, turns: 0, calls: 0, spend: 0, gadgets_built: 0, gadget_opens: 0,
      ...add };
    this.sql.exec(
      `INSERT INTO user_daily (day, user, active, turns, calls, spend, gadgets_built, gadget_opens)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET ${columns.map(column => column === "active"
         ? "active = 1" : `${column} = ${column} + excluded.${column}`).join(", ")}`,
      day, user, values.active, values.turns, values.calls, values.spend, values.gadgets_built,
      values.gadget_opens);
  }

  // Add `day` to the bitmap in `table` keyed by `key` (columns and values). Returns whether the
  // day was new.
  #mark(table: string, key: Record<string, string | number>, day: string): boolean {
    let keys = Object.keys(key);
    let row = this.sql.exec<{ first: number; last: number; bits: ArrayBuffer }>(
      `SELECT first, last, bits FROM ${table}
       WHERE ${keys.map(column => `${column} = ?`).join(" AND ")}`,
      ...Object.values(key)).toArray()[0];
    let number = dayNumber(day);
    let marked = withDay(row?.first ?? null, row?.bits ?? null, number);
    if (!marked.added) return false;
    let columns = [...keys, "first", "last", "bits"];
    this.sql.exec(
      `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
       ON CONFLICT DO UPDATE SET first = excluded.first, last = excluded.last, bits = excluded.bits`,
      ...Object.values(key), marked.first, Math.max(row?.last ?? number, number),
      marked.bits.buffer);
    return true;
  }

  // Add to a day's totals (day_totals' columns).
  #addToDay(day: string, add: Record<string, number>): void {
    let values = { active: 0, chatters: 0, gadget_users: 0, spend: 0, ...add };
    let columns = Object.keys(values);
    this.sql.exec(
      `INSERT INTO day_totals (day, ${columns.join(", ")})
       VALUES (?, ${columns.map(() => "?").join(", ")})
       ON CONFLICT DO UPDATE SET ${Object.keys(add)
         .map(column => `${column} = ${column} + excluded.${column}`).join(", ")}`,
      day, ...Object.values(values));
  }

  // Count `user` as having built on `day`.
  #built(day: string, user: number): void {
    if (this.#mark("person_days", { user, kind: "builds" }, day)) {
      this.#addToDay(day, { builders: 1 });
    }
  }

  // How many rows of bitmap `table` hold a day from `from` to `to` (day numbers), by `group` (a
  // column), among those `where` (SQL, with `params`) picks. A row whose last day is in the window
  // counts unread, from the index on `last`; only one with days after it is read and checked here,
  // which for a window that ends today is none.
  #countRows(table: string, group: string, from: number, to: number, where = "1",
             ...params: SqlStorageValue[]): Map<string | number, number> {
    let counts = new Map<string | number, number>();
    for (let row of this.sql.exec<{ key: string | number; n: number }>(
        `SELECT ${group} AS key, count(*) AS n FROM ${table}
         WHERE last BETWEEN ?1 AND ?2 AND (${where}) GROUP BY key`, from, to, ...params)) {
      counts.set(row.key, row.n);
    }
    for (let row of this.sql.exec<{ key: string | number; first: number; bits: ArrayBuffer }>(
        `SELECT ${group} AS key, first, bits FROM ${table}
         WHERE last > ?2 AND first <= ?2 AND (${where})`, from, to, ...params)) {
      if (anyDay(row.first, row.bits, from, to)) counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
    }
    return counts;
  }

  /** Record that `userId` started a session on `day`. */
  recordActive(userId: string, day: string): void {
    this.#setMeta("data_through", String(Date.now()));
    let user = this.#user(userId);
    this.#addToUserDay(day, user, { active: 1 });
    if (this.#mark("person_days", { user, kind: "active" }, day)) this.#addToDay(day, { active: 1 });
    this.#track(day);
  }

  /** The ref standing for `blueprintId`, if the store has one. */
  blueprintRef(blueprintId: string): number | undefined {
    return this.sql.exec<{ ref: number }>(
      "SELECT ref FROM blueprint_refs WHERE blueprint_id = ?", blueprintId).toArray()[0]?.ref;
  }

  /** The blueprints `batch` names that the store has no ref for. */
  unknownBlueprints(batch: UsageBatch): string[] {
    let ids = new Set([...batch.blueprintUses ?? [], ...batch.published ?? []]
        .map(use => use.blueprintId));
    return [...ids].filter(id => this.blueprintRef(id) === undefined);
  }

  /**
   * Add `batch` to the rollups. `known` names blueprints by what their metadata says (see
   * unknownBlueprints()), which wins over what the batch says of one the store has not seen.
   * Synchronous, so that a caller can apply a batch whole or not at all. Without `detail`, the
   * detail tables are left as they are (see UsageDetail), the batch's detail recorded elsewhere.
   */
  record(batch: UsageBatch, known: Map<string, BlueprintRefInfo> = new Map(), detail = true): void {
    this.#setMeta("data_through", String(Date.now()));
    let ws = this.#ref("workspace_refs", batch.workspaceId);
    let users = new Map<string, number>();
    let user = (userId: string) => {
      let ref = users.get(userId);
      if (ref === undefined) users.set(userId, ref = this.#user(userId));
      return ref;
    };
    for (let row of batch.usage ?? []) {
      let person = user(row.userId);
      this.#addToUserDay(row.day, person, {
        turns: row.purpose === "chat" ? row.turns : 0, calls: row.calls, spend: row.cost,
      });
      this.#mark("user_workspace_days", { user: person, ws }, row.day);
      if (row.purpose === "chat" && row.turns > 0 &&
          this.#mark("person_days", { user: person, kind: "chats" }, row.day)) {
        this.#addToDay(row.day, { chatters: 1 });
      }
      if (row.cost !== 0) {
        this.#addToDay(row.day, { spend: row.cost, [`spend_${row.purpose}`]: row.cost });
      }
      this.#addWorkspaceDay(row.day, ws, 0, row.cost);
      if (row.cost !== 0) {
        this.sql.exec("UPDATE blueprint_uses SET adapt = adapt + ? WHERE ws = ? AND day <= ?",
            row.cost, ws, row.day);
      }
      let model = clampText(row.model, MAX_NAME_LENGTH);
      this.sql.exec(
        `INSERT INTO user_model_daily (user, day, model, spend, calls) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET spend = spend + excluded.spend, calls = calls + excluded.calls`,
        person, row.day, model, row.cost, row.calls);
      this.sql.exec(
        `INSERT INTO model_daily (day, model, purpose, calls, input_tokens, output_tokens,
           cache_read_tokens, cache_write_tokens, cost, confirmed_cost)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET calls = calls + excluded.calls,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
           cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
           cost = cost + excluded.cost, confirmed_cost = confirmed_cost + excluded.confirmed_cost`,
        row.day, model, row.purpose, row.calls, row.input, row.output, row.cacheRead,
        row.cacheWrite, row.cost, row.confirmedCost);
      this.#track(row.day);
    }
    for (let day of batch.opened ?? []) {
      this.#addWorkspaceDay(day, ws, 1, 0);
      this.#mark("workspace_days", { ws }, day);
      this.#track(day);
    }
    for (let gadgets of batch.gadgetsCreated ?? []) {
      this.sql.exec(
        `INSERT INTO gadget_daily (day, created) VALUES (?, ?)
         ON CONFLICT DO UPDATE SET created = created + excluded.created`,
        gadgets.day, gadgets.count);
      this.#addToUserDay(gadgets.day, user(gadgets.userId), { gadgets_built: gadgets.count });
      this.#built(gadgets.day, user(gadgets.userId));
      this.#track(gadgets.day);
    }
    for (let build of batch.built ?? []) {
      this.#built(build.day, user(build.userId));
      this.#track(build.day);
    }
    for (let open of batch.gadgetOpens ?? []) {
      let person = user(open.userId);
      let gadget = this.#gadget(ws, open.gadgetId);
      if (detail && this.#mark("gadget_use_days", { user: person, gadget }, open.day)) {
        this.#addToUserDay(open.day, person, { gadget_opens: 1 });
        this.#addGadgetDay(open.day, gadget, { opens: 1 });
      }
      this.#mark("gadget_days", { gadget, kind: "used" }, open.day);
      if (open.other) this.#mark("gadget_days", { gadget, kind: "others" }, open.day);
      if (this.#mark("person_days", { user: person, kind: "gadgets" }, open.day)) {
        this.#addToDay(open.day, { gadget_users: 1 });
        // Read as whether the person opened any that day.
        if (!detail) this.#addToUserDay(open.day, person, { gadget_opens: 1 });
      }
      this.#track(open.day);
    }
    for (let call of batch.connectionCalls ?? []) {
      let vendor = clampText(call.vendor, MAX_NAME_LENGTH);
      this.sql.exec(
        `INSERT INTO connection_vendor_daily (day, vendor, calls, actions) VALUES (?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET calls = calls + excluded.calls,
           actions = actions + excluded.actions`,
        call.day, vendor, call.calls, call.action ? call.calls : 0);
      this.#track(call.day);
      if (!detail) continue;
      this.sql.exec(
        `INSERT INTO connection_daily (day, vendor, source, resource, action, calls)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET calls = calls + excluded.calls`,
        call.day, vendor, call.source, clampText(call.resource ?? "", MAX_NAME_LENGTH),
        clampText(call.action ?? "", MAX_NAME_LENGTH), call.calls);
      this.#mark("connection_people_days", { vendor, user: user(call.userId) }, call.day);
      this.#mark("connection_workspace_days", { vendor, ws }, call.day);
      if (call.gadgetId !== undefined) {
        this.sql.exec(
          `INSERT INTO gadget_services (gadget, vendor, last) VALUES (?, ?, ?)
           ON CONFLICT DO UPDATE SET last = max(last, excluded.last)`,
          this.#gadget(ws, call.gadgetId), vendor, dayNumber(call.day));
      }
    }
    for (let run of detail ? batch.gadgetRuns ?? [] : []) {
      this.#addGadgetDay(run.day, this.#gadget(ws, run.gadgetId), { runs: run.runs });
      this.#track(run.day);
    }
    if (batch.about) {
      let { title, owner, gadgets } = batch.about;
      this.sql.exec("UPDATE workspace_refs SET title = ?, owner = ? WHERE ref = ?",
          clampText(title, MAX_DIRECTORY_TEXT_LENGTH), owner === undefined ? null : user(owner),
          ws);
      this.sql.exec("UPDATE gadget_refs SET live = 0 WHERE ws = ?", ws);
      for (let gadget of gadgets) {
        this.sql.exec(
          `UPDATE gadget_refs SET title = ?, output = ?, created = ?, live = 1 WHERE ref = ?`,
          clampText(gadget.title, MAX_DIRECTORY_TEXT_LENGTH),
          gadget.output === undefined ? null : clampText(gadget.output, MAX_NAME_LENGTH),
          gadget.created, this.#gadget(ws, gadget.gadgetId));
      }
      this.sql.exec(
        `INSERT INTO workspace_gadgets (ws, count) VALUES (?, ?)
         ON CONFLICT DO UPDATE SET count = excluded.count`, ws, gadgets.length);
    }
    for (let use of batch.blueprintUses ?? []) {
      let ref = this.#ensureRef(use.blueprintId, known.get(use.blueprintId) ??
          { title: use.title, author: use.author, bundled: false });
      this.sql.exec(
        `INSERT INTO blueprint_uses (ref, day, user, ws, kind, count, adapt)
         VALUES (?1, ?2, ?3, ?4, ?5, 1, ${this.#workspaceSpend("?4", "?2")})
         ON CONFLICT DO UPDATE SET count = count + 1`, ref, use.day, user(use.userId), ws, use.kind);
      this.#track(use.day);
    }
    for (let published of batch.published ?? []) {
      let ref = this.#ensureRef(published.blueprintId,
          known.get(published.blueprintId) ?? { ...published, bundled: false });
      let today = usageDay(Date.now());
      this.#built(today, user(published.author.id));
      this.#track(today);
      // A workspace created before usage was recorded spent more than the store knows of.
      let since = this.trackingSince();
      if (published.workspaceCreated === undefined || since === undefined ||
          published.workspaceCreated < since) {
        continue;
      }
      this.sql.exec(
        `UPDATE blueprint_refs SET build_cost = ${this.#workspaceSpend("?1", "'0000-00-00'")}
         WHERE ref = ?2 AND build_cost IS NULL`, ws, ref);
    }
  }

  #addGadgetDay(day: string, gadget: number, add: { opens?: number; runs?: number }): void {
    this.sql.exec(
      `INSERT INTO gadget_stats_daily (day, gadget, opens, runs) VALUES (?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET opens = opens + excluded.opens, runs = runs + excluded.runs`,
      day, gadget, add.opens ?? 0, add.runs ?? 0);
  }

  #addWorkspaceDay(day: string, ws: number, opened: number, spend: number): void {
    this.sql.exec(
      `INSERT INTO workspace_daily (day, ws, opened, spend) VALUES (?, ?, ?, ?)
       ON CONFLICT DO UPDATE SET opened = max(opened, excluded.opened),
         spend = spend + excluded.spend`, day, ws, opened, spend);
  }

  // SQL for what workspace `ws` spent from day `from` on (both SQL expressions): its daily rows
  // from then, and its folded months from that day's month, whole.
  #workspaceSpend(ws: string, from: string): string {
    return `((SELECT coalesce(sum(spend), 0) FROM workspace_daily
               WHERE ws = ${ws} AND day >= ${from}) +
             (SELECT coalesce(sum(spend), 0) FROM workspace_monthly
               WHERE ws = ${ws} AND month >= substr(${from}, 1, 7)))`;
  }

  // The ref for `blueprintId`, minted from `info` if it has none.
  #ensureRef(blueprintId: string, info: BlueprintRefInfo): number {
    let ref = this.blueprintRef(blueprintId);
    if (ref !== undefined) return ref;
    let author = info.bundled ? undefined : info.author;
    return this.sql.exec<{ ref: number }>(
      `INSERT INTO blueprint_refs (blueprint_id, title, author_id, author_name, bundled)
       VALUES (?, ?, ?, ?, ?) RETURNING ref`,
      blueprintId, clampText(info.title, MAX_DIRECTORY_TEXT_LENGTH), author?.id ?? null,
      author ? clampText(author.name, MAX_DIRECTORY_TEXT_LENGTH) : null, info.bundled ? 1 : 0,
    ).one().ref;
  }

  /** Keep `points` for a later invocation to write (see UsageDurableObject.record()). */
  queuePoints(points: readonly UsageMetricInput[]): void {
    for (let point of points) {
      this.sql.exec("INSERT INTO queued_points (point) VALUES (?)", JSON.stringify(point));
    }
  }

  /** The points queuePoints() kept, oldest first, no longer kept. */
  takeQueuedPoints(): UsageMetricInput[] {
    return this.sql.exec<{ id: number; point: string }>(
      "DELETE FROM queued_points RETURNING id, point").toArray()
        .toSorted((a, b) => a.id - b.id).map(row => JSON.parse(row.point) as UsageMetricInput);
  }

  /**
   * Fold the oldest month of daily rows into monthly rows, if all of it is more than DAILY_DAYS
   * before `now`'s day. Returns whether it folded
   * one, so that a caller can repeat. Synchronous, so that a caller can fold a month whole or not
   * at all. A row recorded later for a folded day is folded into its month the next time.
   */
  fold(now: number): boolean {
    let oldest = FOLDS.map(({ daily }) => this.sql.exec<{ day: string | null }>(
      `SELECT min(day) AS day FROM ${daily}`).one().day).filter(day => day !== null)
        .reduce<string | null>((min, day) => min === null || day < min ? day : min, null);
    if (oldest === null) return false;
    let month = oldest.slice(0, 7);
    let end = nextMonth(month);
    if (end > usageDay(now - DAILY_DAYS * DAY_MS)) return false;

    let from = `${month}-01`;
    for (let { daily, monthly, keys, sums } of FOLDS) {
      let columns = sums.map(([column]) => column);
      let aggregates = sums.map(([, expression]) => `sum(${expression})`);
      let updates = columns.map(column => `${column} = ${column} + excluded.${column}`);
      this.sql.exec(
        `INSERT INTO ${monthly} (month, ${[...keys, ...columns].join(", ")})
         SELECT ?3, ${[...keys, ...aggregates].join(", ")} FROM ${daily}
         WHERE day >= ?1 AND day < ?2 GROUP BY ${keys.join(", ")}
         ON CONFLICT DO ${updates.length > 0 ? `UPDATE SET ${updates.join(", ")}` : "NOTHING"}`,
        from, end, month);
      this.sql.exec(`DELETE FROM ${daily} WHERE day >= ? AND day < ?`, from, end);
    }
    if (end.slice(0, 7) > this.#foldedBefore()) this.#setMeta("folded_before", end.slice(0, 7));
    return true;
  }

  // The rows a window counts of a daily table and its monthly table, as one subquery: `daily` and
  // `monthly` select the same columns, each ending in a WHERE clause. Takes #bindings().
  #span(daily: string, monthly: string): string {
    return `(${daily} AND day BETWEEN ?1 AND ?2
      UNION ALL ${monthly} AND month < ?3 AND month || '-15' BETWEEN ?1 AND ?2)`;
  }

  // The bindings #span() takes for the days `from` to `to`.
  #bindings(from: string, to: string): [string, string, string] {
    return [from, to, this.#foldedBefore()];
  }

  // A count over the window and the one before it: `query` selects `value`, and takes #span()
  // bindings, or only the first two when not `spanned`.
  #both(query: string, window: UsageWindow, spanned = true): AdminUsageCount {
    let at = (from: string, to: string) => this.sql.exec<{ value: number | null }>(
      query, ...this.#bindings(from, to).slice(0, spanned ? 3 : 2)).one().value ?? 0;
    return count(at(window.from, window.to), at(window.previousFrom, window.previousTo));
  }

  /** AdminUsageOverview over the last `days` UTC days up to `now`'s (validated by the caller),
   * with what the directory counts. */
  overview(days: number, now: number, directory: DirectoryCounts,
           names: ReadonlyMap<string, string> = new Map()): AdminUsageOverview {
    let window = usageWindow(days, now);
    let current = this.#bindings(window.from, window.to);
    let models = this.#span(
      `SELECT model, purpose, calls, input_tokens + cache_read_tokens + cache_write_tokens AS input,
         output_tokens AS output, cost, confirmed_cost FROM model_daily WHERE 1`,
      `SELECT model, purpose, calls, input_tokens + cache_read_tokens + cache_write_tokens,
         output_tokens, cost, confirmed_cost FROM model_monthly WHERE 1`);
    let spendTotal = this.#both(`SELECT sum(cost) AS value FROM ${models}`, window);
    let confirmed = this.sql.exec<{ value: number | null }>(
      `SELECT sum(confirmed_cost) AS value FROM ${models}`, ...current).one().value;

    // The month so far (never folded), carried on at its daily rate to its end.
    let today = new Date(Math.floor(now / DAY_MS) * DAY_MS);
    let month = window.to.slice(0, 7);
    let daysInMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0))
        .getUTCDate();
    let toDate = this.sql.exec<{ value: number | null }>(
      "SELECT sum(cost) AS value FROM model_daily WHERE day BETWEEN ? AND ?",
      `${month}-01`, window.to).one().value ?? 0;

    let byModel: AdminUsageModelSpend[] = this.sql.exec<{
      model: string; cost: number; calls: number; input: number; output: number;
    }>(
      `SELECT model, sum(cost) AS cost, sum(calls) AS calls, sum(input) AS input,
         sum(output) AS output FROM ${models} GROUP BY model
       ORDER BY cost DESC, calls DESC, model`, ...current).toArray().map(row => ({
      model: row.model, cost: dollars(row.cost), calls: row.calls, inputTokens: row.input,
      outputTokens: row.output,
    }));
    if (byModel.length > TOP_MODELS) {
      let rest = byModel.splice(TOP_MODELS - 1);
      byModel.push(rest.reduce((other, row) => ({
        model: "other", cost: dollars(other.cost + row.cost), calls: other.calls + row.calls,
        inputTokens: other.inputTokens + row.inputTokens,
        outputTokens: other.outputTokens + row.outputTokens,
      }), { model: "other", cost: 0, calls: 0, inputTokens: 0, outputTokens: 0 }));
    }
    let purposes = new Map(this.sql.exec<{ purpose: AdminUsagePurpose; cost: number }>(
      `SELECT purpose, sum(cost) AS cost FROM ${models} GROUP BY purpose`, ...current)
        .toArray().map(row => [row.purpose, row.cost]));

    // Distinct counts by kind over the window and the one before, from a bitmap table whose
    // rows are each one person, workspace or gadget.
    let distinct = (table: string, kind = "'active'") => {
      let [current, previous] = [[window.from, window.to], [window.previousFrom, window.previousTo]]
          .map(([from, to]) => this.#countRows(table, kind, dayNumber(from), dayNumber(to)));
      return (kind: string) => count(current.get(kind) ?? 0, previous.get(kind) ?? 0);
    };
    let gadgets = distinct("gadget_days", "kind");
    let workspaces = distinct("workspace_days");
    let people = this.#peopleStats(window, directory.users);
    // Blueprint copies in each window, and what those in this one saved (see
    // AdminUsageBlueprint.saved).
    let copies = [[window.from, window.to], [window.previousFrom, window.previousTo]]
        .map(([from, to]) => this.sql.exec<{ made: number | null; saved: number | null }>(
          `SELECT sum(count) AS made, sum(count * build_cost) AS saved FROM blueprint_uses
           JOIN blueprint_refs ON blueprint_refs.ref = blueprint_uses.ref
           WHERE day BETWEEN ? AND ?`, from, to).one());
    let since = this.trackingSince();
    let dataThrough = this.#meta("data_through");
    let total = count(dollars(spendTotal.value), dollars(spendTotal.previous));
    let calls = [[window.from, window.to], [window.previousFrom, window.previousTo]]
        .map(([from, to]) => this.sql.exec<{ calls: number | null; actions: number | null }>(
          `SELECT sum(calls) AS calls, sum(actions) AS actions FROM connection_vendor_daily
           WHERE day BETWEEN ? AND ?`, from, to).one());
    // The people most spent-on, and the workspaces.
    let topPeople = this.sql.exec<{ spend: number }>(
      `SELECT sum(spend) AS spend FROM ${this.#span(
         "SELECT user, spend FROM user_daily WHERE spend != 0",
         "SELECT user, spend FROM user_monthly WHERE spend != 0")}
       GROUP BY user HAVING sum(spend) > 0 ORDER BY spend DESC LIMIT ${TOP_SPENDERS}`,
      ...current).toArray();
    let topWorkspaces = this.sql.exec<{
      title: string | null; owner: string | null; cost: number; gadgets: number | null;
    }>(
      `SELECT title, user_id AS owner, cost, count AS gadgets
       FROM (SELECT ws, sum(spend) AS cost FROM ${this.#span(
         "SELECT ws, spend FROM workspace_daily WHERE spend != 0",
         "SELECT ws, spend FROM workspace_monthly WHERE spend != 0")} GROUP BY ws HAVING cost > 0
         ORDER BY cost DESC LIMIT ${TOP_WORKSPACES}) AS top
       JOIN workspace_refs ON workspace_refs.ref = top.ws
       LEFT JOIN user_refs ON user_refs.ref = workspace_refs.owner
       LEFT JOIN workspace_gadgets ON workspace_gadgets.ws = top.ws
       ORDER BY cost DESC, top.ws`, ...current).toArray();
    return {
      days, from: window.from, to: window.to,
      ...since !== undefined && { trackingSince: since },
      updatedAt: now,
      ...dataThrough !== undefined && { dataThrough: Number(dataThrough) },
      people: {
        total: directory.users, active: people.active, builders: people.builders,
        chattedOnly: people.chattedOnly, reachBuilders: people.reachBuilders,
        engaged: people.engaged, tiers: people.tiers, droppedOff: people.droppedOff,
        created: directory.usersCreated,
      },
      workspaces: {
        total: directory.workspaces,
        active: workspaces("active"),
        created: directory.workspacesCreated,
      },
      gadgets: {
        total: this.sql.exec<{ n: number | null }>(
          "SELECT sum(count) AS n FROM workspace_gadgets").one().n ?? 0,
        created: this.#both(
          "SELECT sum(created) AS value FROM gadget_daily WHERE day BETWEEN ?1 AND ?2", window,
          false),
        used: gadgets("used"),
        usedByOthers: gadgets("others"),
        users: people.gadgetUsers,
      },
      spend: {
        total,
        confirmed: dollars(confirmed),
        month: {
          month, toDate: dollars(toDate),
          projected: dollars(toDate / today.getUTCDate() * daysInMonth),
        },
        byModel,
        byPurpose: ADMIN_USAGE_PURPOSES.map(purpose => ({
          purpose, cost: dollars(purposes.get(purpose) ?? 0),
        })),
        perActivePerson: people.active.value ? dollars(total.value / people.active.value) : 0,
        topPeopleShare: {
          people: topPeople.length,
          share: total.value > 0
            ? Math.round(topPeople.reduce((sum, row) => sum + row.spend, 0) / total.value * 1000)
              / 1000
            : 0,
        },
        topWorkspaces: topWorkspaces.map(row => ({
          title: row.title ?? "",
          ...row.owner !== null &&
            { owner: { id: row.owner, name: names.get(row.owner) ?? row.owner } },
          cost: dollars(row.cost), gadgets: row.gadgets ?? 0,
        })),
      },
      blueprints: {
        instantiations: count(copies[0].made ?? 0, copies[1].made ?? 0),
        saved: dollars(copies[0].saved),
      },
      connections: {
        calls: count(calls[0].calls ?? 0, calls[1].calls ?? 0),
        actionsTaken: count(calls[0].actions ?? 0, calls[1].actions ?? 0),
      },
      byDay: this.#byDay(window),
    };
  }

  // AdminUsageOverview.people's counts of usage (`total` and `created` are the directory's), and
  // gadgets.users, from one pass over the bitmaps of people's days and one over those of the
  // gadgets others opened. `accounts` is the directory's.
  #peopleStats(window: UsageWindow, accounts: number)
      : Omit<AdminUsageOverview["people"], "total" | "created"> & { gadgetUsers: AdminUsageCount } {
    let [current, previous] = [[window.from, window.to], [window.previousFrom, window.previousTo]]
        .map(([from, to]) => [dayNumber(from), dayNumber(to)]);
    let sets = (kinds: string[]) => Object.fromEntries(kinds.map(kind => [kind, [
      new Set<number>(), new Set<number>()]])) as Record<string, [Set<number>, Set<number>]>;
    let seen = sets(["active", "chats", "builds", "gadgets", "reach"]);
    let tiers = { daily: 0, weekly: 0, occasional: 0, inactive: 0 };
    let engaged = [0, 0];
    for (let row of this.sql.exec<{ user: number; kind: string; first: number; bits: ArrayBuffer }>(
        `SELECT user, kind, first, bits FROM person_days
         WHERE last >= ? AND first <= ?`,
        previous[0], current[1])) {
      [current, previous].forEach(([from, to], i) => {
        if (row.kind !== "active") {
          if (anyDay(row.first, row.bits, from, to)) seen[row.kind][i].add(row.user);
          return;
        }
        let active = daysIn(row.first, row.bits, from, to);
        if (active === 0) return;
        seen.active[i].add(row.user);
        if (active * 7 >= 2 * window.days) engaged[i]++;
        if (i === 0) {
          tiers[active * 7 >= 4 * window.days ? "daily"
            : active * 7 >= window.days ? "weekly" : "occasional"]++;
        }
      });
    }
    for (let row of this.sql.exec<{ owner: number; first: number; bits: ArrayBuffer }>(
        `SELECT owner, first, bits FROM gadget_days
         JOIN gadget_refs ON gadget_refs.ref = gadget_days.gadget
         JOIN workspace_refs ON workspace_refs.ref = gadget_refs.ws
         WHERE kind = 'others' AND owner IS NOT NULL AND last >= ? AND first <= ?`,
        previous[0], current[1])) {
      [current, previous].forEach(([from, to], i) => {
        if (anyDay(row.first, row.bits, from, to)) seen.reach[i].add(row.owner);
      });
    }
    tiers.inactive = Math.max(0, accounts - seen.active[0].size);
    let size = (kind: string) => count(seen[kind][0].size, seen[kind][1].size);
    let chattedOnly = seen.chats.map((chats, i) =>
      [...chats].filter(user => !seen.builds[i].has(user)).length);
    return {
      active: size("active"),
      builders: size("builds"),
      chattedOnly: count(chattedOnly[0], chattedOnly[1]),
      reachBuilders: size("reach"),
      engaged: count(engaged[0], engaged[1]),
      tiers,
      droppedOff: [...seen.active[1]].filter(user => !seen.active[0].has(user)).length,
      gadgetUsers: size("gadgets"),
    };
  }

  // One entry per day of the window, from the totals kept by day.
  #byDay(window: UsageWindow): AdminUsageOverview["byDay"] {
    type Day = Record<string, number> & {
      active: number; builders: number; chatters: number; gadgetUsers: number; spend: number;
    };
    let rows = new Map<string, Day>();
    for (let row of this.sql.exec<Day & { day: string }>(
        `SELECT day, active, builders, chatters, gadget_users AS gadgetUsers, spend,
           ${SPEND_COLUMNS.join(", ")} FROM day_totals WHERE day BETWEEN ? AND ?`,
        window.from, window.to)) {
      rows.set(row.day, row);
    }
    let calls = new Map(this.sql.exec<{ day: string; calls: number }>(
      `SELECT day, sum(calls) AS calls FROM connection_vendor_daily WHERE day BETWEEN ? AND ?
       GROUP BY day`, window.from, window.to).toArray().map(row => [row.day, row.calls]));
    return Array.from({ length: window.days }, (_, i) => {
      let day = usageDay(window.fromMs + i * DAY_MS);
      let row = rows.get(day);
      return {
        day, active: row?.active ?? 0, builders: row?.builders ?? 0,
        chatters: row?.chatters ?? 0, gadgetUsers: row?.gadgetUsers ?? 0,
        spend: dollars(row?.spend ?? 0),
        spendBySource: ADMIN_USAGE_PURPOSES.map(purpose => ({
          purpose, cost: dollars(row?.[`spend_${purpose}`] ?? 0),
        })),
        connectionCalls: calls.get(day) ?? 0,
      };
    });
  }

  /**
   * One page of AdminUsagePeoplePage over `directory`, the people the directory lists for the
   * query: those active in the window first, each part ordered by `sort` (ties by id). Sums the
   * window by person in one pass over its rows; a page's top models, workspaces and gadgets used
   * are read for its people alone, unless the page is sorted by one of them. `offset` and `limit`
   * are validated by the caller.
   */
  people(options: {
    days: number; sort: AdminUsagePeopleSort; direction: AdminUsageSortDirection; offset: number;
    limit: number;
  }, now: number, directory: DirectoryPerson[], detail?: UsageDetail["people"]):
      AdminUsagePeoplePage {
    let window = usageWindow(options.days, now);
    let bindings = this.#bindings(window.from, window.to);
    type Totals = {
      activeDays: number; turns: number; spend: number; gadgetsBuilt: number; gadgetDays: number;
      ref: number;
    };
    let totals = new Map<string, Totals>();
    for (let row of this.sql.exec<Totals & { id: string }>(
        `SELECT user_id AS id, ref, sum(active) AS activeDays, sum(turns) AS turns,
           sum(spend) AS spend, sum(built) AS gadgetsBuilt, sum(opened) AS gadgetDays
         FROM ${this.#span(
           `SELECT user, active, turns, spend, gadgets_built AS built, gadget_opens > 0 AS opened
            FROM user_daily WHERE 1`,
           `SELECT user, active_days, turns, spend, gadgets_built, gadget_days
            FROM user_monthly WHERE 1`)} AS rows JOIN user_refs ON user_refs.ref = rows.user
         GROUP BY user`, ...bindings)) {
      totals.set(row.id, row);
    }
    // A count of distinct things per person over the window, from a bitmap table keyed by person
    // first: for everyone, or for one.
    let [from, to] = [dayNumber(window.from), dayNumber(window.to)];
    let distinct = (table: string) => ({
      all: () => this.#countRows(table, "user", from, to),
      one: (user: number) => this.#countRows(table, "user", from, to, "user = ?3", user).get(user) ?? 0,
    });
    // Other people who opened a person's gadgets: as gadgetsUsed, exact for a window that ends
    // today, as every window does.
    let reached = (owner?: number) => new Map(this.sql.exec<{ owner: number; n: number }>(
      `SELECT workspace_refs.owner AS owner, count(DISTINCT gadget_use_days.user) AS n
       FROM workspace_refs JOIN gadget_refs ON gadget_refs.ws = workspace_refs.ref
       JOIN gadget_use_days ON gadget_use_days.gadget = gadget_refs.ref
       WHERE gadget_use_days.last >= ?1 AND gadget_use_days.user != workspace_refs.owner
         AND workspace_refs.owner ${owner === undefined ? "IS NOT NULL" : "= ?2"}
       GROUP BY workspace_refs.owner`, from, ...owner === undefined ? [] : [owner])
        .toArray().map(row => [row.owner, row.n]));
    let counts = {
      workspaces: distinct("user_workspace_days"),
      gadgetsUsed: distinct("gadget_use_days"),
      peopleReached: { all: () => reached(), one: (user: number) => reached(user).get(user) ?? 0 },
    };
    // Copies made of the blueprints each author published, few enough to count for everyone.
    let copies = new Map(this.sql.exec<{ author: string; n: number }>(
      `SELECT author_id AS author, sum(count) AS n FROM blueprint_uses
       JOIN blueprint_refs ON blueprint_refs.ref = blueprint_uses.ref
       WHERE day BETWEEN ? AND ? AND author_id IS NOT NULL GROUP BY author_id`,
      window.from, window.to).toArray().map(row => [row.author, row.n]));

    type Counted = keyof typeof counts;
    type Row = DirectoryPerson & Omit<Totals, "ref"> & Partial<Record<Counted, number>> & {
      ref?: number; active: boolean; blueprintCopies: number;
    };
    let rows: Row[] = directory.map(person => {
      let sums = totals.get(person.id);
      return {
        ...person, activeDays: 0, turns: 0, spend: 0, gadgetsBuilt: 0, gadgetDays: 0, ...sums,
        blueprintCopies: copies.get(person.id) ?? 0,
        ...detail && {
          gadgetsUsed: detail.gadgetsUsed.get(person.id) ?? 0,
          peopleReached: detail.peopleReached.get(person.id) ?? 0,
        },
        active: sums !== undefined && (sums.activeDays > 0 || sums.turns > 0 || sums.spend > 0 ||
          sums.gadgetsBuilt > 0 || sums.gadgetDays > 0),
      };
    });
    let sort = options.sort;
    if ((sort === "workspaces" || sort === "gadgetsUsed" || sort === "peopleReached") &&
        rows.some(row => row[sort] === undefined)) {
      let all = counts[sort].all();
      for (let row of rows) row[sort] = row.ref === undefined ? 0 : all.get(row.ref) ?? 0;
    }
    let byId = (a: Row, b: Row) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    let most = (field: "activeDays" | "turns" | "spend" | "gadgetsBuilt" | "blueprintCopies" |
        Counted) => (a: Row, b: Row) => (b[field] ?? 0) - (a[field] ?? 0);
    let order = {
      spend: most("spend"),
      activeDays: (a: Row, b: Row) => most("activeDays")(a, b) || most("spend")(a, b),
      lastActive: (a: Row, b: Row) => (b.lastLogin ?? -1) - (a.lastLogin ?? -1),
      name: (a: Row, b: Row) => {
        let [x, y] = [a.name.toLowerCase(), b.name.toLowerCase()];
        return x < y ? -1 : x > y ? 1 : 0;
      },
      turns: most("turns"),
      workspaces: most("workspaces"),
      gadgetsBuilt: most("gadgetsBuilt"),
      gadgetsUsed: most("gadgetsUsed"),
      peopleReached: most("peopleReached"),
      blueprintCopies: most("blueprintCopies"),
    }[sort];
    // Each order above is its sort's default direction.
    let sign = options.direction === (sort === "name" ? "asc" : "desc") ? 1 : -1;
    let page = rows.toSorted((a, b) => Number(b.active) - Number(a.active) ||
        sign * order(a, b) || byId(a, b)).slice(options.offset, options.offset + options.limit);

    let people = page.map((row): AdminUsagePerson => {
      let ref = row.active ? row.ref : undefined;
      let topModel = ref === undefined ? undefined : this.sql.exec<{ model: string }>(
        `SELECT model FROM ${this.#span(
          "SELECT model, spend, calls FROM user_model_daily WHERE user = ?4",
          "SELECT model, spend, calls FROM user_model_monthly WHERE user = ?4")}
         GROUP BY model ORDER BY sum(spend) DESC, sum(calls) DESC, model LIMIT 1`,
        ...bindings, ref).toArray()[0]?.model;
      let of = (field: Counted) => row[field] ?? (ref === undefined ? 0 : counts[field].one(ref));
      return {
        id: row.id,
        name: row.name,
        ...row.lastLogin !== undefined && { lastActive: row.lastLogin },
        activeDays: row.activeDays,
        workspaces: of("workspaces"),
        turns: row.turns,
        spend: dollars(row.spend),
        ...topModel !== undefined && { topModel },
        gadgetsBuilt: row.gadgetsBuilt,
        gadgetsUsed: of("gadgetsUsed"),
        peopleReached: of("peopleReached"),
        blueprintCopies: row.blueprintCopies,
      };
    });
    let next = options.offset + page.length;
    return next < rows.length && page.length > 0
      ? { people, total: rows.length, next } : { people, total: rows.length };
  }

  /** AdminUsageBlueprint for every blueprint used in the window or the one before, most used
   * first (validated by the caller). */
  blueprints(days: number, now: number): AdminUsageBlueprint[] {
    return this.#blueprintRows(usageWindow(days, now));
  }

  #blueprintRows(window: UsageWindow): AdminUsageBlueprint[] {
    type UseRow = { ref: number; day: string; user: number; count: number; adapt: number };
    // Each use in either window, with what its workspace spent from its day on.
    let uses = this.sql.exec<UseRow>(
      "SELECT ref, day, user, count, adapt FROM blueprint_uses WHERE day BETWEEN ? AND ?",
      window.previousFrom, window.to).toArray();
    let refs = new Map<number, UseRow[]>();
    for (let use of uses) {
      let list = refs.get(use.ref);
      if (!list) refs.set(use.ref, list = []);
      list.push(use);
    }

    let result: AdminUsageBlueprint[] = [];
    for (let [ref, list] of refs) {
      let info = this.sql.exec<{
        title: string; author_id: string | null; author_name: string | null; bundled: number;
        build_cost: number | null; last_used: string;
      }>(
        `SELECT title, author_id, author_name, bundled, build_cost,
           (SELECT max(day) FROM blueprint_uses WHERE ref = ?1) AS last_used
         FROM blueprint_refs WHERE ref = ?1`, ref).one();
      let current = list.filter(use => use.day >= window.from);
      let made = current.reduce((sum, use) => sum + use.count, 0);
      let buildCost = info.build_cost ?? undefined;
      let byDay = Array.from({ length: window.days }, () => 0);
      for (let use of current) {
        byDay[Math.round((Date.parse(use.day) - window.fromMs) / DAY_MS)] += use.count;
      }
      result.push({
        ref,
        title: clampText(info.title, MAX_DIRECTORY_TEXT_LENGTH),
        ...info.author_id !== null && {
          author: { id: info.author_id, name: info.author_name ?? info.author_id },
        },
        bundled: info.bundled === 1,
        instantiations: count(made, list.reduce(
            (sum, use) => use.day < window.from ? sum + use.count : sum, 0)),
        adopters: new Set(current.map(use => use.user)).size,
        ...buildCost !== undefined && { buildCost: dollars(buildCost) },
        ...made > 0 && {
          adaptCost: dollars(current.reduce((sum, use) => sum + use.adapt * use.count, 0) / made),
        },
        ...buildCost !== undefined && { saved: dollars(buildCost * made) },
        lastUsed: info.last_used,
        byDay,
      });
    }
    return result.toSorted((a, b) =>
      b.instantiations.value - a.instantiations.value ||
      b.instantiations.previous - a.instantiations.previous ||
      a.title.localeCompare(b.title) || a.ref - b.ref);
  }

  /**
   * One page of AdminUsageGadgetPage: every gadget its workspace has described (UsageBatch.about)
   * and not deleted, matching `query` (as AdminUsageGadgetQuery says, `names` naming owners by
   * canonical id), ordered by `sort` in `direction`, ties by ref. Options are validated by the
   * caller. What the sort orders by is read for every gadget, the rest for the page's alone.
   */
  gadgets(options: {
    days: number; sort: AdminUsageGadgetSort; direction: AdminUsageSortDirection; query: string;
    offset: number; limit: number;
  }, now: number, names: ReadonlyMap<string, string> = new Map(),
  detail?: UsageDetail["gadgets"]): AdminUsageGadgetPage {
    let window = usageWindow(options.days, now);
    let bindings = this.#bindings(window.from, window.to);
    let from = dayNumber(window.from);
    // Each count by gadget (or, for spend, by workspace), for the gadgets `refs` lists if given.
    let only = (column: string, refs?: number[]) =>
      refs ? `${column} IN (${refs.join(", ")})` : "1";
    let counts = {
      stats: (refs?: number[]) => new Map(this.sql.exec<{ gadget: number; opens: number;
          runs: number }>(
        `SELECT gadget, sum(opens) AS opens, sum(runs) AS runs FROM ${this.#span(
          `SELECT gadget, opens, runs FROM gadget_stats_daily WHERE ${only("gadget", refs)}`,
          `SELECT gadget, opens, runs FROM gadget_stats_monthly WHERE ${only("gadget", refs)}`)}
         GROUP BY gadget`, ...bindings).toArray().map(row => [row.gadget, row])),
      // People who opened each, exact for a window that ends today, as every window does.
      users: (refs?: number[]) => new Map(this.sql.exec<{ gadget: number; users: number;
          others: number }>(
        `SELECT gadget_use_days.gadget AS gadget, count(*) AS users,
           sum(user IS NOT owner) AS others
         FROM gadget_use_days JOIN gadget_refs ON gadget_refs.ref = gadget_use_days.gadget
         JOIN workspace_refs ON workspace_refs.ref = gadget_refs.ws
         WHERE last >= ? AND ${only("gadget_use_days.gadget", refs)}
         GROUP BY gadget_use_days.gadget`, from).toArray().map(row => [row.gadget, row])),
      lastUsed: (refs?: number[]) => new Map(this.sql.exec<{ gadget: number; last: number }>(
        `SELECT gadget, last FROM gadget_days WHERE kind = 'used' AND ${only("gadget", refs)}`)
          .toArray().map(row => [row.gadget, usageDay(EPOCH_MS + row.last * DAY_MS)])),
      spend: (workspaces?: number[]) => new Map(this.sql.exec<{ ws: number; spend: number }>(
        `SELECT ws, sum(spend) AS spend FROM ${this.#span(
          `SELECT ws, spend FROM workspace_daily WHERE spend != 0 AND ${only("ws", workspaces)}`,
          `SELECT ws, spend FROM workspace_monthly WHERE ${only("ws", workspaces)}`)}
         GROUP BY ws`, ...bindings).toArray().map(row => [row.ws, dollars(row.spend)])),
    };

    let services = (refs: number[]) => {
      let found = new Map<number, string[]>();
      for (let row of this.sql.exec<{ gadget: number; vendor: string }>(
          `SELECT gadget, vendor FROM gadget_services WHERE last >= ? AND ${only("gadget", refs)}
           ORDER BY vendor`, from)) {
        found.set(row.gadget, [...found.get(row.gadget) ?? [], row.vendor]);
      }
      return found;
    };

    type Listed = {
      ref: number; title: string; output: string | null; created: string | null;
      workspaceTitle: string | null; ws: number; owner?: NamedUser; key: string;
    };
    let query = options.query.toLowerCase();
    let listed: Listed[] = [];
    for (let row of this.sql.exec<Omit<Listed, "owner"> & { owner: string | null }>(
        `SELECT gadget_refs.ref AS ref, gadget_refs.title AS title, output, created,
           workspace_refs.title AS workspaceTitle, ws, user_id AS owner,
           workspace || '/' || gadget AS key
         FROM gadget_refs JOIN workspace_refs ON workspace_refs.ref = gadget_refs.ws
         LEFT JOIN user_refs ON user_refs.ref = workspace_refs.owner
         WHERE live = 1 AND gadget_refs.title IS NOT NULL`)) {
      let owner = row.owner === null ? undefined
        : { id: row.owner, name: names.get(row.owner) ?? row.owner };
      if (query === "" || [row.title, row.workspaceTitle, owner?.id, owner?.name]
          .some(text => text?.toLowerCase().includes(query))) {
        listed.push({ ...row, owner });
      }
    }

    if (detail) {
      // Analytics Engine's counts, by the store's refs.
      let byRef = new Map(listed.flatMap(row => {
        let found = detail.get(row.key);
        return found ? [[row.ref, found] as const] : [];
      }));
      let of = (refs?: number[]) =>
        [...byRef].filter(([ref]) => !refs || refs.includes(ref));
      counts.stats = refs => new Map(of(refs).map(([ref, { opens, runs }]) =>
        [ref, { gadget: ref, opens, runs }]));
      counts.users = refs => new Map(of(refs).map(([ref, { users, others }]) =>
        [ref, { gadget: ref, users, others }]));
      services = refs => new Map(of(refs).map(([ref, found]) => [ref, found.services]));
    }

    // What the sort orders by, for every gadget listed.
    let key: (row: Listed) => number | string;
    switch (options.sort) {
      case "usersBesidesOwner": case "users": {
        let users = counts.users();
        let field: "users" | "others" = options.sort === "users" ? "users" : "others";
        key = row => users.get(row.ref)?.[field] ?? 0;
        break;
      }
      case "opens": {
        let stats = counts.stats();
        key = row => stats.get(row.ref)?.opens ?? 0;
        break;
      }
      case "lastUsed": {
        let lastUsed = counts.lastUsed();
        key = row => lastUsed.get(row.ref) ?? "";
        break;
      }
      case "created":
        key = row => row.created ?? "";
        break;
      case "spend": {
        let spend = counts.spend();
        key = row => spend.get(row.ws) ?? 0;
        break;
      }
    }
    let keys = new Map(listed.map(row => [row.ref, key(row)]));
    let sign = options.direction === "desc" ? 1 : -1;
    let page = listed.toSorted((a, b) => {
      let [x, y] = [keys.get(a.ref)!, keys.get(b.ref)!];
      return sign * (x < y ? 1 : x > y ? -1 : 0) || a.ref - b.ref;
    }).slice(options.offset, options.offset + options.limit);

    let refs = page.map(row => row.ref);
    let stats = counts.stats(refs);
    let users = counts.users(refs);
    let lastUsed = counts.lastUsed(refs);
    let spend = counts.spend(page.map(row => row.ws));
    let pageServices = services(refs);
    let gadgets = page.map((row): AdminUsageGadget => ({
      ref: row.ref,
      title: row.title,
      ...row.output !== null && { output: row.output },
      ...row.workspaceTitle !== null && { workspaceTitle: row.workspaceTitle },
      ...row.owner && { owner: row.owner },
      ...row.created !== null && { created: row.created },
      ...lastUsed.has(row.ref) && { lastUsed: lastUsed.get(row.ref) },
      opens: stats.get(row.ref)?.opens ?? 0,
      users: users.get(row.ref)?.users ?? 0,
      usersBesidesOwner: users.get(row.ref)?.others ?? 0,
      runs: stats.get(row.ref)?.runs ?? 0,
      workspaceSpend: spend.get(row.ws) ?? 0,
      services: pageServices.get(row.ref) ?? [],
    }));
    let next = options.offset + gadgets.length;
    return next < listed.length && gadgets.length > 0
      ? { gadgets, total: listed.length, next } : { gadgets, total: listed.length };
  }

  /** AdminUsageConnection, less the vendor's name, for every vendor called in the window or the
   * one before, most called first (validated by the caller). */
  connections(days: number, now: number, detail?: UsageDetail["connections"]):
      Omit<AdminUsageConnection, "name">[] {
    let window = usageWindow(days, now);
    let bindings = this.#bindings(window.from, window.to);
    type Vendor = Omit<AdminUsageConnection, "name"> & {
      sources: Map<string, number>; resources: Map<string, number>; kinds: Map<string, number>;
    };
    let vendors = new Map<string, Vendor>();
    let vendor = (vendorId: string) => {
      let entry = vendors.get(vendorId);
      if (!entry) {
        vendors.set(vendorId, entry = {
          vendorId, calls: count(0, 0), bySource: [], people: 0, workspaces: 0, actions: 0, reads: 0,
          topResourceTypes: [], topActions: [], byDay: Array.from({ length: days }, () => 0),
          sources: new Map(), resources: new Map(), kinds: new Map(),
        });
      }
      return entry;
    };
    // Each vendor's calls by day, from the rows kept for good: both windows, and the chart.
    for (let row of this.sql.exec<{ day: string; vendor: string; calls: number; actions: number }>(
        "SELECT day, vendor, calls, actions FROM connection_vendor_daily WHERE day BETWEEN ? AND ?",
        window.previousFrom, window.to)) {
      let entry = vendor(row.vendor);
      if (row.day < window.from) {
        entry.calls.previous += row.calls;
      } else {
        entry.calls.value += row.calls;
        entry.actions += row.actions;
        entry.byDay[Math.round((Date.parse(row.day) - window.fromMs) / DAY_MS)] += row.calls;
      }
    }
    let add = (map: Map<string, number>, key: string, calls: number) =>
      map.set(key, (map.get(key) ?? 0) + calls);
    for (let row of detail?.calls ?? this.sql.exec<{
        vendor: string; source: string; resource: string; action: string; calls: number;
      }>(
        `SELECT vendor, source, resource, action, sum(calls) AS calls FROM ${this.#span(
          "SELECT vendor, source, resource, action, calls FROM connection_daily WHERE 1",
          "SELECT vendor, source, resource, action, calls FROM connection_monthly WHERE 1")}
         GROUP BY vendor, source, resource, action`, ...bindings)) {
      let entry = vendor(row.vendor);
      add(entry.sources, row.source, row.calls);
      if (row.resource !== "") add(entry.resources, row.resource, row.calls);
      if (row.action !== "") add(entry.kinds, row.action, row.calls);
    }
    if (detail) {
      for (let [id, reach] of detail.reach) Object.assign(vendor(id), reach);
    } else {
      let [from, to] = [dayNumber(window.from), dayNumber(window.to)];
      for (let [field, table] of [["people", "connection_people_days"],
          ["workspaces", "connection_workspace_days"]] as const) {
        for (let [id, n] of this.#countRows(table, "vendor", from, to)) {
          vendor(String(id))[field] = n;
        }
      }
    }
    let named = (map: Map<string, number>) =>
      top([...map].map(([name, calls]) => ({ name, calls })));
    return [...vendors.values()].map(({ sources, resources, kinds, ...entry }) => ({
      ...entry,
      reads: entry.calls.value - entry.actions,
      bySource: ADMIN_USAGE_CONNECTION_SOURCES.map(source =>
        ({ source, calls: sources.get(source) ?? 0 })),
      topResourceTypes: named(resources),
      topActions: named(kinds),
    })).toSorted((a, b) => b.calls.value - a.calls.value || b.calls.previous - a.calls.previous ||
        (a.vendorId < b.vendorId ? -1 : 1));
  }
}
