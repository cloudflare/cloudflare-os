import { Autocomplete, Field, h, RadioCards, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CalendarConfiguratorRpc, CalendarConfiguratorValues } from "./calendar-configurator-types";

/** The suggested calendar if the account's role allows `access`, with `primary` resolved to a stable ID. */
async function usableCalendarId(suggested: string, access: "read" | "write", ui: CalendarConfiguratorRpc) {
  if (suggested === "primary") return ui.getPrimaryCalendarId();
  if (!suggested) return undefined;
  return await (access === "write" ? ui.canWriteCalendar(suggested) : ui.canReadCalendar(suggested))
    ? suggested : undefined;
}

export default {
  // No access is chosen for a blank form: a template that changes events would fail on a connection
  // made read-only unasked, and one that changes events unasked is what Read only exists to avoid.
  initial: { availabilityMode: "thisCalendar" },

  isReady({ values }) {
    return typeof values.calendarId === "string" &&
      values.calendarId.length > 0 && values.calendarId !== "primary" &&
      (values.access === "read" || values.access === "write");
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
    const calendarId = await usableCalendarId(
      decodeURIComponent(parsed.pathname.split("/")[2] ?? ""), access ?? "write", ui,
    ).catch(() => undefined);
    return { ...(calendarId ? { calendarId } : {}), availabilityMode, ...(access ? { access } : {}) };
  },

  resourceUrl({ values }) {
    const calendarId = encodeURIComponent(values.calendarId ?? "");
    const availabilityMode = values.availabilityMode === "allVisible" ? "allVisible" : "thisCalendar";
    const access = values.access === "write" ? "" : "&access=read";
    return `https://calendar.google.com/calendar/${calendarId}/?availability=${availabilityMode}${access}`;
  },

  render({ values, setValues, ui }) {
    const availabilityMode = values.availabilityMode === "allVisible" ? "allVisible" : "thisCalendar";
    const access = values.access === "read" || values.access === "write" ? values.access : null;
    return <Section>
      <Field
        label="Calendar"
        description="Choose the calendar this connection reads. A colleague's calendar opens from their full email once they share event details with you."
      >
        <Autocomplete
          name="calendarId"
          value={values.calendarId}
          placeholder="Search your calendars, or paste a colleague's full email..."
          loadOptions={query => ui.listCalendars(query)}
          onChange={calendarId => setValues({ calendarId })}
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
              description: "Also create and change events where your account can edit the calendar.",
            },
          ]}
          onChange={nextAccess => {
            if (nextAccess !== "read" && nextAccess !== "write") return;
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
