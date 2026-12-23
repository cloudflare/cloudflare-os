import { Combobox } from "@cloudflare/kumo/components/combobox";
import { useLayoutEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import type { ConfiguratorUIOption } from "../index.ts";
import type { OptionsState } from "./options.ts";
import { useConfiguratorState, useConfiguratorStore } from "./storeContext.ts";

// What Autocomplete and MultiAutocomplete share: a popup of searched options under their field.

const POPUP_MAX_HEIGHT = 240;
/** With less than this below the input, the popup opens above it instead, if there is more there. */
const POPUP_MIN_HEIGHT = 96;
const POPUP_MARGIN = 12;
/** Between the input and the popup. */
const POPUP_SIDE_OFFSET = 4;
/** Set on the body because the popup portals out of the field, beyond any local variable. */
const POPUP_HEIGHT_VARIABLE = "--configurator-popup-max-height";

export const sameOption = (a: ConfiguratorUIOption, b: ConfiguratorUIOption) => a.value === b.value;

/** All of an option's text, one part to a line. */
export const optionText = (option: ConfiguratorUIOption) =>
  [option.title, option.subtitle, option.meta].filter(Boolean).join("\n");

/** Text as HTML shows it, with its edges trimmed and runs of whitespace collapsed; nothing as "". */
export const visibleText = (text = "") => text.trim().replace(/\s+/g, " ");

/** Options by what `keyOf` says shows of them, each group in the order given. */
export const groupBy = (options: Iterable<ConfiguratorUIOption>, keyOf: (option: ConfiguratorUIOption) => string) => {
  const groups = new Map<string, ConfiguratorUIOption[]>();
  for (const option of options) {
    const key = keyOf(option);
    const group = groups.get(key);
    if (group) group.push(option);
    else groups.set(key, [option]);
  }
  return groups;
};

/**
 * How each row's subtitle and meta grow, beside a title that grows by 100. A meta shares the row
 * evenly with a title of its own, and the subtitle, a description at most, takes only what they
 * leave. A title other rows have too gives way, so a long id shows whole, to the detail that none of
 * them has, the meta before the subtitle, and the other detail takes what is left; or to both, when
 * only together do they tell the row apart.
 */
const detailGrowth = (options: readonly ConfiguratorUIOption[]) => {
  const titleKey = (option: ConfiguratorUIOption) => visibleText(option.title);
  // No visible text has a line break in it, so none runs into the next.
  const partKey = (part: "subtitle" | "meta") => (option: ConfiguratorUIOption) =>
    `${titleKey(option)}\n${visibleText(option[part])}`;
  const byTitle = groupBy(options, titleKey);
  const byPart = { subtitle: groupBy(options, partKey("subtitle")), meta: groupBy(options, partKey("meta")) };
  return (option: ConfiguratorUIOption) => {
    if ((byTitle.get(titleKey(option))?.length ?? 0) < 2) return { subtitle: "grow", meta: "grow-100" };
    const unique = (part: "subtitle" | "meta") =>
      Boolean(visibleText(option[part])) && byPart[part].get(partKey(part)(option))?.length === 1;
    if (option.meta && (!option.subtitle || unique("meta"))) return { subtitle: "grow", meta: "grow-700" };
    if (!option.meta || unique("subtitle")) return { subtitle: "grow-700", meta: "grow" };
    return { subtitle: "grow-700", meta: "grow-700" };
  };
};

/** On hover, a row cut short by the popup's width offers its whole text as a tooltip. */
const showWholeIfClipped = (option: ConfiguratorUIOption) => (event: PointerEvent<HTMLElement>) => {
  const row = event.currentTarget;
  const clipped = Array.from(row.children).some(part => part.scrollWidth > part.clientWidth);
  row.title = clipped ? optionText(option) : "";
};

/** Closes the popup, and lets go of the input, when focus leaves the frame for the host. */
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

type PopupSide = "bottom" | "top";

type ActiveRow = { list: Element; row: DOMRect; label: DOMRect; top: number; bottom: number };

/** The highlighted option and the vertical span of its list the host does not clip. */
const activeRow = (
  input: HTMLInputElement,
  viewport: { iframeTop: number; viewportHeight: number; visibleTop?: number },
): ActiveRow | null => {
  const highlighted = document.getElementById(input.getAttribute("aria-activedescendant") ?? "");
  const list = highlighted?.closest("[role='listbox']");
  if (!highlighted || !list) return null;
  const shown = list.getBoundingClientRect();
  const clipTop = Math.max(0, (viewport.visibleTop ?? 0) - viewport.iframeTop);
  const clipBottom = viewport.viewportHeight ? viewport.viewportHeight - viewport.iframeTop : Infinity;
  return {
    list,
    row: highlighted.getBoundingClientRect(),
    // Its text, within the row's padding.
    label: (highlighted.firstElementChild ?? highlighted).getBoundingClientRect(),
    top: Math.max(shown.top, clipTop),
    bottom: Math.min(shown.bottom, clipBottom),
  };
};

/** Whether the unclipped list can show a whole highlighted row; 1px tolerance for sub-pixel rounding. */
const rowFits = ({ row, top, bottom }: ActiveRow, maxBottom = bottom) =>
  row.height > 0 && Math.min(bottom, maxBottom) - top + 1 >= row.height;

/** Whether the highlighted row's text shows whole, though its padding may be cut off; the same tolerance. */
const labelShows = ({ label, top, bottom }: ActiveRow, maxBottom: number) =>
  label.top >= top - 1 && label.bottom <= Math.min(bottom, maxBottom) + 1;

/**
 * Scrolls the open popup's list, and nothing else, as `scrollIntoView` would the frame too, just far
 * enough to show the highlighted option, which Enter would pick.
 */
const revealHighlighted = ({ list, row, top, bottom }: ActiveRow) => {
  if (row.bottom > bottom) list.scrollTop += row.bottom - bottom;
  else if (row.top < top) list.scrollTop -= top - row.top;
};

/**
 * The frame is only as tall as the form, so the popup is fitted to the host's viewport instead:
 * below the input in `fieldRef`, down to the bottom of what the host can show, or, short of room
 * there, as when Android's keyboard opens, above it, up to the top of what the host shows of the
 * frame, which nothing draws past; so only once the host says where that is. Never taller than that
 * room, however little: the host cuts off the rest, and the last options could not be scrolled to.
 * Fitted again whenever the form changes around the input, which may move it. Returns the side of
 * the input it goes on.
 */
export const usePopupHeight = (open: boolean, fieldRef: RefObject<HTMLElement | null>): PopupSide => {
  const [side, setSide] = useState<PopupSide>("bottom");
  const lastHeight = useRef(0);
  // Only while open: the host reports the viewport on every frame its modal scrolls.
  const viewport = useConfiguratorState(state => open ? state.viewport : null);
  useLayoutEffect(() => {
    const field = fieldRef.current;
    const input = field?.querySelector("input");
    if (!viewport || !field || !input) return;
    const update = () => {
      const rect = input.getBoundingClientRect();
      // Where the host does not say what it cuts off above, as older ones do not, none is known to show.
      const above = viewport.visibleTop === undefined ? -Infinity
        : viewport.iframeTop + rect.top - Math.max(viewport.iframeTop, viewport.visibleTop) - POPUP_MARGIN;
      const below = viewport.viewportHeight
        ? viewport.viewportHeight - (viewport.iframeTop + rect.bottom) - POPUP_MARGIN
        : POPUP_MAX_HEIGHT;
      // Above an input itself scrolled past the bottom of what shows, the popup would be cut off too.
      const inputShows = viewport.iframeTop + rect.top <= viewport.viewportHeight;
      const next = below < POPUP_MIN_HEIGHT && above > below && inputShows ? "top" : "bottom";
      // Not below 0, which CSS would ignore, leaving the popup as tall as its options.
      const height = Math.max(0, Math.min(POPUP_MAX_HEIGHT, next === "top" ? above : below));
      document.body.style.setProperty(POPUP_HEIGHT_VARIABLE, `${height}px`);
      // Only as it gets shorter, so as not to undo the user's own scrolling; mark collapsed heights
      // infinite so recovery into any usable height still reveals the highlighted row.
      const active = activeRow(input, viewport);
      if (height === 0 || (active && !rowFits(active))) {
        lastHeight.current = Infinity;
      } else {
        if (active && height < lastHeight.current) revealHighlighted(active);
        lastHeight.current = height;
      }
      setSide(next);
    };
    update();
    // While the highlighted row is out of sight, as in a list too short to show it or scrolled
    // past what the host shows, keep focus and highlight but do not let Enter pick it. Capture on
    // the wrapper so this runs before Preact's direct listener on the input.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target !== input || event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
      const active = activeRow(input, viewport);
      if (active && !(rowFits(active, window.innerHeight) && labelShows(active, window.innerHeight))) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    field.addEventListener("keydown", onKeyDown, true);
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
      field.removeEventListener("keydown", onKeyDown, true);
      resizes.disconnect();
      mutations.disconnect();
    };
  }, [viewport, fieldRef]);
  return side;
};

