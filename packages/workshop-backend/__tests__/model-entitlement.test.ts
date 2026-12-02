import { describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { isModelEntitlementRefusal, sanitizeModelEntitlement } from "../src/model-entitlement.js";
import type { UserModelEntitlement } from "../src/storage-schema/user-storage.js";
import { UserDurableObject } from "../src/user.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

// Exercise invalid values from runtime callers, not just TypeScript callers.
const sanitize = (value: unknown) => sanitizeModelEntitlement(value as UserModelEntitlement | null);

// A stored model and matching request config, as consumeModelRequest() compares them.
const MODEL_CONFIG = {
  provider: "openai", model: "approved-model", apiUrl: "https://proxy.example/v1", apiToken: "sk-test",
};
const storedModel = (id: string) => ({
  profile: { type: "agent" as const, id, name: id },
  config: MODEL_CONFIG,
});
type EntitledUser = UserDurableObject & {
  storage: { modelEntitlement: { put(v: unknown): void; get(): unknown };
             entitlementUsage: { put(v: unknown): void; get(): unknown };
             aiModels: { put(v: unknown): void } };
};
const inEntitled = <T,>(stub: DurableObjectStub<UserDurableObject>,
    f: (user: EntitledUser) => Promise<T>) =>
    runInDurableObject(stub, f as (user: UserDurableObject) => Promise<T>);

describe("model entitlement validation", () => {
  it("distinguishes an absent policy from a deny-all policy", () => {
    expect(sanitize(null)).toBeNull();
    expect(sanitize({ allowedModelIds: [], dailyCallLimit: 0 }))
        .toEqual({ allowedModelIds: [], dailyCallLimit: 0, spendLimitUsd: null });
  });

  it("copies only policy fields without changing model identities", () => {
    const input = { allowedModelIds: ["Provider/Model", "provider/model"], dailyCallLimit: 12, extra: true };
    const result = sanitize(input)!;
    expect(result).toEqual(
        { allowedModelIds: ["Provider/Model", "provider/model"], dailyCallLimit: 12, spendLimitUsd: null });
    expect(result.allowedModelIds).not.toBe(input.allowedModelIds);
    input.allowedModelIds.push("another");
    expect(result.allowedModelIds).toHaveLength(2);
  });

  it.each([undefined, false, 1, "policy", [], {}])("rejects malformed policy %j", value => {
    expect(() => sanitize(value)).toThrow(TypeError);
  });

  // A sparse array, as a runtime caller could produce by deleting an entry: iteration must
  // reject its hole. (Written with delete rather than `new Array(1)`, which trips no-new-array.)
  const sparse: string[] = ["model"];
  delete sparse[0];

  it.each([
    undefined, "model", [""], [" "], [" model"], ["model "], ["model\nname"],
    ["model\u0000name"], ["model\u007fname"], [4], ["same", "same"],
    ["x".repeat(201)], Array.from({ length: 501 }, (_, i) => `model-${i}`),
    sparse,
  ].map(allowedModelIds => ({ allowedModelIds })))("rejects invalid model IDs (case %#)", ({ allowedModelIds }) => {
    expect(() => sanitize({ allowedModelIds, dailyCallLimit: 1 })).toThrow(TypeError);
  });

  it.each([undefined, null, "1", -1, 0.5, NaN, Infinity, 1_000_001, Number.MAX_SAFE_INTEGER + 1])(
    "rejects invalid daily cap %s", dailyCallLimit => {
      expect(() => sanitize({ allowedModelIds: ["model"], dailyCallLimit })).toThrow(TypeError);
    });

  it("accepts the policy size bounds", () => {
    const policy = {
      allowedModelIds: Array.from({ length: 500 }, (_, i) => `${i}`.padEnd(200, "x")),
      dailyCallLimit: 1_000_000,
      spendLimitUsd: 1_000_000,
    };
    expect(sanitize(policy)).toEqual(policy);
  });

  it("treats an allowance as optional, bounded, and rounded to the cent", () => {
    const base = { allowedModelIds: ["model"], dailyCallLimit: 1 };
    // A policy stored before the allowance existed stays uncapped rather than becoming zero.
    expect(sanitize(base)!.spendLimitUsd).toBeNull();
    expect(sanitize({ ...base, spendLimitUsd: null })!.spendLimitUsd).toBeNull();
    expect(sanitize({ ...base, spendLimitUsd: 0 })!.spendLimitUsd).toBe(0);
    // Rounded, so the editor round-trips a value and the audit log records no phantom change.
    expect(sanitize({ ...base, spendLimitUsd: 12.345 })!.spendLimitUsd).toBe(12.35);
    for (const bad of [-1, Number.NaN, Infinity, 1_000_001, "5", {}]) {
      expect(() => sanitize({ ...base, spendLimitUsd: bad })).toThrow(TypeError);
    }
  });
});

describe("User Durable Object entitlement persistence", () => {
  // A policy is written only by assignModelEntitlement(), which audits first; these tests write
  // the stored value directly, as the quota tests below do, rather than through an admin session.
  it("survives a Durable Object reset and gates the chat model picker", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      expect(user.getModelEntitlement()).toBeNull();
      user.storage.modelEntitlement.put({ allowedModelIds: ["approved-model"], dailyCallLimit: 12 });
    });
    await inEntitled(stub, async user => {
      expect(user.getModelEntitlement()).toEqual({ allowedModelIds: ["approved-model"], dailyCallLimit: 12 });
      await expect(user.getChatContext("not-approved"))
          .rejects.toThrow("This model is not enabled for your account.");
      user.storage.modelEntitlement.put({ allowedModelIds: [], dailyCallLimit: 0 });
      await expect(user.getChatContext("approved-model"))
          .rejects.toThrow("This model is not enabled for your account.");
      user.storage.modelEntitlement.put(null);
      expect(user.getModelEntitlement()).toBeNull();
    });
  });

  it("offers no unaudited writer beside the audited assignment", () => {
    // Guards the invariant rather than the type: a policy reaches storage only through
    // assignModelEntitlement(), which records the change before it takes effect.
    expect("setModelEntitlement" in UserDurableObject.prototype).toBe(false);
  });
});

