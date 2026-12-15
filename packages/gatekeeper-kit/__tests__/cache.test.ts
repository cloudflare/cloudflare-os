import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CacheAuthorityChangedError,
  KvTtlCache,
  type AuthoritySource,
  type CacheKv,
  type FencedCache,
} from "../src/cache";
import {
  CredentialCoordinator,
  CredentialsExpiredError,
  CredentialSource,
  scopeAuthority,
} from "../src/credentials";
import { fakeKv } from "./fake-kv";

function makeKv(): CacheKv {
  return fakeKv();
}

/** Trusts an allowed answer ten times longer than a denial. */
function accessTtl(allowed: boolean): number {
  return allowed ? 10_000 : 1000;
}

function connectedSource() {
  const account = { identity: "id-a", generation: "gen-a", connected: true };
  const getCredentials = vi.fn(async () => {
    if (!account.connected) throw new Error("account not connected");
    return {
      creds: { token: "live" },
      identity: account.identity,
      generation: account.generation,
    };
  });
  const source = new CredentialSource<{ token: string }>({
    account: () => ({ getCredentials, reportCredentialsRejected: async () => "expired" as const }),
    isAuthError: error => error instanceof Error && error.message === "401",
    expiredMessage: "Reconnect.",
  });
  return { source, account, getCredentials };
}

afterEach(() => void vi.useRealTimers());

