import { RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { displayText } from "@gadgets/configurator-ui/options";
import { BigQueryApi, BigQueryApiError } from "./bigquery-api";
import type { BigQueryDataset, BigQueryProject, BigQueryTable } from "./bigquery-types";
import { GoogleCalendarApi, hasCalendarReadRole, hasCalendarWriteRole } from "./calendar-api";
import type { GoogleCalendarInfo } from "./calendar-types";
import { GoogleTasksApi, TasksApiError, validateTaskListId } from "./tasks-api";
import { ChatApi, ChatApiError, chatSpaceIdFromReference, isChatNoAccessError, validateChatSpaceId } from "./chat-api";
import type { ChatSpaceInfo } from "./chat-types";
import { getGoogleAccountProfile, getGoogleVerifiedEmail, GmailApi, GoogleAccessToken } from "./google-api";
import { CloudIdentityApi, CloudIdentityApiError, type CloudIdentityGroup } from "./cloud-identity-api";
import {
  GMAIL_GROUP_ADMISSION_HEADERS, gmailGroupCandidates, groupStanding, type GmailGroupIdentity,
} from "./gmail-group-admission";
import { AccessTokenProvider, AccessTokenRequest, isTransportError } from "./auth-retry";
import { sanitizeTokenRefreshError } from "./tasks";
import {
  DriveApi, DriveApiDisabledError, FOLDER_MIME_TYPE, SHORTCUT_MIME_TYPE, isFileInvisible,
  isListableFolderFile, isListableFolderNode, MY_DRIVE_ROOT, type DriveFile, type DriveFileList,
  type DriveScopeNode,
} from "./drive-api";
import type {
  BigQueryConfiguratorRpc, BigQueryNode, BigQueryNodeKind, BigQueryNodePage,
} from "./configurator/bigquery-configurator-types";
import type { CalendarConfiguratorRpc } from "./configurator/calendar-configurator-types";
import type { GmailConfiguratorRpc } from "./configurator/gmail-configurator-types";
import type { TasksConfiguratorRpc } from "./configurator/tasks-configurator-types";
import type {
  GoogleGroupConfiguratorAlias, GoogleGroupConfiguratorGroupCheck, GoogleGroupConfiguratorRpc,
} from "./configurator/google-group-configurator-types";
import type { ConfiguratorOption } from "./configurator/configurator-option";
import {
  editorKind, OFFICE_KINDS, OfficeConversion, type OfficeConversionResult, type OfficeFileInspection,
  type OfficeKind,
} from "./office-conversion";
import type {
  ChatAccountConfiguratorRpc,
} from "./configurator/chat-account-configurator-types";
import type { ChatSpaceConfiguratorRpc } from "./configurator/chat-space-configurator-types";
import type { ChatAppSpaceConfiguratorRpc, ChatSpaceMembersResult } from "./configurator/chat-app-space-configurator-types";
import type { ChatThreadConfiguratorRpc } from "./configurator/chat-thread-configurator-types";
import type {
  DriveConfiguratorRpc, DriveNode, DriveNodeAncestor, DriveNodePage, DriveWriteAccess,
} from "./configurator/drive-configurator-types";
import type { CreationLocationConfiguratorRpc, CreationPurpose } from "./configurator/creation-location-configurator-types";
import {
  BIGQUERY_HOST, CREATED_FILES_GRANT, DRIVE_WRITES_GRANT, GMAIL_RESOURCE, GROUP_MAIL_GRANT, OFFICE_IMPORT_GRANT,
  parseResourceUrl, SHARED_DRIVES_GRANT, type ResourceTarget,
} from "./resources";
import { obsContext } from "./observability";
import { CHAT_ASKER_ID_RE, MAX_CHAT_BOT_ASKERS } from "./chat-names";
import { withDeadline } from "./chat-app";
import { raceAbort } from "./chat-hooks";

const logger = obsContext.createLogger({ component: "gatekeeper.google.configurators", vendorId: "google" });

/**
 * Mints an access token for a configurator, forwarding `AccessTokenRequest` to the `UserAccount`
 * so a client built on it can heal a 401 by asking for a fresh one.
 */
type ConfiguratorTokenGetter = (opts?: AccessTokenRequest) => Promise<GoogleAccessToken>;

const googleTokenGetters = new WeakMap<object, ConfiguratorTokenGetter>();
const grantChecks = new WeakMap<object, (grant: string) => Promise<boolean>>();
/** Whether the deployment a Drive picker was opened on offers read and write Drive connections. */
const writeOffers = new WeakMap<object, boolean>();
/** What a creation location picker was opened for (see GatekeeperUser.startCreationConfigurator()). */
const creationPurposes = new WeakMap<object, CreationPurpose>();
const calendarConfiguratorCaches = new WeakMap<object, Promise<ConfiguratorOption[]>>();
type TasksConfiguratorCache = { credentialsId: string; options: Promise<ConfiguratorOption[]> };
const tasksConfiguratorCaches = new WeakMap<object, TasksConfiguratorCache>();
type TasksSnapshotGetter = (opts?: AccessTokenRequest) => Promise<{
  token: GoogleAccessToken;
  credentialsId: string;
}>;
type TasksCredentialsIdGetter = () => Promise<string | undefined>;
const tasksSnapshotGetters = new WeakMap<object, {
  getSnapshot: TasksSnapshotGetter;
  getCredentialsId: TasksCredentialsIdGetter;
}>();
const TASKS_CONFIGURATOR_PAGE_SIZE = 1000;
const TASKS_CONFIGURATOR_MAX_PAGES = 20;
const groupConfiguratorCaches = new WeakMap<object, Promise<ConfiguratorOption[]>>();
const bigQueryConfiguratorCaches = new WeakMap<object, Map<string, Promise<unknown>>>();
const BIGQUERY_CONFIGURATOR_CACHE_MAX_ENTRIES = 200;
const BIGQUERY_CONFIGURATOR_LIST_OPTIONS = { maxPages: 5, maxResults: 1000 };
/** Nodes per picker page, within the hierarchy picker's limit of 200. */
const BIGQUERY_PICKER_PAGE_SIZE = 100;
/** How long the picker waits on a dry run, so a stalled one doesn't hold up browsing. */
const BIGQUERY_PROBE_TIMEOUT_MS = 10_000;
/** Must equal `ROOT_ID` in configurator/bigquery-configurator-ui.tsx. */
const BIGQUERY_ROOT_ID = "bigquery";

// What a picker throws can reach the frame's error reporting, so a failed refresh of the account's
// credentials reports Google's error code, never its prose.
async function googleToken(target: object, opts?: AccessTokenRequest): Promise<GoogleAccessToken> {
  let getToken = googleTokenGetters.get(target);
  if (!getToken) throw new Error("Google configurator is not initialized.");
  try {
    return await getToken(opts);
  } catch (error) {
    throw sanitizeTokenRefreshError(error);
  }
}

/** Whether the account `target` was opened for holds `grant`, asked afresh on every call. */
function holdsGrant(target: object, grant: string): Promise<boolean> {
  let holds = grantChecks.get(target);
  if (!holds) throw new Error("Google configurator is not initialized.");
  return holds(grant);
}

/** A provider that re-asks on every call, so `fetchWithAuthRetry` can refresh a rejected token. */
function googleTokenProvider(target: object): AccessTokenProvider {
  return async opts => (await googleToken(target, opts)).token;
}

async function withDriveApiEnabled<T>(
  message: string,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof DriveApiDisabledError) {
      throw new Error(message, { cause: error });
    }
    throw error;
  }
}

async function bigQueryApi(target: object): Promise<BigQueryApi> {
  return new BigQueryApi(googleTokenProvider(target));
}

async function calendarApi(target: object): Promise<GoogleCalendarApi> {
  return new GoogleCalendarApi(googleTokenProvider(target));
}

/**
 * Answers a BigQuery picker request once per frame: the picker asks again for a location it returns
 * to, and the same project list stands behind every lookup. A failed request is asked again. The
 * least recently used answer makes room when the cache is full.
 */
function cachedBigQuery<T>(target: object, key: string, load: () => Promise<T>): Promise<T> {
  let cache = bigQueryConfiguratorCaches.get(target);
  if (!cache) {
    cache = new Map();
    bigQueryConfiguratorCaches.set(target, cache);
  }
  let cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached as Promise<T>;
  }
  if (cache.size >= BIGQUERY_CONFIGURATOR_CACHE_MAX_ENTRIES) {
    let oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  let result = load();
  result.catch(() => {
    if (cache.get(key) === result) cache.delete(key);
  });
  cache.set(key, result);
  return result;
}

function optionMatches(parts: (string | undefined)[], query: string): boolean {
  let lowerQuery = query.trim().toLowerCase();
  if (!lowerQuery) return true;
  let corpus = parts.filter(Boolean).join(" ").toLowerCase();
  return lowerQuery.split(/\s+/).every(term => corpus.includes(term));
}

/** `text` as the configurator runtime shows it, folded to compare: no controls or invisible marks, single spaces, lowercase. */
function foldedText(text: string): string {
  return (displayText(text) ?? "").normalize("NFKC").replace(/\p{C}/gu, "").replace(/\p{Z}+/gu, " ").trim().toLowerCase();
}

/**
 * When two names would look the same in the picker. First the name as the configurator runtime
 * shows it, so any two the runtime shows identically match; then folded further, past what the
 * runtime strips, because a false match costs only an ID tail.
 */
function sameNameKey(title: string): string {
  return foldedText(title).replaceAll(" ", "");
}

