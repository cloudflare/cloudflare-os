import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  SUGGESTED_MODELS, type GatewayModel, type GatewayModelCapabilities,
  type GatewayModelSettings,
} from "@gadgets/workshop-shared/api";
import {
  WEB_SEARCH_IN_MODEL, WEB_SEARCH_PROVIDER_SETTING, WEB_SEARCH_VENDOR_ID,
} from "@gadgets/workshop-shared/web-search-gatekeeper";
import type { AdminSettingActor } from "../src/admin-access.js";
import { parseAdminConfig } from "../src/admin-config.js";
import type { AdminConfig } from "../src/storage-schema/admin-settings-storage.js";
import { AdminSettings } from "../src/admin-settings.js";
import type { UserDirectoryDurableObject } from "../src/user-directory.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER_DIRECTORY: DurableObjectNamespace<UserDirectoryDurableObject>;
  }
}

const GATEWAY = {
  CF_AI_GATEWAY: "platform-gateway",
  CF_AI_GATEWAY_ACCOUNT_ID: "account-id",
  CF_AI_GATEWAY_API_TOKEN: "gateway-token",
  CF_AI_GATEWAY_PROVIDERS: "anthropic,cloudflare",
};
const NOT_GATEWAY = "This deployment does not provide models through AI Gateway.";
const ADDED: GatewayModel =
    { provider: "anthropic", id: "claude-test", name: "Claude Test", contextWindow: 500000 };
// Who makes every change in this suite, as the audit log records it.
const ACTOR: AdminSettingActor =
    { admin: "admin", sessionId: "admin-settings-models", via: "api", method: "addGatewayModel" };

let counter = 0;

/**
 * An AdminSettings over fresh storage, with `vars` as its environment. The pool binds no
 * AdminSettings namespace, so it is constructed on the state of an unrelated Durable Object: all
 * it needs from one is storage of its own. Its KV mirror is `mirror`, written through `put`, and its
 * audit log accepts every record.
 */
function adminSettings(vars: object = GATEWAY, name = `admin-settings-models-${++counter}`) {
  const stub = env.TEST_USER_DIRECTORY.getByName(name);
  const mirror = { current: null as string | null, fail: false };
  const put = vi.fn(async (_key: string, value: string) => {
    if (mirror.fail) throw new Error("KV unavailable");
    mirror.current = value;
  });
  const settingsEnv = { ...vars, BLUEPRINTS: { put, get: async () => null } };
  const audits = { getByName: () => ({ append: async () => {} }) };
  // Calls run inside the Durable Object, where its storage is reachable.
  const inDo = <T>(f: (admin: AdminSettings) => T | Promise<T>) => runInDurableObject(
      stub, (_host, state) => {
        const admin = new AdminSettings(state, settingsEnv as unknown as Cloudflare.Env);
        Object.assign(admin, { audits });
        return f(admin);
      });
  const stored = (): Promise<Pick<AdminConfig, "modelModes" | "addedModels">> =>
      inDo(admin => {
        let { modelModes, addedModels } = admin.getAdminConfig();
        return { modelModes, addedModels };
      });
  const settings = (): Promise<AdminConfig["modelSettings"]> =>
      inDo(admin => admin.getAdminConfig().modelSettings);
  const order = (): Promise<Pick<AdminConfig, "providerOrder" | "modelOrder">> =>
      inDo(admin => {
        let { providerOrder, modelOrder } = admin.getAdminConfig();
        return { providerOrder, modelOrder };
      });
  return { inDo, stored, settings, order, put, mirror, name };
}

describe("AdminSettings gateway model modes", () => {
  it("stores an override, and mirrors it to KV", async () => {
    const { inDo, stored, put, mirror } = adminSettings();
    await inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "disabled", ACTOR));
    expect(await stored()).toEqual(
        { modelModes: { "claude-fable-5-2": "disabled" }, addedModels: [] });
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toBe(".adminConfig");
    expect(parseAdminConfig(mirror.current).modelModes).toEqual({ "claude-fable-5-2": "disabled" });
  });

  it("forgets the override when a model is set to its default mode", async () => {
    const { inDo, stored } = adminSettings();
    // Enabled by default.
    await inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR));
    await inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "enabled", ACTOR));
    expect((await stored()).modelModes).toEqual({});

    // Hidden by default: enabling it is the override, and hiding it again is not one.
    await inDo(admin => admin.setGatewayModelMode("claude-opus-5", "enabled", ACTOR));
    expect((await stored()).modelModes).toEqual({ "claude-opus-5": "enabled" });
    await inDo(admin => admin.setGatewayModelMode("claude-opus-5", "hidden", ACTOR));
    expect((await stored()).modelModes).toEqual({});
  });

  it("refuses an ID that is not a gateway model, leaving storage and the mirror alone", async () => {
    const { inDo, stored, put } = adminSettings();
    await inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR));
    put.mockClear();

    // The second is a suggested model of a provider this gateway does not enable.
    for (let id of ["claude-fable-9", "gpt-6-luna", "constructor"]) {
      await expect(inDo(admin => admin.setGatewayModelMode(id, "disabled", ACTOR)))
          .rejects.toThrow(`No such model: ${id}`);
    }
    expect((await stored()).modelModes).toEqual({ "claude-fable-5-2": "hidden" });
    expect(put).not.toHaveBeenCalled();
  });

  it("gives a model whose ID is __proto__ a mode of its own", async () => {
    const { inDo, stored, mirror } = adminSettings();
    await inDo(admin => admin.addGatewayModel({ ...ADDED, id: "__proto__" }, ACTOR));
    await inDo(admin => admin.setGatewayModelMode("__proto__", "disabled", ACTOR));

    const { modelModes } = await stored();
    expect(Object.entries(modelModes)).toEqual([["__proto__", "disabled"]]);
    expect(Object.entries(parseAdminConfig(mirror.current).modelModes))
        .toEqual([["__proto__", "disabled"]]);
    const view = await inDo(admin => admin.getSettings("admin"));
    expect(view.gatewayModels!.models.find(model => model.id === "__proto__")?.mode)
        .toBe("disabled");

    await inDo(admin => admin.setGatewayModelMode("__proto__", "enabled", ACTOR));
    expect(Object.entries((await stored()).modelModes)).toEqual([]);
  });
});

describe("AdminSettings added gateway models", () => {
  it("stores a well-formed model from its own fields, trimmed", async () => {
    const { inDo, stored, mirror } = adminSettings();
    await inDo(admin => admin.addGatewayModel({
      provider: "cloudflare", id: " @cf/test/added ", name: " Added ", contextWindow: 100000,
      outputLimit: 8000, apiToken: "smuggled",
    } as GatewayModel, ACTOR));
    const clean = [{
      provider: "cloudflare", id: "@cf/test/added", name: "Added", contextWindow: 100000,
      outputLimit: 8000,
    }];
    expect((await stored()).addedModels).toStrictEqual(clean);
    // Reading the config back sanitizes it again, so only the raw write shows what was stored.
    expect(JSON.parse(mirror.current!).addedModels).toStrictEqual(clean);
  });

  // A mode outlives its model when the catalog drops a model an admin had changed.
  it("starts a model in its default mode whatever mode its ID was left in", async () => {
    const { inDo, stored } = adminSettings();
    await inDo(admin => admin.updateAdminConfig(
        { modelModes: { "claude-test": "disabled", "claude-fable-5-2": "hidden" } }, ACTOR));
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    expect(await stored()).toEqual(
        { modelModes: { "claude-fable-5-2": "hidden" }, addedModels: [ADDED] });
  });

  it.each([
    ["an empty ID", { ...ADDED, id: " " }],
    ["an over-long name", { ...ADDED, name: "x".repeat(201) }],
    ["a fractional context window", { ...ADDED, contextWindow: 1.5 }],
    ["a non-positive output limit", { ...ADDED, outputLimit: 0 }],
    ["an unknown provider", { ...ADDED, provider: "mistral" }],
  ])("refuses %s as malformed", async (_, model) => {
    const { inDo, stored, put } = adminSettings();
    await expect(inDo(admin => admin.addGatewayModel(model as GatewayModel, ACTOR)))
        .rejects.toThrow("Invalid model:");
    expect((await stored()).addedModels).toEqual([]);
    expect(put).not.toHaveBeenCalled();
  });

  it.each([
    ["a provider AI Gateway does not serve", { ...ADDED, provider: "ollama" as const },
      'Provider "ollama" is not served through AI Gateway.'],
    ["a provider this gateway does not enable", { ...ADDED, provider: "openai" as const },
      'Provider "openai" is not enabled on this deployment.'],
    ["a suggested model's ID", { ...ADDED, id: "claude-opus-5-5" },
      '"claude-opus-5-5" is already a suggested model.'],
    ["the ID of a suggested model on a provider that is not enabled",
      { ...ADDED, id: "gpt-6-luna" }, '"gpt-6-luna" is already a suggested model.'],
  ])("refuses %s", async (_, model, message) => {
    const { inDo, stored, put } = adminSettings();
    await expect(inDo(admin => admin.addGatewayModel(model, ACTOR))).rejects.toThrow(message);
    expect((await stored()).addedModels).toEqual([]);
    expect(put).not.toHaveBeenCalled();
  });

  // A response is reserved out of the window: the model's output limit, or the 32,768 tokens of
  // Workers AI for a Cloudflare model that gives none.
  const TINY: GatewayModel =
      { provider: "cloudflare", id: "@cf/test/tiny", name: "Tiny", contextWindow: 32768 };

  it.each<[string, GatewayModel, number]>([
    ["an output limit that fills its window", { ...ADDED, contextWindow: 8000, outputLimit: 8000 },
      8000],
    ["an output limit over its window", { ...ADDED, contextWindow: 8000, outputLimit: 9000 }, 9000],
    ["a window that the Workers AI reservation fills", TINY, 32768],
  ])("refuses a model with %s, which leaves a prompt no room", async (_, model, reserved) => {
    const { inDo, stored, put } = adminSettings();
    await expect(inDo(admin => admin.addGatewayModel(model, ACTOR))).rejects.toThrow(
        `The "${model.name}" model's context window leaves no room for a prompt: ${reserved} ` +
        "tokens of it are reserved for the response. Give the model an output limit under its " +
        "context window.");
    expect((await stored()).addedModels).toEqual([]);
    expect(put).not.toHaveBeenCalled();
  });

  it("adds a model whose reservation leaves a prompt a token", async () => {
    const { inDo, stored } = adminSettings();
    const models = [
      { ...ADDED, contextWindow: 8000, outputLimit: 7999 },
      { ...TINY, outputLimit: 32767 },
    ];
    for (let model of models) await inDo(admin => admin.addGatewayModel(model, ACTOR));
    expect((await stored()).addedModels).toEqual(models);
  });

  it("refuses an ID that an added model already has, under any provider", async () => {
    const { inDo, stored } = adminSettings();
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    for (let model of [ADDED, { ...ADDED, provider: "cloudflare" as const, id: " claude-test " }]) {
      await expect(inDo(admin => admin.addGatewayModel(model, ACTOR)))
          .rejects.toThrow('"claude-test" is already an added model.');
    }
    expect((await stored()).addedModels).toEqual([ADDED]);
  });

  // The stored model is out of the table while its provider is not enabled, and comes back with
  // the provider, so its ID is not free in the meantime.
  it("refuses the ID of an added model whose provider is not enabled", async () => {
    const { inDo, stored } = adminSettings();
    const parked = { ...ADDED, provider: "openai" as const };
    await inDo(admin => admin.updateAdminConfig({ addedModels: [parked] }, ACTOR));
    const view = await inDo(admin => admin.getSettings("admin"));
    expect(view.gatewayModels!.models.map(model => model.id)).not.toContain("claude-test");

    await expect(inDo(admin => admin.addGatewayModel(ADDED, ACTOR)))
        .rejects.toThrow('"claude-test" is already an added model.');
    expect((await stored()).addedModels).toEqual([parked]);
  });

  // Each mutation waits on the KV write of the one before it, so a check made ahead of the
  // mutation would pass for both.
  it("adds a model once when two calls race", async () => {
    const { inDo, stored } = adminSettings();
    const results = await inDo(admin => Promise.allSettled(
        [admin.addGatewayModel(ADDED, ACTOR),
         admin.addGatewayModel({ ...ADDED, name: "Second" }, ACTOR)]));
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect((await stored()).addedModels).toEqual([ADDED]);
  });

  it("keeps the model out of storage when the mirror write fails", async () => {
    const { inDo, stored, mirror } = adminSettings();
    mirror.fail = true;
    await expect(inDo(admin => admin.addGatewayModel(ADDED, ACTOR)))
        .rejects.toThrow("KV unavailable");
    expect((await stored()).addedModels).toEqual([]);
  });

  it("removes an added model along with its mode", async () => {
    const { inDo, stored } = adminSettings();
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    await inDo(admin => admin.addGatewayModel({ ...ADDED, id: "claude-test-2" }, ACTOR));
    await inDo(admin => admin.setGatewayModelMode("claude-test", "disabled", ACTOR));
    await inDo(admin => admin.setGatewayModelMode("claude-test-2", "hidden", ACTOR));
    await inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR));

    await inDo(admin => admin.removeGatewayModel("claude-test", ACTOR));
    expect(await stored()).toEqual({
      modelModes: { "claude-test-2": "hidden", "claude-fable-5-2": "hidden" },
      addedModels: [{ ...ADDED, id: "claude-test-2" }],
    });

    // Its ID is free again, in the default mode.
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    const view = await inDo(admin => admin.getSettings("admin"));
    expect(view.gatewayModels!.models.find(model => model.id === "claude-test"))
        .toMatchObject({ mode: "enabled", added: true });
  });

  // A mode set for a model that a queued removal is about to drop would otherwise outlive it.
  it("refuses a mode for a model whose removal is ahead of it", async () => {
    const { inDo, stored } = adminSettings();
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    const results = await inDo(admin => Promise.allSettled([
      admin.removeGatewayModel("claude-test", ACTOR),
      admin.setGatewayModelMode("claude-test", "disabled", ACTOR),
    ]));
    expect(results.map(result => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(await stored()).toEqual({ modelModes: {}, addedModels: [] });
  });

  it("refuses to remove a model that was not added", async () => {
    const { inDo, stored, put } = adminSettings();
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    put.mockClear();
    for (let id of ["claude-test-2", "claude-fable-5-2"]) {
      await expect(inDo(admin => admin.removeGatewayModel(id, ACTOR)))
          .rejects.toThrow(`No such added model: ${id}`);
    }
    expect((await stored()).addedModels).toEqual([ADDED]);
    expect(put).not.toHaveBeenCalled();
  });

  // Reachable when the catalog gains an ID that was added earlier: the catalog's model takes the
  // ID over, and with it the stored mode.
  it("keeps a suggested model's mode when removing an added model it shadows", async () => {
    const { inDo, stored } = adminSettings();
    await inDo(admin => admin.updateAdminConfig({
      addedModels: [{ ...ADDED, id: "claude-fable-5-2" }],
      modelModes: { "claude-fable-5-2": "disabled" },
    }, ACTOR));
    await inDo(admin => admin.removeGatewayModel("claude-fable-5-2", ACTOR));
    expect(await stored()).toEqual(
        { modelModes: { "claude-fable-5-2": "disabled" }, addedModels: [] });
  });
});

