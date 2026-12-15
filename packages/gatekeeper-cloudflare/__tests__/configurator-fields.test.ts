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
function renderWith(values: {
  accountId: string | null;
  workerName: string | null;
  metadataAccess?: "checking" | "granted" | "waiting" | "missing";
  grantError?: string | null;
}) {
  const patches: Record<string, unknown>[] = [];
  const cleared: string[] = [];
  const tree = workerConfigurator.render({
    values: {
      metadataAccess: "granted" as const,
      grantError: null,
      ...values,
    },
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


  it("only offers Workers once an account is chosen", () => {
    const { tree } = renderWith({ accountId: null, workerName: null });

    expect(control(tree, "workerName").disabled).toBe(true);
  });

  it("blocks Worker observability submission until Workers Metadata Read is granted and requests ensureResources (1398-P9-1)", async () => {
    let state: Record<string, unknown> = {
      accountId: "0123456789abcdef0123456789abcdef",
      workerName: "api-worker",
      metadataAccess: "checking",
      grantError: null,
    };
    const setValues = (patch: Record<string, unknown>) => {
      state = { ...state, ...patch };
    };
    let granted = false;
    const requestedPatterns: string[][] = [];
    const ui = {
      listAccounts: async () => [],
      listWorkers: async () => [],
      hasWorkerObservabilityAccess: async () => granted,
    };
    const renderCurrent = () =>
      workerConfigurator.render({
        values: state as never,
        setValues: setValues as never,
        clearFields: () => {},
        ensureResources: async (patterns: string[]) => {
          requestedPatterns.push(patterns);
          granted = true;
          return true;
        },
        ui: ui as never,
      }) as unknown as RenderedNode;
    const findAction = (node: unknown): { label: string; onClick: () => void } | undefined => {
      if (!isNode(node)) return undefined;
      const action = node.props.action as { label?: string; onClick?: () => void } | undefined;
      if (action && typeof action.onClick === "function") return action as { label: string; onClick: () => void };
      for (const child of node.children) {
        const found = findAction(child);
        if (found) return found;
      }
      return undefined;
    };

    expect(workerConfigurator.isReady!({ values: state as never })).toBe(false);
    renderCurrent();
    await Promise.resolve();
    await Promise.resolve();
    expect(state.metadataAccess).toBe("missing");
    expect(workerConfigurator.isReady!({ values: state as never })).toBe(false);

    const missingTree = renderCurrent();
    const grantAction = findAction(missingTree);
    expect(grantAction?.label).toBe("Grant Workers Metadata Read");
    grantAction!.onClick();
    for (let i = 0; i < 6; i++) await Promise.resolve();

    expect(requestedPatterns).toEqual([
      ["https://dash.cloudflare.com/:accountId/workers/services/view/:workerName/production/observability"],
    ]);
    expect(state.metadataAccess).toBe("granted");
    expect(workerConfigurator.isReady!({ values: state as never })).toBe(true);
  });
});
type Deferred<T> = {
  resolve: (value: T) => void;
  reject: (err: Error) => void;
  promise: Promise<T>;
};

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

  it("re-checks hasWorkerAdminAccess after ensureResources resolves false and treats rejection as cancellation (1396-P4-1)", async () => {
    const initialCheck = makeDeferred<boolean>();
    let checkCalls = 0;
    let grantedAfterPopup = true;
    let state: Record<string, unknown> = {
      accountId: "",
      suggestedAccountId: null,
      adminAccess: "checking",
      grantError: null,
    };
    const setValues = (patch: Record<string, unknown>) => {
      state = { ...state, ...patch };
    };
    const ui = {
      listAccounts: async () => [],
      hasWorkerAdminAccess: () => {
        checkCalls += 1;
        if (checkCalls === 1) return initialCheck.promise;
        return Promise.resolve(grantedAfterPopup);
      },
    };

    const renderGrant = (ensureResources: () => Promise<boolean>) =>
      workerCreationConfigurator.render({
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
    // Stale initial probe resolves false mid-grant: must NOT clobber "waiting", and no dead Retry button while waiting
    initialCheck.resolve(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(state.adminAccess).toBe("waiting");
    expect(findAction(renderGrant(() => ensureDeferred.promise))).toBeUndefined();

    // Workshop resolves false after opening/completing the consent popup -> transitions to "verifying" (Retry enabled) then re-checks
    state = { ...state, adminAccess: "verifying" };
    expect(findAction(renderGrant(() => ensureDeferred.promise))?.label).toBe("Retry");
    state = { ...state, adminAccess: "waiting" };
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

    // Same retryable error-vs-missing behavior on the worker observability configurator.
    let metaReject = true;
    let metaCalls = 0;
    const obsUi = {
      listAccounts: async () => [],
      listWorkers: async () => [],
      hasWorkerObservabilityAccess: async () => {
        metaCalls += 1;
        if (metaReject) throw new Error("Metadata check timed out");
        return true;
      },
    };
    let obsState: Record<string, unknown> = {
      ...workerConfigurator.initial,
      metadataAccess: "checking",
      grantError: null,
    };
    const renderObsTree = () =>
      workerConfigurator.render({
        values: obsState as typeof workerConfigurator.initial,
        setValues: (patch) => {
          obsState = { ...obsState, ...patch };
        },
        clearFields: () => {},
        ensureResources: async () => {
          throw new Error("ensureResources must not be called on Retry");
        },
        ui: obsUi,
      }) as unknown as RenderedNode;
    renderObsTree();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(metaCalls).toBe(1);
    expect(obsState.metadataAccess).toBe("error");
    expect(obsState.grantError).toBe("Metadata check timed out");
    const obsRetry = findAction(renderObsTree());
    expect(obsRetry?.label).toBe("Retry");
    metaReject = false;
    obsRetry!.onClick();
    expect(obsState.metadataAccess).toBe("checking");
    renderObsTree();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(metaCalls).toBe(2);
    expect(obsState.metadataAccess).toBe("granted");
    expect(obsState.grantError).toBeNull();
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
      values: { accountId: "0123456789abcdef0123456789abcdef", suggestedAccountId: null, adminAccess: "checking", grantError: null },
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
      values: { accountId: "0123456789abcdef0123456789abcdef", suggestedAccountId: null, adminAccess: "missing", grantError: null },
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
    const renderCreation = (adminAccess: "missing" | "waiting" | "verifying", grantError: string | null = null) =>
      workerCreationConfigurator.render({
        values: { accountId: null, suggestedAccountId: null, adminAccess, grantError },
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

    // While ensureResources is in flight ("waiting"), no Retry button is rendered; "verifying" renders Retry
    expect(findNoticeAction(renderCreation("waiting"))).toBeUndefined();
    const verifyingAction = findNoticeAction(renderCreation("verifying"));
    expect(verifyingAction?.label).toBe("Retry");
    verifyingAction!.onClick();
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

  it("keeps existing-Worker configurator usable without prompting for Workers Admin elevation until requested", async () => {
    const patches: Record<string, unknown>[] = [];
    const ensured: string[][] = [];
    let hasAdmin = false;
    const ui = {
      listAccounts: async () => [{ value: ACCOUNT, title: "Prod Account" }],
      listWorkerScripts: async () => [{ value: "billing-worker", title: "billing-worker" }],
      hasWorkerAdminAccess: async () => hasAdmin,
    };

    expect(
      workerScriptConfigurator.isReady({
        values: {
          accountId: ACCOUNT,
          scriptName: "billing-worker",
          notice: null,
        },
      } as never),
    ).toBe(true);
    const tree = workerScriptConfigurator.render({
      values: {
        accountId: ACCOUNT,
        scriptName: "billing-worker",
        notice: null,
      },
      setValues: (patch) => patches.push(patch),
      clearFields: () => {},
      ensureResources: async (patterns) => {
        ensured.push(patterns);
        return true;
      },
      ui,
      acceptedResourceUrlPatterns: [],
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(patches).toContainEqual({ adminAccess: "missing" });
    expect(ensured).toEqual([]);
    expect(findNoticeAction(tree)).toBeUndefined();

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
    const grantAction = findNoticeAction(missingTree);
    expect(grantAction?.label).toBe("Grant Workers Admin");
    grantAction?.onClick();
    await new Promise((r) => setTimeout(r, 10));
    expect(ensured).toEqual([["https://dash.cloudflare.com/workers-and-pages/admin"]]);
    expect(patches).toContainEqual({ adminAccess: "granted", grantError: null, notice: null });
  });

  it("round-trips leading-underscore existing Worker names in worker-script configurator (#1399-P6-4)", () => {
    const url = `https://dash.cloudflare.com/${ACCOUNT}/workers/services/view/_internal`;
    const ui = {} as never;
    expect(
      workerScriptConfigurator.initialValuesFromResourceUrl!({
        resourceUrl: url,
        resourceUrlPattern: "https://dash.cloudflare.com/:accountId/workers/services/view/:scriptName",
        ui,
      }),
    ).toEqual({
      accountId: ACCOUNT,
      scriptName: "_internal",
    });
    expect(
      workerScriptConfigurator.resourceUrl({
        values: {
          accountId: ACCOUNT,
          scriptName: "_internal",
          notice: null,
          adminAccess: "granted",
          grantError: null,
        },
        ui,
      }),
    ).toBe(url);
  });
});
