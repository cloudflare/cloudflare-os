// Emails about shares: the Overseer records an invite with the share and hands it to the
// recipient's User DO, which sends it once. Runs against real Overseer and User DOs, with the
// SEND_EMAIL binding replaced by a recorder.

import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import type { UserDurableObject } from "../src/user.js";
import type { OverseerDurableObject } from "../src/overseer.js";
import { makeUserStorage } from "../src/storage-schema/user-storage.js";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations.js";
import { renderShareEmail, type ShareInvite } from "../src/share-email.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

type Impl = OverseerDurableObject["impl"];

// Every email sent, by recipient, whether the binding refuses the next send (with the code it
// refuses it with, which `refuse: true` leaves to an error that may pass), what it waits for before
// answering, and how many sends have begun, so that a test can act while a send is in flight.
const sent = new Map<string, EmailMessageBuilder[]>();
const binding = {
  refuse: false as boolean | string,
  gate: undefined as Promise<void> | undefined,
  begun: 0,
  async send(message: EmailMessageBuilder) {
    binding.begun++;
    await binding.gate;
    if (binding.refuse) {
      let code = binding.refuse === true ? "E_INTERNAL_SERVER_ERROR" : binding.refuse;
      throw Object.assign(new Error(code), {code});
    }
    let to = String(message.to);
    sent.set(to, [...sent.get(to) ?? [], message]);
    return {messageId: crypto.randomUUID()};
  },
};
const EMAIL_ENV = {SEND_EMAIL: binding, SHARE_EMAIL_FROM: "share@example.test"};

const withImpl = <T>(stub: DurableObjectStub<OverseerDurableObject>, fn: (impl: Impl) => Promise<T> | T) =>
  runInDurableObject(env.TEST_OVERSEER.get(stub.id), instance => fn(instance.impl));

// A user whose DO sends share emails, under username `name`.
const newUser = async (name: string, displayName: string) => {
  const user = env.TEST_USER.getByName(name);
  await runInDurableObject(user, (instance: UserDurableObject, ctx) => {
    let storage = makeUserStorage(ctx.storage);
    storage.created.put(true);
    storage.profile.put({type: "user", id: name, name: displayName});
    instance["env"] = {...instance["env"], ...EMAIL_ENV} as Cloudflare.Env;
  });
  return user;
};

// Alice's "Sales" workspace with gadget 10, "Pipeline", and a session of hers in it.
const setup = async () => {
  const owner = await newUser(`alice-${crypto.randomUUID()}@example.test`, "Alice Chen");
  const workspace = env.TEST_OVERSEER.getByName(crypto.randomUUID());
  await owner.newWorkspace(workspace.id.toString(), "Sales");
  await withImpl(workspace, impl => {
    impl.env = {...impl.env, ...EMAIL_ENV} as Cloudflare.Env;
    impl.storage.version.put(OVERSEER_STORAGE_VERSION);
    impl.storage.ownerId.put(owner.id.toString());
    impl.ownerId = owner.id.toString();
    impl.storage.title.put("Sales");
    impl.storage.gadgets.put({type: "gadget", id: 10, title: "Pipeline", created: new Date(0),
      bindingName: "PIPELINE", bindings: {}});
  });
  const session = await env.TEST_OVERSEER.get(workspace.id)
      .open(owner.id.toString(), (await owner.whoami()).id, new NativeRpcStub<() => void>(() => {}));
  return {owner, workspace, session};
};

it("emails someone once about access they did not already have", async () => {
  const {workspace, session} = await setup();
  const bob = `bob-${crypto.randomUUID()}@example.test`;
  await newUser(bob, "Bob");
  // Who only uses a gadget is no member, so not counted as one in Bob's email.
  const carol = `carol-${crypto.randomUUID()}@example.test`;
  await newUser(carol, "Carol");
  await session.addCollaborator(carol, {gadgetId: 10});

  await session.addCollaborator(bob, {gadgetId: 10});
  await vi.waitFor(() => expect(sent.get(bob)?.map(email => email.subject))
      .toEqual(["Alice Chen shared Pipeline with you"]));
  await session.addCollaborator(bob, "workspace");
  await vi.waitFor(() => expect(sent.get(bob)?.map(email => email.subject)).toEqual([
    "Alice Chen shared Pipeline with you", "Alice Chen added you to the Sales workspace",
  ]));
  const [gadget, whole] = sent.get(bob)!;
  expect(gadget.html).toContain(`/workspace/${workspace.id.toString()}?w=10"`);
  expect(whole.text).toContain("2 members \u00b7 1 gadget");

  // Shared again, and a gadget the workspace already gives them: nothing new to tell them.
  await session.addCollaborator(bob, "workspace");
  await session.addCollaborator(bob, {gadgetId: 10});
  await withImpl(workspace, impl => impl.deliverUserUpdates());
  expect(sent.get(bob)).toHaveLength(2);
});

