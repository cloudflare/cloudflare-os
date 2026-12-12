import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SlackApi, SlackApiError, type SlackInstallation, type SlackOAuthGrant } from "./slack-api";
import { stageCredentials } from "@gadgets/gatekeeper-kit/credential-stage";
import { getGrantedResourceTypeIds } from "@gadgets/workshop-shared/gatekeeper";

// These tests exercise binding/observer behavior in Node; the production RPC schema is checked
// separately by the Worker prebuild. The only emulation here is the Workers hosting surface.
vi.mock("cloudflare:workers", () => {
  class Entrypoint {
    constructor(public ctx: unknown, public env: unknown) {}
  }
  class Target { [Symbol.dispose]() {} }
  class Stub { dup() { return this; } }
  return { WorkerEntrypoint: Entrypoint, DurableObject: Entrypoint, RpcTarget: Target, RpcStub: Stub };
});
vi.mock("capnweb-validate", () => ({
  validateRpc: () => (target: unknown) => target,
  skipRpcValidation: () => (target: unknown) => target,
}));
vi.mock("./types.txt", () => ({ default: "" }));
vi.mock("./generated/workspace-configurator-ui.txt", () => ({ default: "" }));
vi.mock("./generated/conversation-configurator-ui.txt", () => ({ default: "" }));
vi.mock("./generated/thread-configurator-ui.txt", () => ({ default: "" }));

const {
  SlackUserImpl, SlackWorkspaceGatekeeperImpl, SlackConversationGatekeeperImpl,
  SlackThreadGatekeeperImpl, SlackVerifier, UserAccount, GatekeeperVendor,
} = await import("./slack");

class MemoryKv {
  values = new Map<string, unknown>();
  get<T>(key: string): T | undefined { return this.values.get(key) as T | undefined; }
  put<T>(key: string, value: T) { this.values.set(key, value); }
  delete(key: string) { this.values.delete(key); }
  list<T>({ prefix }: { prefix: string }): Map<string, T> {
    return new Map([...this.values].filter(([key]) => key.startsWith(prefix))) as Map<string, T>;
  }
}

let installation: SlackInstallation;
let workspaces: { id: string; name: string }[];
const token = { token: "user-token", expires: new Date("2999-01-01") };

function context(initialProps: Record<string, unknown>) {
  let kv = new MemoryKv();
  let account = {
    getTeamId: async () => installation.teamId,
    getInstallation: async () => installation,
    getAccessToken: async () => token,
  };
  let exports = {
    UserAccount: { idFromString: (id: string) => id, get: () => account },
    SlackWorkspaceGatekeeperImpl: vi.fn(({ props }) => props),
    SlackConversationGatekeeperImpl: vi.fn(({ props }) => props),
    SlackThreadGatekeeperImpl: vi.fn(({ props }) => props),
  };
  return {
    props: initialProps,
    storage: { kv, deleteAll: () => kv.values.clear(), deleteAlarm: () => {} },
    exports,
  };
}