// Whether users may add their own models, as stored and as the admin panel is shown it.
const userModels = (inDo: ReturnType<typeof adminSettings>["inDo"]) => inDo(async admin => ({
  stored: admin.getAdminConfig().userModelsEnabled,
  view: (await admin.getSettings("admin")).gatewayModels!.userModelsEnabled,
}));

describe("AdminSettings users' own models", () => {
  it("allows them until turned off, storing and mirroring each change", async () => {
    const { inDo, put, mirror } = adminSettings();
    expect(await userModels(inDo)).toEqual({ stored: true, view: true });

    await inDo(admin => admin.setUserModelsEnabled(false, ACTOR));
    expect(await userModels(inDo)).toEqual({ stored: false, view: false });
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toBe(".adminConfig");
    expect(JSON.parse(mirror.current!).userModelsEnabled).toBe(false);

    await inDo(admin => admin.setUserModelsEnabled(true, ACTOR));
    expect(await userModels(inDo)).toEqual({ stored: true, view: true });
    expect(JSON.parse(mirror.current!).userModelsEnabled).toBe(true);
  });

  it("leaves the gateway's models and their modes alone", async () => {
    const { inDo, stored } = adminSettings();
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    await inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "disabled", ACTOR));
    const before = await inDo(admin => admin.getSettings("admin"));

    await inDo(admin => admin.setUserModelsEnabled(false, ACTOR));
    expect(await stored()).toEqual(
        { modelModes: { "claude-fable-5-2": "disabled" }, addedModels: [ADDED] });
    const after = await inDo(admin => admin.getSettings("admin"));
    expect(after.gatewayModels).toEqual({ ...before.gatewayModels, userModelsEnabled: false });
  });
});

// Whether the admin UI may suggest models from models.dev, as stored and as the admin panel is
// shown it.
const suggestions = (inDo: ReturnType<typeof adminSettings>["inDo"]) => inDo(async admin => ({
  stored: admin.getAdminConfig().modelsDevSuggestions,
  view: (await admin.getSettings("admin")).gatewayModels!.modelsDevSuggestions,
}));

describe("AdminSettings models.dev suggestions", () => {
  it("are off until turned on, storing and mirroring each change", async () => {
    const { inDo, put, mirror } = adminSettings();
    expect(await suggestions(inDo)).toEqual({ stored: false, view: false });

    await inDo(admin => admin.setModelsDevSuggestions(true, ACTOR));
    expect(await suggestions(inDo)).toEqual({ stored: true, view: true });
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toBe(".adminConfig");
    expect(JSON.parse(mirror.current!).modelsDevSuggestions).toBe(true);

    await inDo(admin => admin.setModelsDevSuggestions(false, ACTOR));
    expect(await suggestions(inDo)).toEqual({ stored: false, view: false });
    expect(JSON.parse(mirror.current!).modelsDevSuggestions).toBe(false);
  });

  it("leave the gateway's models, their modes and users' own models alone", async () => {
    const { inDo, stored } = adminSettings();
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    await inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "disabled", ACTOR));
    await inDo(admin => admin.setUserModelsEnabled(false, ACTOR));
    const before = await inDo(admin => admin.getSettings("admin"));

    await inDo(admin => admin.setModelsDevSuggestions(true, ACTOR));
    expect(await stored()).toEqual(
        { modelModes: { "claude-fable-5-2": "disabled" }, addedModels: [ADDED] });
    const after = await inDo(admin => admin.getSettings("admin"));
    expect(after.gatewayModels).toEqual({ ...before.gatewayModels, modelsDevSuggestions: true });
  });
});

describe("AdminSettings.getSettings gateway models", () => {
  it("lists every gateway model in its mode, and the providers a model may be added under",
      async () => {
    // ollama is enabled here, but AI Gateway does not serve it.
    const { inDo } = adminSettings({ ...GATEWAY, CF_AI_GATEWAY_PROVIDERS: "anthropic,ollama" });
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    await inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "disabled", ACTOR));

    const { gatewayModels } = await inDo(admin => admin.getSettings("admin"));
    expect(gatewayModels!.providers).toEqual(["anthropic"]);
    const byId = new Map(gatewayModels!.models.map(model => [model.id, model]));
    expect(byId.get("claude-fable-5-2")).toMatchObject(
        { provider: "anthropic", mode: "disabled", defaultMode: "enabled", added: false });
    expect(byId.get("claude-opus-5")).toMatchObject({ mode: "hidden", defaultMode: "hidden" });
    expect(byId.get("claude-test")).toStrictEqual({
      ...ADDED, mode: "enabled", defaultMode: "enabled", added: true,
      reasoningLevels: ["off", "minimal", "low", "medium", "high"], builtInReasoning: null,
      builtInCompactionInputBudget: 500000, maxCompactionInputBudget: 500000,
      runtimeKnown: false,
    });
    expect(gatewayModels!.models.at(-1)!.id).toBe("claude-test");
    expect(gatewayModels!.defaultReasoning).toBeNull();
  });

  it("gives each model its reasoning levels, its compaction budgets and its settings",
      async () => {
    const { inDo } = adminSettings(
        { ...GATEWAY, CF_AI_GATEWAY_PROVIDERS: "anthropic,openai,cloudflare" });
    const workersAi: GatewayModel = {
      provider: "cloudflare", id: "@cf/test/added", name: "Added", contextWindow: 100000,
      outputLimit: 8000,
    };
    await inDo(admin => admin.addGatewayModel(workersAi, ACTOR));
    await inDo(admin => admin.setGatewayModelSettings(
        "gpt-6-sol", { reasoning: "xhigh", compactionInputBudget: 500000 }, ACTOR));
    await inDo(admin => admin.setDefaultReasoning("medium", ACTOR));

    const { gatewayModels } = await inDo(admin => admin.getSettings("admin"));
    expect(gatewayModels!.defaultReasoning).toBe("medium");
    const view = (id: string) => {
      const { reasoningLevels, builtInCompactionInputBudget, maxCompactionInputBudget,
          runtimeKnown, settings } = gatewayModels!.models.find(model => model.id === id)!;
      return { reasoningLevels, builtInCompactionInputBudget, maxCompactionInputBudget,
          runtimeKnown, settings };
    };
    // The one built-in budget below what the window leaves: 1,050,000 less a 128,000 response.
    expect(view("gpt-6-sol")).toStrictEqual({
      reasoningLevels: ["off", "low", "medium", "high", "xhigh", "max"],
      builtInCompactionInputBudget: 272000, maxCompactionInputBudget: 922000,
      runtimeKnown: true, settings: { reasoning: "xhigh", compactionInputBudget: 500000 },
    });
    // The deployment's default is no setting of a model's own.
    expect(view("claude-opus-5-5")).toStrictEqual({
      reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
      builtInCompactionInputBudget: 1000000, maxCompactionInputBudget: 1000000,
      runtimeKnown: true, settings: undefined,
    });
    // Workers AI charges the response to the window: 262,144 less 32,768.
    expect(view("@cf/zai-org/glm-5.2")).toStrictEqual({
      reasoningLevels: ["off", "high", "max"],
      builtInCompactionInputBudget: 229376, maxCompactionInputBudget: 229376,
      runtimeKnown: true, settings: undefined,
    });
    // An added model's limits are its own, and the runtime takes it for one that does no
    // reasoning.
    expect(view("@cf/test/added")).toStrictEqual({
      reasoningLevels: [],
      builtInCompactionInputBudget: 92000, maxCompactionInputBudget: 92000,
      runtimeKnown: false, settings: undefined,
    });
    expect(gatewayModels!.models.find(model => model.id === "claude-opus-5-5"))
        .not.toHaveProperty("settings");
  });

  it("says what each model is asked for while no reasoning level is set", async () => {
    const { inDo } = adminSettings(
        { ...GATEWAY, CF_AI_GATEWAY_PROVIDERS: "anthropic,openai,cloudflare" });
    await inDo(admin => admin.addGatewayModel({ ...ADDED, behavesLike: "claude-opus-5-5" }, ACTOR));
    await inDo(admin => admin.addGatewayModel({ ...ADDED, id: "claude-plain" }, ACTOR));
    // Neither a level of the model's own nor the deployment's default is its built-in request.
    await inDo(admin =>
        admin.setGatewayModelSettings("claude-opus-5-5", { reasoning: "low" }, ACTOR));
    await inDo(admin => admin.setDefaultReasoning("high", ACTOR));

    const { models } = (await inDo(admin => admin.getSettings("admin"))).gatewayModels!;
    const builtIn = (id: string) => models.find(model => model.id === id)!.builtInReasoning;
    // The model decides.
    expect(builtIn("claude-opus-5-5")).toBe("adaptive");
    expect(builtIn("claude-sonnet-5")).toBe("adaptive");
    // An added model takes the answer of the model it behaves like, and has none without one.
    expect(builtIn("claude-test")).toBe("adaptive");
    expect(builtIn("claude-plain")).toBeNull();
    expect(builtIn("claude-haiku-4-5")).toBeNull();
    expect(builtIn("gpt-6-sol")).toBe("medium");
    expect(builtIn("@cf/zai-org/glm-5.2")).toBeNull();
  });

  it("lists the providers in catalog order", async () => {
    const { inDo } = adminSettings({ ...GATEWAY, CF_AI_GATEWAY_PROVIDERS: "openai,anthropic" });
    const { gatewayModels } = await inDo(admin => admin.getSettings("admin"));
    const providers = [...new Set(gatewayModels!.models.map(model => model.provider))];
    expect(providers).toHaveLength(2);
    expect(gatewayModels!.providers).toEqual(providers);
  });

  it("omits them when the gateway's environment is unusable, rather than failing", async () => {
    // No transport: the gateway config's constructor throws.
    const { inDo } = adminSettings({ ...GATEWAY, CF_AI_GATEWAY_API_TOKEN: undefined });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const view = await inDo(admin => admin.getSettings("admin"));
    const events = logged.mock.calls.map(([entry]) => (entry as { event?: unknown })?.event);
    logged.mockRestore();
    expect(view.gatewayModels).toBeUndefined();
    expect(view.signupsEnabled).toBe(true);
    expect(events).toEqual(["gateway.models.read.failed"]);
    await expect(inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR)))
        .rejects.toThrow("AI Gateway mode needs a transport");
  });
});