it("sends an invite delivered twice once", async () => {
  const carol = `carol-${crypto.randomUUID()}@example.test`;
  const user = await newUser(carol, "Carol");
  const invite: ShareInvite = {id: crypto.randomUUID(), workspaceId: "w", workspaceTitle: "Sales",
    sharer: {id: "alice@example.test", name: "Alice Chen"}, shared: {kind: "workspace", members: 2, gadgets: 0}};
  await user.recordShareInvites([invite]);
  await vi.waitFor(() => expect(sent.get(carol)).toHaveLength(1));
  await user.recordShareInvites([invite]);
  await runInDurableObject(user, instance => instance.alarm());
  expect(sent.get(carol)).toHaveLength(1);
});

// Has `user`'s DO refuse every invite from `workspace` until the returned function is called.
const holdInvites = async (workspace: DurableObjectStub<OverseerDurableObject>, user: DurableObjectStub<UserDurableObject>) => {
  let users: Impl["users"] | undefined;
  await withImpl(workspace, impl => {
    const real = users = impl.users;
    impl.users = {
      idFromName: (name: string) => real.idFromName(name),
      idFromString: (id: string) => real.idFromString(id),
      get: (id: DurableObjectId) => id.equals(user.id) ? {
        whoamiIfExists: () => real.get(id).whoamiIfExists(),
        recordShareInvites: async () => { throw new Error("User DO handoff timed out."); },
      } : real.get(id),
    } as unknown as Impl["users"];
  });
  return () => withImpl(workspace, impl => { impl.users = users!; });
};

it("emails no one whose access was taken away before the invite reached them", async () => {
  const {workspace, session} = await setup();
  const dave = `dave-${crypto.randomUUID()}@example.test`;
  const daveUser = await newUser(dave, "Dave");
  const release = await holdInvites(workspace, daveUser);
  await session.addCollaborator(dave, "workspace");
  await withImpl(workspace, async impl => {
    await impl.deliverUserUpdates();
    expect(impl.storage.pendingUserUpdates.get(daveUser.id.toString())?.invites).toHaveLength(1);
  });
  await release();
  await session.removeCollaborator(dave, []);
  await withImpl(workspace, async impl => {
    await impl.deliverUserUpdates();
    expect(impl.storage.pendingUserUpdates.get(daveUser.id.toString())).toBeUndefined();
  });
  expect(sent.get(dave)).toBeUndefined();
});

it("emails no one about a gadget deleted before the invite reached them", async () => {
  const {workspace, session} = await setup();
  const uma = `uma-${crypto.randomUUID()}@example.test`;
  const umaUser = await newUser(uma, "Uma");
  const release = await holdInvites(workspace, umaUser);
  await session.addCollaborator(uma, {gadgetId: 10});
  // A member since, so she still holds whatever the workspace has.
  await session.addCollaborator(uma, "workspace");
  await withImpl(workspace, impl => impl.deliverUserUpdates());
  await release();
  await withImpl(workspace, impl => { impl.storage.gadgets.delete(10); });
  // The retry its failure scheduled.
  await runInDurableObject(env.TEST_OVERSEER.get(workspace.id), instance => instance.alarm());
  await vi.waitFor(() => expect(sent.get(uma)?.map(email => email.subject))
      .toEqual(["Alice Chen added you to the Sales workspace"]));
});

it("sends nothing to a username that is no address, and offers no switch for it", async () => {
  const name = `erin-${crypto.randomUUID()}`;
  const user = await newUser(name, "Erin");
  expect(await user.getShareEmailsEnabled()).toBeNull();
  await user.recordShareInvites([workspaceInvite()]);
  await runInDurableObject(user, async (instance, ctx) => {
    await instance.alarm();
    expect(Array.from(makeUserStorage(ctx.storage).shareEmails.list())).toEqual([]);
  });
  expect(sent.get(name)).toBeUndefined();
});

