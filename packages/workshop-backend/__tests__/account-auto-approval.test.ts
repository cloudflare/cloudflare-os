// Auto-approval rules for always-available connections, and who may approve an action that
// writes the owner's private data. Such a connection is one account of the workspace's owner in
// every workspace they have, so its rules are the owner's: kept with the account in their user
// object, in force in all of their workspaces, set by them alone, and suspended by the deployment
// admin.
//
// Runs against real Overseer, user and AdminSettings Durable Objects. The connection's facet is
// the only fake.

import { describe, expect, it, vi } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { AiChatAuthorInfo, Overseer } from "@gadgets/workshop-shared/api";
import type { ActionDescription, ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import type { AdminSettings } from "../src/admin-settings";
import type { OverseerDurableObject } from "../src/overseer";
import type { UserDurableObject } from "../src/user";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";
import { openFakeOverseer } from "./fixtures";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
    TEST_ADMIN_SETTINGS: DurableObjectNamespace<AdminSettings>;
  }
}

const OWNER: AiChatAuthorInfo = { type: "user", id: "owner@example.com", name: "Owner" };
const BOB: AiChatAuthorInfo = { type: "user", id: "bob@example.com", name: "Bob" };

// The always-available connection, as each workspace records it, and the owner's account behind it.
const CONNECTION = 5;
const ACCOUNT = 0;
const SAVE_KIND: ActionKind = { tag: "memory.save", label: "Save to Memory" };

const SAVE: ActionDescription = {
  title: "Save to Memory", description: "The test saved a fact.", descriptionIsComplete: true,
  implementsRevert: false, autoApprovable: true, actionKind: SAVE_KIND,
};
// An action its author did not mark auto-approvable: a manual gate whatever the rules say.
const GATE: ActionDescription = { ...SAVE, title: "Ask first", autoApprovable: false };

type Workspace = {
  /** Runs `fn` in the workspace, with the real client its owner opened. */
  visit<T>(fn: (impl: any, client: Overseer) => Promise<T>): Promise<T>;
  /** Submits `description` through the connection, as a session of it would. */
  submit(description: ActionDescription): Promise<void>;
  /** The states of the workspace's actions, in id order, as they are now. */
  states(): Promise<string[]>;
  /** states(), once a drain has applied everything that may apply with no person. */
  settledStates(): Promise<string[]>;
};

// An owner with one connected account, and `count` of their workspaces, each holding that account
// as an always-available connection whose facet applies whatever it is asked to.
async function ownerWithWorkspaces(count: number) {
  let user = env.TEST_USER.getByName(crypto.randomUUID());
  await runInDurableObject(user, (instance: any) => {
    instance.storage.profile.put(OWNER);
    instance.storage.connectedAccounts.put({
      id: ACCOUNT,
      account: instance.ctx.exports.FakeGatekeeperAccount({ props: { name: "memory" } }),
      description: { displayName: "Memory", uniqueName: "memory" },
      vendorId: "context",
      autoProvisioned: true,
    });
    instance.storage.nextAccountId.put(ACCOUNT + 1);
  });

  let workspaces: Workspace[] = [];
  for (let i = 0; i < count; i++) {
    let stub = env.TEST_OVERSEER.getByName(crypto.randomUUID());
    await user.newWorkspace(stub.id.toString(), `Workspace ${i}`);
    let client: Overseer | undefined;
    let visit: Workspace["visit"] = fn =>
        runInDurableObject(env.TEST_OVERSEER.get(stub.id), async (instance: OverseerDurableObject) => {
      let impl = (instance as unknown as { impl: any }).impl;
      if (!client) {
        impl.storage.version.put(OVERSEER_STORAGE_VERSION);
        impl.storage.ownerId.put(user.id.toString());
        impl.ownerId = user.id.toString();
        // The workspace would otherwise drop the connection: the fake account declares no
        // singleton for it to be provisioned from.
        impl.ensureAmbientCapsules = async () => {};
        impl.getGatekeeperFacet = async () => ({
          applyAction: async () => {},
          rejectAction: async () => {},
          getAutoApprovableActions: async () => [SAVE_KIND],
        });
        impl.storage.gatekeepers.put({
          id: CONNECTION, resourceTitle: "Memory", class: {},
          creationSpec: { type: "ambient", vendorId: "context", accountId: ACCOUNT },
        });
        client = await instance.open(
            user.id.toString(), OWNER.id, new NativeRpcStub<() => void>(() => {}));
      }
      return fn(impl, client);
    });
    let states = (impl: any) =>
        [...impl.storage.actions.list()].map((record: { state: string }) => record.state);
    workspaces.push({
      visit,
      submit: description =>
          visit(impl => impl.submitAction(CONNECTION, 0, description, { from: "user" })),
      states: () => visit(async impl => states(impl)),
      settledStates: () => visit(async impl => {
        await impl.drainAutoApprovals(CONNECTION);
        return states(impl);
      }),
    });
  }
  return { user, workspaces };
}