describe("AdminSettings gateway model settings", () => {
  const OPUS = "claude-opus-5-5";

  it("stores a model's settings, and mirrors them to KV", async () => {
    const { inDo, settings, put, mirror } = adminSettings();
    await inDo(admin => admin.setGatewayModelSettings(
        OPUS, { reasoning: "low", compactionInputBudget: 300000 }, ACTOR));
    const stored = { [OPUS]: { reasoning: "low", compactionInputBudget: 300000 } };
    expect(await settings()).toStrictEqual(stored);
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toBe(".adminConfig");
    expect(JSON.parse(mirror.current!).modelSettings).toStrictEqual(stored);
  });

  it("stores no web search setting for a model", async () => {
    const { inDo, settings } = adminSettings({ ...GATEWAY, CF_AI_GATEWAY_PROVIDERS: "anthropic" });
    const sent = { reasoning: "low", webSearch: true } as GatewayModelSettings;
    await inDo(admin => admin.setGatewayModelSettings(OPUS, sent, ACTOR));
    expect(await settings()).toStrictEqual({ [OPUS]: { reasoning: "low" } });
  });

  it("stores the models Auto Router may pick, trimmed and once each, for its model alone",
      async () => {
    const AUTO = "cloudflare/auto";
    const { inDo, settings } = adminSettings(
        { ...GATEWAY, CF_AI_GATEWAY_PROVIDERS: "anthropic,openai,cloudflare-auto-router" });
    await inDo(admin => admin.setGatewayModelSettings(
        AUTO, { allowedModels: [" anthropic/* ", "openai/gpt-6-luna", "anthropic/*"] }, ACTOR));
    const stored = { [AUTO]: { allowedModels: ["anthropic/*", "openai/gpt-6-luna"] } };
    expect(await settings()).toStrictEqual(stored);

    const refused = async (modelId: string, allowedModels: string[], message: string) => {
      await expect(inDo(admin => admin.setGatewayModelSettings(modelId, { allowedModels }, ACTOR)))
          .rejects.toThrow(message);
    };
    await refused(OPUS, ["anthropic/*"],
        "Only the Auto Router model takes a list of allowed models.");
    await refused(AUTO, [], "List at least one model for Auto Router to pick from");
    await refused(AUTO, ["anthropic/*", "claude opus"],
        '"claude opus" is not a gateway model name');
    await refused(AUTO, ["anthropic"], '"anthropic" is not a gateway model name');
    await refused(AUTO, ["anthropic/claude,openai/gpt"], 'is not a gateway model name');
    // Nor may the list reach a provider the Models tab doesn't show, whether the gateway's
    // Auto Router serves it (xAI) or the deployment merely has it off (Workers AI).
    await refused(AUTO, ["anthropic/*", "xai/grok-4.7"], '"xai/grok-4.7" names a provider this ' +
        "deployment hasn't turned on, and Auto Router picks only among those that are on: " +
        "anthropic/…, openai/….");
    await refused(AUTO, ["@cf/*/*"],
        '"@cf/*/*" names a provider this deployment hasn\'t turned on');
    expect(await settings()).toStrictEqual(stored);

    // The list is unset like any other setting: by a write without it.
    await inDo(admin => admin.setGatewayModelSettings(AUTO, {}, ACTOR));
    expect(await settings()).toStrictEqual({});
  });

  it("keeps a stored name whose provider was turned off, so other settings still save",
      async () => {
    const AUTO = "cloudflare/auto";
    const { inDo, settings } = adminSettings(
        { ...GATEWAY, CF_AI_GATEWAY_PROVIDERS: "anthropic,cloudflare-auto-router" });
    await inDo(admin => admin.setGatewayProviderEnabled("openai", true, ACTOR));
    const listed = ["anthropic/*", "openai/*"];
    await inDo(admin => admin.setGatewayModelSettings(AUTO, { allowedModels: listed }, ACTOR));
    await inDo(admin => admin.setGatewayProviderEnabled("openai", false, ACTOR));

    // The UI sends the whole of the settings on each change, the stored list included.
    await inDo(admin => admin.setGatewayModelSettings(
        AUTO, { allowedModels: listed, compactionInputBudget: 50000 }, ACTOR));
    expect(await settings())
        .toStrictEqual({ [AUTO]: { allowedModels: listed, compactionInputBudget: 50000 } });
    // A new name of the provider that is off is still refused.
    await expect(inDo(admin => admin.setGatewayModelSettings(
        AUTO, { allowedModels: [...listed, "openai/gpt-6-luna"] }, ACTOR)))
        .rejects.toThrow('"openai/gpt-6-luna" names a provider this deployment hasn\'t turned on');
  });

  it("replaces a model's settings whole, and forgets them once empty", async () => {
    const { inDo, settings, mirror } = adminSettings();
    await inDo(admin => admin.setGatewayModelSettings(
        OPUS, { reasoning: "low", compactionInputBudget: 300000 }, ACTOR));
    await inDo(admin =>
        admin.setGatewayModelSettings("claude-fable-5-2", { reasoning: "max" }, ACTOR));

    // The budget is not carried over.
    await inDo(admin => admin.setGatewayModelSettings(OPUS, { reasoning: "high" }, ACTOR));
    expect(await settings()).toStrictEqual(
        { "claude-fable-5-2": { reasoning: "max" }, [OPUS]: { reasoning: "high" } });

    await inDo(admin => admin.setGatewayModelSettings(OPUS, {}, ACTOR));
    expect(await settings()).toStrictEqual({ "claude-fable-5-2": { reasoning: "max" } });
    expect(JSON.parse(mirror.current!).modelSettings)
        .toStrictEqual({ "claude-fable-5-2": { reasoning: "max" } });
  });

  // A request clamps the level to one the model has: Opus 5.5 can't stop thinking.
  it("stores a level the model does not have", async () => {
    const { inDo, settings } = adminSettings();
    await inDo(admin => admin.setGatewayModelSettings(OPUS, { reasoning: "off" }, ACTOR));
    expect(await settings()).toStrictEqual({ [OPUS]: { reasoning: "off" } });
  });

  it("accepts a compaction budget up to the room the model's window leaves", async () => {
    const { inDo, settings } = adminSettings();
    await inDo(admin => admin.setGatewayModelSettings(OPUS, { compactionInputBudget: 1 }, ACTOR));
    await inDo(admin => admin.setGatewayModelSettings(
        "@cf/zai-org/glm-5.2", { compactionInputBudget: 229376 }, ACTOR));
    expect(await settings()).toStrictEqual({
      [OPUS]: { compactionInputBudget: 1 },
      "@cf/zai-org/glm-5.2": { compactionInputBudget: 229376 },
    });
  });

  it.each([
    ["one over the room the window leaves", "@cf/zai-org/glm-5.2", 229377,
      'The compaction budget of the "GLM 5.2 (Workers AI)" model must be a whole number of ' +
      "tokens from 1 to 229376."],
    ["zero", OPUS, 0, 'The compaction budget of the "Claude Opus 5.5" model must be a whole ' +
      "number of tokens from 1 to 1000000."],
    ["a negative one", OPUS, -1, "must be a whole number of tokens from 1 to 1000000."],
    ["a fractional one", OPUS, 1000.5, "must be a whole number of tokens from 1 to 1000000."],
    ["one that is not a number", OPUS, NaN, "must be a whole number of tokens from 1 to 1000000."],
  ])("refuses a compaction budget of %s, leaving storage and the mirror alone",
      async (_, id, compactionInputBudget, message) => {
    const { inDo, settings, put } = adminSettings();
    await inDo(admin => admin.setGatewayModelSettings(id, { reasoning: "low" }, ACTOR));
    put.mockClear();
    await expect(inDo(admin => admin.setGatewayModelSettings(
        id, { reasoning: "high", compactionInputBudget }, ACTOR))).rejects.toThrow(message);
    expect(await settings()).toStrictEqual({ [id]: { reasoning: "low" } });
    expect(put).not.toHaveBeenCalled();
  });

  // Workers AI reserves 32,768 tokens for the response, which is more than this window. Such a
  // model can't be added, so this is one that was stored.
  it("refuses any compaction budget for a model whose window leaves no room", async () => {
    const { inDo, settings } = adminSettings();
    await inDo(admin => admin.updateAdminConfig({ addedModels: [
      { provider: "cloudflare", id: "@cf/test/tiny", name: "Tiny", contextWindow: 1000 },
    ] }, ACTOR));
    await expect(inDo(admin => admin.setGatewayModelSettings(
        "@cf/test/tiny", { compactionInputBudget: 1 }, ACTOR))).rejects.toThrow(
        'The "Tiny" model\'s context window leaves no room for a compaction budget.');
    // Its level can still be set.
    await inDo(admin =>
        admin.setGatewayModelSettings("@cf/test/tiny", { reasoning: "high" }, ACTOR));
    expect(await settings()).toStrictEqual({ "@cf/test/tiny": { reasoning: "high" } });
  });

  it("refuses an ID that is not a gateway model", async () => {
    const { inDo, settings, put } = adminSettings();
    // The second is a suggested model of a provider this gateway does not enable.
    for (let id of ["claude-fable-9", "gpt-6-luna", "constructor"]) {
      await expect(inDo(admin => admin.setGatewayModelSettings(id, { reasoning: "low" }, ACTOR)))
          .rejects.toThrow(`No such model: ${id}`);
    }
    expect(await settings()).toStrictEqual({});
    expect(put).not.toHaveBeenCalled();
  });

  it("gives a model whose ID is __proto__ settings of its own", async () => {
    const { inDo, settings, mirror } = adminSettings();
    await inDo(admin => admin.addGatewayModel({ ...ADDED, id: "__proto__" }, ACTOR));
    await inDo(admin => admin.setGatewayModelSettings("__proto__", { reasoning: "low" }, ACTOR));
    expect(Object.entries(await settings())).toEqual([["__proto__", { reasoning: "low" }]]);
    expect(Object.entries(parseAdminConfig(mirror.current).modelSettings))
        .toEqual([["__proto__", { reasoning: "low" }]]);
    const view = await inDo(admin => admin.getSettings("admin"));
    expect(view.gatewayModels!.models.find(model => model.id === "__proto__")?.settings)
        .toStrictEqual({ reasoning: "low" });

    await inDo(admin => admin.setGatewayModelSettings("__proto__", {}, ACTOR));
    expect(Object.entries(await settings())).toEqual([]);
  });

  it("removes an added model along with its settings", async () => {
    const { inDo, settings } = adminSettings();
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    await inDo(admin => admin.setGatewayModelSettings("claude-test", { reasoning: "low" }, ACTOR));
    await inDo(admin => admin.setGatewayModelSettings(OPUS, { reasoning: "max" }, ACTOR));

    await inDo(admin => admin.removeGatewayModel("claude-test", ACTOR));
    expect(await settings()).toStrictEqual({ [OPUS]: { reasoning: "max" } });

    // Its ID is free again, with nothing set.
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    const view = await inDo(admin => admin.getSettings("admin"));
    expect(view.gatewayModels!.models.find(model => model.id === "claude-test"))
        .not.toHaveProperty("settings");
  });

  // Settings outlive their model when the catalog drops a model an admin had changed.
  it("starts a model with nothing set whatever its ID was left with", async () => {
    const { inDo, settings } = adminSettings();
    await inDo(admin => admin.updateAdminConfig({
      modelSettings: { "claude-test": { reasoning: "max" }, [OPUS]: { reasoning: "low" } },
    }, ACTOR));
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    expect(await settings()).toStrictEqual({ [OPUS]: { reasoning: "low" } });
  });

  it("keeps a suggested model's settings when removing an added model it shadows", async () => {
    const { inDo, settings } = adminSettings();
    await inDo(admin => admin.updateAdminConfig({
      addedModels: [{ ...ADDED, id: OPUS }],
      modelSettings: { [OPUS]: { reasoning: "low" } },
    }, ACTOR));
    await inDo(admin => admin.removeGatewayModel(OPUS, ACTOR));
    expect(await settings()).toStrictEqual({ [OPUS]: { reasoning: "low" } });
  });

  it("stores the deployment's default reasoning level, and mirrors it to KV", async () => {
    const { inDo, put, mirror } = adminSettings();
    const level = () => inDo(async admin => ({
      stored: admin.getAdminConfig().defaultReasoning,
      view: (await admin.getSettings("admin")).gatewayModels!.defaultReasoning,
    }));
    expect(await level()).toEqual({ stored: null, view: null });

    await inDo(admin => admin.setDefaultReasoning("high", ACTOR));
    expect(await level()).toEqual({ stored: "high", view: "high" });
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toBe(".adminConfig");
    expect(JSON.parse(mirror.current!).defaultReasoning).toBe("high");

    await inDo(admin => admin.setDefaultReasoning(null, ACTOR));
    expect(await level()).toEqual({ stored: null, view: null });
    expect(JSON.parse(mirror.current!).defaultReasoning).toBeNull();
  });
});