beforeEach(() => {
  installation = { teamId: "", isEnterpriseInstall: true, enterpriseId: "EORG" };
  workspaces = [{ id: "TONE", name: "One" }, { id: "TTWO", name: "Two" }];
  vi.spyOn(SlackApi.prototype, "listWorkspaces").mockImplementation(async () => workspaces);
  vi.spyOn(SlackApi.prototype, "getWorkspaceInfo").mockImplementation(async function (this: SlackApi) {
    let teamId = await this.workspaceTeamId();
    return { teamId, name: teamId, domain: teamId.toLowerCase() };
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Slack resource binding identity", () => {
  it("retains the workspace from workspace and conversation URLs", async () => {
    let ctx = context({ userObjectId: "account" });
    let user = new SlackUserImpl(ctx as never, {} as never);
    await user.getGatekeeperClassFor("https://app.slack.com/client/TTWO");
    await user.getGatekeeperClassFor("https://app.slack.com/client/TONE/CONE");
    expect(ctx.exports.SlackWorkspaceGatekeeperImpl).toHaveBeenCalledWith({
      props: { userObjectId: "account", teamId: "TTWO", reportsSubresources: true },
    });
    expect(ctx.exports.SlackConversationGatekeeperImpl).toHaveBeenCalledWith({
      props: { userObjectId: "account", teamId: "TONE", conversationId: "CONE", reportsSubresources: true },
    });
    await expect(user.getGatekeeperClassFor("https://app.slack.com/client/EORG"))
        .rejects.toThrow("not an enterprise");
  });

  it("resolves a thread's workspace from its permalink host", async () => {
    let resolve = vi.spyOn(SlackApi.prototype, "workspaceIdForDomain").mockResolvedValue("TTWO");
    let ctx = context({ userObjectId: "account" });
    await new SlackUserImpl(ctx as never, {} as never)
        .getGatekeeperClassFor("https://two.slack.com/archives/CTWO/p123000001");
    expect(resolve).toHaveBeenCalledWith("two");
    expect(ctx.exports.SlackThreadGatekeeperImpl).toHaveBeenCalledWith({
      props: expect.objectContaining({ teamId: "TTWO", conversationId: "CTWO" }),
    });
  });

  it("pins a legacy workspace binding independently of later reconnects", async () => {
    installation = { teamId: "TONE" };
    let ctx = context({ userObjectId: "account" });
    let binding = new SlackWorkspaceGatekeeperImpl(ctx as never, {} as never);
    expect((await binding.describe()).url).toBe("https://app.slack.com/client/TONE");
    installation = { teamId: "TTWO", isEnterpriseInstall: false };
    expect((await binding.describe()).url).toBe("https://app.slack.com/client/TONE");
    expect(ctx.storage.kv.get("boundTeamId")).toBe("TONE");
  });

  it("recovers only an unambiguous legacy org workspace", async () => {
    let ctx = context({ userObjectId: "account" });
    let binding = new SlackWorkspaceGatekeeperImpl(ctx as never, {} as never);
    await expect(binding.describe()).rejects.toThrow("no unambiguous workspace");
    expect(ctx.storage.kv.get("boundTeamId")).toBeUndefined();
    workspaces = [{ id: "TTWO", name: "Two" }];
    expect((await binding.describe()).url).toBe("https://app.slack.com/client/TTWO");
  });

  it("does not redirect a selected binding after its workspace grant is removed", async () => {
    let binding = new SlackWorkspaceGatekeeperImpl(
        context({ userObjectId: "account", teamId: "TTWO" }) as never, {} as never);
    await binding.describe();
    workspaces = [{ id: "TONE", name: "One" }];
    await expect(binding.describe()).rejects.toMatchObject({ code: "team_access_not_granted" });
  });

  it("revalidates a long-lived cursor when its cached account credential reaches the refresh window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let ctx = context({ userObjectId: "account", teamId: "TONE" });
    let account = ctx.exports.UserAccount.get();
    let currentToken = { token: "org-token", expires: new Date(Date.now() + 60 * 60 * 1000) };
    let getAccessToken = vi.spyOn(account, "getAccessToken").mockImplementation(async () => currentToken);
    let read = vi.fn(async () => Response.json({ ok: true,
      members: [{ id: "WSELF", name: "ddr" }], response_metadata: { next_cursor: "next-page" } }));
    vi.stubGlobal("fetch", read);
    let queue = { dup() { return this; }, authorizeObservation: vi.fn(async () => undefined) };
    let session = await new SlackWorkspaceGatekeeperImpl(ctx as never, {} as never)
        .startSession(queue as never);
    let cursor = await session.listUsers();
    expect(await cursor.next()).toMatchObject([{ id: "WSELF" }]);
    let reads = read.mock.calls.length;
    installation = { teamId: "TTWO", isEnterpriseInstall: false };
    workspaces = [{ id: "TTWO", name: "Two" }];
    currentToken = { token: "workspace-token", expires: new Date(Date.now() + 12 * 60 * 60 * 1000) };
    vi.setSystemTime(Date.now() + 2 * 60 * 60 * 1000);
    await expect(cursor.next()).rejects.toMatchObject({ code: "team_access_not_granted" });
    expect(getAccessToken).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledTimes(reads);
    expect(queue.authorizeObservation).toHaveBeenCalledTimes(1);
    expect(ctx.storage.kv.get("boundTeamId")).toBe("TONE");
  });

  it("commits org metadata only when the staged reconnect is committed", async () => {
    let ctx = context({});
    let account = new UserAccount(ctx as never, {} as never);
    ctx.storage.kv.put("teamId", "TONE");
    ctx.storage.kv.put("teamName", "Old workspace");
    let grant: SlackOAuthGrant = { accessToken: token, grantedScopes: ["users:read"],
      userId: "WSELF", teamId: "", isEnterpriseInstall: true, enterpriseId: "EORG" };
    let stageId = stageCredentials(ctx.storage.kv, grant, Date.now());
    expect(await account.getInstallation()).toEqual({ teamId: "TONE" });
    await account.commitReconnect(stageId);
    expect(await account.getInstallation()).toEqual(installation);
    expect(ctx.storage.kv.get("teamName")).toBeUndefined();
  });

  it("preserves legacy narrow grants for new consent without claiming they can already be read", async () => {
    let ctx = context({});
    let account = new UserAccount(ctx as never, {} as never);
    ctx.storage.kv.put("accessToken", token);
    ctx.storage.kv.put("grantedScopes",
        ["users:read", "channels:history", "groups:history", "im:history", "mpim:history"]);
    expect(await account.getGrantedResourceUrlPatterns()).toEqual([]);
    expect(await account.getResourceUrlPatternsForReconnect())
        .toEqual(["https://*.slack.com/archives/:conversationId/:messageId"]);
    ctx.storage.kv.put("grantedScopes", [
      "users:read", "channels:read", "channels:history", "groups:read", "groups:history",
      "im:read", "im:history", "mpim:read", "mpim:history", "search:read",
    ]);
    expect(await account.getGrantedResourceUrlPatterns()).toEqual([]);
    expect(await account.getResourceUrlPatternsForReconnect()).toEqual([
      "https://app.slack.com/client/:teamId/:conversationId",
      "https://*.slack.com/archives/:conversationId/:messageId",
    ]);
  });

  it("returns empty grants without credentials or after revoke while preserving legacy connected grants", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ok: true })));
    let ctx = context({ userObjectId: "account" });
    let account = new UserAccount(ctx as never, {} as never);
    ctx.exports.UserAccount.get = () => account as never;
    let user = new SlackUserImpl(ctx as never, {} as never);
    let supported = await user.getSupportedResources();

    expect(await user.getResourceGrants()).toEqual({
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    });
    expect(await account.getResourceUrlPatternsForReconnect()).toEqual([]);

    // Pre-scope-tracking account: credentials exist, `grantedScopes` key is absent.
    ctx.storage.kv.put("accessToken", token);
    expect(await user.getResourceGrants()).toEqual({
      grantedResourceUrlPatterns: supported.map(r => r.urlPattern),
      grantedResourceTypeIds: supported.flatMap(r => r.id ? [r.id] : []),
    });
    expect(await account.getResourceUrlPatternsForReconnect())
        .toEqual(supported.map(r => r.urlPattern));

    await user.revoke();
    expect(await user.getResourceGrants()).toEqual({
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    });
    expect(await account.getResourceUrlPatternsForReconnect()).toEqual([]);
  });
});

