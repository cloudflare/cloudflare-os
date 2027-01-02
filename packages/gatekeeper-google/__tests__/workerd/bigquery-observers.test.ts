// Behavior tests for the BigQuery gatekeeper's observer checks: the datasets each read reports as
// subresources, how verifyObserverAccess() answers for them, and what addObserver() still enforces.
// BigQuery is faked at the fetch layer, answering each dataset lookup by the caller's token.

import {runInDurableObject} from "cloudflare:test";
import {afterEach, describe, expect, it, vi} from "vitest";
import type {BigQueryGatekeeperImplProps} from "../../src/google";
import {connectAccount, expectSixAtOnce, holdGoogle, json, testEnv} from "./connected-account";
import type {TestFacet, TestHooks} from "./worker";

const OWNER_TOKEN = "owner-token";

type TableRef = {projectId: string; datasetId: string; tableId: string};

type Observation = {
  title: string;
  subresources?: string[];
  excludeObservers?: string[];
  containsRestrictedData?: boolean;
};

/** What the fake BigQuery answers with, which tests set. */
type BigQueryBackendState = {
  /** Every query job or dry run, with the project it ran in and the default dataset it was given. */
  jobs: Array<{projectId: string; kind: "dryRun" | "query"; defaultDataset?: {projectId: string; datasetId: string}}>;
  /** Projects the owner's token cannot create jobs in, refused as BigQuery refuses them. */
  noJobsIn: string[];
  /** The tables every dry run reports. */
  referencedTables: TableRef[];
  /** The datasets every project lists. */
  datasets: string[];
  /** The datasets each observer token may open, each as `project/dataset`. */
  access: Map<string, string[]>;
  /**
   * Observer dataset lookups, keyed as in `lookups`, that BigQuery refuses with this status and
   * error reason instead of answering by `access`.
   */
  refusals: Map<string, {status: number; reason?: string}>;
  /** Each dataset lookup an observer token made, as `<token> <project>/<dataset>`. */
  lookups: string[];
};

type BigQueryBackend = {
  state: BigQueryBackendState;
  fetch(url: URL, init: RequestInit): Promise<Response>;
};

/**
 * The BigQuery REST API as far as these reads use it. Dataset lookups always answer the owner, and
 * answer an observer only for the datasets `access` grants its token, denying any other with 403
 * `accessDenied` as BigQuery does, unless `refusals` names the lookup.
 */
function bigQueryBackend(): BigQueryBackend {
  const state: BigQueryBackendState = {
    jobs: [], noJobsIn: [], referencedTables: [], datasets: [], access: new Map(), refusals: new Map(), lookups: [],
  };
  const fetchImpl = async (url: URL, init: RequestInit): Promise<Response> => {
    const method = (init.method ?? "GET").toUpperCase();
    const token = new Headers(init.headers).get("Authorization")?.replace(/^Bearer /, "") ?? "";
    // /bigquery/v2/projects/<project>/...
    const [projectId, ...rest] = url.pathname.split("/").slice(4).map(decodeURIComponent);
    if (method === "POST" && (rest[0] === "jobs" || rest[0] === "queries")) {
      const body = JSON.parse(init.body as string);
      const kind = rest[0] === "jobs" ? "dryRun" : "query";
      state.jobs.push({projectId, kind, defaultDataset: (kind === "dryRun" ? body.configuration.query : body).defaultDataset});
      if (state.noJobsIn.includes(projectId)) {
        return json({error: {code: 403, message: `Access Denied: Project ${projectId}: User does not have ` +
          `bigquery.jobs.create permission in project ${projectId}.`, errors: [{reason: "accessDenied"}]}}, 403);
      }
    }
    if (method === "POST" && rest[0] === "jobs") {
      return json({
        status: {state: "DONE"},
        statistics: {query: {
          totalBytesProcessed: "1024", statementType: "SELECT", referencedTables: state.referencedTables,
        }},
      });
    }
    if (method === "POST" && rest[0] === "queries") {
      return json({
        jobComplete: true, jobReference: {projectId, jobId: "job-1"},
        schema: {fields: [{name: "n", type: "INT64"}]}, rows: [{f: [{v: "1"}]}], totalRows: "1",
      });
    }
    if (rest[0] !== "datasets") return json({}, 404);
    const [, datasetId, , tableId] = rest;
    if (datasetId === undefined) {
      return json({datasets: state.datasets.map(id => ({datasetReference: {projectId, datasetId: id}}))});
    }
    if (rest.length === 2) {
      if (token !== OWNER_TOKEN) {
        const lookup = `${token} ${projectId}/${datasetId}`;
        state.lookups.push(lookup);
        const granted = state.access.get(token)?.includes(`${projectId}/${datasetId}`);
        const refusal = state.refusals.get(lookup) ??
            (granted ? undefined : {status: 403, reason: "accessDenied"});
        if (refusal) {
          const {status, reason} = refusal;
          return json({error: {code: status, message: "Refused", errors: reason ? [{reason}] : []}}, status);
        }
      }
      return json({datasetReference: {projectId, datasetId}});
    }
    const table = (id: string) => ({
      tableReference: {projectId, datasetId, tableId: id}, type: "TABLE",
      schema: {fields: [{name: "id", type: "STRING"}]},
    });
    return tableId === undefined ? json({tables: [table("orders"), table("refunds")]}) : json(table(tableId));
  };
  return {state, fetch: fetchImpl};
}