describe("AdminSettings added models that behave like another", () => {
  it("stores the model an added model behaves like, trimmed", async () => {
    const { inDo, stored } = adminSettings();
    await inDo(admin =>
        admin.addGatewayModel({ ...ADDED, behavesLike: " claude-opus-5-5 " }, ACTOR));
    expect((await stored()).addedModels)
        .toStrictEqual([{ ...ADDED, behavesLike: "claude-opus-5-5" }]);

    // The runtime has no entry for the model's own ID, so it takes the other model's levels.
    const view = await inDo(admin => admin.getSettings("admin"));
    expect(view.gatewayModels!.models.find(model => model.id === "claude-test")).toMatchObject({
      behavesLike: "claude-opus-5-5", runtimeKnown: false, behavesLikeKnown: true,
      reasoningLevels: ["low", "medium", "high", "xhigh", "max"],
    });
  });

  // As after an upgrade to a runtime that dropped the other model.
  it("reports a stored one the runtime does not know, and nothing for a model with none",
      async () => {
    const { inDo } = adminSettings();
    const plain = { ...ADDED, id: "claude-plain" };
    await inDo(admin => admin.updateAdminConfig(
        { addedModels: [{ ...ADDED, behavesLike: "claude-nope" }, plain] }, ACTOR));
    const { models } = (await inDo(admin => admin.getSettings("admin"))).gatewayModels!;
    expect(models.find(model => model.id === ADDED.id)).toMatchObject({
      behavesLike: "claude-nope", runtimeKnown: false, behavesLikeKnown: false,
      reasoningLevels: ["off", "minimal", "low", "medium", "high"],
    });
    expect(models.find(model => model.id === plain.id)).not.toHaveProperty("behavesLikeKnown");
  });

  it.each([
    ["the runtime does not know", "claude-nope"],
    // A Workers AI model, which this gateway also provides.
    ["of another provider", "@cf/zai-org/glm-5.2"],
    ["named by an inherited key", "constructor"],
  ])("refuses a model %s", async (_, behavesLike) => {
    const { inDo, stored, put } = adminSettings();
    await expect(inDo(admin => admin.addGatewayModel({ ...ADDED, behavesLike }, ACTOR)))
        .rejects.toThrow(`"${behavesLike}" is not a model the runtime knows under provider ` +
            '"anthropic", so "claude-test" can\'t behave like it.');
    expect((await stored()).addedModels).toEqual([]);
    expect(put).not.toHaveBeenCalled();
  });

  it("refuses an over-long one as malformed", async () => {
    const { inDo, stored } = adminSettings();
    await expect(inDo(admin =>
        admin.addGatewayModel({ ...ADDED, behavesLike: "x".repeat(201) }, ACTOR)))
        .rejects.toThrow("Invalid model:");
    expect((await stored()).addedModels).toEqual([]);
  });

  // The runtime's own entry is used, so the claim is unused rather than wrong.
  it("accepts one for a model the runtime knows, and reports that it knows the model",
      async () => {
    const { inDo } = adminSettings();
    await inDo(admin => admin.addGatewayModel(
        { ...ADDED, id: "claude-sonnet-4-5", behavesLike: "claude-opus-5-5" }, ACTOR));
    const view = await inDo(admin => admin.getSettings("admin"));
    expect(view.gatewayModels!.models.find(model => model.id === "claude-sonnet-4-5"))
        .toMatchObject({ behavesLike: "claude-opus-5-5", runtimeKnown: true });
  });
});

// The gateway model with this ID, as the admin panel is shown it.
const shownModel = (view: Awaited<ReturnType<AdminSettings["getSettings"]>>, id: string) =>
    view.gatewayModels!.models.find(model => model.id === id);

describe("AdminSettings added models with stated capabilities", () => {
  it("stores the well-formed part of what an added model is stated to do", async () => {
    const { inDo, stored, mirror } = adminSettings();
    await inDo(admin => admin.addGatewayModel({
      ...ADDED,
      capabilities: { imageInput: false, reasoningLevels: ["max", "low", "low"], strict: true },
    } as GatewayModel, ACTOR));
    // A malformed statement is no reason to refuse the model.
    await inDo(admin => admin.addGatewayModel({
      ...ADDED, id: "claude-plain", capabilities: { imageInput: "no", reasoningLevels: "high" },
    } as unknown as GatewayModel, ACTOR));
    const clean = [
      { ...ADDED, capabilities: { imageInput: false, reasoningLevels: ["low", "max"] } },
      { ...ADDED, id: "claude-plain" },
    ];
    expect((await stored()).addedModels).toStrictEqual(clean);
    // Reading the config back sanitizes it again, so only the raw write shows what was stored.
    expect(JSON.parse(mirror.current!).addedModels).toStrictEqual(clean);
  });

  // The runtime has no entry for either model's own ID.
  it("lists the levels stated for a model, ahead of those of the model it behaves like",
      async () => {
    const { inDo } = adminSettings({ ...GATEWAY, CF_AI_GATEWAY_PROVIDERS: "anthropic,openai" });
    const capabilities: GatewayModelCapabilities = { reasoningLevels: ["low", "max"] };
    await inDo(admin => admin.addGatewayModel(
        { ...ADDED, behavesLike: "claude-opus-5-5", capabilities }, ACTOR));
    await inDo(admin => admin.addGatewayModel({
      ...ADDED, provider: "openai", id: "gpt-test", capabilities: { reasoningLevels: ["off"] },
    }, ACTOR));
    const view = await inDo(admin => admin.getSettings("admin"));
    expect(shownModel(view, "claude-test")).toMatchObject({
      behavesLike: "claude-opus-5-5", capabilities, runtimeKnown: false,
      reasoningLevels: ["low", "max"], builtInReasoning: "adaptive",
    });
    // One stated to do no reasoning has no level to set, and is asked for none.
    expect(shownModel(view, "gpt-test")).toMatchObject({
      capabilities: { reasoningLevels: ["off"] }, runtimeKnown: false, reasoningLevels: [],
      builtInReasoning: null,
    });
  });

  // The runtime's own entry is used, so the statement is unused rather than wrong.
  it("lists the runtime's levels for a model the runtime knows, whatever is stated", async () => {
    const { inDo } = adminSettings();
    const capabilities: GatewayModelCapabilities = { reasoningLevels: ["max"] };
    await inDo(admin => admin.addGatewayModel({ ...ADDED, capabilities }, ACTOR));
    await inDo(admin =>
        admin.addGatewayModel({ ...ADDED, id: "claude-sonnet-4-5", capabilities }, ACTOR));
    const view = await inDo(admin => admin.getSettings("admin"));
    expect(shownModel(view, "claude-test"))
        .toMatchObject({ runtimeKnown: false, reasoningLevels: ["max"] });
    expect(shownModel(view, "claude-sonnet-4-5")).toMatchObject({
      capabilities, runtimeKnown: true,
      reasoningLevels: ["off", "minimal", "low", "medium", "high"],
    });
  });
});

// The providers an admin turned on, as stored and as the admin panel is shown every provider.
const providers = (inDo: ReturnType<typeof adminSettings>["inDo"]) => inDo(async admin => ({
  stored: admin.getAdminConfig().addedProviders,
  view: (await admin.getSettings("admin")).gatewayModels!.providerSettings,
}));

describe("AdminSettings gateway providers", () => {
  const FLOOR = [
    { provider: "cloudflare", enabledBy: "environment" },
    { provider: "anthropic", enabledBy: "environment" },
  ];
  const OPENAI_OFF = { provider: "openai" };
  const OPENAI_ON = { ...OPENAI_OFF, enabledBy: "admin" };
  const GOOGLE_OFF = { provider: "google" };
  const AUTO_OFF = { provider: "cloudflare-auto-router" };

  it("turns a provider on and off, storing and mirroring each change", async () => {
    const { inDo, put, mirror } = adminSettings();
    expect(await providers(inDo)).toStrictEqual(
        { stored: [], view: [AUTO_OFF, ...FLOOR, OPENAI_OFF, GOOGLE_OFF] });

    await inDo(admin => admin.setGatewayProviderEnabled("openai", true, ACTOR));
    expect(await providers(inDo)).toStrictEqual(
        { stored: ["openai"], view: [AUTO_OFF, ...FLOOR, OPENAI_ON, GOOGLE_OFF] });
    expect(put).toHaveBeenCalledTimes(1);
    expect(put.mock.calls[0]![0]).toBe(".adminConfig");
    expect(JSON.parse(mirror.current!).addedProviders).toStrictEqual(["openai"]);
    // Its suggested models are the deployment's, and models can be added under it.
    const on = (await inDo(admin => admin.getSettings("admin"))).gatewayModels!;
    expect(on.providers).toEqual(["cloudflare", "anthropic", "openai"]);
    expect(on.models.find(model => model.id === "gpt-6-sol"))
        .toMatchObject({ provider: "openai", mode: "hidden", defaultMode: "hidden" });
    await inDo(admin =>
        admin.addGatewayModel({ ...ADDED, provider: "openai", id: "gpt-test" }, ACTOR));

    // Once is enough. Reading the config back drops a repeat, so only the raw write shows one.
    await inDo(admin => admin.setGatewayProviderEnabled("openai", true, ACTOR));
    expect(JSON.parse(mirror.current!).addedProviders).toStrictEqual(["openai"]);

    await inDo(admin => admin.setGatewayProviderEnabled("openai", false, ACTOR));
    expect(await providers(inDo)).toStrictEqual(
        { stored: [], view: [AUTO_OFF, ...FLOOR, OPENAI_OFF, GOOGLE_OFF] });
    expect(JSON.parse(mirror.current!).addedProviders).toStrictEqual([]);
    const off = (await inDo(admin => admin.getSettings("admin"))).gatewayModels!;
    expect(off.providers).toEqual(["cloudflare", "anthropic"]);
    expect(off.models.filter(model => model.provider === "openai")).toEqual([]);
  });

  it("keeps the admin's other providers when one is turned off", async () => {
    const { inDo } = adminSettings();
    await inDo(admin => admin.setGatewayProviderEnabled("google", true, ACTOR));
    await inDo(admin => admin.setGatewayProviderEnabled("openai", true, ACTOR));
    await inDo(admin => admin.setGatewayProviderEnabled("google", false, ACTOR));
    expect((await providers(inDo)).stored).toStrictEqual(["openai"]);
  });

  it("refuses to turn off a provider the environment enables", async () => {
    const { inDo, put } = adminSettings();
    await expect(inDo(admin => admin.setGatewayProviderEnabled("anthropic", false, ACTOR)))
        .rejects.toThrow(new Error('Provider "anthropic" is enabled by CF_AI_GATEWAY_PROVIDERS ' +
            "and can only be turned off there."));
    expect((await providers(inDo)).view.slice(1, 3)).toStrictEqual(FLOOR);
    expect(put).not.toHaveBeenCalled();

    // Nor one that an admin had also turned on before the environment listed it.
    await inDo(admin => admin.updateAdminConfig({ addedProviders: ["anthropic"] }, ACTOR));
    await expect(inDo(admin => admin.setGatewayProviderEnabled("anthropic", false, ACTOR)))
        .rejects.toThrow("can only be turned off there.");
    expect((await providers(inDo)).stored).toStrictEqual(["anthropic"]);
  });

  it("stores nothing when turning on a provider the environment enables", async () => {
    const { inDo } = adminSettings();
    await inDo(admin => admin.setGatewayProviderEnabled("anthropic", true, ACTOR));
    const { stored, view } = await providers(inDo);
    expect(stored).toStrictEqual([]);
    expect(view.slice(1, 3)).toStrictEqual(FLOOR);
  });

  it("refuses a provider AI Gateway does not serve, on or off", async () => {
    // The environment lists ollama here, which makes it no more servable.
    for (let listed of ["anthropic", "anthropic,ollama"]) {
      const { inDo, put } = adminSettings({ ...GATEWAY, CF_AI_GATEWAY_PROVIDERS: listed });
      for (let enabled of [true, false]) {
        await expect(inDo(admin => admin.setGatewayProviderEnabled("ollama", enabled, ACTOR)))
            .rejects.toThrow(new Error('Provider "ollama" is not served through AI Gateway.'));
      }
      expect((await providers(inDo)).stored).toStrictEqual([]);
      expect(put).not.toHaveBeenCalled();
    }
  });

  it("keeps what is stored for a provider's models while the provider is off", async () => {
    const { inDo, stored, settings } = adminSettings();
    const added = { ...ADDED, provider: "openai" as const, id: "gpt-test" };
    await inDo(admin => admin.setGatewayProviderEnabled("openai", true, ACTOR));
    await inDo(admin => admin.setGatewayModelMode("gpt-6-luna", "disabled", ACTOR));
    await inDo(admin => admin.setGatewayModelSettings("gpt-6-luna", { reasoning: "low" }, ACTOR));
    await inDo(admin => admin.addGatewayModel(added, ACTOR));
    await inDo(admin => admin.setGatewayModelMode("gpt-test", "hidden", ACTOR));
    const before = (await inDo(admin => admin.getSettings("admin"))).gatewayModels!;
    const kept = {
      modelModes: { "gpt-6-luna": "disabled", "gpt-test": "hidden" }, addedModels: [added],
    };
    expect(await stored()).toEqual(kept);

    await inDo(admin => admin.setGatewayProviderEnabled("openai", false, ACTOR));
    expect(await stored()).toEqual(kept);
    expect(await settings()).toStrictEqual({ "gpt-6-luna": { reasoning: "low" } });
    const off = (await inDo(admin => admin.getSettings("admin"))).gatewayModels!;
    expect(off.models.filter(model => model.provider === "openai")).toEqual([]);
    // Out of the table, its models can't be changed, and an added one keeps its ID.
    await expect(inDo(admin => admin.setGatewayModelMode("gpt-6-luna", "enabled", ACTOR)))
        .rejects.toThrow("No such model: gpt-6-luna");
    await expect(inDo(admin => admin.addGatewayModel({ ...ADDED, id: "gpt-test" }, ACTOR)))
        .rejects.toThrow('"gpt-test" is already an added model.');

    await inDo(admin => admin.setGatewayProviderEnabled("openai", true, ACTOR));
    expect((await inDo(admin => admin.getSettings("admin"))).gatewayModels).toStrictEqual(before);
  });

  // All providers can ride the Workers AI binding without an API token.
  it("turns google on for a deployment with no token", async () => {
    const { inDo, stored } = adminSettings({
      ...GATEWAY, CF_AI_GATEWAY_API_TOKEN: undefined, WORKERS_AI: { fetch: vi.fn() },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await inDo(admin => admin.setGatewayProviderEnabled("google", true, ACTOR));
      const { gatewayModels } = await inDo(admin => admin.getSettings("admin"));
      expect(gatewayModels!.providerSettings).toStrictEqual([
        AUTO_OFF, ...FLOOR, OPENAI_OFF,
        { provider: "google", enabledBy: "admin" },
      ]);
      expect(gatewayModels!.models.map(model => model.id)).toContain("gemini-3.6-flash");
      await inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR));
      await inDo(admin => admin.addGatewayModel(
        { ...ADDED, provider: "google", id: "gemini-test" }, ACTOR));
      expect((await stored()).modelModes).toEqual({ "claude-fable-5-2": "hidden" });
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });
});

