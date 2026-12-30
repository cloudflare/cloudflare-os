import { Autocomplete, Field, h, RadioCards, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type {
  CalendarConfiguratorRpc, CalendarConfiguratorValues, ConfiguratorOption,
} from "./calendar-configurator-types";

// Mirrors `hasCalendarWriteRole` in calendar-api.ts; this module is transpiled on its own.
const WRITABLE_ROLES: Record<string, true> = {
  owner: true,
  writer: true,
  writerWithoutPrivateAccess: true,
};

/**
 * Latest known writability per calendar ID from the current search or pre-fill, used when
 * snapshotting `writeRestriction` into form values and to avoid redundant lookups.
 */
const knownWritability = new Map<string, boolean>();
let searchRequest = 0;
let checkRequest = 0;
let checkedCalendar: { id: string; state: "loading" | "failed" } | null = null;
/** Currently rendered non-primary calendar selection, so fresh search replies can update it. */
let currentSelection: { calendarId: string | null; writeRestriction: "readOnly" | "unknown" | null } = {
  calendarId: null,
  writeRestriction: null,
};

function recordCalendarOptions(options: ConfiguratorOption[]): Set<string> {
  const updated = new Set<string>();
  for (const option of options) {
    if (option.meta === "reader") {
      knownWritability.set(option.value, false);
      updated.add(option.value);
    } else if (option.meta && Object.hasOwn(WRITABLE_ROLES, option.meta)) {
      knownWritability.set(option.value, true);
      updated.add(option.value);
    }
  }
  return updated;
}

function ensureWritability(
  calendarId: string,
  ui: CalendarConfiguratorRpc,
  setValues: (patch: Partial<CalendarConfiguratorValues>) => void,
): void {
  if (checkedCalendar?.id === calendarId) return;
  const request = ++checkRequest;
  checkedCalendar = { id: calendarId, state: "loading" };
  const known = knownWritability.get(calendarId);
  const check = known !== undefined
    ? Promise.resolve(known)
    : ui.getCalendarAccess(calendarId).then(role => role === "write");
  check.then(
    canWrite => {
      if (request !== checkRequest) return;
      knownWritability.set(calendarId, canWrite);
      checkedCalendar = null;
      setValues({ writeRestriction: canWrite ? null : "readOnly" });
    },
    () => {
      if (request !== checkRequest) return;
      checkedCalendar = { id: calendarId, state: "failed" };
      setValues({});
    },
  );
}

/**
 * Effective connection access for the current form values. A reader-only calendar is kept
 * read-only via `writeRestriction` without overwriting `values.access`, so switching back to a
 * writable calendar restores the user's prior choice (or leaves a blank form unset), and
 * `isReady` / `resourceUrl` always match the values rendered on screen. Unconfirmed writability
 * (`"unknown"`) refuses write access until confirmed while still allowing read-only.
 */
function effectiveAccess(values: CalendarConfiguratorValues): "read" | "write" | null {
  if (values.calendarId && values.calendarId !== "primary") {
    if (values.writeRestriction === "readOnly") return "read";
    if (values.writeRestriction === "unknown") return values.access === "read" ? "read" : null;
  }
  return values.access === "read" || values.access === "write" ? values.access : null;
}

/** The suggested calendar if the account's role allows `access`, with `primary` resolved to a stable ID. */
async function usableCalendar(suggested: string, access: "read" | "write", ui: CalendarConfiguratorRpc) {
  if (suggested === "primary") {
    const id = await ui.getPrimaryCalendarId();
    knownWritability.set(id, true);
    return { calendarId: id };
  }
  if (!suggested) return {};
  const role = await ui.getCalendarAccess(suggested);
  if (role === "none") return {};
  const canWrite = role === "write";
  knownWritability.set(suggested, canWrite);
  if (access === "write") return canWrite ? { calendarId: suggested } : {};
  return { calendarId: suggested, ...(canWrite ? {} : { writeRestriction: "readOnly" as const }) };
}

export default {
  // No access is chosen for a blank form: a template that changes events would fail on a connection
  // made read-only unasked, and one that changes events unasked is what Read only exists to avoid.
  initial: { availabilityMode: "thisCalendar" },

  isReady({ values }) {
    return typeof values.calendarId === "string" &&
      values.calendarId.length > 0 && values.calendarId !== "primary" &&
      effectiveAccess(values) !== null;
  },

  async initialValuesWithoutResourceUrl({ ui }) {
    return { calendarId: await ui.getPrimaryCalendarId() };
  },

  async initialValuesFromResourceUrl({ resourceUrl, ui }) {
    const parsed = new URL(resourceUrl);
    const availabilityMode = parsed.searchParams.get("availability") === "allVisible"
      ? "allVisible" : "thisCalendar";
    // A requested URL asks for changes unless it says otherwise, as the gatekeeper reads it. One the
    // gatekeeper would refuse leaves the choice to the user.
    const given = parsed.searchParams.getAll("access");
    const access = given.length === 0 ? "write"
      : given.length === 1 && (given[0] === "read" || given[0] === "write") ? given[0] : undefined;
    // A failed lookup leaves the calendar for the user to choose, without dropping the modes, as
    // does one the account can't change on a request for changes, which would all fail.
    const calendar = await usableCalendar(
      decodeURIComponent(parsed.pathname.split("/")[2] ?? ""), access ?? "write", ui,
    ).catch(() => ({}));
    return { ...calendar, availabilityMode, ...(access ? { access } : {}) };
  },

  resourceUrl({ values }) {
    const calendarId = encodeURIComponent(values.calendarId ?? "");
    const availabilityMode = values.availabilityMode === "allVisible" ? "allVisible" : "thisCalendar";
    const access = effectiveAccess(values) === "write" ? "" : "&access=read";
    return `https://calendar.google.com/calendar/${calendarId}/?availability=${availabilityMode}${access}`;
  },

  render({ values, setValues, ui }) {
    const availabilityMode = values.availabilityMode === "allVisible" ? "allVisible" : "thisCalendar";
    const calendarId = typeof values.calendarId === "string" &&
      values.calendarId.length > 0 && values.calendarId !== "primary"
      ? values.calendarId : null;
    const writeRestriction = calendarId !== null ? (values.writeRestriction ?? null) : null;
    currentSelection = { calendarId, writeRestriction };
    if (calendarId && writeRestriction === "unknown") ensureWritability(calendarId, ui, setValues);
    const writeDisabled = writeRestriction === "readOnly" || writeRestriction === "unknown";
    const writeDescription = writeRestriction === "readOnly"
      ? "Your account can only read this calendar."
      : writeRestriction === "unknown"
        ? (checkedCalendar?.id === calendarId && checkedCalendar.state === "failed"
          ? "Couldn't confirm whether your account can edit this calendar."
          : "Checking whether your account can edit this calendar...")
        : "Also create and change events where your account can edit the calendar.";
    const access = effectiveAccess(values);
    return <Section>
      <Field
        label="Calendar"
        description="Choose the calendar this connection reads. A colleague's calendar opens from their full email once they share event details with you."
      >
        <Autocomplete
          name="calendarId"
          value={values.calendarId}
          placeholder="Search your calendars, or paste a colleague's full email..."
          loadOptions={query => {
            const request = ++searchRequest;
            return ui.listCalendars(query).then(options => {
              if (request !== searchRequest) return options;
              const updated = recordCalendarOptions(options);
              const selectedId = currentSelection.calendarId;
              if (selectedId && updated.has(selectedId)) {
                const nextRestriction = knownWritability.get(selectedId) ? null : "readOnly";
                checkRequest++;
                checkedCalendar = null;
                if (nextRestriction !== currentSelection.writeRestriction) {
                  setValues({ writeRestriction: nextRestriction });
                }
              }
              return options;
            });
          }}
          onChange={nextCalendarId => {
            checkRequest++;
            checkedCalendar = null;
            const known = nextCalendarId ? knownWritability.get(nextCalendarId) : undefined;
            const nextRestriction = !nextCalendarId || known === true ? null
              : known === false ? "readOnly" : "unknown";
            const nextSelectedId = nextCalendarId && nextCalendarId !== "primary" ? nextCalendarId : null;
            currentSelection = {
              calendarId: nextSelectedId,
              writeRestriction: nextSelectedId ? nextRestriction : null,
            };
            setValues({ calendarId: nextCalendarId, writeRestriction: nextRestriction });
          }}
        />
      </Field>

      <Field
        label="Access"
        description="Collaborators who can build in this workspace act with this connection's access, whatever their own."
      >
        <RadioCards
          value={access}
          options={[
            {
              value: "read",
              title: "Read only",
              description: "Read events. This connection can't create or change any.",
            },
            {
              value: "write",
              title: "Read and change events",
              description: writeDescription,
              disabled: writeDisabled,
            },
          ]}
          onChange={nextAccess => {
            if (nextAccess !== "read" && nextAccess !== "write") return;
            if (writeRestriction === "readOnly") return;
            if (writeRestriction === "unknown" && nextAccess === "write") return;
            setValues({ access: nextAccess });
          }}
        />
      </Field>

      <Field
        label="Availability lookup"
        description="Free/busy checks show only busy/free blocks, never event details."
      >
        <RadioCards
          value={availabilityMode}
          options={[
            {
              value: "thisCalendar",
              title: "This calendar only",
              description: "Check availability for this calendar only.",
            },
            {
              value: "allVisible",
              title: "All calendars visible to me",
              description: "Check anyone visible to your account. Collaborators must also be able to see their availability.",
            },
          ]}
          onChange={nextMode => {
            if (nextMode !== "thisCalendar" && nextMode !== "allVisible") return;
            setValues({ availabilityMode: nextMode });
          }}
        />
      </Field>
    </Section>;
  },
} satisfies ConfiguratorUISpec<CalendarConfiguratorRpc, CalendarConfiguratorValues>;
