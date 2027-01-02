import { env } from "cloudflare:test";
import type { DriveBindingScope } from "../../src/drive-session";
import type { DriveAccess, DriveComment, GoogleDriveFolderSession } from "../../src/drive-types";
import type { DriveFileReadOptions } from "../../src/drive-read-types";
import type { DriveAccessLevel } from "../../src/resources";

/** A method of a Drive session, whichever scope it has. */
export type DriveMethod = keyof GoogleDriveFolderSession;

let facets = 0;

/**
 * A Drive binding of `scope`, on a TestHooks object of its own: read and write, unless `access`
 * is `null`, which makes one with no access level. `facet` names an earlier binding's facet, to
 * make a binding over its storage. `deployment` runs its gatekeeper as a deployment that keeps
 * Google Drive read-only does.
 */
export function binding(
  scope: DriveBindingScope = { kind: "account" },
  access: DriveAccessLevel | null = "write",
  facet = `drive-binding-${++facets}`,
  deployment?: "read",
) {
  let hooks = env.TEST_HOOKS.getByName(facet);
  let props = { scope, ...(access ? { access } : {}), ...(deployment ? { deployment } : {}) };
  let callIn = (path: string[], method: DriveMethod, ...args: unknown[]) =>
    hooks.callDrive(facet, props, method, args, path);
  let call = (method: DriveMethod, ...args: unknown[]) => callIn([], method, ...args);
  /** The outcome of a call through the folders of `path` that queued a write. */
  let queuedIn = async (path: string[], method: DriveMethod, ...args: unknown[]) => {
    let outcome = await callIn(path, method, ...args);
    if (outcome.error !== undefined) throw new Error(outcome.error);
    let { actionId, action } = outcome;
    if (actionId === undefined || action === undefined) throw new Error(`${method} queued nothing`);
    return { ...outcome, actionId, action };
  };
  let read = async <Value>(method: DriveMethod, fileId: string) => {
    let outcome = await call(method, fileId);
    if (outcome.error !== undefined) throw new Error(outcome.error);
    return outcome.value as Value;
  };
  return {
    facet,
    call,
    callIn,
    queued: (method: DriveMethod, ...args: unknown[]) => queuedIn([], method, ...args),
    queuedIn,
    access: (fileId: string) => read<DriveAccess[]>("listAccess", fileId),
    comments: async (fileId: string) => (await read<DriveComment[][]>("listComments", fileId)).flat(),
    apply: (actionId: number) => hooks.applyDrive(facet, props, actionId),
    reject: (actionId: number) => hooks.rejectDrive(facet, props, actionId),
    /** Reads `fileId` whole, running `between` once the first of its bytes have arrived. */
    readAcross: (fileId: string, between: () => Promise<void>) =>
      hooks.readDriveAcross(facet, props, fileId, between),
    /**
     * Reads `fileId` with `options`, whole by default, running `between` where the read first
     * authorizes what it reads.
     */
    readHeld: (fileId: string, between: () => Promise<void>, options: DriveFileReadOptions = {}) =>
      hooks.readDriveHeld(facet, props, fileId, between, options),
    revert: (actionId: number) => hooks.revertDrive(facet, props, actionId),
    /** The IDs of the writes still to be applied. */
    waiting: () => hooks.driveQueued(facet, props),
    autoApprovable: () => hooks.driveAutoApprovable(facet, props),
    types: () => hooks.driveTypes(facet, props),
    describe: () => hooks.describeDrive(facet, props),
    orphan: (actionId: number) => hooks.orphanDriveClaim(facet, props, actionId),
    fail: (actionId: number) => hooks.failDriveAction(facet, props, actionId),
    restart: () => hooks.restartDrive(facet),
    attempts: () => hooks.driveAttempts(facet, props),
    age: (actionId: number, ms: number) => hooks.ageDriveAttempt(facet, props, actionId, ms),
    /** The keys the binding stores under `prefix`, in key order. */
    storedKeys: (prefix: string) => hooks.driveStoredKeys(facet, props, prefix),
    /** What the binding stores under `key`, as JSON, or `null`. */
    stored: (key: string) => hooks.driveStored(facet, props, key),
    /** Stores `json` under `key`, as a write behind the binding's back does. */
    store: (key: string, json: string) => hooks.writeDriveStored(facet, props, key, json),
    /**
     * Calls `method` and returns the ID it allocated once it has reached its submission, which
     * stays unanswered, and the action staged, until `releaseSubmission()`.
     */
    holdSubmission: (method: DriveMethod, ...args: unknown[]) =>
      hooks.holdDriveSubmission(facet, props, method, args),
    /** Answers the submission `holdSubmission()` holds, reporting how its call ended. */
    releaseSubmission: () => hooks.releaseDriveSubmission(),
  };
}
