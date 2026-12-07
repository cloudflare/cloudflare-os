import { Autocomplete, Field, h, RadioCards, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CalendarConfiguratorRpc, CalendarConfiguratorValues } from "./calendar-configurator-types";

/**
 * The pending primary-calendar lookup for an empty field, if any. Its answer lands only while this
 * token is current, so a pick or a mode change made first wins. Module state, as the runtime keeps
 * none for a module.
 */
let primaryFill: object | undefined;

/** The suggested calendar if the account can write it, with `primary` resolved to a stable ID. */
async function writableCalendarId(suggested: string, ui: CalendarConfiguratorRpc) {
  if (suggested === "primary") return ui.getPrimaryCalendarId();
  return suggested && await ui.canWriteCalendar(suggested) ? suggested : undefined;
}

export default {
  initial: { availabilityMode: "thisCalendar" },

  isReady({ values }) {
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
    return { availabilityMode, ...(requested ? { unavailableCalendarId: requested } : {}) };
  },

  resourceUrl({ values }) {
    const calendarId = encodeURIComponent(values.calendarId ?? "");
    const availabilityMode = values.availabilityMode === "allVisible" ? "allVisible" : "thisCalendar";
    return `https://calendar.google.com/calendar/${calendarId}/?availability=${availabilityMode}`;
  },

  render({ values, setValues, clearFields, ui }) {
    const availabilityMode = values.availabilityMode === "allVisible" ? "allVisible" : "thisCalendar";
    return <Section>
      <Field
        label="Calendar"
        description={values.unavailableCalendarId && !values.calendarId
          ? "The requested calendar couldn't be selected. Choose the one calendar this connection can read and manage."
          : "Choose the one calendar this connection can read and manage. Connect again for each other calendar."}
      >
        <Autocomplete
          name="calendarId"
          value={values.calendarId}
          placeholder="Search calendars..."
          loadOptions={query => ui.listCalendars(query)}
          onChange={calendarId => {
            primaryFill = undefined;
            setValues({ calendarId });
          }}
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
            primaryFill = undefined;
            setValues({ availabilityMode: nextMode });
            if (nextMode !== "allVisible" || values.calendarId) return;
            // Widening free/busy with no calendar chosen shows the primary one in the field. A failed
            // lookup leaves it empty for the user to choose.
            const token = primaryFill = {};
            ui.getPrimaryCalendarId().then(calendarId => {
              if (primaryFill !== token) return;
              primaryFill = undefined;
              // Drops any typed search, so the picker titles the filled value.
              clearFields("calendarId");
              setValues({ calendarId });
            }, () => {});
          }}
        />
      </Field>
    </Section>;
  },
} satisfies ConfiguratorUISpec<CalendarConfiguratorRpc, CalendarConfiguratorValues>;