/** Whether each title looks like another's among `titles` (see `sameNameKey`). */
function sameNamed(titles: string[]): boolean[] {
  let keys = titles.map(sameNameKey);
  let counts = new Map<string, number>();
  for (let key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return keys.map(key => counts.get(key)! > 1);
}

/** The tail of an ID, enough to tell apart entries whose names look alike. */
function idTail(id: string): string {
  return id.length > 8 ? `…${id.slice(-8)}` : id;
}

/**
 * Adds the tail of a Drive ID to each node whose name looks like another's in the same page, which
 * is enough to tell them apart. Duplicate names are ordinary, and a node's other columns can match
 * too, so without it the user cannot see which capability they are granting; a distinct name needs
 * no ID.
 */
function tellApartSameNamed(nodes: DriveNode[]): DriveNode[] {
  let collides = sameNamed(nodes.map(node => node.title));
  return nodes.map((node, index) => {
    if (!collides[index]) return node;
    let tail = idTail(parseDriveNodeId(node.id)?.fileId ?? node.id);
    return { ...node, detail: node.detail ? `${node.detail} · ${tail}` : tail };
  });
}

/** A person's email address, which the picker resolves to the direct message with them. */
const CHAT_EMAIL_RE = /^[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

function chatSpaceOption(space: ChatSpaceInfo, title = space.name): ConfiguratorOption {
  const kind = space.type === "directMessage" ? "Direct message"
    : space.type === "groupChat" ? "Group chat" : "Space";
  return {
    value: space.id.slice("spaces/".length),
    title: title ?? kind,
    subtitle: space.lastActiveAt ? `${kind} · Active ${space.lastActiveAt.toLocaleDateString()}` : kind,
  };
}

// RPC interface exposed by Gatekeeper to the resource selection/configuration iframe.
@validateRpc()
export class GmailConfiguratorUI extends RpcTarget implements GmailConfiguratorRpc {}

/** How much of a group's newest mail a check reads, to tell a group Google vouches for from one it doesn't. */
const GMAIL_GROUP_CHECK_MESSAGES = 5;

// RPC interface exposed by Gatekeeper to the resource selection/configuration iframe.
@validateRpc()
export class GoogleGroupConfiguratorUI extends RpcTarget implements GoogleGroupConfiguratorRpc {
  #holds: (grant: string) => Promise<boolean>;

  constructor(getToken: () => Promise<GoogleAccessToken>, holds: (grant: string) => Promise<boolean>) {
    super();
    googleTokenGetters.set(this, getToken);
    this.#holds = holds;
  }

  async canReadMail(): Promise<boolean> {
    // The Gmail Mailbox grant's scopes read mail too.
    return await this.#holds(GROUP_MAIL_GRANT) || await this.#holds(GMAIL_RESOURCE.urlPattern);
  }

  async listGroups(query: string): Promise<ConfiguratorOption[]> {
    let options = groupConfiguratorCaches.get(this);
    if (!options) {
      options = this.#listGroups();
      // Don't let a transient API error poison the cache permanently.
      options.catch(() => groupConfiguratorCaches.delete(this));
      groupConfiguratorCaches.set(this, options);
    }
    let resolved = await options;
    return resolved.filter(option => optionMatches([option.title, option.subtitle, option.value], query));
  }

  /** Every group to offer. What it throws is shown in the dialog, so each message is written for it. */
  async #listGroups(): Promise<ConfiguratorOption[]> {
    let groups;
    try {
      groups = await new CloudIdentityApi(googleTokenProvider(this)).listGroupsOf(await this.#email());
    } catch (error) {
      if (!(error instanceof CloudIdentityApiError)) throw error;
      // Google's own words when the API is off say where to turn it on.
      if (error.status === 403 && error.reason === "SERVICE_DISABLED") throw new Error(error.message, { cause: error });
      throw new Error(error.status === 403
        ? "Google won't let this account look up its groups."
        : "Couldn't load your groups from Google.", { cause: error });
    }
    return groups.map(group => group.displayName && group.displayName !== group.address
      ? { value: group.address, title: group.displayName, subtitle: group.address }
      : { value: group.address, title: group.address });
  }

  async checkGroup(
      address: string, outsideSenders: boolean): Promise<GoogleGroupConfiguratorGroupCheck | GoogleGroupConfiguratorAlias> {
    let identity = new CloudIdentityApi(googleTokenProvider(this));
    let group = await identity.lookupGroup(address);
    // A binding is to a group's main address, which is what it is pinned and matched by.
    if (group.address !== address) return { aliasOf: group.address };
    let [mail, membership] = await Promise.all([
      this.#checkGroupMail({ ...group, outsideSenders }), this.#membership(identity, group),
    ]);
    return { mail, membership };
  }

  async #checkGroupMail(group: GmailGroupIdentity): Promise<GoogleGroupConfiguratorGroupCheck["mail"]> {
    let gmail = new GmailApi("", googleTokenProvider(this));
    let { messages } = await gmail.listMessages(GMAIL_GROUP_CHECK_MESSAGES, gmailGroupCandidates(group));
    if (messages.length === 0) return "empty";
    let newest = await Promise.all(messages.map(message =>
      gmail.getMessageHeaders(message.id, GMAIL_GROUP_ADMISSION_HEADERS)));
    return newest.some(message => groupStanding(group, message) === "own") ? "ready" : "unverified";
  }

  /**
   * The account's own membership, looked up the way each member's account must to open a shared
   * gadget: `hidden` when the group's "Who can view members" setting refuses the lookup.
   */
  async #membership(
      identity: CloudIdentityApi, group: CloudIdentityGroup): Promise<GoogleGroupConfiguratorGroupCheck["membership"]> {
    try {
      let roles = await identity.directRoles(group.name, await this.#email());
      if (!roles) return "none";
      return roles.some(role => role === "MANAGER" || role === "OWNER") ? "manager" : "member";
    } catch (error) {
      if (error instanceof CloudIdentityApiError && error.status === 403) return "hidden";
      throw error;
    }
  }

  async #email(): Promise<string> {
    let email = await getGoogleVerifiedEmail((await googleToken(this)).token);
    if (!email) throw new Error("Google hasn't verified this account's email address.");
    return email.toLowerCase();
  }
}

// The most calendars the picker suggests for one search.
const MAX_CALENDAR_OPTIONS = 250;

// RPC interface exposed by Gatekeeper to the resource selection/configuration iframe.
@validateRpc()
export class CalendarConfiguratorUI extends RpcTarget implements CalendarConfiguratorRpc {
  constructor(getToken: () => Promise<GoogleAccessToken>) {
    super();
    googleTokenGetters.set(this, getToken);
  }

  async getPrimaryCalendarId(): Promise<string> {
    let api = await calendarApi(this);
    let calendarId = (await api.getCalendar("primary")).id;
    if (!calendarId || calendarId === "primary") {
      throw new Error("Google Calendar did not return a stable primary calendar ID.");
    }
    return calendarId;
  }

  async getCalendarAccess(calendarId: string): Promise<"none" | "read" | "write"> {
    let calendar = await (await calendarApi(this)).findCalendar(calendarId);
    if (!calendar || !hasCalendarReadRole(calendar)) return "none";
    return hasCalendarWriteRole(calendar) ? "write" : "read";
  }

  async listCalendars(query: string): Promise<ConfiguratorOption[]> {
    let options = calendarConfiguratorCaches.get(this);
    if (!options) {
      options = calendarApi(this)
        .then(api => api.listCalendars())
        .then(calendars => calendars.map(calendarOption));
      // Don't let a transient API error poison the cache permanently.
      options.catch(() => calendarConfiguratorCaches.delete(this));
      calendarConfiguratorCaches.set(this, options);
    }
    let resolved = await options;
    let calendarId = query.trim();
    // The calendar a complete ID names comes first, and the cap applies once matched, so a search
    // still finds a calendar ranked past it.
    let matches = resolved.filter(option => optionMatches([option.title, option.subtitle, option.value], query))
      .toSorted((a, b) => Number(b.value === calendarId) - Number(a.value === calendarId))
      .slice(0, MAX_CALENDAR_OPTIONS);
    // A complete calendar ID or email address typed in names a calendar to open even when it isn't
    // on the account's list, as a colleague's usually isn't. A failed lookup hides no list match.
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(calendarId) || resolved.some(option => option.value === calendarId)) {
      return matches;
    }
    let calendar = await (await calendarApi(this)).findCalendar(calendarId).catch(error => {
      if (matches.length > 0) return undefined;
      throw error;
    });
    // A miss is the picker's "No matches.", which its field's description explains, rather than an
    // error, which the frame would report.
    return calendar && hasCalendarReadRole(calendar) ? [calendarOption(calendar), ...matches] : matches;
  }
}

function calendarOption(calendar: GoogleCalendarInfo): ConfiguratorOption {
  return {
    value: calendar.id,
    title: calendar.summary,
    subtitle: calendar.primary ? "Primary calendar" : calendar.id,
    meta: calendar.accessRole,
  };
}

async function tasksApiForCurrentGeneration(
  picker: object,
): Promise<{ api: GoogleTasksApi; credentialsId: string; assertCurrent: () => Promise<void> }> {
  const access = tasksSnapshotGetters.get(picker)!;
  const initial = await access.getSnapshot();
  const credentialsId = initial.credentialsId;
  const api = new GoogleTasksApi(async opts => {
    if (!opts) {
      const currentId = await access.getCredentialsId();
      if (currentId !== credentialsId) {
        throw new Error("Google account credentials changed; reopen the picker to continue.");
      }
      return initial.token.token;
    }
    const refreshed = await access.getSnapshot(opts);
    if (refreshed.credentialsId !== credentialsId) {
      throw new Error("Google account credentials changed; reopen the picker to continue.");
    }
    return refreshed.token.token;
  });
  const assertCurrent = async () => {
    const currentId = await access.getCredentialsId();
    if (currentId !== credentialsId) {
      throw new Error("Google account credentials changed; reopen the picker to continue.");
    }
  };
  return { api, credentialsId, assertCurrent };
}

@validateRpc()
export class TasksConfiguratorUI extends RpcTarget implements TasksConfiguratorRpc {
  constructor(getSnapshot: TasksSnapshotGetter, getCredentialsId: TasksCredentialsIdGetter) {
    super();
    tasksSnapshotGetters.set(this, { getSnapshot, getCredentialsId });
  }

