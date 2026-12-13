import type {
  AdminUsageBlueprint, AdminUsageBlueprintDetail, AdminUsageConnection,
  AdminUsageConnectionDetail, AdminUsageGadgetDetail, AdminUsageGadgetFilter,
  AdminUsageGadgetPage, AdminUsageGadgetSort, AdminUsagePersonDetail, AdminUsageSharing,
  AdminUsageOverview, AdminUsagePeoplePage, AdminUsagePeopleSort, AdminUsageSortDirection,
  AdminUsagePurpose, AdminUsageTier, AdminUsageWorkspaceDetail, AdminUsageWorkspaceFilter,
  AdminUsageWorkspacePage, AdminUsageWorkspaceSort,
} from "@gadgets/workshop-shared/api";
import { DurableObject } from "cloudflare:workers";
import { isDeploymentAdmin } from "./auth/config.js";
import { isBundledBlueprint } from "./bundled-blueprints.js";
import { createWorkshopLogger } from "./observability.js";
import type { BlueprintKvRecord } from "./storage-schema/blueprints-kv.js";
import type { UsageDemoTarget } from "./usage-demo-seed.js";
import type { UsageSink } from "./usage-recorder.js";
import { validateQuery } from "./user-directory.js";
import { UsageStore, usageWindow, type BlueprintRefInfo, type UsageMessage } from "./usage-store.js";

const logger = createWorkshopLogger("workshop.usage");

/** Workspaces' usage delivered as it is today (see UsageSink): each message applied by
 * UsageDurableObject.record(), whose answer says it was. */
export function usageSink(exports: Cloudflare.Exports): UsageSink {
  return message => exports.UsageDurableObject.getByName("").record(message);
}

const DAY_MS = 24 * 60 * 60_000;
// How long an answer is served again before it is computed afresh.
const ANSWER_TTL_MS = 60_000;
// Answers kept at most: windows times sorts times the pages an admin pages through.
const MAX_ANSWERS = 100;
// Months one alarm folds at most, each in its own transaction; more wait for the next day's.
const FOLDS_PER_ALARM = 12;

/**
 * The deployment's usage (see AdminApi.getUsageOverview()): the singleton (always `getByName("")`)
 * that keeps usage-store.ts's rollups and answers the admin usage methods. Workspaces send it
 * their usage in messages (UsageRecorder), user DOs each person's active days, and model bindings
 * each gadget's call.
 *
 * Its own store, not the directory's, though it counts the directory's people and workspaces:
 * the directory answers every user's collaborator search and every session's sync, one request at
 * a time, and must not wait behind a year of usage being summed or a month being folded. Nothing
 * here copies the directory's users (docs/admin-access.md says why the directory keeps them
 * alone): rollups are keyed by canonical id, and the directory is asked for its counts and its
 * people when an answer is computed, at most once a minute per question.
 */
