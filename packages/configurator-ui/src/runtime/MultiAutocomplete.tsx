import { Combobox } from "@cloudflare/kumo/components/combobox";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ConfiguratorUIOption, MultiAutocompleteProps } from "../index.ts";
import { OptionsPopup, optionText, sameOption, usePopupClose, usePopupHeight, visibleText } from "./comboboxPopup.tsx";
import {
  displayText, failureMessage, listableOptions, MAX_OPTIONS, sanitizeOptions, SEARCH_DEBOUNCE_MS, splitList,
  type OptionsState,
} from "./options.ts";
import { reportFrontendIssue } from "./reporting.ts";
import { useConfiguratorState } from "./storeContext.ts";

/**
 * Searches out at once: two, so one that stalls holds up no other, and no more, as the host runs
 * few calls at a time and answers no longer wanted would hold up the one that is.
 */
const MAX_SEARCHES = 2;

type Detail = (option: ConfiguratorUIOption) => string | undefined;

/** What tells apart options with the same title, in the order tried. Each is in their tooltips already. */
const SHOWN_DETAILS: Detail[] = [
  option => option.subtitle,
  option => option.meta,
  option => [option.subtitle, option.meta].filter(Boolean).join(", ") || undefined,
];

/** Options by what `keyOf` says shows of them, each group in the order given. */
const groupBy = (options: readonly ConfiguratorUIOption[], keyOf: (option: ConfiguratorUIOption) => string) => {
  const groups = new Map<string, ConfiguratorUIOption[]>();
  for (const option of options) {
    const key = keyOf(option);
    const group = groups.get(key);
    if (group) group.push(option);
    else groups.set(key, [option]);
  }
  return groups;
};

/** Whether `detailOf` gives every one of `namesakes` a detail that shows, and no two the same. */
const tells = (namesakes: readonly ConfiguratorUIOption[], detailOf: Detail) => {
  const details = namesakes.map(option => visibleText(detailOf(option)));
  return details.every(Boolean) && new Set(details).size === details.length;
};

/** What tells namesakes apart when nothing they show does, by option: ids, or else positions too. */
const idDetails = (namesakes: readonly ConfiguratorUIOption[]) => {
  const byId = tells(namesakes, option => displayText(option.value));
  return namesakes.map((option, index): [ConfiguratorUIOption, string] => {
    const id = displayText(option.value);
    return [option, byId ? id! : `${id ?? "item"} #${index + 1}`];
  });
};

/**
 * Each chip's tooltip and what it shows beside its title, by value. Chosen options with the same
 * title, as shown, are told apart, on screen and to a screen reader, by the first detail every one
 * of them has and no two show the same: one shown in the list, or else the id, or else the
 * position, which the tooltip then adds.
 */
const chipTexts = (selected: readonly ConfiguratorUIOption[]) => {
  const texts = new Map<string, { detail?: string; tooltip: string }>();
  for (const namesakes of groupBy(selected, option => visibleText(option.title)).values()) {
    const shownDetail = namesakes.length > 1 ? SHOWN_DETAILS.find(detailOf => tells(namesakes, detailOf)) : undefined;
    if (namesakes.length === 1 || shownDetail) {
      for (const option of namesakes) texts.set(option.value, { detail: shownDetail?.(option), tooltip: optionText(option) });
      continue;
    }
    // Always added, even where the text has it: an id such as "2025" may be part of the title.
    for (const [option, detail] of idDetails(namesakes)) {
      texts.set(option.value, { detail, tooltip: `${optionText(option)}\n${detail}` });
    }
  }
  return texts;
};

/** A row's text as a screen reader names it. */
const rowText = (option: ConfiguratorUIOption) =>
  [option.title, option.subtitle, option.meta].map(visibleText).filter(Boolean).join(" ");

/**
 * A search's options as the popup lists them: rows that would read the same gain, ahead of their
 * meta, so a long one cut short keeps it, what would tell their chips apart, and a number too
 * should that make them read as another row does; so that, by sight and by name, a namesake is told
 * apart before it is picked. The same options when no two rows would.
 */