describe("Slack org observer isolation", () => {
  it("checks the observer's selected workspace rather than enterprise equality", async () => {
    let binding = new SlackWorkspaceGatekeeperImpl(
        context({ userObjectId: "account", teamId: "TTWO" }) as never, {} as never);
    let observer = { hasWorkspaceAccess: vi.fn(async () => false) };
    await expect(binding.addObserver("observer", observer as never)).rejects.toThrow("not a member");
    expect(observer.hasWorkspaceAccess).toHaveBeenCalledWith("TTWO");
  });

  it("checks every conversation earlier reads recorded in that same workspace, pending or observed", async () => {
    let ctx = context({ userObjectId: "account", teamId: "TTWO" });
    let binding = new SlackWorkspaceGatekeeperImpl(ctx as never, {} as never);
    ctx.storage.kv.put("trackedConversation:COLD", "observed");
    ctx.storage.kv.put("trackedConversation:CPENDING", "pending");
    let observer = { hasWorkspaceAccess: vi.fn(async () => true),
      hasConversationAccess: vi.fn(async (id: string) => id === "COLD") };
    await expect(binding.addObserver("observer", observer as never)).rejects.toThrow("does not have access");
    expect(observer.hasConversationAccess).toHaveBeenCalledWith("COLD", "TTWO");
    expect(observer.hasConversationAccess).toHaveBeenCalledWith("CPENDING", "TTWO");
  });

  it("passes workspace identity into conversation and thread observer checks", async () => {
    let observer = { hasConversationAccess: vi.fn(async () => true) };
    let ctx = context({ userObjectId: "account", teamId: "TTWO", conversationId: "CTWO",
      threadTs: "123.000001", permalink: "https://two.slack.com/archives/CTWO/p123000001" });
    await new SlackConversationGatekeeperImpl(ctx as never, {} as never).addObserver("id", observer as never);
    await new SlackThreadGatekeeperImpl(ctx as never, {} as never).addObserver("id", observer as never);
    expect(observer.hasConversationAccess).toHaveBeenNthCalledWith(1, "CTWO", "TTWO");
    expect(observer.hasConversationAccess).toHaveBeenNthCalledWith(2, "CTWO", "TTWO");
  });

  it("treats workspace removal as denial but propagates transient failures", async () => {
    let verifier = new SlackVerifier(context({ userObjectId: "observer" }) as never, {} as never);
    workspaces = [{ id: "TONE", name: "One" }];
    expect(await verifier.hasWorkspaceAccess("TTWO")).toBe(false);
    expect(await verifier.hasConversationAccess("CTWO", "TTWO")).toBe(false);
    vi.spyOn(SlackApi.prototype, "listWorkspaces").mockRejectedValue(new SlackApiError("ratelimited", 429));
    await expect(verifier.hasWorkspaceAccess("TONE")).rejects.toMatchObject({ code: "ratelimited" });
  });
});


