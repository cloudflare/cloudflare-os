import { Autocomplete, Field, h, RadioCards, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CalendarConfiguratorRpc, CalendarConfiguratorValues } from "./calendar-configurator-types";

/**
 * Whether a blank calendar means the primary one, resolved when the user saves: only for
 * all-visible, and not while a requested or typed-over calendar is still to be replaced.
 */
function blankMeansPrimary(values: CalendarConfiguratorValues) {
  return values.availabilityMode === "allVisible" &&
    !values.unavailableCalendarId && !values.abandonedCalendarId;
}

/** The suggested calendar if the account can write it, with `primary` resolved to a stable ID. */
async function writableCalendarId(suggested: string, ui: CalendarConfiguratorRpc) {
  if (suggested === "primary") return ui.getPrimaryCalendarId();
  return suggested && await ui.canWriteCalendar(suggested) ? suggested : undefined;
}

export default {
  initial: { availabilityMode: "thisCalendar" },

  isReady({ values }) {
    if (blankMeansPrimary(values)) return true;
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

  async resourceUrl({ values, ui }) {
    const availabilityMode = values.availabilityMode === "allVisible" ? "allVisible" : "thisCalendar";
    const chosen = values.calendarId ?? "";
    const calendarId = availabilityMode === "allVisible" && (!chosen || chosen === "primary")
      ? await ui.getPrimaryCalendarId() : chosen;
    return `https://calendar.google.com/calendar/${encodeURIComponent(calendarId)}/?availability=${availabilityMode}`;
  },

  render({ values, setValues, ui }) {
    const availabilityMode = values.availabilityMode === "allVisible" ? "allVisible" : "thisCalendar";
    const optional = blankMeansPrimary(values);
    return <Section>
      <Field
        label="Calendar"
        optional={optional}
        description={values.unavailableCalendarId && !values.calendarId
          ? "The requested calendar couldn't be selected. Choose the one calendar this connection can read and manage."
          : values.abandonedCalendarId && !values.calendarId && availabilityMode === "allVisible"
            ? "Choose a calendar from the list, or clear the field to use your primary calendar."
            : optional
              ? "The one calendar this connection can read and manage. Leave blank to use your primary calendar."
              : "Choose the one calendar this connection can read and manage. Connect again for each other calendar."}
      >
        <Autocomplete
          name="calendarId"
          value={values.calendarId}
          placeholder="Search calendars..."
          loadOptions={query => ui.listCalendars(query)}
          // Typing over a choice reports null; that is a search in progress, not a blank.
          onChange={calendarId => setValues({
            calendarId, abandonedCalendarId: calendarId ? null : values.calendarId ?? values.abandonedCalendarId,
          })}
          // Only the clear button empties the field on purpose, so only it brings back the primary default.
          onClear={() => setValues({ calendarId: null, abandonedCalendarId: null, unavailableCalendarId: null })}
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
