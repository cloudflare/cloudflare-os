// The `ownerPrivate` rule: a read or an action a gatekeeper marks private to the workspace's
// owner is allowed only for a chat a person started, on a turn a person started, in a workspace
// nobody else can open. An allowed read marks the chat and latches the workspace; a refusal
// leaves no trace.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding) opened by its owner; the
// owner's user object and the gatekeeper facet are the only fakes.

import { describe, expect, it, vi } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type {
  AgentSpawnerConfig, AiChatAuthorInfo, AiChatMetadata, Overseer, WorkspaceMetadata,
} from "@gadgets/workshop-shared/api";
import type { ActionDescription, ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { AgentSpawnerBinding } from "../src/agent-spawner-binding";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations";
import type { GatekeeperCaller } from "../src/storage-schema/overseer-storage";
import { openFakeOverseer } from "./fixtures.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const OWNER_USER_ID = "owner-user-do";
const OWNER: AiChatAuthorInfo = { type: "user", id: "owner@example.com", name: "Owner" };
const BOB: AiChatAuthorInfo = { type: "user", id: "bob@example.com", name: "Bob" };
const OWNER_CALLER = { profileId: OWNER.id, isOwner: true };

// The chat a person started, and the connection the private data is read through.
const CHAT = 1;
const CONNECTION = 1;

const READ: ObservationDescription = {
  title: "Read private data", description: "The test read private data.", ownerPrivate: true,
};
const SAVE: ActionDescription = {
  title: "Save private data", description: "The test saved private data.", ownerPrivate: true,
  descriptionIsComplete: true, implementsRevert: false, autoApprovable: true,
  actionKind: { tag: "memory.save", label: "Save to Memory" },
};

// A workspace owned by OWNER_USER_ID, its users faked, with the real client opened as the owner:
// one connection, and one chat a person started whose turn that person's message started.
async function withWorkspace(fn: (impl: any, client: Overseer) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`owner-private-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as { impl: any }).impl;
    impl.storage.version.put(OVERSEER_STORAGE_VERSION);
    impl.ownerId = OWNER_USER_ID;
    impl.users = {
      idFromString: (id: string) => id,
      idFromName: (name: string) => name,
      get: () => ({
        id: OWNER_USER_ID, whoami: async () => OWNER, messageArrived: async () => {},
        getChatContext: async () => ({ profile: OWNER }), recordSharedWorkspaceOpen: async () => {},
        // Whoever the owner invites has an account.
        whoamiIfExists: async () => BOB,
      }),
    };
    impl.wrapUserDo = (user: unknown) => user;
    impl.ensureAmbientCapsules = async () => {};
    impl.syncDirectory = () => {};
    impl.markListingDirty = () => {};
    let client = await instance.open(OWNER_USER_ID, OWNER.id, new NativeRpcStub<() => void>(() => {}));
    impl.storage.gatekeepers.put({ id: CONNECTION, resourceTitle: "Connection", class: {} });
    seedChat(impl, CHAT);
    seedTurn(impl, CHAT);
    await fn(impl, client);
  });
}

function seedChat(impl: any, id: number): void {
  impl.storage.chatMeta.put(
      { id, title: `Chat ${id}`, started: new Date(id), lastActive: new Date(id) });
}

function seedTurn(impl: any, chatId: number, callbackInitiated = false): void {
  impl.storage.activeAgents.put({
    chatId, initiatorUserId: OWNER_USER_ID, modelId: "model", initiator: OWNER, callbackInitiated,
  });
}

// What a refusal must leave as it was: the action log, the next action id, and both marks.
function trace(impl: any) {
  return {
    records: [...impl.storage.actions.list()].length,
    nextActionId: impl.storage.nextActionId.get(),
    workspace: impl.storage.ownerPrivateData.get(),
    chats: [...impl.storage.chatMeta.list()]
        .filter((meta: AiChatMetadata) => meta.holdsOwnerPrivateData).map(({ id }) => id),
  };
}

// The one sentence every refusal is, read off a caller the rule always refuses.
function refusal(impl: any): string {
  let sentence = impl.ownerPrivateRefusal({ from: "hook" }, "read");
  expect(sentence).toEqual(expect.any(String));
  return sentence;
}

// Checks that the private read and the private action are each refused for `caller`, in that
// sentence, and leave no trace. `executionId` is the code execution that opened an agent's
// session, which a session of the Workshop's own has none of.
async function expectRefused(
    impl: any, caller: GatekeeperCaller, executionId?: string): Promise<void> {
  let before = trace(impl);
  let read = await impl.authorizeObservation(CONNECTION, READ, caller, executionId)
      .catch((error: Error) => error.message);
  expect(read).toBe(refusal(impl));
  expect(trace(impl)).toEqual(before);
  let action = await impl.submitAction(CONNECTION, 0, SAVE, caller, executionId)
      .catch((error: Error) => error.message);
  expect(action).toBe(refusal(impl));
  expect(trace(impl)).toEqual(before);
}

const AGENT: GatekeeperCaller = { from: "agent", chatId: CHAT };

describe("an ownerPrivate read", () => {
  it("marks the chat and the workspace, and both marks outlive the connection and the chat",
      () => withWorkspace(async (impl, client) => {
    expect(await client.getMetadata()).not.toHaveProperty("ownerPrivateData", "held");

    await impl.authorizeObservation(CONNECTION, READ, AGENT);
    let records = [...impl.storage.actions.list()];
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ type: "observation", caller: AGENT });
    expect(await client.getChatMetadata(CHAT)).toMatchObject({ holdsOwnerPrivateData: true });
    expect(await client.getMetadata()).toMatchObject({ ownerPrivateData: "held" });

    impl.removeGatekeeper(CONNECTION);
    expect(await client.getChatMetadata(CHAT)).toMatchObject({ holdsOwnerPrivateData: true });
    expect(await client.getMetadata()).toMatchObject({ ownerPrivateData: "held" });

    await client.deleteChat(CHAT);
    expect(await client.getMetadata()).toMatchObject({ ownerPrivateData: "held" });
  }));

  it("is allowed for a slash command a person typed in the chat, and marks it",
      () => withWorkspace(async impl => {
    await impl.authorizeObservation(CONNECTION, READ, { from: "user", chatId: CHAT });
    expect(trace(impl)).toMatchObject({ records: 1, workspace: "held", chats: [CHAT] });
  }));

  it("tells the workspace's and the chat's subscribers about the marks",
      () => withWorkspace(async (impl, client) => {
    let workspace: WorkspaceMetadata[] = [];
    using workspaceCallback = new NativeRpcStub(
        (metadata: WorkspaceMetadata) => { workspace.push(metadata); });
    using _workspace = await client.subscribeToMetadata(workspaceCallback as any);
    let chats: AiChatMetadata[] = [];
    using chatSubscriber = new NativeRpcStub({
      onRpcBroken: () => {},
      streamGeneration: async () => {},
      metadata: async (metadata: AiChatMetadata) => { chats.push(metadata); },
    } as any);
    using _chat = await client.subscribeToChat(chatSubscriber as any);

    await impl.authorizeObservation(CONNECTION, READ, AGENT);
    await vi.waitFor(() => {
      expect(workspace.at(-1)).toMatchObject({ ownerPrivateData: "held" });
      expect(chats.at(-1)).toMatchObject({ id: CHAT, holdsOwnerPrivateData: true });
    });

    // A subscription opened afterwards starts from the mark.
    let later: WorkspaceMetadata[] = [];
    using laterCallback = new NativeRpcStub((metadata: WorkspaceMetadata) => { later.push(metadata); });
    using _later = await client.subscribeToMetadata(laterCallback as any);
    await vi.waitFor(() => expect(later[0]).toMatchObject({ ownerPrivateData: "held" }));
  }));

  it("is decided again when it commits, after the checks before it awaited",
      () => withWorkspace(async impl => {
    // Mallory holds an observer record but no access, so naming her tears her record down
    // through the gatekeeper: an await between the first decision and the commit.
    impl.storage.observers.put({
      profileId: "mallory", observerId: "obs-m", accountChoices: { [CONNECTION]: { accountId: 10 } },
    });
    let parked = Promise.withResolvers<void>();
    let teardownStarted = Promise.withResolvers<void>();
    impl.getGatekeeperFacet = () => ({
      removeObserver: async () => { teardownStarted.resolve(); await parked.promise; },
    });
    let before = trace(impl);

    let read = impl.authorizeObservation(
        CONNECTION, { ...READ, excludeObservers: ["obs-m"] }, AGENT);
    await teardownStarted.promise;
    await (await impl.getSharingManager()).createShareLink({ caller: OWNER_CALLER, grant: "workspace" });
    parked.resolve();

    await expect(read).rejects.toThrow(refusal(impl));
    expect(trace(impl)).toEqual(before);
  }));
});

describe("an ownerPrivate action", () => {
  it("is queued without marking the chat or the workspace", () => withWorkspace(async impl => {
    await impl.submitAction(CONNECTION, 0, SAVE, AGENT);
    expect(trace(impl)).toMatchObject({ records: 1, chats: [] });
    expect(impl.storage.ownerPrivateData.get()).toBeUndefined();
  }));

  it("may come from a person's session outside any chat, which a read may not",
      () => withWorkspace(async impl => {
    let before = trace(impl);
    await expect(impl.authorizeObservation(CONNECTION, READ, { from: "user" })).rejects.toThrow();
    expect(trace(impl)).toEqual(before);

    await impl.submitAction(CONNECTION, 0, SAVE, { from: "user" });
    expect(trace(impl)).toMatchObject({ records: 1, chats: [] });
  }));
});

describe("an ownerPrivate read and action are both refused, leaving no trace", () => {
  it("while a collaborator has access, whatever their role", () => withWorkspace(async impl => {
    impl.storage.gadgets.put({
      type: "gadget", id: 100, title: "Gadget", created: new Date(0), bindingName: "GADGET",
      bindings: {},
    });
    impl.storage.collaborators.put({
      profile: { id: "bob", name: "Bob" },
      addedBy: [{ type: "user", sharer: OWNER.id, created: new Date(), role: "use", gadgetId: 100 }],
    });
    await expectRefused(impl, AGENT);
  }));

  it("while a share link is live, though nobody has redeemed it",
      () => withWorkspace(async impl => {
    let sharing = await impl.getSharingManager();
    let { linkId } = await sharing.createShareLink({ caller: OWNER_CALLER, grant: "workspace" });
    await expectRefused(impl, AGENT);

    // Revoking the link is all it takes: the refusal was the link's alone.
    sharing.revokeShareLink(OWNER_CALLER, linkId, []);
    await impl.authorizeObservation(CONNECTION, READ, AGENT);
    expect(trace(impl)).toMatchObject({ workspace: "held", chats: [CHAT] });
  }));

  it("in a chat an agent spawner started", () => withWorkspace(async impl => {
    let config: Omit<AgentSpawnerConfig, "env"> = { displayName: "Triage", modelId: null };
    let cls = impl.ctx.exports.AgentSpawnerGatekeeper({ props: { config, creatorUserId: OWNER_USER_ID } });
    using spawner = await impl.addGatekeeper(cls, { type: "agentSpawner", config }, OWNER_USER_ID, undefined, {});
    using binding: AgentSpawnerBinding = await impl.startGatekeeperSession(
        { type: "gatekeeper", id: await spawner.getId() }, AGENT);
    await binding.spawn("Run", "Do the task.");
    let run = [...impl.storage.chatMeta.list()].find((meta: AiChatMetadata) => meta.title === "Run");
    seedTurn(impl, run.id);

    await expectRefused(impl, { from: "agent", chatId: run.id });
    await expectRefused(impl, { from: "user", chatId: run.id });
  }));

  it("on a turn a gadget's callback started", () => withWorkspace(async impl => {
    seedTurn(impl, CHAT, true);
    await expectRefused(impl, AGENT);
  }));

  it("for an agent's session kept after its turn ended, or after its chat was deleted",
      () => withWorkspace(async (impl, client) => {
    impl.storage.activeAgents.delete(CHAT);
    await expectRefused(impl, AGENT);

    await client.deleteChat(CHAT);
    seedTurn(impl, CHAT);
    await expectRefused(impl, AGENT);
  }));

  it("for a session the agent's code opened in an earlier turn, whoever started the turn now",
      () => withWorkspace(async impl => {
    // The chat's turn is running and a person started it. The code that opened the session is
    // not running: a gadget kept the session and calls it now.
    await expectRefused(impl, AGENT, "an-earlier-execution");
  }));

  it("while someone else still has the workspace open, though they have no access left",
      () => withWorkspace(async impl => {
    // Someone the owner removed keeps their session until the restart that ends it.
    impl.joinSession({ kind: "build", profileId: BOB.id });
    await expectRefused(impl, AGENT);
    await expectRefused(impl, { from: "user", chatId: CHAT });
    await expectRefused(impl, { from: "user" });
  }));

  it("on a turn someone else started, which is still running after they lost their access",
      () => withWorkspace(async impl => {
    // Its model is the one they chose. Nobody else can open the workspace now, and none has it
    // open.
    impl.storage.activeAgents.put({
      chatId: CHAT, initiatorUserId: "bob-user-do", modelId: "model", initiator: BOB,
      callbackInitiated: false,
    });
    await expectRefused(impl, AGENT);
  }));

  it("for a gadget and for a hook", () => withWorkspace(async impl => {
    await expectRefused(impl, { from: "gadget", chatId: CHAT, gadgetId: 100 });
    await expectRefused(impl, { from: "hook", gadgetId: 100 });
  }));

  it("in a run recorded before runs named their spawner by id", () => withWorkspace(async impl => {
    impl.storage.chatMeta.put({
      id: 2, title: "Legacy run", started: new Date(2), lastActive: new Date(2),
      spawnerName: "Triage",
    });
    seedTurn(impl, 2);
    await expectRefused(impl, { from: "agent", chatId: 2 });
  }));

  it("before any other check of the read runs", () => withWorkspace(async impl => {
    // Naming Mallory, who has an observer record and no access, would tear the record down
    // through the gatekeeper.
    impl.storage.observers.put({
      profileId: "mallory", observerId: "obs-m", accountChoices: { [CONNECTION]: { accountId: 10 } },
    });
    let asked = false;
    impl.getGatekeeperFacet = () => {
      asked = true;
      return { removeObserver: async () => {} };
    };

    let read = await impl.authorizeObservation(
        CONNECTION, { ...READ, excludeObservers: ["obs-m"] }, { from: "hook" })
        .catch((error: Error) => error.message);
    expect(read).toBe(refusal(impl));
    expect(asked).toBe(false);
    expect(impl.storage.observers.get("mallory")).toBeDefined();
  }));
});

describe("who counts as having access", () => {
  it("leaves out a collaborator record with no live path from the owner",
      () => withWorkspace(async impl => {
    // Carol was added by Bob, whom the owner has since removed: her record stays, and grants
    // nothing.
    impl.storage.collaborators.put({ profile: { id: "bob", name: "Bob" }, addedBy: [] });
    impl.storage.collaborators.put({
      profile: { id: "carol", name: "Carol" },
      addedBy: [{ type: "user", sharer: "bob", created: new Date(), role: "build" }],
    });

    await impl.authorizeObservation(CONNECTION, READ, AGENT);
    expect(trace(impl)).toMatchObject({ workspace: "held", chats: [CHAT] });
  }));
});

describe("a workspace that holds the owner's private data", () => {
  it("gives nobody build until the owner discloses, and holds again once a chat is given more",
      () => withWorkspace(async (impl, client) => {
    impl.storage.gadgets.put({
      type: "gadget", id: 100, title: "Gadget", created: new Date(0), bindingName: "GADGET",
      bindings: {},
    });
    await impl.authorizeObservation(CONNECTION, READ, AGENT);

    await expect(client.addCollaborator(BOB.id, "workspace")).rejects.toThrow();
    await expect(client.createShareLink("workspace")).rejects.toThrow();
    expect(await client.listCollaborators()).toEqual([]);
    expect(await client.listShareLinks()).toEqual([]);

    await client.discloseOwnerPrivateData([CHAT]);
    expect(await client.getMetadata()).toMatchObject({ ownerPrivateData: "disclosed" });
    let { linkId } = await client.createShareLink("workspace");
    await client.revokeShareLink(linkId, []);

    // The disclosure covered what the workspace held then, not what a chat is given after it.
    seedChat(impl, 2);
    seedTurn(impl, 2);
    await impl.authorizeObservation(CONNECTION, READ, { from: "agent", chatId: 2 });
    expect(await client.getMetadata()).toMatchObject({ ownerPrivateData: "held" });
    await expect(client.addCollaborator(BOB.id, "workspace")).rejects.toThrow();

    // A gadget can still be shared: its user sees neither the chats nor the action log.
    expect(await client.addCollaborator(BOB.id, { gadgetId: 100 }))
        .toMatchObject({ access: { role: "use", gadgetIds: [100] } });
  }));

  it("is disclosed by the owner only", () => withWorkspace(async (impl, owner) => {
    await impl.authorizeObservation(CONNECTION, READ, AGENT);
    // A member who is not the owner, over a view of the real storage (the fake client writes a
    // few members onto the storage it is given).
    let bob = await openFakeOverseer(Object.create(impl.storage), {
      ownerId: OWNER_USER_ID, userId: "bob-user-do",
      impl: {
        logger: impl.logger,
        users: { idFromString: (id: string) => id, get: () => ({
          whoami: async () => BOB, recordSharedWorkspaceOpen: async () => {},
        }) },
      },
    });

    await expect(bob.discloseOwnerPrivateData([CHAT])).rejects.toThrow();
    expect(await owner.getMetadata()).toMatchObject({ ownerPrivateData: "held" });
  }));

  it("is disclosed only when the owner was shown every chat that holds it",
      () => withWorkspace(async (impl, client) => {
    await impl.authorizeObservation(CONNECTION, READ, AGENT);
    // The owner is shown the first chat. A second chat is given the data before they agree.
    seedChat(impl, 2);
    seedTurn(impl, 2);
    await impl.authorizeObservation(CONNECTION, READ, { from: "agent", chatId: 2 });

    let before = trace(impl);
    await expect(client.discloseOwnerPrivateData([CHAT])).rejects.toThrow();
    expect(trace(impl)).toEqual(before);
    await expect(client.addCollaborator(BOB.id, "workspace")).rejects.toThrow();

    // A chat the owner was shown and has since deleted holds nothing they were not shown.
    await client.deleteChat(CHAT);
    await client.discloseOwnerPrivateData([CHAT, 2]);
    expect(await client.getMetadata()).toMatchObject({ ownerPrivateData: "disclosed" });
  }));
});