it("tries a refused email again later, then gives it up for good", async () => {
  const frank = `frank-${crypto.randomUUID()}@example.test`;
  const user = await newUser(frank, "Frank");
  const invite = workspaceInvite();
  binding.refuse = true;
  try {
    await user.recordShareInvites([invite]);
    for (let attempt = 1; attempt <= 5; attempt++) {
      await runInDurableObject(user, async (instance, ctx) => {
        let storage = makeUserStorage(ctx.storage);
        await vi.waitFor(() => expect(Array.from(storage.shareEmails.list(),
            email => email.droppedAt === undefined ? email.attempts : "dropped"))
            .toEqual(attempt < 5 ? [attempt] : ["dropped"]));
        // Due now, rather than after its back-off.
        for (let email of storage.shareEmails.list()) storage.shareEmails.put({...email, retryAt: 0});
        if (attempt < 5) await instance.alarm();
      });
    }
  } finally {
    binding.refuse = false;
  }
  // The Overseer delivers it again: it is not tried again.
  await user.recordShareInvites([invite]);
  await runInDurableObject(user, instance => instance.alarm());
  expect(sent.get(frank)).toBeUndefined();
});

it("gives up at once an email refused in a way trying again cannot change", async () => {
  const gail = `gail-${crypto.randomUUID()}@example.test`;
  const user = await newUser(gail, "Gail");
  binding.refuse = "E_RECIPIENT_SUPPRESSED";
  try {
    await user.recordShareInvites([workspaceInvite()]);
    await vi.waitFor(async () => expect(await runInDurableObject(user, (_instance, ctx) =>
      Array.from(makeUserStorage(ctx.storage).shareEmails.list(), email => email.droppedAt !== undefined)))
        .toEqual([true]));
  } finally {
    binding.refuse = false;
  }
  expect(binding.begun).toBeGreaterThan(0);
  expect(sent.get(gail)).toBeUndefined();
});

it("sends a share with an overlong title under a subject Email Sending takes", async () => {
  const hana = `hana-${crypto.randomUUID()}@example.test`;
  const user = await newUser(hana, "Hana");
  await user.recordShareInvites([{...workspaceInvite(), workspaceTitle: "S".repeat(2000)}]);
  await vi.waitFor(() => expect(sent.get(hana)).toHaveLength(1));
  expect(String(sent.get(hana)![0].subject).length).toBeLessThanOrEqual(998);
});

// A share of Alice's "Sales" workspace, as its Overseer would hand it over, each from a sharer of
// its own, so that no test spends another's sharer allowance.
const workspaceInvite = (): ShareInvite => ({id: crypto.randomUUID(), sharedAt: Date.now(), workspaceId: "w",
  workspaceTitle: "Sales", sharer: {id: `alice-${crypto.randomUUID()}@example.test`, name: "Alice Chen"},
  shared: {kind: "workspace", members: 2, gadgets: 0}});

// A share of one of its gadgets, live.
const gadgetInvite = (gadgetId: number): ShareInvite => ({...workspaceInvite(),
  shared: {kind: "gadget", gadgetId, title: `Gadget ${gadgetId}`, noun: "App", viewOnly: false}});

// How many emails `user`'s DO still has to send.
const waitingOf = (user: DurableObjectStub<UserDurableObject>) => runInDurableObject(user, (_instance, ctx) =>
  Array.from(makeUserStorage(ctx.storage).shareEmails.list())
      .filter(email => email.sentAt === undefined && email.droppedAt === undefined).length);

// Has `user`'s DO keep an email about `invite` to try again: its first send is refused.
const leaveWaiting = async (user: DurableObjectStub<UserDurableObject>, invite: ShareInvite) => {
  binding.refuse = true;
  try {
    await user.recordShareInvites([invite]);
    await vi.waitFor(async () => expect(await waitingOf(user)).toBeGreaterThan(0));
  } finally {
    binding.refuse = false;
  }
};

it("emails no one who turned share emails off, and drops one still waiting", async () => {
  const grace = `grace-${crypto.randomUUID()}@example.test`;
  const user = await newUser(grace, "Grace");
  const waiting = () => waitingOf(user);
  expect(await user.getShareEmailsEnabled()).toBe(true);

  // Refused once, so it waits to be tried again when she turns them off.
  binding.refuse = true;
  try {
    await user.recordShareInvites([workspaceInvite()]);
    await vi.waitFor(async () => expect(await waiting()).toBe(1));
  } finally {
    binding.refuse = false;
  }
  await user.setShareEmailsEnabled(false);
  expect(await waiting()).toBe(0);
  await user.recordShareInvites([workspaceInvite()]);
  await runInDurableObject(user, instance => instance.alarm());
  expect(await waiting()).toBe(0);
  expect(await user.getShareEmailsEnabled()).toBe(false);

  await user.setShareEmailsEnabled(true);
  await user.recordShareInvites([workspaceInvite()]);
  await vi.waitFor(() => expect(sent.get(grace)).toHaveLength(1));
});

