// The branch approval model (plans/forking-reality.md):
// accepting a chat applies what staging holds on its connections and then the chat's actions,
// discarding or deleting it rejects them, a chat in Auto is accepted at the end of a turn when all
// of it is auto-approvable, and an awaited action keeps a decision of its own; staged actions apply
// at once unless staging holds them, and gadgets run on a chat's branch when the chat is forked or
// an agent invoked them (plan part 2, "Chat modes"). The gatekeeper facets are plain objects, as in
// apply-actions.test.ts; packages/integration-tests drives real ones and real turns.

import { env, RpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMode } from "@gadgets/workshop-shared/api";
import { diffFiles } from "@gadgets/workshop-shared/code-change";
import type { ApplyActionsResult, BranchView } from "@gadgets/workshop-shared/gatekeeper";
import type { OverseerDurableObject } from "../src/overseer";
import type { UserDurableObject } from "../src/user";
import {
  OVERSEER_STORAGE_VERSION, migrateToHeldStaging,
} from "../src/storage-schema/overseer-migrations";
import {
  chatKeyPrefix, type ActionRecord, type GatekeeperCaller,
} from "../src/storage-schema/overseer-storage";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

type Impl = OverseerDurableObject["impl"];

const GK = 7;
const SPEC = {type: "gatekeeper", vendorId: "testvendor", typeUrlPattern: "https://*"} as const;
const USER = {type: "user" as const, id: "approver", name: "Approver"};
const CAROL = {type: "user" as const, id: "carol", name: "Carol"};
const AUTHOR = {name: "Approver", email: "approver@example.com"};
const STAGED: GatekeeperCaller = {from: "user"};
const CHAT_A: GatekeeperCaller = {from: "user", chatId: 1};
const CHAT_B: GatekeeperCaller = {from: "user", chatId: 2};
const AGENT_A: GatekeeperCaller = {from: "agent", chatId: 1};
const EDITS = {tag: "edit", label: "Edits"};

afterEach(() => { vi.restoreAllMocks(); });

// A workspace owned by a real user, with chats 1 ("Mine") and 2 ("Theirs") and connection GK,
// whose facet is `facet`.
async function workspace(facet: object) {
  const stub = env.TEST_OVERSEER.getByName(crypto.randomUUID());
  const user = env.TEST_USER.getByName(crypto.randomUUID());
  await runInDurableObject(user, instance => { instance["storage"].profile.put(USER); });
  await user.newWorkspace(stub.id.toString(), "Branches");
  const visit = <T>(fn: (impl: Impl) => T | Promise<T>) =>
    runInDurableObject(env.TEST_OVERSEER.get(stub.id), ({impl}) => fn(impl));
  await visit(impl => {
    impl.storage.version.put(OVERSEER_STORAGE_VERSION);
    impl.storage.ownerId.put(user.id.toString());
    impl.ownerId = user.id.toString();
    impl.storage.gatekeepers.put({id: GK, class: {} as never, creationSpec: SPEC});
    for (const [id, title] of [[1, "Mine"], [2, "Theirs"]] as const) {
      impl.storage.chatMeta.put(
          {id, title, started: new Date(0), lastActive: new Date(id), mode: "auto"});
    }
    vi.spyOn(impl, "getGatekeeperFacet").mockResolvedValue(facet as never);
  });
  return {
    visit,
    userId: user.id.toString(),
    client: () => env.TEST_OVERSEER.get(stub.id).open(user.id.toString(), USER.id,
        new RpcStub(() => {})),
  };
}

// A gatekeeper that applies one action at a time, recording the order, and refuses `refuse`.
function legacyGatekeeper() {
  const applied: number[] = [];
  const rejected: number[] = [];
  const next: {refuse?: number} = {};
  const facet = {
    async applyAction(action: number) {
      if (next.refuse === action) throw new Error("Out of order.");
      applied.push(action);
    },
    async rejectAction(action: number) { rejected.push(action); },
  };
  return {applied, rejected, next, facet};
}

// A gatekeeper that has adopted branches, applying whatever a list names.
function branchGatekeeper() {
  const calls: {branch: string | null, actions: number[]}[] = [];
  const next: {fail?: NonNullable<ApplyActionsResult["failed"]>} = {};
  const facet = {
    async applyActions(view: BranchView, actions: number[]): Promise<ApplyActionsResult> {
      calls.push({branch: view.branch, actions});
      const failed = next.fail;
      delete next.fail;
      return failed ? {applied: actions.slice(0, actions.indexOf(failed.action)), failed}
                    : {applied: actions};
    },
    async rejectAction() {},
  };
  return {calls, next, facet};
}

function description(autoApprovable = false, awaitDecision = false) {
  return {title: "Set the value", description: "", implementsRevert: false, autoApprovable,
    actionKind: EDITS, ...(awaitDecision ? {awaitDecision} : {})};
}

function record(impl: Impl, action: number): ActionRecord & {type: "action"} {
  const found = [...impl.storage.actions.list()]
      .find(r => r.type === "action" && r.gatekeeperId === GK && r.action === action);
  if (found?.type !== "action") throw new Error(`No record of action ${action}`);
  return found;
}

const states = (impl: Impl, ...actions: number[]) =>
  actions.map(action => record(impl, action).state);

// Staging holds what it is given while the workspace has read restricted data (see
// OverseerImpl.#stagedRun), which tests of what a chat's accept does with staging rely on.
const holdStaging = (impl: Impl) => impl.storage.containsRestrictedData.put(true);

// Stands in for an upgrade from before staging applied at once: what `arrange` submits is pending
// then, and the version-10 migration marks what of it is staged (see migrateToHeldStaging).
async function upgradeWith(impl: Impl, arrange: () => Promise<unknown>) {
  holdStaging(impl);
  await arrange();
  impl.storage.containsRestrictedData.put(false);
  impl.storage.version.put(10);
  migrateToHeldStaging(impl);
}

const setMode = (impl: Impl, chatId: number, mode: ChatMode) =>
  impl.storage.chatMeta.put({...impl.storage.chatMeta.get(chatId)!, mode});

// Stands in for an agent turn in chat `chatId` that the user `userId` names started.
const startTurn = (impl: Impl, userId: string, chatId = 1) => impl.storage.activeAgents.put(
    {chatId, modelId: "model", initiatorUserId: userId, initiator: USER, callbackInitiated: false});

const addGadget = (impl: Impl, id: number, commitId?: string) => impl.storage.gadgets.put({
  type: "gadget", id, title: `G${id}`, created: new Date(0), bindingName: `G${id}`, bindings: {},
  ...(commitId !== undefined ? {commitId} : {}),
} as never);

// Gadget 10, holding a file, and chat 1 proposing a change to it, as the user `userId` names.
// Resolves to the gadget's head.
async function proposeCode(impl: Impl, userId: string): Promise<string> {
  const head = await impl.gitCache.writeFilesAsCommit(new Map([["a.txt", "one\n"]]),
      {parents: [], author: AUTHOR, message: "Create", timestamp: new Date(0)});
  addGadget(impl, 10, head);
  const files = (text: string) => new Map([[10, new Map([["a.txt", text]])]]);
  await impl.submitCodeChange(1, {generation: 0, revision: 0, clientId: "test", seq: 1,
    pins: [{gadgetId: 10, baseCommit: head}], change: diffFiles(files("one\n"), files("two\n"))},
  USER, userId);
  return head;
}

