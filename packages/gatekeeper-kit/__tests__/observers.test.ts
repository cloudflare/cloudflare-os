import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GatekeeperUserVerifier,
  ObservationAuthorizer,
} from "@gadgets/workshop-shared/gatekeeper";
import type { RpcStub } from "cloudflare:workers";
import {
  aclObservers,
  escapeObservationValue,
  isObservationRefused,
  OBSERVATION_REFUSED_CODE,
  ObservationGate,
  OBSERVER_ATTEMPT_LIFETIME_MS,
  OBSERVER_DENIED,
  OBSERVER_WITHHELD,
  observerAccessVerifier,
  ObserverTracker,
  openObservers,
  privateObservers,
  trackedCollectionObservers,
  type ObserverKv,
  type ObserverTrackerOptions,
} from "../src/observers";
import { fakeKv, type FakeKv } from "./fake-kv";

function makeKv(): ObserverKv {
  return fakeKv();
}

const withholdMarkers = (kv: FakeKv) =>
  kv.keys().filter(key => key.startsWith("observer-withhold-fence:"));

// Fixed ACL verifier that records each batched check.
type V = { allowed: string[]; batches: (readonly string[])[] };

function verifier(...allowed: string[]): V {
  return { allowed, batches: [] };
}

function tracker(kv: ObserverKv = makeKv(), options: Partial<ObserverTrackerOptions<V>> = {}) {
  return new ObserverTracker<V>({
    kv,
    hasCollectionAccess: async (value, collectionIds) => {
      value.batches.push(collectionIds);
      return collectionIds.map(collectionId => value.allowed.includes(collectionId));
    },
    ...options,
  });
}

async function observe(instance: ObserverTracker<V>, sets: string[]) {
  const check = await instance.prepareObservation(sets);
  check.commit();
  return check.excludeObservers;
}

// Observation authorizer fake that records authorization requests.
function fakeAuthorizer(authorizeObservation = vi.fn(async () => {})) {
  return { authorizeObservation } as unknown as RpcStub<ObservationAuthorizer>;
}

// The mark the overseer carries on a policy refusal. No kernel error class exists yet, so the
// protocol is exercised the way the transport delivers it: an enumerable own `code`.
function refusal(message = "a collaborator may not see this"): Error {
  return Object.assign(new Error(message), { code: OBSERVATION_REFUSED_CODE });
}

const someUser = {} as Fetcher<GatekeeperUserVerifier>;

// A fixed ACL verifier, as the overseer hands one to the strategy and the access verifier.
const user = (value: V) => value as unknown as Fetcher<GatekeeperUserVerifier>;

afterEach(() => void vi.useRealTimers());

