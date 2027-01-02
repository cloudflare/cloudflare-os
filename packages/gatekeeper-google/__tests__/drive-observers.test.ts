import { describe, expect, it, vi } from "vitest";
import {
  DRIVE_OBSERVATION_PREFIX, requireDriveObserver, type DriveObservation, type DriveObserverVerdicts,
} from "../src/drive-observers";
import type { DriveBindingScope } from "../src/drive-session";
import { FakeKv } from "./fake-kv";

const allow = (units: readonly DriveObservation[]): DriveObserverVerdicts =>
  ({ baselineAllowed: true, allowed: units.map(() => true) });

/** Admits an observer to a binding of `scope` whose earlier reads recorded `keys`. */
function admission(
  scope: DriveBindingScope, verdicts: (units: readonly DriveObservation[]) => DriveObserverVerdicts,
  keys: string[] = [],
) {
  let kv = new FakeKv();
  for (let key of keys) kv.put(`${DRIVE_OBSERVATION_PREFIX}${key}`, "observed");
  let verify = vi.fn(async (units: DriveObservation[]) => verdicts(units));
  return { kv, verify, admit: () => requireDriveObserver(kv, scope, { verifyDriveObservations: verify }) };
}

describe("requireDriveObserver", () => {
  it.each([
    ["file", { kind: "file", fileId: "same" }, [{ kind: "file", fileId: "same" }]],
    ["folder", { kind: "folder", folderId: "same" }, [{ kind: "folder", fileId: "same" }]],
    ["account", { kind: "account" }, []],
  ] as const)("asks about what a %s binding is of when nothing was recorded", async (_kind, scope, units) => {
    let { kv, verify, admit } = admission(scope, allow);
    await admit();
    expect(verify).toHaveBeenCalledExactlyOnceWith(units);
    expect([...kv.entries]).toEqual([]);
  });

  it("asks once about the root and every unit earlier reads recorded, in one call", async () => {
    let { verify, admit } = admission({ kind: "folder", folderId: "folder:a/b" }, allow,
      ["folder:child", "folder:folder%3Aa%2Fb", "old%2Ffile"]);
    await admit();
    expect(verify).toHaveBeenCalledExactlyOnceWith([
      { kind: "folder", fileId: "child" }, { kind: "folder", fileId: "folder:a/b" },
      { kind: "file", fileId: "old/file" },
    ]);
  });

  it("refuses a joiner denied one unit", async () => {
    let { admit } = admission({ kind: "folder", folderId: "folder-1" },
      units => ({ baselineAllowed: true, allowed: units.map(({ kind }) => kind === "folder") }), ["file-1"]);
    await expect(admit()).rejects.toThrow("This collaborator cannot access Drive data this workspace has read.");
  });

  it("refuses a joiner holding no Drive grant, even where nothing was read", async () => {
    let { admit } = admission({ kind: "account" }, () => ({ baselineAllowed: false, allowed: [] }));
    await expect(admit()).rejects.toThrow(/has not granted Google Drive access/);
  });

  it("refuses an answer that does not cover every unit", async () => {
    let { admit } = admission(
      { kind: "file", fileId: "file-1" }, () => ({ baselineAllowed: true, allowed: [] }));
    await expect(admit()).rejects.toThrow(/one result per unit/);
  });
});
