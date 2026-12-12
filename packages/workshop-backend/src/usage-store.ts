import {
  ADMIN_USAGE_PURPOSES, MAX_DIRECTORY_TEXT_LENGTH, type AdminUsageBlueprint, type AdminUsageCount,
  type AdminUsageModelSpend, type AdminUsageOverview, type AdminUsagePeoplePage,
  type AdminUsagePeopleSort, type AdminUsagePerson, type AdminUsagePurpose, type NamedUser,
} from "@gadgets/workshop-shared/api";

// The deployment's usage, as UserDirectoryDurableObject keeps it beside its users and workspaces:
// rolled up by UTC day on write, never raw, so nothing here needs pruning. People are keyed by
// canonical id, as the directory's users are, and workspaces by Overseer id. Blueprints are
// keyed by a surrogate integer `ref` that stands for the blueprint id, which never leaves here
// (a blueprint id is a share link to its code).

const DAY_MS = 24 * 60 * 60_000;

// Models in AdminUsageOverview.spend.byModel before the rest are summed as "other".
const TOP_MODELS = 8;

// Model ids are open strings (an admin or a user can add any), so the store bounds them.
const MAX_MODEL_LENGTH = 200;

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

/** What one workspace reports of its usage at once (see UserDirectoryDurableObject.recordUsage):
 * all deltas, applied in one transaction. */
export type UsageBatch = {
  /** The workspace (Overseer) id every entry belongs to. */
  workspaceId: string;
  usage?: UsageRow[];
  /** Gadgets made permanent, by day and person. */
  gadgetsCreated?: { day: string; userId: string; count: number }[];
  blueprintUses?: BlueprintUse[];
  /** Blueprints first published from this workspace, whose build cost is its spend so far. */
  published?: { blueprintId: string; title: string; author: NamedUser }[];
};

/** A blueprint as the store names it, from what a caller reported or what its metadata says. */
export type BlueprintRefInfo = { title: string; author?: NamedUser; bundled: boolean };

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

/**
 * The usage tables and their queries, over the directory's SQL storage. Creating one creates the
 * tables if they are missing.
 */
export class UsageStore {
  constructor(private sql: SqlStorage) {
    // A person's day: a session started (from the user DO's directory sync).
    sql.exec(`CREATE TABLE IF NOT EXISTS user_days (
      day TEXT NOT NULL,
      id TEXT NOT NULL,
      PRIMARY KEY (day, id)
    ) STRICT, WITHOUT ROWID`);
    // A workspace's day: it was active (from the Overseer's directory sync).
    sql.exec(`CREATE TABLE IF NOT EXISTS workspace_days (
      day TEXT NOT NULL,
      id TEXT NOT NULL,
      PRIMARY KEY (day, id)
    ) STRICT, WITHOUT ROWID`);
    sql.exec(`CREATE TABLE IF NOT EXISTS usage_daily (
      day TEXT NOT NULL,
      user_id TEXT NOT NULL,
      workspace TEXT NOT NULL,
      model TEXT NOT NULL,
      purpose TEXT NOT NULL CHECK (purpose IN ('chat', 'automation', 'gadget', 'housekeeping')),
      calls INTEGER NOT NULL,
      turns INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cache_read_tokens INTEGER NOT NULL,
      cache_write_tokens INTEGER NOT NULL,
      cost REAL NOT NULL,
      confirmed_cost REAL NOT NULL,
      PRIMARY KEY (day, user_id, workspace, model, purpose)
    ) STRICT, WITHOUT ROWID`);
    sql.exec(
      "CREATE INDEX IF NOT EXISTS usage_daily_by_workspace ON usage_daily (workspace, day)");
    sql.exec(`CREATE TABLE IF NOT EXISTS gadget_days (
      day TEXT NOT NULL,
      user_id TEXT NOT NULL,
      workspace TEXT NOT NULL,
      created INTEGER NOT NULL,
      PRIMARY KEY (day, user_id, workspace)
    ) STRICT, WITHOUT ROWID`);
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
    sql.exec(`CREATE TABLE IF NOT EXISTS blueprint_uses (
      ref INTEGER NOT NULL,
      day TEXT NOT NULL,
      user_id TEXT NOT NULL,
      workspace TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('workspace', 'added', 'applied')),
      count INTEGER NOT NULL,
      PRIMARY KEY (ref, day, user_id, workspace, kind)
    ) STRICT, WITHOUT ROWID`);
    sql.exec("CREATE INDEX IF NOT EXISTS blueprint_uses_by_day ON blueprint_uses (day)");
  }

