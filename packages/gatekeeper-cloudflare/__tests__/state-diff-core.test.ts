import { describe, expect, it } from "vitest";
import { buildDescription } from "@gadgets/gatekeeper-kit/action-description";
import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import {
  ProvisionalResolutionStore,
  appendStateDiffApprovalFields,
  areJsonValuesEqual,
  assertSnapshotDigestNotStale,
  computeCanonicalSnapshotDigest,
  createProvisionalVersionId,
  extractLiveFullReplaceSettings,
  foldPendingSimulationPatches,
  formatApprovalRiskPosture,
  formatJsonDiffValue,
  isProvisionalVersionId,
  projectAndDiffFullReplaceSettings,
  resolveProvisionalVersionId,
  summarizeStateDiffEntries,
  toStagedActionStateDiff,
  type FullReplaceProjectionSpec,
  type ProvisionalResolutionKv,
} from "../src/state-diff-core.js";

function makeMemoryKv(): ProvisionalResolutionKv {
  const store = new Map<string, unknown>();
  return {
    get<T = unknown>(key: string): T | undefined {
      const value = store.get(key);
      return value === undefined ? undefined : (structuredClone(value) as T);
    },
    put<T>(key: string, value: T): void {
      store.set(key, structuredClone(value));
    },
    list<T = unknown>(options: { prefix: string }): Iterable<[string, T]> {
      const entries: [string, T][] = [];
      for (const [key, value] of store) {
        if (key.startsWith(options.prefix)) {
          entries.push([key, structuredClone(value) as T]);
        }
      }
      entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return entries;
    },
  };
}

