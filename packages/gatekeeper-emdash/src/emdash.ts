import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { validateRpc, skipRpcValidation } from "capnweb-validate";
import {
  workerVersionTag,
  requestedResourceUrlPatterns,
  resourceTypeUrlPattern,
  type GatekeeperVendor as Vendor,
  type AccountDescription,
  type GatekeeperUser,
  type Gatekeeper,
  type GatekeeperUserVerifier,
  type GatekeeperConnectCallback,
  type GatekeeperConnectOptions,
  type ResourceConfiguratorFrame,
  type SupportedResource,
  type VendorDescription,
  type ResourceDescription,
  type ApprovalQueue,
  type BranchView,
  type GitCache,
  type ActionKind,
} from "@gadgets/workshop-shared/gatekeeper";
import { McpGatekeeperUserBase, mcpGatekeeperUserContext } from "@gadgets/mcp-shared/user";
import { generateNonce } from "@gadgets/mcp-shared/connect-nonce";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import { baseUrl } from "./connect";
import {
  resources,
  parseGrant,
  sessionTypes,
  optionalWritePermission,
  type Grant,
  type Root,
} from "./resources";
import { digest, EmDashApi, sessionEnv } from "./wire";
import { Picker, pinGrant } from "./picker";
import { openSession } from "./capabilities";
import { Session, Actions, allowedKinds } from "./session";
import { checkObserverBatches } from "./access";
import types from "./types.txt";
import resourceHtml from "./generated/resource-configurator-ui.txt";
import pluginsHtml from "./generated/plugins-configurator-ui.txt";
export { default, EmDashAccount } from "./connect";

const avatar = {
  url:
    "data:image/svg+xml," +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><rect width="48" height="48" rx="11" fill="#26392f"/><path d="M10 21h28v6H10z" fill="#c3fa75"/></svg>',
    ),
};
const supported = () => resources.map((r) => r.resource);
function requestedIds(options?: GatekeeperConnectOptions) {
  const patterns = requestedResourceUrlPatterns(options, supported());
  if (!patterns) return supported().map((r) => r.id);
  return patterns.map((pattern) => {
    const resource = supported().find((r) => r.urlPattern === pattern);
    if (!resource) throw new Error("Unknown EmDash resource type.");
    return resource.id;
  });
}

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Env> implements Vendor {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "EmDash",
      url: "https://emdashcms.com",
      logo: avatar,
      color: "#26392f",
      tagline: "Edit and publish your EmDash site",
      description:
        "Manage articles, media and navigation, review comments, or connect specific administration and plugin tools.",
    };
  }
  async versionTag() {
    return workerVersionTag(this.env);
  }
  async connectAccount(
    callback: Fetcher<GatekeeperConnectCallback>,
    options?: GatekeeperConnectOptions,
  ) {
    const id = this.ctx.exports.EmDashAccount.newUniqueId();
    const nonce = generateNonce();
    const ids = requestedIds(options);
    if (!ids.length) throw new Error("Select an EmDash resource to connect.");
    const selected =
      options?.resourceTypeIds !== undefined || options?.resourceUrlPatterns !== undefined;
    await this.ctx.exports.EmDashAccount.get(id).beginSite(callback, nonce, ids, selected);
    return { url: baseUrl(this.env) + "/" + id.toString() + "/" + nonce };
  }
  async getSupportedResources(): Promise<SupportedResource[]> {
    return supported();
  }
  async getTypeScriptTypes() {
    return types;
  }
}