function bigQueryHarness(
    backend: BigQueryBackend, scope: Omit<BigQueryGatekeeperImplProps, "userObjectId">,
) {
  vi.stubGlobal("fetch", async (input: string | URL | Request, init: RequestInit = {}) =>
    backend.fetch(new URL(typeof input === "string" || input instanceof URL ? input : input.url), init));
  const name = `bigquery-test-${crypto.randomUUID()}`;
  const hook = testEnv.TestHooks.get(testEnv.TestHooks.idFromName(name));
  const queueId = `queue-${name}`;
  /** A connected Google account whose stored access token is `token`. */
  const account = (token: string) => connectAccount(`${name}-${token}`, token);
  const facet = account(OWNER_TOKEN).then((userObjectId): TestFacet => ({
    gatekeeper: "BigQueryGatekeeperImpl", facetName: `bigquery-${name}`,
    props: {userObjectId, ...scope} satisfies BigQueryGatekeeperImplProps,
  }));
  return {
    session: async () => hook.openBigQuerySession(await facet, queueId),
    describe: async () => hook.describe(await facet),
    /** An observer's account, which BigQuery lets open `datasets` (each `project/dataset`). */
    observer: (token: string, datasets: string[]): Promise<string> => {
      backend.state.access.set(token, datasets);
      return account(token);
    },
    addObserver: async (observerId: string, userObjectId: string) =>
      hook.addObserver(await facet, observerId, userObjectId, queueId),
    verify: async (observers: Array<{id: string; userObjectId: string}>, subresources: string[]) =>
      hook.verifyObserverAccess(await facet, observers, subresources),
    recordLegacyDataset: async (encoded: string) =>
      hook.applyStorage(await facet, [{
        kind: "put", key: `observedDataset:${encoded}`, value: "observed",
      }]),
    /** How often every stub of the queue, the gatekeeper's copy included, has been let go. */
    letGo: async () => {
      return (await runInDurableObject(hook, (instance: TestHooks) => instance.readQueue(queueId))).disposals;
    },
    observations: async (): Promise<Observation[]> => {
      const {observations} = await runInDurableObject(hook, (instance: TestHooks) => instance.readQueue(queueId));
      return observations as Observation[];
    },
    /** The subresources each observation reported, checking that each still marks restricted data. */
    reported: async (): Promise<Array<string[] | undefined>> => {
      const {observations} = await runInDurableObject(hook, (instance: TestHooks) => instance.readQueue(queueId));
      return (observations as Observation[]).map(observation => {
        expect(observation.containsRestrictedData).toBe(true);
        return observation.subresources;
      });
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("lets go of the approval queue with the BigQuery session", async () => {
  const bigQuery = bigQueryHarness(bigQueryBackend(), {scopedProjectId: "proj"});
  {
    using session = await bigQuery.session();
    await session.getProject();
    expect(await bigQuery.letGo()).toBe(0);
  }
  await vi.waitFor(async () => expect(await bigQuery.letGo()).toBe(1));
});

describe("BigQuery observations", () => {
  it("report each dataset a query or dry run references once, excluding nobody", async () => {
    const backend = bigQueryBackend();
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "corp:analytics"});
    // A viewer who can open none of these datasets. The legacy tracker would exclude them, and the
    // queue refuses an observation that excludes an active observer.
    await bigQuery.addObserver("viewer", await bigQuery.observer("viewer-token", []));
    using session = await bigQuery.session();
    backend.state.referencedTables = [
      {projectId: "corp:analytics", datasetId: "sales", tableId: "orders"},
      {projectId: "corp:analytics", datasetId: "sales", tableId: "refunds"},
      {projectId: "corp:analytics", datasetId: "web", tableId: "visits"},
    ];
    const sql = "SELECT * FROM sales.orders JOIN sales.refunds USING (id) JOIN web.visits USING (id)";
    expect(await session.query(sql)).toMatchObject({rows: [{n: "1"}]});
    await session.dryRun(sql);
    backend.state.referencedTables = [];
    await session.query("SELECT 1");
    await session.dryRun("SELECT 1");

    const both = [
      "bigquery/project/corp%3Aanalytics/dataset/sales", "bigquery/project/corp%3Aanalytics/dataset/web",
    ];
    expect(await bigQuery.reported()).toEqual([both, both, [], []]);
    for (const observation of await bigQuery.observations()) {
      expect(observation.excludeObservers).toBeUndefined();
    }
  });

  it("report every dataset a project listing shows, but only the bound one on a dataset binding", async () => {
    const backend = bigQueryBackend();
    backend.state.datasets = ["sales", "web"];
    const project = bigQueryHarness(backend, {scopedProjectId: "example.com:warehouse"});
    using projectSession = await project.session();
    expect(await projectSession.listDatasets()).toHaveLength(2);
    const dataset = bigQueryHarness(backend, {scopedProjectId: "example.com:warehouse", scopedDatasetId: "sales"});
    using datasetSession = await dataset.session();
    expect(await datasetSession.listDatasets()).toMatchObject([{datasetId: "sales"}]);

    expect(await project.reported()).toEqual([[
      "bigquery/project/example.com%3Awarehouse/dataset/sales",
      "bigquery/project/example.com%3Awarehouse/dataset/web",
    ]]);
    expect(await dataset.reported()).toEqual([["bigquery/project/example.com%3Awarehouse/dataset/sales"]]);
  });

  it("attribute table listings and descriptions to their dataset, on a table binding too", async () => {
    const backend = bigQueryBackend();
    const project = bigQueryHarness(backend, {scopedProjectId: "proj"});
    using projectSession = await project.session();
    expect(await projectSession.listTables("sales")).toHaveLength(2);
    await projectSession.describeTable("orders", "sales");
    const table = bigQueryHarness(backend, {scopedProjectId: "proj", scopedDatasetId: "sales", scopedTableId: "orders"});
    using tableSession = await table.session();
    expect(await tableSession.listTables()).toMatchObject([{tableId: "orders"}]);
    expect(await tableSession.describeTable()).toMatchObject({schema: [{name: "id"}]});

    const sales = ["bigquery/project/proj/dataset/sales"];
    expect(await project.reported()).toEqual([sales, sales]);
    expect(await table.reported()).toEqual([sales, sales]);
  });

  it("report nothing for the bound project", async () => {
    const bigQuery = bigQueryHarness(bigQueryBackend(), {scopedProjectId: "proj"});
    using session = await bigQuery.session();
    expect(await session.getProject()).toEqual({projectId: "proj"});
    expect(await bigQuery.reported()).toEqual([[]]);
  });
});

describe("BigQuery verifyObserverAccess", () => {
  const sales = "bigquery/project/proj/dataset/sales";
  const web = "bigquery/project/proj/dataset/web";

  it("allows only the observers who can open every dataset", async () => {
    const bigQuery = bigQueryHarness(bigQueryBackend(), {scopedProjectId: "proj"});
    const observers = [
      {id: "both", userObjectId: await bigQuery.observer("both-token", ["proj/sales", "proj/web"])},
      {id: "sales-only", userObjectId: await bigQuery.observer("sales-token", ["proj/sales"])},
      {id: "neither", userObjectId: await bigQuery.observer("neither-token", [])},
    ];
    expect(await bigQuery.verify(observers, [sales, web])).toEqual({allowedObserverIds: ["both"]});
    expect(await bigQuery.verify(observers, [sales])).toEqual({allowedObserverIds: ["both", "sales-only"]});
  });

  it("checks datasets one at a time when parallel lookups would hit a rate limit", async () => {
    const backend = bigQueryBackend();
    const fetch = backend.fetch;
    let inFlight = false;
    backend.fetch = async (url, init) => {
      if (inFlight) {
        return json({error: {code: 403, errors: [{reason: "rateLimitExceeded"}]}}, 403);
      }
      inFlight = true;
      try {
        await scheduler.wait(1);
        return await fetch(url, init);
      } finally {
        inFlight = false;
      }
    };
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "proj"});
    const observers = [
      {id: "analyst", userObjectId: await bigQuery.observer("analyst-token", ["proj/sales", "proj/web"])},
    ];

    expect(await bigQuery.verify(observers, [sales, web])).toEqual({allowedObserverIds: ["analyst"]});
  });

  it("reuses an account's recent answers, asking BigQuery only about datasets it hasn't", async () => {
    const backend = bigQueryBackend();
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "proj"});
    const observers = [{id: "analyst", userObjectId: await bigQuery.observer("analyst-token", ["proj/sales"])}];
    expect(await bigQuery.verify(observers, [sales])).toEqual({allowedObserverIds: ["analyst"]});
    expect(await bigQuery.verify(observers, [sales, web])).toEqual({allowedObserverIds: []});
    expect(await bigQuery.verify(observers, [sales, web])).toEqual({allowedObserverIds: []});
    expect(backend.state.lookups).toEqual(["analyst-token proj/sales", "analyst-token proj/web"]);
  });

  it("refuses the whole call for an ID that does not name a BigQuery dataset", async () => {
    const bigQuery = bigQueryHarness(bigQueryBackend(), {scopedProjectId: "proj"});
    const observers = [{id: "viewer", userObjectId: await bigQuery.observer("viewer-token", ["proj/sales"])}];
    for (const id of [
      "bigquery/project/proj/dataset/sa%6Ces",
      "drive/project/proj/dataset/sales",
      "project/proj/dataset/sales",
      "bigquery/project/proj/table/sales",
      "bigquery/dataset/sales/project/proj",
      "bigquery/project/proj",
      "bigquery/project/proj/dataset/sales/table/orders",
      // Another Google gatekeeper's ID, which the observer's account could check.
      "calendar/freeBusy/alice%40example.com",
    ]) {
      await expect(bigQuery.verify(observers, [sales, id]), id).rejects.toThrow(/subresource ID/);
    }
  });

  it("fails the whole call when a verifier cannot tell", async () => {
    const backend = bigQueryBackend();
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "proj"});
    const observers = [
      {id: "viewer", userObjectId: await bigQuery.observer("viewer-token", ["proj/sales"])},
      {id: "flaky", userObjectId: await bigQuery.observer("flaky-token", ["proj/sales"])},
    ];
    backend.state.refusals.set("flaky-token proj/sales", {status: 500});
    await expect(bigQuery.verify(observers, [sales])).rejects.toThrow(/http=500/);
  });

  it("denies an observer a dataset BigQuery doesn't hold", async () => {
    const backend = bigQueryBackend();
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "proj"});
    const observers = [{id: "analyst", userObjectId: await bigQuery.observer("analyst-token", ["proj/sales"])}];
    backend.state.refusals.set("analyst-token proj/sales", {status: 404, reason: "notFound"});
    expect(await bigQuery.verify(observers, [sales])).toEqual({allowedObserverIds: []});
  });

  it("throws for a refusal other than a denial, and asks BigQuery again next time", async () => {
    const backend = bigQueryBackend();
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "proj"});
    const observers = [{id: "analyst", userObjectId: await bigQuery.observer("analyst-token", ["proj/sales"])}];
    // BigQuery answers a rate limit with 403 too, which says nothing about the analyst's access.
    backend.state.refusals.set("analyst-token proj/sales", {status: 403, reason: "rateLimitExceeded"});
    await expect(bigQuery.verify(observers, [sales])).rejects.toThrow(/http=403.*rateLimitExceeded/);

    backend.state.refusals.clear();
    expect(await bigQuery.verify(observers, [sales])).toEqual({allowedObserverIds: ["analyst"]});
    expect(backend.state.lookups).toEqual(["analyst-token proj/sales", "analyst-token proj/sales"]);
  });

  it("keeps the answers it got when another dataset's lookup fails", async () => {
    const backend = bigQueryBackend();
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "proj"});
    const observers = [
      {id: "analyst", userObjectId: await bigQuery.observer("analyst-token", ["proj/sales", "proj/web"])},
    ];
    backend.state.refusals.set("analyst-token proj/web", {status: 500});
    await expect(bigQuery.verify(observers, [sales, web])).rejects.toThrow(/http=500/);

    backend.state.refusals.clear();
    expect(await bigQuery.verify(observers, [sales, web])).toEqual({allowedObserverIds: ["analyst"]});
    expect(backend.state.lookups.toSorted())
      .toEqual(["analyst-token proj/sales", "analyst-token proj/web", "analyst-token proj/web"]);
  });
});

