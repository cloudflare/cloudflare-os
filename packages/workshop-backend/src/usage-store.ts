import {
  ADMIN_USAGE_CONNECTION_SOURCES, ADMIN_USAGE_PURPOSES, MAX_ADMIN_USAGE_DAYS,
  MAX_DIRECTORY_TEXT_LENGTH,
  type AdminUsageConnection, type AdminUsageNamedCount, type AdminUsageBlueprint, type AdminUsageCount,
  type AdminUsageModelSpend, type AdminUsageOverview, type AdminUsagePeoplePage,
  type AdminUsagePeopleSort, type AdminUsagePerson, type AdminUsagePurpose, type NamedUser,
  type AdminUsageConnectionSource, type AdminUsageSortDirection, type AdminUsageGadget,
  type AdminUsageGadgetPage, type AdminUsageGadgetSort, type AdminUsageGadgetFilter,
  type AdminUsagePersonDetail, type AdminUsageSharing, type AdminUsageTier, ADMIN_USAGE_TIER_DAYS, ADMIN_USAGE_TIERS, ADMIN_USAGE_SHARING,
  type AdminUsageGadgetDetail, type AdminUsageConnectionDetail, type AdminUsageBlueprintDetail,
} from "@gadgets/workshop-shared/api";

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
//   - day_totals and connection_vendor_daily, a few rows a day, kept for good and
//     kept up to date as usage arrives (a day's active people are counted as each first shows);
//     workspace_gadgets, one row a workspace;
//   - blueprint_refs and blueprint_uses, kept whole (blueprint uses are few), each use with what
//     its workspace spent after.
//
// People, workspaces and gadgets are stored as surrogate integers (user_refs, workspace_refs,
// gadget_refs), which keeps the rows that name them small.
//
// The daily rows of a month that ended more than DAILY_DAYS ago are folded into monthly rows of
// the same shape (see fold()), so that the store grows by months, not days. No window and the
// one before it reach a folded month, so every one is exact. Measured at 10,000 accounts over two
// years: see __tests__/usage-load.test.ts.
//
// People are known by canonical id, workspaces by Overseer id and gadgets by workspace and
// WorkpieceId. A blueprint is known by a surrogate integer `ref`, which stands for its id: the id
// never leaves here (a blueprint id is a share link to its code).

const DAY_MS = 24 * 60 * 60_000;

/** How many days back daily rows are kept at least: the longest window and the one before it.
 * A month is folded once all of it is older than this. */
export const DAILY_DAYS = 2 * MAX_ADMIN_USAGE_DAYS;

// Models in AdminUsageOverview.spend.byModel before the rest are summed as "other".
const TOP_MODELS = 8;

// Model ids, resource types and action kinds are open strings (an admin, a user or a vendor names
// them), so the store bounds them.
const MAX_NAME_LENGTH = 200;

// Resource types and action kinds AdminUsageConnection lists at most.
const TOP_NAMES = 5;

// People whose share of spend the overview reports, and workspaces it lists, at most.
const TOP_SPENDERS = 3;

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
  /** The batch's number among the workspace's, from 1, each greater than the last: a batch
   * applied already, however it comes again and in whatever order, is ignored (see
   * UsageStore.record()). */
  sequence?: number;
  usage?: UsageRow[];
  /** Days (YYYY-MM-DD) someone opened the workspace. */
  opened?: string[];
  /** Gadgets made permanent, by day and the person who did, each also a build (see `built`): one
   * naming its `gadgetId` (as `about` does) makes that person its maker. */
  gadgetsCreated?: { day: string; userId: string; count: number; gadgetId?: string }[];
  /** Days people built otherwise: merged a chat's changes to a gadget or automation (see
   * AdminUsageOverview.people.builders). */
  built?: { day: string; userId: string }[];
  blueprintUses?: BlueprintUse[];
  /** Gadgets opened, by day and person, once each: `gadgetId` is the workspace's own (a
   * WorkpieceId), `other` whether the person is not the workspace's owner. */
  gadgetOpens?: { day: string; gadgetId: string; userId: string; other: boolean }[];
  /** Reads made and actions applied for connections (`kind`), by day, vendor, source and person,
   * under the connection's resource type and an action's kind's label (closed names: never what
   * was read or done). `gadgetId` names the gadget whose code, UI or hook made the call, if one
   * did. */
  connectionCalls?: {
    day: string; vendor: string; source: AdminUsageConnectionSource; userId: string;
    kind: "read" | "action"; resource?: string; action?: string; gadgetId?: string; calls: number;
  }[];
  /** Hook firings that woke a gadget, by day. */
  gadgetRuns?: { day: string; gadgetId: string; runs: number }[];
  /** What the workspace is now: its title, its owner's canonical id, and the gadgets it holds,
   * provisional ones left out (`created` YYYY-MM-DD, `output` a BlueprintOutput id). Replaces
   * what it said before: a gadget it no longer lists was deleted. */
  about?: {
    title: string; owner?: string;
    gadgets: {
      gadgetId: string; title: string; output?: string; created: string;
      /** Who can reach it, and how many people besides the owner can (see AdminUsageSharing). */
      sharing?: AdminUsageSharing; collaborators?: number;
    }[];
  };
  /** Blueprints first published from this workspace, whose build cost is its spend so far.
   * `workspaceCreated` (YYYY-MM-DD) says whether the store can have seen all of that spend. */
  published?: { blueprintId: string; title: string; author: NamedUser; workspaceCreated?: string }[];
};

/** A blueprint as the store names it, from what a caller reported or what its metadata says. */
export type BlueprintRefInfo = { title: string; author?: NamedUser; bundled: boolean };

/** What the directory holds that the overview reports beside usage: accounts in all, and
 * workspaces in all and created in the window and the one before it (see
 * UserDirectoryDurableObject). */
export type DirectoryCounts = {
  users: number;
  workspaces: number;
  workspacesCreated: AdminUsageCount;
};

/** A person as the directory lists them for People: canonical id, display name, and when their
 * account was created (ms since the epoch), which bounds the days their tier is judged on. */
export type DirectoryPerson = { id: string; name: string; created?: number };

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

// The day number of epoch ms `ms`.
function dayOf(ms: number): number {
  return Math.floor((ms - EPOCH_MS) / DAY_MS);
}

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

// Counts of people over a window, as #adoption() makes them.
type Adoption = {
  active: number; builders: number; chattedOnly: number; gadgetsOnly: number;
  signedInOnly: number; gadgetUsers: number; reach: number;
};

// What a window before another counted (see #before()).
type Before = { adoption: Adoption; gadgets: Record<string, number>; workspaces: number };

// Every byte value in order, so that instr() of one byte in it is that byte's value plus 1.
const BYTE_VALUES = `X'${Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"))
    .join("")}'`;

// SQL that is true where a bitmap row's `first`, `last` and `bits` hold a day from `from` to `to`
// (SQL expressions for day numbers), as anyDay() decides, so that a query can count such rows
// without returning their bitmaps. Its first and last days decide most rows; for the rest, the
// bytes between the range's first and last are compared with zeros whole, and those two masked.
function anyDaySql(from: string, to: string): string {
  let lo = `max(${from} - first, 0)`;
  let hi = `min(${to} - first, length(bits) * 8 - 1)`;
  let byte = (index: string) => `(instr(${BYTE_VALUES}, substr(bits, (${index}) + 1, 1)) - 1)`;
  let [low, high] = [`(${lo} >> 3)`, `(${hi} >> 3)`];
  return `(CASE WHEN last < ${from} OR first > ${to} THEN 0 WHEN last <= ${to} THEN 1
    ELSE ${lo} <= ${hi} AND CASE WHEN ${low} = ${high}
      THEN (${byte(low)} >> (${lo} & 7)) & ((2 << (${hi} - ${lo})) - 1) != 0
      ELSE (${byte(low)} >> (${lo} & 7)) != 0 OR (${byte(high)} & ((2 << (${hi} & 7)) - 1)) != 0
        OR substr(bits, ${low} + 2, ${high} - ${low} - 1) != zeroblob(${high} - ${low} - 1) END
    END)`;
}

// The day numbers in a bitmap.
function daysOf(first: number, bits: Uint8Array): number[] {
  let days: number[] = [];
  for (let i = 0; i < bits.length * 8; i++) if (bits[i >> 3] & (1 << (i & 7))) days.push(first + i);
  return days;
}

// The bitmap of the days in any of `rows`, and its last day.
function unionOf(rows: { first: number; bits: ArrayBuffer }[])
    : { first: number; last: number; bits: Uint8Array } {
  let first = Math.min(...rows.map(row => row.first));
  let end = Math.max(...rows.map(row => row.first + row.bits.byteLength * 8));
  let bits = new Uint8Array((end - first) / 8);
  for (let row of rows) {
    new Uint8Array(row.bits).forEach((byte, i) => bits[(row.first - first) / 8 + i] |= byte);
  }
  let days = daysOf(first, bits);
  return { first, last: days.at(-1) ?? first, bits };
}

// Picks, in a table keyed by `gadget`, the gadgets getUsageGadgets() does not list: deleted, or
// not yet described. Few, and indexed (gadget_refs_unlisted).
const UNLISTED_GADGET =
  "gadget IN (SELECT ref FROM gadget_refs WHERE live = 0 OR title IS NULL)";

// Whether an account created on day number `created` is new on day number `end` (see
// AdminUsageTier): created fewer than ADMIN_USAGE_TIER_DAYS days before.
function isNew(created: number | undefined, end: number): boolean {
  return created !== undefined && created <= end && end - created < ADMIN_USAGE_TIER_DAYS;
}

