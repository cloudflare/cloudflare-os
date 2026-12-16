import { memo, useMemo, type ReactNode } from "react";
import { extractThoughtSummary } from "@gadgets/workshop-shared/chat-activity";
import { WorkDisclosure } from "./WorkDisclosure";

export type ThinkingDisclosureProps = {
  /** Full reasoning text (markdown). */
  reasoning: string;
  /** True while reasoning tokens are actively streaming in. */
  live?: boolean;
  /** Whether the full reasoning body is expanded. */
  open: boolean;
  /** Toggles expanded state. */
  onToggle: () => void;
  /** Renderer for the markdown reasoning body (supplied by caller to reuse ChatInterface markdown styles). */
  renderMarkdown: (text: string) => ReactNode;
  /** Slightly tighter spacing when nested inside an expanded work phase. */
  compact?: boolean;
};

/**
 * Collapsible thinking trace row.
 *
 * Settled: single quiet line (`Thought · <summary>`).
 * Live: shimmering header (`Thinking…`) with a compact auto-scrolling preview viewport that
 * expands on click.
 */
export const ThinkingDisclosure = memo(function ThinkingDisclosure({
  reasoning,
  live = false,
  open,
  onToggle,
  renderMarkdown,
  compact = false,
}: ThinkingDisclosureProps) {
  // Skip scanning while tokens stream in and memoize the settled label so parent re-renders
  // with fresh onToggle callbacks do not rescan closed historical thoughts on every delta.
  const summary = useMemo(() => (live ? null : extractThoughtSummary(reasoning)), [live, reasoning]);
  const label = live
    ? "Thinking…"
    : (summary ? `Thought · ${summary}` : "Thought");

  const body = (
    <div className="min-w-0 py-1 text-[13px] leading-[19px] text-kumo-subtle">
      {open || live ? renderMarkdown(reasoning) : null}
    </div>
  );

  return (
    <WorkDisclosure
      label={label}
      live={live}
      open={open}
      onToggle={onToggle}
      livePreview={live ? body : undefined}
      liveScrollKey={live ? reasoning.length : undefined}
      livePreviewMaxHeightClass="max-h-28"
      compact={compact}
    >
      {body}
    </WorkDisclosure>
  );
});
