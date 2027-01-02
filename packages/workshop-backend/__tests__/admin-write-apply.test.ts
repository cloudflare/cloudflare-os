// An admin write as its workspace runs it (OverseerDurableObject.applyAdminWrite()): what it
// refuses before writing or recording anything, that the record comes before the effect, which
// operation each action runs and with what, and that the workspace keeps no note of it. Then
// what a rollback checks and settles before it asks the platform to restore the workspace. Then a
// grant to read the workspace's content that a super admin approved
// (OverseerDurableObject.grantAdminContent()), which enters nothing in the action log, and its
// ending by an admin (OverseerDurableObject.endAdminGrant()).
//
// Runs against a real OverseerDurableObject (the TEST_OVERSEER binding) whose impl.env is replaced
// per test: the write path must read the environment only through it. The deployment-wide log is
// the real AdminAuditDurableObject the Overseer reaches through ctx.exports, read back through the
// TEST_ADMIN_AUDIT binding. What the workspace's owner is shown is read through a real owner
// session opened on the same object.

import { describe, expect, it, vi } from "vitest";
import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  ADMIN_ACCESS_ERROR_CODES, ADMIN_GRANT_ERROR_CODES, ADMIN_GRANT_LIFETIME_SECONDS,
  MAX_ADMIN_AUDIT_ARG_LENGTH, getAdminAccessErrorCode, getAdminGrantErrorCode,
  type ActionLogEntry, type AdminAccessGrant, type AdminAuditRecord, type AdminGrantRecord,
  type AdminWriteAction, type AdminWriteArgs, type AdminWriteRecord,
  type AiChatAuthorInfo, type Overseer,
} from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { AdminAuditDurableObject } from "../src/admin-audit.js";
import type { AdminSettings } from "../src/admin-settings.js";
import type { AdminWriteCall } from "../src/admin-writes.js";
import { namedUser, type AdminContentGrantCall, type AdminGrantActor } from "../src/admin-access.js";
import { ADMIN_CONFIG_KEY } from "../src/storage-schema/blueprints-kv.js";
import { putAction } from "./fixtures.js";
// Load the whole backend (the pool's `main`) up front, so its slow load does not count against the
// first test's timeout.
import "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_ADMIN_AUDIT: DurableObjectNamespace<AdminAuditDurableObject>;
    TEST_ADMIN_SETTINGS: DurableObjectNamespace<AdminSettings>;
  }
}

// The pool's ADMINS.
const ADMIN = "deployment-admin@example.test";
// A second admin, whom the tests' environment adds: the requester of a content access request.
// ADMIN is the environment's one super admin.
const REQUESTER = "requester-admin@example.test";
const ADMIN_PROFILE: AiChatAuthorInfo = { type: "user", id: ADMIN, name: "Ada Admin" };
const OWNER: AiChatAuthorInfo = { type: "user", id: "owner@example.test", name: "Owner" };
const BOB: AiChatAuthorInfo = { type: "user", id: "bob@example.test", name: "Bob" };
const AGENT: AiChatAuthorInfo = { type: "agent", id: "first-model", name: "First" };
const REASON = "Support ticket 42";
const SESSION_ID = "admin-session";
// The pool sets no ADMIN_AUDIT_RETENTION_MIN_DAYS, so retention is at least 90 days.
const RETENTION = 90;

const CHAT_ID = 1;

// The instant the tests roll back to, as a write keeps it: an hour ago.
const ROLLBACK_TO = new Date(Date.now() - 60 * 60 * 1000).toISOString();

// When the fake owner's account says a rollback it holds a pending record of was recorded: later
// than any grant the tests give.
const RECORDED_AT = new Date(Date.now() + 60_000);

// A user object's id, as the fake namespace derives it from the account's name.
function userIdOf(name: string): string {
  return `user-do:${name}`;
}
const OWNER_USER_ID = userIdOf(OWNER.id);

type Workspace = {
  impl: any;
  instance: OverseerDurableObject;
  state: DurableObjectState;
  id: string;
  // The accounts that exist, by name: what whoami() and whoamiIfExists() answer.
  accounts: Map<string, AiChatAuthorInfo>;
  // The ids of the user objects told to forget what they hold of the workspace's chats, and of
  // those told to record that it is being rolled back.
  forgot: string[];
  recorded: string[];
  // Both, in the order the accounts were told, with the bookmarks an account was told to keep.
  told: string[];
  // Until when each account was given to forget, and the undo bookmarks the owner's was told to
  // keep, each with the record it is for.
  deadlines: number[];
  kept: unknown[][];
  // The generation each account was told to take nothing from before, and the attempt the
  // owner's was told to record, with until when.
  floors: number[];
  attempts: number[][];
  // The attempt the owner's account holds a pending record of, and those it was told to
  // withdraw.
  pending?: number;
  withdrew: number[];
  // What the owner's account says undoes the last rollback, with the hooks on in what its
  // bookmark names.
  undo?: { at: Date; bookmark: string; hooks?: { id: number; binding?: string }[] };
  // When the owner's account says the workspace was last rolled back, or a refusal to say.
  rolledBackAt?: Date | Error;
  // How many times an account was asked that, and what happens while it answers.
  asked: number;
  whileAsked?: () => void;
};

// The fake user objects: each answers what a workspace asks of an account, and nothing is kept.
function fakeUsers(ws: Workspace) {
  let user = (id: string) => {
    let profile = ws.accounts.get(id.slice(userIdOf("").length));
    return {
      id,
      whoami: async () => {
        if (!profile) throw new Error(`No account behind ${id}.`);
        return profile;
      },
      whoamiIfExists: async () => profile ?? null,
      listGatekeeperVendors: async () => [],
      setWorkspaceLastActive: async () => {},
      recordSharedWorkspaceOpen: async () => {},
      workspaceRemoved: async () => {},
      messageArrived: async () => {},
      forgetWorkspaceUnread: async (workspaceId: string, deadline: number, generation: number) => {
        expect(workspaceId).toBe(ws.id);
        ws.forgot.push(id);
        ws.deadlines.push(deadline);
        ws.floors.push(generation);
        ws.told.push(`forgot ${id}`);
      },
      recordWorkspaceRollback: async (workspaceId: string, deadline: number, generation: number) => {
        expect(workspaceId).toBe(ws.id);
        ws.recorded.push(id);
        ws.attempts.push([deadline, generation]);
        ws.pending = generation;
        ws.told.push(`recorded ${id}`);
      },
      keepWorkspaceRollbackUndo: async (workspaceId: string, generation: number, bookmark: string,
          hooks: unknown[]) => {
        expect(workspaceId).toBe(ws.id);
        ws.kept.push([id, generation, bookmark, hooks]);
        if (ws.pending === generation) ws.pending = undefined;
        ws.told.push(`kept ${id}`);
      },
      withdrawWorkspaceRollback: async (workspaceId: string, generation: number) => {
        expect([id, workspaceId]).toStrictEqual([OWNER_USER_ID, ws.id]);
        ws.withdrew.push(generation);
        if (ws.pending === generation) ws.pending = undefined;
      },
      workspaceRollbackUndo: async (workspaceId: string) => {
        expect([id, workspaceId]).toStrictEqual([OWNER_USER_ID, ws.id]);
        return ws.undo ?? null;
      },
      workspaceRolledBackAt: async (workspaceId: string) => {
        expect([id, workspaceId]).toStrictEqual([OWNER_USER_ID, ws.id]);
        ws.asked++;
        ws.whileAsked?.();
        if (ws.rolledBackAt instanceof Error) throw ws.rolledBackAt;
        // A rollback still pending counts as one that happened.
        return ws.pending !== undefined ? RECORDED_AT : ws.rolledBackAt ?? null;
      },
      getWorkspace: async () => null,
      getGadget: async () => null,
    };
  };
  return {
    idFromString: (id: string) => id,
    idFromName: userIdOf,
    get: user,
    getByName: (name: string) => user(userIdOf(name)),
  };
}

// Sets impl.env to the pool's env with writes on, both admins, a fake BLUEPRINTS serving a config
// whose inspection level is "metadata", and `vars`.
function setEnv(ws: Workspace, vars: Record<string, unknown> = {}): void {
  let config = JSON.stringify(
      { adminWorkspaceAccess: "metadata", adminAuditRetentionDays: RETENTION });
  ws.impl.env = {
    ...env,
    ADMINS: [ADMIN, REQUESTER],
    SUPER_ADMINS: [ADMIN],
    ADMIN_WORKSPACE_WRITES: "on",
    BLUEPRINTS: { get: async (key: string) => key === ADMIN_CONFIG_KEY ? config : null },
    ...vars,
  };
}

async function withWorkspace(fn: (ws: Workspace) => Promise<void>,
                             opts: { seed?: boolean } = {}): Promise<void> {
  let stub = env.TEST_OVERSEER.getByName(`admin-write-${crypto.randomUUID()}`);
  await runInDurableObject(stub, async (instance: OverseerDurableObject, state) => {
    let impl = (instance as unknown as { impl: any }).impl;
    let ws: Workspace = {
      impl, instance, state, id: state.id.toString(),
      accounts: new Map([[OWNER.id, OWNER], [ADMIN, ADMIN_PROFILE], [BOB.id, BOB]]),
      forgot: [], recorded: [], told: [], deadlines: [], kept: [], floors: [], attempts: [],
      withdrew: [], asked: 0,
    };
    setEnv(ws);
    if (opts.seed ?? true) seed(ws);
    await fn(ws);
  });
}

// An initialised workspace: its owner, a title, an idle chat and two connections.
function seed(ws: Workspace): void {
  let impl = ws.impl;
  impl.directories = {
    getByName: () => ({ syncWorkspace: async () => {}, removeWorkspace: async () => {} }),
  };
  impl.users = fakeUsers(ws);
  // The two side effects of opening a session that call out to the owner's account.
  impl.ensureAmbientCapsules = async () => {};
  impl.markListingDirty = () => {};
  impl.ownerId = OWNER_USER_ID;
  impl.ownerProfileId = OWNER.id;
  impl.storage.ownerId.put(OWNER_USER_ID);
  impl.storage.title.put("Quarterly plan");

  impl.storage.chatMeta.put(
      { id: CHAT_ID, title: "Plans", mode: "auto", started: new Date(0), lastActive: new Date(0) });
}

// A write as AdminApiImpl.writeWorkspace() hands one over: made by ADMIN.
function callOf(action: AdminWriteAction, args: AdminWriteArgs = {},
                overrides: Partial<AdminWriteCall> = {}): AdminWriteCall {
  return {
    action, args, reason: REASON, admin: ADMIN, sessionId: SESSION_ID, via: "api", ...overrides,
  };
}

// The code a call is refused with, of either family.
async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    return getAdminAccessErrorCode(err) ?? getAdminGrantErrorCode(err) ?? `uncoded: ${String(err)}`;
  }
  throw new Error("Expected a refusal.");
}

// The deployment-wide log's write records for this workspace, oldest first.
async function deploymentRecords(ws: Workspace): Promise<AdminWriteRecord[]> {
  return (await workspaceRecords(ws)).filter(record => record.kind === "write");
}

// The deployment-wide log's grant records for this workspace, oldest first.
async function grantRecords(ws: Workspace): Promise<AdminGrantRecord[]> {
  return (await workspaceRecords(ws)).filter(record => record.kind === "grant");
}

// Every record the deployment-wide log holds for this workspace, oldest first.
async function workspaceRecords(ws: Workspace): Promise<AdminAuditRecord[]> {
  let page = await env.TEST_ADMIN_AUDIT.getByName("")
      .list({ workspace: ws.id, limit: 200 }, RETENTION);
  return page.records.toReversed();
}

// Everything the workspace stores, keys and values, but the journal of chats awaiting fan-out:
// the seed's chat is in it until its drain clears it, in its own time.
function stored(ws: Workspace): [string, unknown][] {
  return [...ws.state.storage.kv.list()].filter(([key]) => !key.startsWith("dirtyChats:"));
}

// Runs `fn` over a real owner session on the workspace: what its owner reads and decides.
async function asOwner<T>(ws: Workspace, fn: (client: Overseer) => Promise<T>): Promise<T> {
  // Disposed with the session: the session holds a duplicate of the stub until then.
  using notifyClosed = new NativeRpcStub<() => void>(() => {});
  using client = await ws.instance.open(OWNER_USER_ID, OWNER.id, notifyClosed);
  return await fn(client);
}

// A subscriber to the action log that keeps the entries it is delivered. A native stub over a
// plain object forwards onRpcBroken(), which a "build" session's subscription calls.
function actionSubscriber() {
  let delivered: ActionLogEntry[] = [];
  let stub = new NativeRpcStub({
    ready: async () => {}, onRpcBroken: () => {},
    entry: async (entry: ActionLogEntry) => { delivered.push(entry); },
  } as any) as any;
  return { stub, delivered, [Symbol.dispose]: () => stub[Symbol.dispose]() };
}

