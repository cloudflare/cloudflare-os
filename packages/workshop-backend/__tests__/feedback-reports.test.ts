import { env } from "cloudflare:workers";
import { createExecutionContext, runInDurableObject } from "cloudflare:test";
import { newWebSocketRpcSession, type RpcStub } from "capnweb";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FEEDBACK_REPORT_ERROR_CODES, FEEDBACK_REPORT_PAGE_SIZE, MAX_ADMIN_AUDIT_ARG_LENGTH,
  MAX_FEEDBACK_REPORTS_PER_DAY, MAX_FEEDBACK_REPORT_APP_VERSION_LENGTH, MAX_FEEDBACK_REPORT_LINKS,
  MAX_FEEDBACK_REPORT_LINK_LENGTH, MAX_FEEDBACK_REPORT_REPLIES_PER_DAY, MAX_FEEDBACK_REPORT_TEXT_LENGTH,
  MAX_FEEDBACK_REPORT_THREAD_ENTRIES, getFeedbackReportErrorCode,
  type AdminVia, type AiChatAuthorInfo, type FeedbackReportEntry, type FeedbackReportErrorCode,
  type FeedbackReportEvent, type FeedbackReportGrant, type FeedbackReportInput, type PublicApi,
} from "@gadgets/workshop-shared/api";
import type { AdminAuditDurableObject } from "../src/admin-audit.js";
import {
  FeedbackReportsDurableObject, type ReportWatcherCapabilities,
} from "../src/feedback-reports.js";
import { HookRegistry } from "@gadgets/gatekeeper-kit/hook-registry";
import type { OverseerDurableObject } from "../src/overseer.js";
import server from "../src/server.js";
import type { UserDurableObject } from "../src/user.js";
import {
  DEFAULT_ADMIN_CONFIG, type AdminConfig,
} from "../src/storage-schema/admin-settings-storage.js";
// Load the whole backend (the pool's `main`) up front, so its slow load does not count against the
// first test's timeout.
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_FEEDBACK_REPORTS: DurableObjectNamespace<FeedbackReportsDurableObject>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_ADMIN_AUDIT: DurableObjectNamespace<AdminAuditDurableObject>;
    FEEDBACK_IMAGES: R2Bucket;
  }
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

type Person = Pick<AiChatAuthorInfo, "id" | "name">;
const ADA: Person = { id: "ada", name: "Ada" };
const BEN: Person = { id: "ben", name: "Ben" };
const GRACE: Person = { id: "grace@example.test", name: "Grace (admin)" };
const HEDY: Person = { id: "hedy@example.test", name: "Hedy (admin)" };

const NOT_FOUND = FEEDBACK_REPORT_ERROR_CODES.notFound;

function store() {
  let stub = env.TEST_FEEDBACK_REPORTS.getByName(crypto.randomUUID());
  // The store's methods are called on the instance itself, so that a refusal arrives as the
  // error it threw, with its code.
  let run = <T>(
      f: (reports: FeedbackReportsDurableObject, state: DurableObjectState) => T | Promise<T>) =>
      runInDurableObject(stub, f);
  let sql = <T extends Record<string, SqlStorageValue>>(query: string,
      ...params: SqlStorageValue[]) =>
      run((_reports, state) => state.storage.sql.exec<T>(query, ...params).toArray());
  let count = async (table: string) =>
      (await sql<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table}`))[0].count;
  return { run, sql, count };
}

function input(patch: Partial<FeedbackReportInput> = {}): FeedbackReportInput {
  return { text: "The export button does nothing.", ...patch };
}

// What a call threw: the refusal's code, or "TypeError" for invalid input.
async function refusal(call: () => unknown): Promise<FeedbackReportErrorCode | "TypeError"> {
  try {
    await call();
  } catch (error) {
    let code = getFeedbackReportErrorCode(error);
    if (code !== undefined) return code;
    if (error instanceof TypeError) return "TypeError";
    throw error;
  }
  throw new Error("Expected a refusal.");
}

// The clock the store reads, moved by hand: the tests that fill a day's bound go on the next
// day without weakening it. It starts in the future, at noon UTC, and only moves forward, so no
// alarm the store sets comes due while a test runs.
function fakeClock(): { advance(ms: number): void; nextDay(): void } {
  let noon = (Math.floor(Date.now() / DAY_MS) + 2) * DAY_MS + 12 * HOUR_MS;
  vi.useFakeTimers({ toFake: ["Date"], now: noon });
  return {
    advance: ms => { vi.setSystemTime(Date.now() + ms); },
    nextDay: () => { vi.setSystemTime(Date.now() + DAY_MS); },
  };
}

// Stands in for the deployment's AdminSettings, which the store's alarm asks for its retention.
function answerRetention(state: DurableObjectState,
    committedAdminConfig: () => Promise<Partial<AdminConfig>>): void {
  Object.defineProperty(state, "exports", {
    configurable: true,
    value: { AdminSettings: { getByName: () => ({ committedAdminConfig }) } },
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the store while FEEDBACK_REPORTS is off", () => {
  it("refuses every report method, and a new grant link, but still notes a grant's change",
      async () => {
    let { run, count } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    let grant: FeedbackReportGrant =
        { id: "g-1", scope: "account", expiresAt: new Date(Date.now() + HOUR_MS) };
    await run(reports => reports.noteGrant(ADA.id, grant, report.id));
    await run(async reports => {
      (reports as unknown as { env: Cloudflare.Env }).env =
          { ...env, FEEDBACK_REPORTS: "off" } as Cloudflare.Env;
      let cancelled = false;
      let image = new ReadableStream<Uint8Array>({ cancel: () => { cancelled = true; } });
      let calls: [string, () => unknown][] = [
        ["submit", () => reports.submit(ADA, input(), false)],
        ["addImage", () => reports.addImage(ADA.id, report.id, image, 8)],
        ["listOwn", () => reports.listOwn(ADA.id)],
        ["getOwn", () => reports.getOwn(ADA.id, report.id)],
        ["readOwnImage", () => reports.readOwnImage(ADA.id, report.id, "image")],
        ["reply", () => reports.reply(ADA, report.id, "Still broken.")],
        ["unseenCount", () => reports.unseenCount(ADA.id)],
        ["markSeen", () => reports.markSeen(ADA.id, report.id)],
        ["checkGrantLink", () => reports.checkGrantLink(ADA.id, report.id, { scope: "account" })],
        ["noteGrant with a report", () => reports.noteGrant(ADA.id, grant, report.id)],
        ["list", () => reports.list({ limit: 10 })],
        ["get", () => reports.get(report.id)],
        ["readImage", () => reports.readImage(report.id, "image")],
        ["addEntry", () => reports.addEntry(GRACE, "cli", report.id, "Looking.", "public")],
        ["setStatus", () => reports.setStatus(GRACE, "cli", report.id, "closed")],
        ["claim", () => reports.claim(GRACE, "cli", report.id)],
        ["release", () => reports.release(GRACE, "cli", report.id)],
        ["setLinks", () => reports.setLinks(report.id, [])],
        ["setPriority", () => reports.setPriority(report.id, "high")],
        ["checkReportWorkspace", () => reports.checkReportWorkspace(report.id, "w1")],
        ["registerWatcher", () => reports.registerWatcher("w1", { userId: GRACE.id },
            { delivery: {}, initiator: {} } as unknown as ReportWatcherCapabilities)],
      ];
      for (let [name, call] of calls) {
        expect(await refusal(call), name).toBe(FEEDBACK_REPORT_ERROR_CODES.off);
      }
      // A refused upload's stream is cancelled, as any refused upload's is.
      await vi.waitFor(() => expect(cancelled).toBe(true));
      // Ending a grant goes on reaching the copies reports keep, and a watcher can be disabled.
      reports.noteGrant(ADA.id, { ...grant, endedAt: new Date() });
      reports.unregisterWatcher("w1");
      (reports as unknown as { env: Cloudflare.Env }).env = env;
    });
    expect(await count("reports")).toBe(1);
    expect((await run(reports => reports.get(report.id))).grant)
        .toMatchObject({ id: "g-1", endedAt: expect.any(Date) });
  });
});

describe("filing a feedback report", () => {
  it("stamps the report and returns it new and seen", async () => {
    let { run } = store();
    let before = Date.now();
    let report = await run(reports => reports.submit(ADA, input({
      context: { workspaceId: "w1", chatId: 4, gadgetId: 0, appVersion: "1.2.3" },
    }), true));
    expect(report).toStrictEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      filedAt: expect.any(Date),
      reporter: { id: "ada", name: "Ada" },
      text: "The export button does nothing.",
      context: { workspaceId: "w1", chatId: 4, gadgetId: 0, appVersion: "1.2.3" },
      status: "new",
      images: [],
      unseen: false,
    });
    expect(report.filedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(await run(reports => reports.getOwn("ada", report.id)))
        .toStrictEqual({ ...report, entries: [] });
    let { unseen: _unseen, ...shared } = report;
    expect(await run(reports => reports.get(report.id))).toStrictEqual({
      ...shared, links: [], updatedAt: report.filedAt, entries: [],
    });
  });

  it("keeps the id and the name of a profile and nothing else of it", async () => {
    let { run, sql } = store();
    let profile = {
      id: "ada", name: "Ada", type: "human", commitEmail: "ada@example.test",
      description: "Counts things.",
    } as Person;
    let report = await run(reports => reports.submit(profile, input(), false));
    await run(reports => reports.reply(profile, report.id, "Any news?"));
    await run(reports => reports.addEntry(
        { ...GRACE, commitEmail: "grace@corp.example" } as Person, "api", report.id, "Looking.",
        "public"));

    let read = await run(reports => reports.get(report.id));
    expect(read.reporter).toStrictEqual({ id: "ada", name: "Ada" });
    expect(read.entries.map(entry => entry.author)).toStrictEqual(
        [{ id: "ada", name: "Ada" }, { id: "grace@example.test", name: "Grace (admin)" }]);
    let stored = JSON.stringify([
      await sql("SELECT * FROM reports"), await sql("SELECT * FROM entries"),
    ]);
    for (let withheld of ["commitEmail", "ada@example.test", "grace@corp.example", "human",
        "Counts things."]) {
      expect(stored, withheld).not.toContain(withheld);
    }
  });

  it("takes a text of 2,000 UTF-16 code units once trimmed, and no longer", async () => {
    let { run } = store();
    let longest = "x".repeat(MAX_FEEDBACK_REPORT_TEXT_LENGTH);
    let report = await run(reports =>
        reports.submit(ADA, input({ text: `  ${longest}\n ` }), false));
    expect(report.text).toBe(longest);

    for (let text of [`${longest}x`, "😀".repeat(1001), "", "  \n\t "]) {
      expect(await refusal(() => run(reports => reports.submit(ADA, input({ text }), false))),
          `${text.length} code units`).toBe("TypeError");
    }
    // 1,000 astral characters are 2,000 code units.
    await run(reports => reports.submit(ADA, input({ text: "😀".repeat(1000) }), false));
    expect((await run(reports => reports.listOwn("ada"))).reports).toHaveLength(2);
  });

  it("refuses a malformed context", async () => {
    let { run, count } = store();
    let refused = (patch: object) =>
        refusal(() => run(reports => reports.submit(ADA, input(patch as never), false)));
    // A chat or a gadget is named with its workspace.
    expect(await refused({ context: { chatId: 4 } })).toBe("TypeError");
    expect(await refused({ context: { gadgetId: 1 } })).toBe("TypeError");
    for (let id of [-1, 1.5, NaN, "4", 2 ** 53]) {
      expect(await refused({ context: { workspaceId: "w1", chatId: id } }), String(id))
          .toBe("TypeError");
      expect(await refused({ context: { workspaceId: "w1", gadgetId: id } }), String(id))
          .toBe("TypeError");
    }
    expect(await refused({ context: { workspaceId: "" } })).toBe("TypeError");
    expect(await refused({ context: { workspaceId: "w".repeat(1001) } })).toBe("TypeError");
    expect(await count("reports")).toBe(0);
  });

  it("rebuilds the context field by field", async () => {
    let { run, sql } = store();
    let context = { workspaceId: "w1", chatId: 4, title: "Secret plans", owner: "ben" };
    let report = await run(reports => reports.submit(ADA, input({ context }), true));
    expect(report.context).toStrictEqual({ workspaceId: "w1", chatId: 4 });
    expect(JSON.stringify(await sql("SELECT * FROM reports"))).not.toContain("Secret plans");
    // A report from the home page names nothing, and owns no workspace whatever the caller said.
    let home = await run(reports => reports.submit(ADA, input(), true));
    expect(home.context).toStrictEqual({});
    expect(await sql("SELECT workspace_id, owns_workspace FROM reports ORDER BY seq"))
        .toStrictEqual([
          { workspace_id: "w1", owns_workspace: 1 }, { workspace_id: null, owns_workspace: 0 },
        ]);
  });

  it("trims the app version, cuts a long one and drops a blank one", async () => {
    let { run } = store();
    let long = "v".repeat(MAX_FEEDBACK_REPORT_APP_VERSION_LENGTH) + "w".repeat(50);
    let versions = ["  1.2.3  ", `  ${long} `, "   "];
    let ids: string[] = [];
    for (let appVersion of versions) {
      ids.push((await run(reports => reports.submit(ADA, input({ context: { appVersion } }),
          false))).id);
    }
    let expected = [
      { appVersion: "1.2.3" }, { appVersion: "v".repeat(MAX_FEEDBACK_REPORT_APP_VERSION_LENGTH) }, {},
    ];
    let own = await run(reports => reports.listOwn("ada"));
    let all = await run(reports => reports.list({ limit: 10 }));
    for (let [i, id] of ids.entries()) {
      expect((await run(reports => reports.get(id))).context).toStrictEqual(expected[i]);
      expect((await run(reports => reports.getOwn("ada", id))).context).toStrictEqual(expected[i]);
      expect(own.reports.find(report => report.id === id)!.context).toStrictEqual(expected[i]);
      expect(all.reports.find(report => report.id === id)!.context).toStrictEqual(expected[i]);
    }
    expect("appVersion" in own.reports.find(report => report.id === ids[2])!.context).toBe(false);
  });

  it("refuses the 21st report of a UTC day, and takes one the next day", async () => {
    let clock = fakeClock();
    let { run, count } = store();
    await run(async reports => {
      for (let i = 0; i < MAX_FEEDBACK_REPORTS_PER_DAY; i++) await reports.submit(ADA, input(), false);
    });
    expect(await refusal(() => run(reports => reports.submit(ADA, input(), false))))
        .toBe(FEEDBACK_REPORT_ERROR_CODES.tooManyReports);
    // The bound is each reporter's own.
    await run(reports => reports.submit(BEN, input(), false));
    expect(await count("reports")).toBe(MAX_FEEDBACK_REPORTS_PER_DAY + 1);

    // Still the same UTC day eleven hours on; the next one starts at midnight.
    clock.advance(11 * HOUR_MS);
    expect(await refusal(() => run(reports => reports.submit(ADA, input(), false))))
        .toBe(FEEDBACK_REPORT_ERROR_CODES.tooManyReports);
    clock.advance(2 * HOUR_MS);
    await run(reports => reports.submit(ADA, input(), false));
  });

  it("sets the alarm with the first report and leaves it where it is with the next", async () => {
    let clock = fakeClock();
    let { run } = store();
    expect(await run((_reports, state) => state.storage.getAlarm())).toBeNull();
    await run(reports => reports.submit(ADA, input(), false));
    let alarm = await run((_reports, state) => state.storage.getAlarm());
    expect(alarm).toBe(Date.now() + DAY_MS);
    clock.advance(HOUR_MS);
    await run(reports => reports.submit(ADA, input(), false));
    expect(await run((_reports, state) => state.storage.getAlarm())).toBe(alarm);
  });
});

describe("who a feedback report keeps", () => {
  it("bounds a display name of any length, on the report and on every entry", async () => {
    let clock = fakeClock();
    let { run, sql } = store();
    let verbose: Person = { id: "ada", name: "N".repeat(1_000_000) };
    let report = await run(reports => reports.submit(verbose, input(), false));
    // 200 replies, 100 a UTC day.
    for (let day = 0; day < 2; day++) {
      await run(reports => {
        for (let i = 0; i < MAX_FEEDBACK_REPORT_REPLIES_PER_DAY; i++) {
          reports.reply(verbose, report.id, `Reply ${i}`);
        }
      });
      clock.nextDay();
    }

    let kept = `${"N".repeat(MAX_ADMIN_AUDIT_ARG_LENGTH - 1)}…`;
    let read = await run(reports => reports.get(report.id));
    expect(read.reporter.name).toBe(kept);
    expect(read.entries).toHaveLength(200);
    expect(new Set(read.entries.map(entry => entry.author.name))).toStrictEqual(new Set([kept]));
    let page = await run(reports => reports.list({ limit: 50 }));
    expect(page.reports[0].reporter.name).toBe(kept);
    for (let answer of [read, page]) {
      expect(JSON.stringify(answer).length).toBeLessThan(1024 * 1024);
    }
    expect(await sql(`SELECT MAX(LENGTH(reporter_name)) AS longest FROM reports
        UNION ALL SELECT MAX(LENGTH(author_name)) FROM entries`))
        .toStrictEqual([{ longest: 256 }, { longest: 256 }]);
  });

  it("keeps two long ids that share a start apart", async () => {
    let { run } = store();
    let start = "u".repeat(290);
    let one: Person = { id: `${start}${"1".repeat(10)}`, name: "One" };
    let two: Person = { id: `${start}${"2".repeat(10)}`, name: "Two" };
    let first = await run(reports => reports.submit(one, input({ text: "One's" }), false));
    let second = await run(reports => reports.submit(two, input({ text: "Two's" }), false));
    expect(first.reporter.id).toHaveLength(MAX_ADMIN_AUDIT_ARG_LENGTH);
    expect(first.reporter.id).not.toBe(second.reporter.id);

    for (let [reader, own, other] of [[one, first, second], [two, second, first]] as const) {
      expect((await run(reports => reports.listOwn(reader.id))).reports.map(report => report.id))
          .toStrictEqual([own.id]);
      expect((await run(reports => reports.getOwn(reader.id, own.id))).text).toBe(own.text);
      expect(await refusal(() => run(reports => reports.getOwn(reader.id, other.id))))
          .toBe(NOT_FOUND);
      expect(await refusal(() => run(reports => reports.reply(reader, other.id, "Mine?"))))
          .toBe(NOT_FOUND);
      // The filter takes the whole id, and the form a report shows.
      for (let reporter of [reader.id, own.reporter.id]) {
        let page = await run(reports => reports.list({ reporter, limit: 10 }));
        expect(page.reports.map(report => report.id)).toStrictEqual([own.id]);
      }
    }
    expect((await run(reports => reports.get(first.id))).entries).toStrictEqual([]);

    // What is unseen, the mark and the grant's link take the whole id as well.
    await run(reports => reports.addEntry(GRACE, "api", first.id, "Try again now.", "public"));
    expect(await run(reports => reports.unseenCount(one.id))).toBe(1);
    expect(await run(reports => reports.unseenCount(two.id))).toBe(0);
    expect(await refusal(() => run(reports => reports.markSeen(two.id, first.id))))
        .toBe(NOT_FOUND);
    await run(reports => reports.markSeen(one.id, first.id));
    expect(await run(reports => reports.unseenCount(one.id))).toBe(0);

    let grant = accountGrant();
    expect(await refusal(() => run(reports => reports.checkGrantLink(
        two.id, first.id, { scope: "account" })))).toBe(NOT_FOUND);
    expect(await refusal(() => run(reports => reports.noteGrant(two.id, grant, first.id))))
        .toBe(NOT_FOUND);
    await run(reports => {
      reports.checkGrantLink(one.id, first.id, { scope: "account" });
      reports.noteGrant(one.id, grant, first.id);
    });
    expect((await run(reports => reports.getOwn(one.id, first.id))).grant)
        .toStrictEqual(shown(grant));
    // Its end is its owner's to note: the other's word for it changes nothing.
    let ended = { ...grant, endedAt: new Date() };
    await run(reports => reports.noteGrant(two.id, ended));
    expect((await run(reports => reports.getOwn(one.id, first.id))).grant)
        .toStrictEqual(shown(grant));
    await run(reports => reports.noteGrant(one.id, ended));
    expect((await run(reports => reports.getOwn(one.id, first.id))).grant)
        .toStrictEqual(shown(ended));
    // The end stays: a word that it is live, sent before the end and delivered after, clears nothing.
    await run(reports => reports.noteGrant(one.id, grant));
    expect((await run(reports => reports.getOwn(one.id, first.id))).grant)
        .toStrictEqual(shown(ended));
  });
});

describe("what a reporter has seen", () => {
  it("is raised by an admin's public entry and lowered by its own reporter alone", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    let bens = await run(reports => reports.submit(BEN, input(), false));
    await run(reports => reports.addEntry(GRACE, "api", report.id, "Try again now.", "public"));

    let adas = async () => ({
      count: await run(reports => reports.unseenCount("ada")),
      one: (await run(reports => reports.getOwn("ada", report.id))).unseen,
      listed: (await run(reports => reports.listOwn("ada"))).reports[0].unseen,
    });
    expect(await adas()).toStrictEqual({ count: 1, one: true, listed: true });
    expect(await run(reports => reports.unseenCount("ben"))).toBe(0);

    // Another reporter marking it is refused as an unknown id is, and changes nothing of it.
    expect(await refusal(() => run(reports => reports.markSeen("ben", report.id)))).toBe(NOT_FOUND);
    expect(await refusal(() => run(reports => reports.markSeen("ben", crypto.randomUUID()))))
        .toBe(NOT_FOUND);
    expect(await adas()).toStrictEqual({ count: 1, one: true, listed: true });
    expect(await run(reports => reports.unseenCount("ben"))).toBe(0);
    expect((await run(reports => reports.getOwn("ben", bens.id))).unseen).toBe(false);

    await run(reports => reports.markSeen("ada", report.id));
    expect(await adas()).toStrictEqual({ count: 0, one: false, listed: false });
    // Marking again is fine, and a later answer makes it unseen again.
    await run(reports => reports.markSeen("ada", report.id));
    await run(reports => reports.addEntry(HEDY, "cli", report.id, "Fixed.", "public"));
    expect(await adas()).toStrictEqual({ count: 1, one: true, listed: true });
  });

  it("counts reports, not entries", async () => {
    let { run } = store();
    let ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await run(reports => reports.submit(ADA, input(), false))).id);
    }
    for (let id of ids.slice(0, 2)) {
      await run(reports => {
        reports.addEntry(GRACE, "api", id, "First.", "public");
        reports.addEntry(GRACE, "api", id, "Second.", "public");
      });
    }
    expect(await run(reports => reports.unseenCount("ada"))).toBe(2);
  });

  // Asked every minute of every open Workshop: it reads only the reports that hold a reply.
  it("is counted from the index of the reports that hold an unseen reply", async () => {
    let { run } = store();
    await run(reports => reports.submit(ADA, input(), false));
    let plan = await run((_reports, state) => state.storage.sql.exec<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT COUNT(*) AS count FROM reports
         WHERE reporter_id = ? AND last_admin_public > seen`, "ada").toArray()
        .map(row => row.detail).join("; "));
    expect(plan).toContain("reports_unseen");
  });
});