describe("accepting a chat", () => {
  it("applies staging on its connection and then its own actions, in ID order, one at a time",
      async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      holdStaging(impl);
      await impl.submitAction(GK, 1, description(), STAGED);
      await impl.submitAction(GK, 2, description(), CHAT_A);
      await impl.submitAction(GK, 3, description(), CHAT_B);
      await impl.submitAction(GK, 4, description(), CHAT_A);
      await impl.submitAction(GK, 5, description(), STAGED);

      await expect(impl.acceptBranch(1, impl.branchSnapshot(1), USER)).resolves.toBe(true);
      expect(gatekeeper.applied).toEqual([1, 2, 4, 5]);
      expect(states(impl, 1, 2, 3, 4, 5))
          .toEqual(["approved", "approved", "pending", "approved", "approved"]);
      expect(record(impl, 4)).toMatchObject({resolvedBy: USER, autoApproved: false});
    });
  });

  it("applies only what was pending when it began, on every connection", async () => {
    const GK2 = 8;
    const parked = Promise.withResolvers<void>();
    const applying = Promise.withResolvers<void>();
    const applied: number[] = [];
    const {visit} = await workspace({
      async applyAction(action: number) {
        if (action === 1) {
          applying.resolve();
          await parked.promise;
        }
        applied.push(action);
      },
    });
    await visit(async impl => {
      holdStaging(impl);
      impl.storage.gatekeepers.put({id: GK2, class: {} as never, creationSpec: SPEC});
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(GK2, 2, description(), CHAT_A);
      const accept = impl.acceptBranch(1, impl.branchSnapshot(1), USER);
      await applying.promise;
      // Submitted while the first connection applies, before the second is listed.
      await impl.submitAction(GK2, 3, description(), CHAT_A);
      await impl.submitAction(GK2, 4, description(), STAGED);
      parked.resolve();
      await expect(accept).resolves.toBe(true);
      expect(applied).toEqual([1, 2]);
      expect([...impl.storage.actions.pendingByGatekeeper.get(GK2)]
          .map(r => r.type === "action" ? r.action : null)).toEqual([3, 4]);
    });
  });

  it("hands a gatekeeper that has adopted branches staging first, then the chat's, in one list",
      async () => {
    const gatekeeper = branchGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      holdStaging(impl);
      await impl.adoptsBranches(GK);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(GK, 2, description(), CHAT_B);
      await impl.submitAction(GK, 3, description(), STAGED);
      await impl.acceptBranch(1, impl.branchSnapshot(1), USER);
      expect(gatekeeper.calls).toEqual([{branch: "chat:1", actions: [3, 1]}]);
      expect(states(impl, 1, 2, 3)).toEqual(["approved", "pending", "approved"]);
    });
  });

  it("stops at a failure, naming the chat whose earlier action is in the way", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await impl.submitAction(GK, 1, description(), CHAT_B);
      await impl.submitAction(GK, 2, description(), CHAT_A);
      await impl.submitAction(GK, 3, description(), CHAT_A);
      gatekeeper.next.refuse = 2;

      await expect(impl.acceptBranch(1, impl.branchSnapshot(1), USER)).resolves.toBe(false);
      expect(states(impl, 1, 2, 3)).toEqual(["pending", "pending", "pending"]);
      expect(record(impl, 2).applyError).toEqual({
        message: 'Out of order. (The chat "Theirs" has an earlier pending action on this ' +
            "connection. Accept that chat's changes or deny the action, then try again.)",
        retryable: true,
      });

      // Once that chat is accepted, the retry goes through.
      delete gatekeeper.next.refuse;
      await impl.acceptBranch(2, impl.branchSnapshot(2), USER);
      await expect(impl.acceptBranch(1, impl.branchSnapshot(1), USER)).resolves.toBe(true);
      expect(gatekeeper.applied).toEqual([1, 2, 3]);
    });
  });

  it("stops at a staged action that fails, before the chat's own", async () => {
    const gatekeeper = branchGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      holdStaging(impl);
      await impl.adoptsBranches(GK);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(GK, 2, description(), STAGED);
      gatekeeper.next.fail = {action: 2, message: "Quota exceeded.", retryable: true};
      await expect(impl.acceptBranch(1, impl.branchSnapshot(1), USER)).resolves.toBe(false);
      expect(states(impl, 1, 2)).toEqual(["pending", "pending"]);
      // A gatekeeper that has adopted branches sees no other chat's actions: no hint.
      expect(record(impl, 2).applyError?.message).toBe("Quota exceeded.");
    });
  });

  it("is what mergeChanges() does first, and its failure is the outcome", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(GK, 2, description(), CHAT_A);
    });
    using overseer = await client();
    await visit(() => { gatekeeper.next.refuse = 2; });
    expect(await overseer.mergeChanges(1)).toEqual({outcome: "failed"});
    await visit(() => { delete gatekeeper.next.refuse; });
    expect(await overseer.mergeChanges(1)).toEqual({outcome: "merged"});
    await visit(impl => {
      expect(gatekeeper.applied).toEqual([1, 2]);
      expect(states(impl, 1, 2)).toEqual(["approved", "approved"]);
    });
  });

  it("applies nothing past the highest action the user was shown, which waits for the next",
      async () => {
    const GK2 = 8;
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    const through = await visit(async impl => {
      holdStaging(impl);
      impl.storage.gatekeepers.put({id: GK2, class: {} as never, creationSpec: SPEC});
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.submitAction(GK2, 3, description(), STAGED);
      const shown = impl.storage.nextActionId.get() - 1;
      // Submitted after the user looked: staging on a connection the chat has acted on, the
      // chat's own, and the chat's first on a connection where staging held one all along.
      await impl.submitAction(GK, 4, description(), STAGED);
      await impl.submitAction(GK, 5, description(), CHAT_A);
      await impl.submitAction(GK2, 6, description(), CHAT_A);
      return shown;
    });
    using overseer = await client();
    // Shown nothing pending, the user accepts nothing.
    expect(await overseer.mergeChanges(1, {through: -1})).toEqual({outcome: "merged"});
    expect(await visit(() => gatekeeper.applied)).toEqual([]);

    expect(await overseer.mergeChanges(1, {through})).toEqual({outcome: "merged"});
    await visit(impl => {
      expect(gatekeeper.applied).toEqual([1, 2]);
      expect(states(impl, 4, 5)).toEqual(["pending", "pending"]);
      expect([...impl.storage.actions.pendingByGatekeeper.get(GK2)]).toHaveLength(2);
    });
    // With no bound, as before, everything pending.
    expect(await overseer.mergeChanges(1)).toEqual({outcome: "merged"});
    expect(await visit(() => gatekeeper.applied)).toEqual([1, 2, 4, 5, 3, 6]);
  });

  it("cuts a list for a gatekeeper that has adopted branches at the same ID in every group",
      async () => {
    const gatekeeper = branchGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      holdStaging(impl);
      await impl.adoptsBranches(GK);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(GK, 2, description(), STAGED);
      const through = record(impl, 2).id;
      await impl.submitAction(GK, 3, description(), STAGED);
      await impl.submitAction(GK, 4, description(), CHAT_A);
      await impl.acceptBranch(1, impl.branchSnapshot(1, through), USER);
      await impl.acceptBranch(1, impl.branchSnapshot(1), USER);
      expect(gatekeeper.calls).toEqual([
        {branch: "chat:1", actions: [2, 1]},
        {branch: "chat:1", actions: [3, 4]},
      ]);
    });
  });

});

