// The two configurator UIs build the resource URL that `parseCloudflareResourceUrl` then has to
// accept, but they cannot share the builders in `resources.ts`: each configurator module is
// transpiled on its own by `scripts/build-gatekeeper-configurator.ts`, which only strips
// `@gadgets/configurator-ui` and type-only imports, so a runtime import would not resolve inside the
// sandboxed frame. The duplication is therefore deliberate, and this test is what keeps the copies
// honest: it runs each configurator's real `resourceUrl` and requires the result to round-trip through
// the server-side parser. A drift on either side -- a changed path segment, a lost `encodeURIComponent`
// -- shows up here rather than as a resource the backend rejects after the user has filled the form.
import { describe, expect, it } from "vitest";
import accountConfigurator from "../src/configurator/cloudflare-account-configurator-ui.js";
import workerConfigurator from "../src/configurator/cloudflare-worker-configurator-ui.js";
import workerScriptConfigurator from "../src/configurator/cloudflare-worker-script-configurator-ui.js";
import workerCreationConfigurator from "../src/configurator/cloudflare-worker-creation-configurator-ui.js";
import {
  WORKER_ADMIN_GRANT,
  accountObservabilityUrl,
  isPrivateCloudflareGrant,
  parseCloudflareResourceUrl,
  parseWorkerCreationConfiguration,
  workerAccountUrl,
  workerObservabilityUrl,
  workerScriptUrl,
} from "../src/resources.js";
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";

// The configurators never call `ui` from `resourceUrl`; it is present only to satisfy the context type.
const noUi = new Proxy({}, {
  get() { throw new Error("resourceUrl must not call the ui capability"); },
}) as never;

