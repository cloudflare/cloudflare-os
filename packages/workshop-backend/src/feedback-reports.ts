import {
  FEEDBACK_REPORT_ERROR_CODES, FEEDBACK_REPORT_IMAGE_TYPES, FEEDBACK_REPORT_PAGE_SIZE,
  FEEDBACK_REPORT_PRIORITIES, FEEDBACK_REPORT_STATUSES, MAX_FEEDBACK_REPORTS_PER_DAY,
  MAX_FEEDBACK_REPORT_APP_VERSION_LENGTH, MAX_FEEDBACK_REPORT_IMAGES,
  MAX_FEEDBACK_REPORT_IMAGE_BYTES, MAX_FEEDBACK_REPORT_IMAGE_BYTES_PER_USER,
  MAX_FEEDBACK_REPORT_IMAGE_UPLOADS_PER_USER, MAX_FEEDBACK_REPORT_LINKS,
  MAX_FEEDBACK_REPORT_LINK_LENGTH, MAX_FEEDBACK_REPORT_REPLIES_PER_DAY,
  MAX_FEEDBACK_REPORT_TEXT_LENGTH,
  MAX_FEEDBACK_REPORT_THREAD_ENTRIES, createFeedbackReportError, feedbackReportStatusForReporter,
  type AdminAccessGrant, type AdminFeedbackReport, type AdminFeedbackReportPage,
  type AdminAgentOrigin, type AdminFeedbackReportQuery, type AdminVia, type AiChatAuthorInfo,
  type FeedbackReport,
  type FeedbackReportAssignee, type FeedbackReportAssignment, type FeedbackReportAuthor,
  type FeedbackReportContext, type FeedbackReportEntry, type FeedbackReportGrant,
  type FeedbackReportChange, type FeedbackReportEvent, type FeedbackReportImage,
  type FeedbackReportInput, type FeedbackReportPriority, type FeedbackReportStatus,
  type FeedbackReportWatcher, type NamedUser, type OwnFeedbackReport, type OwnFeedbackReportPage,
} from "@gadgets/workshop-shared/api";
import { DurableObject, type RpcTarget } from "cloudflare:workers";
import { HookRegistry, type HookCapabilities } from "@gadgets/gatekeeper-kit/hook-registry";
import { adminAccessPolicy, adminListLimit, auditOwnerId, feedbackReportsEnabled, namedUser } from "./admin-access.js";
import { adminConnectionEnabled, readAdminConfig } from "./admin-config.js";
import { isDeploymentAdmin } from "./auth/config.js";
import { imageMimeTypeOf } from "./chat-attachment-validation.js";
import { createWorkshopLogger } from "./observability";

const logger = createWorkshopLogger("workshop.feedback-reports");

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
// Reports past the retention that one alarm deletes at most, so that a store left with many is
// trimmed over several short writes, a minute apart; and as many stale uploads a sweep. A report
// holds five images at most, so a batch's images are 500 keys, under the 1000 one delete call
// of the bucket takes.
const PRUNE_BATCH = 100;
// How old a 'pending' image row is before the sweep deletes it with its object: ten minutes,
// twice what an upload is given, so a row that old belongs to no upload that can still finish.
const PENDING_IMAGE_SECONDS = 10 * 60;
// How long an upload may run before it is cut off: five minutes, which the largest image takes
// on a connection of 140 kbit/s. Half of PENDING_IMAGE_SECONDS, so that an upload that is still
// being received is never old enough to be swept.
const IMAGE_UPLOAD_SECONDS = 5 * 60;
// The bytes the longest image signature takes: no image a feedback report takes is shorter.
const IMAGE_SIGNATURE_BYTES = 12;
// What makes a report due for deletion, given the time its retention began (see #dueBefore()).
const REPORT_DUE = "filed_at < ?";
// The longest reporter or workspace filter list() takes, and the longest workspace id a report
// names; workspace ids are 64 characters.
const MAX_FILTER_LENGTH = 1000;

// A report with the copy of its grant, if it names one.
const REPORT_SELECT = `SELECT r.seq, r.id, r.filed_at, r.reporter_id, r.reporter_name, r.text,
    r.priority, r.workspace_id, r.context, r.status, r.links, r.updated_at, r.last_admin_public,
    r.seen, r.assignee_id, r.assignee, g.id AS grant_id, g.scope AS grant_scope,
    g.expires_at AS grant_expires_at, g.ended_at AS grant_ended_at,
    (SELECT json_group_array(
         json_object('id', i.id, 'type', i.type, 'byteLength', i.byte_length) ORDER BY i.n)
       FROM images i WHERE i.report_seq = r.seq AND i.state = 'stored') AS images
  FROM reports r LEFT JOIN grants g ON g.id = r.grant_id`;

// The kinds of entry MAX_FEEDBACK_REPORT_THREAD_ENTRIES bounds, each apart, and within a kind the
// entries made through the admin connection apart from people's (see #threadCount()). A bare
// change of status (an admins' entry with no text that sets a status, public or for admins
// alone) and a bare change of assignee are bounded only when made through the admin connection.
const THREAD_KINDS = {
  replies: "visibility = 'public' AND via IS NULL",
  adminPublic: "visibility = 'public' AND via IS NOT NULL AND text <> ''",
  adminOnly: "visibility = 'admins' AND text <> ''",
  status: "via IS NOT NULL AND text = '' AND status IS NOT NULL",
  assignment: "assignment IS NOT NULL",
} as const;

/** What the store keeps of a watcher (AdminBinding.watchFeedbackReports()) once it is enabled: the
 * Workshop's initiator and the admin connection's controller, which delivers to it. */
export type ReportWatcherCapabilities =
    HookCapabilities<RpcTarget & FeedbackReportWatcher, FeedbackReportEvent>;

/** What a watcher is enabled with: the deployment admin whose admin connection bound it. */
export type ReportWatcherRegistration = { userId: string };

// How an admin's write to a report reached the store: its `via` and, for one made through the
// admin connection, the workspace that holds it (`agent`), which admins alone read. The write
// methods take the two apart, `agent` last, so that a Worker and a store a version apart, as
// during an update, still read each other's calls: one that does not know `agent` passes or
// ignores it as an argument it has not got.
type ReportCaller = { via: AdminVia; agent?: AdminAgentOrigin };

type ReportRow = {
  seq: number;
  id: string;
  filed_at: number;
  reporter_id: string;
  reporter_name: string;
  text: string;
  priority: string | null;
  workspace_id: string | null;
  context: string;
  status: string;
  links: string;
  updated_at: number;
  last_admin_public: number;
  seen: number;
  assignee_id: string | null;
  assignee: string | null;
  grant_id: string | null;
  grant_scope: string | null;
  grant_expires_at: number | null;
  grant_ended_at: number | null;
  images: string;
};

// What an image's object is named by: its report's id and its own, as their rows hold them.
type ImageKey = { report_id: string; id: string };

// An upload's reservation: the 'pending' row of `images` it inserted.
type PendingImage = ImageKey & {
  report_seq: number;
  reporter_id: string;
  byte_length: number;
  started_at: number;
};

type EntryRow = {
  n: number;
  id: string;
  at: number;
  author_id: string;
  author_name: string;
  visibility: string;
  via: string | null;
  agent: string | null;
  text: string;
  status: string | null;
  assignment: string | null;
};

// How long an alarm waits for the watchers' deliveries once its sweep is done.
const WATCHER_RUN_MS = 30_000;
// Where the store keeps when the next sweep is due (ms since the epoch), so that an alarm brought
// forward for a watcher's delivery sweeps no sooner. Absent: the next alarm sweeps.
const SWEEP_AT_KEY = "sweepAt";

// Omit over each branch of a union.
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

// What a grant is linked to a report by (see FeedbackReportsDurableObject.checkGrantLink()).
type GrantLink = { scope: AdminAccessGrant["scope"]; workspaceId?: string; grantId?: string };

