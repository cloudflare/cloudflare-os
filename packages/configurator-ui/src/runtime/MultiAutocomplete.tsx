import { Combobox } from "@cloudflare/kumo/components/combobox";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ConfiguratorUIOption, MultiAutocompleteProps } from "../index.ts";
import { OptionsPopup, optionText, sameOption, usePopupClose, usePopupHeight } from "./comboboxPopup.tsx";
import {
  displayText, failureMessage, listableOptions, MAX_OPTIONS, sanitizeOptions, SEARCH_DEBOUNCE_MS, splitList,
  type OptionsState,
} from "./options.ts";
import { reportFrontendIssue } from "./reporting.ts";
import { useConfiguratorState } from "./storeContext.ts";

/** What tells apart options with the same title, in the order tried. Each is in their tooltips already. */
const SHOWN_DETAILS: ((option: ConfiguratorUIOption) => string | undefined)[] = [
  option => option.subtitle,
  option => option.meta,
  option => [option.subtitle, option.meta].filter(Boolean).join(", ") || undefined,
];

/**
 * A chip's text and tooltip. Chosen options with the same title are told apart, on screen and to a
 * screen reader, by the first detail every one of them has and no two share: one shown in the
 * list, or else the id, or else the position, which the tooltip then adds.
 */
const chipText = (option: ConfiguratorUIOption, selected: readonly ConfiguratorUIOption[]) => {
  const shown = optionText(option);
  const namesakes = selected.filter(other => other.title === option.title);
  if (namesakes.length === 1) return { label: option.title, tooltip: shown };
  const tells = (detailOf: (option: ConfiguratorUIOption) => string | undefined) => {
    const details = namesakes.map(detailOf);
    return details.every(Boolean) && new Set(details).size === details.length;
  };
  const shownDetail = SHOWN_DETAILS.find(tells)?.(option);
  if (shownDetail) return { label: `${option.title} (${shownDetail})`, tooltip: shown };
  const id = displayText(option.value);
  const detail = tells(other => displayText(other.value))
    ? id!
    : `${id ?? "item"} #${namesakes.findIndex(other => other.value === option.value) + 1}`;
  // Always added, even where the text has it: an id such as "2025" may be part of the title.
  return { label: `${option.title} (${detail})`, tooltip: `${shown}\n${detail}` };
};

/**
 * How well an option names its value: a title of its own, or else details beside the value, or else
 * nothing but the value, as a source that could not name it lists it.
 */
const naming = (option: ConfiguratorUIOption) => option.title !== option.value ? 2 : option.subtitle || option.meta ? 1 : 0;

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
    const next = new Map(knownRef.current);
    for (const option of options) {
      const existing = next.get(option.value);
      // An option that names its value better wins; else what a search listed, being newer than
      // what was looked up.
      const replaces = !existing || (lookedUp ? naming(option) > naming(existing) : naming(option) >= naming(existing));
      if (replaces) next.set(option.value, option);
    }
    knownRef.current = next;
    setKnown(next);
  };
  const clears = useConfiguratorState(state => state.clears[name] ?? 0);
  const clearsRef = useRef(clears);
  const anchorRef = useRef<HTMLDivElement>(null);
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

  // Withdraws a search not yet sent, and the answer to one in flight.
  const cancelSearch = () => {
    clearTimeout(timerRef.current);
    requestRef.current++;
  };
  const load = async (text: string) => {
    cancelSearch();
    const request = requestRef.current;
    setSuggestions({ status: "loading" });
    try {
      const options = listableOptions(sanitizeOptions(await loadOptionsRef.current(text), "truncate"));
      if (request !== requestRef.current) return;
      setSuggestions({ status: "ready", options });
      remember(options, false);
    } catch (error) {
      if (request !== requestRef.current) return;
      reportFrontendIssue("configurator.multi-autocomplete-load", error);
      setSuggestions({ status: "failed", message: failureMessage(error, "Could not load options.") });
    }
  };
  const loadSoon = (text: string) => {
    // What is listed answers an earlier query. Withdraw it now rather than when the debounce fires,
    // so a quick Enter cannot pick it and a late reply to that query is discarded.
    cancelSearch();
    setSuggestions({ status: "loading" });
    timerRef.current = window.setTimeout(() => void load(text), SEARCH_DEBOUNCE_MS);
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

  usePopupClose(close, anchorRef);
  usePopupHeight(open, anchorRef);

  const selectedValues = [...new Set(splitList(value))];
  const selectedValuesRef = useRef(selectedValues);
  selectedValuesRef.current = selectedValues;
  const canResolve = resolveOptions !== undefined;
  // A value chosen before its option was listed, such as a pre-filled one, is looked up for its title:
  // one lookup at a time, as the host limits concurrent calls, each pass taking what is unresolved
  // then, in batches no larger than an answer may be, since what one cut off is never asked again.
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
            .filter(selected => !knownRef.current.has(selected) && !requestedRef.current.has(selected))
            .slice(0, MAX_OPTIONS);
          if (batch.length === 0) break;
          for (const selected of batch) requestedRef.current.add(selected);
          try {
            const options = listableOptions(sanitizeOptions(await resolver(batch), "truncate"));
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
    ?? { value: selectedValue, title: displayText(selectedValue) ?? "Selected item" });

  return (
    <div ref={anchorRef}>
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
        <Combobox.TriggerMultipleWithInput<ConfiguratorUIOption>
          placeholder={placeholder}
          renderItem={option => {
            const { label, tooltip } = chipText(option, selected);
            return (
              <Combobox.Chip key={option.value} title={tooltip} removeLabel={`Remove ${label}`}>
                <span className="max-w-60 truncate">{label}</span>
              </Combobox.Chip>
            );
          }}
        />
        <OptionsPopup suggestions={suggestions} anchor={anchorRef} />
      </Combobox>
    </div>
  );
};

/** Mounted afresh for each name, so nothing one field typed, listed or looked up shows under another's. */
export const MultiAutocomplete = (props: MultiAutocompleteProps) =>
  <NamedMultiAutocomplete key={props.name} {...props} />;