  async getDefaultTaskListId(): Promise<string> {
    const { api, assertCurrent } = await tasksApiForCurrentGeneration(this);
    const list = await api.getDefaultTaskList();
    await assertCurrent();
    return list.info.id;
  }

  async hasTaskList(listId: string): Promise<boolean> {
    if (listId === "@default") return false;
    let safeId: string;
    try {
      safeId = validateTaskListId(listId);
    } catch {
      return false;
    }
    const { api, assertCurrent } = await tasksApiForCurrentGeneration(this);
    try {
      await api.getTaskList(safeId);
      await assertCurrent();
      return true;
    } catch (error) {
      if (error instanceof TasksApiError && error.isNotFound) {
        await assertCurrent();
        return false;
      }
      throw error;
    }
  }

  async listTaskLists(query: string): Promise<ConfiguratorOption[]> {
    const { api, credentialsId, assertCurrent } = await tasksApiForCurrentGeneration(this);
    let entry = tasksConfiguratorCaches.get(this);
    if (!entry || entry.credentialsId !== credentialsId) {
      const options = (async () => {
        const defaultIdPromise = api.getDefaultTaskList().then(list => list.info.id, () => undefined);
        const lists = [];
        const seenTokens = new Set<string>();
        let pageToken: string | undefined;
        for (let page = 0; page < TASKS_CONFIGURATOR_MAX_PAGES; page++) {
          const batch = await api.listTaskLists({
            maxResults: TASKS_CONFIGURATOR_PAGE_SIZE,
            pageToken,
          });
          lists.push(...batch.items);
          if (!batch.nextPageToken || seenTokens.has(batch.nextPageToken)) break;
          seenTokens.add(batch.nextPageToken);
          pageToken = batch.nextPageToken;
        }
        const defaultId = await defaultIdPromise;
        await assertCurrent();
        // Google allows two lists one name, so a list whose name looks like another's shows its
        // ID's tail, as Drive's nodes do (see `tellApartSameNamed`), or its whole ID where two
        // such tails match too.
        const collides = sameNamed(lists.map(list => list.info.title));
        const tails = lists.map((list, index) => collides[index] ? idTail(list.info.id) : undefined);
        const tailCounts = new Map<string, number>();
        for (const tail of tails) if (tail) tailCounts.set(tail, (tailCounts.get(tail) ?? 0) + 1);
        return lists.map((list, index) => {
          const tail = tails[index];
          const subtitle = [
            list.info.id === defaultId ? "Default list" : undefined,
            tail && tailCounts.get(tail)! > 1 ? list.info.id : tail,
          ].filter(Boolean).join(" · ");
          return { value: list.info.id, title: list.info.title, ...(subtitle ? { subtitle } : {}) };
        });
      })();
      // Don't let a transient API error or superseded credentials poison the cache.
      options.catch(() => {
        if (tasksConfiguratorCaches.get(this)?.options === options) {
          tasksConfiguratorCaches.delete(this);
        }
      });
      entry = { credentialsId, options };
      tasksConfiguratorCaches.set(this, entry);
    }
    const resolved = await entry.options;
    await assertCurrent();
    return resolved.filter(option => optionMatches([option.title, option.subtitle, option.value], query));
  }
}

type BigQueryNodeRef = { kind: BigQueryNodeKind; projectId: string; datasetId?: string; tableId?: string };

/** `<kind>:<project>[/<dataset>[/<table>]]`; must mirror `idOf` in configurator/bigquery-configurator-ui.tsx. */
function bigQueryNodeId({ kind, projectId, datasetId, tableId }: BigQueryNodeRef): string {
  return `${kind}:${[projectId, datasetId, tableId].filter(Boolean).join("/")}`;
}

function parseBigQueryNodeId(id: string): BigQueryNodeRef | undefined {
  let colon = id.indexOf(":");
  if (colon < 0) return undefined;
  let kind = id.slice(0, colon);
  let [projectId, datasetId, tableId, ...rest] = id.slice(colon + 1).split("/");
  if (!projectId || rest.length > 0) return undefined;
  if (kind === "project" && datasetId === undefined) return { kind, projectId };
  if (kind === "dataset" && datasetId && tableId === undefined) return { kind, projectId, datasetId };
  if (kind === "table" && datasetId && tableId) return { kind, projectId, datasetId, tableId };
  return undefined;
}

/**
 * `project.dataset.table`, `project.dataset` or a project ID, as BigQuery writes them, where a legacy
 * project ID carries a domain (`example.com:proj`). Dataset and table IDs are BigQuery identifiers.
 */
const BIGQUERY_REFERENCE_RE =
  /^((?:[a-z0-9][a-z0-9.-]*:)?[a-z0-9][a-z0-9-]*)(?:\.([A-Za-z0-9_]+)(?:\.([A-Za-z0-9_]+))?)?$/;

/** The shortest a Google Cloud project ID can be; a bare word shorter than this is only a search. */
const BIGQUERY_PROJECT_ID_MIN_LENGTH = 6;

const kindOf = (datasetId?: string, tableId?: string): BigQueryNodeKind =>
  tableId ? "table" : datasetId ? "dataset" : "project";

/**
 * What typing into the picker's search names, when it names a place rather than searches for one: a
 * connection's URL, a Cloud Console link (`?p=<project>&d=<dataset>&t=<table>`, or the console's
 * own `?project=` when it names nothing narrower), a node id or a reference. `explicit` is false for
 * a bare word, which is as likely a search as a project ID; `link` is true for a URL or node id,
 * which can name nothing else.
 */
function linkedBigQueryNodeRef(input: string): { ref: BigQueryNodeRef; explicit: boolean; link?: true } | undefined {
  let text = input.trim().replace(/^`(.*)`$/, "$1");
  if (!text) return undefined;
  // Only a known host is read as a link: a legacy project ID (`example.com:proj`) parses as a URL too.
  let url = URL.canParse(text) ? new URL(text) : undefined;
  if (url?.hostname === BIGQUERY_HOST) {
    try {
      let target = parseResourceUrl(text);
      if (target.kind !== "bigquery") return undefined;
      let { projectId, datasetId, tableId } = target;
      return { ref: { kind: kindOf(datasetId, tableId), projectId, datasetId, tableId }, explicit: true, link: true };
    } catch {
      return undefined;
    }
  }
  if (url?.hostname === "console.cloud.google.com" && url.pathname.startsWith("/bigquery")) {
    let projectId = url.searchParams.get("p") ?? url.searchParams.get("project");
    let datasetId = url.searchParams.get("d") ?? undefined;
    let tableId = datasetId ? url.searchParams.get("t") ?? undefined : undefined;
    return projectId ? { ref: { kind: kindOf(datasetId, tableId), projectId, datasetId, tableId }, explicit: true, link: true } : undefined;
  }
  let node = parseBigQueryNodeId(text);
  if (node) return { ref: node, explicit: true, link: true };
  let match = BIGQUERY_REFERENCE_RE.exec(text);
  if (!match) return undefined;
  let [, projectId, datasetId, tableId] = match;
  if (datasetId === undefined && projectId.length < BIGQUERY_PROJECT_ID_MIN_LENGTH) return undefined;
  return { ref: { kind: kindOf(datasetId, tableId), projectId, datasetId, tableId }, explicit: datasetId !== undefined };
}

/** BigQuery's answers for what this account cannot see: denied (which also hides existence), unknown, or not a project. */
function isBigQueryNotVisible(error: unknown): boolean {
  return error instanceof BigQueryApiError &&
    (error.status === 404 || error.status === 400 || (error.status === 403 && error.reason === "accessDenied"));
}

const BIGQUERY_TABLE_KINDS: Record<string, string> = {
  VIEW: "View", MATERIALIZED_VIEW: "Materialized view", EXTERNAL: "External table", SNAPSHOT: "Snapshot",
};
const BIGQUERY_VIEW_TYPES = new Set(["VIEW", "MATERIALIZED_VIEW"]);

const bigQueryProjectCrumb = (projectId: string) =>
  ({ id: bigQueryNodeId({ kind: "project", projectId }), kind: "project" as const, title: projectId });
const bigQueryDatasetCrumb = (projectId: string, datasetId: string) =>
  ({ id: bigQueryNodeId({ kind: "dataset", projectId, datasetId }), kind: "dataset" as const, title: datasetId });

function bigQueryProjectNode(project: BigQueryProject, runsQueries: boolean): BigQueryNode {
  return {
    id: bigQueryNodeId({ kind: "project", projectId: project.projectId }), kind: "project",
    title: project.projectId, subtitle: project.friendlyName, runsQueries,
  };
}

function bigQueryDatasetNode(dataset: BigQueryDataset, runsQueries: boolean): BigQueryNode {
  return {
    id: bigQueryNodeId({ kind: "dataset", projectId: dataset.projectId, datasetId: dataset.datasetId }), kind: "dataset",
    title: dataset.datasetId, subtitle: dataset.friendlyName ?? dataset.description, runsQueries,
    path: [bigQueryProjectCrumb(dataset.projectId)],
  };
}

function bigQueryTableNode(table: BigQueryTable, runsQueries: boolean): BigQueryNode {
  return {
    id: bigQueryNodeId({ kind: "table", projectId: table.projectId, datasetId: table.datasetId, tableId: table.tableId }),
    kind: "table", title: table.tableId, subtitle: table.friendlyName ?? BIGQUERY_TABLE_KINDS[table.type], runsQueries,
    view: BIGQUERY_VIEW_TYPES.has(table.type) || undefined,
    path: [bigQueryProjectCrumb(table.projectId), bigQueryDatasetCrumb(table.projectId, table.datasetId)],
  };
}

const byTitle = (a: { title: string }, b: { title: string }) => a.title.localeCompare(b.title);

// RPC interface exposed by Gatekeeper to the resource selection/configuration iframe.
@validateRpc()
export class BigQueryConfiguratorUI extends RpcTarget implements BigQueryConfiguratorRpc {
  constructor(getToken: () => Promise<GoogleAccessToken>) {
    super();
    googleTokenGetters.set(this, getToken);
  }