describe("refusals that write and record nothing", () => {
  it("refuses an uninitialised workspace without initialising it", () => withWorkspace(async ws => {
    expect(await codeOf(ws.instance.applyAdminWrite(callOf("restartWorkspace"))))
        .toBe(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);
    expect(stored(ws)).toStrictEqual([]);
    expect(await deploymentRecords(ws)).toStrictEqual([]);
  }, { seed: false }));

  it("refuses an admin who is no longer one", () => withWorkspace(async ws => {
    let before = stored(ws);
    expect(await codeOf(ws.instance.applyAdminWrite(
        callOf("stopAgent", { chatId: CHAT_ID }, { admin: OWNER.id }))))
        .toBe(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    expect(stored(ws)).toStrictEqual(before);
    expect(await deploymentRecords(ws)).toStrictEqual([]);

    // The admin's own call runs.
    await ws.instance.applyAdminWrite(callOf("stopAgent", { chatId: CHAT_ID }));
    expect(await deploymentRecords(ws)).toMatchObject([{ admin: ADMIN }]);
  }));

  it.each([
    ["unset", undefined], ["off", "off"], ["a value that is not \"on\"", "true"],
  ])("refuses while ADMIN_WORKSPACE_WRITES is %s", (_name, value) => withWorkspace(async ws => {
    // Set only through the OverseerImpl's environment, the one the write path may read.
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: value });
    let before = stored(ws);
    expect(await codeOf(ws.instance.applyAdminWrite(callOf("stopAgent", { chatId: CHAT_ID }))))
        .toBe(ADMIN_ACCESS_ERROR_CODES.writesOff);
    expect(stored(ws)).toStrictEqual(before);
    expect(await deploymentRecords(ws)).toStrictEqual([]);
  }));

  it.each([
    ["a blank reason", {}, { reason: "   " }],
    ["a via that is no AdminVia", {}, { via: "browser" }],
    ["no agent through the admin connection", {}, { via: "gatekeeper" }],
    ["an agent through any other via", {}, { agent: { workspaceId: "agent-workspace" } }],
    ["arguments the action does not take", { gadgetId: 3 }, {}],
    ["a missing argument", { chatId: undefined }, {}],
  ])("rejects a call with %s", (_name, args, overrides) => withWorkspace(async ws => {
    let before = stored(ws);
    let call = callOf("stopAgent", { chatId: CHAT_ID, ...args } as AdminWriteArgs,
        overrides as unknown as Partial<AdminWriteCall>);
    await expect(ws.instance.applyAdminWrite(call)).rejects.toBeInstanceOf(TypeError);
    expect(stored(ws)).toStrictEqual(before);
    expect(await deploymentRecords(ws)).toStrictEqual([]);
  }));
});

// The operations a write may run, each replaced by a recorder that does nothing.
const OPERATIONS = ["cancelAgent", "scheduleAccessRestart", "scheduleRollback"] as const;

// Spies on every operation, and returns each one's calls by name.
function spyOnOperations(ws: Workspace): Record<string, { mock: { calls: unknown[][] } }> {
  let spies: Record<string, { mock: { calls: unknown[][] } }> = {};
  for (let name of OPERATIONS) {
    spies[name] = vi.spyOn(ws.impl, name).mockImplementation(async () => undefined);
  }
  return spies;
}

describe("each action runs its one operation", () => {
  it.each<[AdminWriteAction, AdminWriteArgs, Record<string, unknown[][]>]>([
    ["stopAgent", { chatId: CHAT_ID }, { cancelAgent: [[CHAT_ID]] }],
    ["restartWorkspace", {}, { scheduleAccessRestart: [["Gadget restarted."]] }],
    // The instant as it was kept, whatever zone it was typed in.
    ["rollbackWorkspace", { to: "2026-01-31T12:00:00+02:00" },
        { scheduleRollback: [[new Date("2026-01-31T10:00:00.000Z")]] }],
    // A rollback that names no instant.
    ["undoRollback", {}, { scheduleRollback: [[]] }],
  ])("%s", (action, args, expected) => withWorkspace(async ws => {
    let spies = spyOnOperations(ws);

    await ws.instance.applyAdminWrite(callOf(action, args));

    // Exactly that operation, with exactly those arguments, and no other.
    for (let [name, spy] of Object.entries(spies)) {
      expect(spy.mock.calls, name).toEqual(expected[name] ?? []);
    }
  }));

  it("throws the operation's own error for an unknown chat", () => withWorkspace(async ws => {
    let apply = (action: AdminWriteAction, args: AdminWriteArgs) =>
        ws.instance.applyAdminWrite(callOf(action, args));
    await expect(apply("stopAgent", { chatId: 99 })).rejects.toThrow("No such chatId: 99");

    // It was recorded before it failed, and the record stays.
    expect((await deploymentRecords(ws)).map(record => record.method))
        .toStrictEqual(["stopAgent"]);
  }));

  // It names its chat by an id, which a rollback gives out again while it waits for approval,
  // and which the undoing of one gives back to what had it before.
  describe("a write that waited in the admin connection", () => {
    const { rolledBackSince } = ADMIN_ACCESS_ERROR_CODES;
    let through = (overrides: Partial<AdminWriteCall> = {}) =>
        ({ via: "gatekeeper" as const, agent: { workspaceId: "agent-workspace" }, ...overrides });
    let stop = (ws: Workspace, overrides?: Partial<AdminWriteCall>) => ws.instance.applyAdminWrite(
        callOf("stopAgent", { chatId: CHAT_ID }, through(overrides)));
    let methods = async (ws: Workspace) => (await deploymentRecords(ws)).map(record => record.method);

    it("is made in a workspace never rolled back, one queued before writes said when included",
        () => withWorkspace(async ws => {
      let spies = spyOnOperations(ws);

      await stop(ws, { askedAt: Date.now() - 60_000 });
      await stop(ws);

      expect(spies.cancelAgent.mock.calls).toStrictEqual([[CHAT_ID], [CHAT_ID]]);
    }));

    it("is refused, recording nothing, when it was asked for before the workspace was last " +
        "restored", () => withWorkspace(async ws => {
      let spies = spyOnOperations(ws);
      // Rolled back a minute ago, or a rollback undone then. That is when it was recorded: its
      // restore came after, and this is the first instance to learn of it.
      let recorded = Date.now() - 60_000;
      let restored = ws.impl.streamGeneration;
      ws.rolledBackAt = new Date(recorded);

      expect(await codeOf(stop(ws, { askedAt: recorded - 1 }))).toBe(rolledBackSince);
      // Asked for while that rollback was under way, however long its restore took.
      expect(await codeOf(stop(ws, { askedAt: recorded + 30_000 }))).toBe(rolledBackSince);
      expect(await codeOf(stop(ws, { askedAt: restored - 1 }))).toBe(rolledBackSince);
      expect(await codeOf(stop(ws))).toBe(rolledBackSince);
      expect(await codeOf(ws.instance.applyAdminWrite(callOf(
          "restartWorkspace", {}, through({ askedAt: recorded - 1 }))))).toBe(rolledBackSince);
      expect(await methods(ws)).toStrictEqual([]);
      for (let spy of Object.values(spies)) expect(spy.mock.calls).toStrictEqual([]);

      // Asked for since.
      await stop(ws, { askedAt: restored });
      // A write made at once names things as they are now.
      await ws.instance.applyAdminWrite(callOf("stopAgent", { chatId: CHAT_ID }));
      expect(spies.cancelAgent.mock.calls).toStrictEqual([[CHAT_ID], [CHAT_ID]]);
      // The owner's account was asked once, and not for the write made at once.
      expect(ws.asked).toBe(1);
    }));

    // Nothing but an instance started after a restore knows it is over, and a restore puts the
    // workspace's storage back: the first to learn of the rollback keeps when it started.
    it("is held to when the first instance after the restore started, which later ones keep",
        () => withWorkspace(async ws => {
      let spies = spyOnOperations(ws);
      let recorded = Date.now() - 60 * 60_000;
      ws.rolledBackAt = new Date(recorded);
      // Kept by an instance that started twenty seconds after the rollback was recorded.
      ws.impl.storage.restoredSince.put({ rolledBackAt: recorded, since: recorded + 20_000 });

      expect(await codeOf(stop(ws, { askedAt: recorded + 19_999 }))).toBe(rolledBackSince);
      await stop(ws, { askedAt: recorded + 20_000 });
      expect(spies.cancelAgent.mock.calls).toStrictEqual([[CHAT_ID]]);

      // What a later rollback restored holds that one's, or none: this instance keeps its own.
      for (let before of [{ rolledBackAt: recorded - 1, since: recorded }, null]) {
        ws.impl.storage.restoredSince.put(before);
        expect(await codeOf(stop(ws, { askedAt: ws.impl.streamGeneration - 1 })))
            .toBe(rolledBackSince);
        expect(ws.impl.storage.restoredSince.get())
            .toStrictEqual({ rolledBackAt: recorded, since: ws.impl.streamGeneration });
      }
      await stop(ws, { askedAt: ws.impl.streamGeneration });
      expect(spies.cancelAgent.mock.calls).toStrictEqual([[CHAT_ID], [CHAT_ID]]);
    }));

    // Not for good: it may be right to make, and nothing says otherwise yet.
    it("is refused for now, recording nothing, while the owner's account cannot say when the " +
        "workspace was rolled back", () => withWorkspace(async ws => {
      let spies = spyOnOperations(ws);
      ws.rolledBackAt = new Error("The account is down");

      expect(await codeOf(stop(ws, { askedAt: Date.now() })))
          .toBe(ADMIN_ACCESS_ERROR_CODES.rollbackUnknown);

      expect(await methods(ws)).toStrictEqual([]);
      expect(spies.cancelAgent.mock.calls).toStrictEqual([]);
      // Asked again the next time, and then it is made.
      ws.rolledBackAt = undefined;
      await stop(ws, { askedAt: Date.now() });
      expect(spies.cancelAgent.mock.calls).toStrictEqual([[CHAT_ID]]);
    }));
  });
});

// The chat's messages, oldest first.
function messagesOf(ws: Workspace): any[] {
  return [...ws.impl.storage.chats.list()];
}

describe("the effect of a write", () => {
  it("stopAgent on an idle chat succeeds", () => withWorkspace(async ws => {
    await ws.instance.applyAdminWrite(callOf("stopAgent", { chatId: CHAT_ID }));
    expect((await deploymentRecords(ws)).map(record => record.method))
        .toStrictEqual(["stopAgent"]);
  }));

  it("stopAgent keeps the messages queued for the turn it stops, as their senders' own, and " +
      "stops it as a member's stop would",
      () => withWorkspace(async ws => {
    // A turn at work, with two messages the agent has not read: no client stops it, so none
    // would put them in a draft.
    ws.impl.storage.chatMeta.put({
      ...ws.impl.storage.chatMeta.get(CHAT_ID),
      activeAgent: AGENT,
      queuedSteers: [
        { text: "Also add a streak counter.", author: BOB },
        { text: "And make it dark.", author: OWNER },
      ],
    });

    await ws.instance.applyAdminWrite(callOf("stopAgent", { chatId: CHAT_ID }));

    let meta = ws.impl.storage.chatMeta.get(CHAT_ID);
    expect(meta.queuedSteers).toBeUndefined();
    expect(meta.activeAgent).toBeUndefined();
    // Before the stop itself, in the order they were sent.
    expect(messagesOf(ws).slice(0, 3)).toMatchObject([
      { author: BOB, type: "message", message: "Also add a streak counter.", steered: true },
      { author: OWNER, type: "message", message: "And make it dark.", steered: true },
      { author: AGENT, type: "agentNudge" },
    ]);
    // Stop's boundary tells the model nothing.
    expect(messagesOf(ws)[2]).not.toHaveProperty("text");
  }));
});

// Records when the audit log is appended to, and when an action record is put, changed or removed,
// which a write never does.
function recordOrder(ws: Workspace, append: () => Promise<void> = async () => {}): string[] {
  let events: string[] = [];
  ws.impl.adminAudits = {
    getByName: () => ({ append: async () => { events.push("audit"); await append(); } }),
  };
  ws.impl.storage.actions.subscribe({
    add: () => events.push("entry"),
    update: () => events.push("entry changed"),
    remove: () => events.push("entry removed"),
  });
  return events;
}

describe("the order of a write", () => {
  it.each<[AdminWriteAction, AdminWriteArgs, string]>([
    ["stopAgent", { chatId: CHAT_ID }, "cancelAgent"],
    ["restartWorkspace", {}, "scheduleAccessRestart"],
    ["rollbackWorkspace", { to: ROLLBACK_TO }, "scheduleRollback"],
  ])("%s is recorded, then run", (action, args, operation) =>
      withWorkspace(async ws => {
    let events = recordOrder(ws);
    vi.spyOn(ws.impl, operation).mockImplementation(() => { events.push("effect"); });

    await ws.instance.applyAdminWrite(callOf(action, args));

    expect(events).toStrictEqual(["audit", "effect"]);
  }));

  it("changes nothing when the record cannot be written", () => withWorkspace(async ws => {
    let before = stored(ws);
    let events = recordOrder(ws, async () => { throw new Error("The audit log is unavailable"); });
    let effect = vi.spyOn(ws.impl, "cancelAgent");

    await expect(ws.instance.applyAdminWrite(callOf("stopAgent", { chatId: CHAT_ID })))
        .rejects.toThrow("The audit log is unavailable");

    // No effect.
    expect(events).toStrictEqual(["audit"]);
    expect(effect).not.toHaveBeenCalled();
    expect(stored(ws)).toStrictEqual(before);
  }));

  it("writes no record for a workspace deleted while its owner is read",
      () => withWorkspace(async ws => {
    let before = stored(ws);
    let events = recordOrder(ws);
    let effect = vi.spyOn(ws.impl, "cancelAgent");
    // The owner is the last read before the record. A deletion unsets impl.ownerId.
    vi.spyOn(ws.impl, "getOwnerProfileId").mockImplementation(async () => {
      ws.impl.ownerId = undefined;
      return OWNER.id;
    });

    expect(await codeOf(ws.instance.applyAdminWrite(callOf("stopAgent", { chatId: CHAT_ID }))))
        .toBe(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);

    // No record and no effect.
    expect(events).toStrictEqual([]);
    expect(effect).not.toHaveBeenCalled();
    expect(stored(ws)).toStrictEqual(before);
  }));

  it("writes the record and nothing else for a workspace deleted while it is appended",
      () => withWorkspace(async ws => {
    let before = stored(ws);
    let events = recordOrder(ws, async () => { ws.impl.ownerId = undefined; });
    let effect = vi.spyOn(ws.impl, "cancelAgent");

    expect(await codeOf(ws.instance.applyAdminWrite(callOf("stopAgent", { chatId: CHAT_ID }))))
        .toBe(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);

    // The record stands, and nothing runs.
    expect(events).toStrictEqual(["audit"]);
    expect(effect).not.toHaveBeenCalled();
    expect(stored(ws)).toStrictEqual(before);
  }));
});

