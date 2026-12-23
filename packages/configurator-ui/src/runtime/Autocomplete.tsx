import { Combobox } from "@cloudflare/kumo/components/combobox";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AutocompleteProps, ConfiguratorUIOption } from "../index.ts";
import { OptionsPopup, sameOption, usePopupClose, usePopupHeight } from "./comboboxPopup.tsx";
import { failureMessage, sanitizeOptions, SEARCH_DEBOUNCE_MS, type OptionsState } from "./options.ts";
import { reportFrontendIssue } from "./reporting.ts";
import { useConfiguratorState, useConfiguratorStore } from "./storeContext.ts";

/**
 * Searches the gatekeeper as the user types and selects one result. The input shows the typed query
 * (kept in the store by field name, so `clearFields` can drop it) rather than the value; a
 * pre-filled value, or one the module sets while the field is blank, has no title yet and shows the
 * value itself.
 */
export const Autocomplete = ({
  name, value, placeholder, loadOptions, onChange, onClear, disabled = false,
}: AutocompleteProps) => {
  const store = useConfiguratorStore();
  const queryName = name || placeholder;
  const storedQuery = useConfiguratorState(state => state.queries[queryName] ?? "");
  const [open, setOpen] = useState(false);
  // A disabled field with no value forgets what was typed into it, so enabling it again (once the
  // field it depends on is chosen) starts blank, as configurators written for the old runtime expect.
  const forgetQuery = disabled && !value && storedQuery !== "";
  useEffect(() => {
    if (forgetQuery) store.setQuery(queryName, "");
  }, [forgetQuery, store, queryName]);
  const query = forgetQuery ? "" : storedQuery;

  const [suggestions, setSuggestions] = useState<OptionsState>({ status: "loading" });
  // A value the module set, rather than the user picked, has put no text in the field, including one
  // set while the field was not rendered: a field that mounts blank has shown nothing yet. Shown before
  // paint, so the field never takes input while its text is still due, which would then overwrite it.
  const shownValue = useRef(query === "" ? null : value);
  useLayoutEffect(() => {
    if (value === shownValue.current) return;
    shownValue.current = value;
    if (value && query === "") {
      const option = suggestions.status === "ready" ? suggestions.options.find(o => o.value === value) : undefined;
      store.setQuery(queryName, option?.title ?? value);
    }
  }, [value, query, suggestions, store, queryName]);
  const anchorRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef(0);
  const timerRef = useRef<number | undefined>(undefined);
  const loadOptionsRef = useRef(loadOptions);
  loadOptionsRef.current = loadOptions;
  const load = async (text: string) => {
    clearTimeout(timerRef.current);
    const request = ++requestRef.current;
    setSuggestions({ status: "loading" });
    try {
      const options = sanitizeOptions(await loadOptionsRef.current(text), "truncate");
      if (request === requestRef.current) setSuggestions({ status: "ready", options });
    } catch (error) {
      if (request !== requestRef.current) return;
      reportFrontendIssue("configurator.autocomplete-load", error);
      setSuggestions({ status: "failed", message: failureMessage(error, "Could not load options.") });
    }
  };
  const loadSoon = (text: string) => {
    clearTimeout(timerRef.current);
    // What is listed answers an earlier query. Withdraw it now rather than when the debounce fires,
    // so a quick Enter cannot pick it and a late reply to that query is discarded.
    requestRef.current++;
    setSuggestions({ status: "loading" });
    timerRef.current = window.setTimeout(() => void load(text), SEARCH_DEBOUNCE_MS);
  };

  useEffect(() => () => {
    clearTimeout(timerRef.current);
    requestRef.current++;
  }, []);

  usePopupClose(() => setOpen(false), anchorRef);
  const popupSide = usePopupHeight(open, anchorRef);

  const options = suggestions.status === "ready" ? suggestions.options : [];
  const selected = value ? options.find(option => option.value === value)
    ?? { value, title: query || value } : null;

  return (
    <div ref={anchorRef}>
      <Combobox<ConfiguratorUIOption>
        items={options}
        value={selected}
        filter={null}
        disabled={disabled}
        open={open}
        inputValue={query}
        itemToStringLabel={option => option.title}
        isItemEqualToValue={sameOption}
        onOpenChange={next => {
          setOpen(next);
          // From the store, not this render: typing that opens the popup has already stored its text.
          if (next) void load(store.getState().queries[queryName] ?? "");
        }}
        onInputValueChange={(text, details) => {
          store.setQuery(queryName, text);
          // Base UI's clear button leaves the popup open, listing what answered the cleared text.
          if (details.reason === "clear-press" && open) void load("");
          if (details.reason !== "input-change") return;
          // Typing over a choice abandons it.
          if (value) onChange(null);
          loadSoon(text);
        }}
        onValueChange={(next, details) => {
          if (next) {
            store.setQuery(queryName, next.title);
            onChange(next.value);
            return;
          }
          store.setQuery(queryName, "");
          if (details.reason === "clear-press" && onClear) onClear();
          // Emptying the text already abandoned the choice, in onInputValueChange.
          else if (value && details.reason !== "input-clear") onChange(null);
        }}
      >
        <Combobox.TriggerInput placeholder={placeholder} autoComplete="off" />
        <OptionsPopup suggestions={suggestions} side={popupSide} />
      </Combobox>
    </div>
  );
};