// The providers and models the admin panel is shown, in order.
const listed = (inDo: ReturnType<typeof adminSettings>["inDo"]) => inDo(async admin => {
  let { providerSettings, models } = (await admin.getSettings("admin")).gatewayModels!;
  return { providerIds: providerSettings.map(({ provider }) => provider), models };
});

describe("AdminSettings gateway order", () => {
  // The providers AI Gateway serves, in catalog order.
  const SERVED = ["cloudflare-auto-router", "cloudflare", "anthropic", "openai", "google"] as const;

  it("lists a provider's models, added ones among them, in the order set", async () => {
    const { inDo, order } = adminSettings();
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    const anthropic = [...Object.keys(SUGGESTED_MODELS.anthropic), ADDED.id];
    const reordered = [ADDED.id, ...anthropic.slice(0, -1).toReversed()];
    await inDo(admin => admin.setGatewayModelOrder("anthropic", reordered, ACTOR));

    expect(await order()).toStrictEqual(
        { providerOrder: [], modelOrder: { anthropic: reordered } });
    const { models } = await listed(inDo);
    expect(models.filter(model => model.provider === "anthropic").map(model => model.id))
        .toEqual(reordered);
    // Another provider's order stays its own.
    expect(models.filter(model => model.provider === "cloudflare").map(model => model.id))
        .toEqual(Object.keys(SUGGESTED_MODELS.cloudflare));
  });

  it("gives a model added again under a removed ID its old place", async () => {
    const { inDo } = adminSettings();
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    await inDo(admin => admin.setGatewayModelOrder(
        "anthropic", [ADDED.id, ...Object.keys(SUGGESTED_MODELS.anthropic)], ACTOR));
    await inDo(admin => admin.removeGatewayModel(ADDED.id, ACTOR));
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));

    const { models } = await listed(inDo);
    expect(models.find(model => model.provider === "anthropic")?.id).toBe(ADDED.id);
  });

  it("lists the providers, and so their models, in the order set", async () => {
    const { inDo, order } = adminSettings();
    const reordered = ["anthropic", ...SERVED.filter(provider => provider !== "anthropic")];
    await inDo(admin => admin.setGatewayProviderOrder(reordered, ACTOR));

    expect(await order()).toStrictEqual({ providerOrder: reordered, modelOrder: {} });
    const { providerIds, models } = await listed(inDo);
    expect(providerIds).toEqual(reordered);
    expect(models.map(model => model.provider)).toEqual([
      ...Object.keys(SUGGESTED_MODELS.anthropic).map(() => "anthropic"),
      ...Object.keys(SUGGESTED_MODELS.cloudflare).map(() => "cloudflare"),
    ]);
  });

  it.each([
    ["leaves a model out", (ids: string[]) => ids.slice(1)],
    ["lists a model twice", (ids: string[]) => [ids[0]!, ...ids.slice(0, -1)]],
    ["lists a model the provider lacks", (ids: string[]) => [...ids.slice(1), "gpt-6-sol"]],
  ])("refuses a model order that %s, storing nothing", async (_, reorder) => {
    const { inDo, order, put } = adminSettings();
    const ids = Object.keys(SUGGESTED_MODELS.anthropic);
    await expect(inDo(admin => admin.setGatewayModelOrder("anthropic", reorder(ids), ACTOR)))
        .rejects.toThrow(
            'The order of the "anthropic" models must list each of them exactly once.');
    expect(await order()).toStrictEqual({ providerOrder: [], modelOrder: {} });
    expect(put).not.toHaveBeenCalled();
  });

  it("refuses a model order for a provider that is off or not served", async () => {
    const { inDo } = adminSettings();
    await expect(inDo(admin => admin.setGatewayModelOrder(
        "openai", Object.keys(SUGGESTED_MODELS.openai), ACTOR)))
        .rejects.toThrow('Provider "openai" is off.');
    await expect(inDo(admin => admin.setGatewayModelOrder("ollama", [], ACTOR)))
        .rejects.toThrow('Provider "ollama" is not served through AI Gateway.');
  });

  it.each([
    ["leaves a provider out", SERVED.slice(1)],
    ["lists a provider twice", [SERVED[1], ...SERVED.slice(1)]],
    ["lists a provider AI Gateway doesn't serve", [...SERVED.slice(1), "ollama"]],
  ] as const)("refuses a provider order that %s, storing nothing", async (_, providers) => {
    const { inDo, order, put } = adminSettings();
    await expect(inDo(admin => admin.setGatewayProviderOrder([...providers], ACTOR)))
        .rejects.toThrow(
            "The provider order must list each provider AI Gateway serves exactly once.");
    expect(await order()).toStrictEqual({ providerOrder: [], modelOrder: {} });
    expect(put).not.toHaveBeenCalled();
  });
});

// The first of Workers AI's suggested models, which is the one a test of that provider asks.
const DEEPSEEK_FLASH = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";

// One event of a Workers AI chat completion, as the gateway streams it.
const chunk = (choice: object, rest: object = {}) => `data: ${JSON.stringify({
  id: "completion", object: "chat.completion.chunk", created: 0, model: DEEPSEEK_FLASH,
  choices: [{ index: 0, ...choice }], ...rest,
})}\n\n`;
function completion(text: string): Response {
  return new Response(
      chunk({ delta: { role: "assistant", content: text }, finish_reason: null }) +
      chunk({ delta: {}, finish_reason: "stop" },
          { usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }) +
      "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
}
const refusal = (status: number, said: string) => () => new Response(said, { status });

// A stream of server-sent events, each named by its type as Anthropic and OpenAI name theirs.
const events = (sent: { type: string }[]) => new Response(
    sent.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } });
// "OK" as each provider's own API streams it, by the gateway route the request took.
function answered(request: Request): Response {
  const { pathname } = new URL(request.url);
  if (pathname.includes("/anthropic/")) {
    return events([
      { type: "message_start", message: {
        id: "message", type: "message", role: "assistant", model: "claude", content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ] as { type: string }[]);
  }
  if (pathname.includes("/openai/")) {
    const item = {
      type: "message", id: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "OK", annotations: [] }],
    };
    return events([
      { type: "response.output_item.added", output_index: 0,
        item: { ...item, status: "in_progress", content: [] } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: {
        id: "response", status: "completed", output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      } },
    ] as { type: string }[]);
  }
  if (pathname.includes("/google-ai-studio/")) {
    return new Response(
        `data: ${JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "OK" }] }, finishReason: "STOP" }],
        })}\n\n`,
        { headers: { "content-type": "text/event-stream" } });
  }
  return completion("OK");
}

/**
 * An AdminSettings whose gateway rides a Workers AI binding that answers each request with
 * `respond`, beside the HTTPS token unless `vars` says otherwise. `test` runs one provider
 * test, `testModel` one model test and `testNewModel` one test of a model that is described,
 * each returning its result with the entries it logged. `name` names its Durable Object, for a
 * second one over the same storage.
 */
function tested(respond: (request: Request) => Response | Promise<Response>,
                vars: object = {}, name?: string) {
  const requests: { url: string, headers: Headers, body: Record<string, unknown> }[] = [];
  const fetch = vi.fn(async (input: Request | string | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push({
      url: request.url, headers: request.headers, body: await request.clone().json(),
    });
    return respond(request);
  });
  const settings = adminSettings({ ...GATEWAY, WORKERS_AI: { fetch }, ...vars }, name);
  const logging = async <T>(event: string, run: (admin: AdminSettings) => Promise<T>) => {
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const result = await settings.inDo(run);
      const entries = logged.mock.calls.map(([entry]) => entry as Record<string, unknown>)
          .filter(entry => entry?.event === event);
      return { result, entries };
    } finally {
      logged.mockRestore();
    }
  };
  const test = (provider: Parameters<AdminSettings["testGatewayProvider"]>[0]) => logging(
      "gateway.provider.test", admin => admin.testGatewayProvider(provider, "admin@example.com"));
  const testModel = (modelId: string) => logging(
      "gateway.model.test", admin => admin.testGatewayModel(modelId, "admin@example.com"));
  const testNewModel = (model: GatewayModel) => logging(
      "gateway.model.test", admin => admin.testNewGatewayModel(model, "admin@example.com"));
  return { ...settings, fetch, requests, test, testModel, testNewModel };
}

