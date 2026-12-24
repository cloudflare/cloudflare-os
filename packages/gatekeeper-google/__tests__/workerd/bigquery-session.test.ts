import {describe, expect, it} from "vitest";
import {binding, routes, writes} from "./stored-binding";

const API = "bigquery.googleapis.com/bigquery/v2/projects/mine";
const DATASET = {projectId: "mine", datasetId: "sales"};
const ORDERS = {...DATASET, tableId: "orders"};
const JOB = {projectId: "mine", jobId: "job-1", location: "EU"};

const open = (props: object = {scopedProjectId: "mine"}) => binding("BigQueryGatekeeperImpl", props);
/** A dry run's answer, over the orders table unless `query` says otherwise. */
const estimate = (query: object = {}) =>
  ({statistics: {query: {totalBytesProcessed: "1024", statementType: "SELECT", referencedTables: [ORDERS], ...query}}});
/** Answers a listing page by page, each under the token the one before gave. */
const paged = (...pages: object[]) => ({url}: Request) => {
  const at = Number(new URL(url).searchParams.get("pageToken") ?? 0);
  return Response.json({...pages[at], ...(at + 1 < pages.length ? {nextPageToken: String(at + 1)} : {})});
};

describe("BigQuerySession", () => {
  it("names its project, and offers no action to approve", async () => {
    const bigquery = await open();
    expect(await bigquery.read(["getProject"])).toEqual({projectId: "mine"});
    expect(await bigquery.kinds()).toEqual([]);
  });

  it("lists every page of datasets and tables", async () => {
    routes[`GET ${API}/datasets`] = paged(
      {datasets: [{datasetReference: DATASET, location: "EU", friendlyName: "Sales"}]},
      {datasets: [{datasetReference: {...DATASET, datasetId: "ops"}}]});
    routes[`GET ${API}/datasets/sales/tables`] = paged(
      {tables: [{tableReference: ORDERS, type: "TABLE", creationTime: "1700000000000"}]},
      {tables: [{tableReference: {...DATASET, tableId: "daily"}, type: "VIEW"}]});
    const bigquery = await open();
    expect(await bigquery.read(["listDatasets"])).toEqual(
      [{...DATASET, location: "EU", friendlyName: "Sales"}, {projectId: "mine", datasetId: "ops"}]);
    expect(await bigquery.read(["listTables", "sales"])).toEqual([
      {...ORDERS, type: "TABLE", creationTime: 1_700_000_000_000}, {...DATASET, tableId: "daily", type: "VIEW"},
    ]);
  });

  it("describes a table and its nested columns", async () => {
    routes[`GET ${API}/datasets/sales/tables/orders`] = {
      tableReference: ORDERS, type: "TABLE", numRows: "12", numBytes: "3400",
      schema: {fields: [
        {name: "id", type: "INT64", mode: "REQUIRED"},
        {name: "lines", type: "RECORD", mode: "REPEATED", fields: [{name: "sku", type: "STRING"}]},
      ]},
    };
    expect(await (await open()).read(["describeTable", "orders", "sales"])).toEqual({
      table: {...ORDERS, type: "TABLE", numRows: 12, numBytes: 3400},
      schema: [
        {name: "id", type: "INT64", mode: "REQUIRED"},
        {name: "lines", type: "RECORD", mode: "REPEATED", fields: [{name: "sku", type: "STRING", mode: "NULLABLE"}]},
      ],
    });
  });

  it("estimates a query, then runs it, waits for its job and converts its rows", async () => {
    const fields = [
      {name: "id", type: "INT64"}, {name: "paid", type: "BOOL"}, {name: "note", type: "STRING"},
      {name: "tags", type: "STRING", mode: "REPEATED"},
      {name: "buyer", type: "RECORD", fields: [{name: "vip", type: "BOOLEAN"}]},
    ];
    let polls = 0;
    Object.assign(routes, {
      [`POST ${API}/jobs`]: estimate(),
      [`POST ${API}/queries`]: {jobComplete: false, jobReference: JOB},
      [`GET ${API}/queries/job-1`]: ({url}: Request) => {
        expect(new URL(url).searchParams.get("location")).toBe("EU");
        return Response.json(++polls === 1 ? {jobComplete: false, jobReference: JOB} : {
          jobComplete: true, jobReference: JOB, totalRows: "7", totalBytesProcessed: "2048", cacheHit: true,
          schema: {fields},
          rows: [{f: [{v: "9007199254740993"}, {v: "true"}, {v: null}, {v: [{v: "a"}, {v: "b"}]}, {v: {f: [{v: "false"}]}}]}],
        });
      },
    });
    const SQL = "SELECT * FROM orders WHERE id > @id AND day = @day";
    const params = {id: 5, ratio: 0.5, open: true, name: "x", day: {type: "DATE", value: "2026-01-02"}};
    const result = await (await open()).read(["query", SQL, {defaultDataset: "sales", params, maxResults: 1}]);
    expect(result).toMatchObject({
      rows: [{id: "9007199254740993", paid: true, note: null, tags: ["a", "b"], buyer: {vip: false}}],
      totalRows: 7, bytesProcessed: 2048, cacheHit: true, jobId: "job-1",
    });
    expect(polls).toBe(2);
    const asked = {
      query: SQL, useLegacySql: false, defaultDataset: DATASET, parameterMode: "NAMED",
      queryParameters: [["id", "INT64", "5"], ["ratio", "FLOAT64", "0.5"], ["open", "BOOL", "true"],
        ["name", "STRING", "x"], ["day", "DATE", "2026-01-02"]]
        .map(([name, type, value]) => ({name, parameterType: {type}, parameterValue: {value}})),
    };
    expect(writes.map(({body}) => body)).toEqual([
      {configuration: {dryRun: true, query: asked}},
      {...asked, maxResults: 1, maximumBytesBilled: expect.stringMatching(/^\d+$/), timeoutMs: expect.any(Number)},
    ]);
  });

  it("answers a dry run with its estimate alone", async () => {
    routes[`POST ${API}/jobs`] = estimate();
    expect(await (await open()).read(["dryRun", "SELECT 1"]))
      .toMatchObject({bytesProcessed: 1024, referencedTables: ["mine.sales.orders"]});
    expect(writes).toHaveLength(1);
  });

  it.each([
    ["changes data", {}, estimate({statementType: "DELETE", dmlStats: {}}), /DML statements are not allowed/],
    ["defines a table", {}, estimate({statementType: "CREATE_TABLE", ddlOperationPerformed: "CREATE"}), /DDL statements/],
    ["is a script", {}, estimate({statementType: "SCRIPT"}), /Only single-statement read-only SELECT/],
    ["is of no reported type", {}, estimate({statementType: undefined}), /did not report a statement type/],
    ["calls a routine", {}, estimate({referencedRoutines: [{...DATASET, routineId: "f"}]}), /reference routines/],
    ["reads outside the bound dataset", {scopedDatasetId: "ops"}, estimate(), /but this connection is scoped to "mine.ops"/],
    ["would cost more than allowed", {}, estimate({totalBytesProcessed: "9".repeat(15)}), /exceeding the limit/],
    ["BigQuery refuses", {}, {status: {errorResult: {message: "Syntax error"}}}, /dry run failed: Syntax error/],
  ])("runs no query that %s", async (_what, scope, answer, message) => {
    routes[`POST ${API}/jobs`] = answer;
    expect(await (await open({scopedProjectId: "mine", ...scope})).read(["query", "SELECT 1"])).toMatch(message);
    expect(writes).toHaveLength(1);
  });

  it("reports what BigQuery answered a refused read with", async () => {
    routes[`GET ${API}/datasets/gone/tables`] = {refuse: 404, error: {message: "Not found: Dataset gone"}};
    expect(await (await open()).read(["listTables", "gone"])).toMatch(/Not found: Dataset gone \[http=404\]/);
  });
});