describe("KvTtlCache", () => {
  it("loads once, then serves the entry until its TTL elapses", async () => {
    vi.useFakeTimers();
    const cache = new KvTtlCache(makeKv(), () => "authority", { legacyUnnamed: true });
    const load = vi.fn(async () => ({ name: "acme" }));

    expect(await cache.cached("project", 1000, load)).toEqual({ name: "acme" });
    vi.advanceTimersByTime(999);
    expect(await cache.cached("project", 1000, load)).toEqual({ name: "acme" });
    expect(load).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(1);
    expect(await cache.cached("project", 1000, load)).toEqual({ name: "acme" });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("dates the entry from the load, not from the fence read that follows it", async () => {
    // `cacheAuthority()` is a live account read that can itself refresh credentials. Stamping the
    // entry when that returns would hand the caller the whole TTL again on top of the wait.
    vi.useFakeTimers();
    const fence = Promise.withResolvers<void>();
    let reads = 0;
    const cache = new KvTtlCache(makeKv(), async () => {
      // The entry read runs first; only the one after `load()` is parked.
      if (++reads === 2) await fence.promise;
      return "authority";
    }, { legacyUnnamed: true });

    const loading = cache.cached("project", 60_000, async () => "loaded");
    // The load has resolved and the fence read is parked; the clock runs while it waits.
    await vi.advanceTimersByTimeAsync(30_000);
    fence.resolve();
    expect(await loading).toBe("loaded");

    // 30s of the 60s window went to the fence read, so the entry expires 30s from now, not 60s.
    await vi.advanceTimersByTimeAsync(31_000);
    const reload = vi.fn(async () => "reloaded");
    expect(await cache.cached("project", 60_000, reload)).toBe("reloaded");
  });

  it("dates a batch from when its load started, however long the loader takes", async () => {
    // A loader that splits its keys into sequential requests learns its first answer long before
    // it returns. Dating the entries from the return would serve that answer past its TTL.
    vi.useFakeTimers();
    const cache = new KvTtlCache(makeKv(), () => "authority", { name: "access" });
    const answered = Promise.withResolvers<string[]>();
    const loading = cache.cachedMany(["a", "b"], 15_000, () => answered.promise);
    await vi.advanceTimersByTimeAsync(10_000);
    answered.resolve(["a", "b"]);
    expect(await loading).toEqual(["a", "b"]);

    const reload = vi.fn(async (keys: string[]) => keys.map(key => `${key} again`));
    await vi.advanceTimersByTimeAsync(4999);
    expect(await cache.cachedMany(["a", "b"], 15_000, reload)).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(await cache.cachedMany(["a", "b"], 15_000, reload)).toEqual(["a again", "b again"]);
  });

  it("leaves no load claimed when a later key's TTL is refused", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { name: "access" });
    await cache.cached("existing", 60_000, async () => false);

    // The cached `false` is refused a TTL, after "missing" was found absent.
    await expect(cache.cachedMany<boolean>(["missing", "existing"], allowed => allowed ? 60_000 : 0,
      async keys => keys.map(() => true))).rejects.toThrow("ttlMs must be a positive");
    // A claim stranded by that throw would leave this joining a load that never settles.
    expect(await cache.cached("missing", 60_000, async () => true)).toBe(true);
  });

  it("coalesces one key across instances over the same storage", async () => {
    // A facet that builds its cache per call has two instances over one namespace. Coalescing per
    // instance would let both load, and the slower one overwrite the newer entry afterwards.
    const kv = makeKv();
    const cache = () => new KvTtlCache(kv, () => "authority", { name: "projects" });
    const load = vi.fn(async () => "loaded");

    const both = await Promise.all([
      cache().cached("project", 60_000, load),
      cache().cached("project", 60_000, load),
    ]);

    expect(both).toEqual(["loaded", "loaded"]);
    expect(load).toHaveBeenCalledOnce();
  });

  it("keeps two named caches over one storage from sharing a load", async () => {
    const kv = makeKv();
    const projects = new KvTtlCache(kv, () => "authority", { name: "projects" });
    const issues = new KvTtlCache(kv, () => "authority", { name: "issues" });

    // Concurrent, so a load key missing the cache's own prefix would collapse them into one.
    expect(await Promise.all([
      projects.cached("a", 60_000, async () => "from projects"),
      issues.cached("a", 60_000, async () => "from issues"),
    ])).toEqual(["from projects", "from issues"]);
  });

  it("reloads every entry after invalidating all", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { legacyUnnamed: true });
    await cache.cached("a", 60_000, async () => 1);
    await cache.cached("b", 60_000, async () => 2);

    cache.invalidateAll();
    expect(await cache.cached("a", 60_000, async () => 3)).toBe(3);
    expect(await cache.cached("b", 60_000, async () => 4)).toBe(4);

    // Reloaded against the new generation, so the entry is live again.
    expect(await cache.cached("a", 60_000, async () => 5)).toBe(3);
  });

  it("does not store a value invalidated during a load", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { legacyUnnamed: true });
    const { promise, resolve } = Promise.withResolvers<number>();
    const load = vi.fn(() => promise);

    const loading = cache.cached("schema", 60_000, load);
    // Inside the load, not before it: the authority read precedes it, so an invalidation landing
    // earlier is one this load already reflects.
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    cache.invalidateAll();
    resolve(1);

    // This caller asked before invalidation, so it still receives what it waited for.
    expect(await loading).toBe(1);
    // The entry was not kept: it describes the state the invalidation declared stale.
    expect(await cache.cached("schema", 60_000, async () => 2)).toBe(2);
  });

  it("bypasses reads and writes while the authority is unknown", async () => {
    // Pre-first-credential-fetch: serving or storing here could cross principals.
    const kv = makeKv();
    let authority: string | undefined = "a";
    const cache = new KvTtlCache(kv, () => authority, { legacyUnnamed: true });
    await cache.cached("project", 60_000, async () => "from a");

    authority = undefined;
    // A stored entry is not served, and every caller loads for itself.
    expect(await cache.cached("project", 60_000, async () => "unpartitioned 1"))
      .toBe("unpartitioned 1");
    expect(await cache.cached("project", 60_000, async () => "unpartitioned 2"))
      .toBe("unpartitioned 2");

    // Nothing was stored either: back under a known authority, its own entry still stands.
    authority = "a";
    expect(await cache.cached("project", 60_000, async () => "fresh a")).toBe("from a");
  });

  it("does not store a load whose authority became unknown mid-flight", async () => {
    const kv = makeKv();
    let authority: string | undefined = "a";
    const cache = new KvTtlCache(kv, () => authority, { legacyUnnamed: true });
    const { promise, resolve } = Promise.withResolvers<string>();

    const loading = cache.cached("project", 60_000, () => promise);
    authority = undefined;
    resolve("mid-expiry");
    expect(await loading).toBe("mid-expiry");

    authority = "a";
    expect(await cache.cached("project", 60_000, async () => "fresh a")).toBe("fresh a");
  });

  it("does not serve an entry written under another authority", async () => {
    const kv = makeKv();
    const authorityA = new KvTtlCache(kv, () => "a", { legacyUnnamed: true });
    const authorityB = new KvTtlCache(kv, () => "b", { legacyUnnamed: true });
    await authorityA.cached("project", 60_000, async () => "from a");
    const load = vi.fn(async () => "from b");

    expect(await authorityB.cached("project", 60_000, load)).toBe("from b");
    expect(load).toHaveBeenCalledOnce();
  });

  it("keeps named caches over one storage from colliding or invalidating each other", async () => {
    // Two logical families with a natural key in common: unnamed, each would serve the other's
    // value on a hit, and either one's invalidateAll would clear both.
    const kv = makeKv();
    const issues = new KvTtlCache(kv, () => "authority", { name: "issues" });
    const pages = new KvTtlCache(kv, () => "authority", { name: "pages" });

    expect(await issues.cached("home", 60_000, async () => "issue")).toBe("issue");
    expect(await pages.cached("home", 60_000, async () => "page")).toBe("page");

    issues.invalidateAll();
    expect(await issues.cached("home", 60_000, async () => "issue again")).toBe("issue again");
    expect(await pages.cached("home", 60_000, async () => "page again")).toBe("page");
  });

  it("keeps a named cache clear of the unnamed layout ports already have in storage", async () => {
    const kv = makeKv();
    const ported = new KvTtlCache(kv, () => "authority", { legacyUnnamed: true });
    // "entry" is the name that would collide without the sigil: `cache:entry:generation` is the
    // unnamed cache's own entry for the key "generation", and `cache:entry:entry:home` is its
    // entry for "entry:home".
    const named = new KvTtlCache(kv, () => "authority", { name: "entry" });

    expect(await ported.cached("home", 60_000, async () => "legacy")).toBe("legacy");
    expect(await ported.cached("generation", 60_000, async () => "counter-shaped")).toBe(
      "counter-shaped");
    expect(await named.cached("home", 60_000, async () => "named")).toBe("named");
    named.invalidateAll();

    // Both survive the other's writes, and the unnamed layout is byte-for-byte what ports have.
    expect(await ported.cached("home", 60_000, async () => "legacy again")).toBe("legacy");
    expect(await ported.cached("generation", 60_000, async () => "again")).toBe("counter-shaped");
    expect(kv.get("cache:entry:home")).toBeDefined();
    expect(kv.get("cache:@entry:entry:home")).toBeDefined();
  });

  it("refuses a name that would not survive the key it is spliced into", () => {
    for (const name of ["", "has:colon", "spaced name"]) {
      expect(() => new KvTtlCache(makeKv(), () => "authority", { name })).toThrow(/Cache name/);
    }
  });

  it("follows a reconnect under one live instance, in both directions", async () => {
    // The two-instance case above passes with an authority captured at construction; an in-place
    // reconnect, which replaces the grant while this cache stays alive, does not.
    const kv = makeKv();
    let authority = "a";
    const cache = new KvTtlCache(kv, () => authority, { legacyUnnamed: true });
    await cache.cached("project", 60_000, async () => "from a");

    authority = "b";
    expect(await cache.cached("project", 60_000, async () => "from b")).toBe("from b");

    // And B's value was not stamped as A's: going back to A must not serve it.
    authority = "a";
    expect(await cache.cached("project", 60_000, async () => "from a again")).toBe("from a again");
  });

  it("discards a value whose authority was replaced during the load", async () => {
    const kv = makeKv();
    let authority = "a";
    const cache = new KvTtlCache(kv, () => authority, { legacyUnnamed: true });
    const { promise, resolve } = Promise.withResolvers<string>();

    const loading = cache.cached("project", 60_000, () => promise);
    authority = "b";
    resolve("mid-reconnect");
    // Handed to the caller that asked before the change, as a generation bump is...
    expect(await loading).toBe("mid-reconnect");

    // ...and not stored under the authority the load began with. Asserted before any read under
    // "b", which would overwrite the entry and hide a mis-stamp.
    authority = "a";
    expect(await cache.cached("project", 60_000, async () => "fresh a")).toBe("fresh a");
  });

  it("does not share an in-flight load across a reconnect", async () => {
    const kv = makeKv();
    let authority = "a";
    const cache = new KvTtlCache(kv, () => authority, { legacyUnnamed: true });
    const { promise, resolve } = Promise.withResolvers<string>();

    const underA = cache.cached("project", 60_000, () => promise);
    authority = "b";
    // Coalescing must not hand B a value fetched with A's credentials.
    const underB = cache.cached("project", 60_000, async () => "from b");
    resolve("from a");

    expect(await underA).toBe("from a");
    expect(await underB).toBe("from b");
  });

  it("coalesces concurrent loads for one key", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { legacyUnnamed: true });
    const { promise, resolve } = Promise.withResolvers<number>();
    const load = vi.fn(() => promise);

    const first = cache.cached("project", 60_000, load);
    const second = cache.cached("project", 60_000, load);
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    resolve(1);

    await expect(Promise.all([first, second])).resolves.toEqual([1, 1]);
  });

  it("loads only the missing keys of a batch, together, and answers in the order asked", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { name: "access" });
    await cache.cached("a", 60_000, async () => "cached a");
    const load = vi.fn(async (keys: string[]) => keys.map(key => `loaded ${key}`));

    expect(await cache.cachedMany(["b", "a", "c", "b"], 60_000, load))
      .toEqual(["loaded b", "cached a", "loaded c", "loaded b"]);
    expect(load).toHaveBeenCalledExactlyOnceWith(["b", "c"]);

    // Each key was stored on its own, so a differently shaped batch reuses them.
    expect(await cache.cachedMany(["c", "b"], 60_000, load)).toEqual(["loaded c", "loaded b"]);
    expect(load).toHaveBeenCalledOnce();
  });

  it("cuts batches from the missing keys alone, loading one batch at a time", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { name: "access" });
    await cache.cachedMany(["a", "c"], 60_000, async keys => keys.map(key => `cached ${key}`));
    let loading = 0;
    const load = vi.fn(async (keys: string[]) => {
      expect(++loading).toBe(1);
      await Promise.resolve();
      loading--;
      return keys.map(key => `loaded ${key}`);
    });

    expect(await cache.cachedMany(["a", "b", "c", "d", "e"], 60_000, load, { batchSize: 2 }))
      .toEqual(["cached a", "loaded b", "cached c", "loaded d", "loaded e"]);
    expect(load.mock.calls).toEqual([[["b", "d"]], [["e"]]]);
  });

  it("keeps the batches before one that failed, and loads none after it", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { name: "access" });
    const failing = vi.fn(async ([key]: string[]) => {
      if (key === "b") throw new Error("b failed");
      return [key];
    });

    await expect(cache.cachedMany(["a", "b", "c"], 60_000, failing, { batchSize: 1 }))
      .rejects.toThrow("b failed");
    expect(failing.mock.calls).toEqual([[["a"]], [["b"]]]);

    const retry = vi.fn(async (keys: string[]) => keys);
    expect(await cache.cachedMany(["a", "b", "c"], 60_000, retry, { batchSize: 1 }))
      .toEqual(["a", "b", "c"]);
    expect(retry.mock.calls).toEqual([[["b"]], [["c"]]]);
  });

  it("batches the keys it loads without a known authority", async () => {
    const cache = new KvTtlCache(makeKv(), () => undefined, { name: "access" });
    const load = vi.fn(async (keys: string[]) => keys);

    expect(await cache.cachedMany(["a", "b", "a", "c"], 60_000, load, { batchSize: 2 }))
      .toEqual(["a", "b", "a", "c"]);
    expect(load.mock.calls).toEqual([[["a", "b"]], [["c"]]]);
  });

  it("refuses a batch size that is not a positive integer", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { name: "access" });

    await expect(cache.cachedMany(["a"], 60_000, async keys => keys, { batchSize: 0 }))
      .rejects.toThrow("batchSize must be a positive");
  });

  it("fails a load whose value its TTL refuses, storing nothing", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { name: "access" });
    const ttl = (allowed: boolean) => allowed ? 60_000 : 0;

    await expect(cache.cachedMany(["key"], ttl, async () => [false]))
      .rejects.toThrow("ttlMs must be a positive");
    // Stored, the refused value would fail every later read of the key without loading it again.
    expect(await cache.cachedMany(["key"], ttl, async () => [true])).toEqual([true]);
  });

  it("joins a key another caller is loading, and lets later callers join its own", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { name: "access" });
    const single = Promise.withResolvers<string>();
    const batch = Promise.withResolvers<string[]>();
    const loadOne = vi.fn(() => single.promise);
    const loadMany = vi.fn(() => batch.promise);

    const a = cache.cached("a", 60_000, loadOne);
    await vi.waitFor(() => expect(loadOne).toHaveBeenCalledOnce());
    const both = cache.cachedMany(["a", "b"], 60_000, loadMany);
    await vi.waitFor(() => expect(loadMany).toHaveBeenCalledExactlyOnceWith(["b"]));
    const b = cache.cached("b", 60_000, async () => "b loaded twice");

    single.resolve("a");
    batch.resolve(["b"]);
    await expect(Promise.all([a, both, b])).resolves.toEqual(["a", ["a", "b"], "b"]);
  });

  it("refuses a batch answer of the wrong length, storing none of it", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { name: "access" });

    await expect(cache.cachedMany(["a", "b"], 60_000, async () => ["a"]))
      .rejects.toThrow("different number of values");
    expect(await cache.cachedMany(["a", "b"], 60_000, async keys => keys)).toEqual(["a", "b"]);
  });

  it("does not store a batch whose authority was replaced during the load", async () => {
    let authority = "a";
    const cache = new KvTtlCache(makeKv(), () => authority, { name: "access" });
    const { promise, resolve } = Promise.withResolvers<string[]>();

    const loading = cache.cachedMany(["x", "y"], 60_000, () => promise);
    authority = "b";
    resolve(["from a", "from a"]);
    expect(await loading).toEqual(["from a", "from a"]);

    authority = "a";
    expect(await cache.cachedMany(["x", "y"], 60_000, async keys => keys.map(() => "fresh a")))
      .toEqual(["fresh a", "fresh a"]);
  });

  it("expires each entry by the TTL its value is given", async () => {
    vi.useFakeTimers();
    const cache = new KvTtlCache(makeKv(), () => "authority", { name: "access" });
    const load = vi.fn(async (keys: string[]) => keys.map(key => key === "allowed"));

    expect(await cache.cachedMany(["allowed", "denied"], accessTtl, load)).toEqual([true, false]);
    vi.advanceTimersByTime(999);
    await cache.cachedMany(["allowed", "denied"], accessTtl, load);
    expect(load).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(1);
    await cache.cachedMany(["allowed", "denied"], accessTtl, load);
    expect(load).toHaveBeenLastCalledWith(["denied"]);

    vi.advanceTimersByTime(8999);
    await cache.cachedMany(["allowed"], accessTtl, load);
    expect(load).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    await cache.cachedMany(["allowed"], accessTtl, load);
    expect(load).toHaveBeenLastCalledWith(["allowed"]);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it("refuses a ttl that would silently disable or freeze the entry", async () => {
    const cache = new KvTtlCache(makeKv(), () => "authority", { legacyUnnamed: true });
    const load = vi.fn(async () => 1);

    // `Infinity` is the dangerous one: it never expires, so a stale entry is served for good.
    await expect(cache.cached("a", Infinity, load)).rejects.toThrow("ttlMs must be a positive");
    await expect(cache.cached("a", NaN, load)).rejects.toThrow("ttlMs must be a positive");
    await expect(cache.cached("a", 0, load)).rejects.toThrow("ttlMs must be a positive");
    // One chosen by the value is checked for each entry it is asked about.
    await cache.cached("b", 60_000, async () => 2);
    await expect(cache.cached("b", () => Infinity, load)).rejects.toThrow("ttlMs must be a positive");
    expect(load).not.toHaveBeenCalled();
  });
});