describe("ObserverTracker", () => {
  it("verifies every observed set before storing an observer, in one batched call", async () => {
    const instance = tracker();
    await observe(instance, ["a", "b"]);

    const denied = verifier("a");
    await expect(instance.addObserver("x", denied)).rejects.toThrow(/does not have access/);

    const allowed = verifier("a", "b");
    await instance.addObserver("y", allowed);
    expect(allowed.batches).toEqual([["a", "b"]]);
  });

  it("excludes stored observers from newly observed sets and removes idempotently", async () => {
    const instance = tracker();
    await instance.addObserver("full", verifier("a", "b", "c"));
    await instance.addObserver("limited", verifier("a"));

    expect(await observe(instance, ["a"])).toBeUndefined();
    expect(await observe(instance, ["b"])).toEqual(["limited"]);
    // Already observed, but still re-verified: the verdict is not cached in the set's state.
    expect(await observe(instance, ["b"])).toEqual(["limited"]);
    instance.removeObserver("limited");
    instance.removeObserver("limited");
    expect(await observe(instance, ["c"])).toBeUndefined();
  });

  it("excludes an observer that lost access to a set it was already shown", async () => {
    // A verdict recorded at first disclosure must not outlive a provider-side ACL revocation.
    let revoked = false;
    const instance = tracker(makeKv(), { hasCollectionAccess: async () => [!revoked] });
    await instance.addObserver("x", verifier("a"));
    expect(await observe(instance, ["a"])).toBeUndefined();

    revoked = true;
    expect(await observe(instance, ["a"])).toEqual(["x"]);
  });

  it("rechecks a blocked pending set until an observation commits it", async () => {
    const kv = makeKv();
    const instance = tracker(kv);
    await instance.addObserver("limited", verifier());

    const first = await instance.prepareObservation(["secret"]);
    expect(first.excludeObservers).toEqual(["limited"]);
    expect(kv.get("observed:secret")).toBe("pending");
    expect((await instance.prepareObservation(["secret"])).excludeObservers).toEqual(["limited"]);

    instance.removeObserver("limited");
    const allowed = await instance.prepareObservation(["secret"]);
    expect(allowed.excludeObservers).toBeUndefined();
    allowed.commit();
    expect(kv.get("observed:secret")).toBe("observed");
  });

  it("verifies an observer admitted while a set is still pending", async () => {
    const kv = makeKv();
    const instance = tracker(kv);
    const preparing = instance.prepareObservation(["new"]);
    expect(kv.get("observed:new")).toBe("pending");

    const denied = verifier();
    await expect(instance.addObserver("late", denied)).rejects.toThrow(/does not have access/);
    (await preparing).commit();
    expect(denied.batches).toEqual([["new"]]);
  });

  it("keeps the pending records of a read whose outcome is unknown", async () => {
    // A lost reply may still have recorded the observation, so the set stays admission-relevant
    // and its tracking slot stays consumed -- fail closed.
    const kv = makeKv();
    const instance = tracker(kv);
    const unknown = await instance.prepareObservation(["secret"]);
    expect(kv.get("observed:secret")).toBe("pending");

    unknown.abandon?.();
    expect(kv.get("observed:secret")).toBe("pending");

    // Still admission-relevant, and promoted by the next read that does commit.
    const denied = verifier();
    await expect(instance.addObserver("late", denied)).rejects.toThrow(/does not have access/);
    expect(denied.batches).toEqual([["secret"]]);
    (await instance.prepareObservation(["secret"])).commit();
    expect(kv.get("observed:secret")).toBe("observed");
  });

  it("reclaims the pending records of a refused read, which recorded nothing", async () => {
    const kv = makeKv();
    const instance = tracker(kv, { maxTrackedCollections: 1 });
    const refused = await instance.prepareObservation(["secret"]);
    expect(kv.get("observed:secret")).toBe("pending");

    refused.discard?.();
    expect(kv.get("observed:secret")).toBeUndefined();

    // The slot is free again, and admission no longer answers for a set nobody was shown.
    expect(await observe(instance, ["other"])).toBeUndefined();
    const late = verifier("other");
    await expect(instance.addObserver("late", late)).resolves.toBeUndefined();
    expect(late.batches).toEqual([["other"]]);
  });

  it("keeps a refused read's record while a concurrent read still depends on it", async () => {
    const kv = makeKv();
    const instance = tracker(kv);
    const refused = await instance.prepareObservation(["secret"]);
    const disclosing = await instance.prepareObservation(["secret"]);

    // The second read is still awaiting the overseer under this marker: reclaiming it here would
    // drop the fence its admission checks rely on.
    refused.discard?.();
    expect(kv.get("observed:secret")).toBe("pending");

    disclosing.commit();
    expect(kv.get("observed:secret")).toBe("observed");
  });

  it("reclaims a record only after every claimant has refused", async () => {
    const kv = makeKv();
    const instance = tracker(kv, { maxTrackedCollections: 1 });
    const first = await instance.prepareObservation(["secret"]);
    const second = await instance.prepareObservation(["secret"]);

    // The creator refuses first, so reclaiming falls to whoever settles last -- otherwise the slot
    // stays spent for a set no read ever disclosed.
    first.discard?.();
    expect(kv.get("observed:secret")).toBe("pending");

    second.discard?.();
    expect(kv.get("observed:secret")).toBeUndefined();
    expect(await observe(instance, ["other"])).toBeUndefined();
  });

  it("keeps a record a concurrent read's unknown outcome may have had recorded", async () => {
    // The dangerous ordering: the sibling settles first with an unknown outcome, so the overseer
    // may hold its record, and the creator's later refusal must not reclaim the marker anyway.
    const kv = makeKv();
    const instance = tracker(kv);
    const creator = await instance.prepareObservation(["secret"]);
    const unknown = await instance.prepareObservation(["secret"]);

    unknown.abandon?.();
    creator.discard?.();
    expect(kv.get("observed:secret")).toBe("pending");

    // Still admission-relevant, which is the whole point of keeping it.
    const denied = verifier();
    await expect(instance.addObserver("late", denied)).rejects.toThrow(/does not have access/);
    expect(denied.batches).toEqual([["secret"]]);
  });

  it("never reclaims a marker a later read finds already pending", async () => {
    // A fresh activation cannot know whether the read that wrote a pending marker was recorded, so
    // only the read that created one may ever reclaim it.
    const kv = makeKv();
    const stranded = tracker(kv);
    (await stranded.prepareObservation(["secret"])).abandon?.();

    const revived = tracker({ ...kv });
    (await revived.prepareObservation(["secret"])).discard?.();
    expect(kv.get("observed:secret")).toBe("pending");
  });

  it("admits and checks any number of observers", async () => {
    // The Workers limits a fan-out could meet are on call depth, not on how many calls are made.
    let checks = 0;
    const instance = tracker(makeKv(), {
      hasCollectionAccess: async (value, collectionIds) => {
        checks++;
        return collectionIds.map(collectionId => value.allowed.includes(collectionId));
      },
    });
    for (let index = 0; index < 40; index++) await instance.addObserver(`o${index}`, verifier("a"));

    await expect(observe(instance, ["a"])).resolves.toBeUndefined();
    expect(checks).toBe(40);
  });

  it("sweeps an admission a crash stranded, once the attempt ages out", async () => {
    vi.useFakeTimers();
    const kv = makeKv();
    const gate = Promise.withResolvers<void>();
    let batches = 0;
    const instance = tracker(kv, {
      hasCollectionAccess: async (value, collectionIds) => {
        if (++batches === 1) await gate.promise;
        return collectionIds.map(collectionId => value.allowed.includes(collectionId));
      },
    });
    await observe(instance, ["a"]);

    // The ghost's activation "dies" parked in its ACL check.
    const stranded = instance.addObserver("ghost", verifier("a"));
    vi.advanceTimersByTime(OBSERVER_ATTEMPT_LIFETIME_MS);

    await instance.addObserver("next", verifier("a"));
    expect(instance.observerIds()).toEqual(["next"]);
    expect(kv.get("observer-nonce:ghost")).toBeUndefined();

    // Were the ghost still alive, the sweep merely failed it closed at its next nonce check.
    gate.resolve();
    await expect(stranded).rejects.toThrow(/was removed while being admitted/);
  });

  it("sweeps a stale attempt's nonce first, so a failed sweep still cancels its admission", async () => {
    const kv = makeKv();
    // The half-failure: the nonce delete lands, the attempt delete does not.
    const flaky: ObserverKv = {
      ...kv,
      delete: (key: string) => {
        if (key === "observer-attempt:ghost") throw new Error("storage unavailable");
        kv.delete(key);
      },
    };
    const instance = tracker(flaky);
    kv.put("observer-attempt:ghost", { verifier: verifier(), at: 0 });
    kv.put("observer-nonce:ghost", "stale");

    await expect(instance.addObserver("next", verifier())).rejects.toThrow("storage unavailable");
    // The cancellation landed even though the removal did not, so the surviving attempt waits for
    // the next sweep and the stale admission fails closed at its next nonce check.
    expect(kv.get("observer-nonce:ghost")).toBeUndefined();
    expect(kv.get("observer-attempt:ghost")).toBeDefined();
  });

  it("leaves a set alone once another read has revealed it", async () => {
    const kv = makeKv();
    const instance = tracker(kv);
    const refused = await instance.prepareObservation(["secret"]);
    const disclosed = await instance.prepareObservation(["secret"]);

    disclosed.commit();
    refused.discard?.();

    expect(kv.get("observed:secret")).toBe("observed");
  });

  it("denies an observer when a set appears while its first ACL batch is in flight", async () => {
    const kv = makeKv();
    const gate = Promise.withResolvers<void>();
    let batches = 0;
    const instance = new ObserverTracker<V>({
      kv,
      hasCollectionAccess: async (value, collectionIds) => {
        value.batches.push(collectionIds);
        if (++batches === 1) await gate.promise;
        return collectionIds.map(collectionId => value.allowed.includes(collectionId));
      },
    });
    await observe(tracker(kv), ["first"]);

    // Admission is checking "first"; "second" becomes tracked before it can persist the verifier.
    const candidate = verifier("first");
    const admitting = instance.addObserver("x", candidate);
    await observe(tracker(kv), ["second"]);
    gate.resolve();

    await expect(admitting).rejects.toThrow(/does not have access/);
    expect(candidate.batches).toEqual([["first"], ["second"]]);
    expect(kv.get("observer:x")).toBeUndefined();
  });

  it("propagates a throwing baseline check before consulting any set", async () => {
    const instance = tracker(makeKv(), {
      verifyBaseline: async () => { throw new Error("not a member"); },
    });
    await observe(instance, ["a"]);

    const candidate = verifier("a");
    await expect(instance.addObserver("x", candidate)).rejects.toThrow("not a member");
    expect(candidate.batches).toEqual([]);
  });

  it("hands the failing set to denyMessage, whose returned text stays generic", async () => {
    // The message reaches the denied collaborator verbatim; the set id is for diagnostics only.
    const denied: string[] = [];
    const instance = tracker(makeKv(), {
      denyMessage: collectionId => (denied.push(collectionId), OBSERVER_DENIED),
    });
    await observe(instance, ["a", "b"]);

    await expect(instance.addObserver("x", verifier("a"))).rejects.toThrow(OBSERVER_DENIED);
    expect(denied).toEqual(["b"]);
  });

  it("treats a legacy `true` marker as observed", async () => {
    const kv = makeKv();
    kv.put("observed:old", true);
    const asked: string[][] = [];
    const instance = tracker(kv, {
      hasCollectionAccess: async (_value, collectionIds) => (asked.push([...collectionIds]), collectionIds.map(() => true)),
    });

    // The set counts as already revealed, so an incoming observer is checked against it...
    await instance.addObserver("x", verifier("old"));

    // ...and reading it again re-verifies it, but is not a fresh reveal, so nothing is rewritten.
    expect(await observe(instance, ["old"])).toBeUndefined();
    expect(asked).toEqual([["old"], ["old"]]);
    expect(kv.get("observed:old")).toBe(true);
  });

  it("excludes an observer when the oracle answers its exclusion check malformed", async () => {
    const kv = makeKv();
    const admitted = tracker(kv);
    await admitted.addObserver("x", verifier());

    const ragged = new ObserverTracker<V>({ kv, hasCollectionAccess: async () => [] });
    expect((await ragged.prepareObservation(["secret"])).excludeObservers).toEqual(["x"]);
  });

  it("gives each verifier its own batch, so a destructive oracle checks every observer", async () => {
    // Chunking the batch destructively is a legal oracle -- one verdict per set, in order. Shared,
    // the emptied array would make the exclusion check compare zero verdicts against zero sets and
    // admit "second" to a set nothing verified it against.
    const kv = makeKv();
    const chunking = new ObserverTracker<V>({
      kv,
      hasCollectionAccess: async (value, collectionIds) => {
        const batch = collectionIds as string[];
        const verdicts: boolean[] = [];
        while (batch.length > 0) {
          for (const collectionId of batch.splice(0, 2)) verdicts.push(value.allowed.includes(collectionId));
        }
        return verdicts;
      },
    });
    await chunking.addObserver("first", verifier("a", "b", "c"));
    await chunking.addObserver("second", verifier("a"));

    const check = await chunking.prepareObservation(["a", "b", "c"]);
    expect(check.excludeObservers).toEqual(["second"]);
    check.commit();
    expect(kv.get("observed:c")).toBe("observed");
  });

  it("excludes an observer whose verifier throws, rather than failing the read", async () => {
    // A stored verifier outlives the workspace that supplied it, and rejecting the batch would
    // take down every observation this binding makes from then on.
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const kv = makeKv();
      const admitted = tracker(kv);
      await admitted.addObserver("dead", verifier("secret"));
      await admitted.addObserver("live", verifier("secret"));

      const broken = new ObserverTracker<V>({
        kv,
        vendorId: "acme",
        hasCollectionAccess: async () => { throw new Error("no such Durable Object"); },
      });

      const check = await broken.prepareObservation(["secret"]);
      expect(check.excludeObservers).toEqual(["dead", "live"]);
      check.commit();

      // Withheld, but never silently.
      expect(logged).toHaveBeenCalledTimes(2);
      expect(logged.mock.calls.map(([entry]) => {
        const { event, observerId, vendorId } =
          entry as { event: string; observerId: string; vendorId: string };
        return { event, observerId, vendorId };
      })).toEqual([
        { event: "observers.access.check.failed", observerId: "dead", vendorId: "acme" },
        { event: "observers.access.check.failed", observerId: "live", vendorId: "acme" },
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it("refuses an admission a removal overtook, rather than reinstating the observer", async () => {
    // `addObserver` awaits its ACL checks with the input gate open, so a removal can land between.
    const kv = makeKv();
    const gate = Promise.withResolvers<void>();
    const instance = tracker(kv, {
      hasCollectionAccess: async (value, collectionIds) => {
        await gate.promise;
        return collectionIds.map(collectionId => value.allowed.includes(collectionId));
      },
    });
    await observe(instance, ["a"]);

    const admitting = instance.addObserver("x", verifier("a"));
    instance.removeObserver("x");
    gate.resolve();

    await expect(admitting).rejects.toThrow(/was removed while being admitted/);
    expect(instance.observerIds()).toEqual([]);
    // The nonce is rotated per attempt, not consumed, so a later admission is unaffected.
    await instance.addObserver("x", verifier("a"));
    expect(instance.observerIds()).toEqual(["x"]);
  });

  it("keeps the observed-set key family a port already has in storage", async () => {
    const kv = makeKv();
    const instance = tracker(kv, { collectionPrefix: "observedProject:" });
    await instance.addObserver("x", verifier("p1"));
    await observe(instance, ["p1"]);

    expect(kv.get("observer:x")).toBeDefined();
    expect(kv.get("observedProject:p1")).toBe("observed");
  });

  it("refuses a set prefix overlapping the observer family, either direction", () => {
    // Under an observer prefix, containing one, and the empty prefix that scans every family.
    for (const collectionPrefix of ["observer:sets:", "observer-attempt:x", "obs", ""]) {
      expect(() => new ObserverTracker<V>({ kv: makeKv(), collectionPrefix, hasCollectionAccess: async () => [] }))
        .toThrow(/overlaps the reserved prefix/);
    }
  });

  it("denies when the oracle answers fewer sets than it was asked about", async () => {
    const kv = makeKv();
    await observe(tracker(kv), ["a"]);
    const short = new ObserverTracker<V>({ kv, hasCollectionAccess: async () => [] });

    await expect(short.addObserver("x", verifier("a"))).rejects.toThrow(/does not have access/);
  });

  it("denies when the oracle answers MORE sets than it was asked about", async () => {
    const kv = makeKv();
    await observe(tracker(kv), ["a"]);
    // One set asked about, three verdicts back. Read positionally this admits on `[0]`, and the
    // extra entries — including a `false` — are never looked at. A length the oracle disagrees
    // about means the verdicts are not the answers to these questions.
    const overlong = new ObserverTracker<V>({
      kv, hasCollectionAccess: async () => [true, true, false],
    });

    await expect(overlong.addObserver("x", verifier("a"))).rejects.toThrow(/does not have access/);
    expect(kv.get("observer:x")).toBeUndefined();
  });

  it("excludes an observer whose exclusion verdicts are overlong", async () => {
    const kv = makeKv();
    const admitted = tracker(kv);
    await admitted.addObserver("x", verifier());

    const overlong = new ObserverTracker<V>({
      kv, hasCollectionAccess: async () => [true, true],
    });
    expect((await overlong.prepareObservation(["secret"])).excludeObservers).toEqual(["x"]);
  });

  it("refuses to reveal more sets than it can keep verifiable", async () => {
    const kv = makeKv();
    const instance = tracker(kv, { maxTrackedCollections: 2 });
    await observe(instance, ["a", "b"]);

    await expect(instance.prepareObservation(["c"])).rejects.toThrow(/most it can track/);
    // At the cap the binding still reveals what it already tracks, and still admits observers:
    // capping admission instead would lock out the collaborators already relying on it.
    expect(await observe(instance, ["a"])).toBeUndefined();
    await expect(instance.addObserver("x", verifier("a", "b"))).resolves.toBeUndefined();
  });

  it("bounds how many verifiers it consults at once", async () => {
    const kv = makeKv();
    let inFlight = 0;
    let peak = 0;
    const instance = new ObserverTracker<V>({
      kv,
      concurrency: 2,
      hasCollectionAccess: async (_verifier, collectionIds) => {
        peak = Math.max(peak, ++inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return collectionIds.map(() => true);
      },
    });
    // Admitted before anything is tracked, so no oracle call happens here.
    for (const id of ["a", "b", "c", "d", "e"]) await instance.addObserver(id, verifier());

    await instance.prepareObservation(["secret"]);
    expect(peak).toBe(2);
  });

  it("refuses a cap or window that cannot make progress", () => {
    for (const options of [{ maxTrackedCollections: 0 }, { concurrency: 0 }, { concurrency: 1.5 }]) {
      expect(() => tracker(makeKv(), options)).toThrow(/must be a positive safe integer/);
    }
  });

  it("lists admitted observers, for a read no set id describes", async () => {
    const instance = tracker();
    await instance.addObserver("x", verifier());
    await instance.addObserver("y", verifier());

    expect(instance.observerIds().toSorted()).toEqual(["x", "y"]);
    instance.removeObserver("x");
    expect(instance.observerIds()).toEqual(["y"]);
  });

  it("canonicalizes a set id everywhere one spelling has to win", async () => {
    const kv = makeKv();
    const asked: string[][] = [];
    const instance = tracker(kv, {
      collectionPrefix: "observedItem:",
      canonicalCollectionId: collectionId => collectionId.replaceAll("-", ""),
      hasCollectionAccess: async (_value, collectionIds) => (asked.push([...collectionIds]), collectionIds.map(() => true)),
    });

    // The hyphenated and bare spellings of one id are the same tracked set, not two.
    expect(await observe(instance, ["ab-cd", "abcd"])).toBeUndefined();
    expect(kv.get("observedItem:abcd")).toBe("observed");
    expect(kv.get("observedItem:ab-cd")).toBeUndefined();

    // Admission and every later check ask about the stored spelling, not the caller's.
    await instance.addObserver("x", verifier("abcd"));
    expect(await observe(instance, ["ab-cd"])).toBeUndefined();
    expect(asked).toEqual([["abcd"], ["abcd"]]);
  });

  it("canonicalizes exactly once, so even a non-idempotent transform agrees with itself", async () => {
    const kv = makeKv();
    // Encoding twice would store `a%252Fb` while the forward check asked about `a%2Fb`.
    const instance = tracker(kv, { collectionPrefix: "observedFile:", canonicalCollectionId: encodeURIComponent });

    const observer = verifier("a%2Fb");
    await instance.addObserver("x", observer);
    expect(await observe(instance, ["a/b"])).toBeUndefined();
    expect(kv.get("observedFile:a%2Fb")).toBe("observed");

    // Admission reads the stored key back, so it must ask about that same spelling.
    const joining = verifier("a%2Fb");
    await instance.addObserver("y", joining);
    expect(joining.batches).toEqual([["a%2Fb"]]);
  });
});

describe("observer strategies", () => {
  it("A: private bindings refuse every observer", async () => {
    const strategy = privateObservers("This mailbox cannot be shared.");
    await expect(strategy.addObserver("x", someUser)).rejects.toThrow("This mailbox cannot be shared.");
    await expect(strategy.removeObserver("x")).resolves.toBeUndefined();
    expect(strategy.prepare).toBeUndefined();
    // Vacuously owner-only: nobody is ever admitted, so an owner-only read excludes nobody.
    expect(strategy.prepareWithheld().excludeObservers).toBeUndefined();
  });

  it("B: ACL bindings deny on a negative answer and track nothing", async () => {
    const hasAccess = vi.fn(async () => false);
    const strategy = aclObservers({ hasAccess, denyMessage: "no access to the project" });

    await expect(strategy.addObserver("x", someUser)).rejects.toThrow("no access to the project");
    expect(hasAccess).toHaveBeenCalledOnce();
    expect(strategy.prepare).toBeUndefined();
    expect(strategy.observerIds).toBeUndefined();
  });

  it("B: ACL bindings admit on a positive answer, and share one default denial", async () => {
    await expect(aclObservers({ hasAccess: async () => true }).addObserver("x", someUser))
      .resolves.toBeUndefined();
    await expect(aclObservers({ hasAccess: async () => false }).addObserver("x", someUser))
      .rejects.toThrow(OBSERVER_DENIED);
  });

  it("B: ACL bindings deny a malformed answer rather than admitting it", async () => {
    // A hand-written oracle that resolves to a non-boolean must not be read as access, which is how
    // C treats a ragged answer from the same kind of API.
    const hasAccess = async () => "false" as unknown as boolean;
    await expect(aclObservers({ hasAccess }).addObserver("x", someUser))
      .rejects.toThrow(OBSERVER_DENIED);
  });

  it("C: tracked-set bindings expose the tracker's prepare()", async () => {
    const strategy = trackedCollectionObservers<V>({
      kv: makeKv(),
      hasCollectionAccess: async (_v, collectionIds) => collectionIds.map(() => false),
    });
    await strategy.addObserver("x", someUser);

    expect((await strategy.prepare!(["a"])).excludeObservers).toEqual(["x"]);
    expect(strategy.observerIds!()).toEqual(["x"]);
    await strategy.removeObserver("x");
    expect((await strategy.prepare!(["b"])).excludeObservers).toBeUndefined();
  });

  it("D: open bindings admit everyone", async () => {
    const strategy = openObservers();
    await expect(strategy.addObserver("x", someUser)).resolves.toBeUndefined();
    expect(strategy.prepare).toBeUndefined();
    expect(() => strategy.prepareWithheld()).toThrow(/shares every read/);
  });
});

describe("escapeObservationValue", () => {
  it("flattens each run of newlines to one space", () => {
    expect(escapeObservationValue("one\r\n\r\ntwo\n\nthree")).toBe("one two three");
  });

  it("escapes every Markdown control character", () => {
    const controls = "\\`*_{}[]()#+.!|>~-";
    expect(escapeObservationValue(controls)).toBe(
      [...controls].map(character => `\\${character}`).join(""),
    );
  });

  it("leaves plain prose unchanged", () => {
    expect(escapeObservationValue("A provider title")).toBe("A provider title");
  });

  it("returns an empty string unchanged", () => {
    expect(escapeObservationValue("")).toBe("");
  });
});

describe("isObservationRefused", () => {
  it("matches the mark on a rebuilt error's `code`, as the transport delivers it", () => {
    expect(isObservationRefused(refusal())).toBe(true);
  });

  it("matches the mark on `name`, as a thrown class carries it", () => {
    const thrown = new Error("refused");
    thrown.name = OBSERVATION_REFUSED_CODE;
    expect(isObservationRefused(thrown)).toBe(true);
  });

  it("reads an unmarked failure as an unknown outcome", () => {
    expect(isObservationRefused(new Error("connection lost"))).toBe(false);
    expect(isObservationRefused(OBSERVATION_REFUSED_CODE)).toBe(false);
  });
});

describe("ObservationGate", () => {
  const read = { title: "Read", description: "Read a row" };

  it("releases the queue dup it was handed", () => {
    const dispose = vi.fn();
    const queue = { authorizeObservation: async () => {}, [Symbol.dispose]: dispose } as unknown as
      RpcStub<ObservationAuthorizer>;

    new ObservationGate(queue)[Symbol.dispose]();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("hands the read's subresources to the Workshop, deduplicated", async () => {
    const authorizeObservation = vi.fn(async () => {});

    await new ObservationGate(fakeAuthorizer(authorizeObservation))
      .authorize(read, { kind: "subresources", ids: ["after", "after", "other"] });

    expect(authorizeObservation).toHaveBeenCalledWith({ ...read, subresources: ["after", "other"] });
  });

  it("reports an empty subresource list rather than omitting it", async () => {
    const authorizeObservation = vi.fn(async () => {});

    await new ObservationGate(fakeAuthorizer(authorizeObservation))
      .authorize(read, { kind: "subresources", ids: [] });

    expect(authorizeObservation).toHaveBeenCalledWith({ ...read, subresources: [] });
  });

  it.each([
    ["a marked refusal", refusal()],
    ["an unknown outcome", new Error("connection lost")],
  ])("propagates %s as it came", async (_outcome, failure) => {
    await expect(new ObservationGate(fakeAuthorizer(vi.fn(async () => { throw failure; })))
      .authorize(read, { kind: "subresources", ids: ["after"] })).rejects.toBe(failure);
  });

  it("fences admission durably before the overseer is asked", async () => {
    // The overseer records the description before its reply reaches us, so an activation dying
    // mid-authorize must leave admission closed for whatever isolate comes next.
    const kv = fakeKv();
    const strategy = trackedCollectionObservers<V>({ kv, hasCollectionAccess: async () => [] });
    strategy.prepareWithheld();  // Never settled: the activation died awaiting the overseer.

    // A fresh tracker over another handle on the same storage: only a durable fence reaches it,
    // and the marker it cannot own is promoted rather than scanned forever.
    const revived = trackedCollectionObservers<V>({ kv: { ...kv }, hasCollectionAccess: async () => [] });
    await expect(revived.addObserver("late", someUser)).rejects.toThrow(OBSERVER_WITHHELD);
    expect(withholdMarkers(kv)).toEqual([]);
    expect(kv.get("observer-withhold-latch")).toBe(true);
  });

  it("leaves the caller's containsRestrictedData alone, being a gadget-wide escalation", async () => {
    const authorizeObservation = vi.fn(async () => {});

    await new ObservationGate(fakeAuthorizer(authorizeObservation))
      .authorize({ ...read, containsRestrictedData: true }, { kind: "subresources", ids: ["p1"] });

    expect(authorizeObservation).toHaveBeenCalledWith({
      ...read,
      containsRestrictedData: true,
      subresources: ["p1"],
    });
  });

  it("reaches the git cache through the gate", async () => {
    // A gatekeeper returning commit ids must advertise them. Without this it would have to keep a
    // raw queue stub, which is the bypass the gate exists to prevent.
    const cache = { advertiseCommit: vi.fn() };
    const getGitCache = vi.fn(async () => cache);
    const gate = new ObservationGate({ getGitCache } as unknown as RpcStub<ObservationAuthorizer>);

    expect(await gate.getGitCache()).toBe(cache);
    expect(getGitCache).toHaveBeenCalledOnce();
  });
});

describe("observerAccessVerifier", () => {
  const verify = observerAccessVerifier<V>({
    hasCollectionAccess: async (value, collectionIds) => {
      value.batches.push(collectionIds);
      return collectionIds.map(collectionId => value.allowed.includes(collectionId));
    },
  });

  it("allows only the observers whose own account can read every subresource", async () => {
    const both = verifier("a", "b");
    const one = verifier("a");

    await expect(verify([
      { id: "both", verifier: user(both) },
      { id: "one", verifier: user(one) },
      { id: "reordered", verifier: user(verifier("b", "a")) },
    ], ["a", "b"])).resolves.toEqual({ allowedObserverIds: ["both", "reordered"] });
    expect(one.batches).toEqual([["a", "b"]]);
  });

  it("judges an observer by the verifier each call brings, caching nothing between calls", async () => {
    await expect(verify([{ id: "x", verifier: user(verifier("a")) }], ["a"]))
      .resolves.toEqual({ allowedObserverIds: ["x"] });
    // The same collaborator, back having chosen another account.
    await expect(verify([{ id: "x", verifier: user(verifier()) }], ["a"]))
      .resolves.toEqual({ allowedObserverIds: [] });
  });

  it("grants only on a literal true for every subresource", async () => {
    // A sparse answer models one that skipped a subresource, which survives V8 serialization.
    const sparse: boolean[] = [];
    sparse.length = 2;
    const answers: unknown[][] = [[true, "yes"], [true, null], sparse];
    const check = observerAccessVerifier<unknown>({
      hasCollectionAccess: async () => answers.shift() as boolean[],
    });

    for (let attempt = 0; attempt < 3; attempt++) {
      await expect(check([{ id: "x", verifier: someUser }], ["a", "b"]))
        .resolves.toEqual({ allowedObserverIds: [] });
    }
  });

  it("throws when the verdicts do not line up with the subresources, even with every one true", async () => {
    // Longer than the question is the worse half: read positionally, it would admit.
    for (const verdicts of [[true], [true, true, true]]) {
      const check = observerAccessVerifier<unknown>({ hasCollectionAccess: async () => verdicts });
      await expect(check([{ id: "x", verifier: someUser }], ["a", "b"])).rejects.toThrow(/different number/);
    }
  });

  it("propagates an oracle that cannot tell, rather than only denying that observer", async () => {
    const failure = new Error("credentials expired");
    const check = observerAccessVerifier<unknown>({ hasCollectionAccess: async () => { throw failure; } });

    await expect(check([{ id: "x", verifier: someUser }], ["a"])).rejects.toBe(failure);
  });

  it.each([
    { outcome: "success", failure: new Error("credentials expired") },
    { outcome: "failure", failure: undefined },
  ])("stops new checks and drains an in-flight $outcome before rejecting with the first error", async ({ outcome: laterOutcome, failure }) => {
    // Each verifier is meant for this call only, so none may still be in use once it has failed.
    vi.useFakeTimers();
    const asked: string[] = [];
    const check = observerAccessVerifier<{ id: string }>({
      concurrency: 2,
      hasCollectionAccess: async ({ id }, collectionIds) => {
        asked.push(id);
        if (id === "a") throw failure;
        // A provider that takes a second to answer, so "b" is still running when "a" fails.
        const answered = Promise.withResolvers<void>();
        setTimeout(answered.resolve, 1000);
        await answered.promise;
        if (laterOutcome === "failure") throw new Error("a later failure must not replace the first");
        return collectionIds.map(() => true);
      },
    });
    const observers = ["a", "b", "c", "d"].map(id => ({ id, verifier: { id } as unknown as Fetcher<GatekeeperUserVerifier> }));

    let outcome: unknown = "pending";
    void check(observers, ["secret"]).then(() => { outcome = "resolved"; }, (error: unknown) => { outcome = error; });
    await vi.advanceTimersByTimeAsync(999);
    expect(outcome).toBe("pending");

    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe(failure);
    expect(asked).toEqual(["a", "b"]);
  });

  it("refuses to answer for no subresources rather than admitting everyone vacuously", async () => {
    const hasCollectionAccess = vi.fn(async () => [] as boolean[]);

    await expect(observerAccessVerifier<unknown>({ hasCollectionAccess })([{ id: "x", verifier: someUser }], []))
      .rejects.toThrow(/no subresources/);
    expect(hasCollectionAccess).not.toHaveBeenCalled();
  });

  it("hands each verifier its own copy, so a destructive oracle cannot empty a later question", async () => {
    const chunking = observerAccessVerifier<V>({
      concurrency: 1,
      hasCollectionAccess: async (value, collectionIds) => {
        const verdicts = collectionIds.map(collectionId => value.allowed.includes(collectionId));
        (collectionIds as string[]).splice(0);
        return verdicts;
      },
    });

    await expect(chunking([
      { id: "full", verifier: user(verifier("a", "b")) },
      { id: "partial", verifier: user(verifier("a")) },
    ], ["a", "b"])).resolves.toEqual({ allowedObserverIds: ["full"] });
  });

  it("bounds how many verifiers it asks at once", async () => {
    let inFlight = 0;
    let peak = 0;
    const check = observerAccessVerifier<unknown>({
      concurrency: 2,
      hasCollectionAccess: async (_verifier, collectionIds) => {
        peak = Math.max(peak, ++inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return collectionIds.map(() => true);
      },
    });

    await check(["a", "b", "c", "d", "e"].map(id => ({ id, verifier: someUser })), ["secret"]);
    expect(peak).toBe(2);
  });
});