/**
 * The offset below the input that puts the popup above it. Not Base UI's `side`, which it keeps an
 * open popup to: given another, it goes back and forth between the two without end. Mounting the
 * popup afresh would move the highlight, and so what Enter picks.
 */
const offsetAbove = ({ anchor, positioner }: { anchor: { height: number }; positioner: { height: number } }) =>
  -(anchor.height + positioner.height + POPUP_SIDE_OFFSET);

/** The popup's options, or why there are none, on `side` of the input, as wide as it. */
export const OptionsPopup = ({ suggestions, side }: { suggestions: OptionsState; side: PopupSide }) => {
  const status = suggestions.status === "loading" ? "Loading..."
    : suggestions.status === "failed" ? suggestions.message
    : suggestions.options.length === 0 ? "No matches." : null;
  const growthOf = detailGrowth(suggestions.status === "ready" ? suggestions.options : []);
  return (
    <Combobox.Content
      sideOffset={side === "top" ? offsetAbove : POPUP_SIDE_OFFSET}
      // As wide as the input, so never shifted along it, which would also hold `offsetAbove` to the
      // input's edge.
      collisionAvoidance={{ side: "none", align: "none" }}
      className="w-(--anchor-width) max-h-(--configurator-popup-max-height) overflow-hidden"
    >
      {status ? (
        // Scrolls within the popup's height, as the list does, rather than spilling over the input;
        // padded within, as its own padding would keep it from shrinking to the least of heights.
        <div role="status" className="min-h-0 overflow-y-auto">
          <div className="px-3.5 py-1.5 text-sm text-kumo-subtle">{status}</div>
        </div>
      ) : null}
      <Combobox.List>
        {(option: ConfiguratorUIOption) => {
          const growth = growthOf(option);
          return (
            // Kumo's `1fr` column grows to its longest row; `minmax(0,1fr)` lets rows truncate.
            <Combobox.Item key={option.value} value={option} className="grid-cols-[minmax(0,1fr)_16px]">
              {/* Title, subtitle and meta each grow from nothing to at most their text, so whichever
                  is short leaves the others the rest. */}
              <span className="flex min-w-0 items-baseline gap-2" onPointerEnter={showWholeIfClipped(option)}>
                <span className="min-w-0 max-w-max basis-0 grow-100 truncate">{option.title}</span>
                {option.subtitle ? (
                  <span className={`min-w-0 max-w-max basis-0 ${growth.subtitle} truncate text-sm text-kumo-subtle`}>{option.subtitle}</span>
                ) : null}
                {option.meta ? (
                  <span className={`ml-auto min-w-0 max-w-max basis-0 ${growth.meta} truncate text-sm text-kumo-subtle`}>{option.meta}</span>
                ) : null}
              </span>
            </Combobox.Item>
          );
        }}
      </Combobox.List>
    </Combobox.Content>
  );
};