describe("AdminSettings.testGatewayProvider", () => {
  const TIMED_OUT = "The model did not answer within 15 seconds.";

  it("asks the provider's first suggested model for a few tokens, as the admin", async () => {
    const { test, requests, put, inDo } = tested(() => completion("OK"));
    const before = await inDo(admin => admin.getAdminConfig());
    const { result, entries } = await test("cloudflare");

    expect(DEEPSEEK_FLASH).toBe(Object.keys(SUGGESTED_MODELS.cloudflare)[0]);
    expect(result).toStrictEqual({ model: DEEPSEEK_FLASH, ok: true });
    expect(requests).toHaveLength(1);
    const [{ url, headers, body }] = requests;
    expect(url).toBe("https://workers-binding.ai/ai-gateway/gateways/platform-gateway/" +
        "workers-ai/v1/chat/completions");
    expect(JSON.parse(headers.get("cf-aig-metadata")!))
        .toStrictEqual({ user: "admin@example.com" });
    // Every test sends the same request, which a caching gateway must not answer itself.
    expect(headers.get("cf-aig-skip-cache")).toBe("true");
    expect(body.model).toBe(DEEPSEEK_FLASH);
    expect(body.max_completion_tokens ?? body.max_tokens).toBe(16);

    expect(entries).toEqual([{
      component: "workshop.admin.settings", event: "gateway.provider.test",
      message: "tested an AI Gateway provider", modelId: DEEPSEEK_FLASH, outcome: "ok",
      durationMs: expect.any(Number),
    }]);
    // Nothing is stored.
    expect(await inDo(admin => admin.getAdminConfig())).toStrictEqual(before);
    expect(put).not.toHaveBeenCalled();
  });

  it("reports a refused request with its status, and logs neither its message nor the prompt",
      async () => {
    const { test, requests } = tested(refusal(401, "Incorrect API key provided."));
    const { result, entries } = await test("cloudflare");
    expect(result).toStrictEqual({
      model: DEEPSEEK_FLASH, ok: false, status: 401, message: "401 Incorrect API key provided.",
    });

    expect(entries).toEqual([{
      component: "workshop.admin.settings", event: "gateway.provider.test",
      message: "tested an AI Gateway provider", modelId: DEEPSEEK_FLASH, outcome: "error",
      statusCode: 401, durationMs: expect.any(Number),
    }]);
    const prompt = (requests[0]!.body.messages as { content: string }[]).at(-1)!.content;
    expect(prompt).toBeTypeOf("string");
    expect(JSON.stringify(entries)).not.toContain(prompt);
    expect(JSON.stringify(entries)).not.toContain("Incorrect API key");
  });

  // pi's OpenAI adapter words a refusal differently from the provider SDKs.
  it("reports the status of a refused OpenAI request", async () => {
    const [model] = Object.keys(SUGGESTED_MODELS.openai);
    const { test, requests } = tested(() => Response.json(
        { error: { message: "Incorrect API key provided.", code: "invalid_api_key" } },
        { status: 401 }));
    const { result, entries } = await test("openai");
    expect(requests.map(({ url }) => url)).toEqual(
        ["https://workers-binding.ai/ai-gateway/gateways/platform-gateway/openai/responses"]);
    expect(result).toStrictEqual({
      model, ok: false, status: 401,
      message: 'OpenAI API error (401): ' +
          '{"message":"Incorrect API key provided.","code":"invalid_api_key"}',
    });
    expect(entries).toEqual([{
      component: "workshop.admin.settings", event: "gateway.provider.test",
      message: "tested an AI Gateway provider", modelId: model, outcome: "error", statusCode: 401,
      durationMs: expect.any(Number),
    }]);
  });

  // pi's Google adapter reports a refusal as the response body alone, which
  // names no status.
  // The Google SDK's message is the JSON body, which carries the status as `error.code`.
  it("reports a refused Google request's status from its JSON body", async () => {
    const { test, requests } = tested(() => Response.json(
      { error: { code: 401, message: "API key not valid.", status: "UNAUTHENTICATED" } },
      { status: 401 },
    ));
    const { result, entries } = await test("google");
    expect(requests.map(({ url }) => url)).toEqual([
      "https://workers-binding.ai/ai-gateway/gateways/platform-gateway/" +
          "google-ai-studio/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    ]);
    expect(requests[0]!.headers.get("cf-aig-skip-cache")).toBe("true");
    expect(requests[0]!.headers.get("x-goog-api-key")).toBeNull();
    expect(result).toStrictEqual({
      model: "gemini-4-neon", ok: false, status: 401,
      message: '{"error":{"code":401,"message":"API key not valid.","status":"UNAUTHENTICATED"}}',
    });
    expect(entries).toMatchObject([{ modelId: "gemini-4-neon", outcome: "error" }]);
    expect(entries[0]!.statusCode).toBe(401);
  });

  it("tests google over the binding transport when no token is configured", async () => {
    const { test, requests } = tested(answered, { CF_AI_GATEWAY_API_TOKEN: undefined });
    const { result } = await test("google");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toContain("/google-ai-studio/v1beta/models/");
    expect(result).toStrictEqual({ model: "gemini-4-neon", ok: true });
  });

  it("reports a model that does not answer in time", async () => {
    // Fifteen seconds, shortened for the test. The transport answers only by failing once the
    // request is aborted.
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(20));
    try {
      const { test, requests } = tested(request => new Promise<Response>((_, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason));
      }));
      const { result, entries } = await test("cloudflare");
      expect(timeout).toHaveBeenCalledWith(15_000);
      expect(requests).toHaveLength(1);
      expect(result).toStrictEqual({ model: DEEPSEEK_FLASH, ok: false, message: TIMED_OUT });
      expect(entries).toMatchObject([{ modelId: DEEPSEEK_FLASH, outcome: "error" }]);
      expect(entries[0]!.statusCode).toBeUndefined();
    } finally {
      timeout.mockRestore();
    }
  });

  it("tests a provider that is off, and leaves it off", async () => {
    const { test, inDo } = tested(
        () => completion("OK"), { CF_AI_GATEWAY_PROVIDERS: "anthropic" });
    expect((await test("cloudflare")).result).toStrictEqual({ model: DEEPSEEK_FLASH, ok: true });
    const { stored, view } = await providers(inDo);
    expect(stored).toStrictEqual([]);
    expect(view[1]).toStrictEqual({ provider: "cloudflare" });
  });

  // The router rides the binding's /compat route, and names the model it picked in a response
  // header.
  it("names the model Auto Router answered with, and the pool it was given", async () => {
    const { test, testModel, requests, inDo } = tested(() => {
      const response = completion("OK");
      response.headers.set("cf-aig-routed-model", "anthropic/claude-sonnet-5.5");
      return response;
    }, { CF_AI_GATEWAY_PROVIDERS: "anthropic,cloudflare-auto-router" });
    // With no allowed models, the provider's test and the model's both carry the enabled
    // providers, which is the pool the model's chats are given.
    expect((await test("cloudflare-auto-router")).result).toStrictEqual(
        { model: "cloudflare/auto", ok: true, routedModel: "anthropic/claude-sonnet-5.5" });
    expect(requests[0]!.url).toBe("https://workers-binding.ai/ai-gateway/gateways/" +
        "platform-gateway/compat/chat/completions");
    expect(requests[0]!.headers.get("cf-aig-allowed-providers")).toBe("anthropic");
    expect((await testModel("cloudflare/auto")).result).toMatchObject({ ok: true });
    expect(requests[1]!.headers.get("cf-aig-allowed-providers")).toBe("anthropic");
    expect(requests[1]!.headers.get("cf-aig-skip-cache")).toBe("true");

    // Allowed models narrow both tests' pool alike.
    await inDo(admin => admin.setGatewayModelSettings(
        "cloudflare/auto", { allowedModels: ["anthropic/claude-sonnet-5.5"] }, ACTOR));
    await test("cloudflare-auto-router");
    await testModel("cloudflare/auto");
    for (const request of requests.slice(2)) {
      expect(request.headers.get("cf-aig-allowed-models")).toBe("anthropic/claude-sonnet-5.5");
      expect(request.headers.get("cf-aig-allowed-providers")).toBeNull();
    }
    expect(requests).toHaveLength(4);
  });

  it("throws for a provider AI Gateway does not serve", async () => {
    const { inDo, fetch } = tested(() => completion("OK"));
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(inDo(admin => admin.testGatewayProvider("ollama", "admin@example.com")))
          .rejects.toThrow(new Error('Provider "ollama" is not served through AI Gateway.'));
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("puts a failure's message on one line, cuts it short, and keeps the token out of it",
      async () => {
    const said = `bad\n\n  key:\tgateway-token was\r\nrefused ${"x".repeat(400)}`;
    const { test } = tested(refusal(403, said));
    const { result, entries } = await test("cloudflare");
    expect(result).toStrictEqual({
      model: DEEPSEEK_FLASH, ok: false, status: 403,
      message: `403 bad key: [redacted] was refused ${"x".repeat(400)}`.slice(0, 300),
    });
    expect(JSON.stringify(entries)).not.toContain("gateway-token");
    expect(JSON.stringify(entries)).not.toContain("refused");

    // A token the cut would otherwise leave the start of.
    const straddling = tested(refusal(403, `${"y".repeat(292)}gateway-token`));
    const { message } = (await straddling.test("cloudflare")).result as { message: string };
    expect(message).toBe(`403 ${"y".repeat(292)}[red`);
  });

  // The request is out for as long as fifteen seconds, which no other admin call waits for.
  it("lets the config be read and changed while the request is out", async () => {
    const requested = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Response>();
    const { inDo } = tested(() => {
      requested.resolve();
      return answer.promise;
    });
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await inDo(async admin => {
        const test = admin.testGatewayProvider("cloudflare", "admin@example.com");
        await requested.promise;
        await admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR);
        const view = (await admin.getSettings("admin")).gatewayModels!;
        expect(view.models.find(model => model.id === "claude-fable-5-2")?.mode).toBe("hidden");
        answer.resolve(completion("OK"));
        expect(await test).toStrictEqual({ model: DEEPSEEK_FLASH, ok: true });
      });
    } finally {
      logged.mockRestore();
    }
  });
});

// What a request asks its model for, in each API's own terms: the reasoning and the response
// cap. pi gives a Claude whose effort it manages that effort in a closing system message, and an
// OpenAI model that takes a mid-conversation effort that effort in a configuration_update item.
const asked = ({ body }: { body: Record<string, unknown> }) => {
  const { messages, input, thinking, output_config, reasoning } = body as {
    messages?: { output_config?: { effort: string } }[],
    input?: { type?: string, reasoning?: { effort: string } }[],
    thinking?: { type: string, budget_tokens?: number },
    output_config?: { effort: string }, reasoning?: { effort: string },
  };
  return {
    thinking: thinking?.type, budget: thinking?.budget_tokens,
    effort: messages?.at(-1)?.output_config?.effort ?? output_config?.effort ??
        input?.findLast(item => item.type === "configuration_update")?.reasoning?.effort ??
        reasoning?.effort ?? body.reasoning_effort,
    cap: body.max_tokens ?? body.max_output_tokens ?? body.max_completion_tokens,
  };
};