@validateRpc()
export class GatekeeperUserImpl extends McpGatekeeperUserBase<Env> implements GatekeeperUser {
  #account() {
    const accounts = this.ctx.exports.EmDashAccount;
    return accounts.get(accounts.idFromString(this.ctx.props.accountObjectId));
  }
  protected [mcpGatekeeperUserContext]() {
    return { account: this.#account(), avatar, baseUrl: baseUrl(this.env) };
  }
  async getSupportedResources(): Promise<SupportedResource[]> {
    return supported();
  }
  override async describe(): Promise<AccountDescription> {
    // Workshop deduplicates accounts by uniqueName. Two independent grants
    // can share a site and user. Only the account object survives a reconnect.
    const account = this.#account();
    const [server, grantedResourceTypeIds, hash] = await Promise.all([
      account.getServer(),
      account.grants(),
      digest(["emdash-grant", this.ctx.props.accountObjectId]),
    ]);
    return {
      displayName: server.serverName,
      uniqueName: new URL(server.endpoint).host + " · " + hash.slice(0, 16),
      avatar,
      grantedResourceTypeIds,
    };
  }
  override async ensureResources(resourceTypeIds: string[]) {
    const ids = requestedIds({ resourceTypeIds });
    const nonce = generateNonce();
    if (!(await this.#account().expand(nonce, ids))) return {};
    return { url: baseUrl(this.env) + "/" + this.ctx.props.accountObjectId + "/" + nonce };
  }
  async #requireGrant(ids: string[]) {
    const granted = await this.#account().grants();
    if (!ids.some((id) => granted.includes(id)))
      throw new Error("Grant access to this EmDash resource type first.");
    return granted;
  }
  async #api() {
    const account = this.#account();
    return new EmDashApi(
      new URL((await account.getServer()).endpoint).origin,
      account,
      undefined,
      undefined,
      sessionEnv(this.env),
    );
  }
  async getGatekeeperClassFor(
    url: string,
  ): Promise<{ class: DurableObjectClass<Gatekeeper<unknown>>; resource: SupportedResource }> {
    const identity = await this.#account().identity();
    const api = await this.#api();
    const parsed = parseGrant(url, api.origin);
    await this.#requireGrant([parsed.resource.id]);
    const grant = await pinGrant(api, parsed);
    await this.#account().epoch(identity);
    const props = { ...this.ctx.props, grant, identity };
    return { class: this.ctx.exports.EmDashGatekeeper({ props }), resource: parsed.resource };
  }
  async startResourceConfigurator(resourceTypeId: string): Promise<ResourceConfiguratorFrame> {
    const pattern = resourceTypeUrlPattern(supported(), resourceTypeId);
    const selected = resources.find((r) => r.resource.urlPattern === pattern);
    if (!selected) throw new Error("Unknown EmDash resource type.");
    const card = resources.filter((r) => r.card === selected.card).map((r) => r.resource.id);
    const granted = await this.#requireGrant(card);
    return {
      iframeHtml: selected.kind === "PluginTools" ? pluginsHtml : resourceHtml,
      ui: new RpcStub(new Picker(await this.#api(), selected, granted)),
    };
  }
  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.EmDashVerifier({ props: this.ctx.props });
  }
}
interface AccessVerifier extends GatekeeperUserVerifier {
  check(ids: string[]): Promise<boolean[]>;
}
@validateRpc()
export class EmDashVerifier
  extends WorkerEntrypoint<Env, { accountObjectId: string }>
  implements AccessVerifier
{
  async check(ids: string[]) {
    const accounts = this.ctx.exports.EmDashAccount;
    const account = accounts.get(accounts.idFromString(this.ctx.props.accountObjectId));
    // One service binding call per observer. Each batch starts a separate
    // Durable Object request with its own budget for calls to the site.
    return checkObserverBatches(ids, (batch) => account.checkObserverBatch(batch));
  }
}

type Props = { accountObjectId: string; grant: Grant; identity: string };
@validateRpc()
export class EmDashGatekeeper extends DurableObject<Env, Props> implements Gatekeeper<RpcTarget> {
  #host?: Actions;
  #account() {
    const accounts = this.ctx.exports.EmDashAccount;
    return accounts.get(accounts.idFromString(this.ctx.props.accountObjectId));
  }
  #actions() {
    if (this.#host) return this.#host;
    const { grant, identity } = this.ctx.props;
    return (this.#host = new Actions(
      this.ctx.storage,
      new EmDashApi(grant.origin, this.#account(), identity, undefined, sessionEnv(this.env)),
      grant,
    ));
  }
  async describe(): Promise<ResourceDescription> {
    const { ref, origin, url, tools } = this.ctx.props.grant;
    const selection = tools
      ? Object.keys(tools).join(", ")
      : [ref.collection, ref.id, ref.locale].filter(Boolean).join("/");
    const resource = resources.find((r) => r.kind === ref.kind)!.resource;
    return {
      url,
      title: [resource.title, selection, new URL(origin).host].filter(Boolean).join(" · "),
      snippet: ref.collectionId
        ? "Read-only access to the original collection ID. Bind by slug for edits."
        : resource.description,
      suggestedBindingName: "EMDASH_" + ref.kind.toUpperCase(),
      tsType: "EmDash" + ref.kind,
    };
  }
  async getTypeScriptTypes() {
    return sessionTypes(types, this.ctx.props.grant.ref.kind);
  }
  async getAutoApprovableActions(): Promise<ActionKind[]> {
    const { grant, identity } = this.ctx.props;
    const permission = optionalWritePermission(grant.ref.kind);
    if (permission && !(await this.#account().canWrite(identity, permission))) return [];
    if (grant.ref.kind === "Transfers" || grant.ref.kind === "Import")
      return allowedKinds(grant, await this.#account().canWrite(identity, "transfer:analyze"));
    return allowedKinds(grant);
  }
  async startSession(queue: RpcStub<ApprovalQueue>, branch?: BranchView) {
    const ref = this.ctx.props.grant.ref;
    return openSession(ref.kind as Root, await Session.open(this.#actions(), ref, queue, branch));
  }
  async applyActions(branch: BranchView, ids: number[], cache: RpcStub<GitCache>) {
    return this.#actions().applyList(branch, ids, cache);
  }
  stageActions(branch: BranchView, ids: number[]) {
    return this.#actions().bound.stageList(branch, ids);
  }
  rejectAction(id: number) {
    return this.#actions().bound.rejectAction(id);
  }
  async revertAction(_id: number): Promise<void> {
    throw new Error("EmDash changes cannot be reverted automatically.");
  }
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }
  async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>) {}
  async removeObserver(_id: string) {}
  readonly #verify = observerAccessVerifier({
    hasCollectionAccess: (verifier: Fetcher<AccessVerifier>, ids) => verifier.check([...ids]),
  });
  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ) {
    return this.#verify(observers, subresources);
  }
}