describe("an unsaved resource", () => {
  const OTHER = {type: "user" as const, id: "other", name: "Other"};
  const SAVER = {type: "user" as const, id: "saver", name: "Saver"};
  const RESOURCE = "https://example.com/created";
  const SAVE = {creator: {} as never, configuration: null};

  // A gatekeeper of either kind that can also create its resource, and stage a branch's actions.
  function creatable<T extends {facet: object}>(gatekeeper: T) {
    const staged: {branch: string | null, actions: number[]}[] = [];
    const stage: {throws?: boolean} = {};
    return {...gatekeeper, staged, stage, facet: {
      ...gatekeeper.facet,
      async applyCreation() { return {class: {}, resourceUrl: RESOURCE}; },
      ...("applyActions" in gatekeeper.facet ? {
        async stageActions(view: BranchView, actions: number[]) {
          staged.push({branch: view.branch, actions});
          if (stage.throws) {
            delete stage.throws;
            throw new Error("Lost.");
          }
        },
      } : {}),
    }};
  }

  const creation = (impl: Impl) => [...impl.storage.actions.list()].find(
      (r): r is ActionRecord & {type: "action"} => r.type === "action" && r.action === "create")!;
  const accepted = (impl: Impl, action: number) => record(impl, action).accepted;

  it("is accepted with its changes, which move to staging, while the rest of the chat applies",
      async () => {
    const gatekeeper = creatable(legacyGatekeeper());
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      impl.storage.gatekeepers.put({id: 8, class: {} as never, creationSpec: SPEC});
      await impl.submitAction(GK, "create", description(), AGENT_A);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(8, 2, description(), CHAT_A);
      await expect(impl.acceptBranch(1, impl.branchSnapshot(1), USER)).resolves.toBe(true);
      expect(gatekeeper.applied).toEqual([2]);
      expect(states(impl, 1)).toEqual(["pending"]);
      expect(creation(impl)).toMatchObject(
          {state: "pending", accepted: {by: USER, autoApproved: false}});
      expect(accepted(impl, 1)).toMatchObject({by: USER, autoApproved: false});
      // It has left the chat, which is no longer forked, and staging holds it for nobody.
      expect(impl.isForked(1, impl.storage.chatMeta.get(1)!)).toBe(false);
      expect(impl.chatMetaForClient(impl.storage.chatMeta.get(1)!).pendingActions).toBeUndefined();
      expect(impl.stagedActionCount()).toBeUndefined();
      await expect(impl.applyPendingAction(record(impl, 1), USER)).rejects.toThrow("isn't saved");
    });
  });

  it("is passed over by staging's count, accept and discard", async () => {
    const {visit} = await workspace(creatable(legacyGatekeeper()).facet);
    await visit(async impl => {
      await impl.submitAction(GK, "create", description(), AGENT_A);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.acceptBranch(1, impl.branchSnapshot(1), USER);
      holdStaging(impl);
      await impl.submitAction(GK, 2, description(), STAGED);
      expect(impl.stagedActionCount()).toBe(1);
      expect([...impl.branchSnapshot(null)]).toEqual([record(impl, 2).id]);
      await impl.discardBranch(null, 0, USER);
      expect(states(impl, 1, 2)).toEqual(["pending", "rejected"]);
      expect(creation(impl).state).toBe("pending");
    });
  });

  it("is accepted with its chat in Auto, each action judged by its own verdict", async () => {
    const {visit, userId} = await workspace(creatable(legacyGatekeeper()).facet);
    await visit(async impl => {
      await impl.submitAction(GK, "create", description(), AGENT_A);
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      await impl.autoAcceptBranch(1, userId);
      expect(accepted(impl, 1)).toMatchObject({by: USER, autoApproved: true});
      expect(creation(impl).accepted).toMatchObject({by: USER, autoApproved: true});

      await impl.submitAction(GK, 2, description(false), AGENT_A);
      await impl.autoAcceptBranch(1, userId);
      expect(accepted(impl, 2)).toBeUndefined();
    });
  });

  it("keeps a gadget's write a rule covered accepted once the rule is removed", async () => {
    const GADGET: GatekeeperCaller = {from: "gadget", gadgetId: 9};
    const SENDS = {tag: "send", label: "Sends"};
    const {visit} = await workspace(creatable(legacyGatekeeper()).facet);
    await visit(async impl => {
      impl.joinSession({kind: "use", profileId: "bob"}, 9);
      impl.storage.autoApproveTags.put({gatekeeperId: GK, actionKind: EDITS, enabledBy: OTHER});
      impl.storage.autoApproveTags.put({gatekeeperId: GK, actionKind: SENDS, enabledBy: OTHER});
      await impl.submitAction(GK, "create", description(), AGENT_A);
      await impl.submitAction(GK, 1, description(true), GADGET);
      await impl.drainAutoApprovals(GK);
      expect(accepted(impl, 1)).toMatchObject({by: OTHER, autoApproved: true});
      impl.storage.autoApproveTags.delete(`${GK}:edit`);
      await impl.submitAction(GK, 2, {...description(true), actionKind: SENDS}, GADGET);
      await impl.drainAutoApprovals(GK);
      expect(accepted(impl, 2)).toMatchObject({by: OTHER, autoApproved: true});
    });
  });

  it("retries a gadget's write a rule covered, once a save failed, after the rule is removed",
      async () => {
    const GADGET: GatekeeperCaller = {from: "gadget", gadgetId: 9};
    const gatekeeper = creatable(legacyGatekeeper());
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      impl.joinSession({kind: "use", profileId: "bob"}, 9);
      impl.storage.autoApproveTags.put({gatekeeperId: GK, actionKind: EDITS, enabledBy: OTHER});
      await impl.submitAction(GK, "create", description(), AGENT_A);
      await impl.submitAction(GK, 1, description(true), GADGET);
      await impl.drainAutoApprovals(GK);
      impl.storage.autoApproveTags.delete(`${GK}:edit`);
      gatekeeper.next.refuse = 1;
      await expect(impl.applyPendingAction(creation(impl), SAVER, SAVE)).rejects.toThrow();
      delete gatekeeper.next.refuse;
      await impl.drainAutoApprovals(GK);
      expect(gatekeeper.applied).toEqual([1]);
      expect(record(impl, 1)).toMatchObject(
          {state: "approved", resolvedBy: OTHER, autoApproved: true});
    });
  });

  it("keeps an awaited action waiting in Auto until it is saved", async () => {
    const gatekeeper = creatable(legacyGatekeeper());
    const {visit, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      startTurn(impl, userId);
      await impl.submitAction(GK, "create", description(), AGENT_A);
      await impl.submitAction(GK, 1, description(true, true), AGENT_A);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(states(impl, 1)).toEqual(["pending"]);
      expect(gatekeeper.applied).toEqual([]);
    });
  });

  it("holds a gadget's action as accepted for the owner, or in restricted mode for a user",
      async () => {
    const gatekeeper = creatable(legacyGatekeeper());
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await impl.submitAction(GK, "create", description(), AGENT_A);
      await impl.submitAction(GK, 1, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1)).toEqual(["pending"]);
      expect(accepted(impl, 1)).toMatchObject({by: USER, autoApproved: true});
      expect(gatekeeper.applied).toEqual([]);

      holdStaging(impl);
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(accepted(impl, 2)).toBeUndefined();
      await impl.acceptBranch(null, impl.branchSnapshot(null), OTHER);
      expect(accepted(impl, 2)).toMatchObject({by: OTHER, autoApproved: false});
    });
  });

  // Staging, once saved: 1 accepted by USER, 2 a gadget's for the owner (USER), 3 by OTHER, and
  // 4 nobody's yet, since staging held it in restricted-data mode.
  async function acceptedFourWays(impl: Impl) {
    await impl.submitAction(GK, "create", description(), AGENT_A);
    await impl.submitAction(GK, 1, description(), CHAT_A);
    await impl.submitAction(GK, 2, description(), STAGED);
    await impl.drainAutoApprovals(GK);
    await impl.submitAction(GK, 3, description(), CHAT_B);
    await impl.acceptBranch(1, impl.branchSnapshot(1), USER);
    const taken = impl.branchSnapshot(2);
    holdStaging(impl);
    await impl.submitAction(GK, 4, description(), STAGED);
    await impl.acceptBranch(2, taken, OTHER);
  }

  it("restarts for a collaborator's session only once the save has applied what was accepted",
      async () => {
    const gatekeeper = creatable(legacyGatekeeper());
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await acceptedFourWays(impl);
      const applied: number[][] = [];
      vi.spyOn(impl, "scheduleAccessRestart").mockImplementation(
          async () => { applied.push([...gatekeeper.applied]); });
      using _session = {[Symbol.dispose]: impl.joinSession({kind: "build", profileId: "bob"})};
      await impl.applyPendingAction(creation(impl), SAVER, SAVE);
      expect(applied).toEqual([[1, 2, 3]]);
      expect(impl.gatekeeperUsable(GK)).toBe(false);
    });
  });

  it("applies on saving what was accepted, in ID order, each as its accepter, up to the rest",
      async () => {
    const gatekeeper = creatable(legacyGatekeeper());
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await acceptedFourWays(impl);
      await impl.applyPendingAction(creation(impl), SAVER, SAVE);
      expect(creation(impl)).toMatchObject(
          {state: "approved", resolvedBy: SAVER, autoApproved: false, resourceUrl: RESOURCE});
      expect(gatekeeper.applied).toEqual([1, 2, 3]);
      expect([1, 2, 3].map(action => record(impl, action))).toMatchObject([
        {state: "approved", resolvedBy: USER, autoApproved: false},
        {state: "approved", resolvedBy: USER, autoApproved: true},
        {state: "approved", resolvedBy: OTHER, autoApproved: false},
      ]);
      expect(states(impl, 4)).toEqual(["pending"]);
      expect(impl.stagedActionCount()).toBe(1);
    });
  });

  it("stops saving at a failure, leaving that action and the rest pending and deniable",
      async () => {
    const gatekeeper = creatable(legacyGatekeeper());
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await acceptedFourWays(impl);
      gatekeeper.next.refuse = 2;
      await expect(impl.applyPendingAction(creation(impl), SAVER, SAVE))
          .rejects.toThrow("Out of order.");
      expect(creation(impl).state).toBe("approved");
      expect(states(impl, 1, 2, 3, 4)).toEqual(["approved", "pending", "pending", "pending"]);
      expect(record(impl, 2).applyError).toMatchObject({message: "Out of order."});
      // An ordinary connection now, whose staging is held behind the failure.
      expect(impl.stagedActionCount()).toBe(3);
      await impl.rejectPendingAction(record(impl, 3), USER);
      expect(states(impl, 3)).toEqual(["rejected"]);
    });
  });

  it("leaves to a user, once a save failed, what staging holds from an Auto chat", async () => {
    const gatekeeper = creatable(legacyGatekeeper());
    const {visit, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await impl.submitAction(GK, "create", description(), AGENT_A);
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      await impl.autoAcceptBranch(1, userId);
      gatekeeper.next.refuse = 1;
      await expect(impl.applyPendingAction(creation(impl), SAVER, SAVE)).rejects.toThrow();
      delete gatekeeper.next.refuse;
      await impl.submitAction(GK, 2, description(true), AGENT_A);
      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 1, 2)).toEqual(["pending", "pending"]);
      expect(gatekeeper.applied).toEqual([]);
    });
  });

  it("rejects what was accepted when it is removed", async () => {
    const {visit} = await workspace(creatable(legacyGatekeeper()).facet);
    await visit(async impl => {
      await impl.submitAction(GK, "create", description(), AGENT_A);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.acceptBranch(1, impl.branchSnapshot(1), USER);
      await impl.rejectPendingAction(creation(impl), USER);
      expect(creation(impl).state).toBe("rejected");
      expect(states(impl, 1)).toEqual(["rejected"]);
      expect(impl.storage.gatekeepers.get(GK)).toBeUndefined();
    });
  });

  it("is removed with its chat's changes when they are discarded before an accept", async () => {
    const {visit} = await workspace(creatable(legacyGatekeeper()).facet);
    await visit(async impl => {
      await impl.submitAction(GK, "create", description(), AGENT_A);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.discardBranch(1, 0, USER);
      expect([creation(impl).state, ...states(impl, 1)]).toEqual(["rejected", "rejected"]);
      expect(impl.storage.gatekeepers.get(GK)).toBeUndefined();
    });
  });

  it("tells a gatekeeper that has adopted branches what moved, until it has heard", async () => {
    const gatekeeper = creatable(branchGatekeeper());
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await impl.submitAction(GK, "create", description(), AGENT_A);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(GK, 2, description(), CHAT_A);
      gatekeeper.stage.throws = true;
      await expect(impl.acceptBranch(1, impl.branchSnapshot(1, record(impl, 1).id), USER))
          .rejects.toThrow("Lost.");
      // Still on the branch, with the move recorded, so it is told again before anything else:
      // here, a retried accept, which leaves the first accept's record as it was.
      expect(impl.isForked(1, impl.storage.chatMeta.get(1)!)).toBe(true);
      expect(record(impl, 1)).toMatchObject({moving: true, accepted: {by: USER}});
      await expect(impl.acceptBranch(1, impl.branchSnapshot(1, record(impl, 1).id), OTHER))
          .resolves.toBe(true);
      expect(record(impl, 1).accepted).toMatchObject({by: USER});
      expect(gatekeeper.staged).toEqual([
        {branch: "chat:1", actions: [1]}, {branch: "chat:1", actions: [1]},
      ]);
      expect(record(impl, 1).moving).toBeUndefined();
      expect(creation(impl).moving).toBeUndefined();
      expect(impl.chatMetaForClient(impl.storage.chatMeta.get(1)!).pendingActions).toBe(1);
      expect(gatekeeper.calls).toEqual([]);

      // Saved, the moved action applies as a staged one.
      await impl.applyPendingAction(creation(impl), SAVER, SAVE);
      expect(gatekeeper.calls).toEqual([{branch: null, actions: [1]}]);
      expect(states(impl, 1, 2)).toEqual(["approved", "pending"]);
    });
  });
});