describe("a feedback report's thread", () => {
  it("keeps an admins-only entry from everything its reporter reads", async () => {
    let clock = fakeClock();
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.reply(ADA, report.id, "It still happens."));
    let reads = async () => ({
      one: await run(reports => reports.getOwn("ada", report.id)),
      page: await run(reports => reports.listOwn("ada")),
      count: await run(reports => reports.unseenCount("ada")),
    });
    let before = await reads();

    clock.advance(HOUR_MS);
    let note = await run(reports => reports.addEntry(
        GRACE, "api", report.id, "Looks like the quota bug.", "admins"));
    expect(note).toMatchObject({
      visibility: "admins", via: "api", text: "Looks like the quota bug.",
      author: { id: "grace@example.test", name: "Grace (admin)" },
    });
    let after = await reads();
    expect(after).toStrictEqual(before);
    expect(JSON.stringify(after)).not.toContain("quota bug");

    // The admins read it, in the order it was written, and see the thread grew.
    let read = await run(reports => reports.get(report.id));
    expect(read.entries.map(entry => entry.visibility)).toStrictEqual(["public", "admins"]);
    expect(read.updatedAt).toStrictEqual(note.at);
  });

  it("names the admin who changed a status, publicly, and leaves the report seen", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.setStatus(GRACE, "cli", report.id, "investigating"));

    let own = await run(reports => reports.getOwn("ada", report.id));
    expect(own.status).toBe("investigating");
    expect(own.unseen).toBe(false);
    expect(await run(reports => reports.unseenCount("ada"))).toBe(0);
    expect(own.entries).toStrictEqual([{
      id: expect.any(String), at: expect.any(Date), author: { name: "Grace (admin)" },
      visibility: "public", via: "cli", text: "", status: "investigating",
    }]);

    // The status it already has adds nothing.
    await run(reports => reports.setStatus(HEDY, "api", report.id, "investigating"));
    expect((await run(reports => reports.get(report.id))).entries).toHaveLength(1);

    // An admin's written public entry is what makes it unseen.
    await run(reports => reports.addEntry(GRACE, "cli", report.id, "Found it.", "public"));
    expect((await run(reports => reports.getOwn("ada", report.id))).unseen).toBe(true);
    expect(await run(reports => reports.unseenCount("ada"))).toBe(1);
    // A status set after it leaves it unseen, and one set after it was seen leaves it seen.
    await run(reports => reports.setStatus(GRACE, "cli", report.id, "answered"));
    expect(await run(reports => reports.unseenCount("ada"))).toBe(1);
    await run(reports => reports.markSeen("ada", report.id));
    await run(reports => reports.setStatus(GRACE, "cli", report.id, "closed"));
    expect(await run(reports => reports.unseenCount("ada"))).toBe(0);
    expect(await refusal(() => run(reports => reports.setStatus(
        GRACE, "cli", report.id, "resolved" as never)))).toBe("TypeError");
  });

  it("puts a report back in front of the admins when its reporter replies", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    let status = async () => (await run(reports => reports.get(report.id))).status;

    // A reply to a new or an investigated report leaves its status.
    expect((await run(reports => reports.reply(ADA, report.id, "More detail."))).status)
        .toBeUndefined();
    expect(await status()).toBe("new");
    await run(reports => reports.setStatus(GRACE, "api", report.id, "investigating"));
    await run(reports => reports.reply(ADA, report.id, "And more."));
    expect(await status()).toBe("investigating");

    for (let set of ["answered", "waitingOnReporter"] as const) {
      await run(reports => reports.setStatus(GRACE, "api", report.id, set));
      let reply = await run(reports => reports.reply(ADA, report.id, `  After ${set}.  `));
      expect(reply).toStrictEqual({
        id: expect.any(String), at: expect.any(Date), author: { id: "ada", name: "Ada" },
        visibility: "public", text: `After ${set}.`, status: "withAdmin",
      });
      expect(await status()).toBe("withAdmin");
    }
    // Already with the admins: the next reply sets nothing.
    expect((await run(reports => reports.reply(ADA, report.id, "Hello?"))).status).toBeUndefined();

    await run(reports => reports.setStatus(GRACE, "api", report.id, "closed"));
    expect(await refusal(() => run(reports => reports.reply(ADA, report.id, "One more thing."))))
        .toBe(FEEDBACK_REPORT_ERROR_CODES.closed);
    expect(await status()).toBe("closed");
    // The admins still write in a closed report, and reopen it by setting a status.
    await run(reports => reports.addEntry(GRACE, "api", report.id, "Reopening.", "public"));
    await run(reports => reports.setLinks(report.id, ["https://example.com/1"]));
    await run(reports => reports.setStatus(GRACE, "api", report.id, "investigating"));
    await run(reports => reports.reply(ADA, report.id, "Thanks."));
  });

  it("refuses a text that is not one, and an unknown report", async () => {
    let { run, count } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    let unknown = crypto.randomUUID();
    let long = "x".repeat(MAX_FEEDBACK_REPORT_TEXT_LENGTH + 1);
    for (let text of ["", "   ", long]) {
      expect(await refusal(() => run(reports => reports.reply(ADA, report.id, text))))
          .toBe("TypeError");
      expect(await refusal(() => run(reports => reports.addEntry(
          GRACE, "api", report.id, text, "public")))).toBe("TypeError");
    }
    expect(await refusal(() => run(reports => reports.addEntry(
        GRACE, "api", report.id, "Hello.", "everyone" as never)))).toBe("TypeError");
    expect(await count("entries")).toBe(0);

    expect(await refusal(() => run(reports => reports.reply(ADA, unknown, "Hi.")))).toBe(NOT_FOUND);
    expect(await refusal(() => run(reports => reports.getOwn("ada", unknown)))).toBe(NOT_FOUND);
    expect(await refusal(() => run(reports => reports.get(unknown)))).toBe(NOT_FOUND);
    expect(await refusal(() => run(reports => reports.addEntry(
        GRACE, "api", unknown, "Hi.", "public")))).toBe(NOT_FOUND);
    expect(await refusal(() => run(reports => reports.setStatus(GRACE, "api", unknown, "closed"))))
        .toBe(NOT_FOUND);
    expect(await refusal(() => run(reports => reports.setLinks(unknown, [])))).toBe(NOT_FOUND);
  });

  it("bounds the reporter's replies, the admins' answers and the admins' notes apart", async () => {
    let clock = fakeClock();
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    let full = FEEDBACK_REPORT_ERROR_CODES.threadFull;
    let admins = (visibility: "public" | "admins", times: number) => run(reports => {
      for (let i = 0; i < times; i++) {
        reports.addEntry(GRACE, "api", report.id, "Entry.", visibility);
      }
    });

    // The admins fill their notes: their answers and the reporter's replies still go in.
    await admins("admins", MAX_FEEDBACK_REPORT_THREAD_ENTRIES);
    expect(await refusal(() => admins("admins", 1))).toBe(full);
    await admins("public", MAX_FEEDBACK_REPORT_THREAD_ENTRIES - 1);
    await run(reports => reports.reply(ADA, report.id, "Reply 1."));

    // The reporter fills their side over two UTC days, 100 replies a day.
    let replies = (times: number) => run(reports => {
      for (let i = 0; i < times; i++) reports.reply(ADA, report.id, "Reply.");
    });
    await replies(MAX_FEEDBACK_REPORT_REPLIES_PER_DAY - 1);
    clock.nextDay();
    await replies(MAX_FEEDBACK_REPORT_REPLIES_PER_DAY);
    clock.nextDay();
    expect(await refusal(() => run(reports => reports.reply(ADA, report.id, "The 201st."))))
        .toBe(full);

    // After the reporter's 200th reply an admin still answers, and the reporter reads it.
    await run(reports => reports.markSeen("ada", report.id));
    let answer = await run(reports =>
        reports.addEntry(GRACE, "api", report.id, "Last word.", "public"));
    expect(await run(reports => reports.unseenCount("ada"))).toBe(1);
    let own = await run(reports => reports.getOwn("ada", report.id));
    expect(own.entries.at(-1)).toMatchObject({ id: answer.id, text: "Last word." });
    expect(own.entries).toHaveLength(2 * MAX_FEEDBACK_REPORT_THREAD_ENTRIES);
    // That was the admins' 200th answer: the 201st is refused, as their notes are.
    expect(await refusal(() => admins("public", 1))).toBe(full);
    expect(await refusal(() => admins("admins", 1))).toBe(full);

    // A full thread is still closed, and the change is entered in it.
    await run(reports => reports.setStatus(HEDY, "cli", report.id, "closed"));
    let read = await run(reports => reports.get(report.id));
    expect(read.status).toBe("closed");
    expect(read.entries).toHaveLength(3 * MAX_FEEDBACK_REPORT_THREAD_ENTRIES + 1);
    expect(read.entries.at(-1)).toMatchObject({
      text: "", status: "closed", visibility: "public", author: { name: "Hedy (admin)" },
    });
  });

  it("lets the reporter reply while the admins' answers are full, and the other way", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    // Two changes of status come first: each is a public line of the admins' and no answer, so
    // all 200 answers still go in after them.
    await run(reports => {
      reports.setStatus(GRACE, "api", report.id, "investigating");
      reports.setStatus(GRACE, "api", report.id, "answered");
      for (let i = 0; i < MAX_FEEDBACK_REPORT_THREAD_ENTRIES; i++) {
        reports.addEntry(GRACE, "api", report.id, "Answer.", "public");
      }
    });
    let entries = (await run(reports => reports.get(report.id))).entries;
    expect(entries.filter(entry => entry.text === "")).toHaveLength(2);
    expect(entries.filter(entry => entry.text === "Answer."))
        .toHaveLength(MAX_FEEDBACK_REPORT_THREAD_ENTRIES);
    expect(await refusal(() => run(reports => reports.addEntry(
        GRACE, "api", report.id, "The 201st.", "public"))))
        .toBe(FEEDBACK_REPORT_ERROR_CODES.threadFull);
    // Their notes are counted apart, and so are the reporter's replies and status lines.
    await run(reports => reports.addEntry(GRACE, "api", report.id, "A note.", "admins"));
    await run(reports => reports.reply(ADA, report.id, "Still here."));
    await run(reports => reports.setStatus(GRACE, "api", report.id, "answered"));
    await run(reports => reports.setStatus(GRACE, "api", report.id, "investigating"));
    expect(await refusal(() => run(reports => reports.addEntry(
        GRACE, "api", report.id, "The 201st.", "public"))))
        .toBe(FEEDBACK_REPORT_ERROR_CODES.threadFull);
  });

  it("refuses the reporter's 101st reply of a UTC day across their reports", async () => {
    let clock = fakeClock();
    let { run } = store();
    let first = await run(reports => reports.submit(ADA, input(), false));
    let second = await run(reports => reports.submit(ADA, input(), false));
    let bens = await run(reports => reports.submit(BEN, input(), false));
    await run(reports => {
      for (let i = 0; i < MAX_FEEDBACK_REPORT_REPLIES_PER_DAY - 1; i++) {
        reports.reply(ADA, i % 2 === 0 ? first.id : second.id, "Reply.");
      }
      // An admin's entries are not the reporter's replies, even written by the same account: the
      // 100th reply of the day still goes in after one.
      reports.addEntry(ADA, "api", bens.id, "As an admin.", "public");
      reports.reply(ADA, second.id, "The 100th.");
    });
    for (let id of [first.id, second.id]) {
      expect(await refusal(() => run(reports => reports.reply(ADA, id, "One more."))))
          .toBe(FEEDBACK_REPORT_ERROR_CODES.tooManyReplies);
    }
    await run(reports => reports.reply(BEN, bens.id, "Mine."));
    clock.nextDay();
    await run(reports => reports.reply(ADA, first.id, "A new day."));
  });
});

