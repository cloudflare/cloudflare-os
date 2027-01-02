import type { ObserverKv } from "@gadgets/gatekeeper-kit/observers";
import type { DriveBindingScope } from "./drive-session";
import type { GoogleVerifierApi } from "./google-verifier-types";
import { recordedUnits } from "./observers";

/** Key prefix for Drive disclosure units. */
export const DRIVE_OBSERVATION_PREFIX = "observedDriveFile:";

/** Data access needed to observe a Drive disclosure. */
export type DriveObservation =
  | { kind: "file"; fileId: string }
  | { kind: "folder"; fileId: string };

/** Whether an observer holds a Drive grant, and whether their account reaches each unit asked. */
export type DriveObserverVerdicts = { baselineAllowed: boolean; allowed: boolean[] };

/** Files are recorded under their encoded ID alone, and folders after `folder:`. */
function decodeObservation(value: string): DriveObservation {
  if (value.startsWith("folder:")) {
    return {kind: "folder", fileId: decodeURIComponent(value.slice("folder:".length))};
  }
  return {kind: "file", fileId: decodeURIComponent(value)};
}

/** The binding-wide Drive requirement, independent of the files later read through it. */
export function scopeRoot(scope: DriveBindingScope): DriveObservation | undefined {
  switch (scope.kind) {
    case "account": return undefined;
    case "folder": return {kind: "folder", fileId: scope.folderId};
    case "file": return {kind: "file", fileId: scope.fileId};
  }
}

/**
 * Throws unless `verifier`'s account holds a Drive grant and reaches the binding's root and every
 * unit earlier releases recorded, which hold the root too on the bindings they made.
 */
export async function requireDriveObserver(
  kv: ObserverKv, scope: DriveBindingScope,
  verifier: Pick<GoogleVerifierApi, "verifyDriveObservations">,
): Promise<void> {
  let units = recordedUnits(kv, DRIVE_OBSERVATION_PREFIX, decodeObservation);
  let root = scopeRoot(scope);
  if (root && !units.some(unit => unit.kind === root.kind && unit.fileId === root.fileId)) {
    units.unshift(root);
  }
  let { baselineAllowed, allowed } = await verifier.verifyDriveObservations(units);
  if (allowed.length !== units.length) {
    throw new Error("Drive observer verification must return one result per unit");
  }
  if (!baselineAllowed) {
    throw new Error(
      "This collaborator has not granted Google Drive access, so they cannot observe this binding.");
  }
  if (allowed.includes(false)) {
    throw new Error("This collaborator cannot access Drive data this workspace has read.");
  }
}