describe("approving one action", () => {
  it("applies its chat's earlier actions and the older staged ones first, in ID order", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      holdStaging(impl);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.submitAction(GK, 3, description(), CHAT_B);
      await impl.submitAction(GK, 4, description(), CHAT_A);
      await impl.submitAction(GK, 5, description(), STAGED);
      await impl.applyPendingAction(record(impl, 4), USER);
      expect(gatekeeper.applied).toEqual([1, 2, 4]);
      expect(states(impl, 3, 5)).toEqual(["pending", "pending"]);
    });
  });
});

describe("chat modes", () => {
  it("accept a chat in Auto at the end of a turn, code included, for the turn's user",
      async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      const head = await proposeCode(impl, userId);
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      await impl.submitAction(GK, 2, description(true), CHAT_A);
      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 1, 2)).toEqual(["approved", "approved"]);
      expect(record(impl, 2)).toMatchObject({resolvedBy: USER, autoApproved: true});
      expect(impl.storage.gadgets.get(10)).not.toMatchObject({commitId: head});
      expect(impl.isForked(1, impl.storage.chatMeta.get(1)!)).toBe(false);
    });
  });

  it("accept a chat in Auto that proposes only code", async () => {
    const {visit, userId} = await workspace(legacyGatekeeper().facet);
    await visit(async impl => {
      const head = await proposeCode(impl, userId);
      await impl.autoAcceptBranch(1, userId);
      expect(impl.storage.gadgets.get(10)).not.toMatchObject({commitId: head});
      expect(impl.proposedChangeWorkpieceIds(1, impl.storage.chatMeta.get(1)!)).toEqual([]);
    });
  });

  it.each([
    ["one of its actions is not auto-approvable", async (impl: Impl) => {
      await impl.submitAction(GK, 3, description(false), CHAT_A);
    }],
    ["staging holds an action that failed on its connection",
        async (impl: Impl, gatekeeper: ReturnType<typeof legacyGatekeeper>) => {
      gatekeeper.next.refuse = 3;
      await impl.submitAction(GK, 3, description(true), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(record(impl, 3).applyError?.message).toMatch(/^Out of order\./);
    }],
    ["staging holds an action from before the upgrade", async (impl: Impl) => {
      holdStaging(impl);
      await impl.submitAction(GK, 3, description(true), STAGED);
      impl.storage.actions.put({...record(impl, 3), heldForReview: true});
      impl.storage.containsRestrictedData.put(false);
    }],
    ["it is in Review", (impl: Impl) => setMode(impl, 1, "review")],
    ["it is in Fork", (impl: Impl) => setMode(impl, 1, "fork")],
    // Also once the turn is under way: the latch can set at any time.
    ["the workspace has read restricted data", (impl: Impl) => holdStaging(impl)],
  ])("accept nothing when %s", async (_, arrange) => {
    const gatekeeper = legacyGatekeeper();
    const {visit, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      const head = await proposeCode(impl, userId);
      await impl.submitAction(GK, 1, description(true), CHAT_A);
      await impl.submitAction(GK, 2, description(true), CHAT_A);
      await arrange(impl, gatekeeper);
      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 1, 2)).toEqual(["pending", "pending"]);
      expect(gatekeeper.applied).toEqual([]);
      expect(impl.storage.gadgets.get(10)).toMatchObject({commitId: head});
    });
  });

  it("accept what earlier turns left, at the end of the next that completes", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      // A stopped turn ends with no accept.
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      await impl.submitAction(GK, 2, description(true), AGENT_A);
      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 1, 2)).toEqual(["approved", "approved"]);
    });
  });

  it("read the mode as the turn ends", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      setMode(impl, 1, "review");
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      setMode(impl, 1, "auto");
      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 1)).toEqual(["approved"]);
      await impl.submitAction(GK, 2, description(true), AGENT_A);
      setMode(impl, 1, "review");
      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 2)).toEqual(["pending"]);
    });
  });

  it("apply nothing when mainline has moved, and leave only the code when it moves meanwhile",
      async () => {
    const parked = Promise.withResolvers<void>();
    const applying = Promise.withResolvers<void>();
    const applied: number[] = [];
    const {visit, userId} = await workspace({
      async applyAction(action: number) {
        if (action === 2) {
          applying.resolve();
          await parked.promise;
        }
        applied.push(action);
      },
    });
    await visit(async impl => {
      let moves = 0;
      const moved = async () => {
        const record = impl.storage.gadgets.get(10)!;
        impl.storage.gadgets.put({...record, commitId: await impl.gitCache.writeFilesAsCommit(
            new Map([["a.txt", "one\n"], ["b.txt", `${++moves}\n`]]),
            {parents: [record.commitId!], author: AUTHOR, message: "Moved",
              timestamp: new Date(1)})} as never);
      };
      await proposeCode(impl, userId);
      await impl.submitAction(GK, 1, description(true), CHAT_A);
      await moved();
      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 1)).toEqual(["pending"]);
      expect(applied).toEqual([]);

      await impl.updateChatFromMainline(1, USER);
      await impl.submitAction(GK, 2, description(true), CHAT_A);
      const accept = impl.autoAcceptBranch(1, userId);
      await applying.promise;
      await moved();
      parked.resolve();
      await accept;
      expect(states(impl, 1, 2)).toEqual(["approved", "approved"]);
      expect(impl.isForked(1, impl.storage.chatMeta.get(1)!)).toBe(true);
    });
  });

  it.each([
    ["the chat leaves Auto", (impl: Impl) => setMode(impl, 1, "review")],
    ["the workspace reads restricted data", (impl: Impl) => holdStaging(impl)],
  ])("merge no code when %s while the last action applies", async (_, change) => {
    const parked = Promise.withResolvers<void>();
    const applying = Promise.withResolvers<void>();
    const {visit, userId} = await workspace({
      async applyAction() {
        applying.resolve();
        await parked.promise;
      },
    });
    await visit(async impl => {
      const head = await proposeCode(impl, userId);
      await impl.submitAction(GK, 1, description(true), CHAT_A);
      const accept = impl.autoAcceptBranch(1, userId);
      await applying.promise;
      change(impl);
      parked.resolve();
      await accept;
      expect(states(impl, 1)).toEqual(["approved"]);
      expect(impl.storage.gadgets.get(10)).toMatchObject({commitId: head});
    });
  });

  it("apply an awaited action at once in Auto, for the turn's user, with what it follows",
      async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      startTurn(impl, userId);
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      await impl.submitAction(GK, 2, description(true, true), AGENT_A);
      await vi.waitFor(() => expect(states(impl, 1, 2)).toEqual(["approved", "approved"]));
      expect(impl.consumeCapturedActions(1)?.awaitDecision).toBe(false);
      expect(record(impl, 2)).toMatchObject({resolvedBy: USER, autoApproved: true});
    });
  });

  it("leave the branch for a user while it proposes a merge that left conflicts", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      impl.addChatMessages(1, USER,
          [{type: "changes", pins: [], mainlineMerge: {conflictPaths: ["G10/a.txt"], gadgets: []}}]);

      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 1)).toEqual(["pending"]);
    });
  });

  it("leave the branch for a user once an awaited action of the turn was denied", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      startTurn(impl, userId);
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      await impl.submitAction(GK, 2, description(false, true), AGENT_A);
      impl.addChatMessages(1, {type: "agent", id: "model", name: "Model"} as never,
          [{type: "action", actionId: record(impl, 2).id}]);
      await impl.rejectPendingAction(record(impl, 2), USER);

      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 1, 2)).toEqual(["pending", "rejected"]);
      expect(gatekeeper.applied).toEqual([]);
    });
  });

  it("leave an awaited action for a user when the chat leaves Auto before it applies", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      startTurn(impl, userId);
      const apply = vi.spyOn(impl, "applyActionList");
      await impl.submitAction(GK, 2, description(true, true), AGENT_A);
      setMode(impl, 1, "review");
      await vi.waitFor(() => expect(apply).toHaveBeenCalled());
      await apply.mock.results[0].value;
      expect(impl.consumeCapturedActions(1)?.awaitDecision).toBe(true);
      expect(record(impl, 2).state).toBe("pending");
      expect(gatekeeper.applied).toEqual([]);
    });
  });

  it.each([
    ["behind an earlier action that is not auto-approvable", (impl: Impl) =>
        impl.submitAction(GK, 1, description(false), AGENT_A)],
    ["in Review", (impl: Impl) => setMode(impl, 1, "review")],
    ["in Fork", (impl: Impl) => setMode(impl, 1, "fork")],
    ["in restricted-data mode", (impl: Impl) => holdStaging(impl)],
  ])("leave an awaited action for a user %s", async (_, arrange) => {
    const gatekeeper = legacyGatekeeper();
    const {visit, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      startTurn(impl, userId);
      await arrange(impl);
      await impl.submitAction(GK, 2, description(true, true), AGENT_A);
      expect(impl.consumeCapturedActions(1)?.awaitDecision).toBe(true);
      expect(record(impl, 2).state).toBe("pending");
      expect(gatekeeper.applied).toEqual([]);
    });
  });

  it("are changed in a chat, and set when one starts", async () => {
    const {client} = await workspace(legacyGatekeeper().facet);
    using overseer = await client();
    const mode = async () => (await overseer.listChats()).find(chat => chat.id === 1)?.mode;
    await overseer.setChatMode(1, "fork");
    expect(await mode()).toBe("fork");
    await overseer.setChatMode(1, "auto");
    expect(await mode()).toBe("auto");
    const chatId = await overseer.newChat("Hold it.", null, "fork");
    expect((await overseer.listChats()).find(chat => chat.id === chatId)?.mode).toBe("fork");
  });

  it("refuse Auto in restricted-data mode, where a chat in Auto reads as Review", async () => {
    const {visit, client} = await workspace(legacyGatekeeper().facet);
    await visit(impl => holdStaging(impl));
    using overseer = await client();
    const refusal = (call: Promise<unknown>) => call.then(() => "", error => String(error));
    expect(await refusal(overseer.setChatMode(1, "auto"))).toMatch("restricted data");
    expect(await refusal(overseer.newChat("Go.", null, "auto")))
        .toMatch("restricted data");
    await overseer.setChatMode(1, "fork");
    const chats = await overseer.listChats();
    expect(chats.find(chat => chat.id === 1)?.mode).toBe("fork");
    expect(chats.find(chat => chat.id === 2)?.mode).toBe("review");
  });

  it("accept a chat in Review at the end of a turn when a rule covers every action, for who enabled it",
      async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      setMode(impl, 1, "review");
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 1)).toEqual(["pending"]);
    });
    using overseer = await client();
    await overseer.setAutoApprovedActionKind(GK, EDITS);
    expect(await overseer.listAutoApprovedActionKinds())
        .toEqual([{gatekeeperId: GK, actionKind: EDITS}]);
    const enabledBy = await visit(impl => impl.storage.autoApproveTags.get(`${GK}:edit`)!.enabledBy);
    await visit(async impl => {
      // Enabling the rule applies nothing; the end of the next turn does.
      expect(states(impl, 1)).toEqual(["pending"]);
      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 1)).toEqual(["approved"]);
      expect(record(impl, 1)).toMatchObject({resolvedBy: enabledBy, autoApproved: true});
      expect(impl.isForked(1, impl.storage.chatMeta.get(1)!)).toBe(false);
    });
  });

  it.each([
    ["an action no rule covers", async (impl: Impl) => {
      await impl.submitAction(GK, 2, {...description(true), actionKind: {tag: "send", label: "Sends"}}, AGENT_A);
    }],
    ["an action its author did not judge auto-approvable", async (impl: Impl) => {
      await impl.submitAction(GK, 2, description(false), AGENT_A);
    }],
    ["a change to a gadget's code", async (impl: Impl, userId: string) => {
      await proposeCode(impl, userId);
    }],
    ["restricted data in the workspace", async (impl: Impl) => { holdStaging(impl); }],
  ])("leave a chat in Review for a user over %s", async (_name, arrange) => {
    const {visit, client, userId} = await workspace(legacyGatekeeper().facet);
    using overseer = await client();
    await overseer.setAutoApprovedActionKind(GK, EDITS);
    await visit(async impl => {
      setMode(impl, 1, "review");
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      await arrange(impl, userId);
      await impl.autoAcceptBranch(1, userId);
      expect(record(impl, 1).state).toBe("pending");
    });
  });

  it("accept a chat in Review that changed only a worktree, with its ruled actions or alone",
      async () => {
    const {visit, client, userId} = await workspace(legacyGatekeeper().facet);
    using overseer = await client();
    await overseer.setAutoApprovedActionKind(GK, EDITS);
    await visit(async impl => {
      setMode(impl, 1, "review");
      const head = await impl.gitCache.writeFilesAsCommit(new Map([["a.txt", "one\n"]]),
          {parents: [], author: AUTHOR, message: "Create", timestamp: new Date(0)});
      const {id} = await impl.createWorktree("Repo", 1, head);
      // The step that records its creation, without which it is reaped as a crash's orphan.
      await impl.commitAgentStep(1, {type: "agent", id: "model", name: "Model"},
          [{type: "message", message: "step"}], {changes: [], createdGadgets: [],
            createdWorktrees: [{worktreeId: id, title: "Repo", bindingName: "REPO"}],
            addedBindings: [], worktreeCommits: []});
      expect(impl.isForked(1, impl.storage.chatMeta.get(1)!)).toBe(false);
      const files = (text: string) => new Map([[id, new Map([["a.txt", text]])]]);
      const edit = async (seq: number, was: string, text: string) => {
        const {generation, revision} = impl.storage.chatMeta.get(1)!.codeBase ??
            {generation: 0, revision: 0};
        await impl.submitCodeChange(1, {generation, revision, clientId: "test", seq,
          pins: [{gadgetId: id, baseCommit: (impl.storage.gadgets.get(id) as {pinBase: string}).pinBase}],
          change: diffFiles(files(was), files(text))},
        USER, userId);
        expect(impl.isForked(1, impl.storage.chatMeta.get(1)!)).toBe(true);
      };
      await edit(1, "one\n", "two\n");
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      await impl.autoAcceptBranch(1, userId);
      expect(states(impl, 1)).toEqual(["approved"]);
      expect(impl.isForked(1, impl.storage.chatMeta.get(1)!)).toBe(false);

      await edit(2, "two\n", "three\n");
      await impl.autoAcceptBranch(1, userId);
      expect(impl.isForked(1, impl.storage.chatMeta.get(1)!)).toBe(false);
    });
  });

  it("apply an awaited action at once in Review when rules cover it and what it follows",
      async () => {
    const {visit, client, userId} = await workspace(legacyGatekeeper().facet);
    using overseer = await client();
    await overseer.setAutoApprovedActionKind(GK, EDITS);
    await visit(async impl => {
      setMode(impl, 1, "review");
      startTurn(impl, userId);
      await impl.submitAction(GK, 1, description(true), AGENT_A);
      await impl.submitAction(GK, 2, description(true, true), AGENT_A);
      await vi.waitFor(() => expect(states(impl, 1, 2)).toEqual(["approved", "approved"]));
      expect(impl.consumeCapturedActions(1)?.awaitDecision).toBe(false);

      // Behind one no rule covers, it waits for a user.
      await impl.submitAction(GK, 3, {...description(true), actionKind: {tag: "send", label: "Sends"}}, AGENT_A);
      await impl.submitAction(GK, 4, description(true, true), AGENT_A);
      expect(impl.consumeCapturedActions(1)?.awaitDecision).toBe(true);
      expect(states(impl, 3, 4)).toEqual(["pending", "pending"]);
    });
  });
});