describe("the fix statuses", () => {
  const FIX_STATUSES = ["fixSuggested", "fixInProgress", "fixProposed"] as const;
  // The two a reporter never reads.
  const ADMINS_OWN = /fixSuggested|fixInProgress/;
  it("sets each of the three", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    for (let status of FIX_STATUSES) {
      await run(reports => reports.setStatus(GRACE, "api", report.id, status));
      let read = await run(reports => reports.get(report.id));
      expect(read.status).toBe(status);
      expect(read.entries.at(-1)).toMatchObject({ via: "api", text: "", status });
    }
    expect((await run(reports => reports.get(report.id))).entries).toHaveLength(3);
  });

  it.each(["fixSuggested", "fixInProgress"] as const)(
      "gives the reporter withAdmin for a fix that is suggested or in progress (%s)",
      async status => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.setStatus(GRACE, "api", report.id, status));
    let reply = await run(reports => reports.reply(ADA, report.id, "Any news?"));
    let own = await run(reports => reports.getOwn("ada", report.id));
    let page = await run(reports => reports.listOwn("ada"));

    expect(own.status).toBe("withAdmin");
    expect(page.reports.map(listed => listed.status)).toStrictEqual(["withAdmin"]);
    expect(own.entries.map(entry => entry.status)).toStrictEqual(["withAdmin", undefined]);
    expect(JSON.stringify([reply, own, page])).not.toMatch(ADMINS_OWN);

    // The admins read and filter by the status it has.
    let read = await run(reports => reports.get(report.id));
    expect(read.status).toBe(status);
    expect(read.entries[0].status).toBe(status);
    let listed = (query: object) => run(reports => reports.list({ limit: 10, ...query }));
    expect((await listed({})).reports.map(r => r.status)).toStrictEqual([status]);
    expect((await listed({ status })).reports.map(r => r.id)).toStrictEqual([report.id]);
    expect((await listed({ status: "withAdmin" })).reports).toStrictEqual([]);
  });

  // A move between two statuses, as setStatus() enters it: who reads the line, and what the
  // reporter reads on the report and on the line (null where they are read none).
  it.each([
    ["withAdmin", "fixSuggested", "admins", "withAdmin", null],
    ["fixSuggested", "fixInProgress", "admins", "withAdmin", null],
    ["fixInProgress", "withAdmin", "admins", "withAdmin", null],
    ["answered", "fixSuggested", "public", "withAdmin", "withAdmin"],
    ["fixInProgress", "fixProposed", "public", "fixProposed", "fixProposed"],
    ["fixProposed", "fixSuggested", "public", "withAdmin", "withAdmin"],
    ["fixSuggested", "closed", "public", "closed", "closed"],
    ["new", "fixSuggested", "public", "withAdmin", "withAdmin"],
  ] as const)("enters a move from %s to %s as a line for %s",
      async (old, set, visibility, reads, line) => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    if (old !== "new") {
      await run(reports => reports.setStatus(GRACE, "api", report.id, old));
    }
    let before = await run(reports => reports.getOwn("ada", report.id));
    await run(reports => reports.setStatus(HEDY, "cli", report.id, set));

    let read = await run(reports => reports.get(report.id));
    expect(read.status).toBe(set);
    expect(read.entries.at(-1)).toStrictEqual({
      id: expect.any(String), at: expect.any(Date),
      author: { id: "hedy@example.test", name: "Hedy (admin)" },
      visibility, via: "cli", text: "", status: set,
    });

    let own = await run(reports => reports.getOwn("ada", report.id));
    expect(own.status).toBe(reads);
    expect((await run(reports => reports.listOwn("ada"))).reports[0].status).toBe(reads);
    expect(JSON.stringify(own)).not.toMatch(ADMINS_OWN);
    if (line === null) {
      expect(own).toStrictEqual(before);
    } else {
      expect(own.entries).toHaveLength(before.entries.length + 1);
      expect(own.entries.at(-1)).toStrictEqual({
        id: read.entries.at(-1)!.id, at: expect.any(Date), author: { name: "Hedy (admin)" },
        visibility: "public", via: "cli", text: "", status: line,
      });
    }
  });

  it("reads fixProposed to the reporter as itself", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.setStatus(GRACE, "api", report.id, "fixProposed"));
    let own = await run(reports => reports.getOwn("ada", report.id));
    expect(own.status).toBe("fixProposed");
    expect(own.entries).toMatchObject([{ visibility: "public", text: "", status: "fixProposed" }]);
    expect((await run(reports => reports.listOwn("ada"))).reports[0].status).toBe("fixProposed");
  });

  it("lets the reporter reply to each of the three without moving it", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    for (let status of FIX_STATUSES) {
      await run(reports => reports.setStatus(GRACE, "api", report.id, status));
      let reply = await run(reports => reports.reply(ADA, report.id, `After ${status}.`));
      expect(reply).toStrictEqual({
        id: expect.any(String), at: expect.any(Date), author: { id: "ada", name: "Ada" },
        visibility: "public", text: `After ${status}.`,
      });
      expect((await run(reports => reports.get(report.id))).status).toBe(status);
    }
  });

  it("does not make a report unseen with an admins-only status line", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    let move = (status: "withAdmin" | "fixSuggested" | "fixInProgress") =>
        run(reports => reports.setStatus(GRACE, "api", report.id, status));
    await move("withAdmin");
    await move("fixSuggested");
    expect((await run(reports => reports.getOwn("ada", report.id))).unseen).toBe(false);
    expect(await run(reports => reports.unseenCount("ada"))).toBe(0);

    // Nor does it make an unseen answer seen.
    await run(reports => reports.addEntry(GRACE, "api", report.id, "Found it.", "public"));
    await move("fixInProgress");
    expect(await run(reports => reports.unseenCount("ada"))).toBe(1);
    await run(reports => reports.markSeen("ada", report.id));
    await move("withAdmin");
    expect((await run(reports => reports.getOwn("ada", report.id))).unseen).toBe(false);
    expect(await run(reports => reports.unseenCount("ada"))).toBe(0);
  });

  it("counts an admins-only status line as a change of status, never as a note", async () => {
    let { run } = store();
    let full = FEEDBACK_REPORT_ERROR_CODES.threadFull;
    let notes = (report: { id: string }) =>
        run(reports => {
          for (let i = 0; i < MAX_FEEDBACK_REPORT_THREAD_ENTRIES; i++) {
            reports.addEntry(GRACE, "api", report.id, "A note.", "admins");
          }
        });
    let adminsOnlyLines = async (report: { id: string }) =>
        (await run(reports => reports.get(report.id))).entries
            .filter(entry => entry.visibility === "admins" && entry.text === "").length;

    // A person's: any number of their moves leaves room for all of their notes.
    let persons = await run(reports => reports.submit(ADA, input(), false));
    await run(async reports => {
      await reports.setStatus(GRACE, "api", persons.id, "withAdmin");
      for (let i = 0; i < MAX_FEEDBACK_REPORT_THREAD_ENTRIES + 1; i++) {
        await reports.setStatus(
            GRACE, "api", persons.id, i % 2 === 0 ? "fixSuggested" : "fixInProgress");
      }
    });
    expect(await adminsOnlyLines(persons)).toBe(MAX_FEEDBACK_REPORT_THREAD_ENTRIES + 1);
    await notes(persons);
    expect(await refusal(() => run(reports => reports.addEntry(
        GRACE, "api", persons.id, "The 201st.", "admins")))).toBe(full);
    await run(reports => reports.setStatus(GRACE, "api", persons.id, "fixInProgress"));

  });
});