describe("the record of a write", () => {
  it("is one write record, with the workspace's own title and owner",
      () => withWorkspace(async ws => {
    let before = Date.now();

    await ws.instance.applyAdminWrite(
        callOf("stopAgent", { chatId: CHAT_ID }, { via: "cli", reason: `  ${REASON}  ` }));

    let records = await deploymentRecords(ws);
    expect(records).toEqual([{
      kind: "write", at: expect.any(Date), admin: ADMIN, sessionId: SESSION_ID, via: "cli",
      workspaceId: ws.id, workspaceOwner: OWNER.id, workspaceTitle: "Quarterly plan",
      method: "stopAgent", args: { chatId: CHAT_ID }, reason: REASON,
    }]);
    expect(records[0].at.getTime()).toBeGreaterThanOrEqual(before);
  }));

  it("says a write made through the admin connection was, and names its agent",
      () => withWorkspace(async ws => {
    await ws.instance.applyAdminWrite(callOf("stopAgent", { chatId: CHAT_ID },
        { via: "gatekeeper", agent: { workspaceId: "agent-workspace" } }));

    expect(await deploymentRecords(ws)).toEqual([expect.objectContaining({
      kind: "write", via: "gatekeeper", method: "stopAgent", args: { chatId: CHAT_ID },
      reason: REASON, agent: { workspaceId: "agent-workspace" },
    })]);
  }));

  it("keeps a rollback's instant as it was kept for the write", () => withWorkspace(async ws => {
    vi.spyOn(ws.impl, "scheduleRollback").mockImplementation(async () => undefined);

    await ws.instance.applyAdminWrite(
        callOf("rollbackWorkspace", { to: "2026-01-31T12:00:00+02:00" }));

    expect(await deploymentRecords(ws)).toEqual([expect.objectContaining({
      kind: "write", method: "rollbackWorkspace", args: { to: "2026-01-31T10:00:00.000Z" },
    })]);
  }));

  it("cuts a long title before the record leaves the workspace", () => withWorkspace(async ws => {
    ws.impl.storage.title.put("t".repeat(2000));
    // The record as the workspace sends it: the log cuts a title too.
    let sent: AdminWriteRecord[] = [];
    ws.impl.adminAudits = {
      getByName: () => ({ append: async (record: AdminWriteRecord) => { sent.push(record); } }),
    };

    await ws.instance.applyAdminWrite(callOf("stopAgent", { chatId: CHAT_ID }));

    expect(sent.map(record => record.workspaceTitle))
        .toStrictEqual([`${"t".repeat(MAX_ADMIN_AUDIT_ARG_LENGTH - 1)}…`]);
  }));
});

// What the platform is asked while a rollback runs, and the restart that ends it, in order: each
// is replaced, since a local runtime keeps no history to restore from and a restart would end the
// test. `refuse` names the one platform call that fails.
function recordRollback(ws: Workspace, refuse?: "bookmark" | "restore"): unknown[][] {
  let events: unknown[][] = [];
  let storage = ws.impl.ctx.storage;
  let fail = (step: string) => {
    if (step === refuse) throw new Error(`The platform refused the ${step}.`);
  };
  vi.spyOn(storage, "getBookmarkForTime").mockImplementation(async (at: unknown) => {
    events.push(["bookmark", at]);
    fail("bookmark");
    return "bookmark-then";
  });
  vi.spyOn(storage, "onNextSessionRestoreBookmark").mockImplementation(async (bookmark: unknown) => {
    events.push(["recorded", [...ws.recorded]], ["forgot", ws.forgot.toSorted()],
        ["restore", bookmark]);
    fail("restore");
    return "bookmark-undo";
  });
  vi.spyOn(ws.impl, "scheduleAccessRestart").mockImplementation(async (reason: unknown) => {
    events.push(["restart", reason]);
  });
  return events;
}

// Makes the workspace `hours` hours old, as one that records when it was made says.
function madeHoursAgo(ws: Workspace, hours: number): void {
  ws.impl.storage.createdAt.put(new Date(Date.now() - hours * 60 * 60 * 1000));
}

// Shares the workspace with `profile`: to edit it, or with "use" to use its one gadget only.
function addCollaborator(ws: Workspace, profile: AiChatAuthorInfo, role: "build" | "use" = "build")
    : void {
  ws.accounts.set(profile.id, profile);
  if (role === "use") {
    ws.impl.storage.gadgets.put({
      type: "gadget", id: 10, title: "Report", created: new Date(0), bindingName: "G10", bindings: {},
    });
  }
  ws.impl.storage.collaborators.put({
    profile,
    addedBy: [{ type: "user", sharer: OWNER.id, created: new Date(0), role,
        ...role === "use" && { gadgetId: 10 } }],
  });
}