describe("per-user model quota consumption", () => {
  it("counts allowed calls and refuses the rest until UTC midnight", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-quota-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.storage.aiModels.put(storedModel("approved-model"));
      user.storage.modelEntitlement.put({ allowedModelIds: ["approved-model"], dailyCallLimit: 2 });
      await user.consumeModelRequest(MODEL_CONFIG, "approved-model");
      await user.consumeModelRequest(MODEL_CONFIG, "approved-model");
      await expect(user.consumeModelRequest(MODEL_CONFIG, "approved-model"))
          .rejects.toThrow(/daily model request limit/i);
      expect(user.getModelEntitlementUsage()).toMatchObject({ used: 2, limit: 2, remaining: 0 });
    });
  });

  it("refuses models outside the allowlist and configs that no longer match", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-quota-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.storage.aiModels.put(storedModel("approved-model"));
      user.storage.modelEntitlement.put({ allowedModelIds: ["approved-model"], dailyCallLimit: 5 });
      await expect(user.consumeModelRequest(MODEL_CONFIG, "other-model"))
          .rejects.toThrow("This model is not enabled for your account.");
      await expect(user.consumeModelRequest(
          { ...MODEL_CONFIG, apiUrl: "https://elsewhere.example/v1" }, "approved-model"))
          .rejects.toThrow("This model is not enabled for your account.");
    });
  });

  it("leaves legacy accounts unenforced and resets a stale day", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-quota-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.storage.modelEntitlement.put(null);
      await user.consumeModelRequest(MODEL_CONFIG, "any-model");
      expect(user.getModelEntitlementUsage().limit).toBeNull();

      user.storage.aiModels.put(storedModel("approved-model"));
      user.storage.modelEntitlement.put({ allowedModelIds: ["approved-model"], dailyCallLimit: 1 });
      user.storage.entitlementUsage.put({ day: "2000-01-01", count: 9 });
      await user.consumeModelRequest(MODEL_CONFIG, "approved-model");
      expect(user.getModelEntitlementUsage().used).toBe(1);
    });
  });
});

