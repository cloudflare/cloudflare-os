import { Combobox } from "@cloudflare/kumo/components/combobox";
import { useLayoutEffect, useRef, type PointerEvent, type RefObject } from "react";
import type { ConfiguratorUIOption } from "../index.ts";
import type { OptionsState } from "./options.ts";
import { useConfiguratorState, useConfiguratorStore } from "./storeContext.ts";

// What Autocomplete and MultiAutocomplete share: a popup of searched options under their field.

const POPUP_MAX_HEIGHT = 240;
const POPUP_MIN_HEIGHT = 96;
const POPUP_MARGIN = 12;
/** Set on the document because the popup portals out of the field, beyond any local variable. */
const POPUP_HEIGHT_VARIABLE = "--configurator-popup-max-height";

export const sameOption = (a: ConfiguratorUIOption, b: ConfiguratorUIOption) => a.value === b.value;

/** All of an option's text, one part to a line. */
export const optionText = (option: ConfiguratorUIOption) =>
  [option.title, option.subtitle, option.meta].filter(Boolean).join("\n");

/** Text as HTML shows it, with its edges trimmed and runs of whitespace collapsed; nothing as "". */
export const visibleText = (text = "") => text.trim().replace(/\s+/g, " ");

/** On hover, a row cut short by the popup's width offers its whole text as a tooltip. */
const showWholeIfClipped = (option: ConfiguratorUIOption) => (event: PointerEvent<HTMLElement>) => {
  const row = event.currentTarget;
  const clipped = Array.from(row.children).some(part => part.scrollWidth > part.clientWidth);
  row.title = clipped ? optionText(option) : "";
};

/** The host resized its window, so the popup's position is stale, or focus left for the host. */
export const usePopupClose = (onClose: () => void, anchorRef: RefObject<HTMLElement | null>) => {
  const store = useConfiguratorStore();
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useLayoutEffect(() => store.onPopupClose(() => {
    onCloseRef.current();
    if (anchorRef.current?.contains(document.activeElement)) {
      (document.activeElement as HTMLElement).blur();
    }
  }), [store, anchorRef]);
};

/**
 * The frame is only as tall as the form, so the popup is fitted to the host's viewport instead:
 * below the input in `fieldRef`, which it opens under, down to the bottom of what the host can show,
 * again whenever the form changes around the input, which may move it.
 */
export const usePopupHeight = (open: boolean, fieldRef: RefObject<HTMLElement | null>) => {
  // Only while open: the host reports the viewport on every frame its modal scrolls.
  const viewport = useConfiguratorState(state => open ? state.viewport : null);
  useLayoutEffect(() => {
    const input = fieldRef.current?.querySelector("input");
    if (!viewport || !input) return;
    const update = () => {
      const available = viewport.viewportHeight
        ? viewport.viewportHeight - (viewport.iframeTop + input.getBoundingClientRect().bottom) - POPUP_MARGIN
        : POPUP_MAX_HEIGHT;
      const height = Math.max(POPUP_MIN_HEIGHT, Math.min(POPUP_MAX_HEIGHT, available));
      document.documentElement.style.setProperty(POPUP_HEIGHT_VARIABLE, `${height}px`);
    };
    update();
    // The form, not the popup portalled out of it, whose own repositioning would only echo here.
    const form = document.getElementById("layout-root")!;
    const resizes = new ResizeObserver(update);
    resizes.observe(input);
    resizes.observe(form);
    // What moves the input without resizing either, such as a notice moved from below it to above,
    // or text swapped in place between notices above and below it.
    const mutations = new MutationObserver(update);
    mutations.observe(form, { subtree: true, childList: true, attributes: true, characterData: true });
    return () => {
      resizes.disconnect();
      mutations.disconnect();
    };
  }, [viewport, fieldRef]);
};

/** The popup's options, or why there are none, under the input, as wide as it. */
export const OptionsPopup = ({ suggestions }: { suggestions: OptionsState }) => {
  const status = suggestions.status === "loading" ? "Loading..."
    : suggestions.status === "failed" ? suggestions.message
    : suggestions.options.length === 0 ? "No matches." : null;
  // Beside no meta, a subtitle may be all that tells rows with the same title apart.
  const titles = new Map<string, number>();
  for (const option of suggestions.status === "ready" ? suggestions.options : []) {
    const title = visibleText(option.title);
    titles.set(title, (titles.get(title) ?? 0) + 1);
  }
  const tellsApart = (option: ConfiguratorUIOption) => !option.meta && titles.get(visibleText(option.title))! > 1;
  return (
    <Combobox.Content
      collisionAvoidance={{ side: "none" }}
      className="w-(--anchor-width) max-h-(--configurator-popup-max-height)"
    >
      {status ? (
        <div role="status" className="px-3.5 py-1.5 text-sm text-kumo-subtle">{status}</div>
      ) : null}
      <Combobox.List>
        {(option: ConfiguratorUIOption) => (
          // Kumo's `1fr` column grows to its longest row; `minmax(0,1fr)` lets rows truncate.
          <Combobox.Item key={option.value} value={option} className="grid-cols-[minmax(0,1fr)_16px]">
            {/* Title, subtitle and meta each grow from nothing to at most their text. Title and meta
                share the row evenly, so either one short leaves the other the rest; the subtitle, a
                description at most, takes only what they leave, unless, beside no meta, it is what
                tells namesakes apart, and then it shares alike. */}
            <span className="flex min-w-0 items-baseline gap-2" onPointerEnter={showWholeIfClipped(option)}>
              <span className="min-w-0 max-w-max basis-0 grow-100 truncate">{option.title}</span>
              {option.subtitle ? (
                <span className={`min-w-0 max-w-max ${tellsApart(option) ? "basis-0 grow-100" : "flex-1"} truncate text-sm text-kumo-subtle`}>
                  {option.subtitle}
                </span>
              ) : null}
              {option.meta ? (
                <span className="ml-auto min-w-0 max-w-max basis-0 grow-100 truncate text-sm text-kumo-subtle">{option.meta}</span>
              ) : null}
            </span>
          </Combobox.Item>
        )}
      </Combobox.List>
    </Combobox.Content>
  );
};