describe("BigQuery addObserver", () => {
  it("still enforces the datasets reads recorded before reporting subresources, and only those", async () => {
    const backend = bigQueryBackend();
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "proj"});
    await bigQuery.recordLegacyDataset("proj/sales");
    // This read reveals web, which no longer joins the history addObserver() checks.
    backend.state.referencedTables = [{projectId: "proj", datasetId: "web", tableId: "visits"}];
    using session = await bigQuery.session();
    await session.query("SELECT * FROM web.visits");

    await expect(bigQuery.addObserver("outsider", await bigQuery.observer("outsider-token", ["proj/web"])))
      .rejects.toThrow("does not have access to the BigQuery dataset `proj.sales`");
    await bigQuery.addObserver("analyst", await bigQuery.observer("analyst-token", ["proj/sales"]));
  });

  it("asks BigQuery afresh about recorded datasets, whatever verifyObserverAccess last learned", async () => {
    const backend = bigQueryBackend();
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "proj"});
    await bigQuery.recordLegacyDataset("proj/sales");
    const analyst = await bigQuery.observer("analyst-token", ["proj/sales"]);
    expect(await bigQuery.verify([{id: "analyst", userObjectId: analyst}], ["bigquery/project/proj/dataset/sales"]))
      .toEqual({allowedObserverIds: ["analyst"]});

    backend.state.access.set("analyst-token", []);
    await expect(bigQuery.addObserver("analyst", analyst))
      .rejects.toThrow("does not have access to the BigQuery dataset `proj.sales`");
  });

  it("propagates a recorded dataset's rate-limit error instead of reporting access denied", async () => {
    const backend = bigQueryBackend();
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "proj"});
    await bigQuery.recordLegacyDataset("proj/sales");
    const analyst = await bigQuery.observer("analyst-token", ["proj/sales"]);
    backend.state.refusals.set("analyst-token proj/sales", {status: 403, reason: "rateLimitExceeded"});

    await expect(bigQuery.addObserver("analyst", analyst)).rejects.toThrow(/http=403.*rateLimitExceeded/);
  });

  it("names the dataset refused, not another it checked", async () => {
    const bigQuery = bigQueryHarness(bigQueryBackend(), {scopedProjectId: "proj"});
    await bigQuery.recordLegacyDataset("proj/sales");
    await bigQuery.recordLegacyDataset("proj/web");

    await expect(bigQuery.addObserver("analyst", await bigQuery.observer("analyst-token", ["proj/sales"])))
      .rejects.toThrow("does not have access to the BigQuery dataset `proj.web`");
  });

  it("checks six recorded datasets at a time", async () => {
    const bigQuery = bigQueryHarness(bigQueryBackend(), {scopedProjectId: "proj"});
    const datasets = Array.from({length: 8}, (_, i) => `proj/d${i}`);
    for (const dataset of datasets) await bigQuery.recordLegacyDataset(dataset);
    const analyst = await bigQuery.observer("analyst-token", datasets);

    await expectSixAtOnce(url => url.pathname.includes("/datasets/"), () => bigQuery.addObserver("analyst", analyst));
  });

  it("reports one recorded dataset's failed check while another's is unanswered", async () => {
    const backend = bigQueryBackend();
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "proj"});
    await bigQuery.recordLegacyDataset("proj/sales");
    await bigQuery.recordLegacyDataset("proj/web");
    const analyst = await bigQuery.observer("analyst-token", ["proj/sales", "proj/web"]);
    backend.state.refusals.set("analyst-token proj/web", {status: 403, reason: "rateLimitExceeded"});
    const held = holdGoogle(url => url.pathname.endsWith("/datasets/sales"));

    await expect(bigQuery.addObserver("analyst", analyst)).rejects.toThrow(/http=403.*rateLimitExceeded/);
    expect(held).toHaveLength(1);
  });
});