function startOfUtcDay(): number {
  let now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

// `text` trimmed; throws unless it is non-blank and at most MAX_FEEDBACK_REPORT_TEXT_LENGTH UTF-16
// code units once trimmed.
/** `text` trimmed, as a report, a reply or an entry keeps it; throws (TypeError) unless it is
 * non-blank and at most MAX_FEEDBACK_REPORT_TEXT_LENGTH UTF-16 code units once trimmed. */
export function writtenText(text: string): string {
  let trimmed = typeof text === "string" ? text.trim() : "";
  if (trimmed === "" || trimmed.length > MAX_FEEDBACK_REPORT_TEXT_LENGTH) {
    throw new TypeError(
        `The text must be non-blank and at most ${MAX_FEEDBACK_REPORT_TEXT_LENGTH} characters.`);
  }
  return trimmed;
}

// Where a reporter was, rebuilt field by field so that nothing else a client sent is kept. Throws
// for an id that is not one, and for a chat or gadget without its workspace.
function reportContext(input: FeedbackReportContext | undefined): FeedbackReportContext {
  let context: FeedbackReportContext = {};
  let { workspaceId, chatId, gadgetId, appVersion } = input ?? {};
  if (workspaceId !== undefined) {
    if (typeof workspaceId !== "string" || workspaceId === "" ||
        workspaceId.length > MAX_FILTER_LENGTH) {
      throw new TypeError("Invalid workspace id.");
    }
    context.workspaceId = workspaceId;
  }
  for (let [key, id] of [["chatId", chatId], ["gadgetId", gadgetId]] as const) {
    if (id === undefined) continue;
    if (workspaceId === undefined) {
      throw new TypeError("A report that names a chat or a gadget must name its workspace.");
    }
    if (!Number.isSafeInteger(id) || id < 0) throw new TypeError(`Invalid ${key}.`);
    context[key] = id;
  }
  // A label, so an over-long one is cut rather than refused.
  let version = typeof appVersion === "string"
      ? appVersion.trim().slice(0, MAX_FEEDBACK_REPORT_APP_VERSION_LENGTH) : "";
  if (version !== "") context.appVersion = version;
  return context;
}

// `links` as a report keeps them: each the `href` of the URL it parses to, so that what a client
// later puts in a link is what was checked here. Throws for too many, for one that is too long
// (as sent or as parsed), and for anything that is not an http or https URL.
function reportLinks(links: string[]): string[] {
  if (!Array.isArray(links) || links.length > MAX_FEEDBACK_REPORT_LINKS) {
    throw new TypeError(`A feedback report takes at most ${MAX_FEEDBACK_REPORT_LINKS} links.`);
  }
  return links.map(link => {
    let href: string | undefined;
    if (typeof link === "string" && link.length <= MAX_FEEDBACK_REPORT_LINK_LENGTH) {
      try {
        let url = new URL(link);
        if (url.protocol === "http:" || url.protocol === "https:") href = url.href;
      } catch {
        // Not a URL: refused below, as a URL of another scheme is.
      }
    }
    if (href === undefined || href.length > MAX_FEEDBACK_REPORT_LINK_LENGTH) {
      throw new TypeError("A link must be an http or https URL of at most " +
          `${MAX_FEEDBACK_REPORT_LINK_LENGTH} characters.`);
    }
    return href;
  });
}

// The fields a report shows to its reporter and to the admins alike.
function reportOf(row: ReportRow): FeedbackReport {
  let context = JSON.parse(row.context) as FeedbackReportContext;
  let report: FeedbackReport = {
    id: row.id,
    filedAt: new Date(row.filed_at),
    reporter: { id: row.reporter_id, name: row.reporter_name },
    text: row.text,
    context: row.workspace_id === null ? context : { workspaceId: row.workspace_id, ...context },
    status: row.status as FeedbackReportStatus,
    images: JSON.parse(row.images) as FeedbackReportImage[],
  };
  if (row.grant_id !== null) {
    report.grant = {
      id: row.grant_id,
      scope: row.grant_scope as AdminAccessGrant["scope"],
      expiresAt: new Date(row.grant_expires_at!),
    };
    if (row.grant_ended_at !== null) report.grant.endedAt = new Date(row.grant_ended_at);
  }
  return report;
}

// A report as its reporter reads it: built from reportOf() and nothing of the admins' form, so
// neither the links, the priority nor when its thread last grew (which an admins-only entry
// moves) is in it.
// Its status is the one a reporter reads (feedbackReportStatusForReporter()).
function ownReportOf(row: ReportRow): OwnFeedbackReport {
  let report = reportOf(row);
  return {
    ...report, status: feedbackReportStatusForReporter(report.status),
    unseen: row.last_admin_public > row.seen,
  };
}

// A report as admins read it: with its links, when its thread last grew, its assignee when an
// admin holds it and its priority when one set it, none of which reportOf() or ownReportOf()
// takes.
function adminReportOf(row: ReportRow): AdminFeedbackReport {
  let report: AdminFeedbackReport = {
    ...reportOf(row),
    links: JSON.parse(row.links) as string[],
    updatedAt: new Date(row.updated_at),
    ...row.priority !== null && { priority: row.priority as FeedbackReportPriority },
  };
  if (row.assignee_id !== null) {
    let held = JSON.parse(row.assignee!) as Omit<FeedbackReportAssignee, "id" | "at"> & { at: number };
    report.assignee = { id: row.assignee_id, ...held, at: new Date(held.at) };
  }
  return report;
}

// An entry as `reader` reads it. The reporter reads an entry the admins wrote (its row has a
// `via`) without its author's id: an admin's id is their account name. The rule is the row's
// `via`, never a comparison of ids, so it holds for an admin who filed the report too. Where an
// entry made through the admin connection came from (`agent`) is for admins alone: the reporter
// reads its `via`, and a status as the reporter reads it.
function entryOf(row: EntryRow, reader: "reporter" | "admins"): FeedbackReportEntry {
  let author: FeedbackReportAuthor = reader === "reporter" && row.via !== null
      ? { name: row.author_name } : { id: row.author_id, name: row.author_name };
  let entry: FeedbackReportEntry = {
    id: row.id,
    at: new Date(row.at),
    author,
    visibility: row.visibility as FeedbackReportEntry["visibility"],
    text: row.text,
  };
  if (row.via !== null) entry.via = row.via as AdminVia;
  if (row.agent !== null && reader === "admins") {
    entry.agent = JSON.parse(row.agent) as AdminAgentOrigin;
  }
  if (row.status !== null) {
    let status = row.status as FeedbackReportStatus;
    entry.status = reader === "reporter" ? feedbackReportStatusForReporter(status) : status;
  }
  if (row.assignment !== null) entry.assignment = row.assignment as FeedbackReportAssignment;
  return entry;
}

function notFound(): Error {
  return createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.notFound);
}

// The key of an image's object in the bucket. Built from rows alone, never from what a caller
// sent, and neither stored nor returned: whoever holds a key was let through by a row.
function imageKey(image: ImageKey): string {
  return `${image.report_id}/${image.id}`;
}

function uploadTookTooLong(): Error {
  return new Error("The image upload took too long. Try again.");
}

function fewerBytesThanDeclared(): TypeError {
  return new TypeError("The image holds fewer bytes than its byteLength.");
}

/**
 * The deployment-wide store of feedback reports: each report with its thread, the links admins
 * attached and a copy of the grant given with it. Always addressed as getByName(""). Its callers
 * decide who may call what: nothing here checks that a caller is the reporter or an admin beyond
 * the ids it is handed.
 *
 * Every user it is handed (a profile, or a bare profile id) goes through namedUser() or
 * auditOwnerId() before it is compared or stored, so that one user is one id here however long
 * their id is, and nothing of a profile but the id and the name is kept.
 *
 * How long a report is kept is not stored here: alarm() asks AdminSettings for the retention in
 * force each time it runs, and deletes the reports filed before it, with their threads and
 * images. No read filters by age.
 *
 * An image's bytes are one object in the R2 bucket bound as FEEDBACK_IMAGES, named by imageKey(),
 * and its row in `images` is everything else, which is what every decision reads: who may read
 * it, how many a report has, how many bytes a reporter holds. An object never exists without its
 * row: a row is inserted, 'pending', before its object is put; an upload deletes its object only
 * after its put has settled, since a delete sent while the put is in flight can be answered
 * before the put lands; and a row is deleted only after the delete of its object has resolved.
 * So what a failure leaves is a row, which the sweep or the alarm retries, never an object
 * nothing names, and a report with images outlives its retention for as long as the bucket
 * cannot be reached. The put happens here rather than in the session that received the stream,
 * so that one class writes the row before its object and deletes it after, and an upload whose
 * session dropped is cleared away by the code that began it.
 *
 * Schema. A report's workspace is a column, for the filter, and the rest of where its reporter
 * was is JSON in `context`. Its assignee's id is a column too, for the filter and for deciding a
 * claim, and the rest of the assignee (name, since when, how the claim arrived) is JSON in
 * `assignee`; both are NULL while nobody holds the report. `last_admin_public` is the `n` of
 * the newest public entry an admin wrote (0 for none) and `seen` the value it had when the
 * reporter last marked the report seen, so a report is unseen while the first is greater.
 * `grant_id` names a row of `grants`, which holds a row only while a report names it.
 *   reports(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
 *     filed_at INTEGER NOT NULL, reporter_id TEXT NOT NULL, reporter_name TEXT NOT NULL,
 *     text TEXT NOT NULL, priority TEXT, workspace_id TEXT,
 *     owns_workspace INTEGER NOT NULL, context TEXT NOT NULL CHECK (json_valid(context)),
 *     status TEXT NOT NULL, links TEXT NOT NULL CHECK (json_valid(links)), grant_id TEXT,
 *     updated_at INTEGER NOT NULL, last_admin_public INTEGER NOT NULL, seen INTEGER NOT NULL,
 *     assignee_id TEXT, assignee TEXT CHECK (assignee IS NULL OR json_valid(assignee))) STRICT;
 *   indexes (reporter_id, seq), (status, seq), (priority, seq), (workspace_id, seq), (filed_at),
 *     (grant_id) WHERE grant_id IS NOT NULL, (assignee_id, seq)
 *   entries(report_seq INTEGER NOT NULL, n INTEGER NOT NULL, id TEXT NOT NULL,
 *     at INTEGER NOT NULL, author_id TEXT NOT NULL, author_name TEXT NOT NULL,
 *     visibility TEXT NOT NULL CHECK (visibility IN ('public', 'admins')), via TEXT,
 *     text TEXT NOT NULL, status TEXT, assignment TEXT, PRIMARY KEY (report_seq, n)) STRICT;
 *   index (author_id, at)
 *   grants(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, scope TEXT NOT NULL, workspace_id TEXT,
 *     expires_at INTEGER NOT NULL, ended_at INTEGER) STRICT;
 *   images(report_seq INTEGER NOT NULL, id TEXT PRIMARY KEY, reporter_id TEXT NOT NULL,
 *     state TEXT NOT NULL CHECK (state IN ('pending', 'stored')), type TEXT,
 *     byte_length INTEGER NOT NULL, started_at INTEGER NOT NULL, n INTEGER NOT NULL) STRICT;
 *   indexes (report_seq, n), (reporter_id), (state, started_at)
 * An entry's `via` is set for an entry the admins wrote and NULL for the reporter's own; a bare
 * change of status is an admins' entry with a status and no text, and a bare change of assignee
 * is an admins-only entry whose text is '' and whose `assignment` says which. An image is
 * 'pending' from its upload's reservation, when `started_at` and `n` (its place among its
 * report's images) are set and `byte_length` is the length its sender declared, until its object
 * is in the bucket; only a 'stored' image has a `type`, and only a 'stored' image is listed or
 * read.
 */
