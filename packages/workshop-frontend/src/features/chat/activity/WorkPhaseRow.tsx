import { memo, type ReactNode } from "react";
import type { AiToolCall, BlueprintOutput } from "@gadgets/workshop-shared/api";
import { CaretRightIcon, MagnifyingGlassIcon, PlugIcon } from "@phosphor-icons/react";
import {
  describeObservationLabel,
  describeProvisionalBatch,
  describeProvisionalCallLabel,
  describeToolCallLabel,
  type ObservationChatMessage,
  type ProvisionalToolCallLike,
  type ToolOutputResolver,
  type WorkActivityItem,
  type WorkActivitySummary,
} from "./activityModel";
import { ThinkingDisclosure } from "./ThinkingDisclosure";
import { WorkDisclosure } from "./WorkDisclosure";

export type WorkPhaseRowProps = {
  items: readonly WorkActivityItem[];
  provisionalCalls?: readonly ProvisionalToolCallLike[];
  summary: WorkActivitySummary;
  open: boolean;
  expandedKeys: ReadonlySet<string>;
  onToggle: (key: string) => void;
  showThinkingTraces: boolean;
  outputOf?: ToolOutputResolver;
  iconOfCall: (toolName: AiToolCall["toolName"] | null | undefined, output?: BlueprintOutput) => ReactNode;
  renderToolDetails: (call: AiToolCall) => ReactNode;
  renderObservationDetails: (observation: ObservationChatMessage) => ReactNode;
  renderMarkdown: (text: string) => ReactNode;
  footer?: ReactNode;
  /** Persisted quick-model title overriding the deterministic phase summary when settled. */
  modelTitle?: string;
  /** Identity key for visibility tracking; re-arms `onSeen` when the span changes. */
  seenKey?: string;
  /** Called once when an unnamed settled phase enters the viewport. */
  onSeen?: () => void;
};

/**
 * Renders one work group (or single work call) as a quiet titled disclosure.
 *
 * When live, streams active steps inside a compact auto-scrolling preview viewport and merges
 * smoothly as steps commit under the same phase key. When settled, collapses to one crisp
 * summary line and expands into chronological steps (plus nested thoughts when enabled).
 */