  /** The projects BigQuery lists for this account, by id: those it holds a role in. */
  #heldProjects(): Promise<Map<string, BigQueryProject>> {
    return cachedBigQuery(this, "projects", async () => {
      let api = await bigQueryApi(this);
      let projects = await api.listProjects(BIGQUERY_CONFIGURATOR_LIST_OPTIONS);
      return new Map(projects.map(project => [project.projectId, project]));
    });
  }

  /**
   * Whether this account may run query jobs in `projectId`, which BigQuery requires of every query.
   * A project BigQuery lists is taken to allow them. The list can omit a project that does, so any
   * other is asked with a dry-run job, which is free, and the answer kept in the picker's cache. A
   * dry run that fails for any reason, or has no answer within BIGQUERY_PROBE_TIMEOUT_MS, answers
   * no, as before the check, rather than failing or holding up the lookup. The deadline's signal
   * covers the whole dry run: the wait for a token, the request and the reading of its answer.
   */
  async #runsQueries(projectId: string): Promise<boolean> {
    if ((await this.#heldProjects()).has(projectId)) return true;
    return cachedBigQuery(this, `runsQueries:${projectId}`, async () => {
      let deadline = AbortSignal.timeout(BIGQUERY_PROBE_TIMEOUT_MS);
      return (await bigQueryApi(this)).dryRun(projectId, "SELECT 1", { signal: deadline })
        .then(() => true, () => false);
    });
  }

  async listProjects(query: string): Promise<ConfiguratorOption[]> {
    let projects = [...(await this.#heldProjects()).values()];
    return projects
      .filter(project => optionMatches([project.projectId, project.friendlyName, project.numericId], query))
      .toSorted((a, b) => a.projectId.localeCompare(b.projectId))
      .slice(0, 100)
      .map(project => ({ value: project.projectId, title: project.projectId, subtitle: project.friendlyName }));
  }

  async listNodes(parentId: string, query: string, cursor: string | null): Promise<BigQueryNodePage> {
    let linked = linkedBigQueryNodeRef(query);
    if (linked?.explicit) {
      let node = await this.#node(linked.ref);
      if (node) return { nodes: [node] };
      if (linked.link) return { nodes: [], notice: "This account can't see what that names, or it doesn't exist." };
      // A dotted term that names nothing (`q3.report`) is searched for like any other.
    }
    let nodes = await this.#children(parentId);
    let matching = nodes.filter(node => optionMatches([node.title, node.subtitle], query));
    // A project the account holds no role in is never listed, but BigQuery still answers for it
    // when a dataset in it was shared with the account, so a project ID no listed project has is
    // looked up, even where listed names contain it.
    if (linked && !linked.explicit && parentId === BIGQUERY_ROOT_ID && !matching.some(node => node.title === linked.ref.projectId)) {
      let node = await this.#node(linked.ref);
      if (node) matching = [node, ...matching];
    }
    // The whole listing is in hand, so the cursor is an offset into it.
    let offset = cursor === null ? 0 : Number(cursor);
    if (!Number.isInteger(offset) || offset < 0) throw new Error("Unknown page.");
    let end = offset + BIGQUERY_PICKER_PAGE_SIZE;
    return { nodes: matching.slice(offset, end), ...(end < matching.length ? { nextCursor: String(end) } : {}) };
  }

  async getNode(id: string): Promise<BigQueryNode | null> {
    let ref = parseBigQueryNodeId(id);
    return ref ? this.#node(ref) : null;
  }

  #children(parentId: string): Promise<BigQueryNode[]> {
    return cachedBigQuery(this, `children:${parentId}`, async () => {
      if (parentId === BIGQUERY_ROOT_ID) {
        return [...(await this.#heldProjects()).values()].map(project => bigQueryProjectNode(project, true)).toSorted(byTitle);
      }
      let ref = parseBigQueryNodeId(parentId);
      if (!ref || ref.kind === "table") throw new Error("Unknown BigQuery location.");
      let api = await bigQueryApi(this);
      let runsQueries = await this.#runsQueries(ref.projectId);
      if (ref.kind === "project") {
        let datasets = await api.listDatasets(ref.projectId, BIGQUERY_CONFIGURATOR_LIST_OPTIONS);
        return datasets.map(dataset => bigQueryDatasetNode(dataset, runsQueries)).toSorted(byTitle);
      }
      let tables = await api.listTables(ref.projectId, ref.datasetId!, BIGQUERY_CONFIGURATOR_LIST_OPTIONS);
      return tables.map(table => bigQueryTableNode(table, runsQueries)).toSorted(byTitle);
    });
  }

  /** The node `ref` names, asked of BigQuery, or null when this account cannot see it. */
  #node(ref: BigQueryNodeRef): Promise<BigQueryNode | null> {
    return cachedBigQuery(this, `node:${bigQueryNodeId(ref)}`, async () => {
      // Asked outside the catch below, which takes a refusal for a node this account can't see: a
      // failed project list is not one, and must fail the lookup so that it is asked again.
      let held = await this.#heldProjects();
      let api = await bigQueryApi(this);
      try {
        if (ref.kind === "project") {
          let project = held.get(ref.projectId);
          // Listing a project's datasets needs no role in it: one that was shared a dataset sees that
          // dataset, and a project the account cannot see at all refuses.
          if (!project) await api.listDatasets(ref.projectId, { maxPages: 1, maxResults: 1 });
          return bigQueryProjectNode(project ?? { projectId: ref.projectId }, await this.#runsQueries(ref.projectId));
        }
        if (ref.kind === "dataset") {
          let dataset = await api.getDataset(ref.projectId, ref.datasetId!);
          return bigQueryDatasetNode(dataset, await this.#runsQueries(ref.projectId));
        }
        let { table } = await api.getTable(ref.projectId, ref.datasetId!, ref.tableId!);
        return bigQueryTableNode(table, await this.#runsQueries(ref.projectId));
      } catch (error) {
        if (isBigQueryNotVisible(error)) return null;
        throw error;
      }
    });
  }
}

// RPC interface exposed by Gatekeeper to the resource selection/configuration iframe.
@validateRpc()
export class ChatAccountConfiguratorUI extends RpcTarget implements ChatAccountConfiguratorRpc {}

// RPC interface exposed by Gatekeeper to the resource selection/configuration iframe.
@validateRpc()
export class ChatThreadConfiguratorUI extends RpcTarget implements ChatThreadConfiguratorRpc {}

// RPC interface exposed by Gatekeeper to the resource selection/configuration iframe.
@validateRpc()
export class ChatSpaceConfiguratorUI extends RpcTarget implements ChatSpaceConfiguratorRpc {
  constructor(getToken: () => Promise<GoogleAccessToken>) {
    super();
    googleTokenGetters.set(this, getToken);
  }

  /** See {@link listChatSpaceOptions}. */
  async listChatSpaces(query: string): Promise<ConfiguratorOption[]> {
    return listChatSpaceOptions(new ChatApi(googleTokenProvider(this)), query);
  }
}

/**
 * Named conversations the account behind `api` has joined, matched by name, or (unless
 * `includeDirectMessages` is false, when no direct message is offered) the direct message with a
 * person given by email.
 *
 * Chat's own space search only matches named spaces, so scan a bounded five provider pages
 * instead, stopping once the picker has its 100 visible options. DMs and most group chats have
 * no name of their own, and naming them costs a membership read each, so they are reached only
 * by email or by pasting a link.
 */
export async function listChatSpaceOptions(
  api: ChatApi, query: string, { includeDirectMessages = true } = {},
): Promise<ConfiguratorOption[]> {
  const options: ConfiguratorOption[] = [];
  const email = query.trim();
  if (includeDirectMessages && CHAT_EMAIL_RE.test(email)) {
    const dm = await api.findDirectMessage(email);
    return dm ? [chatSpaceOption(dm, email)] : [];
  }
  // Exact references bypass the bounded discovery scan, including conversations on later pages.
  const exact = chatSpaceIdFromReference(query);
  if (exact !== undefined) {
    try {
      const space = await api.getSpace(`spaces/${exact}`);
      return includeDirectMessages || space.type !== "directMessage" ? [chatSpaceOption(space)] : [];
    } catch (error) {
      if (isChatNoAccessError(error)) return [];
      throw error;
    }
  }
  let pageToken: string | undefined;
  for (let pageNumber = 0; pageNumber < 5 && options.length < 100; pageNumber++) {
    const page = await api.listSpaces({ pageSize: query.trim() ? 200 : 100, ...(pageToken ? { pageToken } : {}) });
    options.push(...page.items
      .filter(space => space.name && optionMatches([space.name], query) &&
        (includeDirectMessages || space.type !== "directMessage"))
      .map(space => chatSpaceOption(space)));
    pageToken = page.nextPageToken;
    if (!pageToken) break;
  }
  return options.slice(0, 100);
}

/**
 * Membership pages, of MEMBER_PICKER_PAGE_SIZE joined people each, read for the allowed-people
 * picker within MEMBER_PICKER_DEADLINE_MS: up to 8,000 people.
 */
const MEMBER_PICKER_PAGES = 8;
const MEMBER_PICKER_PAGE_SIZE = 1000;
const MEMBER_PICKER_DEADLINE_MS = 4_000;
/**
 * How long a room's whole member list serves searches before one reads it again, so that a list
 * a space manager has since hidden, or changed, is not served for the rest of the dialog.
 */
const ROSTER_TTL_MS = 60_000;
/** As ROSTER_TTL_MS, for a list Google refused, cut short, or rate-limited outright: the least wait (see rosterCooldownMs()). */
const ROSTER_RETRY_COOLDOWN_MS = 15_000;
/** The most rooms' member lists one picker keeps, the least recently searched making room. */
const MAX_CACHED_ROSTERS = 4;
/** Bounds the lookups that pre-fill the picker, which Edit's first render waits for. */
const PREFILL_DEADLINE_MS = 3_000;
/** Bounds, within PREFILL_DEADLINE_MS, the look for a room, so that a slow one leaves time to find the app's DM. */
const ROOM_PROBE_DEADLINE_MS = PREFILL_DEADLINE_MS / 2;
/** The most people Chat leaves unnamed whose profiles are read, in one request, within PEOPLE_ENRICH_DEADLINE_MS. */
const PEOPLE_ENRICH_CAP = 200;
const PEOPLE_ENRICH_DEADLINE_MS = 1_000;
/** The most people one search of the allowed-people picker offers. */
const MAX_SEARCH_MEMBER_OPTIONS = 50;

/** What the picker knows of one person in a room, from Chat and, where it named them not, their profile. */
type RoomPerson = { name?: string; email?: string };
type ProfileDetails = Map<string, RoomPerson>;
/**
 * A room's members as read: what to answer where there are none to offer, or each joined person
 * besides the person themself by `users/{id}`, whether others may be missing, in pages left unread or
 * a Google Group, the options they make, and how long they are kept before a search reads them again,
 * sooner where time or quota cut the reading short.
 */
type RoomRoster =
  | { unavailable: ChatSpaceMembersResult }
  | { unavailable?: undefined; people: Map<string, RoomPerson>; incomplete: boolean; members: ConfiguratorOption[]; keptMs: number };

/**
 * How long to leave a member list that `error`, if any, ended the reading of: as long as Google
 * asks, but no longer than a whole list is kept, as Chat's quotas are by the minute.
 */
function rosterCooldownMs(error?: unknown): number {
  const asked = error instanceof ChatApiError ? error.retryAfterMs ?? 0 : 0;
  return Math.min(Math.max(ROSTER_RETRY_COOLDOWN_MS, asked), ROSTER_TTL_MS);
}

/** `members` of `roster`, told where some people may be missing, or unnamed so a search by name misses them. */
function membersResult(roster: RoomRoster & { unavailable?: undefined }, members: ConfiguratorOption[]): ChatSpaceMembersResult {
  const truncated = roster.incomplete || [...roster.people.values()].some(person => !person.name);
  return truncated ? { members, rosterTruncated: true } : { members };
}

/**
 * The picker's options for `people`, by name, else email, else id, as a chosen one shows its title
 * alone. Two alike are told apart by their emails, else their ids.
 */
function formatRoomMembers(people: ReadonlyMap<string, RoomPerson>): ConfiguratorOption[] {
  const options = [...people].map(([user, person]) => {
    const bareId = user.slice("users/".length);
    // An email that is the title tells nobody apart.
    return { value: bareId, title: person.name ?? person.email ?? bareId, email: person.name && person.email };
  });
  const collides = sameNamed(options.map(option => option.title));
  return options.map(({ email, ...option }, index) => ({
    ...option,
    ...(email ? { subtitle: email } : collides[index] ? { subtitle: option.value } : {}),
  })).toSorted((a, b) => a.title.localeCompare(b.title));
}

/** A name as the configurator runtime shows it, or undefined where it has nothing to see, as one of invisible marks alone. */
function shownName(name: string | undefined): string | undefined {
  const text = displayText(name)?.trim();
  return text && foldedText(text.replace(/\p{Default_Ignorable_Code_Point}/gu, "")) ? text : undefined;
}

/** `title` as MultiAutocomplete compares names, telling apart only people whose names match exactly but for spacing. */
const spelled = (title: string) => title.trim().replace(/\s+/g, " ");

/** `person` with what `profile` adds, keeping what Chat already said. */
const withProfile = (person: RoomPerson, profile: RoomPerson): RoomPerson =>
  ({ name: person.name ?? profile.name, email: person.email ?? profile.email });

/**
 * The People profiles of `users` (`users/{id}`, at most 200), or undefined where they can't be
 * read: names and emails only make the picker easier to read.
 */
async function memberProfiles(api: ChatApi, users: readonly string[], options: { retries?: number } = {},
): Promise<ProfileDetails | undefined> {
  try {
    const profiles = await api.profileDetails(users, options);
    for (const profile of profiles.values()) profile.name = shownName(profile.name);
    return profiles;
  } catch (error) {
    logger.warn("failed to read the profiles of a Google Chat conversation's members",
      { event: "chat.app.members.profiles.failed", error });
    return undefined;
  }
}

/**
 * How closely an option's folded name, email and id `fields` match the folded search `term`: 0
 * where one is the term, 1 where one starts with it or each of its words starts one of those or a
 * word of the name, else 2.
 */
function matchTier(fields: readonly string[], term: string): number {
  if (fields.includes(term)) return 0;
  const titleWords = fields[0].split(" ");
  const starts = (token: string) => fields.some(field => field.startsWith(token)) || titleWords.some(word => word.startsWith(token));
  return fields.some(field => field.startsWith(term)) || term.split(" ").every(starts) ? 1 : 2;
}

/** A picked conversation as the Chat bot picker names it, or a bare Chat space id. */
const SPACE_CHOICE_RE = /^(?:(dm|room):)?([A-Za-z0-9_-]{1,128})$/;

/**
 * The options `rooms` finds, else those of `findDm`, asked only then. A failure of `rooms` is thrown
 * unless `findDm` finds any, so that a broken lookup hides nothing the other found.
 */
async function roomsElseDm(rooms: Promise<ConfiguratorOption[]>, findDm: () => Promise<ConfiguratorOption[]>,
): Promise<ConfiguratorOption[]> {
  let options: ConfiguratorOption[];
  try {
    options = await rooms;
  } catch (error) {
    const dm = await findDm();
    if (dm.length === 0) throw error;
    logger.warn("one of two Google Chat conversation lookups failed",
      { event: "chat.app.spaces.lookup.partial_failed", error });
    return dm;
  }
  return options.length > 0 ? options : findDm();
}

// RPC interface exposed by Gatekeeper to the resource selection/configuration iframe.
@validateRpc()
export class ChatAppSpaceConfiguratorUI extends RpcTarget implements ChatAppSpaceConfiguratorRpc {
  #appTokens: (signal: AbortSignal) => AccessTokenProvider;
  /** Each room's members, read once per frame and account until `expiresAt` (see #loadRoomMembers()). */
  #memberRosters = new Map<string, { loading: Promise<RoomRoster>; expiresAt: number }>();
  /** The person's bare Chat user ID, once found. */
  #ownerId?: string;
  #getCredentialsId?: () => Promise<string | undefined>;
  /** The credentials the caches above were filled with. */
  #credentialsId?: string;
  #listenAvailable: boolean;

  /**
   * `getToken` loads the person's token only while their account grants a Chat bot connection;
   * `appTokens` makes a provider of the app's, whose exchanges end once its signal aborts;
   * `getCredentialsId` finds none once that grant is lost or Google refuses the credentials;
   * `listenAvailable` says whether the deployment is pushed Chat events (see chatHooksConfigured()).
   */
  constructor(getToken: (opts?: AccessTokenRequest) => Promise<GoogleAccessToken>,
    appTokens: (signal: AbortSignal) => AccessTokenProvider, getCredentialsId?: () => Promise<string | undefined>,
    listenAvailable = false) {
    super();
    googleTokenGetters.set(this, getToken);
    this.#appTokens = appTokens;
    this.#getCredentialsId = getCredentialsId;
    this.#listenAvailable = listenAvailable;
  }

  /** Whether this deployment can offer Always listening. */
  async listenAvailable(): Promise<boolean> {
    return this.#listenAvailable;
  }

  /**
   * The account's credentials now, forgetting what was read with others: Allow access may reconnect
   * the account as someone else. Throws where they are lost or refused, though a token in hand may
   * still work; undefined only without a `getCredentialsId`. Asked until `signal` aborts, else for
   * PEOPLE_ENRICH_DEADLINE_MS.
   */
  async #currentCredentialsId(signal?: AbortSignal): Promise<string | undefined> {
    if (!this.#getCredentialsId) return undefined;
    if (!signal) return withDeadline(PEOPLE_ENRICH_DEADLINE_MS, deadline => this.#currentCredentialsId(deadline));
    // A token that loads late reaches here past its deadline, with nobody left to answer.
    signal.throwIfAborted();
    const current = await raceAbort(this.#getCredentialsId(), signal);
    if (this.#credentialsId !== undefined && this.#credentialsId !== current) {
      this.#ownerId = undefined;
      this.#memberRosters.clear();
    }
    this.#credentialsId = current;
    if (current === undefined) throw new Error("Google no longer accepts this account's connection. Reconnect it.");
    return current;
  }

  /** Throws if the account's credentials are no longer `expected`, so nothing read with them is used. */
  async #assertCredentialsCurrent(expected: string | undefined, signal?: AbortSignal): Promise<void> {
    if (await this.#currentCredentialsId(signal) !== expected) throw new Error("Google account changed; please retry.");
  }

  /**
   * The person's tokens while the account's credentials are `expected`, so that a request about what
   * was read with those is never sent as someone else. Checked once each token is in hand, as a
   * reconnect while it loads may make it another account's.
   */
  #tokensOf(expected: string | undefined, signal: AbortSignal): AccessTokenProvider {
    const tokens = googleTokenProvider(this);
    return async opts => {
      const token = await tokens(opts);
      await this.#assertCredentialsCurrent(expected, signal);
      return token;
    };
  }

  /**
   * Chat as the person, while the account's credentials are `expected`: checked before every attempt,
   * as a retry sends again the token in hand, and once answered. Aborting `signal` ends the asking.
   */
  #chatApiOf(expected: string | undefined, signal: AbortSignal): ChatApi {
    return new ChatApi(googleTokenProvider(this), signal, () => this.#assertCredentialsCurrent(expected, signal));
  }

  /**
   * The person's own conversations, as the conversation picker lists them, less their direct
   * messages with other people, where the app can't answer, each as `room:{id}`; or their direct
   * message with the app, as findAppDm() finds it, by `dm:{id}`, or by a link or `spaces/{id}` that
   * finds no room: a bare word names rooms, and the frame offers the DM for an empty search.
   * A `room:{id}`, as a pre-filled picker searches for its value, finds that conversation alone.
   * Neither is returned once their account, meanwhile, was reconnected. One conversation that may be
   * the DM, which Edit's first render waits for, is looked for within PREFILL_DEADLINE_MS in all.
   */
  async listChatSpaces(query: string): Promise<ConfiguratorOption[]> {
    const [, kind, id] = SPACE_CHOICE_RE.exec(query.trim()) ?? [];
    const dmId = kind === "dm" ? id : kind === undefined ? chatSpaceIdFromReference(query) : undefined;
    const listRooms = async (signal?: AbortSignal) => (await listChatSpaceOptions(new ChatApi(googleTokenProvider(this), signal),
      kind === "room" ? `spaces/${id}` : query, { includeDirectMessages: false }))
      .map(option => ({ ...option, value: `room:${option.value}` }));
    if (dmId === undefined) {
      const expected = await this.#currentCredentialsId();
      const options = await listRooms();
      await this.#assertCredentialsCurrent(expected);
      return options;
    }
    return withDeadline(PREFILL_DEADLINE_MS, async signal => {
      const expected = await this.#currentCredentialsId(signal);
      const findDm = async () => (await this.#findAppDm(expected, signal)).filter(option => option.value === `dm:${dmId}`);
      const options = kind === "dm" ? await findDm() : await roomsElseDm(
        withDeadline(ROOM_PROBE_DEADLINE_MS, probe => listRooms(AbortSignal.any([signal, probe]))), findDm);
      await this.#assertCredentialsCurrent(expected, signal);
      return options;
    });
  }

  /**
   * The person's direct message with the Chat app, as `dm:{id}`, which only the app can look up:
   * the frame tells it apart by that, since nobody else is there to allow to prompt a gadget.
   */
  async findAppDm(): Promise<ConfiguratorOption[]> {
    const expected = await this.#currentCredentialsId();
    const options = await withDeadline(PREFILL_DEADLINE_MS, signal => this.#findAppDm(expected, signal));
    // Not the direct message of whom the account was connected as before.
    await this.#assertCredentialsCurrent(expected);
    return options;
  }

  /**
   * As findAppDm(), rejected, asking nothing, where the account's credentials are not `expected`,
   * which the caller checks again once answered; aborting `signal` ends the asking.
   */
  async #findAppDm(expected: string | undefined, signal: AbortSignal): Promise<ConfiguratorOption[]> {
    // Asked with the person's token each time, rather than from #ownerId, so that the app looks
    // nothing up for them once Google has revoked their grant.
    const { sub } = await getGoogleAccountProfile(this.#tokensOf(expected, signal), { signal });
    const dm = await new ChatApi(this.#appTokens(signal), signal).findDirectMessage(`users/${sub}`);
    if (!dm) return [];
    const option = chatSpaceOption(dm);
    return [{ ...option, value: `dm:${option.value}`, title: "Direct message with Cloudflare OS" }];
  }

  /** The person's bare Chat user ID, within PREFILL_DEADLINE_MS. */
  connectedUserId(): Promise<string> {
    return withDeadline(PREFILL_DEADLINE_MS, signal => this.#ownerIdWithin(signal));
  }

  /**
   * The person's bare Chat user ID, asked once found; aborting `signal` ends the asking. Rejected
   * where the account reconnects as someone else meanwhile.
   */
  async #ownerIdWithin(signal: AbortSignal): Promise<string> {
    const expected = await this.#currentCredentialsId(signal);
    if (this.#ownerId !== undefined) return this.#ownerId;
    const { sub } = await getGoogleAccountProfile(googleTokenProvider(this), { signal });
    await this.#assertCredentialsCurrent(expected, signal);
    this.#ownerId = sub;
    return sub;
  }

  /**
   * Up to MAX_SEARCH_MEMBER_OPTIONS people besides this person who have joined the conversation
   * `spaceId` (no `spaces/`) and match `query`, as bare Chat user IDs, by name, to choose who else
   * may prompt a gadget (see #loadRoomMembers()): exact matches first, then prefixes, then the rest,
   * each by name. `rosterTruncated` where some may be missing, or unnamed so a search by name
   * misses them.
   */
  async searchChatSpaceMembers(spaceId: string, query: string): Promise<ChatSpaceMembersResult> {
    const roster = await this.#loadRoomMembers(spaceId);
    if (roster.unavailable) return roster.unavailable;
    // As people see names and emails, past invisible marks.
    const term = foldedText(query);
    const matches = roster.members.flatMap(option => {
      const fields = [foldedText(option.title), foldedText(option.subtitle ?? ""), option.value.toLowerCase()];
      return optionMatches(fields, term) ? [[fields, option] as const] : [];
    });
    const ranked = term
      ? matches.map(([fields, option]) => [matchTier(fields, term), option] as const).toSorted(([a], [b]) => a - b)
      : matches;
    return membersResult(roster, ranked.slice(0, MAX_SEARCH_MEMBER_OPTIONS).map(([, option]) => option));
  }

  /**
   * Those of the room's members `userIds` (bare Chat user IDs, at most MAX_CHAT_BOT_ASKERS) name, as
   * the picker shows them, reading the profiles of any Chat leaves unnamed once, within
   * PEOPLE_ENRICH_DEADLINE_MS, and keeping what those add for later searches. Then one namesake of
   * each, if the room has any: the picker tells apart only people it has seen, and so would show one
   * chosen alone by name only. Anyone else is left out, as is everyone, with `rosterUnavailable`,
   * where Google Chat refuses to list the members, or `externalUsersAllowed`: the frame may ask for
   * any ID, so nobody's profile is read unless Chat shows this account they are in the room.
   */
  async resolveChatSpaceMembers(spaceId: string, userIds: string[]): Promise<ChatSpaceMembersResult> {
    validateChatSpaceId(spaceId);
    const ids = [...new Set(userIds)].filter(id => CHAT_ASKER_ID_RE.test(id)).slice(0, MAX_CHAT_BOT_ASKERS);
    if (ids.length === 0) return { members: [] };
    const expected = await this.#currentCredentialsId();
    const roster = await this.#loadRoomMembers(spaceId);
    if (roster.unavailable) return roster.unavailable;
    const unnamed = ids.map(id => `users/${id}`).filter(user => {
      const person = roster.people.get(user);
      return person && !person.name;
    });
    const profiles = await withDeadline(PEOPLE_ENRICH_DEADLINE_MS, signal => memberProfiles(
      this.#chatApiOf(expected, signal), unnamed, { retries: 1 }));
    // Nothing another account read is kept, or shown.
    await this.#assertCredentialsCurrent(expected);
    // By id, as others may have changed the roster meanwhile.
    let changed = false;
    for (const [user, profile] of profiles ?? []) {
      const person = roster.people.get(user)!;
      const merged = withProfile(person, profile);
      if (merged.name === person.name && merged.email === person.email) continue;
      roster.people.set(user, merged);
      changed = true;
    }
    if (changed) roster.members = formatRoomMembers(roster.people);
    const listed = new Map(roster.members.map(option => [option.value, option]));
    const chosen = ids.flatMap(id => listed.get(id) ?? []);
    for (const { value } of chosen) listed.delete(value);
    // One whose name is spelled the same, if any; else one whose name only looks alike.
    const others = [...listed.values()];
    const sameSpelling = new Map(others.map(option => [spelled(option.title), option]));
    const alike = new Map(others.map(option => [sameNameKey(option.title), option]));
    const namesakes = new Set(chosen.flatMap(({ title }) => sameSpelling.get(spelled(title)) ?? alike.get(sameNameKey(title)) ?? []));
    return membersResult(roster, [...chosen, ...namesakes]);
  }

  /**
   * The people besides this person who have joined the conversation `spaceId`, from up to
   * MEMBER_PICKER_PAGES pages read within MEMBER_PICKER_DEADLINE_MS (`incomplete` where more
   * remained, or time, quota, the network or Google's errors ended the reading, or a Google Group
   * has joined, whose people Chat doesn't list), or `unavailable` where Google Chat refuses to list
   * them, or the app can't answer: in a direct message, or where people outside the organization are
   * allowed. Names come from Chat, else from the profiles of up to PEOPLE_ENRICH_CAP people it
   * leaves unnamed, or names like another's without an email. Read once per frame and account for
   * ROSTER_TTL_MS, or rosterCooldownMs() where it was refused, cut short or rate-limited; rejected
   * where the account reconnects as someone else, or Google refuses its credentials, meanwhile.
   */
  async #loadRoomMembers(spaceId: string): Promise<RoomRoster> {
    const id = validateChatSpaceId(spaceId);
    const expected = await this.#currentCredentialsId();
    const rosters = this.#memberRosters;
    const cached = rosters.get(id);
    // Taken out and put back last, as the most recently searched.
    rosters.delete(id);
    if (cached && Date.now() < cached.expiresAt) {
      rosters.set(id, cached);
      return cached.loading;
    }
    if (rosters.size >= MAX_CACHED_ROSTERS) rosters.delete(rosters.keys().next().value!);
    const entry = { loading: this.#readRoomMembers(`spaces/${id}`, expected), expiresAt: Infinity };
    rosters.set(id, entry);
    entry.loading.then(roster => {
      entry.expiresAt = Date.now() + (roster.unavailable ? rosterCooldownMs() : roster.keptMs);
    }, error => {
      // Backing off from a rate limit, as Google asks; any other failure the next search reads again.
      if (error instanceof ChatApiError && error.status === 429) entry.expiresAt = Date.now() + rosterCooldownMs(error);
      else if (rosters.get(id) === entry) rosters.delete(id);
    });
    return entry.loading;
  }

  async #readRoomMembers(spaceName: string, expected: string | undefined): Promise<RoomRoster> {
    const people = new Map<string, RoomPerson>();
    // A token left over is a page not read.
    let pageToken: string | undefined;
    let pagesRead = 0;
    let hasGroups = false;
    let unavailable: ChatSpaceMembersResult | undefined;
    // What ended the reading early, if an error did.
    let endedBy: unknown;
    // Waiting out a 429's Retry-After, or for another token after a 403, could outlast the deadline,
    // whose abort would hide the rate limit #loadRoomMembers() backs off from, or the refusal. A
    // token granted since is another connection's, which #chatApiOf() refuses anyway. A 401 does wait
    // for a fresh token, but is still a refusal if none comes in time.
    const refusals = { retryOn429: false, reloadOn403: false, return401OnAbort: true };
    try {
      await withDeadline(MEMBER_PICKER_DEADLINE_MS, async signal => {
        const api = this.#chatApiOf(expected, signal);
        const space = await api.getRawSpace(spaceName, refusals);
        // Who is where the app can't be connected is none of the frame's business: whom the person
        // talks to alone, or a conversation that admits people outside their organization.
        if (space.spaceType !== "SPACE" && space.spaceType !== "GROUP_CHAT") {
          unavailable = { members: [], rosterUnavailable: true };
          return;
        }
        if (space.externalUserAllowed === true) {
          unavailable = { members: [], externalUsersAllowed: true };
          return;
        }
        hasGroups = (space.membershipCount?.joinedGroupCount ?? 0) > 0;
        const self = `users/${await this.#ownerIdWithin(signal)}`;
        for (let page = 0; page < MEMBER_PICKER_PAGES && !signal.aborted; page++) {
          let result;
          try {
            result = await api.listRawMembers(spaceName, {
              pageSize: MEMBER_PICKER_PAGE_SIZE, filter: 'member.type = "HUMAN"', showGroups: false, showInvited: false,
              ...(pageToken ? { pageToken } : {}),
            }, refusals);
          } catch (error) {
            // Out of time, out of quota, unanswered or failing after the first page, offer the people read
            // so far; a refusal is still one, however late it comes.
            const transient = error instanceof ChatApiError ? error.status === 429 || error.status >= 500
              : signal.aborted || isTransportError(error);
            if (page === 0 || !transient) throw error;
            endedBy = error;
            return;
          }
          pagesRead++;
          for (const { state, member } of result.items) {
            if (state === "JOINED" && member?.type === "HUMAN" && member.name?.startsWith("users/") && member.name !== self) {
              // A blank name or email is none, so that the picker shows, and asks People for, the person's id.
              people.set(member.name, { name: shownName(member.displayName), email: member.email?.trim() || undefined });
            }
          }
          pageToken = result.nextPageToken;
          if (!pageToken) return;
        }
        // Out of time before a page: not an empty room.
        if (pagesRead === 0) signal.throwIfAborted();
      });
    } catch (error) {
      // Some conversations keep their member list from their members.
      if (!isChatNoAccessError(error)) throw error;
      unavailable = { members: [], rosterUnavailable: true };
    }
    if (unavailable) {
      await this.#assertCredentialsCurrent(expected);
      return { unavailable };
    }
    // Those unnamed first, then namesakes an email would tell apart; once, briefly: without, people show their ids.
    const entries = [...people];
    const collides = sameNamed(entries.map(([, person]) => person.name ?? ""));
    const unnamed = entries.flatMap(([user, person]) => person.name ? [] : [user]);
    const namesakes = entries.flatMap(([user, person], index) => person.name && !person.email && collides[index] ? [user] : []);
    const wanted = [...unnamed, ...namesakes].slice(0, PEOPLE_ENRICH_CAP);
    if (wanted.length > 0) {
      const profiles = await withDeadline(PEOPLE_ENRICH_DEADLINE_MS, signal => memberProfiles(
        this.#chatApiOf(expected, signal), wanted, { retries: 1 }));
      for (const [user, profile] of profiles ?? []) {
        const person = people.get(user);
        if (person) people.set(user, withProfile(person, profile));
      }
    }
    // Not another account's members, nor this one's less the other account's person.
    await this.#assertCredentialsCurrent(expected);
    return {
      people, incomplete: Boolean(pageToken) || hasGroups, members: formatRoomMembers(people),
      // Fewer pages than allowed, with more left: time, quota or an error ended it, which a later search may not.
      keptMs: pageToken && pagesRead < MEMBER_PICKER_PAGES ? rosterCooldownMs(endedBy) : ROSTER_TTL_MS,
    };
  }
}

/** The whole account's node in the Drive picker, which binds everything the account can read. */
const DRIVE_ROOT_ID = "drive";
const SHARED_DRIVES: DriveNodeAncestor = { id: "shared-drives", title: "Shared drives" };
const SHARED_WITH_ME: DriveNodeAncestor = { id: "shared-with-me", title: "Shared with me" };
const RECENT: DriveNodeAncestor = { id: "recent", title: "Recent" };
const DRIVE_PAGE_SIZE = 100;
/** Bounds the walk up a pre-filled node's ancestors, which costs one request per level. */
const MAX_DRIVE_PATH_DEPTH = 20;
const DRIVE_BROWSE_DISABLED =
  "Browsing Drive requires the Google Drive API to be enabled for this OAuth project.";

type DriveNodeKind = "folder" | "file" | OfficeKind;
const DRIVE_NODE_ID = new RegExp(`^(folder|file|${Object.keys(OFFICE_KINDS).join("|")}):(.+)$`, "s");

/** The Drive file a folder or file node names. Groupings and the root name none. */
function parseDriveNodeId(id: string): { kind: DriveNodeKind; fileId: string } | undefined {
  let match = DRIVE_NODE_ID.exec(id);
  return match ? { kind: match[1] as DriveNodeKind, fileId: match[2] } : undefined;
}

/** My Drive's root folder id, read afresh: Allow access may reconnect the account as someone else. */
async function myDriveId(drive: DriveApi): Promise<string> {
  return (await drive.getFile("root")).id;
}

/**
 * The picker's node for a listed file. A shortcut stands for its target, as read into `targets`, and
 * outlives it: one whose target is gone, trashed or out of reach is left out. A native Docs, Sheets
 * or Slides file, or an Office file one converts, is named by that kind, which it connects as.
 */
function driveFileNode(
  file: DriveFile, detail?: string, targets?: ReadonlyMap<string, DriveScopeNode | undefined>,
): DriveNode | undefined {
  let { id, mimeType } = file;
  let listable = file.capabilities?.canListChildren === true;
  if (mimeType === SHORTCUT_MIME_TYPE) {
    let targetId = file.shortcutDetails?.targetId;
    let target = targetId ? targets?.get(targetId) : undefined;
    if (target?.trashed !== false) return undefined;
    id = target.id;
    mimeType = target.mimeType;
    // Judged as a folder binding is, so a folder shortcut is offered only when it would connect.
    listable = isListableFolderNode(target);
  }
  let shown = {
    title: file.name,
    ...(file.modifiedTime ? { modifiedTime: file.modifiedTime } : {}),
    ...(detail ? { detail } : {}),
  };
  if (mimeType === FOLDER_MIME_TYPE) {
    return { id: `folder:${id}`, kind: "folder", listable, ...file.capabilities?.canAddChildren && { addable: true }, ...shown };
  }
  let size = file.size === undefined ? NaN : Number(file.size);
  return {
    id: `${editorKind(mimeType) ?? "file"}:${id}`, kind: "file", ...(mimeType ? { mimeType } : {}), ...shown,
    ...(Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
  };
}

function drivePage(nodes: DriveNode[], nextPageToken: string | undefined): DriveNodePage {
  return { nodes: tellApartSameNamed(nodes), ...(nextPageToken ? { nextCursor: nextPageToken } : {}) };
}

/** A page of listed files. A listing carries nothing of a shortcut's target, so they are read in one batch. */
async function driveFilePage(
  drive: DriveApi,
  { files, nextPageToken }: DriveFileList,
  detail?: (file: DriveFile) => string,
): Promise<DriveNodePage> {
  let targetIds = files.flatMap(file => file.shortcutDetails?.targetId || []);
  let read = await drive.getScopeNodes(targetIds);
  let targets = new Map(targetIds.map((id, index) => [id, read[index]] as const));
  return drivePage(files.flatMap(file => driveFileNode(file, detail?.(file), targets) ?? []), nextPageToken);
}

/**
 * A file's ancestors up to the whole account, outermost first. Undefined when one is out of reach
 * (shared from a folder this account cannot see) or the walk is too deep, since a partial path
 * would misstate where the file lives. My Drive's root is read only for a path that could end there.
 */
async function drivePath(drive: DriveApi, file: DriveFile): Promise<DriveNodeAncestor[] | undefined> {
  let ancestors: DriveFile[] = [];
  let top = file;
  for (let parentId = top.parents?.[0]; parentId; parentId = top.parents?.[0]) {
    if (ancestors.length === MAX_DRIVE_PATH_DEPTH) return undefined;
    try {
      top = await drive.getFile(parentId);
    } catch (error) {
      if (isFileInvisible(error)) return undefined;
      throw error;
    }
    ancestors.unshift(top);
  }
  // Judged as `readFolderRoot` judges a folder binding, so the picker offers only folders that connect.
  let folders = ancestors.map(folder => ({
    id: `folder:${folder.id}`, title: folder.name, listable: isListableFolderFile(folder),
    ...folder.capabilities?.canAddChildren && { addable: true as const },
  }));
  if (top.driveId === top.id) return [SHARED_DRIVES, ...folders];
  if (top.driveId === undefined && top.id === await myDriveId(drive)) {
    return folders.map((folder, index) => index === 0 ? { ...folder, title: "My Drive" } : folder);
  }
  return undefined;
}

/**
 * What a pasted Drive, Docs, Sheets or Slides link names, read as a resource URL is once the index
 * a browser signed in to several accounts adds (`/u/1/`) is dropped, or undefined for anything else.
 */
function linkedDriveTarget(text: string): ResourceTarget | undefined {
  let url = URL.parse(text.trim());
  if (!url) return undefined;
  url.pathname = url.pathname.replace(/\/u\/\d+\//, "/");
  try {
    return parseResourceUrl(url.href);
  } catch {
    return undefined;
  }
}

/**
 * The picker's id for the folder or file a pasted link names (see {@link linkedDriveTarget}).
 * Undefined for anything else, which is searched for by name.
 */
function linkedDriveNodeId(text: string): string | undefined {
  let target = linkedDriveTarget(text);
  switch (target?.kind) {
    case "driveFolder": return `folder:${target.folderId}`;
    case "driveFile": return `file:${target.fileId}`;
    case "doc": return `doc:${target.documentId}`;
    case "sheets": return `sheets:${target.spreadsheetId}`;
    case "slides": return `slides:${target.presentationId}`;
    default: return undefined;
  }
}

/**
 * One page of what the Drive picker shows at `parentId` (see DriveConfiguratorRpc.listDriveNodes()),
 * or, with `foldersOnly`, of only the folders there. Search spans My Drive, "Shared with me" and
 * every shared drive, wherever the picker is open; a folder's listing spans them too, since its id
 * does not say which it lives in. A pasted link is answered with the node the picker would list for
 * what it names.
 */
async function listDriveNodes(
  picker: object, parentId: string, query: string, cursor: string | null, foldersOnly = false,
): Promise<DriveNodePage> {
  let linked = linkedDriveNodeId(query);
  if (linked) {
    // Only a folder link can name a folder, so no other is read.
    let node = foldersOnly && !linked.startsWith("folder:") ? null : await driveNode(picker, linked);
    return { nodes: node ? [node] : [] };
  }
  let drive = new DriveApi(googleTokenProvider(picker));
  let page = {
    pageSize: DRIVE_PAGE_SIZE, ...(cursor ? { pageToken: cursor } : {}),
    ...(foldersOnly ? { mimeType: FOLDER_MIME_TYPE } : {}),
  };
  return withDriveApiEnabled<DriveNodePage>(DRIVE_BROWSE_DISABLED, async () => {
    if (query.trim()) {
      return driveFilePage(drive,
        await drive.listFiles({ ...page, namePrefix: query, corpus: { kind: "allDrives" } }),
        file => file.driveId
          ? "In a shared drive"
          : file.owners?.[0]?.displayName ?? file.owners?.[0]?.emailAddress ?? "My Drive");
    }
    if (parentId === DRIVE_ROOT_ID) {
      let myDrive = await myDriveId(drive);
      return {
        nodes: [
          { id: `folder:${myDrive}`, title: "My Drive", kind: "folder", listable: true },
          { ...SHARED_DRIVES, kind: "group" },
          { ...SHARED_WITH_ME, kind: "group" },
          { ...RECENT, kind: "group" },
        ],
      };
    }
    if (parentId === SHARED_DRIVES.id) {
      // Drive lists shared drives only under a wider grant than browsing needs, so the picker asks
      // for it when the user first opens them.
      if (!(await grantChecks.get(picker)!(SHARED_DRIVES_GRANT))) {
        return { nodes: [], needsGrant: SHARED_DRIVES_GRANT };
      }
      let { drives, nextPageToken } = await drive.listSharedDrives(page);
      return drivePage(
        drives.map(({ id, name, canAddChildren }) =>
          ({ id: `folder:${id}`, title: name, kind: "sharedDrive", ...canAddChildren && { addable: true } })),
        nextPageToken);
    }
    if (parentId === SHARED_WITH_ME.id) {
      return driveFilePage(drive,
        await drive.listFiles({ ...page, sharedWithMe: true, orderBy: "folder,name" }));
    }
    if (parentId === RECENT.id) {
      // Files the account created, opened or had shared with it, newest first, as Drive's Recent
      // shows them. Folders are browsed, so Drive leaves them out before paging, where they could
      // empty a page; a shortcut to one is dropped once resolved.
      let recent = await driveFilePage(drive, await drive.listFiles({ ...page, excludeFolders: true }));
      return { ...recent, nodes: recent.nodes.filter(node => node.kind === "file") };
    }
    let folder = parseDriveNodeId(parentId);
    if (folder?.kind !== "folder") throw new Error("Unknown Drive location.");
    return driveFilePage(drive, await drive.listFiles({
      ...page, directParentIds: [folder.fileId], corpus: { kind: "allDrives" }, orderBy: "folder,name",
    }));
  });
}

@validateRpc()
export class DriveConfiguratorUI extends RpcTarget implements DriveConfiguratorRpc {
  /**
   * `holds` says whether the account holds a grant, asked afresh: one can arrive while the picker is
   * open. `offersWrite` says whether the deployment lets a Drive connection be read and write.
   */
  constructor(
    getToken: () => Promise<GoogleAccessToken>, holds: (grant: string) => Promise<boolean>,
    offersWrite: boolean,
  ) {
    super();
    googleTokenGetters.set(this, getToken);
    grantChecks.set(this, holds);
    writeOffers.set(this, offersWrite);
  }

  async listDriveNodes(parentId: string, query: string, cursor: string | null): Promise<DriveNodePage> {
    return listDriveNodes(this, parentId, query, cursor);
  }

  /** A Drive file link (`file:`) keeps its id for a pre-fill, and so binds as a Drive file. */
  async getDriveNode(id: string): Promise<DriveNode | null> {
    let node = await driveNode(this, id);
    return node && parseDriveNodeId(id)?.kind === "file" ? { ...node, id } : node;
  }

  async inspectFile(kind: OfficeKind, fileId: string): Promise<OfficeFileInspection> {
    return officeConversion(this, kind).inspectFile(fileId);
  }

  async hasConversionAccess(): Promise<boolean> {
    return grantChecks.get(this)!(OFFICE_IMPORT_GRANT);
  }

  async convertFile(kind: OfficeKind, fileId: string, opts?: { reuse?: string }): Promise<OfficeConversionResult> {
    return officeConversion(this, kind).convertFile(fileId, opts);
  }

  async offersWriteAccess(): Promise<boolean> {
    // An instance the map does not hold answers no: unknown is read-only.
    return writeOffers.get(this) === true;
  }

  async getWriteAccess(): Promise<DriveWriteAccess> {
    return { grant: DRIVE_WRITES_GRANT, held: await holdsGrant(this, DRIVE_WRITES_GRANT) };
  }
}

/** The creation picker's My Drive tab: Drive's alias for its root, where a new file lands unmoved. */
const MY_DRIVE_TAB = "folder:root";

/**
 * `node` under the creation picker's tabs. `drivePath` gives My Drive's root an empty path, and a
 * path in My Drive starts at the root's real ID, where the picker's tab is its alias.
 */
function underMyDriveTab(node: DriveNode): DriveNode {
  if (node.path?.length === 0) return { ...node, id: MY_DRIVE_TAB, title: "My Drive" };
  let [top, ...below] = node.path ?? [];
  return top && top.id !== SHARED_DRIVES.id ? { ...node, path: [{ ...top, id: MY_DRIVE_TAB }, ...below] } : node;
}

/** The picker of the folder a new Doc, Sheet, Presentation or folder is created in, or a file is saved to. */
@validateRpc()
export class CreationLocationConfiguratorUI extends RpcTarget implements CreationLocationConfiguratorRpc {
  /** As for {@link DriveConfiguratorUI}, and what the folder is picked for. */
  constructor(
    getToken: () => Promise<GoogleAccessToken>, holds: (grant: string) => Promise<boolean>,
    purpose: CreationPurpose,
  ) {
    super();
    googleTokenGetters.set(this, getToken);
    grantChecks.set(this, holds);
    creationPurposes.set(this, purpose);
  }

  async purpose(): Promise<CreationPurpose> {
    return creationPurposes.get(this)!;
  }

  async listFolders(parentId: string, query: string, cursor: string | null): Promise<DriveNodePage> {
    let page = await listDriveNodes(this, parentId, query, cursor, true);
    return { ...page, nodes: page.nodes.map(underMyDriveTab) };
  }

  async getFolder(id: string): Promise<DriveNode | null> {
    let node = await driveNode(this, id);
    return node?.kind === "folder" ? underMyDriveTab(node) : null;
  }

  async folderForUrl(url: string): Promise<string | null> {
    let target = linkedDriveTarget(url);
    if (target?.kind === "driveAccount") return MY_DRIVE_TAB;
    if (target?.kind !== "driveFolder") return null;
    // Drive's `root` alias, which resourceUrl() mints for My Drive, and getFolder() knows only by
    // its real ID.
    if (target.folderId === MY_DRIVE_ROOT) return MY_DRIVE_TAB;
    let folder = await this.getFolder(`folder:${target.folderId}`);
    return folder?.addable ? folder.id : null;
  }

  async hasCreationAccess(): Promise<boolean> {
    return grantChecks.get(this)!(CREATED_FILES_GRANT);
  }
}

function officeConversion(picker: DriveConfiguratorUI, kind: OfficeKind): OfficeConversion {
  return new OfficeConversion(kind, googleTokenProvider(picker), () => grantChecks.get(picker)!(OFFICE_IMPORT_GRANT));
}

/**
 * The node the picker would list for what `id` names, or null when this account cannot see it or it
 * is another kind of node. A Drive file link (`file:`) names any file.
 */
async function driveNode(picker: object, id: string): Promise<DriveNode | null> {
  let named = parseDriveNodeId(id);
  if (!named) return null;
  let drive = new DriveApi(googleTokenProvider(picker));
  return withDriveApiEnabled<DriveNode | null>(DRIVE_BROWSE_DISABLED, async () => {
    let file: DriveFile;
    try {
      file = await drive.getFile(named.fileId);
    } catch (error) {
      if (isFileInvisible(error)) return null;
      throw error;
    }
    // A folder named as a file, or a shortcut, is not the node the id claims.
    let node = file.trashed ? undefined : driveFileNode(file);
    if (!node) return null;
    if (node.id !== id && (named.kind !== "file" || node.kind !== "file")) return null;
    let path = await drivePath(drive, file);
    return path ? { ...node, path } : node;
  });
}
