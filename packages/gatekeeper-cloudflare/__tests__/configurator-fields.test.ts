// `clearFields` in the sandbox runtime only deletes the autocomplete's typed query
// (`packages/configurator-ui/src/runtime/store.ts`) -- it does not touch `values`.
// So a dependent field has to be nulled through `setValues` as well, and forgetting the second half
// is invisible: `isReady` still passes and `resourceUrl` still builds, just pairing the new account
// with the old account's Worker. This test drives the real `render` against a recording JSX runtime
// so that omission fails here instead of producing a binding that queries the wrong resource.

import { describe, expect, it, vi } from "vitest";

vi.mock("@gadgets/configurator-ui", () => {
  const runtimeComponent = (name: string) => Object.assign(() => undefined, { componentName: name });
  return {
    h: (component: unknown, props: unknown, ...children: unknown[]) =>
      ({ component, props: props ?? {}, children: children.flat() }),
    Fragment: runtimeComponent("Fragment"),
    Section: runtimeComponent("Section"),
    Field: runtimeComponent("Field"),
    Autocomplete: runtimeComponent("Autocomplete"),
    CheckboxList: runtimeComponent("CheckboxList"),
    Notice: runtimeComponent("Notice"),
  };
});

const { default: workerConfigurator } = await import(
  "../src/configurator/cloudflare-worker-configurator-ui.js"
);
const { default: workerScriptConfigurator } = await import(
  "../src/configurator/cloudflare-worker-script-configurator-ui.js"
);

type RenderedNode = { component: unknown; props: Record<string, unknown>; children: unknown[] };

function isNode(value: unknown): value is RenderedNode {
  return typeof value === "object" && value !== null && "props" in value && "children" in value;
}

function findActionInNode(
  node: unknown,
): { label: string; onClick: () => void } | undefined {
  if (!isNode(node)) return undefined;
  const action = node.props.action as { label: string; onClick: () => void } | undefined;
  if (action && typeof action.onClick === "function") return action;
  for (const child of node.children) {
    const found = findActionInNode(child);
    if (found) return found;
  }
  return undefined;
}

function makeDeferredBool(): { promise: Promise<boolean>; resolve: (value: boolean) => void } {
  let resolve!: (value: boolean) => void;
  const promise = new Promise<boolean>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Find the control the runtime would render for `name`, wherever it sits in the tree. */
function control(tree: unknown, name: string): Record<string, unknown> {
  if (!isNode(tree)) throw new Error(`No control named ${name} was rendered.`);
  if (tree.props.name === name) return tree.props;
  for (const child of tree.children) {
    try {
      return control(child, name);
    } catch {
      continue;
    }
  }
  throw new Error(`No control named ${name} was rendered.`);
}

/** Render at `values` and return the patches each control's `onChange` would apply. */
function renderWith(values: { accountId: string | null; workerName: string | null }) {
  const patches: Record<string, unknown>[] = [];
  const cleared: string[] = [];
  const tree = workerConfigurator.render({
    values,
    setValues: patch => void patches.push(patch),
    clearFields: (...names) => void cleared.push(...names),
    ensureResources: async () => { throw new Error("render must not request resources"); },
    ui: new Proxy({}, {
      get() { throw new Error("render must not call the ui capability"); },
    }) as never,
  });
  return { tree, patches, cleared };
}

describe("worker configurator field dependencies", () => {
  it("clears the selected Worker when the account changes", () => {
    const { tree, patches, cleared } = renderWith({
      accountId: "0123456789abcdef0123456789abcdef",
      workerName: "old-worker",
    });

    (control(tree, "accountId").onChange as (value: string) => void)("ffffffffffffffffffffffffffffffff");

    // Both halves matter: the query text so the field looks empty, the value so it *is* empty.
    expect(cleared).toContain("workerName");
    expect(patches).toEqual([{
      accountId: "ffffffffffffffffffffffffffffffff",
      workerName: null,
    }]);
  });

  it("is not ready once the account changed, so the stale pair cannot be submitted", () => {
    // The patch is applied over the *previous* values, the way the runtime's `setValues` does
    // (`values = { ...values, ...patch }`). Spreading over a fresh blank state instead would make
    // this pass whether or not the Worker was nulled.
    const before = {
      accountId: "0123456789abcdef0123456789abcdef",
      workerName: "old-worker",
    };
    const { tree, patches } = renderWith(before);
    expect(workerConfigurator.isReady!({ values: before })).toBe(true);

    (control(tree, "accountId").onChange as (value: string) => void)("ffffffffffffffffffffffffffffffff");

    expect(workerConfigurator.isReady!({ values: { ...before, ...patches[0] } })).toBe(false);
  });

  it("only offers Workers once an account is chosen", () => {
    const { tree } = renderWith({ accountId: null, workerName: null });

    expect(control(tree, "workerName").disabled).toBe(true);
  });
});
type Deferred<T> = {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  promise: Promise<T>;
};

type DeferredOptions = Deferred<{ value: string; title: string }[]>;

function makeDeferred<T = { value: string; title: string }[]>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { resolve, reject, promise };
}