export class FeedbackReportsDurableObject extends DurableObject<Cloudflare.Env> {
  // The enabled watchers (AdminBinding.watchFeedbackReports()), and each one's queue of events, in
  // `ctx.storage.kv`. Holds ids and labels only.
  // An event that comes due while a watcher's owner is no deployment admin, the connection is off
  // or the deployment takes no feedback reports is finished without a firing: the Workshop would
  // refuse one, and the event is not kept for later. So is one whose report retention has since
  // deleted, which nobody can open any more.
  readonly #watchers = new HookRegistry<RpcTarget & FeedbackReportWatcher, FeedbackReportEvent,
      ReportWatcherRegistration>(this.ctx.storage.kv, () => {
    logger.warn("dropped a feedback report event after repeated delivery failures", {
      event: "feedback.reports.watcher.dropped",
    });
  }, async ({ userId }, _capabilities, event) =>
      feedbackReportsEnabled(this.env) && isDeploymentAdmin(this.env, userId) &&
      adminConnectionEnabled(await readAdminConfig(this.env)) &&
      // After the lookup, which retention, run by the same alarm, can outlast.
      this.ctx.storage.sql.exec("SELECT 1 FROM reports WHERE id = ?", event.reportId)
          .toArray().length > 0);

  // Refused `off` while the deployment takes no feedback reports: every report method asks, so a
  // session whose Worker still runs with the switch on cannot reach the store either. The alarm
  // does not, and goes on deleting what retention has made due.
  #requireOn(): void {
    if (!feedbackReportsEnabled(this.env)) throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.off);
  }

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    let sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS reports (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      filed_at INTEGER NOT NULL,
      reporter_id TEXT NOT NULL,
      reporter_name TEXT NOT NULL,
      text TEXT NOT NULL,
      priority TEXT,
      workspace_id TEXT,
      owns_workspace INTEGER NOT NULL,
      context TEXT NOT NULL CHECK (json_valid(context)),
      status TEXT NOT NULL,
      links TEXT NOT NULL CHECK (json_valid(links)),
      grant_id TEXT,
      updated_at INTEGER NOT NULL,
      last_admin_public INTEGER NOT NULL,
      seen INTEGER NOT NULL,
      assignee_id TEXT,
      assignee TEXT CHECK (assignee IS NULL OR json_valid(assignee))
    ) STRICT`);
    sql.exec("CREATE INDEX IF NOT EXISTS reports_reporter ON reports (reporter_id, seq)");
    sql.exec("CREATE INDEX IF NOT EXISTS reports_status ON reports (status, seq)");
    sql.exec("CREATE INDEX IF NOT EXISTS reports_priority ON reports (priority, seq)");
    sql.exec("CREATE INDEX IF NOT EXISTS reports_workspace ON reports (workspace_id, seq)");
    sql.exec("CREATE INDEX IF NOT EXISTS reports_filed_at ON reports (filed_at)");
    // Whether any report still names a grant is asked whenever a link is replaced or a report
    // deleted; few reports name one, so the index holds only those.
    sql.exec(`CREATE INDEX IF NOT EXISTS reports_grant ON reports (grant_id)
        WHERE grant_id IS NOT NULL`);
    // The unseen count is asked every minute of every open Workshop, and few reports hold an
    // unseen reply: the index holds only those.
    sql.exec(`CREATE INDEX IF NOT EXISTS reports_unseen ON reports (reporter_id)
        WHERE last_admin_public > seen`);
    // The admins' list is filtered by who holds a report, or by nobody.
    sql.exec("CREATE INDEX IF NOT EXISTS reports_assignee ON reports (assignee_id, seq)");
    sql.exec(`CREATE TABLE IF NOT EXISTS entries (
      report_seq INTEGER NOT NULL,
      n INTEGER NOT NULL,
      id TEXT NOT NULL,
      at INTEGER NOT NULL,
      author_id TEXT NOT NULL,
      author_name TEXT NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('public', 'admins')),
      via TEXT,
      agent TEXT CHECK (agent IS NULL OR json_valid(agent)),
      text TEXT NOT NULL,
      status TEXT,
      assignment TEXT,
      PRIMARY KEY (report_seq, n)
    ) STRICT`);
    // A store whose entries table has no `agent` column gains it, since CREATE TABLE IF NOT
    // EXISTS leaves an existing table as it is: none of its entries was made through the admin
    // connection.
    if (sql.exec("SELECT 1 FROM pragma_table_info('entries') WHERE name = 'agent'")
        .toArray().length === 0) {
      sql.exec("ALTER TABLE entries ADD COLUMN agent TEXT CHECK (agent IS NULL OR json_valid(agent))");
    }
    // The reporter's replies of a day are counted across all their reports.
    sql.exec("CREATE INDEX IF NOT EXISTS entries_author ON entries (author_id, at)");
    sql.exec(`CREATE TABLE IF NOT EXISTS grants (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      workspace_id TEXT,
      expires_at INTEGER NOT NULL,
      ended_at INTEGER
    ) STRICT`);
    sql.exec(`CREATE TABLE IF NOT EXISTS images (
      report_seq INTEGER NOT NULL,
      id TEXT PRIMARY KEY,
      reporter_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('pending', 'stored')),
      type TEXT,
      byte_length INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      n INTEGER NOT NULL
    ) STRICT`);
    sql.exec("CREATE INDEX IF NOT EXISTS images_report ON images (report_seq, n)");
    // A reporter's held bytes and uploads in flight are summed across all their reports.
    sql.exec("CREATE INDEX IF NOT EXISTS images_reporter ON images (reporter_id)");
    // The sweep reads the oldest 'pending' rows.
    sql.exec("CREATE INDEX IF NOT EXISTS images_state ON images (state, started_at)");
  }

  // --- The reporter ---

  /**
   * Files a report for `reporter`, with status "new", and returns it. `ownsWorkspace`: whether
   * the reporter owns the workspace the report names, as the caller found; false when it names
   * none. The caller has checked that the reporter can open what the context names. Throws
   * (TypeError) for a text that is blank or over MAX_FEEDBACK_REPORT_TEXT_LENGTH once trimmed and
   * a context that is malformed; refused `tooManyReports` once the reporter has filed
   * MAX_FEEDBACK_REPORTS_PER_DAY since UTC midnight. Sets the alarm that prunes the store when
   * none is set.
   */
  async submit(reporter: Pick<AiChatAuthorInfo, "id" | "name">, input: FeedbackReportInput,
      ownsWorkspace: boolean): Promise<OwnFeedbackReport> {
    this.#requireOn();
    let user = namedUser(reporter);
    let text = writtenText(input.text);
    let { workspaceId, ...context } = reportContext(input.context);
    let sql = this.ctx.storage.sql;
    // Reports are numbered in the order they are filed, so the newest ones are today's.
    let { today } = sql.exec<{ today: number }>(
      `SELECT COUNT(*) AS today FROM
         (SELECT filed_at FROM reports WHERE reporter_id = ? ORDER BY seq DESC LIMIT ?)
       WHERE filed_at >= ?`,
      user.id, MAX_FEEDBACK_REPORTS_PER_DAY, startOfUtcDay()).one();
    if (today >= MAX_FEEDBACK_REPORTS_PER_DAY) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.tooManyReports);
    }

    let id = crypto.randomUUID();
    let now = Date.now();
    sql.exec(
      `INSERT INTO reports (id, filed_at, reporter_id, reporter_name, text, workspace_id,
         owns_workspace, context, status, links, updated_at, last_admin_public, seen)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', '[]', ?, 0, 0)`,
      id, now, user.id, user.name, text, workspaceId ?? null,
      ownsWorkspace && workspaceId !== undefined ? 1 : 0, JSON.stringify(context), now);
    this.#notify({ kind: "reported", reportId: id, at: new Date(now) });
    if (await this.ctx.storage.getAlarm() === null) {
      await this.ctx.storage.setAlarm(now + DAY_MS);
    }
    return ownReportOf(this.#report("r.id = ?", id)!);
  }

  /**
   * Adds an image to a report `reporterId` filed: `image` is a stream of its bytes and
   * `byteLength` how many it holds, as the caller declared. The bytes go to the bucket as they
   * arrive, a piece at a time, and nothing is held whole. Returns the image once it is stored.
   *
   * Refused `imageTooLarge` over MAX_FEEDBACK_REPORT_IMAGE_BYTES; `notFound` for a report that is
   * not the reporter's or is past the retention in force (the alarm is about to delete it, and
   * an upload must not put that off); `closed`; `tooManyImages` at MAX_FEEDBACK_REPORT_IMAGES in
   * the report; `tooManyUploads` at MAX_FEEDBACK_REPORT_IMAGE_UPLOADS_PER_USER uploads of the
   * reporter in flight; `imageQuotaReached` past MAX_FEEDBACK_REPORT_IMAGE_BYTES_PER_USER; and
   * `imageNotRecognised` unless the first bytes are a PNG's, a JPEG's or a WebP's. Throws
   * (TypeError) for a `byteLength` that is not a whole number and for a stream that holds more
   * or fewer bytes than it, and an Error for an upload cut off after IMAGE_UPLOAD_SECONDS.
   * Whatever refuses or fails it, the stream is cancelled and nothing of it stays stored.
   */
  async addImage(reporterId: string, reportId: string, image: ReadableStream<Uint8Array>,
      byteLength: number): Promise<FeedbackReportImage> {
    let sql = this.ctx.storage.sql;
    let reader = image.getReader();
    let row: PendingImage;
    try {
      this.#requireOn();
      // 1. The length, before any row. Nothing shorter than a signature is an image.
      if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
        throw new TypeError("An image's byteLength must be a whole number.");
      }
      if (byteLength > MAX_FEEDBACK_REPORT_IMAGE_BYTES) {
        throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.imageTooLarge);
      }
      if (byteLength < IMAGE_SIGNATURE_BYTES) {
        throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.imageNotRecognised);
      }
      // 2. Stale uploads give their room back first. When the bucket cannot be reached they
      // keep it, and this upload goes on.
      try {
        await this.#sweepPendingImages();
      } catch (error) {
        logger.error("failed to delete the feedback report image uploads that never finished", {
          event: "feedback.report.image.sweep.failed", error,
        });
      }
      // 3. The retention in force, which fails the upload if it cannot be asked.
      let dueBefore = await this.#dueBefore();
      // 4. The reservation, in one step with that answer: there is no `await` from the answer
      // to the inserted row, so uploads racing each other count each other's.
      row = this.#reserveImage(auditOwnerId(reporterId), reportId, byteLength, dueBefore);
    } catch (error) {
      // No byte of the stream has been read.
      reader.cancel().catch(() => {});
      throw error;
    }

    let key = imageKey(row);
    let writer: WritableStreamDefaultWriter<Uint8Array> | undefined;
    let put: Promise<unknown> | undefined;
    let stored: FeedbackReportImage | undefined;
    let failure: unknown;
    // 5. The cut-off, counted from the reservation. It only marks the upload and stops its two
    // streams: the upload fails where it is waiting, and its cleanup deletes what there is.
    let cutOff: Error | undefined;
    let timer = setTimeout(() => {
      cutOff = uploadTookTooLong();
      reader.cancel(cutOff).catch(() => {});
      writer?.abort(cutOff).catch(() => {});
    }, IMAGE_UPLOAD_SECONDS * 1000);
    // What `step` settled as, unless the upload was cut off meanwhile: that is looked at first,
    // because a read that was waiting when its reader was cancelled rejects for a stream that
    // came over a binding and reports the end for a local one, and neither is the stream's own
    // error or end.
    let settled = async <T>(step: Promise<T>): Promise<T> => {
      let outcome = await step.then(value => ({ value }), (error: unknown) => ({ error }));
      if (cutOff !== undefined) throw cutOff;
      if ("error" in outcome) throw outcome.error;
      return outcome.value;
    };
    try {
      // 6. The format, from the first bytes, before anything is sent to the bucket. The pieces
      // read for it are kept as they came.
      let read = async (): Promise<Uint8Array | undefined> => {
        let { done, value } = await settled(reader.read());
        return done ? undefined : value;
      };
      let head: Uint8Array[] = [];
      let prefix = new Uint8Array(IMAGE_SIGNATURE_BYTES);
      for (let held = 0; held < IMAGE_SIGNATURE_BYTES;) {
        let piece = await read();
        if (piece === undefined) throw fewerBytesThanDeclared();
        prefix.set(piece.subarray(0, IMAGE_SIGNATURE_BYTES - held), held);
        held += piece.byteLength;
        head.push(piece);
      }
      let type = FEEDBACK_REPORT_IMAGE_TYPES.find(known => known === imageMimeTypeOf(prefix));
      if (type === undefined) {
        throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.imageNotRecognised);
      }

      // 7. The put, with the last byte held back. The bucket stores an object as soon as its
      // body has received `byteLength` bytes, before the body is closed, and an abort after
      // that leaves the object. So until the source has reported its end the body is a byte
      // short, and the bucket can hold nothing of an upload that turns out longer or broken.
      let body = new FixedLengthStream(byteLength);
      writer = body.writable.getWriter();
      put = this.env.FEEDBACK_IMAGES.put(key, body.readable);
      // Awaited below and in the cleanup; a rejection that arrives in between is not unhandled.
      put.catch(() => {});
      let count = 0;
      let last: Uint8Array | undefined;
      // One piece at a time, each written before the next is read: the bucket's own
      // backpressure, with nothing held but the piece in hand.
      let next = async () => head.shift() ?? await read();
      for (let piece = await next(); piece !== undefined; piece = await next()) {
        if (piece.byteLength === 0) continue;
        if (count + piece.byteLength > byteLength) {
          throw new TypeError("The image holds more bytes than its byteLength.");
        }
        count += piece.byteLength;
        if (count < byteLength) {
          await settled(writer.write(piece));
        } else {
          last = piece.slice(-1);
          if (piece.byteLength > 1) await settled(writer.write(piece.subarray(0, -1)));
        }
      }
      if (last === undefined) throw fewerBytesThanDeclared();
      await settled(writer.write(last));
      await settled(writer.close());
      await settled(put);

      // 8. The finish, in one step: the put resolved and the upload was not cut off. A row as
      // old as the sweep takes is the sweep's, so a row a sweep has read never becomes 'stored'
      // under it.
      let finished = sql.exec(
        `UPDATE images SET state = 'stored', type = ?
         WHERE id = ? AND state = 'pending' AND started_at > ? RETURNING id`,
        type, row.id, Date.now() - PENDING_IMAGE_SECONDS * 1000).toArray();
      if (finished.length === 0) {
        // The put outlasted its row's age. When a sweep has taken the row since, it is put back
        // while its report exists, so that the object this put stored has a row while the
        // cleanup deletes it, and is the sweep's to retry if that delete fails. This is the one
        // place that leans on a delete succeeding: when the report has been deleted since, or
        // the sweep deletes the row after this step, the object has no row to be retried by,
        // and the cleanup's delete is the one it gets.
        this.#insertPendingImage(row);
        throw uploadTookTooLong();
      }
      stored = { id: row.id, type, byteLength };
      this.#notify({ kind: "changed", reportId, change: "image", at: new Date() });
      return stored;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      // 9. The cleanup of an upload that did not store its image.
      clearTimeout(timer);
      if (stored === undefined) {
        reader.cancel(failure).catch(() => {});
        writer?.abort(failure).catch(() => {});
        try {
          if (put !== undefined) {
            // The delete is sent only once the put has settled, resolved or rejected: sent
            // sooner it can be answered before the put lands, and the object then stays.
            await put.then(() => {}, () => {});
            await this.env.FEEDBACK_IMAGES.delete(key);
          }
          sql.exec("DELETE FROM images WHERE id = ? AND state = 'pending'", row.id);
        } catch (error) {
          // The row stays for the sweep, which deletes the object again and then the row.
          logger.error("failed to delete a feedback report image that was not stored", {
            event: "feedback.report.image.delete.failed", error,
          });
        }
      }
    }
  }

  /** One page of the reporter's reports, newest first, FEEDBACK_REPORT_PAGE_SIZE at most. The
   * cursor is the id of the last report of the page before, which is the reporter's own: a report's
   * number counts every report the deployment was sent, so it is never handed to a reporter or
   * taken from one. Throws for a cursor that is not the id of a report `reporterId` filed. */
  listOwn(reporterId: string, cursor?: string): OwnFeedbackReportPage {
    this.#requireOn();
    let reporter = auditOwnerId(reporterId);
    let before: number | undefined;
    if (cursor !== undefined) {
      before = this.#report("r.id = ? AND r.reporter_id = ?", cursor, reporter)?.seq;
      if (before === undefined) throw new TypeError("Invalid cursor.");
    }
    let { rows, last } = this.#page(
        ["r.reporter_id = ?"], [reporter], before, FEEDBACK_REPORT_PAGE_SIZE);
    let page: OwnFeedbackReportPage = { reports: rows.map(ownReportOf) };
    if (last !== undefined) page.nextCursor = last.id;
    return page;
  }

  /** A report `reporterId` filed, with its public thread, oldest entry first, each entry as the
   * reporter reads it: an admin's without the admin's id. `notFound` for any other report. */
  getOwn(reporterId: string, reportId: string): OwnFeedbackReport & { entries: FeedbackReportEntry[] } {
    this.#requireOn();
    let row = this.#ownReport(reporterId, reportId);
    return { ...ownReportOf(row), entries: this.#entries(row.seq, "reporter") };
  }

  /** The bytes of an image of a report `reporterId` filed, as a stream: the reporter's read.
   * `notFound` for any other report, and for an image that is not stored in it. */
  async readOwnImage(reporterId: string, reportId: string, imageId: string)
      : Promise<ReadableStream<Uint8Array>> {
    this.#requireOn();
    return this.#openImage(this.#storedImage(this.#ownReport(reporterId, reportId), imageId));
  }

  /**
   * Adds the reporter's reply to the public thread of a report they filed, and returns it. A
   * reply to a report that is "answered" or "waitingOnReporter" sets it "withAdmin", which the
   * entry then carries. Throws (TypeError) for a text that is not one; refused `notFound`,
   * `closed`, `threadFull` at MAX_FEEDBACK_REPORT_THREAD_ENTRIES replies in the report, and
   * `tooManyReplies` at MAX_FEEDBACK_REPORT_REPLIES_PER_DAY replies since UTC midnight over all the
   * reporter's reports. The admins' entries count in neither.
   */
  reply(reporter: Pick<AiChatAuthorInfo, "id" | "name">, reportId: string, text: string)
      : FeedbackReportEntry {
    this.#requireOn();
    let user = namedUser(reporter);
    let body = writtenText(text);
    let report = this.#ownReport(user.id, reportId);
    if (report.status === "closed") {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.closed);
    }
    if (this.#threadCount(report.seq, "replies") >= MAX_FEEDBACK_REPORT_THREAD_ENTRIES) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.threadFull);
    }
    let { today } = this.ctx.storage.sql.exec<{ today: number }>(
      `SELECT COUNT(*) AS today FROM entries
       WHERE author_id = ? AND at >= ? AND ${THREAD_KINDS.replies}`,
      user.id, startOfUtcDay()).one();
    if (today >= MAX_FEEDBACK_REPORT_REPLIES_PER_DAY) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.tooManyReplies);
    }
    let reopens = report.status === "answered" || report.status === "waitingOnReporter";
    let entry = this.#addEntry(report.seq, user, "public", null, body,
        reopens ? "withAdmin" : undefined);
    this.#changed(reportId, "reply", entry, reopens ? "withAdmin" : undefined);
    return entryOf(entry, "reporter");
  }

  /** How many of the reporter's reports hold a public entry an admin wrote that they have not
   * marked seen. An admins-only entry and a bare change of status change nothing here. */
  unseenCount(reporterId: string): number {
    this.#requireOn();
    return this.ctx.storage.sql.exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM reports WHERE reporter_id = ? AND last_admin_public > seen",
      auditOwnerId(reporterId)).one().count;
  }

  /** Marks what a report `reporterId` filed holds now as seen. `notFound` for any other report,
   * of which nothing is written: the one statement names the report and its reporter. */
  markSeen(reporterId: string, reportId: string): void {
    this.#requireOn();
    let marked = this.ctx.storage.sql.exec(
      "UPDATE reports SET seen = last_admin_public WHERE id = ? AND reporter_id = ? RETURNING seq",
      reportId, auditOwnerId(reporterId)).toArray();
    if (marked.length === 0) throw notFound();
  }

  // --- The grant given with a report ---

  /**
   * Throws `notFound` unless report `reportId` can be linked to a grant `reporterId` is about to
   * give: the report is theirs; for scope "workspace" it names `link.workspaceId`; for scope
   * "account" it names no workspace or one its reporter owns, so that a report never shows a
   * grant that does not cover its workspace; and the grant it holds, if any, is `link.grantId`
   * or has ended. Reads only: called before the grant is stored, so that a grant is never given
   * for a report that cannot show it.
   */
  checkGrantLink(reporterId: string, reportId: string, link: GrantLink): void {
    this.#requireOn();
    this.#linkableReport(auditOwnerId(reporterId), reportId, link);
  }

  /**
   * Throws `notFound` unless report `reportId` names workspace `workspaceId`, whoever filed it.
   * What an admin's view of that workspace opened for the report is decided by
   * (AdminWorkspaceInspectOptions.forFeedbackReport). Reads only. Called by the workspace, with
   * its own id, never on a client's word. Refused `off` while the deployment takes no feedback
   * reports.
   */
  checkReportWorkspace(reportId: string, workspaceId: string): void {
    this.#requireOn();
    let [report] = this.ctx.storage.sql.exec(
      "SELECT 1 FROM reports WHERE id = ? AND workspace_id = ?", reportId, workspaceId).toArray();
    if (report === undefined) throw notFound();
  }

  /**
   * Stores what the workspace or account that holds a grant says of it, after it stored the grant
   * or its change. Called by the workspace or the account, never on a client's word.
   *
   * With `reportId` it links that report to the grant under the rule of checkGrantLink(), checked
   * again here in the same synchronous step as the link, inserting the grant's row when there is
   * none. The report is `reporterId`'s: whoever gave the grant, who is `ownerId` unless a
   * collaborator gave a workspace's. A report's ended grant is replaced, a live one is not; in the
   * same step the replaced grant's row is deleted unless another report still names it.
   *
   * Without `reportId` it only updates: the row of a grant some report names takes the new end,
   * and a grant no report names is not stored at all. It never inserts.
   *
   * So `grants` holds only rows a report names, whatever an owner's calls: an owner gives and
   * ends grants without limit, and this table must not grow with them. The same end noted twice
   * changes nothing the second time, and an end once stored stays: a grant never goes back to
   * live, so a call that says it is, made before the end and delivered after, clears nothing.
   */
  noteGrant(ownerId: string, grant: FeedbackReportGrant & { workspaceId?: string },
      reportId?: string, reporterId: string = ownerId): void {
    let owner = auditOwnerId(ownerId);
    let sql = this.ctx.storage.sql;
    let expiresAt = grant.expiresAt.getTime();
    let endedAt = grant.endedAt?.getTime() ?? null;
    // A new link is refused while reports are off; an update of the copies reports keep is not.
    if (reportId !== undefined) this.#requireOn();
    if (reportId === undefined) {
      sql.exec(
        `UPDATE grants SET expires_at = ?, ended_at = COALESCE(ended_at, ?)
         WHERE id = ? AND owner_id = ?`, expiresAt, endedAt, grant.id, owner);
      return;
    }
    let linked = this.ctx.storage.transactionSync(() => {
      let report = this.#linkableReport(auditOwnerId(reporterId), reportId,
          { scope: grant.scope, workspaceId: grant.workspaceId, grantId: grant.id });
      // A row under this id that another owner's grant made is not this grant's.
      let stored = sql.exec<{ owner_id: string }>(
          "SELECT owner_id FROM grants WHERE id = ?", grant.id).toArray();
      if (stored.length > 0 && stored[0].owner_id !== owner) throw notFound();
      sql.exec(
        `INSERT INTO grants (id, owner_id, scope, workspace_id, expires_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           expires_at = excluded.expires_at,
           ended_at = COALESCE(grants.ended_at, excluded.ended_at)`,
        grant.id, owner, grant.scope, grant.workspaceId ?? null, expiresAt, endedAt);
      sql.exec("UPDATE reports SET grant_id = ? WHERE seq = ?", grant.id, report.seq);
      if (report.grant_id !== null) this.#deleteUnnamedGrants([report.grant_id]);
      return report.grant_id !== grant.id;
    });
    // Only a grant the report did not show already is news. It is queued under the report's id, so
    // a watcher is told of the grants of one report once while the delivery queue remembers it (a
    // day): an owner who gives and ends grants in a loop adds no row per grant. The event itself
    // has an id of its own, so one told after that is a new event, not a retry.
    if (linked) {
      this.#notify({ kind: "changed", reportId, change: "grant", at: new Date() },
          `grant-${reportId}`);
    }
  }

  // The report `reportId` when the rule of checkGrantLink() lets `reporter` (as auditOwnerId()
  // gives it) link it; throws `notFound` otherwise.
  #linkableReport(reporter: string, reportId: string, link: GrantLink)
      : { seq: number; grant_id: string | null } {
    type Row = {
      seq: number; workspace_id: string | null; owns_workspace: number; grant_id: string | null;
      expires_at: number | null; ended_at: number | null;
    };
    let [report] = this.ctx.storage.sql.exec<Row>(
      `SELECT r.seq, r.workspace_id, r.owns_workspace, r.grant_id, g.expires_at, g.ended_at
       FROM reports r LEFT JOIN grants g ON g.id = r.grant_id
       WHERE r.id = ? AND r.reporter_id = ?`, reportId, reporter).toArray();
    if (report === undefined) throw notFound();
    let covered = link.scope === "workspace"
        ? link.workspaceId !== undefined && report.workspace_id === link.workspaceId
        : link.scope === "account" &&
            (report.workspace_id === null || report.owns_workspace === 1);
    if (!covered) throw notFound();
    let held = report.grant_id !== null && report.grant_id !== link.grantId;
    if (held && report.ended_at === null && report.expires_at! > Date.now()) throw notFound();
    return report;
  }

  // Deletes each of `ids` from `grants` unless a report names it.
  #deleteUnnamedGrants(ids: string[]): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM grants WHERE id IN (SELECT value FROM json_each(?))
         AND NOT EXISTS (SELECT 1 FROM reports WHERE grant_id = grants.id)`,
      JSON.stringify(ids));
  }

  // --- The admins ---

  /** One page of reports, newest first, filtered as `query` says; `limit` is validated by the
   * caller. Throws for a malformed cursor or a filter over 1000 characters. The reporter and
   * assignee filters take an id as a report shows it or whole. */
  list(query: Omit<AdminFeedbackReportQuery, "limit"> & { limit: number }): AdminFeedbackReportPage {
    this.#requireOn();
    let limit = adminListLimit(query.limit);
    for (let filter of [query.reporter, query.workspace, query.assignee]) {
      if (filter !== undefined && filter.length > MAX_FILTER_LENGTH) {
        throw new TypeError(`Report filters must be at most ${MAX_FILTER_LENGTH} characters.`);
      }
    }
    let where: string[] = [];
    let params: string[] = [];
    if (query.status !== undefined) {
      where.push("r.status = ?");
      params.push(query.status);
    }
    if (query.priority !== undefined) {
      where.push("r.priority = ?");
      params.push(query.priority);
    }
    if (query.unprioritized) where.push("r.priority IS NULL");
    if (query.reporter !== undefined) {
      where.push("r.reporter_id = ?");
      params.push(auditOwnerId(query.reporter));
    }
    if (query.workspace !== undefined) {
      where.push("r.workspace_id = ?");
      params.push(query.workspace);
    }
    if (query.assignee !== undefined) {
      where.push("r.assignee_id = ?");
      params.push(auditOwnerId(query.assignee));
    }
    if (query.unassigned) where.push("r.assignee_id IS NULL");
    let before: number | undefined;
    if (query.cursor !== undefined) {
      before = /^[0-9]+$/.test(query.cursor) ? Number(query.cursor) : NaN;
      if (!Number.isSafeInteger(before)) throw new TypeError("Invalid cursor.");
    }
    let { rows, last } = this.#page(where, params, before, limit);
    let page: AdminFeedbackReportPage = { reports: rows.map(adminReportOf) };
    if (last !== undefined) page.nextCursor = String(last.seq);
    return page;
  }

  /** One report with its whole thread, admins-only entries included, oldest entry first.
   * `notFound` for an id that names none. */
  get(reportId: string): AdminFeedbackReport & { entries: FeedbackReportEntry[] } {
    this.#requireOn();
    let row = this.#report("r.id = ?", reportId);
    if (row === undefined) throw notFound();
    return { ...adminReportOf(row), entries: this.#entries(row.seq, "admins") };
  }

  /** The bytes of an image of any report, as a stream: the admins' read. The caller has checked
   * that it serves an admin. `notFound` for an image that is not stored in that report. */
  async readImage(reportId: string, imageId: string): Promise<ReadableStream<Uint8Array>> {
    this.#requireOn();
    return this.#openImage(this.#storedImage(this.#reportSeq(reportId), imageId));
  }

  /**
   * Adds an entry `admin` wrote to a report's thread, for the reporter ("public") or for admins
   * alone ("admins"), and returns it, labelled as `via` and `agent` say it was made. It changes no
   * status, and works on a closed report. A public one makes the report unseen by its reporter.
   * Throws (TypeError) for a text or a visibility that is not one; refused `notFound`, and
   * `threadFull` once the admins have written MAX_FEEDBACK_REPORT_THREAD_ENTRIES entries of that
   * visibility. The entries made through the admin connection, which a rule can approve with
   * nobody deciding, are bounded apart and take no place of a person's.
   */
  addEntry(admin: Pick<AiChatAuthorInfo, "id" | "name">, via: AdminVia, reportId: string,
      text: string, visibility: FeedbackReportEntry["visibility"], agent?: AdminAgentOrigin)
      : FeedbackReportEntry {
    this.#requireOn();
    let caller: ReportCaller = { via, agent };
    let author = namedUser(admin);
    let body = writtenText(text);
    if (visibility !== "public" && visibility !== "admins") {
      throw new TypeError("Invalid visibility.");
    }
    let { seq } = this.#reportSeq(reportId);
    let written = this.#threadCount(seq, visibility === "public" ? "adminPublic" : "adminOnly",
        caller.via === "gatekeeper");
    if (written >= MAX_FEEDBACK_REPORT_THREAD_ENTRIES) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.threadFull);
    }
    let entry = this.#addEntry(seq, author, visibility, caller, body);
    this.#changed(reportId, visibility === "public" ? "reply" : "note", entry);
    return entryOf(entry, "admins");
  }

  /**
   * Sets a report's status, entered in its thread as a line with no text that names `admin` and
   * is labelled as `via` and `agent` say it was made: public, or for admins alone when the reporter
   * reads the old status and the new one as the same. A status the report already has changes
   * nothing. A person's call is never refused `threadFull`, so a full thread can still be closed;
   * one made through the admin connection is, once MAX_FEEDBACK_REPORT_THREAD_ENTRIES changes of
   * this report's status were made through it. It leaves the report as seen as it was. Throws
   * (TypeError) for a status that is not one; refused `notFound`.
   */
  setStatus(admin: Pick<AiChatAuthorInfo, "id" | "name">, via: AdminVia, reportId: string,
      status: FeedbackReportStatus, agent?: AdminAgentOrigin): void {
    this.#requireOn();
    let caller: ReportCaller = { via, agent };
    let author = namedUser(admin);
    if (!FEEDBACK_REPORT_STATUSES.includes(status)) throw new TypeError("Invalid status.");
    let report = this.#reportSeq(reportId);
    if (report.status === status) return;
    if (caller.via === "gatekeeper" &&
        this.#threadCount(report.seq, "status", true) >= MAX_FEEDBACK_REPORT_THREAD_ENTRIES) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.threadFull);
    }
    // A move the reporter reads as no move is a line for the admins alone.
    let reads = feedbackReportStatusForReporter;
    let visibility: FeedbackReportEntry["visibility"] =
        reads(report.status as FeedbackReportStatus) === reads(status) ? "admins" : "public";
    this.#changed(reportId, "status",
        this.#addEntry(report.seq, author, visibility, caller, "", status), status);
  }

  /**
   * Makes `admin` the assignee of a report, entered in its thread as a line for admins alone
   * that names them and is labelled as `via` and `agent` say it was made. It changes no status. A
   * report `admin` already holds is left as it is. Another admin's is taken only from the admin
   * `takeOverFrom` names (by the id the report shows for its assignee), compared in the step
   * that writes the new holder, so that a report is never taken from an admin the caller did not
   * name. A call made through the admin connection may not set it: only a person takes a report
   * from a person. Throws (TypeError) for a take-over through the admin connection; refused
   * `notFound`, `assigned` for a report another admin holds, and `threadFull` for a call made
   * through the admin connection once MAX_FEEDBACK_REPORT_THREAD_ENTRIES changes of this report's
   * assignee were made through it.
   */
  claim(admin: Pick<AiChatAuthorInfo, "id" | "name">, via: AdminVia, reportId: string,
      takeOverFrom?: string, agent?: AdminAgentOrigin): void {
    this.#requireOn();
    let caller: ReportCaller = { via, agent };
    let holder = namedUser(admin);
    if (caller.via === "gatekeeper" && takeOverFrom !== undefined) {
      throw new TypeError("Only a person takes a feedback report over.");
    }
    let report = this.#reportSeq(reportId);
    if (report.assignee_id === holder.id) return;
    if (report.assignee_id !== null && report.assignee_id !== takeOverFrom) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.assigned);
    }
    this.#assign(report, holder, caller, report.assignee_id === null ? "claimed" : "takenOver");
  }

  /**
   * Leaves a report `admin` holds with no assignee, entered in its thread as claim() enters a
   * claim. A report nobody holds is left as it is. Refused `notFound`, `assigned` for a report
   * another admin holds, and `threadFull` as claim() is.
   */
  release(admin: Pick<AiChatAuthorInfo, "id" | "name">, via: AdminVia, reportId: string,
      agent?: AdminAgentOrigin): void {
    this.#requireOn();
    let caller: ReportCaller = { via, agent };
    let holder = namedUser(admin);
    let report = this.#reportSeq(reportId);
    if (report.assignee_id === null) return;
    if (report.assignee_id !== holder.id) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.assigned);
    }
    this.#assign(report, holder, caller, "released");
  }

  // Enters a change of assignee in a report's thread, bounded for the admin connection as its
  // changes of status are (see setStatus()).
  #assign(report: { seq: number; id: string }, author: NamedUser, caller: ReportCaller,
      assignment: FeedbackReportAssignment): void {
    if (caller.via === "gatekeeper" &&
        this.#threadCount(report.seq, "assignment", true) >= MAX_FEEDBACK_REPORT_THREAD_ENTRIES) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.threadFull);
    }
    this.#changed(report.id, "assignment",
        this.#addEntry(report.seq, author, "admins", caller, "", undefined, assignment));
  }

  /** Replaces a report's links with `links` as reportLinks() keeps them. Throws (TypeError) for
   * links that are not ones; refused `notFound`. */
  setLinks(reportId: string, links: string[]): void {
    this.#requireOn();
    let kept = JSON.stringify(reportLinks(links));
    let changed = this.ctx.storage.sql.exec(
        "UPDATE reports SET links = ? WHERE id = ? AND links <> ? RETURNING seq",
        kept, reportId, kept).toArray();
    // No row: the report has these links already, or there is no such report.
    if (changed.length === 0) return void this.#reportSeq(reportId);
    this.#notify({ kind: "changed", reportId, change: "links", at: new Date() });
  }

  /** Sets a report's priority, or clears it with null. Enters nothing in its thread. Throws
   * (TypeError) for a priority that is not one; refused `notFound`. */
  setPriority(reportId: string, priority: FeedbackReportPriority | null): void {
    this.#requireOn();
    if (priority !== null && !FEEDBACK_REPORT_PRIORITIES.includes(priority)) {
      throw new TypeError("Invalid priority.");
    }
    let changed = this.ctx.storage.sql.exec(
        "UPDATE reports SET priority = ? WHERE id = ? AND priority IS NOT ? RETURNING seq",
        priority, reportId, priority).toArray();
    // No row: the report has this priority already, or there is no such report.
    if (changed.length === 0) return void this.#reportSeq(reportId);
    this.#notify({ kind: "changed", reportId, change: "priority", at: new Date() });
  }

  // --- Watchers ---

  /** Enables watcher `key`, or replaces what it was enabled with: both of its records are stored,
   * or neither. Called by the admin connection's controller, never on a client's word. Refused
   * `off` while the deployment takes no feedback reports; unregisterWatcher() is not. */
  registerWatcher(key: string, registration: ReportWatcherRegistration,
      capabilities: ReportWatcherCapabilities): void {
    this.#requireOn();
    this.ctx.storage.transactionSync(() => this.#watchers.set(key, registration, capabilities));
  }

  /** Disables watcher `key`, and ends its queued deliveries. */
  unregisterWatcher(key: string): void {
    this.#watchers.remove(key);
  }

  // Tells the watchers of a write `entry` made: see #notify().
  #changed(reportId: string, change: FeedbackReportChange, entry: EntryRow,
      status?: FeedbackReportStatus): void {
    this.#notify({ kind: "changed", reportId, change, entryId: entry.id, at: new Date(entry.at),
        ...(status !== undefined && { status }) });
  }

  // Queues `event` for every enabled watcher, with an eventId of its own, in the delivery queue
  // under `queueId` when the caller coalesces events under one (an event queued while one under it
  // is remembered is dropped), in the same synchronous step as the write it tells of. The alarm,
  // which delivers it, is brought forward only when the queue's next delivery came sooner: a
  // dropped event adds no work, and wakes nothing. Nothing of the delivery can refuse or delay
  // the write. With no watcher it does nothing.
  #notify(event: DistributiveOmit<FeedbackReportEvent, "eventId">, queueId?: string): void {
    let watchers = this.#watchers.entries();
    if (watchers.length === 0) return;
    let now = Date.now();
    let eventId = crypto.randomUUID();
    let dueBefore = this.#watchers.nextDue();
    for (let [key] of watchers) {
      this.#watchers.enqueue(key, queueId ?? eventId, { ...event, eventId } as FeedbackReportEvent, now);
    }
    let due = this.#watchers.nextDue();
    if (due !== undefined && (dueBefore === undefined || due < dueBefore)) {
      void this.ctx.storage.setAlarm(Math.max(due, now));
    }
  }

  // --- Images ---

  // The reservation of an upload of `byteLength` bytes to the report `reportId`, by `reporter`
  // (as auditOwnerId() gives it): its 'pending' row, inserted here. One synchronous step, so
  // that what it counts cannot change before its row is in. Once inserted the row holds the
  // declared length and a slot in the report, so uploads racing each other cannot pass a bound
  // together. `dueBefore` is #dueBefore()'s answer.
  #reserveImage(reporter: string, reportId: string, byteLength: number, dueBefore: number)
      : PendingImage {
    let sql = this.ctx.storage.sql;
    let [report] = sql.exec<{ seq: number; id: string; status: string; due: number }>(
      `SELECT seq, id, status, ${REPORT_DUE} AS due FROM reports
       WHERE id = ? AND reporter_id = ?`, dueBefore, reportId, reporter).toArray();
    if (report === undefined || report.due) throw notFound();
    if (report.status === "closed") {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.closed);
    }
    let { images } = sql.exec<{ images: number }>(
      "SELECT COUNT(*) AS images FROM images WHERE report_seq = ?", report.seq).one();
    if (images >= MAX_FEEDBACK_REPORT_IMAGES) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.tooManyImages);
    }
    // Over all the reporter's reports. An upload in flight is a stream and an open put held in
    // this one object, so a reporter may not hold one for every slot of every open report.
    let held = sql.exec<{ uploads: number; bytes: number }>(
      `SELECT COUNT(*) FILTER (WHERE state = 'pending') AS uploads,
         COALESCE(SUM(byte_length), 0) AS bytes
       FROM images WHERE reporter_id = ?`, reporter).one();
    if (held.uploads >= MAX_FEEDBACK_REPORT_IMAGE_UPLOADS_PER_USER) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.tooManyUploads);
    }
    if (held.bytes + byteLength > MAX_FEEDBACK_REPORT_IMAGE_BYTES_PER_USER) {
      throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.imageQuotaReached);
    }
    let row: PendingImage = {
      report_seq: report.seq, report_id: report.id, id: crypto.randomUUID(),
      reporter_id: reporter, byte_length: byteLength, started_at: Date.now(),
    };
    this.#insertPendingImage(row);
    return row;
  }

  // Inserts an upload's 'pending' row, last among its report's images: only while its report
  // exists, and not over a row of that id.
  #insertPendingImage(image: PendingImage): void {
    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO images
         (report_seq, id, reporter_id, state, byte_length, started_at, n)
       SELECT seq, ?, ?, 'pending', ?, ?,
         (SELECT COALESCE(MAX(n), 0) + 1 FROM images WHERE report_seq = reports.seq)
       FROM reports WHERE seq = ?`,
      image.id, image.reporter_id, image.byte_length, image.started_at, image.report_seq);
  }

  // Deletes the uploads that never finished: up to PRUNE_BATCH 'pending' rows older than
  // PENDING_IMAGE_SECONDS, oldest first, their objects in one call of the bucket and then, once
  // that resolved, the rows. It waits for no put: an upload whose row is that old is gone, or
  // is refused at its finish. Throws what the bucket threw, having deleted no row.
  async #sweepPendingImages(): Promise<boolean> {
    let sql = this.ctx.storage.sql;
    let stale = sql.exec<ImageKey>(
      `SELECT r.id AS report_id, i.id FROM images i JOIN reports r ON r.seq = i.report_seq
       WHERE i.state = 'pending' AND i.started_at < ? ORDER BY i.started_at LIMIT ?`,
      Date.now() - PENDING_IMAGE_SECONDS * 1000, PRUNE_BATCH).toArray();
    if (stale.length === 0) return false;
    await this.env.FEEDBACK_IMAGES.delete(stale.map(imageKey));
    this.ctx.storage.transactionSync(() => {
      for (let { id } of stale) {
        sql.exec("DELETE FROM images WHERE id = ? AND state = 'pending'", id);
      }
    });
    return true;
  }

  // The row of the 'stored' image `imageId` of `report`; `notFound` for an id that names none
  // there, and for an upload that has not finished.
  #storedImage(report: { seq: number; id: string }, imageId: string): ImageKey {
    let [image] = this.ctx.storage.sql.exec<{ id: string }>(
      "SELECT id FROM images WHERE report_seq = ? AND id = ? AND state = 'stored'",
      report.seq, imageId).toArray();
    if (image === undefined) throw notFound();
    return { report_id: report.id, id: image.id };
  }

  // The bytes of the image a row names, as the bucket's own byte stream, which crosses the
  // binding as it is: nothing is read or held here. `notFound` when the object is not there.
  async #openImage(image: ImageKey): Promise<ReadableStream<Uint8Array>> {
    let object = await this.env.FEEDBACK_IMAGES.get(imageKey(image));
    if (object === null) {
      logger.error("a feedback report image's row has no object in the bucket", {
        event: "feedback.report.image.missing",
      });
      throw notFound();
    }
    return object.body;
  }

  // --- Retention ---

  // The time before which a report was filed if it is past the retention in force: see
  // REPORT_DUE. The retention is asked of AdminSettings (the committed config) each time, never
  // kept.
  async #dueBefore(): Promise<number> {
    let config = await this.ctx.exports.AdminSettings.getByName("").committedAdminConfig();
    return Date.now() - adminAccessPolicy(config, this.env).feedbackReportRetentionDays * DAY_MS;
  }

  /**
   * Deletes the reports filed before the retention in force, with their threads and images,
   * PRUNE_BATCH a run, and the uploads that never finished. If the retention cannot be asked
   * no report is deleted, since a report must not go by a value that may be stale.
   *
   * A due report with no image goes at once, by the cutoff just read, before the bucket is
   * called at all; the uploads that never finished are swept next. A report's images go
   * first: their objects in one call of the bucket, then their rows, then each report of the
   * batch that has no image row left and is still due by the retention read again after the
   * bucket answered. So a report whose objects could not
   * be deleted keeps its rows and is retried, as is one that gained an image while the bucket
   * was called, and a report with no image goes whatever the bucket did. A due report with an
   * upload in flight is left for a later run: the upload finishes or is swept within
   * PENDING_IMAGE_SECONDS, and none begins on a due report.
   *
   * Beside the sweep it delivers the watchers' events that are due
   * (AdminBinding.watchFeedbackReports()), never holding the sweep back: a write brings the alarm
   * forward to deliver its event, and a delivery that has not settled within WATCHER_RUN_MS of the
   * sweep's end is joined by the next alarm.
   *
   * Sets the next alarm itself: an hour ahead after a failure, else a minute ahead while a
   * report is still due, else a day ahead while anything remains, and no later than a watcher's
   * next delivery. Never throws: the platform gives up on an alarm that keeps throwing.
   */
  async alarm(): Promise<void> {
    let sql = this.ctx.storage.sql;
    let failed = false;
    let dueLeft = false;
    // A failure of the bucket alone holds up only what needs it: due reports with no image left
    // still go a minute apart.
    let bucketFailed = false;
    let bareDueLeft = false;
    // Uploads that never finished, past one sweep's batch.
    let staleLeft = false;
    // A run that never ends (a bucket call that does not answer before the platform stops the
    // handler) still leaves the next one set: the reschedule below replaces it.
    try {
      await this.ctx.storage.setAlarm(Date.now() + HOUR_MS);
    } catch (error) {
      logger.error("failed to set the feedback reports' fallback alarm", {
        event: "feedback-reports.alarm.failed", error,
      });
    }
    // The watchers' deliveries run beside the sweep, which never waits on a watcher's code; they
    // are waited for below no longer than WATCHER_RUN_MS, and a run that outlasts it is joined by
    // the next alarm's.
    let delivered = this.#watchers.run(Date.now()).catch((error: unknown) => {
      logger.error("failed to deliver feedback report events", {
        event: "feedback.reports.watcher.failed", error,
      });
    });
    // A sweep waits for the time the last one set (SWEEP_AT_KEY), however many of the watchers'
    // deliveries bring the alarm forward meanwhile: those wakeups deliver and sweep nothing.
    let sweepAt = this.ctx.storage.kv.get<number>(SWEEP_AT_KEY);
    if (sweepAt !== undefined && sweepAt > Date.now()) {
      await this.#settleDeliveries(delivered);
      try {
        await this.ctx.storage.setAlarm(Math.min(sweepAt, this.#watchers.nextDue() ?? Infinity));
      } catch (error) {
        logger.error("failed to set the feedback reports' next alarm", {
          event: "feedback-reports.alarm.failed", error,
        });
      }
      return;
    }
    try {
      let dueBefore = await this.#dueBefore();
      // Chosen in `filed_at` order, which its index answers without reading the table.
      let image = "SELECT 1 FROM images WHERE report_seq = reports.seq";
      let dueSeqs = (where: string, limit: number) => sql.exec<{ seq: number }>(
        `SELECT seq FROM reports WHERE ${REPORT_DUE} AND ${where} ORDER BY filed_at, seq LIMIT ?`,
        dueBefore, limit).toArray().map(({ seq }) => seq);
      // The reports with no image fill the batch first, and those with images what is left of
      // it: reports whose objects cannot be deleted stay due, and chosen by age alone they
      // would fill every batch ahead of the reports that need nothing of the bucket.
      let bare = dueSeqs(`NOT EXISTS (${image})`, PRUNE_BATCH);
      // Those with no image go in this synchronous step, by the cutoff just read, ahead of every
      // call of the bucket: a wait on it is time in which the retention can be lengthened, and a
      // bucket that does not answer must hold up no report that needs nothing of it.
      this.#deleteReports(bare);
      // The uploads that never finished go next, so that a report they held is not left due.
      // A sweep that called the bucket was time in which the retention can have changed: the
      // reports with images are chosen by the cutoff read again after it.
      let swept = false;
      try {
        swept = await this.#sweepPendingImages();
      } catch (error) {
        swept = true;
        bucketFailed = true;
        logger.error("failed to delete the feedback report image uploads that never finished", {
          event: "feedback.report.image.sweep.failed", error,
        });
      }
      staleLeft = sql.exec(
        "SELECT 1 FROM images WHERE state = 'pending' AND started_at < ? LIMIT 1",
        Date.now() - PENDING_IMAGE_SECONDS * 1000).toArray().length > 0;
      if (swept) dueBefore = await this.#dueBefore();
      let pictured = dueSeqs(`EXISTS (${image}) AND NOT EXISTS (${image} AND state = 'pending')`,
          PRUNE_BATCH - bare.length);
      let seqs = JSON.stringify(pictured);
      let within = "IN (SELECT value FROM json_each(?))";
      let images = sql.exec<ImageKey>(
        `SELECT r.id AS report_id, i.id FROM images i JOIN reports r ON r.seq = i.report_seq
         WHERE i.report_seq ${within}`, seqs).toArray();
      let deleted = true;
      if (images.length > 0) {
        try {
          await this.env.FEEDBACK_IMAGES.delete(images.map(imageKey));
        } catch (error) {
          deleted = false;
          bucketFailed = true;
          logger.error("failed to delete the images of the feedback reports past their retention", {
            event: "feedback.report.image.delete.failed", error,
          });
        }
      }
      // The retention can have been lengthened while the bucket was called: a report is deleted
      // only if the cutoff read after it still has it due. One that is not keeps its thread, and
      // has lost the images the bucket deleted. If the cutoff cannot be read, none is deleted.
      let stillDueBefore: number | undefined = dueBefore;
      if (images.length > 0) {
        try {
          stillDueBefore = await this.#dueBefore();
        } catch (error) {
          stillDueBefore = undefined;
          failed = true;
          logger.error("failed to read the feedback report retention again", {
            event: "feedback-reports.prune.failed", error,
          });
        }
      }
      this.ctx.storage.transactionSync(() => {
        if (deleted) {
          sql.exec(`DELETE FROM images WHERE id ${within}`,
              JSON.stringify(images.map(({ id }) => id)));
        }
        if (stillDueBefore === undefined) return;
        let gone = sql.exec<{ seq: number }>(
          `SELECT seq FROM reports WHERE seq ${within} AND ${REPORT_DUE} AND NOT EXISTS
             (SELECT 1 FROM images WHERE report_seq = reports.seq)`, seqs, stillDueBefore).toArray();
        this.#deleteReports(gone.map(({ seq }) => seq));
      });
      dueLeft = sql.exec(`SELECT 1 FROM reports WHERE ${REPORT_DUE} LIMIT 1`, stillDueBefore ?? dueBefore)
          .toArray().length > 0;
      bareDueLeft = dueLeft && sql.exec(
        `SELECT 1 FROM reports WHERE ${REPORT_DUE} AND NOT EXISTS (${image}) LIMIT 1`,
        stillDueBefore ?? dueBefore).toArray().length > 0;
    } catch (error) {
      failed = true;
      logger.error("failed to delete the feedback reports past their retention", {
        event: "feedback-reports.prune.failed", error,
      });
    }
    await this.#settleDeliveries(delivered);
    try {
      // An empty store needs no alarm: submit() sets one with the next report.
      let kept = sql.exec(
        "SELECT 1 FROM reports UNION ALL SELECT 1 FROM images WHERE state = 'pending' LIMIT 1")
          .toArray();
      let delivery = this.#watchers.nextDue();
      if (kept.length > 0 || delivery !== undefined) {
        let pass = kept.length > 0
            ? Date.now() + (failed ? HOUR_MS : bareDueLeft ? MINUTE_MS : bucketFailed ? HOUR_MS
                : dueLeft || staleLeft ? MINUTE_MS : DAY_MS)
            : Infinity;
        // Kept for the alarms a watcher's delivery brings forward, which must not sweep sooner.
        if (kept.length > 0) this.ctx.storage.kv.put(SWEEP_AT_KEY, pass);
        else this.ctx.storage.kv.delete(SWEEP_AT_KEY);
        await this.ctx.storage.setAlarm(Math.min(pass, delivery ?? Infinity));
      } else {
        this.ctx.storage.kv.delete(SWEEP_AT_KEY);
        await this.ctx.storage.deleteAlarm();
      }
    } catch (error) {
      logger.error("failed to set the feedback reports' next alarm", {
        event: "feedback-reports.alarm.failed", error,
      });
    }
  }

  // Waits for an alarm's deliveries no longer than WATCHER_RUN_MS: a run that outlasts it is
  // joined by the next alarm's.
  async #settleDeliveries(delivered: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([delivered,
        new Promise<void>(resolve => { timer = setTimeout(resolve, WATCHER_RUN_MS); })]);
    clearTimeout(timer);
  }

  // Deletes the reports `seqs` number, with their entries and each grant row no report names
  // any more: the one place a report is deleted. A report it is handed has no image row left.
  #deleteReports(seqs: number[]): void {
    if (seqs.length === 0) return;
    let sql = this.ctx.storage.sql;
    let list = JSON.stringify(seqs);
    let within = "IN (SELECT value FROM json_each(?))";
    this.ctx.storage.transactionSync(() => {
      let grants = sql.exec<{ grant_id: string }>(
        `SELECT DISTINCT grant_id FROM reports WHERE seq ${within} AND grant_id IS NOT NULL`,
        list).toArray();
      sql.exec(`DELETE FROM entries WHERE report_seq ${within}`, list);
      sql.exec(`DELETE FROM reports WHERE seq ${within}`, list);
      this.#deleteUnnamedGrants(grants.map(({ grant_id }) => grant_id));
    });
  }

  // --- Rows ---

  #report(where: string, ...params: string[]): ReportRow | undefined {
    return this.ctx.storage.sql.exec<ReportRow>(
        `${REPORT_SELECT} WHERE ${where}`, ...params).toArray()[0];
  }

  // The report `reportId` when `reporterId` filed it; `notFound` otherwise, for a report of
  // another reporter exactly as for an id that names none.
  #ownReport(reporterId: string, reportId: string): ReportRow {
    let row = this.#report("r.id = ? AND r.reporter_id = ?", reportId, auditOwnerId(reporterId));
    if (row === undefined) throw notFound();
    return row;
  }

  // What the admins' writes and their read of an image need of a report; `notFound` for an id
  // that names none.
  #reportSeq(reportId: string): Pick<ReportRow, "seq" | "id" | "status" | "assignee_id"> {
    let [row] = this.ctx.storage.sql.exec<Pick<ReportRow, "seq" | "id" | "status" | "assignee_id">>(
        "SELECT seq, id, status, assignee_id FROM reports WHERE id = ?", reportId).toArray();
    if (row === undefined) throw notFound();
    return row;
  }

  // One page of the reports matching `where` that were filed before the report numbered
  // `before`, newest first, with the page's last report when more follow it.
  #page(where: string[], params: string[], before: number | undefined, limit: number)
      : { rows: ReportRow[]; last?: ReportRow } {
    let values: (string | number)[] = [...params];
    if (before !== undefined) {
      where = [...where, "r.seq < ?"];
      values.push(before);
    }
    let filter = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    let rows = this.ctx.storage.sql.exec<ReportRow>(
        `${REPORT_SELECT} ${filter} ORDER BY r.seq DESC LIMIT ?`, ...values, limit + 1).toArray();
    return rows.length > limit ? { rows: rows.slice(0, limit), last: rows[limit - 1] } : { rows };
  }

  // A report's thread as `reader` reads it, oldest entry first: for the reporter the public
  // entries alone, so that no admins-only row is read for them.
  #entries(reportSeq: number, reader: "reporter" | "admins"): FeedbackReportEntry[] {
    let visible = reader === "reporter" ? "AND visibility = 'public'" : "";
    return this.ctx.storage.sql.exec<EntryRow>(
      `SELECT n, id, at, author_id, author_name, visibility, via, agent, text, status, assignment
       FROM entries WHERE report_seq = ? ${visible} ORDER BY n`, reportSeq).toArray()
        .map(row => entryOf(row, reader));
  }

  // How many entries of one bounded kind a report's thread holds: those made through the admin
  // connection with `agent`, and people's otherwise.
  #threadCount(reportSeq: number, kind: keyof typeof THREAD_KINDS, agent = false): number {
    return this.ctx.storage.sql.exec<{ count: number }>(
      `SELECT COUNT(*) AS count FROM entries WHERE report_seq = ? AND ${THREAD_KINDS[kind]}
         AND via IS ${agent ? "" : "NOT "}'gatekeeper'`,
      reportSeq).one().count;
  }

  // Adds an entry to a report's thread, in one step with what it changes of the report: when its
  // thread last grew; its status, when the entry sets one; its assignee, when the entry changes
  // it; and, for a public entry an admin wrote (a `via` and a text), `last_admin_public`, which
  // makes the report unseen. A bare change of status has no text, so it does not. `caller` is
  // how an admin's write came, or null for the reporter's own entry. Returns the entry's row.
  #addEntry(reportSeq: number, author: NamedUser, visibility: FeedbackReportEntry["visibility"],
      caller: ReportCaller | null, text: string, status?: FeedbackReportStatus,
      assignment?: FeedbackReportAssignment): EntryRow {
    let sql = this.ctx.storage.sql;
    let via = caller?.via ?? null;
    let row: EntryRow = {
      n: 0, id: crypto.randomUUID(), at: Date.now(), author_id: author.id,
      author_name: author.name, visibility, via,
      agent: caller?.agent ? JSON.stringify(caller.agent) : null, text, status: status ?? null,
      assignment: assignment ?? null,
    };
    this.ctx.storage.transactionSync(() => {
      row.n = sql.exec<{ n: number }>(
        "SELECT COALESCE(MAX(n), 0) + 1 AS n FROM entries WHERE report_seq = ?",
        reportSeq).one().n;
      sql.exec(
        `INSERT INTO entries (report_seq, n, id, at, author_id, author_name, visibility, via,
           agent, text, status, assignment)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        reportSeq, row.n, row.id, row.at, row.author_id, row.author_name, row.visibility,
        row.via, row.agent, row.text, row.status, row.assignment);
      let answers = via !== null && visibility === "public" && text !== "";
      sql.exec(
        `UPDATE reports SET updated_at = ?, status = COALESCE(?, status),
           last_admin_public = CASE WHEN ? THEN ? ELSE last_admin_public END
         WHERE seq = ?`,
        row.at, row.status, answers ? 1 : 0, row.n, reportSeq);
      if (assignment !== undefined) {
        // The entry is the change of assignee: its author holds the report from now, or nobody.
        let held = assignment === "released" ? null : JSON.stringify({
          name: author.name, at: row.at, via, ...caller?.agent && { agent: caller.agent },
        });
        sql.exec("UPDATE reports SET assignee_id = ?, assignee = ? WHERE seq = ?",
            held === null ? null : author.id, held, reportSeq);
      }
    });
    return row;
  }
}