describe("a rollback", () => {
  const { superAdminRequired, rollbackOutOfRange, workspaceNotFound } = ADMIN_ACCESS_ERROR_CODES;
  const UMA: AiChatAuthorInfo = { type: "user", id: "uma@example.test", name: "Uma" };
  const VIC: AiChatAuthorInfo = { type: "user", id: "vic@example.test", name: "Vic" };
  const STEPS = ["bookmark", "recorded", "forgot", "restore", "restart"];

  let rollback = (ws: Workspace, to = ROLLBACK_TO, overrides: Partial<AdminWriteCall> = {}) =>
      ws.instance.applyAdminWrite(callOf("rollbackWorkspace", { to }, overrides));
  let minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000);
  let methods = async (ws: Workspace) => (await deploymentRecords(ws)).map(record => record.method);

  it("resolves the instant, has the owner's account record it and every account the workspace " +
      "hands anything forget its chats, asks for the restore, and only then restarts",
      () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    addCollaborator(ws, BOB);
    addCollaborator(ws, UMA);
    // Chat state never reaches someone who can only use a gadget, but their opens do: one sent
    // before the rollback would put back the role it names over what the restored workspace
    // says since.
    addCollaborator(ws, VIC, "use");
    expect((await ws.impl.getSharingManager()).listCollaborators()).toHaveLength(3);
    // Someone removed whose account has yet to be told: what is restored may list them again.
    ws.impl.storage.pendingUserUpdates.put({ userId: userIdOf("zed@example.test"), role: null });
    let events = recordRollback(ws);

    await rollback(ws);

    expect(events).toStrictEqual([
      ["bookmark", new Date(ROLLBACK_TO)],
      ["recorded", [OWNER_USER_ID]],
      ["forgot", [OWNER_USER_ID, userIdOf(BOB.id), userIdOf(UMA.id), userIdOf(VIC.id),
          userIdOf("zed@example.test")].toSorted()],
      ["restore", "bookmark-then"],
      // The reason any restart gives: a member's call it ends does not say why.
      ["restart", "Gadget restarted."],
    ]);
    // Recorded once every account has forgotten: nothing else the accounts are asked can fail
    // once it is. The bookmark the platform returns for the restore, which undoes it exactly, is
    // kept after it, on the record the account made.
    expect(ws.told).toHaveLength(7);
    expect(ws.told.slice(-2)).toStrictEqual([`recorded ${OWNER_USER_ID}`, `kept ${OWNER_USER_ID}`]);
    expect(ws.kept).toStrictEqual([[OWNER_USER_ID, ws.impl.chatGeneration, "bookmark-undo", []]]);
    expect(ws.withdrew).toStrictEqual([]);
    // Each account is given the same two seconds to forget, which it checks for itself.
    expect(new Set(ws.deadlines).size).toBe(1);
    expect(ws.deadlines[0] - Date.now()).toBeLessThanOrEqual(2_000);
    expect(ws.deadlines[0] - Date.now()).toBeGreaterThan(1_000);
    // The instance stamps what it sends one generation on, each account is told to take no
    // chat state from before it, and the record is stamped with it and given two seconds too.
    expect(ws.impl.chatGeneration).toBe(ws.impl.streamGeneration + 1);
    expect(ws.floors).toStrictEqual(Array.from(ws.forgot, () => ws.impl.chatGeneration));
    expect(ws.attempts).toStrictEqual([[expect.any(Number), ws.impl.chatGeneration]]);
    expect(ws.attempts[0][0] - Date.now()).toBeLessThanOrEqual(2_000);
    expect(await methods(ws)).toStrictEqual(["rollbackWorkspace"]);
  }));

  it.each<[string, Partial<AdminWriteCall>]>([
    ["another admin's", { admin: REQUESTER }],
    // Whoever approved the action made the write, and need not be a super admin.
    ["one made through the admin connection, a super admin's own included",
        { via: "gatekeeper", agent: { workspaceId: "agent-workspace" } }],
  ])("is a super admin's alone: %s is refused, writing and recording nothing",
      (_name, overrides) => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    let events = recordRollback(ws);
    let before = stored(ws);

    expect(await codeOf(rollback(ws, ROLLBACK_TO, overrides))).toBe(superAdminRequired);

    expect(events).toStrictEqual([]);
    expect(stored(ws)).toStrictEqual(before);
    expect(await methods(ws)).toStrictEqual([]);
    // The same caller's other writes run.
    await ws.instance.applyAdminWrite(callOf("restartWorkspace", {}, overrides));
    expect(await methods(ws)).toStrictEqual(["restartWorkspace"]);
  }));

  // The platform finds the state for a time only to within minutes, so each bound has ten
  // minutes' margin.
  it.each<[string, number | undefined, () => string]>([
    ["an instant before the workspace was made", 0.5, () => ROLLBACK_TO],
    ["an instant less than ten minutes after the workspace was made", 69.5 / 60,
        () => ROLLBACK_TO],
    ["a workspace that does not record when it was made", undefined, () => ROLLBACK_TO],
    ["an instant less than ten minutes ago", 48, () => minutesAgo(9.5).toISOString()],
    ["an instant that has not come", 48, () => minutesAgo(-60).toISOString()],
  ])("refuses %s, asking the platform and telling no account nothing",
      (_name, madeAgo, to) => withWorkspace(async ws => {
    if (madeAgo !== undefined) madeHoursAgo(ws, madeAgo);
    let events = recordRollback(ws);

    expect(await codeOf(rollback(ws, to()))).toBe(rollbackOutOfRange);

    expect(events).toStrictEqual([]);
    expect([ws.forgot, ws.recorded]).toStrictEqual([[], []]);
    // It was recorded before it was refused, and the record stays.
    expect(await methods(ws)).toStrictEqual(["rollbackWorkspace"]);
  }));

  it("runs for an instant ten minutes inside both bounds", () => withWorkspace(async ws => {
    madeHoursAgo(ws, 21.5 / 60);
    let events = recordRollback(ws);
    await rollback(ws, minutesAgo(10.5).toISOString());
    expect(events.map(([step]) => step)).toStrictEqual(STEPS);
  }));

  // A hook, on or off, last turned on or off `minutes` minutes ago. `more` is the rest of its
  // record: its service's controller, or every time it was turned on and off.
  function putHook(ws: Workspace, id: number, enabled: boolean, minutes: number,
                   more: Record<string, unknown> = {}): void {
    putAction(ws.impl.storage, 100 + id, {
      type: "bindHook", state: "approved", createdAt: minutesAgo(600), appliedAt: minutesAgo(minutes),
    });
    ws.impl.storage.boundHooks.put({
      id, actionId: 100 + id, gatekeeperId: 1, controller: {} as any, callback: {} as any,
      description: { title: `Hook ${id}`, description: "" }, enabled, ...more,
    });
  }

  it("first turns off each hook turned on since the instant, which its service would go on " +
      "firing, and no other", () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    putHook(ws, 1, true, 30);     // Turned on since: off, or gone, in what is restored.
    putHook(ws, 2, true, 69.5);   // Turned on within the margin of the instant.
    putHook(ws, 3, true, 70.5);   // On at the instant, and on in what is restored.
    putHook(ws, 4, false, 30);    // Off now: its service fires nothing.
    let events = recordRollback(ws);
    vi.spyOn(ws.impl, "disableHook").mockImplementation(async (id: unknown) => {
      events.push(["hook off", id]);
    });

    await rollback(ws);

    expect(events.map(([step, id]) => step === "hook off" ? `hook ${id} off` : step))
        .toStrictEqual(["bookmark", "hook 1 off", "hook 2 off", ...STEPS.slice(1)]);
  }));

  // What a hook is now does not say what it was at the instant: the times it was turned on and
  // off do. Counting back from the last, which is when it took its present state.
  it("leaves on a hook that was on at the instant, whatever was done to it since, and no hook " +
      "its times do not say that of", () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    let times = (...minutes: number[]) => ({ toggledAt: minutes.map(ago => minutesAgo(ago).getTime()) });
    // On at the instant, an hour ago, then off and on again: on in what is restored.
    putHook(ws, 1, true, 30, times(600, 45, 30));
    // Off at the instant, and turned on since.
    putHook(ws, 2, true, 30, times(600, 30));
    // Turned off, or on, within the margin of the instant: which side of it is restored is
    // not known.
    putHook(ws, 3, true, 30, times(600, 65, 30));
    putHook(ws, 4, true, 30, times(600, 55, 30));
    putHook(ws, 5, true, 55, times(600, 55));
    let events = recordRollback(ws);
    vi.spyOn(ws.impl, "disableHook").mockImplementation(async (id: unknown) => {
      events.push(["hook off", id]);
    });

    await rollback(ws);

    expect(events.flatMap(([step, id]) => step === "hook off" ? [id] : [])).toStrictEqual([2, 3, 4, 5]);
  }));

  // Every caller waits on the one question: a call that never settled would hold chat delivery
  // and new turns for good, with nothing to ask again.
  it("gives up on an owner's account that does not say when it was rolled back, and asks again",
      () => withWorkspace(async ws => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let users = ws.impl.users, answers = false;
    ws.impl.users = { ...users, get: (id: string) => ({ ...users.get(id),
      workspaceRolledBackAt: () => answers ? Promise.resolve(null) : new Promise(() => {}) }) };

    let started = Date.now();
    expect(await ws.impl.rolledBackAt()).toBeUndefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_900);

    answers = true;
    expect(await ws.impl.rolledBackAt()).toBe(0);
  }));

  // A restore brings each observer's choice back as it stood, verified through an action, though
  // a check since may have refused the account: the restore erased what recorded that.
  it("takes back what the observers' choices say was verified, once the restore is learned of",
      () => withWorkspace(async ws => {
    let impl = ws.impl;
    impl.storage.observers.put({ profileId: BOB.id, observerId: "obs-bob", accountChoices: {
      1: { accountId: 3, verifiedThroughActionId: 12, admissionId: "admission" },
      2: { accountId: null, verifiedThroughActionId: 5, denied: true },
    } });
    let told: string[] = [];
    impl.markListingDirty = (part: string) => { told.push(part); };
    vi.spyOn(impl, "rolledBackAt").mockResolvedValue(Date.now() - 60_000);
    // (The second choice was denied, so an open was required already: the first is what changes.)

    await impl.restoredSince();

    // As a choice no workspace admission has verified: withheld from background reads until
    // one does, which the collaborator is told takes an open.
    expect(impl.storage.observers.get(BOB.id).accountChoices)
        .toStrictEqual({ 1: { accountId: 3 }, 2: { accountId: null } });
    expect(told).toStrictEqual(["chatAccess"]);

    // Once: what an admission verifies since stands.
    impl.storage.observers.put({ profileId: BOB.id, observerId: "obs-bob", accountChoices: {
      1: { accountId: 3, verifiedThroughActionId: 20, admissionId: "later" } } });
    await impl.restoredSince();
    expect(impl.storage.observers.get(BOB.id).accountChoices[1]).toMatchObject({ verifiedThroughActionId: 20 });
  }));

  // A member can delete a hook while the others are being turned off: deleting it turns it off
  // at its service and takes its record away.
  it("passes over a hook deleted while the others were being turned off", () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    putHook(ws, 1, true, 30);
    putHook(ws, 2, true, 30);
    let off: number[] = [];
    vi.spyOn(ws.impl, "disableHook").mockImplementation(async (id: unknown) => {
      off.push(id as number);
      ws.impl.storage.boundHooks.delete(2);
    });
    recordRollback(ws);

    await rollback(ws);

    expect(off).toStrictEqual([1]);
  }));

  // Deleting a gadget takes its address out of URL_IDS, and what is restored holds the gadget
  // again without listing its address as one to write.
  describe("the addresses of gadgets deleted since the instant", () => {
    let retire = (ws: Workspace, minutes: number) => {
      let urlId = crypto.randomUUID();
      ws.impl.storage.retiredUrlIds.put(
          [...ws.impl.storage.retiredUrlIds.get(), { urlId, at: minutesAgo(minutes).getTime() }]);
      return urlId;
    };
    let entries = (urlIds: string[]) => Promise.all(urlIds.map(urlId => env.URL_IDS.get(urlId)));

    it("are written again before the restore, and no other", () => withWorkspace(async ws => {
      madeHoursAgo(ws, 48);
      // Deleted before the instant, within its margin, and since: gone then too, perhaps, back.
      let urlIds = [retire(ws, 90), retire(ws, 65), retire(ws, 30)];
      recordRollback(ws);

      await rollback(ws);

      expect(await entries(urlIds)).toStrictEqual([null, ws.id, ws.id]);
    }));

    it("are written again for a gadget deleted while the hooks were being turned off",
        () => withWorkspace(async ws => {
      madeHoursAgo(ws, 48);
      putHook(ws, 1, true, 30);
      let late: string[] = [];
      vi.spyOn(ws.impl, "disableHook").mockImplementation(async () => { late.push(retire(ws, 0)); });
      recordRollback(ws);

      await rollback(ws);

      expect(await entries(late)).toStrictEqual([ws.id]);
    }));

    // A stand-in for URL_IDS that says in what order it was written to, with each taking-out
    // held until `release` is called.
    function addressStore(ws: Workspace, down = new Set<string>()) {
      let store = new Map<string, string>(), order: string[] = [];
      let gate = Promise.withResolvers<void>();
      ws.impl.env = { ...ws.impl.env, URL_IDS: {
        put: async (urlId: string, id: string) => { order.push(`put ${urlId}`); store.set(urlId, id); },
        delete: async (urlId: string) => {
          if (down.has(urlId)) throw new Error("The address store is down");
          await gate.promise;
          order.push(`delete ${urlId}`);
          store.delete(urlId);
        },
      } };
      // A gadget with an address, once that is written.
      let gadget = async (id: number) => {
        let urlId = crypto.randomUUID();
        ws.impl.storage.gadgets.put({
          type: "gadget", id, title: "Notes", created: new Date(0), bindingName: `NOTES_${id}`,
          bindings: {}, urlId,
        });
        await vi.waitFor(() => expect(store.get(urlId)).toBe(ws.id));
        order.length = 0;
        return urlId;
      };
      return { store, order, gadget, release: () => gate.resolve() };
    }

    // A taking-out that landed after the entry was written again would leave the gadget the
    // rollback brings back with no address, and nothing would write it again.
    it("are written again only after a taking-out under way, and none is started meanwhile",
        () => withWorkspace(async ws => {
      madeHoursAgo(ws, 48);
      let { store, order, gadget, release } = addressStore(ws);
      // Deleted just before the rollback, and its address is still being taken out.
      let before = await gadget(20), during = await gadget(21);
      ws.impl.storage.gadgets.delete(20);
      // Deleted while the hooks are being turned off.
      putHook(ws, 1, true, 30);
      vi.spyOn(ws.impl, "disableHook").mockImplementation(async () => {
        ws.impl.storage.gadgets.delete(21);
      });
      recordRollback(ws);

      let rolling = rollback(ws);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(order).toStrictEqual([]);
      release();
      await rolling;

      expect(order).toStrictEqual([`delete ${before}`, `put ${before}`, `put ${during}`]);
      expect([...store]).toStrictEqual([[during, ws.id], [before, ws.id]]);
    }));

    // A refused rollback takes out what it wrote in one batch, and the next one must wait
    // for all of it: a delete still on its way when another has failed is still under way.
    it("wait for every taking-out of a batch, one that failed beside it or not",
        () => withWorkspace(async ws => {
      madeHoursAgo(ws, 48);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      let down = new Set<string>();
      let { store, order, release } = addressStore(ws, down);
      let failing = retire(ws, 30), slow = retire(ws, 30);
      down.add(failing);
      recordRollback(ws);
      vi.mocked(ws.impl.ctx.storage.onNextSessionRestoreBookmark).mockImplementationOnce(async () => {
        throw new Error("The platform refused the restore.");
      });
      await expect(rollback(ws)).rejects.toThrow("The platform refused the restore.");
      order.length = 0;

      let rolling = rollback(ws);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(order).toStrictEqual([]);
      release();
      await rolling;

      expect(order).toStrictEqual([`delete ${slow}`, `put ${failing}`, `put ${slow}`]);
      expect(store.get(slow)).toBe(ws.id);
    }));

    it("take out the address of a gadget deleted meanwhile when the rollback is refused",
        () => withWorkspace(async ws => {
      madeHoursAgo(ws, 48);
      let { store, gadget, release } = addressStore(ws);
      release();
      let during = await gadget(21);
      putHook(ws, 1, true, 30);
      vi.spyOn(ws.impl, "disableHook").mockImplementation(async () => {
        ws.impl.storage.gadgets.delete(21);
        throw new Error("The hook's service is down");
      });
      recordRollback(ws);

      await expect(rollback(ws)).rejects.toThrow("The hook's service is down");

      await vi.waitFor(() => expect(store.has(during)).toBe(false));
    }));

    it("are taken out again when the rollback is refused", () => withWorkspace(async ws => {
      madeHoursAgo(ws, 48);
      let urlIds = [retire(ws, 30)];
      let written: (string | null)[][] = [];
      let events = recordRollback(ws, "restore");
      vi.mocked(ws.impl.ctx.storage.onNextSessionRestoreBookmark).mockImplementationOnce(async () => {
        written.push(await entries(urlIds));
        throw new Error("The platform refused the restore.");
      });

      await expect(rollback(ws)).rejects.toThrow("The platform refused the restore.");

      expect(written).toStrictEqual([[ws.id]]);
      await vi.waitFor(async () => expect(await entries(urlIds)).toStrictEqual([null]));
      expect(events).toStrictEqual([["bookmark", new Date(ROLLBACK_TO)]]);
    }));

    it("refuse the rollback before a hook is turned off when one cannot be written",
        () => withWorkspace(async ws => {
      madeHoursAgo(ws, 48);
      retire(ws, 30);
      putHook(ws, 1, true, 30);
      let off = vi.spyOn(ws.impl, "disableHook").mockImplementation(async () => {});
      ws.impl.env = { ...ws.impl.env, URL_IDS: {
        put: async () => { throw new Error("The address store is down"); },
        delete: async () => {},
      } };
      let events = recordRollback(ws);

      await expect(rollback(ws)).rejects.toThrow("The address store is down");

      expect(off).not.toHaveBeenCalled();
      expect(events).toStrictEqual([["bookmark", new Date(ROLLBACK_TO)]]);
    }));

    it("are remembered when a gadget is deleted, for as long as the platform keeps what a " +
        "rollback restores from", () => withWorkspace(async ws => {
      let days = (ago: number) => Date.now() - ago * 24 * 60 * 60 * 1000;
      let old = { urlId: crypto.randomUUID(), at: days(31) };
      let recent = { urlId: crypto.randomUUID(), at: days(2) };
      ws.impl.storage.retiredUrlIds.put([old, recent]);
      let urlId = crypto.randomUUID();
      ws.impl.storage.gadgets.put({
        type: "gadget", id: 20, title: "Notes", created: new Date(0), bindingName: "NOTES",
        bindings: {}, urlId,
      });

      ws.impl.storage.gadgets.delete(20);

      expect(ws.impl.storage.retiredUrlIds.get())
          .toStrictEqual([recent, { urlId, at: expect.any(Number) }]);
    }));
  });

  // Gives each stored hook a service that answers: a record holds a stub to it, which storage
  // here cannot keep.
  function hookServices(ws: Workspace, controllerOf: (id: number) => object): void {
    let hooks = ws.impl.storage.boundHooks;
    let get = hooks.get.bind(hooks), put = hooks.put.bind(hooks);
    vi.spyOn(hooks, "get").mockImplementation((id: unknown) => {
      let record = get(id);
      return record && { ...record, controller: controllerOf(record.id) };
    });
    vi.spyOn(hooks, "put").mockImplementation((record: any) => put({ ...record, controller: {} }));
  }

  // A hook's times go back with everything else, so after a rollback they are those of what it
  // restored, and say nothing of the stretch it erased.
  it.each<[string, number | Error, number[]]>([
    ["turns every hook off for an instant before the workspace was last rolled back", 30, [1, 2]],
    ["goes by a hook's times for an instant since the workspace was last rolled back", 120, [1]],
    ["turns every hook off while it cannot tell when the workspace was last rolled back",
      new Error("The account is down"), [1, 2]],
  ])("%s", (_name, rolledBack, off) => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    ws.rolledBackAt = rolledBack instanceof Error ? rolledBack : minutesAgo(rolledBack);
    putHook(ws, 1, true, 30);   // Turned on since the instant, an hour ago.
    putHook(ws, 2, true, 90);   // On at the instant, as far as its times say.
    let events = recordRollback(ws);
    vi.spyOn(ws.impl, "disableHook").mockImplementation(async (id: unknown) => {
      events.push(["hook off", id]);
    });

    await rollback(ws);

    expect(events.flatMap(([step, id]) => step === "hook off" ? [id] : [])).toStrictEqual(off);
  }));

  // Turning a hook on starts it afresh at its service: a task scheduled for so many runs counts
  // them from none again. So nothing turns one on but a member.
  it("leaves the hooks it turned off off when it is then refused, and withdraws its record",
      () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    let controller = { enable: vi.fn(async () => {}), disable: vi.fn(async () => {}) };
    putHook(ws, 1, true, 30);   // Turned on since the instant.
    putHook(ws, 2, true, 90);   // On at the instant.
    hookServices(ws, () => controller);
    recordRollback(ws, "restore");

    await expect(rollback(ws)).rejects.toThrow("The platform refused the restore.");

    expect(controller.disable).toHaveBeenCalledTimes(1);
    expect(controller.enable).not.toHaveBeenCalled();
    let hooks = [1, 2].map(id => ws.impl.storage.boundHooks.get(id));
    expect(hooks.map(hook => hook.enabled)).toStrictEqual([false, true]);
    // When it was last turned on, as its action said, and then off.
    let [on, off] = hooks[0].toggledAt;
    expect(hooks[0].toggledAt).toHaveLength(2);
    expect(Math.round((Date.now() - on) / 60_000)).toBe(30);
    expect(off).toBeGreaterThan(on);
    expect(hooks[1].toggledAt).toBeUndefined();
    // The account's record of the attempt is withdrawn.
    expect(ws.withdrew).toStrictEqual([ws.impl.chatGeneration]);
    expect(ws.pending).toBeUndefined();
  }));

  // Once the platform has taken the restore, the next start makes it: a workspace left running
  // would answer its members and lose what they did.
  it.each<[string, (ws: Workspace) => void]>([
    ["the owner's account cannot be handed the bookmark that undoes it", ws => {
      let users = ws.impl.users;
      ws.impl.users = { ...users, get: (id: string) => ({ ...users.get(id),
          keepWorkspaceRollbackUndo: () => { throw new Error("The call could not be made"); } }) };
    }],
    ["its hooks cannot be read once the restore is taken", ws => {
      let hooks = ws.impl.storage.boundHooks;
      let restore = vi.mocked(ws.impl.ctx.storage.onNextSessionRestoreBookmark);
      let answer = restore.getMockImplementation()!;
      restore.mockImplementation(async (...args: unknown[]) => {
        vi.spyOn(hooks, "list").mockImplementation(() => { throw new Error("The storage is full"); });
        return answer(...args);
      });
    }],
  ])("restarts all the same when %s", (_name, fail) => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    let events = recordRollback(ws);
    fail(ws);

    await rollback(ws);

    expect(events.map(([step]) => step)).toStrictEqual(STEPS);
    expect(ws.withdrew).toStrictEqual([]);
  }));

  // The times are read by counting back from the last, so one too many reads on as off.
  it("records a hook's turning on or off once, however many calls that overlapped made it",
      () => withWorkspace(async ws => {
    ws.impl.storage.gatekeepers.put(
        { id: 1, creationSpec: { type: "ambient", vendorId: "library", accountId: 3 } });
    vi.spyOn(ws.impl, "scheduleAccessRestart").mockImplementation(async () => {});
    putHook(ws, 1, false, 30);
    hookServices(ws, () => ({ enable: async () => {}, disable: async () => {} }));
    let times = () => ws.impl.storage.boundHooks.get(1).toggledAt;

    // Two enables that both found it off before its service answered.
    let found = ws.impl.storage.boundHooks.get(1);
    ws.impl.enableHookRecord(found);
    ws.impl.enableHookRecord(found);
    // When it was turned off, as its action said, and on.
    expect(times()).toHaveLength(2);

    // Two disables likewise.
    await Promise.all([ws.impl.disableHook(1), ws.impl.disableHook(1)]);
    expect(times()).toHaveLength(3);
    expect(ws.impl.storage.boundHooks.get(1).enabled).toBe(false);
  }));

  it("keeps the times a hook was turned on and off for as long as the platform keeps what a " +
      "rollback restores from", () => withWorkspace(async ws => {
    let days = (ago: number) => Date.now() - ago * 24 * 60 * 60 * 1000;
    let kept = [days(40), days(35), days(1)];
    putHook(ws, 1, true, 30, { toggledAt: kept });
    hookServices(ws, () => ({ disable: async () => {} }));

    await ws.impl.disableHook(1);

    // The last of those older than 30 days says what it was at the start of them.
    expect(ws.impl.storage.boundHooks.get(1).toggledAt)
        .toStrictEqual([kept[1], kept[2], expect.any(Number)]);
  }));

  it("asks for no restore while a hook cannot be turned off, and turns none off for an " +
      "instant it refuses", () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    putHook(ws, 1, true, 30);
    let events = recordRollback(ws);
    let off = vi.spyOn(ws.impl, "disableHook").mockRejectedValue(new Error("The service is down"));

    await expect(rollback(ws)).rejects.toThrow("The service is down");
    expect(events).toStrictEqual([["bookmark", new Date(ROLLBACK_TO)]]);

    off.mockClear();
    expect(await codeOf(rollback(ws, minutesAgo(-60).toISOString()))).toBe(rollbackOutOfRange);
    expect(off).not.toHaveBeenCalled();
  }));

  it("refuses a workspace deleted since the write was recorded", () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    let events = recordRollback(ws);
    ws.impl.ownerId = undefined;

    expect(await codeOf(ws.impl.scheduleRollback(new Date(ROLLBACK_TO)))).toBe(workspaceNotFound);
    expect(events).toStrictEqual([]);
  }));

  it("tells no account and restarts nothing for an instant the platform cannot restore",
      () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    let events = recordRollback(ws, "bookmark");

    await expect(rollback(ws)).rejects.toThrow("The platform refused the bookmark.");

    expect(events).toStrictEqual([["bookmark", new Date(ROLLBACK_TO)]]);
    expect([ws.forgot, ws.recorded]).toStrictEqual([[], []]);
  }));

  // Replaces what the account behind `profile` answers to one call.
  function accountAnswers(ws: Workspace, profile: AiChatAuthorInfo, method: string,
                          answer: () => Promise<void>): void {
    let users = ws.impl.users;
    ws.impl.users = { ...users, get: (id: string) => id === userIdOf(profile.id)
        ? { ...users.get(id), [method]: answer } : users.get(id) };
  }

  it.each<[string, AiChatAuthorInfo, string, () => Promise<void>, string]>([
    ["a collaborator's account cannot be told to forget", BOB, "forgetWorkspaceUnread",
        async () => { throw new Error("Bob's account is down"); }, "Bob's account is down"],
    // Bounded, so that the critical section is never held until the platform resets the object.
    ["a collaborator's account does not answer", BOB, "forgetWorkspaceUnread",
        () => new Promise<void>(() => {}), "User DO handoff timed out."],
    // Unrecorded, the grants it brings back would count.
    ["the owner's account does not record it", OWNER, "recordWorkspaceRollback",
        async () => { throw new Error("This account does not own that workspace."); },
        "This account does not own that workspace."],
  ])("asks for no restore while %s", (_name, profile, method, answer, message) =>
      withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    addCollaborator(ws, BOB);
    accountAnswers(ws, profile, method, answer);
    let events = recordRollback(ws);

    await expect(rollback(ws)).rejects.toThrow(message);

    expect(events).toStrictEqual([["bookmark", new Date(ROLLBACK_TO)]]);
    expect(ws.recorded).toStrictEqual([]);
  }));

  it("records no hook as on once it has begun turning hooks off, until it is refused itself",
      () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    putHook(ws, 1, true, 30);
    putHook(ws, 2, false, 30);
    recordRollback(ws, "restore");
    // A member's enable of the second hook, back from its service while the first is turned off.
    let compensated = vi.fn(async () => {});
    let enabled = { ...ws.impl.storage.boundHooks.get(2), controller: { disable: compensated } };
    let refusal: unknown;
    vi.spyOn(ws.impl, "disableHook").mockImplementation(async () => {
      try { ws.impl.enableHookRecord(enabled); } catch (err) { refusal = err; }
    });

    await expect(rollback(ws)).rejects.toThrow("The platform refused the restore.");

    // Refused, and turned off again at its service: the rollback looked at it while it was off.
    expect(refusal).toStrictEqual(new Error("The workspace is restarting. Try again in a moment."));
    expect(compensated).toHaveBeenCalledTimes(1);
    expect(ws.impl.storage.boundHooks.get(2).enabled).toBe(false);
    // The rollback was refused, so the workspace goes on, and an enable is judged as any is.
    expect(() => ws.impl.enableHookRecord(enabled))
        .toThrow("The connection or hook was removed while the hook was being enabled.");
  }));

  it("admits no second rollback while one is under way, so that none but its own refusal lets " +
      "a hook be recorded as on", () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    putHook(ws, 1, true, 30);
    putHook(ws, 2, false, 30);
    let events = recordRollback(ws);
    let enabled = { ...ws.impl.storage.boundHooks.get(2), controller: { disable: async () => {} } };
    let refusals: unknown[] = [];
    // While the first turns a hook off: a second rollback, and then a member's enable.
    vi.spyOn(ws.impl, "disableHook").mockImplementation(async () => {
      await rollback(ws).catch(err => refusals.push(err));
      try { ws.impl.enableHookRecord(enabled); } catch (err) { refusals.push(err); }
    });

    await rollback(ws);

    expect(refusals).toStrictEqual([
      new Error("This workspace is already being rolled back."),
      new Error("The workspace is restarting. Try again in a moment."),
    ]);
    // The second asked the platform nothing, and the first ran once through.
    expect(events.map(([step]) => step)).toStrictEqual(STEPS);
  }));

  it("waits for every account before it is refused, so that none forgets after the workspace " +
      "has gone on", () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    addCollaborator(ws, BOB);
    addCollaborator(ws, UMA);
    accountAnswers(ws, BOB, "forgetWorkspaceUnread",
        async () => { throw new Error("Bob's account is down"); });
    // Uma's answers later, within its two seconds.
    let settled = false;
    accountAnswers(ws, UMA, "forgetWorkspaceUnread", async () => {
      await scheduler.wait(100);
      settled = true;
    });
    recordRollback(ws);

    await expect(rollback(ws)).rejects.toThrow("Bob's account is down");

    expect(settled).toBe(true);
  }));

  it("is restored all the same when the owner's account does not keep the bookmark that " +
      "undoes it", () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    accountAnswers(ws, OWNER, "keepWorkspaceRollbackUndo",
        async () => { throw new Error("The account did not answer"); });
    let events = recordRollback(ws);

    await rollback(ws);

    expect(events.map(([step]) => step)).toStrictEqual(STEPS);
  }));

  describe("undone", () => {
    let undo = (ws: Workspace, overrides: Partial<AdminWriteCall> = {}) =>
        ws.instance.applyAdminWrite(callOf("undoRollback", {}, overrides));

    it("puts back what the last rollback replaced, by the bookmark its owner's account keeps, " +
        "as a rollback to the instant that one was recorded at", () => withWorkspace(async ws => {
      // No instant is named, so none is held against when the workspace was made or against now.
      // What the bookmark names held two hooks on, each bound with its own identity.
      ws.undo = { at: minutesAgo(5), bookmark: "bookmark-before",
          hooks: [{ id: 2, binding: "second" }, { id: 3, binding: "third" }, { id: 5 }] };
      putHook(ws, 1, true, 3);                              // Turned on since: not held on there.
      putHook(ws, 2, true, 15.5, { binding: "second" });    // Held on there, and on now.
      // A hook bound since has taken the id of one that was on there.
      putHook(ws, 3, true, 3, { binding: "another" });
      putHook(ws, 4, false, 15.5);                          // Off now.
      putHook(ws, 5, true, 15.5);                           // From before hooks had an identity.
      let events = recordRollback(ws);
      vi.spyOn(ws.impl, "disableHook").mockImplementation(async (id: unknown) => {
        events.push(["hook off", id]);
      });

      await undo(ws);

      // The platform is asked for no time's bookmark: the one kept is exact.
      expect(events).toStrictEqual([
        ["hook off", 1],
        ["hook off", 3],
        ["recorded", [OWNER_USER_ID]],
        ["forgot", [OWNER_USER_ID]],
        ["restore", "bookmark-before"],
        ["restart", "Gadget restarted."],
      ]);
      // It is a rollback, undone in turn by the bookmark it leaves, with the hooks on in what
      // that names: here every hook that was on, since the test's sweep turned none off.
      expect(ws.kept).toStrictEqual([[OWNER_USER_ID, ws.impl.chatGeneration, "bookmark-undo", [
        { id: 1 }, { id: 2, binding: "second" }, { id: 3, binding: "another" }, { id: 5 },
      ]]]);
      expect(await methods(ws)).toStrictEqual(["undoRollback"]);
    }));

    it("turns every hook off for a bookmark kept before the hooks on in it were",
        () => withWorkspace(async ws => {
      ws.undo = { at: minutesAgo(5), bookmark: "bookmark-before" };
      putHook(ws, 1, true, 15.5);
      let events = recordRollback(ws);
      vi.spyOn(ws.impl, "disableHook").mockImplementation(async (id: unknown) => {
        events.push(["hook off", id]);
      });

      await undo(ws);

      expect(events[0]).toStrictEqual(["hook off", 1]);
    }));

    it("is refused, once recorded, for a workspace with no rollback its owner's account can undo",
        () => withWorkspace(async ws => {
      let events = recordRollback(ws);

      await expect(undo(ws)).rejects.toThrow("This workspace has no rollback that can be undone.");

      expect(events).toStrictEqual([]);
      expect([ws.forgot, ws.recorded]).toStrictEqual([[], []]);
      expect(await methods(ws)).toStrictEqual(["undoRollback"]);
      // Refused, so the workspace goes on and takes another.
      ws.undo = { at: minutesAgo(5), bookmark: "bookmark-before" };
      await undo(ws);
    }));

    it("is refused before anything is changed once the platform no longer keeps the bookmark",
        () => withWorkspace(async ws => {
      // Recorded within the margin of the 30 days the platform keeps.
      ws.undo = { at: minutesAgo(30 * 24 * 60 - 9.5), bookmark: "bookmark-before" };
      putHook(ws, 1, true, 3);
      let events = recordRollback(ws);
      let off = vi.spyOn(ws.impl, "disableHook").mockImplementation(async () => {});

      await expect(undo(ws)).rejects.toThrow("This workspace has no rollback that can be undone.");

      expect(events).toStrictEqual([]);
      expect(off).not.toHaveBeenCalled();
      expect([ws.forgot, ws.recorded]).toStrictEqual([[], []]);
      // Recorded all the same, as any undo that was tried is.
      expect(await methods(ws)).toStrictEqual(["undoRollback"]);
      // One recorded a little later still runs.
      ws.undo = { at: minutesAgo(30 * 24 * 60 - 10.5), bookmark: "bookmark-before" };
      await undo(ws);
      expect(events.at(-2)).toStrictEqual(["restore", "bookmark-before"]);
    }));

    it.each<[string, Partial<AdminWriteCall>]>([
      ["another admin's", { admin: REQUESTER }],
      ["one made through the admin connection",
          { via: "gatekeeper", agent: { workspaceId: "agent-workspace" } }],
    ])("is a super admin's alone: %s is refused, recording nothing",
        (_name, overrides) => withWorkspace(async ws => {
      ws.undo = { at: minutesAgo(5), bookmark: "bookmark-before" };
      let events = recordRollback(ws);

      expect(await codeOf(undo(ws, overrides))).toBe(superAdminRequired);

      expect(events).toStrictEqual([]);
      expect(await methods(ws)).toStrictEqual([]);
    }));
  });

  it("does not restart when the platform refuses the restore", () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    let events = recordRollback(ws, "restore");

    await expect(rollback(ws)).rejects.toThrow("The platform refused the restore.");

    expect(events.map(([step]) => step)).toStrictEqual(STEPS.slice(0, -1));
  }));

  it("answers its caller, then restarts as any restart does", () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    recordRollback(ws);
    // The real restart, but for the abort that would end the test.
    vi.mocked(ws.impl.scheduleAccessRestart).mockRestore();
    let abort = vi.spyOn(ws.impl.ctx, "abort").mockImplementation(() => {});

    await rollback(ws);

    // Answered before the restart, which waits for the answer to leave.
    expect(abort).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(abort.mock.calls).toStrictEqual([["Gadget restarted."]]));
  }));

  it("holds every other event off from its checks until it has restarted",
      () => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    let events = recordRollback(ws);
    let restore = vi.mocked(ws.impl.ctx.storage.onNextSessionRestoreBookmark);
    let answer = restore.getMockImplementation()!;
    let other: Promise<void> | undefined;
    restore.mockImplementation(async (...args: unknown[]) => {
      // Another call on the workspace, sent while the rollback is under way: one refused for its
      // blank reason as soon as it is delivered.
      other = env.TEST_OVERSEER.get(ws.state.id)
          .applyAdminWrite(callOf("restartWorkspace", {}, { reason: " " }))
          .then(() => { throw new Error("Expected a refusal."); },
              () => { events.push(["other event"]); });
      // Long enough for it to be delivered and answered, were nothing holding it off.
      await scheduler.wait(100);
      return answer(...args);
    });

    await rollback(ws);
    await other;

    expect(events.map(([step]) => step)).toStrictEqual([...STEPS, "other event"]);
  }));
});

