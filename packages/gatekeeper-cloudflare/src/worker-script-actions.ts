// The changes a "read and deploy" Worker binding can ask for. The Workshop decides when each runs:
// an agent's waits for approval, an accepted gadget's may not.

import { ActionApplyError, defineActions, type TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import type { WorkersVersion, WorkersVersionInput } from "./openapi/index.d.ts";
import { classifyCloudflarePreDispatchError, runCloudflareMutation } from "./platform-api";
import { VENDOR_ID } from "./vendor";
import { DOWNLOAD_SCRIPT_MAX_BYTES } from "./cloudflare-client";
import type { WorkerScriptApi } from "./worker-script-api";

/** A module whose content an upload replaces. */
export type ReplacedModule = { name: string; content: string };

export type WorkerScriptActions = {
  uploadVersion: {
    baseVersionId: string;
    baseNumber: number;
    modules: ReplacedModule[];
    message: string;
  };
  deployVersion: {
    versionId: string;
    number: number;
    createdOn: string;
    versionMessage?: string;
    /** The deployment serving traffic when this was requested, or null when there was none. */
    replaces: { id: string; versions: string[] } | null;
    message: string;
  };
};

export type WorkerScriptAction = TaggedAction<WorkerScriptActions>;

export type WorkerScriptActionHost = { api: WorkerScriptApi; scriptName: string };

// Cloudflare silently drops any setting an upload leaves out, so each one is copied.
const COPIED_SETTINGS = [
  "cache_options", "compatibility_date", "compatibility_flags", "limits", "package_dependencies",
  "placement", "usage_model",
] as const satisfies readonly (keyof WorkersVersion & keyof WorkersVersionInput)[];

// What Cloudflare reports about a version rather than takes, or what the upload sets itself.
// `env` repeats `bindings`.
const NOT_SETTINGS: ReadonlySet<string> = new Set([
  "annotations", "author_email", "author_id", "bindings", "created_on", "env", "id",
  "main_module", "modules", "number", "source", "startup_time_ms", "urls",
]);

/**
 * The upload that replaces some of a version's modules and keeps everything else about it.
 *
 * Throws for a version with anything this doesn't know how to keep, such as static assets or
 * Durable Object classes: uploading without it would remove it from the Worker unnoticed.
 */
export function versionInputFrom(
  base: WorkersVersion, replaced: readonly ReplacedModule[], message: string,
): WorkersVersionInput {
  const copied: ReadonlySet<string> = new Set(COPIED_SETTINGS);
  const unsupported = Object.entries(base)
    .filter(([key, value]) => !copied.has(key) && !NOT_SETTINGS.has(key) &&
      value !== null && value !== undefined && !(Array.isArray(value) && value.length === 0))
    .map(([key]) => key);
  if (unsupported.length > 0) {
    throw new Error(
      `This Worker can't be uploaded from here, because it uses settings that would be lost: ` +
      `${unsupported.join(", ")}. Deploy it with Wrangler instead.`);
  }

  const contents = new Map(replaced.map(({ name, content }) => [name, content]));
  if (contents.size !== replaced.length) throw new Error("Each module can be given only once.");
  // A replaced module's old source map would point stack traces at the wrong lines.
  const kept = (base.modules ?? []).filter(({ name, content_type }) =>
    contents.has(name) || content_type !== "application/source-map" ||
    !contents.has(name.replace(/\.map$/, "")));
  const modules = kept.map(module => {
    const content = contents.get(module.name);
    if (content === undefined) return module;
    contents.delete(module.name);
    return { ...module, content_base64: new TextEncoder().encode(content).toBase64() };
  });
  if (contents.size > 0) {
    throw new Error("That version has no module by that name. getScriptContent() lists them.");
  }
  // Reads are capped, so a larger version could be uploaded but not read or edited again. Source
  // maps don't count, because reading a version's code leaves them out.
  const encoded = modules.filter(({ content_type }) => content_type !== "application/source-map")
    .reduce((total, module) => total + (module.content_base64?.length ?? 0), 0);
  if (encoded > Math.ceil(DOWNLOAD_SCRIPT_MAX_BYTES * 4 / 3)) {
    throw new Error("The new version would be over 2 MB of code. Deploy with Wrangler instead.");
  }

  return {
    ...Object.fromEntries(COPIED_SETTINGS.flatMap(key =>
      base[key] === undefined ? [] : [[key, base[key]]])),
    main_module: base.main_module,
    modules,
    // Copied by name, so no value passes through here. Without `version_id` Cloudflare copies
    // from the newest upload, which may not be the version this one is based on.
    bindings: (base.bindings ?? []).map(({ name }) =>
      ({ type: "inherit" as const, name, version_id: base.id })),
    annotations: { "workers/message": message },
  };
}

/** Runs the reads an apply makes before its write, so a failed one leaves the action retryable. */
async function beforeWrite<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw classifyCloudflarePreDispatchError(error);
  }
}