describe("the assignee", () => {
  const ASSIGNED = FEEDBACK_REPORT_ERROR_CODES.assigned;
  const GRACE_ID = "grace@example.test";
  const HEDY_ID = "hedy@example.test";
  const IVY: Person = { id: "ivy@example.test", name: "Ivy (admin)" };

  // What a report's thread says of its assignee, oldest first, as admins read it.
  const assignments = (read: { entries: FeedbackReportEntry[] }) =>
      read.entries.map(entry => entry.assignment).filter(assignment => assignment !== undefined);

  it("has none until an admin claims it, and names who, since when and how", async () => {
    let clock = fakeClock();
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    expect(await run(reports => reports.get(report.id))).not.toHaveProperty("assignee");
    expect((await run(reports => reports.list({ limit: 10 }))).reports[0])
        .not.toHaveProperty("assignee");

    clock.advance(1000);
    await run(reports => reports.claim(GRACE, "cli", report.id));
    let read = await run(reports => reports.get(report.id));
    expect(read.assignee).toStrictEqual(
        { id: GRACE_ID, name: "Grace (admin)", at: new Date(Date.now()), via: "cli" });
    expect(read.assignee!.at).toStrictEqual(read.entries[0].at);
    expect((await run(reports => reports.list({ limit: 10 }))).reports[0].assignee)
        .toStrictEqual(read.assignee);
  });

  it("leaves a report its caller already holds as it is", async () => {
    let clock = fakeClock();
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.claim(GRACE, "cli", report.id));
    let held = await run(reports => reports.get(report.id));

    clock.advance(1000);
    // However the second call arrived, and whoever it would take the report over from.
    await run(async reports => {
      await reports.claim(GRACE, "cli", report.id);
      await reports.claim(GRACE, "api", report.id, HEDY_ID);
      await reports.claim(GRACE, "api", report.id, GRACE_ID);
    });
    expect(await run(reports => reports.get(report.id))).toStrictEqual(held);
    expect(assignments(held)).toStrictEqual(["claimed"]);
  });

  it("refuses another admin's claim with a code of its own", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.claim(GRACE, "cli", report.id));
    let held = await run(reports => reports.get(report.id));

    for (let caller of ["api", "cli"] as const) {
      expect(await refusal(() => run(reports => reports.claim(HEDY, caller, report.id))))
          .toBe(ASSIGNED);
    }
    // A caller tells it from every other refusal of a write to a report.
    expect(new Set([ASSIGNED, NOT_FOUND, FEEDBACK_REPORT_ERROR_CODES.threadFull,
      FEEDBACK_REPORT_ERROR_CODES.closed]).size).toBe(4);
    expect(await refusal(() => run(reports => reports.claim(
        HEDY, "api", crypto.randomUUID())))).toBe(NOT_FOUND);
    expect(await run(reports => reports.get(report.id))).toStrictEqual(held);
  });

  it("lets exactly one of two racing claims win", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    let claims = [GRACE, HEDY].map(admin =>
        run(reports => reports.claim(admin, "api", report.id)));
    let outcomes = await Promise.allSettled(claims);

    let won = outcomes.flatMap((outcome, index) => outcome.status === "fulfilled" ? [index] : []);
    let lost = outcomes.flatMap(outcome => outcome.status === "rejected" ? [outcome.reason] : []);
    expect(won).toHaveLength(1);
    expect(lost.map(getFeedbackReportErrorCode)).toStrictEqual([ASSIGNED]);
    let read = await run(reports => reports.get(report.id));
    expect(read.assignee!.id).toBe([GRACE_ID, HEDY_ID][won[0]]);
    expect(assignments(read)).toStrictEqual(["claimed"]);
  });

  it("lets a person take a report over from the holder they name, and names it in the thread",
      async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    // Nobody holds it, so there is nothing to take over: it is a claim, whoever was named.
    await run(reports => reports.claim(GRACE, "api", report.id, HEDY_ID));
    await run(reports => reports.claim(HEDY, "cli", report.id, GRACE_ID));

    let read = await run(reports => reports.get(report.id));
    expect(read.assignee).toMatchObject({ id: HEDY_ID, name: "Hedy (admin)", via: "cli" });
    expect(assignments(read)).toStrictEqual(["claimed", "takenOver"]);
    expect(read.entries[1]).toMatchObject(
        { author: { id: HEDY_ID, name: "Hedy (admin)" }, via: "cli", assignment: "takenOver" });
    expect(read.assignee!.at).toStrictEqual(read.entries[1].at);
  });

  it("refuses a take-over from anyone but the admin who holds the report", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.claim(GRACE, "api", report.id));
    // Hedy took the report after Ivy read that Grace holds it.
    await run(reports => reports.claim(HEDY, "api", report.id, GRACE_ID));
    let held = await run(reports => reports.get(report.id));

    // From Grace, who held it; from the caller; from nobody who is an admin.
    for (let named of [GRACE_ID, IVY.id, "", "%"]) {
      expect(await refusal(() => run(reports => reports.claim(
          IVY, "api", report.id, named))), named).toBe(ASSIGNED);
    }
    expect(await run(reports => reports.get(report.id))).toStrictEqual(held);

    await run(reports => reports.claim(IVY, "cli", report.id, HEDY_ID));
    let read = await run(reports => reports.get(report.id));
    expect(read.assignee).toMatchObject({ id: IVY.id, via: "cli" });
    expect(assignments(read)).toStrictEqual(["claimed", "takenOver", "takenOver"]);
  });

  it("lets exactly one of two racing take-overs from one holder win", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.claim(GRACE, "api", report.id));
    let claims = [HEDY, IVY].map(admin =>
        run(reports => reports.claim(admin, "api", report.id, GRACE_ID)));
    let outcomes = await Promise.allSettled(claims);

    // The one that lost named Grace, who by then held nothing: it took the report from nobody.
    let won = outcomes.flatMap((outcome, index) => outcome.status === "fulfilled" ? [index] : []);
    let lost = outcomes.flatMap(outcome => outcome.status === "rejected" ? [outcome.reason] : []);
    expect(won).toHaveLength(1);
    expect(lost.map(getFeedbackReportErrorCode)).toStrictEqual([ASSIGNED]);
    let read = await run(reports => reports.get(report.id));
    expect(read.assignee!.id).toBe([HEDY_ID, IVY.id][won[0]]);
    expect(assignments(read)).toStrictEqual(["claimed", "takenOver"]);
  });

  it("releases by its holder alone", async () => {
    let { run } = store();
    for (let caller of ["api", "cli"] as const) {
      let report = await run(reports => reports.submit(ADA, input(), false));
      let filed = await run(reports => reports.get(report.id));
      // A report nobody holds is left as it is.
      await run(reports => reports.release(GRACE, caller, report.id));
      expect(await run(reports => reports.get(report.id))).toStrictEqual(filed);

      await run(reports => reports.claim(GRACE, caller, report.id));
      let held = await run(reports => reports.get(report.id));
      expect(await refusal(() => run(reports => reports.release(HEDY, caller, report.id))))
          .toBe(ASSIGNED);
      expect(await run(reports => reports.get(report.id))).toStrictEqual(held);

      await run(reports => reports.release(GRACE, caller, report.id));
      let released = await run(reports => reports.get(report.id));
      expect(released).not.toHaveProperty("assignee");
      expect(assignments(released)).toStrictEqual(["claimed", "released"]);
      expect(released.entries[1]).toMatchObject(
          { author: { id: GRACE_ID, name: "Grace (admin)" }, via: caller });
      await run(reports => reports.release(GRACE, caller, report.id));
      expect(await run(reports => reports.get(report.id))).toStrictEqual(released);

      expect(await refusal(() => run(reports => reports.release(
          GRACE, caller, crypto.randomUUID())))).toBe(NOT_FOUND);
    }
  });

  it("keeps a holder who is no longer an admin, until an admin takes the report over",
      async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.claim(GRACE, "api", report.id));

    // A deployment whose admins no longer include the holder: the store asks nobody who is one.
    let later = <T>(f: (reports: FeedbackReportsDurableObject) => T) => run(reports => {
      reports["env"] = { ...env, ADMINS: [HEDY.id] } as unknown as Cloudflare.Env;
      return f(reports);
    });
    expect((await later(reports => reports.get(report.id))).assignee)
        .toMatchObject({ id: GRACE_ID, name: "Grace (admin)" });
    expect((await later(reports => reports.list({ limit: 10, assignee: GRACE_ID }))).reports)
        .toHaveLength(1);
    expect(await refusal(() => later(reports => reports.claim(
        HEDY, "api", report.id)))).toBe(ASSIGNED);
    expect(await refusal(() => later(reports => reports.release(
        HEDY, "api", report.id)))).toBe(ASSIGNED);

    await later(reports => reports.claim(HEDY, "api", report.id, GRACE_ID));
    let read = await later(reports => reports.get(report.id));
    expect(read.assignee).toMatchObject({ id: HEDY_ID });
    expect(assignments(read)).toStrictEqual(["claimed", "takenOver"]);
  });

  it("filters the list by assignee and by nobody", async () => {
    let { run } = store();
    let file = () => run(reports => reports.submit(ADA, input(), false));
    let [a, b, c, d] = [await file(), await file(), await file(), await file()];
    // An admin whose id is longer than the store keeps holds a report under the id it shows.
    let long: Person =
        { id: `${"l".repeat(MAX_ADMIN_AUDIT_ARG_LENGTH)}@example.test`, name: "Lo" };
    await run(async reports => {
      await reports.claim(GRACE, "api", a.id);
      await reports.claim(HEDY, "api", b.id);
      await reports.claim(long, "api", d.id);
      await reports.setStatus(GRACE, "api", b.id, "investigating");
      await reports.setStatus(GRACE, "api", c.id, "investigating");
    });
    let shown = (await run(reports => reports.get(d.id))).assignee!.id;
    expect(shown).not.toBe(long.id);

    let listed = async (query: object) =>
        (await run(reports => reports.list({ limit: 10, ...query }))).reports.map(r => r.id);
    expect(await listed({ assignee: GRACE_ID })).toStrictEqual([a.id]);
    expect(await listed({ assignee: HEDY_ID })).toStrictEqual([b.id]);
    expect(await listed({ assignee: shown })).toStrictEqual([d.id]);
    expect(await listed({ assignee: long.id })).toStrictEqual([d.id]);
    expect(await listed({ assignee: "ada" })).toStrictEqual([]);
    expect(await listed({ unassigned: true })).toStrictEqual([c.id]);
    expect(await listed({ unassigned: false })).toStrictEqual([d.id, c.id, b.id, a.id]);
    // The filters combine, so a report somebody holds and nobody holds is none.
    expect(await listed({ assignee: GRACE_ID, unassigned: true })).toStrictEqual([]);
    expect(await listed({ assignee: HEDY_ID, status: "investigating" })).toStrictEqual([b.id]);
    expect(await listed({ assignee: HEDY_ID, status: "new" })).toStrictEqual([]);
    expect(await listed({ unassigned: true, status: "investigating" })).toStrictEqual([c.id]);
    expect(await listed({ unassigned: true, status: "new" })).toStrictEqual([]);

    // A released report is nobody's again.
    await run(reports => reports.release(GRACE, "api", a.id));
    expect(await listed({ assignee: GRACE_ID })).toStrictEqual([]);
    expect(await listed({ unassigned: true })).toStrictEqual([c.id, a.id]);

    expect(await refusal(() => run(reports => reports.list(
        { limit: 10, assignee: "a".repeat(1001) })))).toBe("TypeError");
  });

  it("writes each change as one admins-only line that names who and how", async () => {
    let { run, sql } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(async reports => {
      await reports.setStatus(GRACE, "api", report.id, "answered");
      await reports.claim(GRACE, "cli", report.id);
      await reports.claim(HEDY, "api", report.id, GRACE_ID);
      await reports.release(HEDY, "cli", report.id);
      await reports.claim(GRACE, "api", report.id);
    });

    let read = await run(reports => reports.get(report.id));
    let grace = { id: GRACE_ID, name: "Grace (admin)" };
    let hedy = { id: HEDY_ID, name: "Hedy (admin)" };
    let line = { id: expect.any(String), at: expect.any(Date), visibility: "admins", text: "" };
    expect(read.entries.slice(1)).toStrictEqual([
      { ...line, author: grace, via: "cli", assignment: "claimed" },
      { ...line, author: hedy, via: "api", assignment: "takenOver" },
      { ...line, author: hedy, via: "cli", assignment: "released" },
      { ...line, author: grace, via: "api", assignment: "claimed" },
    ]);
    for (let entry of read.entries.slice(1)) expect(entry).not.toHaveProperty("status");
    expect(new Set(read.entries.map(entry => entry.id)).size).toBe(5);
    // No change of assignee is a change of status, and the thread grew with each.
    expect(read.status).toBe("answered");
    expect(read.updatedAt).toStrictEqual(read.entries[4].at);
    expect(await sql("SELECT status, assignment FROM entries ORDER BY n")).toStrictEqual([
      { status: "answered", assignment: null }, { status: null, assignment: "claimed" },
      { status: null, assignment: "takenOver" }, { status: null, assignment: "released" },
      { status: null, assignment: "claimed" },
    ]);
  });

  it("never shows an assignee or an assignment line to the reporter", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.claim(GRACE, "api", report.id));
    expect(await refusal(() => run(reports => reports.claim(HEDY, "api", report.id))))
        .toBe(ASSIGNED);
    await run(async reports => {
      await reports.claim(HEDY, "cli", report.id, GRACE_ID);
      await reports.release(HEDY, "cli", report.id);
      await reports.claim(GRACE, "api", report.id);
    });
    expect(assignments(await run(reports => reports.get(report.id))))
        .toStrictEqual(["claimed", "takenOver", "released", "claimed"]);

    let reply = await run(reports => reports.reply(ADA, report.id, "Any news?"));
    let again = await run(reports => reports.submit(ADA, input(), false));
    let own = await run(reports => reports.getOwn("ada", report.id));
    let page = await run(reports => reports.listOwn("ada"));
    expect(own.entries).toStrictEqual([reply]);
    expect(page.reports.map(listed => listed.id)).toStrictEqual([again.id, report.id]);
    for (let read of [reply, again, own, ...page.reports]) {
      expect(read).not.toHaveProperty("assignee");
      expect(read).not.toHaveProperty("assignment");
      expect(JSON.stringify(read)).not.toMatch(
          /assign|claimed|takenOver|released|grace@example\.test|hedy@example\.test|wwww/);
    }
    // A change of assignee is no answer: the report stays seen.
    expect(own.unseen).toBe(false);
    expect(await run(reports => reports.unseenCount("ada"))).toBe(0);
  });

  it("keeps no holder that is not JSON", async () => {
    let { run, sql } = store();
    await run(reports => reports.submit(ADA, input(), false));
    await expect(sql("UPDATE reports SET assignee_id = 'x', assignee = 'not json'"))
        .rejects.toThrow(/CHECK constraint failed/);
  });
});