describe("a forked chat", () => {
  const branchGadgets = (impl: Impl) =>
    impl.chatMetaForClient(impl.storage.chatMeta.get(1)!).branchGadgets;
  const forked = (impl: Impl) => impl.isForked(1, impl.storage.chatMeta.get(1)!);

  it("is one in Fork, with a pending action, or proposing a change, and runs every gadget on its branch",
      async () => {
    const {visit} = await workspace(legacyGatekeeper().facet);
    await visit(async impl => {
      addGadget(impl, 10);
      addGadget(impl, 11);
      expect([forked(impl), branchGadgets(impl)]).toEqual([false, undefined]);

      setMode(impl, 1, "fork");
      expect([forked(impl), branchGadgets(impl)]).toEqual([true, [10, 11]]);
      setMode(impl, 1, "review");
      expect(forked(impl)).toBe(false);

      await impl.submitAction(GK, 1, description(), CHAT_A);
      expect([forked(impl), branchGadgets(impl)]).toEqual([true, [10, 11]]);
      await impl.discardBranch(1, 0, USER);
      expect(forked(impl)).toBe(false);

      // A chat proposing changes to one gadget holds every other's actions too.
      vi.spyOn(impl, "proposedChangeWorkpieceIds").mockReturnValue([10]);
      expect([forked(impl), branchGadgets(impl)]).toEqual([true, [10, 11]]);
    });
  });

  it("stays forked in Fork once accepted, so its gadgets stay on its branch", async () => {
    const {visit} = await workspace(legacyGatekeeper().facet);
    await visit(async impl => {
      addGadget(impl, 10);
      setMode(impl, 1, "fork");
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.acceptBranch(1, impl.branchSnapshot(1), USER);
      expect(states(impl, 1)).toEqual(["approved"]);
      expect([forked(impl), branchGadgets(impl)]).toEqual([true, [10]]);
    });
  });
});

describe("discarding a chat", () => {
  it("rejects its actions from a point in the chat, newest first, or all of them", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      for (const action of [1, 2, 3]) {
        await impl.submitAction(GK, action, description(), CHAT_A);
        impl.addChatMessages(1, USER, [{type: "action", actionId: record(impl, action).id}]);
      }
      await impl.submitAction(GK, 4, description(), CHAT_A);  // no message yet
      await impl.submitAction(GK, 5, description(), CHAT_B);
      const from = [...impl.storage.chats.list({prefix: chatKeyPrefix(1)})]
          .find(msg => msg.type === "action" && msg.actionId === record(impl, 2).id)!.sequence;

      await impl.discardBranch(1, from, USER);
      expect(gatekeeper.rejected).toEqual([3, 2]);
      expect(states(impl, 1, 2, 3, 4)).toEqual(["pending", "rejected", "rejected", "pending"]);

      await impl.discardBranch(1, 0, USER);
      expect(gatekeeper.rejected).toEqual([3, 2, 4, 1]);
      expect(states(impl, 1, 4, 5)).toEqual(["rejected", "rejected", "pending"]);
      expect(record(impl, 1).resolvedBy).toEqual(USER);
    });
  });

  it("rejects all of its actions when it is deleted", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(GK, 2, description(), CHAT_B);
    });
    using overseer = await client();
    await overseer.deleteChat(1);
    await visit(impl => {
      expect(states(impl, 1, 2)).toEqual(["rejected", "pending"]);
    });
  });

  it("is left as it was when a gatekeeper refuses the rejection, to be deleted again", async () => {
    const refusal = {on: true};
    const {visit, client} = await workspace({
      async rejectAction() { if (refusal.on) throw new Error("Unavailable."); },
    });
    await visit(impl => impl.submitAction(GK, 1, description(), CHAT_A));
    using overseer = await client();
    // (Settled here: an RPC promise's rejection reaches vitest as unhandled through `rejects`.)
    expect(await overseer.deleteChat(1).then(() => null, (error: Error) => error.message))
        .toBe("Unavailable.");
    await visit(impl => {
      expect(impl.storage.chatMeta.get(1)).toBeDefined();
      expect(states(impl, 1)).toEqual(["pending"]);
    });
    refusal.on = false;
    await overseer.deleteChat(1);
    await visit(impl => {
      expect(impl.storage.chatMeta.get(1)).toBeUndefined();
      expect(states(impl, 1)).toEqual(["rejected"]);
    });
  });

  it("refuses an action submitted to a deleted chat", async () => {
    const {visit} = await workspace(legacyGatekeeper().facet);
    await visit(async impl => {
      impl.storage.chatMeta.delete(1);
      await expect(impl.submitAction(GK, 1, description(), CHAT_A))
          .rejects.toThrow("its chat has been deleted");
      expect([...impl.storage.actions.list()]).toEqual([]);
    });
  });
});