describe("DENY_NEW_ACCOUNT_MODELS", () => {
  // The switch is off in this suite's bindings, as it is on a deployment that does not manage
  // per-user limits; `gated` turns it on for one sign-up. Turning it on globally would deny every
  // account the rest of the suites create a model they added themselves.
  async function gated<T>(body: () => Promise<T>): Promise<T> {
    (env as Record<string, unknown>).DENY_NEW_ACCOUNT_MODELS = "on";
    try {
      return await body();
    } finally {
      delete (env as Record<string, unknown>).DENY_NEW_ACCOUNT_MODELS;
    }
  }

  it("leaves a new account on deployment defaults while it is off", async () => {
    const person = env.TEST_USER.getByName(`entitlement-open-${crypto.randomUUID()}`);
    await runInDurableObject(person, async user => {
      await user.createAccount("person@example.test", "Person", new Uint8Array([1, 2, 3]));
      expect(user.getModelEntitlement()).toBeNull();
    });
    const viaAccess = env.TEST_USER.getByName(`entitlement-open-access-${crypto.randomUUID()}`);
    await runInDurableObject(viaAccess, async user => {
      await user.authenticateFromCfAccess("person@example.test", true);
      expect(user.getModelEntitlement()).toBeNull();
    });
  });

  it("denies a new non-admin account while it is on, and never an admin", async () => {
    await gated(async () => {
      const person = env.TEST_USER.getByName(`entitlement-person-${crypto.randomUUID()}`);
      await runInDurableObject(person, async user => {
        await user.createAccount("person@example.test", "Person", new Uint8Array([1, 2, 3]));
        expect(user.getModelEntitlement())
            .toEqual({ allowedModelIds: [], dailyCallLimit: 0, spendLimitUsd: 0 });
      });
      const admin = env.TEST_USER.getByName(`entitlement-admin-${crypto.randomUUID()}`);
      await runInDurableObject(admin, async user => {
        await user.createAccount("deployment-admin@example.test", "Admin", new Uint8Array([1, 2, 3]));
        expect(user.getModelEntitlement()).toBeNull();
      });
    });
  });

  it("denies a first Access sign-in of a non-admin while it is on, not an admin's", async () => {
    await gated(async () => {
      const person = env.TEST_USER.getByName(`entitlement-access-${crypto.randomUUID()}`);
      await runInDurableObject(person, async user => {
        await user.authenticateFromCfAccess("person@example.test", true);
        expect(user.getModelEntitlement())
            .toEqual({ allowedModelIds: [], dailyCallLimit: 0, spendLimitUsd: 0 });
      });
      const admin = env.TEST_USER.getByName(`entitlement-access-admin-${crypto.randomUUID()}`);
      await runInDurableObject(admin, async user => {
        await user.authenticateFromCfAccess("deployment-admin@example.test", true);
        expect(user.getModelEntitlement()).toBeNull();
      });
    });
  });

  it("keeps deployment defaults for a value that is neither on nor off", async () => {
    (env as Record<string, unknown>).DENY_NEW_ACCOUNT_MODELS = "true";
    try {
      const person = env.TEST_USER.getByName(`entitlement-bogus-${crypto.randomUUID()}`);
      await runInDurableObject(person, async user => {
        await user.createAccount("person@example.test", "Person", new Uint8Array([1, 2, 3]));
        // Fails to the less restrictive setting on purpose: see denyNewAccountModels().
        expect(user.getModelEntitlement()).toBeNull();
      });
    } finally {
      delete (env as Record<string, unknown>).DENY_NEW_ACCOUNT_MODELS;
    }
  });
});

describe("policy refusals and uncharged helper requests", () => {
  it("names the refusal so a caller can tell a limit from a failure", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-refusal-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.storage.aiModels.put(storedModel("approved-model"));
      user.storage.modelEntitlement.put({ allowedModelIds: ["approved-model"], dailyCallLimit: 1 });

      const offAllowlist = await user.consumeModelRequest(MODEL_CONFIG, "other-model")
          .then(() => null, (error: unknown) => error);
      expect(isModelEntitlementRefusal(offAllowlist)).toBe(true);

      await user.consumeModelRequest(MODEL_CONFIG, "approved-model");
      const overCap = await user.consumeModelRequest(MODEL_CONFIG, "approved-model")
          .then(() => null, (error: unknown) => error);
      expect(isModelEntitlementRefusal(overCap)).toBe(true);
      expect((overCap as Error).message).toMatch(/daily model request limit/i);
    });
  });

  it("checks an uncharged request against the allowlist without spending the cap", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-uncharged-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.storage.aiModels.put(storedModel("approved-model"));
      user.storage.modelEntitlement.put({ allowedModelIds: ["approved-model"], dailyCallLimit: 1 });

      // A helper request: allowed, and free, however many of them run.
      await user.consumeModelRequest(MODEL_CONFIG, undefined, false);
      await user.consumeModelRequest(MODEL_CONFIG, undefined, false);
      expect(user.getModelEntitlementUsage().used).toBe(0);

      // Still refused when the model is not the account's to run.
      await expect(user.consumeModelRequest(
          { ...MODEL_CONFIG, model: "other" }, undefined, false)).rejects.toThrow();

      // And it left the whole cap for the user's own request.
      await user.consumeModelRequest(MODEL_CONFIG, "approved-model");
      expect(user.getModelEntitlementUsage()).toMatchObject({ used: 1, remaining: 0 });
    });
  });

  it("refuses to let a user repoint a model their policy allows", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-repoint-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.storage.aiModels.put(storedModel("approved-model"));
      user.storage.modelEntitlement.put({ allowedModelIds: ["approved-model"], dailyCallLimit: 5 });

      // Deleting then re-adding the id would otherwise point it at any provider and model, which
      // would make the allowlist advisory for a model the user added.
      await expect(user.deleteModel("approved-model")).rejects.toThrow(/assigned to your account/);
      await expect(user.updateModel({ type: "agent", id: "approved-model", name: "Approved" },
          { ...MODEL_CONFIG, apiUrl: "https://elsewhere.example/v1" }))
          .rejects.toThrow(/assigned to your account/);

      // A model the policy does not name stays the user's own to manage.
      user.storage.aiModels.put(storedModel("spare-model"));
      await user.deleteModel("spare-model");
    });
  });
});