describe("configurator resource URLs", () => {
  it("builds the same account URL the server-side builder does", () => {
    const url = accountConfigurator.resourceUrl!({ values: { accountId: ACCOUNT_ID }, ui: noUi });

    expect(url).toBe(accountObservabilityUrl(ACCOUNT_ID));
    expect(parseCloudflareResourceUrl(url as string)).toEqual({
      kind: "account-observability",
      accountId: ACCOUNT_ID,
    });
  });

  it("builds the same Worker URL the server-side builder does", () => {
    const values = {
      accountId: ACCOUNT_ID,
      workerName: "api-worker",
      metadataAccess: "granted" as const,
      grantError: null,
    };

    const url = workerConfigurator.resourceUrl!({ values, ui: noUi });

    expect(url).toBe(workerObservabilityUrl(ACCOUNT_ID, "api-worker"));
    expect(parseCloudflareResourceUrl(url as string)).toEqual({
      kind: "worker-observability",
      accountId: ACCOUNT_ID,
      workerName: "api-worker",
    });
  });

  it("round-trips a Worker name that needs URL encoding", () => {
    // Worker names allow characters that change the path's meaning if unescaped. A configurator that
    // dropped `encodeURIComponent` would produce a URL the parser reads as a different resource --
    // potentially a wider one -- so the encoded round-trip is the assertion that matters.
    const workerName = "my worker/production?x=1";

    const url = workerConfigurator.resourceUrl!({
      values: { accountId: ACCOUNT_ID, workerName, metadataAccess: "granted", grantError: null },
      ui: noUi,
    }) as string;

    expect(url).toBe(workerObservabilityUrl(ACCOUNT_ID, workerName));
    expect(parseCloudflareResourceUrl(url)).toEqual({
      kind: "worker-observability",
      accountId: ACCOUNT_ID,
      workerName,
    });
  });

  it("reports readiness only once the URL it would build is parseable", () => {
    // `isReady` gates the form's submit button, so it must not enable a submission that the backend
    // would then reject.
    expect(accountConfigurator.isReady!({ values: { accountId: null } })).toBe(false);
    expect(workerConfigurator.isReady!({
      values: { accountId: ACCOUNT_ID, workerName: null, metadataAccess: "granted", grantError: null },
    })).toBe(false);
    expect(workerConfigurator.isReady!({
      values: { accountId: ACCOUNT_ID, workerName: "api-worker", metadataAccess: "missing", grantError: null },
    })).toBe(false);
    expect(workerConfigurator.isReady!({
      values: { accountId: ACCOUNT_ID, workerName: "api-worker", metadataAccess: "checking", grantError: null },
    })).toBe(false);
    expect(workerConfigurator.isReady!({
      values: { accountId: ACCOUNT_ID, workerName: "api-worker", metadataAccess: "granted", grantError: null },
    })).toBe(true);
  });
});
describe("worker-script configurator URL", () => {
  it("round-trips the worker-script configurator URL through parseCloudflareResourceUrl", () => {
    const url = workerScriptConfigurator.resourceUrl({
      values: { accountId: ACCOUNT_ID, scriptName: "api-worker", access: "read", notice: null },
      ui: noUi,
    });
    expect(url).toBe(workerScriptUrl(ACCOUNT_ID, "api-worker"));
    expect(parseCloudflareResourceUrl(url as string)).toEqual({
      kind: "worker-script",
      accountId: ACCOUNT_ID,
      scriptName: "api-worker",
    });
    const editUrl = workerScriptConfigurator.resourceUrl({
      values: { accountId: ACCOUNT_ID, scriptName: "api-worker", access: "edit", notice: null },
      ui: noUi,
    });
    expect(editUrl).toBe(workerScriptUrl(ACCOUNT_ID, "api-worker", "edit"));
    expect(parseCloudflareResourceUrl(editUrl as string)).toEqual({
      kind: "worker-script",
      accountId: ACCOUNT_ID,
      scriptName: "api-worker",
      access: "edit",
    });
    const adminUrl = workerScriptConfigurator.resourceUrl({
      values: { accountId: ACCOUNT_ID, scriptName: "api-worker", access: "admin", notice: null },
      ui: noUi,
    });
    expect(adminUrl).toBe(workerScriptUrl(ACCOUNT_ID, "api-worker", "admin"));
    expect(parseCloudflareResourceUrl(adminUrl as string)).toEqual({
      kind: "worker-script",
      accountId: ACCOUNT_ID,
      scriptName: "api-worker",
      access: "admin",
    });
    expect(() =>
      parseCloudflareResourceUrl(`${workerScriptUrl(ACCOUNT_ID, "api-worker")}?access=superadmin`),
    ).toThrow(/Unsupported Cloudflare Worker access level/i);
    expect(() =>
      parseCloudflareResourceUrl(`${workerScriptUrl(ACCOUNT_ID, "api-worker")}?access=read&access=admin`),
    ).toThrow(/Unsupported Cloudflare Worker access level/i);
  });

  it("gates readiness on accountId, scriptName, and required OAuth grant for edit/admin access", () => {
    expect(workerScriptConfigurator.isReady!({ values: { accountId: null, scriptName: null, notice: null } })).toBe(false);
    expect(workerScriptConfigurator.isReady!({ values: { accountId: ACCOUNT_ID, scriptName: null, notice: null } })).toBe(false);
    expect(workerScriptConfigurator.isReady!({ values: { accountId: ACCOUNT_ID, scriptName: "edge", notice: null } })).toBe(true);
    expect(workerScriptConfigurator.isReady!({ values: { accountId: ACCOUNT_ID, scriptName: "edge", access: "edit", editorAccess: "missing", notice: null } })).toBe(false);
    expect(workerScriptConfigurator.isReady!({ values: { accountId: ACCOUNT_ID, scriptName: "edge", access: "edit", editorAccess: "granted", notice: null } })).toBe(true);
    expect(workerScriptConfigurator.isReady!({ values: { accountId: ACCOUNT_ID, scriptName: "edge", access: "admin", adminAccess: "missing", notice: null } })).toBe(false);
    expect(workerScriptConfigurator.isReady!({ values: { accountId: ACCOUNT_ID, scriptName: "edge", access: "admin", adminAccess: "granted", notice: null } })).toBe(true);
  });
});

