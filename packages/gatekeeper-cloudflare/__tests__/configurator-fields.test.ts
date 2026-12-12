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

const { default: workerConfigurator } = await import("../src/configurator/cloudflare-worker-configurator-ui.js");
const { default: workerCreationConfigurator } = await import("../src/configurator/cloudflare-worker-creation-configurator-ui.js");
const { default: workerScriptConfigurator } = await import("../src/configurator/cloudflare-worker-script-configurator-ui.js");
type RenderedNode = { component: unknown; props: Record<string, unknown>; children: unknown[] };

function isNode(value: unknown): value is RenderedNode {
  return typeof value === "object" && value !== null && "props" in value && "children" in value;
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

function findNoticeAction(tree: unknown): { label: string; onClick: () => void } | undefined {
  let action: { label: string; onClick: () => void } | undefined;
  const visit = (node: unknown): void => {
    if (!isNode(node)) return;
    if ((node.component as { componentName?: string })?.componentName === "Notice" && node.props.action) {
      action = node.props.action as { label: string; onClick: () => void };
    }
    for (const child of node.children) visit(child);
  };
  visit(tree);
  return action;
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

  it("handles ensureResources returning false without polling and ignores stale initial hasWorkerAdminAccess probe", async () => {
    const initialCheck = makeDeferred<boolean>();
    let checkCalls = 0;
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
        return Promise.resolve(false);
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

    // Trigger initial hasWorkerAdminAccess check (stays pending)
    renderGrant(async () => false);
    expect(checkCalls).toBe(1);

    // Render missing state to obtain the grant button, then click grant while initialCheck is still pending
    state = { ...state, adminAccess: "missing" };
    const ensureDeferred = makeDeferred<boolean>();
    const missingTree = renderGrant(() => ensureDeferred.promise);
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
    // User cancels/closes consent popup -> ensureResources resolves false -> immediate missing + error, no 180s poll
    ensureDeferred.resolve(false);
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(state.adminAccess).toBe("missing");
    expect(typeof state.grantError).toBe("string");
    expect((state.grantError as string).length).toBeGreaterThan(0);
    expect(checkCalls).toBe(1);
  });
});