const popupOptions = (options: ConfiguratorUIOption[]) => {
  const rows = groupBy(options, rowText);
  if (rows.size === options.length) return options;
  const read = new Set(rows.keys());
  const decorated = new Map<string, ConfiguratorUIOption>();
  for (const namesakes of rows.values()) {
    if (namesakes.length < 2) continue;
    for (const [index, [option, detail]] of idDetails(namesakes).entries()) {
      const showing = (shown: string) => ({ ...option, meta: option.meta ? `${shown}, ${option.meta}` : shown });
      let row = showing(detail);
      for (let n = index + 1; read.has(rowText(row)); n++) row = showing(`${detail} #${n}`);
      read.add(rowText(row));
      decorated.set(option.value, row);
    }
  }
  return options.map(option => decorated.get(option.value) ?? option);
};

/**
 * A value as this picker shows it in place of a title: made safe, clipped, then trimmed, as titles
 * are; or, with nothing left to show, a placeholder.
 */
const valueTitle = (value: string) => displayText(value)?.trim() || "Selected item";

/**
 * How well an option names its value: 2, a title of its own; 1, details beside the value; 0, nothing
 * but the value, as a source that could not name it lists it; -1, no option at all. Compared with
 * the value as shown, since a value too long to show whole is clipped in its title too.
 */
const naming = (option: ConfiguratorUIOption | undefined) =>
  !option ? -1 : option.title !== valueTitle(option.value) ? 2 : option.subtitle || option.meta ? 1 : 0;

/**
 * What a search or lookup lists, as this picker shows it: its text trimmed, so "Alex Lee " is a
 * namesake of "Alex Lee" and a blank detail none, and an option whose title shows as nothing
 * dropped, as one with an empty title already is; and before a repeated value is, so a blank row
 * never takes the place of a named one.
 */
const pickerOptions = (options: unknown) => listableOptions(sanitizeOptions(options, "truncate").flatMap(option => {
  const title = option.title.trim();
  const [subtitle, meta] = [option.subtitle?.trim() || undefined, option.meta?.trim() || undefined];
  return title ? [{ ...option, title, subtitle, meta }] : [];
}));

