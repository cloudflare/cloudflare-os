// Per-account library: the collections this account created, those shared with it, and (from the
// domain registry/KV) every public one. Index entries are discovery only; each listing asks the
// collection itself whether the account still holds a role on it. It also says whether the
// account's Memory is on, and holds the one reference to the collection Memory lives in.

import { DurableObject } from "cloudflare:workers";
import { createTypedStorage, collection, singleton } from "@gadgets/typed-storage";
import { EnabledCollectionInfo, VENDOR_ID } from "./context-types.js";
import { listPublicCollectionsFromKv } from "./collection-kv.js";
import { MAX_COLLECTION_FANOUT, mapWithConcurrency } from "./concurrency.js";
import { domainName } from "./domain.js";
import type { MemoryState } from "./memory.js";
import { obsContext } from "./observability.js";

const logger = obsContext.createLogger({
  component: "gatekeeper.context", vendorId: VENDOR_ID,
});

// Records written before sharing also carry a title, description, icon and lastUpdated, which
// nothing reads: listings take metadata live from the collection.
type OwnedRecord = {
  id: string;
};

type SharedRecord = {
  id: string;
  addedAt: Date;
};

// A Memory collection and what its own methods ask for: the account that owns it and the
// generation it was created under.
type MemoryCollectionRecord = {
  id: string;
  domain: string;
  accountId: string;
  generation: string;
};

// How long after a failed attempt to delete a Memory collection the next one runs.
const MEMORY_DELETE_RETRY_MS = 5 * 60_000;

function makeUserLibraryStorage(storage: DurableObjectStorage) {
  return createTypedStorage(storage, {
    collections: {
      ownedCollections: collection<OwnedRecord>()({ primaryKey: "id" }),
      sharedCollections: collection<SharedRecord>()({ primaryKey: "id" }),
      // Memory collections this library has dropped and must still delete. Its alarm works
      // through them, so the deletion outlives the call that began it.
      memoryDeletions: collection<MemoryCollectionRecord>()({ primaryKey: "id" }),
    },
    singletons: {
      // Set once the account starts disconnecting, and kept after its index is wiped, so a share
      // racing the disconnect can't index a collection the disconnect will never visit.
      disconnected: false,
      // False only while the owner has Memory turned off.
      memoryOn: true,
      // See MemoryState.generation. Minted on first use.
      memoryGeneration: "",
      // The collection Memory lives in, which neither index lists: nothing but this reference
      // leads to it. Null until the first save, and again once Memory is turned off.
      memoryCollection: singleton<MemoryCollectionRecord | null>(null),
    },
  });
}

