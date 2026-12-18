import { useEffect, useId, useRef, type ReactNode } from "react";
import { CaretRightIcon } from "@phosphor-icons/react";
import "./chatActivity.css";

export type WorkDisclosureProps = {
  /** Primary one-line summary shown on the clickable header row. */
  label: string;
  /** Quiet non-shimmering suffix rendered right after the label (e.g. active step or step count). */
  after?: ReactNode;
  /** Optional status pill (e.g. failed count / Error). */
  badge?: ReactNode;
  /** Live in-progress state: pulses status dot, shimmers label, and shows compact auto-scrolling preview when collapsed. */
  live?: boolean;
  /** Highlights the status dot as an error when settled with failures. */
  hasError?: boolean;
  /** Whether the full body is currently expanded. */
  open: boolean;
  /** Toggles the expanded state. */
  onToggle: () => void;
  /** Compact scrolling live preview rendered while `live && !open`. */
  livePreview?: ReactNode;
  /** Key/value whose change triggers auto-scroll to the bottom of the live preview viewport. */
  liveScrollKey?: string | number;
  /** Maximum height class for the live preview viewport (defaults to `max-h-36`). */
  livePreviewMaxHeightClass?: string;
  /** Full body rendered when `open` is true. */
  children?: ReactNode;
  /** Optional leading icon instead of the quiet status dot (e.g. for single work rows). */
  leadingIcon?: ReactNode;
  /** Optional footer rendered outside the collapsed body (e.g. pending-change undo affordance). */
  footer?: ReactNode;
  /** Makes a nested disclosure slightly tighter visually. */
  compact?: boolean;
  /** Identity key for visibility tracking; changing it re-arms `onSeen`. */
  seenKey?: string;
  /** Called once when the disclosure header enters the viewport. */
  onSeen?: () => void;
  /** Applies a subtle fade-in when a quick-model title replaces a deterministic fallback. */
  titleAnimated?: boolean;
};

/**
 * Quiet, accessible disclosure row shared by work phases, thinking traces, and turn rollups.
 *
 * While live and collapsed, shows a compact top-faded scrolling viewport that pins to the bottom
 * unless the reader scrolls up. Once settled, collapses cleanly to one crisp line.
 */
export function WorkDisclosure({
  label,
  after,
  badge,
  live = false,
  hasError = false,
  open,
  onToggle,
  livePreview,
  liveScrollKey,
  livePreviewMaxHeightClass = "max-h-36",
  children,
  leadingIcon,
  footer,
  compact = false,
  seenKey,
  onSeen,
  titleAnimated = false,
}: WorkDisclosureProps) {
  const panelId = useId();
  const headerRef = useRef<HTMLButtonElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef(true);
  const onSeenRef = useRef(onSeen);
  onSeenRef.current = onSeen;
  const trackSeen = Boolean(onSeen);

  useEffect(() => {
    if (!trackSeen || typeof IntersectionObserver === "undefined") return;
    const node = headerRef.current;
    if (!node) return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      onSeenRef.current?.();
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [trackSeen, seenKey]);

  useEffect(() => {
    if (!live || open) return;
    const node = viewportRef.current;
    if (!node || !pinnedToBottomRef.current) return;
    node.scrollTop = node.scrollHeight;
  }, [live, open, liveScrollKey]);

  const handleViewportScroll = () => {
    const node = viewportRef.current;
    if (!node) return;
    pinnedToBottomRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 16;
  };

  const hasExpandableBody = Boolean(children);
  const dotClass = live
    ? "activity-dot activity-dot-live"
    : hasError
      ? "activity-dot activity-dot-error"
      : "activity-dot";

  return (
    <div className="group/work -ml-0.5 min-w-0">
      <button
        ref={headerRef}
        type="button"
        onClick={onToggle}
        disabled={!hasExpandableBody && !livePreview}
        className={`flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-1.5 ${
          compact ? "py-0.5" : "py-1"
        } text-left text-kumo-subtle transition-colors duration-150 ease-out hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring active:scale-[0.995] disabled:cursor-default`}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
      >
        <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center" aria-hidden="true">
          {leadingIcon ?? <span className={dotClass} />}
        </span>
        <span className="flex min-w-0 flex-1 items-center gap-1.5 text-[13.5px] leading-5 tracking-[-0.2px]">
          <span
            key={titleAnimated ? label : undefined}
            className={`min-w-0 truncate ${live ? "activity-shimmer font-medium" : titleAnimated ? "activity-title-fade" : ""}`}
          >
            {label}
          </span>
          {after && (
            <span className="min-w-0 truncate text-[12.5px] text-kumo-inactive">
              {after}
            </span>
          )}
          {badge}
          {hasExpandableBody && (
            <CaretRightIcon
              size={12}
              weight="bold"
              aria-hidden="true"
              className={`flex-shrink-0 text-kumo-inactive transition-transform duration-150 ease-out ${
                open ? "rotate-90" : ""
              }`}
            />
          )}
        </span>
      </button>

      {!open && live && livePreview && (
        <div
          ref={viewportRef}
          onScroll={handleViewportScroll}
          className={`activity-live-viewport ml-4 mt-1 ${livePreviewMaxHeightClass} overflow-y-auto border-l border-kumo-line/60 pl-4 pr-1 text-[12.5px] leading-[18px] text-kumo-subtle`}
        >
          {livePreview}
        </div>
      )}

      {open && children && (
        <div
          id={panelId}
          className="ml-4 mt-1 border-l border-kumo-line/70 pl-4"
        >
          {children}
        </div>
      )}

      {footer}
    </div>
  );
}