// A person's tier (see AdminUsageTier) on day number `end`, from their active days in the
// ADMIN_USAGE_TIER_DAYS days ending then and the day their account was created (`created`).
function tierOn(active: { first: number; bits: ArrayBuffer } | undefined, end: number,
                created?: number): AdminUsageTier {
  let n = active ? daysIn(active.first, active.bits, end - ADMIN_USAGE_TIER_DAYS + 1, end) : 0;
  return n === 0 ? "inactive" : isNew(created, end) ? "new" : n >= 16 ? "frequent"
    : n >= 4 ? "weekly" : "occasional";
}

// Whether a person in `tier` is engaged (see AdminUsageOverview.people.engaged).
function isEngaged(tier: AdminUsageTier): boolean {
  return tier === "frequent" || tier === "weekly";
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
  { daily: "user_purpose_daily", monthly: "user_purpose_monthly", keys: ["user", "purpose"],
    sums: [["spend", "spend"]] },
  { daily: "user_ws_daily", monthly: "user_ws_monthly", keys: ["user", "ws"],
    sums: [["spend", "spend"]] },
  { daily: "user_vendor_daily", monthly: "user_vendor_monthly", keys: ["user", "vendor"],
    sums: [["calls", "calls"], ["actions", "actions"]] },
  { daily: "gadget_calls_daily", monthly: "gadget_calls_monthly",
    keys: ["gadget", "vendor", "source"], sums: [["calls", "calls"], ["actions", "actions"]] },
];

// day_totals' column for spend on each purpose, and for connection calls from each source.
const SPEND_COLUMNS = ADMIN_USAGE_PURPOSES.map(purpose => `spend_${purpose}`);
const CALL_COLUMNS = ADMIN_USAGE_CONNECTION_SOURCES.map(source => `calls_${source}`);

const MODEL_COLUMNS = `calls INTEGER NOT NULL, input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL, cache_read_tokens INTEGER NOT NULL,
  cache_write_tokens INTEGER NOT NULL, cost REAL NOT NULL, confirmed_cost REAL NOT NULL`;