describe("configurator initialValuesFromResourceUrl", () => {
  const ctx = (resourceUrl: string, resourceUrlPattern = "") => ({
    resourceUrl,
    resourceUrlPattern,
    ui: noUi,
  });

  it("prefills accountId from a valid account observability URL and ignores malformed inputs", () => {
    const url = accountObservabilityUrl(ACCOUNT_ID.toUpperCase());
    expect(accountConfigurator.initialValuesFromResourceUrl(ctx(url))).toEqual({
      accountId: ACCOUNT_ID,
    });
    expect(
      accountConfigurator.initialValuesFromResourceUrl(
        ctx("https://evil.example/0123456789abcdef0123456789abcdef/workers-and-pages/observability"),
      ),
    ).toEqual({});
    expect(accountConfigurator.initialValuesFromResourceUrl(ctx("not-a-url"))).toEqual({});
    expect(accountConfigurator.initialValuesFromResourceUrl(ctx(workerScriptUrl(ACCOUNT_ID, "edge")))).toEqual({});
  });

  it("prefills accountId and decoded workerName from a valid worker observability URL", () => {
    const workerName = "my worker/production?x=1";
    const url = workerObservabilityUrl(ACCOUNT_ID.toUpperCase(), workerName);
    expect(workerConfigurator.initialValuesFromResourceUrl(ctx(url))).toEqual({
      accountId: ACCOUNT_ID,
      workerName,
    });
    expect(workerConfigurator.initialValuesFromResourceUrl(ctx(accountObservabilityUrl(ACCOUNT_ID)))).toEqual({});
    expect(
      workerConfigurator.initialValuesFromResourceUrl(
        ctx("https://dash.cloudflare.com/not-hex/workers/services/view/edge/production/observability"),
      ),
    ).toEqual({});
  });

  it("prefills accountId, decoded scriptName, and access level from a valid worker-script URL", () => {
    const url = workerScriptUrl(ACCOUNT_ID.toUpperCase(), "billing-worker");
    expect(workerScriptConfigurator.initialValuesFromResourceUrl(ctx(url))).toEqual({
      accountId: ACCOUNT_ID,
      scriptName: "billing-worker",
      access: "read",
    });
    expect(
      workerScriptConfigurator.initialValuesFromResourceUrl(ctx(workerScriptUrl(ACCOUNT_ID, "billing-worker", "edit"))),
    ).toEqual({
      accountId: ACCOUNT_ID,
      scriptName: "billing-worker",
      access: "edit",
    });
    expect(
      workerScriptConfigurator.initialValuesFromResourceUrl(ctx(workerScriptUrl(ACCOUNT_ID, "billing-worker", "admin"))),
    ).toEqual({
      accountId: ACCOUNT_ID,
      scriptName: "billing-worker",
      access: "admin",
    });
    expect(
      workerScriptConfigurator.initialValuesFromResourceUrl(
        ctx(`${workerScriptUrl(ACCOUNT_ID, "billing-worker")}?access=read`),
      ),
    ).toEqual({
      accountId: ACCOUNT_ID,
      scriptName: "billing-worker",
      access: "read",
    });
    expect(
      workerScriptConfigurator.initialValuesFromResourceUrl(
        ctx(`${workerScriptUrl(ACCOUNT_ID, "billing-worker")}?access=invalid`),
      ),
    ).toEqual({});
    expect(
      workerScriptConfigurator.initialValuesFromResourceUrl(
        ctx(`${workerScriptUrl(ACCOUNT_ID, "billing-worker")}?access=`),
      ),
    ).toEqual({});
    expect(
      workerScriptConfigurator.initialValuesFromResourceUrl(
        ctx(`${workerScriptUrl(ACCOUNT_ID, "billing-worker")}?access=read&access=admin`),
      ),
    ).toEqual({});
    expect(
      workerScriptConfigurator.initialValuesFromResourceUrl(
        ctx(`${workerScriptUrl(ACCOUNT_ID, "billing-worker")}?access=edit&access=edit`),
      ),
    ).toEqual({});
    expect(
      workerScriptConfigurator.initialValuesFromResourceUrl(ctx(workerObservabilityUrl(ACCOUNT_ID, "billing-worker"))),
    ).toEqual({});
  });

});