// The deployment admin's switch, written where AdminSettings keeps its own state. (Its setter
// also mirrors the config to KV, which this pool does not bind.)
async function setAccountAutoApproval(enabled: boolean): Promise<void> {
  await runInDurableObject(env.TEST_ADMIN_SETTINGS.getByName(""), (instance: any) => {
    instance.storage.adminConfig.put({ accountAutoApproval: enabled });
  });
}

// A member with "build" access who is not the owner. Only who they are is faked: what their
// client does reaches the real workspace, so a call fails only if the workspace refuses it. (The
// fake client writes a few members onto the storage it is given, hence the view of the real one.)
function collaborator(impl: any): Promise<Overseer> {
  let bob = { whoami: async () => BOB, recordSharedWorkspaceOpen: async () => {} };
  return openFakeOverseer(Object.create(impl.storage), {
    ownerId: impl.ownerId, userId: env.TEST_USER.idFromName(BOB.id).toString(),
    impl: {
      users: { idFromString: (id: string) => id, get: () => bob },
      ctx: impl.ctx,
      logger: impl.logger,
      ownerUserDo: () => impl.ownerUserDo(),
      applyPendingAction: impl.applyPendingAction.bind(impl),
      drainAutoApprovals: impl.drainAutoApprovals.bind(impl),
      resumeAgentAfterDecision: impl.resumeAgentAfterDecision.bind(impl),
      workspaceAutoApprovals: impl.workspaceAutoApprovals.bind(impl),
      accountAutoApprovals: impl.accountAutoApprovals.bind(impl),
    },
  });
}