  /** Record that `id` started a session on `day`. */
  recordActiveDay(id: string, day: string): void {
    this.sql.exec("INSERT OR IGNORE INTO user_days (day, id) VALUES (?, ?)", day, id);
  }

  /** Record that workspace `id` was active on `day`. */
  recordWorkspaceDay(id: string, day: string): void {
    this.sql.exec("INSERT OR IGNORE INTO workspace_days (day, id) VALUES (?, ?)", day, id);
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
   * Add `batch` to the tables. `known` names blueprints by what their metadata says (see
   * unknownBlueprints()), which wins over what the batch says of one the store has not seen.
   * Synchronous, so a batch is applied whole or not at all.
   */
  record(batch: UsageBatch, known: Map<string, BlueprintRefInfo> = new Map()): void {
    let { workspaceId: workspace } = batch;
    for (let row of batch.usage ?? []) {
      this.sql.exec(
        `INSERT INTO usage_daily (day, user_id, workspace, model, purpose, calls, turns,
           input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, confirmed_cost)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET
           calls = calls + excluded.calls, turns = turns + excluded.turns,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens,
           cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
           cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
           cost = cost + excluded.cost, confirmed_cost = confirmed_cost + excluded.confirmed_cost`,
        row.day, row.userId, workspace, clampText(row.model, MAX_MODEL_LENGTH), row.purpose,
        row.calls, row.turns, row.input, row.output, row.cacheRead, row.cacheWrite, row.cost,
        row.confirmedCost);
    }
    for (let gadgets of batch.gadgetsCreated ?? []) {
      this.sql.exec(
        `INSERT INTO gadget_days (day, user_id, workspace, created) VALUES (?, ?, ?, ?)
         ON CONFLICT DO UPDATE SET created = created + excluded.created`,
        gadgets.day, gadgets.userId, workspace, gadgets.count);
    }
    for (let use of batch.blueprintUses ?? []) {
      let ref = this.#ensureRef(use.blueprintId, known.get(use.blueprintId) ??
          { title: use.title, author: use.author, bundled: false });
      this.sql.exec(
        `INSERT INTO blueprint_uses (ref, day, user_id, workspace, kind, count)
         VALUES (?, ?, ?, ?, ?, 1)
         ON CONFLICT DO UPDATE SET count = count + 1`,
        ref, use.day, use.userId, workspace, use.kind);
    }
    for (let published of batch.published ?? []) {
      let ref = this.#ensureRef(published.blueprintId,
          known.get(published.blueprintId) ?? { ...published, bundled: false });
      // A workspace created before usage was recorded spent more than the store knows of.
      let tracked = this.sql.exec<{ created: number | null }>(
        "SELECT created FROM workspaces WHERE id = ?", workspace).toArray()[0]?.created;
      let since = this.#trackingSince();
      if (tracked == null || since === undefined || usageDay(tracked) < since) continue;
      this.sql.exec(
        `UPDATE blueprint_refs SET build_cost =
           (SELECT coalesce(sum(cost), 0) FROM usage_daily WHERE workspace = ?)
         WHERE ref = ? AND build_cost IS NULL`, workspace, ref);
    }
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

