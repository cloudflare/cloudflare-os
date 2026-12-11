import type { RpcStub } from "capnweb";
import { afterAll, beforeAll, expect, it } from "vitest";
import type {
  AdminApi, GadgetClient, FeedbackReportImage, OwnFeedbackReport, Overseer, WorkpieceId,
} from "@gadgets/workshop-shared/api";
import type { Harness } from "../src/harness.js";
import { SCRIPTED_MODEL_ID } from "../src/mock-model.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import { waitFor, waitForIdleChat } from "../src/rpc-client.js";
import {
  addAdminConnection, adminActions, adminApiOf, agentTurn, isRestricted, newMember, newUser,
  newWorkspace, observationTitles, OWNER, pendingActions, startAdminHarness, TAGS, turnModels,
  type AdminConnection, type Suite, type SuiteUser,
} from "./admin-gatekeeper-harness.js";

// The admin connection and the deployment's feedback reports: an agent's writes to a report, which
// wait in its workspace as actions (a reply for a person, the others for a person or a rule), and
// a gadget's watcher, called with each report filed and each write to one.
//
// Feedback reports are deployment-wide, so this file owns its harness and runs serially.
const models = turnModels();
const network = new NetworkInterceptor({ handlers: [models.handler] });
const scope = new DisposableStack();
let harness: Harness;
let suite: Suite;
let owner: SuiteUser;
let admin: RpcStub<AdminApi>;

beforeAll(async () => {
  network.install();
  harness = await startAdminHarness();
  suite = { harness, models, scope };
  owner = await newUser(suite, OWNER);
  admin = await adminApiOf(suite, owner);
});