// A rollback puts a grant back as it stood then, so its owner's account, which no rollback
// reaches, says when the workspace was last rolled back, and no grant from before counts.
describe("the grants a content read may run under", () => {
  const LIFETIME_MS = ADMIN_GRANT_LIFETIME_SECONDS * 1000;
  // A stored grant given or last renewed `minutes` minutes ago, as one is: ending a lifetime on.
  let givenAgo = (minutes: number) => {
    let at = Date.now() - minutes * 60 * 1000;
    return { grantedAt: new Date(at), expiresAt: new Date(at + LIFETIME_MS) };
  };
  let ids = async (ws: Workspace, ownerOnly = false) =>
      (await ws.impl.usableAdminGrants(ownerOnly)).map((grant: AdminAccessGrant) => grant.id);

  it("are every live one while the workspace was never rolled back", () => withWorkspace(async ws => {
    let approval = putGrant(ws, givenAgo(30));
    let own = putOwnerGrant(ws, givenAgo(60));
    putGrant(ws, { ...givenAgo(90), revokedAt: new Date() });

    expect(await ids(ws)).toStrictEqual([approval.id, own.id]);
    expect(await ids(ws, true)).toStrictEqual([own.id]);
    expect(await ws.impl.contentGrant()).toStrictEqual(approval);
  }));

  it("leave out one given before the last rollback, and keep one given or renewed after it",
      () => withWorkspace(async ws => {
    ws.rolledBackAt = new Date(Date.now() - 45 * 60 * 1000);
    // Given before it: brought back by it, unrevoked whatever was done to it since.
    let before = putGrant(ws, givenAgo(60));
    // The owner's, given long before and renewed since: fresh consent.
    let renewed = putOwnerGrant(ws,
        { grantedAt: new Date(Date.now() - 48 * 60 * 60 * 1000), expiresAt: givenAgo(30).expiresAt });

    expect(await ids(ws)).toStrictEqual([renewed.id]);
    expect(await ws.impl.contentGrant()).toStrictEqual(renewed);
    // It is still live by its own record, which the owner and the admins see and can end.
    expect(ws.impl.liveAdminGrants().map((grant: AdminAccessGrant) => grant.id))
        .toContain(before.id);

    ws.impl.storage.ownerAdminGrant.put(null);
    expect(await ids(ws)).toStrictEqual([]);
    // With none usable, only the owner's account-wide grant is left, and this account has none.
    expect(await ws.impl.contentGrant()).toBeUndefined();
  }));

  it("ask the owner's account once per instance, and not at all with no live grant",
      () => withWorkspace(async ws => {
    expect(await ids(ws)).toStrictEqual([]);
    expect(ws.asked).toBe(0);

    putGrant(ws, givenAgo(30));
    await ids(ws);
    await ids(ws);
    await ws.impl.contentGrant();
    expect(ws.asked).toBe(1);
  }));

  it("are none while the owner's account cannot say, and it is asked again",
      () => withWorkspace(async ws => {
    let grant = putGrant(ws, givenAgo(30));
    ws.rolledBackAt = new Error("The account is unavailable");

    expect(await ids(ws)).toStrictEqual([]);
    expect(await ws.impl.contentGrant()).toBeUndefined();

    ws.rolledBackAt = undefined;
    expect(await ids(ws)).toStrictEqual([grant.id]);
  }));

  it("leave out a grant ended while the owner's account was asked", () => withWorkspace(async ws => {
    let ended = putGrant(ws, givenAgo(30));
    let kept = putOwnerGrant(ws, givenAgo(60));
    ws.whileAsked = () => {
      ws.impl.storage.adminGrants.put({ ...ended, revokedAt: new Date() });
    };

    expect(await ids(ws)).toStrictEqual([kept.id]);
  }));

  it("are none when the workspace is deleted while the owner's account was asked",
      () => withWorkspace(async ws => {
    putGrant(ws, givenAgo(30));
    ws.whileAsked = () => { ws.impl.ownerId = undefined; };

    expect(await ids(ws)).toStrictEqual([]);
  }));

  // A rollback is recorded in the owner's account before its restore is asked for, and the
  // record is withdrawn when the rollback is then refused: nothing was restored.
  it.each<[string, "bookmark" | "restore" | undefined, string, boolean]>([
    ["count as they did once a rollback refused by the platform has had its record withdrawn",
      "restore", "", true],
    ["count as they did when the account never took the record", undefined,
      "recordWorkspaceRollback", true],
    ["are none while the account still holds the record of a rollback that was refused", "restore",
      "withdrawWorkspaceRollback", false],
  ])("%s", (_name, refuse, failing, counts) => withWorkspace(async ws => {
    madeHoursAgo(ws, 48);
    let grant = putGrant(ws, givenAgo(30));
    expect(await ids(ws)).toStrictEqual([grant.id]);
    let users = ws.impl.users;
    if (failing) {
      ws.impl.users = { ...users, get: (id: string) => ({ ...users.get(id),
          [failing]: async () => { throw new Error("The account did not answer"); } }) };
    }
    recordRollback(ws, refuse);

    await expect(ws.instance.applyAdminWrite(
        callOf("rollbackWorkspace", { to: ROLLBACK_TO }))).rejects.toThrow();
    ws.impl.users = users;

    // The instance lives on, and goes by what the account says now, not by what it was told
    // before the rollback: it asks again.
    expect(await ids(ws)).toStrictEqual(counts ? [grant.id] : []);
    expect(ws.asked).toBe(2);
    expect(ws.pending === undefined).toBe(counts);
  }));
});

