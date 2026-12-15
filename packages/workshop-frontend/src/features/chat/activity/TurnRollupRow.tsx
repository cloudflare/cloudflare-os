import { memo, type ReactNode } from "react";
import { WorkDisclosure } from "./WorkDisclosure";

export type TurnRollupRowProps = {
  /** Natural outcome summary of the rolled-up work across the turn (no "Phase:" prefix). */
  title: string;
  /** Total count of work steps folded into this rollup. */
  totalWorkCount: number;
  /** Total failed tool calls inside this rollup. */
  failedCount: number;
  /** Whether the rollup is expanded to show its nested phases, thoughts, and mid-turn updates. */
  open: boolean;
  /** Toggles expansion. */
  onToggle: () => void;
  /** Rolled-up entries rendered in chronological order when expanded. */
  children: ReactNode;
  /** Optional footer rendered outside the collapsed body (e.g. pending-change undo affordance). */
  footer?: ReactNode;
  /** Persisted quick-model title overriding the deterministic rollup summary when settled. */
  modelTitle?: string;
  /** Identity key for visibility tracking; re-arms `onSeen` when the span changes. */
  seenKey?: string;
  /** Called once when an unnamed settled rollup enters the viewport. */
  onSeen?: () => void;
};

/**
 * Collapses long multi-group turns (3+ work groups) into one titled summary line above the
 * active work block (while live) or final response (once settled).
 */
export const TurnRollupRow = memo(function TurnRollupRow({
  title,
  totalWorkCount,
  failedCount,
  open,
  onToggle,
  children,
  footer,
  modelTitle,
  seenKey,
  onSeen,
}: TurnRollupRowProps) {
  const badge = failedCount > 0 ? (
    <span className="flex-shrink-0 rounded-full bg-kumo-danger-tint px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-kumo-danger">
      {failedCount} failed
    </span>
  ) : undefined;

  return (
    <WorkDisclosure
      label={modelTitle ?? title}
      after={`· ${totalWorkCount} ${totalWorkCount === 1 ? "step" : "steps"}`}
      badge={badge}
      hasError={failedCount > 0}
      open={open}
      onToggle={onToggle}
      footer={footer}
      seenKey={seenKey}
      onSeen={!modelTitle ? onSeen : undefined}
      titleAnimated={Boolean(modelTitle)}
    >
      <div className="space-y-2 py-1">{children}</div>
    </WorkDisclosure>
  );
});