describe("KvTtlCache.partitionedBy", () => {
  it("repartitions on a reconnect no fetch has observed yet", async () => {
    let generation = "gen-a";
    const source: AuthoritySource = { cacheAuthority: async () => generation };
    const cache = KvTtlCache.partitionedBy(makeKv(), source, { legacyUnnamed: true });
    const load = vi.fn(async () => "from a");

    expect(await cache.cached("project", 60_000, load)).toBe("from a");
    expect(await cache.cached("project", 60_000, load)).toBe("from a");
    expect(load).toHaveBeenCalledOnce();

    // A last-seen partition would have served "from a" for the rest of the entry's TTL.
    generation = "gen-b";
    expect(await cache.cached("project", 60_000, async () => "from b")).toBe("from b");
  });

  it("returns a load whose fence moved during it, without caching the value", async () => {
    let generation = "gen-a";
    const kv = fakeKv();
    const cache = KvTtlCache.partitionedBy(kv, { cacheAuthority: async () => generation }, { legacyUnnamed: true });
    const { promise, resolve } = Promise.withResolvers<string>();

    const loading = cache.cached("project", 60_000, () => promise);
    generation = "gen-b";
    resolve("from a");

    expect(await loading).toBe("from a");
    expect(kv.keys()).toEqual([]);
  });

  it("caches nothing when an invalidation lands during the post-load fence read", async () => {
    // The generation must be read after that await. Read before it, this value would be written
    // under a generation the invalidation had already retired.
    const kv = fakeKv();
    const parked = Promise.withResolvers<void>();
    let reads = 0;
    const cache = KvTtlCache.partitionedBy(kv, {
      cacheAuthority: async () => {
        if (++reads === 2) await parked.promise;
        return "gen-a";
      },
    }, { legacyUnnamed: true });

    const loading = cache.cached("project", 60_000, async () => "loaded");
    await vi.waitFor(() => expect(reads).toBe(2));
    cache.invalidateAll();
    parked.resolve();

    expect(await loading).toBe("loaded");
    expect(kv.keys()).toEqual(["cache:generation"]);
  });

  it("partitions a real source by the connection its account fences reads under", async () => {
    const { source, account } = connectedSource();
    const cache = KvTtlCache.partitionedBy(makeKv(), source, { legacyUnnamed: true });
    const load = vi.fn(async () => "from a");

    expect(await cache.cached("project", 60_000, load)).toBe("from a");
    expect(await cache.cached("project", 60_000, load)).toBe("from a");
    expect(load).toHaveBeenCalledOnce();

    // An in-place reconnect with no fetch in between: the hit reads the fence, so it misses.
    account.identity = "id-b";
    account.generation = "gen-b";
    expect(await cache.cached("project", 60_000, async () => "from b")).toBe("from b");
  });

  it("shares one account credential read between concurrent hits", async () => {
    const { source, getCredentials } = connectedSource();
    const cache = KvTtlCache.partitionedBy(makeKv(), source, { legacyUnnamed: true });
    await cache.cached("project", 60_000, async () => "from a");
    getCredentials.mockClear();
    const load = vi.fn(async () => "reloaded");

    expect(await Promise.all([
      cache.cached("project", 60_000, load),
      cache.cached("project", 60_000, load),
    ])).toEqual(["from a", "from a"]);
    expect(getCredentials).toHaveBeenCalledOnce();
    expect(load).not.toHaveBeenCalled();
  });

  it("bypasses cached data while the source refuses to vouch for an expired grant", async () => {
    const { source, account } = connectedSource();
    const cache = KvTtlCache.partitionedBy(makeKv(), source, { legacyUnnamed: true });
    expect(await cache.cached("project", 60_000, async () => "from a")).toBe("from a");

    // The account may keep serving a dead grant until reconnect. The source already knows that
    // identity is dead, so a cache hit must not hide the outage for the rest of the entry's TTL.
    await expect(source.run(async () => { throw new Error("401"); }))
      .rejects.toThrow(CredentialsExpiredError);
    const load = vi.fn(async () => "reloaded");
    expect(await cache.cached("project", 60_000, load)).toBe("reloaded");
    expect(load).toHaveBeenCalledOnce();

    account.identity = "id-b";
    account.generation = "gen-b";
    expect(await cache.cached("project", 60_000, async () => "from b")).toBe("from b");
  });

  it("propagates a disconnected account rather than serving or bypassing", async () => {
    const { source, account } = connectedSource();
    const cache = KvTtlCache.partitionedBy(makeKv(), source, { legacyUnnamed: true });
    const load = vi.fn(async () => "from a");

    account.connected = false;
    await expect(cache.cached("project", 60_000, load)).rejects.toThrow("account not connected");
    expect(load).not.toHaveBeenCalled();
  });

  it("returns a load the account can no longer vouch for, uncached", async () => {
    const { source, account } = connectedSource();
    const kv = fakeKv();
    const cache = KvTtlCache.partitionedBy(kv, source, { legacyUnnamed: true });

    const loaded = await cache.cached("project", 60_000, async () => {
      account.connected = false;
      return "from a";
    });

    expect(loaded).toBe("from a");
    expect(kv.keys()).toEqual([]);
  });
});