describe("what the workspace keeps of a write", () => {
  it.each<[AdminWriteAction, AdminWriteArgs]>([
    ["stopAgent", { chatId: CHAT_ID }],
    ["restartWorkspace", {}],
    ["rollbackWorkspace", { to: ROLLBACK_TO }],
  ])("keeps no entry of %s in its action log, and tells its sessions of none",
      (action, args) => withWorkspace(async ws => {
    // The restart would end the session reading the log, and so would the rollback.
    vi.spyOn(ws.impl, "scheduleAccessRestart").mockImplementation(async () => undefined);
    vi.spyOn(ws.impl, "scheduleRollback").mockImplementation(async () => undefined);
    await asOwner(ws, async client => {
      using subscriber = actionSubscriber();
      let subscription = await client.subscribeToActions(subscriber.stub);

      await ws.instance.applyAdminWrite(callOf(action, args));

      expect(await client.listActions({ filter: "all" })).toEqual({ entries: [] });
      // Long enough for a delivery to have arrived, had one been made.
      await scheduler.wait(50);
      expect(subscriber.delivered).toStrictEqual([]);
      (subscription as unknown as Disposable)[Symbol.dispose]();
    });
    expect([...ws.impl.storage.actions.list()]).toStrictEqual([]);
    // The deployment-wide record is the write's only trace.
    expect((await deploymentRecords(ws)).map(record => record.method)).toStrictEqual([action]);
  }));
});

// --- A grant to read the workspace's content, approved by a super admin ---

const DAY_MS = 24 * 60 * 60 * 1000;
const REQUESTER_PROFILE: AiChatAuthorInfo = { type: "user", id: REQUESTER, name: "Rex Requester" };
// The key the workspace stores its owner's grant under, and the prefix of those it stores the
// admins' grants under.
const OWNER_GRANT_KEY = "ownerAdminGrant";
const GRANT_KEYS = "adminGrants:";

// Sets impl.env as setEnv() does, with the level in force at "content": the cap and the admins'
// choice both say so.
function setContentLevel(ws: Workspace, vars: Record<string, unknown> = {}): void {
  let config = JSON.stringify(
      { adminWorkspaceAccess: "content", adminAuditRetentionDays: RETENTION });
  setEnv(ws, {
    ADMIN_WORKSPACE_ACCESS_MAX: "content",
    BLUEPRINTS: { get: async (key: string) => key === ADMIN_CONFIG_KEY ? config : null },
    ...vars,
  });
}

// A workspace as withWorkspace() seeds it, on a deployment whose level in force is "content".
function withContentWorkspace(fn: (ws: Workspace) => Promise<void>): Promise<void> {
  return withWorkspace(async ws => {
    setContentLevel(ws);
    ws.accounts.set(REQUESTER, REQUESTER_PROFILE);
    await fn(ws);
  });
}

// A claimed content access request as AdminApiImpl.approveContentAccess() hands one over: asked
// for by REQUESTER, approved by ADMIN.
function contentGrantOf(overrides: Partial<AdminContentGrantCall> = {}): AdminContentGrantCall {
  return {
    requestId: `request-${crypto.randomUUID()}`, requestedBy: REQUESTER, reason: REASON,
    workspaceOwner: OWNER.id, admin: ADMIN, sessionId: SESSION_ID, via: "api", ...overrides,
  };
}

// The admins' grants the workspace stores, in no particular order.
function storedGrants(ws: Workspace): AdminAccessGrant[] {
  return [...ws.impl.storage.adminGrants.list()];
}

// Everything the workspace stores but its grants.
function storedBesidesGrants(ws: Workspace): [string, unknown][] {
  return stored(ws)
      .filter(([key]) => key !== OWNER_GRANT_KEY && !key.startsWith(GRANT_KEYS));
}

// A stored approval's grant given an hour ago and live for another, with `overrides`.
function putGrant(ws: Workspace, overrides: Partial<AdminAccessGrant> = {}): AdminAccessGrant {
  let grant: AdminAccessGrant = {
    id: crypto.randomUUID(), level: "content", source: "admins", scope: "workspace",
    grantedBy: namedUser(ADMIN_PROFILE), requestedBy: REQUESTER,
    requestId: `request-${crypto.randomUUID()}`, reason: REASON,
    grantedAt: new Date(Date.now() - 60 * 60 * 1000),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ...overrides,
  };
  ws.impl.storage.adminGrants.put(grant);
  return grant;
}

// The grant the workspace's owner gave, as it is stored: given an hour ago and live for another,
// with `overrides`.
function putOwnerGrant(ws: Workspace, overrides: Partial<AdminAccessGrant> = {}): AdminAccessGrant {
  let grant: AdminAccessGrant = {
    id: crypto.randomUUID(), level: "content", source: "owner", scope: "workspace",
    grantedBy: namedUser(OWNER),
    grantedAt: new Date(Date.now() - 60 * 60 * 1000),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    ...overrides,
  };
  ws.impl.storage.ownerAdminGrant.put(grant);
  return grant;
}