describe("worker-creation configurator URL", () => {
  const ctx = (resourceUrl: string) => ({ resourceUrl, resourceUrlPattern: "", ui: noUi });

  it("round-trips through parseWorkerCreationConfiguration and matches workerAccountUrl", () => {
    const url = workerCreationConfigurator.resourceUrl!({
      values: { accountId: ACCOUNT_ID, suggestedAccountId: null, adminAccess: "granted", grantError: null },
      ui: noUi,
    });
    expect(url).toBe(workerAccountUrl(ACCOUNT_ID));
    expect(parseWorkerCreationConfiguration(url as string)).toEqual({ accountId: ACCOUNT_ID });
    expect(isPrivateCloudflareGrant(WORKER_ADMIN_GRANT)).toBe(true);
  });

  it("gates readiness until an accountId is selected and Workers Admin is granted", () => {
    expect(
      workerCreationConfigurator.isReady!({
        values: { accountId: null, suggestedAccountId: null, adminAccess: "granted", grantError: null },
      }),
    ).toBe(false);
    expect(
      workerCreationConfigurator.isReady!({
        values: { accountId: ACCOUNT_ID, suggestedAccountId: null, adminAccess: "checking", grantError: null },
      }),
    ).toBe(false);
    expect(
      workerCreationConfigurator.isReady!({
        values: { accountId: ACCOUNT_ID, suggestedAccountId: null, adminAccess: "missing", grantError: null },
      }),
    ).toBe(false);
    expect(
      workerCreationConfigurator.isReady!({
        values: { accountId: ACCOUNT_ID, suggestedAccountId: null, adminAccess: "granted", grantError: null },
      }),
    ).toBe(true);
  });

  it("prefills accountId from canonical creation, observability, and Worker URLs and rejects foreign hosts", () => {
    expect(
      workerCreationConfigurator.initialValuesFromResourceUrl!(ctx(workerAccountUrl(ACCOUNT_ID.toUpperCase()))),
    ).toEqual({ accountId: ACCOUNT_ID, suggestedAccountId: ACCOUNT_ID });
    expect(
      workerCreationConfigurator.initialValuesFromResourceUrl!(ctx(`${workerAccountUrl(ACCOUNT_ID)}?access=admin`)),
    ).toEqual({ accountId: ACCOUNT_ID, suggestedAccountId: ACCOUNT_ID });
    expect(
      workerCreationConfigurator.initialValuesFromResourceUrl!(ctx(`https://dash.cloudflare.com/${ACCOUNT_ID}`)),
    ).toEqual({ accountId: ACCOUNT_ID, suggestedAccountId: ACCOUNT_ID });
    expect(
      workerCreationConfigurator.initialValuesFromResourceUrl!(ctx(accountObservabilityUrl(ACCOUNT_ID))),
    ).toEqual({ accountId: ACCOUNT_ID, suggestedAccountId: ACCOUNT_ID });
    expect(
      workerCreationConfigurator.initialValuesFromResourceUrl!(ctx(workerScriptUrl(ACCOUNT_ID, "edge-api"))),
    ).toEqual({ accountId: ACCOUNT_ID, suggestedAccountId: ACCOUNT_ID });
    expect(
      workerCreationConfigurator.initialValuesFromResourceUrl!(ctx(`https://evil.example/${ACCOUNT_ID}/workers-and-pages`)),
    ).toEqual({});
    expect(
      workerCreationConfigurator.initialValuesFromResourceUrl!(ctx("not-a-url")),
    ).toEqual({});
  });
});
