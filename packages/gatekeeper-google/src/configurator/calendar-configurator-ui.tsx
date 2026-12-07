import { Autocomplete, Field, h, RadioCards, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CalendarConfiguratorRpc, CalendarConfiguratorValues } from "./calendar-configurator-types";

/** The suggested calendar if the account can write it, with `primary` resolved to a stable ID. */
async function writableCalendarId(suggested: string, ui: CalendarConfiguratorRpc) {
  if (suggested === "primary") return ui.getPrimaryCalendarId();
  return suggested && await ui.canWriteCalendar(suggested) ? suggested : undefined;
}

export default {
  initial: { availabilityMode: "thisCalendar" },

  // In all-visible mode a blank calendar means the primary one, resolved when the user saves,
  // unless a requested calendar was dropped: the user then chooses, rather than get primary instead.
  isReady({ values }) {
    if (values.availabilityMode === "allVisible" && !values.requestedCalendarUnavailable) return true;
    return typeof values.calendarId === "string" &&
      values.calendarId.length > 0 && values.calendarId !== "primary";
  },

  async initialValuesFromResourceUrl({ resourceUrl, ui }) {
    const parsed = new URL(resourceUrl);
    const availabilityMode = parsed.searchParams.get("availability") === "allVisible"
      ? "allVisible" : "thisCalendar";
    // A failed lookup leaves the calendar for the user to choose, without dropping the mode.
    const requested = decodeURIComponent(parsed.pathname.split("/")[2] ?? "");
    const calendarId = await writableCalendarId(requested, ui).catch(() => undefined);
    if (calendarId) return { calendarId, availabilityMode };
    return { availabilityMode, ...(requested ? { requestedCalendarUnavailable: true } : {}) };
  },

  async resourceUrl({ values, ui }) {
    const availabilityMode = values.availabilityMode === "allVisible" ? "allVisible" : "thisCalendar";
    const chosen = values.calendarId ?? "";
    const calendarId = availabilityMode === "allVisible" && (!chosen || chosen === "primary")
      ? await ui.getPrimaryCalendarId() : chosen;
    return `https://calendar.google.com/calendar/${encodeURIComponent(calendarId)}/?availability=${availabilityMode}`;
  },

  render({ values, setValues, ui }) {
    const availabilityMode = values.availabilityMode === "allVisible" ? "allVisible" : "thisCalendar";
    const blankMeansPrimary = availabilityMode === "allVisible" && !values.requestedCalendarUnavailable;
    return <Section>
      <Field
        label="Calendar"
        optional={blankMeansPrimary}
        description={values.requestedCalendarUnavailable && !values.calendarId
          ? "The requested calendar couldn't be selected. Choose the one calendar this connection can read and manage."
          : blankMeansPrimary
            ? "The one calendar this connection can read and manage. Leave blank to use your primary calendar."
            : "Choose the one calendar this connection can read and manage. Connect again for each other calendar."}
      >
        <Autocomplete
          name="calendarId"
          value={values.calendarId}
          placeholder="Search calendars..."
          loadOptions={query => ui.listCalendars(query)}
          onChange={calendarId => setValues({ calendarId })}
        />
      </Field>

      <Field
        label="Free/busy checks"
        description="Whose busy and free times this connection can check. Free/busy shows only busy and free blocks, never event details."
      >
        <RadioCards
          value={availabilityMode}
          options={[
            {
              value: "thisCalendar",
              title: "Only the calendar above",
              description: "Check free/busy for the chosen calendar only.",
            },
            {
              value: "allVisible",
              title: "Anyone visible to me",
              description: "Also check other people and calendars that share their free/busy with your account. Collaborators see these results only if they can see the same free/busy. Events are still read and managed on the chosen calendar only.",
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