describe("a feedback report's links", () => {
  it("keeps each link as the URL it parsed to", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports =>
        reports.setLinks(report.id, ["HTTPS://Example.com/a b", "http://localhost:3000"]));
    expect((await run(reports => reports.get(report.id))).links)
        .toStrictEqual(["https://example.com/a%20b", "http://localhost:3000/"]);
  });

  it("refuses what is not an http or https URL, too many, and too long", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.setLinks(report.id, ["https://example.com/kept"]));
    let ok = "https://example.com/";
    let refused = [
      ["javascript:alert(1)"], ["data:text/html,<script>1</script>"], ["/tickets/1"],
      ["tickets.example/T-1"], ["ftp://example.com/a"], [""], [ok, "mailto:a@example.com"],
      [7 as never], Array.from({ length: MAX_FEEDBACK_REPORT_LINKS + 1 }, (_, i) => `${ok}${i}`),
      [`${ok}${"a".repeat(MAX_FEEDBACK_REPORT_LINK_LENGTH - ok.length + 1)}`],
      // Short enough as sent, too long once its spaces are encoded.
      [`${ok}${" a".repeat(900)}`],
    ];
    for (let links of refused) {
      expect(await refusal(() => run(reports => reports.setLinks(report.id, links))),
          String(links[0]).slice(0, 40)).toBe("TypeError");
    }
    expect((await run(reports => reports.get(report.id))).links)
        .toStrictEqual(["https://example.com/kept"]);

    let most = Array.from({ length: MAX_FEEDBACK_REPORT_LINKS }, (_, i) => `${ok}${i}`);
    most[0] = `${ok}${"a".repeat(MAX_FEEDBACK_REPORT_LINK_LENGTH - ok.length)}`;
    await run(reports => reports.setLinks(report.id, most));
    expect((await run(reports => reports.get(report.id))).links).toStrictEqual(most);
  });

  it("shows them to admins only", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.addEntry(GRACE, "api", report.id, "On it.", "public"));
    let reporters = async () => ({
      one: await run(reports => reports.getOwn("ada", report.id)),
      page: await run(reports => reports.listOwn("ada")),
      count: await run(reports => reports.unseenCount("ada")),
    });
    let before = await reporters();

    let links = ["https://tickets.example/T-1", "https://example.com/pull/2"];
    await run(reports => reports.setLinks(report.id, links));
    expect((await run(reports => reports.get(report.id))).links).toStrictEqual(links);
    expect((await run(reports => reports.list({ limit: 10 }))).reports[0].links)
        .toStrictEqual(links);

    let after = await reporters();
    expect(after).toStrictEqual(before);
    for (let own of [after.one, ...after.page.reports]) {
      expect("links" in own).toBe(false);
      expect("updatedAt" in own).toBe(false);
    }
    let read = JSON.stringify(after);
    expect(read).not.toContain("tickets.example");
    expect(read).not.toContain("example.com/pull");

    await run(reports => reports.setLinks(report.id, []));
    expect((await run(reports => reports.get(report.id))).links).toStrictEqual([]);
  });
});

describe("a feedback report's priority", () => {
  it("has none until an admin sets one, which only admins read, and takes it back", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.addEntry(GRACE, "api", report.id, "On it.", "public"));
    let reporters = async () => ({
      one: await run(reports => reports.getOwn("ada", report.id)),
      page: await run(reports => reports.listOwn("ada")),
      count: await run(reports => reports.unseenCount("ada")),
    });
    let before = await reporters();
    let admins = await run(reports => reports.get(report.id));
    expect("priority" in admins).toBe(false);

    await run(reports => reports.setPriority(report.id, "high"));
    let set = await run(reports => reports.get(report.id));
    expect(set).toStrictEqual({ ...admins, priority: "high" });
    expect((await run(reports => reports.list({ limit: 10 }))).reports[0].priority).toBe("high");
    // Nothing its reporter reads moved: no entry, no count, and no priority.
    let after = await reporters();
    expect(after).toStrictEqual(before);
    expect(JSON.stringify(after)).not.toContain("priority");

    await run(reports => reports.setPriority(report.id, null));
    expect(await run(reports => reports.get(report.id))).toStrictEqual(admins);
  });

  it("refuses a priority that is not one, and an unknown report", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    for (let invalid of ["urgent", "", undefined, 1]) {
      expect(await refusal(() => run(reports =>
          reports.setPriority(report.id, invalid as never))), String(invalid)).toBe("TypeError");
    }
    expect(await refusal(() => run(reports => reports.setPriority(crypto.randomUUID(), "low"))))
        .toBe(FEEDBACK_REPORT_ERROR_CODES.notFound);
    expect("priority" in await run(reports => reports.get(report.id))).toBe(false);
  });
});

type NotedGrant = FeedbackReportGrant & { workspaceId?: string };

function workspaceGrant(patch: Partial<NotedGrant> = {}): NotedGrant {
  return {
    id: crypto.randomUUID(), scope: "workspace", workspaceId: "w1",
    expiresAt: new Date(Date.now() + 72 * HOUR_MS), ...patch,
  };
}

function accountGrant(patch: Partial<NotedGrant> = {}): NotedGrant {
  return {
    id: crypto.randomUUID(), scope: "account", expiresAt: new Date(Date.now() + 72 * HOUR_MS),
    ...patch,
  };
}

function shown({ workspaceId: _workspaceId, ...grant }: NotedGrant): FeedbackReportGrant {
  return grant;
}

describe("the grant given with a feedback report", () => {
  it("links a workspace's grant to its owner's report of that workspace", async () => {
    let { run, sql } = store();
    let report = await run(reports => reports.submit(
        ADA, input({ context: { workspaceId: "w1" } }), true));
    let grant = workspaceGrant();
    await run(reports => {
      reports.checkGrantLink("ada", report.id, { scope: "workspace", workspaceId: "w1" });
      reports.noteGrant("ada", grant, report.id);
    });

    for (let read of [
      await run(reports => reports.getOwn("ada", report.id)),
      (await run(reports => reports.listOwn("ada"))).reports[0],
      await run(reports => reports.get(report.id)),
      (await run(reports => reports.list({ limit: 10 }))).reports[0],
    ]) {
      expect(read.grant).toStrictEqual(shown(grant));
    }
    expect(await sql("SELECT * FROM grants")).toStrictEqual([{
      id: grant.id, owner_id: "ada", scope: "workspace", workspace_id: "w1",
      expires_at: grant.expiresAt.getTime(), ended_at: null,
    }]);
  });

  it("refuses a report that is another user's, names another workspace, or holds a live grant",
      async () => {
    let { run, sql, count } = store();
    let adas = await run(reports => reports.submit(
        ADA, input({ context: { workspaceId: "w1" } }), true));
    let bens = await run(reports => reports.submit(
        BEN, input({ context: { workspaceId: "w1" } }), false));
    let home = await run(reports => reports.submit(ADA, input(), false));
    let unknown = crypto.randomUUID();
    let cases: [string, string, NotedGrant][] = [
      ["ada", bens.id, workspaceGrant()],
      ["ada", unknown, workspaceGrant()],
      ["ada", adas.id, workspaceGrant({ workspaceId: "w2" })],
      // A report from the home page names no workspace for a workspace's grant to cover.
      ["ada", home.id, workspaceGrant()],
      ["ada", home.id, workspaceGrant({ workspaceId: undefined })],
      ["ada", adas.id, { ...accountGrant(), scope: "deployment" as never }],
    ];
    let before = await sql("SELECT * FROM reports ORDER BY seq");
    for (let [owner, reportId, grant] of cases) {
      let link = { scope: grant.scope, workspaceId: grant.workspaceId, grantId: grant.id };
      expect(await refusal(() => run(reports => reports.checkGrantLink(owner, reportId, link))))
          .toBe(NOT_FOUND);
      expect(await refusal(() => run(reports => reports.noteGrant(owner, grant, reportId))))
          .toBe(NOT_FOUND);
    }
    expect(await count("grants")).toBe(0);
    expect(await sql("SELECT * FROM reports ORDER BY seq")).toStrictEqual(before);

    // A live grant is not replaced by another, and is noted again under its own id.
    let live = workspaceGrant();
    await run(reports => reports.noteGrant("ada", live, adas.id));
    let other = workspaceGrant();
    expect(await refusal(() => run(reports => reports.checkGrantLink(
        "ada", adas.id, { scope: "workspace", workspaceId: "w1", grantId: other.id }))))
        .toBe(NOT_FOUND);
    expect(await refusal(() => run(reports => reports.checkGrantLink(
        "ada", adas.id, { scope: "workspace", workspaceId: "w1" })))).toBe(NOT_FOUND);
    expect(await refusal(() => run(reports => reports.noteGrant("ada", other, adas.id))))
        .toBe(NOT_FOUND);
    await run(reports => {
      reports.checkGrantLink("ada", adas.id,
          { scope: "workspace", workspaceId: "w1", grantId: live.id });
      reports.noteGrant("ada", live, adas.id);
    });
    expect((await run(reports => reports.get(adas.id))).grant).toStrictEqual(shown(live));
    expect(await count("grants")).toBe(1);

    // Another owner's grant under the same id is not this row's, with a report or without.
    let bensHome = await run(reports => reports.submit(BEN, input(), false));
    let forged = accountGrant({ id: live.id, endedAt: new Date() });
    expect(await refusal(() => run(reports => reports.noteGrant("ben", forged, bensHome.id))))
        .toBe(NOT_FOUND);
    await run(reports => reports.noteGrant("ben", forged));
    expect((await run(reports => reports.get(adas.id))).grant).toStrictEqual(shown(live));
    expect((await run(reports => reports.get(bensHome.id))).grant).toBeUndefined();
  });

  it("links a workspace's grant to the report of the collaborator who gave it", async () => {
    let { run, sql } = store();
    let bens = await run(reports => reports.submit(
        BEN, input({ context: { workspaceId: "w1" } }), false));
    let grant = workspaceGrant();
    // The grant is the workspace's, whose owner is Ada; the report is its giver's.
    expect(await refusal(() => run(reports => reports.noteGrant("ada", grant, bens.id))))
        .toBe(NOT_FOUND);
    await run(reports => {
      reports.checkGrantLink("ben", bens.id, { scope: "workspace", workspaceId: "w1" });
      reports.noteGrant("ada", grant, bens.id, "ben");
    });
    expect((await run(reports => reports.getOwn("ben", bens.id))).grant)
        .toStrictEqual(shown(grant));
    expect(await sql("SELECT id, owner_id FROM grants"))
        .toStrictEqual([{ id: grant.id, owner_id: "ada" }]);

    // Its end reaches the report as the workspace's owner's does.
    let ended = { ...grant, endedAt: new Date() };
    await run(reports => reports.noteGrant("ada", ended));
    expect((await run(reports => reports.get(bens.id))).grant).toStrictEqual(shown(ended));
  });

  it("links an account-wide grant only to a report whose workspace it covers", async () => {
    let { run } = store();
    let collaborates = await run(reports => reports.submit(
        ADA, input({ context: { workspaceId: "w-shared" } }), false));
    let owns = await run(reports => reports.submit(
        ADA, input({ context: { workspaceId: "w-own" } }), true));
    let home = await run(reports => reports.submit(ADA, input(), false));
    let grant = accountGrant();

    expect(await refusal(() => run(reports => reports.checkGrantLink(
        "ada", collaborates.id, { scope: "account" })))).toBe(NOT_FOUND);
    expect(await refusal(() => run(reports => reports.noteGrant("ada", grant, collaborates.id))))
        .toBe(NOT_FOUND);
    for (let report of [owns, home]) {
      await run(reports => {
        reports.checkGrantLink("ada", report.id, { scope: "account" });
        reports.noteGrant("ada", grant, report.id);
      });
      expect((await run(reports => reports.get(report.id))).grant).toStrictEqual(shown(grant));
    }
    expect((await run(reports => reports.get(collaborates.id))).grant).toBeUndefined();
  });

  it("replaces a report's grant once it was ended or has expired", async () => {
    let clock = fakeClock();
    let { run, sql } = store();
    let report = await run(reports => reports.submit(
        ADA, input({ context: { workspaceId: "w1" } }), true));
    let first = workspaceGrant();
    await run(reports => reports.noteGrant("ada", first, report.id));

    // Ended early: the copy says so, and the next grant takes its place.
    let ended = { ...first, endedAt: new Date() };
    await run(reports => reports.noteGrant("ada", ended));
    expect((await run(reports => reports.getOwn("ada", report.id))).grant)
        .toStrictEqual(shown(ended));
    let second = workspaceGrant();
    await run(reports => {
      reports.checkGrantLink("ada", report.id, { scope: "workspace", workspaceId: "w1" });
      reports.noteGrant("ada", second, report.id);
    });
    expect((await run(reports => reports.get(report.id))).grant).toStrictEqual(shown(second));

    // Expired: live until its end, then replaced.
    clock.advance(72 * HOUR_MS - 1);
    let third = workspaceGrant();
    expect(await refusal(() => run(reports => reports.noteGrant("ada", third, report.id))))
        .toBe(NOT_FOUND);
    clock.advance(1);
    await run(reports => reports.noteGrant("ada", third, report.id));
    expect((await run(reports => reports.get(report.id))).grant).toStrictEqual(shown(third));
    // Each replaced grant's row went with its link.
    expect(await sql("SELECT id FROM grants")).toStrictEqual([{ id: third.id }]);
  });

  it("shows a renewed grant's end on every report linked to it", async () => {
    let { run, sql } = store();
    let one = await run(reports => reports.submit(ADA, input(), false));
    let two = await run(reports => reports.submit(
        ADA, input({ context: { workspaceId: "w-own" } }), true));
    let grant = accountGrant();
    let later = (from: NotedGrant) =>
        ({ ...from, expiresAt: new Date(from.expiresAt.getTime() + 24 * HOUR_MS) });
    let bothShow = async (expected: NotedGrant) => {
      for (let report of [one, two]) {
        expect((await run(reports => reports.get(report.id))).grant)
            .toStrictEqual(shown(expected));
      }
    };

    // Given with a second report after a renewal: its one row takes the later end, for both.
    await run(reports => reports.noteGrant("ada", grant, one.id));
    let linkedAgain = later(grant);
    await run(reports => reports.noteGrant("ada", linkedAgain, two.id));
    await bothShow(linkedAgain);
    let renewed = later(linkedAgain);
    await run(reports => reports.noteGrant("ada", renewed));
    await bothShow(renewed);

    // The same end noted twice leaves the one row as it was.
    let ended = { ...renewed, endedAt: new Date() };
    await run(reports => reports.noteGrant("ada", ended));
    let rows = await sql("SELECT * FROM grants");
    expect(rows).toHaveLength(1);
    await run(reports => reports.noteGrant("ada", ended));
    expect(await sql("SELECT * FROM grants")).toStrictEqual(rows);
    expect((await run(reports => reports.getOwn("ada", two.id))).grant).toStrictEqual(shown(ended));
  });

  it("keeps a row only while a report names it, whatever an owner repeats", async () => {
    let { run, count } = store();
    let ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await run(reports => reports.submit(
          ADA, input({ context: { workspaceId: "w1" } }), true))).id);
    }
    // A fresh grant given with the report, then ended, a thousand times over.
    let turns = (reportId: string) => run(reports => {
      for (let i = 0; i < 1000; i++) {
        let grant = workspaceGrant();
        reports.noteGrant("ada", grant, reportId);
        reports.noteGrant("ada", { ...grant, endedAt: new Date() });
      }
    });
    await turns(ids[0]);
    expect(await count("grants")).toBe(1);
    await turns(ids[1]);
    await turns(ids[2]);
    expect(await count("grants")).toBe(3);

    // A grant no report names is not stored: given without a report, renewed, ended.
    let unlinked = workspaceGrant();
    await run(reports => {
      reports.noteGrant("ada", unlinked);
      reports.noteGrant("ada", { ...unlinked, endedAt: new Date() });
      reports.noteGrant("ada", accountGrant());
    });
    expect(await count("grants")).toBe(3);
  });

  it("keeps an account-wide grant's one row until its last report takes another", async () => {
    let { run, sql } = store();
    let one = await run(reports => reports.submit(ADA, input(), false));
    let two = await run(reports => reports.submit(ADA, input(), false));
    let shared = accountGrant();
    await run(reports => {
      reports.noteGrant("ada", shared, one.id);
      reports.noteGrant("ada", shared, two.id);
      reports.noteGrant("ada", { ...shared, endedAt: new Date() });
    });
    let ids = async () =>
        (await sql<{ id: string }>("SELECT id FROM grants ORDER BY id")).map(row => row.id);
    expect(await ids()).toStrictEqual([shared.id]);

    let next = accountGrant();
    await run(reports => reports.noteGrant("ada", next, one.id));
    expect(await ids()).toStrictEqual([shared.id, next.id].toSorted());
    expect((await run(reports => reports.get(two.id))).grant?.id).toBe(shared.id);
    await run(reports => reports.noteGrant("ada", next, two.id));
    expect(await ids()).toStrictEqual([next.id]);
  });
});