describe("removing a connection", () => {
  it("rejects its pending actions", async () => {
    const {visit} = await workspace(legacyGatekeeper().facet);
    await visit(async impl => {
      await impl.submitAction(GK, 1, description(), CHAT_A);
      impl.removeGatekeeper(GK);
      expect(states(impl, 1)).toEqual(["rejected"]);
    });
  });
});

describe("staging", () => {
  it("applies a staged action at once, as the owner, whatever its verdict", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await impl.submitAction(GK, 1, description(false), CHAT_A);
      await impl.submitAction(GK, 2, description(false), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1, 2)).toEqual(["pending", "approved"]);
      expect(gatekeeper.applied).toEqual([2]);
      expect(record(impl, 2)).toMatchObject({resolvedBy: USER, autoApproved: true});
    });
  });

  it("holds staged actions while the workspace has read restricted data, until accepted",
      async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      holdStaging(impl);
      await impl.submitAction(GK, 1, description(), STAGED);
      await impl.submitAction(GK, 2, description(), CHAT_A);
      await impl.submitAction(GK, 3, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1, 2, 3)).toEqual(["pending", "pending", "pending"]);
    });
    using overseer = await client();
    expect((await overseer.getMetadata()).stagedActions).toBe(2);
    expect(await overseer.acceptStagedActions()).toEqual({outcome: "applied"});
    expect((await overseer.getMetadata()).stagedActions).toBeUndefined();
    await visit(impl => {
      expect(gatekeeper.applied).toEqual([1, 3]);
      expect(states(impl, 1, 2, 3)).toEqual(["approved", "pending", "approved"]);
      expect(record(impl, 3)).toMatchObject({resolvedBy: USER, autoApproved: false});
    });
  });

  it("is accepted up to the highest action the user was shown", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    const through = await visit(async impl => {
      holdStaging(impl);
      await impl.submitAction(GK, 1, description(), STAGED);
      await impl.submitAction(GK, 2, description(), STAGED);
      const shown = record(impl, 2).id;
      await impl.submitAction(GK, 3, description(), STAGED);
      return shown;
    });
    using overseer = await client();
    expect(await overseer.acceptStagedActions(-1)).toEqual({outcome: "applied"});
    expect(await overseer.acceptStagedActions(through)).toEqual({outcome: "applied"});
    await visit(impl => {
      expect(gatekeeper.applied).toEqual([1, 2]);
      expect(states(impl, 3)).toEqual(["pending"]);
    });
    expect(await overseer.acceptStagedActions()).toEqual({outcome: "applied"});
    expect(await visit(() => gatekeeper.applied)).toEqual([1, 2, 3]);
  });

  it("holds what follows a staged action that failed, and retries it at the next apply",
      async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      gatekeeper.next.refuse = 1;
      await impl.submitAction(GK, 1, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1, 2)).toEqual(["pending", "pending"]);
      expect(record(impl, 1).applyError).toEqual({message: "Out of order.", retryable: true});
    });
    using overseer = await client();
    expect(await overseer.acceptStagedActions()).toEqual({outcome: "failed"});
    await visit(async impl => {
      delete gatekeeper.next.refuse;
      await impl.submitAction(GK, 3, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(gatekeeper.applied).toEqual([1, 2, 3]);
      expect(states(impl, 1, 2, 3)).toEqual(["approved", "approved", "approved"]);
      expect(record(impl, 1).applyError).toBeUndefined();
    });
  });

  it("rejects a staged action that can never apply, with what it takes along, and goes on",
      async () => {
    const calls: number[][] = [];
    const rejected: number[] = [];
    const {visit} = await workspace({
      async applyActions(_view: BranchView, actions: number[]): Promise<ApplyActionsResult> {
        calls.push(actions);
        return actions[0] === 1
          ? {applied: [], failed: {action: 1, message: "Gone.", retryable: false}}
          : {applied: actions};
      },
      async rejectAction(action: number) {
        rejected.push(action);
        return {rejected: [2]};
      },
    });
    await visit(async impl => {
      await impl.adoptsBranches(GK);
      // Submitted together, before the first at-once apply has the owner's profile to apply as.
      await impl.submitAction(GK, 1, description(), STAGED);
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.submitAction(GK, 3, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1, 2, 3)).toEqual(["rejected", "rejected", "approved"]);
      expect(rejected).toEqual([1]);
      expect(calls).toEqual([[1, 2, 3], [3]]);
      expect(record(impl, 1)).toMatchObject({
        resolvedBy: USER, applyError: {message: "Gone.", retryable: false},
      });
    });
  });

  it("says an action may have applied when the workspace restarted during its apply",
      async () => {
    const {visit} = await workspace({
      applyActions: () => new Promise<ApplyActionsResult>(() => {}),
    });
    await expect(visit(async impl => {
      await impl.adoptsBranches(GK);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(GK, 2, description(), CHAT_B);
      void impl.acceptBranch(1, impl.branchSnapshot(1), USER).catch(() => {});
      await vi.waitFor(() => expect(record(impl, 1).applying).toBe(true));
      await impl.ctx.storage.sync();
      impl.ctx.abort("Injected reset during an apply");
    })).rejects.toThrow(/Injected reset/);
    await visit(impl => {
      expect(record(impl, 1)).toMatchObject({state: "pending", applying: true, applyError: {
        message: "The workspace restarted while this was being applied.",
        retryable: true, outcomeUnknown: true,
      }});
      expect(record(impl, 2).applyError).toBeUndefined();
    });
  });

  it("holds a staged action the provider may have applied anyway, with what follows, for a user",
      async () => {
    const rejected: number[] = [];
    const unknown =
        {action: 1, message: "Timed out.", retryable: false, outcomeUnknown: true} as const;
    const {visit} = await workspace({
      // As the kit answers: the same failure each time it is named, never dispatched again.
      async applyActions(_view: BranchView, actions: number[]): Promise<ApplyActionsResult> {
        return actions[0] === 1 ? {applied: [], failed: unknown} : {applied: actions};
      },
      async rejectAction(action: number) { rejected.push(action); },
    });
    await visit(async impl => {
      await impl.adoptsBranches(GK);
      await impl.submitAction(GK, 1, description(), STAGED);
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      await impl.submitAction(GK, 3, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1, 2, 3)).toEqual(["pending", "pending", "pending"]);
      expect(rejected).toEqual([]);
      expect(record(impl, 1).applyError)
          .toEqual({message: "Timed out.", retryable: false, outcomeUnknown: true});

      // Once a user denies it, what followed applies.
      await impl.rejectPendingAction(record(impl, 1), USER);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1, 2, 3)).toEqual(["rejected", "approved", "approved"]);
    });
  });

  it("is discarded newest first, leaving the chats' actions",
      async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      holdStaging(impl);
      await impl.submitAction(GK, 1, description(), STAGED);
      await impl.submitAction(GK, 2, description(), CHAT_A);
      await impl.submitAction(GK, 3, description(), STAGED);
    });
    using overseer = await client();
    await overseer.discardStagedActions();
    expect((await overseer.getMetadata()).stagedActions).toBeUndefined();
    await visit(impl => {
      expect(gatekeeper.rejected).toEqual([3, 1]);
      expect(states(impl, 1, 2, 3)).toEqual(["rejected", "pending", "rejected"]);
      expect(record(impl, 1).resolvedBy).toEqual(USER);
    });
  });

  it("is waited for by a chat's accept, which applies what staging still holds", async () => {
    const parked = Promise.withResolvers<void>();
    const applied: number[] = [];
    const {visit} = await workspace({
      async applyAction(action: number) {
        if (action === 1) await parked.promise;
        applied.push(action);
      },
    });
    await visit(async impl => {
      await impl.drainAutoApprovals(GK);  // the owner's profile, so the drain starts at once
      await impl.submitAction(GK, 1, description(), STAGED);
      await impl.submitAction(GK, 2, description(), CHAT_A);
      const accept = impl.acceptBranch(1, impl.branchSnapshot(1), USER);
      parked.resolve();
      await expect(accept).resolves.toBe(true);
      expect(applied).toEqual([1, 2]);
      expect(record(impl, 1)).toMatchObject({autoApproved: true});
    });
  });
});

