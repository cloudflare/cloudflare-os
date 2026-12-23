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
    RadioCards: runtimeComponent("RadioCards"),
    Notice: runtimeComponent("Notice"),
  };
});

const { default: workerConfigurator } = await import(
  "../src/configurator/cloudflare-worker-configurator-ui.js"
);
const { default: workerCreationConfigurator } = await import(
  "../src/configurator/cloudflare-worker-creation-configurator-ui.js"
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
      notice: null,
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

  it("hides Retry while ensureResources is pending and offers a working Retry once verifying", async () => {
    const { default: workerCreationConfigurator } = await import(
      "../src/configurator/cloudflare-worker-creation-configurator-ui.js"
    );

    const cases = [
      {
        name: "creation configurator",
        configurator: workerCreationConfigurator,
        accessField: "adminAccess" as const,
        checkMethod: "hasWorkerAdminAccess" as const,
        grantLabel: "Grant Workers Admin",
        initialState: {
          ...workerCreationConfigurator.initial,
          accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          adminAccess: "missing" as const,
        },
      },
      {
        name: "script configurator",
        configurator: workerScriptConfigurator,
        accessField: "adminAccess" as const,
        checkMethod: "hasWorkerAdminAccess" as const,
        grantLabel: "Grant Workers Admin",
        initialState: {
          ...workerScriptConfigurator.initial,
          accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          scriptName: "worker-a",
          access: "admin" as const,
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
            [entry.checkMethod]: () => {
              const d = checkDeferreds[checkCalls++];
              return d!.promise;
            },
          } as never,
        }) as unknown as RenderedNode;

      // Start the first grant flow from "missing".
      const missingAction = findActionInNode(renderCurrent());
      expect(missingAction?.label).toBe(entry.grantLabel);
      missingAction!.onClick();
      expect(ensureCalls).toBe(1);
      expect(state[entry.accessField]).toBe("waiting");

      // While ensureResources() is still pending, no Retry button is rendered.
      expect(findActionInNode(renderCurrent())).toBeUndefined();

      // Once ensureResources() settles, status enters "verifying" and Retry can start a new grant request.
      ensureDeferreds[0]!.resolve(false);
      for (let i = 0; i < 4; i++) await Promise.resolve();
      expect(state[entry.accessField]).toBe("verifying");
      expect(checkCalls).toBe(1);

      const retryAction = findActionInNode(renderCurrent());
      expect(retryAction?.label).toBe("Retry");
      retryAction!.onClick();
      expect(ensureCalls).toBe(2);
      expect(state[entry.accessField]).toBe("waiting");
      expect(findActionInNode(renderCurrent())).toBeUndefined();

      // Settle the retried grant and verify stale check #1 cannot clobber the granted state.
      ensureDeferreds[1]!.resolve(true);
      checkDeferreds[0]!.resolve(false);
      checkDeferreds[1]!.resolve(true);
      for (let i = 0; i < 6; i++) await Promise.resolve();
      expect(state[entry.accessField]).toBe("granted");
    }
  });

  it("defaults existing Worker bindings to read-only and gates explicit edit/admin choices on live OAuth grants", async () => {
    const { default: workerScriptConfigurator } = await import(
      "../src/configurator/cloudflare-worker-script-configurator-ui.tsx"
    );
    const findAllActions = (node: unknown): Array<{ label: string; onClick: () => void }> => {
      if (!isNode(node)) return [];
      const out: Array<{ label: string; onClick: () => void }> = [];
      const action = node.props.action as { label: string; onClick: () => void } | undefined;
      if (action && typeof action.onClick === "function") out.push(action);
      for (const child of node.children) out.push(...findAllActions(child));
      return out;
    };
    const findRadioCards = (node: unknown): { compact?: boolean; value?: string; options?: Array<{ value: string; title: string; description?: string }>; onChange?: (v: string) => void } | undefined => {
      if (!isNode(node)) return undefined;
      const name = (node.component as { componentName?: string } | undefined)?.componentName;
      if (name === "RadioCards") return node.props as { compact?: boolean; value?: string; options?: Array<{ value: string; title: string; description?: string }>; onChange?: (v: string) => void };
      for (const child of node.children) {
        const found = findRadioCards(child);
        if (found) return found;
      }
      return undefined;
    };

    let hasEditor = false;
    let hasAdmin = false;
    const requestedPatterns: string[][] = [];
    let state: Record<string, unknown> = {
      ...workerScriptConfigurator.initial,
      accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      scriptName: "worker-a",
    };
    const renderCurrent = () =>
      workerScriptConfigurator.render({
        values: state as never,
        setValues: (patch) => {
          state = { ...state, ...patch };
        },
        clearFields: () => {},
        ensureResources: async (patterns: string[]) => {
          requestedPatterns.push(patterns);
          if (patterns.includes("https://dash.cloudflare.com/workers-and-pages/editor")) {
            hasEditor = true;
          }
          if (patterns.includes("https://dash.cloudflare.com/workers-and-pages/admin")) {
            hasEditor = true;
            hasAdmin = true;
          }
          return true;
        },
        ui: {
          listAccounts: async () => [],
          listWorkerScripts: async () => [],
          hasWorkerEditorAccess: async () => hasEditor,
          hasWorkerAdminAccess: async () => hasAdmin,
        } as never,
      }) as unknown as RenderedNode;

    // Default choice is "read": immediately ready with no grant prompts, and uses wrapping RadioCards (never compact single-line truncation) so Admin's secret-binding consequences stay visible.
    const initialTree = renderCurrent();
    const initialCards = findRadioCards(initialTree);
    expect(initialCards?.compact).not.toBe(true);
    expect(initialCards?.options?.find((o) => o.value === "admin")?.description).toMatch(/secret-binding changes/i);
    expect(state.access).toBe("read");
    expect(workerScriptConfigurator.isReady!({ values: state as never })).toBe(true);
    expect(findAllActions(initialTree)).toEqual([]);

    // Selecting "edit" triggers the Editor check and gates readiness until granted.
    findRadioCards(initialTree)!.onChange!("edit");
    renderCurrent();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(state.editorAccess).toBe("missing");
    expect(workerScriptConfigurator.isReady!({ values: state as never })).toBe(false);
    const editActions = findAllActions(renderCurrent());
    expect(editActions.map((a) => a.label)).toEqual(["Grant Workers Editor"]);

    // Clicking "Grant Workers Editor" requests WORKER_EDITOR_GRANT (NOT Admin) and unlocks "edit".
    editActions[0]!.onClick();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(requestedPatterns).toEqual([["https://dash.cloudflare.com/workers-and-pages/editor"]]);
    expect(state.editorAccess).toBe("granted");
    expect(workerScriptConfigurator.isReady!({ values: state as never })).toBe(true);
    expect(findAllActions(renderCurrent())).toEqual([]);

    // Selecting "admin" triggers the Admin check and gates readiness until Admin is granted.
    findRadioCards(renderCurrent())!.onChange!("admin");
    renderCurrent();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(state.adminAccess).toBe("missing");
    expect(workerScriptConfigurator.isReady!({ values: state as never })).toBe(false);
    const adminActions = findAllActions(renderCurrent());
    expect(adminActions.map((a) => a.label)).toEqual(["Grant Workers Admin"]);

    // Clicking "Grant Workers Admin" requests WORKER_ADMIN_GRANT and unlocks "admin".
    adminActions[0]!.onClick();
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(requestedPatterns[1]).toEqual(["https://dash.cloudflare.com/workers-and-pages/admin"]);
    expect(state.adminAccess).toBe("granted");
    expect(workerScriptConfigurator.isReady!({ values: state as never })).toBe(true);
    expect(findAllActions(renderCurrent())).toEqual([]);
  });

  it("keeps Worker creation configurator bound to the canonical Editor URL without an access selector", async () => {
    const { default: workerCreationConfigurator } = await import(
      "../src/configurator/cloudflare-worker-creation-configurator-ui.tsx"
    );
    const findRadioCards = (node: unknown): { value?: string; onChange?: (v: string) => void } | undefined => {
      if (!isNode(node)) return undefined;
      const name = (node.component as { componentName?: string } | undefined)?.componentName;
      if (name === "RadioCards") return node.props as { value?: string; onChange?: (v: string) => void };
      for (const child of node.children) {
        const found = findRadioCards(child);
        if (found) return found;
      }
      return undefined;
    };

    let state: Record<string, unknown> = {
      ...workerCreationConfigurator.initial,
      accountId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      adminAccess: "granted",
    };
    const renderCurrent = () =>
      workerCreationConfigurator.render({
        values: state as never,
        setValues: (patch) => {
          state = { ...state, ...patch };
        },
        clearFields: () => {},
        ensureResources: async () => true,
        ui: {
          listAccounts: async () => [],
          hasWorkerAdminAccess: async () => true,
        } as never,
      }) as unknown as RenderedNode;

    const initialTree = renderCurrent();
    expect(findRadioCards(initialTree)).toBeUndefined();
    expect(workerCreationConfigurator.resourceUrl?.({ values: state as never, ui: {} as never })).toBe(
      "https://dash.cloudflare.com/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/workers-and-pages",
    );
  });

});
