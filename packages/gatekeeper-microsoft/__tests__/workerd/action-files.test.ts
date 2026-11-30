// The bytes a pending action holds, against a fake Graph: only an action still awaiting its outcome
// keeps a file, so the binding's file store is empty once none is left.

import { afterEach, describe, expect, it, vi } from "vitest";
import { expectActionFilesQuiescent } from "../../../gatekeeper-kit/__tests__/action-files-quiescence";
import type { OutlookGatekeeperProps } from "../../src/microsoft-env";
import { FakeGraph, NOTES, SPECS, facet, failure, folderProps, hooks, json, ref, seedAccount, unwrap } from "./fake-graph";
import type { Step } from "./worker";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const STORE = { filePrefix: "files:", allocationPrefix: "fileAllocations:" };
const OUTLOOK_SCOPES = [
  "https://graph.microsoft.com/Mail.ReadWrite", "https://graph.microsoft.com/Mail.Send",
  "https://graph.microsoft.com/People.Read", "https://graph.microsoft.com/User.Read", "openid", "profile", "email",
];

type Submitted = { actionId: number };

describe("a SharePoint upload's bytes", () => {
  async function setup(name: string) {
    const graph = new FakeGraph().install();
    graph.on("GET", /\/content$/, () => new Response("old text\n", { headers: { "content-type": "text/plain" } }));
    const binding = folderProps(await seedAccount(graph));
    const facetName = facet(name);
    const storage = async () => await hooks().storage(facetName, binding) as unknown as [string, unknown][];
    return {
      graph, binding, facetName, storage,
      run: async (steps: Step[]) => await hooks().run(facetName, binding, steps),
      submitted: async () => (await hooks().queueLog(facetName)).submitted as Submitted[],
      files: async () => (await storage()).map(([key]) => key).filter(key => /^files:.*:manifest$/.test(key)),
      expectNoFiles: async () => expectActionFilesQuiescent(await storage(), STORE),
    };
  }

  it("holds an upload's bytes until it is rejected", async () => {
    const t = await setup("sharepoint-reject");
    unwrap(await t.run([["uploadFile", ref(SPECS), "plan.md", "# Plan\n"]]));
    expect(await t.files()).toHaveLength(1);

    unwrap(await hooks().rejectAction(t.facetName, t.binding, (await t.submitted())[0].actionId));

    await t.expectNoFiles();
  });

  it("lets an upload's bytes go once SharePoint has them", async () => {
    const t = await setup("sharepoint-apply");
    t.graph.on("PUT", /plan\.md:\/content/, () =>
      json({ ...t.graph.items.get(NOTES), id: "01PLAN00000000000000000000000000", name: "plan.md" }, { status: 201 }));
    unwrap(await t.run([["uploadFile", ref(SPECS), "plan.md", "# Plan\n"]]));

    unwrap(await hooks().applyAction(t.facetName, t.binding, (await t.submitted())[0].actionId));

    expect(t.graph.count("PUT", /plan\.md:\/content/)).toBe(1);
    await t.expectNoFiles();
  });

  it.each([
    ["an upload", ["uploadFile", ref(SPECS), "plan.md", "# Plan\n"]],
    ["a replacement", ["replaceFile", ref(NOTES), "new text\n"]],
  ] satisfies [string, Step][])("lets go of the bytes of %s the approval queue never received", async (_what, step) => {
    const t = await setup("sharepoint-refused");
    await hooks().refuseSubmissions(t.facetName, true);

    expect(failure(await t.run([step]))).toMatch(/refused this action/);

    await t.expectNoFiles();
  });

  it("sweeps a file no waiting action names once it is an hour old, and spares one that an action names", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup("sharepoint-sweep");
    unwrap(await t.run([["uploadFile", ref(SPECS), "lost.md", "lost"]]));
    const [orphaned] = await t.files();
    unwrap(await t.run([["uploadFile", ref(SPECS), "kept.md", "kept"]]));
    const [lost, kept] = await t.submitted();
    // A file whose action left no record, as a staging cut short before its record landed would.
    const record = `sp:action:${lost.actionId}`;
    expect((await t.storage()).map(([key]) => key)).toContain(record);
    await hooks().deleteStorage(t.facetName, t.binding, record);

    vi.setSystemTime(Date.now() + 61 * 60 * 1000);
    unwrap(await t.run([["uploadFile", ref(SPECS), "new.md", "new"]]));

    const held = await t.files();
    expect(held).toHaveLength(2);
    expect(held).not.toContain(orphaned);
    unwrap(await hooks().rejectAction(t.facetName, t.binding, kept.actionId));
    expect(await t.files()).toHaveLength(1);
  });
});

