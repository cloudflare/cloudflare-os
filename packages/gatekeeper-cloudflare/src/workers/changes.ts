// The changes a script can ask for, as actions in the gate's queue. Each is sent through the gate's
// own route for it, which checks its schema and the connection again. What is here is what those
// routes cannot do: look at what is live before queuing one, and again right before sending it.

import { sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import type { ActionFile } from "@gadgets/gatekeeper-kit/action-files";
import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { SendFailed, type GateAction, type GateHost, type HttpGate } from "@gadgets/gatekeeper-http";
import type { Read } from "@gadgets/gatekeeper-http/policy";
import type { ApplyActionsResult } from "@gadgets/workshop-shared/gatekeeper";
import { errorsOf } from "./answers";
import { renderCard } from "./card";
import type { Change, Json, ReadCloudflare, State } from "./change";
import { deployment, liveState } from "./deployments";
import type { UploadedFile } from "./form";
import { matchRoute } from "./paths";
import { API_BASE_PATH } from "./policy";
import { scope } from "./scope";
import { upload } from "./upload";

export const CHANGES: Record<"deploy" | "upload", Change> = { deploy: deployment, upload };

/** What tells an uploaded file from another. `digest` is the SHA-256 of its bytes. */
export type FileId = { name: string; type: string; digest: string };

/** A change as it was checked, which is exactly what approving it sends. */
export type SavedWrite = {
  /** What it does, in plain words. */
  title: string;
  url: string;
  /** Canonical JSON. */
  body: string;
  /**
   * The body as the script gave it, before `complete` filled it in from what was live. Missing from
   * a record saved before this was kept.
   */
  asked?: string;
  /** ISO time. Not part of the request. */
  queuedAt: string;
  /** What it was prepared against, which must still hold when it is sent. */
  state: State;
};

export type Changes = { deploy: SavedWrite; upload: SavedWrite };
export type SavedChange = { kind: keyof Changes; payload: SavedWrite };
export type WorkersHttpGate = HttpGate<Changes>;
type Journal = WorkersHttpGate["journal"];

/** The gate reads below its base URL and gives the whole answer. */
export const resultsOf = (read: Read): ReadCloudflare => async (pathname) =>
  ((await read(pathname.slice(API_BASE_PATH.length))) as { result?: unknown }).result;

export const fileId = async ({ name, type, bytes }: UploadedFile): Promise<FileId> => ({
  name,
  type,
  digest: Buffer.from(await crypto.subtle.digest("SHA-256", bytes as BufferSource)).toString("hex"),
});

/** The same for the files the gate keeps for a change. */
export const storedIds = (files: readonly ActionFile[] = []): FileId[] =>
  files.map(({ name, type, file }) => ({ name, type, digest: file.digest }));

/**
 * Names a waiting change to the preview that its card opens. Everyone who sees the action log sees
 * this, so it is a hash: it leads back to the change while that waits, and says nothing about it.
 */
export async function anchorOf(
  { url, body, queuedAt }: SavedWrite,
  files: readonly FileId[],
): Promise<string> {
  const digests = files.map(({ name, digest }) => [name, digest]);
  const bytes = new TextEncoder().encode(JSON.stringify([url, body, queuedAt, digests]));
  return `change-${Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex")}`;
}

/**
 * Names a request in an error. When one fails, the Workshop also stops the newer ones
 * the user approves and shows this error on them, so it has to say whose it is.
 */
function nameOf(kind: keyof Changes, { title, body, queuedAt }: SavedWrite, id: number): string {
  const label = CHANGES[kind].label(JSON.parse(body) as Json);
  const time = `${queuedAt.slice(0, 16).replace("T", " ")} UTC`;
  return `Request ${id}, "${title}" (${label ? `${label}, ` : ""}queued ${time})`;
}

const DENY_FIRST = "Deny this request before approving newer ones.";
const ASK_AGAIN = `${DENY_FIRST} If the change is still wanted, ask for it again.`;

const reconnected = (request: string) =>
  `${request} was not sent: the Cloudflare account was disconnected or reconnected after it was queued. ` +
  ASK_AGAIN;

/** Says which request a reconnect cancelled, since approving one can fail on an earlier one. */
export function nameReconnected(result: ApplyActionsResult, journal: Journal): ApplyActionsResult {
  const { failed } = result;
  const record = failed && journal.get(failed.action);
  // Only a change refused before it was sent. Others keep their own message after a reconnect:
  // "was not sent" on one with an unknown outcome could get it done twice.
  if (record?.state !== "failed" || !record.undispatched) return result;
  const { kind, payload } = record.action as SavedChange;
  const message = reconnected(nameOf(kind, payload, failed!.action));
  return { ...result, failed: { ...failed!, message } };
}

/**
 * What makes two changes the same request: what the script asked for, not the body filled in from
 * what was live, which another deployment changes. Compare it as a value, since JSON keys can come
 * in any order. Throws for a record that does not say what was asked for: it may be any change, and
 * the gate takes one it cannot compare to be the same.
 */
export const identityOf = ({ url, asked }: SavedWrite) => {
  if (asked === undefined) throw new Error("Saved without what was asked for.");
  return [url, JSON.parse(asked) as Json];
};

/** An upload always has files. One queued before the gate kept them has none, and is not sent. */
async function filesOf(gate: GateHost, kind: keyof Changes): Promise<UploadedFile[]> {
  const files = await gate.files();
  if (kind === "upload" && files.length === 0) {
    throw new ActionApplyError(`Not sent: its files are gone. ${ASK_AGAIN}`);
  }
  return files;
}

export function changeActions(
  isSignIn: (generation: string) => Promise<boolean>,
): { [K in keyof Changes]: GateAction<SavedWrite> } {
  const actionOf = (kind: keyof Changes): GateAction<SavedWrite> => {
    const change = CHANGES[kind];
    return {
      kind: change.kind,
      identity: identityOf,
      // A person always decides. See policy.ts.
      autoApprovable: false,
      // The list a change joins shows it, but reads of what it causes, such as logs, cannot. The
      // agent waits rather than act on those.
      delivery: "await-decision",

      async describe(write, gate) {
        const body = JSON.parse(write.body) as Json;
        const files = await gate.files();
        const about = files.map(
          ({ name, type, bytes, digest }) =>
            `${name}: ${type}, ${bytes.byteLength} bytes, SHA-256 ${digest}`,
        );
        const title = sanitizeTitle(write.title);
        return {
          title,
          ...renderCard(
            change.description,
            change.card({ body, files, live: write.state.live }),
            [
              { label: "Exact request, sent once", text: `POST ${write.url}` },
              ...(about.length > 0 ? [{ label: "Files, sent in the request body", items: about }] : []),
              { label: "Request body", json: body },
            ],
          ),
          ...(change.compare && { location: { anchor: await anchorOf(write, files), label: title } }),
          implementsRevert: false,
        };
      },

      async apply(write, gate, { id, fence }) {
        const request = nameOf(kind, write, id);
        const stop = (error: Error): never => {
        throw error;
      };
      /** Nothing was sent. If the account was disconnected meanwhile, nothing ever will be. */
        const stopIfReplaced = async () => {
          // An account that cannot say leaves the change waiting, and is asked again next time.
          const same = await isSignIn(fence!.generation).catch(() => true);
          if (!same) stop(new ActionApplyError(reconnected(request)));
        };
        const wait = async (what: "sent" | "done", why: string): Promise<never> => {
          await stopIfReplaced();
          const { stopped } = scope().applying ?? {};
          throw new SendFailed("not-sent", `${request} was not ${what}: ${stopped ? `${stopped.message}.` : why}`);
        };
        const url = new URL(write.url);
        const saved = JSON.parse(write.body) as Json;
        const body = change.encode ? change.encode(saved, await filesOf(gate, kind)) : saved;

        let now: State;
        try {
          now = await liveState(url, resultsOf(gate.read));
        } catch {
          return await wait("sent", "what is live now could not be checked. Try again.");
        }
        const { facts } = write.state;
        const changed = Object.keys({ ...facts, ...now.facts }).find((name) => facts[name] !== now.facts[name]);
        if (changed) {
          stop(new ActionApplyError(`${request} was not sent: the ${changed} changed after it was queued. ${ASK_AGAIN}`));
        }

        try {
          await gate.request({ ...matchRoute("POST", url)!, body });
        } catch (error) {
          if (!(error instanceof SendFailed)) throw error;
          const { outcome, status, response } = error;
          if (outcome === "unknown") {
            const what = status === undefined ? "did not answer" : `had a problem (HTTP ${status})`;
            stop(
              new ActionOutcomeUnknownError(
                `${request} may or may not have happened. Cloudflare ${what}. Check what is live, then ` +
                  "deny this request before approving newer ones.",
              ),
            );
          }
          if (outcome === "not-sent") {
            if (status === undefined) await wait("sent", "what is live now could not be checked. Try again.");
            await wait("done", "Cloudflare is limiting requests. Try again.");
          }
          // With no answer, the gate stopped it: the connection or the Worker is not what it was.
          if (status === undefined) {
            await stopIfReplaced();
            stop(new ActionApplyError(`${request} was not sent: what it was checked against has changed. ${ASK_AGAIN}`));
          }
          const detail = errorsOf(response)
            .map(({ code, message }) => `${message} [${code}]`)
            .join("; ");
          stop(
            new ActionApplyError(
              `${request} was refused by Cloudflare, so nothing changed: ${detail || `HTTP ${status}`}. ${DENY_FIRST}`,
            ),
          );
        }
      },

    };
  };
  return { deploy: actionOf("deploy"), upload: actionOf("upload") };
}