  // The first day anything was recorded, if anything was. Each table's key leads with its day,
  // so each minimum is one index lookup.
  #trackingSince(): string | undefined {
    return this.sql.exec<{ day: string | null }>(
      `SELECT min(day) AS day FROM (
         SELECT min(day) AS day FROM user_days UNION ALL
         SELECT min(day) FROM workspace_days UNION ALL
         SELECT min(day) FROM usage_daily UNION ALL
         SELECT min(day) FROM gadget_days UNION ALL
         SELECT min(day) FROM blueprint_uses)`).one().day ?? undefined;
  }

  // One value per window: `sql` must select `value` given its two days as the last two bindings.
  #both(sql: string, window: UsageWindow, ...bindings: (string | number)[]): AdminUsageCount {
    let at = (from: string, to: string) =>
      this.sql.exec<{ value: number | null }>(sql, ...bindings, from, to).one().value ?? 0;
    return count(at(window.from, window.to), at(window.previousFrom, window.previousTo));
  }

  // Like #both() for a column of epoch ms: `sql` is given each window's bounds in ms.
  #bothMs(sql: string, window: UsageWindow): AdminUsageCount {
    let at = (from: number, end: number) =>
      this.sql.exec<{ value: number }>(sql, from, end).one().value;
    return count(at(window.fromMs, window.endMs), at(window.previousFromMs, window.fromMs));
  }

  /** AdminUsageOverview over the last `days` UTC days up to `now`'s (validated by the caller). */
  overview(days: number, now: number): AdminUsageOverview {
    let window = usageWindow(days, now);
    let spendTotal = this.#both(
      "SELECT sum(cost) AS value FROM usage_daily WHERE day BETWEEN ? AND ?", window);
    let confirmed = this.sql.exec<{ value: number | null }>(
      "SELECT sum(confirmed_cost) AS value FROM usage_daily WHERE day BETWEEN ? AND ?",
      window.from, window.to).one().value;

    // The month so far, carried on at its daily rate to its end.
    let today = new Date(Math.floor(now / DAY_MS) * DAY_MS);
    let month = window.to.slice(0, 7);
    let daysInMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 0))
        .getUTCDate();
    let toDate = this.sql.exec<{ value: number | null }>(
      "SELECT sum(cost) AS value FROM usage_daily WHERE day BETWEEN ? AND ?",
      `${month}-01`, window.to).one().value ?? 0;

    let models = this.sql.exec<{
      model: string; cost: number; calls: number; input: number; output: number;
    }>(
      `SELECT model, sum(cost) AS cost, sum(calls) AS calls,
         sum(input_tokens + cache_read_tokens + cache_write_tokens) AS input,
         sum(output_tokens) AS output
       FROM usage_daily WHERE day BETWEEN ? AND ? GROUP BY model
       ORDER BY cost DESC, calls DESC, model`, window.from, window.to).toArray();
    let byModel: AdminUsageModelSpend[] = models.map(row => ({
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
      `SELECT purpose, sum(cost) AS cost FROM usage_daily WHERE day BETWEEN ? AND ?
       GROUP BY purpose`, window.from, window.to).toArray().map(row => [row.purpose, row.cost]));

    // By day: one row per day that had anything, filled out to every day of the window.
    let dayRows = new Map<string, { active: number; builders: number; spend: number }>();
    let dayRow = (day: string) => {
      let row = dayRows.get(day);
      if (!row) dayRows.set(day, row = { active: 0, builders: 0, spend: 0 });
      return row;
    };
    for (let { day, n } of this.sql.exec<{ day: string; n: number }>(
        `SELECT day, count(*) AS n FROM user_days WHERE day BETWEEN ? AND ? GROUP BY day`,
        window.from, window.to)) {
      dayRow(day).active = n;
    }
    for (let { day, builders, spend } of this.sql.exec<
        { day: string; builders: number; spend: number }>(
        `SELECT day, count(DISTINCT CASE WHEN purpose = 'chat' AND turns > 0 THEN user_id END)
           AS builders, sum(cost) AS spend
         FROM usage_daily WHERE day BETWEEN ? AND ? GROUP BY day`, window.from, window.to)) {
      Object.assign(dayRow(day), { builders, spend });
    }
    let byDay = Array.from({ length: days }, (_, i) => {
      let day = usageDay(window.fromMs + i * DAY_MS);
      let row = dayRows.get(day);
      return {
        day, active: row?.active ?? 0, builders: row?.builders ?? 0,
        spend: dollars(row?.spend ?? 0),
      };
    });

    let blueprints = this.#blueprintRows(window);
    let since = this.#trackingSince();
    return {
      days, from: window.from, to: window.to,
      ...since !== undefined && { trackingSince: since },
      updatedAt: now,
      people: {
        total: this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM users").one().n,
        active: this.#both(
          "SELECT count(DISTINCT id) AS value FROM user_days WHERE day BETWEEN ? AND ?", window),
        builders: this.#both(
          `SELECT count(DISTINCT user_id) AS value FROM usage_daily
           WHERE purpose = 'chat' AND turns > 0 AND day BETWEEN ? AND ?`, window),
        created: this.#bothMs(
          "SELECT count(*) AS value FROM user_activity WHERE created >= ? AND created < ?",
          window),
      },
      workspaces: {
        total: this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM workspaces").one().n,
        active: this.#both(
          "SELECT count(DISTINCT id) AS value FROM workspace_days WHERE day BETWEEN ? AND ?",
          window),
        created: this.#bothMs(
          "SELECT count(*) AS value FROM workspaces WHERE created >= ? AND created < ?", window),
      },
      gadgets: {
        created: this.#both(
          "SELECT sum(created) AS value FROM gadget_days WHERE day BETWEEN ? AND ?", window),
      },
      spend: {
        total: count(dollars(spendTotal.value), dollars(spendTotal.previous)),
        confirmed: dollars(confirmed),
        month: {
          month, toDate: dollars(toDate),
          projected: dollars(toDate / today.getUTCDate() * daysInMonth),
        },
        byModel,
        byPurpose: ADMIN_USAGE_PURPOSES.map(purpose => ({
          purpose, cost: dollars(purposes.get(purpose) ?? 0),
        })),
      },
      blueprints: {
        instantiations: blueprints.reduce((sum, row) => count(
            sum.value + row.instantiations.value, sum.previous + row.instantiations.previous),
            count(0, 0)),
        saved: dollars(blueprints.reduce((sum, row) => sum + (row.saved ?? 0), 0)),
      },
      byDay,
    };
  }

  /**
   * One page of AdminUsagePeoplePage: every person in the directory matching `query` (searched as
   * listUsers() searches), ordered by `sort`, ties by id. `query`, `offset` and `limit` are
   * validated by the caller.
   */
  people(options: {
    days: number; sort: AdminUsagePeopleSort; query: string; offset: number; limit: number;
  }, now: number): AdminUsagePeoplePage {
    let window = usageWindow(options.days, now);
    let needle = options.query.trim().toLowerCase();
    let where = needle === "" ? "" : "WHERE instr(users.search_text, ?3) > 0";
    let order = {
      spend: "spend DESC, users.id",
      activeDays: "active_days DESC, spend DESC, users.id",
      lastActive: "last_login IS NULL, last_login DESC, users.id",
      name: "users.name COLLATE NOCASE, users.id",
    }[options.sort];
    let bindings: (string | number)[] = [window.from, window.to];
    if (needle !== "") bindings.push(needle);

    let total = this.sql.exec<{ n: number }>(
      `SELECT count(*) AS n FROM users
       ${needle === "" ? "" : "WHERE instr(users.search_text, ?) > 0"}`,
      ...needle === "" ? [] : [needle]).one().n;
    let rows = this.sql.exec<{
      id: string; name: string; last_login: number | null; active_days: number; spend: number;
      turns: number; workspaces: number;
    }>(
      `WITH active AS (
         SELECT id, count(*) AS days FROM user_days WHERE day BETWEEN ?1 AND ?2 GROUP BY id),
       spent AS (
         SELECT user_id, sum(cost) AS spend,
           sum(CASE WHEN purpose = 'chat' THEN turns ELSE 0 END) AS turns,
           count(DISTINCT CASE WHEN purpose = 'chat' AND turns > 0 THEN workspace END)
             AS workspaces
         FROM usage_daily WHERE day BETWEEN ?1 AND ?2 GROUP BY user_id)
       SELECT users.id AS id, users.name AS name, user_activity.last_login AS last_login,
         coalesce(active.days, 0) AS active_days, coalesce(spent.spend, 0) AS spend,
         coalesce(spent.turns, 0) AS turns, coalesce(spent.workspaces, 0) AS workspaces
       FROM users
         LEFT JOIN user_activity ON user_activity.id = users.id
         LEFT JOIN active ON active.id = users.id
         LEFT JOIN spent ON spent.user_id = users.id
       ${where}
       ORDER BY ${order} LIMIT ${options.limit} OFFSET ${options.offset}`,
      ...bindings).toArray();

    let people = rows.map((row): AdminUsagePerson => {
      let topModel = row.spend > 0 || row.turns > 0
        ? this.sql.exec<{ model: string }>(
            `SELECT model FROM usage_daily WHERE user_id = ? AND day BETWEEN ? AND ?
             GROUP BY model ORDER BY sum(cost) DESC, sum(calls) DESC, model LIMIT 1`,
            row.id, window.from, window.to).toArray()[0]?.model
        : undefined;
      return {
        id: row.id,
        name: clampText(row.name, MAX_DIRECTORY_TEXT_LENGTH),
        ...row.last_login !== null && { lastActive: row.last_login },
        activeDays: row.active_days,
        workspaces: row.workspaces,
        turns: row.turns,
        spend: dollars(row.spend),
        ...topModel !== undefined && { topModel },
      };
    });
    let next = options.offset + rows.length;
    return next < total && rows.length > 0 ? { people, total, next } : { people, total };
  }

  /** AdminUsageBlueprint for every blueprint used in the window or the one before, most used
   * first (validated by the caller). */
  blueprints(days: number, now: number): AdminUsageBlueprint[] {
    return this.#blueprintRows(usageWindow(days, now));
  }

  #blueprintRows(window: UsageWindow): AdminUsageBlueprint[] {
    type UseRow = {
      ref: number; day: string; user_id: string; count: number; adapt: number;
    };
    // Each use in either window, with what its workspace spent from its day on.
    let uses = this.sql.exec<UseRow>(
      `SELECT ref, day, user_id, count,
         (SELECT coalesce(sum(cost), 0) FROM usage_daily
          WHERE usage_daily.workspace = blueprint_uses.workspace
            AND usage_daily.day >= blueprint_uses.day) AS adapt
       FROM blueprint_uses WHERE day BETWEEN ? AND ?`,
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
      let blueprint: AdminUsageBlueprint = {
        ref,
        title: clampText(info.title, MAX_DIRECTORY_TEXT_LENGTH),
        ...info.author_id !== null && {
          author: { id: info.author_id, name: info.author_name ?? info.author_id },
        },
        bundled: info.bundled === 1,
        instantiations: count(made, list.reduce(
            (sum, use) => use.day < window.from ? sum + use.count : sum, 0)),
        adopters: new Set(current.map(use => use.user_id)).size,
        ...buildCost !== undefined && { buildCost: dollars(buildCost) },
        ...made > 0 && {
          adaptCost: dollars(current.reduce((sum, use) => sum + use.adapt * use.count, 0) / made),
        },
        ...buildCost !== undefined && {
          saved: dollars(current.reduce(
              (sum, use) => sum + Math.max(0, buildCost - use.adapt) * use.count, 0)),
        },
        lastUsed: info.last_used,
        byDay,
      };
      result.push(blueprint);
    }
    return result.toSorted((a, b) =>
      b.instantiations.value - a.instantiations.value ||
      b.instantiations.previous - a.instantiations.previous ||
      a.title.localeCompare(b.title) || a.ref - b.ref);
  }
}