describe("staging while a \"use\" collaborator uses the gadget", () => {
  const GADGET: GatekeeperCaller = {from: "gadget", gadgetId: 9};
  const use = (impl: Impl, gadgetId = 9) =>
    impl.joinSession({kind: "use", profileId: "bob"}, gadgetId);

  it("holds the gadget's actions, and what follows them, until staging is accepted", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      const leave = use(impl);
      await impl.submitAction(GK, 1, description(true), GADGET);
      leave();
      await impl.submitAction(GK, 2, description(true), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1, 2)).toEqual(["pending", "pending"]);
      expect(gatekeeper.applied).toEqual([]);
    });
    using overseer = await client();
    expect((await overseer.getMetadata()).stagedActions).toBe(2);
    expect(await overseer.acceptStagedActions()).toEqual({outcome: "applied"});
    await visit(impl => {
      expect(gatekeeper.applied).toEqual([1, 2]);
      expect(record(impl, 1)).toMatchObject({resolvedBy: USER, autoApproved: false});
    });
  });

  it("holds them for a minute after the collaborator leaves, and no longer", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      use(impl)();
      now.mockReturnValue(1_059_999);
      await impl.submitAction(GK, 1, description(), GADGET);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1)).toEqual(["pending"]);
      await impl.rejectPendingAction(record(impl, 1), USER);

      now.mockReturnValue(1_060_000);
      await impl.submitAction(GK, 2, description(), GADGET);
      await impl.drainAutoApprovals(GK);
      expect(gatekeeper.applied).toEqual([2]);
    });
  });

  it("applies at once what the gadget does while a collaborator is only being admitted to it",
      async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      // As authorizeGadget() holds it while it asks the collaborator for an account.
      const leave = impl.joinSession({kind: "use", profileId: "bob"}, 9, true);
      await impl.submitAction(GK, 1, description(), GADGET);
      // Cancelled: the collaborator was given nothing, so nothing waits out the minute after.
      leave();
      await impl.submitAction(GK, 2, description(), GADGET);
      await impl.drainAutoApprovals(GK);
      expect(gatekeeper.applied).toEqual([1, 2]);
    });
  });

  it("applies at once what another gadget, a chat's gadget or a \"build\" collaborator's does",
      async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      use(impl, 8);
      impl.joinSession({kind: "build", profileId: "carol"});
      await impl.submitAction(GK, 1, description(), GADGET);
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(gatekeeper.applied).toEqual([1, 2]);

      use(impl);
      await impl.submitAction(GK, 3, description(), {...GADGET, chatId: 1});
      expect(record(impl, 3).heldForReview).toBeUndefined();
    });
  });

  it("applies at once what a rule covers, for who enabled it", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      impl.storage.autoApproveTags.put({gatekeeperId: GK, actionKind: EDITS, enabledBy: CAROL});
      use(impl);
      await impl.submitAction(GK, 1, description(true), GADGET);
      await impl.drainAutoApprovals(GK);
      expect(gatekeeper.applied).toEqual([1]);
      expect(record(impl, 1)).toMatchObject({resolvedBy: CAROL, autoApproved: true});
    });
  });

  it("holds what a rule covered once the rule is removed, until one covers it again", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    using overseer = await client();
    await visit(async impl => {
      use(impl);
      await impl.submitAction(GK, 1, description(true), GADGET);
    });
    await overseer.setAutoApprovedActionKind(GK, EDITS);
    await visit(async impl => {
      await impl.submitAction(GK, 2, description(true), GADGET);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1, 2)).toEqual(["pending", "pending"]);
    });
    await overseer.removeAutoApprovedActionKind(GK, "edit");
    await visit(async impl => {
      await impl.rejectPendingAction(record(impl, 1), USER);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 2)).toEqual(["pending"]);
      expect(gatekeeper.applied).toEqual([]);
    });
    await overseer.setAutoApprovedActionKind(GK, EDITS);
    await visit(async impl => {
      await impl.drainAutoApprovals(GK);
      expect(gatekeeper.applied).toEqual([2]);
    });
  });

  it("stops at what a rule covered once the rule is removed while an earlier one applies",
      async () => {
    const parked = Promise.withResolvers<void>();
    const applying = Promise.withResolvers<void>();
    const applied: number[] = [];
    const {visit} = await workspace({
      async applyAction(action: number) {
        if (action === 2) {
          applying.resolve();
          await parked.promise;
        }
        applied.push(action);
      },
      async rejectAction() {},
    });
    await visit(async impl => {
      use(impl);
      await impl.submitAction(GK, 1, description(true), GADGET);
      impl.storage.autoApproveTags.put({gatekeeperId: GK, actionKind: EDITS, enabledBy: CAROL});
      await impl.submitAction(GK, 2, description(true), GADGET);
      await impl.submitAction(GK, 3, description(true), GADGET);
      await impl.drainAutoApprovals(GK);
      // Denying the held write lets one drain take both that the rule covered.
      await impl.rejectPendingAction(record(impl, 1), USER);
      const drain = impl.drainAutoApprovals(GK);
      await applying.promise;
      impl.storage.autoApproveTags.delete(`${GK}:edit`);
      parked.resolve();
      await drain;
      expect(applied).toEqual([2]);
      expect(states(impl, 2, 3)).toEqual(["approved", "pending"]);
    });
  });

  it.each([
    ["an action its author did not judge auto-approvable", true, false, false],
    ["an action no rule covers", false, true, false],
    ["restricted data in the workspace", true, true, true],
  ])("holds %s", async (_name, rule, autoApprovable, restricted) => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    using overseer = await client();
    if (rule) await overseer.setAutoApprovedActionKind(GK, EDITS);
    await visit(async impl => {
      if (restricted) holdStaging(impl);
      use(impl);
      await impl.submitAction(GK, 1, description(autoApprovable), GADGET);
      impl.storage.containsRestrictedData.put(false);
      await impl.drainAutoApprovals(GK);
      expect(record(impl, 1).heldForReview).toBe(true);
      expect(states(impl, 1)).toEqual(["pending"]);
      expect(gatekeeper.applied).toEqual([]);
    });
  });

  it("keeps holding what it held before a rule was enabled", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      use(impl);
      await impl.submitAction(GK, 1, description(true), GADGET);
    });
    using overseer = await client();
    await overseer.setAutoApprovedActionKind(GK, EDITS);
    await visit(async impl => {
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1)).toEqual(["pending"]);
      expect(gatekeeper.applied).toEqual([]);
    });
  });
});

describe("staging pending from before it applied at once", () => {
  const HOOK: GatekeeperCaller = {from: "hook", gadgetId: 9};

  it("is held, with what follows it, through auto-accepts, until staging is accepted",
      async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client, userId} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await upgradeWith(impl, async () => {
        await impl.submitAction(GK, 1, description(true), STAGED);
        await impl.submitAction(GK, 2, description(true), HOOK);
      });
      await impl.submitAction(GK, 3, description(true), STAGED);
      await impl.drainAutoApprovals(GK);
      await impl.submitAction(GK, 4, description(true), CHAT_A);
      await impl.autoAcceptBranch(1, userId);
      startTurn(impl, userId, 2);
      await impl.submitAction(GK, 5, description(true, true), {from: "agent", chatId: 2});
      expect(impl.consumeCapturedActions(2)?.awaitDecision).toBe(true);
      expect(states(impl, 1, 2, 3, 4, 5)).toEqual(Array(5).fill("pending"));
      expect(gatekeeper.applied).toEqual([]);
    });
    using overseer = await client();
    expect((await overseer.getMetadata()).stagedActions).toBe(3);
    expect(await overseer.acceptStagedActions()).toEqual({outcome: "applied"});
    await visit(async impl => {
      expect(gatekeeper.applied).toEqual([1, 2, 3]);
      expect(states(impl, 1, 2, 3, 4)).toEqual(["approved", "approved", "approved", "pending"]);
      expect(record(impl, 1)).toMatchObject({resolvedBy: USER, autoApproved: false});
      await impl.submitAction(GK, 6, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(gatekeeper.applied).toEqual([1, 2, 3, 6]);
    });
  });

  it("is rejected by a discard, after which staging applies at once again", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await upgradeWith(impl, () => impl.submitAction(GK, 1, description(), STAGED));
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1, 2)).toEqual(["pending", "pending"]);
    });
    using overseer = await client();
    await overseer.discardStagedActions();
    await visit(async impl => {
      expect(gatekeeper.rejected).toEqual([2, 1]);
      await impl.submitAction(GK, 3, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(gatekeeper.applied).toEqual([3]);
    });
  });

  it("is released by denying it, and what followed it applies in order at the next apply",
      async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit, client} = await workspace(gatekeeper.facet);
    let held = 0;
    await visit(async impl => {
      await upgradeWith(impl, () => impl.submitAction(GK, 1, description(), STAGED));
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      held = record(impl, 1).id;
    });
    using overseer = await client();
    await overseer.rejectAction(held);
    await visit(async impl => {
      expect(states(impl, 1, 2)).toEqual(["rejected", "pending"]);
      await impl.submitAction(GK, 3, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(gatekeeper.applied).toEqual([2, 3]);
    });
  });

  it("is applied by accepting a chat on its connection, ahead of the chat's own", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await upgradeWith(impl, () => impl.submitAction(GK, 1, description(), STAGED));
      await impl.submitAction(GK, 2, description(), CHAT_A);
      await expect(impl.acceptBranch(1, impl.branchSnapshot(1), USER)).resolves.toBe(true);
      expect(gatekeeper.applied).toEqual([1, 2]);
      expect(record(impl, 1)).toMatchObject({resolvedBy: USER, autoApproved: false});
    });
  });

  it("is nothing in a workspace that had none", async () => {
    const gatekeeper = legacyGatekeeper();
    const {visit} = await workspace(gatekeeper.facet);
    await visit(async impl => {
      await upgradeWith(impl, () => impl.submitAction(GK, 1, description(), CHAT_A));
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(states(impl, 1, 2)).toEqual(["pending", "approved"]);
    });
  });
});