afterAll(async () => {
  try {
    scope.dispose();
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

const json = JSON.stringify;

/** A report a fresh member files. */
async function fileReport(prefix: string): Promise<{ reporter: SuiteUser; report: OwnFeedbackReport }> {
  const reporter = await newMember(suite, prefix);
  const report = await reporter.api.submitFeedbackReport(
      { text: "The chart is blank after I add a row.", context: {} });
  return { reporter, report };
}

/** A workspace of the owner with the admin connection. */
async function triageWorkspace(title: string)
    : Promise<{ ws: RpcStub<Overseer>; id: string; connection: AdminConnection }> {
  const { ws, id } = await newWorkspace(suite, owner, title);
  return { ws, id, connection: await addAdminConnection(ws) };
}

const attempt = (name: string, call: string) => `await attempt(${json(name)}, () => ${call});`;

it("holds an agent's reply to a reporter for a person, and writes it once approved, as the " +
    "owner through the connection", async () => {
  const { reporter, report } = await fileReport("replied");
  const { ws, id, connection } = await triageWorkspace("Triage, replies");
  const text = "Which browser are you using?";

  const turn = await agentTurn(owner, ws, attempt("reply",
      `env.ADMIN.addFeedbackReportEntry(${json(report.id)}, ${json(text)}, "public")`), { connection });
  expect(turn.paused()).toBe(true);
  const [card] = await pendingActions(ws, 1);
  expect(card).toMatchObject({ description: {
    title: `Reply to feedback report ${report.id}`, autoApprovable: false,
    actionKind: { tag: TAGS.feedbackReportReply },
  } });
  expect((await admin.getFeedbackReport(report.id)).entries).toEqual([]);

  await ws.approveAction(card!.id);
  expect(await turn.resumed()).toEqual({ reply: { value: null } });
  const [entry] = (await admin.getFeedbackReport(report.id)).entries;
  expect(entry).toMatchObject({
    text, visibility: "public", via: "gatekeeper", agent: { workspaceId: id },
    author: { id: OWNER },
  });
  // The reporter reads that it came through the connection, and nothing of where from.
  const [theirs] = (await reporter.api.getFeedbackReport(report.id)).entries;
  expect(theirs).toMatchObject({ text, via: "gatekeeper" });
  expect(theirs).not.toHaveProperty("agent");
  // Queuing and applying read nothing through the binding, so neither marked the workspace.
  expect(await isRestricted(ws)).toBe(false);
});

it("reads a report's image through the connection byte for byte, observed and unmarked",
    async () => {
  const { reporter, report } = await fileReport("pictured");
  // A PNG's signature and filler, which is all the store reads of an image.
  const bytes = new Uint8Array(64).fill(0x11);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const image = await reporter.api.addFeedbackReportImage(
      report.id, new Response(bytes).body!, bytes.byteLength) as unknown as FeedbackReportImage;
  const { ws, connection } = await triageWorkspace("Triage, images");

  const read = `env.ADMIN.readFeedbackReportImage(${json(report.id)}, ${json(image.id)})`;
  const turn = await agentTurn(owner, ws, attempt("image",
      `(async () => [...new Uint8Array(await new Response(await ${read}).arrayBuffer())])()`),
      { connection });
  expect(await turn.resumed()).toEqual({ image: { value: [...bytes] } });
  expect(await observationTitles(ws)).toContain("Read a feedback report's image");
  expect(await isRestricted(ws)).toBe(false);
});

it("queues an agent's note, status and claim as actions a rule may approve, and labels each",
    async () => {
  const { report } = await fileReport("noted");
  const { ws, id, connection } = await triageWorkspace("Triage, notes");

  const turn = await agentTurn(owner, ws, [
    attempt("note", `env.ADMIN.addFeedbackReportEntry(${json(report.id)}, "Likely the quota bug.", "admins")`),
    attempt("status", `env.ADMIN.setFeedbackReportStatus(${json(report.id)}, "investigating")`),
    attempt("claim", `env.ADMIN.claimFeedbackReport(${json(report.id)})`),
  ].join("\n"), { connection });
  // Each call resolved once its action was queued; the turn waits on their decisions.
  const cards = await pendingActions(ws, 3);
  expect(cards.map(({ description }) => [description.actionKind?.tag, description.autoApprovable]))
      .toEqual([[TAGS.feedbackReportNote, true], [TAGS.feedbackReportStatus, true],
        [TAGS.feedbackReportAssignment, true]]);
  expect((await admin.getFeedbackReport(report.id)).entries).toEqual([]);

  for (const card of cards) await ws.approveAction(card.id);
  expect(await turn.resumed()).toEqual(
      { note: { value: null }, status: { value: null }, claim: { value: null } });
  const read = await admin.getFeedbackReport(report.id);
  expect(read).toMatchObject({ status: "investigating",
    assignee: { id: OWNER, via: "gatekeeper", agent: { workspaceId: id } } });
  expect(read.entries.map(entry => [entry.visibility, entry.via])).toEqual(
      [["admins", "gatekeeper"], ["public", "gatekeeper"], ["admins", "gatekeeper"]]);
});

it("applies a note under a rule after the agent has read the report, and holds a reply for a " +
    "person", async () => {
  const { report } = await fileReport("ruled");
  const { ws, connection } = await triageWorkspace("Triage, rules");
  await ws.setAutoApprovedActionKind(connection.id, {
    tag: TAGS.feedbackReportNote, label: "Write an admins-only note on a feedback report",
  });

  const turn = await agentTurn(owner, ws, [
    attempt("read", `env.ADMIN.getFeedbackReport(${json(report.id)}).then(read => read.id)`),
    attempt("note", `env.ADMIN.addFeedbackReportEntry(${json(report.id)}, "Likely the quota bug.", "admins")`),
    attempt("reply", `env.ADMIN.addFeedbackReportEntry(${json(report.id)}, "Which browser?", "public")`),
  ].join("\n"), { connection });
  // The read is recorded and marks nothing, so the rule still applies the note, with no card.
  const [card] = await pendingActions(ws, 1);
  expect(card!.description.actionKind?.tag).toBe(TAGS.feedbackReportReply);
  expect(await observationTitles(ws)).toEqual(["Read a feedback report"]);
  expect(await isRestricted(ws)).toBe(false);
  const [note] = await adminActions(ws);
  expect(note).toMatchObject({ state: "approved", autoApproved: true,
    description: { actionKind: { tag: TAGS.feedbackReportNote } } });
  expect((await admin.getFeedbackReport(report.id)).entries.map(entry => entry.visibility))
      .toEqual(["admins"]);

  await ws.approveAction(card!.id);
  expect(await turn.resumed()).toEqual(
      { read: { value: report.id }, note: { value: null }, reply: { value: null } });
  expect((await admin.getFeedbackReport(report.id)).entries.map(entry => entry.visibility))
      .toEqual(["admins", "public"]);
});

// A gadget whose watcher records each event it is called with.
const WATCHER_GADGET = `import { DurableObject, RpcTarget, restore } from "cloudflare:workers";
export class Gadget extends DurableObject {
  async [restore](params) {
    if (params.type !== "watcher") throw new TypeError("Unknown restore type: " + params.type);
    return new Watcher(this);
  }
  async watch() { await this.env.ADMIN.watchFeedbackReports(await this.ctx.restore({ type: "watcher" })); }
  async events() { return (await this.ctx.storage.get("events")) ?? []; }
  async record(event) {
    const events = (await this.ctx.storage.get("events")) ?? [];
    await this.ctx.storage.put("events", [...events, event]);
  }
}
class Watcher extends RpcTarget {
  constructor(gadget) { super(); this.gadget = gadget; }
  async feedbackReportEvent(event) { await this.gadget.record(event); }
}`;

type Recorder = { watch(): void; events(): Record<string, unknown>[] };

/** Builds the gadget in `ws`, bound to `connection`, through a scripted build turn. */
async function watcherGadget(ws: RpcStub<Overseer>, connection: AdminConnection)
    : Promise<RpcStub<Recorder>> {
  const gadget: RpcStub<GadgetClient> = await ws.createGadget("WATCHER", undefined, "WATCHER");
  await gadget.bind("ADMIN", connection.id as WorkpieceId);
  const script = owner.models.turn([
    { toolCall: { id: "write-watcher", name: "writeFile", arguments: {
      workpiece: "WATCHER", filename: "server.js", content: WATCHER_GADGET,
    } } },
    { text: "Built." },
  ]);
  const chatId = await ws.newChat(`${script.marker} Build the watcher.`, SCRIPTED_MODEL_ID, "auto");
  await waitFor("the build turn", async () => script.done() || null);
  await waitForIdleChat(ws, chatId);
  const { outcome } = await ws.mergeChanges(chatId);
  if (outcome !== "merged") throw new Error(`The watcher was not merged: ${outcome}`);
  return scope.use(await gadget.connectToGadget() as RpcStub<Recorder>);
}

it("calls a gadget's watcher, once a person enables it, with each report filed and each write " +
    "to one, ids and labels only", async () => {
  const { ws, connection } = await triageWorkspace("Triage, watching");
  const recorder = await watcherGadget(ws, connection);
  await recorder.watch();
  const [hook] = await ws.listHooks();
  expect([hook!.description.title, hook!.enabled])
      .toEqual(["Watch this deployment's feedback reports", false]);
  const { report: before } = await fileReport("unwatched");
  await ws.enableHook(hook!.id);

  const { report } = await fileReport("watched");
  await admin.setFeedbackReportStatus(report.id, "answered");
  const events = await waitFor("two events", async () => {
    const got = await recorder.events();
    return got.length >= 2 ? got : null;
  });
  // Events arrive in no set order.
  expect(events).toHaveLength(2);
  expect(events).toEqual(expect.arrayContaining([
    { kind: "reported", eventId: expect.any(String), reportId: report.id, at: report.filedAt },
    { kind: "changed", eventId: expect.any(String), reportId: report.id, change: "status",
      entryId: expect.any(String), status: "answered", at: expect.any(Date) },
  ]));
  expect(JSON.stringify(events)).not.toContain(report.text);
  expect(JSON.stringify(events)).not.toContain(before.id);
  // Each delivery is recorded in the workspace, and marks nothing, as a read through the binding.
  expect(await observationTitles(ws)).toEqual(Array(2).fill("Receive a feedback report event"));
  expect(await isRestricted(ws)).toBe(false);
});