export const WorkPhaseRow = memo(function WorkPhaseRow({
  items,
  provisionalCalls,
  summary,
  open,
  expandedKeys,
  onToggle,
  showThinkingTraces,
  outputOf,
  iconOfCall,
  renderToolDetails,
  renderObservationDetails,
  renderMarkdown,
  footer,
  modelTitle,
  seenKey,
  onSeen,
}: WorkPhaseRowProps) {
  const liveCalls = provisionalCalls ?? [];
  const live = liveCalls.length > 0;
  const activeSummary = live ? describeProvisionalBatch(liveCalls) : null;

  const resolvedModelTitle = !live ? modelTitle : undefined;
  const headerLabel = live
    ? (summary.workCount > 0 ? summary.title : `${activeSummary}…`)
    : (resolvedModelTitle ?? summary.title);
  const headerAfter = live && summary.workCount > 0 && activeSummary
    ? `· ${activeSummary}…`
    : undefined;

  const errorBadge = summary.failedCount > 0 ? (
    <span className="flex-shrink-0 rounded-full bg-kumo-danger-tint px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-kumo-danger">
      {summary.isSingle && !live ? "Error" : `${summary.failedCount} failed`}
    </span>
  ) : undefined;

  const workItems = items.filter((item) => item.kind !== "thought");
  const hasVisibleThoughts = showThinkingTraces && items.some((item) => item.kind === "thought");
  const isSingleNonExpandable =
    !live && !hasVisibleThoughts && workItems.length === 1 && workItems[0].kind === "useGadget";
  const singleDirectItem =
    !live && !hasVisibleThoughts && workItems.length === 1 ? workItems[0] : null;
  const liveScrollKey = live
    ? `${items.length}:${liveCalls.map((c) => `${c.toolCallId}:${c.code.length}:${c.output.length}:${c.target ?? ""}`).join("|")}`
    : undefined;

  const livePreview = live ? (
    <div className="space-y-1 py-1">
      {workItems.map((item) => {
        if (item.kind === "call") {
          const desc = describeToolCallLabel(item.call, outputOf);
          return (
            <div key={item.key} className="flex items-center gap-2 text-kumo-inactive">
              <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center">
                {iconOfCall(item.call.toolName, outputOf?.(item.call))}
              </span>
              <span className="min-w-0 truncate">{desc.full}</span>
            </div>
          );
        }
        if (item.kind === "observation") {
          return (
            <div key={item.key} className="flex items-center gap-2 text-kumo-inactive">
              <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center">
                <MagnifyingGlassIcon size={14} className="text-kumo-inactive" />
              </span>
              <span className="min-w-0 truncate">{describeObservationLabel(item.message)}</span>
            </div>
          );
        }
        return (
          <div key={item.key} className="flex items-center gap-2 text-kumo-inactive">
            <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center">
              <PlugIcon size={14} className="text-kumo-inactive" />
            </span>
            <span className="min-w-0 truncate">Used the gadget</span>
          </div>
        );
      })}
      {liveCalls.map((call) => (
        <div key={`live-preview-${call.toolCallId}`} className="flex items-center gap-2 text-kumo-subtle">
          <span className="flex h-4 w-4 flex-shrink-0 items-center justify-center">
            {iconOfCall(call.toolName, call.outputFormat)}
          </span>
          <span className="min-w-0 truncate">{describeProvisionalCallLabel(call)}…</span>
        </div>
      ))}
    </div>
  ) : undefined;

  let expandedBody: ReactNode = null;
  if (!isSingleNonExpandable) {
    if (singleDirectItem && singleDirectItem.kind === "call") {
      expandedBody = (
        <div className="themed-surface-inset my-1 space-y-3 rounded-2xl border border-kumo-line/70 bg-kumo-elevated/45 p-3">
          {renderToolDetails(singleDirectItem.call)}
        </div>
      );
    } else if (singleDirectItem && singleDirectItem.kind === "observation") {
      expandedBody = (
        <div className="themed-surface-inset my-1 space-y-3 rounded-2xl border border-kumo-line/70 bg-kumo-elevated/45 p-3">
          {renderObservationDetails(singleDirectItem.message)}
        </div>
      );
    } else {
      expandedBody = (
        <div className="space-y-1 py-0.5">
          {items.map((item) => {
            if (item.kind === "thought") {
              if (!showThinkingTraces) return null;
              return (
                <ThinkingDisclosure
                  key={item.key}
                  reasoning={item.reasoning}
                  open={expandedKeys.has(item.key)}
                  onToggle={() => onToggle(item.key)}
                  renderMarkdown={renderMarkdown}
                  compact
                />
              );
            }

            if (item.kind === "useGadget") {
              return (
                <div
                  key={item.key}
                  className="flex items-center gap-2.5 px-1.5 py-1 text-[13.5px] leading-5 tracking-[-0.2px] text-kumo-subtle"
                >
                  <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center">
                    <PlugIcon size={15} className="text-kumo-inactive" />
                  </span>
                  <span className="min-w-0 truncate">Used the gadget</span>
                </div>
              );
            }

            if (item.kind === "observation") {
              const stepOpen = expandedKeys.has(item.key);
              const label = describeObservationLabel(item.message);
              return (
                <div key={item.key} className="group/nested">
                  <button
                    type="button"
                    onClick={() => onToggle(item.key)}
                    className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-1.5 py-1 text-left text-kumo-subtle transition-colors duration-150 ease-out hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring active:scale-[0.995]"
                    aria-expanded={stepOpen}
                  >
                    <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center">
                      <MagnifyingGlassIcon size={15} className="text-kumo-inactive" />
                    </span>
                    <span className="inline-flex min-w-0 max-w-full items-center gap-2 text-[13.5px] leading-5 tracking-[-0.2px]">
                      <span className="min-w-0 truncate">{label}</span>
                      <CaretRightIcon
                        size={12}
                        weight="bold"
                        className={`flex-shrink-0 text-kumo-inactive transition-transform duration-150 ease-out ${stepOpen ? "rotate-90" : ""}`}
                      />
                    </span>
                  </button>
                  {stepOpen && (
                    <div className="themed-surface-inset ml-7 mt-1 space-y-3 rounded-2xl border border-kumo-line/70 bg-kumo-elevated/45 p-3">
                      {renderObservationDetails(item.message)}
                    </div>
                  )}
                </div>
              );
            }

            const stepOpen = expandedKeys.has(item.key);
            const desc = describeToolCallLabel(item.call, outputOf);
            return (
              <div key={item.key} className="group/nested">
                <button
                  type="button"
                  onClick={() => onToggle(item.key)}
                  className="flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-1.5 py-1 text-left text-kumo-subtle transition-colors duration-150 ease-out hover:text-kumo-default focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring active:scale-[0.995]"
                  aria-expanded={stepOpen}
                >
                  <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center">
                    {iconOfCall(item.call.toolName, outputOf?.(item.call))}
                  </span>
                  <span className="flex min-w-0 flex-1 items-center gap-2 text-[13.5px] leading-5 tracking-[-0.2px]">
                    <span className="min-w-0 truncate">{desc.full}</span>
                    {item.call.error && (
                      <span className="flex-shrink-0 rounded-full bg-kumo-danger-tint px-2 py-0.5 text-[10px] font-semibold uppercase tracking-[0.04em] text-kumo-danger">
                        Error
                      </span>
                    )}
                    <CaretRightIcon
                      size={12}
                      weight="bold"
                      className={`flex-shrink-0 text-kumo-inactive transition-transform duration-150 ease-out ${stepOpen ? "rotate-90" : ""}`}
                    />
                  </span>
                </button>
                {stepOpen && (
                  <div className="themed-surface-inset ml-7 mt-1 space-y-3 rounded-2xl border border-kumo-line/70 bg-kumo-elevated/45 p-3">
                    {renderToolDetails(item.call)}
                  </div>
                )}
              </div>
            );
          })}

          {liveCalls.map((call) => {
            const hasStreamDetail = Boolean(call.code || call.output);
            return (
              <div key={`live-step-${call.toolCallId}`} className="space-y-1">
                <div className="flex items-center gap-2.5 px-1.5 py-1 text-[13.5px] leading-5 tracking-[-0.2px] text-kumo-default">
                  <span className="flex h-5 w-5 flex-shrink-0 items-center justify-center">
                    {iconOfCall(call.toolName, call.outputFormat)}
                  </span>
                  <span className="min-w-0 truncate">{describeProvisionalCallLabel(call)}…</span>
                </div>
                {hasStreamDetail && (
                  <div className="themed-surface-inset ml-7 space-y-3 rounded-2xl border border-kumo-line/70 bg-kumo-elevated/45 p-3">
                    {call.code && (
                      <>
                        <span className="font-mono text-[11px] leading-4 text-kumo-inactive uppercase tracking-[0.08em]">
                          Code
                        </span>
                        <pre className="max-h-56 overflow-auto rounded-xl border border-kumo-line/70 bg-kumo-base p-3 font-mono text-[12px] leading-[18px] text-kumo-subtle whitespace-pre-wrap">
                          {call.code}
                        </pre>
                      </>
                    )}
                    {call.output && (
                      <>
                        <span className="font-mono text-[11px] leading-4 text-kumo-inactive uppercase tracking-[0.08em]">
                          Output
                        </span>
                        <pre className="max-h-56 overflow-auto rounded-xl border border-kumo-line/70 bg-kumo-base p-3 font-mono text-[12px] leading-[18px] text-kumo-subtle whitespace-pre-wrap">
                          {call.output}
                        </pre>
                      </>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      );
    }
  }

  return (
    <WorkDisclosure
      label={headerLabel}
      after={headerAfter}
      badge={errorBadge}
      live={live}
      hasError={summary.failedCount > 0}
      open={open}
      onToggle={() => onToggle(summary.phaseKey)}
      livePreview={livePreview}
      liveScrollKey={liveScrollKey}
      footer={footer}
      seenKey={seenKey}
      onSeen={!live && !resolvedModelTitle ? onSeen : undefined}
      titleAnimated={Boolean(resolvedModelTitle)}
    >
      {expandedBody}
    </WorkDisclosure>
  );
});
