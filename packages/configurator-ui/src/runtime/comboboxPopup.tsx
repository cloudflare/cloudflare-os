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
 * below `anchorRef`, down to the bottom of what the host can show, again whenever the anchor grows
 * (chips wrapping onto another line) or the form above it does, either of which moves the popup.
 */
export const usePopupHeight = (open: boolean, anchorRef: RefObject<HTMLElement | null>) => {
  // Only while open: the host reports the viewport on every frame its modal scrolls.
  const viewport = useConfiguratorState(state => open ? state.viewport : null);
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!viewport || !anchor) return;
    const update = () => {
      const available = viewport.viewportHeight
        ? viewport.viewportHeight - (viewport.iframeTop + anchor.getBoundingClientRect().bottom) - POPUP_MARGIN
        : POPUP_MAX_HEIGHT;
      const height = Math.max(POPUP_MIN_HEIGHT, Math.min(POPUP_MAX_HEIGHT, available));
      document.documentElement.style.setProperty(POPUP_HEIGHT_VARIABLE, `${height}px`);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(anchor);
    observer.observe(document.getElementById("layout-root") ?? document.documentElement);
    return () => observer.disconnect();
  }, [viewport, anchorRef]);
};

/**
 * The popup's options, or why there are none. `anchor` is what it opens under, full width; by
 * default, the input.
 */
export const OptionsPopup = ({ suggestions, anchor }: {
  suggestions: OptionsState;
  anchor?: RefObject<HTMLElement | null>;
}) => {
  const status = suggestions.status === "loading" ? "Loading..."
    : suggestions.status === "failed" ? suggestions.message
    : suggestions.options.length === 0 ? "No matches." : null;
  return (
    <Combobox.Content
      anchor={anchor}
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
            <span className="flex min-w-0 items-baseline gap-2" onPointerEnter={showWholeIfClipped(option)}>
              <span className="truncate">{option.title}</span>
              {option.subtitle ? (
                <span className="min-w-0 flex-1 truncate text-sm text-kumo-subtle">
                  {option.subtitle}
                </span>
              ) : null}
              {option.meta ? (
                <span className="ml-auto shrink-0 text-sm text-kumo-subtle">{option.meta}</span>
              ) : null}
            </span>
          </Combobox.Item>
        )}
      </Combobox.List>
    </Combobox.Content>
  );
};
