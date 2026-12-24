import { beforeEach, describe, expect, it } from "vitest";
import { forgetObserver, recordedUnits } from "../src/observers";
import { FakeKv } from "./fake-kv";

let kv: FakeKv;
const recorded = () => recordedUnits(kv, "set:", decodeURIComponent);

beforeEach(() => { kv = new FakeKv(); });

describe("recordedUnits", () => {
  // A set an unauthorized read left pending still counts, as does the encoding before there were
  // states: the data may have been disclosed.
  it("answers every unit recorded, whatever state it was left in", () => {
    kv.put("set:a%2Fb", "observed");
    kv.put("set:c%20d", "pending");
    kv.put("set:e%3Af", true);
    expect(recorded()).toEqual(["a/b", "c d", "e:f"]);
  });

  it("does not confuse observer records for recorded units", () => {
    kv.put("observer:reader", "verifier");
    expect(recorded()).toEqual([]);
  });

  // Earlier releases fenced owner-relative Drive reads this way and recorded nothing else about
  // them, so a candidate who passes every check must still be refused.
  it.each(["observer-withheld", "observer-withhold:stranded"])(
    "still refuses admission over a %s marker an earlier release left", key => {
      kv.put(key, true);
      expect(recorded).toThrow(/can no longer be observed/);
    },
  );
});

describe("forgetObserver", () => {
  it("drops what an earlier release stored for that observer alone", () => {
    for (let id of ["reader", "other"]) {
      kv.put(`observer:${id}`, "verifier");
      kv.put(`observer-attempt:${id}`, "verifier");
      kv.put(`observer-nonce:${id}`, "nonce");
    }
    forgetObserver(kv, "reader");
    expect([...kv.entries.keys()]).toEqual(["observer:other", "observer-attempt:other", "observer-nonce:other"]);
  });
});
