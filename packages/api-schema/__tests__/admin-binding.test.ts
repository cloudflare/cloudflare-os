// The admin connection's binding as the generator extracts it from `AdminBinding` in
// workshop-shared's api.ts, and the declarations it writes for the backend to serve.

import { describe, expect, test } from "vitest";
import { extractSchema } from "../src/extract.ts";
import type { ApiShape, Schema } from "../src/schema.ts";
import {
  ADMIN_BINDING_PATH, ADMIN_BINDING_SOURCE, API_SOURCE, renderApiSchema,
} from "../scripts/generate.ts";

const schema: Schema = extractSchema(ADMIN_BINDING_SOURCE);
/** The whole API, which the binding is checked against. */
const full: Schema = extractSchema(API_SOURCE);

/** The shapes directly inside `shape`: a ref's target is not one of them. */
function parts(shape: ApiShape): ApiShape[] {
  switch (shape.kind) {
    case "array": case "set": return [shape.element];
    case "map": return [shape.key, shape.value];
    case "tuple": return [...shape.elements, ...(shape.rest ? [shape.rest] : [])];
    case "object": return [...Object.values(shape.properties), ...(shape.index ? [shape.index] : [])];
    case "union": return shape.branches;
    case "readableStream": case "writableStream": return shape.element ? [shape.element] : [];
    case "function": return [...shape.params.map((param) => param.type), shape.returns];
    default: return [];
  }
}

/** Whether `shape` is, or holds at any depth, one `matches` accepts. Follows each ref once. */
function holds(shape: ApiShape, matches: (shape: ApiShape) => boolean, seen = new Set<string>()): boolean {
  if (matches(shape)) return true;
  if (shape.kind === "ref") {
    if (seen.has(shape.name)) return false;
    seen.add(shape.name);
    return holds(schema.shapes[shape.name]!, matches, seen);
  }
  return parts(shape).some((part) => holds(part, matches, seen));
}

const isCapability = (shape: ApiShape) => shape.kind === "stub" || shape.kind === "function";

/** The calls the binding queues as actions instead of making them. */
const QUEUED = [
  "addFeedbackReportEntry", "claimFeedbackReport", "releaseFeedbackReport", "setFeedbackReportStatus",
  "writeWorkspace",
];

describe("AdminBinding", () => {
  test("is the Admin API's thirteen reads, five queued calls and a watcher, reaching the two views and nothing else", () => {
    const methods = (service: string) => schema.services[service]!.methods.map((method) => method.name);
    expect(schema.entry).toBe("AdminBinding");
    expect(Object.keys(schema.services).toSorted())
      .toEqual(["AdminBinding", "AdminUserView", "AdminWorkspaceView", "FeedbackReportWatcher"]);
    expect(methods("AdminBinding")).toEqual([
      "addFeedbackReportEntry", "claimFeedbackReport", "getAdminAuditStats", "getContentAccessRequest",
      "getFeedbackReport", "getSettings", "inspectUser", "inspectWorkspace", "listAdminAudit",
      "listContentAccessRequests", "listFeedbackReports", "listUsers", "listWorkspaces",
      "readFeedbackReportImage", "releaseFeedbackReport", "setFeedbackReportStatus", "watchFeedbackReports",
      "whoami", "writeWorkspace",
    ]);
    expect(methods("FeedbackReportWatcher")).toEqual(["feedbackReportEvent"]);
    expect(methods("AdminWorkspaceView")).toEqual([
      "describe", "getChat", "getChatState", "getCommitLog", "getDiagnostics", "listActions",
      "listAutoApprovals", "listBlueprints", "listChangedPaths", "listChatAttachments", "listChats",
      "listFiles", "listFilesAtCommit", "listGatekeepers", "listObserverRequirements",
      "listObservers", "listPendingChanges", "listShareLinks", "readChatAttachment", "readFile",
      "readFileAtCommit", "readPendingFile",
    ]);
    expect(methods("AdminUserView")).toEqual([
      "describe", "getDiagnostics", "listBlueprints", "listConnectedAccounts", "listModels",
      "listSessions", "listWorkspaces",
    ]);
  });

  test("keeps each read's signature and doc as AdminApi declares it", () => {
    const api = full.services.AdminApi!;
    for (const method of schema.services.AdminBinding!.methods) {
      if (QUEUED.includes(method.name) || method.name === "watchFeedbackReports") continue;
      expect(method, method.name).toEqual(api.methods.find((candidate) => candidate.name === method.name));
    }
  });

  test("takes each queued call's parameters as AdminApi does, and returns nothing", () => {
    const api = full.services.AdminApi!;
    for (const name of QUEUED) {
      const method = schema.services.AdminBinding!.methods.find((candidate) => candidate.name === name)!;
      const declared = api.methods.find((candidate) => candidate.name === name)!;
      // A claim through the connection takes no report over, so it takes no options.
      expect(method.params, name).toEqual(
          name === "claimFeedbackReport" ? declared.params.slice(0, 1) : declared.params);
      expect(method.returns, name).toEqual({ kind: "void" });
      expect(method.doc, name).not.toEqual(declared.doc);
    }
  });

  test("takes one capability, the watcher, and only the two inspections return one, a view", () => {
    for (const [service, { methods }] of Object.entries(schema.services)) {
      for (const method of methods) {
        for (const param of method.params) {
          const watcher = service === "AdminBinding" && method.name === "watchFeedbackReports";
          expect(holds(param.type, isCapability), `${service}.${method.name}(${param.name})`).toBe(watcher);
        }
        const opens = service === "AdminBinding" && method.name.startsWith("inspect");
        expect(holds(method.returns, isCapability), `${service}.${method.name}`).toBe(opens);
      }
    }
  });

  test("holds no @secret tag at any depth", () => {
    const secret = (doc: { tags?: Record<string, string> } | undefined) =>
      doc?.tags !== undefined && Object.hasOwn(doc.tags, "secret");
    const tagsSecret = (shape: ApiShape) =>
      shape.kind === "object" && Object.values(shape.propertyDocs ?? {}).some(secret);
    for (const [name, shape] of Object.entries(schema.shapes)) {
      expect(secret(shape as { tags?: Record<string, string> }) || holds(shape, tagsSecret), name).toBe(false);
    }
    for (const [service, { methods }] of Object.entries(schema.services)) {
      for (const method of methods) {
        expect(secret(method), `${service}.${method.name}`).toBe(false);
        expect(holds(method.returns, tagsSecret), `${service}.${method.name}`).toBe(false);
      }
    }
  });

  test("is written for the backend as its declarations, its doc first", () => {
    const files = renderApiSchema(full, [], schema);
    const written = files.find((file) => file.path === ADMIN_BINDING_PATH)!.contents;
    expect(written).toMatch(/^\/\*\*\n \* This deployment's Admin API as the admin connection serves it/);
    expect(written).toMatch(/^export interface AdminBinding \{$/m);
    expect(written).not.toMatch(/^export interface AdminApi \{$/m);
    expect(written).not.toMatch(/^\s+(setSiteName|approveContentAccess)\(/m);
    expect(written).toMatch(/^\s+writeWorkspace\(/m);
    expect(renderApiSchema(full).map((file) => file.path)).not.toContain(ADMIN_BINDING_PATH);
  });
});