export class UsageDurableObject extends DurableObject<Cloudflare.Env> {
  #store: UsageStore;
  #answers = new Map<string, { at: number; answer: Promise<unknown> }>();
  #alarmChecked = false;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.#store = ctx.storage.transactionSync(() => new UsageStore(ctx.storage.sql));
  }

  get #directory() {
    return this.ctx.exports.UserDirectoryDurableObject.getByName("");
  }

  /**
   * Apply one workspace's message (see UsageMessage). A blueprint seen for the first time is named
   * from its stored metadata where that can be read, else from what the message says; one the
   * deployment ships with has no author. Applied whole, after any metadata reads, or not at all
   * when it repeats one applied already (UsageMessage.sequence).
   */
  async record(message: UsageMessage): Promise<void> {
    let known = new Map<string, BlueprintRefInfo>();
    await Promise.all(this.#store.unknownBlueprints(message).map(async id => {
      let bundled = isBundledBlueprint(id);
      try {
        let record = await this.env.BLUEPRINTS.get<BlueprintKvRecord>(id, "json");
        if (record) {
          let { title, author } = record.metadata;
          known.set(id, { title, author: { id: author.id, name: author.name }, bundled });
          return;
        }
      } catch (error) {
        logger.warn("failed to read blueprint metadata for usage", {
          event: "usage.blueprint.read.failed", error,
        });
      }
      if (bundled) {
        let named = message.type === "events" ? message.events.find(event =>
          (event.type === "blueprintUsed" || event.type === "published") &&
          event.blueprintId === id) : undefined;
        let title = named && "title" in named ? named.title : id;
        known.set(id, { title, bundled });
      }
    }));
    this.ctx.storage.transactionSync(() => this.#store.record(message, known));
    this.#ensureAlarm();
  }

  /** Record that `userId` started a session on `day` (YYYY-MM-DD, UTC). */
  recordActive(userId: string, day: string): void {
    this.#store.recordActive(userId, day);
    this.#ensureAlarm();
  }

  /** AdminApi.getUsageOverview() for a validated `days`. */
  async overview(days: number): Promise<AdminUsageOverview> {
    await this.#seedDemoOnce();
    return await this.#answer(["overview", days], async now => {
      let { fromMs, endMs, previousFromMs } = usageWindow(days, now);
      let [counts, people] = await Promise.all([
        this.#directory.usageCounts({ fromMs, endMs, previousFromMs }),
        this.#directory.usagePeople("")]);
      return this.#store.overview(days, now, counts, people);
    });
  }

  /** AdminApi.getUsagePeople() for validated options. Rejects a `query` as the directory's
   * searches do. */
  async people(options: {
    days: number; sort: AdminUsagePeopleSort; direction: AdminUsageSortDirection; query: string;
    offset: number; limit: number; tier?: AdminUsageTier; droppedOff?: boolean;
    engaged?: boolean; model?: string; source?: AdminUsagePurpose;
  }): Promise<AdminUsagePeoplePage> {
    let { query, ...rest } = options;
    validateQuery(query);
    if (rest.model !== undefined) validateQuery(rest.model);
    await this.#seedDemoOnce();
    return await this.#answer(["people", query, ...Object.entries(rest).flat()],
        async now => {
          let people = await this.#directory.usagePeople(query);
          return this.#store.people(rest, now, people,
              id => isDeploymentAdmin(this.env, id));
        });
  }

  /** AdminApi.getUsagePerson() for a validated `days`, less vendors' names. Rejects an `id` no
   * account has. */
  async person(id: string, days: number): Promise<AdminUsagePersonDetail> {
    validateQuery(id);
    await this.#seedDemoOnce();
    return await this.#answer(["person", id, days], async now => {
      let people = await this.#directory.usagePeople("");
      let person = people.find(candidate => candidate.id === id);
      if (!person) throw new Error("No account has that id.");
      return this.#store.person(person, days, now, isDeploymentAdmin(this.env, id),
          new Map(people.map(each => [each.id, each.name])));
    });
  }

  /** AdminApi.getUsageGadgets() for validated options. Rejects a `query` as people() does. */
  async gadgets(options: {
    days: number; sort: AdminUsageGadgetSort; direction: AdminUsageSortDirection; query: string;
    offset: number; limit: number; filter?: AdminUsageGadgetFilter; sharing?: AdminUsageSharing;
  }): Promise<AdminUsageGadgetPage> {
    validateQuery(options.query);
    await this.#seedDemoOnce();
    let { days, sort, direction, query, offset, limit, filter, sharing } = options;
    return await this.#answer(
        ["gadgets", days, sort, direction, query, offset, limit, filter, sharing],
        async now => this.#store.gadgets({ days, sort, direction, query, offset, limit, filter,
          sharing }, now, await this.#names()));
  }

  /** AdminApi.getUsageWorkspaces() for validated options. Rejects a `query` as people() does. */
  async workspaces(options: {
    days: number; sort: AdminUsageWorkspaceSort; direction: AdminUsageSortDirection;
    query: string; offset: number; limit: number; filter?: AdminUsageWorkspaceFilter;
  }): Promise<AdminUsageWorkspacePage> {
    validateQuery(options.query);
    await this.#seedDemoOnce();
    let { days, sort, direction, query, offset, limit, filter } = options;
    return await this.#answer(["workspaces", days, sort, direction, query, offset, limit, filter],
        async now => this.#store.workspaces({ days, sort, direction, query, offset, limit,
          filter }, now, await this.#names()));
  }

  /** AdminApi.getUsageWorkspace() for a validated `ref` and `days`. */
  async workspace(ref: number, days: number): Promise<AdminUsageWorkspaceDetail> {
    await this.#seedDemoOnce();
    return await this.#answer(["workspace", ref, days],
        async now => this.#store.workspace(ref, days, now, await this.#names()));
  }

  /** AdminApi.getUsageGadget() for a validated `ref` and `days`, less vendors' names. */
  async gadget(ref: number, days: number): Promise<AdminUsageGadgetDetail> {
    await this.#seedDemoOnce();
    return await this.#answer(["gadget", ref, days],
        async now => this.#store.gadget(ref, days, now, await this.#names()));
  }

  /** AdminApi.getUsageConnection() for a validated `days`, less the vendor's name. Rejects a
   * `vendorId` as people() does a query. */
  async connection(vendorId: string, days: number): Promise<AdminUsageConnectionDetail> {
    validateQuery(vendorId);
    await this.#seedDemoOnce();
    return await this.#answer(["connection", vendorId, days],
        async now => this.#store.connection(vendorId, days, now, await this.#names()));
  }

  /** AdminApi.getUsageBlueprint() for a validated `ref` and `days`. */
  async blueprint(ref: number, days: number): Promise<AdminUsageBlueprintDetail> {
    await this.#seedDemoOnce();
    return await this.#answer(["blueprint", ref, days],
        async now => this.#store.blueprint(ref, days, now, await this.#names()));
  }

  // Every account's display name, by canonical id, for owners the store knows by id alone.
  async #names(): Promise<Map<string, string>> {
    return new Map((await this.#directory.usagePeople("")).map(person => [person.id, person.name]));
  }

  /** AdminApi.getUsageBlueprints() for a validated `days`. */
  async blueprints(days: number): Promise<AdminUsageBlueprint[]> {
    await this.#seedDemoOnce();
    return await this.#answer(["blueprints", days], async now => this.#store.blueprints(days, now));
  }

  /** AdminApi.getUsageConnections() for a validated `days`, less vendors' names. */
  async connections(days: number): Promise<Omit<AdminUsageConnection, "name">[]> {
    await this.#seedDemoOnce();
    return await this.#answer(["connections", days], async now => this.#store.connections(days, now));
  }

  /** Dev only: writes synthetic usage history to `target`. Only the Worker `pnpm dev-server`
   * runs (dev-worker.ts) has it, so that no deployment bundles the demo. */
  protected seedDemo?(target: UsageDemoTarget): void;

  // Dev only: under `pnpm dev-server` with USAGE_DEMO_SEED set, fill the rollups with synthetic
  // history once (see seedDemo) before the first usage query, and list its people and workspaces
  // in the directory. Marked in the store's own tables, so that tables made anew (see UsageStore)
  // are seeded anew.
  async #seedDemoOnce(): Promise<void> {
    if (this.env.WORKSHOP_ENVIRONMENT !== "development" || !this.env.USAGE_DEMO_SEED ||
        !this.seedDemo) {
      return;
    }
    let sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM usage_meta WHERE key = 'demo_seeded'").toArray().length) return;
    let syncs: (() => Promise<void>)[] = [];
    let directory = this.#directory;
    this.ctx.storage.transactionSync(() => {
      this.seedDemo!({
        syncUser: (record, rev, activity) =>
          void syncs.push(() => directory.syncUser(record, rev, activity)),
        syncWorkspace: (entry, rev) => void syncs.push(() => directory.syncWorkspace(entry, rev)),
        store: this.#store, sql,
      });
      sql.exec("INSERT INTO usage_meta (key, value) VALUES ('demo_seeded', '1')");
    });
    await Promise.all(syncs.map(sync => sync()));
  }

  // The answer to `question`, computed by `compute` unless one computed in the last
  // ANSWER_TTL_MS is kept. A question asked again while its answer is computed shares it; a
  // failed one is not kept.
  #answer<T>(question: unknown[], compute: (now: number) => Promise<T>): Promise<T> {
    let key = JSON.stringify(question);
    let now = Date.now();
    let kept = this.#answers.get(key);
    if (kept && now - kept.at < ANSWER_TTL_MS) return kept.answer as Promise<T>;
    for (let [other, { at }] of this.#answers) {
      if (now - at >= ANSWER_TTL_MS) this.#answers.delete(other);
    }
    if (this.#answers.size >= MAX_ANSWERS) {
      this.#answers.delete(this.#answers.keys().next().value!);
    }
    let answer = compute(now);
    this.#answers.set(key, { at: now, answer });
    answer.catch(() => {
      if (this.#answers.get(key)?.answer === answer) this.#answers.delete(key);
    });
    return answer;
  }

  // The alarm folds old months once a day (see alarm()); set it on the first write of this
  // object's life if none is set.
  #ensureAlarm(): void {
    if (this.#alarmChecked) return;
    this.#alarmChecked = true;
    this.ctx.waitUntil(this.ctx.storage.getAlarm().then(async alarm => {
      if (alarm === null) await this.ctx.storage.setAlarm(nextFold(Date.now()));
    }));
  }

  /** Fold the months that have aged out of the daily rows (see UsageStore.fold()), work out what
   * the day's overviews will compare with (UsageStore.prepareDay()), and wake again tomorrow. */
  async alarm(): Promise<void> {
    let now = Date.now();
    for (let i = 0; i < FOLDS_PER_ALARM; i++) {
      if (!this.ctx.storage.transactionSync(() => this.#store.fold(now))) break;
    }
    this.ctx.storage.transactionSync(() => this.#store.prepareDay(now));
    await this.ctx.storage.setAlarm(nextFold(now));
  }
}

// An hour into the UTC day after `now`'s.
function nextFold(now: number): number {
  return (Math.floor(now / DAY_MS) + 1) * DAY_MS + 60 * 60_000;
}