describe("strict authority fencing (onAuthorityChange: throw and fenced())", () => {
  it("throws without running load when authority is undefined", async () => {
    const cache = new KvTtlCache(makeKv(), () => undefined, { name: "access", onAuthorityChange: "throw" });
    const load = vi.fn(async () => true);

    await expect(cache.cached("obj:1", 60_000, load)).rejects.toThrow(CacheAuthorityChangedError);
    expect(load).not.toHaveBeenCalled();
  });

  it("throws and caches nothing when authority moves during a load, rejecting coalesced waiters too", async () => {
    const kv = fakeKv();
    let authority = "gen-a";
    const cache = new KvTtlCache(kv, () => authority, { name: "access", onAuthorityChange: "throw" });
    const gate = Promise.withResolvers<boolean>();

    const first = cache.cached("obj:1", 60_000, () => gate.promise);
    const second = cache.cached("obj:1", 60_000, async () => false);
    authority = "gen-b";
    gate.resolve(true);

    await expect(first).rejects.toThrow(CacheAuthorityChangedError);
    await expect(second).rejects.toThrow(CacheAuthorityChangedError);
    expect(kv.keys()).toEqual([]);
  });

  it("rethrows an authority-read error after load instead of returning stale values", async () => {
    const kv = fakeKv();
    let dead = false;
    const cache = new KvTtlCache(kv, () => {
      if (dead) throw new CredentialsExpiredError("Disconnected.");
      return "gen-a";
    }, { name: "access", onAuthorityChange: "throw" });

    await expect(cache.cached("obj:1", 60_000, async () => {
      dead = true;
      return true;
    })).rejects.toThrow(CredentialsExpiredError);
    expect(kv.keys()).toEqual([]);
  });

  it("fenced() rejects when authority moves between two cache hits", async () => {
    const kv = fakeKv();
    let authority = "gen-a";
    const cache = new KvTtlCache(kv, () => authority, { name: "access", onAuthorityChange: "throw" });

    await cache.cached("a", 60_000, async () => true);
    authority = "gen-b";
    await cache.cached("b", 60_000, async () => true);

    // Re-enter under gen-a, hit "a", reconnect to gen-b mid-check, hit "b": must fail closed.
    authority = "gen-a";
    await expect(cache.fenced(async () => {
      const first = await cache.cached("a", 60_000, async () => false);
      authority = "gen-b";
      const second = await cache.cached("b", 60_000, async () => false);
      return [first, second];
    })).rejects.toThrow(CacheAuthorityChangedError);
  });

  it("keeps an answer derived under one partition from poisoning the partition after it", async () => {
    let authority = "A";
    const cache = new KvTtlCache(fakeKv(), () => authority, { name: "access", onAuthorityChange: "throw" });

    // Step 2's loader answers from what step 1 learned under A, after the account moved to B.
    await expect(cache.fenced(async access => {
      const summary = await access.cached("summary", 60_000, async () => true);
      authority = "B";
      return await access.cached("derived", 60_000, async () => summary);
    })).rejects.toThrow(CacheAuthorityChangedError);

    // B's own check runs its loader rather than hitting A's answer stored under B.
    const denying = vi.fn(async () => false);
    expect(await cache.fenced(access => access.cached("derived", 60_000, denying))).toBe(false);
    expect(denying).toHaveBeenCalledOnce();
  });

  it("refuses a fenced handle used after its check settled, without loading", async () => {
    const cache = new KvTtlCache(fakeKv(), () => "A", { name: "access" });
    const load = vi.fn(async () => true);
    let leaked!: FencedCache;

    await cache.fenced(async access => { leaked = access; });
    await expect(leaked.cached("k", 60_000, load)).rejects.toThrow(CacheAuthorityChangedError);

    await expect(cache.fenced(async access => {
      leaked = access;
      throw new Error("check failed");
    })).rejects.toThrow("check failed");
    await expect(leaked.cachedMany(["k"], 60_000, async keys => keys.map(() => true)))
      .rejects.toThrow(CacheAuthorityChangedError);
    expect(load).not.toHaveBeenCalled();
  });

  it("rejects a warm hit fenced() did not await once the fence has closed", async () => {
    let authority = "A";
    const cache = new KvTtlCache(fakeKv(), () => authority, { name: "access" });
    await cache.cached("warm", 60_000, async () => true);
    const load = vi.fn(async () => false);
    let detached!: Promise<PromiseSettledResult<unknown>[]>;

    await expect(cache.fenced(async access => {
      authority = "B";
      detached = Promise.allSettled([
        access.cached("warm", 60_000, load),
        access.cachedMany(["warm"], 60_000, async keys => keys.map(() => false)),
      ]);
    })).rejects.toThrow(CacheAuthorityChangedError);
    for (const outcome of await detached) {
      expect(outcome.status).toBe("rejected");
      expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(CacheAuthorityChangedError);
    }
    expect(load).not.toHaveBeenCalled();

    // Even when the callback pauses two ticks so cachedMany() clears its guard before the fence
    // closes, cached()'s own final await still sees the closed scope and rejects.
    authority = "A";
    let delayed!: Promise<PromiseSettledResult<boolean>[]>;
    await expect(cache.fenced(async access => {
      authority = "B";
      delayed = Promise.allSettled([access.cached("warm", 60_000, load)]);
      await Promise.resolve();
      await Promise.resolve();
      throw new Error("abort");
    })).rejects.toThrow("abort");
    const [delayedOutcome] = await delayed;
    expect(delayedOutcome.status).toBe("rejected");
    expect((delayedOutcome as PromiseRejectedResult).reason).toBeInstanceOf(CacheAuthorityChangedError);
  });

  it("rejects a miss fenced() did not await when it loads after the fence closed", async () => {
    const cache = new KvTtlCache(fakeKv(), () => "A", { name: "access" });
    const gate = Promise.withResolvers<boolean>();
    let detached!: Promise<PromiseSettledResult<boolean>[]>;

    await cache.fenced(async access => {
      detached = Promise.allSettled([access.cached("k", 60_000, () => gate.promise)]);
    });
    gate.resolve(true);
    const [outcome] = await detached;
    expect(outcome.status).toBe("rejected");
    expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(CacheAuthorityChangedError);
  });

  it("refuses a fenced lookup after the cache was invalidated during the check, without loading", async () => {
    const cache = new KvTtlCache(fakeKv(), () => "A", { name: "access" });
    const load = vi.fn(async () => true);

    await expect(cache.fenced(async access => {
      cache.invalidateAll();
      return await access.cached("k", 60_000, load);
    })).rejects.toThrow(CacheAuthorityChangedError);
    expect(load).not.toHaveBeenCalled();
  });

  it("shares a flight between fenced and plain lookups, each applying its own policy", async () => {
    const kv = fakeKv();
    let authority = "A";
    const cache = new KvTtlCache(kv, () => authority, { name: "access" });

    // Plain leader, fenced waiter. A fenced lookup claims or joins its flight synchronously.
    const gate1 = Promise.withResolvers<string>();
    const started1 = Promise.withResolvers<void>();
    const leader1 = cache.cached("k1", 60_000, () => {
      started1.resolve();
      return gate1.promise;
    });
    await started1.promise;
    const waiterLoad1 = vi.fn(async () => "unused");
    const joined1 = Promise.withResolvers<void>();
    const waiter1 = cache.fenced(async access => {
      const lookup = access.cached("k1", 60_000, waiterLoad1);
      joined1.resolve();
      return await lookup;
    });
    await joined1.promise;
    authority = "B";
    gate1.resolve("from-1");
    expect(await leader1).toBe("from-1");
    await expect(waiter1).rejects.toThrow(CacheAuthorityChangedError);
    expect(waiterLoad1).not.toHaveBeenCalled();

    // Fenced leader, plain waiter.
    authority = "A";
    const gate2 = Promise.withResolvers<string>();
    const claimed2 = Promise.withResolvers<void>();
    const leader2 = cache.fenced(async access => {
      const lookup = access.cached("k2", 60_000, () => gate2.promise);
      claimed2.resolve();
      return await lookup;
    });
    await claimed2.promise;
    const waiterLoad2 = vi.fn(async () => "unused");
    const waiter2 = cache.cached("k2", 60_000, waiterLoad2);
    // The plain waiter joins right after its one entry authority read, queued ahead of this tick.
    await Promise.resolve();
    authority = "B";
    gate2.resolve("from-2");
    await expect(leader2).rejects.toThrow(CacheAuthorityChangedError);
    expect(await waiter2).toBe("from-2");
    expect(waiterLoad2).not.toHaveBeenCalled();
    expect(kv.keys()).toEqual([]);
  });

  it("fences its handle strictly on a permissive cache, storing nothing and loading no further batch", async () => {
    const kv = fakeKv();
    let authority = "A";
    const cache = new KvTtlCache(kv, () => authority, { name: "access" });
    const load = vi.fn(async (keys: string[]) => {
      authority = "B";
      return keys.map(() => true);
    });

    await expect(cache.fenced(access => access.cachedMany(["a", "b", "c"], 60_000, load, { batchSize: 1 })))
      .rejects.toThrow(CacheAuthorityChangedError);
    expect(load).toHaveBeenCalledOnce();
    expect(kv.keys()).toEqual([]);

    const denying = vi.fn(async () => false);
    expect(await cache.cached("a", 60_000, denying)).toBe(false);
    expect(denying).toHaveBeenCalledOnce();
  });

  it("reads the authority once on entry and once on exit, however many hits a fenced check makes", async () => {
    const authority = vi.fn(() => "A");
    const cache = new KvTtlCache(fakeKv(), authority, { name: "access", onAuthorityChange: "throw" });
    await cache.cachedMany(["a", "b", "c"], 60_000, async keys => keys.map(() => true));
    authority.mockClear();

    expect(await cache.fenced(async access => [
      await access.cached("a", 60_000, async () => false),
      ...await access.cachedMany(["b", "c"], 60_000, async keys => keys.map(() => false)),
    ])).toEqual([true, true, true]);
    expect(authority).toHaveBeenCalledTimes(2);
  });

  it("discovers narrowed scopes and grant death on an all-cache-hit check when backed by snapshot()", async () => {
    type Scoped = { token: string; expiresAt: number; scopes: string[] };
    const kv = fakeKv();
    const creds = new CredentialCoordinator<Scoped>(kv, {
      expiresAt: c => c.expiresAt,
      authority: c => scopeAuthority(c.scopes),
    });
    let nextRefresh: (current: Scoped) => Promise<Scoped> = async current => current;
    const cache = new KvTtlCache(kv,
      async () => (await creds.snapshot(current => nextRefresh(current))).generation,
      { name: "access", onAuthorityChange: "throw" });

    creds.connect({ token: "t1", expiresAt: Date.now() + 60 * 60 * 1000, scopes: ["read", "admin"] });
    const probe = vi.fn(async () => true);
    expect(await cache.fenced(() => cache.cached("obj:1", 60_000, probe))).toBe(true);
    expect(probe).toHaveBeenCalledOnce();

    // Force token past expiry while the cached allow is still within TTL; refresh narrows scopes.
    const raw = kv.get<Scoped>("credentials")!;
    kv.put<Scoped>("credentials", { ...raw, expiresAt: Date.now() - 1000 });
    nextRefresh = async current => ({
      ...current,
      token: "t2",
      expiresAt: Date.now() + 60 * 60 * 1000,
      scopes: ["read"],
    });
    const narrowedProbe = vi.fn(async () => false);
    expect(await cache.fenced(() => cache.cached("obj:1", 60_000, narrowedProbe))).toBe(false);
    expect(narrowedProbe).toHaveBeenCalledOnce();

    // Expire again; refresh now proves the grant dead -> all-cache-hit check throws CredentialsExpiredError.
    const raw2 = kv.get<Scoped>("credentials")!;
    kv.put<Scoped>("credentials", { ...raw2, expiresAt: Date.now() - 1000 });
    nextRefresh = async () => { throw new CredentialsExpiredError("Revoked."); };
    await expect(cache.fenced(() => cache.cached("obj:1", 60_000, async () => true)))
      .rejects.toThrow(CredentialsExpiredError);
  });

  it("applies each caller's onAuthorityChange policy independently when coalescing a flight", async () => {
    const kv = fakeKv();
    let authority: string | undefined = "gen-1";
    const permissive = new KvTtlCache(kv, () => authority, { name: "shared" });
    const strict = new KvTtlCache(kv, () => authority, { name: "shared", onAuthorityChange: "throw" });

    // Permissive leader + strict waiter: authority moves mid-flight.
    const gate1 = Promise.withResolvers<string>();
    const load1 = vi.fn(() => gate1.promise);
    const p1 = permissive.cached("k1", 60_000, load1);
    const s1 = strict.cached("k1", 60_000, vi.fn(async () => "unused"));
    authority = "gen-2";
    gate1.resolve("from-1");
    expect(await p1).toBe("from-1");
    await expect(s1).rejects.toThrow(CacheAuthorityChangedError);
    expect(load1).toHaveBeenCalledOnce();

    // Strict leader + permissive waiter: authority moves mid-flight.
    const gate2 = Promise.withResolvers<string>();
    const load2 = vi.fn(() => gate2.promise);
    const s2 = strict.cached("k2", 60_000, load2);
    const p2 = permissive.cached("k2", 60_000, vi.fn(async () => "unused"));
    authority = "gen-3";
    gate2.resolve("from-2");
    await expect(s2).rejects.toThrow(CacheAuthorityChangedError);
    expect(await p2).toBe("from-2");
    expect(load2).toHaveBeenCalledOnce();

    // Strict leader + permissive waiter: authority callback throws mid-flight.
    const gate3 = Promise.withResolvers<string>();
    let failAuthority = false;
    const throwingAuth = () => {
      if (failAuthority) throw new Error("authority unavailable");
      return authority;
    };
    const strictThrow = new KvTtlCache(kv, throwingAuth, { name: "shared", onAuthorityChange: "throw" });
    const permThrow = new KvTtlCache(kv, throwingAuth, { name: "shared" });
    const s3 = strictThrow.cached("k3", 60_000, () => gate3.promise);
    const p3 = permThrow.cached("k3", 60_000, vi.fn(async () => "unused"));
    failAuthority = true;
    gate3.resolve("from-3");
    await expect(s3).rejects.toThrow("authority unavailable");
    expect(await p3).toBe("from-3");

    // Rejecting the authority read with `undefined` still rejects strict callers while permissive succeeds.
    const gate4 = Promise.withResolvers<string>();
    let failUndefined = false;
    const undefAuth = async () => {
      if (failUndefined) throw undefined;
      return authority;
    };
    const strictUndef = new KvTtlCache(kv, undefAuth, { name: "shared", onAuthorityChange: "throw" });
    const permUndef = new KvTtlCache(kv, undefAuth, { name: "shared" });
    const s4 = strictUndef.cached("k4", 60_000, () => gate4.promise);
    const p4 = permUndef.cached("k4", 60_000, vi.fn(async () => "unused"));
    failUndefined = true;
    gate4.resolve("from-4");
    await expect(s4).rejects.toBeUndefined();
    expect(await p4).toBe("from-4");

    // Strict waiter with a distinct authority source rechecks its own source after joining a permissive leader.
    const gate5 = Promise.withResolvers<string>();
    let waiterAuth: string | undefined = "gen-3";
    const leaderPerm = new KvTtlCache(kv, () => "gen-3", { name: "shared" });
    const waiterStrict = new KvTtlCache(kv, () => waiterAuth, { name: "shared", onAuthorityChange: "throw" });
    const l5 = leaderPerm.cached("k5", 60_000, () => gate5.promise);
    const w5 = waiterStrict.cached("k5", 60_000, vi.fn(async () => "unused"));
    waiterAuth = "gen-4";
    gate5.resolve("from-5");
    expect(await l5).toBe("from-5");
    await expect(w5).rejects.toThrow(CacheAuthorityChangedError);
  });

  it("starts no further batch once a strict batch's fence moves", async () => {
    let authority = "gen-a";
    const cache = new KvTtlCache(fakeKv(), () => authority, { name: "access", onAuthorityChange: "throw" });
    const load = vi.fn(async (keys: string[]) => {
      authority = "gen-b";
      return keys;
    });

    await expect(cache.cachedMany(["a", "b", "c"], 60_000, load, { batchSize: 1 }))
      .rejects.toThrow(CacheAuthorityChangedError);
    expect(load).toHaveBeenCalledOnce();
  });

  it("lets a permissive waiter load a key a strict leader's aborted batch held", async () => {
    const kv = fakeKv();
    let authority = "gen-a";
    const strict = new KvTtlCache(kv, () => authority, { name: "shared", onAuthorityChange: "throw" });
    const permissive = new KvTtlCache(kv, () => authority, { name: "shared" });
    const gate = Promise.withResolvers<string[]>();
    const leaderLoad = vi.fn(() => gate.promise);

    const leader = strict.cachedMany(["a", "b"], 60_000, leaderLoad, { batchSize: 1 });
    const waiter = permissive.cached("b", 60_000, async () => "waiter-b");
    authority = "gen-b";
    gate.resolve(["leader-a"]);

    await expect(leader).rejects.toThrow(CacheAuthorityChangedError);
    expect(await waiter).toBe("waiter-b");
    expect(leaderLoad).toHaveBeenCalledOnce();
    expect(kv.keys()).toEqual([]);
  });

  it("loads a permissive waiter's aborted keys one batch at a time, stopping at a failure", async () => {
    const kv = fakeKv();
    let authority = "gen-a";
    const strict = new KvTtlCache(kv, () => authority, { name: "shared", onAuthorityChange: "throw" });
    const permissive = new KvTtlCache(kv, () => authority, { name: "shared" });

    /** A strict leader loads `["a", "b", "c"]`, its fence moving during "a", and a permissive waiter joins "b" and "c". */
    async function joinAbortedTail(waiterLoad: (keys: string[]) => Promise<string[]>) {
      authority = "gen-a";
      const gate = Promise.withResolvers<string[]>();
      const leader = strict.cachedMany(["a", "b", "c"], 60_000, () => gate.promise, { batchSize: 1 });
      const waiter = permissive.cachedMany(["b", "c"], 60_000, waiterLoad, { batchSize: 1 });
      authority = "gen-b";
      gate.resolve(["leader-a"]);
      await expect(leader).rejects.toThrow(CacheAuthorityChangedError);
      return waiter;
    }

    const events: string[] = [];
    const startedB = Promise.withResolvers<void>();
    const releaseB = Promise.withResolvers<void>();
    const load = vi.fn(async (keys: string[]) => {
      events.push(`start ${keys}`);
      if (keys[0] === "b") {
        startedB.resolve();
        await releaseB.promise;
      }
      events.push(`end ${keys}`);
      return keys.map(key => `waiter-${key}`);
    });
    const waiter = joinAbortedTail(load);
    await startedB.promise;
    releaseB.resolve();
    expect(await waiter).toEqual(["waiter-b", "waiter-c"]);
    expect(events).toEqual(["start b", "end b", "start c", "end c"]);

    const failing = vi.fn(async (_keys: string[]): Promise<string[]> => {
      throw new Error("b failed");
    });
    await expect(joinAbortedTail(failing)).rejects.toThrow("b failed");
    expect(failing.mock.calls).toEqual([[["b"]]]);
    expect(kv.keys()).toEqual([]);
  });

  it("keeps loading a permissive caller's batches after a fence moves", async () => {
    let authority = "gen-a";
    const cache = new KvTtlCache(fakeKv(), () => authority, { name: "shared" });
    const load = vi.fn(async (keys: string[]) => {
      authority = "gen-b";
      return keys.map(key => `v-${key}`);
    });

    expect(await cache.cachedMany(["a", "b"], 60_000, load, { batchSize: 1 })).toEqual(["v-a", "v-b"]);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("rejects fenced() on an A -> B -> A round-trip and invalidates account + facet caches across old-worker refreshes", async () => {
    type Scoped = { token: string; expiresAt: number; scopes: string[] };
    const accountKv = fakeKv();
    const facetKv = fakeKv();
    let accountCache!: KvTtlCache;
    const creds = new CredentialCoordinator<Scoped>(accountKv, {
      expiresAt: c => c.expiresAt,
      authority: c => scopeAuthority(c.scopes),
      onAuthorityChange: () => accountCache.invalidateAll(),
    });
    accountCache = new KvTtlCache(accountKv,
      async () => (await creds.snapshot(async cur => cur)).generation,
      { name: "access", onAuthorityChange: "throw" });
    // Pre-deploy / rolled-back account cache that partitions only by raw credentials:connection.
    const preDeployAccountCache = new KvTtlCache(accountKv,
      () => accountKv.get<string>("credentials:connection"),
      { name: "access" });
    // Separate facet DO cache partitioned by snapshot().generation.
    const separateFacetCache = new KvTtlCache(facetKv,
      async () => (await creds.snapshot(async cur => cur)).generation,
      { name: "facet" });

    creds.connect({ token: "t1", expiresAt: Date.now() + 60 * 60 * 1000, scopes: ["read", "write"] });
    // Warm both pre-deploy account cache and separate facet cache before the scope downgrade.
    expect(await preDeployAccountCache.cached("legacy-key", 60_000, async () => true)).toBe(true);
    expect(await separateFacetCache.cached("protected-post", 60_000, async () => "secret")).toBe("secret");

    await expect(accountCache.fenced(async () => {
      const first = await accountCache.cached("a", 60_000, async () => true);
      // Force A -> B -> A inside the same connection before fenced() finishes.
      accountKv.put<Scoped>("credentials", { ...accountKv.get<Scoped>("credentials")!, expiresAt: Date.now() - 1000 });
      await creds.snapshot(async cur => ({ ...cur, token: "t2", expiresAt: Date.now() - 1000, scopes: ["read"] }));
      await creds.snapshot(async cur => ({ ...cur, token: "t3", expiresAt: Date.now() + 60 * 60 * 1000, scopes: ["read", "write"] }));
      return first;
    })).rejects.toThrow(CacheAuthorityChangedError);

    // Rolled-back pre-deploy account cache misses its pre-downgrade entry thanks to onAuthorityChange.
    const preDeployReload = vi.fn(async () => false);
    expect(await preDeployAccountCache.cached("legacy-key", 60_000, preDeployReload)).toBe(false);
    expect(preDeployReload).toHaveBeenCalledOnce();

    // Separate facet DO cache misses the pre-downgrade entry.
    const facetReload = vi.fn(async () => "rechecked");
    expect(await separateFacetCache.cached("protected-post", 60_000, facetReload)).toBe("rechecked");
    expect(facetReload).toHaveBeenCalledOnce();

    // Now simulate an old worker during rollback performing a scope-narrowing refresh directly
    // (updating credentials + identity without touching credentials:partition or credentials:connection).
    expect(await accountCache.cached("sharepoint-item", 60_000, async () => true)).toBe(true);
    accountKv.put("credentials:identity", "old-worker-narrowed");
    accountKv.put<Scoped>("credentials", { token: "t4", expiresAt: Date.now() + 60 * 60 * 1000, scopes: ["read"] });

    // On re-upgrade, both account and separate facet caches miss without needing another refresh.
    const accountReload = vi.fn(async () => false);
    expect(await accountCache.cached("sharepoint-item", 60_000, accountReload)).toBe(false);
    expect(accountReload).toHaveBeenCalledOnce();
    const facetReloadAfterRollback = vi.fn(async () => "narrowed");
    expect(await separateFacetCache.cached("protected-post", 60_000, facetReloadAfterRollback)).toBe("narrowed");
    expect(facetReloadAfterRollback).toHaveBeenCalledOnce();
  });
});