describe("AdminSettings.testGatewayModel", () => {
  const GLM = "@cf/zai-org/glm-5.2";
  const KIMI = "@cf/moonshotai/kimi-k2.7-code";
  const OPUS = "claude-opus-5-5";
  const SONNET_5 = "claude-sonnet-5";
  const EVERY_PROVIDER = { CF_AI_GATEWAY_PROVIDERS: "anthropic,openai,cloudflare" };
  const LOGGED = {
    component: "workshop.admin.settings", event: "gateway.model.test",
    message: "tested an AI Gateway model", durationMs: expect.any(Number),
  };
  // An AdminSettings whose models all answer "OK". `sent` tests one and returns what its request
  // asked for.
  function answering() {
    const settings = tested(answered, EVERY_PROVIDER);
    const sent = async (modelId: string) => {
      const { result } = await settings.testModel(modelId);
      expect(result).toStrictEqual({ model: modelId, ok: true });
      return asked(settings.requests.at(-1)!);
    };
    return { ...settings, sent };
  }

  it("asks the model for an answer, as the admin, and stores nothing", async () => {
    const { testModel, requests, put, inDo } = tested(answered);
    const before = await inDo(admin => admin.getAdminConfig());
    const { result, entries } = await testModel(GLM);

    expect(result).toStrictEqual({ model: GLM, ok: true });
    expect(requests).toHaveLength(1);
    const [{ url, headers, body }] = requests;
    expect(url).toBe("https://workers-binding.ai/ai-gateway/gateways/platform-gateway/" +
        "workers-ai/v1/chat/completions");
    expect(JSON.parse(headers.get("cf-aig-metadata")!))
        .toStrictEqual({ user: "admin@example.com" });
    // Every test of a model sends the same request, which a caching gateway must not answer
    // itself.
    expect(headers.get("cf-aig-skip-cache")).toBe("true");
    expect(body.model).toBe(GLM);
    expect(body.messages).toEqual([{ role: "user", content: "Reply with OK." }]);

    expect(entries).toEqual([{ ...LOGGED, modelId: GLM, outcome: "ok" }]);
    expect(await inDo(admin => admin.getAdminConfig())).toStrictEqual(before);
    expect(put).not.toHaveBeenCalled();
  });

  // The settings are read from the object's own storage: the KV mirror of these tests is empty.
  it("asks for the reasoning level in effect for the model", async () => {
    const { sent, requests, inDo } = answering();
    // With nothing set, each model's built-in request. A quick request, which is what a provider
    // test sends, would turn Sonnet 5's thinking off.
    expect(await sent(SONNET_5)).toEqual({ thinking: "adaptive", cap: 2048 });
    expect(await sent("gpt-6-sol")).toEqual({ effort: "medium", cap: 2048 });
    expect(await sent(GLM)).toEqual({ cap: 2048 });

    // The deployment's default, for a model with no level of its own.
    await inDo(admin => admin.setDefaultReasoning("high", ACTOR));
    expect(await sent(SONNET_5)).toEqual({ thinking: "adaptive", effort: "high", cap: 2048 });
    expect(await sent("gpt-6-sol")).toEqual({ effort: "high", cap: 2048 });
    expect(await sent(GLM)).toEqual({ effort: "high", cap: 2048 });

    // The model's own level comes ahead of the default.
    await inDo(admin => admin.setGatewayModelSettings(SONNET_5, { reasoning: "low" }, ACTOR));
    expect(await sent(SONNET_5)).toEqual({ thinking: "adaptive", effort: "low", cap: 2048 });
    expect(requests).toHaveLength(7);
  });

  // Both ask Opus 5.5, the first of Anthropic's suggested models, which can't stop thinking.
  it("sends an agent turn's request where a provider test sends a quick one", async () => {
    const { test, sent, requests } = answering();
    expect((await test("anthropic")).result).toStrictEqual({ model: OPUS, ok: true });
    expect(asked(requests[0]!)).toEqual({ thinking: "adaptive", effort: "low", cap: 16 });
    expect(await sent(OPUS)).toEqual({ thinking: "adaptive", effort: "high", cap: 2048 });
  });

  it("asks an added model in the format of the model it behaves like", async () => {
    const { sent, inDo } = answering();
    await inDo(admin => admin.addGatewayModel({ ...ADDED, behavesLike: OPUS }, ACTOR));
    await inDo(admin => admin.addGatewayModel({ ...ADDED, id: "claude-plain" }, ACTOR));
    // The built-in request is borrowed too: an Anthropic model the runtime does not know is
    // asked for nothing.
    expect(await sent("claude-test")).toEqual({ thinking: "adaptive", effort: "high", cap: 2048 });
    expect(await sent("claude-plain")).toEqual({ cap: 2048 });

    // Opus 5.5 takes a level as an effort, and a model the runtime does not know as a budget.
    await inDo(admin => admin.setDefaultReasoning("medium", ACTOR));
    expect(await sent("claude-test"))
        .toEqual({ thinking: "adaptive", effort: "medium", cap: 2048 });
    expect(await sent("claude-plain")).toEqual({ thinking: "enabled", budget: 1024, cap: 2048 });
  });

  // A Workers AI model the runtime does not know is otherwise taken to do no reasoning.
  it("asks an added model for a level it is stated to take", async () => {
    const { sent, inDo } = answering();
    const workersAi: GatewayModel =
        { provider: "cloudflare", id: "@cf/test/stated", name: "Stated", contextWindow: 100000 };
    await inDo(admin => admin.addGatewayModel(
        { ...workersAi, capabilities: { reasoningLevels: ["off", "high"] } }, ACTOR));
    await inDo(admin => admin.addGatewayModel({ ...workersAi, id: "@cf/test/plain" }, ACTOR));
    // Nothing, while no level is set.
    expect(await sent("@cf/test/stated")).toEqual({ cap: 2048 });

    // A level it is not stated to take is the next one up that it is.
    await inDo(admin => admin.setDefaultReasoning("medium", ACTOR));
    expect(await sent("@cf/test/stated")).toEqual({ effort: "high", cap: 2048 });
    expect(await sent("@cf/test/plain")).toEqual({ cap: 2048 });
  });

  it("caps the response at 2,048 tokens, or at the model's own cap when that is lower",
      async () => {
    const { sent, inDo } = answering();
    await inDo(admin => admin.addGatewayModel({
      provider: "cloudflare", id: "@cf/test/short", name: "Short", contextWindow: 100000,
      outputLimit: 1000,
    }, ACTOR));
    expect(await sent("@cf/test/short")).toEqual({ cap: 1000 });
    // Workers AI's own models answer with up to 32,768 tokens.
    expect(await sent(KIMI)).toEqual({ cap: 2048 });
  });

  it("tests a model that is hidden or disabled, and leaves it so", async () => {
    const { sent, inDo, stored, put } = answering();
    await inDo(admin => admin.setGatewayModelMode(GLM, "disabled", ACTOR));
    await inDo(admin => admin.setGatewayModelMode(KIMI, "hidden", ACTOR));
    put.mockClear();
    expect(await sent(GLM)).toEqual({ cap: 2048 });
    expect(await sent(KIMI)).toEqual({ cap: 2048 });
    expect((await stored()).modelModes).toEqual({ [GLM]: "disabled", [KIMI]: "hidden" });
    expect(put).not.toHaveBeenCalled();
  });

  it("reports a refused request with its status, and logs neither its message nor the prompt",
      async () => {
    const { testModel, requests } = tested(refusal(401, "Incorrect API key\n for gateway-token."));
    const { result, entries } = await testModel(GLM);
    // On one line, without the deployment's gateway token.
    expect(result).toStrictEqual({
      model: GLM, ok: false, status: 401, message: "401 Incorrect API key for [redacted].",
    });

    expect(entries).toEqual([{ ...LOGGED, modelId: GLM, outcome: "error", statusCode: 401 }]);
    const prompt = (requests[0]!.body.messages as { content: string }[]).at(-1)!.content;
    expect(prompt).toBe("Reply with OK.");
    expect(JSON.stringify(entries)).not.toContain(prompt);
    expect(JSON.stringify(entries)).not.toContain("Incorrect API key");
  });

  it("tests a google model over the binding when the deployment has no token", async () => {
    const { testModel, requests, inDo } = tested(answered, { CF_AI_GATEWAY_API_TOKEN: undefined });
    await inDo(admin => admin.setGatewayProviderEnabled("google", true, ACTOR));
    const { result } = await testModel("gemini-3.6-flash");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toContain("/google-ai-studio/v1beta/models/");
    expect(result).toStrictEqual({ model: "gemini-3.6-flash", ok: true });
  });

  it("reports a model that does not answer in time", async () => {
    // Thirty seconds, shortened for the test. The transport answers only by failing once the
    // request is aborted.
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => realTimeout(20));
    try {
      const { testModel, requests } = tested(request => new Promise<Response>((_, reject) => {
        request.signal.addEventListener("abort", () => reject(request.signal.reason));
      }));
      const { result, entries } = await testModel(GLM);
      expect(timeout).toHaveBeenCalledWith(30_000);
      expect(requests).toHaveLength(1);
      expect(result).toStrictEqual(
          { model: GLM, ok: false, message: "The model did not answer within 30 seconds." });
      expect(entries).toEqual([{ ...LOGGED, modelId: GLM, outcome: "error" }]);
    } finally {
      timeout.mockRestore();
    }
  });

  it("throws for an ID that names no gateway model", async () => {
    const { inDo, fetch } = tested(answered);
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      // The second is a suggested model of a provider this gateway does not enable.
      for (let id of ["claude-fable-9", "gpt-6-luna", "constructor"]) {
        await expect(inDo(admin => admin.testGatewayModel(id, "admin@example.com")))
            .rejects.toThrow(new Error(`No such model: ${id}`));
      }
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  // The request is out for as long as thirty seconds, which no other admin call waits for.
  it("lets the config be read and changed while the request is out", async () => {
    const requested = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<Response>();
    const { inDo } = tested(() => {
      requested.resolve();
      return answer.promise;
    });
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await inDo(async admin => {
        const test = admin.testGatewayModel(GLM, "admin@example.com");
        await requested.promise;
        await admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR);
        const view = (await admin.getSettings("admin")).gatewayModels!;
        expect(view.models.find(model => model.id === "claude-fable-5-2")?.mode).toBe("hidden");
        answer.resolve(completion("OK"));
        expect(await test).toStrictEqual({ model: GLM, ok: true });
      });
    } finally {
      logged.mockRestore();
    }
  });
});

describe("AdminSettings model tests under the admin's Search provider", () => {
  const OPUS = "claude-opus-5-5";
  const GLM = "@cf/zai-org/glm-5.2";
  const NEW_CLAUDE: GatewayModel = {
    provider: "anthropic", id: "claude-new", name: "Claude New", contextWindow: 200000,
    capabilities: { reasoningLevels: ["off", "high"] },
  };
  // The Web Search gatekeeper, as far as the setter asks it.
  const WEB_SEARCH = { describe: async () => ({ adminSettings: [{
    id: WEB_SEARCH_PROVIDER_SETTING, label: "Search provider", help: "",
    options: [
      { value: "ceramic", label: "Ceramic" },
      { value: WEB_SEARCH_IN_MODEL, label: "The model's provider" },
    ],
    defaultValue: "ceramic",
  }] }) };
  const PROVIDERS = { CF_AI_GATEWAY_PROVIDERS: "anthropic,openai,cloudflare" };
  // Runs tests and counts the provider's search tool in each request they sent.
  const searchToolsOf = ({ requests }: ReturnType<typeof tested>) =>
      async (run: () => Promise<unknown>) => {
    requests.length = 0;
    await run();
    return requests.map(({ body }) =>
        ((body.tools ?? []) as { type?: string }[])
            .filter(tool => tool.type?.startsWith("web_search")).length);
  };
  // An AdminSettings whose models all answer, with `provider` chosen as the Search provider.
  async function choosing(provider: string, name?: string) {
    const settings = tested(answered, { ...PROVIDERS, GATEKEEPER_WEBSEARCH: WEB_SEARCH }, name);
    await settings.inDo(admin => admin.setGatekeeperSetting(
        WEB_SEARCH_VENDOR_ID, WEB_SEARCH_PROVIDER_SETTING, provider, ACTOR));
    return { ...settings, searchTools: searchToolsOf(settings) };
  }

  it("sends the provider's search tool with both model tests under the model's provider",
      async () => {
    const { searchTools, testModel, testNewModel, test } = await choosing(WEB_SEARCH_IN_MODEL);

    expect(await searchTools(() => testModel(OPUS))).toEqual([1]);
    expect(await searchTools(() => testModel("gpt-6-luna"))).toEqual([1]);
    // One request with no level set and one at each level, each as the added model would run.
    expect(await searchTools(() => testNewModel(NEW_CLAUDE))).toEqual([1, 1, 1]);
    expect(await searchTools(() => testNewModel(
        { ...NEW_CLAUDE, provider: "openai", id: "gpt-new" }))).toEqual([1, 1, 1]);

    // A model whose provider runs no search tool, and a test of a provider's connection.
    expect(await searchTools(() => testModel(GLM))).toEqual([0]);
    expect(await searchTools(() => test("anthropic"))).toEqual([0]);
    expect(await searchTools(() => test("openai"))).toEqual([0]);
  });

  it("sends no search tool with a model test under another Search provider", async () => {
    const { searchTools, testModel, testNewModel } = await choosing("ceramic");

    expect(await searchTools(() => testModel(OPUS))).toEqual([0]);
    expect(await searchTools(() => testModel("gpt-6-luna"))).toEqual([0]);
    expect(await searchTools(() => testNewModel(NEW_CLAUDE))).toEqual([0, 0, 0]);
  });

  // No chat carries the tool then, and the admin panel no longer shows the choice to change.
  it("sends no search tool with a model test once the Web Search gatekeeper is uninstalled",
      async () => {
    const name = "admin-settings-models-web-search-uninstalled";
    await choosing(WEB_SEARCH_IN_MODEL, name);
    const uninstalled = tested(answered, PROVIDERS, name);
    const searchTools = searchToolsOf(uninstalled);

    expect(await searchTools(() => uninstalled.testModel(OPUS))).toEqual([0]);
    expect(await searchTools(() => uninstalled.testNewModel(NEW_CLAUDE))).toEqual([0, 0, 0]);
  });
});

// The results of a test in which the model answered every request, one for each of `levels`.
const passed = (model: GatewayModel, levels: (string | null)[]) =>
    levels.map(reasoning => ({ model: model.id, ok: true, reasoning }));