describe("staging during a chat's accept", () => {
  it("applies a staged action submitted meanwhile after the chat's actions", async () => {
    const parked = Promise.withResolvers<void>();
    const applying = Promise.withResolvers<void>();
    const applied: number[] = [];
    const {visit} = await workspace({
      async applyAction(action: number) {
        if (action === 1) {
          applying.resolve();
          await parked.promise;
        }
        applied.push(action);
      },
    });
    await visit(async impl => {
      await impl.drainAutoApprovals(GK);  // the owner's profile, so the drain starts at once
      await impl.submitAction(GK, 1, description(), CHAT_A);
      const accept = impl.acceptBranch(1, impl.branchSnapshot(1), USER);
      await applying.promise;
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(applied).toEqual([]);
      parked.resolve();
      await expect(accept).resolves.toBe(true);
      await vi.waitFor(() => expect(applied).toEqual([1, 2]));
      expect(states(impl, 1, 2)).toEqual(["approved", "approved"]);
    });
  });
});

describe("staging during an accept of staging", () => {
  it("applies a staged action submitted meanwhile once the accept is done", async () => {
    const parked = Promise.withResolvers<void>();
    const applying = Promise.withResolvers<void>();
    const applied: number[] = [];
    let refuse = true;
    const {visit} = await workspace({
      async applyAction(action: number) {
        if (refuse) throw new Error("Try again.");
        if (action === 1) {
          applying.resolve();
          await parked.promise;
        }
        applied.push(action);
      },
    });
    await visit(async impl => {
      await impl.submitAction(GK, 1, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(record(impl, 1).applyError?.retryable).toBe(true);
      refuse = false;
      const accept = impl.acceptBranch(null, impl.branchSnapshot(null), USER);
      await applying.promise;
      await impl.submitAction(GK, 2, description(), STAGED);
      await impl.drainAutoApprovals(GK);
      expect(applied).toEqual([]);
      parked.resolve();
      await expect(accept).resolves.toBe(true);
      await vi.waitFor(() => expect(applied).toEqual([1, 2]));
      expect(states(impl, 1, 2)).toEqual(["approved", "approved"]);
    });
  });
});

describe("gadgets", () => {
  const branchGadgets = (impl: Impl, chatId: number) =>
    impl.chatMetaForClient(impl.storage.chatMeta.get(chatId)!).branchGadgets;

  it("run on a chat's branch while it has pending actions or an agent invoked them",
      async () => {
    const {visit} = await workspace(legacyGatekeeper().facet);
    await visit(async impl => {
      holdStaging(impl);
      addGadget(impl, 10);
      addGadget(impl, 11);
      expect(branchGadgets(impl, 1)).toBeUndefined();

      // An agent turn's call puts the gadget on the branch.
      vi.spyOn(impl, "getGadgetFacet").mockResolvedValue({} as never);
      await impl.startGatekeeperSession({type: "gadget", id: 11}, AGENT_A);
      expect(branchGadgets(impl, 1)).toEqual([11]);
      expect(impl.getGadgetFacet).toHaveBeenCalledWith(11, 1);

      // So does its export of one.
      await impl.startGatekeeperSession({type: "exports", id: 10}, AGENT_A);
      expect(branchGadgets(impl, 1)).toEqual([10, 11]);

      // A pending action on the branch puts every gadget there; a staged one does not.
      await impl.submitAction(GK, 1, description(), STAGED);
      expect(branchGadgets(impl, 2)).toBeUndefined();
      await impl.submitAction(GK, 2, description(), CHAT_B);
      const meta = impl.chatMetaForClient(impl.storage.chatMeta.get(2)!);
      expect(meta).toMatchObject({pendingActions: 1, branchGadgets: [10, 11]});
      await impl.discardBranch(2, 0, USER);
      expect(branchGadgets(impl, 2)).toBeUndefined();
    });
  });

  it("are sent again in a chat's metadata as its actions come and go", async () => {
    const {visit} = await workspace(legacyGatekeeper().facet);
    await visit(async impl => {
      const sent: (number | undefined)[] = [];
      impl.storage.chatMeta.subscribe({
        add: () => {},
        update: (_old, meta) => { sent.push(impl.chatMetaForClient(meta).pendingActions); },
        remove: () => {},
      });
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.discardBranch(1, 0, USER);
      expect(sent).toEqual([1, undefined]);
    });
  });

  it("restart on the branch a denial says was built on, or everywhere for a staged one",
      async () => {
    const {visit} = await workspace({
      async applyActions(_view: BranchView, actions: number[]) { return {applied: actions}; },
      async rejectAction() { return {restart: true}; },
    });
    await visit(async impl => {
      await impl.adoptsBranches(GK);
      holdStaging(impl);
      addGadget(impl, 10);
      addGadget(impl, 11);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      await impl.submitAction(GK, 2, description(), CHAT_A);
      await impl.submitAction(GK, 3, description(), STAGED);
      // Gadget 10 runs on chat 1's branch, and 11 outside any chat.
      await impl.getGadgetFacetFetcher(10, 1);
      await impl.getGadgetFacetFetcher(11);
      const abort = vi.spyOn(impl.ctx.facets, "abort");
      const aborted = () => abort.mock.calls.map(([name]) => name).toSorted();

      await impl.rejectPendingAction(record(impl, 1), USER);
      expect(aborted()).toEqual([impl.gadgetFacetName(10)]);
      abort.mockClear();
      await impl.rejectPendingAction(record(impl, 3), USER);
      expect(aborted()).toEqual([impl.gadgetFacetName(10), impl.gadgetFacetName(11)]);
    });
  });

  it("restart everywhere on a denial of an action from before its gatekeeper adopted branches",
      async () => {
    const facet: Record<string, unknown> = {
      async applyAction() {},
      async rejectAction() { return {restart: true}; },
    };
    const {visit} = await workspace(facet);
    await visit(async impl => {
      addGadget(impl, 10);
      addGadget(impl, 11);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      facet.applyActions = async (_view: BranchView, actions: number[]) => ({applied: actions});
      expect(await impl.adoptsBranches(GK)).toBe(true);
      // Gadget 10 runs on chat 2's branch, and 11 outside any chat.
      await impl.submitAction(GK, 2, description(), CHAT_B);
      await impl.getGadgetFacetFetcher(10, 2);
      await impl.getGadgetFacetFetcher(11);
      const abort = vi.spyOn(impl.ctx.facets, "abort");

      await impl.rejectPendingAction(record(impl, 1), USER);
      expect(abort.mock.calls.map(([name]) => name).toSorted())
          .toEqual([impl.gadgetFacetName(10), impl.gadgetFacetName(11)]);
    });
  });

  it("restart everywhere on a denial at a gatekeeper that has not adopted branches", async () => {
    const {visit} = await workspace({
      async applyAction() {},
      async rejectAction() { return {restart: true}; },
    });
    await visit(async impl => {
      addGadget(impl, 10);
      addGadget(impl, 11);
      await impl.submitAction(GK, 1, description(), CHAT_A);
      // Gadget 10 runs on chat 2's branch, and 11 outside any chat.
      await impl.submitAction(GK, 2, description(), CHAT_B);
      await impl.getGadgetFacetFetcher(10, 2);
      await impl.getGadgetFacetFetcher(11);
      const abort = vi.spyOn(impl.ctx.facets, "abort");

      await impl.rejectPendingAction(record(impl, 1), USER);
      expect(abort.mock.calls.map(([name]) => name).toSorted())
          .toEqual([impl.gadgetFacetName(10), impl.gadgetFacetName(11)]);
    });
  });

  it("tell the agent when a denied action may have been applied anyway", async () => {
    // The failure is recorded as late as the gatekeeper's rejectAction(), as an apply that was in
    // flight when the denial read the record would.
    let fail = () => {};
    const {visit, client} = await workspace({
      async applyAction() {},
      async rejectAction() { fail(); return {restart: true}; },
    });
    const id = await visit(async impl => {
      await impl.submitAction(GK, 1, description(), AGENT_A);
      const {id} = record(impl, 1);
      fail = () => {
        impl.storage.actions.put({
          ...record(impl, 1),
          applyError: {message: "Timed out.", retryable: false, outcomeUnknown: true},
        });
      };
      return id;
    });
    using overseer = await client();
    await overseer.rejectAction(id);
    expect(await visit(impl => [...impl.storage.chats.list({prefix: chatKeyPrefix(1)})]
        .filter(msg => msg.type === "actionDenied")))
        .toEqual([expect.objectContaining({actionId: id, outcomeUnknown: true})]);
  });

  it("tell a chat's agent of a denial its simulated work was built on", async () => {
    const restart = {value: true};
    const run = async (caller: GatekeeperCaller) => {
      const {visit, client} = await workspace({
        async applyAction() {},
        async rejectAction() { return {restart: restart.value}; },
      });
      const id = await visit(async impl => {
        await impl.submitAction(GK, 1, description(), caller);
        return record(impl, 1).id;
      });
      using overseer = await client();
      await overseer.rejectAction(id);
      return visit(impl => [...impl.storage.chats.list({prefix: chatKeyPrefix(1)})]
          .filter(msg => msg.type === "actionDenied")
          .map(msg => msg.type === "actionDenied" && {actionId: msg.actionId, title: msg.title}));
    };
    expect(await run(AGENT_A))
        .toEqual([{actionId: expect.any(Number), title: "Set the value"}]);
    expect(await run(CHAT_A)).toHaveLength(1);
    restart.value = false;
    expect(await run(AGENT_A)).toEqual([]);
  });

  it("include a gadget created later, in the metadata of a forked chat", async () => {
    const {visit} = await workspace(legacyGatekeeper().facet);
    await visit(async impl => {
      addGadget(impl, 10);
      setMode(impl, 1, "fork");
      const sent: (number[] | undefined)[] = [];
      impl.storage.chatMeta.subscribe({
        add: () => {},
        update: (_old, meta) => { sent.push(impl.chatMetaForClient(meta).branchGadgets); },
        remove: () => {},
      });
      addGadget(impl, 11);
      await vi.waitFor(() => expect(sent.at(-1)).toEqual([10, 11]));
    });
  });
});