it("emails no invite first taken while share emails were off, once they are on", async () => {
  const ruth = `ruth-${crypto.randomUUID()}@example.test`;
  const user = await newUser(ruth, "Ruth");
  // Shared a moment before she turned them on, as it was while they were off.
  const invite = {...workspaceInvite(), sharedAt: Date.now() - 1000};
  await user.setShareEmailsEnabled(false);
  await user.recordShareInvites([invite]);
  await user.setShareEmailsEnabled(true);
  // The Overseer delivers it again, its first delivery's answer lost.
  await user.recordShareInvites([invite]);
  await runInDurableObject(user, instance => instance.alarm());
  expect(sent.get(ruth)).toBeUndefined();
});

it("counts no share given while share emails were off against the day's emails", async () => {
  const tess = `tess-${crypto.randomUUID()}@example.test`;
  const user = await newUser(tess, "Tess");
  await user.setShareEmailsEnabled(false);
  await user.recordShareInvites(Array.from({length: 40}, (_, i) => ({...workspaceInvite(), workspaceId: `w${i}`})));
  await user.setShareEmailsEnabled(true);
  await user.recordShareInvites([{...workspaceInvite(), sharedAt: Date.now() + 1000}]);
  await vi.waitFor(() => expect(sent.get(tess)).toHaveLength(1));
});

it("emails no share given before share emails were last turned off, however late it arrives", async () => {
  const sam = `sam-${crypto.randomUUID()}@example.test`;
  const user = await newUser(sam, "Sam");
  // Shared before then, its delivery still being retried as they were turned off and on.
  const invite = {...workspaceInvite(), sharedAt: Date.now() - 1000};
  await user.setShareEmailsEnabled(false);
  await user.setShareEmailsEnabled(true);
  await user.recordShareInvites([invite]);
  await runInDurableObject(user, instance => instance.alarm());
  expect(sent.get(sam)).toBeUndefined();
});

it("emails a share once when it is taken back and given again while being sent", async () => {
  const quinn = `quinn-${crypto.randomUUID()}@example.test`;
  const user = await newUser(quinn, "Quinn");
  const answer = Promise.withResolvers<void>();
  binding.gate = answer.promise;
  try {
    const begun = binding.begun;
    await user.recordShareInvites([workspaceInvite()]);
    // Resumed by polling: a promise the DO resolved would resume this test in the DO's context.
    await vi.waitFor(() => expect(binding.begun).toBe(begun + 1));
    await user.forgetSharedWorkspace("w");
    await user.recordShareInvites([workspaceInvite()]);
    answer.resolve();
    await vi.waitFor(() => expect(sent.get(quinn)).toHaveLength(1));
  } finally {
    binding.gate = undefined;
  }
  await runInDurableObject(user, instance => instance.alarm());
  expect(sent.get(quinn)).toHaveLength(1);
  expect(await waitingOf(user)).toBe(0);
});

it("says there is nothing to turn off where the deployment sends no share emails", async () => {
  const user = env.TEST_USER.getByName(`heidi-${crypto.randomUUID()}@example.test`);
  expect(await user.getShareEmailsEnabled()).toBeNull();
});

it("emails no one about a gadget taken back before the invite reached them", async () => {
  const {workspace, session} = await setup();
  await withImpl(workspace, impl => impl.storage.gadgets.put({type: "gadget", id: 11, title: "Forecast",
    created: new Date(0), bindingName: "FORECAST", bindings: {}}));
  const ivan = `ivan-${crypto.randomUUID()}@example.test`;
  const release = await holdInvites(workspace, await newUser(ivan, "Ivan"));
  await session.addCollaborator(ivan, {gadgetId: 10});
  await session.addCollaborator(ivan, {gadgetId: 11});
  await withImpl(workspace, impl => impl.deliverUserUpdates());
  await release();
  // He keeps Pipeline, so still has access to the workspace.
  await session.removeCollaborator(ivan, [], 11);
  await withImpl(workspace, impl => impl.deliverUserUpdates());
  await vi.waitFor(() => expect(sent.get(ivan)?.map(email => email.subject))
      .toEqual(["Alice Chen shared Pipeline with you"]));
});

it("drops an email still to be sent when the access it tells of is taken away", async () => {
  const user = await newUser(`judy-${crypto.randomUUID()}@example.test`, "Judy");
  await leaveWaiting(user, workspaceInvite());
  await user.forgetSharedWorkspace("w");
  expect(await waitingOf(user)).toBe(0);
});