describe("a rule for an always-available connection", () => {
  it("is the owner's: set in one workspace, it applies and is listed in another", async () => {
    let { workspaces: [first, second] } = await ownerWithWorkspaces(2);

    await second.submit(SAVE);
    expect(await second.settledStates()).toEqual(["pending"]);

    // A client can send more than a kind has. Only the kind is kept.
    let padded = { ...SAVE_KIND, more: "not part of a kind" };
    await first.visit((_, client) => client.setAutoApprovedActionKind(CONNECTION, padded));

    // Enabling the owner's rule drains the pending save in the other workspace right away,
    // without needing a second submit there.
    await vi.waitFor(async () => expect(await second.states()).toEqual(["approved"]));
    await second.submit(SAVE);
    await vi.waitFor(async () => expect(await second.states()).toEqual(["approved", "approved"]));
    await second.visit(async (impl, client) => {
      // Applied under the owner's authority, though nobody in this workspace set a rule. The log
      // says whose rule such an action falls under.
      expect((await client.listActions()).entries).toEqual([1, 0].map(id => expect.objectContaining(
          { id, autoApproved: true, resolvedBy: OWNER, alwaysAvailable: true })));
      expect([...impl.storage.autoApproveTags.list()]).toEqual([]);
      expect(await client.listAutoApprovedActionKinds())
          .toEqual([{ gatekeeperId: CONNECTION, actionKind: SAVE_KIND, alwaysAvailable: true }]);
      expect(await client.listPreApprovableActions()).toEqual([expect.objectContaining({
        gatekeeperId: CONNECTION, actionKind: SAVE_KIND, alreadyEnabled: true, alwaysAvailable: true,
      })]);

      await client.removeAutoApprovedActionKind(CONNECTION, SAVE_KIND.tag);
    });

    await first.submit(SAVE);
    expect(await first.settledStates()).toEqual(["pending"]);
    await first.visit(async (_, client) => {
      expect(await client.listAutoApprovedActionKinds()).toEqual([]);
      expect(await client.listPreApprovableActions())
          .toEqual([expect.objectContaining({ alreadyEnabled: false, alwaysAvailable: true })]);
    });
  });

  it("is never a workspace rule, even one stored for the connection", async () => {
    let { workspaces: [workspace] } = await ownerWithWorkspaces(1);
    await workspace.visit(async (impl, client) => {
      impl.storage.autoApproveTags.put(
          { gatekeeperId: CONNECTION, actionKind: SAVE_KIND, enabledBy: BOB });
      // Nothing reads the stored rule, so nothing lists it.
      expect(await client.listAutoApprovedActionKinds()).toEqual([]);
    });

    await workspace.submit(SAVE);
    expect(await workspace.settledStates()).toEqual(["pending"]);
  });

  it("can be set and removed by the owner only", async () => {
    let { workspaces: [workspace] } = await ownerWithWorkspaces(1);
    await workspace.visit(async (impl, owner) => {
      let bob = await collaborator(impl);
      await expect(bob.setAutoApprovedActionKind(CONNECTION, SAVE_KIND)).rejects.toThrow();
      expect(await owner.listAutoApprovedActionKinds()).toEqual([]);

      await owner.setAutoApprovedActionKind(CONNECTION, SAVE_KIND);
      await expect(bob.removeAutoApprovedActionKind(CONNECTION, SAVE_KIND.tag)).rejects.toThrow();
      let rule = { gatekeeperId: CONNECTION, actionKind: SAVE_KIND, alwaysAvailable: true };
      expect(await bob.listAutoApprovedActionKinds()).toEqual([rule]);

      // A rule for an ordinary connection stays any member's to set.
      impl.storage.gatekeepers.put({ id: CONNECTION + 1, resourceTitle: "Docs", class: {} });
      await bob.setAutoApprovedActionKind(CONNECTION + 1, SAVE_KIND);
      expect(await owner.listAutoApprovedActionKinds())
          .toEqual([{ gatekeeperId: CONNECTION + 1, actionKind: SAVE_KIND }, rule]);
    });
  });

  it("stops applying while the admin suspends account rules, for a save already queued too",
      async () => {
    let { workspaces: [workspace] } = await ownerWithWorkspaces(1);
    await workspace.visit((_, client) => client.setAutoApprovedActionKind(CONNECTION, SAVE_KIND));
    try {
      // The save waits behind a manual gate, with its rule in force.
      await workspace.submit(GATE);
      await workspace.submit(SAVE);
      expect(await workspace.settledStates()).toEqual(["pending", "pending"]);

      await setAccountAutoApproval(false);
      await workspace.visit((_, client) => client.approveAction(0));
      expect(await workspace.settledStates()).toEqual(["approved", "pending"]);

      // The rule was kept, and applies again once the admin lets it.
      await setAccountAutoApproval(true);
      expect(await workspace.settledStates()).toEqual(["approved", "approved"]);
    } finally {
      await setAccountAutoApproval(true);
    }
  });

  it("applies nothing once the workspace has read restricted data", async () => {
    let { workspaces: [workspace] } = await ownerWithWorkspaces(1);
    await workspace.visit(async (impl, client) => {
      await client.setAutoApprovedActionKind(CONNECTION, SAVE_KIND);
      impl.storage.containsRestrictedData.put(true);
    });

    await workspace.submit(SAVE);
    expect(await workspace.settledStates()).toEqual(["pending"]);
  });
});

describe("an action that writes the owner's private data", () => {
  it("is approved by the owner only", async () => {
    let { workspaces: [workspace] } = await ownerWithWorkspaces(1);
    await workspace.submit({ ...SAVE, ownerPrivate: true });
    await workspace.submit(GATE);

    await workspace.visit(async (impl, owner) => {
      let bob = await collaborator(impl);
      await expect(bob.approveAction(0)).rejects.toThrow();
      expect(impl.storage.actions.get(0)).toMatchObject({ state: "pending" });
      // Any other action is still a member's to approve.
      await bob.approveAction(1);
      expect(impl.storage.actions.get(1)).toMatchObject({ state: "approved", resolvedBy: BOB });

      await owner.approveAction(0);
      expect(impl.storage.actions.get(0)).toMatchObject({ state: "approved", resolvedBy: OWNER });
    });
  });
});
