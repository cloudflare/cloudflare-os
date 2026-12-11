import { describe, it, expect } from "vitest";
import { makeOverseerStorage, type GadgetRecord } from "../src/storage-schema/overseer-storage.js";
import {
  migrateToGadgetUrlIds, type OverseerMigrationHost,
} from "../src/storage-schema/overseer-migrations.js";
import { createWorkshopLogger } from "../src/observability.js";
import { makeMockStorage } from "./mock-storage.js";

describe("migrateToGadgetUrlIds", () => {
  it("gives each gadget its own link id, which then finds it", () => {
    let raw = makeMockStorage();
    let storage = makeOverseerStorage(raw);
    storage.version.put(12);
    // As stored before version 13: no urlId, and so no entry in the index.
    for (let id of [1, 2]) {
      storage.gadgets.put({
        type: "gadget", id, title: `Gadget ${id}`, created: new Date(), bindingName: `G${id}`,
        bindings: {},
      } as Omit<GadgetRecord, "urlId"> as GadgetRecord);
    }
    storage.gadgets.put({
      type: "worktree", id: 3, title: "Notes", created: new Date(), chatId: 1, baseCommit: "b",
      headCommit: "b", pinBase: "b",
    });
    // Only storage, transactions and logging are used by this synchronous migration.
    let host = {
      storage, ctx: {storage: raw}, logger: createWorkshopLogger("test.gadget-url-ids"),
    } as OverseerMigrationHost;

    migrateToGadgetUrlIds(host);

    expect(storage.version.get()).toBe(13);
    let urlIds = [1, 2].map(id => (storage.gadgets.get(id) as GadgetRecord).urlId);
    for (let urlId of urlIds) expect(urlId).toMatch(/^[0-9a-f]{32}$/);
    expect(new Set(urlIds).size).toBe(2);
    expect(urlIds.map(urlId => storage.gadgets.byUrlId.get(urlId)?.id)).toEqual([1, 2]);
    expect(storage.gadgets.get(3)).not.toHaveProperty("urlId");

    // A later write keeps the index consistent: a rename neither throws nor loses the link.
    storage.gadgets.put({...storage.gadgets.get(1) as GadgetRecord, title: "Renamed"});
    expect(storage.gadgets.byUrlId.get(urlIds[0]!)?.title).toBe("Renamed");
  });
});
