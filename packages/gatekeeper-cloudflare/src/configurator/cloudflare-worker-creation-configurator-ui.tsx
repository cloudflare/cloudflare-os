// Hand-maintained configurator UI for creating a new Cloudflare Worker (worker-script slice).
import { Autocomplete, Field, h, Notice, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CloudflareWorkerCreationConfiguratorRpc, CloudflareWorkerCreationConfiguratorValues } from "./cloudflare-configurator-types";

const WORKER_ADMIN_GRANT = "https://dash.cloudflare.com/workers-and-pages/admin";
const ACCESS_POLL_MS = 1500;
const ACCESS_WAIT_MS = 180000;

let checkingAdminAccess = false;
let openingGrant = false;
let pollGeneration = 0;

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

export default {
  initial: { accountId: null, suggestedAccountId: null, adminAccess: "checking", grantError: null },

  isReady({ values }) {
    return Boolean(values.accountId) && values.adminAccess === "granted";
  },

  initialValuesFromResourceUrl({ resourceUrl }) {
    try {
      const url = new URL(resourceUrl);
      if (url.origin !== "https://dash.cloudflare.com") return {};
      const segments = url.pathname.split("/").filter(Boolean);
      if (segments.length === 2 && segments[1] === "workers-and-pages") {
        const param_accountId = decodeURIComponent(segments[0]!);
        if (!/^[a-f0-9]{32}$/i.test(param_accountId)) return {};
        return { accountId: param_accountId.toLowerCase(), suggestedAccountId: param_accountId.toLowerCase() };
      }
      if (segments.length === 2 && segments[1] === "workers-and-pages") {
        const param_accountId = decodeURIComponent(segments[0]!);
        if (!/^[a-f0-9]{32}$/i.test(param_accountId)) return {};
        return { accountId: param_accountId.toLowerCase(), suggestedAccountId: param_accountId.toLowerCase() };
      }
      if (segments.length === 1) {
        const param_accountId = decodeURIComponent(segments[0]!);
        if (!/^[a-f0-9]{32}$/i.test(param_accountId)) return {};
        return { accountId: param_accountId.toLowerCase(), suggestedAccountId: param_accountId.toLowerCase() };
      }
      if (segments.length === 3 && segments[1] === "workers-and-pages" && segments[2] === "observability") {
        const param_accountId = decodeURIComponent(segments[0]!);
        if (!/^[a-f0-9]{32}$/i.test(param_accountId)) return {};
        return { accountId: param_accountId.toLowerCase(), suggestedAccountId: param_accountId.toLowerCase() };
      }
      if (segments.length === 5 && segments[1] === "workers" && segments[2] === "services" && segments[3] === "view") {
        const param_accountId = decodeURIComponent(segments[0]!);
        if (!/^[a-f0-9]{32}$/i.test(param_accountId)) return {};
        const param_scriptName = decodeURIComponent(segments[4]!);
        if (!/^[a-z0-9_][a-z0-9_-]{0,254}$/i.test(param_scriptName)) return {};
        return { accountId: param_accountId.toLowerCase(), suggestedAccountId: param_accountId.toLowerCase() };
      }
      if (segments.length === 7 && segments[1] === "workers" && segments[2] === "services" && segments[3] === "view" && segments[5] === "production" && segments[6] === "observability") {
        const param_accountId = decodeURIComponent(segments[0]!);
        if (!/^[a-f0-9]{32}$/i.test(param_accountId)) return {};
        const param_scriptName = decodeURIComponent(segments[4]!);
        if (!/^[a-z0-9_][a-z0-9_-]{0,254}$/i.test(param_scriptName)) return {};
        return { accountId: param_accountId.toLowerCase(), suggestedAccountId: param_accountId.toLowerCase() };
      }
      return {};
    } catch {
      return {};
    }
  },

  resourceUrl({ values }) {
    return `https://dash.cloudflare.com/${encodeURIComponent(values.accountId!)}/workers-and-pages`;
  },

  render({ values, setValues, ensureResources, ui }) {
    const status = values.adminAccess ?? "checking";
    if (status === "checking" && !checkingAdminAccess) {
      if (typeof ui.hasWorkerAdminAccess === "function") {
        checkingAdminAccess = true;
        const checkGen = pollGeneration;
        void ui
          .hasWorkerAdminAccess()
          .then((granted) => {
            checkingAdminAccess = false;
            if (checkGen !== pollGeneration || openingGrant) return;
            setValues({ adminAccess: granted ? "granted" : "missing" });
          })
          .catch((err) => {
            checkingAdminAccess = false;
            if (checkGen !== pollGeneration || openingGrant) return;
            setValues({
              adminAccess: "error",
              grantError: err instanceof Error && err.message ? err.message : "Could not verify permission status. Try again.",
            });
          });
      }
    }

    const retryCheck_grantWorkerAdminAccess = (): void => {
      if (checkingAdminAccess || openingGrant) return;
      setValues({ adminAccess: "checking", grantError: null });
    };

    const grantWorkerAdminAccess = async (): Promise<void> => {
      if (openingGrant || typeof ui.hasWorkerAdminAccess !== "function") return;
      const gen = ++pollGeneration;
      openingGrant = true;
      setValues({ adminAccess: "waiting", grantError: null });
      try {
        await ensureResources([WORKER_ADMIN_GRANT]);
      } catch (err) {
        if (gen !== pollGeneration) return;
        setValues({
          adminAccess: "missing",
          grantError: err instanceof Error && err.message ? err.message : "Workers Admin permission was not granted.",
        });
        return;
      } finally {
        openingGrant = false;
      }
      if (gen !== pollGeneration) return;
      setValues({ adminAccess: "verifying", grantError: null });
      let lastCheckError: string | null = null;
      const checkGrant = async (): Promise<boolean> => {
        try {
          const granted = await ui.hasWorkerAdminAccess();
          if (!granted) lastCheckError = null;
          return granted;
        } catch (err) {
          lastCheckError = err instanceof Error && err.message ? err.message : "Could not verify permission status. Try again.";
          return false;
        }
      };
      if (await checkGrant()) {
        if (gen === pollGeneration) { setValues({ adminAccess: "granted", grantError: null }); }
        return;
      }
      const deadline = Date.now() + ACCESS_WAIT_MS;
      while (Date.now() < deadline) {
        await sleep(ACCESS_POLL_MS);
        if (gen !== pollGeneration) return;
        if (await checkGrant()) {
          if (gen === pollGeneration) { setValues({ adminAccess: "granted", grantError: null }); }
          return;
        }
      }
      if (gen === pollGeneration) {
        setValues({
          adminAccess: lastCheckError ? "error" : "missing",
          grantError: lastCheckError ?? "Workers Admin permission was not granted. Approve access in the Cloudflare pop-up, then try again.",
        });
      }
    };

    return (
      <Section>
      <Field label="Cloudflare account" description="Choose the Cloudflare account where this new Worker will be created.">
        <Autocomplete
          name="accountId"
          value={values.accountId}
          placeholder="Choose an account"
          loadOptions={(query) => ui.listAccounts(query)}
          onChange={(accountId) => setValues({ accountId, suggestedAccountId: null })}
        />
      </Field>
        {values.suggestedAccountId !== null && values.accountId === values.suggestedAccountId && (
          <Notice tone="info">
            {"The agent suggested this Cloudflare account. Confirm it or choose another account before continuing."}
          </Notice>
        )}
        {status === "missing" && (
          <Notice
            tone={values.grantError ? "error" : "info"}
            action={{
              label: values.grantError ? "Retry" : "Grant Workers Admin",
              onClick: () => void grantWorkerAdminAccess(),
            }}
          >
            {values.grantError ?? "Creating a new Cloudflare Worker requires Workers Admin permission (workers-scripts.admin) on this Cloudflare connection."}
          </Notice>
        )}
        {status === "error" && (
          <Notice
            tone="error"
            action={{
              label: "Retry",
              onClick: () => retryCheck_grantWorkerAdminAccess(),
            }}
          >
            {values.grantError ?? "Could not verify permission status. Try again."}
          </Notice>
        )}
        {(status === "waiting" || status === "verifying") && (
          <Notice
            tone="info"
            action={status === "verifying" ? { label: "Retry", onClick: () => void grantWorkerAdminAccess() } : undefined}
          >
            {status === "verifying"
              ? "Verifying Workers Admin authorization, or click Retry to open the pop-up again."
              : "Complete Workers Admin authorization in the Cloudflare pop-up window."}
          </Notice>
        )}
      </Section>
    );
  },
} satisfies ConfiguratorUISpec<CloudflareWorkerCreationConfiguratorRpc, CloudflareWorkerCreationConfiguratorValues>;
