// The pure parts of admin writes to workspaces: what is computed from its arguments alone, with no
// storage read and no call made.

import type { AdminWriteAction, AdminWriteArgs, AdminWriteRecord } from "@gadgets/workshop-shared/api";

/** What OverseerDurableObject.applyAdminWrite() is given: the write, and the admin who makes it,
 * through which session and, through the admin connection, for which agent, for the
 * AdminWriteRecord the workspace appends. */
export type AdminWriteCall =
    Pick<AdminWriteRecord, "admin" | "sessionId" | "via" | "agent" | "reason"> & {
  action: AdminWriteAction;
  args: AdminWriteArgs;
};

// The arguments each action takes: exactly the list in AdminWriteArgs' doc.
const WRITE_ARGS: Record<AdminWriteAction,
    { required: (keyof AdminWriteArgs)[]; optional?: (keyof AdminWriteArgs)[] }> = {
  stopAgent: { required: ["chatId"] },
  restartWorkspace: { required: [] },
  rollbackWorkspace: { required: ["to"] },
};

// What an argument's value must be beyond its type, which the RPC validator has checked: `keep`
// returns the value to keep, or undefined for one that is refused.
type WriteArgRule<T> = { must: string; keep: (value: T) => T | undefined };

const ID: WriteArgRule<number> = {
  must: "be a non-negative whole number",
  keep: value => Number.isSafeInteger(value) && value >= 0 ? value : undefined,
};

// A date, a time to the minute at least, and a zone: without the zone the instant would depend on
// where the server runs.
const ISO_INSTANT =
    /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|([+-])(\d\d):(\d\d))$/;

// Kept as Date.toISOString() writes it, so that the record names the instant one way however it
// was typed. Read back in the zone it was typed in, it must show the date and time that were
// typed: Date.parse() carries a day its month does not have into the next month, and a typo must
// not roll a workspace back to another day.
const INSTANT: WriteArgRule<string> = {
  must: "be an ISO 8601 date and time with its zone, such as 2026-01-31T12:00:00Z",
  keep: value => {
    let [matched, sign, hours, minutes] = ISO_INSTANT.exec(value) ?? [];
    let time = matched ? Date.parse(value) : NaN;
    if (Number.isNaN(time)) return undefined;
    let offset = sign ? Number(`${sign}1`) * (Number(hours) * 60 + Number(minutes)) * 60_000 : 0;
    return new Date(time + offset).toISOString().slice(0, 16) === value.slice(0, 16)
        ? new Date(time).toISOString() : undefined;
  },
};

// Every argument has a rule: one without does not compile.
type WriteArgValues = Required<AdminWriteArgs>;
const WRITE_ARG_RULES: { [Name in keyof WriteArgValues]: WriteArgRule<WriteArgValues[Name]> } = {
  chatId: ID,
  to: INSTANT,
};

// Puts `value` in `kept` under `name`, as its rule keeps it.
function keepWriteArg<Name extends keyof WriteArgValues>(
    kept: AdminWriteArgs, name: Name, value: WriteArgValues[Name]): void {
  let rule = WRITE_ARG_RULES[name];
  let clean = rule.keep(value);
  if (clean === undefined) throw new TypeError(`\`${name}\` must ${rule.must}.`);
  kept[name] = clean;
}

/** Whether only a super admin may make `action`, themselves and never through the admin
 * connection: a rollback, the one write that can give its caller something (see
 * AdminApi.writeWorkspace()). */
export function adminWriteNeedsSuperAdmin(action: AdminWriteAction): boolean {
  return action === "rollbackWorkspace";
}

/** How far from the instant a rollback names what is restored may be, in milliseconds, as its
 * checks allow for: the platform restores "approximately" that instant, and a time a record
 * carries is read from the clock before the write that stores it commits. */
export const ROLLBACK_MARGIN_MS = 60_000;

/** The arguments `action` takes, each validated and nothing else kept: throws TypeError for a
 * missing required one, one the action does not take, a chat id that is not a non-negative safe
 * integer, or an instant that is not an ISO 8601 date and time with its zone. */
export function adminWriteArgs(action: AdminWriteAction, args: AdminWriteArgs): AdminWriteArgs {
  // An own entry only: "constructor" names no action.
  if (!Object.hasOwn(WRITE_ARGS, action)) throw new TypeError("No such write action.");
  let { required, optional = [] } = WRITE_ARGS[action];
  let taken: string[] = [...required, ...optional];
  // The validator lets through properties the type does not declare, so every key is looked at.
  // Only an argument some write takes is named: a name the client made up is never repeated, since
  // the message is logged.
  for (let [name, value] of Object.entries(args)) {
    if (value !== undefined && !taken.includes(name)) {
      throw new TypeError(Object.hasOwn(WRITE_ARG_RULES, name)
          ? `"${action}" takes no \`${name}\`.`
          : `"${action}" was given an argument no write takes.`);
    }
  }

  // Built field by field from the table, so that nothing else the client sent is kept.
  let kept: AdminWriteArgs = {};
  for (let name of required) {
    let value = args[name];
    if (value === undefined) throw new TypeError(`"${action}" needs \`${name}\`.`);
    keepWriteArg(kept, name, value);
  }
  for (let name of optional) {
    let value = args[name];
    if (value !== undefined) keepWriteArg(kept, name, value);
  }
  return kept;
}