describe("an Outlook message's attachments", () => {
  async function setup(name: string) {
    const graph = new FakeGraph().install();
    const userObjectId = await seedAccount(graph, undefined, { scopes: OUTLOOK_SCOPES });
    const binding: OutlookGatekeeperProps = { userObjectId, scope: { mailbox: { kind: "me" }, access: "send" } };
    const facetName = facet(name);
    const storage = async () => await hooks().storage(facetName, binding) as unknown as [string, unknown][];
    return {
      graph, binding, facetName, storage,
      run: async (steps: Step[]) => await hooks().run(facetName, binding, steps),
      submitted: async () => (await hooks().queueLog(facetName)).submitted as Submitted[],
      files: async () => (await storage()).map(([key]) => key).filter(key => /^files:.*:manifest$/.test(key)),
      expectNoFiles: async () => expectActionFilesQuiescent(await storage(), STORE),
    };
  }
  const message = (...contents: string[]) => ({
    to: ["sarah@contoso.com"], subject: "Numbers", body: "Attached.",
    attachments: contents.map((content, index) => ({ name: `file-${index}.txt`, content })),
  });

  it("holds a draft's attachments until it is rejected", async () => {
    const t = await setup("outlook-reject");
    unwrap(await t.run([["createDraft", message("one", "two")]]));
    expect(await t.files()).toHaveLength(2);

    unwrap(await hooks().rejectAction(t.facetName, t.binding, (await t.submitted())[0].actionId));

    await t.expectNoFiles();
  });

  it("lets a draft's attachments go once Outlook has them", async () => {
    const t = await setup("outlook-apply");
    const attached: string[] = [];
    t.graph.on("POST", /\/me\/messages$/, () => json({ id: "AAMkDraft0001" }, { status: 201 }));
    t.graph.on("POST", /\/me\/messages\/AAMkDraft0001\/attachments$/, request => {
      attached.push((JSON.parse(request.body!) as { name: string }).name);
      return json({ id: `AAMkAtt${attached.length}` }, { status: 201 });
    });
    t.graph.on("GET", /\/me\/messages\/AAMkDraft0001/, () => json({ id: "AAMkDraft0001", changeKey: "k1" }));
    unwrap(await t.run([["createDraft", message("one", "two")]]));

    unwrap(await hooks().applyAction(t.facetName, t.binding, (await t.submitted())[0].actionId));

    expect(attached).toEqual(["file-0.txt", "file-1.txt"]);
    await t.expectNoFiles();
  });

  it.each(["createDraft", "sendMail"])("lets go of the attachments of a %s the approval queue never received", async method => {
    const t = await setup(`outlook-refused-${method}`);
    t.graph.on("GET", /\/organization/, () => json({ value: [{ verifiedDomains: [{ name: "contoso.com" }] }] }));
    await hooks().refuseSubmissions(t.facetName, true);

    // To the mailbox's own address, which a send looks up nothing else about.
    expect(failure(await t.run([[method, { ...message("one", "two"), to: ["phillip@contoso.com"] }]])))
      .toMatch(/refused this action/);

    await t.expectNoFiles();
  });

  it("lets go of the attachments of a draft edit the approval queue never received", async () => {
    const t = await setup("outlook-refused-update");
    const draft = unwrap<{ id: string }>(await t.run([["createDraft", message()]]));
    await hooks().refuseSubmissions(t.facetName, true);

    expect(failure(await t.run([["updateDraft", draft.id, { attachments: message("one").attachments }]])))
      .toMatch(/refused this action/);

    await t.expectNoFiles();
  });

  it("lets go of a message's earlier attachments when a later one cannot be captured", async () => {
    const t = await setup("outlook-capture");
    await hooks().failCapture(t.facetName, t.binding, 2);

    expect(failure(await t.run([["createDraft", message("one", "two", "three")]]))).toMatch(/file capture failed/);

    expect(await t.submitted()).toEqual([]);
    await t.expectNoFiles();
  });

  it("sweeps a file no waiting action names once it is an hour old, and spares one that an action names", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = await setup("outlook-sweep");
    unwrap(await t.run([["createDraft", message("lost")]]));
    const [orphaned] = await t.files();
    unwrap(await t.run([["createDraft", message("kept")]]));
    const [lost, kept] = await t.submitted();
    // A file whose action left no record, as a staging cut short before its record landed would.
    const record = `outlook:action:${lost.actionId}`;
    expect((await t.storage()).map(([key]) => key)).toContain(record);
    await hooks().deleteStorage(t.facetName, t.binding, record);

    vi.setSystemTime(Date.now() + 61 * 60 * 1000);
    unwrap(await t.run([["createDraft", message("new")]]));

    const held = await t.files();
    expect(held).toHaveLength(2);
    expect(held).not.toContain(orphaned);
    unwrap(await hooks().rejectAction(t.facetName, t.binding, kept.actionId));
    expect(await t.files()).toHaveLength(1);
  });
});