// A dataset shared from a project the account holds no role in: BigQuery lets the account read it
// but not create jobs there, so the connection names a project of the account's own to run them in.
describe("BigQuery query project", () => {
  const shared = {scopedProjectId: "theirs", scopedDatasetId: "events", queryProjectId: "mine"};

  it("runs every job in the query project, with the default dataset still in the data project", async () => {
    const backend = bigQueryBackend();
    backend.state.noJobsIn = ["theirs"];
    backend.state.referencedTables = [{projectId: "theirs", datasetId: "events", tableId: "clicks"}];
    const bigQuery = bigQueryHarness(backend, shared);
    using session = await bigQuery.session();
    expect(await session.query("SELECT * FROM clicks")).toMatchObject({rows: [{n: "1"}]});
    await session.dryRun("SELECT * FROM clicks");

    const defaultDataset = {projectId: "theirs", datasetId: "events"};
    expect(backend.state.jobs).toEqual([
      {projectId: "mine", kind: "dryRun", defaultDataset},
      {projectId: "mine", kind: "query", defaultDataset},
      {projectId: "mine", kind: "dryRun", defaultDataset},
    ]);
    // What was read is the shared dataset, whichever project ran the job.
    const events = ["bigquery/project/theirs/dataset/events"];
    expect(await bigQuery.reported()).toEqual([events, events]);
    expect(await session.getProject()).toEqual({projectId: "theirs"});
  });

  it("keeps the data scope: the query project's own tables are out of reach", async () => {
    const backend = bigQueryBackend();
    backend.state.referencedTables = [{projectId: "mine", datasetId: "private", tableId: "salaries"}];
    const bigQuery = bigQueryHarness(backend, shared);
    using session = await bigQuery.session();
    await expect(Promise.resolve(session.query("SELECT * FROM `mine.private.salaries`")))
      .rejects.toThrow('references project "mine" but this connection is scoped to "theirs"');
    await expect(Promise.resolve(session.listTables("private", "mine"))).rejects.toThrow("scoped to");
    expect(await bigQuery.reported()).toEqual([]);
  });

  it("says what to do when the account cannot create jobs where they run", async () => {
    const backend = bigQueryBackend();
    backend.state.noJobsIn = ["theirs"];
    const bigQuery = bigQueryHarness(backend, {scopedProjectId: "theirs", scopedDatasetId: "events"});
    using session = await bigQuery.session();
    await expect(Promise.resolve(session.dryRun("SELECT 1")))
      .rejects.toThrow(/cannot run query jobs in project "theirs".*choosing a project of yours/);
    expect(await bigQuery.reported()).toEqual([]);
  });

  it("describes the connection by its data, naming the query project", async () => {
    const bigQuery = bigQueryHarness(bigQueryBackend(), shared);
    expect(await bigQuery.describe()).toMatchObject({
      url: "https://bigquery.googleapis.com/theirs/events?queryProject=mine",
      title: "BigQuery (theirs.events)",
      snippet: 'Query BigQuery dataset "theirs.events" (read-only); query jobs run in "mine"',
    });
  });
});
