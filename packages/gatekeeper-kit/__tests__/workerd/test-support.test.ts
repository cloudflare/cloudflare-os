import { expect, it } from "vitest";
import { CredentialCoordinator, scopeAuthority } from "../../src/credentials";
import { failure, outcome, RecordingQueue, seedCredentials, unwrap } from "../../src/testing";
import { fakeKv } from "../fake-kv";

it("seeds credentials that a coordinator serves as a connect flow's", async () => {
  const kv = fakeKv();
  seedCredentials(kv, { accessToken: "token", scopes: ["read"] });

  const coordinator = new CredentialCoordinator<{ accessToken: string; scopes: string[] }>(kv);
  const { creds, identity, generation } = await coordinator.snapshot(async current => current);
  expect(creds).toEqual({ accessToken: "token", scopes: ["read"] });
  // The fences a connected account's reads are adjudicated against.
  expect(identity).toBe(coordinator.identity());
  expect(identity).not.toBe("");
  expect(generation).toBe(coordinator.connectionGeneration());

  // Also initializes a fresh partition for scoped coordinators, and reseeding rotates both.
  const scoped = new CredentialCoordinator<{ accessToken: string; scopes: string[] }>(kv, {
    authority: c => scopeAuthority(c.scopes),
  });
  const scopedBefore = await scoped.snapshot(async current => current);
  expect(scopedBefore.generation).not.toBe(generation);

  // A connect, not a write of the record: seeding again is a new connection.
  seedCredentials(kv, { accessToken: "second", scopes: ["read"] });
  expect(coordinator.connectionGeneration()).not.toBe(generation);
  const scopedAfter = await scoped.snapshot(async current => current);
  expect(scopedAfter.generation).not.toBe(scopedBefore.generation);
});

it("carries a call's result, or its failure's message, as plain data", async () => {
  const done = await outcome(async () => 1);
  const failed = await outcome(async () => { throw new Error("refused"); });
  expect([done, failed]).toEqual([{ ok: 1 }, { error: "refused" }]);
  expect([unwrap(done), failure(failed)]).toEqual([1, "refused"]);
  expect(() => unwrap(failed)).toThrow("refused");
  expect(() => failure(done)).toThrow("Expected a failure, got 1");
});

it("records each observation its queue authorizes, and none it is told to refuse", async () => {
  const queue = new RecordingQueue();
  const read = { title: "Read an item", description: "Read item 1.", subresources: [] };
  await queue.authorizeObservation(read);
  queue.refuseObservations = true;
  expect(failure(await outcome(() => queue.authorizeObservation(read)))).toMatch(/refused this observation/);
  expect(queue.observations).toEqual([read]);
  await queue.submitAction(1, {
    title: "Rename", description: "Rename item.", autoApprovable: true, implementsRevert: false,
  });
  expect(await queue.holdsAction(1)).toBe(true);
  expect(await queue.holdsAction(2)).toBe(false);
});