describe("the spending allowance", () => {
  it("counts recorded spend and then refuses, charged or not", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-spend-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.storage.aiModels.put(storedModel("approved-model"));
      user.storage.modelEntitlement.put(
          { allowedModelIds: ["approved-model"], dailyCallLimit: 100, spendLimitUsd: 1 });

      await user.consumeModelRequest(MODEL_CONFIG, "approved-model");
      user.recordModelSpend(0.4);
      user.recordModelTokens({ input: 1200, output: 300, cacheRead: 900 });
      expect(user.getModelEntitlementUsage()).toMatchObject({
        spentUsd: 0.4, spendLimitUsd: 1, remainingUsd: 0.6,
        inputTokens: 1200, outputTokens: 300, cacheReadTokens: 900, requests: 1,
      });

      // Still inside the allowance, so the next request starts.
      await user.consumeModelRequest(MODEL_CONFIG, "approved-model");
      // The request that crosses the line is paid for, not refused: its cost is only known now.
      user.recordModelSpend(0.8);
      expect(user.getModelEntitlementUsage()).toMatchObject({ remainingUsd: 0 });

      const refused = await user.consumeModelRequest(MODEL_CONFIG, "approved-model")
          .then(() => null, (error: unknown) => error);
      expect(isModelEntitlementRefusal(refused)).toBe(true);
      expect((refused as Error).message).toMatch(/spending allowance/i);
      // A helper request spends money too, so an exhausted allowance stops it as well, even
      // though it is never charged against the daily count.
      await expect(user.consumeModelRequest(MODEL_CONFIG, undefined, false)).rejects.toThrow();
      // The daily cap was nowhere near reached: the allowance alone stopped the account.
      expect(user.getModelEntitlementUsage()).toMatchObject({ used: 2, remaining: 98 });
    });
  });

  it("leaves spend uncapped where no allowance is set, and ignores nonsense costs", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-uncapped-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.storage.aiModels.put(storedModel("approved-model"));
      user.storage.modelEntitlement.put(
          { allowedModelIds: ["approved-model"], dailyCallLimit: 10, spendLimitUsd: null });
      user.recordModelSpend(1000);
      expect(user.getModelEntitlementUsage())
          .toMatchObject({ spentUsd: 1000, spendLimitUsd: null, remainingUsd: null });
      await user.consumeModelRequest(MODEL_CONFIG, "approved-model");

      // A caller recording a cost has already incurred it, so this never throws; a figure that
      // is not a positive number is simply not counted.
      const before = user.getModelEntitlementUsage().spentUsd;
      for (const bad of [0, -5, Number.NaN, Infinity]) user.recordModelSpend(bad);
      expect(user.getModelEntitlementUsage().spentUsd).toBe(before);
    });
  });
});

describe("token totals", () => {
  it("counts each request's tokens, and ignores figures that are not counts", async () => {
    const stub = env.TEST_USER.getByName(`entitlement-tokens-${crypto.randomUUID()}`);
    await inEntitled(stub, async user => {
      user.recordModelTokens({ input: 10, output: 5, cacheRead: 4 });
      user.recordModelTokens({ input: 1.6, output: 0, cacheRead: -3 });
      // Rounded, never negative, and every call is one request however it was reported.
      expect(user.getModelEntitlementUsage()).toMatchObject({
        inputTokens: 12, outputTokens: 5, cacheReadTokens: 4, requests: 2,
      });

      for (const bad of [Number.NaN, Infinity]) {
        user.recordModelTokens({ input: bad, output: bad, cacheRead: bad });
      }
      expect(user.getModelEntitlementUsage())
          .toMatchObject({ inputTokens: 12, outputTokens: 5, requests: 4 });
    });
  });
});