// The tables' version, kept in usage_meta as `schema`. A store at an earlier one is brought up to
// date by MIGRATIONS, MIGRATIONS[n - 1] taking version n to n + 1, when it is next opened; a
// change to a table adds one and creates the table anew in #create() as it now is.
// A store at a later version, which a newer build wrote, is refused, never written.
const SCHEMA_VERSION = 8;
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
  // 3: a person's "active" days are every day they did something (see #did()), their
  // sessions alone now "sessions"; gadgets say who can reach them. Spend by purpose and workspace
  // and calls by vendor, per person, start empty.
  sql => {
    sql.exec("UPDATE person_days SET kind = 'sessions' WHERE kind = 'active'");
    let people = new Map<number, { first: number; bits: ArrayBuffer }[]>();
    for (let row of sql.exec<{ user: number; first: number; bits: ArrayBuffer }>(
        `SELECT user, first, bits FROM person_days
         WHERE kind IN ('sessions', 'chats', 'builds', 'gadgets')`)) {
      people.set(row.user, [...people.get(row.user) ?? [], row]);
    }
    let perDay = new Map<number, number>();
    for (let [user, rows] of people) {
      let union = unionOf(rows);
      sql.exec(`INSERT INTO person_days (user, kind, first, last, bits)
        VALUES (?, 'active', ?, ?, ?)`, user, union.first, union.last, union.bits.buffer);
      for (let day of daysOf(union.first, union.bits)) perDay.set(day, (perDay.get(day) ?? 0) + 1);
    }
    sql.exec("UPDATE day_totals SET active = 0");
    for (let [day, active] of perDay) {
      sql.exec(`INSERT INTO day_totals (day, active, chatters, gadget_users, spend)
        VALUES (?, ?, 0, 0, 0) ON CONFLICT DO UPDATE SET active = excluded.active`,
        usageDay(EPOCH_MS + day * DAY_MS), active);
    }
    sql.exec("ALTER TABLE gadget_refs ADD COLUMN sharing TEXT");
    sql.exec("ALTER TABLE gadget_refs ADD COLUMN collaborators INTEGER NOT NULL DEFAULT 0");
  },
  // 4: connection calls by source are kept by day; usage is no longer written to Analytics
  // Engine, so no points wait to be.
  sql => {
    for (let column of CALL_COLUMNS) {
      sql.exec(`ALTER TABLE day_totals ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
    }
    sql.exec(`INSERT INTO day_totals (day, active, chatters, gadget_users, spend,
        ${CALL_COLUMNS.join(", ")})
      SELECT day, 0, 0, 0, 0, ${ADMIN_USAGE_CONNECTION_SOURCES.map(source =>
        `sum(calls * (source = '${source}'))`).join(", ")} FROM connection_daily GROUP BY day
      ON CONFLICT DO UPDATE SET ${CALL_COLUMNS.map(column => `${column} = excluded.${column}`)
        .join(", ")}`);
    sql.exec("DROP TABLE IF EXISTS queued_points");
  },
  // 5: automation runs are kept by day, counted from the daily rows of gadgets' runs (which a
  // store from before version 2 has yet to make).
  sql => {
    sql.exec("ALTER TABLE day_totals ADD COLUMN runs INTEGER NOT NULL DEFAULT 0");
    if (sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'gadget_stats_daily'").toArray()
        .length === 0) {
      return;
    }
    sql.exec(`INSERT INTO day_totals (day, active, chatters, gadget_users, spend, runs)
      SELECT day, 0, 0, 0, 0, sum(runs) FROM gadget_stats_daily GROUP BY day HAVING sum(runs) > 0
      ON CONFLICT DO UPDATE SET runs = excluded.runs`);
  },
  // 6: gadgets made are counted from those that exist (gadget_refs.created), and gadgets opened
  // among those alone, so what was kept of either goes.
  sql => {
    sql.exec("DROP TABLE IF EXISTS gadget_daily");
    sql.exec("DROP TABLE IF EXISTS window_memo");
  },
  // 7: a gadget's maker is kept, from today; and so, from today, are its own calls (gadget_calls,
  // made anew): a store made from now on keeps both from its start.
  sql => {
    sql.exec("ALTER TABLE gadget_refs ADD COLUMN maker INTEGER");
    for (let key of ["makers_since", "gadget_calls_since"]) {
      sql.exec("INSERT OR REPLACE INTO usage_meta (key, value) VALUES (?, ?)", key,
          usageDay(Date.now()));
    }
  },
  // 8: a workspace's batches are numbered, so that one sent again is applied once.
  sql => {
    sql.exec("ALTER TABLE workspace_refs ADD COLUMN sequence INTEGER");
    sql.exec("ALTER TABLE workspace_refs ADD COLUMN applied TEXT");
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
    } else if (Number(schema) > SCHEMA_VERSION) {
      throw new Error(`Usage tables at version ${schema} are newer than this build's ` +
          `${SCHEMA_VERSION}, so they are left alone.`);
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
    // what the workspace last said (UsageBatch.about); `live` is 0 for a gadget it no longer has,
    // and `maker` (a user ref) who made it, where recorded (UsageBatch.gadgetsCreated). A
    // workspace's batches (UsageBatch.sequence) up to `sequence` are applied, and those above it
    // that `applied` lists (JSON), if any (see #applies()).
    sql.exec(`CREATE TABLE IF NOT EXISTS workspace_refs (ref INTEGER PRIMARY KEY,
      workspace TEXT NOT NULL UNIQUE, title TEXT, owner INTEGER, sequence INTEGER,
      applied TEXT) STRICT`);
    sql.exec(`CREATE TABLE IF NOT EXISTS gadget_refs (ref INTEGER PRIMARY KEY,
      ws INTEGER NOT NULL, gadget TEXT NOT NULL, title TEXT, output TEXT, created TEXT,
      live INTEGER NOT NULL DEFAULT 1, sharing TEXT, collaborators INTEGER NOT NULL DEFAULT 0,
      maker INTEGER, UNIQUE (ws, gadget)) STRICT`);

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
    // What was charged to each person by purpose and by workspace, and the calls made for them by
    // vendor (`actions` of them actions): their own usage (AdminUsagePersonDetail).
    both("user_purpose", "user INTEGER NOT NULL, purpose TEXT NOT NULL, spend REAL NOT NULL",
        "user, $, purpose");
    both("user_ws", "user INTEGER NOT NULL, ws INTEGER NOT NULL, spend REAL NOT NULL",
        "user, $, ws");
    both("user_vendor", "user INTEGER NOT NULL, vendor TEXT NOT NULL, calls INTEGER NOT NULL, " +
        "actions INTEGER NOT NULL", "user, $, vendor");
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
    // The calls a gadget's own code or UI ("gadget") or hooks ("automation") made, by vendor and
    // source, `actions` of them actions.
    both("gadget_calls", "gadget INTEGER NOT NULL, vendor TEXT NOT NULL, source TEXT NOT NULL, " +
        "calls INTEGER NOT NULL, actions INTEGER NOT NULL", "gadget, $, vendor, source");
    // The last day (a day number, see dayNumber()) a gadget's own calls reached a vendor.
    table(`gadget_services (gadget INTEGER NOT NULL, vendor TEXT NOT NULL, last INTEGER NOT NULL,
      PRIMARY KEY (gadget, vendor))`);
    // Bitmaps of days (see withDay()), kept for good, each with the `last` day it holds so that a
    // window's pass skips what went quiet before it. A person's `kind` is "sessions" (a session),
    // "chats" (an agent turn started), "builds" (see UsageBatch.built), "gadgets" (a gadget
    // opened) or "active" (any of those, see #did()); a gadget's is "used" (by anyone) or
    // "others" (by someone not its workspace's owner).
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
    index("gadget_refs_unlisted ON gadget_refs (ref) WHERE live = 0 OR title IS NULL");
    bitmap("user_workspace_days", "user INTEGER NOT NULL, ws INTEGER NOT NULL");
    bitmap("connection_people_days", "vendor TEXT NOT NULL, user INTEGER NOT NULL");
    bitmap("connection_workspace_days", "vendor TEXT NOT NULL, ws INTEGER NOT NULL");

    // Kept by day for good: a few rows a day.
    table(`day_totals (day TEXT PRIMARY KEY, active INTEGER NOT NULL, chatters INTEGER NOT NULL,
      gadget_users INTEGER NOT NULL, spend REAL NOT NULL, builders INTEGER NOT NULL DEFAULT 0,
      ${SPEND_COLUMNS.map(name => `${name} REAL NOT NULL DEFAULT 0`).join(", ")},
      ${CALL_COLUMNS.map(name => `${name} INTEGER NOT NULL DEFAULT 0`).join(", ")},
      runs INTEGER NOT NULL DEFAULT 0)`);
    // `actions` is how many of `calls` were actions.
    table(`connection_vendor_daily (day TEXT NOT NULL, vendor TEXT NOT NULL,
      calls INTEGER NOT NULL, actions INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, vendor))`);
    table("workspace_gadgets (ws INTEGER PRIMARY KEY, count INTEGER NOT NULL)");
    // Figures over past days, by what they are (see #before()), each with the last day it counts.
    table("window_memo (key TEXT PRIMARY KEY, through INTEGER NOT NULL, value TEXT NOT NULL)");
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
    this.sql.exec("DELETE FROM window_memo WHERE through >= ?", dayNumber(day));
    let since = this.trackingSince();
    if (since === undefined || day < since) this.#setMeta("tracking_since", day);
  }

  /** The first day anything was recorded, as YYYY-MM-DD, if anything was. */
  trackingSince(): string | undefined {
    return this.#meta("tracking_since");
  }

  // The gadgets that exist made in `window` (AdminUsageOverview.gadgets.created), by maker (a
  // user ref, or null where not recorded).
  #madeBy(window: UsageWindow): Map<number | null, number> {
    return new Map(this.sql.exec<{ maker: number | null; n: number }>(
      `SELECT maker, count(*) AS n FROM gadget_refs WHERE live = 1 AND title IS NOT NULL
         AND created BETWEEN ? AND ? GROUP BY maker`, window.from, window.to)
        .toArray().map(row => [row.maker, row.n]));
  }

  // AdminUsageGadgetPage.makersSince and gadgetCallsSince, where known.
  #gadgetSince(): { makersSince?: string; gadgetCallsSince?: string } {
    let [makers, calls] = [this.#since("makers_since"), this.#since("gadget_calls_since")];
    return {
      ...makers !== undefined && { makersSince: makers },
      ...calls !== undefined && { gadgetCallsSince: calls },
    };
  }

  // The first day `key`'s records were kept: the day a store from before them learnt to keep
  // them, or, for one that kept them from its start, the first day usage was recorded.
  #since(key: "makers_since" | "gadget_calls_since"): string | undefined {
    let since = this.#meta(key);
    let tracking = this.trackingSince();
    return since !== undefined && (tracking === undefined || since > tracking) ? since : tracking;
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

  // Mark `day` in `user`'s bitmap of `kind` and in their "active" one, which holds every day they
  // began a session, started an agent turn, opened a gadget or built: one meaning of an active day
  // for every figure. Returns whether the day was new to `kind`.
  #did(user: number, kind: "sessions" | "chats" | "builds" | "gadgets", day: string): boolean {
    let added = this.#mark("person_days", { user, kind }, day);
    if (this.#mark("person_days", { user, kind: "active" }, day)) {
      this.#addToUserDay(day, user, { active: 1 });
      this.#addToDay(day, { active: 1 });
    }
    return added;
  }

  // Count `user` as having built on `day`.
  #built(day: string, user: number): void {
    if (this.#did(user, "builds", day)) this.#addToDay(day, { builders: 1 });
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
    this.#did(this.#user(userId), "sessions", day);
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
   * Synchronous, so that a caller can apply a batch whole or not at all. A numbered batch applied
   * already is ignored, in the same transaction (see #applies()).
   */
  record(batch: UsageBatch, known: Map<string, BlueprintRefInfo> = new Map()): void {
    let ws = this.#ref("workspace_refs", batch.workspaceId);
    if (batch.sequence !== undefined && !this.#applies(ws, batch.sequence)) return;
    this.#setMeta("data_through", String(Date.now()));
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
          this.#did(person, "chats", row.day)) {
        this.#addToDay(row.day, { chatters: 1 });
      }
      if (row.cost !== 0) {
        this.#addToDay(row.day, { spend: row.cost, [`spend_${row.purpose}`]: row.cost });
        this.sql.exec(
          `INSERT INTO user_purpose_daily (user, day, purpose, spend) VALUES (?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET spend = spend + excluded.spend`,
          person, row.day, row.purpose, row.cost);
        this.sql.exec(
          `INSERT INTO user_ws_daily (user, day, ws, spend) VALUES (?, ?, ?, ?)
           ON CONFLICT DO UPDATE SET spend = spend + excluded.spend`, person, row.day, ws, row.cost);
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
      if (gadgets.gadgetId !== undefined) {
        this.sql.exec("UPDATE gadget_refs SET maker = ? WHERE ref = ?", user(gadgets.userId),
            this.#gadget(ws, gadgets.gadgetId));
      }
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
      if (this.#mark("gadget_use_days", { user: person, gadget }, open.day)) {
        this.#addToUserDay(open.day, person, { gadget_opens: 1 });
        this.#addGadgetDay(open.day, gadget, { opens: 1 });
      }
      this.#mark("gadget_days", { gadget, kind: "used" }, open.day);
      if (open.other) this.#mark("gadget_days", { gadget, kind: "others" }, open.day);
      if (this.#did(person, "gadgets", open.day)) {
        this.#addToDay(open.day, { gadget_users: 1 });
      }
      this.#track(open.day);
    }
    for (let call of batch.connectionCalls ?? []) {
      let vendor = clampText(call.vendor, MAX_NAME_LENGTH);
      let actions = call.kind === "action" ? call.calls : 0;
      this.sql.exec(
        `INSERT INTO connection_daily (day, vendor, source, resource, action, calls)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET calls = calls + excluded.calls`,
        call.day, vendor, call.source, clampText(call.resource ?? "", MAX_NAME_LENGTH),
        clampText(call.action ?? "", MAX_NAME_LENGTH), call.calls);
      this.#addToDay(call.day, { [`calls_${call.source}`]: call.calls });
      this.sql.exec(
        `INSERT INTO connection_vendor_daily (day, vendor, calls, actions) VALUES (?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET calls = calls + excluded.calls,
           actions = actions + excluded.actions`,
        call.day, vendor, call.calls, actions);
      this.sql.exec(
        `INSERT INTO user_vendor_daily (user, day, vendor, calls, actions) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET calls = calls + excluded.calls,
           actions = actions + excluded.actions`,
        user(call.userId), call.day, vendor, call.calls, actions);
      this.#mark("connection_people_days", { vendor, user: user(call.userId) }, call.day);
      this.#mark("connection_workspace_days", { vendor, ws }, call.day);
      if (call.gadgetId !== undefined) {
        let gadget = this.#gadget(ws, call.gadgetId);
        this.sql.exec(
          `INSERT INTO gadget_services (gadget, vendor, last) VALUES (?, ?, ?)
           ON CONFLICT DO UPDATE SET last = max(last, excluded.last)`,
          gadget, vendor, dayNumber(call.day));
        this.sql.exec(
          `INSERT INTO gadget_calls_daily (gadget, day, vendor, source, calls, actions)
           VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET calls = calls + excluded.calls,
             actions = actions + excluded.actions`,
          gadget, call.day, vendor, call.source, call.calls, actions);
      }
      this.#track(call.day);
    }
    for (let run of batch.gadgetRuns ?? []) {
      this.#addGadgetDay(run.day, this.#gadget(ws, run.gadgetId), { runs: run.runs });
      this.#addToDay(run.day, { runs: run.runs });
      this.#track(run.day);
    }
    if (batch.about) {
      let { title, owner, gadgets } = batch.about;
      let counted = this.#countedOf(ws);
      this.sql.exec("UPDATE workspace_refs SET title = ?, owner = ? WHERE ref = ?",
          clampText(title, MAX_DIRECTORY_TEXT_LENGTH), owner === undefined ? null : user(owner),
          ws);
      this.sql.exec("UPDATE gadget_refs SET live = 0 WHERE ws = ?", ws);
      for (let gadget of gadgets) {
        this.sql.exec(
          `UPDATE gadget_refs SET title = ?, output = ?, created = ?, live = 1, sharing = ?,
             collaborators = ? WHERE ref = ?`,
          clampText(gadget.title, MAX_DIRECTORY_TEXT_LENGTH),
          gadget.output === undefined ? null : clampText(gadget.output, MAX_NAME_LENGTH),
          gadget.created, gadget.sharing ?? null, gadget.collaborators ?? 0,
          this.#gadget(ws, gadget.gadgetId));
      }
      this.sql.exec(
        `INSERT INTO workspace_gadgets (ws, count) VALUES (?, ?)
         ON CONFLICT DO UPDATE SET count = excluded.count`, ws, gadgets.length);
      // What the windows before counted (#before()) stands unless this workspace's part in it
      // did. That part, its owner and which of its gadgets are listed, reaches into every past
      // day its gadgets were opened, so it is all of the kept figures that go.
      if (this.#countedOf(ws) !== counted) this.sql.exec("DELETE FROM window_memo");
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

  // What of workspace `ws` the windows before count (see #before()): its owner, among those whose
  // gadgets reached others, and its gadgets that are listed, whose opens count.
  #countedOf(ws: number): string {
    let { owner } = this.sql.exec<{ owner: number | null }>(
      "SELECT owner FROM workspace_refs WHERE ref = ?", ws).one();
    let listed = this.sql.exec<{ ref: number }>(
      "SELECT ref FROM gadget_refs WHERE ws = ? AND live = 1 AND title IS NOT NULL ORDER BY ref",
      ws).toArray().map(row => row.ref);
    return JSON.stringify([owner, listed]);
  }

  // Whether workspace `ws`'s batch numbered `sequence` is yet to be applied, marking it applied if
  // so: once per workspace and number, whatever brings batches and in whatever order, and however
  // often. Kept as a low-water mark, every number up to which is applied, and the numbers above it
  // applied out of order, which the mark takes in as the numbers below them arrive. In order, as
  // UsageRecorder sends them one at a time, the list stays empty.
  #applies(ws: number, sequence: number): boolean {
    let row = this.sql.exec<{ sequence: number | null; applied: string | null }>(
      "SELECT sequence, applied FROM workspace_refs WHERE ref = ?", ws).one();
    let mark = row.sequence ?? 0;
    let above = new Set<number>(row.applied === null ? [] : JSON.parse(row.applied) as number[]);
    if (sequence <= mark || above.has(sequence)) return false;
    above.add(sequence);
    while (above.delete(mark + 1)) mark++;
    this.sql.exec("UPDATE workspace_refs SET sequence = ?, applied = ? WHERE ref = ?", mark,
        above.size ? JSON.stringify([...above]) : null, ws);
    return true;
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
  // `monthly` select the same columns, each ending in a WHERE clause. Takes #bindings(). A folded
  // month counts only when the window plainly holds all of it, which no window and the one
  // before it reach (see DAILY_DAYS), so that none counts part of a month as if it were whole.
  #span(daily: string, monthly: string): string {
    return `(${daily} AND day BETWEEN ?1 AND ?2
      UNION ALL ${monthly} AND month < ?3 AND month || '-01' >= ?1 AND month || '-31' <= ?2)`;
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
   * with what the directory counts and the accounts it lists, whose tiers are counted. */
  overview(days: number, now: number, directory: DirectoryCounts,
           accounts: readonly DirectoryPerson[] = []): AdminUsageOverview {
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

    // Distinct gadgets and workspaces opened over the window, beside the window before.
    let before = this.#before(window);
    let [from, to] = [dayNumber(window.from), dayNumber(window.to)];
    let opened = this.#openedListed(from, to);
    let gadgets = (kind: string) => count(opened.get(kind) ?? 0, before.gadgets[kind] ?? 0);
    let workspacesOpened = count(
      this.#countRows("workspace_days", "'active'", from, to).get("active") ?? 0,
      before.workspaces);
    let people = this.#peopleStats(window, accounts);
    // Blueprint copies in each window, and what those in this one saved (see
    // AdminUsageBlueprint.saved).
    let copies = [[window.from, window.to], [window.previousFrom, window.previousTo]]
        .map(([from, to]) => this.sql.exec<{ made: number | null; saved: number | null }>(
          `SELECT sum(count) AS made, sum(CASE WHEN user_id IS author_id THEN 0
             ELSE count * build_cost END) AS saved FROM blueprint_uses
           JOIN blueprint_refs ON blueprint_refs.ref = blueprint_uses.ref
           JOIN user_refs ON user_refs.ref = blueprint_uses.user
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
    return {
      days, from: window.from, to: window.to,
      ...since !== undefined && { trackingSince: since },
      updatedAt: now,
      ...dataThrough !== undefined && { dataThrough: Number(dataThrough) },
      people: {
        total: directory.users, active: people.active, weeklyActive: people.weeklyActive,
        monthlyActive: people.monthlyActive, builders: people.builders,
        chattedOnly: people.chattedOnly, gadgetsOnly: people.gadgetsOnly,
        signedInOnly: people.signedInOnly, reachBuilders: people.reachBuilders,
        engaged: people.engaged, tiers: people.tiers, neverActive: people.neverActive,
        droppedOff: people.droppedOff, created: people.created,
      },
      workspaces: {
        total: directory.workspaces,
        active: workspacesOpened,
        created: directory.workspacesCreated,
      },
      gadgets: {
        total: this.sql.exec<{ n: number | null }>(
          "SELECT sum(count) AS n FROM workspace_gadgets").one().n ?? 0,
        created: this.#both(`SELECT count(*) AS value FROM gadget_refs
          WHERE live = 1 AND title IS NOT NULL AND created BETWEEN ?1 AND ?2`, window, false),
        createdWithoutMaker: [...this.#madeBy(window)].reduce((sum, [maker, n]) =>
          maker !== null && people.accountRefs.has(maker) ? sum : sum + n, 0),
        used: gadgets("used"),
        usedByOthers: gadgets("others"),
        users: people.gadgetUsers,
        runs: this.#both(
          "SELECT sum(runs) AS value FROM day_totals WHERE day BETWEEN ?1 AND ?2", window, false),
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
      },
      blueprints: {
        instantiations: count(copies[0].made ?? 0, copies[1].made ?? 0),
        saved: dollars(copies[0].saved),
      },
      connections: {
        calls: count(calls[0].calls ?? 0, calls[1].calls ?? 0),
        actionsTaken: count(calls[0].actions ?? 0, calls[1].actions ?? 0),
      },
      byDay: this.#byDay(window, people.weeklyByDay),
    };
  }

  // AdminUsageOverview.people's counts of usage (`total` is the directory's), gadgets.users, and
  // the people active in the 7 days ending on each day of the window, from one pass over the
  // bitmaps of people's days and one over those of the gadgets others opened. Tiers, `engaged`,
  // `neverActive` and `created` are judged for each of the directory's `accounts`.
  #peopleStats(window: UsageWindow, accounts: readonly DirectoryPerson[])
      : Omit<AdminUsageOverview["people"], "total"> & {
        gadgetUsers: AdminUsageCount; weeklyByDay: number[]; accountRefs: Set<number>;
      } {
    let [from, end, previousFrom, previousTo] = [window.from, window.to, window.previousFrom,
      window.previousTo].map(dayNumber);
    let now = this.#adoption(from, end);
    let before = this.#before(window).adoption;
    let pair = (name: keyof Adoption) => count(now[name], before[name]);

    // The rest from the "active" bitmaps of those active since the window before began: who
    // dropped off, the 7 and 30 days ending today, the people active in the 7 days ending on each
    // day of the window, and tiers.
    let active = new Map<number, { first: number; bits: ArrayBuffer }>();
    let weeklyByDay = Array.from({ length: window.days }, () => 0);
    let [weekly, monthly, droppedOff] = [0, 0, 0];
    for (let row of this.sql.exec<{ user: number; first: number; last: number; bits: ArrayBuffer }>(
        `SELECT user, first, last, bits FROM person_days WHERE kind = 'active' AND last >= ?`,
        Math.min(previousFrom, from - 6, previousTo - ADMIN_USAGE_TIER_DAYS + 1, end - 29))) {
      active.set(row.user, row);
      let recent = row.last >= from && anyDay(row.first, row.bits, from, end);
      if (!recent && anyDay(row.first, row.bits, previousFrom, previousTo)) droppedOff++;
      if (row.last >= end - 6 && anyDay(row.first, row.bits, end - 6, end)) weekly++;
      if (row.last >= end - 29 && anyDay(row.first, row.bits, end - 29, end)) monthly++;
      // Each active day counts the person on it and the 6 days after, once each.
      let bytes = new Uint8Array(row.bits);
      let lastOn = -Infinity;
      for (let at = Math.max(from - 6, row.first); at <= Math.min(end, row.last + 6); at++) {
        let i = at - row.first;
        if (i < bytes.length * 8 && bytes[i >> 3] & (1 << (i & 7))) lastOn = at;
        if (at >= from && at - lastOn <= 6) weeklyByDay[at - from]++;
      }
    }
    let tiers = Object.fromEntries(ADMIN_USAGE_TIERS.map(tier => [tier, 0])) as
        Record<AdminUsageTier, number>;
    let [engaged, created] = [[0, 0], [0, 0]];
    let neverActive = 0;
    let everActive = new Set(this.sql.exec<{ user: number }>(
      "SELECT user FROM person_days WHERE kind = 'active'").toArray().map(row => row.user));
    let refs = this.#userRefs(accounts.map(account => account.id));
    for (let account of accounts) {
      let ref = refs.get(account.id);
      let days = ref === undefined ? undefined : active.get(ref);
      let made = account.created === undefined ? undefined : dayOf(account.created);
      let tier = tierOn(days, end, made);
      tiers[tier]++;
      if (isEngaged(tier)) engaged[0]++;
      if (isEngaged(tierOn(days, previousTo, made))) engaged[1]++;
      if (isNew(made, end)) created[0]++;
      if (isNew(made, previousTo)) created[1]++;
      if (ref === undefined || !everActive.has(ref)) neverActive++;
    }
    return {
      active: pair("active"),
      weeklyActive: weekly,
      monthlyActive: monthly,
      builders: pair("builders"),
      chattedOnly: pair("chattedOnly"),
      gadgetsOnly: pair("gadgetsOnly"),
      signedInOnly: pair("signedInOnly"),
      reachBuilders: pair("reach"),
      engaged: count(engaged[0], engaged[1]),
      tiers,
      neverActive,
      droppedOff,
      created: count(created[0], created[1]),
      gadgetUsers: pair("gadgetUsers"),
      weeklyByDay,
      accountRefs: new Set(refs.values()),
    };
  }

  // Who did what from `from` to `to` (day numbers), counted in SQL over the bitmaps of people's
  // days and of the gadgets others opened: each active person falls in the first of builders,
  // chattedOnly, gadgetsOnly and signedInOnly they fit.
  #adoption(from: number, to: number): Adoption {
    let people = this.sql.exec<Record<Exclude<keyof Adoption, "reach">, number | null>>(
      `SELECT sum(a) AS active, sum(b) AS builders, sum(a AND NOT b AND c) AS chattedOnly,
         sum(a AND NOT b AND NOT c AND g) AS gadgetsOnly,
         sum(a AND NOT b AND NOT c AND NOT g) AS signedInOnly, sum(g) AS gadgetUsers
       FROM (SELECT max(kind = 'active') AS a, max(kind = 'builds') AS b,
           max(kind = 'chats') AS c, max(kind = 'gadgets') AS g
         FROM person_days WHERE kind IN ('active', 'chats', 'builds', 'gadgets')
           AND last >= ?1 AND first <= ?2 AND ${anyDaySql("?1", "?2")} GROUP BY user)`,
      from, to).one();
    let reach = this.sql.exec<{ n: number }>(
      `SELECT count(DISTINCT owner) AS n FROM gadget_days
       JOIN gadget_refs ON gadget_refs.ref = gadget_days.gadget
       JOIN workspace_refs ON workspace_refs.ref = gadget_refs.ws
       WHERE kind = 'others' AND owner IS NOT NULL AND last >= ?1 AND first <= ?2
         AND ${anyDaySql("?1", "?2")}`, from, to).one().n;
    return {
      active: people.active ?? 0, builders: people.builders ?? 0,
      chattedOnly: people.chattedOnly ?? 0, gadgetsOnly: people.gadgetsOnly ?? 0,
      signedInOnly: people.signedInOnly ?? 0, gadgetUsers: people.gadgetUsers ?? 0, reach,
    };
  }

  /** Work out for `now`'s day what the window before counted (see #before()), for each window
   * length an overview was read for, so that the day's first overview need not. */
  prepareDay(now: number): void {
    for (let { key } of this.sql.exec<{ key: string }>("SELECT key FROM window_memo").toArray()) {
      let days = Number(key.slice("before:".length));
      if (Number.isInteger(days) && days > 0) this.#before(usageWindow(days, now));
    }
  }

  // What the window before `window` counted of people (#adoption()), gadgets opened (by kind) and
  // workspaces opened: past days only, which the store keeps (window_memo) until usage arrives for
  // one of them (see #track()) or a workspace's part in them changes, so that only the first
  // overview of a day for each length reads them.
  #before(window: UsageWindow): Before {
    let [from, to] = [dayNumber(window.previousFrom), dayNumber(window.previousTo)];
    let key = `before:${window.days}`;
    let kept = this.sql.exec<{ value: string }>(
      "SELECT value FROM window_memo WHERE key = ? AND through = ?", key, to).toArray()[0];
    if (kept) return JSON.parse(kept.value) as Before;
    let value: Before = {
      adoption: this.#adoption(from, to),
      gadgets: Object.fromEntries(this.#openedListed(from, to)),
      workspaces: this.#countRows("workspace_days", "'active'", from, to).get("active") ?? 0,
    };
    this.sql.exec(`INSERT INTO window_memo (key, through, value) VALUES (?, ?, ?)
      ON CONFLICT DO UPDATE SET through = excluded.through, value = excluded.value`,
      key, to, JSON.stringify(value));
    return value;
  }

  // The gadgets getUsageGadgets() lists opened from `from` to `to` (day numbers), by kind of
  // gadget_days: all those opened, less the few it does not list.
  #openedListed(from: number, to: number): Map<string | number, number> {
    let opened = this.#countRows("gadget_days", "kind", from, to);
    for (let [kind, n] of this.#countRows("gadget_days", "kind", from, to, UNLISTED_GADGET)) {
      opened.set(kind, opened.get(kind)! - n);
    }
    return opened;
  }

  // The refs standing for those of `userIds` the store has seen: for a long list, from one read of
  // them all.
  #userRefs(userIds: readonly string[]): Map<string, number> {
    let refs = new Map<string, number>();
    if (userIds.length > 90) {
      let wanted = new Set(userIds);
      for (let row of this.sql.exec<{ ref: number; user_id: string }>(
          "SELECT ref, user_id FROM user_refs")) {
        if (wanted.has(row.user_id)) refs.set(row.user_id, row.ref);
      }
      return refs;
    }
    for (let i = 0; i < userIds.length; i += 90) {
      let chunk = userIds.slice(i, i + 90);
      for (let row of this.sql.exec<{ ref: number; user_id: string }>(
          `SELECT ref, user_id FROM user_refs WHERE user_id IN (${chunk.map(() => "?").join(", ")})`,
          ...chunk)) {
        refs.set(row.user_id, row.ref);
      }
    }
    return refs;
  }

  // One entry per day of the window, from the totals kept by day.
  #byDay(window: UsageWindow, weeklyActive: number[]): AdminUsageOverview["byDay"] {
    type Day = Record<string, number> & {
      active: number; builders: number; chatters: number; gadgetUsers: number; spend: number;
    };
    let rows = new Map<string, Day>();
    for (let row of this.sql.exec<Day & { day: string }>(
        `SELECT day, active, builders, chatters, gadget_users AS gadgetUsers, spend,
           ${[...SPEND_COLUMNS, ...CALL_COLUMNS].join(", ")} FROM day_totals
         WHERE day BETWEEN ? AND ?`,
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
        day, active: row?.active ?? 0, weeklyActive: weeklyActive[i], builders: row?.builders ?? 0,
        chatters: row?.chatters ?? 0, gadgetUsers: row?.gadgetUsers ?? 0,
        spend: dollars(row?.spend ?? 0),
        spendBySource: ADMIN_USAGE_PURPOSES.map(purpose => ({
          purpose, cost: dollars(row?.[`spend_${purpose}`] ?? 0),
        })),
        connectionCalls: calls.get(day) ?? 0,
        connectionCallsBySource: ADMIN_USAGE_CONNECTION_SOURCES.map(source => ({
          source, calls: row?.[`calls_${source}`] ?? 0,
        })),
      };
    });
  }

  /**
   * One page of AdminUsagePeoplePage over `directory`, the people the directory lists for the
   * query, filtered as AdminUsagePeopleQuery says (`model` and `source` not both): those active in
   * the window first, each part ordered by `sort`, ties as that says. Sums the
   * window by person in one pass over its rows; a page's top models, workspaces and gadgets used
   * are read for its people alone, unless the page is sorted by one of them. `offset` and `limit`
   * are validated by the caller.
   */
  people(options: {
    days: number; sort: AdminUsagePeopleSort; direction: AdminUsageSortDirection; offset: number;
    limit: number; tier?: AdminUsageTier; droppedOff?: boolean; engaged?: boolean;
    model?: string; source?: AdminUsagePurpose;
  }, now: number, directory: readonly DirectoryPerson[],
         isAdmin: (id: string) => boolean = () => false): AdminUsagePeoplePage {
    let window = usageWindow(options.days, now);
    let bindings = this.#bindings(window.from, window.to);
    let [from, to] = [dayNumber(window.from), dayNumber(window.to)];
    type Totals = { turns: number; spend: number };
    let totals = new Map<number, Totals>();
    for (let row of this.sql.exec<Totals & { user: number }>(
        `SELECT user, sum(turns) AS turns, sum(spend) AS spend FROM ${this.#span(
           "SELECT user, turns, spend FROM user_daily WHERE 1",
           "SELECT user, turns, spend FROM user_monthly WHERE 1")}
         GROUP BY user`, ...bindings)) {
      totals.set(row.user, row);
    }
    let made = this.#madeBy(window);
    // With a model or source filter, the spend on it by person, those charged nothing left out.
    let on: Map<number, number> | undefined;
    if (options.model !== undefined || options.source !== undefined) {
      let [table, column] = options.model !== undefined ? ["user_model", "model"]
        : ["user_purpose", "purpose"];
      on = new Map(this.sql.exec<{ user: number; spend: number }>(
        `SELECT user, sum(spend) AS spend FROM ${this.#span(
          `SELECT user, spend FROM ${table}_daily WHERE ${column} = ?4`,
          `SELECT user, spend FROM ${table}_monthly WHERE ${column} = ?4`)}
         GROUP BY user HAVING sum(spend) > 0`,
        ...bindings, options.model ?? options.source!).toArray().map(row => [row.user, row.spend]));
    }
    // Everyone's active days (see #did()), the one bitmap activeDays, lastActive and tier read.
    let activity = new Map<number, { first: number; last: number; bits: ArrayBuffer }>();
    for (let row of this.sql.exec<{ user: number; first: number; last: number; bits: ArrayBuffer }>(
        "SELECT user, first, last, bits FROM person_days WHERE kind = 'active'")) {
      activity.set(row.user, row);
    }
    let refs = this.#userRefs(directory.map(person => person.id));
    // A count of distinct things per person over the window, from a bitmap table keyed by person
    // first: for everyone, or for one.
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
    type Row = DirectoryPerson & Totals & Partial<Record<Counted, number>> & {
      ref?: number; gadgetsBuilt: number; activeDays: number; lastActive?: string;
      tier: AdminUsageTier;
      active: boolean; blueprintCopies: number; spendOn?: number;
    };
    let [previousFrom, previousTo] = [dayNumber(window.previousFrom), dayNumber(window.previousTo)];
    let rows: Row[] = directory.flatMap(person => {
      let ref = refs.get(person.id);
      let days = ref === undefined ? undefined : activity.get(ref);
      let activeDays = days ? daysIn(days.first, days.bits, from, to) : 0;
      let tier = tierOn(days, to, person.created === undefined ? undefined
        : dayOf(person.created));
      if (options.tier !== undefined && tier !== options.tier) return [];
      if (options.engaged !== undefined && isEngaged(tier) !== options.engaged) return [];
      let spendOn = on && (ref === undefined ? undefined : on.get(ref));
      if (on && spendOn === undefined) return [];
      if (options.droppedOff !== undefined && options.droppedOff !==
          (activeDays === 0 && days !== undefined &&
            anyDay(days.first, days.bits, previousFrom, previousTo))) {
        return [];
      }
      return [{
        ...person, ref, turns: 0, spend: 0,
        ...ref !== undefined && totals.get(ref),
        gadgetsBuilt: ref === undefined ? 0 : made.get(ref) ?? 0,
        activeDays, active: activeDays > 0,
        ...days && { lastActive: usageDay(EPOCH_MS + days.last * DAY_MS) },
        tier,
        blueprintCopies: copies.get(person.id) ?? 0,
        ...spendOn !== undefined && { spendOn },
      }];
    });
    let sort = options.sort;
    if (sort === "workspaces" || sort === "gadgetsUsed" || sort === "peopleReached") {
      let all = counts[sort].all();
      for (let row of rows) row[sort] = row.ref === undefined ? 0 : all.get(row.ref) ?? 0;
    }
    let byId = (a: Row, b: Row) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    let most = (field: "activeDays" | "turns" | "spend" | "gadgetsBuilt" | "blueprintCopies" |
        Counted) => (a: Row, b: Row) => (b[field] ?? 0) - (a[field] ?? 0);
    let latest = (a: Row, b: Row) => (b.lastActive ?? "") < (a.lastActive ?? "") ? -1
      : (b.lastActive ?? "") > (a.lastActive ?? "") ? 1 : 0;
    let byName = (a: Row, b: Row) => {
      let [x, y] = [a.name.toLowerCase(), b.name.toLowerCase()];
      return x < y ? -1 : x > y ? 1 : 0;
    };
    let order = {
      spend: on ? (a: Row, b: Row) => (b.spendOn ?? 0) - (a.spendOn ?? 0) : most("spend"),
      activeDays: most("activeDays"),
      lastActive: latest,
      name: byName,
      turns: most("turns"),
      workspaces: most("workspaces"),
      gadgetsBuilt: most("gadgetsBuilt"),
      gadgetsUsed: most("gadgetsUsed"),
      peopleReached: most("peopleReached"),
      blueprintCopies: most("blueprintCopies"),
    }[sort];
    // Each order above is its sort's default direction.
    let sign = options.direction === (sort === "name" ? "asc" : "desc") ? 1 : -1;
    // A person with no day to order by comes last either way.
    let none = (row: Row) => Number(sort === "lastActive" && row.lastActive === undefined);
    // Ties by active days, spend and the last day active, most first, then by name and id.
    let ties = (a: Row, b: Row) => most("activeDays")(a, b) || most("spend")(a, b) ||
      latest(a, b) || byName(a, b) || byId(a, b);
    let page = rows.toSorted((a, b) => Number(b.active) - Number(a.active) ||
        none(a) - none(b) || sign * order(a, b) || ties(a, b))
        .slice(options.offset, options.offset + options.limit);

    let people = page.map((row): AdminUsagePerson => {
      let ref = row.ref;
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
        isAdmin: isAdmin(row.id),
        ...row.lastActive !== undefined && { lastActive: row.lastActive },
        activeDays: row.activeDays,
        tier: row.tier,
        workspaces: of("workspaces"),
        turns: row.turns,
        spend: dollars(row.spend),
        ...topModel !== undefined && { topModel },
        ...row.spendOn !== undefined && { spendOn: dollars(row.spendOn) },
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

  /** AdminUsagePersonDetail for `person` over the last `days` UTC days up to `now`'s (validated by
   * the caller), vendors named by the caller and workspaces' owners by `names`. */
  person(person: DirectoryPerson, days: number, now: number, isAdmin: boolean,
         names: ReadonlyMap<string, string> = new Map()): AdminUsagePersonDetail {
    let window = usageWindow(days, now);
    let row = this.people({ days, sort: "name", direction: "asc", offset: 0, limit: 1 }, now,
        [person], () => isAdmin).people[0];
    let ref = this.#userRefs([person.id]).get(person.id);
    let none: AdminUsagePersonDetail = {
      person: row, days, from: window.from, to: window.to,
      byDay: Array.from({ length: days }, (_, i) => ({
        day: usageDay(window.fromMs + i * DAY_MS), active: false, spend: 0,
      })),
      spendBySource: ADMIN_USAGE_PURPOSES.map(purpose => ({ purpose, cost: 0 })),
      spendByModel: [], connections: [], workspaces: [],
    };
    if (ref === undefined) return none;
    let bindings = [...this.#bindings(window.from, window.to), ref];
    // A column summed over the window from one of the per-person daily/monthly tables.
    let sums = <T>(table: string, columns: string, group: string) => this.sql.exec<T & {
      [key: string]: SqlStorageValue;
    }>(`SELECT ${group}, ${columns.split(", ").map(column => `sum(${column}) AS ${column}`)
        .join(", ")} FROM ${this.#span(
          `SELECT day, ${group}, ${columns} FROM ${table}_daily WHERE user = ?4`,
          `SELECT month || '-15', ${group}, ${columns} FROM ${table}_monthly WHERE user = ?4`)}
        GROUP BY ${group}`, ...bindings).toArray();
    let active = this.sql.exec<{ first: number; bits: ArrayBuffer }>(
      "SELECT first, bits FROM person_days WHERE user = ? AND kind = 'active'", ref).toArray()[0];
    let spendByDay = new Map(this.sql.exec<{ day: string; spend: number }>(
      `SELECT at AS day, sum(spend) AS spend FROM ${this.#span(
        "SELECT day AS at, spend FROM user_daily WHERE user = ?4",
        "SELECT month || '-15', spend FROM user_monthly WHERE user = ?4")} GROUP BY at`,
      ...bindings).toArray().map(day => [day.day, day.spend]));
    let purposes = new Map(sums<{ purpose: AdminUsagePurpose; spend: number }>(
      "user_purpose", "spend", "purpose").map(purpose => [purpose.purpose, purpose.spend]));
    return {
      ...none,
      byDay: none.byDay.map(day => ({
        day: day.day,
        active: active !== undefined && anyDay(active.first, active.bits, dayNumber(day.day),
            dayNumber(day.day)),
        spend: dollars(spendByDay.get(day.day) ?? 0),
      })),
      spendBySource: ADMIN_USAGE_PURPOSES.map(purpose => ({
        purpose, cost: dollars(purposes.get(purpose) ?? 0),
      })),
      spendByModel: sums<{ model: string; spend: number; calls: number }>(
        "user_model", "spend, calls", "model")
          .toSorted((a, b) => b.spend - a.spend || b.calls - a.calls || (a.model < b.model ? -1 : 1))
          .map(model => ({ model: model.model, cost: dollars(model.spend), calls: model.calls })),
      connections: sums<{ vendor: string; calls: number; actions: number }>(
        "user_vendor", "calls, actions", "vendor")
          .toSorted((a, b) => b.calls - a.calls || (a.vendor < b.vendor ? -1 : 1))
          .map(vendor => ({
            vendorId: vendor.vendor, reads: vendor.calls - vendor.actions, actions: vendor.actions,
          })),
      workspaces: sums<{ ws: number; spend: number }>("user_ws", "spend", "ws")
        .filter(ws => ws.spend !== 0)
        .toSorted((a, b) => b.spend - a.spend || a.ws - b.ws)
        .map(ws => {
          let about = this.sql.exec<{ title: string | null; owner: string | null;
              gadgets: number | null }>(
            `SELECT title, user_id AS owner, count AS gadgets FROM workspace_refs
             LEFT JOIN user_refs ON user_refs.ref = workspace_refs.owner
             LEFT JOIN workspace_gadgets ON workspace_gadgets.ws = workspace_refs.ref
             WHERE workspace_refs.ref = ?`, ws.ws).one();
          return {
            title: about.title ?? "",
            ...about.owner !== null &&
              { owner: { id: about.owner, name: names.get(about.owner) ?? about.owner } },
            cost: dollars(ws.spend), gadgets: about.gadgets ?? 0,
          };
        }),
    };
  }

  /** AdminUsageBlueprint for every blueprint used in the window or the one before, most used
   * first (validated by the caller). */
  blueprints(days: number, now: number): AdminUsageBlueprint[] {
    return this.#blueprintRows(usageWindow(days, now));
  }

  // Those rows, or `only`'s alone, used or not.
  #blueprintRows(window: UsageWindow, only?: number): AdminUsageBlueprint[] {
    type UseRow = { ref: number; day: string; user: number; count: number; adapt: number };
    // Each use in either window, with what its workspace spent from its day on.
    let uses = this.sql.exec<UseRow>(
      `SELECT ref, day, user, count, adapt FROM blueprint_uses
       WHERE day BETWEEN ?1 AND ?2 AND (?3 IS NULL OR ref = ?3)`,
      window.previousFrom, window.to, only ?? null).toArray();
    let refs = new Map<number, UseRow[]>(only === undefined ? [] : [[only, []]]);
    for (let use of uses) {
      let list = refs.get(use.ref);
      if (!list) refs.set(use.ref, list = []);
      list.push(use);
    }

    let result: AdminUsageBlueprint[] = [];
    for (let [ref, list] of refs) {
      let info = this.sql.exec<{
        title: string; author_id: string | null; author_name: string | null; bundled: number;
        build_cost: number | null; last_used: string | null; author_ref: number | null;
      }>(
        `SELECT title, author_id, author_name, bundled, build_cost,
           (SELECT max(day) FROM blueprint_uses WHERE ref = ?1) AS last_used,
           (SELECT ref FROM user_refs WHERE user_id = author_id) AS author_ref
         FROM blueprint_refs WHERE ref = ?1`, ref).one();
      let current = list.filter(use => use.day >= window.from);
      let made = current.reduce((sum, use) => sum + use.count, 0);
      let authorCopies = current.reduce(
          (sum, use) => use.user === info.author_ref ? sum + use.count : sum, 0);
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
        ...buildCost !== undefined && { saved: dollars(buildCost * (made - authorCopies)) },
        authorCopies,
        ...info.last_used !== null && { lastUsed: info.last_used },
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
   * and not deleted, matching `query` and `filter` (as AdminUsageGadgetQuery says, `names` naming
   * owners by canonical id), ordered by `sort` in `direction`, ties by ref. Options are validated
   * by the caller. What the sort orders by is read for every gadget, the rest for the page's
   * alone. Vendors are named by the caller.
   */
  gadgets(options: {
    days: number; sort: AdminUsageGadgetSort; direction: AdminUsageSortDirection; query: string;
    offset: number; limit: number; filter?: AdminUsageGadgetFilter; sharing?: AdminUsageSharing;
    ref?: number;
  }, now: number, names: ReadonlyMap<string, string> = new Map()): AdminUsageGadgetPage {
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
      // The last day each was opened, as a day number.
      lastUsed: (refs?: number[]) => new Map(this.sql.exec<{ gadget: number; last: number }>(
        `SELECT gadget, last FROM gadget_days WHERE kind = 'used' AND ${only("gadget", refs)}`)
          .toArray().map(row => [row.gadget, row.last])),
      spend: (workspaces?: number[]) => new Map(this.sql.exec<{ ws: number; spend: number }>(
        `SELECT ws, sum(spend) AS spend FROM ${this.#span(
          `SELECT ws, spend FROM workspace_daily WHERE spend != 0 AND ${only("ws", workspaces)}`,
          `SELECT ws, spend FROM workspace_monthly WHERE ${only("ws", workspaces)}`)}
         GROUP BY ws`, ...bindings).toArray().map(row => [row.ws, dollars(row.spend)])),
    };

    type Listed = {
      ref: number; title: string; output: string | null; created: string | null;
      workspaceTitle: string | null; ws: number; owner?: NamedUser; maker: string | null;
      sharing: AdminUsageSharing | null; collaborators: number;
    };
    // A filter's condition on the gadget (gadget_refs) and its owner (workspace_refs.owner), the
    // window's first day number ?1 and its first and last days ?3 and ?4; "runsNotOpened" is
    // "unused" here, those that ran picked below.
    let opened = (kind: string) => `EXISTS (SELECT 1 FROM gadget_days
      WHERE gadget = gadget_refs.ref AND kind = '${kind}' AND last >= ?1)`;
    let filter = {
      all: "1",
      used: opened("used"),
      unused: `NOT ${opened("used")}`,
      usedByOthers: opened("others"),
      madeInWindow: "gadget_refs.created BETWEEN ?3 AND ?4",
      runsNotOpened: `NOT ${opened("used")}`,
      ownerInactive: `NOT EXISTS (SELECT 1 FROM person_days WHERE user = workspace_refs.owner
        AND kind = 'active' AND last >= ?1)`,
    }[options.filter ?? "all"];
    let query = options.query.toLowerCase();
    let listed: Listed[] = [];
    for (let row of this.sql.exec<Omit<Listed, "owner"> & { owner: string | null }>(
        `SELECT gadget_refs.ref AS ref, gadget_refs.title AS title, output, created,
           workspace_refs.title AS workspaceTitle, ws, owners.user_id AS owner,
           makers.user_id AS maker, sharing, collaborators
         FROM gadget_refs JOIN workspace_refs ON workspace_refs.ref = gadget_refs.ws
         LEFT JOIN user_refs AS owners ON owners.ref = workspace_refs.owner
         LEFT JOIN user_refs AS makers ON makers.ref = gadget_refs.maker
         WHERE live = 1 AND gadget_refs.title IS NOT NULL AND ${filter}
           AND (?2 IS NULL OR gadget_refs.ref = ?2)`, from, options.ref ?? null,
        ...filter.includes("?3") ? [window.from, window.to] : [])) {
      let owner = row.owner === null ? undefined
        : { id: row.owner, name: names.get(row.owner) ?? row.owner };
      if (query === "" || [row.title, row.workspaceTitle, owner?.id, owner?.name]
          .some(text => text?.toLowerCase().includes(query))) {
        listed.push({ ...row, owner });
      }
    }
    // Each count read for every gadget listed, at most once: by ref for a few, else for all.
    let once = <T>(read: () => T) => {
      let value: T | undefined;
      return () => value ??= read();
    };
    let few = listed.length <= 500 ? listed : undefined;
    let [listedRefs, listedWorkspaces] = [few?.map(row => row.ref), few?.map(row => row.ws)];
    let all = {
      stats: once(() => counts.stats(listedRefs)), users: once(() => counts.users(listedRefs)),
      lastUsed: once(() => counts.lastUsed(listedRefs)),
      spend: once(() => counts.spend(listedWorkspaces)),
    };
    if (options.filter === "runsNotOpened") {
      listed = listed.filter(row => (all.stats().get(row.ref)?.runs ?? 0) > 0);
    }
    // How many are reached each way, before `sharing` picks among them.
    let bySharing = Object.fromEntries(ADMIN_USAGE_SHARING.map(way => [way, 0])) as
        Record<AdminUsageSharing, number>;
    for (let row of listed) bySharing[row.sharing ?? "private"]++;
    if (options.sharing !== undefined) {
      listed = listed.filter(row => (row.sharing ?? "private") === options.sharing);
    }

    // What the sort orders by, and the ties (see AdminUsageGadgetQuery.sort), for every gadget
    // listed.
    let field = {
      usersBesidesOwner: (row: Listed) => all.users().get(row.ref)?.others ?? 0,
      users: (row: Listed) => all.users().get(row.ref)?.users ?? 0,
      opens: (row: Listed) => all.stats().get(row.ref)?.opens ?? 0,
      runs: (row: Listed) => all.stats().get(row.ref)?.runs ?? 0,
      lastUsed: (row: Listed) => all.lastUsed().get(row.ref) ?? "",
      created: (row: Listed) => row.created ?? "",
      spend: (row: Listed) => all.spend().get(row.ws) ?? 0,
    };
    let sorts = [options.sort, ...(["usersBesidesOwner", "users", "lastUsed"] as const)
      .filter(sort => sort !== options.sort)];
    // The ties' keys as numbers by position (a day as its number, none as -1), the sort's as is.
    let primary = listed.map(row => field[options.sort](row) as number | string);
    let ties = sorts.slice(1).map(sort => Float64Array.from(listed, row => {
      let key = field[sort](row);
      return key === "" ? -1 : Number(key);
    }));
    let sign = options.direction === "desc" ? 1 : -1;
    let most = (x: number | string, y: number | string) => x < y ? 1 : x > y ? -1 : 0;
    // A gadget with no day to order by ("") comes last either way.
    let page = Array.from(listed.keys()).toSorted((a, b) => {
      let [x, y] = [primary[a]!, primary[b]!];
      let order = Number(x === "") - Number(y === "") || sign * most(x, y);
      for (let i = 0; order === 0 && i < ties.length; i++) order = ties[i]![b]! - ties[i]![a]!;
      return order || listed[a]!.ref - listed[b]!.ref;
    }).slice(options.offset, options.offset + options.limit).map(i => listed[i]!);

    let refs = page.map(row => row.ref);
    let stats = counts.stats(refs);
    let users = counts.users(refs);
    let lastUsed = counts.lastUsed(refs);
    let spend = counts.spend(page.map(row => row.ws));
    let services = new Map<number, { vendorId: string }[]>();
    for (let row of this.sql.exec<{ gadget: number; vendor: string }>(
        `SELECT gadget, vendor FROM gadget_services WHERE last >= ? AND ${only("gadget", refs)}
         ORDER BY vendor`, from)) {
      services.set(row.gadget, [...services.get(row.gadget) ?? [], { vendorId: row.vendor }]);
    }
    let gadgets = page.map((row): AdminUsageGadget => ({
      ref: row.ref,
      title: row.title,
      ...row.output !== null && { output: row.output },
      ...row.workspaceTitle !== null && { workspaceTitle: row.workspaceTitle },
      ...row.owner && { owner: row.owner },
      ...row.maker !== null &&
        { maker: { id: row.maker, name: names.get(row.maker) ?? row.maker } },
      ...row.created !== null && { created: row.created },
      ...lastUsed.has(row.ref) &&
        { lastUsed: usageDay(EPOCH_MS + lastUsed.get(row.ref)! * DAY_MS) },
      opens: stats.get(row.ref)?.opens ?? 0,
      users: users.get(row.ref)?.users ?? 0,
      usersBesidesOwner: users.get(row.ref)?.others ?? 0,
      runs: stats.get(row.ref)?.runs ?? 0,
      workspaceSpend: spend.get(row.ws) ?? 0,
      services: services.get(row.ref) ?? [],
      sharing: row.sharing ?? "private",
      collaborators: row.collaborators,
    }));
    let next = options.offset + gadgets.length;
    let since = this.#gadgetSince();
    return next < listed.length && gadgets.length > 0
      ? { gadgets, total: listed.length, bySharing, ...since, next }
      : { gadgets, total: listed.length, bySharing, ...since };
  }

  /** AdminUsageConnection, less the vendor's name, for every vendor called in the window or the
   * one before, most called first (validated by the caller). */
  connections(days: number, now: number): Omit<AdminUsageConnection, "name">[] {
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
    for (let row of this.sql.exec<{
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
    let [from, to] = [dayNumber(window.from), dayNumber(window.to)];
    for (let [field, table] of [["people", "connection_people_days"],
        ["workspaces", "connection_workspace_days"]] as const) {
      for (let [id, n] of this.#countRows(table, "vendor", from, to)) vendor(String(id))[field] = n;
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

  /** AdminUsageGadgetDetail, vendors unnamed, for the gadget `ref` stands for (validated by the
   * caller), `names` naming its owner by canonical id. Throws for a ref no gadget listed has. */
  gadget(ref: number, days: number, now: number,
         names: ReadonlyMap<string, string> = new Map()): AdminUsageGadgetDetail {
    let gadget = this.gadgets({ days, sort: "created", direction: "desc", query: "", offset: 0,
      limit: 1, ref }, now, names).gadgets[0];
    if (!gadget) throw new Error("No gadget has that ref.");
    let window = usageWindow(days, now);
    let bindings = [...this.#bindings(window.from, window.to), ref];
    let stats = new Map(this.sql.exec<{ day: string; opens: number; runs: number }>(
      `SELECT at AS day, sum(opens) AS opens, sum(runs) AS runs FROM ${this.#span(
        "SELECT day AS at, opens, runs FROM gadget_stats_daily WHERE gadget = ?4",
        "SELECT month || '-15', opens, runs FROM gadget_stats_monthly WHERE gadget = ?4")}
       GROUP BY at`, ...bindings).toArray().map(day => [day.day, day]));
    let { gadgetCallsSince } = this.#gadgetSince();
    return {
      gadget, days, from: window.from, to: window.to,
      ...gadgetCallsSince !== undefined && { gadgetCallsSince },
      byDay: Array.from({ length: days }, (_, i) => {
        let day = usageDay(window.fromMs + i * DAY_MS);
        return { day, opens: stats.get(day)?.opens ?? 0, runs: stats.get(day)?.runs ?? 0 };
      }),
      connections: this.sql.exec<{ vendor: string; calls: number; actions: number }>(
        `SELECT vendor, sum(calls) AS calls, sum(actions) AS actions FROM ${this.#span(
          "SELECT vendor, calls, actions FROM gadget_calls_daily WHERE gadget = ?4",
          "SELECT vendor, calls, actions FROM gadget_calls_monthly WHERE gadget = ?4")}
         GROUP BY vendor ORDER BY calls DESC, vendor`, ...bindings).toArray().map(vendor => ({
          vendorId: vendor.vendor, reads: vendor.calls - vendor.actions, actions: vendor.actions,
        })),
    };
  }

  /** AdminUsageConnectionDetail, the vendor unnamed, for `vendorId` (validated by the caller),
   * `names` naming people by canonical id; all zeros for a vendor not called. A day's calls by
   * source fall on the 15th of its month once folded; its calls stay on the day. */
  connection(vendorId: string, days: number, now: number,
             names: ReadonlyMap<string, string> = new Map()): AdminUsageConnectionDetail {
    let window = usageWindow(days, now);
    let connection = this.connections(days, now).find(row => row.vendorId === vendorId) ?? {
      vendorId, calls: count(0, 0), people: 0, workspaces: 0, actions: 0, reads: 0,
      bySource: ADMIN_USAGE_CONNECTION_SOURCES.map(source => ({ source, calls: 0 })),
      topResourceTypes: [], topActions: [], byDay: Array.from({ length: days }, () => 0),
    };
    let bindings = [...this.#bindings(window.from, window.to), vendorId];
    let named = (id: string): NamedUser => ({ id, name: names.get(id) ?? id });
    let sources = new Map<string, number>();
    for (let row of this.sql.exec<{ day: string; source: string; calls: number }>(
        `SELECT at AS day, source, sum(calls) AS calls FROM ${this.#span(
          "SELECT day AS at, source, calls FROM connection_daily WHERE vendor = ?4",
          "SELECT month || '-15', source, calls FROM connection_monthly WHERE vendor = ?4")}
         GROUP BY at, source`, ...bindings)) {
      sources.set(`${row.day} ${row.source}`, row.calls);
    }
    // Each gadget's own calls, by source; the top ones named.
    let gadgets = new Map<number, { calls: number; sources: Map<string, number> }>();
    for (let row of this.sql.exec<{ gadget: number; source: string; calls: number }>(
        `SELECT gadget, source, sum(calls) AS calls FROM ${this.#span(
          "SELECT gadget, source, calls FROM gadget_calls_daily WHERE vendor = ?4",
          "SELECT gadget, source, calls FROM gadget_calls_monthly WHERE vendor = ?4")}
         GROUP BY gadget, source`, ...bindings)) {
      let gadget = gadgets.get(row.gadget);
      if (!gadget) gadgets.set(row.gadget, gadget = { calls: 0, sources: new Map() });
      gadget.calls += row.calls;
      gadget.sources.set(row.source, row.calls);
    }
    let topGadgets = [...gadgets].toSorted(([a, x], [b, y]) => y.calls - x.calls || a - b)
      .slice(0, 10).flatMap(([ref, { calls, sources }]) => this.sql.exec<{ title: string;
          workspaceTitle: string | null; owner: string | null }>(
        `SELECT coalesce(gadget_refs.title, '') AS title, workspace_refs.title AS workspaceTitle,
           user_id AS owner FROM gadget_refs
         JOIN workspace_refs ON workspace_refs.ref = gadget_refs.ws
         LEFT JOIN user_refs ON user_refs.ref = workspace_refs.owner
         WHERE gadget_refs.ref = ?`, ref).toArray().map(row => ({
        ref, title: row.title,
        ...row.workspaceTitle !== null && { workspaceTitle: row.workspaceTitle },
        ...row.owner !== null && { owner: named(row.owner) },
        calls,
        bySource: ADMIN_USAGE_CONNECTION_SOURCES.map(source =>
          ({ source, calls: sources.get(source) ?? 0 })),
      })));
    return {
      connection, days, from: window.from, to: window.to,
      topPeople: this.sql.exec<{ user: string; calls: number; actions: number }>(
        `SELECT user_id AS user, sum(calls) AS calls, sum(actions) AS actions FROM ${this.#span(
          "SELECT user, calls, actions FROM user_vendor_daily WHERE vendor = ?4",
          "SELECT user, calls, actions FROM user_vendor_monthly WHERE vendor = ?4")} AS called
         JOIN user_refs ON user_refs.ref = called.user
         GROUP BY user_id ORDER BY calls DESC, user_id LIMIT 10`, ...bindings).toArray()
          .map(row => ({ person: named(row.user), calls: row.calls, actions: row.actions })),
      topGadgets,
      byDay: connection.byDay.map((calls, i) => {
        let day = usageDay(window.fromMs + i * DAY_MS);
        return { day, calls, bySource: ADMIN_USAGE_CONNECTION_SOURCES.map(source =>
          ({ source, calls: sources.get(`${day} ${source}`) ?? 0 })) };
      }),
    };
  }

  /** AdminUsageBlueprintDetail for the blueprint `ref` stands for (validated by the caller),
   * `names` naming people by canonical id. Throws for a ref no blueprint has. */
  blueprint(ref: number, days: number, now: number,
            names: ReadonlyMap<string, string> = new Map()): AdminUsageBlueprintDetail {
    if (this.sql.exec("SELECT 1 FROM blueprint_refs WHERE ref = ?", ref).toArray().length === 0) {
      throw new Error("No blueprint has that ref.");
    }
    let window = usageWindow(days, now);
    let named = (id: string): NamedUser => ({ id, name: names.get(id) ?? id });
    let blueprint = this.#blueprintRows(window, ref)[0]!;
    return {
      blueprint, days, from: window.from, to: window.to, byDay: blueprint.byDay,
      adopters: this.sql.exec<{ user: string; copies: number; last: string }>(
        `SELECT user_id AS user, sum(count) AS copies, max(day) AS last FROM blueprint_uses
         JOIN user_refs ON user_refs.ref = blueprint_uses.user
         WHERE blueprint_uses.ref = ? AND day BETWEEN ? AND ?
         GROUP BY user_id ORDER BY copies DESC, last DESC, user_id`, ref, window.from, window.to)
          .toArray().map(row =>
            ({ person: named(row.user), copies: row.copies, lastCopied: row.last })),
      copies: this.sql.exec<{ day: string; user: string; kind: "workspace" | "added" | "applied";
          count: number; workspaceTitle: string | null; owner: string | null }>(
        `SELECT day, copier.user_id AS user, kind, count, workspace_refs.title AS workspaceTitle,
           owner.user_id AS owner
         FROM blueprint_uses JOIN user_refs AS copier ON copier.ref = blueprint_uses.user
         LEFT JOIN workspace_refs ON workspace_refs.ref = blueprint_uses.ws
         LEFT JOIN user_refs AS owner ON owner.ref = workspace_refs.owner
         WHERE blueprint_uses.ref = ? AND day BETWEEN ? AND ?
         ORDER BY day DESC, copier.user_id, kind LIMIT 100`, ref, window.from, window.to)
          .toArray().map(row => ({
            day: row.day, person: named(row.user), kind: row.kind, count: row.count,
            ...row.workspaceTitle !== null && { workspaceTitle: row.workspaceTitle },
            ...row.owner !== null && { owner: named(row.owner) },
          })),
    };
  }
}