describe("AdminSettings.testNewGatewayModel", () => {
  const OPUS = "claude-opus-5-5";
  const LOGGED = {
    component: "workshop.admin.settings", event: "gateway.model.test",
    message: "tested an AI Gateway model", durationMs: expect.any(Number),
  };
  // A Workers AI model that neither the catalog nor the runtime knows, stated to take two levels.
  const STATED: GatewayModel = {
    provider: "cloudflare", id: "@cf/moonshotai/kimi-k3", name: "Kimi K3", contextWindow: 262144,
    capabilities: { reasoningLevels: ["off", "high"] },
  };
  const PLAIN: GatewayModel =
      { provider: "cloudflare", id: "@cf/test/plain", name: "Plain", contextWindow: 100000 };
  // What each request asked for, least effort first: the requests are sent together, so the
  // order they arrive in says nothing.
  const EFFORTS = [undefined, "none", "low", "medium", "high", "xhigh", "max"];
  const sent = (requests: ReturnType<typeof tested>["requests"]) => requests.map(asked).toSorted(
      (a, b) => EFFORTS.indexOf(a.effort as string) - EFFORTS.indexOf(b.effort as string));

  it("asks the described model once with no level set and once at each level it would list",
      async () => {
    const { testNewModel, requests } = tested(answered);
    const { result, entries } = await testNewModel(STATED);

    expect(result).toStrictEqual(passed(STATED, [null, "off", "high"]));
    // Workers AI takes "off" as the effort "none".
    expect(sent(requests)).toEqual(
        [{ cap: 2048 }, { effort: "none", cap: 2048 }, { effort: "high", cap: 2048 }]);
    for (let { url, headers, body } of requests) {
      expect(url).toBe("https://workers-binding.ai/ai-gateway/gateways/platform-gateway/" +
          "workers-ai/v1/chat/completions");
      expect(JSON.parse(headers.get("cf-aig-metadata")!))
          .toStrictEqual({ user: "admin@example.com" });
      expect(headers.get("cf-aig-skip-cache")).toBe("true");
      expect(body.model).toBe(STATED.id);
      expect(body.messages).toEqual([{ role: "user", content: "Reply with OK." }]);
    }
    // One entry a request.
    const ok = { ...LOGGED, modelId: STATED.id, outcome: "ok" };
    expect(entries).toEqual([ok, ok, ok]);
  });

  // A stored model's test asks for the default level. This one tests that level beside the rest.
  it("sets no level on the first request, whatever the deployment's default level is",
      async () => {
    const { testNewModel, requests, inDo } = tested(answered);
    await inDo(admin => admin.setDefaultReasoning("high", ACTOR));
    expect((await testNewModel(STATED)).result)
        .toStrictEqual(passed(STATED, [null, "off", "high"]));
    expect(sent(requests)).toEqual(
        [{ cap: 2048 }, { effort: "none", cap: 2048 }, { effort: "high", cap: 2048 }]);
  });

  it("tests the levels of the model it behaves like, when none is stated", async () => {
    const { testNewModel, requests } = tested(answered);
    const model = { ...ADDED, behavesLike: OPUS };
    expect((await testNewModel(model)).result)
        .toStrictEqual(passed(model, [null, "low", "medium", "high", "xhigh", "max"]));
    // Opus 5.5 takes a level as an effort. With none set it is asked for adaptive thinking, which
    // pi sends at the effort "high".
    expect(sent(requests)).toEqual(["low", "medium", "high", "high", "xhigh", "max"].map(
        effort => ({ thinking: "adaptive", effort, cap: 2048 })));
  });

  it("sends the one request for a model that would list no level", async () => {
    const { testNewModel, requests } = tested(answered);
    const { result, entries } = await testNewModel(PLAIN);
    expect(result).toStrictEqual(passed(PLAIN, [null]));
    expect(sent(requests)).toEqual([{ cap: 2048 }]);
    expect(entries).toEqual([{ ...LOGGED, modelId: PLAIN.id, outcome: "ok" }]);
  });

  it("reports a level the provider refuses as that level's result, beside the others",
      async () => {
    const { testNewModel, requests } = tested(async request => {
      const { reasoning_effort } = await request.json() as { reasoning_effort?: string };
      return reasoning_effort === "high"
          ? new Response("This model takes no\n effort above none.", { status: 400 })
          : completion("OK");
    });
    const { result, entries } = await testNewModel(STATED);
    expect(result).toStrictEqual([
      ...passed(STATED, [null, "off"]),
      {
        model: STATED.id, ok: false, status: 400, reasoning: "high",
        message: "400 This model takes no effort above none.",
      },
    ]);
    expect(requests).toHaveLength(3);
    const ok = { ...LOGGED, modelId: STATED.id, outcome: "ok" };
    expect(entries.filter(entry => entry.outcome === "ok")).toEqual([ok, ok]);
    expect(entries.filter(entry => entry.outcome !== "ok"))
        .toEqual([{ ...LOGGED, modelId: STATED.id, outcome: "error", statusCode: 400 }]);
  });

  // What is tested is the model as it would be stored, not as it was sent.
  it("asks the model by the ID, the levels and the output limit it would be stored with",
      async () => {
    const { testNewModel, requests } = tested(answered);
    const stored = { ...STATED, outputLimit: 1000 };
    const { result } = await testNewModel({
      ...stored, id: `  ${STATED.id} `, capabilities: { reasoningLevels: ["high", "off", "high"] },
    });
    expect(result).toStrictEqual(passed(stored, [null, "off", "high"]));
    // A response is capped at the model's own limit, where that is under the test's.
    expect(sent(requests)).toEqual(
        [{ cap: 1000 }, { effort: "none", cap: 1000 }, { effort: "high", cap: 1000 }]);
    expect(requests.map(({ body }) => body.model)).toEqual([STATED.id, STATED.id, STATED.id]);
  });

  it("stores nothing", async () => {
    const { testNewModel, requests, put, inDo } = tested(answered);
    await inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR));
    put.mockClear();
    const before = await inDo(admin => admin.getAdminConfig());

    await testNewModel(STATED);
    expect(requests).toHaveLength(3);
    expect(await inDo(admin => admin.getAdminConfig())).toStrictEqual(before);
    expect(put).not.toHaveBeenCalled();
  });

  it("leaves the model to be added as it was described, with the levels that were tested",
      async () => {
    const { testNewModel, inDo, stored, settings } = tested(answered);
    const { result } = await testNewModel(STATED);

    await inDo(admin => admin.addGatewayModel(STATED, ACTOR));
    expect(await stored()).toStrictEqual({ modelModes: {}, addedModels: [STATED] });
    expect(await settings()).toStrictEqual({});
    const model = shownModel(await inDo(admin => admin.getSettings("admin")), STATED.id)!;
    expect(model).toMatchObject({ ...STATED, mode: "enabled", added: true });
    expect(result.map(({ reasoning }) => reasoning)).toEqual([null, ...model.reasoningLevels]);
  });

  it.each<[string, GatewayModel, string]>([
    ["a malformed model", { ...ADDED, id: "claude-new", contextWindow: 1.5 },
      "Invalid model: it needs an ID and a name, neither over-long, and token limits that are " +
      "positive integers. The ID of a model it behaves like can't be over-long either."],
    ["a suggested model's ID", { ...ADDED, id: OPUS }, `"${OPUS}" is already a suggested model.`],
    ["an added model's ID", { ...ADDED, name: "Second" },
      '"claude-test" is already an added model.'],
    ["a model to behave like that the runtime does not know",
      { ...ADDED, id: "claude-new", behavesLike: "claude-nope" },
      '"claude-nope" is not a model the runtime knows under provider "anthropic", so ' +
      '"claude-new" can\'t behave like it.'],
    ["a provider that is off", { ...ADDED, id: "gpt-test", provider: "openai" },
      'Provider "openai" is not enabled on this deployment.'],
    ["a window that leaves a prompt no room",
      { ...ADDED, id: "claude-new", contextWindow: 8000, outputLimit: 8000 },
      'The "Claude Test" model\'s context window leaves no room for a prompt: 8000 tokens of ' +
      "it are reserved for the response. Give the model an output limit under its context " +
      "window."],
  ])("refuses %s in addGatewayModel's words, without a request", async (_, model, message) => {
    const { inDo, fetch } = tested(answered);
    await inDo(admin => admin.addGatewayModel(ADDED, ACTOR));
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(inDo(admin => admin.testNewGatewayModel(model, "admin@example.com")))
          .rejects.toThrow(new Error(message));
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
    await expect(inDo(admin => admin.addGatewayModel(model, ACTOR)))
        .rejects.toThrow(new Error(message));
    expect(fetch).not.toHaveBeenCalled();
  });

  it("throws outside AI Gateway mode, whatever the model", async () => {
    const { inDo } = adminSettings({});
    for (let model of [STATED, { ...STATED, id: " " }]) {
      await expect(inDo(admin => admin.testNewGatewayModel(model, "admin@example.com")))
          .rejects.toThrow(new Error(NOT_GATEWAY));
    }
  });

  // The requests are out for as long as thirty seconds, which no other admin call waits for.
  // None is answered before all three are out, which requests sent in turn would never be.
  it("sends the requests together, and lets the config be read and changed while they are out",
      async () => {
    const requested = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    let out = 0;
    const { inDo } = tested(async () => {
      if (++out === 3) requested.resolve();
      await answer.promise;
      return completion("OK");
    });
    const logged = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await inDo(async admin => {
        const test = admin.testNewGatewayModel(STATED, "admin@example.com");
        await requested.promise;
        await admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR);
        const view = (await admin.getSettings("admin")).gatewayModels!;
        expect(view.models.find(model => model.id === "claude-fable-5-2")?.mode).toBe("hidden");
        answer.resolve();
        expect(await test).toStrictEqual(passed(STATED, [null, "off", "high"]));
      });
    } finally {
      logged.mockRestore();
    }
  });
});

describe("AdminSettings outside AI Gateway mode", () => {
  it("has no gateway models to show, and refuses to change any", async () => {
    const { inDo, stored, settings, put } = adminSettings({});
    expect((await inDo(admin => admin.getSettings("admin"))).gatewayModels).toBeUndefined();

    await expect(inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR)))
        .rejects.toThrow(NOT_GATEWAY);
    await expect(inDo(admin => admin.addGatewayModel(ADDED, ACTOR))).rejects.toThrow(NOT_GATEWAY);
    await inDo(admin => admin.updateAdminConfig({ addedModels: [ADDED] }, ACTOR));
    put.mockClear();
    await expect(inDo(admin => admin.removeGatewayModel("claude-test", ACTOR)))
        .rejects.toThrow(NOT_GATEWAY);
    await expect(inDo(admin => admin.setUserModelsEnabled(false, ACTOR)))
        .rejects.toThrow(NOT_GATEWAY);
    await expect(inDo(admin => admin.setModelsDevSuggestions(true, ACTOR)))
        .rejects.toThrow(NOT_GATEWAY);
    await expect(inDo(admin =>
        admin.setGatewayModelSettings("claude-test", { reasoning: "low" }, ACTOR)))
        .rejects.toThrow(NOT_GATEWAY);
    await expect(inDo(admin => admin.setDefaultReasoning("low", ACTOR)))
        .rejects.toThrow(NOT_GATEWAY);
    await expect(inDo(admin => admin.setGatewayProviderEnabled("openai", true, ACTOR)))
        .rejects.toThrow(NOT_GATEWAY);
    await expect(inDo(admin => admin.setGatewayProviderOrder(["openai"], ACTOR)))
        .rejects.toThrow(NOT_GATEWAY);
    await expect(inDo(admin => admin.setGatewayModelOrder("openai", [], ACTOR)))
        .rejects.toThrow(NOT_GATEWAY);
    await expect(inDo(admin => admin.testGatewayProvider("anthropic", "admin")))
        .rejects.toThrow(NOT_GATEWAY);
    await expect(inDo(admin => admin.testGatewayModel("claude-fable-5-2", "admin")))
        .rejects.toThrow(NOT_GATEWAY);
    expect(await inDo(admin => admin.getAdminConfig().addedProviders)).toStrictEqual([]);
    expect(await settings()).toStrictEqual({});
    expect(await inDo(admin => admin.getAdminConfig().defaultReasoning)).toBeNull();
    expect(await stored()).toEqual({ modelModes: {}, addedModels: [ADDED] });
    expect(await inDo(admin => admin.getAdminConfig().userModelsEnabled)).toBe(true);
    expect(await inDo(admin => admin.getAdminConfig().modelsDevSuggestions)).toBe(false);
    expect(put).not.toHaveBeenCalled();
  });
});

describe("AdminSettings with ADMIN_CONFIG_SEED", () => {
  const SEED = {
    modelModes: { "claude-sonnet-5": "enabled" },
    modelSettings: { "claude-opus-5-5": { compactionInputBudget: 300000 } },
  };
  const NEW_SEED = { modelSettings: { "claude-opus-5-5": { compactionInputBudget: 200000 } } };
  // The same storage, deployed again with `seed`.
  const redeployed = (name: string, seed: object) =>
      adminSettings({ ...GATEWAY, ADMIN_CONFIG_SEED: JSON.stringify(seed) }, name);

  it("starts from the seed", async () => {
    const { stored, settings, mirror } =
        adminSettings({ ...GATEWAY, ADMIN_CONFIG_SEED: JSON.stringify(SEED) });
    expect(await stored()).toEqual({ modelModes: SEED.modelModes, addedModels: [] });
    expect(await settings()).toEqual(SEED.modelSettings);
    expect(mirror.current).toBeNull();
  });

  it("follows a changed seed after writes that change no model setting", async () => {
    const { inDo, name, mirror } = redeployed(`seed-bootstrap-${++counter}`, SEED);
    // What the first request's bundled-format promotion does: a config write, no model change.
    await inDo(admin => admin.updateAdminConfig({ siteName: "acme" }, ACTOR));
    expect(parseAdminConfig(mirror.current).modelsSaved).toBe(false);

    const again = redeployed(name, NEW_SEED);
    expect(await again.settings()).toEqual(NEW_SEED.modelSettings);
    expect((await again.stored()).modelModes).toEqual({});
    expect(await again.inDo(admin => admin.getAdminConfig().siteName)).toBe("acme");
  });

  it("stores the seed with the first model change, and ignores it from then on", async () => {
    const { inDo, name, mirror } = redeployed(`seed-saved-${++counter}`, SEED);
    await inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR));
    let expectedModes = { ...SEED.modelModes, "claude-fable-5-2": "hidden" };
    let mirrored = parseAdminConfig(mirror.current);
    expect(mirrored.modelsSaved).toBe(true);
    expect(mirrored.modelModes).toEqual(expectedModes);
    expect(mirrored.modelSettings).toEqual(SEED.modelSettings);

    const again = redeployed(name, NEW_SEED);
    expect((await again.stored()).modelModes).toEqual(expectedModes);
    expect(await again.settings()).toEqual(SEED.modelSettings);
  });

  it("lets an admin clear a seeded setting", async () => {
    const { inDo, settings } = adminSettings({ ...GATEWAY, ADMIN_CONFIG_SEED: SEED });
    await inDo(admin => admin.setGatewayModelSettings("claude-opus-5-5", {}, ACTOR));
    expect(await settings()).toEqual({});
  });

  it("keeps following the seed when the first write fails to reach KV", async () => {
    const { inDo, name, mirror } = redeployed(`seed-failed-${++counter}`, SEED);
    mirror.fail = true;
    await expect(inDo(admin => admin.setGatewayModelMode("claude-fable-5-2", "hidden", ACTOR)))
        .rejects.toThrow("KV unavailable");
    expect(await inDo(admin => admin.getAdminConfig().modelsSaved)).toBe(false);

    const again = redeployed(name, NEW_SEED);
    expect(await again.settings()).toEqual(NEW_SEED.modelSettings);
  });
});