describe("worker-script configurator loadOptions notice ordering", () => {
  it("ignores stale listWorkerScripts rejections after switching accounts and clears notice on latest success", async () => {
    const loads = new Map<string, DeferredOptions>();
    let state: Record<string, unknown> = {
      accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      scriptName: null,
      notice: null,
      adminAccess: "missing",
      grantError: null,
    };
    const setValues = (patch: Record<string, unknown>) => {
      state = { ...state, ...patch };
    };
    const ui = {
      listAccounts: async () => [],
      listWorkerScripts: (accountId: string) => {
        const d = makeDeferred();
        loads.set(accountId, d);
        return d.promise;
      },
      hasWorkerAdminAccess: async () => false,
    };

    const renderCurrent = () =>
      workerScriptConfigurator.render({
        values: { ...state } as never,
        setValues: setValues as never,
        clearFields: () => {},
        ensureResources: async () => false,
        ui: ui as never,
      }) as unknown as RenderedNode;

    // Start loading scripts for account A.
    const treeA = renderCurrent();
    const loadA = (control(treeA, "scriptName").loadOptions as (q: string) => Promise<unknown>)("");

    // Switch to account B and start its load before A settles.
    (control(treeA, "accountId").onChange as (v: string) => void)("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    const treeB = renderCurrent();
    const loadB = (control(treeB, "scriptName").loadOptions as (q: string) => Promise<unknown>)("");

    // Reject A first, then resolve B: B must not display A's stale error notice.
    loads.get("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")!.reject(new Error("Account A list failed"));
    await expect(loadA).rejects.toThrow("Account A list failed");
    expect(state.notice).toBeNull();

    loads.get("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")!.resolve([{ value: "worker-b", title: "worker-b" }]);
    await expect(loadB).resolves.toEqual([{ value: "worker-b", title: "worker-b" }]);
    expect(state.notice).toBeNull();

    // If a load rejects and a subsequent load from the same render succeeds, notice is cleared.
    const loadB2 = (control(treeB, "scriptName").loadOptions as (q: string) => Promise<unknown>)("x");
    loads.get("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")!.reject(new Error("Transient error"));
    await expect(loadB2).rejects.toThrow("Transient error");
    expect(state.notice).toBe("Transient error");

    const loadB3 = (control(treeB, "scriptName").loadOptions as (q: string) => Promise<unknown>)("xy");
    loads.get("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")!.resolve([{ value: "worker-b", title: "worker-b" }]);
    await expect(loadB3).resolves.toEqual([{ value: "worker-b", title: "worker-b" }]);
    expect(state.notice).toBeNull();
  });

  it("re-checks hasWorkerAdminAccess after ensureResources resolves false and treats rejection as cancellation (1396-P4-1)", async () => {
    const initialCheck = makeDeferred<boolean>();
    let checkCalls = 0;
    let grantedAfterPopup = true;
    let state: Record<string, unknown> = {
      accountId: "",
      scriptName: "",
      notice: null,
      adminAccess: "checking",
      grantError: null,
    };
    const setValues = (patch: Record<string, unknown>) => {
      state = { ...state, ...patch };
    };
    const ui = {
      listAccounts: async () => [],
      listWorkerScripts: async () => [],
      hasWorkerAdminAccess: () => {
        checkCalls += 1;
        if (checkCalls === 1) return initialCheck.promise;
        return Promise.resolve(grantedAfterPopup);
      },
    };

    const renderGrant = (ensureResources: () => Promise<boolean>) =>
      workerScriptConfigurator.render({
        values: { ...state } as never,
        setValues: setValues as never,
        clearFields: () => {},
        ensureResources,
        ui: ui as never,
      }) as unknown as RenderedNode;

    const findAction = (node: unknown): { label: string; onClick: () => void } | undefined => {
      if (!isNode(node)) return undefined;
      const action = node.props.action as { label: string; onClick: () => void } | undefined;
      if (action && typeof action.onClick === "function") return action;
      for (const child of node.children) {
        const found = findAction(child);
        if (found) return found;
      }
      return undefined;
    };

    // Trigger initial hasWorkerAdminAccess check (stays pending)
    renderGrant(async () => false);
    expect(checkCalls).toBe(1);

    // Render missing state to obtain the grant button, then click grant while initialCheck is still pending
    state = { ...state, adminAccess: "missing" };
    const ensureDeferred = makeDeferred<boolean>();
    const missingTree = renderGrant(() => ensureDeferred.promise);
    const grantAction = findAction(missingTree);
    expect(grantAction).toBeDefined();

    grantAction!.onClick();
    await Promise.resolve();
    expect(state.adminAccess).toBe("waiting");
    // Stale initial probe resolves false mid-grant: must NOT clobber "waiting"
    initialCheck.resolve(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(state.adminAccess).toBe("waiting");

    // Workshop resolves false after opening/completing the consent popup -> configurator re-checks ui.hasWorkerAdminAccess()
    ensureDeferred.resolve(false);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(checkCalls).toBe(2);
    expect(state.adminAccess).toBe("granted");
    expect(state.grantError).toBeNull();

    // Rejection from ensureResources (e.g. popup cancelled) sets missing + error immediately without polling
    grantedAfterPopup = false;
    state = { ...state, adminAccess: "missing", grantError: null };
    const cancelTree = renderGrant(() => Promise.reject(new Error("Consent popup closed")));
    const cancelAction = findAction(cancelTree);
    expect(cancelAction).toBeDefined();
    cancelAction!.onClick();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(checkCalls).toBe(2);
    expect(state.adminAccess).toBe("missing");
    expect(state.grantError).toBe("Consent popup closed");
  });

  it("tracks agent-suggested accountId prefill on worker creation configurator and clears notice on change (1396-P19-4)", async () => {
    const { default: workerCreationConfigurator } = await import(
      "../src/configurator/cloudflare-worker-creation-configurator-ui.tsx"
    );
    const mockUi = {
      listAccounts: async () => [],
      hasWorkerAdminAccess: async () => true,
    };
    const prefilled = workerCreationConfigurator.initialValuesFromResourceUrl({
      resourceUrl: "https://dash.cloudflare.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/workers-and-pages",
      resourceUrlPattern: "https://dash.cloudflare.com/:accountId/workers-and-pages",
      ui: mockUi,
    });
    expect(prefilled).toEqual({
      accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      suggestedAccountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });

    let state: Record<string, unknown> = {
      ...workerCreationConfigurator.initial,
      ...prefilled,
      adminAccess: "granted",
    };
    const renderTree = () =>
      workerCreationConfigurator.render({
        values: state as typeof workerCreationConfigurator.initial,
        setValues: (patch) => {
          state = { ...state, ...patch };
        },
        clearFields: () => {},
        ensureResources: async () => true,
        ui: mockUi,
      }) as unknown as RenderedNode;

    const findText = (node: unknown, pattern: RegExp): boolean => {
      if (typeof node === "string") return pattern.test(node);
      if (!isNode(node)) return false;
      return node.children.some((child) => findText(child, pattern));
    };

    const initialTree = renderTree();
    expect(findText(initialTree, /agent suggested this Cloudflare account/i)).toBe(true);

    // Selecting an account clears suggestedAccountId and removes the notice.
    const accountControl = control(initialTree, "accountId");
    (accountControl.onChange as (value: string) => void)("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(state.accountId).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(state.suggestedAccountId).toBeNull();
    expect(findText(renderTree(), /agent suggested this Cloudflare account/i)).toBe(false);
  });

  it("distinguishes failed grant verification checks from confirmed missing grants (1398-P20-3)", async () => {
    const { default: workerCreationConfigurator } = await import(
      "../src/configurator/cloudflare-worker-creation-configurator-ui.tsx"
    );
    let shouldReject = true;
    let calls = 0;
    const mockUi = {
      listAccounts: async () => [],
      hasWorkerAdminAccess: async () => {
        calls += 1;
        if (shouldReject) {
          throw new Error("Cloudflare account check timed out");
        }
        return true;
      },
    };
    let state: Record<string, unknown> = {
      ...workerCreationConfigurator.initial,
    };
    const renderTree = () =>
      workerCreationConfigurator.render({
        values: state as typeof workerCreationConfigurator.initial,
        setValues: (patch) => {
          state = { ...state, ...patch };
        },
        clearFields: () => {},
        ensureResources: async () => true,
        ui: mockUi,
      }) as unknown as RenderedNode;

    const findAction = (
      node: unknown,
    ): { label: string; onClick: () => void } | undefined => {
      if (!isNode(node)) return undefined;
      const action = node.props.action as { label: string; onClick: () => void } | undefined;
      if (action && typeof action.onClick === "function") return action;
      for (const child of node.children) {
        const found = findAction(child);
        if (found) return found;
      }
      return undefined;
    };

    // Initial check rejects -> transitions to "error" with retryable error notice, NOT "missing".
    renderTree();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(calls).toBe(1);
    expect(state.adminAccess).toBe("error");
    expect(state.grantError).toBe("Cloudflare account check timed out");

    const errorTree = renderTree();
    const retryAction = findAction(errorTree);
    expect(retryAction?.label).toBe("Retry");

    // Clicking Retry sets status back to "checking", and the next render re-runs hasWorkerAdminAccess without calling ensureResources.
    shouldReject = false;
    retryAction!.onClick();
    expect(state.adminAccess).toBe("checking");
    renderTree();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(calls).toBe(2);
    expect(state.adminAccess).toBe("granted");
    expect(state.grantError).toBeNull();
  });

  it("hides Retry while ensureResources is pending and offers a working Retry once verifying", async () => {
    const { default: workerCreationConfigurator } = await import(
      "../src/configurator/cloudflare-worker-creation-configurator-ui.js"
    );

    const cases = [
      {
        name: "creation configurator",
        configurator: workerCreationConfigurator,
        initialState: {
          ...workerCreationConfigurator.initial,
          accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          adminAccess: "missing" as const,
        },
      },
      {
        name: "script configurator",
        configurator: workerScriptConfigurator,
        initialState: {
          ...workerScriptConfigurator.initial,
          accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          scriptName: "worker-a",
          adminAccess: "missing" as const,
        },
      },
    ];

    for (const entry of cases) {
      let state: Record<string, unknown> = { ...entry.initialState };
      const ensureDeferreds = [makeDeferredBool(), makeDeferredBool()];
      const checkDeferreds = [makeDeferredBool(), makeDeferredBool()];
      let ensureCalls = 0;
      let checkCalls = 0;

      const renderCurrent = () =>
        entry.configurator.render({
          values: state as never,
          setValues: (patch: Record<string, unknown>) => {
            state = { ...state, ...patch };
          },
          clearFields: () => {},
          ensureResources: () => {
            const d = ensureDeferreds[ensureCalls++];
            return d!.promise;
          },
          ui: {
            listAccounts: async () => [],
            listWorkerScripts: async () => [],
            hasWorkerAdminAccess: () => {
              const d = checkDeferreds[checkCalls++];
              return d!.promise;
            },
          } as never,
        }) as unknown as RenderedNode;

      // Start the first grant flow from "missing".
      const missingAction = findActionInNode(renderCurrent());
      expect(missingAction?.label).toBe("Grant Workers Admin");
      missingAction!.onClick();
      expect(ensureCalls).toBe(1);
      expect(state.adminAccess).toBe("waiting");

      // While ensureResources() is still pending, no Retry button is rendered.
      expect(findActionInNode(renderCurrent())).toBeUndefined();

      // Once ensureResources() settles, status enters "verifying" and Retry can start a new grant request.
      ensureDeferreds[0]!.resolve(false);
      for (let i = 0; i < 4; i++) await Promise.resolve();
      expect(state.adminAccess).toBe("verifying");
      expect(checkCalls).toBe(1);

      const retryAction = findActionInNode(renderCurrent());
      expect(retryAction?.label).toBe("Retry");
      retryAction!.onClick();
      expect(ensureCalls).toBe(2);
      expect(state.adminAccess).toBe("waiting");
      expect(findActionInNode(renderCurrent())).toBeUndefined();

      // Settle the retried grant and verify stale check #1 cannot clobber the granted state.
      ensureDeferreds[1]!.resolve(true);
      checkDeferreds[0]!.resolve(false);
      checkDeferreds[1]!.resolve(true);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(state.adminAccess).toBe("granted");
    }
  });
});
