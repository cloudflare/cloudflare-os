// The per-binding gatekeeper Durable Object: one instance per binding of one Acme Service
// connection. It owns the binding's action journal, pins the user the connection belongs to, and
// mints the capabilities gadgets hold (acme-session.ts). Every request to the provider runs
// through the account's credential source.

import { DurableObject, type RpcStub } from "cloudflare:workers";
// #if hooks
import { restore } from "cloudflare:workers";
// #endif
import { validateRpc } from "capnweb-validate";
import type {
  ActionKind, ApplyActionsResult, ApprovalQueue, BranchView, Gatekeeper, GatekeeperUserVerifier, GitCache,
  ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import { ActionJournal, type ActionRejection } from "@gadgets/gatekeeper-kit/actions";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import { actions, type AcmeAction, type AcmeActionHost } from "./acme-actions";
import { createApi } from "./acme-api";
import { accountSource, accountStub, type AcmeVerifierApi, type Identity } from "./acme-credentials";
import type { Env } from "./acme-env";
// #if hooks
import { hooksConfigured } from "./acme-hook-driver";
import { HOOKS_NOT_CONFIGURED, AcmeHookDeliveryImpl, hookDescription, type AcmeHookDelivery, type HookScope } from "./acme-hooks";
// #endif
import { itemSubresourceId, type AcmeGatekeeperImplProps } from "./acme-resources";
import { AcmeItemImpl, type SessionHost } from "./acme-session";
import { itemUrl } from "./acme-urls";
import type { AcmeItem } from "./types";
import TYPES_CODE from "./types.txt";

/** How long the connected identity is trusted in memory before the account is asked again. */
const IDENTITY_MEMO_MS = 60 * 1000;

// Storage keys of this class's own. The kit's journal owns those under `acme:`.
const PINNED_KEY = "pinned";

@validateRpc()
export class AcmeGatekeeperImpl extends DurableObject<Env, AcmeGatekeeperImplProps>
  implements Gatekeeper<AcmeItem> {
  readonly #creds = accountSource(this.ctx.exports, this.ctx.props.userObjectId);
  readonly #journal = new ActionJournal<AcmeAction>(this.ctx.storage.kv, { namespace: "acme" });
  #identity?: { value: Identity; at: number };

  // Each observer's own connection answers for the IDs a read reported.
  readonly #verifyAccess = observerAccessVerifier<AcmeVerifierApi>({
    hasCollectionAccess: (verifier, ids) => verifier.checkSubresourceAccess([...ids]),
  });

  // What apply handlers may do. A plain object, not this class: its stub is the overseer's.
  readonly #actionHost: AcmeActionHost = {
    write: async op => {
      await this.#me();
      return await this.#creds.run(creds => op(createApi(creds.accessToken, "write")));
    },
  };

  readonly #actions = actions.bind(this.#journal, this.#actionHost);

  readonly #sessionHost: SessionHost = {
    read: async op => {
      await this.#me();
      return await this.#creds.run(creds => op(createApi(creds.accessToken)), { replayable: true });
    },
    fence: async () => ({ generation: (await this.#me()).userId }),
    // #if hooks
    subscribe: async (queue, hook) => {
      if (!hooksConfigured(this.env)) throw new Error(HOOKS_NOT_CONFIGURED);
      // Refuses a binding its connection no longer matches before the user is asked.
      await this.#me();
      const scope: HookScope = { itemId: this.ctx.props.itemId };
      using delivery: RpcStub<AcmeHookDelivery> = await this.ctx.restore(scope);
      const controller = this.ctx.exports.AcmeHookController({ props: {
        key: crypto.randomUUID(), userObjectId: this.ctx.props.userObjectId, itemId: scope.itemId, delivery,
      } });
      // @ts-expect-error Workers widens the controller's hook type across bindHook RPC.
      await queue.bindHook(controller, hook, hookDescription(scope));
    },
    // #endif
  };

  async describe(): Promise<ResourceDescription> {
    // Descriptions are visible outside observation authorization, so they name objects by ID only.
    return {
      url: itemUrl(this.ctx.props.itemId),
      title: `Acme Service item ${this.ctx.props.itemId}`,
      snippet: "Acme Service",
      suggestedBindingName: "ACME_ITEM",
      tsType: "AcmeItem",
      // #if hooks
      hookTsType: "AcmeEventHook",
      // #endif
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#actions.autoApprovableKinds();
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>, branch?: BranchView): Promise<AcmeItem> {
    const kept = approvalQueue.dup();
    try {
      return new AcmeItemImpl(
        this.#sessionHost, kept, await this.#actions.session(kept, branch), this.ctx.props.itemId,
      );
    } catch (error) {
      kept[Symbol.dispose]();
      throw error;
    }
  }
  // #if hooks

  /** The target of a hook's delivery stub, minted by `SessionHost.subscribe` with the hook's scope. */
  [restore](scope: HookScope): AcmeHookDelivery {
    return new AcmeHookDeliveryImpl(this.#sessionHost, scope);
  }
  // #endif

  async applyActions(branch: BranchView, actions: number[], cache: RpcStub<GitCache>): Promise<ApplyActionsResult> {
    // Fenced on the user the binding is pinned to, as each action was submitted (see `actions`).
    const { userId } = await this.#me();
    return await this.#actions.applyList(branch, actions, { gitCache: cache, generation: userId });
  }

  async stageActions(branch: BranchView, actions: number[]): Promise<void> {
    await this.#actions.stageList(branch, actions);
  }

  async rejectAction(actionId: number): Promise<ActionRejection> {
    return await this.#actions.rejectAction(actionId);
  }

  async revertAction(_actionId: number): Promise<{ message: string; canRetry: boolean }> {
    return { message: "Acme Service changes can't be undone automatically.", canRetry: false };
  }

  /** A new gatekeeper: no read was ever made without reporting its subresources. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  /**
   * Allows an observer only if their own connection can read every subresource (see
   * `UserAccount.checkSubresourceAccess`). Fails the whole call for an ID this binding never
   * reports rather than guess what it names.
   */
  async verifyObserverAccess(
      observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
      subresources: string[]): Promise<{ allowedObserverIds: string[] }> {
    const reported = itemSubresourceId(this.ctx.props.itemId);
    if (subresources.some(id => id !== reported)) {
      throw new Error("This binding was asked about a subresource it never reported.");
    }
    return await this.#verifyAccess(observers, subresources);
  }

  /** Compatibility only: observers are authorized per read, in verifyObserverAccess(). */
  async addObserver(_id: string, _user: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  /** Compatibility only: there is no observer state to remove. */
  async removeObserver(_id: string): Promise<void> {}

  /**
   * The connected user, pinned at the binding's first use. The account already refuses a reconnect
   * as anyone else; the pin keeps a binding from following one regardless.
   */
  async #me(): Promise<Identity> {
    const now = Date.now();
    if (this.#identity && now - this.#identity.at < IDENTITY_MEMO_MS) return this.#identity.value;
    const identity = await accountStub(this.ctx.exports, this.ctx.props.userObjectId).getIdentity();
    const kv = this.ctx.storage.kv;
    const pinned = kv.get<string>(PINNED_KEY);
    if (pinned === undefined) {
      kv.put<string>(PINNED_KEY, identity.userId);
    } else if (pinned !== identity.userId) {
      throw new Error("This binding was made for a different Acme Service user than its connection now uses. " +
        "Remove it and bind the resource again.");
    }
    this.#identity = { value: identity, at: now };
    return identity;
  }
}
