// A slash command that submits actions, driven through newChat and sendChatMessage on a real
// OverseerDurableObject. The provider is a fake facet: a gatekeeper class cannot be minted in a
// test.

import {describe, expect, it, vi} from "vitest";
import {env} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";
import type {RpcStub} from "cloudflare:workers";
import type {AiChatAuthorInfo, AiModelConfig} from "@gadgets/workshop-shared/api";
import type {
  ActionDescription, SlashCommandAuthorizer, SlashCommandResult,
} from "@gadgets/workshop-shared/gatekeeper";
import type {OverseerDurableObject} from "../src/overseer";
import type {UserDurableObject} from "../src/user";
import type {GatekeeperRecord} from "../src/storage-schema/overseer-storage";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

type Impl = OverseerDurableObject["impl"];
const USER: AiChatAuthorInfo = {type: "user", id: "owner@example.com", name: "Owner"};
const QUICK: AiModelConfig = {provider: "cloudflare", model: "quick-model", apiToken: ""};
const GATEKEEPER = 1;

const SAVE: ActionDescription = {
  title: "Save a note",
  description: "The test saved a note.",
  descriptionIsComplete: true,
  implementsRevert: false,
  autoApprovable: false,
  actionKind: {tag: "note.save", label: "Save a note"},
};

type Command = (args: string, authorizer: RpcStub<SlashCommandAuthorizer>) =>
    Promise<SlashCommandResult>;

// Runs `test` in a workspace whose one connection offers a slash command that does `command`,
// with each title the workspace asks its quick model for collected in `titled`.
async function withCommand(command: Command,
    test: (impl: Impl, user: DurableObjectStub<UserDurableObject>, titled: string[]) => Promise<void>)
    : Promise<void> {
  await runInDurableObject(env.TEST_OVERSEER.getByName(crypto.randomUUID()), async instance => {
    let impl = instance.impl;
    // The owner-private rule asks who else can open the workspace, which needs its owner known.
    impl.ownerProfileId = USER.id;
    impl.storage.gatekeepers.put({
      id: GATEKEEPER, resourceTitle: "Notes", hasSlashCommands: true,
      class: {} as unknown as GatekeeperRecord["class"],
      creationSpec: {type: "gatekeeper", vendorId: "notes", resourceUrl: "https://example.com/notes",
                     typeUrlPattern: "https://*"},
    });
    let facet = {
      getSlashCommandProvider: () => {
        let provider = {
          invoke: (_id: string, args: string, authorizer: RpcStub<SlashCommandAuthorizer>) =>
              command(args, authorizer),
          [Symbol.dispose]() {},
        };
        return Object.assign(Promise.resolve(provider), {[Symbol.dispose]() {}});
      },
    };
    impl.getGatekeeperFacet = (async () => facet) as unknown as Impl["getGatekeeperFacet"];
    let titled: string[] = [];
    vi.spyOn(impl, "generateThreadTitle").mockImplementation(async (_chatId, message) => {
      titled.push(message);
    });
    await test(impl, env.TEST_USER.getByName(crypto.randomUUID()), titled);
  });
}

const request = (args: string) => ({id: {gatekeeperId: GATEKEEPER, commandId: "save"}, args});

// The chat's rows after its first, as their types and the action each "action" row names.
const rows = (impl: Impl, chatId: number) =>
    [...impl.storage.chats.list()].filter(row => row.chatId === chatId).map(row =>
        row.type === "action" ? {type: row.type, action: impl.storage.actions.get(row.actionId)}
                              : {type: row.type});

describe("a slash command that submits actions", () => {
  it("shows them in an existing chat after the command, in the order it submitted them",
      () => withCommand(async (_args, authorizer) => {
        await authorizer.submitAction(7, SAVE);
        await authorizer.submitAction(8, {...SAVE, title: "Save another"});
        return {};
      }, async (impl, user) => {
    let chatId = await impl.newChat(user, {profile: USER}, "Hello.");
    await impl.sendChatMessage(user, {profile: USER}, chatId, request("the blue one"));

    expect(rows(impl, chatId)).toMatchObject([
      {type: "message"},
      {type: "slashCommand"},
      {type: "action", action: {type: "action", action: 7, state: "pending",
                                caller: {from: "user", chatId}}},
      {type: "action", action: {type: "action", action: 8, description: {title: "Save another"}}},
    ]);
  }));

  it("shows them in the chat the command starts, and the action names that chat",
      () => withCommand(async (_args, authorizer) => {
        await authorizer.submitAction(7, SAVE);
        return {};
      }, async (impl, user) => {
    let chatId = await impl.newChat(user, {profile: USER}, request("the blue one"));

    expect(rows(impl, chatId)).toMatchObject([
      {type: "slashCommand"},
      {type: "action", action: {action: 7, caller: {from: "user", chatId}}},
    ]);
  }));

  it("writes the generated message after the actions", () => withCommand(async (args, authorizer) => {
        await authorizer.submitAction(7, SAVE);
        return {message: `Saved: ${args}`};
      }, async (impl, user) => {
    let chatId = await impl.newChat(user, {profile: USER}, request("the blue one"));

    expect(rows(impl, chatId)).toMatchObject(
        [{type: "slashCommand"}, {type: "action"}, {type: "message"}]);
  }));

  it("never titles a chat from a command that submitted an ownerPrivate action",
      () => withCommand(async (args, authorizer) => {
        await authorizer.submitAction(7, {...SAVE, ownerPrivate: args.startsWith("private")});
        return {};
      }, async (impl, user, titled) => {
    let secret = await impl.newChat(
        user, {profile: USER, quickModel: QUICK}, request("private: my dog is Rex"));
    expect(titled).toEqual([]);
    expect(impl.storage.chatMeta.get(secret)?.title).not.toContain("Rex");

    // The same command titles its chat when what it submitted is not private.
    await impl.newChat(user, {profile: USER, quickModel: QUICK}, request("buy milk"));
    expect(titled).toEqual(["buy milk"]);
  }));
});
