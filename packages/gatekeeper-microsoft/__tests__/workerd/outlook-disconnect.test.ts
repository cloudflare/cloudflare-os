import { describe, expect, it } from "vitest";
import {
  accountStub, facet, FakeGraph, type FakeUser, hooks, json, MALLORY, PHILLIP, SARAH, seedAccount, TENANT, unwrap,
} from "./fake-graph";
import { outlookSubresourceId, tenantSubresourceId } from "../../src/subresources";

/** A second collaborator in the owner's organization, whom Graph denies the mailbox. */
const DAVID: FakeUser = { tid: TENANT, oid: "aaaaaaaa-0000-0000-0000-000000000004", name: "David", upn: "david@contoso.com" };

function failure(outcome: { ok: unknown } | { error: string }): string {
  if (!("error" in outcome)) throw new Error("expected a failure");
  return outcome.error;
}

describe("an Outlook binding whose original connection was removed (#1345)", () => {
  it("admits, through both callbacks, only a same-tenant collaborator whose own Graph probe succeeds", async () => {
    const graph = new FakeGraph().install();
    const owner = await seedAccount(graph, PHILLIP, { scopes: ["https://graph.microsoft.com/User.Read", "https://graph.microsoft.com/Mail.ReadWrite", "https://graph.microsoft.com/Mail.Send", "https://graph.microsoft.com/People.Read"] });
    const reader = await seedAccount(graph, SARAH);
    const denied = await seedAccount(graph, DAVID);
    const foreign = await seedAccount(graph, MALLORY);
    const binding = { userObjectId: owner, scope: { mailbox: { kind: "me" }, access: "read" } } as const;
    const name = facet("disconnected-mail");
    unwrap(await hooks().describe(name, binding));
    // A read recorded before reads reported subresources, so admission runs the legacy history check.
    await hooks().seed(name, binding, `observedUnit:mailbox:${PHILLIP.oid}`, "observed");
    await accountStub(owner).revoke();
    await hooks().restart(name);
    // Each collaborator's probe runs as that collaborator: Sarah can open the mailbox, David cannot.
    graph.on("POST", /\/\$batch$/, ({ user, body }) => {
      expect([SARAH.oid, DAVID.oid]).toContain(user?.oid);
      const requests: { id: string }[] = JSON.parse(body!).requests;
      const status = user?.oid === SARAH.oid ? 200 : 403;
      return json({ responses: requests.map(({ id }) => ({ id, status, body: status === 200 ? { value: [] } : {} })) });
    });

    unwrap(await hooks().addObserver(name, binding, "reader", reader));
    expect(failure(await hooks().addObserver(name, binding, "denied", denied))).toMatch(/can't open in Outlook/);
    expect(failure(await hooks().addObserver(name, binding, "foreign", foreign))).toMatch(/different organization/);

    expect(unwrap(await hooks().verifyObserverAccess(name, binding, { reader, denied, foreign }, [tenantSubresourceId(TENANT)])))
      .toEqual(["reader", "denied"]);
    const mailbox = outlookSubresourceId({ kind: "mailbox", userId: PHILLIP.oid });
    expect(unwrap(await hooks().verifyObserverAccess(name, binding, { reader, denied, foreign }, [mailbox]))).toEqual(["reader"]);
  });
});