// The owner's grant as the workspace stores it.
function ownerGrant(ws: Workspace): AdminAccessGrant | null {
  return ws.impl.storage.ownerAdminGrant.get();
}

// The names of the calls made to any account from here on, in order.
function accountCalls(ws: Workspace): string[] {
  let calls: string[] = [];
  let users = ws.impl.users;
  let recorded = (user: object) => new Proxy(user, {
    get: (target, key) => {
      let value = Reflect.get(target, key);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(key));
        return value(...args);
      };
    },
  });
  ws.impl.users = {
    ...users,
    get: (id: string) => recorded(users.get(id)),
    getByName: (name: string) => recorded(users.getByName(name)),
  };
  return calls;
}

describe("grantAdminContent", () => {
  it("stores a grant from the approver for the request, and resolves its id",
      () => withContentWorkspace(async ws => {
    let grant = contentGrantOf({ reason: `  ${REASON}  ` });
    let before = Date.now();

    let { grantId } = await ws.instance.grantAdminContent(grant);

    let [kept] = storedGrants(ws);
    expect(storedGrants(ws)).toStrictEqual([{
      id: expect.any(String), level: "content", source: "admins", scope: "workspace",
      // The approver, as a record names a user: an id and a name, and no other profile field.
      grantedBy: { id: ADMIN, name: "Ada Admin" },
      requestedBy: REQUESTER, requestId: grant.requestId, reason: REASON,
      grantedAt: expect.any(Date), expiresAt: expect.any(Date),
    }]);
    expect(kept.grantedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(kept.expiresAt.getTime())
        .toBe(kept.grantedAt.getTime() + ADMIN_GRANT_LIFETIME_SECONDS * 1000);
    expect(grantId).toBe(kept.id);

    // The one record is the approval's. It names the grant, so the calls made under it lead back
    // to the approval.
    expect(await workspaceRecords(ws)).toEqual([{
      kind: "grant", method: "approveContentAccess", at: expect.any(Date),
      admin: ADMIN, sessionId: SESSION_ID, via: "api", requestId: grant.requestId,
      workspaceId: ws.id, workspaceOwner: OWNER.id, workspaceTitle: "Quarterly plan",
      reason: REASON, requestedBy: REQUESTER, grantId: kept.id,
    }]);
  }));

  it("lets a content call answer, and is listed where admins inspect the workspace",
      () => withContentWorkspace(async ws => {
    let view = await ws.instance.openForAdmin(ADMIN, "Looking into ticket 42", "view-session", {
      via: "api", access: "content", expiresAt: new Date(Date.now() + 60 * 1000),
    });
    expect(await codeOf(view.getChat(CHAT_ID))).toBe(ADMIN_ACCESS_ERROR_CODES.grantRequired);
    expect((await view.describe()).grants).toStrictEqual([]);

    await ws.instance.grantAdminContent(contentGrantOf());

    let [kept] = storedGrants(ws);
    expect((await view.describe()).grants).toStrictEqual([kept]);
    await expect(view.getChat(CHAT_ID)).resolves.toBeDefined();
    let page = await env.TEST_ADMIN_AUDIT.getByName("")
        .list({ workspace: ws.id, method: "getChat", limit: 200 }, RETENTION);
    expect(page.records).toMatchObject([
      { method: "getChat", grantId: kept.id },
      { method: "getChat", refused: ADMIN_ACCESS_ERROR_CODES.grantRequired },
    ]);
  }));

  it("ends the live admins' grant it replaces, as ended by the approver, and leaves the owner's",
      () => withContentWorkspace(async ws => {
    let replaced = putGrant(ws);
    let owners = putOwnerGrant(ws);
    let ended = putGrant(ws, { revokedAt: new Date(Date.now() - 1000), revokedBy: namedUser(OWNER) });

    let { grantId } = await ws.instance.grantAdminContent(contentGrantOf());

    let byId = new Map(storedGrants(ws).map(grant => [grant.id, grant]));
    expect(byId.get(replaced.id)).toStrictEqual(
        { ...replaced, revokedAt: expect.any(Date), revokedBy: { id: ADMIN, name: "Ada Admin" } });
    expect(ownerGrant(ws)).toStrictEqual(owners);
    expect(byId.get(ended.id)).toStrictEqual(ended);
    expect(ws.impl.liveAdminGrants().map(grant => grant.id).toSorted())
        .toStrictEqual([grantId, owners.id].toSorted());
    // The approval's record names the grant it ended.
    expect(await workspaceRecords(ws)).toMatchObject(
        [{ method: "approveContentAccess", grantId, replacedGrantId: replaced.id }]);
  }));

  it("is recorded, then stored, and enters nothing in the action log",
      () => withContentWorkspace(async ws => {
    let events = recordOrder(ws, async () => {
      expect(storedGrants(ws)).toStrictEqual([]);
    });

    await ws.instance.grantAdminContent(contentGrantOf());

    expect(events).toStrictEqual(["audit"]);
    expect(storedGrants(ws)).toHaveLength(1);
  }));

  it("stores nothing when the record cannot be written", () => withContentWorkspace(async ws => {
    let before = stored(ws);
    recordOrder(ws, async () => { throw new Error("The audit log is unavailable"); });

    await expect(ws.instance.grantAdminContent(contentGrantOf()))
        .rejects.toThrow("The audit log is unavailable");

    expect(stored(ws)).toStrictEqual(before);
  }));

  it("is given to a super admin who made the request", () => withContentWorkspace(async ws => {
    await ws.instance.grantAdminContent(contentGrantOf({ requestedBy: ADMIN }));
    expect(storedGrants(ws)).toMatchObject([{ requestedBy: ADMIN, grantedBy: { id: ADMIN } }]);
  }));

  it.each([
    ["the requester", { admin: REQUESTER }],
    ["while this workspace's environment names no super admin", { SUPER_ADMINS: undefined }],
  ] as const)("refuses an approver who is not a super admin, %s, before any record",
      (_name, overrides) => withContentWorkspace(async ws => {
    let { admin, ...vars } = overrides as { admin?: string };
    setContentLevel(ws, vars);
    let before = stored(ws);
    expect(await codeOf(ws.instance.grantAdminContent(contentGrantOf(admin ? { admin } : {}))))
        .toBe(ADMIN_GRANT_ERROR_CODES.superAdminRequired);
    expect(stored(ws)).toStrictEqual(before);
    expect(await workspaceRecords(ws)).toStrictEqual([]);
  }));

  it.each([
    ["an approver", { admin: OWNER.id }],
    ["a requester", { requestedBy: "former-admin@example.test" }],
  ] as const)("refuses %s who is not an admin, before any record", (_name, overrides) =>
      withContentWorkspace(async ws => {
    let before = stored(ws);
    expect(await codeOf(ws.instance.grantAdminContent(contentGrantOf(overrides))))
        .toBe(ADMIN_ACCESS_ERROR_CODES.notAdmin);
    expect(stored(ws)).toStrictEqual(before);
    expect(await workspaceRecords(ws)).toStrictEqual([]);
  }));

  it("refuses a request naming another owner than the workspace's, before any record",
      () => withContentWorkspace(async ws => {
    let before = stored(ws);
    let refused = ws.instance.grantAdminContent(contentGrantOf({ workspaceOwner: BOB.id }));
    // Its own code: the workspace is alive, and `workspaceNotFound` would drop it from the
    // directory.
    expect(await codeOf(refused)).toBe(ADMIN_GRANT_ERROR_CODES.workspaceChanged);
    expect(stored(ws)).toStrictEqual(before);
    expect(await workspaceRecords(ws)).toStrictEqual([]);
  }));

  it("refuses a bad reason and a bad via, before any record",
      () => withContentWorkspace(async ws => {
    let before = stored(ws);
    for (let overrides of [{ reason: "   " }, { via: "agent" as any }]) {
      await expect(ws.instance.grantAdminContent(contentGrantOf(overrides)))
          .rejects.toBeInstanceOf(TypeError);
    }
    expect(stored(ws)).toStrictEqual(before);
    expect(await workspaceRecords(ws)).toStrictEqual([]);
  }));

  it("is given whatever ADMIN_WORKSPACE_WRITES says: it is not a write",
      () => withContentWorkspace(async ws => {
    setContentLevel(ws, { ADMIN_WORKSPACE_WRITES: "off" });
    await ws.instance.grantAdminContent(contentGrantOf());
    expect(storedGrants(ws)).toHaveLength(1);
  }));

  it("takes a super admin's account whatever the case of its name",
      () => withContentWorkspace(async ws => {
    setContentLevel(ws, {
      ADMINS: ["alice@example.com", "grace@example.com"], SUPER_ADMINS: ["grace@example.com"],
    });
    let request = { requestedBy: "alice@example.com" };

    expect(await codeOf(ws.instance.grantAdminContent(
        contentGrantOf({ ...request, admin: "Alice@Example.com" }))))
        .toBe(ADMIN_GRANT_ERROR_CODES.superAdminRequired);

    await ws.instance.grantAdminContent(contentGrantOf({ ...request, admin: "Grace@Example.com" }));
    expect(storedGrants(ws)).toMatchObject(
        [{ requestedBy: "alice@example.com", grantedBy: { id: "Grace@Example.com" } }]);
  }));

  it.each([
    ["the admins' choice", { adminWorkspaceAccess: "metadata" }, "content"],
    ["the environment's cap", { adminWorkspaceAccess: "content" }, "metadata"],
    ["a cap left unset", { adminWorkspaceAccess: "content" }, undefined],
  ])("refuses while the level in force is below content, by %s", (_name, config, cap) =>
      withContentWorkspace(async ws => {
    setContentLevel(ws, {
      ADMIN_WORKSPACE_ACCESS_MAX: cap,
      BLUEPRINTS: { get: async () => JSON.stringify(config) },
    });
    let before = stored(ws);

    expect(await codeOf(ws.instance.grantAdminContent(contentGrantOf())))
        .toBe(ADMIN_ACCESS_ERROR_CODES.contentOff);

    expect(stored(ws)).toStrictEqual(before);
    expect(await deploymentRecords(ws)).toStrictEqual([]);
  }));

  it.each([
    ["is given at AdminSettings' level", "content", true],
    ["still refuses by this environment's cap", "metadata", false],
  ] as const)("%s while the KV mirror lags it", (_name, cap, given) =>
      withContentWorkspace(async ws => {
    setContentLevel(ws, {
      ADMIN_WORKSPACE_ACCESS_MAX: cap,
      BLUEPRINTS: { get: async () => JSON.stringify({ adminWorkspaceAccess: "metadata" }) },
    });
    // The deployment's AdminSettings, which the workspace reaches through ctx.exports.
    let settings = (run: (stored: any) => unknown) => runInDurableObject(
        env.TEST_ADMIN_SETTINGS.getByName(""),
        (admin: AdminSettings) => run((admin as unknown as { storage: any }).storage.adminConfig));
    let previous = await settings(stored => stored.get());
    await settings(stored => stored.put({ ...previous, adminWorkspaceAccess: "content" }));
    try {
      let granted = ws.instance.grantAdminContent(contentGrantOf());
      if (given) {
        await granted;
        expect(storedGrants(ws)).toHaveLength(1);
      } else {
        expect(await codeOf(granted)).toBe(ADMIN_ACCESS_ERROR_CODES.contentOff);
        expect(await deploymentRecords(ws)).toStrictEqual([]);
      }
    } finally {
      await settings(stored => stored.put(previous));
    }
  }));

  it("writes no record for a workspace deleted while the level is read",
      () => withContentWorkspace(async ws => {
    let before = stored(ws);
    setContentLevel(ws, { BLUEPRINTS: { get: async () => {
      ws.impl.ownerId = undefined;
      return JSON.stringify({ adminWorkspaceAccess: "content" });
    } } });

    expect(await codeOf(ws.instance.grantAdminContent(contentGrantOf())))
        .toBe(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);

    expect(stored(ws)).toStrictEqual(before);
    expect(await deploymentRecords(ws)).toStrictEqual([]);
  }));

  it("gives one grant for a request handed over twice", () => withContentWorkspace(async ws => {
    let grant = contentGrantOf();
    await ws.instance.grantAdminContent(grant);
    let after = stored(ws);

    expect(await codeOf(ws.instance.grantAdminContent(grant)))
        .toBe(ADMIN_GRANT_ERROR_CODES.requestNotPending);

    // Refused before any record: the log holds one approval.
    expect(stored(ws)).toStrictEqual(after);
    expect(storedGrants(ws)).toHaveLength(1);
    expect((await grantRecords(ws)).map(record => record.method))
        .toStrictEqual(["approveContentAccess"]);

    // Another request for the same workspace gives a grant of its own, which replaces the first;
    // the first request is still not pending.
    let { grantId } = await ws.instance.grantAdminContent(contentGrantOf());
    expect(ws.impl.liveAdminGrants().map(live => live.id)).toStrictEqual([grantId]);
    expect(await codeOf(ws.instance.grantAdminContent(grant)))
        .toBe(ADMIN_GRANT_ERROR_CODES.requestNotPending);
  }));

  it("gives one grant for a request that was applied while its record was appended",
      () => withContentWorkspace(async ws => {
    let grant = contentGrantOf();
    let first: AdminAccessGrant | undefined;
    recordOrder(ws, async () => { first = putGrant(ws, { requestId: grant.requestId }); });

    expect(await codeOf(ws.instance.grantAdminContent(grant)))
        .toBe(ADMIN_GRANT_ERROR_CODES.requestNotPending);

    expect(storedGrants(ws)).toStrictEqual([first]);
  }));

  it("stores no grant for a workspace deleted while its record is appended",
      () => withContentWorkspace(async ws => {
    recordOrder(ws, async () => { ws.impl.ownerId = undefined; });

    expect(await codeOf(ws.instance.grantAdminContent(contentGrantOf())))
        .toBe(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);

    expect(storedGrants(ws)).toStrictEqual([]);
  }));

  it("deletes the admins' grants that ended longer ago than the retention, and leaves the owner's",
      () => withContentWorkspace(async ws => {
    let longAgo = new Date(Date.now() - 2 * RETENTION * DAY_MS);
    putGrant(ws, { expiresAt: longAgo });
    let owners = putOwnerGrant(ws, { revokedAt: longAgo, revokedBy: namedUser(OWNER) });
    let ranOut = putGrant(ws, { expiresAt: new Date(Date.now() - DAY_MS) });

    await ws.instance.grantAdminContent(contentGrantOf());

    let [given] = ws.impl.liveAdminGrants();
    expect(storedGrants(ws).map(grant => grant.id).toSorted())
        .toStrictEqual([ranOut.id, given.id].toSorted());
    expect(ownerGrant(ws)).toStrictEqual(owners);
    // A grant that ran out is recorded by nothing, and neither is its deletion.
    expect((await grantRecords(ws)).map(record => record.method))
        .toStrictEqual(["approveContentAccess"]);
  }));
});

// The admin who ends a grant, through a session and a `via` of their own.
const ENDER: AdminGrantActor = { admin: REQUESTER, sessionId: "ending-session", via: "cli" };
const END_REASON = "The ticket is closed";

describe("endAdminGrant", () => {
  it("records the ending of the grant, then ends it", () => withContentWorkspace(async ws => {
    let request = contentGrantOf();
    await ws.instance.grantAdminContent(request);
    let [given] = storedGrants(ws);
    let before = Date.now();

    await ws.instance.endAdminGrant(ENDER, given.id, `  ${END_REASON}  `);

    // The step is the ending admin's, by the id their session carries; the request, its
    // requester and its reason are the stored grant's.
    let records = await grantRecords(ws);
    expect(records.map(record => record.method))
        .toStrictEqual(["approveContentAccess", "endWorkspaceGrant"]);
    expect(records[1]).toEqual({
      kind: "grant", method: "endWorkspaceGrant", at: expect.any(Date),
      admin: REQUESTER, sessionId: "ending-session", via: "cli", requestId: request.requestId,
      workspaceId: ws.id, workspaceOwner: OWNER.id, workspaceTitle: "Quarterly plan",
      reason: REASON, requestedBy: REQUESTER, grantId: given.id, endReason: END_REASON,
    });

    let [ended] = storedGrants(ws);
    expect(ended).toStrictEqual({
      ...given, revokedAt: expect.any(Date), revokedBy: { id: REQUESTER, name: "Rex Requester" },
    });
    expect(ended.revokedAt!.getTime()).toBeGreaterThanOrEqual(before);
    expect(ws.impl.liveAdminGrants()).toStrictEqual([]);

    // The grant's whole life in this workspace, by its kind.
    let page = await env.TEST_ADMIN_AUDIT.getByName("")
        .list({ kind: "grant", workspace: ws.id, limit: 200 }, RETENTION);
    expect(page.records.map(record => record.method))
        .toStrictEqual(["endWorkspaceGrant", "approveContentAccess"]);
  }));

  it("ends content on the view's next call", () => withContentWorkspace(async ws => {
    let grant = putGrant(ws);
    let view = await ws.instance.openForAdmin(ADMIN, "Looking into ticket 42", "view-session", {
      via: "api", access: "content", expiresAt: new Date(Date.now() + 60 * 1000),
    });
    await expect(view.getChat(CHAT_ID)).resolves.toBeDefined();

    await ws.instance.endAdminGrant(ENDER, grant.id, END_REASON);

    expect(await codeOf(view.getChat(CHAT_ID))).toBe(ADMIN_ACCESS_ERROR_CODES.grantRequired);
    expect((await view.describe()).grants).toStrictEqual([]);
  }));

  it("names an admin who has no account by their id", () => withContentWorkspace(async ws => {
    ws.accounts.delete(REQUESTER);
    let grant = putGrant(ws);

    await ws.instance.endAdminGrant(ENDER, grant.id, END_REASON);

    expect(storedGrants(ws)).toMatchObject([{ revokedBy: { id: REQUESTER, name: REQUESTER } }]);
  }));

  it("works with writes off and whatever the level in force", () => withWorkspace(async ws => {
    // At "metadata", as withWorkspace() sets it.
    setEnv(ws, { ADMIN_WORKSPACE_WRITES: "off" });
    let grant = putGrant(ws);

    await ws.instance.endAdminGrant(ENDER, grant.id, END_REASON);

    expect(ws.impl.liveAdminGrants()).toStrictEqual([]);
    expect(await grantRecords(ws)).toMatchObject(
        [{ method: "endWorkspaceGrant", admin: REQUESTER }]);
  }));

  it("refuses an id that names no live grant an approval gave, recording nothing",
      () => withContentWorkspace(async ws => {
    let owners = putOwnerGrant(ws);
    let ended = putGrant(ws, { revokedAt: new Date(), revokedBy: namedUser(ADMIN_PROFILE) });
    let ranOut = putGrant(ws, { expiresAt: new Date(Date.now() - 1000) });
    let before = stored(ws);

    // An owner's grant is the owner's to end.
    for (let id of [owners.id, ended.id, ranOut.id, crypto.randomUUID()]) {
      expect(await codeOf(ws.instance.endAdminGrant(ENDER, id, END_REASON)))
          .toBe(ADMIN_GRANT_ERROR_CODES.notFound);
    }

    expect(stored(ws)).toStrictEqual(before);
    expect(ws.impl.liveAdminGrants()).toStrictEqual([owners]);
    expect(await workspaceRecords(ws)).toStrictEqual([]);
  }));

  it("refuses an uninitialised workspace without initialising it", () => withWorkspace(async ws => {
    expect(await codeOf(ws.instance.endAdminGrant(ENDER, crypto.randomUUID(), END_REASON)))
        .toBe(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);
    expect(stored(ws)).toStrictEqual([]);
  }, { seed: false }));

  it("refuses a bad reason, a bad via and a caller who is not an admin, recording nothing",
      () => withContentWorkspace(async ws => {
    let grant = putGrant(ws);
    let before = stored(ws);

    for (let reason of ["", "   ", "r".repeat(501)]) {
      await expect(ws.instance.endAdminGrant(ENDER, grant.id, reason))
          .rejects.toBeInstanceOf(TypeError);
    }
    await expect(ws.instance.endAdminGrant({ ...ENDER, via: "agent" as any }, grant.id, END_REASON))
        .rejects.toBeInstanceOf(TypeError);
    expect(await codeOf(
        ws.instance.endAdminGrant({ ...ENDER, admin: OWNER.id }, grant.id, END_REASON)))
        .toBe(ADMIN_ACCESS_ERROR_CODES.notAdmin);

    expect(stored(ws)).toStrictEqual(before);
    expect(await workspaceRecords(ws)).toStrictEqual([]);
  }));

  it("leaves the grant live when its record cannot be written",
      () => withContentWorkspace(async ws => {
    let grant = putGrant(ws);
    let before = stored(ws);
    recordOrder(ws, async () => { throw new Error("The audit log is unavailable"); });

    await expect(ws.instance.endAdminGrant(ENDER, grant.id, END_REASON))
        .rejects.toThrow("The audit log is unavailable");

    expect(stored(ws)).toStrictEqual(before);
    expect(ws.impl.liveAdminGrants()).toStrictEqual([grant]);
  }));

  it("ends the grant only once its record is written", () => withContentWorkspace(async ws => {
    let grant = putGrant(ws);
    let liveAtAppend: AdminAccessGrant[] | undefined;
    recordOrder(ws, async () => { liveAtAppend = ws.impl.liveAdminGrants(); });

    await ws.instance.endAdminGrant(ENDER, grant.id, END_REASON);

    expect(liveAtAppend).toStrictEqual([grant]);
    expect(ws.impl.liveAdminGrants()).toStrictEqual([]);
  }));

  it("leaves a grant another admin ended while its record was appended as that admin ended it",
      () => withContentWorkspace(async ws => {
    let grant = putGrant(ws);
    let first = { ...grant, revokedAt: new Date(), revokedBy: namedUser(ADMIN_PROFILE) };
    let events = recordOrder(ws, async () => { ws.impl.storage.adminGrants.put(first); });

    expect(await codeOf(ws.instance.endAdminGrant(ENDER, grant.id, END_REASON)))
        .toBe(ADMIN_GRANT_ERROR_CODES.notFound);

    // The record stands for the attempt.
    expect(events).toStrictEqual(["audit"]);
    expect(storedGrants(ws)).toStrictEqual([first]);
  }));

  it("ends nothing in a workspace deleted while the record is appended",
      () => withContentWorkspace(async ws => {
    let grant = putGrant(ws);
    recordOrder(ws, async () => { ws.impl.ownerId = undefined; });

    expect(await codeOf(ws.instance.endAdminGrant(ENDER, grant.id, END_REASON)))
        .toBe(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound);

    expect(storedGrants(ws)).toStrictEqual([grant]);
  }));

  it("ends a grant while the deployment's settings cannot be read, and leaves pruning to others",
      () => withContentWorkspace(async ws => {
    let longAgo = new Date(Date.now() - 2 * RETENTION * DAY_MS);
    let old = putGrant(ws, { expiresAt: longAgo });
    let owners = putOwnerGrant(ws, { expiresAt: longAgo });
    let grant = putGrant(ws);
    setContentLevel(ws, { BLUEPRINTS: { get: async () => { throw new Error("KV is down"); } } });

    await ws.instance.endAdminGrant(ENDER, grant.id, END_REASON);

    expect(storedGrants(ws).map(kept => kept.id).toSorted())
        .toStrictEqual([old.id, grant.id].toSorted());
    expect(ownerGrant(ws)).toStrictEqual(owners);
    expect(storedGrants(ws).find(kept => kept.id === grant.id)?.revokedAt).toBeInstanceOf(Date);
  }));
});

describe("what the workspace's owner is shown of an approval's grant", () => {
  it("is nothing: no entry, event, grant or account call, while it is given, live and ended",
      () => withContentWorkspace(async ws => {
    await asOwner(ws, async client => {
      // What a session subscribed to the workspace's metadata and actions is delivered.
      let delivered: unknown[] = [];
      using onMetadata = new NativeRpcStub((update: unknown) => { delivered.push(update); });
      using subscriber = actionSubscriber();
      let subscriptions = [
        await client.subscribeToMetadata(onMetadata as any),
        await client.subscribeToActions(subscriber.stub),
      ];
      await scheduler.wait(50);
      let metadata = await client.getMetadata();
      expect(delivered).toStrictEqual([metadata]);
      let before = storedBesidesGrants(ws);
      let calls = accountCalls(ws);

      // Nothing the owner can read, call or subscribe to differs for the grant: the owner has
      // no grant to read or to end.
      let unchanged = async () => {
        expect(await client.getAdminGrant()).toBeNull();
        await client.revokeAdminAccess();
        expect(await client.getMetadata()).toStrictEqual(metadata);
        expect((await client.listActions({ filter: "all" })).entries).toStrictEqual([]);
        expect(storedBesidesGrants(ws)).toStrictEqual(before);
        // Long enough for a delivery to have arrived, had one been made.
        await scheduler.wait(50);
        expect(delivered).toStrictEqual([metadata]);
        expect(subscriber.delivered).toStrictEqual([]);
      };

      await ws.instance.grantAdminContent(contentGrantOf());
      let [given] = storedGrants(ws);
      await unchanged();
      // The owner's calls left the grant as it was stored, and live.
      expect(storedGrants(ws)).toStrictEqual([given]);

      await ws.instance.endAdminGrant(ENDER, given.id, END_REASON);
      let [ended] = storedGrants(ws);
      await unchanged();
      expect(storedGrants(ws)).toStrictEqual([ended]);

      // The only accounts asked are the two admins', each for its profile; the owner's own
      // calls read the owner's profile.
      expect(calls.filter(call => call !== "whoami")).toStrictEqual(
          ["whoamiIfExists", "whoamiIfExists"]);
      // The owner's calls wrote no audit record: the log holds the admins' two steps.
      expect((await grantRecords(ws)).map(record => record.method))
          .toStrictEqual(["approveContentAccess", "endWorkspaceGrant"]);
      for (let subscription of subscriptions) {
        (subscription as unknown as Disposable)[Symbol.dispose]();
      }
    });
  }));

  it("enters nothing in the action log for any write or for a grant to read content",
      () => withContentWorkspace(async ws => {
    vi.spyOn(ws.impl, "scheduleAccessRestart").mockImplementation(async () => {});
    vi.spyOn(ws.impl, "scheduleRollback").mockImplementation(async () => {});
    let changes: [AdminWriteAction, AdminWriteArgs][] = [
      ["stopAgent", { chatId: CHAT_ID }], ["restartWorkspace", {}],
      ["rollbackWorkspace", { to: ROLLBACK_TO }],
    ];
    for (let [action, args] of changes) {
      await ws.instance.applyAdminWrite(callOf(action, args));
    }
    await ws.instance.grantAdminContent(contentGrantOf());

    expect([...ws.impl.storage.actions.list()]).toStrictEqual([]);
  }));
});