describe("worker-script configurator field dependencies and Layer-2 error notices", () => {
  const ACCOUNT = "0123456789abcdef0123456789abcdef";

  it("clears the selected Worker script and surfaces a Layer-2 error notice when listWorkerScripts fails", async () => {
    const patches: Record<string, unknown>[] = [];
    const cleared: string[] = [];
    const tree = workerScriptConfigurator.render({
      values: { accountId: ACCOUNT, scriptName: "old-worker", notice: null },
      setValues(patch) {
        patches.push(patch);
      },
      clearFields(...names) {
        cleared.push(...names);
      },
      ensureResources: async () => true,
      ui: {
        listAccounts: async () => [],
        listWorkerScripts: async () => {
          throw new Error("Cloudflare rejected the Workers request because the credential is not authorized for this action (code 10023).");
        },
        hasWorkerAdminAccess: async () => true,
      },
    });

    (control(tree, "accountId").onChange as (v: string) => void)("ffffffffffffffffffffffffffffffff");
    expect(patches[0]).toEqual({
      accountId: "ffffffffffffffffffffffffffffffff",
      scriptName: null,
      notice: null,
    });
    expect(cleared).toEqual(["scriptName"]);

    const loadScripts = control(tree, "scriptName").loadOptions as (q: string) => Promise<unknown[]>;
    await expect(loadScripts("")).rejects.toThrow("code 10023");
    expect(patches.at(-1)).toEqual({
      notice: "Cloudflare rejected the Workers request because the credential is not authorized for this action (code 10023).",
    });
  });

  it("prompts for incremental Workers Admin access in the creation configurator when missing", async () => {
    const patches: Record<string, unknown>[] = [];
    const ensured: string[][] = [];
    let hasAdmin = false;
    const ui = {
      listAccounts: async () => [],
      hasWorkerAdminAccess: async () => hasAdmin,
    };

    workerCreationConfigurator.render({
      values: { accountId: "0123456789abcdef0123456789abcdef", adminAccess: "checking", grantError: null },
      setValues: (patch) => patches.push(patch),
      clearFields: () => {},
      ensureResources: async (patterns) => {
        ensured.push(patterns);
        hasAdmin = true;
        return true;
      },
      ui,
      acceptedResourceUrlPatterns: [],
    });

    await new Promise((r) => setTimeout(r, 0));
    expect(patches).toContainEqual({ adminAccess: "missing" });

    const missingTree = workerCreationConfigurator.render({
      values: { accountId: "0123456789abcdef0123456789abcdef", adminAccess: "missing", grantError: null },
      setValues: (patch) => patches.push(patch),
      clearFields: () => {},
      ensureResources: async (patterns) => {
        ensured.push(patterns);
        hasAdmin = true;
        return true;
      },
      ui,
      acceptedResourceUrlPatterns: [],
    });

    const noticeAction = findNoticeAction(missingTree);
    expect(noticeAction?.label).toBe("Grant Workers Admin");

    noticeAction!.onClick();
    await new Promise((r) => setTimeout(r, 10));
    expect(ensured).toEqual([["https://dash.cloudflare.com/workers-and-pages/admin"]]);
    expect(patches).toContainEqual({ adminAccess: "granted", grantError: null });
  });

  it("ignores repeated Grant Workers Admin clicks while ensureResources is in flight and recovers on error", async () => {
    const patches: Record<string, unknown>[] = [];
    let ensureCalls = 0;
    let resolveEnsure: (() => void) | undefined;
    let rejectEnsure: ((err: Error) => void) | undefined;
    let adminGranted = false;
    const ui = {
      listAccounts: async () => [{ value: "0123456789abcdef0123456789abcdef", title: "Test Account" }],
      hasWorkerAdminAccess: async () => adminGranted,
    };
    const renderCreation = (adminAccess: "missing" | "waiting", grantError: string | null = null) =>
      workerCreationConfigurator.render({
        values: { accountId: null, adminAccess, grantError },
        setValues: (patch) => patches.push(patch as Record<string, unknown>),
        clearFields: () => {},
        ensureResources: async () => {
          ensureCalls++;
          await new Promise<void>((resolve, reject) => {
            resolveEnsure = resolve;
            rejectEnsure = reject;
          });
          return true;
        },
        ui,
        acceptedResourceUrlPatterns: [],
      });

    const missingAction = findNoticeAction(renderCreation("missing"));
    expect(missingAction?.label).toBe("Grant Workers Admin");

    // Double-click while ensureResources is still pending: must open only once
    // and transition immediately to "waiting".
    missingAction!.onClick();
    missingAction!.onClick();
    expect(ensureCalls).toBe(1);
    expect(patches[0]).toEqual({ adminAccess: "waiting", grantError: null });

    // Even a Retry click rendered during "waiting" must be ignored while ensureResources is in flight.
    const waitingAction = findNoticeAction(renderCreation("waiting"));
    waitingAction!.onClick();
    expect(ensureCalls).toBe(1);

    // Failing ensureResources releases the guard and surfaces the error.
    rejectEnsure!(new Error("Popup blocked"));
    await new Promise((r) => setTimeout(r, 10));
    expect(patches).toContainEqual({ adminAccess: "missing", grantError: "Popup blocked" });

    // Subsequent Retry click invokes ensureResources again and completes once access is granted.
    const retryAction = findNoticeAction(renderCreation("missing", "Popup blocked"));
    expect(retryAction?.label).toBe("Retry");
    retryAction!.onClick();
    expect(ensureCalls).toBe(2);
    adminGranted = true;
    resolveEnsure!();
    await new Promise((r) => setTimeout(r, 10));
    expect(patches).toContainEqual({ adminAccess: "granted", grantError: null });
  });

  it("offers a non-blocking Grant Workers Admin notice on existing-Worker configurator when admin scope is absent", async () => {
    const patches: Record<string, unknown>[] = [];
    const ensured: string[][] = [];
    let hasAdmin = false;
    const ui = {
      listAccounts: async () => [{ value: ACCOUNT, title: "Prod Account" }],
      listWorkerScripts: async () => [{ value: "billing-worker", title: "billing-worker" }],
      hasWorkerAdminAccess: async () => hasAdmin,
    };

    // Initial render probes hasWorkerAdminAccess and remains ready once accountId + scriptName are filled.
    expect(
      workerScriptConfigurator.isReady({
        values: {
          accountId: ACCOUNT,
          scriptName: "billing-worker",
          notice: null,
          adminAccess: "missing",
          grantError: null,
        },
      } as never),
    ).toBe(true);
    workerScriptConfigurator.render({
      values: {
        accountId: ACCOUNT,
        scriptName: "billing-worker",
        notice: null,
        adminAccess: "checking",
        grantError: null,
      },
      setValues: (patch) => patches.push(patch),
      clearFields: () => {},
      ensureResources: async (patterns) => {
        ensured.push(patterns);
        hasAdmin = true;
        return true;
      },
      ui,
      acceptedResourceUrlPatterns: [],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(patches).toContainEqual({ adminAccess: "missing" });

    const missingTree = workerScriptConfigurator.render({
      values: {
        accountId: ACCOUNT,
        scriptName: "billing-worker",
        notice: null,
        adminAccess: "missing",
        grantError: null,
      },
      setValues: (patch) => patches.push(patch),
      clearFields: () => {},
      ensureResources: async (patterns) => {
        ensured.push(patterns);
        hasAdmin = true;
        return true;
      },
      ui,
      acceptedResourceUrlPatterns: [],
    });

    const noticeAction = findNoticeAction(missingTree);
    expect(noticeAction?.label).toBe("Grant Workers Admin");

    noticeAction!.onClick();
    await new Promise((r) => setTimeout(r, 15));
    expect(ensured).toEqual([["https://dash.cloudflare.com/workers-and-pages/admin"]]);
    expect(patches).toContainEqual({ adminAccess: "granted", grantError: null });
  });
});