export const workerScriptActions = defineActions<WorkerScriptActionHost, WorkerScriptActions>({
  uploadVersion: {
    kind: { tag: "worker.version.upload", label: "Upload Worker version" },
    // Rule 4: a Worker with preview URLs runs the new code, with its real bindings, on upload.
    autoApprovable: false,
    // Reads don't show an upload until it's made, and it has no ID to deploy before then.
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: ({ baseNumber, baseVersionId, modules, message }, { scriptName }) => {
      const builder = buildDescription(
        "Uploads new code without moving the Worker's traffic to it. If the Worker has preview " +
        "URLs, anyone who can open them can run the code as soon as it's uploaded, with the " +
        "Worker's real bindings and secrets. Settings, bindings, secrets and the modules not " +
        "listed here stay as they are in the version it's based on, except that a replaced " +
        "module loses its old source map unless a new one is listed.")
        .inline("Worker", scriptName)
        .inline("Based on version", `${baseNumber} (${baseVersionId})`)
        .inline("Message", message);
      for (const { name, content } of modules) {
        // The name is a value, as a label doesn't show invisible characters.
        builder.inline("Module", name).verbatim("New code", content);
      }
      return {
        title: sanitizeTitle(`Upload a new version of ${scriptName}`),
        ...builder.finish(),
        implementsRevert: false,
      };
    },
    apply: async ({ baseVersionId, modules, message }, { api }) => {
      const base = await beforeWrite(() => api.findVersion(baseVersionId, true, true));
      // A deleted version never comes back, so retrying could only fail again.
      if (!base) {
        throw new ActionApplyError("The version this was based on was deleted, so nothing was uploaded. " +
          "Upload again from a newer version.");
      }
      const input = await beforeWrite(async () => versionInputFrom(base, modules, message));
      await runCloudflareMutation(() => api.uploadVersion(input));
    },
  },
  deployVersion: {
    kind: { tag: "worker.deployment.deploy", label: "Deploy Worker version" },
    // Rule 5: this changes what the Worker's visitors get.
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: true,
    describe: (payload, { scriptName }) => {
      const builder = buildDescription("Sends all of the Worker's traffic to this version.")
        .inline("Worker", scriptName)
        .inline("Version", `${payload.number} (${payload.versionId})`)
        .inline("Uploaded", payload.createdOn);
      if (payload.versionMessage) builder.inline("Version message", payload.versionMessage);
      builder
        .list("Replaces", payload.replaces?.versions ?? ["Nothing is deployed"])
        .inline("Message", payload.message);
      return {
        title: sanitizeTitle(`Deploy version ${payload.number} of ${scriptName}`),
        ...builder.finish(),
        implementsRevert: false,
      };
    },
    apply: async ({ versionId, replaces, message }, { api, scriptName }) => {
      const [current] = await beforeWrite(() =>
        api.listDeployments(scriptName, { page: 1, per_page: 1 }));
      // The request was to replace what was live then. Someone may have shipped a fix since.
      if ((current?.id ?? null) !== (replaces?.id ?? null)) {
        throw new ActionApplyError(
          "Another version was deployed after this was requested, so nothing was changed. " +
          "Check what is live now and ask again.");
      }
      await runCloudflareMutation(() => api.deployVersion(scriptName, versionId, message));
    },
  },
}, {
  // The binding holds the Worker's permanent ID, so a reconnected account changes the same Worker
  // or is refused by Cloudflare. As with Google Docs edits, a waiting change deliberately survives a
  // reconnect, even one as another Cloudflare user: it runs with the permissions of whoever is
  // connected when it's approved.
  fence: "none",
  vendorId: VENDOR_ID,
});