describe("state-diff-core", () => {
  it("does not split UTF-16 surrogate pairs when truncating JSON diff values", () => {
    expect(formatJsonDiffValue("ab\u{1F600}cdefgh", 6)).toBe("ab...");
  });

  it("keeps a __proto__ key when canonicalizing JSON values", () => {
    const withProto = JSON.parse('{"a":1,"__proto__":{"admin":true}}') as unknown;
    expect(areJsonValuesEqual(withProto, { a: 1 })).toBe(false);
    expect(
      areJsonValuesEqual(withProto, JSON.parse('{"__proto__":{"admin":true},"a":1}')),
    ).toBe(true);
  });

  it("manages placeholder (provisional) IDs, read-after-write snapshot folding, pre-apply optimistic lock checks, and headless diff cards", () => {
    const kv = makeMemoryKv();
    const store = new ProvisionalResolutionStore(kv);
    const provId = createProvisionalVersionId();
    expect(isProvisionalVersionId(provId)).toBe(true);
    store.record(provId, { status: "pending" });
    expect(() =>
      resolveProvisionalVersionId({
        id: provId,
        resourceLabel: "Worker alpha",
        getRecord: (id) => store.get(id),
      }),
    ).toThrow(ActionApplyError);
    store.record(provId, { status: "resolved", realVersionId: "ver-real-1" });
    expect(
      resolveProvisionalVersionId({
        id: provId,
        resourceLabel: "Worker alpha",
        getRecord: (id) => store.get(id),
      }),
    ).toBe("ver-real-1");

    const base = { count: 1, bindings: ["DB", "CACHE"] };
    const folded = foldPendingSimulationPatches(
      base,
      [{ record: { add: 2 } }, { record: { add: 3 } }],
      (entry) => entry.record.add,
      (snap, patch) => ({ ...snap, count: snap.count + patch }),
    );
    expect(folded.count).toBe(6);

    const canonicalize = (s: typeof base) =>
      JSON.stringify({ count: s.count, bindings: [...s.bindings].toSorted() });
    const digest = computeCanonicalSnapshotDigest(base, canonicalize);
    expect(digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const afterPendingSecretDigest = computeCanonicalSnapshotDigest(
      { count: 1, bindings: ["DB", "NEW_SECRET"] },
      canonicalize,
    );
    expect(() =>
      assertSnapshotDigestNotStale({
        resourceLabel: "Worker alpha",
        expectedDigest: afterPendingSecretDigest,
        equivalentExpectedDigests: [digest],
        liveSnapshot: base,
        computeDigest: (s) => computeCanonicalSnapshotDigest(s, canonicalize),
      }),
    ).not.toThrow();
    expect(() =>
      assertSnapshotDigestNotStale({
        resourceLabel: "Worker alpha",
        expectedDigest: digest,
        liveSnapshot: { count: 99, bindings: ["DB"] },
        computeDigest: (s) => computeCanonicalSnapshotDigest(s, canonicalize),
      }),
    ).toThrow(/Live state for Worker alpha drifted/);

    const diff = summarizeStateDiffEntries(
      [{ op: "remove", kind: "binding", key: "DB", label: "- DB (d1)", destructive: true }],
      { omitsInheritedBindings: true },
    );
    const stagedDiff = toStagedActionStateDiff(diff, digest);
    expect(formatApprovalRiskPosture(stagedDiff, { requiresManualApproval: true })).toContain(
      "DESTRUCTIVE",
    );
    const modifyDestructiveDiff = toStagedActionStateDiff(
      summarizeStateDiffEntries([
        {
          op: "modify",
          kind: "runtime",
          key: "workers_dev_subdomain",
          label: "workers.dev subdomain: true -> false",
          destructive: true,
        },
      ]),
      digest,
    );
    expect(
      formatApprovalRiskPosture(modifyDestructiveDiff, {
        requiresManualApproval: true,
        safeOrManualPosture: "DESTRUCTIVE - disables public workers.dev routing for this Worker",
      }),
    ).toBe("DESTRUCTIVE - disables public workers.dev routing for this Worker");
    const nonDestructiveDiff = toStagedActionStateDiff(
      summarizeStateDiffEntries([
        { op: "modify", kind: "module", key: "index.js", label: "~ module index.js", destructive: false },
      ]),
      digest,
    );
    const longEscalation =
      "Version upload replaces Worker binding table (keepBindings: false), declares 1 explicit binding change(s), changes compatibility_date (2026-04-01), sets 1 compatibility flag(s); manual approval required.";
    const longBanner = formatApprovalRiskPosture(nonDestructiveDiff, {
      requiresManualApproval: true,
      escalationReason: longEscalation,
    });
    expect(longBanner).toBe(`ESCALATED - ${longEscalation}`);
    expect(longBanner).not.toContain("...");

    const card = appendStateDiffApprovalFields(buildDescription("Upload new version"), stagedDiff, {
      requiresManualApproval: true,
      chainedProvisionalRefs: [`${provId} -> (from staged uploadVersion)`],
    }).finish();
    expect(card.fields?.map((f) => f.label)).toEqual([
      "Risk posture",
      "Chained staged refs",
      "State diff",
      "Destructive removals",
      "Snapshot drift fence",
    ]);
  });

  it("auto-carries OpenAPI-intersected writable fields and emits terraform-plan JSON diffs for overrides or unmodeled live fields", () => {
    const spec: FullReplaceProjectionSpec = {
      autoCarryFields: [
        "cache_options",
        "compatibility_date",
        "compatibility_flags",
        "limits",
        "placement",
        "usage_model",
      ],
      managedFields: ["annotations", "bindings"],
      ignoredReadFields: ["exports_reconciliation", "logpush", "observability", "tags"],
      unreadableWriteFields: ["assets", "containers", "exports"],
      fieldRules: {
        cache_options: { omitEmptyObject: true, allowedSubkeys: ["cross_version_cache", "enabled"] },
        compatibility_date: { omitEmptyString: true },
        compatibility_flags: { isSetArray: true },
        limits: { omitEmptyObject: true, allowedSubkeys: ["cpu_ms", "subrequests"] },
        placement: {
          omitEmptyObject: true,
          allowedSubkeys: ["host", "hostname", "mode", "region", "target"],
          requiredSubkeys: ["mode"],
        },
        usage_model: { omitEmptyString: true },
      },
    };
    const rawLiveGet = {
      bindings: [{ name: "DB", type: "d1" }],
      compatibility_date: "2026-01-15",
      compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
      limits: { cpu_ms: 50 },
      placement: { mode: "smart", status: "SUCCESS", last_analyzed_at: "2026-02-01T00:00:00Z" },
      logpush: true,
      observability: { enabled: true },
      exports_reconciliation: { summary: "ok" },
      cache_options: {},
    };
    const extracted = extractLiveFullReplaceSettings(rawLiveGet, spec);
    expect(extracted.unmodeledLiveFields).toEqual({});
    expect(extracted.liveSettings).toEqual({
      compatibility_date: "2026-01-15",
      compatibility_flags: ["global_fetch_strictly_public", "nodejs_compat"],
      limits: { cpu_ms: 50 },
      placement: { mode: "smart" },
    });

    // 1. Code-only upload: auto-carries all 4 writable settings with 0 diff noise
    const codeOnly = projectAndDiffFullReplaceSettings({
      liveSettings: extracted.liveSettings,
      unmodeledLiveFields: extracted.unmodeledLiveFields,
      callerOverrides: {},
      spec,
      kind: "runtime",
    });
    expect(codeOnly.changes).toEqual([]);
    expect(codeOnly.outgoingSettings).toEqual({
      compatibility_date: "2026-01-15",
      compatibility_flags: ["global_fetch_strictly_public", "nodejs_compat"],
      limits: { cpu_ms: 50 },
      placement: { mode: "smart" },
    });

    // 2. Explicit modification + explicit null clear + new field addition -> exact terraform-plan diff
    const modified = projectAndDiffFullReplaceSettings({
      liveSettings: extracted.liveSettings,
      unmodeledLiveFields: extracted.unmodeledLiveFields,
      callerOverrides: { limits: { cpu_ms: 100 }, placement: null, cache_options: { enabled: true } },
      spec,
      kind: "runtime",
    });
    expect(modified.outgoingSettings).toEqual({
      cache_options: { enabled: true },
      compatibility_date: "2026-01-15",
      compatibility_flags: ["global_fetch_strictly_public", "nodejs_compat"],
      limits: { cpu_ms: 100 },
    });
    expect(modified.changes.map((c) => ({ op: c.op, label: c.label, destructive: c.destructive }))).toEqual([
      { op: "add", label: '+ cache_options: {"enabled":true}', destructive: false },
      { op: "modify", label: 'limits: {"cpu_ms":50} -> {"cpu_ms":100}', destructive: false },
      { op: "remove", label: '- placement: {"mode":"smart"}', destructive: true },
    ]);

    // 3. Brand-new upstream field (`gpu_limits`) or writeOnly field (`exports`) observed on GET
    const futureLive = extractLiveFullReplaceSettings({ ...rawLiveGet, gpu_limits: { max_ms: 500 } }, spec);
    expect(futureLive.unmodeledLiveFields).toEqual({ gpu_limits: { max_ms: 500 } });
    const futureProjected = projectAndDiffFullReplaceSettings({
      liveSettings: futureLive.liveSettings,
      unmodeledLiveFields: futureLive.unmodeledLiveFields,
      callerOverrides: {},
      spec,
      kind: "runtime",
    });
    expect(futureProjected.changes).toEqual([
      {
        op: "remove",
        kind: "runtime",
        key: "gpu_limits",
        label: '- gpu_limits: {"max_ms":500} (live setting not round-trippable on version upload)',
        destructive: true,
        before: { max_ms: 500 },
      },
    ]);
  });
});
