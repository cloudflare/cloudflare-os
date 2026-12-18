import { Badge } from "@cloudflare/kumo";
import { CaretRight, GitBranch } from "@phosphor-icons/react";
import type { AiChatMetadata, SpawnedAgentOutcome } from "@gadgets/workshop-shared/api";

export type SpawnedAgentRowStatus = SpawnedAgentOutcome["status"] | "settled_meta";

export type SpawnedAgentRowItem = {
  chatId: number;
  title: string;
  status: SpawnedAgentRowStatus;
  detail?: string;
};

type BadgeVariant = "info" | "success" | "warning" | "error" | "secondary";

const STATUS_BADGE: Record<SpawnedAgentRowStatus, { label: string; variant: BadgeVariant }> = {
  running: { label: "Running", variant: "info" },
  idle: { label: "Done", variant: "success" },
  settled_meta: { label: "Idle", variant: "secondary" },
  awaiting_decision: { label: "Needs approval", variant: "warning" },
  decision_denied: { label: "Denied", variant: "error" },
  stopped: { label: "Stopped", variant: "secondary" },
  failed: { label: "Failed", variant: "error" },
};

const summarizeReply = (text: string | undefined): string | undefined => {
  if (!text) return undefined;
  const firstLine = text.split("\n").map((line) => line.trim()).find(Boolean);
  if (!firstLine) return undefined;
  return firstLine.length > 140 ? `${firstLine.slice(0, 137)}...` : firstLine;
};

export const rowItemFromWaitOutcome = (agent: {
  chatId: number;
  title: string;
  outcome: SpawnedAgentOutcome;
}): SpawnedAgentRowItem => {
  const { outcome } = agent;
  const detail =
    outcome.status === "failed"
      ? outcome.error
      : outcome.status === "running"
        ? undefined
        : summarizeReply(outcome.lastReply);
  return {
    chatId: agent.chatId,
    title: agent.title,
    status: outcome.status,
    detail,
  };
};

export const rowItemFromChildMetadata = (chat: AiChatMetadata): SpawnedAgentRowItem => {
  // Metadata alone cannot distinguish completed vs stopped vs denied lanes; use neutral Idle.
  let status: SpawnedAgentRowStatus = "settled_meta";
  if (chat.activeAgent) status = "running";
  else if (chat.awaitingDecision) status = "awaiting_decision";
  else if (chat.lastTurnFailed) status = "failed";


  let detail: string | undefined;
  if (chat.pendingActions && chat.pendingActions > 0) {
    detail = `${chat.pendingActions} pending ${chat.pendingActions === 1 ? "approval" : "approvals"}`;
  } else if (chat.proposedChangeWorkpieces && chat.proposedChangeWorkpieces.length > 0) {
    const count = chat.proposedChangeWorkpieces.length;
    detail = `${count} ${count === 1 ? "worktree" : "worktrees"} updated`;
  }
  return {
    chatId: chat.id,
    title: chat.title || `Agent #${chat.id}`,
    status,
    detail,
  };
};

type SpawnedAgentsCardProps = {
  heading: string;
  agents: readonly SpawnedAgentRowItem[];
  onOpenAgent?: (chatId: number) => void;
  /** Optional predicate restricting which lane IDs remain openable (e.g. excluding deleted lanes). */
  canOpenAgent?: (chatId: number) => boolean;
};

export const SpawnedAgentsCard = ({
  heading,
  agents,
  onOpenAgent,
  canOpenAgent,
}: SpawnedAgentsCardProps) => {
  if (agents.length === 0) return null;

  return (
    <div className="rounded-xl border border-kumo-line bg-kumo-base p-2.5">
      <div className="mb-2 flex items-center justify-between gap-2 px-1">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-kumo-subtle">
          <GitBranch size={14} aria-hidden="true" />
          <span>{heading}</span>
        </span>
        <span className="text-[11px] text-kumo-inactive">
          {agents.length} {agents.length === 1 ? "lane" : "lanes"}
        </span>
      </div>
      <div className="space-y-1">
        {agents.map((agent) => {
          const badge = STATUS_BADGE[agent.status];
          const openable = onOpenAgent !== undefined &&
            (canOpenAgent === undefined || canOpenAgent(agent.chatId));
          const content = (
            <>
              <span className="min-w-0 flex-1 text-left">
                <span className="block truncate text-[13px] font-medium text-kumo-default">
                  {agent.title}
                </span>
                {agent.detail && (
                  <span className="mt-0.5 block truncate text-[12px] text-kumo-subtle">
                    {agent.detail}
                  </span>
                )}
              </span>
              <span className="flex flex-shrink-0 items-center gap-1.5">
                <Badge variant={badge.variant}>{badge.label}</Badge>
                {openable && (
                  <CaretRight size={13} weight="bold" className="text-kumo-inactive" aria-hidden="true" />
                )}
              </span>
            </>
          );

          return openable ? (
            <button
              key={agent.chatId}
              type="button"
              onClick={() => onOpenAgent(agent.chatId)}
              className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg border border-kumo-line/70 bg-kumo-elevated/40 px-2.5 py-2 transition-colors duration-150 hover:bg-kumo-elevated focus-visible:outline-2 focus-visible:outline-kumo-ring"
            >
              {content}
            </button>
          ) : (
            <div
              key={agent.chatId}
              className="flex w-full items-center gap-2.5 rounded-lg border border-kumo-line/70 bg-kumo-elevated/40 px-2.5 py-2"
            >
              {content}
            </div>
          );
        })}
      </div>
    </div>
  );

};