export class UserLibraryDurableObject extends DurableObject<Cloudflare.Env> {
  private storage: ReturnType<typeof makeUserLibraryStorage>;

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.storage = makeUserLibraryStorage(ctx.storage);
  }

  #assertConnected(): void {
    if (this.storage.disconnected.get()) {
      throw new Error("This person's Skills account was disconnected.");
    }
  }

  // --- Collections this account created ---

  createOwnedCollection(id: string): void {
    this.#assertConnected();
    this.storage.ownedCollections.put({ id });
  }

  removeOwnedCollection(id: string): void {
    this.storage.ownedCollections.delete(id);
  }

  // --- Collections shared with this account ---

  /** Idempotent, so a share that failed after this write can simply be repeated. */
  addSharedCollection(id: string): void {
    this.#assertConnected();
    if (!this.storage.sharedCollections.get(id)) {
      this.storage.sharedCollections.put({ id, addedAt: new Date() });
    }
  }

  /** Drop every index entry for a collection this account no longer holds a role on. */
  forgetCollection(id: string): void {
    this.storage.sharedCollections.delete(id);
    this.storage.ownedCollections.delete(id);
  }

  // --- Disconnection ---

  /**
   * Refuse every later share, then return every collection ID in either index: the private
   * collections this account may hold a role on. In one step, so a share either lands in the
   * returned list or is refused. The same step ends Memory, whose collection this library then
   * deletes itself: the Workshop drops the account even when the rest of its revocation fails.
   */
  async beginDisconnect(): Promise<string[]> {
    this.storage.transaction(() => {
      this.storage.disconnected.put(true);
      this.#endMemory();
    });
    let ids = this.#indexedCollectionIds();
    await this.#deleteEndedMemory();
    return ids;
  }

  /**
   * Wipe this library once the account has been removed from its collections. A Memory
   * collection still to be deleted stays on the list, with its alarm.
   */
  async finishDisconnect(): Promise<void> {
    let deletions = [...this.storage.memoryDeletions.list()];
    if (deletions.length === 0) {
      await this.ctx.storage.deleteAll();
      this.storage.disconnected.put(true);
      return;
    }
    // Clear indexes in place instead of deleteAll(), which would drop memoryDeletions and its alarm.
    this.storage.transaction(() => {
      for (let record of this.storage.ownedCollections.list()) {
        this.storage.ownedCollections.delete(record.id);
      }
      for (let record of this.storage.sharedCollections.list()) {
        this.storage.sharedCollections.delete(record.id);
      }
      this.storage.memoryCollection.put(null);
      this.storage.memoryOn.put(false);
      this.storage.memoryGeneration.put("");
      this.storage.disconnected.put(true);
    });
    if (await this.ctx.storage.getAlarm() === null) {
      await this.ctx.storage.setAlarm(Date.now() + MEMORY_DELETE_RETRY_MS);
    }
  }

  #indexedCollectionIds(): string[] {
    let ids = new Set<string>();
    for (let record of this.storage.ownedCollections.list()) ids.add(record.id);
    for (let record of this.storage.sharedCollections.list()) ids.add(record.id);
    return [...ids];
  }

  // --- Memory ---

  memoryState(): MemoryState {
    let generation = this.storage.memoryGeneration.get();
    if (!generation) {
      generation = crypto.randomUUID();
      this.storage.memoryGeneration.put(generation);
    }
    let on = this.storage.memoryOn.get() && !this.storage.disconnected.get();
    return {
      on,
      generation,
      collectionId: on ? this.storage.memoryCollection.get()?.id ?? null : null,
    };
  }

  /**
   * Create Memory's collection if Memory is on and has none, and return the state after. With
   * `generation`, only if that is still the current one.
   *
   * The collection is initialized first and its reference published second, in one step that
   * checks again that Memory is on, in the same generation and still without a collection. A
   * creation that turning Memory off, a disconnect or another creation overtook is deleted.
   */
  async ensureMemoryCollection(
      domain: string, accountId: string, generation: string | null): Promise<MemoryState> {
    let state = this.memoryState();
    if (!state.on || state.collectionId
        || (generation !== null && generation !== state.generation)) {
      return state;
    }
    let created: MemoryCollectionRecord = {
      id: crypto.randomUUID(), domain, accountId, generation: state.generation,
    };
    try {
      await this.#memoryCollection(created)
          .initializeMemory(created.id, domain, accountId, created.generation);
    } catch (err) {
      // It may exist all the same. Deleting one that does not is a no-op.
      this.storage.memoryDeletions.put(created);
      await this.#deleteEndedMemory();
      throw err;
    }
    let now = this.memoryState();
    if (now.on && now.generation === created.generation && !now.collectionId) {
      this.storage.memoryCollection.put(created);
      return { ...now, collectionId: created.id };
    }
    this.storage.memoryDeletions.put(created);
    await this.#deleteEndedMemory();
    return now;
  }

  /**
   * Turn Memory off, which deletes the list and fails every save queued before, or on again,
   * after which the next save starts a new list.
   */
  async setMemoryOn(on: boolean): Promise<void> {
    this.#assertConnected();
    if (on === this.storage.memoryOn.get()) return;
    if (on) {
      this.storage.memoryOn.put(true);
      return;
    }
    this.storage.transaction(() => {
      this.storage.memoryOn.put(false);
      this.#endMemory();
    });
    await this.#deleteEndedMemory();
  }

  // Drops the reference to Memory's collection, queues the collection for deletion and starts a
  // new generation, so nothing reads the old list or writes to it again.
  #endMemory(): void {
    let collection = this.storage.memoryCollection.get();
    if (collection) {
      this.storage.memoryDeletions.put(collection);
      this.storage.memoryCollection.put(null);
    }
    this.storage.memoryGeneration.put(crypto.randomUUID());
  }

  #memoryCollection({ domain, id }: MemoryCollectionRecord) {
    let collections = this.ctx.exports.ContextCollectionDurableObject;
    return collections.get(collections.idFromName(domainName(domain, id)));
  }

  // Deletes the queued Memory collections. Never throws: one that fails stays queued for the alarm.
  async #deleteEndedMemory(): Promise<void> {
    let queued = [...this.storage.memoryDeletions.list()];
    if (queued.length === 0) return;
    // Armed before the first attempt, so a restart during one retries it too.
    await this.ctx.storage.setAlarm(Date.now() + MEMORY_DELETE_RETRY_MS);
    for (let collection of queued) {
      try {
        await this.#memoryCollection(collection)
            .deleteMemory(collection.accountId, collection.generation);
        this.storage.memoryDeletions.delete(collection.id);
      } catch (err) {
        logger.warn("failed to delete a Memory collection; retrying from the alarm", {
          event: "memory.collection.delete.failed", collectionId: collection.id, error: err,
        });
      }
    }
    if ([...this.storage.memoryDeletions.list()].length === 0) {
      await this.ctx.storage.deleteAlarm();
    }
  }

  /** Retries the deletion of Memory collections until none is left. */
  async alarm(): Promise<void> {
    await this.#deleteEndedMemory();
  }

  // --- The library as agents and the management UI see it ---

  /** The account's library: its private collections, checked live, then every public one. */
  async listLibrary(domain: string, accountId: string): Promise<EnabledCollectionInfo[]> {
    let [privateCollections, publicCollections] = await Promise.all([
      this.listPrivateLibrary(domain, accountId),
      listPublicCollectionsFromKv(this.env, domain),
    ]);
    let seen = new Set(privateCollections.map(entry => entry.id));
    let result = [...privateCollections];
    for (let entry of publicCollections) {
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      result.push({
        id: entry.id,
        title: entry.title,
        description: entry.description,
        icon: entry.icon,
        source: "public",
        lastUpdated: entry.lastUpdated,
      });
    }
    return result;
  }

  /**
   * The private collections the account holds a role on, checked live against each collection.
   * Entries it no longer holds a role on are left out, and those whose collection is gone are
   * forgotten. A collection that can't be reached is left out of this listing only.
   */
  async listPrivateLibrary(domain: string, accountId: string): Promise<EnabledCollectionInfo[]> {
    let entries = await mapWithConcurrency(this.#indexedCollectionIds(), MAX_COLLECTION_FANOUT,
      id => this.#privateEntry(domain, accountId, id));
    return entries.filter(entry => entry !== null);
  }

  /** Whether one private collection is in the account's library, checked as listings check it. */
  async hasPrivateLibraryCollection(domain: string, accountId: string, id: string): Promise<boolean> {
    if (!this.storage.sharedCollections.get(id) && !this.storage.ownedCollections.get(id)) {
      return false;
    }
    return !!await this.#privateEntry(domain, accountId, id);
  }

  async #privateEntry(
      domain: string, accountId: string, id: string): Promise<EnabledCollectionInfo | null> {
    let collections = this.ctx.exports.ContextCollectionDurableObject;
    let entry;
    try {
      entry = await collections.get(collections.idFromName(domainName(domain, id)))
          .getLibraryEntry(accountId);
    } catch (err) {
      logger.warn("failed to check a library collection", {
        event: "library.collection.check.failed", collectionId: id, error: err,
      });
      return null;
    }
    let { access, metadata } = entry;
    // Collection IDs are never reused, so one that is gone stays gone.
    if (!access.exists) this.forgetCollection(id);
    if (!metadata) return null;
    return {
      id,
      title: metadata.title,
      description: metadata.description,
      icon: metadata.icon,
      source: "private",
      lastUpdated: metadata.lastUpdated,
      membership: { role: access.role!, shared: access.shared },
    };
  }
}