describe("listing feedback reports", () => {
  it("pages a reporter's 120 reports as 50, 50 and 20, newest first", async () => {
    let clock = fakeClock();
    let { run } = store();
    let filed: string[] = [];
    for (let day = 0; day < 6; day++) {
      filed.push(...await run(async reports => {
        let ids: string[] = [];
        for (let i = 0; i < MAX_FEEDBACK_REPORTS_PER_DAY; i++) {
          ids.push((await reports.submit(ADA, input(), false)).id);
          // Another reporter's reports lie between them.
          if (i % 5 === 0) await reports.submit(BEN, input(), false);
        }
        return ids;
      }));
      clock.nextDay();
    }

    let pages: string[][] = [];
    let cursor: string | undefined;
    do {
      let page = await run(reports => reports.listOwn("ada", cursor));
      pages.push(page.reports.map(report => report.id));
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    expect(pages.map(page => page.length)).toStrictEqual([FEEDBACK_REPORT_PAGE_SIZE, 50, 20]);
    expect(pages.flat()).toStrictEqual(filed.toReversed());

    // A reporter's cursor is the id of one of their own reports. A report's number is none: it
    // would place the reporter's reports among everybody's, and so count the others'.
    let first = await run(reports => reports.listOwn("ada"));
    expect(first.nextCursor).toBe(filed.at(-FEEDBACK_REPORT_PAGE_SIZE));
    let bens = await run(reports => reports.listOwn("ben"));
    expect(bens.reports).toHaveLength(24);
    expect(bens.nextCursor).toBeUndefined();
    let older = await run(reports => reports.listOwn("ben", bens.reports[0].id));
    expect(older.reports).toStrictEqual(bens.reports.slice(1));
    for (let invalid of ["", "abc", "-1", "1", "40", "100000", filed[0], crypto.randomUUID()]) {
      expect(await refusal(() => run(reports => reports.listOwn("ben", invalid))), invalid)
          .toBe("TypeError");
    }
    for (let invalid of ["", "abc", "-1", "1.5", "1e3", " 7", "9".repeat(30), filed[0]]) {
      expect(await refusal(() => run(reports => reports.list({ cursor: invalid, limit: 10 }))),
          invalid).toBe("TypeError");
    }
  });

  it("filters the admins' list, and pages it by a cursor", async () => {
    let { run } = store();
    let file = (who: Person, workspaceId?: string) => run(reports =>
        reports.submit(who, input({ context: { workspaceId } }), false));
    let a = await file(ADA, "w1");
    let b = await file(BEN, "w1");
    let c = await file(ADA, "w2");
    let d = await file(BEN);
    await run(reports => {
      reports.setStatus(GRACE, "api", c.id, "investigating");
      reports.setPriority(a.id, "low");
      reports.setPriority(b.id, "high");
      reports.setPriority(c.id, "high");
    });

    let listed = async (query: object) =>
        (await run(reports => reports.list({ limit: 10, ...query }))).reports.map(r => r.id);
    expect(await listed({})).toStrictEqual([d.id, c.id, b.id, a.id]);
    expect(await listed({ status: "new" })).toStrictEqual([d.id, b.id, a.id]);
    expect(await listed({ status: "investigating" })).toStrictEqual([c.id]);
    expect(await listed({ priority: "high" })).toStrictEqual([c.id, b.id]);
    expect(await listed({ unprioritized: true })).toStrictEqual([d.id]);
    expect(await listed({ unprioritized: true, priority: "high" })).toStrictEqual([]);
    expect(await listed({ reporter: "ada" })).toStrictEqual([c.id, a.id]);
    expect(await listed({ workspace: "w1" })).toStrictEqual([b.id, a.id]);
    expect(await listed({ workspace: "w1", priority: "high", reporter: "ben" }))
        .toStrictEqual([b.id]);
    expect(await listed({ status: "closed" })).toStrictEqual([]);

    let first = await run(reports => reports.list({ limit: 3 }));
    expect(first.reports.map(r => r.id)).toStrictEqual([d.id, c.id, b.id]);
    let rest = await run(reports => reports.list({ limit: 3, cursor: first.nextCursor }));
    expect(rest.reports.map(r => r.id)).toStrictEqual([a.id]);
    expect("nextCursor" in rest).toBe(false);
    // Exactly a page's worth leaves no cursor.
    expect("nextCursor" in await run(reports => reports.list({ limit: 4 }))).toBe(false);

    for (let query of [{ limit: 0 }, { limit: 201 }, { limit: 1.5 },
        { reporter: "r".repeat(1001) }, { workspace: "w".repeat(1001) }]) {
      expect(await refusal(() => run(reports => reports.list({ limit: 10, ...query }))),
          JSON.stringify(query).slice(0, 30)).toBe("TypeError");
    }
  });

  it("gives the reporter an admin's name without their id, and the admins both", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => {
      reports.reply(ADA, report.id, "Any news?");
      reports.addEntry(GRACE, "api", report.id, "Looking.", "public");
      reports.setStatus(GRACE, "api", report.id, "investigating");
    });
    let own = await run(reports => reports.getOwn("ada", report.id));
    expect(own.entries.map(entry => entry.author)).toStrictEqual(
        [{ id: "ada", name: "Ada" }, { name: "Grace (admin)" }, { name: "Grace (admin)" }]);
    expect(own.entries.map(entry => Object.keys(entry.author)))
        .toStrictEqual([["id", "name"], ["name"], ["name"]]);
    expect(JSON.stringify(own)).not.toContain("grace@example.test");
    expect((await run(reports => reports.get(report.id))).entries.map(entry => entry.author.id))
        .toStrictEqual(["ada", "grace@example.test", "grace@example.test"]);

    // The rule is how the entry was written, so it holds for an admin who filed the report.
    let graces = await run(reports => reports.submit(GRACE, input(), false));
    await run(reports => {
      reports.reply(GRACE, graces.id, "As the reporter.");
      reports.addEntry(GRACE, "cli", graces.id, "As an admin.", "public");
    });
    expect((await run(reports => reports.getOwn(GRACE.id, graces.id)))
        .entries.map(entry => entry.author))
        .toStrictEqual([{ id: "grace@example.test", name: "Grace (admin)" },
          { name: "Grace (admin)" }]);
  });
});

describe("the feedback report image bucket", () => {
  it("is bound in the pool", async () => {
    let key = `probe/${crypto.randomUUID()}`;
    await env.FEEDBACK_IMAGES.put(key, "bytes");
    let object = await env.FEEDBACK_IMAGES.get(key);
    expect(await object?.text()).toBe("bytes");
    await env.FEEDBACK_IMAGES.delete(key);
    expect(await env.FEEDBACK_IMAGES.head(key)).toBeNull();
  });
});

// What AdminSettings answers while its admins have chosen a retention of `days`.
function chose(days: number): () => Promise<AdminConfig> {
  return async () => ({ ...DEFAULT_ADMIN_CONFIG, feedbackReportRetentionDays: days });
}

describe("feedback report retention", () => {
  it("deletes a report a day past the retention, with its thread", async () => {
    let clock = fakeClock();
    let { run, sql, count } = store();
    let old = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => {
      reports.reply(ADA, old.id, "Hello?");
      reports.addEntry(GRACE, "api", old.id, "A note.", "admins");
    });
    clock.advance(2 * DAY_MS);
    let young = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.reply(ADA, young.id, "Kept."));

    // 90 days after the first was filed, to the millisecond, it is not yet past the retention.
    clock.advance(88 * DAY_MS);
    await run((reports, state) => {
      answerRetention(state, chose(90));
      return reports.alarm();
    });
    expect(await count("reports")).toBe(2);

    clock.advance(DAY_MS);
    await run(reports => reports.alarm());
    expect((await run(reports => reports.list({ limit: 10 }))).reports.map(report => report.id))
        .toStrictEqual([young.id]);
    expect(await refusal(() => run(reports => reports.getOwn("ada", old.id)))).toBe(NOT_FOUND);
    expect(await sql("SELECT text FROM entries")).toStrictEqual([{ text: "Kept." }]);
    // A report remains, so it comes back in a day.
    expect(await run((_reports, state) => state.storage.getAlarm())).toBe(Date.now() + DAY_MS);
  });

  it("asks AdminSettings for the retention each time it runs", async () => {
    let clock = fakeClock();
    let { run, count } = store();
    await run(reports => reports.submit(ADA, input(), false));
    clock.advance(100 * DAY_MS);
    let days = 400;
    let asked = 0;
    await run((reports, state) => {
      answerRetention(state, () => { asked++; return chose(days)(); });
      return reports.alarm();
    });
    expect(await count("reports")).toBe(1);
    // Lowered since: the next run, a day later, deletes by the retention then in force.
    days = 95;
    clock.advance(DAY_MS);
    await run(reports => reports.alarm());
    expect(asked).toBe(2);
    expect(await count("reports")).toBe(0);
  });

  it("sweeps no sooner than the last sweep set, however soon a watcher's delivery wakes it",
      async () => {
    let clock = fakeClock();
    let { run, count } = store();
    await run(reports => reports.submit(ADA, input(), false));
    // Half a day short of the retention: nothing is due, and the next sweep is a day ahead.
    clock.advance(89 * DAY_MS + DAY_MS / 2);
    let asked = 0;
    await run((reports, state) => {
      answerRetention(state, () => { asked++; return chose(90)(); });
      return reports.alarm();
    });
    expect(await run((_reports, state) => state.storage.getAlarm())).toBe(Date.now() + DAY_MS);

    // Past the retention now, but an alarm brought forward before then sweeps nothing.
    clock.advance(DAY_MS * 3 / 4);
    await run(reports => reports.alarm());
    expect([asked, await count("reports")]).toStrictEqual([1, 1]);

    clock.advance(DAY_MS / 4);
    await run(reports => reports.alarm());
    expect([asked, await count("reports")]).toStrictEqual([2, 0]);
  });

  it("deletes nothing when the retention cannot be asked, and comes back in an hour", async () => {
    let clock = fakeClock();
    let logged = vi.spyOn(console, "error").mockImplementation(() => {});
    let { run, count } = store();
    await run(reports => reports.submit(ADA, input(), false));
    clock.advance(1000 * DAY_MS);
    await run((reports, state) => {
      answerRetention(state, async () => { throw new Error("AdminSettings is unavailable"); });
      return reports.alarm();
    });
    expect(await count("reports")).toBe(1);
    expect(await run((_reports, state) => state.storage.getAlarm())).toBe(Date.now() + HOUR_MS);
    expect(logged.mock.calls.map(([entry]) => (entry as { event?: string }).event))
        .toStrictEqual(["feedback-reports.prune.failed"]);
  });

  it("holds a stored retention up to the deployment's floor", async () => {
    let clock = fakeClock();
    let { run, count } = store();
    await run(reports => reports.submit(ADA, input(), false));
    clock.advance(30 * DAY_MS);
    await run(reports => reports.submit(ADA, input(), false));
    clock.advance(6 * DAY_MS);

    // The pool sets no FEEDBACK_REPORT_RETENTION_MIN_DAYS: the floor is 90 days, whatever is stored.
    await run((reports, state) => {
      answerRetention(state, chose(1));
      return reports.alarm();
    });
    expect(await count("reports")).toBe(2);

    // With the floor at 7 days, the next run a day later deletes the first report, 37 days old,
    // and keeps the second.
    clock.advance(DAY_MS);
    await run((_reports, state) => new FeedbackReportsDurableObject(
        state, { ...env, FEEDBACK_REPORT_RETENTION_MIN_DAYS: "7" } as unknown as Cloudflare.Env)
        .alarm());
    expect(await count("reports")).toBe(1);
  });

  it("deletes 100 reports a run, a minute apart, and stops once the store is empty", async () => {
    let clock = fakeClock();
    let { run, count } = store();
    await run(async reports => {
      for (let who = 0; who < 6; who++) {
        for (let i = 0; i < MAX_FEEDBACK_REPORTS_PER_DAY; i++) {
          await reports.submit({ id: `user-${who}`, name: "User" }, input(), false);
        }
      }
    });
    clock.advance(91 * DAY_MS);
    await run((reports, state) => {
      answerRetention(state, chose(90));
      return reports.alarm();
    });
    expect(await count("reports")).toBe(20);
    expect(await run((_reports, state) => state.storage.getAlarm())).toBe(Date.now() + 60_000);

    clock.advance(60_000);
    await run(reports => reports.alarm());
    expect(await count("reports")).toBe(0);
    // Nothing is left to prune, so no alarm is left set: the next report sets it.
    expect(await run((_reports, state) => state.storage.getAlarm())).toBeNull();
  });

  it("deletes a report's grant row with it, unless another report names it", async () => {
    let clock = fakeClock();
    let { run, sql, count } = store();
    let old = await run(reports => reports.submit(ADA, input(), false));
    let oldToo = await run(reports => reports.submit(
        ADA, input({ context: { workspaceId: "w1" } }), true));
    let shared = accountGrant();
    let own = workspaceGrant();
    clock.advance(50 * DAY_MS);
    let young = await run(reports => reports.submit(ADA, input(), false));
    await run((reports, state) => {
      answerRetention(state, chose(90));
      reports.noteGrant("ada", shared, old.id);
      reports.noteGrant("ada", shared, young.id);
      reports.noteGrant("ada", own, oldToo.id);
    });

    clock.advance(41 * DAY_MS);
    await run(reports => reports.alarm());
    expect(await count("reports")).toBe(1);
    expect(await sql("SELECT id FROM grants")).toStrictEqual([{ id: shared.id }]);
    // The end of a pruned report's grant, noted again, stores nothing.
    await run(reports => reports.noteGrant("ada", { ...own, endedAt: new Date() }));
    expect(await sql("SELECT id FROM grants")).toStrictEqual([{ id: shared.id }]);

    clock.advance(50 * DAY_MS);
    await run(reports => reports.alarm());
    expect(await count("reports")).toBe(0);
    expect(await count("grants")).toBe(0);
  });

  it("reaches the deployment's AdminSettings, whose default retention is 90 days", async () => {
    let clock = fakeClock();
    let { run, count } = store();
    await run(reports => reports.submit(ADA, input(), false));
    clock.advance(89 * DAY_MS);
    await run(reports => reports.alarm());
    expect(await count("reports")).toBe(1);
    clock.advance(2 * DAY_MS);
    await run(reports => reports.alarm());
    expect(await count("reports")).toBe(0);
  });
});

