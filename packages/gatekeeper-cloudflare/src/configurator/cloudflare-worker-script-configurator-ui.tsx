// Hand-maintained configurator UI for the worker-script slice.
import { Autocomplete, Field, h, Notice, RadioCards, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { AccessGrantStatus, CloudflarePlatformConfiguratorRpc, CloudflareWorkerScriptConfiguratorValues, WorkerScriptAccessLevel } from "./cloudflare-configurator-types";

const WORKER_EDITOR_GRANT = "https://dash.cloudflare.com/workers-and-pages/editor";
const WORKER_ADMIN_GRANT = "https://dash.cloudflare.com/workers-and-pages/admin";
const ACCESS_POLL_MS = 1500;
const ACCESS_WAIT_MS = 180000;
const ACCESS_OPTIONS = [
  { value: "read", title: "Read only", description: "Inspect settings, versions, deployments, and routing" },
  { value: "edit", title: "Editor", description: "Upload versions, deploy splits, and update workers.dev routing" },
  { value: "admin", title: "Admin", description: "Delete this Worker and allow secret-binding changes during upload (includes Editor)" },
];

type GrantState = { checking: boolean; opening: boolean; gen: number };
const editorState: GrantState = { checking: false, opening: false, gen: 0 };
const adminState: GrantState = { checking: false, opening: false, gen: 0 };
const sleep = (ms: number): Promise<void> => {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
};
const errMsg = (err: unknown, fallback: string): string => (err instanceof Error && err.message ? err.message : fallback);

let loadGeneration = 0;
let activeLoadNotice = false;

function renderGrantNotice(
  status: AccessGrantStatus, errText: string | null | undefined, label: string, missingCopy: string,
  onGrant: () => Promise<void>, onRetryCheck: () => void,
) {
  if (status === "missing") return <Notice tone={errText ? "error" : "info"} action={{ label: errText ? "Retry" : `Grant ${label}`, onClick: () => void onGrant() }}>{errText ?? missingCopy}</Notice>;
  if (status === "error") return <Notice tone="error" action={{ label: "Retry", onClick: onRetryCheck }}>{errText ?? "Could not verify permission status. Try again."}</Notice>;
  if (status === "waiting" || status === "verifying") {
    return (
      <Notice tone="info" action={status === "verifying" ? { label: "Retry", onClick: () => void onGrant() } : undefined}>
        {status === "verifying" ? `Verifying ${label} authorization, or click Retry to open the pop-up again.` : `Complete ${label} authorization in the Cloudflare pop-up window.`}
      </Notice>
    );
  }
  return null;
}

export default {
  initial: {
    accountId: null, scriptName: null, access: "read", notice: null,
    editorAccess: "checking", editorGrantError: null, adminAccess: "checking", grantError: null,
  },

  isReady({ values }) {
    if (!values.accountId || !values.scriptName) return false;
    const access = values.access ?? "read";
    if (access === "edit") return values.editorAccess === "granted";
    if (access === "admin") return values.adminAccess === "granted";
    return true;
  },

  initialValuesFromResourceUrl({ resourceUrl }) {
    try {
      const url = new URL(resourceUrl);
      if (url.origin !== "https://dash.cloudflare.com") return {};
      const segs = url.pathname.split("/").filter(Boolean);
      if (segs.length !== 5 || segs[1] !== "workers" || segs[2] !== "services" || segs[3] !== "view") return {};
      const acct = decodeURIComponent(segs[0]!);
      const name = decodeURIComponent(segs[4]!);
      if (!/^[a-f0-9]{32}$/i.test(acct) || !/^[a-z0-9_][a-z0-9_-]{0,254}$/i.test(name)) return {};
      const params = url.searchParams.getAll("access");
      if (params.length > 1) return {};
      const rawAccess = params[0];
      if (rawAccess !== undefined && rawAccess !== "read" && rawAccess !== "edit" && rawAccess !== "admin") return {};
      const access: WorkerScriptAccessLevel = rawAccess ?? "read";
      return { accountId: acct.toLowerCase(), scriptName: name, access };
    } catch { return {}; }
  },

  resourceUrl({ values }) {
    const base = `https://dash.cloudflare.com/${encodeURIComponent(values.accountId!)}/workers/services/view/${encodeURIComponent(values.scriptName!)}`;
    return values.access === "edit" || values.access === "admin" ? `${base}?access=${values.access}` : base;
  },

  render({ values, setValues, clearFields, ensureResources, ui }) {
    const access: WorkerScriptAccessLevel = values.access ?? "read";
    const hasEditorCheck = typeof ui.hasWorkerEditorAccess === "function";
    const editorStatus: AccessGrantStatus = values.editorAccess ?? "checking";
    const adminStatus: AccessGrantStatus = values.adminAccess ?? "checking";

    const runGrantCheck = (
      state: GrantState, status: AccessGrantStatus, checkFn: (() => Promise<boolean>) | undefined,
      accessKey: "editorAccess" | "adminAccess", errorKey: "editorGrantError" | "grantError",
    ): void => {
      if (status !== "checking" || state.checking || typeof checkFn !== "function") return;
      state.checking = true;
      const checkGen = state.gen;
      void checkFn().then(
        (granted) => { state.checking = false; if (checkGen === state.gen && !state.opening) setValues({ [accessKey]: granted ? "granted" : "missing" }); },
        (err) => { state.checking = false; if (checkGen === state.gen && !state.opening) setValues({ [accessKey]: "error", [errorKey]: errMsg(err, "Could not verify permission status. Try again.") }); },
      );
    };

    const makeGrantAction = (
      state: GrantState, checkFn: (() => Promise<boolean>) | undefined, resourcePattern: string,
      accessKey: "editorAccess" | "adminAccess", errorKey: "editorGrantError" | "grantError", label: string,
      onGranted?: () => Promise<void> | void,
    ) => async (): Promise<void> => {
      if (state.opening || typeof checkFn !== "function") return;
      const gen = ++state.gen;
      state.opening = true;
      setValues({ [accessKey]: "waiting", [errorKey]: null });
      try { await ensureResources([resourcePattern]); }
      catch (err) {
        if (gen === state.gen) setValues({ [accessKey]: "missing", [errorKey]: errMsg(err, `${label} permission was not granted. Approve access in the Cloudflare pop-up, then try again.`) });
        return;
      } finally { state.opening = false; }
      if (gen !== state.gen) return;
      setValues({ [accessKey]: "verifying", [errorKey]: null });

      let lastErr: string | null = null;
      const checkGrant = async (): Promise<boolean> => {
        try { const ok = await checkFn(); if (!ok) lastErr = null; return ok; }
        catch (err) { lastErr = errMsg(err, "Could not verify permission status. Try again."); return false; }
      };
      const finishGranted = async (): Promise<void> => {
        if (gen !== state.gen) return;
        activeLoadNotice = false;
        setValues({ [accessKey]: "granted", [errorKey]: null, notice: null });
        await onGranted?.();
      };
      if (await checkGrant()) { await finishGranted(); return; }
      for (const deadline = Date.now() + ACCESS_WAIT_MS; Date.now() < deadline;) {
        await sleep(ACCESS_POLL_MS);
        if (gen !== state.gen) return;
        if (await checkGrant()) { await finishGranted(); return; }
      }
      if (gen === state.gen) {
        setValues({
          [accessKey]: lastErr ? "error" : "missing",
          [errorKey]: lastErr ?? `${label} permission was not granted. Approve access in the Cloudflare pop-up, then try again.`,
        });
      }
    };

    const editorCheckFn = hasEditorCheck ? () => ui.hasWorkerEditorAccess() : undefined;
    const adminCheckFn = typeof ui.hasWorkerAdminAccess === "function" ? () => ui.hasWorkerAdminAccess() : undefined;
    if (access === "edit") runGrantCheck(editorState, editorStatus, editorCheckFn, "editorAccess", "editorGrantError");
    if (access === "admin") runGrantCheck(adminState, adminStatus, adminCheckFn, "adminAccess", "grantError");

    const grantEditor = makeGrantAction(editorState, editorCheckFn, WORKER_EDITOR_GRANT, "editorAccess", "editorGrantError", "Workers Editor");
    const grantAdmin = makeGrantAction(adminState, adminCheckFn, WORKER_ADMIN_GRANT, "adminAccess", "grantError", "Workers Admin", async () => {
      if (hasEditorCheck && (await ui.hasWorkerEditorAccess().catch(() => false))) setValues({ editorAccess: "granted", editorGrantError: null });
    });

    return (
      <Section>
        <Field label="Cloudflare account" description="Choose the account that owns the Worker script.">
          <Autocomplete
            name="accountId" value={values.accountId} placeholder="Choose an account"
            loadOptions={(query) => ui.listAccounts(query)}
            onChange={(accountId) => {
              if (accountId !== values.accountId) {
                loadGeneration++;
                activeLoadNotice = false;
                setValues({ accountId, scriptName: null, notice: null });
                clearFields("scriptName");
              }
            }}
          />
        </Field>
        <Field label="Worker script" description="Choose the Worker script to connect.">
          <Autocomplete
            name="scriptName" value={values.scriptName}
            placeholder={values.accountId ? "Choose a Worker script" : "Choose an account first"}
            disabled={!values.accountId}
            loadOptions={async (query) => {
              if (!values.accountId) return [];
              const gen = ++loadGeneration;
              try {
                const options = await ui.listWorkerScripts(values.accountId, query);
                if (gen === loadGeneration && (activeLoadNotice || values.notice)) { activeLoadNotice = false; setValues({ notice: null }); }
                return options;
              } catch (err) {
                if (gen === loadGeneration) { activeLoadNotice = true; setValues({ notice: err instanceof Error ? err.message : String(err) }); }
                throw err;
              }
            }}
            onChange={(scriptName) => setValues({ scriptName })}
          />
        </Field>
        <Field label="Access" description="Choose the maximum permission granted to this Worker binding.">
          <RadioCards
            value={access} options={ACCESS_OPTIONS}
            onChange={(next) => { if (next === "read" || next === "edit" || next === "admin") setValues({ access: next }); }}
          />
        </Field>
        {values.notice && <Notice tone="error">{values.notice}</Notice>}
        {access === "edit" && hasEditorCheck && renderGrantNotice(
          editorStatus, values.editorGrantError, "Workers Editor",
          "Editor access requires Workers Editor permission (workers-scripts.edit) to upload versions, deploy splits, and update workers.dev routing.",
          grantEditor, () => { if (!editorState.checking && !editorState.opening) setValues({ editorAccess: "checking", editorGrantError: null }); },
        )}
        {access === "admin" && renderGrantNotice(
          adminStatus, values.grantError, "Workers Admin",
          "Admin access requires Workers Admin permission (workers-scripts.admin) to manage secrets and delete this Worker.",
          grantAdmin, () => { if (!adminState.checking && !adminState.opening) setValues({ adminAccess: "checking", grantError: null }); },
        )}
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<CloudflarePlatformConfiguratorRpc, CloudflareWorkerScriptConfiguratorValues>;
