// Who created a connection (GatekeeperRecord.createdBy): the member whose session made it, or the
// initiator of the agent turn whose tool call created its resource. An ambient capsule, which the
// workspace installs from its owner's singleton accounts, has none. The suite also pins which
// member sessions OverseerImpl.liveSessionCounts() counts, since it holds the one helper that opens
// both an owner's and a collaborator's.
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding). Gatekeeper facets and the
// users' Durable Objects are fakes: a facet whose describe() resolves is all a creation needs.

import { describe, expect, it } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type {
  AiChatAuthorInfo, GatekeeperCreationSpec, Overseer,
} from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { GatekeeperRecord } from "../src/storage-schema/overseer-storage.js";
import { ADMIN_CONFIG_KEY } from "../src/storage-schema/blueprints-kv.js";
// Load the whole backend (the pool's `main`) up front, so its slow load does not count against the
// first test's timeout.
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const OWNER_USER_ID = "owner-user-do";
const COLLABORATOR_USER_ID = "collaborator-user-do";
const OWNER: AiChatAuthorInfo = { type: "user", id: "owner@example.test", name: "Owner" };
const COLLABORATOR: AiChatAuthorInfo = { type: "user", id: "carol@example.test", name: "Carol" };
// A spawned agent's turn is initiated by the gadget that spawned it.
const GADGET: AiChatAuthorInfo = { type: "gadget", id: OWNER.id, name: "Mailer" };
const PROFILES: Record<string, AiChatAuthorInfo> = {
  [OWNER_USER_ID]: OWNER,
  [COLLABORATOR_USER_ID]: COLLABORATOR,
};

const CHAT_ID = 1;
// Another chat of the workspace, with a turn of its own under way.
const OTHER_CHAT_ID = 2;
const ACCOUNT_ID = 7;
const VENDOR_ID = "TestVendor";
const URL_PATTERN = "https://example.com/*";
const CONNECTION_SPEC = {
  type: "gatekeeper" as const,
  vendorId: VENDOR_ID,
  resourceUrl: "https://example.com/doc",
  typeUrlPattern: URL_PATTERN,
};

// A user's Durable Object, as far as creating a connection calls it.
function fakeUser(userId: string) {
  let profile = PROFILES[userId];
  return {
    id: userId,
    whoami: async () => profile,
    getGatekeeperClassFor: async () => ({
      class: {}, vendorId: VENDOR_ID, typeUrlPattern: URL_PATTERN,
    }),
    getChatContext: async () => ({
      profile,
      aiModel: {
        profile: { type: "agent", id: "some-model", name: "Model" },
        config: { provider: "anthropic", model: "some-model", apiToken: "unused" },
      },
    }),
    createResourceGatekeeper: async () => ({
      class: {}, typeUrlPattern: URL_PATTERN,
      action: { title: "Create", description: "Create", implementsRevert: false },
    }),
    recordSharedWorkspaceOpen: async () => {},
  };
}