// The reporter's and the admins' methods over real sessions (AuthenticatedApi and AdminApi),
// against the deployment's own store.
describe("feedback reports over a user's and an admin's session", () => {
  const ORIGIN = "https://workshop.example";

  // A PublicApi session on a deployment whose admins are `admins`. No admin config is stored
  // for the session Worker: every read of it gets the defaults (signups open).
  async function connect(admins: string[] = []): Promise<RpcStub<PublicApi>> {
    // The first /api request installs the bundled blueprints, which needs storage this test
    // lacks.
    let ctx = createExecutionContext();
    Object.defineProperty(ctx, "exports", { value: Object.create(ctx.exports, {
      AdminSettings: { value: { getByName: () => ({
        ensureBundledBlueprintsInstalled: async () => true,
      }) } },
    }) });
    let deployment = { ...env, ADMINS: admins, BLUEPRINTS: { get: async () => null } };
    let response = await server.fetch(
        new Request(`${ORIGIN}/api`, { headers: { Upgrade: "websocket", Origin: ORIGIN } }),
        deployment as unknown as Cloudflare.Env, ctx);
    expect(response.status).toBe(101);
    let socket = response.webSocket;
    if (!socket) throw new TypeError("Expected a WebSocket response.");
    socket.accept();
    return newWebSocketRpcSession<PublicApi>(socket);
  }

  // A password account named `name`, and what authenticates as it.
  async function account(name: string): Promise<{ username: string; token: string }> {
    let username = `${name}${crypto.randomUUID().replaceAll("-", "")}`;
    let secret = await env.TEST_USER.getByName(username)
        .createAccount(username, name, new Uint8Array([1, 2, 3]));
    return { username, token: `${username}:${secret}` };
  }

  // How many records the deployment's admin audit log holds.
  async function auditCount(): Promise<number> {
    return (await env.TEST_ADMIN_AUDIT.getByName("").list({ limit: 200 }, 90)).records.length;
  }

  it("files a report as the session's user and keeps it from everyone else", async () => {
    let ada = await account("Ada");
    let ben = await account("Ben");
    using api = await connect();
    using session = api.authenticate(ada.token);
    using other = api.authenticate(ben.token);

    let report = await session.submitFeedbackReport(input({ context: { appVersion: "1.2.3" } }));
    expect(report).toStrictEqual({
      id: expect.any(String), filedAt: expect.any(Date),
      reporter: { id: ada.username, name: "Ada" },
      text: "The export button does nothing.",
      context: { appVersion: "1.2.3" }, status: "new", images: [], unseen: false,
    });
    expect(await session.getFeedbackReport(report.id)).toStrictEqual({ ...report, entries: [] });
    expect(await session.listFeedbackReports()).toStrictEqual({ reports: [report] });
    expect(await session.getUnseenFeedbackReportCount()).toBe(0);

    expect(await refusal(() => other.getFeedbackReport(report.id))).toBe(NOT_FOUND);
    expect(await refusal(() => other.replyToFeedbackReport(report.id, "Mine too"))).toBe(NOT_FOUND);
    expect(await refusal(() => other.markFeedbackReportSeen(report.id))).toBe(NOT_FOUND);
    expect(await refusal(() => other.readFeedbackReportImage(report.id, "image"))).toBe(NOT_FOUND);
    expect(await refusal(() => session.getFeedbackReport("no-such-report"))).toBe(NOT_FOUND);
    expect(await other.listFeedbackReports()).toStrictEqual({ reports: [] });
  });

  it("refuses a report naming a workspace that is not one, and files nothing", async () => {
    let ada = await account("Ada");
    using api = await connect();
    using session = api.authenticate(ada.token);
    let unknown = env.TEST_OVERSEER.newUniqueId().toString();
    for (let workspaceId of ["not-a-workspace-id", unknown]) {
      expect(await refusal(() => session.submitFeedbackReport(input({ context: { workspaceId } }))))
          .toBe(FEEDBACK_REPORT_ERROR_CODES.contextNotFound);
    }
    expect(await session.listFeedbackReports()).toStrictEqual({ reports: [] });
  });

  it("files a report about a workspace on the workspace's word of who its reporter is",
      async () => {
    let ada = await account("Ada");
    let ben = await account("Ben");
    let cy = await account("Cy");
    using api = await connect();
    using session = api.authenticate(ada.token);
    using collaborator = api.authenticate(ben.token);
    using stranger = api.authenticate(cy.token);
    using workspace = session.newWorkspace();
    let { id: workspaceId } = await workspace.getMetadata();
    expect(await workspace.addCollaborator(ben.username, "workspace")).not.toBeNull();
    // What the store keeps of a report beside what it returns: the workspace, and whether the
    // reporter owns it.
    let kept = (reportId: string) => runInDurableObject(env.TEST_FEEDBACK_REPORTS.getByName(""),
        (_reports, state) => state.storage.sql.exec(
            "SELECT workspace_id, owns_workspace FROM reports WHERE id = ?", reportId).one());

    // The workspace is kept as it names itself, however the client spelled its id.
    let owners = await session.submitFeedbackReport(
        input({ context: { workspaceId: workspaceId.toUpperCase() } }));
    expect(workspaceId.toUpperCase()).not.toBe(workspaceId);
    expect(owners.context).toStrictEqual({ workspaceId });
    expect(await kept(owners.id)).toStrictEqual({ workspace_id: workspaceId, owns_workspace: 1 });
    let collaborators = await collaborator.submitFeedbackReport(input({ context: { workspaceId } }));
    expect(await kept(collaborators.id))
        .toStrictEqual({ workspace_id: workspaceId, owns_workspace: 0 });

    let refused = async (who: typeof session, context: FeedbackReportInput["context"]) =>
        expect(await refusal(() => who.submitFeedbackReport(input({ context }))))
            .toBe(FEEDBACK_REPORT_ERROR_CODES.contextNotFound);
    await refused(stranger, { workspaceId });
    await refused(session, { workspaceId, chatId: 999_999 });
    await refused(session, { workspaceId, gadgetId: 999_999 });
    await workspace.deleteSelf();
    await refused(session, { workspaceId });

    expect((await session.listFeedbackReports()).reports.map(report => report.id))
        .toStrictEqual([owners.id]);
    expect(await stranger.listFeedbackReports()).toStrictEqual({ reports: [] });
  });

  it("shows the reporter an admin's name and never their id, and records nothing in the audit log",
      async () => {
    let ada = await account("Ada");
    let grace = await account("Grace");
    using api = await connect([grace.username]);
    using session = api.authenticate(ada.token);
    using adminSession = api.authenticate(grace.token);
    using admin = (await adminSession.getAdminApi())!;
    let report = await session.submitFeedbackReport(input());
    let audit = await auditCount();

    await admin.addFeedbackReportEntry(report.id, "Internal: the data binding", "admins");
    let reply = await admin.addFeedbackReportEntry(report.id, "Which chart?", "public");
    await admin.setFeedbackReportStatus(report.id, "waitingOnReporter");
    await admin.setFeedbackReportLinks(report.id, ["https://example.com/ticket/1"]);
    expect((await admin.listFeedbackReports({ reporter: ada.username })).reports)
        .toMatchObject([{ id: report.id, links: ["https://example.com/ticket/1"] }]);

    expect(await session.getUnseenFeedbackReportCount()).toBe(1);
    let own = await session.getFeedbackReport(report.id);
    expect(own.entries).toStrictEqual([
      { id: reply.id, at: expect.any(Date), author: { name: "Grace" }, visibility: "public",
        via: "api", text: "Which chart?" },
      { id: expect.any(String), at: expect.any(Date), author: { name: "Grace" },
        visibility: "public", via: "api", text: "", status: "waitingOnReporter" },
    ]);
    let json = JSON.stringify(own);
    expect(json).not.toContain(grace.username);
    expect(json).not.toContain("Internal");
    expect(json).not.toContain("example.com");

    await session.markFeedbackReportSeen(report.id);
    expect(await session.getUnseenFeedbackReportCount()).toBe(0);
    expect(await session.replyToFeedbackReport(report.id, "The revenue one"))
        .toMatchObject({ author: { id: ada.username, name: "Ada" }, status: "withAdmin" });

    let whole = await admin.getFeedbackReport(report.id);
    expect(whole.status).toBe("withAdmin");
    expect(whole.entries.map(entry => [entry.author.id, entry.visibility, entry.text]))
        .toStrictEqual([
          [grace.username, "admins", "Internal: the data binding"],
          [grace.username, "public", "Which chart?"],
          [grace.username, "public", ""],
          [ada.username, "public", "The revenue one"],
        ]);
    expect(await auditCount()).toBe(audit);
  });

  it("hands an image's stream to the store and back, to its reporter and to admins alone",
      async () => {
    let ada = await account("Ada");
    let ben = await account("Ben");
    let grace = await account("Grace");
    using api = await connect([grace.username]);
    using session = api.authenticate(ada.token);
    using other = api.authenticate(ben.token);
    using adminSession = api.authenticate(grace.token);
    using admin = (await adminSession.getAdminApi())!;
    let report = await session.submitFeedbackReport(input());
    // A PNG's signature, then bytes that tell a reordering or a cut.
    let bytes = Uint8Array.from({ length: 5000 }, (_, i) =>
        [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A][i] ?? i % 251);
    let streamOf = (chunk: Uint8Array) => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.close();
      },
    });
    let read = async (stream: ReadableStream<Uint8Array>) =>
        new Uint8Array(await new Response(stream).arrayBuffer());

    let image = await session.addFeedbackReportImage(report.id, streamOf(bytes), bytes.length);
    expect(image).toStrictEqual(
        { id: expect.any(String), type: "image/png", byteLength: bytes.length });
    expect((await session.getFeedbackReport(report.id)).images).toStrictEqual([image]);
    expect(await read(await session.readFeedbackReportImage(report.id, image.id)))
        .toStrictEqual(bytes);
    expect(await read(await admin.readFeedbackReportImage(report.id, image.id)))
        .toStrictEqual(bytes);

    expect(await refusal(() => other.readFeedbackReportImage(report.id, image.id))).toBe(NOT_FOUND);
    expect(await refusal(() =>
        other.addFeedbackReportImage(report.id, streamOf(bytes), bytes.length))).toBe(NOT_FOUND);
    expect(await refusal(() => admin.readFeedbackReportImage(report.id, "no-such-image")))
        .toBe(NOT_FOUND);
    expect(await refusal(() => session.addFeedbackReportImage(
        report.id, streamOf(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>")),
        41))).toBe(FEEDBACK_REPORT_ERROR_CODES.imageNotRecognised);
    expect((await session.getFeedbackReport(report.id)).images).toStrictEqual([image]);
  });

  it("pages the reporter's reports, fifty at a time", async () => {
    let ada = await account("Ada");
    let clock = fakeClock();
    // More than a day's bound lets through, so over three days.
    let filed: string[] = [];
    await runInDurableObject(env.TEST_FEEDBACK_REPORTS.getByName(""), async reports => {
      for (let day of [20, 20, FEEDBACK_REPORT_PAGE_SIZE + 1 - 40]) {
        for (let i = 0; i < day; i++) {
          clock.advance(1000);
          filed.push((await reports.submit({ id: ada.username, name: "Ada" }, input(), false)).id);
        }
        clock.nextDay();
      }
    });
    // The session reads the real clock: a faked Date does not cross it.
    vi.useRealTimers();
    using api = await connect();
    using session = api.authenticate(ada.token);
    let first = await session.listFeedbackReports();
    expect(first.reports.map(report => report.id))
        .toStrictEqual(filed.toReversed().slice(0, FEEDBACK_REPORT_PAGE_SIZE));
    expect(first.nextCursor).toEqual(expect.any(String));
    let last = await session.listFeedbackReports(first.nextCursor);
    expect(last.reports.map(report => report.id)).toStrictEqual([filed[0]]);
    expect(last.nextCursor).toBeUndefined();
    await expect(session.listFeedbackReports("not-a-cursor")).rejects.toThrow(TypeError);
  });
});