it("drops an email still to be sent about a gadget no longer held, keeping one still held", async () => {
  const user = await newUser(`nia-${crypto.randomUUID()}@example.test`, "Nia");
  await leaveWaiting(user, gadgetInvite(10));
  await leaveWaiting(user, gadgetInvite(11));
  await user.updateSharedWorkspaceRole("w", "use", {role: "use", gadgetIds: [10]});
  expect(await waitingOf(user)).toBe(1);
});

it("takes again no invite dropped when share emails were turned off", async () => {
  const otto = `otto-${crypto.randomUUID()}@example.test`;
  const user = await newUser(otto, "Otto");
  const invite = workspaceInvite();
  await leaveWaiting(user, invite);
  await user.setShareEmailsEnabled(false);
  await user.setShareEmailsEnabled(true);
  // The Overseer delivers it again, its first delivery's answer lost.
  await user.recordShareInvites([invite]);
  await runInDurableObject(user, instance => instance.alarm());
  expect(await waitingOf(user)).toBe(0);
  expect(sent.get(otto)).toBeUndefined();
});

it("does not try again an email dropped while it was being sent", async () => {
  const user = await newUser(`kim-${crypto.randomUUID()}@example.test`, "Kim");
  const answer = Promise.withResolvers<void>();
  binding.gate = answer.promise;
  binding.refuse = true;
  try {
    await user.recordShareInvites([workspaceInvite()]);
    // Its send waits on the gate meanwhile.
    await user.setShareEmailsEnabled(false);
    answer.resolve();
    await runInDurableObject(user, instance => instance.alarm());
  } finally {
    binding.gate = undefined;
    binding.refuse = false;
  }
  await user.setShareEmailsEnabled(true);
  expect(await waitingOf(user)).toBe(0);
});

it("emails a share given over and over once", async () => {
  const {workspace, session} = await setup();
  const leo = `leo-${crypto.randomUUID()}@example.test`;
  const user = await newUser(leo, "Leo");
  await session.addCollaborator(leo, {gadgetId: 10});
  await vi.waitFor(() => expect(sent.get(leo)).toHaveLength(1));
  for (let round = 0; round < 3; round++) {
    await session.removeCollaborator(leo, []);
    await session.addCollaborator(leo, {gadgetId: 10});
    await withImpl(workspace, impl => impl.deliverUserUpdates());
  }
  await runInDurableObject(user, instance => instance.alarm());
  expect(sent.get(leo)).toHaveLength(1);
});

it("sends someone at most a day's share emails", async () => {
  const mia = `mia-${crypto.randomUUID()}@example.test`;
  const user = await newUser(mia, "Mia");
  await user.recordShareInvites(Array.from({length: 40}, (_, i) => ({...workspaceInvite(), workspaceId: `w${i}`})));
  await runInDurableObject(user, instance => instance.alarm());
  expect(sent.get(mia)).toHaveLength(32);
});

it("sends no share email past the sharer's daily allowance", async () => {
  const {owner, workspace, session} = await setup();
  await runInDurableObject(owner, (_instance, ctx) =>
    makeUserStorage(ctx.storage).shareEmailAllowance.put(Array.from({length: 100}, () => Date.now())));
  const pat = `pat-${crypto.randomUUID()}@example.test`;
  const user = await newUser(pat, "Pat");
  expect((await session.addCollaborator(pat, {gadgetId: 10}))?.access).toEqual({role: "use", gadgetIds: [10]});
  await withImpl(workspace, impl => impl.deliverUserUpdates());
  await vi.waitFor(async () => expect(await runInDurableObject(user, (_instance, ctx) =>
    Array.from(makeUserStorage(ctx.storage).shareEmails.list()).map(email => email.droppedAt !== undefined)))
      .toEqual([true]));
  expect(sent.get(pat)).toBeUndefined();
});

it("escapes what users name in the email", () => {
  const {subject, html} = renderShareEmail({id: "i", sharedAt: 0, workspaceId: "w", workspaceTitle: "<b>Sales</b>",
    sharer: {id: "alice@example.test", name: "Alice \"<script>\""},
    shared: {kind: "gadget", gadgetId: 3, title: "Line\r\nBreak", noun: "Doc", icon: "fileText", viewOnly: true}},
    "https://os.example.test/");
  expect(subject).toBe("Alice \"<script>\" shared Line Break with you");
  expect(html).not.toContain("<script>");
  expect(html).not.toContain("<b>Sales</b>");
  expect(html).toContain("Can view");
  expect(html).toContain(`href="https://os.example.test/workspace/w?w=3"`);
  expect(html).toContain(`href="https://os.example.test/profile"`);
});