const NamedMultiAutocomplete = ({
  name, value, placeholder, loadOptions, resolveOptions, onChange, disabled = false,
}: MultiAutocompleteProps) => {
  // The field's own rather than the store's query, which a pre-fill seeds with the value: here, the
  // whole comma-separated list.
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [suggestions, setSuggestions] = useState<OptionsState>({ status: "loading" });
  // Every option seen, by value, so a chip keeps its title once its option is no longer listed. The
  // ref is current at once, for the lookup's next batch.
  const [known, setKnown] = useState<ReadonlyMap<string, ConfiguratorUIOption>>(() => new Map());
  const knownRef = useRef(known);
  const remember = (options: readonly ConfiguratorUIOption[], lookedUp: boolean) => {
    let next: Map<string, ConfiguratorUIOption> | undefined;
    for (const option of options) {
      const existing = (next ?? knownRef.current).get(option.value);
      // An option that names its value better wins, as does, with the same title, one with details
      // over one without; else, naming it as well, what a search listed, being newer than what was
      // looked up, if any part of it differs. A lookup's title never replaces a search's other one.
      const gain = naming(option) - naming(existing) || (existing?.title === option.title
        ? Number(Boolean(option.subtitle || option.meta)) - Number(Boolean(existing.subtitle || existing.meta))
        : 0);
      const differs = existing?.title !== option.title || existing.subtitle !== option.subtitle
        || existing.meta !== option.meta;
      if (gain > 0 || (gain === 0 && !lookedUp && differs)) {
        (next ??= new Map(knownRef.current)).set(option.value, option);
      }
    }
    if (!next) return;
    knownRef.current = next;
    setKnown(next);
  };
  const clears = useConfiguratorState(state => state.clears.get(name) ?? 0);
  const clearsRef = useRef(clears);
  const fieldRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  // Values already looked up, found or not, so each is asked for once; and whether a lookup is out.
  const requestedRef = useRef(new Set<string>());
  const resolvingRef = useRef(false);
  const loadOptionsRef = useRef(loadOptions);
  loadOptionsRef.current = loadOptions;
  const resolveOptionsRef = useRef(resolveOptions);
  resolveOptionsRef.current = resolveOptions;
  // Searches out, and the query to send once one is answered.
  const searchesRef = useRef(0);
  const queuedRef = useRef<string | undefined>(undefined);

  // Withdraws a search not yet sent, due or queued, and the answer to one in flight.
  const cancelSearch = () => {
    clearTimeout(timerRef.current);
    queuedRef.current = undefined;
    requestRef.current++;
  };
  const load = async (text: string) => {
    cancelSearch();
    setSuggestions({ status: "loading" });
    if (searchesRef.current >= MAX_SEARCHES) {
      queuedRef.current = text;
      return;
    }
    searchesRef.current++;
    const request = requestRef.current;
    try {
      const options = pickerOptions(await loadOptionsRef.current(text));
      if (request !== requestRef.current) return;
      setSuggestions({ status: "ready", options: popupOptions(options) });
      remember(options, false);
    } catch (error) {
      if (request !== requestRef.current) return;
      reportFrontendIssue("configurator.multi-autocomplete-load", error);
      setSuggestions({ status: "failed", message: failureMessage(error, "Could not load options.") });
    } finally {
      searchesRef.current--;
      if (queuedRef.current !== undefined) void load(queuedRef.current);
    }
  };
  const loadSoon = (text: string) => {
    // What is listed answers an earlier query. Withdraw it now rather than when the debounce fires,
    // so a quick Enter cannot pick it and a late reply to that query is discarded.
    cancelSearch();
    setSuggestions({ status: "loading" });
    timerRef.current = window.setTimeout(() => void load(text), SEARCH_DEBOUNCE_MS);
  };
  // Base UI opens the popup as an IME starts composing, but reports the text only once the
  // composition ends, committed or cancelled, which then searches: until then, what is listed
  // answers the query before.
  const startComposing = () => {
    cancelSearch();
    setSuggestions({ status: "loading" });
  };
  const close = () => {
    cancelSearch();
    setOpen(false);
  };
  const startOver = () => {
    close();
    setQuery("");
    setSuggestions({ status: "loading" });
  };

  // In layout cleanup: Preact defers passive cleanup past paint, while the debounce may fire.
  useLayoutEffect(() => () => {
    cancelSearch();
    mountedRef.current = false;
  }, []);

  // Enabled again, as when the field it depends on is chosen anew, it starts blank. In layout
  // effects, like the name's: a search due before passive effects run would still go out.
  useLayoutEffect(() => {
    if (disabled) startOver();
  }, [disabled]);

  // The module cleared the field (`clearFields`): its search goes, and its selection is the value's.
  useLayoutEffect(() => {
    if (clears === clearsRef.current) return;
    clearsRef.current = clears;
    startOver();
  }, [clears]);

  usePopupClose(close, fieldRef);
  usePopupHeight(open, fieldRef);

  const selectedValues = [...new Set(splitList(value))];
  const selectedValuesRef = useRef(selectedValues);
  selectedValuesRef.current = selectedValues;
  const canResolve = resolveOptions !== undefined;
  // A value chosen before it was listed with a title of its own, such as a pre-filled one, is looked
  // up for one: one lookup at a time, as the host limits concurrent calls, each pass taking what is
  // unresolved then, in batches no larger than an answer may be, since what one cut off is never
  // asked again.
  useEffect(() => {
    if (!canResolve || resolvingRef.current) return;
    resolvingRef.current = true;
    void (async () => {
      try {
        while (mountedRef.current) {
          // Withdrawn meanwhile: what is left waits, unasked, for it to come back.
          const resolver = resolveOptionsRef.current;
          if (!resolver) break;
          const batch = selectedValuesRef.current
            .filter(selected => naming(knownRef.current.get(selected)) < 2 && !requestedRef.current.has(selected))
            .slice(0, MAX_OPTIONS);
          if (batch.length === 0) break;
          for (const selected of batch) requestedRef.current.add(selected);
          try {
            const options = pickerOptions(await resolver(batch));
            if (mountedRef.current) remember(options, true);
          } catch (error) {
            if (mountedRef.current) reportFrontendIssue("configurator.multi-autocomplete-resolve", error);
          }
        }
      } finally {
        resolvingRef.current = false;
      }
    })();
  }, [canResolve, selectedValues.join(",")]);

  // An unresolved value is an opaque id: kept exact for the selection, made safe to show.
  const selected = selectedValues.map(selectedValue => known.get(selectedValue)
    ?? { value: selectedValue, title: valueTitle(selectedValue) });
  const texts = chipTexts(selected);

  return (
    // No wider than the form, however long a chip: as a grid item, it would grow to its content.
    <div ref={fieldRef} className="min-w-0" onCompositionStart={startComposing}>
      <Combobox<ConfiguratorUIOption, true>
        multiple
        items={suggestions.status === "ready" ? suggestions.options : []}
        value={selected}
        filter={null}
        disabled={disabled}
        open={open}
        inputValue={query}
        itemToStringLabel={option => option.title}
        isItemEqualToValue={sameOption}
        onOpenChange={(next, details) => {
          if (!next) {
            close();
            return;
          }
          setOpen(true);
          // Typing that opens the popup has already asked for its own text.
          if (details.reason !== "input-change") void load(query);
        }}
        onInputValueChange={(text, details) => {
          // Base UI also empties the text, once a pick from a search closes the popup.
          setQuery(text);
          if (details.reason === "input-change") loadSoon(text);
        }}
        onValueChange={(next, details) => {
          // Base UI clears every chip on Escape in a closed field; Escape only ever dismisses here.
          if (details.reason === "escape-key") {
            details.cancel();
            return;
          }
          const values = [...new Set(next.map(option => option.value))];
          onChange(values.length > 0 ? values.join(",") : null);
        }}
      >
        {/* Its chips, below the input, scroll once there are more than fit, so the frame stays short
            and the input above them stays in view; padded, in place, so the scroller does not clip
            their rings. The input's text is 16px on a touch screen, or iOS zooms in on focus: by
            pointer, as a frame's own width says nothing of the screen's. Given the selection, so its
            chips are always the ones `texts` describes rather than Base UI's copy of it, a render
            behind. */}
        <Combobox.TriggerMultipleWithInput<ConfiguratorUIOption>
          className="max-h-48 [&>div]:-m-0.5 [&>div]:min-h-0 [&>div]:overflow-y-auto [&>div]:p-0.5 [&>input]:shrink-0 pointer-coarse:[&>input]:text-[16px]"
          inputSide="top"
          value={selected}
          placeholder={placeholder}
          renderItem={option => {
            const { detail, tooltip } = texts.get(option.value)!;
            const label = detail ? `${option.title} (${detail})` : option.title;
            return (
              // No wider than its row, so a long label truncates before its remove button leaves the
              // frame. A style, as Kumo's Chip replaces any className.
              <Combobox.Chip key={option.value} title={tooltip} removeLabel={`Remove ${label}`} style={{ maxWidth: "100%" }}>
                {/* Title and detail each grow from nothing to at most their text, as a popup row's
                    parts do: whichever is short leaves the other the rest, and two long ones share
                    alike, so what tells namesakes apart stays in view, on touch too. */}
                <span className="flex min-w-0 max-w-60">
                  <span className="min-w-0 max-w-max flex-1 truncate">{option.title}</span>
                  {detail ? (
                    <span className="min-w-0 max-w-max flex-1 overflow-hidden text-ellipsis whitespace-pre">{` (${detail})`}</span>
                  ) : null}
                </span>
              </Combobox.Chip>
            );
          }}
        />
        {/* Under the input, over the chips: as near however many there are, and still as picks add
            rows, which its options mark already. */}
        <OptionsPopup suggestions={suggestions} />
      </Combobox>
    </div>
  );
};

/** Mounted afresh for each name, so nothing one field typed, listed or looked up shows under another's. */
export const MultiAutocomplete = (props: MultiAutocompleteProps) =>
  <NamedMultiAutocomplete key={props.name} {...props} />;