describe("writes made through the admin connection", () => {
  // The workspace that holds the connection, passed last, after `via` "gatekeeper".
  const AGENT = { workspaceId: "ws-triage" };

  it("say where they came from to admins, and only their via to the reporter", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => {
      reports.addEntry(GRACE, "gatekeeper", report.id, "Which browser?", "public", AGENT);
      reports.addEntry(GRACE, "gatekeeper", report.id, "Likely the quota bug.", "admins", AGENT);
      reports.setStatus(GRACE, "gatekeeper", report.id, "answered", AGENT);
      reports.claim(GRACE, "gatekeeper", report.id, undefined, AGENT);
    });

    let read = await run(reports => reports.get(report.id));
    expect(read.entries.map(entry => [entry.via, entry.agent])).toStrictEqual(
        Array.from({ length: 4 }, () => ["gatekeeper", { workspaceId: "ws-triage" }]));
    expect(read.assignee).toMatchObject(
        { id: GRACE.id, via: "gatekeeper", agent: { workspaceId: "ws-triage" } });
    let own = await run(reports => reports.getOwn("ada", report.id));
    expect(own.entries.map(entry => entry.via)).toStrictEqual(["gatekeeper", "gatekeeper"]);
    // The admin they were written as, by name alone: an admin's id can be their email address.
    expect(own.entries.map(entry => entry.author)).toStrictEqual(
        [{ name: GRACE.name }, { name: GRACE.name }]);
    expect(JSON.stringify(own)).not.toContain("ws-triage");
    expect(JSON.stringify(own)).not.toContain(GRACE.id);
  });

  it("gain their column in a store made before it", async () => {
    // The entries table as a store made before the admin connection's writes holds it.
    const ENTRIES_WITHOUT_AGENT = `CREATE TABLE entries (
        report_seq INTEGER NOT NULL,
        n INTEGER NOT NULL,
        id TEXT NOT NULL,
        at INTEGER NOT NULL,
        author_id TEXT NOT NULL,
        author_name TEXT NOT NULL,
        visibility TEXT NOT NULL CHECK (visibility IN ('public', 'admins')),
        via TEXT,
        text TEXT NOT NULL,
        status TEXT,
        assignment TEXT,
        PRIMARY KEY (report_seq, n)
      ) STRICT`;
    // By name: ALTER TABLE adds a column after the others, and every statement of the store names
    // its columns, so their order is not compared.
    const COLUMNS = "SELECT name FROM pragma_table_info('entries') ORDER BY name";

    let { run, sql } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run((_reports, state) => {
      let db = state.storage.sql;
      db.exec("DROP TABLE entries");
      db.exec(ENTRIES_WITHOUT_AGENT);
      db.exec(
        `INSERT INTO entries (report_seq, n, id, at, author_id, author_name, visibility, via, text)
         VALUES ((SELECT seq FROM reports WHERE id = ?), 1, 'entry-1', 2000, ?, ?, 'public',
           'cli', 'Try again now.')`, report.id, GRACE.id, GRACE.name);
    });
    expect(await sql(COLUMNS)).not.toContainEqual({ name: "agent" });

    // The schema step is the store's constructor, so a second instance over the same storage
    // runs it as the store's next start does.
    let read = await run((_reports, state) => {
      let restarted = new FeedbackReportsDurableObject(state, env);
      restarted.addEntry(GRACE, "gatekeeper", report.id, "Which browser?", "public", AGENT);
      return { all: restarted.get(report.id), own: restarted.getOwn("ada", report.id) };
    });
    // What the store held reads as it did, as no agent's, beside what an agent then wrote.
    expect(read.all.entries.map(entry => [entry.text, entry.via, entry.agent])).toStrictEqual(
        [["Try again now.", "cli", undefined], ["Which browser?", "gatekeeper", AGENT]]);
    expect(read.own.entries.map(entry => entry.text))
        .toStrictEqual(["Try again now.", "Which browser?"]);

    // A start that finds the column changes nothing, and a store made with it holds the same.
    let columns = await sql(COLUMNS);
    expect(columns).toContainEqual({ name: "agent" });
    expect(await run((_reports, state) =>
        new FeedbackReportsDurableObject(state, env).get(report.id).entries)).toHaveLength(2);
    expect(await sql(COLUMNS)).toStrictEqual(columns);
    expect(await store().sql(COLUMNS)).toStrictEqual(columns);
    await expect(sql("UPDATE entries SET agent = 'not json'"))
        .rejects.toThrow(/CHECK constraint failed/);
  });

  it("are bounded apart from people's, so that neither fills the other's part", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    let full = FEEDBACK_REPORT_ERROR_CODES.threadFull;
    let write = (via: AdminVia, times: number) => run(reports => {
      for (let i = 0; i < times; i++) {
        reports.addEntry(GRACE, via, report.id, "Entry.", "public",
            via === "gatekeeper" ? AGENT : undefined);
      }
    });

    await write("gatekeeper", MAX_FEEDBACK_REPORT_THREAD_ENTRIES);
    expect(await refusal(() => write("gatekeeper", 1))).toBe(full);
    await write("api", MAX_FEEDBACK_REPORT_THREAD_ENTRIES);
    expect(await refusal(() => write("api", 1))).toBe(full);
  });

  it("bound the admin connection's changes of status and of assignee, never a person's",
      async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    let full = FEEDBACK_REPORT_ERROR_CODES.threadFull;
    let statuses = ["investigating", "answered"] as const;
    await run(reports => {
      for (let i = 0; i < MAX_FEEDBACK_REPORT_THREAD_ENTRIES; i++) {
        reports.setStatus(GRACE, "gatekeeper", report.id, statuses[i % 2], AGENT);
      }
    });
    expect(await refusal(() => run(reports =>
      reports.setStatus(GRACE, "gatekeeper", report.id, "new", AGENT)))).toBe(full);
    await run(reports => reports.setStatus(GRACE, "api", report.id, "closed"));

    await run(reports => {
      for (let i = 0; i < MAX_FEEDBACK_REPORT_THREAD_ENTRIES / 2; i++) {
        reports.claim(GRACE, "gatekeeper", report.id, undefined, AGENT);
        reports.release(GRACE, "gatekeeper", report.id, AGENT);
      }
    });
    expect(await refusal(() => run(reports =>
      reports.claim(GRACE, "gatekeeper", report.id, undefined, AGENT)))).toBe(full);
    await run(reports => reports.claim(GRACE, "api", report.id));
    expect(await refusal(() => run(reports =>
      reports.release(GRACE, "gatekeeper", report.id, AGENT)))).toBe(full);
  });

  it("never take a report over from a person", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.claim(HEDY, "api", report.id));
    expect(await refusal(() => run(reports =>
      reports.claim(GRACE, "gatekeeper", report.id, HEDY.id, AGENT)))).toBe("TypeError");
    expect((await run(reports => reports.get(report.id))).assignee).toMatchObject({ id: HEDY.id });
  });
});

describe("the watchers of the deployment's feedback reports", () => {
  // The events queued for watcher `key`, oldest first, as the store's kv holds them.
  let queued = (state: DurableObjectState, key: string) =>
      [...state.storage.kv.list<{ message: FeedbackReportEvent }>({ prefix: `msg:${key}:` })]
          .map(([, row]) => row.message).toSorted((a, b) => a.at.getTime() - b.at.getTime());
  // Stand-ins for the stubs a watcher is enabled with: nothing here delivers.
  let capabilities = { delivery: {}, initiator: {} } as unknown as ReportWatcherCapabilities;

  it("queue one event for each report filed and each write to one, ids and labels only",
      async () => {
    let clock = fakeClock();
    let { run } = store();
    await run(reports => reports.registerWatcher("w1", { userId: GRACE.id }, capabilities));
    let report = await run(reports => reports.submit(ADA, input(), false));
    let tick = () => clock.advance(1000);
    await run(async reports => {
      tick(); reports.addEntry(GRACE, "api", report.id, "Which browser?", "public");
      tick(); reports.reply(ADA, report.id, "Chrome.");
      tick(); reports.addEntry(GRACE, "api", report.id, "Quota bug.", "admins");
      tick(); reports.setStatus(GRACE, "api", report.id, "investigating");
      tick(); reports.claim(GRACE, "api", report.id);
      tick(); reports.setLinks(report.id, ["https://example.com/issue/1"]);
      tick(); reports.setLinks(report.id, ["https://example.com/issue/1"]);
      // A priority the report already has, or already lacks, is no change.
      tick(); reports.setPriority(report.id, null);
      tick(); reports.setPriority(report.id, "high");
      tick(); reports.setPriority(report.id, "high");
    });

    let events = await run((_reports, state) => queued(state, "w1"));
    // Each change but the links and the priority names the thread entry it added.
    let entries = (await run(reports => reports.get(report.id))).entries.map(entry => entry.id);
    expect(events.flatMap(event => event.kind === "changed" && event.entryId ? [event.entryId] : []))
        .toStrictEqual(entries);
    expect(events.map(({ eventId: _id, at: _at, ...event }) =>
        "entryId" in event ? (({ entryId: _entry, ...rest }) => rest)(event) : event)).toStrictEqual([
      { kind: "reported", reportId: report.id },
      { kind: "changed", reportId: report.id, change: "reply" },
      { kind: "changed", reportId: report.id, change: "reply" },
      { kind: "changed", reportId: report.id, change: "note" },
      { kind: "changed", reportId: report.id, change: "status", status: "investigating" },
      { kind: "changed", reportId: report.id, change: "assignment" },
      { kind: "changed", reportId: report.id, change: "links" },
      { kind: "changed", reportId: report.id, change: "priority" },
    ]);
    expect(new Set(events.map(event => event.eventId)).size).toBe(events.length);
    // Ids are random, so the reporter is looked for as a whole value.
    expect(JSON.stringify(events)).not.toMatch(/browser|Chrome|Quota|example\.com|"ada"/i);
    // Brought forward to the first event, which delivers them all; those after, due no sooner,
    // leave it where it is.
    expect(await run((_reports, state) => state.storage.getAlarm())).toBe(events[0]!.at.getTime());
  });

  it("tell of a grant linked to a report after it was filed", async () => {
    let { run } = store();
    await run(reports => reports.registerWatcher("w1", { userId: GRACE.id }, capabilities));
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.noteGrant(ADA.id,
        { id: "grant-1", scope: "account", expiresAt: new Date(Date.now() + HOUR_MS) }, report.id));
    // The same grant again, renewed, is no news; another grant within the day is coalesced, and
    // wakes nothing: the alarm, set aside here, is left so.
    await run((_reports, state) => state.storage.deleteAlarm());
    await run(reports => reports.noteGrant(ADA.id,
        { id: "grant-1", scope: "account", expiresAt: new Date(Date.now() + 2 * HOUR_MS) }, report.id));
    await run(reports => reports.noteGrant(ADA.id, { id: "grant-1", scope: "account",
      expiresAt: new Date(Date.now() + 2 * HOUR_MS), endedAt: new Date() }));
    await run(reports => reports.noteGrant(ADA.id,
        { id: "grant-2", scope: "account", expiresAt: new Date(Date.now() + HOUR_MS) }, report.id));
    expect(await run((_reports, state) => state.storage.getAlarm())).toBeNull();
    let events = await run((_reports, state) => queued(state, "w1"));
    expect(events.map(event => event.kind === "changed" ? event.change : event.kind))
        .toStrictEqual(["reported", "grant"]);
    // Queued under the report's id; delivered under an id of its own.
    expect(events[1]!.eventId).not.toBe(`grant-${report.id}`);
    expect(await run((_reports, state) =>
        state.storage.kv.get(`msg:w1:grant-${report.id}`) !== undefined)).toBe(true);
  });

  it("finish an event with no firing while its watcher's owner is no deployment admin",
      async () => {
    let { run } = store();
    // GRACE is no deployment admin of the pool's, so the screen finishes the event unfired.
    await run(reports => reports.registerWatcher("w1", { userId: GRACE.id }, capabilities));
    await run(reports => reports.submit(ADA, input(), false));
    let due = () => run((_reports, state) => [...state.storage.kv.list({ prefix: "queue:due:" })]);
    expect(await due()).toHaveLength(1);
    await run(reports => reports.alarm());
    expect(await due()).toStrictEqual([]);
  });

  it("finish an event with no firing once the deployment takes no feedback reports", async () => {
    let vars = env as unknown as Record<string, unknown>;
    let before = vars.FEEDBACK_REPORTS;
    let { run } = store();
    // The pool's deployment admin, with the admin connection on (no stored admin config).
    await run(reports => reports.registerWatcher("w1",
        { userId: "deployment-admin@example.test" }, capabilities));
    await run(reports => reports.submit(ADA, input(), false));
    vars.FEEDBACK_REPORTS = "off";
    try {
      await run(reports => reports.alarm());
      let rows = await run((_reports, state) =>
          [...state.storage.kv.list<{ message?: FeedbackReportEvent }>({ prefix: "msg:w1:" })]
              .map(([, row]) => row));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.message).toBeUndefined();
    } finally {
      vars.FEEDBACK_REPORTS = before;
    }
  });

  it.each(["before", "during"] as const)(
      "finish an event with no firing once retention has deleted its report, %s the settings lookup",
      async when => {
    // The pool's deployment admin, with the admin connection on (no stored admin config).
    let vars = env as unknown as Record<string, unknown>;
    let blueprints = vars.BLUEPRINTS;
    // As the retention sweep leaves it: the report and its thread deleted, its event still queued.
    let sweep = (state: DurableObjectState, id: string) => {
      state.storage.sql.exec("DELETE FROM entries WHERE report_seq = (SELECT seq FROM reports WHERE id = ?)", id);
      state.storage.sql.exec("DELETE FROM reports WHERE id = ?", id);
    };
    let duringLookup: (() => void) | undefined;
    vars.BLUEPRINTS = { get: async () => { duringLookup?.(); duringLookup = undefined; return null; } };
    try {
      let { run } = store();
      await run(reports => reports.registerWatcher("w1",
          { userId: "deployment-admin@example.test" }, capabilities));
      let gone = await run(reports => reports.submit(ADA, input(), false));
      let kept = await run(reports => reports.submit(BEN, input(), false));
      await run((_reports, state) => {
        if (when === "before") sweep(state, gone.id);
        else duringLookup = () => sweep(state, gone.id);
      });
      await run(reports => reports.alarm());
      // The live report's event was fired, and, with nothing here to deliver it, waits to be
      // tried again; the deleted report's was finished unfired.
      let rows = await run((_reports, state) =>
          [...state.storage.kv.list<{ message?: FeedbackReportEvent; attempts?: number }>({ prefix: "msg:w1:" })]
              .map(([, row]) => row));
      expect(rows.flatMap(row => row.message ? [[row.message.reportId, row.attempts]] : []))
          .toStrictEqual([[kept.id, 1]]);
      expect(rows.filter(row => row.message === undefined)).toHaveLength(1);
    } finally {
      vars.BLUEPRINTS = blueprints;
    }
  });

  it("never hold the retention sweep back behind a delivery that has not settled", async () => {
    let clock = fakeClock();
    let { run } = store();
    await run(reports => reports.submit(ADA, input(), false));
    clock.advance(91 * DAY_MS);
    let release!: () => void;
    let held = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(HookRegistry.prototype, "run").mockReturnValue(held);
    await run(async (reports, state) => {
      let alarm = reports.alarm();
      // The due report goes while the delivery is still under way.
      await vi.waitFor(() => expect(state.storage.sql.exec(
          "SELECT COUNT(*) AS n FROM reports").one().n).toBe(0));
      release();
      await alarm;
    });
  });

  it("queue nothing while no watcher is enabled, and nothing more for one disabled", async () => {
    let { run } = store();
    let report = await run(reports => reports.submit(ADA, input(), false));
    await run(reports => reports.setStatus(GRACE, "api", report.id, "answered"));
    expect(await run((_reports, state) => [...state.storage.kv.list({ prefix: "msg:" })]))
        .toStrictEqual([]);

    await run(reports => reports.registerWatcher("w1", { userId: GRACE.id }, capabilities));
    await run(reports => reports.registerWatcher("w2", { userId: GRACE.id }, capabilities));
    await run(reports => reports.setStatus(GRACE, "api", report.id, "closed"));
    let [one] = await run((_reports, state) => queued(state, "w1"));
    let [two] = await run((_reports, state) => queued(state, "w2"));
    // One event, delivered to each watcher under the same id.
    expect(one.eventId).toBe(two.eventId);

    await run(reports => reports.unregisterWatcher("w1"));
    await run(reports => reports.setStatus(GRACE, "api", report.id, "new"));
    expect(await run((_reports, state) => queued(state, "w2"))).toHaveLength(2);
    expect(await run((_reports, state) =>
        [...state.storage.kv.list({ prefix: "reg:" })].map(([key]) => key))).toStrictEqual(["reg:w2"]);
  });
});