// A workspace owned by OWNER_USER_ID, with the facets and the users' Durable Objects faked.
async function withImpl(
    fn: (impl: any, instance: OverseerDurableObject) => Promise<void>): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`connection-creator-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject) => {
    let impl = (instance as unknown as { impl: any }).impl;
    impl.ownerId = OWNER_USER_ID;
    impl.users = { idFromString: (id: string) => id, get: fakeUser };
    impl.wrapUserDo = (user: unknown) => user;
    impl.getGatekeeperFacet = () => ({
      describe: async () => ({ title: "Test", url: "https://example.com/doc" }),
    });
    // A real restart would abort the test's Durable Object.
    impl.scheduleAccessRestart = async () => {};
    await fn(impl, instance);
  });
}

// Like withImpl, but also opens the real OverseerClientInterface over the impl, as the owner or as
// a "build" collaborator. The open-time work that is not about the session itself (ambient
// capsules, the deployment directory, the outputs index, observer verification) is stubbed.
async function withClient(
    userId: string,
    fn: (impl: any, client: Overseer, instance: OverseerDurableObject) => Promise<void>,
): Promise<void> {
  await withImpl(async (impl, instance) => {
    impl.ensureAmbientCapsules = async () => {};
    impl.syncDirectory = () => {};
    impl.markListingDirty = () => {};
    impl.authorizeCollaborator = async () => ({ role: "build" });
    // The pool binds no model gatekeeper class, so its ctx.exports has none to mint a model
    // connection from. The facets are fakes, so the class is stored and never instantiated.
    Object.defineProperty(impl.ctx, "exports", { value: Object.create(impl.ctx.exports, {
      LanguageModelGatekeeper: { value: () => ({}) },
    }) });
    let client = await instance.open(
        userId, PROFILES[userId].id, new NativeRpcStub<() => void>(() => {}));
    await fn(impl, client, instance);
  });
}

// The workspace's one connection.
function onlyRecord(impl: any): GatekeeperRecord {
  let records: GatekeeperRecord[] = [...impl.storage.gatekeepers.list()];
  expect(records).toHaveLength(1);
  return records[0];
}

describe("addGatekeeper", () => {
  it("records the creator it is given", () => withImpl(async impl => {
    await impl.addGatekeeper(
        {} as any, CONNECTION_SPEC, OWNER_USER_ID, undefined, undefined, COLLABORATOR);

    expect(onlyRecord(impl).createdBy).toEqual(COLLABORATOR);
  }));

  it("records no creator when it is given none", () => withImpl(async impl => {
    await impl.addGatekeeper({} as any, CONNECTION_SPEC, OWNER_USER_ID);

    expect(onlyRecord(impl)).not.toHaveProperty("createdBy");
  }));
});

// Each way a session creates a connection, with the creationSpec of the record it stores.
const CLIENT_PATHS: [string, GatekeeperCreationSpec, (client: Overseer) => unknown][] = [
  ["newGatekeeper", CONNECTION_SPEC,
    client => client.newGatekeeper(ACCOUNT_ID, CONNECTION_SPEC.resourceUrl)],
  ["newAiModelGatekeeper",
    { type: "aiModel", modelId: "some-model", provider: "anthropic", modelName: "some-model" },
    client => client.newAiModelGatekeeper("some-model")],
  ["newAgentSpawnerGatekeeper",
    { type: "agentSpawner", config: { displayName: "Helper", modelId: null } },
    client => client.newAgentSpawnerGatekeeper({ displayName: "Helper", env: {}, modelId: null })],
];

describe("a connection made in a member's session", () => {
  it.each(CLIENT_PATHS)("%s records the owner in the owner's session",
      (_method, creationSpec, create) => withClient(OWNER_USER_ID, async (impl, client) => {
    await create(client);

    expect(onlyRecord(impl)).toMatchObject({ creationSpec, createdBy: OWNER });
  }));

  it.each(CLIENT_PATHS)("%s records the collaborator in a collaborator's session",
      (_method, creationSpec, create) => withClient(COLLABORATOR_USER_ID, async (impl, client) => {
    await create(client);

    expect(onlyRecord(impl)).toMatchObject({ creationSpec, createdBy: COLLABORATOR });
  }));
});

describe("the admin connection", () => {
  // The pool's ADMINS names neither member, so each case says who is a deployment admin. It binds
  // no BLUEPRINTS namespace either, where the admin config's mirror lives: `config` is what it holds.
  function admins(impl: any, ...profileIds: string[]): void {
    deployment(impl, profileIds, {});
  }
  function deployment(impl: any, profileIds: string[], config: object): void {
    impl.env = { ...impl.env, ADMINS: profileIds, BLUEPRINTS: {
      get: async (key: string) => key === ADMIN_CONFIG_KEY ? JSON.stringify(config) : null,
    } };
  }
  const ONLY_ADMIN_OWNER =
      "Only a workspace owner who is a deployment admin can add the admin connection.";

  it("is made in the owner's session while the owner is a deployment admin", () =>
      withClient(OWNER_USER_ID, async (impl, client) => {
    admins(impl, OWNER.id);
    await client.newAdminGatekeeper();

    expect(onlyRecord(impl)).toMatchObject({ creationSpec: { type: "admin" }, createdBy: OWNER });
  }));

  it("is refused to an owner who is no deployment admin", () =>
      withClient(OWNER_USER_ID, async (impl, client) => {
    admins(impl, COLLABORATOR.id);
    await expect(client.newAdminGatekeeper()).rejects.toThrow(ONLY_ADMIN_OWNER);

    expect([...impl.storage.gatekeepers.list()]).toEqual([]);
  }));

  it("is refused while the deployment has the admin connection turned off", () =>
      withClient(OWNER_USER_ID, async (impl, client) => {
    deployment(impl, [OWNER.id], { disabledGatekeepers: ["deployment-admin"] });
    await expect(client.newAdminGatekeeper())
        .rejects.toThrow("The admin connection is turned off for this deployment.");

    expect([...impl.storage.gatekeepers.list()]).toEqual([]);
  }));

  it("is refused to a collaborator, though they are a deployment admin", () =>
      withClient(COLLABORATOR_USER_ID, async (impl, client) => {
    admins(impl, COLLABORATOR.id, OWNER.id);
    await expect(client.newAdminGatekeeper()).rejects.toThrow(ONLY_ADMIN_OWNER);

    expect([...impl.storage.gatekeepers.list()]).toEqual([]);
  }));

  // An agent's pending request for it in chat CHAT_ID, its turn initiated by `initiator`.
  function requestIt(impl: any, initiatorUserId = OWNER_USER_ID,
                     overrides: Record<string, unknown> = {}): string {
    let requestId = `${CHAT_ID}:admin`;
    impl.storage.chatMeta.put({ id: CHAT_ID, title: "Audit", started: new Date(1),
      lastActive: new Date(1) });
    impl.storage.activeAgents.put({ chatId: CHAT_ID, initiatorUserId, modelId: "some-model",
      initiator: PROFILES[initiatorUserId], callbackInitiated: false });
    impl.storage.chats.put({ chatId: CHAT_ID, sequence: 0, timestamp: new Date(1),
      author: { type: "agent", id: "some-model", name: "Model" }, type: "connectionRequest",
      requestId, vendorId: "deployment-admin", vendorName: "Deployment admin",
      reason: "To read the audit log", state: "pending", bindingName: "ADMIN", ...overrides });
    // The resumed turn is another suite's; the resumptions are recorded.
    impl.resumed = [];
    impl.resumeAgentAfterDecision = (chatId: number, decisionId: string) => {
      impl.resumed.push([chatId, decisionId]);
    };
    return requestId;
  }
  const requestOf = (impl: any, requestId: string) => [...impl.storage.chats.list()]
      .find(message => message.requestId === requestId);

  it("accepts the request it is made for before the restart that adding it schedules", () =>
      withClient(OWNER_USER_ID, async (impl, client, instance) => {
    admins(impl, OWNER.id);
    let requestId = requestIt(impl);
    // A live "build" collaborator's session, which adding the connection severs.
    using _collaborator = await instance.open(COLLABORATOR_USER_ID, COLLABORATOR.id,
        new NativeRpcStub<() => void>(() => {}));
    let atRestart: unknown[] = [];
    impl.scheduleAccessRestart = async () => {
      atRestart.push(structuredClone(requestOf(impl, requestId)));
    };
    // The real resume, which the accept calls.
    delete impl.resumeAgentAfterDecision;

    await client.newAdminGatekeeper(requestId);

    let { id } = onlyRecord(impl);
    expect(atRestart).toMatchObject([{ state: "accepted", gatekeeperId: id }]);
    expect(requestOf(impl, requestId)).toMatchObject({ state: "accepted", gatekeeperId: id });
    // Not resumed in this instance, which refuses the connection until the restart, by the accept
    // or any later call: the restarted workspace resumes it.
    impl.resumeAgentAfterDecision(CHAT_ID, requestId);
    expect([...impl.storage.chats.list()].filter(message => message.type === "agentNudge"))
        .toEqual([]);
    expect(impl.storage.chatMeta.get(CHAT_ID).activeAgent).toBeUndefined();
  }));

  it("resumes the request's turn at once when adding it restarts nothing", () =>
      withClient(OWNER_USER_ID, async (impl, client) => {
    admins(impl, OWNER.id);
    let requestId = requestIt(impl);
    await client.newAdminGatekeeper(requestId);

    expect(requestOf(impl, requestId)).toMatchObject({ state: "accepted" });
    expect(impl.resumed).toEqual([[CHAT_ID, requestId]]);
  }));

  it.each([
    ["is no longer pending", OWNER_USER_ID, { state: "denied" }, "is not pending"],
    ["is for another connection", OWNER_USER_ID, { vendorId: VENDOR_ID },
      "not for the admin connection"],
    ["was made by a turn no deployment admin started", COLLABORATOR_USER_ID, {},
      "started by someone who is not a deployment admin"],
  ])("is refused, and nothing made, for a request that %s",
      (_case, initiator, overrides, refusal) => withClient(OWNER_USER_ID, async (impl, client) => {
    admins(impl, OWNER.id);
    let requestId = requestIt(impl, initiator, overrides);
    await expect(client.newAdminGatekeeper(requestId)).rejects.toThrow(refusal);

    expect([...impl.storage.gatekeepers.list()]).toEqual([]);
  }));

  it("answers its own request only: another connection cannot accept it", () =>
      withClient(OWNER_USER_ID, async (impl, client) => {
    admins(impl, OWNER.id);
    let requestId = requestIt(impl);
    let other = await impl.addGatekeeper({} as any, CONNECTION_SPEC, OWNER_USER_ID);
    await expect(client.acceptConnectionRequest(requestId, { gatekeeperId: await other.getId() }))
        .rejects.toThrow("A request for the admin connection can only be accepted with it.");

    expect(requestOf(impl, requestId)).toMatchObject({ state: "pending" });
  }));

  it("is removed again when its request is settled while it is made", () =>
      withClient(OWNER_USER_ID, async (impl, client) => {
    admins(impl, OWNER.id);
    let requestId = requestIt(impl);
    impl.getGatekeeperFacet = () => ({ describe: async () => {
      impl.storage.chats.put({ ...requestOf(impl, requestId), state: "denied" });
      return { title: "Deployment admin", url: "http://deployment-admin.local/" };
    } });
    await expect(client.newAdminGatekeeper(requestId)).rejects.toThrow("is not pending");

    expect([...impl.storage.gatekeepers.list()]).toEqual([]);
  }));
});

describe("a member's session in the live-session counts", () => {
  it("does not count the owner's", () => withClient(OWNER_USER_ID, async impl => {
    expect(impl.liveSessionCounts()).toStrictEqual({ build: 0, use: 0 });
  }));

  it("counts a collaborator's by its role", () =>
      withClient(COLLABORATOR_USER_ID, async impl => {
    expect(impl.liveSessionCounts()).toStrictEqual({ build: 1, use: 0 });
  }));
});

describe("an ambient capsule", () => {
  it("records no creator", () => withImpl(async impl => {
    impl.ownerUserDo = () => ({
      listProvidedAccounts: async () => [{
        vendorId: VENDOR_ID, accountId: ACCOUNT_ID,
        description: { singleton: { tsType: "Library" } },
      }],
      getSingletonGatekeeperClass: async () => ({}),
    });

    await impl.ensureAmbientCapsules();

    let record = onlyRecord(impl);
    expect(record.creationSpec).toEqual(
        { type: "ambient", vendorId: VENDOR_ID, accountId: ACCOUNT_ID });
    expect(record).not.toHaveProperty("createdBy");
  }));
});

const RESOURCE_INPUT = {
  vendorId: VENDOR_ID, resourceUrlPattern: URL_PATTERN, title: "Notes", bindingName: "NOTES",
};

// Like withImpl, for createExternalResource(): the creation queues an action for approval, whose
// trace needs a running agent. A collaborator's turn is under way in another chat, so that only
// the turn of the chat that creates the resource can name its creator.
function withResourceImpl(fn: (impl: any) => Promise<void>): Promise<void> {
  return withImpl(async impl => {
    impl.traceAgentActionApproval = () => {};
    impl.storage.activeAgents.put({
      chatId: OTHER_CHAT_ID, initiatorUserId: COLLABORATOR_USER_ID, modelId: "some-model",
      initiator: COLLABORATOR, callbackInitiated: false,
    });
    await fn(impl);
  });
}

describe("a resource an agent creates", () => {
  it.each([OWNER, GADGET])("records the initiator of its turn, a $type",
      initiator => withResourceImpl(async impl => {
    impl.storage.activeAgents.put({
      chatId: CHAT_ID, initiatorUserId: OWNER_USER_ID, modelId: "some-model", initiator,
      callbackInitiated: initiator.type === "gadget",
    });

    await impl.createExternalResource(CHAT_ID, RESOURCE_INPUT);

    expect(onlyRecord(impl)).toMatchObject({ resourceTitle: "Notes", createdBy: initiator });
  }));

  it("records the initiator of a turn cancelled while the resource is minted",
      () => withResourceImpl(async impl => {
    impl.storage.activeAgents.put({
      chatId: CHAT_ID, initiatorUserId: OWNER_USER_ID, modelId: "some-model", initiator: OWNER,
      callbackInitiated: false,
    });
    // The owner's Durable Object, answering only once the turn's record is gone, as cancelAgent()
    // leaves it.
    impl.users = { ...impl.users, get: (userId: string) => {
      let user = fakeUser(userId);
      return { ...user, createResourceGatekeeper: async () => {
        impl.storage.activeAgents.delete(CHAT_ID);
        return user.createResourceGatekeeper();
      } };
    } };

    await impl.createExternalResource(CHAT_ID, RESOURCE_INPUT);

    expect(impl.storage.activeAgents.get(CHAT_ID)).toBeUndefined();
    expect(onlyRecord(impl)).toMatchObject({ resourceTitle: "Notes", createdBy: OWNER });
  }));

  it("records no creator when its turn has no record", () => withResourceImpl(async impl => {
    await impl.createExternalResource(CHAT_ID, RESOURCE_INPUT);

    let record = onlyRecord(impl);
    expect(record.resourceTitle).toBe("Notes");
    expect(record).not.toHaveProperty("createdBy");
  }));
});