describe("Slack resource type grants", () => {
  const threadPattern = "https://*.slack.com/archives/:conversationId/:messageId";

  it.each([
    { patterns: [threadPattern], ids: ["thread"] },
    { patterns: [], ids: [] },
  ])("describes stable grants independently of the URL grammar: $ids", async ({ patterns, ids }) => {
    const ctx = { props: { userObjectId: "account" }, exports: { UserAccount: {
      idFromString: (id: string) => id,
      get: () => ({
        getUserId: async () => "user",
        getInstallation: async () => installation,
        getGrantedResourceUrlPatterns: async () => patterns,
      }),
    } } };
    vi.spyOn(SlackApi.prototype, "getAccountDescription").mockResolvedValue({
      uniqueName: "slack-user", avatar: { url: "" },
    });
    const user = new SlackUserImpl(ctx as never, {} as never);
    const description = await user.describe();
    expect(description.grantedResourceUrlPatterns).toEqual(patterns);
    expect(description.grantedResourceTypeIds).toEqual(ids);

    const apiSpy = vi.spyOn(SlackApi.prototype, "getAccountDescription");
    apiSpy.mockClear();
    expect(await user.getResourceGrants()).toEqual({
      grantedResourceUrlPatterns: patterns,
      grantedResourceTypeIds: ids,
    });
    expect(apiSpy).not.toHaveBeenCalled();
    const renamedResources = (await user.getSupportedResources()).map(r => ({ ...r, urlPattern: r.urlPattern + "/new-grammar" }));
    expect(getGrantedResourceTypeIds(description, renamedResources)).toEqual(ids);
  });
  it.each([
    { options: { resourceTypeIds: ["thread"] }, search: false },
    { options: { resourceTypeIds: [] }, search: false },
    { options: { resourceUrlPatterns: [threadPattern] }, search: false },
    { options: undefined, search: true },
  ])("requests only the selected OAuth scopes: $options", async ({ options, search }) => {
    const setCallback = vi.fn(async (_callback: unknown, _nonce: string, _scopes: string[]) => {});
    const ctx = { exports: { UserAccount: {
      newUniqueId: () => "account", get: () => ({ setCallback }),
    } } };
    const vendor = new GatekeeperVendor(ctx as never, { BASE_URL: "https://slack.test" } as never);
    await vendor.connectAccount({} as never, options);
    const scopes = setCallback.mock.calls[0]![2];
    expect(scopes).toContain("users:read");
    expect(scopes.includes("search:read")).toBe(search);
    if (options?.resourceTypeIds?.length === 0) expect(scopes).toEqual(["users:read"]);
    else expect(scopes).toContain("channels:history");
  });

  it("recognizes an existing grant by ID or legacy pattern without reconnecting", async () => {
    const prepareReconnect = vi.fn();
    const ctx = { props: { userObjectId: "account" }, exports: { UserAccount: {
      idFromString: (id: string) => id,
      get: () => ({ getGrantedResourceUrlPatterns: async () => [threadPattern], prepareReconnect }),
    } } };
    const user = new SlackUserImpl(ctx as never, {} as never);
    expect(await user.ensureResources(["thread"])).toEqual({});
    expect(await user.ensureResources([threadPattern])).toEqual({});
    expect(await user.ensureResources([])).toEqual({});
    expect(prepareReconnect).not.toHaveBeenCalled();
  });

  it("translates a grant upgrade by ID and rejects unknown IDs before reconnecting", async () => {
    const prepareReconnect = vi.fn(async (_nonce: string, _scopes: string[]) => {});
    const ctx = { props: { userObjectId: "account" }, exports: { UserAccount: {
      idFromString: (id: string) => id,
      get: () => ({ getGrantedResourceUrlPatterns: async () => [],
        getResourceUrlPatternsForReconnect: async () => [], prepareReconnect }),
    } } };
    const user = new SlackUserImpl(ctx as never, { BASE_URL: "https://slack.test" } as never);
    expect(await user.ensureResources(["thread"])).toHaveProperty("url");
    expect(prepareReconnect.mock.calls[0]![1]).toContain("channels:history");
    expect(prepareReconnect.mock.calls[0]![1]).not.toContain("search:read");
    await expect(user.ensureResources(["unknown"])).rejects.toThrow();
    expect(prepareReconnect).toHaveBeenCalledOnce();
  });
});
