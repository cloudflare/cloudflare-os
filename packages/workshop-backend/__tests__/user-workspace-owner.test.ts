// What a user's account lists of a workspace whose ownership changed hands
// (UserDurableObject.setWorkspaceOwner()): owned by its new owner, shared for everyone else.

import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import type { AiChatAuthorInfo } from "@gadgets/workshop-shared/api";
import { UserDurableObject } from "../src/user.js";
import { makeUserStorage } from "../src/storage-schema/user-storage.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

const WORKSPACE = "workspace-1";
const NEW_OWNER: AiChatAuthorInfo = {type: "user", id: "new-owner", name: "New Owner"};
const OLD_OWNER: AiChatAuthorInfo = {type: "user", id: "old-owner", name: "Old Owner"};

const newUser = async () => {
  const id = crypto.randomUUID();
  const user = env.TEST_USER.getByName(id);
  await runInDurableObject(user, (_instance, ctx) =>
    makeUserStorage(ctx.storage).profile.put({type: "user", id, name: "User"}));
  return user;
};

const listing = (user: DurableObjectStub<UserDurableObject>) =>
  runInDurableObject(user, (_instance, ctx) => makeUserStorage(ctx.storage).gadgets.get(WORKSPACE));

it("lists a workspace the user took over as their own, and makes a listing where they had none",
    async () => {
  const collaborator = await newUser();
  await collaborator.recordSharedWorkspaceOpen(WORKSPACE, "Launch tracker", OLD_OWNER, "build", null);
  await collaborator.setWorkspaceOwner(WORKSPACE, null);
  const owned = await listing(collaborator);
  expect(owned).toMatchObject({id: WORKSPACE, title: "Launch tracker"});
  expect(owned).not.toHaveProperty("owner");
  expect(owned).not.toHaveProperty("role");

  const stranger = await newUser();
  await stranger.setWorkspaceOwner(WORKSPACE, null);
  expect(await listing(stranger)).toMatchObject({id: WORKSPACE, lastActive: expect.any(Date)});
  expect(await listing(stranger)).not.toHaveProperty("owner");
});

it("lists a workspace the user owned as shared with them, even one nobody had used", async () => {
  const user = await newUser();
  await user.newWorkspace(WORKSPACE, "Standup notes");
  expect((await listing(user))?.lastActive).toBeUndefined();

  await user.setWorkspaceOwner(WORKSPACE, NEW_OWNER, true);
  expect(await listing(user)).toMatchObject(
      {title: "Standup notes", owner: NEW_OWNER, role: "build", lastActive: expect.any(Date)});
  // Safe to repeat.
  await user.setWorkspaceOwner(WORKSPACE, NEW_OWNER, true);
  expect(await listing(user)).toMatchObject({owner: NEW_OWNER, role: "build"});
});

it("gives a former owner a shared listing even when their account never took the workspace as theirs",
    async () => {
  // They took it over and handed it on before either change reached their account.
  const stranger = await newUser();
  await stranger.setWorkspaceOwner(WORKSPACE, NEW_OWNER, true);
  expect(await listing(stranger)).toMatchObject({id: WORKSPACE, owner: NEW_OWNER, role: "build"});

  // And one who listed it as shared to use, before they owned it, lists it as one who builds.
  const viewer = await newUser();
  await viewer.recordSharedWorkspaceOpen(WORKSPACE, "Launch tracker", OLD_OWNER, "use", null);
  await viewer.setWorkspaceOwner(WORKSPACE, NEW_OWNER, true);
  expect(await listing(viewer)).toMatchObject({owner: NEW_OWNER, role: "build"});
});

it("names the new owner on a shared listing, keeping its role, and gives none to a user without one",
    async () => {
  const viewer = await newUser();
  await viewer.recordSharedWorkspaceOpen(WORKSPACE, "Launch tracker", OLD_OWNER, "use", null);
  await viewer.setWorkspaceOwner(WORKSPACE, NEW_OWNER);
  expect(await listing(viewer)).toMatchObject({owner: NEW_OWNER, role: "use"});

  const stranger = await newUser();
  await stranger.setWorkspaceOwner(WORKSPACE, NEW_OWNER);
  expect(await listing(stranger)).toBeUndefined();
});
